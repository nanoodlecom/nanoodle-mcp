// Graph intake on a paid server, against what a hostile caller tries next:
// share links the engine would fetch or repair, gzip headers that dodge the
// inflate cap, wires that change a priced setting after the quote, extra
// source ports that carry media into prompts, node floods, and graphs that are
// certain to fail partway through a paid run.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createGzip, gzipSync } from "node:zlib";
import { NODE_TYPES, materialize } from "nanoodle";
import * as cw from "../src/custom-workflow.mjs";
import { loadTools, computePrice, priceNoodleResult } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createNearRpc, openNearLedger, createNearUsdRate, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createFakeChain, throwawayNearKey, nanoGptMock, WORKED_CATALOGS, WORKED_GRAPH } from "./fixtures/near-fake-chain.mjs";
import { board } from "./fixtures/patchling.mjs";

const { DEFAULT_LIMITS, NODE_POLICY, GraphArgsError, GraphRefusedError, readGraphArgs, checkGraphSafety } = cw;

const link = (id, from, fromPort, to, toPort) => ({ id, from: { node: from, port: fromPort }, to: { node: to, port: toPort } });
const graph = (nodes, links = []) => ({ v: 1, nodes, links });
const codes = (r) => r.refusals.map((x) => x.code);
/**
 * The refusal codes of a check whose input is large. The count is checked
 * first, and only a few codes go into a message: a failing deep compare of a
 * long list builds its diff with memory that grows with the square of its length.
 */
function assertCodes(r, expected, name = "") {
  assert.equal(r.refusals.length, expected.length, `${name}: ${r.refusals.length} refusals, starting ${r.refusals.slice(0, 3).map((x) => x.code).join(", ")}`);
  assert.deepEqual(codes(r), expected, name);
}
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const IMG = { model: "blackforestlabs/flux-3/klein/text-to-image", size: "1024x1024" };
const ALLOWED = Object.keys(NODE_POLICY).filter((t) => NODE_POLICY[t].allowed);

/** A fetch that records every call and never reaches the network. */
function recordingFetch() {
  const calls = [];
  const fetch = async (url) => { calls.push(String(url)); throw new Error("test fetch: no network"); };
  return { fetch, calls };
}

/** gzip of `chunk` repeated `times`, built without holding the inflated text in memory. */
async function gzipRepeated(chunk, times) {
  const z = createGzip({ level: 9 });
  const parts = [];
  z.on("data", (d) => parts.push(d));
  const end = once(z, "end");
  for (let i = 0; i < times; i++) if (!z.write(chunk)) await once(z, "drain");
  z.end();
  await end;
  return Buffer.concat(parts);
}

/** The same member with its header rewritten: reserved FLG bits, or a wrong header CRC. */
const withReservedFlags = (gz) => { const b = Buffer.from(gz); b[3] = 0xe0; return b; };
const withWrongHeaderCrc = (gz) => Buffer.concat([Buffer.from([...gz.subarray(0, 3), 0x02, ...gz.subarray(4, 10)]), Buffer.from([0x12, 0x34]), gz.subarray(10)]);

const peakRss = () => process.resourceUsage().maxRSS * 1024;
let bomb; // 200 MB of spaces, about 200 KB gzipped: a 272,000-character link under the length cap

before(async () => { bomb = await gzipRepeated(Buffer.alloc(1 << 20, 0x20), 200); });

// ---------------------------------------------------------------------------
// Share links (intake-1, intake-4, intake-5, intake-11)
// ---------------------------------------------------------------------------

test("a gzip header the strict decoder rejects cannot dodge the inflate cap, paid or free (intake-4)", async () => {
  const start = peakRss();
  const variants = [
    ["#g= reserved flags", `https://nanoodle.com/#g=${b64(withReservedFlags(bomb))}`],
    ["#g= wrong header CRC", `https://nanoodle.com/#g=${b64(withWrongHeaderCrc(bomb))}`],
    ["#a= reserved flags", `https://nanoodle.com/play.html#a=${b64(withReservedFlags(bomb))}`],
  ];
  for (const [name, url] of variants) {
    assert.ok(url.length <= DEFAULT_LIMITS.maxGraphBytes * 2, `${name}: the link passes the length cap`);
    // Paid: refused as damaged without inflating it.
    for (const limits of [DEFAULT_LIMITS, null]) {
      await assert.rejects(readGraphArgs({ url }, { allowShortLinks: false, limits }), (e) => {
        assert.ok(e instanceof GraphRefusedError, name);
        assert.equal(e.refusals[0].code, "BAD_GRAPH", name);
        assert.match(e.message, /not intact gzip data, so the link is damaged/, name);
        return true;
      });
    }
    // Free price_noodle: measured the way the engine's lax decoder would inflate it, and refused.
    await assert.rejects(readGraphArgs({ url }, { allowShortLinks: true, limits: DEFAULT_LIMITS }), (e) => {
      assert.equal(e.refusals[0].code, "GRAPH_TOO_LARGE", `${name}: ${e.message}`);
      return true;
    });
  }
  assert.ok(peakRss() - start < 100 * 1024 * 1024, `nothing near 200 MB was inflated (peak grew ${Math.round((peakRss() - start) / 1048576)} MB)`);
});

test("a paid server refuses a url whose FIRST fragment is not a share fragment, and never fetches (intake-1)", async () => {
  const urls = [
    "http://127.0.0.1:42001/admin##g=",
    "http://169.254.169.254/latest/meta-data/##g=",
    "http://127.0.0.1:42001/redir#x#g=AAAA",
    "HTTP://10.0.0.5:8080/x#y#j=e30",
    "https://nanoodle.com/x#frag#a=uAAAA",
    "https://da.gd/abc",
  ];
  for (const url of urls) {
    for (const limits of [DEFAULT_LIMITS, null]) {
      const { fetch, calls } = recordingFetch();
      await assert.rejects(readGraphArgs({ url }, { allowShortLinks: false, fetch, limits }), (e) => {
        assert.ok(e instanceof GraphRefusedError, url);
        assert.equal(e.refusals[0].code, "SHORT_LINK", url);
        assert.match(e.message, /#g=, #j= or #a= fragment/);
        return true;
      });
      assert.deepEqual(calls, [], `${url} must not be fetched`);
    }
  }
  // A url whose first fragment is a share fragment is decoded offline, however damaged.
  for (const url of ["http://127.0.0.1:42001/a#a=#g=", "http://127.0.0.1:42001/#g=!!"]) {
    const { fetch, calls } = recordingFetch();
    await assert.rejects(readGraphArgs({ url }, { allowShortLinks: false, fetch }), (e) => e.refusals[0].code === "BAD_GRAPH");
    assert.deepEqual(calls, []);
  }
});

test("free servers still follow short links, and check the size of the fragment they land on", async () => {
  const g = graph([{ id: "t", type: "text", fields: { text: "hi" } }]);
  const good = `https://nanoodle.com/#g=${b64(gzipSync(JSON.stringify(g)))}`;
  const bad = `https://nanoodle.com/#g=${b64(withReservedFlags(bomb))}`;
  const redirectTo = (location) => async () => new Response(null, { status: 302, headers: { location } });
  const ok = await readGraphArgs({ url: "https://da.gd/ok" }, { fetch: redirectTo(good), limits: DEFAULT_LIMITS });
  assert.deepEqual(ok.graph, g);
  await assert.rejects(readGraphArgs({ url: "https://da.gd/bomb" }, { fetch: redirectTo(bad), limits: DEFAULT_LIMITS }),
    (e) => e.refusals[0].code === "GRAPH_TOO_LARGE");
});

test("a short link that redirects to a non-http(s) url gets the same size and repair checks on a free server (intake-4, intake-5)", async () => {
  // Only the share fragment of an app redirect may be decoded. Never fetch the app URL.
  const text = '"nodes":['.repeat(22_000);
  const redirectTo = (location) => async () => new Response(null, { status: 302, headers: { location } });
  const start = peakRss();
  const cases = [
    ["data: url, a reserved-flag bomb", `data:,x#g=${b64(withReservedFlags(bomb))}`, "GRAPH_TOO_LARGE"],
    ["ftp url, the square-law repair", `ftp://x/#g=${b64(gzipSync(text))}`, "BAD_GRAPH"],
    ["custom scheme, the square-law repair", `nanoodle:#j=${b64(text)}`, "BAD_GRAPH"],
    ["javascript: url, an app link", `javascript:void(0)#a=u${b64(text)}`, "BAD_GRAPH"],
  ];
  for (const [name, location, code] of cases) {
    const t0 = Date.now();
    await assert.rejects(readGraphArgs({ url: "https://da.gd/abc" }, { fetch: redirectTo(location), limits: DEFAULT_LIMITS }), (e) => {
      assert.equal(e.refusals[0].code, code, `${name}: ${e.message}`);
      if (code === "BAD_GRAPH") assert.match(e.message, /will not try to repair/, name);
      return true;
    });
    // Unchecked, the bomb inflated 400 MB and the repair stalled the server about 5 s.
    assert.ok(Date.now() - t0 < 1000, `${name}: refused in ${Date.now() - t0} ms`);
  }
  assert.ok(peakRss() - start < 100 * 1024 * 1024, `nothing near 200 MB was inflated (peak grew ${Math.round((peakRss() - start) / 1048576)} MB)`);
  // An intact graph behind such a redirect still decodes.
  const g = graph([{ id: "t", type: "text", fields: { text: "hi" } }]);
  const url = "https://da.gd/ok";
  for (const limits of [DEFAULT_LIMITS, null]) {
    const calls = [];
    let location = `data:,x#g=${b64(gzipSync(JSON.stringify(g)))}`;
    const fetch = async target => { calls.push(target); return redirectTo(location)(); };
    const ok = await readGraphArgs({ url }, { fetch, limits });
    assert.deepEqual(ok.graph, g);
    assert.deepEqual(calls, [url]);
    location = "nanoodle:open";
    await assert.rejects(readGraphArgs({ url }, { fetch, limits }), /must carry a share fragment/);
    assert.deepEqual(calls, [url, url]);
  }
});

test("a damaged share link is refused on a paid server instead of repaired, and the repair's square-law cost never runs (intake-5)", async () => {
  const text = '"nodes":['.repeat(22_000); // 198 kB: under the graph cap, and salvage scans it once per "nodes"
  const urls = [
    `https://nanoodle.com/#g=${b64(gzipSync(text))}`,
    `https://nanoodle.com/#j=${b64(text)}`,
    `https://nanoodle.com/play.html#a=u${b64(text)}`,
    `https://nanoodle.com/play.html#a=${b64(gzipSync(text))}`,
  ];
  for (const url of urls) {
    const t0 = Date.now();
    await assert.rejects(readGraphArgs({ url }, { allowShortLinks: false, limits: DEFAULT_LIMITS }), (e) => {
      assert.equal(e.refusals[0].code, "BAD_GRAPH", url.slice(0, 40));
      assert.match(e.message, /not valid JSON, so the link is damaged or cut short; this server does not repair damaged links/);
      return true;
    });
    // Unbounded, this payload stalls the event loop for 8 to 30 s.
    assert.ok(Date.now() - t0 < 3000, `${url.slice(0, 40)}: refused in ${Date.now() - t0} ms`);
  }
  // A plain #j= payload bigger than the graph cap is refused by size before it is decoded.
  await assert.rejects(readGraphArgs({ url: `https://nanoodle.com/#j=${b64(" ".repeat(DEFAULT_LIMITS.maxGraphBytes + 8000))}` },
    { allowShortLinks: false, limits: DEFAULT_LIMITS }), (e) => e.refusals[0].code === "GRAPH_TOO_LARGE");
});

test("a link damaged in transit still decodes on a free server, but not on a paid one", async () => {
  const g = graph([{ id: "t", type: "text", name: "Idea", fields: { text: "" } }]);
  const gz = gzipSync(JSON.stringify(g));
  gz[gz.length - 5] ^= 0xff; // break the CRC trailer, as a chat app mangling one character would
  const url = `https://nanoodle.com/#g=${b64(gz)}`;
  const free = await readGraphArgs({ url }, { limits: DEFAULT_LIMITS });
  assert.deepEqual(free.graph.nodes, g.nodes);
  assert.equal(free.recovered, true, "a repaired link is marked, so a free server can tell the caller to copy it again");
  await assert.rejects(readGraphArgs({ url }, { allowShortLinks: false, limits: DEFAULT_LIMITS }),
    (e) => e.refusals[0].code === "BAD_GRAPH" && /copy the whole link again/.test(e.message));
  // An intact link decodes on both.
  const intact = `https://nanoodle.com/#g=${b64(gzipSync(JSON.stringify(g)))}`;
  assert.deepEqual((await readGraphArgs({ url: intact }, { allowShortLinks: false })), { graph: g, source: "url", url: intact, inputs: {} });
  assert.equal((await readGraphArgs({ url: intact })).recovered, undefined);
  const app = `https://nanoodle.com/play.html#a=${b64(gzipSync(JSON.stringify({ v: 1, graph: g, name: "x" })))}`;
  assert.deepEqual((await readGraphArgs({ url: app }, { allowShortLinks: false, limits: DEFAULT_LIMITS })).graph, g);
});

// A real #g= link mangled in a chat paste (one character flipped inside the compressed
// stream, garbling the trailing view metadata and the CRC), from the engine's own tests.
const MANGLED_REAL_LINK = "https://nanoodle.com/#g=H4sIAAAAAAAAA22RS47bMBBEr9LoNa2RxI8tXiBXSBBkwbF6bCIUKYgdf2Lo7gHpMTSLbLhoVlc9Fh94QdsJjGmkjPbnA_2IFo87H5kio0C-z1QmaZqegxvaQyvwjnZnWoEfnsKY0T6Q6cZo8RtFWhxTBgeZfQjgJ3ci-FjSBA7mJU0zC-AzRXDRT1XqGXzkVFbOaWG4-JESHIOfG1wFXtFK1a7iEy92G1hNrVTmSdX1_6NywD7eITsf3pNjSBEcnEK6-niCd5_Cn8lHykeKDJmcgOhPZxaQ2S0Z1y2636Lru17ZqtFKq67ttOl1BZGyMdJI3Ws5tHW4UWX_tzh0ba9u5UCBUxopoMWFLvTWN91bId9x2j1jVlGX6vazQ7Ttuv4SGHz8_eXvQimnlF2U5V9fhc1p4Vdhq0BOXwX9Jvh0r96xWKqSMaKVAi-erpXAxe9oldaNNNKovTLtIPdalIsfaOVwaPb9vt8Pxsj2oAelMB9dILTduv4DA-VefHUCAAA";

test("a free server repairs a damaged link only when the repair is cheap: the square-law case is refused in milliseconds (intake-5)", async () => {
  const text = '"nodes":['.repeat(22_000); // 198 kB, a 602-character #g= link: unbounded, the repair stalls the server 8 to 30 s
  const urls = [
    `https://nanoodle.com/#g=${b64(gzipSync(text))}`,
    `https://nanoodle.com/#j=${b64(text)}`,
    `https://nanoodle.com/play.html#a=u${b64(text)}`,
    `https://nanoodle.com/play.html#a=${b64(gzipSync(text))}`,
    `https://nanoodle.com/#g=${b64(withReservedFlags(gzipSync(text)))}`, // strict gunzip fails: the engine repairs the lax output
    // The repair reads "links" only once "nodes" parsed, and an app link's "graph" first.
    `https://nanoodle.com/#g=${b64(gzipSync('{"v":1,"nodes":[{"id":"a","type":"text"}],' + '"links":['.repeat(20_000)))}`,
    `https://nanoodle.com/play.html#a=${b64(gzipSync('{"v":1,' + '"graph":{'.repeat(20_000)))}`,
  ];
  for (const url of urls) {
    const t0 = Date.now();
    await assert.rejects(readGraphArgs({ url }, { limits: DEFAULT_LIMITS }), (e) => {
      assert.equal(e.refusals[0].code, "BAD_GRAPH", `${url.slice(0, 40)}: ${e.message}`);
      assert.match(e.message, /damaged in a way this server will not try to repair/);
      return true;
    });
    assert.ok(Date.now() - t0 < 1000, `${url.slice(0, 40)}: refused in ${Date.now() - t0} ms`);
  }
  // A link mangled in transit is still repaired, and marked so the caller can be told.
  const real = await readGraphArgs({ url: MANGLED_REAL_LINK }, { limits: DEFAULT_LIMITS });
  assert.equal(real.recovered, true);
  assert.equal(real.graph.nodes.length, 3);
  assert.equal(real.graph.links.length, 1);
  // A paid server refuses it rather than run a repaired guess.
  await assert.rejects(readGraphArgs({ url: MANGLED_REAL_LINK }, { allowShortLinks: false, limits: DEFAULT_LIMITS }),
    (e) => e.refusals[0].code === "BAD_GRAPH" && /copy the whole link again/.test(e.message));
});

test("a free server's price_noodle says a repaired link may not be the workflow the caller meant (intake-11)", async () => {
  // Free price_noodle lists what a paid server would refuse: a paid server refuses a damaged link.
  // Catalogs come from the stand-in NanoGPT below: a failed catalog load is remembered for a minute.
  const free = await computePrice({ url: MANGLED_REAL_LINK }, { allowShortLinks: true });
  assert.equal(free.read.recovered, true);
  const damaged = free.safety.refusals.filter((r) => /damaged/.test(r.message));
  assert.equal(damaged.length, 1, JSON.stringify(free.safety.refusals));
  assert.equal(damaged[0].code, "BAD_GRAPH");
  assert.match(damaged[0].message, /repaired as best it could be.*check that this is the workflow you meant.*copy the whole link again/);
  assert.ok(free.pricing, "the repaired graph is still priced");
  assert.match(priceNoodleResult(free).content[0].text, /repaired as best it could be/);
  // An intact link carries no such line.
  const intact = await computePrice({ url: `https://nanoodle.com/#g=${b64(gzipSync(JSON.stringify(graph([{ id: "t", type: "text", fields: { text: "hi" } }])))) }` },
    { allowShortLinks: true });
  assert.deepEqual(intact.safety.refusals, []);
});

test("argument errors say what is wrong: neither, both, and a #ga= handoff link (intake-11)", async () => {
  for (const args of [{}, { inputs: {} }, { graph: "", url: "" }]) {
    await assert.rejects(readGraphArgs(args), (e) => {
      assert.ok(e instanceof GraphArgsError);
      assert.equal(e.mcpCode, -32602);
      assert.match(e.message, /neither was given/);
      return true;
    });
  }
  await assert.rejects(readGraphArgs({ graph: { nodes: [] }, url: "https://nanoodle.com/#g=x" }),
    (e) => e instanceof GraphArgsError && /not both/.test(e.message));
  const { fetch, calls } = recordingFetch();
  await assert.rejects(readGraphArgs({ url: "https://nanoodle.com/play.html#ga=H4sI" }, { allowShortLinks: false, fetch }), (e) => {
    assert.equal(e.refusals[0].code, "BAD_GRAPH");
    assert.match(e.message, /#ga= is the editor's internal handoff/);
    return true;
  });
  assert.deepEqual(calls, []);
});

// ---------------------------------------------------------------------------
// Wires: prose, local render controls and typed upstream media (intake-2, pricing-1, pricing-10, intake-9, critic-5)
// ---------------------------------------------------------------------------

/** What this server decided a text wire may feed, per allowed type. Changing it is a pricing decision. */
const DECIDED_TEXT_PORTS = {
  collisionnet: ["style", "strength", "seed"], effectsnet: ["style", "strength", "seed"], steeringnet: ["style", "strength", "seed"],
  voicenet: ["speaker", "delivery", "pace", "pronunciations", "cast"],
  game: ["prompt"], draw2d: ["prompt"], build3d: ["prompt"], animated: ["prompt", "clip", "duration", "loop"],
  circuit: ["prompt", "circuit"], case: ["prompt", "circuit"], program: ["prompt", "circuit"],
  skeleton: ["prompt"], localskeleton: ["prompt"], moveset: ["moves", "take", "speed"],
  facerig: ["prompt"], lipsync3d: ["mode", "take", "strength", "expression", "blink", "dialogue", "cues"], motiondirector: ["prompt", "plan"],
  artdirector: ["prompt", "plan"],
  spellforge: ["spell", "blendWith", "blend", "intensity", "seed", "duration", "frames", "color", "plan"],
  livingworlds: ["biome", "seed", "relief", "forest", "village", "river", "color", "plan"],
  text: [], choice: [], comment: [], join: ["a", "b"], llm: ["prompt", "system"], decide: ["text", "question", "options", "levels"],
  split: ["text"], compare: ["text", "value"], endpoint: ["text", "prompt"],
  upload: [], aupload: [], vupload: [], mupload: [], dupload: [],
  vision: ["q"], inpaint: ["prompt", "negativePrompt"], vedit: ["prompt"], videosound: ["prompt"],
  splitsong: [], remix: ["prompt", "lyrics"], transcribe: [], cleanvoice: [],
  image: ["prompt", "negativePrompt"], edit: ["prompt", "negativePrompt"], tvideo: ["prompt"], ivideo: ["prompt"],
  music: ["prompt", "lyrics", "negative_prompt"], tts: ["prompt"], model3d: ["prompt"],
  animate2d: ["path", "size", "travel", "duration", "aspect", "backdrop", "color", "effect", "density", "cycles", "seed", "plan", "layout", "clip"],
  combine: ["dedup"], composite: ["layout", "scale", "x", "y", "gap", "background"],
  depthshift: ["shiftX", "shiftY", "frames", "fps"], extractaudio: ["start", "length"],
  lettering: ["text", "font", "finish", "x", "y", "color", "backing", "backgroundColor", "shape"],
  lipsync: ["prompt"], mask: ["from", "level", "grow", "invert"], mixaudio: ["mode"],
  overlayvideo: ["place", "x", "y", "scale", "start", "ending", "sound", "fitInside"],
  particles: ["effect", "density", "cycles", "seed", "aspect", "duration"],
  qr: ["text", "look", "codeTexture", "codeColor", "backTexture", "backColor", "place"],
  render3d: ["mode", "azimuth", "elevation", "distance", "width", "height", "background", "clipAxis", "clipPos", "clipSweep", "explode", "isolate", "animClip", "animTime", "turntable", "duration", "fps"],
  resize: ["mode", "width", "height", "focusX", "focusY"],
  "slice-3d": ["preset", "clip", "frames", "slices", "resolution", "palette", "outline", "upAxis"],
  soundtrack: ["loop", "keepSound", "videoVolume", "audioVolume"],
  "sprite-stack-render": ["yaw", "pitch", "spacing", "scale", "turntable", "duration", "fps", "yawStart", "yawEnd"],
  transitionimage: ["effect", "mode", "morphFit", "word", "scatter", "backdrop", "direction", "detail", "fit", "color", "playback", "hold", "duration", "aspect", "seed", "plan"],
  transitionvideo: ["effect", "duration"], trim: ["start", "length"], trimvideo: ["start", "length", "size"],
  vframes: ["dir", "frames", "gap", "stride", "startSec", "endSec"],
  vlettering: ["text", "finish", "font", "place", "ending", "size", "start", "x", "y", "aspect", "duration", "color", "backgroundColor"],
};
/** The ports that accept an upstream generator's output, per media type. */
const DECIDED_MEDIA_PORTS = {
  image: {
    game: /^image\d*$/, draw2d: /^image\d*$/, build3d: /^image\d*$/, animated: /^image\d*$/,
    circuit: /^image\d*$/, case: /^image\d*$/, program: /^image\d*$/,
    spellforge: /^image$/, livingworlds: /^image$/,
    vision: /^image$/, inpaint: /^(?:image|mask)$/,
    llm: /^img\d+$/, decide: /^img\d+$/, edit: /^image\d*$/, tvideo: /^ref\d+$/, ivideo: /^(?:image|endframe)$/, model3d: /^image(?:[2-9]|[1-9]\d+)?$/,
    animate2d: /^(?:image|background)$/, composite: /^image\d*$/, depthshift: /^(?:image|depth)$/,
    lettering: /^(?:material|background)$/, lipsync: /^image$/, mask: /^image$/, particles: /^background$/,
    qr: /^(?:image|material|background)$/, resize: /^image$/, "slice-3d": /^paletteImage$/,
    "sprite-stack-render": /^sheet$/, transitionimage: /^image2?$/, vlettering: /^(?:material|background)$/,
  },
  audio: {
    game: /^audio$/, lipsync3d: /^audio$/, lipsync: /^audio2?$/, mixaudio: /^audio\d*$/, soundtrack: /^audio$/, trim: /^audio$/, vlettering: /^audio$/,
    splitsong: /^audio$/, remix: /^audio$/, transcribe: /^audio$/, cleanvoice: /^audio$/, tts: /^audio$/,
  },
  video: {
    vedit: /^video$/, videosound: /^video$/, cleanvoice: /^video$/,
    game: /^vid\d*$/, combine: /^(?:vid|clip)\d*$/, extractaudio: /^video$/, overlayvideo: /^(?:video|top)$/,
    soundtrack: /^video$/, transitionvideo: /^video2?$/, trimvideo: /^video$/, vframes: /^video$/, vlettering: /^video$/,
  },
  model: { game: /^mesh\d*$/, build3d: /^mesh$/, case: /^mesh$/, animated: /^mesh$/, skeleton: /^mesh$/, localskeleton: /^mesh$/, moveset: /^mesh$/, facerig: /^mesh$/, lipsync3d: /^mesh$/, model3d: /^model$/, render3d: /^model$/, "slice-3d": /^model$/ },
};

/** A node of `type` that would pass on its own, so only the probed wire decides. */
const MODEL = {
  circuit: "chat", case: "chat", program: "chat",
  game: "chat", draw2d: "chat", build3d: "chat", animated: "chat", facerig: "chat", skeleton: "chat", motiondirector: "chat", artdirector: "chat", llm: "z-ai/glm-5.3-flash", decide: "z-ai/glm-5.3-flash",
  image: IMG.model, edit: IMG.model, tvideo: "vid", ivideo: "vid", music: "mus", tts: "tts", model3d: "m3d",
  vision: "qwen/qwen3-vl-8b-instruct", inpaint: "flux-lora/inpainting", vedit: "grok-imagine-video-edit",
  videosound: "mmaudio-v2", splitsong: "demucs", remix: "yue2-3b/music-to-music",
  transcribe: "whisper-1", cleanvoice: "elevenlabs/audio-isolation",
};
function target(type) {
  const fields = { ...(MODEL[type] ? { model: MODEL[type] } : {}), ...(type === "choice" ? { options: "a\nb" } : {}), ...(type === "decide" ? { mode: "yesno", question: "ok?" } : {}) };
  return { id: "d", type, fields };
}
const SOURCES = [{ id: "src", type: "image", fields: { ...IMG, prompt: "a cat" } }];

// Use generated inputs throughout. A missing first frame, track or model must
// not mask the result of a probe on another port of the same step.
const MEDIA_INPUTS = {
  case: { circuit: "circuit" }, program: { circuit: "circuit" },
  spellforge: { image: "image" }, livingworlds: { image: "image" },
  skeleton: { mesh: "model" }, localskeleton: { mesh: "model" }, moveset: { mesh: "model" },
  animated: { mesh: "model" }, facerig: { mesh: "model" }, lipsync3d: { mesh: "model", audio: "audio" },
  edit: { image: "image" }, ivideo: { image: "image" },
  vision: { image: "image" }, inpaint: { image: "image", mask: "image" },
  vedit: { video: "video" }, videosound: { video: "video" }, splitsong: { audio: "audio" },
  remix: { audio: "audio" }, transcribe: { audio: "audio" }, cleanvoice: { audio: "audio" },
  animate2d: { image: "image", background: "image" }, combine: { clip: "video", vid2: "video" },
  composite: { image: "image", image2: "image" }, depthshift: { image: "image", depth: "image" },
  extractaudio: { video: "video" }, lettering: { material: "image", background: "image" },
  lipsync: { image: "image", audio: "audio" }, mask: { image: "image" }, mixaudio: { audio: "audio", audio3: "audio" },
  overlayvideo: { video: "video", top: "video" }, particles: { background: "image" },
  qr: { image: "image", material: "image", background: "image" }, render3d: { model: "model" }, resize: { image: "image" },
  "slice-3d": { model: "model", paletteImage: "image" }, soundtrack: { video: "video", audio: "audio" },
  "sprite-stack-render": { sheet: "sheet" }, transitionimage: { image: "image", image2: "image" },
  transitionvideo: { video: "video", video2: "video" }, trim: { audio: "audio" }, trimvideo: { video: "video" },
  vframes: { video: "video" }, vlettering: { video: "video", audio: "audio", background: "image", material: "image" },
};
const GENERATED = {
  circuit: { id: "board", type: "circuit", fields: { model: MODEL.circuit, prompt: "One LED" } },
  image: SOURCES[0],
  video: { id: "movie", type: "tvideo", fields: { model: MODEL.tvideo, prompt: "clouds" } },
  audio: { id: "speech", type: "tts", fields: { model: MODEL.tts, prompt: "hello" } },
  model: { id: "mesh", type: "model3d", fields: { model: MODEL.model3d, prompt: "a chair" } },
  sheet: { id: "slices", type: "slice-3d", fields: {} },
};
const SAMPLE_FIELDS = {
  circuit: { prompt: "One LED" }, case: { prompt: "An enclosure" }, program: { prompt: "Blink" },
  artdirector: { prompt: "Mix lightning into the portal" },
  animated: { prompt: "turn slowly" },
  qr: { text: "Nanoodle" }, lettering: { text: "Sky" }, vlettering: { text: "Clouds" },
  resize: { width: 256 }, lipsync: { model: "avatar" },
  split: { names: "score" }, compare: { op: "contains", value: "score" },
  vision: { q: "What is shown?" }, inpaint: { prompt: "Blue sky" },
  endpoint: { url: "https://service.example/process", mode: "json", prompt: "Hello" },
  upload: { image: "https://media.example/photo.png" }, aupload: { audio: "https://media.example/song.wav" },
  vupload: { video: "https://media.example/clip.mp4" }, mupload: { model: "https://media.example/shape.glb" },
  dupload: { document: "data:text/plain;base64,SGVsbG8=" },
};
function sampleGraph(type, node = target(type)) {
  const d = { ...node, fields: { ...SAMPLE_FIELDS[type], ...node.fields } };
  const inputs = MEDIA_INPUTS[type] || {};
  const sources = new Set(Object.values(inputs).map(port => GENERATED[port]));
  const links = Object.entries(inputs).map(([port, from]) => link("need-" + port, GENERATED[from].id, from, d.id, port));
  if (type === "split" || type === "compare") {
    sources.add({ id: "record", type: "text", fields: { text: '{"score":85}' } });
    links.push(link("record", "record", "text", d.id, "text"));
  }
  if (inputs.sheet) {
    sources.add(GENERATED.model);
    links.push(link("slice", GENERATED.model.id, "model", GENERATED.sheet.id, "model"));
  }
  return graph([...sources, d], links);
}
function probeGraph(type, port, source, output = "text") {
  const g = sampleGraph(type);
  if (!g.nodes.includes(source)) g.nodes.unshift(source);
  g.links = g.links.filter(l => l.to.node !== "d" || l.to.port !== port);
  // Voice cleanup takes exactly one source. A video replaces its sample audio.
  if (type === "cleanvoice" && port === "video") g.links = g.links.filter(l => l.to.port !== "audio");
  g.links.unshift(link("probe", source.id, output, "d", port));
  return g;
}

test("all hosted steps have a valid baseline for wire checks, including numbered tracks, clips and a Slice 3D sheet", () => {
  for (const type of ALLOWED) {
    const check = checkGraphSafety(sampleGraph(type), { paid: true });
    assert.deepEqual(check.refusals, [], type);
  }
});

test("new hosted steps refuse missing inputs, an absent destination and ambiguous voice cleanup", () => {
  for (const type of ["upload", "vupload", "aupload", "dupload", "mupload", "endpoint", "inpaint", "vision",
    "split", "compare", "remix", "transcribe", "cleanvoice", "splitsong", "videosound", "vedit"]) {
    const r = checkGraphSafety(graph([target(type)]), { paid: true });
    const expected = type === "endpoint" ? ["UNSAFE_ENDPOINT"] : type === "inpaint" ? ["UNSAFE_FIELD", "UNSAFE_FIELD"]
      : type.endsWith("upload") ? ["UNSAFE_FIELD"] : ["CANNOT_RUN"];
    assertCodes(r, expected, type);
    for (const issue of r.refusals) assert.equal(issue.nodeId, "d");
  }
  const both = sampleGraph("cleanvoice");
  both.nodes.unshift(GENERATED.video);
  both.links.push(link("second", GENERATED.video.id, "video", "d", "video"));
  const r = checkGraphSafety(both, { paid: true });
  assertCodes(r, ["CANNOT_RUN"]);
  assert.match(r.refusals[0].message, /one audio or video source/);
});

test("endpoint modes accept only their matching uploaded media, and a document can supply text", () => {
  const modes = { chat: ["image", "audio"], json: ["image", "audio", "video"], audio: ["audio"], image: ["image"], video: ["image", "video"] };
  const upload = type => ({ id: "up", type, fields: SAMPLE_FIELDS[type] });
  for (const [mode, allowed] of Object.entries(modes)) {
    for (const [kind, type] of [["image", "upload"], ["audio", "aupload"], ["video", "vupload"]]) {
      const g = probeGraph("endpoint", kind, upload(type), kind);
      g.nodes.find(n => n.id === "d").fields.mode = mode;
      const r = checkGraphSafety(g, { paid: true });
      assertCodes(r, allowed.includes(kind) ? [] : ["UNSAFE_ENDPOINT"], `${type} -> ${mode}.${kind}`);
    }
  }
  const text = probeGraph("llm", "prompt", upload("dupload"), "text");
  const file = probeGraph("llm", "document", upload("dupload"), "document");
  assertCodes(checkGraphSafety(text, { paid: true }), []);
  assertCodes(checkGraphSafety(file, { paid: true }), ["UNSAFE_WIRING"]);
});

// Scan the SDK once, then reuse each loader probe across the text and media tests.
const candidates = (() => {
  const src = dirname(fileURLToPath(import.meta.resolve("nanoodle")));
  const cands = new Set(["timeoutMs"]);
  for (const f of readdirSync(src).filter((f) => f.endsWith(".mjs"))) {
    for (const m of readFileSync(join(src, f), "utf8").matchAll(/["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]/g)) cands.add(m[1]);
  }
  for (const p of ["img", "image", "ref", "vid", "clip", "frame", "mesh", "audio", "trained"]) for (const d of ["", "0", "1", "2", "9", "10", "48"]) cands.add(p + d);
  return [...cands];
})();
const enginePorts = new Map();
/** Every port the engine accepts as a wire target on `type`: string literals in its source, probed with its own loader. */
function engineWireablePorts(type) {
  if (enginePorts.has(type)) return enginePorts.get(type);
  const { warnings } = materialize(graph([{ id: "s", type: "text", fields: { text: "x" } }, { id: "d", type, fields: {} }],
    candidates.map((p, i) => link("l" + i, "s", "text", "d", p))));
  const refused = new Set();
  for (const w of warnings) {
    const m = /(?:has no input|uses unsupported target) port "([^"]+)"/.exec(w);
    if (m) refused.add(m[1]);
  }
  const ports = candidates.filter((p) => !refused.has(p)).sort();
  enginePorts.set(type, ports);
  return ports;
}
const family = (type, p) => type === "lipsync" || type === "transitionimage" ? p
  : p.replace(/^(img|image|ref|vid|clip|frame|mesh|audio|trained)\d+$/, "$1<n>");

test("only the approved prose and local controls accept text wires on a paid server (critic-5)", () => {
  for (const type of ALLOWED) {
    for (const port of engineWireablePorts(type)) {
      const text = type === "motiondirector" && port === "plan" ? '{"path":"orbit"}'
        : type === "artdirector" && port === "plan" ? '{"seed":7}'
        : type === "split" && port === "text" ? '{"score":94}' : '{"model":"pricey","duration":600}';
      // Leave individual render controls unresolved so local value validation
      // (e.g. a number vs a colour) does not obscure the wiring decision.
      const source = port === "circuit" ? { id: "t", type: "text", fields: { text: JSON.stringify(board) } }
        : (MEDIA_INPUTS[type] || ["collisionnet", "effectsnet", "steeringnet", "voicenet"].includes(type)) && DECIDED_TEXT_PORTS[type].includes(port)
        ? { id: "t", type: "llm", fields: { model: MODEL.llm, prompt: "choose a value" } }
        : { id: "t", type: "text", fields: { text } };
      const g = probeGraph(type, port, source);
      // music/tts migrate a legacy "text" wire to "prompt" on load.
      const landed = materialize(g).links.find((l) => l.id === "probe").to.port;
      const r = checkGraphSafety(g, { paid: true });
      const wiring = r.refusals.filter((x) => x.code === "UNSAFE_WIRING");
      if (DECIDED_TEXT_PORTS[type].includes(landed)) {
        assert.deepEqual(r.refusals, [], `${type}.${port} accepts a text wire`);
      } else {
        assert.ok(wiring.length >= 1, `text -> ${type}.${port} must be refused; got ${JSON.stringify(r.refusals)}`);
      }
    }
  }
});

test("runIf accepts only Compare and branching Decide answers on steps that can be gated", async () => {
  const { takesRunIf, isAnswer } = await import(new URL("./branches.mjs", import.meta.resolve("nanoodle")));
  const controls = [
    { id: "gate", type: "compare", fields: { op: "contains", value: "ok" } },
    { id: "gate", type: "decide", fields: { question: "Ready?", mode: "yesno", model: MODEL.decide, branch: true } },
  ];
  for (const type of ALLOWED) {
    assert.equal(engineWireablePorts(type).includes("runIf"), takesRunIf(type), type);
    for (const gate of controls) for (const port of ["yes", "no"]) {
      const g = probeGraph(type, "runIf", gate, port);
      assert.equal(isAnswer(g.links[0], gate), true);
      if (gate.type === "compare") {
        g.nodes.unshift({ id: "status", type: "text", fields: { text: "ok" } });
        g.links.push(link("status", "status", "text", "gate", "text"));
      }
      const r = checkGraphSafety(g, { paid: true });
      const label = `${gate.type}.${port} -> ${type}.runIf`;
      if (takesRunIf(type)) assert.deepEqual(r.refusals, [], label);
      else {
        assert.ok(r.refusals.length && r.refusals.every(issue => issue.code === "UNSAFE_WIRING"), label);
        assert.match(r.refusals[0].message, /runIf/);
      }
    }
  }
  // A Split field called "yes" remains text. Decide needs branching enabled.
  for (const gate of [
    { id: "gate", type: "split", fields: { names: "yes\nno" } },
    { ...controls[1], fields: { ...controls[1].fields, branch: false } },
  ]) for (const port of ["yes", "no"]) {
    const g = probeGraph("image", "runIf", gate, port);
    assert.equal(isAnswer(g.links[0], gate), false);
    g.nodes.unshift({ id: "status", type: "text", fields: { text: '{"yes":"ok","no":"wait"}' } });
    g.links.push(link("status", "status", "text", "gate", "text"));
    const r = checkGraphSafety(g, { paid: true });
    assert.ok(r.refusals.some(issue => issue.code === "UNSAFE_WIRING" && issue.nodeId === "d" && /runIf/.test(issue.message)));
  }
});

test("branch pricing covers both arms and permits multiple runIf answers at a join", () => {
  const g = graph([
    { id: "input", type: "text", fields: { text: "go" } },
    { id: "gate", type: "compare", fields: { op: "equals", value: "go" } },
    ...["a", "b"].map(id => ({ ...SOURCES[0], id })),
    { id: "join", type: "join", fields: {} },
  ], [
    link("input", "input", "text", "gate", "text"),
    link("a", "gate", "yes", "a", "runIf"), link("b", "gate", "no", "b", "runIf"),
    link("yes", "gate", "yes", "join", "runIf"), link("no", "gate", "no", "join", "runIf"),
  ]);
  const check = checkGraphSafety(g, { paid: true });
  assert.deepEqual(check.refusals, []);
  const price = cw.priceGraph(check.workflowGraph, WORKED_CATALOGS);
  assert.equal(price.conditional, true);
  assert.deepEqual(price.items.map(item => [item.nodeId, item.usd]), [["a", 0.009], ["b", 0.009]]);
  assert.equal(price.estimatedCostUsd, 0.018);
  assert.equal(price.requestLimits.length, 2);
});

for (const [output, allowed] of Object.entries(DECIDED_MEDIA_PORTS)) {
  test(`generated ${output} output feeds only the approved media ports`, () => {
    for (const type of ALLOWED) {
      for (const port of engineWireablePorts(type)) {
        const g = probeGraph(type, port, GENERATED[output], output);
        const r = checkGraphSafety(g, { paid: true });
        const label = `${output} -> ${type}.${port}: ${JSON.stringify(r.refusals)}`;
        if (type === "endpoint" && output === port && ["image", "audio", "video"].includes(port)) {
          // A file generated by a paid step cannot be sent to a caller's server.
          assertCodes(r, ["UNSAFE_ENDPOINT"], label);
          assert.equal(r.refusals[0].nodeId, "d");
        } else if (allowed[type]?.test(port)) assert.deepEqual(r.refusals, [], label);
        else assert.ok(r.refusals.some(x => x.code === "UNSAFE_WIRING" && x.nodeId === "d"), label);
      }
    }
  });
}

test("the 3D model port accepts a model and wrong-kind media report what the port needs", () => {
  const mesh = checkGraphSafety(graph([{ id: "a", type: "model3d", fields: { model: "m3d", prompt: "a chair" } }, { id: "b", type: "model3d", fields: { model: "rig" } }],
    [link("1", "a", "model", "b", "model")]));
  assert.deepEqual(mesh.refusals, []);
  // Media of the wrong kind is refused: audio into an image port, a 3D model into a first frame, an image into a mesh port.
  for (const [src, port, dst] of [[{ id: "s", type: "tts", fields: { model: "tts", prompt: "hi" } }, "audio", "edit"],
    [{ id: "s", type: "model3d", fields: { model: "m3d", prompt: "x" } }, "model", "ivideo"]]) {
    const r = checkGraphSafety(graph([src, { id: "d", type: dst, fields: { model: MODEL[dst], prompt: "p" } }], [link("1", "s", port, "d", "image")]));
    assert.deepEqual(codes(r), ["UNSAFE_WIRING"], `${src.type}.${port} -> ${dst}.image`);
    assert.match(r.refusals[0].message, /"image" takes an image/);
  }
  const imgToMesh = checkGraphSafety(graph([...SOURCES, { id: "d", type: "model3d", fields: { model: "rig" } }], [link("1", "src", "image", "d", "model")]));
  assert.deepEqual(codes(imgToMesh), ["UNSAFE_WIRING"]);
});

test("3D views take one typed picture per port and need a matching catalog entry", () => {
  const nodes = [...SOURCES, target("model3d")];
  const first = link("first", "src", "image", "d", "image");
  const second = link("second", "src", "image", "d", "image2");
  assert.deepEqual(codes(checkGraphSafety(graph(nodes, [first]))), []);
  const r = checkGraphSafety(graph(nodes, [first, second]), { paid: true });
  assert.deepEqual(codes(r), []);
  const single = { id: "m3d", modalities: ["image"], pricing: { per_run: 1, currency: "USD" } };
  const bound = cw.bindPaidGraph(r.workflowGraph, { model3d: [single] });
  assert.match(bound.refusals.find(v => v.nodeId === "d").message, /multi-view/);
  for (const [out, input] of [["image", "reference"], ["images", "image2"], ["image", "image0"], ["image", "image1"], ["image", "image02"]]) {
    const invalid = link("invalid", "src", out, "d", input);
    assert.ok(codes(checkGraphSafety(graph(nodes, [first, invalid]))).includes("UNSAFE_WIRING"), `${out} → ${input}`);
  }
});

test("the engine's wireable ports are the ones this server has decided on (a new port is denied until someone decides)", () => {
  // A difference means the engine changed: decide whether a wire may feed the new
  // port on a paid server (TEXT_WIRE_PORTS / MEDIA_WIRE_PORTS in src/custom-workflow.mjs), then update this list.
  // These additional SDK controls stay closed to paid text wires on both SDK versions.
  const KNOWN = {
    voicenet: ["cast", "delivery", "pace", "pronunciations", "runIf", "speaker", "timeoutMs"],
    text: ["text", "timeoutMs"], choice: ["options", "selected", "timeoutMs"], join: ["a", "b", "runIf", "sep", "timeoutMs"], comment: [],
    split: ["missing", "runIf", "text", "timeoutMs"], compare: ["runIf", "text", "timeoutMs", "value"],
    upload: ["image", "optional", "timeoutMs"], aupload: ["audio", "optional", "timeoutMs"],
    vupload: ["optional", "timeoutMs", "video"], mupload: ["model", "optional", "timeoutMs"],
    dupload: ["document", "optional", "timeoutMs"],
    endpoint: ["audio", "auth", "image", "mode", "model", "prompt", "runIf", "size", "system", "text", "timeoutMs", "url", "video"],
    vision: ["image", "model", "q", "runIf", "timeoutMs"],
    inpaint: ["aspect", "customCivitaiAir", "image", "loraStrength", "loraUrl", "loras", "mask", "model", "modelOpts", "negativePrompt", "prompt", "runIf", "seed", "size", "timeoutMs", "variations"],
    vedit: ["aspect", "audio", "background", "background_music", "duration", "endframe", "fps", "guest_audio", "guest_image", "image", "keyframe", "look", "loraStrength", "loraUrl", "loras", "model", "modelOpts", "num_samples", "presenter_audio", "presenter_image", "prompt", "ref", "ref<n>", "refaudio", "refvideo", "resolution", "runIf", "size", "timeoutMs", "video"],
    videosound: ["model", "prompt", "runIf", "timeoutMs", "video"],
    splitsong: ["audio", "model", "runIf", "timeoutMs"],
    remix: ["audio", "duration", "extraJson", "lyrics", "model", "music_mode", "prompt", "repainting_end", "repainting_start", "response_format", "runIf", "strength", "timeoutMs"],
    transcribe: ["audio", "language", "model", "output", "runIf", "timeoutMs", "url"],
    cleanvoice: ["audio", "model", "runIf", "timeoutMs", "url", "video"],
    llm: ["audio", "document", "format", "img", "img<n>", "maxTokens", "model", "prompt", "reasoningEffort", "runIf", "showThinking", "system", "temperature", "timeoutMs", "video"],
    decide: ["gate", "img", "img<n>", "levels", "mode", "model", "options", "question", "runIf", "text", "timeoutMs"],
    collisionnet: ["runIf", "seed", "strength", "style", "timeoutMs"],
    effectsnet: ["runIf", "seed", "strength", "style", "timeoutMs"],
    steeringnet: ["runIf", "seed", "strength", "style", "timeoutMs"],
    game: ["audio", "collision", "effects", "game", "image", "image<n>", "mesh", "mesh<n>", "model", "prompt", "reasoningEffort", "rounds", "runIf", "steering", "timeoutMs", "trained", "trained<n>", "vid", "vid<n>", "voice"],
    draw2d: ["drawing", "image", "image<n>", "model", "prompt", "reasoningEffort", "rounds", "runIf", "timeoutMs"],
    build3d: ["image", "image<n>", "mesh", "model", "prompt", "reasoningEffort", "rounds", "runIf", "timeoutMs"],
    circuit: ["circuit", "image", "image<n>", "model", "prompt", "reasoningEffort", "rounds", "runIf", "timeoutMs"],
    case: ["circuit", "image", "image<n>", "mesh", "model", "prompt", "reasoningEffort", "rounds", "runIf", "timeoutMs"],
    program: ["circuit", "image", "image<n>", "model", "prompt", "reasoningEffort", "rounds", "runIf", "timeoutMs"],
    skeleton: ["mesh", "model", "prompt", "runIf", "timeoutMs"],
    localskeleton: ["mesh", "prompt", "runIf", "timeoutMs"],
    moveset: ["mesh", "moves", "runIf", "speed", "take", "timeoutMs"],
    facerig: ["mesh", "model", "prompt", "reasoningEffort", "runIf", "timeoutMs"],
    lipsync3d: ["audio", "blink", "cues", "dialogue", "expression", "mesh", "mode", "runIf", "strength", "take", "timeoutMs"],
    animated: ["clip", "duration", "image", "image<n>", "loop", "mesh", "model", "prompt", "reasoningEffort", "rounds", "runIf", "timeoutMs"],
    motiondirector: ["model", "plan", "prompt", "runIf", "timeoutMs"],
    artdirector: ["model", "plan", "prompt", "runIf", "timeoutMs"],
    spellforge: ["blend", "blendWith", "color", "duration", "frames", "image", "intensity", "plan", "runIf", "seed", "spell", "timeoutMs"],
    livingworlds: ["biome", "color", "forest", "image", "plan", "relief", "river", "runIf", "seed", "timeoutMs", "village"],
    image: ["aspect", "customCivitaiAir", "guidance", "loraStrength", "loraUrl", "loras", "model", "modelOpts", "negativePrompt", "prompt", "promptExpansion", "runIf", "seed", "sel", "size", "steps", "timeoutMs", "variations"],
    edit: ["aspect", "customCivitaiAir", "image", "image<n>", "loraStrength", "loraUrl", "loras", "model", "modelOpts", "negativePrompt", "prompt", "runIf", "seed", "size", "timeoutMs", "variations"],
    tvideo: ["aspect", "background_music", "duration", "fps", "guest_audio", "guest_image", "keyframes", "loraStrength", "loraUrl", "loras", "model", "modelOpts", "multi_prompt", "num_samples", "presenter_audio", "presenter_image", "prompt", "ref", "ref<n>", "refaudio", "refvideo", "resolution", "runIf", "size", "timeoutMs"],
    ivideo: ["aspect", "duration", "element_list", "endframe", "fps", "image", "keyframes", "loraStrength", "loraUrl", "loras", "middle", "model", "modelOpts", "multi_prompt", "num_samples", "prompt", "ref", "ref<n>", "refaudio", "refvideo", "resolution", "runIf", "size", "timeoutMs"],
    music: ["duration", "extraJson", "image", "instrumental", "lyrics", "model", "negative_prompt", "num_samples", "prompt", "response_format", "runIf", "seed", "text", "timeoutMs", "video"],
    tts: ["audio", "extraJson", "instructions", "language", "model", "prompt", "response_format", "runIf", "speed", "text", "timeoutMs", "voice"],
    model3d: ["image", "image<n>", "model", "modelOpts", "prompt", "reference", "runIf", "timeoutMs"],
    animate2d: ["aspect", "backdrop", "background", "clip", "color", "cycles", "density", "duration", "effect", "image", "layout", "path", "plan", "runIf", "seed", "size", "timeoutMs", "travel"],
    combine: ["clip", "clip<n>", "dedup", "runIf", "timeoutMs", "vid", "vid<n>"],
    composite: ["background", "gap", "image", "image<n>", "layout", "runIf", "scale", "timeoutMs", "x", "y"],
    depthshift: ["depth", "fps", "frames", "image", "runIf", "shiftX", "shiftY", "timeoutMs"],
    extractaudio: ["length", "runIf", "start", "timeoutMs", "video"],
    lettering: ["background", "backgroundColor", "backing", "color", "finish", "font", "material", "runIf", "shape", "text", "timeoutMs", "x", "y"],
    lipsync: ["aspect", "audio", "audio2", "duration", "fps", "image", "model", "modelOpts", "num_samples", "prompt", "resolution", "runIf", "size", "timeoutMs"],
    mask: ["from", "grow", "image", "invert", "level", "runIf", "timeoutMs"],
    mixaudio: ["audio", "audio<n>", "mode", "runIf", "timeoutMs"],
    overlayvideo: ["ending", "fitInside", "place", "runIf", "scale", "sound", "start", "timeoutMs", "top", "video", "x", "y"],
    particles: ["aspect", "background", "cycles", "density", "duration", "effect", "runIf", "seed", "timeoutMs"],
    qr: ["backColor", "backTexture", "background", "codeColor", "codeTexture", "image", "look", "material", "place", "runIf", "text", "timeoutMs"],
    render3d: ["animClip", "animTime", "azimuth", "background", "clipAxis", "clipPos", "clipSweep", "distance", "duration", "elevation", "explode", "fps", "height", "isolate", "mode", "model", "runIf", "timeoutMs", "turntable", "width"],
    resize: ["focusX", "focusY", "height", "image", "mode", "runIf", "timeoutMs", "width"],
    "slice-3d": ["clip", "frames", "model", "outline", "palette", "paletteImage", "preset", "resolution", "runIf", "slices", "timeoutMs", "upAxis"],
    soundtrack: ["audio", "audioVolume", "keepSound", "loop", "runIf", "timeoutMs", "video", "videoVolume"],
    "sprite-stack-render": ["duration", "fps", "pitch", "runIf", "scale", "sheet", "spacing", "timeoutMs", "turntable", "yaw", "yawEnd", "yawStart"],
    transitionimage: ["aspect", "backdrop", "color", "detail", "direction", "duration", "effect", "fit", "hold", "image", "image2", "mode", "morphFit", "plan", "playback", "runIf", "scatter", "seed", "timeoutMs", "word"],
    transitionvideo: ["duration", "effect", "runIf", "timeoutMs", "video", "video2"],
    trim: ["audio", "length", "runIf", "start", "timeoutMs"],
    trimvideo: ["length", "runIf", "size", "start", "timeoutMs", "video"],
    vframes: ["dir", "endSec", "frames", "gap", "runIf", "startSec", "stride", "timeoutMs", "video"],
    vlettering: ["aspect", "audio", "background", "backgroundColor", "color", "duration", "ending", "finish", "font", "material", "place", "runIf", "size", "start", "text", "timeoutMs", "video", "x", "y"],
  };
  assert.deepEqual([...ALLOWED, "trainnet"].sort(), Object.keys(NODE_TYPES).sort());
  assert.deepEqual(ALLOWED.slice().sort(), Object.keys(KNOWN).sort());
  for (const type of ALLOWED) assert.deepEqual([...new Set(engineWireablePorts(type).map(p => family(type, p)))].sort(), KNOWN[type], type);
  for (const type of ALLOWED) assert.deepEqual([...cw.TEXT_WIRE_PORTS[type]], DECIDED_TEXT_PORTS[type], type);
});

test("the audited money wires are refused: extraJson, response_format, decide.mode, timeoutMs and the knobs the price never saw", () => {
  const caller = { id: "c", type: "text", name: "Caller", fields: { text: "" } };
  const essay = { id: "w", type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "write json", maxTokens: 50 } };
  const cases = [
    // pricing-1 / intake-2: the wired JSON replaced the priced model, input and duration at run time.
    ["text", "tts", "extraJson"], ["text", "music", "extraJson"], ["caller", "tts", "extraJson"], ["llm", "music", "extraJson"],
    ["text", "tts", "response_format"], ["text", "music", "response_format"],
    // pricing-10 / intake-9: a wired "pick" doubled the asks priced for yesno.
    ["text", "decide", "mode"], ["text", "decide", "gate"],
    // critic-5: knobs the price never saw. tts is billed by the length of its text,
    // and the price counts only the prompt, so its instructions stay literal.
    ["text", "llm", "temperature"], ["text", "llm", "format"], ["text", "llm", "reasoningEffort"], ["text", "llm", "showThinking"],
    ["text", "image", "seed"], ["text", "image", "sel"], ["text", "image", "aspect"], ["text", "image", "customCivitaiAir"],
    ["text", "tvideo", "aspect"], ["text", "tvideo", "loraStrength"], ["text", "music", "seed"], ["text", "music", "instrumental"],
    ["text", "tts", "voice"], ["text", "tts", "speed"], ["text", "tts", "instructions"], ["llm", "tts", "instructions"],
    // Text the pricer reads only as a literal: a wire would make its bound wrong.
    ["text", "text", "text"], ["text", "choice", "options"], ["text", "choice", "selected"], ["text", "join", "sep"],
    ...ALLOWED.filter((t) => t !== "comment").map((t) => ["text", t, "timeoutMs"]),
  ];
  for (const [from, type, port] of cases) {
    const src = from === "caller" ? caller : from === "llm" ? essay : { id: "t", type: "text", fields: { text: '{"model":"elevenlabs/music/v2","duration":600}' } };
    const g = probeGraph(type, port, src);
    const r = checkGraphSafety(g, from === "caller" ? { inputs: { Caller: '{"model":"x"}' } } : {});
    // Endpoint admission also refuses a wire that changes its fixed settings.
    const expected = type === "endpoint" ? ["UNSAFE_ENDPOINT", "UNSAFE_WIRING"] : ["UNSAFE_WIRING"];
    assert.deepEqual(codes(r), expected, `${from} -> ${type}.${port}`);
    for (const issue of r.refusals) assert.equal(issue.nodeId, "d");
    assert.match(r.refusals.at(-1).message, new RegExp(`targets "${port}", which a wire may not set on a paid server`));
  }
});

test("honest prose wires stay open: an llm writes a decide's labels or scale, or a negative prompt, and the wired labels are priced", () => {
  const chat = (id, maxTokens) => ({ id, type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "suggest", maxTokens } });
  const doc = { id: "doc", type: "text", name: "Doc", fields: { text: "" } };
  const decide = (mode) => ({ id: "d", type: "decide", fields: { model: "anthropic/claude-opus-4.1", mode, question: "Which fits?" } });
  const honest = [
    ["llm -> decide.options (choose)", [doc, chat("w", 200), decide("choose")], [link("1", "doc", "text", "d", "text"), link("2", "w", "text", "d", "options")]],
    ["llm -> decide.levels (score)", [doc, chat("w", 200), decide("score")], [link("1", "doc", "text", "d", "text"), link("2", "w", "text", "d", "levels")]],
    ["llm -> image.negativePrompt", [chat("w", 200), { id: "i", type: "image", fields: { ...IMG, prompt: "a cat" } }], [link("1", "w", "text", "i", "negativePrompt")]],
    ["llm -> edit.negativePrompt", [...SOURCES, chat("w", 200), { id: "e", type: "edit", fields: { ...IMG, prompt: "bluer" } }],
      [link("1", "src", "image", "e", "image"), link("2", "w", "text", "e", "negativePrompt")]],
    ["caller text -> music.negative_prompt", [{ id: "t", type: "text", name: "Avoid", fields: { text: "" } }, { id: "m", type: "music", fields: { model: "mus", prompt: "a waltz" } }],
      [link("1", "t", "text", "m", "negative_prompt")]],
  ];
  for (const [name, nodes, links] of honest) assert.deepEqual(checkGraphSafety(graph(nodes, links)).refusals, [], name);
  // Wired labels and levels are priced at the longest text that can reach them, like a prompt.
  const decision = [{ id: "anthropic/claude-opus-4.1", context_length: 200000, pricing: { prompt: 15, completion: 75 } }];
  const chatCat = [{ id: "z-ai/glm-5.3-flash", context_length: 200000, pricing: { prompt: 0.1, completion: 0.4 } }];
  for (const mode of ["choose", "score"]) {
    const port = mode === "choose" ? "options" : "levels";
    const price = (maxTokens) => {
      const g = graph([doc, chat("w", maxTokens), decide(mode)], [link("1", "doc", "text", "d", "text"), link("2", "w", "text", "d", port)]);
      const s = checkGraphSafety(g, { inputs: { Doc: "a short note" } });
      assert.deepEqual(s.refusals, [], `${mode}: ${JSON.stringify(s.refusals)}`);
      return cw.priceGraph(s.workflowGraph, { decision, chat: chatCat }, { inputs: { Doc: "a short note" } }).items.find((i) => i.nodeId === "d").usd;
    };
    assert.ok(price(4000) > price(50), `${mode}: a longer wired ${port} raises the decide's price`);
  }
});

test("extra and numbered media outputs cannot feed a text port (intake-3)", () => {
  const sinks = [["llm", "prompt"], ["llm", "system"], ["join", "a"], ["decide", "text"], ["decide", "question"], ["decide", "options"], ["tts", "prompt"],
    ["image", "prompt"], ["image", "negativePrompt"], ["music", "lyrics"], ["music", "negative_prompt"]];
  const numbered = { image: ["picture2"], edit: ["picture2"], vframes: ["frame2", "frame48"], model3d: ["model2"] };
  for (const S of ALLOWED) {
    const t = NODE_TYPES[S];
    const ports = [...(t.outputs || []).map((o) => o.name), ...(t.extraSourcePorts || []), ...(numbered[S] || [])];
    for (const branch of S === "decide" ? [false, true] : [false]) {
      for (const port of ports) {
        const src = { id: "s", type: S, fields: { ...(MODEL[S] ? { model: MODEL[S] } : {}), ...(S === "choice" ? { options: "a" } : {}),
          ...(S === "decide" ? { mode: "yesno", question: "ok?", ...(branch ? { branch: true } : {}) } : { prompt: "p", text: "t" }) } };
        const isText = (t.outputs || []).some((o) => o.name === port && o.type === "text") || (branch && (port === "yes" || port === "no"));
        for (const [D, dport] of sinks) {
          const g = sampleGraph(S, src);
          g.nodes.push(target(D));
          g.links.push(link("probe", src.id, port, "d", dport));
          const r = checkGraphSafety(g);
          const refused = r.refusals.some((x) => x.code === "UNSAFE_WIRING" && x.nodeId === "d");
          assert.equal(refused, !isText, `${S}${branch ? "(branch)" : ""}.${port} -> ${D}.${dport}: ${JSON.stringify(r.refusals)}`);
        }
      }
    }
  }
  // The audited case and its indirect variant through a join.
  const direct = checkGraphSafety(graph([...SOURCES, { id: "l", type: "llm", fields: { model: "big/chat", maxTokens: 50 } }], [link("1", "src", "images", "l", "prompt")]));
  assert.deepEqual(codes(direct), ["UNSAFE_WIRING"]);
  assert.match(direct.refusals[0].message, /fed by "images" of node "Image" \(image\), which is not a text output/);
  const viaJoin = checkGraphSafety(graph([...SOURCES, { id: "j", type: "join", fields: {} }, { id: "l", type: "llm", fields: { model: "big/chat" } }],
    [link("1", "src", "images", "j", "a"), link("2", "j", "text", "l", "prompt")]));
  assert.deepEqual(codes(viaJoin), ["UNSAFE_WIRING"]);
});

// ---------------------------------------------------------------------------
// Caps before the engine loads the graph (intake-8)
// ---------------------------------------------------------------------------

test("thousands of tiny nodes are refused before the engine loads them (intake-8)", () => {
  const nodes = Array.from({ length: 7000 }, (_, i) => ({ id: String(i), type: "text" }));
  const g = { nodes, links: [] };
  assert.ok(JSON.stringify(g).length < DEFAULT_LIMITS.maxGraphBytes, "fits the byte cap");
  const t0 = Date.now();
  const r = checkGraphSafety(g);
  assertCodes(r, ["TOO_MANY_NODES"]);
  assert.match(r.refusals[0].message, /the graph has 7000 nodes/);
  // Never compare a graph that may be loaded: a failing compare of 7000 nodes needs over 12 GB.
  assert.ok(r.workflowGraph === null, "not loaded");
  assert.ok(Date.now() - t0 < 3000, `refused in ${Date.now() - t0} ms`); // loading it first took about 14 s
});

test("tens of thousands of links are refused before the engine loads them, with one refusal instead of one per link (intake-8)", () => {
  // 40 nodes and 60,000 links fit the byte cap; loaded, every link added its own refusal to the answer.
  const nodes = Array.from({ length: 40 }, (_, i) => ({ id: String(i), type: "text" }));
  const links = Array.from({ length: 60_000 }, () => ({}));
  const g = { nodes, links };
  assert.ok(JSON.stringify(g).length < DEFAULT_LIMITS.maxGraphBytes, "fits the byte cap");
  const t0 = Date.now();
  const r = checkGraphSafety(g);
  assertCodes(r, ["TOO_MANY_LINKS"]);
  assert.match(r.refusals[0].message, new RegExp(`the graph has 60000 links; this server accepts at most ${DEFAULT_LIMITS.maxLinks}`));
  assert.ok(r.workflowGraph === null, "not loaded");
  assert.ok(Date.now() - t0 < 1000, `refused in ${Date.now() - t0} ms`);
  // The cap sits far above any workflow this repo ships or the gallery holds (24 links at most).
  assert.ok(DEFAULT_LIMITS.maxLinks >= 10 * DEFAULT_LIMITS.maxNodes);
  const wide = graph([...Array.from({ length: 20 }, (_, i) => ({ id: "i" + i, type: "image", fields: { ...IMG, prompt: "p" + i } })),
    { id: "l", type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "compare" } }],
  Array.from({ length: 20 }, (_, i) => link("w" + i, "i" + i, "image", "l", `img${i + 1}`)));
  assert.deepEqual(checkGraphSafety(wide).refusals, []);
  assert.deepEqual(codes(checkGraphSafety(g, { limits: { maxLinks: 100_000 } })).slice(0, 1), ["UNSAFE_WIRING"], "an operator can raise it");
});

test("links that are not a list, and node fields that are not an object, are refused before the engine loads them (intake-8)", () => {
  const chat = { id: "a", type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "hi", maxTokens: 50 } };
  // The time this process spent computing, not the time on the wall clock: a busy host that keeps
  // this test waiting for a CPU does not add to it, and the work being measured always does.
  const cpuMs = (fn) => { const c0 = process.cpuUsage(); const value = fn(); const c = process.cpuUsage(c0); return { value, ms: (c.user + c.system) / 1000 }; };
  // The engine reads any iterable as the links: a 190 kB string was 190,000 links, each with its own refusal.
  for (const links of ["x".repeat(190_000), { 0: { from: { node: "a" } } }, true, 7, ""]) {
    const name = `links ${JSON.stringify(links).slice(0, 20)}`;
    const { value: r, ms } = cpuMs(() => checkGraphSafety({ nodes: [chat], links }));
    assertCodes(r, ["BAD_GRAPH"], name);
    assert.match(r.refusals[0].message, /"links" must be a list of links/, name);
    assert.ok(r.workflowGraph === null, `${name}: not loaded`);
    assert.ok(ms < 100, `${name}: refused in ${ms} ms of CPU time`);
  }
  // The engine copies a node's fields key by key: a 190 kB string became 190,000 fields, 300 ms to load.
  for (const fields of ["x".repeat(190_000), Array.from({ length: 30_000 }, () => 1), "", 5]) {
    const name = `fields ${JSON.stringify(fields).slice(0, 20)}`;
    const { value: r, ms } = cpuMs(() => checkGraphSafety({ nodes: [chat, { id: "b", type: "llm", fields }], links: [] }));
    assertCodes(r, ["BAD_GRAPH"], name);
    assert.match(r.refusals[0].message, /node at position 2 has "fields" that are not an object/, name);
    assert.ok(r.workflowGraph === null, `${name}: not loaded`);
    assert.ok(ms < 100, `${name}: refused in ${ms} ms of CPU time`);
  }
  // Leaving links or fields out is fine.
  assert.deepEqual(checkGraphSafety({ nodes: [chat] }).refusals, []);
  assert.deepEqual(checkGraphSafety({ nodes: [{ id: "c", type: "comment" }], links: null }).refusals, []);
  assert.deepEqual(checkGraphSafety({ nodes: [{ id: "t", type: "text" }, { id: "u", type: "text", fields: null }], links: [] }).refusals, []);
});

test("a graph a little over the node or link cap is still loaded and priced, so price_noodle shows what it would cost (intake-8)", async () => {
  const chat = (i) => ({ id: "n" + i, type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "hi " + i, maxTokens: 50 } });
  const nodes41 = Array.from({ length: 41 }, (_, i) => chat(i));
  const over = checkGraphSafety(graph(nodes41));
  assertCodes(over, ["TOO_MANY_NODES"]);
  assert.match(over.refusals[0].message, /the graph has 41 nodes \(comments included\); this server accepts at most 40/);
  assert.ok(over.workflowGraph, "loaded, so it can be priced");
  const priced = await computePrice({ graph: graph(nodes41) }, { allowShortLinks: false });
  assertCodes(priced.safety, ["TOO_MANY_NODES"]);
  assert.equal(priced.pricing.items.length, 41, "itemized");
  // Other problems in it are still listed with the cap.
  const mixed = checkGraphSafety(graph([...nodes41, { id: "e", type: "endpoint", fields: {} }]));
  assertCodes(mixed, ["TOO_MANY_NODES", "UNSAFE_ENDPOINT"]);
  assert.equal(mixed.refusals[1].nodeId, "e");
  // Links: the same. 401 links, ten into each llm's system prompt (competing wires, refused on their own).
  const links = Array.from({ length: 401 }, (_, i) => link("l" + i, "n0", "text", "n" + (1 + (i % 40)), "system"));
  const overLinks = checkGraphSafety(graph(nodes41, links), { limits: { maxNodes: 41 } });
  assert.equal(overLinks.refusals[0].code, "TOO_MANY_LINKS");
  assert.match(overLinks.refusals[0].message, /the graph has 401 links; this server accepts at most 400/);
  assert.ok(overLinks.workflowGraph, "loaded");
  // Far over a cap, nothing is loaded: one refusal, fast.
  for (const [g, code] of [[{ nodes: Array.from({ length: 4 * 40 + 1 }, (_, i) => ({ id: "t" + i, type: "text" })), links: [] }, "TOO_MANY_NODES"],
    [{ nodes: [chat(0)], links: Array.from({ length: 4 * 400 + 1 }, () => ({})) }, "TOO_MANY_LINKS"]]) {
    const r = checkGraphSafety(g);
    assertCodes(r, [code], code);
    assert.ok(r.workflowGraph === null, "not loaded");
  }
  // A caps-off server (an operator's own limits) is unchanged.
  assert.deepEqual(checkGraphSafety(graph(nodes41), { limits: { maxNodes: Infinity } }).refusals, []);
});

test("a small graph cannot fill an answer with thousands of refusals (intake-8)", async () => {
  // One string per refusal: 20,000 URL-like strings in 160 kB of fields gave 20,000 refusals (a 7 MB answer).
  const junk = { id: "a", type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "hi", maxTokens: 50, junk: Array.from({ length: 20_000 }, () => "http:") } };
  const r = checkGraphSafety(graph([junk]));
  assert.equal(r.refusals.length, 100);
  assert.equal(r.refusals.filter((x) => x.code === "UNSAFE_FIELD").length, 100);
  assert.match(r.refusals[0].message, /fields\.junk\[0\] starts with "http:"/);
  assert.match(r.refusals[98].message, /fields\.junk\[98\] starts with "http:"/);
  assert.equal(r.refusals[99].message, "and 19901 more problems, not listed; fix the ones above and check the graph again");
  assert.equal(r.ok, false);
  assert.ok(Buffer.byteLength(JSON.stringify(r.refusals)) < 50_000);
  assert.throws(() => cw.assertGraphSafe(graph([junk])), (e) => e instanceof GraphRefusedError && e.refusals.length === 100);
  // Thousands of input names: refused unread, before the answer lists each one.
  const inputs = Object.fromEntries(Array.from({ length: 15_000 }, (_, i) => ["k" + i, ""]));
  const many = checkGraphSafety(graph([{ id: "t", type: "text", name: "Idea", fields: { text: "" } }]), { inputs });
  assertCodes(many, ["INPUTS_TOO_LARGE"]);
  assert.match(many.refusals[0].message, /15000 inputs given; this server accepts at most 32/);
  assert.ok(many.workflowGraph === null, "not loaded");
  // A few over the cap: refused, and the graph is still checked.
  const few = checkGraphSafety(graph([{ id: "t", type: "text", name: "Idea", fields: { text: "" } }]), { inputs: Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["k" + i, ""])) });
  assertCodes(few, ["INPUTS_TOO_LARGE"]);
  assert.match(few.refusals[0].message, /33 inputs given; this server accepts at most 32/);
  assert.ok(few.workflowGraph);
  // price_noodle names the graph's inputs once, not on every unknown input's line.
  const priced = await computePrice({ graph: graph([{ id: "t", type: "text", name: "Idea", fields: { text: "" } }, { id: "u", type: "text", name: "Mood", fields: { text: "" } }]),
    inputs: { Idea: "x", Mood: "calm", Nope: "y", Nada: "z" } }, { allowShortLinks: false });
  const unknown = priced.safety.refusals.filter((x) => x.code === "BAD_INPUTS");
  assert.deepEqual(unknown.map((x) => x.message), ['unknown input "Nope" — this graph\'s inputs: "Idea", "Mood"', 'unknown input "Nada"']);
  // A graph with as many problems as the cap lists them all.
  for (const n of [99, 100]) {
    const some = checkGraphSafety(graph([{ ...junk, fields: { ...junk.fields, junk: Array.from({ length: n }, () => "data:") } }]));
    assert.equal(some.refusals.length, n);
    assert.match(some.refusals[n - 1].message, new RegExp(`fields\\.junk\\[${n - 1}\\] starts with "data:"`));
  }
});

test("a long name, id, type or field key repeated in every refusal cannot fill an answer (intake-8)", async () => {
  // The count was capped, but each line carried its caller strings whole: two
  // 95,000-character node names and 100 wires made a 19 MB price_noodle answer
  // from a 198 kB request, and a long type or field key did the same.
  const N = 90_000;
  const chat = (id, extra = {}) => ({ id, type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "hi", maxTokens: 50, ...extra } });
  const wires = (to, port) => Array.from({ length: 100 }, (_, i) => link("l" + i, "s", "text", to, port(i)));
  const urls = Array.from({ length: 200 }, () => "http:");
  // [what, graph, whether it has more problems than are listed]
  const cases = [
    ["long names, wires into a setting", graph([{ ...chat("s"), name: "S".repeat(N) }, { ...chat("d"), name: "D".repeat(N) }], wires("d", () => "maxTokens")), false],
    ["a long name, wires into undeclared ports (engine warnings name it)", graph([chat("s"), { ...chat("d"), name: "D".repeat(2 * N) }], wires("d", (i) => "zz" + i)), true],
    ["a long id, many URL strings", graph([chat("I".repeat(N), { junk: urls })]), true],
    ["a long field key, many URL strings", graph([chat("e", { ["K".repeat(N)]: urls })]), true],
    ["a long unknown type, many URL strings", graph([{ id: "u", type: "T".repeat(N), fields: { a: urls } }]), true],
  ];
  for (const [name, g, cut] of cases) {
    const req = Buffer.byteLength(JSON.stringify(g));
    const r = checkGraphSafety(g);
    assert.equal(r.ok, false, name);
    assert.ok(r.refusals.length <= 100, `${name}: ${r.refusals.length} refusals`);
    const size = Buffer.byteLength(JSON.stringify(r.refusals));
    assert.ok(size < req + 60_000, `${name}: ${size} bytes of refusals from a ${req}-byte graph`);
    assert.ok(r.refusals.every((x) => x.message.length <= 1000), `${name}: a message of ${Math.max(...r.refusals.map((x) => x.message.length))} characters`);
    if (cut) assert.match(r.refusals.at(-1).message, /^and \d+ more problems?, not listed; fix the ones above and check the graph again$/, name);
    const answer = Buffer.byteLength(JSON.stringify(priceNoodleResult(await computePrice({ graph: g }, { allowShortLinks: false }))));
    assert.ok(answer < 3 * req + 150_000, `${name}: a ${answer}-byte price_noodle answer from a ${req}-byte graph`);
  }
  // A long name is cut, a short one is untouched, and no character is cut in two.
  const named = (name) => checkGraphSafety(graph([{ ...chat("s"), name }, chat("d")], [link("l", "s", "text", "d", "maxTokens")])).refusals[0].message;
  assert.match(named("S".repeat(N)), /a wire from node "S{199}…" \(llm\) targets "maxTokens"/);
  assert.match(named("S".repeat(200)), /a wire from node "S{200}" \(llm\) targets/);
  assert.match(named("S".repeat(198) + "😀".repeat(10)), /a wire from node "S{198}…" \(llm\)/);
  // A long unknown type is cut in the message and kept whole in the refusal's type.
  const unknown = checkGraphSafety(graph([{ id: "u", type: "T".repeat(N) }])).refusals;
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].type.length, N);
  assert.match(unknown[0].message, /has unknown type "T{199}…"; use one of the allowed types/);
});

// ---------------------------------------------------------------------------
// Graphs certain to fail partway through a paid run (intake-6, critic-1)
// ---------------------------------------------------------------------------

test("a node missing a required wire is refused before anyone pays (critic-1, intake-6)", () => {
  const chat = { id: "w", type: "llm", fields: { model: "openai/gpt-6-astra", maxTokens: 8000, prompt: "write a detailed essay" } };
  const cases = [
    ["llm -> edit with no image (critic-1)", [chat, { id: "e", type: "edit", fields: { model: "kling-image-v4" } }], [link("1", "w", "text", "e", "prompt")], "e", /has no source image/],
    ["image + decide with nothing to judge (intake-6)", [...SOURCES, { id: "d", type: "decide", fields: { model: "x", mode: "yesno", question: "" } }], [], "d", /has nothing to judge/],
    ["decide in pick mode (the default) with one image", [...SOURCES, { id: "d", type: "decide", fields: { model: "x", question: "best?" } }], [link("1", "src", "image", "d", "img1")], "d", /pick mode \(the default\).*1 is wired/],
    ["decide choose with one label", [chat, { id: "d", type: "decide", fields: { model: "x", mode: "choose", options: "only\nonly" } }], [link("1", "w", "text", "d", "text")], "d", /choose mode/],
    ["decide score with one level", [chat, { id: "d", type: "decide", fields: { model: "x", mode: "score", levels: "fine" } }], [link("1", "w", "text", "d", "text")], "d", /score mode/],
    ["ivideo with no first frame", [chat, { id: "v", type: "ivideo", fields: { model: "vid" } }], [link("1", "w", "text", "v", "prompt")], "v", /has no first frame/],
    ["a role edit model with its garment slot empty", [...SOURCES, { id: "e", type: "edit", fields: { model: "flux-pro/v1/vto", prompt: "try it on" } }], [link("1", "src", "image", "e", "image")], "e", /garment \(image2\) is not/],
    ["choice with no options", [chat, { id: "c", type: "choice", fields: { options: " \n " } }], [], "c", /no options to pick from/],
    // A decide given no images passes an empty image on, however long the chain.
    ["edit fed only by an image-less decide", [chat, { id: "g", type: "decide", fields: { model: "x", mode: "yesno" } }, { id: "e", type: "edit", fields: { model: IMG.model, prompt: "p" } }],
      [link("1", "w", "text", "g", "text"), link("2", "g", "image", "e", "image")], "e", /has no source image/],
    ["ivideo fed by two image-less decides in a row", [chat, { id: "g", type: "decide", fields: { model: "x", mode: "yesno" } },
      { id: "h", type: "decide", fields: { model: "x", mode: "yesno", question: "ok?" } }, { id: "v", type: "ivideo", fields: { model: "vid" } }],
      [link("1", "w", "text", "g", "text"), link("2", "g", "image", "h", "img1"), link("3", "h", "image", "v", "image")], "v", /has no first frame/],
  ];
  for (const [name, nodes, links, id, re] of cases) {
    const r = checkGraphSafety(graph(nodes, links));
    assert.deepEqual(codes(r), ["CANNOT_RUN"], `${name}: ${JSON.stringify(r.refusals)}`);
    assert.equal(r.refusals[0].nodeId, id, name);
    assert.match(r.refusals[0].message, re, name);
    assert.match(r.refusals[0].message, /the run would fail at this node, after the nodes before it were billed/);
  }
  // The runnable versions pass.
  const fine = [
    [[...SOURCES, { id: "e", type: "edit", fields: { model: IMG.model, prompt: "blue" } }], [link("1", "src", "image", "e", "image")]],
    [[...SOURCES, { id: "e", type: "edit", fields: { model: IMG.model, prompt: "blue" } }], [link("1", "src", "image", "e", "image2")]],
    [[...SOURCES, { id: "e", type: "edit", fields: { model: "flux-pro/v1/vto", prompt: "try" } }], [link("1", "src", "image", "e", "image"), link("2", "src", "image", "e", "image2")]],
    [[...SOURCES, { id: "v", type: "ivideo", fields: { model: "vid" } }], [link("1", "src", "image", "v", "image")]],
    [[chat, { id: "d", type: "decide", fields: { model: "x", mode: "yesno" } }], [link("1", "w", "text", "d", "text")]],
    [[{ id: "d", type: "decide", fields: { model: "x", mode: "yesno", question: "Is the sky blue?" } }], []],
    [[{ id: "d", type: "decide-branch", fields: { model: "x", question: "Is the sky blue?" } }], []],
    [[...SOURCES, { id: "s2", type: "image", fields: { ...IMG, prompt: "a dog" } }, { id: "d", type: "decide", fields: { model: "x" } }],
      [link("1", "src", "image", "d", "img1"), link("2", "s2", "image", "d", "img2")]],
    [[chat, { id: "d", type: "decide", fields: { model: "x", mode: "choose", options: "a\nb" } }], [link("1", "w", "text", "d", "text")]],
    [[chat, { id: "d", type: "decide", fields: { model: "x", mode: "score" } }], [link("1", "w", "text", "d", "text")]],
    [[{ id: "c", type: "choice", fields: { options: "warm\ncold" } }], []],
    [[...SOURCES, { id: "g", type: "decide", fields: { model: "x", mode: "yesno", question: "ok?" } }, { id: "e", type: "edit", fields: { model: IMG.model, prompt: "p" } }],
      [link("1", "src", "image", "g", "img1"), link("2", "g", "image", "e", "image")]],
  ];
  for (const [nodes, links] of fine) {
    const r = checkGraphSafety(graph(nodes, links));
    assert.deepEqual(r.refusals, [], JSON.stringify(nodes.map((n) => n.type)));
  }
});

test("checkGraphSafety refuses, and never throws on, a model, type, id or port named like a built-in object property", () => {
  // The engine's model tables are plain objects: "constructor" or "__proto__" looks up an inherited value.
  const NAMES = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "__defineGetter__"];
  const probes = [];
  for (const type of [...ALLOWED, ...NAMES]) {
    for (const name of NAMES) {
      probes.push([`${type} model ${name}`, graph([...SOURCES, { id: "d", type, fields: { model: name, prompt: "p" } }], [link("1", "src", "image", "d", "image")])]);
      probes.push([`${type} port ${name}`, graph([{ id: "t", type: "text", fields: { text: "x" } }, { id: "d", type, fields: { model: name } }], [link("1", "t", "text", "d", name)])]);
      probes.push([`${type} source port ${name}`, graph([{ id: "t", type: "text", fields: { text: "x" } }, { id: "d", type, fields: { model: "x" } }], [link("1", "t", name, "d", "prompt")])]);
      probes.push([`${type} id ${name}`, graph([{ id: name, type, fields: { model: name, options: name, mode: name } }])]);
    }
  }
  for (const [name, g] of probes) {
    let r;
    // As a caller sends it: JSON, so "__proto__" is an own key.
    assert.doesNotThrow(() => { r = checkGraphSafety(JSON.parse(JSON.stringify(g))); }, name);
    assert.ok(Array.isArray(r.refusals), name);
  }
  // The audited case: an edit model named "constructor" is an ordinary unknown model, so it passes here and is refused as unpriced later.
  const edit = checkGraphSafety(graph([...SOURCES, { id: "e", type: "edit", fields: { model: "constructor", prompt: "p" } }], [link("1", "src", "image", "e", "image")]));
  assert.deepEqual(edit.refusals, []);
});

// ---------------------------------------------------------------------------
// Workflows this repo ships keep passing (the song workflow's lyrics wire)
// ---------------------------------------------------------------------------

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
/** Shipped workflows that need an upload, a restricted node or modelOpts may be refused by hosted policy. */
const POLICY_ONLY = new Set(["NODE_NOT_ALLOWED", "UNSAFE_FIELD"]);

test("every market listing passes the paid-server checks as shipped, the song workflow's llm -> music.lyrics wire included", () => {
  const files = [...new Set(readJson("scripts/market-catalog.json").agents.map((a) => a.graph).filter(Boolean))];
  assert.ok(files.includes("scripts/market-sing.json"), "the song listing is in the catalog");
  for (const f of files) assert.deepEqual(checkGraphSafety(readJson(f)).refusals, [], f);
  const sing = readJson("scripts/market-sing.json");
  const lyricsWire = sing.links.find((l) => l.to.port === "lyrics");
  assert.equal(sing.nodes.find((n) => n.id === lyricsWire.from.node).type, "llm", "the lyrics are written by an llm and wired in");
});

test("no workflow this repo ships is refused by the intake rules: test fixtures and the integration share links", async () => {
  const found = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const p = join(rel, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".json")) {
        const j = readJson(p);
        if (j && Array.isArray(j.nodes)) found.push([p, j]);
        if (j && typeof j.url === "string") found.push([`${p} url`, j.url]);
      }
    }
  };
  walk("tests/fixtures");
  for (const [name, url] of Object.entries(readJson("integrations/singularitynet/nanoodle_snet/workflows.json"))) found.push([`singularitynet ${name}`, url]);
  assert.ok(found.length >= 20, `found ${found.length}`);
  for (const [name, g] of found) {
    const read = typeof g === "string" ? await readGraphArgs({ url: g }, { allowShortLinks: false, limits: DEFAULT_LIMITS }) : { graph: g };
    const r = checkGraphSafety(read.graph);
    assert.deepEqual(r.refusals.filter((x) => !POLICY_ONLY.has(x.code)), [], name);
    if (/soundtrack-sync/.test(name)) assert.deepEqual(r.refusals, [], `${name}: its llm writes the lyrics the music model sings`);
  }
});

// ---------------------------------------------------------------------------
// Through the NEAR gate: price_noodle and the run_noodle quote
// ---------------------------------------------------------------------------

const MERCHANT = "merchant.testnet";
const PAYER = "payer.testnet";
let realFetch, mock;
const outbound = [];
before(() => {
  realFetch = globalThis.fetch;
  // The worked example's models, and the song model the shipped Sing workflow uses (NanoGPT's catalog entry, abridged).
  mock = nanoGptMock({ catalogs: { ...WORKED_CATALOGS, audio: [{ id: "mureka-ai/mureka-v9.5/generate-song",
    pricing: { per_generation: 0.225, currency: "USD" }, capabilities: { text_to_music: true }, supported_parameters: {} }] } });
  // NanoGPT goes to the stand-in; anything else is recorded and refused, never sent.
  globalThis.fetch = async (url, init) => {
    const s = String(url instanceof Request ? url.url : url);
    if (/^https:\/\/(api\.)?nano-gpt\.com\//.test(s)) return mock.fetch(url, init);
    outbound.push(s);
    throw new Error("test: no network");
  };
});
after(() => { globalThis.fetch = realFetch; });

async function gateWorld() {
  const key = await throwawayNearKey();
  const out = await mkdtemp(join(tmpdir(), "intake-gate-"));
  const chain = createFakeChain();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("5"));
  const registry = await loadTools({ dirs: [out], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  // One ledger file; each gate is the server as deployed with these limits, so a quote can be paid after the rules changed.
  const gateWith = (limits) => {
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: MERCHANT });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null });
    const gate = createNearGate({ merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, limits,
      rate: createNearUsdRate({ staticUsd: "3.64" }), fetch: (...a) => globalThis.fetch(...a), randomInt: () => 137, log: () => {} });
    const { callTool } = gate.wrapRegistry(registry);
    return { call: (name, args) => callTool({ name, arguments: args }) };
  };
  return { ...gateWith(undefined), gateWith, chain };
}

test("NEAR gate: neither price_noodle nor the run_noodle quote fetches a ##g= url (intake-1, settlement re-resolution)", async () => {
  const w = await gateWorld();
  for (const url of ["http://127.0.0.1:42001/internal-admin##g=", "http://127.0.0.1:42001/redir#x#g=AAAA"]) {
    outbound.length = 0;
    const price = await w.call("price_noodle", { url });
    assert.match(JSON.stringify(price.structuredContent), /SHORT_LINK/, url);
    const quote = await w.call("run_noodle", { url });
    assert.equal(quote.isError, true, url);
    assert.match(JSON.stringify(quote.structuredContent), /SHORT_LINK/, url);
    assert.equal(quote.structuredContent.payment, undefined, "no quote");
    assert.deepEqual(outbound.filter((u) => u.includes("127.0.0.1:42001")), [], `${url} was fetched`);
  }
});

test("NEAR gate: a text -> tts.extraJson wire gets no quote (intake-2)", async () => {
  const w = await gateWorld();
  const g = graph([
    { id: "t", type: "text", fields: { text: '{"model":"tts/premium","input":"' + "x".repeat(4000) + '"}' } },
    { id: "s", type: "tts", fields: { model: "tts/cheap", prompt: "hi" } },
  ], [link("1", "t", "text", "s", "extraJson")]);
  const quote = await w.call("run_noodle", { graph: g });
  assert.equal(quote.isError, true);
  assert.equal(quote.structuredContent.payment, undefined);
  const refusals = quote.structuredContent.refusals || [];
  assert.ok(refusals.some((r) => r.code === "UNSAFE_WIRING" && r.nodeId === "s"), JSON.stringify(quote.structuredContent));
});

test("NEAR gate: the shipped Sing workflow, whose llm writes the lyrics, still gets a quote", async () => {
  const w = await gateWorld();
  const sing = JSON.parse(readFileSync(join(ROOT, "scripts/market-sing.json"), "utf8"));
  const price = await w.call("price_noodle", { graph: sing, inputs: { "Song idea": "a lighthouse keeper's last night" } });
  const { safety } = price.structuredContent.pricing || price.structuredContent;
  assert.equal(safety.ok, true, JSON.stringify(safety));
  const quote = await w.call("run_noodle", { graph: sing, inputs: { "Song idea": "a lighthouse keeper's last night" } });
  assert.notEqual(quote.isError, true, JSON.stringify(quote.structuredContent));
  assert.ok(quote.structuredContent.payment && quote.structuredContent.payment.paymentId, "a payment request");
});

test("NEAR gate: a paid quote this server's rules refuse at pay time is refunded in full, and the receipt says no model work started", async () => {
  // A quote issued under the old rules and paid after a deploy that refuses its graph (here: a tighter node cap).
  const w = await gateWorld();
  const args = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
  const q = await w.call("run_noodle", args);
  assert.notEqual(q.isError, true, JSON.stringify(q.structuredContent));
  const p = q.structuredContent.payment;
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
  const deployed = w.gateWith({ maxNodes: 1 });
  const runs = mock.runs();
  const r = await deployed.call("run_noodle", { ...args, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  const { receipt } = r.structuredContent;
  assert.equal(receipt.outcome, "run_failed");
  assert.equal(receipt.charged.yocto, "0");
  assert.equal(receipt.refund.yocto, p.amountYocto);
  assert.equal(receipt.refund.status, "sent");
  assert.equal(mock.runs(), runs, "no model was called");
  const text = r.content.map((c) => c.text || "").join("\n");
  assert.match(text, /The run did not start, so no model work was done\. The full deposit is being returned/);
  assert.doesNotMatch(text, /Provider costs already incurred/);
  assert.match(text, /Details: .*the graph has 3 nodes/);
  // The receipt's model leg agrees: nothing ran, so nothing was paid to a provider.
  const modelLeg = (rc) => rc.legs.find((l) => l.leg === "model payment");
  assert.deepEqual({ status: modelLeg(receipt).status, usd: modelLeg(receipt).usd, basis: modelLeg(receipt).basis }, { status: "none", usd: "0", basis: "nothing ran" });
  assert.match(text, /none \(nothing ran\)/);
  // A replay reads the same from the ledger.
  const again = await deployed.call("run_noodle", { ...args, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  assert.equal(modelLeg(again.structuredContent.receipt).status, "none");
  // A run that fails after model work started keeps the original wording.
  const q2 = await w.call("run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "FAIL please" } });
  const p2 = q2.structuredContent.payment;
  const tx2 = w.chain.transfer(PAYER, MERCHANT, BigInt(p2.amountYocto));
  const failed = await w.call("run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "FAIL please" }, _payment_id: p2.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  assert.equal(failed.structuredContent.receipt.outcome, "run_failed");
  assert.match(failed.content.map((c) => c.text || "").join("\n"), /Provider costs already incurred are the operator's, not yours/);
  assert.equal(modelLeg(failed.structuredContent.receipt).status, "unknown", "a run that started may have paid a provider");
});

test("NEAR gate: a small request cannot make price_noodle or the run_noodle quote answer with megabytes of refusals (intake-8)", async () => {
  const w = await gateWorld();
  const chat = { id: "a", type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "hi", maxTokens: 50 } };
  const cases = [
    ["links as a 190 kB string", { graph: { nodes: [chat], links: "x".repeat(190_000) } }], // was a 33 MB answer
    ["fields holding 20,000 URL-like strings", { graph: graph([{ ...chat, fields: { ...chat.fields, junk: Array.from({ length: 20_000 }, () => "http:") } }]) }], // 7 MB
    ["15,000 unknown inputs", { graph: graph(Array.from({ length: 40 }, (_, i) => ({ id: "n" + i, type: "llm", name: "Writer " + i, fields: { model: "z-ai/glm-5.3-flash", maxTokens: 50 } }))),
      inputs: Object.fromEntries(Array.from({ length: 15_000 }, (_, i) => ["k" + i, ""])) }], // 54 MB
    // Within four times the caps the graph is still loaded and priced: each unknown input named all 160 of the graph's (2.9 MB).
    ["128 unknown inputs to 160 long-named inputs", { graph: graph(Array.from({ length: 160 }, (_, i) => ({ id: "t" + i, type: "text", name: `${i}`.padEnd(64, "x"), fields: { text: "" } }))),
      inputs: Object.fromEntries(Array.from({ length: 128 }, (_, i) => ["k" + i, ""])) }],
  ];
  for (const [name, args] of cases) {
    for (const tool of ["price_noodle", "run_noodle"]) {
      const r = await w.call(tool, args);
      const size = Buffer.byteLength(JSON.stringify(r));
      assert.ok(size < 100_000, `${name}, ${tool}: a ${size}-byte answer`);
      assert.equal(r.structuredContent.payment, undefined, `${name}, ${tool}: no quote`);
    }
  }
  // Long names are answered in proportion to the request, not once per wire (they were 19 MB and 38 MB answers).
  const named = (id, name) => ({ ...chat, id, name });
  const wires = (port) => Array.from({ length: 100 }, (_, i) => link("l" + i, "s", "text", "d", port(i)));
  for (const [name, g] of [
    ["two 95,000-character names, 100 wires into a setting", graph([named("s", "S".repeat(95_000)), named("d", "D".repeat(95_000))], wires(() => "maxTokens"))],
    ["one 190,000-character name, 100 wires into undeclared ports", graph([named("s", "s"), named("d", "D".repeat(190_000))], wires((i) => "zz" + i))],
  ]) {
    const req = Buffer.byteLength(JSON.stringify(g));
    for (const tool of ["price_noodle", "run_noodle"]) {
      const r = await w.call(tool, { graph: g });
      const size = Buffer.byteLength(JSON.stringify(r));
      assert.ok(size < 3 * req + 150_000, `${name}, ${tool}: a ${size}-byte answer to a ${req}-byte graph`);
      assert.equal(r.structuredContent.payment, undefined, `${name}, ${tool}: no quote`);
    }
  }
});

test("noodle_guide lists exactly the text ports a wire may feed on a paid server", () => {
  const guide = cw.authoringGuide({ formatOnly: true });
  const types = guide.structured ? guide.structured.nodeTypes : guide.nodeTypes;
  for (const type of ALLOWED) {
    const t = types.find((x) => x.type === type);
    assert.deepEqual(t.textPorts, [...cw.TEXT_WIRE_PORTS[type]], type);
  }
});

test("paid intake: a static fields.timeoutMs or fields.onError is refused on paid trust and allowed on free trust", () => {
  const g = (fields) => graph([
    { id: "n1", type: "text", name: "Idea", fields: { text: "" } },
    { id: "n2", type: "llm", fields: { model: "z-ai/glm-5.3-flash", ...fields } },
  ], [link("l1", "n1", "text", "n2", "prompt")]);
  const inputs = { Idea: "x" };
  for (const fields of [{ timeoutMs: 20000 }, { timeoutMs: "1500" }, { onError: "skip" }, { onError: "stop" }]) {
    const label = JSON.stringify(fields);
    const paid = checkGraphSafety(g(fields), { inputs, paid: true });
    assert.equal(paid.ok, false, label);
    assert.deepEqual(codes(paid), ["UNSAFE_FIELD"], label);
    assert.match(paid.refusals[0].message, new RegExp(`fields\\.${Object.keys(fields)[0]}`), label);
    assert.equal(paid.refusals[0].nodeId, "n2", label);
    // Free trust (and the operator's own saved tools) keep them.
    assert.equal(checkGraphSafety(g(fields), { inputs }).ok, true, label);
  }
  // A timeout that sets no deadline (none, empty, zero) is not a deadline of its own.
  for (const timeoutMs of [undefined, null, "", 0, "0", "0.0"]) {
    assert.equal(checkGraphSafety(g({ timeoutMs, onError: "" }), { inputs, paid: true }).ok, true, JSON.stringify(timeoutMs));
  }
  // Both on one node: two refusals, each naming its field.
  const both = checkGraphSafety(g({ timeoutMs: 20000, onError: "skip" }), { inputs, paid: true });
  assert.equal(both.refusals.length, 2);
});
