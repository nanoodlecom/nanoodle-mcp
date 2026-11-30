import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAcpStore } from '../src/ecosystems/acp/durable-store.mjs';
import { createLockedValuation } from '../src/ecosystems/acp/valuation.mjs';

const RAW = '1230000000000000000000000000000'; // 1.23 XNO in raw (1 XNO = 1e30 raw)
const ATOMIC_1XNO = '1000000000000000000000000000000';
const PAIR_1 = { usdNano: '1000000000', atomic: ATOMIC_1XNO, source: 'test' }; // 1 XNO = $1 -> ceiling 1230000
const PAIR_NEAR = { usdNano: '1008000000', atomic: ATOMIC_1XNO, source: 'test' }; // +0.8% drift
const PAIR_FAR = { usdNano: '1060000000', atomic: ATOMIC_1XNO, source: 'test' }; // +6% drift
const ECONOMICS = { priceAtomic: '2000000', platformFeeBps: 500 };

function setup(t, pair = PAIR_1) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-valuation-'));
  const store = openAcpStore(join(dir, 'valuation.json'), 'acp-valuation');
  t.after(() => store.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { pair };
  const valuation = createLockedValuation({ store, ratePairOf: () => state.pair, toleranceBps: 100, economics: ECONOMICS });
  return { store, valuation, state, dir };
}

test('first valuation locks the rate pair; the lock survives a price move', t => {
  const { valuation, state } = setup(t);
  const locked = valuation.lock('8453:7', { paymentId: 'pay_x', amountRaw: RAW });
  assert.equal(locked.usdCeilingAtomic, '1230000');
  assert.match(locked.rateDigest, /^[a-f0-9]{64}$/);
  state.pair = PAIR_FAR; // market moved +6% after the quote
  const replay = valuation.lock('8453:7', { paymentId: 'pay_x', amountRaw: RAW });
  assert.deepEqual(replay, locked); // replayed lock, never re-priced
  assert.equal(valuation.snapshot('8453:7').pair.usdNano, PAIR_1.usdNano);
});

test('settlement math comes from the locked snapshot within tolerance', t => {
  const { valuation, state } = setup(t);
  valuation.lock('8453:7', { paymentId: 'pay_x', amountRaw: RAW });
  state.pair = PAIR_NEAR; // +0.8% drift, inside the 1% tolerance
  const settled = valuation.verifyLocked('8453:7', { ...ECONOMICS, releasedAtomic: '1900000' });
  assert.equal(settled.usdCeilingAtomic, '1230000'); // locked ceiling, not the moved one
  assert.equal(settled.feeAtomic, '100000'); // ceil(2000000 * 500 / 10000) at the locked fee snapshot
});

test('drift beyond tolerance fails closed instead of re-pricing', t => {
  const { valuation, state } = setup(t);
  valuation.lock('8453:7', { paymentId: 'pay_x', amountRaw: RAW });
  state.pair = PAIR_FAR;
  assert.throws(() => valuation.verifyLocked('8453:7', { ...ECONOMICS, releasedAtomic: '1900000' }), /ACP_VALUATION_DRIFT/);
});

test('conflicting reuse, missing lock and oversize release fail closed', t => {
  const { valuation } = setup(t);
  valuation.lock('8453:7', { paymentId: 'pay_x', amountRaw: RAW });
  assert.throws(() => valuation.lock('8453:7', { paymentId: 'pay_y', amountRaw: RAW }), /ACP_VALUATION_CONFLICT/);
  assert.throws(() => valuation.lock('8453:7', { paymentId: 'pay_x', amountRaw: '5' }), /ACP_VALUATION_CONFLICT/);
  assert.throws(() => valuation.verifyLocked('8453:9', { ...ECONOMICS, releasedAtomic: '1' }), /ACP_VALUATION_MISSING/);
  assert.throws(() => valuation.verifyLocked('8453:7', { ...ECONOMICS, releasedAtomic: '2000001' }), /RELEASE_EXCEEDS_PRICE/);
  assert.throws(() => valuation.verifyLocked('8453:7', { priceAtomic: '3000000', platformFeeBps: 500, releasedAtomic: '1' }),
    /ACP_VALUATION_CONFLICT/); // economics moved against the locked fee snapshot
});

test('the lock is durable across a store reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-valuation-'));
  const path = join(dir, 'valuation.json');
  const first = openAcpStore(path, 'acp-valuation');
  createLockedValuation({ store: first, ratePairOf: () => PAIR_1, economics: ECONOMICS })
    .lock('8453:7', { paymentId: 'pay_x', amountRaw: RAW });
  first.close();
  const second = openAcpStore(path, 'acp-valuation');
  t.after(() => second.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const valuation = createLockedValuation({ store: second, ratePairOf: () => PAIR_FAR, economics: ECONOMICS });
  assert.equal(valuation.snapshot('8453:7').usdCeilingAtomic, '1230000');
});
