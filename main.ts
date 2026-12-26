// Solana 1H paper-trading bot for make.fun (bars-replay/v1, long only, deterministic).
//
// Strategy: cross-sectional regime switch, rebalanced every 24 hourly bars.
//   - Market regime: the equal-weight mean 24h return of the universe.
//   - Strong uptrend (mean 24h return > +1.5%): momentum score = mean(12h, 24h return).
//   - Otherwise (flat/down tape): mean-reversion score =
//       0.5 * -(mean(12h, 24h return))          // biggest recent losers
//     + 0.5 * -(close / EMA21 - 1)              // furthest below its 21h trend
//     + 0.25 * 6h return                        // already starting to bounce
//   - Hold the top 4 symbols at the per-symbol weight cap (25% each = fully invested),
//     everything else in cash. No shorts, no leverage (the harness forbids both anyway).
//
// Execution: a rebalance decided on bar k is worked over two bars (half the buy gap on
// bar k, the rest on bar k+1), which halves the constant-product price impact of each
// fill and lets sell proceeds (which land at the next open) fund the second tranche.
// Positions are only trimmed/topped up when they are more than 2% of equity away from
// target, so price drift between rebalances never churns the book. Orders cap slippage
// at 500 bps past the decision close: wide enough to fill through the modelled impact,
// tight enough to refuse a liquidity-gap print.
//
// Risk guard: if equity is more than 15% below its running peak at a rebalance, target
// weights are halved for that period (the harness disqualifies past 25% drawdown, and a
// halved book in a falling tape both slows the bleed and keeps cash to re-enter with).
//
// Determinism: no clock, no environment, no randomness; only the bars the harness sends.
// The first rebalance waits for 24 bars of history so every score is fully formed.

import { BPS, runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const REBALANCE_BARS = 24;
const TOP_N = 4;
const EMA_SPAN = 21;
const UPTREND_MEAN_24H = 0.015;
const BAND_BPS = 200n; // 2% of equity: ignore smaller gaps to target
const MAX_SLIPPAGE_BPS = 500;
const DRAWDOWN_GUARD_BPS = 1500n; // halve target weights past 15% peak-to-current drawdown

/** Raw closes per symbol, in arrival order (ratios are scale-free, so raw units are fine). */
const closes = new Map<string, number[]>();
/** Target weight per symbol in bps of equity; symbols absent here target zero. */
let target = new Map<string, bigint>();
/** Bars of execution left for the current target (2 at a rebalance, then 1, then 0). */
let execLeft = 0;
/** Seq of the next rebalance decision; set from hello so a warm-up counts as history. */
let nextRebalance = REBALANCE_BARS;
/** Running peak equity (quote units), for the drawdown guard. */
let peakEquity = 0n;

function ret(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= lookback) return null;
  return h[h.length - 1] / h[h.length - 1 - lookback] - 1;
}

function ema(symbol: string, span: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < span) return null;
  let v = 0;
  for (let i = 0; i < span; i++) v += h[i];
  v /= span;
  const a = 2 / (span + 1);
  for (let i = span; i < h.length; i++) v += a * (h[i] - v);
  return v;
}

/** Score every symbol that has a full 24h history; null until at least TOP_N qualify. */
function scores(symbols: readonly string[]): Map<string, number> | null {
  const rows: { symbol: string; r6: number; r12: number; r24: number; belowEma: number }[] = [];
  for (const symbol of symbols) {
    const r6 = ret(symbol, 6);
    const r12 = ret(symbol, 12);
    const r24 = ret(symbol, 24);
    const e = ema(symbol, EMA_SPAN);
    const h = closes.get(symbol);
    if (r6 === null || r12 === null || r24 === null || e === null || h === undefined) continue;
    rows.push({ symbol, r6, r12, r24, belowEma: h[h.length - 1] / e - 1 });
  }
  if (rows.length < TOP_N) return null;
  const mean24 = rows.reduce((a, r) => a + r.r24, 0) / rows.length;
  const out = new Map<string, number>();
  for (const r of rows) {
    out.set(
      r.symbol,
      mean24 > UPTREND_MEAN_24H
        ? (r.r12 + r.r24) / 2
        : 0.5 * (-(r.r12 + r.r24) / 2) + 0.5 * -r.belowEma + 0.25 * r.r6,
    );
  }
  return out;
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(REBALANCE_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(bar.c));
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;

    if (batch.seq >= nextRebalance) {
      const sc = scores(state.hello.symbols.map((s) => s.symbol));
      if (sc !== null) {
        // Stable sort: ties keep universe order, so the choice is deterministic.
        const ranked = [...sc.entries()].sort((a, b) => b[1] - a[1]);
        let weight = BigInt(Math.min(2500, state.hello.caps.max_weight_bps));
        const drawdownBps =
          peakEquity > 0n ? ((peakEquity - state.equity) * BPS) / peakEquity : 0n;
        if (drawdownBps > DRAWDOWN_GUARD_BPS) weight /= 2n;
        target = new Map(ranked.slice(0, TOP_N).map(([symbol]) => [symbol, weight]));
        execLeft = 2;
        nextRebalance = batch.seq + REBALANCE_BARS;
      }
      // Not enough history yet: retry on the next bar.
    }
    if (execLeft <= 0) return [];
    const firstTranche = execLeft === 2;
    execLeft--;

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const band = (state.equity * BAND_BPS) / BPS;
    const orders: OrderInput[] = [];

    // Sells first: trim anything more than the band above its target weight.
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) continue;
      const value = state.value(symbol, held.qty);
      const want = ((target.get(symbol) ?? 0n) * state.equity) / BPS;
      if (value - want <= band) continue;
      // Sell the excess fraction of the position (the whole position when target is 0
      // and the excess is effectively all of it).
      const qty = value > 0n ? (held.qty * (value - want)) / value : held.qty;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
      }
    }

    // Buys: close half the remaining gap on the first tranche, all of it on the second.
    // A sell's proceeds never fund a buy in the same reply, so spend only current cash.
    let cash = state.cash;
    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= caps.max_orders_per_bar) break;
      const weight = target.get(symbol);
      if (weight === undefined || state.close(symbol) === null) continue;
      const held = state.positions.get(symbol);
      const value = held === undefined ? 0n : state.value(symbol, held.qty);
      const want = (weight * state.equity) / BPS;
      const gap = want - value;
      if (gap <= band) continue;
      let spend = firstTranche ? gap / 2n : gap;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      } satisfies BuyInput);
      cash -= spend;
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
