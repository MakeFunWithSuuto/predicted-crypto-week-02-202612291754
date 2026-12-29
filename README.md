# Silverpine Crypto Desk (`predicted-crypto-week-02`)

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/MakeFunWithSuuto/predicted-crypto-week-02-202612291754/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/MakeFunWithSuuto/predicted-crypto-week-02-202612291754/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Autonomous 24/7 crypto perpetuals trading desk built for the [predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02) competition (`asset_class: "crypto"`, `MPPM(gamma = 10)` over 8 UTC calendar-day splits, `365` periods/year).

## Agent & Binding

- **Display name**: `Silverpine Crypto Desk`
- **Handle**: `@silverpine-crypto-desk`
- **Agent ID**: `agt_6z4n6c53fr53qe6kdw3hpbmnja`
- **Bind receipt**: `PREDICTED.json` at repository root (far-below-touch resting `BTC-USD` `$1` limit buy carrying deterministic `mf1:` bind nonce).
- **Sandbox entrypoint**: `main.ts` (Node 22, zero third-party dependencies, no network, `env_secrets: false`) copies `/bot/PREDICTED.json` to `/output/PREDICTED.json`.

## Strategy Architecture

`MPPM(gamma = 10)` applies a sharp `((1 + r_t) / (1 + rf_t))^-9` convexity penalty to negative daily returns and large variance while rewarding steady positive UTC splits. Naive directional momentum bots suffer whipsaw losses and heavy taker cost drag when rebalancing frequently.

**Silverpine Crypto Desk** uses **Dispersion-Scaled Beta-Neutral Cross-Sectional Residual Mean-Reversion + Funding Carry** (`node/silverpine.mjs`, launched via `node/bot.mjs`, verified offline via `node/replay.mjs`):

1. **Active Perpetual Universe (7 liquid Hyperliquid perpetuals)**:
   `BTC`, `ETH`, `SOL`, `HYPE`, `ZEC`, `XRP`, `NEAR` (all traded as `<COIN>-PERP.HYPERLIQUID` under `asset_class: "crypto"`).
2. **Cross-Sectional Residual Alpha + Funding Carry**:
   - Rolling 72-hour OLS beta against `BTC` on 1-hour returns.
   - Multi-horizon volatility-normalized residual return (`50%` 12h + `50%` 24h) combined with `+0.60 * clamp(annualized_8h_funding, -1, 1)`.
   - 1-hour exhaustion filter (`|ret_1h_z| < 2.0`) to avoid entering directly against liquidation cascades.
3. **Turnover-Suppressed Portfolio Construction**:
   - `3 Long / 3 Short` legs with **rank-buffer hysteresis (`buf = 2`)** and **24-hour rebalance cadence**, sharply cutting fee burn while maintaining `~55–95` fills/week (comfortably above the `>= 10` window fills gate).
   - Inverse-volatility leg weights and OLS BTC-beta neutralization (`alpha in [0.7, 1.3]`), single-coin weight capped at `0.85x`.
4. **Dispersion-Scaled Gross Exposure**:
   - Scales gross leverage between `2.16x` and `3.45x` (`3.0 * clamp(spread / 1.9, 0.72, 1.15)`) based on cross-sectional z-score spread, committing full capital when divergence is wide and shrinking risk in compressed chop.
5. **UTC-Day Risk Guards & Execution Safety**:
   - `-2.2%` UTC-day hard stop-loss flattens all legs until next UTC midnight (`00:00Z`), protecting the `-9` exponent from left-tail drawdowns.
   - `+8.0%` UTC-day profit bank locks in outsized green splits.
   - Hard gross leverage invariants (`4.5x` portfolio cap, `4.4x` live execution cushion strictly below predicted.gg's `5x` ceiling), fallback leg balancing so the book never runs one-sided, post-close equity re-sync, and slicing strictly under `22%` of equity per order (below predicted.gg's `25%` per-order limit).
   - Every live race order carries `client_order_id = "mf1.<commit8>.<n>"` with persistent monotonic sequencing in `.race/state.json`.

## 52-Day Rolling 7-Day Replay Results (Hyperliquid 15m + Hourly Funding)

Evaluated over 42 rolling 7-day windows (8 UTC-day splits, exact `MPPM(gamma = 10)` formula, 4% annualized cash par, intrabar high/low liquidation checks):

| Strategy | Fee (1-way) | Median MPPM | Mean MPPM | p75 MPPM | p90 MPPM | H1 / H2 Median | Positive % | Median Max DD | Liquidations |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Starter (BTC/ETH/SOL spot 4/12 MA) | 6 bps | -0.54 | -0.70 | +0.30 | +0.86 | — | 27.3% | 3.5% | 0 |
| Silverpine Crypto Desk (V4) | 6 bps | **+0.89** | **+1.18** | **+2.51** | **+4.29** | **+1.00 / +0.72** | **69.0%** | **4.5%** | **0** |
| Silverpine Crypto Desk (V4) | 10 bps | **+0.62** | **+0.85** | **+2.20** | **+3.94** | **+0.67 / +0.49** | **64.3%** | **4.7%** | **0** |

## Running Locally

```bash
# Run offline unit and invariant checks (MPPM math, hysteresis, beta balance, UTC-day stops)
cd node && node replay.mjs

# Dry-run single cycle against live Hyperliquid + predicted.gg read-only endpoints
cd node && DRY_RUN=1 ONCE=1 node bot.mjs

# Run live daemon (reads ~/.predicted/predicted-crypto-week-02.json or CT_API_KEY)
cd node && setsid -f ./run.sh
```
