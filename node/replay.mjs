// Deterministic self-verification suite for Silverpine Crypto Desk (Node 22+, stdlib only).
// Exercises MPPM(gamma=10) math, dispersion scaling, rank hysteresis, beta balance, and UTC-day stops offline.

import assert from 'node:assert/strict';
import {
  calculateMppm10,
  computeAllocation,
  decideTick,
  DESK_PARAMS,
  realizedDailyVol,
  rollingBtcBeta,
} from './silverpine.mjs';

function synthPriceSeries(length, driftPerBar, amp, phase) {
  const out = [];
  let px = 100;
  for (let i = 0; i < length; i += 1) {
    const wave = Math.sin((i + phase) * 0.14) * amp;
    px *= Math.exp(driftPerBar + wave);
    out.push(px);
  }
  return out;
}

function verifyMppmFormula() {
  const flat = calculateMppm10(Array(8).fill(0), Array(8).fill(1), 0.04);
  assert.ok(flat < 0 && flat > -0.05, `Cash par MPPM expected near -0.04, got ${flat}`);

  const steady = calculateMppm10([0.04, 0.04, 0, 0, 0, 0, 0, 0], Array(8).fill(1), 0.04);
  const lumped = calculateMppm10([0.0816, 0, 0, 0, 0, 0, 0, 0], Array(8).fill(1), 0.04);
  assert.ok(steady > lumped, `Spreading gains across splits must beat lumping (${steady} vs ${lumped})`);

  const ruin = calculateMppm10([-1.0], [1], 0.04);
  assert.equal(ruin, -100, 'Ruin split must score at -100 floor');
}

function verifyAllocationAndGuards() {
  const n = 320;
  const btc = synthPriceSeries(n, 0.0001, 0.003, 0);
  const closesByCoin = {
    BTC: btc,
    ETH: synthPriceSeries(n, 0.0002, 0.004, 1),
    SOL: synthPriceSeries(n, -0.0004, 0.006, 2),
    HYPE: synthPriceSeries(n, 0.0009, 0.007, 3),
    ZEC: synthPriceSeries(n, 0.0014, 0.009, 4),
    XRP: synthPriceSeries(n, -0.0008, 0.005, 5),
    NEAR: synthPriceSeries(n, -0.0006, 0.006, 6),
  };
  const fundingByCoin = {
    BTC: 0.00001,
    ETH: 0.00001,
    SOL: -0.00002,
    HYPE: 0.00004,
    ZEC: 0.00008,
    XRP: -0.00003,
    NEAR: -0.00001,
  };

  const volBtc = realizedDailyVol(btc, 96);
  assert.ok(volBtc > 0.005 && volBtc < 0.5, `Unexpected BTC vol ${volBtc}`);

  const betaEth = rollingBtcBeta(btc, closesByCoin.ETH, 288);
  assert.ok(betaEth >= 0.3 && betaEth <= 2.5, `Beta out of clamp bounds: ${betaEth}`);

  const alloc = computeAllocation({
    closesByCoin,
    fundingByCoin,
    heldQtyByCoin: {},
    equity: 100_000,
    params: DESK_PARAMS,
  });
  assert.ok(alloc !== null, 'Initial allocation should not be null');
  assert.equal(alloc.longs.length, 3, 'Must choose 3 longs');
  assert.equal(alloc.shorts.length, 3, 'Must choose 3 shorts');

  const grossUsd = Object.values(alloc.targetUsd).reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(grossUsd <= 100_000 * DESK_PARAMS.ceilingGross + 1e-6, 'Gross must honor hard cap');
  assert.ok(alloc.dispFactor >= DESK_PARAMS.spreadFloor && alloc.dispFactor <= DESK_PARAMS.spreadCeil);

  // Confirm rank hysteresis holds unchanged positions
  const heldQtyByCoin = {};
  for (const c of alloc.longs) heldQtyByCoin[c] = 1;
  for (const c of alloc.shorts) heldQtyByCoin[c] = -1;
  const repeat = computeAllocation({ closesByCoin, fundingByCoin, heldQtyByCoin, equity: 100_000 });
  assert.equal(repeat, null, 'Unchanged legs must return null to avoid churn');

  // Confirm UTC-day stop-loss flattens book
  const state = {
    dayStamp: '2026-12-30',
    dayStartEquity: 100_000,
    dayHighEquity: 100_000,
    stoppedForDay: false,
    bankedForDay: false,
    lastRotateMs: Date.parse('2026-12-30T01:00:00Z'),
  };
  const stopped = decideTick({
    nowMs: Date.parse('2026-12-30T04:00:00Z'),
    equity: 97_700,
    heldQtyByCoin,
    closesByCoin,
    fundingByCoin,
    state,
  });
  assert.equal(stopped.mode, 'flatten', 'Daily loss > 2.2% must trigger flatten');
  assert.equal(state.stoppedForDay, true);
}

verifyMppmFormula();
verifyAllocationAndGuards();
console.log('Silverpine Crypto Desk offline self-tests passed.');
