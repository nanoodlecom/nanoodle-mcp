// Authoring and admission checks for face controls. No files are downloaded,
// and pricing never calls a model or starts a rendering job.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertGraphSafe, checkGraphSafety, priceGraph } from "../src/custom-workflow.mjs";
import { canRenderFree } from "../src/free-media.mjs";
import { createWorkflowSale, TERMS } from "../src/sale/workflow-sale.mjs";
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
  assert.match(tools.get("run_noodle").description, /recorded line.*GLB and audio.*speech during play.*connect voicenet\.network to game\.voice/);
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

test("only Voice Network can grant speech to Game, without an audio or mesh wire", async () => {
  const game = await guide("game");
  const info = game.nodeTypes.find(n => n.type === "game");
  const { minimalExample: { graph }, nodeTypes, wiringRules } = await guide("voicenet");
  const node = nodeTypes.find(n => n.type === "voicenet");
  assert.deepEqual(node.outputs, [{ name:"network", type:"text" }]);
  assert.deepEqual(node.textPorts, ["speaker","delivery","pace","pronunciations","cast"]);
  const group = withSettings(graph, { speaker:"clear", cast:"Pip = bright\nSol = deep" });
  assert.match(node.fields, /Pip = bright/);
  assert.match(node.fields, /kitNetwork\.voice\("Pip"\).*pip\.prepare\(line, \{ take: 2 \}\).*pip\.say\(line, \{ take: 2 \}\)/);
  assert.match(node.fields, /take 1 to 4 per line, default 1/);
  assert.match(info.fields, /voicenet\.network to game\.voice.*say\(line, \{ take: 2 \}\)/);
  assert.equal(errors(group), "");
  for (const cast of ["Pip = missing", "Pip = clear\nPIP = warm", "https://example.com", ["Pip = clear"]])
    assert.ok(errors(withSettings(graph, { cast })));
  assert.match(wiringRules.join(" "), /voicenet\.network.*game\.voice.*kitNetwork\.voice/);
  assert.ok(info.inputs.includes("voice"));
  const checked = assertGraphSafe(graph, { paid:true });
  assert.ok(canRenderFree(checked, priceGraph(checked, catalog)));
  for (const setting of [{ speaker:"https://example.com/voice" }, { pace:0 }, { delivery:"robot" }, { pronunciations:"Nyx" }])
    assert.ok(errors(withSettings(graph, setting)));
  const play = {
    nodes:[...graph.nodes, { id:"g", type:"game", fields:{ model:id, prompt:"Read the player's score", rounds:0 } }],
    links:[{ id:"say", from:{ node:"voice", port:"network" }, to:{ node:"g", port:"voice" } }],
  };
  assert.equal(errors(play), "");
  const priced = priceGraph(assertGraphSafe(play, { paid:true }), catalog);
  assert.deepEqual(priced.refusals, []);
  assert.equal(priced.items.length, 1);
  assert.equal(canRenderFree(play, priced), false);
  for (const voice of [null, "", " \uFEFF\t"]) {
    const checked = assertGraphSafe(withSettings(play, { voice }), { paid: true });
    assert.deepEqual(priceGraph(checked, catalog).requestLimits, priced.requestLimits);
  }
  assert.ok(errors(withSettings(play, { voice:"bright" })));
  for (const port of ["audio","game","mesh","image","vid1"]) {
    const bad = structuredClone(play);
    bad.links[0].to.port = port;
    assert.ok(errors(bad));
  }
  const fake = structuredClone(play);
  fake.nodes[0] = { id:"voice", type:"text", fields:{ text:"warm" } };
  fake.links[0].from.port = "text";
  assert.ok(errors(fake));
});

test("invalid saved Game voices stop local runs and hosted quotes before any request", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-game-voice-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const game = voice => ({
    nodes: [{ id: "g", type: "game", fields: { model: id, prompt: "Read the score", rounds: 0, voice } }],
    links: [],
  });
  await writeFile(join(dir, "invalid.json"), JSON.stringify(game([])));
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected request"); });
  const sale = createWorkflowSale({ catalogsFor: async () => assert.fail("unexpected catalog lookup") });
  for (const hosted of [false, true]) {
    const registry = await loadTools({ dirs: [dir], outDir: dir, hosted, apiKey: null, log() {} });
    if (hosted) assert.ok(!registry.listTools().some(tool => tool.name === "invalid"));
    else await assert.rejects(registry.priceSavedCall({ name: "invalid", arguments: {} }), /fields\.voice/);
    for (const voice of [[], [null], [""], {}, { toString: "3" }, [{ toString: "3" }], false, 0, "bright"]) {
      const args = { graph: game(voice) };
      const bound = priceGraph(args.graph, catalog);
      assert.equal(bound.refusals[0].code, "UNSAFE_FIELD");
      assert.deepEqual(bound.requestLimits, []);
      const { structuredContent: result } = await registry.callTool({ name: "price_noodle", arguments: args });
      assert.equal(result.pricing, null);
      assert.equal(result.thisServer.ok, false);
      assert.match(result.thisServer.refusals[0].message, /fields\.voice/);
      await assert.rejects(registry.prepareRunNoodle(args), /fields\.voice/);
      await assert.rejects(sale.prepare({ registry, name: "run_noodle", args }, { terms: TERMS.EXACT }), /fields\.voice/);
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("game dialogue uses a single free model input", async () => {
  const { minimalExample: { graph }, wiringRules } = await guide("lipsync3d");
  const live = withSettings({
    ...graph, nodes: [graph.nodes[0], graph.nodes.at(-1)], links: [graph.links[0]],
  }, { mode: "game" });
  assert.match(wiringRules.join(" "), /voicenet\.network.*game\.voice.*kitNetwork\.voice/);
  const checked = assertGraphSafe(live, { paid: true });
  const price = priceGraph(checked, catalog);
  assert.deepEqual(price.refusals, []);
  assert.deepEqual(price.items, []);
  assert.equal(canRenderFree(checked, price), true);
  assert.match(errors(withSettings(graph, { mode: "game" })), /recording|audio/i);
  assert.match(errors(withSettings(live, { mode: "recording" })), /voice|audio/i);
  assert.ok(errors(withSettings(live, { mode: "other" })));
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
    for (const [field, valid] of Object.entries({ mode: "recording", expression: "happy", blink: false, take: 1, strength: 0.75 })) {
      for (const value of [[], [valid], { toString: "3" }]) {
        assert.ok(errors(withSettings(graph, { [field]: value })), field);
      }
    }
  }
});
