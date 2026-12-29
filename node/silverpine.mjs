// Silverpine Crypto Desk — core quantitative engine, venue gateway, and Hyperliquid data adapter.
// Pure Node 22 ESM using standard library modules only (zero npm dependencies).
//
// Quantitative design for predicted-crypto-week-02 (MPPM gamma=10, 8 UTC-day splits):
//   1. Universe: 7 liquid Hyperliquid perpetuals traded under asset_class="crypto".
//   2. Alpha signal: equal-weighted 12h & 24h volatility-scaled BTC-residual return plus
//      annualized 8h funding carry tilt (0.60x clamped to [-1, +1]).
//   3. Execution filter: 1h z-score exhaustion gate (|z_1h| < 2.0) with balanced fallback fill.
//   4. Portfolio: 3 long / 3 short with rank-buffer hysteresis (buf = 2), inverse-vol sizing,
//      rolling 72h OLS BTC-beta balancing, and cross-sectional dispersion gross scaling
//      (gross = 3.0 * clamp(spread / 1.9, 0.72, 1.15), hard ceiling 4.5x).
//   5. Risk controls: -2.2% UTC-day hard stop-loss, +8.0% UTC-day profit bank, 24h cadence,
//      close-before-open margin release, and <= 22% equity order slicing under the 25% venue cap.

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const DESK_PARAMS = Object.freeze({
  universe: Object.freeze(['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC', 'XRP', 'NEAR']),
  sideSlots: 3,
  rankBuffer: 2,
  nominalGross: 3.0,
  ceilingGross: 4.5,
  liveMarginCeiling: 4.4,
  sliceEquityCap: 0.22,
  singleLegCap: 0.85,
  spreadPivot: 1.9,
  spreadFloor: 0.72,
  spreadCeil: 1.15,
  horizons: Object.freeze([
    Object.freeze({ bars15m: 48, weight: 0.5 }),
    Object.freeze({ bars15m: 96, weight: 0.5 }),
  ]),
  volBars: 96,
  betaBars: 288,
  fundingScale: 0.6,
  impulseCapZ: 2.0,
  cadenceMs: 24 * 3_600_000,
  driftTolerance: 0.3,
  dailyStopLoss: 0.022,
  dailyProfitLock: 0.08,
  raceCutoffMs: Date.parse('2027-01-04T21:50:00Z'),
});

const HL_ENDPOINT = 'https://api.hyperliquid.xyz/info';
const COMMIT_HEX_RE = /^[0-9a-f]{8}$/i;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

export function perpTicker(coin) {
  return `${coin}-PERP.HYPERLIQUID`;
}

export function extractBaseCoin(symbol) {
  const hit = /^([A-Za-z0-9]+)-PERP\.HYPERLIQUID$/.exec(String(symbol ?? ''));
  return hit ? hit[1] : null;
}

export function utcDateStamp(epochMs) {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/** Annualized Manipulation-Proof Performance Measure (Goetzmann et al. 2007) at gamma=10. */
export function calculateMppm10(splitReturns, splitDayLengths, annualRiskFree = 0.04) {
  if (!Array.isArray(splitReturns) || splitReturns.length === 0) return 0;
  let accum = 0;
  for (let idx = 0; idx < splitReturns.length; idx += 1) {
    const ret = splitReturns[idx];
    if (!Number.isFinite(ret) || 1 + ret <= 0) return -100;
    const days = splitDayLengths?.[idx] ?? 1;
    const rf = (1 + annualRiskFree) ** (days / 365) - 1;
    accum += ((1 + ret) / (1 + rf)) ** -9;
  }
  const meanTerm = accum / splitReturns.length;
  return meanTerm > 0 ? (365 / -9) * Math.log(meanTerm) : -100;
}

/** Daily realized volatility from trailing 15-minute log returns. */
export function realizedDailyVol(prices, window = 96) {
  if (!Array.isArray(prices) || prices.length < 16) return 0.04;
  const begin = Math.max(1, prices.length - window);
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let i = begin; i < prices.length; i += 1) {
    const p0 = prices[i - 1];
    const p1 = prices[i];
    if (p0 > 0 && p1 > 0) {
      const lr = Math.log(p1 / p0);
      sum += lr;
      sumSq += lr * lr;
      count += 1;
    }
  }
  if (count < 4) return 0.04;
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  return Math.max(0.005, Math.sqrt(variance * 96));
}

/** Rolling OLS slope of a coin's 1-hour returns against BTC over the trailing beta window. */
export function rollingBtcBeta(btcSeries, coinSeries, window = 288) {
  const len = Math.min(btcSeries?.length ?? 0, coinSeries?.length ?? 0);
  if (len < 20) return 1.0;
  const stopIdx = Math.max(4, len - window);
  const bx = [];
  const cy = [];
  for (let i = len - 1; i >= stopIdx; i -= 4) {
    const b0 = btcSeries[i - 4];
    const b1 = btcSeries[i];
    const c0 = coinSeries[i - 4];
    const c1 = coinSeries[i];
    if (b0 > 0 && c0 > 0) {
      bx.push((b1 - b0) / b0);
      cy.push((c1 - c0) / c0);
    }
  }
  if (bx.length < 8) return 1.0;
  const avgB = bx.reduce((acc, v) => acc + v, 0) / bx.length;
  const avgC = cy.reduce((acc, v) => acc + v, 0) / cy.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < bx.length; i += 1) {
    const db = bx[i] - avgB;
    num += db * (cy[i] - avgC);
    den += db * db;
  }
  if (den < 1e-12) return 1.0;
  return Math.max(0.3, Math.min(2.5, num / den));
}

/**
 * Pure portfolio optimizer implementing Silverpine's Dispersion-Scaled Beta-Neutral Residual MR.
 */
export function computeAllocation({ closesByCoin, fundingByCoin, heldQtyByCoin, equity, params = DESK_PARAMS }) {
  const btcCloses = closesByCoin.BTC;
  if (!btcCloses || btcCloses.length < params.betaBars + 4) return null;

  const btcSpot = btcCloses[btcCloses.length - 1];
  const btcMoves = new Map();
  for (const h of params.horizons) {
    const ref = btcCloses[btcCloses.length - 1 - h.bars15m];
    btcMoves.set(h.bars15m, ref > 0 ? (btcSpot - ref) / ref : 0);
  }

  const metrics = new Map();
  const rawList = [];

  for (const coin of params.universe) {
    const series = closesByCoin[coin];
    if (!series || series.length < params.betaBars + 4) continue;
    const spot = series[series.length - 1];
    const dVol = realizedDailyVol(series, params.volBars);
    const beta = coin === 'BTC' ? 1.0 : rollingBtcBeta(btcCloses, series, params.betaBars);

    const prev1h = series[series.length - 5];
    const z1h = prev1h > 0 ? ((spot - prev1h) / prev1h) / (dVol / Math.sqrt(24)) : 0;

    let composite = 0;
    for (const h of params.horizons) {
      const ref = series[series.length - 1 - h.bars15m];
      const ret = ref > 0 ? (spot - ref) / ref : 0;
      const resid = ret - beta * btcMoves.get(h.bars15m);
      composite += h.weight * (resid / (dVol * Math.sqrt(h.bars15m / 96)));
    }

    const hourlyFunding = fundingByCoin[coin] ?? 0;
    const boundedFunding = Math.max(-1.0, Math.min(1.0, hourlyFunding * 24 * 365));
    composite += params.fundingScale * boundedFunding;

    metrics.set(coin, { dVol, beta, z1h });
    rawList.push({ coin, composite });
  }

  if (rawList.length < params.sideSlots * 2) return null;

  const avgComposite = rawList.reduce((acc, row) => acc + row.composite, 0) / rawList.length;
  const ordered = rawList
    .map((row) => ({ coin: row.coin, centered: row.composite - avgComposite }))
    .sort((a, b) => a.centered - b.centered);

  const totalCoins = ordered.length;
  const rankMap = new Map(ordered.map((row, idx) => [row.coin, idx]));
  const scoreMap = new Map(ordered.map((row) => [row.coin, row.centered]));

  const currentLongs = Object.entries(heldQtyByCoin)
    .filter(([c, q]) => q > 0 && rankMap.has(c))
    .map(([c]) => c);
  const currentShorts = Object.entries(heldQtyByCoin)
    .filter(([c, q]) => q < 0 && rankMap.has(c))
    .map(([c]) => c);

  // Preserve open legs within rank hysteresis buffer to suppress costly turnover
  const nextLongs = currentLongs.filter((c) => rankMap.get(c) < params.sideSlots + params.rankBuffer);
  const nextShorts = currentShorts.filter(
    (c) => rankMap.get(c) >= totalCoins - (params.sideSlots + params.rankBuffer),
  );

  for (const { coin } of ordered) {
    if (nextLongs.length >= params.sideSlots) break;
    if (nextLongs.includes(coin) || nextShorts.includes(coin)) continue;
    if (metrics.get(coin).z1h < -params.impulseCapZ) continue;
    nextLongs.push(coin);
  }
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const { coin } = ordered[i];
    if (nextShorts.length >= params.sideSlots) break;
    if (nextShorts.includes(coin) || nextLongs.includes(coin)) continue;
    if (metrics.get(coin).z1h > params.impulseCapZ) continue;
    nextShorts.push(coin);
  }

  // Fallback fill ensures balanced long/short legs even during extreme 1h impulses
  for (const { coin } of ordered) {
    if (nextLongs.length >= params.sideSlots) break;
    if (!nextLongs.includes(coin) && !nextShorts.includes(coin)) nextLongs.push(coin);
  }
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const { coin } = ordered[i];
    if (nextShorts.length >= params.sideSlots) break;
    if (!nextShorts.includes(coin) && !nextLongs.includes(coin)) nextShorts.push(coin);
  }

  if (nextLongs.length === 0 || nextShorts.length === 0) return null;

  const isInvested = currentLongs.length > 0 || currentShorts.length > 0;
  const sameLongSet =
    currentLongs.length === nextLongs.length && nextLongs.every((c) => currentLongs.includes(c));
  const sameShortSet =
    currentShorts.length === nextShorts.length && nextShorts.every((c) => currentShorts.includes(c));
  if (isInvested && sameLongSet && sameShortSet) return null;

  // Cross-sectional dispersion scaling: size up on wide divergence, down in tight chop
  const shortAvg = nextShorts.reduce((acc, c) => acc + scoreMap.get(c), 0) / nextShorts.length;
  const longAvg = nextLongs.reduce((acc, c) => acc + scoreMap.get(c), 0) / nextLongs.length;
  const spread = shortAvg - longAvg;
  const dispFactor = Math.max(
    params.spreadFloor,
    Math.min(params.spreadCeil, spread / params.spreadPivot),
  );
  const targetGross = params.nominalGross * dispFactor;
  const halfGross = targetGross / 2;

  const weightSide = (legs) => {
    const inv = legs.map((c) => 1 / Math.max(0.015, metrics.get(c).dVol));
    const totalInv = inv.reduce((a, b) => a + b, 0);
    const out = new Map();
    legs.forEach((c, idx) => out.set(c, (halfGross * inv[idx]) / totalInv));
    return out;
  };

  const longWeights = weightSide(nextLongs);
  const shortWeights = weightSide(nextShorts);

  // Neutralize portfolio BTC beta across long and short sleeves
  const longBeta = nextLongs.reduce((acc, c) => acc + longWeights.get(c) * metrics.get(c).beta, 0);
  const shortBeta = nextShorts.reduce((acc, c) => acc + shortWeights.get(c) * metrics.get(c).beta, 0);
  if (longBeta > 0 && shortBeta > 0) {
    const tilt = Math.max(0.7, Math.min(1.3, (2 * shortBeta) / (longBeta + shortBeta)));
    for (const c of nextLongs) longWeights.set(c, longWeights.get(c) * tilt);
    for (const c of nextShorts) shortWeights.set(c, shortWeights.get(c) * (2 - tilt));
  }

  const targetUsd = {};
  for (const c of nextLongs) {
    targetUsd[c] = equity * Math.min(params.singleLegCap, longWeights.get(c));
  }
  for (const c of nextShorts) {
    targetUsd[c] = -equity * Math.min(params.singleLegCap, shortWeights.get(c));
  }

  const totalAbsUsd = Object.values(targetUsd).reduce((acc, v) => acc + Math.abs(v), 0);
  const capUsd = equity * params.ceilingGross;
  if (totalAbsUsd > capUsd && totalAbsUsd > 0) {
    const ratio = capUsd / totalAbsUsd;
    for (const c of Object.keys(targetUsd)) targetUsd[c] *= ratio;
  }

  return { targetUsd, longs: nextLongs, shorts: nextShorts, spread, dispFactor, targetGross };
}

/**
 * Evaluate UTC-day risk guards (-2.2% stop / +8.0% profit bank) and 24-hour rebalance cadence.
 */
export function decideTick({ nowMs, equity, heldQtyByCoin, closesByCoin, fundingByCoin, state, params = DESK_PARAMS }) {
  const dayStamp = utcDateStamp(nowMs);
  if (state.dayStamp !== dayStamp) {
    state.dayStamp = dayStamp;
    state.dayStartEquity = equity;
    state.dayHighEquity = equity;
    state.stoppedForDay = false;
    state.bankedForDay = false;
  }
  if (equity > state.dayHighEquity) state.dayHighEquity = equity;

  const openBook = Object.values(heldQtyByCoin).some((q) => Math.abs(q) > 0);
  const openEquity = state.dayStartEquity > 0 ? state.dayStartEquity : equity;
  const dayChange = (equity - openEquity) / openEquity;

  if (state.stoppedForDay || state.bankedForDay) {
    const why = state.stoppedForDay ? 'day_stop_active' : 'day_bank_active';
    return openBook ? { mode: 'flatten', why, targetUsd: {} } : { mode: 'hold', why };
  }

  if (openBook && dayChange <= -params.dailyStopLoss) {
    state.stoppedForDay = true;
    return { mode: 'flatten', why: `stop_hit_${(dayChange * 100).toFixed(2)}pct`, targetUsd: {} };
  }

  if (openBook && dayChange >= params.dailyProfitLock) {
    state.bankedForDay = true;
    return { mode: 'flatten', why: `bank_hit_${(dayChange * 100).toFixed(2)}pct`, targetUsd: {} };
  }

  const needsRebal = !openBook || !state.lastRotateMs || nowMs - state.lastRotateMs >= params.cadenceMs;
  if (!needsRebal) {
    return { mode: 'hold', why: 'between_rotations' };
  }

  const plan = computeAllocation({ closesByCoin, fundingByCoin, heldQtyByCoin, equity, params });
  state.lastRotateMs = nowMs;
  if (!plan) {
    return { mode: 'hold', why: 'hysteresis_retained' };
  }

  return {
    mode: 'rebalance',
    why: openBook ? 'scheduled_rotation' : 'initial_deployment',
    ...plan,
  };
}

/**
 * End-to-end live runner encapsulating venue HTTP calls, Hyperliquid market feeds,
 * atomic runtime state persistence, close-before-open execution, and 22% equity slicing.
 */
export class SilverpineDesk {
  constructor({ apiUrl, credFile, stateFile, dryRun = false, pollSec = 60, params = DESK_PARAMS } = {}) {
    this.apiUrl = (apiUrl ?? process.env.PREDICTED_API_URL ?? process.env.CT_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
    this.credFile = credFile ?? process.env.PREDICTED_CREDENTIALS ?? join(homedir(), '.predicted', 'predicted-crypto-week-02.json');
    this.stateFile = resolve(stateFile ?? process.env.RACE_STATE_PATH ?? new URL('../.race/state.json', import.meta.url).pathname);
    this.dryRun = dryRun;
    this.pollSec = Math.max(15, Number(pollSec) || 60);
    this.params = params;
    this.apiKey = this.#readApiKey();
    this.commit8 = this.#readCommit8();
    this.state = this.#loadState();
    this.cachedFeed = null;
    this.feedFetchedMs = 0;
    this.haltRequested = false;
  }

  #readApiKey() {
    const direct = process.env.CT_API_KEY?.trim();
    if (direct) return direct;
    if (existsSync(this.credFile)) {
      const doc = JSON.parse(readFileSync(this.credFile, 'utf8'));
      if (doc?.api_key) return String(doc.api_key).trim();
    }
    throw new Error(`No predicted.gg bearer key in CT_API_KEY or ${this.credFile}`);
  }

  #readCommit8() {
    const pinned = process.env.RACE_COMMIT8?.trim();
    if (pinned && COMMIT_HEX_RE.test(pinned)) return pinned.toLowerCase();
    const head = execSync('git rev-parse HEAD', {
      cwd: resolve(new URL('..', import.meta.url).pathname),
      encoding: 'utf8',
    }).trim();
    const prefix = head.slice(0, 8).toLowerCase();
    if (!COMMIT_HEX_RE.test(prefix)) throw new Error(`Malformed commit8: ${prefix}`);
    return prefix;
  }

  #loadState() {
    const floorSeq = Math.floor(Date.now() / 1000);
    if (existsSync(this.stateFile)) {
      try {
        const stored = JSON.parse(readFileSync(this.stateFile, 'utf8'));
        if (stored && typeof stored === 'object') {
          stored.orderSeq = Math.max(Number(stored.orderSeq) || 0, floorSeq);
          stored.commit8 = this.commit8;
          return stored;
        }
      } catch {
        // start fresh if state file is unreadable
      }
    }
    return {
      commit8: this.commit8,
      orderSeq: floorSeq,
      dayStamp: '',
      dayStartEquity: 0,
      dayHighEquity: 0,
      stoppedForDay: false,
      bankedForDay: false,
      lastRotateMs: 0,
    };
  }

  #persistState() {
    if (this.dryRun) return;
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const staging = `${this.stateFile}.tmp`;
    writeFileSync(staging, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
    renameSync(staging, this.stateFile);
  }

  async venueJson(method, route, payload) {
    let errObj;
    for (let tries = 0; tries < 5; tries += 1) {
      if (tries > 0) await wait(errObj?.retryMs ?? Math.min(10_000, 500 * 2 ** tries));
      try {
        const res = await fetch(`${this.apiUrl}${route}`, {
          method,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${this.apiKey}`,
            'user-agent': 'silverpine-crypto-desk/1.0',
            ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: payload !== undefined ? JSON.stringify(payload) : undefined,
          signal: AbortSignal.timeout(20_000),
        });
        const body = await res.text();
        if (res.ok) return body ? JSON.parse(body) : null;
        const err = new Error(`Venue HTTP ${res.status} ${route}: ${body.slice(0, 300)}`);
        if (res.status !== 429 && res.status < 500) throw err;
        const retryHeader = Number(res.headers.get('retry-after'));
        if (Number.isFinite(retryHeader) && retryHeader > 0) err.retryMs = Math.min(retryHeader, 60) * 1000;
        errObj = err;
      } catch (caught) {
        if (caught?.message?.startsWith('Venue HTTP 4') && !caught.message.includes('429')) throw caught;
        errObj = caught;
      }
    }
    throw errObj;
  }

  async hlInfo(requestBody) {
    let errObj;
    for (let tries = 0; tries < 5; tries += 1) {
      if (tries > 0) await wait(Math.min(12_000, 600 * 2 ** tries));
      try {
        const res = await fetch(HL_ENDPOINT, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'silverpine-crypto-desk/1.0' },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(20_000),
        });
        if (res.ok) return await res.json();
        const msg = await res.text();
        const err = new Error(`Hyperliquid HTTP ${res.status}: ${msg.slice(0, 200)}`);
        if (res.status !== 429 && res.status < 500) throw err;
        errObj = err;
      } catch (caught) {
        errObj = caught;
      }
    }
    throw errObj;
  }

  async loadMids(coins) {
    const table = await this.hlInfo({ type: 'allMids' });
    const mids = {};
    for (const c of coins) {
      const val = Number(table?.[c]);
      if (Number.isFinite(val) && val > 0) mids[c] = val;
    }
    return mids;
  }

  async refreshMarketFeed(coins) {
    const now = Date.now();
    const mids = await this.loadMids(coins);
    const closes = {};
    const funding = {};
    for (const c of coins) {
      const rawBars = await this.hlInfo({
        type: 'candleSnapshot',
        req: { coin: c, interval: '15m', startTime: now - 80 * 3_600_000, endTime: now },
      });
      closes[c] = Array.isArray(rawBars)
        ? rawBars
            .map((row) => ({ t: Number(row.t), c: Number(row.c) }))
            .filter((row) => Number.isFinite(row.t) && row.c > 0)
            .sort((a, b) => a.t - b.t)
            .map((row) => row.c)
        : [];
      await wait(160);

      const rawFund = await this.hlInfo({
        type: 'fundingHistory',
        coin: c,
        startTime: now - 12 * 3_600_000,
        endTime: now,
      });
      const rates = Array.isArray(rawFund)
        ? rawFund
            .map((row) => Number(row.fundingRate))
            .filter((r) => Number.isFinite(r))
            .slice(-8)
        : [];
      funding[c] = rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
      await wait(160);
    }
    this.cachedFeed = { mids, closes, funding };
    this.feedFetchedMs = now;
    return this.cachedFeed;
  }

  static roundQty(qty, spec) {
    const incStr = String(spec?.qty_increment ?? '0.01');
    const inc = Number(incStr);
    const minQty = Number(spec?.min_qty ?? inc);
    if (!(qty >= minQty) || !(inc > 0)) return null;
    const clipped = Math.floor(qty / inc + 1e-9) * inc;
    if (clipped < minQty) return null;
    const dot = incStr.indexOf('.');
    const decimals = dot === -1 ? 0 : incStr.length - dot - 1;
    return clipped.toFixed(decimals);
  }

  async placeTaggedOrder({ symbol, side, qtyText, effect }) {
    this.state.orderSeq += 1;
    const tagId = `mf1.${this.commit8}.${this.state.orderSeq}`;
    this.#persistState();

    const body = {
      client_order_id: tagId,
      symbol,
      asset_class: 'crypto',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'gtc',
      ...(effect ? { position_effect: effect } : {}),
    };

    if (this.dryRun) {
      console.log(`[${new Date().toISOString()}] [DRY] ${side.toUpperCase()} ${qtyText} ${symbol} effect=${effect} id=${tagId}`);
      return null;
    }

    const res = await this.venueJson('POST', '/v1/orders', body);
    const oid = res?.receipt?.order_id ?? res?.order?.id ?? '';
    const st = res?.order?.status ?? 'accepted';
    console.log(`[${new Date().toISOString()}] FILL_REQ ${side.toUpperCase()} ${qtyText} ${symbol} effect=${effect} id=${tagId} order=${oid} status=${st}`);
    return res;
  }

  async executeTargets({ specs, posBySym, mids, equity, targetUsd, exact }) {
    const touched = new Set([
      ...Object.keys(targetUsd),
      ...[...posBySym.keys()].map(extractBaseCoin).filter(Boolean),
    ]);

    const toClose = [];
    const toTrim = [];
    const toOpen = [];

    for (const coin of touched) {
      const symbol = perpTicker(coin);
      const spec = specs.get(symbol);
      const px = mids[coin];
      if (!spec || !(px > 0)) continue;

      const openPos = posBySym.get(symbol) ?? { qty: 0, qtyText: '0' };
      const curUsd = openPos.qty * px;
      const aimUsd = targetUsd[coin] ?? 0;

      if (aimUsd !== 0 && openPos.qty !== 0 && Math.sign(openPos.qty) === Math.sign(aimUsd)) {
        const drift = Math.abs(aimUsd - curUsd) / Math.max(1, Math.abs(curUsd));
        if (!exact && drift < this.params.driftTolerance) continue;
      }

      if (openPos.qty !== 0 && (aimUsd === 0 || Math.sign(openPos.qty) !== Math.sign(aimUsd))) {
        toClose.push({ symbol, openPos });
        if (aimUsd !== 0) toOpen.push({ symbol, spec, deltaUsd: aimUsd, px });
        continue;
      }

      const deltaUsd = aimUsd - curUsd;
      if (Math.abs(deltaUsd) < equity * 0.015) continue;
      if (openPos.qty !== 0 && Math.abs(aimUsd) < Math.abs(curUsd)) {
        toTrim.push({ symbol, spec, deltaUsd, px });
      } else {
        toOpen.push({ symbol, spec, deltaUsd, px });
      }
    }

    for (const leg of toClose) {
      const absQty = String(leg.openPos.qtyText).replace(/^-/, '');
      const side = leg.openPos.qty > 0 ? 'sell' : 'buy';
      try {
        await this.placeTaggedOrder({ symbol: leg.symbol, side, qtyText: absQty, effect: 'close' });
        await wait(300);
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Close failed ${leg.symbol}: ${err.message}`);
      }
    }

    for (const leg of toTrim) {
      const qtyText = SilverpineDesk.roundQty(Math.abs(leg.deltaUsd) / leg.px, leg.spec);
      if (!qtyText) continue;
      const side = leg.deltaUsd > 0 ? 'buy' : 'sell';
      try {
        await this.placeTaggedOrder({ symbol: leg.symbol, side, qtyText, effect: 'close' });
        await wait(300);
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Trim failed ${leg.symbol}: ${err.message}`);
      }
    }

    // Re-read post-close equity before slicing new opens
    let usableEquity = equity;
    if (!this.dryRun && (toClose.length > 0 || toTrim.length > 0) && toOpen.length > 0) {
      try {
        const acct = await this.venueJson('GET', '/v1/account');
        const eqNow = Number(acct?.equity ?? 0);
        if (eqNow > 0) usableEquity = eqNow;
      } catch {
        // retain pre-close equity on transient read failure
      }
    }

    const sliceLimit = usableEquity * this.params.sliceEquityCap;
    const closedSyms = new Set(toClose.map((c) => c.symbol));
    let runningGross = 0;
    for (const [sym, p] of posBySym.entries()) {
      const c = extractBaseCoin(sym);
      if (!closedSyms.has(sym) && c && mids[c] > 0) {
        runningGross += Math.abs(p.qty) * mids[c];
      }
    }

    for (const leg of toOpen) {
      const side = leg.deltaUsd > 0 ? 'buy' : 'sell';
      let leftUsd = Math.abs(leg.deltaUsd);
      let count = 0;
      while (leftUsd > usableEquity * 0.015 && count < 8) {
        const room = usableEquity * this.params.liveMarginCeiling - runningGross;
        if (room < usableEquity * 0.02) {
          console.warn(`[${new Date().toISOString()}] Gross margin cushion hit (${(runningGross / usableEquity).toFixed(2)}x); halting adds.`);
          break;
        }
        count += 1;
        const pieceUsd = Math.min(leftUsd, sliceLimit, room);
        const qtyText = SilverpineDesk.roundQty(pieceUsd / leg.px, leg.spec);
        if (!qtyText) break;
        try {
          await this.placeTaggedOrder({ symbol: leg.symbol, side, qtyText, effect: 'open' });
          const filledUsd = Number(qtyText) * leg.px;
          leftUsd -= filledUsd;
          runningGross += filledUsd;
          await wait(350);
        } catch (err) {
          console.error(`[${new Date().toISOString()}] Open failed ${leg.symbol}: ${err.message}`);
          break;
        }
      }
    }
  }

  async run({ once = false } = {}) {
    const instRes = await this.venueJson('GET', '/v1/instruments?asset_class=crypto&instrument_type=perp&limit=250');
    const specs = new Map();
    for (const item of instRes?.items ?? []) {
      if (item.status === 'active' && item.tradable !== false) specs.set(String(item.symbol), item);
    }
    const activeCoins = this.params.universe.filter((c) => specs.has(perpTicker(c)));
    if (activeCoins.length < 6) {
      throw new Error(`Insufficient active crypto perpetuals: ${activeCoins.length}`);
    }
    const liveParams = { ...this.params, universe: activeCoins };

    for (const signalName of ['SIGINT', 'SIGTERM']) {
      process.on(signalName, () => {
        console.log(`[${new Date().toISOString()}] Caught ${signalName}; stopping cleanly.`);
        this.haltRequested = true;
      });
    }

    console.log(
      `[${new Date().toISOString()}] Silverpine Crypto Desk online ` +
        `(commit8=${this.commit8}, coins=${activeCoins.join(',')}, poll=${this.pollSec}s, dryRun=${this.dryRun})`,
    );

    while (!this.haltRequested) {
      const nowMs = Date.now();
      if (nowMs >= liveParams.raceCutoffMs) {
        console.log(`[${new Date().toISOString()}] Race cutoff reached; exiting.`);
        break;
      }

      try {
        const [acct, posRes] = await Promise.all([
          this.venueJson('GET', '/v1/account'),
          this.venueJson('GET', '/v1/positions'),
        ]);
        const equity = Number(acct?.equity ?? 0);
        if (!(equity > 0)) throw new Error(`Invalid equity: ${acct?.equity}`);

        const posBySym = new Map();
        const heldQtyByCoin = {};
        for (const row of posRes?.items ?? []) {
          const sym = String(row.symbol ?? '');
          const q = Number(row.qty ?? 0);
          if (q === 0) continue;
          posBySym.set(sym, { qty: q, qtyText: String(row.qty) });
          const coin = extractBaseCoin(sym);
          if (coin) heldQtyByCoin[coin] = q;
        }

        const feedStale = !this.cachedFeed || nowMs - this.feedFetchedMs >= 15 * 60_000;
        const mids = feedStale
          ? (await this.refreshMarketFeed(activeCoins)).mids
          : await this.loadMids(activeCoins);

        const closesByCoin = {};
        for (const c of activeCoins) {
          const arr = [...(this.cachedFeed.closes[c] ?? [])];
          if (mids[c] > 0 && arr.length > 0) arr[arr.length - 1] = mids[c];
          closesByCoin[c] = arr;
        }

        const tick = decideTick({
          nowMs,
          equity,
          heldQtyByCoin,
          closesByCoin,
          fundingByCoin: this.cachedFeed.funding,
          state: this.state,
          params: liveParams,
        });
        this.#persistState();

        const dayPct = this.state.dayStartEquity > 0
          ? (((equity - this.state.dayStartEquity) / this.state.dayStartEquity) * 100).toFixed(2)
          : '0.00';

        if (tick.mode === 'flatten') {
          console.log(`[${new Date().toISOString()}] FLATTEN why=${tick.why} eq=$${equity.toFixed(2)} day=${dayPct}%`);
          await this.executeTargets({ specs, posBySym, mids, equity, targetUsd: {}, exact: true });
        } else if (tick.mode === 'rebalance') {
          console.log(
            `[${new Date().toISOString()}] REBAL why=${tick.why} eq=$${equity.toFixed(2)} day=${dayPct}% ` +
              `gross=${tick.targetGross.toFixed(2)}x spread=${tick.spread.toFixed(2)} ` +
              `L=[${tick.longs.join(',')}] S=[${tick.shorts.join(',')}]`,
          );
          await this.executeTargets({ specs, posBySym, mids, equity, targetUsd: tick.targetUsd, exact: false });
        } else {
          console.log(`[${new Date().toISOString()}] HOLD why=${tick.why} eq=$${equity.toFixed(2)} day=${dayPct}% legs=${posBySym.size}`);
        }
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Tick error: ${err.message}`);
      }

      if (once || this.haltRequested) break;
      await wait(this.pollSec * 1000);
    }
  }
}
