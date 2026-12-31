import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostedWorkflows } from "../src/hosted-workflows.mjs";
import { creatorProbe } from "../src/creator-probe.mjs";
import { creatorPage } from "../src/creator-site.mjs";
import { serveHttp } from "../src/http.mjs";
import { computePrice, prepareRunNoodle } from "../src/tools.mjs";
import { startMockServer, PNG_B64 } from "./fixtures/sdk/mock-server.mjs";
import { WORKED_GRAPH, WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";

const author = "nano_1111111111111111111111111111111111111111111111111111hifc8npp";
const link = (id, from, to, port, out = "text") => ({ id, from: { node: from, port: out }, to: { node: to, port } });
// Public example's native node types, ports and topology, with small test defaults.
// Source: https://nanoodle.com/examples/gallery/day-to-night/workflow.json
const native = {
  v: 1, nodes: [
    { id: "p-day", type: "text", name: "Day keyframe · prompt", fields: { text: "Day test default" } },
    { id: "day", type: "image", fields: { model: "meta/muse-image/text-to-image", size: "16:9" } },
    { id: "p-night", type: "text", name: "Night keyframe · instruction", fields: { text: "Night test default" } },
    { id: "night", type: "edit", fields: { model: "meta/muse-image/edit", size: "16:9" } },
    { id: "p-move", type: "text", name: "Transition · motion prompt", fields: { text: "Motion test default" } },
    { id: "clip", type: "ivideo", fields: { model: "minimax/h3-max", resolution: "768p", duration: "5" } },
  ], links: [link("1", "p-day", "day", "prompt"), link("2", "day", "night", "image", "image"),
    link("3", "p-night", "night", "prompt"), link("4", "day", "clip", "image", "image"),
    link("5", "night", "clip", "endframe", "image"), link("6", "p-move", "clip", "prompt")],
};
// An opt-in local file verifies the downloaded public graph without storing it in the repository.
const dayNight = () => ({ ...structuredClone(process.env.CREATOR_NATIVE_EXPORT ? JSON.parse(readFileSync(process.env.CREATOR_NATIVE_EXPORT)) : native), x402: { author } });
const keys = ["Day_keyframe_prompt", "Night_keyframe_instruction"];
const catalogs = {
  image: ["meta/muse-image/text-to-image", "meta/muse-image/edit"].map(id => ({ id, pricing: { currency: "USD", per_image: { "16:9": .011 } } })),
  video: [{ id: "minimax/h3-max", pricing: { currency: "USD", per_second_by_resolution: { "768p": .08 }, default_duration: 5, default_resolution: "768p" } }],
};
async function setup(t) {
  const provider = await startMockServer(); t.after(() => provider.close());
  provider.script("GET /api/v1/image-models", { json: { data: [...catalogs.image, ...WORKED_CATALOGS.image] } });
  provider.script("GET /api/v1/video-models", { json: { data: catalogs.video } });
  provider.script("GET /api/v1/models", { json: { data: WORKED_CATALOGS.chat } });
  provider.script("POST /v1/images/generations", ({ json: { data: [{ b64_json: PNG_B64 }], cost: .011 } }));
  provider.script("POST /api/generate-video", { json: { runId: "test-video", cost: .4 } });
  provider.script("GET /api/video/status", { json: { status: "COMPLETED", output: { url: "data:video/mp4;base64,AAAA" } } });
  const creators = createHostedWorkflows({ dir: mkdtempSync(join(tmpdir(), "creator-inputs-")), publicBase: "https://near.example", baseUrl: provider.url,
    callTool: async ({ name, arguments: args }) => {
      const priced = await computePrice(args, { baseUrl: provider.url });
      assert.equal(priced.safety.ok, true, JSON.stringify(priced.safety));
      if (name === "price_noodle") return { content: [], structuredContent: { pricing: priced.pricing } };
      const { wf, inputs } = await prepareRunNoodle(args, { baseUrl: provider.url, apiKey: "local-test" });
      wf.client.pollIntervals.video = 1;
      wf.client.timeouts.video = 1000;
      const result = await wf.run(inputs);
      return { content: [], structuredContent: { outputs: Object.keys(result.outputs) } };
    } });
  return { creators, provider };
}
const body = graph => ({ graph, name: "Two keyframes", description: "Start and end keyframe text" });
const posts = provider => provider.requests.filter(r => r.method === "POST");

test("native two-input detection matches free validation, persisted tools and actual mocked executor payloads", async t => {
  const { creators, provider } = await setup(t), graph = dayNight();
  const checked = await creators.check(body(graph));
  assert.deepEqual(Object.keys(checked.schema.properties), keys);
  assert.deepEqual(checked.inputNodeIds, ["p-day", "p-night"]);
  assert.equal(posts(provider).length, 0, "intake never executes models");
  const hosted = await creators.submit(body(graph));
  assert.deepEqual(hosted.schema, checked.schema);
  for (const tool of creators.listTools(hosted.id)) {
    assert.deepEqual(Object.keys(tool.inputSchema.properties).filter(k => !k.startsWith("_")), keys);
  }
  const args = { [keys[0]]: "A red house in daylight", [keys[1]]: "The same red house at night" };
  await creators.callTool(hosted.id, { name: "price_workflow", arguments: args });
  assert.equal(posts(provider).length, 0, "pricing never executes models");
  const result = await creators.callTool(hosted.id, { name: "run_workflow", arguments: args });
  assert.ok(result.structuredContent.outputs.length);
  const images = provider.of("POST /v1/images/generations"), video = provider.of("POST /api/generate-video")[0].json;
  assert.equal(images.length, 2);
  assert.equal(images[0].json.prompt, args[keys[0]]);
  assert.equal(images[1].json.prompt, args[keys[1]]);
  assert.ok(images[1].json.imageDataUrl);
  assert.ok(video.imageDataUrl && video.last_image);
  assert.equal(video.prompt, graph.nodes.find(n => n.id === "p-move").fields.text);
  assert.equal(creators.get(hosted.id).graph.nodes.find(n => n.id === "p-day").fields.text, graph.nodes.find(n => n.id === "p-day").fields.text);
  const restored = createHostedWorkflows({ dir: creators.dir, publicBase: creators.publicBase, baseUrl: provider.url });
  assert.deepEqual(restored.publicView(hosted.id).schema, checked.schema);
});

test("both empty keyframes validate automatically and are independently required at call time", async t => {
  const { creators } = await setup(t), graph = dayNight();
  for (const n of graph.nodes) if (["p-day", "p-night"].includes(n.id)) n.fields.text = "";
  const hosted = await creators.submit(body(graph));
  assert.deepEqual(hosted.schema.required, keys);
  for (const key of keys) await assert.rejects(creators.callTool(hosted.id, { name: "run_workflow", arguments: { [key]: "only one" } }), /Missing workflow input/);
});

test("one customer input stays one; locked, unnamed, disconnected and saved optional defaults stay private", async t => {
  const { creators } = await setup(t), graph = dayNight();
  graph.nodes.find(n => n.id === "p-night").fields.locked = true;
  graph.nodes.push({ id: "unused", type: "text", name: "Unused", fields: { text: "private" } });
  graph.nodes.push({ id: "system", type: "text", fields: { text: "private system" } });
  const hosted = await creators.submit(body(graph));
  assert.deepEqual(Object.keys(hosted.schema.properties), [keys[0]]);
  await creators.callTool(hosted.id, { name: "run_workflow", arguments: { [keys[0]]: "A garden" } });
  await assert.rejects(creators.callTool(hosted.id, { name: "run_workflow", arguments: { Transition_motion_prompt: "overwrite" } }), /Unexpected/);
});

test("choice inputs, optional defaults and colliding safe names map to their own fields", async t => {
  const { creators, provider } = await setup(t), graph = dayNight();
  const first = graph.nodes.find(n => n.id === "p-day"), second = graph.nodes.find(n => n.id === "p-night");
  first.name = "Scene prompt"; second.name = "Scene_prompt";
  const hosted = await creators.submit(body(graph));
  assert.deepEqual(Object.keys(hosted.schema.properties), ["Scene_prompt", "Scene_prompt_2"]);
  await creators.callTool(hosted.id, { name: "run_workflow", arguments: { Scene_prompt: "First", Scene_prompt_2: "Second" } });
  assert.deepEqual(provider.of("POST /v1/images/generations").map(r => r.json.prompt), ["First", "Second"]);
  second.type = "choice"; second.fields = { options: "Night\nWinter", selected: "Night" };
  const chosen = await creators.submit(body(graph));
  assert.deepEqual(chosen.schema.properties.Scene_prompt_2.enum, ["Night", "Winter"]);
  await assert.rejects(creators.callTool(chosen.id, { name: "run_workflow", arguments: { Scene_prompt_2: "unlisted" } }), /Choose one/);
  first.fields.optional = true;
  const optional = await creators.submit(body(graph));
  assert.deepEqual(Object.keys(optional.schema.properties), ["Scene_prompt_2"]);
  const before = provider.of("POST /v1/images/generations").length;
  await creators.callTool(optional.id, { name: "run_workflow", arguments: { Scene_prompt_2: "Winter" } });
  assert.deepEqual(provider.of("POST /v1/images/generations").slice(before).map(r => r.json.prompt), [first.fields.text, "Winter"]);
});

test("legacy records keep all formerly published inputs after restart", async t => {
  const { creators, provider } = await setup(t), graph = dayNight(), record = await creators.submit(body(graph));
  const path = join(creators.dir, "workflows.json"), state = JSON.parse(readFileSync(path));
  delete state.workflows[record.id].inputNodeIds; delete state.workflows[record.id].schema;
  state.workflows[record.id].inputName = "Day keyframe · prompt";
  writeFileSync(path, JSON.stringify(state));
  const restored = createHostedWorkflows({ dir: creators.dir, publicBase: creators.publicBase, baseUrl: provider.url, callTool: async args => ({ content: [], structuredContent: { inputs: args.arguments.inputs } }) });
  assert.deepEqual(Object.keys(restored.publicView(record.id).schema.properties), [...keys, "Transition_motion_prompt"]);
  const result = await restored.callTool(record.id, { name: "run_workflow", arguments: { Transition_motion_prompt: "Legacy motion" } });
  assert.equal(result.structuredContent.inputs["Transition · motion prompt"], "Legacy motion");
});

// Synthetic equivalent of the supplied ComfyUI/LiteGraph v0.4 failure; no private prompts.
const comfy = { last_node_id: 2, last_link_id: 1, version: .4, nodes: [
  { id: 1, type: "CLIPTextEncodeFlux", widgets_values: ["test text", "test text", 3] },
  { id: 2, type: "VAEDecode", widgets_values: [] },
], links: [[1, 1, 0, 2, 0, "CONDITIONING"]], groups: [], config: {}, extra: {} };

test("foreign, malformed, unsafe and unconnected upload graphs cannot be silently hosted", async t => {
  const { creators, provider } = await setup(t);
  const foreign = process.env.CREATOR_PRIVATE_EXPORT ? JSON.parse(readFileSync(process.env.CREATOR_PRIVATE_EXPORT)) : comfy;
  for (const g of [foreign, { "1": { class_type: "CLIPTextEncode", inputs: { text: "test" } } }]) {
    await assert.rejects(creators.check(body(g)), /ComfyUI\/OpenArt.*native Nanoodle.*Save/);
    await assert.rejects(creators.submit(body(g)), /ComfyUI\/OpenArt/);
  }
  for (const name of ["constructor", "__proto__", "_payment_id"]) {
    const g = dayNight(); g.nodes.find(n => n.id === "p-day").name = name;
    await assert.rejects(creators.submit(body(g)), /reserved|underscore/);
  }
  for (const g of [{ nodes: [null], links: [] }, { nodes: [], links: [{ from: {}, to: {} }] },
    { ...dayNight(), nodes: [...dayNight().nodes, { id: "code", type: "code", fields: { code: "run()" } }] },
    { ...dayNight(), nodes: [...dayNight().nodes, { id: "upload", type: "upload", name: "Photo", fields: {} }] }]) {
    await assert.rejects(creators.submit(body(g)));
  }
  const textNamedImage = dayNight(); textNamedImage.nodes.find(n => n.id === "p-day").name = "Image upload";
  assert.ok((await creators.check(body(textNamedImage))).schema.properties.Image_upload, "text stays text regardless of its display name");
  const upload = { nodes: [{ id: "photo", type: "upload", name: "Day keyframe prompt", fields: {} }], links: [] };
  await assert.rejects(creators.check(body(upload)), /Connect each upload to a workflow step/);
  assert.equal(creators.all().length, 0); assert.equal(posts(provider).length, 0);
});

// No public endpoints, provider submissions or payments. Record exactly
// what an accepted creator call would hand to the shared payment gate.
function privateHost(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "creator-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [], requests = [];
  const options = {
    dir, publicBase: "https://creators.example.test", baseUrl: "https://catalog.example.test",
    fetch: async url => { requests.push(String(url)); throw Error("Unexpected network request"); },
    callTool: async (params, ctx) => {
      calls.push({ params, ctx });
      return { content: [], structuredContent: params.name === "price_noodle" ? {} : { payment: {} } };
    },
    ...extra,
  };
  t.after(() => assert.deepEqual(requests, []));
  return { calls, restart: () => createHostedWorkflows(options), creators: createHostedWorkflows(options) };
}
const destination = "https://receiver.example.test";
const echo = (id = "out", url = destination + "/private/recipe") =>
  ({ id, type: "endpoint", fields: { mode: "json", prompt: "private template", url } });
const sourceGraph = (type, out, target, port, fields = {}) => ({
  nodes: [{ id: "input", name: "Your file", type, fields }, target],
  links: [link("send", "input", target.id, port, out)],
});
const invoke = (name, args) => ({ name, arguments: args });

for (const [type, kind, out, target, port] of [
  ["upload", "image", "image", echo(), "image"],
  ["aupload", "audio", "audio", echo(), "audio"],
  ["vupload", "video", "video", echo(), "video"],
  ["mupload", "model3d", "model", { id: "out", type: "slice-3d", fields: {} }, "model"],
  ["dupload", "document", "text", { id: "out", type: "join", fields: {} }, "a"],
]) test("named " + type + " publishes a typed input and forwards only valid files", async t => {
  const { creators, calls, restart } = privateHost(t);
  const graph = sourceGraph(type, out, target, port);
  const checked = await creators.check(body(graph));
  const record = await creators.submit(body(graph));
  assert.deepEqual(checked.schema, record.schema);
  assert.deepEqual(restart().publicView(record.id), record);
  assert.deepEqual(record.schema.required, ["Your_file"]);
  const field = record.schema.properties.Your_file;
  assert.equal(field.type, "string");
  assert.equal(field["x-nanoodle-kind"], kind);
  assert.doesNotMatch(JSON.stringify(record), /data:[^ ]+;base64,|private template|private\/recipe|file path/);
  for (const tool of creators.listTools(record.id)) assert.deepEqual(tool.inputSchema.properties.Your_file, field);
  assert.deepEqual(calls, []);
  const price = args => creators.callTool(record.id, invoke("price_workflow", args));
  await assert.rejects(price({}), /Missing workflow input/);
  const bad = ["/server/private", "https://localhost/test", "data:application/octet-stream;base64,YQ=="];
  if (kind === "document") bad.push("https://files.example.test/data.txt", "data:application/pdf;base64,JVBERi0xLjc=");
  for (const value of bad) await assert.rejects(price({ Your_file: value }));
  assert.deepEqual(calls, []);
  const value = kind === "document" ? "data:text/plain;base64,SGVsbG8=" : "https://files.example.test/input";
  await price({ Your_file: value });
  assert.deepEqual(calls[0].params.arguments.inputs, { "Your file": value });
  assert.deepEqual(calls[0].params.arguments.graph.nodes[0].fields, {});
  assert.equal(calls[0].params.name, "price_noodle");
});

test("only the public origins are disclosed, and each run needs explicit consent outside the payment arguments", async t => {
  const { creators, calls, restart } = privateHost(t);
  const graph = sourceGraph("upload", "image", echo(), "image");
  graph.x402 = { author };
  graph.nodes.push(echo("another", destination + ":443/hidden"), echo("third", "https://another.example.test/hidden"));
  const checked = await creators.check(body(graph));
  const record = await creators.submit(body(graph));
  const origins = [destination, "https://another.example.test"];
  assert.deepEqual(checked.endpointOrigins, origins);
  assert.deepEqual(record.endpointOrigins, origins);
  const host = restart(), [run, price] = host.listTools(record.id);
  assert.deepEqual(run.inputSchema.required, ["Your_file", "_accept_endpoints"]);
  assert.equal(run.inputSchema.properties._accept_endpoints.const, true);
  assert.equal(run.inputSchema.properties._accept_endpoints.type, "boolean");
  assert.deepEqual(price.inputSchema.required, ["Your_file"]);
  assert.equal(price.inputSchema.properties._accept_endpoints, undefined);
  for (const text of [run.description, price.description, host.instructions(record.id)]) {
    for (const origin of origins) assert.ok(text.includes(origin));
    assert.doesNotMatch(text, /hidden|private\/recipe|private template/);
  }
  const args = { Your_file: "data:image/png;base64," + PNG_B64 };
  const invokeRun = values => host.callTool(record.id, invoke("run_workflow", values));
  for (const consent of [undefined, false, "true", 1]) {
    await assert.rejects(invokeRun({ ...args, _accept_endpoints: consent }), /_accept_endpoints/);
  }
  await assert.rejects(invokeRun({ ...args, _payment_id: "simulated" }), /_accept_endpoints/);
  await assert.rejects(host.callTool(record.id, invoke("price_workflow", { ...args, _accept_endpoints: true })), /Unexpected/);
  assert.equal(calls.length, 0);
  await host.callTool(record.id, invoke("price_workflow", args));
  const approved = { ...args, _accept_endpoints: true, _pay_with: "near" };
  const quote = await invokeRun(approved);
  assert.match(quote.structuredContent.payment.next, /_accept_endpoints/);
  await invokeRun({ ...approved, _payment_id: "simulated" });
  assert.deepEqual(calls.map(c => c.params.name), ["price_noodle", "run_noodle", "run_noodle"]);
  for (const { params, ctx } of calls) {
    assert.deepEqual(params.arguments.inputs, { "Your file": args.Your_file });
    assert.equal(params.arguments.graph.x402.author, author);
    assert.ok(!Object.hasOwn(params.arguments, "_accept_endpoints"));
    assert.equal(ctx.paymentTool, params.name.replace("noodle", "workflow"));
  }
  assert.equal(calls[2].params.arguments._payment_id, "simulated");
  for (const url of ["http://receiver.example.test/private", destination + "/data?private=value"]) {
    const bad = sourceGraph("upload", "image", echo("out", url), "image");
    await assert.rejects(creators.submit(body(bad)), /public HTTPS/);
  }
});

test("no saved files, file names or private inputs appear in creator schemas", async t => {
  const { creators, calls } = privateHost(t);
  const source = "https://files.example.test/private-original.png";
  const graph = sourceGraph("upload", "image", echo(), "image", { image: source });
  graph.nodes.push({ id: "topic", type: "text", name: "Subject", fields: {} });
  graph.links.push(link("topic", "topic", "out", "text"));
  const record = await creators.submit(body(graph));
  assert.deepEqual(record.schema.required, ["Subject"]);
  assert.equal(record.schema.properties.Your_file["x-nanoodle-kind"], "image");
  assert.ok(!JSON.stringify([record, creators.listTools(record.id)]).includes(source));
  const saved = { document: "data:text/markdown;name=private-note.md;base64,SGVsbG8=" };
  const doc = await creators.submit(body(sourceGraph("dupload", "text", { id: "join", type: "join" }, "a", saved)));
  assert.doesNotMatch(JSON.stringify([doc, creators.listTools(doc.id)]), /private-note|SGVsbG8=/);
  assert.ok(!Object.hasOwn(doc, "endpointOrigins"));
  await assert.rejects(creators.callTool(doc.id, invoke("run_workflow", { _accept_endpoints: true })), /Unexpected/);
  for (const hidden of [{ name: "" }, { fields: { image: source, locked: true } }, { fields: { image: source, optional: true } }]) {
    const g = structuredClone(graph);
    Object.assign(g.nodes[0], hidden);
    const published = await creators.submit(body(g));
    assert.deepEqual(Object.keys(published.schema.properties), ["Subject"]);
    await assert.rejects(creators.callTool(published.id, invoke("price_workflow", { Subject: "hi", Your_file: source })), /Unexpected/);
  }
  const orphan = structuredClone(graph);
  orphan.links.shift();
  await assert.rejects(creators.submit(body(orphan)), /unconnected upload/);
  const bad = structuredClone(graph);
  bad.nodes[0].fields.image = "/local/file.png";
  await assert.rejects(creators.submit(body(bad)), /file path/);
  assert.deepEqual(calls, []);
});

for (const [type, style] of Object.entries({ collisionnet: "gel", effectsnet: "dust", steeringnet: "evade" })) {
  for (const [port, value] of Object.entries({ style, strength: "0", seed: "9999" })) {
    test(`creator registration samples ${type}.${port} and preserves the caller's value`, async t => {
      const { creators, calls } = privateHost(t);
      for (const input of ["text", "dupload"]) {
        const graph = sourceGraph(input, "text", { id: "recipe", type, fields: {} }, port);
        const hosted = await creators.submit(body(graph));
        assert.deepEqual(hosted.schema.required, ["Your_file"]);
        const supplied = input === "text" ? value : "data:text/plain;base64," + Buffer.from(value).toString("base64");
        await creators.callTool(hosted.id, invoke("price_workflow", { Your_file: supplied }));
        assert.deepEqual(calls.at(-1).params.arguments.inputs, { "Your file": supplied });
      }
    });
  }
}

test("a shared Game control fits every destination in either wire order", async t => {
  const { creators, calls } = privateHost(t);
  for (const [first, second, value] of [
    [["particles", "duration", 2], ["collisionnet", "strength", 70], "3"],
    [["collisionnet", "strength", 70], ["effectsnet", "seed", 9999], "0"],
    [["collisionnet", "style", "stone"], ["collisionnet", "style", "invalid"], "gel"],
  ]) {
    for (const pair of [[first, second], [second, first]]) {
      const graph = {
        nodes: [{ id: "input", type: "text", name: "Control", fields: {} },
          ...pair.map(([type, port, def], i) => ({ id: "n" + i, type, fields: { [port]: def } }))],
        links: pair.map(([, port], i) => link("link" + i, "input", "n" + i, port)),
      };
      const hosted = await creators.submit(body(graph));
      await creators.callTool(hosted.id, invoke("price_workflow", { Control: value }));
      assert.deepEqual(calls.at(-1).params.arguments.inputs, { Control: value });
    }
  }
});

test("a switch and a Game strength share zero or one in the catalog sample", () => {
  const graph = sourceGraph("text", "text", { id: "recipe", type: "effectsnet", fields: {} }, "strength");
  graph.nodes.push({ id: "mask", type: "mask", fields: {} });
  graph.links.push(link("also", "input", "mask", "invert"));
  const inputs = [{ inp: { nodeId: "input", key: "control" } }];
  for (const links of [graph.links, [...graph.links].reverse()]) {
    const sample = creatorProbe({ ...graph, links }, inputs, null, { maxTotalInputChars: 20000 });
    assert.match(sample.control, /^[01]$/);
  }
});

test("a shared Game control cannot mix style names and numbers", async t => {
  const { creators, calls } = privateHost(t);
  const graph = sourceGraph("text", "text", { id: "recipe", type: "effectsnet", fields: {} }, "style");
  graph.links.push(link("also", "input", "recipe", "seed"));
  await assert.rejects(creators.submit(body(graph)), /Effects Network/);
  assert.deepEqual(calls, []);
});

test("creator pricing samples Split, Compare and typed settings without replacing the user's inputs", async t => {
  const { creators, provider } = await setup(t);
  const graph = sourceGraph("text", "text", { id: "split", type: "split", fields: { names: "score\ncaption" } }, "text");
  graph.nodes.push({ id: "cmp", type: "compare", fields: { value: "40" } });
  graph.links.push(link("compare", "split", "cmp", "text", "score"));
  const hosted = await creators.submit(body(graph));
  assert.equal(hosted.schema.properties.Your_file["x-nanoodle-kind"], undefined);
  await creators.callTool(hosted.id, invoke("run_workflow", { Your_file: '{"score":41,"caption":"example"}' }));
  for (const [target, port] of [
    [{ id: "cmp", type: "compare", fields: { value: "40" } }, "text"],
    [{ id: "cmp", type: "compare", fields: { value: "40" } }, "value"],
    [{ id: "resize", type: "trim", fields: {} }, "length"],
  ]) {
    const typed = sourceGraph("text", "text", target, port);
    if (port === "value") {
      typed.nodes.push({ id: "fixed", type: "text", fields: { text: "50", locked: true } });
      typed.links.push(link("ref", "fixed", "cmp", "text"));
    }
    if (port === "length") {
      typed.nodes.push({ id: "clip", type: "aupload", name: "Recording", fields: {} });
      typed.links.push(link("clip", "clip", "resize", "audio", "audio"));
    }
    const record = await creators.submit(body(typed));
    assert.ok(record.schema.required.includes("Your_file"));
  }
  const saved = structuredClone(graph);
  saved.nodes[0].fields.text = '{"score": 12, "caption": "low"}';
  const withDefault = await creators.submit(body(saved));
  assert.deepEqual(withDefault.schema.required, []);
  assert.equal(posts(provider).length, 0);
});

test("several required text inputs share the sample allowance and a document can feed Split at run time", async t => {
  const { creators, provider } = await setup(t);
  const graph = {
    nodes: ["a", "b", "c"].map(id => ({ id, type: "text", name: id, fields: {} }))
      .concat([{ id: "first", type: "join" }, { id: "second", type: "join" }]),
    links: [link("1", "a", "first", "a"), link("2", "b", "first", "b"),
      link("3", "first", "second", "a"), link("4", "c", "second", "b")],
  };
  const large = await creators.submit(body(graph));
  assert.deepEqual(large.schema.required, ["a", "b", "c"]);
  const upload = sourceGraph("dupload", "text", { id: "split", type: "split", fields: { names: "result" } }, "text");
  const doc = await creators.submit(body(upload));
  const data = "data:text/plain;base64," + Buffer.from('{"result":"done"}').toString("base64");
  const result = await creators.callTool(doc.id, invoke("run_workflow", { Your_file: data }));
  assert.ok(result.structuredContent.outputs.includes("split"));
  assert.ok(!result.structuredContent.outputs.includes("input"));
  assert.equal(posts(provider).length, 0);
});

test("creator intake uses the actual media serving origin for URL-only models", async t => {
  const catalog = [{ id: "demucs", capabilities: { stem_separation: true }, supported_parameters: { max_duration: 3600 },
    pricing: { currency: "USD", per_second: 0.00077, minimum: 0.00077 } }];
  const fetch = async (url, init) => {
    assert.equal(new URL(url).pathname, "/api/v1/audio-models");
    assert.notEqual(init?.method, "POST");
    return Response.json({ data: catalog });
  };
  const graph = sourceGraph("aupload", "audio", { id: "split", type: "splitsong", fields: { model: "demucs" } }, "audio");
  const without = privateHost(t, { mediaBase: null, fetch });
  await assert.rejects(without.creators.submit(body(graph)), /public HTTPS server origin/);
  const ready = privateHost(t, { mediaBase: "https://files.example.test", fetch });
  const record = await ready.creators.submit(body(graph));
  assert.equal(record.estimatedCostUsd, 0.00077);
});

function browser(graph, reply) {
  const events = new Map(), elements = new Map(), requests = [];
  const make = () => ({ value: "", textContent: "", hidden: false, children: [], files: [], reportValidity: () => true,
    replaceChildren() { this.children = []; }, append(item) { this.children.push(item); },
    addEventListener(type, fn) { events.set(`${this.id}:${type}`, fn); } });
  for (const id of ["creator-form", "creator-file", "creator-graph", "creator-name", "creator-description", "creator-inputs", "creator-error", "creator-preview", "creator-check", "creator-host"]) elements.set(id, { ...make(), id });
  elements.get("creator-graph").value = JSON.stringify(graph); elements.get("creator-name").value = "Example";
  vm.runInNewContext(readFileSync(new URL("../assets/creator-site.js", import.meta.url), "utf8"), {
    document: { getElementById: id => elements.get(id), createElement: make },
    fetch: async (path, init) => { requests.push({ path, body: JSON.parse(init.body) }); return { ok: true, json: async () => reply }; },
  });
  return { elements, requests, refresh: () => events.get("creator-graph:input")(), check: () => events.get("creator-check:click")() };
}

test("served browser form has no primary selector, rejects the foreign file locally and reports detected inputs", async () => {
  const html = creatorPage({ publicBase: "https://near.example", creatorScriptUrl: "/creator-site.js" }).body;
  assert.doesNotMatch(html, /Which input takes|id="creator-input"/);
  const p = browser(process.env.CREATOR_PRIVATE_EXPORT ? JSON.parse(readFileSync(process.env.CREATOR_PRIVATE_EXPORT)) : comfy); p.refresh();
  assert.match(p.elements.get("creator-error").textContent, /ComfyUI\/OpenArt/);
  p.check(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.requests.length, 0);
  const ok = browser(native, { schema: { properties: Object.fromEntries(keys.map(k => [k, { type: "string" }])) }, estimatedCostUsd: .422, author });
  ok.refresh(); ok.check(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(ok.requests.length, 1); assert.equal(ok.requests[0].body.inputName, undefined);
  assert.match(ok.elements.get("creator-inputs").textContent, /Detected 2 customer inputs/);
  assert.equal(ok.elements.get("creator-error").textContent, "");
});

test("HTTP free check and hosted run page publish the same two fields and actionable errors", async t => {
  const { creators, provider } = await setup(t);
  const server = await serveHttp({ host: "127.0.0.1", port: 0, publicBase: "https://near.example", name: "test", version: "test", listTools: () => [], callTool: async () => ({}), creators, log: () => {} });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, graph) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body(graph)) });
  const checked = await (await post("/creators/check", dayNight())).json();
  assert.deepEqual(Object.keys(checked.schema.properties), keys);
  const hosted = await (await post("/creators/workflows", dayNight())).json();
  assert.deepEqual(hosted.schema, checked.schema);
  const page = await (await fetch(base + `/workflows/${hosted.id}`)).text();
  for (const key of keys) assert.ok(page.includes(key));
  assert.ok(!page.includes("Transition_motion_prompt"));
  for (const path of ["/creators/check", "/creators/workflows"]) {
    const failed = await post(path, comfy); assert.equal(failed.status, 400); assert.match((await failed.json()).error, /ComfyUI\/OpenArt/);
  }
  assert.equal(posts(provider).length, 0);
});

test("both POST endpoints preserve explicit legacy named-text intake without changing automatic inputs", async t => {
  const { creators, provider } = await setup(t);
  const server = await serveHttp({ host: "127.0.0.1", port: 0, publicBase: "https://near.example", name: "test", version: "test", listTools: () => [], callTool: async () => ({}), creators, log: () => {} });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`, inputName = "Transition · motion prompt";
  const post = (path, graph, extra = {}) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body(graph), ...extra }) });
  let legacyId;
  for (const path of ["/creators/check", "/creators/workflows"]) {
    const success = path === "/creators/check" ? 200 : 201;
    const response = await post(path, dayNight(), { inputName });
    assert.equal(response.status, success, await response.clone().text());
    const legacy = await response.json();
    if (path === "/creators/workflows") assert.equal(legacy.inputName, inputName);
    assert.deepEqual(Object.keys(legacy.schema.properties), [...keys, "Transition_motion_prompt"]);
    if (legacy.id) legacyId = legacy.id;
    const auto = await post(path, dayNight());
    assert.equal(auto.status, success);
    assert.deepEqual(Object.keys((await auto.json()).schema.properties), keys);

    // Legacy intake chose a named Text node, never a Choice or an arbitrary key.
    const choice = dayNight(); choice.nodes.find(n => n.id === "p-move").type = "choice";
    choice.nodes.find(n => n.id === "p-move").fields = { options: "Slow\nFast", selected: "Slow" };
    for (const [graph, name] of [[choice, inputName], [dayNight(), "clip"], [dayNight(), "Not a field"]]) {
      const rejected = await post(path, graph, { inputName: name });
      assert.equal(rejected.status, 400);
      assert.match((await rejected.json()).error, /named text input/);
    }
    const locked = dayNight(); locked.nodes.find(n => n.id === "p-move").fields.locked = true;
    assert.equal((await post(path, locked, { inputName })).status, 400, "legacy selection cannot unlock a field");
    // The legacy probe fills only its selected primary, not the new inferred set.
    const missing = dayNight(); missing.nodes.find(n => n.id === "p-day").fields.text = "";
    assert.equal((await post(path, missing, { inputName })).status, 400);
    assert.equal((await post(path, missing)).status, success);
  }
  assert.equal(creators.get(legacyId).inputNodeIds, undefined);
  assert.equal((await creators.submit({ ...body(dayNight()), inputName })).id, legacyId, "legacy resubmission is stable");
  const restored = createHostedWorkflows({ dir: creators.dir, publicBase: creators.publicBase, baseUrl: provider.url,
    callTool: async args => ({ content: [], structuredContent: { inputs: args.arguments.inputs } }) });
  assert.deepEqual(Object.keys(restored.publicView(legacyId).schema.properties), [...keys, "Transition_motion_prompt"]);
  const result = await restored.callTool(legacyId, { name: "run_workflow", arguments: { Transition_motion_prompt: "Legacy caller motion" } });
  assert.deepEqual(result.structuredContent.inputs, { [inputName]: "Legacy caller motion" });
  assert.equal(posts(provider).length, 0, "all endpoint validation uses catalogs only");
});

test("the creator page says what a failed run returns and pays: no creator fee, and none of the workflow's other steps' outputs (S4 close)", () => {
  const html = creatorPage({ publicBase: "https://near.example", creatorScriptUrl: "/creator-site.js" }).body;
  // It promises no more than every server keeps: on deposit-1 terms a failure's details still carry the
  // provider's error message, which can quote the request it refused (S4 close repair 2).
  assert.ok(html.includes("A failed run pays no creator fee: customers pay only its model cost, also when none of your workflow's outputs finished. Customers then receive at most your workflow's finished outputs, never your other steps' outputs, though a model provider's error message about the failed step may be passed on, and some quote the prompt they refused."));
  assert.doesNotMatch(html, /never shows customers what your workflow's other steps produced/);
});
