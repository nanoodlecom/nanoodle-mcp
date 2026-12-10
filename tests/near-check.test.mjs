import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCheck, checkGraph } from "../scripts/near-check.mjs";
import { createNearRpcPool, loadNearSigner, parseNearToYocto } from "../src/near/index.mjs";
import { generateNearKey, writeKeyFile, sendTransfer } from "../scripts/near-testnet-lib.mjs";
import { createFakeChain } from "./fixtures/near-fake-chain.mjs";
import { WORKFLOW_META_KEY } from "../src/workflow-progress.mjs";

// The boundary speaks real MCP/SSE and real signed NEAR RPC, without external funds.
async function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "near-check-")), payer = "payer.testnet", merchant = "merchant.testnet";
  const key = generateNearKey(), merchantKey = generateNearKey(), keyFile = join(stateDir, "payer.json"), merchantFile = join(stateDir, "merchant.json");
  await writeKeyFile(keyFile, payer, key); await writeKeyFile(merchantFile, merchant, merchantKey);
  const signer = await loadNearSigner({ accountId: merchant, keyFile: merchantFile, env: {} });
  let day = Date.now(), result, quotes = 0, runs = 0;
  const chain = createFakeChain({ now: () => day }); chain.addAccount(payer, parseNearToYocto("1"), key.publicKey); chain.addAccount(merchant, parseNearToYocto("10"), merchantKey.publicKey);
  const rpc = createNearRpcPool({ urls: ["http://chain.test"], chainId: "testnet", fetch: chain.fetch, now: () => day });
  const config = { stateDir, payer, merchant, keyFile, url: "http://mcp.test", network: "testnet", twoSteps: true };
  const change = {}, seen = [];
  const response = body => Response.json(body);
  const deps = { rpc, sleep: async () => {}, now: () => day, fetch: async (url, init) => {
    if (String(url).includes("/near/status/")) {
      if (change.expiredStatus) return new Response(null, { status: 404 });
      if (!result) return response({ status: "paid" });
      return response({ status: "settled", paymentId: new URL(url).pathname.split("/").at(-1),
        receipt: change.staleStatus ? { outcome: "succeeded", refund: { status: "pending" } } : result.structuredContent.receipt });
    }
    if (String(url).includes("/near/result/")) {
      if (change.unreadyPage) return Response.json({ status: "settled" }, { status: 202 });
      if (change.markerOnlyInPageMetadata) return response({ ...result, content: [], hidden: result.content[0].text });
      if (change.pageRemovesLabel) return response({ ...result, content: [{ type: "text", text: result.content[0].text.replace(/^Marker: /, "") }] });
      if (change.wrongPageReceipt) return response({ ...result, structuredContent: { receipt: { outcome: "succeeded" } } });
      return response(result);
    }
    const req = JSON.parse(init.body); seen.push(req);
    const ok = value => response({ jsonrpc: "2.0", id: req.id, result: value });
    if (req.method === "initialize") return ok({ protocolVersion: "2025-06-18" });
    if (req.method === "tools/list") return ok({ tools: ["run_noodle", "price_noodle", "noodle_guide"].map(name => ({ name })) });
    if (req.params.name === "noodle_guide") return ok({ content: [{ type: "text", text: "guide" }] });
    if (req.params.name === "price_noodle") return ok({ structuredContent: { pricing: { safety: { ok: true }, estimatedCost: { usd: change.price ?? "0.0002" } } } });
    const args = req.params.arguments;
    if (!args._payment_id) {
      quotes++; result = null;
      return ok({ structuredContent: { payment: { status: "payment_required", paymentId: `nq_quote${quotes}`, network: change.network || "testnet", payTo: change.payTo || merchant,
        amountYocto: parseNearToYocto(change.deposit || "0.004").toString(), depositUsd: "0.01", expiresAt: new Date(day + 600_000).toISOString() } } });
    }
    assert.equal(args._payment_tx, undefined, "the canary must exercise discovery without hints");
    if (change.paused) return ok({ isError: true, content: [{ type: "text", text: "refund funding unavailable" }],
      structuredContent: { payment: { paymentId: args._payment_id, status: "paid", retryable: true } } });
    if (!result) {
      runs++;
      const state = JSON.parse(readFileSync(join(stateDir, "state.json")));
      const deposit = BigInt(state.quote.amountYocto), charged = change.failedRun ? 0n : parseNearToYocto("0.0001"), refunded = deposit - charged;
      const refund = await sendTransfer({ rpc, signer, signerId: merchant, receiverId: payer, amountYocto: refunded });
      const marker = state.v < 2 ? `Answer: NANOODLE_OK:${state.marker}` : (change.echoLabel ? `Marker: ${state.marker}` : state.marker);
      result = { content: [{ type: "text", text: change.wrongOutput ? "wrong" : change.markerOnlyInBilling ? "" : marker },
        ...(change.markerOnlyInBilling ? [{ type: "text", text: `billing note: ${state.marker}` }] : [])], structuredContent: { receipt: {
        outcome: "succeeded", deposit: { yocto: deposit.toString(), txHash: state.signed.txHash }, charged: { yocto: charged.toString(), usd: "0.0003" },
        refund: { yocto: refunded.toString(), txHash: refund.txHash, to: change.wrongRefund ? merchant : payer, status: "sent" },
      } } };
      if (change.failedRun) {
        result.isError = true;
        const { receipt } = result.structuredContent;
        receipt.outcome = "run_failed";
        receipt.charged.usd = "0";
        receipt.refund.status = "pending";
      }
    }
    if (new Headers(init.headers).get("accept") !== "text/event-stream") return ok(result);
    const workflow = { v: 1, status: "running", nodes: [{ id: "extract", status: "running" }], links: [] };
    const streamed = change.pendingResult ? { ...result, structuredContent: { receipt: { ...result.structuredContent.receipt,
      refund: { status: "pending" } } } } : result;
    const events = [change.noProgress ? null : { jsonrpc: "2.0", method: "notifications/progress", params: { _meta: { [WORKFLOW_META_KEY]: workflow } } }, { jsonrpc: "2.0", id: req.id, result: streamed }].filter(Boolean);
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } };
  return { config, deps, chain, change, seen, quotes: () => quotes, runs: () => runs,
    nextDay: () => { day += 86_400_000; chain.transfer(merchant, payer, 1n); } };
}

test("daily canary resumes an ambiguous broadcast, verifies the refund, and pays at most once per day", async () => {
  const f = await fixture(), send = f.deps.rpc.sendTx;
  let interrupted = false;
  f.deps.rpc.sendTx = async (...args) => { const tx = await send(...args); if (!interrupted) { interrupted = true; throw Error("connection lost after broadcast"); } return tx; };
  await assert.rejects(runCheck(f.config, f.deps), /interrupted/);
  assert.equal(f.chain.sendTxCount, 1, "the payment landed despite a lost response");
  const retained = JSON.parse(readFileSync(join(f.config.stateDir, "state.json")));
  const reads = f.chain.log.filter(row => row.params?.request_type === "view_account").length;
  const report = await runCheck(f.config, f.deps);
  assert.equal(report.ok, true); assert.equal(report.modelSteps, 2); assert.equal(f.quotes(), 1); assert.equal(f.runs(), 1);
  assert.equal(report.model, "meta-llama/llama-3.3-70b-instruct");
  assert.equal(retained.v, 3);
  assert.match(report.output, /^nanoodle sample(?: [a-z]+){8}$/);
  assert.equal(retained.args.inputs.Marker, report.output);
  assert.deepEqual(retained.args.graph.nodes.filter(node => node.type === "llm").map(node => node.fields.reasoningEffort),
    ["none", "none"]);
  assert.equal(f.chain.sendTxCount, 2, "one deposit and one refund; no replacement deposit");
  assert.equal(f.chain.log.filter(row => row.params?.request_type === "view_account").length, reads, "an existing signed payment is reconciled without a new funding check");
  assert.equal(report.paymentTx, retained.signed.txHash);
  assert.equal(statSync(join(f.config.stateDir, "state.json")).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(join(f.config.stateDir, "latest.json"), "utf8"), /nq_quote|signedTxBase64|private_key/);
  assert.equal((await runCheck(f.config, f.deps)).reused, true);
  assert.equal(f.chain.sendTxCount, 2); assert.equal(f.runs(), 1);
  f.nextDay(); assert.equal((await runCheck(f.config, f.deps)).ok, true);
  assert.equal(f.chain.sendTxCount, 4); assert.equal(f.runs(), 2);
});

test("the payer cannot sign when the deposit fits but storage or gas does not", async t => {
  for (const shortfall of ["storage", "gas"]) await t.test(shortfall, async () => {
    const f = await fixture(), wallet = f.chain.accounts.get(f.config.payer);
    wallet.balance = parseNearToYocto(shortfall === "storage" ? "0.004" : "0.01");
    if (shortfall === "gas") f.chain.minGasPurchasePrice = "1000000000000000000";
    await assert.rejects(runCheck(f.config, f.deps), error =>
      error.report?.stage === "payer_funding" && /deposit, storage and gas/.test(error.message));
    const state = JSON.parse(readFileSync(join(f.config.stateDir, "state.json")));
    assert.equal(state.signed, undefined);
    assert.equal(state.quote, undefined, "a quote that was never signed cannot block tomorrow's canary when it expires");
    assert.equal(f.chain.sendTxCount, 0);
    assert.equal(f.runs(), 0);
    wallet.balance = parseNearToYocto("1");
    f.chain.minGasPurchasePrice = "1000000000";
    f.nextDay();
    assert.equal((await runCheck(f.config, f.deps)).ok, true);
    assert.equal(f.chain.sendTxCount, 2);
    assert.equal(f.quotes(), 2);
    assert.equal(f.runs(), 1);
    assert.equal((await runCheck(f.config, f.deps)).reused, true);
    assert.equal(f.chain.sendTxCount, 2, "a funded retry counts as this day's canary");
  });
});

test("an unfinished retained graph keeps its original model and payment after a canary update", async () => {
  const f = await fixture();
  await runCheck(f.config, f.deps);
  const file = join(f.config.stateDir, "state.json"), state = JSON.parse(readFileSync(file));
  // Simulate resuming a completed result before the final canary checkpoint.
  state.done = false;
  for (const node of state.args.graph.nodes) if (node.type === "llm") node.fields.model = "z-ai/glm-5.3-flash";
  writeFileSync(file, JSON.stringify(state));
  const report = await runCheck(f.config, f.deps);
  assert.equal(report.model, "z-ai/glm-5.3-flash");
  assert.equal(report.paymentTx, state.signed.txHash);
  assert.equal(f.chain.sendTxCount, 2); assert.equal(f.runs(), 1); assert.equal(f.quotes(), 1);
});

test("same-day canary reuse requires the live payment-page result and refund without paying or running again", async t => {
  for (const fault of ["unreadyPage", "markerOnlyInPageMetadata", "wrongPageReceipt", "staleStatus"]) await t.test(fault, async () => {
    const f = await fixture();
    await runCheck(f.config, f.deps);
    const file = join(f.config.stateDir, "state.json");
    const completed = readFileSync(file, "utf8");
    f.change[fault] = true;
    const start = f.seen.length;
    await assert.rejects(runCheck(f.config, f.deps), error => error.report?.stage === "payment_page");
    assert.equal(f.chain.sendTxCount, 2);
    assert.equal(f.runs(), 1); assert.equal(f.quotes(), 1);
    assert.ok(f.seen.slice(start).every(req => req.params?.name !== "run_noodle"));
    assert.equal(readFileSync(file, "utf8"), completed, "the verified prior payment is retained on a page failure");
    assert.equal(JSON.parse(readFileSync(join(f.config.stateDir, "latest.json"))).ok, false);
    f.change[fault] = false;
    assert.equal((await runCheck(f.config, f.deps)).reused, true);
    assert.equal(f.chain.sendTxCount, 2);
  });
});

test("the canary recognizes a labeled marker and requires the original text on readback", async () => {
  const f = await fixture(), marker = "0123456789abcdef", file = join(f.config.stateDir, "state.json");
  writeFileSync(file, JSON.stringify({ v: 2, day: new Date(f.deps.now()).toISOString().slice(0, 10), base: f.config.url,
    payer: f.config.payer, merchant: f.config.merchant, network: f.config.network, marker, args: checkGraph(marker), progress: [] }));
  f.change.echoLabel = true;
  const report = await runCheck(f.config, f.deps);
  assert.equal(report.output, marker);
  const state = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(state.args.inputs.Marker, state.marker);
  assert.equal(state.result.content[0].text, `Marker: ${report.output}`);
  f.change.pageRemovesLabel = true;
  await assert.rejects(runCheck(f.config, f.deps), /Payment page result or receipt differs/);
  assert.equal(f.chain.sendTxCount, 2);
  assert.equal(f.runs(), 1);
});

test("version-one canary checkpoints retain their original expected output and graph", async () => {
  const f = await fixture(), marker = "0123456789abcdef", args = checkGraph(marker, true);
  for (const node of args.graph.nodes) if (node.type === "llm") node.fields.model = "z-ai/glm-5.3-flash";
  const state = { v: 1, day: new Date(f.deps.now()).toISOString().slice(0, 10), base: f.config.url,
    payer: f.config.payer, merchant: f.config.merchant, network: f.config.network, marker, args, progress: [] };
  writeFileSync(join(f.config.stateDir, "state.json"), JSON.stringify(state));
  const report = await runCheck(f.config, f.deps);
  assert.equal(report.output, `NANOODLE_OK:${marker}`); assert.equal(report.model, "z-ai/glm-5.3-flash");
  assert.equal(f.quotes(), 1); assert.equal(f.runs(), 1);
  assert.equal((await runCheck(f.config, f.deps)).reused, true);
  assert.equal(f.chain.sendTxCount, 2);
});

test("a funding pause resumes the retained payment without caching a temporary error or paying again", async () => {
  const f = await fixture(); f.change.paused = true;
  await assert.rejects(runCheck(f.config, f.deps), /execution is temporarily paused/);
  const state = JSON.parse(readFileSync(join(f.config.stateDir, "state.json")));
  assert.equal(state.result, undefined); assert.equal(f.chain.sendTxCount, 1); assert.equal(f.runs(), 0);
  f.change.paused = false;
  const report = await runCheck(f.config, f.deps);
  assert.equal(report.ok, true); assert.equal(report.paymentTx, state.signed.txHash);
  assert.equal(f.chain.sendTxCount, 2); assert.equal(f.quotes(), 1); assert.equal(f.runs(), 1);
});

test("price, deposit, network and destination guards stop before any payment", async t => {
  for (const change of [{ price: "0.1" }, { deposit: "0.02" }, { network: "mainnet" }, { payTo: "other.testnet" }]) await t.test(JSON.stringify(change), async () => {
    const f = await fixture(); Object.assign(f.change, change);
    await assert.rejects(runCheck(f.config, f.deps));
    assert.equal(f.chain.sendTxCount, 0); assert.equal(f.runs(), 0);
  });
});

test("incorrect model output, missing live progress, and wrong refund recipient fail without repaying", async t => {
  for (const change of [{ wrongOutput: true }, { markerOnlyInBilling: true }, { noProgress: true }, { wrongRefund: true }]) await t.test(JSON.stringify(change), async () => {
    const f = await fixture(); Object.assign(f.change, change);
    await assert.rejects(runCheck(f.config, f.deps));
    await assert.rejects(runCheck(f.config, f.deps));
    assert.equal(f.chain.sendTxCount, 2); assert.equal(f.runs(), 1); assert.equal(f.quotes(), 1);
    assert.equal(JSON.parse(readFileSync(join(f.config.stateDir, "latest.json"))).ok, false);
  });
});

test("an incorrect sample is archived on the next day only after the old refund is proven", async () => {
  const f = await fixture(), marker = "0123456789abcdef", file = join(f.config.stateDir, "state.json");
  const day = new Date(f.deps.now()).toISOString().slice(0, 10);
  writeFileSync(file, JSON.stringify({ v: 2, day, base: f.config.url, payer: f.config.payer, merchant: f.config.merchant,
    network: f.config.network, marker, args: checkGraph(marker), progress: [] }));
  f.change.wrongOutput = true;
  await assert.rejects(runCheck(f.config, f.deps), /incorrect result/);
  const retained = readFileSync(file, "utf8"), old = JSON.parse(retained);
  const archive = join(f.config.stateDir, `failed-${day}.json`);
  await assert.rejects(runCheck(f.config, f.deps), /incorrect result/);
  assert.equal(f.chain.sendTxCount, 2);
  assert.equal(existsSync(archive), false);

  f.nextDay();
  f.change.staleStatus = true;
  await assert.rejects(runCheck(f.config, f.deps), error => error.report?.stage === "previous_refund");
  assert.equal(readFileSync(file, "utf8"), retained);
  assert.equal(existsSync(archive), false);
  assert.equal(f.chain.sendTxCount, 2);

  f.change.staleStatus = false;
  f.change.wrongOutput = false;
  const report = await runCheck(f.config, f.deps);
  assert.notEqual(report.runDay, day);
  assert.notEqual(report.paymentTx, old.signed.txHash);
  assert.equal(f.quotes(), 2);
  assert.equal(f.runs(), 2);
  assert.equal(f.chain.sendTxCount, 4);
  const archived = JSON.parse(readFileSync(archive, "utf8"));
  assert.equal(archived.failure, "incorrect_output");
  assert.deepEqual(archived.result, old.result);
  assert.equal(archived.receipt.refund.status, "sent");
  assert.equal(statSync(archive).mode & 0o777, 0o600);
});

test("a new incorrect sample saves a refund proof before its checkout expires", async () => {
  const f = await fixture(), file = join(f.config.stateDir, "state.json");
  f.change.wrongOutput = true;
  f.change.pendingResult = true;
  await assert.rejects(runCheck(f.config, f.deps), /incorrect result/);
  const failed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(failed.result.structuredContent.receipt.refund.status, "pending");
  assert.equal(failed.incorrectOutputReceipt.refund.status, "sent");
  assert.equal(f.seen.filter(req => req.params?.arguments?._payment_id).length, 1);
  assert.equal(f.chain.sendTxCount, 2);

  f.nextDay();
  f.change.wrongOutput = false;
  const fetch = f.deps.fetch;
  f.deps.fetch = (url, init) => {
    assert.ok(!String(url).endsWith(`/near/status/${failed.quote.paymentId}`));
    return fetch(url, init);
  };
  assert.equal((await runCheck(f.config, f.deps)).ok, true);
  assert.equal(f.chain.sendTxCount, 4);
  const archive = JSON.parse(readFileSync(join(f.config.stateDir, `failed-${failed.day}.json`), "utf8"));
  assert.deepEqual(archive.receipt, failed.incorrectOutputReceipt);
});

test("a failed workflow's finalized full refund releases the next day's canary after checkout expiry", async () => {
  const f = await fixture(), file = join(f.config.stateDir, "state.json");
  f.change.failedRun = true;
  await assert.rejects(runCheck(f.config, f.deps), error => error.report?.stage === "execution");
  const failed = JSON.parse(readFileSync(file, "utf8"));
  const statusPath = `/near/status/${failed.quote.paymentId}`;
  const refund = { ...failed.result.structuredContent.receipt.refund };
  await assert.rejects(runCheck(f.config, f.deps), error => error.report?.stage === "execution");
  assert.equal(f.chain.sendTxCount, 2);

  f.nextDay();
  f.change.failedRun = false;
  f.change.expiredStatus = true;
  failed.result.structuredContent.receipt.refund.txHash = failed.signed.txHash;
  writeFileSync(file, JSON.stringify(failed));
  await assert.rejects(runCheck(f.config, f.deps), error => error.report?.stage === "previous_refund");
  const archive = join(f.config.stateDir, `failed-${failed.day}.json`);
  assert.equal(existsSync(archive), false);
  assert.equal(f.chain.sendTxCount, 2);

  failed.result.structuredContent.receipt.refund = refund;
  writeFileSync(file, JSON.stringify(failed));
  const fetch = f.deps.fetch;
  f.change.expiredStatus = false;
  f.deps.fetch = (url, init) => {
    assert.ok(!String(url).endsWith(statusPath));
    return fetch(url, init);
  };
  const report = await runCheck(f.config, f.deps);
  assert.equal(report.ok, true);
  assert.notEqual(report.paymentTx, failed.signed.txHash);
  assert.equal(f.chain.sendTxCount, 4);
  assert.equal(JSON.parse(readFileSync(archive, "utf8")).failure, "run_failed");
});
