import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAcpStore } from '../src/ecosystems/acp/durable-store.mjs';
import { createReservationBook } from '../src/ecosystems/acp/reservations.mjs';

const quote = (paymentId, downstreamUsdAtomic) => ({ paymentId, downstreamUsdAtomic });

function setup(t, balance = '1000000') {
  const dir = mkdtempSync(join(tmpdir(), 'acp-reservations-'));
  const path = join(dir, 'reservations.json');
  const store = openAcpStore(path, 'acp-reservations');
  t.after(() => store.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { balance };
  const book = createReservationBook({ store, balanceOf: () => state.balance });
  return { store, book, state, path };
}

test('reserve commits durably, replays idempotently and enforces capacity', t => {
  const { book } = setup(t);
  const first = book.reserve({ quote: quote('pay_1', '400000'), idempotencyKey: '8453:7' });
  assert.equal(first.status, 'reserved');
  assert.equal(first.reservationId, 'acp-res:8453:7');
  assert.deepEqual(book.reserve({ quote: quote('pay_1', '400000'), idempotencyKey: '8453:7' }), first);
  assert.equal(book.reservedTotal(), '400000'); // not double-reserved
  book.reserve({ quote: quote('pay_2', '400000'), idempotencyKey: '8453:8' });
  assert.equal(book.reservedTotal(), '800000');
  assert.throws(() => book.reserve({ quote: quote('pay_3', '400000'), idempotencyKey: '8453:9' }),
    /ACP_LIQUIDITY_INSUFFICIENT/);
  assert.throws(() => book.reserve({ quote: quote('pay_other', '400000'), idempotencyKey: '8453:7' }),
    /ACP_RESERVATION_CONFLICT/);
});

test('release is idempotent and terminal; a released key cannot reserve again', t => {
  const { book } = setup(t);
  book.reserve({ quote: quote('pay_1', '400000'), idempotencyKey: '8453:7' });
  const released = book.release({ key: '8453:7', reason: 'terminal' });
  assert.equal(released.status, 'released');
  assert.deepEqual(book.release({ key: '8453:7', reason: 'terminal' }), released);
  assert.equal(book.reservedTotal(), '0');
  assert.throws(() => book.reserve({ quote: quote('pay_1', '400000'), idempotencyKey: '8453:7' }),
    /ACP_RESERVATION_CONFLICT/);
  assert.equal(book.release({ key: '8453:404', reason: 'terminal' }), null);
});

test('crash recovery: reopen replays reservations and reconcile frees only terminal jobs', t => {
  const { book, store, path } = setup(t);
  book.reserve({ quote: quote('pay_1', '400000'), idempotencyKey: '8453:7' });
  book.reserve({ quote: quote('pay_2', '300000'), idempotencyKey: '8453:8' });
  store.close();
  // Simulated crash + restart: a fresh book over the same durable file.
  const store2 = openAcpStore(path, 'acp-reservations');
  t.after(() => store2.close());
  const book2 = createReservationBook({ store: store2, balanceOf: () => '1000000' });
  assert.equal(book2.reservedTotal(), '700000'); // nothing leaked, nothing lost
  assert.equal(book2.reserve({ quote: quote('pay_1', '400000'), idempotencyKey: '8453:7' }).reservationId,
    'acp-res:8453:7'); // replay after crash does not double-reserve
  const report = book2.reconcile({ isTerminal: key => key === '8453:7' });
  assert.deepEqual(report, { released: ['8453:7'], kept: ['8453:8'] });
  assert.equal(book2.reservedTotal(), '300000');
  assert.equal(book2.get('8453:7').releaseReason, 'reconcile');
});
