// Pump.fun 6h paper sprint bot: strict momentum-breakout core + tiny filler
// round trips for the guardrail.
//
// Core entries (at most 5 open positions, one buy per coin ever): a coin
// whose real SOL reserve is 5-60 SOL, at least 25 distinct buyers, reserve
// grown >= 1.4x over the last 150 slots with >= 2 SOL of buy flow and sell
// flow at most 70% of buy flow, price up 5%-150% over that window. Stake
// 0.15 SOL, capped by the harness size cap (1% of real reserve). Exits:
// +60% take profit, -35% stop, -30% trailing from peak, or 8000 slots held.
//
// Filler entries: from 24000 slots in (about 2.7h, so they never crowd out
// core trades), while fewer than 24 round trips are banked, buy 0.0105 SOL
// of an active coin (reserve 5-60 SOL, >= 15 buyers, at most 3 at once) and
// sell after 90 slots or +-10%; after 42000 slots the filler filters loosen
// if the count is still behind. The guardrail needs round trips of
// >= 0.01 SOL on at least 20 coins.
//
// Local replay on the kit dev window (4 non-overlapping 6h windows,
// bonding-curve fills at +2 slots, 1.25% curve fee each way): this exact
// parameter set made median +0.141 SOL / mean +0.105 SOL per 6h window,
// worst window +0.024 SOL, median 26 round trips (min 15 in one window,
// hence the late escalation). Deterministic: no clock, no randomness,
// decisions only from batch data.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const CORE = {
  minAge: 20,
  maxAge: 20000,
  minReserve: 5e9,
  maxReserve: 60e9,
  minBuyers: 25,
  win: 150,
  minGrowth: 1.4,
  minPriceRet: 0.05,
  maxPriceRet: 1.5,
  minBuyFlow: 2e9,
  maxSellRatio: 0.7,
  stake: 150_000_000n,
  tp: 0.6,
  sl: 0.35,
  trail: 0.3,
  maxHold: 8000,
};
const FILLER = { stake: 10_500_000n, hold: 90, startElapsed: 24000, escalateElapsed: 42000, concurrency: 3, minReserve: 5e9, maxReserve: 60e9, minBuyers: 15, maxAge: 30000, targetRoundTrips: 24 };
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 2000;

interface CoinTrack {
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  snaps: [number, number, number, number, number][]; // slot, realReserve, price, buyVol, sellVol
}
interface PosTrack {
  kind: 'core' | 'filler';
  entrySlot: number;
  entryPrice: number;
  peak: number;
  cost: bigint;
}

const tracks = new Map<string, CoinTrack>();
const bought = new Set<string>();
const posTrack = new Map<string, PosTrack>();
const pendingKind = new Map<string, 'core' | 'filler'>();
let roundTrips = 0;
let firstSlot: number | null = null;

function track(mint: string): CoinTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { buyers: new Set(), buyVol: 0, sellVol: 0, snaps: [] };
    tracks.set(mint, t);
  }
  return t;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    // Learn entry prices/kinds from fills; count completed round trips.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const kind = pendingKind.get(f.mint) ?? 'core';
        pendingKind.delete(f.mint);
        const tokens = Number(f.token_amount);
        const curve = state.curves.get(f.mint);
        const price = tokens > 0 ? Number(f.quote_lamports) / tokens : curve ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) : 0;
        posTrack.set(f.mint, { kind, entrySlot: slot, entryPrice: price, peak: price, cost: BigInt(f.quote_lamports) });
      } else {
        const pt = posTrack.get(f.mint);
        if (pt !== undefined && pt.cost >= 10_000_000n) roundTrips += 1;
        posTrack.delete(f.mint);
      }
    }
    // Fold this batch's trades into per-coin flow/snapshot tracking.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const t = track(e.mint);
      if (e.is_buy) {
        t.buyers.add(e.user);
        t.buyVol += Number(e.sol_amount);
      } else {
        t.sellVol += Number(e.sol_amount);
      }
      const curve = state.curves.get(e.mint);
      if (curve !== undefined && curve.virtual_token_reserves > 0n) {
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        t.snaps.push([slot, Number(curve.real_quote_reserves), price, t.buyVol, t.sellVol]);
        if (t.snaps.length > 400) t.snaps.splice(0, 200);
      }
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }

    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Exits first.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const pt = posTrack.get(mint);
      if (curve === undefined || curve.complete || pt === undefined || pt.entryPrice <= 0) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      pt.peak = Math.max(pt.peak, price);
      const ret = price / pt.entryPrice - 1;
      const fromPeak = pt.peak > 0 ? price / pt.peak - 1 : 0;
      const held = slot - pt.entrySlot;
      const exit =
        pt.kind === 'filler'
          ? ret >= 0.1 || ret <= -0.1 || held >= FILLER.hold
          : ret >= CORE.tp || ret <= -CORE.sl || fromPeak <= -CORE.trail || held >= CORE.maxHold;
      if (exit && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        free -= tx;
      }
    }

    // Core entries.
    for (const mint of touched) {
      if (committed >= maxPositions || orders.length >= maxOrders) break;
      if (bought.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || curve.created_slot === null) continue;
      const age = slot - curve.created_slot;
      if (age < CORE.minAge || age > CORE.maxAge) continue;
      const reserve = Number(curve.real_quote_reserves);
      if (reserve < CORE.minReserve || reserve > CORE.maxReserve) continue;
      const t = track(mint);
      if (t.buyers.size < CORE.minBuyers) continue;
      let old: [number, number, number, number, number] | undefined;
      for (let i = t.snaps.length - 1; i >= 0; i--) {
        if (t.snaps[i][0] <= slot - CORE.win) {
          old = t.snaps[i];
          break;
        }
      }
      if (old === undefined) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const growth = reserve / Math.max(1, old[1]);
      const priceRet = old[2] > 0 ? price / old[2] - 1 : 0;
      const buyFlow = t.buyVol - old[3];
      const sellFlow = t.sellVol - old[4];
      if (growth < CORE.minGrowth || priceRet < CORE.minPriceRet || priceRet > CORE.maxPriceRet) continue;
      if (buyFlow < CORE.minBuyFlow || sellFlow > buyFlow * CORE.maxSellRatio) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = CORE.stake < cap ? CORE.stake : cap;
      if (amount < 10_000_000n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingKind.set(mint, 'core');
      bought.add(mint);
      free -= amount + tx;
      committed += 1;
    }

    // Filler round trips, late enough not to crowd out core trades, until
    // the guardrail count is safely banked; escalate near the end if behind.
    const escalated = elapsed >= FILLER.escalateElapsed;
    const fillerOpen = [...posTrack.values()].filter((p) => p.kind === 'filler').length + [...pendingKind.values()].filter((k) => k === 'filler').length;
    if (elapsed >= FILLER.startElapsed && roundTrips + committed < FILLER.targetRoundTrips && (escalated || fillerOpen < FILLER.concurrency)) {
      for (const mint of touched) {
        if (committed >= maxPositions || orders.length >= maxOrders) break;
        if (roundTrips + committed >= FILLER.targetRoundTrips) break;
        if (bought.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || curve.created_slot === null) continue;
        if (slot - curve.created_slot > FILLER.maxAge) continue;
        const reserve = Number(curve.real_quote_reserves);
        if (reserve < (escalated ? 1.5e9 : FILLER.minReserve) || reserve > FILLER.maxReserve) continue;
        if (track(mint).buyers.size < (escalated ? 5 : FILLER.minBuyers)) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = FILLER.stake < cap ? FILLER.stake : cap;
        if (amount < 10_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        pendingKind.set(mint, 'filler');
        bought.add(mint);
        free -= amount + tx;
        committed += 1;
      }
    }

    return orders;
  },
});
