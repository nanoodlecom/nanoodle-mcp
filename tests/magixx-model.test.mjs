// All catalogs, jobs and result bytes are local. The paid server still
// refuses MAGIXX's billed-second terms even when an SDK forecast is available.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindPaidGraph, forecastGraphCost, priceGraph } from "../src/custom-workflow.mjs";
import { attachEstimates, computePrice, loadTools, prepareRunNoodle } from "../src/tools.mjs";

const legacy = "wavespeed-ai/magixx", current = "magixx";
function entry(id, rate = 0.07) {
  return {
    id, capabilities: { text_to_video: true, image_to_video: true, video_to_video: true },
    architecture: { input_modalities: ["text", "image", "video", "audio"] },
    pricing: { currency: "USD", unit: "USD/billed_second", per_second_by_resolution: { "720p": rate },
      default_resolution: "720p", default_duration: 5, minimum_duration: 4, maximum_duration: 30 },
    supported_parameters: {
      parameters: { duration: { type: "integer", min: 4, max: 30, default: 5 },
        resolution: { default: "720p", options: [{ value: "720p" }] }, mode: { default: "auto" }, task: {} },
      max_prompt_characters: 15000, prompt_length: { status: "known", unit: "utf16_code_units", trim_whitespace: true },
    },
  };
}
const graph = model => ({ nodes: [{ id: "film", type: "tvideo", fields: { model, prompt: "  Light a lamp.  ", duration: "5", resolution: "720p" } }], links: [] });

for (const [model, listed] of [[legacy, current], [current, legacy]]) {
  test(`saved ${model} with a ${listed} catalog uses the current video ID throughout`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "magixx-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const baseUrl = listed === current ? "https://current.invalid" : "https://legacy.invalid";
    const args = { graph: graph(model) }, sent = [];
    await writeFile(join(dir, "lamp.json"), JSON.stringify(args.graph));
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/video-models") return Response.json({ data: [entry(listed)] });
      if (path === "/api/generate-video") {
        sent.push(JSON.parse(init.body));
        return Response.json({ runId: "clip", cost: 0.35 });
      }
      if (path === "/api/video/status") return Response.json({ status: "COMPLETED", output: { url: "data:video/mp4;base64,AQID" } });
      assert.fail("unexpected path " + path);
    });

    const options = { baseUrl, apiKey: "fixture" };
    const registry = await loadTools({ ...options, dirs: [dir], outDir: join(dir, "out"), log() {} });
    const { lamp } = await attachEstimates(registry, { baseUrl });
    assert.equal(lamp.items[0].model, current);
    assert.equal(lamp.usd, 5 * 0.07);
    const { pricing, safety } = await computePrice(args, { baseUrl, paid: true });
    assert.equal(safety.ok, false);
    assert.equal(pricing.boundGraph.nodes[0].fields.model, current);
    assert.equal(pricing.unpriced[0].model, current);
    assert.match(pricing.unpriced[0].reason, /USD\/billed_second/);
    assert.deepEqual(pricing.requestLimits, []);
    assert.deepEqual(sent, []);
    assert.deepEqual(args.graph, graph(model));

    registry.tools.find(tool => tool.name === "lamp").wf.client.pollIntervals.video = 0;
    await registry.callTool({ name: "lamp", arguments: {} });
    const { wf, inputs } = await prepareRunNoodle(args, { ...options, hosted: true, remote: true, executing: true });
    wf.client.pollIntervals.video = 0;
    await wf.run(inputs);
    assert.equal(sent.length, 2);
    for (const body of sent) {
      assert.equal(body.model, current);
      assert.equal(body.prompt, "Light a lamp.");
    }
  });
}

test("MAGIXX chooses the current video listing first and leaves unrelated model names alone", () => {
  const stale = entry(legacy, 0.01);
  stale.pricing.note = "live quote";
  for (const video of [[stale, entry(current)], [entry(current), stale]]) {
    for (const id of [legacy, current]) {
      assert.equal(forecastGraphCost(graph(id), { video }).usd, 5 * 0.07);
      assert.deepEqual(bindPaidGraph(graph(id), { video }).refusals, []);
    }
  }
  const catalogs = { video: [entry(current)], chat: [{ id: current }] };
  const other = graph(legacy);
  other.nodes[0].type = "llm";
  for (const g of [other, graph("other/magixx"), graph("MAGIXX"), graph(legacy + "-pro")]) {
    const p = priceGraph(g, catalogs);
    assert.equal(p.boundGraph.nodes[0].fields.model, g.nodes[0].fields.model);
    assert.match(p.unpriced[0].reason, /model is missing/);
  }
});
