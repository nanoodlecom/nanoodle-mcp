import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Workflow } from "nanoodle";
import { applyInputs, checkGraphSafety, priceGraph, pricedLines } from "../src/custom-workflow.mjs";
import { saleEstimate } from "../src/sale/terms.mjs";
import { WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";

const node = (id, type, fields = {}, name) => ({ id, type, fields, ...(name && { name }) });
const wire = (a, x, b, y) => ({ from: { node: a, port: x }, to: { node: b, port: y } });
const graph = (nodes, ...links) => ({ v: 1, nodes, links });
const check = (g, inputs = {}) => checkGraphSafety(g, { paid: true, inputs });
const ticket = (score, cutoff = 80) => JSON.stringify({ result: { score, cutoff } });

function route(text, left, right) {
  return graph([
    node("raw", "text", { text }, "Ticket"),
    node("read", "split", { names: "result.score\nresult.cutoff" }),
    node("pass", "compare", { op: "at least" }), left, right,
  ], wire("raw", "text", "read", "text"),
  wire("read", "result.score", "pass", "text"),
  wire("read", "result.cutoff", "pass", "value"),
  wire("pass", "yes", left.id, "runIf"), wire("pass", "no", right.id, "runIf"));
}

const qr = id => node(id, "qr", { look: "plain", text: id });
test("a nested Split supplies both Compare values and only the selected QR runs", async () => {
  const g = route("", qr("win"), qr("retry"));
  for (const [score, branch, selected, skipped] of [[80, "yes", "win", "retry"], [79, "no", "retry", "win"]]) {
    const inputs = { Ticket: ticket(score) };
    const r = check(g, inputs);
    assert.deepEqual(r.refusals, []);
    const result = await new Workflow(r.workflowGraph, { quiet: true, fetch: assert.fail }).run(inputs);
    assert.equal(result.nodes.pass.out[branch], String(score));
    assert.equal(result.nodes[selected].status, "done");
    assert.match(result.nodes[selected].out.image, /^data:image\/png;base64,/);
    assert.equal(result.nodes[skipped].status, "skipped");
    assert.equal(result.payments.length, 0);
  }
});

test("known invalid Split and Compare values fail before any model can run", () => {
  const g = route(ticket(80), qr("a"), qr("b"));
  for (const [text, at] of [['{"result":{}}', "read"], [ticket("bad"), "pass"], [ticket(1, "bad"), "pass"]]) {
    const r = check(g, { Ticket: text });
    assert.ok(r.refusals.some(e => e.code === "CANNOT_RUN" && e.nodeId === at), JSON.stringify(r.refusals));
  }
  assert.deepEqual(check(g).refusals, []); // checks have not mutated the saved values
  g.nodes[1].fields.names = "result.score";
  assert.ok(check(g).refusals.some(e => e.code === "UNSAFE_WIRING"));
});

test("unknown generated input stays pending while a missing Split name still fails early", () => {
  const g = graph([node("ask", "llm", { model: "fixture", prompt: "Answer in JSON" }),
    node("read", "split", { names: "score" }), node("test", "compare", { value: "80" })],
  wire("ask", "text", "read", "text"), wire("read", "score", "test", "text"));
  assert.deepEqual(check(g).refusals, []);
  g.links.pop();
  g.nodes.pop();
  g.nodes[1].fields.names = "   ";
  assert.ok(check(g).refusals.some(e => e.code === "CANNOT_RUN" && e.nodeId === "read"));
});

test("both image jobs are reserved, neither is guaranteed to be billed", () => {
  const image = id => node(id, "image", { model: "blackforestlabs/flux-3/klein/text-to-image", size: "1024x1024", prompt: id });
  const r = check(route(ticket(84), image("win"), image("retry")));
  assert.deepEqual(r.refusals, []);
  const p = priceGraph(r.workflowGraph, WORKED_CATALOGS);
  assert.equal(p.conditional, true);
  const priced = pricedLines(p);
  assert.equal(priced.skippable, true);
  assert.equal(priced.lines.length, 2);
  assert.deepEqual(saleEstimate(priced), { estimateNano: 18000000n, fixedNano: 0n });
});

test("a cleared optional upload cannot satisfy a required input through a saved URL", () => {
  const url = "https://media.example/example.png";
  const g = graph([node("photo", "upload", { optional: true, url }, "Photo"),
    node("see", "vision", { model: "fixture", prompt: "Describe this" })], wire("photo", "image", "see", "image"));
  assert.deepEqual(check(g).refusals, []);
  assert.ok(check(g, { Photo: "" }).refusals.some(e => e.nodeId === "see" && e.code === "CANNOT_RUN"));
  assert.equal(applyInputs(g, { Photo: "" }).nodes[0].fields.url, undefined);
  assert.equal(g.nodes[0].fields.url, url);
  assert.deepEqual(check(g, { Photo: "https://media.example/other.png" }).refusals, []);
});

test("a text document is priced at the decoded prompt's UTF-8 length", () => {
  const model = "anthropic/claude-fable-5.1";
  const catalog = JSON.parse(readFileSync(new URL("./fixtures/pricing/real-catalog-shapes.json", import.meta.url), "utf8"));
  const text = "Café 💧".repeat(270);
  const data = "data:text/plain;base64," + Buffer.from(text).toString("base64");
  const cost = (source, inputs) => {
    const g = graph([source, node("ask", "llm", { model, maxTokens: 16 })], wire("source", "text", "ask", "prompt"));
    const r = check(g, inputs);
    assert.deepEqual(r.refusals, []);
    return priceGraph(r.workflowGraph, catalog, { inputs }).items[0].basis;
  };
  const expected = cost(node("source", "text", { text }));
  assert.ok(parseInt(expected.replace("up to ", "")) >= Buffer.byteLength(text));
  assert.equal(cost(node("source", "dupload", { document: data })), expected);
  assert.equal(cost(node("source", "dupload", {}, "File"), { File: data }), expected);
});

test("pricing Split uses the selected bound port, including nested JSON and numeric expansion", () => {
  const model = "anthropic/claude-fable-5.1";
  const catalog = JSON.parse(readFileSync(new URL("./fixtures/pricing/real-catalog-shapes.json", import.meta.url), "utf8"));
  const ask = id => node(id, "llm", { model, maxTokens: 16 });
  const g = graph([node("raw", "text", { text: '{"score":1,"more":{"title":"old"}}' }, "Ticket"),
    node("first", "split", { names: "score\nmore" }), node("second", "split", { names: "title" }),
    ask("score"), ask("title")], wire("raw", "text", "first", "text"), wire("first", "score", "score", "prompt"),
  wire("first", "more", "second", "text"), wire("second", "title", "title", "prompt"));
  const title = "Á blue boat 🛶".repeat(40);
  const inputs = { Ticket: '{"score":1e20,"more":{"title":"' + title + '"},"unused":"' + "x".repeat(15000) + '"}' };
  const r = check(g, inputs);
  assert.deepEqual(r.refusals, []);
  const p = priceGraph(r.workflowGraph, catalog, { inputs });
  assert.ok(p.depositUsd > 0 && p.depositUsd <= 2);
  for (const [id, text] of [["score", String(1e20)], ["title", title]]) {
    const direct = graph([node("raw", "text", { text }), ask(id)], wire("raw", "text", id, "prompt"));
    const baseline = priceGraph(check(direct).workflowGraph, catalog);
    assert.equal(p.items.find(i => i.nodeId === id).basis, baseline.items[0].basis);
  }
  // A model's reply isn't known. Its Split field is still bounded by
  // the reply limit, with room for exponential numbers to expand.
  const unknown = graph([node("model", "llm", { model, maxTokens: 1000, prompt: "Produce JSON" }),
    node("read", "split", { names: "title" }), ask("out")],
  wire("model", "text", "read", "text"), wire("read", "title", "out", "prompt"));
  const quote = priceGraph(check(unknown).workflowGraph, catalog);
  assert.match(quote.items.find(i => i.nodeId === "out").basis, /^up to 32\d{3} input/);
});
