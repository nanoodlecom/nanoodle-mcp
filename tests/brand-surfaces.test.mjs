import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { serveHttp } from "../src/http.mjs";
import { NANOODLE_BRAND, PRODUCT_BAR } from "../src/brand.mjs";

const hub = "https://mcp.nanoodle.com";
const nano = "https://nano.nanoodle.com";
const near = "https://near.nanoodle.com";

async function serve(t, props) {
  const server = await serveHttp({
    name: "nanoodle-mcp", host: "127.0.0.1", port: 0, version: "0.8.0",
    listTools: () => [], callTool: () => assert.fail("A landing page must not run a workflow"),
    log: () => {}, ...props,
  });
  t.after(() => server.close());
  return async (path, headers) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
    assert.equal(response.status, 200, path);
    return response;
  };
}

function assertBar(html, origin, current) {
  const nav = html.match(/<nav aria-label="Nanoodle">([\s\S]*?)<\/nav>/)?.[1];
  assert.ok(nav);
  const links = Array.from(nav.matchAll(/<a href="([^"]+)"([^>]*)>/g),
    ([, url, attrs]) => [new URL(url, origin).href, attrs.includes("aria-current")]);
  assert.deepEqual(links, [[hub + "/", false], [nano + "/", current === nano],
    [near + "/", current === near], ["https://nanoodle.com/", false]]);
  assert.ok(html.includes(`href="${PRODUCT_BAR}"`));
  assert.ok(html.includes('href="https://branding.nanoodle.com/"'));
  assert.ok(html.includes(`src="${NANOODLE_BRAND}/assets/wordmark-gradient.svg"`));
  assert.doesNotMatch(html, /noodle-bowl/);
}

test("Nano switcher keeps the hub link after the Nano edge rewrites connection instructions", async t => {
  const get = await serve(t, { gate: {}, publicBase: hub });
  const input = await (await get("/", { "X-Nanoodle-Surface": "nano" })).text();
  const html = input.replaceAll(hub, nano);
  assertBar(html, nano, nano);
  for (const binary of ["claude", "grok"]) {
    assert.ok(html.includes(`data-command="${binary} mcp add --transport http noodles ${nano}/mcp"`));
  }
  assert.ok(html.includes(`data-command="${nano}/mcp"`));
  assert.match(html, /id="connect-client"/);
  assert.match(html, /href="#connect"/);
});

test("NEAR and Creators share the network menu, mark and correct setup URL", async t => {
  const get = await serve(t, { publicBase: near, nearGate: {}, nearHealth: {network: "mainnet"},
    usdc: { enabled: true }, creators: {} });
  const html = await (await get("/")).text();
  assertBar(html, near, near);
  assertBar(await (await get("/creators")).text(), near, near);
  assert.ok(html.includes(`href="${nano}/">x402 on Nano`));
  assert.ok(html.includes(`claude mcp add --transport http nanoodle ${near}/mcp`));
  assert.match(html, /NEAR \+ USDC/);
  assert.doesNotMatch(html, /og:image:alt" content="[^"]*paid in Nano/);
  const css = await get(PRODUCT_BAR);
  assert.match(css.headers.get("content-type"), /^text\/css/);
  const digest = bytes => createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
  // Matches product-bar.css in the v1.1.0 kit. Update with the other consumers.
  assert.equal(digest(await css.arrayBuffer()), "7f244a2390fd30a76fa8f4ad31584b315fb88e184b85ca170d579432bd530a6e");
  const icon = await get("/favicon.png");
  assert.equal(digest(await icon.arrayBuffer()), digest(await (await get(NANOODLE_BRAND + "/assets/connector.png")).arrayBuffer()));
});

test("Network naming respects availability and self-hosted connection commands stay local", async t => {
  const disabled = await serve(t, { publicBase: near, nearGate: {}, nearHealth: {network: "testnet"} });
  const html = await (await disabled("/")).text();
  assert.doesNotMatch(html, /NEAR \+ USDC/);
  assert.match(html, /Connect with NEAR</);
  const custom = await serve(t, { publicBase: "https://custom.example", name: "Studio" });
  const local = await (await custom("/")).text();
  assert.doesNotMatch(local, /class="nano-bar"|Pay in Nano/);
  assert.ok(local.includes('data-command="https://custom.example/mcp"'));
  const preview = await serve(t, { publicBase: "https://nanusd.nanoodle.com", nanusdSite: true });
  const draft = await (await preview("/")).text();
  assertBar(draft, near, null);
  assert.match(draft, /in preparation/);
});
