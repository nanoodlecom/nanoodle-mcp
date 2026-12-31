// Exercise the examples without fetching their GLBs or contacting a model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { assertGraphSafe, checkGraphSafety, priceGraph } from "../src/custom-workflow.mjs";
import { canRenderFree } from "../src/free-media.mjs";
import { noodleGuide } from "../src/tools.mjs";
import { chat } from "./fixtures/patchling.mjs";

const model = "qwen/qwen3-vl-8b-instruct";
const catalog = { chat: [{ ...chat[0], id: model }] };
const guide = async type => (await noodleGuide({ node_type: type, format_only: true }, {
  fetch: () => assert.fail("a local guide fetched a model catalog or example"),
})).structuredContent;
const failed = graph => checkGraphSafety(graph, { paid: true }).refusals.map(r => r.message).join(" ");
const example = async type => (await guide(type)).minimalExample.graph;

test("the two fits and the animation catalog explain the same mesh wires and different charges", async () => {
  for (const type of ["skeleton", "localskeleton", "moveset"]) {
    const { nodeTypes, minimalExample: { graph }, wiringRules } = await guide(type);
    const node = nodeTypes.find(n => n.type === type);
    assert.ok(node.allowed);
    assert.deepEqual(node.inputs, ["mesh"]);
    assert.deepEqual(node.outputs.map(o => o.name), ["model", "image", "sheet", "report"]);
    assert.match(wiringRules.join(" "), /localskeleton\.mesh.*skeleton\.mesh.*moveset\.mesh.*game\.mesh/);
    const name = type === "moveset" ? "bracken-skeleton.glb" : "bracken.glb";
    assert.equal(graph.nodes[0].fields.url, "https://nanoodle.com/examples/humanoid/" + name);
    const checked = assertGraphSafe(graph, { paid: true });
    const quote = priceGraph(checked, catalog);
    assert.deepEqual(quote.refusals, []);
    assert.deepEqual(quote.unpriced, []);
    assert.equal(canRenderFree(checked, quote), type !== "skeleton");
    if (type === "skeleton") {
      assert.equal(quote.items.length, 1);
      assert.equal(quote.requestLimits.length, 1);
      const [bound] = quote.requestLimits;
      assert.equal(bound.model, model);
      assert.equal(bound.limit, 4096);
      assert.equal(bound.images, true);
      assert.equal(bound.inputTokens, chat[0].context_length);
      assert.equal(bound.uses ?? 1, 1);
      assert.equal(priceGraph(checked, { chat: [{ ...catalog.chat[0], context_length: undefined }] }).unpriced.length, 1);
    } else {
      assert.deepEqual(quote.items, []);
      assert.deepEqual(quote.requestLimits, []);
    }
  }
});

test("refuse missing or duplicate bodies, invalid takes and inappropriate fitting inputs", async () => {
  for (const type of ["skeleton", "localskeleton", "moveset"]) {
    const graph = await example(type);
    assert.match(failed({ ...graph, links: [] }), /mesh|skeleton|GLB/i);
    const other = { ...graph.nodes[0], id: "other" };
    const link = { ...graph.links[0], id: "l2", from: { node: "other", port: "model" } };
    assert.match(failed({ ...graph, nodes: [...graph.nodes, other], links: [...graph.links, link] }), /single wire/);
    const field = change => {
      const modified = structuredClone(graph);
      Object.assign(modified.nodes.at(-1).fields, change);
      return failed(modified);
    };
    assert.ok(field({ mesh: "/tmp/bad.glb" }));
    if (type === "moveset") {
      for (const settings of [{ take: -1 }, { take: 9 }, { take: 2.5 }, { moves: "Walk@2", take: 0 },
        { take: [] }, { take: "bad" }, { speed: [] }, { moves: [] },
        { speed: 0 }, { speed: 4 }, { moves: "Spin" }]) assert.ok(field(settings), JSON.stringify(settings));
      assert.equal(field({ moves: "All", take: 0 }), "");
      assert.equal(field({ moves: "Idle,Walk@3,Jump", take: 4 }), "");
      const bytes = await readFile(new URL("./fixtures/standing.glb", import.meta.url));
      graph.nodes[0].fields = { model: "data:model/gltf-binary;base64," + bytes.toString("base64") };
      assert.match(failed(graph), /rig|Skeleton/i, "refuse an unrigged mesh before running anything");
    } else {
      if (type === "skeleton") assert.match(field({ rounds: 2 }), /one fixed/);
      assert.ok(field({ prompt: "data:image/png;base64,AAAA" }));
    }
  }
});
