// Hosted policy and pricing only. No browser, provider, wallet or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Workflow } from "nanoodle";
import {
  applyInputs, authoringGuide, checkGraphSafety, guardPricedRequests, priceGraph, pricedLines, refusalsForQuote,
} from "../src/custom-workflow.mjs";
import { keyedInputs } from "../src/workflow-inputs.mjs";

const MODEL = "fixture/maker";
const REPAIR = "tencent/hy4-flash";
const row = (id, extra = {}) => ({
  id, context_length: 131072, max_output_tokens: 65536, capabilities: { vision: true },
  pricing: { prompt: 0.1, completion: 0.2, request: 0.001 }, ...extra,
});
const catalog = { chat: [row(MODEL), row(REPAIR)] };
const node = (type, fields = {}, id = "n") => ({ id, type, fields: { model: MODEL, prompt: "A paper town", ...fields } });
const one = (type, fields) => ({ nodes: [node(type, fields)], links: [] });
const connect = (from, out, to, port) => ({
  nodes: [{ ...from, id: "start" }, { ...to, id: "end" }],
  links: [{ from: { node: "start", port: out }, to: { node: "end", port } }],
});
const check = (graph, inputs) => checkGraphSafety(graph, { inputs, paid: true });
function quote(graph, rows = catalog, inputs = {}) {
  const checked = check(graph, inputs);
  assert.deepEqual(checked.refusals, []);
  return priceGraph(checked.workflowGraph, rows, { inputs });
}
const chat = "https://fixture.invalid/api/v1/chat/completions";
const post = (body, headers) => ({ method: "POST", body: JSON.stringify(body), headers });
const messages = (content = "make it move") => [{ role: "system", content: "build" }, { role: "user", content }];
const rejected = { code: "REQUEST_EXCEEDS_QUOTE" };

for (const [type, rounds, defaultOutput] of [
  ["game", 3, 32768], ["draw2d", 2, 12288], ["build3d", 2, 12288], ["motiondirector", 0, 4096],
]) {
  test(type + " advertises its ports and reserves the cost of each possible call", () => {
    const guide = authoringGuide({ catalogs: catalog, nodeType: type }).structured;
    const info = guide.nodeTypes.find(t => t.type === type);
    assert.equal(info.allowed, true);
    assert.ok(info.settings.some(s => s.field === "maxTokens"));
    assert.ok(guide.models.some(m => m.id === MODEL && m.nodeTypes.includes(type)));
    const p = quote(one(type));
    assert.deepEqual(refusalsForQuote(p), []);
    assert.equal(p.items.length, 1);
    assert.equal(p.boundGraph.nodes[0].fields.maxTokens, defaultOutput);
    assert.equal(pricedLines(p).lines[0].fixed, false);
    assert.equal(p.requestLimits.length, 1 + 2 * rounds);
    const main = p.requestLimits.filter(l => l.model === MODEL), repair = p.requestLimits.filter(l => l.model === REPAIR);
    assert.equal(main.length, 1 + rounds);
    assert.equal(repair.length, rounds);
    assert.ok(main.every(l => l.limit === defaultOutput));
    assert.ok(repair.every(l => l.limit === 8192));
    for (const l of p.requestLimits) {
      assert.equal(l.endpoint, "chat");
      assert.equal(l.nodeId, "n");
      assert.equal(l.usd, (l.inputTokens * 0.1 + l.limit * 0.2) / 1e6 + 0.001);
      if (l.images) assert.equal(l.inputTokens, 131072);
    }
    const sum = p.requestLimits.reduce((total, l) => total + l.usd, 0);
    assert.ok(Math.abs(sum - p.estimatedCostUsd) < 1e-12);
    assert.equal(p.estimatedCostUsd, p.items[0].usd);
    if (rounds) assert.match(p.items[0].basis, /tencent\/hy4-flash/);
  });
}

test("a change can still need a diff repair with zero rounds, while a fresh build needs no auxiliary model", () => {
  const rows = { chat: [row(MODEL, { max_output_tokens: 512 })] };
  for (const [type, output, input] of [["game", "game", "game"], ["draw2d", "image", "drawing"], ["build3d", "model", "mesh"]]) {
    const g = one(type, { rounds: "0" });
    const p = quote(g, rows);
    assert.deepEqual(refusalsForQuote(p), []);
    assert.deepEqual(p.requestLimits.map(l => l.limit), [512]);
    const chained = connect(g.nodes[0], output, g.nodes[0], input);
    assert.match(quote(chained, rows).unpriced[0].reason, /repair model.*missing/);
    assert.deepEqual(quote(chained).requestLimits.map(l => [l.nodeId, l.stage]), [
      ["start", "maker"], ["end", "maker"], ["end", "repair"],
    ]);
  }
});

test("a live-priced, unknown, zero-priced or missing repair model is refused before quoting", () => {
  for (const pricing of [null, { prompt: 0, completion: 0 }, { note: "Live quote", prompt: 1 }, { prompt: 1, per_call_later: 2 }]) {
    const rows = { chat: [row(MODEL), ...(pricing ? [row(REPAIR, { pricing })] : [])] };
    const p = quote(one("game", { rounds: 1 }), rows);
    assert.equal(p.requestLimits.length, 0);
    assert.equal(refusalsForQuote(p)[0].code, "UNPRICED_NODE");
    assert.match(p.unpriced[0].reason, /repair model "tencent\/hy4-flash"/);
  }
});

test("literal bounds, the catalog maximum and motion plans are checked before payment", () => {
  for (const [type, fields] of [["game", { rounds: 9 }], ["draw2d", { rounds: 7 }], ["build3d", { rounds: -1 }],
    ["game", { rounds: "2.1" }], ["motiondirector", { maxTokens: "0" }], ["motiondirector", { plan: "{" }]]) {
    assert.equal(check(one(type, fields)).ok, false, JSON.stringify(fields));
  }
  const rows = { chat: [row(MODEL, { max_output_tokens: 32 })] };
  assert.equal(quote(one("motiondirector", { maxTokens: 33 }), rows).refusals[0].code, "BAD_FIELD");
  assert.deepEqual(quote(one("motiondirector", { plan: { path: "orbit" } }), rows).refusals, []);
  const tooMuch = quote(one("game", { rounds: 8 }), { chat: [row(MODEL, { pricing: { prompt: 50, completion: 60 } }), row(REPAIR)] });
  assert.ok(refusalsForQuote(tooMuch).some(r => r.code === "DEPOSIT_TOO_HIGH"));
});

test("a remote game must be built upstream, including when the saved input is supplied under an alias", () => {
  const g = one("game");
  const target = keyedInputs(new Workflow(g, { quiet: true })).find(({ inp }) => inp.field === "game");
  for (const game of ["<html>saved page</html>", "saved.html", "https://fixture.invalid/page", "data:text/html,a", { saved: true }]) {
    assert.equal(check(one("game", { game })).ok, false);
    for (const key of [target.safe, target.inp.key.toUpperCase()]) {
      assert.ok(check(g, { [key]: game }).refusals.some(r => r.code === "UNSAFE_FIELD"));
    }
  }
  assert.equal(check(one("game", { game: "" })).ok, true);
  assert.equal(check(connect(node("text"), "text", node("game"), "game")).ok, false);
});

test("only supported generated outputs may be wired to each maker port", () => {
  for (const [source, out, target, port] of [
    ["image", "image", "game", "image2"], ["build3d", "model", "game", "mesh2"],
    ["tvideo", "video", "game", "vid1"], ["tts", "audio", "game", "audio"],
    ["game", "map", "draw2d", "image"], ["draw2d", "image", "draw2d", "drawing"],
    ["draw2d", "sheet", "build3d", "image2"], ["model3d", "model", "build3d", "mesh"],
    ["motiondirector", "text", "motiondirector", "plan"],
  ]) {
    assert.deepEqual(check(connect(node(source), out, node(target), port)).refusals, [], source + " -> " + target + "." + port);
  }
  for (const [source, out, target, port] of [
    ["image", "image", "draw2d", "drawing"], ["draw2d", "sheet", "draw2d", "drawing"],
    ["model3d", "points", "game", "mesh"], ["text", "text", "game", "rounds"], ["image", "image", "game", "vid2"],
  ]) assert.ok(check(connect(node(source), out, node(target), port)).refusals.some(r => r.code === "UNSAFE_WIRING"));
});

test("a model that cannot accept pictures or price the context cannot take reference art", () => {
  const graph = connect(node("draw2d", { rounds: 0 }), "image", node("game", { rounds: 0 }), "image");
  const blind = quote(graph, { chat: [row(MODEL, { capabilities: { vision: false } })] });
  assert.match(blind.refusals[0].message, /takes no pictures/);
  const unknown = quote(graph, { chat: [row(MODEL, { context_length: null })] });
  assert.match(unknown.unpriced[0].reason, /context length/);
});

test("input budgets count wired UTF-8 text. Overlong text, extra images and a missing main cap never leave the host", async () => {
  const brief = "梨".repeat(350);
  const g = connect({ type: "text", name: "Idea", fields: {} }, "text", node("game", { rounds: 0, maxTokens: 64 }), "prompt");
  const p = quote(g, catalog, { Idea: brief });
  const [limit] = p.requestLimits;
  assert.equal(limit.inputTokens, 16384 + Buffer.byteLength(brief));
  let calls = 0;
  const fetch = guardPricedRequests(async () => { calls++; return new Response(); }, p.requestLimits);
  const valid = { model: MODEL, messages: messages(brief), max_tokens: 64 };
  for (const body of [
    { ...valid, messages: messages("梨".repeat(7000)) },
    { ...valid, messages: messages([{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }]) },
    { ...valid, max_tokens: undefined }, { ...valid, max_tokens: 65 }, { ...valid, n: 2 },
  ]) await assert.rejects(fetch(chat, post(body)), rejected);
  assert.equal(calls, 0);
  await fetch(chat, post(valid));
  await assert.rejects(fetch(chat, post(valid)), rejected);
  assert.equal(calls, 1);
});

test("repair and Motion Director caps survive simulated redirects and a 402 replay", async () => {
  const game = quote(one("game", { rounds: 1 }));
  const motion = quote(one("motiondirector", { maxTokens: 123 }));
  for (const [limit, content] of [
    [game.requestLimits.find(l => l.stage === "repair"), [{ role: "user", content: "fix diff" }]],
    [motion.requestLimits[0], messages()],
  ]) {
    const statuses = [307, 402, 200], sent = [];
    const fetch = guardPricedRequests(async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response("{}", { status: statuses.shift() });
    }, [limit]);
    const body = { model: limit.model, messages: content };
    await fetch(chat, post(body));
    await fetch(chat, post(body));
    await fetch(chat, post(body, { "x-x402-payment-id": "fixture" }));
    assert.deepEqual(sent, Array(3).fill({ ...body, max_tokens: limit.limit }));
    await assert.rejects(fetch(chat, post(body)), rejected);
  }
});

test("a small advertised token context does not truncate the SDK's multi-byte motion brief", async () => {
  const rows = { chat: [row(MODEL, { context_length: 2048, max_output_tokens: 512 })] };
  const p = quote(one("motiondirector", { prompt: "move " + "月".repeat(128) }), rows);
  assert.deepEqual(refusalsForQuote(p), []);
  const [l] = p.requestLimits;
  assert.equal(l.inputTokens, 2048);
  const calls = [];
  const fetch = guardPricedRequests(async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return new Response("stop", { status: 500 });
  }, p.requestLimits);
  const workflow = new Workflow(p.boundGraph, { catalog: rows, apiKey: "fixture", fetch, quiet: true });
  await assert.rejects(workflow.run({}), /500: stop/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].max_tokens, 512);
  const bytes = Buffer.byteLength(calls[0].messages.map(m => m.content).join(""));
  assert.ok(bytes > l.inputTokens && bytes <= l.inputBytes);
});

test("a blank required brief keeps its full saved price, and a blank optional input clears it", () => {
  const saved = "a".repeat(16000);
  for (const type of ["game", "draw2d", "build3d"]) {
    const graph = { nodes: [{ ...node(type, { rounds: 0, prompt: saved }), name: "Idea" }], links: [] };
    const p = quote(graph, catalog, { Idea: " " });
    assert.equal(p.requestLimits[0].inputTokens, 16384 + saved.length);
  }
  const graph = { nodes: [{ ...node("llm", { prompt: saved, system: saved }), name: "Idea" }], links: [] };
  const [effective] = applyInputs(graph, { Idea: "", System_prompt: "" }).nodes;
  assert.equal(effective.fields.prompt, saved);
  assert.equal(effective.fields.system, "");
});

test("Motion Director validates and prices the caller's effective direction once", () => {
  const g = saved => ({ nodes: [{ ...node("motiondirector", { prompt: saved }), name: "Move" }], links: [] });
  const prompt = "sway lower";
  const override = quote(g("  "), catalog, { Move: prompt });
  const fallback = quote(g(prompt), catalog, { Move: "  " });
  assert.deepEqual(fallback.requestLimits, override.requestLimits);
  assert.equal(fallback.requestLimits[0].inputTokens, 16384 + Buffer.byteLength(prompt));
  assert.equal(check(g(prompt), { Move: "data:image/png,abc" }).ok, false);
  assert.equal(check(g("   "), { Move: " " }).ok, false);
});

test("Motion Director checks known wired plans and prompts, and defers generated text", () => {
  const wired = (text, port = "plan") => connect({ type: "text", name: "Idea", fields: { text } }, "text", node("motiondirector"), port);
  assert.equal(check(wired("{")).ok, false);
  assert.equal(check(wired("drift"), { Idea: "{" }).ok, false);
  assert.equal(check(wired("label blob:clip", "prompt")).ok, false);
  assert.equal(check(wired("{"), { Idea: "drift" }).ok, true);
  assert.equal(check(wired("", "prompt")).ok, true);
  assert.equal(check(connect(node("llm"), "text", node("motiondirector"), "plan")).ok, true);
});

const animated = (fields = {}) => connect(
  { type: "mupload", fields: { model: "https://media.example/knight.glb" } },
  "model", node("animated", { prompt: "Bow", ...fields }), "mesh",
);

test("Animated quotes one keyframe edit and only the requested corrections on its own model", () => {
  const rows = { chat: [row(MODEL)] };
  const { structured } = authoringGuide({ catalogs: rows, nodeType: "animated" });
  const info = structured.nodeTypes.find(t => t.type === "animated");
  assert.ok(info.allowed);
  assert.match(info.mediaPorts, /mesh/);
  assert.match(info.fields, /loop=false/);
  assert.ok(structured.models.some(m => m.id === MODEL && m.nodeTypes.includes("animated")));
  for (const rounds of [0, 1, 2, 6]) {
    const p = quote(animated({ rounds, duration: 1.5, loop: false }), rows);
    assert.deepEqual(refusalsForQuote(p), []);
    assert.equal(p.requestLimits.length, 1 + rounds);
    assert.ok(p.requestLimits.every(l => l.model === MODEL && l.stage === "maker" && l.images && l.limit === 12288));
    assert.equal(p.boundGraph.nodes.at(-1).fields.loop, false);
    assert.match(p.items.find(i => i.type === "animated").basis, /animation plan/);
  }
});

test("Animated rejects missing models or invalid controls at quote time", () => {
  assert.equal(check(one("animated")).ok, false);
  for (const fields of [{ duration: 0 }, { loop: "perhaps" }, { clip: "A\nB" }, { rounds: -1 }]) {
    assert.equal(check(animated(fields)).ok, false);
  }
  for (const [port, text, valid] of [["loop", "off", true], ["duration", "0.75", true], ["duration", "0", false], ["rounds", "1", false]]) {
    const g = animated();
    g.nodes.push({ id: "choice", type: "text", fields: { text } });
    g.links.push({ from: { node: "choice", port: "text" }, to: { node: "end", port } });
    assert.equal(check(g).ok, valid, port + " " + text);
  }
});

test("Animated requires text model IDs and takes GLBs and pose references only from wires", () => {
  for (const fields of [{ model: true }, { model: 1 }, { mesh: "local.glb" }, { image2: "pose.png" }])
    assert.equal(check(animated(fields)).ok, false, JSON.stringify(fields));
  const p = priceGraph(animated({ model: [MODEL] }), catalog);
  assert.ok(refusalsForQuote(p).some(r => r.code === "BAD_FIELD"));
  assert.equal(p.requestLimits.length, 0);
});

test("Animated reserves prompt bytes separately from the survey and each correction", async () => {
  const prompt = "Bow. ".repeat(26500); // larger than the old fixed byte ceiling, within the graph limit
  const p = quote(animated({ rounds: 1, prompt }));
  assert.deepEqual(refusalsForQuote(p), []);
  const [first, retry] = p.requestLimits;
  assert.equal(first.inputTokens, 131072); // vision held at its token context
  assert.equal(retry.inputBytes - first.inputBytes, 65536);
  const fetch = guardPricedRequests(async () => Response.json({}), p.requestLimits);
  const send = text => fetch(chat, post({ model: MODEL, max_tokens: first.limit, messages: messages(text) }));
  await send(prompt + "\nTargets: whole");
  await send(prompt + " ".repeat(65536));
  await assert.rejects(send(prompt), rejected);
});
