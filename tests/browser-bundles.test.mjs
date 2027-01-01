/**
 * The browser bundles the server serves from assets/ are built from sources
 * under src/ (npm run build:near-wallet) and committed. A source change that
 * is not rebuilt ships the old page: payers on a failed_partial run kept
 * reading "Your deposit is being refunded" after S4 changed the page's
 * source (S4 repair 2). This builds the bundles in memory exactly as
 * scripts/build-near-wallet.mjs does and compares them with the committed
 * files. Offline; writes nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ENTRY_POINTS, BUILD_OPTIONS } from "../scripts/browser-bundles.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("all committed browser bundles match their sources (run npm run build:near-wallet after changing them)", { timeout: 120_000 }, async () => {
  const { outputFiles } = await build({ ...BUILD_OPTIONS, absWorkingDir: ROOT, entryPoints: ENTRY_POINTS, write: false, logLevel: "silent" });
  assert.equal(outputFiles.length, Object.keys(ENTRY_POINTS).length);
  for (const name of Object.keys(ENTRY_POINTS)) {
    const built = outputFiles.find((f) => f.path.endsWith(`/assets/${name}.js`));
    assert.ok(built, `${name}.js was built`);
    const committed = await readFile(new URL(`../assets/${name}.js`, import.meta.url));
    // Sizes first, then a boolean: a mismatch never prints two 70 kB bundles.
    assert.equal(committed.length, built.contents.length, `assets/${name}.js is stale: run npm run build:near-wallet`);
    assert.equal(Buffer.compare(committed, Buffer.from(built.contents)), 0, `assets/${name}.js is stale: run npm run build:near-wallet`);
  }
});
