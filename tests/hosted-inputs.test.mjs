import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { Workflow } from "nanoodle";
import { animatedMesh } from "./fixtures/patchling.mjs";
import { checkGraphSafety, priceGraph, refusalsForQuote } from "../src/custom-workflow.mjs";
import {
  hostedInputKeys, hostedInputRefusals, hostedMediaType, hydrateHostedInputs, isHostedSource,
} from "../src/hosted-inputs.mjs";

const data = (mime, bytes) => "data:" + mime + ";base64," + Buffer.from(bytes).toString("base64");
const graph = (...nodes) => ({ v: 1, nodes, links: [] });
const node = (id, type, fields = {}, name) => ({ id, type, fields, ...(name && { name }) });
const wire = (a, p, b, q) => ({ from: { node: a, port: p }, to: { node: b, port: q } });
const errors = (g, inputs) => hostedInputRefusals(g, { inputs }).map(r => r.message).join(" ");
const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const png = data("image/png", picture);
const sdk = import.meta.resolve("nanoodle");
const { emptyWav } = await import(new URL("./audio-ops.mjs", sdk));
const wav = data("audio/wav", emptyWav(8000, 1, 8000).bytes);
const clip = data("video/mp4", await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url)));
const document = data("text/markdown;name=my%20notes.md", "# Notes\nCafé");
const pdf = data("application/pdf;name=notes.pdf", "%PDF-1.7\n%%EOF");
const url = "https://media.example/image.png";

function glb(fields = {}) {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, scenes: [{}], scene: 0, ...fields }));
  const bytes = Buffer.alloc(20 + Math.ceil(json.length / 4) * 4, 32);
  bytes.write("glTF");
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(bytes.length - 20, 12);
  bytes.write("JSON", 16);
  json.copy(bytes, 20);
  return data("model/gltf-binary", bytes);
}

const files = [
  ["upload", "image", png], ["aupload", "audio", wav], ["vupload", "video", clip],
  ["mupload", "model", glb()], ["dupload", "document", document],
];

function transport(bytes = picture, type = "image/png") {
  const calls = [];
  return { calls, hostedTransport: {
    lookup: async host => { calls.push(["lookup", host]); return [{ address: "93.184.216.34", family: 4 }]; },
    request: async (target, ip, { method }) => {
      calls.push([method, ip, target.href]);
      return { status: 200, headers: { "content-type": type }, stream: Readable.from([bytes]) };
    },
  } };
}

test("all five saved input nodes run through the SDK with no requests", async () => {
  const g = graph(...files.map(([type, field, value]) => node(type, type, { [field]: value })));
  const before = structuredClone(g);
  assert.deepEqual(hostedInputRefusals(g), []);
  const t = transport();
  const normalized = await hydrateHostedInputs(g, t);
  const wf = new Workflow(normalized.graph, { apiKey: null, quiet: true, fetch: async () => assert.fail("unexpected request") });
  const result = await wf.run(normalized.inputs);
  assert.deepEqual(result.errors, []);
  assert.equal(result.costUsd, 0);
  for (const [type, field, value] of files) assert.equal(result.nodes[type].out[field], value);
  assert.equal(result.nodes.dupload.out.text, "# Notes\nCafé");
  assert.deepEqual(t.calls, []);
  assert.deepEqual(g, before);
});

test("only exact upload fields and the two inpaint sources qualify", () => {
  for (const [type, field] of files) {
    assert.equal(isHostedSource(type, field), true);
    assert.equal(isHostedSource(type, "url"), type !== "dupload");
    assert.equal(isHostedSource(type, "constructor"), false);
  }
  for (const field of ["image", "mask"]) assert.equal(isHostedSource("inpaint", field), true);
  for (const field of ["prompt", "url", "negativePrompt"]) assert.equal(isHostedSource("inpaint", field), false);
  assert.equal(isHostedSource("image", "image"), false);
  assert.equal(isHostedSource("model3d", "image"), false);
});

test("friendly and schema-safe input names select runtime files and have distinct limits from ordinary text", async () => {
  for (const [type, field, value] of files) {
    const g = graph(node("f", type, {}, "Custom File"), node("words", "text", {}, "Say This"));
    const inputs = { " Custom File ": value, custom_FILE: value, Say_This: "hello", Unused: "other" };
    assert.deepEqual(hostedInputKeys(g, inputs), new Set([" Custom File ", "custom_FILE"]));
    assert.deepEqual(hostedInputRefusals(g, { inputs }), []);
    const checked = await hydrateHostedInputs(g, { inputs });
    assert.equal(checked.graph.nodes[0].fields[field], value);
    assert.deepEqual(checked.inputs, inputs);
    const ambiguous = { ...inputs, custom_FILE: "private-value" };
    assert.deepEqual(hostedInputKeys(g, ambiguous), new Set());
    await assert.rejects(hydrateHostedInputs(g, { inputs: ambiguous }), /conflicting/);
    assert.match(errors(g), /Supply/);
    assert.match(errors(g, { Custom_File: " " }), /Supply/);
  }
});

test("a later catalog must not change which Image key is checked and hydrated", async () => {
  const g = graph(node("mesh", "model3d", { model: "meshy/t2", prompt: "a mesh" }), node("source", "upload", { image: png }));
  const catalog = { model3d: [{ id: "meshy/t2", capabilities: { image_to_3d: true, text_to_3d: true } }] };
  const input = { Image: url };
  const t = transport();
  const out = await hydrateHostedInputs(g, { ...t, catalog, inputs: input });
  assert.equal(out.inputs.Image, png);
  assert.equal(out.graph.nodes[1].fields.image, png);
  assert.ok(t.calls.some(([kind]) => kind === "GET"));
  assert.equal(hostedInputRefusals(g, { inputs: { Image: "./local.png" }, catalog }).length, 1);
});

test("a supplied file replaces a saved URL without DNS, including an explicitly empty optional input", async () => {
  const t = transport();
  const g = graph(node("pic", "upload", { url }, "Portrait"));
  const out = await hydrateHostedInputs(g, { ...t, inputs: { Portrait: png } });
  assert.deepEqual(out.graph.nodes[0].fields, { image: png });
  assert.deepEqual(out.inputs, { Portrait: png });
  assert.equal(g.nodes[0].fields.url, url);
  g.nodes[0].fields.optional = true;
  const cleared = await hydrateHostedInputs(g, { ...t, inputs: { Portrait: "" } });
  assert.deepEqual(cleared.graph.nodes[0].fields, { optional: true, image: "" });
  assert.deepEqual(t.calls, []);
  assert.equal(errors(graph(node("pic", "upload", { optional: "true" }))), "");
  const saved = graph(node("pic", "upload", { image: png }, "Portrait"));
  assert.equal((await hydrateHostedInputs(saved, { inputs: { Portrait: "" } })).inputs.Portrait, png);
});

test("an inpaint step may mix upstream image and direct mask, or accept both through input keys", async () => {
  const g = graph(node("pic", "upload", { image: png }), node("paint", "inpaint", { model: "test", prompt: "blue", mask: png }));
  g.links.push(wire("pic", "image", "paint", "image"));
  assert.equal(errors(g), "");
  delete g.nodes[1].fields.mask;
  assert.match(errors(g), /mask/);
  g.links.push(wire("pic", "image", "paint", "mask"));
  assert.equal(errors(g), "");
  const direct = graph(g.nodes[1]);
  const args = { Image_the_picture_to_repaint: png, Mask_white_repaint: png };
  assert.deepEqual(hostedInputKeys(direct, args), new Set(Object.keys(args)));
  const { graph: result } = await hydrateHostedInputs(direct, { inputs: args });
  assert.equal(result.nodes[0].fields.image, png);
  assert.equal(result.nodes[0].fields.mask, png);
  assert.match(errors(direct, { ...args, Mask_white_repaint: wav }), /image/);
  g.nodes[1].fields.image = "./local.png";
  assert.match(errors(g), /file path/); // wire does not legitimize a bad fallback
});

test("HTTPS defaults, runtime overrides and inpaint sources are checked and inlined once per call", async () => {
  const g = graph(node("one", "upload", { url }), node("two", "upload", {}, "My art"),
    node("paint", "inpaint", { model: "test", prompt: "blue", image: url, mask: url }));
  const t = transport();
  const inputs = { "my art": url, My_art: url };
  assert.equal(errors(g, inputs), "");
  assert.deepEqual(t.calls, []);
  const result = await hydrateHostedInputs(g, { inputs, ...t });
  assert.deepEqual(t.calls, [["lookup", "media.example"], ["GET", "93.184.216.34", url]]);
  assert.deepEqual(result.inputs, { "my art": png, My_art: png });
  assert.ok(!JSON.stringify(result).includes(url));
  for (const n of result.graph.nodes) assert.equal(n.fields.image, png);
  assert.equal(result.graph.nodes[2].fields.mask, png);
  assert.equal(g.nodes[0].fields.url, url);
  assert.equal(inputs.My_art, url);
});

test("validate every source before any network I/O and keep secrets out of diagnostics", async () => {
  const t = transport();
  const forms = [
    "file:///private/value", "/private/value", "C:\\private\\value", "blob:private", "http://media.example/private",
    "https://private:secret@media.example/a", url + "?token=private", "https://localhost/private", "https://127.0.0.1/private",
    "https://media.example:8080/private", "https://media.example/path#private",
    "data:image/png;base64,private", { url: "private" }, ["private"],
  ];
  for (const value of forms) {
    for (const [image, runtime] of [[value, png], [png, value]]) {
      const g = graph(node("first", "upload", { url }), node("bad", "upload", { image }, "Photo"));
      const inputs = { Photo: runtime };
      const issues = hostedInputRefusals(g, { inputs });
      assert.equal(issues[0].nodeId, "bad");
      assert.doesNotMatch(JSON.stringify(issues), /private/);
      await assert.rejects(hydrateHostedInputs(g, { inputs, ...t }), e => !e.message.includes("private"));
    }
  }
  assert.deepEqual(t.calls, []);
});

test("checked GETs reject type confusion, missing or unsupported bytes, private resolutions and cancellation", async () => {
  const g = graph(node("pic", "upload", { image: url }));
  await assert.rejects(hydrateHostedInputs(g, transport(Buffer.from("not a photo"))), /supported image/);
  await assert.rejects(hydrateHostedInputs(g, transport(picture, "audio/wav")), /match/);
  await assert.rejects(hydrateHostedInputs(g, transport(Buffer.alloc(0))), /empty/);
  await assert.rejects(hydrateHostedInputs(g, transport(picture, "text/html")), /content type/);
  const t = transport();
  t.hostedTransport.lookup = async () => [{ address: "127.0.0.1", family: 4 }];
  await assert.rejects(hydrateHostedInputs(g, t));
  await assert.rejects(hydrateHostedInputs(g, { ...t, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(t.calls, []);
  const ok = await hydrateHostedInputs(g, transport(picture, "application/octet-stream"));
  assert.equal(ok.graph.nodes[0].fields.image, png);
});

test("document text is strict UTF-8, while a PDF can only be returned as a file", async () => {
  for (const type of ["text/plain", "text/markdown", "text/csv"]) {
    const g = graph(node("doc", "dupload", { document: data(type, "a,b") }), node("join", "join"));
    g.links.push(wire("doc", "text", "join", "a"));
    assert.equal(errors(g), "");
  }
  const file = graph(node("doc", "dupload", { document: pdf }));
  assert.equal(errors(file), "");
  for (const port of ["document", "text"]) {
    const g = graph(...file.nodes, node("llm", "llm"));
    g.links.push(wire("doc", port, "llm", port));
    assert.match(errors(g), /PDF/);
    assert.equal(errors(g, { Document: document }), "");
  }
  for (const value of [url, png, data("text/plain", Buffer.from([0xff])), data("text/plain", "a\0b"),
    data("text/plain", "   "), data("text/plain;name=..%2Fprivate.txt", "hello"),
    data("application/pdf", "not a pdf"), data("text/html", "<script>")]) {
    assert.ok(errors(graph(node("doc", "dupload", { document: value }))));
  }
});

test("reject MIME mismatches, indirect references, truncated pictures and invalid base64", () => {
  const pic = image => graph(node("pic", "upload", { image }));
  for (const value of [data("image/jpeg", picture), data("image/png", picture.subarray(0, 10)),
    png.replace("==", ""), png.replace(",", ",\n"), png.replace("=", "@"), data("image/svg+xml", "<svg/>"),
    data("image/png", "#EXTM3U\nfile:///secret"), clip, wav, document]) assert.ok(errors(pic(value)));
  const malformed = Buffer.from(picture);
  malformed.writeUInt32BE(99999, 16);
  assert.match(errors(pic(data("image/png", malformed))), /megapixels/);
  for (const model of [glb({ images: [{ uri: "file:///private" }] }), glb({ buffers: [{ uri: url }] }),
    data("model/gltf-binary", "glTF123456789012"), data("model/gltf+json", "{}")]) {
    assert.ok(errors(graph(node("mesh", "mupload", { model }))));
  }
  assert.throws(() => hostedMediaType(Buffer.from("ID3\0\0\0\0\0\0\0#EXTM3U"), "audio", "audio/mpeg"), /container/);
});

test("individual byte limits and the combined media limit apply to runtime keys and saved values", () => {
  const long = data("text/plain", "a".repeat(65537));
  const g = graph(node("doc", "dupload", {}));
  assert.match(errors(g, { Document: long }), /64 KiB/);
  assert.equal(errors(g, { Document: data("text/plain", "a".repeat(65536)) }), "");
  const large = data("image/png", Buffer.concat([picture, Buffer.alloc(3 * 1024 * 1024)]));
  assert.match(errors(graph(node("pic", "upload", { image: large }))), /too large/);
  const repeated = data("audio/wav", emptyWav(512 * 1024, 1, 8000).bytes);
  const many = graph(...Array.from({ length: 20 }, (_, i) => node("a" + i, "aupload", { audio: repeated })));
  assert.match(errors(many), /20 MiB/);
});

test("the paid graph validator allows larger media inputs only on their resolved upload key", () => {
  const g = graph(node("doc", "dupload", {}, "Project notes"), node("words", "text", {}, "Words"));
  const large = data("text/plain", "a".repeat(32000));
  const check = inputs => checkGraphSafety(g, { paid: true, inputs });
  assert.deepEqual(check({ Project_notes: large }).refusals, []);
  assert.ok(check({ Project_notes: large, Words: large }).refusals.some(r => r.code === "INPUTS_TOO_LARGE"));
  assert.ok(check({ Project_notes: data("text/plain", "a".repeat(65537)) }).refusals.some(r => /64 KiB/.test(r.message)));
  const elsewhere = graph(node("pic", "upload", { image: png, other: url }));
  assert.ok(checkGraphSafety(elsewhere, { paid: true }).refusals.some(r => r.code === "UNSAFE_FIELD"));
});

test("document text contributes to a paid prompt's bound, without a separate model call for the file", () => {
  const g = graph(node("doc", "dupload"), node("ask", "llm", { model: "test/chat", maxTokens: 42 }));
  g.links.push(wire("doc", "text", "ask", "prompt"));
  const catalog = { chat: [{ id: "test/chat", pricing: { prompt: 1, completion: 1 } }] };
  const inputs = { Document: data("text/plain", "a".repeat(32000)) };
  const safe = checkGraphSafety(g, { paid: true, inputs });
  assert.deepEqual(safe.refusals, []);
  const quote = priceGraph(safe.workflowGraph, catalog, { inputs });
  assert.deepEqual(refusalsForQuote(quote), []);
  assert.deepEqual(quote.requestLimits.map(r => r.nodeId), ["ask"]);
  assert.ok(quote.estimatedCostUsd >= 0.032);
  assert.ok(checkGraphSafety(g, { paid: true, inputs: { Document: pdf } }).refusals.some(r => /PDF/.test(r.message)));
});

test("inpaint wires require an image source and cannot set an upload field", () => {
  const g = graph(node("pic", "upload", { image: png }), node("paint", "inpaint", { model: "test", prompt: "blue" }));
  g.links.push(wire("pic", "image", "paint", "image"), wire("pic", "image", "paint", "mask"));
  const safety = () => checkGraphSafety(g, { paid: true });
  assert.deepEqual(safety().refusals, []);
  g.nodes.push(node("txt", "text", { text: url }));
  g.links.push(wire("txt", "text", "pic", "image"));
  assert.ok(safety().refusals.some(r => r.code === "UNSAFE_WIRING" && r.nodeId === "pic"));
  g.links.pop();
  g.links[1] = wire("txt", "text", "paint", "mask");
  assert.ok(safety().refusals.some(r => r.code === "UNSAFE_WIRING" && r.nodeId === "paint"));
});

test("Animated checks only the effective GLB for a scene and embedded data, including downloaded files", async () => {
  const empty = glb();
  const g = graph(node("m", "mupload", { model: empty }, "Figure"), node("a", "animated", { prompt: "Bow", model: "test/chat" }));
  g.links.push(wire("m", "model", "a", "mesh"));
  assert.match(errors(g), /self-contained GLB/);
  const check = inputs => checkGraphSafety(g, { inputs, paid: true });
  assert.equal(check({}).ok, false);
  assert.equal(check({ Figure: animatedMesh() }).ok, true);
  assert.equal(check({ Figure: animatedMesh({ scene: false }) }).ok, false);
  assert.equal(errors(g, { Figure: url }), "");
  const t = transport(Buffer.from(empty.split(",")[1], "base64"), "model/gltf-binary");
  await assert.rejects(hydrateHostedInputs(g, { ...t, inputs: { Figure: url } }), /self-contained GLB/);
  assert.deepEqual(t.calls.map(c => c[0]), ["lookup", "GET"]);
  g.nodes[0].fields.model = url;
  assert.match(errors(g, { Figure: empty }), /self-contained GLB/);
  assert.equal(check({}).ok, true);
  g.nodes[0].fields.model = animatedMesh();
  assert.equal(check({}).ok, true);
  assert.equal(check({ Figure: empty }).ok, false);
  g.links.length = 0;
  assert.equal(errors(g, { Figure: empty }), "");
});

test("an uploaded face is checked for its connected step, including overrides and hosted downloads", async () => {
  const neutral = animatedMesh({ jaw: true });
  const bytes = Buffer.from(neutral.split(",")[1], "base64");
  const [{ faceFile }, { proposal }, { rigFace }] = await Promise.all(["file", "fit", "rig"]
    .map(file => import(new URL("./face/" + file + ".mjs", sdk))));
  const model = faceFile(bytes);
  const rig = data("model/gltf-binary", rigFace(model, proposal(model)).bytes);
  const g = graph(node("head", "mupload", { model: neutral }, "Face"), node("r", "facerig"));
  g.links.push(wire("head", "model", "r", "mesh"));
  assert.equal(errors(g), "");
  assert.match(errors(g, { Face: rig }), /already has a Face Rig/);
  const t = transport(bytes, "model/gltf-binary");
  assert.equal((await hydrateHostedInputs(g, { ...t, inputs: { Face: url } })).graph.nodes[0].fields.model, neutral);
  g.nodes[1].type = "lipsync3d";
  assert.match(errors(g), /Connect a GLB from Face Rig/);
  assert.equal(errors(g, { Face: rig }), "");
  await assert.rejects(hydrateHostedInputs(g, { ...t, inputs: { Face: url } }), /GLB from Face Rig/);
  g.links.length = 0;
  assert.equal(errors(g), "");
  const tooLong = Buffer.alloc(12 * 1024 * 1024 + 1);
  tooLong.write("RIFF");
  tooLong.write("WAVE", 8);
  assert.equal(hostedMediaType(tooLong, "audio"), "audio/wav");
  g.nodes[0] = node("voice", "aupload", { url });
  g.links.push(wire("voice", "audio", "r", "audio"));
  await assert.rejects(hydrateHostedInputs(g, transport(tooLong, "audio/wav")), /12 MiB/);
});
