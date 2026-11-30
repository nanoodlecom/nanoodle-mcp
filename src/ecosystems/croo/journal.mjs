import { openSync, closeSync, writeFileSync, fsyncSync, renameSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { check, copy } from "../acp/journal.mjs";

/** CROO order journal, not a payment balance or replacement settlement ledger.
 * It records the order state machine and the receipts this layer assembles
 * from CAP escrow evidence; CAP itself moves the money. Exclusive lifetime
 * lock: a crash leaves it in place and requires operator review. Each
 * transition is fsynced BEFORE its external effect. A failed write poisons
 * the handle so no later effect can run against an uncommitted in-memory
 * transition. Mirrors src/ecosystems/acp/journal.mjs; keys are CAP order ids.
 */
export function openCrooJournal(path) {
  const lock = `${path}.lock`;
  const fd = openSync(lock, "wx", 0o600);
  let closed = false, poisoned = false;
  let data;
  try {
    try { data = JSON.parse(readFileSync(path, "utf8")); }
    catch (e) { if (e.code === "ENOENT") data = { version: 1, orders: {} }; else throw e; }
    check(data.version === 1 && data.orders && Object.getPrototypeOf(data.orders) === Object.prototype, "JOURNAL_INVALID");
  } catch (e) { closeSync(fd); unlinkSync(lock); throw new Error("JOURNAL_INVALID"); }
  function persist(next) {
    check(!closed && !poisoned, "JOURNAL_UNAVAILABLE");
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      const out = openSync(temp, "wx", 0o600);
      try { writeFileSync(out, JSON.stringify(next)); fsyncSync(out); } finally { closeSync(out); }
      renameSync(temp, path);
      const dir = openSync(dirname(path), "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
      data = next;
    } catch { poisoned = true; throw new Error("JOURNAL_UNAVAILABLE"); }
  }
  return Object.freeze({
    get(key) { check(!closed && !poisoned, "JOURNAL_UNAVAILABLE"); return data.orders[key] ? copy(data.orders[key]) : null; },
    put(key, record) {
      check(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key), "JOURNAL_KEY_INVALID");
      const next = copy(data); next.orders[key] = copy(record); persist(next);
      return copy(record);
    },
    close() { if (!closed) { closed = true; closeSync(fd); unlinkSync(lock); } },
  });
}
