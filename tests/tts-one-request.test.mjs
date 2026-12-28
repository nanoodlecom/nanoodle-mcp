import test from "node:test";
import assert from "node:assert/strict";
import { Workflow, fitPromptText } from "nanoodle";
import { forecastGraphCost, guardPricedRequests, priceGraph, withPricedPromptCaps } from "../src/custom-workflow.mjs";
import { guardCostReports } from "../src/provider-costs.mjs";

const model = "fixture/speech";
const catalogs = { audio: [{ id: model, supported_parameters: { max_chars: 20 },
  pricing: { per_thousand_chars: 0.12, currency: "USD" } }] };
const speech = (id, prompt) => ({ id, type: "tts", fields: { model, prompt } });

async function run(graph) {
  const submitted = [], trims = [];
  const loaded = new Workflow(graph, { quiet: true }).graph;
  const pricing = priceGraph(loaded, catalogs);
  const catalog = withPricedPromptCaps(catalogs, pricing.requestLimits);
  const fetch = guardPricedRequests(async (url, init) => {
    const body = JSON.parse(init.body);
    submitted.push(body.input);
    return Response.json({ url: "data:audio/mpeg;base64,SUQzZmFrZQ==", cost: body.input.length * 0.12 / 1000 });
  }, pricing.requestLimits);
  const wf = new Workflow(pricing.boundGraph, { apiKey: "fixture", fetch, catalog, quiet: true });
  const result = await guardCostReports(wf, { singleSpeech: true }).run({}, {
    onProgress: e => { if (e.type === "prompt-trimmed") trims.push(e); },
  });
  assert.deepEqual(result.promptTrims, trims.map(({ type, ...e }) => e));
  assert.equal(wf.catalog.audio[0].supported_parameters.max_chars, 20);
  assert.equal(catalogs.audio[0].supported_parameters.max_chars, 20);
  return { submitted, trims, pricing, forecast: forecastGraphCost(loaded, catalogs) };
}

test("hosted speech fits a long literal before the SDK can reject it as over 40 paid parts", async () => {
  const long = "1234567890123456789🦆".repeat(60);
  const result = await run({ nodes: [speech("s", long)], links: [] });
  assert.deepEqual(result.submitted, ["1234567890123456789"]);
  assert.equal(result.trims.length, 1);
  assert.equal(result.trims[0].from, long.length);
  assert.equal(result.trims[0].to, 19, "the fitted prompt never ends on half a surrogate pair");
  assert.equal(result.forecast.usd, result.pricing.estimatedCostUsd);
  assert.equal(result.forecast.items[0].requests, undefined);
});

test("the speech cap follows the correct concurrent node and short speech is unchanged", async () => {
  const long = "Here is a phrase. This will not fit.";
  const g = {
    nodes: [speech("short", "Hi"), speech("long", ""), { id: "writer", type: "text", fields: { text: long } }],
    links: [{ id: "w", from: { node: "writer", port: "text" }, to: { node: "long", port: "prompt" } }],
  };
  const result = await run(g);
  assert.deepEqual(result.submitted.sort(), [fitPromptText(long, 20), "Hi"]);
  assert.deepEqual(result.trims.map(e => e.nodeId), ["long"]);
  assert.equal(result.forecast.usd, result.pricing.estimatedCostUsd);
});

test("short catalog caps produce a single-part forecast for a single hosted request", () => {
  const graph = new Workflow({ nodes: [speech("s", "alpha beta gamma")], links: [] }, { quiet: true }).graph;
  const cats = { audio: [{ ...catalogs.audio[0], supported_parameters: { max_chars: 5 } }] };
  const forecast = forecastGraphCost(graph, cats);
  assert.equal(forecast.items[0].requests, undefined);
  assert.equal(forecast.usd, priceGraph(graph, cats).estimatedCostUsd);
});
