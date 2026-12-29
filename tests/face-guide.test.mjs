// Authoring and admission checks for face controls. No files are downloaded,
// and pricing never calls a model or starts a rendering job.
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertGraphSafe, checkGraphSafety, priceGraph } from "../src/custom-workflow.mjs";
import { canRenderFree } from "../src/free-media.mjs";
import { loadTools, noodleGuide } from "../src/tools.mjs";
import { chat } from "./fixtures/patchling.mjs";

const id = "qwen/qwen3-vl-8b-instruct";
const catalog = { chat: [{ ...chat[0], id }] };
const guide = async type => (await noodleGuide({ node_type: type, format_only: true }, {
  fetch: () => assert.fail("guide tried to fetch a catalog or file"),
})).structuredContent;
const errors = graph => checkGraphSafety(graph, { paid: true }).refusals.map(r => r.message).join(" ");
const withSettings = (graph, settings) => {
  const next = structuredClone(graph);
  Object.assign(next.nodes.at(-1).fields, settings);
  return next;
};

test("the tool descriptions and guide distinguish fitting from local speech animation", async () => {
  const registry = await loadTools({ dirs: [], outDir: import.meta.dirname, apiKey: null, log() {} });
  const tools = new Map(registry.listTools().map(tool => [tool.name, tool]));
  for (const name of ["noodle_guide", "price_noodle", "run_noodle"]) {
    assert.match(tools.get(name).description, /Face Rig.*Lip Sync 3D/);
  }
  for (const type of ["facerig", "lipsync3d"]) {
    const { nodeTypes, minimalExample: { graph }, wiringRules } = await guide(type);
    const node = nodeTypes.find(n => n.type === type);
    const fit = type === "facerig";
    assert.ok(node.allowed);
    assert.deepEqual(node.inputs, fit ? ["mesh"] : ["mesh", "audio"]);
    assert.ok(node.outputs.some(o => o.name === "controls" && o.type === "text"));
    assert.match(wiringRules.join(" "), /facerig\.mesh.*lipsync3d\.audio.*game\.mesh/i);
    assert.equal(graph.nodes[0].fields.url, "https://nanoodle.com/examples/face/" + (fit ? "pip.glb" : "pip-rig.glb"));
    if (!fit) assert.equal(graph.nodes[1].fields.url, "https://nanoodle.com/examples/face/pip.wav");
    const checked = assertGraphSafe(graph, { paid: true });
    const price = priceGraph(checked, catalog);
    assert.deepEqual(price.refusals, []);
    assert.deepEqual(price.unpriced, []);
    assert.equal(canRenderFree(checked, price), !fit);
    if (!fit) {
      assert.deepEqual(price.items, []);
      assert.deepEqual(price.requestLimits, []);
      continue;
    }
    assert.equal(price.items.length, 1);
    assert.equal(price.requestLimits.length, 1);
    const [bound] = price.requestLimits;
    assert.equal(bound.model, id);
    assert.equal(bound.limit, 4096);
    assert.equal(bound.images, true);
    assert.equal(bound.inputTokens, chat[0].context_length);
    assert.equal(bound.uses ?? 1, 1);
    assert.equal(priceGraph(checked, { chat: [{ ...catalog.chat[0], context_length: undefined }] }).unpriced.length, 1);
    const plain = priceGraph(checked, { chat: [{ ...catalog.chat[0], capabilities: { vision: false } }] });
    assert.equal(plain.requestLimits[0].images, false);
    assert.ok(plain.requestLimits[0].inputTokens < bound.inputTokens);
    assert.ok(priceGraph(withSettings(graph, { maxTokens: 999999 }), catalog).refusals.length);
  }
});

test("check one GLB and one recording and validate face settings before committing to a run", async () => {
  for (const type of ["facerig", "lipsync3d"]) {
    const { graph } = (await guide(type)).minimalExample;
    assert.match(errors({ ...graph, links: graph.links.slice(1) }), /mesh|face rig/i);
    const second = { ...graph.nodes[0], id: "other" };
    const wire = { ...graph.links[0], id: "more", from: { node: "other", port: "model" } };
    assert.match(errors({ ...graph, nodes: [second, ...graph.nodes], links: [...graph.links, wire] }), /one file|single wire/i);
    if (type === "facerig") {
      assert.match(errors(withSettings(graph, { rounds: 1 })), /one fixed placement/);
      assert.match(errors(withSettings(graph, { prompt: "data:audio/wav;base64,AAAA" })), /takes text/);
      continue;
    }
    assert.match(errors({ ...graph, links: graph.links.slice(0, 1) }), /voice|audio/i);
    for (const fields of [{ take: 0 }, { take: 9 }, { strength: 2 }, { expression: "unknown" },
      { dialogue: "Say 123" }, { cues: "{}" }, { blink: "later" }]) {
      assert.ok(errors(withSettings(graph, fields)), JSON.stringify(fields));
    }
  }
});
