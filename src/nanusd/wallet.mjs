/**
 * NanoUSD wallet ops — the merchant account on the NanUSD network.
 *
 * The fork speaks the standard Nano state-block protocol, so this is the
 * Nano family's send discipline at its smallest honest size (the full
 * production wallet in src/wallet.mjs is mainnet-shaped: RPC pools,
 * funding liabilities, checkpoint files — none of that applies here):
 *
 *   - the address is derived for the `usd_` prefix; a `nano_` derivation
 *     here would strand every payment, so the secret resolves through
 *     the same resolver the Nano wallet uses and only the prefix differs;
 *   - sends pocket receivables first (an unopened account opens on its
 *     first receive), then publish one signed state block per send;
 *   - work comes from the node (`work_generate` — the node knows its own
 *     difficulty) with local CPU work as fallback, at Nano's thresholds,
 *     which the fork inherits;
 *   - every broadcast is journaled BEFORE publish under the route core's
 *     idempotency key: a retry after a crash republishes the identical
 *     block (same previous → same hash → the node treats it as one
 *     block) or finds it already landed, never a second send.
 *
 * Deliberately not here: multi-RPC read verification and the ≥2-peer
 * confirmation bar from the mainnet gate. The NanUSD network is tiny
 * and single-operator; its trust posture is disclosed in
 * docs/nanusd-payments.md, not engineered around in this module.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { computeWork, createBlock, deriveAddress, derivePublicKey, hashBlock, resolveWalletKey } from "../wallet.mjs";
import { nanusdAddressFromPublicKey, parseNanusdAddress } from "./address.mjs";

export { resolveWalletKey };

/**
 * BLAKE2b block hash for a usd_-addressed block. nanocurrency's hashBlock
 * validates address prefixes, so it is fed the nano_-twin copy — the hash
 * covers public keys, not prefixes, so the result is the real block hash.
 */
export function hashNanusdBlock(block) {
  const twin = (a) => deriveAddress(parseNanusdAddress(a).publicKey, { useNanoPrefix: true });
  return hashBlock({ ...block, account: twin(block.account), representative: twin(block.representative),
    ...(block.link_as_account ? { link_as_account: twin(block.link_as_account) } : {}) });
}

/** The fork's genesis account — a known-live representative on day one. */
export const NANUSD_DEFAULT_REPRESENTATIVE = "usd_1gzne9cau473gmnx3meopyi1trxiw4cu54bzkrm1p6khhpfinwj55k9d4eeq";
const SEND_WORK_THRESHOLD = "fffffff800000000";    // Nano's send threshold, inherited by the fork
const RECEIVE_WORK_THRESHOLD = "fffffe0000000000"; // Nano's receive threshold
const ZERO_HASH = "0".repeat(64);

export function nanusdAddressForSecret(secretKey) {
  return nanusdAddressFromPublicKey(derivePublicKey(secretKey));
}

export function createNanusdWallet({ secretKey, rpc, journalFile = null, representative = NANUSD_DEFAULT_REPRESENTATIVE, log = () => {} }) {
  if (!secretKey) throw new Error("NanoUSD wallet needs a merchant secret key");
  if (!rpc || typeof rpc.call !== "function") throw new TypeError("NanoUSD wallet needs an rpc client (src/nanusd/rpc.mjs)");
  const publicKey = derivePublicKey(secretKey);
  const address = nanusdAddressFromPublicKey(publicKey);
  parseNanusdAddress(representative); // fail fast on a wrong-network representative

  // --- idempotency journal (write-then-rename, the codebase's durable-store shape) ---
  let journal = {};
  if (journalFile) {
    try { journal = JSON.parse(readFileSync(journalFile, "utf8")); } catch { journal = {}; }
  }
  const saveJournal = () => {
    if (!journalFile) return;
    mkdirSync(dirname(journalFile), { recursive: true });
    const tmp = `${journalFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(journal, null, 2));
    renameSync(tmp, journalFile);
  };

  let queue = Promise.resolve();
  const enqueue = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

  // nanocurrency's createBlock validates addresses against the nano_/xrb_
  // prefixes, so it cannot be handed a usd_ string. The prefix is only an
  // encoding of the same public key — the block hash and signature cover
  // the key, not the prefix — so blocks are built with the nano_-encoded
  // twin of each address and the usd_ strings are restored on the block
  // before publish (the same rewrite src/wallet.mjs does for `account`).
  const twin = (usdAddress) => deriveAddress(parseNanusdAddress(usdAddress).publicKey, { useNanoPrefix: true });

  async function workFor(base, threshold) {
    try {
      const out = await rpc.call("work_generate", { hash: base, difficulty: threshold });
      if (out && typeof out.work === "string" && out.work) return out.work;
      throw new Error("node returned no work");
    } catch (e) {
      log(`nanusd wallet: work_generate failed (${e.message}) — computing work locally`);
      return computeWork(base, { workThreshold: threshold });
    }
  }

  async function accountState() {
    try {
      const info = await rpc.call("account_info", { account: address, representative: "true" });
      return { frontier: info.frontier, balance: BigInt(info.balance), representative: info.representative || representative };
    } catch (e) {
      if (/account not found/i.test(e.message)) return { frontier: ZERO_HASH, balance: 0n, representative };
      throw e;
    }
  }

  /** Pocket every receivable so the balance is spendable. Returns the new state. */
  async function pocket(state) {
    const rec = await rpc.receivable(address).catch(() => ({ blocks: {} }));
    for (const [hash, info] of Object.entries(rec.blocks || {})) {
      const amount = BigInt(typeof info === "object" && info !== null ? info.amount : info);
      const base = state.frontier === ZERO_HASH ? publicKey.toUpperCase() : state.frontier;
      const work = await workFor(base, RECEIVE_WORK_THRESHOLD);
      const { hash: blockHash, block } = createBlock(secretKey, {
        work, previous: state.frontier, representative: twin(state.representative),
        balance: (state.balance + amount).toString(), link: hash,
      });
      block.account = address;
      block.representative = state.representative;
      delete block.link_as_account; // link is a source block hash here, not an account
      await rpc.call("process", { json_block: "true", subtype: "receive", block });
      state = { ...state, frontier: blockHash, balance: state.balance + amount };
      log(`nanusd wallet: received ${amount} raw (block ${blockHash.slice(0, 8)}…)`);
    }
    return state;
  }

  async function sendOnce({ to, amountAtomic, idempotencyKey }) {
    parseNanusdAddress(to); // a wrong-network destination must never be signed
    const amount = BigInt(amountAtomic);
    if (amount <= 0n) throw new Error("NanoUSD transfer amount must be positive");

    const prior = journal[idempotencyKey];
    if (prior && prior.hash) {
      if (prior.done) return prior.hash;
      // Prepared but not known to have landed: republish the identical
      // block (idempotent on the node) unless the frontier already moved past it.
      const info = await accountState().catch(() => null);
      if (info && info.frontier === prior.hash) { prior.done = true; saveJournal(); return prior.hash; }
      await rpc.call("process", { json_block: "true", subtype: "send", block: prior.block });
      prior.done = true; saveJournal();
      return prior.hash;
    }

    let state = await accountState();
    if (state.balance < amount) state = await pocket(state);
    if (state.balance < amount) {
      throw new Error(`insufficient NanoUSD balance: send is ${amount} raw but ${address} holds ${state.balance} raw after pocketing receivables`);
    }
    const work = await workFor(state.frontier === ZERO_HASH ? publicKey.toUpperCase() : state.frontier, SEND_WORK_THRESHOLD);
    const { hash, block } = createBlock(secretKey, {
      work, previous: state.frontier, representative: twin(state.representative),
      balance: (state.balance - amount).toString(), link: twin(to),
    });
    block.account = address;
    block.representative = state.representative;
    block.link_as_account = to;
    journal[idempotencyKey] = { hash, block, to, amountAtomic: amount.toString(), done: false };
    saveJournal(); // journal BEFORE publish — a crash must not lose the prepared send
    await rpc.call("process", { json_block: "true", subtype: "send", block });
    journal[idempotencyKey].done = true;
    saveJournal();
    log(`nanusd wallet: sent ${amount} raw to ${to} (${idempotencyKey}, block ${hash.slice(0, 8)}…)`);
    return hash;
  }

  return {
    address,
    publicKey,
    /** The route core's sendBack: ({ to, amountAtomic, idempotencyKey }) -> block hash. Serialized. */
    broadcast: (entry) => enqueue(() => sendOnce(entry)),
    /** Pocket receivables without sending (startup/maintenance). */
    pocket: () => enqueue(async () => { await pocket(await accountState()); }),
  };
}
