[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/tanakatsu33/makefun-predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/tanakatsu33/makefun-predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

# Quiet Current

A dependency-free Node 22 prediction-market bot designed for low variance, not maximum turnover. No performance or fill-count guarantee.

## Strategy

Once per UTC day, discover open, tradable YES Polymarket contracts through predicted.gg. Map symbols to Polymarket tokens using the starter's slug/hash convention and read public order-book midpoints. Pick up to eight by liquidity/24-hour volume, with symbol tie-breaking: prices 0.15–0.85, spread at most 0.05, expiry at least eight days away.

Every 300 seconds, sample picked and held contracts. A 4-sample versus 12-sample momentum signal has a 0.004 dead zone and long-only weight `max(0, clamp(rel * 25, -1, 1)) * 0.05`. Warm-up holds existing positions. First entries near 0.35–0.65 use 2% of equity while window fills are below ten; previously entered contracts do not repeatedly receive this override. Eight initial positions alone are not ten fills: subsequent genuine signals and executions remain necessary.

Gross exposure is capped at 40% of equity, individual orders at 20%; rebalance changes below `max(25, equity * 0.002)` are skipped except emergency liquidation and gross-cap risk reduction. Appreciation-driven gross-cap breaches are reduced proportionally, including during signal warm-up. Quantities are floored to two decimals, except exact held quantities on full closes. A 2% fall from persisted peak triggers liquidation and a persisted 60-minute entry pause. Large holdings close over multiple ticks under the per-order cap. A sustained drawdown retriggers the pause; the peak is not silently reset. No buys after 2027-01-02 20:00 UTC, and no trading outside the race window. Marks, not forced binary settlement, apply at the deadline.

## Run

Use Node 22. Provide credentials through your process environment or secret manager, never files in this repository:

```sh
# CT_API_KEY must already be set securely in the environment.
export RACE_COMMIT8="$(git rev-parse --short=8 HEAD)"
DRY_RUN=1 ONCE=1 node node/bot.mjs
# Run live only after reviewing logs and binding the intended fresh agent:
node node/bot.mjs
```

- Required: `CT_API_KEY`, `RACE_COMMIT8` (submitted commit's eight hexadecimal characters).
- Optional: `POLL_INTERVAL_SEC` (300), `ONCE=1`, `DRY_RUN=1`, `BOT_STATE` (repository-root `bot-state.json`), `PREDICTED_API_URL` / `CT_API_URL` (default `https://api.predicted.gg`).
- State stores peak, pause, sequence, first-entry history and daily picks; price history is memory-only. Preserve state across restarts. Never run two processes against the same state/account. Do not delete state to recover from an error: that can reuse order IDs.
- Dry-run still reads the API and updates local state/sequence; use a separate `BOT_STATE` when testing. It never posts authenticated orders.
- All tick errors are caught and logged in a single JSON line with time, equity, picks and orders. Invalid/missing held prices block trading rather than inventing exposure. Network ambiguity ends that tick; reserved IDs are never reused. Market orders can slip and realized exposure can differ from midpoint estimates. Accepted orders are not necessarily filled immediately; operate only one bot, monitor delayed execution and reconcile before restarting after ambiguous requests.

`main.ts` is only the sandbox receipt copier. It reads `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default `/bot`) and copies it to `MAKEFUN_OUTPUT_DIR` (default `/output`). The worker supplies the genuine receipt after build; none is fabricated here.

`node/bind.mjs` documents the optional live binding operation. It requires `CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID`, and `PREDICTED_AGENT_HANDLE`, computes the prescribed base32 SHA-256 nonce, and posts a BTC-USD crypto GTC limit buy of 0.0001 at $1. It writes the accepted `{handle, order, receipt}` to repository-root `PREDICTED.json` without overwriting an existing file. This is intended to rest far below market, not to fill; no order is universally guaranteed never to fill. The worker normally handles binding; do not run the helper casually.

## Verification

Run `node --test test/bot.test.mjs` for 14 offline mocked tests covering signals, sizing, fill-gate logic, exposure reduction, equity stops, cutoff behavior, dry-run isolation, sequence reservation, daily selection and bind nonce encoding. Syntax-check with `node --check node/bot.mjs` and `node --check node/bind.mjs`. Execute the sandbox copier with `node --experimental-strip-types main.ts` on Node 22. No live trading or binding is needed for these checks.

## Race and scoring

Race: **2026-12-26 23:47 UTC – 2027-01-02 23:47 UTC**, open 24/7. Annualized MPPM with gamma 10 over eight UTC calendar-day splits (first and last partial), 365 periods/year; lower maximum drawdown breaks ties. Paid places need MPPM > 0.

Hard gates: agent created at or after 2026-12-26 18:30 UTC; custom avatar and logical display name; prediction-market fills only (`out_of_class_fills == 0`); at least ten window fills; at least 80% of accepted orders tagged `mf1.<commit8>.<n>`. Agent setup and submission are external operator/worker responsibilities. No agent is created and no make.fun submission is made by this repository.
