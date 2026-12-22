// Exact-1 terms (src/sale/terms.mjs): the cap, the floor, the request and the
// settlement, as integers, for NEAR and for USDC on NEAR. Property loops are
// seeded and bounded; a failure names its case and compares small values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TERMS, saleEstimate, capNanoOf, exactQuoteMoney, exactRefusals, settleExact, atomicOfNano, usdOfNano, priceRose,
  compactItems, linesOfItems, legacyDepositUsd, EXACT_MIN_DUST, LINE_FIXED, chargeOf, legacyCapAtomic, nanoOfAtomic,
} from "../src/sale/terms.mjs";
import { depositUsdFor, ceilNanoUsd, priceGraph, pricedLines } from "../src/custom-workflow.mjs";
import { depositYocto, DUST_STEP_YOCTO, MIN_REFUND_YOCTO, formatYoctoAsNear } from "../src/near/amount.mjs";
import { usdcDeposit, formatUsdc } from "../src/near/ft.mjs";
import { nearRunFundingBudget } from "../src/funding-liabilities.mjs";
import { parseUsdNano } from "../src/usd.mjs";
import { WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";

const NEAR_364 = { usdNano: 3_640_000_000n, atomic: 10n ** 24n };
const USDC = { usdNano: 1_000_000_000n, atomic: 1_000_000n };
const STEP = DUST_STEP_YOCTO;
const ASSETS = [
  { name: "NEAR", grid: STEP, minTag: 10n * STEP, maxTag: 999n * STEP, minRefund: MIN_REFUND_YOCTO },
  { name: "USDC", grid: 1n, minTag: 1n, maxTag: 999n, minRefund: 1n, pair: USDC },
];

function seeded(seed) {
  let s = seed >>> 0;
  return (n) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return s % n; };
}
const bigRand = (rnd, max) => (BigInt(rnd(2 ** 30)) * BigInt(2 ** 30) + BigInt(rnd(2 ** 30))) % max;

/** The checks every exact-1 sale must pass, at one estimate, rate, tag and actual. */
function checkSale(label, { E, F, pair, asset, tag, actuals }) {
  const m = exactQuoteMoney({ estimateNano: E, fixedNano: F, pair, grid: asset.grid });
  const paid = m.baseAtomic + tag;
  assert.ok(m.capAtomic < paid, `${label}: cap < request`);
  assert.ok(m.floorAtomic <= m.capAtomic, `${label}: floor <= cap`);
  assert.equal(m.baseAtomic % asset.grid, 0n, `${label}: the base is on the grid`);
  assert.ok(m.baseAtomic - m.capAtomic < asset.grid, `${label}: the base rounds the cap up by less than one grid step`);
  // charge(E) is at most one atomic unit above the cap, in the caller's favour.
  const cE = atomicOfNano(E, pair);
  assert.ok(cE + cE / 5n <= m.capAtomic + 1n, `${label}: charge(E) <= cap + 1`);
  let last = -1n;
  for (const M of actuals) {
    for (const kind of ["success", "failed_partial"]) {
      const st = settleExact({ kind, paidAtomic: paid, capAtomic: m.capAtomic, meteredNano: M, pair, minRefundAtomic: asset.minRefund });
      assert.ok(st.chargedAtomic <= m.capAtomic, `${label} ${kind} M=${M}: charged <= cap`);
      assert.equal(st.chargedAtomic + st.refundAtomic, paid, `${label} ${kind} M=${M}: paid = charged + refund`);
      assert.equal(st.foldedAtomic, 0n, `${label} ${kind} M=${M}: nothing folds`);
      assert.ok(st.refundAtomic >= tag, `${label} ${kind} M=${M}: the tag comes back`);
      // Rounding goes against the caller by less than one atomic unit of the exact charge:
      // charged < 1.2 M (or M on failure) at the locked rate, + 1.
      const u = BigInt(pair.usdNano), a = BigInt(pair.atomic);
      if (kind === "success") assert.ok(5n * u * st.chargedAtomic < 6n * M * a + 5n * u, `${label} M=${M}: under one unit above 1.2 M`);
      else assert.ok(u * st.chargedAtomic < M * a + u, `${label} M=${M}: under one unit above M`);
      if (kind === "failed_partial") assert.equal(st.feeAtomic, 0n, `${label}: no fee on failure`);
      if (kind === "success") {
        assert.ok(st.chargedAtomic >= last, `${label}: monotone in M`);
        last = st.chargedAtomic;
      }
    }
  }
  return m;
}

test("exact-1 property loop: NEAR and USDC, random and adversarial estimates, rates, tags and actuals", () => {
  const rnd = seeded(20261215);
  let cases = 0;
  for (const asset of ASSETS) {
    for (let i = 0; i < 1500; i++) {
      // E up to the $2 limit on the cap (capNano <= 2e9 means E <= 1,666,666,666).
      const E = 1n + bigRand(rnd, 1_666_666_666n);
      const F = [0n, E, bigRand(rnd, E + 1n)][rnd(3)];
      const pair = asset.pair ?? { usdNano: BigInt(500_000_000 + rnd(20_000_000_000)), atomic: 10n ** 24n };
      const tag = asset.minTag + bigRand(rnd, asset.maxTag - asset.minTag + 1n) / asset.grid * asset.grid;
      const cap = capNanoOf(E);
      const actuals = [0n, 1n, E / 2n, E - 1n, E, E + 1n, cap - 1n, cap, cap + 1n, 2n * cap, bigRand(rnd, 3n * cap)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      checkSale(`${asset.name} case ${i} E=${E}`, { E, F, pair, asset, tag, actuals });
      cases++;
    }
    // Adversarial estimates: the smallest, around a cent, a fifth's remainders, the $2 edge.
    for (const E of [1n, 2n, 4n, 5n, 6n, 9_999_999n, 10_000_001n, 82_972_000n, 20_929_000n, 1_666_666_665n, 1_666_666_666n]) {
      for (const pair of asset.pair ? [asset.pair] : [NEAR_364, { usdNano: 1n, atomic: 10n ** 24n }, { usdNano: 999_999_999_999n, atomic: 10n ** 24n }]) {
        checkSale(`${asset.name} adversarial E=${E}`, { E, F: E, pair, asset, tag: asset.minTag, actuals: [0n, E, capNanoOf(E), capNanoOf(E) * 10n] });
        checkSale(`${asset.name} adversarial E=${E} F=0`, { E, F: 0n, pair, asset, tag: asset.maxTag, actuals: [0n, E, capNanoOf(E) * 10n] });
        cases += 2;
      }
    }
  }
  assert.ok(cases > 3000, String(cases));
});

test("the charge is never a whole atomic unit above exact arithmetic: rounding the cost up earns no fee of its own", () => {
  // The verifier's cases: the cost rounded up, then 20% of that, overpaid 1.188 and 1.199 units.
  const cases = [[USDC, 1_406_084_010n, 1_687_301n], [USDC, 139_409_007n, 167_291n]];
  for (const [pair, M, expected] of cases) {
    const c = chargeOf(M, pair);
    assert.equal(c.chargedAtomic, expected, `M=${M}`);
    assert.equal(c.costAtomic + c.feeAtomic, c.chargedAtomic);
    assert.ok(c.feeAtomic <= c.costAtomic / 5n, "the fee is never more than 20% of the cost");
  }
  // A seeded sweep: the overpay stays under one unit, and the charge is never above cost + floor(cost/5).
  const rnd = seeded(31337);
  let tighter = 0;
  for (let i = 0; i < 4000; i++) {
    const pair = i % 2 ? USDC : { usdNano: BigInt(1 + rnd(20_000_000_000)), atomic: 10n ** 24n };
    const M = bigRand(rnd, 2_000_000_000n);
    const c = chargeOf(M, pair), cost = atomicOfNano(M, pair);
    assert.equal(c.costAtomic, cost);
    assert.ok(c.chargedAtomic <= cost + cost / 5n, `case ${i}`);
    assert.ok(5n * pair.usdNano * c.chargedAtomic < 6n * M * pair.atomic + 5n * pair.usdNano, `case ${i}: under one unit above 1.2 M`);
    if (c.chargedAtomic < cost + cost / 5n) tighter++;
  }
  assert.ok(tighter > 0, "some charges are lowered by the exact bound");
});

test("a fixed-price graph sends exactly its price + 20% and gets back only the tag and the grid's remainder", () => {
  const rnd = seeded(7);
  for (const asset of ASSETS) {
    for (let i = 0; i < 1000; i++) {
      const E = 1n + bigRand(rnd, 1_666_666_666n);
      const pair = asset.pair ?? { usdNano: BigInt(1 + rnd(20_000_000_000)), atomic: 10n ** 24n };
      const tag = asset.minTag;
      const m = exactQuoteMoney({ estimateNano: E, fixedNano: E, pair, grid: asset.grid });
      const paid = m.baseAtomic + tag;
      const st = settleExact({ paidAtomic: paid, capAtomic: m.capAtomic, meteredNano: E, pair, minRefundAtomic: asset.minRefund });
      assert.equal(st.chargedAtomic, m.capAtomic, `${asset.name} case ${i}: charged = the price + 20%`);
      assert.equal(st.refundAtomic, tag + (m.baseAtomic - m.capAtomic), `${asset.name} case ${i}: refund = tag + grid remainder`);
      assert.equal(m.floorAtomic, m.capAtomic, `${asset.name} case ${i}: the least is the most`);
      if (asset.name === "USDC") assert.equal(st.refundAtomic, tag, `case ${i}: USDC gets back exactly the tag`);
    }
  }
});

test("the dollar figures a quote states are never above what is charged: \"at least\" and \"exactly\" (S3 repair 2)", () => {
  const rnd = seeded(11);
  const worth = (atomic, pair) => nanoOfAtomic(atomic, pair, "ceil");
  for (const asset of ASSETS) {
    for (let i = 0; i < 1000; i++) {
      // Small figures too: a fixed price of a few micro-dollars is where the fee's rounding down shows.
      const F = 1n + bigRand(rnd, i % 2 ? 5_000n : 1_666_666_666n);
      const pair = asset.pair ?? { usdNano: BigInt(1 + rnd(20_000_000_000)), atomic: 10n ** 24n };
      const mix = exactQuoteMoney({ estimateNano: F + 5_000_000n, fixedNano: F, pair, grid: asset.grid });
      const least = settleExact({ paidAtomic: mix.baseAtomic + asset.minTag, capAtomic: mix.capAtomic, meteredNano: F, pair, minRefundAtomic: asset.minRefund });
      assert.ok(mix.floorUsdNano <= worth(least.chargedAtomic, pair), `${asset.name} case ${i}: "at least" is not above the least charge`);
      assert.ok(mix.floorUsdNano <= F + F / 5n, `${asset.name} case ${i}: never above F + 20%`);
      const fixed = exactQuoteMoney({ estimateNano: F, fixedNano: F, pair, grid: asset.grid });
      const st = settleExact({ paidAtomic: fixed.baseAtomic + asset.minTag, capAtomic: fixed.capAtomic, meteredNano: F, pair, minRefundAtomic: asset.minRefund });
      // "exactly" is the figure the receipt states for the charge: its worth to the nearest nano-dollar.
      assert.equal(fixed.fixedUsdNano, nanoOfAtomic(st.chargedAtomic, pair), `${asset.name} case ${i}: "exactly" is the charge`);
      // F + 20%, or the least charge when the fee's rounding down puts it lower.
      if (asset.name === "USDC") assert.equal(mix.floorUsdNano, [F + F / 5n, worth(least.chargedAtomic, pair)].reduce((a, b) => (a < b ? a : b)), `case ${i}: USDC`);
    }
  }
  // The example: one micro-USDC of fixed price is charged one micro-USDC (the fee rounds down to nothing), and said so.
  const one = exactQuoteMoney({ estimateNano: 1_000n, fixedNano: 1_000n, pair: USDC });
  assert.deepEqual([one.capAtomic, one.fixedUsdNano, one.floorUsdNano], [1n, 1_000n, 1_000n]);
  assert.equal(usdOfNano(capNanoOf(1_000n)), "0.0000012", "the formula's figure, which is not what is charged");
  // NEAR's yoctoNEAR is far below a nano-dollar: the least is the formula's figure.
  const g = exactQuoteMoney({ estimateNano: 82_972_000n, fixedNano: 9_000_000n, pair: NEAR_364, grid: STEP });
  assert.equal(g.floorUsdNano, 10_800_000n);
});

test("worked examples G1-G3 at $3.64 match design/final-formula.out.txt", () => {
  const near = (y) => formatYoctoAsNear(y), usdc = (a) => formatUsdc(a);
  const rows = [
    // name, E, M range, NEAR request, NEAR cap, charged lo..hi, USDC request, USDC cap, cap USD
    ["G1 sonnet", 20_928_000n, [360_000n, 360_000n], "0.007037", "0.00689934065934065934066", ["0.000118681318681318681318", "0.000118681318681318681318"], "0.025251", "0.025114", "0.0251136"],
    ["G1 glm", 623_200n, [12_000n, 12_000n], "0.000343", "0.00020545054945054945055", ["0.000003956043956043956044", "0.000003956043956043956044"], "0.000885", "0.000748", "0.00074784"],
    ["G2 sonnet", 82_972_000n, [11_000_000n, 17_200_000n], "0.027491", "0.027353406593406593406594", ["0.003626373626373626373626", "0.005670329670329670329671"], "0.099704", "0.099567", "0.0995664"],
  ];
  for (const [name, E, [lo, hi], nearReq, nearCap, [chLo, chHi], usdcReq, usdcCap, capUsd] of rows) {
    const n = exactQuoteMoney({ estimateNano: E, fixedNano: 0n, pair: NEAR_364, grid: STEP });
    const req = n.baseAtomic + 137n * STEP;
    assert.equal(near(req), nearReq, `${name} NEAR request`);
    assert.equal(near(n.capAtomic), nearCap, `${name} NEAR cap`);
    assert.equal(usdOfNano(n.capNano), capUsd, `${name} cap USD`);
    const at = (M) => settleExact({ paidAtomic: req, capAtomic: n.capAtomic, meteredNano: M, pair: NEAR_364 });
    assert.equal(near(at(lo).chargedAtomic), chLo, `${name} charged at the low actual`);
    assert.equal(near(at(hi).chargedAtomic), chHi, `${name} charged at the high actual`);
    const u = exactQuoteMoney({ estimateNano: E, fixedNano: 0n, pair: USDC, grid: 1n });
    assert.equal(usdc(u.baseAtomic + 137n), usdcReq, `${name} USDC request`);
    assert.equal(usdc(u.capAtomic), usdcCap, `${name} USDC cap`);
  }
  // G1 sonnet refund at its actual (design: 0.006918318681318681318682).
  const g1 = exactQuoteMoney({ estimateNano: 20_928_000n, pair: NEAR_364, grid: STEP });
  assert.equal(near(settleExact({ paidAtomic: g1.baseAtomic + 137n * STEP, capAtomic: g1.capAtomic, meteredNano: 360_000n, pair: NEAR_364 }).refundAtomic), "0.006918318681318681318682");
  // G3: one fixed-price video at $0.25 is charged its cap, and the tag and remainder come back.
  const g3 = exactQuoteMoney({ estimateNano: 250_000_000n, fixedNano: 250_000_000n, pair: NEAR_364, grid: STEP });
  const g3req = g3.baseAtomic + 137n * STEP;
  assert.equal(near(g3req), "0.082555");
  assert.equal(near(g3.capAtomic), "0.082417582417582417582418");
  const g3s = settleExact({ paidAtomic: g3req, capAtomic: g3.capAtomic, meteredNano: 250_000_000n, pair: NEAR_364 });
  assert.equal(near(g3s.chargedAtomic), "0.082417582417582417582418");
  assert.equal(near(g3s.refundAtomic), "0.000137417582417582417582");
  const g3u = exactQuoteMoney({ estimateNano: 250_000_000n, fixedNano: 250_000_000n, pair: USDC });
  assert.equal(usdc(g3u.baseAtomic + 137n), "0.300137");
  assert.equal(usdc(g3u.capAtomic), "0.3");
});

test("I6: the creator budget always covers E, also for USDC E = 82,972,000 and 20,929,000 nano, through nearRunFundingBudget", () => {
  const author = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
  const rnd = seeded(66);
  const estimates = [82_972_000n, 20_929_000n, 1n, 5n, 6n, 1_666_666_666n, ...Array.from({ length: 400 }, () => 1n + bigRand(rnd, 1_666_666_666n))];
  for (const E of estimates) {
    const capNano = capNanoOf(E);
    assert.ok(capNano * 5n / 6n >= E, `E=${E}: floor(5 cap / 6) >= E`);
    for (const [asset, rate] of [["usdc", { usdNano: "1000000000", yocto: "1000000", xnoUsd: "0.95" }], ["near", { usdNano: "3640000000", yocto: String(10n ** 24n), xnoUsd: "0.95" }]]) {
      const q = { id: `i6-${E}`, depositUsd: usdOfNano(capNano), rate, paidYocto: null, ...(asset === "usdc" && { asset }) };
      const withCreator = nearRunFundingBudget({ ...q, author }, { providerUsesWallet: true });
      assert.ok(parseUsdNano(withCreator.maxUsd) >= E, `E=${E} ${asset}: the creator budget ${withCreator.maxUsd} covers E`);
      const alone = nearRunFundingBudget({ ...q, author: null }, { providerUsesWallet: true });
      assert.equal(parseUsdNano(alone.maxUsd), capNano, `E=${E} ${asset}: without a creator the provider may draw up to the cap`);
    }
  }
});

test("refusals: nothing to sell, and a cap above the server's limit; the estimate is never lowered to fit", () => {
  assert.deepEqual(exactRefusals({ estimateNano: 0n, maxDepositUsd: 2 }).map((r) => r.code), ["NOTHING_TO_SELL"]);
  // capNano = E + ceil(E/5): E = 1,666,666,666 gives exactly $2; one more nano is over.
  assert.equal(capNanoOf(1_666_666_666n), 2_000_000_000n);
  assert.deepEqual(exactRefusals({ estimateNano: 1_666_666_666n, maxDepositUsd: 2 }), []);
  const over = exactRefusals({ estimateNano: 1_666_666_667n, maxDepositUsd: 2 });
  assert.deepEqual(over.map((r) => r.code), ["PRICE_TOO_HIGH"]);
  assert.match(over[0].message, /\$2\.000000001 with the 20% service fee, is above this server's limit of \$2;/);
  assert.deepEqual(exactRefusals({ estimateNano: 10n ** 12n, maxDepositUsd: Infinity }), []);
  assert.throws(() => exactQuoteMoney({ estimateNano: 0n, pair: USDC }), /E > 0/);
});

test("E is summed in one place from priced lines; lines round up to the nano-dollar, float noise excepted", () => {
  assert.equal(ceilNanoUsd(0.020928), 20_928_000n);
  assert.equal(ceilNanoUsd(0.1 + 0.2), 300_000_000n, "a float a hair above a whole nano-dollar is that nano-dollar");
  assert.equal(ceilNanoUsd(0.0000000011), 2n, "a real fraction of a nano-dollar rounds up");
  assert.equal(ceilNanoUsd(0), 0n);
  assert.equal(ceilNanoUsd(-1), null);
  assert.equal(ceilNanoUsd(Infinity), null);
  assert.deepEqual(saleEstimate({ lines: [{ usdNano: 5n, fixed: true }, { usdNano: 7n, fixed: false }] }), { estimateNano: 12n, fixedNano: 5n });
  assert.deepEqual(saleEstimate({ lines: [{ usdNano: 5n, fixed: true }], skippable: true }), { estimateNano: 5n, fixedNano: 0n }, "a skippable step promises no least charge");
  assert.throws(() => saleEstimate({ lines: [{ usdNano: 1.5 }] }), /bigint/);
  // priceGraph's lines: the worked example's llm (bills by tokens) and image (a fixed tier).
  const graph = { v: 1, nodes: [
    { id: "n1", type: "text", name: "Idea", fields: { text: "x" } },
    { id: "n2", type: "llm", fields: { model: "z-ai/glm-5.3-flash", maxTokens: 400 } },
    { id: "n3", type: "image", fields: { model: "blackforestlabs/flux-3/klein/text-to-image", size: "1024x1024" } },
  ], links: [{ from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } }, { from: { node: "n2", port: "text" }, to: { node: "n3", port: "prompt" } }] };
  const pricing = priceGraph(graph, WORKED_CATALOGS);
  const priced = pricedLines(pricing);
  assert.equal(priced.lines.length, pricing.items.length);
  assert.deepEqual(priced.lines.map((l) => [l.nodeId, l.fixed]), [["n2", false], ["n3", true]]);
  assert.equal(priced.lines[1].usdNano, 9_000_000n);
  assert.equal(priced.lines[0].usdNano, ceilNanoUsd(pricing.items[0].usd));
  assert.equal(JSON.stringify(Object.keys(pricing)).includes("lines"), false, "the pricing object itself is unchanged");
  assert.equal(pricedLines({}), null);
  // A record keeps the lines compactly and reads them back.
  const items = compactItems(priced.lines);
  assert.deepEqual(items[1], ["n3", "9000000", LINE_FIXED]);
  assert.deepEqual(linesOfItems(items), priced.lines.map(({ nodeId, usdNano, fixed }) => ({ nodeId, usdNano, fixed })));
  assert.equal(linesOfItems([["n", "1.5", 0]]), null);
  assert.equal(linesOfItems("x"), null);
});

test("PRICE_ROSE, exact decimals, the legacy deposit under its terms' name", () => {
  assert.equal(priceRose(83n, 82n), true);
  assert.equal(priceRose(82n, 82n), false);
  assert.equal(priceRose(81n, 82n), false);
  assert.equal(usdOfNano(99_566_400n), "0.0995664");
  assert.equal(usdOfNano(2_000_000_000n), "2");
  assert.equal(usdOfNano(1n), "0.000000001");
  assert.equal(legacyDepositUsd, depositUsdFor);
  assert.equal(TERMS.EXACT, "exact-1");
});

test("the author is paid the fee collected, never cost or change, and nothing on failure", () => {
  const author = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
  const m = exactQuoteMoney({ estimateNano: 82_972_000n, pair: NEAR_364, grid: STEP });
  const paid = m.baseAtomic + 137n * STEP;
  const ok = settleExact({ paidAtomic: paid, capAtomic: m.capAtomic, meteredNano: 11_000_000n, pair: NEAR_364, author, xnoUsd: "0.95" });
  assert.ok(ok.authorPayoutRaw > 0n);
  // The fee in yocto, at the locked rates, in raw XNO: fee * usdNano * 1e30 / (1e24 * xnoUsdNano).
  assert.equal(ok.authorPayoutRaw, ok.feeAtomic * 3_640_000_000n * 10n ** 30n / (10n ** 24n * 950_000_000n));
  const capped = settleExact({ paidAtomic: paid, capAtomic: m.capAtomic, meteredNano: 10n ** 9n, pair: NEAR_364, author, xnoUsd: "0.95" });
  assert.equal(capped.capped, true);
  assert.equal(capped.authorPayoutRaw, 0n, "a charge capped below the cost leaves no fee to pay out");
  const failed = settleExact({ kind: "failed_partial", paidAtomic: paid, capAtomic: m.capAtomic, meteredNano: 11_000_000n, pair: NEAR_364, author, xnoUsd: "0.95" });
  assert.equal(failed.authorPayoutRaw, 0n);
  assert.throws(() => settleExact({ kind: "refunded", paidAtomic: 1n, capAtomic: 1n, meteredNano: 0n, pair: USDC }), /unknown/);
});

test("deposit amounts: exact-1 NEAR tags start at 10 steps on the cap's base; USDC tags at 1 micro; the defaults are unchanged", () => {
  const rate = { usdNano: 3_640_000_000n, yocto: 10n ** 24n };
  const m = exactQuoteMoney({ estimateNano: 82_972_000n, pair: NEAR_364, grid: STEP });
  const lows = [];
  const lowest = () => 1; // a generator that always picks the lowest slot it is offered
  const amount = depositYocto("0.0995664", rate, () => false, (min) => { lows.push(min); return min; }, { minDust: EXACT_MIN_DUST, baseYocto: m.baseAtomic });
  assert.equal(amount, m.baseAtomic + 10n * STEP);
  assert.deepEqual(lows, [10]);
  // Every slot from 10 to 999 is used before giving up; below 10 never.
  const taken = new Set();
  for (let k = 10; k <= 999; k++) taken.add(m.baseAtomic + BigInt(k) * STEP);
  assert.throws(() => depositYocto("0.0995664", rate, (y) => taken.has(y), lowest, { minDust: EXACT_MIN_DUST, baseYocto: m.baseAtomic }), /every deposit amount/);
  assert.throws(() => depositYocto("1", rate, () => false, lowest, { minDust: 0 }), /minDust/);
  assert.throws(() => depositYocto("1", rate, () => false, lowest, { baseYocto: 5n }), /baseYocto/);
  // Deposit-1 (no options): the base from the USD deposit and dust from 1 step, as before.
  assert.equal(depositYocto("0.03", rate, () => false, () => 137), 8_242_000_000_000_000_000_000n + 137n * STEP);
  const u = exactQuoteMoney({ estimateNano: 82_972_000n, pair: USDC });
  assert.equal(usdcDeposit("0.0995664", () => false, () => 1, { baseAtomic: u.baseAtomic }), u.baseAtomic + 1n);
  assert.equal(usdcDeposit("0.03", () => false, () => 5), 30_005n);
});

test("the exact-1 words: the design's G2 quote, the fixed and mixed sentences, the overrun and limit receipts", async () => {
  const { exactQuoteLines, rateLockedWords, overrunWords, limitWords, ESTIMATE_PHRASE, RUN_FAILED } = await import("../src/sale/words.mjs");
  const g2 = exactQuoteLines({
    header: "NEAR mainnet", unit: "NEAR", amount: "0.027491", payTo: "merchant.near", capUsd: "0.0995664", capAmount: "0.027354",
    estimateUsd: "0.082972", floorUsd: null, allFixed: false, textSteps: true, tag: "0.000137", returnTo: "the account that paid, in NEAR",
    partialOnFailure: true, rateLine: rateLockedWords({ usdPerUnit: "3.64", unit: "NEAR", until: Date.UTC(2026, 11, 15, 12, 30) }),
    smallestUnit: "yoctoNEAR",
  });
  // The design's G2 text, then the sentence that says how its amounts round.
  assert.equal(g2.length, 7);
  // The cost rounds up and the fee down, so the sentence says a charge is within one unit either way (S3 repair 2).
  assert.equal(g2[6], "Dollar amounts convert to NEAR at the locked rate in whole yoctoNEAR: the model cost rounds up and the 20% fee rounds down, so a charge is less than one unit away from its dollar figure; the most in NEAR shown here is rounded up and the least rounded down.");
  assert.deepEqual(g2.slice(0, 6), [
    "PAYMENT REQUIRED (NEAR mainnet). Send exactly 0.027491 NEAR to merchant.near in one transfer.",
    "You pay the model cost this run actually uses plus a 20% service fee, never more than $0.0995664 (0.027354 NEAR): the most these models can cost for this graph, $0.082972, plus 20%. Text steps bill by the tokens they actually use, so most runs cost much less; a lower maxTokens lowers this amount.",
    "The last 0.000137 NEAR only identifies your payment and always comes back. Everything you are not charged returns to the account that paid, in NEAR, right after the run.",
    "If the run fails after some steps ran, you pay only those steps' model cost, with no service fee, and you receive what they produced. A failed step costs you what the provider billed us for it; if it was paid for or accepted but no price was stated, our own estimate; otherwise nothing. If no step cost anything, everything comes back.",
    "If the run finishes but a file it paid for cannot be collected, or a step it paid for fails, you pay only the model cost, with no service fee, and you receive the rest of the result.",
    "Rate locked at $3.64 per NEAR until 12:30 UTC.",
  ]);
  // Until partial settlement lands (S4), an exact-1 failure is refunded in full, and the quote says so.
  const now = exactQuoteLines({ header: "NEAR mainnet", unit: "NEAR", amount: "1", payTo: "m.near", capUsd: "0.3", capAmount: "0.082418", estimateUsd: "0.25",
    floorUsd: null, allFixed: true, textSteps: false, tag: "0.000137", returnTo: "the account that paid, in NEAR", partialOnFailure: false, rateLine: null,
    smallestUnit: "yoctoNEAR" });
  // The NEAR figure is the charge rounded up for display, so it is "about"; the dollar price is exact.
  assert.equal(now[1], "This graph has fixed prices only: if it succeeds with every file collected you pay exactly $0.3 (about 0.082418 NEAR).");
  assert.equal(now[3], "If the run fails, everything you sent comes back.");
  assert.equal(now.length, 6);
  assert.match(now[5], /^Dollar amounts convert to NEAR at the locked rate in whole yoctoNEAR: the model cost rounds up and the 20% fee rounds down,/);
  // The fixed price in dollars, when the caller gives it, is what the amount charged is worth (exactQuoteMoney fixedUsdNano).
  const worth = exactQuoteLines({ header: "USDC on NEAR mainnet", unit: "USDC", amount: "0.000138", payTo: "m.near", capUsd: "0.0000012", capAmount: "0.000001",
    capAmountExact: true, fixedUsd: "0.000001", estimateUsd: "0.000001", floorUsd: null, allFixed: true, textSteps: false, tag: "0.000137", returnTo: "x",
    partialOnFailure: false, rateLine: null, smallestUnit: "micro-USDC (0.000001 USDC)" });
  assert.equal(worth[1], "This graph has fixed prices only: if it succeeds with every file collected you pay exactly $0.000001 (0.000001 USDC).");
  const usdcFixed = exactQuoteLines({ header: "USDC on NEAR mainnet", unit: "USDC", amount: "0.300137", payTo: "m.near", capUsd: "0.3", capAmount: "0.3",
    capAmountExact: true, estimateUsd: "0.25", floorUsd: null, allFixed: true, textSteps: false, tag: "0.000137", returnTo: "x", partialOnFailure: false,
    rateLine: null, smallestUnit: "micro-USDC (0.000001 USDC)" });
  assert.equal(usdcFixed[1], "This graph has fixed prices only: if it succeeds with every file collected you pay exactly $0.3 (0.3 USDC).");
  // With a swap margin the rate line names the rate the amounts use.
  assert.equal(rateLockedWords({ usdPerUnit: "3.64", unit: "NEAR", until: Date.UTC(2026, 11, 15, 12, 30), margin: "; swap margin 5%: NEAR amounts use 1 NEAR = $3.466666667" }),
    "Rate locked at $3.64 per NEAR until 12:30 UTC; swap margin 5%: NEAR amounts use 1 NEAR = $3.466666667.");
  const mixed = exactQuoteLines({ header: "NEAR mainnet", unit: "NEAR", amount: "1", payTo: "m.near", capUsd: "0.3251", capAmount: "0.089313", estimateUsd: "0.270916",
    floorUsd: "0.3", floorAmount: "0.082417", allFixed: false, textSteps: true, tag: "0.000137", returnTo: "x", partialOnFailure: false, rateLine: null });
  assert.ok(mixed[1].endsWith("When every file is collected you will pay at least $0.3 (0.082417 NEAR, its fixed-price steps plus 20%) and at most $0.3251; text steps add only the tokens they use."), mixed[1]);
  assert.equal(overrunWords({ modelUsd: "0.014", estimateUsd: "0.013", chargedUsd: "0.0156", capped: true }),
    "These models cost $0.014, more than the $0.013 we quoted as their most. That is our estimate's error: you pay $0.0156, the most this quote allows, and we cover the rest.");
  assert.equal(limitWords({ stepName: "Upscale", limitUsd: "0.0996", paidUsd: "0.0812" }),
    "We stopped this run before \"Upscale\" because its model costs reached this quote's limit of $0.0996. Our estimate was too low; that is on us. You pay only the model cost of the steps that finished, $0.0812, with no service fee, and you receive what they produced. A new quote prices the rest.");
  // Where E came from is said in one place (owner question Q1).
  assert.equal(ESTIMATE_PHRASE, "the most these models can cost for this graph");
  assert.match(RUN_FAILED.PRICE_ROSE, /^Prices rose since your quote, so nothing ran/);
});

test("NANOODLE_SALE_TERMS: unset or empty is exact-1; a refusal repeats the value only when it is a plain word (S4 repair 2)", async () => {
  const { saleTermsSetting } = await import("../src/sale/terms.mjs");
  assert.equal(saleTermsSetting(undefined), "exact-1");
  assert.equal(saleTermsSetting(""), "exact-1");
  assert.equal(saleTermsSetting("exact-1"), "exact-1");
  assert.equal(saleTermsSetting("deposit-1"), "deposit-1");
  // A typo is named, so the operator can see it.
  for (const v of ["exact-2", "EXACT-1", "deposit", "0"]) {
    assert.throws(() => saleTermsSetting(v), { message: `NANOODLE_SALE_TERMS must be "deposit-1" or "exact-1", not ${JSON.stringify(v)}` });
  }
  // Anything else may be a secret from the same env file (a key line, or a key pasted after the value): not repeated.
  for (const [v, secret] of [["NANOGPT_API_KEY=sk-fake-0123456789abcdef", "0123456789abcdef"], ["ed25519:5kCRAxoWBvYu8nZfakefakefake", "5kCRAxoWBvYu8nZ"],
    ["exact-1 # note", "# note"], [" exact-1", "\" exact-1"], ["a".repeat(21), "aaaaaaaaaaaaaaaaaaaaa"]]) {
    let message = "";
    try { saleTermsSetting(v); } catch (e) { message = e.message; }
    assert.match(message, /^NANOODLE_SALE_TERMS must be "deposit-1" or "exact-1"; the value given is neither, and is not repeated here/);
    assert.equal(message.includes(secret), false, "the value is not in the message");
  }
});

test("failed_partial words when the charge is capped: the steps' sum, what the caller pays of it, and a limit line that does not call the cap the model cost (S4 repair 2)", async () => {
  const { partialStepsWords, limitWords, partialFailedWords } = await import("../src/sale/words.mjs");
  const steps = [
    { label: "\"Outline\"", usd: "0.0000313", basis: "r" },
    { label: "\"Essay\"", usd: "0.27333", basis: "r" },
    { label: "\"Polish\"", usd: "0", basis: "s", code: "SPEND_LIMIT_REACHED", limit: true },
  ];
  // Not capped: as before.
  assert.equal(partialStepsWords(steps),
    "The model cost of the steps that ran: \"Outline\" $0.0000313; \"Essay\" $0.27333. \"Polish\" was stopped at this quote's limit before its request was sent, so it costs you nothing.");
  assert.equal(partialStepsWords(steps, { capped: null }), partialStepsWords(steps));
  // Capped: the figures add up to more than the charge, and the sentence says what is paid of them.
  assert.equal(partialStepsWords(steps, { capped: { modelUsd: "0.2733613", chargedUsd: "0.07260828" } }),
    "The model cost of the steps that ran: \"Outline\" $0.0000313; \"Essay\" $0.27333; together $0.2733613, of which you pay only $0.07260828, the most this quote allows. \"Polish\" was stopped at this quote's limit before its request was sent, so it costs you nothing.");
  // One paid step needs no sum; a record whose rate cannot be read has no dollar figure for the charge.
  assert.equal(partialStepsWords(steps.slice(1, 2), { capped: { modelUsd: "0.27333", chargedUsd: null } }),
    "The model cost of the steps that ran: \"Essay\" $0.27333, of which you pay only the most this quote allows.");
  // The limit line, capped: what is paid, named as the most this quote allows, and the model cost beside it.
  assert.equal(limitWords({ step: "\"Polish\"", limitUsd: "0.07260828", paidUsd: "0.07260828", modelUsd: "0.2733613" }),
    "We stopped this run before \"Polish\" because its model costs reached this quote's limit of $0.07260828. Our estimate was too low; that is on us. You pay $0.07260828, the most this quote allows (the steps that ran cost $0.2733613 in models), with no service fee, and you receive what they produced. A new quote prices the rest.");
  // The first line of any other capped failure.
  assert.equal(partialFailedWords({ step: "\"Critic\"", delivered: 1, capped: true }),
    "The run failed at \"Critic\". What the finished steps produced is below. You pay the model cost of the steps that ran, with no service fee, capped at the most this quote allows, and everything else you sent comes back.");
  assert.equal(partialFailedWords({ step: "\"Critic\"", delivered: 1 }),
    "The run failed at \"Critic\". What the finished steps produced is below. You pay only the model cost of the steps that ran, with no service fee, and everything else you sent comes back.");
});

test("a step whose payment this server's wallet could not send is said to cost nothing because of this server, not the provider (S4 repair 2)", async () => {
  const { partialStepsWords } = await import("../src/sale/words.mjs");
  const words = partialStepsWords([{ label: "\"Essay\"", usd: "0.0000162", basis: "r" }, { label: "\"Critic\"", usd: "0", basis: "w", code: "x402" }]);
  assert.equal(words, "The model cost of the steps that ran: \"Essay\" $0.0000162. \"Critic\" could not be paid for by this server, so it costs you nothing.");
  assert.doesNotMatch(words, /failed at the provider/);
  // No invoice of its own left the wallet, for another reason: as before.
  assert.match(partialStepsWords([{ label: "\"Critic\"", usd: "0", basis: "w", code: "timeout" }]), /"Critic" was never paid for, so it costs you nothing\./);
});

test("the words of a workflow whose recipe is not the caller's, a limit refused before paying, and a charge above the quoted bound (S4 close)", async () => {
  const { failureWords, onFailureTerms, exactQuoteLines, partialFailedWords, limitWords, partialOverrunWords, runFailedWords, RUN_FAILED } = await import("../src/sale/words.mjs");
  // Before payment: the caller's own graph keeps its sentence and structured terms; a hosted or saved one gets its own.
  assert.equal(failureWords(), "If the run fails after some steps ran, you pay only those steps' model cost, with no service fee, and you receive what they produced. A failed step costs you what the provider billed us for it; if it was paid for or accepted but no price was stated, our own estimate; otherwise nothing. If no step cost anything, everything comes back.");
  assert.equal(failureWords({ sinksOnly: true }), "If the run fails after some steps ran, you pay only the model cost of the steps that ran, with no service fee, and you receive this workflow's finished outputs, if any; its other steps stay private. You pay that model cost also when no finished output comes back. A failed step costs you what the provider billed us for it; if it was paid for or accepted but no price was stated, our own estimate; otherwise nothing. If no step cost anything, everything comes back.");
  assert.equal(onFailureTerms(), "model cost of the steps that ran, no fee");
  assert.equal(onFailureTerms({ sinksOnly: true }), "model cost of the steps that ran, no fee, also when no finished output is returned");
  const quoteLines = (sinksOnly) => exactQuoteLines({ header: "NEAR testnet", unit: "NEAR", amount: "0.003437", payTo: "m.testnet", capUsd: "0.012", capAmount: "0.0033",
    estimateUsd: "0.01", floorUsd: null, floorAmount: null, allFixed: false, textSteps: true, tag: "0.000137", returnTo: "the account that paid, in NEAR",
    partialOnFailure: true, sinksOnly, rateLine: null, smallestUnit: "yoctoNEAR" }).join("\n");
  assert.ok(quoteLines(true).includes(failureWords({ sinksOnly: true })) && !quoteLines(true).includes(failureWords()));
  assert.ok(quoteLines(false).includes(failureWords()));
  // After a failure: the outputs it returns are named, ten at most.
  assert.equal(partialFailedWords({ step: "\"Critic\"", delivered: 1, sinksOnly: true, outputs: ["\"Poster\""] }),
    "The run failed at \"Critic\". This workflow returns only its finished outputs, and its other steps stay private: you receive \"Poster\", below. You pay only the model cost of the steps that ran, with no service fee, and everything else you sent comes back.");
  assert.match(partialFailedWords({ delivered: 3, sinksOnly: true, outputs: ["\"A\"", "\"B\"", "\"C\""] }), /you receive "A", "B" and "C", below\./);
  const twelve = Array.from({ length: 12 }, (_, i) => `"S${i}"`);
  assert.match(partialFailedWords({ delivered: 12, sinksOnly: true, outputs: twelve }), /you receive "S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9" and 2 more, below\./);
  // No outputs: the model cost is charged all the same, and the words say that nothing came back; deposit-1's words are unchanged.
  assert.equal(partialFailedWords({ step: "\"Critic\"", delivered: 0, sinksOnly: true, outputs: [] }),
    "The run failed at \"Critic\". No finished output of this workflow came back; its steps stay private, and what each one cost is listed below. You pay only the model cost of the steps that ran, with no service fee, and everything else you sent comes back.");
  assert.equal(limitWords({ step: "\"Critic\"", limitUsd: "0.0121", paidUsd: "0.00041", refused: true, outputs: [] }),
    "We stopped this run before \"Critic\": paying for that step would have taken this run's model costs past this quote's limit of $0.0121, so it was not run. Our estimate was too low; that is on us. You pay only the model cost of the steps that finished, $0.00041, with no service fee, and you receive no finished output, because none was made; this workflow's steps stay private. A new quote prices the rest.");
  assert.equal(runFailedWords({ started: true, exact: true }), RUN_FAILED.nothingBilled);
  assert.equal(runFailedWords({ started: true }), RUN_FAILED.incomplete);
  // A limit the run's budget refused before paying: the costs had not reached it.
  assert.equal(limitWords({ step: "\"Critic\"", limitUsd: "0.0121", paidUsd: "0.00041", refused: true }),
    "We stopped this run before \"Critic\": paying for that step would have taken this run's model costs past this quote's limit of $0.0121, so it was not run. Our estimate was too low; that is on us. You pay only the model cost of the steps that finished, $0.00041, with no service fee, and you receive what they produced. A new quote prices the rest.");
  assert.equal(limitWords({ step: "\"Critic\"", limitUsd: "0.0121", paidUsd: "0.00041", outputs: ["\"Poster\""] }),
    "We stopped this run before \"Critic\" because its model costs reached this quote's limit of $0.0121. Our estimate was too low; that is on us. You pay only the model cost of the steps that finished, $0.00041, with no service fee, and you receive this workflow's finished outputs, \"Poster\"; its other steps stay private. A new quote prices the rest.");
  // The steps that ran cost more than the quoted bound: within what the quote allows, or capped.
  assert.equal(partialOverrunWords({ modelUsd: "0.32", estimateUsd: "0.3", capped: false }),
    "The steps that ran cost $0.32 in models, more than the $0.3 we quoted as the most this graph's models can cost. That is our estimate's error, and the charge, their model cost with no service fee, stays within what this quote allows.");
  assert.equal(partialOverrunWords({ modelUsd: "0.32", estimateUsd: "0.075", chargedUsd: "0.09", capped: true }),
    "The steps that ran cost $0.32 in models, more than the $0.075 we quoted as the most this graph's models can cost. That is our estimate's error: you pay $0.09, the most this quote allows, and we cover the rest.");
  assert.equal(partialOverrunWords({ modelUsd: "0.32", estimateUsd: "0.075", chargedUsd: null, capped: true }),
    "The steps that ran cost $0.32 in models, more than the $0.075 we quoted as the most this graph's models can cost. That is our estimate's error: you pay the most this quote allows, and we cover the rest.");
});

test("a limit stop refunded in full is said as the limit, and a provider payment's words split from the deposit-1 refund sentence (S4 close repair 2)", async () => {
  const { limitRefundWords, limitWords } = await import("../src/sale/words.mjs");
  assert.equal(limitRefundWords({ step: "\"Critic\"", limitUsd: "0.0121", refused: true }),
    "We stopped this run before \"Critic\": paying for that step would have taken this run's model costs past this quote's limit of $0.0121, so it was not run. " +
    "Our estimate was too low; that is on us. No step that ran costs you anything, so nothing is charged and everything you sent is being returned. You can try again with a new quote.");
  assert.equal(limitRefundWords({ step: null, limitUsd: "0.0121" }),
    "We stopped this run before its next step because its model costs reached this quote's limit of $0.0121. " +
    "Our estimate was too low; that is on us. No step that ran costs you anything, so nothing is charged and everything you sent is being returned. You can try again with a new quote.");
  // limitWords keeps its sentence, word for word (its why is shared now).
  assert.equal(limitWords({ stepName: "Upscale", limitUsd: "0.0996", paidUsd: "0.0812" }),
    "We stopped this run before \"Upscale\" because its model costs reached this quote's limit of $0.0996. Our estimate was too low; that is on us. You pay only the model cost of the steps that finished, $0.0812, with no service fee, and you receive what they produced. A new quote prices the rest.");
  // providerPaymentFailure: `error` is still `why` and the deposit-1 refund sentence, byte for byte.
  const { providerPaymentFailure } = await import("../src/tools.mjs");
  const e = { result: { errors: [{ nodeId: "b", name: "Critic", code: "x402", message: "x", paymentId: "inv-1", stage: "payment" }], payments: [] } };
  const p = providerPaymentFailure(e);
  assert.equal(p.why, "A model step's payment to the provider did not complete, so the run stopped. That payment is the operator's and needs nothing from you.");
  assert.equal(p.error, "A model step's payment to the provider did not complete, so the run stopped. That payment is the operator's and needs nothing from you. The full deposit is being returned.");
});

test("the Nano rail says a full refund as everything sent (its amount is more than its cap); every other word, and NEAR's, is unchanged", async () => {
  const { everythingSentWords, RUN_FAILED, abandonedWords } = await import("../src/sale/words.mjs");
  const words = [...Object.values(RUN_FAILED), abandonedWords("2026-12-15T12:30:00.000Z")];
  const said = words.map(everythingSentWords);
  assert.equal(said.filter((w) => /deposit/.test(w)).length, 0, said.filter((w) => /deposit/.test(w)).join(" | "));
  assert.equal(everythingSentWords(RUN_FAILED.notStarted),
    "The run did not start, so no model work was done. Everything you sent is being returned. Request a new quote to try again.");
  assert.equal(everythingSentWords(abandonedWords("T")),
    "The paid workflow was not started by T, so it did not run and nothing was charged. Everything you sent is refunded. Request a new quote to run it.");
  // Sentences without the deposit are returned as they are.
  assert.equal(everythingSentWords(RUN_FAILED.PRICE_ROSE), RUN_FAILED.PRICE_ROSE);
  assert.equal(everythingSentWords(RUN_FAILED.incomplete), RUN_FAILED.incomplete);
  assert.match(RUN_FAILED.notStarted, /The full deposit is being returned\./, "the shared sentence itself is NEAR's, unchanged");
});

test("what a failed step costs, in words: billed there, our estimate, our invoice, or nothing and why", async () => {
  const { partialStepsWords } = await import("../src/sale/words.mjs");
  const words = (o) => partialStepsWords([{ label: "\"X\"", usd: "0.25", ...o }]).replace("The model cost of the steps that ran: ", "");
  assert.equal(words({ basis: "r", code: "http", status: 500 }), "\"X\" $0.25, which the provider billed though it failed there (HTTP 500).");
  assert.equal(words({ basis: "r", code: "download" }), "\"X\" $0.25, which the provider billed though its file could not be collected.");
  assert.equal(words({ basis: "b" }), "the provider reported no price for \"X\", so it is charged at our own estimate, the most it can cost, $0.25.");
  assert.equal(words({ basis: "b", invoiced: true }), "the provider reported no price for \"X\", so it is charged at what this server paid the provider for its request in advance, $0.25.");
  assert.match(partialStepsWords([{ label: "\"X\"", usd: "0", basis: "h", code: "http", status: 502 }]),
    /"X" failed at the provider \(HTTP 502\), which stated no charge for it, so it costs you nothing\.$/);
});
