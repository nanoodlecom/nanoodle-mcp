// What a local (stdio) server tells an MCP client when a call cannot go ahead:
// no NanoGPT key, a media path that names no file, a saved workflow priced by
// name, a graph that calls no paid model, and a price that could not be worked out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadTools, ParamsError, NO_KEY_MESSAGE } from "../src/tools.mjs";

const FIXTURES = new URL("./fixtures/", import.meta.url);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const UPLOAD_ONLY = { v: 1, nodes: [{ id: "n1", type: "upload", x: 0, y: 0, fields: {} }], links: [] };

// Every request the server sends goes through this fetch; none may reach NanoGPT.
function recordingFetch(t) {
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    sent.push(`${init.method || "GET"} ${url}`);
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => { globalThis.fetch = original; });
  return sent;
}

async function setup(t, { apiKey = null } = {}) {
  const savedKey = process.env.NANOGPT_API_KEY;
  delete process.env.NANOGPT_API_KEY;
  const dir = await mkdtemp(join(tmpdir(), "nanoodle-mcp-call-errors-"));
  t.after(async () => {
    if (savedKey === undefined) delete process.env.NANOGPT_API_KEY; else process.env.NANOGPT_API_KEY = savedKey;
    await rm(dir, { recursive: true, force: true });
  });
  const graphs = join(dir, "graphs");
  await mkdir(graphs);
  for (const name of ["hello-noodle", "greeting-card"]) await copyFile(new URL(`${name}.json`, FIXTURES), join(graphs, `${name}.json`));
  await writeFile(join(graphs, "copy.json"), JSON.stringify(UPLOAD_ONLY));
  await writeFile(join(dir, "cat.png"), PNG);
  const sent = recordingFetch(t);
  const registry = await loadTools({ dirs: [graphs], apiKey, outDir: dir, baseUrl: "https://nanogpt.invalid", log: () => {}, catalogTimeoutMs: 500 });
  assert.deepEqual(registry.failures, []);
  return { dir, registry, sent, posts: () => sent.filter((line) => !line.startsWith("GET ")) };
}

test("no key: a saved workflow that calls NanoGPT says nothing ran and where the key goes", async t => {
  const { registry, posts } = await setup(t);
  await assert.rejects(registry.callTool({ name: "hello-noodle", arguments: { Idea: "x" } }), (error) => {
    assert.ok(!(error instanceof ParamsError));
    assert.equal(error.message, NO_KEY_MESSAGE);
    assert.match(error.message, /^Nothing was run or spent/);
    assert.match(error.message, /NANOGPT_API_KEY/);
    assert.doesNotMatch(error.message, /Workflow\.load|fromJSON|\{ apiKey \}/);
    return true;
  });
  assert.deepEqual(posts(), []);
});

test("no key: run_noodle and sfw_check give the same answer and send nothing", async t => {
  const { dir, registry, posts } = await setup(t);
  const graph = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("hello-noodle.json", FIXTURES), "utf8"));
  await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph, inputs: { Idea: "x" } } }), { message: NO_KEY_MESSAGE });
  await assert.rejects(registry.callTool({ name: "sfw_check", arguments: { image: join(dir, "cat.png") } }), { message: NO_KEY_MESSAGE });
  assert.deepEqual(posts(), []);
});

test("no key: a workflow that calls no NanoGPT model still runs, and its description says it costs nothing", async t => {
  const { registry } = await setup(t);
  const tools = Object.fromEntries(registry.listTools().map((tool) => [tool.name, tool.description]));
  assert.equal(tools["greeting-card"], "text:Greeting -> text:Postscript -> join; returns text. Calls no NanoGPT model, so a call spends no credit.");
  assert.match(tools["hello-noodle"], /Runs on NanoGPT — every call spends real credit from your API key's balance\.$/);
  const out = await registry.callTool({ name: "greeting-card", arguments: { Greeting: "hi" } });
  assert.equal(out.isError, undefined);
  assert.equal(out.content[0].text, "hi");
});

test("with a key, a missing media path is refused before any request leaves", async t => {
  const { registry, posts } = await setup(t, { apiKey: "test-key" });
  await assert.rejects(registry.callTool({ name: "copy", arguments: { Image: "/nonexistent/cat.png" } }), ParamsError);
  assert.deepEqual(posts(), []);
});

test("a media path that names no file is refused before anything runs, in words an MCP client can act on", async t => {
  const { dir, registry } = await setup(t, { apiKey: "test-key" });
  await assert.rejects(registry.callTool({ name: "copy", arguments: { Image: join(dir, "missing.png") } }), (error) => {
    assert.ok(error instanceof ParamsError);
    assert.equal(error.mcpCode, -32602);
    assert.match(error.message, /^input "Image": no file at ".*missing\.png"\. This server reads paths on its own machine/);
    assert.doesNotMatch(error.message, /mediaFromFile/);
    return true;
  });
  await assert.rejects(registry.callTool({ name: "copy", arguments: { Image: "does-not-exist-here.png" } }),
    { message: new RegExp(`relative to the server's working directory ${process.cwd().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });
  await assert.rejects(registry.callTool({ name: "copy", arguments: { Image: dir } }), { message: /is a folder, not a file/ });
});

test("a media path may be a file: URL or start with ~", async t => {
  const { dir, registry } = await setup(t, { apiKey: "test-key" });
  const viaUrl = await registry.callTool({ name: "copy", arguments: { Image: pathToFileURL(join(dir, "cat.png")).href } });
  assert.match(viaUrl.content[0].text, /saved .*copy-.*\.png$/);
  const savedHome = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => { if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome; });
  const viaHome = await registry.callTool({ name: "copy", arguments: { Image: "~/cat.png" } });
  assert.match(viaHome.content[0].text, /saved .*copy-.*\.png$/);
});

test("price_noodle prices a saved workflow by its tool name, and names the saved workflows when the string is neither", async t => {
  const { registry } = await setup(t);
  const byName = await registry.callTool({ name: "price_noodle", arguments: { graph: "hello-noodle", inputs: { Idea: "x" } } });
  assert.equal(byName.isError, undefined);
  assert.deepEqual(byName.structuredContent.pricing.unpriced.map((n) => n.type), ["llm"]);
  await assert.rejects(registry.callTool({ name: "price_noodle", arguments: { graph: "hello" } }), (error) => {
    assert.ok(error instanceof ParamsError);
    assert.match(error.message, /not valid JSON or the name of a saved workflow on this server \("copy", "greeting-card", "hello-noodle"\)/);
    return true;
  });
  // A JSON string keeps the usual answer.
  await assert.rejects(registry.callTool({ name: "price_noodle", arguments: { graph: "{oops" } }), { message: /"graph" is a string but not valid JSON/ });
  // A built-in is not a saved workflow.
  await assert.rejects(registry.callTool({ name: "price_noodle", arguments: { graph: "sfw_check" } }), ParamsError);
});

test("price_noodle does not call a run 'about $0' when a paid step could not be priced", async t => {
  const { registry } = await setup(t);
  const out = await registry.callTool({ name: "price_noodle", arguments: { graph: "hello-noodle", inputs: { Idea: "x" } } });
  const text = out.content[0].text;
  assert.doesNotMatch(text, /spends about \$0 /);
  assert.doesNotMatch(text, /no paid model steps/);
  assert.match(text, /1 step could not be priced \(see below\), so the cost is unknown/);
  assert.match(out.structuredContent.thisServer.summary, /cost is unknown/);
});
