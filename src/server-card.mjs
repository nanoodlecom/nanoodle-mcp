/**
 * MCP Server Card (SEP-2127) + AI Catalog — pre-connection discovery for the
 * hosted endpoint, generated at request time from the same sources of truth
 * as everything else the server publishes:
 *
 *   identity  server.json (the official MCP Registry manifest) — name, title,
 *             description, websiteUrl, repository. Loaded by
 *             loadServerIdentity(); when it is unavailable (e.g. an npm
 *             install, whose tarball does not carry server.json) the card
 *             fails closed and http.mjs serves no discovery routes at all.
 *   tools     listTools() — the exact array tools/list returns, re-read on
 *             every request so the card can never drift from the live list.
 *   endpoint  the serveHttp instance's own public origin + /mcp, so each
 *             deployment (Nano door, NEAR door, …) advertises itself.
 *
 * SEP-2127 is Final, and its discovery design is NOT "one well-known file":
 * an AI Catalog at /.well-known/ai-catalog.json points at the card, and the
 * card's reserved home is GET <streamable-http-url>/server-card, served as
 * application/mcp-server-card+json with CORS + cache headers. The older
 * /.well-known/mcp/server-card.json location is listed in the SEP under
 * "Alternatives considered" — but the scanners and directories that exist
 * today (AIScan P2, Cloudflare's mcpServerCard) still probe exactly that
 * path, so the same card body is served there too, as application/json.
 * One generator, three routes:
 *
 *   GET /mcp/server-card                    the card (SEP-2127 reserved home)
 *   GET /.well-known/mcp/server-card.json   the same card (legacy/scanner path)
 *   GET /.well-known/ai-catalog.json        catalog entry pointing at the card
 *
 * Shape notes:
 * - The card body validates against the SEP-2127 v1 schema ($schema, name,
 *   description, version are its required fields; description is capped at
 *   100 chars there, so a longer registry description is shortened at a
 *   word boundary — server.json's current 99 chars pass through untouched).
 * - SEP-2127 cards deliberately do not enumerate primitives. The tool list
 *   and the payment summary therefore ride in the schema's sanctioned
 *   extension point, _meta["com.nanoodle/discovery"], derived from
 *   listTools() and from the payment gates actually composed on the
 *   instance — advisory discovery data, never a second source of truth.
 * - Nothing here changes tool behavior, payment paths, or defaults; with no
 *   identity the routes simply do not exist (404 like any unknown path),
 *   and stdio mode never composes an HTTP surface at all.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const SERVER_CARD_SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
export const SERVER_CARD_WELL_KNOWN_PATH = "/.well-known/mcp/server-card.json";
export const AI_CATALOG_PATH = "/.well-known/ai-catalog.json";
export const MCP_ENDPOINT_PATH = "/mcp";
export const SERVER_CARD_PATH = `${MCP_ENDPOINT_PATH}/server-card`;
/** Paths the discovery routes answer (GET/HEAD) and preflight (OPTIONS). */
export const DISCOVERY_PATHS = new Set([SERVER_CARD_PATH, SERVER_CARD_WELL_KNOWN_PATH, AI_CATALOG_PATH]);
export const DISCOVERY_META_KEY = "com.nanoodle/discovery";
const DESCRIPTION_MAX = 100; // SEP-2127 v1 schema: description maxLength

/**
 * The registry identity from server.json, or null when it cannot be read.
 * Callers treat null as "no card": fail closed, never invent an identity.
 */
export function loadServerIdentity() {
  try {
    const server = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
    if (!server?.name || !server?.description || !server?.version) return null;
    return server;
  } catch {
    return null;
  }
}

/** Fit the schema's 100-char description cap, cutting at a word boundary. */
function fitDescription(description) {
  const text = String(description ?? "");
  if (text.length <= DESCRIPTION_MAX) return text;
  const cut = text.slice(0, DESCRIPTION_MAX - 1);
  const word = cut.lastIndexOf(" ");
  return `${word > 0 ? cut.slice(0, word) : cut}…`;
}

/**
 * The SEP-2127 card for one HTTP instance. Returns null without an identity.
 * `version` is the instance's runtime version (what /version and initialize
 * report — the card must not contradict the live server); identity.version
 * is only the fallback. `tools` is a listTools() result; `payments` is the
 * instance's own summary object, passed through under _meta.
 */
export function buildServerCard({ identity, version, endpoint, tools = [], payments = null } = {}) {
  if (!identity?.name || !identity?.description) return null;
  const card = {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: identity.name,
    ...(identity.title ? { title: identity.title } : {}),
    description: fitDescription(identity.description),
    version: version || identity.version,
    ...(identity.websiteUrl ? { websiteUrl: identity.websiteUrl } : {}),
    ...(identity.repository?.source && identity.repository?.url
      ? { repository: { source: identity.repository.source, url: identity.repository.url } }
      : {}),
    remotes: [{ type: "streamable-http", url: endpoint }],
    _meta: {
      [DISCOVERY_META_KEY]: {
        tools: tools.map((t) => ({
          name: t.name,
          ...(t.title ? { title: t.title } : {}),
          ...(t.description ? { description: t.description } : {}),
          ...(t.annotations ? { annotations: t.annotations } : {}),
        })),
        ...(payments ? { payments } : {}),
      },
    },
  };
  return card;
}

/**
 * The AI Catalog (SEP-2127 discovery starts here): one entry pointing at
 * this instance's card at its reserved location. specVersion follows the
 * AI Catalog spec's current release candidate ("0.9"; its examples in the
 * MCP discovery doc show the same value for implementations today).
 */
export function buildAiCatalog({ identity, endpoint } = {}) {
  if (!identity?.name || !endpoint) return null;
  const host = new URL(endpoint).host;
  const shortName = identity.name.split("/").at(-1);
  return {
    specVersion: "0.9",
    entries: [
      {
        identifier: `urn:air:${host}:mcp:${shortName}`,
        type: "application/mcp-server-card+json",
        url: `${endpoint}/server-card`,
      },
    ],
  };
}

/** Strong ETag for a serialized discovery body (quoted, per RFC 9110). */
export function discoveryEtag(body) {
  return `"${createHash("sha256").update(body).digest("hex")}"`;
}
