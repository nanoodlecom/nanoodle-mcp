// Check both copyable price_noodle examples from fixture data. No GLB
// downloads, model calls, browser jobs or payments.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { assertGraphSafe, priceGraph } from "../src/custom-workflow.mjs";
import { loadTools, noodleGuide } from "../src/tools.mjs";
import { chat } from "./fixtures/patchling.mjs";

const exampleModel = { ...chat[0], id: "qwen/qwen3-vl-8b-instruct" };

function priceExample({ graph, inputs }, models, types) {
  const checked = assertGraphSafe(graph, { paid: true, inputs });
  const pricing = priceGraph(checked, { chat: models });
  assert.deepEqual(pricing.refusals, []);
  assert.deepEqual(pricing.unpriced, []);
  assert.deepEqual(pricing.items.map(item => item.type), types);
  assert.equal(pricing.requestLimits.reduce((n, r) => n + (r.uses ?? 1), 0), types.length);
  assert.ok(pricing.estimatedCostUsd > 0);
  return pricing;
}

test("Animated static help wires a GLB to mesh and prices one edit offline", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected catalog or upload"));
  const registry = await loadTools({ dirs: [], outDir: import.meta.dirname, apiKey: null, log() {} });
  const tools = Object.fromEntries(registry.listTools().map(tool => [tool.name, tool]));
  for (const name of ["noodle_guide", "price_noodle", "run_noodle"]) assert.match(tools[name].description, /Animated/);
  const result = await noodleGuide({ node_type: "animated", format_only: true }, { fetch });
  const { nodeTypes, models, minimalExample, wiringRules } = result.structuredContent;
  const node = nodeTypes.find(n => n.type === "animated");
  assert.deepEqual(node.textPorts, ["prompt", "clip", "duration", "loop"]);
  assert.deepEqual(node.outputs.map(p => [p.name, p.type]), [
    ["model", "model3d"], ["image", "image"], ["sheet", "image"], ["report", "text"],
  ]);
  assert.match(wiringRules.join(" "), /animated\.mesh.*animated\.model.*context length/);
  assert.match(result.content[0].text, /Replace the example URL/);
  assert.deepEqual(models, []);
  assert.deepEqual(minimalExample.graph.nodes.map(n => n.type), ["mupload", "animated"]);
  const [source, motion] = minimalExample.graph.nodes;
  assert.equal(source.fields.url, "https://nanoodle.com/examples/gallery/build-a-3d-game/knight.glb");
  assert.equal(motion.fields.loop, false);
  assert.deepEqual(minimalExample.graph.links[0].from, { node: source.id, port: "model" });
  assert.deepEqual(minimalExample.graph.links[0].to, { node: motion.id, port: "mesh" });
  priceExample(minimalExample, [exampleModel], ["animated"]);
  assert.equal(fetch.mock.callCount(), 0);
});

test("Animated guide selects a priced chat model and never downloads the sample", async () => {
  const entries = [
    { ...chat[0], id: "fixture/vision" },
    { ...chat[0], id: "fixture/text", capabilities: { vision: false } },
    { ...chat[0], id: "fixture/no-context", context_length: undefined },
    { ...chat[0], id: "fixture/no-price", pricing: undefined },
  ];
  const urls = [];
  const response = await noodleGuide({ node_type: "animated" }, {
    baseUrl: "https://animated-guide.test", fetch: async url => {
      urls.push(String(url));
      return Response.json({ data: entries });
    },
  });
  assert.deepEqual(urls, ["https://animated-guide.test/api/v1/models?detailed=true"]);
  const { models, minimalExample } = response.structuredContent;
  assert.deepEqual(models.map(m => m.id).sort(), ["fixture/text", "fixture/vision"]);
  const priced = priceExample(minimalExample, entries, ["animated"]);
  assert.equal(priced.requestLimits[0].model, models[0].id);
});

test("README Build 3D → Animated graph prices one build and one edit", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const example = readme.match(/\*\*Animate a 3D model\.\*\*[\s\S]*?```json\n([\s\S]*?)\n```/);
  assert.ok(example, "Add the copyable price_noodle JSON example");
  const priced = priceExample(JSON.parse(example[1]), [exampleModel], ["build3d", "animated"]);
  assert.deepEqual(priced.requestLimits.map(r => r.model), [exampleModel.id, exampleModel.id]);
});
