import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { serveHttp } from "../src/http.mjs";
import { NANOODLE_BRAND, PRODUCT_BAR, IDENTITY } from "../src/brand.mjs";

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
  // Matches product-bar.css in the v1.2.0 kit. Update with the other consumers.
  assert.equal(digest(await css.arrayBuffer()), "010e600ce3baa0655d0a89193cc07c63e8c15bbc99d0be4d4f14d019f2927dcd");
  const icon = await get("/favicon.png");
  assert.equal(digest(await icon.arrayBuffer()), digest(await (await get(IDENTITY + "/connector.png")).arrayBuffer()));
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

test("each product uses its own local illustration and social preview", async t => {
  const pages = [
    {origin:nano, config:{gate:{}}, art:"agent", image:"nano-social", heading:"with Nano."},
    {origin:near, config:{nearGate:{},usdc:{enabled:true}}, art:"agent-browser", image:"near-pay-social", heading:"with NEAR or USDC."},
    {origin:near, config:{nearGate:{},usdc:{enabled:true},creators:{}}, path:"/creators", art:"publish", image:"creators-social", heading:"Share a link."},
  ];
  const images = new Set();
  for (const {origin,config,path="/",art,image,heading} of pages) {
    const get = await serve(t, {publicBase:origin, ...config});
    const html = await (await get(path)).text();
    const tag = key => html.match(new RegExp('<meta (?:name|property)="'+key+'" content="([^"]+)"'))?.[1];
    assert.equal(tag("og:url"),origin+path);
    assert.equal(tag("og:image"),origin+IDENTITY+"/"+image+".jpg");
    assert.equal(tag("twitter:image"),tag("og:image"));
    assert.ok(tag("og:image:alt")?.length>25);
    assert.equal(tag("twitter:image:alt"),tag("og:image:alt"));
    assert.equal(tag("twitter:title"),tag("og:title"));
    assert.ok(html.includes('<span>'+heading+'</span>'));
    assert.ok(html.includes('class="route-art" src="'+IDENTITY+'/'+art+'.svg"'));
    assert.ok(html.includes('src="'+IDENTITY+'/connector.png" alt=""'));
    const svg = await get(IDENTITY+'/'+art+'.svg');
    assert.equal(svg.headers.get("content-type"),"image/svg+xml");
    assert.match(await svg.text(),/^<svg [^>]+width="\d+" height="\d+"/);
    const jpeg = await get(new URL(tag("og:image")).pathname);
    assert.equal(jpeg.headers.get("content-type"),"image/jpeg");
    const bytes = Buffer.from(await jpeg.arrayBuffer());
    assert.equal(bytes.readUInt16BE(0),0xffd8);
    images.add(createHash("sha256").update(bytes).digest("hex"));
  }
  assert.equal(images.size,pages.length);
});

test("older bookmarks work and payment cards respect the enabled networks", async t => {
  const get = await serve(t,{publicBase:near,nearGate:{},creators:{},nearHealth:{network:"mainnet"}});
  for (const path of ["/","/creators"]) {
    const html = await (await get(path)).text();
    assert.doesNotMatch(html,/NEAR or USDC|near-pay-social/);
  }
  assert.ok((await (await get("/")).text()).includes('property="og:image" content="'+near+'/og.jpg"'));
  const old = await get("/brand/nanoodle-v1.1.0/product-bar.css");
  assert.equal(createHash("sha256").update(Buffer.from(await old.arrayBuffer())).digest("hex"),
    "7f244a2390fd30a76fa8f4ad31584b315fb88e184b85ca170d579432bd530a6e");
  const paths = new Set();
  for (const icon of ["type-text","type-image","type-audio","type-video","type-model3d","llm"]) {
    const path = IDENTITY+"/"+icon+".svg";
    const svg = await get(path);
    assert.equal(svg.headers.get("content-type"),"image/svg+xml");
    const body = await svg.text();
    assert.match(body,/viewBox="0 0 24 24"/);
    paths.add(body.match(/<path d="([^"]+)"/)[1]);
  }
  assert.equal(paths.size,6);
});
