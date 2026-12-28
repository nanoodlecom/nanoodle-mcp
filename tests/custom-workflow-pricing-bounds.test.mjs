// The estimate is an upper bound on what the bound graph can be billed: every
// quantity a price depends on is pinned in the graph that runs, priced at the
// tier the request carries, and a node whose cost the catalog cannot bound is
// refused as unpriced. Scenarios are the 2026-12-14 audit's reproductions
// (finding ids in the test names); catalog entries are real NanoGPT entries
// from tests/fixtures/pricing/real-catalog-shapes.json unless written inline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Workflow, estimateGraphCost } from "nanoodle";
import { checkGraphSafety, priceGraph, refusalsForQuote, depositUsdFor, bindPaidGraph, forecastGraphCost, guardPricedRequests, withPricedPromptCaps } from "../src/custom-workflow.mjs";

const REAL = JSON.parse(readFileSync(new URL("./fixtures/pricing/real-catalog-shapes.json", import.meta.url), "utf8"));
const link = (id, from, fromPort, to, toPort) => ({ id, from: { node: from, port: fromPort }, to: { node: to, port: toPort } });
/** The graph as the engine loads it. Pricing is tested apart from the safety check, which has its own tests. */
const load = (graph) => new Workflow(graph, { quiet: true }).graph;
const price = (graph, catalogs = REAL, inputs = {}) => priceGraph(load(graph), catalogs, { inputs });
const one = (type, fields) => ({ nodes: [{ id: "n", type, name: "Node", fields }], links: [] });
const item = (p, id = "n") => p.items.find((i) => i.nodeId === id);
const unpriced = (p, id = "n") => p.unpriced.find((u) => u.nodeId === id);
const inTokens = (basis) => Number(/^up to (\d+) input/.exec(basis)[1]);
const near = (a, b) => Math.abs(a - b) < 1e-9;
const STILL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABDQottAAAAABJRU5ErkJggg==";

/** Run a graph with the real engine against a provider that refuses everything; returns every request body. */
async function sent(graph, catalogs = REAL, inputs = {}) {
  const bodies = [];
  const fetch = async (url, init) => {
    if (init && typeof init.body === "string") {
      try { bodies.push({ path: new URL(url).pathname, body: JSON.parse(init.body) }); } catch { /* not JSON */ }
    }
    return new Response("stop", { status: 500 });
  };
  const wf = new Workflow(graph, { apiKey: "k", quiet: true, catalog: catalogs, fetch, pollIntervals: { video: 0 } });
  try { await wf.run(inputs); } catch { /* the stub refuses; only the request matters */ }
  return bodies;
}

/* ---------------- pricing-2: a wire into a field replaces it at run time ---------------- */

test("pricing-2: text relayed through text.text, choice.options and join.sep is priced at the wired text, not the static field", () => {
  const MODEL = "anthropic/claude-fable-5.1";
  const big = "word ".repeat(4000); // 20,000 bytes
  const direct = price({ nodes: [{ id: "a", type: "text", name: "Doc", fields: { text: "" } }, { id: "l", type: "llm", fields: { model: MODEL, maxTokens: 16 } }],
    links: [link("1", "a", "text", "l", "prompt")] }, REAL, { Doc: big });
  const viaText = price({ nodes: [{ id: "a", type: "text", name: "Doc", fields: { text: "" } }, { id: "b", type: "text", name: "Relay", fields: { text: "x" } },
    { id: "l", type: "llm", fields: { model: MODEL, maxTokens: 16 } }], links: [link("1", "a", "text", "b", "text"), link("2", "b", "text", "l", "prompt")] }, REAL, { Doc: big });
  const viaChoice = price({ nodes: [{ id: "a", type: "text", name: "Doc", fields: { text: "" } }, { id: "c", type: "choice", fields: { options: "short" } },
    { id: "l", type: "llm", fields: { model: MODEL, maxTokens: 16 } }], links: [link("1", "a", "text", "c", "options"), link("2", "c", "text", "l", "prompt")] }, REAL, { Doc: big });
  // The relays may not shrink what reaches the llm (the audit priced them at 1 and 5 characters).
  assert.equal(inTokens(item(viaText, "l").basis), inTokens(item(direct, "l").basis));
  assert.equal(inTokens(item(viaChoice, "l").basis), inTokens(item(direct, "l").basis));
  assert.ok(inTokens(item(direct, "l").basis) >= 20000);
  // An llm that writes 30,000 tokens into a relay: the next llm is priced at 4 bytes per token of it.
  const chained = price({ nodes: [{ id: "p", type: "llm", fields: { model: MODEL, maxTokens: 30000, prompt: "Write a very long essay." } },
    { id: "b", type: "text", name: "Relay", fields: { text: "x" } }, { id: "l", type: "llm", fields: { model: MODEL, maxTokens: 16 } }],
  links: [link("1", "p", "text", "b", "text"), link("2", "b", "text", "l", "prompt")] });
  assert.ok(inTokens(item(chained, "l").basis) >= 120000, item(chained, "l").basis);
  // join.sep wired from an llm: the separator is the llm's output, not " ".
  const sep = price({ nodes: [{ id: "p", type: "llm", fields: { model: MODEL, maxTokens: 5000, prompt: "sep" } },
    { id: "x", type: "text", fields: { text: "a" } }, { id: "y", type: "text", fields: { text: "b" } },
    { id: "j", type: "join", fields: { sep: " " } }, { id: "l", type: "llm", fields: { model: MODEL, maxTokens: 16 } }],
  links: [link("1", "x", "text", "j", "a"), link("2", "y", "text", "j", "b"), link("3", "p", "text", "j", "sep"), link("4", "j", "text", "l", "prompt")] });
  assert.ok(inTokens(item(sep, "l").basis) >= 20000 + 200, item(sep, "l").basis);
});

test("pricing-2 / intake-9: a decide answers with one of its options, wired or static, and a wired mode is priced as two asks", () => {
  const decision = [{ id: "d/judge", context_length: 200000, pricing: { prompt: 10, completion: 0 } }];
  const chat = [{ id: "c/model", context_length: 200000, pricing: { prompt: 10, completion: 10 } }];
  const g = (extraLinks, fields) => ({ nodes: [
    { id: "t", type: "text", name: "Doc", fields: { text: "" } },
    { id: "d", type: "decide", fields: { model: "d/judge", mode: "choose", question: "Which?", ...fields } },
    { id: "l", type: "llm", fields: { model: "c/model", maxTokens: 16 } },
  ], links: [link("o", "d", "text", "l", "prompt"), ...extraLinks] });
  const long = "y".repeat(5000);
  const opts = price(g([link("1", "t", "text", "d", "options")], { options: "a\nb" }), { decision, chat }, { Doc: long });
  assert.ok(inTokens(item(opts, "l").basis) >= 5000 + 200, item(opts, "l").basis);
  const staticOpts = price(g([], { options: `short\n${"z".repeat(3000)}` }), { decision, chat });
  assert.ok(inTokens(item(staticOpts, "l").basis) >= 3000 + 200, item(staticOpts, "l").basis);
  const yesno = price(g([], { mode: "yesno" }), { decision, chat });
  const wiredMode = price(g([link("m", "t", "text", "d", "mode")], { mode: "yesno" }), { decision, chat }, { Doc: "pick" });
  assert.match(item(yesno, "d").basis, /1 ask \(/);
  assert.match(item(wiredMode, "d").basis, /2 asks \(/);
  // Each ask priced is one decide request the run may send.
  assert.equal(yesno.requestLimits.filter((l) => l.nodeId === "d" && l.endpoint === "decide").length, 1);
  assert.equal(wiredMode.requestLimits.filter((l) => l.nodeId === "d" && l.endpoint === "decide").length, 2);
});

/* ---------------- pricing-4: input tokens are bounded by UTF-8 bytes ---------------- */

test("pricing-4: digit-dense, CJK and emoji prompts are priced at one token per UTF-8 byte, not four characters per token", () => {
  // $10 per 1M input tokens; its one-hour cache write is $20 per 1M, and input is held at the dearer.
  const MODEL = "anthropic/claude-fable-5.1";
  const digits = Array.from({ length: 90000 }, (_, i) => String(i % 10)).join(" "); // 179,999 bytes, about one token per character
  const cjk = "漢".repeat(10000); // 30,000 bytes
  const emoji = "😀".repeat(10000); // 40,000 bytes, .length 20,000
  for (const [text, bytes] of [[digits, 179999], [cjk, 30000], [emoji, 40000]]) {
    const p = price(one("llm", { model: MODEL, system: text, prompt: "go", maxTokens: 16 }));
    assert.equal(inTokens(item(p).basis), bytes + 2 + 200, item(p).basis);
    assert.ok(near(item(p).usd, (20 * (bytes + 202) + 50 * 16) / 1e6), String(item(p).usd));
  }
  // The audit's case: 180,000 characters of spaced digits priced 45,203 tokens; the bound now covers the ~180,004 they run to.
  const p = price(one("llm", { model: MODEL, system: digits, maxTokens: 16 }));
  assert.ok(inTokens(item(p).basis) >= 180004 - 5);
});

/* ---------------- maxTokens that becomes Infinity ---------------- */

test("a maxTokens too large to send is refused: the run would send no limit at all", async () => {
  const g = load(one("llm", { model: "openai/gpt-6-astra", prompt: "hi", maxTokens: "9".repeat(400) }));
  const p = priceGraph(g, REAL);
  const codes = refusalsForQuote(p, { maxDepositUsd: 1e9 }).map((r) => r.code);
  assert.ok(codes.includes("BAD_FIELD"), codes.join());
  assert.match(p.refusals[0].message, /maxTokens must be a whole number of tokens/);
  for (const bad of ["-5", "0", "1.5", "1e400", "abc"]) {
    assert.ok(bindPaidGraph(load(one("llm", { model: "openai/gpt-6-astra", prompt: "hi", maxTokens: bad })), REAL).refusals.length > 0, bad);
  }
  // A large but sendable limit is priced and sent as given.
  const ok = priceGraph(load(one("llm", { model: "openai/gpt-6-astra", prompt: "hi", maxTokens: "100000" })), REAL);
  assert.deepEqual(ok.refusals, []);
  const bodies = await sent(ok.boundGraph);
  assert.equal(bodies.find((b) => /chat\/completions/.test(b.path)).body.max_tokens, 100000);
});

/* ---------------- pricing-3: video at the tier the request carries ---------------- */

test("pricing-3: real video shapes are priced at the default tier, which is written into the graph and sent", async () => {
  const cases = [
    ["google/gemini-omni-flash/v1.1", {}, 1.04, "720p", "8"],
    ["google/gemini-omni-flash/v1.1", { resolution: "4k", duration: "10" }, 3.9, "4k", "10"],
    ["skywork-ai/skyreels-v4", {}, 1.75, "1080p", "5"],
    ["skywork-ai/skyreels-v4", { resolution: "1080p", duration: "15" }, 5.25, "1080p", "15"],
    ["heygen/heygen-video-1", {}, 0.18, "768p", "5"],
    ["bytedance-seedance-2-0-mini", {}, 0.6, "720p", "5"],
    ["pruna-ai/p-video-2/text-to-video", {}, 0.125, "720p", "5"],
    ["blackforestlabs/flux-3.1-video", {}, 0.6, "720p", "5"],
    ["kling-4.0", {}, 1.2925, "1080p", "5"],
    ["wan-26-flash", {}, 0.25, "720p", "5"], // generateAudio defaults on: the with-audio rate
    ["kling-v26-pro", {}, 0.7, undefined, "5"], // its "sound" switch defaults on: audio_multiplier 2
  ];
  for (const [model, fields, usd, res, dur] of cases) {
    const p = price(one("tvideo", { model, prompt: "a cat", ...fields }));
    assert.deepEqual(p.unpriced, [], model);
    assert.ok(near(item(p).usd, usd), `${model} ${JSON.stringify(fields)}: ${item(p).usd}`);
    const bound = p.boundGraph.nodes[0].fields;
    assert.equal(bound.resolution, res, model);
    assert.equal(String(bound.duration), dur, model);
    const post = (await sent(p.boundGraph)).find((b) => /generate-video/.test(b.path));
    assert.equal(post.body.model, model);
    assert.equal(post.body.resolution, res, `${model} sent resolution`);
    assert.equal(String(post.body.duration), dur, `${model} sent duration`);
  }
});

test("pricing-3: shapes the server cannot bound are refused, and so is a resolution or duration the catalog does not price", () => {
  // Only a minimum and a note: the real price comes from the provider's quote.
  const h3 = price(one("tvideo", { model: "minimax/h3-highspeed", prompt: "x" }));
  assert.deepEqual(refusalsForQuote(h3).map((r) => r.code), ["UNPRICED_NODE"]);
  const res = price(one("tvideo", { model: "google/gemini-omni-flash/v1.1", prompt: "x", resolution: "8k" }));
  assert.match(unpriced(res).reason, /resolution "8k" is not one of the resolutions its catalog prices/);
  const dur = price(one("tvideo", { model: "kling-v26-pro", prompt: "x", duration: "7" }));
  assert.match(unpriced(dur).reason, /a 7s duration is not one of the durations its catalog prices/);
  // Wired reference images bill at rates the catalog does not state for every model.
  const refs = price({ nodes: [{ id: "u", type: "upload", fields: { image: STILL } }, { id: "n", type: "tvideo", fields: { model: "heygen/heygen-video-1", prompt: "x" } }],
    links: [link("1", "u", "image", "n", "ref1")] });
  assert.match(unpriced(refs).reason, /reference images/);
});

/* ---------------- pricing-5 / intake-9: the image size sent is the size priced ---------------- */

test("pricing-5: an image with no size is priced at the 1024x1024 the run sends, for every image it asks for", async () => {
  const p = price(one("image", { model: "flux-realism", prompt: "x", variations: "4" }));
  assert.ok(near(item(p).usd, 4 * 0.0901), String(item(p).usd));
  assert.equal(item(p).basis, "4 images at 1024x1024 (fixed price)");
  const post = (await sent(p.boundGraph)).find((b) => /images\/generations/.test(b.path));
  assert.equal(post.body.size, "1024x1024");
  assert.equal(post.body.n, 4);
  // 1024x1024 is not listed: held at the dearest listed size.
  const k = price(one("image", { model: "kling-image-v4", prompt: "x" }));
  assert.ok(near(item(k).usd, 0.549));
  assert.match(item(k).basis, /highest listed size/);
  // Billed by the tokens the model actually uses: no fixed price, refused.
  const nb = price(one("image", { model: "nano-banana-3", prompt: "x" }));
  assert.match(unpriced(nb).reason, /terms this server does not price/);
});

test("intake-9: a size the catalog does not list is refused, naming the sizes it does", () => {
  const p = price(one("image", { model: "ernie-image", prompt: "x", size: "4096x4096" }));
  assert.equal(p.items.length, 0);
  assert.match(unpriced(p).reason, /size "4096x4096" is not one of the sizes its catalog prices \(512x512, 1024x1024/);
  // 1024x1024 is what the run sends when no size is set, so writing it is priced as leaving it empty:
  // kling-image-v4 does not list it, so both are held at the dearest listed size.
  const kling = price(one("image", { model: "kling-image-v4", prompt: "x", size: "1024x1024" }));
  assert.ok(near(item(kling).usd, 0.549));
  assert.match(item(kling).basis, /highest listed size/);
});

test("intake-9: a size the model accepts, priced by output tier, is held at the highest tier", async () => {
  // A real catalog entry: aspect-ratio sizes, prices listed by 1k and 2k output.
  const grok = { id: "xai/grok-imagine-image/v2.0/text-to-image", pricing: { per_image: { "1k": 0.06, "2k": 0.08 }, currency: "USD" },
    supported_parameters: { resolutions: ["1:1", "16:9", "9:16"], max_images: 4, max_output_images: 4 } };
  const catalogs = { ...REAL, image: [...REAL.image, grok] };
  const p = price(one("image", { model: grok.id, prompt: "x", size: "1:1", variations: "2" }), catalogs);
  assert.equal(p.unpriced.length, 0);
  assert.ok(near(item(p).usd, 2 * 0.08), String(item(p).usd));
  assert.equal(item(p).basis, "2 images at 1:1, at the highest listed price (1k, 2k) (fixed price)");
  const post = (await sent(p.boundGraph, catalogs)).find((b) => /images\/generations/.test(b.path));
  assert.equal(post.body.size, "1:1");
  // A size the model does not list is still refused.
  const other = price(one("image", { model: grok.id, prompt: "x", size: "5:4" }), catalogs);
  assert.match(unpriced(other).reason, /^size "5:4" is not one of the sizes its catalog prices \(1k, 2k\)/);
  // A table that prices some of the accepted sizes by name does not cover the rest.
  const partial = { ...grok, id: "partial-sizes", pricing: { per_image: { "1:1": 0.06, "16:9": 0.08 } } };
  const part = price(one("image", { model: partial.id, prompt: "x", size: "9:16" }), { ...REAL, image: [...REAL.image, partial] });
  assert.match(unpriced(part).reason, /^size "9:16" is not one of the sizes its catalog prices \(1:1, 16:9\)/);
});

test("intake-9: when every listed size costs the same, any size is priced at that price; otherwise an unlisted one is refused", () => {
  // flux-2-flex lists 1024*1024, 1280*720, … all at $0.06: the size does not change the price.
  for (const size of ["7777x7777", "1:1", "1280x720"]) {
    const p = price(one("image", { model: "flux-2-flex", prompt: "x", size }));
    assert.ok(near(item(p).usd, 0.06), `${size}: ${item(p) && item(p).usd}`);
    assert.equal(item(p).basis, `1 image at ${size} (fixed price)`);
  }
  // kling-image-v4 prices its sizes differently: an unlisted one is refused, with the fix named.
  const p = price(one("image", { model: "kling-image-v4", prompt: "x", size: "7777x7777" }));
  assert.equal(p.items.length, 0);
  assert.match(unpriced(p).reason, /^size "7777x7777" is not one of the sizes its catalog prices \(/);
  const [r] = refusalsForQuote(p);
  assert.equal(r.code, "UNPRICED_NODE");
  assert.match(r.message, /set fields\.size to one of them, or pick an image model listed by noodle_guide$/);
});

/* ---------------- pricing-6 / pricing-12: edits always send their source images, and one request ---------------- */

test("pricing-6: an edit is priced with its reference-image surcharges", () => {
  const edit = (model, images, size) => {
    const nodes = [], links = [];
    for (let i = 0; i < images; i++) {
      nodes.push({ id: `u${i}`, type: "upload", fields: { image: STILL } });
      links.push(link(`l${i}`, `u${i}`, "image", "n", i === 0 ? "image" : `image${i + 1}`));
    }
    nodes.push({ id: "n", type: "edit", fields: { model, prompt: "x", ...(size ? { size } : {}) } });
    return price({ nodes, links });
  };
  assert.ok(near(item(edit("flux-2-flex", 1)).usd, 0.12)); // per_image_with_references
  assert.ok(near(item(edit("minimax-h3/image-edit", 9, "1k")).usd, 0.03 + 8 * 0.005));
  assert.ok(near(item(edit("minimax-h3-image", 4, "1k")).usd, 0.04 + 3 * 0.008));
  // More images than the model takes: the SDK rejects the run before billing.
  assert.ok(near(item(edit("minimax-h3/image-edit", 12, "1k")).usd, 0.03 + 8 * 0.005));
  assert.match(item(edit("minimax-h3-image", 4, "1k")).basis, /from 4 source images/);
});

test("pricing-12: an edit prices every requested variation, including its reference surcharge", async () => {
  const g = { nodes: [{ id: "u", type: "upload", fields: { image: STILL } },
    { id: "n", type: "edit", fields: { model: "flux-2-flex", prompt: "x", variations: "3" } }], links: [link("1", "u", "image", "n", "image")] };
  const p = price(g);
  assert.ok(near(item(p).usd, 3 * 0.12), String(item(p).usd));
  assert.match(item(p).basis, /^3 images /);
  assert.equal(p.requestLimits.at(-1).limit, 3);
  const post = (await sent(p.boundGraph)).find((b) => /images\/generations/.test(b.path));
  assert.equal(post.body.n, 3);
});

test("an edit matching a generated picture reserves the highest possible size for every variation", () => {
  const entry = { id: "fixture/edit", pricing: { per_image: { "512x512": 0.1, "1536x1024": 0.4 } },
    supported_parameters: { resolutions: ["512x512", "1536x1024"], max_output_images: 4 } };
  const fields = { model: entry.id, prompt: "blue", size: "512x512", variations: "1e1" };
  const fixed = price(one("edit", fields), { image: [entry] });
  assert.equal(item(fixed).usd, 4 * 0.1);
  assert.equal(fixed.requestLimits[0].size, "512x512");
  const p = price(one("edit", { ...fields, matchSource: true }), { image: [entry] });
  assert.equal(item(p).usd, 4 * 0.4);
  assert.equal(item(p).fixedPrice, false);
  assert.match(item(p).basis, /highest listed size.*varies/);
  assert.equal(p.requestLimits[0].size, undefined);
});

test("video and music bill each requested sample, including catalog clamping, and guard the count on send", async () => {
  const video = [{ id: "fixture/video", pricing: { per_second: 0.1, multiplier_parameter: "num_samples", multiplier_default: 2, multiplier_max: 3 },
    supported_parameters: { parameters: { duration: { default: "4", min: 2, max: 6 }, num_samples: { min: 1, max: 3 } } } }];
  const catalogs = { ...REAL, video };
  for (const [type, model, rate, max] of [["tvideo", "fixture/video", 0.1, 3], ["music", "mirelo-ai/sfx2.0", 0.0165, 4]]) {
    for (const [asked, count] of [[undefined, 2], [1, 1], [9, max]]) {
      const p = price(one(type, { model, prompt: "rain", duration: "4", num_samples: asked }), catalogs);
      assert.ok(near(item(p).usd, 4 * rate * count));
      const request = (await sent(p.boundGraph, catalogs)).find(b => b.body.model === model);
      assert.equal(request.body.num_samples ?? 2, count);
      let calls = 0;
      const fetch = guardPricedRequests(async () => { calls++; return new Response(); }, p.requestLimits);
      const send = body => fetch("https://fixture.invalid" + request.path, { method: "POST", body: JSON.stringify(body) });
      await assert.rejects(send({ ...request.body, num_samples: count + 1 }), { code: "REQUEST_EXCEEDS_QUOTE" });
      assert.equal(calls, 0);
      await send(request.body);
      assert.equal(calls, 1);
    }
  }
});

/* ---------------- pricing-8: minimum billable durations ---------------- */

test("pricing-8: a video shorter than the model's minimum is priced at the minimum billed", () => {
  const magi = price(one("tvideo", { model: "sand-ai/magi-2", prompt: "x", duration: "1" }));
  assert.ok(near(item(magi).usd, 4 * 0.08), String(item(magi).usd));
  assert.match(item(magi).basis, /^4s video/);
  const copycat = price(one("tvideo", { model: "copycat/interview", prompt: "x", duration: "1" }));
  assert.ok(near(item(copycat).usd, 0.7 + 8 * 0.1), String(item(copycat).usd));
  const pvideo = price(one("tvideo", { model: "pruna-ai/p-video-2-pro/text-to-video", prompt: "x", duration: "1" }));
  assert.ok(near(item(pvideo).usd, 5 * 0.035), String(item(pvideo).usd));
});

/* ---------------- pricing-9: fees, sample counts, long-context tiers, 3D input variants ---------------- */

test("pricing-9: per-request fees, sample multipliers, long-context tiers and 3D input-type variants are priced", () => {
  const copycat = price(one("tvideo", { model: "copycat/interview", prompt: "x", duration: "8" }));
  assert.ok(near(item(copycat).usd, 0.7 + 8 * 0.1), String(item(copycat).usd));
  const sfx = price(one("music", { model: "mirelo-ai/sfx2.0", prompt: "rain" }));
  assert.ok(near(item(sfx).usd, 30 * 0.0165 * 2), String(item(sfx).usd)); // num_samples defaults to 2
  const sfx16 = price(one("music", { model: "mirelo-ai/sfx1.6/text-to-audio", prompt: "rain" }));
  assert.ok(near(item(sfx16).usd, 30 * 0.01 * 4), String(item(sfx16).usd)); // no default: its maximum, 4
  // 45,000 bytes of input passes doubao's 32,000-token threshold: the whole request at the long-context rate.
  const doubao = price(one("llm", { model: "bytedance/doubao-seed-character", prompt: "x".repeat(45000), maxTokens: 1000 }));
  assert.ok(near(item(doubao).usd, (0.22 * 45200 + 1.1 * 1000) / 1e6), String(item(doubao).usd));
  const astraShort = price(one("llm", { model: "openai/gpt-6-astra", prompt: "hi", maxTokens: 1000 }));
  assert.ok(near(item(astraShort).usd, (12.5 * 202 + 50 * 1000) / 1e6), String(item(astraShort).usd)); // cache-write rate held for input
  // tripo3d/p1 from an image bills image:standard, not its text default.
  const fromText = price(one("model3d", { model: "tripo3d/p1", prompt: "a chair" }));
  assert.ok(near(item(fromText).usd, 0.48));
  const fromImage = price({ nodes: [{ id: "u", type: "upload", fields: { image: STILL } }, { id: "n", type: "model3d", fields: { model: "tripo3d/p1" } }],
    links: [link("1", "u", "image", "n", "image")] });
  assert.ok(near(item(fromImage).usd, 0.6), String(item(fromImage).usd));
  // Billed per started input megapixel: held at the largest input it takes (2048 x 2048 = 5 MP).
  const moge = price({ nodes: [{ id: "u", type: "upload", fields: { image: STILL } }, { id: "n", type: "model3d", fields: { model: "microsoft/moge-2" } }],
    links: [link("1", "u", "image", "n", "image")] });
  assert.ok(near(item(moge).usd, 0.05), String(item(moge).usd));
  // A fee this server does not know is refused rather than skipped.
  assert.match(unpriced(price(one("llm", { model: "universal-summarizer", prompt: "x" }))).reason, /muriel_request/);
});

test("a chat node with wired audio is refused: audio input bills by its length", () => {
  const p = price({ nodes: [{ id: "m", type: "music", fields: { model: "elevenlabs/music", prompt: "lofi" } },
    { id: "n", type: "llm", fields: { model: "openai/gpt-6-astra", prompt: "describe" } }], links: [link("1", "m", "audio", "n", "audio")] });
  assert.match(unpriced(p).reason, /wired audio/);
});

/* ---------------- e2e-3: $0 router models ---------------- */

test("e2e-3: a $0 router is refused as unpriced; routers with a published price are priced at it", () => {
  for (const [type, model] of [["llm", "auto-model"], ["image", "auto-image-selection"]]) {
    const p = price(one(type, { model, prompt: "x", maxTokens: 100000 }));
    assert.equal(p.items.length, 0, model);
    const r = refusalsForQuote(p);
    assert.deepEqual(r.map((x) => x.code), ["UNPRICED_NODE"], model);
    assert.match(r[0].message, /catalog price is \$0/);
  }
  const basic = price(one("llm", { model: "auto-model-basic", prompt: "hi", maxTokens: 1000 }));
  assert.ok(item(basic).usd > 0.019);
});

/* ---------------- pricing-13: the default 3D model missing ---------------- */

test("pricing-13: a blank model3d whose default model is missing says so", () => {
  const p = price(one("model3d", { prompt: "a cup" }), { model3d: [{ id: "meshy/t2", pricing: { per_run: 0.6 } }] });
  assert.equal(unpriced(p).reason, 'this node has no model set, and the default model "tripo3d/v2.5" is missing from the NanoGPT model3d catalog');
});

/* ---------------- intake-9: an over-range music duration ---------------- */

test("intake-9: a music duration outside the model's range is clamped in the graph that runs, and priced at that", async () => {
  const p = price(one("music", { model: "elevenlabs/music", prompt: "lofi", duration: "600" }));
  const max = REAL.audio.find((m) => m.id === "elevenlabs/music").supported_parameters.max_duration;
  assert.equal(p.boundGraph.nodes[0].fields.duration, max);
  assert.equal(item(p).basis, `about ${max}s of audio at catalog price (varies)`);
  const post = (await sent(p.boundGraph)).find((b) => b.body && b.body.model === "elevenlabs/music");
  assert.equal(post.body.duration, max);
});

/* ---------------- pricing-11 / quote-9 / e2e-7: the deposit is rounded up in exact arithmetic ---------------- */

test("pricing-11 / quote-9 / e2e-7: float noise never adds a cent to the deposit", () => {
  assert.equal(depositUsdFor(0.05 * 3, false), 0.36); // 0.15000000000000002: the float product rounds to $0.37
  assert.equal(depositUsdFor(0.14, true), 0.21); // 0.14 x 1.5: the float product rounds to $0.22
  assert.equal(depositUsdFor(0.05 * 12, false), 1.44); // 0.6000000000000001: the float product rounds to $1.45
  assert.equal(depositUsdFor(0.1 + 0.2, false), 0.72);
  // Real fractions of a cent still round up.
  assert.equal(depositUsdFor(0.0041, false), 0.01);
  assert.equal(depositUsdFor(0.123456, false), 0.3);
  assert.equal(depositUsdFor(0.0096223, false), 0.03);
  // An estimate finer than a nano-dollar, just under a cent once multiplied: rounding the estimate
  // to the nano-dollar first (4,166,667) and then multiplying by 2.4 crossed the cent ($0.02).
  assert.equal(depositUsdFor(0.0041666666666666, false), 0.01); // x 2.4 = 0.00999999999999984
  assert.equal(depositUsdFor(0.0066666666666666, true), 0.01); // x 1.5 = 0.0099999999999999
  assert.equal(depositUsdFor(1 / 240, false), 0.01); // the float nearest 1/240, x 2.4 is $0.01 to 17 digits
  // A remainder of a nano-dollar or more still rounds up to the next cent.
  assert.equal(depositUsdFor(0.0041666671, false), 0.02); // x 2.4 = 0.01000000104
  assert.equal(depositUsdFor(0.0066666674, true), 0.02); // x 1.5 = 0.0100000011
  assert.equal(depositUsdFor(-0, false), 0.01);
  // An estimate that is not a finite non-negative number has no deposit: the quote is refused as too high.
  for (const bad of [NaN, Infinity, -1]) assert.equal(depositUsdFor(bad, false), Infinity);
  // Through priceGraph: three seconds at $0.05/s.
  const video = [{ id: "v/sec", pricing: { per_second: 0.05, default_duration: 5 } }];
  const p = priceGraph(load(one("tvideo", { model: "v/sec", prompt: "x", duration: "12" })), { video });
  assert.equal(p.depositUsd, 1.44);
  assert.deepEqual(refusalsForQuote({ ...p, depositUsd: depositUsdFor(NaN, false) }).map((r) => r.code), ["DEPOSIT_TOO_HIGH"]);
});

/* ---------------- pricing-14: what the run sends stays within what was priced ---------------- */

test("pricing-14: for every node type, the bound request carries the model, size, count, duration, tier and limit that were priced", async () => {
  const graphs = [
    one("llm", { model: "openai/gpt-6-astra", prompt: "hello there" }),
    one("image", { model: "ernie-image", prompt: "x", variations: "9" }),
    { nodes: [{ id: "u", type: "upload", fields: { image: STILL } }, { id: "n", type: "edit", fields: { model: "minimax-h3-image", prompt: "x", size: "2k" } }],
      links: [link("1", "u", "image", "n", "image")] },
    ...REAL.video.map((m) => one("tvideo", { model: m.id, prompt: "a cat" })),
    { nodes: [{ id: "u", type: "upload", fields: { image: STILL } }, { id: "n", type: "ivideo", fields: { model: "grok-imagine-video", prompt: "x" } }],
      links: [link("1", "u", "image", "n", "image")] },
    one("music", { model: "elevenlabs/music", prompt: "lofi" }),
    one("model3d", { model: "tripo3d/p1", prompt: "a chair" }),
  ];
  let checked = 0;
  for (const g of graphs) {
    const p = price(g);
    const it = item(p);
    if (!it) { assert.ok(unpriced(p), JSON.stringify(g.nodes.at(-1).fields)); continue; }
    const node = p.boundGraph.nodes.find((x) => x.id === "n");
    const bodies = await sent(p.boundGraph);
    const body = bodies.map((b) => b.body).find((b) => b && b.model === node.fields.model);
    assert.ok(body, `${node.type} ${node.fields.model}: no request`);
    if (node.type === "llm") {
      assert.equal(body.max_tokens, node.fields.maxTokens);
      assert.match(it.basis, new RegExp(`\\+ ${node.fields.maxTokens} output tokens`));
      const bytes = Buffer.byteLength(JSON.stringify(body.messages));
      assert.ok(inTokens(it.basis) >= Buffer.byteLength(body.messages.map((m) => m.content).join("")), `${bytes}`);
    } else if (node.type === "image" || node.type === "edit") {
      const count = Number(/^(\d+) image/.exec(it.basis)[1]);
      assert.ok((body.n ?? 1) <= count, `${node.fields.model}: sent n=${body.n}, priced ${count}`);
      assert.equal(body.size, node.fields.size || "1024x1024");
      assert.ok(it.basis.includes(body.size) || /highest listed size/.test(it.basis), it.basis);
    } else if (node.type === "tvideo" || node.type === "ivideo") {
      const m = /^(?:(\d+)s|one)(?: of ([^ ]+))? video/.exec(it.basis);
      if (body.resolution != null) assert.equal(m[2], body.resolution, `${node.fields.model}: ${it.basis}`);
      if (body.duration != null && m[1] != null) assert.ok(Number(m[1]) >= parseFloat(body.duration), `${node.fields.model}: ${it.basis} vs ${body.duration}`);
    } else if (node.type === "music") {
      assert.equal(it.basis, `about ${body.duration}s of audio at catalog price (varies)`);
    }
    checked++;
  }
  assert.ok(checked >= 15, `checked ${checked}`);
});

/* ---------------- text values the runner turns into text with String() ---------------- */

/** The bytes of every chat message the run sent. */
const chatBytes = (bodies) => bodies.filter((b) => Array.isArray(b.body.messages))
  .map((b) => Buffer.byteLength(b.body.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join(""))).reduce((a, b) => a + b, 0);

test("a text field given as an array is priced at the text the runner sends, not its element count", async () => {
  const MODEL = "anthropic/claude-fable-5.1";
  const big = "語".repeat(6000); // 18,000 bytes
  const cases = {
    "one-element prompt": one("llm", { model: MODEL, maxTokens: 16, prompt: [big] }),
    "many-element prompt": one("llm", { model: MODEL, maxTokens: 16, prompt: Array(6000).fill("ab") }), // "ab,ab,…": 17,999 bytes
    "nested prompt": one("llm", { model: MODEL, maxTokens: 16, prompt: [[big], ["x"]] }),
    "text node relayed": { nodes: [{ id: "t", type: "text", name: "T", fields: { text: [big] } }, { id: "n", type: "llm", fields: { model: MODEL, maxTokens: 16 } }],
      links: [link("1", "t", "text", "n", "prompt")] },
    "join input": { nodes: [{ id: "t", type: "text", name: "T", fields: { text: [big] } }, { id: "s", type: "text", name: "S", fields: { text: "end" } },
      { id: "j", type: "join", fields: { sep: " " } }, { id: "n", type: "llm", fields: { model: MODEL, maxTokens: 16 } }],
    links: [link("1", "t", "text", "j", "a"), link("2", "s", "text", "j", "b"), link("3", "j", "text", "n", "prompt")] },
  };
  for (const [label, g] of Object.entries(cases)) {
    const p = price(g);
    // nanoodle 0.17.1 refuses a list in a text field before the run starts, so nothing is sent or billed.
    assert.deepEqual(await sent(p.boundGraph), [], `${label}: nothing was sent`);
    assert.ok(inTokens(item(p).basis) >= 17999, `${label}: ${item(p).basis} for 17,999 bytes or more`);
  }
  // A system prompt given as an array: priced at its text (the runner may refuse it, but never bills it for less).
  const sys = price(one("llm", { model: MODEL, maxTokens: 16, prompt: "hi", system: [big] }));
  assert.ok(inTokens(item(sys).basis) >= 18000, item(sys).basis);
  // tts bills by the character and decide by the token: arrays count at their text too.
  const tts = price(one("tts", { model: "Qwen-3-TTS-1.7B", prompt: ["x".repeat(10000)] }));
  assert.ok(near(item(tts).usd, 10 * 0.12), String(item(tts).usd));
  const decide = price({ nodes: [{ id: "t", type: "text", name: "T", fields: { text: "judge me" } },
    { id: "n", type: "decide", fields: { model: "vllm-sr/decision-large", mode: "yesno", question: ["q".repeat(20000)] } }],
  links: [link("1", "t", "text", "n", "text")] });
  assert.ok(inTokens(item(decide).basis) >= 20000, item(decide).basis);
});

/* ---------------- a wire that brings nothing leaves the static field in place ---------------- */

test("a field wired from a node that may bring nothing is priced at its static value too", async () => {
  const MODEL = "anthropic/claude-fable-5.1";
  const big = "x".repeat(20000);
  // The fake provider refuses this call at run time. A structurally invalid
  // node (such as a Choice without options) now fails SDK preflight instead.
  const skipped = { id: "c", type: "llm", name: "Fail", fields: { model: MODEL, prompt: "skip", maxTokens: 8, onError: "skip", locked: true } };
  const prompt = price({ nodes: [skipped, { id: "s", type: "text", name: "Sys", fields: { text: "be brief" } },
    { id: "n", type: "llm", fields: { model: MODEL, maxTokens: 16, prompt: big } }],
  links: [link("1", "c", "text", "n", "prompt"), link("2", "s", "text", "n", "system")] });
  const sentBytes = chatBytes(await sent(prompt.boundGraph));
  assert.ok(sentBytes >= 20000, `the run sent ${sentBytes} bytes`);
  assert.ok(inTokens(item(prompt).basis) >= sentBytes, item(prompt).basis);
  const system = price({ nodes: [skipped, { id: "p", type: "text", name: "P", fields: { text: "hi" } },
    { id: "n", type: "llm", fields: { model: MODEL, maxTokens: 16, system: big } }],
  links: [link("1", "c", "text", "n", "system"), link("2", "p", "text", "n", "prompt")] });
  assert.ok(inTokens(item(system).basis) >= 20000, item(system).basis);
  const tts = price({ nodes: [skipped, { id: "n", type: "tts", fields: { model: "Qwen-3-TTS-1.7B", prompt: "a".repeat(10000) } }],
    links: [link("1", "c", "text", "n", "prompt")] });
  assert.ok(near(item(tts).usd, 10 * 0.12), String(item(tts).usd));
  const decide = price({ nodes: [skipped, { id: "t", type: "text", name: "T", fields: { text: "judge me" } },
    { id: "n", type: "decide", fields: { model: "vllm-sr/decision-large", mode: "yesno", question: "q".repeat(20000) } }],
  links: [link("1", "c", "text", "n", "question"), link("2", "t", "text", "n", "text")] });
  assert.ok(inTokens(item(decide).basis) >= 20000, item(decide).basis);
});

/* ---------------- a video duration the model does not render ---------------- */

test("a video duration is priced at the length the model renders, and one its catalog does not list is refused", async () => {
  const tv = (model, duration) => price(one("tvideo", { model, prompt: "x", duration }));
  // A duration setting with listed values: anything else is refused, naming them.
  for (const [model, duration, listed] of [["minimax-hailuo-23-pro", "1", "5"], ["veo3-1-video", "1", "4, 6, 8"],
    ["luma/agent/ray/v3.2", "1", "5, 10"], ["minimax-hailuo-02-pro", "5", "6"]]) {
    const p = tv(model, duration);
    assert.equal(p.items.length, 0, model);
    assert.equal(unpriced(p).reason, `a ${duration}s duration is not one of the durations its catalog prices (${listed})`);
    assert.match(refusalsForQuote(p)[0].message,
      /; set fields\.duration to one of them or leave it empty for the model's default, or pick a video model listed by noodle_guide$/);
  }
  assert.equal(item(tv("luma/agent/ray/v3.2", "10")).basis, "10s of 540p video at catalog price (varies)");
  // No duration setting: the model renders its own length, so the longer of the two is held.
  const kandinsky = tv("kandinsky5-pro", "1");
  assert.ok(near(item(kandinsky).usd, 5 * 0.04), String(item(kandinsky).usd));
  assert.match(item(kandinsky).basis, /^5s of 512p video/);
  // A range: the duration is clamped into it in the graph that runs, and priced at that.
  for (const [model, duration, clamped, usd] of [["copycat/interview", "1", "8", 0.7 + 8 * 0.1], ["alibaba/wan-3.0/text-to-video", "1", "2", 2 * 0.1]]) {
    const p = tv(model, duration);
    assert.ok(near(item(p).usd, usd), `${model}: ${item(p).usd}`);
    assert.equal(p.boundGraph.nodes[0].fields.duration, clamped, model);
    const post = (await sent(p.boundGraph)).find((b) => b.body && b.body.model === model);
    assert.equal(String(post.body.duration), clamped, model);
  }
  assert.equal(unpriced(tv("kling-4.0", "abc")).reason, 'duration "abc" is not a number of seconds');
});

test("for every real video model, a one-second request never prices below the shortest length the model renders or bills", () => {
  let checked = 0;
  for (const m of REAL.video) {
    const short = price(one("tvideo", { model: m.id, prompt: "a cat", duration: "1" }));
    if (!item(short)) continue;
    const dP = m.supported_parameters?.parameters?.duration || m.supported_parameters?.parameters?.seconds;
    const offered = (dP?.options || dP?.enum || []).map((o) => parseFloat(o && typeof o === "object" ? o.value : o));
    const floor = Math.max(0, ...[dP?.min, m.pricing.minimum_billable_duration].map(Number).filter((x) => x > 0));
    if (offered.includes(1) || (dP && !offered.length && floor <= 1)) continue; // the model can render one second
    // The shortest the model renders: its minimum, else (no duration setting) the length it renders by default.
    const ref = price(one("tvideo", { model: m.id, prompt: "a cat", ...(floor > 1 ? { duration: String(floor) } : {}) }));
    assert.ok(item(ref), `${m.id}: ${JSON.stringify(ref.unpriced)}`);
    assert.ok(item(short).usd >= item(ref).usd - 1e-9, `${m.id}: ${item(short).basis} $${item(short).usd} < ${item(ref).basis} $${item(ref).usd}`);
    checked++;
  }
  assert.ok(checked >= 5, `checked ${checked}`);
});

/* ---------------- the Nano rail's funded check: the forecast with this call's inputs ---------------- */

test("forecastGraphCost carries a call's inputs along the wires, in UTF-8 bytes, capped where the run stops", () => {
  const cats = {
    chat: [{ id: "x/m", context_length: 1000, pricing: { prompt: 10, completion: 50, currency: "USD", unit: "per_million_tokens" } }],
    audio: [{ id: "x/tts", pricing: { per_thousand_chars: 1, currency: "USD" }, supported_parameters: { max_chars: 200 } }],
  };
  const doc = { id: "t", type: "text", name: "Doc", fields: { text: "" } };
  const llm = (id, fields) => ({ id, type: "llm", fields: { model: "x/m", system: "S", ...fields } });
  const wiredLlm = { nodes: [doc, llm("l", { maxTokens: 100 })], links: [link("1", "t", "text", "l", "prompt")] };
  // The same node with its prompt written in: the forecast must equal the engine's estimate of it.
  const asIf = (prompt) => estimateGraphCost({ nodes: [llm("l", { maxTokens: 100, prompt })], links: [] }, cats).usd;
  // With no inputs it is the forecast the deposit came from.
  assert.ok(near(forecastGraphCost(load(wiredLlm), cats).usd, estimateGraphCost(wiredLlm, cats).usd));
  assert.ok(near(forecastGraphCost(load(wiredLlm), cats, { inputs: { Doc: "a".repeat(2000) } }).usd, asIf("a".repeat(2000))));
  // CJK is counted in bytes (3 a character), not characters.
  assert.ok(near(forecastGraphCost(load(wiredLlm), cats, { inputs: { Doc: "字".repeat(1000) } }).usd, asIf("a".repeat(3000))));
  // Input past the model's 1,000-token context stops there (4,000 bytes, less the system prompt).
  assert.ok(near(forecastGraphCost(load(wiredLlm), cats, { inputs: { Doc: "a".repeat(10_000) } }).usd, asIf("a".repeat(3999))));
  // An llm's answer wired into the next is counted at its maxTokens.
  const chain = { nodes: [doc, llm("l", { maxTokens: 100 }), llm("l2", { maxTokens: 100 })], links: [link("1", "t", "text", "l", "prompt"), link("2", "l", "text", "l2", "prompt")] };
  assert.ok(near(forecastGraphCost(load(chain), cats).usd, asIf("") + asIf("a".repeat(400))));
  // A tts prompt is trimmed to the model's max_chars by the runner, so a long input stops there.
  const tts = { nodes: [doc, { id: "s", type: "tts", fields: { model: "x/tts" } }], links: [link("1", "t", "text", "s", "prompt")] };
  const ttsAt = (prompt) => estimateGraphCost({ nodes: [{ id: "s", type: "tts", fields: { model: "x/tts", prompt } }], links: [] }, cats).usd;
  assert.ok(near(forecastGraphCost(load(tts), cats, { inputs: { Doc: "b".repeat(4000) } }).usd, ttsAt("b".repeat(200))));
});

test("forecastGraphCost counts an llm with no maxTokens at the limit the run sends, not the estimator's 500", () => {
  // A paid run binds an unset maxTokens to 2,000 tokens, or the model's own lower limit
  // (bindPaidGraph); the provider's invoice is a prepayment at that limit.
  const cats = { chat: [
    { id: "x/m", pricing: { prompt: 10, completion: 50, currency: "USD", unit: "per_million_tokens" } },
    { id: "x/short", max_output_tokens: 300, pricing: { prompt: 10, completion: 50, currency: "USD", unit: "per_million_tokens" } },
  ] };
  const doc = { id: "t", type: "text", name: "Doc", fields: { text: "" } };
  const llm = (id, fields) => ({ id, type: "llm", fields: { model: "x/m", system: "S", ...fields } });
  const asIf = (fields) => estimateGraphCost({ nodes: [llm("l", fields)], links: [] }, cats).usd;
  const unset = { nodes: [doc, llm("l", {})], links: [link("1", "t", "text", "l", "prompt")] };
  assert.ok(near(forecastGraphCost(load(unset), cats).usd, asIf({ maxTokens: 2000, prompt: "" })));
  assert.ok(!near(forecastGraphCost(load(unset), cats).usd, asIf({ maxTokens: 500, prompt: "" })));
  // A model whose own output limit is lower is sent, and forecast at, that limit.
  const short = { nodes: [doc, llm("l", { model: "x/short" })], links: [link("1", "t", "text", "l", "prompt")] };
  assert.ok(near(forecastGraphCost(load(short), cats).usd, asIf({ model: "x/short", maxTokens: 300, prompt: "" })));
  // Its answer wired into the next llm is counted at that limit too: 2,000 tokens, 8,000 bytes.
  const chain = { nodes: [doc, llm("l", {}), llm("l2", { maxTokens: 100 })], links: [link("1", "t", "text", "l", "prompt"), link("2", "l", "text", "l2", "prompt")] };
  assert.ok(near(forecastGraphCost(load(chain), cats).usd, asIf({ maxTokens: 2000, prompt: "" }) + asIf({ maxTokens: 100, prompt: "a".repeat(8000) })));
  // A graph that is already bound is forecast the same.
  assert.ok(near(forecastGraphCost(bindPaidGraph(load(chain), cats).graph, cats).usd, forecastGraphCost(load(chain), cats).usd));
});

/* ---------------- pricing-2: what each provider request may carry, held where it is sent ---------------- */

test("pricing-2: priceGraph lists, per paid node, the model and the one quantity its price grows with, as priced", () => {
  const cats = {
    chat: [{ id: "x/m", context_length: 100000, pricing: { prompt: 1, completion: 2, currency: "USD", unit: "per_million_tokens" } }],
    audio: [{ id: "x/tts", pricing: { per_thousand_chars: 1, currency: "USD" }, supported_parameters: { max_chars: 5000 } }],
    image: [REAL.image.find((m) => m.id === "flux-realism")],
  };
  const g = { nodes: [
    { id: "a", type: "llm", fields: { model: "x/m", maxTokens: 300, prompt: "hi" } },
    { id: "s", type: "tts", fields: { model: "x/tts", instructions: "calm" } },
    { id: "i", type: "image", fields: { model: "flux-realism", prompt: "a cat", variations: "2" } },
  ], links: [link("1", "a", "text", "s", "prompt")] };
  const p = price(g, cats);
  const limits = p.requestLimits;
  assert.equal(limits.length, 3);
  const by = (id) => limits.find((l) => l.nodeId === id);
  assert.deepEqual({ ...by("a") }, { nodeId: "a", node: by("a").node, model: "x/m", endpoint: "chat", measure: "tokens", limit: 300 });
  // The tts prompt is the llm's 300 tokens at 4 bytes; its instructions are billed per character too.
  assert.equal(by("s").measure, "chars");
  assert.equal(by("s").promptChars, 1200);
  assert.equal(by("s").limit, 1200 + "calm".length);
  assert.equal(item(p, "s").basis, "up to 1204 characters at catalog price");
  assert.ok(near(item(p, "s").usd, 1204 / 1000));
  assert.equal(by("i").measure, "images");
  assert.equal(by("i").limit, 2);
  assert.equal(by("i").model, "flux-realism");
  // A node that is not priced has no limit: none of its requests can be sent.
  const off = price({ nodes: [{ id: "i", type: "image", fields: { model: "x/unknown", prompt: "a cat" } }], links: [] });
  assert.equal(off.unpriced.length, 1);
  assert.equal(off.requestLimits.length, 0);
});

test("pricing-2: a request carrying more than was priced is refused before it reaches the provider", async () => {
  const calls = [];
  const inner = async (url, init) => { calls.push({ url: String(url), body: init && init.body }); return new Response("{}", { status: 200 }); };
  const post = (path, body, headers = {}) => [`https://nano-gpt.com${path}`, { method: "POST", headers, body: JSON.stringify(body) }];
  const limits = [
    { nodeId: "s", node: "Speech", model: "x/tts", endpoint: "audio", measure: "chars", limit: 100, promptChars: 90 },
    { nodeId: "a", node: "Writer", model: "x/m", endpoint: "chat", measure: "tokens", limit: 300 },
    { nodeId: "i", node: "Picture", model: "x/img", endpoint: "image", measure: "images", limit: 2 },
    { nodeId: "v", node: "Clip", model: "x/vid", endpoint: "video", measure: "seconds", limit: 5 },
  ];
  const refused = async (args, re) => {
    const before = calls.length;
    await assert.rejects(guardPricedRequests(inner, limits)(...args), (e) => e.code === "REQUEST_EXCEEDS_QUOTE" && re.test(e.message));
    assert.equal(calls.length, before, "the provider never saw it");
  };
  // Characters: every text field but the model, voice and format counts.
  await refused(post("/api/v1/audio/speech", { model: "x/tts", input: "a".repeat(95), instructions: "b".repeat(6), voice: "v".repeat(50) }),
    /carries 101 characters, more than the 100 this run was priced for; it was not sent, so nothing was billed/);
  let f = guardPricedRequests(inner, limits);
  await f(...post("/api/v1/audio/speech", { model: "x/tts", input: "a".repeat(94), instructions: "b".repeat(6), voice: "v".repeat(50) }));
  assert.equal(calls.length, 1, "at the limit it is sent");
  await assert.rejects(f(...post("/api/v1/audio/speech", { model: "x/tts", input: "a" })), /not priced for another audio request to "x\/tts"/);
  // A model the run was not priced for, on any path.
  await refused(post("/api/v1/audio/speech", { model: "x/other", input: "a" }), /not priced for a audio request to "x\/other"|not priced for an? audio request/);
  // Tokens: a request with no max_tokens is unbounded.
  await refused(post("/api/v1/chat/completions", { model: "x/m", messages: [] }), /carries Infinity output tokens/);
  await refused(post("/api/v1/chat/completions", { model: "x/m", max_tokens: 301, messages: [] }), /carries 301 output tokens/);
  // Images and seconds.
  await refused(post("/v1/images/generations", { model: "x/img", prompt: "p", n: 3 }), /carries 3 images/);
  await refused(post("/api/generate-video", { model: "x/vid", prompt: "p", duration: "6" }), /carries 6 seconds/);
  await refused(post("/api/generate-video", { model: "x/vid", prompt: "p", seconds: "abc" }), /carries Infinity seconds/);
  f = guardPricedRequests(inner, limits);
  const before = calls.length;
  await f(...post("/api/generate-video", { model: "x/vid", prompt: "p", duration: "5" }));
  await f(...post("/v1/images/generations", { model: "x/img", prompt: "p" }));
  await f(...post("/api/v1/chat/completions", { model: "x/m", max_tokens: 300, messages: [] }));
  assert.equal(calls.length, before + 3);
  // A body that cannot be measured is refused on a billed path.
  await refused([`https://nano-gpt.com/api/v1/audio/speech`, { method: "POST", body: new Uint8Array(4) }], /cannot read the audio request/);
  // Reads, downloads and the x402 completion are not billed requests.
  f = guardPricedRequests(inner, []);
  await f("https://nano-gpt.com/api/v1/models?detailed=true");
  await f("https://cdn.example.invalid/a.mp3", { method: "GET" });
  await f("https://nano-gpt.com/api/x402/complete/abc", { method: "POST", body: "{}" });
  assert.equal(calls.length, before + 6);
});

test("pricing-2: a request answered with a 307 or 308 may be sent again to the new address, once, and counts once", async () => {
  const seen = [];
  const graph = one("llm", { model: "x/m", prompt: "hi", maxTokens: 16 });
  const limits = [{ nodeId: "n", model: "x/m", endpoint: "chat", measure: "tokens", limit: 16 }];
  const run = async (answer) => {
    seen.length = 0;
    const count = { count: 0 };
    const fetch = guardPricedRequests(async (url, init) => { seen.push(new URL(url).pathname); return answer(seen.length, init); }, limits, { sent: count });
    const wf = new Workflow(graph, { apiKey: "k", quiet: true, catalog: REAL, fetch });
    const result = await wf.run({}).catch((e) => e.result);
    return { result, count: count.count, fetch };
  };
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "hello" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  for (const status of [307, 308]) {
    const r = await run((n) => (n === 1 ? new Response(null, { status, headers: { location: "/moved/api/v1/chat/completions" } }) : ok()));
    assert.equal(r.result.nodes.n.status, "done", JSON.stringify(r.result.errors));
    assert.deepEqual(seen, ["/api/v1/chat/completions", "/moved/api/v1/chat/completions"]);
    assert.equal(r.count, 1, "one billed request");
    // The limit is used up by the request that was answered.
    await assert.rejects(r.fetch("https://nano-gpt.com/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "x/m", max_tokens: 16, messages: [] }) }),
      (e) => e.code === "REQUEST_EXCEEDS_QUOTE");
  }
});

test("pricing-2: two nodes on one model each get their own limit, and the smallest that fits is used", async () => {
  const seen = [];
  const inner = async (url, init) => { seen.push(JSON.parse(init.body).input.length); return new Response("{}", { status: 200 }); };
  const send = (f, n) => f("https://nano-gpt.com/api/v1/audio/speech", { method: "POST", body: JSON.stringify({ model: "x/tts", input: "a".repeat(n) }) });
  const limits = [
    { nodeId: "big", model: "x/tts", endpoint: "audio", measure: "chars", limit: 1000 },
    { nodeId: "small", model: "x/tts", endpoint: "audio", measure: "chars", limit: 10 },
  ];
  // The short request takes the small limit, so the long one still fits the large.
  let f = guardPricedRequests(inner, limits);
  await send(f, 5); await send(f, 900);
  assert.deepEqual(seen, [5, 900]);
  // Two long requests: only one fits.
  f = guardPricedRequests(inner, limits);
  await send(f, 900);
  await assert.rejects(send(f, 900), /carries 900 characters, more than the 10 this run was priced for/);
});

test("pricing-2: nodes sharing a per-character model are priced so every request fits its own node's limit, whichever comes first", async () => {
  // The engine trims a per-character model's prompts at one limit per model (withPricedPromptCaps:
  // the largest priced among its nodes), so a wired prompt on a model it shares can reach that limit.
  // Priced at its own 80 characters, the short voice's English (89) took the long voice's limit, and
  // the long voice (1,574 after trimming) was refused mid-run (final verification, two-voice graphs).
  const cats = {
    chat: [{ id: "c/chat", context_length: 128000, max_output_tokens: 16384, pricing: { prompt: 0.15, completion: 0.6 } }],
    audio: [{ id: "x/tts", pricing: { per_thousand_chars: 1 }, supported_parameters: { voices: ["a"] } },
      { id: "y/tts", pricing: { per_thousand_chars: 1 }, supported_parameters: { voices: ["a"] } }],
  };
  const llm = (id, maxTokens) => ({ id, type: "llm", name: id, fields: { model: "c/chat", prompt: "Write.", maxTokens } });
  const tts = (id, model, prompt) => ({ id, type: "tts", name: id, fields: { model, ...(prompt ? { prompt } : {}) } });
  const graph = { nodes: [llm("a", 20), llm("b", 400), tts("s1", "x/tts"), tts("s2", "x/tts"), tts("lit", "x/tts", "Hello there."), tts("alone", "y/tts")],
    links: [link("1", "a", "text", "s1", "prompt"), link("2", "b", "text", "s2", "prompt"), link("3", "a", "text", "alone", "prompt")] };
  const p = price(graph, cats);
  const limitOf = (id) => p.requestLimits.find((l) => l.nodeId === id);
  assert.equal(limitOf("s2").promptChars, 1600, "400 tokens at 4 bytes");
  assert.equal(limitOf("s1").promptChars, 1600, "the wired voice on the shared model is priced at the model's shared limit");
  assert.equal(limitOf("lit").promptChars, "Hello there.".length, "a literal prompt is sent as written, and priced so");
  assert.equal(limitOf("alone").promptChars, 80, "a node alone on its model keeps its own limit");
  assert.equal(withPricedPromptCaps(cats, p.requestLimits).audio[0].supported_parameters.max_chars, 1600);
  assert.ok(near(item(p, "s1").usd, 1.6), `the short voice is priced at 1,600 characters: ${item(p, "s1").usd} USD`);
  // What the engine sends after trimming at 1,600: the short voice's English overruns its own 80.
  const english = (n) => "The quick brown fox jumps over the lazy dog. ".repeat(40).slice(0, n);
  for (const order of [[89, 1574, 12], [1574, 89, 12], [12, 89, 1574], [1600, 1600, 12]]) {
    const seen = [];
    const f = guardPricedRequests(async (url, init) => { seen.push(JSON.parse(init.body).input.length); return new Response("{}", { status: 200 }); }, p.requestLimits);
    for (const n of order) {
      await f("https://nano-gpt.com/api/v1/audio/speech", { method: "POST", body: JSON.stringify({ model: "x/tts", voice: "a", input: n === 12 ? "Hello there." : english(n) }) });
    }
    assert.deepEqual(seen, order, `order ${order.join(", ")}`);
  }
});

test("pricing-2: a request answered 402 keeps its limit for its x402 replay, and only for that", async () => {
  let n = 0;
  const inner = async () => new Response("{}", { status: ++n === 1 ? 402 : 200 });
  const f = guardPricedRequests(inner, [{ nodeId: "a", model: "x/m", endpoint: "chat", measure: "tokens", limit: 300 }]);
  const body = JSON.stringify({ model: "x/m", max_tokens: 300, messages: [] });
  const url = "https://nano-gpt.com/api/v1/chat/completions";
  assert.equal((await f(url, { method: "POST", headers: { "x-x402": "true" }, body })).status, 402);
  // The replay of the same request, stamped with the settled payment id: the same billed request.
  assert.equal((await f(url, { method: "POST", headers: { "x-x402": "true", "x-x402-payment-id": "p1" }, body })).status, 200);
  // A second replay, or a fresh request, is a request the run was not priced for.
  await assert.rejects(f(url, { method: "POST", headers: { "x-x402-payment-id": "p1" }, body }), /not priced for another chat request/);
  await assert.rejects(f(url, { method: "POST", body }), /not priced for another chat request/);
});

test("pricing-2: the run's catalog limits a per-character model's prompt to what was priced, and leaves the rest alone", () => {
  const cats = { audio: [
    { id: "x/tts", pricing: { per_thousand_chars: 1 }, supported_parameters: { voices: ["a"] } },
    { id: "x/listed", pricing: { per_thousand_chars: 1 }, supported_parameters: { max_chars: 500 } },
    { id: "x/bare", pricing: { per_thousand_chars: 1 } },
    { id: "x/music", pricing: { per_second: 0.01 }, supported_parameters: { max_duration: 60 } },
  ], chat: [{ id: "c" }] };
  const limits = [
    { model: "x/tts", endpoint: "audio", measure: "chars", limit: 900, promptChars: 800 },
    { model: "x/tts", endpoint: "audio", measure: "chars", limit: 300, promptChars: 300 },
    { model: "x/listed", endpoint: "audio", measure: "chars", limit: 2000, promptChars: 2000 },
    { model: "x/bare", endpoint: "audio", measure: "chars", limit: 100, promptChars: 100 },
    { model: "x/music", endpoint: "audio", measure: "seconds", limit: 60 },
  ];
  const out = withPricedPromptCaps(cats, limits);
  assert.equal(out.audio.length, 4);
  assert.equal(out.audio[0].supported_parameters.max_chars, 800, "the largest priced prompt of the model");
  assert.deepEqual(out.audio[0].supported_parameters.voices, ["a"]);
  assert.equal(out.audio[1], cats.audio[1], "a lower listed limit stands");
  assert.equal(out.audio[2], cats.audio[2], "no supported_parameters are invented");
  assert.equal(out.audio[3], cats.audio[3]);
  assert.equal(out.chat, cats.chat);
  assert.equal(cats.audio[0].supported_parameters.max_chars, undefined, "the shared catalog is not changed");
  assert.equal(withPricedPromptCaps(cats, []), cats);
});

test("what the engine refuses before a run is refused at quote time: a list as text, and a picture for a model that takes none", async () => {
  const picture = { id: "i", type: "image", fields: { model: "img", prompt: "x" } };
  const catalogs = {
    chat: [["blind", false], ["sees", true]].map(([id, vision]) => ({ id, context_length: 100000, pricing: { prompt: 1, completion: 1 }, capabilities: { vision } })),
    image: [{ id: "img", pricing: { per_image: { "1024x1024": 0.01 } }, supported_parameters: {} }],
    model3d: [["words", ["text"]], ["both", ["text", "image"]]].map(([id, input_modalities]) => ({ id, pricing: { per_run: 0.1 }, architecture: { input_modalities } })),
  };
  const ran = async (graph) => new Workflow(graph, { apiKey: "k", quiet: true, catalog: catalogs, fetch: async () => { throw new Error("reached"); } })
    .run({}).then(() => null, (e) => (e.result ? "started" : "refused"));

  const text = (type, fields, k) => {
    const graph = { v: 1, ...one(type, fields) };
    const bad = checkGraphSafety(graph, { paid: true }).refusals.filter((r) => r.code === "BAD_FIELD");
    assert.equal(bad.length, k ? 1 : 0, JSON.stringify(bad));
    if (k) assert.match(bad[0].message, new RegExp(`fields\\.${k} must be text`));
    return graph;
  };
  for (const [type, fields, k] of [["llm", { model: "sees", prompt: ["a"] }, "prompt"], ["llm", { model: "sees", prompt: "a", system: { a: 1 } }, "system"],
    ["text", { text: ["a"] }, "text"], ["choice", { options: ["a", "b"], selected: "a" }, "options"]]) {
    assert.equal(await ran(text(type, fields, k)), "refused", k);
  }
  text("text", { text: 5 }, null);

  const wired = (type, port, fields) => ({ nodes: [picture, { id: "n", type, fields }], links: [link("1", "i", "image", "n", port)] });
  for (const [type, port, no, yes] of [["llm", "img1", "blind", "sees"], ["model3d", "image", "words", "both"]]) {
    const refused = wired(type, port, { model: no, prompt: "x" }), fine = wired(type, port, { model: yes, prompt: "x" });
    assert.match(refusalsForQuote(price(refused, catalogs)).map((r) => r.message).join(), /takes no pictures/);
    assert.equal(await ran(refused), "refused");
    assert.deepEqual(refusalsForQuote(price(fine, catalogs)), []);
    assert.equal(await ran(fine), "started");
  }
});
