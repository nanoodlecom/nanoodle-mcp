// Real stdio, free and paid HTTP tools, with a loopback model and an in-memory
// NEAR chain. Only the chat replies are scripted. Chromium plays the game,
// renders the drawings and models, and checks the patched versions.
import { test } from "node:test";
import { NODE_TYPES } from "nanoodle";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { freePort, mcpClient, stopServerChild } from "../scripts/near-simulate.mjs";
import { parseNearToYocto } from "../src/near/amount.mjs";
import { createFakeChain, throwawayNearKey, nanoGptMock } from "./fixtures/near-fake-chain.mjs";
import { BUILDER, REPAIR, chat, diff, game, graph as fixtureGraph, replies as fixtureReplies } from "./fixtures/patchling.mjs";

const replies = {
  ...fixtureReplies,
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

const chrome = process.env.NANOODLE_CHROME || process.env.CHROME_PATH ||
  ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
    .flatMap(name => process.env.PATH.split(delimiter).map(dir => join(dir, name))).find(existsSync);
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
    NANOODLE_WRITER_LOCK_DIR: join(home, "locks"), NANOODLE_CHROME: chrome };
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
  if (extension === "html") {
    assert.match(response.headers.get("content-type"), /^text\/html/);
    assert.match(response.headers.get("content-disposition"), /^attachment/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-security-policy"), /sandbox/);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function assertOutput(server, type, result) {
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
    assert.match((await file("", "html")).toString(), /const goal = 600;/);
    for (const key of [".image", ".map", ".cast"]) assert.equal((await file(key, "jpg")).readUInt16BE(), 0xffd8);
    return;
  }
  if (type === "draw2d") {
    const image = await file("", "png"), sheet = await file(".sheet", "png");
    assert.equal(image.readUInt32BE(), 0x89504e47);
    assert.ok(image.includes("#2244cc"), "the PNG contains the revised drawing");
    const layout = JSON.parse(block(result, "Result.layout"));
    assert.deepEqual(layout.cell, [64, 64]);
    assert.equal(layout.clips.bounce.frames, 4);
    assert.equal(sheet.readUInt32BE(16), 4 * 64);
    return;
  }
  const model = await file("", "glb");
  assert.equal(model.toString("ascii", 0, 4), "glTF");
  if (type === "animated") {
    const json = JSON.parse(model.subarray(20, 20 + model.readUInt32LE(12)).toString());
    assert.equal(json.animations[0].name, "Tip");
    assert.equal(json.animations[0].extras.loop, false);
    assert.match(block(result, "Result.report"), /plays once/);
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
  assert.equal(price.structuredContent.payment, undefined);
  assert.equal(state.sent.length, 0, "noodle_guide and price_noodle sent no chat");
}

async function execute(server, workflow, answers) {
  const { state, call, chain } = server;
  const args = { graph: workflow };
  state.sent = [];
  state.answers = [...answers];
  if (chain) {
    const quote = await call("run_noodle", args);
    const payment = quote.structuredContent?.payment;
    assert.equal(payment?.status, "payment_required", text(quote));
    assert.equal(state.sent.length, 0, "the quote sent no chat");
    args._payment_id = payment.paymentId;
    args._payment_tx = chain.transfer(payer, merchant, BigInt(payment.amountYocto));
    args._payment_sender = payer;
  }
  const result = await call("run_noodle", args);
  return { args, result };
}

async function run(server, type) {
  const { state, call, chain } = server;
  const { args, result } = await execute(server, graph(type), replies[type]);
  await assertOutput(server, type, result);
  assert.deepEqual(state.sent.map(r => r.model), type === "game" ? [BUILDER, BUILDER, REPAIR]
    : type === "motiondirector" ? [BUILDER] : [BUILDER, BUILDER]);
  if (type !== "motiondirector") {
    assert.ok(state.sent[1].messages.at(-1).content.some(part => part.type === "image_url"), "review includes a screenshot");
  }
  const cost = replies[type].length / 10000;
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
  assert.equal(state.sent.length, replies[type].length, "replay sends no new chats");
}

for (const mode of ["stdio", "free HTTP", "paid HTTP"]) {
  test(`Patchling through ${mode}`, { timeout: 240000 }, async t => {
    const server = await start(t, mode);
    const { call, state } = server;
    for (const type of ["motiondirector", "game", "draw2d", "build3d", ...(NODE_TYPES.animated ? ["animated"] : [])]) {
      const options = type === "motiondirector" ? {} : browserTest;
      await t.test(`${type} guide and free estimate`, options, () => checkPricing(server, type));
      await t.test(`${type} execution`, options, () => run(server, type));
    }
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
