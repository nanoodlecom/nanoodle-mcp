// Check the authoring contract without starting a browser or a model request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NODE_TYPES, SETTING_SPECS } from "nanoodle";
import { applyInputs, assertGraphSafe, GUIDE_NODE_MODEL_KIND, priceGraph } from "../src/custom-workflow.mjs";
import { canRenderFree } from "../src/free-media.mjs";
import { MEDIA_INPUT_PORTS, MEDIA_TEXT_PORTS } from "../src/media-policy.mjs";
import { noodleGuide } from "../src/tools.mjs";

const noCatalog = { fetch: async () => assert.fail("unexpected catalog read") };
const media = Object.keys(MEDIA_TEXT_PORTS);

test("the guide lists the hosted text ports, media and SDK settings for every media step", async () => {
  const { content, structuredContent } = await noodleGuide({ format_only: true }, noCatalog);
  assert.equal(media.length, 28);
  assert.equal(media.includes("voicenet"), false);
  for (const type of media) {
    const item = structuredContent.nodeTypes.find(n => n.type === type);
    assert.equal(item.allowed, true, type);
    assert.ok(item.fields && content[0].text.includes(item.fields), type);
    assert.deepEqual(item.textPorts, MEDIA_TEXT_PORTS[type], type);
    assert.deepEqual(item.settings, (SETTING_SPECS[type] || []).map(({ f, ...s }) => ({ field: f, ...s })), type);
    for (const field of [...item.textPorts, ...item.settings.map(s => s.field)]) {
      assert.ok(item.keyFields.includes(field), type + "." + field);
    }
    assert.ok(item.inputs.length, type);
    for (const input of item.inputs) {
      assert.ok(MEDIA_INPUT_PORTS[type].some(([pattern]) => pattern.test(input)), type + "." + input);
      assert.ok(item.mediaPorts.includes(input), type + "." + input);
    }
    assert.deepEqual(item.outputs, NODE_TYPES[type].outputs.map(({ name, type }) => ({ name, type })), type);
  }
  const byType = Object.fromEntries(structuredContent.nodeTypes.map(n => [n.type, n]));
  assert.deepEqual(byType.composite.inputs, ["image", "image2"]);
  assert.deepEqual(byType.combine.inputs, ["vid1", "vid2"]);
  assert.deepEqual(byType.mixaudio.inputs, ["audio", "audio2"]);
  assert.match(byType.vframes.fields, /frame1, frame2/);
  assert.match(byType.composite.fields, /images list/);
  assert.match(byType.motiondirector.fields, /same hosted workflow/);
  assert.doesNotMatch(content[0].text, /hosted graphs exclude local media|fields: undefined/i);
});

test("all model-free media lookups skip the catalog and give a free runnable example", async () => {
  const requests = [];
  const options = { fetch: async url => { requests.push(url); throw new Error("unexpected catalog lookup"); } };
  for (const type of media.filter(type => type !== "lipsync")) {
    assert.equal(GUIDE_NODE_MODEL_KIND[type], null, type);
    const { content, structuredContent: guide } = await noodleGuide({ node_type: type }, options);
    assert.deepEqual(guide.models, []);
    assert.ok(content[0].text.includes(JSON.stringify(guide.minimalExample)), type);
    const { graph, inputs } = guide.minimalExample;
    const workflow = assertGraphSafe(graph, { inputs, paid: true });
    const pricing = priceGraph(workflow, {}, { inputs });
    assert.equal(canRenderFree(workflow, pricing), true, type);
    const filled = applyInputs(pricing.boundGraph, inputs);
    if (["spellforge", "livingworlds"].includes(type)) {
      assert.equal(filled.nodes.at(-1).type, type);
    } else if (type === "localskeleton" || type === "moveset") {
      assert.deepEqual(filled.nodes.map(n => n.type), ["mupload", type]);
    } else if (type === "lipsync3d") {
      assert.deepEqual(filled.nodes.map(n => n.type), ["mupload", "aupload", "lipsync3d"]);
      assert.deepEqual(filled.links.map(l => l.to.port), ["mesh", "audio"]);
    } else {
      assert.equal(filled.nodes.find(n => n.type === "lettering").fields.text, inputs.Title);
    }
    assert.deepEqual(guide.example, applyInputs(graph, inputs));
    assertGraphSafe(guide.example, { paid: true });
  }
  assert.deepEqual(requests, []);
});

test("guide examples use literal QR link data and numbered GLBs on the two supported renderers", async () => {
  const { structuredContent: guide } = await noodleGuide({ format_only: true }, noCatalog);
  const fields = type => guide.nodeTypes.find(n => n.type === type).fields;
  assert.match(fields("qr"), /fields\.text.*HTTP.*QR data/);
  assert.ok(guide.wiringRules.some(line => line.includes("qr.fields.text") && line.includes("without fetching")));
  const qr = { id: "q", type: "qr", fields: { text: "https://example.invalid/menu" } };
  assertGraphSafe({ v: 1, nodes: [qr], links: [] }, { paid: true });
  for (const type of ["render3d", "slice-3d"]) {
    assert.match(fields(type), /model3d\.model2/);
    assertGraphSafe({
      v: 1,
      nodes: [{ id: "a", type: "model3d", fields: { prompt: "Two trees" } }, { id: "b", type, fields: {} }],
      links: [{ from: { node: "a", port: "model2" }, to: { node: "b", port: "model" } }],
    }, { paid: true });
  }
});

const portrait = { id: "fixture/portrait", capabilities: { image_to_video: true, audio_input: true },
  pricing: { per_second: 0.02, currency: "USD" } };

test("lipsync only lists priced avatar models from the video catalog, including two voices", async () => {
  const video = [
    portrait,
    { ...portrait, id: "fixture/pair", supported_parameters: { left_audio: {}, right_audio: {} } },
    { id: "fixture/stock", capabilities: { audio_input: true }, pricing: { per_video: 0.04, currency: "USD" } },
    { ...portrait, id: "fixture/talking", supported_parameters: { mode: { options: [{ value: "auto" }, { value: "talking-avatar" }] } },
      pricing: { per_second: 0.01, talking_avatar: { per_second_by_resolution: { "720p": 0.19 } } } },
    { ...portrait, id: "no-voice", capabilities: { text_to_video: true } },
    { ...portrait, id: "unpriced", pricing: {} },
  ];
  const reads = [];
  const { structuredContent: guide } = await noodleGuide({ node_type: "lipsync" }, {
    baseUrl: "https://guide.example.invalid",
    fetch: async url => { reads.push(url); return Response.json({ data: video }); },
  });
  assert.deepEqual(reads, ["https://guide.example.invalid/api/v1/video-models"]);
  assert.deepEqual(guide.models.map(m => m.id).sort(), ["fixture/pair", "fixture/portrait", "fixture/stock", "fixture/talking"]);
  assert.match(guide.models.find(m => m.id === "fixture/talking").unitPrice, /"720p":0\.19/);
  for (const model of guide.models) assert.deepEqual(model.nodeTypes, ["lipsync"]);
  assert.deepEqual(guide.nodeTypes.find(n => n.type === "lipsync").textPorts, ["prompt"]);
});

test("the guide's fixed three-second speech example prices just the two provider steps", async () => {
  const { structuredContent: guide } = await noodleGuide({ node_type: "lipsync", format_only: true }, noCatalog);
  assert.match(guide.nodeTypes.find(n => n.type === "lipsync").fields, /tts\.audio.*trim\.audio.*length.*3 seconds.*lipsync\.audio/);
  const graph = {
    v: 1,
    nodes: [
      { id: "say", type: "tts", fields: { model: "fixture/tts", prompt: "Hello." } },
      { id: "cut", type: "trim", fields: { length: 3 } },
      { id: "face", type: "lettering", fields: { text: "Hi" } },
      { id: "speaker", type: "lipsync", fields: { model: portrait.id } },
    ],
    links: [
      { from: { node: "say", port: "audio" }, to: { node: "cut", port: "audio" } },
      { from: { node: "cut", port: "audio" }, to: { node: "speaker", port: "audio" } },
      { from: { node: "face", port: "image" }, to: { node: "speaker", port: "image" } },
    ],
  };
  const catalog = {
    video: [portrait],
    audio: [{ id: "fixture/tts", capabilities: { text_to_speech: true }, pricing: { currency: "USD", per_thousand_chars: 1 } }],
  };
  const workflow = assertGraphSafe(graph, { paid: true });
  const pricing = priceGraph(workflow, catalog);
  assert.deepEqual(pricing.refusals, []);
  assert.deepEqual(pricing.unpriced, []);
  assert.equal(canRenderFree(workflow, pricing), false);
  assert.deepEqual(pricing.items.map(i => i.type), ["tts", "lipsync"]);
  assert.equal(pricing.items.find(i => i.type === "lipsync").usd, 3 * portrait.pricing.per_second);
});
