import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { serveHttp } from "../src/http.mjs";
import {
  loadServerIdentity,
  buildServerCard,
  buildAiCatalog,
  discoveryEtag,
  DISCOVERY_META_KEY,
  SERVER_CARD_SCHEMA_URL,
  SERVER_CARD_WELL_KNOWN_PATH,
  AI_CATALOG_PATH,
  SERVER_CARD_PATH,
} from "../src/server-card.mjs";

const serverJson = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
const ENDPOINT = "https://mcp.example.test/mcp";

const fixtureTools = () => [
  {
    name: "alpha_workflow",
    title: "Alpha Workflow",
    description: "Runs the alpha graph.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: { type: "object" },
  },
  {
    name: "beta_check",
    title: "Beta Check",
    description: "Reads beta state.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object" },
  },
];

/** The _meta tool projection the card must carry for a listTools() result. */
const projected = (tools) => tools.map((t) => ({
  name: t.name,
  ...(t.title ? { title: t.title } : {}),
  ...(t.description ? { description: t.description } : {}),
  ...(t.annotations ? { annotations: t.annotations } : {}),
}));

test("buildServerCard derives identity, endpoint and tools from the sources of truth", () => {
  const tools = fixtureTools();
  const card = buildServerCard({ identity: serverJson, version: "1.2.3", endpoint: ENDPOINT, tools, payments: { model: "pay-per-call", rails: [] } });
  assert.equal(card.$schema, SERVER_CARD_SCHEMA_URL);
  assert.equal(card.name, serverJson.name);
  assert.match(card.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/); // SEP-2127 reverse-DNS name
  assert.equal(card.title, serverJson.title);
  assert.equal(card.description, serverJson.description);
  assert.ok(card.description.length <= 100, "SEP-2127 caps description at 100 chars");
  assert.equal(card.version, "1.2.3", "runtime version wins over the manifest's");
  assert.equal(card.websiteUrl, serverJson.websiteUrl);
  assert.deepEqual(card.repository, { source: serverJson.repository.source, url: serverJson.repository.url });
  assert.deepEqual(card.remotes, [{ type: "streamable-http", url: ENDPOINT }]);
  assert.deepEqual(card._meta[DISCOVERY_META_KEY].tools, projected(tools));
  assert.deepEqual(card._meta[DISCOVERY_META_KEY].payments, { model: "pay-per-call", rails: [] });
});

test("buildServerCard shortens an over-long registry description at a word boundary", () => {
  const identity = { ...serverJson, description: `${"word ".repeat(40)}end` };
  const card = buildServerCard({ identity, endpoint: ENDPOINT });
  assert.ok(card.description.length <= 100);
  assert.ok(card.description.endsWith("…"));
  assert.ok(!card.description.slice(0, -1).endsWith(" "), "cut lands on a word boundary");
});

test("buildServerCard and buildAiCatalog fail closed without an identity", () => {
  assert.equal(buildServerCard({ identity: null, endpoint: ENDPOINT }), null);
  assert.equal(buildServerCard({ endpoint: ENDPOINT }), null);
  assert.equal(buildAiCatalog({ identity: null, endpoint: ENDPOINT }), null);
  assert.equal(buildAiCatalog({ identity: serverJson, endpoint: null }), null);
});

test("buildAiCatalog points at the card's reserved location on the same endpoint", () => {
  const catalog = buildAiCatalog({ identity: serverJson, endpoint: ENDPOINT });
  assert.equal(catalog.specVersion, "0.9");
  assert.equal(catalog.entries.length, 1);
  const [entry] = catalog.entries;
  assert.equal(entry.type, "application/mcp-server-card+json");
  assert.equal(entry.url, `${ENDPOINT}/server-card`);
  assert.equal(entry.identifier, `urn:air:mcp.example.test:mcp:${serverJson.name.split("/").at(-1)}`);
});

test("loadServerIdentity reads the repo's server.json", () => {
  const identity = loadServerIdentity();
  assert.equal(identity.name, serverJson.name);
  assert.equal(identity.version, serverJson.version);
});

async function world(t, opts = {}) {
  let tools = fixtureTools();
  const server = await serveHttp({
    host: "127.0.0.1", port: 0, publicBase: "http://mcp.example.test", name: "nanoodle-mcp", version: "9.9.9-test",
    listTools: () => tools,
    callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    log: () => {},
    ...opts,
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  return { base, setTools: (next) => { tools = next; } };
}

test("HTTP: the well-known card is served as JSON and matches listTools()", async (t) => {
  const { base } = await world(t);
  const res = await fetch(base + SERVER_CARD_WELL_KNOWN_PATH);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^application\/json/);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.ok(res.headers.get("etag"), "card carries an ETag");
  const card = await res.json();
  assert.equal(card.$schema, SERVER_CARD_SCHEMA_URL);
  assert.equal(card.name, serverJson.name);
  assert.equal(card.version, "9.9.9-test");
  assert.deepEqual(card.remotes, [{ type: "streamable-http", url: "http://mcp.example.test/mcp" }]);
  assert.deepEqual(card._meta[DISCOVERY_META_KEY].tools, projected(fixtureTools()));
  // No gate composed in this world: the payment summary must say so.
  assert.equal(card._meta[DISCOVERY_META_KEY].payments.model, "operator-balance");
  assert.deepEqual(card._meta[DISCOVERY_META_KEY].payments.rails, []);
});

test("HTTP: the reserved /mcp/server-card serves the same body with the card media type", async (t) => {
  const { base } = await world(t);
  const [reserved, wellKnown] = await Promise.all([
    fetch(base + SERVER_CARD_PATH),
    fetch(base + SERVER_CARD_WELL_KNOWN_PATH),
  ]);
  assert.equal(reserved.status, 200);
  assert.match(reserved.headers.get("content-type"), /^application\/mcp-server-card\+json/);
  assert.equal(reserved.headers.get("access-control-allow-origin"), "*");
  assert.match(reserved.headers.get("cache-control"), /max-age=3600/);
  assert.equal(await reserved.text(), await wellKnown.text(), "one generator, one body, two homes");
});

test("HTTP: the AI catalog points at this instance's card", async (t) => {
  const { base } = await world(t);
  const res = await fetch(base + AI_CATALOG_PATH);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^application\/ai-catalog\+json/);
  const catalog = await res.json();
  assert.equal(catalog.entries[0].type, "application/mcp-server-card+json");
  assert.equal(catalog.entries[0].url, "http://mcp.example.test/mcp/server-card");
});

test("HTTP: ETag revalidation answers 304 and the card tracks listTools() changes", async (t) => {
  const { base, setTools } = await world(t);
  const first = await fetch(base + SERVER_CARD_PATH);
  const etag = first.headers.get("etag");
  assert.equal(etag, discoveryEtag(await first.text()));
  const revalidated = await fetch(base + SERVER_CARD_PATH, { headers: { "If-None-Match": etag } });
  assert.equal(revalidated.status, 304);
  // Tools are re-read per request: a changed list changes the card (and its ETag).
  setTools([{ name: "gamma_new", title: "Gamma New", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }]);
  const changed = await fetch(base + SERVER_CARD_PATH, { headers: { "If-None-Match": etag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), etag);
  const card = await changed.json();
  assert.deepEqual(card._meta[DISCOVERY_META_KEY].tools.map((x) => x.name), ["gamma_new"]);
});

test("HTTP: discovery preflight allows If-None-Match", async (t) => {
  const { base } = await world(t);
  const res = await fetch(base + SERVER_CARD_PATH, { method: "OPTIONS" });
  assert.equal(res.status, 204);
  assert.match(res.headers.get("access-control-allow-headers"), /If-None-Match/);
});

test("HTTP: without a server identity the discovery routes do not exist", async (t) => {
  const { base } = await world(t, { serverIdentity: null });
  for (const path of [SERVER_CARD_PATH, SERVER_CARD_WELL_KNOWN_PATH, AI_CATALOG_PATH]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 404, `${path} fails closed`);
  }
  const preflight = await fetch(base + SERVER_CARD_PATH, { method: "OPTIONS" });
  assert.doesNotMatch(preflight.headers.get("access-control-allow-headers") || "", /If-None-Match/);
});

test("HTTP: only advertise USDC when the NEAR listener enables it", async (t) => {
  for (const enabled of [false, true]) {
    const { base } = await world(t, { nearGate: {}, usdc: { enabled } });
    const card = await (await fetch(base + SERVER_CARD_PATH)).json();
    const payments = card._meta[DISCOVERY_META_KEY].payments;
    assert.equal(payments.model, "pay-per-call");
    assert.deepEqual(payments.rails.map((r) => r.rail), enabled ? ["near", "near-usdc"] : ["near"]);
  }
});
