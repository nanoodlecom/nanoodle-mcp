// The SDK and hosted request guards are real. No test resolves outside this
// file, opens a socket, uses a wallet or submits work to an actual provider.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { Workflow } from "nanoodle";
import { endpointPreflight, hostedEndpointProblems, withHostedEndpoints } from "../src/hosted-endpoint.mjs";
import { guardCostReports } from "../src/provider-costs.mjs";
import { withHostedRun, hostedRunOptions } from "../src/hosted-run.mjs";

const dest = "https://echo.example.test/v1/chat/completions";
const origin = "https://mcp.nanoodle.com";
const provider = "https://models.example.test";
const ip = "93.184.216.34";
const grant = {
  "access-control-allow-origin": origin,
  "access-control-allow-methods": "GET, POST",
  "access-control-allow-headers": "Content-Type, X-Nanoodle-Endpoint",
};
const node = (mode = "json", fields = {}, id = "result") =>
  ({ id, type: "endpoint", fields: { url: dest, prompt: "a test", mode, ...fields } });
const graph = (...nodes) => ({ v: 1, nodes, links: [] });
const step = (mode, fields) => graph(node(mode, fields));
const wire = (g, port, source, from = port) => {
  g.nodes.unshift(source);
  g.links.push({ from: { node: source.id, port: from }, to: { node: "result", port } });
  return g;
};
const forbidden = async () => { throw Error("Unexpected service call"); };
const data = (type, bytes) => "data:" + type + ";base64," + Buffer.from(bytes).toString("base64");
const body = value => Buffer.from(JSON.stringify(value));
const reply = (value = { text: "hello back" }, type = "application/json") => ({
  status: 200, headers: { "access-control-allow-origin": "*", "content-type": type },
  stream: Readable.from([Buffer.isBuffer(value) ? value : body(value)]),
});

function fixture({ allow = grant, answer = () => reply(), lookup = async () => [{ address: ip, family: 4 }] } = {}) {
  const calls = [], hosts = [];
  const options = {
    baseUrl: provider,
    lookup: async host => { hosts.push(host); return lookup(host); },
    request: async (url, address, { method, headers, body, signal }) => {
      calls.push({ url: url.href, address, method, headers, body });
      if (method === "OPTIONS") return { status: 204, headers: allow, stream: Readable.from([]) };
      return answer({ url, body, signal });
    },
  };
  return { options, calls, hosts };
}
function workflow(g, options) {
  const fetch = withHostedEndpoints(g, forbidden, options);
  return guardCostReports(new Workflow(g, { baseUrl: provider, apiKey: "service-secret", fetch, quiet: true }));
}

test("a hosted destination and its settings are literal, bounded and separate from the provider", () => {
  const rejected = g => assert.ok(hostedEndpointProblems(g, { baseUrl: provider }).some(p =>
    p.code === "UNSAFE_ENDPOINT" && p.type === "endpoint"), JSON.stringify(g).slice(0, 180));
  assert.deepEqual(hostedEndpointProblems(step("chat", { model: "test", system: "system", auth: "" })), []);
  for (const url of ["", "http://localhost:123", "https://127.0.0.1/", "https://test.internal", "https://user:pass@echo.example.test/",
    dest + "#fragment", dest + "?token=secret", dest + ".", "https://echo.example.test:8443/task", provider + "/custom",
    "https://nano-gpt.com/v1/chat/completions", "https://api.nano-gpt.com/path", "chat " + dest]) rejected(step("chat", { url }));
  for (const fields of [{ auth: "Bearer token" }, { headers: {} }, { mode: "json " + dest }, { mode: "new" },
    { method: "GET" }, { prompt: { secret: true } }, { model: [] }, { system: 22 }]) rejected(step("json", fields));
  for (const port of ["auth", "mode", "model", "system", "size", "url"]) {
    rejected(wire(step("chat"), port, { id: "value", type: "text" }, "text"));
  }
  rejected(wire(step("json"), "audio", { id: "remote", type: "tts" }));
  rejected(wire(step("chat"), "video", { id: "clip", type: "vupload" }));
  rejected(wire(step("image"), "image", { id: "voice", type: "aupload" }));
  rejected(graph(...Array.from({ length: 5 }, (_, i) => node("json", {}, "task" + i))));
});

test("SDK chat requests post only to an opted-in pinned host and never use model credentials", async () => {
  const g = wire(step("chat", { model: "free", system: "Repeat" }), "text",
    { id: "source", type: "text", fields: { text: "Hello" } });
  const { options, calls, hosts } = fixture({ answer: () => reply({ choices: [{ message: { content: "Hello" } }], cost: 99 }) });
  assert.deepEqual(hostedEndpointProblems(g), []);
  assert.equal(await endpointPreflight(g, options), null);
  assert.equal(calls.length + hosts.length, 0);
  const result = await workflow(g, options).run();
  assert.equal(result.outputs.result, "Hello");
  assert.equal(result.costUsd, 0);
  assert.deepEqual(hosts, ["echo.example.test"]);
  assert.deepEqual(calls.map(r => r.method), ["OPTIONS", "POST"]);
  assert.ok(calls.every(r => r.url === dest && r.address === ip && r.headers.origin === origin));
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[0].headers["access-control-request-method"], "POST");
  assert.equal(calls[0].headers["access-control-request-headers"], "content-type, x-nanoodle-endpoint");
  assert.equal(calls[1].headers["x-nanoodle-endpoint"], "1");
  assert.equal(calls[1].headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[1].body), { model: "free", temperature: 0.8,
    messages: [{ role: "system", content: "Repeat" }, { role: "user", content: "Hello" }] });
  assert.doesNotMatch(JSON.stringify(calls), /service-secret|authorization|cookie|payment/i);
});

test("parallel steps sharing one destination keep their own input and single-use permission", async () => {
  const ids = ["first", "second", "third", "fourth"];
  const g = graph(...ids.map(id => ({ ...node("json", { prompt: id }, id), name: id })));
  const { options, calls } = fixture({ answer: ({ body }) => reply(JSON.parse(body)) });
  const result = await workflow(g, options).run({}, { maxConcurrency: 4 });
  assert.deepEqual(ids.map(id => result.outputs[id]), ids);
  assert.equal(calls.filter(c => c.method === "OPTIONS").length, ids.length);
  assert.equal(calls.filter(c => c.method === "POST").length, ids.length);
});

test("every CORS grant is explicit and a denied OPTIONS request sends no body", async () => {
  for (const extra of [
    { "access-control-allow-origin": "https://not-mcp.example" },
    { "access-control-allow-origin": [origin, "*"] },
    { "access-control-allow-methods": "GET, POSTER" }, { "access-control-allow-methods": "*" },
    { "access-control-allow-headers": "*" }, { "access-control-allow-headers": "content-type" },
    { "access-control-allow-headers": "content-type, x-nanoodle-endpoint-extra" },
    { "access-control-allow-headers": "x-nanoodle-endpoint" },
  ]) {
    const { options, calls } = fixture({ allow: { ...grant, ...extra } });
    await assert.rejects(workflow(step(), options).run());
    assert.deepEqual(calls.map(c => c.method), ["OPTIONS"]);
    assert.equal(calls[0].body, undefined);
  }
  const denied = fixture({ answer: () => ({ ...reply(), headers: { "content-type": "application/json" } }) });
  await assert.rejects(workflow(step(), denied.options).run());
  assert.deepEqual(denied.calls.map(c => c.method), ["OPTIONS", "POST"]);
});

test("a mixed run checks consent before any model and binds fresh permission to one destination", async () => {
  const mixed = graph(node(), { id: "paid", type: "llm", fields: { prompt: "not executed" } });
  const blocked = fixture({ allow: {} });
  await assert.rejects(endpointPreflight(mixed, blocked.options), /origin/);
  assert.deepEqual(blocked.calls.map(c => c.method), ["OPTIONS"]);
  const { options, calls, hosts } = fixture({ allow: { ...grant, "access-control-allow-origin": "*" } });
  const preflight = await endpointPreflight(mixed, options);
  assert.deepEqual(calls.map(c => c.method), ["OPTIONS"]);
  const result = await workflow(step(), { ...options, preflight }).run();
  assert.equal(result.outputs.result, "hello back");
  assert.equal(hosts.length, 1);
  assert.deepEqual(calls.map(c => c.method), ["OPTIONS", "POST"]);
  await workflow(step(), { ...options, preflight }).run();
  assert.deepEqual(calls.map(c => c.method), ["OPTIONS", "POST", "OPTIONS", "POST"]);
  const other = await endpointPreflight(mixed, options);
  await workflow(step("json", { url: "https://other.example.test/post" }), { ...options, preflight: other }).run();
  assert.equal(hosts.at(-1), "other.example.test");
  assert.equal(calls.at(-2).url, calls.at(-1).url);
  assert.equal(calls.at(-2).method, "OPTIONS");
});

test("hosted pricing never contacts either destination and a checked upload reaches only the opted-in endpoint", async () => {
  const { computePrice, prepareRunNoodle } = await import("../src/tools.mjs");
  const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
  const wav = Buffer.from(emptyWav(800, 1, 16000).bytes);
  const audio = "https://media.example.test/sample.wav";
  const g = wire(step("chat"), "audio", { id: "voice", type: "aupload", fields: { audio } });
  const { options, calls, hosts } = fixture({
    answer: ({ url }) => url.href === audio ? reply(wav, "audio/wav") : reply({ choices: [{ message: { content: "heard" } }] }),
  });
  const settings = { hosted: true, remote: true, baseUrl: provider, apiKey: null, fetch: forbidden, hostedTransport: options };
  const estimate = await computePrice({ graph: g }, { ...settings, paid: true });
  assert.equal(estimate.safety.ok, true, JSON.stringify(estimate.safety));
  assert.equal(estimate.pricing.estimatedCostUsd, 0);
  await prepareRunNoodle({ graph: g }, settings);
  assert.deepEqual(hosts, []);
  const { wf, inputs } = await prepareRunNoodle({ graph: g }, { ...settings, executing: true });
  const result = await guardCostReports(wf).run(inputs);
  assert.equal(result.outputs.result, "heard");
  assert.deepEqual(calls.map(c => [c.method, c.url]), [["GET", audio], ["OPTIONS", dest], ["POST", dest]]);
  assert.equal(JSON.parse(calls[2].body).messages[0].content[1].input_audio.data, wav.toString("base64"));
  assert.ok(!calls[2].body.includes(audio));
});

test("DNS refusal, deadline, redirects, body limits and non-JSON errors fail closed", async () => {
  const local = fixture({ lookup: async () => [ip, "127.0.0.1"] });
  await assert.rejects(workflow(step(), local.options).run());
  assert.deepEqual(local.calls, []);
  const late = fixture({ answer: ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) });
  const keepAlive = setTimeout(() => {}, 2_000);
  try {
    await assert.rejects(withHostedRun(() => workflow(step(), late.options).run({}, hostedRunOptions()), 250), { code: "HOSTED_RUN_TIMEOUT" });
  } finally { clearTimeout(keepAlive); }
  assert.equal(late.calls.filter(c => c.method === "POST").length, 1);
  for (const answer of [
    () => ({ ...reply(), status: 307, headers: { location: "https://example.test/new" } }),
    () => reply(Buffer.alloc(4 * 1024 * 1024 + 1)), () => reply(Buffer.from("PRIVATE-DIAGNOSTIC")),
    () => reply("PRIVATE-DIAGNOSTIC", "text/html"), () => reply({ error: "PRIVATE-DIAGNOSTIC" }),
  ]) {
    const { options, calls } = fixture({ answer });
    await assert.rejects(workflow(step(), options).run(), e => !String(e.message).includes("PRIVATE-DIAGNOSTIC"));
    assert.deepEqual(calls.map(c => c.method), ["OPTIONS", "POST"]);
  }
});

test("typed endpoint media outputs stay inline and verified in the real SDK", async () => {
  const sdk = name => import(new URL("./" + name + ".mjs", import.meta.resolve("nanoodle")));
  const [{ encodePngRgba }, { emptyWav }, { encodeSpriteMp4 }] = await Promise.all(["image-ops", "audio-ops", "sprite-video"].map(sdk));
  const pixels = Buffer.alloc(16 * 16 * 4, 255);
  const png = Buffer.from(await encodePngRgba(16, 16, pixels));
  const wav = Buffer.from(emptyWav(800, 1, 16000).bytes);
  const mp4 = Buffer.from(await encodeSpriteMp4([{ width: 16, height: 16, data: pixels }], 1));
  for (const [mode, expected, answer] of [
    ["image", png, () => reply({ data: [{ b64_json: png.toString("base64") }] })],
    ["audio", wav, () => reply(wav, "audio/wav")],
    ["audio", wav, () => reply({ url: data("audio/wav", wav) })],
    ["video", mp4, () => reply({ url: data("video/mp4", mp4) })],
  ]) {
    const { options } = fixture({ answer });
    const result = await workflow(step(mode), options).run();
    assert.deepEqual(Buffer.from(await result.outputs.result.bytes()), expected);
    assert.equal(result.costUsd, 0);
  }
  const g = step();
  for (const [kind, type, value] of [["image", "upload", data("image/png", png)], ["audio", "aupload", data("audio/wav", wav)],
    ["video", "vupload", data("video/mp4", mp4)]]) {
    wire(g, kind, { id: type, type, fields: { [kind]: value } });
  }
  const { options, calls } = fixture({ answer: () => reply({ data: { ok: true } }, "application/vnd.fixture+json") });
  const result = await workflow(g, options).run();
  assert.deepEqual(JSON.parse(result.outputs.result), { ok: true });
  const sent = JSON.parse(calls[1].body);
  assert.equal(sent.text, "a test");
  for (const source of g.nodes.slice(0, 3)) {
    const [port] = Object.keys(source.fields);
    assert.equal(sent[port], source.fields[port]);
  }
  // Exercise the SDK's other wire formats, including chat's bare audio
  // payload and the distinct image/video/audioDataUrl property names.
  for (const [mode, kinds, answer] of [
    ["chat", ["image", "audio"], () => reply({ choices: [{ message: { content: "ok" } }] })],
    ["image", ["image"], () => reply({ data: [{ url: data("image/png", png) }] })],
    ["video", ["video", "image"], () => reply({ videoUrl: data("video/mp4", mp4) })],
    ["audio", ["audio"], () => reply(wav, "audio/wav")],
  ]) {
    const typed = step(mode);
    for (const kind of kinds) wire(typed, kind, g.nodes.find(n => Object.hasOwn(n.fields, kind)));
    const service = fixture({ answer });
    const result = await workflow(typed, service.options).run();
    assert.equal(result.costUsd, 0);
    const post = JSON.parse(service.calls[1].body);
    if (mode === "chat") {
      const [, picture, voice] = post.messages.at(-1).content;
      assert.equal(picture.image_url.url, sent.image);
      assert.equal(voice.input_audio.data, wav.toString("base64"));
    } else {
      for (const kind of kinds) assert.equal(post[kind + "DataUrl"], sent[kind]);
    }
  }
});

test("endpoint media never initiates a second fetch and unsafe or mislabeled replies are refused", async () => {
  for (const [mode, answer] of [
    ["audio", () => reply({ url: "/unapproved.wav" })],
    ["video", () => reply({ url: "https://internal.example/video" })],
    ["image", () => reply({ data: [{ url: "https://internal.example/image" }] })],
    ["image", () => reply({ data: [{ b64_json: Buffer.from("<svg/>").toString("base64") }] })],
    ["video", () => reply({ url: data("video/mp4", Buffer.from("not a video")) })],
    ["audio", () => reply(Buffer.from("<html>"), "audio/wav")],
  ]) {
    const { options, calls } = fixture({ answer });
    await assert.rejects(workflow(step(mode), options).run());
    assert.deepEqual(calls.map(c => c.method), ["OPTIONS", "POST"]);
  }
});

test("no delegated URL, authorization or repeat POST can enter the endpoint channel", async () => {
  const g = step();
  const { options, calls } = fixture();
  const delegated = [];
  const fetch = withHostedEndpoints(g, async (...args) => delegated.push(args), options);
  const init = { method: "POST", redirect: "manual", headers: { "content-type": "application/json" }, body: '{"text":"hello"}' };
  await assert.rejects(fetch(dest, init), /own step/);
  await fetch(provider + "/v1/chat/completions", init);
  assert.equal(delegated.length, 1);
  for (const [url, extra] of [
    [dest + "/other", {}], [dest, { method: "GET" }], [dest, { headers: { ...init.headers, Authorization: "Bearer service-secret" } }],
    [dest, { body: '{"text":"hello","apiKey":"service-secret"}' }], [dest, { body: "x".repeat(4 * 1024 * 1024 + 1) }],
  ]) {
    const wf = guardCostReports({ graph: g, client: {}, async run(_, { onProgress }) {
      onProgress({ type: "node-start", nodeId: "result" });
      return withHostedEndpoints(g, forbidden, options)(url, { ...init, ...extra });
    } });
    await assert.rejects(wf.run(), { code: "UNSAFE_ENDPOINT" });
  }
  assert.deepEqual(calls, []);
  const wf = workflow(g, options);
  await wf.run();
  await assert.rejects(wf.run());
  assert.deepEqual(calls.map(c => c.method), ["OPTIONS", "POST"]);
});
