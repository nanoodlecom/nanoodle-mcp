// All output bytes, catalogs and market uploads are local fixtures.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { MediaRef, NODE_TYPES, RunError, Workflow } from "nanoodle";
import { serveHttp } from "../src/http.mjs";
import { createMarketClient } from "../src/market/client.mjs";
import { buildDeliverable } from "../src/market/deliverable.mjs";
import { createWorkflowRunner } from "../src/market/runner.mjs";
import { createRunView } from "../src/run-view.mjs";
import { sweepOutDir } from "../src/sweep.mjs";
import { extForMedia, loadTools, otherFiles, resultPorts } from "../src/tools.mjs";
import { createMarketMock, MOCK_TOKEN } from "./fixtures/market-mock.mjs";
import { nanoGptMock } from "./fixtures/near-fake-chain.mjs";
import { chat, game, graph } from "./fixtures/patchling.mjs";

const asData = (type, text) => "data:" + type + ";base64," + Buffer.from(text).toString("base64");
const page = asData("text/html", game);
const screenshot = asData("image/jpeg", "a screenshot");
const done = out => ({ status: "done", out });
const gameResult = () => ({
  outputs: { Result: new MediaRef(page) },
  nodes: { result: done({ game: page, image: screenshot, report: "Two checks passed" }) },
  warnings: [], errors: [], gated: [], payments: [], costUsd: 0.0004, costExact: true,
});
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "mcp-delivery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("only matching output ports can create HTML, document and ZIP downloads", () => {
  const html = Buffer.from(game);
  const mime = "text/html; charset=UTF-8";
  assert.equal(extForMedia(html, mime), "bin");
  assert.equal(extForMedia(html, mime, { type: "game", port: "image" }), "bin");
  assert.equal(extForMedia(html, mime, { type: "game", port: "game" }), "html");
  assert.equal(extForMedia(html, mime, { type: "trainnet", port: "preview", local: true }), "html");
  assert.equal(extForMedia(html, mime, { type: "trainnet", port: "network", local: true }), "bin");
  assert.equal(extForMedia(html, mime, { type: "trainnet", port: "preview" }), "bin");
  assert.equal(extForMedia([], "application/zip", { type: "dupload", port: "document" }), "bin");
  for (const type of ["circuit", "case"]) {
    assert.equal(extForMedia([], "application/zip", { type, port: "files" }), "zip");
    assert.equal(extForMedia([], "application/zip", { type, port: "model" }), "bin");
  }
  for (const [type, ext] of [["application/pdf", "pdf"], ["text/markdown", "md"], ["text/csv", "csv"], ["text/plain", "txt"]]) {
    assert.equal(extForMedia([], type), "bin");
    assert.equal(extForMedia([], type, { type: "dupload", port: "document" }), ext);
  }
});

test("only hosted download names are public, with attachment and sandbox headers, and only generated files expire", async t => {
  const dir = await directory(t);
  const hosted = "run_noodle-Result-1797544869812-3-a1b2c3d4e5f6.";
  const local = "run_noodle-Result-1797544869812-3.html";
  const privateFiles = ["index.html", "notes.txt", "sales.csv", "readme.md", "budget.pdf", "other.zip"];
  const linked = "run_noodle-Result-1797544869812-1-a1b2c3d4e5f6.html";
  const types = { html: "text/html", txt: "text/plain", csv: "text/csv", md: "text/markdown", pdf: "application/pdf", zip: "application/zip" };
  for (const file of [...privateFiles, local]) await writeFile(join(dir, file), "private");
  await symlink(join(dir, "notes.txt"), join(dir, linked));
  for (const ext of Object.keys(types)) await writeFile(join(dir, hosted + ext), game);
  const server = await serveHttp({ host: "127.0.0.1", port: 0, name: "delivery", version: "0",
    listTools: () => [], callTool: async () => ({}), outDir: dir, publicBase: "http://pay.test", log: () => {} });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + server.address().port + "/out/";
  for (const method of ["GET", "HEAD"]) {
    for (const [ext, type] of Object.entries(types)) {
      const r = await fetch(base + hosted + ext, { method });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-type").split(";")[0], type);
      assert.equal(r.headers.get("content-disposition"), "attachment");
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.match(r.headers.get("content-security-policy"), /sandbox; default-src 'none'/);
      assert.equal(await r.text(), method === "HEAD" ? "" : game);
    }
    for (const file of [...privateFiles, local, linked]) {
      const r = await fetch(base + file, { method });
      assert.equal(r.status, 404, file);
      assert.doesNotMatch(await r.text(), /private/);
    }
  }
  assert.equal(await sweepOutDir({ dir, ttlMs: 1, now: () => Date.now() + 1000 }), Object.keys(types).length + 1);
  assert.deepEqual((await readdir(dir)).sort(), [...privateFiles, linked].sort());
});

test("companions keep their names and avoid duplicate files when the first usable track changes", () => {
  function list(type, out, primary, ports = NODE_TYPES[type].outputs) {
    const wf = { outputs: [{ nodeId: "a", key: "A", type, ports }] };
    const result = { outputs: { A: primary }, nodes: { a: done(out) }, warnings: [{ code: "download", nodeId: "a" }] };
    const entries = [...resultPorts(wf, result)];
    for (const entry of entries) assert.deepEqual(otherFiles(result, entry), []);
    return entries.map(o => [o.key, o.port, String(o.value)]);
  }
  const track = asData("audio/wav", "bass"), drums = asData("audio/wav", "drums");
  assert.deepEqual(list("splitsong", { drums, bass: track, ignored: "metadata" }, new MediaRef(drums)),
    [["A", "drums", drums], ["A.bass", "bass", track]]);
  assert.deepEqual(list("videosound", { audio: track }, new MediaRef(track)), [["A", "audio", track]]);
  assert.deepEqual(list("vframes", { frame1: screenshot, frame2: screenshot, frames: 2 }, new MediaRef(screenshot)),
    [["A", "frame1", screenshot], ["A.frame2", "frame2", screenshot]]);
  assert.deepEqual(list("compare", { no: "skip", decision: { score: 0.1 } }, "skip"),
    [["A", "no", "skip"], ["A.decision", "decision", '{"score":0.1}']]);
  const parts = ["first", "scenes.1", "last"].map(name => ({ name, type: "text" }));
  assert.deepEqual(list("split", { first: "start", "scenes.1": "", last: "done" }, "start", parts),
    [["A", "first", "start"], ["A.scenes.1", "scenes.1", ""], ["A.last", "last", "done"]]);
});

test("stdio returns the full network text and saves all three Train Network files with their own ports", async t => {
  const outDir = await directory(t);
  const provider = nanoGptMock({ catalogs: { chat } });
  t.mock.method(globalThis, "fetch", provider.fetch);
  const flow = { nodes: [{ id: "n", name: "Waves", type: "trainnet", fields: { model: chat[0].id, prompt: "Waves" } }], links: [] };
  const network = JSON.stringify({ weights: "x".repeat(120000) });
  const out = { network, preview: page, image: screenshot, sheet: screenshot, guide: "Use", report: "Done" };
  const run = t.mock.method(Workflow.prototype, "run", async () => ({
    outputs: { Waves: network }, nodes: { n: done(out) },
    warnings: [], errors: [], gated: [], payments: [], costUsd: 0, costExact: true,
  }));
  const registry = await loadTools({ dirs: [], apiKey: "fixture", outDir, log() {} });
  const result = await registry.callTool({ name: "run_noodle", arguments: { graph: flow } });
  const text = result.content.map(block => block.text);
  assert.ok(text.some(line => line.endsWith(network)));
  assert.ok(text.includes("Waves.guide: Use"));
  assert.ok(text.includes("Waves.report: Done"));
  for (const [port, ext, bytes] of [["preview", "html", game], ["image", "jpg", "a screenshot"], ["sheet", "jpg", "a screenshot"]]) {
    const prefix = "Waves." + port + ": saved ";
    const path = text.find(line => line.startsWith(prefix))?.slice(prefix.length);
    assert.ok(path?.endsWith("." + ext), port);
    assert.equal(await readFile(path, "utf8"), bytes);
  }
  assert.equal(run.mock.callCount(), 1);
  assert.deepEqual(provider.chatBodies(), []);
});

test("the run view offers a game download and a screenshot preview without embedding the page", t => {
  const elements = {};
  globalThis.document = {
    createElement: tag => ({ tag }),
    getElementById: id => elements[id] ??= { children: [], append(item) { this.children.push(item); }, replaceChildren() { this.children = []; } },
  };
  t.after(() => { delete globalThis.document; });
  const view = createRunView("test", { origin: "https://pay.test" });
  view.render({ result: { content: [
    { type: "text", text: "Result: https://pay.test/out/demo.html" },
    { type: "text", text: "Result.image: https://pay.test/out/demo.jpg" },
    { type: "text", text: "Board.files: https://pay.test/out/board.zip" },
    { type: "text", text: "Result.report: Two checks passed" },
  ] } });
  assert.deepEqual(elements["test-media"].children.map(el => el.tag), ["img"]);
  const link = elements["test-output-links"].children[0];
  assert.equal(link.href, "https://pay.test/out/demo.html");
  assert.equal(link.download, "demo.html");
  assert.equal(link.textContent, "Download game");
  assert.equal(elements["test-output-links"].children.at(-1).textContent, "Download ZIP");
  assert.equal(elements["test-output"].textContent, "Result.report: Two checks passed");
});

test("all video frames get downloads while only the first is sent inline", async t => {
  const outDir = await directory(t);
  const registry = await loadTools({ dirs: [], outDir, apiKey: "fixture", baseUrl: "http://127.0.0.1:1", publicBase: "https://pay.test", log: () => {} });
  const flow = { v: 1, nodes: [
    { id: "src", type: "vupload", name: "Source", fields: {} },
    { id: "f", type: "vframes", name: "Frames", fields: { frames: "2" } },
  ], links: [{ id: "l", from: { node: "src", port: "video" }, to: { node: "f", port: "video" } }] };
  const frames = { frame1: screenshot, frame2: screenshot };
  t.mock.method(Workflow.prototype, "run", async () => ({
    outputs: { Frames: new MediaRef(frames.frame1) }, nodes: { f: done(frames) },
    warnings: [], errors: [], gated: [], payments: [], costUsd: 0, costExact: true,
  }));
  const source = await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url));
  const call = { name: "run_noodle", arguments: { graph: flow, inputs: { Source: asData("video/mp4", source) } } };
  const { content } = await registry.callTool(call);
  assert.equal(content.filter(block => block.type === "image").length, 1);
  const links = content.filter(block => block.text?.includes("https://pay.test/out/"));
  assert.equal(links.length, 2);
  assert.match(links[1].text, /^Frames\.frame2: .*\.jpg$/);
  const saved = await readdir(outDir);
  assert.equal(saved.length, 2);
  for (const link of links) {
    const name = link.text.split("/out/")[1];
    assert.match(name, /-[a-f0-9]{12}\.jpg$/);
    assert.ok(saved.includes(name));
    assert.equal((await readFile(join(outDir, name))).toString(), "a screenshot");
  }
});

test("the selected image stays first, repeated variations are skipped and a missed download waives the fee", async t => {
  const provider = nanoGptMock();
  await provider.listen();
  t.after(() => provider.close());
  const flow = { v: 1, nodes: [
    { id: "p", type: "image", name: "Poster", fields: { model: "fixture", prompt: "flag", sel: "1", variations: "3" } },
  ], links: [] };
  const [first, selected, last] = ["first", "selected", "last"].map(text => asData("image/png", text));
  const missing = provider.url + "/missing?sig=private-signature";
  const image = { image: selected, images: [first, selected, first, missing, last], layers: [{ url: missing }] };
  t.mock.method(Workflow.prototype, "run", async () => ({
    outputs: { Poster: new MediaRef(selected) }, nodes: { p: done(image) },
    warnings: [], errors: [], gated: [], payments: [], costUsd: 0.03, costExact: true,
  }));
  for (const publicBase of [null, "https://pay.test"]) {
    const outDir = await directory(t);
    const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: provider.url, outDir, publicBase, log: () => {} });
    const output = await registry.callTool({ name: "run_noodle", arguments: { graph: flow } });
    assert.equal(output.fileLost, true);
    assert.equal(output.costUsd, 0.03);
    assert.doesNotMatch(JSON.stringify(output), /private-signature|fileLost|\/missing/);
    assert.equal(output.content.filter(block => block.type === "image").length, publicBase ? 1 : 0);
    const text = output.content.map(b => b.text || "").join("\n");
    assert.match(text, /Poster\.image3" could not be saved/);
    assert.equal((await readdir(outDir)).length, 3);
    for (const [name, bytes] of [["Poster", "selected"], ["Poster.image2", "first"], ["Poster.image4", "last"]]) {
      const file = output.content.find(c => c.text?.startsWith(name + ": ")).text.split("/").at(-1);
      assert.equal(await readFile(join(outDir, file), "utf8"), bytes);
    }
  }
  assert.equal(provider.runs(), 0);
});

test("partial Game results retain reports, recover intermediate game files and roll back a failed group", async t => {
  const outDir = await directory(t);
  const provider = nanoGptMock({ catalogs: { chat, image: [] } });
  await provider.listen();
  t.after(() => provider.close());
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: provider.url, outDir, log: () => {} });
  const flow = graph("game");
  flow.nodes.unshift({ ...flow.nodes[0], name: "Earlier", id: "draft" });
  flow.links.push({ id: "l", from: { node: "draft", port: "game" }, to: { node: "result", port: "game" } });
  const run = gameResult();
  run.nodes.draft = done({ game: page, report: "First draft" });
  t.mock.method(Workflow.prototype, "run", async () => { throw new RunError("run failed", run); });
  const err = await registry.callTool({ name: "run_noodle", arguments: { graph: flow } }).catch(e => e);
  assert.equal(err.runResult, run, err.message);
  const sinks = await err.salvage();
  assert.deepEqual([...sinks.delivered], ["result"]);
  assert.equal(sinks.files.length, 2);
  assert.match(sinks.files[0], /\.html$/);
  assert.equal(await readFile(sinks.files[0], "utf8"), game);
  assert.equal(sinks.content.at(-1).text, "Result.report: Two checks passed");
  run.nodes.result.out.cast = provider.url + "/missing";
  const partial = await err.salvage({ deliver: "all" });
  assert.deepEqual([...partial.failed], ["result"]);
  assert.deepEqual([...partial.delivered], ["draft"]);
  assert.equal(partial.files.length, 1);
  assert.match(partial.files[0], /\.html$/);
  assert.equal(partial.content.at(-1).text, "partial: Earlier.report: First draft");
  assert.equal((await readdir(outDir)).length, 3);
  assert.equal(provider.runs(), 0);
});

test("3D salvage marks an asset list as undelivered and keeps a standalone depth image or report", async t => {
  const outDir = await directory(t);
  const provider = nanoGptMock();
  await provider.listen();
  t.after(() => provider.close());
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: provider.url, outDir, log: () => {} });
  const assets = '[{"url":"/api/content?sig=private-signature"}]';
  const flow = { v: 1, links: [], nodes: ["Only", "Depth", "Report"].map(name =>
    ({ id: name, name, type: "model3d", fields: { model: "fixture", prompt: "flag" } })) };
  const run = {
    outputs: { Only: assets, Depth: new MediaRef(screenshot), Report: "Printable" },
    nodes: { Only: done({ assets }), Depth: done({ depth: screenshot, assets }), Report: done({ text: "Printable", assets }) },
    warnings: [{ code: "output-missing", nodeId: "Only", message: "the job returned no 3D model" }],
    errors: [], gated: [], payments: [],
  };
  t.mock.method(Workflow.prototype, "run", async () => { throw new RunError("run failed", run); });
  const error = await registry.callTool({ name: "run_noodle", arguments: { graph: flow } }).catch(e => e);
  assert.equal(error.runResult, run, error.message);
  const partial = await error.salvage({ deliver: "all" });
  assert.deepEqual([...partial.failed], ["Only"]);
  assert.deepEqual([...partial.delivered].sort(), ["Depth", "Report"]);
  assert.equal(partial.files.length, 1);
  assert.equal(await readFile(partial.files[0], "utf8"), "a screenshot");
  assert.ok(partial.content.some(block => block.text === "Printable"));
  assert.doesNotMatch(JSON.stringify(partial), /private-signature/);
});

const { findChromium } = await import(new URL("./chromium.mjs", import.meta.resolve("nanoodle")));
const chrome = await findChromium();
test("Market uploads a compressed game, links it with decompression instructions and delivers its companions",
  { skip: !chrome && "requires the hosted Chromium preflight" }, async t => {
    const outDir = await directory(t);
    const provider = nanoGptMock({ catalogs: { chat, image: [] } });
    const market = createMarketMock();
    await market.listen();
    t.after(() => market.close());
    const runner = createWorkflowRunner({ apiKey: "fixture", baseUrl: "http://127.0.0.1:1", fetch: provider.fetch, budgetUsd: 1 });
    const pricing = { boundGraph: graph("game"), estimatedCostUsd: 0.001, depositUsd: 0.01, items: [] };
    t.mock.method(Workflow.prototype, "run", async () => gameResult());
    const run = await runner.run({ pricing, inputs: {}, outDir });
    assert.equal(provider.runs(), 0);
    assert.equal(run.costUsd, 0.0004);
    assert.equal(run.costExact, true);
    const [download, preview, report] = run.outputs;
    assert.match(download.filename, /\.html\.gz$/);
    assert.equal(download.mime, "application/gzip");
    assert.equal(preview.key, "Result.image");
    assert.equal(await readFile(preview.path, "utf8"), "a screenshot");
    assert.deepEqual(report, { key: "Result.report", kind: "text", text: "Two checks passed" });
    const client = createMarketClient({ baseUrl: market.url, token: MOCK_TOKEN });
    const files = [];
    for (const f of [download, preview]) {
      const res = await client.reserveFile(f);
      await client.uploadBytes(res, await readFile(f.path));
      await client.completeFile(res.fileId);
      files.push({ ...f, fileUrl: res.fileUrl });
    }
    const response = await fetch(files[0].fileUrl);
    assert.equal(response.status, 200);
    assert.doesNotMatch(response.headers.get("content-type"), /html/);
    assert.equal(gunzipSync(await response.arrayBuffer()).toString(), game);
    const md = buildDeliverable({ record: { id: "test", run, pricing }, files, budgetUsd: 1 });
    assert.match(md, /decompress the \.html\.gz download/);
    assert.ok(md.includes(files[0].fileUrl));
    assert.match(md, /Two checks passed/);
  });
