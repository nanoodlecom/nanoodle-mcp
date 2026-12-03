import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAcpStore } from '../src/ecosystems/acp/durable-store.mjs';
import { createPublicationGate } from '../src/ecosystems/acp/publication.mjs';

const REF = 'https://results.invalid/greeting';
const PROVENANCE = { paymentId: 'pay_x', workflowDigest: 'a'.repeat(64), resultDigest: 'b'.repeat(64) };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-publication-'));
  const store = openAcpStore(join(dir, 'publications.json'), 'acp-publications');
  t.after(() => store.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { hostCalls: 0 };
  const gate = createPublicationGate({ store, publishArtifact: async () => { state.hostCalls++; return { deliverableRef: REF }; } });
  return { store, gate, state };
}

test('a finished run is staged pending: no buyer-visible reference before approval', async t => {
  const { gate, state } = setup(t);
  const staged = await gate.publishResult({ result: { content: [] }, idempotencyKey: '8453:7', provenance: PROVENANCE });
  assert.deepEqual(staged, { deliverableRef: REF, resultDigest: PROVENANCE.resultDigest });
  assert.equal(gate.status('8453:7'), 'pending');
  assert.equal(gate.visibleRef('8453:7'), null); // staged is not published
  await gate.publishResult({ result: { content: [] }, idempotencyKey: '8453:7', provenance: PROVENANCE });
  assert.equal(state.hostCalls, 1); // staging replays without re-hosting
});

test('approval publishes; publication is idempotent and cannot be discarded', async t => {
  const { gate } = setup(t);
  await gate.publishResult({ result: {}, idempotencyKey: '8453:7', provenance: PROVENANCE });
  gate.approve({ key: '8453:7' });
  assert.equal(gate.status('8453:7'), 'published');
  assert.equal(gate.visibleRef('8453:7'), REF);
  gate.approve({ key: '8453:7' });
  assert.throws(() => gate.discard({ key: '8453:7' }), /ACP_PUBLICATION_ALREADY_PUBLISHED/);
});

test('rejection discards the staged result and erases its reference', async t => {
  const { gate, store } = setup(t);
  await gate.publishResult({ result: {}, idempotencyKey: '8453:7', provenance: PROVENANCE });
  gate.discard({ key: '8453:7' });
  assert.equal(gate.status('8453:7'), 'discarded');
  assert.equal(gate.visibleRef('8453:7'), null);
  assert.equal(store.get('8453:7').deliverableRef, null); // reference erased per the journal
  assert.throws(() => gate.approve({ key: '8453:7' }), /ACP_PUBLICATION_DISCARDED/);
  assert.equal(gate.discard({ key: '8453:404' }), null); // nothing staged, nothing to discard
});
