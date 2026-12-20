// Billing fields from NanoGPT's image and 3D catalogs and from the public
// clockwork beetle workflow. No network, wallet or external assets.
import { gzipSync } from "node:zlib";

export const T3_CATALOGS = {
  image: [{ id: "meta/muse-image-2", pricing: { per_image: { auto: 0.01, "1:1": 0.01 }, per_image_with_references: 0.01, currency: "USD" } }],
  model3d: [{
    id: "meshy/t3-preview",
    architecture: { input_modalities: ["text", "image"], output_modalities: ["3d"] },
    supported_parameters: { defaults: { topology: "quad", should_texture: true, texture_model: "meshy-7", texture_resolution: "2k",
      enable_pbr: false, enable_rigging: false, enable_animation: false } },
    pricing: { currency: "USD", per_run: 0.80, default_variant: "textured-2k-4k:static", per_run_by_variant: {
      "geometry:static": 0.40, "geometry:rigged": 0.60, "geometry:animated": 0.72,
      "textured-2k-4k:static": 0.80, "textured-2k-4k:rigged": 1, "textured-2k-4k:animated": 1.12,
      "textured-8k:static": 1, "textured-8k:rigged": 1.20, "textured-8k:animated": 1.32,
    } },
  }],
};

export const QUAD_4K = { topology: "quad", target_polycount: 7500, should_texture: true, texture_model: "meshy-7",
  texture_resolution: "4k", enable_pbr: true, target_formats: ["glb", "obj", "fbx"] };
export function beetle(opts = QUAD_4K) {
  return { v: 1, nodes: [
    { id: "note", type: "comment", fields: { text: "Make a clockwork beetle" } },
    { id: "prompt", type: "text", name: "Concept prompt", fields: { text: "A brass beetle" } },
    { id: "concept", type: "image", fields: { model: "meta/muse-image-2", size: "1024x1024" } },
    { id: "mesh", type: "model3d", fields: { model: "meshy/t3-preview", prompt: "", modelOpts: structuredClone(opts) } },
  ], links: [
    { id: "l1", from: { node: "prompt", port: "text" }, to: { node: "concept", port: "prompt" } },
    { id: "l2", from: { node: "concept", port: "image" }, to: { node: "mesh", port: "image" } },
  ] };
}
export const BEETLE_URL = "https://nanoodle.com/#g=" + gzipSync(JSON.stringify(beetle())).toString("base64url");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export function beetleProvider({ failMesh = false } = {}) {
  const requests = [];
  async function fetch(url, init = {}) {
    const path = new URL(url).pathname;
    if (path === "/api/v1/image-models") return Response.json({ data: T3_CATALOGS.image });
    if (path === "/api/v1/3d-models") return Response.json({ data: T3_CATALOGS.model3d });
    if (path === "/v1/images/generations") {
      requests.push(JSON.parse(init.body));
      return Response.json({ data: [{ b64_json: PNG }], cost: 0.01 });
    }
    if (path === "/api/generate-video") {
      requests.push(JSON.parse(init.body));
      if (failMesh) return Response.json({ error: { message: "fixture refused mesh" } }, { status: 400 });
      return Response.json({ runId: "beetle", cost: 0.80 });
    }
    if (path === "/api/video/status") return Response.json({ data: { status: "COMPLETED",
      output: { kind: "3d", format: "glb", model_url: "https://cdn.mock.invalid/beetle.glb" } } });
    if (path === "/beetle.glb") return new Response(Buffer.from("glTFfixture"), { headers: { "content-type": "model/gltf-binary" } });
    return Response.json({ data: [] });
  }
  return { fetch, requests };
}
