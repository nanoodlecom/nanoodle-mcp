// Real stdio, free and paid HTTP tools, with a loopback model and an in-memory
// NEAR chain. Only the chat replies are scripted. Chromium plays the game,
// renders the drawings and models, and checks the patched versions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { freePort, mcpClient, stopServerChild } from "../scripts/near-simulate.mjs";
import { parseNearToYocto } from "../src/near/amount.mjs";
import { createFakeChain, throwawayNearKey, nanoGptMock } from "./fixtures/near-fake-chain.mjs";
import { BUILDER, REPAIR, animatedMesh, animatedUpload, animationEdits, chat, diff, game as originalGame,
  graph as fixtureGraph, replies as fixtureReplies } from "./fixtures/patchling.mjs";

// The same inline picture exercises an initial build, its repair and hunk
// helper, and reopening the finished HTML as a saved tool input.
const icon = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const game = originalGame.replace("<script>", '<script>\nconst icon = "' + icon + '";')
  .replace('scene = "play";', '{ scene = "play"; if (window.art?.audio) new Audio(window.art.audio).play().catch(()=>{}); }');
const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
const pulse = emptyWav(8000, 1, 16000);
for (let i = 1600; i < 4800; i++) pulse.samples[i] = Math.round(15500 * Math.sin(i * .14));
const sound = "data:audio/wav;base64," + Buffer.from(pulse.bytes).toString("base64");
const replies = {
  ...fixtureReplies,
  game: [fixtureReplies.game[0].replace(originalGame, game), ...fixtureReplies.game.slice(1)],
  animated: [
    fixtureReplies.build3d[0],
    '--- a/motion.json\n+++ b/motion.json\n@@ -1,3 +1,3 @@\n {\n-  "move": {}\n+  "move": {"whole":{"turn":[[0,[0,0,0]],[1,[28,0,0]]]}}\n }',
  ],
};
function graph(type, fields) {
  if (type !== "animated") return fixtureGraph(type, fields);
  const base = fixtureGraph("build3d", { rounds: 0 }).nodes[0];
  const result = fixtureGraph(type, { prompt: "Tip forward", rounds: 0, clip: "Tip", loop: false, ...fields }).nodes[0];
  return { v: 1, nodes: [{ ...base, id: "tower", name: "Tower" }, result],
    links: [{ id: "model", from: { node: "tower", port: "model" }, to: { node: "result", port: "mesh" } }] };
}

const { findChromium } = await import(new URL("./chromium.mjs", import.meta.resolve("nanoodle")));
const chrome = await findChromium();
const browserTest = { skip: !chrome && "set NANOODLE_CHROME to a sandboxed Chrome or Chromium" };
const merchant = "merchant.testnet", payer = "payer.testnet";
const text = result => result.content?.map(part => part.text || "").join("\n") || JSON.stringify(result.rpcError || {});
const block = (result, key) => {
  const value = result.content.find(p => p.text?.startsWith(key + ": "))?.text;
  assert.ok(value, `missing ${key} in ${text(result).slice(0, 600)}`);
  return value.slice(key.length + 2);
};

async function provider(t) {
  const fixture = nanoGptMock({ catalogs: { chat, image: [] } });
  const state = { answers: [], sent: [] };
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.method === "POST" && req.url === "/api/v1/chat/completions" && !req.headers["x-x402"]) {
      state.sent.push(JSON.parse(body));
      const answer = state.answers.shift();
      res.writeHead(answer ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify(answer ? { choices: [{ message: { content: answer } }], cost: 0.0001 }
        : { error: "unexpected chat request" }));
      return;
    }
    const r = await fixture.fetch(req.url, { method: req.method, headers: req.headers, body });
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(await r.text());
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => { api.closeAllConnections(); api.close(); });
  return { state, url: `http://127.0.0.1:${api.address().port}` };
}

function stdio(child) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return async (name, args) => {
    const msg = { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } };
    child.stdin.write(JSON.stringify(msg) + "\n");
    for (;;) {
      const { value, done } = await lines.next();
      assert.ok(!done, "server closed stdout without answering");
      const reply = JSON.parse(value);
      if (reply.id === id) return reply.error ? { rpcError: reply.error } : reply.result;
    }
  };
}

async function start(t, mode) {
  const home = await mkdtemp(join(tmpdir(), "patchling-mcp-"));
  const graphs = join(home, "graphs"), out = join(home, "out");
  let child, log = "", chain, base;
  t.after(async () => {
    if (child) await stopServerChild(child);
    await chain?.close();
    await rm(home, { recursive: true, force: true });
    assert.doesNotMatch(log, /EGRESS_BLOCKED/);
  });
  await mkdir(graphs);
  await writeFile(join(graphs, "saved-game.json"), JSON.stringify(graph("game")));
  const { state, url } = await provider(t);
  const args = ["--import", join(import.meta.dirname, "fixtures/loopback-only.mjs"),
    join(import.meta.dirname, "../bin/nanoodle-mcp.mjs"), "--graphs", graphs, "--out", out];
  const env = { PATH: process.env.PATH, HOME: home, NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: url,
    NANOODLE_WRITER_LOCK_DIR: join(home, "locks"), ...(chrome && { NANOODLE_CHROME: chrome }) };
  if (mode !== "stdio") {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    args.push("--serve", `127.0.0.1:${port}`, "--public-url", base);
  }
  if (mode === "paid HTTP") {
    const key = await throwawayNearKey();
    chain = createFakeChain();
    chain.addAccount(merchant, parseNearToYocto("10"), key.publicKey);
    chain.addAccount(payer, parseNearToYocto("10"));
    await chain.listen();
    env.NEAR_PRIVATE_KEY = key.secretKey;
    args.push("--near-merchant", merchant,
      "--near-network", "testnet", "--near-rpc", chain.url, "--near-usd", "3.64");
  }
  child = spawn(process.execPath, args, { env, stdio: "pipe" });
  child.stderr.setEncoding("utf8").on("data", chunk => { log += chunk; });
  if (base) {
    const signal = AbortSignal.timeout(30000);
    while (!log.includes("MCP over HTTP on")) {
      assert.ok(child.exitCode === null && !child.signalCode, log);
      await delay(25, null, { signal });
    }
  }
  return { call: base ? mcpClient(base).call : stdio(child), state, out, chain, base };
}

async function readArtifact(server, result, key, extension) {
  const reference = block(result, key);
  assert.ok(reference.endsWith("." + extension), reference.slice(0, 200));
  if (!server.base) {
    assert.match(reference, /^saved /);
    const path = reference.slice("saved ".length);
    assert.equal(dirname(path), server.out);
    return readFile(path);
  }
  assert.ok(reference.startsWith(server.base + "/out/"), reference);
  const response = await fetch(reference, { redirect: "error" });
  assert.equal(response.status, 200);
  if (extension === "glb") assert.equal(response.headers.get("content-type"), "model/gltf-binary");
  if (extension === "html") {
    assert.match(response.headers.get("content-type"), /^text\/html/);
    assert.match(response.headers.get("content-disposition"), /^attachment/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-security-policy"), /sandbox/);
  }
  return Buffer.from(await response.arrayBuffer());
}

// Inspect the GLB samples. A one-shot reaches the final tilt, while a looping
// lift moves the mesh away from its rest pose and returns it to the start.
async function assertAnimation(model, result, uploaded) {
  const { unpackGlb } = await import(new URL("./gltf-scene.mjs", import.meta.resolve("nanoodle")));
  const { json, bin } = unpackGlb(model);
  const [clip] = json.animations;
  assert.equal(clip.extras.nanoodleAnimated, true);
  assert.match(block(result, "Result.report"), /the exported model moves/);
  const path = uploaded ? "translation" : "rotation";
  const channel = clip.channels.find(c => c.target.path === path);
  const { input, output } = clip.samplers[channel.sampler];
  function values(index, width) {
    const a = json.accessors[index], view = json.bufferViews[a.bufferView];
    assert.equal(a.componentType, 5126);
    const start = (view.byteOffset || 0) + (a.byteOffset || 0);
    return Array.from({ length: a.count * width }, (_, i) => bin.readFloatLE(start + i * 4));
  }
  const times = values(input, 1);
  assert.deepEqual([times[0], times.at(-1)], [0, uploaded ? 1.25 : 2]);
  if (!uploaded) {
    assert.equal(json.animations[0].name, "Tip");
    assert.equal(json.animations[0].extras.loop, false);
    assert.match(block(result, "Result.report"), /plays once/);
    const rotations = values(output, 4);
    assert.deepEqual(rotations.slice(0, 4), [0, 0, 0, 1]);
    // The 28 degree X rotation is encoded as a quaternion with a 14 degree half-angle.
    assert.ok(Math.abs(rotations.at(-4) - Math.sin(14 * Math.PI / 180)) < 1e-6);
    return;
  }
  const original = unpackGlb(Buffer.from(animatedMesh().split(",")[1], "base64")).bin;
  assert.deepEqual(bin.subarray(0, original.byteLength), original);
  assert.equal(json.asset.extras.fixture, "local-mesh-only");
  assert.equal(clip.name, "Lift");
  assert.equal(clip.extras.loop, true);
  assert.equal(channel.target.node, 0);
  const offsets = values(output, 3);
  assert.equal(offsets.length, times.length * 3);
  assert.deepEqual(offsets.slice(0, 3), [0, 0, 0]);
  assert.equal(Math.max(...offsets.filter((_, i) => i % 3 === 1)), 1);
  assert.deepEqual(offsets.slice(-3), [0, 0, 0]);
  assert.match(block(result, "Result.report"), /clip Lift, 1\.25 s, loops[\s\S]*the end meets the start/);
}

async function assertOutput(server, type, result, { uploaded = false, withAudio = false } = {}) {
  assert.ok(!result.isError && !result.rpcError, text(result));
  if (type === "motiondirector") {
    const plan = JSON.parse(result.content.find(p => p.text?.startsWith("{")).text);
    assert.equal(plan.path, "orbit");
    assert.equal(plan.size, 18);
    return;
  }
  assert.match(block(result, "Result.report"), /^finished: every check holds/);
  const file = (key, extension) => readArtifact(server, result, "Result" + key, extension);
  if (type === "game") {
    const source = (await file("", "html")).toString();
    assert.match(source, /const goal = 600;/);
    assert.ok(source.includes(icon), "the game kept its original picture");
    assert.doesNotMatch(source, /NANOODLE_MEDIA_/);
    if (withAudio) {
      assert.ok(source.includes(sound), "the game kept its complete recording");
      assert.match(source, /"onsets":\[0\.1\]/);
      const [build, edit, helper] = server.state.sent.map(request => JSON.stringify(request.messages));
      const widerFlag = "ctx.fillRect(goal, 240, 16, 100);";
      assert.ok(source.includes(widerFlag) && helper.includes(widerFlag), "the repair starts from the valid edit and keeps it");
      assert.match(helper, /oldFinishLine/);
      assert.doesNotMatch(helper, /-  ctx\.fillRect\(goal/);
      for (const turn of [build, edit]) assert.match(turn, /Sound onsets ~0\.1 s/);
      for (const turn of [build, edit, helper]) assert.ok(!turn.includes(sound.split(",")[1]), "the WAV stayed local");
    }
    for (const chat of server.state.sent.slice(-2)) {
      const prompt = JSON.stringify(chat.messages);
      assert.match(prompt, /NANOODLE_MEDIA_1__/);
      assert.ok(!prompt.includes(icon), "inline picture did not reach a repair or its hunk helper");
    }
    for (const key of [".image", ".map", ".cast"]) assert.equal((await file(key, "jpg")).readUInt16BE(), 0xffd8);
    return;
  }
  if (type === "draw2d") {
    const image = await file("", "png"), sheet = await file(".sheet", "png");
    assert.equal(image.readUInt32BE(), 0x89504e47);
    const { readNote } = await import(new URL("./png-note.mjs", import.meta.resolve("nanoodle")));
    const { code } = JSON.parse(readNote(image, "nanoodle"));
    assert.deepEqual(code.match(/#(?:cc4422|2244cc)/g), ["#cc4422", "#2244cc"], "only the moving square turned blue");
    const layout = JSON.parse(block(result, "Result.layout"));
    assert.deepEqual(layout.cell, [64, 64]);
    assert.equal(layout.clips.bounce.frames, 4);
    assert.equal(sheet.readUInt32BE(16), 4 * 64);
    return;
  }
  const model = await file("", "glb");
  assert.equal(model.toString("ascii", 0, 4), "glTF");
  if (type === "animated") {
    await assertAnimation(model, result, uploaded);
  } else {
    assert.ok(model.includes("#2244cc"), "the GLB contains the revised model");
  }
  assert.equal((await file(".image", "png")).readUInt32BE(), 0x89504e47);
  assert.equal((await file(".sheet", "jpg")).readUInt16BE(), 0xffd8);
}

async function checkPricing(server, type) {
  const { state, call, chain } = server;
  state.sent = [];
  const guide = await call("noodle_guide", { node_type: type });
  const info = guide.structuredContent?.nodeTypes.find(n => n.type === type);
  assert.ok(info?.allowed && info.keyFields.includes("model"), `missing ${type} guide`);
  assert.ok(info.settings.some(setting => setting.field === (type === "motiondirector" ? "plan" : "rounds")));
  assert.ok(guide.structuredContent.models.some(m => m.id === BUILDER && m.nodeTypes.includes(type)),
    `missing ${BUILDER} for ${type}`);
  const price = await call("price_noodle", { graph: graph(type) });
  const pricing = price.structuredContent?.pricing;
  assert.ok(pricing?.safety.ok, text(price));
  if (!chain) assert.ok(price.structuredContent.thisServer.ok, text(price));
  assert.deepEqual(pricing.unpriced, []);
  assert.ok(pricing.estimatedCost.items.some(item => item.type === type && item.model === BUILDER));
  assert.ok(Number(pricing.deposit.usd) > 0);
  if (type === "animated") {
    const repaired = await call("price_noodle", { graph: animatedUpload() });
    const first = await call("price_noodle", { graph: animatedUpload({ rounds: 0 }) });
    // This catalog allows 131072 input tokens and the hosted cap is 12288 output tokens.
    // The displayed amount rounds after the edit prices are added.
    const perEdit = (131072 * 0.1 + 12288 * 0.2) / 1e6;
    for (const [p, edits] of [[first.structuredContent.pricing, 1], [repaired.structuredContent.pricing, 2]]) {
      assert.deepEqual(p.estimatedCost.items.map(i => [i.type, i.model, i.usd]),
        [[type, BUILDER, (perEdit * edits).toFixed(4)]]);
      if (chain) assert.equal(Number(p.deposit.usd), Number((perEdit * edits * 1.2).toFixed(9)));
    }
  }
  assert.equal(price.structuredContent.payment, undefined);
  assert.equal(state.sent.length, 0, "noodle_guide and price_noodle sent no chat");
}

async function execute(server, workflow, answers) {
  const { state, call, chain } = server;
  const args = { graph: workflow };
  let amount;
  state.sent = [];
  state.answers = [...answers];
  if (chain) {
    const quote = await call("run_noodle", args);
    const payment = quote.structuredContent?.payment;
    assert.equal(payment?.status, "payment_required", text(quote));
    assert.equal(state.sent.length, 0, "the quote sent no chat");
    args._payment_id = payment.paymentId;
    amount = BigInt(payment.amountYocto);
    args._payment_tx = chain.transfer(payer, merchant, amount);
    args._payment_sender = payer;
  }
  const result = await call("run_noodle", args);
  return { args, result, amount };
}

async function run(server, type, workflow = graph(type), answers = replies[type]) {
  const { state, call, chain } = server;
  if (type === "game") {
    workflow.nodes.unshift({ id: "cue", type: "aupload", fields: { audio: sound } });
    workflow.links.push({ from: { node: "cue", port: "audio" }, to: { node: "result", port: "audio" } });
  }
  const uploaded = type === "animated" && workflow.nodes[0].type === "mupload";
  const { args, result } = await execute(server, workflow, answers);
  await assertOutput(server, type, result, { uploaded, withAudio: type === "game" });
  const repaired = type === "game" || type === "draw2d";
  assert.deepEqual(state.sent.map(r => r.model), repaired ? [BUILDER, BUILDER, REPAIR]
    : type === "motiondirector" ? [BUILDER] : [BUILDER, BUILDER]);
  if (type !== "motiondirector") {
    assert.ok(state.sent[1].messages.at(-1).content.some(part => part.type === "image_url"), "review includes a screenshot");
  }
  if (uploaded) {
    for (const request of state.sent) {
      const prompt = JSON.stringify(request.messages);
      assert.match(prompt, /motion\.json/);
      assert.match(prompt, /Kite/);
      assert.match(prompt, /Rest bounds XYZ min/);
      assert.doesNotMatch(prompt, /data:model|local-mesh-only/);
      assert.ok(!prompt.includes(animatedMesh().split(",")[1]), "the mesh remains local");
    }
    assert.match(JSON.stringify(state.sent[1].messages), /n999/, "the correction identifies the unknown part");
  }
  const cost = answers.length / 10000;
  if (!chain) {
    assert.ok(text(result).includes("cost: $" + cost.toFixed(4)), text(result));
    return;
  }
  const receipt = result.structuredContent.receipt;
  assert.equal(receipt.outcome, "succeeded");
  assert.equal(Number(receipt.actualCost.usd), cost);
  const outputCap = { game: 32768, draw2d: 12288, build3d: 12288, animated: 12288, motiondirector: 4096 };
  for (const r of state.sent) {
    const cap = r.model === REPAIR ? 8192 : outputCap[type];
    assert.ok(Number.isSafeInteger(r.max_tokens) && r.max_tokens > 0 && r.max_tokens <= cap,
      `${type} sent ${r.max_tokens} tokens to ${r.model}, expected 1 to ${cap}`);
  }
  const replay = await call("run_noodle", args);
  assert.deepEqual(replay.structuredContent.receipt, receipt);
  assert.equal(state.sent.length, answers.length, "replay sends no new chats");
}

for (const mode of ["stdio", "free HTTP", "paid HTTP"]) {
  test(`Patchling through ${mode}`, { timeout: 240000 }, async t => {
    const server = await start(t, mode);
    const { call, state } = server;
    await t.test("Art Director returns an edited plan without opening a browser", async () => {
      const design = { id: "edit", type: "artdirector", fields: { model: BUILDER, target: "livingworlds",
        prompt: "Try seed 17.", plan: { seed: 42, village: 25 } } };
      const answer = diff("design.json", '  "seed": 42,', '  "seed": 17,');
      const { result } = await execute(server, { v: 1, nodes: [design], links: [] }, [answer]);
      assert.ok(!result.isError && !result.rpcError, text(result));
      const plan = JSON.parse(result.content.find(p => p.text?.startsWith("{")).text);
      assert.equal(plan.seed, 17);
      assert.equal(plan.village, 25);
      assert.equal(state.sent.length, 1);
      if (server.chain) assert.equal(state.sent[0].max_tokens, 4096);
    });
    for (const type of ["motiondirector", "game", "draw2d", "build3d", "animated"]) {
      const options = type === "motiondirector" ? {} : browserTest;
      await t.test(`${type} guide and free estimate`, options, () => checkPricing(server, type));
      await t.test(`${type} execution`, options, () => run(server, type));
    }
    if (mode === "free HTTP") {
      await t.test("a blank context line past the end of a game needs no repair request", browserTest, async () => {
        // Keep the blank inside the script. The last space in the diff goes past the page.
        const page = originalGame.replace("const goal", "let goal").replace("};\nrequestAnimationFrame", "};\n\nrequestAnimationFrame");
        const build = ["```html", page, "", "```"].join("\n");
        const edit = ["```diff", "--- a/index.html", "+++ b/index.html", "@@", "   ],", " };", "+goal = 600;",
          " ", " requestAnimationFrame(tick);", '+document.title = "Flag Run";', " </script></body></html>", " ", "```"].join("\n");
        const { result } = await execute(server, graph("game"), [build, edit]);
        assert.deepEqual(state.sent.map(r => r.model), [BUILDER, BUILDER]);
        assert.match(block(result, "Result.report"), /^finished: every check holds/);
        const html = (await readArtifact(server, result, "Result", "html")).toString();
        assert.ok(html.includes("goal = 600;"));
        assert.ok(html.includes('document.title = "Flag Run";'));
      });
    }
    await t.test("animated corrects a rejected edit and loops the uploaded GLB", browserTest,
      () => run(server, "animated", animatedUpload(), animationEdits));
    await t.test("invalid animated settings and missing mesh are refused before charging or chatting", async () => {
      const missing = animatedUpload();
      missing.links = [];
      const empty = animatedUpload();
      empty.nodes[0].fields.model = animatedMesh({ scene: false });
      // Local stdio checks Chromium availability before opening the GLB.
      const noBrowser = !server.base && !chrome;
      for (const [workflow, error] of [
        [missing, /mesh|GLB/i],
        [empty, noBrowser ? /scene|GLB|Chromium binary \(not found\)/i : /scene|GLB/i],
        [animatedUpload({ duration: 31 }), /length|duration|seconds/i],
        [animatedUpload({ loop: "sometimes" }), /loop/i],
        [animatedUpload({ clip: "bad\nclip" }), /clip|single line/i],
        [animatedUpload({ rounds: 7 }), /rounds|repairs/i],
      ]) {
        state.sent = [];
        const balance = server.chain?.balance(payer);
        const args = { graph: workflow };
        const price = await call("price_noodle", args);
        assert.equal(price.structuredContent?.pricing?.safety.ok, false, text(price));
        assert.equal(price.structuredContent.payment, undefined);
        const result = await call("run_noodle", args);
        assert.ok(result.isError || result.rpcError, text(result));
        assert.match(text(result), error);
        assert.equal(result.structuredContent?.payment, undefined);
        assert.equal(server.chain?.balance(payer), balance);
        assert.equal(state.sent.length, 0);
      }
    });
    await t.test("a GLB without surfaces stops before chat and any deposit is returned in full", browserTest, async () => {
      const workflow = animatedUpload();
      workflow.nodes[0].fields.model = animatedMesh({ triangles: false });
      const { result, amount } = await execute(server, workflow, []);
      assert.equal(result.isError, true, text(result));
      assert.match(text(result), /model|mesh|GLB|triangle/i);
      assert.deepEqual(state.sent, []);
      if (server.chain) {
        const receipt = result.structuredContent.receipt;
        assert.equal(receipt.outcome, "run_failed");
        assert.equal(BigInt(receipt.refund.yocto), amount);
      }
    });
    for (const [field, value] of [["plan", "{"], ["target", null]]) {
      await t.test(`invalid motion ${field} stops before the first chat`, async () => {
        state.sent = [];
        const result = await call("run_noodle", { graph: graph("motiondirector", { [field]: value }) });
        assert.ok(result.isError || result.rpcError, text(result));
        assert.match(text(result), new RegExp(field, "i"));
        assert.equal(result.structuredContent?.payment, undefined);
        assert.equal(state.sent.length, 0);
      });
    }
    if (server.base) {
      await t.test("a server file cannot be a game input", async () => {
        state.sent = [];
        const path = join(dirname(server.out), "old.html");
        await writeFile(path, game);
        const result = await call("run_noodle", { graph: graph("game"), inputs: { Game_to_change: path } });
        assert.ok(result.isError || result.rpcError, text(result));
        assert.match(text(result), /saved game input|upstream Game/i);
        assert.equal(result.structuredContent?.payment, undefined);
        assert.equal(state.sent.length, 0);
      });
    } else {
      await t.test("a saved tool edits a local game from a file, HTML or data URL", browserTest, async () => {
        const path = join(dirname(server.out), "old.html");
        await writeFile(path, game);
        for (const source of [path, game, "data:text/html;base64," + Buffer.from(game).toString("base64")]) {
          state.sent = [];
          state.answers = [replies.game.at(-1)];
          const result = await call("saved-game", { Game_to_change: source, Result: "Move the goal to x = 600" });
          await assertOutput(server, "game", result);
          assert.equal(state.sent.length, 1, "editing a game skips the build");
        }
      });
    }
    if (server.chain) {
      await t.test("a paid Director edit sets the rendered transition length with one chat", browserTest, async t => {
        const { findProgram } = await import(new URL("./ffmpeg.mjs", import.meta.resolve("nanoodle")));
        if (!await findProgram("ffmpeg") || !await findProgram("ffprobe")) return t.skip("requires ffmpeg and ffprobe");
        const workflow = graph("motiondirector", {
          target: "inktransition", plan: '{"duration":2}', prompt: "Shorten the transition to one second",
        });
        workflow.nodes.push({ id: "movie", type: "transitionimage", name: "Film",
          fields: { effect: "inktransition", duration: 3, aspect: "1:1" } });
        workflow.links.push({ from: { node: "result", port: "text" }, to: { node: "movie", port: "plan" } });
        const answer = diff("motion.json", '  "duration": 2,', '  "duration": 1,');
        const { args, result } = await execute(server, workflow, [answer]);
        assert.ok(!result.isError && !result.rpcError, text(result));
        assert.deepEqual(state.sent.map(r => r.model), [BUILDER]);
        const receipt = result.structuredContent.receipt;
        assert.equal(receipt.outcome, "succeeded");
        assert.equal(Number(receipt.actualCost.usd), 0.0001);
        const clip = join(dirname(server.out), "transition.mp4");
        await writeFile(clip, await readArtifact(server, result, "Film", "mp4"));
        const probe = execFileSync("ffprobe",
          ["-v", "error", "-show_entries", "stream=codec_name,width,height,nb_frames", "-of", "json", clip],
          { encoding: "utf8", timeout: 15000 });
        // 24 fps. The saved plan would yield 48 frames, the fallback would yield 72.
        assert.deepEqual(JSON.parse(probe).streams, [{ codec_name: "h264", width: 960, height: 960, nb_frames: "24" }]);
        const replay = await call("run_noodle", args);
        assert.deepEqual(replay.structuredContent.receipt, receipt);
        assert.equal(state.sent.length, 1);
      });
      await t.test("unbounded rounds cannot obtain a quote", async () => {
        state.sent = [];
        const args = { graph: graph("game", { rounds: 999 }) };
        const price = await call("price_noodle", args);
        assert.equal(price.structuredContent.pricing.safety.ok, false);
        const result = await call("run_noodle", args);
        assert.ok(result.isError || result.rpcError, text(result));
        assert.match(text(result), /rounds/);
        assert.equal(result.structuredContent?.payment, undefined);
        assert.equal(state.sent.length, 0);
      });
    }
    await t.test("a malformed motion edit is never retried", async () => {
      const badDiff = diff("other.json", "hello", "world");
      const { args, result } = await execute(server, graph("motiondirector"), [badDiff]);
      assert.equal(result.isError, true, text(result));
      assert.match(text(result), /motion.json/);
      if (server.chain) {
        const receipt = result.structuredContent.receipt;
        assert.equal(receipt.outcome, "failed_partial");
        assert.equal(Number(receipt.actualCost.usd), 0.0001);
        assert.equal(Number(receipt.serviceFee.usd), 0);
        const replay = await call("run_noodle", args);
        assert.deepEqual(replay.structuredContent.receipt, receipt);
      }
      assert.equal(state.sent.length, 1);
    });
  });
}

// This is the small standing test mesh from nanoodle-js conformance. The
// server and Chromium handle the actual GLBs. Only the provider is simulated.
test("Local Skeleton and Moveset run free, and a paid Skeleton needs just one placement edit", browserTest, async t => {
  const server = await start(t, "paid HTTP");
  const { state, call } = server;
  const { unpackGlb } = await import(new URL("./gltf-scene.mjs", import.meta.resolve("nanoodle")));
  const bytes = await readFile(new URL("./fixtures/standing.glb", import.meta.url));
  const model = "data:model/gltf-binary;base64," + bytes.toString("base64");
  const body = { id: "body", type: "mupload", fields: { model } };
  const fit = { id: "rig", type: "localskeleton", name: "Rig", fields: {} };
  const moves = { id: "moves", type: "moveset", name: "Moves", fields: { moves: "Idle,Walk@3,Jump,Stagger" } };
  const wire = (node, to) => ({ from: { node, port: "model" }, to: { node: to, port: "mesh" } });
  const graph = { v: 1, nodes: [body, fit, moves], links: [wire("body", "rig"), wire("rig", "moves")] };
  const price = await call("price_noodle", { graph });
  assert.equal(price.structuredContent?.free, true, text(price));
  const performance = await call("run_noodle", { graph });
  assert.ok(!performance.isError && !performance.rpcError, text(performance).slice(0, 500));
  assert.equal(state.sent.length, 0);
  const { json } = unpackGlb(await readArtifact(server, performance, "Moves", "glb"));
  assert.deepEqual(json.animations.map(a => a.name), ["Idle", "Walk", "Jump", "Stagger"]);
  assert.equal(json.skins[0].joints.length, 19);
  assert.ok(json.animations.every(a => a.channels.some(c => c.target.path === "rotation")));
  assert.equal((await readArtifact(server, performance, "Moves.image", "png")).readUInt32BE(), 0x89504e47);
  assert.equal((await readArtifact(server, performance, "Moves.sheet", "jpg")).readUInt16BE(), 0xffd8);
  const paidFit = { ...fit, type: "skeleton", fields: { model: BUILDER, prompt: "Keep the shoulders level." } };
  const balance = server.chain.balance(payer);
  for (const fields of [{ take: "-1" }, { speed: [] }]) {
    const args = { graph: { ...graph, nodes: [body, paidFit, { ...moves, fields }] } };
    const quote = await call("price_noodle", args);
    assert.equal(quote.structuredContent?.pricing?.safety.ok, false, text(quote).slice(0, 500));
    const refused = await call("run_noodle", args);
    assert.ok(refused.isError || refused.rpcError, text(refused).slice(0, 500));
    assert.match(text(refused), Object.hasOwn(fields, "take") ? /take/i : /speed/i);
    assert.equal(refused.structuredContent?.payment, undefined);
    assert.equal(server.chain.balance(payer), balance);
    assert.equal(state.sent.length, 0);
  }
  const reply = '--- a/motion.json\n+++ b/motion.json\n@@ -1 +1 @@\n-{"fit":null}\n' +
    '+{"fit":{"facing":"+Z","hips":48,"shoulders":74,"neck":82,"wrists":49,"reach":15}}';
  const { result } = await execute(server, { v: 1, nodes: [body, paidFit], links: [graph.links[0]] }, [reply]);
  assert.ok(!result.isError && !result.rpcError, text(result).slice(0, 500));
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
  assert.equal(Number(result.structuredContent.receipt.actualCost.usd), 0.0001);
  assert.equal(state.sent.length, 1);
  const messages = JSON.stringify(state.sent[0].messages);
  assert.match(messages, /Keep the shoulders level/);
  assert.match(messages, /image_url/);
  assert.doesNotMatch(messages, /data:model/);
  assert.ok(!messages.includes(model.split(",")[1]));
  const rig = await readArtifact(server, result, "Rig", "glb");
  assert.equal(unpackGlb(rig).json.skins[0].joints.length, 19);
});

// Fit once on the simulated paid server, then reuse that same GLB without
// payment or any additional model request. The response files are real.
test("Face Rig makes one placement edit and Lip Sync 3D reuses the rig for free", browserTest, async t => {
  const server = await start(t, "paid HTTP");
  const { state, call } = server;
  const { unpackGlb } = await import(new URL("./gltf-scene.mjs", import.meta.resolve("nanoodle")));
  const model = animatedMesh({ jaw: true });
  const neutral = { id: "head", type: "mupload", fields: { model } };
  const fit = { id: "rig", type: "facerig", name: "Rig", fields: { model: BUILDER, prompt: "Keep the jaw control" } };
  const link = (node, port, dest, input) => ({ from: { node, port }, to: { node: dest, port: input } });
  const graph = { v: 1, nodes: [neutral, fit], links: [link("head", "model", "rig", "mesh")] };
  const reply = '--- a/motion.json\n+++ b/motion.json\n@@ -1 +1 @@\n-{"fit":null}\n' +
    '+{"fit":{"front":"+Z","parts":{},"keys":[0],"anchor":null}}';
  const { result } = await execute(server, graph, [reply]);
  assert.ok(!result.isError && !result.rpcError, text(result));
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
  assert.equal(Number(result.structuredContent.receipt.actualCost.usd), 0.0001);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].model, BUILDER);
  assert.ok(state.sent[0].max_tokens <= 4096);
  const messages = JSON.stringify(state.sent[0].messages);
  assert.match(messages, /Kite/);
  assert.match(messages, /image_url/);
  assert.doesNotMatch(messages, /local-mesh-only|data:model|particles/);
  assert.ok(!messages.includes(model.split(",")[1]));
  const rig = await readArtifact(server, result, "Rig", "glb");
  assert.deepEqual(JSON.parse(block(result, "Rig.controls")).controls, ["jawOpen"]);
  assert.equal((await readArtifact(server, result, "Rig.sheet", "jpg")).readUInt16BE(), 0xffd8);
  const { bytes, samples } = emptyWav(4000, 1, 8000);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(9000 * Math.sin(i * 0.12));
  const audio = "data:audio/wav;base64," + Buffer.from(bytes).toString("base64");
  const cues = JSON.stringify({ mouthCues: [{ start: 0.05, end: 0.4, value: "aa" }] });
  const speech = {
    v: 1, nodes: [
      { ...neutral, fields: { model: "data:model/gltf-binary;base64," + rig.toString("base64") } },
      { id: "voice", type: "aupload", fields: { audio } },
      { id: "speech", type: "lipsync3d", name: "Speech", fields: { cues } },
    ],
    links: [link("head", "model", "speech", "mesh"), link("voice", "audio", "speech", "audio")],
  };
  const price = await call("price_noodle", { graph: speech });
  assert.equal(price.structuredContent?.free, true, text(price));
  const performance = await call("run_noodle", { graph: speech });
  assert.ok(!performance.isError && !performance.rpcError, text(performance));
  const api = JSON.parse(block(performance, "Speech.controls"));
  assert.deepEqual(api.controls, ["jawOpen"]);
  assert.equal(api.seconds, 0.5);
  assert.equal(api.clip, "Speech");
  assert.deepEqual(JSON.parse(block(performance, "Speech.cues")).mouthCues, [
    { start: 0, end: 0.05, value: "rest" }, ...JSON.parse(cues).mouthCues, { start: 0.4, end: 0.5, value: "rest" },
  ]);
  assert.ok((await readArtifact(server, performance, "Speech.audio", "wav")).equals(Buffer.from(bytes)));
  const { json } = unpackGlb(await readArtifact(server, performance, "Speech", "glb"));
  assert.ok(json.animations.some(a => a.name === api.clip && a.channels.some(c => c.target.path === "weights")));
  {
    const graph = { v: 1, nodes: [speech.nodes[0], { ...speech.nodes[2], fields: { mode: "game" } }], links: [speech.links[0]] };
    const quote = await call("price_noodle", { graph });
    assert.equal(quote.structuredContent?.free, true, text(quote));
    const dialogue = await call("run_noodle", { graph });
    assert.ok(!dialogue.isError && !dialogue.rpcError, text(dialogue));
    const live = JSON.parse(block(dialogue, "Speech.controls"));
    assert.equal(live.dialogue, true);
    assert.ok(!live.clip && !live.seconds);
    assert.doesNotMatch(text(dialogue), /Speech\.(audio|cues)/);
  }
  assert.equal(state.sent.length, 1);
});

test("Living Worlds delivers a free hosted island with a local palette", browserTest, async t => {
  const server = await start(t, "paid HTTP");
  const { state, call } = server;
  const graph = { v: 1, nodes: [
    { id: "isle", name: "Isle", type: "livingworlds", fields: { biome: "sakura", seed: 42 } },
    { id: "palette", type: "qr", fields: { text: "shell", look: "plain" } },
  ], links: [{ from: { node: "palette", port: "image" }, to: { node: "isle", port: "image" } }] };
  const price = await call("price_noodle", { graph });
  assert.equal(price.structuredContent?.free, true, text(price));
  const result = await call("run_noodle", { graph });
  assert.ok(!result.isError && !result.rpcError, text(result));
  assert.equal(state.sent.length, 0);
  assert.equal((await readArtifact(server, result, "Isle", "glb")).toString("ascii", 0, 4), "glTF");
  for (const port of ["image", "sheet"]) {
    assert.equal((await readArtifact(server, result, "Isle." + port, "png")).readUInt32BE(), 0x89504e47);
  }
  const plan = JSON.parse(block(result, "Isle.plan"));
  assert.equal(plan.seed, 42);
  assert.equal(plan.biome, "sakura");
  assert.match(plan.color, /^#[0-9a-f]{6}$/);
  assert.ok(block(result, "Isle.report").length);
  assert.ok(JSON.parse(block(result, "Isle.map")).heights.length);
});

test("Spell Forge renders a free sheet and replays the result of one paid Art Director edit", browserTest, async t => {
  const server = await start(t, "paid HTTP");
  const { state, call } = server;
  const spell = { id: "gate", name: "Gate", type: "spellforge", fields: { spell: "portal", seed: 42, frames: 4 } };
  const graph = { v: 1, nodes: [spell], links: [] };
  const free = await call("run_noodle", { graph });
  assert.ok(!free.isError && !free.rpcError, text(free));
  assert.equal(state.sent.length, 0);
  assert.equal((await readArtifact(server, free, "Gate", "png")).readUInt32BE(), 0x89504e47);
  const sheet = await readArtifact(server, free, "Gate.sheet", "png");
  assert.equal(sheet.readUInt32BE(), 0x89504e47);
  const layout = JSON.parse(block(free, "Gate.layout"));
  assert.equal(layout.clips.portal.frames, 4);
  assert.equal(sheet.readUInt32BE(16), 4 * layout.cell[0]);
  assert.ok(block(free, "Gate.report").length);
  // With no explicit target the paid edit must still produce a Spell Forge plan.
  const director = { id: "edit", type: "artdirector", fields: { model: BUILDER,
    plan: block(free, "Gate.plan"), prompt: "Change the seed to 17." } };
  const edited = { v: 1, nodes: [director, spell], links: [{ from: { node: "edit", port: "plan" }, to: { node: "gate", port: "plan" } }] };
  const answer = diff("design.json", '  "seed": 42,', '  "seed": 17,');
  const { result } = await execute(server, edited, [answer]);
  assert.ok(!result.isError && !result.rpcError, text(result));
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
  assert.equal(Number(result.structuredContent.receipt.actualCost.usd), 0.0001);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].max_tokens, 4096);
  assert.equal(JSON.parse(block(result, "Gate.plan")).seed, 17);
  assert.doesNotMatch(JSON.stringify(state.sent[0].messages), /data:|image_url|glTF/);
});
