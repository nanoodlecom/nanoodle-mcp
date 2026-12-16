#!/usr/bin/env node
/**
 * Record the NanoUSD unit check: the go/no-go that lets NANOODLE_NANUSD_ENABLED=1
 * turn the door on (src/nanusd/unit-check.mjs, docs/nanusd-payments.md).
 *
 *   node scripts/nanusd-unit-check.mjs --out <dir> --block <hash> [--env-file <file>] [--json]
 *
 * Before running it: from a wallet that shows NANUSD amounts, send exactly
 * 0.01 NANUSD, as that wallet states it, to the merchant account (a
 * self-transfer from the merchant itself is fine). Then pass that send's block
 * hash. The script asks the node named by NANUSD_RPC_URL for the block and
 * records it in <dir>/nanusd-unit-check.json (the server's --out directory)
 * only when it is a confirmed send to the merchant of exactly 10^28 raw, the
 * amount 0.01 NANUSD is at this build's unit (10^30 raw per NANUSD). Any other
 * amount records nothing, and says what the node moved.
 *
 * The merchant is NANUSD_MERCHANT, or the account of NANUSD_MERCHANT_SEED /
 * NANUSD_MERCHANT_KEY, read from the environment or from --env-file (the
 * server's own file); a secret is used only to derive the account and is never
 * printed. It sends, signs and spends nothing.
 *
 * Exit codes: 0 recorded; 1 the block does not prove the unit (nothing
 * recorded); 2 a usage or configuration problem, or the node could not be asked.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { envFileEntry } from "../src/env-file.mjs";
import { createNanusdRpc, createHttpTransport } from "../src/nanusd/rpc.mjs";
import { resolveWalletKey, nanusdAddressForSecret } from "../src/nanusd/wallet.mjs";
import { parseNanusdAddress } from "../src/nanusd/address.mjs";
import { recordUnitCheck, UNIT_CHECK_FILE, UNIT_CHECK_USD } from "../src/nanusd/unit-check.mjs";

const USAGE = "usage: nanusd-unit-check.mjs --out <dir> --block <hash> [--env-file <file>] [--json]\n";
/** Problems the operator fixes and runs again, versus a node that showed something else. */
const NODE_CODES = new Set(["UNIT_CHECK_NODE"]);

/** The merchant this server would run with, from the same settings the server reads. */
export function merchantFrom(env) {
  const secret = resolveWalletKey({ privateKey: env.NANUSD_MERCHANT_KEY || undefined, seed: env.NANUSD_MERCHANT_SEED || undefined });
  const derived = secret ? nanusdAddressForSecret(secret) : null;
  const named = env.NANUSD_MERCHANT || null;
  if (named) parseNanusdAddress(named);
  if (derived && named && derived !== named) throw new Error(`NANUSD_MERCHANT (${named}) does not match the account of the merchant secret (${derived})`);
  return derived || named;
}

export async function main(argv, { env = process.env, transport = null, out = process.stdout, err = process.stderr } = {}) {
  let dir = null, block = null, envFile = null, json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out" || argv[i] === "--state") dir = argv[++i];
    else if (argv[i] === "--block") block = argv[++i];
    else if (argv[i] === "--env-file") envFile = argv[++i];
    else if (argv[i] === "--json") json = true;
    else { err.write(`unknown argument ${argv[i]}\n${USAGE}`); return 2; }
  }
  if (!dir || !block) { err.write(USAGE); return 2; }
  const settings = { ...env };
  if (envFile) {
    let text;
    try { text = readFileSync(envFile, "utf8"); } catch (e) { err.write(`nanusd-unit-check: cannot read ${envFile}: ${e?.message || e}\n`); return 2; }
    for (const name of ["NANUSD_RPC_URL", "NANUSD_MERCHANT_SEED", "NANUSD_MERCHANT_KEY", "NANUSD_MERCHANT"]) {
      const v = envFileEntry(text, name); if (v !== undefined) settings[name] = v;
    }
  }
  let merchant;
  try { merchant = merchantFrom(settings); } catch (e) { err.write(`nanusd-unit-check: ${e?.message || e}\n`); return 2; }
  if (!merchant) { err.write("nanusd-unit-check: no merchant: set NANUSD_MERCHANT, NANUSD_MERCHANT_SEED or NANUSD_MERCHANT_KEY\n"); return 2; }
  if (!transport && !settings.NANUSD_RPC_URL) { err.write("nanusd-unit-check: NANUSD_RPC_URL is not set: the check reads the block from the NanUSD node\n"); return 2; }
  const rpc = createNanusdRpc({ transport: transport ?? createHttpTransport(settings.NANUSD_RPC_URL) });
  try {
    const record = await recordUnitCheck({ rpc, merchant, block, stateDir: dir });
    out.write((json ? JSON.stringify({ ok: true, record }) : [
      `Recorded: block ${record.block} sent ${record.amountRaw} raw to ${merchant}, which is ${UNIT_CHECK_USD} NANUSD at 10^${record.rawExponent} raw per NANUSD.`,
      `The record is ${dir.replace(/\/+$/, "")}/${UNIT_CHECK_FILE}. NANOODLE_NANUSD_ENABLED=1 can now turn the door on (it confirms the block on the node at every start).`,
    ].join("\n")) + "\n");
    return 0;
  } catch (e) {
    const code = e?.code || "";
    if (json) out.write(JSON.stringify({ ok: false, code, message: String(e?.message || e) }) + "\n");
    else err.write(`nanusd-unit-check: NOT recorded: ${e?.message || e}\n`);
    return code.startsWith("UNIT_") && !NODE_CODES.has(code) ? 1 : 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = await main(process.argv.slice(2));
