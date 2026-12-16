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
 *     first receive), then publish one signed state block per send. The
 *     door's wallet pockets only transfers its route has already seen
 *     (`pocketable`: a payment it matched, or one it noted as a stray), so
 *     a payment nobody has matched yet stays receivable, where the next
 *     scan finds it, however long its payer takes to call back; and it
 *     records the time of each receive, to the minute, before publishing it
 *     (`beforeReceive`), which the rollback check reads
 *     (scripts/rollback-check.mjs --nanusd);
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
import { constants, openSync, fstatSync, readFileSync, closeSync } from "node:fs";
import { writePrivateStateSync } from "../private-state.mjs";
import { readPrivateText } from "../sale/json-store.mjs";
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

/**
 * A wallet journal kept in a file of its own (the shape before stage S7, still
 * used where a wallet stands alone). Read strictly: a file that exists but
 * cannot be read is an error, never an empty journal, because an empty one
 * would sign a second send for a key whose block may already have landed.
 * Written privately and durably (src/private-state.mjs).
 */
export function fileWalletJournal(file) {
  const text = readLegacyJournalText(file);
  let entries = {};
  if (text !== null) {
    try { entries = JSON.parse(text); } catch { throw new Error(`NanoUSD wallet journal ${file} is not valid JSON; refusing to start with an empty journal`); }
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error(`NanoUSD wallet journal ${file} does not have the expected shape; refusing to start with an empty journal`);
  }
  return {
    get: (key) => (Object.hasOwn(entries, key) ? structuredClone(entries[key]) : null),
    set(key, entry) {
      const next = { ...entries, [key]: structuredClone(entry) };
      writePrivateStateSync(file, JSON.stringify(next, null, 2));
      entries = next;
    },
    pending: () => Object.entries(entries).filter(([, e]) => e && e.hash && !e.done).map(([key, e]) => [key, structuredClone(e)]),
  };
}

/**
 * The journal file of a release before stage S7 (or a stand-alone wallet's):
 * its text, or null when there is none. Those releases wrote it with the
 * default file mode, so unlike the door's store a file others can read is
 * accepted here; a link, another user's file or one that cannot be read is not.
 */
export function readLegacyJournalText(file) {
  try { return readPrivateText(file, 8 * 1024 * 1024); } catch (e) {
    if (e?.code === "STATE_UNSAFE" && /other users/.test(e.message)) {
      // Written 644 by an older release: read it anyway; it is rewritten 600 on its next write.
      return readModeTolerant(file);
    }
    throw e;
  }
}

function readModeTolerant(file) {
  // Same checks as readPrivateText but the mode: open without following, then check the descriptor.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || st.size > 8 * 1024 * 1024) throw new Error(`NanoUSD wallet journal ${file} is not this user's private regular file`);
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/**
 * @param {object} o
 * @param {(hash: string) => boolean} [o.pocketable]  which receivable transfers may be received (default: all)
 * @param {(hash: string) => void} [o.beforeReceive]   called before a receive is published; throwing stops it
 */
export function createNanusdWallet({ secretKey, rpc, journalFile = null, journal: journalStore = null, representative = NANUSD_DEFAULT_REPRESENTATIVE,
  pocketable = () => true, beforeReceive = () => {}, log = () => {} }) {
  if (!secretKey) throw new Error("NanoUSD wallet needs a merchant secret key");
  if (!rpc || typeof rpc.call !== "function") throw new TypeError("NanoUSD wallet needs an rpc client (src/nanusd/rpc.mjs)");
  const publicKey = derivePublicKey(secretKey);
  const address = nanusdAddressFromPublicKey(publicKey);
  parseNanusdAddress(representative); // fail fast on a wrong-network representative

  // --- idempotency journal: one prepared block per key, durable before it is published ---
  // The door keeps it in its store (`journal`, src/nanusd/host.mjs); a stand-alone wallet in
  // `journalFile`; tests without either in memory.
  const memory = new Map();
  const journal = journalStore ?? (journalFile ? fileWalletJournal(journalFile) : {
    get: (key) => (memory.has(key) ? structuredClone(memory.get(key)) : null),
    set: (key, entry) => { memory.set(key, structuredClone(entry)); },
    pending: () => [...memory].filter(([, e]) => e.hash && !e.done).map(([key, e]) => [key, structuredClone(e)]),
  });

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

  /**
   * Pocket the receivables this wallet may take (`pocketable`), at most `limit`
   * of them, so the balance is spendable. Returns the new state.
   */
  async function pocket(state, { limit = Infinity } = {}) {
    const rec = await rpc.receivable(address).catch(() => ({ blocks: {} }));
    let taken = 0;
    for (const [hash, info] of Object.entries(rec.blocks || {})) {
      if (taken >= limit) break;
      if (!pocketable(hash)) continue;
      taken++;
      beforeReceive(hash); // before the block exists: a receive is never published without its time on record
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

  /**
   * A prepared block not known to have landed: republish the identical block
   * (idempotent on the node) unless the node already has it: the frontier is
   * that block, or the node shows the block itself (a receive pocketed since
   * moved the frontier past it).
   */
  async function publishPrior(key, prior) {
    const info = await accountState().catch(() => null);
    let landed = Boolean(info && info.frontier === prior.hash);
    if (!landed && typeof rpc.blockInfo === "function") {
      landed = await rpc.blockInfo(prior.hash).then((b) => Boolean(b && b.contents), () => false);
    }
    if (!landed) await rpc.call("process", { json_block: "true", subtype: "send", block: prior.block });
    journal.set(key, { ...prior, done: true });
    return prior.hash;
  }

  async function sendOnce({ to, amountAtomic, idempotencyKey }) {
    parseNanusdAddress(to); // a wrong-network destination must never be signed
    const amount = BigInt(amountAtomic);
    if (amount <= 0n) throw new Error("NanoUSD transfer amount must be positive");

    const prior = journal.get(idempotencyKey);
    if (prior && prior.hash) {
      if (prior.done) return prior.hash;
      return publishPrior(idempotencyKey, prior);
    }
    // Every block prepared before this one is published first: a new block on the same
    // frontier would fork it, and the earlier send could then never land. One the account
    // has already moved past (a journal from an older release, whose later sends were built
    // on the same frontier) can never land: it is left to its own key's retries and the
    // operator, and does not hold up every other send.
    for (const [key, other] of journal.pending?.() ?? []) {
      try { await publishPrior(key, other); } catch (e) {
        const info = await accountState().catch(() => null);
        if (!info || info.frontier === other.block?.previous) throw e;
        log(`nanusd wallet: prepared block ${String(other.hash).slice(0, 8)}… (${key}) can no longer be published — the account moved past its previous block; its send needs the operator (${String(e?.message || e).slice(0, 160)})`);
      }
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
    const entry = { hash, block, to, amountAtomic: amount.toString(), done: false };
    journal.set(idempotencyKey, entry); // journal BEFORE publish — a crash must not lose the prepared send
    await rpc.call("process", { json_block: "true", subtype: "send", block });
    journal.set(idempotencyKey, { ...entry, done: true });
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
    /**
     * The door's maintenance: pocket up to `limit` of the transfers it may take,
     * then count what is still receivable, in the send queue (no receive or send
     * of this wallet runs between the two). Returns { left }: the receivable
     * transfers the node still shows, or null when it could not be asked.
     */
    collect: ({ limit = 50 } = {}) => enqueue(async () => {
      await pocket(await accountState(), { limit });
      const rec = await rpc.receivable(address).catch(() => null);
      const blocks = rec?.blocks;
      return { left: blocks === "" ? 0 : blocks && typeof blocks === "object" ? Object.keys(blocks).length : null };
    }),
  };
}
