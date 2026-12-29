// Hyperliquid public market data loader for Silverpine Crypto Desk (Node 22+, stdlib only).
// Fetches synchronized 15-minute candles, hourly funding rates, and live mids from https://api.hyperliquid.xyz/info.

const HYPERLIQUID_INFO = 'https://api.hyperliquid.xyz/info';
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export const CORE_PERP_COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'ZEC', 'XRP', 'NEAR'];

export function toPerpSymbol(coin) {
  return `${coin}-PERP.HYPERLIQUID`;
}

export function parsePerpCoin(symbol) {
  const m = /^([A-Za-z0-9]+)-PERP\.HYPERLIQUID$/.exec(String(symbol));
  return m ? m[1] : null;
}

export async function queryHyperliquid(body, { timeoutMs = 20_000, maxAttempts = 5 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) {
      await pause(Math.min(12_000, 600 * 2 ** attempt));
    }
    try {
      const res = await fetch(HYPERLIQUID_INFO, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'silverpine-crypto-desk/1.0',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return await res.json();
      const raw = await res.text();
      lastError = new Error(`Hyperliquid HTTP ${res.status}: ${raw.slice(0, 200)}`);
      if (res.status !== 429 && res.status < 500) throw lastError;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** Retrieve current mid prices for the requested Hyperliquid perpetual coins. */
export async function fetchMids(coins = CORE_PERP_COINS) {
  const all = await queryHyperliquid({ type: 'allMids' });
  const out = {};
  for (const coin of coins) {
    const px = Number(all?.[coin]);
    if (Number.isFinite(px) && px > 0) out[coin] = px;
  }
  return out;
}

/** Retrieve 15-minute candles for a single coin over [startMs, endMs]. */
export async function fetchBars15m(coin, startMs, endMs) {
  const rows = await queryHyperliquid({
    type: 'candleSnapshot',
    req: {
      coin,
      interval: '15m',
      startTime: Math.floor(startMs),
      endTime: Math.floor(endMs),
    },
  });
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({
      t: Number(r.t),
      o: Number(r.o),
      h: Number(r.h),
      l: Number(r.l),
      c: Number(r.c),
      v: Number(r.v),
    }))
    .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.c) && b.c > 0)
    .sort((a, b) => a.t - b.t);
}

/** Retrieve hourly funding history for a single coin over [startMs, endMs]. */
export async function fetchHourlyFunding(coin, startMs, endMs) {
  const byHour = new Map();
  let cursor = Math.floor(startMs);
  for (let page = 0; page < 6; page += 1) {
    const rows = await queryHyperliquid({
      type: 'fundingHistory',
      coin,
      startTime: cursor,
      endTime: Math.floor(endMs),
    });
    if (!Array.isArray(rows) || rows.length === 0) break;
    let latest = cursor;
    for (const r of rows) {
      const t = Number(r.time);
      const rate = Number(r.fundingRate);
      if (Number.isFinite(t) && Number.isFinite(rate)) {
        byHour.set(Math.floor(t / 3_600_000) * 3_600_000, rate);
        if (t > latest) latest = t;
      }
    }
    if (rows.length < 400 || latest <= cursor) break;
    cursor = latest + 1;
    await pause(150);
  }
  return [...byHour.entries()].sort((a, b) => a[0] - b[0]);
}

/**
 * Gather a synchronized market snapshot across the active coin universe:
 * - 80 hours of 15-minute candles (~320 bars for 72h OLS beta & 24h residual/vol)
 * - 12 hours of hourly funding rates (8h average carry tilt)
 * - Live allMids marks
 */
export async function fetchMarketSnapshot(coins = CORE_PERP_COINS) {
  const nowMs = Date.now();
  const barStartMs = nowMs - 80 * 3_600_000;
  const fundStartMs = nowMs - 12 * 3_600_000;

  const mids = await fetchMids(coins);
  const candles = {};
  const funding8h = {};

  for (const coin of coins) {
    candles[coin] = await fetchBars15m(coin, barStartMs, nowMs);
    await pause(160);

    const fRows = await fetchHourlyFunding(coin, fundStartMs, nowMs);
    const tail = fRows.slice(-8);
    funding8h[coin] = tail.length > 0
      ? tail.reduce((acc, row) => acc + row[1], 0) / tail.length
      : 0;
    await pause(160);
  }

  return { nowMs, mids, candles, funding8h };
}
