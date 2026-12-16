/**
 * Open-quote capacity resists one anonymous client (audit 2026-12-14: quote-6).
 *
 * Quotes are free and each one holds an open-quote slot and a deposit amount
 * for its lifetime (the amount for an hour more). The server-wide cap (1,000
 * open quotes, 999 amounts per price) bounds the state file; on its own it let
 * one client fill it and turn every other caller away for 30 minutes. Once the
 * server is busy (a quarter of either in use), each client (the HTTP peer, or
 * the last X-Forwarded-For hop added by a local reverse proxy; IPv6 per /64,
 * and its /48 together) may hold at most maxOpenQuotesPerClient unpaid quotes,
 * fewer as the server fills, and once 8 quote requests are in progress it may
 * run at most 4. Requests reach the refund-funding check (16 waiting at most)
 * through a fair line, one client at a time in turn. A quiet server limits
 * nobody, so callers who share an address are not turned away. Paid quotes
 * never count against anyone, and 0 turns every per-client limit off.
 *
 * Offline: the in-memory chain in tests/fixtures/near-fake-chain.mjs and a
 * mocked NanoGPT. HTTP only on 127.0.0.1 with an ephemeral port.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as capacity from "../src/near/quote-capacity.mjs";
import { loadTools } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { serveHttp } from "../src/http.mjs";
import { createNearRpc, openNearLedger, createNearUsdRate, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createNearFunding } from "../src/near/funding.mjs";
import { createFakeChain, throwawayNearKey, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const MERCHANT = "merchant.testnet";
const PAYER = "payer.testnet";
const TEXT_GRAPH = { ...WORKED_GRAPH, nodes: WORKED_GRAPH.nodes.slice(0, 2), links: WORKED_GRAPH.links.slice(0, 1) };

let realFetch, mock, key, registry, out;
before(async () => {
  realFetch = globalThis.fetch;
  mock = nanoGptMock();
  globalThis.fetch = mock.fetch;
  key = await throwawayNearKey();
  out = await mkdtemp(join(tmpdir(), "near-admission-"));
  registry = await loadTools({ dirs: [], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
});
after(() => { globalThis.fetch = realFetch; });

let worlds = 0;
async function world(opts = {}) {
  const dir = join(out, `w${++worlds}`);
  await mkdir(dir, { recursive: true });
  let t = Date.now();
  const now = () => t;
  const chain = createFakeChain({ now });
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("50"));
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  const ledger = openNearLedger({ file: join(dir, "near-state.json"), network: "testnet", merchant: MERCHANT, now });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null });
  let dust = 1;
  const funding = typeof opts.refundFunding === "function" ? opts.refundFunding({ rpc, ledger }) : opts.refundFunding;
  const gate = createNearGate({ merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder,
    rate: createNearUsdRate({ staticUsd: "3.64" }), fetch: mock.fetch, randomInt: () => dust++, now, ...opts, refundFunding: funding });
  return { gate, ledger, chain, funding, advance: (ms) => { t += ms; }, ...gate.wrapRegistry(registry) };
}

/** Let pending work run until `done()` holds (or give up), then a little longer for stragglers. */
async function settle(done) {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 30));
}

const text = (r) => r.content.map((c) => c.text || "").join("\n");
const quoteFrom = (w, client, i) => w.callTool({ name: "run_noodle", arguments: { graph: TEXT_GRAPH, inputs: { Idea: `idea ${i}` } } },
  client === undefined ? null : { client });
const PER_CLIENT = /This server is busy, and your address already holds too many unpaid quotes/;
const PER_CLIENT_BUSY = /too many quote requests from your address at once/;

test("the client a quote counts against: the TCP peer, or the hop a local reverse proxy added; IPv6 per /64", () => {
  const key = capacity.nearQuoteClient;
  assert.equal(typeof key, "function");
  assert.equal(key("203.0.113.7", undefined), "203.0.113.7");
  assert.equal(key("::ffff:203.0.113.7", undefined), "203.0.113.7");
  assert.equal(key("203.0.113.7", "198.51.100.9"), "203.0.113.7", "a header from a remote peer is the caller's own claim and is ignored");
  assert.equal(key("127.0.0.1", "198.51.100.9"), "198.51.100.9");
  assert.equal(key("::1", "1.1.1.1, 198.51.100.9"), "198.51.100.9", "only the hop the local proxy appended counts");
  assert.equal(key("10.0.0.5", " 198.51.100.9 "), "198.51.100.9", "a proxy on a private network is local too");
  assert.equal(key("127.0.0.1", undefined), null, "behind a proxy that names nobody, callers cannot be told apart");
  assert.equal(key("127.0.0.1", "1.1.1.1, "), null);
  assert.equal(key("127.0.0.1", "127.0.0.1"), null);
  assert.equal(key(undefined, "198.51.100.9"), null);
  // A proxy that writes the hop with its port, or something that is not an address.
  assert.equal(key("127.0.0.1", "203.0.113.50:1000"), "203.0.113.50");
  assert.equal(key("127.0.0.1", "1.1.1.1, 203.0.113.50:1001"), "203.0.113.50");
  assert.equal(key("127.0.0.1", "[2001:db8:1:2::9]:443"), "2001:db8:1:2::/64");
  assert.equal(key("127.0.0.1", "127.0.0.1:8080"), null);
  assert.equal(key("127.0.0.1", "Unknown"), "hop:unknown", "a name the proxy wrote is still one client");
  assert.equal(key("2001:db8:1:2:aaaa::1", undefined), "2001:db8:1:2::/64");
  assert.equal(key("2001:0db8:0001:0002:bbbb:cccc:dddd:eeee", undefined), "2001:db8:1:2::/64");
  assert.equal(key("::1", "2001:db8:1:3::9"), "2001:db8:1:3::/64");

  const scopes = capacity.nearQuoteScopes;
  assert.deepEqual(scopes("203.0.113.7"), [{ key: "203.0.113.7", share: 1 }]);
  assert.deepEqual(scopes("2001:db8:1:3::/64"), [{ key: "2001:db8:1:3::/64", share: 1 }, { key: "2001:db8:1::/48", share: capacity.NEAR_QUOTE_BLOCK_SHARE }]);
  assert.deepEqual(scopes(null), []);
});

test("a quiet server turns nobody away: many callers behind one shared address all get quotes", async () => {
  // A hosted MCP client's egress or a NAT: 22 people, none of whom has paid yet.
  const w = await world();
  for (let i = 0; i < 22; i++) {
    const r = await quoteFrom(w, "198.51.100.1", i);
    assert.ok(!r.isError, `${i}: ${text(r)}`);
  }
});

test("once the server is busy, one client cannot hold more than its share of unpaid quotes; other clients and paid quotes are unaffected", async () => {
  // Busy from 3 open quotes (a quarter of 12).
  const w = await world({ maxOpenQuotes: 12, maxOpenQuotesPerClient: 5 });
  const issued = [];
  for (let i = 0; i < 5; i++) {
    const r = await quoteFrom(w, "203.0.113.7", i);
    assert.ok(!r.isError, text(r));
    issued.push(r.structuredContent.payment);
  }
  const sixth = await quoteFrom(w, "203.0.113.7", 5);
  assert.equal(sixth.isError, true);
  assert.match(text(sixth), PER_CLIENT);
  assert.match(text(sixth), /Nothing was quoted or charged/);
  assert.equal(w.ledger.quotes().length, 5, "the refusal stores nothing");

  // Another caller still gets a quote at the same price.
  const other = await quoteFrom(w, "198.51.100.2", 0);
  assert.ok(!other.isError, text(other));

  // Paying one of them frees that client's slot; the paid quote never counts against anyone.
  const p = issued[0];
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
  assert.equal((await w.gate.confirmPayment(p.paymentId, tx, PAYER)).status, "paid");
  assert.ok(!(await quoteFrom(w, "203.0.113.7", 6)).isError);
  assert.match(text(await quoteFrom(w, "203.0.113.7", 7)), PER_CLIENT);

  // Once its quotes expire the server is quiet again, and nobody is limited.
  w.advance(30 * 60_000 + 1);
  assert.ok(!(await quoteFrom(w, "203.0.113.7", 8)).isError);
});

test("expired quotes whose amounts are still reserved count while the server is busy, so a client cannot cycle through the deposit amounts", async () => {
  const w = await world({ maxOpenQuotes: 12, maxOpenQuotesPerClient: 3 });
  for (let i = 0; i < 3; i++) assert.ok(!(await quoteFrom(w, "203.0.113.7", i)).isError);
  w.advance(80 * 60_000); // expired 50 minutes ago; the amounts stay held an hour for late payments
  for (let i = 0; i < 3; i++) assert.ok(!(await quoteFrom(w, `198.51.100.${10 + i}`, i)).isError, "other callers make the server busy");
  assert.match(text(await quoteFrom(w, "203.0.113.7", 3)), PER_CLIENT);
  // The old amounts are released; the others' quotes are still open, so the
  // server is still busy and the client again has exactly its share.
  w.advance(11 * 60_000);
  for (let i = 4; i < 7; i++) assert.ok(!(await quoteFrom(w, "203.0.113.7", i)).isError);
  assert.match(text(await quoteFrom(w, "203.0.113.7", 7)), PER_CLIENT);
});

test("once the server is busy, the /64s of one IPv6 /48 together hold at most a few clients' share", async () => {
  // Busy from 10 open quotes; one /48 may hold 4 x 2 = 8.
  const w = await world({ maxOpenQuotes: 40, maxOpenQuotesPerClient: 2 });
  const results = [];
  for (let i = 1; i <= 20; i++) results.push(await quoteFrom(w, `2001:db8:aa:${(0x100 + i).toString(16)}::/64`, i));
  const ok = results.filter((r) => !r.isError).length;
  assert.equal(ok, 10, "admitted until the server is busy, then refused");
  for (const r of results.filter((x) => x.isError)) assert.match(text(r), PER_CLIENT);
  assert.ok(!(await quoteFrom(w, "2001:db8:bb:1::/64", 0)).isError, "another /48 still gets a quote");
  assert.ok(!(await quoteFrom(w, "203.0.113.7", 0)).isError);
});

test("as the server fills, one client's share shrinks, so the last quotes go one per client", async () => {
  // Busy from 16 open quotes (a quarter of 64). A fixed share of 20 let four
  // addresses take every quote; the room left is shared as if 64 more clients wanted it.
  const w = await world({ maxOpenQuotes: 64, maxOpenQuotesPerClient: 20 });
  let n = 0;
  const takeAll = async (client) => {
    let got = 0;
    for (;;) {
      const r = await quoteFrom(w, client, n++);
      if (r.isError) return { got, refusal: text(r) };
      got++;
    }
  };
  const taken = [];
  for (let c = 0; c < 7; c++) {
    const { got, refusal } = await takeAll(`203.0.113.${10 + c}`);
    assert.match(refusal, PER_CLIENT);
    taken.push(got);
  }
  assert.deepEqual(taken, [20, 20, 12, 6, 3, 2, 1]);
  assert.equal(w.ledger.quotes().length, 64);
  assert.match(text(await quoteFrom(w, "198.51.100.2", n++)), /too many open quotes right now/, "then only the server-wide cap is left");
});

test("callers that cannot be told apart keep only the server-wide cap", async () => {
  const w = await world({ maxOpenQuotes: 4, maxOpenQuotesPerClient: 2 });
  for (let i = 0; i < 4; i++) assert.ok(!(await quoteFrom(w, undefined, i)).isError);
  const busy = await quoteFrom(w, undefined, 4);
  assert.match(text(busy), /too many open quotes right now/);
});

test("one client cannot fill the quote admission queue; another client's quote still proceeds", { timeout: 60_000 }, async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const w = await world({ canQuote: async () => { await held; return true; } });
  // Up to 8 requests in progress nobody is limited; from then on, 4 per client.
  const flood = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => quoteFrom(w, "203.0.113.7", i));
  const honest = quoteFrom(w, "198.51.100.2", 0);
  const ninth = await quoteFrom(w, "203.0.113.7", 8);
  assert.equal(ninth.isError, true);
  assert.match(text(ninth), PER_CLIENT_BUSY);
  release();
  for (const r of await Promise.all([...flood, honest])) assert.ok(!r.isError, text(r));
});

/**
 * The production refund-funding check (src/near/funding.mjs), held shut until
 * `open()`, counting how often it turned a quote away because 16 were waiting.
 */
function heldFunding({ rpc, ledger }) {
  let open;
  const opened = new Promise((r) => { open = r; });
  const real = createNearFunding({ rpc, ledger, network: "testnet", accountId: MERCHANT, publicKey: key.publicKey });
  const funding = { ...real, turnedAway: 0, waiting: 0, open,
    quote: async (...args) => {
      funding.waiting++;
      await opened;
      try { return await real.quote(...args); }
      catch (e) { if (e?.code === "NEAR_FUNDING_BUSY") funding.turnedAway++; throw e; }
      finally { funding.waiting--; }
    } };
  return funding;
}

test("a few addresses together cannot fill the refund-funding queue: their requests wait their turn, and another caller is served", { timeout: 60_000 }, async () => {
  // The verifier's reproduction: five addresses with 15 requests each filled the
  // 16 places of the production admission queue, and an honest caller was turned away.
  const w = await world({ refundFunding: heldFunding });
  const calls = [];
  for (let i = 0; i < 15; i++) for (let a = 0; a < 5; a++) calls.push(quoteFrom(w, `203.0.113.${10 + a}`, `${a}-${i}`));
  const honest = quoteFrom(w, "198.51.100.7", "honest");
  await settle(() => w.funding.waiting >= capacity.NEAR_QUOTE_FUNDING_WINDOW);
  assert.equal(w.funding.waiting, capacity.NEAR_QUOTE_FUNDING_WINDOW, "only a few at a time reach the admission queue");
  w.funding.open();
  const flood = await Promise.all(calls);
  const h = await honest;
  assert.ok(!h.isError, text(h));
  assert.equal(w.funding.turnedAway, 0, "the admission queue never overflowed");
  assert.equal(flood.filter((r) => !r.isError).length, 20, "each address got its 4 requests in progress through");
  for (const r of flood.filter((x) => x.isError)) assert.match(text(r), PER_CLIENT_BUSY);
});

test("when the fair line is full, the client with the most requests waiting gives way to one with fewer", { timeout: 60_000 }, async () => {
  // 20 addresses with 4 requests each overflow the line of 64; a newcomer still gets in.
  const { NEAR_QUOTE_FUNDING_WINDOW: WINDOW, NEAR_QUOTE_LINE: LINE } = capacity;
  const w = await world({ refundFunding: heldFunding });
  const calls = [];
  let answered = 0;
  for (let i = 0; i < 4; i++) for (let a = 0; a < 20; a++) calls.push(quoteFrom(w, `203.0.113.${10 + a}`, `${a}-${i}`).finally(() => { answered++; }));
  // 4 reach admission, 64 wait in line, the rest are answered at once.
  await settle(() => answered >= calls.length - WINDOW - LINE);
  assert.equal(answered, calls.length - WINDOW - LINE);
  const honest = quoteFrom(w, "198.51.100.7", "honest");
  await settle(() => answered > calls.length - WINDOW - LINE);
  assert.equal(answered, calls.length - WINDOW - LINE + 1, "one waiting request gave way");
  w.funding.open();
  const flood = await Promise.all(calls);
  const h = await honest;
  assert.ok(!h.isError, text(h));
  assert.equal(w.funding.turnedAway, 0);
  const quoted = flood.filter((r) => !r.isError).length;
  assert.equal(quoted + 1, WINDOW + LINE, "the line stays bounded");
  const refused = flood.filter((r) => r.isError).map(text);
  assert.equal(refused.filter((t) => PER_CLIENT_BUSY.test(t)).length, 1, "the client with the most waiting gave way to the newcomer");
  for (const t of refused) assert.match(t, /too many quote requests (from your address at once|right now)/);
  assert.equal(w.ledger.quotes().length, quoted + 1, "a request that gave way stored nothing");
});

test("callers that cannot be told apart share one place in the fair line, and give way like any other client", { timeout: 60_000 }, async () => {
  const { NEAR_QUOTE_FUNDING_WINDOW: WINDOW, NEAR_QUOTE_LINE: LINE } = capacity;
  const w = await world({ refundFunding: heldFunding });
  let answered = 0;
  const count = (p) => p.finally(() => { answered++; });
  const anonymous = Array.from({ length: WINDOW + LINE - 4 }, (_, i) => count(quoteFrom(w, undefined, `anon ${i}`)));
  await settle(() => w.funding.waiting >= WINDOW);
  const named = [0, 1, 2, 3].map((i) => count(quoteFrom(w, "203.0.113.7", `named ${i}`)));
  await settle(() => false);
  assert.equal(answered, 0, "the line is full, nobody turned away yet");
  const newcomer = quoteFrom(w, "198.51.100.7", "newcomer");
  await settle(() => answered > 0);
  w.funding.open();
  const [anon, mine, h] = [await Promise.all(anonymous), await Promise.all(named), await newcomer];
  assert.ok(!h.isError, text(h));
  assert.equal(mine.filter((r) => r.isError).length, 0, "the client with fewer waiting keeps its place");
  assert.equal(anon.filter((r) => r.isError).length, 1, "the many callers that cannot be told apart gave one place up");
  assert.match(text(anon.find((r) => r.isError)), PER_CLIENT_BUSY);
});

test("--near-quotes-per-client 0 turns every per-client limit off, including requests in progress", { timeout: 60_000 }, async () => {
  // Behind a CDN that connects from one public address, every caller shares it.
  for (const maxOpenQuotesPerClient of [0, 20]) {
    let release;
    const held = new Promise((r) => { release = r; });
    const w = await world({ maxOpenQuotesPerClient, canQuote: async () => { await held; return true; } });
    const calls = Array.from({ length: maxOpenQuotesPerClient ? 6 : 12 }, (_, i) => quoteFrom(w, "203.0.113.200", i));
    await new Promise((r) => setTimeout(r, 20));
    release();
    for (const r of await Promise.all(calls)) assert.ok(!r.isError, `${maxOpenQuotesPerClient}: ${text(r)}`);
  }
  const w = await world({ maxOpenQuotes: 8, maxOpenQuotesPerClient: 0 });
  for (let i = 0; i < 8; i++) assert.ok(!(await quoteFrom(w, "203.0.113.200", i)).isError);
  assert.match(text(await quoteFrom(w, "203.0.113.200", 8)), /too many open quotes right now/, "only the server-wide cap");
});

test("over HTTP the per-client limit follows the client behind the local reverse proxy", async (t) => {
  // Busy from 2 open quotes (a quarter of 8).
  const w = await world({ maxOpenQuotes: 8, maxOpenQuotesPerClient: 2 });
  const server = await serveHttp({ port: 0, commit: null, name: "test", version: "test", serverIdentity: null,
    listTools: w.listTools, callTool: w.callTool, log() {} });
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/mcp`;
  let id = 0;
  const post = async (forwarded, { stream = false } = {}) => {
    const res = await realFetch(base, { method: "POST",
      headers: { "content-type": "application/json", accept: stream ? "application/json, text/event-stream" : "application/json",
        ...(forwarded ? { "x-forwarded-for": forwarded } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call",
        params: { name: "run_noodle", arguments: { graph: TEXT_GRAPH, inputs: { Idea: `http ${id}` } } } }) });
    const body = await res.text();
    const json = stream ? JSON.parse(body.split("\n").filter((l) => l.startsWith("data: ")).at(-1).slice(6)) : JSON.parse(body);
    return json.result;
  };
  assert.ok(!(await post("203.0.113.7")).isError);
  assert.ok(!(await post("203.0.113.7", { stream: true })).isError);
  assert.match(text(await post("203.0.113.7")), PER_CLIENT, "plain JSON calls are counted too");
  assert.match(text(await post("203.0.113.7", { stream: true })), PER_CLIENT, "and streamed ones");
  assert.match(text(await post("6.6.6.6, 203.0.113.7:4444")), PER_CLIENT, "a spoofed first hop or a port does not make a new client");
  assert.ok(!(await post("198.51.100.2")).isError);
});
