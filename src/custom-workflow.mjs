// Custom workflows on a paid server: read the caller's graph arguments, decide
// whether a stranger's graph is safe to run, price it node by node, and say
// what it costs in words an agent can act on.
//
// Everything here is pure (no network, no disk) except readGraphArgs, which
// may resolve a share link through the injected fetch, and the fetch that
// guardPricedRequests wraps around a paid run's own. The payment rails
// (Nano in src/gate.mjs, NEAR in src/near-gate.mjs) and src/tools.mjs build on
// these functions; this module imports neither of them.
//
// Vocabulary (the same words in every answer):
//   estimated cost  model cost the run is expected to have, itemized per paid node
//   service fee     20% of the ACTUAL model cost
//   deposit         the most you can be charged; held up front, the amount you send
//   refund          deposit minus what was actually charged, sent back automatically
//   rate            NEAR/USD used, with source and timestamp; when known also
//                   XNO/USD and the swap rate derived from the two ("1 NEAR = N
//                   XNO"), and the swap margin when non-zero; locked by a quote
//
// Under exact-1 terms (src/sale/terms.mjs; the default, unless the operator sets
// NANOODLE_SALE_TERMS=deposit-1) a quote says these instead of "deposit" and
// "estimated cost":
//   most these models can cost   the sum of the priced lines (E), each line the
//                   most its step can cost; one number, computed in one place
//   most you can be charged   E plus 20%: the cap on the charge, in USD and asset
//   tag             the last digits of the amount to send; they only identify
//                   the payment and always come back
//   charged         the model cost the run used (metered per step; a step the
//                   provider reported no price for, at our own estimate, the most it
//                   can cost, or at its paid invoice, and the receipt names it) plus 20%, never more than the most you
//                   can be charged
//   paid file lost  a run that finished, but at least one file it paid for could
//                   not be collected (the engine's "download" warning), or a step
//                   it was billed for failed and was skipped: charged the model
//                   cost with no service fee, on every set of terms
//   failed after some steps ran   (outcome failed_partial) charged the model
//                   cost of the steps that ran, with no service fee, never more
//                   than the most you can be charged; the caller receives what
//                   they produced. A run where no step that ran costs anything
//                   is refunded in full, as is one this server could not keep
//                   the outputs of
//   finished outputs   what a workflow whose recipe is not the caller's (a
//                   creator-hosted workflow, an operator's saved tool) returns
//                   when it fails: its finished final outputs only, never its
//                   other steps'. It is charged as above also when none finished

import {
  Workflow, NODE_TYPES, INPUT_SPECS, SETTING_SPECS, displayName, topoSort, estimateGraphCost, graphModelKinds, decodeShareUrl, shareFragmentOf, planBranches,
} from "nanoodle";
import { IMG_INPUT_ROLES } from "nanoodle";
import { gunzipSync, inflateRawSync, constants as zlibConstants } from "node:zlib";
import { dispatchFetch } from "./hosted-run.mjs";
import { DEFAULT_CHAT_OUTPUT_TOKENS, currentProviderStep, preparePricedDispatch, recordPricedRequest } from "./provider-costs.mjs";
import { hostedOutputType, inspectHostedLogic } from "./hosted-logic.mjs";
import { hostedInputRefusals, hostedInputKeys, isHostedSource } from "./hosted-inputs.mjs";
import { hostedEndpointProblems } from "./hosted-endpoint.mjs";
import { hostedAudioModelId, hostedAudioPrice } from "./hosted-audio-price.mjs";
import { filterSpeechRequests, hasSpeechRecording, knownSamplePrice, sampleKey, knownSpeechFields, speechLimits, speechProblem } from "./hosted-speech.mjs";
import { hostedVideoPrice, VIDEO_SOUND_MODEL } from "./hosted-video-price.mjs";
import { sourceSecondsCap } from "./hosted-duration.mjs";
import { visionPrice, inpaintPrice } from "./hosted-image-price.mjs";
import { knownUsd } from "./usd.mjs";
import { keyedInputs, matchInputs } from "./workflow-inputs.mjs";
import { T3, bindT3, t3Basis, t3Fields, t3Matches, t3Price, t3Problem } from "./meshy-t3.mjs";

export const SERVICE_FEE_RATE = 0.2;
/** Before payment: what a run that finishes without one of its paid files costs. The same on every rail. */
export const LOST_FILE_TERMS = "If the run finishes but a file it paid for cannot be collected, or a step it paid for fails, you pay only the model cost, with no service fee, and you receive the rest of the result.";
/** On the receipt of such a run (src/sale/terms.mjs FEE_WAIVED): why no service fee was charged. */
export const FEE_WAIVED_WORDS = "At least one file this run paid for could not be collected, so you pay only the model cost, with no service fee.";
/**
 * Why a success was charged no service fee, as its settlement keeps it (`feeWaived`) and its receipt
 * states it: the run finished, but at least one file it paid for could not be collected (FEE_WAIVED),
 * or a step it paid for failed and the run went on without it (FEE_WAIVED_STEP). Decided once, when
 * the run is settled: a restart, a retry and a replay read the stored amounts and this reason. A
 * settlement without the field was charged on its terms as usual.
 */
export const FEE_WAIVED = "paid_file_lost";
export const FEE_WAIVED_STEP = "paid_step_failed";
/** The reason a finished run's result gives (tools.mjs emitResult `fileLost`, `stepLost`), or null. */
export const waivedReason = (run) => (run?.fileLost === true ? FEE_WAIVED : run?.stepLost === true ? FEE_WAIVED_STEP : null);
/** The receipt's sentence for a stored reason. */
export const feeWaivedWords = (reason) => (reason === FEE_WAIVED_STEP
  ? "A step this run paid for failed and gave no result, so you pay only the model cost, with no service fee." : FEE_WAIVED_WORDS);
/** The same in the middle of the charge line. */
export const noFeeBecause = (reason) => (reason === FEE_WAIVED_STEP
  ? "no service fee because a paid step failed" : "no service fee because a paid file could not be collected");
export const DEFAULT_LIMITS = Object.freeze({
  maxNodes: 40, maxGraphBytes: 200_000, maxInputKeys: 32, maxInputChars: 20_000, maxTotalInputChars: 50_000, maxDepositUsd: 2,
  // Ten per node at the node cap; the workflows this repo ships and the gallery use at most 24.
  maxLinks: 400,
});
/** Output tokens assumed for a chat node that sets no positive maxTokens. */
export { DEFAULT_CHAT_OUTPUT_TOKENS };

// The executor is pinned. Reuse its input validation, variation count and
// repair rules, which are internal to the SDK and loaded by its runners too.
const sdk = (name) => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [{ isAnswer, takesRunIf }, { documentText }, { optionalNode, sourcesOf }] =
  await Promise.all(["branches", "documents", "graph"].map(sdk));
const { networkSettings } = await sdk("game-network-settings");
const { speechLength, speechOverride, hanWeighted, utf8Speech } = await sdk("speech-parts");
const { catItem, modelId } = await sdk("catalog");
// A Game input accepts only a recipe produced by its own network step.
const gameNetwork = type => Object.values(GAME_INPUTS).includes(type);
const { faceSettings } = await sdk("face/settings");
const { checkFitFields } = await sdk("humanoid/catalog");
const { designSettings, checkDesignSources } = await sdk("atelier/settings");
const { checkNeeds } = await sdk("model-needs");
const { TRAINED_PORT_RE } = await sdk("io-specs");
const [
  { GAME_REPAIR_MODEL: REPAIR_MODEL, GAME_ROUNDS_MAX }, { CRAFT_ROUNDS_MAX },
  { GAME_ROUNDS, CRAFT_ROUNDS, HARDWARE_ROUNDS, HARDWARE_ROUNDS_MAX, HARDWARE_LOOKS, SONG_COUNT_RE }, { checkDirector }, { picturesAsked },
  { imageSettings, videoSettings, samplesOf }, { audioSettings, extraParams }, { knownText, speechMeasure },
  { fieldValue }, { checkMotionTargets }, { animationSettings },
] = await Promise.all(["game", "craft", "model-rules", "motion-director", "picture-sets", "model-settings", "audio-params", "parts-forecast", "values", "motion-wires", "animation-settings"].map(sdk));

// Only an omitted target selects the director’s default. Keep malformed
// values through binding so a second pass cannot turn them into a paid edit.
function directorTarget(n) {
  const { target = n.type === "artdirector" ? "spellforge" : "animate2d" } = n.fields || {};
  return typeof target === "string" ? fieldValue(n, "target", target) ?? target : target;
}
// A target identifies a plan format. Both image formats share one renderer.
const DIRECTOR_TARGETS = new Map([
  ["animate2d", NODE_TYPES.animate2d.title], ["particlemorph", "Particle morph"], ["inktransition", "Ink transition"],
]);
const ART_TARGETS = new Map(["spellforge", "livingworlds"].map(type => [type, NODE_TYPES[type].title]));
const isDirector = type => type === "motiondirector" || type === "artdirector";
const targetsOf = n => n.type === "artdirector" ? ART_TARGETS : DIRECTOR_TARGETS;
const invalidDirectorTarget = n => isDirector(n.type) && !targetsOf(n).has(directorTarget(n));

/** The same fixed setting must be valid for local runs, saved tools and hosted quotes. */
export function directorTargetRefusal(graph) {
  const n = graph.nodes.find(invalidDirectorTarget);
  if (n) return {
    code: "CANNOT_RUN", nodeId: n.id, type: n.type,
    message: n.type === "artdirector"
      ? `Choose Spell Forge or Living Worlds. Set fields.target on ${label(n)} to "spellforge" or "livingworlds", or omit it for Spell Forge.`
      : `Choose Animate 2D, Particle morph or Ink transition for ${label(n)}. Set fields.target to "animate2d", "particlemorph" or "inktransition", or omit it for Animate 2D.`,
  };
}

function savedNetworkRefusal(n, port) {
  return { code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
    message: label(n) + ": leave fields." + port + " empty. Connect " + GAME_INPUTS[port] + ".network instead." };
}

// Only a wire can provide a voice. Coercing a list to text can turn it into a blank.
function invalidGameVoice(n) {
  const voice = n.fields?.voice;
  return n.type === "game" && voice != null && (typeof voice !== "string" || voice.trim() !== "");
}

/** The SDK checks these saved settings even when hosted graph checks are disabled. */
export function savedSettingRefusal(graph) {
  const target = directorTargetRefusal(graph);
  if (target) return target;
  const game = graph.nodes.find(invalidGameVoice);
  if (game) return savedNetworkRefusal(game, "voice");
}

// One optional diff repair on a second chat model per round. A change
// forces one round even when the requested number is zero.
const hardware = { rounds: HARDWARE_ROUNDS, maxRounds: HARDWARE_ROUNDS_MAX, output: 12288 };
const isHardware = type => type === "circuit" || type === "case" || type === "program";
const MAKER = Object.freeze({
  circuit: hardware, case: hardware, program: hardware,
  game: { rounds: GAME_ROUNDS, maxRounds: GAME_ROUNDS_MAX, output: 32768, change: "game" },
  draw2d: { rounds: CRAFT_ROUNDS, maxRounds: CRAFT_ROUNDS_MAX, output: 12288, change: "drawing" },
  build3d: { rounds: CRAFT_ROUNDS, maxRounds: CRAFT_ROUNDS_MAX, output: 12288, change: "mesh" },
  animated: { rounds: CRAFT_ROUNDS, maxRounds: CRAFT_ROUNDS_MAX, output: 12288 },
});
const isMaker = (type) => Object.hasOwn(MAKER, type);
const paidFit = (type) => type === "facerig" || type === "skeleton";
const bodyStep = (type) => type === "skeleton" || type === "localskeleton" || type === "moveset";
export const patchlingChat = (type) => isMaker(type) || isDirector(type) || paidFit(type);
const outputDefault = (type) => isMaker(type) ? MAKER[type].output : patchlingChat(type) ? 4096 : DEFAULT_CHAT_OUTPUT_TOKENS;

// ---------------------------------------------------------------------------
// Node allowlist. Deny by default: a type absent here (or unknown to the
// engine) is refused. One entry per engine node type; a test keeps it complete.
// ---------------------------------------------------------------------------

const WHY = {
  text: "Pure text logic.",
  comment: "A note; does nothing.",
  chat: "NanoGPT chat models. Any images they read must come from an upstream workflow step (see wiring rules).",
  maker: "Generates and tests code in a sandboxed browser. Wire in files from upstream steps. The quote covers the build and every possible repair.",
  director: "One bounded chat request returns a plan for Animate 2D, Particle morph or Ink transition as JSON text.",
  branching: "Local text logic. Use the names declared by Split or the yes and no outputs of Compare. The estimate covers every possible model call on both branches.",
  vision: "Reads an upstream image with a vision model. The server caps the answer and reserves for the input context.",
  mediaLength: "Uses an upstream recording. Price the exact graph to check the model and input duration. When needed, give a fixed positive whole fields.maxSourceSeconds. Longer media stops before the request.",
  image: "NanoGPT image models. Wire images made by upstream workflow steps into Edit.",
  video: "NanoGPT video models. Sources come only from upstream workflow steps. A LoRA URL is passed to the provider and never fetched by the server.",
  audio: "NanoGPT audio models.",
  model3d: "NanoGPT 3D models. Supply pictures and meshes through upstream workflow steps.",
  upload: "Supply a typed base64 data URL or a public HTTPS media file. Documents take inline data only. Hosted workflows cannot read server file paths.",
  inpaint: "Repaints part of a picture with a priced mask model. Supply image and mask as validated image inputs or wire them from earlier steps.",
  lipsync: "Generates avatar video from upstream sound and, for models that need it, an upstream portrait. The server must be able to bound the price before the run.",
  local: "Processes text or media from earlier workflow steps with local code or FFmpeg.",
  motion: "Renders the animation in Chromium and encodes it with FFmpeg.",
  joinVideo: "Joins two upstream clips with FFmpeg.",
  render3d: "Renders an upstream 3D model in Chromium. Video output uses FFmpeg.",
  endpoint: "One JSON POST to a public HTTPS endpoint that explicitly opts in. The destination is fixed, and no credentials or custom headers are accepted.",
};

const allow = (why) => Object.freeze({ allowed: true, why });
const LOCAL_TRAINING = "Train Network (trainnet) and Game's trained, trained2, … inputs are available only over local stdio. Train Network uses paid chat calls and trains on your computer.";

export const NODE_POLICY = Object.freeze({
  text: allow(WHY.text), choice: allow(WHY.text), join: allow(WHY.text),
  comment: allow(WHY.comment),
  llm: allow(WHY.chat), decide: allow(WHY.chat),
  collisionnet: allow("Local collision recipe for Game. No model call."),
  effectsnet: allow("Local particle burst recipe for Game. No model call."),
  steeringnet: allow("Local steering recipe for Game. No model call."),
  trainnet: Object.freeze({ allowed: false, why: LOCAL_TRAINING }),
  game: allow(WHY.maker), draw2d: allow(WHY.maker), build3d: allow(WHY.maker),
  circuit: allow("Designs or changes a circuit board. The server needs the circuit kit with sandboxed Chromium. Check the report before using the files."),
  case: allow("Designs a printable enclosure around a circuit board. The server needs the circuit kit with sandboxed Chromium and 3D support."),
  program: allow("Writes CircuitPython for a module on a board. Checks its code against the wiring as text. Never runs the program. No circuit kit needed."),
  animated: allow("Adds one GLB animation with Patchling. The quote includes the requested repair limit on the same chat model."),
  skeleton: allow("Fits a standing humanoid GLB with one paid Patchling edit. A vision model also gets four views."),
  localskeleton: allow("Fits a standing humanoid GLB with one local Patchling edit. No provider call."),
  moveset: allow("Generates animation clips for a Skeleton or Local Skeleton rig with three local ParticleGANs."),
  facerig: allow("Fits controls to a GLB with one Patchling edit. The model gets part names and, with vision, a sheet of face views."),
  voicenet: allow("Gives Game a built-in ParticleGAN voice for English lines during play. No model request or recording."),
  lipsync3d: allow("Prepare a face for game dialogue or animate it from a recording in Chromium. No model request."),
  motiondirector: allow(WHY.director),
  artdirector: allow("One bounded Patchling chat edit returns a JSON design plan for Spell Forge or Living Worlds."),
  spellforge: allow("Renders a spell sprite sheet and animation layout in Chromium. No model request."),
  livingworlds: allow("Builds a GLB landscape and map in Chromium. No model request."),
  vision: allow(WHY.vision),
  split: allow(WHY.branching), compare: allow(WHY.branching),
  image: allow(WHY.image), edit: allow(WHY.image),
  tvideo: allow(WHY.video), ivideo: allow(WHY.video),
  vedit: allow(WHY.mediaLength), videosound: allow(WHY.mediaLength), splitsong: allow(WHY.mediaLength),
  music: allow(WHY.audio), tts: allow(WHY.audio),
  remix: allow(WHY.mediaLength), transcribe: allow(WHY.mediaLength), cleanvoice: allow(WHY.mediaLength),
  model3d: allow(WHY.model3d),
  upload: allow(WHY.upload), aupload: allow(WHY.upload), vupload: allow(WHY.upload), mupload: allow(WHY.upload),
  dupload: allow(WHY.upload), inpaint: allow(WHY.inpaint),
  mask: allow(WHY.local), qr: allow(WHY.local), lettering: allow(WHY.local), particles: allow(WHY.motion),
  animate2d: allow(WHY.motion), transitionimage: allow(WHY.motion), transitionvideo: allow(WHY.joinVideo),
  vlettering: allow(WHY.local), mixaudio: allow(WHY.local),
  trimvideo: allow(WHY.local), overlayvideo: allow(WHY.local),
  lipsync: allow(WHY.lipsync),
  resize: allow(WHY.local), vframes: allow(WHY.local), combine: allow(WHY.local),
  composite: allow(WHY.local), depthshift: allow(WHY.local),
  "slice-3d": allow(WHY.local), "sprite-stack-render": allow(WHY.local),
  render3d: allow(WHY.render3d),
  soundtrack: allow(WHY.local), trim: allow(WHY.local), extractaudio: allow(WHY.local),
  endpoint: allow(WHY.endpoint),
});

/** Apply the same boundary to custom graphs, saved tools and trusted HTTP
 * listeners. A Text step can supply a trained network without a trainer. */
export function hostedTrainingRefusal(graph) {
  const blocked = (n, code) => ({ code, nodeId: n.id, type: n.type, message: label(n) + ": " + LOCAL_TRAINING });
  const games = new Map();
  for (const n of graph.nodes) {
    if (n.type === "trainnet") return blocked(n, "NODE_NOT_ALLOWED");
    if (n.type !== "game") continue;
    games.set(n.id, n);
    if (Object.entries(n.fields ?? {}).some(([key, value]) => TRAINED_PORT_RE.test(key) && hasSavedGame(value))) {
      return blocked(n, "UNSAFE_FIELD");
    }
  }
  if (games.size) for (const { to } of graph.links) {
    if (games.has(to.node) && TRAINED_PORT_RE.test(to.port)) return blocked(games.get(to.node), "UNSAFE_WIRING");
  }
  return null;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Malformed tool arguments. The server maps mcpCode to a JSON-RPC invalid-params error. */
export class GraphArgsError extends Error {
  constructor(message) {
    super(message);
    this.name = "GraphArgsError";
    this.mcpCode = -32602;
  }
}

/** A well-formed graph this server will not run or price. Returned as an isError tool result. */
export class GraphRefusedError extends Error {
  constructor(refusals) {
    const list = Array.isArray(refusals) ? refusals : [];
    super(list.map((r) => r.message).join("; "));
    this.name = "GraphRefusedError";
    this.refusals = list;
  }
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const isPlainObject = (v) => v != null && typeof v === "object" && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

const HTTP_URL_RE = /^https?:\/\//i;
/** An app link's payload wraps the graph in a few more fields. */
const SHARE_PAYLOAD_SLACK = 4096;

/**
 * The fetch handed to the engine's share-link decoder on a server that does
 * not follow short links. The fragment check above already keeps such links
 * out; this makes sure no other path in the decoder can reach the network.
 */
const refuseShortLinkFetch = () => { throw new Error("this server does not follow short links"); };

const tooLarge = (what, max) => new GraphRefusedError([{
  code: "GRAPH_TOO_LARGE",
  message: `the ${what} is too large; this server accepts graphs of at most ${max} bytes of JSON`,
}]);
const badShareLink = (why) => new GraphRefusedError([{ code: "BAD_GRAPH", message: `could not read the share link: ${why}` }]);
const DAMAGED_LINK = "so the link is damaged or cut short; this server does not repair damaged links, so copy the whole link again or pass the graph itself as \"graph\"";
const isSizeError = (e) => !!e && (e.code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError);

/** Where the deflate body of a gzip member starts, read the way the engine's lax decoder reads it (it ignores the reserved header bits); -1 when the header is not gzip. */
function gzipBodyOffset(b) {
  if (b.length < 11 || b[0] !== 0x1f || b[1] !== 0x8b || b[2] !== 8) return -1;
  const flg = b[3];
  let i = 10;
  if (flg & 4) { if (i + 2 > b.length) return -1; i += 2 + (b[i] | (b[i + 1] << 8)); }
  if (flg & 8) { while (i < b.length && b[i] !== 0) i++; i++; }
  if (flg & 16) { while (i < b.length && b[i] !== 0) i++; i++; }
  if (flg & 2) i += 2;
  return i < b.length ? i : -1;
}

/**
 * How many "nodes", "links" and "graph" keys the engine's repair of a damaged
 * link may try on a free server. It tries each one in turn, and each try can
 * read to the end of the payload, so its work grows with this number times
 * the payload. A link damaged in transit has one or two of each.
 */
const MAX_REPAIR_TRIES = 32;

/** Refuse a damaged payload whose repair would read it more than MAX_REPAIR_TRIES times. */
function assertCheapRepair(bytes, kind) {
  const text = new TextDecoder().decode(bytes);
  let tries = 0;
  for (const key of ['"nodes"', '"links"', '"graph"']) {
    for (let i = text.indexOf(key); i !== -1; i = text.indexOf(key, i + 1)) {
      if (++tries > MAX_REPAIR_TRIES) {
        throw badShareLink(`its #${kind}= payload is damaged in a way this server will not try to repair (it repeats "nodes", "links" or "graph" too often); copy the whole link again or pass the graph itself as "graph"`);
      }
    }
  }
}

/**
 * Check a share fragment before the engine decodes it, so a small link cannot
 * expand to gigabytes. Inflating stops at the graph cap however the gzip
 * header is written: a payload the strict decoder rejects is measured the way
 * the engine's lax decoder would inflate it, since the engine falls back to that.
 *
 * `strict` (a server that does not follow short links: the paid ones): the
 * payload must be intact gzip or base64 holding a JSON object. A damaged link
 * is refused rather than left to the engine's repair of damaged links, whose
 * cost grows with the square of the payload and which would run a graph the
 * caller did not quite send. A free server keeps that repair, but only for a
 * payload it can repair cheaply (assertCheapRepair).
 */
function checkShareFragment(frag, maxGraphBytes, strict) {
  const f = frag.startsWith("#") ? frag.slice(1) : frag;
  if (f.startsWith("ga=")) {
    if (strict) throw badShareLink("#ga= is the editor's internal handoff to the app builder, not a share link; open it in a browser and use Share to copy a #g= link");
    return; // the engine refuses it with the same advice
  }
  const kind = (/^([gja])=/.exec(f) || [])[1];
  if (!kind) {
    if (strict) throw badShareLink("it has no #g=, #j= or #a= fragment");
    return;
  }
  const body = f.slice(2);
  const plain = kind === "j" || (kind === "a" && body[0] === "u");
  const data = kind === "a" && body[0] === "u" ? body.slice(1) : body;
  if (!/^[A-Za-z0-9_-]+$/.test(data)) {
    if (strict) throw badShareLink(`its #${kind}= payload is not base64url data; is the link complete?`);
    return; // the engine refuses it before decoding anything
  }
  const cap = maxGraphBytes + SHARE_PAYLOAD_SLACK;
  let bytes;
  if (plain) {
    if (Math.floor(data.length * 3 / 4) > cap) throw tooLarge("share link's graph", maxGraphBytes);
    bytes = Buffer.from(data, "base64url");
  } else {
    const gz = Buffer.from(data, "base64url");
    try {
      bytes = gunzipSync(gz, { maxOutputLength: cap });
    } catch (e) {
      if (isSizeError(e)) throw tooLarge("share link's graph", maxGraphBytes);
      if (strict) throw badShareLink(`its #${kind}= payload is not intact gzip data, ${DAMAGED_LINK}`);
      const start = gzipBodyOffset(gz);
      if (start < 0) return;
      let lax;
      try {
        lax = inflateRawSync(gz.subarray(start, Math.max(start + 1, gz.length - 8)), { maxOutputLength: cap, finishFlush: zlibConstants.Z_SYNC_FLUSH });
      } catch (e2) {
        if (isSizeError(e2)) throw tooLarge("share link's graph", maxGraphBytes);
        return; // the engine's lax decoder gets nothing either, and refuses the link
      }
      assertCheapRepair(lax, kind); // the engine repairs what its lax decoder gives it
      return;
    }
  }
  let parsed;
  try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch {
    if (!strict) { assertCheapRepair(bytes, kind); return; }
    throw badShareLink(`its #${kind}= payload is not valid JSON, ${DAMAGED_LINK}`);
  }
  if (!isPlainObject(parsed)) throw new GraphRefusedError([{ code: "BAD_GRAPH", message: "the share link does not contain a workflow graph" }]);
}

/**
 * Read `graph` | `url` and `inputs` from tool arguments.
 * With `limits`, the graph's size is checked before it is parsed or inflated.
 * With `allowShortLinks: false` (every HTTP listener: a stranger's call) a
 * share link is decoded offline only: it must carry its fragment, `fetch` is
 * never used, a damaged link is refused instead of repaired, the size checks
 * apply even without `limits`, and the input names are counted before any is
 * read: more than MAX_LOAD_INPUTS are refused unread (INPUTS_TOO_LARGE). On a
 * free server, `recovered: true` marks a link the engine repaired.
 * @returns {Promise<{graph: object, source: "graph"|"url", url: string|null, inputs: Record<string,string>, recovered?: true}>}
 */
export async function readGraphArgs(args, { allowShortLinks = true, fetch = globalThis.fetch, limits = null } = {}) {
  const maxGraphBytes = limits ? { ...DEFAULT_LIMITS, ...limits }.maxGraphBytes : null;
  if (!isPlainObject(args)) throw new GraphArgsError("arguments must be an object");
  const hasGraph = args.graph != null && args.graph !== "";
  const hasUrl = args.url != null && args.url !== "";
  if (hasGraph && hasUrl) {
    throw new GraphArgsError('pass either "graph" (a nanoodle graph object) or "url" (a share link), not both');
  }
  if (!hasGraph && !hasUrl) {
    throw new GraphArgsError('pass "graph" (a nanoodle graph object) or "url" (a share link); neither was given');
  }

  let inputs = {};
  if (args.inputs != null) {
    if (!isPlainObject(args.inputs)) {
      throw new GraphArgsError('"inputs" must be an object mapping input names to string values');
    }
    // A stranger's names are counted before any is read. A 32 MiB request
    // holds about two million one-letter inputs, and reading and copying each
    // of them held every caller's requests for 16 s or more before any count
    // was checked. A stdio server's own operator is held to no count.
    if (!allowShortLinks) {
      const L = { ...DEFAULT_LIMITS, ...(limits || {}) };
      const count = Object.keys(args.inputs).length;
      if (count > MAX_LOAD_INPUTS) {
        throw new GraphRefusedError([{ code: "INPUTS_TOO_LARGE", message: `${count} inputs given; this server accepts at most ${Math.min(L.maxInputKeys, MAX_LOAD_INPUTS)}` }]);
      }
    }
    for (const [k, v] of Object.entries(args.inputs)) {
      if (typeof v !== "string") {
        throw new GraphArgsError(`"inputs.${clipName(k)}" must be a string (got ${Array.isArray(v) ? "an array" : v === null ? "null" : typeof v})`);
      }
    }
    inputs = { ...args.inputs };
  }

  if (hasGraph) {
    let graph = args.graph;
    if (typeof graph === "string") {
      if (maxGraphBytes != null && graph.length > maxGraphBytes) throw tooLarge("graph", maxGraphBytes);
      try { graph = JSON.parse(graph); } catch {
        throw new GraphArgsError('"graph" is a string but not valid JSON; pass the graph object itself');
      }
    }
    if (!isPlainObject(graph)) throw new GraphArgsError('"graph" must be a nanoodle graph object ({ "nodes": [...], "links": [...] })');
    return { graph, source: "graph", url: null, inputs };
  }

  if (typeof args.url !== "string" || !args.url.trim()) throw new GraphArgsError('"url" must be a non-empty string');
  const url = args.url.trim();
  // Decide with the engine's own rule which links it would fetch: "#g=" found
  // anywhere in the url is not enough, only the first "#" counts.
  const frag = HTTP_URL_RE.test(url) ? shareFragmentOf(url) : url;
  if (!allowShortLinks && frag === null) {
    const why = url.includes("#") ? "; this url's first # fragment is not one" : "";
    throw new GraphRefusedError([{
      code: "SHORT_LINK",
      message: `this server does not follow short links; pass the full share link that carries its #g=, #j= or #a= fragment${why}, or pass the graph itself as "graph"`,
    }]);
  }
  const cap = maxGraphBytes != null ? maxGraphBytes : allowShortLinks ? null : DEFAULT_LIMITS.maxGraphBytes;
  if (cap != null) {
    if (url.length > cap * 2) throw tooLarge("share link", cap);
    if (frag !== null) checkShareFragment(frag, cap, !allowShortLinks);
  }
  // A short link (free servers only) is size-checked at each redirect target
  // before the engine decodes the fragment it finds there.
  let redirectRefusal = null;
  const decodeFetch = !allowShortLinks ? refuseShortLinkFetch : async (target, init) => {
    const res = await fetch(target, init);
    const loc = res && res.status >= 300 && res.status < 400 && res.headers ? res.headers.get("location") : null;
    let next = null;
    try { next = loc ? new URL(loc, target) : null; } catch { /* the engine reports the bad redirect */ }
    if (!next) return res;
    try {
      if (cap != null && next.href.length > cap * 2) throw tooLarge("share link", cap);
      const hop = shareFragmentOf(next.hash);
      if (hop && cap != null) checkShareFragment(hop, cap, false);
      if (!HTTP_URL_RE.test(next.href)) {
        // Preserve fragment-only decoding for app redirects. SDK 0.17 follows
        // only HTTP(S) share URLs, so never pass it a different scheme to fetch.
        if (!hop) throw badShareLink("a non-HTTP redirect must carry a share fragment");
        return new Response(null, { status: 302, headers: { location: hop } });
      }
    } catch (e) { redirectRefusal = e; throw e; }
    return res;
  };
  let decoded;
  try {
    decoded = await decodeShareUrl(url, { fetch: decodeFetch, followShortLinks: allowShortLinks, salvage: allowShortLinks });
  } catch (e) {
    if (redirectRefusal) throw redirectRefusal;
    throw new GraphRefusedError([{ code: "BAD_GRAPH", message: `could not read the share link: ${(e && e.message) || e}` }]);
  }
  if (!decoded || !isPlainObject(decoded.graph)) {
    throw new GraphRefusedError([{ code: "BAD_GRAPH", message: "the share link does not contain a workflow graph" }]);
  }
  // checkShareFragment already refused a damaged link here; never run a repaired guess on a paid server.
  if (!allowShortLinks && decoded.recovered) throw badShareLink(`the payload is damaged, ${DAMAGED_LINK}`);
  // A free server keeps the engine's repair, and passes its mark on so the caller can be told to copy the link again.
  return { graph: decoded.graph, source: "url", url, inputs, ...(decoded.recovered ? { recovered: true } : {}) };
}

// ---------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------

import { GAME_INPUTS, MEDIA_INPUT_PORTS, MEDIA_TEXT_PORTS, isHostedMediaType, mediaChecks, mediaFieldProblems, pictureRefusals, rendersOnlyVideo } from "./media-policy.mjs";

/** Ports whose value the engine treats as media (it may fetch or inline it). Same set as the engine's run loop. */
const MEDIA_PORT_RE = /^(?:image|mask|audio|video|model|endframe|mesh|game|drawing)$|^(?:img|image|ref|clip|vid|frame|mesh)\d+$/;
const MEDIA_OUT_TYPES = new Set(["image", "audio", "video", "model3d", "game"]);
/**
 * The ports a text wire may feed, per allowed node type. Deny by default: a
 * wire replaces its target field at run time, after the price was set, so
 * only text the price either counts or cannot depend on may be wired:
 *   - the local media controls enumerated in media-policy.mjs. The cut
 *     length for a priced avatar stays fixed (checked below);
 *   - prompts, Motion Director plans, a decide's question and labels (options) and
 *     scale (levels), all priced at the longest text that can reach them;
 *   - a music node's lyrics and negative_prompt, and an image or edit node's
 *     negativePrompt, which the engine sends as written and no price reads (a
 *     song is priced per generation or per second, an image per image, and
 *     the same fields written literally are unpriced in the same way).
 * A tts node's instructions stay literal: speech is billed by the length of
 * its text and the price counts only the prompt. Every other port the engine
 * accepts (model, size, duration, mode, extraJson, seed, voice, temperature,
 * timeoutMs, a text node's own text, a join's separator, and any port a newer
 * engine adds) must be a literal field.
 * tests/custom-workflow-intake.test.mjs checks this against every port the
 * engine accepts, and checks that the workflows this repo ships still pass.
 */
const voiceNetworkFields = ["speaker", "delivery", "pace", "pronunciations", "cast"];

export const TEXT_WIRE_PORTS = Object.freeze(Object.fromEntries(Object.entries({
  ...MEDIA_TEXT_PORTS,
  text: [], choice: [], comment: [],
  upload: [], vupload: [], aupload: [], mupload: [], dupload: [],
  split: ["text"], compare: ["text", "value"], endpoint: ["text", "prompt"],
  vision: ["q"], inpaint: ["prompt", "negativePrompt"],
  transcribe: [], cleanvoice: [], splitsong: [], remix: ["prompt", "lyrics"],
  vedit: ["prompt"], videosound: ["prompt"],
  join: ["a", "b"],
  llm: ["prompt", "system"],
  collisionnet: ["style", "strength", "seed"],
  effectsnet: ["style", "strength", "seed"],
  steeringnet: ["style", "strength", "seed"],
  voicenet: voiceNetworkFields,
  game: ["prompt"], draw2d: ["prompt"], build3d: ["prompt"], animated: ["prompt", "clip", "duration", "loop"],
  circuit: ["prompt", "circuit"], case: ["prompt", "circuit"], program: ["prompt", "circuit"],
  skeleton: ["prompt"], facerig: ["prompt"], motiondirector: ["prompt", "plan"], artdirector: ["prompt", "plan"],
  decide: ["text", "question", "options", "levels"],
  image: ["prompt", "negativePrompt"], edit: ["prompt", "negativePrompt"], tvideo: ["prompt"], ivideo: ["prompt"],
  music: ["prompt", "lyrics", "negative_prompt"], tts: ["prompt"], model3d: ["prompt"],
}).map(([type, ports]) => [type, Object.freeze(ports)])));
/**
 * The media ports a wire may feed, per allowed node type, and the media each
 * takes. The llm and decide prices count numbered img ports. Their media
 * must come from an upstream node. Audio, video and document input lengths are
 * unknown before the run, so hosted llm steps take only text and images.
 */
const MEDIA_WIRE_PORTS = {
  ...MEDIA_INPUT_PORTS,
  vision: [[/^image$/, "image"]],
  inpaint: [[/^(?:image|mask)$/, "image"]],
  vedit: [[/^video$/, "video"]], videosound: [[/^video$/, "video"]],
  transcribe: [[/^audio$/, "audio"]], remix: [[/^audio$/, "audio"]], splitsong: [[/^audio$/, "audio"]],
  tts: [[/^audio$/, "audio"]],
  cleanvoice: [[/^audio$/, "audio"], [/^video$/, "video"]],
  endpoint: [[/^image$/, "image"], [/^audio$/, "audio"], [/^video$/, "video"]],
  game: [[/^image\d*$/, "image"], [/^mesh\d*$/, "model3d"], [/^vid\d*$/, "video"], [/^audio$/, "audio"], [/^game$/, "game"]],
  draw2d: [[/^image\d*$/, "image"], [/^drawing$/, "image"]],
  build3d: [[/^image\d*$/, "image"], [/^mesh$/, "model3d"]],
  circuit: [[/^image\d*$/, "image"]],
  case: [[/^image\d*$/, "image"], [/^mesh$/, "model3d"]],
  program: [[/^image\d*$/, "image"]],
  animated: [[/^image\d*$/, "image"], [/^mesh$/, "model3d"]],
  skeleton: [[/^mesh$/, "model3d"]],
  facerig: [[/^mesh$/, "model3d"]],
  llm: [[/^img\d+$/, "image"]],
  decide: [[/^img\d+$/, "image"]],
  edit: [[/^image\d*$/, "image"]],
  tvideo: [[/^ref\d+$/, "image"]],
  ivideo: [[/^(?:image|endframe)$/, "image"]],
  // One picture per view. The selected model determines the order and count.
  model3d: [[/^image(?:[2-9]|[1-9]\d+)?$/, "image"], [/^model$/, "model3d"]],
};
const mediaPortKind = (type, port) => ((MEDIA_WIRE_PORTS[type] || []).find(([re]) => re.test(port)) || [])[1] || null;
const UNSAFE_VALUE_RE = /^\s*(https?|data|file|blob):/i;
/** Opaque unless a model has its own validator, price and send-time guard. */
const OPAQUE_FIELDS = ["modelOpts", "extraJson"];
const isEmptyOpaque = (v) => v == null || (typeof v === "string" && !v.trim())
  || (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0);
const WHOLE_RE = /^\d+$/;
const wholeSetting = (v, min, max = Infinity) => {
  if (v == null) return true;
  if (typeof v !== "string" && typeof v !== "number") return false;
  const s = String(v).trim();
  return !s || (WHOLE_RE.test(s) && +s >= min && +s <= max);
};
const SECONDS_RE = /^\d+(?:\.\d+)?$/;
const RECORDING_TYPES = new Set(["transcribe", "remix", "cleanvoice", "splitsong", "videosound", "vedit"]);
const UPLOAD_TYPES = new Set(["upload", "vupload", "aupload", "mupload", "dupload"]);
const DURATION_TYPES = new Set(["tvideo", "ivideo", "music", "lipsync", "vedit", "remix"]);
const LORA_TYPES = new Set(["tvideo", "ivideo", "vedit"]);

/**
 * What a source port carries: the engine's declared output type, or text for
 * a branching decide's yes/no. Numbered frames and pictures each carry
 * one image. Composite takes the whole list. Palette inputs need a single
 * picture, and other local steps take the first picture in a list. A
 * provider request may not take an unpriced list.
 * Opaque outputs remain refused.
 */
function sourceType(S, port, destination) {
  const dynamic = hostedOutputType(S, port);
  if (dynamic !== undefined) return dynamic;
  if (S.type === "vframes" && /^frame[1-9]\d?$/.test(port) && +port.slice(5) <= 48) return "image";
  if (S.type === "model3d" && (destination === "render3d" || destination === "slice-3d")
      && /^model(?:[2-9]|[1-9]\d+)$/.test(port)) return "model3d";
  if (S.type === "image" || S.type === "edit" || S.type === "inpaint") {
    if (/^picture[1-9]\d?$/.test(port) || (port === "images" && isHostedMediaType(destination) && destination !== "lipsync")) return "image";
  }
  if (S.type === "decide" && S.fields.branch === true && (port === "yes" || port === "no")) return "text";
  const out = (NODE_TYPES[S.type].outputs || []).find((o) => o.name === port);
  return out ? out.type : null;
}

/** What a wire may feed on a node of this type, in words. */
function wirablePorts(type) {
  const parts = (TEXT_WIRE_PORTS[type] || []).map((p) => `"${p}"`);
  if (MEDIA_WIRE_PORTS[type]) parts.push("its media inputs");
  return parts.length ? parts.join(", ") : "nothing";
}

const isPaidNode = (n) => graphModelKinds({ nodes: [n] }).size > 0;
const canProduceMedia = n => isHostedMediaType(n.type) || isPaidNode(n) || UPLOAD_TYPES.has(n.type) || n.type === "endpoint";
const usesOutputLimit = type => type === "llm" || type === "vision" || patchlingChat(type);

/**
 * The fields that name a model, per node type: the engine's own settings of
 * kind "model" (an endpoint's "model" is free text it posts, not a model id).
 */
export const MODEL_ID_FIELDS = Object.freeze(Object.fromEntries(Object.entries(SETTING_SPECS)
  .map(([type, specs]) => [type, Object.freeze((Array.isArray(specs) ? specs : []).filter((s) => s && s.kind === "model").map((s) => s.f))])
  .filter(([, fields]) => fields.length)));

/**
 * The fields that must hold text, per node type (nanoodle values.mjs). The engine refuses a run
 * with a list or an object in one, so it is refused here, before anyone pays for that run.
 */
const TEXT_KINDS = new Set(["textarea", "text", "model", "choice"]);
const TEXT_FIELDS = new Map(Object.keys(NODE_TYPES).map((type) => [type, [...new Set([
  ...[...(INPUT_SPECS[type] || []), ...(SETTING_SPECS[type] || [])].filter((s) => TEXT_KINDS.has(s.kind)).map((s) => s.f),
  ...(type === "choice" ? ["options", "selected"] : []),
])]]));

/**
 * A model id as the engine sends it: trimmed text (nanoodle nodes.mjs mdl()).
 * The engine looks the same field up in the catalog as written, so an id with
 * spaces around it was priced and guarded under one id and run under another:
 * a tts node's priced character limit never reached the engine, which then
 * sent the whole generated prompt, and the guard refused it mid-run.
 */
const modelIdOf = (v) => String(v || "").trim();

// These runners can supply defaults. A non-text value must never silently
// select a different model when the graph is bound for a paid run.
function badHostedModel(n) {
  if ((RECORDING_TYPES.has(n.type) || n.type === "artdirector" || n.type === "animated" || isHardware(n.type) || paidFit(n.type) || n.type === "vision" || n.type === "inpaint") &&
      n.fields?.model != null && typeof n.fields.model !== "string") {
    return { code: "BAD_FIELD", nodeId: n.id, type: n.type,
      message: `${label(n)}: fields.model must be a model ID supplied as text.` };
  }
}

/** The most characters of a caller's name, type or field key one refusal repeats. */
const MAX_NAME_CHARS = 200;
/**
 * A caller's name, type or field key cut to a readable length. One long name
 * is repeated in every refusal that mentions its node, so left whole it would
 * let a small graph fill an answer with megabytes.
 */
function clipName(s) {
  const t = String(s);
  if (t.length <= MAX_NAME_CHARS) return t;
  const end = /[\ud800-\udbff]/.test(t[MAX_NAME_CHARS - 2]) ? MAX_NAME_CHARS - 2 : MAX_NAME_CHARS - 1; // never split a character in two
  return `${t.slice(0, end)}…`;
}
const label = (n) => `node "${clipName(displayName(n))}" (${clipName(n.type)})`;

function isLoraUrlPath(type, path) {
  if (!LORA_TYPES.has(type)) return false;
  if (path.length === 1 && path[0] === "loraUrl") return true;
  return path.length === 3 && path[0] === "loras" && typeof path[1] === "number" && path[2] === "url";
}

function walkStrings(value, path, visit) {
  if (typeof value === "string") { visit(value, path); return; }
  if (Array.isArray(value)) { value.forEach((v, i) => walkStrings(v, path.concat(i), visit)); return; }
  if (value && typeof value === "object") for (const k of Object.keys(value)) walkStrings(value[k], path.concat(k), visit);
}

const fieldPath = (path) => "fields" + path.map((p) => (typeof p === "number" ? `[${p}]` : `.${clipName(p)}`)).join("");

/** The most refusals one check lists; the last line counts the rest. */
export const MAX_REFUSALS = 100;
/** The longest one refusal's message may be; a longer one keeps its start and end. */
const MAX_MESSAGE_CHARS = 1000;
/** The most characters the listed refusals may hold together (messages, node ids and types); the rest are counted. */
const MAX_REFUSAL_CHARS = 50_000;
function clipMessage(s) {
  const t = String(s);
  if (t.length <= MAX_MESSAGE_CHARS) return t;
  const half = MAX_MESSAGE_CHARS / 2 - 2;
  return `${t.slice(0, half)} … ${t.slice(-half)}`;
}
const refusalChars = (r) => String(r.message).length + String(r.nodeId ?? "").length + String(r.type ?? "").length;

/**
 * A refusal list cut to what one answer lists: each message clipped, at most
 * MAX_REFUSALS refusals and MAX_REFUSAL_CHARS in total, and a last line counting
 * the rest. The first refusal is always listed. `unlisted` counts problems the
 * caller found but did not build (tools.mjs inputRefusals stops building unknown
 * input names past MAX_REFUSALS). Mutates and returns the list.
 */
export function limitRefusals(refusals, unlisted = 0) {
  let listed = refusals.length + unlisted > MAX_REFUSALS ? Math.min(refusals.length, MAX_REFUSALS - 1) : refusals.length;
  let chars = 0;
  for (let i = 0; i < listed; i++) {
    refusals[i].message = clipMessage(refusals[i].message);
    chars += refusalChars(refusals[i]);
    if (i > 0 && chars > MAX_REFUSAL_CHARS) listed = i;
  }
  const more = refusals.length - listed + unlisted;
  if (more > 0) {
    const { code } = refusals[Math.min(listed, refusals.length - 1)];
    refusals.length = listed;
    refusals.push({ code, message: `and ${more} more problem${more === 1 ? "" : "s"}, not listed; fix the ones above and check the graph again` });
  }
  return refusals;
}
/** How far over its node, link or input cap a graph is still loaded and checked (and so priced by price_noodle). */
const LOAD_OVER_CAP = 4;
/**
 * The most nodes, and links, the engine is asked to load when the limits set
 * no cap on them (maxNodes or maxLinks Infinity: a free listener's run check,
 * RUN_CHECK_LIMITS in tools.mjs, holds no node count against its callers).
 * The engine's loader takes time that grows with the square of the node count
 * and runs on the event loop every caller shares: about 40 ms at 400 nodes,
 * 20 s at 9,500, which a free listener's byte limit allows.
 */
export const MAX_LOAD_NODES = 400;
const MAX_LOAD_LINKS = MAX_LOAD_NODES * 10;
/**
 * The most input names read from one call, whatever the limits: ten per node
 * at MAX_LOAD_NODES. A graph has a few inputs per node, and an honest caller
 * names each once, so only a request built to stall the server passes this.
 * readGraphArgs refuses more before it reads any of them.
 */
export const MAX_LOAD_INPUTS = MAX_LOAD_NODES * 10;
const loadCap = (cap, uncapped) => (Number.isFinite(cap) ? cap * LOAD_OVER_CAP : uncapped);

/**
 * What can be checked of a caller's graph before the engine loads it: its
 * shape and its raw counts (checkGraphSafety's step 1b, on its own). Loading
 * takes time that grows with the square of the node count, thousands of tiny
 * nodes fit in the byte cap, and so do tens of thousands of links, each of
 * which would add its own refusal to the answer. The engine reads any string
 * as a list of links (one per character) and copies a string's characters
 * into a node's fields, so those must be a list and an object. Counts the raw
 * arrays, comments included. A graph a little over a cap is still loadable,
 * so price_noodle can show what it would cost; far over it (LOAD_OVER_CAP
 * times the cap, or MAX_LOAD_NODES, MAX_LOAD_LINKS and MAX_LOAD_INPUTS where
 * the limits set none), it is not.
 * A server that skips the safety check (--allow-unsafe-graphs) still refuses
 * what is not `loadable` before the engine sees it.
 * @returns {{ refusals: Array, loadable: boolean }}
 */
export function preloadCheck(graph, { inputs = {}, limits = DEFAULT_LIMITS } = {}) {
  const L = { ...DEFAULT_LIMITS, ...(limits || {}) };
  const refusals = [];
  const stop = () => ({ refusals, loadable: false });
  const raw = graph && typeof graph === "object" ? graph : {};
  if (raw.links != null && !Array.isArray(raw.links)) {
    refusals.push({ code: "BAD_GRAPH", message: `"links" must be a list of links ({ "from": {...}, "to": {...} }), or left out` });
    return stop();
  }
  const rawCount = Array.isArray(raw.nodes) ? raw.nodes.length : 0;
  const rawLinks = Array.isArray(raw.links) ? raw.links.length : 0;
  const keyCount = isPlainObject(inputs) ? Object.keys(inputs).length : 0;
  const nodeLoad = loadCap(L.maxNodes, MAX_LOAD_NODES), linkLoad = loadCap(L.maxLinks, MAX_LOAD_LINKS), inputLoad = loadCap(L.maxInputKeys, MAX_LOAD_INPUTS);
  if (rawCount > L.maxNodes || rawCount > nodeLoad) {
    refusals.push({ code: "TOO_MANY_NODES", message: `the graph has ${rawCount} nodes (comments included); this server accepts at most ${Math.min(L.maxNodes, nodeLoad)}` });
    if (rawCount > nodeLoad) return stop();
  }
  if (rawLinks > L.maxLinks || rawLinks > linkLoad) {
    refusals.push({ code: "TOO_MANY_LINKS", message: `the graph has ${rawLinks} links; this server accepts at most ${Math.min(L.maxLinks, linkLoad)}` });
    if (rawLinks > linkLoad) return stop();
  }
  // Each input name the graph does not have would get its own line in price_noodle's answer.
  if (keyCount > inputLoad) {
    refusals.push({ code: "INPUTS_TOO_LARGE", message: `${keyCount} inputs given; this server accepts at most ${Math.min(L.maxInputKeys, inputLoad)}` });
    return stop();
  }
  for (let i = 0; i < rawCount; i++) {
    const f = raw.nodes[i] && typeof raw.nodes[i] === "object" ? raw.nodes[i].fields : null;
    if (f != null && (typeof f !== "object" || Array.isArray(f))) {
      refusals.push({ code: "BAD_GRAPH", message: `the node at position ${i + 1} has "fields" that are not an object; a node's fields are { "name": value, ... }` });
      return stop();
    }
  }
  return { refusals, loadable: true };
}

/**
 * A lower bound on the bytes of JSON `value` serializes to, worked out only
 * until it passes `cap`: then the bound so far, which is more than `cap`, is
 * returned. A caller's graph arrives parsed, and one object in it (its fields,
 * a node, the graph itself) can hold millions of names in a 32 MiB request;
 * serializing all of that to measure it held every caller's requests for a
 * second or more per check. Walking stops after at most `cap` values, so only
 * reading an object's names is left, which serializing it does as well.
 * Every name or string counts at least its UTF-16 length plus its quotes
 * (UTF-8 never takes fewer bytes, and an escape takes more), and any other
 * value at least a byte. What JSON.stringify leaves out (undefined, functions)
 * and what it hands to toJSON count nothing, and neither does the name of a
 * member whose value has a toJSON (it may return undefined, which leaves the
 * member out). The bound holds for what JSON.parse gives and for plain
 * objects; an in-process caller's getter that answers differently on each
 * read is measured by whichever read comes later. Exported for tests.
 */
export function jsonBytesAtLeast(value, cap) {
  if (!Number.isFinite(cap)) return 0;
  let low = 0;
  const pending = [value];
  while (pending.length && low <= cap) {
    const v = pending.pop();
    if (typeof v === "string") { low += v.length + 2; continue; }
    if (v === null || typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") { low += 1; continue; }
    if (typeof v !== "object" || typeof v.toJSON === "function") continue;
    if (v instanceof String || v instanceof Number || v instanceof Boolean) { low += 1; continue; }
    low += 2;
    if (Array.isArray(v)) {
      // A comma between elements; each element is counted as it is reached.
      low += Math.max(0, v.length - 1);
      for (let i = 0; i < v.length && low <= cap; i++) pending.push(v[i]);
      continue;
    }
    const kept = MANY_NAMES.get(v);
    const names = kept || Object.keys(v);
    if (!kept && names.length >= MANY_NAMES_FROM) MANY_NAMES.set(v, names);
    for (const k of names) {
      if (low > cap) break;
      // A kept list may name a member deleted, or made one JSON skips, since: it counts nothing.
      if (kept && !Object.prototype.propertyIsEnumerable.call(v, k)) continue;
      const x = v[k];
      if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
      if ((typeof x === "object" || typeof x === "bigint") && x !== null && typeof x.toJSON === "function") continue;
      low += k.length + 3;
      pending.push(x);
    }
  }
  return low;
}

/**
 * The names of each object with very many of them, as jsonBytesAtLeast last
 * read them. Reading two million names takes most of a second, and one
 * price_noodle call checks the same graph twice (for a NEAR-paid server and
 * for this one). A list kept from before can only undercount: a name deleted
 * or made non-enumerable since is skipped, one added since is missed, and the
 * exact count still follows whenever the lower bound stays under the cap.
 * Kept only while the object itself is.
 */
const MANY_NAMES = new WeakMap();
const MANY_NAMES_FROM = 4096;

// A video-only render produces no image. A Decide can forward an image only
// if one reaches it. Model-specific requirements use this same test at quote time.
function effectiveWire(g, byId = new Map(g.nodes.map(n => [n.id, n])), missing) {
  const decideImage = new Map();
  const carries = (l) => {
    const S = byId.get(l.from.node);
    // Explicitly omitted optional inputs yield no file. They cannot satisfy
    // a required downstream port even if an earlier saved file was present.
    if (UPLOAD_TYPES.has(S?.type) && optionalNode(S)) {
      const field = { upload: "image", aupload: "audio", vupload: "video", mupload: "model", dupload: "document" }[S.type];
      return !blank(S.fields[field]) || (field !== "document" && !blank(S.fields.url));
    }
    if (!S || l.from.port !== "image") return true;
    if (S.type === "render3d") return !rendersOnlyVideo(g, S, missing);
    if (S.type !== "decide") return true;
    if (!decideImage.has(S.id)) {
      decideImage.set(S.id, false); // a cycle carries nothing (graph loading refuses it)
      decideImage.set(S.id, g.links.some((x) => x.to.node === S.id && /^img\d+$/.test(x.to.port) && carries(x)));
    }
    return decideImage.get(S.id);
  };
  return carries;
}

/**
 * Check a caller's graph against the paid-server rules. Never throws; collects
 * every refusal (up to MAX_REFUSALS and MAX_REFUSAL_CHARS are listed, the last line counting the rest).
 * @returns {{ ok: boolean, refusals: Array, workflowGraph: object|null }}
 */
export function checkGraphSafety(graph, { inputs = {}, limits = DEFAULT_LIMITS, paid = false } = {}) {
  const L = { ...DEFAULT_LIMITS, ...(limits || {}) };
  const refusals = [];
  const done = (workflowGraph) => {
    // One refusal per string, link or input, or one long name, id or message
    // repeated in many of them, would let a small graph fill an answer with
    // megabytes; list the first ones and count the rest. The first is always listed.
    limitRefusals(refusals);
    return { ok: refusals.length === 0, refusals, workflowGraph };
  };

  // 1. size: plainly too large without serializing it, then exactly. A graph
  // that cannot be walked (an in-process caller's getter that throws) is
  // left to the exact count, which reports it.
  let plainlyTooLarge = false;
  try { plainlyTooLarge = jsonBytesAtLeast(graph, L.maxGraphBytes) > L.maxGraphBytes; } catch { /* measured below */ }
  if (plainlyTooLarge) {
    refusals.push({ code: "GRAPH_TOO_LARGE", message: `the graph is more than ${L.maxGraphBytes} bytes of JSON, the most this server accepts` });
    return done(null);
  }
  let bytes;
  try { bytes = Buffer.byteLength(JSON.stringify(graph) ?? ""); } catch (e) {
    refusals.push({ code: "BAD_GRAPH", message: `the graph is not plain JSON: ${(e && e.message) || e}` });
    return done(null);
  }
  if (bytes > L.maxGraphBytes) {
    refusals.push({ code: "GRAPH_TOO_LARGE", message: `the graph is ${bytes} bytes of JSON; this server accepts at most ${L.maxGraphBytes}` });
    return done(null);
  }

  // 1b. shape and counts, before the engine loads the graph (preloadCheck).
  const pre = preloadCheck(graph, { inputs, limits: L });
  refusals.push(...pre.refusals);
  if (!pre.loadable) return done(null);

  // 2. load with the engine
  let wf;
  try { wf = new Workflow(graph, { quiet: true }); } catch (e) {
    refusals.push({ code: "BAD_GRAPH", message: `not a usable nanoodle graph: ${(e && e.message) || e}` });
    return done(null);
  }
  const g = wf.graph;
  const training = hostedTrainingRefusal(g);
  if (training) {
    refusals.push(training);
    return done(g);
  }
  const settingProblem = savedSettingRefusal(g);
  if (settingProblem) {
    refusals.push(settingProblem);
    return done(null);
  }
  const byId = new Map(g.nodes.map((n) => [n.id, n]));

  const seen = new Set();
  for (const n of g.nodes) {
    if (seen.has(n.id)) refusals.push({ code: "BAD_GRAPH", message: `two nodes share the id "${n.id}"; node ids must be unique`, nodeId: n.id, type: n.type });
    seen.add(n.id);
  }
  if (seen.size === g.nodes.length) {
    try { planBranches(g, topoSort(g).map(n => n.id)); } catch (e) { refusals.push({ code: "BAD_GRAPH", message: String((e && e.message) || e) }); }
  }

  for (const { code, nodeId, message } of wf.loadWarnings) {
    if (code === "cycle") continue; // topoSort already recorded BAD_GRAPH above
    const n = byId.get(nodeId);
    if (code === "unknown-node-type" && n) {
      refusals.push({
        code: "UNKNOWN_NODE", nodeId, type: n.type,
        message: `node "${clipName(displayName(n))}" has unknown type "${clipName(n.type)}"; use one of the allowed types listed by noodle_guide`,
      });
    } else if (code === "media-placeholder") {
      refusals.push({
        code: "UNSAFE_FIELD", ...(n ? { nodeId, type: n.type } : {}),
        message: n && UPLOAD_TYPES.has(n.type)
          ? `${label(n)} cannot read server file paths. Supply ${n.type === "dupload" ? "an inline document data URL" : "a typed base64 data URL or public HTTPS file"}.`
          : `${n ? label(n) : "a node"} cannot supply a file in this field. Use a matching input node and wire its output to this step.`,
      });
    } else {
      // Invalid, competing or unsupported wires. Keep the engine's exact reason.
      refusals.push({ code: "UNSAFE_WIRING", message });
    }
  }

  // 4. node types
  for (const n of g.nodes) {
    if (n.unknown) continue; // reported as UNKNOWN_NODE
    const p = NODE_POLICY[n.type];
    if (!p || !p.allowed) {
      const why = p ? p.why : "Not on this server's allowlist.";
      refusals.push({
        code: "NODE_NOT_ALLOWED", nodeId: n.id, type: n.type,
        message: `${label(n)} is not allowed on a paid server: ${why}`,
      });
    }
  }

  // A field can contain media or a remote destination only on a source
  // whose content, type and exact role were checked here. Do no IO on a quote.
  const hasUploads = g.nodes.some(n => UPLOAD_TYPES.has(n.type) || n.type === "inpaint");
  if (hasUploads) refusals.push(...hostedInputRefusals(g, { inputs }));
  if (g.nodes.some(n => n.type === "endpoint")) refusals.push(...hostedEndpointProblems(g));

  // 5. wiring
  const allowedNode = (n) => !!n && !n.unknown && !!(NODE_POLICY[n.type] && NODE_POLICY[n.type].allowed);
  for (const l of g.links) {
    const S = byId.get(l.from.node), D = byId.get(l.to.node);
    if (!allowedNode(S) || !allowedNode(D)) continue; // the node itself is already refused
    const port = l.to.port;
    const srcType = sourceType(S, l.from.port, D.type);
    const base = { code: "UNSAFE_WIRING", nodeId: D.id, type: D.type };
    // A control wire selects a branch. It never replaces a setting. Reserve
    // both paths in priceGraph, then meter only the requests the SDK made.
    if (port === "runIf" && takesRunIf(D.type) && isAnswer(l, S)) continue;
    if (D.type === "game" && Object.hasOwn(GAME_INPUTS, port)) {
      const type = GAME_INPUTS[port];
      if (S.type !== type || l.from.port !== "network")
        refusals.push({ ...base, message: label(D) + ": wire " + type + ".network to " + port + "." });
      continue;
    }
    const mediaKind = mediaPortKind(D.type, port);
    if (mediaKind) {
      if (srcType !== mediaKind || !canProduceMedia(S)) {
        const takes = { model3d: "a 3D model", image: "an image", video: "a video", audio: "audio", game: "a game" }[mediaKind];
        refusals.push({ ...base, message: `${label(D)}: its media port "${port}" is fed by the ${srcType || "unknown"} output "${l.from.port}" of ${label(S)}; media ports accept only media from an upstream workflow step, and "${port}" takes ${takes}` });
      } else if (ART_TARGETS.has(D.type) && l.from.port === "images") {
        refusals.push({ ...base, message: `${label(D)} takes one palette picture. Connect image or picture1 instead of images.` });
      } else if (D.type === "draw2d" && port === "drawing" && !(S.type === "draw2d" && l.from.port === "image")) {
        refusals.push({ ...base, message: `${label(D)}: "drawing" requires the editable image output of another Draw 2D step. Wire a reference picture into "image".` });
      } else if ((isMaker(D.type) || D.type === "facerig" || D.type === "lipsync3d" || bodyStep(D.type)) && mediaKind === "model3d" && l.from.port !== "model") {
        refusals.push({ ...base, message: `${label(D)}: "${port}" requires a GLB file. Wire the model output of an upstream 3D step.` });
      }
      continue;
    }
    if (D.type === "llm" && port === "audio") {
      refusals.push({ ...base, message: `${label(D)}: audio wired into an llm node is billed by its length, which cannot be priced up front; remove the wire from ${label(S)}` });
      continue;
    }
    if (D.type === "model3d" && port === "reference") {
      refusals.push({ ...base, message: `${label(D)}: a texture or style reference is not a view. Remove the "reference" wire or run this graph locally.` });
      continue;
    }
    if (MEDIA_PORT_RE.test(port)) {
      refusals.push({ ...base, message: `${label(D)}: "${port}" is not a media input of this node, so a wire into it would overwrite a setting; remove the wire from ${label(S)}` });
      continue;
    }
    if (port === "length" && (D.type === "trim" || D.type === "extractaudio")
        && g.links.some(x => x.from.node === D.id && byId.get(x.to.node)?.type === "lipsync")) {
      refusals.push({ ...base, message: `${label(D)}: the audio length for an avatar must be known when it is priced. Set fields.length in seconds instead of wiring it.` });
      continue;
    }
    if (!(TEXT_WIRE_PORTS[D.type] || []).includes(port)) {
      const fix = OPAQUE_FIELDS.includes(port) ? "remove the wire" : `set "${port}" in the node's fields instead`;
      refusals.push({ ...base, message: `${label(D)}: a wire from ${label(S)} targets "${port}", which a wire may not set on a paid server because it would change the call after it was priced; ${fix} (on ${D.type} nodes a wire may feed ${wirablePorts(D.type)})` });
      continue;
    }
    if (srcType !== "text") {
      refusals.push({ ...base, message: srcType && MEDIA_OUT_TYPES.has(srcType)
        ? `${label(D)}: its text field "${port}" is fed by the ${srcType} output of ${label(S)}; media can only feed a media port`
        : `${label(D)}: its text field "${port}" is fed by "${l.from.port}" of ${label(S)}, which is not a text output (it carries media or data the price does not cover); wire a text output instead` });
    }
  }

  // 5b. Reject invalid steps before any upstream model is billed. Use the
  // same resolved settings as the run. A Decide can forward a picture only
  // if some input supplies one; a video-only render supplies none.
  const hasMedia = g.nodes.some(n => isHostedMediaType(n.type));
  const hasLogic = g.nodes.some(n => n.type === "split" || n.type === "compare");
  const checkInputs = hasMedia || hasUploads || hasLogic || g.nodes.some(n => gameNetwork(n.type) || isDirector(n.type) || n.type === "animated" || isHardware(n.type) || paidFit(n.type));
  const bound = isPlainObject(inputs) && (checkInputs || g.nodes.some(n => n.type === "game"))
    ? matchInputs(keyedInputs(wf), inputs) : null;
  const unresolved = new Set(bound?.missing.map(({ inp }) => inp.nodeId));
  const effectiveGraph = checkInputs ? { ...g, nodes: g.nodes.map(n => ({ ...n })) } : null;
  if (effectiveGraph && bound) writeInputs(effectiveGraph, bound.assignments);
  const effectiveNodes = effectiveGraph ? new Map(effectiveGraph.nodes.map(n => [n.id, n])) : byId;
  const carries = effectiveWire(effectiveGraph ?? g, effectiveNodes, unresolved);
  // Picture preflight follows the input wires. Skip malformed or dangling
  // links and cycles already refused by graph loading and type checks.
  const validLinks = !refusals.some(r => r.code === "BAD_GRAPH" || r.code === "UNSAFE_WIRING");
  if (hasLogic && validLinks) refusals.push(...inspectHostedLogic(effectiveGraph, unresolved).problems);
  const checkMedia = hasMedia && validLinks
    ? mediaChecks(effectiveGraph, unresolved, carries) : null;
  // Use the same effective inputs as pricing. Leave missing caller
  // inputs and generated text for the later check when they are available.
  function makerInputs(n) {
    const values = { ...effectiveNodes.get(n.id).fields };
    const known = new Set();
    for (const port of TEXT_WIRE_PORTS[n.type]) {
      if (g.links.some(l => l.to.node === n.id && l.to.port === port &&
          (unresolved.has(l.from.node) || !allowedNode(byId.get(l.from.node))))) continue;
      const value = knownText(n, effectiveGraph, port);
      if (value === undefined || (value === null && port === "prompt" && unresolved.has(n.id))) continue;
      if (value !== null) values[port] = value;
      known.add(port);
    }
    return { values, known };
  }
  for (const n of g.nodes) {
    if (!allowedNode(n)) continue;
    const f = n.fields || {};
    const wired = new Set(g.links.filter((l) => l.to.node === n.id && carries(l)).map((l) => l.to.port));
    const count = (re) => [...wired].filter((p) => re.test(p)).length;
    const lines = (v) => [...new Set(String(v == null ? "" : v).split("\n").map((s) => s.trim()).filter(Boolean))];
    const cannotRun = (why) => refusals.push({
      code: "CANNOT_RUN", nodeId: n.id, type: n.type,
      message: isHostedMediaType(n.type)
        ? `${label(n)}. ${why}`
        : `${label(n)} ${why}; as written the run would fail at this node, after the nodes before it were billed`,
    });
    if (isHostedMediaType(n.type) || gameNetwork(n.type)) {
      for (const problem of mediaFieldProblems(n)) {
        refusals.push({ code: "UNSAFE_FIELD", nodeId: n.id, type: n.type, message: `${label(n)}: ${problem}` });
      }
    }
    if (ART_TARGETS.has(n.type) && wiredInto(g, n.id, /^image$/) > 1) {
      refusals.push({ code: "UNSAFE_WIRING", nodeId: n.id, type: n.type,
        message: `${label(n)} takes one palette picture. Keep only one wire into image.` });
    }
    if (checkMedia) {
      try { checkMedia(n); }
      catch (error) { cannotRun(error.message); }
    }
    if (n.type === "tts") {
      if (wiredInto(g, n.id, /^audio$/) > 1) {
        refusals.push({ code: "UNSAFE_WIRING", nodeId: n.id, type: n.type,
          message: `${label(n)} takes a single voice sample. Keep only one wire into audio.` });
      }
      if (hasSpeechRecording(f)) {
        refusals.push({ code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
          message: `${label(n)} needs a wire into audio for a voice sample. Use an Audio input or an earlier recording.` });
      }
    }
    for (const k of TEXT_FIELDS.get(n.type) || []) {
      if (f[k] == null || typeof f[k] !== "object" || wired.has(k)) continue;
      refusals.push({ code: "BAD_FIELD", nodeId: n.id, type: n.type,
        message: `${label(n)}: fields.${k} must be text, not ${Array.isArray(f[k]) ? "a list" : "an object"}` });
    }
    if (RECORDING_TYPES.has(n.type)) {
      const need = n.type === "vedit" || n.type === "videosound" ? "video" : "audio";
      if (n.type === "cleanvoice") {
        if (wired.has("audio") === wired.has("video")) cannotRun("needs one audio or video source");
      } else if (!wired.has(need)) cannotRun(`needs a wire into its ${need} port`);
      if (Number.isNaN(sourceSecondsCap(n))) cannotRun("needs a positive whole number of seconds in fields.maxSourceSeconds");
      if (["url", "audio", "video", "trackUrl", "audioUrl", "videoUrl"].some(key => !blank(f[key]))) {
        refusals.push({ code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
          message: `${label(n)}: use an upload step or an earlier recording instead of a saved media field.` });
      }
    }
    if (n.type === "inpaint") {
      for (const key of ["image", "mask"]) {
        if (!wired.has(key) && blank(effectiveNodes.get(n.id).fields[key])
            && g.links.some(l => l.to.node === n.id && l.to.port === key)) {
          cannotRun(`needs a nonempty picture on its ${key} input`);
        }
      }
    }
    if (gameNetwork(n.type) && validLinks) {
      const { values, known } = makerInputs(n);
      try { networkSettings(n.type, values, field => known.has(field)); }
      catch (error) { cannotRun(error.message); }
    }
    if (n.type === "game") {
      for (const port of Object.keys(GAME_INPUTS)) {
        if (port !== "voice" && !blank(f[port])) refusals.push(savedNetworkRefusal(n, port));
        if (g.links.filter(l => l.to.node === n.id && l.to.port === port).length > 1)
          refusals.push({ code: "UNSAFE_WIRING", nodeId: n.id, type: n.type,
            message: label(n) + " takes only one network on " + port + "." });
      }
    }
    if (n.type === "vision" && !wired.has("image")) cannotRun("needs an image wired into its image port");
    if (n.type === "facerig" || n.type === "lipsync3d" || bodyStep(n.type)) {
      for (const port of n.type === "lipsync3d" ? ["mesh", "audio"] : ["mesh"]) {
        if (g.links.filter(l => l.to.node === n.id && l.to.port === port).length > 1) {
          refusals.push({ code: "UNSAFE_WIRING", nodeId: n.id, type: n.type,
            message: label(n) + " takes one file on " + port + ". Keep a single wire." });
        }
      }
    }
    if (isHardware(n.type)) {
      if (Object.keys(f).some(key => (key === "circuit" || mediaPortKind(n.type, key)) && !blank(f[key]))) {
        refusals.push({ code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
          message: label(n) + " takes a circuit and any files through wires only." });
      }
      for (const port of ["circuit", "mesh"]) {
        if (g.links.filter(l => l.to.node === n.id && l.to.port === port).length > 1) {
          refusals.push({ code: "UNSAFE_WIRING", nodeId: n.id, type: n.type,
            message: label(n) + " takes only one wire on " + port + "." });
        }
      }
      const { values, known } = makerInputs(n);
      const ports = new Map([...wired].map(port => [port, true]));
      const media = new Map();
      if (known.has("circuit") && ports.has("circuit")) {
        ports.set("circuit", !blank(values.circuit));
        media.set("circuit", values.circuit);
      }
      const pending = new Set(known.has("prompt") ? [] : ["prompt"]);
      try {
        checkRequirements(n.type, { ...n, fields: values }, { ports, media, pending });
      } catch (error) { cannotRun(error.message); }
    }
    if (paidFit(n.type)) {
      if (!wired.has("mesh")) cannotRun("needs a GLB connected to mesh");
      if (!blank(f.mesh)) cannotRun("takes a GLB through a wire, not a saved mesh field");
      if (!blank(f.rounds) && Number(f.rounds) !== 0) cannotRun("uses one fixed placement edit. Omit rounds");
      const { values, known } = makerInputs(n);
      known.add("model");
      const check = n.type === "skeleton" ? checkFitFields : faceSettings;
      try { check(values, field => known.has(field)); }
      catch (error) { cannotRun(error.message); }
    }
    if (n.type === "animated") {
      if (!wired.has("mesh")) cannotRun("needs a GLB connected to mesh");
      if (Object.keys(f).some(key => mediaPortKind(n.type, key) && !blank(f[key]))) {
        refusals.push({ code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
          message: label(n) + " takes its model file and any reference pictures through wires only." });
      }
      const { values, known } = makerInputs(n);
      known.add("model");
      known.add("rounds");
      if (known.has("prompt") && blank(values.prompt)) cannotRun("needs a description of the motion");
      try { animationSettings(values, field => known.has(field)); }
      catch (error) { cannotRun(error.message); }
    }
    if (isDirector(n.type)) {
      const { values, known } = makerInputs(n);
      values.target = directorTarget(n);
      known.add("target");
      if (values.model || n.type === "artdirector") known.add("model");
      const links = g.links.filter(l => l.to.node === n.id && allowedNode(byId.get(l.from.node)));
      const sources = port => sourcesOf(links, port, key => byId.get(key), key => effectiveNodes.get(key).fields);
      try {
        if (n.type === "artdirector") {
          if (!wholeSetting(f.rounds, 0, 0)) cannotRun("uses one design edit. Omit rounds");
          checkDesignSources(n.type, values, sources);
          designSettings(n.type, values, field => known.has(field));
        } else {
          checkMotionTargets(n.type, values, sources);
          checkDirector(values, field => known.has(field));
        }
      }
      catch (error) { cannotRun(error.message); }
    } else if (n.type === "edit") {
      const model = modelIdOf(f.model);
      // An own-property lookup: the engine's table is a plain object, so a model named "constructor" would find a function.
      const roles = Object.hasOwn(IMG_INPUT_ROLES, model) && Array.isArray(IMG_INPUT_ROLES[model]) ? IMG_INPUT_ROLES[model] : [];
      const slots = roles.map((role, i) => `${role} (${i === 0 ? "image" : `image${i + 1}`})`);
      const missing = slots.filter((s, i) => !wired.has(i === 0 ? "image" : `image${i + 1}`));
      if (missing.length) cannotRun(`uses ${model}, which needs ${slots.join(", ")} wired, and ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not`);
      else if (!count(/^image\d*$/)) cannotRun("has no source image: wire an image from an upstream image or edit node, or from a decide node that is given images, into its image port");
    } else if (n.type === "ivideo" && !wired.has("image")) {
      cannotRun("has no first frame: wire an image from an upstream image or edit node, or from a decide node that is given images, into its image port");
    } else if (n.type === "decide") {
      // Same order as the engine's decide runner (nanoodle decide.mjs decideRun).
      const mode = f.branch === true ? "yesno" : ["choose", "score", "yesno"].includes(f.mode) ? f.mode : "pick";
      const imgs = count(/^img\d+$/);
      const levels = String(f.levels == null ? "" : f.levels).trim() ? String(f.levels).split("\n").filter((s) => s.trim()).length : 4;
      if (mode === "pick" && imgs < 2) {
        cannotRun(`is in pick mode${f.mode ? "" : " (the default)"}, which compares two or more images, and ${imgs} ${imgs === 1 ? "is" : "are"} wired; wire images into img1, img2, ... or set mode to choose, score or yesno`);
      } else if (mode === "choose" && !wired.has("options") && (lines(f.options).length < 2 || lines(f.options).length > 255)) {
        cannotRun("is in choose mode and needs 2 to 255 different labels in options, one per line");
      } else if (mode === "score" && !wired.has("levels") && (levels < 2 || levels > 10)) {
        cannotRun("is in score mode and needs 2 to 10 levels, worst first, one per line");
      } else if (!imgs && !wired.has("text") && !wired.has("question") && !String(f.question || "").trim()) {
        cannotRun("has nothing to judge: wire text into its text port, wire images into img1, img2, ..., or set a question");
      }
    } else if (n.type === "choice" && !wired.has("options") && !lines(f.options).length) {
      cannotRun("has no options to pick from; set options, one per line");
    }
  }

  // 6a. settings whose value changes the price (they must be what was priced)
  for (const n of g.nodes) {
    const f = n.fields || {};
    for (const k of OPAQUE_FIELDS) {
      if (!isEmptyOpaque(f[k])) {
        if (k === "modelOpts" && n.type === "model3d" && typeof f.model === "string" && f.model.trim() === T3) {
          const problem = t3Problem(f[k], wiredInto(g, n.id, /^image$/));
          if (problem) refusals.push({ code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
            message: `${label(n)}: fields.modelOpts — ${problem}` });
          continue;
        }
        refusals.push({
          code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
          message: `${label(n)}: fields.${k} is sent to the provider as-is and can change the model or the length billed, so a paid server does not accept it; remove it`,
        });
      }
    }
    const modelIssue = badHostedModel(n);
    if (modelIssue) refusals.push(modelIssue);
    if (n.type === "game" && hasSavedGame(f.game)) refusals.push(savedGameRefusal(n));
    if (usesOutputLimit(n.type) && !wholeSetting(f.maxTokens, 1)) {
      refusals.push({
        code: "BAD_FIELD", nodeId: n.id, type: n.type,
        message: `${label(n)}: fields.maxTokens must be a whole number of tokens of at least 1 (or left out for ${outputDefault(n.type)}); got ${JSON.stringify(f.maxTokens)}`,
      });
    }
    if (isMaker(n.type) && !wholeSetting(f.rounds, 0, MAKER[n.type].maxRounds)) {
      refusals.push({ code: "BAD_FIELD", nodeId: n.id, type: n.type,
        message: `${label(n)}: fields.rounds must be a whole number from 0 to ${MAKER[n.type].maxRounds} or left out for ${MAKER[n.type].rounds}.` });
    }
    if (n.type === "lipsync") {
      for (const key of ["resolution", "fps", "aspect", "size"]) {
        if (f[key] != null && typeof f[key] !== "string" && typeof f[key] !== "number") {
          refusals.push({ code: "BAD_FIELD", nodeId: n.id, type: n.type,
            message: `${label(n)}: fields.${key} must be a single value or left out.` });
        }
      }
      if (!wholeSetting(f.num_samples, 1)) {
        refusals.push({ code: "BAD_FIELD", nodeId: n.id, type: n.type,
          message: `${label(n)}: fields.num_samples must be a positive whole number or left out.` });
      }
    }
    if (DURATION_TYPES.has(n.type) && f.duration != null
        && ((typeof f.duration !== "string" && typeof f.duration !== "number")
          || (String(f.duration).trim() !== "" && !SECONDS_RE.test(String(f.duration).trim())))) {
      refusals.push({
        code: "BAD_FIELD", nodeId: n.id, type: n.type,
        message: `${label(n)}: fields.duration must be a number of seconds (e.g. "5"); got ${JSON.stringify(f.duration)}`,
      });
    }
  }

  // 6b. paid intake: settings that decide what a failed step means. Only a
  // caller's graph sold for money (`paid`): free runs and an operator's own
  // saved tools keep them. Wired forms are refused above for every paid server.
  if (paid) {
    for (const n of g.nodes) {
      const f = n.fields || {};
      if (NODE_TYPES[n.type]?.note) continue;
      if (!noDeadline(f.timeoutMs)) {
        refusals.push({
          code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
          message: `${label(n)}: fields.timeoutMs sets a deadline of its own, and a step stopped after the provider accepted it is still billed; a paid server owns the run's deadline, so remove it`,
        });
      }
      if (f.onError != null && String(f.onError).trim() !== "") {
        refusals.push({
          code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
          message: `${label(n)}: fields.onError would let the run carry on past a failed step and hide that failure from the run's outcome, which a paid server settles on; remove it`,
        });
      }
    }
  }

  // 6. field values
  for (const n of g.nodes) {
    walkStrings(n.fields || {}, [], (v, path) => {
      if (!UNSAFE_VALUE_RE.test(v)) return;
      if (path.length === 1 && (isHostedSource(n.type, path[0]) || (n.type === "endpoint" && path[0] === "url"))) return;
      // The QR runner encodes these characters as data. It only opens
      // pictures, whose inputs must be wires even on this node.
      if (n.type === "qr" && path.length === 1 && path[0] === "text" && /^https?:\/\/\S+$/i.test(v.trim())) return;
      if (isLoraUrlPath(n.type, path) && /^https:\/\//i.test(v.trim())) return;
      const scheme = /^\s*([a-z]+):/i.exec(v)[1].toLowerCase();
      const hint = isLoraUrlPath(n.type, path) ? "a LoRA URL must start with https://" : "fields may not hold URLs or inline data; media must come from an upstream workflow step";
      refusals.push({
        code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
        message: `${label(n)}: ${fieldPath(path)} starts with "${scheme}:"; ${hint}`,
      });
    });
  }

  // 7. inputs
  const inp = inputs == null ? {} : inputs;
  if (!isPlainObject(inp)) {
    refusals.push({ code: "INPUTS_TOO_LARGE", message: "inputs must be an object mapping input names to string values" });
  } else {
    if (bound) {
      const { assignments, duplicates } = bound;
      for (const [{ inp: target }, { value }] of assignments) {
        const n = byId.get(target.nodeId);
        if (n?.type === "game" && target.field === "game" && hasSavedGame(value)) refusals.push(savedGameRefusal(n));
      }
      for (const { inp: target } of duplicates) {
        const n = byId.get(target.nodeId);
        if (n?.type === "game" && target.field === "game") refusals.push(savedGameRefusal(n));
      }
    }
    const files = hasUploads ? hostedInputKeys(g, inp) : null;
    const keys = Object.keys(inp);
    if (keys.length > L.maxInputKeys) refusals.push({ code: "INPUTS_TOO_LARGE", message: `${keys.length} inputs given; this server accepts at most ${L.maxInputKeys}` });
    let total = 0;
    for (const k of keys) {
      const v = inp[k];
      if (typeof v !== "string") {
        refusals.push({ code: "INPUTS_TOO_LARGE", message: `input "${k}" must be a string (got ${v === null ? "null" : Array.isArray(v) ? "an array" : typeof v})` });
        continue;
      }
      if (files?.has(k)) continue; // decoded file and aggregate caps apply instead
      total += v.length;
      if (v.length > L.maxInputChars) refusals.push({ code: "INPUTS_TOO_LARGE", message: `input "${k}" is ${v.length} characters; one input may be at most ${L.maxInputChars}` });
    }
    if (total > L.maxTotalInputChars) refusals.push({ code: "INPUTS_TOO_LARGE", message: `the inputs total ${total} characters; this server accepts at most ${L.maxTotalInputChars}` });
  }

  return done(g);
}

export const hasSavedGame = (v) => v != null && (typeof v !== "string" || v.trim() !== "");
export const savedGameRefusal = (n) => ({
  code: "UNSAFE_FIELD", nodeId: n.id, type: n.type,
  message: `${label(n)}: leave fields.game and the saved game input empty. To change a game, wire the game output of an upstream Game step into "game".`,
});

/** A node timeout that sets no deadline: none, empty, or zero (the engine reads 0 as none). */
function noDeadline(v) {
  if (v == null) return true;
  const t = String(v).trim();
  return t === "" || /^[+]?0*(\.0*)?$/.test(t) && /0/.test(t);
}

/** The engine's graph for a safe caller graph; throws GraphRefusedError listing every problem otherwise. */
export function assertGraphSafe(graph, opts) {
  const r = checkGraphSafety(graph, opts);
  if (!r.ok) throw new GraphRefusedError(r.refusals);
  return r.workflowGraph;
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

// Workflow._fillInputs restores the saved default for a blank required
// input. An explicitly blank optional input clears that field.
function effectiveInput(inp, value) {
  return typeof value === "string" && !value.trim() && !inp.optional && inp.def != null && String(inp.def) !== ""
    ? inp.def : value;
}

/**
 * Deep copy of the graph with each unambiguous input written into its node
 * field. Execution accepts the same friendly and schema-safe spellings.
 */
export function applyInputs(workflowGraph, inputs) {
  const g = structuredClone(workflowGraph);
  if (!inputs || typeof inputs !== "object" || !Object.keys(inputs).length) return g;
  const workflow = new Workflow(workflowGraph, { quiet: true });
  const { assignments } = matchInputs(keyedInputs(workflow), inputs);
  writeInputs(g, assignments);
  return g;
}

function writeInputs(g, assignments) {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  for (const [{ inp }, { value }] of assignments) {
    const n = byId.get(inp.nodeId);
    if (!n) continue;
    n.fields = { ...(n.fields || {}), [inp.field]: effectiveInput(inp, value) };
    if (UPLOAD_TYPES.has(n.type) && optionalNode(n) && blank(value)) delete n.fields.url;
  }
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

const KIND_OF = (n) => [...graphModelKinds({ nodes: [n] })][0] || null;
const num = (x) => (x != null && isFinite(+x) ? +x : null);
// A talking portrait can be a separate job on a video model. Use the same
// mode, active parameters and pricing table as the pinned SDK's submitter.
const [{ videoJobRow, talkKey, voicePairRow }, { videoEntry, videoJobOpts, videoPorts },
  { avatarNeedsPortrait, checkRequirements }, { parseWav, statedSeconds }, { dataUrlBytes, sniffMime }, { avatarClampSecs },
  { apiMessage, submitRefused }] = await Promise.all(
  ["video-jobs", "video-reference", "requirements", "sound-length", "media", "estimate", "http"].map(sdk));

/**
 * The documented deposit, max($0.01, round up to the cent(estimated cost × 1.2 × headroom)),
 * the same expression as the Nano rail's deposit (src/gate.mjs priceFor). For a saved tool
 * the Nano rail also honours an `x402.usd` pin and the highest observed run cost, which
 * this rail does not, so the two can quote different deposits for one tool; the Nano rail
 * also multiplies in floating point, so it can round a cent higher.
 * It is worked in whole numbers: the estimate is a sum of binary floats (0.05 × 3 is
 * 0.15000000000000002), so the exact value the float holds is multiplied by 1.2 × headroom,
 * rounded to the nano-dollar, where that noise cannot reach, and only then rounded up to the
 * cent. A float product here would round some deposits a cent too high, and so would
 * rounding the estimate to the nano-dollar before the multiplication (a remainder under a
 * nano-dollar, multiplied by 2.4, can cross a cent). An estimate that is not a finite,
 * non-negative number has no deposit (Infinity), so the quote is refused as too high
 * instead of passing as NaN.
 */
export function depositUsdFor(estimatedCostUsd, fixedPrice) {
  if (!(Number.isFinite(estimatedCostUsd) && estimatedCostUsd >= 0)) return Infinity;
  // 1.2 × 1.25 = 3/2 and 1.2 × 2 = 12/5; one cent is 10^7 nano-dollars.
  const [times, per] = fixedPrice ? [3n, 2n] : [12n, 5n];
  const [m, k] = exactBinary(estimatedCostUsd);
  let top = m * times * 1_000_000_000n, bottom = per;
  if (k >= 0n) bottom <<= k; else top <<= -k;
  const nanoUsd = (2n * top + bottom) / (2n * bottom); // to the nearest nano-dollar
  const cents = (nanoUsd + 9_999_999n) / 10_000_000n;
  return Math.max(0.01, Number(cents) / 100);
}

/**
 * A price in USD as whole nano-dollars, rounded up: a priced line of an exact-1
 * sale (src/sale/terms.mjs). A float a hair from a whole nano-dollar (within a
 * millionth of one) is that nano-dollar: binary floats hold most decimal prices
 * only approximately, and no catalog price has a fraction that small, so
 * rounding that noise up would show "$0.020928001" for a $0.020928 line. Any
 * other fraction rounds up. Not a finite, non-negative number: null.
 */
export function ceilNanoUsd(x) {
  if (!(typeof x === "number" && Number.isFinite(x) && x >= 0)) return null;
  const [m, k] = exactBinary(x);
  let top = m * 1_000_000_000n, bottom = 1n;
  if (k >= 0n) bottom <<= k; else top <<= -k;
  const nearest = (2n * top + bottom) / (2n * bottom);
  const off = top - nearest * bottom;
  if ((off < 0n ? -off : off) * 1_000_000n <= bottom) return nearest;
  return (top + bottom - 1n) / bottom;
}

/** A finite, non-negative float as the exact fraction it holds, [m, k] for m / 2^k (k may be negative). */
function exactBinary(x) {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const bits = view.getBigUint64(0);
  const exponent = Number(bits >> 52n) & 0x7ff;
  const fraction = bits & 0xf_ffff_ffff_ffffn;
  return exponent === 0 ? [fraction, 1074n] : [fraction | (1n << 52n), BigInt(1075 - exponent)];
}

function catalogEntry(catalogs, kind, id) {
  // The video submitter uses the current MAGIXX listing first, even for a
  // saved legacy ID, and can still read a catalog with only the old listing.
  if (kind === "video") return catItem(catalogs, kind, id);
  const arr = catalogs && Array.isArray(catalogs[kind]) ? catalogs[kind] : null;
  if (!arr || !id) return null;
  return arr.find((m) => m && String(m.id) === id) || null;
}

// Binding can run before callers supply the upload. A quote or a prepared
// run knows its inputs, including an explicitly omitted optional recording.
function speechWires(graph, catalogs, inputs) {
  if (!graph.nodes.some(n => n.type === "tts")) return [];
  const g = inputs && Object.keys(inputs).length ? applyInputs(graph, inputs) : graph;
  const carries = inputs === undefined ? () => true : effectiveWire(g);
  const audio = new Set((g.links || []).filter(l => l.to.port === "audio" && carries(l)).map(l => l.to.node));
  return g.nodes.filter(n => n.type === "tts").map(n => {
    const model = modelIdOf(n.fields?.model);
    return { n, g, model, entry: catalogEntry(catalogs, "audio", model), wired: audio.has(n.id) };
  });
}

export function speechRefusals(graph, catalogs, inputs) {
  const problems = [];
  for (const { n, g, model, entry, wired } of speechWires(graph, catalogs, inputs)) {
    const problem = speechProblem(model, entry, wired, n, g);
    if (problem) problems.push({ code: "BAD_FIELD", nodeId: n.id, type: n.type, model: clipName(model),
      message: `${label(n)}. ${problem}` });
  }
  return problems;
}

export function speechNeedsStaging(graph, catalogs, inputs = {}) {
  return speechWires(graph, catalogs, inputs).some(({ wired, model, entry }) => wired && sampleKey(model, entry)?.link);
}

function videoSeconds(pricing, fields) {
  const p = pricing || {}, raw = (p.raw && typeof p.raw === "object") ? p.raw : {};
  const f = parseFloat(fields && fields.duration);
  if (isFinite(f) && f > 0) return f;
  const d = num(p.default_duration) ?? num(raw.defaultDuration);
  if (d != null && d > 0) return d;
  if (p.per_duration) { const k = Object.keys(p.per_duration)[0]; if (k && isFinite(+k)) return +k; }
  if (Array.isArray(p.supported_durations) && p.supported_durations.length) return +p.supported_durations[0];
  if (p.fixed_duration_seconds != null) return num(p.fixed_duration_seconds) || 5;
  return 5;
}

/** Human basis for one priced node, mirroring the estimator's own quantities. */
function basisFor(n, pricedNode, entry, pricingGraph) {
  const f = pricedNode.fields || {};
  const kind = KIND_OF(n);
  if (n.type === "decide") {
    const imgs = pricingGraph.links.filter((l) => l.to.node === n.id && /^img\d+$/.test(l.to.port)).length;
    const inTok = 120 + Math.round((textLen(f.question) + textLen(f.options) + textLen(f.levels)) / 4) + 250 + imgs * 400;
    const asks = (f.branch === true || f.mode === "choose" || f.mode === "score" || f.mode === "yesno") ? 1 : 2;
    return `up to ${inTok} input tokens per ask, ${asks} ask${asks === 1 ? "" : "s"} (usually less)`;
  }
  if (kind === "chat") {
    const inTok = Math.max(200, Math.round((textLen(f.system) + textLen(f.prompt)) / 4) + 200);
    const outTok = f.maxTokens ? +f.maxTokens : 500;
    return `up to ${inTok} input + ${outTok} output tokens (maxTokens; usually less)`;
  }
  const p = (entry && entry.pricing) || {};
  if (kind === "image") {
    const count = picturesAsked(n, entry);
    const per = p.per_image || {};
    const size = per[f.size] != null ? f.size
      : per.square != null ? "square" : per.square_hd != null ? "square_hd" : (Object.keys(per)[0] || f.size || "default size");
    return `${count} image${count === 1 ? "" : "s"} at ${size} (fixed price)`;
  }
  if (kind === "video") return `${videoSeconds(p, f)}s video at catalog price (varies)`;
  if (kind === "model3d") return "one 3D model at catalog price";
  if (kind === "audio") {
    let secs;
    if (n.type === "cleanvoice") {
      const link = pricingGraph.links.find((l) => l.to.node === n.id && (l.to.port === "audio" || l.to.port === "video"));
      const src = link && pricingGraph.nodes.find((x) => x.id === link.from.node);
      const d = parseFloat(src && src.fields && src.fields.duration);
      secs = isFinite(d) && d > 0 ? d : 30;
    } else {
      const sp = entry.supported_parameters || {};
      const d = parseFloat(f.duration);
      secs = 30;
      if (sp.min_duration != null && sp.max_duration != null && isFinite(d)) {
        const lo = num(sp.min_duration), hi = num(sp.max_duration);
        secs = Math.min(hi != null ? hi : d, Math.max(lo != null ? lo : d, d));
      }
    }
    const chars = textLen(f.prompt) || 600;
    if (n.type !== "transcribe" && n.type !== "cleanvoice" && (p.per_thousand_chars != null || p.per_prompt_char_block != null)) {
      return `up to ${chars} characters at catalog price`;
    }
    if (p.per_generation != null) return "one generation at catalog price";
    if (p.per_second != null || p.per_billing_interval != null) return `about ${secs}s of audio at catalog price (varies)`;
    if (p.per_minute != null) return "about 1 minute of audio at catalog price (varies)";
    return "one audio job at catalog price (varies)";
  }
  return "catalog price";
}

// ---------------------------------------------------------------------------
// Binding: the graph a paid server runs is the graph it priced
// ---------------------------------------------------------------------------

/**
 * The engine's estimator turns a text length into tokens by dividing by 4. The pricing
 * copy hands it lengths of 4 × the server's own token bound, so the estimator counts
 * exactly that bound. An llm's output is also taken as 4 bytes of text per token.
 */
const CHARS_PER_TOKEN = 4;
/** Input tokens allowed per image wired into an llm node. */
const LLM_IMAGE_TOKENS = 1500;
/** Ceiling on any one text value, in bytes (also caps join chains). */
const MAX_TEXT_CHARS = 50_000_000;
/** A decide node outputs a label, a score or yes/no. */
const DECIDE_OUT_CHARS = 256;
/** Catalog notes that mean the price is set by a live quote at run time. */
const LIVE_QUOTE_RE = /live quote/i;

/**
 * A length-only stand-in for a text field in the pricing copy. For speech
 * the SDK must recognize the measured units before it tries to split text.
 * No step needs to allocate a string for a bound of millions of characters.
 * The pricing copy is never run. Stand-ins are recorded in LEN_ONLY, so a
 * caller's own array or object (which also has a length, or can be given one)
 * is never mistaken for one.
 */
const LEN_ONLY = new WeakSet();
function lenOnly(n, speech = false) {
  const length = Math.max(0, Math.floor(n));
  const v = speech ? speechMeasure(length) : Object.freeze({ length });
  LEN_ONLY.add(v);
  return v;
}
/**
 * The text the run makes from a field value. The runner turns any value into text with
 * String(): a one-element array is its element, a longer one its elements joined with
 * commas, and a text node passes an array through to the next node unchanged. So a
 * value is measured as String(value), never by an array's element count. A value
 * String() cannot convert stops the runner before any request, so it counts as empty.
 */
const asText = (v) => { try { return String(v); } catch { return ""; } };
const textLen = (v) => (v == null ? 0 : LEN_ONLY.has(v) ? v.length : asText(v).length);
/**
 * Upper bound on the tokens a text can become: its UTF-8 bytes. Every tokenizer in use
 * (byte-level BPE, or SentencePiece with byte fallback) spends at least one byte of text
 * per token, so N bytes are at most N tokens, plus the fixed per-request allowance the
 * estimator adds. Four characters per token holds for English prose only: spaced digits
 * run at one token per character, CJK and emoji at one or more per character. A
 * length-only bound (lenOnly) is already counted in bytes.
 */
const textBytes = (v) => (v == null ? 0 : LEN_ONLY.has(v) ? v.length : Buffer.byteLength(asText(v), "utf8"));
/** Bytes in the longest line of a choice's options (what a choice, or a decide in choose mode, outputs). */
const longestLineBytes = (v) => Math.max(0, ...(v == null ? "" : asText(v)).split("\n").map((s) => Buffer.byteLength(s.trim(), "utf8")));

/** Does the catalog say that this 3D model works from text alone? (nanoodle catalog.mjs model3dInputMods) */
function textOnly3d(entry) {
  const takes = [entry?.modalities, entry?.architecture?.input_modalities].find((m) => Array.isArray(m)) || [];
  return takes.includes("text") && !takes.includes("image") && !takes.includes("3d");
}

/**
 * The graph a paid server will actually run, with every quantity the price
 * depends on written into it, so the provider is asked for exactly what was
 * priced:
 *   - every model id (MODEL_ID_FIELDS) written as the engine sends it
 *     (modelIdOf), so pricing, the request guard and the engine's own catalog
 *     lookups all see the one id;
 *   - llm and Patchling steps: maxTokens set to the lesser of the server
 *     default and the catalog limit when omitted. The guard supplies it on
 *     requests the SDK sends without this field (director and diff repair);
 *   - tvideo/ivideo: duration set to the catalog default the run would send (a
 *     duration outside a model's min–max range clamped into it), and
 *     resolution set to the model's default resolution when the model takes one, so the
 *     provider is billed at the tier that was priced, not at a default of its own;
 *   - music: duration set (30 s, clamped to the model's range) when the model takes one,
 *     and a duration outside that range clamped into it (the run would send it as given).
 * Models whose catalog price comes from a live quote are refused, and so is a maxTokens
 * too large to send as a whole number (the run would then send no limit at all), and a picture
 * wired to a model that the catalog says takes none (the engine refuses that run).
 * Pure; returns a new graph.
 */
export function bindPaidGraph(workflowGraph, catalogs, inputs) {
  const g = structuredClone(workflowGraph);
  const refusals = [], viewPlans = new Map();
  let viewSources;
  for (const n of g.nodes) {
    for (const k of (n && Object.hasOwn(MODEL_ID_FIELDS, n.type) ? MODEL_ID_FIELDS[n.type] : [])) {
      const v = n.fields ? n.fields[k] : null;
      if (typeof v === "string" && modelIdOf(v) !== v) n.fields = { ...n.fields, [k]: modelIdOf(v) };
    }
  }
  for (const n of g.nodes) {
    if (!isPaidNode(n)) continue;
    if (invalidGameVoice(n)) {
      refusals.push(savedNetworkRefusal(n, "voice"));
      continue;
    }
    const f = n.fields = { ...(n.fields || {}) };
    const kind = KIND_OF(n);
    const modelIssue = badHostedModel(n);
    if (modelIssue) {
      refusals.push(modelIssue);
      continue;
    }
    if (n.type === "cleanvoice" || n.type === "splitsong") f.model = hostedAudioModelId(n);
    if (n.type === "videosound" && !modelIdOf(f.model)) f.model = VIDEO_SOUND_MODEL;
    if (kind === "video" && typeof f.model === "string") f.model = modelId(n);
    const model = modelIdOf(f.model);
    const entry = catalogEntry(catalogs, kind, model);
    if (isDirector(n.type)) f.target = directorTarget(n);
    if (n.type === "model3d" && wiredInto(g, n.id, /^image\d+$/)) {
      try {
        viewSources ??= modelViewSources(g, inputs);
        viewPlans.set(n.id, planModelViews(n, catalogs, viewSources));
      } catch (e) {
        refusals.push({ code: "BAD_FIELD", nodeId: n.id, type: n.type, message: `${label(n)}: ${e.message}` });
      }
    }
    if (n.type === "model3d" && model === T3 && entry && (isEmptyOpaque(f.modelOpts) || isPlainObject(f.modelOpts))) {
      f.modelOpts = bindT3(isEmptyOpaque(f.modelOpts) ? {} : f.modelOpts, entry);
    }
    const note = entry && entry.pricing && typeof entry.pricing.note === "string" ? entry.pricing.note : "";
    if (LIVE_QUOTE_RE.test(note)) {
      refusals.push({
        code: "LIVE_PRICED_MODEL", nodeId: n.id, type: n.type, model: clipName(model),
        message: `${label(n)} uses model "${clipName(model)}", whose exact price is only set by a live provider quote at run time, so this server cannot hold a deposit that covers it; pick another ${kind} model listed by noodle_guide`,
      });
    }
    // The engine refuses to run a picture wired to a model that takes none. Said here, before anyone pays.
    const noPictures = n.type === "llm" ? wiredInto(g, n.id, /^img\d+$/) > 0 && entry?.capabilities && !entry.capabilities.vision
      : isMaker(n.type) ? wiredInto(g, n.id, /^image\d*$/) > 0 && entry?.capabilities && !entry.capabilities.vision
      : n.type === "model3d" && wiredInto(g, n.id, /^image\d*$/) > 0 && textOnly3d(entry);
    if (noPictures) {
      refusals.push({
        code: "BAD_FIELD", nodeId: n.id, type: n.type, model: clipName(model),
        message: `${label(n)} uses model "${clipName(model)}", which takes no pictures; remove the image wire, or pick ${/^[aeiou]/i.test(kind) ? "an" : "a"} ${kind} model that takes them`,
      });
    }
    if (isMaker(n.type)) {
      const { rounds, maxRounds } = MAKER[n.type];
      const raw = f.rounds == null ? "" : asText(f.rounds).trim();
      if (raw && (!WHOLE_RE.test(raw) || Number(raw) > maxRounds)) {
        refusals.push({ code: "BAD_FIELD", nodeId: n.id, type: n.type, model: clipName(model),
          message: `${label(n)}: fields.rounds must be a whole number from 0 to ${maxRounds}.` });
      }
      f.rounds = raw && WHOLE_RE.test(raw) && Number(raw) <= maxRounds ? Number(raw) : rounds;
    }
    if (usesOutputLimit(n.type)) {
      const cap = num(entry?.max_output_tokens);
      const raw = f.maxTokens == null ? "" : asText(f.maxTokens).trim();
      f.maxTokens = raw ? Number(raw) : Math.min(outputDefault(n.type), cap > 0 ? cap : Infinity);
      // A 400-digit maxTokens parses to Infinity: the run would send no max_tokens
      // and the provider's own limit would apply, far above what was priced.
      if (!Number.isSafeInteger(f.maxTokens) || f.maxTokens < 1) {
        // Only a number above the range is told why: a zero, a fraction or a word is simply not one of those.
        refusals.push({
          code: "BAD_FIELD", nodeId: n.id, type: n.type, model: clipName(model),
          message: `${label(n)}: fields.maxTokens must be a whole number of tokens from 1 to ${Number.MAX_SAFE_INTEGER}` +
            (f.maxTokens > Number.MAX_SAFE_INTEGER ? "; a larger value cannot be sent as a limit" : ""),
        });
      } else if (n.type !== "llm" && cap > 0 && f.maxTokens > cap) {
        refusals.push({ code: "BAD_FIELD", nodeId: n.id, type: n.type, model: clipName(model),
          message: `${label(n)}: fields.maxTokens exceeds the model's output limit of ${cap}. Lower it or leave it blank.` });
      }
    }
    if (n.type === "tvideo" || n.type === "ivideo") {
      const sp = (entry && entry.supported_parameters) || {};
      const p = sp.parameters || {};
      const dP = p.duration || p.seconds;
      if ((f.duration == null || String(f.duration).trim() === "") && dP && dP.default != null && String(dP.default).trim() !== "") f.duration = String(dP.default);
      else if (dP && typeof dP === "object" && !videoDurationsOffered(dP).length) {
        // A duration outside the model's range: the provider clamps it (and bills the
        // clamped length) or refuses it. Send the clamped value, the one priced.
        const lo = num(dP.min), hi = num(dP.max), d = parseFloat(f.duration);
        if (Number.isFinite(d) && ((lo != null && d < lo) || (hi != null && d > hi))) f.duration = String(Math.min(hi ?? d, Math.max(lo ?? d, d)));
      }
      // The run sends a resolution only when the node sets one; otherwise the provider
      // picks its own default tier. Write the default in, so the tier billed is the tier priced.
      if (p.resolution && (f.resolution == null || String(f.resolution).trim() === "")) {
        const res = p.resolution.default ?? (sp.defaults && sp.defaults.resolution) ?? (entry.pricing && entry.pricing.default_resolution);
        if (res != null && String(res).trim() !== "") f.resolution = String(res);
      }
    }
    if (n.type === "music") {
      const sp = (entry && entry.supported_parameters) || {};
      const lo = num(sp.min_duration), hi = num(sp.max_duration);
      if (lo != null && hi != null) {
        const d = parseFloat(f.duration);
        if (f.duration == null || String(f.duration).trim() === "") f.duration = Math.min(hi, Math.max(lo, 30));
        else if (Number.isFinite(d) && (d < lo || d > hi)) f.duration = Math.min(hi, Math.max(lo, d));
      }
    }
  }
  refusals.push(...speechRefusals(g, catalogs, inputs));
  return { graph: g, refusals, viewPlans };
}

/**
 * Upper bound, in UTF-8 bytes, of the text each node outputs. A wire into a
 * node's field replaces that field at run time, but only when the wire brings a
 * value: an upstream skipped on error (onError "skip"), a branch not taken or an
 * empty output port leaves the field's own value in place. So every field a node's
 * output is made from counts at the larger of its static value and its wired bound:
 * text its value (or the text wired into it); choice its longest option (or the
 * options wired into it); join the sum of its inputs plus the separator (static
 * or wired); llm its maxTokens × 4; decide a short label, its longest option or
 * level (choose and score modes answer with one), or, as a branch, the text it forwards.
 * Both directors emit a small canonical plan. Other text such as a maker
 * report counts at MAX_TEXT_CHARS. A forecast passes `otherText: 0` instead.
 */
function textBounds(g, { otherText = MAX_TEXT_CHARS } = {}) {
  const out = new Map();
  let order;
  try { order = topoSort(g); } catch { order = g.nodes; }
  // A document may be large but the selected field tiny. Use the SDK's
  // actual string for each known Split port after binding the caller inputs.
  // A generated source has no entry and still uses the bound below.
  const splits = g.nodes.some(n => n.type === "split")
    ? inspectHostedLogic(g, undefined, order).splitOutputs : null;
  const inBound = (id, port) => {
    let b = 0;
    for (const { from, to } of g.links) if (to.node === id && to.port === port) {
      const values = splits?.get(from.node);
      const bytes = values && Object.hasOwn(values, from.port)
        ? textBytes(values[from.port]) : out.get(from.node) ?? MAX_TEXT_CHARS;
      b = Math.max(b, bytes);
    }
    return b;
  };
  for (const n of order) {
    const f = n.fields || {};
    let b;
    switch (n.type) {
      case "text": b = Math.max(textBytes(f.text), inBound(n.id, "text")); break;
      case "choice": b = Math.max(longestLineBytes(f.options), inBound(n.id, "options")); break;
      case "join": b = inBound(n.id, "a") + inBound(n.id, "b") + Math.max(textBytes(f.sep != null ? f.sep : " "), inBound(n.id, "sep")); break;
      // Animate 2D allows 16 triples of numbers. Transition and design
      // plans contain at most eight bounded numbers, colors or short enums.
      case "artdirector": b = 512; break;
      case "motiondirector": b = directorTarget(n) === "animate2d" ? 4096 : 512; break;
      // The SDK's still layout has two triples, scalar dimensions and
      // short enums. Animation adds at most 64 timestamps and a clip name.
      // An automatically selected name can be arbitrary text from the GLB.
      case "slice-3d":
        if (!wiredInto(g, n.id, /^frames$/) && (blank(f.frames) || num(f.frames) === 1)) b = 1024;
        else if (!wiredInto(g, n.id, /^clip$/) && typeof f.clip === "string" && f.clip)
          b = 4096 + textBytes(JSON.stringify(f.clip));
        else b = otherText;
        break;
      // A JSON number can expand when written in decimal, e.g. 1e20.
      // Splitting selects one field or row; it never concatenates outputs.
      case "split": b = 8 * inBound(n.id, "text"); break;
      case "compare": b = Math.max(3, inBound(n.id, "text")); break;
      case "dupload":
        // Use the same UTF-8 decoding as the executor. A PDF has no text.
        try { b = textBytes(documentText(f.document)); } catch { b = otherText; }
        break;
      case "vision":
      case "llm": b = (Number(f.maxTokens) > 0 ? Number(f.maxTokens) : DEFAULT_CHAT_OUTPUT_TOKENS) * CHARS_PER_TOKEN; break;
      case "decide": b = Math.max(DECIDE_OUT_CHARS, longestLineBytes(f.options), inBound(n.id, "options"),
        longestLineBytes(f.levels), inBound(n.id, "levels"), f.branch === true ? inBound(n.id, "text") : 0); break;
      default: b = ((NODE_TYPES[n.type] && NODE_TYPES[n.type].outputs) || []).some((o) => o.type === "text") ? otherText : 0;
    }
    out.set(n.id, Math.min(MAX_TEXT_CHARS, b));
  }
  return { inBound };
}

// Price known speech in the model's units. For uncertain wires allow both
// the byte bound and the saved fallback. A saved extraJson.input overrides
// both. Only the pricing copy loses the wires whose text is accounted for.
function pricedPrompt(n, entry, g, inBound) {
  const f = n.fields, speech = n.type === "tts";
  if (speech) Object.assign(f, knownSpeechFields(n, g));
  const override = speech && speechOverride(n);
  const wire = speech && knownText(n, g, "prompt");
  if (override) {
    const { input, ...other } = extraParams(f);
    f.extraJson = other;
  }
  let units;
  if (override || typeof wire === "string") {
    units = speechLength(override || wire.trim(), entry);
    g.links = g.links.filter(l => l.to.node !== n.id || (l.to.port !== "prompt" && l.to.port !== "extraJson"));
  } else {
    const literal = speech && (hanWeighted(entry) || utf8Speech(entry))
      ? speechLength(asText(f.prompt ?? "").trim(), entry) : textLen(f.prompt);
    units = Math.max(literal, inBound(n.id, "prompt"));
  }
  const sp = entry?.supported_parameters;
  const cap = num(speech && utf8Speech(entry) ? sp.max_input_bytes : sp?.max_chars);
  const fitted = cap > 0 ? Math.min(units, cap) : units;
  return lenOnly(speech ? fitted || 600 : fitted, speech);
}

/**
 * The pricing copy: the bound graph with the inputs applied and every billed
 * text field replaced by its upper bound, so wired text (inputs, joins, LLM
 * outputs feeding later prompts) is priced at its longest. A wired field counts
 * at the larger of its wired bound and its own value, which the run sends when
 * the wire brings nothing (see textBounds). Chat input is counted in tokens at
 * one per UTF-8 byte (see textBytes) and handed to the estimator as 4 × that
 * many characters:
 *   - llm: system + prompt (+ LLM_IMAGE_TOKENS per wired image), capped at the
 *     model's context length;
 *   - Patchling: the brief's byte length. Separate allowances for SDK
 *     instructions, canonical plans, generated code and pictures are
 *     priced per request in patchlingPrice;
 *   - decide: question + the wired text it judges, its options and levels; a
 *     wired mode is priced as pick, the mode that asks twice;
 *   - tts / music: the prompt in the model's units up to its declared cap.
 *     A generated prompt uses the incoming byte bound.
 */
function pricingCopy(boundGraph, inputs, catalogs) {
  const g = applyInputs(boundGraph, inputs);
  const { inBound } = textBounds(g);
  for (const n of g.nodes) {
    if (!isPaidNode(n)) continue;
    const f = n.fields = { ...(n.fields || {}) };
    const wired = (port) => g.links.some((l) => l.to.node === n.id && l.to.port === port);
    const tokens = (port) => Math.max(textBytes(f[port]), wired(port) ? inBound(n.id, port) : 0);
    const entry = catalogEntry(catalogs, KIND_OF(n), modelIdOf(f.model));
    const ctx = num(entry && entry.context_length);
    const ctxTokens = ctx && ctx > 0 ? ctx : Infinity;
    if (patchlingChat(n.type)) {
      // Only the prompt is variable. A plan is canonicalized before
      // sending and is included in the fixed instruction allowance.
      f.prompt = lenOnly(tokens("prompt"));
    } else if (n.type === "llm") {
      const imgs = g.links.filter((l) => l.to.node === n.id && /^img\d*$/.test(l.to.port)).length;
      const sys = Math.min(tokens("system"), ctxTokens);
      const prompt = Math.min(tokens("prompt") + imgs * LLM_IMAGE_TOKENS, ctxTokens - sys);
      f.system = lenOnly(sys * CHARS_PER_TOKEN);
      f.prompt = lenOnly(prompt * CHARS_PER_TOKEN);
    } else if (n.type === "decide") {
      f.question = lenOnly(Math.min(tokens("question") + inBound(n.id, "text"), ctxTokens) * CHARS_PER_TOKEN);
      f.options = lenOnly(tokens("options") * CHARS_PER_TOKEN);
      f.levels = lenOnly(tokens("levels") * CHARS_PER_TOKEN);
      if (wired("mode") && f.branch !== true) f.mode = "pick";
    } else if (n.type === "tts" || n.type === "music") {
      f.prompt = pricedPrompt(n, entry, g, inBound);
      // The other text the request carries is not trimmed by the runner: counted whole.
      for (const k of AUDIO_TEXT_FIELDS[n.type]) {
        if (n.type !== "tts") {
          f[k] = lenOnly(Math.max(textLen(f[k]), inBound(n.id, k)));
          continue;
        }
        let extra = {};
        try { extra = extraParams(f); } catch {} // SDK preflight refuses malformed operator settings.
        const units = v => speechLength(asText(v ?? ""), entry);
        const count = Object.hasOwn(extra, k) ? units(extra[k]) : knownText(n, g, k) != null ? units(f[k])
          : Math.max(units(f[k]), inBound(n.id, k));
        f[k] = lenOnly(count + units(extra.instruction));
      }
    }
  }
  sharePromptCaps(g, catalogs);
  return g;
}

/**
 * Nodes on one text-priced audio model share a prompt limit at run time.
 * The run's catalog lowers that cap to the largest prompt priced among them
 * (withPricedPromptCaps). The SDK trims music by model and the hosted speech
 * adapter uses that same cap. A remaining prompt wire carries generated text,
 * priced at 4 bytes a token, and English
 * runs longer than that, so on such a node it is trimmed only at that shared
 * limit and can come out longer than its own price. The send-time guard
 * (guardPricedRequests) knows requests by model, not by node, so it then took a
 * larger node's limit, and the larger node's own request was refused mid-run.
 * So each node with a wired prompt on a model it shares is priced at the shared
 * limit: every request fits its own node's limit, and the guard's smallest-fit
 * choice can never run out (a literal prompt is sent as priced). Mutates `g`.
 */
function sharePromptCaps(g, catalogs) {
  const byModel = new Map();
  for (const n of g.nodes) {
    if ((n.type !== "tts" && n.type !== "music") || !isPaidNode(n)) continue;
    const model = modelIdOf(n.fields.model);
    const p = (catalogEntry(catalogs, KIND_OF(n), model) || {}).pricing || {};
    if (!(num(p.per_thousand_chars) > 0 || num(p.per_prompt_char_block) > 0 || num(p.per_thousand_utf8_bytes) > 0)) continue;
    if (!byModel.has(model)) byModel.set(model, []);
    byModel.get(model).push(n);
  }
  for (const nodes of byModel.values()) {
    if (nodes.length < 2) continue;
    // audioPrice's own prompt count: an empty prompt is priced at the estimator's 600.
    const shared = Math.max(...nodes.map((n) => textLen(n.fields.prompt) || 600));
    for (const n of nodes) {
      if (g.links.some((l) => l.to.node === n.id && l.to.port === "prompt")) n.fields.prompt = lenOnly(shared, n.type === "tts");
    }
  }
}

/**
 * The catalog forecast of one call, with its inputs: the engine's estimator, which a
 * deposit quoted with no inputs comes from (the Nano rail quotes saved tools that way),
 * run on a copy of the graph in which each text field a paid node bills by holds the
 * text that can reach it (see textBounds), in UTF-8 bytes. The estimator counts four of
 * them a token. So a call whose inputs make the run cost more than that deposit holds is
 * refused before any model work, while priceGraph's worst-case bound (every byte a token,
 * the dearest size), which such a deposit never held, would refuse honest calls after they
 * paid. It is a forecast, not a bound: text from a node the paid allowlist refuses adds
 * nothing. The graph is forecast as a paid run sends it (bindPaidGraph): an llm that sets
 * no maxTokens is counted at the limit the run sends (2,000 tokens, or the model's own
 * lower limit), not the 500 the estimator assumes, because the provider's invoice is a
 * prepayment at that limit. Like the pricing copy, chat input stops at the model's context
 * length and a tts or music prompt at its catalog limit (the runner trims it there). Pure.
 */
export function forecastGraphCost(workflowGraph, catalogs, { inputs = {} } = {}) {
  const g = applyInputs(bindPaidGraph(workflowGraph, catalogs).graph, inputs);
  const { inBound } = textBounds(g, { otherText: 0 });
  const fitted = new Set();
  for (const n of g.nodes) {
    if (!isPaidNode(n)) continue;
    const f = n.fields = { ...(n.fields || {}) };
    const wired = (port) => g.links.some((l) => l.to.node === n.id && l.to.port === port);
    const bytes = (port) => Math.max(textBytes(f[port]), wired(port) ? inBound(n.id, port) : 0);
    const entry = catalogEntry(catalogs, KIND_OF(n), modelIdOf(f.model));
    const ctx = num(entry && entry.context_length);
    const ctxBytes = ctx && ctx > 0 ? ctx * CHARS_PER_TOKEN : Infinity;
    if (n.type === "llm") {
      const sys = Math.min(bytes("system"), ctxBytes);
      f.system = lenOnly(sys);
      f.prompt = lenOnly(Math.min(bytes("prompt"), ctxBytes - sys));
    } else if (n.type === "decide") {
      f.question = lenOnly(Math.min(bytes("question") + inBound(n.id, "text"), ctxBytes));
      f.options = lenOnly(bytes("options"));
      f.levels = lenOnly(bytes("levels"));
    } else if (n.type === "tts" || n.type === "music") {
      f.prompt = pricedPrompt(n, entry, g, inBound);
      fitted.add(n.id);
    }
  }
  // The SDK follows known text wires itself and prices long speech as several
  // calls. Hosted speech fits one prompt before dispatch (guardCostReports).
  // Here the fitted length already includes what the wire can bring.
  if (fitted.size) g.links = g.links.filter(l => l.to.port !== "prompt" || !fitted.has(l.to.node));
  return estimateGraphCost(g, catalogs);
}

// ---------------------------------------------------------------------------
// Server prices: each paid node at the tier its bound request will carry
// ---------------------------------------------------------------------------
//
// The engine's estimator forecasts for the editor. Where it does not recognise
// a catalog shape it takes the smallest number it finds, and it skips fees and
// multipliers it has no rule for. A paid server needs an upper bound on what
// the bound graph's request can be billed, so every paid node is priced here
// from catalog terms this server knows, at the tier the request will carry.
// A term it does not know refuses the model as unpriced (deny by default).
// Terms it ignores are listed with the reason a paid graph cannot reach them:
// they need unapproved modelOpts, extraJson, or media the node cannot send.

/**
 * Thrown inside a pricer: the node is refused as unpriced, for this reason. `fix` names a
 * change to the node that makes it priceable (a listed size or duration), when there is one.
 */
class Unpriced extends Error {
  constructor(message, fix) {
    super(message);
    this.fix = fix || null;
  }
}
const numbers = (o) => (o && typeof o === "object" ? Object.values(o).map(num).filter((v) => v != null) : []);
const highest = (vals) => { const v = vals.filter((x) => x != null); return v.length ? Math.max(...v) : null; };
const wiredInto = (g, id, re) => g.links.filter((l) => l.to.node === id && re.test(l.to.port)).length;
const blank = (v) => v == null || String(v).trim() === "";
/** Whether the node sends a LoRA (the runner sends only rows that carry a URL). */
const hasLora = (f) => (Array.isArray(f.loras) && f.loras.some((r) => r && !blank(r.url))) || !blank(f.loraUrl);
function assertKnownTerms(pricing, known) {
  const extra = Object.keys(pricing).filter((k) => !known(k));
  if (extra.length) {
    throw new Unpriced(`its catalog price has terms this server does not price (${extra.slice(0, 4).join(", ")}${extra.length > 4 ? ", …" : ""})`);
  }
}

/**
 * Chat terms. A cache read bills less than an input token, so input is held at the
 * dearest of the input price and the cache-write prices (a provider may cache on its
 * own). audio_input and video_request price media a paid llm does not send (a wired
 * audio is refused); max_billable_prompt_tokens only lowers a bill.
 */
const CHAT_TERMS = new Set(["currency", "unit", "note", "prompt", "completion", "request", "cached_request", "image_output",
  "max_billable_prompt_tokens", "audio_input", "video_request", "highContextThresholdTokens", "inputPer1kTokensAbove200k",
  "outputPer1kTokensAbove200k", "firstContextThresholdTokens", "inputPer1kTokensAboveFirstThreshold", "outputPer1kTokensAboveFirstThreshold"]);
/** Long-context tiers: [threshold, input $/1k, output $/1k, key suffix]. Past the threshold the whole request is held at the tier's rate. */
const CHAT_TIERS = [
  ["firstContextThresholdTokens", "inputPer1kTokensAboveFirstThreshold", "outputPer1kTokensAboveFirstThreshold", 0, "AboveFirstThreshold"],
  ["highContextThresholdTokens", "inputPer1kTokensAbove200k", "outputPer1kTokensAbove200k", 200_000, "Above200k"],
];

/** USD for inTok input and outTok output tokens, at the long-context rate when the input passes its threshold, plus any per-request fee. */
function chatUsd(p, inTok, outTok) {
  assertKnownTerms(p, (k) => CHAT_TERMS.has(k) || /^cache(?:Read|Write)InputPer1kTokens/.test(k));
  if (p.unit != null && p.unit !== "per_million_tokens") throw new Unpriced(`it bills ${p.unit}, which this server does not price`);
  let pin = num(p.prompt), pout = num(p.completion);
  if (pin == null && pout == null && num(p.request) == null) throw new Unpriced("its catalog lists no token price");
  const tiers = CHAT_TIERS.filter(([at, inKey, outKey, dflt]) => (num(p[inKey]) != null || num(p[outKey]) != null) && inTok > (num(p[at]) ?? dflt));
  // Cache-write prices, per 1k tokens: the base ones always, a tier's once the input passes its threshold.
  const writes = Object.keys(p).filter((k) => /^cacheWriteInputPer1kTokens/.test(k)
    && (!/Above/.test(k) || tiers.some((t) => k.endsWith(t[4]))));
  pin = Math.max(pin ?? 0, ...writes.map((k) => (num(p[k]) ?? 0) * 1000));
  pout = Math.max(pout ?? 0, num(p.image_output) ?? 0); // image output tokens count against maxTokens too
  for (const [, inKey, outKey] of tiers) {
    pin = Math.max(pin, (num(p[inKey]) ?? 0) * 1000);
    pout = Math.max(pout, (num(p[outKey]) ?? 0) * 1000);
  }
  return (pin * inTok + pout * outTok) / 1e6 + (num(p.request) ?? 0);
}

// The initial instructions include the SDK's kit contract or motion schema.
// A later call can also contain a complete program, previous diff and playtest.
// Text is counted again on the wire, including all SDK-generated text. Pictures
// have model-dependent token costs, so a request that can include even one is
// held at the full catalog context length, or refused if that cap is unknown.
const BUILD_INSTRUCTIONS = 16384;
// The transition or design brief, diff instructions, canonical plan (under 512 bytes)
// and chat framing all fit this smaller envelope. Artwork never enters it.
const SMALL_PLAN_INSTRUCTIONS = 4096;
const CODE_INPUT_LIMIT = 131072;
const REPAIR_OUTPUT_LIMIT = 8192;

function patchlingRequest(entry, stage, input, output, images = false) {
  const context = num(entry.context_length);
  const knownContext = Number.isSafeInteger(context) && context > 0;
  if (images && !knownContext) throw new Unpriced("its chat catalog has no context length to bound pictures or playtest screenshots");
  // Byte count bounds the text, while a model's context bounds tokens. A
  // small context can still hold many more UTF-8 bytes than tokens, so keep
  // those independent. Include the same 200-token framing allowance as llm.
  const inputBytes = input - 200;
  const inputTokens = images ? context : Math.min(input, knownContext ? context : Infinity);
  if (!Number.isSafeInteger(output) || output < 1) throw new Unpriced("it has no usable output limit");
  const usd = chatUsd(entry.pricing || {}, inputTokens, output);
  if (!(Number.isFinite(usd) && usd > 0)) throw new Unpriced("its chat request has no positive catalog price");
  return { endpoint: "chat", model: String(entry.id), measure: "tokens", limit: output, inputTokens, inputBytes, images, stage, usd };
}

function patchlingPrice(n, entry, g, catalogs) {
  const f = n.fields;
  if (isDirector(n.type)) {
    const instructions = f.target === "animate2d" ? BUILD_INSTRUCTIONS : SMALL_PLAN_INSTRUCTIONS;
    const request = patchlingRequest(entry, n.type, instructions + textBytes(f.prompt), f.maxTokens);
    return { usd: request.usd, request: { ...request, target: f.target },
      basis: `one ${targetsOf(n).get(f.target)} plan edit, up to ${request.inputTokens} input + ${request.limit} output tokens` };
  }

  if (paidFit(n.type)) {
    // One edit with fitting notes and a measured proposal. A face can add
    // up to 120 part names. Budget the view sheet only for vision models.
    const placement = n.type === "skeleton" ? "skeleton" : "face";
    const sees = !entry.capabilities || !!entry.capabilities.vision;
    const request = patchlingRequest(entry, "maker", 65536 + textBytes(f.prompt), f.maxTokens, sees);
    return { usd: request.usd, request,
      basis: 'one ' + placement + ' placement edit, up to ' + request.inputTokens + ' input + ' + request.limit + ' output tokens' };
  }
  if (n.type === "animated") {
    // Survey images and the list of joints are part of the very first prompt.
    // The SDK retries only failed edits. There is no secondary repair model.
    const sees = !entry.capabilities || !!entry.capabilities.vision;
    // Reserve for the effective prompt, up to 256 named controls with
    // transforms and 32 clip labels. Each accepted diff can grow motion.json
    // by 65,536 characters. The provider's token context is a separate cap.
    const input = 262144 + textBytes(f.prompt);
    const requests = Array.from({ length: 1 + f.rounds }, (_, round) =>
      patchlingRequest(entry, "maker", input + round * 65536, f.maxTokens, sees));
    const repairs = f.rounds === 0 ? "" : f.rounds === 1 ? " and one possible correction" : ` and up to ${f.rounds} corrections`;
    return { usd: requests.reduce((sum, r) => sum + r.usd, 0), requests,
      basis: `one animation plan${repairs}, each up to ${requests.at(-1).inputTokens} input + ${f.maxTokens} output tokens` };
  }
  if (isHardware(n.type)) {
    const program = n.type === "program";
    const changing = n.type === "circuit" && wiredInto(g, n.id, /^circuit$/) > 0;
    // A gated circuit wire may supply nothing. A fresh board then needs a
    // design and its comparison. Changing one uses an edit instead, even
    // at rounds=0. Neither path needs more main calls than a fresh design.
    const looks = program ? 0 : Math.min(HARDWARE_LOOKS, 1 + f.rounds);
    const uses = (program ? 1 : 2) + looks + f.rounds;
    const pictures = !program || wiredInto(g, n.id, /^image\d*$/) > 0;
    const sees = pictures && (!entry.capabilities || !!entry.capabilities.vision);
    // Include the kit contract, circuit, report and revised source. A
    // comparison may see a rendered board even with no input pictures.
    const main = patchlingRequest(entry, "maker", 2 * CODE_INPUT_LIMIT + textBytes(f.prompt), f.maxTokens, sees);
    const basis = program ? "one program" : `a plan, design or change and up to ${looks} comparisons`;
    return withDiffRepairs([{ ...main, uses }], [
      `${basis}, including up to ${f.rounds} further edits (${uses} main calls maximum, each up to ${main.inputTokens} input + ${main.limit} output tokens)`,
    ], Math.max(f.rounds, changing ? 1 : 0), catalogs);
  }
  const buildInput = BUILD_INSTRUCTIONS + textBytes(f.prompt);
  const change = g.links.some(l => l.to.node === n.id && l.to.port === MAKER[n.type].change)
    || (n.type === "game" && hasSavedGame(f.game));
  // A wired GLB can contain editable code or be an ordinary base mesh. A
  // gated source can supply nothing. Cover both a new build + the requested
  // rounds and an edit (no build, at least one round), without double counting.
  const rounds = Math.max(f.rounds, change ? 1 : 0);
  const sees = !entry.capabilities || !!entry.capabilities.vision;
  const files = wiredInto(g, n.id, /^(?:image|vid|mesh)\d*$/) > 0;
  const first = patchlingRequest(entry, "maker", change || files ? CODE_INPUT_LIMIT : buildInput,
    f.maxTokens, sees && (change || files));
  const requests = [first];
  const basis = [`one build or edit, up to ${first.inputTokens} input + ${first.limit} output tokens`];
  if (f.rounds > 0) {
    const diff = patchlingRequest(entry, "maker", CODE_INPUT_LIMIT, f.maxTokens, sees);
    requests.push({ ...diff, uses: f.rounds });
    basis.push(`up to ${f.rounds} further edits of ${diff.inputTokens} input + ${diff.limit} output tokens each`);
  }
  return withDiffRepairs(requests, basis, rounds, catalogs);
}

function withDiffRepairs(requests, basis, rounds, catalogs) {
  if (rounds > 0) {
    try {
      const repair = catalogEntry(catalogs, "chat", REPAIR_MODEL);
      if (!repair) throw new Unpriced("the model is missing from the chat catalog");
      if (LIVE_QUOTE_RE.test(repair.pricing?.note)) throw new Unpriced("its price needs a live provider quote");
      const maximum = num(repair.max_output_tokens);
      const output = Math.min(REPAIR_OUTPUT_LIMIT, maximum > 0 ? maximum : Infinity);
      const request = patchlingRequest(repair, "repair", CODE_INPUT_LIMIT, output);
      requests.push({ ...request, uses: rounds });
      basis.push(`up to ${rounds} optional diff repairs by ${REPAIR_MODEL} of ${request.inputTokens} input + ${output} output tokens each`);
    } catch (error) {
      if (!(error instanceof Unpriced)) throw error;
      throw new Unpriced(`the optional repair model "${REPAIR_MODEL}" cannot be priced because ${error.message}`,
        "use rounds 0 with no file to change, or run the workflow locally");
    }
  }
  return { usd: requests.reduce((sum, r) => sum + (r.uses ?? 1) * r.usd, 0), requests, basis: basis.join(", ") };
}

/** An llm on the pricing copy: the input tokens the estimator counts there, output at the bound maxTokens. */
function llmPrice(n, entry, g) {
  const f = n.fields || {};
  if (wiredInto(g, n.id, /^audio$/)) throw new Unpriced("wired audio is billed by its length, which is not known up front; remove the audio wire");
  const inTok = Math.max(200, Math.round((textLen(f.system) + textLen(f.prompt)) / CHARS_PER_TOKEN) + 200);
  const outTok = Number.isFinite(+f.maxTokens) && +f.maxTokens > 0 ? Math.trunc(+f.maxTokens) : DEFAULT_CHAT_OUTPUT_TOKENS;
  return { usd: chatUsd(entry.pricing || {}, inTok, outTok), request: { endpoint: "chat", measure: "tokens", limit: outTok } };
}

/**
 * A decide: input tokens per ask (the estimator's own count, with each wired image
 * held at LLM_IMAGE_TOKENS like an llm's), twice in pick mode.
 */
function decidePrice(n, entry, g) {
  const f = n.fields || {};
  const imgs = wiredInto(g, n.id, /^img\d*$/);
  const inTok = 120 + Math.round((textLen(f.question) + textLen(f.options) + textLen(f.levels)) / CHARS_PER_TOKEN) + 250 + imgs * LLM_IMAGE_TOKENS;
  const asks = (f.branch === true || f.mode === "choose" || f.mode === "score" || f.mode === "yesno") ? 1 : 2;
  return { usd: asks * chatUsd(entry.pricing || {}, inTok, 0), basis: `up to ${inTok} input tokens per ask, ${asks} ask${asks === 1 ? "" : "s"} (usually less)`,
    request: { endpoint: "decide", measure: null, limit: 0, uses: asks } };
}

/**
 * Image terms. A LoRA price applies only when the node sends a LoRA (refused below);
 * the speed and quality tiers (by_rendering_speed, pro, fast, flash) are chosen only
 * through fields.modelOpts (refused), so the request bills the main per_image tier.
 */
const IMAGE_TERMS = new Set(["currency", "per_image", "per_image_with_references", "per_image_with_references_by_resolution",
  "included_reference_images", "extra_reference_image_per_output", "extra_reference_image_per_output_by_resolution",
  "per_processed_megapixel_with_references", "per_megapixel", "megapixel_pixels", "lora", "by_rendering_speed", "pro", "fast", "flash"]);
/** What the runner sends when a node sets no size. */
const RUNNER_IMAGE_SIZE = "1024x1024";

/**
 * True when the model lists `size` among the sizes it accepts, and prices none of the
 * sizes it accepts by name: its price table is keyed by something the request does not
 * carry (an output tier such as 1k or 2k, beside aspect-ratio sizes).
 */
function pricedApartFromSize(sp, per, size) {
  const accepted = Array.isArray(sp.resolutions) ? sp.resolutions.map(String) : [];
  return accepted.includes(size) && !Object.keys(per).some((k) => accepted.includes(k));
}

/**
 * An image or edit node at the size the runner sends, for the number of images the
 * provider returns. When the listed sizes cost different amounts, a size the catalog
 * does not list is refused; when every listed size costs the same, the size does not
 * change the price. A node without a size is sent 1024x1024, and when that is not
 * listed it is held at the highest listed price. So is a size the model accepts when
 * its prices are listed by output tier and not by size. An edit always sends its source
 * images: the with-references price and each reference past the included ones are
 * added. Both image and edit can ask for variations in a single request.
 */
function imagePrice(n, entry, g) {
  const p = entry.pricing || {}, sp = entry.supported_parameters || {}, f = n.fields || {};
  assertKnownTerms(p, (k) => IMAGE_TERMS.has(k));
  if (hasLora(f) && p.lora != null) throw new Unpriced("a LoRA changes its price in ways its catalog does not state exactly; remove the LoRA");
  const per = {};
  const table = p.per_image && typeof p.per_image === "object" ? p.per_image : num(p.per_image) != null ? { "any size": p.per_image } : {};
  for (const [k, v] of Object.entries(table)) if (num(v) != null) per[k] = num(v);
  const prices = Object.values(per);
  if (!prices.length) throw new Unpriced("its catalog lists no per-image price");
  // The runner sends fields.size, or 1024x1024 when it is empty, so writing 1024x1024 is the
  // same request as leaving it empty and is priced alike.
  const size = f.size ? String(f.size) : RUNNER_IMAGE_SIZE;
  let unit, at = size;
  if (Math.min(...prices) === Math.max(...prices)) unit = prices[0];
  else if (Object.hasOwn(per, size)) unit = per[size];
  else if (size === RUNNER_IMAGE_SIZE) { unit = Math.max(...prices); at = `the highest listed size (${RUNNER_IMAGE_SIZE} is not listed)`; }
  else if (pricedApartFromSize(sp, per, size)) { unit = Math.max(...prices); at = `${size}, at the highest listed price (${Object.keys(per).join(", ")})`; }
  else throw new Unpriced(`size "${size}" is not one of the sizes its catalog prices (${Object.keys(per).join(", ")})`, "set fields.size to one of them");
  // The SDK can choose a listed size instead, or match an edit's source
  // aspect after the upstream image is available. Reserve the highest price
  // the actual request could carry in either case.
  const { send, open } = imageSettings(n, entry);
  const dynamicSize = open?.key === "size";
  const sentSize = String(send.size);
  if (dynamicSize || sentSize !== size) {
    const ceiling = !dynamicSize && Object.hasOwn(per, sentSize) ? per[sentSize] : Math.max(...prices);
    if (ceiling > unit) {
      unit = ceiling;
      at = dynamicSize ? "the highest listed size (matched to the source)" : sentSize;
    }
  }
  const count = picturesAsked(n, entry);
  if (!Number.isSafeInteger(count) || count < 1) throw new Unpriced("its catalog has no usable number of output images");
  let refs = 0;
  if (n.type === "edit") {
    if (p.per_processed_megapixel_with_references != null) throw new Unpriced("it bills its source images by their megapixels, which are not known up front");
    const cap = num(sp.max_input_images) > 0 ? num(sp.max_input_images) : 1;
    refs = Math.min(cap, Math.max(1, wiredInto(g, n.id, /^image\d*$/)));
    unit = Math.max(unit, highest([num(p.per_image_with_references), ...numbers(p.per_image_with_references_by_resolution)]) ?? 0);
    const extra = highest([num(p.extra_reference_image_per_output), ...numbers(p.extra_reference_image_per_output_by_resolution)]);
    if (extra != null) unit += Math.max(0, refs - (num(p.included_reference_images) ?? 0)) * extra;
  }
  const variable = dynamicSize && Math.min(...prices) < Math.max(...prices);
  const refPart = refs ? ` from ${refs} source image${refs === 1 ? "" : "s"}` : "";
  return { usd: unit * count, variable, basis: `${count} image${count === 1 ? "" : "s"} at ${at}${refPart} (${variable ? "varies" : "fixed price"})`,
    request: { endpoint: "image", measure: "images", limit: count,
      ...(!dynamicSize && Math.min(...prices) < Math.max(...prices) && { size: sentSize }) } };
}

/** A sample count can be a literal field on a video or music step. One
 * provider request buys them all. Use the count and wire key that the SDK
 * sends, including its clamp and its decision to omit a default in music. */
function billedSamples(n, entry) {
  const p = entry.pricing || {};
  if (p.multiplier_parameter == null) return null;
  if (typeof p.multiplier_parameter !== "string" || !p.multiplier_parameter) throw new Unpriced("it has no usable sample count setting");
  if (n.type === "music" && SONG_COUNT_RE.test(p.multiplier_parameter)) return null; // the SDK strips song counts
  const { key, count, def } = samplesOf(n, entry);
  const chosen = n.type === "tts" ? null : count;
  const samples = chosen ?? def ?? num(p.multiplier_max);
  if (!Number.isSafeInteger(samples) || samples < 1) throw new Unpriced(`it bills per ${key}, and its catalog states no usable count`);
  const sent = n.type === "music" ? (chosen != null && chosen !== def ? chosen : null)
    : n.type === "tts" ? null : chosen ?? def ?? null;
  return { key, count: samples, sent };
}

/** Video terms that describe a request's length, tier or price, all read below. */
const VIDEO_TERMS = new Set([
  "currency", "unit", "note", "notes", "billing", "variant", "available", "resolution", "outputs", "generated_audio", "audio_included",
  "num_inference_steps", "duration_meter", "default_resolution", "default_duration", "default_duration_seconds", "fixed_duration_seconds",
  "supported_durations", "min_duration", "max_duration", "minimum_duration", "maximum_duration", "minimum_duration_seconds",
  "maximum_duration_seconds", "minimum_billable_duration", "maximum_billable_duration", "minimum_request_duration", "maximum_request_duration",
  "per_second", "high_resolution_per_second", "per_second_by_resolution", "per_second_by_mode_and_resolution",
  "text_to_video_per_second", "image_to_video_per_second", "text_to_video_with_audio_per_second", "text_to_video_without_audio_per_second",
  "image_to_video_with_audio_per_second", "image_to_video_without_audio_per_second", "text_image_with_audio_per_second",
  "text_image_without_audio_per_second", "with_audio_per_second_by_resolution", "without_audio_per_second_by_resolution",
  "per_second_with_audio", "per_second_without_audio",
  "per_duration", "text_to_video_per_duration", "image_to_video_per_duration", "first_last_frame_per_duration", "per_duration_by_resolution",
  "per_video", "per_video_by_mode", "with_audio", "without_audio", "per_resolution", "base_price", "base_duration", "per_extra_second",
  "base_prices_by_resolution", "duration_multipliers", "duration_multiplier", "duration_overrides",
  "minimum", "minimum_price", "minimum_price_by_resolution", "fixed_per_request", "image_input_fee", "audio_multiplier", "audio_surcharge",
  "multiplier_parameter", "multiplier_min", "multiplier_max", "multiplier_default", "per_second_by_mode", "price_per_second",
  "prices_by_duration", "output_per_second", "output_per_second_by_resolution", "generated_per_second", "minimum_per_second_by_resolution", "maximum",
]);
/** Terms that price a source, driving or reference video: a tvideo or ivideo node never sends one. */
const VIDEO_INPUT_TERM_RE = /video_(?:edit|reference|extend|input)|reference_video|source_video|input_video|motion_control|lipsync/;
/** Terms that price reference images or modes; they apply only when refs are wired, and wired refs are refused. */
const VIDEO_REF_TERM_RE = /(?:^|_)referen|^mode_billing$/;
/** Billing units that count the output a request asks for (any other unit measures input media). */
const VIDEO_UNITS = new Set(["per_second", "per_video", "per_output_second", "USD/output_video_second", "USD/requested_second", "USD/clip", "generated_video_second"]);
const isDurationKeyed = (o) => { const ks = Object.keys(o); return ks.length > 0 && ks.every((k) => /^\d+(?:\.\d+)?$/.test(k)); };
/** The durations, in seconds, a video model's duration setting lists ("5", "10s"); none when it takes any value in a range. */
function videoDurationsOffered(dP) {
  const opts = Array.isArray(dP.options) ? dP.options : Array.isArray(dP.enum) ? dP.enum : [];
  return opts.map((o) => parseFloat(o && typeof o === "object" ? o.value : o)).filter((x) => Number.isFinite(x) && x > 0);
}

/**
 * Whether the request will have audio: the catalog default of the model's audio switch,
 * since the switch can only be flipped through fields.modelOpts (refused). null when
 * the catalog has no such switch; the price then holds the audio rate.
 */
function videoAudioDefault(entry) {
  const sp = entry.supported_parameters || {}, params = sp.parameters || {}, defaults = sp.defaults || {};
  let seen = false, on = false;
  for (const [k, d] of Object.entries(params)) {
    if (!d || typeof d !== "object" || (d.type !== "switch" && d.type !== "boolean")) continue;
    // Switches about a source or reference clip's sound say nothing about generated audio.
    if (!/audio|sound/i.test(`${k} ${d.label || ""}`) || /^(no|disable|without|mute)/i.test(k) || /keep|original|source|refer/i.test(k)) continue;
    const v = defaults[k] != null ? defaults[k] : d.default;
    seen = true;
    if (v === true || v === "true" || v === 1 || v === "1" || v === "on" || v === "yes") on = true;
  }
  if (seen) return on;
  const p = entry.pricing || {};
  if (p.generated_audio === "required" || p.audio_included === true) return true;
  return null;
}

/** Speed or quality tiers a video catalog prices separately (standard_…, fast_…, full_…, draft_…). */
const VIDEO_TIER_RE = /^(standard|std|fast|turbo|quality|speed|full|draft)_(.+)$/;
const tierName = (t) => (t === "std" ? "standard" : String(t));

/**
 * The catalog's price terms for the tier a request runs at. The tier is chosen only
 * through fields.modelOpts (refused), so the request runs the model's default tier;
 * when the catalog does not say which tier that is, every tier is priced and the
 * dearest is held.
 */
function videoTierViews(entry) {
  const p = entry.pricing || {}, sp = entry.supported_parameters || {}, d = sp.defaults || {}, params = sp.parameters || {};
  const tiers = new Map(), base = { ...p };
  const add = (t, key, v) => { if (!tiers.has(t)) tiers.set(t, {}); tiers.get(t)[key] = v; };
  for (const k of Object.keys(p)) {
    const m = VIDEO_TIER_RE.exec(k);
    if (!m || VIDEO_INPUT_TERM_RE.test(k) || VIDEO_REF_TERM_RE.test(k)) continue;
    add(tierName(m[1]), m[2], p[k]);
    delete base[k];
  }
  if (p.rates_per_second && typeof p.rates_per_second === "object") {
    for (const [t, v] of Object.entries(p.rates_per_second)) {
      if (VIDEO_INPUT_TERM_RE.test(t) || VIDEO_REF_TERM_RE.test(t)) continue;
      add(tierName(t), v && typeof v === "object" ? "per_second_by_resolution" : "per_second", v);
    }
    delete base.rates_per_second;
  }
  if (!tiers.size) return [p];
  delete base.default_mode;
  const draft = d.draft ?? (params.draft && params.draft.default);
  const named = [p.default_mode, d.variant, d.mode, d.quality, params.variant && params.variant.default,
    params.mode && params.mode.default, params.quality && params.quality.default,
    draft === false ? "full" : draft === true ? "draft" : null].filter((x) => x != null).map(tierName);
  const pick = [...tiers.keys()].filter((t) => named.includes(t));
  return (pick.length ? pick : [...tiers.keys()]).map((t) => ({ ...base, ...tiers.get(t) }));
}

// The engine withholds a price for impossible jobs. Report the missing
// input to the author before falling back to an unrecognized tariff.
function videoInputProblem(type, entry, catalogs) {
  if (!entry || !["tvideo", "ivideo", "lipsync", "vedit"].includes(type)) return null;
  if (type === "lipsync") {
    const it = videoEntry(catalogs, entry.id), mode = talkKey(it);
    if (!mode && !entry.capabilities?.audio_input) return "the catalog does not list an audio input for this avatar";
    if (!mode && it.mods?.includes("video") && !it.mods.includes("image")) {
      return "this model needs a source video, which the Avatar step cannot send";
    }
  }
  if (type === "tvideo" || type === "ivideo") {
    const capability = type === "ivideo" ? "image_to_video" : "text_to_video";
    if (entry.capabilities?.[capability] === false) return `the catalog excludes ${capability.replaceAll("_", "-")} for this model`;
  }
  // Some edit-only rows also advertise text and image generation.
  try { checkNeeds(type, entry); }
  catch (e) {
    if (e.code !== "unsupported-model-input") throw e;
    return e.message;
  }
  return null;
}

/**
 * A tvideo or ivideo node at the resolution and duration its bound request carries
 * (bindPaidGraph writes the model's defaults in), with the catalog's minimums,
 * per-request fees and multipliers applied. When the request carries no resolution
 * or duration and the catalog names no default, the highest listed price is held.
 * A model with no duration setting may ignore the duration sent, so it is held at
 * the longer of that and the length the catalog says it renders.
 * A resolution or duration the catalog does not list is refused, as are wired
 * reference images and a LoRA on a model with LoRA prices: the catalog does not
 * state their price exactly.
 */
function videoPrice(n, entry, g) {
  let best = null;
  for (const pricing of videoTierViews(entry)) {
    const r = videoTierPrice(n, { ...entry, pricing }, g);
    if (!best || r.usd > best.usd) best = r;
  }
  return best;
}

function videoTierPrice(n, entry, g) {
  const p = entry.pricing || {}, sp = entry.supported_parameters || {}, params = sp.parameters || {}, f = n.fields || {};
  assertKnownTerms(p, (k) => VIDEO_TERMS.has(k) || VIDEO_INPUT_TERM_RE.test(k) || VIDEO_REF_TERM_RE.test(k) || k === "lora");
  if (p.unit != null && !VIDEO_UNITS.has(String(p.unit))) throw new Unpriced(`it bills ${p.unit}, which depends on media this server cannot measure up front`);
  if (wiredInto(g, n.id, /^ref\d*$/)) throw new Unpriced("wired reference images change its price in ways its catalog does not state exactly; remove the ref wires");
  if (hasLora(f) && Object.keys(p).some((k) => /lora/i.test(k))) throw new Unpriced("a LoRA changes its price in ways its catalog does not state exactly; remove the LoRA");
  const image = n.type === "ivideo";
  const endframe = image && wiredInto(g, n.id, /^endframe$/) > 0;
  const audio = videoAudioDefault(entry);
  // The tier: the resolution the request carries, else the provider's default.
  const { send } = videoSettings(n, entry);
  const requested = params.resolution && !blank(f.resolution) ? String(f.resolution) : null;
  const tier = params.resolution ? requested ?? send.resolution : send.size != null ? null
    : (p.default_resolution ?? (sp.defaults && sp.defaults.resolution) ?? p.resolution ?? null);
  // The length: the duration the request carries, else the provider's default.
  const secsOf = (v) => (parseFloat(v) > 0 ? parseFloat(v) : null);
  const asked = secsOf(f.duration);
  const sentSecs = highest([asked, secsOf(send.duration), secsOf(send.seconds)]);
  if (!blank(f.duration) && asked == null) throw new Unpriced(`duration ${JSON.stringify(String(f.duration))} is not a number of seconds`);
  const dP = params.duration || params.seconds;
  const hasSetting = !!dP && typeof dP === "object";
  // A duration the model does not offer is clamped, rounded or refused by the provider in ways
  // its catalog does not state: only the listed durations are priced. A catalog that bills the
  // requested seconds from a stated minimum says what any duration costs, so it is priced.
  const offered = hasSetting ? videoDurationsOffered(dP)
    : (Array.isArray(p.supported_durations) ? p.supported_durations.map(secsOf).filter((x) => x != null) : []);
  if (asked != null && offered.length && !offered.includes(asked) && num(p.minimum_billable_duration) == null) {
    throw new Unpriced(`a ${asked}s duration is not one of the durations its catalog prices (${offered.join(", ")})`,
      "set fields.duration to one of them or leave it empty for the model's default");
  }
  const fixedSecs = secsOf(p.fixed_duration_seconds);
  const catalogSecs = fixedSecs ?? secsOf(p.default_duration) ?? secsOf(p.default_duration_seconds) ?? secsOf(sp.defaults && sp.defaults.duration);
  const longest = highest([p.max_duration, p.maximum_duration, p.maximum_duration_seconds, p.maximum_billable_duration, p.maximum_request_duration,
    ...(Array.isArray(p.supported_durations) ? p.supported_durations : [])].map(num));
  // A model with no duration setting is still sent the node's duration, but may render its own
  // length instead ("Fixed 5-second"): the longer of the two is held. When the catalog states
  // no length it renders, a price that depends on the length is not known up front.
  const unknownLength = !hasSetting && sentSecs != null && catalogSecs == null && longest == null;
  const lengthUnknown = () => new Unpriced("it has no duration setting and its catalog states no length it renders, so the duration sent may not be the length billed");
  const secs = hasSetting ? highest([fixedSecs, sentSecs]) ?? catalogSecs : highest([sentSecs, catalogSecs ?? longest]);
  const billedSecs = () => {
    if (unknownLength) throw lengthUnknown();
    const s = secs ?? longest;
    if (s == null) throw new Unpriced("its catalog states no duration, and the request sets none");
    const floors = [p.minimum_billable_duration, p.min_duration, p.minimum_duration, p.minimum_duration_seconds, p.minimum_request_duration,
      hasSetting ? dP.min : null].map(num);
    return highest([Math.ceil(s), ...floors]);
  };
  // A price table keyed by resolution and/or duration, read at the request's tier and length.
  const read = (v) => {
    if (v == null) return null;
    if (typeof v !== "object" || Array.isArray(v)) return num(v);
    if (isDurationKeyed(v)) {
      if (unknownLength) throw lengthUnknown();
      if (secs == null) return highest(Object.values(v).map(read));
      const k = String(secs);
      if (Object.hasOwn(v, k)) return read(v[k]);
      if (sentSecs == null) return highest(Object.values(v).map(read));
      throw new Unpriced(`a ${secs}s duration is not one of the durations its catalog prices (${Object.keys(v).join(", ")})`,
        "set fields.duration to one of them or leave it empty for the model's default");
    }
    if (tier != null && Object.hasOwn(v, tier) && (send.resolution == null || String(send.resolution) === String(tier))) return read(v[tier]);
    if (requested != null) {
      throw new Unpriced(`resolution "${requested}" is not one of the resolutions its catalog prices (${Object.keys(v).join(", ")})`,
        "set fields.resolution to one of them or leave it empty for the model's default");
    }
    return highest(Object.values(v).map(read));
  };
  // with/without-audio pairs: the default's rate, or the higher one when the catalog has no switch.
  const pair = (on, off) => (audio === true ? [p[on] ?? p[off]] : audio === false ? [p[off] ?? p[on]] : [p[on], p[off]]);
  const mode = image ? "image_to_video" : "text_to_video";
  // A table keyed by generation mode, read at this node's mode.
  const byMode = (o) => {
    if (o == null) return null;
    if (Object.hasOwn(o, mode)) return o[mode];
    throw new Unpriced(`its catalog lists no ${mode.replace(/_/g, " ")} rate`);
  };
  // Durations written "5s" in some catalogs.
  const bySeconds = (o) => (o && typeof o === "object" ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/s$/, ""), v])) : o);
  const perSecond = [
    byMode(p.per_second_by_mode_and_resolution), byMode(p.per_second_by_mode),
    p[`${mode}_per_second`], ...pair(`${mode}_with_audio_per_second`, `${mode}_without_audio_per_second`),
    ...pair("text_image_with_audio_per_second", "text_image_without_audio_per_second"),
    ...pair("with_audio_per_second_by_resolution", "without_audio_per_second_by_resolution"),
    ...pair("per_second_with_audio", "per_second_without_audio"),
    p.per_second_by_resolution, p.per_second, p.high_resolution_per_second, p.price_per_second,
    p.output_per_second, p.output_per_second_by_resolution, p.generated_per_second, p.minimum_per_second_by_resolution,
  ].map(read);
  const perVideo = [
    image ? p.image_to_video_per_duration ?? p.per_duration : p.text_to_video_per_duration ?? p.per_duration,
    endframe ? p.first_last_frame_per_duration : null,
    p.per_duration_by_resolution, bySeconds(p.prices_by_duration), ...pair("with_audio", "without_audio"),
    byMode(p.per_video_by_mode), p.per_video, p.per_resolution,
  ].map(read);
  let usd = highest(perSecond.map((rate) => (rate == null ? null : rate * billedSecs())));
  usd = highest([usd, ...perVideo]);
  if (p.base_price != null) {
    usd = highest([usd, (num(p.base_price) ?? 0) + Math.max(0, billedSecs() - (num(p.base_duration) ?? 0)) * (num(p.per_extra_second) ?? 0)]);
  }
  if (p.base_prices_by_resolution) {
    const k = secs == null ? null : String(secs);
    let v;
    if (k != null && p.duration_overrides && p.duration_overrides[k]) v = read(p.duration_overrides[k]);
    else {
      const mults = p.duration_multipliers && typeof p.duration_multipliers === "object" ? p.duration_multipliers : null;
      const mult = num(p.duration_multiplier) ?? (mults ? (k != null && Object.hasOwn(mults, k) ? num(mults[k])
        : sentSecs == null ? highest(numbers(mults)) : (() => { throw new Unpriced(`a ${secs}s duration is not one of the durations its catalog prices (${Object.keys(mults).join(", ")})`, "set fields.duration to one of them or leave it empty for the model's default"); })()) : 1);
      v = (read(p.base_prices_by_resolution) ?? 0) * (mult ?? 1);
    }
    usd = highest([usd, v]);
  }
  if (usd == null) throw new Unpriced("its catalog lists no rate this server can apply to the request");
  usd = highest([usd, num(p.minimum), num(p.minimum_price), read(p.minimum_price_by_resolution)]);
  if (audio !== false) {
    usd *= Math.max(1, num(p.audio_multiplier) ?? 1);
    if (num(p.audio_surcharge) > 0) usd += num(p.audio_surcharge) * billedSecs(); // per second or per clip: the larger
  }
  const samples = billedSamples(n, entry);
  if (samples) usd *= samples.count;
  usd += (num(p.fixed_per_request) ?? 0) + (image ? (num(p.image_input_fee) ?? 0) * (endframe ? 2 : 1) : 0);
  // The seconds billed: the request's, raised to the catalog's minimum.
  let shown = unknownLength ? null : secs ?? longest;
  if (shown != null) shown = billedSecs();
  const what = shown != null ? (tier != null ? `${shown}s of ${tier} video` : `${shown}s video`) : `one ${tier != null ? `${tier} ` : ""}video`;
  // The request carries the bound duration, or none (the provider's default, priced above).
  return { usd, basis: `${what} at catalog price (varies)${samples ? `, ${samples.count} samples` : ""}`,
    request: { endpoint: "video", measure: "seconds", limit: sentSecs ?? 0,
      ...(send.resolution != null && { resolution: String(send.resolution) }),
      ...(send.size != null && { size: String(send.size) }), ...(samples && { samples }) } };
}

const AVATAR_TERMS = new Set([
  "currency", "unit", "note", "billing", "default_duration", "default_resolution", "per_second", "per_second_by_resolution",
  "minimum", "minimum_billable_duration", "maximum_billable_duration", "per_video", "fixed_per_request", "image_input_fee",
  "multiplier_parameter", "multiplier_min", "multiplier_max", "multiplier_default",
]);
const AVATAR_UNITS = new Set(["per_video", "USD/clip", "per_second", "second", "USD/second",
  "input_audio_second", "USD/input_audio_second", "USD/billed_second", "per_output_second", "USD/output_video_second"]);

const ltxAvatar = id => id === "lightricks/ltx-2.5/fast" || id === "lightricks/ltx-2.5/pro";

// Published driving-audio limits for these talking-avatar jobs. The price
// table's minimum and maximum may instead describe ordinary video outputs.
const TALKING_AUDIO_LIMITS = new Map([
  ["alibaba/happy-wan", { min: 2, max: 45 }], ["alibaba/happy-wan/prime", { min: 2, max: 45 }],
  ["pruna-ai/p-video-2-pro/text-to-video", { min: 1, max: 180 }],
]);

/** Only a cut to a known length produces a bounded WAV. A Speech prompt,
 * Music duration or the avatar's own duration field is no such guarantee. */
function voiceBound(g, n, port, { min = 0, max = Infinity } = {}) {
  const links = g.links.filter(l => l.to.node === n.id && l.to.port === port);
  if (!links.length) throw new Unpriced(`the avatar needs a wire into ${port}`);
  let seconds = 0;
  for (const l of links) {
    const source = g.nodes.find(s => s.id === l.from.node);
    if (!source || !["trim", "extractaudio"].includes(source.type) || l.from.port !== "audio"
      || wiredInto(g, source.id, /^length$/)) return null;
    const length = source.fields?.length;
    if (!["string", "number"].includes(typeof length) || !(num(length) > 0)) return null;
    if (num(length) < min) throw new Unpriced(`this talking avatar needs at least ${min}s of audio`,
      "use a longer recording and increase the length of the cut");
    seconds = Math.max(seconds, Math.min(max, Math.ceil(num(length))));
  }
  return seconds;
}

function avatarPrice(n, entry, g, catalogs) {
  const model = entry.id, it = videoEntry(catalogs, model), mode = talkKey(it);
  const image = avatarNeedsPortrait(catalogs, model);
  const carries = effectiveWire(g);
  const wired = g.links.filter(l => l.to.node === n.id && carries(l)).map(l => l.to.port);
  if (image && !wired.includes("image")) throw new Unpriced("this avatar model requires a portrait image", "wire an image to the image port");
  const opts = videoJobOpts(n.type, it, {}, wired);
  const two = !!videoPorts(n.type, it, opts).audio2;
  if (two !== wired.includes("audio2")) throw new Unpriced(two ? "this avatar requires two voices" : "this avatar takes only one voice");
  if (hasLora(n.fields) || !isEmptyOpaque(n.fields.modelOpts)) throw new Unpriced("the avatar has model options or a LoRA whose cost is unknown");
  const job = videoJobRow(n.type, entry, opts);
  const all = entry.pricing || {};
  if (all.currency != null && all.currency !== "USD") throw new Unpriced("the avatar price is not in USD");
  if (mode && all.talking_avatar != null) {
    assertKnownTerms(all.talking_avatar, key => ["per_second_by_resolution", "billing", "max_duration"].includes(key));
  }
  const { send } = videoSettings(n, job, opts);
  const views = videoTierViews(job).map(p => avatarTier(n, g, job, p, { image, two, mode, opts, send }));
  return views.reduce((best, v) => v.usd > best.usd ? v : best);
}

function avatarTier(n, g, job, p, { image, two, mode, opts, send }) {
  // A separate lipsync job dubs an existing video. This node sends a still image.
  assertKnownTerms(p, key => AVATAR_TERMS.has(key) || (mode && key === "lipsync"));
  if (p.unit != null && !AVATAR_UNITS.has(p.unit)) throw new Unpriced(`the avatar bills ${p.unit}, which is not a supported audio rate`);
  // A size can itself select a tier (e.g. 1080p_9:16). In that case
  // the default resolution is not a bound. Reserve the highest rate.
  // LTX's selectors still travel on the request, but apply only to ordinary
  // clips. Its audio job follows the voice and always bills at 1080p.
  const ltx = ltxAvatar(job.id);
  const resolution = ltx ? "1080p" : send.resolution ?? (send.size == null ? p.default_resolution : null);
  const requested = requestSize("seconds", send);
  const rates = p.per_second_by_resolution;
  if (ltx && (p.currency !== "USD" || !(num(rates?.["1080p"]) > 0))) throw new Unpriced("LTX Avatar needs a USD rate for 1080p");
  let rate = num(p.per_second);
  if (rates != null) {
    const tier = resolution == null ? highest(numbers(rates)) : Object.hasOwn(rates, resolution) ? num(rates[resolution]) : null;
    if (!(tier > 0)) throw new Unpriced("the avatar has no rate for the selected resolution");
    rate = highest([rate, tier]);
  }
  if (!(rate > 0) && !(num(p.per_video) > 0)) throw new Unpriced("there is no flat clip or per-second avatar price");
  const audioLimits = mode ? TALKING_AUDIO_LIMITS.get(job.id) : undefined;
  const bounds = (two ? ["audio", "audio2"] : ["audio"]).map(port => voiceBound(g, n, port, audioLimits));
  let seconds = null;
  if (rate > 0) {
    // A plain avatar may cap the bill even for a longer recording. A
    // talking-avatar mode instead refuses long audio. Do not treat a general
    // video duration, default clip length or character count as a voice cap.
    const longestKnown = avatarClampSecs(n.fields.model, Number.MAX_SAFE_INTEGER, p);
    const namedCap = num(p.maximum_billable_duration);
    const cap = mode ? null : longestKnown < Number.MAX_SAFE_INTEGER ? Math.max(longestKnown, namedCap ?? 0)
      : namedCap > 0 ? namedCap : null;
    if (bounds.includes(null) && !cap) throw new Unpriced("the avatar's audio length has no upper bound",
      "put Trim audio or Extract audio with a fixed positive length before each voice input");
    const minimum = Math.max(1, num(p.minimum_billable_duration) ?? 0, avatarClampSecs(n.fields.model, 1, p));
    if (cap && cap < minimum) throw new Unpriced("the avatar has inconsistent billing limits");
    // A pair can speak in sequence. Reserve both voices even when overlaid.
    const longest = bounds.includes(null) ? cap : bounds.reduce((a, b) => a + b, 0);
    seconds = Math.max(minimum, ltx ? 0 : Math.ceil(requested), Math.min(cap ?? Infinity, longest));
  }
  const samples = billedSamples(n, job);
  const price = Math.max((rate ?? 0) * (seconds ?? 0), num(p.per_video) ?? 0, num(p.minimum) ?? 0);
  const usd = price * (samples?.count ?? 1) + (num(p.fixed_per_request) ?? 0) + (image ? num(p.image_input_fee) ?? 0 : 0);
  const what = seconds == null ? "one avatar clip" : `up to ${seconds}s of billable avatar audio`;
  return { usd, variable: seconds != null, basis: what + (resolution ? ` at ${resolution}` : "") + (samples ? `, ${samples.count} samples` : ""),
    request: { endpoint: "video", measure: "seconds", limit: requested, avatar: {
      voices: seconds == null ? bounds.map(() => null) : bounds,
      ...(audioLimits && { minSeconds: audioLimits.min }),
      ...(mode && { mode, value: opts[mode] ?? null }),
    }, ...(send.resolution != null && { resolution: String(send.resolution) }),
      ...(send.size != null && { size: String(send.size) }), ...(samples && { samples }) } };
}

/**
 * Audio terms. A count multiplier (num_samples, number_of_songs) bills each sample:
 * the runner strips song counts from music requests. Other counts are held
 * at the requested count, default or maximum. A promotion only lowers the
 * price, and billing and note are prose, so the price is read without them.
 */
const AUDIO_TERMS = new Set(["currency", "per_thousand_chars", "per_generation", "per_second", "minimum", "per_billing_interval",
  "billing_interval_seconds", "billing_interval_label", "per_prompt_char_block", "prompt_char_block_size", "multiplier_parameter",
  "multiplier_min", "multiplier_max", "multiplier_default", "min_duration", "max_duration", "duration_step", "default_duration",
  "standard_per_second", "promotion", "billing", "note"]);
/**
 * Text a tts or music request carries besides its prompt. A model billed per character
 * may count it too, so it is priced, and held at send time, with the prompt.
 */
const AUDIO_TEXT_FIELDS = Object.freeze({ tts: ["instructions"], music: ["lyrics", "negative_prompt"] });

/**
 * A tts or music node: characters for text-priced models (the bound prompt and the
 * other text the request carries), seconds for time-priced music (the bound duration,
 * which the run sends). A tts model billed by the length of the speech it produces is
 * refused: that length is not bounded by the catalog.
 */
function audioPrice(n, entry, g) {
  const p = entry.pricing || {}, sp = entry.supported_parameters || {}, f = n.fields || {};
  const prompt = textLen(f.prompt) || 600; // an empty prompt never runs; the estimator's own allowance
  const { send } = audioSettings(n, entry);
  if (n.type === "tts" && utf8Speech(entry)) {
    // An input byte price is exact only for one text and no other paid terms.
    assertKnownTerms(p, k => k === "currency" || k === "per_thousand_utf8_bytes");
    if (p.currency !== "USD" || sp.character_weighting || textLen(f.instructions) || send.language ||
        g.links.some(l => l.to.node === n.id && l.to.port === "audio" && effectiveWire(g)(l))) {
      throw new Unpriced("a UTF-8 byte price needs a single unweighted USD speech input without instructions or a recording");
    }
    return { usd: num(p.per_thousand_utf8_bytes) * (prompt / 1000),
      request: { endpoint: "audio", measure: "bytes", limit: prompt, promptBytes: prompt },
      basis: `up to ${prompt} UTF-8 bytes at catalog price` };
  }
  assertKnownTerms(p, (k) => AUDIO_TERMS.has(k));
  const weighted = n.type === "tts" && hanWeighted(entry);
  const language = weighted ? speechLength(asText(send.language ?? ""), entry) : textLen(send.language);
  const chars = prompt + language + (AUDIO_TEXT_FIELDS[n.type] || []).reduce((sum, k) => sum + textLen(f[k]), 0);
  let usd, request = { endpoint: "audio", measure: null, limit: 0 };
  if (num(p.per_thousand_chars) > 0 || num(p.per_prompt_char_block) > 0) request = { endpoint: "audio", measure: "chars", limit: chars, promptChars: prompt };
  if (weighted && request.measure === "chars") request.characterWeighting = sp.character_weighting;
  if (p.per_thousand_chars != null) usd = Math.max((num(p.per_thousand_chars) ?? 0) * chars / 1000 + (num(p.per_generation) ?? 0), num(p.minimum) ?? 0);
  else if (p.per_prompt_char_block != null) usd = Math.max(Math.ceil(chars / (num(p.prompt_char_block_size) || 1)) * (num(p.per_prompt_char_block) ?? 0), num(p.minimum) ?? 0);
  else if (p.per_generation != null) usd = num(p.per_generation);
  else if (p.per_second != null || p.per_billing_interval != null) {
    if (n.type !== "music") throw new Unpriced("it bills by the length of the audio it produces, which is not known up front");
    const secs = num(send.duration) ?? num(p.default_duration) ?? num(sp.default_duration);
    if (secs == null) throw new Unpriced("it bills by duration, and its catalog states no duration the request will have");
    usd = p.per_second != null ? Math.max((num(p.per_second) ?? 0) * Math.ceil(secs), num(p.minimum) ?? 0)
      : Math.max(Math.ceil(secs / (num(p.billing_interval_seconds) || 60)) * (num(p.per_billing_interval) ?? 0), num(p.minimum) ?? 0);
    request = { endpoint: "audio", measure: "seconds", limit: secs };
  } else throw new Unpriced(`its catalog lists no price this server can apply to a ${n.type} node`);
  const controls = n.type === "tts" && speechLimits(entry);
  if (controls) request.speech = controls;
  const samples = billedSamples(n, entry);
  if (samples) {
    usd *= samples.count;
    request.samples = samples;
  }
  const perChar = p.per_thousand_chars != null || p.per_prompt_char_block != null;
  if (n.type === "tts" && g.links.some(l => l.to.node === n.id && l.to.port === "audio" && effectiveWire(g)(l))) {
    const sample = sampleKey(entry.id, entry);
    if (!sample || !knownSamplePrice(p)) throw new Unpriced("a voice sample needs a known USD price per character, text block or generation");
    request.type = "tts";
    request.voiceSample = { key: sample.key, link: sample.link };
    return { usd: Math.max(usd, num(p.minimum) ?? 0), request,
      basis: `${perChar ? `up to ${chars} characters` : "one generation"} with a voice sample${sample.link ? " by temporary HTTPS link" : ""}` };
  }
  return { usd, request, ...(perChar ? { basis: `up to ${chars} characters at catalog price` } : {}) };
}

/** Generic 3D terms for models on which the caller cannot set provider options. */
const MODEL3D_TERMS = new Set(["currency", "unit", "per_run", "per_run_by_variant", "default_variant", "per_generation", "per_request",
  "requests_per_generation", "pbr_included", "pbr_surcharge_usd", "animations_included_with_rig", "rigging_failure", "unsupported_clips",
  "companion_artifacts_included", "per_started_input_megapixel", "minimum_megapixels", "pixels_per_megapixel", "per_run_is_minimum",
  "max_input_width", "max_input_height"]);
const MODEL3D_INPUT_RE = /^(text|image|multiview):/;
/** A 3D job goes through the video submit endpoint; its price holds for one job of the model priced. */
const MODEL3D_REQUEST = Object.freeze({ type: "model3d", endpoint: "video", measure: null, limit: 0 });
const [{ model3dViews, planPictures }, { MODEL3D_IMAGE_DEFAULT, model3dInputMods }, { conditionalNodes }, { portIdx }] =
  await Promise.all(["model3d-request", "catalog", "input-wires", "graph"].map(sdk));

// Resolve the same numbered pictures the SDK will send. A conditional step is
// fine; a conditional view would change the job (and possibly its price).
function modelViewSources(graph, inputs) {
  const g = inputs === undefined ? graph : applyInputs(graph, inputs);
  const byId = new Map(g.nodes.map(s => [s.id, s]));
  const carries = inputs === undefined ? () => true : effectiveWire(g, byId);
  return { byId, carries, links: g.links, conditional: conditionalNodes(g, topoSort(g)) };
}

function planModelViews(n, catalog, { byId, carries, links, conditional }) {
  if (n.fields.model != null && typeof n.fields.model !== "string") throw new Error("the 3D model ID must be text");
  const model = n.fields.model || MODEL3D_IMAGE_DEFAULT;
  const spec = model3dViews(catalogEntry(catalog, "model3d", model));
  if (!spec || model === T3) throw new Error("the catalog lists no supported multi-view input for this model");
  if (!isEmptyOpaque(n.fields.modelOpts) || !isEmptyOpaque(n.fields.extraJson)) throw new Error("use the default settings for multi-view input");
  const ports = new Map(), counts = new Map();
  for (const wire of links) {
    const { from, to } = wire, port = to.port;
    if (to.node !== n.id || !/^(image\d*|model|reference)$/.test(port)) continue;
    const source = byId.get(from.node), mesh = port === "model";
    if (!source || !mediaPortKind("model3d", port) || sourceType(source, from.port, "model3d") !== (mesh ? "model3d" : "image") || ports.has(port))
      throw new Error(`wire one file to each 3D input, including "${port}"`);
    if (conditional.has(source.id) || source.fields?.onError === "skip" || !carries(wire))
      throw new Error(`the file on "${port}" must be present for a multi-view quote`);
    ports.set(port, true);
    if (!mesh) counts.set(portIdx(port), 1);
  }
  if (!counts.has(1)) throw new Error('connect the first view to "image"');
  if ([...counts.keys()].some(index => index > spec.max)) throw new Error(`this 3D model takes at most ${spec.max} views`);
  checkRequirements("model3d", n, { catalog, ports });
  const mesh = ports.has("model");
  const plan = planPictures({ catalog, model, counts, mesh, reference: false });
  if (!plan.key || plan.left) throw new Error("the model cannot send these views as one job");
  return { key: plan.key, sides: plan.views.map(v => v.side ?? null), front: plan.image != null, mesh, prompt: model3dInputMods(catalog, model).text };
}

// A missing multiview tier must never fall back to an image or text tier.
// For catalogs without input-dependent tiers, verify the default against
// both the raw catalog and the SDK's independent estimate.
function modelViewPrice(p, plan, estimate) {
  assertKnownTerms(p, k => ["currency", "unit", "per_run", "per_run_by_variant", "default_variant", "per_generation", "companion_artifacts_included"].includes(k));
  const by = p.per_run_by_variant, variant = p.default_variant;
  const keyed = isPlainObject(by) && Object.keys(by).some(k => MODEL3D_INPUT_RE.test(k));
  let key = variant;
  if (keyed) {
    if (typeof key !== "string" || !MODEL3D_INPUT_RE.test(key))
      throw new Unpriced("the 3D model has no default input tier for multi-view pricing");
    key = key.replace(MODEL3D_INPUT_RE, "multiview:");
  }
  let usd = null;
  if (by === undefined && key === undefined) usd = knownUsd(p.per_run);
  else if (isPlainObject(by) && typeof key === "string" && Object.hasOwn(by, key)) usd = knownUsd(by[key]);
  if (p.currency !== "USD" || !(usd > 0) || usd !== estimate.usd ||
      (!keyed && p.per_run != null && knownUsd(p.per_run) !== usd) ||
      (p.per_generation != null && knownUsd(p.per_generation) !== usd) ||
      (p.unit != null && p.unit !== "USD/generation") ||
      (p.companion_artifacts_included != null && p.companion_artifacts_included !== true))
    throw new Unpriced("the catalog has no verified USD price for this multi-view input");
  return { usd, basis: `one 3D model from ${plan.sides.length + Number(plan.front)} views`, request: { ...MODEL3D_REQUEST, views: plan } };
}

/**
 * A model3d node at its default variant, switched to the input the run sends (an
 * image when one is wired and the model takes images, else text): a catalog that
 * keys its variants by input prices tripo3d/p1 from an image at image:standard,
 * not at its text default. A model billed per input megapixel is held at its
 * largest input size.
 */
function model3dPrice(n, entry, g, estimate, views) {
  const p = entry.pricing || {};
  if (views) return modelViewPrice(p, views, estimate);
  if (entry.id === T3) {
    // No arbitrary surcharges and no fallback to the default or highest row.
    assertKnownTerms(p, k => ["currency", "per_run", "per_run_by_variant", "default_variant"].includes(k));
    const opts = n.fields.modelOpts;
    const problem = t3Problem(opts, wiredInto(g, n.id, /^image$/));
    if (problem) throw new Unpriced("these Meshy T3 settings cannot be quoted", problem);
    if (!estimate.exact || estimate.items[0]?.basis !== "catalog" || t3Price(p, opts) !== estimate.usd)
      throw new Unpriced("the catalog has no verified USD price for these Meshy T3 settings");
    return { usd: estimate.usd, basis: t3Basis(opts), request: { ...MODEL3D_REQUEST, t3Options: opts } };
  }
  assertKnownTerms(p, (k) => MODEL3D_TERMS.has(k));
  const by = p.per_run_by_variant && typeof p.per_run_by_variant === "object" ? p.per_run_by_variant : {};
  if (p.per_run_is_minimum === true || p.per_started_input_megapixel != null) {
    const w = num(p.max_input_width), h = num(p.max_input_height), rate = num(p.per_started_input_megapixel);
    if (w == null || h == null || rate == null) throw new Unpriced("it bills by the size of its input image, and its catalog gives no largest size");
    const mp = Math.max(num(p.minimum_megapixels) ?? 0, Math.ceil((w * h) / (num(p.pixels_per_megapixel) || 1e6)));
    return { usd: Math.max(num(p.per_run) ?? 0, rate * mp), request: MODEL3D_REQUEST };
  }
  const variant = p.default_variant != null ? String(p.default_variant) : null;
  if (variant && MODEL3D_INPUT_RE.test(variant)) {
    const carries = effectiveWire(g);
    const image = g.links.some(l => l.to.node === n.id && l.to.port === "image" && carries(l));
    const input = image && model3dInputMods({ model3d: [entry] }, entry.id).image ? "image" : "text";
    const key = variant.replace(MODEL3D_INPUT_RE, `${input}:`);
    const v = Object.hasOwn(by, key) ? num(by[key]) : highest(Object.entries(by).filter(([k]) => k.startsWith(`${input}:`)).map(([, x]) => num(x)));
    if (v == null) throw new Unpriced(`its catalog lists no price for ${input} input`);
    return { usd: v, request: { ...MODEL3D_REQUEST, input } };
  }
  return { usd: highest([estimate.usd, variant != null ? num(by[variant]) : null]), request: MODEL3D_REQUEST };
}

/** The server's price for one paid node of the pricing copy, or { reason } when it is refused as unpriced. */
function serverPrice(n, kind, entry, g, estimate, catalogs, views) {
  try {
    if (patchlingChat(n.type)) return patchlingPrice(n, entry, g, catalogs);
    if (n.type === "llm") return llmPrice(n, entry, g);
    if (n.type === "vision") return visionPrice(n, entry, chatUsd);
    if (n.type === "inpaint") return inpaintPrice(n, entry);
    if (n.type === "vedit" || n.type === "videosound") return hostedVideoPrice(n, entry, g);
    if (RECORDING_TYPES.has(n.type)) return hostedAudioPrice(n, entry, g, catalogs);
    if (n.type === "decide") return decidePrice(n, entry, g);
    if (kind === "image") return imagePrice(n, entry, g);
    if (n.type === "lipsync") return avatarPrice(n, entry, g, catalogs);
    if (n.type === "tvideo" || n.type === "ivideo") return videoPrice(n, entry, g);
    if (n.type === "tts" || n.type === "music") return audioPrice(n, entry, g);
    if (kind === "model3d") return model3dPrice(n, entry, g, estimate, views);
  } catch (e) {
    if (e instanceof Unpriced) return { reason: e.message, ...(e.fix ? { fix: e.fix } : {}) };
    throw e;
  }
  return { reason: `a ${n.type} node is not priced on a paid server` };
}

/** Include the direct inputs the SDK needs to recognize this node's job. */
function nodeSlice(g, n, entry) {
  const linksIn = g.links.filter((l) => l.to.node === n.id);
  const nodes = [n];
  if (n.type === "lipsync") {
    // On models with a speaker pair the SDK checks the source behind each
    // voice, even in single mode. An empty optional upload is not a voice.
    // avatarPrice reserves the video alone. The outer loop prices each
    // upstream generation once, even for a recording wired to both ports.
    const pair = voicePairRow(entry);
    for (const wire of linksIn) {
      if (wire.to.port !== "audio" && !(pair && wire.to.port === "audio2")) continue;
      const src = g.nodes.find(s => s.id === wire.from.node);
      if (!src || nodes.some(other => other.id === src.id)) continue;
      if (src.type === "trim" || src.type === "extractaudio") {
        // LTX and P-Video need the cut length. Use the longest recording
        // the dispatch guard will allow when a cut can exceed the limit.
        const max = TALKING_AUDIO_LIMITS.get(n.fields?.model)?.max;
        nodes.push(max && num(src.fields?.length) > max ? { ...src, fields: { ...src.fields, length: max } } : src);
      } else if (pair) nodes.push(src);
    }
  }
  if (n.type === "cleanvoice") {
    const link = linksIn.find((l) => l.to.port === "audio" || l.to.port === "video");
    const src = link && g.nodes.find((x) => x.id === link.from.node);
    // The estimator reads only the source's fields.duration; as a "text" node it costs nothing itself.
    if (src && src.id !== n.id) nodes.push({ ...structuredClone(src), type: "text" });
  }
  return { nodes, links: linksIn };
}

/**
 * Itemized forecast for a materialized graph. Pure.
 * The graph is first bound (bindPaidGraph), then each paid node is priced alone
 * on the pricing copy (pricingCopy): the engine's estimator must be able to
 * price it, and a node type allowed on a paid server is then priced by this
 * server (serverPrice) at the tier its bound request carries, as an upper
 * bound. Chat steps are priced at their maxTokens and at the longest text that
 * can reach them. A node the server cannot bound, or whose catalog price is $0
 * (a router billed at the model it picks), is listed as unpriced.
 */
export function priceGraph(workflowGraph, catalogs, { inputs = {} } = {}) {
  const cats = catalogs || {};
  const bound = bindPaidGraph(workflowGraph, cats, inputs);
  const g = pricingCopy(bound.graph, inputs, cats);
  const training = hostedTrainingRefusal(g);
  const items = [], unpriced = [], requestLimits = [], lines = [];
  let estimatedCostUsd = 0;
  for (const n of g.nodes) {
    if (!isPaidNode(n) || invalidGameVoice(n)) continue;
    if ((n.type === "tts" || n.type === "model3d" || n.type === "animated" || paidFit(n.type) || n.type === "artdirector") && bound.refusals.some(r => r.nodeId === n.id && r.code === "BAD_FIELD")) continue;
    const kind = KIND_OF(n);
    const model = modelIdOf(n.fields && n.fields.model);
    const runs = model || (n.type === "model3d" ? "tripo3d/v2.5" : n.type === "cleanvoice" ? "elevenlabs/audio-isolation" : "");
    const entry = catalogEntry(cats, kind, runs);
    // The SDK throws for a bad target even without a catalog. Preserve the
    // per-node refusal for saved graphs that go straight to pricing.
    const e = invalidDirectorTarget(n) ? null : estimateGraphCost(nodeSlice(g, n, entry), cats);
    const incompatible = videoInputProblem(n.type, entry, cats);
    let reason = null, fix = null, catalogMissing = false, priced = null;
    if (incompatible) {
      reason = incompatible;
    } else if (!e) {
      reason = n.type === "artdirector" ? "the design target is unknown" : "the animation target is unknown";
      fix = n.type === "artdirector" ? "set fields.target to spellforge or livingworlds" : "set fields.target to animate2d, particlemorph or inktransition";
    // The generic SDK forecast cannot see uploaded durations through every
    // path or price a single isolated source-dependent model. These steps
    // use the full graph and a matching per-request guard instead.
    } else if (!entry || ((e.unpriced >= 1 || !(e.priced >= 1)) &&
        !RECORDING_TYPES.has(n.type) && n.type !== "vision" && n.type !== "inpaint")) {
      if (!Array.isArray(cats[kind])) { reason = `the ${kind} model catalog could not be loaded`; catalogMissing = true; }
      else if (!model && n.type !== "model3d" && n.type !== "cleanvoice") reason = "no model is set on this node";
      else if (model && !entry) reason = `model is missing from the NanoGPT ${kind} catalog`;
      else if (!entry) reason = `this node has no model set, and the default model "${runs}" is missing from the NanoGPT ${kind} catalog`;
      else reason = "the catalog lists a pricing shape the estimator does not recognise";
    } else {
      // Node types a paid server refuses keep the estimator's forecast (operator-installed graphs may hold them).
      priced = NODE_POLICY[n.type] && NODE_POLICY[n.type].allowed ? serverPrice(n, kind, entry || {}, g, e, cats, bound.viewPlans.get(n.id)) : { usd: e.usd };
      if (priced.reason) { reason = priced.reason; fix = priced.fix || null; }
      else if (!(Number.isFinite(priced.usd) && priced.usd > 0)) {
        reason = "its catalog price is $0, which for a router means it bills the price of the model it picks, unknown up front";
      }
    }
    // A caller's names and model ids are repeated in the answer (items, refusals, text): cut to a
    // readable length, so a long one cannot multiply the answer's size. A request limit keeps the
    // model it is matched against whole.
    const shown = { nodeId: typeof n.id === "string" ? clipName(n.id) : n.id, node: clipName(displayName(n)), type: n.type, model: model ? clipName(model) : "(default)" };
    if (reason) {
      unpriced.push({ ...shown, kind, reason, ...(fix ? { fix } : {}), ...(catalogMissing ? { catalogMissing } : {}) });
      continue;
    }
    const usd = priced.usd;
    const exact = !!e.exact && !patchlingChat(n.type) && !priced.variable;
    items.push({
      ...shown,
      basis: priced.basis || basisFor(n, n, entry || {}, g), usd, fixedPrice: exact,
    });
    // The same line in whole nano-dollars, under the node's own id. An image or video
    // tier is the exact price its request carries (the engine calls some catalog video
    // prices "varies", as they vary by tier), so it counts as fixed.
    lines.push({ nodeId: n.id, usdNano: ceilNanoUsd(usd), fixed: exact || (kind === "image" && !priced.variable) || n.type === "tvideo" || n.type === "ivideo" });
    estimatedCostUsd += usd;
    // What this node's requests may carry (a node type a paid server refuses has none: its requests are refused).
    for (const request of priced.requests || (priced.request ? [priced.request] : [])) {
      const { uses = 1, ...limit } = request;
      for (let i = 0; i < uses; i++) requestLimits.push({ nodeId: n.id, node: shown.node, model: runs, ...limit });
    }
  }
  const fixedPrice = items.length > 0 && items.every((i) => i.fixedPrice);
  const headroom = fixedPrice ? 1.25 : 2;
  const pricing = {
    estimatedCostUsd, fixedPrice, items, unpriced,
    ...(g.nodes.some(n => n.type === "compare" || (n.type === "decide" && n.fields.branch === true)) ? { conditional: true } : {}),
    /** Refusals found while binding (models priced only by a live quote). */
    refusals: [...bound.refusals, ...pictureRefusals(g, cats), ...(training ? [training] : [])],
    /** The graph to run: what was priced, with maxTokens and durations written in. */
    boundGraph: bound.graph,
    /** What each of its provider requests may carry, as priced (see guardPricedRequests). */
    requestLimits: training ? [] : requestLimits,
    serviceFeeRate: SERVICE_FEE_RATE,
    likelyChargeUsd: estimatedCostUsd * (1 + SERVICE_FEE_RATE),
    headroom,
    depositUsd: depositUsdFor(estimatedCostUsd, fixedPrice),
  };
  // A gate or a branch can skip a step, and a skipped step costs nothing.
  PRICED_LINES.set(pricing, { lines, skippable: g.nodes.some(n => n.type === "decide" || n.type === "compare") });
  return pricing;
}

/**
 * The priced lines of a pricing priceGraph returned: [{ nodeId, usdNano, fixed }]
 * for each priced paid node, in nano-USD (ceilNanoUsd), and whether a gate or
 * branch can skip a step. What an exact-1 sale's estimate is summed from
 * (src/sale/terms.mjs saleEstimate). Kept beside the pricing, not in it, so no
 * answer built from a pricing changes. null for any other object.
 */
export function pricedLines(pricing) {
  return (pricing && typeof pricing === "object" && PRICED_LINES.get(pricing)) || null;
}
const PRICED_LINES = new WeakMap();

/** Refusals that stop a quote: models priced only live, unpriced nodes, and a deposit above the server's maximum. */
export function refusalsForQuote(pricing, { maxDepositUsd = DEFAULT_LIMITS.maxDepositUsd } = {}) {
  const out = [...((pricing && pricing.refusals) || [])];
  for (const u of (pricing && pricing.unpriced) || []) {
    const missing = !!u.catalogMissing;
    const article = /^[aeiou]/i.test(u.kind) ? "an" : "a";
    const noModel = u.model === "(default)" && /no model is set/.test(u.reason);
    out.push({
      code: missing ? "CATALOG_UNAVAILABLE" : "UNPRICED_NODE", nodeId: u.nodeId, type: u.type, model: u.model,
      message: missing
        ? `node "${u.node}" (${u.type}) cannot be priced right now: ${u.reason}; try again in a minute`
        : noModel
          ? `node "${u.node}" (${u.type}) has no model set; set fields.model to ${article} ${u.kind} model listed by noodle_guide`
          : `node "${u.node}" (${u.type}) uses model "${u.model}", which this server cannot price: ${u.reason}; ${u.fix ? `${u.fix}, or pick` : "pick"} ${article} ${u.kind} model listed by noodle_guide`,
    });
  }
  if (pricing && pricing.depositUsd > maxDepositUsd) {
    out.push({
      code: "DEPOSIT_TOO_HIGH",
      message: `this workflow needs a $${exactUsd(pricing.depositUsd)} deposit; this server accepts at most $${exactUsd(maxDepositUsd)} — use cheaper models, fewer paid nodes or a lower maxTokens`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Paid runs: every provider request held to what was priced, as it is sent
// ---------------------------------------------------------------------------
//
// Some of what a request carries is only known at run time. The text an llm writes
// is priced at 4 bytes a token, but a tokenizer can put a whole line of dashes, or
// 128 spaces, in one or two tokens, and a model billed per character bills every one
// of them. So a paid run hands the engine a fetch (guardPricedRequests) that checks
// each provider request before it leaves the server, against the limits priceGraph
// priced for the graph that runs (pricing.requestLimits). These include the model,
// character and token allowances, image and sample counts, size and duration. A request that
// fits none of them is refused before it is sent, so nothing is billed for it, in
// either funding mode (an x402 invoice is only issued for a request that was sent).
// The run's catalog also gets the priced characters as each such model's limit
// (withPricedPromptCaps). The engine fits music to that cap. For speech,
// guardCostReports fits one paid request. Both report any trim.

import { currentProviderType } from "./provider-costs.mjs";
import { fittingRequests, transcriptionForm, unbilledPost } from "./hosted-request-guards.mjs";

/** Provider paths a priced request is sent to (the engine's NanoClient), and the endpoint each limit names. */
const BILLED_PATHS = [
  ["/api/v1/chat/completions", "chat"], ["/api/v1/decisions", "decide"], ["/v1/images/generations", "image"],
  ["/api/generate-video", "video"], ["/api/v1/audio/speech", "audio"], ["/api/v1/audio/transcriptions", "transcribe"],
];
/** Keys of an audio request that a per-character model does not bill as text: the model, the voice and the file format. */
const UNBILLED_AUDIO_KEYS = new Set(["model", "voice", "response_format", "output_format"]);
const MEASURE_UNIT = { tokens: "output tokens (max_tokens)", images: "images", seconds: "seconds", duration: "seconds", chars: "characters", bytes: "UTF-8 bytes" };

/** How much of a limit's measure a request body carries. Anything that cannot be read as such counts as too much. */
function requestSize(measure, body, { voiceSample, characterWeighting, promptChars } = {}) {
  const whole = (v, absent) => (v == null ? absent : Number.isSafeInteger(v) && v >= 1 ? v : Infinity);
  if (measure === "tokens") return whole(body.max_tokens, Infinity); // a request with no limit is unbounded
  if (measure === "images") return whole(body.n, 1);
  if (measure === "duration") return whole(body.duration, Infinity);
  if (measure === "seconds") {
    let s = 0;
    for (const v of [body.duration, body.seconds]) {
      if (v == null || v === "") continue;
      const x = parseFloat(v);
      s = Math.max(s, Number.isFinite(x) && x >= 0 ? x : Infinity);
    }
    return s;
  }
  if (measure === "bytes") {
    if (typeof body.input !== "string" || !body.input.trim() ||
        Object.entries(body).some(([k, v]) => k === "speed" ? !Number.isFinite(v)
          : !["model", "input", "voice", "response_format"].includes(k) || typeof v !== "string")) return Infinity;
    return Buffer.byteLength(body.input, "utf8");
  }
  if (measure === "chars") {
    let c = 0;
    const row = characterWeighting && { supported_parameters: { character_weighting: characterWeighting } };
    if (row && (!hanWeighted(row) || typeof body.input !== "string" || speechLength(body.input, row) > promptChars)) return Infinity;
    for (const [k, v] of Object.entries(body)) {
      if (k === voiceSample?.key || UNBILLED_AUDIO_KEYS.has(k) || v == null || typeof v === "number" || typeof v === "boolean") continue;
      c += speechLength(typeof v === "string" ? v : JSON.stringify(v) ?? "", row);
    }
    return c;
  }
  return 0;
}

const VOICE_FIELDS = ["audioDataUrl", "audioUrl", "audio", "left_audio", "right_audio"];
const voiceFields = body => VOICE_FIELDS.filter(k => Object.hasOwn(body, k));
const withoutVoice = (body, key) => JSON.stringify({ ...body, [key]: undefined });

// A duration in the JSON is not proof of a voice length. A paid cut must
// be the actual inline WAV the two audio cutters produce. A flat fee or a
// catalog maximum already covers the whole voice, even if sent as a link.
function avatarFits(limit, body, fields, resolveMedia) {
  const { voices, mode, value, minSeconds = 0 } = limit.avatar;
  if (fields.length !== voices.length || (mode && (body[mode] ?? null) !== value)) return false;
  if (limit.retry && withoutVoice(body, fields[0]) !== limit.retry.other) return false;
  if (voices.length === 2 ? fields[0] !== "left_audio" || fields[1] !== "right_audio" : fields[0].endsWith("_audio")) return false;
  if ((limit.resolution == null && body.resolution != null) || (limit.size == null && body.size != null)) return false;
  return fields.every((field, i) => {
    let sound = body[field];
    if (typeof sound !== "string" || !sound) return false;
    if (voices[i] == null) return true;
    // The two-voice job takes public links. Check the same immutable
    // recordings the server staged for this run, without fetching a URL.
    if (voices.length === 2 && /^https:\/\//i.test(sound)) sound = resolveMedia?.(sound);
    if (!/^data:audio\/wav;base64,/i.test(sound)) return false;
    try {
      const { bytes } = dataUrlBytes(sound);
      if (bytes.length < 44 || sniffMime(bytes) !== "audio/wav") return false;
      const wav = parseWav(bytes);
      return wav != null && wav.count > 0 && wav.count >= minSeconds * wav.sampleRate && wav.count <= voices[i] * wav.sampleRate;
    } catch { return false; }
  });
}

// SDK Avatar can trim once after a pre-submit audio-duration refusal.
// Inspect the original envelope before billedError removes job identifiers.
// An unfamiliar error, payment, redirect or ambiguous charge is never free.
function shorterVoice(limit, submitted, response, text, error) {
  if (!submitRefused(response) || !isPlainObject(error)) return null;
  for (const [key, value] of response.headers) {
    if (/^(x-cost|x-nano-cost)$/.test(key) && /^0(?:\.0+)?$/.test(value)) continue;
    if (/cost|pric|charg|bill|payment|x402|job|run-id|location|redirect/i.test(key)) return null;
  }
  if (Object.keys(error).some(k => !["error", "message", "detail", "title", "code", "cost"].includes(k))) return null;
  if (Object.hasOwn(error, "cost") && error.cost !== 0) return null;
  if (isPlainObject(error.error) && Object.keys(error.error).some(k => !["message", "code", "type", "param"].includes(k))) return null;
  const reason = apiMessage(text) ?? "";
  const cap = Number(/\bup to\s+(\d+(?:\.\d+)?)\s*seconds?\b/i.exec(reason)?.[1]);
  if (!(cap >= 1) || !/\baudio.{0,15}duration\b/i.test(reason) || /payment|charge|billed|job|refund/i.test(reason)) return null;
  const [key] = voiceFields(submitted);
  const voice = submitted[key];
  if (!/^data:audio\//i.test(voice)) return null; // a remote recording has no verified length
  try {
    const seconds = statedSeconds(dataUrlBytes(voice).bytes, { onlySound: true });
    if (!(seconds > cap)) return null;
  } catch { return null; }
  // The same request with a shorter WAV. Its duration must meet the new cap
  // as well as the original quote. Another refusal cannot restore this slot.
  return { ...limit, avatar: { ...limit.avatar, voices: [Math.min(limit.avatar.voices[0] ?? Infinity, cap)] },
    retry: { other: withoutVoice(submitted, key) } };
}

const PATCHLING_CHAT_FIELDS = new Set([
  "model", "messages", "temperature", "response_format", "reasoning_effort", "max_tokens", "stream", "stream_options",
]);

/** The SDK sends one user message to repair a broken hunk and a system +
 * user pair for every other Patchling call. Only a maker can send images.
 * A message shape outside that contract has no priced interpretation. */
function patchlingInputSize(limit, body) {
  if (Object.keys(body).some(key => !PATCHLING_CHAT_FIELDS.has(key))) return Infinity;
  const { messages } = body;
  const roles = limit.stage === "repair" ? ["user"] : ["system", "user"];
  if (!Array.isArray(messages) || messages.length !== roles.length) return Infinity;
  let bytes = 0;
  for (const [i, message] of messages.entries()) {
    if (message?.role !== roles[i]) return Infinity;
    const { content } = message;
    if (typeof content === "string") { bytes += textBytes(content); continue; }
    if (!Array.isArray(content) || !content.length) return Infinity;
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") bytes += textBytes(part.text);
      else if (!(limit.images && part?.type === "image_url" && typeof part.image_url?.url === "string"
        && /^data:image\/[\w.+-]+;base64,/i.test(part.image_url.url))) return Infinity;
      // Vision requests are priced at the model's entire context length.
    }
  }
  return bytes;
}

// These calls have no max_tokens in the SDK. Never infer an allowance
// for an unbounded ordinary llm request, or for an unbound maker build.
const needsOutputLimit = (l) => l.stage === "repair" || isDirector(l.stage) || l.type === "vision";

const PRICE_HEADERS = ["x-cost", "x-nano-cost", "x-nanogpt-pricing"];
/**
 * An error answer to a billed request, without its job id. nanoodle (from 0.17 on) reads a job id and a
 * price from it. The price stays: the provider says it billed the failed request, so the caller is
 * charged it (src/sale/meter.mjs reported). A job id alone is no evidence of a bill, and such a step
 * costs the caller nothing (provider_refused), so it is taken out. So is the price of a 402 answer,
 * which says what the request would cost, and one the provider says it refunded.
 */
async function billedError(response, inspect) {
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON: its headers may still name a price */ }
  inspect?.(text, body);
  const refunded = isPlainObject(body) && [body, body.error, body.metadata, body.x_nanogpt_pricing].some((part) => part?.refunded === true);
  const noBill = response.status === 402 || refunded;
  const named = isPlainObject(body) ? [...(noBill ? ["cost", "x_nanogpt_pricing", "metadata"] : []), "id", "runId"].filter((k) => Object.hasOwn(body, k)) : [];
  for (const k of named) delete body[k];
  const headers = new Headers(response.headers);
  for (const k of [...(noBill ? PRICE_HEADERS : []), "content-encoding", "content-length"]) headers.delete(k);
  return new Response(named.length ? JSON.stringify(body) : text, { status: response.status, statusText: response.statusText, headers });
}

/** A saved tool's fetch: its billed requests' error answers are read as a priced graph's are (billedError); nothing is limited. */
export function guardBilledErrors(fetch) {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (!(response?.status >= 400) || String(init?.method || input?.method || "GET").toUpperCase() !== "POST") return response;
    let path = "";
    try { path = new URL(String(input?.url ?? input)).pathname; } catch { /* not an absolute URL: not a provider request */ }
    return BILLED_PATHS.some(([p]) => path.endsWith(p)) || path.includes("/api/x402/complete/") ? billedError(response) : response;
  };
}

const overQuote = (message) => Object.assign(new Error(`${message}; it was not sent, so nothing was billed for it`), { code: "REQUEST_EXCEEDS_QUOTE" });

/**
 * A fetch for a paid run of the priced graph: it passes every request on to `fetch`, except
 * that a POST to a billed provider path must fit one of `limits` (pricing.requestLimits) not
 * already used: the same endpoint and model, and no more of the limit's measure than was
 * priced. The smallest limit that fits is used up; a request that fits none is refused
 * before it is sent (an Error with code REQUEST_EXCEEDS_QUOTE, which fails the node). A
 * request answered 402 keeps its limit for its x402 replay (the same body, stamped with
 * the settled payment id), which is the same billed request. So is one answered with a
 * redirect that keeps the method (307, 308): the engine asks for `redirect: "manual"` and
 * sends the same body to the new address itself, so its limit and its count are given back.
 *
 * An error answer is passed on with the price it states and without a job id (billedError).
 *
 * `sent` (optional, { count }) counts the billed requests that left: an exact-1 sale's
 * meter (src/sale/meter.mjs) reads it as evidence of which steps reached the provider.
 * The guard sets `sent.counting` so a count of 0 is known to mean none was sent.
 * resolveMedia is the current workflow's lookup of a staged URL's actual
 * bytes, used to verify the priced duration before a provider sees the link.
 */
export function guardPricedRequests(fetch, limits, { sent = null, resolveMedia } = {}) {
  limits = Array.isArray(limits) ? limits : [];
  if (sent) sent.counting = true;
  const open = limits.map((l) => ({ ...l }));
  const redirected = new WeakSet();
  const awaitingReplay = new Map(); // request body → limits held by its 402 answers, in order
  const take = (endpoint, model, body, nodeId, voices, fitting) => {
    let best = null, over = null, t3Mismatch = false, inputMismatch = false, settingsMismatch = false, voiceMismatch = false;
    for (const l of open) {
      if (l.endpoint !== endpoint || l.model !== model || (nodeId != null && String(l.nodeId) !== nodeId)) continue;
      if (!fitting.has(l)) { inputMismatch = true; continue; }
      // Ordinary video limits must never authorize a talking portrait on
      // the same model, including after its own limit has been used up.
      if (l.avatar ? !avatarFits(l, body, voices, resolveMedia) : voices.length) { voiceMismatch = true; continue; }
      if (l.stage && !(patchlingInputSize(l, body) <= l.inputBytes)) { inputMismatch = true; continue; }
      if ((l.samples && (body[l.samples.key] ?? null) !== l.samples.sent)
        || (l.size != null && String(body.size) !== l.size)
        || (l.resolution != null && String(body.resolution) !== l.resolution)) {
        settingsMismatch = true;
        continue;
      }
      if (l.t3Options && !t3Matches(body, l.t3Options)) { t3Mismatch = true; continue; }
      const size = needsOutputLimit(l) && !Object.hasOwn(body, "max_tokens") ? l.limit : requestSize(l.measure, body, l);
      const limit = l.measure ? l.limit : 0;
      if (size <= limit) {
        if (!best || limit < best.limit || (limit === best.limit && l.inputTokens < best.inputTokens)) best = l;
      }
      else if (!over || limit > over.limit) over = { ...l, size };
    }
    if (best) { open.splice(open.indexOf(best), 1); return best; }
    if (t3Mismatch) throw overQuote("the Meshy T3 settings differ from the quoted settings");
    if (over) throw overQuote(`this request to "${model}" carries ${over.size} ${MEASURE_UNIT[over.measure]}, more than the ${over.limit} this run was priced for`);
    if (voiceMismatch) throw overQuote(`the audio or avatar settings for "${model}" do not fit the quoted voice limits`);
    if (settingsMismatch) throw overQuote(`the sample count, size or resolution for "${model}" differs from its quote`);
    if (inputMismatch) throw overQuote(`the request for "${model}" does not fit the quoted input or media limits`);
    const again = limits.some((l) => l && l.endpoint === endpoint && l.model === model);
    throw overQuote(`this run was not priced for ${again ? "another" : "a"} ${endpoint} request to "${model}"`);
  };
  return async (input, init) => {
    init = init || {};
    const req = input && typeof input === "object" && !(input instanceof URL) ? input : null;
    const method = String((init && init.method) || (req && req.method) || "GET").toUpperCase();
    let path = "";
    try { path = new URL(String(req ? req.url : input)).pathname; } catch { /* not an absolute URL: not a provider request */ }
    const type = currentProviderType();
    if (type === "endpoint" && method === "POST") throw overQuote("a custom endpoint cannot submit a provider request");
    const billed = method === "POST" ? BILLED_PATHS.find(([p]) => path.endsWith(p)) : null;
    if (!billed) {
      // NanoClient submits jobs only on the listed routes. A redirect or
      // new SDK route must not turn a billed submit into an unchecked POST.
      if (method === "POST" && !unbilledPost(path, init.body)) {
        throw overQuote("this provider POST has no quoted endpoint");
      }
      return fetch(input, init);
    }
    preparePricedDispatch();
    // The SDK sends multipart only for transcription. Keep the measured
    // copy separate from the caller's mutable FormData across any awaits.
    init = { ...init };
    const form = billed[1] === "transcribe" && init.body instanceof FormData ? transcriptionForm(init.body) : null;
    let body = null;
    if (form) {
      body = form.body;
      init.body = form.copy;
    } else if (typeof init.body === "string") { try { body = JSON.parse(init.body); } catch { body = null; } }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw overQuote(`this run cannot read the ${billed[1]} request it was about to send`);
    const model = typeof body.model === "string" ? body.model : "";
    const headers = new Headers(init.headers || req?.headers);
    const replay = headers.has("x-x402-payment-id");
    // Fetch generates the multipart boundary for our copy of the form.
    if (headers.has("content-type") && (form || !/^application\/json(?:\s*;|$)/i.test(headers.get("content-type")))) {
      throw overQuote("the provider request has an unexpected content type");
    }
    // The SDK repeats its original body, before this wrapper adds max_tokens.
    // A different step must never receive an earlier step's reserved call.
    const original = form?.file ?? init.body;
    const held = replay && awaitingReplay.get(original);
    const voices = billed[1] === "video" ? voiceFields(body) : [];
    const nodeId = currentProviderStep();
    const eligible = l => l.endpoint === billed[1] && l.model === model && (nodeId == null || String(l.nodeId) === nodeId);
    const match = held ? held.findIndex(entry => eligible(entry.limit) && entry.fields === form?.fields) : -1;
    if (replay && match < 0) throw overQuote(`this run was not priced for another ${billed[1]} request to "${model}"`);
    const reserved = match >= 0 ? held.splice(match, 1)[0] : null;
    let limit = reserved?.limit;
    if (!limit) {
      const fitting = await fittingRequests(open.filter(eligible), body, { type, resolveMedia, signal: init.signal });
      if (billed[1] === "audio") await filterSpeechRequests(fitting, body, { type, resolveMedia, signal: init.signal });
      // Checking a recording can yield to another step. Claim the slot in
      // the live set only now, without an await between selection and use.
      limit = take(billed[1], model, body, nodeId, voices, fitting);
    }
    const inject = needsOutputLimit(limit) && !Object.hasOwn(body, "max_tokens");
    if (inject) body.max_tokens = limit.limit;
    if (inject || (!form && limit.type)) init.body = JSON.stringify(body);
    init.signal?.throwIfAborted();
    // Count at transport handoff, after hosted deadline checks. In-flight
    // failures still count. A redirect or refused challenge restores its slot.
    let uncount;
    const dispatched = () => {
      if (uncount) return uncount;
      if (sent) sent.count = (sent.count || 0) + 1;
      const remove = recordPricedRequest(limit);
      const undo = () => {
        if (uncount !== undo) return;
        uncount = null;
        if (sent) sent.count--;
        remove?.();
      };
      uncount = undo;
      return undo;
    };
    let response;
    try {
      response = await dispatchFetch(fetch, input, init, dispatched);
    } catch (error) {
      // The SDK records only the error code for settlement. Treat definite
      // backup refusals like other HTTP refusals, preserving uncertain charges.
      if (error?.code === "x402-backup" && error.backupChargePossible === false && Number.isInteger(error.status)) {
        throw Object.assign(new Error(error.message, { cause: error }), { code: "http", status: error.status });
      }
      throw error;
    }
    if (!replay && response && response.status === 402) {
      if (!awaitingReplay.has(original)) awaitingReplay.set(original, []);
      awaitingReplay.get(original).push({ limit, fields: form?.fields });
    } else if (response && (response.status === 307 || response.status === 308)) {
      redirected.add(limit);
      if (reserved) held.unshift(reserved); else open.push(limit);
      uncount?.();
    }
    if (!(response?.status >= 400)) return response;
    return billedError(response, (text, error) => {
      if (limit.avatar?.voices.length !== 1 || limit.retry || replay || redirected.has(limit)) return;
      // Without the SDK step scope the node must be unambiguous.
      if (nodeId == null && limits.filter(l => l.avatar && l.model === model).length !== 1) return;
      const retry = shorterVoice(limit, body, response, text, error);
      if (retry) {
        open.push(retry);
        uncount?.();
      }
    });
  };
}

/**
 * The run's catalog with each audio model's input cap lowered to the characters
 * or UTF-8 bytes its prompt was priced for (the largest when nodes share the model).
 * The SDK or guardCostReports trims a longer prompt to fit and reports it. A model
 * whose catalog entry has no supported_parameters is left alone (adding them would change
 * what the engine sends); guardPricedRequests still refuses its over-long requests. Pure.
 */
export function withPricedPromptCaps(catalogs, limits) {
  const caps = new Map();
  for (const l of Array.isArray(limits) ? limits : []) {
    if (l?.endpoint !== "audio") continue;
    const units = l.measure === "bytes" ? l.promptBytes : l.measure === "chars" ? l.promptChars : null;
    if (Number.isFinite(units) && units >= 1) {
      caps.set(l.model, Math.max(caps.get(l.model) ?? 0, Math.floor(units)));
    }
  }
  if (!caps.size || !catalogs || !Array.isArray(catalogs.audio)) return catalogs;
  return {
    ...catalogs,
    audio: catalogs.audio.map((m) => {
      const sp = m && m.supported_parameters;
      if (!m || !caps.has(String(m.id)) || !sp || typeof sp !== "object" || Array.isArray(sp)) return m;
      const key = utf8Speech(m) ? "max_input_bytes" : "max_chars";
      const listed = num(sp[key]), cap = caps.get(String(m.id));
      return listed != null && listed > 0 && listed <= cap ? m : { ...m, supported_parameters: { ...sp, [key]: cap } };
    }),
  };
}

// ---------------------------------------------------------------------------
// Formatting: the single source of the pricing vocabulary
// ---------------------------------------------------------------------------

/** Plain decimal string (never exponent notation), trailing zeros trimmed. */
function plainDecimal(x, decimals) {
  let s = Math.abs(x).toFixed(decimals);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  if (s === "") s = "0";
  return (x < 0 && s !== "0" ? "-" : "") + s;
}

/** Forecast USD: three significant digits below $1, cents at or above $1. */
export function estUsd(n) {
  const x = Number(n);
  if (!Number.isFinite(x) || x === 0) return "0";
  if (Math.abs(x) >= 1) return x.toFixed(2);
  const r = Number(Math.abs(x).toPrecision(3));
  if (r >= 1) return (Math.sign(x) * r).toFixed(2);
  const decimals = Math.min(100, Math.max(0, 2 - Math.floor(Math.log10(r))));
  return plainDecimal(Math.sign(x) * r, decimals);
}

/** Money USD: up to nine decimals, trailing zeros trimmed, never exponent notation. */
export function exactUsd(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return "0";
  return plainDecimal(x, 9);
}

const isMinimumDeposit = (p) => Math.ceil(p.likelyChargeUsd * p.headroom * 100) / 100 <= 0.01;

const MOST_YOU_PAY = "that is the most you can be charged, even if the run costs more, and the rest is refunded";

/**
 * The one sentence that says what the caller will most likely pay, that the
 * deposit is the cap, and that the rest comes back.
 * near.depositApprox: the NEAR deposit is a pre-quote figure (price_noodle);
 * the quote adds the unique dust.
 */
export function summarySentence(pricing, near = null) {
  const p = pricing;
  let tail;
  if (near && near.depositApprox) {
    tail = `You will send a deposit of about ${near.depositNear} NEAR (the quote adds up to 0.000999 NEAR so each amount is unique; that comes back with the refund); ${MOST_YOU_PAY} to your account as soon as the run finishes.`;
  } else if (near) {
    tail = `You send ${near.depositNear} NEAR as a deposit; ${MOST_YOU_PAY} to your account as soon as the run finishes.`;
  } else {
    tail = `The deposit is $${exactUsd(p.depositUsd)}; ${MOST_YOU_PAY} automatically as soon as the run finishes.`;
  }
  if (!(p.items && p.items.length) && !(p.unpriced && p.unpriced.length)) {
    return `This workflow calls no paid models, so you will most likely pay nothing. ${tail}`;
  }
  const nearPart = near ? ` (${near.likelyChargeNear} NEAR)` : "";
  return `You will most likely pay about $${estUsd(p.likelyChargeUsd)}${nearPart}: the estimated cost plus a 20% service fee. ${tail}`;
}

/** The one sentence that explains why the deposit is larger than the likely charge. */
export function depositWhySentence(pricing) {
  const dep = `$${exactUsd(pricing.depositUsd)}`;
  if (isMinimumDeposit(pricing)) {
    return `The deposit is the ${dep} minimum, because this workflow most likely costs less than that.`;
  }
  if (pricing.headroom === 1.25) {
    return `Every model here has a fixed price, so the deposit is the likely charge plus 25% headroom, rounded up to the next cent (${dep}).`;
  }
  return `Text, video and audio steps bill by what they actually produce, so the deposit holds twice the likely charge as headroom, rounded up to the next cent (${dep}); image prices are fixed.`;
}

const headroomStr = (h) => (h === 1.25 ? "1.25" : "2");
const REFUND_HOW = "returned automatically to the paying account after the run";

function structuredPricing(p, safety) {
  return {
    currency: "USD",
    estimatedCost: {
      usd: estUsd(p.estimatedCostUsd),
      fixedPrice: !!p.fixedPrice,
      items: (p.items || []).map((i) => ({
        nodeId: i.nodeId, node: i.node, type: i.type, model: i.model, basis: i.basis, usd: estUsd(i.usd), fixedPrice: !!i.fixedPrice,
      })),
    },
    serviceFee: { rate: String(SERVICE_FEE_RATE), appliesTo: "actual model cost", likelyUsd: estUsd(p.estimatedCostUsd * SERVICE_FEE_RATE) },
    likelyCharge: { usd: estUsd(p.likelyChargeUsd) },
    deposit: { usd: exactUsd(p.depositUsd), headroom: headroomStr(p.headroom), why: depositWhySentence(p) },
    refund: { likelyUsd: estUsd(Math.max(0, p.depositUsd - p.likelyChargeUsd)), how: REFUND_HOW },
    summary: null, // filled by the caller with or without NEAR figures
    safety: { ok: !!(safety && safety.ok), refusals: ((safety && safety.refusals) || []).map((r) => ({ ...r })) },
    unpriced: (p.unpriced || []).map((u) => ({ nodeId: u.nodeId, node: u.node, type: u.type, model: u.model, reason: u.reason })),
  };
}

/** Optional rate fields (src/near/rates.mjs) carried after nearUsd/source/at. */
export const RATE_EXTRA_KEYS = Object.freeze(["xnoUsd", "xnoSource", "xnoAt", "xnoPerNear", "nearPerXno", "spreadBps", "effectiveNearUsd"]);

/** The optional rate fields present on a rate object (none for a NEAR/USD-only rate). */
export function rateExtras(rate) {
  const out = {};
  if (rate && typeof rate === "object") for (const k of RATE_EXTRA_KEYS) if (k in rate) out[k] = rate[k];
  return out;
}

const bpsPct = (bps) => {
  const b = Math.trunc(Number(bps));
  const frac = String(b % 100).padStart(2, "0").replace(/0+$/, "");
  return frac ? `${Math.trunc(b / 100)}.${frac}` : `${Math.trunc(b / 100)}`;
};

/**
 * Display the quote margin without exposing the operator's other funding rates.
 */
export function rateExtrasText(x) {
  if (!x) return "";
  const parts = [];
  if (x.spreadBps) parts.push(`swap margin ${bpsPct(x.spreadBps)}%: NEAR amounts use 1 NEAR = $${x.effectiveNearUsd}`);
  return parts.map((p) => `; ${p}`).join("");
}

const itemLine = (i) => `- ${i.node} (${i.model}): $${estUsd(i.usd)} — ${i.basis}`;

/**
 * The figures of a price. `otherServer` names the server the fee, charge and
 * deposit lines describe when it is not the one answering (a free listener
 * shows what a NEAR-paid server would charge): those lines are then labelled
 * as its, here, rather than by matching the text afterwards, which a node
 * name could imitate.
 */
function pricingLines(p, near, { otherServer = null } = {}) {
  const lines = ["Estimated cost:"];
  if (p.items.length) for (const i of p.items) lines.push(itemLine(i));
  else lines.push("- no paid model steps");
  lines.push(`Total estimated cost: $${estUsd(p.estimatedCostUsd)}`);
  if (otherServer) lines.push(`${otherServer}:`);
  const most = otherServer ? "the most it can charge" : "the most you can be charged";
  lines.push(`Service fee: 20% of the actual model cost (likely $${estUsd(p.estimatedCostUsd * SERVICE_FEE_RATE)})`);
  lines.push(`Likely charge: $${estUsd(p.likelyChargeUsd)}${near ? ` (${near.likelyChargeNear} NEAR)` : ""} (estimated cost + 20% service fee)`);
  if (near && !near.depositApprox) {
    const dust = near.dustNear ? `: the $${exactUsd(p.depositUsd)} deposit plus ${near.dustNear} NEAR that makes the amount unique and comes back with the refund` : "";
    lines.push(`Deposit: ${near.depositNear} NEAR (about $${near.depositUsdSent} at the locked rate${dust}); ${most}`);
  } else if (near) {
    lines.push(`Deposit: $${exactUsd(p.depositUsd)} (about ${near.depositNear} NEAR before the quote's unique dust); ${most}`);
  } else {
    lines.push(`Deposit: $${exactUsd(p.depositUsd)}; ${most}`);
  }
  lines.push(`Refund: the deposit minus what is actually charged, returned automatically (likely $${estUsd(Math.max(0, p.depositUsd - p.likelyChargeUsd))}${near && !near.depositApprox && near.dustNear ? " plus the dust" : ""})`);
  if (near) lines.push(`Rate: 1 NEAR = $${near.nearUsd} (${near.rateSource}, ${near.rateAt})${rateExtrasText(near.rateExtras)}, ${near.depositApprox ? "locked when you ask for a quote" : "locked for this quote"}; network ${near.network}`);
  return lines;
}

/**
 * Text + structured pricing for price_noodle (and the pricing half of a quote).
 * near (optional, strings): { network, nearUsd, rateSource, rateAt, likelyChargeNear, depositNear,
 *   rateExtras? (XNO/USD, swap rate, margin; see rateExtras) }
 * otherServer (optional): the server the charge lines describe, when not this one (pricingLines).
 */
export function pricingVocabulary(pricing, { near = null, safety = { ok: true, refusals: [] }, otherServer = null } = {}) {
  const p = pricing;
  const summary = summarySentence(p, near);
  const sp = structuredPricing(p, safety);
  sp.summary = summary;
  const structured = { pricing: sp };
  if (near) {
    structured.near = {
      network: near.network,
      rate: { nearUsd: near.nearUsd, source: near.rateSource, at: near.rateAt, ...(near.rateExtras || {}) },
      likelyChargeNear: near.likelyChargeNear,
      depositNear: near.depositNear,
      ...(near.depositApprox ? { depositNearIsApproximate: true } : {}),
    };
  }
  const refusals = (safety && safety.refusals) || [];
  const lines = [];
  if (safety && safety.ok === false) {
    lines.push(`This workflow cannot run on this server as written: ${refusals.length} problem${refusals.length === 1 ? "" : "s"}, listed at the end. The figures below are what it would cost once fixed.`);
  }
  lines.push(summary, depositWhySentence(p), "", ...pricingLines(p, near, { otherServer }));
  if (p.conditional) lines.push("", "The estimate reserves for all branches. The run settles on observed charges from the selected paths.");
  if (refusals.length) {
    lines.push("", "Problems to fix before this can run:");
    for (const r of refusals) lines.push(`- ${r.message}`);
  }
  return { text: lines.join("\n"), structured };
}

/**
 * The payment-required answer.
 * payment (strings): { network, paymentId, payTo, amountYocto, amountNear, depositUsd, likelyChargeNear, rate:{nearUsd,source,at}, expiresAt }
 */
export function formatQuote({ pricing, payment, now = Date.now() }) {
  const pay = payment || {};
  if (pay.asset === "USDC") {
    const voc = pricingVocabulary(pricing);
    const next = pay.payUrl
      ? `Show ${pay.payUrl} and monitor ${pay.watchUrl}. When status is paid, repeat the original call with _payment_id: "${pay.paymentId}". Continue automatically; do not pay again.`
      : `Call ft_transfer on ${pay.tokenContract} with receiver_id ${pay.payTo}, amount "${pay.amountAtomic}" and an attached deposit of exactly one atomic network unit. Then resume the original call with _payment_id, _payment_tx and _payment_sender.`;
    return {
      text: [
        `PAYMENT REQUIRED (USDC, ${pay.network}) — deposit ${pay.amount} USDC to ${pay.payTo}.`,
        `The deposit is the most you can be charged. Pay actual model cost + 20% service fee; unused USDC returns to the paying account. A failed run refunds the whole deposit. ${LOST_FILE_TERMS}`,
        ...(pay.payUrl ? [`Pay in your wallet: ${pay.payUrl}`] : []), next,
        `Use the NEAR network. Token contract: ${pay.tokenContract}. Amount: ${pay.amountAtomic} integer units (${pay.amount} USDC, six decimals).`,
        `Quoted in USDC at 1 USD per USDC. Includes ${pay.dustAmount} USDC of unique refundable dust. Network gas is paid separately.`,
        `Quote expires ${pay.expiresAt}. The payment id is a secret; do not share it.`,
        "", ...pricingLines(pricing),
      ].join("\n"),
      structured: { pricing: voc.structured.pricing, payment: { rail: "near", status: "payment_required", ...pay, next } },
    };
  }
  const rate = pay.rate || {};
  const near = {
    network: pay.network, nearUsd: rate.nearUsd, rateSource: rate.source, rateAt: rate.at, rateExtras: rateExtras(rate),
    likelyChargeNear: pay.likelyChargeNear, depositNear: pay.amountNear,
    depositUsdSent: pay.depositUsdSent, dustNear: pay.dustNear,
  };
  const voc = pricingVocabulary(pricing, { near });
  const next = pay.payUrl
    ? `Show ${pay.payUrl} to the user and immediately open ${pay.watchUrl} to monitor payment. When it closes with status paid, call this tool with the original arguments plus _payment_id: "${pay.paymentId}". Paying authorizes the run; continue automatically. Agents with their own wallet can instead send the exact transfer and supply _payment_tx and _payment_sender.`
    : `Send exactly ${pay.amountNear} NEAR (${pay.amountYocto} yoctoNEAR) to ${pay.payTo} on ${pay.network} in ONE transfer, then call this tool again with the same arguments plus _payment_id, _payment_tx and _payment_sender.`;
  const left = Date.parse(pay.expiresAt) - now;
  const mins = Number.isFinite(left) && left > 0 ? Math.max(1, Math.round(left / 60000)) : 30;
  const lines = [
    `PAYMENT REQUIRED (NEAR ${pay.network}) — ${summarySentence(pricing, near)}`,
    "",
    ...(pay.payUrl ? [
      `Pay in your wallet: ${pay.payUrl}`,
      `The page sends exactly ${pay.amountNear} NEAR to ${pay.payTo} on ${pay.network}. Your agent monitors payment and resumes automatically with _payment_id: "${pay.paymentId}".`,
    ] : [
      `Send exactly ${pay.amountNear} NEAR (${pay.amountYocto} yoctoNEAR) to ${pay.payTo} on ${pay.network}: one transfer, no other actions.`,
      `Then call this tool again with the same arguments plus _payment_id: "${pay.paymentId}", _payment_tx: <your transaction hash> and _payment_sender: <the account you paid from>.`,
    ]),
    `The payment id is a secret; do not share it. The quote expires in about ${mins} minute${mins === 1 ? "" : "s"} (${pay.expiresAt}).`,
    `If the run fails, the whole deposit is refunded. ${LOST_FILE_TERMS}`,
    ...(pay.payUrl ? ["", next] : []),
    "",
    depositWhySentence(pricing),
    "",
    ...pricingLines(pricing, near),
  ];
  return {
    text: lines.join("\n"),
    structured: { pricing: voc.structured.pricing, payment: { rail: "near", status: "payment_required", ...pay, next } },
  };
}

function refundStatusText(refund, paymentId) {
  const r = refund || {};
  const link = r.explorerUrl ? `, ${r.explorerUrl}` : "";
  switch (r.status) {
    case "sent": return `sent (tx ${r.txHash}${link})`;
    case "pending": return `pending, queued for retry${r.txHash ? ` (tx ${r.txHash}${link})` : ""}`;
    case "none": return r.asset === "USDC" ? "none (nothing to return)" : "none (nothing to return, or below the 0.00001 NEAR minimum refund)";
    case "failed_permanent": return `could not be sent; contact the operator with payment id ${paymentId}`;
    default: return String(r.status || "unknown");
  }
}

/**
 * A NEAR amount for reading: at most six decimals, marked "≈" when rounded.
 * The exact yocto amount stays in the structured receipt.
 */
export function shortNear(near) {
  const s = String(near ?? "0");
  const m = /^(\d+)\.(\d+)$/.exec(s);
  if (!m || m[2].length <= 6) return s;
  let r = Number(s).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  if (r === "0") r = "0.000001";
  return `≈${r}`;
}

/** Receipt text + the receipt object, for every outcome. */
/**
 * Exact-1 (src/sale/meter.mjs basis "b"): steps with at least one missing
 * price. A sentence that follows the charge, or "" when there are none.
 */
export function boundStepsWords(cost) {
  if (cost.billedAs !== "metered" || cost.exact !== false) return "";
  const steps = Array.isArray(cost.bound) ? cost.bound : [];
  if (!steps.length) return " The provider did not report every price, so the run is charged at our estimate, the most its models can cost.";
  const label = (st) => (st.name ? `"${clipName(st.name)}" (step ${clipName(st.nodeId)})` : `step ${clipName(st.nodeId)}`);
  const words = (st) => (st.failed ? ", though the step failed after its request was sent" : "");
  // A maker may finish even when only some of its requests stated a price.
  const none = (list) => (list.some((st) => st.failed || st.partial) ? "no full price" : "no price");
  const say = (list, basis) => (!list.length ? "" : list.length === 1
    ? ` The provider reported ${none(list)} for ${label(list[0])}, so it is charged at ${basis}, $${list[0].usd}${words(list[0])}.`
    : ` The provider reported ${none(list)} for ${list.length} steps, so each is charged at ${basis}: ${list.map((st) => `${label(st)}, $${st.usd}${words(st)}`).join("; ")}.`);
  return [OUR_ESTIMATE, OUR_INVOICE, PARTIAL_ESTIMATE, PARTIAL_INVOICE]
    .map(basis => say(steps.filter(st => boundBasis(st) === basis), basis)).join("");
}

/** What a step with no reported price is charged, never said to be the provider's price. */
export const OUR_ESTIMATE = "our own estimate, the most it can cost";
export const OUR_INVOICE = "what this server paid the provider for its request in advance";
const PARTIAL_ESTIMATE = "the reported prices plus our estimate for the remaining requests";
const PARTIAL_INVOICE = "the reported prices plus what this server paid in advance for the remaining requests";
export const boundBasis = st => st.partial ? (st.invoiced ? PARTIAL_INVOICE : PARTIAL_ESTIMATE) : (st.invoiced ? OUR_INVOICE : OUR_ESTIMATE);

/**
 * A finished run's steps that the provider billed and that then failed, so the run went on without
 * them (cost.failed): part of the model cost though they gave nothing. "" when there are none.
 */
export function failedStepsWords(cost) {
  const steps = Array.isArray(cost?.failed) ? cost.failed : [];
  if (!steps.length) return "";
  const label = (st) => (st.name ? `"${clipName(st.name)}" (step ${clipName(st.nodeId)})` : `step ${clipName(st.nodeId)}`);
  return ` The model cost includes ${steps.map((st) => `$${st.usd} for ${label(st)}`).join(", ")}: the provider billed ${steps.length === 1 ? "it, but the step" : "them, but the steps"} failed and gave no result.`;
}

/** At most this many outputs are named in a receipt; the rest are counted. */
const NAMED_OUTPUTS = 10;

/**
 * A failed_partial receipt of a workflow whose recipe is not the caller's (a
 * creator-hosted workflow, an operator's saved tool; settlement.deliver
 * "sinks"): it returned only its finished outputs, named here as the gate
 * named them (src/near-gate.mjs partialView), and kept its other steps
 * private. "" for a caller's own graph, which returns every finished step.
 */
function sinksReturnedWords(settlement) {
  if (settlement?.deliver !== "sinks") return "";
  const labels = (Array.isArray(settlement.partial?.outputs) ? settlement.partial.outputs : [])
    .map((o) => o?.label).filter((l) => typeof l === "string" && l !== "");
  const shown = labels.slice(0, NAMED_OUTPUTS).join(", ") + (labels.length > NAMED_OUTPUTS ? `, and ${labels.length - NAMED_OUTPUTS} more` : "");
  if (!labels.length && settlement.partial?.count === 0) return " None of this workflow's finished outputs came back; its steps stay private.";
  return ` You received this workflow's finished outputs${shown ? ` (${shown})` : ""}; its other steps stay private.`;
}

export function formatReceipt(receipt) {
  const r = receipt || {};
  const dep = r.deposit || {}, ref = r.refund || {}, ch = r.charged || {}, cost = r.actualCost || {}, rate = r.rate || {};
  // Exact-1 (src/sale/terms.mjs) calls its cap the most the quote allows; it holds no deposit above it.
  const capName = r.terms === "exact-1" ? "the most this quote allows" : "the deposit";
  // A failed_partial answer says what each step costs and why just before this receipt
  // (src/sale/words.mjs partialStepsWords), steps charged at their most included: said once.
  const partialBound = r.settlement?.kind === "failed_partial" ? "" : boundStepsWords(cost);
  if (r.asset === "USDC") {
    const billed = cost.billedAs === "estimate"
      ? `The provider reported ${knownUsd(cost.reportedUsd) != null ? `only $${cost.reportedUsd}` : "no cost"}, so the estimated model cost $${cost.usd} is billed`
      : `Model cost $${cost.usd}`;
    // The cost rounds up to a whole micro-USDC and the fee down (src/near/amount.mjs settleYocto).
    const charge = cost.usd == null ? "No model cost was reported, so nothing was charged."
      : r.feeWaived ? `${billed}; charged ${ch.amount} USDC with no service fee, the cost rounded up to whole micro-USDC${ch.capped ? `, capped at ${capName}` : ""}. ${feeWaivedWords(r.feeWaived)}${failedStepsWords(cost)}${boundStepsWords(cost)}`
      : `${billed}; charged ${ch.amount} USDC including the 20% service fee, the cost rounded up and the fee rounded down to whole micro-USDC` +
        `${ch.capped ? `, capped at ${capName} ($${(r.serviceFee || {}).usd ?? "0"} of service fee collected)` : ""}.${boundStepsWords(cost)}`;
    // Exact-1, failed after billable steps ran: their model cost was charged, with no fee.
    const partial = `The run failed after some steps ran. Charged ${ch.amount} USDC: the model cost of the steps that ran ($${cost.usd}), rounded up to whole micro-USDC, with no service fee` +
      `${ch.capped ? `, capped at ${capName}` : ""}${ch.unsentRefund ? `, including ${ch.unsentRefund.amount} USDC of change too small to send` : ""}.${partialBound}${sinksReturnedWords(r.settlement)}`;
    const outcome = r.outcome === "succeeded" ? charge : r.outcome === "failed_partial" ? partial
      : `The workflow did not run successfully. Nothing was charged; ${r.terms === "exact-1" ? "everything you sent" : "the whole received deposit"} is refunded.`;
    return { text: [
      `Paid ${dep.amount} USDC on ${r.network} (tx ${dep.txHash}${dep.explorerUrl ? ", " + dep.explorerUrl : ""}). ${outcome}`,
      `Refund ${ref.amount} USDC to ${ref.to}: ${refundStatusText(ref, r.paymentId)}.`,
      `Token: ${r.tokenContract}. Quote denomination: 1 USD per USDC; network gas is separate.`,
      ...legLines(r.legs || [], r.paymentId),
    ].join("\n"), structured: { receipt: r } };
  }
  // An exact-1 quote never calls the payment a deposit: it is what was sent, and what is not charged comes back.
  const exactTerms = r.terms === "exact-1";
  const paid = `Paid ${shortNear(dep.near)} NEAR${exactTerms ? "" : " deposit"} (tx ${dep.txHash}${dep.explorerUrl ? `, ${dep.explorerUrl}` : ""}).`;
  const wholeBack = exactTerms ? "everything you sent is refunded" : "the whole deposit is refunded";
  const refundLine = `Refund ${shortNear(ref.near)} NEAR to ${ref.to}: ${refundStatusText(ref, r.paymentId)}.`;
  // A record whose locked rate cannot be read has a receipt in NEAR alone (src/near-gate.mjs receiptFor).
  const rateLine = r.rate
    ? `Rate ${rate.nearUsd} USD/NEAR (${rate.source}, ${rate.at})${rateExtrasText(rateExtras(rate))}, locked when quoted.`
    : "This quote's stored rate could not be read, so this receipt has no dollar figures.";
  const costKnown = knownUsd(cost.usd) != null;
  let body;
  switch (r.outcome) {
    case "succeeded":
      if (!costKnown) {
        body = `${paid} The model reported no cost for this run, so nothing was charged (${shortNear(ch.near ?? "0")} NEAR). ${refundLine}`;
      } else {
        // Every figure here is money that moved: a capped charge is not cost + 20%,
        // and change below the minimum refund is named, not hidden in the total.
        const estimate = cost.billedAs === "estimate";
        const rep = knownUsd(cost.reportedUsd) != null ? `only $${cost.reportedUsd}` : "no cost";
        // A metered cost with steps charged at their line is not all the provider's own figure.
        const bounded = cost.billedAs === "metered" && cost.exact === false;
        const what = estimate ? `The provider reported ${rep} for this run, so you are charged the estimated cost $${cost.usd}`
          : `${bounded ? "Model cost" : "Actual model cost"} $${cost.usd}`;
        const amount = `$${ch.usd} (${shortNear(ch.near)} NEAR)${estimate ? "" : " charged"}`;
        const fee = `$${(r.serviceFee || {}).usd ?? "0"}`;
        const unsent = ch.unsentRefund ? `$${ch.unsentRefund.usd}` : null;
        const belowMinimum = "change below the 0.00001 NEAR minimum refund (not sent)";
        let charge;
        if (r.feeWaived) {
          charge = ` with no service fee${ch.capped ? `, capped at ${capName}` : ""}${unsent ? `, plus ${unsent} of ${belowMinimum}` : ""}: ${amount}. ${feeWaivedWords(r.feeWaived)}`;
        } else if (ch.capped) {
          charge = `${estimate ? ` + 20% service fee, capped at ${capName}` : ` + 20% service fee is more than ${capName}, so the charge is capped at ${capName}`}: ` +
            `${amount}, of which ${fee} is service fee${unsent ? ` and ${unsent} is ${belowMinimum}` : ""}.`;
        } else if (unsent) {
          charge = ` + 20% service fee ${fee}, plus ${unsent} of ${belowMinimum}: ${amount}.`;
        } else {
          charge = ` + 20% service fee = ${amount}.`;
        }
        const pct = rate.spreadBps ? `${bpsPct(rate.spreadBps)}% ` : "";
        const margin = ch.marketUsd != null
          ? ` NEAR amounts include the ${pct}swap margin, so the NEAR charged is worth $${ch.marketUsd} at the market rate of 1 NEAR = $${rate.nearUsd}.` : "";
        body = `${paid} ${what}${charge}${margin}${failedStepsWords(cost)}${boundStepsWords(cost)} ${refundLine}`;
      }
      break;
    case "run_failed":
      body = `${paid} The run failed, so nothing was charged and ${wholeBack}. ${refundLine}`;
      break;
    case "failed_partial": {
      // Exact-1, failed after billable steps ran (design D3): their model cost, no fee, never above the cap.
      const unsent = ch.unsentRefund ? `, plus $${ch.unsentRefund.usd} of change below the 0.00001 NEAR minimum refund (not sent)` : "";
      const pct = rate.spreadBps ? `${bpsPct(rate.spreadBps)}% ` : "";
      const margin = ch.marketUsd != null
        ? ` NEAR amounts include the ${pct}swap margin, so the NEAR charged is worth $${ch.marketUsd} at the market rate of 1 NEAR = $${rate.nearUsd}.` : "";
      body = `${paid} The run failed after some steps ran: charged ${ch.usd != null ? `$${ch.usd} ` : ""}(${shortNear(ch.near)} NEAR), ` +
        `the model cost of the steps that ran${cost.usd != null ? ` ($${cost.usd})` : ""} with no service fee${ch.capped ? `, capped at ${capName}` : ""}${unsent}.` +
        `${margin}${partialBound}${sinksReturnedWords(r.settlement)} ${refundLine}`;
      break;
    }
    case "interrupted":
      body = `${paid} The server restarted during the run, so nothing was charged and ${wholeBack}. The run was not repeated. ${refundLine}`;
      break;
    case "wrong_amount":
      body = `Received ${shortNear(dep.near)} NEAR (tx ${dep.txHash}), which is not the quoted amount, so nothing ran and nothing was charged. Everything you sent is refunded. ${refundLine} Ask for a new quote and send its exact amount.`;
      break;
    case "late_payment":
      body = `Received ${shortNear(dep.near)} NEAR (tx ${dep.txHash}) after the quote expired, so nothing ran and nothing was charged. Everything you sent is refunded. ${refundLine} Ask for a new quote.`;
      break;
    default:
      body = `${paid} Outcome: ${r.outcome}. Charged ${shortNear(ch.near ?? "0")} NEAR. ${refundLine}`;
  }
  const legs = Array.isArray(r.legs) ? legLines(r.legs, r.paymentId) : [];
  return { text: [`${body} ${rateLine}`, ...legs].join("\n"), structured: { receipt: r } };
}

/** Why Leg 2 is a lower bound (the NEAR gate's model leg lowerBoundWhy; unpriced when it gives none). */
const LOWER_BOUND_WHY = {
  unpriced: "some calls reported no price",
  // Exact-1, through an API key: a step the provider failed with a server error may have been billed.
  failed_at_provider: "a step that failed at the provider may have been billed",
  unpriced_and_failed_at_provider: "some calls reported no price and a step that failed at the provider may have been billed",
};

/** The receipt's three money legs as three short lines (r.legs from the NEAR gate). */
function legLines(legs, paymentId) {
  const [caller, model, refund, author] = legs;
  const out = [];
  if (caller) {
    out.push(caller.status === "final"
      ? `Leg 1, caller payment: ${shortNear(caller.amount)} ${caller.asset || "NEAR"}, tx ${caller.txHash}, final.`
      : `Leg 1, caller payment: none.`);
  }
  if (model) {
    let t;
    if (model.status === "none") t = "none (nothing ran)";
    else if (model.status === "unknown") t = `unknown (${model.basis})`;
    else {
      // What the provider reported, never the estimate a run may be billed at.
      const paidBy = model.fundedBy === "wallet" ? "paid from the operator's wallet" : model.basis;
      t = model.lowerBound ? `at least $${model.usd} (${paidBy}; a lower bound, as ${LOWER_BOUND_WHY[model.lowerBoundWhy] ?? LOWER_BOUND_WHY.unpriced})` : `$${model.usd} (${paidBy})`;
    }
    out.push(`Leg 2, model payment to NanoGPT: ${t}.`);
  }
  if (refund) {
    out.push(`Leg 3, refund: ${shortNear(refund.amount)} ${refund.asset || "NEAR"}, ${refundStatusText(refund, paymentId)}.`);
  }
  if (author) out.push(`Leg 4, workflow author: payout ${author.status} (see the structured receipt for payout details).`);
  return out;
}

// ---------------------------------------------------------------------------
// Authoring guide
// ---------------------------------------------------------------------------

const KEY_FIELDS = {
  ...Object.fromEntries(Object.keys(MAKER).map(type => [type, ["model", "prompt", "rounds", "reasoningEffort", "maxTokens"]])),
  skeleton: ["model", "prompt", "reasoningEffort", "maxTokens"],
  facerig: ["model", "prompt", "reasoningEffort", "maxTokens"],
  animated: ["model", "prompt", "clip", "duration", "loop", "rounds", "reasoningEffort", "maxTokens"],
  motiondirector: ["model", "prompt", "target", "plan", "maxTokens"],
  artdirector: ["model", "prompt", "target", "plan", "maxTokens"],
  llm: ["model", "system", "prompt", "maxTokens"],
  decide: ["model", "mode", "question", "options", "levels"],
  image: ["model", "prompt", "size", "variations"], edit: ["model", "prompt", "size", "variations"],
  tvideo: ["model", "prompt", "duration", "resolution", "aspect"], ivideo: ["model", "prompt", "duration", "resolution", "aspect"],
  music: ["model", "prompt", "duration"], tts: ["model", "prompt", "voice", "language", "speed", "instructions", "response_format"],
  model3d: ["model", "prompt", "modelOpts"],
};

/**
 * Media ports and fields for the guide. Read text ports from the hosted
 * wiring policy so the guide cannot advertise a setting the server rejects.
 */
const makerFields = (type) => {
  const { maxRounds, rounds, output } = MAKER[type];
  return `model (chat), rounds (0 to ${maxRounds}, default ${rounds}), reasoningEffort, maxTokens (per main call, default ${output})`;
};
const GUIDE_PORTS = {
  game: { media: "game (change another Game), image, image2, ... (art), mesh, mesh2, ... (GLB), audio, vid1, vid2, ... (videos)", fields: makerFields("game") + " Connect collisionnet.network to collision, effectsnet.network to effects or steeringnet.network to steering. For local dialogue connect voicenet.network to game.voice. Use any combination. Describe the lines and triggers in prompt. Ask for a different reading with say(line, { take: 2 })." },
  draw2d: { media: "drawing (change the image output of Draw 2D), image, image2, ... (references)", fields: makerFields("draw2d") },
  build3d: { media: "mesh (GLB to build on), image, image2, ... (references)", fields: makerFields("build3d") },
  circuit: { media: "image, image2, ... (references)",
    fields: makerFields("circuit") + ". Describe the board in prompt. Wire circuit.circuit to circuit to change a board. A change uses at least one edit even at rounds=0." },
  case: { media: "mesh (optional circuit.model), image, image2, ... (references)",
    fields: makerFields("case") + ". Describe the enclosure in prompt. Connect circuit.circuit to circuit. Optionally connect the same board's model to mesh." },
  program: { media: "image, image2, ... (references)",
    fields: makerFields("program") + ". Describe what the board should do in prompt. Connect circuit.circuit to circuit. The board needs a module with wired digital pins. Read the report before using code.py." },
  skeleton: { media: "mesh (one unrigged standing humanoid GLB from mupload.model or build3d.model)",
    fields: "model (chat), prompt (optional fitting notes), reasoningEffort, maxTokens. One placement edit. Only a vision model gets the four views. Inspect the joints on sheet before reusing model in Moveset." },
  facerig: { media: "mesh (one GLB from mupload.model or build3d.model)",
    fields: "model (chat model), prompt (optional placement notes), reasoningEffort, maxTokens. A vision model also sees four rendered views. One edit with no retries. Reuse the model output for additional lines." },
  animated: { media: "mesh (one required GLB from build3d.model, model3d.model, mupload.model or animated.model), image, image2, ... (pose references)",
    fields: `${makerFields("animated")}, clip (name, default Motion), duration (0.25 to 30 seconds, default 2), loop (default true). Describe the movement in prompt. Set loop=false to hold the last pose. Keeps existing clips. Only a rejected edit can request a correction on the same model. Set rounds=0 for one call.` },
  artdirector: { fields: [
    `model (chat), prompt, target, optional plan, maxTokens (default ${outputDefault("artdirector")}).`,
    "Set target directly to spellforge (default) or livingworlds. The prompt describes the change. Supply a starting JSON plan to preserve existing settings.",
    "Art Director makes one text-only Patchling edit. Connect artdirector.plan to plan on the matching asset or another Art Director with the same target. Send a palette picture directly to the asset.",
  ].join(" ") },
  motiondirector: { fields: [
    `model (chat), prompt, target, optional plan, maxTokens (default ${outputDefault("motiondirector")}).`,
    "Set target directly to animate2d, particlemorph or inktransition. Omit target for Animate 2D. Null and blank targets are invalid. Each takes a JSON plan. Only animate2d also accepts a path name.",
    "Connect motiondirector.text to plan on animate2d, on transitionimage with effect matching the target, or on another Motion Director with the same target. This output is a complete JSON plan. Controls such as path, size, travel and fit each take a single value. Render in the same hosted workflow or return the plan as text.",
  ].join(" ") },
  llm: { media: "img1, img2, ... (images, for a model that can see them)", fields: `model (a chat model), maxTokens (output limit; default ${DEFAULT_CHAT_OUTPUT_TOKENS})` },
  decide: { media: "img1, img2, ... (candidate images)", fields: "model (a decision model), mode (pick, choose, score or yesno), question, options (choose), levels (score)" },
  image: { fields: "model (an image model), size, variations" },
  edit: { media: "image, image2, ... (source images)", fields: "model (an image model), size, variations" },
  tvideo: { media: "ref1, ref2, ... (reference images)", fields: "model (a video model), duration (seconds; default: the model's), resolution, aspect" },
  ivideo: { media: "image (first frame), endframe (last frame)", fields: "model (a video model), duration (seconds; default: the model's), resolution, aspect" },
  music: { fields: "model (an audio model), duration (seconds)" },
  tts: { media: "audio (one voice sample on compatible models)", fields: [
    "Set model and prompt. Optional settings include voice, language, speed, instructions and response_format. Formats, speed ranges and instruction limits depend on the model.",
    "For a model listed with voiceSample, wire aupload.audio or trim.audio into tts.audio. The recording replaces voice.",
    "Use voxtral-mini-tts-3-0 for an optional inline sample of up to 30 seconds. F5 requires a sample. Both HeyGen voices accept an optional sample.",
    "F5 and HeyGen use a temporary public HTTPS link. Check the model listing and price_noodle before running.",
  ].join(" ") },
  lipsync: { media: "audio, image (portrait if required), audio2 (second speaker if supported)", fields: [
    "Choose an avatar video model. Lip sync is a paid model step. For example, wire tts.audio to trim.audio, set trim.fields.length to 3 seconds, then wire trim.audio to lipsync.audio.",
    "For per-second prices, give each trim or extractaudio a fixed positive length unless the catalog caps billable seconds. A flat clip price also works. Use audio2 only for a two-speaker model. Wire an upstream picture to image if the model needs a portrait.",
  ].join(" ") },
  model3d: {
    inputs: ["image", "image2", "model"], media: "model, image, image2, ...",
    fields: [
      `Choose a 3D model in fields.model (default ${MODEL3D_IMAGE_DEFAULT}).`,
      "For a mesh processor, connect mupload.model, build3d.model or model3d.model to model. Processors that read a GLB from a link need a public HTTPS server origin.",
      "For multiple views of one object, supply one picture per input starting at image, then image2 and so on. All views must be available on the same run. Use default settings. Follow the model's view order and check the price with price_noodle.",
      `Only ${T3} accepts modelOpts. Allowed options include ${t3Fields}. Use boolean switches. target_formats must include glb. Example settings are {"topology":"quad","target_polycount":7500,"texture_resolution":"4k","enable_pbr":true}.`,
    ].join(" "),
  },
};

// Some editor settings (for example local paths and endpoint credentials)
// aren't valid on the hosted service. Project only the supported fields.
const HOSTED_GUIDE = {
  collisionnet: gameRecipe("collision", "rubber, stone or gel to change how two bodies rebound"),
  effectsnet: gameRecipe("effects", "sparks, dust or bloom for a burst on impact or pickup"),
  steeringnet: gameRecipe("steering", "seek, orbit or evade to move a character relative to a target"),
  voicenet: {
    keyFields: voiceNetworkFields,
    fields: "Connect the network output to game.voice for local English speech. No mesh or audio required. Set delivery to natural, upbeat or gentle and pace to 75–125 percent. Optional pronunciations takes up to eight lines like Nyx = nicks. "
      + 'Set speaker to bright, warm, clear or deep. Use cast to assign up to four characters, one per line, like Pip = bright and Sol = deep. Ask Game to create const pip = kitNetwork.voice("Pip") once. '
      + 'Use pip.prepare(line, { take: 2 }) during setup and pip.say(line, { take: 2 }) on a tap or key press. Choose take 1 to 4 per line, default 1. The same take repeats the reading.',
  },
  text: {
    keyFields: ["text"],
    fields: "Set text to the words to return, or leave it empty to make it a caller input named after the node.",
  },
  choice: {
    keyFields: ["options", "selected"],
    fields: "Set options to one choice per line. The text output returns selected if it matches a choice, otherwise the first choice.",
  },
  join: {
    keyFields: ["sep"],
    fields: "Wire text to a and b. Set sep to the separator between them. The default is a space.",
  },
  comment: {
    keyFields: ["text"],
    fields: "Set text to a note for readers of the graph. A comment has no output and needs another step to run.",
  },
  upload: {
    keyFields: ["image", "url"],
    fields: "Supply a raster image in image, or a public HTTPS link in url. Wire upload.image to an image input such as resize.image.",
  },
  aupload: {
    keyFields: ["audio", "url"],
    fields: "Supply an audio file in audio, or a public HTTPS link in url. For a bounded speech clip, wire aupload.audio to trim.audio and set trim.fields.length in seconds.",
  },
  vupload: {
    keyFields: ["video", "url"],
    fields: "Supply a video file in video, or a public HTTPS link in url. Wire vupload.video to trimvideo.video to select a clip.",
  },
  mupload: {
    keyFields: ["model", "url"],
    fields: "Supply a self-contained GLB in model, or a public HTTPS link in url. Wire mupload.model to a processor at model3d.model, to render3d.model or slice-3d.model, or to a mesh input on Game or Build 3D.",
  },
  dupload: {
    keyFields: ["document"],
    fields: "Supply a base64 data URL in document. TXT, Markdown and CSV also produce text. A PDF can only be returned as a file. Remote document links are unavailable.",
  },
  split: {
    keyFields: ["names", "missing"],
    fields: "Wire text and set names to up to eight JSON keys or one-based list positions, one per line. Each becomes a text output with the same name. The default outputs are title and prompt. Set missing=empty to return empty text for a missing value, or stop to report it.",
    outputs: ["title", "prompt"].map(name => ({ name, type: "text" })),
  },
  compare: {
    keyFields: ["op", "value"],
    fields: "Wire text and set value to compare against. Use op=at least or at most for numbers, equals for a match, or contains for a substring. Only the selected output, yes or no, forwards the text. This branch uses no model.",
  },
  vision: {
    keyFields: ["model", "q", "maxTokens"], media: "image",
    fields: `Wire one picture to image, choose a chat model with vision and set q to your question. The price reserves the model's context length for input and maxTokens for output (default ${DEFAULT_CHAT_OUTPUT_TOKENS}, subject to model limits).`,
  },
  inpaint: {
    keyFields: ["model", "prompt", "negativePrompt", "image", "mask", "size", "aspect", "variations", "seed"], media: "image, mask",
    fields: "Choose an inpainting model and describe the change in prompt. Wire the source picture to image and mask.image to mask, or supply both as image uploads in fields. White marks the area to repaint. Set size, aspect, variations and seed directly in fields.",
  },
  vedit: {
    keyFields: ["model", "prompt", "duration", "resolution", "maxSourceSeconds"], inputs: ["video"], media: "video",
    fields: "Wire a short clip to video, choose a video edit model and describe the change in prompt. Use a fixed clip length, for example trimvideo.fields.length=4. Use trimvideo before applying maxSourceSeconds to a model's clip. Set resolution and duration only when the model supports them. Additional outputs depend on the model.",
  },
  videosound: {
    keyFields: ["model", "prompt", "maxSourceSeconds"], media: "video",
    fields: `Wire a clip up to 30 seconds long to video and describe the sound in prompt. Choose the audio model ${VIDEO_SOUND_MODEL} or leave model empty. The outputs are the soundtrack and the video with sound.`,
  },
  splitsong: {
    keyFields: ["model", "maxSourceSeconds"], media: "audio",
    fields: "Wire a bounded track to audio and choose a stem separation model. Wire vocals, drums, bass or the other available instrument outputs into separate steps.",
  },
  remix: {
    keyFields: ["model", "prompt", "lyrics", "duration", "music_mode", "strength", "repainting_start", "repainting_end", "maxSourceSeconds"], media: "audio",
    fields: "Wire your track to audio, choose an audio remix or extension model, describe the direction in prompt and supply lyrics if required. The available controls depend on the model.",
  },
  transcribe: {
    keyFields: ["model", "language", "output", "maxSourceSeconds"], media: "audio",
    fields: "Wire speech to audio. Choose a speech-to-text model and set language (default auto). Use output=text, times, srt or speakers as supported by the model. Use a single recording short enough for one request. The transcript leaves through text.",
  },
  cleanvoice: {
    keyFields: ["model", "maxSourceSeconds"], media: "audio, video",
    fields: "Wire one audio track or a video with sound. Set a fixed length or maxSourceSeconds and choose a noise reduction model. The cleaned speech leaves through audio.",
  },
  endpoint: {
    keyFields: ["url", "mode", "prompt", "model", "system", "size"], media: "image, audio, video (direct uploads only, by mode)",
    outputs: ["text", "image", "audio", "video"].map(name => ({ name, type: name })),
    fields: [
      'Set url to a public HTTPS endpoint you control. In mode=json, prompt "Hello" sends {"text":"Hello"} and a {"text":"Hi"} reply produces text.',
      "Wire media directly from upload, aupload or vupload. JSON accepts all three. Chat accepts pictures and audio. Both modes return text.",
      "Image mode takes a picture, audio mode takes audio and video mode takes a picture or video or both. Only the output matching the mode is available. Return media inline.",
      "Keep mode, model, system and size fixed. Never include credentials or auth. Running sends data to your endpoint, which may charge separately.",
    ].join(" "),
  },
};

function gameRecipe(port, styles) {
  return {
    keyFields: ["style", "strength", "seed"],
    fields: "Choose " + styles + ". Set strength from 0 to 100 (default 70) and seed from 0 to 9999 (default 1), both whole numbers. " +
      "Connect the network output to game." + port + ". The JSON recipe runs locally. Building a game uses a paid model.",
  };
}

function hostedSettings(type, keys) {
  const specs = [...(INPUT_SPECS[type] || []), ...(SETTING_SPECS[type] || [])];
  const defaults = {
    url: { kind: "text", label: "Public HTTPS URL" },
    names: { kind: "textarea", label: "Output names", def: "title\nprompt" },
    maxSourceSeconds: { kind: "number", label: "Maximum source length (seconds)", min: 1 },
    maxTokens: { kind: "number", label: "Output tokens", min: 1, def: String(DEFAULT_CHAT_OUTPUT_TOKENS) },
    duration: { kind: "number", label: "Duration (seconds)" },
    prompt: { kind: "textarea", label: "Prompt" },
    negativePrompt: { kind: "textarea", label: "Negative prompt" },
    system: { kind: "textarea", label: "System prompt" },
    size: { kind: "text", label: "Image size" },
    image: { kind: "image", label: "Source image" },
    mask: { kind: "image", label: "Mask" },
  };
  return keys.map(field => {
    const { f, ...spec } = specs.find(row => row.f === field) || defaults[field] || { label: field, kind: "text" };
    // The editor can connect to a local server. A hosted endpoint has no
    // implicit URL and takes only the five enumerated modes.
    if (type === "endpoint" && field === "url") return { field, ...defaults.url };
    if (type === "endpoint" && field === "mode") delete spec.open;
    return { field, ...spec };
  });
}

const SPRITE_NODE_HELP = {
  "slice-3d": [
    "Connect model3d.model, build3d.model or mupload.model to model. Use model3d.model2, model3d.model3, ... for additional GLBs.",
    "Optionally connect an image to paletteImage to supply palette colors.",
    "An empty clip with frames=1 slices the rest pose. Set clip to an exact animation name and frames to 2–64 for a pose sequence, or leave clip empty to use the first animation.",
    "The character preset uses resolution=128, slices=80, palette=0 (source colors) and outline=true. Explicit fields override the preset.",
    "The sheet output is a PNG strip for one pose or an APNG of strips for a sequence. image previews the first pose and layout describes the slices.",
  ].join(" "),
  "sprite-stack-render": [
    "Connect slice-3d.sheet to sheet. image gives the first pose at the selected yaw and pitch.",
    "An animated slice sheet also produces video with a fixed camera. Enable turntable for an MP4 orbit on either a static or animated sheet.",
    "Adjust pitch and spacing to control how silhouettes read from the side.",
  ].join(" "),
};
const SPRITE_EXAMPLE = "https://nanoodle.com/guide/examples/slice-3d";

const MOTION_NODE_HELP = {
  animate2d: [
    "Connect a picture to image, or leave it empty for a jellyfish. An optional background picture fills the frame.",
    "For a sprite, connect draw2d.sheet to image and draw2d.layout to layout from the same step. Set clip to a clip name or leave it blank for the first row.",
    "Set path (default drift), size (1–100% of the shorter side, default 42) and travel (0–45% of each frame dimension, default 18).",
    'A saved or wired partial plan overrides only the controls it names. For example, {"size":65} keeps path and travel. A path name alone keeps size and travel.',
    "For a spell, connect spellforge.sheet to image and spellforge.layout to layout.",
    "Connect motiondirector.text with target animate2d to plan for a complete plan. The plan's cycles repeat the movement. The step's cycles repeat the particles.",
    "Set effect to plan to follow the plan, none to hide particles, or a scene name to override it.",
  ].join(" "),
  particles: [
    "Set effect to fireflies, current, stars, aurora, petals, galaxy or rain. Connect a picture to background to draw the particles over it.",
    "Set density to light, medium or dense. Use the same seed to repeat a pattern and cycles to choose 1 to 4 whole loops.",
  ].join(" "),
  transitionimage: [
    "Choose effect particlemorph (default) or inktransition. Both produce a silent MP4.",
    "For particlemorph, wire a starting cutout to image or leave it empty for a butterfly. In morph mode, particles form word (one line, up to 64 characters, default BLOOM). A picture on image2 replaces word.",
    "With an end picture on image2, set morphFit to auto to center each subject independently and ignore transparent margins. Set morphFit to original or omit it to preserve the padding. Both preserve aspect ratios. Set morphFit in fields, outside the motion plan.",
    "For scatter or gather mode, leave image2 empty. Set scatter from 0 to 150 to adjust the spread.",
    'Connect motiondirector.text with target particlemorph to plan or supply JSON such as {"scatter":55}. A plan can override scatter, duration, playback, hold and seed.',
    "For inktransition, wire the first picture to image and the last to image2. Empty ports use sample pictures. Use fit=contain to keep the full picture or cover to fill the frame.",
    "Set direction to right, left, up, down or center. Set detail from 0 to 150 to adjust the ink edge.",
    'Connect motiondirector.text with target inktransition to plan or supply JSON such as {"direction":"center"}. A plan can override direction, detail, duration, playback, hold and seed.',
  ].join(" "),
  transitionvideo: [
    "Wire the first clip to video and the second to video2. Select effect crossfade (default), wipeleft, wiperight, wipeup or wipedown.",
    "Set duration to the overlap in seconds (0.1–10, default 1). Short clips limit the overlap. Audio fades from the first clip to the second for every effect.",
    "This outputs a 30 fps MP4 in the first clip’s shape. Audio that extends beyond the pictures plays over the nearest frame. Use combine for a straight cut.",
  ].join(" "),
};
// These operations run on the executor's own machine, including a hosted server.
// Their SDK settings are separate from caller inputs such as the words on a title.
const MEDIA_NODE_HELP = {
  spellforge: "Choose spell, blendWith and blend to mix two effects. Set intensity, duration in seconds and frames (4 to 32). Connect sheet to animate2d.image and layout to animate2d.layout for playback.",
  livingworlds: "Choose a biome and seed. Adjust relief, forest, village and river from 0 to 100. Use model for a GLB and map for the layout of the landscape.",
  localskeleton: "Connect a standing GLB with separate feet, clear wrists and no existing skin to mesh. Optionally set prompt to short fitting notes, such as lower wrists 2 points. Check the joint sheet and wire model to moveset.mesh.",
  moveset: "Connect a GLB from Local Skeleton or Skeleton to mesh. Choose moves (All, Starter, Combat, Reactions or a list such as Walk@3,Jump), take (1 to 8, or 0 for all takes without @ pins) and speed (0.25 to 3). Save the animated GLB or wire model to game.mesh.",

  lipsync3d: "For live mouth motion set mode to game, connect a fitted face to mesh and send model to game.mesh. "
    + "Also connect voicenet.network to game.voice for sound. For a fixed line use mode recording. "
    + "Wire a fitted GLB to mesh and one recording (0.05 to 60 seconds, up to 12 MiB) to audio. Supply English dialogue or JSON cues for timing. Choose a take from 1 to 8. Connect the model and audio outputs to Game. Timing and gestures run on this machine.",
  ...SPRITE_NODE_HELP, ...MOTION_NODE_HELP,
  mask: "Connect a picture to image. Set from to transparency or brightness. Adjust level, grow and invert to refine the mask.",
  qr: "Set fields.text to the content to encode. An HTTP or HTTPS link here becomes QR data. The server never opens it. Use look=plain for a simple QR code. Wire a picture to image to place the code on it, material to texture the code or background to put art behind it.",
  lettering: "Set text to your words. Choose font and finish. Use backing=transparent for a cutout, or wire pictures to material and background.",
  vlettering: "Set text to the title. Add an optional video or still background, audio and a material picture. Without a video, set duration in seconds. Use ending=loop to repeat the lettering.",
  resize: "Connect image and set width or height in pixels. With both dimensions, fit keeps the whole picture, fill crops to the frame and exact stretches to the specified size. Use focusX and focusY to choose the crop in fill mode.",
  composite: "Wire at least two pictures to image, image2, ... in order, or send an image or edit step’s images list to image. Choose layout over, layer, row or grid. In layer mode, image is the background and x, y and scale place the other pictures.",
  depthshift: "Connect the picture to image and a matching depth map to depth. Use shiftX and shiftY for motion, frames and fps for timing.",
  render3d: "Connect a GLB from model3d.model, build3d.model or mupload.model to model. Use model3d.model2, model3d.model3, ... for additional GLBs. Use mode=image for a still or mode=video for a movie. Set azimuth, elevation and distance to frame the model.",
  vframes: "Connect video. Request 1–48 pictures with frames and choose dir=start or end. Wire frame1, frame2, ... up to the number requested. Use gap in seconds or stride in frames.",
  trimvideo: "Connect video. Set start and length in seconds. Choose size=keep to retain the frame size or size=send to prepare a smaller clip.",
  overlayvideo: "Connect the lower clip to video and the upper clip to top. Use place or x and y, scale and start to position it. Use fitInside to keep it inside the frame. Set sound to below, top or both.",
  combine: "Wire at least two clips to vid1, vid2, ... in playback order. The aliases clip1, clip2, ... also work. This makes straight cuts. Use transitionvideo for fades and wipes.",
  soundtrack: "Connect video and audio. Enable keepSound to mix the original sound with the new track. Set loop to repeat the new track.",
  extractaudio: "Connect a video with sound to video. Set start and length in seconds for a shorter audio output.",
  trim: "Connect audio. Set start and length in seconds. For example, length=3 limits the audio sent to an avatar to three seconds.",
  mixaudio: "Connect tracks to audio, audio2, ... in order. Choose mode=together to mix them or sequence to play one after another. Use volume and volume2 for levels, start and start2 for offsets in together mode.",
};

// Numbered inputs have no fixed entries in the SDK's static port list.
const NUMBERED_MEDIA = {
  combine: ["vid1", "vid2"],
  composite: ["image", "image2"],
  mixaudio: ["audio", "audio2"],
};

/** Discoverable node type to pricing catalog, or null for rendering and logic. */
export const GUIDE_NODE_MODEL_KIND = Object.freeze(Object.fromEntries([
  ...Object.keys(NODE_POLICY).filter(type => NODE_POLICY[type].allowed), "decide-branch",
].map(type => [type, KIND_OF({ type })])));

const GUIDE_CAPABILITIES = {
  image: ["image_generation"], edit: ["image_to_image"],
  tvideo: ["text_to_video"], ivideo: ["image_to_video"],
  music: ["text_to_music", "song_generation"], tts: ["text_to_speech"],
};

// Use the same graph for discovery and the copyable example. Pricing is a
// local calculation. It never downloads an example file or calls a model.
const SAMPLE_MODELS = {
  artdirector: "google/gemini-4-helium",
  build3d: "google/gemini-4-helium",
  circuit: "google/gemini-4-helium", case: "google/gemini-4-helium", program: "google/gemini-4-helium",
  skeleton: "qwen/qwen3-vl-8b-instruct",
  facerig: "qwen/qwen3-vl-8b-instruct",
  animated: "qwen/qwen3-vl-8b-instruct",
  tts: "voxtral-mini-tts-3-0",
  vision: "qwen/qwen3-vl-8b-instruct", inpaint: "flux-lora/inpainting",
  vedit: "grok-imagine-video-edit", videosound: VIDEO_SOUND_MODEL,
  splitsong: hostedAudioModelId({ type: "splitsong" }), remix: "yue2-3b/music-to-music",
  transcribe: "whisper-1", cleanvoice: hostedAudioModelId({ type: "cleanvoice" }),
};

function hostedExample(type, model = SAMPLE_MODELS[type], withSample = false) {
  const graph = { v: 1, nodes: [], links: [] };
  const add = (id, type, fields) => graph.nodes.push({ id, type, fields });
  const wire = (node, port, to, input = port) => graph.links.push({
    id: "l" + (graph.links.length + 1), from: { node, port }, to: { node: to, port: input },
  });
  if (isHardware(type)) {
    add("board", "circuit", { model, prompt: "Design a XIAO board with a single indicator LED on pin D1.", rounds: 0 });
    if (type !== "circuit") {
      add("model", type, { model, rounds: 0, prompt: type === "case" ? "Make a snap-fit case with a window for the LED." : "Blink the indicator once per second." });
      wire("board", "circuit", "model");
      if (type === "case") wire("board", "model", "model", "mesh");
    }
  } else if (type === "build3d") {
    add("model", type, { model, rounds: 0,
      prompt: "Build a brass courier robot character with a teal scarf, a satchel and a looping Idle clip." });
  } else if (gameNetwork(type)) {
    const { version, kind, ...settings } = networkSettings(type);
    add(kind, type, settings);
  } else if (type === "spellforge") {
    add("gate", type, { spell: "portal", blendWith: "lightning", blend: 35, seed: 17, color: "#48c4ab" });
  } else if (type === "livingworlds") {
    add("valley", type, { biome: "sakura", river: 85, village: 70, seed: 23 });
  } else if (type === "artdirector") {
    add("model", type, { model, target: "spellforge", plan: '{"spell":"portal","seed":17}',
      prompt: "Mix 35% lightning into this portal and make the accent #48c4ab. Keep the seed." });
    add("gate", "spellforge", {});
    wire("model", "plan", "gate");
  } else if (bodyStep(type)) {
    const moving = type === "moveset";
    const file = moving ? "bracken-skeleton.glb" : "bracken.glb";
    add("body", "mupload", { url: "https://nanoodle.com/examples/humanoid/" + file });
    add("model", type, moving ? { moves: "Starter", take: 1, speed: 1 } : type === "skeleton" ? { model } : {});
    wire("body", "model", "model", "mesh");
  } else if (type === "facerig" || type === "lipsync3d") {
    const files = "https://nanoodle.com/examples/face/";
    const fit = type === "facerig";
    add("face", "mupload", { url: files + (fit ? "pip.glb" : "pip-rig.glb") });
    if (!fit) add("voice", "aupload", { url: files + "pip.wav" });
    add("model", type, fit ? { model, prompt: "Fit the separate mouth parts. Keep the Idle clip." }
      : { take: 1, expression: "happy", blink: true });
    wire("face", "model", "model", "mesh");
    if (!fit) wire("voice", "audio", "model");
  } else if (type === "animated") {
    add("source", "mupload", { url: "https://nanoodle.com/examples/gallery/build-a-3d-game/knight.glb" });
    add("model", "animated", { model, prompt: "Plant both feet, bow from the waist and hold the pose.", clip: "Bow", duration: 1.5, loop: false, rounds: 0 });
    wire("source", "model", "model", "mesh");
  } else if (type === "tts") {
    add("model", "tts", { model, prompt: "Welcome to the workshop." });
    if (withSample) {
      add("source", "aupload", { url: "https://media.example.com/sample.wav" });
      wire("source", "audio", "model");
    }
  } else if (type === "model3d") {
    // Use the verified two-view example, since the cheapest row in a
    // catalog can be a processor that takes only a mesh.
    add("first", "upload", { url: "https://media.example.com/front.png" });
    add("second", "upload", { url: "https://media.example.com/side.png" });
    add("object", "model3d", { model: MODEL3D_IMAGE_DEFAULT });
    wire("first", "image", "object");
    wire("second", "image", "object", "image2");
  } else if (type === "text" || type === "comment") {
    add("greeting", "text", { text: "Hello" });
    if (type === "comment") add("note", "comment", { text: "Edit the greeting to change the message." });
  } else if (type === "choice" || type === "join") {
    add("name", "choice", { options: "Alex\nMira", selected: "Mira" });
    if (type === "join") {
      add("greeting", "text", { text: "Hello" });
      add("message", "join", { sep: ", " });
      wire("greeting", "text", "message", "a");
      wire("name", "text", "message", "b");
    }
  } else if (type === "split" || type === "compare") {
    add("answer", "text", { text: '{"score":85}' });
    add("read", "split", { names: "score" });
    wire("answer", "text", "read");
    if (type === "compare") {
      add("check", "compare", { op: "at least", value: "80" });
      wire("read", "score", "check", "text");
    }
  } else if (type === "endpoint") {
    add("echo", type, { url: "https://endpoint.example.com/process", mode: "json", prompt: "Hello" });
  } else if (type === "dupload") {
    add("note", type, { document: "data:text/plain;base64,SGVsbG8=" });
  } else if (type === "upload" || type === "mupload") {
    const photo = type === "upload";
    add("source", type, { url: photo ? "https://media.example.com/photo.png" : "https://media.example.com/figure.glb" });
    add("still", photo ? "resize" : "render3d", photo ? { width: 256 } : { mode: "image" });
    wire("source", photo ? "image" : "model", "still");
  } else if (type === "vision" || type === "inpaint") {
    add("title", "lettering", { text: "GLOW", backing: "transparent" });
    if (type === "vision") {
      add("model", type, { model, q: "What word is shown?" });
    } else {
      add("area", "mask", { from: "transparency" });
      wire("title", "image", "area");
      add("model", type, { model, prompt: "Paint the letters sky blue.", size: "1024x1024" });
      wire("area", "image", "model", "mask");
    }
    wire("title", "image", "model");
  } else if (type === "vedit" || type === "videosound") {
    add("film", "particles", { duration: model === "runwayml/aleph-2" ? 2 : 4 });
    const fields = { model, prompt: type === "vedit" ? "Change the lighting to sunset." : "A gentle wind." };
    if (type === "vedit" && model.includes("seedance")) Object.assign(fields, { duration: 4, resolution: "480p" });
    add("model", type, fields);
    wire("film", "video", "model");
  } else {
    const video = type === "vupload", port = video ? "video" : "audio";
    add("source", video ? "vupload" : "aupload", { url: video ? "https://media.example.com/clip.mp4" : "https://media.example.com/clip.wav" });
    add("clip", video ? "trimvideo" : "trim", { length: 3 });
    wire("source", port, "clip");
    if (model) {
      const fields = type === "remix" ? { model, prompt: "Quiet bells", lyrics: "Morning light on a hill" } : { model };
      add("model", type, fields);
      wire("clip", "audio", "model");
    }
  }
  return graph;
}

import { supportsVision, supportsInpainting } from "./hosted-image-price.mjs";
import { supportsHostedAudio } from "./hosted-audio-price.mjs";
import { hostedVideoModel } from "./hosted-video-price.mjs";

function guideVoiceSample(entry) {
  const sample = sampleKey(entry.id, entry);
  return sample && entry.pricing && knownSamplePrice(entry.pricing)
    ? { required: sample.only === true, delivery: sample.link ? "temporary HTTPS link" : "inline audio" } : null;
}

/** Probe baseline pricing without making an inference call or creating a quote. */
function guideCapNano(type, kind, entry) {
  if (type === "vision" && !supportsVision(entry)) return null;
  if (type === "inpaint" && !supportsInpainting(entry)) return null;
  if (["vedit", "videosound"].includes(type) && !hostedVideoModel(type, entry)) return null;
  if (["transcribe", "cleanvoice", "splitsong", "remix"].includes(type) && !supportsHostedAudio(type, entry)) return null;
  const caps = entry.capabilities;
  const flags = (GUIDE_CAPABILITIES[type] || []).map(k => caps?.[k]);
  // Some older catalog rows omit capabilities. Use the pricer for those.
  if (caps && flags.length && !flags.includes(true)) return null;
  const media = entry.architecture?.input_modalities;
  // The image node has no source image port. The video nodes offered here
  // cannot extend a source clip or supply its duration for pricing.
  if (type === "image" && Array.isArray(media) && media.length && !media.includes("text")) return null;
  if ((type === "tvideo" || type === "ivideo") && Array.isArray(media) && media.includes("video") && entry.pricing?.input_video_per_second != null) return null;
  const complete = Object.hasOwn(SAMPLE_MODELS, type);
  const graph = complete ? hostedExample(type, String(entry.id), type === "tts" && !!guideVoiceSample(entry)) : {
    nodes: [{ id: "model", type, fields: { model: String(entry.id), prompt: "Make a small sample.", ...(type === "llm" ? { maxTokens: 64 } : isMaker(type) ? { rounds: 0 } : {}) } }],
    links: [],
  };
  if (type === "lipsync") {
    // Pricing needs a bound on each speech track. The probe stops at the
    // model's inputs so it never needs to price or fetch an upstream TTS.
    const source = port => {
      const image = port === "image";
      graph.nodes.push(image ? { id: port, type: "qr", fields: { text: "Sample" } } : { id: port, type: "trim", fields: { length: 3 } });
      graph.links.push({ id: port, from: { node: port, port: image ? "image" : "audio" }, to: { node: "model", port } });
    };
    const catalog = { video: [entry] }, video = videoEntry(catalog, entry.id);
    if (!caps?.audio_input && !talkKey(video)) return null;
    source("audio");
    if (avatarNeedsPortrait(catalog, entry.id)) source("image");
    const opts = videoJobOpts(type, video, {}, graph.links.map(link => link.to.port));
    if (videoPorts(type, video, opts).audio2) source("audio2");
  }
  const safety = checkGraphSafety(graph, { paid: true });
  // The probe asks whether the model can be priced. Alone, an edit or ivideo
  // node has no image wired, so it would not run; that is not the question.
  if (!safety.workflowGraph || safety.refusals.some((r) => complete || r.code !== "CANNOT_RUN")) return null;
  const pricing = priceGraph(safety.workflowGraph, { [kind]: [entry] });
  // The Case and Program examples also pay for a Circuit step.
  const paidSteps = type === "case" || type === "program" ? 2 : 1;
  if (pricing.items.length !== paidSteps || pricing.refusals.length || pricing.unpriced.length ||
      !Number.isFinite(pricing.estimatedCostUsd) || pricing.estimatedCostUsd <= 0) return null;
  // Match sale/terms.mjs exact-1 (it imports this module). Use the priced
  // nano-USD lines and round the 20% fee up once. The legacy deposit adds
  // headroom which would rank some affordable examples above the limit.
  const estimate = pricedLines(pricing).lines.reduce((sum, line) => sum + line.usdNano, 0n);
  return estimate + (estimate + 4n) / 5n;
}

const KINDS = ["chat", "decision", "image", "video", "audio", "model3d"];
const MODEL_KINDS_LINE = "Model kinds: " + KINDS.map(kind => {
  const types = Object.keys(GUIDE_NODE_MODEL_KIND).filter(type => GUIDE_NODE_MODEL_KIND[type] === kind);
  return kind + " -> " + types.join(", ");
}).join("; ") + ".";

const WIRING_RULES = [
  "A text wire replaces the matching field at run time. Use only the text ports listed for that step. An unwired prompt, or a text node's text, becomes a caller input keyed by the node's name.",
  "Check free=true in price_noodle, then call run_noodle with the same graph and inputs for a run without a deposit. Custom workflows without models or creator payouts can use text, choice, join, split, compare, uploads, rendering, processing or endpoint for free on this server. Comments are optional and cannot run alone. In mixed graphs model steps such as Art Director, Motion Director and lipsync cost money and the usual service fee applies.",
  "Spell Forge and Living Worlds run without a model. Set a seed from 0 to 9999 and an optional #RRGGBB color. A JSON plan overrides the corresponding settings. One palette picture on image overrides color.",
  "For a character, choose Build 3D (build3d) and describe it in prompt. A new build with rounds=0 makes one paid call. Connect build3d.model to game.mesh to use the character in a game.",
  "Wire circuit.circuit to case.circuit or program.circuit. To reuse a saved board, wire its circuit JSON from Text. Circuit and Case need the circuit kit and can pay for a plan, design and comparisons even with rounds=0. Their ZIP files are for download only. Read report for unfinished checks. Program never runs its CircuitPython.",
  "For example, wire lettering.image to transitionimage.image2 for a free animated title. Use image.picture1 or edit.picture2 for individual generated pictures. Composite accepts an images list. Use a single picture for an asset palette. Other local picture inputs use the first picture. Use single pictures for model steps. A vframes step exposes frame1, frame2, ... as picture outputs.",
  "To select one branch, wire yes and no from compare for a local test, or from decide-branch for a model decision. Give decide-branch the same model and question as Decide. The selected port forwards its text input, or the answer when no text was supplied. Pricing covers all possible model calls.",
  `To control a step without changing its input, connect yes or no from compare or decide-branch to runIf. For example, compare.yes can control lettering.runIf while lettering.fields.text stays fixed. The runIf port is unavailable on ${Object.keys(NODE_TYPES).filter(type => !takesRunIf(type)).join(", ")}.`,
  "A media wire must carry the matching output from an allowed upstream step. For a maker, choose a chat model with vision for wired pictures. A quote for pictures or playtest screenshots requires the model’s context length in the catalog. Wire a generated game into game to change it. Leave fields.game and the saved game input empty.",
  `Game, Draw 2D and Build 3D require a sandboxed browser on the server. Each round can ask the main model for a diff and ${REPAIR_MODEL} for a repair. Both models must have prices. Set rounds to 0 for a build alone. Editing an upstream file can still require one round. The model list tests a build alone. Motion director makes one chat call.`,
  "Connect collisionnet.network to game.collision, effectsnet.network to game.effects or steeringnet.network to game.steering. Each local recipe is free. Only a matching Network step can supply the input.",
  "Wire a standing GLB into localskeleton.mesh for a local fit or skeleton.mesh for a paid chat fit. Feed the fitted model to moveset.mesh. Connect moveset.model to game.mesh. Local steps on hosted MCP run on the server.",
  "For English speech during play connect voicenet.network to game.voice. Ask Game to read a changing value like the score with kitNetwork.voice(). For a talking character set lipsync3d.fields.mode to game and wire its model to game.mesh as well. Use kitNetwork.voice(hero) for its mouth. Keep game.audio for independent sound.",
  "Wire a neutral GLB into facerig.mesh for one paid placement edit. For a recorded line use its model output or a saved rig at lipsync3d.mesh, and one recording at lipsync3d.audio. Send lipsync3d.model and lipsync3d.audio to game.mesh and game.audio. Only the face interface reaches Game chat through these wires. The finished game contains the face and recording.",
  "Feed a self-contained GLB to animated.mesh, then wire animated.model to Render 3D, Game or Slice 3D. The first clip is the new one. Animated needs a sandboxed browser with WebGL 2. A vision model sees the GLB preview even without pose references and needs a catalog context length for pricing.",
  "Keep model, maxTokens, voice and all other pricing settings fixed in fields. When trim or extractaudio feeds lipsync, set length directly in seconds.",
  "For duration-priced media, wire a bounded clip, for example aupload.audio to trim.audio with length=3 and trim.audio to transcribe.audio. Where offered, fields.maxSourceSeconds sets a positive whole-second limit. A longer source stops before submission. Use trim or trimvideo to shorten the clip.",
  "Some models, including those for cleanvoice, splitsong and videosound, need a temporary public HTTPS link to the source file. Anyone with that link can read the file while the run is active.",
  "A node that cannot run as wired is refused before a quote: an edit or ivideo with no image wired, a decide in pick mode (the default) with fewer than two images or with nothing to judge, a choice with no options.",
  "Supply uploads and inpaint pictures in the listed fields or as named caller inputs. Use typed base64 data URLs or public HTTPS media links. Documents require inline data. Use named inputs for large files. Limits are 3 MiB per picture, 16 MiB per audio, video or GLB, 64 KiB per text document, 1 MiB per PDF and 20 MiB in total.",
  "For remote files and endpoints use public HTTPS hostnames on port 443 with a simple path. Omit credentials, query strings, fragments and redirects. Hosted graphs cannot read local paths or blob URLs. A literal HTTP or HTTPS link in qr.fields.text is encoded without fetching it. tvideo and ivideo can pass an HTTPS LoRA URL to a model.",
  "Use at most four endpoints on hosts separate from the model provider. OPTIONS must allow POST with Content-Type and X-Nanoodle-Endpoint. Both OPTIONS and POST must allow origin https://mcp.nanoodle.com or *. Requests and responses are limited to 4 MiB each. Pricing never contacts the endpoint.",
  `Only the listed meshy/t3-preview settings on a model3d node may use fields.modelOpts. Other modelOpts and fields.extraJson are refused. maxTokens must be a whole number (an llm without one is limited to ${DEFAULT_CHAT_OUTPUT_TOKENS} output tokens, the most it is priced for). duration must be a number of seconds.`,
  "Every paid node must use a model the NanoGPT catalog can price at the size, resolution and duration the run sends; models whose catalog price is set by a live quote at run time, is $0 (a router), or has terms this server does not price are refused. Each refusal names the node and the model.",
  "Text chat steps are priced at their maxTokens and at the longest text that can reach them, including upstream model output. Vision reserves the full input context. A lower maxTokens can lower the price.",
  "If using the top-level url argument instead of graph, supply a full share link whose first # fragment is #g=, #j= or #a=. Short links and damaged links are refused.",
];

const EXAMPLE_GRAPH = Object.freeze({
  v: 1,
  nodes: [
    { id: "n1", type: "text", name: "Idea", fields: { text: "" } },
    { id: "n2", type: "llm", fields: { model: "z-ai/glm-5.3-flash", system: "Write one vivid image prompt for the idea. Reply with the prompt only." } },
    { id: "n3", type: "image", fields: { model: "blackforestlabs/flux-3/klein/text-to-image", size: "1024x1024" } },
  ],
  links: [
    { id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } },
    { id: "l2", from: { node: "n2", port: "text" }, to: { node: "n3", port: "prompt" } },
  ],
});

function smallestNumber(o) {
  let best = null;
  (function walk(v) {
    if (typeof v === "number") { if (v > 0 && (best == null || v < best)) best = v; return; }
    if (v && typeof v === "object") for (const k of Object.keys(v)) walk(v[k]);
  })(o);
  return best;
}

function modelSummary(kind, m, nodeTypes) {
  const p = (m && m.pricing) || {};
  if (kind === "video" && ltxAvatar(m.id) && nodeTypes.includes("lipsync")) {
    const rates = p.per_second_by_resolution, rate = num(rates["1080p"]);
    const ordinary = nodeTypes.length > 1 ? " Other clips use the selected resolution." : "";
    return { sort: rate, unitPrice: `Avatar reserves $${exactUsd(rate)} per started audio second at 1080p.${ordinary}` };
  }
  if (kind === "chat") {
    const pin = num(p.prompt), pout = num(p.completion);
    if (pin == null && pout == null) return { sort: null, unitPrice: "price varies (not quotable)" };
    return { sort: (pin || 0) + (pout || 0), unitPrice: `$${pin ?? 0} in / $${pout ?? 0} out per 1M tokens` };
  }
  if (kind === "decision") {
    const input = num(p.prompt);
    if (input == null) return { sort: null, unitPrice: "price varies (not quotable)" };
    return { sort: input, unitPrice: `$${input} per 1M input tokens` };
  }
  if (kind === "image") {
    const per = p.per_image && typeof p.per_image === "object" ? p.per_image : {};
    let best = null;
    for (const [size, v] of Object.entries(per)) { const x = num(v); if (x != null && (best == null || x < best.x)) best = { size, x }; }
    if (best) return { sort: best.x, unitPrice: `$${best.x} per image (size ${best.size})` };
  }
  if (nodeTypes.length === 1 && nodeTypes[0] === "vedit") {
    if (m.id === "pruna-ai/p-video/edit") {
      const full = num(p.full_per_second), draft = num(p.draft_per_second);
      return { sort: Math.max(full, draft),
        unitPrice: `P-Video Edit • $${full} full / $${draft} draft per source second. Hosted pricing reserves the higher rate.` };
    }
    if (m.id === "runwayml/aleph-2") return { sort: num(p.price_per_second),
      unitPrice: `$${p.price_per_second} per source second (${p.minimum_billable_duration}–${p.maximum_billable_duration} seconds)` };
    const source = m.id === "grok-imagine-video-edit";
    const tiers = source ? p.resolution_multipliers : p.per_second_by_resolution;
    const rates = Object.entries(tiers || {}).map(([size, rate]) => [size, rate * (source ? p.base_price_per_second : 1)]);
    if (rates.length) return { sort: Math.min(...rates.map(([, rate]) => rate)),
      unitPrice: rates.map(([size, rate]) => size + " $" + exactUsd(rate)).join(", ") + " per " + (source ? "source" : "output") + " second" };
  }
  if (kind === "audio" && nodeTypes.every(type => RECORDING_TYPES.has(type))) {
    const floor = num(p.minimum) || 0;
    const [rate, unit] = p.per_second > 0 ? [p.per_second, "second"]
      : p.per_minute > 0 ? [p.per_minute, "minute"]
      : p.per_billing_interval > 0 ? [p.per_billing_interval, "started " + p.billing_interval_seconds + " seconds"]
      : [Math.max(floor, num(p.per_generation) || 0), "generation"];
    if (rate > 0) return { sort: rate, unitPrice: "$" + exactUsd(rate) + " per " + unit +
      (floor > 0 && unit !== "generation" ? " ($" + exactUsd(floor) + " minimum)" : "") };
  }
  if (kind === "model3d" && m.id === T3) {
    const tiers = [["geometry", {}], ["2K/4K", { should_texture: true }], ["8K", { should_texture: true, texture_resolution: "8k" }]]
      .map(([name, opts]) => [name, t3Price(p, opts)]).filter(([, price]) => price > 0);
    if (tiers.length) return { sort: Math.min(...tiers.map(([, price]) => price)),
      unitPrice: "Static mesh, " + tiers.map(([name, price]) => name + " $" + price.toFixed(2)).join(", ") + ". Use price_noodle for rigging or animation." };
  }
  let json = JSON.stringify(p);
  if (json.length > 120) json = json.slice(0, 117) + "...";
  return { sort: smallestNumber(p), unitPrice: json };
}

/** How to write a graph this server will run, plus priced models. */
export function authoringGuide({ catalogs = {}, kind = null, search = null, limit = 20, nodeType = null, formatOnly = false } = {}) {
  const nodeTypes = Object.keys(NODE_TYPES).map((type) => {
    const t = NODE_TYPES[type], pol = NODE_POLICY[type] || { allowed: false, why: "Not on this server's allowlist." };
    const hosted = HOSTED_GUIDE[type];
    const gp = pol.allowed ? hosted || GUIDE_PORTS[type] : null;
    const mediaHelp = MEDIA_NODE_HELP[type];
    const settings = hosted ? hostedSettings(type, hosted.keyFields) : isHostedMediaType(type) || patchlingChat(type) || type === "trainnet"
      ? (SETTING_SPECS[type] || []).map(({ f, ...spec }) => ({ field: f, ...spec })) : null;
    if (patchlingChat(type)) settings.push({ field: "maxTokens", label: "Output tokens per main call", kind: "number", def: String(outputDefault(type)) });
    const keyFields = isHostedMediaType(type) || type === "trainnet"
      ? [...(INPUT_SPECS[type] || []).map(s => s.f), ...settings.map(s => s.field)] : [...(hosted?.keyFields || KEY_FIELDS[type] || [])];
    // These three text fields can also be wired, but are absent from the settings menu.
    if (type === "animate2d") keyFields.push("plan", "layout", "clip");
    const numbered = NUMBERED_MEDIA[type];
    const inputs = gp?.inputs || numbered || t.inputs || [];
    return {
      type, title: t.title, allowed: pol.allowed, why: pol.why,
      inputs: [...inputs],
      textPorts: [...(TEXT_WIRE_PORTS[type] || [])],
      mediaPorts: mediaHelp ? inputs.join(", ") + (numbered ? ", ..." : "") : gp?.media || null,
      outputs: (hosted?.outputs || t.outputs || []).map((o) => ({ name: o.name, type: o.type })),
      keyFields,
      ...(settings ? { settings } : {}),
      ...(gp || mediaHelp ? { fields: mediaHelp || gp.fields } : {}),
      ...(SPRITE_NODE_HELP[type] ? { exampleUrl: SPRITE_EXAMPLE } : {}),
    };
  });

  const cap = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 20));
  const kinds = formatOnly ? [] : nodeType ? [GUIDE_NODE_MODEL_KIND[nodeType]].filter(Boolean) : kind ? [kind] : KINDS;
  const q = search ? String(search).toLowerCase() : null;
  const defaultCap = BigInt(DEFAULT_LIMITS.maxDepositUsd * 1e9);
  const pool = [];
  for (const k of kinds) {
    for (const m of (catalogs && Array.isArray(catalogs[k]) ? catalogs[k] : [])) {
      if (!m || m.id == null) continue;
      const id = String(m.id);
      if (!id || id.length > 240 || (q && !id.toLowerCase().includes(q))) continue;
      const nodeTypes = [];
      let aboveDefaultCap = true;
      for (const type of nodeType ? [nodeType] : Object.keys(GUIDE_NODE_MODEL_KIND)) {
        if (GUIDE_NODE_MODEL_KIND[type] !== k) continue;
        const capNano = guideCapNano(type, k, m);
        if (capNano == null) continue;
        nodeTypes.push(type);
        if (capNano <= defaultCap) aboveDefaultCap = false;
      }
      if (!nodeTypes.length) continue;
      // Some video rows have separate prices for ordinary clips and avatars.
      const avatarOnly = nodeTypes.length === 1 && nodeTypes[0] === "lipsync";
      const s = modelSummary(k, avatarOnly ? videoJobRow("lipsync", m, {}) : m, nodeTypes);
      const voiceSample = nodeTypes.includes("tts") && guideVoiceSample(m);
      pool.push({ kind: k, id, unitPrice: s.unitPrice, nodeTypes, aboveDefaultCap, ...(voiceSample && { voiceSample }), _sort: s.sort });
    }
  }
  pool.sort((a, b) => Number(a.aboveDefaultCap) - Number(b.aboveDefaultCap) ||
    (a._sort == null) - (b._sort == null) || (a._sort ?? 0) - (b._sort ?? 0) || a.id.localeCompare(b.id));
  const models = pool.slice(0, cap).map(({ _sort, ...model }) => model);
  const mediaOnly = nodeType && Object.hasOwn(MEDIA_NODE_HELP, nodeType);
  const hosted = ART_TARGETS.has(nodeType) || isHardware(nodeType) || nodeType === "artdirector" || nodeType === "build3d" || nodeType === "tts" || nodeType === "model3d" || nodeType === "animated" ||
    nodeType === "facerig" || nodeType === "lipsync3d" || bodyStep(nodeType) || (nodeType && Object.hasOwn(HOSTED_GUIDE, nodeType));
  // Keep the Helium example when the catalog can price it within the cap,
  // even if a short model list only shows cheaper alternatives.
  const sample = (["artdirector", "build3d"].includes(nodeType) &&
    pool.find(m => m.id === SAMPLE_MODELS[nodeType] && !m.aboveDefaultCap)) || models[0];
  const minimalExample = hosted ? { graph: hostedExample(nodeType, sample?.id, !!sample?.voiceSample), inputs: {} } : mediaOnly ? {
    graph: {
      v: 1,
      nodes: [
        { id: "title", type: "lettering", name: "Title", fields: { text: "", backing: "transparent" } },
        { id: "film", type: "transitionimage", fields: { duration: 3, playback: "once" } },
      ],
      links: [{ id: "l1", from: { node: "title", port: "image" }, to: { node: "film", port: "image2" } }],
    },
    inputs: { Title: "GLOW" },
  } : {
    graph: {
      v: 1,
      nodes: [
        { id: "idea", type: "text", name: "Idea", fields: { text: "" } },
        { id: "write", type: "llm", fields: { model: models.find(m => m.kind === "chat")?.id || EXAMPLE_GRAPH.nodes[1].fields.model, maxTokens: 64 } },
      ],
      links: [{ id: "l1", from: { node: "idea", port: "text" }, to: { node: "write", port: "prompt" } }],
    },
    inputs: { Idea: "Write a one-sentence postcard from a lighthouse." },
  };
  const graphFormat = {
    version: 1,
    node: '{ "id": "unique-id", "type": "llm", "name": "Optional label", "fields": {} }',
    link: '{ "id": "l1", "from": { "node": "source-id", "port": "text" }, "to": { "node": "target-id", "port": "prompt" } }',
    inputValues: "Strings keyed by the workflow input name. A node's type and output port determine which input ports can be wired.",
  };

  const allowed = nodeTypes.filter((t) => t.allowed);
  const exampleHeading = ART_TARGETS.has(nodeType) || gameNetwork(nodeType)
    ? `Free example for ${nodeType}. Pass this object to run_noodle.`
    : nodeType === "build3d"
    ? "Build a courier robot character with one paid Build 3D request. Check with price_noodle first."
    : nodeType === "artdirector"
    ? "Edit a portal with one paid Patchling request, then render it in Spell Forge. Check with price_noodle first."
    : nodeType === "skeleton"
    ? "Minimal example for skeleton. Fit Bracken with one paid edit. Check with price_noodle first."
    : nodeType === "localskeleton" || nodeType === "moveset"
    ? `Free example for ${nodeType}. Reuse Bracken’s ${nodeType === "moveset" ? "fitted rig" : "standing mesh"}. Pass this object to run_noodle.`
    : nodeType === "facerig"
    ? "Minimal example for facerig. Fit Pip with one paid edit. Check with price_noodle first."
    : nodeType === "lipsync3d"
    ? "Free example for lipsync3d. Reuse Pip’s fitted face and recording. Pass this object to run_noodle."
    : nodeType === "animated"
    ? "Minimal example for animated. The knight bows once. Replace the example URL to animate your own GLB. Check with price_noodle first."
    : hosted
    ? `Minimal example for ${nodeType}. ` + (minimalExample.graph.nodes.some(n => n.fields.url)
      ? (nodeType === "model3d" ? "Replace the two example URLs with your own before running. " : "Replace the example URL with your own before running. ") : "") + "Check with price_noodle first."
    : mediaOnly ? "Free media example (lettering → transitionimage). Pass this object to run_noodle."
    : "Minimal example (text → llm; use price_noodle before running):";
  const lines = [
    "How to write a nanoodle workflow graph for this server.",
    "",
    'A graph is a JSON object with "v": 1, "nodes" and "links" arrays. Nodes have unique IDs; links connect an output port to an input port. Graphs must be acyclic.',
    `Node shape: ${graphFormat.node}`,
    `Link shape: ${graphFormat.link}`,
    'Pass the object as "graph" with "inputs" (strings keyed by input name). Use the listed ports and fields for hosted workflows.',
    "",
    "Allowed node types:",
    ...allowed.map((t) => [
      `- ${t.type} (${t.title}):`,
      t.textPorts.length ? ` wire text into [${t.textPorts.join(", ")}];` : "",
      t.mediaPorts ? ` media inputs [${t.mediaPorts}];` : "",
      ` outputs [${t.outputs.map((o) => `${o.name}:${o.type}`).join(", ")}];`,
      ` fields: ${t.fields}`,
    ].join("")),
    MODEL_KINDS_LINE,
    LOCAL_TRAINING,
    "",
    "Hosted media workflows:",
    "Animate 2D, Particle backdrop and Transition image render silent MP4s at 24 fps. Set duration to 1–30 seconds. Local executors need Chromium and ffmpeg with H.264 support.",
    "For both Transition image effects, set playback to once for one pass or loop to return to the start. Set hold to pause at each end for 0–40% of each pass.",
    `Open the wired Slice 3D example at ${SPRITE_EXAMPLE}`,
    "",
    "Wiring and field rules for hosted graphs:",
    ...WIRING_RULES.map((r) => `- ${r}`),
    "",
    exampleHeading,
    JSON.stringify(minimalExample),
    "",
    ...(nodeType === "comment" ? ["Only the text step in this example runs. The comment adds a note."] :
      nodeType && GUIDE_NODE_MODEL_KIND[nodeType] === null ? [`${nodeType} runs on the server or locally without a model catalog.`] : formatOnly ? ["Models omitted by request. Remove format_only to list models."] : [
      `Priced models${nodeType ? ` for ${nodeType}` : kind ? ` (${kind})` : ""}. Examples within the default $${DEFAULT_LIMITS.maxDepositUsd} cap appear first.`,
      ...(models.length ? models.map(m => `- ${m.kind} ${m.id} [${m.nodeTypes.join(", ")}]: ${m.unitPrice}` +
        (m.voiceSample ? ` (${m.voiceSample.required ? "required" : "optional"} voice sample by ${m.voiceSample.delivery})` : "") +
        (m.aboveDefaultCap ? ` (above the default $${DEFAULT_LIMITS.maxDepositUsd} cap for ${m.nodeTypes.length > 1 ? "all listed examples" : "this example"})` : "")) :
        ["- none matched (the catalog may be unavailable; try another filter)"]),
      "These are catalog rates. The aboveDefaultCap flag means every listed example for this model exceeds the default limit, including the service fee. Filter by node_type to check a single use. Check price_noodle for your settings and the server's spending limit.",
    ]),
    "",
    "Check a design for free with price_noodle (same graph and inputs as run_noodle): it returns the itemized price and every problem, without creating a quote.",
  ];
  // Keep the standalone graph consistent with the node-specific example.
  const example = hosted || mediaOnly ? applyInputs(minimalExample.graph, minimalExample.inputs) : structuredClone(EXAMPLE_GRAPH);
  return {
    text: lines.join("\n"),
    structured: { nodeTypes, wiringRules: [...WIRING_RULES], example, models, graphFormat, minimalExample },
  };
}
