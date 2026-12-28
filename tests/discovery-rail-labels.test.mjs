/**
 * /llms.txt labels each tool with the assets that actually quote it (audit
 * rails-7). On a dual Nano + NEAR server without USDC, NEAR's run_noodle
 * schema carries no _pay_with list, and the label fell through to the Nano
 * default: "run_noodle: quotes: Nano (XNO)" for a tool the router refuses to
 * sell for Nano.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { endpointDiscovery } from "../src/discovery.mjs";

const tool = (name, payWith = null) => ({ name, description: "x", inputSchema: { type: "object", properties: {
  ...(payWith ? { _pay_with: { type: "string", enum: payWith } } : {}) } } });
const lineFor = (text, name) => text.split("\n").find((l) => l.startsWith("- `" + name + "`:"));

test("dual Nano + NEAR without USDC: run_noodle is quoted in NEAR, saved tools in Nano", () => {
  const tools = [tool("poster", ["nano", "near"]), tool("run_noodle"), tool("price_noodle"), tool("noodle_guide")];
  const text = endpointDiscovery({ name: "n", tools, publicBase: "http://127.0.0.1:1", charged: true, near: true, usdc: false });
  assert.match(lineFor(text, "run_noodle"), /quotes: NEAR\.$/);
  assert.match(text, /structuredContent\.free=true.*price_noodle.*run_noodle.*A free result is final/);
  assert.doesNotMatch(lineFor(text, "run_noodle"), /Nano \(XNO\)/);
});

test("dual Nano + NEAR with USDC keeps its schema-derived label", () => {
  const tools = [tool("run_noodle", ["near", "usdc"]), tool("price_noodle"), tool("noodle_guide")];
  const text = endpointDiscovery({ name: "n", tools, publicBase: "http://127.0.0.1:1", charged: true, near: true, usdc: true });
  assert.match(lineFor(text, "run_noodle"), /quotes: NEAR, USDC on NEAR\.$/);
  assert.doesNotMatch(text, /For Nano \(XNO\), include/);
});

test("custom Nano discovery distinguishes the default asset and partial-run terms", () => {
  const tools = [tool("run_noodle", ["near", "usdc", "nano"]), tool("price_noodle"), tool("noodle_guide")];
  const text = endpointDiscovery({ name: "n", tools, publicBase: "https://nano.nanoodle.com", charged: true, near: true, usdc: true });
  assert.match(text, /Custom workflows default to NEAR.*"_pay_with": "nano".*price_noodle.*run_noodle/);
  assert.match(text, /payment tag comes back.*only the model cost of the steps that ran is charged, with no service fee/);
  assert.match(lineFor(text, "run_noodle"), /quotes: NEAR, USDC on NEAR, Nano \(XNO\)\.$/);
  assert.doesNotMatch(text, /failed workflows refund the deposit/);
});

test("dual Nano + NanoUSD: run_noodle is quoted in NanoUSD", () => {
  const tools = [tool("run_noodle"), tool("price_noodle"), tool("noodle_guide")];
  const text = endpointDiscovery({ name: "n", tools, publicBase: "http://127.0.0.1:1", charged: true, nanusd: true });
  assert.match(lineFor(text, "run_noodle"), /quotes: NanoUSD \(NANUSD\)\.$/);
});
