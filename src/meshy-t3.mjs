// NanoGPT /api/v1/3d-models, meshy/t3-preview. The SDK sends modelOpts as
// top-level request fields. Only accept known, typed controls for this model.
import { isDeepStrictEqual } from "node:util";
import { knownUsd } from "./usd.mjs";

export const T3 = "meshy/t3-preview";
const formats = new Set(["glb", "obj", "fbx", "stl", "usdz", "3mf"]);
const flag = v => typeof v === "boolean";
const rules = {
  topology: v => v === "quad" || v === "triangle",
  target_polycount: v => Number.isInteger(v) && v >= 100 && v <= 30000,
  auto_polycount: flag,
  should_texture: flag,
  texture_model: v => v === "meshy-7" || v === "meshy-6-lite",
  texture_resolution: v => ["2k", "4k", "8k"].includes(v),
  enable_pbr: flag,
  target_formats: v => Array.isArray(v) && v.length <= formats.size && v.includes("glb") &&
    v.every(f => formats.has(f)) && new Set(v).size === v.length,
  pose_mode: v => ["", "a-pose", "t-pose"].includes(v),
  enable_rigging: flag,
  rigging_height_meters: v => Number.isFinite(v) && v >= 0.01,
  include_fingers: flag,
  enable_animation: flag,
  animation_action_id: v => Number.isInteger(v) && v >= 0 && v <= 696,
  enable_prompt_expansion: flag,
};
export const t3Fields = Object.keys(rules).join(", ");

/** Check both caller options and the complete set after binding catalog defaults. */
export function t3Problem(opts, hasImage) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) return "use an object of Meshy T3 settings";
  for (const k of Object.keys(opts)) {
    if (!Object.hasOwn(rules, k)) return 'remove unsupported Meshy T3 option "' + k.slice(0, 80) + '"';
    if (!rules[k](opts[k])) {
      if (k === "target_formats") return "target_formats must include glb and list each format only once (glb, obj, fbx, stl, usdz, 3mf)";
      return 'check the value of "' + k + '" against the Meshy T3 settings';
    }
  }
  if (opts.topology !== "triangle" && opts.target_polycount > 15000) return "quad target_polycount must be between 100 and 15000";
  if (opts.auto_polycount && (!hasImage || opts.target_polycount != null)) return "auto_polycount needs an image and no target_polycount";
  if (opts.enable_prompt_expansion && hasImage) return "enable_prompt_expansion requires text input";
  if (opts.should_texture !== false && opts.texture_model === "meshy-6-lite" && (opts.texture_resolution ?? "2k") !== "2k")
    return "choose meshy-7 for 4K or 8K textures";
  if (opts.enable_animation && !opts.enable_rigging) return "enable_animation requires enable_rigging";
  if (opts.include_fingers && opts.topology !== "triangle") return "include_fingers requires triangle topology";
  return null;
}

/** Make the provider request carry the priced tier even if a provider default changes. */
export function bindT3(opts, entry) {
  const sp = entry?.supported_parameters;
  const bound = { ...opts };
  for (const k of ["should_texture", "texture_resolution", "enable_rigging", "enable_animation"]) {
    if (!Object.hasOwn(bound, k)) bound[k] = sp?.defaults?.[k] ?? sp?.parameters?.[k]?.default;
  }
  return bound;
}

const motionOf = opts => opts.enable_animation ? "animated" : opts.enable_rigging ? "rigged" : "static";

// The server also checks the selected raw USD entry. A boolean or an array
// that happens to coerce to a positive number must never authorize a sale.
export function t3Price(pricing, opts) {
  const surface = !opts.should_texture ? "geometry" : opts.texture_resolution === "8k" ? "textured-8k" : "textured-2k-4k";
  const key = surface + ":" + motionOf(opts);
  const rows = pricing.per_run_by_variant;
  return pricing.currency === "USD" && rows && Object.hasOwn(rows, key) ? knownUsd(rows[key]) : null;
}

/** Match the whole option set, including the export list. Inputs come from the engine. */
export function t3Matches(body, expected) {
  const { model, prompt, imageDataUrl, ...options } = body;
  return model === T3 && isDeepStrictEqual(options, expected);
}

export function t3Basis(opts) {
  const surface = opts.should_texture
    ? opts.texture_resolution.toUpperCase() + " textures" + (opts.enable_pbr ? " with PBR" : "")
    : "geometry only";
  return "one " + motionOf(opts) + (opts.topology ? " " + opts.topology : "") + " mesh, " + surface;
}
