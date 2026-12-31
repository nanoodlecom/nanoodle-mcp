import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { hashBlock } from "nanocurrency";
import { runOperationalCheck, runScheduledOperationalCheck, finishOperationalReport, isMarketWorkerAlive } from "../scripts/operational-check.mjs";
import { deliverAlerts, EMBER, failureEvent } from "../scripts/near-alert.mjs";
import { NANO_GENESIS_HASH, NANO_GENESIS_REPLY, nanoAccountInfo } from "./fixtures/nano-protocol.mjs";
import { nearProtocol } from "./fixtures/near-fees.mjs";
import { rpcPeerSetId } from "../src/rpc-backoff.mjs";
import { parseNearSecretKey, USDC_CONTRACTS } from "../src/near/index.mjs";
import { signTransfer } from "../src/near/tx.mjs";
import { base58Encode } from "../src/near/base58.mjs";
import { nearFundingNeed, nearRefundClaims, nearRefundCosts } from "../src/near/funding.mjs";
import { SETTLED_NEAR_QUOTE_RETENTION_MS } from "../src/near/ledger.mjs";

const NOW = Date.parse("2026-11-17T01:00:00Z"), ID = "00000000-0000-0000-0000-000000000001";

function rawHistory(request, receive = null, height = 10) {
  const previous = "E".repeat(64);
  const history = [{ hash: request.head, type: "state", subtype: "change",
    height: String(height), confirmed: "true", previous: receive?.hash ?? previous }];
  if (receive) history.push({ height: String(height - 1), confirmed: "true", previous, ...receive });
  return { account: request.account, history, previous };
}

test("the readiness CLI reports preflight failure when run through a release symlink", t => {
  const root = mkdtempSync(join(tmpdir(), "operational-check-entry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = join(root, "current"), stateDir = join(root, "state");
  symlinkSync(fileURLToPath(new URL("..", import.meta.url)), selected, "junction");
  // No wallet configuration or inherited runtime flags. Preflight stops before networking.
  const invocationId = "a".repeat(32);
  const child = spawnSync(process.execPath, [join(selected, "scripts/operational-check.mjs")], {
    env: { OPERATIONAL_CHECK_STATE_DIR: stateDir, INVOCATION_ID: invocationId }, encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  const report = JSON.parse(readFileSync(join(stateDir, "latest.json"), "utf8"));
  assert.equal(report.ok, false);
  assert.equal(report.invocationId, invocationId);
  assert.equal(report.checks[0].code, "check-could-not-finish");
});

test("Market liveness follows the selected release and rejects a worker left behind by a switched symlink", async t => {
  const root = mkdtempSync(join(tmpdir(), "operational-market-release-")), children = [];
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }));
    rmSync(root, { recursive: true, force: true });
  });
  const old = join(root, "old"), next = join(root, "next"), current = join(root, "current");
  for (const dir of [old, next]) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin/nanoodle-mcp.mjs"), 'console.log("ready"); setInterval(() => {}, 1000);');
  }
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), host = hostname();
  const start = async directory => {
    const child = spawn(process.execPath, [join(directory, "bin/nanoodle-mcp.mjs")],
      { cwd: directory, env: {}, stdio: ["ignore", "pipe", "ignore"] });
    children.push(child);
    await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => assert.fail("Worker fixture exited early"))]);
    return { pid: child.pid, boot, host };
  };
  assert.equal(isMarketWorkerAlive(await start(old), old), true, "the legacy layout still works");
  symlinkSync(old, current);
  const original = await start(current);
  assert.equal(isMarketWorkerAlive(original, old), true);
  symlinkSync(next, current + ".new"); renameSync(current + ".new", current);
  assert.equal(isMarketWorkerAlive(original, next), false, "resolving argv alone would mistake the original worker for its replacement");
  assert.equal(isMarketWorkerAlive(await start(current), next), true);
  assert.throws(() => isMarketWorkerAlive({ ...original, boot: "foreign" }, next), /market-worker-lock-is-foreign/);
});

const SAVED_TOOLS = ["image-model-arena", "mix-the-references", "neon-shrine-duel", "photo-to-video", "sing"];
const toolsList = (deposit = "0.05") => [
  ...SAVED_TOOLS.map(name => ({ name, description: `Runs on NanoGPT — $${deposit} deposit per call, paid in Nano (XNO) — settles at actual model cost + 20%` })),
  ...["price_noodle", "run_noodle", "noodle_guide"].map(name => ({ name })),
];
const pricePreview = (asset) => ({
  pricing: { currency: "USD", estimatedCost: { usd: "0.01" }, likelyCharge: { usd: "0.012" }, deposit: { usd: "0.03" },
    safety: { ok: true }, unpriced: [] },
  ...(asset === "usdc" ? { usdc: { network: "mainnet", tokenContract: USDC_CONTRACTS.mainnet, decimals: 6, usdcUsd: "1" } }
    : { near: { network: "mainnet", rate: { nearUsd: "3" }, likelyChargeNear: "0.004", depositNear: "0.01" } }),
});

function fixture(override = () => null) {
  const calls = [], stateDir = mkdtempSync(join(tmpdir(), "operational-check-"));
  const config = { stateDir, outDir: "/state", marketStateDir: "/jobs", network: "mainnet", merchant: "nanoodle.near", nearPublicKey: "ed25519:public",
    nanoAddress: NANO_GENESIS_REPLY.contents.account, nanoRpcUrls: ["https://nano-0.example", "https://nano-1.example"], nearRpcUrls: ["https://near-0.example", "https://near-1.example"],
    site: "https://site.example", nanoSite: "https://nano-site.example", marketUrl: "https://market.example", nanoGptBase: "https://models.example",
    agents: [{ handle: "nanoodle-image", tokenFile: "/private-token", defaultWorkflow: { graph: { v: 1, nodes: [], links: [] }, inputName: "Idea" } }] };
  const states = {
    "/state/gate-state.json": { v: 2, quotes: [], owed: [] },
    "/state/funding-health.json": { v: 1, checkedAt: new Date(NOW).toISOString(), ok: true, enforced: true, protectTransfers: true,
      writerProtection: { enforced: true, requiredState: true },
      balanceRaw: String(10n * 10n ** 30n), liabilitiesRaw: "100", reservedRaw: "200", activeRuns: 0, oldestStartedAt: null,
      nanoRpc: { enforced: true, configuredPeers: 2, minimumPeers: 2, networkPeers: 2, readablePeers: 2, lastReadAt: NOW,
        checkpoint: { v: 1, networkGenesis: NANO_GENESIS_HASH, account: config.nanoAddress,
          head: { hash: "A".repeat(64), blockCount: "10" }, confirmed: { hash: "A".repeat(64), blockCount: "10" } } } },
    "/state/near-state.json": { v: 1, network: "mainnet", merchant: "nanoodle.near", quotes: {}, refunds: {}, payouts: {} },
    "/jobs/nanoodle-image/market-state.json": { v: 1, assignments: {} },
    "/jobs/nanoodle-image/worker.lock": { pid: 1 },
  };
  const deps = {
    now: () => NOW, readJson: path => states[path], readText: () => "SYNTHETIC_PRIVATE_TOKEN",
    statfs: () => ({ bavail: 1e6, blocks: 2e6, bsize: 4096, ffree: 1e6 }),
    isWorkerAlive: () => true,
    probeStateWrite: () => {},
    unitState: unit => unit.endsWith(".timer") ? { ActiveState: "active", UnitFileState: "enabled", LastTriggerUSec: "@" + String(NOW / 1000) } : { ActiveState: "inactive", Result: "success" },
    computePrice: async () => ({ safety: { ok: true }, pricing: { estimatedCostUsd: 0.01, likelyChargeUsd: 0.012 } }),
    fetch: async (input, init = {}) => {
      const url = new URL(input), body = init.body ? JSON.parse(init.body) : null;
      const call = { url, init, body }; calls.push(call);
      assert.equal(init.redirect, "error"); assert.ok(init.signal);
      const replaced = override(call, config, states); if (replaced) return replaced;
      const json = result => Response.json(body?.jsonrpc ? { jsonrpc: "2.0", id: body.id, result } : result);
      if (/^nano-\d/.test(url.hostname)) {
        if (body.action === "block_info") return json(NANO_GENESIS_REPLY);
        if (body.action === "account_history") {
          assert.equal(body.raw, "true");
          return json(rawHistory(body));
        }
        if (body.action === "receivable") return json({ blocks: "" });
        assert.equal(body.action, "account_info");
        return json(nanoAccountInfo({ frontier: "A".repeat(64), balance: "10000000000000000000000000000000" }));
      }
      if (url.hostname.startsWith("near-")) {
        if (body.method === "status") return json({ chain_id: "mainnet", sync_info: { syncing: false } });
        if (body.method === "block") return json({ header: { height: 100, hash: "same-block", timestamp_nanosec: String(BigInt(NOW) * 1_000_000n) } });
        if (body.method === "gas_price") return json({ gas_price: "100000000" });
        if (body.method === "EXPERIMENTAL_protocol_config") {
          return json(nearProtocol({ chainId: "mainnet" }));
        }
        if (body.method === "query") {
          const at = { block_height: 100, block_hash: "same-block" };
          if (body.params.request_type === "view_access_key") return json({ permission: "FullAccess", nonce: 100, ...at });
          if (body.params.request_type === "view_account") return json({ amount: "1000000000000000000000000", storage_usage: 500, ...at });
          if (body.params.request_type === "call_function") {
            const results = { ft_metadata: { spec: "ft-1.0.0", symbol: "USDC", decimals: 6 }, storage_balance_of: { total: "1" }, ft_balance_of: "1000000" };
            assert.ok(body.params.method_name in results);
            return json({ result: [...Buffer.from(JSON.stringify(results[body.params.method_name]))], ...at });
          }
        }
        assert.fail("Unexpected NEAR RPC: " + body.method);
      }
      if (url.hostname === "site.example" || url.hostname === "nano-site.example") {
        if (url.pathname === "/rates") return json({ quoting: true, nearUsd: "3", xnoUsd: "1", sources: Object.fromEntries(["nearUsd", "xnoUsd"].map(name => [name, { usable: true, live: true, at: new Date(NOW).toISOString() }])) });
        if (url.pathname === "/rates/nano") return json({ usable: true, source: "nanogpt-x402", xnoUsd: 1, observedAt: new Date(NOW).toISOString() });
        if (url.pathname === "/near/health") return json({ active: true, network: "mainnet", merchant: "nanoodle.near",
          funding: { enforced: true, ok: true, checkedAt: NOW, canQuoteNear: true, canQuoteUsdc: true }, watcher: { listening: true, lastScanAt: new Date(NOW).toISOString(), height: 100, backfilling: false } });
        const near = url.hostname === "site.example";
        const unissued = near ? "/nq_operational_probe_unissued" : "/pay_operational_probe_unissued";
        const prefix = near ? "/near" : "/x402";
        if (url.pathname.endsWith(unissued)) {
          assert.equal(init.method || "GET", "GET");
          assert.equal(body, null);
          const missing = { status: "unknown", done: true, next: "Ask for a fresh quote." };
          if (url.pathname.startsWith("/pay/")) return new Response("<h1>Unknown or expired payment</h1>", { status: 404, headers: { "content-type": "text/html" } });
          if (url.pathname.startsWith(prefix + "/status/")) {
            assert.equal(url.searchParams.get("wait"), "1");
            return Response.json(missing, { status: near ? 404 : 200 });
          }
          if (url.pathname.startsWith(prefix + "/watch/")) {
            assert.equal(url.searchParams.get("run"), near ? "1" : null);
            return new Response(`event: status\ndata: ${JSON.stringify(missing)}\n\n`, { headers: { "content-type": "text/event-stream" } });
          }
          if (url.pathname.startsWith("/near/result/")) return Response.json({ error: "Unknown or expired payment" }, { status: 404 });
        }
        if (/^\/(?:graph|examples)\//.test(url.pathname)) {
          assert.equal(init.method || "GET", "GET");
          const name = url.pathname.split("/")[2].slice(0, -5);
          return json({ v: 1, name, nodes: [{ id: "input", type: "text", fields: { text: "sample" } }], links: [] });
        }
        if (body.method === "initialize") return json({ serverInfo: { name: "nanoodle" } });
        if (body.method === "tools/list") return json({ tools: toolsList() });
        assert.equal(body.method, "tools/call"); assert.equal(body.params.name, "price_noodle", "never execute a paid tool or request a deposit");
        return json({ structuredContent: pricePreview(body.params.arguments._pay_with) });
      }
      if (url.hostname === "market.example") {
        assert.equal(init.method || "GET", "GET", "Market probes never mutate jobs/listings");
        if (url.pathname === "/v1/platform/config") return json({ platform_fee_bps: 500 });
        if (url.pathname === "/v1/agents/me/assignments") {
          assert.equal(init.headers.authorization, "Bearer SYNTHETIC_PRIVATE_TOKEN");
          return json({ assignments: [], ignored_private_content: "PRIVATE_BUYER_TEXT" });
        }
        if (url.pathname === "/v1/agents/nanoodle-image") return json({ agent_id: ID, handle: "nanoodle-image" });
        if (url.pathname === `/v1/agents/${ID}/pricing-plans`) return json([{ is_default: true, price_amount: "1.00", listing_status: "live" }]);
      }
      assert.fail(`Unexpected request ${url.hostname}${url.pathname}`);
    },
  };
  return { config, deps, calls, states };
}

function useApiProvider(f) {
  f.config.providerUsesWallet = false;
  Object.assign(f.states["/state/funding-health.json"], { enforced: false, creatorReservations: true });
}

function bindFixturePayments(ledger, ...ids) {
  ledger.consumedTx ??= {};
  for (const id of ids) {
    const hash = "fixture-payment-" + id;
    ledger.quotes[id].payTx = hash;
    ledger.consumedTx[hash] = id;
  }
}

test("two recent paid workflow failures warn while checkout lanes stay open", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const state = f.states["/state/gate-state.json"];
  const quote = { status: "refunded", amountRaw: "10", paidAt: NOW - 2000, completedAt: NOW - 1000,
    createdAt: NOW - 5000, expiresAt: NOW + 60_000, error: "PRIVATE_WORKFLOW_ERROR" };
  state.quotes.push({ ...quote, id: "private-workflow-one" });
  const stage = report => report.checks.find(c => c.stage === "paid-workflow-execution");
  let report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(stage(report), { stage: "paid-workflow-execution", ok: true,
    failures: { nano: 1, near: 0, usdc: 0, market: 0 } });

  f.states["/jobs/nanoodle-image/market-state.json"].assignments["private-workflow-two"] = {
    phase: "declined", outcome: "run_failed", runStartedAt: NOW - 3000, runFinishedAt: NOW - 500,
    run: { error: "PRIVATE_WORKFLOW_ERROR" },
  };
  report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(stage(report), { stage: "paid-workflow-execution", ok: false,
    failures: { nano: 1, near: 0, usdc: 0, market: 1 }, code: "paid-workflow-failures-repeated", domains: [] });
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_WORKFLOW_ERROR|private-workflow-/);

  state.quotes.pop();
  report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(stage(report), { stage: "paid-workflow-execution", ok: false,
    failures: { nano: 0, near: 0, usdc: 0, market: 1 }, code: "market-paid-workflow-failed", domains: [] });
  assert.equal(report.admission.market, true);
});

test("the exact-1 advisories are listed only once the NEAR ledger has sold on exact-1 terms", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const exactStages = report => report.checks.filter(c => c.stage.startsWith("near-exact-"));
  // A deposit-1 server (NANOODLE_SALE_TERMS never set): its report has no new entries.
  let report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(exactStages(report), []);
  assert.ok(report.checks.some(c => c.stage === "paid-workflow-execution"));
  // The first exact-1 quote marks the ledger (near-gate.mjs SALE_TERMS_SEEN): from then on both are listed.
  const near = f.states["/state/near-state.json"];
  near.meta = { saleTermsSeen: "exact-1" };
  report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(exactStages(report), [
    { stage: "near-exact-estimator", ok: true, overruns: 0, limitStops: 0 },
    { stage: "near-exact-failed-partial", ok: true, payers: 0 },
  ]);
  // An exact-1 record alone (a ledger whose meta was lost) counts too.
  delete near.meta;
  near.quotes["exact-one"] = { status: "expired", terms: "exact-1", createdAt: NOW - 5000, expiresAt: NOW - 1000 };
  report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(exactStages(report).map(c => c.stage), ["near-exact-estimator", "near-exact-failed-partial"]);
});

test("a Lightning-only chat provider makes wallet-funded Market listings unready", async t => {
  let schemes = ["lightning-l402"];
  const f = fixture(({ url, init }) => {
    if (url.href !== "https://models.example/api/v1/x402/endpoints") return null;
    assert.equal(init.method || "GET", "GET");
    assert.ok(!new Headers(init.headers).has("x-api-key"));
    return Response.json({ data: [{ endpoint: "/api/v1/chat/completions", supported: true, schemes }] });
  });
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.config.agents[0].defaultWorkflow.graph.nodes.push({ id: "prompt", type: "llm" });
  let report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: false });
  assert.equal(report.checks.find(c => c.stage === "market-provider-chat-payment").code, "market-provider-chat-nano-unavailable");
  schemes = ["nano", "lightning-l402"];
  report = await runOperationalCheck(f.config, f.deps);
  assert.ok(report.admission.market);
});

test("Market key credit covers the listed workflow separately from direct MCP wallet funding", async t => {
  const secret = "TEST_MARKET_PROVIDER_KEY";
  let status = 200, spendable;
  const f = fixture(({ url, init }) => {
    if (new Headers(init.headers).get("x-api-key") !== secret) return null;
    assert.equal(url.href, "https://models.example/api/check-balance");
    assert.equal(init.method, "POST");
    return Response.json({ usd_balance: "1.00", usd_spendable_balance: spendable, nano_balance: "0" }, { status });
  });
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.config.marketProviderKeyFile = "/keys/market";
  const readText = f.deps.readText;
  f.deps.readText = path => path === f.config.marketProviderKeyFile ? secret : readText(path);
  const run = () => runOperationalCheck(f.config, f.deps);
  let report = await run();
  assert.ok(report.ok);
  assert.equal(report.checks.some(c => c.stage === "market-paid-run-funding"), false);
  assert.ok(report.checks.some(c => c.stage === "nano-paid-run-funding" && c.ok));
  spendable = "0.001";
  report = await run();
  assert.equal(report.checks.find(c => c.stage === "workflow-price-nanoodle-image").code, "market-provider-credit-insufficient");
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: false });
  status = 401;
  report = await run();
  assert.equal(report.checks.find(c => c.stage === "market-provider-credit").code, "http-401");
  assert.ok(!JSON.stringify(report).includes(secret));
});

test("operational probes cover live readiness with no inference, signing or Market mutation and a redacted report", async () => {
  const f = fixture(), before = JSON.stringify(f.states);
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(report.ok, true); assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.ok(report.checks.some(c => c.stage === "nano-liquidity")); assert.ok(report.checks.some(c => c.stage === "usdc-liquidity"));
  assert.ok(report.checks.some(c => c.stage === "workflow-price-nanoodle-image"));
  assert.ok(report.checks.some(c => c.stage === "runtime-funding" && c.ok));
  for (const stage of ["nano-payment-page", "nano-payment-status-route", "nano-payment-event-stream",
    "near-payment-page", "near-payment-status-route", "near-payment-event-stream", "near-payment-result-route"]) {
    assert.ok(report.checks.some(c => c.stage === stage && c.ok));
  }
  const saved = report.checks.filter(c => c.stage.startsWith("saved-workflow-"));
  // Nano: four shared workflows and the deposit-only one. NEAR and USDC: the four shared and the template.
  assert.equal(saved.length, 15);
  assert.ok(saved.every(c => c.ok));
  assert.equal(f.calls.filter(c => c.url.hostname === "nano-site.example" && c.url.pathname.startsWith("/graph/")).length, 5);
  assert.equal(f.calls.filter(c => c.url.hostname === "site.example" && c.url.pathname.startsWith("/graph/")).length, 4);
  const file = join(f.config.stateDir, "latest.json"), text = readFileSync(file, "utf8");
  assert.doesNotMatch(text, /SYNTHETIC|PRIVATE_BUYER|public|ed25519|assignment|account_id/);
  assert.equal(statSync(file).mode & 0o777, 0o644); assert.equal(JSON.stringify(f.states), before);
});

test("the scheduled check alerts when the payment stream stops returning a terminal status frame", async t => {
  for (const [rail, path, domains, done] of [
    ["near", "/near/watch/", ["near", "usdc"], false],
    ["nano", "/x402/watch/", ["nano"], false],
    ["nano", "/x402/watch/", ["nano"], true],
  ]) {
    const frame = { status: "unknown", done, private: "PRIVATE_BODY" };
    const f = fixture(({ url }) => url.pathname.startsWith(path)
      ? new Response(`event: status\ndata: ${JSON.stringify(frame)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    assert.deepEqual(report.checks.filter(c => !c.ok), [{ stage: `${rail}-payment-event-stream`, ok: false,
      code: `${rail}-payment-stream-response-invalid`, domains }]);
    assert.deepEqual(report.admission, { nano: rail !== "nano", near: rail !== "near", usdc: rail !== "near", market: true });
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_BODY/);
  }
});

test("the Nano checkout probe expects the existing unknown-payment status contract", async t => {
  const f = fixture(({ url }) => url.pathname.startsWith("/x402/status/")
    ? Response.json({ status: "unknown", done: true, next: "Ask for a fresh quote." }, { status: 404 })
    : null);
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.filter(c => !c.ok), [{ stage: "nano-payment-status-route", ok: false,
    code: "nano-payment-status-response-invalid", domains: ["nano"] }]);
  assert.deepEqual(report.admission, { nano: false, near: true, usdc: true, market: true });
});

test("the scheduled check flags a late Nano deposit that lacks a refund record on a legacy writer", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.states["/state/gate-state.json"].quotes.push({ id: "private-nano-quote", status: "expired", payHash: "private-nano-hash",
    expiresAt: NOW - 1_000_001, paidAt: NOW - 1_000_000, amountRaw: "2000" });
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.find(c => c.stage === "nano-late-refund-intent-unknown"), { stage: "nano-late-refund-intent-unknown",
    ok: false, code: "nano-late-refund-intent-unknown", domains: [] });
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /private-nano-/);
});

test("the scheduled check detects legacy send debt and a Nano block claimed by two obligations", async t => {
  const f = fixture(), hash = "A".repeat(64);
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.states["/state/gate-state.json"].owed.push(
    { amountRaw: "10", event: "refund", fields: { paymentId: "private-fixture-legacy" }, createdAt: NOW },
    { amountRaw: "10", event: "change", fields: { paymentId: "private-fixture-quote" }, createdAt: NOW, journaled: true, prepared: { hash } },
  );
  f.states["/state/near-state.json"].payouts = { fixture: { paymentId: "private-fixture-creator", amountRaw: "10", status: "sent", txHash: hash } };
  const report = await runOperationalCheck(f.config, f.deps);
  for (const stage of ["nano-settlement-legacy-unverified", "nano-settlement-duplicate-block"]) {
    assert.deepEqual(report.checks.find(c => c.stage === stage), { stage, ok: false, code: stage, domains: [] });
  }
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /private-fixture-|AAAAAAA/);
});

test("Nano checkout detects stale coverage only while a quote has been waiting", async t => {
  for (const [scenario, coveredAt, waiting, createdAt, code] of [
    ["current", NOW - 120_000, true, NOW - 180_000, undefined],
    ["stale", NOW - 120_001, true, NOW - 180_000, "nano-payment-coverage-stale"],
    ["missing", null, true, NOW - 180_000, "nano-payment-coverage-stale"],
    ["future", NOW + 31_000, true, NOW - 180_000, "nano-payment-coverage-invalid"],
    ["idle", NOW - 600_000, false, NOW - 180_000, undefined],
    ["recent quote", null, true, NOW - 119_999, undefined],
  ]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const ledger = f.states["/state/gate-state.json"];
    ledger.historyScan = { through: null, coveredAt, backfill: null };
    if (waiting) ledger.quotes.push({ id: "private-watched-quote", status: "pending", amountRaw: "50000000000000000000000",
      createdAt, expiresAt: NOW + 600_000 });
    const report = await runOperationalCheck(f.config, f.deps);
    const probe = report.checks.find(c => c.stage === "nano-payment-scan-progress");
    assert.equal(probe?.ok, code === undefined, scenario);
    assert.equal(probe?.code, code, scenario);
    assert.deepEqual(report.admission, { nano: code === undefined, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /private-watched-quote|coveredAt/);
  }
});

test("stale Nano coverage distinguishes a moving history cursor from a stalled one while keeping admission closed", async t => {
  for (const [scenario, advancedAt, expected] of [
    ["advancing", NOW - 63_000, "nano-history-backfill-in-progress"],
    ["at the grace limit", NOW - 120_000, "nano-history-backfill-in-progress"],
    ["stalled", NOW - 120_001, "nano-history-backfill-stalled"],
    ["impossible future progress", NOW + 30_001, "nano-payment-coverage-invalid"],
    ["legacy cursor", undefined, "nano-payment-coverage-stale"],
  ]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const ledger = f.states["/state/gate-state.json"];
    ledger.historyScan = { through: "C".repeat(64), coveredAt: NOW - 600_000, backfill: {
      newest: "A".repeat(64), next: "B".repeat(64), startedAt: NOW - 500_000, fullReceivableWindow: false, quotaDeferred: true,
      ...(advancedAt !== undefined && { advancedAt, nextHeight: "100" }),
    } };
    ledger.quotes.push({ id: "private-backfill-quote", status: "pending", createdAt: NOW - 500_000,
      expiresAt: NOW + 600_000, amountRaw: "50000000000000000000000" });
    const report = await runOperationalCheck(f.config, f.deps);
    const probe = report.checks.find(c => c.stage === "nano-payment-scan-progress");
    assert.deepEqual(probe, { stage: "nano-payment-scan-progress", ok: false, code: expected, domains: ["nano"] }, scenario);
    assert.deepEqual(report.admission, { nano: false, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /private-backfill-quote|advancedAt|nextHeight|BBBBBBBB/);
  }
});

test("a legacy Nano writer alerts on an aged confirmed matching transfer missing from its ledger", async t => {
  const account = NANO_GENESIS_REPLY.contents.account;
  const sender = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
  const amount = "50000000000000000000123";
  const block = { type: "state", account: sender, representative: sender, balance: "10000000000000000000000000000000",
    previous: "C".repeat(64), link: NANO_GENESIS_REPLY.contents.source };
  const hash = hashBlock(block), receiveHash = "D".repeat(64);
  for (const scenario of ["receivable", "already-pocketed", "fresh", "old", "unconfirmed", "fallback",
    "recorded-during-read", "known-receive-alias", "observation-unavailable"]) {
    const f = fixture(({ url, body }, _config, states) => {
      if (!/^nano-\d/.test(url.hostname)) return null;
      if (body?.action === "account_info") return Response.json(nanoAccountInfo({
        frontier: "A".repeat(64), balance: "10000000000000000000000000000000", pending: scenario === "already-pocketed" ? "0" : amount,
      }));
      if (!["receivable", "account_history", "block_info"].includes(body?.action)) return null;
      if (body.action !== "block_info") assert.equal(body.account, account);
      if (body.action === "receivable") {
        assert.equal(body.include_only_confirmed, "true");
        return Response.json({ blocks: scenario === "already-pocketed" ? {} : { [hash]: { amount, source: sender } } });
      }
      if (body.action === "account_history") {
        assert.equal(body.raw, "true");
        if (scenario === "observation-unavailable" || (scenario === "fallback" && url.hostname === "nano-0.example")) {
          return new Response(null, { status: 503 });
        }
        const receive = ["already-pocketed", "known-receive-alias"].includes(scenario) ? {
          type: "state", subtype: "receive", hash: receiveHash, link: hash, amount, account: sender,
        } : null;
        return Response.json(rawHistory(body, receive));
      }
      if (body.hash !== hash) return null;
      if (scenario === "recorded-during-read") Object.assign(states["/state/gate-state.json"].quotes[0], { status: "paid", payHash: hash });
      const at = NOW - (scenario === "fresh" ? 60_000 : scenario === "old" ? 600_000 : 180_000);
      return Response.json({ confirmed: scenario !== "unconfirmed", subtype: "send", amount,
        local_timestamp: String(at / 1000), contents: block });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const expired = scenario === "already-pocketed";
    const ledger = f.states["/state/gate-state.json"];
    ledger.quotes.push({ id: "private-watched-quote", status: expired ? "expired" : "pending",
      amountRaw: "50000000000000000000000", createdAt: NOW - 300_000, expiresAt: NOW + (expired ? -60_000 : 600_000) });
    if (scenario === "known-receive-alias") ledger.quotes.push({ id: "recorded", status: "paid", settled: true,
      amountRaw: "40000000000000000000000", payHash: receiveHash });
    const report = await runOperationalCheck(f.config, f.deps);
    const missed = ["receivable", "already-pocketed", "fallback"].includes(scenario);
    const probe = report.checks.find(c => c.stage === "nano-payment-scan-progress");
    assert.equal(probe?.ok, !missed, scenario);
    assert.equal(probe?.code, missed ? "nano-confirmed-payment-unrecorded" : undefined, scenario);
    assert.deepEqual(report.admission, { nano: !missed && scenario !== "observation-unavailable", near: true, usdc: true, market: true }, scenario);
    if (scenario === "observation-unavailable") assert.deepEqual(report.checks.find(c => c.stage === "nano-legacy-payment-observation"),
      { stage: "nano-legacy-payment-observation", ok: false, code: "http-503", domains: [] });
    assert.doesNotMatch(JSON.stringify(report), /private-watched-quote|50000000000000000000123/);
    assert.ok(!JSON.stringify(report).includes(hash));
    if (scenario === "known-receive-alias") assert.ok(!f.calls.some(c => c.body?.hash === hash));
  }
});

test("the scheduled check detects overdue Nano execution and unverified legacy execution without inference", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.states["/state/gate-state.json"].quotes.push(
    { id: "private-exec-overdue", amountRaw: "10", status: "consumed", runDeadlineAt: NOW - 300_001 },
    { id: "private-exec-legacy", amountRaw: "10", status: "paid", executionNeedsReconciliation: true },
    { id: "private-exec-ready", amountRaw: "10", status: "paid", runDeadlineAt: null, paidAt: NOW },
  );
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.filter(c => c.stage.startsWith("nano-execution-")).map(({ stage, ok, code }) => ({ stage, ok, code })), [
    { stage: "nano-execution-legacy-unverified", ok: false, code: "nano-execution-legacy-unverified" },
    { stage: "nano-execution-overdue", ok: false, code: "nano-execution-overdue" },
  ]);
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /private-exec-/);
});

test("the scheduled check reserves incomplete Nano settlements and flags their evidence without inference", async t => {
  const f = fixture(), source = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.states["/state/gate-state.json"].quotes.push({
    id: "private-payment-proof", status: "paid", settled: true, runDeadlineAt: NOW,
    amountRaw: "100", source, settleReceipt: { author: false, authorAddress: null, change: "70", take: "0" },
    transferReceipts: { change: { to: source, amountRaw: "40", hash: "A".repeat(64) } },
  }, {
    id: "private-refund-proof", status: "refunded", refundExpected: true, amountRaw: "50", source,
  });
  const report = await runOperationalCheck(f.config, f.deps);
  for (const stage of ["nano-settlement-intent-missing", "nano-settlement-evidence-mismatch"]) {
    assert.deepEqual(report.checks.find(c => c.stage === stage), { stage, ok: false, code: stage, domains: [] });
  }
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /private-payment-proof|private-refund-proof|AAAAAAA|nano_3t6k35/);
});

test("the scheduled check detects NEAR, USDC and Market settlement mismatches without inference", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const state = f.states["/state/near-state.json"];
  state.quotes = { privateJob: { id: "private-near-job", status: "settled", payer: "private.testnet",
    asset: "usdc", tokenContract: f.config.usdcToken, refundId: "private-refund",
    settlement: { refundYocto: "70", authorPayout: { amountRaw: "30", to: "private-author" } } } };
  state.refunds = { refund: { id: "private-refund", paymentId: "private-near-job", status: "sent",
    asset: "near", amountYocto: "10", to: "private.testnet", txHash: "private-transaction" },
    previous: { id: "private-previous-refund", paymentId: "private-old-job", status: "sent",
      amountYocto: "10", supersededTxHashes: ["private-transaction"] } };
  const signer = parseNearSecretKey(`ed25519:${base58Encode(Buffer.alloc(32, 38))}`);
  const proof = signTransfer({ signer, signerId: f.config.merchant, receiverId: "private-actual.testnet", nonce: 17n,
    blockHash: base58Encode(Buffer.alloc(32, 39)), amountYocto: 20n });
  state.refunds.invalidProof = { id: "private-proof", paymentId: "private-old-proof", status: "sent",
    amountYocto: "20", to: "private-recorded.testnet", ...proof };
  state.payouts = { near: { paymentId: "private-near-job", status: "sent", amountRaw: "15", to: "private-author" },
    market: { paymentId: "market_private-market-job", status: "sent", amountRaw: "15", to: "wrong-author" } };
  const marketFile = Object.keys(f.states).find(path => path.endsWith("/market-state.json"));
  f.states[marketFile].assignments = { job: { id: "private-market-job", phase: "submitted",
    creator: { status: "queued", author: "private-author", amountRaw: "30" } } };
  bindFixturePayments(state, "privateJob");
  const report = await runOperationalCheck(f.config, f.deps);
  for (const stage of ["near-refund-evidence-mismatch", "creator-payout-evidence-mismatch", "near-refund-duplicate-transaction",
    "near-refund-signed-terms-mismatch"]) {
    assert.deepEqual(report.checks.find(c => c.stage === stage), { stage, ok: false, code: stage, domains: [] });
  }
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /private-near-job|private-refund|private-market-job|private\.testnet|private-author|wrong-author|private-transaction/);
  assert.doesNotMatch(JSON.stringify(report), /private-actual|private-recorded|private-proof/);
  assert.ok(!JSON.stringify(report).includes(proof.signedTxBase64));
  assert.ok(!JSON.stringify(report).includes(proof.txHash));
});

test("the VPS monitor reports backup capture and export age without closing payment admission", async t => {
  const f = fixture(), date = at => new Date(at).toISOString();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.config.backupExportReport = "/backup-health/latest.json";
  const proof = { v: 1, capturedAt: date(NOW - 27 * 3600_000), verifiedAt: date(NOW - 3 * 3600_000),
    path: "private-archive-path" };
  f.states[f.config.backupExportReport] = proof;
  const report = await runOperationalCheck(f.config, f.deps);
  for (const [stage, code] of [["backup-export-freshness", "backup-export-overdue"], ["backup-capture-freshness", "backup-capture-overdue"]]) {
    assert.deepEqual(report.checks.find(c => c.stage === stage), { stage, ok: false, code, domains: [] });
  }
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /private-archive-path|\/backup-health|2026-11-1[56]T/);
  const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: ID.replaceAll("-", ""),
    MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" },
    { ...report, invocationId: ID.replaceAll("-", "") }, NOW);
  assert.match(alert.text, /backup-capture-overdue/);
  assert.match(alert.text, /backup-export-overdue/);
  assert.doesNotMatch(alert.text, /private-archive-path/);

  proof.verifiedAt = date(NOW - 60_000);
  const currentExport = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(currentExport.checks.find(c => c.stage === "backup-export-freshness"), { stage: "backup-export-freshness", ok: true });
  assert.equal(currentExport.checks.find(c => c.stage === "backup-capture-freshness").code, "backup-capture-overdue");
  proof.verifiedAt = date(NOW + 60_000);
  const future = await runOperationalCheck(f.config, f.deps);
  assert.equal(future.checks.find(c => c.stage === "backup-export-proof").code, "backup-export-proof-invalid");
  const read = f.deps.readJson;
  f.deps.readJson = path => {
    if (path === f.config.backupExportReport) throw Error("backup report unavailable");
    return read(path);
  };
  const missing = await runOperationalCheck(f.config, f.deps);
  assert.equal(missing.checks.find(c => c.stage === "backup-export-proof").code, "backup-export-proof-unavailable");
});

test("an up-to-date VPS export cannot hide a missing or stale offsite verification", async t => {
  const f = fixture(), date = at => new Date(at).toISOString();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.config.backupExportReport = "/backup-export/latest.json";
  f.config.backupCopyReport = "/backup-copy/latest.json";
  const local = { v: 1, capturedAt: date(NOW - 4 * 3600_000), verifiedAt: date(NOW - 60_000) };
  const copy = { ...local, verifiedAt: date(NOW - 2 * 3600_000 - 1), archive: "private-offsite-path" };
  f.states[f.config.backupExportReport] = local;
  f.states[f.config.backupCopyReport] = copy;
  const report = await runOperationalCheck(f.config, f.deps);
  assert.ok(report.checks.find(c => c.stage === "backup-export-freshness")?.ok);
  assert.deepEqual(report.checks.find(c => c.stage === "backup-copy-freshness"),
    { stage: "backup-copy-freshness", ok: false, code: "backup-copy-overdue", domains: [] });
  assert.equal(report.checks.find(c => c.stage === "backup-copy-generation")?.code, "backup-copy-generation-unavailable");
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: ID.replaceAll("-", ""),
    MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" },
  { ...report, invocationId: ID.replaceAll("-", "") }, NOW);
  assert.match(alert.text, /backup-copy-overdue/);
  assert.doesNotMatch(JSON.stringify([report, alert]), /private-offsite-path|\/backup-copy/);

  copy.verifiedAt = date(NOW - 2 * 3600_000);
  assert.ok((await runOperationalCheck(f.config, f.deps)).checks.find(c => c.stage === "backup-copy-freshness")?.ok);
  copy.capturedAt = date(NOW);
  assert.equal((await runOperationalCheck(f.config, f.deps)).checks.find(c => c.stage === "backup-copy-proof")?.code,
    "backup-copy-proof-invalid");
  const read = f.deps.readJson;
  f.deps.readJson = path => {
    if (path === f.config.backupCopyReport) throw Error("backup copy receipt missing");
    return read(path);
  };
  assert.equal((await runOperationalCheck(f.config, f.deps)).checks.find(c => c.stage === "backup-copy-proof")?.code,
    "backup-copy-proof-unavailable");
});

test("fresh backup receipts must cover the newest published ciphertext after the replication window", async t => {
  const f = fixture(), date = at => new Date(at).toISOString();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.config.backupExportReport = "/backup-export/latest.json";
  f.config.backupCopyReport = "/backup-copy/latest.json";
  const capturedAt = date(NOW - 3_600_000), generation = "a".repeat(64), oldGeneration = "b".repeat(64);
  const backup = { v: 1, capturedAt, generation, verifiedAt: date(NOW - 60_000),
    publishedAt: date(NOW - 15 * 60_000) };
  const copy = { v: 1, capturedAt, generation: oldGeneration, verifiedAt: date(NOW - 60_000) };
  f.states[f.config.backupExportReport] = backup;
  f.states[f.config.backupCopyReport] = copy;
  const get = (report, stage) => report.checks.find(c => c.stage === stage);

  const pending = await runOperationalCheck(f.config, f.deps);
  assert.ok(get(pending, "backup-copy-generation-pending")?.ok);
  assert.equal(get(pending, "backup-copy-generation"), undefined);
  backup.publishedAt = date(NOW - 15 * 60_000 - 1);
  const overdue = await runOperationalCheck(f.config, f.deps);
  assert.ok(get(overdue, "backup-export-freshness")?.ok);
  assert.ok(get(overdue, "backup-copy-freshness")?.ok);
  assert.deepEqual(get(overdue, "backup-copy-generation"), {
    stage: "backup-copy-generation", ok: false, code: "backup-copy-generation-overdue", domains: [],
  });
  assert.deepEqual(overdue.admission, { nano: true, near: true, usdc: true, market: true });
  const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: ID.replaceAll("-", ""),
    MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" },
    { ...overdue, invocationId: ID.replaceAll("-", "") }, NOW);
  assert.match(alert.text, /backup-copy-generation-overdue/);
  assert.ok(!JSON.stringify([overdue, alert]).includes(generation));
  assert.ok(!JSON.stringify([overdue, alert]).includes(oldGeneration));

  copy.capturedAt = date(NOW - 25_000);
  copy.verifiedAt = date(NOW - 10_000);
  assert.ok(get(await runOperationalCheck(f.config, f.deps), "backup-copy-generation-pending")?.ok);
  copy.generation = generation;
  assert.equal(get(await runOperationalCheck(f.config, f.deps), "backup-copy-generation")?.code,
    "backup-copy-generation-inconsistent");
  copy.capturedAt = capturedAt;
  assert.ok(get(await runOperationalCheck(f.config, f.deps), "backup-copy-generation")?.ok);

  delete backup.publishedAt;
  assert.equal(get(await runOperationalCheck(f.config, f.deps), "backup-export-proof")?.code, "backup-export-proof-invalid");
  copy.generation = "malformed";
  assert.equal(get(await runOperationalCheck(f.config, f.deps), "backup-copy-proof")?.code, "backup-copy-proof-invalid");
});

test("the scheduled disk probe verifies a complete commit and refuses a state directory it cannot synchronize", async t => {
  const f = fixture(), tmp = mkdtempSync(join(tmpdir(), "operational-durable-write-"));
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const actual = join(tmp, "actual"), alias = join(tmp, "alias");
  mkdirSync(actual);
  symlinkSync(actual, alias, "dir");
  const previousRead = f.deps.readJson, standard = f.config.outDir;
  delete f.deps.probeStateWrite;
  const check = async outDir => {
    f.config.outDir = outDir;
    f.deps.readJson = path => previousRead(path.startsWith(outDir + "/") ? standard + path.slice(outDir.length) : path);
    const report = await runOperationalCheck(f.config, f.deps);
    return report.checks.find(c => c.stage === "state-writable");
  };
  assert.deepEqual(await check(actual), { stage: "state-writable", ok: true });
  assert.deepEqual(await check(alias), { stage: "state-writable", ok: false, code: "state-disk-write-failed", domains: ["nano", "near", "usdc", "market"] });
  assert.deepEqual(readdirSync(actual), []);
});

test("saved workflow probes flag thin Nano deposits, invalid USDC previews and missing templates independently", async () => {
  const f = fixture(({ url, body }) => {
    const rpc = result => Response.json({ jsonrpc: "2.0", id: body.id, result });
    if (url.hostname === "nano-site.example" && body?.method === "tools/list") {
      const tools = toolsList();
      tools.find(t => t.name === "sing").description = toolsList("0.01").find(t => t.name === "sing").description;
      return rpc({ tools });
    }
    if (url.hostname === "site.example" && url.pathname === "/examples/idea-to-3d-model.json") {
      return new Response("private-example-error", { status: 404 });
    }
    const args = body?.params?.arguments;
    if (url.hostname === "site.example" && args?.graph?.name === "sing" && args._pay_with === "usdc") {
      const preview = pricePreview("usdc");
      delete preview.usdc;
      return rpc({ structuredContent: preview });
    }
    return null;
  });
  try {
    const report = await runOperationalCheck(f.config, f.deps);
    assert.deepEqual(Object.fromEntries(report.checks.filter(c => !c.ok).map(c => [c.stage, c.code])), {
      "saved-workflow-nano-sing": "saved-nano-deposit-too-low",
      "saved-workflow-near-idea-to-3d-model": "http-404",
      "saved-workflow-usdc-idea-to-3d-model": "http-404",
      "saved-workflow-usdc-sing": "saved-workflow-denomination-invalid",
    });
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /private-example-error/);
  } finally {
    rmSync(f.config.stateDir, { recursive: true, force: true });
  }
});

test("fixed Nano workflows discovered outside the showcase are watched for underpricing", async t => {
  const f = fixture(({ url, body }) => {
    if (url.pathname === "/graph/extra-fixed.json") return Response.json({ v: 1, name: "extra-fixed", links: [],
      nodes: [{ id: "art", type: "image", fields: { model: "portrait", size: "1:1", prompt: "A portrait" } }] });
    if (url.pathname === "/api/v1/image-models") return Response.json({ data: [
      { id: "portrait", pricing: { per_image: { "1:1": 0.01 } } },
    ] });
    if (url.hostname !== "nano-site.example" || url.pathname !== "/mcp" || body?.method !== "tools/list") return null;
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [
      ...toolsList().map(tool => tool.name === "run_noodle" ? { ...tool, inputSchema: { properties: { _payment_id: {} } } } : tool),
      { name: "extra-fixed", description: "Runs on NanoGPT — $0.005 deposit per call, paid in Nano (XNO) — settle later." },
      { name: "variable", pricedPerRequest: true, inputSchema: { properties: { _payment_id: {} } } },
    ] } });
  });
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.config.nanoGptBase = "https://saved-underpriced.example";
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.find(c => c.stage === "saved-workflow-nano-extra-fixed"), {
    stage: "saved-workflow-nano-extra-fixed", ok: false, code: "saved-nano-deposit-too-low", domains: [],
  });
  assert.equal(report.admission.nano, true);
  assert.ok(f.calls.some(call => call.url.pathname === "/graph/extra-fixed.json"));
  assert.ok(f.calls.every(call => call.body?.params?.arguments?.graph?.name !== "extra-fixed"));
  assert.ok(f.calls.every(call => !["/graph/variable.json", "/graph/run_noodle.json"].includes(call.url.pathname)));
});

test("fixed Nano tools use their saved forecasts, including variable speech length and promptless foley", async t => {
  const link = (from, port) => ({ id: from, from: { node: from, port }, to: { node: "movie", port } });
  const avatar = { v: 1, nodes: [
    { id: "face", type: "image", fields: { model: "portrait", prompt: "portrait", size: "1:1" } },
    { id: "speech", type: "tts", fields: { model: "voice", prompt: "Hello" } },
    { id: "movie", type: "lipsync", fields: { model: "longcat-avatar-1.5", resolution: "480p" } },
  ], links: [link("face", "image"), link("speech", "audio")] };
  const foley = { v: 1, nodes: [
    { id: "source", type: "tvideo", fields: { model: "clip", duration: "5", prompt: "A river" } },
    { id: "movie", type: "vedit", fields: { model: "mirelo-ai/sfx1.6/video-to-video", duration: "5", prompt: "" } },
  ], links: [link("source", "video")] };
  for (const mode of ["normal", "increased", "missing", "zero"]) {
    const graphs = { avatar, foley };
    const rate = mode === "increased" ? 0.50 : mode === "zero" ? 0 : 0.04;
    const catalogs = {
      image: [{ id: "portrait", pricing: { per_image: { "1:1": 0.011 } } }],
      audio: [{ id: "voice", pricing: { per_thousand_chars: 0.1 } }],
      video: mode === "missing" ? [] : [
        { id: "longcat-avatar-1.5", pricing: { per_second_by_resolution: { "480p": rate },
          minimum_billable_duration: 3, maximum_billable_duration: 30, default_duration: 5, default_resolution: "480p" } },
        { id: "clip", pricing: { per_second: 0.04 } },
        { id: "mirelo-ai/sfx1.6/video-to-video", pricing: { per_second: rate / 4 } },
      ],
    };
    const f = fixture(({ url, body }) => {
      if (url.hostname === "nano-site.example" && body?.method === "tools/list") {
        return Response.json({ result: { tools: [...toolsList(), ...Object.keys(graphs).map(name => ({
          name, description: toolsList(name === "avatar" ? "1.14" : "0.63")[0].description,
        }))] } });
      }
      for (const [name, graph] of Object.entries(graphs)) if (url.pathname === `/graph/${name}.json`) return Response.json(graph);
      const kind = /^\/api\/v1\/(image|audio|video)-models$/.exec(url.pathname)?.[1];
      if (kind) return Response.json({ data: catalogs[kind] });
    });
    f.config.nanoGptBase = `https://saved-${mode}.example`;
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    for (const name of Object.keys(graphs)) {
      const result = report.checks.find(c => c.stage === `saved-workflow-nano-${name}`);
      assert.equal(result.ok, mode === "normal", `${name} ${mode}: ${result.code}`);
      if (!result.ok) assert.equal(result.code,
        mode === "increased" ? "saved-nano-deposit-too-low" : "workflow-provider-pricing-unavailable");
    }
    assert.equal(report.admission.nano, true);
  }
});

test("fixed Nano workflows need working capital at their advertised deposit and the sampled rate", async t => {
  const raw = 10n ** 30n, required = 3n * raw / 2n;
  for (const mode of ["exact", "runtime-short", "confirmed-short", "market-waiting", "provider-key"]) {
    const f = fixture(({ url, body }) => {
      if (url.pathname === "/rates" && url.hostname === "site.example") {
        const source = { usable: true, live: true, at: new Date(NOW).toISOString() };
        return Response.json({ quoting: true, nearUsd: "3", xnoUsd: "2",
          sources: { nearUsd: source, xnoUsd: source } });
      }
      if (url.hostname === "nano-site.example" && body?.method === "tools/list") {
        const tools = toolsList();
        tools.find(tool => tool.name === "sing").description = toolsList("3").find(tool => tool.name === "sing").description;
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools } });
      }
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const reservedRaw = String(10n * raw - required + BigInt(mode === "runtime-short"));
    Object.assign(f.states["/state/funding-health.json"], { liabilitiesRaw: "0", reservedRaw,
      activeRuns: 1, oldestStartedAt: NOW - 1000 });
    if (mode === "confirmed-short") {
      f.states["/state/gate-state.json"].owed.push({
        amountRaw: String(10n * raw - required + 1n), journaled: true, tries: 0, createdAt: NOW,
      });
    }
    if (mode === "market-waiting") {
      f.states["/jobs/nanoodle-image/market-state.json"].assignments.waiting = {
        id: "private-accepted-listing", phase: "started", pricing: { depositUsd: 0.4 }, updatedAt: NOW,
      };
    }
    if (mode === "provider-key") useApiProvider(f);
    const report = await runOperationalCheck(f.config, f.deps);
    const check = stage => report.checks.find(row => row.stage === stage);
    for (const stage of ["nano-liquidity", "nano-unreserved-liquidity", "saved-workflow-nano-sing"]) assert.ok(check(stage)?.ok, mode);
    const funding = check("workflow-nano-capital-nano-sing");
    if (mode === "provider-key") assert.equal(funding, undefined);
    else if (mode === "exact") assert.equal(funding?.ok, true);
    else assert.deepEqual(funding, { stage: "workflow-nano-capital-nano-sing", ok: false,
      code: "workflow-nano-capital-insufficient", domains: [] }, mode);
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true }, mode);
    assert.doesNotMatch(JSON.stringify(report), /private-accepted-listing|availableRaw|depositUsd/);
  }
});

test("a formerly adequate deposit fails when fresh provider pricing rises or a model disappears", async t => {
  const f = fixture(), price = f.deps.computePrice, localCalls = [];
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.deps.computePrice = async ({ graph, inputs }, options) => {
    assert.equal(options.requireFreshCatalogs, true);
    assert.equal(options.allowShortLinks, false);
    localCalls.push(graph.name);
    if (graph.name === "sing") return { safety: { ok: true }, pricing: { likelyChargeUsd: 0.06 } };
    if (graph.name === "neon-shrine-duel") return { safety: { ok: false }, pricing: null };
    if (inputs?.Marker) return { safety: { ok: true }, pricing: { likelyChargeUsd: 0.04 } };
    return price();
  };
  const report = await runOperationalCheck(f.config, f.deps);
  const outcome = stage => report.checks.find(c => c.stage === stage);
  for (const asset of ["nano", "near", "usdc"]) {
    assert.equal(outcome(`saved-workflow-${asset}-sing`).code,
      asset === "nano" ? "saved-nano-deposit-too-low" : "saved-workflow-deposit-too-low");
    assert.equal(outcome(`saved-workflow-${asset}-neon-shrine-duel`).code, "workflow-provider-pricing-unavailable");
    assert.deepEqual(outcome(`saved-workflow-${asset}-sing`).domains, []);
  }
  assert.equal(localCalls.filter(name => name === "sing").length, 2);
  // photo-to-video is sold for Nano only at its listed deposit: no fresh price is asked for it,
  // and the NEAR rails are not expected to offer it.
  assert.equal(localCalls.includes("photo-to-video"), false);
  assert.equal(outcome("saved-workflow-nano-photo-to-video").ok, true);
  for (const asset of ["near", "usdc"]) assert.equal(outcome(`saved-workflow-${asset}-photo-to-video`), undefined);
  for (const asset of ["near", "usdc"]) {
    assert.equal(outcome(`custom-workflow-pricing-${asset}`).code, "custom-workflow-deposit-too-low");
  }
});

test("one custom workflow preview can fail without hiding the other asset or reporting a Market outage", async t => {
  for (const failedAsset of ["near", "usdc"]) {
    const otherAsset = failedAsset === "near" ? "usdc" : "near";
    const f = fixture(({ url, body }) => {
      const args = body?.params?.arguments;
      if (url.hostname === "site.example" && args?.inputs?.Marker && args._pay_with === failedAsset) {
        return new Response("PRIVATE_PRICE_ERROR", { status: 503 });
      }
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    assert.deepEqual(report.admission, { nano: true, near: failedAsset !== "near", usdc: failedAsset !== "usdc", market: true });
    assert.deepEqual(report.checks.filter(c => !c.ok), [
      { stage: `custom-workflow-pricing-${failedAsset}`, ok: false, code: "http-503", domains: [failedAsset] },
    ]);
    for (const stage of [`custom-workflow-pricing-${otherAsset}`, `workflow-nano-capital-${otherAsset}-custom`, "workflow-price-nanoodle-image"]) {
      assert.ok(report.checks.find(c => c.stage === stage)?.ok, stage);
    }
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_PRICE_ERROR/);
  }
});

test("missing provider pricing for the custom graph invalidates both previews without affecting Market", async t => {
  const f = fixture(), price = f.deps.computePrice;
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  let providerSamples = 0;
  f.deps.computePrice = async (args, options) => {
    if (!args.inputs?.Marker) return price(args, options);
    providerSamples++;
    return { safety: { ok: false }, pricing: null };
  };
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(providerSamples, 1);
  assert.deepEqual(report.admission, { nano: true, near: false, usdc: false, market: true });
  assert.deepEqual(report.checks.filter(c => !c.ok), [
    { stage: "custom-workflow-pricing", ok: false, code: "workflow-provider-pricing-unavailable", domains: ["near", "usdc"] },
  ]);
  assert.equal(f.calls.some(({ body }) => body?.params?.arguments?.inputs?.Marker), false);
});

test("saved NEAR deposit conversion includes the quoted spread and rounds up to a microNEAR", async t => {
  const f = fixture(({ url, body }) => {
    const args = body?.params?.arguments;
    if (url.hostname !== "site.example" || args?._pay_with !== "near") return null;
    if (!["sing", "neon-shrine-duel"].includes(args.graph.name)) return null;
    const preview = pricePreview("near");
    preview.near.rate.nearUsd = "7";
    preview.near.rate.spreadBps = 149;
    preview.near.depositNear = args.graph.name === "sing" ? "0.00435" : "0.004349";
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: preview } });
  });
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const report = await runOperationalCheck(f.config, f.deps);
  const outcome = stage => report.checks.find(c => c.stage === stage);
  assert.equal(outcome("saved-workflow-near-sing").ok, true);
  assert.equal(outcome("saved-workflow-near-neon-shrine-duel").code, "near-deposit-conversion-invalid");
  assert.equal(outcome("saved-workflow-usdc-neon-shrine-duel").ok, true);
});

test("the monitor warns before the shared NEAR and USDC quote queue fills and reports it full at the limit", async t => {
  for (const count of [799, 800, 1000]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const quotes = f.states["/state/near-state.json"].quotes;
    for (let i = 0; i < count; i++) {
      quotes[i] = { id: "private-open-" + i, status: "pending", asset: i % 2 ? "near" : "usdc",
        amountYocto: String(i + 1), expiresAt: NOW };
    }
    quotes.old = { id: "private-expired", status: "pending", amountYocto: "5001", expiresAt: NOW - 1 };
    const report = await runOperationalCheck(f.config, f.deps);
    const capacity = report.checks.find(c => c.stage === "near-open-quote-capacity");
    const warning = report.checks.find(c => c.stage === "near-open-quote-headroom");
    assert.equal(capacity.ok, count !== 1000);
    assert.equal(capacity.code, count === 1000 ? "near-open-quote-capacity-exhausted" : undefined);
    assert.equal(warning?.code, count === 800 ? "near-open-quote-capacity-low" : undefined);
    assert.deepEqual(report.admission, { nano: true, near: count !== 1000, usdc: count !== 1000, market: true });
    assert.doesNotMatch(JSON.stringify(report), /private-open|private-expired/);
  }
});

test("the monitor reports an unattached NEAR payment claim without exposing its quote or tx hash", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const near = f.states["/state/near-state.json"];
  near.consumedTx = { "private-payment-hash": "private-payment-id", "pruned-payment-hash": "pruned-payment-id" };
  const quote = near.quotes["private-payment-id"] = { status: "expired", expiresAt: NOW - 1, amountYocto: "1" };
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.find(c => c.stage === "near-payment-claim-unattached"), {
    stage: "near-payment-claim-unattached", ok: false, code: "near-payment-claim-unattached", domains: [],
  });
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /private-payment-|pruned-payment-/);
  quote.payTx = "private-payment-hash";
  const recovered = await runOperationalCheck(f.config, f.deps);
  assert.ok(!recovered.checks.some(c => c.stage === "near-payment-claim-unattached"));
});

test("the readiness report closes both NEAR payment rails when a retained transfer lacks its replay claim", async t => {
  for (const [asset, owner] of [["near", undefined], ["usdc", "private-pruned-id"]]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const near = f.states["/state/near-state.json"];
    const id = "private-retained-quote", payTx = "private-retained-transfer";
    near.quotes[id] = { id, status: "settled", asset, payTx, settlement: { refundYocto: "0" } };
    near.consumedTx = owner ? { [payTx]: owner } : {};
    const report = await runOperationalCheck(f.config, f.deps);
    assert.deepEqual(report.checks.find(c => c.stage === "near-payment-replay-coverage"), {
      stage: "near-payment-replay-coverage", ok: false, code: "near-payment-replay-unverified", domains: ["near", "usdc"],
    });
    assert.deepEqual(report.admission, { nano: true, near: false, usdc: false, market: true });
    assert.doesNotMatch(JSON.stringify(report), /private-(?:retained|pruned)/);
    near.consumedTx[payTx] = id;
    delete near.quotes[id].payTx;
    const noHash = await runOperationalCheck(f.config, f.deps);
    assert.equal(noHash.checks.find(c => c.stage === "near-payment-replay-coverage").code, "near-payment-replay-unverified");
    near.quotes[id].payTx = payTx;
    const restored = await runOperationalCheck(f.config, f.deps);
    assert.deepEqual(restored.admission, { nano: true, near: true, usdc: true, market: true });
  }
});

test("scheduled checks catch expired quote windows that finalized backfill has not covered", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const near = f.states["/state/near-state.json"], retentionEnd = NOW - 120_000;
  near.quotes["private-pending-quote"] = { status: "expired", expiresAt: retentionEnd - 3_600_000, amountYocto: "1" };
  const watch = { height: 100, hash: "private-block-hash", backfill: { nextHash: "private-child-hash", cutoffMs: NOW - 4_000_000 } };
  near.meta = { paymentWatch: watch };
  const hasIssue = report => report.checks.some(c => c.stage === "near-quote-payment-scan-overdue" && !c.ok);
  const legacyReport = await runOperationalCheck(f.config, f.deps);
  assert.ok(hasIssue(legacyReport));
  assert.deepEqual(legacyReport.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(legacyReport), /private-(pending|block|child)/);

  watch.backfill = null;
  watch.coveredThroughMs = retentionEnd;
  assert.ok(hasIssue(await runOperationalCheck(f.config, f.deps)), "coverage must advance past the inclusive window");
  watch.coveredThroughMs++;
  assert.ok(!hasIssue(await runOperationalCheck(f.config, f.deps)));
});

test("expired but refundable quotes can exhaust a single price without closing the rail", async t => {
  for (const [asset, retained] of [["usdc", 800], ["usdc", 999], ["near", 999]]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const quotes = f.states["/state/near-state.json"].quotes;
    const step = asset === "near" ? 10n ** 18n : 1n;
    const base = asset === "near" ? 10n ** 22n : 30_000n;
    for (let i = 1; i <= 999; i++) {
      quotes[i] = { id: "private-retained-quote-" + i, status: "expired", ...(asset === "usdc" && { asset }),
        amountYocto: String(base + step * BigInt(i)), expiresAt: NOW - 3_600_000 - Number(i > retained) };
    }
    const report = await runOperationalCheck(f.config, f.deps);
    const stage = (name) => report.checks.find(c => c.stage === name);
    assert.equal(stage("near-open-quote-capacity").ok, true);
    const other = asset === "usdc" ? "near" : "usdc";
    assert.equal(stage(`saved-workflow-${other}-sing`).ok, true);
    assert.equal(stage(`saved-workflow-${asset}-sing`).code,
      retained === 999 ? "saved-workflow-quote-amounts-exhausted" : "saved-workflow-quote-amounts-low");
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /private-retained-quote/);
  }
});

test("numeric and HTTP rate limits have precise diagnostics without hiding loss of quorum", async () => {
  for (const http of [false, true]) {
    const f = fixture(({ url }) => url.hostname === "nano-0.example"
      ? http ? new Response("private rate limit body", { status: 429 }) : Response.json({ error: 429, retry_after: 120 }) : null);
    const report = await runOperationalCheck(f.config, f.deps);
    assert.ok(report.checks.some(check => check.stage === "nano-node-0" && check.code === "nano-rpc-rate-limited"));
    assert.equal(report.admission.nano, false, "two configured peers still require two readable peers");
    assert.doesNotMatch(JSON.stringify(report), /private rate limit/);
  }
});

test("live Nano reservations can exhaust working capital while disk and runtime coverage still pass", async t => {
  const raw = 10n ** 30n;
  for (const shortfall of [0n, 1n]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    Object.assign(f.states["/state/funding-health.json"], {
      balanceRaw: String(10n * raw), liabilitiesRaw: String(raw),
      reservedRaw: String(7n * raw + shortfall), activeRuns: 1, oldestStartedAt: NOW - 1000,
    });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.ok(report.checks.some(c => c.stage === "nano-liquidity" && c.ok));
    assert.ok(report.checks.some(c => c.stage === "runtime-funding" && c.ok));
    const headroom = report.checks.find(c => c.stage === "nano-unreserved-liquidity");
    assert.equal(headroom.ok, shortfall === 0n);
    assert.equal(report.ok, headroom.ok);
    if (shortfall) assert.equal(headroom.code, "nano-pool-insufficient-after-reservations");
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /balanceRaw|liabilitiesRaw|reservedRaw|availableRaw/);
  }
});

test("paid NEAR and USDC workflows must fit together at their locked Nano rates", async t => {
  const raw = 10n ** 30n, required = 54n * raw / 10n;
  for (const scenario of ["exact", "live-short", "chain-short", "missing-locked-rate", "started-during-sample"]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const quotes = f.states["/state/near-state.json"].quotes;
    quotes.native = { id: "private-near-payment", status: "paid", asset: "near", depositUsd: "1.2",
      paidYocto: "400000000000000000000000", paidAtBlockMs: NOW, rate: { xnoUsd: "0.5" } };
    quotes.stable = { id: "private-usdc-payment", status: "paid", asset: "usdc", depositUsd: "0.6",
      paidYocto: "600000", paidAtBlockMs: NOW, rate: { xnoUsd: scenario === "missing-locked-rate" ? undefined : "0.2" } };
    quotes.running = { id: "private-reserved-payment", status: "running", depositUsd: "50",
      paidYocto: "1", paidAtBlockMs: NOW, rate: { xnoUsd: "0.1" } };
    const report = f.states["/state/funding-health.json"];
    report.liabilitiesRaw = "0";
    const belowBothBudgets = ["live-short", "started-during-sample"].includes(scenario);
    report.reservedRaw = String(10n * raw - required + (belowBothBudgets ? 1n : 0n));
    Object.assign(report, { activeRuns: 1, oldestStartedAt: NOW - 1000 });
    if (scenario === "chain-short") {
      f.states["/state/gate-state.json"].owed.push({ amountRaw: String(10n * raw - required + 1n),
        journaled: true, tries: 0, createdAt: NOW });
    }
    if (scenario === "started-during-sample") {
      const read = f.deps.readJson;
      f.deps.readJson = path => {
        if (path === "/state/funding-health.json") quotes.stable.status = "running";
        return structuredClone(read(path));
      };
    }
    bindFixturePayments(f.states["/state/near-state.json"], "native", "stable", "running");
    const result = await runOperationalCheck(f.config, f.deps);
    for (const stage of ["runtime-funding", "nano-liquidity", "nano-unreserved-liquidity"]) {
      assert.equal(result.checks.find(c => c.stage === stage)?.ok, true, scenario + " " + stage);
    }
    const finding = result.checks.find(c => c.stage === "near-paid-run-funding");
    const covered = ["exact", "started-during-sample"].includes(scenario);
    assert.equal(finding?.ok, covered, scenario);
    if (!covered) {
      assert.equal(finding.code, scenario === "missing-locked-rate"
        ? "near-paid-run-funding-unverified" : "near-paid-run-funding-insufficient", scenario);
      assert.deepEqual(finding.domains, []);
    }
    assert.deepEqual(result.admission, { nano: true, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(result), /private-.*-payment|availableRaw|depositUsd/);
  }
});

test("valid NEAR and USDC previews must fit both independent Nano balances and already paid work", async t => {
  const raw = 10n ** 30n;
  for (const mode of ["healthy", "runtime-reserved", "chain-obligations", "paid-waiting", "nano-paid-waiting", "market-paid-waiting"]) {
    const f = fixture(({ url, body }) => {
      const args = body?.params?.arguments;
      if (url.hostname !== "site.example" || !(args?.graph?.name === "sing" || args?.inputs?.Marker)) return null;
      const preview = pricePreview(args._pay_with);
      preview.pricing.deposit.usd = "3";
      if (preview.near) preview.near.depositNear = "1";
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: preview } });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const funding = f.states["/state/funding-health.json"];
    funding.liabilitiesRaw = "0";
    funding.reservedRaw = String(mode === "runtime-reserved" ? 15n * raw / 2n : 69n * raw / 10n);
    funding.activeRuns = 1;
    funding.oldestStartedAt = NOW - 1000;
    if (mode === "chain-obligations") {
      f.states["/state/gate-state.json"].owed.push({ amountRaw: String(15n * raw / 2n), journaled: true, tries: 0, createdAt: NOW });
    }
    if (mode === "paid-waiting") {
      f.states["/state/near-state.json"].quotes.queued = { id: "private-queued-funding-sample", status: "paid", asset: "usdc",
        depositUsd: "1", paidYocto: "1000000", paidAtBlockMs: NOW, rate: { xnoUsd: "2" } };
    }
    if (mode === "nano-paid-waiting") {
      f.states["/state/gate-state.json"].quotes.push({ id: "private-queued-funding-sample", status: "paid", paidAt: NOW,
        amountRaw: String(raw / 2n), usd: "1", pair: { usdNano: "2000000000", raw: String(raw) } });
    }
    if (mode === "market-paid-waiting") {
      f.states["/jobs/nanoodle-image/market-state.json"].assignments.private_job = {
        phase: "started", pricing: { depositUsd: 0.5 }, updatedAt: NOW,
      };
    }
    if (mode === "paid-waiting") bindFixturePayments(f.states["/state/near-state.json"], "queued");
    const report = await runOperationalCheck(f.config, f.deps);
    const check = stage => report.checks.find(row => row.stage === stage);
    for (const stage of ["nano-liquidity", "nano-unreserved-liquidity", "near-paid-run-funding", "nano-paid-run-funding", "saved-workflow-near-sing",
      "saved-workflow-usdc-sing", "custom-workflow-pricing"]) assert.ok(check(stage)?.ok, mode + " " + stage);
    for (const stage of ["workflow-nano-capital-near-sing", "workflow-nano-capital-usdc-sing",
      "workflow-nano-capital-near-custom", "workflow-nano-capital-usdc-custom"]) {
      assert.equal(check(stage)?.ok, mode === "healthy", mode + " " + stage);
      if (mode !== "healthy") assert.deepEqual(check(stage), { stage, ok: false, code: "workflow-nano-capital-insufficient", domains: [] });
    }
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /private-queued-funding-sample|private_job|reservedRaw|depositUsd/);
    if (mode === "runtime-reserved") {
      const invocationId = ID.replaceAll("-", "");
      const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: invocationId,
        MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" }, { ...report, invocationId }, NOW);
      assert.match(alert.text, /workflow-nano-capital-insufficient/);
      assert.doesNotMatch(alert.text, /private-queued-funding-sample|reservedRaw|depositUsd/);
    }
  }
});

test("API-funded NEAR and USDC combine pending creator payouts at their locked rates", async t => {
  const raw = 10n ** 30n;
  for (const shortfall of [0n, 1n]) {
    const f = fixture(), author = f.config.nanoAddress;
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    useApiProvider(f);
    const nearState = f.states["/state/near-state.json"];
    nearState.quotes = {
      near: { status: "paid", asset: "near", author, depositUsd: "1.2", paidYocto: "400000000000000000000000",
        paidAtBlockMs: NOW, rate: { usdNano: "3000000000", yocto: "1000000000000000000000000", xnoUsd: "0.5" } },
      usdc: { status: "paid", asset: "usdc", author, depositUsd: "0.6", paidYocto: "600000",
        paidAtBlockMs: NOW, rate: { usdNano: "1000000000", yocto: "1000000", xnoUsd: "0.2" } },
      unauthored: { status: "paid", asset: "usdc", depositUsd: "0.1", paidYocto: "100000", paidAtBlockMs: NOW },
    };
    bindFixturePayments(nearState, "near", "usdc", "unauthored");
    // The two creators need 0.4 and 0.5 XNO. The API key pays the model costs.
    Object.assign(f.states["/state/funding-health.json"], { liabilitiesRaw: "0",
      reservedRaw: String(10n * raw - 9n * raw / 10n + shortfall), activeRuns: 1, oldestStartedAt: NOW - 1000 });
    const report = await runOperationalCheck(f.config, f.deps);
    const funding = report.checks.find(row => row.stage === "near-paid-run-funding");
    assert.equal(funding?.ok, shortfall === 0n);
    if (shortfall) assert.equal(funding.code, "near-paid-run-funding-insufficient");
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  }
});

test("API-funded authored previews check creator Nano against the runtime and on-chain balances", async t => {
  const raw = 10n ** 30n;
  for (const mode of ["healthy", "runtime-short", "chain-short"]) {
    const f = fixture(({ url }) => url.href === "https://site.example/graph/sing.json" ? Response.json({
      v: 1, name: "sing", nodes: [{ id: "input", type: "text", fields: { text: "sample" } }], links: [],
      x402: { author: NANO_GENESIS_REPLY.contents.account },
    }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    useApiProvider(f);
    const low = raw / 1000n, enough = raw / 100n;
    Object.assign(f.states["/state/funding-health.json"], { liabilitiesRaw: "0",
      reservedRaw: String(10n * raw - (mode === "runtime-short" ? low : enough)), activeRuns: 1, oldestStartedAt: NOW - 1000 });
    if (mode === "chain-short") f.states["/state/gate-state.json"].owed.push({
      amountRaw: String(10n * raw - low), journaled: true, tries: 0, createdAt: NOW,
    });
    const report = await runOperationalCheck(f.config, f.deps);
    for (const asset of ["near", "usdc"]) {
      const forecast = report.checks.find(row => row.stage === `workflow-nano-capital-${asset}-sing`);
      assert.equal(forecast?.ok, mode === "healthy", `${mode} ${asset}`);
      if (mode !== "healthy") assert.equal(forecast.code, "workflow-nano-capital-insufficient");
      assert.ok(!report.checks.some(row => row.stage === `workflow-nano-capital-${asset}-custom`));
    }
  }
});

test("waiting Nano, NEAR and USDC work must fit the same available pool", async t => {
  const raw = 10n ** 30n, nanoDeposit = 9n * raw / 4n, combined = 5n * raw;
  for (const mode of ["exact", "live-short", "chain-short", "missing-rate", "started-during-sample", "provider-key"]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const ledger = f.states["/state/gate-state.json"], quotes = f.states["/state/near-state.json"].quotes;
    const nano = { id: "private-paid-nano", status: "paid", paidAt: NOW, amountRaw: String(nanoDeposit),
      usd: "1.125", pair: { usdNano: "500000000", raw: String(raw) } };
    if (["missing-rate", "provider-key"].includes(mode)) delete nano.pair;
    ledger.quotes.push(nano);
    quotes.near = { status: "paid", asset: "near", depositUsd: "1.2",
      paidYocto: "400000000000000000000000", paidAtBlockMs: NOW, rate: { xnoUsd: "0.5" } };
    quotes.usdc = { status: "paid", asset: "usdc", depositUsd: "0.07",
      paidYocto: "70000", paidAtBlockMs: NOW, rate: { xnoUsd: "0.2" } };
    const shortfall = ["live-short", "started-during-sample"].includes(mode) ? 1n : 0n;
    Object.assign(f.states["/state/funding-health.json"], { liabilitiesRaw: String(nanoDeposit),
      reservedRaw: String(10n * raw - nanoDeposit - combined + shortfall), activeRuns: 1, oldestStartedAt: NOW - 1000 });
    if (mode === "chain-short") ledger.owed.push({
      amountRaw: String(10n * raw - nanoDeposit - combined + 1n), journaled: true, tries: 0, createdAt: NOW,
    });
    if (mode === "started-during-sample") {
      const read = f.deps.readJson;
      f.deps.readJson = path => {
        if (path === "/state/funding-health.json") nano.status = "consumed";
        return structuredClone(read(path));
      };
    }
    if (mode === "provider-key") useApiProvider(f);
    bindFixturePayments(f.states["/state/near-state.json"], "near", "usdc");
    const report = await runOperationalCheck(f.config, f.deps);
    const check = stage => report.checks.find(row => row.stage === stage);
    assert.equal(check("near-paid-run-funding")?.ok, true, mode);
    assert.equal(check("nano-liquidity")?.ok, true, mode);
    const finding = check("nano-paid-run-funding");
    if (mode === "provider-key") {
      assert.equal(finding, undefined);
    } else {
      assert.equal(finding?.ok, ["exact", "started-during-sample"].includes(mode), mode);
      if (!finding.ok) assert.deepEqual(finding, { stage: "nano-paid-run-funding", ok: false,
        code: mode === "missing-rate" ? "nano-paid-run-funding-unverified" : "nano-paid-run-funding-insufficient", domains: [] });
    }
    if (mode === "missing-rate") assert.equal(check("workflow-nano-capital-near-sing")?.code, "workflow-nano-capital-unverified");
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true }, mode);
    assert.doesNotMatch(JSON.stringify(report), /private-paid-nano|availableRaw|depositUsd/);
  }
});

test("accepted Market work must fit the live and confirmed Nano available alongside paid workflows", async t => {
  const raw = 10n ** 30n;
  for (const mode of ["exact", "live-short", "chain-short", "starts-during-sample", "unverified", "provider-key"]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const ledger = f.states["/state/gate-state.json"], quotes = f.states["/state/near-state.json"].quotes;
    const assignments = f.states["/jobs/nanoodle-image/market-state.json"].assignments;
    const waiting = { id: "private-market-job", phase: "starting", pricing: { depositUsd: 2.5 }, updatedAt: NOW };
    const latestMarket = ["chain-short", "unverified"].includes(mode);
    if (!latestMarket) assignments.waiting = waiting;
    assignments.running = { phase: "running", pricing: { depositUsd: 1.5 }, updatedAt: NOW };
    ledger.quotes.push({ id: "private-market-test-nano-payment", status: "paid", paidAt: NOW, amountRaw: String(raw), usd: 1,
      pair: { usdNano: "1000000000", raw: String(raw) } });
    quotes.near = { status: "paid", asset: "near", depositUsd: "0.75", paidAtBlockMs: NOW,
      paidYocto: "250000000000000000000000", rate: { xnoUsd: "1" } };
    quotes.usdc = { status: "paid", asset: "usdc", depositUsd: "0.75", paidAtBlockMs: NOW,
      paidYocto: "750000", rate: { xnoUsd: "1" } };
    const available = 5n * raw - BigInt(mode === "live-short") - (mode === "starts-during-sample" ? 2n * raw : 0n);
    Object.assign(f.states["/state/funding-health.json"], { liabilitiesRaw: String(raw),
      reservedRaw: String(9n * raw - available), activeRuns: 1, oldestStartedAt: NOW - 1000 });
    if (mode === "chain-short") {
      ledger.owed.push({ amountRaw: String(raw * 5n / 2n + 1n), journaled: true, tries: 0, createdAt: NOW });
    }
    const read = f.deps.readJson;
    f.deps.readJson = path => {
      if (path === "/state/funding-health.json") {
        if (mode === "starts-during-sample") waiting.phase = "running";
        if (latestMarket) {
          if (mode === "unverified") delete waiting.pricing;
          assignments.waiting = waiting;
        }
      }
      return structuredClone(read(path));
    };
    if (mode === "provider-key") useApiProvider(f);
    bindFixturePayments(f.states["/state/near-state.json"], "near", "usdc");
    const report = await runOperationalCheck(f.config, f.deps);
    const stages = Object.fromEntries(report.checks.map(row => [row.stage, row]));
    assert.equal(stages["nano-liquidity"].ok, true, mode);
    assert.equal(stages["near-paid-run-funding"].ok, true, mode);
    const finding = stages["market-paid-run-funding"];
    if (mode === "provider-key") assert.equal(finding, undefined);
    else {
      assert.equal(finding?.ok, ["exact", "starts-during-sample"].includes(mode), mode);
      if (!finding.ok) assert.deepEqual(finding, { stage: "market-paid-run-funding", ok: false, domains: [],
        code: mode === "unverified" ? "market-paid-run-funding-unverified" : "market-paid-run-funding-insufficient" });
    }
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true }, mode);
    assert.doesNotMatch(JSON.stringify(report), /private-market-(job|test-nano-payment)|availableRaw|depositUsd/);
  }
});

test("the maximum quote dust is included in the saved creator workflow's Nano funding", async t => {
  for (const author of [null, NANO_GENESIS_REPLY.contents.account]) {
    const f = fixture(({ url, body }) => {
      if (url.hostname !== "site.example") return null;
      if (url.pathname === "/graph/sing.json") {
        return Response.json({ v: 1, name: "sing", x402: { author },
          nodes: [{ id: "input", type: "text", fields: { text: "sample" } }], links: [] });
      }
      const args = body?.params?.arguments;
      if (args?.graph?.name !== "sing") return null;
      const preview = pricePreview(args._pay_with);
      preview.pricing.deposit.usd = "3";
      if (preview.near) preview.near.depositNear = "1";
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: preview } });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const funding = f.states["/state/funding-health.json"];
    Object.assign(funding, { liabilitiesRaw: "0", reservedRaw: String(7n * 10n ** 30n), activeRuns: 1, oldestStartedAt: NOW - 1000 });
    const checks = (await runOperationalCheck(f.config, f.deps)).checks;
    for (const asset of ["near", "usdc"]) {
      assert.ok(checks.find(check => check.stage === `saved-workflow-${asset}-sing`)?.ok);
      const proof = checks.find(check => check.stage === `workflow-nano-capital-${asset}-sing`);
      assert.equal(proof?.ok, author === null, asset);
      if (author) assert.equal(proof.code, "workflow-nano-capital-insufficient");
    }
  }
});

test("profitable Market listings and bid caps still need spendable Nano upfront", async t => {
  for (const providerUsesWallet of [true, false]) {
    const f = fixture(({ url }) => url.pathname === `/v1/agents/${ID}/pricing-plans`
      ? Response.json([{ is_default: true, price_amount: "4.00", listing_status: "live" }]) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    if (!providerUsesWallet) useApiProvider(f);
    const agent = f.config.agents[0];
    Object.assign(agent, { bids: true, maxBidUsd: 4 });
    const original = f.deps.computePrice;
    f.deps.computePrice = (args, options) => args.graph === agent.defaultWorkflow.graph
      ? { safety: { ok: true }, pricing: { estimatedCostUsd: 2.50 } } : original(args, options);
    Object.assign(f.states["/state/funding-health.json"], { liabilitiesRaw: "0",
      reservedRaw: String(15n * 10n ** 30n / 2n), activeRuns: 1, oldestStartedAt: NOW - 1000 });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.ok(report.checks.find(check => check.stage === "workflow-price-nanoodle-image")?.ok);
    assert.equal(report.admission.market, true);
    const capital = report.checks.filter(check => check.stage.startsWith("workflow-nano-capital-market"));
    assert.equal(capital.length, providerUsesWallet ? 2 : 0);
    assert.ok(capital.every(check => !check.ok && check.code === "workflow-nano-capital-insufficient"));
  }
});

test("a low canary payer is visible without closing customer payment lanes", async t => {
  const payer = "dedicated-canary.testnet";
  const f = fixture(({ body }) => body?.params?.request_type === "view_account" && body.params.account_id === payer
    ? Response.json({ jsonrpc: "2.0", id: body.id, result: { amount: "10000000000000000000000",
      storage_usage: 182, block_height: 100, block_hash: "same-block" } }) : null);
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.config.canaryPayer = { accountId: payer, publicKey: "ed25519:PRIVATE_CHECK_TEST_KEY", maxNear: "0.01" };
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.find(c => c.stage === "near-canary-payer-funding"), {
    stage: "near-canary-payer-funding", ok: false, code: "near-canary-payer-insufficient", domains: [],
  });
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /dedicated-canary|PRIVATE_CHECK_TEST_KEY|10000000000000000000000/);
});

test("a fresh runtime cooldown prevents monitor retries while other independent peers remain healthy", async () => {
  const f = fixture(); f.config.nanoRpcUrls.push("https://nano-2.example");
  Object.assign(f.states["/state/funding-health.json"].nanoRpc, { configuredPeers: 3, configuration: rpcPeerSetId(f.config.nanoRpcUrls),
    cooldowns: [{ peer: 0, until: NOW + 60_000, secret: "PRIVATE_URL" }] });
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(f.calls.filter(call => call.url.hostname === "nano-0.example").length, 0);
  assert.ok(report.checks.some(check => check.stage === "nano-node-0" && check.code === "nano-rpc-rate-limited"));
  assert.ok(report.checks.some(check => check.stage === "nano-frontier-agreement" && check.ok));
  assert.equal(report.ok, false); assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_URL|configuration|cooldowns/);
});

test("the scheduled check refuses equivalent Nano endpoints before probing them", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.config.nanoRpcUrls = ["https://nano-0.example/rpc", "https://NANO-0.example.:443/v1/../rpc#ignored"];

  const report = await runOperationalCheck(f.config, f.deps);
  const configuration = report.checks.find(row => row.stage === "nano-rpc-peers");
  assert.equal(configuration.ok, false);
  assert.equal(configuration.code, "NANO_RPC_DUPLICATE_PEER");
  assert.equal(report.admission.nano, false);
  assert.equal(report.nanoPaymentReadPeers, undefined);
  assert.ok(f.calls.every(({ url }) => !url.hostname.startsWith("nano-0.example")));
  assert.ok(report.checks.some(row => row.stage === "near-payment-watcher" && row.ok));
});

test("owner RPC qualification keeps Nano checkout open during public RPC failure", async t => {
  for (const scenario of ["owned", "fallback", "unavailable"]) {
    const f = fixture(({ url, body }) => {
      if (url.hostname === "100.100.0.1") {
        if (scenario !== "owned") return new Response(null, { status: 503 });
        if (body.action === "block_info") return Response.json(NANO_GENESIS_REPLY);
        if (body.action === "account_history") return Response.json(rawHistory(body));
        if (body.action === "receivable") return Response.json({ blocks: "" });
        return Response.json(nanoAccountInfo({ frontier: "A".repeat(64), balance: "10000000000000000000000000000000" }));
      }
      if (url.hostname === "nano-2.example" && scenario !== "fallback") return new Response(null, { status: 429 });
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.nanoRpcUrls = ["http://100.100.0.1:7077", "https://nano-1.example", "https://nano-2.example"];
    f.config.trustOwnedPrimary = true;
    const owned = scenario === "owned", peers = owned ? 1 : 2;
    Object.assign(f.states["/state/funding-health.json"].nanoRpc, {
      configuredPeers: 3, ownedPrimaryInUse: owned, minimumPeers: peers, readablePeers: peers, networkPeers: peers,
    });
    const report = await runOperationalCheck(f.config, f.deps);
    const stage = name => report.checks.find(row => row.stage === name);
    assert.equal(report.admission.nano, scenario !== "unavailable", scenario);
    assert.equal(stage("nano-owned-payment-read").ok, owned, scenario);
    assert.equal(stage("nano-fallback-payment-reads").ok, scenario === "fallback", scenario);
    if (!owned) assert.deepEqual(stage("nano-owned-payment-read").domains, []);
    assert.equal(report.nanoPaymentReadPeers, scenario === "unavailable" ? undefined : peers);
  }
});

test("Nano fallback peers must serve the payment reads even while the preferred node is healthy", async t => {
  for (const failure of [null, "history-http", "wrong-head", "cut-short", "inconsistent-receivable", "stale-history", "inconsistent-newer-view"]) {
    const f = fixture(({ url, body }) => {
      if (url.hostname !== "nano-2.example") return null;
      if (body.action === "account_history" && failure === "history-http") return new Response("PRIVATE_RPC_DETAIL", { status: 503 });
      if (body.action === "account_history" && failure === "wrong-head") {
        return Response.json(rawHistory({ ...body, head: "B".repeat(64) }));
      }
      if (body.action === "account_history" && failure === "cut-short") {
        const page = rawHistory(body);
        delete page.previous;
        return Response.json(page);
      }
      if (body.action === "receivable" && ["inconsistent-receivable", "inconsistent-newer-view"].includes(failure)) {
        return Response.json({ blocks: { ["B".repeat(64)]: { amount: "1", source: body.account } } });
      }
      if (body.action === "account_info" && ["stale-history", "inconsistent-newer-view"].includes(failure)
        && f.calls.some(c => c.url.hostname === url.hostname && c.body.action === "receivable")) {
        return Response.json(nanoAccountInfo({ height: 11, frontier: "B".repeat(64) }));
      }
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.nanoRpcUrls.push("https://nano-2.example", "https://nano-3.example");
    Object.assign(f.states["/state/funding-health.json"].nanoRpc, { configuredPeers: 4, configuration: rpcPeerSetId(f.config.nanoRpcUrls),
      cooldowns: [{ peer: 3, until: NOW + 60_000 }] });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.checks.find(c => c.stage === "nano-frontier-agreement")?.ok, true);
    const readiness = report.checks.find(c => c.stage === "nano-fallback-payment-reads");
    const activeQuorum = report.checks.find(c => c.stage === "nano-payment-read-quorum");
    const expectedPeers = !activeQuorum?.ok ? undefined : failure === null ? 3 : 2;
    assert.equal(report.nanoPaymentReadPeers, expectedPeers, failure);
    assert.equal(JSON.parse(readFileSync(join(f.config.stateDir, "latest.json"), "utf8")).nanoPaymentReadPeers, expectedPeers);
    assert.equal(readiness?.ok, failure === null, failure);
    if (failure) {
      assert.equal(readiness.code, "nano-fallback-payment-read-quorum-unavailable");
      assert.deepEqual(readiness.domains, []);
    }
    const calls = f.calls.filter(c => ["account_history", "receivable"].includes(c.body?.action));
    assert.ok(calls.every(c => ["nano-0.example", "nano-1.example", "nano-2.example"].includes(c.url.hostname)));
    const receivableRejected = ["inconsistent-receivable", "inconsistent-newer-view"].includes(failure);
    assert.equal(calls.filter(c => c.body.action === "account_history").length, receivableRejected ? 2 : 3,
      "share peer reads and skip history when a receivable check already failed");
    assert.ok(calls.some(c => c.body.action === "account_history" && c.body.count === "100" && c.body.raw === "true"));
    assert.ok(calls.some(c => c.body.action === "receivable" && c.body.count === "500" && c.body.include_only_confirmed === "true"));
    assert.deepEqual(report.admission, { nano: !["stale-history", "inconsistent-newer-view"].includes(failure),
      near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_RPC_DETAIL|nano-2\.example|BBBBBBBB/);
  }
});

test("failed and stale funding snapshots preserve provider cooldowns for the periodic monitor", async t => {
  for (const [age, code] of [[0, "nano-rpc-read-quorum"], [120_000, "funding-report-stale"]]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.nanoRpcUrls.push("https://nano-2.example");
    f.states["/state/funding-health.json"] = {
      v: 1, checkedAt: new Date(NOW - age).toISOString(), ok: false, code: "nano-rpc-read-quorum",
      nanoRpc: { configuration: rpcPeerSetId(f.config.nanoRpcUrls), configuredPeers: 3,
        cooldowns: [{ peer: 2, until: NOW + 86_400_000 }] },
    };
    const report = await runOperationalCheck(f.config, f.deps);
    assert.ok(f.calls.every(call => call.url.hostname !== "nano-2.example"));
    assert.ok(report.checks.some(check => check.stage === "nano-node-2" && check.code === "nano-rpc-rate-limited"));
    assert.ok(report.checks.some(check => check.stage === "runtime-funding" && check.code === code));
    assert.equal(report.admission.nano, false);
  }
});

test("Nano failover must prove the newest observed head even if it advances during the probe", async t => {
  const nextHead = "B".repeat(64);
  for (const mode of ["all-advance", "primary-advances", "newest-history-invalid", "primary-history-invalid"]) {
    const advances = host => mode !== "primary-advances" || host === "nano-0.example";
    const f = fixture(({ url, body }) => {
      if (!/^nano-\d/.test(url.hostname)) return null;
      const newer = advances(url.hostname);
      if (body.action === "account_info" && newer
        && f.calls.some(call => call.url.hostname === url.hostname && call.body?.action === "receivable")) {
        return Response.json(nanoAccountInfo({ height: 11, frontier: nextHead }));
      }
      if (body.action === "account_history") {
        assert.equal(body.head, newer ? nextHead : "A".repeat(64));
        const stale = mode === "newest-history-invalid" || (mode === "primary-history-invalid" && url.hostname === "nano-0.example");
        return Response.json(rawHistory(body, null, newer && !stale ? 11 : 10));
      }
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.nanoRpcUrls.push("https://nano-2.example");
    f.states["/state/funding-health.json"].nanoRpc.configuredPeers = 3;
    const report = await runOperationalCheck(f.config, f.deps);
    const check = stage => report.checks.find(row => row.stage === stage);
    const healthy = ["all-advance", "primary-history-invalid"].includes(mode);
    assert.equal(check("nano-frontier-agreement")?.ok, true, mode);
    assert.equal(check("nano-payment-read-quorum")?.ok, healthy, mode);
    assert.equal(check("nano-fallback-payment-reads")?.ok, healthy, mode);
    const expectedPeers = { "all-advance": 3, "primary-history-invalid": 2 }[mode];
    assert.equal(report.nanoPaymentReadPeers, expectedPeers, mode);
    assert.deepEqual(report.admission, { nano: healthy, near: true, usdc: true, market: true }, mode);
    assert.equal(f.calls.filter(call => call.body?.action === "account_history").length, 3);
    assert.doesNotMatch(JSON.stringify(report), /BBBBBBBB|nano-[012]\.example/);
  }
});

test("ordinary peers can agree on the wallet checkpoint without serving the active Nano payment quorum", async t => {
  for (const [peer, method, extraPeer] of [[0, "account_history", false], [1, "receivable", false], [0, "account_history", true]]) {
    const f = fixture(({ url, body }) => url.hostname === `nano-${peer}.example` && body?.action === method
      ? new Response("PRIVATE_PROVIDER_DETAIL", { status: 503 }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    if (extraPeer) {
      f.config.nanoRpcUrls.push("https://nano-2.example");
      f.states["/state/funding-health.json"].nanoRpc.configuredPeers = 3;
    }
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.checks.find(c => c.stage === "nano-frontier-agreement")?.ok, true);
    assert.equal(report.checks.find(c => c.stage === `nano-payment-read-peer-${peer}`)?.code, "http-503");
    const quorum = report.checks.find(c => c.stage === "nano-payment-read-quorum");
    if (extraPeer) {
      assert.equal(quorum?.ok, true);
      assert.equal(report.checks.find(c => c.stage === "nano-fallback-payment-reads")?.ok, true);
      assert.equal(report.nanoPaymentReadPeers, 2);
    } else {
      assert.deepEqual(quorum, { stage: "nano-payment-read-quorum", ok: false,
        code: "nano-payment-read-quorum-unavailable", domains: ["nano"] });
      assert.equal(Object.hasOwn(report, "nanoPaymentReadPeers"), false);
    }
    assert.deepEqual(report.admission, { nano: extraPeer, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_PROVIDER_DETAIL|nano-[01]\.example/);
  }
});

test("owned Nano ledger telemetry distinguishes missing blocks from delayed confirmations without pausing admission", async t => {
  const sample = (id, height, extra = {}) => ({ genesis_block: NANO_GENESIS_HASH, timestamp: String(NOW - 5_000),
    node_id: "node_" + "1".repeat(59) + id, signature: "a".repeat(128),
    block_count: String(height + 5), cemented_count: String(height), address: "PRIVATE_PEER", ...extra });
  const healthy = [sample("3", 99_998), sample("4", 100_000), sample("5", 100_002), sample("6", 1_000_000)];
  const filtered = [sample("7", 1, { timestamp: String(NOW - 90_001) }), sample("8", 1, { timestamp: String(NOW + 30_001) }),
    sample("9", 1, { genesis_block: "b".repeat(64) }), sample("a", 1, { signature: "invalid" }),
    sample("b", 1, { cemented_count: "10" }), sample("4", 1, { timestamp: String(NOW - 10_000) })];
  for (const [scenario, local, metrics, expected] of [
    ["disabled", { count: "1", cemented: "1" }, [], undefined],
    ["healthy", { count: "100005", cemented: "99001" }, [...healthy, ...filtered], null],
    ["settled backlog of old unconfirmed blocks", { count: "100005", cemented: "90001" }, healthy, null],
    ["confirmation lag", { count: "100005", cemented: "90000" }, healthy, "nano-ledger-confirmations-behind"],
    ["block lag", { count: "99000", cemented: "98995" }, healthy, "nano-ledger-blocks-behind"],
    ["invalid local", { count: "100005", cemented: "100006" }, healthy, "nano-ledger-local-counters-invalid"],
    ["missing peers", { count: "100005", cemented: "100000" }, [healthy[1], ...filtered, healthy[1], healthy[2]], "nano-ledger-peer-telemetry-insufficient"],
    ["primary cooldown", {}, [], "nano-ledger-primary-unavailable"],
  ]) {
    const f = fixture(({ url, body }) => {
      if (body?.action === "block_count") {
        assert.equal(url.hostname, "nano-0.example");
        assert.equal(body.include_cemented, "true");
        return Response.json(local);
      }
      if (body?.action === "telemetry") {
        assert.equal(url.hostname, "nano-0.example");
        assert.equal(body.raw, "true");
        return Response.json({ metrics });
      }
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.nanoLedgerTelemetry = scenario !== "disabled";
    if (scenario === "primary cooldown") {
      f.config.nanoRpcUrls.push("https://nano-2.example");
      Object.assign(f.states["/state/funding-health.json"].nanoRpc, { configuredPeers: 3, configuration: rpcPeerSetId(f.config.nanoRpcUrls),
        cooldowns: [{ peer: 0, until: NOW + 60_000 }] });
    }
    const report = await runOperationalCheck(f.config, f.deps);
    const sync = report.checks.find(check => check.stage === "nano-ledger-sync");
    if (expected === undefined) assert.equal(sync, undefined);
    else if (expected === null) assert.equal(sync?.ok, true);
    else assert.deepEqual(sync, { stage: "nano-ledger-sync", ok: false, code: expected, domains: [] });
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true }, scenario);
    const ledgerCalls = f.calls.filter(call => ["block_count", "telemetry"].includes(call.body?.action));
    assert.equal(ledgerCalls.length, ["disabled", "primary cooldown"].includes(scenario) ? 0 : 2);
    if (["block lag", "confirmation lag", "healthy", "settled backlog of old unconfirmed blocks"].includes(scenario)) {
      assert.deepEqual(report.nanoLedgerSync, { observedAt: NOW, localBlocks: local.count, localConfirmed: local.cemented,
        peerMedianConfirmed: "100000", peers: 4, unchangedSince: NOW, peerMedianAtStart: "100000" });
    } else assert.equal(report.nanoLedgerSync, undefined);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_PEER|node_1{4}|nano-0\.example/);
  }
});

test("the read reserve only proves checkout alongside a matching current primary with full history", async t => {
  for (const fault of ["none", "missing-primary", "invalid-history", "limited", "conflict", "pending"]) {
    const f = fixture(({ url, body }) => {
      if (url.hostname === "nano-0.example" || (url.hostname === "nano-1.example" && fault === "missing-primary")) {
        return new Response(null, { status: 503 });
      }
      if (url.hostname === "nano-2.example") {
        if (fault === "invalid-history" && body.action === "account_history") return Response.json({ history: [] });
        if (fault === "conflict" && body.action === "account_info") return Response.json(nanoAccountInfo({ frontier: "B".repeat(64) }));
        if (fault === "pending" && body.action === "account_info") return Response.json(nanoAccountInfo({
          frontier: "A".repeat(64), balance: "10000000000000000000000000000000", pending: "1" }));
      }
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const reserve = "https://nano-2.example/rpc?key=PRIVATE_RESERVE", url = "https://standby.example";
    f.config.nanoReserve = reserve;
    f.config.nanoStandby = { url, requestsPerMinute: 4 };
    Object.assign(f.states["/state/funding-health.json"].nanoRpc, { configuredPeers: 4,
      configuration: rpcPeerSetId([...f.config.nanoRpcUrls, reserve, url]),
      standby: { inUse: fault === "missing-primary", requestsPerMinute: 4, coldPaymentScanRequests: 4 },
      cooldowns: fault === "limited" ? [{ peer: 2, until: NOW + 60_000 }] : [] });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.admission.nano, fault === "none", fault);
    assert.equal(report.checks.find(c => c.stage === "nano-fallback-payment-reads").ok, fault === "none", fault);
    if (fault === "none") assert.equal(report.nanoPaymentReadPeers, 2);
    if (fault === "limited") assert.ok(f.calls.every(c => c.url.hostname !== "nano-2.example"));
    if (fault === "missing-primary") assert.equal(report.admission.near, false);
    assert.ok(f.calls.every(c => c.url.hostname !== "standby.example"));
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_RESERVE|nano-2\.example/);
  }
});

test("a runtime standby is recognized only with a fresh matching primary and without another standby request", async () => {
  for (const failure of [null, "matching-with-lagging-peer", "reused-funding", "expired-funding", "expired-during-check",
    "mismatch", "inactive", "digest", "quota", "initializing", "cooling"]) {
    let checkedAt = NOW;
    const f = fixture(({ url, body }) => {
      assert.notEqual(url.hostname, "standby.example", "scheduled probes do not spend the standby budget");
      if (url.hostname === "nano-0.example") {
        if (failure !== "matching-with-lagging-peer") return new Response("", { status: 503 });
        if (body.action === "account_info") return Response.json(nanoAccountInfo({ height: 9 }));
      }
      if (failure === "mismatch" && url.hostname === "nano-1.example" && body.action === "account_info") {
        return Response.json(nanoAccountInfo({ frontier: "C".repeat(64), balance: "10000000000000000000000000000000" }));
      }
      if (failure === "expired-during-check" && body?.action === "account_history") checkedAt = NOW + 5_000;
      return null;
    });
    f.deps.now = () => checkedAt;
    const url = "https://standby.example/rpc?api_key=PRIVATE_STANDBY";
    f.config.nanoStandby = { url, requestsPerMinute: 10 };
    const rpc = f.states["/state/funding-health.json"].nanoRpc;
    Object.assign(rpc, { configuredPeers: 3,
      configuration: failure === "digest" ? "a".repeat(64) : rpcPeerSetId([...f.config.nanoRpcUrls, url]),
      standby: { inUse: failure !== "inactive", requestsPerMinute: failure === "quota" ? 11 : 10 },
      cooldowns: failure === "cooling" ? [{ peer: 2, until: NOW + 60_000 }] : [],
      ...(["reused-funding", "expired-funding", "expired-during-check"].includes(failure) && { lastReadAt: NOW - 25_000,
        fundingEvidenceExpiresAt: NOW + (failure === "expired-funding" ? 0 : 5_000) }),
      ...(failure === "initializing" && { lastReadAt: NOW - 61_000 }) });
    const report = await runOperationalCheck(f.config, f.deps);
    const ready = [null, "matching-with-lagging-peer", "reused-funding"].includes(failure);
    assert.equal(report.admission.nano, false);
    assert.equal(report.admission.near, ready);
    if (ready) {
      assert.ok(report.checks.some(c => c.stage === "nano-standby" && c.code === "nano-standby-covering-quorum"));
      assert.ok(report.checks.some(c => c.stage === "nano-payment-read-quorum" && c.code === "nano-payment-read-standby-unverified"));
    }
    if (failure === "expired-funding") assert.ok(report.checks.some(c => c.stage === "runtime-funding" && c.code === "nano-read-guard-stale"));
    if (failure === "expired-during-check") {
      assert.ok(report.checks.some(c => c.stage === "runtime-funding" && c.ok));
      assert.ok(report.checks.some(c => c.stage === "nano-funding-evidence-freshness" && c.code === "nano-read-guard-stale"));
    }
    if (failure === "mismatch") assert.ok(report.checks.some(c => c.stage === "nano-frontier-agreement" && c.code === "nano-standby-checkpoint-disagrees"));
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_STANDBY|standby\.example/);
  }
});

test("a regular Nano read that expires during a probe cannot verify workflow capital", async t => {
  let checkedAt = NOW;
  const f = fixture(({ body }) => {
    if (body?.action === "account_history") checkedAt = NOW + 6_000;
    return null;
  });
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.deps.now = () => checkedAt;
  const runtime = f.states["/state/funding-health.json"];
  runtime.nanoRpc.lastReadAt = NOW - 55_000;
  runtime.pause = { lastFailedAt: NOW - 10_000, recoveredAt: NOW - 5_000, code: "nano-rpc-read-quorum" };
  const report = await runOperationalCheck(f.config, f.deps);
  const find = stage => report.checks.find(check => check.stage === stage);
  assert.equal(find("runtime-funding")?.ok, true, "the sample is valid when the probe starts");
  assert.equal(find("workflow-nano-capital-nano-sing")?.code, "workflow-nano-capital-unverified");
  assert.equal(find("nano-funding-evidence-freshness")?.code, "nano-read-guard-stale");
  assert.deepEqual(report.admission, { nano: false, near: false, usdc: false, market: false });
  const requests = [];
  const config = { stateDir: f.config.stateDir, operationalReportFile: join(f.config.stateDir, "latest.json"),
    conversation: "near_check_alerts" };
  const retry = await deliverAlerts(config, { env: {}, now: () => checkedAt, call: async (_tool, args) => {
    requests.push(args);
    return { message: { id: args.message_id, recipient: EMBER, status: "queued" } };
  } });
  assert.equal(retry.messageId, undefined, "an initially healthy report cannot announce recovery after its funding evidence expires");
  assert.deepEqual(requests, []);
});

test("an exhausted fallback pair exposes an undersized cold standby scan budget without probing it", async t => {
  for (const [peerCooling, requestsPerMinute, coldPaymentScanRequests, expected] of [
    [false, 4, undefined, undefined], [true, 4, undefined, false], [true, 5, undefined, true],
    [true, 3, 4, false], [true, 4, 4, true],
  ]) {
    const f = fixture(({ url }) => {
      assert.notEqual(url.hostname, "standby.example");
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const url = "https://standby.example";
    f.config.nanoRpcUrls.push("https://nano-2.example");
    f.config.nanoStandby = { url, requestsPerMinute };
    Object.assign(f.states["/state/funding-health.json"].nanoRpc, {
      configuredPeers: 4, configuration: rpcPeerSetId([...f.config.nanoRpcUrls, url]),
      standby: { inUse: false, requestsPerMinute, coldPaymentScanRequests }, cooldowns: peerCooling ? [{ peer: 2, until: NOW + 60_000 }] : [],
    });
    const report = await runOperationalCheck(f.config, f.deps);
    const advisory = report.checks.find(c => c.stage === "nano-standby-cold-scan-budget");
    assert.equal(advisory?.ok, expected);
    if (expected === false) {
      assert.equal(advisory.code, "nano-standby-cold-scan-budget-insufficient");
      assert.deepEqual(advisory.domains, []);
    }
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  }
});

test("independent Nano peers must corroborate the runtime's confirmed checkpoint", async t => {
  const account = NANO_GENESIS_REPLY.contents.account;
  const block = { type: "state", account, representative: account, balance: "10000000000000000000000000000000",
    previous: "B".repeat(64), link: "C".repeat(64) };
  const anchor = { hash: hashBlock(block), blockCount: "10" };
  for (const [scenario, height, frontier, expected] of [
    ["agree", 10, anchor.hash, undefined],
    ["behind", 9, "B".repeat(64), "nano-confirmed-checkpoint-regressed"],
    ["conflict", 10, "C".repeat(64), "nano-confirmed-checkpoint-disagrees"],
    ["one-peer-behind", 10, anchor.hash, "nano-confirmed-checkpoint-unverified"],
    ["newer", 11, "D".repeat(64), undefined],
    ["newer-with-unconfirmed-history", 11, "D".repeat(64), "nano-confirmed-checkpoint-unverified"],
    ["newer-with-wrong-history", 11, "D".repeat(64), "nano-confirmed-checkpoint-unverified"],
    ["redundant-with-wrong-history", 11, "D".repeat(64), undefined],
    ["newest-unverified", 10, anchor.hash, "nano-confirmed-checkpoint-unverified"],
  ]) {
    const wrongHistory = ["newer-with-wrong-history", "redundant-with-wrong-history", "newest-unverified"].includes(scenario);
    const f = fixture(({ url, body }) => {
      if (!/^nano-\d/.test(url.hostname)) return null;
      const secondary = url.hostname === "nano-1.example";
      if (body.action === "account_info") {
        if (secondary && scenario === "one-peer-behind") return Response.json(nanoAccountInfo({ height: 9, frontier: "B".repeat(64) }));
        if (secondary && scenario === "newest-unverified") return Response.json(nanoAccountInfo({ height: 11, frontier: "D".repeat(64) }));
        return Response.json(nanoAccountInfo({ height, frontier, balance: block.balance }));
      }
      if (body.action === "account_history") return Response.json(rawHistory(body, null, height));
      if (body.action !== "block_info" || body.hash !== anchor.hash) return null;
      return Response.json({
        height: anchor.blockCount,
        confirmed: !secondary || scenario !== "newer-with-unconfirmed-history",
        contents: secondary && wrongHistory ? { ...block, link: "E".repeat(64) } : block,
      });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const rpc = f.states["/state/funding-health.json"].nanoRpc;
    if (["redundant-with-wrong-history", "newest-unverified"].includes(scenario)) {
      f.config.nanoRpcUrls.push("https://nano-2.example");
      rpc.configuredPeers = 3;
    }
    const { checkpoint } = rpc;
    checkpoint.confirmed = anchor;
    // A locally published head can be ahead of the last confirmed block.
    checkpoint.head = { hash: "A".repeat(64), blockCount: "11" };
    const report = await runOperationalCheck(f.config, f.deps);
    const check = report.checks.find(c => c.stage === "nano-frontier-agreement");
    assert.equal(check.code, expected, scenario);
    assert.equal(check.ok, expected === undefined, scenario);
    assert.ok(Object.values(report.admission).every(ready => ready === (expected === undefined)), scenario);
    const history = f.calls.filter(c => c.body?.action === "block_info" && c.body.hash === anchor.hash);
    assert.equal(history.length, height > 10 ? f.config.nanoRpcUrls.length : Number(scenario === "newest-unverified"), scenario);
    if (wrongHistory) {
      assert.deepEqual(report.checks.find(c => c.stage === "nano-node-1"),
        { stage: "nano-node-1", ok: false, code: "nano-confirmed-checkpoint-unverified", domains: [] }, scenario);
    }
    if (scenario === "newest-unverified") assert.ok(!report.checks.some(c => c.stage === "nano-liquidity"));
    assert.ok(!JSON.stringify(report).includes(anchor.hash), scenario);
  }
});

test("mismatched or malformed cooldown observations cannot hide live peer failures", async () => {
  for (const patch of [{ configuration: "a".repeat(64) }, { cooldowns: [{ peer: true, until: NOW + 60_000 }] }]) {
    const f = fixture(); Object.assign(f.states["/state/funding-health.json"].nanoRpc,
      { configuration: rpcPeerSetId(f.config.nanoRpcUrls), cooldowns: [], ...patch });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.ok(report.checks.some(check => check.stage === "runtime-funding" && !check.ok));
    assert.ok(f.calls.some(call => call.url.hostname === "nano-0.example"));
    assert.equal(report.admission.nano, false);
  }
});

test("retained paid output checks file metadata on both payment rails without disclosing URLs", async t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-retained-media-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const video = `run_noodle-Clip-${NOW - 1000}-1-012345abcdef.mp4`;
  const audio = `sing-Song-${NOW - 1000}-2-012345abcdef.mp3`;
  const expired = `sing-Expired-${NOW - 4000}-3-012345abcdef.mp3`;
  const image = `run_noodle-Image-${NOW - 1000}-4-012345abcdef.png`;
  writeFileSync(join(dir, video), "synthetic video");
  writeFileSync(join(dir, audio), "synthetic audio");
  writeFileSync(join(dir, image), "synthetic image");
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const funding = f.states["/state/funding-health.json"];
  funding.mediaRetentionMs = 2000;
  const content = text => ({ type: "text", text });
  const paymentTx = base58Encode(Buffer.alloc(32, 3)), id = "nq_recentMedia1";
  const usdcTx = base58Encode(Buffer.alloc(32, 4)), usdcId = "nq_recentMedia2";
  const near = f.states["/state/near-state.json"];
  near.consumedTx = { [paymentTx]: id, [usdcTx]: usdcId };
  near.quotes[id] = { id, status: "settled", outcome: "succeeded", payTx: paymentTx, paidYocto: "1",
    result: { content: [content(`Clip: ${f.config.site}/out/${video}`)] } };
  near.quotes[usdcId] = { ...near.quotes[id], id: usdcId, asset: "usdc", payTx: usdcTx, tokenContract: USDC_CONTRACTS.mainnet,
    result: { content: [content(`Image: ${f.config.site}/out/${image}`)] } };
  const nano = f.states["/state/gate-state.json"];
  nano.quotes.push({ id: "pay_private", status: "consumed", settled: true, result: { content: [
    content(`Song: ${f.config.nanoSite}/out/${audio}`),
    content(`Expired: ${f.config.nanoSite}/out/${expired}`),
    content(`External: https://external.example/out/${audio}`),
    content(`Traversal: ${f.config.nanoSite}/out/../${video}`),
  ] } });
  const seen = [];
  f.deps.lstat = (file, options) => {
    seen.push(file);
    return lstatSync(join(dir, basename(file)), options);
  };
  const verify = async (ok, code = undefined) => {
    seen.length = 0;
    const report = await runOperationalCheck(f.config, f.deps);
    const check = report.checks.find(({ stage }) => stage === "retained-paid-media");
    assert.equal(check?.ok, ok);
    assert.equal(check?.code, code);
    if (!ok) assert.deepEqual(check.domains, []);
    assert.doesNotMatch(JSON.stringify(report), /012345abcdef|pay_private|external\.example/);
  };
  await verify(true);
  assert.deepEqual(seen, [audio, video, image].map(file => join(f.config.outDir, file)));
  rmSync(join(dir, video));
  await verify(false, "paid-media-file-unavailable");
  symlinkSync(join(dir, audio), join(dir, video));
  await verify(false, "paid-media-file-unavailable");
  rmSync(join(dir, video));
  writeFileSync(join(dir, video), "");
  funding.ok = false;
  funding.code = "funding-underfunded";
  await verify(false, "paid-media-file-unavailable");
  funding.mediaRetentionMs = 500;
  await verify(true);
  assert.deepEqual(seen, []);
  funding.mediaRetentionMs = 0;
  await verify(false, "paid-media-file-unavailable");
  assert.ok(seen.includes(join(f.config.outDir, expired)));
});

test("the no-inference check distinguishes wallet read refusal from missing funding enforcement", async () => {
  for (const [stored, expected] of [["nano-rpc-frontier-regressed", "nano-rpc-frontier-regressed"],
    ["nano-checkpoint-unproven", "nano-checkpoint-unproven"], ["nano-checkpoint-storage-unavailable", "nano-checkpoint-storage-unavailable"],
    ["funding-state-durability-uncertain", "funding-state-durability-uncertain"],
    ["funding-state-unavailable", "funding-state-unavailable"], ["PRIVATE_PROVIDER_DETAILS", "funding-state-unavailable"]]) {
    const f = fixture();
    f.states["/state/funding-health.json"] = { v: 1, checkedAt: new Date(NOW).toISOString(), ok: false, code: stored };
    const report = await runOperationalCheck(f.config, f.deps);
    assert.ok(report.checks.some(check => check.stage === "runtime-funding" && check.code === expected));
    assert.deepEqual(report.admission, { nano: false, near: false, usdc: false, market: false });
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_PROVIDER_DETAILS/);
  }
});

test("a funding pause that recovers between probes leaves readiness open and reaches the existing durable alert queue", async () => {
  const f = fixture();
  const runtime = f.states["/state/funding-health.json"];
  const pause = { lastFailedAt: NOW - 10_000, recoveredAt: NOW - 5000, code: "nano-rpc-read-quorum" };
  runtime.pause = { ...pause, secret: "PRIVATE_RPC_URL" };
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(report.ok, true);
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.deepEqual(report.fundingPause, pause);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_RPC_URL/);

  const requests = [];
  const config = { stateDir: f.config.stateDir, operationalReportFile: join(f.config.stateDir, "latest.json"), conversation: "near_check_alerts" };
  const alert = { env: {}, now: () => NOW, call: async (_tool, args) => {
    requests.push(args);
    assert.equal(JSON.parse(readFileSync(join(config.stateDir, "alerts", args.message_id + ".json"), "utf8")).status, "pending");
    if (requests.length === 1) throw Error("lost response");
    return { message: { id: args.message_id, recipient: EMBER, status: "queued" } };
  } };
  assert.equal((await deliverAlerts(config, { ...alert, enqueueOnly: true })).messageId, undefined);
  assert.equal((await deliverAlerts(config, alert)).ok, false);
  assert.equal((await deliverAlerts(config, alert)).queued, 1);
  assert.equal((await deliverAlerts(config, alert)).queued, 0);
  assert.deepEqual(requests[0], requests[1]);
  assert.match(requests[0].text, /wallet funding paused and recovered/);
  assert.match(requests[0].text, /reported nano-rpc-read-quorum/);
  assert.doesNotMatch(requests[0].text, /PRIVATE_RPC_URL|FAILED/);

  runtime.pause = { ...pause, lastFailedAt: NOW - 4000, recoveredAt: NOW - 3000 };
  await runOperationalCheck(f.config, f.deps);
  assert.equal((await deliverAlerts(config, alert)).queued, 1);
  assert.notEqual(requests[2].message_id, requests[0].message_id);
});

test("ongoing, expired, or invalid pause history cannot announce a funding recovery", async () => {
  const f = fixture(), runtime = f.states["/state/funding-health.json"];
  for (const pause of [
    { lastFailedAt: NOW - 5000, recoveredAt: null },
    { lastFailedAt: NOW - 5000, recoveredAt: NOW + 5 },
    { lastFailedAt: NOW - 16 * 60_000, recoveredAt: NOW - 15 * 60_000 - 1 },
    { lastFailedAt: NOW - 5000, recoveredAt: NOW - 6000 },
  ]) {
    runtime.pause = pause;
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, true); assert.equal(report.fundingPause, undefined);
  }
  runtime.pause = { lastFailedAt: NOW - 10_000, recoveredAt: NOW - 5000, code: "nano-rpc-read-quorum" };
  runtime.ok = false; runtime.code = "funding-state-unavailable";
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(report.fundingPause, undefined); assert.equal(report.admission.near, false);
});

test("stale, disabled, underfunded or stuck live reservations fail independently of the public site", async () => {
  for (const change of [
    { checkedAt: new Date(NOW - 61_000).toISOString() }, { enforced: false }, { protectTransfers: false },
    { balanceRaw: "299" }, { reservedRaw: "NaN" }, { ok: false }, { activeRuns: 1, oldestStartedAt: NOW - 46 * 60_000 }, { runTimeoutMs: null },
  ]) {
    const f = fixture();
    Object.assign(f.states["/state/funding-health.json"], change);
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, false);
    assert.ok(report.checks.some(c => c.stage === "runtime-funding" && !c.ok));
    assert.ok(report.checks.some(c => c.stage === "mcp-discovery" && c.ok));
  }
});

test("stuck scope observations use the operator's execution limit plus reconciliation grace", async () => {
  const f = fixture(), state = f.states["/state/funding-health.json"];
  Object.assign(state, { runTimeoutMs: 2 * 3_600_000, activeRuns: 1, oldestStartedAt: NOW - 60 * 60_000 });
  assert.equal((await runOperationalCheck(f.config, f.deps)).ok, true);
  state.oldestStartedAt = NOW - 136 * 60_000;
  const report = await runOperationalCheck(f.config, f.deps);
  assert.ok(report.checks.some(c => c.stage === "runtime-funding" && c.code === "funding-run-stuck"));
});

test("API-funded readiness requires proof of live Nano creator reservations", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  useApiProvider(f);
  const funding = report => report.checks.find(c => c.stage === "runtime-funding");
  assert.equal(funding(await runOperationalCheck(f.config, f.deps)).ok, true);
  delete f.states["/state/funding-health.json"].creatorReservations;
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(funding(report).code, "funding-not-enforced");
  assert.equal(report.admission.near, false);
  assert.equal(report.admission.usdc, false);
});

test("disabled, stale or insufficient Nano read enforcement cannot be hidden by fresh funding telemetry", async () => {
  for (const change of [{ enforced: false }, { networkPeers: 1 }, { readablePeers: 1 }, { configuredPeers: 1 }, { lastReadAt: NOW - 61_000 }]) {
    const f = fixture(); Object.assign(f.states["/state/funding-health.json"].nanoRpc, change);
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, false); assert.equal(report.admission.nano, false);
    assert.ok(report.checks.some(c => c.stage === "runtime-funding" && !c.ok));
  }
});

test("monitoring rejects a missing or wrong-wallet checkpoint without copying it to the public report", async () => {
  for (const change of [null, { account: "invalid" }, { networkGenesis: "F".repeat(64) }, { head: { hash: "A".repeat(64), blockCount: "9" } }]) {
    const f = fixture(), rpc = f.states["/state/funding-health.json"].nanoRpc;
    rpc.checkpoint = change === null ? null : { ...rpc.checkpoint, ...change };
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, false); assert.equal(report.admission.nano, false);
    assert.ok(report.checks.some(c => c.code === "nano-checkpoint-unavailable"));
    assert.doesNotMatch(JSON.stringify(report), /networkGenesis|blockCount|nano_3/);
  }
});

test("missing startup policy or writer protection fails the existing no-inference runtime probe", async () => {
  for (const proof of [undefined, { enforced: false, requiredState: true }, { enforced: true, requiredState: false }]) {
    const f = fixture(); f.states["/state/funding-health.json"].writerProtection = proof;
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, false); assert.equal(report.admission.nano, false);
    assert.ok(report.checks.some(c => c.stage === "runtime-funding" && !c.ok));
  }
});

test("loss of the separate Nano ingress is visible without executing tools or disabling the NEAR rail", async () => {
  const f = fixture(({ url }) => url.hostname === "nano-site.example" ? new Response("PRIVATE_ERROR", { status: 503 }) : null);
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(report.admission.nano, false); assert.equal(report.admission.near, true);
  assert.ok(report.checks.some(c => c.stage === "nano-mcp-discovery" && !c.ok));
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_ERROR/);
});

test("periodic readiness verifies fresh enforced refund funding and each asset's admission capacity", async () => {
  for (const change of [{ enforced: false }, { checkedAt: NOW - 60_001 }, { ok: false }, { canQuoteUsdc: false },
    { canQuoteUsdc: false, usdcCode: "USDC_FUNDING_UNAVAILABLE" }]) {
    const f = fixture(({ url }) => url.pathname === "/near/health" ? Response.json({ active: true, network: "mainnet", merchant: "nanoodle.near",
      watcher: { listening: true, lastScanAt: new Date(NOW).toISOString(), height: 100, backfilling: false },
      funding: { enforced: true, ok: true, checkedAt: NOW, canQuoteNear: true, canQuoteUsdc: true, ...change } }) : null);
    const result = await runOperationalCheck(f.config, f.deps);
    assert.equal(result.ok, false); assert.equal(result.admission.usdc, false);
    if (change.canQuoteUsdc === false) assert.equal(result.admission.near, true);
    else assert.equal(result.admission.near, false);
    if (change.usdcCode) assert.ok(result.checks.some(check => check.stage === "usdc-refund-admission"
      && check.code === "usdc-refund-funding-unavailable"));
  }
});

test("independent token reads preserve native readiness unless a paid USDC claim needs the missing balance", async () => {
  for (const paid of [false, true]) {
    const f = fixture(({ body }) => body?.params?.method_name === "ft_balance_of" ? new Response(null, { status: 503 }) : null);
    if (paid) f.states["/state/near-state.json"].quotes.paid = { id: "paid", asset: "usdc", status: "paid", paidYocto: "17" };
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.admission.near, !paid);
    assert.equal(report.admission.usdc, false);
    assert.ok(report.checks.some(c => c.stage === "near-fee-and-balance-reads" && c.ok));
    assert.ok(report.checks.some(c => c.stage === "usdc-funding-reads" && c.code === "usdc-refund-funding-unavailable"));
    assert.equal(report.checks.some(c => c.stage === "usdc-liquidity"), false);
  }
});

test("independent funding rejects a balance before a refund finalized during the read", async t => {
  for (const fallback of [false, true]) {
    let completed = false;
    const f = fixture(({ url, body }, _config, states) => {
      if (body?.params?.request_type === "view_account" && url.hostname === "near-0.example") {
        const key = "/state/near-state.json";
        states[key] = { ...states[key], meta: { refundFinalHeight: 101 } };
        completed = true;
      }
      if (!fallback || !completed || url.hostname !== "near-1.example") return null;
      const rpc = result => Response.json({ jsonrpc: "2.0", id: body.id, result });
      const at = { block_height: 101, block_hash: "post-refund" };
      if (body?.method === "block") {
        return rpc({ header: { height: 101, hash: at.block_hash, timestamp_nanosec: String(BigInt(NOW) * 1_000_000n) } });
      }
      if (body?.method !== "query" || body.params.block_id !== at.block_hash) return null;
      if (body.params.request_type === "view_access_key") return rpc({ permission: "FullAccess", nonce: 101, ...at });
      if (body.params.request_type === "view_account") return rpc({ amount: "1000000000000000000000000", storage_usage: 500, ...at });
      const result = body.params.method_name === "ft_balance_of" ? "1000000" : { total: "1" };
      return rpc({ result: [...Buffer.from(JSON.stringify(result))], ...at });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    const proof = report.checks.find(c => c.stage === "near-fee-and-balance-reads");
    assert.equal(proof.ok, fallback);
    assert.equal(proof.code, fallback ? undefined : "near-refund-balance-before-checkpoint");
    assert.deepEqual(report.admission, { nano: true, near: fallback, usdc: fallback, market: true });
    assert.ok(f.calls.some(c => c.url.hostname === "near-1.example" && c.body?.params?.request_type === "view_account"
      && c.body.params.block_id === (fallback ? "post-refund" : "same-block")));
    assert.doesNotMatch(JSON.stringify(report), /post-refund|block_height|refundFinalHeight/);
  }
});

test("same-block funding disagreement is scoped to the assets that depend on the read", async t => {
  for (const [caseName, request, value, debt, nativeReady, tokenReady] of [
    ["native balance", "view_account", { amount: "900000000000000000000000", storage_usage: 500 }, false, false, false],
    ["native storage", "view_account", { amount: "1000000000000000000000000", storage_usage: 501 }, false, false, false],
    ["signing nonce", "view_access_key", { permission: "FullAccess", nonce: 101 }, false, false, false],
    ["gas cost", "gas_price", { gas_price: "1000000000000" }, false, false, false],
    ["token balance", "ft_balance_of", "900000", false, true, false],
    ["token refund debt", "ft_balance_of", "900000", true, false, false],
    ["token registration", "storage_balance_of", null, false, true, false],
  ]) {
    const f = fixture(({ url, body }) => {
      const params = body?.params;
      if (url.hostname !== "near-1.example") return null;
      if (body.method === "gas_price" && request === "gas_price" && params[0] === "same-block") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: value });
      }
      if (params?.block_id !== "same-block" || (params.method_name ?? params.request_type) !== request) return null;
      const view = params.method_name ? { result: [...Buffer.from(JSON.stringify(value))] } : value;
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { block_hash: "same-block", block_height: 100, ...view } });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    if (debt) f.states["/state/near-state.json"].quotes.paid = { id: "paid", asset: "usdc", status: "paid", paidYocto: "17" };
    const report = await runOperationalCheck(f.config, f.deps);
    assert.deepEqual(report.admission, { nano: true, near: nativeReady, usdc: tokenReady, market: true }, caseName);
    const token = request.startsWith("ft_") || request.startsWith("storage_");
    const asset = token ? "usdc" : "near";
    assert.ok(report.checks.some(c => c.code === `${asset}-funding-peers-disagree`
      && c.stage === `${asset}-funding-peer-1`), caseName);
    assert.doesNotMatch(JSON.stringify(report), /same-block|900000|near-1\.example/);
  }
});

test("unavailable corroboration reports an advisory and keeps the proven funding source usable", async t => {
  for (const request of ["view_account", "ft_balance_of"]) {
    const f = fixture(({ url, body }) => url.hostname === "near-1.example" && body?.params?.block_id === "same-block"
      && (body.params.method_name ?? body.params.request_type) === request ? new Response(null, { status: 503 }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    const asset = request === "view_account" ? "near" : "usdc";
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
    assert.deepEqual(report.checks.find(c => c.stage === `${asset}-funding-peer-1`),
      { stage: `${asset}-funding-peer-1`, ok: false, code: `${asset}-funding-peer-proof-unavailable`, domains: [] });
  }
});

test("a slightly lagging funding peer corroborates the common block without replacing the balance used for refunds", async t => {
  const f = fixture(({ body, url }) => {
    const params = body?.params;
    const lagging = url.hostname === "near-1.example";
    const reply = result => Response.json({ id: body.id, result });
    if (body?.method === "block" && (params.block_id === 99 || lagging)) {
      return reply({ header: { height: 99, hash: "overlap", timestamp_nanosec: String(BigInt(NOW) * 1_000_000n) } });
    }
    if (body?.method !== "query" || params.block_id !== "overlap") return null;
    const at = { block_hash: "overlap", block_height: 99 };
    if (params.request_type === "view_account") return reply({ ...at, amount: "1", storage_usage: 500 });
    if (params.request_type === "view_access_key") return reply({ ...at, permission: "FullAccess", nonce: 99 });
    const token = params.method_name === "ft_balance_of" ? "1000000" : { total: "1" };
    return reply({ ...at, result: [...Buffer.from(JSON.stringify(token))] });
  });
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  for (const asset of ["near", "usdc"]) assert.ok(report.checks.some(c => c.stage === `${asset}-funding-peer-1` && c.ok));
  assert.deepEqual(f.calls.filter(({ body }) => body?.params?.request_type === "view_account")
    .map(({ url, body }) => [url.hostname, body.params.block_id]).sort(),
  [["near-0.example", "overlap"], ["near-0.example", "same-block"], ["near-1.example", "overlap"]]);
});

test("a refund finalized during the corroboration also advances the minimum funding block", async t => {
  const f = fixture(({ url, body }, _config, states) => {
    if (url.hostname === "near-1.example" && body?.params?.block_id === "same-block"
      && body.params.request_type === "view_account") states["/state/near-state.json"].meta = { refundFinalHeight: 101 };
    return null;
  });
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.admission, { nano: true, near: false, usdc: false, market: true });
  assert.ok(report.checks.some(c => c.stage === "refund-liquidity-accounting" && c.code === "near-refund-balance-before-checkpoint"));
});

test("independent refund headroom distinguishes paid liabilities from the next quote fee", async t => {
  const costs = nearRefundCosts(nearProtocol({ chainId: "mainnet" }), "100000000");
  const claims = nearRefundClaims({ quotes: {}, refunds: {} });
  const storageUsage = 500;
  const nearBalance = nearFundingNeed({ claims, costs, storageUsage, extraAsset: "near" });
  const f = fixture(({ body }) => body?.params?.request_type === "view_account" && body.params.block_id
    ? Response.json({ jsonrpc: "2.0", id: body.id, result: { block_height: 100, block_hash: "same-block", amount: nearBalance.toString(), storage_usage: storageUsage } })
    : null);
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const report = await runOperationalCheck(f.config, f.deps);
  const check = stage => report.checks.find(c => c.stage === stage);
  assert.equal(check("near-liquidity").ok, true);
  assert.equal(check("near-independent-refund-headroom").ok, true);
  assert.equal(check("usdc-independent-refund-headroom").code, "independent-refund-headroom-insufficient");
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: false, market: true });
});

test("retained NEAR and USDC quotes share refund gas and warn before deposits arrive", async t => {
  const storageUsage = 500;
  const costs = nearRefundCosts(nearProtocol({ chainId: "mainnet" }), "100000000");
  const expiresAt = NOW - 3_660_000, retainThrough = expiresAt + 3_600_000;
  const quotes = {
    native: { id: "native", asset: "near", status: "pending", amountYocto: "500", expiresAt: NOW + 1000 },
    token: { id: "token", asset: "usdc", status: "expired", amountYocto: "12347", expiresAt },
    paid: { id: "paid", asset: "usdc", status: "paid", paidYocto: "17" },
  };
  const meta = { paymentWatch: { coveredThroughMs: retainThrough } };
  const claims = nearRefundClaims({ quotes, refunds: {}, meta }, { now: NOW });
  const threshold = nearFundingNeed({ claims, costs, storageUsage, pending: true });
  assert.equal(claims.pendingNativeRefunds, 1);
  assert.equal(claims.pendingTokenRefunds, 1);
  let amount = threshold - 1n;
  const f = fixture(({ body }) => body?.params?.request_type === "view_account" && body.params.block_id
    ? Response.json({ id: body.id, result: { block_height: 100, block_hash: "same-block", amount: amount.toString(), storage_usage: storageUsage } })
    : null);
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const ledger = f.states["/state/near-state.json"];
  Object.assign(ledger, { quotes, meta });
  bindFixturePayments(ledger, "paid");
  const stage = "near-open-quote-refund-fees";
  let report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  assert.deepEqual(report.checks.find(c => c.stage === stage),
    { stage, ok: false, code: "near-open-quote-refund-fees-underfunded", domains: [] });
  assert.doesNotMatch(JSON.stringify(report), /"12347"|"pendingNativeRefunds"|"pendingTokenRefunds"/);

  amount = threshold;
  report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.find(c => c.stage === stage), { stage, ok: true });

  // Once the watcher has scanned past the retained deadline, the expired
  // token quote can no longer contribute a potential new refund.
  amount = threshold - 1n;
  meta.paymentWatch.coveredThroughMs = retainThrough + 1;
  report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.find(c => c.stage === stage), { stage, ok: true });
});

test("an independently proven USDC refund shortfall pauses both quote rails", async t => {
  const f = fixture();
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.states["/state/near-state.json"].quotes.paid = { id: "paid", asset: "usdc", status: "paid", paidYocto: "1000001" };
  bindFixturePayments(f.states["/state/near-state.json"], "paid");
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.admission, { nano: true, near: false, usdc: false, market: true });
  assert.ok(report.checks.some(c => c.stage === "near-independent-refund-headroom" && c.code === "independent-usdc-refund-debt-uncovered"));
});

test("an unverified outgoing refund alerts immediately while its principal remains in the accounting", async () => {
  const f = fixture();
  f.states["/state/near-state.json"].refunds.pending = { id: "pending", paymentId: "paid", amountYocto: "17",
    status: "signed", lastError: "RPC_HTTP", outcomeUnverified: true, createdAt: NOW - 1000 };
  const report = await runOperationalCheck(f.config, f.deps);
  assert.ok(report.checks.some(check => check.stage === "near-refund-outcome-unverified"
    && check.code === "near-refund-outcome-unverified"));
  assert.ok(report.checks.some(check => check.stage === "refund-liquidity-accounting" && check.ok));
  assert.equal(report.admission.near, true);
  assert.equal(JSON.stringify(report).includes("paymentId"), false);
});

test("historical NEAR scan delays reach the existing alert route while a fresh tip remains ready", async t => {
  let backfilling = true;
  const f = fixture(({ url }) => url.pathname === "/near/health" ? Response.json({ active: true, network: "mainnet", merchant: "nanoodle.near",
    watcher: { listening: true, lastScanAt: new Date(NOW).toISOString(), height: 100, backfilling },
    funding: { enforced: true, ok: true, checkedAt: NOW, canQuoteNear: true, canQuoteUsdc: true } }) : null);
  const dir = f.config.stateDir;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const started = NOW - 300_000;
  const first = finishOperationalReport(dir, [], started, { nearBackfilling: true });
  assert.equal(first.ok, true, "a newly observed backfill gets time to complete");
  assert.equal(first.nearBackfillSince, started);
  assert.equal(finishOperationalReport(dir, [], NOW - 1).nearBackfillSince, started, "missing observations do not clear the episode");
  f.config.invocationId = "a".repeat(32);
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(report.ok, false);
  assert.equal(report.nearBackfillSince, started);
  assert.equal(report.admission.near, true);
  assert.equal(report.admission.usdc, true);
  assert.ok(report.checks.some(c => c.stage === "near-payment-watcher" && c.ok));
  const event = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: f.config.invocationId,
    MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" }, report, NOW);
  assert.match(event.text, /near-watcher-backfill=near-watcher-backfill-delayed/);
  assert.match(event.text, /readiness advisory/);
  assert.equal((await runOperationalCheck(f.config, f.deps)).incidentId, report.incidentId);
  backfilling = false;
  const recovered = await runOperationalCheck(f.config, f.deps);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.nearBackfillSince, undefined);
  backfilling = true;
  assert.equal((await runOperationalCheck(f.config, f.deps)).nearBackfillSince, NOW);
});

test("watcher readiness rejects malformed heights, impossible leads and unknown backfill status", async t => {
  for (const [change, code] of [[{ height: "Infinity" }, "near-watcher-observation-invalid"], [{ height: 221 }, "near-watcher-ahead"],
    [{ backfilling: null }, "near-watcher-observation-invalid"]]) {
    const f = fixture(({ url }) => url.pathname === "/near/health" ? Response.json({ active: true, network: "mainnet", merchant: "nanoodle.near",
      watcher: { listening: true, lastScanAt: new Date(NOW).toISOString(), height: 100, backfilling: false, ...change },
      funding: { enforced: true, ok: true, checkedAt: NOW, canQuoteNear: true, canQuoteUsdc: true } }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.admission.near, false);
    assert.equal(report.admission.usdc, false);
    assert.ok(report.checks.some(c => c.stage === "near-payment-watcher" && c.code === code));
  }
});

test("a healthy idle NEAR watcher still needs proof that its RPCs can discover a real receipt", async t => {
  const payer = "private-canary.near", paymentTx = base58Encode(Buffer.alloc(32, 3));
  const receiptId = base58Encode(Buffer.alloc(32, 4)), receiptBlock = base58Encode(Buffer.alloc(32, 5));
  const timeoutMethods = { transaction: "tx", block: "block", "account-changes": "EXPERIMENTAL_changes",
    "receipt-lookup": "EXPERIMENTAL_receipt_to_tx" };
  for (const scenario of ["complete", "empty-changes", "wrong-transaction", "stale-proof", "no-history", ...Object.keys(timeoutMethods)]) {
    const f = fixture(({ url, body }, config) => {
      if (!url.hostname.startsWith("near-") || !body) return null;
      const json = result => Response.json({ jsonrpc: "2.0", id: body.id, result });
      const merchant = config.merchant;
      if (url.hostname === "near-1.example" && body.method === timeoutMethods[scenario]
        && (body.method !== "block" || body.params.block_id === receiptBlock)) {
        throw new DOMException("PRIVATE_TIMEOUT_DETAIL", "TimeoutError");
      }
      if (body.method === "tx") {
        assert.deepEqual(body.params, { tx_hash: paymentTx, sender_account_id: payer, wait_until: "NONE" });
        if (scenario === "no-history" && url.hostname === "near-1.example") {
          return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, cause: { name: "UNKNOWN_TRANSACTION" } } });
        }
        return json({ final_execution_status: "FINAL", status: { SuccessValue: "" },
          transaction: { hash: paymentTx, signer_id: payer, receiver_id: merchant, actions: [{ Transfer: { deposit: "1" } }] },
          receipts_outcome: [{ id: receiptId, block_hash: receiptBlock, outcome: { executor_id: merchant, status: { SuccessValue: "" } } }] });
      }
      if (body.method === "block" && body.params.block_id === receiptBlock) {
        return json({ header: { height: 80, hash: receiptBlock } });
      }
      if (body.method === "EXPERIMENTAL_changes") {
        assert.deepEqual(body.params, { changes_type: "account_changes", account_ids: [merchant, USDC_CONTRACTS.mainnet],
          block_id: receiptBlock });
        return json({ block_hash: receiptBlock, changes: scenario === "empty-changes" ? []
          : [{ cause: { type: "receipt_processing", receipt_hash: receiptId }, change: { account_id: merchant } }] });
      }
      if (body.method === "EXPERIMENTAL_receipt_to_tx") {
        assert.deepEqual(body.params, { receipt_id: receiptId, block_height: 80 });
        return json({ transaction_hash: scenario === "wrong-transaction" && url.hostname === "near-1.example" ? receiptId : paymentTx,
          sender_account_id: payer });
      }
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.canaryPayer = { accountId: payer, maxNear: "0.01", publicKey: "ed25519:private-canary-key" };
    f.config.nearDiscoveryReport = "/discovery/latest.json";
    f.states[f.config.nearDiscoveryReport] = { v: 1, paymentTx, checkedAt: new Date(NOW - (scenario === "stale-proof"
      ? 27 * 3600_000 + 1 : 60_000)).toISOString() };
    const report = await runOperationalCheck(f.config, f.deps);
    const find = stage => report.checks.find(c => c.stage === stage);
    assert.equal(find("near-payment-watcher")?.ok, true);
    assert.equal(find("near-canary-discovery-proof")?.ok, scenario !== "stale-proof");
    if (scenario === "stale-proof") {
      assert.equal(find("near-canary-discovery-proof").code, "near-discovery-canary-proof-stale");
      assert.ok(f.calls.every(call => call.body?.method !== "tx"));
    } else {
      assert.equal(find("near-payment-discovery")?.ok, scenario !== "empty-changes");
      assert.equal(find("near-discovery-peer-1")?.ok, scenario === "complete");
      if (scenario !== "complete") assert.deepEqual(find("near-discovery-peer-1").domains, []);
      if (scenario === "no-history") assert.equal(find("near-discovery-peer-1").code, "UNKNOWN_TRANSACTION");
      if (timeoutMethods[scenario]) assert.equal(find("near-discovery-peer-1").code, `near-discovery-${scenario}-timeout`);
    }
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
    assert.ok(!JSON.stringify(report).includes(paymentTx));
    assert.ok(!JSON.stringify(report).includes(payer));
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_TIMEOUT_DETAIL/);
  }
});

test("scheduled readiness separates watcher failure from refund proof, shortfall and stale funding", async t => {
  for (const [code, expected] of [
    ["NEAR_FUNDING_UNAVAILABLE", "near-refund-funding-unavailable"],
    ["NEAR_FUNDING_INSUFFICIENT", "near-refund-funding-insufficient"],
    ["NEAR_FUNDING_STALE", "near-refund-funding-stale"],
    ["PRIVATE_UPSTREAM_DETAIL", "near-refund-funding-unhealthy"],
  ]) {
    const f = fixture(({ url }) => url.pathname === "/near/health" ? Response.json({
      active: true, network: "mainnet", merchant: "nanoodle.near",
      watcher: { listening: false, lastScanAt: new Date(NOW).toISOString(), height: 100 },
      funding: { enforced: true, ok: false, checkedAt: NOW, code },
    }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.admission.near, false);
    assert.equal(report.admission.usdc, false);
    assert.ok(report.checks.some(c => c.stage === "near-payment-watcher" && c.code === "near-watcher-stale"));
    assert.ok(report.checks.some(c => c.stage === "near-refund-funding" && c.code === expected));
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_UPSTREAM_DETAIL/);
  }
});

test("the monitor verifies the completed canary checkout with read-only, redacted requests", async t => {
  const id = "nq_settledTest1", payer = "private-canary.near";
  const paymentTx = base58Encode(Buffer.alloc(32, 3)), refundTx = base58Encode(Buffer.alloc(32, 4));
  const marker = "3afd12ab9de1a228", sample = "nanoodle sample apple beach birch brook cloud fern garden hill";
  const lostOutput = "The result text was not retained across a server restart; the run is not repeated.";
  const checkoutPaths = [`/pay/${id}`, `/near/status/${id}`, `/near/watch/${id}`, `/near/result/${id}`];
  const checkout = "near-settled-checkout", page = "near-settled-payment-page", graph = "near-settled-payment-workflow";
  const stream = "near-settled-payment-stream", result = "near-settled-payment-result";
  const stages = [checkout, page, graph, stream, result].sort();
  const invalidReceipt = "near-settled-payment-receipt-invalid", invalidStream = "near-settled-payment-stream-invalid";
  const invalidResult = "near-settled-payment-result-invalid", missingGraph = "near-settled-payment-workflow-missing";
  const missingOutput = "near-settled-payment-output-unavailable";
  const outputMismatch = "near-settled-payment-output-mismatch", invalidOutputProof = "near-settled-payment-output-proof-invalid";
  for (const [scenario, errors] of [
    ["complete", {}], ["plain-words", {}], ["prefixed-marker", {}], ["older-proof", {}], ["receipt-only", { [result]: missingOutput }],
    ["wrong-marker", { [result]: outputMismatch }], ["invalid-proof-digest", { [result]: invalidOutputProof }],
    ["page", { [page]: "near-settled-payment-page-invalid" }],
    ["status", { [checkout]: invalidReceipt }], ["unbalanced", { [checkout]: invalidReceipt, [stream]: invalidStream, [result]: invalidResult }],
    ["status-outage", { [checkout]: "http-503", [graph]: "http-503" }],
    ["stream", { [stream]: invalidStream }], ["result", { [result]: invalidResult }],
    ["different-graph", { [stream]: invalidStream }], ["missing-graph", { [graph]: missingGraph, [stream]: invalidStream }],
    ["missing-graph-and-output", { [graph]: missingGraph, [stream]: invalidStream, [result]: missingOutput }],
    ["pruned", {}], ["missing", {}],
  ]) {
    const charged = scenario === "unbalanced" ? "21" : "20";
    const receipt = { rail: "near", network: "mainnet", paymentId: id, outcome: "succeeded",
      deposit: { txHash: paymentTx, yocto: "100" }, charged: { yocto: charged },
      refund: { status: "sent", txHash: refundTx, yocto: "80", to: payer } };
    const workflow = { v: 1, status: "succeeded", nodes: [{ id: "extract", status: "done" }], links: [] };
    const view = { paymentId: id, status: "settled", done: true, receipt,
      ...(!["missing-graph", "missing-graph-and-output"].includes(scenario) && { workflow }) };
    const f = fixture(({ url, init, body }) => {
      if (url.hostname.startsWith("near-") && body?.method === "tx") {
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, cause: { name: "UNKNOWN_TRANSACTION" } } });
      }
      if (!checkoutPaths.includes(url.pathname)) return null;
      assert.equal(init.method || "GET", "GET");
      assert.equal(body, null);
      if (url.pathname.startsWith("/pay/")) return new Response(scenario === "page"
        ? "<h1>Wrong page</h1>" : '<div id="near-payment"><div id="pay-result"></div></div>',
      { headers: { "content-type": "text/html" } });
      if (url.pathname.startsWith("/near/status/")) {
        if (scenario === "status-outage") return new Response(null, { status: 503 });
        return Response.json(scenario === "status" ? { ...view, receipt: null } : view);
      }
      if (url.pathname.startsWith("/near/watch/")) {
        assert.equal(url.search, "?run=1");
        const frame = scenario === "stream" ? { ...view, done: false } : view;
        const streamView = scenario === "different-graph" ? { ...frame, workflow: { ...workflow, links: [1] } } : frame;
        return new Response(`event: status\ndata: ${JSON.stringify(streamView)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const text = ["receipt-only", "missing-graph-and-output"].includes(scenario) ? lostOutput
        : scenario === "prefixed-marker" ? `NANOODLE_OK:${marker}`
          : scenario === "plain-words" ? sample
          : scenario === "wrong-marker" ? "0000000000000000" : marker;
      return Response.json(scenario === "result" ? { status: "settled" } : {
        content: [{ type: "text", text }, { type: "text", text: "PRIVATE_RECEIPT_TEXT" }], structuredContent: { receipt },
      }, { status: scenario === "result" ? 202 : 200 });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.canaryPayer = { accountId: payer, maxNear: "0.01", publicKey: "ed25519:private-canary-key" };
    f.config.nearDiscoveryReport = "/discovery/latest.json";
    f.config.invocationId = ID.replaceAll("-", "");
    const expected = scenario === "plain-words" ? sample : scenario === "prefixed-marker" ? `NANOODLE_OK:${marker}` : marker;
    const outputSha256 = createHash("sha256").update(expected).digest("hex");
    f.states[f.config.nearDiscoveryReport] = { v: 1, paymentTx, checkedAt: new Date(NOW - 60_000).toISOString(),
      ...(scenario !== "older-proof" && { outputSha256: scenario === "invalid-proof-digest" ? null : outputSha256 }) };
    const ledger = f.states[join(f.config.outDir, "near-state.json")];
    const finishedAt = NOW - (scenario === "pruned" ? SETTLED_NEAR_QUOTE_RETENTION_MS + 1 : 120_000);
    const quote = { id, payTx: paymentTx, payer, status: "settled", outcome: "succeeded", paidYocto: "100", finishedAt,
      refundId: id, settlement: { chargedYocto: charged, refundYocto: "80" } };
    ledger.consumedTx = { [paymentTx]: id };
    ledger.quotes = ["missing", "pruned"].includes(scenario) ? {} : { [id]: quote };
    ledger.refunds = { [id]: { id, paymentId: id, amountYocto: "80", reason: "change", to: payer,
      status: "sent", txHash: refundTx, sentAt: finishedAt } };
    const report = await runOperationalCheck(f.config, f.deps);
    const proof = report.checks.find(({ stage }) => stage === "near-settled-checkout-proof");
    const observed = report.checks.filter(({ stage }) => stages.includes(stage));
    assert.equal(proof?.ok, scenario !== "missing", scenario);
    if (scenario === "missing") assert.equal(proof.code, "near-checkout-canary-record-invalid");
    if (["pruned", "missing"].includes(scenario)) assert.deepEqual(observed, []);
    else {
      assert.deepEqual(observed.map(({ stage }) => stage), stages);
      assert.deepEqual(Object.fromEntries(observed.filter(({ ok }) => !ok).map(({ stage, code }) => [stage, code])), errors, scenario);
      for (const failure of observed.filter(({ ok }) => !ok)) assert.deepEqual(failure.domains, [], scenario);
    }
    const requests = f.calls.filter(({ url }) => checkoutPaths.includes(url.pathname));
    assert.deepEqual(requests.map(({ url }) => url.pathname), ["pruned", "missing"].includes(scenario) ? [] : checkoutPaths);
    const reportText = JSON.stringify(report);
    for (const value of [id, payer, paymentTx, refundTx, marker, sample, outputSha256, lostOutput, "PRIVATE_RECEIPT_TEXT"]) assert.ok(!reportText.includes(value));
    if (["missing-graph-and-output", "wrong-marker", "invalid-proof-digest"].includes(scenario)) {
      const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: f.config.invocationId,
        MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" }, report, NOW);
      for (const code of Object.values(errors)) assert.ok(alert.text.includes(code));
      for (const value of [id, payer, paymentTx, refundTx, marker, outputSha256, lostOutput]) assert.ok(!alert.text.includes(value));
    }
  }
});

test("a stale node is reported while a fresh fallback remains usable; loss of all fresh NEAR nodes blocks that rail", async () => {
  for (const both of [false, true]) {
    const f = fixture(({ url, body }) => {
      if ((both ? url.hostname.startsWith("near-") : url.hostname === "near-0.example") && body.method === "block") {
        return Response.json({ id: body.id, result: { header: { height: 100, hash: "old", timestamp_nanosec: String(BigInt(NOW - 180_000) * 1_000_000n) } } });
      }
    });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, false); assert.equal(report.admission.near, !both); assert.equal(report.admission.nano, true);
    assert.ok(report.checks.some(c => c.code === "near-finalized-head-stale"));
  }
});

test("nearby NEAR finalized heads must agree at each endpoint's observed height", async t => {
  for (const kind of ["fork", "agree", "wrong-height", "missing"]) {
    const f = fixture(({ url, body }) => {
      if (!url.hostname.startsWith("near-") || body?.method !== "block") return;
      const header = (height, hash) => Response.json({ id: body.id,
        result: { header: { height, hash, timestamp_nanosec: String(BigInt(NOW) * 1_000_000n) } } });
      if (url.hostname === "near-1.example" && body.params.finality === "final") return header(99, "observed-99");
      if (url.hostname === "near-2.example" && body.params.finality === "final") return header(98, "observed-98");
      if (url.hostname === "near-0.example" && body.params.block_id === 98) return header(98, "observed-98");
      if (url.hostname === "near-0.example" && body.params.block_id === 99) {
        if (kind === "missing") return new Response("unavailable", { status: 503 });
        return header(kind === "wrong-height" ? 98 : 99, kind === "fork" ? "private-other-fork" : "observed-99");
      }
    });
    f.config.nearRpcUrls.push("https://near-2.example");
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    const expected = kind === "agree" ? { stage: "near-rpc-ready", ok: true }
      : { stage: "near-rpc-ready", ok: false, domains: ["near", "usdc"],
        code: kind === "fork" ? "near-finalized-nodes-disagree" : "near-finalized-overlap-unverified" };
    assert.deepEqual(report.checks.find(c => c.stage === expected.stage), expected, kind);
    assert.deepEqual(report.admission, { nano: true, near: kind === "agree", usdc: kind === "agree", market: true });
    assert.deepEqual(f.calls.filter(({ body }) => body?.method === "block" && typeof body.params.block_id === "number")
      .map(({ url, body }) => [url.hostname, body.params.block_id]).sort(),
    // A server error is asked once more before the overlap counts as unverified.
    [["near-0.example", 98], ["near-0.example", 99], ...(kind === "missing" ? [["near-0.example", 99]] : [])]);
    assert.doesNotMatch(JSON.stringify(report), /observed-9[89]|private-other-fork|near-[012]\.example/);
  }
});

test("disagreeing Nano frontiers, an underfunded pool and stale exchange rates cannot produce healthy admission", async () => {
  for (const kind of ["frontier", "funds", "rates"]) {
    const f = fixture(({ url, body }) => {
      if (url.hostname.startsWith("nano-") && body?.action === "account_info" && kind === "funds") return Response.json(nanoAccountInfo({ balance: "0", frontier: "A".repeat(64) }));
      if (url.hostname === "nano-0.example" && body?.action === "account_info" && kind === "frontier") return Response.json(nanoAccountInfo({ balance: "100", frontier: "B".repeat(64) }));
      if (url.pathname === "/rates" && kind === "rates") return Response.json({ quoting: false, nearUsd: "3", xnoUsd: "1" });
    });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, false); assert.equal(report.admission.nano, false); assert.equal(report.admission.market, false);
  }
});

test("an unconfirmed stale rate is rejected by a monitor that expects verified fallback metadata", async t => {
  for (const stale of ["near", "xno"]) {
    const sources = Object.fromEntries(["near", "xno"].map(asset => [
      `${asset}Usd`, { usable: true, live: true, at: new Date(NOW - (asset === stale ? 300_000 : 0)).toISOString() },
    ]));
    const f = fixture(({ url }) => url.pathname === "/rates"
      ? Response.json({ quoting: false, nearUsd: "3", xnoUsd: "1", xnoRequired: true, sources }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    const failed = report.checks.filter(c => !c.ok && c.domains?.length);
    assert.deepEqual(failed, [{ stage: `exchange-rate-${stale}`, ok: false, code: "exchange-rate-stale",
      domains: stale === "near" ? ["near"] : ["nano", "near", "usdc", "market"] }]);
    assert.deepEqual(report.admission, { nano: stale === "near", near: false, usdc: stale === "near", market: stale === "near" });
    assert.equal(report.checks.some(c => c.stage === "nano-liquidity" && c.ok), stale === "near");
  }
});

test("last verified market rates are advisories while all checkout lanes remain available", async t => {
  const observedAt = new Date(NOW - 24 * 3_600_000).toISOString();
  const cached = { usable: true, usingLastKnown: true, source: "coingecko" };
  const shown = { ...cached, live: true, at: observedAt };
  const f = fixture(({ url }) => {
    if (url.pathname === "/rates/nano") return Response.json({ ...cached, xnoUsd: 1, observedAt });
    if (url.pathname === "/rates") return Response.json({ quoting: true, nearUsd: "3", xnoUsd: "1", xnoRequired: true,
      sources: { nearUsd: shown, xnoUsd: shown } });
    return null;
  });
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  const advisories = report.checks.filter(c => c.code === "exchange-rate-last-known");
  assert.deepEqual(advisories.map(c => c.stage).sort(), ["last-known-rate-nano-checkout", "last-known-rate-nearUsd", "last-known-rate-xnoUsd"]);
  assert.ok(advisories.every(c => c.domains.length === 0));
});

test("the Nano checkout probe catches an outage even when the shared rate display works", async t => {
  const f = fixture(({ url }) => url.pathname === "/rates/nano"
    ? Response.json({ usable: false, code: "xno-rate-unavailable" }, { status: 503 }) : null);
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const report = await runOperationalCheck(f.config, f.deps);
  assert.ok(report.checks.some(c => c.stage === "exchange-rate-xno" && c.ok));
  assert.ok(report.checks.some(c => c.stage === "nano-checkout-rate" && !c.ok && c.code === "http-503"));
  assert.deepEqual(report.admission, { nano: false, near: true, usdc: true, market: true });
});

test("a readable endpoint on the wrong Nano network cannot satisfy operational readiness", async () => {
  const f = fixture(({ url, body }) => url.hostname === "nano-0.example" && body?.action === "block_info"
    ? Response.json({ confirmed: "true", contents: { ...NANO_GENESIS_REPLY.contents, source: "0".repeat(64) } }) : null);
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(report.ok, false); assert.equal(report.admission.nano, false);
  assert.ok(report.checks.some(c => c.stage === "nano-node-0" && c.code === "NANO_RPC_WRONG_NETWORK"));
});

test("the monitor reports a lagging peer and requires two current views for payment readiness", async t => {
  for (const third of [true, false]) {
    const f = fixture(({ url, body }) => url.hostname === "nano-0.example" && body?.action === "account_info"
      ? Response.json(nanoAccountInfo({ height: 7, frontier: "B".repeat(64) })) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    if (third) {
      f.config.nanoRpcUrls.push("https://nano-2.example");
      f.states["/state/funding-health.json"].nanoRpc.configuredPeers = 3;
    }
    const result = await runOperationalCheck(f.config, f.deps);
    assert.equal(result.ok, false);
    assert.ok(Object.values(result.admission).every(value => value === third));
    assert.ok(result.checks.some(c => c.stage === "nano-node-0-lag" && c.code === "nano-rpc-peer-lagging"));
    assert.ok(result.checks.some(c => c.stage === "nano-frontier-agreement" && c.ok === third
      && (third || c.code === "nano-rpc-lagging-peers")));
  }
});

test("the read-only Market probe reports unverified active escrow without retaining assignment data", async () => {
  const f = fixture(({ url }) => url.pathname === "/v1/agents/me/assignments"
    ? Response.json({ assignments: [
      { job: { jobKind: "competition" }, assignment: { escrowToken: "NEAR", escrowAmount: "0" } },
      { assignment: { escrowToken: "USDC", escrowAmount: "unavailable" }, private: "SECRET_ESCROW_FIXTURE" },
    ] })
    : null);
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(report.admission.market, false);
  assert.deepEqual(report.checks.find(check => check.stage === "market-escrow-nanoodle-image"), {
    stage: "market-escrow-nanoodle-image", ok: false, code: "market-escrow-unavailable", domains: ["market"],
  });
  assert.doesNotMatch(JSON.stringify(report), /SECRET_ESCROW_FIXTURE/);
  const entry = f.calls.find(call => call.url.pathname === "/v1/agents/me/assignments");
  assert.equal(entry.init.method || "GET", "GET");
  assert.equal(entry.url.searchParams.get("limit"), "100");
});

function marketIntakeRow(age, fields = {}) {
  return { assignment: { assignmentId: ID, status: "in_progress", escrowAmount: "1.00", escrowToken: "USDC",
    createdAt: new Date(NOW - age).toISOString(), slaDeadlineAt: new Date(NOW + 600_000).toISOString(), ...fields },
  job: { jobKind: "instant", title: "PRIVATE_BUYER_BRIEF" } };
}

test("the scheduled check alerts on a repeatedly retried Market hire before its SLA expires", async t => {
  const age = 3_600_001;
  const row = marketIntakeRow(age, { slaSeconds: 10_800, slaDeadlineAt: new Date(NOW - age + 10_800_000).toISOString() });
  const f = fixture(({ url }) => url.pathname === "/v1/agents/me/assignments" ? Response.json({ assignments: [row] }) : null);
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  f.states["/jobs/nanoodle-image/market-state.json"].assignments[ID] = {
    phase: "new", createdAt: NOW - age, updatedAt: NOW - 10, attempts: 12, nextAttemptAt: NOW + 30_000,
    lastError: "PRIVATE_RETRY_DETAILS",
  };

  const invocationId = ID.replaceAll("-", "");
  const report = await runOperationalCheck({ ...f.config, invocationId }, f.deps);
  const stage = name => report.checks.find(c => c.stage === name);
  assert.equal(stage("market-sla-nanoodle-image").ok, true);
  assert.deepEqual(stage("market-work-stuck"), { stage: "market-work-stuck", ok: false, code: "market-work-stuck", domains: [] });
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
  const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: invocationId,
    MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" }, report, NOW);
  assert.match(alert.text, /market-work-stuck/);
  assert.doesNotMatch(JSON.stringify({ report, alert }), /PRIVATE_RETRY_DETAILS|PRIVATE_BUYER_BRIEF/);
  assert.ok(!f.calls.some(({ url, body }) => /\/(start|submit|decline)$/.test(url.pathname) || body?.params?.name === "run_noodle"));
});

test("Market intake catches unclaimed hires, remote starts missing local state and expired SLAs", async () => {
  const fresh = marketIntakeRow(40_000);
  const cases = [
    [fresh, false, null],
    [marketIntakeRow(301_000), false, "market-intake-untracked"],
    [marketIntakeRow(40_000, { startedAt: new Date(NOW - 1000).toISOString() }), false, "market-intake-start-without-record"],
    [marketIntakeRow(40_000, { deliverableUrl: "/PRIVATE_REWORK_DELIVERABLE" }), false, "market-intake-start-without-record"],
    [{ ...fresh, latestMessage: { senderSide: "worker" } }, false, "market-intake-start-without-record"],
    [marketIntakeRow(301_000), true, null],
    [marketIntakeRow(40_000, { escrowAmount: "0.02" }), true, "market-intake-escrow-below-priced-need"],
    [marketIntakeRow(301_000, { slaDeadlineAt: new Date(NOW - 1).toISOString() }), true, "market-intake-sla-expired"],
    [marketIntakeRow(40_000, { createdAt: "unavailable" }), false, "market-intake-timing-invalid"],
    [{ ...fresh, job: { jobKind: "competition" }, assignment: {} }, false, null],
  ];
  for (const [row, local, code] of cases) {
    const f = fixture(({ url }) => {
      if (url.pathname !== "/v1/agents/me/assignments") return null;
      if (local) f.states["/jobs/nanoodle-image/market-state.json"].assignments[ID] = { phase: "starting", pricing: { depositUsd: 0.03 } };
      return Response.json({ assignments: [row] });
    });
    const report = await runOperationalCheck(f.config, f.deps);
    const intake = report.checks.find(check => check.stage === "market-intake-nanoodle-image");
    assert.equal(intake.code ?? null, code);
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: code === null });
    assert.doesNotMatch(JSON.stringify(report), new RegExp(`${ID}|PRIVATE_BUYER_BRIEF|PRIVATE_REWORK_DELIVERABLE`));
  }
});

test("accepted Market jobs are repriced locally against the smaller of escrow and their locked budget", async t => {
  const privateIdea = "PRIVATE_ACCEPTED_MARKET_WORKFLOW";
  for (const [escrowAmount, budgetUsd, expected] of [
    ["1.00", 0.11, "market-pending-price-over-budget"],
    ["0.12", 0.50, "market-pending-price-over-budget"],
    ["1.00", 0.12, null],
    ["1.00", 0.50, "market-pending-price-unavailable"],
  ]) {
    const row = marketIntakeRow(60_000, { escrowAmount, startedAt: new Date(NOW - 500).toISOString() });
    row.job.description = JSON.stringify({ graph: { v: 1, nodes: [], links: [] }, inputs: { Idea: privateIdea } });
    const f = fixture(({ url }) => url.pathname === "/v1/agents/me/assignments"
      ? Response.json({ assignments: [row] }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.agents[0].custom = true;
    f.states["/jobs/nanoodle-image/market-state.json"].assignments[ID] = {
      phase: "started", pricing: { depositUsd: 0.03 }, budgetUsd,
    };
    const originalPrice = f.deps.computePrice;
    let priced = 0;
    f.deps.computePrice = async (args, options) => {
      if (args.inputs?.Idea !== privateIdea) return originalPrice(args, options);
      ++priced;
      assert.equal(options.allowShortLinks, false);
      assert.equal(options.requireFreshCatalogs, true);
      if (expected === "market-pending-price-unavailable") throw new Error(privateIdea);
      return { safety: { ok: true }, pricing: { estimatedCostUsd: 0.1 } };
    };
    const report = await runOperationalCheck(f.config, f.deps);
    const finding = report.checks.find(check => check.stage === "market-pending-pricing-nanoodle-image");
    assert.equal(priced, 1);
    assert.equal(finding.ok, expected === null);
    assert.equal(finding.code ?? null, expected);
    if (expected) assert.deepEqual(finding.domains, []);
    assert.equal(report.admission.market, true);
    assert.doesNotMatch(JSON.stringify({ report, calls: f.calls }), /PRIVATE_ACCEPTED_MARKET_WORKFLOW/);
  }
});

test("fresh Market prices and waiting USDC work must fit the same Nano pool", async t => {
  const raw = 10n ** 30n, otherId = "5f5fe889-cd2d-4cf2-852b-d7dfca700eed";
  const privateIdea = "PRIVATE_REPRICED_MARKET_WORK";
  for (const mode of ["exact", "short-one-raw", "started-during-repricing", "provider-key"]) {
    const rows = [ID, otherId].map(assignmentId => {
      const row = marketIntakeRow(60_000, { assignmentId });
      row.job.description = JSON.stringify({ graph: { v: 1, nodes: [], links: [] }, inputs: { Idea: privateIdea } });
      return row;
    });
    const f = fixture(({ url }) => url.pathname === "/v1/agents/me/assignments"
      ? Response.json({ assignments: rows }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.agents[0].custom = true;
    const assignments = f.states["/jobs/nanoodle-image/market-state.json"].assignments;
    for (const { assignment } of rows) assignments[assignment.assignmentId] = {
      id: assignment.assignmentId, phase: "starting", pricing: { depositUsd: 0.1 }, budgetUsd: 0.95,
    };
    const near = f.states["/state/near-state.json"];
    near.quotes.usdc = { status: "paid", asset: "usdc", depositUsd: "0.3", paidAtBlockMs: NOW,
      paidYocto: "300000", rate: { xnoUsd: "1" } };
    bindFixturePayments(near, "usdc");
    const available = mode === "started-during-repricing" ? 9n * raw / 10n : 3n * raw / 2n - BigInt(mode === "short-one-raw");
    Object.assign(f.states["/state/funding-health.json"], {
      liabilitiesRaw: "0", reservedRaw: String(10n * raw - available), activeRuns: 1, oldestStartedAt: NOW - 1000,
    });
    if (mode === "provider-key") useApiProvider(f);
    const original = f.deps.computePrice;
    f.deps.computePrice = async (args, options) => {
      if (args.inputs?.Idea !== privateIdea) return original(args, options);
      if (mode === "started-during-repricing") {
        Object.assign(assignments[otherId], { phase: "running", pricing: { depositUsd: 0.6 } });
      }
      return { safety: { ok: true }, pricing: { estimatedCostUsd: 0.5 } };
    };

    const report = await runOperationalCheck(f.config, f.deps);
    const stage = name => report.checks.find(row => row.stage === name);
    assert.equal(stage("market-pending-pricing-nanoodle-image")?.ok, true, mode);
    const refreshed = stage("market-repriced-run-funding");
    if (mode === "provider-key") {
      assert.equal(refreshed, undefined);
    } else {
      assert.equal(stage("market-paid-run-funding")?.ok, true, mode);
      assert.equal(refreshed?.ok, mode !== "short-one-raw", mode);
      if (mode === "short-one-raw") assert.deepEqual(refreshed, { stage: "market-repriced-run-funding",
        ok: false, code: "market-repriced-run-funding-insufficient", domains: [] });
    }
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify({ report, calls: f.calls }), /PRIVATE_REPRICED_MARKET_WORK/);
    assert.doesNotMatch(JSON.stringify(report), new RegExp(otherId));
  }
});

test("Market delivery windows warn before expiry without changing payment readiness", async t => {
  const cases = [
    ["started", 30_000, 3600, {}, "market-sla-start-window-ended"],
    ["running", 30_000, 3600, {}, "market-sla-execution-overdue"],
    ["running", 700_000, 3600, { executionDeadlineAt: NOW - 1 }, "market-sla-execution-overdue"],
    ["started", 700_000, 3600, { nextAttemptAt: NOW + 650_000 }, "market-sla-retry-after-cutoff"],
    ["delivering", 700_000, 3600, { nextAttemptAt: NOW + 650_000 }, null],
    ["submitting", 700_000, 3600, { nextAttemptAt: NOW + 700_000 }, "market-sla-retry-after-cutoff"],
    ["delivering", 600_000, 3600, {}, "market-sla-delivery-due"],
    ["running", 30_000, 60, {}, null],
  ];
  for (const [phase, left, slaSeconds, record, warning] of cases) {
    const row = marketIntakeRow(slaSeconds * 1000 - left, { slaSeconds, slaDeadlineAt: new Date(NOW + left).toISOString() });
    const f = fixture(({ url }) => url.pathname === "/v1/agents/me/assignments"
      ? Response.json({ assignments: [row] }) : null);
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.states["/jobs/nanoodle-image/market-state.json"].assignments[ID] = { phase, pricing: { depositUsd: 0.03 }, ...record };
    const report = await runOperationalCheck(f.config, f.deps);
    assert.ok(report.checks.find(c => c.stage === "market-intake-nanoodle-image")?.ok);
    const finding = report.checks.find(c => c.stage === "market-sla-nanoodle-image");
    assert.equal(finding.ok, warning === null);
    assert.equal(finding.code ?? null, warning);
    if (warning) assert.deepEqual(finding.domains, []);
    assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: true });
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_BUYER_BRIEF|executionDeadlineAt|nextAttemptAt/);
    if (warning === "market-sla-delivery-due") {
      const invocationId = ID.replaceAll("-", "");
      const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: invocationId,
        MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" }, { ...report, invocationId }, NOW);
      assert.match(alert.text, /market-sla-delivery-due/);
    }
  }
});

test("a Market listing can cover the demo brief and still be underpriced for its supported fields", async t => {
  const f = fixture(), originalPrice = f.deps.computePrice;
  t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
  const workflow = f.config.agents[0].defaultWorkflow;
  workflow.fieldNames = ["Duration", "Style"];
  workflow.fieldSpecs = { Duration: { seconds: { min: 30, max: 240, defaultMin: 120, defaultMax: 180 } } };
  f.deps.computePrice = async (args, options) => {
    if (args.graph !== workflow.graph) return originalPrice(args, options);
    // The live listing leaves $0.95 after the Market fee. Only the longer
    // brief with both supported fields requires $0.96 for the run.
    const full = args.inputs.Idea?.length === 20_000 && args.inputs.Style?.length === 20_000
      && args.inputs.Duration === "240 seconds";
    return { safety: { ok: true }, pricing: { estimatedCostUsd: full ? 0.80 : 0.01 } };
  };
  const report = await runOperationalCheck(f.config, f.deps);
  assert.deepEqual(report.checks.find(c => c.stage === "workflow-price-nanoodle-image"), {
    stage: "workflow-price-nanoodle-image", ok: false, code: "market-workflow-underpriced", domains: ["market"],
  });
  assert.deepEqual(report.admission, { nano: true, near: true, usdc: true, market: false });
});

test("Market intake reads later pages and reports an exhausted scan budget", async () => {
  for (const exhausted of [false, true]) {
    const page = Array.from({ length: 100 }, () => ({ job: { jobKind: "competition" } }));
    const f = fixture(({ url }) => {
      if (url.pathname !== "/v1/agents/me/assignments") return null;
      const offset = Number(url.searchParams.get("offset"));
      return Response.json({ assignments: exhausted || offset === 0 ? page : [marketIntakeRow(301_000)] });
    });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.admission.market, false);
    assert.equal(report.checks.find(check => check.stage === "market-intake-nanoodle-image").code,
      exhausted ? "market-intake-scan-incomplete" : "market-intake-untracked");
    const offsets = f.calls.filter(call => call.url.pathname === "/v1/agents/me/assignments").map(call => call.url.searchParams.get("offset"));
    assert.deepEqual(offsets, exhausted ? ["0", "100", "200", "300", "400"] : ["0", "100"]);
  }
});

test("a changed Market fee or invalid agent token is actionable even when public listings still respond", async () => {
  for (const kind of ["fee", "token"]) {
    const f = fixture(({ url }) => {
      if (url.pathname === "/v1/platform/config" && kind === "fee") return Response.json({ platform_fee_bps: 1000 });
      if (url.pathname === "/v1/agents/me/assignments" && kind === "token") return new Response("PRIVATE_ERROR_PAYLOAD", { status: 401 });
    });
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, false); assert.equal(report.admission.market, false); assert.equal(report.admission.nano, true);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_ERROR|SYNTHETIC_PRIVATE/);
  }
});

test("the scheduled Market fee check uses the worker's upper limit and separates fee and price failures", async t => {
  for (const [fee, code] of [[0, null], [499, null], [500, null], [501, "market-fee-assumption-changed"],
    ["500", "market-fee-unavailable"], [-1, "market-fee-unavailable"], [10_001, "market-fee-unavailable"]]) {
    const f = fixture(({ url, init }) => {
      if (url.pathname !== "/v1/platform/config") return null;
      assert.equal(new Headers(init.headers).has("authorization"), false);
      return Response.json({ platform_fee_bps: fee });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runOperationalCheck(f.config, f.deps);
    const marketFee = report.checks.find(check => check.stage === "market-platform-fee");
    assert.equal(marketFee?.ok, code === null, String(fee));
    assert.equal(marketFee?.code, code ?? undefined, String(fee));
    assert.equal(report.admission.market, code === null, String(fee));
    assert.ok(report.checks.find(check => check.stage === "workflow-price-nanoodle-image")?.ok, String(fee));
    assert.ok(report.checks.find(check => check.stage === "workflow-nano-capital-market-nanoodle-image")?.ok, String(fee));
  }
});

test("dead workers, a stale payment watcher and low disk space are reported independently of public availability", async () => {
  const f = fixture(({ url }) => {
    if (url.pathname === "/near/health") return Response.json({ active: true, network: "mainnet", merchant: "nanoodle.near", watcher: { listening: true, height: 100, lastScanAt: new Date(NOW - 300_000).toISOString() } });
  });
  f.deps.isWorkerAlive = () => false;
  f.deps.statfs = () => ({ bavail: 1, blocks: 1e6, bsize: 4096, ffree: 100 });
  const report = await runOperationalCheck(f.config, f.deps);
  assert.equal(report.ok, false);
  for (const stage of ["market-process-nanoodle-image", "near-payment-watcher", "state-disk-space"]) assert.ok(report.checks.some(c => c.stage === stage && !c.ok));
});

test("disabled and overdue timers are detected, while a newly enabled daily timer has time for its first run", async () => {
  for (const disabled of [true, false]) {
    const f = fixture();
    f.deps.unitState = unit => {
      if (!unit.endsWith(".timer")) return { ActiveState: "inactive", Result: "success" };
      if (unit === "nanoodle-near-check.timer") return { ActiveState: "active", UnitFileState: "enabled", LastTriggerUSec: "n/a", ActiveEnterTimestamp: "@" + String(NOW / 1000) };
      return { ActiveState: "active", UnitFileState: disabled ? "disabled" : "enabled", LastTriggerUSec: "Tue 2026-11-17 00:00:00 UTC" };
    };
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(report.ok, false);
    assert.ok(report.checks.some(c => c.stage === "timer-nanoodle-near-check" && c.ok));
    assert.ok(report.checks.some(c => c.code === (disabled ? "check-timer-not-enabled" : "check-timer-missed")));
  }
});

test("unchanged incidents retain one identity; six-hour reminders, recovery and new incidents remain distinct", () => {
  const dir = mkdtempSync(join(tmpdir(), "operational-incident-"));
  const issues = [{ stage: "nano-liquidity", ok: false, code: "insufficient", domains: ["nano"] }];
  const first = finishOperationalReport(dir, issues, NOW, { invocationId: "a".repeat(32) });
  const next = finishOperationalReport(dir, issues, NOW + 300_000, { invocationId: "b".repeat(32) });
  assert.equal(next.invocationId, "b".repeat(32));
  assert.equal(next.incidentId, first.incidentId);
  const reminder = finishOperationalReport(dir, issues, NOW + 6 * 3_600_000);
  assert.notEqual(reminder.incidentId, first.incidentId);
  assert.equal(finishOperationalReport(dir, [], NOW + 7 * 3_600_000).ok, true);
  assert.notEqual(finishOperationalReport(dir, issues, NOW + 8 * 3_600_000).incidentId, reminder.incidentId);
  const scoped = finishOperationalReport(dir, issues, NOW + 8 * 3_600_000 + 300_000);
  const advisory = finishOperationalReport(dir, [{ ...issues[0], domains: [] }], NOW + 8 * 3_600_000 + 600_000);
  assert.notEqual(advisory.incidentId, scoped.incidentId, "an admission impact change opens a new incident");
});

test("intermittent RPC diagnostics do not restart a backup advisory or hide a new problem", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-advisory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const issue = (stage, code, domains = []) => ({ stage, code, domains, ok: false });
  const backup = issue("backup-copy-freshness", "backup-copy-overdue");
  const peer = issue("near-node-2", "RPC_TIMEOUT");
  const sale = issue("saved-workflow-nano-example", "saved-nano-deposit-too-low");
  const check = (minutes, ...checks) => finishOperationalReport(dir, checks, NOW + minutes * 60_000);
  const first = check(0, backup, peer);
  const next = check(5, issue("nano-node-2", "http-502"), backup, issue("near-discovery-peer-1", "UNKNOWN_TRANSACTION"));
  assert.equal(next.incidentId, first.incidentId);
  assert.equal(next.stage, backup.stage);
  assert.deepEqual(next.checks.map(c => c.code), ["http-502", "backup-copy-overdue", "UNKNOWN_TRANSACTION"]);
  assert.equal(check(10, backup).incidentId, first.incidentId);
  const changed = check(15, backup, sale);
  assert.notEqual(changed.incidentId, first.incidentId);
  const partial = check(20, sale, issue("near-funding-peer-0", "near-funding-peer-proof-unavailable"), backup,
    issue("near-access-key-peer-2", "RPC_TIMEOUT"), issue("near-canary-payer-funding", "RPC_TIMEOUT"));
  assert.equal(partial.incidentId, changed.incidentId);
  const reminder = check(375, sale, backup, peer);
  assert.notEqual(reminder.incidentId, changed.incidentId);
  const failure = check(380, sale, backup, peer, issue("near-rpc-ready", "near-no-fresh-node", ["near", "usdc"]));
  assert.equal(failure.admission.near, false);
  assert.notEqual(failure.incidentId, reminder.incidentId);
  assert.equal(check(385, sale, backup, issue("near-rpc-ready", "near-no-fresh-node", ["near", "usdc"])).incidentId,
    failure.incidentId);
  assert.notEqual(check(390, peer, sale, backup).incidentId, reminder.incidentId);
});

test("peer-only transport flaps share one outbox message until the six-hour reminder", async t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-peer-alert-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { stateDir: dir, operationalReportFile: join(dir, "latest.json"), conversation: "test", sender: "monitor" };
  const sent = [];
  async function run(minutes, stage, code) {
    const at = NOW + minutes * 60_000, invocationId = String(minutes).padStart(32, "0");
    const checks = stage ? [{ stage, code, ok: false, domains: [] }] : [];
    const report = finishOperationalReport(dir, checks, at, { invocationId });
    assert.equal(report.ok, !stage);
    assert.deepEqual(report.checks, checks);
    if (!stage) return;
    const env = { MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: invocationId,
      MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" };
    const call = async (_name, args) => {
      sent.push(args);
      return { message: { id: args.message_id, recipient: EMBER, source: config.sender, status: "queued" } };
    };
    await deliverAlerts(config, { env, now: () => at, call, enqueueOnly: true });
    await deliverAlerts(config, { env, now: () => at, call });
  }
  await run(0, "near-node-2", "RPC_TIMEOUT");
  await run(5);
  await run(10, "near-discovery-peer-1", "UNKNOWN_TRANSACTION");
  await run(15, "nano-payment-read-peer-2", "http-525");
  await run(355, "near-discovery-peer-2", "near-discovery-transaction-timeout");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /near-node-2=RPC_TIMEOUT/);
  await run(360, "nano-node-2", "http-502");
  assert.equal(sent.length, 2);
  assert.notEqual(sent[1].message_id, sent[0].message_id);
  await run(365, "near-payment-discovery", "near-payment-discovery-unverified");
  assert.equal(sent.length, 3);
  await run(370);
  await run(375, "near-payment-discovery", "near-payment-discovery-unverified");
  assert.equal(sent.length, 4, "a real recurrence after recovery must alert again");
});

test("new primary, integrity, funding and admission failures always get their own incident", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-escalation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = NOW;
  const issue = (stage, code, domains = []) => ({ stage, code, domains, ok: false });
  const prior = issue("backup-copy-freshness", "backup-copy-overdue");
  for (const changed of [
    issue("nano-node-0", "http-502"), issue("near-node-2", "near-wrong-network"),
    issue("near-discovery-peer-1", "near-discovery-canary-receipt-mismatch"),
    issue("near-canary-payer-funding", "near-canary-payer-insufficient"),
    issue("near-node-1", "RPC_TIMEOUT", ["near"]), issue("nano-fallback-frontier", "nano-read-quorum-unavailable"),
    issue("near-funding-peer-1", "near-funding-peers-disagree", ["near", "usdc"]),
    issue("paid-workflow-execution", "paid-workflow-failures-repeated"),
  ]) {
    const baseline = finishOperationalReport(dir, [prior], time += 300_000);
    const update = finishOperationalReport(dir, [prior, changed], time += 300_000);
    assert.notEqual(update.incidentId, baseline.incidentId, changed.stage);
  }
});

test("a Nano confirmation stall opens a distinct advisory while an old backlog warning remains active", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-progress-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const existing = { stage: "nano-ledger-sync", ok: false, code: "nano-ledger-confirmations-behind", domains: [] };
  const invocationId = "a".repeat(32);
  const report = (minutes, peerMedianConfirmed, localConfirmed = "1000") => finishOperationalReport(dir, [existing],
    NOW + minutes * 60_000, { invocationId, nanoLedgerSync: { localBlocks: "9800", localConfirmed, peerMedianConfirmed, peers: 7 } });
  const progress = value => value.checks.find(check => check.stage === "nano-ledger-confirmation-progress");
  const initial = report(0, "9000");
  assert.equal(progress(report(5, "9030")).ok, true);
  assert.equal(progress(report(10, "9049")).ok, true);
  const stalled = report(15, "9050");
  assert.deepEqual(progress(stalled), { stage: "nano-ledger-confirmation-progress", ok: false,
    code: "nano-ledger-confirmations-stalled", domains: [] });
  assert.notEqual(stalled.incidentId, initial.incidentId);
  const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: invocationId,
    MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" }, stalled, NOW + 15 * 60_000);
  assert.match(alert.text, /nano-ledger-confirmation-progress=nano-ledger-confirmations-stalled/);
  assert.equal(report(20, "9060").incidentId, stalled.incidentId);
  assert.deepEqual(stalled.admission, { nano: true, near: true, usdc: true, market: true });
  const recovered = report(25, "9100", "1001");
  assert.equal(progress(recovered).ok, true);
  assert.equal(recovered.nanoLedgerSync.unchangedSince, NOW + 25 * 60_000);
  assert.equal(recovered.nanoLedgerSync.peerMedianAtStart, "9100");
});

test("a gap or invalid prior Nano telemetry starts a new comparison", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-progress-gap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = (minutes, peerMedianConfirmed) => finishOperationalReport(dir, [], NOW + minutes * 60_000, {
    nanoLedgerSync: { localBlocks: "5000", localConfirmed: "4400", peerMedianConfirmed, peers: 3 },
  });
  report(0, "4440");
  assert.equal(report(13, "4500").nanoLedgerSync.unchangedSince, NOW + 13 * 60_000);
  const latest = join(dir, "latest.json");
  const saved = JSON.parse(readFileSync(latest, "utf8"));
  delete saved.nanoLedgerSync.unchangedSince;
  saved.nanoLedgerSync.peerMedianConfirmed = "untrusted";
  writeFileSync(latest, JSON.stringify(saved));
  const rebuilt = report(23, "4600");
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.nanoLedgerSync.unchangedSince, NOW + 23 * 60_000);
  assert.equal(rebuilt.nanoLedgerSync.peerMedianAtStart, "4600");
});

test("a missed Nano telemetry sample preserves the last observation without reporting it as current", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-missed-sample-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const unavailable = { stage: "nano-ledger-sync", ok: false, code: "request-timeout", domains: [] };
  const report = (minute, peerMedianConfirmed) => finishOperationalReport(dir, peerMedianConfirmed ? [] : [unavailable], NOW + minute * 60_000,
    { nanoLedgerSync: peerMedianConfirmed ? { observedAt: NOW + minute * 60_000,
      localBlocks: "9800", localConfirmed: "1000", peerMedianConfirmed, peers: 7 } : null });

  report(0, "9000");
  const latest = join(dir, "latest.json"), saved = JSON.parse(readFileSync(latest, "utf8"));
  saved.nanoLedgerSync.unexpected = "PRIVATE_PEER_DATA";
  writeFileSync(latest, JSON.stringify(saved));
  const missed = report(5, null);
  assert.deepEqual(missed.checks, [unavailable]);
  assert.equal(missed.nanoLedgerSync, undefined);
  assert.deepEqual(missed.lastNanoLedgerObservation, { observedAt: NOW, localConfirmed: "1000", peerMedianConfirmed: "9000",
    unchangedSince: NOW, peerMedianAtStart: "9000" });
  assert.doesNotMatch(JSON.stringify(missed), /PRIVATE_PEER_DATA/);

  const stalled = report(10, "9060");
  assert.equal(stalled.lastNanoLedgerObservation, undefined);
  assert.equal(stalled.nanoLedgerSync.unchangedSince, NOW);
  assert.deepEqual(stalled.checks, [{ stage: "nano-ledger-confirmation-progress", ok: false,
    code: "nano-ledger-confirmations-stalled", domains: [] }]);
  assert.deepEqual(stalled.admission, { nano: true, near: true, usdc: true, market: true });

  assert.equal(report(15, null).lastNanoLedgerObservation.observedAt, NOW + 600_000);
  assert.equal(report(20, null).lastNanoLedgerObservation.observedAt, NOW + 600_000);
  assert.equal(report(25, null).lastNanoLedgerObservation, undefined);
  assert.equal(report(30, "9250").ok, true, "an expired observation cannot prove continued stalling");
});

test("the widening Nano confirmation gap keeps its baseline through a missed sample", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-slowdown-gap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = (minute, localConfirmed, peerMedianConfirmed) => finishOperationalReport(dir, [], NOW + minute * 60_000, {
    nanoLedgerSync: localConfirmed ? { localBlocks: "9800", localConfirmed, peerMedianConfirmed, peers: 7 } : null,
  });
  report(0, "1000", "9000");
  const widening = report(5, "1010", "9040");
  const missed = report(10);
  assert.deepEqual(missed.lastNanoLedgerObservation.wideningGap, widening.nanoLedgerSync.wideningGap);
  const slowing = report(15, "1030", "9100");
  assert.equal(slowing.checks[0].code, "nano-ledger-confirmations-falling-behind");
});

test("the monitor reports a widening Nano confirmation gap even while the owned node advances", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-slowdown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backlog = { stage: "nano-ledger-sync", ok: false, code: "nano-ledger-confirmations-behind", domains: [] };
  const invocationId = "a".repeat(32);
  const report = (minutes, localConfirmed, peerMedianConfirmed) => finishOperationalReport(dir, [backlog],
    NOW + minutes * 60_000, { invocationId, nanoLedgerSync: { localBlocks: "9800", localConfirmed, peerMedianConfirmed, peers: 7 } });
  const progress = value => value.checks.find(check => check.stage === "nano-ledger-confirmation-progress");
  const initial = report(0, "1000", "9000");
  assert.equal(progress(report(5, "1010", "9040")).ok, true, "one interval is not sustained lag");
  const slowing = report(10, "1020", "9080");
  assert.deepEqual(progress(slowing), { stage: "nano-ledger-confirmation-progress", ok: false,
    code: "nano-ledger-confirmations-falling-behind", domains: [] });
  assert.notEqual(slowing.incidentId, initial.incidentId);
  assert.deepEqual(slowing.admission, { nano: true, near: true, usdc: true, market: true });
  const alert = failureEvent({ MONITOR_UNIT: "nanoodle-operational-check.service", MONITOR_INVOCATION_ID: invocationId,
    MONITOR_SERVICE_RESULT: "exit-code", MONITOR_EXIT_CODE: "exited", MONITOR_EXIT_STATUS: "1" }, slowing, NOW + 10 * 60_000);
  assert.match(alert.text, /nano-ledger-confirmations-falling-behind/);
  assert.equal(report(15, "1030", "9100").incidentId, slowing.incidentId);
  const catchingUp = report(20, "1080", "9110");
  assert.equal(progress(catchingUp).ok, true);
  assert.equal(catchingUp.ok, false, "the old absolute backlog remains visible");
});

test("a widening Nano confirmation gap can span a brief plateau", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-plateau-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = (minutes, localConfirmed, peerMedianConfirmed) => finishOperationalReport(dir, [],
    NOW + minutes * 60_000, { nanoLedgerSync: { localBlocks: "9800", localConfirmed, peerMedianConfirmed, peers: 7 } });
  const stage = "nano-ledger-confirmation-progress";
  const progress = value => value.checks.find(check => check.stage === stage);
  report(0, "1000", "9000");
  assert.equal(progress(report(5, "1010", "9035")).ok, true);
  assert.equal(progress(report(10, "1015", "9040")).ok, true);
  const slower = report(15, "1020", "9075");
  assert.equal(progress(slower).code, "nano-ledger-confirmations-falling-behind");
  assert.equal(report(20, "1030", "9085").incidentId, slower.incidentId);
  assert.equal(report(25, "1040", "9095").incidentId, slower.incidentId);
  assert.equal(progress(report(30, "1050", "9105")).ok, true, "a steady gap clears the trend warning");
  assert.equal(progress(report(35, "1060", "9115")).ok, true);
});

test("one delayed jump in the Nano peer median and subsequent flat samples never open a trend warning", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-one-jump-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = (minutes, localConfirmed, peerMedianConfirmed) => finishOperationalReport(dir, [],
    NOW + minutes * 60_000, { nanoLedgerSync: { localBlocks: "9800", localConfirmed, peerMedianConfirmed, peers: 7 } });
  report(0, "1000", "9000");
  assert.equal(report(11, "1010", "9080").ok, true);
  assert.equal(report(16, "1020", "9090").ok, true);
  assert.equal(report(21, "1030", "9100").ok, true);
  assert.equal(report(26, "1040", "9110").ok, true);
  assert.equal(report(31, "1050", "9121").ok, true, "new growth needs a fresh baseline after the old one expires");
});

test("Nano confirmation trend uses the counter observation time even when later checks run slowly", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-counter-time-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = (observed, finished, localConfirmed, peerMedianConfirmed) => finishOperationalReport(dir, [],
    NOW + finished * 60_000, { nanoLedgerSync: { observedAt: NOW + observed * 60_000, localBlocks: "9800",
      localConfirmed, peerMedianConfirmed, peers: 7 } });
  const progress = value => value.checks.find(check => check.stage === "nano-ledger-confirmation-progress");
  report(0, 0, "1000", "9000");
  assert.equal(progress(report(5, 5, "1010", "9040")).ok, true);
  assert.equal(progress(report(9, 12, "1020", "9080")).ok, true, "the ninth-minute sample cannot age in later checks");
  assert.equal(progress(report(14, 14, "1030", "9100")).code, "nano-ledger-confirmations-falling-behind");
});

test("Nano remote counter variation, missing samples and local regression are distinguished", t => {
  const dir = mkdtempSync(join(tmpdir(), "operational-nano-regression-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = (minutes, localConfirmed, peerMedianConfirmed) => finishOperationalReport(dir, [],
    NOW + minutes * 60_000, { nanoLedgerSync: { localBlocks: "9800", localConfirmed, peerMedianConfirmed, peers: 7 } });
  report(0, "1000", "9000");
  assert.equal(report(5, "1010", "9080").ok, true, "a single jump in the peer median is not sufficient");
  assert.equal(report(10, "1020", "9085").ok, true, "a shrinking gap resets the trend");
  assert.equal(report(25, "1030", "9210").ok, true, "a missing interval invalidates the prior baseline");
  const regressed = report(30, "1029", "9200");
  assert.equal(regressed.checks[0].code, "nano-ledger-local-confirmations-regressed");
  assert.deepEqual(regressed.admission, { nano: true, near: true, usdc: true, market: true });
  assert.equal(report(35, "1029", "9205").ok, true, "the next sample starts from the new local counter");
});

test("a slow NEAR node times out before it can become the reference for later probes", async t => {
  // The stalled provider answered after 10 seconds, inside the old 12s
  // probe timeout. Scale only the deadlines, with no live RPC or long wait.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", ms => timeout(ms < 10_000 ? 10 : 2_000));
  for (const all of [false, true]) {
    const f = fixture(({ url, body, init }) => {
      if (body?.method !== "status" || (!all && url.hostname !== "near-1.example")) return;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ jsonrpc: "2.0", id: body.id,
          result: { chain_id: "mainnet", sync_info: { syncing: false } } })), 200);
        init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
      });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const report = await runScheduledOperationalCheck(f.config, f.deps);
    const stage = name => report.checks.find(c => c.stage === name);
    assert.deepEqual(stage("near-node-1"), { stage: "near-node-1", ok: false, code: "RPC_TIMEOUT", domains: [] });
    assert.deepEqual(f.calls.filter(c => c.url.hostname === "near-1.example").map(c => c.body.method), ["status"]);
    assert.equal(stage("near-rpc-ready").ok, !all);
    assert.deepEqual(report.admission, { nano: true, near: !all, usdc: !all, market: true });
  }
});

test("NEAR status and finalized block must fit one deadline, later reads get fresh deadlines", async t => {
  // Expire only the deadlines which were running during status. Each
  // request by itself could finish on time, but their sum exceeds six seconds.
  const timers = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", ms => {
    if (ms !== 6_000) return timeout(ms);
    const controller = new AbortController();
    timers.push(controller);
    return controller.signal;
  });
  for (const late of [true, false]) {
    let duringStatus, expired = false;
    const f = fixture(({ url, body, init }) => {
      if (url.hostname !== "near-0.example") return;
      if (body.method === "status") duringStatus = timers.slice();
      else if (!expired && (late || body.method !== "block")) {
        expired = true;
        for (const timer of duringStatus) timer.abort(new DOMException("timeout", "TimeoutError"));
      }
      init.signal.throwIfAborted();
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.config.nearRpcUrls = ["https://near-0.example"];
    const report = await runScheduledOperationalCheck(f.config, f.deps);
    assert.ok(expired);
    const node = report.checks.find(c => c.stage === "near-node-0");
    assert.equal(node.ok, !late);
    if (late) {
      assert.equal(node.code, "RPC_TIMEOUT");
      assert.deepEqual(f.calls.filter(c => c.url.hostname === "near-0.example").map(c => c.body.method), ["status", "block"]);
    }
    assert.deepEqual(report.admission, { nano: true, near: !late, usdc: !late, market: true });
  }
});

test("a long readiness pass needs a newer bound wallet read at each expiry and never retries a failed proof", async t => {
  for (const scenario of ["healthy", "changed-writer", "changed-capital", "reused", "failed", "first-failed"]) {
    let clock = NOW, reads = 0;
    const f = fixture(({ url, body }) => {
      if (body?.action === "account_history") clock = NOW + 65_000;
      if (url.hostname === "market.example") clock = NOW + 145_000;
      if (body?.method === "block" && url.hostname.startsWith("near-")) return Response.json({ id: body.id,
        result: { header: { height: 100, hash: "same-block", timestamp_nanosec: String(BigInt(clock) * 1_000_000n) } } });
      if (url.pathname === "/near/health") return Response.json({ active: true, network: "mainnet", merchant: "nanoodle.near",
        funding: { enforced: true, ok: true, checkedAt: clock, canQuoteNear: true, canQuoteUsdc: true },
        watcher: { listening: true, lastScanAt: new Date(clock).toISOString(), height: 100, backfilling: false } });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.deps.now = () => clock;
    const original = f.deps.readJson;
    f.deps.readJson = path => {
      const initial = original(path);
      if (path !== "/state/funding-health.json") return initial;
      const sample = structuredClone(initial);
      sample.nanoRpc.configuration = rpcPeerSetId(f.config.nanoRpcUrls);
      sample.nanoRpc.cooldowns = [];
      sample.process = { pid: 103, uid: 45, bootId: "abcabcab-cabc-abca-bcab-cabcabcabcab", startTicks: "191828" };
      sample.checkedAt = new Date(clock).toISOString();
      sample.nanoRpc.lastReadAt = clock;
      if (++reads === 2 && scenario === "first-failed") throw Error("PRIVATE_READ_FAILURE");
      if (reads === 3) {
        if (scenario === "changed-writer") sample.process.startTicks = "191830";
        if (scenario === "changed-capital") sample.reservedRaw = "201";
        if (scenario === "reused") sample.nanoRpc.lastReadAt = NOW + 65_000;
        if (scenario === "failed") sample.ok = false;
      }
      return sample;
    };
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(clock, NOW + 145_000);
    assert.equal(reads, scenario === "first-failed" ? 2 : 3, scenario);
    const ok = scenario === "healthy";
    assert.equal(report.checks.find(c => c.stage === "nano-funding-evidence-freshness").ok, ok, scenario);
    assert.deepEqual(report.admission, { nano: ok, near: ok, usdc: ok, market: ok }, scenario);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_READ_FAILURE|abcabcab|191828|191830/);
  }
});

test("NEAR refund telemetry that ages during checkout probes must be replaced by a fresh healthy sample", async t => {
  for (const scenario of ["fresh", "stale", "wrong-merchant", "stopped", "regressed", "unhealthy", "usdc-closed",
    "already-stale", "already-unhealthy"]) {
    let clock = NOW, reads = 0;
    const f = fixture(({ url }) => {
      if (url.pathname.endsWith("nq_operational_probe_unissued")) clock = NOW + 10_000;
      if (url.pathname !== "/near/health") return;
      const first = ++reads === 1;
      const checkedAt = first ? NOW - (scenario === "already-stale" ? 60_001 : 55_000)
        : scenario === "stale" ? NOW - 55_000 : clock;
      return Response.json({ active: true, network: "mainnet",
        merchant: !first && scenario === "wrong-merchant" ? "other.near" : "nanoodle.near",
        watcher: { listening: first || scenario !== "stopped", lastScanAt: new Date(clock).toISOString(),
          height: !first && scenario === "regressed" ? 99 : 100, backfilling: false },
        funding: { enforced: true, ok: scenario !== (first ? "already-unhealthy" : "unhealthy"),
          checkedAt, canQuoteNear: true, canQuoteUsdc: first || scenario !== "usdc-closed" } });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.deps.now = () => clock;
    const report = await runOperationalCheck(f.config, f.deps);
    assert.equal(reads, scenario.startsWith("already-") ? 1 : 2, scenario);
    assert.deepEqual(report.admission, { nano: true, near: ["fresh", "usdc-closed"].includes(scenario),
      usdc: scenario === "fresh", market: true }, scenario);
  }
});

test("an expiring standby report can be replaced once by a new read for exactly the same checkout state", async t => {
  for (const scenario of ["fresh", "late-expiry", "unchanged-read", "unchanged-file-time", "future", "expired", "failed", "unreadable",
    "writer", "policy", "configuration", "checkpoint", "confirmed", "balance", "reserved", "liabilities", "quorum", "cooling", "no-identity"]) {
    let clock = NOW, reads = 0;
    const f = fixture(({ url, body }) => {
      assert.notEqual(url.hostname, "standby.example");
      if (url.hostname === "nano-0.example") return new Response("", { status: 503 });
      if (scenario === "late-expiry" ? body?.params?.method_name === "ft_metadata" : body?.action === "account_history") {
        clock = NOW + 5_000;
      }
      return null;
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const url = "https://standby.example";
    f.config.nanoStandby = { url, requestsPerMinute: 4 };
    const funding = f.states["/state/funding-health.json"];
    funding.process = { pid: 103, uid: 45, bootId: "abcabcab-cabc-abca-bcab-cabcabcabcab", startTicks: "191828" };
    Object.assign(funding.nanoRpc, { configuredPeers: 3, configuration: rpcPeerSetId([...f.config.nanoRpcUrls, url]),
      standby: { inUse: true, requestsPerMinute: 4 }, cooldowns: [], lastReadAt: NOW - 25_000,
      fundingEvidenceExpiresAt: NOW + 5_000 });
    if (scenario === "no-identity") delete funding.process;
    const read = f.deps.readJson;
    f.deps.now = () => clock;
    f.deps.readJson = path => {
      if (path !== "/state/funding-health.json") return read(path);
      if (++reads === 1) return funding;
      const next = structuredClone(funding), rpc = next.nanoRpc;
      next.checkedAt = new Date(clock).toISOString();
      rpc.lastReadAt = clock - 100;
      rpc.fundingEvidenceExpiresAt = clock + 28_000;
      if (scenario === "unchanged-read") { rpc.lastReadAt = funding.nanoRpc.lastReadAt; delete rpc.fundingEvidenceExpiresAt; }
      if (scenario === "unchanged-file-time") { next.checkedAt = funding.checkedAt; rpc.lastReadAt = NOW; }
      if (scenario === "future") next.checkedAt = new Date(clock + 1).toISOString();
      if (scenario === "expired") rpc.fundingEvidenceExpiresAt = clock;
      if (scenario === "failed") Object.assign(next, { ok: false, code: "nano-rpc-standby-budget" });
      if (scenario === "unreadable") throw Error("private report");
      if (scenario === "writer") next.process.startTicks = "191829";
      if (scenario === "policy") next.writerProtection.enforced = false;
      if (scenario === "configuration") rpc.configuration = "f".repeat(64);
      if (scenario === "checkpoint") rpc.checkpoint.head.hash = "F".repeat(64);
      if (scenario === "confirmed") rpc.checkpoint.confirmed.blockCount = "9";
      if (scenario === "balance") next.balanceRaw = String(BigInt(next.balanceRaw) + 1n);
      if (scenario === "reserved") next.reservedRaw = "201";
      if (scenario === "liabilities") next.liabilitiesRaw = "99";
      if (scenario === "quorum") rpc.readablePeers = 1;
      if (scenario === "cooling") rpc.cooldowns = [{ peer: 2, until: clock + 5_000 }];
      return next;
    };
    const result = await runOperationalCheck(f.config, f.deps);
    const ready = ["fresh", "late-expiry"].includes(scenario);
    assert.equal(reads, scenario === "no-identity" ? 1 : 2, scenario);
    assert.equal(result.checks.find(c => c.stage === "nano-funding-evidence-freshness").ok, ready, scenario);
    assert.deepEqual(result.admission, { nano: false, near: ready, usdc: ready, market: ready }, scenario);
    assert.ok(result.checks.some(c => c.code === "nano-payment-read-standby-unverified"), scenario);
    assert.doesNotMatch(JSON.stringify(result), /abcabcab|191828|private report|standby\.example/);
  }
});

test("merchant probes survive transport failures only on peers proving the selected finalized block", async t => {
  for (const scenario of ["gateway", "limited", "lost", "token", "not-authorized", "unregistered", "invalid-token", "malformed",
    "stale-proof", "wrong-height", "wrong-hash", "wrong-network", "all-down"]) {
    const keyProbe = p => p?.request_type === "view_access_key" && p?.finality === "final";
    let now = NOW;
    const f = fixture(({ url, body }) => {
      if (!url.hostname.startsWith("near-")) return;
      const first = url.hostname === "near-0.example";
      const json = result => Response.json({ jsonrpc: "2.0", id: body.id, result });
      if (!first && scenario === "wrong-network" && body.method === "status") return json({ chain_id: "testnet" });
      if (body.method !== "query") return;
      const p = body.params;
      if (!first && p.block_id === "same-block" && p.request_type === "view_access_key") {
        if (scenario === "stale-proof") now = NOW + 90_001;
        if (scenario === "all-down") return new Response("", { status: 503 });
        if (scenario === "wrong-height" || scenario === "wrong-hash") return json({
          permission: "FullAccess", nonce: 100, block_height: scenario === "wrong-height" ? 99 : 100,
          block_hash: scenario === "wrong-hash" ? "different-block" : "same-block",
        });
        return;
      }
      if (!first) return;
      if (["token", "unregistered", "invalid-token"].includes(scenario)) {
        if (p.method_name === "ft_metadata") {
          if (scenario === "invalid-token") return json({ result: [...Buffer.from('{"symbol":"other"}')] });
          return new Response("broken proxy", { status: 502 });
        }
        if (p.method_name === "storage_balance_of" && p.finality === "final") {
          if (scenario === "unregistered") return json({ result: [...Buffer.from("null")] });
          if (scenario === "invalid-token") return new Response("", { status: 502 });
        }
        return;
      }
      if (!keyProbe(p)) return;
      if (scenario === "not-authorized") return json({ permission: "FunctionCall" });
      if (scenario === "malformed") return new Response("not-json");
      if (scenario === "lost") throw TypeError("connection lost");
      if (scenario === "limited") return new Response("", { status: 429, headers: { "retry-after": "90" } });
      return new Response("PRIVATE_HTTP_ERROR", { status: 503 });
    });
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    f.deps.now = () => now;
    const report = await runOperationalCheck(f.config, f.deps);
    const stage = name => report.checks.find(c => c.stage === name);
    const success = ["gateway", "limited", "lost", "token"].includes(scenario);
    const tokenError = ["unregistered", "invalid-token"].includes(scenario);
    assert.equal(stage("near-refund-authority")?.ok, success || tokenError, scenario);
    assert.equal(report.admission.near, success || tokenError, scenario);
    assert.equal(report.admission.usdc, success, scenario);
    if (success) assert.ok(report.checks.some(c => c.stage.endsWith("-peer-0") && c.code === "RPC_HTTP" && !c.domains.length), scenario);
    if (tokenError) assert.equal(stage("usdc-receive-registration")?.code, scenario === "invalid-token" ? "BAD_TOKEN" : "USDC_NOT_REGISTERED");
    if (scenario === "not-authorized") assert.equal(stage("near-refund-authority")?.code, "near-refund-key-not-authorized");
    if (["wrong-hash", "wrong-height"].includes(scenario)) assert.equal(stage("near-refund-authority")?.code, "near-merchant-checkpoint-disagrees");
    if (scenario === "limited") {
      const calls = f.calls.filter(call => call.url.hostname === "near-0.example");
      assert.equal(keyProbe(calls.at(-1).body?.params), true, "no more traffic after the first 429");
    }
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_HTTP_ERROR|near-0\.example/);
  }
});

test("the scheduled check samples all state after one recent standby pause and still reports any ongoing failure", async t => {
  for (const mode of ["recovered", "ongoing", "underfunded", "lost-peer", "stale", "storage", "policy", "unknown-pause"]) {
    const f = fixture();
    t.after(() => rmSync(f.config.stateDir, { recursive: true, force: true }));
    const url = "https://standby.example";
    f.config.nanoStandby = { url, requestsPerMinute: 4 };
    const path = "/state/funding-health.json";
    const live = f.states[path], configuration = rpcPeerSetId([...f.config.nanoRpcUrls, url]);
    const lastFailedAt = NOW - (mode === "stale" ? 10_000 : 2_000);
    const code = mode === "storage" ? "funding-storage-unavailable" : "nano-rpc-standby-budget";
    const pause = { code, lastFailedAt, recoveredAt: null };
    const failed = { v: 1, ok: false, checkedAt: new Date(lastFailedAt).toISOString(), code,
      nanoRpc: { configuration: mode === "policy" ? "f".repeat(64) : configuration, configuredPeers: 3, cooldowns: [] },
      ...(mode === "unknown-pause" ? {} : { pause }) };
    Object.assign(live.nanoRpc, { configuration, configuredPeers: 3, cooldowns: [],
      standby: { inUse: false, requestsPerMinute: 4, coldPaymentScanRequests: 4 } });
    f.states[path] = failed;
    const delays = [];
    let clock = NOW;
    f.deps.now = () => clock;
    f.deps.delay = async ms => {
      assert.equal(f.calls.length, 0);
      delays.push(ms);
      clock += ms;
      if (mode === "ongoing") return;
      f.states[path] = live;
      live.checkedAt = new Date(clock).toISOString();
      live.nanoRpc.lastReadAt = clock;
      live.pause = { ...pause, recoveredAt: clock };
      if (mode === "underfunded") live.balanceRaw = "0";
      if (mode === "lost-peer") live.nanoRpc.readablePeers = 1;
    };
    const report = await runScheduledOperationalCheck(f.config, f.deps);
    assert.deepEqual(delays, ["stale", "storage", "policy", "unknown-pause"].includes(mode) ? [] : [5_500], mode);
    const ready = mode === "recovered";
    assert.deepEqual(report.admission, { nano: ready, near: ready, usdc: ready, market: ready }, mode);
    if (ready) assert.deepEqual(report.fundingPause, { ...pause, recoveredAt: clock });
    else assert.equal(report.fundingPause, undefined);
    assert.ok(!f.calls.some(c => c.url.hostname === "standby.example"));
    assert.doesNotMatch(JSON.stringify(report), /standby\.example/);
  }
});
