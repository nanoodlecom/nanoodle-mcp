/**
 * Hosted media steps. A wire can carry a file made earlier in this graph
 * or a scalar setting read by a particular runner. A new SDK setting or
 * port never becomes a hosted input by accident.
 */
export const GAME_INPUTS = Object.freeze({
  collision: "collisionnet", effects: "effectsnet", steering: "steeringnet", voice: "voicenet",
});
export const MEDIA_TEXT_PORTS = Object.freeze({
  mask: ["from", "level", "grow", "invert"],
  qr: ["text", "look", "codeTexture", "codeColor", "backTexture", "backColor", "place"],
  lettering: ["text", "font", "finish", "x", "y", "color", "backing", "backgroundColor", "shape"],
  particles: ["effect", "density", "cycles", "seed", "aspect", "duration"],
  animate2d: ["path", "size", "travel", "duration", "aspect", "backdrop", "color", "effect", "density", "cycles", "seed", "plan", "layout", "clip"],
  transitionimage: ["effect", "mode", "morphFit", "word", "scatter", "backdrop", "direction", "detail", "fit", "color", "playback", "hold", "duration", "aspect", "seed", "plan"],
  transitionvideo: ["effect", "duration"],
  vlettering: ["text", "finish", "font", "place", "ending", "size", "start", "x", "y", "aspect", "duration", "color", "backgroundColor"],
  mixaudio: ["mode"],
  trimvideo: ["start", "length", "size"],
  overlayvideo: ["place", "x", "y", "scale", "start", "ending", "sound", "fitInside"],
  lipsync: ["prompt"],
  spellforge: ["spell", "blendWith", "blend", "intensity", "seed", "duration", "frames", "color", "plan"],
  livingworlds: ["biome", "seed", "relief", "forest", "village", "river", "color", "plan"],
  localskeleton: ["prompt"],
  moveset: ["moves", "take", "speed"],
  lipsync3d: ["mode", "take", "strength", "expression", "blink", "dialogue", "cues"],
  resize: ["mode", "width", "height", "focusX", "focusY"],
  vframes: ["dir", "frames", "gap", "stride", "startSec", "endSec"],
  combine: ["dedup"],
  composite: ["layout", "scale", "x", "y", "gap", "background"],
  depthshift: ["shiftX", "shiftY", "frames", "fps"],
  "slice-3d": ["preset", "clip", "frames", "slices", "resolution", "palette", "outline", "upAxis"],
  "sprite-stack-render": ["yaw", "pitch", "spacing", "scale", "turntable", "duration", "fps", "yawStart", "yawEnd"],
  render3d: ["mode", "azimuth", "elevation", "distance", "width", "height", "background", "clipAxis", "clipPos", "clipSweep", "explode", "isolate", "animClip", "animTime", "turntable", "duration", "fps"],
  soundtrack: ["loop", "keepSound", "videoVolume", "audioVolume"],
  trim: ["start", "length"],
  extractaudio: ["start", "length"],
});
export const isHostedMediaType = (type) => Object.hasOwn(MEDIA_TEXT_PORTS, type);

export const MEDIA_INPUT_PORTS = Object.freeze({
  mask: [[/^image$/, "image"]],
  qr: [[/^(?:image|material|background)$/, "image"]],
  lettering: [[/^(?:material|background)$/, "image"]],
  particles: [[/^background$/, "image"]],
  animate2d: [[/^(?:image|background)$/, "image"]],
  transitionimage: [[/^image2?$/, "image"]],
  transitionvideo: [[/^video2?$/, "video"]],
  vlettering: [[/^video$/, "video"], [/^(?:background|material)$/, "image"], [/^audio$/, "audio"]],
  mixaudio: [[/^audio\d*$/, "audio"]],
  trimvideo: [[/^video$/, "video"]],
  overlayvideo: [[/^(?:video|top)$/, "video"]],
  lipsync: [[/^image$/, "image"], [/^audio2?$/, "audio"]],
  spellforge: [[/^image$/, "image"]],
  livingworlds: [[/^image$/, "image"]],
  localskeleton: [[/^mesh$/, "model3d"]],
  moveset: [[/^mesh$/, "model3d"]],
  lipsync3d: [[/^mesh$/, "model3d"], [/^audio$/, "audio"]],
  resize: [[/^image$/, "image"]],
  vframes: [[/^video$/, "video"]],
  combine: [[/^(?:vid|clip)\d*$/, "video"]],
  composite: [[/^image\d*$/, "image"]],
  depthshift: [[/^(?:image|depth)$/, "image"]],
  "slice-3d": [[/^model$/, "model3d"], [/^paletteImage$/, "image"]],
  "sprite-stack-render": [[/^sheet$/, "image"]],
  render3d: [[/^model$/, "model3d"]],
  soundtrack: [[/^video$/, "video"], [/^audio$/, "audio"]],
  trim: [[/^audio$/, "audio"]],
  extractaudio: [[/^video$/, "video"]],
});

// The same checks and setting readers the pinned executor runs before it
// opens a provider request. No catalog, files or network are needed here.
const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [
  { sourcesOf }, { checkRequirements }, { normalizeFields, storedFieldValue, wiredFieldValue },
  { broughtTo, plannedSettings, sureText }, { isSettingPort }, { withWiredFrames },
  { checkStillRender, isStillRender }, { checkPicturesPlanned, plannedList }, { knownPicture }, { knownText },
] = await Promise.all(["graph", "requirements", "values", "planned-settings", "setting-ports", "engine", "missing-outputs", "picture-sets", "known-picture", "parts-forecast"].map(sdk));

/**
 * Unlike Sprite Stack Render, Render 3D returns only a video in video mode.
 * A wire into mode can override either stored choice. At quote time the
 * graph already includes caller inputs. Unknown settings can still produce
 * an image, so only a certain video makes an image wire unavailable.
 */
export function rendersOnlyVideo(graph, source, missing = new Set()) {
  if (source?.type !== "render3d") return false;
  if (graph.links?.some(link => link.to?.node === source.id && link.to.port === "mode" && missing.has(link.from?.node))) return false;
  const mode = knownText(source, graph, "mode");
  if (mode === undefined) return false;
  return (mode === null ? storedFieldValue(source, "mode", source.fields?.mode) : wiredFieldValue(source, "mode", mode)) === "video";
}

const empty = value => value == null || (typeof value === "string" && !value.trim());
const fileField = /^(?:src|pathToFile|file(?:name|path)?|url|uri|source|html|script|picture|font(?:file|url)|(?:image|video|model|audio|mesh)_?(?:file|url|path))$/i;

/** A file input is always a wire. A bare path or nested value has no scheme to detect. */
export function mediaFieldProblems({ type, fields }) {
  const problems = [];
  for (const [key, value] of Object.entries(fields || {})) {
    if (empty(value)) continue;
    if (type === "voicenet" && /^(?:audio|voice(?:_?(?:file|url|path))?)$/i.test(key)) {
      problems.push(`fields.${key} cannot supply a voice or recording. Choose a built-in speaker instead`);
    } else if (MEDIA_INPUT_PORTS[type]?.some(([pattern]) => pattern.test(key)) || fileField.test(key)) {
      problems.push(`fields.${key} cannot supply a file, link or page. Wire media made by an upstream workflow step instead`);
    }
  }
  return problems;
}

/**
 * Validate known fields against the SDK. A text or choice input already supplied by the
 * caller can determine the control, even when the saved value differs. Leave unresolved
 * inputs and generated prose pending for the runner, including a Director's future plan.
 */
export function mediaChecks(graph, missing, carries) {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const incoming = new Map(graph.nodes.map(n => [n.id, []]));
  const taken = new Map(graph.nodes.map(n => [n.id, new Set()]));
  for (const link of graph.links) {
    incoming.get(link.to.node).push(link);
    taken.get(link.from.node)?.add(link.from.port);
  }
  const textOf = ({ from }) => {
    if (missing.has(from.node)) return undefined;
    const source = nodes.get(from.node);
    return sureText(source, from.port, source.fields, incoming.get(source.id).length > 0);
  };
  const saved = new Map();
  const resolve = (id) => {
    if (saved.has(id)) return saved.get(id);
    const n = nodes.get(id), { type } = n, fields = { ...n.fields };
    const wires = incoming.get(id).filter(l => MEDIA_TEXT_PORTS[type].includes(l.to.port));
    const pending = new Set(wires.map(l => l.to.port));
    normalizeFields(n, fields, pending);
    for (const port of pending) {
      if (isSettingPort(type, port)) continue;
      const text = broughtTo(port, wires, textOf);
      if (text === undefined) continue;
      fields[port] = text === null ? storedFieldValue(n, port, fields[port]) : wiredFieldValue(n, port, text);
      pending.delete(port);
    }
    const settled = plannedSettings(n, fields, "", wires, textOf, null);
    for (const port of settled.known) pending.delete(port);
    if (missing.has(id)) pending.add("text");
    const result = { fields: withWiredFrames(n, settled.fields, graph.links), pending };
    saved.set(id, result);
    return result;
  };
  const stepOf = id => nodes.get(id);
  const picture = id => knownPicture(id, {
    wiresTo: key => incoming.get(key),
    // The only stored media the SDK checks here is on upload steps.
    // Such steps are never opened by the hosted validator.
    held: () => undefined,
    settled: { get(key) {
      const node = stepOf(key);
      if (node.type === "lettering") {
        const { fields, pending } = resolve(key);
        return { node: { ...node, fields }, pending };
      }
      return { node, pending: new Set(incoming.get(key).map(link => link.to.port)) };
    } },
  });
  const stillOf = id => isStillRender(id, {
    stepOf, fieldsOf: key => resolve(key).fields,
    isPending: (key, field) => resolve(key).pending.has(field), wiresTo: key => incoming.get(key),
  }) ? stepOf(id).type : undefined;

  return n => {
    const { id, type } = n, links = incoming.get(id);
    checkStillRender(links, stillOf, carries);
    if (!isHostedMediaType(type)) return;
    const ports = new Map(), lists = new Map();
    for (const link of links) {
      const port = link.to.port;
      if (!carries(link) || !MEDIA_INPUT_PORTS[type].some(([re]) => re.test(port))) continue;
      ports.set(port, true);
      if (type === "composite" && link.from.port === "images") lists.set(port, 0);
    }
    if (type === "lipsync") {
      // A preset avatar needs no image. Pricing checks the portrait requirement
      // against the actual catalog entry, as well as any duration bound.
      if (!ports.has("audio")) throw new Error("Connect audio to the avatar's audio input.");
      return;
    }
    const { fields, pending } = resolve(id);
    checkRequirements(type, { ...n, fields }, {
      ports, lists, pending, taken: taken.get(id), picture: () => picture(id),
      sources: port => sourcesOf(links, port, stepOf, key => stepOf(key).fields),
      surePicture: port => links.some(({ from, to }) => to.port === port && stepOf(from.node).type !== "game"),
    });
  };
}

/** Once a catalog is available the SDK knows how many pictures a model
 * makes. Refuse numbered outputs beyond that count and a Composite with
 * only a single-image set, before charging for the upstream picture. */
export function pictureRefusals(graph, catalog) {
  if (!graph.links?.length) return [];
  const wires = graph.links.filter(l => /^(?:images|picture[1-9]\d?)$/.test(l.from.port));
  if (!wires.length) return [];
  const settled = new Map(graph.nodes.map(node => [node.id, { node, pending: new Set() }]));
  for (const { to } of graph.links) settled.get(to.node)?.pending.add(to.port);
  const nameOf = id => String(settled.get(id).node.name || settled.get(id).node.type).slice(0, 200);
  const refusals = [];
  for (const { node } of settled.values()) {
    const links = wires.filter(l => l.to.node === node.id && settled.has(l.from.node));
    if (!links.length) continue;
    try {
      checkPicturesPlanned(links, { settled, nameOf, catalog });
      if (node.type === "composite" && graph.links.filter(l => l.to.node === node.id && /^image\d*$/.test(l.to.port)).length === 1
          && links.some(l => l.from.port === "images" && plannedList(settled.get(l.from.node), catalog) === 1)) {
        throw new Error("Composite images needs at least two pictures. Its only input is set to make one.");
      }
    } catch (error) {
      refusals.push({ code: "CANNOT_RUN", nodeId: node.id, type: node.type, message: error.message });
    }
  }
  return refusals;
}
