// Only the browser and local files are real. The chat response is scripted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withMakerSlot } from "../src/maker-host.mjs";
import { loadTools } from "../src/tools.mjs";
import { chat, graph, replies } from "./fixtures/patchling.mjs";

const sdk = import.meta.resolve("nanoodle");
const { findChromium, withChromium } = await import(new URL("./chromium.mjs", sdk));
const { openGameHost } = await import(new URL("./game-host.mjs", sdk));
const posix = { skip: process.platform === "win32" };

// Hold all three pipes past the launcher's exit, as a crash reporter might.
// An explicit release keeps the assertions independent of browser speed.
async function launcher(t, real) {
  const dir = await mkdtemp(join(tmpdir(), "maker-pipes-")), file = join(dir, "chrome");
  const env = { NANOODLE_CHROME: file, NANOODLE_CHROME_NO_SANDBOX: undefined, TEST_REAL_BROWSER: real };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(async () => {
    await writeFile(file + ".release", "");
    for (let i = 0; i < 100 && existsSync(file + ".args") && !existsSync(file + ".done"); i++) await delay(20);
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(file, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
(
  i=0
  while [ ! -e "$0.release" ] && [ "$i" -lt 400 ]; do
    sleep 0.05
    i=$((i+1))
  done
  touch "$0.done"
) &
if [ -n "$TEST_REAL_BROWSER" ]; then exec "$TEST_REAL_BROWSER" "$@"; fi
echo "sandbox startup failed" >&2
exit 1
`, { mode: 0o700 });
  return { dir, async recorded() {
    const args = (await readFile(file + ".args", "utf8")).trimEnd().split("\n");
    assert.ok(!existsSync(file + ".done"), "workflow waited for the inherited pipes");
    const profile = args.find(arg => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
    assert.ok(!existsSync(profile), "SDK did not finish removing the browser profile");
    return args;
  } };
}

test("local run_noodle saves a rendered drawing while a browser helper still holds the pipes", posix, async t => {
  const chrome = await findChromium();
  if (!chrome) return t.skip("requires sandboxed Chromium");
  const { dir, recorded } = await launcher(t, chrome);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init?.method !== "POST") return Response.json({ data: chat });
    calls++;
    return Response.json({ choices: [{ message: { content: replies.draw2d[0] } }], cost: 0.0001 });
  });
  const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: "test-key", baseUrl: "http://127.0.0.1:9", log() {} });
  const result = await registry.callTool({ name: "run_noodle", arguments: { graph: graph("draw2d", { rounds: 0 }) } });
  assert.equal(calls, 1);
  const path = result.content.find(c => c.text?.startsWith("Result: saved "))?.text.slice("Result: saved ".length);
  assert.ok(path, JSON.stringify(result.content).slice(0, 500));
  assert.equal((await readFile(path)).readUInt32BE(), 0x89504e47);
  await recorded();
});

test("a local film renderer cleans up its own browser profile on a failed launch", posix, async t => {
  const { recorded } = await launcher(t);
  const render = () => withChromium("Particles", undefined, ({ open }) =>
    open({ page: "index.html", assets: new URL(".", sdk), files: new Map(), api: "drawing" }));
  await assert.rejects(render(), /Chromium exited during startup/);
  assert.ok((await recorded()).includes("--incognito"));
});

test("a hosted maker reports the SDK sandbox error while a browser helper holds the pipes", posix, async t => {
  const { recorded } = await launcher(t);
  const run = () => withMakerSlot(graph("build3d"), () => openGameHost({ three: true }), {});
  await assert.rejects(run(), /Chromium could not start its sandbox/);
  await recorded();
});
