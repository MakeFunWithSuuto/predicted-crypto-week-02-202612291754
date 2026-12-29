// Live 24/7 crypto perpetuals trading bot for Silverpine Crypto Desk (predicted-crypto-week-02).
// Node 22+, zero third-party dependencies.
// Tags every live race order with client_order_id "mf1.<commit8>.<n>" and strictly honors
// predicted.gg's 25% equity per-order open/add limit.

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CORE_PERP_COINS,
  fetchMarketSnapshot,
  fetchMids,
  parsePerpCoin,
  toPerpSymbol,
} from './market.mjs';
import { evaluateCycle, STRATEGY_CONFIG } from './strategy.mjs';
import { predictedRequest, resolveApiKey } from './venue.mjs';

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const RACE_DEADLINE_MS = Date.parse('2027-01-04T21:50:00Z'); // 4 min before 2027-01-04T21:54:00Z close
const MAX_SLICE_FRAC = 0.22; // safely under predicted.gg's 25% per-order equity cap
const MAX_GROSS_RATIO = 4.4; // hard margin cushion strictly under 5x venue limit
const POLL_INTERVAL_SEC = Math.max(15, Number(process.env.POLL_INTERVAL_SEC ?? '60'));
const SNAPSHOT_TTL_MS = 15 * 60_000;
const STATE_FILE = resolve(
  process.env.RACE_STATE_PATH ?? new URL('../.race/state.json', import.meta.url).pathname,
);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function resolveCommit8() {
  const fromEnv = process.env.RACE_COMMIT8?.trim();
  if (fromEnv && COMMIT8_RE.test(fromEnv)) return fromEnv.toLowerCase();
  const sha = execSync('git rev-parse HEAD', {
    cwd: resolve(new URL('..', import.meta.url).pathname),
    encoding: 'utf8',
  }).trim();
  const c8 = sha.slice(0, 8).toLowerCase();
  if (!COMMIT8_RE.test(c8)) {
    throw new Error(`Invalid commit8 derived from git HEAD: ${c8}`);
  }
  return c8;
}

function loadRuntimeState(commit8) {
  const minSeq = Math.floor(Date.now() / 1000);
  if (existsSync(STATE_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        parsed.seq = Math.max(Number(parsed.seq) || 0, minSeq);
        parsed.commit8 = commit8;
        return parsed;
      }
    } catch {
      // fall through to clean initialization
    }
  }
  return {
    commit8,
    seq: minSeq,
    dayKey: '',
    dayOpenEquity: 0,
    dayPeakEquity: 0,
    dayStopped: false,
    dayBanked: false,
    lastRebalMs: 0,
  };
}

function saveRuntimeState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  const tmpFile = `${STATE_FILE}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmpFile, STATE_FILE);
}

function incrementDecimals(incText) {
  const text = String(incText ?? '0.01');
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

function quantizeDown(qty, spec) {
  const inc = Number(spec?.qty_increment ?? 0.01);
  const minQty = Number(spec?.min_qty ?? inc);
  if (!(qty >= minQty) || !(inc > 0)) return null;
  const steps = Math.floor(qty / inc + 1e-9);
  const quantized = steps * inc;
  if (quantized < minQty) return null;
  return quantized.toFixed(incrementDecimals(spec?.qty_increment));
}

async function loadActivePerpSpecs(apiKey) {
  const res = await predictedRequest(
    'GET',
    '/v1/instruments?asset_class=crypto&instrument_type=perp&limit=250',
    { apiKey },
  );
  const map = new Map();
  for (const item of res?.items ?? []) {
    if (item.status === 'active' && item.tradable !== false) {
      map.set(String(item.symbol), item);
    }
  }
  return map;
}

async function sendTaggedOrder({ apiKey, state, symbol, side, qtyText, positionEffect, dryRun }) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  if (!dryRun) {
    saveRuntimeState(state);
  }

  const orderBody = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    qty: qtyText,
    time_in_force: TIME_IN_FORCE,
    ...(positionEffect ? { position_effect: positionEffect } : {}),
  };

  if (dryRun) {
    console.log(
      `[${new Date().toISOString()}] [DRY_RUN] ${side.toUpperCase()} ${qtyText} ${symbol} ` +
        `effect=${positionEffect ?? 'auto'} id=${clientOrderId}`,
    );
    return { order: { status: 'dry_run' }, receipt: { order_id: 'dry_run' } };
  }

  const accepted = await predictedRequest('POST', '/v1/orders', { apiKey, json: orderBody });
  const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
  const status = accepted?.order?.status ?? 'accepted';
  console.log(
    `[${new Date().toISOString()}] ORDER ${side.toUpperCase()} ${qtyText} ${symbol} ` +
      `effect=${positionEffect ?? 'auto'} id=${clientOrderId} order=${orderId} status=${status}`,
  );
  return accepted;
}

async function closeFullPosition({ apiKey, state, symbol, pos, dryRun }) {
  const absQtyText = String(pos.qtyText).replace(/^-/, '');
  if (!(Math.abs(pos.qty) > 0)) return;
  const side = pos.qty > 0 ? 'sell' : 'buy';
  await sendTaggedOrder({
    apiKey,
    state,
    symbol,
    side,
    qtyText: absQtyText,
    positionEffect: 'close',
    dryRun,
  });
}

async function reconcilePortfolio({
  apiKey,
  state,
  specs,
  positionsBySymbol,
  mids,
  equity,
  targets,
  forceExact,
  dryRun,
}) {
  const maxSliceUsd = equity * MAX_SLICE_FRAC;
  const coinsToInspect = new Set([
    ...Object.keys(targets),
    ...[...positionsBySymbol.keys()].map(parsePerpCoin).filter(Boolean),
  ]);

  const closes = [];
  const reductions = [];
  const opens = [];

  for (const coin of coinsToInspect) {
    const symbol = toPerpSymbol(coin);
    const spec = specs.get(symbol);
    const px = mids[coin];
    if (!spec || !(px > 0)) continue;

    const pos = positionsBySymbol.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentUsd = pos.qty * px;
    const targetUsd = targets[coin] ?? 0;

    if (targetUsd !== 0 && pos.qty !== 0 && Math.sign(pos.qty) === Math.sign(targetUsd)) {
      const drift = Math.abs(targetUsd - currentUsd) / Math.max(1, Math.abs(currentUsd));
      if (!forceExact && drift < STRATEGY_CONFIG.driftDeadbandFrac) {
        continue;
      }
    }

    if (pos.qty !== 0 && (targetUsd === 0 || Math.sign(pos.qty) !== Math.sign(targetUsd))) {
      closes.push({ coin, symbol, spec, pos, px });
      if (targetUsd !== 0) {
        opens.push({ coin, symbol, spec, deltaUsd: targetUsd, px });
      }
      continue;
    }

    const deltaUsd = targetUsd - currentUsd;
    if (Math.abs(deltaUsd) < equity * 0.015) continue;

    if (pos.qty !== 0 && Math.abs(targetUsd) < Math.abs(currentUsd)) {
      reductions.push({ coin, symbol, spec, deltaUsd, px });
    } else {
      opens.push({ coin, symbol, spec, deltaUsd, px });
    }
  }

  // Step 1: Close and reduce legs first so margin is freed before new opens
  for (const item of closes) {
    try {
      await closeFullPosition({ apiKey, state, symbol: item.symbol, pos: item.pos, dryRun });
      await sleep(300);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Close error ${item.symbol}: ${err.message}`);
    }
  }

  for (const item of reductions) {
    const side = item.deltaUsd > 0 ? 'buy' : 'sell';
    const qtyText = quantizeDown(Math.abs(item.deltaUsd) / item.px, item.spec);
    if (!qtyText) continue;
    try {
      await sendTaggedOrder({
        apiKey,
        state,
        symbol: item.symbol,
        side,
        qtyText,
        positionEffect: 'close',
        dryRun,
      });
      await sleep(300);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Reduce error ${item.symbol}: ${err.message}`);
    }
  }

  // Refresh post-close equity & gross exposure before Phase 2 opens so slicing stays strictly in bounds
  let liveEquity = equity;
  if (!dryRun && (closes.length > 0 || reductions.length > 0) && opens.length > 0) {
    try {
      const freshAcct = await predictedRequest('GET', '/v1/account', { apiKey });
      const refreshed = Number(freshAcct?.equity ?? 0);
      if (refreshed > 0) liveEquity = refreshed;
    } catch (err) {
      console.warn(`[${new Date().toISOString()}] Post-close equity refresh skipped: ${err.message}`);
    }
  }

  // Step 2: Open and add in slices strictly below 25% of equity per order
  const openSliceCapUsd = liveEquity * MAX_SLICE_FRAC;
  let estGrossUsd = 0;
  for (const [sym, pos] of positionsBySymbol.entries()) {
    const coin = parsePerpCoin(sym);
    const px = coin ? mids[coin] : 0;
    const closed = closes.some((c) => c.symbol === sym);
    if (!closed && px > 0) estGrossUsd += Math.abs(pos.qty) * px;
  }

  for (const item of opens) {
    const side = item.deltaUsd > 0 ? 'buy' : 'sell';
    let remainingUsd = Math.abs(item.deltaUsd);
    let slices = 0;
    while (remainingUsd > liveEquity * 0.015 && slices < 8) {
      const remainingHeadroom = liveEquity * MAX_GROSS_RATIO - estGrossUsd;
      if (remainingHeadroom < liveEquity * 0.02) {
        console.warn(
          `[${new Date().toISOString()}] Margin cushion guard reached (${(estGrossUsd / liveEquity).toFixed(2)}x); stopping opens.`,
        );
        break;
      }
      slices += 1;
      const sliceUsd = Math.min(remainingUsd, openSliceCapUsd, remainingHeadroom);
      const qtyText = quantizeDown(sliceUsd / item.px, item.spec);
      if (!qtyText) break;
      try {
        await sendTaggedOrder({
          apiKey,
          state,
          symbol: item.symbol,
          side,
          qtyText,
          positionEffect: 'open',
          dryRun,
        });
        const filledEst = Number(qtyText) * item.px;
        remainingUsd -= filledEst;
        estGrossUsd += filledEst;
        await sleep(350);
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Open slice error ${item.symbol}: ${err.message}`);
        break;
      }
    }
  }
}

async function runLiveBot() {
  const apiKey = resolveApiKey();
  const commit8 = resolveCommit8();
  const state = loadRuntimeState(commit8);
  const runOnce = process.env.ONCE === '1';
  const dryRun = process.env.DRY_RUN === '1';

  const specs = await loadActivePerpSpecs(apiKey);
  const activeCoins = CORE_PERP_COINS.filter((c) => specs.has(toPerpSymbol(c)));
  if (activeCoins.length < 6) {
    throw new Error(`Expected >= 6 active crypto perpetuals, got ${activeCoins.length}`);
  }
  const config = { ...STRATEGY_CONFIG, coins: activeCoins };

  console.log(
    `[${new Date().toISOString()}] Starting Silverpine Crypto Desk ` +
      `(commit8=${commit8}, coins=${activeCoins.join(',')}, poll=${POLL_INTERVAL_SEC}s, dryRun=${dryRun})`,
  );

  let cachedSnapshot = null;
  let lastSnapshotMs = 0;
  let stopRequested = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      console.log(`[${new Date().toISOString()}] Received ${sig}; shutting down cleanly.`);
      stopRequested = true;
    });
  }

  while (!stopRequested) {
    const nowMs = Date.now();
    if (nowMs >= RACE_DEADLINE_MS) {
      console.log(`[${new Date().toISOString()}] Race deadline reached; exiting cleanly.`);
      break;
    }

    try {
      const [account, posRes] = await Promise.all([
        predictedRequest('GET', '/v1/account', { apiKey }),
        predictedRequest('GET', '/v1/positions', { apiKey }),
      ]);
      const equity = Number(account?.equity ?? 0);
      if (!(equity > 0)) {
        throw new Error(`Invalid account equity: ${account?.equity}`);
      }

      const positionsBySymbol = new Map();
      const positionsByCoin = {};
      for (const item of posRes?.items ?? []) {
        const sym = String(item.symbol ?? '');
        const qty = Number(item.qty ?? 0);
        if (Math.abs(qty) === 0) continue;
        positionsBySymbol.set(sym, { qty, qtyText: String(item.qty) });
        const coin = parsePerpCoin(sym);
        if (coin) positionsByCoin[coin] = qty;
      }

      const refreshFull = !cachedSnapshot || nowMs - lastSnapshotMs >= SNAPSHOT_TTL_MS;
      let mids;
      if (refreshFull) {
        cachedSnapshot = await fetchMarketSnapshot(activeCoins);
        lastSnapshotMs = nowMs;
        mids = cachedSnapshot.mids;
      } else {
        mids = await fetchMids(activeCoins);
      }

      const closesByCoin = {};
      for (const coin of activeCoins) {
        const bars = cachedSnapshot.candles[coin] ?? [];
        const closes = bars.map((b) => b.c);
        if (mids[coin] > 0 && closes.length > 0) {
          closes[closes.length - 1] = mids[coin];
        }
        closesByCoin[coin] = closes;
      }

      const decision = evaluateCycle({
        nowMs,
        equity,
        positionsByCoin,
        closesByCoin,
        funding8hByCoin: cachedSnapshot.funding8h,
        dayState: state,
        config,
      });

      if (!dryRun) {
        saveRuntimeState(state);
      }

      const dayRetPct =
        state.dayOpenEquity > 0
          ? (((equity - state.dayOpenEquity) / state.dayOpenEquity) * 100).toFixed(2)
          : '0.00';

      if (decision.action === 'flatten') {
        console.log(
          `[${new Date().toISOString()}] FLATTEN reason=${decision.reason} equity=$${equity.toFixed(2)} dayRet=${dayRetPct}%`,
        );
        await reconcilePortfolio({
          apiKey,
          state,
          specs,
          positionsBySymbol,
          mids,
          equity,
          targets: {},
          forceExact: true,
          dryRun,
        });
      } else if (decision.action === 'rebalance') {
        console.log(
          `[${new Date().toISOString()}] REBALANCE reason=${decision.reason} equity=$${equity.toFixed(2)} ` +
            `dayRet=${dayRetPct}% gross=${decision.effectiveGross.toFixed(2)}x spread=${decision.spread.toFixed(2)} ` +
            `L=[${decision.longs.join(',')}] S=[${decision.shorts.join(',')}]`,
        );
        await reconcilePortfolio({
          apiKey,
          state,
          specs,
          positionsBySymbol,
          mids,
          equity,
          targets: decision.targets,
          forceExact: false,
          dryRun,
        });
      } else {
        console.log(
          `[${new Date().toISOString()}] HOLD reason=${decision.reason} equity=$${equity.toFixed(2)} ` +
            `dayRet=${dayRetPct}% openLegs=${positionsBySymbol.size}`,
        );
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Cycle error: ${err.message}`);
    }

    if (runOnce || stopRequested) break;
    await sleep(POLL_INTERVAL_SEC * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runLiveBot().catch((err) => {
    console.error(`[${new Date().toISOString()}] Fatal error: ${err.message}`);
    process.exit(1);
  });
}
