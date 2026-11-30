import { openSync, closeSync, readFileSync, unlinkSync } from 'node:fs';
import { writePrivateStateSync } from '../../private-state.mjs';
import { check, copy } from './journal.mjs';

/** Generic durable record store for the ACP production seams.
 * One JSON file per seam, replaced through writePrivateStateSync (staging
 * file, fsync, atomic rename, directory fsync) — the same primitive the
 * x402 boundary store uses. A mutation returns only after its state is
 * durable; a failed write poisons the handle so no later operation can run
 * against an uncommitted in-memory transition. Exclusive lifetime lock: a
 * crash leaves it in place and requires operator review, exactly like the
 * job journal. Corrupt state throws at open instead of resetting — a reset
 * would silently erase reservations, sealed inputs or publication state.
 */
export function openAcpStore(path, kind) {
  check(typeof kind === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(kind), 'STORE_KIND_INVALID');
  const lock = `${path}.lock`;
  const fd = openSync(lock, 'wx', 0o600);
  let closed = false, poisoned = false;
  let data;
  try {
    try { data = JSON.parse(readFileSync(path, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') data = { version: 1, kind, records: {} }; else throw e; }
    check(data.version === 1 && data.kind === kind && data.records
      && Object.getPrototypeOf(data.records) === Object.prototype, 'STORE_INVALID');
  } catch { closeSync(fd); unlinkSync(lock); throw new Error('STORE_INVALID'); }
  function persist(next) {
    check(!closed && !poisoned, 'STORE_UNAVAILABLE');
    try { writePrivateStateSync(path, JSON.stringify(next)); data = next; }
    catch { poisoned = true; throw new Error('STORE_UNAVAILABLE'); }
  }
  const key = k => check(typeof k === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/.test(k), 'STORE_KEY_INVALID');
  return Object.freeze({
    kind,
    get(k) { key(k); check(!closed && !poisoned, 'STORE_UNAVAILABLE'); return data.records[k] ? copy(data.records[k]) : null; },
    put(k, record) {
      key(k); check(record && typeof record === 'object' && !Array.isArray(record), 'STORE_RECORD_INVALID');
      const next = copy(data); next.records[k] = copy(record); persist(next);
      return copy(record);
    },
    entries() { check(!closed && !poisoned, 'STORE_UNAVAILABLE'); return copy(data.records); },
    close() { if (!closed) { closed = true; closeSync(fd); try { unlinkSync(lock); } catch {} } },
  });
}
