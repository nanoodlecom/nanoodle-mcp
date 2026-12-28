// Exercise the actual hosted registries and payment gates. Catalogs, exchange
// rates and all chains stay in process. No real accounts or funds are used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workflow } from "nanoodle";
import { editorShareUrl, loadTools } from "../src/tools.mjs";
import { createChargeGate } from "../src/gate.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createNearRates, createNearRpc, createRefunder, openNearLedger, parseNearSecretKey, USDC_CONTRACTS } from "../src/near/index.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock } from "../src/nanusd/wallet.mjs";
import { TERMS } from "../src/sale/terms.mjs";
import { createFakeChain, nanoGptMock, throwawayNearKey, WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";

const publicBase = "https://media.example.test";
const text = (result) => result.content.map((block) => block.text || "").join("\n");
const link = (node, to, port) => ({ id: "from-" + node, from: { node, port: "text" }, to: { node: to, port } });
const hello = { graph: { v: 1, nodes: [{ id: "t", type: "text", fields: { text: "Hello" } }], links: [] } };
const color = { id: "color", type: "choice", name: "Color", fields: { options: "Blue\nGreen" } };
const label = {
  v: 1,
  nodes: [
    { id: "note", type: "comment", fields: { text: "An event badge" } },
    { id: "title", type: "text", name: "Title", fields: { text: "" } },
    color,
    { id: "label", type: "join", fields: { sep: " / " } },
  ],
  links: [link("title", "label", "a"), link("color", "label", "b")],
};
const graph = {
  v: 1,
  nodes: [...label.nodes, { id: "badge", type: "qr", name: "Badge", fields: { look: "plain" } }],
  links: [...label.links, link("label", "badge", "text")],
};
const inputs = { Title: "Open day", Color: "Green" };
const badge = { graph, inputs };
const timed = { graph: { v: 1, nodes: [{ id: "quick", type: "qr", fields: { look: "plain", text: "Quick", timeoutMs: 30_000 } }], links: [] } };
const withNode = (node) => ({ graph: { ...graph, nodes: [...graph.nodes, node] }, inputs });
const mixed = withNode({ id: "writer", type: "llm", fields: { prompt: "Write a caption", model: WORKED_CATALOGS.chat[0].id } });

async function host(t, asset, saleTerms = TERMS.EXACT) {
  const dir = await mkdtemp(join(tmpdir(), "free-media-"));
  let close;
  t.after(async () => {
    await close?.();
    await rm(dir, { recursive: true, force: true });
  });
  const outDir = join(dir, "out");
  const baseUrl = `https://${asset}.provider.test`;
  const provider = nanoGptMock();
  const fetch = t.mock.method(globalThis, "fetch", provider.fetch);
  const forbidden = t.mock.fn(() => assert.fail("unexpected media download or wallet payment"));
  const registry = await loadTools({
    dirs: [], baseUrl, apiKey: null, payment: forbidden, outDir, publicBase, remote: true, log: () => {},
    callerMediaOptions: { lookup: forbidden, request: forbidden },
  });
  const run = t.mock.method(Workflow.prototype, "run");
  const lookups = [];
  let wrapped, quoteCount;
  if (asset === "nano") {
    const stateFile = join(dir, "gate.json");
    const gate = createChargeGate({
      address: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
      ops: { rpc: async ({ action }) => {
        if (action === "receivable") return { blocks: {} };
        if (action === "account_history") return { history: [] };
        throw new Error("unexpected RPC " + action);
      }, pocket: forbidden, transferOnce: forbidden },
      usd: 0.05, waitMs: 20, publicBase, stateFile, customWorkflows: true, catalogBase: baseUrl, oracleBase: baseUrl,
    });
    close = () => gate.stop();
    await gate.resume();
    wrapped = gate.wrapRegistry(registry);
    quoteCount = async () => {
      try { return JSON.parse(await readFile(stateFile, "utf8")).quotes.length; }
      catch (e) { if (e.code === "ENOENT") return 0; throw e; }
    };
  } else if (asset === "nanusd") {
    const node = createMockNanusdNode({ hashBlock: hashNanusdBlock });
    const stateDir = await recordedDoorState(node, { stateDir: dir });
    const door = await createNanusdDoor({ registry, transport: node.transport, baseUrl, stateDir, sweepMs: 0,
      config: { serveSpec: "127.0.0.1:0", publicUrl: publicBase, seed: "11".repeat(32), enabled: true, openingDepositUsd: "0.50" } });
    assert.equal(door.active, true, door.reason);
    close = door.close;
    wrapped = door.wrapped;
    quoteCount = () => door.store.entries("quotes").length;
  } else {
    const merchantId = "merchant.testnet", network = "testnet", usdcToken = USDC_CONTRACTS.testnet;
    const chain = createFakeChain();
    const signer = parseNearSecretKey((await throwawayNearKey()).secretKey);
    chain.addAccount(merchantId, 10n ** 25n, signer.publicKey);
    const rpc = createNearRpc({ url: "https://rpc.invalid", fetch: chain.fetch });
    const ledger = openNearLedger({ file: join(dir, "near.json"), merchant: merchantId, network });
    const refunder = createRefunder({ rpc, signer, accountId: merchantId, ledger, usdcToken, schedule: () => null });
    const rate = createNearRates({ nearUsd: "3.64", xnoUsd: "0.5" });
    for (const name of ["current", "currentUsdc"]) lookups.push(t.mock.method(rate, name));
    const gate = createNearGate({ merchantId, network, rpc, ledger, refunder, rate, baseUrl, publicBase, saleTerms,
      usdcEnabled: true, usdcToken });
    wrapped = gate.wrapRegistry(registry);
    quoteCount = () => ledger.quotes().length;
  }
  const call = (name, args) => wrapped.callTool({ name, arguments: { ...args, ...(asset !== "nanusd" && { _pay_with: asset }) } });
  return {
    price: (args) => call("price_noodle", args), execute: (args) => call("run_noodle", args),
    runs: () => run.mock.callCount(), outDir, quoteCount,
    noSpend() {
      assert.equal(provider.runs(), 0);
      assert.equal(forbidden.mock.callCount(), 0);
    },
    offline() {
      assert.equal(fetch.mock.callCount(), 0, "no catalog, model or exchange rate request");
      for (const lookup of lookups) assert.equal(lookup.mock.callCount(), 0, "no NEAR or USDC rate lookup");
    },
  };
}

function free(result) {
  assert.ok(!result.isError, text(result));
  const sc = result.structuredContent;
  assert.equal(sc?.free, true, text(result));
  assert.equal(sc.payment, undefined);
  assert.equal(sc.x402, undefined);
  assert.equal(sc.invoice, undefined);
  assert.doesNotMatch(text(result), /payment required|_payment_id/i);
  return sc;
}

function checkFreePrice(result) {
  const { pricing, price } = free(result);
  assert.equal(pricing.safety.ok, true);
  assert.equal(pricing.deposit.usd, "0");
  assert.equal(pricing.likelyCharge.usd, "0");
  assert.equal(pricing.serviceFee.likelyUsd, "0");
  assert.deepEqual(pricing.estimatedCost.items, []);
  assert.equal(price.maxUsd, "0");
}

async function checkImage(h, result, size) {
  free(result);
  const files = await readdir(h.outDir);
  assert.equal(files.length, 1);
  const [name] = files;
  assert.match(name, /\.png$/);
  assert.ok(text(result).includes(`${publicBase}/out/${name}`), text(result));
  const bytes = await readFile(join(h.outDir, name));
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(bytes.readUInt32BE(16), size);
  assert.equal(bytes.readUInt32BE(20), size);
  assert.equal(h.runs(), 1);
  assert.equal(await h.quoteCount(), 0);
  h.offline();
  h.noSpend();
}

test("run_noodle renders a shared QR and resizes it with no prior price request", async (t) => {
  const h = await host(t, "nano");
  const thumbnail = {
    v: 1,
    x402: { author: " " }, // an optional field left empty names no creator
    nodes: [
      { id: "code", type: "qr", fields: { look: "plain", text: "Tickets" } },
      { id: "small", type: "resize", name: "Small", fields: { width: 232 } },
    ],
    links: [{ id: "thumbnail", from: { node: "code", port: "image" }, to: { node: "small", port: "image" } }],
  };
  const url = editorShareUrl(JSON.stringify(thumbnail));
  await checkImage(h, await h.execute({ url }), 232);
});

for (const asset of ["nano", "near", "usdc", "nanusd"]) {
  for (const terms of asset === "near" ? [TERMS.EXACT, TERMS.LEGACY] : [TERMS.EXACT]) {
    test(`${asset} ${terms}: price a local graph without running it, then deliver a real QR without payment`, async (t) => {
      const h = await host(t, asset, terms);
      // Legacy calls allow a step deadline. Exact terms refuse that setting below.
      const args = terms === TERMS.LEGACY ? timed : badge;
      checkFreePrice(await h.price(args));
      assert.equal(h.runs(), 0);
      assert.equal(await h.quoteCount(), 0);

      await checkImage(h, await h.execute(args), 1024);
    });

    test(`${asset} ${terms}: Text, Choice and Join return their outputs with no deposit or invoice`, async (t) => {
      const h = await host(t, asset, terms);
      const choice = { graph: { v: 1, nodes: [color], links: [] }, inputs: { Color: "Green" } };
      for (const [args, expected] of [
        [hello, "Hello"],
        [choice, "Green"],
        [{ graph: label, inputs }, "Open day / Green"],
      ]) {
        const before = h.runs();
        checkFreePrice(await h.price(args));
        assert.equal(h.runs(), before, "pricing must not run the workflow");
        assert.equal(await h.quoteCount(), 0);
        const result = await h.execute(args);
        free(result);
        assert.deepEqual(result.content[0], { type: "text", text: expected });
        assert.match(text(result), /^cost: \$0(?:\.0+)?$/m);
        assert.equal(h.runs(), before + 1);
        assert.equal(await h.quoteCount(), 0);
      }
      h.offline();
      h.noSpend();
    });
  }

  test(`${asset}: a document, Split and Compare can feed a QR without opening a sale`, async (t) => {
    const h = await host(t, asset);
    const args = { graph: {
      v: 1,
      nodes: [
        { id: "copy", type: "dupload", name: "Invitation", fields: {} },
        { id: "parts", type: "split", fields: { names: "title" } },
        { id: "check", type: "compare", fields: { op: "contains", value: "open" } },
        { id: "code", type: "qr", fields: { look: "plain" } },
      ],
      links: [
        link("copy", "parts", "text"),
        { from: { node: "parts", port: "title" }, to: { node: "check", port: "text" } },
        { from: { node: "check", port: "yes" }, to: { node: "code", port: "text" } },
      ],
    }, inputs: { Invitation: "data:text/plain;base64," + Buffer.from('{"title":"Open day"}').toString("base64") } };
    assert.equal(free(await h.price(args)).pricing.deposit.usd, "0");
    await checkImage(h, await h.execute(args), 1024);
  });

  test(`${asset}: paid mixed graphs still require their own quote and a payment id never starts a free call`, async (t) => {
    const h = await host(t, asset);
    const priced = await h.price(mixed);
    const { price, pricing } = priced.structuredContent;
    assert.notEqual(priced.structuredContent.free, true);
    assert.equal(priced.structuredContent.payment, undefined);
    assert.deepEqual(price.estimatedCost.items.map((x) => x.nodeId), ["writer"]);
    assert.equal(pricing.safety.ok, true, text(priced));
    assert.ok(Number(price.maxUsd) > 0);
    assert.equal(await h.quoteCount(), 0);
    const quote = await h.execute(mixed);
    assert.ok(!quote.isError, text(quote));
    assert.notEqual(quote.structuredContent.free, true);
    assert.equal(quote.structuredContent.price.maxUsd, price.maxUsd);
    const id = quote.structuredContent.payment.paymentId;
    assert.ok(id);
    const pending = await h.execute({ ...mixed, _payment_id: id });
    assert.notEqual(pending.structuredContent?.free, true);
    if (asset === "nano") {
      assert.equal(pending.isError, true);
      assert.ok(text(pending).includes(id));
    } else {
      assert.equal(pending.structuredContent.payment.paymentId, id);
      assert.equal(pending.structuredContent.payment.status, "pending");
    }

    for (const freeGraph of [badge, hello]) {
      const replay = h.execute({ ...freeGraph, _payment_id: id });
      if (asset === "nanusd") await assert.rejects(replay, /different call/);
      else {
        const refused = await replay;
        assert.equal(refused.isError, true);
        assert.match(text(refused), /different call/);
      }
    }
    assert.equal(h.runs(), 0);
    assert.equal(await h.quoteCount(), 1);
    h.noSpend();
  });

  test(`${asset}: free execution still excludes empty graphs, comments alone, payouts and unsupported steps`, async (t) => {
    const h = await host(t, asset);
    async function refused(args, code) {
      const price = await h.price(args);
      const sc = price.structuredContent;
      const safety = sc.pricing?.safety ?? sc.safety;
      assert.notEqual(sc.free, true);
      assert.equal(safety.ok, false);
      assert.ok(safety.refusals.some((r) => r.code === code), text(price));
      const run = h.execute(args);
      if (asset === "nanusd") await assert.rejects(run, (e) => e.refusals?.some((r) => r.code === code));
      else {
        const result = await run;
        assert.equal(result.isError, true);
        assert.ok(result.structuredContent.refusals.some((r) => r.code === code), text(result));
      }
    }
    await refused({ graph: { v: 1, nodes: [], links: [] } }, "NOTHING_TO_SELL");
    await refused({ graph: { v: 1, nodes: [{ id: "note", type: "comment", fields: { text: "A note" } }], links: [] } }, "NOTHING_TO_SELL");
    await refused(timed, "UNSAFE_FIELD");
    await refused(withNode({ id: "unknown", type: "llm", fields: { prompt: "Caption", model: "unknown/model" } }), "UNPRICED_NODE");
    const author = "nano_3i1aq1cchnmbn9x5rsbap8b15akfh7wj7pwskuzi7ahz8oq6cobd99d4r3b7";
    await refused({ ...badge, graph: { ...graph, x402: { author } } }, "NOTHING_TO_SELL");
    await refused({ graph: { ...hello.graph, x402: { author } } }, "NOTHING_TO_SELL");
    await refused(withNode({ id: "unknown", type: "future-step", fields: {} }), "UNKNOWN_NODE");
    assert.equal(h.runs(), 0);
    assert.equal(await h.quoteCount(), 0);
    h.noSpend();
  });
}
