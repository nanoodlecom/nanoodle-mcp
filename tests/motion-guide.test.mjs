// Local film settings and the Motion Director targets available over MCP.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NODE_TYPES, SETTING_SPECS } from "nanoodle";
import { authoringGuide, checkGraphSafety } from "../src/custom-workflow.mjs";
import { CHIP_KINDS, LOCAL_MEDIA_STEPS, callsNanoGpt, loadTools, noodleGuide } from "../src/tools.mjs";
import { chat, modelFreeFilm } from "./fixtures/motion.mjs";

const transitions = ["particlemorph", "inktransition"];
const types = ["animate2d", "particles", "transitionimage", "transitionvideo"];

test("noodle_guide exposes local film settings without reading a catalog", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected catalog lookup"); });
  const options = { fetch };
  const registry = await loadTools({ dirs: [], outDir: import.meta.dirname, apiKey: null, log() {} });
  assert.match(registry.listTools().find(t => t.name === "run_noodle").description, /Local steps alone use no model credit/);
  assert.match(registry.listTools().find(t => t.name === "price_noodle").description, /check thisServer\.ok/);
  const schema = registry.listTools().find(tool => tool.name === "noodle_guide").inputSchema;
  const all = await noodleGuide({ format_only: true }, options);
  assert.equal(all.structuredContent.nodeTypes.length, 56);
  assert.deepEqual(all.structuredContent.nodeTypes.map(n => n.type), Object.keys(NODE_TYPES));
  for (const alias of transitions) {
    assert.ok(!schema.properties.node_type.enum.includes(alias));
    assert.ok(!all.structuredContent.nodeTypes.some(node => node.type === alias));
  }
  for (const type of types) {
    assert.equal(CHIP_KINDS[type], "video");
    assert.ok(LOCAL_MEDIA_STEPS.includes(type));
    assert.equal(callsNanoGpt({ nodes: [{ type }] }), false);
    assert.ok(schema.properties.node_type.enum.includes(type));
    const guide = await noodleGuide({ node_type: type }, options);
    const item = guide.structuredContent.nodeTypes.find(node => node.type === type);
    assert.deepEqual(item, all.structuredContent.nodeTypes.find(node => node.type === type));
    assert.deepEqual(guide.structuredContent.models, []);
    assert.match(guide.content[0].text, new RegExp(type + " runs on the server or locally without a model catalog"));
    assert.equal(guide.content[0].text.split("\n").filter(line => line.startsWith(`- ${type} (`)).length, 1);
    assert.ok(guide.content[0].text.includes(item.fields));
    assert.deepEqual(item.settings, SETTING_SPECS[type].map(({ f, ...rest }) => ({ field: f, ...rest })));
    assert.deepEqual(item.inputs, NODE_TYPES[type].inputs);
    assert.equal(item.mediaPorts, item.inputs.join(", "));
    assert.deepEqual(item.outputs, [{ name: "video", type: "video" }]);
    assert.ok(item.textPorts.includes("effect"));
    assert.ok(item.keyFields.includes("duration"));
    assert.equal(item.exampleUrl, undefined, "the Slice 3D example is for a different kind of sheet");
    if (type === "animate2d") {
      for (const port of ["plan", "layout", "clip", "path", "size", "travel"]) assert.ok(item.textPorts.includes(port), port);
      const path = item.settings.find(s => s.field === "path");
      assert.equal(path.def, "drift");
      assert.equal(path.unlessSet, undefined, "a partial plan can still use the saved path");
      for (const [field, def, min, max] of [["size", "42", 1, 100], ["travel", "18", 0, 45]]) {
        const setting = item.settings.find(s => s.field === field);
        assert.equal(setting.kind, "number");
        assert.deepEqual([setting.def, setting.min, setting.max], [def, min, max]);
      }
      assert.match(item.fields, /partial plan.*"size":65.*keeps path and travel/);
      assert.match(item.fields, /draw2d\.sheet.*draw2d\.layout/);
      assert.match(item.fields, /motiondirector\.text.*plan/);
    } else if (type === "particles") {
      for (const scene of item.settings.find(s => s.field === "effect").options) assert.ok(item.fields.includes(scene), scene);
    } else if (type === "transitionvideo") {
      assert.deepEqual(item.inputs, ["video", "video2"]);
      const effects = item.settings.find(s => s.field === "effect");
      assert.equal(effects.def, "crossfade");
      assert.deepEqual(effects.options, ["crossfade", "wipeleft", "wiperight", "wipeup", "wipedown"]);
      for (const effect of effects.options) assert.ok(item.fields.includes(effect));
      assert.equal(item.settings.find(s => s.field === "duration").def, "1");
    } else {
      assert.deepEqual(item.inputs, ["image", "image2"]);
      const effects = item.settings.find(s => s.field === "effect");
      assert.equal(effects.def, "particlemorph");
      assert.deepEqual(effects.options, transitions);
      const specific = ["mode", "word", "scatter", "morphFit", "direction", "detail", "fit"];
      for (const port of ["plan", "playback", "hold", "seed", ...specific]) {
        assert.ok(item.keyFields.includes(port), type + "." + port);
        assert.ok(item.textPorts.includes(port), type + "." + port);
      }
      for (const target of transitions) assert.ok(item.fields.includes("motiondirector.text with target " + target + " to plan"));
      assert.ok(item.fields.includes("image2"));
      const framing = item.settings.find(s => s.field === "morphFit");
      assert.equal(framing.def, "original");
      assert.equal(framing.needs, "image2");
      assert.deepEqual(framing.options, ["auto", "original"]);
      assert.match(item.fields, /image2.*morphFit to auto.*transparent margins.*original/);
      const fit = item.settings.find(s => s.field === "fit");
      assert.equal(fit.def, "cover");
      assert.deepEqual(fit.options, ["cover", "contain"]);
      assert.equal(item.settings.find(s => s.field === "duration").def, "8");
      assert.deepEqual(item.settings.find(s => s.field === "playback").options, ["loop", "once"]);
    }
    assert.equal(item.allowed, true);
    const graph = modelFreeFilm(type);
    assert.deepEqual(checkGraphSafety(graph, { paid: true }).refusals, []);
    const { structuredContent } = await registry.callTool({ name: "price_noodle", arguments: { graph } });
    assert.equal(structuredContent.thisServer.ok, true);
    assert.equal(structuredContent.free, true);
    assert.equal(structuredContent.pricing.safety.ok, true);
    assert.equal(structuredContent.pricing.estimatedCost.usd, "0");
    assert.equal(structuredContent.pricing.deposit.usd, "0");
    await assert.rejects(noodleGuide({ node_type: type, kind: "video" }, options), e => e.mcpCode === -32602);
  }
  await assert.rejects(noodleGuide({ node_type: "unknown-node" }, options), e => e.mcpCode === -32602);
  assert.equal(fetch.mock.callCount(), 0);
});

test("Motion Director lists three fixed targets, their matching plan wires and eligible chat models", async () => {
  const guide = await noodleGuide({ node_type: "motiondirector", format_only: true }, {
    fetch: async () => assert.fail("format_only requested a catalog"),
  });
  const director = guide.structuredContent.nodeTypes.find(n => n.type === "motiondirector");
  assert.equal(director.allowed, true);
  assert.deepEqual(director.textPorts, ["prompt", "plan"]);
  assert.ok(director.keyFields.includes("target"));
  assert.deepEqual(director.outputs, [{ name: "text", type: "text" }]);
  const target = director.settings.find(s => s.field === "target");
  assert.equal(target.def, "animate2d");
  assert.deepEqual(target.options, ["animate2d", ...transitions]);
  for (const type of target.options) assert.ok(director.fields.includes(type));
  assert.match(director.fields, /motiondirector\.text to plan/);
  assert.match(director.fields, /Omit target for Animate 2D.*Null and blank targets are invalid/);
  const { models } = authoringGuide({ nodeType: "motiondirector", catalogs: { chat } }).structured;
  assert.ok(models.length);
  for (const model of models) assert.deepEqual(model.nodeTypes, ["motiondirector"]);
});
