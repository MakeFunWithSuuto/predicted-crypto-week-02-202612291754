// Deterministic strategy engine for Silverpine Crypto Desk (predicted-crypto-week-02).
//
// Model: Dispersion-Scaled Beta-Neutral Cross-Sectional Residual Mean-Reversion + Funding Carry
// Designed for annualized MPPM(gamma = 10) over 8 UTC calendar-day splits:
//   - Active universe: 7 liquid Hyperliquid perpetuals (BTC, ETH, SOL, HYPE, ZEC, XRP, NEAR)
//   - Alpha score: 50% 12h + 50% 24h vol-normalized BTC-residual return + 0.60 * clamped annualized 8h funding
//   - Exhaustion filter: skip fresh entries when |1h return z-score| > 2.0
//   - Portfolio: 3 Long / 3 Short, rank-buffer hysteresis (buf = 2) to cut fee-burning churn,
//                inverse-volatility leg sizing, and rolling 72h OLS BTC-beta neutralization
//   - Dispersion scaling: gross leverage = 3.0 * clamp(cross_section_spread / 1.9, 0.72, 1.15)
//   - MPPM(gamma = 10) UTC-day risk guards: -2.2% hard daily stop, +8.0% daily profit bank, 24h rebalance cadence

export const STRATEGY_CONFIG = {
  coins: ['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC', 'XRP', 'NEAR'],
  legCount: 3,
  rankHysteresis: 2,
  baseGrossLeverage: 3.0,
  hardGrossCap: 4.5,
  dispersionAnchor: 1.9,
  dispersionMinMult: 0.72,
  dispersionMaxMult: 1.15,
  maxCoinWeight: 0.85,
  horizonWeights: [
    { bars: 48, weight: 0.5 }, // 12 hours (48 x 15m)
    { bars: 96, weight: 0.5 }, // 24 hours (96 x 15m)
  ],
  volWindowBars: 96,
  betaWindowBars: 288, // 72 hours
  fundingTiltWeight: 0.6,
  exhaustionZLimit: 2.0,
  rebalanceCadenceMs: 24 * 3_600_000,
  driftDeadbandFrac: 0.3,
  utcDayStopLoss: 0.022,
  utcDayProfitBank: 0.08,
};

export function formatUtcDay(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

/** Rolling OLS beta of a coin against BTC using non-overlapping 1-hour (4-bar) returns. */
export function computeOlsBeta(btcCloses, coinCloses, windowBars = 288) {
  const len = Math.min(btcCloses.length, coinCloses.length);
  if (len < 20) return 1.0;
  const floorIdx = Math.max(4, len - windowBars);
  const bx = [];
  const cy = [];
  for (let i = len - 1; i >= floorIdx; i -= 4) {
    const bPrev = btcCloses[i - 4];
    const bCurr = btcCloses[i];
    const cPrev = coinCloses[i - 4];
    const cCurr = coinCloses[i];
    if (bPrev > 0 && cPrev > 0) {
      bx.push((bCurr - bPrev) / bPrev);
      cy.push((cCurr - cPrev) / cPrev);
    }
  }
  if (bx.length < 8) return 1.0;
  const meanB = bx.reduce((a, b) => a + b, 0) / bx.length;
  const meanC = cy.reduce((a, b) => a + b, 0) / cy.length;
  let cov = 0;
  let varB = 0;
  for (let i = 0; i < bx.length; i += 1) {
    const db = bx[i] - meanB;
    cov += db * (cy[i] - meanC);
    varB += db * db;
  }
  if (varB < 1e-12) return 1.0;
  return Math.max(0.3, Math.min(2.5, cov / varB));
}

/** Compute exact annualized MPPM(gamma = 10) over UTC-day split returns (365 periods/yr). */
export function computeMppmGamma10(splitReturns, splitDays, rfAnnual = 0.04) {
  if (!Array.isArray(splitReturns) || splitReturns.length === 0) return 0;
  let gSum = 0;
  for (let i = 0; i < splitReturns.length; i += 1) {
    const r = splitReturns[i];
    if (!(1 + r > 0)) return -100;
    const dt = splitDays?.[i] ?? 1;
    const rf = (1 + rfAnnual) ** (dt / 365) - 1;
    gSum += ((1 + r) / (1 + rf)) ** -9;
  }
  const avgG = gSum / splitReturns.length;
  return avgG > 0 ? (365 / -9) * Math.log(avgG) : -100;
}

/** Daily realized volatility estimated from 15-minute log returns. */
export function computeDailyVol(closes, windowBars = 96) {
  const n = closes.length;
  if (n < 16) return 0.04;
  const start = Math.max(1, n - windowBars);
  const lrs = [];
  for (let i = start; i < n; i += 1) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      lrs.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (lrs.length < 4) return 0.04;
  const mu = lrs.reduce((a, b) => a + b, 0) / lrs.length;
  const variance = lrs.reduce((acc, r) => acc + (r - mu) ** 2, 0) / lrs.length;
  return Math.max(0.005, Math.sqrt(variance * 96));
}

/**
 * Compute target USD signed notionals across the coin universe.
 * Returns null if insufficient history or if rank-buffer hysteresis preserves current legs.
 */
export function buildTargetPortfolio({
  closesByCoin,
  funding8hByCoin,
  positionsByCoin,
  equity,
  config = STRATEGY_CONFIG,
}) {
  const btcCloses = closesByCoin.BTC;
  if (!btcCloses || btcCloses.length < config.betaWindowBars + 4) {
    return null;
  }

  const btcLast = btcCloses[btcCloses.length - 1];
  const btcHorizonRet = {};
  for (const { bars } of config.horizonWeights) {
    const prev = btcCloses[btcCloses.length - 1 - bars];
    btcHorizonRet[bars] = prev > 0 ? (btcLast - prev) / prev : 0;
  }

  const rawEntries = [];
  const betaMap = {};
  const volMap = {};
  const ret1hZMap = {};

  for (const coin of config.coins) {
    const closes = closesByCoin[coin];
    if (!closes || closes.length < config.betaWindowBars + 4) continue;
    const lastPx = closes[closes.length - 1];
    const vol = computeDailyVol(closes, config.volWindowBars);
    const beta = coin === 'BTC' ? 1.0 : computeOlsBeta(btcCloses, closes, config.betaWindowBars);
    volMap[coin] = vol;
    betaMap[coin] = beta;

    const px1h = closes[closes.length - 5];
    const r1h = px1h > 0 ? (lastPx - px1h) / px1h : 0;
    ret1hZMap[coin] = r1h / (vol / Math.sqrt(24));

    let zScore = 0;
    for (const { bars, weight } of config.horizonWeights) {
      const oldPx = closes[closes.length - 1 - bars];
      const rawRet = oldPx > 0 ? (lastPx - oldPx) / oldPx : 0;
      const residual = rawRet - beta * btcHorizonRet[bars];
      const horizonVol = vol * Math.sqrt(bars / 96);
      zScore += weight * (residual / horizonVol);
    }

    const avgHourlyFunding = funding8hByCoin[coin] ?? 0;
    const annFunding = Math.max(-1.0, Math.min(1.0, avgHourlyFunding * 24 * 365));
    zScore += config.fundingTiltWeight * annFunding;

    rawEntries.push({ coin, z: zScore });
  }

  if (rawEntries.length < config.legCount * 2) return null;

  const meanZ = rawEntries.reduce((acc, row) => acc + row.z, 0) / rawEntries.length;
  const ranked = rawEntries
    .map((row) => ({ coin: row.coin, score: row.z - meanZ }))
    .sort((a, b) => a.score - b.score);

  const count = ranked.length;
  const rankIndex = new Map(ranked.map((row, idx) => [row.coin, idx]));
  const scoreMap = new Map(ranked.map((row) => [row.coin, row.score]));

  const heldLongs = Object.entries(positionsByCoin)
    .filter(([c, q]) => q > 0 && rankIndex.has(c))
    .map(([c]) => c);
  const heldShorts = Object.entries(positionsByCoin)
    .filter(([c, q]) => q < 0 && rankIndex.has(c))
    .map(([c]) => c);

  // Rank-buffer hysteresis: keep existing longs/shorts unless they drift well outside target ranks
  const longs = heldLongs.filter((c) => rankIndex.get(c) < config.legCount + config.rankHysteresis);
  const shorts = heldShorts.filter(
    (c) => rankIndex.get(c) >= count - (config.legCount + config.rankHysteresis),
  );

  for (const { coin } of ranked) {
    if (longs.length >= config.legCount) break;
    if (longs.includes(coin) || shorts.includes(coin)) continue;
    if (ret1hZMap[coin] < -config.exhaustionZLimit) continue;
    longs.push(coin);
  }

  for (let i = ranked.length - 1; i >= 0; i -= 1) {
    const { coin } = ranked[i];
    if (shorts.length >= config.legCount) break;
    if (shorts.includes(coin) || longs.includes(coin)) continue;
    if (ret1hZMap[coin] > config.exhaustionZLimit) continue;
    shorts.push(coin);
  }

  // Fallback completion: if extreme 1h moves filtered too many coins, fill missing legs cleanly
  // so the book never runs structurally one-sided.
  for (const { coin } of ranked) {
    if (longs.length >= config.legCount) break;
    if (!longs.includes(coin) && !shorts.includes(coin)) longs.push(coin);
  }
  for (let i = ranked.length - 1; i >= 0; i -= 1) {
    const { coin } = ranked[i];
    if (shorts.length >= config.legCount) break;
    if (!shorts.includes(coin) && !longs.includes(coin)) shorts.push(coin);
  }

  if (longs.length === 0 || shorts.length === 0) return null;

  const hasOpen = heldLongs.length > 0 || heldShorts.length > 0;
  const longsUnchanged =
    heldLongs.length === longs.length && longs.every((c) => heldLongs.includes(c));
  const shortsUnchanged =
    heldShorts.length === shorts.length && shorts.every((c) => heldShorts.includes(c));
  if (hasOpen && longsUnchanged && shortsUnchanged) {
    return null;
  }

  // Dispersion scaling: allocate fuller leverage when cross-sectional divergence is wide,
  // and trim exposure during compressed, noisy regimes to reduce variance and fee drag.
  const avgShortScore = shorts.reduce((acc, c) => acc + scoreMap.get(c), 0) / shorts.length;
  const avgLongScore = longs.reduce((acc, c) => acc + scoreMap.get(c), 0) / longs.length;
  const spread = avgShortScore - avgLongScore;
  const dispMult = Math.max(
    config.dispersionMinMult,
    Math.min(config.dispersionMaxMult, spread / config.dispersionAnchor),
  );
  const effectiveGross = config.baseGrossLeverage * dispMult;
  const sideBudget = effectiveGross / 2;

  const invVolL = Object.fromEntries(longs.map((c) => [c, 1 / Math.max(0.015, volMap[c])]));
  const sumInvL = Object.values(invVolL).reduce((a, b) => a + b, 0);
  const wLong = Object.fromEntries(longs.map((c) => [c, (sideBudget * invVolL[c]) / sumInvL]));

  const invVolS = Object.fromEntries(shorts.map((c) => [c, 1 / Math.max(0.015, volMap[c])]));
  const sumInvS = Object.values(invVolS).reduce((a, b) => a + b, 0);
  const wShort = Object.fromEntries(shorts.map((c) => [c, (sideBudget * invVolS[c]) / sumInvS]));

  // Balance net BTC beta between long and short legs
  const betaLong = longs.reduce((acc, c) => acc + wLong[c] * betaMap[c], 0);
  const betaShort = shorts.reduce((acc, c) => acc + wShort[c] * betaMap[c], 0);
  if (betaLong > 0 && betaShort > 0) {
    const betaFactor = Math.max(0.7, Math.min(1.3, (2 * betaShort) / (betaLong + betaShort)));
    for (const c of longs) wLong[c] *= betaFactor;
    for (const c of shorts) wShort[c] *= 2 - betaFactor;
  }

  const targets = {};
  for (const c of longs) {
    targets[c] = equity * Math.min(config.maxCoinWeight, wLong[c]);
  }
  for (const c of shorts) {
    targets[c] = -equity * Math.min(config.maxCoinWeight, wShort[c]);
  }

  // Hard gross leverage invariant: stay safely below predicted.gg's 5x perpetual ceiling
  const totalGrossUsd = Object.values(targets).reduce((acc, v) => acc + Math.abs(v), 0);
  const maxGrossUsd = equity * config.hardGrossCap;
  if (totalGrossUsd > maxGrossUsd && totalGrossUsd > 0) {
    const shrink = maxGrossUsd / totalGrossUsd;
    for (const c of Object.keys(targets)) {
      targets[c] *= shrink;
    }
  }

  return { targets, longs, shorts, spread, dispMult, effectiveGross, ranked };
}

/**
 * Evaluate UTC-day risk guards and 24-hour rebalance cadence.
 * Updates `dayState` on UTC calendar-day rollover, stop-loss, or profit-bank events.
 */
export function evaluateCycle({
  nowMs,
  equity,
  positionsByCoin,
  closesByCoin,
  funding8hByCoin,
  dayState,
  config = STRATEGY_CONFIG,
}) {
  const utcDay = formatUtcDay(nowMs);
  if (dayState.dayKey !== utcDay) {
    dayState.dayKey = utcDay;
    dayState.dayOpenEquity = equity;
    dayState.dayPeakEquity = equity;
    dayState.dayStopped = false;
    dayState.dayBanked = false;
  }
  if (equity > dayState.dayPeakEquity) {
    dayState.dayPeakEquity = equity;
  }

  const hasPositions = Object.values(positionsByCoin).some((q) => Math.abs(q) > 0);
  const baseEquity = dayState.dayOpenEquity > 0 ? dayState.dayOpenEquity : equity;
  const dayReturn = (equity - baseEquity) / baseEquity;

  if (dayState.dayStopped || dayState.dayBanked) {
    return hasPositions
      ? {
          action: 'flatten',
          reason: dayState.dayStopped ? 'utc_day_stopped' : 'utc_day_banked',
          targets: {},
        }
      : {
          action: 'hold',
          reason: dayState.dayStopped ? 'utc_day_stopped' : 'utc_day_banked',
        };
  }

  if (hasPositions && dayReturn <= -config.utcDayStopLoss) {
    dayState.dayStopped = true;
    return {
      action: 'flatten',
      reason: `utc_day_stop_${(dayReturn * 100).toFixed(2)}pct`,
      targets: {},
    };
  }

  if (hasPositions && dayReturn >= config.utcDayProfitBank) {
    dayState.dayBanked = true;
    return {
      action: 'flatten',
      reason: `utc_day_bank_${(dayReturn * 100).toFixed(2)}pct`,
      targets: {},
    };
  }

  const rebalanceDue =
    !hasPositions ||
    !dayState.lastRebalMs ||
    nowMs - dayState.lastRebalMs >= config.rebalanceCadenceMs;

  if (!rebalanceDue) {
    return { action: 'hold', reason: 'cadence_wait' };
  }

  const portfolio = buildTargetPortfolio({
    closesByCoin,
    funding8hByCoin,
    positionsByCoin,
    equity,
    config,
  });

  dayState.lastRebalMs = nowMs;

  if (!portfolio) {
    return { action: 'hold', reason: 'hysteresis_hold' };
  }

  return {
    action: 'rebalance',
    reason: hasPositions ? 'scheduled_rotation' : 'initial_allocation',
    targets: portfolio.targets,
    longs: portfolio.longs,
    shorts: portfolio.shorts,
    spread: portfolio.spread,
    effectiveGross: portfolio.effectiveGross,
    ranked: portfolio.ranked,
  };
}
