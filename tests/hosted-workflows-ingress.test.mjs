/**
 * Creator hosting is an anonymous intake, so no single client may use it up
 * (audit critic-2). Before this, POST /creators/workflows had no per-client
 * limit and a global cap of 250 records that never freed up: one client could
 * post 250 cheap graphs named "filler 0..249" in about a second, and every
 * later creator, the operator included, got "capacity is full" until someone
 * edited workflows.json by hand.
 *
 * What must hold:
 *   - one client gets a bounded number of new hosted workflows and checks per
 *     window, answered 429 with Retry-After, while other creators still host;
 *   - one network (IPv4 /24, IPv6 /48) is bounded too, so a party holding
 *     many addresses in one block cannot use up the server-wide allowance;
 *   - the global cap counts recent records only, and once it is used a
 *     network that has not hosted in the window still gets in, from a
 *     reserve: a flood spread over several networks (the verifier's 14
 *     addresses in 7 /24s) does not stop every other network from hosting,
 *     and no number of networks takes more than the allowance plus the
 *     reserve in a window (the second verifier's 1,000 networks did);
 *   - a flood writes a few operator log lines, not one per workflow;
 *   - nothing is ever full for good: there is no ceiling on stored
 *     workflows. workflows.json keeps the newest; older ones move to
 *     archive/ and stay live. Only a disk under its free-space floor pauses
 *     new hosting, until there is room;
 *   - nothing is deleted: every hosted workflow stays live and reloads;
 *   - behind the reverse proxy the client is the proxy's rightmost
 *     X-Forwarded-For entry (a port in it is ignored); a directly connected
 *     client cannot pick its identity with that header; IPv6 clients are
 *     grouped by /64.
 * Offline: NanoGPT catalogs come from the fixture stand-in.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nanoGptMock, WORKED_GRAPH } from "./fixtures/near-fake-chain.mjs";
import { createHostedWorkflows, creatorClientKey, creatorNetworkKey } from "../src/hosted-workflows.mjs";
import { serveHttp } from "../src/http.mjs";

let nano;
before(async () => { nano = nanoGptMock(); await nano.listen(); });
after(async () => { await nano.close(); });

const rig = (extra = {}) => createHostedWorkflows({ dir: mkdtempSync(join(tmpdir(), "hosted-ingress-")), publicBase: "https://near.example",
  merchant: "merchant.near", network: "mainnet", usdc: { enabled: true }, baseUrl: nano.url, ...extra });
const submission = (name) => ({ name, description: "Supply an idea; receive a finished poster.", graph: WORKED_GRAPH });

async function serve(creators) {
  const server = await serveHttp({ host: "127.0.0.1", port: 0, name: "test", version: "test", publicBase: "https://near.example",
    listTools: () => [], callTool: async () => ({}), creators, nearHealth: { merchant: "merchant.near", network: "mainnet" },
    usdc: { enabled: true }, log: () => {} });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch(base + path, { method: "POST",
    headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { post, close: () => new Promise((r) => server.close(r)) };
}

test("one client flooding /creators/workflows is throttled; other creators keep hosting (the audit's 250-filler flood)", { timeout: 120_000 }, async () => {
  const creators = rig(); // production defaults
  const { post, close } = await serve(creators);
  try {
    const statuses = [];
    let retryAfter = null;
    for (let i = 0; i < 250; i++) {
      // The proxy appends the attacker's address; the attacker's own XFF value is to its left.
      const r = await post("/creators/workflows", submission(`filler ${i}`), { "X-Forwarded-For": `10.9.9.${i % 250}, 198.51.100.7` });
      statuses.push(r.status);
      if (r.status === 429) { retryAfter = r.headers.get("retry-after"); await r.arrayBuffer(); break; }
      await r.arrayBuffer();
    }
    const accepted = statuses.filter((s) => s === 201).length;
    assert.ok(accepted >= 5 && accepted <= 25, `one client hosted ${accepted}`);
    assert.equal(statuses.at(-1), 429);
    assert.ok(Number(retryAfter) > 0, "429 says when to come back");
    // An honest creator elsewhere is unaffected.
    const honest = await post("/creators/workflows", submission("Idea into a poster"), { "X-Forwarded-For": "203.0.113.20" });
    assert.equal(honest.status, 201, await honest.clone().text());
    // The flooder's checks are bounded too, but separately from hosting.
    const check = await post("/creators/check", submission("one more"), { "X-Forwarded-For": "198.51.100.7" });
    assert.equal(check.status, 200);
  } finally { await close(); }
});

test("the global cap counts recent records only and is shared out: the flooding network waits a window, others still host, nothing is deleted", async () => {
  let clock = Date.parse("2026-12-14T00:00:00Z");
  const now = () => clock;
  const creators = rig({ maxWorkflows: 3, capacityWindowMs: 24 * 3600_000, now });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await creators.submit(submission(`flood ${i}`), { client: `198.51.100.${i}` })).id);
  // The flooding network has had its share of the used-up allowance.
  await assert.rejects(creators.submit(submission("flood 3"), { client: "198.51.100.3" }), (e) => {
    assert.match(e.message, /capacity/); assert.equal(e.status, 503); assert.ok(e.retryAfterS > 0); return true;
  });
  // Another network has not: before, it was refused too, until the window moved on.
  const honest = await creators.submit(submission("honest"), { client: "203.0.113.20" });
  assert.equal(honest.status, "live");
  clock += 24 * 3600_000 + 1;
  assert.equal((await creators.submit(submission("flood 3"), { client: "198.51.100.3" })).status, "live", "the next window has room again");
  for (const id of ids) assert.equal(creators.publicView(id).status, "live", "older workflows stay hosted");
  // A restart keeps every record, and the window is rebuilt from the stored createdAt.
  const restarted = rig({ dir: creators.dir, maxWorkflows: 3, capacityWindowMs: 24 * 3600_000, now });
  assert.equal(restarted.all().length, 5);
  const stored = JSON.parse(readFileSync(join(creators.dir, "workflows.json"), "utf8"));
  assert.equal(stored.v, 1);
  assert.doesNotMatch(JSON.stringify(stored), /198\.51\.100|203\.0\.113/, "no client address is stored");
});

test("a client's hosting allowance refills after its window; dedup never spends it", async () => {
  let clock = Date.parse("2026-12-14T00:00:00Z");
  const creators = rig({ maxPerClient: 2, clientWindowMs: 3600_000, now: () => clock });
  const first = await creators.submit(submission("a"), { client: "198.51.100.7" });
  await creators.submit(submission("b"), { client: "198.51.100.7" });
  assert.equal((await creators.submit(submission("a"), { client: "198.51.100.7" })).id, first.id, "a resubmission is not a new record");
  await assert.rejects(creators.submit(submission("c"), { client: "198.51.100.7" }), (e) => { assert.equal(e.status, 429); return true; });
  clock += 3600_000 + 1;
  assert.equal((await creators.submit(submission("c"), { client: "198.51.100.7" })).status, "live");
});

test("checks are rate limited per client", async () => {
  const creators = rig({ maxChecksPerClient: 3 });
  for (let i = 0; i < 3; i++) await creators.check(submission(`c${i}`), { client: "198.51.100.7" });
  await assert.rejects(creators.check(submission("c4"), { client: "198.51.100.7" }), (e) => { assert.equal(e.status, 429); return true; });
  await creators.check(submission("c5"), { client: "203.0.113.20" });
});

test("there is no ceiling to fill: older workflows move to archive/ and stay live, through restarts", async () => {
  let clock = Date.parse("2026-12-14T00:00:00Z");
  const lines = [];
  const opts = { maxWorkflows: 3, stateFileWorkflows: 3, capacityWindowMs: 3600_000, now: () => clock, log: (l) => lines.push(l) };
  const creators = rig(opts);
  const ids = [];
  // Four windows of floods from fresh networks: before, the fourth window met a permanent "full".
  for (let day = 0; day < 4; day++) {
    for (let i = 0; i < 3; i++) ids.push((await creators.submit(submission(`flood ${day}.${i}`), { client: `198.51.${day}.${i}` })).id);
    clock += 3600_000 + 1;
  }
  const honest = await creators.submit(submission("honest"), { client: "203.0.113.20" });
  assert.equal(honest.status, "live");
  const state = JSON.parse(readFileSync(join(creators.dir, "workflows.json"), "utf8"));
  assert.equal(Object.keys(state.workflows).length, 3, "workflows.json keeps the newest");
  assert.equal(state.v, 1);
  assert.ok(lines.some((l) => /moved 1 older workflow from workflows.json to archive\/ \(still live\)/.test(l)), lines.join("\n"));
  for (const id of ids) assert.equal(creators.publicView(id).status, "live", "an archived workflow is still served");
  assert.equal(creators.listTools(ids[0]).length, 2);
  // A resubmission of an archived workflow is the same record, not a new one.
  assert.equal((await creators.submit(submission("flood 0.0"), { client: "198.51.0.0" })).id, ids[0]);
  const restarted = rig({ ...opts, dir: creators.dir });
  assert.equal(restarted.all().length, 13);
  assert.equal(restarted.publicView(ids[0]).status, "live");
  assert.doesNotMatch(readFileSync(join(creators.dir, "archive", `${ids[0]}.json`), "utf8"), /198\.51\.|203\.0\.113/, "no client address is stored");
});

test("new hosting pauses while the store's disk is under its free-space floor, and resumes when there is room", async () => {
  let free = 100 * 1024 * 1024;
  const lines = [];
  const creators = rig({ minFreeBytes: 512 * 1024 * 1024, freeBytes: () => free, log: (l) => lines.push(l) });
  await assert.rejects(creators.submit(submission("low disk"), { client: "203.0.113.20" }), (e) => {
    assert.equal(e.status, 503); assert.match(e.message, /capacity/); return true;
  });
  assert.ok(lines.some((l) => /100 MiB free on the store's disk, under the 512 MiB floor/.test(l)), lines.join("\n"));
  free = 2 * 1024 * 1024 * 1024;
  assert.equal((await creators.submit(submission("low disk"), { client: "203.0.113.20" })).status, "live");
});

test("one network is bounded: many addresses in one IPv4 /24 or IPv6 /48 cannot use up the server-wide allowance", async () => {
  const creators = rig({ maxPerNetwork: 4 });
  const { post, close } = await serve(creators);
  try {
    for (const [label, addr] of [["IPv4 /24", (i) => `198.51.100.${i + 1}`], ["IPv6 /48", (i) => `2001:db8:77:${(i + 1).toString(16)}::1`]]) {
      const statuses = [];
      for (let i = 0; i < 13; i++) {
        const r = await post("/creators/workflows", submission(`${label} filler ${i}`), { "X-Forwarded-For": addr(i) });
        statuses.push(r.status); await r.arrayBuffer();
      }
      assert.equal(statuses.filter((s) => s === 201).length, 4, `${label}: ${statuses}`);
      assert.ok(statuses.slice(4).every((s) => s === 429), `${label}: ${statuses}`);
    }
    const honest = await post("/creators/workflows", submission("Idea into a poster"), { "X-Forwarded-For": "203.0.113.20" });
    assert.equal(honest.status, 201, await honest.clone().text());
  } finally { await close(); }
});

test("a flood spread over several networks cannot use up the server-wide allowance for everyone else (production limits, over HTTP)", { timeout: 120_000 }, async () => {
  // The verifier's case: 14 addresses in 7 /24s, 20 each, filled the 250 a day,
  // and every other creator got 503 for the rest of the day, every day it was repeated.
  const creators = rig(); // production defaults
  const { post, close } = await serve(creators);
  try {
    const statuses = {};
    for (let i = 0; i < 14; i++) {
      for (let k = 0; k < 20; k++) {
        const r = await post("/creators/workflows", submission(`filler ${i}.${k}`), { "X-Forwarded-For": `203.1.${Math.floor(i / 2) + 10}.${(i % 2) + 1}` });
        statuses[r.status] = (statuses[r.status] || 0) + 1; await r.arrayBuffer();
      }
    }
    assert.ok(statuses[503] > 0, `the flooding networks are refused once they have had their share: ${JSON.stringify(statuses)}`);
    assert.ok(statuses[201] <= 300, `the overshoot past 250 is bounded: ${JSON.stringify(statuses)}`);
    for (const addr of ["192.0.2.10", "2001:db8:abcd:1::7"]) {
      const honest = await post("/creators/workflows", submission(`honest from ${addr}`), { "X-Forwarded-For": addr });
      assert.equal(honest.status, 201, await honest.clone().text());
    }
    // A fresh address in the last flooding network: under its client and network limits, over its share.
    const again = await post("/creators/workflows", submission("filler again"), { "X-Forwarded-For": "203.1.16.9" });
    assert.equal(again.status, 503);
    assert.ok(Number(again.headers.get("retry-after")) > 0);
    assert.match((await again.json()).error, /had its share/);
  } finally { await close(); }
});

test("past the allowance a network new to the window gets one from the reserve, while the reserve lasts", async () => {
  const creators = rig({ maxWorkflows: 4, reserveWorkflows: 20, minNetworkShare: 1 });
  const hosted = {};
  for (let n = 0; n < 10; n++) {
    for (let k = 0; k < 3; k++) {
      try { await creators.submit(submission(`net ${n} try ${k}`), { client: `198.51.${n}.${k + 1}` }); hosted[n] = (hosted[n] || 0) + 1; }
      catch (e) { assert.equal(e.status, 503, e.message); assert.match(e.message, /had its share/); }
    }
  }
  for (let n = 0; n < 10; n++) assert.ok(hosted[n] >= 1, `network ${n} hosted ${hosted[n] || 0}: ${JSON.stringify(hosted)}`);
  assert.equal((await creators.submit(submission("honest"), { client: "203.0.113.20" })).status, "live");
  await assert.rejects(creators.submit(submission("honest twice"), { client: "203.0.113.21" }), (e) => { assert.equal(e.status, 503); return true; });
});

// The second verifier's case: once the share-out had no ceiling, 1,000 networks (one /24 or /48
// each) added 1,000 records the same day on top of the 250, and storage grew with them.
test("however many networks flood, a window never takes more than the allowance plus the reserve; it frees as the window moves", async () => {
  let clock = Date.parse("2026-12-14T00:00:00Z");
  const creators = rig({ maxWorkflows: 4, reserveWorkflows: 3, minNetworkShare: 1, now: () => clock });
  for (let k = 0; k < 4; k++) await creators.submit(submission(`fill ${k}`), { client: `198.51.0.${k + 1}` });
  let accepted = 0, refused = 0, lastRefusal = null;
  for (let n = 1; n <= 60; n++) {
    const client = creatorClientKey({ remoteAddress: "127.0.0.1", forwardedFor: n % 2 ? `198.51.${n}.1` : `2001:db8:${n.toString(16)}::1` });
    try { await creators.submit(submission(`net ${n}`), { client }); accepted++; }
    catch (e) { assert.equal(e.status, 503, e.message); refused++; lastRefusal = e; }
  }
  assert.equal(accepted, 3, "the reserve, one per network");
  assert.equal(refused, 57);
  assert.match(lastRefusal.message, /capacity is full for now\. Please try again in/);
  assert.ok(lastRefusal.retryAfterS > 0 && lastRefusal.retryAfterS <= 24 * 3600, String(lastRefusal.retryAfterS));
  assert.equal(creators.all().length, 7, "the allowance and the reserve, no more");
  // An honest network new to the window waits too, until the window moves on.
  await assert.rejects(creators.submit(submission("honest"), { client: "203.0.113.20" }), (e) => { assert.equal(e.status, 503); return true; });
  clock += 24 * 3600_000 + 1;
  assert.equal((await creators.submit(submission("honest"), { client: "203.0.113.20" })).status, "live");
});

test("a flood writes one operator line of each kind per ten minutes, with the count, not one per workflow", async () => {
  let clock = Date.parse("2026-12-14T00:00:00Z");
  const lines = [];
  const creators = rig({ maxWorkflows: 2, reserveWorkflows: 6, stateFileWorkflows: 2, now: () => clock, log: (l) => lines.push(l) });
  const count = (re) => lines.filter((l) => re.test(l)).length;
  for (let k = 0; k < 2; k++) await creators.submit(submission(`fill ${k}`), { client: `198.51.0.${k + 1}` });
  // Over the allowance: the flooding network is refused, networks new to the window take the reserve.
  for (let k = 0; k < 5; k++) await assert.rejects(creators.submit(submission(`again ${k}`), { client: "198.51.0.9" }), (e) => e.status === 503);
  for (let n = 1; n <= 3; n++) await creators.submit(submission(`new ${n}`), { client: `203.0.${n}.1` });
  assert.equal(count(/refused 1 new workflow since the last such line/), 1, lines.join("\n"));
  assert.equal(count(/moved 1 older workflow from workflows.json to archive\/ \(still live\)/), 1, lines.join("\n"));
  assert.equal(lines.length, 2, lines.join("\n"));
  clock += 10 * 60_000;
  await assert.rejects(creators.submit(submission("again 5"), { client: "198.51.0.9" }), (e) => e.status === 503);
  await creators.submit(submission("new 4"), { client: "203.0.4.1" });
  assert.equal(count(/refused 5 new workflows since the last such line/), 1, lines.join("\n"));
  assert.equal(count(/moved 3 older workflows from workflows.json/), 1, lines.join("\n"));
});

test("client identity: the proxy's rightmost X-Forwarded-For hop when the peer is loopback, the socket otherwise; IPv6 by /64", () => {
  assert.equal(creatorClientKey({ remoteAddress: "127.0.0.1", forwardedFor: "10.0.0.1, 198.51.100.7" }), "198.51.100.7");
  assert.equal(creatorClientKey({ remoteAddress: "::1", forwardedFor: "198.51.100.7" }), "198.51.100.7");
  assert.equal(creatorClientKey({ remoteAddress: "::ffff:127.0.0.1", forwardedFor: "198.51.100.7" }), "198.51.100.7");
  assert.equal(creatorClientKey({ remoteAddress: "127.0.0.1" }), "127.0.0.1");
  // A remote peer cannot choose its identity with a header.
  assert.equal(creatorClientKey({ remoteAddress: "198.51.100.9", forwardedFor: "203.0.113.1" }), "198.51.100.9");
  assert.equal(creatorClientKey({ remoteAddress: "::ffff:198.51.100.9" }), "198.51.100.9");
  assert.equal(creatorClientKey({ remoteAddress: "2001:db8:1:2:aaaa::1" }), creatorClientKey({ remoteAddress: "2001:db8:1:2:bbbb::2" }));
  assert.notEqual(creatorClientKey({ remoteAddress: "2001:db8:1:2::1" }), creatorClientKey({ remoteAddress: "2001:db8:1:3::1" }));
  assert.equal(creatorClientKey({ remoteAddress: "127.0.0.1", forwardedFor: "2001:db8:1:2::5" }), creatorClientKey({ remoteAddress: "2001:db8:1:2::9" }));
  assert.equal(creatorClientKey({ remoteAddress: "127.0.0.1", forwardedFor: "not an address" }), "127.0.0.1");
  // A port some proxies write is not part of the client: before, every such client shared the loopback bucket.
  assert.equal(creatorClientKey({ remoteAddress: "127.0.0.1", forwardedFor: "198.51.100.205:4444" }), "198.51.100.205");
  assert.equal(creatorClientKey({ remoteAddress: "127.0.0.1", forwardedFor: "10.0.0.1, [2001:db8:1:2::5]:443" }), creatorClientKey({ remoteAddress: "2001:db8:1:2::9" }));
  assert.equal(creatorNetworkKey("198.51.100.205"), "198.51.100.0/24");
  assert.equal(creatorNetworkKey(creatorClientKey({ remoteAddress: "2001:db8:1:2::5" })), creatorNetworkKey(creatorClientKey({ remoteAddress: "2001:db8:1:ffff::5" })));
  assert.notEqual(creatorNetworkKey(creatorClientKey({ remoteAddress: "2001:db8:1:2::5" })), creatorNetworkKey(creatorClientKey({ remoteAddress: "2001:db8:2:2::5" })));
});
