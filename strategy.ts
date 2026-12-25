// Burst-ladder momentum for the pump.fun replay.
//
// Idea: a young curve whose last twelve trades are twelve buys from twelve
// different wallets, lifting the price at least 40% across that burst while the
// real SOL reserve already sits in double digits, is showing broad, fresh
// demand rather than one wallet painting the tape. We probe such a burst, then
// ladder in with capped rungs while the price stays near our average entry
// (the per-reply size cap is 1% of the real reserve, so a meaningful stake
// has to be built over several replies). Winners are left to run: a trailing
// exit arms after a modest gain and partial take-profits only bank size at
// large multiples. Losers are cut on a hard stop, a stagnant tape, or age.
//
// Everything is deterministic: decisions read only the batch, the account and
// our own bookkeeping, in batch order.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback trades for the burst test. */
  window: number;
  /** Minimum distinct buyers inside the window (window = all buys, all distinct). */
  minBuyers: number;
  /** Price multiple across the window must sit inside [momMin, momMax]. */
  momMin: number;
  momMax: number;
  /** Entry only while the curve is this young (slots since create) ... */
  maxAgeSlots: number;
  /** ... has traded at least this often ... */
  minTrades: number;
  /** ... and its real SOL reserve sits inside this band. */
  realLoSol: number;
  realHiSol: number;
  /** Skip curves already up more than this multiple from the launch price. */
  maxLaunchMult: number;
  /** First buy, capped by the harness size cap. */
  probeSol: number;
  /** Ladder: keep adding rungs until total cost reaches this, while price is
   *  no more than ladderMaxGain times our average entry. */
  ladderTotalSol: number;
  ladderRungSol: number;
  ladderMaxGain: number;
  /** Hard stop: sell all at or below this fraction of average entry. */
  stopFrac: number;
  /** Trailing exit arms once peak gain reaches trailArm; then sell all when
   *  price falls to trailFrac of the peak. */
  trailArm: number;
  trailFrac: number;
  /** Partial take-profits: sell tpFrac of the holding at tpGain, once each. */
  tp1Gain: number;
  tp1Frac: number;
  tp2Gain: number;
  tp2Frac: number;
  /** Time exits: held this many slots without reaching timeGain, or held
   *  maxHoldSlots regardless, or no new peak for stagnantSlots while gain
   *  is under 1.25. */
  timeStopSlots: number;
  timeGain: number;
  maxHoldSlots: number;
  stagnantSlots: number;
}

const LAMPORTS = 1_000_000_000;
/** Launch price of a fresh curve: 30 SOL virtual over 1.073e15 token units. */
const LAUNCH_PRICE = 30e9 / 1.073e15;
const SLIPPAGE_BPS = 10_000;

interface Tape {
  createdSlot: number;
  trades: number;
  entered: boolean;
  /** Last `window` trades: price after the trade, side, buyer. */
  recent: { price: number; isBuy: boolean; user: string }[];
}

interface Book {
  entrySlot: number;
  /** Average entry price in lamports per token unit, fees included. */
  avgEntry: number;
  peak: number;
  lastPeakSlot: number;
  spentSol: number;
  tp1Done: boolean;
  tp2Done: boolean;
}

export class BurstLadder {
  readonly #p: Params;
  readonly #tape = new Map<string, Tape>();
  readonly #book = new Map<string, Book>();

  constructor(params: Params) {
    this.#p = params;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const p = this.#p;
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        this.#tape.set(e.mint, { createdSlot: e.slot, trades: 0, entered: false, recent: [] });
      } else if (e.event === 'TradeEvent') {
        let t = this.#tape.get(e.mint);
        if (t === undefined) {
          t = { createdSlot: e.slot, trades: 0, entered: false, recent: [] };
          this.#tape.set(e.mint, t);
        }
        t.trades += 1;
        const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        t.recent.push({ price, isBuy: e.is_buy, user: e.user });
        if (t.recent.length > p.window) t.recent.shift();
        touched.push(e.mint);
      }
    }
    // Fold fills into the book: buys add cost, a vanished holding closes it.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.side !== 'buy') continue;
      const b = this.#book.get(f.mint);
      if (b !== undefined) b.spentSol += Number(BigInt(f.quote_lamports)) / LAMPORTS;
    }
    for (const mint of [...this.#book.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((o) => o.order.mint === mint)) {
        this.#book.delete(mint);
      }
    }

    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;
    const pendingMints = new Set([...state.pending.values()].map((o) => o.order.mint));
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // Exits and ladder rungs for open positions first.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= capOrders) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      let b = this.#book.get(mint);
      if (b === undefined) {
        b = {
          entrySlot: batch.slot,
          avgEntry: Number(holding.cost_lamports) / Number(holding.token_amount),
          peak: price,
          lastPeakSlot: batch.slot,
          spentSol: Number(holding.cost_lamports) / LAMPORTS,
          tp1Done: false,
          tp2Done: false,
        };
        this.#book.set(mint, b);
      }
      b.avgEntry = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (price > b.peak) {
        b.peak = price;
        b.lastPeakSlot = batch.slot;
      }
      const gain = price / b.avgEntry;
      const peakGain = b.peak / b.avgEntry;
      const held = batch.slot - b.entrySlot;
      let sellFrac = 0;
      if (gain <= p.stopFrac) sellFrac = 1;
      else if (peakGain >= p.trailArm && price <= b.peak * p.trailFrac) sellFrac = 1;
      else if (!b.tp1Done && gain >= p.tp1Gain) {
        sellFrac = p.tp1Frac;
        b.tp1Done = true;
      } else if (!b.tp2Done && gain >= p.tp2Gain) {
        sellFrac = p.tp2Frac;
        b.tp2Done = true;
      } else if (held >= p.timeStopSlots && gain < p.timeGain) sellFrac = 1;
      else if (held >= p.maxHoldSlots) sellFrac = 1;
      else if (batch.slot - b.lastPeakSlot >= p.stagnantSlots && gain < 1.25) sellFrac = 1;

      if (sellFrac > 0) {
        const tokens = sellFrac >= 1 ? holding.token_amount : (holding.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
          pendingMints.add(mint);
        }
        continue;
      }
      // Ladder rung: build the stake while price is still near our entry.
      if (b.spentSol < p.ladderTotalSol && gain <= p.ladderMaxGain) {
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(Math.min(p.ladderTotalSol - b.spentSol, p.ladderRungSol) * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount >= 20_000_000n && free >= amount + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
          pendingMints.add(mint);
          free -= amount + tx;
        }
      }
    }

    // Fresh burst entries, in the order this batch touched them.
    let committed = state.committedPositionCount();
    for (const mint of new Set(touched)) {
      if (orders.length >= capOrders || committed >= state.hello.caps.max_open_positions) break;
      const t = this.#tape.get(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      if (t.entered || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (batch.slot - t.createdSlot > p.maxAgeSlots || t.trades < p.minTrades) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < p.realLoSol || realSol > p.realHiSol) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (price / LAUNCH_PRICE > p.maxLaunchMult) continue;
      if (t.recent.length < p.window) continue;
      const buyers = new Set<string>();
      for (const r of t.recent) if (r.isBuy) buyers.add(r.user);
      if (buyers.size < p.minBuyers) continue;
      const mom = price / t.recent[0].price;
      if (mom < p.momMin || mom > p.momMax) continue;
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round(p.probeSol * LAMPORTS));
      const amount = cap < want ? cap : want;
      if (amount < 50_000_000n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      pendingMints.add(mint);
      t.entered = true;
      committed += 1;
      free -= amount + tx;
    }
    return orders;
  }
}
