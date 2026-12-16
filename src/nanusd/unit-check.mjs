/**
 * The NanoUSD unit check: the go/no-go for turning the rail on (design S7).
 *
 * Every amount on this rail is converted through one constant, 10^30 raw per
 * NANUSD (units.mjs), the stock Nano value the NanUSD fork is assumed to keep.
 * Nothing in this repository can prove it: only a transfer made on the live
 * network by a wallet that shows NANUSD amounts can. So the flag
 * (NANOODLE_NANUSD_ENABLED=1) turns the door on only when the operator has
 * recorded that check:
 *
 *   1. From a wallet that shows NANUSD amounts (NanChat, Nanswap), send
 *      exactly 0.01 NANUSD, as that wallet states it, to the merchant account
 *      (from the merchant account itself, a self-transfer, or any account the
 *      operator holds).
 *   2. Run scripts/nanusd-unit-check.mjs with the send's block hash. It reads
 *      the block from the node: a confirmed send to the merchant of exactly
 *      10^28 raw (0.01 at 10^30) is recorded in <state dir>/nanusd-unit-check.json,
 *      private to the server's user. Any other amount records nothing and
 *      says what the node moved: the units in units.mjs must change first.
 *
 * At every start with the flag on, the door reads that record and confirms it
 * on the node again (unitCheckRefusal): no record, a record for another
 * merchant, another unit or another amount, a block the node does not show as
 * that confirmed send, or a node that cannot be asked, and the door stays off
 * (/nanusd/health 503) with the reason in its log. A record cannot be written
 * by setting a variable, in an env file or otherwise.
 */
import { join } from "node:path";
import { writePrivateStateSync } from "../private-state.mjs";
import { readPrivateText } from "../sale/json-store.mjs";
import { parseNanusdAddress, nanusdAddressFromPublicKey } from "./address.mjs";
import { RAW_EXPONENT_UNVERIFIED, usdToRaw } from "./units.mjs";

export const UNIT_CHECK_FILE = "nanusd-unit-check.json";
export const UNIT_CHECK_KIND = "nanusd-unit-check";
export const UNIT_CHECK_VERSION = 1;
/** The transfer the check is made with, as the paying wallet states it. */
export const UNIT_CHECK_USD = "0.01";
const MAX_RECORD_BYTES = 64 * 1024;
const HASH = /^[0-9A-Fa-f]{64}$/;

export class UnitCheckError extends Error {
  constructor(code, message) { super(message); this.name = "UnitCheckError"; this.code = code; }
}

/** The account a node's block_info names as a send's destination, or null. */
function destinationOf(contents) {
  if (!contents || typeof contents !== "object") return null;
  if (typeof contents.link_as_account === "string") {
    // The fork may print its own prefix or Nano's: the public key is what counts.
    const a = contents.link_as_account.replace(/^(nano|xrb)_/, "usd_");
    try { parseNanusdAddress(a); return a; } catch { return null; }
  }
  if (typeof contents.link === "string" && HASH.test(contents.link)) {
    try { return nanusdAddressFromPublicKey(contents.link.toLowerCase()); } catch { return null; }
  }
  return null;
}

/**
 * Read a send block from the node and hold it to the check: confirmed, a send,
 * to `merchant`, of exactly 0.01 NANUSD at this build's unit. Returns what the
 * record keeps; throws UnitCheckError saying what does not hold.
 */
export async function verifyUnitTransfer({ rpc, merchant, block }) {
  if (typeof block !== "string" || !HASH.test(block)) throw new UnitCheckError("UNIT_CHECK_BLOCK", "the block hash must be 64 hexadecimal characters");
  parseNanusdAddress(merchant);
  let info;
  try { info = await rpc.blockInfo(block.toUpperCase()); } catch (e) {
    throw new UnitCheckError("UNIT_CHECK_NODE", `the NanUSD node could not show block ${block} (${String(e?.message || e).slice(0, 200)})`);
  }
  let contents = info?.contents;
  if (typeof contents === "string") { try { contents = JSON.parse(contents); } catch { contents = null; } }
  if (String(info?.confirmed) !== "true") throw new UnitCheckError("UNIT_CHECK_UNCONFIRMED", `block ${block} is not confirmed on the node yet; wait and run the check again`);
  if (info.subtype !== "send") throw new UnitCheckError("UNIT_CHECK_NOT_SEND", `block ${block} is not a send`);
  const to = destinationOf(contents);
  if (to !== merchant) throw new UnitCheckError("UNIT_CHECK_DESTINATION", `block ${block} sends to ${to ?? "an account this check cannot read"}, not to the merchant ${merchant}`);
  if (typeof info.amount !== "string" || !/^[0-9]{1,60}$/.test(info.amount)) throw new UnitCheckError("UNIT_CHECK_AMOUNT", `the node gave no amount for block ${block}`);
  const amount = BigInt(info.amount), expected = usdToRaw(UNIT_CHECK_USD);
  if (amount !== expected) {
    throw new UnitCheckError("UNIT_MISMATCH", `the node moved ${amount} raw in block ${block}; a send of ${UNIT_CHECK_USD} NANUSD at this build's unit ` +
      `(10^${RAW_EXPONENT_UNVERIFIED} raw per NANUSD, src/nanusd/units.mjs) moves ${expected} raw. If the paying wallet showed exactly ` +
      `${UNIT_CHECK_USD} NANUSD, the unit is different: change units.mjs before this rail takes any payment. Nothing was recorded.`);
  }
  return { block: block.toUpperCase(), from: String(info.block_account ?? ""), amountRaw: amount.toString(), sentAt: String(info.local_timestamp ?? "") };
}

/** Verify the transfer and write the record (scripts/nanusd-unit-check.mjs). Returns the record. */
export async function recordUnitCheck({ rpc, merchant, block, stateDir, now = Date.now }) {
  const verified = await verifyUnitTransfer({ rpc, merchant, block });
  const record = {
    v: UNIT_CHECK_VERSION, kind: UNIT_CHECK_KIND, network: "NanUSD", merchant,
    rawExponent: RAW_EXPONENT_UNVERIFIED, usd: UNIT_CHECK_USD, ...verified, checkedAt: new Date(now()).toISOString(),
  };
  writePrivateStateSync(join(stateDir, UNIT_CHECK_FILE), JSON.stringify(record, null, 2) + "\n");
  return record;
}

/**
 * Why the door must stay off, or null when the recorded unit check holds for
 * this merchant and this build's unit and the node still shows its transfer.
 * Returns { reason, detail }: `reason` names no path (callers of the door are
 * told it), `detail` is the same with the record's path and the error, for
 * the operator's log only (null when there is nothing more to say).
 */
export async function unitCheckRefusal({ stateDir, merchant, rpc }) {
  const file = join(stateDir, UNIT_CHECK_FILE);
  const how = `send exactly ${UNIT_CHECK_USD} NANUSD to ${merchant} from a wallet that shows NANUSD amounts, then run scripts/nanusd-unit-check.mjs (docs/nanusd-payments.md)`;
  const refuse = (reason, detail = null) => ({ reason, detail });
  let text;
  try { text = readPrivateText(file, MAX_RECORD_BYTES); } catch (e) {
    return refuse(`the NanoUSD unit check record cannot be read (${e?.code || "unreadable"}); record the check again: ${how}`,
      `the NanoUSD unit check record ${file} cannot be read (${String(e?.message || e).slice(0, 300)})`);
  }
  if (text === null) return refuse(`the NanoUSD unit check has not been recorded — the rail stays off until it is: ${how}`);
  let r;
  try { r = JSON.parse(text); } catch {
    return refuse(`the NanoUSD unit check record is not valid JSON; record the check again: ${how}`, `the NanoUSD unit check record ${file} is not valid JSON`);
  }
  if (!r || typeof r !== "object" || r.v !== UNIT_CHECK_VERSION || r.kind !== UNIT_CHECK_KIND || r.network !== "NanUSD") {
    return refuse(`the NanoUSD unit check record is not one this release reads; record the check again: ${how}`, `${file} is not a unit check this release reads`);
  }
  if (r.merchant !== merchant) return refuse(`the recorded unit check is for ${String(r.merchant).slice(0, 80)}, not this merchant ${merchant}; record the check again: ${how}`);
  if (r.rawExponent !== RAW_EXPONENT_UNVERIFIED || r.usd !== UNIT_CHECK_USD || r.amountRaw !== usdToRaw(UNIT_CHECK_USD).toString()) {
    return refuse(`the recorded unit check was made for another unit than this build's (10^${RAW_EXPONENT_UNVERIFIED} raw per NANUSD); record the check again: ${how}`);
  }
  try {
    const again = await verifyUnitTransfer({ rpc, merchant, block: r.block });
    if (again.from !== r.from) return refuse(`the recorded unit check names a sender the node does not show for block ${r.block}; record the check again: ${how}`);
  } catch (e) {
    // The node's own words, which name no path of this server's.
    return refuse(`the recorded unit check could not be confirmed on the NanUSD node (${String(e?.message || e).slice(0, 240)}) — the rail stays off`);
  }
  return null;
}
