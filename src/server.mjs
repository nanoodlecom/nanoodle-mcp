/**
 * Minimal MCP server core — JSON-RPC 2.0, no package dependencies.
 *
 * Protocol surface (the whole point is that this file is small enough to read):
 *   initialize                → protocolVersion + capabilities.tools (listChanged) + serverInfo
 *                               (serverInfo.commit is the git short sha when this checkout has one)
 *   notifications/initialized → no response (notifications never get one)
 *   ping                      → {}
 *   tools/list                → tools from the registry
 *   tools/call                → registry.callTool(); run failures become isError content
 *   anything else             → -32601 (requests only)
 *
 * createDispatcher() is the transport-free core: one JSON-RPC message in, one
 * response (or null) out. serveMcp() wraps it in newline-delimited stdio;
 * src/http.mjs wraps the same dispatcher in streamable HTTP for --serve.
 *
 * stdio mode: stdout carries protocol frames ONLY (one JSON object per line).
 * All logging → stderr.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WORKFLOW_META_KEY, workflowMessage } from "./workflow-progress.mjs";

export const LATEST_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

/**
 * The most argument names one tools/call may carry. No tool takes more than a
 * few dozen: a saved tool one per input, run_noodle seven. The payment gates
 * copy and hash a call's arguments before any tool reads them, and two million
 * names (a 32 MiB request) held every caller's requests for 3 to 7 s there, so
 * more than this are refused before anything reads them. The call's params
 * (name, arguments, _meta) are held to it too: the rail router and the hosted
 * workflow endpoints copy them whole.
 */
export const MAX_ARGUMENT_NAMES = 4000;

/**
 * The most values one tools/call's params may hold in all, at any depth (each
 * name in an object and each item in a list counts one), and the most levels
 * of objects and lists they may nest (params itself is the first). The payment
 * gates hash every argument, nested ones included, to bind a quote to its call
 * before any tool counts them: two million names inside one argument (a 27 MiB
 * request) held every caller's requests for 3.4 to 5.4 s there. A call this
 * server checks carries at most a 220,480-byte graph, which holds at most
 * about 110,000 values (two bytes each), and 4,000 input names. The graphs
 * this repository and the engine ship hold a few hundred values and nest five
 * levels at most; an operator's own graph on stdio or an
 * --allow-unsafe-graphs listener, which no byte cap holds, would need lists
 * of thousands of items in its fields to come near either limit.
 */
export const MAX_ARGUMENT_VALUES = 250_000;
export const MAX_ARGUMENT_DEPTH = 64;

/**
 * What makes a tools/call's params too large to hand to any tool, or null.
 * Reads at most MAX_ARGUMENT_VALUES values: a list is counted by its length
 * and an object by its names before any of their values is read, so a request
 * built to stall the server costs one read of its largest object's names.
 * Walks with its own stack, never recursion, so no nesting overflows it.
 */
function oversizedParams(params) {
  let values = 0;
  const pending = [params], levels = [1];
  while (pending.length) {
    const v = pending.pop(), level = levels.pop();
    if (level > MAX_ARGUMENT_DEPTH) return `nest more than ${MAX_ARGUMENT_DEPTH} levels of objects and lists; a tool takes at most ${MAX_ARGUMENT_DEPTH}`;
    const list = Array.isArray(v);
    const names = list ? null : Object.keys(v);
    const n = list ? v.length : names.length;
    values += n;
    if (values > MAX_ARGUMENT_VALUES) return `hold more than ${MAX_ARGUMENT_VALUES} names and list items in all; a tool takes at most ${MAX_ARGUMENT_VALUES}`;
    for (let i = 0; i < n; i++) {
      const x = list ? v[i] : v[names[i]];
      if (x !== null && typeof x === "object") { pending.push(x); levels.push(level + 1); }
    }
  }
  return null;
}

/** The longest progress token a call's progress notifications repeat. */
export const MAX_PROGRESS_TOKEN_CHARS = 1000;

/**
 * The progress token a call asked for (params._meta.progressToken), or
 * undefined when it asked for none. MCP allows a string or a number. Every
 * progress notification repeats the token, and a call can run for minutes
 * with one every 10 s: a 30 MB token (a string, or an object of names) was
 * serialized and written again each time, 390 MB streamed back from one 6 s
 * call, with every other caller held about 0.2 s per notification. Any other
 * token, or a string longer than MAX_PROGRESS_TOKEN_CHARS, gets no progress
 * notifications; the call itself is answered as usual.
 */
export function progressTokenOf(params) {
  const meta = params && typeof params === "object" ? params._meta : null;
  const token = meta && typeof meta === "object" ? meta.progressToken : undefined;
  if (typeof token === "number") return Number.isFinite(token) ? token : undefined;
  return typeof token === "string" && token.length <= MAX_PROGRESS_TOKEN_CHARS ? token : undefined;
}

/** Package root (parent of src/) — `git -C` here, not process.cwd(), so a server started elsewhere still reports its own checkout. */
const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));

let cachedCommit;
/**
 * Short git SHA of this checkout (at least 7 hex digits), or null when git
 * can't answer (packaged install with no .git). Cached for the process.
 * Pass `commit` into createDispatcher / serveHttp to override.
 */
export function gitShortSha() {
  if (cachedCommit !== undefined) return cachedCommit;
  try {
    const sha = execFileSync("git", ["-C", PKG_ROOT, "rev-parse", "--short=7", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    cachedCommit = /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
  } catch {
    cachedCommit = null;
  }
  return cachedCommit;
}

/**
 * Build the transport-free message handler.
 * @param {object} opts
 * @param {string} opts.name        serverInfo.name
 * @param {string} opts.version     serverInfo.version
 * @param {string|null} [opts.commit]  serverInfo.commit — short git sha. Omit to read this checkout; null to suppress.
 * @param {() => Array} opts.listTools
 * @param {() => Promise<void>} [opts.refreshCosts]  load observations before listing tools
 * @param {(params: object) => Promise<object>} opts.callTool  may throw; err.mcpCode → JSON-RPC error
 * @param {string|(() => string|undefined)} [opts.instructions]  server-level guidance surfaced to the client on
 *   initialize; a function is asked again for each initialize (stdio describes what is missing right now)
 * @param {(...args) => void} [opts.log]
 * @returns {(msg: any, ctx?: object|null) => Promise<object|null>} resolves to a JSON-RPC response,
 *   or null when the message is a notification (or a malformed non-request) and gets no reply.
 *   `ctx` (optional) rides through to callTool — a streaming transport passes { streaming, report }
 *   so long-running tools can surface progress.
 */
export function createDispatcher({ name, version, commit, listTools, refreshCosts, callTool, instructions, log = (...a) => console.error(...a) }) {
  const sha = commit === undefined ? gitShortSha() : (commit || null);
  const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  return async function dispatch(msg, ctx = null) {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
      // includes JSON-RPC batches — removed from MCP as of 2025-06-18
      return fail(null, -32600, "invalid request — expected a single JSON-RPC 2.0 object");
    }
    const { id, method, params } = msg;
    const hasId = Object.hasOwn(msg, "id");
    const isRequest = hasId && (typeof id === "string" || (typeof id === "number" && Number.isFinite(id)));
    if (hasId && !isRequest) return fail(null, -32600, "invalid request — id must be a string or number");
    if (typeof method !== "string") {
      return isRequest ? fail(id, -32600, "invalid request — missing method") : null;
    }
    // Notifications have no response channel. In particular, tools/call must
    // not spend money or consume a paid run when there is no request to answer.
    if (!isRequest) return null;

    try {
      if (method === "initialize") {
        const requested = params && params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : LATEST_PROTOCOL_VERSION;
        const text = typeof instructions === "function" ? instructions() : instructions;
        return reply(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name, version, ...(sha ? { commit: sha } : {}) },
          ...(text ? { instructions: text } : {}),
        });
      }
      if (method.startsWith("notifications/")) return null; // notifications/initialized, cancelled, ... — never answered
      if (method === "ping") return reply(id, {});
      if (method === "tools/list") {
        await refreshCosts?.();
        return reply(id, { tools: listTools() });
      }
      if (method === "tools/call") {
        const args = params && typeof params === "object" ? params.arguments : null;
        for (const [what, held] of [["params", params], ["arguments", args]]) {
          if (!held || typeof held !== "object" || Array.isArray(held)) continue;
          const names = Object.keys(held).length;
          if (names > MAX_ARGUMENT_NAMES) return fail(id, -32602, `tools/call ${what} hold ${names} names; a tool takes at most ${MAX_ARGUMENT_NAMES}`);
        }
        // An in-process caller's params that cannot be walked (a getter that
        // throws) go to the tool as before, which reports them.
        let oversized = null;
        if (params && typeof params === "object") {
          try { oversized = oversizedParams(params); } catch { /* the tool reports it */ }
        }
        if (oversized) return fail(id, -32602, `tools/call params ${oversized}`);
        try {
          return reply(id, await callTool(params, ctx));
        } catch (e) {
          if (e && e.mcpCode) return fail(id, e.mcpCode, e.message); // malformed args → -32602
          // the tool ran and failed (RunError, missing key, network, ...) → tool-level error result
          return reply(id, { content: [{ type: "text", text: String((e && e.message) || e) }], isError: true });
        }
      }
      return isRequest ? fail(id, -32601, `method not found: ${method}`) : null;
    } catch (e) {
      log(`nanoodle-mcp: internal error handling ${method}: ${(e && e.stack) || e}`);
      return isRequest ? fail(id, -32603, "internal error: " + ((e && e.message) || e)) : null;
    }
  };
}

/**
 * @param {object} opts
 * @param {import("stream").Readable} [opts.input]  defaults to process.stdin
 * @param {import("stream").Writable} [opts.output] defaults to process.stdout
 * @param {string} opts.name        serverInfo.name
 * @param {string} opts.version     serverInfo.version
 * @param {() => Array} opts.listTools
 * @param {() => Promise<void>} [opts.refreshCosts]
 * @param {(params: object) => Promise<object>} opts.callTool  may throw; err.mcpCode → JSON-RPC error
 * @param {(...args) => void} [opts.log]  stderr logger
 * @param {() => void} [opts.onClose]     called when stdin ends (default: exit 0)
 */
/**
 * One line for the answer a cancelled request no longer gets (serveMcp): the error,
 * or the result's text, and any payment or job id it carries, so a run paid for before
 * the cancel can still be traced. Capped, so a long answer cannot flood stderr.
 */
export function droppedAnswer(response) {
  const ids = [];
  const collect = (obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const key of ["paymentId", "jobId", "requestId", "runId"]) {
      if (typeof obj[key] === "string" || typeof obj[key] === "number") ids.push(`${key}=${obj[key]}`);
    }
  };
  let text;
  if (response.error && typeof response.error === "object") {
    text = `error ${response.error.code}: ${response.error.message}`;
    collect(response.error.data);
  } else {
    const result = response.result && typeof response.result === "object" ? response.result : {};
    const parts = Array.isArray(result.content) ? result.content.filter((c) => c && c.type === "text").map((c) => String(c.text)) : [];
    text = `${result.isError ? "error: " : "result: "}${parts.join(" ") || "(no text)"}`;
    collect(result.structuredContent);
    collect(result._meta);
  }
  const line = (ids.length ? `[${ids.join(" ")}] ` : "") + text.replace(/\s+/g, " ").trim();
  return line.length > 2000 ? line.slice(0, 2000) + "…" : line;
}

export function serveMcp({
  input = process.stdin,
  output = process.stdout,
  name,
  version,
  listTools,
  refreshCosts,
  callTool,
  instructions,
  log = (...a) => console.error(...a),
  onClose = () => process.exit(0),
}) {
  const write = (msg) => output.write(JSON.stringify(msg) + "\n");
  const dispatch = createDispatcher({ name, version, listTools, refreshCosts, callTool, instructions, log });
  // tools/call requests still running, by request id. A client that gives up on one
  // (Esc in Claude Code, a closed chat) sends notifications/cancelled: the run's
  // signal then stops the step that is running and every step that has not started,
  // so it spends nothing more, and, as the MCP spec asks, the cancelled request gets
  // no response. Its answer goes to stderr instead (droppedAnswer), so a step that was
  // paid for before the cancel can still be traced by the payment or job id it names.
  const running = new Map();
  const cancel = (params) => {
    const requestId = params && typeof params === "object" ? params.requestId : undefined;
    const controller = running.get(requestId);
    if (!controller || controller.signal.aborted) return;
    const reason = params && typeof params.reason === "string" && params.reason ? params.reason.slice(0, 200) : "";
    log(`nanoodle-mcp: the client cancelled request ${JSON.stringify(requestId)}${reason ? ` (${reason})` : ""}; its running step is stopped and steps not yet started will not run`);
    controller.abort(Object.assign(new Error(`cancelled by the client${reason ? `: ${reason}` : ""}`), { name: "AbortError" }));
  };
  const handle = async (msg) => {
    if (msg && typeof msg === "object" && msg.jsonrpc === "2.0" && msg.method === "notifications/cancelled" && !Object.hasOwn(msg, "id")) {
      cancel(msg.params);
      return;
    }
    const token = progressTokenOf(msg && msg.params);
    const id = msg && typeof msg === "object" ? msg.id : undefined;
    const tracked = msg && typeof msg === "object" && msg.method === "tools/call"
      && (typeof id === "string" || (typeof id === "number" && Number.isFinite(id))) && !running.has(id);
    const controller = tracked ? new AbortController() : null;
    if (controller) running.set(id, controller);
    let progress = 0;
    const announce = (message, workflow) => write({ jsonrpc: "2.0", method: "notifications/progress", params: {
      progressToken: token, progress: ++progress, message, ...(workflow ? { _meta: { [WORKFLOW_META_KEY]: workflow } } : {}),
    } });
    const signal = controller ? { signal: controller.signal } : null;
    const ctx = token === undefined ? signal : {
      report() {}, announce,
      workflow: state => announce(workflowMessage(state), state),
      ...signal,
    };
    let response;
    try {
      response = await dispatch(msg, ctx);
    } finally {
      if (controller) running.delete(id);
    }
    if (response && controller?.signal.aborted) log(`nanoodle-mcp: answer to cancelled request ${JSON.stringify(id)} not sent: ${droppedAnswer(response)}`);
    else if (response) write(response);
  };

  let buf = "";
  const inFlight = new Set();
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "").trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        continue;
      }
      // async fire-and-forget: responses go out in completion order, matched by id
      const task = handle(msg).catch((e) => log("nanoodle-mcp: unhandled error: " + ((e && e.stack) || e)));
      inFlight.add(task);
      task.finally(() => inFlight.delete(task));
    }
  });
  // EOF stops admission, but an already accepted run may have paid its
  // provider. Deliver those outcomes before the default onClose exits Node.
  input.on("end", () => { Promise.allSettled([...inFlight]).then(onClose); });

  // Tool descriptions can change mid-session (observed costs) — the host pushes
  // notifications/tools/list_changed through this. Notifications carry no id.
  return {
    notify: (method, params) => write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }),
  };
}
