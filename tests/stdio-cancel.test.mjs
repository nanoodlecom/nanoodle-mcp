// notifications/cancelled on the stdio transport: a run the client gave up on
// stops before its next step, sends nothing more, and gets no response.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveMcp, droppedAnswer } from "../src/server.mjs";
import { loadTools } from "../src/tools.mjs";

// Idea -> LLM -> LLM: the second step starts only after the first answers.
const CHAIN = {
  v: 1,
  nodes: [
    { id: "n1", type: "text", x: 0, y: 0, name: "Idea", fields: { text: "" } },
    { id: "n2", type: "llm", x: 200, y: 0, name: "First", fields: { model: "test-model", system: "one" } },
    { id: "n3", type: "llm", x: 400, y: 0, name: "Second", fields: { model: "test-model", system: "two" } },
  ],
  links: [
    { id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } },
    { id: "l2", from: { node: "n2", port: "text" }, to: { node: "n3", port: "prompt" } },
  ],
};

const chatAnswer = () => new Response(JSON.stringify({
  choices: [{ message: { role: "assistant", content: "pong" } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 }, x_nanogpt_pricing: { cost: 0.001 },
}), { status: 200, headers: { "Content-Type": "application/json" } });

async function start(t, { holdChat = true, remote = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "nanoodle-mcp-cancel-"));
  await writeFile(join(dir, "chain.json"), JSON.stringify(CHAIN));
  const chats = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!/chat\/completions/.test(String(url))) {
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const signal = init.signal ?? null;
    const call = { signal };
    chats.push(call);
    if (!holdChat) return chatAnswer();
    // Answers only once released; an abort rejects it, as a real fetch does.
    return new Promise((resolve, reject) => {
      call.release = () => resolve(chatAnswer());
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const registry = await loadTools({ dirs: [dir], apiKey: "test-key", outDir: dir, baseUrl: "https://nanogpt.invalid", log: () => {}, catalogTimeoutMs: 500, remote });
  const input = new PassThrough(), output = new PassThrough();
  const lines = [], logs = [];
  let buf = "";
  output.setEncoding("utf8");
  output.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) { lines.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); }
  });
  let closed;
  const done = new Promise((resolve) => { closed = resolve; });
  serveMcp({ input, output, name: "t", version: "0", listTools: () => registry.listTools(),
    callTool: (params, ctx) => registry.callTool(params, ctx), log: (line) => logs.push(line), onClose: () => closed() });
  t.after(async () => {
    input.end();
    await done;
    globalThis.fetch = original;
    await rm(dir, { recursive: true, force: true });
  });
  const send = (msg) => input.write(JSON.stringify(msg) + "\n");
  const until = async (pred, what) => {
    for (let i = 0; i < 400; i++) { if (pred()) return; await new Promise((r) => setTimeout(r, 5)); }
    assert.fail(`timed out waiting for ${what}`);
  };
  return { send, lines, logs, chats, until, registry };
}

test("a cancelled tools/call stops before its next step and gets no response", async t => {
  const { send, lines, logs, chats, until } = await start(t);
  send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "chain", arguments: { Idea: "x" } } });
  await until(() => chats.length === 1, "the first step's request");
  send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "user pressed Esc" } });
  await until(() => chats[0].signal?.aborted, "the first request to be aborted");
  send({ jsonrpc: "2.0", id: 8, method: "ping" });
  await until(() => lines.some((m) => m.id === 8), "the ping");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(chats.length, 1, "the second step never started");
  assert.deepEqual(lines.filter((m) => m.id === 7), [], "no response for the cancelled request");
  assert.ok(logs.some((line) => /cancelled request 7 \(user pressed Esc\); its running step is stopped/.test(line)));
  // The answer it no longer gets goes to stderr, so a paid step stays traceable.
  await until(() => logs.some((line) => /answer to cancelled request 7 not sent: error: /.test(line)), "the dropped answer's log line");
});

test("a dropped answer names any payment or job id it carries", () => {
  const line = droppedAnswer({ jsonrpc: "2.0", id: 3, result: { isError: true,
    content: [{ type: "text", text: "Step \"Clip\" failed:\n cancelled by the client" }],
    structuredContent: { paymentId: "pay_123", jobId: "job-9" } } });
  assert.match(line, /^\[paymentId=pay_123 jobId=job-9\] error: Step "Clip" failed: cancelled by the client$/);
  assert.equal(droppedAnswer({ jsonrpc: "2.0", id: 3, error: { code: -32603, message: "internal error: x", data: { paymentId: "p" } } }),
    "[paymentId=p] error -32603: internal error: x");
  assert.ok(droppedAnswer({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "y".repeat(5000) }] } }).length <= 2001);
});

test("a server reached over HTTP ignores the caller's signal: a run that may be paid for finishes", async t => {
  const { registry, chats } = await start(t, { holdChat: false, remote: true });
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const answer = await registry.callTool({ name: "chain", arguments: { Idea: "x" } }, { signal: controller.signal });
  assert.equal(answer.isError, undefined);
  assert.equal(answer.content[0].text, "pong");
  assert.equal(chats.length, 2, "both steps ran");
});

test("a cancel for another id, or after the answer, changes nothing", async t => {
  const { send, lines, chats, until } = await start(t, { holdChat: false });
  send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } });
  send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chain", arguments: { Idea: "x" } } });
  await until(() => lines.some((m) => m.id === 1), "the run's answer");
  send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  const answer = lines.find((m) => m.id === 1);
  assert.equal(answer.result.isError, undefined);
  assert.equal(answer.result.content[0].text, "pong");
  assert.equal(chats.length, 2);
  assert.equal(chats.every((c) => !c.signal?.aborted), true);
});
