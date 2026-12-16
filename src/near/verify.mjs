/**
 * Read a payment transaction from RPC and check its shape: final, successful,
 * exactly one native Transfer to the merchant. Amount, expiry and age policy
 * belong to the caller (the gate), not here.
 *
 * The payer is the transaction's signer_id read from the chain. The caller's
 * claimed sender only routes the lookup: public RPCs answer `tx` even when the
 * sender is wrong, so the claim proves nothing.
 */
import { assertNearAccountId, isNearAccountId } from "./account.mjs";
import { base58Decode } from "./base58.mjs";
import { NearError } from "./errors.mjs";
import { hasFtTransfer } from "./ft.mjs";
import { nearBlockTime } from "./freshness.mjs";

const TRANSPORT = new Set(["RPC_HTTP", "RPC_TIMEOUT", "RPC_BAD_RESPONSE"]);
const NOT_FOUND = new Set(["UNKNOWN_TRANSACTION", "TIMEOUT_ERROR"]);

function hasKey(obj, key) {
  return obj !== null && typeof obj === "object" && Object.hasOwn(obj, key);
}

/**
 * The explicit wallet lookup waits for finality with a 40-second default.
 * A receipt discovered in a finalized block uses an immediate history lookup
 * with the RPC timeout and still requires a FINAL transaction outcome.
 */
export async function readPaymentTransfer({ rpc, txHash, senderId, merchantId, tokenContract = null, txTimeoutMs,
  receiptDiscovered = false }) {
  base58Decode(txHash, 32);
  assertNearAccountId(senderId);
  assertNearAccountId(merchantId);
  const timeoutMs = txTimeoutMs === undefined && !receiptDiscovered ? 40_000 : txTimeoutMs;

  let r;
  try {
    r = await rpc.txStatus({ txHash, senderId, waitUntil: receiptDiscovered ? "NONE" : "FINAL", timeoutMs,
      ...(receiptDiscovered && { receiptDiscovered }) });
  } catch (e) {
    if (NOT_FOUND.has(e?.code)) throw new NearError("TX_NOT_FOUND", `transaction ${txHash} was not found as final on this network`, { cause: e });
    if (TRANSPORT.has(e?.code)) throw new NearError("RPC_UNAVAILABLE", "the NEAR RPC could not be reached; try again", { cause: e });
    throw e;
  }
  if (!r || typeof r !== "object") throw new NearError("RPC_UNAVAILABLE", "the NEAR RPC returned no transaction");
  if (r.final_execution_status !== "FINAL") {
    throw new NearError("TX_NOT_FINAL", `transaction ${txHash} is not final yet (${String(r.final_execution_status)})`);
  }
  if (!hasKey(r.status, "SuccessValue")) throw new NearError("TX_FAILED", `transaction ${txHash} did not succeed`);
  const receipts = Array.isArray(r.receipts_outcome) ? r.receipts_outcome : [];
  if (receipts.some((ro) => hasKey(ro?.outcome?.status, "Failure"))) {
    throw new NearError("TX_FAILED", `transaction ${txHash} has a failed receipt`);
  }
  const tx = r.transaction;
  if (!tx || tx.hash !== txHash) throw new NearError("TX_MISMATCH", "the RPC returned a different transaction than the one asked for");
  const actions = tx.actions;
  let deposit = Array.isArray(actions) && actions.length === 1 && actions[0] && typeof actions[0] === "object"
    && Object.keys(actions[0]).length === 1 && hasKey(actions[0], "Transfer")
    ? actions[0].Transfer?.deposit
    : undefined;
  const payer = assertNearAccountId(tx.signer_id);
  if (tokenContract) {
    const call = Array.isArray(actions) && actions.length === 1 && Object.keys(actions[0] || {}).join(",") === "FunctionCall" ? actions[0].FunctionCall : null;
    if (tx.receiver_id !== tokenContract) throw new NearError("WRONG_RECEIVER", "The payment was not sent to the quoted USDC contract");
    let args;
    try {
      if (typeof call?.args !== "string" || call.args.length > 8192 || Buffer.from(call.args, "base64").toString("base64") !== call.args) throw new Error();
      args = JSON.parse(Buffer.from(call.args, "base64").toString("utf8"));
    } catch { throw new NearError("NOT_A_SINGLE_TRANSFER", "The payment must be one USDC ft_transfer call"); }
    if (call.method_name !== "ft_transfer" || call.deposit !== "1" || typeof args?.amount !== "string"
      || !/^[1-9]\d{0,38}$/.test(args.amount) || BigInt(args.amount) >= 1n << 128n) {
      throw new NearError("NOT_A_SINGLE_TRANSFER", "The payment must be one USDC ft_transfer with exactly 1 yoctoNEAR attached");
    }
    if (args.receiver_id !== merchantId) throw new NearError("WRONG_RECEIVER", "The USDC transfer pays a different account");
    if (!hasFtTransfer(r, { tokenContract, from: payer, to: merchantId, amount: args.amount })) {
      throw new NearError("TX_FAILED", "The USDC contract did not emit the exact quoted transfer");
    }
    deposit = args.amount;
  } else if (typeof deposit !== "string" || !/^\d+$/.test(deposit)) {
    throw new NearError("NOT_A_SINGLE_TRANSFER", `transaction ${txHash} is not exactly one native NEAR transfer`);
  }
  if (!tokenContract && tx.receiver_id !== merchantId) {
    throw new NearError("WRONG_RECEIVER", `transaction ${txHash} pays ${String(tx.receiver_id)}, not ${merchantId}`);
  }

  const blockHash = r.transaction_outcome?.block_hash;
  if (typeof blockHash !== "string" || !blockHash) throw new NearError("RPC_UNAVAILABLE", "the RPC returned no block for the transaction");
  let blockTimeMs;
  try {
    const block = await rpc.block({ blockId: blockHash });
    if (block?.header?.hash !== blockHash) throw new NearError("RPC_BAD_RESPONSE", "NEAR RPC returned a different transaction block");
    blockTimeMs = nearBlockTime(block);
  } catch (e) {
    throw new NearError("RPC_UNAVAILABLE", "could not read the transaction's block; try again", { cause: e });
  }

  return {
    txHash,
    payer,
    receiver: tokenContract ? merchantId : tx.receiver_id,
    amountYocto: BigInt(deposit),
    ...(tokenContract ? { asset: "usdc", tokenContract } : {}),
    blockHash,
    blockTimeMs,
  };
}

/**
 * Read a FINAL, successful transaction that moved money to the merchant in a
 * form a quote cannot accept: several native Transfer actions, or a token
 * transfer. The gate returns such money to its signer instead of keeping it.
 *
 *   asset "near"   only native Transfer actions to the merchant, summed
 *   asset "usdc"   ft_transfer calls on `usdcToken` to the merchant, proven by its events
 *   asset "token"  the same on any other contract: recorded, never credited as USDC
 *
 * Anything else (a contract call, a mixed batch, a transfer to someone else,
 * the merchant's own transactions) is not money this server can account for
 * and is refused as before. Amount and quote policy belong to the caller.
 */
export async function readMerchantDeposit({ rpc, txHash, senderId, merchantId, usdcToken = null, txTimeoutMs,
  receiptDiscovered = false }) {
  base58Decode(txHash, 32);
  assertNearAccountId(senderId);
  assertNearAccountId(merchantId);
  const timeoutMs = txTimeoutMs === undefined && !receiptDiscovered ? 40_000 : txTimeoutMs;
  let r;
  try {
    r = await rpc.txStatus({ txHash, senderId, waitUntil: receiptDiscovered ? "NONE" : "FINAL", timeoutMs,
      ...(receiptDiscovered && { receiptDiscovered }) });
  } catch (e) {
    if (NOT_FOUND.has(e?.code)) throw new NearError("TX_NOT_FOUND", `transaction ${txHash} was not found as final on this network`, { cause: e });
    if (TRANSPORT.has(e?.code)) throw new NearError("RPC_UNAVAILABLE", "the NEAR RPC could not be reached; try again", { cause: e });
    throw e;
  }
  if (!r || typeof r !== "object") throw new NearError("RPC_UNAVAILABLE", "the NEAR RPC returned no transaction");
  if (r.final_execution_status !== "FINAL") throw new NearError("TX_NOT_FINAL", `transaction ${txHash} is not final yet`);
  if (!hasKey(r.status, "SuccessValue")) throw new NearError("TX_FAILED", `transaction ${txHash} did not succeed`);
  const receipts = Array.isArray(r.receipts_outcome) ? r.receipts_outcome : [];
  if (receipts.some((ro) => hasKey(ro?.outcome?.status, "Failure"))) throw new NearError("TX_FAILED", `transaction ${txHash} has a failed receipt`);
  const tx = r.transaction;
  if (!tx || tx.hash !== txHash) throw new NearError("TX_MISMATCH", "the RPC returned a different transaction than the one asked for");
  const payer = assertNearAccountId(tx.signer_id);
  const actions = Array.isArray(tx.actions) && tx.actions.length > 0 && tx.actions.length <= 100 ? tx.actions : null;
  const only = (kind) => actions && actions.every((a) => a && typeof a === "object" && Object.keys(a).length === 1 && hasKey(a, kind));
  // The merchant's own transactions (refunds, sweeps) are never customer money.
  if (payer === merchantId) throw new NearError("NOT_A_SINGLE_TRANSFER", `transaction ${txHash} was signed by the merchant`);
  let asset, tokenContract = null, amount = 0n;
  if (tx.receiver_id === merchantId) {
    if (!only("Transfer")) throw new NearError("NOT_A_SINGLE_TRANSFER", `transaction ${txHash} is not made of native NEAR transfers`);
    for (const a of actions) {
      const deposit = a.Transfer?.deposit;
      if (typeof deposit !== "string" || !/^\d{1,39}$/.test(deposit)) throw new NearError("NOT_A_SINGLE_TRANSFER", `transaction ${txHash} has an unreadable transfer`);
      amount += BigInt(deposit);
    }
    asset = "near";
  } else {
    if (!only("FunctionCall") || !isNearAccountId(tx.receiver_id)) throw new NearError("WRONG_RECEIVER", `transaction ${txHash} does not pay ${merchantId}`);
    for (const { FunctionCall: call } of actions) {
      let args;
      try {
        if (typeof call?.args !== "string" || call.args.length > 8192 || Buffer.from(call.args, "base64").toString("base64") !== call.args) throw new Error();
        args = JSON.parse(Buffer.from(call.args, "base64").toString("utf8"));
      } catch { throw new NearError("NOT_A_SINGLE_TRANSFER", `transaction ${txHash} has an unreadable token call`); }
      if (call.method_name !== "ft_transfer" || call.deposit !== "1" || args?.receiver_id !== merchantId
        || typeof args.amount !== "string" || !/^[1-9]\d{0,38}$/.test(args.amount) || BigInt(args.amount) >= 1n << 128n) {
        throw new NearError("WRONG_RECEIVER", `transaction ${txHash} is not a token transfer to ${merchantId}`);
      }
      amount += BigInt(args.amount);
    }
    tokenContract = tx.receiver_id;
    // Only the contract's own events prove what moved; the call arguments alone do not.
    if (ftTransferred(r, { tokenContract, from: payer, to: merchantId }) !== amount) {
      throw new NearError("TX_FAILED", `transaction ${txHash} did not emit the token transfers it requested`);
    }
    asset = tokenContract === usdcToken ? "usdc" : "token";
  }
  const blockHash = r.transaction_outcome?.block_hash;
  if (typeof blockHash !== "string" || !blockHash) throw new NearError("RPC_UNAVAILABLE", "the RPC returned no block for the transaction");
  let blockTimeMs;
  try {
    const block = await rpc.block({ blockId: blockHash });
    if (block?.header?.hash !== blockHash) throw new NearError("RPC_BAD_RESPONSE", "NEAR RPC returned a different transaction block");
    blockTimeMs = nearBlockTime(block);
  } catch (e) {
    throw new NearError("RPC_UNAVAILABLE", "could not read the transaction's block; try again", { cause: e });
  }
  return { txHash, payer, asset, ...(tokenContract ? { tokenContract } : {}), amountYocto: amount,
    actions: actions.length, blockHash, blockTimeMs };
}

/** Sum of the nep141 transfers `tokenContract` itself logged from `from` to `to`. */
function ftTransferred(result, { tokenContract, from, to }) {
  let total = 0n;
  for (const receipt of result.receipts_outcome || []) {
    if (receipt.outcome?.executor_id !== tokenContract) continue;
    for (const line of receipt.outcome.logs || []) {
      if (typeof line !== "string" || !line.startsWith("EVENT_JSON:")) continue;
      let event;
      try { event = JSON.parse(line.slice(11)); } catch { continue; }
      if (event.standard !== "nep141" || event.event !== "ft_transfer" || !Array.isArray(event.data)) continue;
      for (const entry of event.data) {
        if (entry?.old_owner_id === from && entry.new_owner_id === to && typeof entry.amount === "string" && /^\d{1,39}$/.test(entry.amount)) {
          total += BigInt(entry.amount);
        }
      }
    }
  }
  return total;
}
