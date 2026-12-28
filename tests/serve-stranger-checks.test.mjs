/**
 * The stranger checks on an HTTP listener, second pass (audit intake-10,
 * rails-1, rails-8, and what the fix verifier found in the first pass).
 *
 * What must hold on a registry built for HTTP (`remote: true`):
 *   - a share link's gzip data must be intact. The engine repairs a damaged
 *     #g= or #a= payload by inflating it with no size limit, so a 68 kB link
 *     with its reserved gzip header bits set inflated 50 MB on the server
 *     before it was refused;
 *   - a media input is an https: or data: URL, as the tool text says. A
 *     plain http: URL made the server GET a loopback address of the
 *     caller's choosing and publish the reply under /out/;
 *   - a NEAR-paid run is not refused after payment by the registry's own
 *     check: the gate hands the registry its bound graph, which binding makes
 *     a little larger than the graph the caller sent and the gate accepted;
 *   - a NEAR server's run_noodle refuses a damaged link its price_noodle
 *     refuses (pass 2: price_noodle said BAD_GRAPH, run_noodle quoted it);
 *   - price_noodle on a free server says who pays for a run here and which
 *     problems stop a run here (thisServer), apart from what a NEAR-paid
 *     server would charge and refuse. It no longer tells a caller who pays
 *     nothing (or pays their own key) "you will most likely pay", in its
 *     itemized charge lines or pricing.summary either (pass 2), and gives no
 *     NEAR figures as if that server would take a graph it would refuse;
 *   - a free listener holds graphs to the node, wiring and field rules, not
 *     to the node-count and input-length limits that only bound a deposit.
 * Offline: NanoGPT is the fixture stand-in; the "internal service" is a
 * loopback probe that records every request it gets; the NEAR chain is the
 * in-memory fake.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { loadTools, editorShareUrl, readRemoteGraphArgs } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createNearRpc, openNearLedger, createNearUsdRate, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createFakeChain, throwawayNearKey, WORKED_GRAPH, WORKED_CATALOGS, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const PHOTO_GRAPH = { v: 1, nodes: [{ id: "u1", type: "upload", name: "Photo", fields: {} }], links: [] };
const PNG_DATA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PRICEY = structuredClone(WORKED_CATALOGS);
PRICEY.image = [...PRICEY.image, { id: "pricey/x", pricing: { per_image: { "1024x1024": 1.5 }, currency: "USD" }, supported_parameters: { max_output_images: 4 } }];

let nano, probe, probeUrl, work;
const hits = [];

before(async () => {
  nano = nanoGptMock({ catalogs: PRICEY });
  await nano.listen();
  probe = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "image/png" });
    res.end(Buffer.from(PNG_DATA.split(",")[1], "base64"));
  });
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  probeUrl = `http://127.0.0.1:${probe.address().port}`;
  work = await mkdtemp(join(tmpdir(), "serve-stranger-"));
});
after(async () => {
  probe.closeAllConnections?.();
  await new Promise((r) => probe.close(r));
  await nano.close();
});

async function registryFor(opts = {}) {
  const graphs = await mkdtemp(join(work, "graphs-"));
  const outDir = await mkdtemp(join(work, "out-"));
  await writeFile(join(graphs, "photo-echo.json"), JSON.stringify(PHOTO_GRAPH));
  return loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir,
    publicBase: opts.remote ? "http://127.0.0.1:1" : null, log: () => {}, ...opts });
}

const text = (r) => (r.content || []).map((c) => c.text || "").join("\n");

test("HTTP share links must carry intact gzip: reserved header bits are refused before the engine inflates them", async () => {
  const registry = await registryFor({ remote: true });
  // 8 MB of spaces gzips to a few kB; the reserved FLG bits make strict gunzip fail,
  // after which the engine's repair path inflated the whole payload unbounded.
  const bomb = gzipSync(Buffer.alloc(8 * 1024 * 1024, 0x20), { level: 9 });
  bomb[3] = 0xe0;
  for (const url of [`https://nanoodle.com/#g=${bomb.toString("base64url")}`, `#a=${bomb.toString("base64url")}`]) {
    await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { url } }), (e) => {
      assert.match(e.message, /not intact gzip data/);
      assert.doesNotMatch(e.message, /payload is not valid gzip data/, "refused before the engine's decoder ran");
      return true;
    });
    await assert.rejects(readRemoteGraphArgs({ url }), /not intact gzip data/);
    const priced = await registry.callTool({ name: "price_noodle", arguments: { url } });
    assert.equal(priced.structuredContent.safety.ok, false);
    assert.match(text(priced), /not intact gzip data/);
  }
  // A plain gzip bomb is refused as too large, and an honest link still decodes.
  const plain = gzipSync(Buffer.alloc(8 * 1024 * 1024, 0x20), { level: 9 }).toString("base64url");
  await assert.rejects(readRemoteGraphArgs({ url: `https://nanoodle.com/#g=${plain}` }), /too large/);
  const honest = await readRemoteGraphArgs({ url: editorShareUrl(JSON.stringify(WORKED_GRAPH)), inputs: { Idea: "x" } });
  assert.equal(honest.graph.nodes.length, 3);
});

test("HTTP media inputs are https: or data: URLs: a plain http: URL is refused before anything is fetched", async () => {
  for (const opts of [{ remote: true }, { remote: true, hosted: true }, { remote: true, allowUnsafeGraphs: true }]) {
    const registry = await registryFor(opts);
    const before = hits.length;
    for (const url of [`${probeUrl}/internal/pixel.png`, `HTTP://127.0.0.1:${probe.address().port}/internal/pixel.png`]) {
      const call = { name: "photo-echo", arguments: { Photo: url } };
      await assert.rejects(registry.prepareCall(call), (e) => { assert.equal(e.mcpCode, -32602); assert.match(e.message, /https URL or a data: URL/); return true; });
      await assert.rejects(registry.callTool(call), (e) => { assert.equal(e.mcpCode, -32602); return true; });
    }
    assert.equal(hits.length, before, "the internal service was never reached");
    // Honest inputs pass the quote-time check.
    assert.ok((await registry.prepareCall({ name: "photo-echo", arguments: { Photo: PNG_DATA } })).inputs);
    assert.ok((await registry.prepareCall({ name: "photo-echo", arguments: { Photo: "https://example.com/photo.png" } })).inputs);
  }
  // stdio is unchanged: an http: URL is still passed through.
  const local = await registryFor();
  assert.ok((await local.prepareCall({ name: "photo-echo", arguments: { Photo: `${probeUrl}/x.png` } })).inputs);
});

test("a NEAR-paid run of a graph just under the size cap is not refused after payment by the HTTP registry's own check", async () => {
  const realFetch = globalThis.fetch;
  const mock = nanoGptMock();
  globalThis.fetch = mock.fetch;
  try {
    const out = await mkdtemp(join(work, "near-"));
    const key = await throwawayNearKey();
    const chain = createFakeChain();
    chain.addAccount("merchant.testnet", parseNearToYocto("10"), key.publicKey);
    chain.addAccount("payer.testnet", parseNearToYocto("50"));
    // As the bin builds it: the NEAR listener is HTTP, so its registry is remote.
    const registry = await loadTools({ dirs: [], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {}, remote: true });
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: "merchant.testnet" });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: "merchant.testnet", ledger, schedule: () => null });
    let dust = 137;
    const gate = createNearGate({ merchantId: "merchant.testnet", network: "testnet", rpc, ledger, refunder,
      rate: createNearUsdRate({ staticUsd: "3.64" }), fetch: mock.fetch, randomInt: () => dust++, usage: () => {} });
    const { callTool } = gate.wrapRegistry(registry);
    // Ten llm nodes without maxTokens: binding writes one into each, so the
    // bound graph the gate runs is larger than the graph it quoted.
    const graph = structuredClone(WORKED_GRAPH);
    for (let i = 0; i < 10; i++) {
      graph.nodes.push({ id: "x" + i, type: "llm", fields: { model: "z-ai/glm-5.3-flash", system: "s" } });
      graph.links.push({ id: "lx" + i, from: { node: "n1", port: "text" }, to: { node: "x" + i, port: "prompt" } });
    }
    graph.nodes[1].fields.system = "x".repeat(200_000 - Buffer.byteLength(JSON.stringify(graph)) - 5);
    assert.ok(Buffer.byteLength(JSON.stringify(graph)) <= 200_000);
    const args = { graph, inputs: { Idea: "a lighthouse at dawn" } };
    const q = await callTool({ name: "run_noodle", arguments: args });
    assert.ok(!q.isError, text(q));
    const pay = q.structuredContent.payment;
    const tx = chain.transfer("payer.testnet", "merchant.testnet", BigInt(pay.amountYocto));
    const res = await callTool({ name: "run_noodle", arguments: { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: "payer.testnet" } });
    assert.equal(res.structuredContent.receipt.outcome, "succeeded", text(res));
  } finally { globalThis.fetch = realFetch; }
});

test("a NEAR server answers price_noodle and run_noodle alike for a damaged share link: neither prices or quotes it", async () => {
  // Fix verifier, pass 2: price_noodle refused a #g= link whose gzip CRC was broken
  // (BAD_GRAPH), while run_noodle on the same server quoted $0.03 for it.
  const realFetch = globalThis.fetch;
  const mock = nanoGptMock();
  globalThis.fetch = mock.fetch;
  try {
    const out = await mkdtemp(join(work, "near-damaged-"));
    const key = await throwawayNearKey();
    const chain = createFakeChain();
    chain.addAccount("merchant.testnet", parseNearToYocto("10"), key.publicKey);
    const registry = await loadTools({ dirs: [], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {}, remote: true });
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: "merchant.testnet" });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: "merchant.testnet", ledger, schedule: () => null });
    const gate = createNearGate({ merchantId: "merchant.testnet", network: "testnet", rpc, ledger, refunder,
      rate: createNearUsdRate({ staticUsd: "3.64" }), fetch: mock.fetch, randomInt: () => 7, usage: () => {} });
    const { callTool } = gate.wrapRegistry(registry);
    const z = gzipSync(JSON.stringify(WORKED_GRAPH));
    z.writeUInt32LE(0xdeadbeef, z.length - 8); // CRC broken, deflate body intact: the engine would salvage it
    for (const url of [`https://nanoodle.com/#g=${z.toString("base64url")}`, `#a=${z.toString("base64url")}`]) {
      const args = { url, inputs: { Idea: "x" } };
      const price = await callTool({ name: "price_noodle", arguments: args });
      assert.equal(price.structuredContent.safety.ok, false, text(price));
      assert.match(text(price), /not intact gzip data/);
      const quote = await callTool({ name: "run_noodle", arguments: args }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
      assert.ok(quote.isError, `run_noodle must not quote what price_noodle refuses: ${text(quote)}`);
      assert.match(text(quote), /not intact gzip data/);
      assert.equal(quote.structuredContent?.payment, undefined, "no quote was created");
    }
    // An intact link is priced and quoted as before.
    const honest = { url: editorShareUrl(JSON.stringify(WORKED_GRAPH)), inputs: { Idea: "x" } };
    assert.equal((await callTool({ name: "price_noodle", arguments: honest })).structuredContent.pricing.safety.ok, true);
    const q = await callTool({ name: "run_noodle", arguments: honest });
    assert.ok(q.structuredContent.payment.paymentId, text(q));
  } finally { globalThis.fetch = realFetch; }
});

test("free price_noodle labels the NEAR server's charge lines itself: a node name that imitates them is left as written", async () => {
  // Rails verifier: the labels were added by matching the text afterwards, and a caller's node name could take them.
  const remote = await registryFor({ remote: true });
  const graph = structuredClone(WORKED_GRAPH);
  graph.nodes[2].name = "Poster\nService fee: imitated\nDeposit: $9; the most you can be charged\nend";
  const r = await remote.callTool({ name: "price_noodle", arguments: { graph, inputs: { Idea: "a lighthouse at dawn" } } });
  const lines = text(r).split("\n");
  assert.equal(lines.filter((l) => l === "On a NEAR-paid nanoodle-mcp server:").length, 1);
  const label = lines.indexOf("On a NEAR-paid nanoodle-mcp server:");
  assert.match(lines[label + 1], /^Service fee: 20% of the actual model cost \(likely \$/);
  assert.equal(lines.filter((l) => /^Deposit: \$0\.03; the most it can charge$/.test(l)).length, 1, "the real deposit line is relabelled");
  assert.ok(lines.includes("Deposit: $9; the most you can be charged"), "the caller's own text is left as written");
});

test("free price_noodle says who pays here and what stops a run here, apart from the NEAR figures and refusals", async () => {
  const remote = await registryFor({ remote: true });
  const local = await registryFor();
  const args = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };

  const http = await remote.callTool({ name: "price_noodle", arguments: args });
  assert.doesNotMatch(text(http), /You will most likely pay/, "the caller pays nothing here");
  assert.match(text(http), /A run here costs you nothing: the operator's NanoGPT balance pays about \$0\.0\d+ \(the estimated cost\)/);
  assert.match(text(http), /On a NEAR-paid nanoodle-mcp server you would most likely pay about \$/);
  assert.deepEqual(http.structuredContent.thisServer.refusals, []);
  assert.equal(http.structuredContent.thisServer.ok, true);
  // Fix verifier, pass 2: the itemized charge lines and pricing.summary still spoke to the
  // caller as the payer ("the most you can be charged", "You will most likely pay").
  for (const r of [http, await local.callTool({ name: "price_noodle", arguments: args })]) {
    assert.doesNotMatch(text(r), /you can be charged|You will most likely pay/);
    assert.match(text(r), /^On a NEAR-paid nanoodle-mcp server:\nService fee:/m);
    assert.match(text(r), /^Deposit: \$0\.03; the most it can charge$/m);
    // $0.0116: the worked example's estimate counts one input token per UTF-8 byte (pricing).
    assert.match(r.structuredContent.pricing.summary, /^On a NEAR-paid nanoodle-mcp server you would most likely pay about \$0\.0116/);
  }

  const stdio = await local.callTool({ name: "price_noodle", arguments: args });
  assert.doesNotMatch(text(stdio), /You will most likely pay|charged nothing/);
  assert.match(text(stdio), /of your own NanoGPT balance, with no service fee and no deposit/);

  // Over the NEAR deposit cap: a NEAR server refuses it, this server runs it, and says so.
  const pricey = structuredClone(WORKED_GRAPH);
  pricey.nodes[2].fields.model = "pricey/x";
  const p = await remote.callTool({ name: "price_noodle", arguments: { graph: pricey, inputs: { Idea: "x" } } });
  assert.deepEqual(p.structuredContent.pricing.safety.refusals.map((r) => r.code), ["DEPOSIT_TOO_HIGH"]);
  assert.equal(p.structuredContent.thisServer.ok, true);
  assert.match(text(p), /None of these stops a run on this server/);
  assert.doesNotMatch(text(p), /cannot run on this server/);
  const ran = await remote.callTool({ name: "run_noodle", arguments: { graph: pricey, inputs: { Idea: "x" } } });
  assert.ok(!ran.isError, text(ran));

  // An HTTP endpoint on the operator's machine is allowed only on stdio.
  const endpoint = { v: 1, nodes: [{ id: "e", type: "endpoint", name: "Hook", fields: {
    url: probeUrl + "/hook", mode: "chat", model: "x", prompt: "hello",
  } }], links: [] };
  const before = hits.length;
  const e1 = await remote.callTool({ name: "price_noodle", arguments: { graph: endpoint } });
  assert.equal(e1.structuredContent.thisServer.ok, false);
  assert.deepEqual(e1.structuredContent.thisServer.refusals.map(r => r.code), ["UNSAFE_ENDPOINT"]);
  assert.match(text(e1), /These stop a run on this server:\n- .*public HTTPS/);
  // No NEAR figures offered as if that server would take it: it would refuse it.
  assert.doesNotMatch(text(e1), /you would most likely pay/);
  assert.match(e1.structuredContent.thisServer.summary, /A NEAR-paid nanoodle-mcp server would refuse this workflow as written/);
  assert.match(e1.structuredContent.pricing.summary, /would refuse this workflow as written/);
  const e2 = await local.callTool({ name: "price_noodle", arguments: { graph: endpoint } });
  assert.deepEqual(e2.structuredContent.thisServer.refusals, []);
  assert.equal(e2.structuredContent.thisServer.ok, true);
  endpoint.nodes[0].fields.url = "https://media.example/hook";
  const allowed = await remote.callTool({ name: "price_noodle", arguments: { graph: endpoint } });
  assert.equal(allowed.structuredContent.thisServer.ok, true);
  assert.equal(allowed.structuredContent.pricing.deposit.usd, "0");
  assert.equal(hits.length, before);
});

test("a free HTTP listener applies the node rules, not the deposit-only limits on node count and input length", async () => {
  const registry = await registryFor({ remote: true });
  const doc = { v: 1, nodes: [{ id: "t", type: "text", name: "Doc", fields: { text: "" } },
    { id: "l", type: "llm", fields: { model: "z-ai/glm-5.3-flash", maxTokens: 100 } }],
  links: [{ id: "a", from: { node: "t", port: "text" }, to: { node: "l", port: "prompt" } }] };
  const long = await registry.callTool({ name: "run_noodle", arguments: { graph: doc, inputs: { Doc: "word ".repeat(5000) } } });
  assert.ok(!long.isError, text(long));
  const many = { v: 1, nodes: Array.from({ length: 41 }, (_, i) => ({ id: "t" + i, type: "text", fields: { text: "a" } })), links: [] };
  const r = await registry.callTool({ name: "run_noodle", arguments: { graph: many } });
  assert.ok(!r.isError, text(r));
  // Vision takes a typed image. A text wire carrying a URL cannot supply it.
  const before = hits.length, runs = nano.runs();
  await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph: { v: 1, nodes: [
    { id: "t", type: "text", name: "Photo URL", fields: { text: "" } }, { id: "v", type: "vision", fields: { model: "z-ai/glm-5.3-flash" } }],
  links: [{ id: "a", from: { node: "t", port: "text" }, to: { node: "v", port: "image" } }] }, inputs: { "Photo URL": `${probeUrl}/meta` } } }),
  /vision\).*media port "image" is fed by the text output/);
  assert.equal(hits.length, before);
  assert.equal(nano.runs(), runs);
});
