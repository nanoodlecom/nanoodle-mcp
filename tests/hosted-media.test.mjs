// Real paid MCP endpoint, loopback provider and an in-memory NEAR ledger.
// Only output files cross the public HTTP boundary. Each source is generated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { freePort, mcpClient, stopServerChild } from "../scripts/near-simulate.mjs";
import { createFakeChain, throwawayNearKey } from "./fixtures/near-fake-chain.mjs";
import { animation, depth, letters, mediaProvider, mesh, pictures, sound, video } from "./hosted-media-fixtures.mjs";

const sdk = import.meta.resolve("nanoodle");
const { findChromium } = await import(new URL("./chromium.mjs", sdk));
const { findProgram } = await import(new URL("./ffmpeg.mjs", sdk));
const { decodePng } = await import(new URL("./image-ops.mjs", sdk));
const text = result => result.content?.map(c => c.text ?? "").join("\n") ?? JSON.stringify(result.rpcError);
const merchant = "merchant.testnet", payer = "payer.testnet";

async function hosted(t, chrome, movie) {
  const home = await mkdtemp(join(tmpdir(), "mcp-media-"));
  const graphs = join(home, "graphs"), out = join(home, "out");
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(graphs);
  const provider = await mediaProvider(t, movie);
  const chain = createFakeChain(), key = await throwawayNearKey();
  chain.addAccount(merchant, 10n ** 25n, key.publicKey);
  chain.addAccount(payer, 10n ** 25n);
  await chain.listen();
  t.after(() => chain.close());
  const port = await freePort(), base = "http://127.0.0.1:" + port;
  const child = spawn(process.execPath, [
    "--import", join(import.meta.dirname, "fixtures/loopback-only.mjs"), join(import.meta.dirname, "../bin/nanoodle-mcp.mjs"),
    "--graphs", graphs, "--out", out, "--serve", "127.0.0.1:" + port, "--public-url", base,
    "--near-merchant", merchant, "--near-network", "testnet", "--near-rpc", chain.url, "--near-usd", "3.64", "--xno-usd", "0.95",
  ], { env: {
    PATH: process.env.PATH, HOME: home, NANOODLE_WRITER_LOCK_DIR: join(home, "locks"),
    NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: provider.url, NEAR_PRIVATE_KEY: key.secretKey,
    ...(chrome && { NANOODLE_CHROME: chrome }),
  } });
  let log = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { log += chunk; });
  t.after(async () => { await stopServerChild(child); assert.doesNotMatch(log, /EGRESS_BLOCKED/); });
  const signal = AbortSignal.timeout(30000);
  while (!log.includes("MCP over HTTP on")) {
    assert.equal(child.exitCode, null, log);
    await delay(25, null, { signal });
  }
  const { call } = mcpClient(base);
  const submissions = () => provider.requests.filter(r => r.method === "POST");
  return async graph => {
    const args = { graph }, prior = submissions().length;
    const price = await call("price_noodle", args);
    assert.ok(price.structuredContent?.pricing?.safety.ok, text(price));
    assert.deepEqual(price.structuredContent.pricing.unpriced, []);
    const quote = await call("run_noodle", args);
    assert.equal(submissions().length, prior, "an estimate and a quote send no paid requests");
    const models = graph.nodes.map(n => n.fields.model).filter(Boolean).sort();
    let result = quote;
    if (models.length) {
      const payment = quote.structuredContent?.payment;
      assert.equal(payment?.status, "payment_required", text(quote));
      args._payment_id = payment.paymentId;
      args._payment_tx = chain.transfer(payer, merchant, BigInt(payment.amountYocto));
      args._payment_sender = payer;
      result = await call("run_noodle", args);
      const receipt = result.structuredContent?.receipt;
      assert.equal(receipt?.outcome, "succeeded", text(result));
      assert.equal(Number(receipt.actualCost.usd), models.length * 0.001);
      const replay = await call("run_noodle", args);
      assert.deepEqual(replay.structuredContent?.receipt, receipt);
    } else {
      assert.equal(price.structuredContent.free, true);
      assert.equal(price.structuredContent.pricing.deposit.usd, "0");
      assert.equal(quote.structuredContent?.payment, undefined);
      assert.match(text(result), /cost: \$0\.0000/);
    }
    const sent = submissions().slice(prior);
    assert.deepEqual(sent.map(r => r.json.model).sort(), models, "one submission per model, none on replay");
    return {
      sent,
      async file(name) {
        const url = result.content.find(c => c.text?.startsWith(name + ": "))?.text.slice(name.length + 2);
        assert.ok(url?.startsWith(base + "/out/"), text(result));
        const path = join(out, basename(url));
        const response = await fetch(url, { redirect: "error" });
        assert.equal(response.status, 200);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.deepEqual(bytes, await readFile(path));
        return { bytes, path };
      },
    };
  };
}

const rgb = ({ w, rgba }, x, y) => [...rgba.slice((y * w + x) * 4, (y * w + x) * 4 + 3)];
const ff = (bin, args) => execFileSync(bin, ["-v", "error", ...args], { timeout: 15000 });
const streams = path => JSON.parse(ff("ffprobe", ["-show_entries", "stream=codec_name,width,height,nb_frames,duration", "-of", "json", path])).streams;
function frame(path, time = 0) {
  const rgba = ff("ffmpeg", ["-threads", "1", ...(time > 0 ? ["-ss", String(time)] : []), "-i", path, "-frames:v", "1", "-vf", "scale=32:32",
    "-threads", "1", "-pix_fmt", "rgba", "-f", "rawvideo", "-"]);
  assert.equal(rgba.length, 32 * 32 * 4);
  return (x = 16, y = 16) => rgb({ w: 32, rgba }, x, y);
}

test("hosted media from generated inputs, through quote, payment, delivery and replay", { timeout: 180000 }, async t => {
  const chrome = await findChromium();
  const ffmpeg = await findProgram("ffmpeg") && await findProgram("ffprobe");
  const movie = ffmpeg && /\blibx264\b/.test(ff("ffmpeg", ["-encoders"]));
  const film = { skip: !movie && "requires ffmpeg with libx264 and ffprobe" };
  const browser = { skip: film.skip || (!chrome && "requires sandboxed Chromium") };
  const run = await hosted(t, chrome, movie);

  await t.test("resized image and its mask appear side by side with a separate QR code", async () => {
    const { file } = await run(pictures);
    const pair = await decodePng((await file("pair")).bytes);
    assert.deepEqual([pair.w, pair.h], [36, 16]);
    assert.deepEqual(rgb(pair, 8, 12), [255, 0, 0]);
    assert.deepEqual(rgb(pair, 18, 12), [24, 26, 32]);
    assert.deepEqual(rgb(pair, 28, 4), [255, 255, 255]);
    assert.deepEqual(rgb(pair, 28, 12), [0, 0, 0]);
    const qr = await decodePng((await file("code")).bytes);
    assert.deepEqual([qr.w, qr.h], [1024, 1024]);
    assert.deepEqual(rgb(qr, 0, 0), [255, 255, 255]);
    assert.deepEqual(rgb(qr, 125, 125), [0, 0, 0]);
  });

  await t.test("trim and mix preserve both copies of the generated speech and the gap", { skip: !ffmpeg && "requires ffmpeg" }, async () => {
    const { file } = await run(sound);
    const { bytes } = await file("mix");
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    const rate = bytes.readUInt32LE(24);
    assert.equal((bytes.length - 44) / (2 * rate), 1.25);
    assert.deepEqual([0.25, 0.625, 1].map(s => bytes.readInt16LE(44 + 2 * Math.floor(s * rate))), [8000, 0, 8000]);
  });

  await t.test("a generated mesh reaches the slice sheet, sprite and optional 3D view", async () => {
    const { file } = await run(mesh(!!chrome));
    const sprite = await decodePng((await file("sprite")).bytes);
    assert.deepEqual([sprite.w, sprite.h], [28, 26]);
    assert.equal(sprite.rgba[3], 0);
    assert.ok(sprite.rgba.some((v, i) => i % 4 === 3 && v === 255));
    if (chrome) {
      const view = await decodePng((await file("view")).bytes);
      assert.deepEqual([view.w, view.h], [160, 120]);
      assert.ok(rgb(view, 80, 60).every(v => v > 170));
      assert.ok(rgb(view, 0, 0).every(v => v < 60));
    }
  });

  await t.test("depth shift moves the red and white boundary across a fixed pixel", film, async () => {
    const { file } = await run(depth);
    const { path } = await file("shift");
    const [stream] = streams(path);
    assert.deepEqual([stream.width, stream.height, stream.nb_frames], [32, 32, "6"]);
    assert.ok(frame(path)(16, 12).every(c => c > 220));
    const [r, g] = frame(path, 1 / 3)(16, 12);
    assert.ok(r > 220 && g < 35);
  });

  await t.test("bounded lip sync, two cuts, join, fade, overlay, frame and dubbed soundtrack", film, async () => {
    const { file, sent } = await run(video);
    const lip = sent.find(r => r.json.model === "fixture/lipsync").json;
    const wav = Buffer.from(lip.audioDataUrl.split(",")[1], "base64");
    assert.equal((wav.length - 44) / wav.readUInt32LE(28), 1);
    assert.match(lip.imageDataUrl, /^data:image\/png;base64,/);
    const joined = await file("joint");
    assert.ok(frame(joined.path)()[0] > 220 && frame(joined.path, 0.8)()[2] > 220);
    const fade = await file("fade");
    assert.equal(streams(fade.path)[0].nb_frames, "24");
    const [red, , blue] = frame(fade.path, 0.4)();
    assert.ok(red > 60 && blue > 60);
    const inset = frame((await file("inset")).path, 0.25);
    assert.ok(inset(4, 4)[0] > 220 && inset(26, 26)[2] > 220);
    assert.ok(frame((await file("still")).path)()[2] > 220);
    const dub = streams((await file("dub")).path);
    assert.deepEqual(dub.map(s => s.codec_name), ["h264", "aac"]);
    assert.ok(Math.abs(Number(dub[1].duration) - 0.5) < 0.04);
  });

  await t.test("animate, reveal a second generated picture and draw particles", browser, async () => {
    const { file } = await run(animation);
    const move = await file("move"), ink = await file("ink"), sky = await file("sky");
    for (const { path } of [move, ink, sky]) assert.equal(streams(path)[0].nb_frames, "24");
    const first = frame(move.path), quarter = frame(move.path, 0.25);
    assert.ok(first(24, 16)[0] > 220 && first(16, 24)[0] < 35);
    assert.ok(quarter(24, 16)[0] < 35 && quarter(16, 24)[0] > 220);
    assert.ok(frame(ink.path)()[0] > 220 && frame(ink.path, 0.9)()[2] > 220);
    // Sparse stars need not cross the center. Check for visible movement
    // anywhere in the full-resolution frames, ignoring small codec noise.
    const { width, height } = streams(sky.path)[0];
    const luma = time => execFileSync("ffmpeg", [
      "-v", "error", "-threads", "1", "-ss", String(time), "-i", sky.path, "-frames:v", "1",
      "-threads", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-",
    ], { timeout: 15000, maxBuffer: width * height + 1024 });
    const start = luma(0), middle = luma(0.5);
    assert.equal(start.length, width * height);
    assert.equal(middle.length, start.length);
    let changed = 0;
    for (let i = 0; i < start.length; i++) if (Math.abs(start[i] - middle[i]) > 20) changed++;
    assert.ok(changed >= 100, `only ${changed} pixels changed between star frames`);
  });

  await t.test("lettering delivers both a still and a short video", browser, async () => {
    const { file } = await run(letters);
    const word = await file("word"), title = await file("title");
    assert.equal(streams(word.path)[0].width, 1024);
    assert.equal(streams(title.path)[0].nb_frames, "12");
    for (const { path } of [word, title]) assert.ok(frame(path)().every(c => c > 145));
  });
});
