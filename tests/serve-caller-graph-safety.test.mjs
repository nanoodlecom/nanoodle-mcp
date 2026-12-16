/**
 * Every HTTP listener, paid or free, treats its callers as strangers
 * (audit rails-1, e2e-1, intake-10). Before this, a free `--serve` listener
 * ran any caller graph unchecked: an upload node fed a server path read that
 * file and published it under /out/, an endpoint node POSTed to loopback and
 * returned the reply, share links were followed to any URL and inflated
 * without a size cap.
 *
 * What must hold on a registry built for HTTP (`remote: true`):
 *   - run_noodle and price_noodle refuse caller graphs that fail the
 *     paid-server checks (endpoint, upload, local-media nodes...), unless the
 *     operator opted out for a trusted network (`allowUnsafeGraphs`);
 *   - media inputs never name a file on this server, for run_noodle and for
 *     saved tools, whatever the opt-out says;
 *   - no share link is resolved over the network, and a link's graph is
 *     size-checked before it is inflated;
 *   - honest graphs and share links still run;
 *   - a free listener applies the same check as a paid one, and no refusal
 *     depends on a message's text (a node's name is the caller's to choose).
 * stdio (`remote` unset) keeps reading local files and following short links.
 * Offline: NanoGPT is the fixture stand-in; the "internal service" is a
 * loopback probe that records every request it gets.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Workflow } from "nanoodle";
import { loadTools, editorShareUrl } from "../src/tools.mjs";
import { readGraphArgs } from "../src/custom-workflow.mjs";
import { WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "nanoodle-mcp.mjs");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET_TEXT = "NANO_SEED=00000000000000000000000000000000DUMMYNOTREAL0000000000000000\n";
const PNG_1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const FILE_GRAPH = { v: 1, nodes: [{ id: "u1", type: "upload", name: "Photo", fields: {} }], links: [] };
const PNG_DATA = "data:image/png;base64," + PNG_1.toString("base64");
// A caller's photo read by a vision model: refused by the paid rules (no output limit, caller media), honest on a free listener.
const VISION_GRAPH = { v: 1, nodes: [
  { id: "u1", type: "upload", name: "Photo", fields: {} },
  { id: "v1", type: "vision", name: "Look", fields: { model: "z-ai/glm-5.3-flash", q: "What is in this photo?" } }],
  links: [{ id: "l1", from: { node: "u1", port: "image" }, to: { node: "v1", port: "image" } }] };

let nano, probe, probeUrl, work, secret;
const hits = [];

const endpointGraph = () => ({ v: 1, nodes: [
  { id: "t1", type: "text", name: "Q", fields: { text: "hello" } },
  { id: "e1", type: "endpoint", name: "Hook", fields: { url: probeUrl + "/admin/v1/chat/completions", mode: "chat", model: "x" } }],
  links: [{ id: "l1", from: { node: "t1", port: "text" }, to: { node: "e1", port: "text" } }] });

before(async () => {
  nano = nanoGptMock();
  await nano.listen();
  probe = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    hits.push(`${req.method} ${req.url}`);
    // Looks like a share-link redirect and like an OpenAI chat reply, so
    // whichever way the server was tricked into calling it, it would "work".
    res.writeHead(200, { "content-type": "application/json", location: "https://nanoodle.com/#g=" + gzipSync(JSON.stringify(FILE_GRAPH)).toString("base64url") });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "INTERNAL-ONLY-REPLY-7f3a" } }] }));
  });
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  probeUrl = `http://127.0.0.1:${probe.address().port}`;
  work = await mkdtemp(join(tmpdir(), "caller-graph-safety-"));
  secret = join(work, "operator.env");
  await writeFile(secret, SECRET_TEXT);
  await writeFile(join(work, "photo.png"), PNG_1);
});
after(async () => {
  probe.closeAllConnections?.();
  await new Promise((r) => probe.close(r));
  await nano.close();
});

async function registryFor(opts = {}) {
  const graphs = await mkdtemp(join(work, "graphs-"));
  const outDir = await mkdtemp(join(work, "out-"));
  await writeFile(join(graphs, "photo-echo.json"), JSON.stringify(FILE_GRAPH));
  await writeFile(join(graphs, "idea-poster.json"), JSON.stringify(WORKED_GRAPH));
  // The bin gives every HTTP listener a public base for /out/ links; stdio has none.
  const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir,
    publicBase: opts.remote ? "http://127.0.0.1:1" : null, log: () => {}, ...opts });
  return { registry, outDir };
}

/** Every byte the server wrote under its public /out/ directory. */
async function published(outDir) {
  let names = [];
  try { names = await readdir(outDir); } catch { return ""; }
  const parts = await Promise.all(names.map((n) => readFile(join(outDir, n), "latin1").catch(() => "")));
  return parts.join("\n");
}

const text = (r) => (r.content || []).map((c) => c.text || "").join("\n");

test("HTTP run_noodle refuses an upload node fed a server path, inline or as a share link; nothing is published", async () => {
  const { registry, outDir } = await registryFor({ remote: true });
  for (const args of [
    { graph: FILE_GRAPH, inputs: { Photo: secret } },
    { url: editorShareUrl(JSON.stringify(FILE_GRAPH)), inputs: { Photo: secret } },
  ]) {
    await assert.rejects(registry.callTool({ name: "run_noodle", arguments: args }), (e) => {
      assert.match(e.message, /upload/);
      assert.doesNotMatch(e.message, /DUMMYNOTREAL/);
      return true;
    });
  }
  assert.doesNotMatch(await published(outDir), /DUMMYNOTREAL/);
});

test("HTTP saved tools never read a server path: same refusal for a real and a missing file, at quote time too", async () => {
  // hosted + remote is exactly what a --charge-usd listener builds; prepareCall is its quote-time validate.
  for (const opts of [{ remote: true }, { remote: true, hosted: true }, { remote: true, allowUnsafeGraphs: true }]) {
    const { registry, outDir } = await registryFor(opts);
    const refusals = [];
    for (const path of [secret, join(work, "missing.env"), ` ${secret}`, `file://${secret}`]) {
      const call = { name: "photo-echo", arguments: { Photo: path } };
      await assert.rejects(registry.prepareCall(call), (e) => { assert.equal(e.mcpCode, -32602); return true; });
      await assert.rejects(registry.callTool(call), (e) => {
        assert.equal(e.mcpCode, -32602);
        assert.match(e.message, /does not read local files/);
        refusals.push(e.message);
        return true;
      });
    }
    assert.equal(new Set(refusals).size, 1, "a missing path and a real one get the same answer");
    assert.doesNotMatch(await published(outDir), /DUMMYNOTREAL/);
  }
});

test("HTTP run_noodle refuses an endpoint node: the server never reaches the internal service", async () => {
  const { registry } = await registryFor({ remote: true });
  const before = hits.length;
  await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph: endpointGraph() } }), (e) => {
    assert.match(e.message, /endpoint/);
    assert.doesNotMatch(e.message, /INTERNAL-ONLY-REPLY/);
    return true;
  });
  assert.deepEqual(hits.slice(before), []);
});

test("a free listener's own refusals speak for this server, not for a paid server it is not", async () => {
  // Final verification (2026-12-14): a free --serve caller was told an endpoint node "is not allowed
  // on a paid server". What a NEAR-paid server would refuse is still listed as such, apart.
  const { registry } = await registryFor({ remote: true });
  const priced = await registry.callTool({ name: "price_noodle", arguments: { graph: endpointGraph() } });
  const here = priced.structuredContent.thisServer.refusals.find((r) => r.code === "NODE_NOT_ALLOWED");
  assert.match(here.message, /node "Hook" \(endpoint\) is not allowed on this server: .* custom endpoints are not offered on this server/);
  assert.doesNotMatch(priced.structuredContent.thisServer.refusals.map((r) => r.message).join("\n"), /paid server/);
  const near = (priced.structuredContent.safety || priced.structuredContent.pricing.safety).refusals.find((r) => r.code === "NODE_NOT_ALLOWED");
  assert.match(near.message, /is not allowed on a paid server/, "the NEAR-paid view keeps its own wording");
  await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph: endpointGraph() } }), (e) => {
    assert.match(e.message, /node "Hook" \(endpoint\) is not allowed on this server/);
    assert.doesNotMatch(e.message, /paid server/);
    assert.match(e.refusals[0].message, /is not allowed on this server/);
    return true;
  });
});

test("HTTP run_noodle and price_noodle never resolve a share link over the network (bare short links and '#x#g=' look-alikes)", async () => {
  const { registry } = await registryFor({ remote: true });
  const payload = gzipSync(JSON.stringify(WORKED_GRAPH)).toString("base64url");
  const before = hits.length;
  for (const url of [`${probeUrl}/s`, `${probeUrl}/s#x#g=${payload}`, `${probeUrl}/s#x`]) {
    await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { url } }), (e) => {
      assert.match(e.message, /short link/);
      return true;
    });
    const priced = await registry.callTool({ name: "price_noodle", arguments: { url } });
    assert.equal(priced.structuredContent.safety.ok, false, url);
  }
  assert.deepEqual(hits.slice(before), [], "the probe saw no request");
});

test("HTTP run_noodle size-checks a share link before inflating it", async () => {
  const { registry } = await registryFor({ remote: true });
  const big = { v: 1, nodes: [{ id: "t", type: "text", name: "Big", fields: { text: "a".repeat(1_000_000) } }], links: [] };
  const url = "https://nanoodle.com/#g=" + gzipSync(JSON.stringify(big)).toString("base64url");
  assert.ok(url.length < 400_000, "a small link");
  await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { url } }), /too large/);
});

test("HTTP honest callers keep working: inline graph, share link, data: and https media inputs", async () => {
  const { registry } = await registryFor({ remote: true });
  for (const args of [
    { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } },
    { url: editorShareUrl(JSON.stringify(WORKED_GRAPH)), inputs: { Idea: "a lighthouse at dawn" } },
  ]) {
    const r = await registry.callTool({ name: "run_noodle", arguments: args });
    assert.ok(!r.isError, text(r));
    assert.match(text(r), /http:\/\/127\.0\.0\.1:1\/out\/run_noodle-/);
  }
  const echoed = await registry.callTool({ name: "photo-echo", arguments: { Photo: "data:image/png;base64," + PNG_1.toString("base64") } });
  assert.match(text(echoed), /\/out\/photo-echo-Photo-/);
  // An https URL is still accepted at validation; it is never read as a path.
  await registry.prepareCall({ name: "photo-echo", arguments: { Photo: "https://example.com/p.png" } });
  const priced = await registry.callTool({ name: "price_noodle", arguments: { graph: WORKED_GRAPH, inputs: { Idea: "x" } } });
  assert.equal(priced.structuredContent.pricing.safety.ok, true);
  assert.match(priced.structuredContent.note, /operator's NanoGPT balance/);
});

test("HTTP tool schemas stop advertising file paths and short links", async () => {
  const { registry } = await registryFor({ remote: true });
  const tools = registry.listTools();
  const echo = tools.find((t) => t.name === "photo-echo");
  assert.doesNotMatch(echo.inputSchema.properties.Photo.description, /file path/);
  assert.match(echo.inputSchema.properties.Photo.description, /https/);
  const run = tools.find((t) => t.name === "run_noodle");
  assert.doesNotMatch(run.description, /TinyURL|da\.gd/);
  assert.doesNotMatch(run.inputSchema.properties.url.description, /TinyURL|da\.gd/);
  assert.doesNotMatch(run.inputSchema.properties.inputs.description, /file path/);
  // stdio keeps its local-file contract.
  const { registry: local } = await registryFor();
  const localEcho = local.listTools().find((t) => t.name === "photo-echo");
  assert.match(localEcho.inputSchema.properties.Photo.description, /file path or https URL/);
});

test("allowUnsafeGraphs (trusted networks only) runs any node type, but still never reads server paths or follows short links", async () => {
  const { registry, outDir } = await registryFor({ remote: true, allowUnsafeGraphs: true });
  const before = hits.length;
  const r = await registry.callTool({ name: "run_noodle", arguments: { graph: endpointGraph() } });
  assert.match(text(r), /INTERNAL-ONLY-REPLY-7f3a/, "the operator chose to let callers reach internal services");
  assert.deepEqual(hits.slice(before), ["POST /admin/v1/chat/completions"]);
  await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph: FILE_GRAPH, inputs: { Photo: secret } } }),
    (e) => { assert.equal(e.mcpCode, -32602); assert.match(e.message, /does not read local files/); return true; });
  await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { url: `${probeUrl}/s` } }), /short link/);
  assert.equal(hits.length, before + 1);
  assert.doesNotMatch(await published(outDir), /DUMMYNOTREAL/);
});

// A caller names its nodes, and every refusal text carries the node's name. A free listener
// used to drop the modelOpts refusal by matching its text, so a node NAMED after that text lost
// its other refusals too: an upload node holding an internal URL in its own field passed, the
// server fetched the URL and published the reply under /out/ (fix verifier, pass 5). Every HTTP
// listener now applies the paid-server check unchanged; nothing is decided by a message's text.
const MAGIC = "Photo: fields.modelOpts is sent to the provider as-is";
const smuggled = () => {
  const internal = (path) => `${probeUrl}${path}`;
  return {
    sink: { v: 1, nodes: [{ id: "u1", type: "upload", name: MAGIC, fields: { image: internal("/b/secret.png") } }], links: [] },
    metadata: { v: 1, nodes: [{ id: "u1", type: "upload", name: MAGIC, fields: { image: "http://169.254.169.254/latest/meta-data/x.png" } }], links: [] },
    intoDecide: { v: 1, nodes: [
      { id: "u1", type: "upload", name: MAGIC, fields: { image: internal("/c/secret.png") } },
      { id: "d1", type: "decide", name: "Judge", fields: { model: "acme/decider", mode: "yesno", question: "ok?" } }],
      links: [{ id: "l1", from: { node: "u1", port: "image" }, to: { node: "d1", port: "img1" } }] },
    audioIntoLlm: { v: 1, nodes: [
      { id: "a1", type: "aupload", name: "Clip: fields.extraJson is sent to the provider as-is", fields: { audio: internal("/d/secret.wav") } },
      { id: "l1", type: "llm", name: "Hear", fields: { model: "z-ai/glm-5.3-flash", prompt: "Transcribe exactly.", maxTokens: 50 } }],
      links: [{ id: "w1", from: { node: "a1", port: "audio" }, to: { node: "l1", port: "audio" } }] },
    // The opaque-field refusal itself, named after other refusal texts, is not dropped either.
    meshNamed: { v: 1, nodes: [{ id: "m1", type: "model3d", name: 'x: fields.modelOpts is sent to the provider as-is; upload',
      fields: { model: "tripo3d", prompt: "a lighthouse", modelOpts: { texture_url: internal("/t.png") } } }], links: [] },
  };
};

test("no refusal depends on what a caller names a node: a node named after a refusal text is still refused, and nothing is fetched", async () => {
  // `unpaid` is what the bin passed a free listener before this fix. It is no longer an option: passing it changes nothing.
  for (const opts of [{ remote: true, unpaid: true }, { remote: true }]) {
    const { registry, outDir } = await registryFor(opts);
    const before = hits.length;
    for (const [name, graph] of Object.entries(smuggled())) {
      await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph } }), (e) => {
        assert.ok(Array.isArray(e.refusals) && e.refusals.length > 0, `${name}: ${e.message}`);
        assert.match(e.message, /safety checks/, name);
        return true;
      }, name);
      const priced = await registry.callTool({ name: "price_noodle", arguments: { graph } });
      assert.equal(priced.structuredContent.thisServer.ok, false, `${name}: price_noodle says what run_noodle does`);
    }
    assert.deepEqual(hits.slice(before), [], "the internal probe saw no request");
    assert.equal(await published(outDir), "", "nothing was published under /out/");
  }
});

test("a free listener holds callers' graphs to the same checks as a NEAR-paid server: upload, vision and modelOpts are refused", async () => {
  const { registry } = await registryFor({ remote: true });
  const snet = JSON.parse(await readFile(join(ROOT, "integrations/singularitynet/nanoodle_snet/workflows.json"), "utf8"));
  const outcome = async (args) => {
    try { await registry.prepareRunNoodle(args); return "accepted"; } catch (e) { return (e.refusals || []).map((r) => `${r.code}:${r.type}`).join(",") || e.message; }
  };
  // The shipped SingularityNET photo and video services take the caller's media through upload nodes.
  for (const [name, entry] of Object.entries(snet)) {
    if (!/^0[1-4]-/.test(name)) continue;
    const url = typeof entry === "string" ? entry : entry.url;
    const wf = new Workflow((await readGraphArgs({ url }, { allowShortLinks: false })).graph, { quiet: true });
    const inputs = Object.fromEntries(wf.inputs.map((i) => [i.key, i.kind === "image" ? PNG_DATA : (i.options?.[0] ?? "a lighthouse")]));
    assert.match(await outcome({ url, inputs }), /NODE_NOT_ALLOWED:[av]?upload/, name);
  }
  const mesh = JSON.parse(await readFile(join(ROOT, "tests/fixtures/hosted/idea-to-3d-model.noodle-graph.json"), "utf8"));
  const meshInputs = Object.fromEntries(new Workflow(mesh, { quiet: true }).inputs.map((i) => [i.key, "a lighthouse"]));
  assert.equal(await outcome({ graph: mesh, inputs: meshInputs }), "UNSAFE_FIELD:model3d");
  assert.match(await outcome({ graph: VISION_GRAPH, inputs: { Photo: PNG_DATA } }), /NODE_NOT_ALLOWED:upload/);
  const priced = await registry.callTool({ name: "price_noodle", arguments: { graph: VISION_GRAPH, inputs: { Photo: PNG_DATA } } });
  assert.equal(priced.structuredContent.thisServer.ok, false);
  assert.doesNotMatch(registry.listTools().find((t) => t.name === "run_noodle").description, /vision nodes|upload nodes/);
});

test("stdio is unchanged: a local media path is read and a run is not filtered", async () => {
  const { registry, outDir } = await registryFor();
  const r = await registry.callTool({ name: "run_noodle", arguments: { graph: FILE_GRAPH, inputs: { Photo: join(work, "photo.png") } } });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /Photo: saved /);
  assert.ok((await readdir(outDir)).some((n) => n.endsWith(".png")));
});

/** Start the real bin on a free port; resolve once it is listening. */
async function startBin(args, env = {}) {
  const port = await new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const graphs = await mkdtemp(join(work, "bin-graphs-"));
  await writeFile(join(graphs, "idea-poster.json"), JSON.stringify(WORKED_GRAPH));
  const child = spawn(process.execPath, [BIN, "--graphs", graphs, "--out", await mkdtemp(join(work, "bin-out-")),
    "--serve", `127.0.0.1:${port}`, ...args], {
    env: { PATH: process.env.PATH, HOME: work, NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: nano.url, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => { stderr += c; });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not listen\n" + stderr)), 20_000);
    const wait = () => { if (stderr.includes("MCP over HTTP")) { clearTimeout(t); resolve(); } };
    child.stderr.on("data", wait);
    wait();
    child.once("exit", (code) => { clearTimeout(t); reject(new Error("exited " + code + "\n" + stderr)); });
  });
  const rpc = async (method, params) => (await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  })).json();
  return { child, rpc, stderr: () => stderr };
}

test("bin: a free --serve listener refuses the audit's file-read and internal-POST calls", { timeout: 60_000 }, async () => {
  const { child, rpc, stderr } = await startBin([]);
  try {
    const before = hits.length;
    // The default free listener applies the paid-server check: upload nodes are refused before any input is read.
    const file = await rpc("tools/call", { name: "run_noodle", arguments: { graph: FILE_GRAPH, inputs: { Photo: secret } } });
    assert.equal(file.result && file.result.isError, true, JSON.stringify(file));
    assert.match(JSON.stringify(file), /upload/);
    assert.doesNotMatch(JSON.stringify(file), /\/out\/|DUMMYNOTREAL/);
    const ssrf = await rpc("tools/call", { name: "run_noodle", arguments: { graph: endpointGraph() } });
    assert.equal(ssrf.result.isError, true);
    assert.doesNotMatch(JSON.stringify(ssrf), /INTERNAL-ONLY-REPLY/);
    // A node named after a refusal text, holding an internal URL in its own field (fix verifier, pass 5).
    for (const [name, graph] of Object.entries(smuggled())) {
      const r = await rpc("tools/call", { name: "run_noodle", arguments: { graph } });
      assert.equal(r.result && r.result.isError, true, `${name}: ${JSON.stringify(r).slice(0, 400)}`);
      assert.doesNotMatch(JSON.stringify(r), /\/out\//, name);
      const priced = await rpc("tools/call", { name: "price_noodle", arguments: { graph } });
      assert.equal(priced.result.structuredContent.thisServer.ok, false, name);
    }
    const seen = await rpc("tools/call", { name: "run_noodle", arguments: { graph: VISION_GRAPH, inputs: { Photo: PNG_DATA } } });
    assert.equal(seen.result && seen.result.isError, true, JSON.stringify(seen).slice(0, 400));
    assert.deepEqual(hits.slice(before), [], "the internal probe saw no request");
    const ok = await rpc("tools/call", { name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: { Idea: "an otter" } } });
    assert.ok(!ok.result.isError, JSON.stringify(ok));
    assert.match(stderr(), /run_noodle: .*paid-server safety checks/);
  } finally { child.kill("SIGKILL"); }
});

test("bin: --allow-unsafe-graphs is loud, and only accepted on a free --serve listener", { timeout: 60_000 }, async () => {
  const { child, stderr } = await startBin(["--allow-unsafe-graphs"]);
  try {
    assert.match(stderr(), /WARNING.*--allow-unsafe-graphs/);
    assert.match(stderr(), /trusted network/);
  } finally { child.kill("SIGKILL"); }
  const refuse = (args) => new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, "--graphs", work, ...args], {
      env: { PATH: process.env.PATH, HOME: work, NANOGPT_API_KEY: "test-key" }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr.setEncoding("utf8");
    c.stderr.on("data", (d) => { err += d; });
    c.once("exit", (code) => resolve({ code, err }));
  });
  for (const args of [["--allow-unsafe-graphs"], ["--allow-unsafe-graphs", "--serve", "127.0.0.1:1", "--charge-usd", "0.05"],
    // The NanoUSD door sells runs from the same registry: a paid listener too.
    ["--allow-unsafe-graphs", "--serve", "127.0.0.1:1", "--nanusd-serve", "127.0.0.1:2", "--nanusd-public-url", "https://nanusd.example.test"]]) {
    const { code, err } = await refuse(args);
    assert.notEqual(code, 0);
    assert.match(err, /--allow-unsafe-graphs only applies to a free --serve listener/);
  }
});
