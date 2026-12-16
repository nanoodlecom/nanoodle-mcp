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
 *   - a run_noodle quote asks for the most its bound graph can cost + 20%
 *     (exact-1, through the sale core since stage S7), the figure
 *     price_noodle reports, plus a tag;
 *   - a graph whose most is over the cap, or that fails the paid-server
 *     safety check, is refused with nothing quoted, and nothing reaches the
 *     internal service;
 *   - the paid run executes the bound graph (its maxTokens cap is sent),
 *     the one its quote priced; a price that rose after the quote refunds
 *     everything before any model work (exact-1 has no headroom);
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
import { parseUsdNano } from "../src/usd.mjs";
import { MICRO_RAW } from "../src/nanusd/units.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock, nanusdAddressForSecret, resolveWalletKey } from "../src/nanusd/wallet.mjs";
import { WORKED_GRAPH, WORKED_CATALOGS, nanoGptMock } from "./fixtures/near-fake-chain.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";

const PRICEY = "pricey/image-xl";
// $1.75 an image: with the 20% fee the most this graph can cost passes the $2 cap. (Before stage S7 the
// door held a deposit-1 deposit with headroom, and $1.50 was enough to pass it; exact-1 holds E + 20%.)
const CATALOGS = { ...WORKED_CATALOGS, image: [...WORKED_CATALOGS.image,
  { id: PRICEY, pricing: { per_image: { "1024x1024": 1.75 }, currency: "USD" }, supported_parameters: { max_output_images: 4 } }] };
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
  door = await createNanusdDoor({ registry, transport: mock.transport, baseUrl: nano.url, stateDir: await recordedDoorState(mock), config: {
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

test("a run_noodle quote is priced from its bound graph on exact-1 terms: the most price_noodle states, plus a tag", async () => {
  // Stage S7: the sale core prices the bound graph (the llm step at the catalog's default output
  // limit binding writes in), and the quote asks for its cap E + 20% in raw at the peg, on the
  // micro-NANUSD grid, plus this quote's own tag. Before, the door asked for the deposit-1 deposit.
  const priced = await door.wrapped.callTool({ name: "price_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
  assert.equal(priced.structuredContent.terms, "exact-1");
  const quote = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
  const { terms, price, payment } = quote.structuredContent;
  assert.equal(terms, "exact-1");
  const llm = price.estimatedCost.items.find((i) => i.nodeId === "n2");
  assert.match(llm.basis, /2000 output tokens/, "priced at the bound maxTokens");
  assert.equal(price.maxUsd, priced.structuredContent.price.maxUsd);
  assert.equal(price.estimatedCost.usd, priced.structuredContent.price.estimatedCost.usd);
  const capRaw = parseUsdNano(price.maxUsd) * 10n ** 21n; // one nano-dollar is 10^21 raw at the peg
  assert.equal(payment.maxChargeRaw, capRaw.toString());
  const base = ((capRaw + MICRO_RAW - 1n) / MICRO_RAW) * MICRO_RAW;
  const tag = BigInt(payment.tagRaw);
  assert.ok(tag >= MICRO_RAW && tag % MICRO_RAW === 0n, "a whole number of micro-NANUSD, at least one");
  assert.equal(BigInt(payment.amountRaw), base + tag);
  assert.equal(door.gate.quote(payment.paymentId).depositAtomic, payment.amountRaw);
});

test("a graph whose deposit is over the cap is refused and never quoted", async () => {
  const priced = await computePrice({ graph: PRICEY_GRAPH, inputs: INPUTS }, { baseUrl: nano.url, requireFreshCatalogs: true });
  assert.ok(priced.pricing.depositUsd > 2);
  await assert.rejects(door.wrapped.callTool({ name: "run_noodle", arguments: { graph: PRICEY_GRAPH, inputs: INPUTS } }),
    (e) => { assert.ok(e.refusals.some((r) => r.code === "PRICE_TOO_HIGH"), e.message); return true; });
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
  const node = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const d = await createNanusdDoor({ registry: unsafe, transport: node.transport, stateDir: await recordedDoorState(node),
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

test("a paid run whose price rose since the quote, or whose catalog cannot be read, is refunded in full before any model work; a limit the catalog changed keeps its quoted value", async () => {
  // Fix verifier, pass 2 made the deposit-1 door honour a quote whose catalog price had risen, the
  // deposit capping the charge. Stage S7 sells run_noodle on exact-1 terms through the sale core,
  // whose cap has no headroom to absorb a rise: the same graph priced higher at pay time is refused
  // before any work and everything sent comes back (PRICE_ROSE, as on the NEAR and Nano rails).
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
    const d = await createNanusdDoor({ registry: reg, transport: node.transport, baseUrl: moving.url, stateDir: await recordedDoorState(node), config: {
      serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
      seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
    const quote = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
    const { paymentId } = quote.structuredContent.payment;
    // The image price rises after the quote and before the payment.
    catalogs.image[0].pricing.per_image["1024x1024"] = 3.0;
    skew += 6 * 60_000; // past the paid-catalog freshness window, inside the quote's
    const q = d.gate.quote(paymentId);
    node.injectSend({ hash: "C".repeat(64), from: payer, to: q.merchant, amountRaw: q.depositAtomic });
    const runs0 = moving.runs(), chats0 = moving.chatBodies().length;
    const rose = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: paymentId } });
    assert.equal(rose.isError, true);
    assert.match(rose.content[0].text, /^Prices rose since your quote, so nothing ran and everything you sent is being returned/);
    assert.match(rose.content[0].text, /refunded in full/);
    assert.equal(rose.structuredContent.receipt.legs.refund.amountAtomic, q.depositAtomic, "everything sent");
    assert.equal(node.outbound.at(-1).amountRaw, q.depositAtomic, "and it moved on the chain");
    assert.equal(moving.runs(), runs0, "nothing ran");
    assert.equal(moving.chatBodies().length, chats0);

    // When the catalog changes a limit the graph was bound to (here the model's output cap), the
    // sale core binds the quote's own values in again (catalogDefaults): the quoted bound graph runs
    // at its quoted terms. (The deposit-1 door re-bound without them and refunded the payer.)
    catalogs.image[0].pricing.per_image["1024x1024"] = 0.009;
    skew += 6 * 60_000;
    const again = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
    const second = again.structuredContent.payment.paymentId;
    catalogs.chat[0].max_output_tokens = 500;
    skew += 6 * 60_000;
    const q2 = d.gate.quote(second);
    node.injectSend({ hash: "D".repeat(64), from: payer, to: q2.merchant, amountRaw: q2.depositAtomic });
    const bound = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: second } });
    assert.ok(!bound.isError, JSON.stringify(bound.content));
    assert.equal(moving.chatBodies().at(-1).max_tokens, 2000, "the quoted bound graph ran");
    assert.equal(bound.structuredContent.receipt.kind, "success");
    const runs = moving.runs();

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
    assert.doesNotMatch(down.content[0].text, /not the workflow this quote priced/);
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
    const d = await createNanusdDoor({ registry: reg, transport: node.transport, baseUrl: moving.url, stateDir: await recordedDoorState(node), config: {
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
    assert.match(gone.content[0].text, /^The run did not start, so no model work was done\. Everything you sent is being returned/);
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
