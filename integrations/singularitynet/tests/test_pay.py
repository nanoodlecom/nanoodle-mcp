from nanoodle_snet.pay import issue_quote, settle


def test_full_claim_at_estimate():
    q = issue_quote("nanoodle-metta-forge", "0xcaller")
    s = settle(q, actual_cost_usd=0.03, succeeded=True)
    assert s.claim_cogs + s.refund_cogs == q.price_cogs
    assert s.receipt["callerPayment"]["asset"] == "FET"
    assert s.receipt["modelPayment"]["derived"] is True
    assert s.receipt["refund"]["amountCogs"] == s.refund_cogs


def test_failure_claims_zero_full_refund_by_non_movement():
    q = issue_quote("nanoodle-revive-photo", "0xcaller")
    s = settle(q, actual_cost_usd=None, succeeded=False)
    assert s.claim_cogs == 0
    assert s.refund_cogs == q.price_cogs


def test_settle_never_exceeds_quote():
    q = issue_quote("nanoodle-aspect-sentiment", "0xcaller")
    s = settle(q, actual_cost_usd=10.0, succeeded=True)  # runaway actual
    assert s.claim_cogs == q.price_cogs


def test_cheaper_run_claims_less():
    q = issue_quote("nanoodle-aspect-sentiment", "0xcaller")
    s = settle(q, actual_cost_usd=0.025, succeeded=True)
    assert 0 < s.claim_cogs < q.price_cogs
