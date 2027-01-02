// Safety rules for caller-supplied workflow graphs on a paid server:
// node allowlist, typed wiring, field values, caps and argument parsing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { NODE_TYPES, Workflow } from "nanoodle";
import {
  NODE_POLICY, DEFAULT_LIMITS, GraphArgsError, GraphRefusedError,
  readGraphArgs, checkGraphSafety, assertGraphSafe, applyInputs, bindPaidGraph,
} from "../src/custom-workflow.mjs";

const link = (id, from, fromPort, to, toPort) => ({ id, from: { node: from, port: fromPort }, to: { node: to, port: toPort } });
const graph = (nodes, links = []) => ({ v: 1, nodes, links });
const codes = (r) => r.refusals.map((x) => x.code);

const IMG = { model: "blackforestlabs/flux-3/klein/text-to-image", size: "1024x1024" };

test("NODE_POLICY covers every engine node type, and nothing else", () => {
  assert.deepEqual(Object.keys(NODE_POLICY).sort(), Object.keys(NODE_TYPES).sort());
  for (const [type, p] of Object.entries(NODE_POLICY)) {
    assert.equal(typeof p.allowed, "boolean", type);
    assert.ok(p.why && p.why.length > 5, type);
  }
});

const NEW_METERED = ["cleanvoice", "inpaint", "remix", "splitsong", "transcribe", "vedit", "videosound", "vision"];
const NEW_FREE = ["aupload", "compare", "dupload", "endpoint", "mupload", "split", "upload", "vupload"];

test("Train Network is the only executor step reserved for local stdio", () => {
  const types = Object.keys(NODE_POLICY).sort();
  assert.deepEqual(types.filter(t => !NODE_POLICY[t].allowed), ["trainnet"]);
});

test("both hosted support tables name each allowed SDK node once", () => {
  const allowed = Object.keys(NODE_TYPES).filter(type => NODE_POLICY[type].allowed).sort();
  for (const [file, title, column] of [
    ["README.md", "| What runs | Node types |", 2],
    ["docs/near-payments.md", "| Node type | Allowed | Requirements and behavior |", 1],
  ]) {
    const markdown = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    const table = markdown.split(title)[1].split("\n\n")[0];
    const types = table.split("\n").flatMap(line => {
      const cells = line.split("|");
      if (column === 1 && cells[2]?.trim() !== "yes") return [];
      return [...(cells[column] || "").matchAll(/`([\w-]+)`/g)].map(match => match[1]);
    });
    assert.deepEqual(types.sort(), allowed, file);
  }
});

for (const type of [...NEW_FREE, ...NEW_METERED]) {
  test(`a ${type} node missing required inputs reports the actual problem`, () => {
    const r = checkGraphSafety(graph([{ id: "a", type, name: "My " + type, fields: {} }]), { paid: true });
    assert.equal(r.ok, false);
    const expected = type === "endpoint" ? "UNSAFE_ENDPOINT" :
      type.endsWith("upload") || type === "inpaint" ? "UNSAFE_FIELD" : "CANNOT_RUN";
    assert.ok(!codes(r).includes("NODE_NOT_ALLOWED"));
    assert.ok(r.refusals.some(x => x.code === expected && x.nodeId === "a" && x.type === type && x.message.length > 8),
      JSON.stringify(r.refusals));
  });
}

test("a malformed model ID cannot silently select a default on a media step", () => {
  for (const type of NEW_METERED) for (const model of [true, 0, ["a"], {}]) {
    const g = graph([{ id: "a", type, fields: { model } }]);
    for (const r of [checkGraphSafety(g, { paid: true }), bindPaidGraph(g, {})]) {
      assert.ok(r.refusals.some(x => x.code === "BAD_FIELD" && x.nodeId === "a" && /fields\.model/.test(x.message)),
        type + " " + JSON.stringify(r.refusals));
    }
  }
});

test("legacy image transitions migrate and still require a valid uploaded image", () => {
  for (const type of ["particlemorph", "inktransition"]) {
    const old = { id: "old", type, fields: {} };
    const wire = link("1", "source", "image", "old", "image");
    const result = checkGraphSafety(graph([{ id: "source", type: "image", fields: { ...IMG, prompt: "sky" } }, old], [wire]), { paid: true });
    assert.deepEqual(result.refusals, []);
    const renderer = result.workflowGraph.nodes.find(n => n.id === old.id);
    assert.equal(renderer.type, "transitionimage");
    assert.equal(renderer.fields.effect, type);

    const missing = checkGraphSafety(graph([{ id: "source", type: "upload", fields: {} }, old], [wire]), { paid: true });
    assert.ok(missing.refusals.some(r => r.code === "UNSAFE_FIELD" && r.nodeId === "source"));
    const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const uploaded = checkGraphSafety(graph([{ id: "source", type: "upload", fields: { image } }, old], [wire]), { paid: true });
    assert.deepEqual(uploaded.refusals, []);
  }
});

test("a missing upload explains how to supply the file", () => {
  const r = checkGraphSafety(graph([{ id: "u", type: "upload", fields: {} }]));
  assert.match(r.refusals[0].message, /image input.*typed base64 data URL or a public HTTPS link/);
});

test("an unknown node type is refused as UNKNOWN_NODE (and not double-reported)", () => {
  const r = checkGraphSafety(graph([{ id: "d", type: "draw", fields: {} }]));
  assert.deepEqual(codes(r), ["UNKNOWN_NODE"]);
  assert.equal(r.refusals[0].nodeId, "d");
  assert.equal(r.refusals[0].type, "draw");
  assert.match(r.refusals[0].message, /unknown type "draw"/);
});

test("a graph the engine cannot load is BAD_GRAPH", () => {
  for (const bad of [null, 42, "x", {}, { nodes: "no" }]) {
    const r = checkGraphSafety(bad);
    assert.equal(r.ok, false);
    assert.equal(r.workflowGraph, null);
    assert.equal(r.refusals[0].code, "BAD_GRAPH");
  }
});

test("a cycle and duplicate node ids are BAD_GRAPH", () => {
  const cyc = checkGraphSafety(graph(
    [{ id: "a", type: "llm", fields: { model: "m" } }, { id: "b", type: "llm", fields: { model: "m" } }],
    [link("1", "a", "text", "b", "prompt"), link("2", "b", "text", "a", "prompt")]));
  assert.deepEqual(codes(cyc), ["BAD_GRAPH"]);
  assert.match(cyc.refusals[0].message, /cycle/);
  const dup = checkGraphSafety(graph([{ id: "a", type: "text", fields: {} }, { id: "a", type: "text", fields: {} }]));
  assert.ok(codes(dup).includes("BAD_GRAPH"));
});

test("text -> edit.image is UNSAFE_WIRING", () => {
  const r = checkGraphSafety(graph(
    [{ id: "t", type: "text", fields: { text: "x" } }, { id: "e", type: "edit", fields: { ...IMG, prompt: "p" } }],
    [link("1", "t", "text", "e", "image")]));
  assert.deepEqual(codes(r), ["UNSAFE_WIRING"]);
  assert.equal(r.refusals[0].nodeId, "e");
  assert.match(r.refusals[0].message, /media port "image".*only media from an upstream workflow step/);
});

test("text -> edit.image2 (numbered edit source) is UNSAFE_WIRING too", () => {
  const r = checkGraphSafety(graph(
    [{ id: "t", type: "text", fields: { text: "x" } }, { id: "e", type: "edit", fields: { ...IMG, prompt: "p" } }],
    [link("1", "t", "text", "e", "image2")]));
  assert.deepEqual(codes(r), ["UNSAFE_WIRING"]);
});

test("image -> edit.image is fine; so are image -> llm.img1, image -> ivideo.image and decide.image -> edit", () => {
  const r = checkGraphSafety(graph([
    { id: "i", type: "image", fields: { ...IMG, prompt: "a cat" } },
    { id: "e", type: "edit", fields: { ...IMG, prompt: "make it blue" } },
    { id: "v", type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "describe" } },
    { id: "iv", type: "ivideo", fields: { model: "vid", prompt: "move" } },
    { id: "d", type: "decide", fields: { model: "z-ai/glm-5.3-flash", mode: "yesno", question: "best?" } },
    { id: "e2", type: "edit", fields: { ...IMG, prompt: "again" } },
  ], [
    link("1", "i", "image", "e", "image"), link("2", "i", "image", "v", "img1"), link("3", "i", "image", "iv", "image"),
    link("4", "e", "image", "d", "img1"), link("5", "d", "image", "e2", "image"),
  ]));
  assert.deepEqual(r.refusals, []);
  assert.equal(r.ok, true);
  assert.ok(r.workflowGraph && Array.isArray(r.workflowGraph.nodes));
});

test("text -> image.model is UNSAFE_WIRING", () => {
  const r = checkGraphSafety(graph(
    [{ id: "t", type: "text", fields: { text: "other-model" } }, { id: "i", type: "image", fields: IMG }],
    [link("1", "t", "text", "i", "model")]));
  assert.deepEqual(codes(r), ["UNSAFE_WIRING"]);
});

test("even a media output may not be wired into model (it is a setting, not a media input)", () => {
  const r = checkGraphSafety(graph(
    [{ id: "a", type: "image", fields: IMG }, { id: "b", type: "image", fields: IMG }],
    [link("1", "a", "image", "b", "model")]));
  assert.deepEqual(codes(r), ["UNSAFE_WIRING"]);
  assert.match(r.refusals[0].message, /not a media input/);
});

test("wires into settings (pricing fields among them) are refused; wires into prompt/system are fine", () => {
  const assignments = [
    ["image", "size"], ["image", "variations"], ["image", "modelOpts"], ["image", "loraUrl"], ["image", "loras"],
    ["tvideo", "duration"], ["tvideo", "resolution"], ["llm", "maxTokens"],
  ];
  for (const [type, port] of assignments) {
    const routed = graph(
      [{ id: "t", type: "text", fields: { text: "9" } }, { id: "dest", type, fields: { model: "m" } }],
      [link("1", "t", "text", "dest", port)]);
    assert.deepEqual(new Workflow(routed, { quiet: true }).warnings, [], `${type}.${port} must be an engine-supported assignment`);
    const r = checkGraphSafety(routed);
    assert.deepEqual(codes(r), ["UNSAFE_WIRING"], port);
    assert.match(r.refusals[0].message, new RegExp(`targets "${port}", which a wire may not set on a paid server`));
  }
  const ok = checkGraphSafety(graph(
    [{ id: "t", type: "text", fields: { text: "hi" } }, { id: "l", type: "llm", fields: { model: "m" } }],
    [link("1", "t", "text", "l", "prompt"), link("2", "t", "text", "l", "system")]));
  assert.equal(ok.ok, true, JSON.stringify(ok.refusals));
});

test("an invalid routing assignment still refuses and preserves SDK wire diagnostics", () => {
  const invalid = graph(
    [{ id: "t", type: "text", fields: { text: "9" } }, { id: "l", type: "llm", fields: { model: "m" } }],
    [link("1", "t", "text", "l", "url")]);
  const r = checkGraphSafety(invalid);
  assert.equal(r.ok, false);
  assert.ok(r.refusals.every(refusal => refusal.code === "UNSAFE_WIRING"));
  assert.ok(r.refusals.some(refusal => refusal.message.includes('targets "url", which a wire may not set on a paid server')));
  for (const warning of new Workflow(invalid, { quiet: true }).warnings) {
    assert.match(warning, /has no input port "url"/);
    assert.ok(r.refusals.some(refusal => refusal.message === warning));
  }
});

test("competing input sources are refused with the SDK wire diagnostic", t => {
  const conflicting = graph([
    { id: "left", type: "text", fields: { text: "first input" } },
    { id: "right", type: "text", fields: { text: "second input" } },
    { id: "request", type: "llm", fields: { model: "m", prompt: "stored prompt" } },
  ], [
    link("1", "left", "text", "request", "prompt"),
    link("2", "right", "text", "request", "prompt"),
  ]);
  const { warnings } = new Workflow(conflicting, { quiet: true });
  if (!warnings.length) return t.skip("installed SDK predates competing-wire diagnostics");

  assert.match(warnings[0], /input request\.prompt has competing wires from left\.text, right\.text/);
  const r = checkGraphSafety(conflicting);
  assert.equal(r.ok, false);
  assert.deepEqual(r.refusals, [{ code: "UNSAFE_WIRING", message: warnings[0] }]);
});

test("a URL in a field is UNSAFE_FIELD (metadata address on llm.system)", () => {
  const r = checkGraphSafety(graph([{ id: "l", type: "llm", name: "Writer", fields: { model: "m", system: "http://169.254.169.254/" } }]));
  assert.deepEqual(codes(r), ["UNSAFE_FIELD"]);
  assert.equal(r.refusals[0].nodeId, "l");
  assert.match(r.refusals[0].message, /node "Writer" \(llm\): fields\.system starts with "http:"/);
});

test("data:, file:, blob: and nested values are caught; URLs inside prose are not", () => {
  for (const v of ["data:image/png;base64,AAAA", " file:///etc/passwd", "BLOB:x", "HTTPS://x"]) {
    const r = checkGraphSafety(graph([{ id: "l", type: "llm", fields: { model: "m", prompt: v } }]));
    assert.deepEqual(codes(r), ["UNSAFE_FIELD"], v);
  }
  const nested = checkGraphSafety(graph([{ id: "v", type: "tvideo", fields: { model: "m", loras: [{ url: "https://cdn.example/a", note: ["ok", "data:x"] }] } }]));
  assert.deepEqual(codes(nested), ["UNSAFE_FIELD"]);
  assert.match(nested.refusals[0].message, /fields\.loras\[0\]\.note\[1\]/);
  const prose = checkGraphSafety(graph([{ id: "l", type: "llm", fields: { model: "m", prompt: "summarise https://example.com for me" } }]));
  assert.equal(prose.ok, true);
});

test("tvideo loraUrl https is fine, loraUrl http is refused; loras[i].url follows the same rule", () => {
  const ok = checkGraphSafety(graph([{ id: "v", type: "tvideo", fields: { model: "m", loraUrl: "https://cdn.example/l.safetensors" } }]));
  assert.equal(ok.ok, true, JSON.stringify(ok.refusals));
  const frame = [{ id: "i", type: "image", fields: { ...IMG, prompt: "a cat" } }];
  const okList = checkGraphSafety(graph([...frame, { id: "v", type: "ivideo", fields: { model: "m", loras: [{ url: "https://cdn.example/a" }] } }], [link("1", "i", "image", "v", "image")]));
  assert.equal(okList.ok, true, JSON.stringify(okList.refusals));
  const bad = checkGraphSafety(graph([{ id: "v", type: "tvideo", fields: { model: "m", loraUrl: "http://10.0.0.1/l" } }]));
  assert.deepEqual(codes(bad), ["UNSAFE_FIELD"]);
  assert.match(bad.refusals[0].message, /must start with https:\/\//);
  const badList = checkGraphSafety(graph([...frame, { id: "v", type: "ivideo", fields: { model: "m", loras: [{ url: "file:///x" }] } }], [link("1", "i", "image", "v", "image")]));
  assert.deepEqual(codes(badList), ["UNSAFE_FIELD"]);
  // The exception is for video nodes only.
  const notVideo = checkGraphSafety(graph([{ id: "i", type: "image", fields: { ...IMG, loraUrl: "https://cdn.example/l" } }]));
  assert.deepEqual(codes(notVideo), ["UNSAFE_FIELD"]);
});

test("node cap counts every node, comments included", () => {
  const nodes = Array.from({ length: DEFAULT_LIMITS.maxNodes + 1 }, (_, i) => ({ id: "c" + i, type: "comment", fields: { text: "note" } }));
  assert.deepEqual(codes(checkGraphSafety(graph(nodes))), ["TOO_MANY_NODES"]);
  assert.equal(checkGraphSafety(graph(nodes.slice(1))).ok, true);
  assert.deepEqual(codes(checkGraphSafety(graph(nodes.slice(0, 3)), { limits: { maxNodes: 2 } })), ["TOO_MANY_NODES"]);
});

test("byte cap stops before anything else", () => {
  const big = graph([{ id: "u", type: "upload", fields: { text: "x".repeat(DEFAULT_LIMITS.maxGraphBytes) } }]);
  const r = checkGraphSafety(big);
  assert.deepEqual(codes(r), ["GRAPH_TOO_LARGE"]);
  assert.equal(r.workflowGraph, null);
});

test("input caps: key count, one value, total, and non-string values", () => {
  const g = graph([{ id: "t", type: "text", name: "Idea", fields: { text: "" } }]);
  const many = Object.fromEntries(Array.from({ length: DEFAULT_LIMITS.maxInputKeys + 1 }, (_, i) => ["k" + i, "v"]));
  assert.deepEqual(codes(checkGraphSafety(g, { inputs: many })), ["INPUTS_TOO_LARGE"]);
  assert.deepEqual(codes(checkGraphSafety(g, { inputs: { Idea: "x".repeat(DEFAULT_LIMITS.maxInputChars + 1) } })), ["INPUTS_TOO_LARGE"]);
  const total = { a: "x".repeat(19_000), b: "x".repeat(19_000), c: "x".repeat(19_000) };
  const rt = checkGraphSafety(g, { inputs: total });
  assert.deepEqual(codes(rt), ["INPUTS_TOO_LARGE"]);
  assert.match(rt.refusals[0].message, /total 57000 characters/);
  const ns = checkGraphSafety(g, { inputs: { Idea: 5 } });
  assert.deepEqual(codes(ns), ["INPUTS_TOO_LARGE"]);
  assert.match(ns.refusals[0].message, /input "Idea" must be a string \(got number\)/);
  assert.equal(checkGraphSafety(g, { inputs: { Idea: "fine" } }).ok, true);
});

test("several problems are all reported at once", () => {
  const nodes = [
    { id: "u", type: "upload", fields: {} },
    { id: "x", type: "draw", fields: {} },
    { id: "ep", type: "endpoint", fields: { url: "http://127.0.0.1:8080/" } },
    { id: "t", type: "text", fields: { text: "x" } },
    { id: "e", type: "edit", fields: { ...IMG, prompt: "p" } },
    { id: "l", type: "llm", fields: { model: "m", system: "file:///etc/hosts" } },
  ];
  const r = checkGraphSafety(graph(nodes, [link("1", "t", "text", "e", "image"), link("2", "t", "text", "l", "maxTokens")]),
    { inputs: { a: 1 } });
  const got = new Set(codes(r));
  for (const c of ["UNSAFE_ENDPOINT", "UNKNOWN_NODE", "UNSAFE_WIRING", "UNSAFE_FIELD", "INPUTS_TOO_LARGE"]) assert.ok(got.has(c), c);
  assert.equal(got.has("NODE_NOT_ALLOWED"), false);
  assert.equal(r.refusals.filter((x) => x.code === "UNSAFE_WIRING").length, 2);
  assert.ok(r.refusals.some(x => x.code === "UNSAFE_ENDPOINT" && x.nodeId === "ep"));
  for (const id of ["u", "l"]) assert.ok(r.refusals.some(x => x.code === "UNSAFE_FIELD" && x.nodeId === id));
  assert.throws(() => assertGraphSafe(graph(nodes)), (e) => {
    assert.ok(e instanceof GraphRefusedError);
    assert.equal(e.name, "GraphRefusedError");
    assert.equal(e.mcpCode, undefined);
    assert.ok(e.refusals.length >= 3);
    assert.equal(e.message, e.refusals.map((x) => x.message).join("; "));
    return true;
  });
});

test("assertGraphSafe returns the engine graph for a safe graph", () => {
  const g = assertGraphSafe(graph([{ id: "t", type: "text", fields: { text: "hi" } }]));
  assert.equal(g.nodes[0].id, "t");
});

test("applyInputs writes matching inputs (case-insensitive, schema-safe keys) into a copy", () => {
  const wf = assertGraphSafe(graph([
    { id: "t", type: "text", name: "Big Idea!", fields: { text: "" } },
    { id: "c", type: "choice", name: "Tone", fields: { options: "warm\ncold" } },
  ]));
  const a = applyInputs(wf, { "big idea!": "one", tone: "cold", nope: "ignored" });
  assert.equal(a.nodes[0].fields.text, "one");
  assert.equal(a.nodes[1].fields.selected, "cold");
  assert.equal(wf.nodes[0].fields.text, "", "original untouched");
  const b = applyInputs(wf, { Big_Idea: "two" });
  assert.equal(b.nodes[0].fields.text, "two");
});

// ---------------------------------------------------------------------------
// readGraphArgs
// ---------------------------------------------------------------------------

const neverFetch = () => { throw new Error("fetch must not be called"); };

test("readGraphArgs: both graph and url is GraphArgsError (-32602); so is neither, each with its own message", async () => {
  for (const [args, message] of [
    [{ graph: { nodes: [] }, url: "https://nanoodle.com/#g=x" }, 'pass either "graph" (a nanoodle graph object) or "url" (a share link), not both'],
    [{}, 'pass "graph" (a nanoodle graph object) or "url" (a share link); neither was given'],
    [{ inputs: {} }, 'pass "graph" (a nanoodle graph object) or "url" (a share link); neither was given'],
  ]) {
    await assert.rejects(readGraphArgs(args, { fetch: neverFetch }), (e) => {
      assert.ok(e instanceof GraphArgsError);
      assert.equal(e.name, "GraphArgsError");
      assert.equal(e.mcpCode, -32602);
      assert.equal(e.message, message);
      return true;
    });
  }
});

test("readGraphArgs: non-object args, bad graph and bad inputs are GraphArgsError", async () => {
  for (const args of [null, "x", [], { graph: [] }, { graph: "not json" }, { graph: "[1]" },
    { graph: { nodes: [] }, inputs: "x" }, { graph: { nodes: [] }, inputs: { a: 1 } }, { url: 5 }]) {
    await assert.rejects(readGraphArgs(args, { fetch: neverFetch }), (e) => e instanceof GraphArgsError && e.mcpCode === -32602,
      JSON.stringify(args));
  }
});

test("readGraphArgs: graph given as a JSON string works; inputs default to {}", async () => {
  const g = graph([{ id: "t", type: "text", fields: { text: "hi" } }]);
  const r = await readGraphArgs({ graph: JSON.stringify(g) }, { fetch: neverFetch });
  assert.deepEqual(r, { graph: g, source: "graph", url: null, inputs: {} });
  const r2 = await readGraphArgs({ graph: g, inputs: { Text: "x" } });
  assert.deepEqual(r2.inputs, { Text: "x" });
});

test("readGraphArgs: a fragment-less url with allowShortLinks:false is SHORT_LINK, without any fetch", async () => {
  let calls = 0;
  const fetch = async () => { calls++; throw new Error("no"); };
  await assert.rejects(readGraphArgs({ url: "https://da.gd/abc" }, { allowShortLinks: false, fetch }), (e) => {
    assert.ok(e instanceof GraphRefusedError);
    assert.equal(e.refusals[0].code, "SHORT_LINK");
    assert.match(e.message, /#g=, #j= or #a=/);
    return true;
  });
  assert.equal(calls, 0);
});

test("readGraphArgs: a direct #g= link decodes offline (fixture and freshly encoded)", async () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/share/g-starter.json", import.meta.url), "utf8"));
  const r = await readGraphArgs({ url: fx.url, inputs: { Text: "x" } }, { allowShortLinks: false, fetch: neverFetch });
  assert.equal(r.source, "url");
  assert.equal(r.url, fx.url);
  assert.deepEqual(r.graph, fx.graph);
  assert.deepEqual(r.inputs, { Text: "x" });

  const g = graph([{ id: "t", type: "text", name: "Idea", fields: { text: "" } }]);
  const url = `https://nanoodle.com/#g=${gzipSync(JSON.stringify(g)).toString("base64url")}`;
  const r2 = await readGraphArgs({ url }, { allowShortLinks: false, fetch: neverFetch });
  assert.deepEqual(r2.graph, g);
});

test("readGraphArgs: an undecodable link is BAD_GRAPH", async () => {
  await assert.rejects(readGraphArgs({ url: "https://nanoodle.com/#g=!!!" }, { fetch: neverFetch }),
    (e) => e instanceof GraphRefusedError && e.refusals[0].code === "BAD_GRAPH");
});

test("modelOpts and extraJson are refused (they could replace the priced model or length); empty ones are fine", () => {
  const video = checkGraphSafety(graph([{ id: "v", type: "tvideo", name: "Clip", fields: { model: "m", modelOpts: { model: "openai/sora-2-pro", duration: 25 } } }]));
  assert.deepEqual(codes(video), ["UNSAFE_FIELD"]);
  assert.match(video.refusals[0].message, /node "Clip" \(tvideo\): fields\.modelOpts is sent to the provider as-is/);
  const tts = checkGraphSafety(graph([{ id: "s", type: "tts", fields: { model: "xai-tts", extraJson: '{"model":"elevenlabs/eleven-v4"}' } }]));
  assert.deepEqual(codes(tts), ["UNSAFE_FIELD"]);
  assert.match(tts.refusals[0].message, /fields\.extraJson/);
  const m3d = checkGraphSafety(graph([{ id: "m", type: "model3d", fields: { modelOpts: { texture: true } } }]));
  assert.deepEqual(codes(m3d), ["UNSAFE_FIELD"]);
  const empty = checkGraphSafety(graph([{ id: "v", type: "tvideo", fields: { model: "m", modelOpts: {}, extraJson: "  " } }]));
  assert.equal(empty.ok, true, JSON.stringify(empty.refusals));
});

test("llm maxTokens must be a whole number >= 1 when set; duration must be a number of seconds", () => {
  for (const v of ["abc", "0", "-5", "1.5", 0, "10k"]) {
    const r = checkGraphSafety(graph([{ id: "l", type: "llm", fields: { model: "m", maxTokens: v } }]));
    assert.deepEqual(codes(r), ["BAD_FIELD"], String(v));
    assert.match(r.refusals[0].message, /fields\.maxTokens must be a whole number/);
  }
  for (const v of [undefined, "", "300", 300]) {
    const fields = { model: "m" };
    if (v !== undefined) fields.maxTokens = v;
    assert.equal(checkGraphSafety(graph([{ id: "l", type: "llm", fields }])).ok, true, String(v));
  }
  for (const type of ["tvideo", "ivideo", "music"]) {
    // An ivideo runs only with a first frame wired in.
    const frame = type === "ivideo" ? [[{ id: "i", type: "image", fields: { ...IMG, prompt: "a cat" } }], [link("1", "i", "image", "x", "image")]] : [[], []];
    const bad = checkGraphSafety(graph([...frame[0], { id: "x", type, fields: { model: "m", duration: "5s" } }], frame[1]));
    assert.deepEqual(codes(bad), ["BAD_FIELD"], type);
    assert.equal(checkGraphSafety(graph([...frame[0], { id: "x", type, fields: { model: "m", duration: "5" } }], frame[1])).ok, true, type);
  }
});

test("a media output may not feed a text field, and audio may not feed an llm (unpriced input)", () => {
  const imgToPrompt = checkGraphSafety(graph(
    [{ id: "i", type: "image", fields: IMG }, { id: "l", type: "llm", fields: { model: "m" } }],
    [link("1", "i", "image", "l", "prompt")]));
  assert.deepEqual(codes(imgToPrompt), ["UNSAFE_WIRING"]);
  assert.match(imgToPrompt.refusals[0].message, /media can only feed a media port/);
  const audioToLlm = checkGraphSafety(graph(
    [{ id: "s", type: "tts", fields: { model: "t", prompt: "hi" } }, { id: "l", type: "llm", fields: { model: "m", prompt: "listen" } }],
    [link("1", "s", "audio", "l", "audio")]));
  assert.deepEqual(codes(audioToLlm), ["UNSAFE_WIRING"]);
  assert.match(audioToLlm.refusals[0].message, /billed by its length/);
});

test("a share link that inflates past maxGraphBytes is refused before it is decoded (no zip bomb)", async () => {
  const json = '{"nodes":[],"links":[],"pad":"' + " ".repeat(50 * 1024 * 1024) + '"}';
  const url = "https://nanoodle.com/#g=" + gzipSync(Buffer.from(json), { level: 9 }).toString("base64url");
  const before = process.memoryUsage().rss;
  const t0 = Date.now();
  await assert.rejects(readGraphArgs({ url }, { allowShortLinks: false, limits: DEFAULT_LIMITS }), (e) => {
    assert.ok(e instanceof GraphRefusedError);
    assert.equal(e.refusals[0].code, "GRAPH_TOO_LARGE");
    return true;
  });
  assert.ok(Date.now() - t0 < 1000, "bounded inflate is fast");
  assert.ok(process.memoryUsage().rss - before < 40 * 1024 * 1024, "nothing near 50 MB was allocated");
  // an over-long link and an over-long graph string are refused by length
  await assert.rejects(readGraphArgs({ url: "https://nanoodle.com/#j=" + "A".repeat(DEFAULT_LIMITS.maxGraphBytes * 2 + 10) }, { limits: DEFAULT_LIMITS }), { name: "GraphRefusedError" });
  await assert.rejects(readGraphArgs({ graph: " ".repeat(DEFAULT_LIMITS.maxGraphBytes + 1) }, { limits: DEFAULT_LIMITS }), { name: "GraphRefusedError" });
  // a normal link still decodes
  const small = "https://nanoodle.com/#g=" + gzipSync(Buffer.from(JSON.stringify(graph([{ id: "t", type: "text", fields: { text: "hi" } }])))).toString("base64url");
  const ok = await readGraphArgs({ url: small }, { allowShortLinks: false, limits: DEFAULT_LIMITS });
  assert.equal(ok.graph.nodes[0].id, "t");
});

test("applyInputs preserves a native key when generated input suffixes collide", () => {
  const g = graph([
    { id: "a", type: "llm", name: "My idea", fields: { model: "m", prompt: "" } },
    { id: "b", type: "llm", name: "My idea!", fields: { model: "m", prompt: "" } },
    { id: "c", type: "llm", name: "My_idea_2", fields: { model: "m", prompt: "" } },
  ]);
  const wf = checkGraphSafety(g).workflowGraph;
  const out = applyInputs(wf, { My_idea: "first", My_idea_3: "second", My_idea_2: "third" });
  const byId = Object.fromEntries(out.nodes.map((n) => [n.id, n.fields.prompt]));
  assert.deepEqual(byId, { a: "first", b: "second", c: "third" });
});
