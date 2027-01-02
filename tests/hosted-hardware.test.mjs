// Real hosted registry, SDK and request guard. Only the kit and provider are fixtures.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { authoringGuide, checkGraphSafety, priceGraph } from "../src/custom-workflow.mjs";
import { createWorkflowSale, TERMS } from "../src/sale/workflow-sale.mjs";
import { loadTools } from "../src/tools.mjs";
import { BUILDER, REPAIR, board, chat, diff, graph } from "./fixtures/patchling.mjs";

const step = (type, fields) => graph(type, { prompt: "Indicator light", rounds: 0, ...fields });
function wired(type, data = board, fields) {
  const g = step(type, fields);
  g.nodes.unshift({ id: "source", name: "Board", type: "text", fields: { text: JSON.stringify(data) } });
  g.links.push({ from: { node: "source", port: "text" }, to: { node: "result", port: "circuit" } });
  return g;
}
const check = (graph, inputs = {}) => checkGraphSafety(graph, { paid: true, inputs });
const example = nodeType => authoringGuide({ catalogs: { chat }, nodeType }).structured;

test("Hardware guide examples, output caps, comparisons and diff repairs match the hosted quote", () => {
  for (const type of ["circuit", "case", "program"]) {
    const { models, minimalExample, nodeTypes } = example(type);
    assert.ok(models.some(model => model.id === BUILDER && model.nodeTypes.includes(type)));
    const entry = nodeTypes.find(n => n.type === type);
    assert.deepEqual(entry.textPorts, ["prompt", "circuit"]);
    assert.match(entry.fields, /rounds \(0 to 8, default 4\)/);
    assert.equal(entry.outputs.at(-1).name, "report");
    const g = minimalExample.graph, last = g.nodes.at(-1);
    assert.equal(last.type, type);
    for (const rounds of [0, 1, 4, 8]) {
      last.fields.rounds = rounds;
      const checked = check(g);
      assert.deepEqual(checked.refusals, []);
      const p = priceGraph(checked.workflowGraph, { chat });
      assert.deepEqual(p.refusals, []);
      const limits = p.requestLimits.filter(l => l.nodeId === last.id);
      const main = limits.filter(l => l.model === BUILDER);
      assert.equal(main.length, type === "program" ? 1 + rounds : 2 + rounds + Math.min(4, 1 + rounds));
      assert.ok(main.every(l => l.limit === 12288 && l.images === (type !== "program")));
      assert.deepEqual(limits.filter(l => l.model === REPAIR).map(l => l.limit), Array(rounds).fill(8192));
    }
    last.fields.rounds = 9;
    assert.ok(check(g).refusals.some(r => r.code === "BAD_FIELD"));
  }
  const change = check(wired("circuit"));
  assert.deepEqual(change.refusals, []);
  assert.equal(priceGraph(change.workflowGraph, { chat }).requestLimits.filter(l => l.model === REPAIR).length, 1);
  assert.ok(priceGraph(change.workflowGraph, { chat: [chat[0]] }).unpriced.length);
});

test("a saved pass cannot override a named board failure in the workflow or its inputs", () => {
  const failed = { ...board, status: "passed", failed: ["design_rules"] };
  for (const type of ["case", "program"]) {
    for (const result of [check(wired(type, failed)), check(wired(type), { Board: JSON.stringify(failed) })]) {
      assert.ok(result.refusals.some(r => r.code === "CANNOT_RUN" && /design rules/.test(r.message)), type);
    }
    assert.deepEqual(check(wired(type, failed), { Board: JSON.stringify(board) }).refusals, []);
  }
  assert.deepEqual(check(wired("circuit", failed)).refusals, []);
});

test("refuse known bad wiring, board checks and module inputs before billing", () => {
  for (const type of ["case", "program"]) {
    for (const g of [step(type), wired(type, {}), wired(type, { ...board, status: "failed" }),
      wired(type, board, { circuit: "{}" }), wired(type, board, { prompt: " " })]) {
      assert.ok(check(g).refusals.length, JSON.stringify(g));
    }
    assert.deepEqual(check(wired(type)).refusals, []);
    assert.ok(check(wired(type), { Board: "{}" }).refusals.some(r => r.code === "CANNOT_RUN"));
  }
  assert.ok(check(wired("program", { ...board, nets: [] })).refusals.some(r => /no module/.test(r.message)));
  const g = example("case").minimalExample.graph;
  g.links[0].from.port = "netlist";
  assert.ok(check(g).refusals.some(r => r.code === "UNSAFE_WIRING"));
});

function env(t, key, value) {
  const was = process.env[key];
  const set = v => { if (v == null) delete process.env[key]; else process.env[key] = v; };
  set(value);
  t.after(() => set(was));
}
const kit = join(import.meta.dirname, "fixtures", "hardware-kit.mjs");
const sale = createWorkflowSale({ catalogsFor: async () => ({ chat }) });
const plan = '{"asked":["indicator light"]}';
const compare = '{"points":[{"n":1,"state":"there","why":"LED visible"}]}';
const design = ["```tsx", 'export default () => <board><led name="D1" /></board>', "```"].join("\n");
const enclosure = ["```js", "module.exports = function() { return { parts: [] }; };", "```"].join("\n");
const program = "import board, digitalio\nlamp = digitalio.DigitalInOut(board.D1)\nlamp.switch_to_output(value=True)\n";

async function host(t, answers, { useKit = true, saved } = {}) {
  env(t, "NANOODLE_CIRCUIT_KIT", useKit ? kit : null);
  env(t, "NANOODLE_CHROME_NO_SANDBOX", null);
  const dir = await mkdtemp(join(tmpdir(), "mcp-hardware-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (saved) await writeFile(join(dir, "hardware.json"), JSON.stringify(saved));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init?.method !== "POST") return Response.json({ data: chat });
    assert.match(String(url), /\/api\/v1\/chat\/completions$/);
    calls.push(JSON.parse(init.body));
    assert.ok(answers.length, "unexpected inference request");
    return Response.json({ choices: [{ message: { content: answers.shift() } }], cost: 0.0001 });
  });
  const registry = await loadTools({ dirs: saved ? [dir] : [], remote: true, hosted: true, outDir: dir,
    publicBase: "https://media.example.test", apiKey: "offline-test", baseUrl: "http://127.0.0.1:9107", log() {} });
  const prepare = graph => sale.prepare({ registry, name: "run_noodle", args: { graph } }, { terms: TERMS.EXACT });
  const run = async graph => {
    const job = await prepare(graph);
    const requestsSent = { count: 0 };
    const result = await registry.callTool(job.run, { pricedRequests: job.pricing.requestLimits, keepRunResult: true, requestsSent });
    assert.equal(requestsSent.count, calls.length);
    return result;
  };
  return { calls, dir, registry, prepare, run };
}
const text = result => result.content.map(part => part.text).filter(Boolean).join("\n");

test("without a kit, prices, exact sales and saved Circuit runs stop before inference", async t => {
  const g = step("circuit");
  const { registry, calls, prepare } = await host(t, [], { saved: g, useKit: false });
  const price = await registry.callTool({ name: "price_noodle", arguments: { graph: g } });
  assert.match(text(price), /circuit kit/i);
  await assert.rejects(prepare(g), /circuit kit/i);
  await assert.rejects(registry.callTool({ name: "hardware", arguments: {} }), /circuit kit/i);
  assert.deepEqual(calls, []);
});

test("a working board kit cannot authorize an unsupported Case or a disabled sandbox", async t => {
  const { dir, prepare, calls } = await host(t, []);
  const file = join(dir, "kit.mjs");
  await writeFile(file, `import "${new URL("./fixtures/hardware-kit.mjs", import.meta.url)}";`);
  env(t, "NANOODLE_CIRCUIT_KIT", dir);
  env(t, "FIXTURE_FLAT_KIT", "1");
  await prepare(step("circuit"));
  await assert.rejects(prepare(example("case").minimalExample.graph), error => {
    assert.match(error.message, /3D support/);
    assert.ok(!error.message.includes(dir) && !error.message.includes("PRIVATE"));
    return true;
  });
  process.env.NANOODLE_CHROME_NO_SANDBOX = "1";
  await assert.rejects(prepare(step("circuit")), /sandboxed Chromium/);
  assert.deepEqual(calls, []);
});

test("Program checks saved circuit text and returns code and a report without a kit", async t => {
  const g = wired("program", board, { maxTokens: 765 });
  const { calls, run } = await host(t, [program], { useKit: false });
  const result = await run(g);
  assert.deepEqual(calls.map(c => [c.model, c.max_tokens]), [[BUILDER, 765]]);
  assert.match(text(result), /lamp\.switch_to_output/);
  assert.match(text(result), /Result\.report: .*nobody has run/i);
  assert.match(text(result), /came as a text/);
});

test("a saved Program repair can use the quoted helper once and delivers the corrected source", async t => {
  const g = wired("program", board, { rounds: 1, maxTokens: 1000 });
  const line = "lamp = digitalio.DigitalInOut(board.D1)", bad = line.replace("D1", "D9");
  const answers = [program.replace(line, bad), diff("code.py", "missing line", line), diff("code.py", bad, line)];
  const { registry, calls } = await host(t, answers, { useKit: false, saved: g });
  const result = await registry.callTool({ name: "hardware", arguments: {} }, { savedPatchlingMaxUsd: "1" });
  assert.deepEqual(calls.map(c => [c.model, c.max_tokens]), [[BUILDER, 1000], [BUILDER, 1000], [REPAIR, 8192]]);
  assert.ok(text(result).includes(line));
  assert.ok(!text(result).includes(bad));
});

test("a failed check leaves the board and report but no ZIP or comparison charge", async t => {
  const { run, calls, dir } = await host(t, [plan, design.replace("export default", "// missing LED\nexport default")]);
  const result = await run(step("circuit"));
  assert.equal(calls.length, 2);
  assert.match(text(result), /\.report: NOT FINISHED/);
  assert.match(text(result), /\.schematic: .*\.png/);
  assert.ok(!(await readdir(dir)).some(file => file.endsWith(".zip")));
});

for (const type of ["circuit", "case"]) {
  test(type + " publishes the checked ZIP and all companion outputs through run_noodle", async t => {
    const g = example(type).minimalExample.graph;
    const answers = [plan, design, compare];
    if (type === "case") answers.push(plan, enclosure, compare);
    const expected = answers.length;
    const { calls, dir, run } = await host(t, answers);
    const result = await run(g);
    assert.equal(calls.length, expected);
    assert.ok(calls.every(c => c.max_tokens === 12288 && c.model === BUILDER));
    assert.match(text(result), /\.report: finished/);
    assert.match(text(result), /\.files: https:\/\/media.example.test\/out\/\S+\.zip/);
    const files = await readdir(dir);
    assert.equal(files.filter(f => f.endsWith(".glb")).length, 1);
    const zip = await readFile(join(dir, files.find(f => f.endsWith(".zip"))));
    assert.ok(zip.includes("report.txt") && zip.includes("Kit report"));
    if (type === "circuit") {
      assert.match(text(result), /\.schematic: .*\.png/);
      assert.match(text(result), /\.parts: LED D1/);
      assert.match(text(result), /\.netlist: D1.anode/);
      assert.match(text(result), /\.circuit: .*nanoodle-circuit\/1/);
    } else assert.match(text(result), /\.image: .*\.png/);
  });
}
