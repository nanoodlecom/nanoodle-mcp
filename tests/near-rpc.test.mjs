/**
 * NEAR JSON-RPC client against a mock fetch. Response bodies are shapes
 * captured from public testnet RPC (read-only calls), with accounts renamed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createNearRpc, createNearRpcPool, parseRpcUrls, parseRpcJson } from "../src/near/rpc.mjs";
import { base58Encode } from "../src/near/base58.mjs";

const URL_ = "https://rpc.example.test";
const BLOCK_HASH = base58Encode(Buffer.alloc(32, 9));
const RECEIPT_HASH = base58Encode(Buffer.alloc(32, 10));
const TX_HASH = base58Encode(Buffer.alloc(32, 11));
const accountChanges = { changes_type: "account_changes", account_ids: ["mcp.near"], block_id: BLOCK_HASH };
const receiptLookup = { receipt_id: RECEIPT_HASH, block_height: 100 };

/** A mock fetch: `answer(req)` returns {status, body} or {status, text}; the request id is echoed. */
function mockFetch(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    const req = JSON.parse(init.body);
    calls.push({ url, init, req });
    const a = await answer(req, init);
    const text = a.text ?? JSON.stringify({ jsonrpc: "2.0", id: req.id, ...a.body });
    return new Response(text, { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

test("parseRpcJson keeps unsafe integers exact and leaves safe ones as numbers", () => {
  const v = parseRpcJson('{"timestamp":1794262084390466800,"timestamp_nanosec":"1794262084390466740","height":276980002,"nonce":275735371000005,"neg":-9007199254740993,"f":1.5,"big_f":1.5e300}');
  assert.equal(v.timestamp, "1794262084390466800");
  assert.equal(v.timestamp_nanosec, "1794262084390466740");
  assert.equal(v.height, 276980002);
  assert.equal(v.nonce, 275735371000005);
  assert.equal(v.neg, "-9007199254740993");
  assert.equal(v.f, 1.5);
  assert.equal(v.big_f, 1.5e300);
  assert.equal(parseRpcJson("9007199254740993"), "9007199254740993");
  assert.equal(parseRpcJson("9007199254740991"), 9007199254740991);
});

test("request shapes for every method", async () => {
  const { fetch, calls } = mockFetch(req => ({ body: { result: req.params.block_id
    ? { header: { hash: req.params.block_id, height: 100 } } : { ok: true } } }));
  const rpc = createNearRpc({ url: URL_, fetch });
  assert.equal(rpc.url, URL_);
  await rpc.status();
  await rpc.block({ finality: "final" });
  await rpc.block({ blockId: "BqMN6q5nwpKqiJ3c7jQ92Y1J8pCZvx7hou7xafiunMcL" });
  await rpc.txStatus({ txHash: "HGcec6L7AjpSUAUcGe5EJ2WduQeUe7pGwwdzBv7WaTs1", senderId: "payer.testnet" });
  await rpc.txStatus({ txHash: "HGcec6L7AjpSUAUcGe5EJ2WduQeUe7pGwwdzBv7WaTs1", senderId: "payer.testnet", waitUntil: "NONE" });
  await rpc.viewAccessKey({ accountId: "merchant.testnet", publicKey: "ed25519:CDo3YDqTKQSzpxct7gcPUxk88P2HKixPKQ6Cbg18yohE" });
  await rpc.sendTx("AAAA");
  await rpc.sendTx("BBBB", "FINAL");
  await rpc.call("gas_price", [null]);
  const reqs = calls.map((c) => c.req);
  assert.deepEqual(reqs.map((r) => [r.method, r.params]), [
    ["status", []],
    ["block", { finality: "final" }],
    ["block", { block_id: "BqMN6q5nwpKqiJ3c7jQ92Y1J8pCZvx7hou7xafiunMcL" }],
    ["tx", { tx_hash: "HGcec6L7AjpSUAUcGe5EJ2WduQeUe7pGwwdzBv7WaTs1", sender_account_id: "payer.testnet", wait_until: "FINAL" }],
    ["tx", { tx_hash: "HGcec6L7AjpSUAUcGe5EJ2WduQeUe7pGwwdzBv7WaTs1", sender_account_id: "payer.testnet", wait_until: "NONE" }],
    ["query", { request_type: "view_access_key", finality: "final", account_id: "merchant.testnet", public_key: "ed25519:CDo3YDqTKQSzpxct7gcPUxk88P2HKixPKQ6Cbg18yohE" }],
    ["send_tx", { signed_tx_base64: "AAAA", wait_until: "INCLUDED_FINAL" }],
    ["send_tx", { signed_tx_base64: "BBBB", wait_until: "FINAL" }],
    ["gas_price", [null]],
  ]);
  for (const r of reqs) assert.equal(r.jsonrpc, "2.0");
  assert.equal(new Set(reqs.map((r) => r.id)).size, reqs.length);
  assert.match(reqs[0].id, /^nanoodle-\d+$/);
  for (const c of calls) {
    assert.equal(c.url, URL_);
    assert.equal(c.init.method, "POST");
    assert.equal(c.init.headers["content-type"], "application/json");
    assert.equal(c.init.redirect, "error");
    assert.ok(c.init.signal instanceof AbortSignal);
  }
  assert.throws(() => rpc.block({}), TypeError);
});

test("block: unsafe timestamp stays exact, timestamp_nanosec is a string", async () => {
  const text = (id) => `{"jsonrpc":"2.0","result":{"author":"node0","header":{"height":276980002,"hash":"NUgay1111111111111111111111111111111111111","timestamp":1794262084390466800,"timestamp_nanosec":"1794262084390466740"}},"id":"${id}"}`;
  const { fetch } = mockFetch((req) => ({ text: text(req.id) }));
  const rpc = createNearRpc({ url: URL_, fetch });
  const b = await rpc.block({ finality: "final" });
  assert.equal(b.header.timestamp, "1794262084390466800");
  assert.equal(b.header.timestamp_nanosec, "1794262084390466740");
  assert.equal(b.header.height, 276980002);
});

test("view_access_key: result, and an unknown key as QUERY_ERROR", async () => {
  let unknown = false;
  const { fetch } = mockFetch(() => unknown
    ? { body: { result: { block_hash: "6YqaHbPh8XNkhsCEcvbNmLKYtRrzxgtycbP1Rzwq6suE", block_height: 276981388, error: "access key ed25519:11111111111111111111111111111111 does not exist while viewing", logs: [] } } }
    : { body: { result: { block_hash: "NUgay1111111111111111111111111111111111111", block_height: 276980002, nonce: 275735371000005, permission: "FullAccess" } } });
  const rpc = createNearRpc({ url: URL_, fetch });
  const k = await rpc.viewAccessKey({ accountId: "merchant.testnet", publicKey: "ed25519:11111111111111111111111111111111" });
  assert.equal(k.nonce, 275735371000005);
  assert.equal(k.permission, "FullAccess");
  unknown = true;
  await assert.rejects(rpc.viewAccessKey({ accountId: "merchant.testnet", publicKey: "ed25519:11111111111111111111111111111111" }), (e) => {
    assert.equal(e.name, "NearError");
    assert.equal(e.code, "QUERY_ERROR");
    assert.match(e.message, /does not exist while viewing/);
    assert.equal(e.data.block_height, 276981388);
    return true;
  });
});

test("JSON-RPC error causes pass through verbatim", async () => {
  const cases = [
    {
      status: 200,
      error: { name: "HANDLER_ERROR", cause: { info: { requested_transaction_hash: "6zgh2u9DqHHiXzdy9ouTP7oGky2T4nugqzqt9wJZwoFm" }, name: "UNKNOWN_TRANSACTION" }, code: -32000, message: "Server error", data: "Transaction 6zgh2u9DqHHiXzdy9ouTP7oGky2T4nugqzqt9wJZwoFm doesn't exist" },
      code: "UNKNOWN_TRANSACTION", message: /doesn't exist/,
    },
    {
      // A FINAL wait on a hash the network never saw: public RPC holds it ~30 s, then answers 408.
      status: 408,
      error: { name: "HANDLER_ERROR", cause: { info: { cause: "NOT_OBSERVED" }, name: "TIMEOUT_ERROR" }, code: -32000, message: "Server error", data: "Timeout" },
      code: "TIMEOUT_ERROR", message: /Timeout/,
    },
    {
      // Bad signed bytes: answered with HTTP 400.
      status: 400,
      error: { name: "REQUEST_VALIDATION_ERROR", cause: { name: "PARSE_ERROR", info: { error_message: "Failed parsing args: the value could not decoded from borsh due to: Unexpected length of input" } }, code: -32700, message: "Parse error", data: "Failed parsing args: the value could not decoded from borsh due to: Unexpected length of input" },
      code: "PARSE_ERROR", message: /borsh/,
    },
    {
      status: 200,
      error: { name: "HANDLER_ERROR", cause: { name: "INVALID_TRANSACTION", info: {} }, code: -32000, message: "Server error", data: { TxExecutionError: { InvalidTxError: "Expired" } } },
      code: "INVALID_TRANSACTION", message: /Expired/,
    },
    {
      status: 200,
      error: { name: "HANDLER_ERROR", cause: { info: { block_hash: "6MCrxU6EoeRLYCVLWFF27s6s1Nu9maLCTADZvWLi7bFA", block_height: 276981458, requested_account_id: "nobody.testnet" }, name: "UNKNOWN_ACCOUNT" }, code: -32000, message: "Server error", data: "account nobody.testnet does not exist while viewing" },
      code: "UNKNOWN_ACCOUNT", message: /does not exist/,
    },
    {
      status: 200,
      error: { name: "HANDLER_ERROR", cause: { info: {}, name: "UNKNOWN_BLOCK" }, code: -32000, message: "Server error", data: "DB Not Found Error: BLOCK: 11111111111111111111111111111111 \n Cause: Unknown" },
      code: "UNKNOWN_BLOCK", message: /DB Not Found/,
    },
    { status: 200, error: { name: "SOMETHING", code: -1, message: "odd" }, code: "SOMETHING", message: /odd/ },
    { status: 200, error: { code: -1 }, code: "RPC_ERROR", message: /RPC error/ },
  ];
  for (const c of cases) {
    const { fetch } = mockFetch(() => ({ status: c.status, body: { error: c.error } }));
    const rpc = createNearRpc({ url: URL_, fetch });
    await assert.rejects(rpc.call("tx", {}), (e) => {
      assert.equal(e.name, "NearError");
      assert.equal(e.code, c.code);
      assert.match(e.message, c.message);
      assert.deepEqual(e.data, c.error);
      return true;
    }, c.code);
  }
  // INVALID_TRANSACTION keeps the InvalidTxError detail for callers
  const { fetch } = mockFetch(() => ({ body: { error: { name: "HANDLER_ERROR", cause: { name: "INVALID_TRANSACTION", info: {} }, data: { TxExecutionError: { InvalidTxError: { InvalidNonce: { tx_nonce: 5, ak_nonce: 9 } } } } } } }));
  await assert.rejects(createNearRpc({ url: URL_, fetch }).sendTx("AAAA"), (e) => {
    assert.deepEqual(e.data.data.TxExecutionError.InvalidTxError, { InvalidNonce: { tx_nonce: 5, ak_nonce: 9 } });
    return true;
  });
});

test("transport errors", async () => {
  // non-2xx without a JSON-RPC body
  let rpc = createNearRpc({ url: URL_, fetch: async () => new Response("Service Unavailable", { status: 503 }) });
  await assert.rejects(rpc.status(), { code: "RPC_HTTP" });
  // non-2xx whose error body answers a different id
  rpc = createNearRpc({ url: URL_, fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "x", error: { name: "E" } }), { status: 500 }) });
  await assert.rejects(rpc.status(), { code: "RPC_HTTP" });
  // network failure
  rpc = createNearRpc({ url: URL_, fetch: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(rpc.status(), { code: "RPC_HTTP" });
  // unparsable
  rpc = createNearRpc({ url: URL_, fetch: async () => new Response("<html>", { status: 200 }) });
  await assert.rejects(rpc.status(), { code: "RPC_BAD_RESPONSE" });
  // envelope id mismatch
  rpc = createNearRpc({ url: URL_, fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "other", result: {} })) });
  await assert.rejects(rpc.status(), { code: "RPC_BAD_RESPONSE" });
  // no result
  const { fetch } = mockFetch(() => ({ body: {} }));
  await assert.rejects(createNearRpc({ url: URL_, fetch }).status(), { code: "RPC_BAD_RESPONSE" });
  // array body
  rpc = createNearRpc({ url: URL_, fetch: async () => new Response("[]") });
  await assert.rejects(rpc.status(), { code: "RPC_BAD_RESPONSE" });
});

test("timeout -> RPC_TIMEOUT (client default and per-call)", async () => {
  const hang = (url, init) => new Promise((_, reject) => {
    const keep = setInterval(() => {}, 1_000); /* Node 22 unrefs AbortSignal.timeout; a real fetch holds a socket */ 
    init.signal.addEventListener("abort", () => { clearInterval(keep); reject(init.signal.reason); });
  });
  const rpc = createNearRpc({ url: URL_, fetch: hang, timeoutMs: 20 });
  await assert.rejects(rpc.status(), { code: "RPC_TIMEOUT" });
  const slow = createNearRpc({ url: URL_, fetch: hang, timeoutMs: 60_000 });
  const t0 = Date.now();
  await assert.rejects(slow.txStatus({ txHash: "x", senderId: "a.testnet", timeoutMs: 20 }), { code: "RPC_TIMEOUT" });
  assert.ok(Date.now() - t0 < 5_000);
});

test("constructor checks", () => {
  assert.throws(() => createNearRpc({ url: "ftp://x", fetch: async () => {} }), TypeError);
  assert.throws(() => createNearRpc({ url: URL_, fetch: null }), TypeError);
});

/* ------------------------------ failover ------------------------------- */

/** A mock fetch that answers per host: `hosts[host](req)` → {status, body} | {status, text} | throws. */
function hostFetch(hosts) {
  const calls = [];
  const fetch = async (url, init) => {
    const req = JSON.parse(init.body);
    const host = new URL(url).host;
    calls.push(`${host} ${req.method}`);
    const a = await hosts[host](req);
    const text = a.text ?? JSON.stringify({ jsonrpc: "2.0", id: req.id, ...a.body });
    return new Response(text, { status: a.status ?? 200, headers: a.headers });
  };
  return { fetch, calls };
}
const ok = (chain = "mainnet") => (req) => ({ body: { result: req.method === "status" ? { chain_id: chain } : { from: chain, method: req.method } } });
const limited = () => ({ status: 429, text: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -429, message: "Rate limits exceeded" } }) });

test("a rate limit is a transport failure in both shapes public RPCs use", async () => {
  let rpc = createNearRpc({ url: URL_, fetch: async () => new Response("slow down", { status: 429 }) });
  await assert.rejects(rpc.status(), (e) => e.code === "RPC_HTTP" && e.data.status === 429);
  // HTTP 200 with a JSON-RPC error whose code is -429 and whose id matches the request
  const { fetch } = mockFetch(() => ({ body: { error: { code: -429, message: "Rate limits exceeded" } } }));
  rpc = createNearRpc({ url: URL_, fetch });
  await assert.rejects(rpc.status(), (e) => e.code === "RPC_HTTP" && e.data.status === 429);
});

test("parseRpcUrls splits, trims and drops duplicates", () => {
  assert.deepEqual(parseRpcUrls(" https://a.test , https://b.test,,https://a.test "), ["https://a.test", "https://b.test"]);
  assert.deepEqual(parseRpcUrls(["https://a.test"]), ["https://a.test"]);
  assert.deepEqual(parseRpcUrls(null), []);
  assert.throws(() => createNearRpcPool({ urls: "" }), TypeError);
  assert.throws(() => createNearRpcPool({ urls: "https://a.test, ftp://b" }), TypeError);
});

test("pool: a rate-limited or dead endpoint fails over to the next; an answer does not", async () => {
  const logs = [];
  let t = 1_000;
  const { fetch, calls } = hostFetch({ "a.test": limited, "b.test": ok() });
  const rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", fetch, now: () => t, log: (l) => logs.push(l) });
  assert.equal(rpc.url, "https://a.test");
  assert.deepEqual(rpc.urls, ["https://a.test", "https://b.test"]);
  assert.deepEqual(await rpc.block({ finality: "final" }), { from: "mainnet", method: "block" });
  // a: chain check is rate limited → b: chain check, then the call
  assert.deepEqual(calls, ["a.test status", "b.test status", "b.test block"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /a\.test failed \(RPC_HTTP 429\)/);

  // while a rests, calls go straight to b (already chain-checked)
  calls.length = 0;
  await rpc.txStatus({ txHash: "h", senderId: "s.near" });
  assert.deepEqual(calls, ["b.test tx"]);

  // after the rest, a is tried first again
  t += 31_000;
  calls.length = 0;
  await rpc.status();
  assert.deepEqual(calls, ["a.test status", "b.test status"]);
});

test("pool: a JSON-RPC answer such as UNKNOWN_TRANSACTION is final for the call", async () => {
  const unknown = (req) => req.method === "status" ? ok()(req) : { body: { error: { name: "HANDLER_ERROR", cause: { name: "UNKNOWN_TRANSACTION", info: {} }, code: -32000, message: "Server error" } } };
  const { fetch, calls } = hostFetch({ "a.test": unknown, "b.test": ok() });
  const rpc = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], chainId: "mainnet", fetch });
  await assert.rejects(rpc.txStatus({ txHash: "h", senderId: "s.near" }), { code: "UNKNOWN_TRANSACTION" });
  assert.deepEqual(calls, ["a.test status", "a.test tx"]);
});

test("configured archives recover exact, finalized historical transactions and blocks", async () => {
  const missing = (name) => ({ body: { error: { cause: { name }, code: -32000 } } });
  const txn = { hash: TX_HASH, signer_id: "payer.near" };
  const archive = (req, transaction = txn) => {
    if (req.method === "status") return ok()(req);
    if (req.method === "block") return { body: { result: { header: { hash: BLOCK_HASH, height: 123 } } } };
    assert.equal(req.method, "tx");
    assert.equal(req.params.wait_until, "NONE");
    return { body: { result: { final_execution_status: "FINAL", transaction } } };
  };
  const { fetch, calls } = hostFetch({
    "regular.test": req => req.method === "status" ? ok()(req)
      : missing(req.method === "block" ? "UNKNOWN_BLOCK" : "UNKNOWN_TRANSACTION"),
    "ambiguous.test": req => archive(req, { ...txn, signer_id: "other.near" }),
    "archive.test": archive,
  });
  const pool = createNearRpcPool({ urls: "https://regular.test", archiveUrls: "https://ambiguous.test,https://archive.test",
    chainId: "mainnet", fetch });
  const result = await pool.txStatus({ txHash: TX_HASH, senderId: "payer.near" });
  assert.deepEqual(result.transaction, txn);
  assert.equal((await pool.block({ blockId: BLOCK_HASH })).header.hash, BLOCK_HASH);
  assert.deepEqual(calls, ["regular.test status", "regular.test tx", "ambiguous.test status", "ambiguous.test tx",
    "archive.test status", "archive.test tx", "regular.test block", "archive.test block"]);
});

test("archive endpoints receive no broadcasts, access-key reads or latest-block requests", async () => {
  let at = 1_000;
  const { fetch, calls } = hostFetch({
    "regular.test": req => req.method === "status" ? ok()(req) : limited(),
    "archive.test": () => { assert.fail("operation should stay in the primary pool"); },
  });
  const pool = createNearRpcPool({ urls: "https://regular.test", archiveUrls: "https://archive.test", chainId: "mainnet", fetch,
    now: () => at });
  await assert.rejects(pool.sendTx("AAAA"), { code: "RPC_HTTP" });
  at += 30_000;
  await assert.rejects(pool.viewAccessKey({ accountId: "mcp.near", publicKey: "ed25519:key" }), { code: "RPC_HTTP" });
  at += 30_000;
  await assert.rejects(pool.block({ finality: "final" }), { code: "RPC_HTTP" });
  assert.deepEqual(calls, ["regular.test status", "regular.test send_tx", "regular.test status", "regular.test query",
    "regular.test status", "regular.test block"]);
});

test("pool: unnamed RPC errors fail over on watcher and funding reads", async () => {
  for (const method of ["status", "block", "query", "gas_price", "EXPERIMENTAL_protocol_config", "EXPERIMENTAL_changes", "EXPERIMENTAL_receipt_to_tx"]) {
    const logs = [];
    const { fetch, calls } = hostFetch({
      "a.test": req => req.method === method ? { body: { error: { code: -32000, status: "UNTRUSTED_DETAIL" } } } : ok()(req),
      "b.test": req => req.method === "EXPERIMENTAL_changes" ? { body: { result: { block_hash: BLOCK_HASH, changes: [] } } }
        : req.method === "EXPERIMENTAL_receipt_to_tx" ? { body: { result: { transaction_hash: TX_HASH, sender_account_id: "s.near" } } }
          : ok()(req),
    });
    const rpc = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], chainId: "mainnet", fetch, log: line => logs.push(line) });
    await rpc.call(method, method === "EXPERIMENTAL_changes" ? accountChanges
      : method === "EXPERIMENTAL_receipt_to_tx" ? receiptLookup : []);
    assert.ok(calls.includes(`a.test ${method}`));
    assert.equal(calls.at(-1), `b.test ${method}`);
    assert.match(logs[0], /a\.test failed \(RPC_ERROR -32000\)/);
    assert.doesNotMatch(logs.join('\n'), /UNTRUSTED_DETAIL/);
  }
});

const serverError = () => ({ body: { error: { code: -32603, message: "UNTRUSTED_DETAIL" } } });

test("pool: when no endpoint is left, a read asks one that had a server error once more", async () => {
  for (const [name, blip] of [["unnamed RPC error", serverError], ["HTTP 502", () => ({ status: 502, text: "bad gateway" })]]) {
    let failures = 1;
    const pauses = [];
    const { fetch, calls } = hostFetch({
      "a.test": req => req.method === "block" && failures-- > 0 ? blip() : ok()(req), "b.test": limited });
    const pool = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", fetch, now: () => 1_000,
      pause: async ms => { pauses.push(ms); } });
    assert.equal((await pool.block({ finality: "final" })).method, "block", name);
    assert.deepEqual(calls, ["a.test status", "a.test block", "b.test status", "a.test status", "a.test block"], name);
    assert.deepEqual(pauses, [500], name);

    // Only once: a provider that is really down still fails the call.
    failures = Infinity; calls.length = 0;
    await assert.rejects(pool.block({ finality: "final" }), name === "HTTP 502" ? { code: "RPC_HTTP" } : { code: "RPC_ERROR" });
    assert.equal(calls.filter(call => call === "a.test block").length, 2, name);
  }
});

test("pool: broadcasts, transaction lookups and rate limits never get an extra round", async () => {
  const pause = async () => { assert.fail("no extra round"); };
  for (const [method, send] of [["send_tx", pool => pool.sendTx("AAAA")], ["tx", pool => pool.txStatus({ txHash: TX_HASH, senderId: "s.near" })]]) {
    const { fetch, calls } = hostFetch({ "a.test": req => req.method === "status" ? ok()(req) : serverError() });
    const pool = createNearRpcPool({ urls: "https://a.test", chainId: "mainnet", fetch, pause });
    await assert.rejects(send(pool), { code: "RPC_ERROR" });
    assert.deepEqual(calls, ["a.test status", `a.test ${method}`]);
  }
  const { fetch, calls } = hostFetch({ "a.test": limited });
  await assert.rejects(createNearRpcPool({ urls: "https://a.test", fetch, pause }).status(), { code: "RPC_HTTP" });
  assert.deepEqual(calls, ["a.test status"]);
});

test("pool: an outage never hides an endpoint that answered with the wrong chain state", async () => {
  const wrong = req => req.method === "block" ? { body: { result: { header: { height: 90, hash: "another-block" } } } } : ok()(req);
  for (const down of [serverError, limited, () => ({ status: 503, text: "" })]) {
    for (const hosts of [{ "a.test": wrong, "b.test": down }, { "a.test": down, "b.test": wrong }]) {
      const { fetch, calls } = hostFetch(hosts);
      const pool = createNearRpcPool({ urls: "https://a.test,https://b.test", fetch, pause: async () => { assert.fail("no extra round"); } });
      await assert.rejects(pool.block({ blockId: BLOCK_HASH }), { code: "RPC_BAD_RESPONSE" });
      assert.deepEqual(calls, ["a.test block", "b.test block"]);
    }
  }
});

test("pool: one server error does not hand the next provider thirty seconds of traffic", async () => {
  let t = 1_000, failing = true;
  const { fetch, calls } = hostFetch({ "a.test": req => failing ? serverError() : ok()(req), "b.test": ok() });
  const pool = createNearRpcPool({ urls: "https://a.test,https://b.test", fetch, now: () => t });
  const first = async () => { calls.length = 0; await pool.status(); return calls[0]; };
  // A provider that keeps failing rests longer each time, up to the full cooldown.
  for (const rest of [3_000, 6_000, 12_000, 24_000, 30_000, 30_000]) {
    assert.equal(await first(), "a.test status");
    t += rest - 1;
    assert.equal(await first(), "b.test status", `still resting before ${rest} ms`);
    t += 1;
  }
  failing = false;
  assert.equal(await first(), "a.test status");
  assert.deepEqual(calls, ["a.test status"]);
  failing = true; await first();
  t += 3_000;
  assert.equal(await first(), "a.test status", "a good answer resets the rest");
});

test("pool: node-local discovery errors fail over while a skipped height remains definitive", async () => {
  const cases = [
    ["EXPERIMENTAL_changes", accountChanges, { code: -32000, cause: { name: "SHARD_NOT_APPLIED" } }, { block_hash: BLOCK_HASH, changes: [] }, true],
    ["EXPERIMENTAL_receipt_to_tx", receiptLookup, { code: -32601, name: "REQUEST_VALIDATION_ERROR" },
      { transaction_hash: TX_HASH, sender_account_id: "s.near" }, true],
    ["block", { block_id: BLOCK_HASH }, { code: -32000, cause: { name: "UNKNOWN_BLOCK" } }, { header: { height: 90, hash: BLOCK_HASH } }, true],
    ["block", { block_id: 90 }, { code: -32000, cause: { name: "UNKNOWN_BLOCK" } }, { header: { height: 90, hash: BLOCK_HASH } }, false],
  ];
  for (const [method, params, error, result, recoverable] of cases) {
    const { fetch, calls } = hostFetch({
      "a.test": req => req.method === method ? { body: { error } } : ok()(req),
      "b.test": req => req.method === method ? { body: { result } } : ok()(req),
    });
    const rpc = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], chainId: "mainnet", fetch });
    if (recoverable) assert.deepEqual(await rpc.call(method, params), result);
    else await assert.rejects(rpc.call(method, params), { code: "UNKNOWN_BLOCK" });
    assert.equal(calls.includes(`b.test ${method}`), recoverable);
  }
});

test("pool: the wrong historical block fails over before its timestamp can be used", async () => {
  const block = { header: { height: 90, hash: BLOCK_HASH, timestamp_nanosec: "1000000000" } };
  const { fetch, calls } = hostFetch({
    "a.test": () => ({ body: { result: { header: { ...block.header, hash: TX_HASH } } } }),
    "b.test": () => ({ body: { result: block } }),
  });
  const rpc = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], fetch });
  assert.deepEqual(await rpc.block({ blockId: BLOCK_HASH }), block);
  assert.deepEqual(calls, ["a.test block", "b.test block"]);
});

test("pool: an unnamed submit or transaction lookup error remains with the caller", async () => {
  const failure = req => req.method === "status" ? ok()(req) : { body: { error: { code: -32000 } } };
  const { fetch, calls } = hostFetch({ "a.test": failure, "b.test": ok() });
  const rpc = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], chainId: "mainnet", fetch });
  await assert.rejects(rpc.sendTx("AAAA"), { code: "RPC_ERROR" });
  await assert.rejects(rpc.txStatus({ txHash: "h", senderId: "s.near" }), { code: "RPC_ERROR" });
  assert.deepEqual(calls, ["a.test status", "a.test send_tx", "a.test tx"]);
});

test("pool: an endpoint on another network is never used; all wrong is RPC_WRONG_NETWORK", async () => {
  const logs = [];
  const { fetch, calls } = hostFetch({ "a.test": ok("testnet"), "b.test": ok("mainnet") });
  const rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", fetch, log: (l) => logs.push(l) });
  assert.deepEqual(await rpc.block({ finality: "final" }), { from: "mainnet", method: "block" });
  await rpc.block({ finality: "final" });
  assert.deepEqual(calls, ["a.test status", "b.test status", "b.test block", "b.test block"]);
  assert.match(logs[0], /a\.test is on "testnet", not mainnet/);

  const wrong = hostFetch({ "a.test": ok("testnet") });
  const only = createNearRpcPool({ urls: "https://a.test", chainId: "mainnet", fetch: wrong.fetch });
  await assert.rejects(only.status(), { code: "RPC_WRONG_NETWORK" });
  await assert.rejects(only.block({ finality: "final" }), { code: "RPC_WRONG_NETWORK" });
  assert.deepEqual(wrong.calls, ["a.test status"]); // never asked again
});

test("pool: send_tx fails over on a refused request but not on a timeout", async () => {
  const dead = (req) => req.method === "status" ? ok()(req) : (() => { throw new TypeError("fetch failed"); })();
  let { fetch, calls } = hostFetch({ "a.test": dead, "b.test": ok() });
  let rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", fetch });
  assert.deepEqual(await rpc.sendTx("AAAA"), { from: "mainnet", method: "send_tx" });
  assert.deepEqual(calls, ["a.test status", "a.test send_tx", "b.test status", "b.test send_tx"]);

  const hang = (url, init) => new Promise((_, reject) => {
    if (JSON.parse(init.body).method === "status") return reject(new Error("unused"));
    const keep = setInterval(() => {}, 1_000); /* Node 22 unrefs AbortSignal.timeout; a real fetch holds a socket */ 
    init.signal.addEventListener("abort", () => { clearInterval(keep); reject(init.signal.reason); });
  });
  const seen = [];
  rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", fetch: (u, i) => { seen.push(new URL(u).host); return hang(u, i); }, timeoutMs: 20 });
  await assert.rejects(rpc.sendTx("AAAA"), { code: "RPC_TIMEOUT" });
  assert.deepEqual(seen, ["a.test"]); // the caller resolves a timed-out send by hash
});

test("pool: when every endpoint fails, the last transport error surfaces", async () => {
  const { fetch } = hostFetch({ "a.test": limited, "b.test": () => ({ status: 503, text: "down" }) });
  const rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", fetch });
  await assert.rejects(rpc.status(), (e) => e.code === "RPC_HTTP" && e.data.status === 503);
  // The ordinary 503 is retryable while the throttled peer is excluded.
  await assert.rejects(rpc.status(), { code: "RPC_HTTP" });
});

test("pool: request pacing covers chain checks, failover and concurrent callers", async () => {
  let clock = 1000;
  const at = [];
  const f = hostFetch({ "a.test": limited, "b.test": ok() });
  const rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", minIntervalMs: 100,
    now: () => clock, pause: async ms => { clock += ms; },
    fetch: (url, init) => { at.push(clock); return f.fetch(url, init); } });
  await rpc.block({ finality: "final" });
  assert.deepEqual(at, [1000, 1100, 1200], "network checks and failover consume the same request budget");
  await Promise.all([rpc.block({ finality: "final" }), rpc.block({ finality: "final" })]);
  assert.ok(at.slice(3).every(t => t >= 1300));
  assert.equal(clock, 1400, "simultaneous requests reserve distinct slots");
  assert.throws(() => createNearRpcPool({ urls: "https://a.test", minIntervalMs: -1 }), /minIntervalMs/);
});

function healthyHead(at, height = 100) {
  return { header: { height, hash: `block-${height}`, timestamp_nanosec: (BigInt(at) * 1_000_000n).toString() } };
}
function healthyStatus(at, chain = "mainnet", syncing = false) {
  return { chain_id: chain, sync_info: { syncing, latest_block_time: new Date(at).toISOString() } };
}

test("pool: stale, syncing and malformed status cannot authorize a payment read", async () => {
  const at = 1_800_000_000_000;
  for (const status of [healthyStatus(at - 90_001), healthyStatus(at + 30_001), healthyStatus(at, "mainnet", true),
    { chain_id: "mainnet" }, healthyStatus(at, "mainnet", null)]) {
    const { fetch, calls } = hostFetch({
      "a.test": () => ({ body: { result: status } }),
      "b.test": req => ({ body: { result: req.method === "status" ? healthyStatus(at) : { good: true } } }),
    });
    const rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch });
    assert.deepEqual(await rpc.txStatus({ txHash: "h", senderId: "s.near" }), { good: true });
    assert.deepEqual(calls, ["a.test status", "b.test status", "b.test tx"]);
  }
});

test("pool: a frozen finalized head fails over even while cached status remains fresh", async () => {
  const at = 1_800_000_000_000;
  const { fetch, calls } = hostFetch({
    "a.test": req => ({ body: { result: req.method === "status" ? healthyStatus(at) : healthyHead(at - 90_001) } }),
    "b.test": req => ({ body: { result: req.method === "status" ? healthyStatus(at) : healthyHead(at) } }),
  });
  const rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch });
  assert.deepEqual(await rpc.block({ finality: "final" }), healthyHead(at));
  assert.deepEqual(calls, ["a.test status", "a.test block", "b.test status", "b.test block"]);
});

test("pool: an almost-expired cached status is refreshed before the normal recheck interval", async () => {
  let at = 1_800_000_000_000;
  const headAt = at - 89_000;
  const f = hostFetch({ "a.test": req => ({ body: { result: req.method === "status" ? healthyStatus(headAt) : { good: true } } }) });
  const rpc = createNearRpcPool({ urls: "https://a.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch: f.fetch });
  await rpc.viewAccessKey({}); at += 1001; f.calls.length = 0;
  await assert.rejects(rpc.viewAccessKey({}), { code: "RPC_STALE" });
  assert.deepEqual(f.calls, ["a.test status"], "no state query reaches the expired endpoint");
});

test("pool: rechecks network identity after startup and shares concurrent health reads", async () => {
  let at = 1_800_000_000_000, chain = "mainnet";
  const f = hostFetch({
    "a.test": req => ({ body: { result: req.method === "status" ? healthyStatus(at, chain) : { from: "a" } } }),
    "b.test": req => ({ body: { result: req.method === "status" ? healthyStatus(at) : { from: "b" } } }),
  });
  const rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch: f.fetch });
  await Promise.all([rpc.viewAccessKey({}), rpc.viewAccessKey({})]);
  assert.equal(f.calls.filter(c => c === "a.test status").length, 1);
  chain = "testnet"; at += 30_000; f.calls.length = 0;
  assert.deepEqual(await rpc.viewAccessKey({}), { from: "b" });
  assert.deepEqual(f.calls, ["a.test status", "b.test status", "b.test query"]);
  f.calls.length = 0; at += 30_000;
  await rpc.viewAccessKey({});
  assert.ok(f.calls.every(c => !c.startsWith("a.test")), "changed network remains quarantined");
});

test("pool: stale-node preflight can fail over before sending; signed bytes stay identical", async () => {
  const at = 1_800_000_000_000, sent = [];
  const f = hostFetch({
    "a.test": () => ({ body: { result: healthyStatus(at - 90_001) } }),
    "b.test": req => {
      if (req.method === "send_tx") sent.push(req.params.signed_tx_base64);
      return { body: { result: req.method === "status" ? healthyStatus(at) : { accepted: true } } };
    },
  });
  const rpc = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch: f.fetch });
  await rpc.sendTx("IDENTICAL_SIGNED_BYTES");
  assert.deepEqual(sent, ["IDENTICAL_SIGNED_BYTES"]);
  assert.ok(!f.calls.includes("a.test send_tx"));
});

test("pool: fresh status does not make a regressed latest head safe; historical blocks still work", async () => {
  const at = 1_800_000_000_000;
  let height = 100;
  const f = hostFetch({ "a.test": req => ({ body: { result: req.method === "status" ? healthyStatus(at)
    : req.params.block_id ? healthyHead(at - 86_400_000, 5) : healthyHead(at, height) } }) });
  const rpc = createNearRpcPool({ urls: "https://a.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch: f.fetch });
  await rpc.block({ finality: "final" }); height = 99;
  await assert.rejects(rpc.block({ finality: "final" }), { code: "RPC_STALE" });
  const historical = healthyHead(at - 86_400_000, 5);
  assert.deepEqual(await rpc.block({ blockId: historical.header.hash }), historical);
});

test("pool: all frozen nodes fail closed and a healthy node's negative answer is still authoritative", async () => {
  const at = 1_800_000_000_000;
  const stale = hostFetch({ "a.test": () => ({ body: { result: healthyStatus(at - 90_001) } }) });
  const rpc = createNearRpcPool({ urls: "https://a.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch: stale.fetch });
  await assert.rejects(rpc.txStatus({ txHash: "h", senderId: "s.near" }), { code: "RPC_STALE" });
  const f = hostFetch({
    "a.test": req => req.method === "status" ? { body: { result: healthyStatus(at) } }
      : { body: { error: { cause: { name: "UNKNOWN_TRANSACTION" } } } },
    "b.test": () => { throw new Error("must not shop for a different answer"); },
  });
  const healthy = createNearRpcPool({ urls: "https://a.test,https://b.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch: f.fetch });
  await assert.rejects(healthy.txStatus({ txHash: "h", senderId: "s.near" }), { code: "UNKNOWN_TRANSACTION" });
  assert.deepEqual(f.calls, ["a.test status", "a.test tx"]);
});

test("pool: the same finalized height cannot silently change its block hash", async () => {
  const at = 1_800_000_000_000;
  let changed = false;
  const f = hostFetch({ "a.test": req => ({ body: { result: req.method === "status" ? healthyStatus(at)
    : { header: { ...healthyHead(at).header, hash: changed ? "different-finalized-hash" : "block-100" } } } }) });
  const rpc = createNearRpcPool({ urls: "https://a.test", chainId: "mainnet", maxHeadAgeMs: 90_000, now: () => at, fetch: f.fetch });
  await rpc.block({ finality: "final" }); changed = true;
  await assert.rejects(rpc.block({ finality: "final" }), { code: "RPC_BAD_RESPONSE" });
});

test("pool: a failover endpoint must match the previous finalized block before it can answer or send", async () => {
  let at = 1_800_000_000_000, offline = false, disagrees = true;
  const sent = [];
  const f = hostFetch({
    "a.test": req => offline ? { status: 503, body: {} } : { body: { result: req.method === "status" ? healthyStatus(at) : healthyHead(at) } },
    "b.test": req => {
      if (req.method === "status") return { body: { result: healthyStatus(at) } };
      if (req.method === "block") {
        assert.deepEqual(req.params, { block_id: 100 });
        return { body: { result: { header: { ...healthyHead(at).header, hash: disagrees ? "other-finalized-chain" : "block-100" } } } };
      }
      if (req.method === "send_tx") sent.push(req.params.signed_tx_base64);
      return { body: { result: { from: "b" } } };
    },
  });
  const rpc = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], chainId: "mainnet",
    maxHeadAgeMs: 90_000, now: () => at, fetch: f.fetch });
  assert.deepEqual(await rpc.block({ finality: "final" }), healthyHead(at));
  offline = true;
  at += 31_000;
  await assert.rejects(rpc.sendTx("ORIGINAL_SIGNED_BYTES"), { code: "RPC_BAD_RESPONSE" });
  assert.deepEqual(sent, []);
  assert.ok(!f.calls.includes("b.test send_tx"));

  disagrees = false;
  at += 31_000;
  f.calls.length = 0;
  assert.deepEqual(await Promise.all([rpc.viewAccessKey({}), rpc.viewAccessKey({})]), [{ from: "b" }, { from: "b" }]);
  assert.equal(f.calls.filter(c => c === "b.test block").length, 1);
  assert.deepEqual(await rpc.sendTx("ORIGINAL_SIGNED_BYTES"), { from: "b" });
  assert.deepEqual(sent, ["ORIGINAL_SIGNED_BYTES"]);
});

test("pool: an in-flight overlap check cannot authorize reads after another endpoint advances finality", { timeout: 5000 }, async t => {
  const at = 1_800_000_000_000, checked = [];
  const advancing = Promise.withResolvers(), advance = Promise.withResolvers();
  const comparing = Promise.withResolvers(), finishComparison = Promise.withResolvers();
  t.after(() => { advance.resolve(); finishComparison.resolve(); });
  let readyToAdvance = false;
  const f = hostFetch({
    "a.test": async req => {
      if (req.method === "query") return { status: 503, body: {} };
      if (req.method === "status") return { body: { result: healthyStatus(at) } };
      if (!readyToAdvance) return { body: { result: healthyHead(at) } };
      advancing.resolve();
      await advance.promise;
      return { body: { result: healthyHead(at, 101) } };
    },
    "b.test": async req => {
      if (req.method === "status") return { body: { result: healthyStatus(at) } };
      if (req.method === "block") {
        checked.push(req.params.block_id);
        if (req.params.block_id === 100) {
          comparing.resolve();
          await finishComparison.promise;
          return { body: { result: healthyHead(at) } };
        }
        assert.equal(req.params.block_id, 101);
        return { body: { result: { header: { ...healthyHead(at, 101).header, hash: "other-101" } } } };
      }
      return { body: { result: { from: "wrong-chain" } } };
    },
  });
  const rpc = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], chainId: "mainnet",
    maxHeadAgeMs: 90_000, now: () => at, fetch: f.fetch });
  await rpc.block({ finality: "final" });
  readyToAdvance = true;
  const next = rpc.block({ finality: "final" });
  await advancing.promise;
  const rejected = assert.rejects(rpc.viewAccessKey({}), { code: "RPC_BAD_RESPONSE" });
  await comparing.promise;
  advance.resolve();
  assert.deepEqual(await next, healthyHead(at, 101));
  finishComparison.resolve();
  await rejected;
  assert.deepEqual(checked, [100, 101]);
  assert.ok(!f.calls.includes("b.test query"));
});

test("pool: a paced request rechecks agreement at dispatch after waiting for a slot", { timeout: 5000 }, async t => {
  let at = 1_800_000_000_000, advancing = false, alternateProven = false;
  const readingLatest = Promise.withResolvers(), returnLatest = Promise.withResolvers();
  const waitingToSend = Promise.withResolvers(), send = Promise.withResolvers();
  t.after(() => { returnLatest.resolve(); send.resolve(); });
  const f = hostFetch({
    "a.test": async req => {
      if (req.method === "status") return { body: { result: healthyStatus(at) } };
      if (req.method === "query") return { status: 503, body: {} };
      if (!advancing) return { body: { result: healthyHead(at) } };
      readingLatest.resolve();
      await returnLatest.promise;
      return { body: { result: healthyHead(at, 101) } };
    },
    "b.test": req => {
      if (req.method === "status") return { body: { result: healthyStatus(at) } };
      if (req.method === "block") {
        assert.equal(req.params.block_id, 100);
        alternateProven = true;
        return { body: { result: healthyHead(at) } };
      }
      return { body: { result: { from: "unchecked-endpoint" } } };
    },
  });
  const rpc = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], chainId: "mainnet", maxHeadAgeMs: 90_000,
    minIntervalMs: 100, now: () => at, fetch: f.fetch, pause: async ms => {
      at += ms;
      if (alternateProven) { waitingToSend.resolve(); await send.promise; }
    } });
  await rpc.block({ finality: "final" });
  advancing = true;
  const next = rpc.block({ finality: "final" });
  await readingLatest.promise;
  const checked = assert.rejects(rpc.viewAccessKey({}), { code: "RPC_STALE" });
  await waitingToSend.promise;
  returnLatest.resolve();
  assert.equal((await next).header.height, 101);
  send.resolve();
  await checked;
  assert.ok(!f.calls.includes("b.test query"));
});

test("a missing chain ID is a recoverable preflight failure, a different network stays quarantined", async () => {
  for (const id of [undefined, null, "", 1, "testnet"]) {
    let chain_id = id, at = 1000;
    const f = hostFetch({ "a.test": req => req.method === "status" ? { body: { result: { chain_id } } } : ok()(req) });
    const pool = createNearRpcPool({ urls: "https://a.test", chainId: "mainnet", fetch: f.fetch, now: () => at });
    const wrong = id === "testnet";
    await assert.rejects(pool.sendTx("AAAA"), { code: wrong ? "RPC_WRONG_NETWORK" : "RPC_BAD_RESPONSE" });
    assert.deepEqual(f.calls, ["a.test status"]);
    chain_id = "mainnet";
    at += 30_000;
    if (wrong) {
      await assert.rejects(pool.sendTx("AAAA"), { code: "RPC_WRONG_NETWORK" });
      assert.deepEqual(f.calls, ["a.test status"]);
    } else {
      await pool.sendTx("AAAA");
      assert.deepEqual(f.calls, ["a.test status", "a.test status", "a.test send_tx"]);
    }
  }
});

test("rate limits honor the longer header or body deadline, even with no other healthy peer", async () => {
  for (const mode of ["date", "seconds", "json", "no-hint"]) {
    let at = 1_800_000_000_000, refuse = true;
    const delay = mode === "no-hint" ? 30_000 : 90_000;
    const f = hostFetch({ "a.test": req => {
      if (!refuse) return ok()(req);
      if (mode === "no-hint") return limited();
      if (mode === "json") return { body: { error: { code: -429, data: { retry_after: 90 } } }, headers: { "retry-after": "40" } };
      return { ...limited(), headers: { "retry-after": mode === "date" ? new Date(at + delay).toUTCString() : "90" } };
    } });
    const pool = createNearRpcPool({ urls: "https://a.test", archiveUrls: "https://archive.test",
      chainId: "mainnet", fetch: f.fetch, now: () => at });
    await assert.rejects(pool.status(), e => e.code === "RPC_HTTP" && e.data.status === 429);
    at += delay - 1;
    refuse = false;
    await assert.rejects(pool.sendTx("AAAA"), e => e.code === "RPC_HTTP" && e.data.status === 429 && e.data.retryAfterMs === 1);
    assert.deepEqual(f.calls, ["a.test status"]);
    at++;
    await pool.viewAccessKey({});
    assert.deepEqual(f.calls, ["a.test status", "a.test status", "a.test query"]);
  }
});

test("an older successful response cannot clear a newer rate limit", { timeout: 2000 }, async () => {
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const f = hostFetch({ "a.test": async req => {
    if (req.method !== "block") return limited();
    started.resolve();
    await resume.promise;
    return ok()(req);
  } });
  const pool = createNearRpcPool({ urls: "https://a.test", now: () => 1000, fetch: f.fetch });
  const read = pool.block({ finality: "final" });
  await started.promise;
  await assert.rejects(pool.status(), { code: "RPC_HTTP" });
  resume.resolve();
  await read;
  await assert.rejects(pool.status(), e => e.data.status === 429);
  assert.deepEqual(f.calls, ["a.test block", "a.test status"]);
});

test("a rate limit arriving during pacing stops a queued submission before dispatch", async () => {
  const gate = Promise.withResolvers();
  const f = hostFetch({ "a.test": limited });
  const pool = createNearRpcPool({ urls: "https://a.test", minIntervalMs: 10, now: () => 1000, fetch: f.fetch,
    pause: () => gate.promise });
  const first = pool.status();
  const queued = pool.sendTx("AAAA");
  await assert.rejects(first, { code: "RPC_HTTP" });
  gate.resolve();
  await assert.rejects(queued, e => e.data.status === 429);
  assert.deepEqual(f.calls, ["a.test status"]);
});

test("oversized or interrupted replies fail over for reads and leave ambiguous submissions to hash recovery", async () => {
  for (const broken of ["oversized", "dropped"]) {
    for (const write of [false, true]) {
      const calls = [];
      const fetch = async (url, init) => {
        const req = JSON.parse(init.body);
        calls.push(new URL(url).host + " " + req.method);
        if (calls.length > 1) return Response.json({ id: req.id, result: { ok: true } });
        return new Response(new ReadableStream({ start(c) {
          if (broken === "oversized") c.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
          else c.error(Error("truncated body"));
        } }));
      };
      const pool = createNearRpcPool({ urls: ["https://a.test", "https://b.test"], fetch });
      if (write) {
        await assert.rejects(pool.sendTx("AAAA"), { code: "RPC_BAD_RESPONSE" });
        assert.deepEqual(calls, ["a.test send_tx"]);
      } else {
        assert.deepEqual(await pool.status(), { ok: true });
        assert.deepEqual(calls, ["a.test status", "b.test status"]);
      }
    }
  }
});

test("a 429 response that breaks mid-body still supplies its retry deadline", async () => {
  let calls = 0;
  const pool = createNearRpcPool({ urls: "https://a.test", now: () => 1000, fetch: async () => {
    calls++;
    return new Response(new ReadableStream({ start(c) { c.error(Error("lost")); } }),
      { status: 429, headers: { "retry-after": "90" } });
  } });
  for (let i = 0; i < 2; i++) await assert.rejects(pool.status(), e =>
    e.code === "RPC_HTTP" && e.data.status === 429 && e.data.retryAfterMs === 90_000);
  assert.equal(calls, 1);
});
