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
import { rawToUsd, RAW_PER_NANUSD } from "./units.mjs";

export const NANUSD_TTL_MS = 30 * 60 * 1000; // in-band family value (NEAR parity)

// How far back observe()'s history walk reaches, and how many entries it
// reads per scan. The window only needs to cover a live quote's lifetime
// (TTL) plus grace for clock skew between this process and the node.
export const HISTORY_WINDOW_MS = NANUSD_TTL_MS + 10 * 60 * 1000;
export const HISTORY_COUNT = 200;

export function createNanusdAdapter({ rpc, merchantAccount, broadcast }) {
  let tagCounter = 0;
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

    // Amount-as-memo, the mechanism both production gates use: a unique
    // micro-unit tag (1e-6 NANUSD steps) inside the deposit amount.
    tagging: {
      tag(baseAtomic, taken) {
        for (let i = 0; i < 1_000_000; i++) {
          const tag = BigInt(++tagCounter % 1_000_000 || 1);
          const depositAtomic = baseAtomic + tag * (RAW_PER_NANUSD / 1_000_000n);
          if (!taken.has(depositAtomic.toString())) return { depositAtomic, tag: tag.toString() };
        }
        throw new Error("deposit tag space exhausted for this amount");
      },
    },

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
      const cutoffSec = Math.floor((Date.now() - HISTORY_WINDOW_MS) / 1000);
      const hist = await rpc.accountHistory(merchantAccount, HISTORY_COUNT).catch(() => ({ history: [] }));
      for (const e of Array.isArray(hist?.history) ? hist.history : []) {
        if (!e || e.type !== "receive" || !e.hash || !e.account) continue;
        const ts = Number(e.local_timestamp ?? e.timestamp ?? 0);
        if (Number.isFinite(ts) && ts > 0 && ts < cutoffSec) continue;
        push({ ref: e.hash, payer: e.account, amountAtomic: BigInt(e.amount) });
      }
      return out;
    },

    sendBack: (entry) => broadcast(entry),
  };
}
