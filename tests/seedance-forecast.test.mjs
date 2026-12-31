import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { forecastGraphCost, priceGraph, refusalsForQuote } from "../src/custom-workflow.mjs";
import { hostedVideoModel } from "../src/hosted-video-price.mjs";
import { attachEstimates, loadTools } from "../src/tools.mjs";

// Public Seedance rows reduced to their 720p rates and job selectors.
const select = (...values) => ({ type: "select", default: values[0], options: values.map(value => ({ value })) });
const settings = { resolution: select("720p"), duration: select("5", "6") };
function seedance(id, generate, edit, extend) {
  const rates = usd => ({ per_second_by_resolution: { "720p": usd } });
  const source = { ...rates(edit), billing: "max(4, ceil(source))" };
  return {
    id, capabilities: { video_to_video: true },
    supported_parameters: { parameters: {
      ...settings, mode: select("auto", "video-edit", "video-extend", "motion-control", "reference-to-video"),
      task: { enum: ["generate", "edit", "extend"] },
    } },
    pricing: {
      currency: "USD", unit: "second", min_duration: 4, max_duration: 30, ...rates(generate),
      video_edit: source, motion_control: source,
      with_video_reference: {
        ...rates(extend), max_reference_seconds: 30,
        billing: "output + max(ceil(2 * output / 3), ceil(sum(max(2, clip))))",
      },
      video_extend: { ...rates(extend), billing: "new + max(ceil(2 * new / 3), min(30, ceil(source)))" },
    },
  };
}
const standard = seedance("bytedance/seedance-2.6", 0.38, 0.46, 0.23);
const flash = seedance("bytedance/seedance-2.6-flash", 0.16, 0.19, 0.095);
const turbo = {
  id: "bytedance-seedance-2-0-video-edit-turbo", capabilities: { video_to_video: true },
  supported_parameters: { parameters: { ...settings, task: { enum: ["edit"] } } },
  pricing: {
    currency: "USD", default_resolution: "720p", source_video_per_second: 0.075,
    output_per_second_by_resolution: { "720p": 0.095 }, minimum_per_second_by_resolution: { "720p": 0.095 },
    billing: "source rate x source-video seconds (rounded up, billed for at least 2 s) + output rate x output seconds, never below the minimum rate x (source + output seconds)",
  },
};
function seedance25(variant, rate) {
  const parameters = { ...settings, task: { enum: ["generate", "edit"] } };
  if (variant === "standard") parameters.mode = select("auto", "video-edit");
  return {
    id: variant === "standard" ? "bytedance/seedance-2.5" : "bytedance/seedance-2.5-turbo",
    capabilities: { video_to_video: true }, supported_parameters: { parameters },
    pricing: {
      currency: "USD", variant, default_resolution: "720p", default_duration: 5, min_duration: 4, max_duration: 30,
      video_edit_billing: "input plus output seconds", video_edit_per_second_by_resolution: { "720p": rate },
    },
  };
}
const standard25 = seedance25("standard", 0.22);
const turbo25 = seedance25("turbo", 0.13);
const catalogs = { video: [standard, flash, turbo, standard25, turbo25] };

function graph(row, source, modelOpts = {}, duration = 6) {
  const film = typeof source === "number"
    ? { id: "film", type: "particles", fields: { duration: source } }
    : { id: "film", type: "vupload", name: "Film", fields: { video: source } };
  const edit = { id: "edit", type: "vedit", fields: { model: row.id, prompt: "Soft rain", resolution: "720p", duration, modelOpts } };
  return { v: 1, nodes: [film, edit], links: [{ from: { node: "film", port: "video" }, to: { node: "edit", port: "video" } }] };
}

async function savedTools(t, graphs) {
  const dir = await mkdtemp(join(tmpdir(), "seedance-forecast-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, g] of Object.entries(graphs)) {
    await writeFile(join(dir, name + ".json"), JSON.stringify(g));
  }
  const baseUrl = "https://fixture.invalid";
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url) !== baseUrl + "/api/v1/video-models" || (init?.method ?? "GET") !== "GET") {
      throw new Error("Only the mock video catalog may be requested");
    }
    return Response.json({ data: catalogs.video });
  });
  const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: null, baseUrl, hosted: true, log() {} });
  await attachEstimates(registry, { baseUrl, fetch });
  t.after(() => assert.ok(fetch.mock.calls.every(({ arguments: [url, init] }) =>
    String(url) === baseUrl + "/api/v1/video-models" && (init?.method ?? "GET") === "GET")));
  return registry;
}

test("saved tools and run budgets forecast Seedance edits and extensions from the source clip", async t => {
  const cases = [
    ["edit", graph(standard, 2.2), 4 * 0.46],
    ["turbo", graph(turbo, 10, {}, 5), 1.425],
    ["standard25", graph(standard25, 10, { mode: "video-edit" }, 5), 15 * 0.22],
    ["turbo25", graph(turbo25, 10, { task: "edit" }, 5), 15 * 0.13],
    ["motion", graph(flash, 9.6, { mode: "motion-control" }), 10 * 0.19],
    ["short", graph(standard, 2, { mode: "video-extend" }), (6 + 4) * 0.23],
    ["extend", graph(flash, 9.6, { mode: "auto", task: "extend" }), (6 + 10) * 0.095],
    ["long", graph(standard, 35, { task: "extend" }), (6 + 30) * 0.23],
  ];
  const unknown = graph(standard, "https://fixture.invalid/unknown.mp4");
  const registry = await savedTools(t, { ...Object.fromEntries(cases), unknown });
  const { estimates } = registry;
  for (const [name, g, usd] of cases) {
    assert.equal(estimates[name]?.usd, usd, name);
    assert.equal(forecastGraphCost(g, catalogs).usd, usd, name);
  }
  assert.equal(estimates.unknown, undefined);
  assert.equal(forecastGraphCost(unknown, catalogs).unpriced, 1);
  const clip = await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url));
  const inputs = { Film: "data:video/mp4;base64," + clip.toString("base64") };
  const measured = forecastGraphCost(unknown, catalogs, { inputs });
  assert.equal(measured.usd, 4 * 0.46);
  assert.equal(measured.guessed, 0);

  // Turbo's $1.425 minimum covers all 15 seconds. A $1.42 budget would clear
  // both the old $0.95 estimate and the $1.225 source and output subtotal.
  for (const [name, fundedMaxUsd] of [["turbo", "1.42"], ["extend", "1.25"], ["standard25", "3.29"], ["turbo25", "1.94"]]) {
    await assert.rejects(registry.callTool({ name, arguments: {} }, { fundedMaxUsd }),
      { code: "QUOTE_BUDGET_EXCEEDED" });
  }
});

// Hold one keyframe from the fixture for a known time, without invoking a renderer.
async function measuredClip(seconds) {
  const { MP4CAT } = await import(new URL("./mp4cat.mjs", import.meta.resolve("nanoodle")));
  const clip = await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url));
  const track = MP4CAT.parseMp4(clip).tracks.find(t => t.kind === "video");
  const frame = { ...track.samples[0], bufIdx: 0, cts: 0, dur: Math.round(seconds * 1000) };
  const bytes = MP4CAT.writer.writeMp4([clip], [{ ...track, timescale: 1000, samples: [frame] }]);
  return "data:video/mp4;base64," + Buffer.from(bytes).toString("base64");
}

test("a single 2.6 reference uses the measured primary video and the caller's funded budget", async t => {
  const video = await measuredClip(9.1), long = await measuredClip(30.1);
  const ref = (row, source, extra) => graph(row, source, { mode: "reference-to-video", ...extra }, 5);
  const url = "https://fixture.invalid/unknown.mp4";
  const missing = ref(standard, url);
  const registry = await savedTools(t, {
    reference: ref(standard, video), fast: ref(flash, video), missing,
    over: ref(standard, long), extra: ref(flash, video, { reference_videos: [url] }),
  });
  const { estimates } = registry;
  assert.equal(estimates.reference.usd, 3.45);
  assert.equal(estimates.fast.usd, 1.425);
  for (const name of ["missing", "over", "extra"]) assert.equal(estimates[name], undefined, name);

  const inputs = { Film: video };
  const quote = forecastGraphCost(missing, catalogs, { inputs });
  assert.equal(quote.usd, 3.45);
  assert.equal(quote.guessed, 0);
  for (const [name, args, fundedMaxUsd] of [["missing", inputs, "3.44"], ["fast", {}, "1.42"]]) {
    await assert.rejects(registry.callTool({ name, arguments: args }, { fundedMaxUsd }),
      { code: "QUOTE_BUDGET_EXCEEDED" });
  }
  for (const row of [standard, flash]) {
    const wired = ref(row, video);
    wired.links.push({ from: { node: "film", port: "video" }, to: { node: "edit", port: "refvideo2" } });
    for (const g of [ref(row, url), ref(row, long), ref(row, video, { reference_videos: [url] }), wired]) {
      assert.equal(forecastGraphCost(g, catalogs).unpriced, 1);
    }
  }
});

test("a Seedance forecast does not authorize a hosted video edit", () => {
  for (const row of catalogs.video) {
    assert.equal(hostedVideoModel("vedit", row), false);
    const pricing = priceGraph(graph(row, 7), catalogs);
    assert.deepEqual(pricing.requestLimits, []);
    assert.ok(refusalsForQuote(pricing).some(r => r.nodeId === "edit" && r.code === "UNPRICED_NODE"));
  }
});
