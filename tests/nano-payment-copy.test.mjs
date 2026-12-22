/** Synthetic quotes and local HTTP only. No live invoices, signing or payments. */
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRailRouter } from "../src/rail-router.mjs";
import { createChargeGate } from "../src/gate.mjs";
import { serveHttp } from "../src/http.mjs";
import { checkoutPrice } from "../src/sale/price.mjs";
import { qrDecode, svgToMatrix } from "./qr-decode.mjs";

const address = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
const originalId = "pay_synthetic";
const tool = { name: "poster", description: "Make a poster", inputSchema: { type: "object", properties: {} } };
const text = r => r.content.map(c => c.text || "").join("\n");
function router(usdc = true) {
  const calls = [];
  const rail = name => ({
    listTools: () => [tool],
    callTool: async params => { calls.push({ name, params }); return { content: [] }; },
  });
  return {
    calls,
    value: createRailRouter({ nano: rail("nano"), near: {
      ...rail("near"), nearOnly: new Set(), assets: new Set(usdc ? ["near", "usdc"] : ["near"]), sells: () => true,
    } }),
  };
}

test("Nano-selected stray transaction fields explain how to retry in Nano without another transfer", async () => {
  const r = router();
  const result = await r.value.callTool({ name: "poster", arguments: {
    _pay_with: "nano", _payment_tx: "synthetic-tx", _payment_sender: "synthetic.near",
  } });
  assert.equal(result.isError, true);
  assert.match(text(result), /Nano \(XNO\)/);
  assert.match(text(result), /remove.*_payment_tx.*_payment_sender/i);
  assert.doesNotMatch(text(result), /send the transfer|ask for one with|request a NEAR quote/i);
  assert.match(text(result), /original _payment_id/);
  assert.deepEqual(r.calls, []);
});

test("a Nano payment id with a conflicting asset retains the original payment on retry", async () => {
  const r = router();
  const result = await r.value.callTool({ name: "poster", arguments: { _payment_id: originalId, _pay_with: "usdc" } });
  assert.equal(result.isError, true);
  assert.match(text(result), /Nano \(XNO\)/);
  assert.match(text(result), /keep the same _payment_id/i);
  assert.match(text(result), /remove.*_pay_with.*_payment_tx.*_payment_sender/i);
  assert.doesNotMatch(text(result), /send.*(?:USDC|NEAR)|fresh quote|new payment/i);
  assert.deepEqual(r.calls, []);
});

test("disabled USDC never instructs an existing Nano payer to replace it with a NEAR quote", async () => {
  const r = router(false);
  const result = await r.value.callTool({ name: "poster", arguments: { _payment_id: originalId, _pay_with: "usdc" } });
  assert.equal(result.isError, true);
  assert.match(text(result), /Nano \(XNO\).*keep the same _payment_id/i);
  assert.doesNotMatch(text(result), /USDC|\bNEAR\b/);
  assert.doesNotMatch(text(result), /request a NEAR quote instead/i);
  assert.deepEqual(r.calls, []);
});

test("valid Nano and NEAR USDC calls keep their existing routing and advertised assets", async () => {
  const r = router();
  const nano = { name: "poster", arguments: { _pay_with: "nano", _payment_id: originalId } };
  const usdc = { name: "poster", arguments: { _pay_with: "usdc" } };
  await r.value.callTool(nano); await r.value.callTool(usdc);
  assert.equal(r.calls[0].name, "nano");
  assert.equal(r.calls[0].params.arguments._payment_id, originalId);
  assert.equal(r.calls[0].params.arguments._pay_with, undefined);
  assert.equal(r.calls[1].name, "near");
  assert.equal(r.calls[1].params.arguments._pay_with, "usdc");
  const schema = r.value.listTools()[0].inputSchema.properties._pay_with;
  assert.match(schema.description, /Circle-issued USDC on NEAR/);
  assert.deepEqual(schema.enum, ["nano", "near", "usdc"]);
});

test("checkout shows model cost, fee and change using the terms stored with the quote", async t => {
  const quote = { tool: "run_noodle", status: "pending", expiresAt: new Date(Date.now() + 60000).toISOString() };
  const amountRaw = "1944000010000000000000000000000";
  const uri = `nano:${address}?amount=${amountRaw}`;
  const server = await serveHttp({ host: "127.0.0.1", port: 0, name: "copy-fixture", version: "0",
    publicBase: "http://fixture.invalid", gate: { quote: (id, opts) => ({ ...quote, id, amountRaw, uri, address,
      amountXno: "1.94400001", usd: 0.972000005,
      checkout: opts?.checkout && checkoutPrice({ terms: "exact-1", estimatedCostUsd: "0.81", depositUsd: "0.972" }) }) },
    nearGate: { quote: (id, opts) => ({ ...quote, id, network: "testnet", amountNear: "0.5",
      checkout: opts?.checkout && checkoutPrice({ estimatedCostUsd: "0.81", depositUsd: "1.22" }) }) },
    listTools: () => [], callTool: async () => { throw Error("no execution"); }, log: () => {},
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/pay/`;
  const nano = await (await fetch(base + originalId)).text();
  assert.equal(qrDecode(svgToMatrix(nano.match(/<svg[\s\S]*?<\/svg>/)[0])), uri);
  assert.match(nano, /Maximum charge \$0\.972/);
  assert.match(nano, /only the model cost of the steps that ran, with no fee, also when no finished output comes back/);
  const near = await (await fetch(base + "nq_synthetic")).text();
  assert.match(near, /Estimated charge \$0\.972/);
  assert.match(near, /deposit caps the charge at \$1\.22.*\$0\.248 back/);
  for (const html of [nano, near]) assert.match(html, /Models \$0\.81 \+ 20% service fee \(\$0\.162\)/);
  assert.equal(checkoutPrice({}), null);
});

test("Nano QR, waiting, expiry, paid, refund and polling copy stay on Nano while USDC names its own asset", async t => {
  const quote = {
    id: originalId, tool: "poster", status: "pending", amountRaw: "50000000000000000000000000000",
    amountXno: "0.05", usd: 0.05, address, expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  quote.uri = `nano:${address}?amount=${quote.amountRaw}`;
  const usdcQuote = { id: "nq_synthetic_usdc", tool: "poster", status: "pending", asset: "USDC", amount: "0.05",
    tokenContract: "circle-usdc.testnet", network: "testnet", expiresAt: quote.expiresAt };
  const nearQuote = { id: "nq_synthetic_near", tool: "poster", status: "pending", amountNear: "0.05",
    amountYocto: "50000000000000000000000", network: "testnet", expiresAt: quote.expiresAt };
  const server = await serveHttp({ host: "127.0.0.1", port: 0, name: "copy-fixture", version: "0",
    publicBase: "http://fixture.invalid", gate: { quote: id => id === originalId ? quote : null },
    nearGate: { quote: id => [nearQuote, usdcQuote].find(q => q.id === id) || null }, usdc: { enabled: true },
    listTools: () => [tool], callTool: async () => { throw Error("tools must not run"); }, log: () => {},
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const html = await (await fetch(`${base}/pay/${originalId}`)).text();
  assert.match(html, /Pay 0.05 XNO/);
  assert.match(html, /scan with any Nano wallet/);
  assert.doesNotMatch(html, /USDC|\bNEAR\b/);
  assert.equal(qrDecode(svgToMatrix(html.match(/<svg[\s\S]*?<\/svg>/)[0])), quote.uri);
  const nearHtml = await (await fetch(`${base}/pay/${nearQuote.id}`)).text();
  assert.match(nearHtml, /Pay in NEAR/);
  assert.match(nearHtml, /one native transfer/);
  assert.doesNotMatch(nearHtml, /\b(?:USDC|XNO|Nano)\b/);
  const usdcHtml = await (await fetch(`${base}/pay/${usdcQuote.id}`)).text();
  assert.match(usdcHtml, /Pay in USDC/);
  assert.match(usdcHtml, /Circle-issued USDC/);
  assert.match(usdcHtml, /ft_transfer/);
  assert.match(usdcHtml, /Use the NEAR network/);
  assert.doesNotMatch(usdcHtml.replace("NEAR network", "network"), /\b(?:NEAR|XNO|Nano)\b/);
  for (const [q, statusPath] of [[quote, "x402"], [nearQuote, "near"], [usdcQuote, "near"]]) {
    const status = await fetch(`${base}/${statusPath}/status/${q.id}`);
    assert.equal(status.status, 200);
    const current = await status.json();
    assert.equal(current.status, "pending");
    if (q === nearQuote) assert.ok(!Object.hasOwn(current, "amountAtomic"));
    if (q === usdcQuote) { assert.equal(current.asset, "USDC"); assert.ok(!Object.hasOwn(current, "amountYocto")); }
  }
  quote.checkingPayment = true;
  const checkingPage = await (await fetch(`${base}/pay/${originalId}`)).text();
  assert.match(checkingPage, /id="pay-instructions" hidden/);
  const checkingStatus = await (await fetch(`${base}/x402/status/${originalId}`)).json();
  assert.equal(checkingStatus.status, "pending");
  assert.equal(checkingStatus.checkingPayment, true);
  assert.equal(checkingStatus.done, undefined);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  function page() {
    const elements = new Map(["paybox", "pay-instructions", "status", "expiry", "copy-note",
      "copy-address", "copy-amount", "quote-address", "quote-amount"].map(id => [id, { textContent: "", innerHTML: "" }]));
    for (const id of ["quote-address", "quote-amount"]) {
      elements.get(id).textContent = html.match(new RegExp('<code id="' + id + '">([^<]+)</code>'))[1];
    }
    const fetched = [], watched = []; let polls = 0;
    const context = vm.createContext({ document: { getElementById: id => elements.get(id) }, Date,
      setTimeout() {}, EventSource: class { constructor(url) { watched.push(url); } addEventListener() {} close() {} },
      fetch: async url => { fetched.push(url); return { json: async () => ({ status: ++polls === 1 ? "pending" : "refunded" }) }; },
    });
    for (const script of scripts) vm.runInContext(script, context);
    return { context, elements, fetched, watched };
  }
  const copy = page(), writes = [];
  const message = copy.elements.get("copy-note");
  assert.match(html, /<span id="copy-note" role="status">/);
  for (const [field, value] of [["address", quote.address], ["amount", quote.amountXno]]) {
    const button = copy.elements.get("copy-" + field);
    assert.equal(button.hidden, false);
    let finish;
    copy.context.navigator = { clipboard: { writeText: input => new Promise(resolve => {
      writes.push(input);
      finish = resolve;
    }) } };
    const operation = button.onclick();
    assert.equal(writes.at(-1), value);
    assert.equal(message.textContent, "", "do not claim success while waiting for the clipboard");
    finish();
    await operation;
    assert.equal(message.textContent.toLowerCase(), field + " copied.");
    copy.context.navigator.clipboard.writeText = async () => { throw Error("denied"); };
    await button.onclick();
    assert.match(message.textContent, new RegExp("Select the " + field + " below"));
    assert.equal(copy.elements.get("status").textContent, "", "copy feedback cannot replace payment status");
  }
  let release;
  copy.context.navigator.clipboard.writeText = () => new Promise(resolve => { release = resolve; });
  const slow = copy.elements.get("copy-amount").onclick();
  copy.context.navigator.clipboard.writeText = async () => {};
  await copy.elements.get("copy-address").onclick();
  release();
  await slow;
  assert.equal(message.textContent, "Address copied.", "the previous copy cannot replace the newest feedback");
  for (const status of ["paid", "consumed", "expired", "unknown", "refunded"]) {
    const p = page(); assert.equal(p.context.apply(status), true);
    const rendered = [...p.elements.values()].map(x => x.innerHTML + x.textContent).join(" ");
    assert.doesNotMatch(rendered, /USDC|\bNEAR\b/);
    assert.match(rendered, status === "refunded" ? /returned to your wallet/ : ["paid", "consumed"].includes(status) ? /Paid/ : /expired/);
    if (status === "paid" || status === "consumed") {
      assert.match(rendered, /Return to your agent for the result.*continue with this payment/);
    }
  }
  const recording = page();
  assert.equal(recording.context.apply("pending", true), false);
  assert.equal(recording.elements.get("pay-instructions").hidden, true);
  assert.equal(recording.elements.get("expiry").hidden, true);
  assert.match(recording.elements.get("status").textContent, /Recording your Nano transfer/);
  assert.equal(recording.context.apply("pending", true, true), false);
  assert.match(recording.elements.get("status").textContent, /Checking Nano payment history/);
  assert.equal(recording.context.apply("paid"), true);
  const p = page(); await p.context.poll();
  assert.deepEqual(p.watched, [`/x402/watch/${originalId}`]);
  assert.equal(p.fetched.length, 2);
  assert.ok(p.fetched.every(url => url === `/x402/status/${originalId}?wait=1`));
  assert.match(p.elements.get("paybox").innerHTML, /Payment refunded/);
});

test("real Nano gate quote, waiting and expiry MCP messages contain no NEAR or USDC instructions", async () => {
  let now = 1000;
  const gate = createChargeGate({ address, publicBase: "http://fixture.invalid", usd: 0.05, xnoUsd: 1,
    now: () => now, waitMs: 1, pollMs: 1, ops: {
      rpc: async q => q.action === "receivable" ? { blocks: {} } : { history: [] },
      transfer: async () => { throw Error("no transfers permitted"); }, pocket: async () => {},
    } });
  const wrapped = gate.wrapRegistry({ tools: [tool], listTools: () => [tool],
    callTool: async () => { throw Error("no workflows permitted"); } });
  const quote = await wrapped.callTool({ name: "poster", arguments: {} });
  assert.match(text(quote), /paid in Nano/);
  assert.match(quote.structuredContent.x402.uri, /^nano:/);
  const args = { _payment_id: quote.structuredContent.x402.paymentId };
  const pending = await wrapped.callTool({ name: "poster", arguments: args });
  assert.match(text(pending), /hasn't arrived yet/);
  now += 16 * 60 * 1000;
  const deadline = Date.now() + 1000;
  while (gate.quote(args._payment_id).status !== "expired") {
    assert.ok(Date.now() < deadline, "synthetic watcher must expire the quote");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const expired = await wrapped.callTool({ name: "poster", arguments: args });
  assert.match(text(expired), /expired unpaid/);
  for (const response of [quote, pending, expired]) assert.doesNotMatch(JSON.stringify(response), /USDC|\bNEAR\b/);
});

test("missing Nano and NEAR links share a private, asset-neutral recovery page", async t => {
  const empty = { quote: () => null };
  const server = await serveHttp({ host: "127.0.0.1", port: 0, name: "copy-fixture", version: "0",
    publicBase: "http://fixture.invalid", gate: empty, nearGate: empty, listTools: () => [tool],
    callTool: async () => { throw Error("tools must not run"); }, log: () => {} });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pages = [];
  for (const id of ["nq_not_available", "pay_not_available"]) {
    const response = await fetch(`${base}/pay/${id}`);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
    const html = await response.text();
    pages.push(html);
    assert.match(html, /Unknown or expired payment/);
    assert.match(html, /already paid.*receipt/);
    assert.match(html, /haven’t paid.*fresh quote/);
    assert.match(html, /class="pay-header"/);
    assert.match(html, /fonts\/fonts\.css/);
    assert.match(html, /tokens\/tokens\.css/);
    assert.doesNotMatch(html, /\b(?:NEAR|Nano|USDC|XNO)\b|<script|<form|<button|not_available/);
  }
  assert.equal(pages[0],pages[1]);
});
