/**
 * The durable record store a rail without its own uses (src/sale/json-store.mjs;
 * the NanoUSD door's quotes, consumed payment references, send journal and
 * wallet blocks since stage S7). It keeps the NEAR ledger's discipline:
 *
 *   - every change is on disk, private (0600), before it returns; reopening
 *     gives back exactly what was written;
 *   - fields, records and tables this release does not know survive a run of it;
 *   - a file it did not write the way it writes them (a symbolic link, a file
 *     with other hard links, one other users can read, a torn or empty one, a
 *     later release's, another owner's, one past the size limit) is refused,
 *     never taken for an empty start;
 *   - a write that fails changes nothing, in memory or on disk; a write whose
 *     durability is uncertain stops every later change until the store is
 *     opened again;
 *   - a store whose file another writer replaced refuses to write over it.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, lstatSync, symlinkSync, linkSync, chmodSync, mkdirSync, unlinkSync, renameSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { openJsonStore, memoryStore, readPrivateText, JSON_STORE_VERSION } from "../src/sale/json-store.mjs";
import { PrivateStateDurabilityError, writePrivateStateSync } from "../src/private-state.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "json-store-")); dirs.push(d); return d; };
const OWNER = { network: "NanUSD", merchant: "usd_merchant" };
const open = (file, more = {}) => openJsonStore({ file, kind: "test-store", owner: OWNER, tables: ["quotes", "refs"], ...more });
const codeOf = (code) => (e) => { assert.equal(e.code, code, e.message); return true; };
const onDisk = (file) => JSON.parse(readFileSync(file, "utf8"));

test("a change is on disk, private, before it returns, and reopening gives back what was written", () => {
  const file = join(fresh(), "store.json");
  const s = open(file);
  assert.equal(s.size("quotes"), 0);
  s.put("quotes", "q1", { status: "pending", amount: "1000" });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(onDisk(file).tables.quotes.q1, { status: "pending", amount: "1000" });
  assert.equal(onDisk(file).v, JSON_STORE_VERSION);
  assert.equal(onDisk(file).kind, "test-store");
  assert.deepEqual(onDisk(file).owner, OWNER);
  s.transact((tx) => {
    tx.update("quotes", "q1", { status: "paid", payment: { ref: "AB" } });
    tx.put("refs", "AB", { quoteId: "q1" });
  });
  s.update("quotes", "q1", { amount: undefined }); // an undefined patch value removes the field
  s.setMeta("seen", 3);
  assert.equal(s.insert("refs", "AB", { quoteId: "other" }), false, "insert never overwrites");
  assert.throws(() => s.put("refs", "AB", { quoteId: "other" }), codeOf("DUPLICATE_ID"));
  assert.throws(() => s.update("quotes", "nope", { status: "x" }), codeOf("NOT_FOUND"));
  const again = open(file);
  assert.deepEqual(again.get("quotes", "q1"), { status: "paid", payment: { ref: "AB" } });
  assert.deepEqual(again.get("refs", "AB"), { quoteId: "q1" });
  assert.equal(again.getMeta("seen"), 3);
  assert.equal(again.remove("refs", ["AB", "missing"]), 1);
  assert.equal(open(file).has("refs", "AB"), false);
  // What a caller holds is a copy: changing it changes nothing stored.
  const held = again.get("quotes", "q1");
  held.status = "tampered";
  assert.equal(again.get("quotes", "q1").status, "paid");
});

test("a transaction is all or nothing, synchronous, and holds only JSON-safe values", () => {
  const file = join(fresh(), "store.json");
  const s = open(file);
  s.put("quotes", "q1", { status: "pending" });
  const before = readFileSync(file, "utf8");
  assert.throws(() => s.transact((tx) => { tx.update("quotes", "q1", { status: "paid" }); throw new Error("stop"); }), /stop/);
  assert.equal(s.get("quotes", "q1").status, "pending");
  assert.throws(() => s.transact(async (tx) => { tx.update("quotes", "q1", { status: "paid" }); }), /synchronous/);
  assert.equal(s.get("quotes", "q1").status, "pending");
  assert.throws(() => s.put("quotes", "q2", { amount: 5n }), /bigint/);
  assert.throws(() => s.put("quotes", "q2", { amount: Number.NaN }), /finite/);
  assert.throws(() => s.put("nope", "q2", {}), /unknown table/);
  assert.equal(readFileSync(file, "utf8"), before, "nothing was written");
  assert.equal(s.has("quotes", "q2"), false);
});

test("fields, records and tables this release does not know survive a run of it; a missing table is started empty", () => {
  const file = join(fresh(), "store.json");
  const later = {
    v: 1, kind: "test-store", owner: { ...OWNER, region: "eu" }, laterTop: { keep: true },
    tables: { quotes: { q1: { status: "pending", laterField: [1, 2] } }, laterTable: { x: { y: 1 } } },
    meta: { laterMeta: "m" },
  };
  writeFileSync(file, JSON.stringify(later), { mode: 0o600 });
  const s = open(file);
  assert.equal(s.size("refs"), 0, "refs was missing: started empty");
  assert.equal(s.get("quotes", "q1").laterField.length, 2);
  s.update("quotes", "q1", { status: "paid" });
  const disk = onDisk(file);
  assert.deepEqual(disk.laterTop, { keep: true });
  assert.deepEqual(disk.tables.laterTable, { x: { y: 1 } });
  assert.deepEqual(disk.tables.quotes.q1, { status: "paid", laterField: [1, 2] });
  assert.equal(disk.meta.laterMeta, "m");
  assert.equal(disk.owner.region, "eu");
});

test("a file this release did not write the way it writes them is refused, never taken for an empty start", () => {
  const dir = fresh();
  const good = join(dir, "good.json");
  open(good).put("quotes", "q1", { status: "paid" });

  const link = join(dir, "link.json");
  symlinkSync(good, link);
  assert.throws(() => open(link), codeOf("STATE_UNSAFE"));

  const hard = join(dir, "hard.json");
  linkSync(good, hard);
  assert.throws(() => open(hard), codeOf("STATE_UNSAFE"));
  assert.throws(() => open(good), codeOf("STATE_UNSAFE"), "the original has another link now, too");
  unlinkSync(hard);

  const shared = join(dir, "shared.json");
  writeFileSync(shared, readFileSync(good, "utf8"), { mode: 0o600 });
  chmodSync(shared, 0o644);
  assert.throws(() => open(shared), codeOf("STATE_UNSAFE"));

  const folder = join(dir, "folder.json");
  mkdirSync(folder);
  assert.throws(() => open(folder), (e) => ["STATE_UNSAFE", "STATE_UNREADABLE"].includes(e.code));

  const bad = (name, text) => { const f = join(dir, name); writeFileSync(f, text, { mode: 0o600 }); return f; };
  const whole = readFileSync(good, "utf8");
  assert.throws(() => open(bad("torn.json", whole.slice(0, Math.floor(whole.length / 2)))), codeOf("STATE_UNREADABLE"));
  assert.throws(() => open(bad("empty.json", "")), codeOf("STATE_UNREADABLE"));
  assert.throws(() => open(bad("list.json", "[]")), codeOf("STATE_UNREADABLE"));
  assert.throws(() => open(bad("tables-list.json", JSON.stringify({ v: 1, kind: "test-store", owner: OWNER, tables: [] }))), codeOf("STATE_UNREADABLE"));
  assert.throws(() => open(bad("table-list.json", JSON.stringify({ v: 1, kind: "test-store", owner: OWNER, tables: { quotes: [] } }))), codeOf("STATE_UNREADABLE"));
  assert.throws(() => open(bad("kind.json", JSON.stringify({ v: 1, kind: "other", owner: OWNER, tables: {} }))), codeOf("STATE_UNREADABLE"));
  assert.throws(() => open(bad("newer.json", JSON.stringify({ v: JSON_STORE_VERSION + 1, kind: "test-store", owner: OWNER, tables: {} }))), codeOf("STATE_NEWER"));
  assert.throws(() => open(bad("owner.json", JSON.stringify({ v: 1, kind: "test-store", owner: { ...OWNER, merchant: "usd_someone_else" }, tables: {} }))), codeOf("STATE_MISMATCH"));
  const big = bad("big.json", JSON.stringify({ v: 1, kind: "test-store", owner: OWNER, tables: { quotes: { q: { pad: "x".repeat(2000) } } } }));
  assert.throws(() => open(big, { maxBytes: 1024 }), codeOf("STATE_UNREADABLE"));
  assert.equal(readPrivateText(join(dir, "absent.json")), null, "a file that is not there is no store yet");
});

test("a write that would pass the size limit, or that cannot be staged safely, changes nothing", () => {
  const dir = fresh();
  const file = join(dir, "store.json");
  const s = open(file, { maxBytes: 4096 });
  s.put("quotes", "q1", { status: "pending" });
  const before = readFileSync(file, "utf8");
  assert.throws(() => s.put("quotes", "q2", { pad: "x".repeat(5000) }), codeOf("STATE_FULL"));
  assert.equal(s.has("quotes", "q2"), false);
  // A symbolic link where the staging file goes: the write is refused and its target untouched.
  const target = join(dir, "elsewhere.txt");
  writeFileSync(target, "untouched", { mode: 0o600 });
  const staging = `${file}.tmp-${process.pid}`;
  symlinkSync(target, staging);
  assert.throws(() => s.update("quotes", "q1", { status: "paid" }));
  assert.equal(readFileSync(target, "utf8"), "untouched");
  assert.equal(s.get("quotes", "q1").status, "pending", "memory is unchanged");
  assert.equal(readFileSync(file, "utf8"), before, "disk is unchanged");
  assert.equal(s.persistenceStatus().ok, false);
  assert.throws(() => lstatSync(staging), (e) => e.code === "ENOENT", "the link is removed, not followed");
  s.update("quotes", "q1", { status: "paid" });
  assert.equal(s.persistenceStatus().ok, true);
  assert.equal(open(file, { maxBytes: 4096 }).get("quotes", "q1").status, "paid");
});

test("a write whose durability is uncertain stops every later change until the store is opened again", () => {
  const file = join(fresh(), "store.json");
  let fail = false;
  const write = (f, text) => {
    writePrivateStateSync(f, text);
    if (fail) throw new PrivateStateDurabilityError(new Error("directory sync failed"));
  };
  const s = open(file, { write });
  s.put("quotes", "q1", { status: "pending" });
  fail = true;
  assert.throws(() => s.update("quotes", "q1", { status: "paid" }), codeOf("STATE_DURABILITY_UNCERTAIN"));
  fail = false;
  // The words can reach a caller (a tool reply): they name no server path; the error keeps it for the log.
  assert.throws(() => s.put("quotes", "q2", { status: "pending" }), (e) => {
    codeOf("STATE_DURABILITY_UNCERTAIN")(e);
    assert.equal(e.message.includes(dirname(file)), false, e.message);
    assert.equal(e.file, file);
    return true;
  });
  assert.throws(() => s.assertDurable(), codeOf("STATE_DURABILITY_UNCERTAIN"));
  assert.equal(s.persistenceStatus().durabilityUncertain, true);
  // The rename happened: opening again reads the change, and the store takes work again.
  const again = open(file, { write });
  assert.equal(again.get("quotes", "q1").status, "paid");
  again.put("quotes", "q2", { status: "pending" });
});

test("a store whose file another writer replaced or removed refuses to write over it", () => {
  const file = join(fresh(), "store.json");
  const a = open(file);
  a.put("quotes", "q1", { status: "pending" });
  const b = open(file);
  b.update("quotes", "q1", { status: "paid" });
  assert.throws(() => a.update("quotes", "q1", { status: "expired" }), codeOf("STATE_CONFLICT"));
  assert.equal(open(file).get("quotes", "q1").status, "paid", "the other writer's change stands");
  // Removed under it, or never there when it opened but there now.
  renameSync(file, `${file}.moved`);
  assert.throws(() => b.put("refs", "r", { quoteId: "q1" }), codeOf("STATE_CONFLICT"));
  // Another writer's file under this process's old inode number (a filesystem reuses freed inode
  // numbers; here the file is rewritten in place): the write id at its head tells them apart.
  const reused = join(fresh(), "store.json");
  const d = open(reused);
  d.put("quotes", "q1", { status: "running" });
  const theirs = JSON.parse(readFileSync(reused, "utf8"));
  assert.match(theirs.w, /^[0-9a-f]{32}$/, "each write carries its id first");
  const ino = statSync(reused).ino;
  writeFileSync(reused, JSON.stringify({ ...theirs, w: "0".repeat(32), tables: { ...theirs.tables, quotes: { q1: { status: "failed" } } } }));
  assert.equal(statSync(reused).ino, ino, "the same inode");
  assert.throws(() => d.update("quotes", "q1", { status: "settled" }), codeOf("STATE_CONFLICT"));
  assert.equal(open(reused).get("quotes", "q1").status, "failed", "the other writer's state stands");
  const fresh2 = join(fresh(), "store.json");
  const c = open(fresh2);
  open(fresh2).put("quotes", "x", { status: "pending" });
  assert.throws(() => c.put("quotes", "y", { status: "pending" }), codeOf("STATE_CONFLICT"));
});

test("a write that fails before its rename leaves no staging file, and one a process left behind is removed when the store is opened", () => {
  const dir = fresh();
  const file = join(dir, "store.json");
  const s = open(file);
  s.put("quotes", "q1", { status: "pending" });
  // A failure after the staging file was written (here its rename, over a directory): nothing stays behind.
  const failing = join(dir, "failing");
  mkdirSync(join(failing, "store.json"), { recursive: true });
  writeFileSync(join(failing, "store.json", "keep"), "x");
  assert.throws(() => writePrivateStateSync(join(failing, "store.json"), "{}"));
  assert.deepEqual(readdirSync(failing), ["store.json"], "no staging file left beside it");
  // A process killed between its write and its rename: its staging file, a partial copy of the
  // store, is removed at the next open. Names that are not this store's staging files stay.
  const stale = `${file}.tmp-424242`;
  writeFileSync(stale, "{ partial", { mode: 0o600 });
  writeFileSync(`${file}.tmp-notapid`, "other", { mode: 0o600 });
  writeFileSync(join(dir, "other.json.tmp-1"), "other", { mode: 0o600 });
  const again = open(file);
  assert.equal(again.get("quotes", "q1").status, "pending");
  assert.deepEqual(readdirSync(dir).sort(), ["failing", "other.json.tmp-1", "store.json", "store.json.tmp-notapid"]);
  // Also when the store is opened for the first time (a first write cut off before its rename).
  const first = join(fresh(), "store.json");
  writeFileSync(`${first}.tmp-7`, "{ partial", { mode: 0o600 });
  open(first).put("quotes", "q1", { status: "pending" });
  assert.deepEqual(readdirSync(dirname(first)), ["store.json"]);
});

test("a hand-edited record that is not a record is refused at open, naming its table and key", () => {
  const file = join(fresh(), "store.json");
  open(file).put("quotes", "q1", { status: "pending" });
  const disk = onDisk(file);
  for (const bad of [null, "x", 3, ["a"]]) {
    rmSync(file);
    writeFileSync(file, JSON.stringify({ ...disk, tables: { ...disk.tables, quotes: { q1: bad } } }), { mode: 0o600 });
    assert.throws(() => open(file), (e) => codeOf("STATE_UNREADABLE")(e) && /quotes record "q1" is not a record/.test(e.message));
  }
});

test("the memory store keeps the same operations and nothing on disk", () => {
  const m = memoryStore({ tables: ["quotes"] });
  m.put("quotes", "q", { status: "pending" });
  m.update("quotes", "q", { status: "paid" });
  assert.equal(m.get("quotes", "q").status, "paid");
  assert.equal(m.file, null);
  assert.deepEqual(m.persistenceStatus(), { ok: true, durable: false });
});
