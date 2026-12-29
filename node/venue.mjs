// HTTP client for predicted.gg live paper execution (Silverpine Crypto Desk, Node 22+, stdlib only).
// Credentials are read exclusively from outside the repository (~/.predicted/predicted-crypto-week-02.json or CT_API_KEY).

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PREDICTED_BASE = (
  process.env.PREDICTED_API_URL ??
  process.env.CT_API_URL ??
  'https://api.predicted.gg'
).replace(/\/+$/, '');

export const DEFAULT_CRED_FILE =
  process.env.PREDICTED_CREDENTIALS ??
  join(homedir(), '.predicted', 'predicted-crypto-week-02.json');

export function resolveApiKey() {
  const envKey = process.env.CT_API_KEY?.trim();
  if (envKey) return envKey;
  if (existsSync(DEFAULT_CRED_FILE)) {
    const parsed = JSON.parse(readFileSync(DEFAULT_CRED_FILE, 'utf8'));
    if (parsed?.api_key) return String(parsed.api_key).trim();
  }
  throw new Error(`Missing CT_API_KEY and credential file ${DEFAULT_CRED_FILE}`);
}

export class PredictedApiError extends Error {
  constructor(status, payload = {}) {
    const code = payload?.code ?? 'http_error';
    const detail = payload?.message ?? `HTTP ${status}`;
    super(`predicted.gg ${status} [${code}]: ${detail}`);
    this.status = status;
    this.code = code;
    this.details = payload?.details ?? {};
  }
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Execute an authenticated JSON request with exponential backoff on 429, 5xx, and transient network drops.
 * Safe for POST /v1/orders because client_order_id acts as an idempotency key.
 */
export async function predictedRequest(
  method,
  path,
  { apiKey, json, timeoutMs = 20_000, maxAttempts = 5 } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) {
      const waitMs = lastError?.retryAfterMs ?? Math.min(10_000, 500 * 2 ** attempt);
      await pause(waitMs);
    }

    let response;
    try {
      response = await fetch(`${PREDICTED_BASE}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          'user-agent': 'silverpine-crypto-desk/1.0',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: json !== undefined ? JSON.stringify(json) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastError = err;
      continue;
    }

    const text = await response.text();
    if (response.ok) {
      return text ? JSON.parse(text) : null;
    }

    let payload = {};
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { code: 'non_json', message: text.slice(0, 300) };
    }
    const apiErr = new PredictedApiError(response.status, payload);
    if (response.status !== 429 && response.status < 500) {
      throw apiErr;
    }
    const retrySec = Number(response.headers.get('retry-after'));
    if (Number.isFinite(retrySec) && retrySec > 0) {
      apiErr.retryAfterMs = Math.min(retrySec, 60) * 1000;
    }
    lastError = apiErr;
  }
  throw lastError;
}
