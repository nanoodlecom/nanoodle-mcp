// Check a cold browser separately from the hosted service's timed probes.
// The Game host only receives this local page. No model or account is needed.
import assert from "node:assert/strict";

assert.notEqual(process.env.NANOODLE_CHROME_NO_SANDBOX, "1", "Game requires a sandboxed browser");
const { openGameHost } = await import(new URL("./game-host.mjs", import.meta.resolve("nanoodle")));
const page = `<!doctype html><canvas width="1" height="1"></canvas><script>
  window.__kit = { draw() {
    const gl = document.querySelector("canvas").getContext("webgl2");
    if (!gl) throw new Error("Game needs WebGL 2 to draw a mesh");
    gl.clearColor(1, 0, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const pixel = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return Array.from(pixel);
  } };
</script>`;
console.time("Sandboxed Game WebGL 2 check");
const host = await openGameHost({ three: true, signal: AbortSignal.timeout(30_000) });
try {
  assert.deepEqual(await host.play(page, "draw", []), [255, 0, 255, 255]);
} finally {
  await host.close();
}
console.timeEnd("Sandboxed Game WebGL 2 check");
