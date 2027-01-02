// Model replies for tests of the MCP tools. The first version of the game
// stops at the right edge. One unnumbered hunk widens the flag and the other
// misquotes the goal. Only the repair model's diff lets the recorded play win.
export const BUILDER = "fixture/patchling";
export const REPAIR = "tencent/hy4-flash";
export const board = {
  format: "nanoodle-circuit/1", board: { width: 20, height: 10 }, code: "board", status: "passed", compared: true,
  parts: [{ ref: "U1", what: "Seeed Studio XIAO RP2040" }, { ref: "D1", what: "LED" }],
  nets: [{ name: "LIGHT", pins: ["U1.D1", "D1.anode"] }],
};
export const chat = [BUILDER, REPAIR].map(id => ({
  id, capabilities: { vision: true }, context_length: 131072, max_output_tokens: 32768,
  pricing: { prompt: 0.1, completion: 0.2, currency: "USD", unit: "per_million_tokens" },
}));

export const game = `<!doctype html><html><body><canvas id="game" width="960" height="540"></canvas>
<script>
const ctx = document.querySelector("canvas").getContext("2d");
const goal = 1200;
let scene = "title", x = 60, right = false;
addEventListener("keydown", e => {
  if (e.code === "Enter") scene = "play";
  if (e.code === "ArrowRight") right = true;
});
addEventListener("keyup", e => { if (e.code === "ArrowRight") right = false; });
function paint(t) {
  for (let i = 0; i < 24; i++) {
    ctx.fillStyle = "hsl(" + (t / 10 + i * 15) + " 60% 45%)";
    ctx.fillRect(i * 40, 0, 40, 540);
  }
  ctx.fillStyle = "#fff";
  ctx.fillRect(x, 270, 40, 40);
  ctx.fillRect(goal, 240, 8, 100);
}
function tick(t) {
  if (scene === "play" && right) x = Math.min(900, x + 10);
  if (x >= goal) scene = "won";
  paint(t);
  requestAnimationFrame(tick);
}
window.game = {
  state: () => ({ scene, player: { x, y: 270 } }),
  show: name => paint(name === "map" ? 100 : 500),
  plays: [
    { name: "start", steps: [["tap", "Enter"]], check: (_, s) => s.scene === "play" },
    { name: "move", steps: [["tap", "Enter"], ["ArrowRight", 200]], check: (_, s) => s.player.x > 60 },
    { name: "win", seconds: 4, steps: s => s.scene === "title" ? ["Enter"] : s.scene === "won" ? null : ["ArrowRight"],
      check: (_, s) => s.scene === "won" },
  ],
};
requestAnimationFrame(tick);
</script></body></html>`;

const drawing = `window.drawing = {
  width: 64, height: 64, clips: { bounce: { frames: 4, seconds: 1 } },
  draw(ctx, clip, t) {
    ctx.fillStyle = "#cc4422";
    ctx.fillRect(4, 4, 8, 8);
    ctx.fillStyle = "#cc4422";
    const y = 20 + 8 * Math.sin(2 * Math.PI * t);
    ctx.fillRect(20, y, 24, 24);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(24, y + 4, 4, 4);
  }
};`;

// The edit fits two squares. The helper repeats the same numbered change to the moving one.
const red = '    ctx.fillStyle = "#cc4422";';
const blueEdit = `-${red}\n+    ctx.fillStyle = "#2244cc";`;
const moving = drawing.split("\n").lastIndexOf(red) + 1;
const numbered = `@@ -${moving} +${moving} @@\n${blueEdit}`;

const model = `const color = "#cc4422";
window.sculpture = {
  build({ group, box }) {
    return group({ name: "tower" }, box([1, 2, 1], { color }, { at: [0, 1, 0] }));
  },
  clips: {},
};`;

const fence = (language, text) => ["```" + language, text, "```"].join("\n");
export const diff = (file, before, after) => fence("diff", `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${before}\n+${after}`);
export const replies = {
  game: [
    fence("html", game),
    fence("diff", `--- a/index.html
+++ b/index.html
@@
-const oldFinishLine = 2000;
+const goal = 600;
@@
-  ctx.fillRect(goal, 240, 8, 100);
+  ctx.fillRect(goal, 240, 16, 100);`),
    diff("index.html", "const goal = 1200;", "const goal = 600;"),
  ],
  draw2d: [
    fence("js", drawing),
    fence("diff", `--- a/art.js\n+++ b/art.js\n@@\n${blueEdit}`),
    fence("diff", `--- a/art.js\n+++ b/art.js\n${numbered}\n${numbered}`),
  ],
  build3d: [fence("js", model), diff("art.js", 'const color = "#cc4422";', 'const color = "#2244cc";')],
  motiondirector: [diff("motion.json", '  "path": "drift",', '  "path": "orbit",')],
};

const prompts = { game: "Reach the flag", draw2d: "Draw a blue square", build3d: "Build a blue tower", motiondirector: "Move in an orbit" };
export const graph = (type, fields) => ({
  v: 1, links: [],
  nodes: [{ id: "result", type, name: "Result", fields: { model: BUILDER, prompt: prompts[type],
    ...(type === "motiondirector" ? { plan: '{"size":18}' } : { rounds: 1 }), ...fields } }],
});

// A self-contained triangle. Check the original vertices survive the round trip.
export function animatedMesh({ scene = true, triangles = true, jaw = false } = {}) {
  const vertices = Buffer.alloc(36);
  [-1, 0, 0, 1, 0, 0, 0, 1, 0].forEach((value, i) => vertices.writeFloatLE(value, i * 4));
  // Reuse the vertex accessor as a small, nonzero morph delta for the
  // single-control rig. No external models are needed for the speech test.
  const shape = jaw ? { weights: [0], extras: { targetNames: ["jawOpen"] } } : {};
  const primitive = { attributes: { POSITION: 0 }, ...(jaw && { targets: [{ POSITION: 0 }] }) };
  const source = JSON.stringify({
    asset: { version: "2.0", extras: { fixture: "local-mesh-only" } },
    scene: 0, scenes: [{ nodes: scene ? [0] : [] }], nodes: [{ name: "Kite", mesh: 0 }],
    meshes: [{ ...shape, primitives: triangles ? [primitive] : [] }],
    buffers: [{ byteLength: vertices.length }], bufferViews: [{ buffer: 0, byteLength: vertices.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [-1, 0, 0], max: [1, 1, 0] }],
  });
  const json = Buffer.from(source.padEnd(Math.ceil(source.length / 4) * 4));
  const header = Buffer.alloc(20), bin = Buffer.alloc(8);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + vertices.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.write("JSON", 16);
  bin.writeUInt32LE(vertices.length);
  bin.write("BIN", 4);
  return "data:model/gltf-binary;base64," + Buffer.concat([header, json, bin, vertices]).toString("base64");
}

const lift = id => diff("motion.json", '  "move": {}',
  '  "move": ' + JSON.stringify({ [id]: { at: [[0, [0, 0, 0]], [1, [0, 1, 0]]] } }));
export const animationEdits = [lift("n999"), lift("n0")];
export const animatedUpload = (fields = {}) => ({
  v: 1,
  nodes: [
    { id: "source", type: "mupload", name: "Kite", fields: { model: animatedMesh() } },
    { id: "result", type: "animated", name: "Result", fields: { model: BUILDER, prompt: "Lift the kite",
      clip: "Lift", duration: 1.25, loop: true, rounds: 1, ...fields } },
  ],
  links: [{ from: { node: "source", port: "model" }, to: { node: "result", port: "mesh" } }],
});
