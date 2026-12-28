/**
 * End to end: the real server binary in NEAR mode, driven over MCP-over-HTTP,
 * against the local NEAR chain and NanoGPT stand-ins in
 * tests/fixtures/near-fake-chain.mjs. The full agent conversation (and its
 * refusal, replay and restart paths) is scripts/near-simulate.mjs, run here
 * silently; the remaining tests cover startup configuration. Offline.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSimulation, startServer, mcpClient, freePort } from "../scripts/near-simulate.mjs";
import { runDualSimulation, nanoNode } from "../scripts/dual-simulate.mjs";
import { randomBytes } from "node:crypto";
import { createFakeChain, throwawayNearKey, nanoGptMock, WORKED_GRAPH } from "./fixtures/near-fake-chain.mjs";
import { parseNearToYocto } from "../src/near/amount.mjs";
import { USDC_CONTRACTS } from "../src/near/ft.mjs";
import { callMcp } from "../src/near-site-browser.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "nanoodle-mcp.mjs");

test("the simulated agent conversation passes every check (quote, pay, receipt, replay, refusals, restarts, balances)", { timeout: 120_000 }, async () => {
  const lines = [];
  const { failures, checks, facts } = await runSimulation({ print: (l) => lines.push(l) });
  assert.deepEqual(failures, [], lines.join("\n"));
  assert.ok(checks >= 35, `ran ${checks} checks`);
  assert.equal(facts.receipt.charged.yocto, "3102197802197802197803");
  assert.equal(facts.receipt.outcome, "succeeded");
  assert.match(lines.join("\n"), /PASS: all \d+ checks passed/);
});

test("one server, both rails: Nano and NEAR quotes for one tool, a NEAR-paid custom graph, /rates refresh and SIGHUP reload", { timeout: 120_000 }, async () => {
  const lines = [];
  const { failures, checks } = await runDualSimulation({ print: (l) => lines.push(l) });
  assert.deepEqual(failures, [], lines.join("\n"));
  assert.ok(checks >= 20, `ran ${checks} checks`);
});

async function fixtureDirs() {
  const work = await mkdtemp(join(tmpdir(), "near-e2e-"));
  const graphsDir = join(work, "noodles"), outDir = join(work, "out");
  await mkdir(graphsDir, { recursive: true });
  await writeFile(join(graphsDir, "idea-poster.json"), JSON.stringify(WORKED_GRAPH));
  return { graphsDir, outDir };
}

test("the paid server refuses malformed graphs and accepts typed documents without dispatching a model", { timeout: 60_000 }, async t => {
  const { graphsDir, outDir } = await fixtureDirs();
  const badTarget = structuredClone(WORKED_GRAPH);
  badTarget.links[0].to.port = "promtp";
  const dangling = structuredClone(WORKED_GRAPH);
  dangling.links[0].from.node = "missing";
  const competing = {
    ...WORKED_GRAPH,
    nodes: [...WORKED_GRAPH.nodes, { id: "second", type: "text", fields: { text: "competing input" } }],
    links: [...WORKED_GRAPH.links, { from: { node: "second", port: "text" }, to: WORKED_GRAPH.links[0].to }],
  };
  const cases = [
    ["bad-target", badTarget, "UNSAFE_WIRING", /Node "n2" has no input port "promtp"/],
    ["dangling-source", dangling, "UNSAFE_WIRING", /missing source node "missing"/],
    ["competing-inputs", competing, "UNSAFE_WIRING", /has competing wires/],
    ["missing-node-id", { ...WORKED_GRAPH, nodes: [...WORKED_GRAPH.nodes, { type: "text" }] }, "BAD_GRAPH", /missing or invalid id/],
    ["missing-node-type", { ...WORKED_GRAPH, nodes: [...WORKED_GRAPH.nodes, { id: "incomplete" }] }, "BAD_GRAPH", /missing or invalid type/],
    ["null-node", { ...WORKED_GRAPH, nodes: [...WORKED_GRAPH.nodes, null] }, "BAD_GRAPH", /must be an object/],
  ];
  await Promise.all(cases.map(([name, graph]) => writeFile(join(graphsDir, `${name}.json`), JSON.stringify(graph))));
  const chain = createFakeChain(), key = await throwawayNearKey(), nano = nanoGptMock();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  let srv;
  t.after(async () => {
    await srv?.kill();
    await Promise.all([chain.close(), nano.close?.()]);
    await rm(dirname(outDir), { recursive: true, force: true });
  });
  await Promise.all([chain.listen(), nano.listen()]);
  const port = await freePort();
  srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port });
  const mcp = mcpClient(`http://127.0.0.1:${port}`);
  const listed = new Set((await mcp.list()).map(tool => tool.name));
  assert.ok(listed.has("idea-poster") && listed.has("run_noodle"));
  for (const [name, graph, code, detail] of cases) {
    assert.equal(listed.has(name), false, name);
    const saved = await mcp.call(name, { Idea: "a testing brief" });
    assert.equal(saved.rpcError?.code, -32602, name);
    const composed = await mcp.call("run_noodle", { graph, inputs: { Idea: "a testing brief" } });
    assert.equal(composed.isError, true, name);
    assert.equal(composed.structuredContent.payment, undefined, name);
    assert.ok(composed.structuredContent.refusals.some(r => r.code === code && detail.test(r.message)), name);
  }
  const document = await mcp.call("run_noodle", {
    graph: { nodes: [{ id: "doc", type: "dupload", name: "Notes", fields: {} }], links: [] },
    inputs: { Notes: "data:text/plain;base64," + Buffer.from("A testing brief").toString("base64") },
  });
  assert.equal(document.structuredContent?.free, true);
  assert.equal(document.structuredContent.payment, undefined);
  assert.ok(document.content.some(c => c.text?.includes("A testing brief")));
  assert.ok((await mcp.call("idea-poster", { Idea: "a testing brief" })).structuredContent?.payment);
  assert.equal(nano.runs(), 0);
});

for (const workflow of ["idea-poster", "run_noodle", "text-only"]) test(`${workflow}: payment page streams progress and retains the result across restart`, { timeout: 60_000 }, async () => {
  const textOnly = workflow === "text-only", name = textOnly ? "run_noodle" : workflow;
  const { graphsDir, outDir } = await fixtureDirs();
  const chain = createFakeChain(), key = await throwawayNearKey();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  chain.addAccount("payer.testnet", parseNearToYocto("2"));
  let releaseChat, gotRunning;
  const held = new Promise(resolve => { releaseChat = resolve; });
  const running = new Promise(resolve => { gotRunning = resolve; });
  const nano = nanoGptMock({ beforeChat: () => held });
  await chain.listen(); await nano.listen();
  const port = await freePort();
  const serverOptions = { graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port };
  let srv = await startServer(serverOptions);
  const base = `http://127.0.0.1:${port}`, snapshots = [];
  try {
    const graph = textOnly ? { ...WORKED_GRAPH, nodes: WORKED_GRAPH.nodes.slice(0, 2), links: WORKED_GRAPH.links.slice(0, 1) } : WORKED_GRAPH;
    const args = name === "run_noodle" ? { graph, inputs: { Idea: "PRIVATE BRIEF" } } : { Idea: "PRIVATE BRIEF" };
    const quote = await mcpClient(base).call(name, args), p = quote.structuredContent.payment;
    const unpaidResult = await fetch(`${base}/near/result/${p.paymentId}`);
    assert.equal(unpaidResult.status, 202, "reading a result never starts unpaid work");
    assert.equal(nano.runs(), 0);
    const watching = await fetch(`${base}/near/watch/${p.paymentId}?run=1`);
    const runFrames = [], reader = watching.body.getReader(), decoder = new TextDecoder();
    let stream = "", sawRunning;
    const runningOnPaymentPage = new Promise(resolve => { sawRunning = resolve; });
    const follow = (async () => {
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        stream += decoder.decode(chunk.value, { stream: true });
        let end;
        while ((end = stream.indexOf("\n\n")) >= 0) {
          const frame = stream.slice(0, end); stream = stream.slice(end + 2);
          const data = frame.split("\n").find(line => line.startsWith("data: "));
          if (!data) continue;
          const state = JSON.parse(data.slice(6)); runFrames.push(state);
          if (state.status === "running" && state.workflow?.nodes.some(n => n.status === "running")) sawRunning();
        }
      }
    })();
    chain.transfer("payer.testnet", "merchant.testnet", BigInt(p.amountYocto), { blockTimeMs: Date.now() + 1 });
    const status = await (await fetch(p.statusUrl + "?wait=1")).json();
    assert.equal(status.status, "paid");
    let completed = false;
    const result = callMcp(name, { ...args, _payment_id: p.paymentId }, {
      fetch: (url, init) => fetch(base + url, init),
      onWorkflow: state => { snapshots.push(state); if (state.nodes.find(n => n.id === "n2")?.status === "running") gotRunning(); },
    }).then(r => { completed = true; return r; });
    await running;
    await runningOnPaymentPage;
    assert.equal(runFrames.find(frame => frame.status === "paid").done, false, "payment-page subscription remains open after payment");
    assert.equal(completed, false, "a real running node reaches the browser while its provider is still blocked");
    const attached = await (await fetch(p.statusUrl)).json();
    assert.equal(attached.status, "running");
    assert.equal(attached.workflow.nodes.find(n => n.id === "n2").status, "running");
    assert.equal(attached.workflow.nodes.find(n => n.id === "n1").status, "done");
    assert.doesNotMatch(JSON.stringify(attached.workflow), /PRIVATE BRIEF|fields|prompt|runId/);
    releaseChat();
    const done = await result;
    await follow;
    assert.equal(runFrames.at(-1).status, "settled"); assert.equal(runFrames.at(-1).done, true);
    const paidResult = await fetch(`${base}/near/result/${p.paymentId}`);
    assert.equal(paidResult.status, 200); assert.equal(paidResult.headers.get("cache-control"), "no-store");
    assert.deepEqual(await paidResult.json(), done, "private payment page receives the same paid result as the MCP caller");
    assert.equal(done.structuredContent.receipt.outcome, "succeeded");
    assert.equal(snapshots.at(-1).status, "succeeded");
    assert.ok(snapshots.at(-1).nodes.every(n => n.status === "done"));
    const beforeRestart = runFrames.at(-1);
    await srv.kill();
    srv = null;
    srv = await startServer(serverOptions);
    const restored = await (await fetch(p.statusUrl)).json();
    assert.equal(restored.status, "settled");
    assert.deepEqual(restored.workflow, beforeRestart.workflow);
    assert.deepEqual(restored.receipt, beforeRestart.receipt);
    assert.doesNotMatch(JSON.stringify(restored.workflow), /PRIVATE BRIEF|fields|prompt|runId/);
    const terminalStream = await (await fetch(`${base}/near/watch/${p.paymentId}?run=1`)).text();
    const data = terminalStream.split("\n").find(line => line.startsWith("data: "));
    assert.deepEqual(JSON.parse(data.slice(6)).workflow, restored.workflow);
    const restoredResult = await (await fetch(`${base}/near/result/${p.paymentId}`)).json();
    const replay = await mcpClient(base).call(name, { ...args, _payment_id: p.paymentId });
    if (textOnly) {
      assert.ok(done.content.some(part => part.text === nano.REPLY));
      assert.deepEqual(restoredResult, done);
      assert.deepEqual(replay, done);
      const sidecar = await fetch(`${base}/out/.near-results%2F${p.paymentId}.json`);
      assert.equal(sidecar.status, 404);
    } else {
      const media = done.content.find(part => part.type === "text" && part.text.includes("/out/"));
      assert.ok(media);
      assert.ok(restoredResult.content.some(part => part.text === media.text));
    }
    assert.equal(nano.runs(), 1, "reconnecting or replaying never starts another model call");
    assert.equal(chain.sendTxCount, 1);
  } finally { releaseChat(); await srv?.kill(); await chain.close(); await nano.close(); }
});

/** Run the bin to completion (for configurations it must refuse). */
function runBin(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { PATH: process.env.PATH, NANOGPT_API_KEY: "test-key", ...env },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => { stderr += c; });
    const t = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("exit", (code) => { clearTimeout(t); resolve({ code, stderr }); });
  });
}

test("NEAR mode serves llms.txt and the landing page with the NEAR payment note", { timeout: 60_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const chain = createFakeChain();
  const key = await throwawayNearKey();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  const nano = nanoGptMock();
  await chain.listen();
  await nano.listen();
  const port = await freePort();
  const srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port });
  try {
    const base = `http://127.0.0.1:${port}`;
    const llms = await (await fetch(base + "/llms.txt")).text();
    assert.match(llms, /takes native NEAR on NEAR testnet/);
    assert.doesNotMatch(llms, /Nano payment guide/, "no Nano payment guide on a NEAR server");
    const landing = await (await fetch(base + "/")).text();
    assert.match(landing, /Give your agents/);
    assert.match(landing, /id="near-studio"/);
    assert.doesNotMatch(landing, /option value="usdc"/, "USDC is offered only when enabled");
    const tools = await mcpClient(base).list();
    assert.ok(tools.some((t) => t.name === "price_noodle"));
    assert.doesNotMatch(srv.stderr, new RegExp(key.secretKey.slice(8, 30)), "the key is never logged");
  } finally {
    await srv.kill();
    await chain.close();
    await nano.close();
  }
});

test("NEAR mode refuses unsafe configurations at startup", { timeout: 60_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const key = await throwawayNearKey();
  const base = ["--graphs", graphsDir, "--out", outDir];

  let r = await runBin([...base, "--near-merchant", "merchant.testnet"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--near-merchant only makes sense with --serve/);

  // Both rails together are allowed (one server, Nano or NEAR per call), but the Nano rail still needs its wallet.
  r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", "--charge-usd", "0.05"]);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stderr, /pick one/);
  assert.match(r.stderr, /--charge-usd needs a Nano wallet/);

  for (const [flag, v, msg] of [
    ["--near-swap-spread-bps", "2001", /swap spread must be a whole number of basis points from 0 to 2000/],
    ["--near-quote-ttl-min", "0", /--near-quote-ttl-min expects a whole number of minutes from 1 to 120/],
    ["--near-quote-ttl-min", "121", /--near-quote-ttl-min expects/],
    ["--near-paid-run-window-min", "0", /--near-paid-run-window-min expects a whole number of minutes from 1 to 1440/],
    ["--near-paid-run-window-min", "1441", /--near-paid-run-window-min expects/],
    ["--near-rates-refresh-s", "-1", /--near-rates-refresh-s expects/],
    ["--near-rate-max-age-min", "0", /--near-rate-max-age-min expects a whole number of minutes from 5 to 1440/],
    ["--near-rate-max-age-min", "4", /--near-rate-max-age-min expects/],
    ["--near-rate-max-age-min", "1441", /--near-rate-max-age-min expects/],
    ["--near-quotes-per-client", "-1", /--near-quotes-per-client expects a whole number from 0 to 1000/],
  ]) {
    r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", flag, v], { NEAR_PRIVATE_KEY: key.secretKey });
    assert.equal(r.code, 1, flag);
    assert.match(r.stderr, msg, flag);
  }
  // Sale terms (src/sale/terms.mjs): a value that names no terms stops the server before any quote, or any RPC.
  for (const v of ["exact-2", "EXACT-1", "deposit"]) {
    r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet"], { NEAR_PRIVATE_KEY: key.secretKey, NANOODLE_SALE_TERMS: v,
      NANOGPT_BASE_URL: "http://127.0.0.1:9", NANOODLE_WRITER_LOCK_DIR: join(outDir, "writer-locks") });
    assert.equal(r.code, 1, v);
    assert.match(r.stderr, /NANOODLE_SALE_TERMS must be/, v);
  }
  r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-swap-spread-bps", "100"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /the --near-\* options need --near-merchant/);

  r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", "--near-key", "ed25519:abc"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not accepted: a key on the command line/);

  r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet"], { NANOGPT_API_KEY: "" });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /needs a NanoGPT funding source/);

  // RPC on the wrong network, and a key that is not the merchant's
  const mainnet = createFakeChain({ chainId: "mainnet" });
  await mainnet.listen();
  const testnet = createFakeChain();
  testnet.addAccount("merchant.testnet", 1n); // no access key for our throwaway key
  await testnet.listen();
  try {
    const testEnv = { NEAR_PRIVATE_KEY: key.secretKey, NANOODLE_WRITER_LOCK_DIR: join(outDir, "writer-locks") };
    r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", "--near-rpc", mainnet.url], testEnv);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /is on "mainnet", not testnet/);
    assert.ok(!r.stderr.includes(key.secretKey), "the secret key is never printed");

    r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", "--near-rpc", testnet.url], testEnv);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /is not an access key of merchant\.testnet on testnet/);
    assert.ok(!r.stderr.includes(key.secretKey));
  } finally {
    await mainnet.close();
    await testnet.close();
  }
});

test("a native wallet transfer is discovered automatically and unblocks the MCP payment stream", { timeout: 30_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const chain = createFakeChain(); const key = await throwawayNearKey();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  chain.addAccount("payer.testnet", parseNearToYocto("2"));
  const nano = nanoGptMock(); await chain.listen(); await nano.listen();
  const port = await freePort();
  const srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port });
  const base = `http://127.0.0.1:${port}`;
  try {
    const client = mcpClient(base); const args = { Idea: "a lighthouse at dawn" };
    const q = await client.call("idea-poster", args); const p = q.structuredContent.payment;
    const stream = await fetch(p.watchUrl); const frames = stream.text();
    chain.transfer("payer.testnet", "merchant.testnet", BigInt(p.amountYocto), { blockTimeMs: Date.now() + 1 });
    assert.match(await frames, /"status":"paid"/);
    const result = await client.call("idea-poster", { ...args, _payment_id: p.paymentId });
    assert.equal(result.structuredContent.receipt.refund.status, "sent");
    const health = await (await fetch(base + "/near/health")).json();
    assert.equal(health.watcher.listening, true);
    assert.equal(health.active, true);
    for (const path of ["/setup", "/setup/status", "/near-setup.js"]) {
      assert.equal((await fetch(base + path)).status, 404, "merchant setup is not exposed");
    }
  } finally { await srv.kill(); await chain.close(); await nano.close(); }
});

test("NANOODLE_SALE_TERMS: from the environment or --env-file (the file wins); a bad value stops the server, with both rails on too", { timeout: 120_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const key = await throwawayNearKey();
  const base = ["--graphs", graphsDir, "--out", outDir];
  // Every endpoint is a closed local port: nothing here may reach a real host.
  const closed = "http://127.0.0.1:9";
  const lockDir = join(outDir, "writer-locks");
  // Both rails on one server: a NEAR problem that is the chain's leaves the Nano rail serving with NEAR
  // off, but a typo in the terms is this server's configuration. It used to turn NEAR off silently.
  let r = await runBin([...base, "--serve", "127.0.0.1:1", "--charge-usd", "0.05", "--nano-rpc", closed, "--no-local-work",
    "--near-merchant", "merchant.testnet", "--near-rpc", closed],
  { NEAR_PRIVATE_KEY: key.secretKey, NANO_SEED: randomBytes(32).toString("hex"), NANOODLE_SALE_TERMS: "bogus",
    NANOGPT_BASE_URL: closed, NANOODLE_WRITER_LOCK_DIR: lockDir });
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /NANOODLE_SALE_TERMS must be "deposit-1" or "exact-1", not "bogus"/);
  assert.doesNotMatch(r.stderr, /NEAR PAYMENTS ARE OFF/);
  // In --env-file it is read and checked the same way (it used to be ignored there).
  const envFile = join(dirname(outDir), "server.env");
  await writeFile(envFile, `NEAR_PRIVATE_KEY=${key.secretKey}\nNANOODLE_SALE_TERMS=exact-2\n`);
  r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", "--near-rpc", closed, "--env-file", envFile],
    { NANOGPT_BASE_URL: closed, NANOODLE_WRITER_LOCK_DIR: lockDir });
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /NANOODLE_SALE_TERMS must be "deposit-1" or "exact-1", not "exact-2"/);

  const chain = createFakeChain();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  const nano = nanoGptMock();
  await chain.listen();
  await nano.listen();
  const args = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
  let srv = null;
  try {
    // exact-1 in the file: new quotes are sold on exact-1, and the server says so.
    await writeFile(envFile, `NEAR_PRIVATE_KEY=${key.secretKey}\nNANOODLE_SALE_TERMS=exact-1\n`);
    let port = await freePort();
    srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port, envFile });
    assert.match(srv.stderr, /NEAR and USDC quotes are sold on exact-1 terms/);
    let q = await mcpClient(`http://127.0.0.1:${port}`).call("run_noodle", args);
    assert.ok(!q.isError, JSON.stringify(q.content).slice(0, 2000));
    assert.equal(q.structuredContent.terms, "exact-1");
    await srv.kill();
    // The file wins over the environment, as for the other values it holds.
    await writeFile(envFile, `NEAR_PRIVATE_KEY=${key.secretKey}\nNANOODLE_SALE_TERMS=deposit-1\n`);
    port = await freePort();
    srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port, envFile, saleTerms: "exact-1" });
    assert.doesNotMatch(srv.stderr, /sold on exact-1 terms/);
    q = await mcpClient(`http://127.0.0.1:${port}`).call("run_noodle", args);
    assert.equal(q.structuredContent.terms, undefined, "deposit-1");
    assert.ok(q.structuredContent.payment.paymentId);
  } finally {
    await srv?.kill();
    await chain.close();
    await nano.close();
  }
});

test("an empty NANOODLE_SALE_TERMS= in --env-file is no entry: the next line (a key) is never its value, the server sells on the default, exact-1, and no secret reaches stderr", { timeout: 120_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const key = await throwawayNearKey();
  const base = ["--graphs", graphsDir, "--out", outDir];
  const closed = "http://127.0.0.1:9";
  const lockDir = join(outDir, "writer-locks");
  const envFile = join(dirname(outDir), "server.env");
  // Throwaways typed here, never real keys: what must not be read as a value or printed.
  const API_KEY = "sk-fake-0123456789abcdefghij";
  const nearFragment = key.secretKey.slice(8, 24);
  const leaked = (stderr) => stderr.includes("0123456789abcdef") || stderr.includes(nearFragment);

  const chain = createFakeChain();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  const nano = nanoGptMock();
  await chain.listen();
  await nano.listen();
  const args = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
  let srv = null;
  try {
    // An empty placeholder, then a key line: the placeholder is unset (exact-1), and the key is read as the key.
    for (const next of [`NANOGPT_API_KEY=${API_KEY}`, `NEAR_PRIVATE_KEY=${key.secretKey}`]) {
      await writeFile(envFile, `NANOODLE_SALE_TERMS=\n${next}\nNEAR_PRIVATE_KEY=${key.secretKey}\n`);
      const port = await freePort();
      srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port, envFile });
      assert.match(srv.stderr, /sold on exact-1 terms/, next.split("=")[0]);
      assert.doesNotMatch(srv.stderr, /NANOODLE_SALE_TERMS must be/, next.split("=")[0]);
      assert.equal(leaked(srv.stderr), false, "no secret in stderr");
      const q = await mcpClient(`http://127.0.0.1:${port}`).call("run_noodle", args);
      assert.ok(!q.isError, JSON.stringify(q.content).slice(0, 2000));
      assert.equal(q.structuredContent.terms, "exact-1");
      assert.ok(q.structuredContent.payment.paymentId);
      await srv.kill();
      srv = null;
    }
    // No entry, so the name's next entry applies (CRLF line ends too).
    await writeFile(envFile, `NANOODLE_SALE_TERMS=\r\nNANOGPT_API_KEY=${API_KEY}\r\nNANOODLE_SALE_TERMS=deposit-1\r\nNEAR_PRIVATE_KEY=${key.secretKey}\r\n`);
    const port = await freePort();
    srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port, envFile });
    assert.doesNotMatch(srv.stderr, /sold on exact-1 terms/);
    assert.equal(leaked(srv.stderr), false, "no secret in stderr");
    const q = await mcpClient(`http://127.0.0.1:${port}`).call("run_noodle", args);
    assert.equal(q.structuredContent.terms, undefined, JSON.stringify(q.content).slice(0, 2000));
  } finally {
    await srv?.kill();
    await chain.close();
    await nano.close();
  }

  // A value that is not a plain word is refused, and not repeated: from the file (a key pasted on the
  // same line, or a comment after the value) or from the environment.
  for (const line of [`NANOODLE_SALE_TERMS=exact-1 ${API_KEY}`, `NANOODLE_SALE_TERMS="${key.secretKey}"`, "NANOODLE_SALE_TERMS=exact-1 # operator note"]) {
    await writeFile(envFile, `NEAR_PRIVATE_KEY=${key.secretKey}\n${line}\n`);
    const r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", "--near-rpc", closed, "--env-file", envFile],
      { NANOGPT_BASE_URL: closed, NANOODLE_WRITER_LOCK_DIR: lockDir });
    assert.equal(r.code, 1, line.slice(0, 24));
    assert.match(r.stderr, /NANOODLE_SALE_TERMS must be "deposit-1" or "exact-1"; the value given is neither, and is not repeated here/);
    assert.equal(leaked(r.stderr) || r.stderr.includes("operator note"), false, "the value is not printed");
  }
  const r = await runBin([...base, "--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", "--near-rpc", closed],
    { NEAR_PRIVATE_KEY: key.secretKey, NANOODLE_SALE_TERMS: key.secretKey, NANOGPT_BASE_URL: closed, NANOODLE_WRITER_LOCK_DIR: lockDir });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /NANOODLE_SALE_TERMS must be/);
  assert.equal(leaked(r.stderr), false, "the environment's value is not printed either");
});

test("--env-file with CR-only or Unicode line ends: an empty NANOODLE_SALE_TERMS= is still no entry, the key on the next line is never its value, and the keys are read (S4 close)", { timeout: 120_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const key = await throwawayNearKey();
  const envFile = join(dirname(outDir), "server.env");
  // A throwaway typed here, never a real key: what must not be read as a value or printed.
  const API_KEY = "sk-fake-0123456789abcdefghij";
  const nearFragment = key.secretKey.slice(8, 24);
  const leaked = (stderr) => stderr.includes("0123456789abcdef") || stderr.includes(nearFragment);
  const chain = createFakeChain();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  const nano = nanoGptMock();
  await chain.listen();
  await nano.listen();
  const args = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
  let srv = null;
  try {
    // A file saved with old Mac line ends (CR only) used to give the empty entry the rest of the file as its value.
    for (const [label, end] of [["CR", "\r"], ["U+2028", " "]]) {
      await writeFile(envFile, `NANOODLE_SALE_TERMS=${end}NANOGPT_API_KEY=${API_KEY}${end}NEAR_PRIVATE_KEY=${key.secretKey}${end}`);
      let port = await freePort();
      srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port, envFile });
      assert.match(srv.stderr, /sold on exact-1 terms/, label);
      assert.doesNotMatch(srv.stderr, /NANOODLE_SALE_TERMS must be/, label);
      assert.equal(leaked(srv.stderr), false, `${label}: no secret in stderr`);
      let q = await mcpClient(`http://127.0.0.1:${port}`).call("run_noodle", args);
      assert.ok(!q.isError, JSON.stringify(q.content).slice(0, 2000));
      assert.equal(q.structuredContent.terms, "exact-1", `${label}: the default`);
      await srv.kill();
      srv = null;
      // The name's next entry, on its own line, applies.
      await writeFile(envFile, `NANOODLE_SALE_TERMS=${end}NANOODLE_SALE_TERMS=deposit-1${end}NEAR_PRIVATE_KEY=${key.secretKey}${end}`);
      port = await freePort();
      srv = await startServer({ graphsDir, outDir, chainUrl: chain.url, nanoUrl: nano.url, secretKey: key.secretKey, port, envFile });
      assert.doesNotMatch(srv.stderr, /sold on exact-1 terms/, label);
      q = await mcpClient(`http://127.0.0.1:${port}`).call("run_noodle", args);
      assert.equal(q.structuredContent.terms, undefined, `${label}: ${JSON.stringify(q.content).slice(0, 2000)}`);
      await srv.kill();
      srv = null;
    }
  } finally {
    await srv?.kill();
    await chain.close();
    await nano.close();
  }
});

/** Start the bin with both rails and wait until it serves; resolves { stderr(), kill }. */
async function startDual({ graphsDir, outDir, port, nearRpc, nanoRpc, nanoUrl, secretKey, nearPort, usdc = false, aliases = "" }) {
  const child = spawn(process.execPath, [
    BIN, "--graphs", graphsDir, "--out", outDir, "--serve", `127.0.0.1:${port}`,
    "--charge-usd", "0.05", "--nano-rpc", nanoRpc, "--no-local-work", "--near-usd", "3.64",
    "--near-merchant", "merchant.testnet", "--near-network", "testnet", "--near-rpc", nearRpc,
    ...(nearPort ? ["--near-serve", `127.0.0.1:${nearPort}`, "--near-public-url", `http://127.0.0.1:${nearPort}`] : []),
  ], {
    env: { PATH: process.env.PATH, HOME: outDir, NANOODLE_WRITER_LOCK_DIR: join(outDir, "writer-locks"), NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: nanoUrl, NANO_SEED: randomBytes(32).toString("hex"), NEAR_PRIVATE_KEY: secretKey,
      NEAR_USDC: usdc ? "1" : "0", NEAR_PUBLIC_ALIASES: aliases },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => { stderr += c; });
  const t0 = Date.now();
  while (!/MCP over HTTP on/.test(stderr)) {
    if (child.exitCode !== null) throw new Error("server exited during startup:\n" + stderr);
    if (Date.now() - t0 > 30_000) { child.kill("SIGKILL"); throw new Error("server did not start:\n" + stderr); }
    await new Promise((r) => setTimeout(r, 25));
  }
  return { stderr: () => stderr, kill: () => new Promise((r) => { child.once("exit", r); child.kill("SIGKILL"); }) };
}

test("NEAR hostname shares one process: wallet page, confirmation, monitor, automatic resume and native change", { timeout: 60_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const chain = createFakeChain();
  const key = await throwawayNearKey();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  chain.addAccount("payer.testnet", parseNearToYocto("2"));
  const nano = nanoGptMock();
  await chain.listen();
  await nano.listen();
  const node = await nanoNode();
  const port = await freePort(), nearPort = await freePort();
  const srv = await startDual({ graphsDir, outDir, port, nearPort, nearRpc: chain.url, nanoRpc: node.url, nanoUrl: nano.url, secretKey: key.secretKey });
  const base = `http://127.0.0.1:${nearPort}`;
  try {
    assert.match(srv.stderr(), /shared Nano funding pool/);
    const mcp = mcpClient(base);
    const tools = await mcp.list();
    assert.ok(tools.some((t) => t.name === "run_noodle"));
    const args = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
    const q = await mcp.call("run_noodle", args);
    const p = q.structuredContent.payment;
    assert.equal(p.rail, "near");
    assert.equal(p.payUrl, `${base}/pay/${p.paymentId}`);
    const page = await fetch(p.payUrl);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const walletHtml = await page.text();
    assert.match(walletHtml, /Connect wallet &amp; pay/);
    assert.match(walletHtml, /src="\/near-wallet\.js\?v=[a-f0-9]{12}"/);
    assert.equal((await fetch(base + "/near-wallet.js")).status, 200);
    assert.match(await (await fetch(base + "/")).text(), /Give your agents/);
    assert.match(await (await fetch(base + "/llms.txt")).text(), /resume the same tool and arguments/);
    const txHash = chain.transfer("payer.testnet", "merchant.testnet", BigInt(p.amountYocto));
    const submit = (body, headers = {}) => fetch(`${base}/near/pay/${p.paymentId}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    assert.equal((await submit({ txHash, senderId: "payer.testnet" }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await submit([])).status, 400);
    const watched = await fetch(p.watchUrl);
    const frames = watched.text();
    const confirmed = await submit({ txHash, senderId: "payer.testnet" });
    assert.equal(confirmed.status, 200);
    assert.equal((await confirmed.json()).status, "paid");
    const stream = await frames;
    assert.match(stream, /"status":"pending"/);
    assert.match(stream, /"status":"paid"/);
    assert.match(stream, /"done":true/);
    const result = await mcp.call("run_noodle", { ...args, _payment_id: p.paymentId });
    assert.ok(!result.isError);
    assert.equal(result.structuredContent.receipt.refund.status, "sent");
    assert.equal(result.structuredContent.receipt.refund.to, "payer.testnet");
    const after = await (await fetch(p.statusUrl)).json();
    assert.equal(after.status, "settled");
    assert.equal(after.receipt.outcome, "succeeded");
    // The original hostname's default remains Nano in the same running process.
    const nanoQ = await mcpClient(`http://127.0.0.1:${port}`).call("idea-poster", { Idea: "another lighthouse" });
    assert.match(nanoQ.structuredContent.x402.paymentId, /^pay_/);
  } finally {
    await srv.kill(); await chain.close(); await nano.close(); await node.close();
  }
});

test("a busy secondary port leaves the primary paid MCP listener serving", { timeout: 60_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const chain = createFakeChain();
  const key = await throwawayNearKey();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  const nano = nanoGptMock();
  await chain.listen(); await nano.listen();
  const node = await nanoNode();
  const occupied = http.createServer((req, res) => res.end("another service"));
  await new Promise((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const port = await freePort();
  const srv = await startDual({ graphsDir, outDir, port, nearPort: occupied.address().port, nearRpc: chain.url, nanoRpc: node.url, nanoUrl: nano.url, secretKey: key.secretKey });
  try {
    assert.match(srv.stderr(), /NEAR endpoint .*could not listen.*EADDRINUSE/);
    assert.match(srv.stderr(), /primary MCP listener remains available/);
    const q = await mcpClient(`http://127.0.0.1:${port}`).call("idea-poster", { Idea: "a lighthouse" });
    assert.match(q.structuredContent.x402.paymentId, /^pay_/);
  } finally {
    await srv.kill(); await chain.close(); await nano.close(); await node.close();
    await new Promise((resolve) => occupied.close(resolve));
  }
});

test("both rails: a dead first NEAR RPC fails over; a broken NEAR setup leaves Nano serving with NEAR off", { timeout: 90_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs();
  const chain = createFakeChain();
  const key = await throwawayNearKey();
  chain.addAccount("merchant.testnet", parseNearToYocto("1"), key.publicKey);
  const nano = nanoGptMock();
  await chain.listen();
  await nano.listen();
  const node = await nanoNode();
  const dead = `http://127.0.0.1:${await freePort()}`; // nothing listens here
  try {
    // 1. first endpoint refuses connections, second is fine → NEAR is on
    let port = await freePort();
    let srv = await startDual({ graphsDir, outDir, port, nearRpc: `${dead},${chain.url}`, nanoRpc: node.url, nanoUrl: nano.url, secretKey: key.secretKey });
    try {
      assert.match(srv.stderr(), /failed \(RPC_HTTP\); trying the next endpoint/);
      assert.match(srv.stderr(), /paid in Nano \(XNO to nano_\w+\) or in NEAR on testnet to merchant\.testnet/);
      assert.equal((await fetch(`http://127.0.0.1:${port}/rates`)).status, 200);
    } finally { await srv.kill(); }

    // 2. the key is not the merchant's → NEAR off, Nano still serves every saved tool
    const other = await throwawayNearKey();
    port = await freePort();
    const disabledNearPort = await freePort();
    srv = await startDual({ graphsDir, outDir, port, nearPort: disabledNearPort, nearRpc: chain.url, nanoRpc: node.url, nanoUrl: nano.url, secretKey: other.secretKey });
    try {
      assert.match(srv.stderr(), /NEAR PAYMENTS ARE OFF — the refund key ed25519:\w+ is not an access key of merchant\.testnet/);
      assert.match(srv.stderr(), /the Nano rail is serving normally/);
      assert.ok(!srv.stderr().includes(other.secretKey), "the secret key is never printed");
      assert.doesNotMatch(srv.stderr(), /or in NEAR on/);
      const mcp = mcpClient(`http://127.0.0.1:${port}`);
      await mcp.initialize();
      const names = (await mcp.list()).map((t) => t.name);
      assert.ok(names.includes("idea_poster") || names.length >= 1, `tools listed: ${names}`);
      assert.ok(!names.includes("price_noodle"), "NEAR-only tools are not offered while NEAR is off");
      assert.equal((await fetch(`http://127.0.0.1:${port}/rates`)).status, 404);
      const disabledNear = mcpClient(`http://127.0.0.1:${disabledNearPort}`);
      assert.deepEqual(await disabledNear.list(), [], "unavailable NEAR endpoint must expose no runnable workflows");
      assert.equal((await disabledNear.call("run_noodle", { graph: WORKED_GRAPH })).isError, true, "NEAR failure must not make workflow execution free");
      const disabledBase = `http://127.0.0.1:${disabledNearPort}`;
      for (const path of ["/setup", "/setup/status", "/near-setup.js"]) {
        assert.equal((await fetch(disabledBase + path)).status, 404, "merchant setup is not exposed when NEAR is inactive");
      }
      const health = await fetch(disabledBase + "/near/health");
      assert.equal(health.status, 503);
      assert.equal((await health.json()).active, false);
    } finally { await srv.kill(); }
  } finally {
    await chain.close();
    await nano.close();
    await node.close();
  }
});

test("USDC over real HTTP: custom and saved workflows detect token payments, execute and return USDC change", { timeout: 60_000 }, async () => {
  const { graphsDir, outDir } = await fixtureDirs(), chain = createFakeChain(), key = await throwawayNearKey();
  chain.addAccount("merchant.testnet", parseNearToYocto("2"), key.publicKey);
  chain.addAccount("payer.testnet", parseNearToYocto("2"));
  chain.addFt(USDC_CONTRACTS.testnet, { "merchant.testnet": 0n, "payer.testnet": 1_000_000n });
  const nano = nanoGptMock(), node = await nanoNode(); await chain.listen(); await nano.listen();
  const port = await freePort(), nearPort = await freePort();
  const srv = await startDual({ graphsDir, outDir, port, nearPort, nearRpc: chain.url, nanoRpc: node.url, nanoUrl: nano.url,
    secretKey: key.secretKey, usdc: true, aliases: "https://mcp-near.nanoodle.com" });
  const base = `http://127.0.0.1:${nearPort}`, mcp = mcpClient(base);
  try {
    const health = await (await fetch(base + "/near/health")).json(); assert.equal(health.usdc.enabled, true);
    const llms = await (await fetch(base + "/llms.txt")).text();
    const init = await (await fetch(base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize", params: {} }) })).json();
    const instructions = init.result.instructions;
    assert.match(instructions, /Agent quickstart: NEAR and USDC on NEAR/);
    for (const field of ["amountYocto", "amountAtomic", "tokenContract", "ft_transfer", "_payment_id", "progressToken"]) assert.ok(instructions.includes(field));
    assert.match(instructions, /do not wait for a follow-up/);
    assert.match(llms, /Circle-issued USDC on NEAR/);
    assert.doesNotMatch(llms, /ft_transfer|amountAtomic/);
    const primaryBase = `http://127.0.0.1:${port}`;
    const primaryLanding = await (await fetch(primaryBase + "/")).text();
    assert.match(primaryLanding, /paid in Nano over x402/);
    assert.doesNotMatch(primaryLanding, /\bNEAR\b|\bUSDC\b/, "the Nano page emphasizes its default payment");
    const primaryGuide = await (await fetch(primaryBase + "/llms.txt")).text();
    assert.match(primaryGuide, /Nano \(XNO\) is the default.*Circle-issued USDC/);
    const catalogNames = text => [...text.matchAll(/^- \`([^\`]+)\`: (?:mounted graph|server tool|custom graph);/gm)].map(m => m[1]);
    assert.deepEqual(catalogNames(primaryGuide), (await mcpClient(primaryBase).list()).map(t => t.name));
    assert.deepEqual(catalogNames(llms), (await mcp.list()).map(t => t.name));
    const landing = await (await fetch(base + "/")).text();
    assert.match(landing, /option value="usdc">USDC on NEAR/);
    const script = landing.match(/src="(\/near-site\.js\?v=[a-f0-9]{12})"/)?.[1];
    assert.ok(script, "each build gets a fresh script URL so a normal reload loads the matching UI");
    const versioned = await fetch(base + script), unversioned = await fetch(base + "/near-site.js");
    assert.equal(versioned.status, 200); assert.equal(unversioned.status, 200);
    assert.equal(versioned.headers.get("cache-control"), "public, max-age=86400");
    assert.equal(unversioned.headers.get("cache-control"), "no-cache");
    assert.equal(await versioned.text(), await unversioned.text());
    const primary = mcpClient(`http://127.0.0.1:${port}`);
    const saved = (await primary.list()).find(t => t.name === "idea-poster");
    assert.deepEqual(saved.inputSchema.properties._pay_with.enum, ["nano", "near", "usdc"]);
    const q = await primary.call("run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "test" }, _pay_with: "usdc" });
    assert.equal(q.structuredContent.payment.asset, "USDC", "primary router preserves USDC selection");
    for (const name of ["run_noodle", "idea-poster"]) {
      const args = name === "run_noodle" ? { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse" } } : { Idea: "a lighthouse" };
      const p = (await mcp.call(name, { ...args, _pay_with: "usdc" })).structuredContent.payment;
      const page = await (await fetch(p.payUrl)).text(); assert.match(page, /Pay in USDC/); assert.ok(page.includes(p.tokenContract));
      const frames = (await fetch(p.watchUrl)).text();
      chain.ftTransfer(USDC_CONTRACTS.testnet, "payer.testnet", "merchant.testnet", BigInt(p.amountAtomic), { blockTimeMs: Date.now() + 1 });
      assert.match(await frames, /"status":"paid"/);
      const result = await mcp.call(name, { ...args, _payment_id: p.paymentId });
      assert.equal(result.structuredContent.receipt.outcome, "succeeded");
      assert.equal(result.structuredContent.receipt.refund.asset, "USDC");
      assert.equal(result.structuredContent.receipt.refund.status, "sent");
    }
    const message = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    for (const [origin, status] of [["https://mcp-near.nanoodle.com", 200], ["https://attacker.example", 403]]) {
      assert.equal((await fetch(base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(message) })).status, status);
    }
  } finally { await srv.kill(); await chain.close(); await nano.close(); await node.close(); }
});
