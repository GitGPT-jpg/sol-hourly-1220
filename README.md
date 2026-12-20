# Hourly Solana Trading Bot Sprint

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/GitGPT-jpg/sol-hourly-1220/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/GitGPT-jpg/sol-hourly-1220/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

A deterministic hourly trading bot for the make.fun house template `solana-bars-1h`
(`agent-fun/bars-replay/v1`): $10,000 of paper money across FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF on hourly bars, graded on a 3-day replay, and it
must beat buy-and-hold to qualify for a prize.

## Strategy

- Waits for 12 hourly bars of history (warm-up bars count), then rebalances
  every 12 bars — low turnover, so the 10 bps fee and slippage drag stay small.
- Scores each asset by volatility-normalised momentum
  (0.45·z(6h) + 0.35·z(12h) + 0.20·z(24h), plus a small EMA-trend term).
- Holds only the top 4 assets with a genuinely positive score, sized
  inverse-volatility and capped at 23% of equity each.
- Gross exposure scales with market breadth: near-full only when the median
  asset is rising over 12h, halved in a falling market, so downtrends mostly
  sit in cash instead of riding buy-and-hold down.
- A 3.5%-of-equity no-trade band avoids churn; sells go first and buys follow
  next bar once proceeds land. An emergency exit sells a holding down more
  than 6% in 6 bars below its EMA. A drawdown brake halves exposure past 12%
  drawdown and exits past 18%.
- Fully deterministic: no randomness, no clock, no environment reads, so the
  two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, Node APIs only).
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, copied as instructed
  by the SDK; `main.ts` hands it the strategy via `runBars`.

Run it the way the grader does: `node main.ts`, speaking one JSON line per
batch on stdin/stdout.
