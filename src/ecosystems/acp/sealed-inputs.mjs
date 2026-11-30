import { check, hash } from './journal.mjs';

/** Production seam 4 — protected input recovery.
 * Implements the retainCall / recoverCall injections of
 * nano-workflow.mjs. Buyer inputs are sealed by the injected sealer
 * (encryption lives behind that interface; no key material exists in
 * this module or anywhere in the repo) and only the sealed blob plus
 * its call digest reach the durable store — plaintext inputs never
 * touch any journal, matching the seller's invariant that no prompts
 * are persisted by the orchestration journal. Retain is fsynced before
 * it returns and is idempotent per job key, so a crash mid-job can
 * recover the exact inputs and resume; recovery re-verifies the digest
 * after unsealing and fails closed on any mismatch.
 */
export function createSealedInputStore({ store, sealer, now = Date.now }) {
  check(store && sealer && typeof sealer.seal === 'function' && typeof sealer.unseal === 'function',
    'ACP_INPUT_STORE_CONFIG_REQUIRED');
  async function unsealVerified(record) {
    const plain = await sealer.unseal(record.sealed);
    check(typeof plain === 'string', 'ACP_INPUT_UNSEAL_FAILED');
    let call;
    try { call = JSON.parse(plain); } catch { throw new Error('ACP_INPUT_UNSEAL_FAILED'); }
    check(hash(call) === record.callDigest, 'ACP_INPUT_DIGEST_MISMATCH');
    return call;
  }
  return Object.freeze({
    async retainCall({ call, callDigest, idempotencyKey: key }) {
      check(call && typeof call === 'object' && hash(call) === callDigest, 'ACP_INPUT_DIGEST_MISMATCH');
      const existing = store.get(key);
      if (existing) {
        check(existing.callDigest === callDigest, 'ACP_INPUT_CONFLICT');
        await unsealVerified(existing);
        return { callDigest };
      }
      const plain = JSON.stringify(call);
      const sealed = await sealer.seal(plain);
      check(typeof sealed === 'string' && sealed.length > 0 && sealed !== plain, 'ACP_INPUT_SEAL_FAILED');
      store.put(key, { callDigest, sealed, retainedAt: now() });
      return { callDigest };
    },
    async recoverCall({ callDigest, idempotencyKey: key }) {
      const record = store.get(key);
      check(record, 'ACP_INPUT_NOT_RETAINED');
      check(record.callDigest === callDigest, 'ACP_INPUT_DIGEST_MISMATCH');
      return unsealVerified(record);
    },
  });
}
