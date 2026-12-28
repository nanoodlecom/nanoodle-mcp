// The actual Director and Patchling run against an in-memory catalog and a
// deterministic diff. No browser, external provider, payment or wallet.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Workflow } from "nanoodle";
import {
  checkGraphSafety, guardPricedRequests, priceGraph, refusalsForQuote,
} from "../src/custom-workflow.mjs";
import { guardCostReports, providerAttempts } from "../src/provider-costs.mjs";
import { computePrice } from "../src/tools.mjs";
import { BUILDER, chat, diff } from "./fixtures/patchling.mjs";

const catalog = { chat: chat.filter(row => row.id === BUILDER) };
const direction = "Make the change gently 🌙";
const director = (target, plan, id = "edit") => ({
  id, type: "motiondirector", name: id, fields: { model: BUILDER, prompt: direction, target, plan },
});
const graph = (...nodes) => ({ v: 1, nodes, links: [] });
const wired = (source, end, port = "plan") => ({
  ...graph(source, end),
  links: [{ from: { node: source.id, port: "text" }, to: { node: end.id, port } }],
});
const safety = (g, inputs) => checkGraphSafety(g, { inputs, paid: true });
const quote = (g, inputs = {}) => computePrice({ graph: g, inputs }, {
  baseUrl: "https://fixture.invalid", paid: true, hosted: true, requireFreshCatalogs: true, catalogMaxAgeMs: 0,
  fetch: async (url, init) => {
    assert.equal(init?.method || "GET", "GET");
    assert.match(String(url), /\/api\/v1\/models\?detailed=true$/);
    return Response.json({ data: catalog.chat });
  },
});

const targets = {
  particlemorph: {
    title: "Particle morph", plan: { scatter: 62, hold: 4 },
    answer: diff("motion.json", '  "scatter": 62,', '  "scatter": 120,'),
    expected: { scatter: 120, duration: 8, playback: "loop", hold: 4, seed: 1 },
  },
  inktransition: {
    title: "Ink transition", plan: { direction: "down", playback: "once" },
    answer: diff("motion.json", '  "direction": "down",', '  "direction": "center",'),
    expected: { detail: 74, direction: "center", duration: 8, playback: "once", hold: 6, seed: 42 },
  },
};

for (const [target, { title, plan, answer, expected }] of Object.entries(targets)) {
  test("Motion Director quotes and applies one " + title + " diff with the correct plan and prompt", async () => {
    const input = director(" " + target.toUpperCase() + " ", plan);
    input.fields.prompt = "Saved direction";
    const computed = await quote(graph(input), { edit: direction });
    assert.deepEqual(computed.safety.refusals, []);
    const { pricing } = computed;
    assert.deepEqual(refusalsForQuote(pricing), []);
    assert.equal(pricing.boundGraph.nodes[0].fields.target, target);
    assert.ok(pricing.items[0].basis.includes(title));
    assert.equal(pricing.requestLimits.length, 1);
    const [limit] = pricing.requestLimits;
    assert.equal(limit.target, target);
    assert.equal(limit.limit, 4096);
    assert.equal(limit.inputTokens, 4096 + Buffer.byteLength(direction));
    assert.equal(limit.usd, pricing.estimatedCostUsd);
    assert.equal(limit.images, false);
    const calls = [];
    const fetch = guardPricedRequests(async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: answer } }], cost: 0.0001 });
    }, pricing.requestLimits);
    const wf = new Workflow(pricing.boundGraph, { apiKey: "fixture", catalog, fetch, quiet: true });
    const run = await guardCostReports(wf).run({ edit: direction });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, BUILDER);
    assert.equal(calls[0].max_tokens, limit.limit);
    assert.equal(calls[0].temperature, 0);
    assert.deepEqual(calls[0].messages.map(m => m.role), ["system", "user"]);
    const brief = calls[0].messages.map(m => m.content).join("\n");
    assert.ok(brief.includes(title));
    assert.ok(brief.includes(direction));
    assert.doesNotMatch(brief, /Saved direction/);
    assert.ok(brief.includes("motion.json"));
    assert.ok(Buffer.byteLength(brief) <= limit.inputBytes);
    assert.deepEqual(JSON.parse(run.nodes.edit.out.text), expected);
    assert.equal(providerAttempts(run.nodes.edit).length, 1);
    assert.equal(providerAttempts(run.nodes.edit)[0].usd, 0.0001);
  });

  test(title + " feeds its hosted renderer without adding a second model request", () => {
    const editor = director(target, plan);
    const render = { id: "movie", type: "transitionimage", fields: { effect: target } };
    const both = wired(editor, render);
    const wf = new Workflow(both, { quiet: true });
    assert.deepEqual(wf.loadWarnings, []);
    assert.ok(wf.outputs.some(o => o.nodeId === "movie"));
    const checked = safety(both);
    assert.deepEqual(checked.refusals, []);
    const pricing = priceGraph(checked.workflowGraph, catalog);
    assert.deepEqual(refusalsForQuote(pricing), []);
    assert.deepEqual(pricing.requestLimits.map(r => r.target), [target]);
    assert.equal(pricing.estimatedCostUsd, priceGraph(graph(editor), catalog).estimatedCostUsd);

    const other = Object.keys(targets).find(effect => effect !== target);
    const mismatch = safety(wired(editor, { ...render, fields: { effect: other } }));
    const refusal = mismatch.refusals.find(r => r.nodeId === "movie");
    assert.equal(refusal?.code, "CANNOT_RUN");
    assert.match(refusal.message, /matching animation/);
  });
}

test("Director target is fixed before pricing. The default stays Animate 2D and target wires are refused", async () => {
  for (const target of [undefined, "animate2d", " ANIMATE2D "]) {
    const g = graph(director(target, "orbit"));
    assert.equal(safety(g).ok, true);
    const p = priceGraph(g, catalog);
    assert.equal(p.requestLimits[0].target, "animate2d");
    assert.equal(p.requestLimits[0].inputTokens, 16384 + Buffer.byteLength(direction));
  }
  const overridden = await quote(graph(director("particlemorph")), { target: "inktransition" });
  assert.ok(overridden.safety.refusals.some(r => r.code === "BAD_INPUTS" && /target/.test(r.message)));
  const pick = { id: "source", type: "text", fields: { text: "inktransition" } };
  const check = safety(wired(pick, director("particlemorph"), "target"));
  assert.ok(check.refusals.some(r => r.code === "UNSAFE_WIRING" && /target/.test(r.message)));
});

test("an explicit invalid target never defaults to a priced Animate 2D edit", async () => {
  for (const target of [null, "", " \t", false, 0, "bad", ["inktransition"], ["particlemorph"], ["animate2d"],
    { type: "inktransition" }, new String("animate2d"), new Number(1), new Boolean(false)]) {
    const g = graph(director(target));
    const check = await quote(g);
    assert.equal(check.safety.ok, false);
    const [problem] = check.safety.refusals;
    assert.equal(problem.nodeId, "edit");
    assert.equal(problem.code, "CANNOT_RUN");
    assert.match(problem.message, /fields\.target/);
    assert.equal(check.pricing, null);

    // A saved workflow can also go directly through binding and pricing.
    const priced = priceGraph(g, catalog);
    for (const p of [priced, priceGraph(priced.boundGraph, catalog), priceGraph(g, {})]) {
      assert.deepEqual(p.requestLimits, []);
      assert.equal(refusalsForQuote(p)[0].code, "UNPRICED_NODE");
    }
  }
});

test("the director refuses invalid or mismatched transition plans before a hosted quote", async () => {
  for (const [target, plan] of [
    ["particlemorph", { detail: 2 }], ["particlemorph", { scatter: 151 }], ["particlemorph", "drift"],
    ["inktransition", { scatter: 3 }], ["inktransition", { direction: "clockwise" }], ["inktransition", { hold: 41 }],
    ["inktransition", { duration: "2" }], ["inktransition", { seed: 1.2 }], ["animate2d", { duration: 6 }],
  ]) {
    const result = await quote(graph(director(target, plan)));
    assert.equal(result.safety.ok, false, JSON.stringify(plan));
    assert.equal(result.safety.refusals[0].code, "CANNOT_RUN");
  }
  const all = ["animate2d", ...Object.keys(targets)];
  for (const from of all) {
    for (const to of all) {
      const pair = wired(director(from, {}, "start"), director(to));
      if (from === to) assert.equal(safety(pair).ok, true);
      else assert.match((await quote(pair)).safety.refusals[0].message, /matching animation/);
    }
  }
});

test("the caller can replace a wired transition plan, and a prior Director's output is bounded downstream", () => {
  const source = { id: "source", type: "text", name: "Settings", fields: { text: '{"path":"orbit"}' } };
  const g = wired(source, director("inktransition"));
  assert.equal(safety(g).ok, false);
  assert.equal(safety(g, { Settings: '{"detail":20}' }).ok, true);
  assert.equal(safety(g, { Settings: '{"detail":"20"}' }).ok, false);
  const first = director("particlemorph", {}, "first");
  const second = director("inktransition", {}, "second");
  delete second.fields.prompt;
  const p = priceGraph(wired(first, second, "prompt"), catalog);
  assert.equal(p.requestLimits[1].inputTokens, 4096 + 512);
});
