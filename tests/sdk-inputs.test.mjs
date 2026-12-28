/** Local file inputs and hosted file restrictions. Game checks end before any chat. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadTools, ParamsError, prepareRunNoodle } from "../src/tools.mjs";
import { createHostedWorkflows } from "../src/hosted-workflows.mjs";
import { chat, game, graph } from "./fixtures/patchling.mjs";

const document = { v: 1, nodes: [{ id: "d", name: "Notes", type: "dupload", fields: {} }], links: [] };
const badPage = /leave fields\.game and the saved game input empty/;
const data = (mime, text) => "data:" + mime + ";base64," + Buffer.from(text).toString("base64");

async function fixture(t, mode = {}) {
  const root = await mkdtemp(join(tmpdir(), "nanoodle-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = await mkdtemp(join(root, "graphs-")), outDir = await mkdtemp(join(root, "out-"));
  for (const [name, g] of Object.entries({ document, start: graph("game"), edit: graph("game", { game }) })) {
    await writeFile(join(dir, name + ".json"), JSON.stringify(g));
  }
  const registry = await loadTools({ dirs: [dir], outDir, allowUnsafeGraphs: true, ...mode, apiKey: null,
    baseUrl: "http://127.0.0.1:1", log() {} });
  return { root, outDir, registry };
}

test("a saved Game accepts an explicit local HTML file and keeps the page out of its schema", async t => {
  const { root, registry } = await fixture(t);
  const edit = registry.listTools().find(tool => tool.name === "edit");
  assert.match(edit.inputSchema.properties.Game_to_change.description, /HTML file path/);
  assert.doesNotMatch(JSON.stringify(edit.inputSchema), /<!doctype|<canvas/i);
  const path = join(root, "my game.html");
  await writeFile(path, game);
  const change = value => registry.prepareCall({ name: "start", arguments: { Game_to_change: value } });
  for (const pathOrUrl of [path, pathToFileURL(path).href]) {
    const { inputs } = await change(pathOrUrl);
    assert.equal(inputs["Game to change"], game);
  }
  await writeFile(path, "This file contains no HTML.");
  await assert.rejects(change(path), /must be a saved HTML game/);
  // Paths embedded by a graph author are never expanded on this machine.
  const prepared = await prepareRunNoodle({ graph: graph("game", { game: path }) },
    { apiKey: null, baseUrl: "http://127.0.0.1:1", fetch: async () => Response.json({ data: [] }) });
  assert.deepEqual(prepared.inputs, {});
  assert.equal(prepared.wf.graph.nodes[0].fields.game, path);
});

test("HTTP excludes embedded pages and refuses saved Game overrides even with graph checks off", async t => {
  const { root, registry } = await fixture(t, { remote: true });
  assert.ok(!registry.tools.some(tool => tool.name === "edit"));
  assert.match(registry.failures.find(f => f.file === "edit.json").reason, badPage);
  const start = registry.listTools().find(tool => tool.name === "start");
  assert.equal(start.inputSchema.properties.Game_to_change, undefined);
  const path = join(root, "saved.html");
  await writeFile(path, game);
  for (const key of ["Game_to_change", "Game to change", "  game_TO_change  "]) {
    for (const value of [path, game, "https://example.invalid/game", data("text/html", game)]) {
      const args = { [key]: value };
      await assert.rejects(registry.prepareCall({ name: "start", arguments: args }), error =>
        error instanceof ParamsError && badPage.test(error.message));
      await assert.rejects(registry.prepareRunNoodle({ graph: graph("game"), inputs: args }), badPage);
    }
  }
  await assert.rejects(registry.prepareRunNoodle({ graph: graph("game", { game }) }), badPage);
  const wired = graph("game");
  wired.nodes.push({ id: "txt", type: "text", fields: { text: game } });
  wired.links.push({ from: { node: "txt", port: "text" }, to: { node: "result", port: "game" } });
  await assert.rejects(registry.prepareRunNoodle({ graph: wired }), badPage);
});

test("saved game inputs stay unavailable in hosted listings, price checks and runs without an HTTP listener", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: chat }));
  for (const mode of [{ hosted: true }, { publicBase: "https://example.invalid" }]) {
    const { registry } = await fixture(t, mode);
    const tools = registry.listTools();
    assert.ok(!tools.some(tool => tool.name === "edit"));
    assert.equal(tools.find(tool => tool.name === "start").inputSchema.properties.Game_to_change, undefined);
    const inputs = { Game_to_change: game };
    await assert.rejects(registry.prepareCall({ name: "start", arguments: inputs }), badPage);
    for (const args of [{ graph: graph("game"), inputs }, { graph: graph("game", { game }) }]) {
      const { structuredContent } = await registry.callTool({ name: "price_noodle", arguments: args });
      assert.equal(structuredContent.thisServer.ok, false);
      assert.match(structuredContent.thisServer.refusals[0].message, badPage);
      await assert.rejects(registry.callTool({ name: "run_noodle", arguments: args }), badPage);
    }
  }
  assert.ok(fetch.mock.calls.every(({ arguments: [, init] }) => (init?.method ?? "GET") === "GET"));
});

test("a local Document input preserves file type, content and text", async t => {
  const { root, registry, outDir } = await fixture(t);
  for (const [ext, text] of [["txt", "A note"], ["md", "# Notes\n\nCafé"], ["csv", "a,b\n1,2"], ["pdf", "%PDF-1.4\n%%EOF"]]) {
    const file = join(root, "Notes." + ext);
    await writeFile(file, text);
    const result = await registry.callTool({ name: "document", arguments: { Notes: file } });
    assert.equal(result.isError, undefined);
    const saved = (await readdir(outDir)).find(name => name.endsWith("." + ext));
    assert.ok(saved, ext);
    assert.equal(await readFile(join(outDir, saved), "utf8"), text);
    if (ext !== "pdf") assert.ok(result.content.some(c => c.text?.includes(text)));
  }
});

test("HTTP saved and custom Documents take inline files only, even with graph checks off", async t => {
  for (const allowUnsafeGraphs of [false, true]) {
    const { root, registry } = await fixture(t, { remote: true, allowUnsafeGraphs });
    const tool = registry.listTools().find(t => t.name === "document");
    assert.match(tool.inputSchema.properties.Notes.description, /data: URL/);
    assert.doesNotMatch(tool.inputSchema.properties.Notes.description, /file path/);
    for (const Notes of [join(root, "notes.md"), "https://example.invalid/notes.txt", data("application/pdf", "Not a PDF")]) {
      const args = { graph: document, inputs: { Notes } };
      await assert.rejects(registry.prepareCall({ name: "document", arguments: { Notes } }), /document/i);
      await assert.rejects(registry.prepareRunNoodle(args), /document|PDF/i);
      const { structuredContent } = await registry.callTool({ name: "price_noodle", arguments: args });
      assert.equal(structuredContent.thisServer.ok, false);
    }
    const inputs = { Notes: data("text/markdown", "# A note") };
    for (const call of [{ name: "document", arguments: inputs }, { name: "run_noodle", arguments: { graph: document, inputs } }]) {
      const result = await registry.callTool(call);
      assert.ok(result.content.some(c => c.text?.includes("# A note")));
      assert.ok(result.content.some(c => c.text?.endsWith(".md")));
    }
  }
});

test("a creator workflow prices Motion Director and exposes only its named text input", async t => {
  const dir = await mkdtemp(join(tmpdir(), "creator-motion-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const creators = createHostedWorkflows({
    dir, publicBase: "https://example.invalid", baseUrl: "https://creator-fixture.invalid",
    fetch: async (url, init) => {
      assert.equal(init?.method ?? "GET", "GET");
      assert.equal(new URL(url).pathname, "/api/v1/models");
      return Response.json({ data: chat });
    },
    callTool: async params => { calls.push(params); return { content: [] }; },
  });
  const custom = (type, fields) => {
    const g = graph(type, fields);
    g.nodes.push({ id: "t", type: "text", name: "Motion idea", fields: {} });
    g.links.push({ from: { node: "t", port: "text" }, to: { node: "result", port: "prompt" } });
    return g;
  };
  const saved = await creators.submit({ name: "Motion plan", graph: custom("motiondirector") });
  assert.ok(saved.estimatedCostUsd > 0);
  assert.deepEqual(Object.keys(saved.schema.properties), ["Motion_idea"]);
  assert.doesNotMatch(JSON.stringify(saved), /"model"|"plan"|fixture\/patchling/);
  await creators.callTool(saved.id, { name: "price_workflow", arguments: { Motion_idea: "orbit" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "price_noodle");
  assert.equal(calls[0].arguments.inputs["Motion idea"], "orbit");
  await assert.rejects(creators.submit({ name: "Edit a page", graph: custom("game", { game }) }), badPage);
});
