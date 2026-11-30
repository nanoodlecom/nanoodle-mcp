import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAcpJournal, ZERO } from '../src/ecosystems/acp/journal.mjs';
import { createAcpSeller } from '../src/ecosystems/acp/seller.mjs';
import { createNanoWorkflowBoundary } from '../src/ecosystems/acp/nano-workflow.mjs';
import { createAcpProductionSeams } from '../src/ecosystems/acp/production.mjs';

const provider = '0x1111111111111111111111111111111111111111';
const client = '0x2222222222222222222222222222222222222222';
const evaluator = '0x3333333333333333333333333333333333333333';
const txHash = '0x' + '55'.repeat(32), blockHash = '0x' + '44'.repeat(32);
const epoch = 1804204800000;
const RAW = '1230000000000000000000000000000'; // 1.23 XNO at the test pair (1 XNO = $1) -> $1.23 ceiling
const ATOMIC_1XNO = '1000000000000000000000000000000';
const ECONOMICS = { priceAtomic: '2000000', platformFeeBps: 500, maxDownstreamUsdAtomic: '1300000',
  maxConversionUsdAtomic: '100000', maxNetworkUsdAtomic: '100000', minMarginUsdAtomic: '400000' };
const OFFERING = { name: 'Noodle fixed response', tool: 'hello-noodle', workflowDigest: 'c'.repeat(64),
  provider, inputNames: ['Idea'], resultHosts: ['results.invalid'] };
const DELIVERABLE_HASH = '0x' + 'ab'.repeat(32);

class JobSession {
  constructor(chainId, jobId, roles) { Object.assign(this, { chainId, jobId, roles }); }
  async setBudget(budget) { this.budget = budget; }
  async submit(deliverable) { this.submitted = deliverable; }
}
const sdk = { JobSession, AcpAgent: class {}, AssetToken: { usdcFromRaw: raw => ({ rawAmount: raw }) },
  hashDeliverable: () => DELIVERABLE_HASH };
const sealer = { seal: async p => `sealed:${Buffer.from(p).toString('base64')}`,
  unseal: async s => Buffer.from(s.slice(7), 'base64').toString('utf8') };
const message = () => ({ kind: 'message', chainId: 8453, onChainJobId: '7', from: client,
  contentType: 'requirement', content: '{"Idea":"Ada"}' });
const system = () => ({ kind: 'system', chainId: 8453, onChainJobId: '7', event: { jobId: '7' } });
const ev = (name, args) => ({ name, args, transactionHash: txHash, blockHash, blockNumber: '100' });

function liveFixture(t, { pair } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-live-'));
  const journal = openAcpJournal(join(dir, 'jobs.json'));
  t.after(() => journal.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rate = { pair: pair ?? { usdNano: '1000000000', atomic: ATOMIC_1XNO, source: 'test' } };
  const gateState = { paid: false };
  const x402 = { paymentId: 'pay_fixture', amountRaw: RAW, amountUsd: 1.23,
    expiresAt: new Date(epoch + 900000).toISOString() };
  const gate = { quote: () => ({ status: gateState.paid ? 'paid' : 'pending', tool: 'hello-noodle',
    amountRaw: RAW, expiresAt: x402.expiresAt }) };
  const production = createAcpProductionSeams({
    stores: { valuation: join(dir, 'valuation.json'), reservations: join(dir, 'reservations.json'),
      inputs: join(dir, 'inputs.json'), publications: join(dir, 'publications.json') },
    sealer, gate, ratePairOf: () => rate.pair, balanceOf: () => '5000000',
    publishArtifact: async () => ({ deliverableRef: 'https://results.invalid/greeting' }),
    economics: ECONOMICS, pollMs: 1, confirmTimeoutMs: 2000, now: () => epoch });
  t.after(() => production.close());
  const dispatch = async req => req.params.arguments._payment_id
    ? { result: { content: [{ type: 'text', text: 'Hello Ada' }] } }
    : { result: { structuredContent: { x402 } } };
  const workflow = createNanoWorkflowBoundary({ registry: { prepareCall: async () => {} }, dispatch, gate,
    resolveWorkflowDigest: async () => OFFERING.workflowDigest, ...production.workflowInjections });
  const job = { status: 0, budget: 0n, events: [] };
  const readJob = async () => ({ chainId: 8453, id: '7', client, provider, evaluator, hook: ZERO,
    description: OFFERING.name, expiredAt: BigInt(epoch / 1000 + 600), budget: job.budget,
    status: job.status, provenance: { source: 'finalized_rpc' }, events: job.events });
  const seller = createAcpSeller({ enabled: true, mode: 'live', sdk, journal, readJob, workflow,
    offering: OFFERING, economics: ECONOMICS, seams: production.seams, now: () => epoch, timeoutMs: 5000 });
  const session = new JobSession(8453, '7', ['provider']);
  return { journal, production, seller, session, job, gateState, rate,
    async fund() {
      assert.equal((await seller.handle(session, message())).state, 'awaiting_funding');
      job.status = 1; job.budget = 2000000n;
      job.events.push(ev('JobFunded', { client, amount: 2000000n }));
      gateState.paid = true; // operator wallet settles the downstream quote
      assert.equal((await seller.handle(session, system())).state, 'submitted');
    },
    complete(amount = 1900000n) {
      job.status = 3;
      job.events.push(ev('JobSubmitted', { provider, deliverable: DELIVERABLE_HASH }),
        ev('JobCompleted', { evaluator }), ev('PaymentReleased', { provider, amount }));
      return seller.handle(session, system());
    },
  };
}

test('live mode stays fail-closed: no seams, an incomplete seam, or an unknown fee never constructs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-gating-'));
  const journal = openAcpJournal(join(dir, 'jobs.json'));
  t.after(() => journal.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { enabled: true, mode: 'live', sdk, journal, readJob: async () => {}, workflow: {},
    offering: OFFERING, economics: ECONOMICS };
  assert.throws(() => createAcpSeller(base), /ACP_LIVE_NOT_IMPLEMENTED/);
  const seams = { valuation: { verifyLocked: () => {} }, reservations: { release: () => {} },
    inputs: {}, publication: { approve: () => {}, discard: () => {} } };
  assert.throws(() => createAcpSeller({ ...base, seams: { ...seams, publication: { approve: () => {} } } }),
    /ACP_LIVE_NOT_IMPLEMENTED/);
  assert.throws(() => createAcpSeller({ ...base, seams, economics: { ...ECONOMICS, platformFeeBps: null } }),
    /PLATFORM_FEES_REQUIRED/); // the fee is confirmed or the seller does not exist — never guessed
  assert.equal(typeof createAcpSeller({ ...base, seams }).handle, 'function');
  assert.equal(typeof createAcpSeller({ enabled: true, mode: 'offline-qualification', sdk, journal,
    readJob: async () => {}, workflow: {}, offering: OFFERING, economics: ECONOMICS }).handle, 'function');
});

test('live lifecycle: locked valuation settles, approval publishes, terminal releases liquidity', async t => {
  const f = liveFixture(t);
  await f.fund();
  const { seams } = f.production;
  assert.equal(seams.valuation.snapshot('8453:7').usdCeilingAtomic, '1230000'); // locked at quote time
  assert.equal(seams.reservations.reservedTotal(), '1230000'); // worst-case cost reserved durably
  assert.equal(seams.publication.status('8453:7'), 'pending'); // staged, not published
  assert.equal(seams.publication.visibleRef('8453:7'), null);
  const done = await f.complete();
  assert.equal(done.state, 'completed');
  assert.equal(done.lockedSettlement.usdCeilingAtomic, '1230000');
  assert.equal(done.lockedSettlement.feeAtomic, '100000');
  assert.equal(seams.publication.status('8453:7'), 'published'); // evaluator approval published it
  assert.equal(seams.publication.visibleRef('8453:7'), 'https://results.invalid/greeting');
  assert.equal(seams.reservations.reservedTotal(), '0'); // liquidity released at terminal
});

test('live rejection discards the staged result and releases the reservation', async t => {
  const f = liveFixture(t);
  await f.fund();
  f.job.status = 4;
  f.job.events.push(ev('JobRejected', { rejector: evaluator }));
  const done = await f.seller.handle(f.session, system());
  assert.equal(done.state, 'rejected');
  assert.equal(f.production.seams.publication.status('8453:7'), 'discarded');
  assert.equal(f.production.seams.publication.visibleRef('8453:7'), null);
  assert.equal(f.production.seams.reservations.reservedTotal(), '0');
});

test('a rate move beyond tolerance after the lock fails settlement closed', async t => {
  const f = liveFixture(t);
  await f.fund();
  f.rate.pair = { usdNano: '1140000000', atomic: ATOMIC_1XNO, source: 'test' }; // +14% drift
  const done = await f.complete();
  assert.equal(done.state, 'review_required'); // never settled at the moved rate
  assert.equal(done.reviewCode, 'ACP_REVIEW_REQUIRED');
  assert.equal(f.production.seams.publication.status('8453:7'), 'pending'); // still unpublished
  assert.equal(f.production.seams.reservations.reservedTotal(), '1230000'); // still held for review
});
