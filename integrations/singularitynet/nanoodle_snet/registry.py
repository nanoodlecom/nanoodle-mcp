"""Service registry: the ten SingularityNET services and how each maps to
the Nanoodle workflow behind it.

Each entry binds: the on-chain service_id, the .proto file + rpc, the
request-field -> workflow-input-node mapping (node ids from the graphs in
~/workspace/market-fit-flows/singularitynet/graphs/), and the workflow's
share link (workflows.json, copied from the lane's share-links.json — the
link IS the workflow identity the MCP run executes).
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

_LINKS = json.loads((Path(__file__).with_name("workflows.json")).read_text())


@dataclass(frozen=True)
class ServiceDef:
    service_id: str
    display_name: str
    proto_file: str
    proto_service: str
    rpc: str
    graph_slug: str
    # request field -> workflow input node id
    input_nodes: tuple[tuple[str, str], ...]
    # workflow output name -> response field
    output_fields: tuple[str, ...]
    free_rpc: str | None = None  # rpc covered by the free-call tier, if any

    @property
    def share_link(self) -> str:
        return _LINKS[self.graph_slug]


SERVICES: tuple[ServiceDef, ...] = (
    ServiceDef(
        "nanoodle-revive-photo", "RevivePhoto Verified",
        "revive_photo.proto", "RevivePhoto", "RestorePhoto",
        "01-revive-photo-verified",
        (("image", "src"), ("notes", "hint")),
        ("image", "verdict"),
        free_rpc="AssessDamage",
    ),
    ServiceDef(
        "nanoodle-style-transfer", "StyleTransfer Guarded",
        "style_transfer.proto", "StyleTransfer", "Transfer",
        "02-style-transfer-guarded",
        (("content_image", "content"), ("style_image", "style")),
        ("image",),
    ),
    ServiceDef(
        "nanoodle-action-brief", "ActionBrief Video",
        "action_brief.proto", "ActionBrief", "DescribeActions",
        "03-action-brief-video",
        (("video", "clip"), ("ask", "ask")),
        ("brief",),
    ),
    ServiceDef(
        "nanoodle-scene-inventory", "SceneInventory Annotated",
        "scene_inventory.proto", "SceneInventory", "AnnotateScene",
        "04-scene-inventory-annotated",
        (("image", "src"),),
        ("image", "inventory"),
    ),
    ServiceDef(
        "nanoodle-longevity-triage", "Longevity Claim Triage",
        "longevity_triage.proto", "LongevityTriage", "TriageClaim",
        "05-longevity-claim-triage",
        (("text", "doc"),),
        ("card", "grade"),
    ),
    ServiceDef(
        "nanoodle-token-risk", "Token Risk Debate",
        "token_risk.proto", "TokenRisk", "RiskDebate",
        "06-token-risk-debate",
        (("dossier", "dossier"),),
        ("memo", "tier"),
    ),
    ServiceDef(
        "nanoodle-metta-forge", "MeTTa Triple Forge",
        "metta_forge.proto", "MettaForge", "ForgeTriples",
        "07-metta-triple-forge",
        (("document", "doc"),),
        ("triples",),
    ),
    ServiceDef(
        "nanoodle-soundtrack-sync", "Soundtrack Sync",
        "soundtrack_sync.proto", "SoundtrackSync", "ScoreScene",
        "08-soundtrack-sync",
        (("brief", "brief"),),
        ("audio", "cover", "sync"),
    ),
    ServiceDef(
        "nanoodle-aspect-sentiment", "Aspect Sentiment Ensemble",
        "aspect_sentiment.proto", "AspectSentiment", "ScoreReviews",
        "09-aspect-sentiment-ensemble",
        (("reviews", "reviews"),),
        ("card",),
    ),
    ServiceDef(
        "nanoodle-service-composer", "Service Composer (AI-DSL)",
        "service_composer.proto", "ServiceComposer", "ComposeService",
        "10-service-composer-aidsl",
        (("request", "req"),),
        ("plan",),
    ),
)

BY_ID = {s.service_id: s for s in SERVICES}
BY_RPC = {(s.service_id, s.rpc): s for s in SERVICES}
