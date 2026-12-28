import { WORKFLOW_META_KEY } from "./workflow-progress.mjs";
import { createRunView, resultText } from "./run-view.mjs";
import { isExpiredPayment } from "./near/payment-view.mjs";
import { addCreatorUpload, creatorUploadKind, creatorUploadValues } from "./creator-uploads.mjs";
export { resultText } from "./run-view.mjs";
let rpcId = 0;
export async function callMcp(name, args, { onProgress = () => {}, onWorkflow = () => {}, fetch: request = globalThis.fetch, endpoint = "/mcp" } = {}) {
  const id = ++rpcId;
  // A custom workflow can render a full film on the first request.
  const stream = name === "run_noodle" || !!args._payment_id;
  const response = await request(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(stream ? { _meta: { progressToken: `studio:${id}` } } : {}) } }) });
  if (!response.ok) throw new Error(`The server could not complete this request (${response.status}).`);
  const unwrap = message => { if (message.error) throw new Error(message.error.message); return message.result; };
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return unwrap(await response.json());
  const reader = response.body.getReader(), decoder = new TextDecoder(); let buffered = "";
  for (;;) {
    const { value, done } = await reader.read(); buffered += done ? decoder.decode() : decoder.decode(value, { stream: true });
    let end;
    while ((end = buffered.indexOf("\n\n")) >= 0) {
      const frame = buffered.slice(0, end); buffered = buffered.slice(end + 2);
      const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      const message = JSON.parse(data);
      if (message.id != null && ("result" in message || message.error)) { const result = unwrap(message); await reader.cancel(); return result; }
      if (message.method === "notifications/progress") {
        if (message.params?.message) onProgress(message.params.message);
        const workflow = message.params?._meta?.[WORKFLOW_META_KEY];
        if (workflow?.v === 1 && Array.isArray(workflow.nodes) && Array.isArray(workflow.links)) onWorkflow(workflow);
      }
    }
    if (done) break;
  }
  throw new Error(args._payment_id ? "The result connection closed. Your payment is safe; this page will check the same run again."
    : "The connection closed before a result or quote arrived. A free run may have started. No payment was sent.");
}

export function savedInputs(schema) {
  const result = {};
  for (const key of schema?.required || []) {
    if (key.startsWith("_")) continue;
    const field = schema.properties?.[key] || {};
    if (creatorUploadKind(field)) continue;
    result[key] = field.default ?? field.enum?.[0] ?? (field.type === "number" || field.type === "integer" ? field.minimum ?? 1 : "a lighthouse at dawn");
  }
  return result;
}

export function startStudio({ config, rpc = callMcp, status, update, storage, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const sessions = [], monitoring = new Set();
  const storageKey = `nanoodle-near-studio:v1${config.hosted ? `:${config.hosted}` : ""}`;
  const hasUploads = config.hosted && Object.values(config.tools?.find(t => t.name === "run_workflow")?.schema?.properties || {}).some(creatorUploadKind);
  const needsConsent = config.hosted && config.endpointOrigins?.length;
  const approved = (name, args) => !needsConsent || (name === "run_workflow" && args?._accept_endpoints === true);
  const request = (name, args, options) => rpc(name, args, { ...options, endpoint: config.mcpPath || "/mcp" });
  // Only paid runs have a resumable identifier. Keep free results in this tab's
  // history without storing the graph or replaying it on reload.
  const persist = () => { try { storage?.setItem(storageKey, JSON.stringify(sessions.filter(s => s.payment).map(({ result, ...session }) => session))); } catch {} };
  // Uploads may be larger than a tab's storage quota. Write only the
  // immutable requests needed to resume active quotes, never progress,
  // replies or finished requests. A failed setItem leaves older quotes
  // intact. Exclude the oversized run from subsequent writes too.
  function persistUploads(session) {
    const finished = session.phase === "finished";
    if (finished) delete session.args;
    else if (session.canResume !== undefined) return;
    try {
      const active = sessions.filter(s => s.payment && s.phase !== "finished" && s.canResume !== false);
      storage.setItem(storageKey, JSON.stringify(active.map(({ name, args, payment, pricing, title }) =>
        ({ name, args, payment, pricing, title, phase: "checking" }))));
      session.canResume = true;
    } catch { session.canResume = false; }
  }
  const changed = session => { if (hasUploads) persistUploads(session); else persist(); update(session, sessions); };
  async function monitor(session) {
    const id = session.payment.paymentId;
    if (monitoring.has(id)) return;
    monitoring.add(id);
    try {
      for (;;) {
        try {
          const view = await status(session.payment);
          session.view = view;
          if (view.workflow) session.workflow = view.workflow;
          if (view.receipt) session.receipt = view.receipt;
          if (isExpiredPayment(view) || view.status === "unknown") { session.phase = "finished"; changed(session); break; }
          if (["paid", "settled", "rejected", "failed"].includes(view.status) && !session.result) {
            session.phase = "running"; changed(session);
            const result = await request(session.name, { ...session.args, _payment_id: id }, { onProgress: message => { session.message = message; changed(session); },
              onWorkflow: workflow => { session.workflow = workflow; changed(session); } });
            if (result.isError && !result.structuredContent?.receipt) throw new Error((result.content || []).map(c => c.text || "").join("\n"));
            session.result = result; session.message = "";
          }
          const receipt = view.receipt || session.result?.structuredContent?.receipt;
          if (session.result && receipt && receipt.refund?.status !== "pending") { session.phase = "finished"; session.receipt = receipt; changed(session); break; }
          session.phase = view.checkingPayment ? "checking" : view.status === "pending" ? "waiting" : "running";
          changed(session);
        } catch (error) { session.message = error.message; changed(session); }
        await pause(session.phase === "waiting" ? 100 : 2000);
      }
    } finally { monitoring.delete(id); }
  }
  return {
    sessions,
    async quote(name, args, { title } = {}) {
      if (!approved(name, args)) throw new Error("Approve the external destinations before requesting a quote.");
      if (sessions.filter(s => s.phase !== "finished").length >= 10) throw new Error("This tab already has ten open quotes. Finish a payment or wait for an earlier quote to expire.");
      const snapshot = JSON.parse(JSON.stringify(args));
      const result = await request(name, snapshot), payment = result.structuredContent?.payment;
      if (name === "run_noodle" && !config.hosted && result.structuredContent?.free === true) {
        if (payment || result.structuredContent.receipt) throw new Error("A free result cannot include a payment request or receipt.");
        const session = { name, result, ...(title ? { title } : {}), phase: "finished" };
        sessions.push(session); update(session, sessions); return session;
      }
      if (result.isError || !payment || payment.status !== "payment_required") throw new Error((result.content || []).map(c => c.text || "").join("\n") || "This workflow could not be quoted.");
      if (payment.payTo !== config.merchant || !/^nq_[A-Za-z0-9_-]+$/.test(payment.paymentId)) throw new Error("The server returned an unexpected payment destination.");
      const session = { name, args: snapshot, payment, pricing: result.structuredContent.pricing, ...(title ? { title } : {}), phase: "waiting" };
      sessions.push(session); changed(session); void monitor(session); return session;
    },
    restore() {
      try {
        const previous = JSON.parse(storage?.getItem(storageKey) || "[]");
        if (!Array.isArray(previous)) return;
        const restored = [];
        for (const session of previous.slice(-10)) {
          if (!session?.payment || session.payment.payTo !== config.merchant || !/^nq_[A-Za-z0-9_-]+$/.test(session.payment.paymentId)
            || !session.args || typeof session.args !== "object" || typeof session.name !== "string" || !/^[A-Za-z0-9_-]+$/.test(session.name)) continue;
          if (!approved(session.name, session.args)) continue;
          if (hasUploads) {
            if (session.phase === "finished") continue;
            session.canResume = true;
          }
          restored.push(session);
        }
        sessions.push(...restored);
        // Reconnect to the latest open run, rather than showing an older paid
        // result while a newer workflow silently continues in the background.
        const current = [...restored].reverse().find(s => s.phase !== "finished") || restored.at(-1);
        if (current) update(current, sessions);
        for (const session of restored) void monitor(session);
      } catch {}
    },
  };
}

if (typeof document !== "undefined") {
  const root = document.querySelector("#near-studio");
  if (root) mount(root);
}

function mount(root) {
  const config = JSON.parse(root.dataset.config), node = id => document.getElementById(id);
  const example = { v: 1, nodes: [
    { id: "topic", type: "text", name: "Topic", fields: { text: "a lighthouse at dawn" } },
    { id: "writer", type: "llm", fields: { model: "meta-llama/llama-3.3-70b-instruct", system: "Reply with one vivid sentence about the topic.", maxTokens: 48 } },
  ], links: [{ id: "topic-writer", from: { node: "topic", port: "text" }, to: { node: "writer", port: "prompt" } }] };
  let mode = "saved", selected = null, quoting = false;
  const uploads = [], consent = config.hosted && config.endpointOrigins?.length ? node("creator-accept-endpoints") : null;
  if (consent) {
    consent.checked = false;
    window.addEventListener("pageshow", () => { consent.checked = false; });
  }
  const runView = createRunView("studio");
  const safeUrl = value => {
    const url = new URL(value, location.origin), canonical = new URL(config.publicBase).origin;
    if (![location.origin, canonical].includes(url.origin) || !["http:", "https:"].includes(url.protocol)) throw new Error("Unexpected payment URL.");
    return url.href;
  };
  function render(session, sessions) {
    if (!selected) selected = session;
    node("studio-history").replaceChildren();
    for (const item of sessions) {
      const button = document.createElement("button"); button.type = "button";
      button.setAttribute("aria-pressed", String(item === selected));
      button.textContent = `${item.title || item.name.replace(/[-_]/g, " ")} · ${item.payment ? item.payment.asset || "NEAR" : "Free"} · ${item.phase}`;
      button.addEventListener("click", () => { selected = item; render(item, sessions); }); node("studio-history").append(button);
    }
    if (session !== selected) return;
    node("studio-empty").hidden = true; node("studio-payment").hidden = false;
    const p = session.payment, receipt = session.receipt || session.result?.structuredContent?.receipt;
    const title = session.title || (session.name === "run_noodle" ? "Your workflow" : config.tools.find(t => t.name === session.name)?.title || session.name.replace(/[-_]/g, " "));
    node("studio-quoted-tool").textContent = title;
    const waiting = session.phase === "waiting";
    if (config.hosted) node("studio-storage-warning").hidden = session.phase === "finished" || session.canResume !== false;
    node("studio-deposit").hidden = node("studio-pay").hidden = node("studio-payment-note").hidden = !waiting;
    node("studio-receipt").hidden = !p;
    if (!p) {
      const failed = session.result.isError;
      node("studio-stage").textContent = failed ? "Run failed" : "Complete";
      node("studio-stage").dataset.phase = failed ? "error" : "done";
      node("studio-amount").textContent = node("studio-breakdown").textContent = "";
      node("studio-pay").removeAttribute("href");
      node("studio-status").textContent = failed ? "This free run did not complete. Any available output is below." : "Your result is ready. This run was free.";
      runView.render(session);
      return;
    }
    // Exact-1, failed after some steps ran: charged their model cost, and their outputs are in the result.
    const partial = receipt?.outcome === "failed_partial";
    const stage = receipt ? receipt.outcome === "succeeded" ? "Complete" : partial ? "Run failed (partial result)" : "Run failed"
      : ({ waiting: "Awaiting payment", checking: "Checking payment", running: "Running workflow" })[session.phase] || "Quote expired";
    node("studio-stage").textContent = stage;
    node("studio-stage").dataset.phase = receipt ? receipt.outcome === "succeeded" ? "done" : "error" : session.phase;
    node("studio-amount").textContent = `${p.amount ?? p.amountNear} ${p.asset || "NEAR"}`;
    node("studio-breakdown").textContent = `Estimated models $${session.pricing?.estimatedCost?.usd ?? "—"} + 20% service fee. Unused funds return automatically.`;
    node("studio-pay").href = safeUrl(p.payUrl);
    const refundStatus = receipt?.refund?.status;
    const refundMessage = refundStatus === "sent" ? "Change returned to your wallet." : refundStatus === "pending" ? "Returning your unused deposit…" : refundStatus === "skipped" ? "No change is due." : `Refund status: ${refundStatus}.`;
    node("studio-status").textContent = receipt
      ? `${receipt.outcome === "succeeded" ? receipt.feeWaived ? `Your result is ready. ${receipt.feeWaived === "paid_step_failed" ? "A step this run paid for failed and gave no result" : "At least one file this run paid for could not be collected"}, so you pay only the model cost, with no service fee.` : "Your result is ready."
        : partial ? "This run failed after some steps ran: you pay only their model cost, with no service fee, and any output it returned is below."
        : "This run did not complete."} ${refundMessage}`
      : session.phase === "checking" ? session.view?.next || "Checking for your original transfer…"
      : session.message || (session.phase === "waiting" ? "Pay the exact deposit in your wallet to start." : session.phase === "running" ? "Payment confirmed. Preparing your workflow…" : `Quote ${session.view?.status || "finished"}.`);
    runView.render({ ...session, receipt });
  }
  let tabStorage = null; try { tabStorage = sessionStorage; } catch {}
  const studio = startStudio({ config, storage: tabStorage, update: render, status: async payment => {
    const url = new URL(safeUrl(payment.statusUrl)); url.searchParams.set("wait", "1");
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(30000) });
    if (response.status === 404) return { status: "expired" };
    if (!response.ok) throw new Error("Payment monitor unavailable. Retrying the same quote—do not pay again.");
    return response.json();
  } });
  const submitLabel = () => mode === "custom" ? "Run free or get a quote ↗" : "Get a quote ↗";
  function setMode(value) {
    mode = value; node("saved-fields").hidden = mode !== "saved"; node("custom-fields").hidden = mode !== "custom"; node("custom-inputs").hidden = mode !== "custom";
    node("studio-quote").textContent = submitLabel();
    document.querySelectorAll("[data-mode]").forEach(button => button.setAttribute("aria-selected", String(button.dataset.mode === mode)));
    if (mode === "saved") {
      uploads.length = 0;
      const schema = config.tools.find(t => t.name === node("studio-tool").value)?.schema;
      const fields = node("studio-saved-inputs"); fields.replaceChildren();
      const defaults = { ...savedInputs(schema), ...config.tools.find(t => t.name === node("studio-tool").value)?.defaults };
      const advanced = document.createElement("details"), summary = document.createElement("summary");
      summary.textContent = "Advanced instructions"; advanced.append(summary); advanced.className = "form-help";
      for (const [key, field] of Object.entries(schema?.properties || {})) {
        if (key.startsWith("_")) continue;
        const kind = config.hosted && creatorUploadKind(field);
        if (kind) {
          uploads.push(addCreatorUpload(fields, key, kind, schema.required?.includes(key), uploads.length));
          continue;
        }
        const label = document.createElement("label"), input = document.createElement(field.enum ? "select" : "textarea");
        if (field.enum) for (const value of field.enum) { const option = document.createElement("option"); option.value = option.textContent = value; input.append(option); }
        label.textContent = key.replace(/_/g, " "); input.id = `saved-${key}`; label.htmlFor = input.id;
        input.dataset.input = key; input.rows = 2; input.dataset.type = field.type;
        input.value = defaults[key] ?? ""; input.required = schema.required?.includes(key) || false;
        input.placeholder = field.description?.replace(/; optional$/, "") || "Leave blank to use the workflow’s saved default.";
        const parent = field.description?.startsWith("System prompt") ? advanced : fields; parent.append(label, input);
      }
      if (advanced.children.length > 1) fields.append(advanced);
    }
  }
  node("studio-graph").value = JSON.stringify(example, null, 2);
  node("studio-inputs").value = "{}";
  setMode("saved");
  document.querySelectorAll("[data-mode]").forEach(button => button.addEventListener("click", () => setMode(button.dataset.mode)));
  node("studio-tool").addEventListener("change", () => setMode("saved"));
  document.querySelectorAll("[data-choose]").forEach(button => button.addEventListener("click", () => {
    node("studio-tool").value = button.dataset.choose; setMode("saved"); node("studio-form").scrollIntoView({ behavior: "smooth", block: "center" });
  }));
  document.querySelectorAll("[data-start-custom]").forEach(link => link.addEventListener("click", () => {
    setMode("custom");
  }));
  node("studio-form").addEventListener("submit", async event => {
    event.preventDefault(); if (quoting) return; quoting = true; node("studio-quote").disabled = true; node("studio-error").textContent = "";
    try {
      const inputs = mode === "custom" ? JSON.parse(node("studio-inputs").value.trim() || "{}") : Object.fromEntries(
        [...node("studio-saved-inputs").querySelectorAll("[data-input]")].filter(input => input.value.trim()).map(input => [input.dataset.input,
          ["integer", "number"].includes(input.dataset.type) ? Number(input.value) : input.value]));
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) throw new Error("Inputs must be a JSON object.");
      const template = mode === "saved" ? config.tools.find(t => t.name === node("studio-tool").value) : null;
      const name = mode === "custom" || template?.graph ? "run_noodle" : node("studio-tool").value;
      const args = mode === "custom" ? { graph: JSON.parse(node("studio-graph").value), inputs } : template?.graph ? { graph: template.graph, inputs } : inputs;
      args._pay_with = node("studio-asset").value;
      if (consent) {
        if (!consent.checked || name !== "run_workflow") throw new Error("Approve the external destinations before requesting a quote.");
        consent.disabled = true; args._accept_endpoints = true;
      }
      if (uploads.length && name === "run_workflow") {
        for (const { file, source } of uploads) file.disabled = source.disabled = true;
        Object.assign(args, await creatorUploadValues(uploads));
      }
      if (mode === "custom") node("studio-quote").textContent = "Waiting for result or quote…";
      const session = await studio.quote(name, args, { title: template?.title });
      for (const { file, source } of uploads) file.value = source.value = "";
      selected = session; render(session, studio.sessions);
    } catch (error) { node("studio-error").textContent = error.message; }
    finally {
      if (consent) consent.disabled = consent.checked = false;
      for (const { file, source } of uploads) file.disabled = source.disabled = false;
      quoting = false; node("studio-quote").disabled = false; node("studio-quote").textContent = submitLabel();
    }
  });
  const command = () => node("connect-client").value === "url" ? `${config.publicBase}${config.mcpPath || "/mcp"}` : `${node("connect-client").value} mcp add --transport http nanoodle ${config.publicBase}${config.mcpPath || "/mcp"}`;
  const copy = node("connect-copy"), note = document.querySelector("#connect .copy-note");
  let copyTimer;
  const syncCommand = () => {
    clearTimeout(copyTimer);
    node("connect-command").textContent = command();
    copy.textContent = "Copy";
    note.textContent = "";
  };
  node("connect-client").addEventListener("change", syncCommand);
  window.addEventListener("pageshow", syncCommand);
  copy.addEventListener("click", async () => {
    const text = command();
    try {
      await navigator.clipboard.writeText(text);
      if (command() !== text) return;
      copy.textContent = "Copied";
      note.textContent = node("connect-client").value === "url" ? "Endpoint copied." : "Command copied.";
      clearTimeout(copyTimer);
      copyTimer = setTimeout(syncCommand, 1800);
    } catch {
      if (command() === text) note.textContent = "Copy unavailable. Select the text above and copy it manually.";
    }
  });
  node("agent-copy")?.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(node("agent-instructions").textContent); node("agent-copy").textContent = "Copied"; }
    catch { node("agent-copy").textContent = "Select the instructions to copy"; }
  });
  setInterval(() => {
    const wf = selected?.workflow;
    if (!wf || selected.phase !== "running" || wf.finishedAt) return;
    const seconds = Math.max(0, Math.floor((Date.now() - wf.startedAt) / 1000));
    node("studio-elapsed").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }, 1000);
  studio.restore();
}
