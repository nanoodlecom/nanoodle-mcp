import assert from "node:assert/strict";
import test from "node:test";
import { Workflow } from "nanoodle";
import { checkGraphSafety, guardPricedRequests, priceGraph, refusalsForQuote } from "../src/custom-workflow.mjs";
import { inpaintPrice, supportsInpainting, supportsVision, visionPrice } from "../src/hosted-image-price.mjs";
import { guardCostReports } from "../src/provider-costs.mjs";
import { loadTools } from "../src/tools.mjs";

const { decodePng, encodePngRgba } = await import(new URL("./image-ops.mjs", import.meta.resolve("nanoodle")));
const vision = {
  id: "test/vision", capabilities: { vision: true }, context_length: 32768, max_output_tokens: 512,
  pricing: { currency: "USD", unit: "per_million_tokens", prompt: 0.25, completion: 0.75 },
};
const inpaint = {
  id: "test/inpaint", capabilities: { inpainting: true, image_to_image: true },
  supported_parameters: { resolutions: ["1024x1024", "1024x768"], max_output_images: 3 },
  pricing: { currency: "USD", per_image: { "1024x1024": 0.06, "1024x768": 0.04 } },
};
const painting = (fields = {}, entry = inpaint) => ({
  id: "paint", type: "inpaint", fields: { model: entry.id, prompt: "Repaint the left half", ...fields },
});
const caption = (fields = {}) => ({ id: "read", type: "vision", fields: { model: vision.id, ...fields } });
const link = (node, to, port = "image") => ({ from: { node, port: "image" }, to: { node: to, port } });

test("Vision uses the model's entire picture context and the bound output limit", () => {
  const price = visionPrice(caption({ maxTokens: 128 }), vision, (p, input, output) => {
    assert.equal(p, vision.pricing);
    assert.deepEqual([input, output], [32768, 128]);
    return 0.008288;
  });
  assert.equal(price.usd, 0.008288);
  assert.equal(price.variable, true);
  assert.deepEqual(price.request, {
    type: "vision", endpoint: "chat", measure: "tokens", limit: 128, inputTokens: 32768, images: 1,
  });
  assert.ok(supportsVision(vision));
  for (const changes of [
    { capabilities: {} }, { capabilities: { vision: false } }, { context_length: null }, { context_length: Infinity },
    { max_output_tokens: "unknown" }, { pricing: { prompt: 1 } }, { pricing: { prompt: 1, completion: 1, currency: "EUR" } },
    { pricing: { prompt: 1, completion: 1, request: -1 } },
  ]) {
    const entry = { ...vision, ...changes };
    assert.equal(supportsVision(entry), false);
    assert.ok(visionPrice(caption({ maxTokens: 10 }), entry, assert.fail).reason);
  }
  for (const limit of [0, -1, 1.5, 513, Infinity, "invalid"]) {
    assert.ok(visionPrice(caption({ maxTokens: limit }), vision, assert.fail).reason);
  }
});

test("Inpaint binds the sent size, honors fixed counts and covers every source-matched size", () => {
  assert.ok(supportsInpainting(inpaint));
  const fields = { size: "1024x768", variations: 4 };
  const fixed = inpaintPrice(painting(fields), inpaint);
  assert.equal(fixed.usd, 0.12);
  assert.deepEqual(fixed.request, {
    type: "inpaint", endpoint: "image", measure: "images", limit: 3, size: "1024x768", maskField: "maskDataUrl",
  });
  const match = inpaintPrice(painting({ ...fields, matchSource: true }), inpaint);
  assert.equal(match.variable, true);
  assert.equal(match.usd, 0.18);
  assert.deepEqual(match.request.sizes, ["1024x1024", "1024x768"]);
  const row = { ...inpaint, supported_parameters: { fixed_image_count: 2 },
    pricing: { ...inpaint.pricing, per_image_with_references: 0.07, extra_reference_image_per_output: 0.01 } };
  assert.equal(inpaintPrice(painting(), row).usd, 0.16);
  row.pricing.included_reference_images = 1;
  assert.equal(inpaintPrice(painting(), row).usd, 0.14);
});

test("Inpaint refuses a missing mask capability, unbounded prices and custom model options", () => {
  const noMask = { ...inpaint, capabilities: { image_to_image: true } };
  assert.equal(supportsInpainting(noMask), false);
  assert.match(inpaintPrice(painting(), noMask).reason, /mask/);
  for (const extra of [
    { per_megapixel: 1 }, { currency: "EUR" }, { per_image: {} }, { per_image: { auto: -1 } },
    { per_image: { auto: 0.06, high: "unknown" } }, { per_processed_megapixel_with_references: 1 },
    { layerize: { max_usd: 1 } }, { new_fee: 0.01 }, { extra_reference_image_per_output: "unknown" },
  ]) {
    const row = { ...inpaint, pricing: { ...inpaint.pricing, ...extra } };
    assert.equal(supportsInpainting(row), false);
    assert.ok(inpaintPrice(painting(), row).reason);
  }
  for (const fields of [{ modelOpts: { quality: "high" } }, { loraUrl: "adapter" }, { loras: [{ url: "adapter" }] }]) {
    assert.ok(inpaintPrice(painting(fields), inpaint).reason);
  }
});

async function png(width, height, color) {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) pixels.set(color(i % width), i * 4);
  return "data:image/png;base64," + Buffer.from(await encodePngRgba(width, height, pixels)).toString("base64");
}

const picture = await png(16, 12, () => [166, 33, 95, 255]);
const mask = await png(8, 8, x => x < 4 ? [255, 255, 255, 255] : [0, 0, 0, 255]);
const mockImage = () => Response.json({ data: [{ b64_json: picture.split(",")[1] }], cost: 0.01 });

test("the SDK composites a real mask at source size and uses each model's mask convention", async () => {
  for (const model of ["flux-lora/inpainting", "ideogram/v4.5/edit", "ideogram/v4.6", "bria/fibo-2"]) {
    const plain = model === "flux-lora/inpainting";
    const row = { ...inpaint, id: model, capabilities: { inpainting: plain },
      pricing: model === "ideogram/v4.6"
        ? { per_image: { auto: 0.06, "4096x4096": 0.12 }, layerize: { max_usd: 0.94 } }
        : inpaint.pricing };
    assert.ok(supportsInpainting(row));
    const node = painting({ image: picture, mask }, row);
    const price = inpaintPrice(node, row);
    assert.equal(price.usd, model === "ideogram/v4.6" ? 0.12 : 0.06);
    let submitted;
    const catalog = { image: [row] };
    const quote = priceGraph({ v: 1, nodes: [node], links: [] }, catalog);
    assert.deepEqual(refusalsForQuote(quote), []);
    const wf = Workflow.fromJSON(quote.boundGraph, {
      apiKey: "fixture", catalog,
      fetch: guardPricedRequests(async (url, init) => {
        assert.equal(new URL(url).pathname, "/v1/images/generations");
        assert.equal(submitted, undefined);
        submitted = JSON.parse(init.body);
        return mockImage();
      }, quote.requestLimits),
    });
    await wf.run({});
    assert.equal(submitted.imageDataUrl, picture);
    assert.equal(submitted.n, price.request.limit);
    assert.equal(submitted.size, price.request.size);
    assert.equal(price.request.maskField, plain ? "maskDataUrl" : "mask_url");
    const { w, h, rgba } = await decodePng(Buffer.from(submitted[price.request.maskField].split(",")[1], "base64"));
    assert.deepEqual([w, h], [16, 12]);
    assert.deepEqual([rgba[0], rgba.at(-4)], model.startsWith("ideogram/") ? [0, 255] : [255, 0]);
    if (model === "bria/fibo-2") {
      assert.equal(submitted.fibo2_mode, "edit");
      assert.equal(submitted.fibo2_masked_edit, true);
    }
  }
});

test("a hosted Inpaint to Vision run sends a source-matched size and the quoted output cap", async () => {
  const catalog = { chat: [vision], image: [inpaint] };
  const graph = { v: 1, nodes: [
    painting({ image: picture, mask, seed: 7, size: "1024x1024", matchSource: true }),
    caption({ q: "What changed?", maxTokens: 128 }),
  ], links: [link("paint", "read")] };
  const checked = checkGraphSafety(graph, { paid: true });
  assert.deepEqual(checked.refusals, []);
  const p = priceGraph(checked.workflowGraph, catalog);
  assert.deepEqual(refusalsForQuote(p), []);
  assert.deepEqual(p.items.map(x => [x.type, x.usd]), [["inpaint", 0.06], ["vision", 0.008288]]);
  assert.equal(p.items[0].fixedPrice, false);
  const calls = [];
  const fetch = guardPricedRequests(async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    if (new URL(url).pathname === "/v1/images/generations") {
      // The 16 × 12 source selects the cheaper of the two quoted sizes.
      assert.equal(body.size, "1024x768");
      assert.equal(body.n, 1);
      assert.equal(body.seed, 7);
      assert.equal(body.imageDataUrl, picture);
      assert.match(body.maskDataUrl, /^data:image\/png;base64,/);
      return mockImage();
    }
    assert.equal(new URL(url).pathname, "/api/v1/chat/completions");
    assert.equal(body.max_tokens, 128);
    assert.equal(body.messages[0].content[0].text, "What changed?");
    assert.equal(body.messages[0].content[1].image_url.url, picture);
    return Response.json({ choices: [{ message: { content: "A new color." } }], cost: 0.001 });
  }, p.requestLimits);
  const workflow = Workflow.fromJSON(p.boundGraph, { apiKey: "fixture", catalog, fetch });
  const result = await guardCostReports(workflow, { singleSpeech: true, checkedHosted: true, pricedRequests: p.requestLimits }).run({});
  assert.deepEqual(calls, [inpaint.id, vision.id]);
  assert.equal(result.nodes.read.out.text, "A new color.");
  assert.equal(result.costExact, true);
  assert.equal(result.costUsd, 0.011);
});

test("a wired image and mask keep the Inpaint price and Vision defaults to the catalog cap", () => {
  const graph = { v: 1, nodes: [
    { id: "source", type: "qr", fields: { text: "An example", look: "plain" } },
    { id: "mask", type: "mask", fields: { from: "brightness" } },
    painting(), caption(),
  ], links: [link("source", "mask"), link("source", "paint"), link("mask", "paint", "mask"), link("paint", "read")] };
  const catalog = { chat: [vision], image: [inpaint] };
  const checked = checkGraphSafety(graph, { paid: true });
  assert.deepEqual(checked.refusals, []);
  const p = priceGraph(checked.workflowGraph, catalog);
  assert.deepEqual(refusalsForQuote(p), []);
  assert.equal(p.items[0].usd, 0.06);
  assert.equal(p.boundGraph.nodes.at(-1).fields.maxTokens, 512);
  assert.equal(p.requestLimits.at(-1).limit, 512);
  assert.equal(p.items[1].fixedPrice, false);
  const wrong = priceGraph(checked.workflowGraph, { chat: [{ ...vision, capabilities: {} }], image: [{ ...inpaint, capabilities: {} }] });
  assert.deepEqual(wrong.unpriced.map(r => r.type), ["inpaint", "vision"]);
  assert.deepEqual(wrong.requestLimits, []);
});

test("a checked listener also caps Vision without a paid quote", async t => {
  const limits = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/models") return Response.json({ data: [vision] });
    assert.equal(path, "/api/v1/chat/completions");
    limits.push(JSON.parse(init.body).max_tokens);
    return Response.json({ choices: [{ message: { content: "A square." } }], cost: 0.001 });
  });
  const registry = await loadTools({
    dirs: [], outDir: import.meta.dirname, remote: true, apiKey: "fixture",
    baseUrl: "https://vision-catalog.invalid", log() {},
  });
  for (const fields of [{}, { maxTokens: 23 }]) {
    const graph = { v: 1, nodes: [
      { id: "source", type: "upload", fields: { image: picture } }, caption(fields),
    ], links: [link("source", "read")] };
    const answer = await registry.callTool({ name: "run_noodle", arguments: { graph } });
    assert.equal(answer.costUsd, 0.001);
  }
  assert.deepEqual(limits, [512, 23]);
});
