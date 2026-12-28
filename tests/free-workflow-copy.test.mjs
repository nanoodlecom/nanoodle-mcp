import { test } from "node:test";
import assert from "node:assert/strict";
import { endpointDiscovery } from "../src/discovery.mjs";
import { nearSitePage, studioHtml } from "../src/near-site.mjs";
import { runNearPay } from "../scripts/near-pay.mjs";

const publicBase = "https://example.test";
const tools = ["noodle_guide", "price_noodle", "run_noodle"].map(name => ({ name }));

test("agent discovery distinguishes free graph checks, direct runs and separate Endpoint charges", () => {
  const guide = endpointDiscovery({ name: "test", publicBase, tools, near: true });
  assert.match(guide, /Text, Choice and Join.*Comments alone cannot run/);
  assert.match(guide, /without model steps or creator payouts need no deposit/);
  assert.match(guide, /structuredContent\.free=true.*price_noodle.*run_noodle.*once.*A free result is final/);
  assert.match(guide, /never runs the graph, fetches uploaded files or contacts custom endpoints/);
  assert.match(guide, /Endpoint steps.*opted-in public HTTPS.*charge separately/);
  assert.doesNotMatch(guide, /media-only|caller media and local files are excluded/);
});

test("the studio explains when submitting a graph runs it and keeps creator checkout separate", () => {
  const { body } = nearSitePage({ publicBase, merchant: "merchant.testnet", tools: [], cards: "" });
  assert.match(body, /Text, Choice and Join.*without model steps or creator payouts/);
  assert.match(body, /text, logic, media and Endpoint.*no Nanoodle deposit/);
  assert.match(body, /Free runs start as soon as you submit.*charge separately/);
  assert.match(body, /Check the cost for free with <code>price_noodle/);
  const creator = studioHtml({ config: { hosted: "wf_example" }, tools: [] });
  assert.match(creator, /A quote comes first/);
  assert.doesNotMatch(creator, /no Nanoodle deposit/);
});

test("near-pay help explains free custom graphs without initializing a client", async () => {
  const lines = [];
  const result = await runNearPay(["--help"], { print: s => lines.push(s), fetch: assert.fail, mcp: { initialize: assert.fail } });
  assert.equal(result, 0);
  const help = lines.join(" ").replace(/\s+/g, " ");
  assert.match(help, /--quote-only.*price_noodle without running it/);
  assert.match(help, /Text, Choice and Join.*no NEAR deposit or payer key/);
  assert.match(help, /Endpoint services may charge separately/);
});
