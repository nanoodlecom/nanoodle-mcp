// All catalogs are fixtures. Guide lookups do not read sample URLs, submit
// a model request or need a wallet. Run the pure logic examples in the SDK.
import test from "node:test";
import assert from "node:assert/strict";
import { NODE_TYPES, SETTING_SPECS, Workflow, graphModelKinds } from "nanoodle";
import {
  assertGraphSafe, authoringGuide, DEFAULT_LIMITS, GUIDE_NODE_MODEL_KIND, priceGraph, pricedLines, TEXT_WIRE_PORTS,
} from "../src/custom-workflow.mjs";
import { canRenderFree } from "../src/free-media.mjs";
import { exactRefusals, saleEstimate } from "../src/sale/terms.mjs";
import { loadTools, noodleGuide } from "../src/tools.mjs";

const local = ["text", "choice", "join", "comment", "upload", "aupload", "vupload", "dupload", "mupload", "split", "compare", "endpoint"];
const noNetwork = { fetch: async () => assert.fail("unexpected network request") };
const paths = { chat: "models?detailed=true", image: "image-models", video: "video-models", audio: "audio-models" };
const rows = {
  vision: { id: "example/vision", capabilities: { vision: true }, context_length: 8192, max_output_tokens: 128,
    pricing: { prompt: 0.1, completion: 0.4 } },
  inpaint: { id: "example/inpaint", capabilities: { inpainting: true },
    pricing: { per_image: { "1024x1024": 0.06 } } },
  vedit: { id: "grok-imagine-video-edit", capabilities: { video_to_video: true },
    supported_parameters: { parameters: { video: { required: true }, resolution: { options: ["480p", "720p"], default: "480p" } } },
    pricing: { base_price_per_second: 0.065, resolution_multipliers: { "480p": 1, "720p": 1 },
      minimum_billable_duration: 1, maximum_billable_duration: 8 } },
  videosound: { id: "mmaudio-v2", capabilities: { video_to_audio: true }, pricing: { per_second: 0.001 } },
  splitsong: { id: "demucs", capabilities: { stem_separation: true }, pricing: { per_second: 0.03 } },
  remix: { id: "yue2-3b/music-to-music", capabilities: { audio_to_music: true }, pricing: { per_generation: 0.04 } },
  transcribe: { id: "whisper-1", capabilities: { speech_to_text: true }, pricing: { per_minute: 0.005 } },
  cleanvoice: { id: "elevenlabs/audio-isolation", capabilities: { noise_reduction: true }, pricing: { per_second: 0.002 } },
};

test("noodle_guide and the MCP schema expose every SDK node and the hosted port policy", async () => {
  const registry = await loadTools({ dirs: [], outDir: import.meta.dirname, apiKey: null, log() {} });
  const schema = registry.listTools().find(tool => tool.name === "noodle_guide").inputSchema;
  const { content, structuredContent: guide } = await noodleGuide({ format_only: true }, noNetwork);
  const text = content[0].text;
  const types = Object.keys(NODE_TYPES);
  assert.deepEqual(schema.properties.node_type.enum.slice().sort(), [...types.filter(t => t !== "trainnet"), "decide-branch"].sort());
  assert.deepEqual(guide.nodeTypes.map(n => n.type), types);
  for (const item of guide.nodeTypes) {
    if (item.type === "trainnet") {
      assert.equal(item.allowed, false);
      assert.match(item.why, /local stdio/);
      assert.ok(text.includes(item.why));
      assert.equal(GUIDE_NODE_MODEL_KIND[item.type], undefined);
      assert.deepEqual(item.keyFields, ["prompt", "model", "rounds", "reasoningEffort", "training"]);
      assert.deepEqual(item.settings, SETTING_SPECS.trainnet.map(({ f, ...spec }) => ({ field: f, ...spec })));
      assert.deepEqual(item.inputs, ["network"]);
      assert.deepEqual(item.outputs, NODE_TYPES.trainnet.outputs);
      continue;
    }
    assert.ok(item.allowed && item.fields && item.why, item.type);
    assert.deepEqual(item.textPorts, TEXT_WIRE_PORTS[item.type], item.type);
    assert.equal(text.split("\n").filter(line => line.startsWith("- " + item.type + " (")).length, 1, item.type);
    assert.equal(GUIDE_NODE_MODEL_KIND[item.type], [...graphModelKinds({ nodes: [{ type: item.type }] })][0] ?? null);
  }
  const byType = Object.fromEntries(guide.nodeTypes.map(row => [row.type, row]));
  for (const type of [...local, ...Object.keys(rows)]) {
    const row = byType[type];
    assert.ok(text.includes(row.fields), type);
    assert.deepEqual(row.settings.map(s => s.field), row.keyFields, type);
  }
  assert.deepEqual(byType.split.outputs.map(o => o.name), ["title", "prompt"]);
  assert.deepEqual(byType.compare.outputs.map(o => o.name), ["yes", "no"]);
  assert.deepEqual(byType.vedit.inputs, ["video"]);
  assert.match(byType.mupload.fields, /mupload\.model.*model3d\.model/);
  assert.deepEqual(byType.model3d.inputs, ["image", "image2", "model"]);
  assert.equal(byType.model3d.mediaPorts, "model, image, image2, ...");
  const sample = authoringGuide({ nodeType: "model3d", formatOnly: true }).structured.minimalExample;
  assert.deepEqual(sample.graph.nodes.map(n => n.type), ["upload", "upload", "model3d"]);
  assert.equal(sample.graph.nodes.at(-1).fields.model, "tripo3d/v2.5");
  assert.deepEqual(sample.graph.links.map(l => l.to.port), ["image", "image2"]);
  assertGraphSafe(sample.graph, { paid: true });
  assert.match(byType.model3d.fields, /mupload\.model.*build3d\.model.*model3d\.model.*public HTTPS/);
  assert.deepEqual(byType.inpaint.inputs, ["image", "mask"]);
  assert.deepEqual(byType.endpoint.outputs.map(o => o.name), ["text", "image", "audio", "video"]);
  assert.deepEqual(byType.endpoint.settings.find(s => s.field === "mode").options.slice().sort(),
    ["audio", "chat", "image", "json", "video"]);
  assert.ok(!byType.endpoint.keyFields.includes("auth"));
  for (const type of ["cleanvoice", "transcribe", "dupload"]) assert.ok(!byType[type].keyFields.includes("url"), type);
  for (const type of ["cleanvoice", "splitsong", "remix", "transcribe", "vedit", "videosound"]) {
    assert.equal(byType[type].settings.find(s => s.field === "maxSourceSeconds").min, 1, type);
  }
  assert.match(text, /OPTIONS.*POST.*Content-Type.*X-Nanoodle-Endpoint/);
  assert.match(text, /free=true.*run_noodle.*without a deposit.*text, choice, join.*Comments are optional and cannot run alone/);
  assert.match(text, /temporary public HTTPS link/);
  assert.match(text, /maxSourceSeconds/);
  assert.match(text, /mupload\.model/);
  assert.doesNotMatch(JSON.stringify(guide), /127\.0\.0\.1|requires a local executor|fields: undefined/);
  assert.doesNotMatch(text, /Refused node types|only URL exceptions/);
});

test("the Compare example can control runIf without supplying the title text", () => {
  const { structured } = authoringGuide({ nodeType: "compare", formatOnly: true });
  assert.ok(structured.wiringRules.some(rule => /compare\.yes.*lettering\.runIf/.test(rule)));
  const graph = structured.example;
  graph.nodes.push({ id: "title", type: "lettering", fields: { text: "Pass" } });
  graph.links.push({ id: "gate", from: { node: "check", port: "yes" }, to: { node: "title", port: "runIf" } });
  const checked = assertGraphSafe(graph, { paid: true });
  assert.equal(checked.nodes.find(n => n.type === "lettering").fields.text, "Pass");
  assert.ok(canRenderFree(checked, priceGraph(checked, {})));
});

for (const type of local) {
  test(`noodle_guide ${type} gives a free example without catalog or remote file access`, async () => {
    const { content, structuredContent: guide } = await noodleGuide({ node_type: type }, noNetwork);
    assert.deepEqual(guide.models, []);
    assert.ok(content[0].text.includes(JSON.stringify(guide.minimalExample)));
    assert.doesNotMatch(content[0].text, /none matched/);
    assert.deepEqual(guide.example, guide.minimalExample.graph);
    assert.ok(guide.example.nodes.some(n => n.type === type));
    const graph = assertGraphSafe(guide.example, { paid: true });
    const pricing = priceGraph(graph, {});
    assert.ok(canRenderFree(graph, pricing));
    if (graph.nodes.some(n => n.fields.url)) {
      assert.match(content[0].text, /Replace the example URL/);
      return;
    }
    const result = await new Workflow(graph, { apiKey: null, quiet: true, ...noNetwork }).run();
    assert.equal(result.costUsd, 0);
    assert.deepEqual(result.errors, []);
    if (type === "text" || type === "comment") assert.equal(result.nodes.greeting.out.text, "Hello");
    if (type === "comment") assert.equal(result.nodes.note.out, null);
    if (type === "choice") assert.equal(result.nodes.name.out.text, "Mira");
    if (type === "join") assert.equal(result.nodes.message.out.text, "Hello, Mira");
    if (type === "dupload") assert.equal(result.nodes.note.out.text, "Hello");
    if (type === "split") assert.equal(result.nodes.read.out.score, "85");
    if (type === "compare") assert.equal(result.nodes.check.out.yes, "85");
  });
}

for (const [type, row] of Object.entries(rows)) {
  test(`noodle_guide ${type} reads one catalog and its example prices one matching model`, async () => {
    // Each test has a fresh catalog cache key, even when two nodes use audio.
    const kind = GUIDE_NODE_MODEL_KIND[type], baseUrl = "https://" + type + ".example.invalid", reads = [];
    const catalog = Object.entries(rows).filter(([t]) => GUIDE_NODE_MODEL_KIND[t] === kind).map(([, item]) => item);
    const { content, structuredContent: guide } = await noodleGuide({ node_type: type }, {
      baseUrl, fetch: async url => {
        reads.push(url);
        return Response.json({ data: [...catalog, { ...row, id: "unpriced", pricing: {} }] });
      },
    });
    assert.deepEqual(reads, [baseUrl + "/api/v1/" + paths[kind]]);
    assert.deepEqual(guide.models.map(m => [m.id, m.kind, m.nodeTypes]), [[row.id, kind, [type]]]);
    assert.ok(content[0].text.includes(JSON.stringify(guide.minimalExample)));
    assert.deepEqual(guide.example, guide.minimalExample.graph);
    assert.equal(guide.example.nodes.find(n => n.type === type).fields.model, row.id);
    const graph = assertGraphSafe(guide.example, { paid: true });
    const pricing = priceGraph(graph, { [kind]: catalog });
    assert.deepEqual(pricing.refusals, []);
    assert.deepEqual(pricing.unpriced, []);
    assert.deepEqual(pricing.items.map(item => item.type), [type]);
    assert.ok(pricing.estimatedCostUsd > 0);
    assert.equal(canRenderFree(graph, pricing), false);
    const noPrice = authoringGuide({ nodeType: type, catalogs: { [kind]: [{ ...row, pricing: {} }] } });
    assert.deepEqual(noPrice.structured.models, []);
    const noCapability = authoringGuide({ nodeType: type, catalogs: { [kind]: [{ ...row, capabilities: {} }] } });
    assert.deepEqual(noCapability.structured.models, []);
    const format = await noodleGuide({ node_type: type, format_only: true }, noNetwork);
    assert.deepEqual(format.structuredContent.models, []);
    assertGraphSafe(format.structuredContent.example, { paid: true });
  });
}

test("Vision ranks affordable examples first, keeps over-limit search results and matches the exact-1 cap", () => {
  const vision = (id, prompt, context_length = 1_000_000) => ({ ...rows.vision, id, context_length,
    pricing: { prompt, completion: 0 } });
  const chat = [
    vision("low-rate-long-context", 0.1, 20_000_000), vision("fits", 1.2),
    vision("at-limit", 1.666666666), vision("one-nano-over", 1.666666667),
  ];
  const get = options => authoringGuide({ nodeType: "vision", catalogs: { chat }, ...options });
  const all = get();
  assert.deepEqual(all.structured.models.map(m => [m.id, m.aboveDefaultCap]), [
    ["fits", false], ["at-limit", false], ["low-rate-long-context", true], ["one-nano-over", true],
  ]);
  assert.equal(get({ limit: 1 }).structured.example.nodes.find(n => n.type === "vision").fields.model, "fits");
  for (const { id, aboveDefaultCap } of all.structured.models) {
    const selected = get({ search: id });
    assert.deepEqual(selected.structured.models.map(m => m.id), [id]);
    const p = priceGraph(assertGraphSafe(selected.structured.example, { paid: true }), { chat });
    const refused = exactRefusals({ ...saleEstimate(pricedLines(p)), maxDepositUsd: DEFAULT_LIMITS.maxDepositUsd });
    assert.equal(aboveDefaultCap, refused.some(r => r.code === "PRICE_TOO_HIGH"));
    assert.equal(selected.text.includes("above the default $2 cap for this example"), aboveDefaultCap);
    if (id === "fits") assert.ok(p.depositUsd > DEFAULT_LIMITS.maxDepositUsd, "the old deposit overstates this quote");
  }
  // A chat model can be affordable for text even if its picture context exceeds the limit.
  const mixed = authoringGuide({ catalogs: { chat: [chat[0]] } }).structured.models[0];
  assert.ok(mixed.nodeTypes.includes("llm") && mixed.nodeTypes.includes("vision"));
  assert.equal(mixed.aboveDefaultCap, false);
});

test("Video edit explains full and draft source prices and resolution tiers", () => {
  const pruna = { ...rows.vedit, id: "pruna-ai/p-video/edit", supported_parameters: { parameters: {} },
    pricing: { full_per_second: 0.045, draft_per_second: 0.025, minimum_billable_duration: 1, maximum_billable_duration: 15 } };
  const g = authoringGuide({ nodeType: "vedit", catalogs: { video: [rows.vedit, pruna] } });
  assert.match(g.structured.models.find(m => m.id === pruna.id).unitPrice, /P-Video Edit.*\$0\.045 full.*\$0\.025 draft.*higher rate/);
  assert.match(g.structured.models.find(m => m.id === rows.vedit.id).unitPrice, /480p \$0\.065.*720p \$0\.065 per source second/);
});
