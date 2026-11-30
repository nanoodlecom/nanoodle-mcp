import pytest

from nanoodle_snet.dispatch import CallContext, Dispatcher, ServiceError
from nanoodle_snet.mcp_client import McpClient, PaymentRequired


def fake_client(handler):
    def transport(url, payload, timeout):
        return handler(payload)

    return McpClient("https://mcp.example.invalid", transport=transport)


def ok_client(text='{"triples": "(is-a x y)"}'):
    def handler(payload):
        return {"result": {"content": [{"type": "text", "text": text}], "isError": False}}

    return fake_client(handler)


def test_text_service_round_trip():
    d = Dispatcher(client=ok_client())
    out = d.handle(
        "nanoodle-metta-forge", "ForgeTriples", {"document": "doc"}, CallContext()
    )
    assert out["triples"] == "(is-a x y)"


def test_missing_field_rejected():
    d = Dispatcher(client=ok_client())
    with pytest.raises(ServiceError, match="missing required field"):
        d.handle("nanoodle-metta-forge", "ForgeTriples", {}, CallContext())


def test_unknown_service_rejected():
    d = Dispatcher(client=ok_client())
    with pytest.raises(ServiceError, match="unknown service"):
        d.handle("nanoodle-nope", "ForgeTriples", {"document": "x"}, CallContext())


def test_free_rpc_requires_free_context():
    d = Dispatcher(client=ok_client('{"report": "scratches"}'))
    with pytest.raises(ServiceError, match="free-call tier"):
        d.handle(
            "nanoodle-revive-photo",
            "AssessDamage",
            {"image": b"\x00", "notes": ""},
            CallContext(free_call=False),
        )
    out = d.handle(
        "nanoodle-revive-photo",
        "AssessDamage",
        {"image": b"\x00", "notes": "n"},
        CallContext(free_call=True),
    )
    assert out["report"]


def test_payment_required_is_operator_error_never_paid():
    def handler(payload):
        return {
            "result": {
                "content": [
                    {"type": "text", "text": "PAYMENT REQUIRED pay at https://pay.example.invalid/x id=pay_1"}
                ],
                "isError": False,
            }
        }

    d = Dispatcher(client=fake_client(handler))
    with pytest.raises(ServiceError, match="operator error"):
        d.handle(
            "nanoodle-metta-forge", "ForgeTriples", {"document": "d"}, CallContext()
        )
