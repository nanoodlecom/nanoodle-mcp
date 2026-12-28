/**
 * Two things the intake fix handed to the rails fix, settled when the two were
 * merged (audit 2026-12-14 integration: intake-8, intake-11).
 *
 *   - A refusal list built outside checkGraphSafety gets the same limits as
 *     its own (limitRefusals: at most 100 refusals and 50,000 characters, the
 *     last line counting the rest). price_noodle's unknown-input lines are such
 *     a list, and a free listener holds no count of input names against its
 *     callers (RUN_CHECK_LIMITS), so a 300 kB request of 20,000 made-up input
 *     names drew a 1.9 MB answer of one refusal per name.
 *   - A free stdio server still repairs a share link damaged in transit and
 *     runs it; its run_noodle result now says so, as its price_noodle does.
 *
 * Offline: NanoGPT is the fixture stand-in, reached in-process.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { loadTools } from "../src/tools.mjs";
import { limitRefusals, MAX_REFUSALS, MAX_LOAD_INPUTS } from "../src/custom-workflow.mjs";
import { WORKED_GRAPH, WORKED_CATALOGS, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const BASE = "https://nanogpt.unknown-inputs.invalid";
// A real #g= link mangled in a chat paste (tests/custom-workflow-intake.test.mjs): a text node wired into an image node.
const MANGLED_REAL_LINK = "https://nanoodle.com/#g=H4sIAAAAAAAAA22RS47bMBBEr9LoNa2RxI8tXiBXSBBkwbF6bCIUKYgdf2Lo7gHpMTSLbLhoVlc9Fh94QdsJjGmkjPbnA_2IFo87H5kio0C-z1QmaZqegxvaQyvwjnZnWoEfnsKY0T6Q6cZo8RtFWhxTBgeZfQjgJ3ci-FjSBA7mJU0zC-AzRXDRT1XqGXzkVFbOaWG4-JESHIOfG1wFXtFK1a7iEy92G1hNrVTmSdX1_6NywD7eITsf3pNjSBEcnEK6-niCd5_Cn8lHykeKDJmcgOhPZxaQ2S0Z1y2636Lru17ZqtFKq67ttOl1BZGyMdJI3Ws5tHW4UWX_tzh0ba9u5UCBUxopoMWFLvTWN91bId9x2j1jVlGX6vazQ7Ttuv4SGHz8_eXvQimnlF2U5V9fhc1p4Vdhq0BOXwX9Jvh0r96xWKqSMaKVAi-erpXAxe9oldaNNNKovTLtIPdalIsfaOVwaPb9vt8Pxsj2oAelMB9dILTduv4DA-VefHUCAAA";
const REPAIRED = /this share link was damaged or cut short and was repaired as best it could be/;

let realFetch, nano;
const dirs = [];
before(() => {
  realFetch = globalThis.fetch;
  nano = nanoGptMock({ catalogs: WORKED_CATALOGS });
  // The registry's Workflows read the global fetch.
  globalThis.fetch = (url, init) => (new URL(String(url)).host === new URL(BASE).host ? nano.fetch(url, init) : realFetch(url, init));
});
after(async () => { globalThis.fetch = realFetch; await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

async function registryFor({ remote = false } = {}) {
  const out = await mkdtemp(join(tmpdir(), "unknown-inputs-"));
  dirs.push(out);
  return loadTools({ dirs: [], apiKey: "test-key", baseUrl: BASE, outDir: out,
    publicBase: remote ? "http://127.0.0.1:1" : null, log: () => {}, remote });
}
const text = (r) => (r.content || []).map((c) => c.text || "").join("\n");

test("limitRefusals counts problems it was told of but never built, and changes nothing under its limits", () => {
  const few = [{ code: "A", message: "one" }, { code: "B", message: "two" }];
  assert.equal(limitRefusals(few), few);
  assert.equal(few.length, 2);
  assert.equal(few[1].message, "two");
  // 100 built and 900 more known: 99 listed, the last line counting 901.
  const many = Array.from({ length: MAX_REFUSALS }, (_, i) => ({ code: "BAD_INPUTS", message: `unknown input "k${i}"` }));
  limitRefusals(many, 900);
  assert.equal(many.length, MAX_REFUSALS);
  assert.equal(many[98].message, 'unknown input "k98"');
  assert.equal(many[99].message, "and 901 more problems, not listed; fix the ones above and check the graph again");
  // Fewer built than the cap, the rest only counted.
  const some = [{ code: "BAD_INPUTS", message: "x" }];
  limitRefusals(some, 1);
  assert.equal(some.length, 2);
  assert.equal(some[1].message, "and 1 more problem, not listed; fix the ones above and check the graph again");
});

test("price_noodle lists unknown input names within the refusal limits, on a free HTTP listener and over stdio", async () => {
  const many = (n) => {
    const inputs = { Idea: "a lighthouse at dawn" };
    for (let i = 0; i < n; i++) inputs[`k${String(i).padStart(8, "0")}`] = "";
    return inputs;
  };
  // An HTTP listener reads at most MAX_LOAD_INPUTS (4,000) input names and refuses more
  // unread (tests/caller-name-caps.test.mjs), so its list is checked at the most it reads.
  const over = await (await registryFor({ remote: true })).callTool({ name: "price_noodle", arguments: { graph: WORKED_GRAPH, inputs: many(20_000) } });
  assert.deepEqual(over.structuredContent.thisServer.refusals.map((x) => x.code), ["INPUTS_TOO_LARGE"]);
  assert.ok(JSON.stringify(over).length < 120_000);
  for (const remote of [true, false]) {
    const N = remote ? MAX_LOAD_INPUTS - 1 : 20_000;
    const inputs = many(N);
    const registry = await registryFor({ remote });
    const r = await registry.callTool({ name: "price_noodle", arguments: { graph: WORKED_GRAPH, inputs } });
    const stop = r.structuredContent.thisServer.refusals;
    assert.equal(stop.length, MAX_REFUSALS, `remote ${remote}`);
    assert.match(stop[0].message, /^unknown input "k00000000" — this graph's inputs: "Idea"/);
    assert.equal(stop[1].message, 'unknown input "k00000001"');
    assert.equal(stop[MAX_REFUSALS - 1].message, `and ${N - (MAX_REFUSALS - 1)} more problems, not listed; fix the ones above and check the graph again`);
    // Before: one refusal per name, a 1.9 MB answer to a 300 kB request.
    const bytes = JSON.stringify(r).length;
    assert.ok(bytes < 120_000, `remote ${remote}: a ${bytes}-byte answer`);
  }
  // A few unknown names are listed as before: the graph's inputs on the first line only.
  const registry = await registryFor({ remote: true });
  const r = await registry.callTool({ name: "price_noodle", arguments: { graph: WORKED_GRAPH, inputs: { Idea: "x", Mood: "y", Tone: "z" } } });
  assert.deepEqual(r.structuredContent.thisServer.refusals.map((x) => x.message),
    ['unknown input "Mood" — this graph\'s inputs: "Idea", "System_prompt"', 'unknown input "Tone"']);
});

// With the safety check off (--allow-unsafe-graphs), what stops a run is the engine's own load
// warnings: one per wire, each naming its node in full. 1,600 wires into a node with a
// 20,000-character name made a 100 kB request's price_noodle answer 64 MB, and run_noodle's error 32 MB
// (audit 2026-12-14, final verification).
test("with the graph checks off, the engine's warnings are listed within the refusal limits too", async () => {
  const graph = { v: 1, nodes: [{ id: "s", type: "text", name: "s", fields: { text: "x" } }, { id: "d", type: "text", name: "D".repeat(20_000), fields: { text: "" } }],
    links: Array.from({ length: 1600 }, (_, i) => ({ id: "l" + i, from: { node: "s", port: "text" }, to: { node: "d", port: "zz" + i } })) };
  const out = await mkdtemp(join(tmpdir(), "unknown-inputs-unsafe-"));
  dirs.push(out);
  const registry = await loadTools({ dirs: [], apiKey: "test-key", baseUrl: BASE, outDir: out, publicBase: "http://127.0.0.1:1", log: () => {},
    remote: true, allowUnsafeGraphs: true });
  const r = await registry.callTool({ name: "price_noodle", arguments: { graph } });
  const stop = r.structuredContent.thisServer.refusals;
  assert.equal(r.structuredContent.thisServer.ok, false);
  assert.ok(stop.length > 1 && stop.length <= MAX_REFUSALS, `${stop.length} refusals`);
  const engine = stop.filter((x) => x.code === "CANNOT_RUN");
  assert.equal(engine[0], stop[0]);
  assert.match(engine.at(-1).message, /^and \d+ more problems, not listed; fix the ones above and check the graph again$/);
  assert.equal(engine.length - 1 + Number(/^and (\d+)/.exec(engine.at(-1).message)[1]), 1600, "every warning is listed or counted");
  const bytes = JSON.stringify(r).length;
  assert.ok(bytes < 300_000, `a ${bytes}-byte answer`);
  await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph } }), (e) => {
    assert.match(e.message, /^this graph can't run headlessly — /);
    assert.ok(e.message.length < 60_000, `a ${e.message.length}-character error`);
    assert.match(e.message, /and \d+ more problems, not listed/);
    return true;
  });
});

test("a free stdio server's run_noodle says when it ran a share link it had to repair, and only then", async () => {
  const registry = await registryFor();
  const repaired = await registry.callTool({ name: "run_noodle", arguments: { url: MANGLED_REAL_LINK } });
  assert.equal(repaired.isError, undefined, text(repaired));
  assert.match(text(repaired), REPAIRED);
  const graph = { v: 1, nodes: [
    { id: "n1", type: "text", fields: { text: "a tiny sailboat" } },
    { id: "n2", type: "image", fields: { model: WORKED_CATALOGS.image[0].id, size: "1024x1024" } },
  ], links: [{ id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } }] };
  const intact = await registry.callTool({ name: "run_noodle", arguments: { url: `https://nanoodle.com/#g=${gzipSync(JSON.stringify(graph)).toString("base64url")}` } });
  assert.equal(intact.isError, undefined, text(intact));
  assert.doesNotMatch(text(intact), REPAIRED);
  // An HTTP listener refuses the damaged link instead of running a repaired guess.
  const remote = await registryFor({ remote: true });
  await assert.rejects(remote.callTool({ name: "run_noodle", arguments: { url: MANGLED_REAL_LINK } }), /damaged|copy the whole link again/);
});
