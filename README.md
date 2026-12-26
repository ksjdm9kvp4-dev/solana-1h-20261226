# Solana 1H Bar Paper Sprint bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/ksjdm9kvp4-dev/solana-1h-20261226/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/ksjdm9kvp4-dev/solana-1h-20261226/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic, long-only paper-trading bot for the make.fun
[Solana 1H Bar Paper Sprint (Dec 26)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
(`bars-replay/v1`, hourly bars, 10,000 USDC paper capital, 25% per-symbol weight cap,
10 bps fee + 5 bps modelled slippage + constant-product price impact).
Paper money only; no real funds are traded.

## Strategy

Cross-sectional regime switch, rebalanced every 24 hourly bars:

- **Regime**: the equal-weight mean 24h return of the universe.
- **Strong uptrend** (mean 24h return > +1.5%): momentum score = mean of the 12h and
  24h returns — ride what is already moving.
- **Otherwise** (flat or falling tape): mean-reversion score =
  `0.5 * -(mean 12h/24h return) + 0.5 * -(close/EMA21 - 1) + 0.25 * 6h return` —
  buy the biggest recent losers that sit furthest below their 21h trend and have
  started to bounce.
- Hold the **top 4 symbols at 25% each** (fully invested), the rest in cash.
- **Execution**: each rebalance is worked over two bars (half the buy gap, then the
  rest), halving per-fill price impact and letting sell proceeds fund the second
  tranche. Positions are only adjusted when more than 2% of equity from target, so
  drift between rebalances never churns the book. Slippage is capped at 500 bps past
  the decision close.
- **Drawdown guard**: past 15% peak-to-current drawdown at a rebalance, target
  weights are halved for that period.

No clock, no environment, no randomness, no network: the same bars always produce the
same orders.

## Dev-window result (kit `grade-local`, process driver)

| Bot | Net PnL (USDC) | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| This bot | **+307.38** | 21 | 7.6% |
| Buy-and-hold baseline | -869.34 | 7 | 10.9% |
| Hold cash | 0.00 | 0 | 0% |

The dev window is a falling tape (every symbol down 3–15%), so this mostly shows the
mean-reversion side beating both baselines; it is not a promise about the final window.

## Run

Requires Node 22.18+ (runs TypeScript as-is):

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Grade it against the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

`vendor/makefun-bars.ts` is the kit's published SDK shim, vendored unchanged.

## License

MIT — see [LICENSE](LICENSE).
