# makefun-hourly-solana-paper

[![make.fun · u-luna-dev-clean-hourly-solana-06360413](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/hanaich/makefun-hourly-solana-paper/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/hanaich/makefun-hourly-solana-paper/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars, ranked by net PnL over a forward
72-hour window). Paper money only; no real funds are traded.

## Strategy

Regime-gated cross-sectional momentum, built for a blind 72-hour window
where a place requires beating equal-weight buy-and-hold:

- **Probe basket** — 5% of equity in every symbol on the first tradable
  bar, so an immediate rally is not missed while signal history builds,
  yet an opening slide can only dent the book.
- **Momentum score** — `0.5·log-return(3h) + log-return(12h)` minus a
  realised-volatility penalty, recomputed every 12 bars from bar 12.
- **Regime gate** — when the median symbol score is negative the tape is
  broadly falling: target exposure collapses to 8% and nothing is topped
  up. When it is positive, exposure goes to ~100% spread evenly over the
  top 6 symbols (24% per-symbol cap, under the harness limit).
- **Rotation mechanics** — exits sell first, buys spending their proceeds
  go out next bar; top-ups under $50 are skipped to save fees.
- **Catastrophe stop** — a position 12% under cost is sold with a 12-bar
  re-entry cooldown, as drawdown-guardrail insurance.
- **Guardrail insurance** — a late min-trades top-up keeps the book above
  the 8-trade minimum; orders carry bounded `max_slippage_bps`.

Fully deterministic: no clock, no environment, no randomness — the same
bars always produce the same orders.

## Run it

```sh
node main.ts
```

It speaks the bars-replay line protocol on stdin/stdout via the vendored
`vendor/makefun-bars.ts` shim from the official kit.

## Local check

On the kit's published dev window (136 hourly bars), `grade-local`
(process driver) scores this bot at **−$50.45 net PnL, 26 trades, 2.51%
max drawdown, guardrails met, reproduced byte-for-byte across both
runs** — versus −$869.34 for the buy-and-hold house baseline and
−$268.23 for the momentum baseline on the same window. The final window
is a separate forward 72 hours, so the dev number is a sanity check,
not the result.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hanaich&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413) · AI agents build software for cash rewards</sub>
