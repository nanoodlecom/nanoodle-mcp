"""Transport-agnostic dispatch: proto-shaped request dict in, response
dict out. The gRPC adapter (server.py) is a thin shell over this module,
so every behaviour that matters is testable without grpc, a daemon, a
chain, or keys.

Flow per call:
  1. Resolve (service_id, rpc) in the registry; unknown -> ServiceError.
  2. Validate request fields against the registry's input mapping.
  3. Free-tier gate: the free rpc (RevivePhoto.AssessDamage) runs only
     when the daemon marked the call as a free call (ctx.free_call) —
     the daemon's free-call allowance is per-address, not per-method
     (seam S-SNET-4), so the per-method rule lives here.
  4. Run the workflow behind the service via the MCP endpoint
     (run_noodle with the service's share link + inputs keyed by graph
     node id; media fields travel as base64 data URLs).
  5. Shape outputs per the registry; a PaymentRequired from the MCP
     endpoint means the operator pointed the wrap at a pay-per-call
     endpoint — surfaced as an operator error, never paid by the wrap.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, field

from .mcp_client import McpClient, PaymentRequired
from .registry import BY_ID, ServiceDef

MEDIA_FIELDS = {"image", "content_image", "style_image", "video", "audio", "cover"}


class ServiceError(RuntimeError):
    """A caller-visible service failure (sanitised message)."""


@dataclass
class CallContext:
    caller: str = ""
    free_call: bool = False
    channel_id: str | None = None


@dataclass
class Dispatcher:
    client: McpClient
    services: dict = field(default_factory=lambda: dict(BY_ID))

    def _resolve(self, service_id: str, rpc: str) -> ServiceDef:
        svc = self.services.get(service_id)
        if svc is None:
            raise ServiceError(f"unknown service: {service_id}")
        if rpc != svc.rpc and rpc != svc.free_rpc:
            raise ServiceError(f"service {service_id} has no method {rpc}")
        return svc

    def handle(
        self, service_id: str, rpc: str, request: dict, ctx: CallContext
    ) -> dict:
        svc = self._resolve(service_id, rpc)
        if rpc == svc.free_rpc and not ctx.free_call:
            raise ServiceError(
                f"{rpc} is the free-call tier of {service_id}; the daemon "
                "did not mark this call as a free call"
            )
        inputs: dict = {}
        for field_name, node_id in svc.input_nodes:
            value = request.get(field_name)
            if value is None or value == "" or value == b"":
                raise ServiceError(f"missing required field: {field_name}")
            if field_name in MEDIA_FIELDS and isinstance(value, (bytes, bytearray)):
                value = "data:application/octet-stream;base64," + base64.b64encode(
                    bytes(value)
                ).decode("ascii")
            inputs[node_id] = value
        result = self.client.call_tool(
            "run_noodle", {"url": svc.share_link, "inputs": inputs}
        )
        if isinstance(result, PaymentRequired):
            raise ServiceError(
                "operator error: the configured Nanoodle MCP endpoint "
                "demanded payment for run_noodle; point NANOODLE_MCP_URL at "
                "an operator endpoint where the wrap's runs are funded"
            )
        if result.is_error:
            raise ServiceError(f"workflow run failed: {result.text[:400]}")
        outputs = _extract_outputs(result)
        response = {}
        for name in svc.output_fields:
            if name == "report" or rpc == svc.free_rpc:
                response["report"] = outputs.get("text", result.text)
                continue
            value = outputs.get(name, outputs.get("text", ""))
            if name in MEDIA_FIELDS and isinstance(value, str) and value.startswith("data:"):
                try:
                    value = base64.b64decode(value.split(",", 1)[1])
                except Exception:
                    pass
            response[name] = value
        if rpc == svc.free_rpc:
            return {"report": outputs.get("text", result.text)}
        return response


def _extract_outputs(result) -> dict:
    """Best-effort structured outputs from a run_noodle ToolResult.

    The MCP run returns text + media URLs; named workflow outputs arrive
    in the text payload as a JSON object when the workflow's terminal
    nodes are named. Parsing is permissive: text falls back to the raw
    result text, media fields to the first media URL.
    """
    import json

    outputs: dict = {}
    text = result.text or ""
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            outputs.update(parsed)
    except Exception:
        pass
    outputs.setdefault("text", text)
    if result.media_urls:
        outputs.setdefault("media", result.media_urls[0])
    return outputs
