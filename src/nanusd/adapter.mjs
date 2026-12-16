/**
 * The NanoUSD adapter — a third payment route, instantiated on the shared
 * route core (src/pay/route-core.mjs) and deliberately NOT a variant of
 * the NEAR gate: NanoUSD is its own asset on its own network.
 *
 * What this adapter owns (the core must not know):
 *   - Addresses are `usd_` on the NanUSD network — a Nano-protocol fork
 *     (yxse/nan-node, custom genesis) run by Nanswap. It is NOT Nano
 *     (XNO): a `nano_` address here would strand every payment, so the
 *     core's construction check runs this adapter's validator.
 *   - Detection is watch-mode (like the Nano gate): payers are wallets
 *     and NanChat, so the gate finds the money itself on its own NanUSD
 *     node. observe() merges a receivable scan with a bounded
 *     account-history walk — the race cover the Nano gate's watcher
 *     implements with its checkpointed scanHistory: the merchant
 *     wallet pockets receivables as part of its own send path, so a
 *     deposit can leave the receivable set before the gate's next scan
 *     and exist only as a confirmed history entry. Without the walk,
 *     that quote never marks paid though the money is in the account.
 *   - The rate is the degenerate pair: a 1:1 peg assertion against
 *     Nanswap's USDC reserve, source "peg". Its honesty requirement is
 *     disclosure (docs/nanusd-payments.md), not freshness.
 *   - Sending back is a Nano-family state block (work, signing,
 *     pocketing in production wallet ops) via the injected broadcast.
 */
import { parseNanusdAddress } from "./address.mjs";
import { rawToUsd, RAW_PER_NANUSD, MICRO_RAW } from "./units.mjs";

export const NANUSD_TTL_MS = 30 * 60 * 1000; // in-band family value (NEAR parity)

// How far back observe()'s history walk reaches, and how many entries it
// reads per scan. The window only needs to cover a live quote's lifetime
// (TTL) plus grace for clock skew between this process and the node.
export const HISTORY_WINDOW_MS = NANUSD_TTL_MS + 10 * 60 * 1000;
export const HISTORY_COUNT = 200;

/**
 * The largest tag, in micro-NANUSD ($0.01). A quote's tag is the smallest one
 * whose amount no quote the route still holds is using (design 2.4: unique per
 * open quote), so tags stay small, and never pass this: with every tag of a
 * price taken, the quote is refused as busy instead.
 */
export const MAX_TAG_MICRO = 10_000n;

/**
 * What every NanoUSD quote says about a transfer that is not exactly it. The
 * door matches a payment by its exact amount, sent after its quote: any other
 * transfer is kept for the operator (route-core.mjs strays), never sent back
 * by itself, and an amount a little off can be another open quote's. Tags of
 * open quotes are never one micro-NANUSD apart (tagging below), so the commonest
 * slip, one in the last digit, pays nobody's quote.
 */
export const NANUSD_STRAY_WORDS = "Only that exact amount, in one transfer, pays this quote: a different amount, a second transfer, or a transfer sent before this quote existed does not pay it and is not returned automatically (contact the operator to recover it), and an amount off by a few millionths of a NANUSD may pay another caller's quote instead.";

/** Send times looked up on the node (sentAt), kept in memory: at most this many. */
const SENT_AT_CACHE = 1000;

const HASH = /^[0-9A-Fa-f]{64}$/;

export function createNanusdAdapter({ rpc, merchantAccount, broadcast, now = Date.now }) {
  const sentTimes = new Map();
  return {
    rail: "nanusd",
    assets: ["nanusd"],
    idPrefix: "uq_",
    asset: "NANUSD",
    network: "NanUSD",
    ttlMs: NANUSD_TTL_MS,
    merchant: merchantAccount,
    detection: "watch",

    validateAddress: (a) => parseNanusdAddress(a),
    formatAtomic: (raw) => `${rawToUsd(raw)} NANUSD`,

    rate: {
      current: async () => Object.freeze({
        usdNano: 1_000_000_000n, atomic: RAW_PER_NANUSD, source: "peg (1 NANUSD = 1 USD, issuer-asserted)", at: null,
      }),
    },

    // Amount-as-memo, the mechanism both production gates use: a micro-unit
    // tag (1e-6 NANUSD steps) on top of the amount. `taken` holds every amount
    // the route still holds a quote for (an open quote, one that can still be
    // paid late or is owed a send); the first free tag above the base is
    // used, so tags do not grow with the number of quotes ever issued (an
    // earlier version counted up through a million, up to $1 of tag). A tag
    // is free only when the amounts one micro-NANUSD either side of it are
    // free too: a payer who sends one micro too much or too little then pays
    // no other caller's quote (NANUSD_STRAY_WORDS).
    tagging: {
      tag(baseAtomic, taken) {
        for (let tag = 1n; tag <= MAX_TAG_MICRO; tag++) {
          const depositAtomic = baseAtomic + tag * MICRO_RAW;
          if (!taken.has(depositAtomic.toString()) && !taken.has((depositAtomic - MICRO_RAW).toString())
            && !taken.has((depositAtomic + MICRO_RAW).toString())) return { depositAtomic, tag: tag.toString() };
        }
        throw Object.assign(new Error("every payment tag at this price is in use by another quote"), { code: "TAGS_EXHAUSTED" });
      },
    },
    straySendWords: NANUSD_STRAY_WORDS,

    async observe() {
      const out = [];
      const seen = new Set();
      const push = (o) => { if (!seen.has(o.ref)) { seen.add(o.ref); out.push(o); } };
      const rec = await rpc.receivable(merchantAccount).catch(() => ({ blocks: {} }));
      for (const [hash, info] of Object.entries(rec.blocks || {})) {
        push({ ref: hash, payer: info.source, amountAtomic: BigInt(info.amount) });
      }
      // History-walk race cover (see header): confirmed receives inside
      // the quote-lifetime window. The window is the sound bound — the
      // core only matches quotes still pending and unexpired, and a
      // deposit is necessarily sent after its quote was issued, so any
      // entry that could match a live quote is younger than TTL + grace.
      // Older entries are excluded so a recycled deposit tag can never
      // false-match a stale, already-received send. Entries without a
      // usable timestamp are included (the count bound still applies).
      // A receive is read in its raw form when the node gives it: its link
      // is the hash of the send it pocketed, so a payment has one reference
      // whether it was seen receivable or already received.
      const cutoffSec = Math.floor((now() - HISTORY_WINDOW_MS) / 1000);
      const hist = await rpc.accountHistory(merchantAccount, HISTORY_COUNT, { raw: true }).catch(() => ({ history: [] }));
      for (const e of Array.isArray(hist?.history) ? hist.history : []) {
        const receive = e && (e.type === "receive" || (e.type === "state" && e.subtype === "receive"));
        if (!receive || !e.hash || !e.account) continue;
        const ts = Number(e.local_timestamp ?? e.timestamp ?? 0);
        if (Number.isFinite(ts) && ts > 0 && ts < cutoffSec) continue;
        const ref = e.type === "state" && typeof e.link === "string" && HASH.test(e.link) ? e.link : e.hash;
        push({ ref, payer: e.account, amountAtomic: BigInt(e.amount) });
      }
      return out;
    },

    /**
     * When the node first saw a payment's send block, in epoch ms; 0 when the
     * send is confirmed but the node keeps no time for it (a block it learned
     * while catching up); null when it cannot say yet (not found, not
     * confirmed, the node did not answer), and the payment waits for the next
     * scan. The route matches a payment only to a quote the node shows it was
     * sent after (route-core.mjs detectPayments), so a transfer older than a
     * quote never pays it, however its amount matches; one with no time (0)
     * cannot be shown to be newer, so it pays nothing and is kept for the operator.
     */
    async sentAt(obs) {
      const ref = String(obs?.ref ?? "");
      if (sentTimes.has(ref)) return sentTimes.get(ref);
      let info;
      try { info = await rpc.blockInfo(ref); } catch { return null; }
      if (!info || String(info.confirmed) !== "true") return null;
      const ts = Number(info.local_timestamp);
      const at = Number.isSafeInteger(ts) && ts > 0 ? ts * 1000 : 0;
      if (sentTimes.size >= SENT_AT_CACHE) sentTimes.delete(sentTimes.keys().next().value);
      sentTimes.set(ref, at);
      return at;
    },

    sendBack: (entry) => broadcast(entry),
  };
}
