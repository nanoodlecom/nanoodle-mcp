import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, openSync, fsyncSync, closeSync, renameSync } from "node:fs";
import { readdirSync, statfsSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { Workflow } from "nanoodle";
import { authorAddress } from "./wallet.mjs";
import { buildInputSchema, keyedInputs, ParamsError } from "./tools.mjs";
import { createWorkflowRunner } from "./market/runner.mjs";
import { assertCreatorGraph, creatorPayoutAddress } from "./creator-format.mjs";
import { recommendPrice } from "./market/catalog.mjs";
import { preloadCheck } from "./custom-workflow.mjs";
import { creatorProbe, isCreatorUpload } from "./creator-probe.mjs";
import { hostedInputRefusals } from "./hosted-inputs.mjs";
import { hostedUrl } from "./hosted-https.mjs";

export const WORKFLOW_ID = /^wf_[a-f0-9]{24}$/;
const paymentKeys = new Set(["_pay_with", "_payment_id", "_payment_tx", "_payment_sender"]);
const acceptEndpoints = "_accept_endpoints";
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// These native field ports are optional in the executor/editor. A saved text
// feeding only one of them remains recipe configuration (e.g. video motion).
const optionalPorts = new Set(["ivideo.prompt", "llm.system", "model3d.prompt"]);
function detectInputNodes(wf) {
  const byId = new Map(wf.graph.nodes.map(n => [n.id, n]));
  return keyedInputs(wf).filter(({ inp, optional, hasDef }) => {
    const n = byId.get(inp.nodeId);
    if ((!["text", "choice"].includes(n.type) && !isCreatorUpload(n.type)) || !n.name?.trim()) return false;
    const links = wf.graph.links.filter(l => l.from.node === n.id);
    if (!links.length) return false;
    if (hasDef && (optional || links.every(l => optionalPorts.has(`${byId.get(l.to.node).type}.${l.to.port}`)))) return false;
    return true;
  }).map(({ inp }) => inp.nodeId);
}

function inputShape(graph, inputNodeIds) {
  const wf = Workflow.fromJSON(JSON.stringify(graph), { quiet: true });
  // Absent on legacy records: retain their published interface exactly.
  const visible = new Set(inputNodeIds || graph.nodes.filter(n => ["text", "choice"].includes(n.type) && n.name).map(n => String(n.id)));
  const inputs = keyedInputs(wf, { exactAliases: true }).filter(({ inp }) => visible.has(String(inp.nodeId)));
  if (inputs.some(({ inp, safe }) => safe.startsWith("_") || ["__proto__", "constructor", "prototype"].includes(safe) || (inputNodeIds && (inp.key.startsWith("_") || ["__proto__", "constructor", "prototype"].includes(inp.key))))) throw new ParamsError("Customer input names must not begin with an underscore or use a reserved object key");
  const schema = buildInputSchema(wf, inputs, { hosted: true, remote: true });
  for (const { inp, safe, optional, hasDef } of inputs) {
    if (!isCreatorUpload(wf.graph.nodes.find(n => n.id === inp.nodeId)?.type)) continue;
    // A file field may have a private saved URL, file name or inline data.
    // Only its public label, type and optionality belong in the form.
    const format = inp.kind === "document" ? "UTF-8 TXT, Markdown or CSV in a base64 data: URL"
      : (inp.kind === "model3d" ? "Self-contained GLB" : inp.label) + " as a public HTTPS URL or a base64 data: URL";
    schema.properties[safe] = { type: "string", "x-nanoodle-kind": inp.kind,
      description: (optional || hasDef ? "Optional. " : "Required. ") + format + "." };
  }
  return { inputs, schema: { ...schema, required: schema.required || [], additionalProperties: false } };
}

// Derive this from the same immutable graph as the payment call, including
// after a restart. No request, path or other endpoint configuration is public.
function endpointDisclosure(graph) {
  const origins = new Set();
  for (const node of graph.nodes) {
    if (node.type !== "endpoint") continue;
    try { origins.add(hostedUrl(node.fields?.url).origin); }
    catch { throw new ParamsError("This workflow needs a valid public HTTPS endpoint."); }
  }
  return origins.size ? { endpointOrigins: [...origins] } : {};
}

function consentNote(origins) {
  if (!origins) return "";
  return ` This workflow can send your inputs and workflow data to ${origins.join(", ")}. These services may charge separately. Get the user's consent before calling run_workflow and include ${acceptEndpoints}: true on each call. price_workflow does not contact these services.`;
}

/**
 * A hosting request refused for volume, not for its content: too many from
 * one client, or too many new workflows right now. `status` is the HTTP
 * status (429 for one client, 503 for the whole server) and `retryAfterS`
 * says when to come back.
 */
export class HostingLimitError extends Error {
  constructor(message, { status = 429, retryAfterS = 60 } = {}) {
    super(message);
    this.name = "HostingLimitError";
    this.status = status;
    this.retryAfterS = Math.max(1, Math.ceil(retryAfterS));
  }
}

/**
 * One address as a limit key: IPv4 as is (IPv4-mapped IPv6 unwrapped), IPv6
 * by its /64, anything else null. A port is dropped ("198.51.100.7:4444",
 * "[2001:db8::1]:443"): some proxies write it, and it is not part of who asks.
 */
function addressKey(raw) {
  let a = String(raw || "").trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(a), v4port = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(a);
  a = (bracketed ? bracketed[1] : v4port ? v4port[1] : a).split("%")[0];
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(a)) a = a.slice(7);
  const family = isIP(a);
  if (family === 4) return a;
  if (family !== 6) return null;
  // One subscriber usually holds a whole /64, so a /64 is one client.
  const [head, tail] = a.toLowerCase().split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const dotted = t.length && t.at(-1).includes(".") ? 1 : 0;
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length - dotted)).fill("0"), ...t];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

/**
 * Who is asking, for the creator intake's limits. Production runs behind a
 * reverse proxy on loopback (docs/near-payments.md), which appends the real
 * client as the rightmost X-Forwarded-For entry; entries to its left are
 * whatever the client sent and are ignored. A peer that is not loopback
 * connected directly, so its own address is used and the header is ignored:
 * it cannot pick an identity. A proxy that passes the client's own header
 * through instead of appending to it (nginx without proxy_set_header, an SSH
 * tunnel) lets clients choose their identity, and so their network too; then
 * only the server-wide limit holds.
 */
export function creatorClientKey({ remoteAddress, forwardedFor } = {}) {
  const peer = String(remoteAddress || "").replace(/^::ffff:/i, "");
  const loopback = peer === "::1" || /^127\./.test(peer);
  if (loopback && forwardedFor) {
    const proxied = addressKey(String(forwardedFor).split(",").map((s) => s.trim()).filter(Boolean).at(-1));
    if (proxied) return proxied;
  }
  return addressKey(remoteAddress) || "unknown";
}

/**
 * The network a client key belongs to: IPv4 by /24, IPv6 by /48. One party
 * with many addresses usually holds them in one such block (a /48 holds
 * 65,536 /64s), so the intake also limits each network.
 */
export function creatorNetworkKey(client) {
  const c = String(client || "");
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(c);
  if (v4) return `${v4[1]}.0/24`;
  const v6 = /^([0-9a-f]+:[0-9a-f]+:[0-9a-f]+):[0-9a-f]+::\/64$/.exec(c);
  return v6 ? `${v6[1]}::/48` : c;
}

/** Sliding-window counts per client, in memory only: no client address is ever written to disk. */
function clientLimiter({ max, windowMs, now }) {
  const hits = new Map();
  const live = (client) => {
    const t = now(), list = (hits.get(client) || []).filter((at) => t - at < windowMs);
    if (list.length) hits.set(client, list); else hits.delete(client);
    return list;
  };
  return {
    /** Seconds until this client may act again; 0 when it may act now. */
    wait(client) { const list = live(client); return list.length < max ? 0 : (list[0] + windowMs - now()) / 1000; },
    /** How many times this client acted in the window. */
    count(client) { return live(client).length; },
    record(client) {
      if (hits.size >= 10_000) for (const key of [...hits.keys()]) live(key); // forget idle clients
      while (hits.size >= 50_000) hits.delete(hits.keys().next().value); // a flood of addresses: oldest first
      hits.set(client, [...live(client), now()]);
    },
  };
}

const DAY_MS = 24 * 3600_000;
/** A flood must not flood the operator log: each kind of line is written at most this often. */
const LOG_EVERY_MS = 10 * 60_000;
const waitText = (s) => s < 90 ? `${Math.ceil(s)} seconds` : s < 5400 ? `${Math.ceil(s / 60)} minutes` : `${Math.ceil(s / 3600)} hours`;

/**
 * Immutable hosted workflows. Graphs stay server-side.
 *
 * Hosting is anonymous and immediate, so its limits are what keep one party
 * from using it up, and none of them is permanent:
 *   - maxPerClient new workflows per client and maxPerNetwork per network
 *     (creatorNetworkKey) per clientWindowMs, and maxChecksPerClient checks
 *     (each one prices a graph) per checkWindowMs;
 *   - maxWorkflows new workflows per capacityWindowMs across all clients,
 *     counted from each record's createdAt. Once they are used, a network
 *     that has hosted fewer than minNetworkShare in the window still gets in,
 *     from a reserve of reserveWorkflows per window; when that is used too,
 *     everyone waits. A flood from a few networks therefore cannot stop every
 *     other network from hosting, and no number of networks can take more
 *     than maxWorkflows + reserveWorkflows in a window: using up the reserve
 *     takes reserveWorkflows / minNetworkShare networks that had not hosted
 *     that window, and it frees again as the window moves. The per-network
 *     and reserve counts are in memory, so a restart forgets them;
 *   - no limit on how many are stored. workflows.json keeps the newest
 *     stateFileWorkflows records (it is held in memory and rewritten on every
 *     new one, so it stays at the size the old 250-record cap allowed);
 *     older records move to archive/<id>.json, one file each, read when asked
 *     for and still live at the same URL. Nothing is ever deleted. New
 *     hosting pauses only while the disk holding the store has less than
 *     minFreeBytes free, so a flood never fills the disk the payment ledgers
 *     live on.
 */
export function createHostedWorkflows({ dir, callTool, publicBase, mediaBase = publicBase, merchant, network, usdc, baseUrl, fetch = globalThis.fetch, maxWorkflows = 250, maxDepositUsd = 2,
  capacityWindowMs = DAY_MS, maxPerClient = 20, maxPerNetwork = 40, clientWindowMs = DAY_MS, maxChecksPerClient = 120, checkWindowMs = 3600_000,
  minNetworkShare = 1, reserveWorkflows = maxWorkflows, stateFileWorkflows = 250, minFreeBytes = 512 * 1024 * 1024, freeBytes = null, now = Date.now, log = () => {} }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "workflows.json");
  const archive = join(dir, "archive");
  // The server-wide window is counted from workflows.json, so it must hold at least one window's records.
  stateFileWorkflows = Math.max(stateFileWorkflows, maxWorkflows);
  // Free space on the store's disk; unknown (no statfs) never blocks hosting.
  const diskFree = freeBytes || (() => { try { const st = statfsSync(dir); return Number(st.bavail) * Number(st.bsize); } catch { return Infinity; } });
  let state;
  try { state = JSON.parse(readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; state = { v: 1, workflows: {} }; }
  if (state.v !== 1 || !state.workflows || typeof state.workflows !== "object" || Array.isArray(state.workflows)) throw new Error("Invalid hosted workflow state");
  let persisted = JSON.stringify(state);
  function save() {
    const tmp = file + ".tmp";
    try {
      const text = JSON.stringify(state), fd = openSync(tmp, "w", 0o600);
      try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, file); const d = openSync(dir, "r"); try { fsyncSync(d); } finally { closeSync(d); }
      persisted = text;
    } catch (e) { state = JSON.parse(persisted); throw e; }
  }
  const runner = createWorkflowRunner({ apiKey: "pricing-only", budgetUsd: maxDepositUsd, baseUrl, publicBase: mediaBase, fetch });
  /** An archived record, read from its own file; null when there is none. */
  function archived(id) {
    let record;
    try { record = JSON.parse(readFileSync(join(archive, `${id}.json`), "utf8")); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
    return record && record.id === id ? record : null;
  }
  function get(id) {
    if (!WORKFLOW_ID.test(String(id))) return null;
    return Object.hasOwn(state.workflows, id) ? structuredClone(state.workflows[id]) : archived(id);
  }
  /**
   * Keep workflows.json to its newest stateFileWorkflows records: older ones
   * are written to archive/ first (each fsync'd), then dropped from the state
   * file. A crash in between leaves a record in both places; get() reads the
   * state file first and the next pass rewrites the same archive file.
   */
  function archiveOldest() {
    const ids = Object.keys(state.workflows);
    if (ids.length <= stateFileWorkflows) return [];
    const at = (id) => (Number.isFinite(state.workflows[id].createdAt) ? state.workflows[id].createdAt : -Infinity);
    const moved = ids.sort((a, b) => at(a) - at(b)).slice(0, ids.length - stateFileWorkflows);
    mkdirSync(archive, { recursive: true, mode: 0o700 });
    for (const id of moved) {
      const target = join(archive, `${id}.json`), tmp = target + ".tmp", fd = openSync(tmp, "w", 0o600);
      try { writeFileSync(fd, JSON.stringify(state.workflows[id])); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, target);
    }
    const d = openSync(archive, "r"); try { fsyncSync(d); } finally { closeSync(d); }
    for (const id of moved) delete state.workflows[id];
    return moved;
  }
  function publicView(record) {
    if (!record) return null;
    const { schema } = inputShape(record.graph, record.inputNodeIds);
    return { id: record.id, status: "live", name: record.name, description: record.description, author: record.author, inputName: record.inputName,
      schema, ...endpointDisclosure(record.graph), url: `${publicBase}/workflows/${record.id}`, mcpUrl: `${publicBase}/workflows/${record.id}/mcp`,
      estimatedCostUsd: record.estimatedCostUsd, recommendedPriceUsd: record.recommendedPriceUsd };
  }
  const checks = clientLimiter({ max: maxChecksPerClient, windowMs: checkWindowMs, now });
  const publishes = clientLimiter({ max: maxPerClient, windowMs: clientWindowMs, now });
  const networks = clientLimiter({ max: maxPerNetwork, windowMs: clientWindowMs, now });
  // Each network's new workflows in the capacity window, and the reserve taken once the allowance is used.
  const shares = clientLimiter({ max: Infinity, windowMs: capacityWindowMs, now });
  const reserve = clientLimiter({ max: reserveWorkflows, windowMs: capacityWindowMs, now });
  // Each kind of operator line at most once per LOG_EVERY_MS, with the count since the last one.
  const lastLog = new Map();
  function note(kind, add, line) {
    const t = now(), seen = lastLog.get(kind) || { at: -Infinity, n: 0 };
    seen.n += add;
    if (t - seen.at >= LOG_EVERY_MS) { log(line(seen.n)); seen.at = t; seen.n = 0; }
    lastLog.set(kind, seen);
  }
  async function check(body, { client = "local" } = {}) {
    // Every check prices a graph, so a client's checks are bounded before any work.
    const wait = checks.wait(client);
    if (wait > 0) throw new HostingLimitError(`Too many workflow checks from this address. Please try again in ${waitText(wait)}.`, { retryAfterS: wait });
    checks.record(client);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ParamsError("Expected a workflow submission");
    let graph = body.graph;
    if (typeof graph === "string") { try { graph = JSON.parse(graph); } catch { throw new ParamsError("The workflow is not valid JSON"); } }
    try { assertCreatorGraph(graph); } catch (e) { throw new ParamsError(e.message); }
    // The engine's loader takes time that grows with the square of the node count,
    // and this check answers anonymous callers: 9,000 tiny nodes fit the body limit
    // and held the server for 38 s. A graph its price check would not load either
    // (far over the node or link cap) is refused before the engine sees it.
    const pre = preloadCheck(graph, { limits: runner.limits });
    if (!pre.loadable) { const e = new ParamsError(pre.refusals.map(r => r.message).join("\n")); e.refusals = pre.refusals; throw e; }
    const wf = Workflow.fromJSON(JSON.stringify(graph), { quiet: true });
    // Explicit legacy clients selected one named Text for the pricing probe,
    // while publishing all formerly visible inputs. Preserve that contract;
    // the automatic browser flow omits inputName and uses inferred inputs.
    const legacy = !!body.inputName;
    if (legacy && !graph.nodes.some(n => n.type === "text" && typeof n.name === "string" && n.name && n.name === body.inputName)) throw new ParamsError("Choose the named text input for the user’s request");
    // In the SDK a disconnected file would become a downloadable result.
    // Reject it at publication, even if the author locked the field.
    if (wf.outputs.some(o => isCreatorUpload(o.type))) throw new ParamsError("Connect each upload to a workflow step. An unconnected upload would return the original file to customers.");
    const inputNodeIds = legacy ? undefined : detectInputNodes(wf), shape = inputShape(graph, inputNodeIds);
    if (!shape.inputs.length) throw new ParamsError("No customer inputs were detected. Connect named Text, Choice or file upload nodes to the workflow. Keep private fields locked.");
    if (legacy && !shape.inputs.some(({ inp }) => inp.key === body.inputName)) throw new ParamsError("Choose an unlocked named text input for the user’s request");
    const inputName = body.inputName || (shape.inputs.length === 1 ? shape.inputs[0].inp.key : null);
    let author; try { creatorPayoutAddress(graph); author = authorAddress(graph.x402); } catch (e) { throw new ParamsError(e.message); }
    const name = String(body.name || graph.name || "").trim();
    if (!name || name.length > 80) throw new ParamsError("Give this workflow a name of 1–80 characters");
    const description = String(body.description || "").trim();
    if (description.length > 2000) throw new ParamsError("Keep the description under 2,000 characters");
    const probeInputs = creatorProbe(wf.graph, shape.inputs, legacy ? inputName : null, runner.limits);
    const priced = await runner.price({ graph, inputs: probeInputs });
    if (!priced.ok) { const e = new ParamsError(priced.refusals.map(r => r.message).join("\n")); e.refusals = priced.refusals; throw e; }
    // Keep only the executable graph and the explicit payout field. Unknown
    // top-level editor/provider settings must not become hosted credentials.
    graph = author ? { ...wf.graph, x402: { author } } : { ...wf.graph };
    return { name, description, author, graph, inputName, inputNodeIds, schema: shape.schema, ...endpointDisclosure(graph), estimatedCostUsd: priced.pricing.estimatedCostUsd,
      recommendedPriceUsd: recommendPrice({ depositUsd: priced.pricing.depositUsd }) };
  }
  function tools(id) {
    const record = get(id); if (!record) return [];
    const { schema } = inputShape(record.graph, record.inputNodeIds);
    const { endpointOrigins } = endpointDisclosure(record.graph);
    const consent = consentNote(endpointOrigins);
    const executionSchema = !consent ? schema : {
      ...schema, required: [...schema.required, acceptEndpoints],
      properties: { ...schema.properties, [acceptEndpoints]: { type: "boolean", const: true,
        description: `Only set to true with permission to send data to ${endpointOrigins.join(", ")}.` } },
    };
    return ["run_workflow", "price_workflow"].map(name => ({ name,
      // Directory reviewers (Claude Connectors, OpenAI) require a title and
      // readOnlyHint/destructiveHint on every tool — classified honestly:
      // price_workflow only reads, run_workflow executes and spends per call.
      title: name === "price_workflow" ? `Price ${record.name} (free)` : record.name,
      annotations: name === "price_workflow"
        ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
        : { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description: name === "price_workflow" ? "Check the cost of this hosted workflow for free. No models run."
        + (consent ? ` This check does not contact ${endpointOrigins.join(", ")}. A run can send workflow data to these services.` : "")
        : `${record.description || record.name} Hosted by Nanoodle. Quote first, then pay NEAR or USDC. Unused funds return automatically. ${record.author ? "Creator earnings go to the graph's embedded Nano address." : "No creator payout is configured for this workflow."}${consent}`,
      inputSchema: { ...schema, required: name === "run_workflow" ? executionSchema.required : schema.required,
        properties: { ...(name === "run_workflow" ? executionSchema.properties : schema.properties),
        _pay_with: { type: "string", enum: ["near", ...(usdc?.enabled ? ["usdc"] : [])] },
        ...(name === "run_workflow" ? Object.fromEntries(["_payment_id", "_payment_tx", "_payment_sender"].map(key => [key, { type: "string" }])) : {}) } } }));
  }
  return {
    dir, publicBase, merchant, network, usdc, get, publicView: id => publicView(get(id)), check, clientKey: creatorClientKey,
    all: () => {
      let names = [];
      try { names = readdirSync(archive); } catch (e) { if (e.code !== "ENOENT") throw e; }
      const old = names.map(n => /^(wf_[a-f0-9]{24})\.json$/.exec(n)?.[1]).filter(id => id && !Object.hasOwn(state.workflows, id)).map(archived).filter(Boolean);
      return [...old, ...Object.values(state.workflows).map(r => structuredClone(r))];
    },
    /** `client` is creatorClientKey() of the request; resubmitting a hosted workflow never counts against a limit. */
    async submit(body, { client = "local" } = {}) {
      const checked = await check(body, { client }), id = "wf_" + createHash("sha256").update(JSON.stringify(canonical({ graph: checked.graph, name: checked.name, description: checked.description, inputName: checked.inputName, inputNodeIds: checked.inputNodeIds }))).digest("hex").slice(0, 24);
      if (!get(id)) {
        const t = now(), records = Object.values(state.workflows), net = creatorNetworkKey(client);
        const mine = publishes.wait(client);
        if (mine > 0) throw new HostingLimitError(`This address has hosted ${maxPerClient} new workflows recently, the most allowed. Please try again in ${waitText(mine)}. Workflows already hosted stay live.`, { retryAfterS: mine });
        const ours = networks.wait(net);
        if (ours > 0) throw new HostingLimitError(`This network has hosted ${maxPerNetwork} new workflows recently, the most allowed. Please try again in ${waitText(ours)}. Workflows already hosted stay live.`, { retryAfterS: ours });
        // Only recent records count, so this cap frees up as the window moves on.
        // workflows.json keeps at least maxWorkflows of the newest records, so a full window is always seen.
        const recent = records.map((r) => r.createdAt).filter((at) => Number.isFinite(at) && t - at < capacityWindowMs).sort((a, b) => a - b);
        let fromReserve = false;
        if (recent.length >= maxWorkflows) {
          // The window's allowance is used. Before, a few networks could take all
          // of it every day and no one else could host at all; then it was shared
          // out with no ceiling, so enough networks could add records without
          // limit. Now a network that has hosted fewer than minNetworkShare in the
          // window gets in from the reserve, and once that is used everyone waits.
          const freesIn = (recent[recent.length - maxWorkflows] + capacityWindowMs - t) / 1000;
          if (shares.count(net) >= minNetworkShare) {
            note("share", 1, (n) => `hosted workflows: refused ${n} new workflow${n === 1 ? "" : "s"} since the last such line from networks that had already hosted ${minNetworkShare} in the window, once the server-wide allowance of ${maxWorkflows} was used`);
            throw new HostingLimitError(`Hosted workflow capacity is full for now, and this network has had its share of it. Please try again in ${waitText(freesIn)}. Workflows already hosted stay live.`, { status: 503, retryAfterS: freesIn });
          }
          const wait = Math.min(freesIn, reserveWorkflows > 0 ? reserve.wait("server") : Infinity);
          if (reserveWorkflows <= 0 || reserve.count("server") >= reserveWorkflows) {
            note("reserve", 1, (n) => `hosted workflows: refused ${n} new workflow${n === 1 ? "" : "s"} since the last such line: the server-wide allowance of ${maxWorkflows} and the reserve of ${reserveWorkflows} for networks new to the window are both used`);
            throw new HostingLimitError(`Hosted workflow capacity is full for now. Please try again in ${waitText(wait)}. Workflows already hosted stay live.`, { status: 503, retryAfterS: wait });
          }
          fromReserve = true;
        }
        const free = diskFree();
        if (free < minFreeBytes) {
          note("disk", 1, () => `hosted workflows: ${Math.floor(free / 1048576)} MiB free on the store's disk, under the ${Math.floor(minFreeBytes / 1048576)} MiB floor; new hosting is paused until there is room`);
          throw new HostingLimitError("Hosted workflow capacity is full. Please try again later.", { status: 503, retryAfterS: 3600 });
        }
        state.workflows[id] = { ...checked, id, createdAt: t };
        let moved;
        try { moved = archiveOldest(); } catch (e) { delete state.workflows[id]; throw e; }
        save();
        publishes.record(client);
        networks.record(net);
        shares.record(net);
        if (fromReserve) reserve.record("server");
        if (moved.length) note("archive", moved.length, (n) => `hosted workflows: moved ${n} older workflow${n === 1 ? "" : "s"} from workflows.json to archive/ (still live)`);
      }
      return publicView(get(id));
    },
    listTools: tools,
    instructions(id) {
      const record = get(id);
      const disclosure = record ? consentNote(endpointDisclosure(record.graph).endpointOrigins) : "";
      return `Run ${record?.name || "this workflow"} with run_workflow. price_workflow is free.${disclosure} A run first returns a payment quote; pay its exact NEAR or USDC amount, monitor the private pay link, then call run_workflow again with identical inputs and _payment_id. Continue automatically when paid. Never pay or create a replacement quote as a retry. The graph is hosted by Nanoodle; callers supply inputs, not graph JSON. Hosting requires no Nanoodle approval. Connect your agent to this workflow’s MCP endpoint and pay its execution quote from an authorized NEAR/USDC wallet. ${record?.author ? "Successful runs pay the embedded x402.author Nano address." : "No creator payout is configured for this workflow; execution still requires payment."}`;
    },
    async callTool(id, params, ctx) {
      const record = get(id); if (!record) throw new ParamsError("Unknown hosted workflow");
      if (!["run_workflow", "price_workflow"].includes(params?.name)) throw new ParamsError("Use run_workflow or price_workflow");
      const args = params.arguments || {}, { inputs, schema } = inputShape(record.graph, record.inputNodeIds), values = {}, payment = {};
      if (typeof args !== "object" || Array.isArray(args)) throw new ParamsError("Arguments must be an object");
      const { endpointOrigins } = endpointDisclosure(record.graph);
      const consentRequired = params.name === "run_workflow" && !!endpointOrigins;
      if (consentRequired && (!Object.hasOwn(args, acceptEndpoints) || args[acceptEndpoints] !== true))
        throw new ParamsError(`Get permission to send workflow data to ${endpointOrigins.join(", ")} and pass ${acceptEndpoints}: true.`);
      for (const [key, value] of Object.entries(args)) {
        if (consentRequired && key === acceptEndpoints) continue;
        if (paymentKeys.has(key)) { payment[key] = value; continue; }
        const input = inputs.find(i => i.safe === key);
        if (!input || typeof value !== "string") throw new ParamsError(`Unexpected workflow input: ${key}`);
        const choices = schema.properties[key]?.enum;
        if (choices && !choices.includes(value)) throw new ParamsError(`Choose one of the listed values for ${key}`);
        values[input.inp.key] = value;
      }
      for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new ParamsError(`Missing workflow input: ${key}`);
      const refusals = hostedInputRefusals(record.graph, { inputs: values });
      if (refusals.length) throw new ParamsError(refusals[0].message);
      const result = await callTool({ ...params, name: params.name === "price_workflow" ? "price_noodle" : "run_noodle",
        arguments: { graph: record.graph, inputs: values, ...payment } }, { ...ctx, paymentTool: params.name });
      if (result.structuredContent?.payment) {
        result.structuredContent.payment.next = "After payment is confirmed, call run_workflow with these identical inputs and _payment_id."
          + (consentRequired ? ` Include ${acceptEndpoints}: true again.` : "") + " Continue automatically without paying again.";
      }
      if (params.name === "price_workflow" || result.structuredContent?.payment || result.isError) {
        result.content = (result.content || []).map(item => item.type === "text" ? { ...item,
          text: item.text.replace(/\brun_noodle\b/g, "run_workflow").replace(/\bprice_noodle\b/g, "price_workflow") } : item);
      }
      return result;
    },
  };
}
