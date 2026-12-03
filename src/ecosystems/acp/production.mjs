import { check } from './journal.mjs';
import { openAcpStore } from './durable-store.mjs';
import { createLockedValuation } from './valuation.mjs';
import { createReservationBook } from './reservations.mjs';
import { createDownstreamConfirmer } from './confirmation.mjs';
import { createSealedInputStore } from './sealed-inputs.mjs';
import { createPublicationGate } from './publication.mjs';

/** Production composition for the ACP seller — the five seams behind the
 * live-mode flag. Builds the durable seam stores and returns both halves
 * of the wiring: `workflowInjections` for createNanoWorkflowBoundary
 * (valueNanoQuote / reserveNanoQuote / confirmNanoPayment / retainCall /
 * recoverCall / publishResult) and `seams` for createAcpSeller's live
 * mode (settlement verification, reservation release, publication
 * approval). Every chain, wallet, rate, sealing and hosting effect stays
 * behind the injected interfaces — this module constructs no signer,
 * opens no socket and holds no key material. recover() is the
 * after-crash entry point: it reconciles durable liquidity reservations
 * against the job journal's terminal states.
 */
export function createAcpProductionSeams({ stores, sealer, gate, ratePairOf, balanceOf,
  publishArtifact, economics = null, toleranceBps = 100, overheadBps = 0,
  pollMs = 1000, confirmTimeoutMs = 30000, sleep, now = Date.now }) {
  check(stores && stores.valuation && stores.reservations && stores.inputs && stores.publications
    && typeof ratePairOf === 'function' && typeof balanceOf === 'function',
    'ACP_PRODUCTION_CONFIG_REQUIRED');
  const valuationStore = openAcpStore(stores.valuation, 'acp-valuation');
  const reservationStore = openAcpStore(stores.reservations, 'acp-reservations');
  const inputStore = openAcpStore(stores.inputs, 'acp-inputs');
  const publicationStore = openAcpStore(stores.publications, 'acp-publications');
  try {
    const valuation = createLockedValuation({ store: valuationStore, ratePairOf, toleranceBps, overheadBps, economics, now });
    const reservations = createReservationBook({ store: reservationStore, balanceOf, now });
    const confirmer = createDownstreamConfirmer({ gate, reservations, pollMs, timeoutMs: confirmTimeoutMs, sleep, now });
    const inputs = createSealedInputStore({ store: inputStore, sealer, now });
    const publication = createPublicationGate({ store: publicationStore, publishArtifact, now });
    return Object.freeze({
      seams: Object.freeze({ valuation, reservations, inputs, publication }),
      workflowInjections: Object.freeze({
        valueNanoQuote: ({ idempotencyKey, ...quote }) => valuation.lock(idempotencyKey, quote),
        reserveNanoQuote: ({ quote, idempotencyKey }) => reservations.reserve({ quote, idempotencyKey }),
        confirmNanoPayment: args => confirmer.confirmNanoPayment(args),
        retainCall: args => inputs.retainCall(args),
        recoverCall: args => inputs.recoverCall(args),
        publishResult: args => publication.publishResult(args),
      }),
      recover({ journal }) {
        check(journal && typeof journal.get === 'function', 'ACP_PRODUCTION_CONFIG_REQUIRED');
        return reservations.reconcile({ isTerminal: key =>
          ['completed', 'rejected', 'expired'].includes(journal.get(key)?.state) });
      },
      close() { for (const s of [valuationStore, reservationStore, inputStore, publicationStore]) s.close(); },
    });
  } catch (e) {
    for (const s of [valuationStore, reservationStore, inputStore, publicationStore]) { try { s.close(); } catch {} }
    throw e;
  }
}
