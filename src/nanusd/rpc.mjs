// NanUSD node RPC client.
//
// The NanUSD network runs a Nano-node fork (yxse/nan-node), so it speaks the
// standard Nano JSON-RPC dialect: HTTP POST of {action, ...} JSON. Example
// ports from the published docker config: RPC 9999, websocket 9998, peering
// 7090 (peering.nanusd.com). NO public hosted RPC is published by the
// operator today — production use means running our own node or obtaining
// an endpoint from Nanswap (DESIGN E-N3/M-N3).
//
// The transport is pluggable so tests can substitute an in-process mock
// node without changing gate code.

import { nanusdAddressFromPublicKey } from "./address.mjs";

export function createHttpTransport(rpcUrl) {
  return async (payload) => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`NanUSD RPC HTTP ${res.status}`);
    return res.json();
  };
}

/** Receivable transfers asked for at once. */
export const RECEIVABLE_COUNT = 1000;

export function createNanusdRpc({ rpcUrl, transport } = {}) {
  const send = transport || createHttpTransport(rpcUrl || "http://127.0.0.1:9999");
  const call = async (action, params = {}) => {
    const out = await send({ action, ...params });
    if (out && out.error) throw new Error(`NanUSD RPC ${action}: ${out.error}`);
    return out;
  };
  return {
    call,
    /** Confirmed + receivable balances for an account, in raw strings. */
    accountBalance: (account) => call("account_balance", { account }),
    /**
     * Recent blocks for an account, newest first (head block in each entry).
     * `raw` asks for each block's own fields too: a receive's `link` is the
     * hash of the send it pocketed, the same reference the receivable list gives.
     */
    accountHistory: (account, count = 25, { raw = false } = {}) => call("account_history", { account, count: String(count), ...(raw ? { raw: "true" } : {}) }),
    /**
     * Receivable (not yet received) source blocks for an account, as
     * { blocks: { <send hash>: { amount, source } } }: without `source` a node
     * answers with a bare list of hashes, and with nothing receivable it may
     * answer `"blocks": ""`. Confirmed sends only; at most RECEIVABLE_COUNT,
     * the rest on a later call, once these are received.
     */
    receivable: (account) => call("receivable", { account, count: String(RECEIVABLE_COUNT), source: "true", include_only_confirmed: "true" }),
    blockInfo: (hash) => call("block_info", { json_block: "true", hash }),
    version: () => call("version"),
  };
}

/**
 * In-process mock NanUSD node for offline proofs. Implements just the RPC
 * actions the gate consumes, backed by a plain ledger of confirmed sends.
 * A "send" here models a payer's state block already confirmed/cemented on
 * the NanUSD chain: { hash, from, to, amountRaw, timestamp }.
 */
export function createMockNanusdNode({ hashBlock, now = Date.now } = {}) {
  const sends = [];
  const received = new Set(); // hashes the merchant account has published receives for
  const outbound = [];        // sends the gate itself broadcast (change/refunds)
  const frontiers = new Map(); // account -> last processed block hash (wallet chain state)
  const balanceOf = (account) => {
    let balance = 0n;
    for (const s of sends) if (s.to === account && received.has(s.hash)) balance += BigInt(s.amountRaw);
    for (const s of outbound) if (s.from === account) balance -= BigInt(s.amountRaw);
    return balance;
  };
  const transport = async (payload) => {
    switch (payload.action) {
      case "version":
        return { node_vendor: "Mock NanUSD node", network: "NanUSD" };
      case "account_info": {
        if (!frontiers.has(payload.account)) return { error: "Account not found" };
        return { frontier: frontiers.get(payload.account), balance: balanceOf(payload.account).toString(), representative: payload.account };
      }
      case "work_generate":
        return { work: "0000000000000000" }; // the mock accepts any work value
      case "process": {
        const block = payload.block;
        if (typeof hashBlock !== "function") throw new Error("mock node: process needs a hashBlock (pass hashNanusdBlock from src/nanusd/wallet.mjs)");
        const hash = hashBlock(block);
        const prev = frontiers.get(block.account) || "0".repeat(64);
        if (block.previous !== prev) return { error: "gap previous block" };
        if (payload.subtype === "receive") {
          received.add(block.link);
        } else if (payload.subtype === "send") {
          const amount = balanceOf(block.account) - BigInt(block.balance);
          if (amount <= 0n) return { error: "invalid block balance" };
          outbound.push({ hash, from: block.account, to: block.link_as_account || nanusdAddressFromPublicKey(block.link), amountRaw: amount.toString(), timestamp: Math.floor(now() / 1000) });
        } else return { error: `mock node: unsupported process subtype ${payload.subtype}` };
        frontiers.set(block.account, hash);
        return { hash };
      }
      case "account_balance": {
        let balance = 0n, pending = 0n;
        for (const s of sends) if (s.to === payload.account) {
          if (received.has(s.hash)) balance += BigInt(s.amountRaw); else pending += BigInt(s.amountRaw);
        }
        for (const s of outbound) if (s.from === payload.account) balance -= BigInt(s.amountRaw);
        return { balance: balance.toString(), receivable: pending.toString(), pending: pending.toString() };
      }
      case "account_history": {
        const mine = sends.filter((s) => s.to === payload.account || s.from === payload.account)
          .slice(-Number(payload.count || 25)).reverse();
        return { history: mine.map((s) => ({
          type: s.to === payload.account ? "receive" : "send",
          account: s.to === payload.account ? s.from : s.to,
          amount: s.amountRaw, hash: s.hash, timestamp: String(s.timestamp || 0),
        })) };
      }
      case "block_info": {
        // A send block as the node reports it: its account, amount, destination,
        // whether it is confirmed and when this node first saw it (seconds).
        const s = sends.find((x) => x.hash === payload.hash) || outbound.find((x) => x.hash === payload.hash);
        if (!s) return { error: "Block not found" };
        return {
          block_account: s.from, amount: String(s.amountRaw), balance: "0", height: "1",
          local_timestamp: String(s.timestamp || 0), confirmed: s.confirmed === false ? "false" : "true", subtype: "send",
          contents: { type: "state", account: s.from, link_as_account: s.to },
        };
      }
      case "receivable": {
        const blocks = {};
        for (const s of sends) if (s.to === payload.account && !received.has(s.hash)) {
          blocks[s.hash] = { amount: s.amountRaw, source: s.from };
        }
        return { blocks };
      }
      default:
        throw new Error(`mock node: unsupported action ${payload.action}`);
    }
  };
  return {
    transport,
    outbound,
    /** Test helper: a payer's confirmed send lands on the chain. */
    injectSend(send) { sends.push({ timestamp: Math.floor(now() / 1000), ...send }); },
    markReceived(hash) { received.add(hash); },
    /** The gate's own broadcasts land here via gate's sendRaw callback. */
    recordOutbound(send) { outbound.push(send); },
    /** Test helper: whether the node shows a payer's send as confirmed (block_info). */
    setConfirmed(hash, confirmed) { for (const s of sends) if (s.hash === hash) s.confirmed = confirmed; },
  };
}
