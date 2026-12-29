import test from "node:test";
import assert from "node:assert/strict";
import {
  checkGraphSafety, priceGraph, pricingVocabulary, refusalsForQuote, guardPricedRequests,
} from "../src/custom-workflow.mjs";
import { guardCostReports } from "../src/provider-costs.mjs";
import { computePrice, priceNoodleResult } from "../src/tools.mjs";

// Reduced catalog rows. P1's image and multiview tiers happen to coincide.
// Hunyuan's do not, so substituting either image or text rates underquotes it.
function row(id, key, spec, variant, prices, modalities = ["image", "text"]) {
  return {
    id, architecture: { input_modalities: modalities },
    supported_parameters: { parameters: { [key]: { type: "array", ...spec } } },
    pricing: { currency: "USD", default_variant: variant, per_run: prices[variant], per_run_by_variant: prices },
  };
}
const ordered = { minItems: 2, maxItems: 4, description: "Ordered views of one object: front, left, back, right." };
const tripo = row("tripo3d/p1", "images", ordered, "text:standard", {
  "text:standard": 0.48, "image:standard": 0.60, "multiview:none": 0.48, "multiview:standard": 0.60,
});
const standard = "standard:triangle:adaptive:whole";
const default3d = row("tripo3d/v2.5", "images", ordered, standard, { [standard]: 0.30 }, ["image"]);
const hunyuan = row("hunyuan-3d/v3.6", "view_images", {
  maxItems: 7, items: { type: "object", required: ["view", "image_url"], properties: {
    view: { type: "string", enum: ["back", "left", "right", "top", "bottom", "left_front", "right_front"] },
    image_url: { type: "string" },
  } },
}, "text:Normal", {
  "text:Normal": 1.40, "image:Normal": 1.30, "multiview:Normal": 1.70,
  "multiview:Geometry": 0.50, "multiview:Normal:8k": 1.80,
});
const meshy = row("meshy/v7.5", "image_urls", { minItems: 1, maxItems: 4 }, "1.20", { "1.20": 1.20 });
const retexture = row("meshy/n1/retexture", "multiview_image_urls", { minItems: 1, maxItems: 4 },
  "default", { default: 0.30 }, ["3d", "image"]);
retexture.capabilities = { requires_mesh: true, multiview_style: true };
retexture.supported_parameters.parameters.model_url = { type: "string", required: true };

const { encodePngRgba } = await import(new URL("./image-ops.mjs", import.meta.resolve("nanoodle")));
const photos = await Promise.all([0, 50, 100, 150, 200].map(async red =>
  "data:image/png;base64," + Buffer.from(await encodePngRgba(1, 1, Uint8Array.of(red, 0, 0, 255))).toString("base64")));
const [a, b, c] = photos;
const glb = "data:model/gltf-binary;base64,Z2xURgIAAAAwAAAAHAAAAEpTT057ImFzc2V0Ijp7InZlcnNpb24iOiIyLjAifX0g";
const node = (id, type, fields = {}) => ({ id, type, fields });
const wire = (from, output, to, input) => ({ from: { node: from, port: output }, to: { node: to, port: input } });

function graph(model, ports = [1, 2], file = false) {
  const nodes = [], links = [];
  if (file) {
    nodes.push(node("file", "mupload", { model: glb }));
    links.push(wire("file", "model", "job", "model"));
  }
  for (const p of ports) {
    const id = "photo" + p;
    nodes.push(node(id, "upload", { image: photos[p - 1] ?? a }));
    links.push(wire(id, "image", "job", p === 1 ? "image" : "image" + p));
  }
  nodes.push(node("job", "model3d", model ? { model: model.id } : {}));
  return { v: 1, nodes, links };
}

const check = (g, inputs) => checkGraphSafety(g, { paid: true, inputs });
function quote(model, g = graph(model), inputs = {}) {
  const safe = check(g, inputs);
  assert.deepEqual(safe.refusals, []);
  return priceGraph(safe.workflowGraph, { model3d: [model] }, { inputs });
}
function approved(model, g, cost, inputs) {
  const p = quote(model, g, inputs);
  // Some rows exceed the ordinary $2 deposit cap. Confirm both sides of that limit.
  assert.deepEqual(refusalsForQuote(p, { maxDepositUsd: 20 }), []);
  assert.deepEqual(refusalsForQuote(p).map(r => r.code), p.depositUsd > 2 ? ["DEPOSIT_TOO_HIGH"] : []);
  assert.equal(p.requestLimits.length, 1);
  assert.equal(p.requestLimits[0].model, model.id);
  assert.equal(p.items[0].usd, cost);
  const { pricing } = pricingVocabulary(p).structured;
  assert.equal(Number(pricing.estimatedCost.usd), cost);
  assert.equal(Number(pricing.likelyCharge.usd), Number((cost * 1.20).toFixed(6)));
  assert.ok(Number(pricing.deposit.usd) >= Number(pricing.likelyCharge.usd));
  return p;
}
function provider(p) {
  const sent = { count: 0 }, calls = [];
  const send = guardPricedRequests(async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({ runId: "fixture" });
  }, p.requestLimits, { sent });
  const post = body => send("https://provider.invalid/api/generate-video", { method: "POST", body: JSON.stringify(body) });
  return { calls, sent, post };
}
const refused = promise => assert.rejects(promise, { code: "REQUEST_EXCEEDS_QUOTE" });
async function acceptsOnly(p, expected, wrong = []) {
  const { calls, sent, post } = provider(p);
  for (const body of wrong) await refused(post(body));
  assert.equal(sent.count, 0);
  assert.deepEqual(calls, []);
  await post(expected);
  await refused(post(expected));
  assert.equal(sent.count, 1);
  assert.deepEqual(calls, [expected]);
}

test("price_noodle uses the multiview charge and enforces the public deposit cap without submitting a job", async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push([init.method || "GET", new URL(url).pathname]);
    return Response.json({ data: [tripo, hunyuan] });
  };
  for (const [model, cost, charge, deposit] of [[tripo, 0.60, 0.72, 1.44], [hunyuan, 1.70, 2.04, 4.08]]) {
    const result = await computePrice({ graph: graph(model) }, {
      allowShortLinks: false, paid: true, baseUrl: "https://multiview-price.invalid", fetch,
    });
    const { pricing } = priceNoodleResult(result).structuredContent;
    assert.equal(Number(pricing.estimatedCost.usd), cost);
    assert.equal(Number(pricing.likelyCharge.usd), charge);
    assert.equal(Number(pricing.deposit.usd), deposit);
    assert.equal(pricing.safety.ok, deposit <= 2);
    assert.deepEqual(pricing.safety.refusals.map(r => r.code), deposit <= 2 ? [] : ["DEPOSIT_TOO_HIGH"]);
  }
  assert.ok(calls.length);
  for (const call of calls) assert.deepEqual(call, ["GET", "/api/v1/3d-models"]);
});

test("the default and explicit Tripo jobs send exactly the priced number of ordered images once", async () => {
  for (const [model, fields, cost] of [[default3d, null, 0.30], [tripo, tripo, 0.60]]) {
    const p = approved(model, graph(fields, [1, 2, 3]), cost);
    const right = { model: model.id, images: [a, b, c] };
    await acceptsOnly(p, right, [
      ...[[a], [a, b], [a, b, c, c], [a, [b], c], [a, null, c], [a, "", c], { 0: a, 1: b, 2: c, length: 3 }]
        .map(images => ({ ...right, images })),
      { model: model.id, image_urls: right.images }, { model: model.id, imageDataUrl: a },
      { ...right, imageDataUrl: a }, { ...right, image_url: a }, { ...right, view_images: [] },
      { ...right, model_url: glb }, { ...right, texture_quality: "high" },
    ]);
  }
});

test("named front and side requests use the multiview tier and the exact sparse sides in port order", async () => {
  const g = graph(hunyuan, [1, 3, 8]);
  g.links.reverse();
  const p = approved(hunyuan, g, 1.70);
  const left = { view: "left", image_url: c }, far = { view: "right_front", image_url: a };
  const right = { model: hunyuan.id, imageDataUrl: a, view_images: [left, far] };
  await acceptsOnly(p, right, [
    { model: hunyuan.id, view_images: [left, far] }, { ...right, imageDataUrl: [a] },
    ...[[left], [far, left], [left, left], [left, { ...far, view: "right" }], [a, c],
      [left, { view: "right_front" }], [left, { ...far, image_url: [b] }], [left, { ...far, extra: "x" }]]
      .map(view_images => ({ ...right, view_images })),
    { ...right, view_top: a }, { ...right, texture_resolution: "8k" },
  ]);
});

test("Meshy separates image_urls from multiview_image_urls plus the required mesh", async () => {
  const first = approved(meshy, graph(meshy, [1, 3]), 1.20);
  const second = approved(retexture, graph(retexture, [1, 2], true), 0.30);
  const file = glb.replace("model/gltf-binary", "application/octet-stream");
  const views = { model: meshy.id, image_urls: [a, c] };
  const style = { model: retexture.id, model_url: file, multiview_image_urls: [a, b] };
  await acceptsOnly(first, views, [
    { model: meshy.id, images: [a, c] }, { ...views, image_urls: [a] }, { ...views, model_url: file },
  ]);
  await acceptsOnly(second, style, [
    { model: retexture.id, multiview_image_urls: [a, b] }, { ...style, model_url: [file] },
    { ...style, image_style_url: a }, { ...style, multiview_image_urls: [a, b, c] },
  ]);
});

function unavailable(p, code) {
  assert.ok(refusalsForQuote(p).some(r => r.nodeId === "job" && r.code === code), JSON.stringify(refusalsForQuote(p)));
  assert.deepEqual(p.requestLimits, []);
}

test("unknown or incompatible models, missing files, extra views and gaps in fixed order never get a submit slot", () => {
  const single = structuredClone(tripo);
  delete single.supported_parameters.parameters.images;
  const noImages = structuredClone(tripo);
  noImages.architecture.input_modalities = ["text"];
  for (const [model, g] of [
    [tripo, graph({ id: "unknown" })], [single, graph(single)], [noImages, graph(noImages)],
    [retexture, graph(retexture)], [tripo, graph(tripo, [1, 2], true)],
    [tripo, graph(tripo, [2, 3])], [tripo, graph(tripo, [1, 3])],
    [tripo, graph(tripo, [1, 2, 3, 4, 5])], [hunyuan, graph(hunyuan, [1, 9])],
  ]) unavailable(quote(model, g), "BAD_FIELD");
});

test("do not substitute an image, text, cheaper or more expensive tier when a multiview rate is missing", () => {
  const suffix = "standard:" + standard;
  const missing = row("tripo3d/h3.0", "images", ordered, "text:" + suffix,
    { ["text:" + suffix]: 0.24, ["image:" + suffix]: 0.36 });
  unavailable(quote(missing), "UNPRICED_NODE");
  for (const mutate of [
    p => { delete p.per_run_by_variant["multiview:Normal"]; },
    p => { p.per_run_by_variant["multiview:Normal"] = [1.70]; },
    p => { p.per_run_by_variant["multiview:Normal"] = 0; },
    p => { p.currency = "EUR"; },
    p => { p.extra_charge = 0.01; },
  ]) {
    const model = structuredClone(hunyuan);
    mutate(model.pricing);
    unavailable(quote(model), "UNPRICED_NODE");
  }
});

test("only canonical scalar image wires supply views, never lists, duplicate writers, saved URLs or options", () => {
  for (const port of ["image", "image0", "image1", "image02", "images", "reference"]) {
    const g = graph(tripo);
    g.links[1].to.port = port;
    assert.ok(check(g).refusals.some(r => r.code === "UNSAFE_WIRING"), port);
  }
  for (const [type, fields, output] of [
    ["image", { model: "fixture", prompt: "red bird" }, "images"],
    ["mupload", { model: glb }, "model"], ["text", { text: "blue bird" }, "text"],
  ]) {
    const g = graph(tripo);
    g.nodes[1] = node("photo2", type, fields);
    g.links[1].from.port = output;
    assert.ok(check(g).refusals.some(r => r.code === "UNSAFE_WIRING"), type);
  }
  for (const extra of [{ image: a }, { image2: b }, { reference: b }, { images: [a, b] },
    { modelOpts: { images: [a, b] } }, { extraJson: JSON.stringify({ image_urls: [a, b] }) }]) {
    const g = graph(tripo);
    Object.assign(g.nodes.at(-1).fields, extra);
    assert.ok(check(g).refusals.some(r => r.code === "UNSAFE_FIELD"), Object.keys(extra)[0]);
  }
});

test("a view must be present after binding inputs and cannot depend on a conditional source", () => {
  const g = graph(tripo);
  g.nodes[1] = { ...node("photo2", "upload", { optional: true, image: "" }), name: "Side" };
  unavailable(quote(tripo, g), "BAD_FIELD");
  approved(tripo, g, 0.60, { Side: b });
  g.nodes[1] = node("photo2", "qr", { text: "blue bird" });
  g.nodes.push(node("question", "text", { text: "yes" }), node("test", "compare", { op: "contains", value: "yes" }));
  g.links.push(wire("question", "text", "test", "text"), wire("test", "yes", "photo2", "runIf"));
  unavailable(quote(tripo, g), "BAD_FIELD");
  g.links.at(-1).to.node = "job";
  const p = approved(tripo, g, 0.60);
  assert.equal(p.conditional, true, "the complete 3D job itself can be conditional");
});

test("single-image and text-only jobs never authorize extra views, aliases or a higher input tier", async () => {
  const model = tripo.id;
  const g = graph(tripo, []);
  g.nodes[0].fields.prompt = "a bird";
  const prompt = { model, prompt: "a bird" };
  const photo = { model, imageDataUrl: a };
  const wrong = [
    ...["images", "image_urls", "view_images", "multiview_image_urls", "image_url", "imageDataUrl"]
      .map(key => ({ ...photo, [key]: [a, b] })),
    { ...photo, view_back: b }, { ...photo, image_url: b },
  ];
  await acceptsOnly(approved(tripo, g, 0.48), prompt, [photo, ...wrong]);
  await acceptsOnly(approved(tripo, graph(tripo, [1]), 0.60), photo, [prompt, ...wrong]);
});

test("three nodes on one model cannot spend each other's text, single-image or multiview allowance", async () => {
  const model = hunyuan.id;
  const g = graph(hunyuan);
  g.nodes.push(node("text", "model3d", { model, prompt: "a bird" }), node("one", "model3d", { model }));
  g.links.push(wire("photo1", "image", "one", "image"));
  const p = quote(hunyuan, g);
  assert.deepEqual(refusalsForQuote(p, { maxDepositUsd: 20 }), []);
  assert.deepEqual(Object.fromEntries(p.items.map(i => [i.nodeId, i.usd])), { text: 1.40, one: 1.30, job: 1.70 });
  const bodies = {
    text: { model, prompt: "a bird" }, one: { model, imageDataUrl: a },
    job: { model, imageDataUrl: a, view_images: [{ view: "back", image_url: b }] },
  };
  const { post, calls } = provider(p);
  await guardCostReports({
    graph: p.boundGraph, client: {},
    async run(_, { onProgress }) {
      for (const id of Object.keys(bodies)) {
        onProgress({ type: "node-start", nodeId: id });
        for (const [other, body] of Object.entries(bodies)) if (other !== id) await refused(post(body));
        await post(bodies[id]);
        await refused(post(bodies[id]));
      }
    },
  }).run();
  assert.deepEqual(calls, Object.values(bodies));
});

test("a simulated payment challenge reserves only the identical set of views for replay", async () => {
  const p = approved(tripo, graph(tripo), 0.60);
  const calls = [];
  const send = guardPricedRequests(async (_url, init) => {
    calls.push(init.body);
    return new Response(null, { status: calls.length === 1 ? 402 : 200 });
  }, p.requestLimits);
  const post = (images, replay = true) => send("https://provider.invalid/api/generate-video", {
    method: "POST", body: JSON.stringify({ model: tripo.id, images }),
    headers: replay ? { "x-x402-payment-id": "mock" } : {},
  });
  assert.equal((await post([a, b], false)).status, 402);
  await refused(post([a, c]));
  await refused(post([a, b, c]));
  assert.equal((await post([a, b])).status, 200);
  await refused(post([a, b]));
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
});
