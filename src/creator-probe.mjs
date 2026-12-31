/** Size-limited examples for the catalog check only. These never replace
 * a saved file or a customer's arguments, and never enter the public schema. */
import { PROBE_BRIEF } from "./market/catalog.mjs";
import { isHostedMediaType } from "./media-policy.mjs";

const sdk = name => import(new URL("./" + name + ".mjs", import.meta.resolve("nanoodle")));
const [{ emptyWav }, { splitNames }, { deriveSettings }, { GAME_NETWORK_STEPS }] = await Promise.all(
  ["audio-ops", "split-text", "io", "io-specs"].map(sdk)
);

export const isCreatorUpload = type => ["upload", "aupload", "vupload", "mupload", "dupload"].includes(type);

// A silent second, a 16 x 16 black frame and a one-second MP4 made from
// that frame, an empty GLB v2 scene, and a short UTF-8 document. Supplying
// real durations lets the normal cost checks work without remote reads.
const files = {
  audio: "data:audio/wav;base64," + Buffer.from(emptyWav(8000, 1, 8000).bytes).toString("base64"),
  image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGNgGAWjYBTAAAADEAABPywr7AAAAABJRU5ErkJggg==",
  video: "data:video/mp4;base64,AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAwttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAD6AABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACWnRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAD6AAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAA+gAAAAAAAEAAAAAAdJtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAEAAAABAAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAF9bWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABPXN0YmwAAADZc3RzZAAAAAAAAAABAAAAyW1wNHYAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgAAABIAAAAAAAAAAEKTGF2YyBtcGVnNAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAABPZXNkcwAAAAADgICAPgABAASAgIAwIBEAAAAAAw1AAAAAiAWAgIAeAAABsAEAAAG1iRMAAAEAAAABIADEjYgADQCEAhRjBoCAgAECAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAADDUAAAACIAAAAGHN0dHMAAAAAAAAAAQAAAAEAAEAAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAABAAAAAQAAABRzdHN6AAAAAAAAABEAAAABAAAAFHN0Y28AAAAAAAAAAQAAAzcAAAA9dWR0YQAAADVtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAAhpbHN0AAAACGZyZWUAAAAZbWRhdAAAAbMAEAcAAAG2FgUYI9t+",
  model3d: "data:model/gltf-binary;base64,Z2xURgIAAABIAAAANAAAAEpTT057ImFzc2V0Ijp7InZlcnNpb24iOiIyLjAifSwic2NlbmUiOjAsInNjZW5lcyI6W3t9XX0g",
};

// One Text can drive several settings. Prefer the existing sample when
// it fits, then try the SDK choices and shared whole-number range. The
// normal registration check still rejects incompatible destinations.
function networkExample(controls, preferred) {
  const choices = controls.filter(s => s.options && !s.open);
  const numbers = controls.filter(s => s.kind === "number");
  const hasSwitch = controls.some(s => s.kind === "boolean");
  const min = Math.ceil(Math.max(0, ...numbers.map(s => s.min ?? 0)));
  const max = Math.min(...numbers.map(s => s.max ?? Infinity));
  const candidates = [preferred, ...controls.map(s => s.def), ...(choices[0]?.options ?? []), Math.max(1, min), min];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" && typeof candidate !== "number") continue;
    const value = String(candidate).trim();
    if (!value || choices.some(s => !s.options.includes(value))) continue;
    if (hasSwitch && value !== "0" && value !== "1") continue;
    if (numbers.length && (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max)) continue;
    return value;
  }
  return preferred ?? "1";
}

function textExample(graph, nodeId, nodes, settings) {
  const fields = new Set(), controls = [];
  let scalar, network = false;
  for (const { from, to } of graph.links) {
    if (from.node !== nodeId) continue;
    const target = nodes.get(to.node);
    if (!target) continue;
    if (target.type === "split") {
      for (const name of splitNames(target.fields)) fields.add(name);
    } else if (target.type === "compare") scalar = "1";
    else if (to.port === "plan") scalar = "{}";
    else if (isHostedMediaType(target.type) || GAME_NETWORK_STEPS.includes(target.type)) {
      const s = settings.find(s => s.nodeId === target.id && s.field === to.port);
      if (s) controls.push(s);
      if (GAME_NETWORK_STEPS.includes(target.type)) {
        network = true;
        continue;
      }
      const fallback = s?.options?.[0] ?? (s?.kind === "number" ? s.min ?? 1 : "Example");
      scalar = String(s?.def ?? "").trim() || String(fallback);
    }
  }
  // A literal JSON key also covers line numbers and dotted Split names.
  if (fields.size) return JSON.stringify(Object.fromEntries([...fields].map(key => [key, 1])));
  return network ? networkExample(controls, scalar) : scalar;
}

export function creatorProbe(graph, inputs, legacyName, limits) {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  // The SDK normally omits wired settings. Read their unwired defaults
  // only to select representative input values, leaving the graph intact.
  const writers = new Set(inputs.filter(i => ["text", "dupload"].includes(nodes.get(i.inp.nodeId)?.type)).map(i => i.inp.nodeId));
  const settings = deriveSettings({ ...graph, links: graph.links.filter(l => !writers.has(l.from.node)) });
  const samples = new Map(), briefs = [];
  let remaining = limits.maxTotalInputChars;
  for (const { inp, hasDef, optional } of inputs) {
    if (legacyName && inp.key !== legacyName) continue;
    if (isCreatorUpload(nodes.get(inp.nodeId)?.type)) {
      if (hasDef || optional) continue;
      // A text document exposes its contents on a wire too. Its sample
      // must satisfy the same Split or Compare as an ordinary text input.
      const value = inp.kind === "document"
        ? "data:text/plain;base64," + Buffer.from(textExample(graph, inp.nodeId, nodes, settings) ?? "Example").toString("base64")
        : files[inp.kind];
      samples.set(inp.key, value);
      continue;
    }
    if (!legacyName && hasDef) continue;
    const value = inp.options?.[0] ?? textExample(graph, inp.nodeId, nodes, settings);
    if (value == null) briefs.push(inp.key);
    else {
      samples.set(inp.key, value);
      remaining -= value.length;
    }
  }
  // Keep the full brief for one text field. Divide the shared allowance
  // for larger forms instead of creating an over-limit example.
  const length = Math.max(1, Math.floor(remaining / Math.max(1, briefs.length)));
  for (const key of briefs) samples.set(key, PROBE_BRIEF.slice(0, length));
  return Object.fromEntries(samples);
}
