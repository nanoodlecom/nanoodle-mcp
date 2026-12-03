import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownstreamConfirmer } from '../src/ecosystems/acp/confirmation.mjs';

const QUOTE = { paymentId: 'pay_x', expiresAt: Date.now() + 60000 };
const noSleep = async () => {};

function recorder() {
  const released = [];
  return { released, release: entry => { released.push(entry); return entry; } };
}

test('delivery evidence requires the gate to report paid, not merely quoted', async () => {
  let polls = 0;
  const gate = { quote: () => ({ status: ++polls >= 3 ? 'paid' : 'pending' }) };
  const confirmer = createDownstreamConfirmer({ gate, pollMs: 1, timeoutMs: 5000, sleep: noSleep });
  const evidence = await confirmer.confirmNanoPayment({ quote: QUOTE, idempotencyKey: '8453:7' });
  assert.deepEqual(evidence, { paymentId: 'pay_x', status: 'paid' });
  assert.equal(polls, 3);
});

test('an already-paid quote confirms on the first poll', async () => {
  const gate = { quote: () => ({ status: 'paid' }) };
  const confirmer = createDownstreamConfirmer({ gate, pollMs: 1, timeoutMs: 5000, sleep: noSleep });
  assert.deepEqual(await confirmer.confirmNanoPayment({ quote: QUOTE, idempotencyKey: '8453:7' }),
    { paymentId: 'pay_x', status: 'paid' });
});

test('timeout fails the job closed and releases the reservation', async () => {
  const gate = { quote: () => ({ status: 'pending' }) };
  const reservations = recorder();
  const confirmer = createDownstreamConfirmer({ gate, reservations, pollMs: 1, timeoutMs: 10, sleep: noSleep });
  await assert.rejects(
    confirmer.confirmNanoPayment({ quote: QUOTE, idempotencyKey: '8453:7' }),
    /ACP_DOWNSTREAM_PAYMENT_TIMEOUT/);
  assert.deepEqual(reservations.released, [{ key: '8453:7', reason: 'timeout' }]);
});

test('an expired quote is the deadline even with a longer timeout', async () => {
  const gate = { quote: () => ({ status: 'pending' }) };
  const reservations = recorder();
  const confirmer = createDownstreamConfirmer({ gate, reservations, pollMs: 1, timeoutMs: 60000, sleep: noSleep });
  await assert.rejects(
    confirmer.confirmNanoPayment({ quote: { paymentId: 'pay_x', expiresAt: Date.now() - 1 }, idempotencyKey: '8453:7' }),
    /ACP_DOWNSTREAM_PAYMENT_TIMEOUT/);
  assert.equal(reservations.released.length, 1);
});
