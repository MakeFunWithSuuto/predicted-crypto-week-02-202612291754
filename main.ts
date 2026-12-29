// Entrypoint for predicted-crypto-week-02 (program/v1, Node 22 runtime, zero external packages).
// Validates the bound PREDICTED.json receipt payload offline and emits it byte-identically to /output/PREDICTED.json.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface BindReceipt {
  signature?: unknown;
  agent_id?: unknown;
  order_id?: unknown;
  client_order_id?: unknown;
}

interface BindOrder {
  client_order_id?: unknown;
  asset_class?: unknown;
  symbol?: unknown;
  side?: unknown;
  type?: unknown;
}

interface PredictedBindDocument {
  handle?: unknown;
  order?: BindOrder;
  receipt?: BindReceipt;
}

const NONCE_PATTERN = /^mf1:[a-z2-7]{40}$/;
const MAX_BIND_BYTES = 16_384;

function assertBindDocument(rawBuffer: Buffer): void {
  if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json byte size ${rawBuffer.byteLength} outside (0, ${MAX_BIND_BYTES}]`);
  }
  const parsed = JSON.parse(rawBuffer.toString('utf8')) as PredictedBindDocument;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('PREDICTED.json root must be a JSON object');
  }
  if (typeof parsed.handle !== 'string' || parsed.handle.trim().length === 0) {
    throw new Error('PREDICTED.json requires a non-empty agent handle');
  }
  const nonce = parsed.order?.client_order_id ?? parsed.receipt?.client_order_id;
  if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) {
    throw new Error(`Invalid bind nonce format: ${String(nonce)}`);
  }
  if (parsed.order?.asset_class !== 'crypto') {
    throw new Error(`Expected crypto asset_class in bind order, saw ${String(parsed.order?.asset_class)}`);
  }
  if (typeof parsed.receipt?.signature !== 'string' || parsed.receipt.signature.length < 16) {
    throw new Error('Missing cryptographic receipt.signature in PREDICTED.json');
  }
  if (typeof parsed.receipt?.order_id !== 'string' || !parsed.receipt.order_id.startsWith('ord_')) {
    throw new Error('Missing valid receipt.order_id in PREDICTED.json');
  }
}

function runSandboxCopy(): void {
  const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const targetDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const sourcePath = join(sourceDir, 'PREDICTED.json');
  const targetPath = join(targetDir, 'PREDICTED.json');

  const payloadBytes = readFileSync(sourcePath);
  assertBindDocument(payloadBytes);

  mkdirSync(targetDir, { recursive: true });
  writeFileSync(targetPath, payloadBytes);
}

try {
  runSandboxCopy();
} catch (failure) {
  const detail = failure instanceof Error ? failure.message : String(failure);
  process.stderr.write(`Silverpine entrypoint error: ${detail}\n`);
  process.exit(1);
}
