import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMaintenanceBarrier } from "../src/maintenance.mjs";
import { createNearWatcher, createNearRpc, createNearRpcPool, openNearLedger, NearError } from "../src/near/index.mjs";
import { createFakeChain } from "./fixtures/near-fake-chain.mjs";

async function world() {
  let time = Date.now() - 60_000;
  const chain = createFakeChain({ now: () => time });
  chain.addAccount("merchant.testnet", 10n ** 24n);
  chain.addAccount("payer.testnet", 10n ** 24n);
  const file = join(await mkdtemp(join(tmpdir(), "near-watch-")), "state.json");
  const ledger = openNearLedger({ file, network: "testnet", merchant: "merchant.testnet" });
  const rpc = createNearRpc({ url: "http://chain.fake", fetch: chain.fetch });
  const observed = [];
  let pending = [];
  const opts = { rpc, ledger, merchantId: "merchant.testnet", pendingQuotes: () => pending,
    observeTransfer: async (hash, sender) => { observed.push({ hash, sender }); }, schedule: () => null };
  return { chain, ledger, rpc, observed, opts,
    quote: () => { time += 1000; pending = [{ createdAt: time }]; },
    pay: () => { time += 1000; return chain.transfer("payer.testnet", "merchant.testnet", 123n, { blockTimeMs: time }); },
  };
}

test("native RPC watcher discovers transfers without a caller tx hash and checkpoints across restart", async () => {
  const w = await world();
  const watcher = createNearWatcher(w.opts); await watcher.start();
  w.quote(); const tx = w.pay(); await watcher.tick();
  assert.deepEqual(w.observed, [{ hash: tx, sender: "payer.testnet" }]);
  assert.equal(watcher.status().listening, true);
  watcher.stop();
  const restarted = createNearWatcher(w.opts); await restarted.start();
  assert.equal(w.observed.length, 1, "a persisted cursor does not redeliver a block");
  const next = w.pay(); await restarted.tick();
  assert.equal(w.observed.at(-1).hash, next); restarted.stop();
});

test("a failed receipt lookup or gate confirmation retries the same block, without losing a payment", async () => {
  const w = await world(); let reject = true;
  const watcher = createNearWatcher({ ...w.opts, observeTransfer: async (hash, sender) => {
    if (reject) throw new NearError("RPC_UNAVAILABLE", "temporary failure");
    w.observed.push({ hash, sender });
  } });
  await watcher.start(); const before = w.ledger.getMeta("paymentWatch");
  w.quote(); const tx = w.pay(); await watcher.tick();
  assert.deepEqual(w.ledger.getMeta("paymentWatch"), before);
  assert.equal(watcher.status().listening, false);
  reject = false; await watcher.tick();
  assert.equal(watcher.status().listening, true);
  assert.ok(w.ledger.getMeta("paymentWatch").coveredThroughMs > before.coveredThroughMs);
  assert.equal(w.observed[0].hash, tx); watcher.stop();
});

test("only one transaction at the newest height gets an extra finality check", async t => {
  for (const scenario of ["same block", "older block", "during recovery"]) {
    const w = await world(), attempts = [];
    const watcher = createNearWatcher({ ...w.opts, pollMs: 1, maxBlocksPerTick: 2,
      observeTransfer: async hash => {
        attempts.push(hash);
        if (attempts.length !== 2) throw new NearError("TX_NOT_FINAL", "outcome pending");
      },
    });
    t.after(() => watcher.stop());
    await watcher.start();
    const before = w.ledger.getMeta("paymentWatch");
    w.quote();
    const first = w.pay(), second = w.pay();
    if (scenario === "same block") {
      w.chain.txs.get(first).transaction_outcome.block_hash = w.chain.txs.get(second).transaction_outcome.block_hash;
    }
    const newest = scenario === "during recovery" ? w.pay() : second;
    await watcher.tick();
    assert.equal(watcher.status().error, "TX_NOT_FINAL");
    if (scenario === "same block") {
      assert.deepEqual(attempts, [first, first, second]);
      assert.equal(watcher.status().height, before.height + 1);
    } else if (scenario === "older block") {
      assert.deepEqual(attempts, [first]);
      assert.deepEqual(w.ledger.getMeta("paymentWatch"), before);
    } else {
      assert.deepEqual(attempts, [newest, newest, second]);
      assert.equal(watcher.status().backfilling, true);
      assert.equal(w.ledger.getMeta("paymentWatch").backfill.nextHash, w.chain.txs.get(second).transaction_outcome.block_hash);
    }
    assert.equal(w.ledger.getMeta("paymentWatch").coveredThroughMs, before.coveredThroughMs);
  }
});

test("receipt discovery fails over before the watcher checkpoints the block", async t => {
  for (const scenario of ["wrong-block", "missing-receipt", "bad-lookup", "unavailable-lookup", "timeout"]) {
    const w = await world();
    const method = ["wrong-block", "missing-receipt"].includes(scenario) ? "EXPERIMENTAL_changes" : "EXPERIMENTAL_receipt_to_tx";
    const attempted = [];
    let fallbackUnavailable = scenario === "unavailable-lookup";
    const fetch = async (url, init) => {
      const endpoint = new URL(url).hostname, request = JSON.parse(init.body);
      if (request.method !== method) return w.chain.fetch(url, init);
      attempted.push(endpoint);
      if (endpoint === "fallback.test" && !fallbackUnavailable) return w.chain.fetch(url, init);
      if (scenario === "timeout") throw new DOMException("RPC timed out", "TimeoutError");
      const result = scenario === "wrong-block" ? { block_hash: "different-block", changes: [] }
        : scenario === "missing-receipt" ? { block_hash: request.params.block_id, changes: [
          { cause: { type: "receipt_processing" }, change: { account_id: "merchant.testnet" } },
        ] } : { transaction_hash: "not-a-transaction-hash", sender_account_id: "payer.testnet" };
      const answer = scenario === "unavailable-lookup"
        ? { error: { code: -32000, cause: { name: "UNKNOWN_RECEIPT" } } } : { result };
      return Response.json({ jsonrpc: "2.0", id: request.id, ...answer });
    };
    const rpc = createNearRpcPool({ urls: ["https://primary.test", "https://fallback.test"],
      chainId: "testnet", maxHeadAgeMs: 90_000, fetch });
    const watcher = createNearWatcher({ ...w.opts, rpc });
    t.after(() => watcher.stop());
    await watcher.start();
    const previous = w.ledger.getMeta("paymentWatch");
    w.quote(); const tx = w.pay(); await watcher.tick();
    assert.deepEqual(attempted, ["primary.test", "fallback.test"], scenario);
    if (fallbackUnavailable) {
      assert.equal(watcher.status().listening, false);
      assert.deepEqual(w.ledger.getMeta("paymentWatch"), previous);
      assert.deepEqual(w.observed, []);
      fallbackUnavailable = false; await watcher.tick();
    }
    assert.equal(watcher.status().listening, true, scenario);
    assert.ok(w.ledger.getMeta("paymentWatch").height > previous.height, scenario);
    assert.deepEqual(w.observed, [{ hash: tx, sender: "payer.testnet" }], scenario);
    await watcher.tick();
    assert.equal(w.observed.length, 1);
    await watcher.stop();
  }
});

test("a first startup with old quotes backfills final receipts instead of missing a transfer", async () => {
  const w = await world(); w.quote(); const tx = w.pay();
  const watcher = createNearWatcher(w.opts); await watcher.start();
  assert.deepEqual(w.observed, [{ hash: tx, sender: "payer.testnet" }]);
  assert.equal(watcher.status().backfilling, false); watcher.stop();
});

test("unquoted top-ups are not interpreted as jobs", async () => {
  const w = await world(); const watcher = createNearWatcher(w.opts); await watcher.start();
  w.pay(); await watcher.tick();
  assert.equal(w.observed.length, 0); watcher.stop();
});

test("malformed durable cursor fails closed", async () => {
  const w = await world(); w.ledger.setMeta("paymentWatch", { height: "not a height" });
  assert.throws(() => createNearWatcher(w.opts), (e) => e.code === "STATE_UNREADABLE");
});

test("a long outage keeps new payments live while old payments backfill within one shared budget", async () => {
  const w = await world();
  let inspected = 0;
  const rpc = { ...w.rpc, call: async (method, ...args) => {
    if (method === "EXPERIMENTAL_changes") inspected++;
    return w.rpc.call(method, ...args);
  } };
  const opts = { ...w.opts, rpc, maxBlocksPerTick: 3 };
  const watcher = createNearWatcher(opts); await watcher.start(); w.quote();
  const old = Array.from({ length: 12 }, () => w.pay());
  await watcher.tick();
  assert.equal(w.observed[0].hash, old.at(-1), "the newest finalized payment is checked first");
  assert.equal(watcher.status().backfilling, true);
  assert.ok(inspected <= 3, "live and recovery scans share the request budget");
  const fresh = w.pay(); inspected = 0; await watcher.tick();
  assert.ok(w.observed.some(o => o.hash === fresh), "a new payment does not wait behind the outage backlog");
  assert.ok(inspected <= 3);
  watcher.stop();
  const restarted = createNearWatcher(opts); await restarted.start();
  for (let i = 0; i < 20 && restarted.status().backfilling; i++) await restarted.tick();
  assert.equal(restarted.status().backfilling, false);
  for (const hash of [...old, fresh]) assert.ok(w.observed.some(o => o.hash === hash), "no payment is lost during recovery or restart");
  restarted.stop();
});

test("a restart scans the entire missing interval once and stops at the prior verified block", async t => {
  const w = await world(), options = { ...w.opts, maxBlocksPerTick: 3 };
  let watcher = createNearWatcher(options);
  t.after(() => watcher.stop());
  await watcher.start();
  w.quote();
  for (let i = 0; i < 16; i++) {
    w.pay();
    await watcher.tick();
  }
  const before = w.ledger.getMeta("paymentWatch");
  w.observed.length = 0;
  const gap = Array.from({ length: 8 }, () => w.pay());
  await watcher.tick();
  assert.equal(w.ledger.getMeta("paymentWatch").coveredThroughMs, before.coveredThroughMs);
  await watcher.stop();
  watcher = createNearWatcher(options);
  await watcher.start();
  await watcher.tick();
  assert.equal(watcher.status().backfilling, false);
  assert.deepEqual(w.observed.map(row => row.hash), gap.reverse());
  assert.ok(w.ledger.getMeta("paymentWatch").coveredThroughMs > before.coveredThroughMs);
});

test("a moving head cannot bury a completed interval or claim coverage beyond it", async t => {
  const w = await world(), options = { ...w.opts, maxBlocksPerTick: 3 };
  let watcher = createNearWatcher(options);
  t.after(() => watcher.stop());
  await watcher.start();
  w.quote();
  const initial = w.pay();
  await watcher.tick();
  const before = w.ledger.getMeta("paymentWatch");
  const interval = Array.from({ length: 5 }, () => w.pay());
  const target = await w.rpc.block({ finality: "final" });
  const targetAt = Number(BigInt(target.header.timestamp_nanosec) / 1_000_000n);
  await watcher.tick();
  const following = [];
  for (let i = 0; i < 3; i++) {
    assert.equal(w.ledger.getMeta("paymentWatch").coveredThroughMs, before.coveredThroughMs);
    following.push(...Array.from({ length: 5 }, () => w.pay()));
    if (i === 1) {
      await watcher.stop();
      watcher = createNearWatcher(options);
      await watcher.start();
    } else await watcher.tick();
    assert.ok(w.observed.some(row => row.hash === following.at(-1)), "the live tip is checked every time");
  }
  assert.equal(w.ledger.getMeta("paymentWatch").coveredThroughMs, targetAt);
  assert.equal(watcher.status().backfilling, false);
  assert.ok(interval.every(tx => w.observed.some(row => row.hash === tx)));
  for (let n = 0; n < 15 && (watcher.status().backfilling || w.ledger.getMeta("paymentWatch").coveredThroughMs === targetAt); n++) {
    await watcher.tick();
  }
  assert.equal(watcher.status().backfilling, false);
  assert.ok(w.ledger.getMeta("paymentWatch").coveredThroughMs > targetAt);
  assert.deepEqual(new Set(w.observed.map(row => row.hash)), new Set([initial, ...interval, ...following]));
  for (const tx of [initial, ...interval]) assert.equal(w.observed.filter(row => row.hash === tx).length, 1);
});

test("recovery checks both ends of its saved interval before advancing coverage", async t => {
  for (const scenario of ["join", "target hash", "target time", "reversed heights", "missing target"]) {
    const w = await world(), opts = { ...w.opts, maxBlocksPerTick: 3 };
    let watcher = createNearWatcher(opts);
    t.after(() => watcher.stop());
    await watcher.start();
    w.quote(); w.pay();
    await watcher.tick();
    const prior = w.ledger.getMeta("paymentWatch");
    for (let i = 0; i < 4; i++) w.pay();
    await watcher.tick();
    for (let i = 0; i < 8; i++) w.pay();
    await watcher.tick();
    await watcher.stop();
    const saved = w.ledger.getMeta("paymentWatch");
    assert.equal(saved.backfill.nextHash, prior.hash);
    const bounds = saved.backfill.interval;
    if (scenario === "missing target" || scenario === "reversed heights") {
      if (scenario === "missing target") delete bounds.toHash;
      else bounds.toHeight = bounds.fromHeight;
      w.ledger.setMeta("paymentWatch", saved);
      assert.throws(() => createNearWatcher(opts), { code: "STATE_UNREADABLE" });
      continue;
    }
    const rpc = { ...w.rpc, block: async ref => {
      const block = await w.rpc.block(ref);
      if (scenario === "join" && ref.blockId === prior.hash) block.header.height--;
      if (ref.blockId === bounds.toHeight) {
        if (scenario === "target hash") block.header.hash = prior.hash;
        if (scenario === "target time") block.header.timestamp_nanosec = String(BigInt(bounds.toMs + 1) * 1_000_000n);
      }
      return block;
    } };
    watcher = createNearWatcher({ ...opts, rpc });
    await watcher.start();
    assert.equal(watcher.status().error, "RPC_BAD_RESPONSE", scenario);
    const after = w.ledger.getMeta("paymentWatch");
    assert.deepEqual(after.backfill, saved.backfill, scenario);
    assert.equal(after.coveredThroughMs, prior.coveredThroughMs, scenario);
    await watcher.stop();
    watcher = createNearWatcher(opts);
    await watcher.start();
    assert.equal(watcher.status().listening, true);
    assert.equal(w.ledger.getMeta("paymentWatch").coveredThroughMs, bounds.toMs);
  }
});

test("a pre-upgrade gap checks every receipt down to the original cutoff under sustained load", async t => {
  const w = await world(), opts = { ...w.opts, maxBlocksPerTick: 12 };
  let watcher = createNearWatcher(opts);
  t.after(() => watcher.stop());
  await watcher.start();
  w.quote();
  const earlier = Array.from({ length: 6 }, () => w.pay());
  await watcher.tick();
  const gap = Array.from({ length: 18 }, () => w.pay());
  await watcher.tick();
  await watcher.stop();
  const saved = w.ledger.getMeta("paymentWatch");
  delete saved.backfill.interval;
  w.ledger.setMeta("paymentWatch", saved);
  w.observed.length = 0;
  watcher = createNearWatcher(opts);
  for (let tick = 0; tick < 3; tick++) {
    const newest = Array.from({ length: 13 }, () => w.pay()).at(-1);
    const before = w.observed.length;
    if (!tick) await watcher.start();
    else await watcher.tick();
    assert.equal(w.observed[before].hash, newest);
    assert.ok(w.observed.length - before <= 12);
    assert.equal(w.ledger.getMeta("paymentWatch").coveredThroughMs, saved.coveredThroughMs);
  }
  assert.equal(watcher.status().backfilling, false);
  for (const hash of [...earlier, ...gap.slice(0, 6)]) assert.ok(w.observed.some(row => row.hash === hash));
});

test("repeated finalized head jumps leave room for older NEAR payments across a restart", async t => {
  const w = await world(), budget = 3;
  let inspected = 0;
  const rpc = { ...w.rpc, call: async (method, ...args) => {
    if (method === "EXPERIMENTAL_changes") inspected++;
    return w.rpc.call(method, ...args);
  } };
  const opts = { ...w.opts, rpc, maxBlocksPerTick: budget };
  let watcher = createNearWatcher(opts);
  t.after(() => watcher.stop());
  await watcher.start();
  w.quote();
  const payments = Array.from({ length: 14 }, () => w.pay());
  await watcher.tick();
  const originalCoverage = w.ledger.getMeta("paymentWatch").coveredThroughMs;
  for (const added of [budget + 2, budget, budget + 2]) {
    const before = w.ledger.getMeta("paymentWatch").backfill;
    const newPayments = Array.from({ length: added }, () => w.pay());
    payments.push(...newPayments);
    inspected = 0;
    await watcher.tick();
    const after = w.ledger.getMeta("paymentWatch");
    assert.ok(after.backfill.maxHeight < before.maxHeight, "live scans cannot reset or starve older work");
    assert.equal(after.coveredThroughMs, originalCoverage, "partial scans cannot prove complete coverage");
    assert.ok(w.observed.some(o => o.hash === newPayments.at(-1)), "a payment at the new tip is discovered");
    assert.ok(inspected <= budget);
  }
  const checkpoint = w.ledger.getMeta("paymentWatch").backfill.maxHeight;
  await watcher.stop();
  watcher = createNearWatcher(opts);
  await watcher.start();
  assert.ok(w.ledger.getMeta("paymentWatch").backfill.maxHeight < checkpoint);

  const head = await w.rpc.block({ finality: "final" });
  const complete = () => watcher.status().height === head.header.height && !watcher.status().backfilling;
  for (let i = 0; i < payments.length * 2 && !complete(); i++) {
    inspected = 0;
    await watcher.tick();
    assert.ok(inspected <= budget);
  }
  assert.equal(complete(), true);
  assert.deepEqual(new Set(w.observed.map(o => o.hash)), new Set(payments));
  assert.ok(w.ledger.getMeta("paymentWatch").coveredThroughMs > originalCoverage);
});

test("first-boot backfill can finish before the forward scan and still reopen safely", async t => {
  const w = await world(), opts = { ...w.opts, maxBlocksPerTick: 1 };
  const boundary = await w.rpc.block({ finality: "final" });
  const boundaryAt = Number(BigInt(boundary.header.timestamp_nanosec) / 1_000_000n);
  w.quote();
  const older = [w.pay(), w.pay(), w.pay()];
  let watcher = createNearWatcher(opts);
  t.after(() => watcher.stop());
  await watcher.start();
  assert.equal(w.ledger.getMeta("paymentWatch").coveredThroughMs, null);
  const newer = [w.pay(), w.pay(), w.pay()];
  const head = await w.rpc.block({ finality: "final" });

  for (let i = 0; i < older.length && watcher.status().backfilling; i++) await watcher.tick();
  assert.equal(watcher.status().backfilling, false);
  assert.ok(watcher.status().height < head.header.height);
  assert.deepEqual(new Set(w.observed.map(p => p.hash)), new Set(older));
  assert.equal(w.ledger.getMeta("paymentWatch").coveredThroughMs, boundaryAt);

  await watcher.stop();
  watcher = createNearWatcher(opts);
  await watcher.start();
  for (let i = 0; i < older.length + newer.length && watcher.status().backfilling; i++) await watcher.tick();
  assert.equal(watcher.status().height, head.header.height);
  assert.equal(watcher.status().backfilling, false);
  assert.deepEqual(new Set(w.observed.map(p => p.hash)), new Set([...older, ...newer]));
});

test("an invalid backfill predecessor cannot advance coverage, including after restart", async t => {
  for (const scenario of ["repeated-block", "self-parent", "missing-parent", "legacy-cursor"]) {
    const w = await world(), options = { ...w.opts, maxBlocksPerTick: 1 };
    const first = createNearWatcher(options);
    t.after(() => first.stop());
    await first.start(); w.quote();
    const payments = Array.from({ length: 4 }, () => w.pay());
    await first.tick(); await first.stop();
    const previous = w.ledger.getMeta("paymentWatch");
    assert.equal(previous.backfill.maxHeight, previous.height - 1);
    if (scenario === "legacy-cursor") {
      delete previous.backfill.interval;
      delete previous.backfill.maxHeight;
    }
    w.ledger.setMeta("paymentWatch", previous);
    let broken = scenario !== "legacy-cursor";
    const restarted = createNearWatcher({ ...options, rpc: { ...w.rpc, block: async ref => {
      const block = await w.rpc.block(ref);
      if (broken && ref.blockId === previous.backfill.nextHash) {
        if (scenario === "repeated-block") block.header.height = previous.height;
        else if (scenario === "self-parent") block.header.prev_hash = block.header.hash;
        else delete block.header.prev_hash;
      }
      return block;
    } } });
    t.after(() => restarted.stop());
    const handled = w.observed.length;
    await restarted.start();
    if (scenario !== "legacy-cursor") {
      assert.equal(restarted.status().error, "RPC_BAD_RESPONSE", scenario);
      assert.equal(restarted.status().listening, false, scenario);
      assert.deepEqual(w.ledger.getMeta("paymentWatch"), previous, scenario);
      assert.equal(w.observed.length, handled, scenario);
      broken = false;
    }
    for (let i = 0; i < 8 && restarted.status().backfilling; i++) await restarted.tick();
    assert.equal(restarted.status().listening, true, scenario);
    assert.equal(restarted.status().backfilling, false, scenario);
    assert.deepEqual(w.observed.map(payment => payment.hash), payments.reverse(), scenario);
  }
});

test("accepting the last pending quote at the live tip leaves a readable recovery cursor", async () => {
  const w = await world(); let accepted = false;
  const watcher = createNearWatcher({ ...w.opts, maxBlocksPerTick: 1,
    pendingQuotes: () => accepted ? [] : w.opts.pendingQuotes(),
    observeTransfer: async () => { accepted = true; } });
  await watcher.start(); w.quote(); w.pay(); w.pay(); await watcher.tick();
  assert.equal(accepted, true);
  assert.ok(Number.isFinite(w.ledger.getMeta("paymentWatch").backfill.cutoffMs));
  watcher.stop();
  const restarted = createNearWatcher(w.opts); await restarted.start(); restarted.stop();
});

test("a frozen head stops listening without advancing or refreshing the durable cursor", async () => {
  const w = await world(); let at = Date.now();
  const watcher = createNearWatcher({ ...w.opts, now: () => at });
  await watcher.start();
  const before = w.ledger.getMeta("paymentWatch"), scan = watcher.status().lastScanAt;
  at += 90_001;
  assert.equal(watcher.status().listening, false, "even a stalled loop's cached status expires");
  await watcher.tick();
  assert.equal(watcher.status().error, "RPC_STALE");
  assert.equal(watcher.status().lastScanAt, scan);
  assert.deepEqual(w.ledger.getMeta("paymentWatch"), before);
  at = Date.now(); w.pay(); await watcher.tick();
  assert.equal(watcher.status().listening, true, "fresh-head recovery resumes the existing cursor");
  watcher.stop();
});

test("a briefly unreachable RPC keeps quotes open for a minute and loses no payment", async () => {
  for (const code of ["RPC_HTTP", "RPC_TIMEOUT", "RPC_ERROR", "RPC_SYNCING"]) {
    // The clock starts at the chain's newest block, so only the scan can expire.
    const w = await world(); let at = Date.now() - 60_000, down = false;
    const watcher = createNearWatcher({ ...w.opts, now: () => at,
      rpc: { ...w.rpc, block: ref => down ? Promise.reject(new NearError(code, "unreachable")) : w.rpc.block(ref) } });
    await watcher.start();
    const before = w.ledger.getMeta("paymentWatch"), scan = watcher.status().lastScanAt;
    w.quote(); const tx = w.pay(); down = true;
    await watcher.tick();
    assert.equal(watcher.status().listening, true, code);
    assert.equal(watcher.status().error, code, "the failure stays visible");
    at = Date.parse(scan) + 60_000; await watcher.tick();
    assert.equal(watcher.status().listening, true, code);
    at += 1;
    assert.equal(watcher.status().listening, false, "failed scans never extend the minute");
    assert.equal(watcher.status().lastScanAt, scan);
    assert.deepEqual(w.ledger.getMeta("paymentWatch"), before);
    down = false; await watcher.tick();
    assert.equal(watcher.status().listening, true);
    assert.deepEqual(w.observed, [{ hash: tx, sender: "payer.testnet" }]);
    await watcher.stop();
  }
});

test("a wrong or stale chain answer, or no scan yet, closes quotes at once", async () => {
  for (const code of ["RPC_BAD_RESPONSE", "RPC_STALE", "RPC_WRONG_NETWORK", "TX_NOT_FINAL", "WATCH_FAILED"]) {
    const w = await world(); let down = false;
    const watcher = createNearWatcher({ ...w.opts,
      rpc: { ...w.rpc, block: ref => down ? Promise.reject(new NearError(code, "refused")) : w.rpc.block(ref) } });
    await watcher.start(); assert.equal(watcher.status().listening, true);
    down = true; await watcher.tick();
    assert.equal(watcher.status().listening, false, code);
    await watcher.stop();
  }
  const w = await world();
  const watcher = createNearWatcher({ ...w.opts, rpc: { block: async () => { throw new NearError("RPC_HTTP", "down"); } } });
  await watcher.start();
  assert.equal(watcher.status().listening, false, "a start without one complete scan never opens quotes");
  await watcher.stop();
});

test("an unreachable RPC is retried every ten seconds while quotes are open, then backs off", async () => {
  const w = await world(), delays = []; let at = Date.now(), down = false, next;
  const watcher = createNearWatcher({ ...w.opts, now: () => at, schedule: (fn, ms) => { delays.push(ms); next = fn; return null; },
    rpc: { ...w.rpc, block: ref => down ? Promise.reject(new NearError("RPC_HTTP", "unreachable")) : w.rpc.block(ref) } });
  await watcher.start(); down = true;
  for (let i = 0; i < 9; i++) { at += delays.at(-1); await next(); }
  assert.deepEqual(delays, [2_000, 4_000, 8_000, 10_000, 10_000, 10_000, 10_000, 10_000, 60_000, 60_000]);
  await watcher.stop();
});

test("a malformed or future finalized head is rejected before writing initial state", async () => {
  const w = await world(), at = Date.now();
  for (const timestamp of [undefined, "not-a-number", String(BigInt(at + 30_001) * 1_000_000n)]) {
    const block = await w.rpc.block({ finality: "final" });
    block.header.timestamp_nanosec = timestamp;
    const watcher = createNearWatcher({ ...w.opts, now: () => at, rpc: { block: async () => block } });
    await watcher.start();
    assert.equal(watcher.status().listening, false);
    assert.equal(w.ledger.getMeta("paymentWatch"), undefined);
    watcher.stop();
  }
});

test("stop waits for the watcher to durably finish an in-flight payment observation", async () => {
  const w = await world(); let entered, release, completed = false;
  const reached = new Promise(r => { entered = r; }), hold = new Promise(r => { release = r; });
  const watcher = createNearWatcher({ ...w.opts, observeTransfer: async (hash, sender) => {
    entered(); await hold; w.observed.push({ hash, sender });
  } });
  await watcher.start(); w.quote(); const tx = w.pay();
  const scan = watcher.tick(); await reached;
  const stopped = watcher.stop().then(() => { completed = true; });
  await Promise.resolve(); assert.equal(completed, false);
  assert.equal(w.observed.length, 0);
  release(); await Promise.all([scan, stopped]);
  assert.equal(completed, true); assert.equal(w.observed[0].hash, tx);
  const cursor = w.ledger.getMeta("paymentWatch");
  w.pay(); await watcher.tick();
  assert.deepEqual(w.ledger.getMeta("paymentWatch"), cursor, "explicit ticks cannot restart a stopped watcher");
  assert.equal(watcher.status().listening, false);
});

test("maintenance pauses new NEAR scans without losing finalized payments or hiding an active scan", async t => {
  const w = await world(), dir = await mkdtemp(join(tmpdir(), "watch-maintenance-")), file = join(dir, "flag.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const maintenance = createMaintenanceBarrier({ file, ownerUid: process.getuid() });
  let entered, release;
  const reached = new Promise(r => { entered = r; }), hold = new Promise(r => { release = r; });
  const watcher = createNearWatcher({ ...w.opts, maintenance, observeTransfer: async (hash, sender) => {
    entered(); await hold; w.observed.push({ hash, sender });
  } });
  await watcher.start(); w.quote(); const first = w.pay();
  const scan = watcher.tick(); await reached;
  await writeFile(file, JSON.stringify({ v: 1, token: "a".repeat(32), operation: "backup", revision: null }), { mode: 0o600 });
  assert.equal(maintenance.snapshot().counts.background, 1);
  assert.equal(watcher.status().listening, false);
  release(); await scan;
  assert.equal(w.observed[0].hash, first);
  assert.equal(maintenance.snapshot().activeOperations, 0);
  const before = w.ledger.getMeta("paymentWatch"), scanAt = watcher.status().lastScanAt;
  const second = w.pay(); await watcher.tick();
  assert.deepEqual(w.ledger.getMeta("paymentWatch"), before);
  assert.equal(watcher.status().lastScanAt, scanAt);
  assert.equal(watcher.status().error, "SERVICE_DRAINING");
  await rm(file); await watcher.tick();
  assert.ok(w.observed.some(o => o.hash === second));
  assert.equal(watcher.status().listening, true);
  assert.equal(maintenance.snapshot().activeOperations, 0);
  await watcher.stop();
});
