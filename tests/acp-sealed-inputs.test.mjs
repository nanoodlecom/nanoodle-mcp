import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAcpStore } from '../src/ecosystems/acp/durable-store.mjs';
import { createSealedInputStore } from '../src/ecosystems/acp/sealed-inputs.mjs';
import { hash } from '../src/ecosystems/acp/journal.mjs';

// Test-double sealer: production sealing is the operator's injected crypto.
// This reversible fake only proves the store never persists plaintext.
const sealer = {
  seal: async plain => `sealed:${Buffer.from(plain, 'utf8').toString('base64')}`,
  unseal: async sealed => Buffer.from(sealed.slice('sealed:'.length), 'base64').toString('utf8'),
};
const CALL = { name: 'hello-noodle', arguments: { Idea: 'Ada' } };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-inputs-'));
  const path = join(dir, 'inputs.json');
  const store = openAcpStore(path, 'acp-inputs');
  t.after(() => store.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { store, path, inputs: createSealedInputStore({ store, sealer }) };
}

test('retain seals before persisting; the store file holds no plaintext inputs', async t => {
  const { inputs, path } = setup(t);
  await inputs.retainCall({ call: CALL, callDigest: hash(CALL), idempotencyKey: '8453:7' });
  const raw = readFileSync(path, 'utf8');
  assert.ok(!raw.includes('"Idea":"Ada"') && !raw.includes('hello-noodle'), 'plaintext leaked into the sealed store');
  assert.ok(raw.includes('sealed:'));
});

test('recover returns the exact inputs and is idempotent', async t => {
  const { inputs } = setup(t);
  await inputs.retainCall({ call: CALL, callDigest: hash(CALL), idempotencyKey: '8453:7' });
  await inputs.retainCall({ call: CALL, callDigest: hash(CALL), idempotencyKey: '8453:7' }); // replay
  assert.deepEqual(await inputs.recoverCall({ callDigest: hash(CALL), idempotencyKey: '8453:7' }), CALL);
  assert.deepEqual(await inputs.recoverCall({ callDigest: hash(CALL), idempotencyKey: '8453:7' }), CALL);
});

test('crash resume: inputs retained before a crash recover exactly after reopen', async t => {
  const { inputs, store, path } = setup(t);
  await inputs.retainCall({ call: CALL, callDigest: hash(CALL), idempotencyKey: '8453:7' });
  store.close();
  const store2 = openAcpStore(path, 'acp-inputs');
  t.after(() => store2.close());
  const resumed = createSealedInputStore({ store: store2, sealer });
  assert.deepEqual(await resumed.recoverCall({ callDigest: hash(CALL), idempotencyKey: '8453:7' }), CALL);
});

test('digest mismatches and unknown keys fail closed', async t => {
  const { inputs } = setup(t);
  await assert.rejects(inputs.retainCall({ call: CALL, callDigest: 'a'.repeat(64), idempotencyKey: '8453:7' }),
    /ACP_INPUT_DIGEST_MISMATCH/);
  await assert.rejects(inputs.recoverCall({ callDigest: hash(CALL), idempotencyKey: '8453:404' }),
    /ACP_INPUT_NOT_RETAINED/);
  await inputs.retainCall({ call: CALL, callDigest: hash(CALL), idempotencyKey: '8453:7' });
  await assert.rejects(inputs.recoverCall({ callDigest: 'b'.repeat(64), idempotencyKey: '8453:7' }),
    /ACP_INPUT_DIGEST_MISMATCH/);
  await assert.rejects(inputs.retainCall({ call: { name: 'other', arguments: {} }, callDigest: hash({ name: 'other', arguments: {} }), idempotencyKey: '8453:7' }),
    /ACP_INPUT_CONFLICT/);
});
