"""MPE payment-channel adapter, shaped against the shared pay layer.

The shared layer (src/pay/route-core.mjs, createPaymentRoute) contract:
  issueQuote -> detect/confirm -> settle at min(actual x 6/5, deposit)
  with the rate pair locked at quote; journaled owed-sends; three-leg
  receipt {callerPayment, modelPayment (derived, labelled), refund}.

MPE (Multi-Party Escrow) is a different animal, and this module encodes
exactly how far the mapping goes — see PAYMENTS.md for the seam list.
The short version:

  * A "quote" here locks the service's fixed price_in_cogs and a rate
    pair {usdNano, fetCogs} at issue time, like the layer. Enforcement is
    wrap-side: the on-chain channel cannot see our quote.
  * "Settle" is the daemon's channel claim. The wrap claims
    min(actual_cost x 1.2, quote) in cogs on success, and claims 0 on
    failure. The unclaimed remainder never leaves the caller's channel,
    which is how a refund-in-asset-paid is realised on this rail:
    as money that never moved, never as a transfer back (MPE has no
    provider->caller transfer for a claimed amount — seam S-SNET-1).
  * The three-leg receipt is emitted by the wrap as a journaled JSON
    record per call. It is not a protocol artifact (seam S-SNET-3).

Nothing in this module touches a chain, a key, or a daemon. It is pure
accounting over integers (cogs and USD nano-dollars), unit-testable
offline, and the daemon claim step at activation calls settle() and
claims exactly settle().claim_cogs.
"""

from __future__ import annotations

import itertools
import time
from dataclasses import dataclass, field

from .pricing import BY_ID, COGS_PER_FET, FET_USD_REFERENCE, MARKUP

QUOTE_TTL_SECONDS = 1800  # 30 min, the layer's NEAR/NanoUSD default posture


@dataclass(frozen=True)
class RatePair:
    """Locked at quote: how many cogs one USD nano-dollar buys, and the
    FET/USD reference the lock was taken at."""

    fet_usd: float
    issued_at: float

    def usd_to_cogs(self, usd: float) -> int:
        return int(round(usd / self.fet_usd * COGS_PER_FET))

    def cogs_to_usd_nano(self, cogs: int) -> int:
        return int(round(cogs / COGS_PER_FET * self.fet_usd * 1_000_000_000))


@dataclass
class Quote:
    quote_id: str
    service_id: str
    caller: str
    price_cogs: int
    rate: RatePair
    expires_at: float

    def expired(self, now: float | None = None) -> bool:
        return (now or time.time()) > self.expires_at


@dataclass(frozen=True)
class Settlement:
    quote_id: str
    claim_cogs: int
    refund_cogs: int  # price - claim; stays in the caller's channel
    receipt: dict = field(default_factory=dict)


_quote_seq = itertools.count(1)


def issue_quote(service_id: str, caller: str, *, now: float | None = None) -> Quote:
    price = BY_ID[service_id]
    ts = time.time() if now is None else now
    return Quote(
        quote_id=f"snet-q{next(_quote_seq):06d}",
        service_id=service_id,
        caller=caller,
        price_cogs=price.price_cogs(),
        rate=RatePair(fet_usd=FET_USD_REFERENCE, issued_at=ts),
        expires_at=ts + QUOTE_TTL_SECONDS,
    )


def settle(quote: Quote, *, actual_cost_usd: float | None, succeeded: bool) -> Settlement:
    """The layer's settle formula, MPE edition.

    Success: claim min(actual x 1.2, quote) at the locked rate — with the
    fixed catalogue prices the quote already equals est. cost x 1.2, so
    the claim is the full price unless the measured actual comes in low.
    Failure: claim 0; the whole quote is the refund leg.
    """
    if not succeeded or actual_cost_usd is None:
        claim = 0
        model_cogs = 0
    else:
        model_cogs = quote.rate.usd_to_cogs(actual_cost_usd)
        claim = min(quote.rate.usd_to_cogs(actual_cost_usd * MARKUP), quote.price_cogs)
    refund = quote.price_cogs - claim
    receipt = {
        "quoteId": quote.quote_id,
        "serviceId": quote.service_id,
        "callerPayment": {"asset": "FET", "amountCogs": claim},
        # Derived + labelled, exactly as route-core's modelPayment leg:
        # the caller's payment covers it; it is not a separate transfer.
        "modelPayment": {
            "asset": "FET",
            "amountCogs": model_cogs,
            "derived": True,
            "label": "model cost leg of callerPayment, at the locked rate pair",
        },
        "refund": {
            "asset": "FET",
            "amountCogs": refund,
            "mechanism": "unclaimed channel balance — never left the caller's MPE channel",
        },
        "ratePair": {
            "fetUsd": quote.rate.fet_usd,
            "lockedAt": quote.rate.issued_at,
        },
    }
    return Settlement(
        quote_id=quote.quote_id, claim_cogs=claim, refund_cogs=refund, receipt=receipt
    )
