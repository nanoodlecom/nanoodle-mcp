import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { NanoClient } from "nanoodle";
import { authoringGuide, checkGraphSafety, guardPricedRequests, priceGraph } from "../src/custom-workflow.mjs";
import { hostedVideoModel, hostedVideoPrice, VIDEO_SOUND_MODEL } from "../src/hosted-video-price.mjs";

// Public catalog shapes, reduced to the fields involved in quoting and submitting.
const menu = (def, choices) => ({ type: "select", default: def, options: choices.map(value => ({ value })) });
const resolutions = menu("480p", ["480p", "720p"]);
const edit = (id, pricing, parameters) => ({
  id, capabilities: { video_to_video: true }, architecture: { input_modalities: ["video"] },
  supported_parameters: { parameters: { ...parameters, task: { enum: ["edit"] } } },
  pricing: { currency: "USD", ...pricing },
});
const grok = edit("grok-imagine-video-edit", {
  base_price_per_second: 0.065, resolution_multipliers: { "480p": 1, "720p": 1 },
  minimum_billable_duration: 1, maximum_billable_duration: 8, max_duration: 8,
}, { resolution: resolutions });
const aleph = edit("runwayml/aleph-2", {
  unit: "USD/source_video_second", price_per_second: 0.37, price_per_5_seconds: 1.85,
  minimum_billable_duration: 2, maximum_billable_duration: 30, minimum: 0.74, maximum: 11.1,
}, { video: { required: true }, prompt: { required: true } });
const pruna = edit("pruna-ai/p-video/edit", {
  full_per_second: 0.045, draft_per_second: 0.025, minimum_billable_duration: 1, maximum_billable_duration: 15,
}, { draft: { type: "boolean", default: false } });
const seedance = edit("bytedance-seedance-2-0-fast-video-edit", {
  per_second_by_resolution: { "480p": 0.065, "720p": 0.13 }, default_duration: 5, default_resolution: "720p",
}, { resolution: menu("720p", ["480p", "720p"]), duration: menu("5", ["4", "5", "6"]),
  aspect_ratio: menu("16:9", ["16:9", "9:16"]) });
const wan = edit("alibaba/wan-3.0/video-edit", {
  per_second_by_resolution: { "480p": 0.05, "720p": 0.1 }, default_duration: 5, default_resolution: "480p",
}, { resolution: resolutions, duration: { type: "number", min: 2, max: 15, step: 1, default: 5 } });
const mmaudio = {
  id: "mmaudio-v2", capabilities: { video_to_audio: true }, architecture: { input_modalities: ["text", "video"] },
  supported_parameters: { min_duration: 1, max_duration: 30 },
  pricing: { currency: "USD", per_second: 0.001, minimum: 0.001 },
};
const source = (duration = 4, type = "particles") => ({ id: "film", type, fields: { duration } });
const wire = port => ({ from: { node: "film", port: "video" }, to: { node: "finish", port } });
function graph(entry, fields = {}, input = source()) {
  const type = entry.id === VIDEO_SOUND_MODEL ? "videosound" : "vedit";
  const finish = { id: "finish", type, fields: { model: entry.id, prompt: "Soft rain", ...fields } };
  return { v: 1, nodes: [input, finish], links: [wire("video")] };
}
function quote(entry, fields, input) {
  const g = graph(entry, fields, input);
  return hostedVideoPrice(g.nodes[1], entry, g);
}

test("Video Edit bills the source, independent of stale duration fields, within the catalog floor and ceiling", () => {
  for (const [row, length, billed, proof] of [
    [grok, 2.05, 3, 3], [grok, 8, 8, null], [grok, 13, 8, null],
    [aleph, 1, 2, 1], [aleph, 4, 4, 4], [aleph, 30, 30, null],
  ]) {
    const p = quote(row, { duration: 1 }, source(length));
    assert.equal(p.usd, billed * (row === grok ? 0.065 : 0.37));
    assert.equal(p.request.usd, p.usd);
    assert.equal(p.request.media[0].seconds, proof);
    assert.equal(p.request.expected.duration, undefined);
    assert.equal(p.variable, true);
  }
  const changed = { ...grok, pricing: { ...grok.pricing, resolution_multipliers: { "480p": 1, "720p": 2 } } };
  assert.equal(quote(changed, { resolution: "720p" }).usd, 0.52);
});

test("an unmeasured provider link holds the full source ceiling, never the previous model's requested duration", () => {
  const upstream = source(2, "tvideo");
  const p = quote(grok, {}, upstream);
  assert.equal(p.usd, 8 * 0.065);
  assert.equal(p.request.media[0].seconds, null);
  assert.equal(p.request.media[0].providerUrl, true);
  assert.match(quote(grok, { maxSourceSeconds: 2 }, upstream).reason, /link/);
  assert.equal(quote(grok, { maxSourceSeconds: "2" }).request.media[0].seconds, 2);
  assert.equal(quote(grok, { maxSourceSeconds: "2" }).usd, 0.13);
});

test("P-Video Edit reserves the higher quality rate even if the provider changes the default", () => {
  assert.equal(quote(pruna).usd, 4 * 0.045);
  assert.equal(quote(pruna, {}, source(5, "ivideo")).usd, 15 * 0.045);
  const changed = { ...pruna, pricing: { ...pruna.pricing, draft_per_second: 0.05 } };
  assert.equal(quote(changed).usd, 4 * 0.05);
  assert.ok(quote(pruna, { modelOpts: { draft: true } }).reason);
  assert.ok(quote({ ...pruna, pricing: { ...pruna.pricing, full_per_second: 0 } }).reason);
});

test("P-Video Edit declines overlong uploads and rechecks the clip even at the full reservation", async t => {
  const sdk = import.meta.resolve("nanoodle");
  const { MP4CAT } = await import(new URL("./mp4cat.mjs", sdk));
  const { findProgram } = await import(new URL("./ffmpeg.mjs", sdk));
  const clip = await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url));
  const repeat = n => "data:video/mp4;base64," + Buffer.from(MP4CAT.concatMp4(Array(n).fill(clip))).toString("base64");
  const valid = repeat(14), over = repeat(16);
  const upload = video => ({ id: "film", type: "vupload", fields: { video } });
  assert.equal(quote(pruna, {}, source(15)).usd, 15 * 0.045);
  assert.match(quote(pruna, {}, upload(over)).reason, /15 seconds/);
  assert.match(quote(pruna, { maxSourceSeconds: 4 }, upload(over)).reason, /15 seconds/);
  const p = priceGraph(graph(pruna, {}, upload(valid)), { video: [pruna] });
  assert.equal(p.estimatedCostUsd, 15 * 0.045);
  if (!await findProgram("ffprobe")) return t.skip("requires ffprobe for dispatch");
  const sent = [];
  const fetch = guardPricedRequests(async (_, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ runId: "edit" });
  }, p.requestLimits, { resolveMedia: () => over });
  const send = fields => fetch("https://fixture.invalid/api/generate-video", {
    method: "POST", body: JSON.stringify({ model: pruna.id, prompt: "Soft rain", ...fields }),
  });
  await assert.rejects(send({ videoDataUrl: over }), { code: "REQUEST_EXCEEDS_QUOTE" });
  await assert.rejects(send({ videoUrl: "https://fixture.invalid/staged.mp4" }), { code: "REQUEST_EXCEEDS_QUOTE" });
  await send({ videoDataUrl: valid });
  assert.equal(sent.length, 1);
});

test("the guide and paid quotes require a source clip for P-Video Edit despite its generation flags", () => {
  const row = {
    ...pruna, capabilities: { video_to_video: true, image_to_video: true, text_to_video: true },
    architecture: { input_modalities: ["text", "image", "video"] }, supported_tasks: ["edit"],
    supported_parameters: { parameters: { ...pruna.supported_parameters.parameters,
      task: { type: "string", enum: ["edit"], options: [{ value: "edit" }] } } },
  };
  const catalogs = { video: [row] };
  const g = graph(row, {}, { id: "film", type: "vupload", fields: { video: "https://fixture.invalid/in.mp4" } });
  assert.equal(priceGraph(g, catalogs).items.at(-1).usd, 15 * 0.045);
  assert.deepEqual(authoringGuide({ catalogs, nodeType: "vedit" }).structured.models.map(m => m.id), [row.id]);
  for (const type of ["tvideo", "ivideo"]) {
    const draft = { nodes: [{ ...g.nodes[1], type }], links: [] };
    if (type === "ivideo") {
      draft.nodes.push({ id: "still", type: "upload", fields: { image: "https://fixture.invalid/frame.png" } });
      draft.links.push({ from: { node: "still", port: "image" }, to: { node: "finish", port: "image" } });
    }
    const p = priceGraph(draft, catalogs);
    assert.deepEqual(p.requestLimits, []);
    assert.match(p.unpriced[0].reason, /needs a video/i);
    assert.deepEqual(authoringGuide({ catalogs, nodeType: type }).structured.models, []);
  }
});

test("a still image cannot be submitted to a text-only video generator", () => {
  const row = {
    id: "pruna-ai/p-video/text-to-video", capabilities: { image_to_video: false, text_to_video: true },
    architecture: { input_modalities: ["text"] },
    pricing: { currency: "USD", per_second_by_resolution: { "720p": 0.02, "1080p": 0.04 },
      default_duration: 5, default_resolution: "720p" },
  };
  const catalogs = { video: [row] };
  const job = { id: "film", type: "tvideo", fields: { model: row.id, prompt: "Soft rain" } };
  assert.equal(priceGraph({ nodes: [job], links: [] }, catalogs).items[0].usd, 0.1);
  const p = priceGraph({ nodes: [
    { id: "still", type: "upload", fields: { image: "https://fixture.invalid/frame.png" } },
    { ...job, type: "ivideo" },
  ], links: [{ from: { node: "still", port: "image" }, to: { node: "film", port: "image" } }] }, catalogs);
  assert.deepEqual(p.requestLimits, []);
  assert.match(p.unpriced[0].reason, /image.to.video/i);
});

test("output-priced edits pin the exact SDK duration, resolution and aspect ratio", () => {
  const p = quote(seedance, { duration: 4, resolution: "480p", aspect: "9:16" }, source(19));
  assert.equal(p.usd, 0.26);
  assert.deepEqual(p.request.expected, { duration: 4, resolution: "480p", aspect_ratio: "9:16" });
  assert.equal(p.request.media[0].seconds, null);
  assert.equal(quote(seedance).usd, 0.65);
  assert.equal(quote(wan, { duration: 2, resolution: "720p" }).usd, 0.2);
  assert.deepEqual(quote(seedance, { duration: "0" }), quote(seedance)); // SDK leaves zero unset
  for (const fields of [{ duration: "7" }, { duration: "1" }, { resolution: "auto" }]) {
    assert.ok(quote(seedance, fields).reason);
  }
  assert.ok(quote(wan, { duration: "3.2" }).reason);
});

test("Sound for video defaults to the SDK audio model and holds at most 30 told seconds", () => {
  const g = graph(mmaudio, { model: "" }, source(2.05));
  const p = priceGraph(g, { audio: [mmaudio] });
  assert.deepEqual(p.unpriced, []);
  assert.equal(p.boundGraph.nodes[1].fields.model, VIDEO_SOUND_MODEL);
  assert.equal(p.items[0].usd, 0.003);
  const [r] = p.requestLimits;
  assert.equal(r.model, "mmaudio-v2");
  assert.equal(r.endpoint, "audio");
  assert.equal(r.measure, "duration");
  assert.equal(r.limit, 3);
  assert.deepEqual(r.dynamic, { input: null });
  assert.deepEqual(r.media, [{ kind: "video", key: "video_url", forms: ["url"], seconds: 3 }]);
  assert.equal(quote(mmaudio, {}, source(30.5)).usd, 0.03);
  assert.equal(quote(mmaudio, {}, source(4, "lipsync")).usd, 0.03);
  assert.equal(quote({ ...mmaudio, pricing: { ...mmaudio.pricing, minimum: 0.02 } }).usd, 0.02);
});

test("the model picker and quote both reject alternate jobs, missing rates and unknown charges", () => {
  for (const entry of [grok, aleph, pruna, seedance, wan, mmaudio]) {
    const type = entry === mmaudio ? "videosound" : "vedit";
    assert.equal(hostedVideoModel(type, entry), true);
    for (const patch of [{ currency: "EUR" }, { unlisted_fee: 1 }, { multiplier_parameter: "samples" }]) {
      const bad = { ...entry, pricing: { ...entry.pricing, ...patch } };
      assert.equal(hostedVideoModel(type, bad), false);
      assert.ok(quote(bad).reason);
    }
    assert.equal(hostedVideoModel(type, { ...entry, capabilities: {} }), false);
    assert.equal(hostedVideoModel(type, { ...entry, pricing: {} }), false);
  }
  const unknown = { ...grok, id: "different/job" };
  const bad = { ...mmaudio, id: "demucs" };
  const catalogs = { video: [grok, unknown], audio: [mmaudio, bad] };
  for (const [nodeType, id] of [["vedit", grok.id], ["videosound", mmaudio.id]]) {
    const { models } = authoringGuide({ catalogs, nodeType }).structured;
    assert.deepEqual(models.map(m => m.id), [id]);
  }
});

test("Compare can gate either video step without changing its quote or its provider request", () => {
  const catalogs = { video: [grok], audio: [mmaudio] };
  for (const entry of [grok, mmaudio]) {
    for (const port of ["yes", "no"]) {
      const g = graph(entry);
      const direct = priceGraph(g, catalogs);
      g.nodes.push({ id: "flag", type: "text", fields: { text: "ready" } },
        { id: "gate", type: "compare", fields: { op: "equals", value: "ready" } });
      g.links.push({ from: { node: "flag", port: "text" }, to: { node: "gate", port: "text" } },
        { from: { node: "gate", port }, to: { node: "finish", port: "runIf" } });
      assert.deepEqual(checkGraphSafety(g, { paid: true }).refusals, []);
      const gated = priceGraph(g, catalogs);
      assert.equal(gated.conditional, true);
      assert.deepEqual(gated.unpriced, []);
      assert.deepEqual(gated.items, direct.items);
      assert.deepEqual(gated.requestLimits, direct.requestLimits);
      g.links.at(-1).from = { node: "flag", port: "text" };
      assert.equal(checkGraphSafety(g, { paid: true }).ok, false);
    }
  }
});

test("unbounded settings or a replacement media wire cannot change a paid video request", () => {
  for (const entry of [grok, mmaudio]) {
    for (const fields of [{ prompt: "" }, { model: "different" }, { modelOpts: { task: "extend" } },
      { loras: [{ url: "adapter" }] }, { extraJson: "{}" }, { maxSourceSeconds: 0 }, { maxSourceSeconds: 1.1 }]) {
      assert.ok(quote(entry, fields).reason);
    }
    const g = graph(entry);
    for (const links of [[], ...["image", "background", "ref1", "duration", "maxSourceSeconds"].map(k => [...g.links, wire(k)])]) {
      assert.ok(hostedVideoPrice(g.nodes[1], entry, { ...g, links }).reason);
    }
    g.nodes[1].fields.prompt = "";
    g.links.push({ from: { node: "message", port: "text" }, to: { node: "finish", port: "prompt" } });
    assert.ok(hostedVideoPrice(g.nodes[1], entry, g).usd);
  }
});

const { RUNNERS } = await import(new URL("./nodes.mjs", import.meta.resolve("nanoodle")));

test("the pinned SDK's video edit request passes its quote and rejects changes before dispatch", async () => {
  for (const entry of [grok, aleph, pruna, seedance, wan]) {
    const g = graph(entry, {}, source(4, "tvideo")), node = g.nodes[1];
    const price = hostedVideoPrice(node, entry, g);
    const limits = [{ ...price.request, nodeId: node.id, model: entry.id }];
    const sent = [];
    const fetch = guardPricedRequests(async (url, init) => {
      if (new URL(url).pathname === "/api/video/status") return Response.json({ status: "COMPLETED", output: { url: "https://fixture.invalid/out.mp4" } });
      sent.push(JSON.parse(init.body));
      return Response.json({ runId: "edit" });
    }, limits);
    const client = new NanoClient({ apiKey: "test", fetch, pollIntervals: { video: 0 } });
    const url = "https://fixture.invalid/in.mp4";
    await RUNNERS.vedit(node, { video: url }, { catalog: { video: [entry] }, video: client.video.bind(client) });
    assert.deepEqual(sent, [{ model: entry.id, prompt: "Soft rain", videoUrl: url, ...price.request.expected }]);
    for (const changes of [{ duration: "60" }, { imageDataUrl: "other" }, { resolution: "4k" }]) {
      const guarded = guardPricedRequests(assert.fail, limits);
      await assert.rejects(guarded("https://fixture.invalid/api/generate-video", {
        method: "POST", body: JSON.stringify({ ...sent[0], ...changes }),
      }), { code: "REQUEST_EXCEEDS_QUOTE" });
    }
  }
});

test("Sound for video measures a staged 2.05s clip and sends a guarded 2s audio request", async t => {
  let bytes;
  try {
    bytes = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=navy:s=16x16:r=20", "-frames:v", "41",
      "-c:v", "mpeg4", "-threads", "1", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
    execFileSync("ffprobe", ["-version"]);
  } catch (e) {
    if (e.code === "ENOENT") return t.skip("ffmpeg and ffprobe are needed to check a real clip");
    throw e;
  }
  const g = graph(mmaudio, {}, source(2.05)), catalog = { audio: [mmaudio] };
  const p = priceGraph(g, catalog), link = "https://fixture.invalid/in.mp4";
  const resolveMedia = url => url === link ? "data:video/mp4;base64," + bytes.toString("base64") : null, sent = [];
  const fetch = guardPricedRequests(async (url, init) => {
    if (url === link) return new Response(bytes, { headers: { "content-type": "video/mp4" } });
    assert.equal(new URL(url).pathname, "/api/v1/audio/speech");
    sent.push(JSON.parse(init.body));
    return Response.json({ url: "https://fixture.invalid/out.mp4" });
  }, p.requestLimits, { resolveMedia });
  const client = new NanoClient({ apiKey: "test", fetch });
  await RUNNERS.videosound(g.nodes[1], { video: link }, { catalog, fetch, audio: client.audio.bind(client), openFile: async () => null });
  assert.deepEqual(sent, [{ model: mmaudio.id, input: "Soft rain", video_url: link, duration: 2 }]);
  for (const changes of [{ duration: 4 }, { duration: "2" }, { duration: 0 }, { video_url: "https://other.invalid/in.mp4" }]) {
    const guarded = guardPricedRequests(assert.fail, p.requestLimits, { resolveMedia });
    await assert.rejects(guarded("https://fixture.invalid/api/v1/audio/speech", {
      method: "POST", body: JSON.stringify({ ...sent[0], ...changes }),
    }), { code: "REQUEST_EXCEEDS_QUOTE" });
  }
});
