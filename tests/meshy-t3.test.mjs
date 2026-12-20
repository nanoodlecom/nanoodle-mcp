import { test } from "node:test";
import assert from "node:assert/strict";
import { authoringGuide, checkGraphSafety, guardPricedRequests, priceGraph, refusalsForQuote } from "../src/custom-workflow.mjs";
import { computePrice, priceNoodleResult } from "../src/tools.mjs";
import { BEETLE_URL, QUAD_4K, T3_CATALOGS, beetle, beetleProvider } from "./fixtures/meshy-t3.mjs";

const check = graph => checkGraphSafety(graph, { paid: true });
const price = (graph, catalogs = T3_CATALOGS) => priceGraph(check(graph).workflowGraph, catalogs);

test("the Muse → Meshy share link and editor graph have the same itemized price before payment", async () => {
  const stub = beetleProvider();
  const graph = beetle();
  graph.nodes[2].fields.size = "1:1";
  for (const args of [{ url: BEETLE_URL }, { graph, inputs: { "Concept prompt": "A green beetle" } }]) {
    const result = await computePrice(args, { allowShortLinks: false, paid: true, fetch: stub.fetch, baseUrl: "https://t3.example" });
    assert.deepEqual(result.safety, { ok: true, refusals: [] });
    const p = result.pricing;
    assert.deepEqual(p.items.map(i => [i.usd, i.fixedPrice]), [[0.01, true], [0.8, true]]);
    assert.equal(p.estimatedCostUsd, 0.81);
    assert.equal(p.likelyChargeUsd, 0.972);
    assert.equal(p.depositUsd, 1.22);
    assert.match(priceNoodleResult(result).content[0].text, /static quad mesh, 4K textures with PBR/);
    assert.deepEqual(p.boundGraph.nodes.at(-1).fields.modelOpts, { ...QUAD_4K, enable_rigging: false, enable_animation: false });
  }
  assert.deepEqual(stub.requests, []);
});

test("all nine Meshy T3 tiers use their actual catalog row and keep the ordinary quote limit", () => {
  for (const [key, usd] of Object.entries(T3_CATALOGS.model3d[0].pricing.per_run_by_variant)) {
    const [texture, motion] = key.split(":");
    const opts = { should_texture: texture !== "geometry", texture_resolution: texture === "textured-8k" ? "8k" : "4k",
      enable_rigging: motion !== "static", enable_animation: motion === "animated" };
    assert.equal(check(beetle(opts)).ok, true, key);
    const p = price(beetle(opts));
    assert.equal(p.items.at(-1).usd, usd, key);
    assert.equal(p.fixedPrice, true, key);
    assert.deepEqual(p.requestLimits.at(-1).t3Options, opts);
    assert.equal(refusalsForQuote(p, { maxDepositUsd: 1 }).length > 0, p.depositUsd > 1);
  }
});

test("the bound selectors track the catalog, including when the caller supplies no modelOpts", () => {
  const cats = structuredClone(T3_CATALOGS);
  const model = cats.model3d[0], graph = beetle();
  delete graph.nodes.at(-1).fields.modelOpts;
  model.supported_parameters.defaults.texture_resolution = "8k";
  model.pricing.per_run_by_variant["textured-8k:static"] = 0.93;
  const p = price(graph, cats);
  assert.equal(p.items.at(-1).usd, 0.93);
  assert.equal(p.boundGraph.nodes.at(-1).fields.modelOpts.texture_resolution, "8k");
  assert.equal(graph.nodes.at(-1).fields.modelOpts, undefined);
  assert.equal(price(beetle(), cats).items.at(-1).usd, 0.80, "explicit settings win");
});

test("missing or invalid prices, new charges and unknown defaults fail before a quote", () => {
  for (const change of [
    m => { delete m.pricing.per_run_by_variant["textured-2k-4k:static"]; },
    m => { delete m.pricing.per_run_by_variant; },
    m => { m.pricing.currency = "EUR"; },
    m => { m.pricing.new_surcharge = 0.10; },
    m => { m.pricing.per_run_by_variant["textured-2k-4k:static"] = [0.7]; },
    m => { m.pricing.per_run_by_variant["textured-2k-4k:static"] = true; },
    m => { m.pricing.per_run_by_variant["textured-2k-4k:static"] = 0; },
    m => { delete m.supported_parameters.defaults.enable_animation; },
    m => { m.supported_parameters.defaults.enable_rigging = "no"; },
  ]) {
    const cats = structuredClone(T3_CATALOGS);
    change(cats.model3d[0]);
    const p = price(beetle(), cats);
    assert.deepEqual(p.unpriced.map(i => i.nodeId), ["mesh"], String(change));
    assert.equal(p.requestLimits.some(l => l.nodeId === "mesh"), false);
    assert.ok(refusalsForQuote(p).length);
  }
});

test("only literal, typed and compatible T3 options are admitted", () => {
  for (const opts of [
    "4k", ["quad"], { model: "other" }, { imageDataUrl: "source" }, { prompt: "override" }, { images: ["external"] },
    { texture_image_url: "url" }, { enable_safety_checker: false }, { constructor: 1 }, JSON.parse('{"__proto__":true}'),
    { enable_rigging: "false" }, { should_texture: 0 }, { enable_pbr: {} }, { topology: "auto" }, { texture_resolution: "16k" },
    { target_polycount: 99 }, { target_polycount: 7500.5 }, { target_polycount: 15001 }, { topology: "triangle", target_polycount: 30001 },
    { target_formats: "glb" }, { target_formats: ["obj"] }, { target_formats: ["glb", "glb"] }, { target_formats: ["glb", "exe"] },
    { enable_animation: true }, { texture_model: "meshy-6-lite", texture_resolution: "4k" }, { auto_polycount: true, target_polycount: 3200 },
    { enable_prompt_expansion: true }, { include_fingers: true }, { animation_action_id: -1 }, { rigging_height_meters: 0 },
  ]) {
    assert.ok(check(beetle(opts)).refusals.some(r => r.code === "UNSAFE_FIELD"), JSON.stringify(opts));
  }
  for (const [type, model] of [["model3d", "tripo3d/v2.5"], ["tvideo", "meshy/t3-preview"]]) {
    const graph = beetle(), node = graph.nodes.at(-1);
    node.type = type;
    node.fields.model = model;
    assert.ok(check(graph).refusals.some(r => r.code === "UNSAFE_FIELD"));
  }
  const graph = beetle();
  graph.links[1].to.port = "modelOpts";
  assert.ok(!check(graph).ok);
});

test("only the quoted T3 request can leave, even with a second tier in the same run", async () => {
  const limits = [price(beetle()).requestLimits.at(-1), price(beetle({ should_texture: false })).requestLimits.at(-1)];
  const sent = [];
  const fetch = guardPricedRequests(async (_, init) => { sent.push(JSON.parse(init.body)); return new Response(); }, limits);
  const post = opts => fetch("https://t3.example/api/generate-video", { method: "POST",
    body: JSON.stringify({ model: "meshy/t3-preview", imageDataUrl: "generated", ...opts }) });
  const expected = structuredClone(limits[0].t3Options);
  for (const diff of [{ enable_rigging: true }, { texture_resolution: "8k" }, { enable_animation: undefined },
    { target_formats: ["glb"] }, { image_url: "other" }, { unknown: 1 }]) {
    await assert.rejects(post({ ...expected, ...diff }), { code: "REQUEST_EXCEEDS_QUOTE", message: /Meshy T3 settings differ/ });
  }
  assert.deepEqual(sent, []);
  await post(limits[1].t3Options);
  await post(expected);
  await assert.rejects(post(expected), { code: "REQUEST_EXCEEDS_QUOTE" });
  assert.equal(sent.length, 2);
});

test("the authoring guide explains the supported settings and the static tiers", () => {
  const { text } = authoringGuide({ catalogs: T3_CATALOGS, nodeType: "model3d", search: "meshy" });
  assert.match(text, /target_formats must include glb/);
  assert.match(text, /2K\/4K \$0\.80/);
});
