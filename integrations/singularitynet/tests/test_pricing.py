from nanoodle_snet.pricing import BY_ID, COGS_PER_FET, MARKUP, PRICES


def test_ten_services_priced():
    assert len(PRICES) == 10


def test_price_is_cost_plus_20_rounded_up_in_fet():
    for p in PRICES:
        # USD value of the FET price must cover cost+20% (rounding is up).
        usd_value = p.price_fet() * 0.122
        assert usd_value >= p.est_cost_usd() * MARKUP - 1e-9, p.service_id
        assert p.price_cogs() == int(round(p.price_fet() * COGS_PER_FET))


def test_known_prices():
    assert BY_ID["nanoodle-metta-forge"].price_fet() == 0.30
    assert BY_ID["nanoodle-revive-photo"].price_fet() == 1.20
    assert BY_ID["nanoodle-soundtrack-sync"].price_fet() == 1.35
