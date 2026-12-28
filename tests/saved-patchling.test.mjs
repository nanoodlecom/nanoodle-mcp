// Real registry and legacy checkout paths with simulated chains and
// scripted model replies. No provider, money or live wallet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadTools } from "../src/tools.mjs";
import { createChargeGate } from "../src/gate.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock, nanusdAddressForSecret, resolveWalletKey } from "../src/nanusd/wallet.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";
import { graph, chat, diff, replies } from "./fixtures/patchling.mjs";

const short = { Result: "go" };
const long = { Result: "x".repeat(19_000) };
const call = (name, args = short) => ({ name, arguments: args });
let sequence = 0;

async function setup(t, wallet = false) {
  const dir = await mkdtemp(join(tmpdir(), "saved-patchling-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, g] of Object.entries({
    orbit: graph("motiondirector"),
    morph: graph("motiondirector", { target: "particlemorph", plan: "{}" }),
    ink: graph("motiondirector", { target: "inktransition", plan: "{}" }),
    blank: graph("motiondirector", { target: "" }),
    malformed: graph("motiondirector", { target: null }),
    // Covers the long input's model cost but leaves too little for the fee.
    pin: { ...graph("motiondirector"), x402: { usd: 0.17 } },
    high: { ...graph("motiondirector"), x402: { usd: 3 } },
    unknown: graph("motiondirector", { model: "missing" }),
    game: graph("game"), draw: graph("draw2d"), build: graph("build3d"),
  })) await writeFile(join(dir, name + ".json"), JSON.stringify(g));
  const state = { rate: 4, sends: 0, calls: [], answers: [], requests: [] };
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init?.method === "POST") {
      state.sends++;
      const content = state.answers.shift();
      if (!content) throw Error("unexpected model request");
      state.requests.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content } }], cost: 0.0001 });
    }
    return Response.json({ data: chat.map(m => ({ ...m, pricing: { ...m.pricing, prompt: state.rate, completion: state.rate } })) });
  });
  // Catalogs are shared by origin. Price changes in one case stay there.
  const baseUrl = "http://127.0.0.1:" + (9010 + ++sequence);
  const registry = await loadTools({ dirs: [dir], remote: true, hosted: true, apiKey: "test", baseUrl, outDir: dir, log() {} });
  const run = registry.callTool;
  registry.callTool = (params, ctx) => { state.calls.push(ctx); return run(params, ctx); };
  const funding = wallet ? { run: (_budget, start) => start(), pair: () => ({ usdNano: 1_000_000_000n, raw: 10n ** 30n }) } : null;
  const blocks = {};
  const gate = createChargeGate({
    address: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
    usd: 0.01, xnoUsd: 1, publicBase: "http://pay.test", pollMs: 10, waitMs: 500,
    validate: params => registry.prepareCall(params), fundRun: funding?.run,
    ops: {
      rpc: async ({ action }) => {
        if (action === "receivable") return { blocks };
        if (action === "account_history") return { history: [] };
        throw Error("unexpected RPC");
      },
      transfer: async () => "F".repeat(64),
    },
  });
  t.after(() => gate.stop());
  const nano = gate.wrapRegistry(registry);
  const mock = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const stateDir = await recordedDoorState(mock);
  const door = await createNanusdDoor({ registry, transport: mock.transport, stateDir, funding, sweepMs: 0,
    config: { enabled: true, seed: "11".repeat(32), openingDepositUsd: "0.01", publicUrl: "https://nanusd.test" } });
  assert.equal(door.active, true, door.reason);
  t.after(async () => { door.close(); await rm(stateDir, { recursive: true, force: true }); });
  const rails = [
    {
      run: nano.callTool,
      quote: async params => {
        const q = (await nano.callTool(params)).structuredContent.x402;
        return { id: q.paymentId, usd: q.amountUsd, pay: () => {
          blocks["A".repeat(64)] = { amount: q.amountRaw, source: "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3" };
        } };
      },
    },
    {
      run: door.wrapped.callTool,
      quote: async params => {
        const id = (await door.wrapped.callTool(params)).structuredContent.payment.paymentId;
        const q = door.gate.quote(id);
        return { id, usd: Number(q.estimateUsd), pay: async () => {
          const from = nanusdAddressForSecret(resolveWalletKey({ seed: "22".repeat(32) }));
          mock.injectSend({ hash: "B".repeat(64), from, to: q.merchant, amountRaw: q.depositAtomic });
          await door.gate.detectPayments();
        } };
      },
    },
  ];
  return { state, rails, registry };
}

test("saved Nano and NanoUSD quotes check sandbox, arguments, model caps and deposit pins before issuing a quote", async t => {
  const old = process.env.NANOODLE_CHROME_NO_SANDBOX;
  t.after(() => { if (old == null) delete process.env.NANOODLE_CHROME_NO_SANDBOX; else process.env.NANOODLE_CHROME_NO_SANDBOX = old; });
  process.env.NANOODLE_CHROME_NO_SANDBOX = "1";
  const { state, rails, registry } = await setup(t);
  // Hosted registries reject bad targets while loading, before either rail can quote them.
  for (const name of ["blank", "malformed"]) {
    const failure = registry.failures.find(f => f.file === name + ".json");
    assert.match(failure?.reason, /Choose Animate 2D.*fields\.target/);
    assert.ok(!registry.listTools().some(tool => tool.name === name));
  }
  for (const rail of rails) {
    for (const name of ["game", "draw", "build"]) await assert.rejects(rail.run(call(name)), /sandboxed Chromium/);
    await assert.rejects(rail.run(call("orbit", { bad: "input" })), /unknown input/);
    await assert.rejects(rail.run(call("unknown")), /cannot price|not in|unavailable/i);
    for (const name of ["blank", "malformed"]) await assert.rejects(rail.run(call(name)), /unknown tool/i);
    await assert.rejects(rail.run(call("high")), /deposit limit/);
    assert.equal((await rail.quote(call("pin"))).usd, 0.17);
    await assert.rejects(rail.run(call("pin", long)), /configured deposit is too low/);
    const small = await rail.quote(call("orbit")), large = await rail.quote(call("orbit", long));
    assert.ok(small.usd > 0.01 && large.usd > small.usd, "price the actual input, even before the first run");
  }
  assert.equal(state.calls.length, 0);
  assert.equal(state.sends, 0);
});

for (const [name, answer, expected] of [
  ["orbit", replies.motiondirector[0], /"path"\s*:\s*"orbit"/],
  ["morph", diff("motion.json", '  "scatter": 83,', '  "scatter": 55,'), /"scatter"\s*:\s*55/],
  ["ink", diff("motion.json", '  "detail": 74,', '  "detail": 42,'), /"detail"\s*:\s*42/],
]) {
  test(`a saved Motion Director (${name}) runs one priced request and replay uses the saved result`, async t => {
    const { state, rails } = await setup(t);
    for (const [i, rail] of rails.entries()) {
      const q = await rail.quote(call(name));
      await q.pay();
      state.answers.push(answer);
      const paid = call(name, { ...short, _payment_id: q.id });
      const reply = await rail.run(paid);
      assert.ok(!reply.isError, JSON.stringify(reply).slice(0, 500));
      assert.match(reply.content.map(item => item.text).join(" "), expected);
      assert.equal(state.requests[i].max_tokens, 4096);
      const replay = await rail.run(paid);
      assert.ok(!replay.isError);
      assert.match(replay.content.map(item => item.text).join(" "), expected);
      assert.equal(state.sends, i + 1);
    }
  });
}

for (const wallet of [false, true]) {
  test("a saved quote caps later model prices before any request on both rails (" + (wallet ? "wallet" : "API key") + ")", async t => {
    const { state, rails } = await setup(t, wallet);
    const quotes = await Promise.all(rails.map(rail => rail.quote(call("orbit"))));
    state.rate = 9; // $0.184 per run fits $0.20, the total with the fee does not
    for (const [i, rail] of rails.entries()) {
      const q = quotes[i];
      await q.pay();
      const reply = await rail.run(call("orbit", { ...short, _payment_id: q.id }), { savedPatchlingMaxUsd: 10 });
      assert.ok(reply.isError, JSON.stringify(reply).slice(0, 500));
      assert.match(reply.content[0].text, /model estimate exceeds this quote's budget/);
      assert.equal(Number(state.calls[i].savedPatchlingMaxUsd), q.usd);
      assert.equal(state.calls[i].fundedMaxUsd != null, wallet);
      if (wallet) assert.equal(Number(state.calls[i].fundedMaxUsd), q.usd);
    }
    assert.equal(state.sends, 0);
  });
}
