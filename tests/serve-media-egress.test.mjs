/**
 * Media URLs a caller passes to a server reached over HTTP are fetched from
 * public addresses only (audit rails-1, and what the fix verifier found in
 * its second pass).
 *
 * The first fix refused plain http: media URLs over HTTP and said that this
 * kept loopback services, the LAN and cloud metadata out of reach. It did not:
 * the library downloads a media URL with the plain fetch, which follows
 * redirects anywhere, so on a free --serve listener an operator-saved
 * upload-to-output tool given https://<host>/redir.png (302 to
 * http://127.0.0.1/internal/secret.png), or https://127.0.0.1/ directly, had
 * the server GET the internal URL and publish the reply under /out/.
 *
 * What must hold on a registry built for HTTP (`remote: true`):
 *   - a caller's media URL that is, or redirects to, a loopback, private,
 *     link-local or metadata address fails the run, and no connection is
 *     made to that address;
 *   - an honest https media URL on a public address still runs, and its
 *     bytes are what the run publishes;
 *   - the bytes must be an image, audio or video container, recognised by
 *     their first bytes, and the library is given the type the bytes show,
 *     never the one the far end claims; a playlist, SVG, HTML or text is
 *     refused, as inline (data:) media and as a downloaded URL;
 *   - a saved tool that hands a caller's media to ffmpeg on this machine
 *     (decide, resize, frames...) takes that media only inline: the library
 *     names ffmpeg's input file after a URL's extension, so an https URL
 *     ending .m3u8 serving a playlist made ffmpeg read files on this server
 *     (fix verifier, pass 5);
 *   - URLs the caller did not pass (the provider, its media) are fetched as
 *     before;
 *   - stdio is unchanged.
 * Offline: NanoGPT is the fixture stand-in; the "internal service" is a
 * loopback listener that counts every connection it gets; public DNS and the
 * public host are injected into fetchPublicBytes.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { loadTools } from "../src/tools.mjs";
import { nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const PHOTO_GRAPH = { v: 1, nodes: [{ id: "u1", type: "upload", name: "Photo", fields: {} }], links: [] };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SECRET = "INTERNAL-ONLY-SECRET-from-loopback-service";

let nano, internal, internalPort, internalHttp, internalHttpPort, work;
let connections = 0;
const httpHits = [];

before(async () => {
  nano = nanoGptMock();
  await nano.listen();
  // Stands in for an https service on loopback: any TCP connection to it is the leak.
  internal = createServer((socket) => { connections++; socket.destroy(); });
  await new Promise((r) => internal.listen(0, "127.0.0.1", r));
  internalPort = internal.address().port;
  // A plain-http internal service a redirect would point at.
  internalHttp = createHttpServer((req, res) => { httpHits.push(`${req.method} ${req.url}`); res.writeHead(200, { "content-type": "image/png" }); res.end(SECRET); });
  await new Promise((r) => internalHttp.listen(0, "127.0.0.1", r));
  internalHttpPort = internalHttp.address().port;
  work = await mkdtemp(join(tmpdir(), "serve-media-egress-"));
});
after(async () => {
  internalHttp.closeAllConnections?.();
  await new Promise((r) => internalHttp.close(r));
  await new Promise((r) => internal.close(r));
  await nano.close();
});

async function registryFor(opts = {}) {
  const graphs = await mkdtemp(join(work, "graphs-"));
  const outDir = await mkdtemp(join(work, "out-"));
  await writeFile(join(graphs, "photo-echo.json"), JSON.stringify(PHOTO_GRAPH));
  const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir,
    publicBase: opts.remote ? "http://127.0.0.1:1" : null, log: () => {}, ...opts });
  return { registry, outDir };
}

const text = (r) => (r.content || []).map((c) => c.text || "").join("\n");
/** Published media files (the cost sidecar lives in the same directory). */
const published = async (dir) => (await readdir(dir)).filter((f) => f.startsWith("photo-echo"));

/** Run the saved tool; a failed run comes back as an error, not a result. */
async function photoEcho(registry, url) {
  try { return { result: await registry.callTool({ name: "photo-echo", arguments: { Photo: url } }) }; }
  catch (e) { return { error: e }; }
}

test("a caller's https media URL on loopback, link-local or metadata addresses is never contacted over HTTP", { timeout: 60_000 }, async () => {
  const { registry, outDir } = await registryFor({ remote: true });
  for (const url of [
    `https://127.0.0.1:${internalPort}/direct.png`,
    `HTTPS://127.0.0.1:${internalPort}/upper.png`,
    `https://localhost:${internalPort}/name.png`,
    `https://0x7f.1:${internalPort}/hex.png`,
    "https://169.254.169.254/latest/meta-data/iam",
    "https://[::ffff:127.0.0.1]/mapped.png",
    "https://10.0.0.1/lan.png",
  ]) {
    const before = connections;
    const { result, error } = await photoEcho(registry, url);
    const message = error ? String(error.message) : text(result);
    assert.equal(connections, before, `${url}: no connection to the internal address`);
    assert.ok(error || result.isError, `${url} must fail the run: ${message}`);
    assert.match(message, /only from a public address/, url);
  }
  assert.deepEqual(await published(outDir), [], "nothing was published under /out/");
});

test("a public https media URL that redirects to an internal address is refused at the redirect; an honest one runs", { timeout: 60_000 }, async () => {
  const dialed = [];
  // Public DNS and a public CDN, injected: cdn.example is a public address that
  // answers /redir.png with a redirect to the internal service and /ok.png with a PNG.
  const lookup = async (host) => (host === "cdn.example" ? [{ address: "93.184.216.34", family: 4 }] : [{ address: host, family: host.includes(":") ? 6 : 4 }]);
  const request = async (url, ip) => {
    dialed.push(`${ip} ${url.pathname}`);
    if (url.pathname === "/redir.png") return { status: 302, headers: { location: `http://127.0.0.1:${internalHttpPort}/internal/secret.png` }, stream: Readable.from([]) };
    if (url.pathname === "/meta.png") return { status: 301, headers: { location: "http://169.254.169.254/latest/meta-data/" }, stream: Readable.from([]) };
    return { status: 200, headers: { "content-type": "image/png" }, stream: Readable.from([PNG]) };
  };
  const { registry, outDir } = await registryFor({ remote: true, callerMediaOptions: { lookup, request } });
  for (const path of ["/redir.png", "/meta.png"]) {
    const { result, error } = await photoEcho(registry, `https://cdn.example${path}`);
    const message = error ? String(error.message) : text(result);
    assert.ok(error || result.isError, message);
    assert.match(message, /only from a public address/);
  }
  assert.deepEqual(httpHits, [], "the internal service got no request");
  assert.deepEqual(dialed, ["93.184.216.34 /redir.png", "93.184.216.34 /meta.png"], "only the public first hop was dialed");
  assert.deepEqual(await published(outDir), []);

  const { result, error } = await photoEcho(registry, "https://cdn.example/ok.png");
  assert.equal(error, undefined, error && error.message);
  assert.ok(!result.isError, text(result));
  const files = await published(outDir);
  assert.equal(files.length, 1, files.join(", "));
  assert.deepEqual(await readFile(join(outDir, files[0])), PNG, "the published bytes are the public URL's");
});

// The SDK tries file_url first. Refuse it without a charge so that these tests
// exercise the guarded local download and multipart upload fallback.
function refuseTranscriptLink(body) {
  assert.match(JSON.parse(body).file_url, /^https:\/\/cdn\.example\//);
  return Response.json({ error: { message: "please upload the file" } }, { status: 400 });
}

test("a caller's media keeps its type: a WAV clip reaches transcription as audio/wav, not the library's audio/mpeg default", { timeout: 60_000 }, async () => {
  // The public-address download returns bytes only; the library reads the media
  // type off the response, and a transcription step without one sends the clip as audio/mpeg.
  const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(32)]);
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const request = async () => ({ status: 200, headers: { "content-type": "audio/wav" }, stream: Readable.from([WAV]) });
  const CLIP_GRAPH = { v: 1, nodes: [
    { id: "a1", type: "aupload", name: "Clip", fields: {} },
    { id: "t1", type: "transcribe", name: "Words", fields: { model: "whisper-large-v3" } }],
    links: [{ id: "l1", from: { node: "a1", port: "audio" }, to: { node: "t1", port: "audio" } }] };
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    if (String(input).endsWith("/api/v1/audio/transcriptions")) {
      if (typeof init.body === "string") return refuseTranscriptLink(init.body);
      const file = init.body.get("file");
      sent.push(`${file.name} ${file.type}`);
      return new Response(JSON.stringify({ text: "hello" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(input, init);
  };
  try {
    const graphs = await mkdtemp(join(work, "graphs-"));
    await writeFile(join(graphs, "clip-words.json"), JSON.stringify(CLIP_GRAPH));
    const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir: await mkdtemp(join(work, "out-")),
      publicBase: "http://127.0.0.1:1", log: () => {}, remote: true, callerMediaOptions: { lookup, request } });
    const r = await registry.callTool({ name: "clip-words", arguments: { Clip: "https://cdn.example/clip.wav" } });
    assert.ok(!r.isError, text(r));
    assert.deepEqual(sent, ["audio.wav audio/wav"]);
  } finally { globalThis.fetch = realFetch; }
});

// The type the library gets is the bytes', never a far end's claim (no decision on a string a caller
// controls). An m4a clip (an ftyp container with an M4A brand) still reaches transcription as audio/mp4.
test("a caller's media is typed by its bytes, never by what the far end claims", { timeout: 60_000 }, async () => {
  const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypM4A "), Buffer.alloc(20)]);
  const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(32)]);
  const answers = {
    "/clip.m4a": { headers: { "content-type": "video/mp4" }, body: M4A },
    "/redirected.m4a": { status: 302, headers: { location: "https://cdn.example/clip.m4a", "content-type": "text/html" }, body: Buffer.alloc(0) },
    "/untyped.wav": { headers: {}, body: WAV },
    "/generic.wav": { headers: { "content-type": "application/octet-stream" }, body: WAV },
    "/claims-png.wav": { headers: { "content-type": "image/png" }, body: WAV },
  };
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const request = async (url) => {
    const a = answers[url.pathname];
    return { status: a.status || 200, headers: a.headers, stream: Readable.from([a.body]) };
  };
  const CLIP_GRAPH = { v: 1, nodes: [
    { id: "a1", type: "aupload", name: "Clip", fields: {} },
    { id: "t1", type: "transcribe", name: "Words", fields: { model: "whisper-large-v3" } }],
    links: [{ id: "l1", from: { node: "a1", port: "audio" }, to: { node: "t1", port: "audio" } }] };
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    if (String(input).endsWith("/api/v1/audio/transcriptions")) {
      if (typeof init.body === "string") return refuseTranscriptLink(init.body);
      sent.push(init.body.get("file").type);
      return new Response(JSON.stringify({ text: "hello" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(input, init);
  };
  try {
    const graphs = await mkdtemp(join(work, "graphs-"));
    await writeFile(join(graphs, "clip-words.json"), JSON.stringify(CLIP_GRAPH));
    const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir: await mkdtemp(join(work, "out-")),
      publicBase: "http://127.0.0.1:1", log: () => {}, remote: true, callerMediaOptions: { lookup, request } });
    for (const path of Object.keys(answers)) {
      const r = await registry.callTool({ name: "clip-words", arguments: { Clip: "https://cdn.example" + path } });
      assert.ok(!r.isError, text(r));
    }
    assert.deepEqual(sent, ["audio/mp4", "audio/mp4", "audio/wav", "audio/wav", "audio/wav"]);
  } finally { globalThis.fetch = realFetch; }
});

/** Bytes that are not an image, audio or video container, each dressed as one. */
const playlist = (seg) => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\n${seg}\n#EXT-X-ENDLIST\n`;
// An ID3 tag (ffmpeg skips it) with a playlist behind it: not an MP3.
const id3 = (body) => Buffer.concat([Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x0a", "latin1"), Buffer.alloc(10), Buffer.from(body)]);
const NOT_MEDIA = {
  "playlist": Buffer.from(playlist("/etc/hostname.ts")),
  "id3-playlist": id3(playlist("/etc/hostname.ts")),
  "svg": Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
  "html": Buffer.from("<!doctype html><title>x</title>"),
  "text": Buffer.from("file '/etc/hostname'\n"),
  "concat": Buffer.from("ffconcat version 1.0\nfile '/etc/hostname'\n"),
  "jpeg-start-then-text": Buffer.from("\xff\xd8\n#EXTM3U\n", "latin1"),
};

test("a caller's media URL must answer with an image, audio or video container; anything else is refused and nothing is published", { timeout: 60_000 }, async () => {
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const request = async (url) => {
    const name = url.pathname.slice(1);
    const body = name === "honest" ? PNG : NOT_MEDIA[name];
    // Every answer claims to be a PNG; the bytes decide.
    return { status: 200, headers: { "content-type": name === "honest" ? "text/html" : "image/png" }, stream: Readable.from([body]) };
  };
  const { registry, outDir } = await registryFor({ remote: true, callerMediaOptions: { lookup, request } });
  for (const name of Object.keys(NOT_MEDIA)) {
    const { result, error } = await photoEcho(registry, `https://cdn.example/${name}`);
    const message = error ? String(error.message) : text(result);
    assert.ok(error || result.isError, `${name} must fail the run: ${message}`);
    assert.match(message, /does not pass on anything else/, name);
  }
  assert.deepEqual(await published(outDir), [], "nothing was published under /out/");
  const { result, error } = await photoEcho(registry, "https://cdn.example/honest");
  assert.equal(error, undefined, error && error.message);
  assert.ok(!result.isError, text(result));
  const files = await published(outDir);
  assert.equal(files.length, 1, files.join(", "));
  assert.ok(files[0].endsWith(".png"), `typed by its bytes: ${files[0]}`);
});

test("inline media from a caller over HTTP must be a real container: playlists, SVG and text are refused before anything runs", async () => {
  const { registry } = await registryFor({ remote: true });
  const dataUrl = (bytes, mime = "image/png") => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  for (const [name, bytes] of Object.entries(NOT_MEDIA)) {
    await assert.rejects(registry.prepareCall({ name: "photo-echo", arguments: { Photo: dataUrl(bytes) } }), (e) => {
      assert.equal(e.mcpCode, -32602, name);
      assert.match(e.message, /not a file this server recognises/, name);
      return true;
    }, name);
  }
  await assert.rejects(registry.prepareCall({ name: "photo-echo", arguments: { Photo: "data:image/png,%E0%A4%A" } }), /not a file this server recognises/);
  // Real containers pass, whatever type the data: URL claims.
  const mp3 = id3(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0]));
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic"), Buffer.alloc(12)]);
  for (const bytes of [PNG, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), mp3, heic]) {
    await registry.prepareCall({ name: "photo-echo", arguments: { Photo: dataUrl(bytes, "application/octet-stream") } });
  }
  // stdio is unchanged: it passes a local caller's inline data on as given.
  const { registry: local } = await registryFor({ remote: false });
  await local.prepareCall({ name: "photo-echo", arguments: { Photo: dataUrl(NOT_MEDIA.playlist) } });
});

test("a saved tool that hands a caller's media to ffmpeg takes it only inline; an https URL is refused before it is fetched", { timeout: 60_000 }, async () => {
  const dialed = [];
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const request = async (url) => {
    dialed.push(url.pathname);
    return { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" }, stream: Readable.from([Buffer.from(playlist("/etc/hostname.ts"))]) };
  };
  const JUDGE_GRAPH = { v: 1, nodes: [
    { id: "u1", type: "upload", name: "Photo", fields: {} },
    { id: "d1", type: "decide", name: "Judge", fields: { model: "acme/decider", mode: "yesno", question: "Is it a cat?" } }],
    links: [{ id: "l1", from: { node: "u1", port: "image" }, to: { node: "d1", port: "img1" } }] };
  // The photo reaches ffmpeg only after another node hands it on (decide passes on the image it judged).
  const RESIZE_AFTER_PICK = { v: 1, nodes: [
    { id: "u1", type: "upload", name: "Photo", fields: {} }, { id: "u2", type: "upload", name: "Other", fields: {} },
    { id: "d1", type: "decide", name: "Pick", fields: { model: "acme/decider", mode: "pick" } },
    { id: "r1", type: "resize", name: "Thumb", fields: { w: 64, h: 64 } }],
    links: [{ id: "l1", from: { node: "u1", port: "image" }, to: { node: "d1", port: "img1" } },
      { id: "l2", from: { node: "u2", port: "image" }, to: { node: "d1", port: "img2" } },
      { id: "l3", from: { node: "d1", port: "image" }, to: { node: "r1", port: "image" } }] };
  // A photo that only a provider reads (by reference) may stay a URL.
  const EDIT_GRAPH = { v: 1, nodes: [
    { id: "u1", type: "upload", name: "Photo", fields: {} },
    { id: "e1", type: "edit", name: "Restyle", fields: { model: "test-edit-model", prompt: "make it night-time" } }],
    links: [{ id: "l1", from: { node: "u1", port: "image" }, to: { node: "e1", port: "image" } }] };
  const graphs = await mkdtemp(join(work, "graphs-"));
  await writeFile(join(graphs, "photo-judge.json"), JSON.stringify(JUDGE_GRAPH));
  await writeFile(join(graphs, "pick-thumb.json"), JSON.stringify(RESIZE_AFTER_PICK));
  await writeFile(join(graphs, "restyle.json"), JSON.stringify(EDIT_GRAPH));
  const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir: await mkdtemp(join(work, "out-")),
    publicBase: "http://127.0.0.1:1", log: () => {}, remote: true, callerMediaOptions: { lookup, request } });
  const refusedAsUrl = (e) => { assert.equal(e.mcpCode, -32602); assert.match(e.message, /must be a data: URL for this workflow/); return true; };
  for (const url of ["https://cdn.example/clip.m3u8", "https://cdn.example/photo.png"]) {
    await assert.rejects(registry.prepareCall({ name: "photo-judge", arguments: { Photo: url } }), refusedAsUrl, url);
    await assert.rejects(registry.callTool({ name: "photo-judge", arguments: { Photo: url } }), refusedAsUrl, url);
  }
  const PNG_DATA = "data:image/png;base64," + PNG.toString("base64");
  await assert.rejects(registry.callTool({ name: "pick-thumb", arguments: { Photo: PNG_DATA, Other: "https://cdn.example/b.png" } }), refusedAsUrl);
  assert.deepEqual(dialed, [], "no caller URL was fetched");
  // Inline, checked bytes are accepted where a URL is not; a URL is fine where only a provider reads it.
  await registry.prepareCall({ name: "photo-judge", arguments: { Photo: PNG_DATA } });
  await registry.prepareCall({ name: "restyle", arguments: { Photo: "https://cdn.example/photo.png" } });
  await assert.rejects(registry.prepareCall({ name: "photo-judge", arguments: { Photo: "data:image/png;base64," + Buffer.from(playlist("/etc/hostname.ts")).toString("base64") } }),
    /not a file this server recognises/);

  // A caller's own graph on a listener whose operator turned the graph checks off gets the same media rule, and price_noodle says so.
  const unsafe = await loadTools({ dirs: [], apiKey: "test-key", baseUrl: nano.url, outDir: await mkdtemp(join(work, "out-")),
    publicBase: "http://127.0.0.1:1", log: () => {}, remote: true, allowUnsafeGraphs: true, callerMediaOptions: { lookup, request } });
  const args = { graph: JUDGE_GRAPH, inputs: { Photo: "https://cdn.example/clip.m3u8" } };
  await assert.rejects(unsafe.callTool({ name: "run_noodle", arguments: args }), refusedAsUrl);
  const priced = await unsafe.callTool({ name: "price_noodle", arguments: args });
  assert.equal(priced.structuredContent.thisServer.ok, false);
  assert.match(JSON.stringify(priced.structuredContent.thisServer.refusals), /must be a data: URL for this workflow/);
  assert.deepEqual(dialed, []);
});

test("lipsync trims a caller's audio with ffmpeg, so its audio comes only inline; its image, which only the provider reads, may stay a URL", { timeout: 60_000 }, async () => {
  const dialed = [];
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const request = async (url) => { dialed.push(url.pathname); return { status: 200, headers: {}, stream: Readable.from([PNG]) }; };
  const AVATAR_GRAPH = { v: 1, nodes: [
    { id: "a1", type: "aupload", name: "Voice", fields: {} }, { id: "u1", type: "upload", name: "Face", fields: {} },
    { id: "s1", type: "lipsync", name: "Talk", fields: { model: "acme/avatar" } }],
    links: [{ id: "l1", from: { node: "a1", port: "audio" }, to: { node: "s1", port: "audio" } },
      { id: "l2", from: { node: "u1", port: "image" }, to: { node: "s1", port: "image" } }] };
  const graphs = await mkdtemp(join(work, "graphs-"));
  await writeFile(join(graphs, "avatar.json"), JSON.stringify(AVATAR_GRAPH));
  const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir: await mkdtemp(join(work, "out-")),
    publicBase: "http://127.0.0.1:1", log: () => {}, remote: true, callerMediaOptions: { lookup, request } });
  const WAV_DATA = "data:audio/wav;base64," + Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(32)]).toString("base64");
  for (const url of ["https://cdn.example/voice.m3u8", "https://cdn.example/voice.mp3"]) {
    await assert.rejects(registry.prepareCall({ name: "avatar", arguments: { Voice: url, Face: "https://cdn.example/face.png" } }),
      (e) => { assert.equal(e.mcpCode, -32602); assert.match(e.message, /input "Voice" must be a data: URL for this workflow/); return true; }, url);
  }
  await registry.prepareCall({ name: "avatar", arguments: { Voice: WAV_DATA, Face: "https://cdn.example/face.png" } });
  assert.deepEqual(dialed, [], "no caller URL was fetched");
});

test("every engine node type is sorted by whether it reads a caller's media on this machine", async () => {
  const { NODE_TYPES } = await import("nanoodle");
  const { LOCAL_MEDIA_STEPS, LOCAL_STEPS_WITHOUT_MEDIA, PROVIDER_STEPS_READING_MEDIA, PROVIDER_STEPS_SENDING_MEDIA } = await import("../src/tools.mjs");
  const reading = new Set(LOCAL_MEDIA_STEPS), without = new Set(LOCAL_STEPS_WITHOUT_MEDIA), sending = new Set(PROVIDER_STEPS_SENDING_MEDIA);
  for (const [type, spec] of Object.entries(NODE_TYPES)) {
    // A local step is counted as reading media unless it is listed as reading none, so only provider steps need sorting by hand.
    if (spec.local) assert.ok(reading.has(type) !== without.has(type), `${type}: a local step either reads media here or is listed as reading none`);
    else assert.ok(Object.hasOwn(PROVIDER_STEPS_READING_MEDIA, type) !== sending.has(type),
      `${type}: a new provider step; add it to PROVIDER_STEPS_READING_MEDIA if it runs ffmpeg or another local reader on its media, else to PROVIDER_STEPS_SENDING_MEDIA`);
  }
  for (const type of [...without, ...sending, ...Object.keys(PROVIDER_STEPS_READING_MEDIA)]) assert.ok(Object.hasOwn(NODE_TYPES, type), `${type} is an engine node type`);
  // render3d renders a 3D model with a local browser and may encode video with ffmpeg.
  for (const type of ["resize", "vframes", "combine", "soundtrack", "trim", "extractaudio", "inpaint", "decide", "lipsync", "slice-3d", "sprite-stack-render", "render3d",
    "game", "draw2d", "build3d", "trainnet", "circuit", "case", "program", "splitsong", "videosound"]) {
    assert.ok(reading.has(type), `${type} reads media on this machine`);
  }
});

test("stdio is unchanged: a local caller's media URL is fetched with the plain fetch", { timeout: 60_000 }, async () => {
  const { registry, outDir } = await registryFor({ remote: false });
  const before = httpHits.length;
  const { result, error } = await photoEcho(registry, `http://127.0.0.1:${internalHttpPort}/local.png`);
  assert.equal(error, undefined, error && error.message);
  assert.ok(!result.isError, text(result));
  assert.equal(httpHits.length, before + 1, "stdio fetched the operator's own loopback URL, as before");
  assert.equal((await published(outDir)).length, 1);
});
