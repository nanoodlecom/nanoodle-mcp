/**
 * Golden transcripts of the NEAR and USDC sale: the merge gate for moving the
 * sale's money steps out of src/near-gate.mjs into src/sale/ (WorkflowSale,
 * stage S1 of the custom-sale design). That move changes no behaviour, so every
 * scripted sequence here must give, byte for byte, the transcript recorded
 * from the code before it: each ledger write in order (the method that made it,
 * a SHA-256 of the whole file and every record it changed), every money event
 * and log line in the order they happened, each tool result, the transfers on
 * the chain, balances, model runs, and the final ledger file.
 *
 * Everything is pinned so two runs give the same bytes: the clock (Date.now and
 * every injected `now` read one value the script moves), the ids and hashes
 * (node:crypto's random sources are replaced by a seeded stream, reset per
 * scenario), the quote dust, the rates, the merchant's signing key and the
 * chain (tests/fixtures/near-fake-chain.mjs). The only rewrite is the temporary
 * directory, shown as <OUT>. Offline: no network, no real keys, no funds.
 *
 * Scenarios share module state (the engine's artifact counter, the catalog
 * cache), so run the whole file; a name filter changes the artifact names.
 * To record the fixtures again from a tree whose behaviour is the reference:
 *   NANOODLE_GOLDEN_WRITE=1 node --test tests/near-sale-golden.test.mjs
 *
 * Transcripts are compared as strings: by length, then by the first line that
 * differs, never by deep equality of large values.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveAddress, derivePublicKey, deriveSecretKey } from "nanocurrency";
import { fetchCatalogs, loadTools } from "../src/tools.mjs";
import { hashArgs } from "../src/gate.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createAuthorPayouts } from "../src/author-payouts.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { createNearFunding } from "../src/near/funding.mjs";
import { createNearRpc, openNearLedger, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { base58Encode } from "../src/near/base58.mjs";
import { USDC_CONTRACTS } from "../src/near/ft.mjs";
import { createFakeChain, WORKED_CATALOGS, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const FIXTURES = new URL("./fixtures/near-sale-golden/", import.meta.url);
const WRITE = process.env.NANOODLE_GOLDEN_WRITE === "1";

const MERCHANT = "merchant.testnet";
const PAYER = "payer.testnet";
const STRANGER = "stranger.testnet";
const TOKEN = USDC_CONTRACTS.testnet;
const INPUTS = { Idea: "a lighthouse at dawn" };
const ARGS = { graph: WORKED_GRAPH, inputs: INPUTS };
const TEXT_GRAPH = { ...WORKED_GRAPH, nodes: WORKED_GRAPH.nodes.slice(0, 2), links: WORKED_GRAPH.links.slice(0, 1) };
const AUTHOR = deriveAddress(derivePublicKey(deriveSecretKey("0".repeat(64), 1)), { useNanoPrefix: true });
const STEP_YOCTO = 10n ** 18n;
const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
// The fields the release before the audit fixes never wrote on a quote.
const PRE_FIX_ABSENT = ["boundGraphHash", "catalogDefaults", "depositBaseYocto", "runBy", "matchedByAmount", "contestedBy", "notStarted"];

/* ---------------- pinned clock and random sources ---------------- */

const sha256 = (data) => crypto.createHash("sha256").update(data).digest();
const realSources = { randomBytes: crypto.randomBytes, randomInt: crypto.randomInt, randomUUID: crypto.randomUUID };
const realDateNow = Date.now;
let T = T0, seedLabel = "", seedCounter = 0;
const now = () => T;

function seededBytes(n) {
  const out = Buffer.alloc(n);
  for (let off = 0; off < n; off += 32) sha256(`${seedLabel}:${seedCounter++}`).copy(out, off, 0, Math.min(32, n - off));
  return out;
}
function seededRandomBytes(n, cb) {
  const b = seededBytes(n);
  if (typeof cb === "function") { process.nextTick(cb, null, b); return undefined; }
  return b;
}
function seededRandomInt(min, max, cb) {
  if (max === undefined || typeof max === "function") { cb = max; max = min; min = 0; }
  const v = min + Number(BigInt("0x" + seededBytes(8).toString("hex")) % BigInt(max - min));
  if (typeof cb === "function") { process.nextTick(cb, null, v); return undefined; }
  return v;
}
function seededRandomUUID() {
  const h = seededBytes(16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// A fixed throwaway ed25519 key for the merchant, so refund signatures and hashes repeat.
const KEY = (() => {
  const seed = sha256("nanoodle near-sale-golden throwaway merchant key");
  const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const pub = crypto.createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32);
  return { secretKey: "ed25519:" + base58Encode(Buffer.concat([seed, pub])), publicKey: "ed25519:" + base58Encode(pub) };
})();

// Each world's NanoGPT stand-in answers on its own host; the registry's Workflows read the global fetch.
const hosts = new Map();
let realFetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const m = hosts.get(new URL(String(url)).host);
    if (!m) throw new Error(`golden: no stand-in for ${url}`);
    return m.fetch(url, init);
  };
  Object.assign(crypto, { randomBytes: seededRandomBytes, randomInt: seededRandomInt, randomUUID: seededRandomUUID });
  syncBuiltinESMExports();
  Date.now = now;
});
after(() => {
  globalThis.fetch = realFetch;
  Object.assign(crypto, realSources);
  syncBuiltinESMExports();
  Date.now = realDateNow;
});

/* ---------------- the recorder ---------------- */

const json = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const text = (r) => (r?.content || []).map((c) => c.text || "").join("\n");

function recorder(name) {
  const lines = [`# ${name}`];
  const outDirs = [];
  const files = new Map(); // ledger file -> last text seen
  const chains = []; // { chain, seen, accounts, mock, runs }
  const results = new Map(); // result JSON -> the step that first gave it
  let steps = 0, worlds = 0;
  const norm = (s) => outDirs.reduce((t, d) => t.split(d).join("<OUT>"), s);
  const emit = (line) => {
    lines.push(norm(line));
    if (process.env.NANOODLE_GOLDEN_DEBUG) process.stderr.write(norm(line).slice(0, 300) + "\n");
  };

  function sawWrite(file, method) {
    let next;
    try { next = readFileSync(file, "utf8"); } catch { return; }
    const prev = files.get(file);
    if (prev === next) return;
    files.set(file, next);
    // The digest pins the whole file, key order included; the lines below say what changed.
    emit(`write ${method} sha256=${sha256(next).toString("hex")}`);
    const a = prev ? JSON.parse(prev) : {}, b = JSON.parse(next);
    const isMap = (v) => v && typeof v === "object" && !Array.isArray(v);
    for (const top of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const x = a[top], y = b[top];
      if (!isMap(y) || (x !== undefined && !isMap(x))) {
        if (json(x) !== json(y)) emit(`  ${top} = ${json(y)}`);
        continue;
      }
      for (const k of new Set([...Object.keys(x || {}), ...Object.keys(y)])) {
        const was = x?.[k], is = y[k];
        if (json(was) === json(is)) continue;
        if (is === undefined) { emit(`  ${top}.${k} deleted`); continue; }
        // A record that existed before: only the fields that changed.
        if (isMap(was) && isMap(is)) {
          for (const f of new Set([...Object.keys(was), ...Object.keys(is)])) {
            if (json(was[f]) !== json(is[f])) emit(is[f] === undefined ? `  ${top}.${k}.${f} deleted` : `  ${top}.${k}.${f} = ${json(is[f])}`);
          }
        } else emit(`  ${top}.${k} = ${json(is)}`);
      }
    }
  }

  /** The ledger, with every write it makes recorded in order, with the method that made it. */
  function watched(ledger, file) {
    return new Proxy(ledger, {
      get(target, prop) {
        const v = target[prop];
        if (typeof v !== "function") return v;
        return (...args) => {
          let r;
          try { r = v.apply(target, args); }
          finally { sawWrite(file, String(prop)); }
          return r;
        };
      },
    });
  }

  function flush() {
    for (const c of chains) {
      const txs = [...c.chain.txs.values()];
      for (const r of txs.slice(c.seen)) {
        const t = r.transaction;
        const acts = t.actions.map((x) => {
          if (x.Transfer) return `Transfer ${x.Transfer.deposit}`;
          const args = JSON.parse(Buffer.from(x.FunctionCall.args, "base64").toString());
          return `${x.FunctionCall.method_name} ${args.receiver_id} ${args.amount}`;
        }).join(" + ");
        emit(`tx ${t.signer_id} -> ${t.receiver_id}: ${acts} ${t.hash} ${r.status.SuccessValue !== undefined ? "ok" : "failed"}`);
      }
      c.seen = txs.length;
      emit(`balances ${c.accounts.map((id) => `${id}=${c.chain.balance(id)}`).join(" ")}` +
        (c.token ? ` usdc ${c.accounts.map((id) => `${id}=${c.chain.ftBalance(c.token, id)}`).join(" ")}` : ""));
      const runs = c.mock.runs();
      if (runs !== c.runs) emit(`model runs +${runs - c.runs}`);
      c.runs = runs;
    }
  }

  const s = {
    lines, emit, watched, sawWrite,
    event: (event, fields) => emit(`event ${json({ event, ...fields })}`),
    logger: (src) => (line) => emit(`log ${src}: ${line}`),
    /** A call context that records the progress the gate passes on. */
    ctx: (extra = {}) => ({
      ...extra,
      announce: (t) => emit(`announce ${t}`),
      workflow: (state) => emit(`workflow ${json(state)}`),
    }),
    async step(label, fn) {
      emit(`## ${++steps} ${label}`);
      let value, error;
      try { value = await fn(); } catch (e) { error = e; }
      flush();
      if (error) emit(`throws ${error.name}${error.code ? ` ${error.code}` : ""}: ${error.message}`);
      else if (value !== undefined) {
        const r = norm(json(value));
        if (results.has(r)) emit(`result same as step ${results.get(r)}`);
        else { results.set(r, steps); emit(`result ${r}`); }
      }
      return value;
    },
    async world(opts = {}) {
      const id = ++worlds;
      const {
        usdc = false, modelPayment = "api_key", fundRun = null, canFundQuote = null, xnoUsd = null, xnoRequired = false,
        authorPayouts = false, guardRefunds = false, catalogs = WORKED_CATALOGS, saved = null, paidRunWindowMs,
        merchantNear = "10", gateOpts = {},
      } = opts;
      const baseUrl = `https://golden-${name}-${id}.example`;
      const cat = structuredClone(catalogs);
      const mock = nanoGptMock({ catalogs: cat });
      hosts.set(new URL(baseUrl).host, mock);
      const out = mkdtempSync(join(tmpdir(), "near-sale-golden-"));
      outDirs.push(realpathSync(out), out);
      const graphs = join(out, "graphs");
      mkdirSync(graphs, { recursive: true });
      for (const [file, graph] of Object.entries(saved || {})) writeFileSync(join(graphs, file), JSON.stringify(graph));
      const chain = createFakeChain({ now });
      chain.addAccount(MERCHANT, parseNearToYocto(merchantNear), KEY.publicKey);
      chain.addAccount(PAYER, parseNearToYocto("50"));
      chain.addAccount(STRANGER, parseNearToYocto("5"));
      const usdcToken = usdc ? TOKEN : null;
      if (usdcToken) chain.addFt(usdcToken, { [MERCHANT]: 0n, [PAYER]: 10_000_000n, [STRANGER]: 0n });
      chains.push({ chain, seen: chain.txs.size, accounts: [MERCHANT, PAYER, STRANGER], token: usdcToken, mock, runs: 0 });
      const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl, outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
      const file = join(out, "near-state.json");
      const rate = createNearRates({ nearUsd: "3.64", ...(xnoUsd ? { xnoUsd } : {}), xnoRequired, refreshMs: 0, now,
        fetch: async () => { throw new Error("offline"); } });
      let dust = 137, payoutSeq = 0;
      const make = () => {
        const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch, now });
        const ledger = watched(openNearLedger({ file, network: "testnet", merchant: MERCHANT, now }), file);
        const signer = parseNearSecretKey(KEY.secretKey);
        const refundFunding = guardRefunds
          ? createNearFunding({ rpc, ledger, accountId: MERCHANT, publicKey: signer.publicKey, network: "testnet", usdcToken, now }) : null;
        const refunder = createRefunder({ rpc, signer, accountId: MERCHANT, ledger, now, schedule: () => null, usdcToken,
          log: s.logger("refunder"), ...(refundFunding && { beforeSign: refundFunding.beforeSign, beforeComplete: refundFunding.beforeComplete }) });
        const payouts = authorPayouts ? createAuthorPayouts({ ledger, now, schedule: () => null, log: s.logger("payouts"),
          ops: { async transferOnce(to, amountRaw, { prepared, onPrepared }) {
            if (!prepared) { prepared = { hash: String(++payoutSeq).padStart(64, "0") }; onPrepared(prepared); }
            emit(`payout publish ${to} ${amountRaw} ${prepared.hash}`);
            return prepared.hash;
          } } }) : null;
        const gate = createNearGate({
          merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, rate, fetch: mock.fetch, baseUrl, now,
          randomInt: () => dust++, modelPayment, fundRun, canFundQuote, authorPayouts: payouts, refundFunding,
          publicBase: "https://near.golden.example", usage: s.event, log: s.logger("gate"),
          ...(usdcToken && { usdcEnabled: true, usdcToken }), ...(paidRunWindowMs != null && { paidRunWindowMs }), ...gateOpts,
        });
        const wrapped = gate.wrapRegistry(registry);
        return { gate, ledger, refunder, payouts, rpc, ...wrapped, call: (n, args, ctx = null) => wrapped.callTool({ name: n, arguments: args }, ctx) };
      };
      const w = { ...make(), chain, mock, registry, file, out, baseUrl, cat, usdcToken };
      /** A new process on the same state, before its startup recovery runs. */
      w.reopen = () => { Object.assign(w, make()); };
      w.restart = async () => { w.reopen(); await w.gate.resume(); };
      /** The catalog changes at NanoGPT, and this server's cached copy is refreshed. */
      w.moveCatalog = async (kind, entries) => {
        cat[kind] = entries;
        await fetchCatalogs([kind], { baseUrl, fetch: mock.fetch, maxAgeMs: 0 });
      };
      /** Rewrite the ledger file directly, as another release or an operator would have left it. */
      w.edit = (fn) => {
        const state = JSON.parse(readFileSync(file, "utf8"));
        fn(state);
        writeFileSync(file, JSON.stringify(state));
        sawWrite(file, "file-edit");
      };
      return w;
    },
    finish() {
      emit("## final state");
      for (const [file, content] of files) {
        emit(`ledger ${file} bytes=${Buffer.byteLength(content)} sha256=${sha256(content).toString("hex")}`);
        let names = [];
        try { names = readdirSync(join(file, "..", ".near-results")).sort(); } catch { /* no stored results */ }
        for (const n of names) emit(`stored result ${n} sha256=${sha256(readFileSync(join(file, "..", ".near-results", n))).toString("hex")}`);
      }
      for (const d of outDirs) rmSync(d, { recursive: true, force: true });
      return lines.join("\n") + "\n";
    },
  };
  return s;
}

/** The transcript must equal the fixture: compared by length, then the first differing line, clipped. */
function assertSameTranscript(actual, expected, label) {
  if (actual === expected) return;
  const a = actual.split("\n"), e = expected.split("\n");
  let i = 0;
  while (i < a.length && i < e.length && a[i] === e[i]) i++;
  const x = a[i] ?? "<end>", y = e[i] ?? "<end>";
  let j = 0;
  while (j < x.length && j < y.length && x[j] === y[j]) j++;
  const clip = (s) => s.slice(Math.max(0, j - 160), j + 160);
  assert.fail(`${label}: transcript length ${actual.length}, fixture ${expected.length}; first difference at line ${i + 1}, column ${j + 1}\n` +
    `  fixture: ${clip(y)}\n  actual:  ${clip(x)}`);
}

function golden(name, script) {
  test(`golden NEAR sale: ${name}`, { timeout: 120_000 }, async () => {
    T = T0;
    seedLabel = name;
    seedCounter = 0;
    const s = recorder(name);
    await script(s);
    const transcript = s.finish();
    const file = new URL(`${name}.txt`, FIXTURES);
    if (WRITE) {
      mkdirSync(FIXTURES, { recursive: true });
      writeFileSync(file, transcript);
      return;
    }
    assertSameTranscript(transcript, readFileSync(file, "utf8"), name);
  });
}

/* ---------------- shared steps ---------------- */

async function quote(s, w, label, name, args, ctx = null) {
  const r = await s.step(label, () => w.call(name, args, ctx));
  assert.ok(r && !r.isError, `${label}: ${text(r)}`);
  return r.structuredContent.payment;
}
const pay = (w, p, from = PAYER, extra = {}) => (w.usdcToken && p.asset === "USDC"
  ? w.chain.ftTransfer(w.usdcToken, from, MERCHANT, BigInt(p.amountAtomic), extra)
  : w.chain.transfer(from, MERCHANT, BigInt(p.amountYocto), extra));
const paying = (args, p, tx, sender = PAYER) => ({ ...args, _payment_id: p.paymentId, ...(tx ? { _payment_tx: tx, _payment_sender: sender } : {}) });

/* ---------------- 1-9: the stage's scripted sequence ---------------- */

golden("01-quote-pay-settle", async (s) => {
  const w = await s.world();
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  await s.step("price_noodle", () => w.call("price_noodle", ARGS));
  T += 2_000;
  const tx = pay(w, p);
  T += 3_000;
  await s.step("pay", () => w.call("run_noodle", paying(ARGS, p, tx), s.ctx()));
  await s.step("replay with the payment id only", () => w.call("run_noodle", paying(ARGS, p)));
  await s.step("payment view", () => w.gate.quote(p.paymentId));
  await s.step("the same transaction again", () => w.call("run_noodle", paying(ARGS, p, tx)));
  T += 60_000;
  await s.step("restart", () => w.restart());
  await s.step("replay after restart", () => w.call("run_noodle", paying(ARGS, p)));
  await s.step("result getter", () => w.gate.result(p.paymentId));
  await s.step("sweep", () => w.gate.sweep());
});

golden("02-run-failure", async (s) => {
  const w = await s.world();
  const args = { graph: WORKED_GRAPH, inputs: { Idea: "FAIL on purpose" } };
  const p = await quote(s, w, "quote", "run_noodle", args);
  const tx = pay(w, p);
  T += 5_000;
  await s.step("pay: the model refuses", () => w.call("run_noodle", paying(args, p, tx), s.ctx()));
  await s.step("replay", () => w.call("run_noodle", paying(args, p)));
  await s.step("restart", () => w.restart());
  await s.step("replay after restart", () => w.call("run_noodle", paying(args, p)));
  await s.step("payment view", () => w.gate.quote(p.paymentId));
});

golden("03-wrong-late-duplicate-stray", async (s) => {
  const w = await s.world();
  // A wrong amount: rejected and refunded in full.
  const a = await quote(s, w, "quote A", "run_noodle", ARGS);
  const wrong = w.chain.transfer(PAYER, MERCHANT, BigInt(a.amountYocto) + 500n * STEP_YOCTO);
  await s.step("pay A with a wrong amount", () => w.call("run_noodle", paying(ARGS, a, wrong)));
  await s.step("replay A", () => w.call("run_noodle", paying(ARGS, a)));
  // A late payment: sent after the quote expired.
  const b = await quote(s, w, "quote B", "run_noodle", ARGS);
  const expiresB = Date.parse(b.expiresAt);
  T = expiresB + 10_000;
  const late = pay(w, b, PAYER, { blockTimeMs: expiresB + 1 });
  await s.step("pay B late", () => w.call("run_noodle", paying(ARGS, b, late)));
  // Duplicates: a second copy presented after the run, and a third seen by the watcher.
  const c = await quote(s, w, "quote C", "run_noodle", ARGS);
  const tx1 = pay(w, c), tx2 = pay(w, c), tx3 = pay(w, c);
  T += 1_000;
  await s.step("pay C", () => w.call("run_noodle", paying(ARGS, c, tx1)));
  await s.step("present a second copy for C", () => w.call("run_noodle", paying(ARGS, c, tx2)));
  await s.step("the watcher sees a third copy", () => w.gate.observeTransfer(tx3, PAYER));
  await s.step("the wallet page presents the second copy", () => w.gate.confirmPayment(c.paymentId, tx2, PAYER));
  // A stray: a batch of transfers that adds up to an open quote is returned.
  const d = await quote(s, w, "quote D", "run_noodle", ARGS);
  const half = BigInt(d.amountYocto) / 2n;
  const batch = w.chain.transfer(STRANGER, MERCHANT, 0n, { actions: [
    { Transfer: { deposit: half.toString() } }, { Transfer: { deposit: (BigInt(d.amountYocto) - half).toString() } }] });
  await s.step("the watcher sees a batch for D", () => w.gate.observeTransfer(batch, STRANGER));
  await s.step("present the batch for D", () => w.call("run_noodle", paying(ARGS, d, batch, STRANGER)));
  // A duplicate presented before the run is returned; the quote runs once on its own payment.
  const e = await quote(s, w, "quote E", "run_noodle", ARGS);
  const own = pay(w, e), extra = pay(w, e);
  await s.step("the wallet page confirms E", () => w.gate.confirmPayment(e.paymentId, own, PAYER));
  await s.step("present an extra copy for E", () => w.call("run_noodle", paying(ARGS, e, extra)));
  await s.step("sweep", () => w.gate.sweep());
  await s.step("restart", () => w.restart());
});

golden("04-abandoned-at-run-deadline", async (s) => {
  const w = await s.world();
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  const tx = pay(w, p);
  const view = await s.step("the wallet page confirms", () => w.gate.confirmPayment(p.paymentId, tx, PAYER));
  const runBy = Date.parse(view.runBy);
  T = runBy;
  await s.step("sweep at the deadline", () => w.gate.sweep());
  T = runBy + 1;
  await s.step("sweep past the deadline", () => w.gate.sweep());
  await s.step("the bound call comes late", () => w.call("run_noodle", paying(ARGS, p)));
  await s.step("sweep again", () => w.gate.sweep());
  // Abandoned by the bound call itself.
  const q = await quote(s, w, "quote 2", "run_noodle", ARGS);
  const tx2 = pay(w, q);
  const view2 = await s.step("the wallet page confirms 2", () => w.gate.confirmPayment(q.paymentId, tx2, PAYER));
  T = Date.parse(view2.runBy) + 1;
  await s.step("the bound call comes after the deadline", () => w.call("run_noodle", paying(ARGS, q, tx2)));
  // Abandoned at startup.
  const r = await quote(s, w, "quote 3", "run_noodle", ARGS);
  const tx3 = pay(w, r);
  const view3 = await s.step("the wallet page confirms 3", () => w.gate.confirmPayment(r.paymentId, tx3, PAYER));
  T = Date.parse(view3.runBy) + 1;
  await s.step("restart past the deadline", () => w.restart());
  await s.step("replay 3", () => w.call("run_noodle", paying(ARGS, r)));
});

golden("05-restart-mid-run-and-mid-refund", async (s) => {
  const w = await s.world();
  // Mid-run: the server stops while the model works; a restart refunds in full and never runs it again.
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  const tx = pay(w, p);
  const realCall = w.registry.callTool;
  let started;
  const running = new Promise((r) => { started = r; });
  w.registry.callTool = () => { started(); return new Promise(() => {}); };
  const hung = w.call("run_noodle", paying(ARGS, p, tx), s.ctx());
  hung.then(() => assert.fail("the stopped run never answers"), () => assert.fail("the stopped run never answers"));
  await s.step("pay: the run starts and the server stops", () => running);
  w.registry.callTool = realCall;
  T += 60_000;
  // A new process answers the bound call before its startup recovery has run.
  w.reopen();
  await s.step("a call to the new process before recovery", () => w.call("run_noodle", paying(ARGS, p)));
  await s.step("startup recovery", () => w.gate.resume());
  await s.step("replay", () => w.call("run_noodle", paying(ARGS, p)));
  // Mid-refund: the settlement is recorded and the change is not sent yet.
  const q = await quote(s, w, "quote 2", "run_noodle", ARGS);
  const tx2 = pay(w, q);
  const refund = w.refunder.refund;
  let settled;
  const settling = new Promise((r) => { settled = r; });
  w.refunder.refund = (args) => (args.reason === "change" ? (settled(), new Promise(() => {})) : refund(args));
  const hung2 = w.call("run_noodle", paying(ARGS, q, tx2));
  hung2.then(() => assert.fail("the stopped settlement never answers"), () => assert.fail("the stopped settlement never answers"));
  await s.step("pay 2: settled, the server stops before the change", () => settling);
  T += 60_000;
  await s.step("restart 2", () => w.restart());
  await s.step("replay 2", () => w.call("run_noodle", paying(ARGS, q)));
  // The change refund cannot be broadcast; a restart sends the same signed refund.
  const r = await quote(s, w, "quote 3", "run_noodle", ARGS);
  const tx3 = pay(w, r);
  w.chain.failSendTx = 1000;
  await s.step("pay 3: the change is signed but not broadcast", () => w.call("run_noodle", paying(ARGS, r, tx3)));
  w.chain.failSendTx = 0;
  T += 60_000;
  await s.step("restart 3", () => w.restart());
  await s.step("replay 3", () => w.call("run_noodle", paying(ARGS, r)));
});

golden("06-refund-funding-paused", async (s) => {
  const w = await s.world({ guardRefunds: true });
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  const tx = pay(w, p);
  w.chain.accounts.get(MERCHANT).balance = 0n;
  await s.step("pay while refund funding is unavailable", () => w.call("run_noodle", paying(ARGS, p, tx)));
  await s.step("payment view", () => w.gate.quote(p.paymentId));
  await s.step("retry while still unavailable", () => w.call("run_noodle", paying(ARGS, p)));
  w.chain.accounts.get(MERCHANT).balance = parseNearToYocto("10");
  await s.step("retry once funding is restored", () => w.call("run_noodle", paying(ARGS, p)));
  await s.step("replay", () => w.call("run_noodle", paying(ARGS, p)));
});

const CHEAP = { id: "c/cheap", pricing: { prompt: 0.1, completion: 0.3 }, max_output_tokens: 8192 };

golden("07-catalog-default-max-tokens-changed", async (s) => {
  const w = await s.world({ catalogs: { chat: [CHEAP] } });
  const args = { graph: { nodes: [{ id: "n1", type: "llm", fields: { model: "c/cheap", prompt: "Say hi" } }], links: [] }, inputs: {} };
  const p = await quote(s, w, "quote (binding writes the default output limit)", "run_noodle", args);
  const tx = pay(w, p);
  await s.step("the catalog's default output limit drops", () => w.moveCatalog("chat", [{ ...CHEAP, max_output_tokens: 1000 }]));
  await s.step("a new quote binds today's default", () => w.call("run_noodle", args));
  await s.step("pay: the quoted graph runs", () => w.call("run_noodle", paying(args, p, tx)));
  await s.step("max_tokens sent", () => w.mock.chatBodies().map((b) => b.max_tokens));
});

golden("08-price-rose-bound-honoured", async (s) => {
  const image = (usd) => [{ ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": usd }, currency: "USD" } }];
  // API key: the rise is the operator's; the charge stays within the deposit.
  const w = await s.world();
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  const tx = pay(w, p);
  await s.step("the image price rises", () => w.moveCatalog("image", image(0.5)));
  await s.step("a new quote at today's price", () => w.call("run_noodle", ARGS));
  await s.step("pay: honoured at the quoted terms", () => w.call("run_noodle", paying(ARGS, p, tx)));
  // Wallet: the run is funded up to today's deposit for it.
  const budgets = [];
  const ww = await s.world({ modelPayment: "wallet", xnoUsd: "0.95", xnoRequired: true,
    fundRun: async (budget, execute) => { budgets.push(budget); s.emit(`fundRun ${json(budget)}`); return execute(); } });
  const q = await quote(s, ww, "wallet quote", "run_noodle", ARGS);
  const tx2 = pay(ww, q);
  await s.step("the image price rises (wallet)", () => ww.moveCatalog("image", image(0.5)));
  await s.step("wallet pay: funded at today's deposit", () => ww.call("run_noodle", paying(ARGS, q, tx2)));
  // A small rise the deposit still covers.
  const r = await quote(s, ww, "wallet quote 2", "run_noodle", ARGS);
  const tx3 = pay(ww, r);
  await s.step("the chat price rises 1%", () => ww.moveCatalog("chat", [{ ...WORKED_CATALOGS.chat[0], pricing: { ...WORKED_CATALOGS.chat[0].pricing, prompt: 0.101, completion: 0.303 } }]));
  await s.step("wallet pay 2", () => ww.call("run_noodle", paying(ARGS, r, tx3)));
});

golden("09-change-refund-fails-then-sweep-or-retry", async (s) => {
  const w = await s.world();
  const refund = w.refunder.refund;
  let failures = 0;
  w.refunder.refund = async (args) => {
    if (args.reason === "change" && failures > 0) { failures--; throw new Error("simulated refund outage"); }
    return refund(args);
  };
  // Write 2 throws, then the recovery sweep finishes it.
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  const tx = pay(w, p);
  failures = 1;
  await s.step("pay: the change refund throws", () => w.call("run_noodle", paying(ARGS, p, tx)));
  await s.step("sweep finishes the settlement", () => w.gate.sweep());
  await s.step("replay", () => w.call("run_noodle", paying(ARGS, p)));
  // Write 2 throws twice, then the caller retries and it finishes.
  const q = await quote(s, w, "quote 2", "run_noodle", ARGS);
  const tx2 = pay(w, q);
  failures = 2;
  await s.step("pay 2: the change refund throws", () => w.call("run_noodle", paying(ARGS, q, tx2)));
  await s.step("the caller retries: it throws again", () => w.call("run_noodle", paying(ARGS, q, tx2)));
  await s.step("the caller retries: finished", () => w.call("run_noodle", paying(ARGS, q)));
  await s.step("replay 2", () => w.call("run_noodle", paying(ARGS, q)));
  // Write 2 throws, then a restart finishes it.
  const r = await quote(s, w, "quote 3", "run_noodle", ARGS);
  const tx3 = pay(w, r);
  failures = 1;
  await s.step("pay 3: the change refund throws", () => w.call("run_noodle", paying(ARGS, r, tx3)));
  await s.step("restart", () => w.restart());
  await s.step("replay 3", () => w.call("run_noodle", paying(ARGS, r)));
});

/* ---------------- further sales ---------------- */

golden("10-saved-tool", async (s) => {
  const w = await s.world({ saved: { "idea-poster.json": WORKED_GRAPH } });
  await s.step("tools/list", () => w.listTools().map((t) => ({ name: t.name, description: t.description, properties: Object.keys(t.inputSchema.properties || {}) })));
  const p = await quote(s, w, "quote the saved tool", "idea-poster", INPUTS, { paymentTool: "idea_poster_resume" });
  const tx = pay(w, p);
  await s.step("pay", () => w.call("idea-poster", paying(INPUTS, p, tx), s.ctx()));
  await s.step("replay", () => w.call("idea-poster", paying(INPUTS, p)));
  // The saved workflow changes between quote and payment.
  const q = await quote(s, w, "quote 2", "idea-poster", INPUTS);
  const tx2 = pay(w, q);
  w.registry.tools.find((t) => t.name === "idea-poster").costKey = "a-changed-saved-workflow";
  await s.step("pay 2 after the saved workflow changed", () => w.call("idea-poster", paying(INPUTS, q, tx2)));
  await s.step("arguments changed", () => w.call("idea-poster", paying({ Idea: "something else" }, q)));
});

golden("11-usdc", async (s) => {
  const w = await s.world({ usdc: true });
  const args = { ...ARGS, _pay_with: "usdc" };
  await s.step("price_noodle in USDC", () => w.call("price_noodle", args));
  const p = await quote(s, w, "quote", "run_noodle", args);
  const tx = pay(w, p);
  await s.step("pay", () => w.call("run_noodle", paying(args, p, tx)));
  await s.step("replay", () => w.call("run_noodle", paying(ARGS, p)));
  // A wrong amount, refunded in USDC.
  const q = await quote(s, w, "quote 2", "run_noodle", args);
  const wrong = w.chain.ftTransfer(TOKEN, PAYER, MERCHANT, BigInt(q.amountAtomic) + 5n);
  await s.step("pay 2 with a wrong amount", () => w.call("run_noodle", paying(args, q, wrong)));
  // A failed run, refunded in full in USDC.
  const fail = { graph: WORKED_GRAPH, inputs: { Idea: "FAIL in usdc" }, _pay_with: "usdc" };
  const r = await quote(s, w, "quote 3", "run_noodle", fail);
  const tx3 = pay(w, r);
  await s.step("pay 3: the model refuses", () => w.call("run_noodle", paying(fail, r, tx3)));
  // A NEAR transfer presented for a USDC quote is returned in NEAR.
  const u = await quote(s, w, "quote 4", "run_noodle", args);
  const native = w.chain.transfer(PAYER, MERCHANT, 10n ** 22n);
  await s.step("present a NEAR transfer for a USDC quote", () => w.call("run_noodle", paying(args, u, native)));
  await s.step("restart", () => w.restart());
});

golden("12-wallet-funded", async (s) => {
  let balance = 10n ** 33n;
  const pool = createRunFunding({ serial: (fn) => fn(), balance: async () => balance });
  const required = [];
  const w = await s.world({ modelPayment: "wallet", xnoUsd: "0.5", xnoRequired: true,
    canFundQuote: (raw) => { required.push(raw); s.emit(`canFundQuote ${raw}`); return true; },
    fundRun: (budget, execute) => { s.emit(`fundRun ${json(budget)}`); return pool.run(budget, execute); } });
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  const tx = pay(w, p);
  await s.step("pay", () => w.call("run_noodle", paying(ARGS, p, tx)));
  await s.step("pool after the run", () => pool.snapshot());
  // The wallet cannot fund the run: refunded in full before any model work.
  const q = await quote(s, w, "quote 2", "run_noodle", ARGS);
  const tx2 = pay(w, q);
  balance = 0n;
  await s.step("pay 2: the wallet cannot fund it", () => w.call("run_noodle", paying(ARGS, q, tx2)));
  // The provider's own payment fails mid-run (the operator's wallet invoice).
  balance = 10n ** 33n;
  const r = await quote(s, w, "quote 3", "run_noodle", ARGS);
  const tx3 = pay(w, r);
  const realCall = w.registry.callTool;
  w.registry.callTool = async () => {
    throw Object.assign(new Error("workflow failed"), { cause: { result: {
      errors: [{ nodeId: "n3", name: "Image", message: "provider 502", paymentId: "fixture-invoice-7", stage: "completion", status: 502 }],
      payments: [{ nodeId: "n3", paymentId: "fixture-invoice-7", stage: "completion" }] } } });
  };
  await s.step("pay 3: the provider fails after its payment", () => w.call("run_noodle", paying(ARGS, r, tx3)));
  w.registry.callTool = realCall;
  await s.step("replay 3", () => w.call("run_noodle", paying(ARGS, r)));
});

golden("13-author-payout", async (s) => {
  const authored = { graph: { ...WORKED_GRAPH, x402: { author: AUTHOR } }, inputs: INPUTS };
  const w = await s.world({ authorPayouts: true, xnoUsd: "0.5", usdc: true });
  const p = await quote(s, w, "quote an authored graph", "run_noodle", authored);
  const tx = pay(w, p);
  await s.step("pay", () => w.call("run_noodle", paying(authored, p, tx)));
  await s.step("payouts tick", () => w.payouts.tick());
  await s.step("replay with the payout sent", () => w.call("run_noodle", paying(authored, p)));
  // USDC: the author is paid in Nano at the quote's locked rate.
  const usdcArgs = { ...authored, _pay_with: "usdc" };
  const q = await quote(s, w, "quote in USDC", "run_noodle", usdcArgs);
  const tx2 = pay(w, q);
  await s.step("pay in USDC", () => w.call("run_noodle", paying(usdcArgs, q, tx2)));
  await s.step("restart", () => w.restart());
  await s.step("payouts tick after restart", () => w.payouts.tick());
  await s.step("replay in USDC", () => w.call("run_noodle", paying(authored, q)));
  // The payout intent cannot be queued after the settlement is recorded: finished after a restart.
  const v = await quote(s, w, "quote 3", "run_noodle", authored);
  const tx4 = pay(w, v);
  const enqueue = w.payouts.enqueue;
  w.payouts.enqueue = () => { throw new Error("stopped after the settlement was recorded"); };
  await s.step("pay 3: the payout intent cannot be queued", () => w.call("run_noodle", paying(authored, v, tx4)));
  w.payouts.enqueue = enqueue;
  await s.step("restart 2", () => w.restart());
  await s.step("payouts tick after restart 2", () => w.payouts.tick());
  await s.step("replay 3", () => w.call("run_noodle", paying(authored, v)));
  // An authored run on an API-key server whose Nano wallet cannot cover the creator payout.
  let balance = 0n;
  const pool = createRunFunding({ serial: (fn) => fn(), balance: async () => balance });
  const a = await s.world({ authorPayouts: true, xnoUsd: "0.5", modelPayment: "api_key",
    fundRun: (budget, execute) => { s.emit(`fundRun ${json(budget)}`); return pool.run(budget, execute); } });
  const r = await quote(s, a, "quote on an API-key server", "run_noodle", authored);
  const tx3 = pay(a, r);
  await s.step("pay: the creator payout cannot be covered", () => a.call("run_noodle", paying(authored, r, tx3)));
  // An authored quote with no payout wallet is refused.
  const none = await s.world({ xnoUsd: "0.5" });
  await s.step("no payout wallet", () => none.call("run_noodle", authored));
});

golden("14-paid-graph-changed", async (s) => {
  const w = await s.world({ catalogs: { chat: [CHEAP, { id: "c/pricey", pricing: { prompt: 15, completion: 75 }, max_output_tokens: 32000 }] } });
  const cheap = { graph: { nodes: [{ id: "n1", type: "llm", fields: { model: "c/cheap", prompt: "Say hi", maxTokens: 16 } }], links: [] }, inputs: {} };
  const other = { graph: { nodes: [{ id: "n1", type: "llm", fields: { model: "c/cheap", prompt: "Say bye", maxTokens: 16 } }], links: [] }, inputs: {} };
  const p = await quote(s, w, "quote", "run_noodle", cheap);
  const tx = pay(w, p);
  // As if the argument binding were defeated: the stored binding names the other call.
  w.ledger.updateQuote(p.paymentId, { argsHash: hashArgs("run_noodle", other) });
  await s.step("pay with a different graph", () => w.call("run_noodle", paying(other, p, tx)));
  await s.step("replay", () => w.call("run_noodle", paying(other, p)));
  // A model the quote priced can no longer be priced at all: refused before any work.
  const q = await quote(s, w, "quote 2", "run_noodle", cheap);
  const tx2 = pay(w, q);
  await s.step("the model leaves the catalog", () => w.moveCatalog("chat", [{ id: "c/pricey", pricing: { prompt: 15, completion: 75 }, max_output_tokens: 32000 }]));
  await s.step("pay 2", () => w.call("run_noodle", paying(cheap, q, tx2)));
});

golden("15-record-from-the-unfixed-release", async (s) => {
  const w = await s.world();
  const preFix = (state, id) => {
    const q = state.quotes[id];
    q.argsHash = hashArgs("run_noodle", ARGS).slice(0, 16);
    for (const f of PRE_FIX_ABSENT) delete q[f];
  };
  // Paid under the old release, run under this one.
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  const tx = pay(w, p);
  await s.step("the wallet page confirms", () => w.gate.confirmPayment(p.paymentId, tx, PAYER));
  w.edit((state) => preFix(state, p.paymentId));
  await s.step("restart", () => w.restart());
  T = Date.parse(p.expiresAt) + 60_000;
  await s.step("the bound call runs the old record", () => w.call("run_noodle", paying(ARGS, p)));
  // Unpaid under the old release, paid and run under this one.
  const q = await quote(s, w, "quote 2", "run_noodle", ARGS);
  w.edit((state) => preFix(state, q.paymentId));
  await s.step("restart 2", () => w.restart());
  const tx2 = pay(w, q);
  await s.step("pay the old unpaid record", () => w.call("run_noodle", paying(ARGS, q, tx2)));
  // An old settlement with no foldedYocto replays with the money it moved.
  w.edit((state) => { delete state.quotes[q.paymentId].settlement.foldedYocto; });
  await s.step("restart 3", () => w.restart());
  await s.step("replay the old settlement", () => w.call("run_noodle", paying(ARGS, q)));
  // An unbound old record whose price rose is held to its stored deposit.
  const r = await quote(s, w, "quote 3", "run_noodle", ARGS);
  const tx3 = pay(w, r);
  await s.step("the wallet page confirms 3", () => w.gate.confirmPayment(r.paymentId, tx3, PAYER));
  w.edit((state) => preFix(state, r.paymentId));
  await s.step("restart 4", () => w.restart());
  await s.step("the image price rises", () => w.moveCatalog("image", [{ ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": 0.5 }, currency: "USD" } }]));
  await s.step("the bound call on the old record", () => w.call("run_noodle", paying(ARGS, r)));
});

golden("16-text-result-estimate-billing-and-resume-tool", async (s) => {
  const w = await s.world();
  const args = { graph: TEXT_GRAPH, inputs: { Idea: "NOCOST please" } };
  const p = await quote(s, w, "quote a text graph", "run_noodle", args, { paymentTool: "run_workflow" });
  await s.step("payment view before payment", () => w.gate.quote(p.paymentId));
  const tx = pay(w, p);
  await s.step("pay: the provider reports no cost", () => w.call("run_noodle", paying(args, p, tx)));
  await s.step("restart", () => w.restart());
  await s.step("replay from the stored result", () => w.call("run_noodle", paying(args, p)));
  T += 86_400_000 + 1;
  await s.step("replay after the retention window", () => w.call("run_noodle", paying(args, p)));
  await s.step("restart after the retention window", () => w.restart());
  await s.step("replay after the window and a restart", () => w.call("run_noodle", paying(args, p)));
});

golden("17-owed-refund-recovery", async (s) => {
  const w = await s.world();
  const fail = { graph: WORKED_GRAPH, inputs: { Idea: "FAIL again" } };
  const refund = w.refunder.refund;
  let stop = false;
  const stopping = () => {
    w.refunder.refund = async (args) => {
      if (stop && args.reason === "run_failed") throw new Error("simulated stop before the refund");
      return refund(args);
    };
  };
  stopping();
  // The failure is recorded, the refund is not: the sweep owes it.
  const p = await quote(s, w, "quote", "run_noodle", fail);
  const tx = pay(w, p);
  stop = true;
  await s.step("pay: fails, and the refund throws", () => w.call("run_noodle", paying(fail, p, tx)));
  stop = false;
  await s.step("sweep owes the refund", () => w.gate.sweep());
  await s.step("replay", () => w.call("run_noodle", paying(fail, p)));
  // The same, recovered at startup.
  const q = await quote(s, w, "quote 2", "run_noodle", fail);
  const tx2 = pay(w, q);
  stop = true;
  await s.step("pay 2: fails, and the refund throws", () => w.call("run_noodle", paying(fail, q, tx2)));
  stop = false;
  await s.step("restart owes the refund", () => w.restart());
  await s.step("replay 2", () => w.call("run_noodle", paying(fail, q)));
});

golden("18-result-write-failed", async (s) => {
  const w = await s.world();
  const args = { graph: TEXT_GRAPH, inputs: INPUTS };
  const p = await quote(s, w, "quote a text graph", "run_noodle", args);
  const tx = pay(w, p);
  // The private result directory cannot be used: a file stands in its place.
  writeFileSync(join(w.out, ".near-results"), "not a directory");
  await s.step("pay: the result cannot be saved", () => w.call("run_noodle", paying(args, p, tx)));
  await s.step("replay", () => w.call("run_noodle", paying(args, p)));
});

golden("19-expiry-and-early-resume", async (s) => {
  const w = await s.world();
  const p = await quote(s, w, "quote", "run_noodle", ARGS);
  await s.step("resume before the transfer is seen", () => w.call("run_noodle", paying(ARGS, p)));
  T = Date.parse(p.expiresAt) + 1;
  await s.step("resume after expiry", () => w.call("run_noodle", paying(ARGS, p)));
  await s.step("payment view after expiry", () => w.gate.quote(p.paymentId));
  T += 2 * 3_600_000;
  await s.step("restart", () => w.restart());
  await s.step("payment view after restart", () => w.gate.quote(p.paymentId));
  await s.step("an unknown payment id", () => w.call("run_noodle", { ...ARGS, _payment_id: "nq_unknownunknow" }));
  await s.step("half of the payment arguments", () => w.call("run_noodle", { ...ARGS, _payment_tx: "abc" }));
});
