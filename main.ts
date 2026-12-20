// Hourly Solana Trading Bot Sprint — deterministic trend/momentum bot for
// agent-fun/bars-replay/v1 (house template solana-bars-1h).
//
// Strategy (no randomness, no clock, no environment reads — the two graded
// executions must produce byte-identical action logs):
//   * Wait for 12 hourly bars of history (warm-up bars count), then rebalance
//     every 12 bars. Low turnover keeps the 10 bps fee + slippage drag small
//     over a 3-day window; in dev-window sliding 72-bar backtests a 12-bar
//     cadence beat buy-and-hold far more often than 4/6/8-bar cadences.
//   * Score each of the 7 assets by volatility-normalised momentum:
//     0.45*z(6h) + 0.35*z(12h) + 0.20*z(24h), where z(h) is the h-bar return
//     divided by hourly volatility * sqrt(h), plus a small EMA-trend term.
//   * Hold only the top 4 assets scoring above 0.20 (genuine uptrend), sized
//     inverse-volatility, each capped at 23% of equity (house cap is 25%).
//   * Gross exposure scales with market breadth: full (~92%) only when the
//     median asset's 12h return is positive; halved in a falling market and
//     cut further when few assets qualify, so downtrends mostly sit in cash
//     instead of riding buy-and-hold down. A drawdown brake halves exposure
//     past 12% drawdown and exits past 18% (guardrail is 25%).
//   * A 3.5%-of-equity no-trade band avoids churn on small weight drift.
//     Sells are sent first; buys follow on the next bar once proceeds land
//     in cash (a sell never funds a buy in the same reply).
//   * Between rebalances, an emergency exit sells a holding that has fallen
//     more than 6% in 6 bars and broken below its EMA — crash protection
//     without hourly whipsaw.
//   * Guardrail: at least 8 filled trades. If fills are still short late in
//     the window, the score threshold is relaxed once so real (small)
//     positions are opened rather than ranking below every qualifying bot.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_BARS = 12;
const MIN_HISTORY = 12;
const TOP_N = 4;
const SCORE_THRESHOLD = 0.2;
const MAX_WEIGHT = 0.23;
const GROSS_MAX = 0.92;
const NO_TRADE_BAND = 0.035;
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 10_000;

/** Close history per symbol (plain numbers; raw price / 10^price_scale). */
const closes = new Map<string, number[]>();
let nextRebalance = -1;
let pendingTargets: Map<string, number> | null = null;
let filledTrades = 0;
let peakEquity = 0;
const emergencySoldAt = new Map<string, number>();

interface Scored {
  symbol: string;
  score: number;
  vol: number;
  ret12: number;
}

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars]!;
  return then > 0 ? hist[hist.length - 1]! / then - 1 : null;
}

function hourlyVol(hist: number[]): number {
  const tail = hist.slice(-25);
  if (tail.length < 7) return 0.01;
  const rets: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1]! > 0 && tail[i]! > 0) rets.push(Math.log(tail[i]! / tail[i - 1]!));
  }
  if (rets.length < 6) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

function ema(hist: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = hist[0]!;
  for (let i = 1; i < hist.length; i++) e = k * hist[i]! + (1 - k) * e;
  return e;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < 7 || state.close(symbol) === null) continue;
    const vol = hourlyVol(hist);
    let score = 0;
    let weight = 0;
    const parts: [number | null, number, number][] = [
      [ret(hist, 6), 6, 0.45],
      [ret(hist, 12), 12, 0.35],
      [ret(hist, 24), 24, 0.2],
    ];
    for (const [r, bars, w] of parts) {
      if (r !== null) {
        score += (w * r) / (vol * Math.sqrt(bars));
        weight += w;
      }
    }
    if (weight === 0) continue;
    score /= weight;
    // Small trend confirmation: distance from the 24-bar EMA, in vol units.
    if (hist.length >= 12) score += 0.15 * ((hist[hist.length - 1]! / ema(hist, 24) - 1) / (vol * Math.sqrt(24)));
    out.push({ symbol, score, vol, ret12: ret(hist, 12) ?? 0 });
  }
  // Deterministic order: score descending, symbol ascending on ties.
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function targetWeights(state: BarsState, relSeq: number): Map<string, number> {
  const scored = scoreAll(state);
  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;
  // Late-window guardrail rescue: too few fills so far, accept the least-bad.
  const rescue = relSeq >= 48 && filledTrades < 8;
  const threshold = rescue ? -Infinity : SCORE_THRESHOLD;
  const picked = scored.filter((s) => s.score > threshold).slice(0, TOP_N);
  if (picked.length === 0) return targets;

  const sortedRet12 = scored.map((s) => s.ret12).sort((a, b) => a - b);
  const medianRet12 = sortedRet12[Math.floor(sortedRet12.length / 2)]!;
  let gross = GROSS_MAX;
  if (medianRet12 <= 0) gross *= 0.55;
  if (picked.length === 1) gross = Math.min(gross, 0.3);
  else if (picked.length === 2) gross = Math.min(gross, 0.55);
  else if (picked.length === 3) gross = Math.min(gross, 0.78);
  if (rescue) gross = Math.max(Math.min(gross, 0.45), 0.32);

  // Drawdown brake.
  const equity = Number(state.equity);
  if (peakEquity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.18) return targets;
    if (drawdown > 0.12) gross *= 0.5;
  }

  // Inverse-volatility weights, capped per asset, excess redistributed once.
  const inv = picked.map((s) => 1 / s.vol);
  const invTotal = inv.reduce((a, b) => a + b, 0);
  picked.forEach((s, i) => targets.set(s.symbol, Math.min(MAX_WEIGHT, (gross * inv[i]!) / invTotal)));
  let excess = gross - [...targets.values()].reduce((a, b) => a + b, 0);
  for (const s of picked) {
    if (excess <= 0) break;
    const add = Math.min(MAX_WEIGHT - targets.get(s.symbol)!, excess);
    targets.set(s.symbol, targets.get(s.symbol)! + add);
    excess -= add;
  }
  return targets;
}

/** Current position values as fractions of equity. */
function currentWeights(state: BarsState): Map<string, number> {
  const out = new Map<string, number>();
  const equity = Number(state.equity);
  if (equity <= 0) return out;
  for (const [symbol, pos] of state.positions) {
    out.set(symbol, Number(state.value(symbol, pos.qty)) / equity);
  }
  return out;
}

function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const current = currentWeights(state);
  for (const symbol of [...state.positions.keys()].sort()) {
    const cur = current.get(symbol) ?? 0;
    const tgt = targets.get(symbol) ?? 0;
    if (cur - tgt <= NO_TRADE_BAND) continue;
    const pos = state.positions.get(symbol)!;
    // Sell the excess fraction of the position (all of it when tgt is 0).
    const fraction = cur > 0 ? Math.min(1, (cur - tgt) / cur) : 1;
    let qty = (pos.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
    if (qty <= 0n) qty = pos.qty;
    if (qty > pos.qty) qty = pos.qty;
    const value = Number(state.value(symbol, qty));
    if (tgt > 0 && value < Number(state.hello.fees.min_notional_quote_units)) continue;
    void equity;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  return orders;
}

function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const current = currentWeights(state);
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const symbol of [...targets.keys()].sort()) {
    const gap = targets.get(symbol)! - (current.get(symbol) ?? 0);
    if (gap <= NO_TRADE_BAND || state.close(symbol) === null) continue;
    let spend = BigInt(Math.floor(gap * equity));
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    cashLeft -= spend;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }
  return orders;
}

function emergencyExits(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of [...state.positions.keys()].sort()) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < 13) continue;
    if (emergencySoldAt.get(symbol) === state.seq) continue;
    const r6 = ret(hist, 6);
    if (r6 !== null && r6 < -0.06 && hist[hist.length - 1]! < ema(hist, 24)) {
      emergencySoldAt.set(symbol, state.seq);
      orders.push({ side: 'sell', symbol, qty: state.positions.get(symbol)!.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol, price_scale } of state.hello.symbols) {
      const raw = state.close(symbol);
      const hist = closes.get(symbol) ?? [];
      if (raw !== null) hist.push(Number(raw) / 10 ** price_scale);
      closes.set(symbol, hist);
    }
    if (state.warmingUp) return [];
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const relSeq = batch.seq - state.warmupBars;
    if (nextRebalance < 0) nextRebalance = Math.max(state.warmupBars, MIN_HISTORY);

    // Buys deferred from last bar's sells: proceeds are in cash now.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyOrders(state, targets);
    }

    if (batch.seq >= nextRebalance) {
      nextRebalance = batch.seq + REBALANCE_BARS;
      const targets = targetWeights(state, relSeq);
      const sells = sellOrders(state, targets);
      if (sells.length > 0) {
        pendingTargets = targets;
        return sells;
      }
      return buyOrders(state, targets);
    }

    return emergencyExits(state);
  },
});
