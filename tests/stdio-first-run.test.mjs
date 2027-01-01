/**
 * The local (stdio) server as a new user meets it: the editor's "Use in agents"
 * panel hands out `claude mcp add nanoodle -- npx -y nanoodle-mcp --graphs ~/noodles`,
 * usually before any workflow is saved there. The server must start anyway
 * (an exit shows up only as "failed to start"), tell the agent what is missing,
 * and pick up workflows saved later. Fully offline: nothing spends money.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, readFile, writeFile, rm, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome, prepareGraphDir, graphDirsSignature, watchGraphDirs, chooseStdioOutDir, outDirProblem } from "../src/stdio-graphs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = join(here, "..", "bin", "nanoodle-mcp.mjs");
const FIXTURES = join(here, "fixtures");
const BUILT_INS = ["run_noodle", "price_noodle", "noodle_guide"];

let apiServer, apiUrl;
const apiRequests = [];
before(async () => {
  apiServer = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    apiRequests.push(`${req.method} ${req.url}`);
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((r) => apiServer.listen(0, "127.0.0.1", r));
  apiUrl = `http://127.0.0.1:${apiServer.address().port}`;
});
after(() => new Promise((r) => apiServer.close(r)));

/** Spawn the bin over stdio with these args; a tiny client over its stdin/stdout. */
function start(args, { env = {}, cwd } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...process.env, NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: apiUrl, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages = [], lines = [], waiters = [];
  let buf = "", stderr = "", exited = null;
  child.on("exit", (code) => { exited = code; });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      lines.push(line);
      const msg = JSON.parse(line); // stdout carries JSON-RPC only
      messages.push(msg);
      for (const w of [...waiters]) if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => { stderr += c; });
  let id = 0;
  const waitFor = (match, ms = 15000) => new Promise((resolve, reject) => {
    const hit = messages.find(match);
    if (hit) return resolve(hit);
    const t = setTimeout(() => reject(new Error(`timed out (exit ${exited}); stderr:\n${stderr}`)), ms);
    waiters.push({ match, resolve: (m) => { clearTimeout(t); resolve(m); } });
  });
  const request = (method, params) => {
    const n = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, ...(params ? { params } : {}) }) + "\n");
    return waitFor((m) => m.id === n);
  };
  return {
    request, waitFor, messages,
    get stderr() { return stderr; },
    get exited() { return exited; },
    close: () => new Promise((resolve) => {
      if (exited !== null) return resolve(exited);
      child.once("exit", resolve); child.stdin.end(); setTimeout(() => child.kill(), 3000).unref();
    }),
  };
}

const init = (srv) => srv.request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
const names = async (srv) => (await srv.request("tools/list")).result.tools.map((t) => t.name);

test("expandHome: a leading ~ is the home folder, anything else is left alone", () => {
  assert.equal(expandHome("~", "/h"), "/h");
  assert.equal(expandHome("~/noodles", "/h"), join("/h", "noodles"));
  assert.equal(expandHome("/abs/~/x", "/h"), "/abs/~/x");
  assert.equal(expandHome("~other/x", "/h"), "~other/x");
  assert.equal(expandHome("rel", "/h"), "rel");
});

test("prepareGraphDir makes only the last folder: a missing parent is reported, not built", async () => {
  const root = await mkdtemp(join(tmpdir(), "nanoodle-mcp-prep-"));
  assert.equal(await prepareGraphDir(root), "exists");
  assert.equal(await prepareGraphDir(join(root, "noodles")), "created");
  assert.ok((await stat(join(root, "noodles"))).isDirectory());
  assert.equal(await prepareGraphDir(join(root, "typo", "noodles")), "missing");
  await assert.rejects(stat(join(root, "typo")));
  await writeFile(join(root, "file"), "x");
  assert.equal(await prepareGraphDir(join(root, "file")), "ENOTDIR");
});

test("graphDirsSignature changes when a graph file is added, rewritten or removed, or the folder goes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nanoodle-mcp-sig-"));
  const s0 = await graphDirsSignature([dir]);
  await writeFile(join(dir, "notes.txt"), "not a graph");
  assert.equal(await graphDirsSignature([dir]), s0, "unrelated files do not count");
  await writeFile(join(dir, "a.json"), "{}");
  const s1 = await graphDirsSignature([dir]);
  assert.notEqual(s1, s0);
  await writeFile(join(dir, "a.json"), "{ }");
  const s2 = await graphDirsSignature([dir]);
  assert.notEqual(s2, s1);
  await rm(dir, { recursive: true });
  assert.notEqual(await graphDirsSignature([dir]), s2);
});

test("watchGraphDirs: check() reloads once per change, and overlapping checks share one pass", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nanoodle-mcp-watch-"));
  let loads = 0;
  const w = watchGraphDirs({ dirs: [dir], initial: await graphDirsSignature([dir]), intervalMs: 60_000, onChange: async () => { loads++; } });
  try {
    assert.equal(await w.check(), false);
    await writeFile(join(dir, "a.json"), "{}");
    const [x, y] = await Promise.all([w.check(), w.check()]);
    assert.deepEqual([x, y], [true, true]);
    assert.equal(loads, 1);
    assert.equal(await w.check(), false);
  } finally { w.stop(); }
});

test("chooseStdioOutDir: with no --out and an unwritable default, outputs go to ~/nanoodle-out; a chosen --out is kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "nanoodle-mcp-outdir-"));
  const blocker = join(root, "not-a-dir");
  await writeFile(blocker, "x");
  const home = join(root, "home");
  await mkdir(home);
  const fell = await chooseStdioOutDir({ outFlag: undefined, cwdDefault: join(blocker, "nanoodle-out"), home });
  assert.deepEqual([fell.dir, fell.problem, fell.fellBack], [join(home, "nanoodle-out"), null, true]);
  const kept = await chooseStdioOutDir({ outFlag: join(blocker, "out"), cwdDefault: "unused", home });
  assert.deepEqual([kept.dir, kept.problem, kept.fellBack], [join(blocker, "out"), "ENOTDIR", false]);
  const fine = await chooseStdioOutDir({ outFlag: undefined, cwdDefault: join(root, "deep", "nanoodle-out"), home });
  assert.deepEqual([fine.dir, fine.fellBack], [join(root, "deep", "nanoodle-out"), false]);
  assert.equal(await outDirProblem(join(root, "deep", "nanoodle-out")), null, "nothing was created to check it");
  await assert.rejects(stat(join(root, "deep")));
});

test("stdio with no arguments or credentials starts, lists tools and answers the guide", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "nanoodle-mcp-nog-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const srv = start([], { cwd, env: { NANOGPT_API_KEY: "", NANOGPT_FALLBACK_API_KEY: "", NANO_SEED: "", NANO_PRIVATE_KEY: "" } });
  try {
    const hello = await init(srv);
    assert.match(hello.result.instructions, /started without --graphs/);
    assert.match(hello.result.instructions, /--graphs ~\/noodles/);
    assert.match(hello.result.instructions, /No NanoGPT API key/);
    assert.deepEqual(await names(srv), BUILT_INS);
    const guide = await srv.request("tools/call", { name: "noodle_guide", arguments: { format_only: true } });
    assert.equal(guide.result.isError, undefined);
    assert.ok(guide.result.content.length);
    assert.match(srv.stderr, /no --graphs folder given/);
  } finally { assert.equal(await srv.close(), 0); }
});

test("--serve still requires --graphs", async () => {
  const srv = start(["--serve", "127.0.0.1:0"]);
  const code = await srv.close();
  assert.equal(code, 1);
  assert.match(srv.stderr, /--graphs <dir> is required/);
});

test("stdio with a missing ~/noodles makes it, starts, and serves a workflow saved there later without a restart", async () => {
  const home = await mkdtemp(join(tmpdir(), "nanoodle-mcp-home-"));
  const out = await mkdtemp(join(tmpdir(), "nanoodle-mcp-later-out-"));
  const dir = join(home, "noodles");
  // "~/noodles" as a JSON client config passes it: no shell expands the "~".
  const srv = start(["--graphs", "~/noodles", "--out", out], { env: { HOME: home, USERPROFILE: home } });
  try {
    const hello = await init(srv);
    assert.ok((await stat(dir)).isDirectory(), "the folder was made");
    assert.match(srv.stderr, /created .*noodles/);
    assert.match(hello.result.instructions, /No saved workflows are loaded yet/);
    assert.match(hello.result.instructions, /no restart/);
    assert.deepEqual(await names(srv), BUILT_INS);

    // Saved from the editor: listed on the next tools/list, and announced by the poll.
    await writeFile(join(dir, "hello.json"), await readFile(join(FIXTURES, "hello-noodle.json")));
    assert.ok((await names(srv)).includes("hello"));
    await srv.waitFor((m) => m.method === "notifications/tools/list_changed");
    // A half-written download is skipped, not fatal; a removed file leaves the list.
    await writeFile(join(dir, "partial.json"), "{\"v\":1,");
    await rm(join(dir, "hello.json"));
    assert.deepEqual(await names(srv), BUILT_INS);
    assert.match(srv.stderr, /skipping partial\.json/);
    const again = await init(srv);
    assert.match(again.result.instructions, /One file in the --graphs folders could not be loaded as workflows: partial\.json/);
  } finally { assert.equal(await srv.close(), 0); }
});

test("stdio discovers, runs, reloads and removes the editor's .noodle download without restarting", async (t) => {
  const before = apiRequests.length;
  const dir = await mkdtemp(join(tmpdir(), "nanoodle-mcp-download-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const srv = start(["--graphs", dir, "--out", join(dir, "out")]);
  const file = join(dir, "Århus edit.NoOdLe");
  const bytes = await readFile(join(FIXTURES, "downloads", "editor.noodle"));
  const call = async () => (await srv.request("tools/call", { name: "rhus-edit", arguments: {} })).result.content;
  try {
    const hello = await init(srv);
    assert.deepEqual(await names(srv), BUILT_INS);
    await writeFile(file, bytes);
    assert.ok((await names(srv)).includes("rhus-edit"));
    assert.match(hello.result.instructions, /\.noodle/);
    await srv.waitFor(m => m.method === "notifications/tools/list_changed");
    assert.deepEqual(await call(), [{ type: "text", text: "blue / amber" }, { type: "text", text: "cost: $0.0000" }]);
    await writeFile(file, bytes.toString().replace("amber", "gold"));
    await names(srv);
    assert.equal((await call())[0].text, "blue / gold");
    await writeFile(file, '{"v":1,');
    assert.deepEqual(await names(srv), BUILT_INS);
    assert.match((await init(srv)).result.instructions, /Århus edit\.NoOdLe/);
    await writeFile(file, bytes);
    assert.ok((await names(srv)).includes("rhus-edit"));
    await rm(file);
    assert.deepEqual(await names(srv), BUILT_INS);
  } finally { assert.equal(await srv.close(), 0); }
  assert.deepEqual(apiRequests.slice(before).filter(request => request.startsWith("POST ")), []);
});

test("stdio with only unusable graph files starts and names them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nanoodle-mcp-bad-"));
  await writeFile(join(dir, "broken.json"), "{ not json");
  const srv = start(["--graphs", dir, "--out", dir]);
  try {
    const hello = await init(srv);
    assert.match(hello.result.instructions, /broken\.json/);
    assert.deepEqual(await names(srv), BUILT_INS);
  } finally { assert.equal(await srv.close(), 0); }
});

test("an --out the server cannot write refuses a run before any request leaves", async () => {
  const root = await mkdtemp(join(tmpdir(), "nanoodle-mcp-badout-"));
  const blocker = join(root, "file");
  await writeFile(blocker, "x");
  const out = join(blocker, "out");
  const srv = start(["--graphs", FIXTURES, "--out", out]);
  try {
    const hello = await init(srv);
    assert.match(hello.result.instructions, /cannot write its output folder/);
    const before = apiRequests.filter((r) => r.startsWith("POST")).length;
    const call = await srv.request("tools/call", { name: "poster", arguments: { Text: "a lighthouse" } });
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /^Nothing was run or spent: this server cannot save outputs to .*\(ENOTDIR\)\. Restart it with --out/);
    assert.equal(apiRequests.filter((r) => r.startsWith("POST")).length, before, "no provider request was sent");
    // The free helpers still answer.
    const guide = await srv.request("tools/call", { name: "noodle_guide", arguments: { format_only: true } });
    assert.equal(guide.result.isError, undefined);
  } finally { assert.equal(await srv.close(), 0); }
});

test("--max-usd with an API key says it caps nothing", async () => {
  const srv = start(["--graphs", FIXTURES, "--out", await mkdtemp(join(tmpdir(), "nanoodle-mcp-maxusd-")), "--max-usd", "0.5"]);
  try {
    await init(srv);
    assert.match(srv.stderr, /--max-usd caps wallet-mode invoices only/);
  } finally { await srv.close(); }
});
