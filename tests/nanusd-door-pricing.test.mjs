/**
 * The NanoUSD door sells run_noodle the way the NEAR rail does (audit rails-2).
 * Before this, every run_noodle quote was the flat opening deposit ($0.50,
 * whatever the graph cost: the estimator read a `pricing` field the real
 * prepareRunNoodle never returns), and the door quoted and ran endpoint and
 * upload graphs: a paid caller could make the server POST to an internal
 * service and get the reply back, with the deposit refunded as change.
 *
 * What must hold, against a REAL loadTools registry (not a fake that returns
 * whatever the estimator wants to read), offline:
 *   - a run_noodle quote asks for the graph's own deposit, the figure
 *     price_noodle reports and the NEAR gate would hold;
 *   - a graph whose deposit is over the cap, or that fails the paid-server
 *     safety check, is refused with nothing quoted, and nothing reaches the
 *     internal service;
 *   - the paid run executes the bound graph (its maxTokens cap is sent),
 *     the one its quote priced: a catalog price that moved after the quote
 *     does not turn the honest payer away;
 *   - a payment id runs only the call it was quoted for;
 *   - the door's price_noodle speaks for this door, not the free server.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools, computePrice } from "../src/tools.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock, nanusdAddressForSecret, resolveWalletKey } from "../src/nanusd/wallet.mjs";
import { WORKED_GRAPH, WORKED_CATALOGS, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const PRICEY = "pricey/image-xl";
const CATALOGS = { ...WORKED_CATALOGS, image: [...WORKED_CATALOGS.image,
  { id: PRICEY, pricing: { per_image: { "1024x1024": 1.5 }, currency: "USD" }, supported_parameters: { max_output_images: 4 } }] };
const INPUTS = { Idea: "a lighthouse at dawn" };
const PRICEY_GRAPH = structuredClone(WORKED_GRAPH);
PRICEY_GRAPH.nodes[2].fields.model = PRICEY;
const payer = nanusdAddressForSecret(resolveWalletKey({ seed: "22".repeat(32) }));

let nano, probe, probeUrl, registry, door, mock;
const hits = [];
const ssrfGraph = () => ({ v: 1, nodes: [
  { id: "t1", type: "text", name: "Q", fields: { text: "hello" } },
  { id: "e1", type: "endpoint", name: "Hook", fields: { url: probeUrl + "/v1/chat/completions", mode: "chat", model: "x" } }],
  links: [{ id: "l1", from: { node: "t1", port: "text" }, to: { node: "e1", port: "text" } }] });

before(async () => {
  nano = nanoGptMock({ catalogs: CATALOGS });
  await nano.listen();
  probe = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "INTERNAL-ONLY-REPLY-nanusd" } }] }));
  });
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  probeUrl = `http://127.0.0.1:${probe.address().port}`;
  const work = await mkdtemp(join(tmpdir(), "nanusd-door-pricing-"));
  await writeFile(join(work, "idea-poster.json"), JSON.stringify(WORKED_GRAPH));
  // Exactly what the bin builds: one HTTP registry shared by every listener.
  registry = await loadTools({ dirs: [work], apiKey: "test-key", baseUrl: nano.url, outDir: join(work, "out"),
    publicBase: "http://127.0.0.1:1", remote: true, log: () => {} });
  mock = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  door = await createNanusdDoor({ registry, transport: mock.transport, baseUrl: nano.url, config: {
    serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
    seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
  assert.equal(door.active, true);
});
after(async () => {
  probe.closeAllConnections?.();
  await new Promise((r) => probe.close(r));
  await nano.close();
});

let sends = 0;
function pay(paymentId) {
  const q = door.gate.quote(paymentId);
  mock.injectSend({ hash: (++sends).toString(16).toUpperCase().padStart(64, "A"), from: payer, to: q.merchant, amountRaw: q.depositAtomic });
}
const cents = (usd) => Math.floor(Number(usd) * 100) / 100;

test("a run_noodle quote asks for the graph's own deposit, the one price_noodle reports", async () => {
  const priced = await computePrice({ graph: WORKED_GRAPH, inputs: INPUTS }, { baseUrl: nano.url, requireFreshCatalogs: true });
  assert.equal(priced.pricing.depositUsd, 0.03);
  const quote = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
  const payment = quote.structuredContent.payment;
  assert.equal(cents(payment.amountUsd), 0.03, `quoted ${payment.amountUsd}`);
});

test("a graph whose deposit is over the cap is refused and never quoted", async () => {
  const priced = await computePrice({ graph: PRICEY_GRAPH, inputs: INPUTS }, { baseUrl: nano.url, requireFreshCatalogs: true });
  assert.ok(priced.pricing.depositUsd > 2);
  await assert.rejects(door.wrapped.callTool({ name: "run_noodle", arguments: { graph: PRICEY_GRAPH, inputs: INPUTS } }),
    (e) => { assert.ok(e.refusals.some((r) => r.code === "DEPOSIT_TOO_HIGH"), e.message); return true; });
});

test("an endpoint graph is refused before any quote, and the internal service is never reached", async () => {
  const before = hits.length;
  await assert.rejects(door.wrapped.callTool({ name: "run_noodle", arguments: { graph: ssrfGraph() } }), /endpoint/);
  assert.deepEqual(hits.slice(before), []);
});

test("the door checks graphs itself, even when the shared registry runs a free --allow-unsafe-graphs listener", async () => {
  const work = await mkdtemp(join(tmpdir(), "nanusd-door-unsafe-"));
  const unsafe = await loadTools({ dirs: [work], apiKey: "test-key", baseUrl: nano.url, outDir: join(work, "out"),
    publicBase: "http://127.0.0.1:1", remote: true, allowUnsafeGraphs: true, log: () => {} });
  const d = await createNanusdDoor({ registry: unsafe, transport: createMockNanusdNode({ hashBlock: hashNanusdBlock }).transport,
    baseUrl: nano.url, config: { serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
      seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
  const before = hits.length;
  await assert.rejects(d.wrapped.callTool({ name: "run_noodle", arguments: { graph: ssrfGraph() } }), /endpoint/);
  assert.deepEqual(hits.slice(before), []);
});

test("the paid run executes the bound graph and settles at actual cost + 20%", async () => {
  const quote = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
  const { paymentId } = quote.structuredContent.payment;
  pay(paymentId);
  const chatsBefore = nano.chatBodies().length;
  const done = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: paymentId } });
  assert.ok(!done.isError, JSON.stringify(done.content));
  const chat = nano.chatBodies().slice(chatsBefore);
  assert.equal(chat.length, 1);
  assert.ok(Number.isFinite(chat[0].max_tokens), "the bound graph caps the LLM step");
  const receipt = done.structuredContent.receipt;
  assert.equal(receipt.chargedUsd, "0.011292"); // $0.00941 model cost + 20%
  assert.ok(receipt.legs.refund, "the rest of the deposit comes back as change");
});

test("a payment id runs only the call it was quoted for", async () => {
  const quote = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
  const { paymentId } = quote.structuredContent.payment;
  pay(paymentId);
  const runsBefore = nano.runs();
  for (const args of [
    { graph: PRICEY_GRAPH, inputs: INPUTS },
    { graph: WORKED_GRAPH, inputs: { Idea: "something else" } },
  ]) {
    await assert.rejects(door.wrapped.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: paymentId } }),
      /quoted for a different call/);
  }
  await assert.rejects(door.wrapped.callTool({ name: "idea-poster", arguments: { Idea: "x", _payment_id: paymentId } }),
    /quoted for a different call/);
  assert.equal(nano.runs(), runsBefore, "nothing ran");
  // The quoted call still goes through afterwards: the payment was not lost.
  const done = await door.wrapped.callTool({ name: "run_noodle", arguments: { inputs: INPUTS, graph: WORKED_GRAPH, _payment_id: paymentId } });
  assert.ok(!done.isError, JSON.stringify(done.content));
});

test("the door's price_noodle speaks for this door: NanoUSD, the cap enforced, never 'charged nothing'", async () => {
  const ok = await door.wrapped.callTool({ name: "price_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
  assert.match(ok.structuredContent.note, /NanoUSD/);
  assert.doesNotMatch(ok.structuredContent.note, /charged nothing|free to call/);
  assert.equal(ok.structuredContent.pricing.safety.ok, true);
  const pricey = await door.wrapped.callTool({ name: "price_noodle", arguments: { graph: PRICEY_GRAPH, inputs: INPUTS } });
  assert.equal(pricey.structuredContent.pricing.safety.ok, false);
  const before = hits.length;
  const link = await door.wrapped.callTool({ name: "price_noodle", arguments: { url: `${probeUrl}/s#x#g=AAAA` } });
  assert.equal(link.structuredContent.safety.ok, false);
  assert.deepEqual(hits.slice(before), []);
});

test("a paid run is honoured at its quoted terms when only the catalog price moved: the quoted bound graph runs", async () => {
  // Fix verifier, pass 2: the door priced the graph again at pay time, and when
  // the catalog price had risen past the deposit cap since the quote, it refused
  // the honest payer's unchanged graph and refunded the deposit. The quote now
  // keeps the run it priced; only a different call (callKey) is refused.
  const catalogs = structuredClone(WORKED_CATALOGS);
  const moving = nanoGptMock({ catalogs });
  await moving.listen();
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  try {
    const work = await mkdtemp(join(tmpdir(), "nanusd-door-pricemove-"));
    const reg = await loadTools({ dirs: [work], apiKey: "test-key", baseUrl: moving.url, outDir: join(work, "out"),
      publicBase: "http://127.0.0.1:1", remote: true, log: () => {} });
    const node = createMockNanusdNode({ hashBlock: hashNanusdBlock });
    const d = await createNanusdDoor({ registry: reg, transport: node.transport, baseUrl: moving.url, config: {
      serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
      seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
    const quote = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
    const { paymentId } = quote.structuredContent.payment;
    // The image price rises far past what the $2 cap allows, after the quote and before the payment.
    catalogs.image[0].pricing.per_image["1024x1024"] = 3.0;
    skew += 6 * 60_000; // past the paid-catalog freshness window, inside the quote's
    const fresh = await computePrice({ graph: WORKED_GRAPH, inputs: INPUTS }, { baseUrl: moving.url, requireFreshCatalogs: true });
    assert.ok(fresh.pricing.depositUsd > 2, `a new quote would be refused now (deposit $${fresh.pricing.depositUsd})`);
    const q = d.gate.quote(paymentId);
    node.injectSend({ hash: "C".repeat(64), from: payer, to: q.merchant, amountRaw: q.depositAtomic });
    const done = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: paymentId } });
    assert.ok(!done.isError, JSON.stringify(done.content));
    assert.equal(done.structuredContent.receipt.chargedUsd, "0.011292", "settled at actual cost + 20%, within the quoted deposit");
    assert.equal(moving.chatBodies().at(-1).max_tokens, 2000, "the quoted bound graph ran");

    // When the catalog changes what the graph is bound to (here the model's output
    // cap), the run is no longer the one quoted: it is refused and refunded in full.
    catalogs.image[0].pricing.per_image["1024x1024"] = 0.009;
    skew += 6 * 60_000;
    const again = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
    const second = again.structuredContent.payment.paymentId;
    catalogs.chat[0].max_output_tokens = 500;
    skew += 6 * 60_000;
    const q2 = d.gate.quote(second);
    node.injectSend({ hash: "D".repeat(64), from: payer, to: q2.merchant, amountRaw: q2.depositAtomic });
    const runs = moving.runs();
    const changed = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: second } });
    assert.equal(changed.isError, true);
    assert.match(changed.content[0].text, /no longer the one its quote priced.*refunded in full/s);
    assert.equal(moving.runs(), runs, "nothing ran");

    // A catalog that cannot be read at pay time cannot tell whether the run is the
    // one quoted: it is refused for that reason (not as a changed graph) and refunded.
    catalogs.chat[0].max_output_tokens = 2000;
    skew += 6 * 60_000;
    const third = (await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } })).structuredContent.payment.paymentId;
    const q3 = d.gate.quote(third);
    node.injectSend({ hash: "E".repeat(64), from: payer, to: q3.merchant, amountRaw: q3.depositAtomic });
    skew += 6 * 60_000;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => /image-models$/.test(String(input)) ? new Response("down", { status: 503 }) : realFetch(input, init);
    let down;
    try { down = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: third } }); }
    finally { globalThis.fetch = realFetch; }
    assert.equal(down.isError, true);
    assert.match(down.content[0].text, /cannot be priced right now.*refunded in full/s);
    assert.doesNotMatch(down.content[0].text, /no longer the one its quote priced/);
    assert.equal(moving.runs(), runs, "nothing ran");
  } finally {
    Date.now = realNow;
    await moving.close();
  }
});

test("a paid run whose quoted model has left the catalog is refunded in full before any model work, and says why", async () => {
  // Every request of a paid run is held to what the pay-time pricing allows, and a model the
  // catalog no longer lists has no limit there. Before, the quote's llm step ran (the operator
  // paid for it) and the image step was then refused with "this run was not priced for a image
  // request" (final verification, rails-v5 onlyThatModelRemoved / chatModelSwapped).
  const catalogs = structuredClone(WORKED_CATALOGS);
  const moving = nanoGptMock({ catalogs });
  await moving.listen();
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  try {
    const work = await mkdtemp(join(tmpdir(), "nanusd-door-modelgone-"));
    const reg = await loadTools({ dirs: [work], apiKey: "test-key", baseUrl: moving.url, outDir: join(work, "out"),
      publicBase: "http://127.0.0.1:1", remote: true, log: () => {} });
    const node = createMockNanusdNode({ hashBlock: hashNanusdBlock });
    const d = await createNanusdDoor({ registry: reg, transport: node.transport, baseUrl: moving.url, config: {
      serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
      seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
    const quote = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
    const { paymentId } = quote.structuredContent.payment;
    const imageModel = catalogs.image[0].id;
    catalogs.image = catalogs.image.map((m) => ({ ...m, id: "other/" + m.id })); // the quoted image model leaves the catalog
    skew += 6 * 60_000; // past the paid-catalog freshness window, inside the quote's
    const q = d.gate.quote(paymentId);
    node.injectSend({ hash: "F".repeat(64), from: payer, to: q.merchant, amountRaw: q.depositAtomic });
    const runs = moving.runs(), chats = moving.chatBodies().length;
    const gone = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: paymentId } });
    assert.equal(gone.isError, true);
    assert.match(gone.content[0].text, /catalog changed since the quote and this server can no longer price the run it quoted, so it was not run/);
    assert.match(gone.content[0].text, new RegExp(`uses model "${imageModel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}", which this server cannot price: model is missing from the NanoGPT image catalog`));
    assert.match(gone.content[0].text, /refunded in full/);
    assert.equal(gone.structuredContent.receipt.legs.refund.amountAtomic, q.depositAtomic, "the whole deposit");
    assert.equal(moving.chatBodies().length, chats, "the llm step never ran");
    assert.equal(moving.runs(), runs, "nothing ran");
  } finally {
    Date.now = realNow;
    await moving.close();
  }
});
