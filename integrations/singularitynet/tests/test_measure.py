import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "measure_costs", Path(__file__).resolve().parent.parent / "daemon" / "measure_costs.py"
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def test_reprice_formula():
    out = mod.reprice(0.030, 0.122)
    assert out["price_usd"] == 0.036
    assert out["price_fet"] == 0.30
    assert out["price_cogs"] == 30_000_000


def test_reprice_rounds_up_never_below_markup():
    out = mod.reprice(0.031, 0.122)
    assert out["price_fet"] * 0.122 >= 0.031 * 1.2 - 1e-9


def test_sample_inputs_cover_all_services():
    from nanoodle_snet.registry import SERVICES

    assert {s.service_id for s in SERVICES} == set(mod.SAMPLE_INPUTS)
