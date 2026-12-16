// Test helper (not a test file): what an operator does before the NanoUSD flag
// can turn the door on (src/nanusd/unit-check.mjs), against a mock node. The
// operator's 0.01 NANUSD transfer lands on the mock chain long before any
// quote, and the record is written by the same function the operator's script
// calls (scripts/nanusd-unit-check.mjs).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createNanusdRpc } from "../../src/nanusd/rpc.mjs";
import { nanusdAddressForSecret, resolveWalletKey } from "../../src/nanusd/wallet.mjs";
import { recordUnitCheck } from "../../src/nanusd/unit-check.mjs";
import { usdToRaw } from "../../src/nanusd/units.mjs";

export const OPERATOR_SEED = "33".repeat(32);

/**
 * A state directory with a recorded unit check for the merchant of `seed`, on
 * `node` (a createMockNanusdNode). Returns the directory.
 */
export async function recordedDoorState(node, { seed = "11".repeat(32), stateDir = null } = {}) {
  const dir = stateDir ?? mkdtempSync(join(tmpdir(), "nanusd-door-state-"));
  const merchant = nanusdAddressForSecret(resolveWalletKey({ seed }));
  const operator = nanusdAddressForSecret(resolveWalletKey({ seed: OPERATOR_SEED }));
  const block = createHash("sha256").update(`unit-check:${dir}`).digest("hex").toUpperCase();
  // Sent long ago (the node's time for it is 1970): it can never pay a quote.
  node.injectSend({ hash: block, from: operator, to: merchant, amountRaw: usdToRaw("0.01").toString(), timestamp: 1 });
  await recordUnitCheck({ rpc: createNanusdRpc({ transport: node.transport }), merchant, block, stateDir: dir });
  return dir;
}
