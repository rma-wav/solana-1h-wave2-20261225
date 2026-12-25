# Solana 1h Breadth Breakout Bot (Wave 2)

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/rma-wav/solana-1h-wave2-20261225/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/rma-wav/solana-1h-wave2-20261225/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic TypeScript bot for the `bars-replay/v1` Solana 1h basket
(`solana-bars-1h`), scored on net PnL over the 72-hour forward window
(`bars-forward-72h`), where the top 10 entries beating the house baseline
are paid. Paper trading only; no real funds, no fees paid by the bot
beyond the harness's modelled trading fees.

## Strategy

Wave 2 is a deliberate material variation on the earlier hourly Solana
entry, not a parameter tweak:

- **Basket-breadth regime** (was per-symbol volatility expansion /
  compression). Gross exposure is licensed by agreement across the
  basket: share of symbols above EMA18 plus median 8h return sets a
  risk-on (95%), selective (78%) or defensive (42%, single name) ceiling.
- **Breakout-quality signal** (was EMA-gap trend blended with
  mean-reversion dip-buying; the dip sleeve is gone). Each symbol scores
  on Donchian-24 proximity, ATR-normalised 8h momentum and Kaufman
  efficiency ratio, with a trend gate below EMA18, an over-extension
  penalty past 3.5 ATR above EMA9, a pullback-in-uptrend bonus and a
  crash veto on fast 6h slides.
- **Top-2 inverse-vol rotation** (was top-3 squared-desire). In a 72-bar
  window, concentration is what can clear a beat-the-baseline bar;
  inverse-vol weighting stops the wildest name dominating the pair. A
  small probe sleeve samples the least-bad name when nothing clears the
  score floor, so a falling tape still produces trades.
- **Different risk brakes**: per-position trailing stop (-6% or 6 ATR
  from the peak close since entry, checked every bar), a continuous
  drawdown throttle instead of steps, volatility-targeted gross,
  rebalances every 3 bars with a wider 7% no-trade band for fee
  discipline, faster 34%-of-equity entry tranches, no new buys after
  scored bar 64, a late glide to 40% gross from bar 66 so the forced
  end-of-window flatten stays small, and a scheduled activity guard
  that trims 40% of the largest holding mid-window if trade count is
  still low.

Fully deterministic: no clock, no randomness, no environment or network
reads — all state derives from the bars received, so two runs produce
byte-identical action logs.

## Backtest

`tools/backtest.ts` spawns the real bot over the wire protocol on seeded
synthetic hourly tapes (25 bps fee, 10 bps slippage, constant-product
impact against a $2M pool, 72 scored bars, with and without a 24-bar
warm-up), across rising, falling, chopping and crash-recover regimes.
Note the synthetic harness is single-symbol, which understates a
breadth/rotation strategy designed for the full basket:

```
== rising: bot $1582.42 vs BH $6468.15
== falling: bot $-762.63 vs BH $-7996.72
== chopping: bot $-617.71 vs BH $-345.58
== crash-recover: bot $4026.54 vs BH $7335.56
TOTAL bot $4228.62 vs BH $5461.40 | min trades 4 | worst maxDD 4.73%
determinism: byte-identical
```

The bot gives up much of a single-asset moonshot and a little of a
choppy tape in exchange for avoiding most of a falling tape and keeping
worst drawdown at 4.73%; on the real basket, top-2 rotation into the
strongest names is the intended source of baseline-beating upside.

## Run

Requires Node.js 22 or newer (runs TypeScript directly, no dependencies).
The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout:

```sh
node main.ts
```

Local synthetic backtest:

```sh
node tools/backtest.ts
```

## License

MIT
