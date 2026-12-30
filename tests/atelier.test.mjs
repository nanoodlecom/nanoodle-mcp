// Exercise real Patchling and quote guards with in-memory catalog and model responses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NODE_TYPES, Workflow } from "nanoodle";
import {
  authoringGuide, checkGraphSafety, guardPricedRequests, priceGraph, refusalsForQuote,
} from "../src/custom-workflow.mjs";
import { isFreeMediaGraph } from "../src/free-media.mjs";
import { guardCostReports, providerAttempts } from "../src/provider-costs.mjs";
import { chat, diff } from "./fixtures/patchling.mjs";

const model = "google/gemini-4-helium";
const catalog = { chat: [{ ...chat[0], id: model }] };
const prompt = "Try seed 17 and keep my colors 🏝️";
const step = (id, type, fields = {}) => ({ id, type, fields });
const edit = (target, fields = {}) => step("edit", "artdirector", { target, model, prompt, ...fields });
const graph = (nodes, links = []) => ({ v: 1, nodes, links });
const link = (a, port, b, input = port) => ({ from: { node: a.id, port }, to: { node: b.id, port: input } });
const wire = (a, out, b, input) => graph([a, b], [link(a, out, b, input)]);
const check = (g, inputs = {}) => checkGraphSafety(g, { paid: true, inputs });
const accepted = g => {
  const safety = check(g);
  assert.deepEqual(safety.refusals, []);
  return safety.workflowGraph;
};
function refused(g, pattern, inputs) {
  const { refusals } = check(g, inputs);
  assert.ok(refusals.some(r => pattern.test(r.message)), JSON.stringify({ g, refusals }));
}

const assets = {
  spellforge: { spell: "bloom", duration: 1.5 },
  livingworlds: { biome: "lagoon", village: 23 },
};
for (const [type, settings] of Object.entries(assets)) {
  test("Art Director edits a " + NODE_TYPES[type].title + " plan in one quoted text request", async () => {
    const source = edit(" " + type.toUpperCase() + " ", { plan: { ...settings, seed: 3, color: "#4242ff" } });
    const out = step("asset", type);
    const combined = accepted(wire(source, "plan", out));
    assert.equal(isFreeMediaGraph(combined), false);
    const runGraph = accepted(graph([source]));
    const pricing = priceGraph(runGraph, catalog);
    assert.deepEqual(refusalsForQuote(pricing), []);
    assert.deepEqual(priceGraph(combined, catalog).requestLimits, pricing.requestLimits);
    assert.equal(pricing.requestLimits.length, 1);
    const [limit] = pricing.requestLimits;
    assert.equal(limit.target, type);
    assert.equal(limit.stage, "artdirector");
    assert.equal(limit.images, false);
    assert.equal(limit.limit, 4096);
    assert.equal(limit.inputTokens, 4096 + Buffer.byteLength(prompt));
    assert.equal(limit.usd, pricing.estimatedCostUsd);
    assert.ok(pricing.items[0].basis.includes(NODE_TYPES[type].title));
    const calls = [];
    const fetch = guardPricedRequests(async (_url, init) => {
      calls.push(JSON.parse(init.body));
      const content = diff("design.json", '  "seed": 3,', '  "seed": 17,');
      return Response.json({ choices: [{ message: { content } }], cost: 0.0001 });
    }, pricing.requestLimits);
    const wf = new Workflow(pricing.boundGraph, { apiKey: "fixture", catalog, fetch, quiet: true });
    const run = await guardCostReports(wf).run();
    assert.equal(calls.length, 1);
    const [body] = calls;
    assert.equal(body.model, model);
    assert.equal(body.max_tokens, limit.limit);
    assert.equal(body.temperature, 0);
    assert.equal(body.reasoning_effort, "low");
    assert.ok(!body.stream);
    assert.deepEqual(body.messages.map(m => m.role), ["system", "user"]);
    const brief = body.messages.map(m => m.content).join("\n");
    assert.ok(brief.includes(prompt) && brief.includes(NODE_TYPES[type].title));
    assert.match(brief, /design\.json/);
    assert.doesNotMatch(brief, /data:|image_url/);
    assert.ok(Buffer.byteLength(brief) <= limit.inputBytes);
    const plan = JSON.parse(run.nodes.edit.out.plan);
    assert.deepEqual(plan, { ...plan, ...settings, seed: 17, color: "#4242ff" });
    assert.equal(providerAttempts(run.nodes.edit).length, 1);
    assert.equal(providerAttempts(run.nodes.edit)[0].usd, 0.0001);
  });

  test(type + " accepts only one palette picture and compatible settings", () => {
    const out = step("asset", type);
    const one = step("one", "qr", { text: "dots", look: "plain" });
    const two = { ...one, id: "two" };
    accepted(wire(one, "image", out));
    refused(graph([one, two, out], [link(one, "image", out), link(two, "image", out)]), /one palette|wire|connect/i);
    refused(wire(step("photo", "image"), "images", out, "image"), /one palette|picture|image/i);
    refused(wire(step("bad", "text", { text: "test" }), "text", out, "image"), /image|picture/i);
    for (const fields of [{ seed: 10000 }, { seed: 1.2 }, { color: "red" }, { plan: { seed: "1" } },
      { plan: { model: "bad" } }, { plan: '{"seed":2,"seed":7}' }]) {
      refused(graph([step("bad", type, fields)]), /seed|color|JSON/);
    }
    const input = { ...step("source", "text", { text: "7" }), name: "source" };
    accepted(wire(input, "text", out, "seed"));
    refused(wire(input, "text", out, "seed"), /seed/, { source: "-1" });
    accepted(wire(out, "plan", edit(type)));
    const other = Object.keys(assets).find(t => t !== type);
    refused(wire(out, "plan", edit(other)), /matching/);
    refused(wire(edit(other), "plan", out), /matching/);
    refused(wire(out, "plan", step("other", other)), /matching/);
    refused(wire(edit(type), "plan", out, "seed"), /plan input/);
  });
}

test("Art Director defaults to Spell Forge and rejects incompatible targets and inputs before billing", () => {
  const world = step("isle", "livingworlds");
  const director = edit();
  const pricing = priceGraph(accepted(graph([director])), catalog);
  assert.equal(pricing.requestLimits[0].target, "spellforge");
  accepted(wire(director, "plan", step("gate", "spellforge")));
  refused(wire(director, "plan", world), /matching/);
  const source = step("source", "text", { text: "spellforge" });
  for (const key of ["target", "model", "maxTokens"]) refused(wire(source, "text", director, key), /wire|target|input/i);
  for (const key of ["prompt", "plan"]) refused(wire(world, "model", director, key), /text|media/);
  refused(wire(director, "plan", { ...edit("livingworlds"), id: "more" }), /matching/);
  refused(graph([edit("spellforge", { plan: { village: 15 } })]), /JSON/);
  refused(graph([edit("livingworlds", { model: {} })]), /model/);
  for (const target of ["", null, " ", "draw2d", "build3d", [], false, 0, {}]) {
    const g = graph([edit(target)]);
    refused(g, /Choose Spell Forge or Living Worlds\./);
    const p = priceGraph(g, catalog);
    assert.equal(p.unpriced.length, 1);
    assert.deepEqual(p.requestLimits, []);
    assert.deepEqual(priceGraph(p.boundGraph, catalog).requestLimits, []);
  }
});

test("Art Director discovery offers a priceable Helium example or a catalog fallback", () => {
  const guide = options => authoringGuide({ nodeType: "artdirector", ...options }).structured;
  for (const [options, expected] of [[{ formatOnly: true }, model], [{ catalogs: { chat } }, chat[0].id],
    [{ catalogs: { chat: [...chat, ...catalog.chat] }, limit: 1 }, model]]) {
    const { nodeTypes, minimalExample } = guide(options);
    const info = nodeTypes.find(n => n.type === "artdirector");
    assert.deepEqual(info.textPorts, ["prompt", "plan"]);
    const target = info.settings.find(s => s.field === "target");
    assert.equal(target.def, "spellforge");
    assert.deepEqual(target.options, ["spellforge", "livingworlds"]);
    assert.deepEqual(info.outputs, [{ name: "plan", type: "text" }]);
    const g = accepted(minimalExample.graph);
    assert.equal(g.nodes[0].fields.model, expected);
    assert.equal(g.nodes[1].type, g.nodes[0].fields.target);
    assert.equal(priceGraph(g, options.catalogs || catalog).requestLimits[0].model, expected);
  }
});

test("Build 3D gives characters an explicit paid build, separate from the two free asset examples", () => {
  const guide = nodeType => authoringGuide({ nodeType, catalogs: catalog }).structured.minimalExample.graph;
  const character = accepted(guide("build3d"));
  assert.equal(character.nodes.length, 1);
  const [node] = character.nodes;
  assert.equal(node.type, "build3d");
  assert.match(node.fields.prompt, /character/);
  assert.equal(node.fields.rounds, 0);
  assert.equal(isFreeMediaGraph(character), false);
  const price = priceGraph(character, catalog);
  assert.deepEqual(refusalsForQuote(price), []);
  assert.deepEqual(price.requestLimits.map(l => l.model), [model]);
  assert.ok(price.estimatedCostUsd > 0);
  const game = step("stage", "game", { model, rounds: 0, prompt: "Let the player steer the courier." });
  const combined = priceGraph(accepted(wire(node, "model", game, "mesh")), catalog);
  assert.deepEqual(refusalsForQuote(combined), []);
  assert.deepEqual(combined.requestLimits.map(l => l.nodeId), [node.id, game.id]);
  for (const type of Object.keys(assets)) {
    const local = accepted(guide(type));
    assert.deepEqual(local.nodes.map(n => n.type), [type]);
    assert.equal(isFreeMediaGraph(local), true);
    assert.deepEqual(priceGraph(local, catalog).requestLimits, []);
  }
});

test("a paid Art Director quote covers one bounded text-only call, including a wired brief", async () => {
  const brief = { ...step("idea", "text"), name: "Idea" };
  const graph = wire(brief, "text", edit("livingworlds", { prompt: "", maxTokens: 200 }), "prompt");
  const inputs = { Idea: "Grow a riverside village 🌱" };
  const safe = check(graph, inputs);
  assert.deepEqual(safe.refusals, []);
  const pricing = priceGraph(safe.workflowGraph, catalog, { inputs });
  const [limit] = pricing.requestLimits;
  assert.equal(limit.limit, 200);
  assert.equal(limit.inputTokens, 4096 + Buffer.byteLength(inputs.Idea));
  const calls = [];
  const fetch = guardPricedRequests(async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({});
  }, pricing.requestLimits);
  const send = (content, opts) => fetch("https://fixture.invalid/api/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model, messages: [{ role: "system", content: "" }, { role: "user", content }], ...opts }),
  });
  const excess = { code: "REQUEST_EXCEEDS_QUOTE" };
  await assert.rejects(send("x".repeat(limit.inputBytes + 1)), excess);
  await assert.rejects(send([{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]), excess);
  await assert.rejects(send(inputs.Idea, { max_tokens: 201 }), excess);
  assert.equal(calls.length, 0);
  await send(inputs.Idea);
  assert.equal(calls[0].max_tokens, 200);
  await assert.rejects(send(inputs.Idea), excess);
  assert.equal(calls.length, 1);
});

test("a caller can replace a starting plan and chain two matching design edits", () => {
  const source = { ...step("source", "text", { text: '{"color":"red"}' }), name: "Starting plan" };
  const asset = edit("spellforge");
  const start = wire(source, "text", asset, "plan");
  refused(start, /color/);
  assert.deepEqual(check(start, { "Starting plan": '{"intensity":80}' }).refusals, []);
  const second = { ...asset, id: "again" };
  const replay = accepted(wire(asset, "plan", second));
  assert.deepEqual(priceGraph(replay, catalog).requestLimits.map(l => l.nodeId), ["edit", "again"]);
  refused(graph([edit("spellforge", { plan: { model: "data" } })]), /JSON/);
  refused(graph([edit("spellforge", { prompt: "Use blob:palette" })]), /Art Director|text brief/);
  refused(graph([edit("spellforge", { rounds: 2 })]), /rounds/);
  refused(graph([edit("spellforge", { maxTokens: -1 })]), /maxTokens/);
});

test("hosted plan wires cannot mix motion and asset settings", () => {
  const animation = step("film", "animate2d");
  const motion = step("motion", "motiondirector", { model, prompt: "Drift slowly" });
  for (const design of [edit("spellforge"), step("spell", "spellforge")]) {
    refused(wire(motion, "text", design, "plan"), /matching/);
    refused(wire(design, "plan", motion), /matching/);
    refused(wire(design, "plan", animation), /matching/);
  }
  const spell = step("spell", "spellforge");
  accepted(graph([spell, animation], [link(spell, "sheet", animation, "image"), link(spell, "layout", animation)]));
});
