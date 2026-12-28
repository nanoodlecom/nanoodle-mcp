/**
 * scripts/near-pay.mjs run offline: the real server binary in NEAR mode and
 * the script's payer side against the chain stand-in. This is the script an
 * operator points at a live server (testnet or mainnet) to pay one real call.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeChain, nanoGptMock, throwawayNearKey, WORKED_GRAPH } from "./fixtures/near-fake-chain.mjs";
import { startServer, freePort } from "../scripts/near-simulate.mjs";
import { MOCK_MODEL } from "../scripts/near-testnet-e2e.mjs";
import { runNearPay } from "../scripts/near-pay.mjs";
import { parseNearToYocto } from "../src/near/amount.mjs";
import { loadNearSigner } from "../src/near/keys.mjs";
import { sendTransfer, rpcFor } from "../scripts/near-testnet-lib.mjs";

const MERCHANT = "merchant.testnet", PAYER = "payer.testnet";
// Short real waits, not zero: the script polls for the refund, and the server needs real time to send it.
const noSleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 60)));

test("free custom graph in the NEAR CLI never transfers, renders once and respects --quote-only", async t => {
  const dir = await mkdtemp(join(tmpdir(), "near-free-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "qr.json");
  const graph = { v: 1, nodes: [{ id: "code", type: "qr", fields: { text: "Hello", look: "plain" } }], links: [] };
  await writeFile(file, JSON.stringify(graph));
  const argv = ["--url", "https://fixture.invalid", "--network", "testnet", "--payer", PAYER, "--graph-file", file];
  for (const quoteOnly of [true, false]) {
    const calls = [], lines = [];
    const code = await runNearPay([...argv, ...(quoteOnly ? ["--quote-only"] : [])], {
      print: line => lines.push(line), fetch: () => assert.fail("no chain request"),
      mcp: { initialize() {}, call(name, args) {
        calls.push(name);
        assert.deepEqual(args, { graph, inputs: {} });
        return { structuredContent: { free: true }, content: name === "price_noodle" ? [] : [{ type: "text", text: "https://fixture.invalid/out/qr.png" }] };
      } },
    });
    assert.equal(code, 0, lines.join("\n"));
    assert.deepEqual(calls, quoteOnly ? ["price_noodle"] : ["price_noodle", "run_noodle"]);
    assert.match(lines.join("\n"), quoteOnly ? /graph was not run/ : /out\/qr\.png/);
    assert.match(lines.join("\n"), /no funds moved/);
  }
});

test("free custom graph handling preserves paid quotes and refuses ambiguous responses", async () => {
  const argv = ["--url", "https://fixture.invalid", "--network", "testnet", "--payer", PAYER, "--tool", "run_noodle", "--args", '{"graph":{}}'];
  const payment = { status: "payment_required", paymentId: "nq_test", network: "testnet", payTo: MERCHANT, amountYocto: "1" };
  for (const [price, result, quoteOnly, expected, count] of [
    [{ structuredContent: {} }, { structuredContent: { payment } }, true, 0, 2],
    [{ structuredContent: {} }, null, false, 2, 1],
    [{ isError: true }, null, true, 1, 1],
    [{ structuredContent: { free: true } }, { structuredContent: { free: true, payment } }, false, 1, 2],
    [{ structuredContent: { free: true } }, { isError: true, structuredContent: { free: true } }, false, 1, 2],
  ]) {
    const calls = [];
    const code = await runNearPay([...argv, ...(quoteOnly ? ["--quote-only"] : [])], {
      print() {}, fetch: () => assert.fail("no chain request"),
      mcp: { initialize() {}, call(name) { calls.push(name); return name === "price_noodle" ? price : result; } },
    });
    assert.equal(code, expected);
    assert.deepEqual(calls, ["price_noodle", "run_noodle"].slice(0, count));
  }
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "near-pay-"));
  const graphsDir = join(dir, "noodles"), outDir = join(dir, "out");
  await mkdir(graphsDir, { recursive: true });
  await writeFile(join(graphsDir, "idea-poster.json"), JSON.stringify(WORKED_GRAPH));
  const chain = createFakeChain();
  const mk = await throwawayNearKey(), pk = await throwawayNearKey();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), mk.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("5"), pk.publicKey);
  const nano = nanoGptMock();
  await chain.listen();
  await nano.listen();
  const pFile = join(dir, `${PAYER}.json`);
  await writeFile(pFile, JSON.stringify({ account_id: PAYER, public_key: pk.publicKey, private_key: pk.secretKey }), { mode: 0o600 });
  const port = await freePort();
  let srv;
  try { srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: mk.secretKey, port }); }
  catch (error) { await chain.close(); await nano.close(); throw error; }
  const base = `http://127.0.0.1:${port}`;
  const close = async () => { await srv.kill(); await chain.close(); await nano.close(); };
  return { chain, nano, pk, pFile, base, close };
}

async function pay(argv) {
  const lines = [];
  const code = await runNearPay(argv, { print: (l) => lines.push(String(l)), sleep: noSleep });
  return { code, out: lines.join("\n") };
}

test("near-pay: quote, pay, run, refund and on-chain checks all pass; the key is never printed", { timeout: 120_000 }, async () => {
  const s = await setup();
  try {
    const before = s.chain.balance(PAYER), runs = s.nano.runs();
    const common = ["--url", s.base + "/mcp", "--network", "testnet", "--rpc", s.chain.url, "--payer", PAYER, "--model", MOCK_MODEL];

    // --quote-only needs no key and moves nothing
    let r = await pay([...common, "--quote-only"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /quote only: no funds moved/);
    assert.equal(s.chain.balance(PAYER), before);

    r = await pay([...common, "--payer-key-file", s.pFile]);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /^FAIL/m);
    assert.match(r.out, /PASS — \d+\/\d+ checks passed/);
    assert.match(r.out, /payment: https:\/\/testnet\.nearblocks\.io\/txns\//);
    assert.match(r.out, /refund: {2}https:\/\/testnet\.nearblocks\.io\/txns\//);
    assert.match(r.out, /Paid [\d.]+ NEAR, charged [\d.]+ NEAR.*, refunded [\d.]+ NEAR\./);
    assert.equal(s.nano.runs(), runs + 1, "the model ran exactly once");
    assert.ok(s.chain.balance(PAYER) < before);
    assert.ok(!r.out.includes(s.pk.secretKey), "the payer key is never printed");
  } finally { await s.close(); }
});

test("near-pay: refuses to send on the wrong network or above --max-near, and reports usage errors", { timeout: 120_000 }, async () => {
  const s = await setup();
  try {
    const before = s.chain.balance(PAYER);
    const common = ["--url", s.base, "--rpc", s.chain.url, "--payer", PAYER, "--payer-key-file", s.pFile, "--model", MOCK_MODEL];

    let r = await pay([...common, "--network", "mainnet"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAIL {2}the quote is for mainnet — server says testnet/);
    assert.match(r.out, /nothing was sent/);

    r = await pay([...common, "--network", "testnet", "--max-near", "0.000001"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAIL {2}the amount is within --max-near/);
    assert.equal(s.chain.balance(PAYER), before, "no funds moved in either refusal");

    assert.equal((await pay(["--url", s.base, "--payer", PAYER])).code, 2);
    assert.equal((await pay(["--url", s.base, "--network", "testnet", "--payer", PAYER])).code, 2); // no key, not quote-only
    assert.equal((await pay(["--network", "testnet", "--payer", PAYER, "--quote-only"])).code, 2);
  } finally { await s.close(); }
});

test("near-pay: a wallet-paid quote is finished with --payment-id/--payment-tx; a near-cli-rs key file works", { timeout: 120_000 }, async () => {
  const s = await setup();
  try {
    const common = ["--url", s.base, "--network", "testnet", "--rpc", s.chain.url, "--payer", PAYER, "--model", MOCK_MODEL];
    // 1. quote only, then "the wallet" pays exactly that amount
    let r = await pay([...common, "--quote-only"]);
    assert.equal(r.code, 0, r.out);
    const m = r.out.match(/— ([\d.]+) NEAR to (\S+), id (nq_[\w-]+),/);
    assert.ok(m, r.out);
    const signer = await loadNearSigner({ accountId: PAYER, keyFile: s.pFile, env: {} });
    const sent = await sendTransfer({ rpc: rpcFor(s.chain.url), signer, signerId: PAYER, receiverId: m[2], amountYocto: parseNearToYocto(m[1]), sleep: noSleep });

    assert.equal((await pay([...common, "--payment-id", m[3]])).code, 2); // the two go together
    r = await pay([...common, "--payment-id", m[3], "--payment-tx", sent.txHash]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /PASS {2}the wallet transfer is FINAL on testnet, signed by payer\.testnet/);
    assert.match(r.out, /PASS {2}the refund is FINAL on chain/);
    assert.doesNotMatch(r.out, /^FAIL/m);

    // 2. a near-cli-rs key file has no account_id; --payer names the account
    const rsFile = s.pFile.replace(/\.json$/, "-rs.json");
    await writeFile(rsFile, JSON.stringify({ public_key: s.pk.publicKey, private_key: s.pk.secretKey }), { mode: 0o600 });
    r = await pay([...common, "--payer-key-file", rsFile]);
    assert.equal(r.code, 0, r.out);
    assert.ok(!r.out.includes(s.pk.secretKey));
  } finally { await s.close(); }
});
