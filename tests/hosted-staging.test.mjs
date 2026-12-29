import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Workflow } from "nanoodle";
import { PNG_DATA_URL } from "./fixtures/sdk/mock-server.mjs";
import { createHostedStaging, hostedStagingProblems, needsHostedStaging } from "../src/hosted-staging.mjs";
import { fittingRequests } from "../src/hosted-request-guards.mjs";
import { serveHttp } from "../src/http.mjs";
import { withHostedMedia } from "../src/tools.mjs";

const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
const publicBase = "https://media.example.test";
const bytes = Buffer.from(emptyWav(9600, 1, 8000).bytes);
const data = (mime, value) => "data:" + mime + ";base64," + Buffer.from(value).toString("base64");
const wav = data("audio/wav", bytes), clean = { nodeId: "out", type: "cleanvoice", port: "audio", value: wav };
const message = /public HTTPS server origin/;

function graph(type = "cleanvoice", source = "aupload", fields = {}, port = "audio") {
  return {
    nodes: [{ id: "in", type: source, fields: source === "aupload" ? { audio: wav } : {} }, { id: "out", type, fields }],
    links: [{ id: "wire", from: { node: "in", port }, to: { node: "out", port } }],
  };
}

function store(t, options) {
  const staging = createHostedStaging({ publicBase, ...options });
  t.after(staging.close);
  return staging;
}

async function server(t, origin = publicBase) {
  const log = [];
  const instance = await serveHttp({ host: "127.0.0.1", port: 0, publicBase: origin, name: "test", version: "0",
    commit: "offline", listTools: () => [], callTool: () => assert.fail(), log: line => log.push(line) });
  t.after(() => new Promise(resolve => instance.close(resolve)));
  const base = "http://127.0.0.1:" + instance.address().port;
  return { get: (url, options) => fetch(base + new URL(url).pathname + new URL(url).search, options), log };
}

test("a quote checks only definite link-only ports and requires a configured public HTTPS origin", () => {
  for (const g of [graph(), graph("splitsong"), graph("videosound", "vupload", {}, "video"),
    graph("remix", "aupload", { model: "minimax/music-cover", prompt: "test" })]) {
    assert.equal(needsHostedStaging(g), true);
    for (const base of [undefined, null, "http://localhost:1234", "https://test.local", "https://example.test/prefix", "https://user@media.example.test"]) {
      assert.match(hostedStagingProblems(g, { publicBase: base })[0], message);
    }
    assert.deepEqual(hostedStagingProblems(g, { publicBase }), []);
  }
  assert.deepEqual(hostedStagingProblems(graph("remix", "aupload", { model: "inline" })), []);
  assert.equal(needsHostedStaging(graph("transcribe")), false);
  assert.equal(needsHostedStaging(graph("vedit", "vupload", {}, "video")), false);
  const optional = graph();
  optional.nodes[0].fields.optional = true;
  assert.deepEqual(hostedStagingProblems(optional), []);
  const branch = graph();
  branch.links.push({ from: { node: "decision", port: "yes" }, to: { node: "out", port: "runIf" } });
  assert.deepEqual(hostedStagingProblems(branch), []);
});

test("quoted 3D processors stage active meshes and leave dynamic model choices alone", () => {
  const fields = { model: "tripo3d/segment" };
  const catalog = { model3d: [{ id: fields.model, architecture: { input_modalities: ["3d"] },
    supported_parameters: { parameters: { model_url: { description: "Public HTTPS link to a GLB" } } } }] };
  const needsOrigin = g => hostedStagingProblems(g, { catalog, publicBase: null });
  for (const source of ["mupload", "build3d", "model3d"]) {
    const g = graph("model3d", source, fields, "model");
    assert.match(needsOrigin(g)[0], message);
    assert.deepEqual(hostedStagingProblems(g, { catalog, publicBase }), []);
    assert.deepEqual(hostedStagingProblems(g, { catalog: {} }), []);
    assert.deepEqual(hostedStagingProblems(g, { catalog: { model3d: [{ id: fields.model,
      supported_parameters: { model_url: { description: "Public HTTPS link or data URL" } } }] } }), []);
  }
  for (const source of ["text", "choice", "split"]) {
    const g = graph("model3d", source, fields, "model");
    g.links[0].from.port = source === "split" ? "model" : "text";
    assert.deepEqual(needsOrigin(g), []);
  }
  const g = graph("model3d", "mupload", fields, "model");
  g.nodes[0].name = "Object";
  g.nodes[0].fields = { optional: true, url: "https://assets.example.test/item.glb" };
  assert.match(needsOrigin(g)[0], message);
  assert.deepEqual(hostedStagingProblems(g, { catalog, inputs: { Object: "" } }), []);
  delete g.nodes[0].fields.url;
  assert.deepEqual(needsOrigin(g), []);
  assert.match(hostedStagingProblems(g, { catalog, inputs: { Object: "https://assets.example.test/item.glb" } })[0], message);
});

test("only exact active capabilities serve immutable bytes, including HEAD and single media ranges", async t => {
  const { get, log } = await server(t), other = await server(t, "https://other.example.test");
  const staging = store(t), url = await staging.hostMedia(clean);
  assert.match(url, /^https:\/\/media\.example\.test\/stage\/[a-f0-9]{64}\.wav$/);
  assert.notEqual(await staging.hostMedia(clean), url);
  assert.equal(staging.resolveMedia(url), wav);
  const full = await get(url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-type"), "audio/wav");
  assert.equal(full.headers.get("content-length"), String(bytes.length));
  assert.match(full.headers.get("cache-control"), /no-store/);
  assert.equal(full.headers.get("access-control-allow-origin"), null);
  assert.equal(full.headers.get("x-content-type-options"), "nosniff");
  assert.match(full.headers.get("content-security-policy"), /sandbox/);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
  const head = await get(url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(bytes.length));
  assert.equal(await head.text(), "");
  for (const [range, from, to] of [["bytes=0-3", 0, 4], ["bytes=13-", 13, bytes.length], ["bytes=-16", bytes.length - 16, bytes.length]]) {
    const r = await get(url, { headers: { range } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), "bytes " + from + "-" + (to - 1) + "/" + bytes.length);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes.subarray(from, to));
  }
  for (const range of ["bytes=2-1", "bytes=12345678-", "bytes=-0", "bytes=0-1,5-6"]) {
    assert.equal((await get(url, { headers: { range } })).status, 416);
  }
  for (const altered of [url + "?a=1", url + ".html", url.slice(0, -4), url.replace(".wav", ".mp3")]) {
    assert.equal((await get(altered)).status, 404);
    assert.equal(staging.resolveMedia(altered), null);
  }
  for (const method of ["PUT", "POST", "DELETE", "OPTIONS"]) assert.equal((await get(url, { method })).status, 404);
  assert.equal((await other.get(url)).status, 404);
  staging.close();
  staging.close();
  assert.equal((await get(url)).status, 404);
  assert.equal(staging.resolveMedia(url), null);
  await assert.rejects(staging.hostMedia(clean), { name: "AbortError" });
  assert.equal(JSON.stringify(log).includes(new URL(url).pathname), false);
});

test("the SDK and pricing guard read only this run's file without network or cross-run reuse", async t => {
  const a = store(t), b = store(t), url = await a.hostMedia(clean);
  const forbidden = () => assert.fail("unexpected external read");
  assert.equal((await b.wrapFetch(forbidden)(url)).status, 404);
  const sent = await a.wrapFetch(forbidden)(new Request(url, { headers: { range: "bytes=0-3" } }));
  assert.equal(await sent.text(), "RIFF");
  const rule = { key: "audio", kind: "audio", forms: ["url"], seconds: 2 };
  const quote = { endpoint: "audio", type: "cleanvoice", media: [rule], expected: { input: "", duration: 60 } };
  const body = { model: "elevenlabs/audio-isolation", input: "", duration: 60, audio: url };
  const fits = (s, request = body) => fittingRequests([quote], request, { type: "cleanvoice", resolveMedia: s.resolveMedia });
  assert.equal((await fits(a)).size, 1);
  assert.equal((await fits(b)).size, 0);
  assert.equal((await fits(a, { ...body, audio: url + "?other" })).size, 0);
  rule.seconds = 1;
  assert.equal((await fits(a)).size, 0);
  rule.seconds = 2;
  a.close();
  assert.equal((await fits(a)).size, 0);
});

test("the SDK runs a real Split song upload with one mock submit, measures locally and releases the link", async t => {
  const { get } = await server(t), g = graph("splitsong");
  const calls = [];
  await withHostedMedia({ publicBase }, async ({ openStaging, resolveMedia }) => {
    const s = openStaging(g);
    const fake = async (url, init) => {
      assert.equal(init.method, "POST");
      assert.equal(new URL(url).pathname, "/api/v1/audio/speech");
      const body = JSON.parse(init.body);
      calls.push(body);
      assert.equal(body.duration, 2);
      assert.equal(resolveMedia(body.audio), wav);
      assert.deepEqual(Buffer.from(await (await get(body.audio)).arrayBuffer()), bytes);
      return Response.json({ url: "https://generated.example/vocals.wav", cost: 0 });
    };
    const wf = Workflow.fromJSON(g, { quiet: true, apiKey: "test-key", fetch: s.wrapFetch(fake), hostMedia: s.hostMedia });
    const result = await wf.run();
    assert.equal(result.nodes.out.out.vocals, "https://generated.example/vocals.wav");
    assert.equal(result.nodes.in.out.audio, wav);
    assert.equal(JSON.stringify(result.nodes).includes("/stage/"), false);
  });
  assert.equal(calls.length, 1);
  assert.equal((await get(calls[0].audio)).status, 404);
});

test("direct provider media can be signed, but caller URLs, text wires and endpoint responses cannot use this reader", async t => {
  const requests = [];
  const hostedTransport = { lookup: async () => [{ address: "93.184.216.34" }],
    request: async (url, ip, opts) => {
      requests.push({ url, ip, opts });
      return { status: 200, headers: { "content-type": "audio/wav" }, stream: Readable.from([bytes]) };
    } };
  const value = "https://cdn.example.test/recording.wav?fixture=token%2Fonly";
  const s = store(t, { graph: graph("cleanvoice", "music"), hostedTransport });
  const url = await s.hostMedia({ ...clean, value });
  assert.equal(url.includes("fixture"), false);
  assert.equal(s.resolveMedia(url), wav);
  assert.equal(requests[0].url.href, value);
  assert.equal(requests[0].opts.method, "GET");
  assert.equal(requests[0].opts.headers.authorization, undefined);
  assert.equal(requests[0].opts.headers.cookie, undefined);
  for (const src of ["aupload", "endpoint", "llm", "text", "decide"]) {
    const untrusted = store(t, { graph: graph("cleanvoice", src), hostedTransport });
    await assert.rejects(untrusted.hostMedia({ ...clean, value }), /direct provider/);
  }
  await assert.rejects(s.hostMedia({ ...clean, value: "https://localhost/recording?fixture=private" }), e => !e.message.includes("private"));
  assert.equal(requests.length, 1);
});

test("unsupported files and unconfigured, aborted or failed runs cannot publish or retain files", async t => {
  const s = store(t), controller = new AbortController();
  const aborted = store(t, { signal: controller.signal });
  const url = await aborted.hostMedia(clean);
  controller.abort();
  assert.equal(aborted.resolveMedia(url), null);
  await assert.rejects(aborted.hostMedia(clean));
  const noBase = store(t, { publicBase: null });
  await assert.rejects(noBase.hostMedia(clean), message);
  for (const value of ["file:///example", "/path", "blob:abc", wav + "junk", data("audio/wav", "<html>hello</html>"), data("audio/mpeg", bytes)]) {
    await assert.rejects(s.hostMedia({ ...clean, value }));
  }
  await assert.rejects(s.hostMedia({ ...clean, port: "url" }));
  await assert.rejects(s.hostMedia({ ...clean, port: "video" }));
  let resolve, failed;
  await assert.rejects(withHostedMedia({ publicBase }, async ({ openStaging, resolveMedia }) => {
    resolve = resolveMedia;
    failed = await openStaging(graph()).hostMedia(clean);
    throw new Error("offline fixture failure");
  }), /offline fixture failure/);
  assert.equal(resolve(failed), null);
});

test("image, video, audio and GLB links keep their type and exact bytes", async t => {
  const s = store(t), clip = data("video/mp4", await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url)));
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, scenes: [{}], scene: 0 }));
  const mesh = Buffer.alloc(20 + Math.ceil(json.length / 4) * 4, 32);
  mesh.write("glTF");
  mesh.writeUInt32LE(2, 4);
  mesh.writeUInt32LE(mesh.length, 8);
  mesh.writeUInt32LE(mesh.length - 20, 12);
  mesh.write("JSON", 16);
  json.copy(mesh, 20);
  for (const [type, port, value, ext] of [
    ["music", "image", PNG_DATA_URL, ".png"], ["vedit", "background", PNG_DATA_URL, ".png"],
    ["music", "video", clip, ".mp4"], ["videosound", "video", clip, ".mp4"],
    ["cleanvoice", "video", clip, ".mp4"], ["tvideo", "refvideo2", clip, ".mp4"],
    ["tts", "audio", wav, ".wav"], ["remix", "audio", wav, ".wav"], ["lipsync", "audio2", wav, ".wav"],
    ["model3d", "model", data("model/gltf-binary", mesh), ".glb"],
  ]) {
    const link = await s.hostMedia({ type, port, value });
    assert.ok(link.endsWith(ext));
    assert.equal(s.resolveMedia(link), value);
  }
});

test("a provider GET interrupted by closure cannot leave a late result behind", async t => {
  let finish, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const hostedTransport = { lookup: async () => ["93.184.216.34"], request: async () => {
    entered();
    return new Promise(resolve => { finish = resolve; });
  } };
  const s = store(t, { graph: graph("cleanvoice", "tts"), hostedTransport });
  const pending = s.hostMedia({ ...clean, value: "https://asset.example/track.wav" });
  await started;
  s.close();
  finish({ status: 200, headers: { "content-type": "audio/wav" }, stream: Readable.from([bytes]) });
  await assert.rejects(pending, { name: "AbortError" });
});
