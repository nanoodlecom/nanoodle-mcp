import { check } from './journal.mjs';

/** Production seam 5 — approved result publication.
 * Implements the publishResult injection of nano-workflow.mjs. A finished
 * run is staged, never published: publishResult hands the raw result to
 * the injected artifact hoster, records the resulting reference as
 * PENDING in the durable store, and returns it so the ACP receipt can
 * name it. The reference becomes buyer-visible only when approve() runs
 * — the seller calls it from the terminal transition that observed
 * JobCompleted + PaymentReleased on finalized chain evidence — and
 * visibleRef() returns null until then. Rejection or expiry discards the
 * staged record and erases the reference from the store, per the job
 * journal. Staging is idempotent per job key; approving a discarded
 * record or discarding a published one fails closed.
 */
export function createPublicationGate({ store, publishArtifact, now = Date.now }) {
  check(store && typeof publishArtifact === 'function', 'ACP_PUBLICATION_CONFIG_REQUIRED');
  return Object.freeze({
    async publishResult({ result, idempotencyKey: key, signal, provenance }) {
      check(provenance && /^[a-f0-9]{64}$/.test(provenance.resultDigest ?? ''), 'ACP_PUBLICATION_PROVENANCE_INVALID');
      const existing = store.get(key);
      if (existing) {
        check(existing.resultDigest === provenance.resultDigest, 'ACP_PUBLICATION_CONFLICT');
        check(existing.status !== 'discarded', 'ACP_PUBLICATION_DISCARDED');
        return { deliverableRef: existing.deliverableRef, resultDigest: existing.resultDigest };
      }
      const hosted = await publishArtifact({ result, provenance, idempotencyKey: key, signal });
      check(hosted && typeof hosted.deliverableRef === 'string'
        && hosted.deliverableRef.startsWith('https://') && hosted.deliverableRef.length <= 2048,
        'ACP_PUBLICATION_REF_INVALID');
      const record = { status: 'pending', deliverableRef: hosted.deliverableRef,
        resultDigest: provenance.resultDigest,
        provenance: { paymentId: provenance.paymentId, workflowDigest: provenance.workflowDigest },
        stagedAt: now(), publishedAt: null, discardedAt: null };
      store.put(key, record);
      return { deliverableRef: record.deliverableRef, resultDigest: record.resultDigest };
    },
    approve({ key }) {
      const record = store.get(key);
      check(record, 'ACP_PUBLICATION_MISSING');
      if (record.status === 'published') return record;
      check(record.status === 'pending', 'ACP_PUBLICATION_DISCARDED');
      const next = { ...record, status: 'published', publishedAt: now() };
      store.put(key, next);
      return next;
    },
    discard({ key }) {
      const record = store.get(key);
      if (!record) return null;
      if (record.status === 'discarded') return record;
      check(record.status === 'pending', 'ACP_PUBLICATION_ALREADY_PUBLISHED');
      const next = { ...record, status: 'discarded', deliverableRef: null, discardedAt: now() };
      store.put(key, next);
      return next;
    },
    status(key) { return store.get(key)?.status ?? null; },
    visibleRef(key) {
      const record = store.get(key);
      return record?.status === 'published' ? record.deliverableRef : null;
    },
  });
}
