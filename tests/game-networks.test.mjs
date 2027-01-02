import assert from "node:assert/strict";
import { test } from "node:test";
import { Workflow } from "nanoodle";
import { assertGraphSafe, checkGraphSafety, priceGraph, refusalsForQuote } from "../src/custom-workflow.mjs";
import { canRenderFree } from "../src/free-media.mjs";
import { noodleGuide } from "../src/tools.mjs";

const node = (id, type, fields = {}) => ({ id, type, fields });
const graph = (nodes, links = []) => ({ v: 1, nodes, links });
const wire = (node, port, step, input) => ({ from: { node, port }, to: { node: step, port: input } });
const kinds = { collision: ["rubber", "stone", "gel"], effects: ["sparks", "dust", "bloom"], steering: ["seek", "orbit", "evade"] };
const check = (g, inputs = {}) => checkGraphSafety(g, { paid: true, inputs });
const model = "fixture/maker";
const make = node("play", "game", { model, rounds: 0, prompt: "Bounce off a bumper and collect a pearl." });
const fetch = () => assert.fail("no model or media request expected");

test("a hosted quote cannot reserve a Game call with a trained network or a Train Network sibling", () => {
  const train = node("learn", "trainnet", { model, prompt: "Draw waves", training: "quick" });
  const saved = node("t", "text", { text: "{}" });
  const chat = [{ id: model, context_length: 131072, max_output_tokens: 65536, pricing: { prompt: .1, completion: .2 } }];
  for (const [g, code] of [
    [graph([train, make]), "NODE_NOT_ALLOWED"],
    [graph([train, make], [wire("learn", "network", "play", "trained")]), "NODE_NOT_ALLOWED"],
    [graph([saved, make], [wire("t", "text", "play", "trained99")]), "UNSAFE_WIRING"],
    [graph([node("play", "game", { ...make.fields, trained: "{}" })]), "UNSAFE_FIELD"],
    [graph([node("play", "game", { ...make.fields, trained3: [] })]), "UNSAFE_FIELD"],
  ]) {
    assert.equal(check(g).refusals[0].code, code);
    const quote = priceGraph(g, { chat });
    assert.ok(quote.refusals.some(r => r.code === code));
    assert.deepEqual(quote.requestLimits, []);
    assert.equal(canRenderFree(g), false);
  }
});

test("each network guide supplies a free, runnable recipe without fetching a model catalog", async () => {
  for (const [kind, options] of Object.entries(kinds)) {
    const type = kind + "net";
    const r = await noodleGuide({ node_type: type, format_only: true }, { fetch });
    const { nodeTypes, minimalExample, wiringRules } = r.structuredContent;
    const step = nodeTypes.find(n => n.type === type);
    assert.ok(step.allowed);
    assert.deepEqual(step.textPorts, ["style", "strength", "seed"]);
    assert.deepEqual(step.outputs, [{ name: "network", type: "text" }]);
    assert.deepEqual(step.settings.find(s => s.field === "style").options, options);
    assert.ok(step.fields.includes("game." + kind));
    assert.ok(wiringRules.join(" ").includes(type + ".network to game." + kind));
    const g = assertGraphSafe(minimalExample.graph, { paid: true });
    const quote = priceGraph(g, {});
    assert.equal(canRenderFree(g, quote), true);
    const run = await new Workflow(quote.boundGraph, { quiet: true, fetch }).run();
    assert.deepEqual(JSON.parse(run.nodes[kind].out.network), { version: 1, kind, style: options[0], strength: 70, seed: 1 });
  }
});

test("Game accepts all supported network combinations, with one paid build and no per-recipe charge", () => {
  const catalog = { chat: [{ id: model, context_length: 131072, max_output_tokens: 65536, pricing: { prompt: .1, completion: .2, request: .001 } }] };
  const base = priceGraph(assertGraphSafe(graph([make]), { paid: true }), catalog);
  const roles = [...Object.keys(kinds), "voice"];
  for (let mask = 1; mask < 2 ** roles.length; mask++) {
    const on = roles.filter((_, i) => mask & (1 << i));
    const g = graph([...on.map(k => node(k, k + "net")), make], on.map(k => wire(k, "network", "play", k)));
    const safe = assertGraphSafe(g, { paid: true });
    const quote = priceGraph(safe, catalog);
    assert.deepEqual(refusalsForQuote(quote), []);
    assert.deepEqual(quote.requestLimits, base.requestLimits);
    assert.equal(quote.requestLimits.length, 1);
    assert.equal(canRenderFree(safe, quote), false);
  }
});

test("a Game recipe must come from one matching Network output", () => {
  const a = node("a", "effectsnet"), b = node("b", "effectsnet");
  for (const bad of [
    graph([a, make], [wire("a", "network", "play", "collision")]),
    graph([node("t", "text", { text: "{}" }), make], [wire("t", "text", "play", "steering")]),
    graph([a, b, make], [wire("a", "network", "play", "effects"), wire("b", "network", "play", "effects")]),
    graph([{ ...make, fields: { ...make.fields, effects: "{}" } }]),
  ]) assert.equal(check(bad).ok, false, JSON.stringify(bad.links));
});

test("a voice can accompany every behavior but cannot replace its recipe", () => {
  const names = Object.keys(kinds);
  const nodes = [...names.map(k => node(k, k + "net")), node("v", "voicenet"), make];
  const links = names.map(k => wire(k, "network", "play", k));
  const withVoice = graph(nodes, [...links, wire("v", "network", "play", "voice")]);
  assert.equal(check(withVoice).ok, true);
  for (const k of names) {
    assert.equal(check(graph(nodes, [wire("v", "network", "play", k)])).ok, false);
    assert.equal(check(graph(nodes, [wire(k, "network", "play", "voice")])).ok, false);
  }
  const catalog = { chat: [{ id: model, context_length: 131072, max_output_tokens: 65536, pricing: { prompt: .1, completion: .2, request: .001 } }] };
  const quote = g => priceGraph(assertGraphSafe(g, { paid: true }), catalog);
  assert.deepEqual(quote(withVoice).requestLimits, quote(graph([make])).requestLimits);
});

test("reject invalid known settings before a paid run and respect a caller's text wire", async () => {
  const step = node("hit", "collisionnet", { style: "stone", seed: 9999, strength: 100 });
  for (const fields of [{ style: "sparks" }, { seed: 10000 }, { strength: 1.7 }, { strength: -1 }]) {
    const g = graph([{ ...step, fields }, make], [wire("hit", "network", "play", "collision")]);
    assert.ok(check(g).refusals.some(r => r.nodeId === "hit" && r.code === "CANNOT_RUN"));
  }
  const input = { ...node("t", "text", { text: "" }), name: "Force" };
  const g = graph([input, step], [wire("t", "text", "hit", "strength")]);
  assert.equal(check(g, { Force: "101" }).ok, false);
  assert.deepEqual(check(g, { Force: "0" }).refusals, []);
  const quote = priceGraph(check(g).workflowGraph, {}, { inputs: { Force: "0" } });
  const run = await new Workflow(quote.boundGraph, { quiet: true, fetch }).run({ Force: "0" });
  assert.equal(JSON.parse(run.nodes.hit.out.network).strength, 0);
});
