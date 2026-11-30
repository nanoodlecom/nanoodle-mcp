import re
from pathlib import Path

from nanoodle_snet.registry import SERVICES

PROTO_DIR = Path(__file__).resolve().parent.parent / "protos"


def _parse(text):
    svc = re.search(r"service\s+(\w+)\s*\{([^}]*)\}", text, re.S)
    rpcs = re.findall(r"rpc\s+(\w+)\s*\((\w+)\)\s*returns\s*\((\w+)\)", svc.group(2))
    fields = {}
    for mname, body in re.findall(r"message\s+(\w+)\s*\{([^}]*)\}", text, re.S):
        fields[mname] = re.findall(r"(?:bytes|string)\s+(\w+)\s*=", body)
    return svc.group(1), rpcs, fields


def test_every_service_has_matching_proto():
    for svc in SERVICES:
        text = (PROTO_DIR / svc.proto_file).read_text()
        name, rpcs, fields = _parse(text)
        assert name == svc.proto_service, svc.service_id
        rpc_names = [r[0] for r in rpcs]
        assert svc.rpc in rpc_names, svc.service_id
        if svc.free_rpc:
            assert svc.free_rpc in rpc_names, svc.service_id
        # request fields == registry input fields
        req_fields = fields[rpcs[rpc_names.index(svc.rpc)][1]]
        assert req_fields == [f for f, _ in svc.input_nodes], svc.service_id
        # response fields cover the registry outputs
        resp_fields = fields[rpcs[rpc_names.index(svc.rpc)][2]]
        for out in svc.output_fields:
            assert out in resp_fields, (svc.service_id, out)


def test_proto_prices_match_pricing_module():
    from nanoodle_snet.pricing import BY_ID

    for svc in SERVICES:
        text = (PROTO_DIR / svc.proto_file).read_text()
        price = BY_ID[svc.service_id]
        assert f"{price.price_fet():.2f} FET" in text, svc.service_id
        assert str(price.price_cogs()) in text, svc.service_id
