/**
 * A paid quote runs the graph it priced when only the catalog's defaults or
 * ranges moved (audit 2026-12-14 integration: quote binding with the pricing fix).
 *
 * Pricing writes catalog-derived values into the graph a paid server runs: a
 * video model's default duration and resolution, a video duration clamped into
 * the model's range, and a music duration (30 s, or the caller's) clamped into
 * the model's range. Binding stores every value it wrote on the quote
 * (catalogDefaults) and puts them back at pay time, so a catalog change to any
 * of them between quote and payment neither refuses an honest payer nor changes
 * what runs: the quoted graph runs at the quoted terms. Only when the quoted
 * value can no longer be sent (it is outside the model's new range, so the run
 * would send something else) is the graph that would run different from the one
 * quoted, and then nothing runs and the whole deposit is refunded.
 *
 * Through the real NEAR gate, in API-key and Nano wallet (x402) funding.
 * Offline: the in-memory chain in tests/fixtures/near-fake-chain.mjs and a
 * mocked NanoGPT behind globalThis.fetch. No network, no real keys, no funds.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchCatalogs, loadTools } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createNearRpc, openNearLedger, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { createFakeChain, throwawayNearKey } from "./fixtures/near-fake-chain.mjs";

const MERCHANT = "merchant.testnet", PAYER = "payer.testnet";
const XNO_USD = 0.5;
const REAL = JSON.parse(readFileSync(new URL("./fixtures/pricing/real-catalog-shapes.json", import.meta.url), "utf8"));
const real = (kind, id) => structuredClone(REAL[kind].find((m) => m.id === id));
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(12)]);
const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(29)]);

/** Video: one model with select defaults (duration 5, 720p), one with a 5-20 s range and no list. */
const PRUNA = "pruna-ai/p-video-2/text-to-video", FLUX = "blackforestlabs/flux-3.1-video", MUSIC = "elevenlabs/music";
const videoCatalog = ({ duration = "5", resolution = "720p", fluxMin = 5 } = {}) => {
  const pruna = real("video", PRUNA), flux = real("video", FLUX);
  Object.assign(pruna.pricing, { default_duration: Number(duration), default_resolution: resolution });
  Object.assign(pruna.supported_parameters.defaults, { duration, resolution });
  pruna.supported_parameters.parameters.duration.default = duration;
  pruna.supported_parameters.parameters.resolution.default = resolution;
  flux.pricing.min_duration = fluxMin;
  flux.supported_parameters.parameters.duration.min = fluxMin;
  return [pruna, flux];
};
const musicCatalog = ({ min = 5, max = 20 } = {}) => {
  const m = real("audio", MUSIC);
  Object.assign(m.supported_parameters, { min_duration: min, max_duration: max });
  return [m];
};

/**
 * NanoGPT stand-in for one world. Video answers a job id and completes on the first
 * poll; music answers its URL. Each billed request reports a cost at the catalog rate
 * of what it carries. A keyless request (x-x402) gets a Nano invoice for that cost,
 * and its complete URL answers once paid.
 */
function provider(catalogs) {
  const videos = [], audios = [], invoices = new Map();
  let seq = 0;
  const answer = (path, body) => {
    if (path === "/api/generate-video") {
      videos.push(body);
      const secs = Number(body.duration);
      const rate = body.model === PRUNA ? (body.resolution === "1080p" ? 0.05 : 0.025) : 0.12;
      return { result: { runId: `clip-${videos.length}`, cost: secs * rate }, costUsd: secs * rate };
    }
    if (path === "/api/v1/audio/speech") {
      audios.push(body);
      const costUsd = Number(body.duration) * 0.01;
      return { result: { url: "https://cdn.mock.invalid/track.mp3", cost: costUsd }, costUsd };
    }
    return null;
  };
  async function fetch(url, init = {}) {
    const u = new URL(String(url)), method = (init.method || "GET").toUpperCase();
    if (method === "GET") {
      if (u.hostname === "cdn.mock.invalid") {
        const mp4 = u.pathname.endsWith(".mp4");
        return new Response(mp4 ? MP4 : MP3, { status: 200, headers: { "content-type": mp4 ? "video/mp4" : "audio/mpeg" } });
      }
      if (u.pathname === "/api/video/status") return json(200, { status: "COMPLETED", output: { url: "https://cdn.mock.invalid/clip.mp4" } });
      const kind = { "/api/v1/video-models": "video", "/api/v1/audio-models": "audio" }[u.pathname];
      return json(200, { data: kind ? catalogs[kind] || [] : [] });
    }
    if (u.pathname.startsWith("/api/x402/complete/")) {
      const invoice = invoices.get(u.pathname.split("/").at(-1));
      return invoice && invoice.paid ? json(200, invoice.result) : json(402, { error: "not settled" });
    }
    const body = JSON.parse(init.body);
    const r = answer(u.pathname, body);
    if (!r) return json(404, { error: `no route for ${u.pathname}` });
    if (new Headers(init.headers || {}).get("x-x402") !== "true") return json(200, r.result);
    const paymentId = `invoice-${++seq}`;
    invoices.set(paymentId, { paid: false, result: r.result });
    const amountRaw = (BigInt(Math.ceil(r.costUsd / XNO_USD * 1e9)) * 10n ** 21n).toString();
    return json(402, { accepts: [{ scheme: "nano", paymentId, payTo: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
      maxAmountRequired: amountRaw, maxAmountRequiredUSD: String(r.costUsd) }] });
  }
  return { fetch, videos, audios, catalogs, settle: (id) => { invoices.get(id).paid = true; }, invoices: () => invoices.size };
}

let realFetch, key, site = 0;
const providers = new Map(), dirs = [];
// The registry's Workflows read the global fetch; route each world's host to its own stand-in.
const routed = (url, init) => {
  const host = new URL(String(url)).host;
  const p = providers.get(host) || providers.get("default");
  return p.fetch(url, init);
};
before(async () => {
  realFetch = globalThis.fetch;
  providers.set("default", provider({}));
  globalThis.fetch = routed;
  key = await throwawayNearKey();
});
after(async () => { globalThis.fetch = realFetch; await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

async function world({ catalogs, wallet = false }) {
  const baseUrl = `https://catalog-defaults-${++site}.example`;
  const nano = provider(catalogs);
  providers.set(new URL(baseUrl).host, nano);
  providers.set("cdn.mock.invalid", nano);
  const out = await mkdtemp(join(tmpdir(), "near-catalog-defaults-"));
  dirs.push(out);
  const chain = createFakeChain();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("500"));
  const pool = createRunFunding({ serial: (fn) => fn(), balance: async () => 10n ** 33n });
  const payment = async (invoice) => { pool.authorize(pool.capture(), invoice, 10n ** 33n); nano.settle(invoice.paymentId); };
  const registry = await loadTools({ dirs: [], baseUrl, ...(wallet ? { apiKey: null, payment } : { apiKey: "test-key" }),
    outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: MERCHANT });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null });
  let dust = 137;
  const gate = createNearGate({ merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, fetch: nano.fetch, baseUrl,
    rate: createNearRates({ nearUsd: "3.64", xnoUsd: String(XNO_USD), xnoRequired: true }), randomInt: () => dust++,
    modelPayment: wallet ? "wallet" : "api_key", ...(wallet ? { fundRun: pool.run } : {}), usage: () => {} });
  const { callTool } = gate.wrapRegistry(registry);
  const call = (args) => callTool({ name: "run_noodle", arguments: args });
  return {
    nano, ledger, call,
    async quote(args) {
      const q = await call(args);
      assert.ok(!q.isError, text(q));
      const p = q.structuredContent.payment;
      const tx = chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
      return { p, pricing: q.structuredContent.pricing, record: () => ledger.getQuote(p.paymentId),
        pay: () => call({ ...args, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER }) };
    },
    /** The catalog changes at NanoGPT, and this server's cached copy is refreshed. */
    async moveCatalog(kind, entries) {
      nano.catalogs[kind] = entries;
      await fetchCatalogs([kind], { baseUrl, fetch: nano.fetch, maxAgeMs: 0 });
    },
  };
}

const text = (r) => r.content.map((c) => c.text || "").join("\n");
const sumCost = (bodies, cost) => bodies.reduce((a, b) => a + cost(b), 0);

function assertSettledWithin(w, p, r, label) {
  assert.equal(r.isError, undefined, `${label}: ${text(r)}`);
  assert.equal(r.structuredContent.receipt.outcome, "succeeded", `${label}: ${text(r)}`);
  const settled = w.ledger.getQuote(p.paymentId).settlement;
  assert.equal(BigInt(settled.chargedYocto) + BigInt(settled.refundYocto), BigInt(p.amountYocto), `${label}: never more than the deposit`);
}

function assertFullRefund(r, p, label) {
  assert.equal(r.isError, true, `${label}: ${text(r)}`);
  const { outcome, charged, refund } = r.structuredContent.receipt;
  assert.equal(outcome, "run_failed", label);
  assert.equal(charged.yocto, "0", label);
  assert.equal(refund.yocto, p.amountYocto, label);
}

const VIDEO_ARGS = { graph: { v: 1, nodes: [
  // Leaves duration and resolution to the model: binding writes in the catalog's defaults.
  { id: "a", type: "tvideo", name: "Wide", fields: { model: PRUNA, prompt: "a boat at dawn" } },
  // 3 s is below the model's 5 s minimum: binding clamps it to 5.
  { id: "b", type: "tvideo", name: "Close", fields: { model: FLUX, prompt: "a gull lands", duration: "3" } },
], links: [] }, inputs: {} };

const MUSIC_ARGS = { graph: { v: 1, nodes: [
  // No duration: binding writes 30 s clamped into the model's range.
  { id: "m1", type: "music", name: "Theme", fields: { model: MUSIC, prompt: "slow lofi piano" } },
  // 40 s is above the model's 20 s maximum: binding clamps it.
  { id: "m2", type: "music", name: "Outro", fields: { model: MUSIC, prompt: "fading strings", duration: "40" } },
], links: [] }, inputs: {} };

for (const wallet of [false, true]) {
  const mode = wallet ? "Nano wallet" : "API key";

  test(`${mode}: a video quote runs at its quoted duration and resolution after the catalog's defaults and range move`, { timeout: 120_000 }, async () => {
    const w = await world({ catalogs: { video: videoCatalog() }, wallet });
    const first = await w.quote(VIDEO_ARGS);
    // The quote keeps what binding wrote in: the defaults, and the clamped duration with only a digest of the 3 the caller set.
    const stored = first.record().catalogDefaults;
    assert.equal(stored.length, 2);
    assert.deepEqual(stored[0], [0, { duration: "5", resolution: "720p" }]);
    assert.deepEqual(stored[1].slice(0, 2), [1, { duration: "5", resolution: "720p" }]);
    assert.equal(typeof stored[1][2].duration, "string");
    // A second quote for the same call, to pay with its catalog defaults removed (below).
    const second = await w.quote(VIDEO_ARGS);

    // NanoGPT changes the defaults (6 s at 1080p) and lowers the clamped model's minimum to 4 s.
    await w.moveCatalog("video", videoCatalog({ duration: "6", resolution: "1080p", fluxMin: 4 }));
    // A new quote binds today's catalog: so the catalog change really does change the graph binding writes.
    const today = await w.quote(VIDEO_ARGS);
    assert.deepEqual(today.record().catalogDefaults.map((e) => e.slice(0, 2)),
      [[0, { duration: "6", resolution: "1080p" }], [1, { duration: "4", resolution: "720p" }]]);

    // The paid quote runs exactly the graph it priced, at its quoted terms.
    const r = await first.pay();
    assertSettledWithin(w, first.p, r, mode);
    assert.equal(w.nano.videos.length, 2, `${mode}: both clips ran`);
    assert.equal(w.nano.invoices(), wallet ? 2 : 0, `${mode}: ${wallet ? "each clip paid from the Nano wallet" : "no wallet invoice"}`);
    const sent = Object.fromEntries(w.nano.videos.map((b) => [b.model, b]));
    assert.equal(sent[PRUNA].duration, "5");
    assert.equal(sent[PRUNA].resolution, "720p");
    assert.equal(String(sent[FLUX].duration), "5");
    assert.equal(sent[FLUX].resolution, "720p");
    const cost = sumCost(w.nano.videos, (b) => Number(b.duration) * (b.model === PRUNA ? 0.025 : 0.12));
    assert.ok(cost <= Number(first.pricing.estimatedCost.usd) + 1e-9, `${mode}: provider cost ${cost} within the quoted estimate`);

    // The stored values are what make it so: without them the bound graph is today's, not the quoted one.
    w.ledger.updateQuote(second.p.paymentId, { catalogDefaults: undefined });
    const stripped = await second.pay();
    assertFullRefund(stripped, second.p, `${mode} without catalogDefaults`);
    assert.match(text(stripped), /not the workflow this quote priced/);
    assert.equal(w.nano.videos.length, 2, `${mode}: nothing more ran`);
  });

  test(`${mode}: a music quote runs at its quoted (clamped) durations after the model's range widens`, async () => {
    const w = await world({ catalogs: { audio: musicCatalog({ min: 5, max: 20 }) }, wallet });
    const paid = await w.quote(MUSIC_ARGS);
    const stored = paid.record().catalogDefaults;
    assert.equal(stored.length, 2);
    assert.deepEqual(stored[0], [0, { duration: 20 }]);
    assert.deepEqual(stored[1].slice(0, 2), [1, { duration: 20 }]);

    await w.moveCatalog("audio", musicCatalog({ min: 5, max: 300 }));
    const today = await w.quote(MUSIC_ARGS);
    // Today the 30 s default and the caller's own 40 s are both in range, so binding writes 30 and leaves 40 as set.
    assert.deepEqual(today.record().catalogDefaults.map((e) => e.slice(0, 2)), [[0, { duration: 30 }]]);

    const r = await paid.pay();
    assertSettledWithin(w, paid.p, r, mode);
    assert.deepEqual(w.nano.audios.map((b) => Number(b.duration)), [20, 20], `${mode}: the quoted durations were sent`);
    assert.equal(w.nano.invoices(), wallet ? 2 : 0);
  });

  test(`${mode}: when the quoted value can no longer be sent (outside the model's new range), nothing runs and the deposit is refunded in full`, async () => {
    const w = await world({ catalogs: { audio: musicCatalog({ min: 5, max: 20 }) }, wallet });
    const paid = await w.quote(MUSIC_ARGS);
    // The model now takes 25-300 s: the quoted 20 s would be sent as 25, which is not the graph quoted.
    await w.moveCatalog("audio", musicCatalog({ min: 25, max: 300 }));
    const r = await paid.pay();
    assertFullRefund(r, paid.p, mode);
    assert.match(text(r), /not the workflow this quote priced/);
    assert.equal(w.nano.audios.length, 0, `${mode}: no model work`);
  });
}
