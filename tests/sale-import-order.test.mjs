/**
 * The sale core's modules load in any order (S6 verifier low item: an import
 * cycle). words.mjs was reached through terms -> near/amount -> gate.mjs ->
 * words, and gate.mjs built a word list from words.mjs's RUN_FAILED at its top
 * level: a process whose first import was words.mjs read RUN_FAILED before
 * words.mjs had run, and threw. Each module here is imported FIRST, in a fresh
 * process, so one test's imports cannot hide another's cycle. Offline.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const FIRST = [
  "src/sale/words.mjs",
  "src/sale/terms.mjs",
  "src/sale/salvage.mjs",
  "src/sale/workflow-sale.mjs",
  "src/near/amount.mjs",
  "src/gate.mjs",
];

for (const rel of FIRST) {
  test(`${rel} loads first in a fresh process, and gate.mjs still loads after it`, { timeout: 30_000 }, () => {
    // The script imports the module, then gate.mjs (which reads words.mjs), and prints what loaded.
    const script = `
      const first = await import(${JSON.stringify(pathToFileURL(join(root, rel)).href)});
      const gate = await import(${JSON.stringify(pathToFileURL(join(root, "src/gate.mjs")).href)});
      const words = await import(${JSON.stringify(pathToFileURL(join(root, "src/sale/words.mjs")).href)});
      console.log(JSON.stringify({ first: Object.keys(first).length, gate: typeof gate.createChargeGate, runFailed: Object.keys(words.RUN_FAILED).length }));
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 25_000, maxBuffer: 1 << 20 });
    assert.equal(r.status, 0, `importing ${rel} first failed: ${String(r.stderr).slice(0, 400)}`);
    const out = JSON.parse(String(r.stdout).trim().split("\n").at(-1));
    assert.ok(out.first > 0);
    assert.equal(out.gate, "function");
    assert.ok(out.runFailed > 0);
  });
}
