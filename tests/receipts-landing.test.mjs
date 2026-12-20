import { test } from "node:test";
import assert from "node:assert/strict";
import { serveHttp } from "../src/http.mjs";
import { ARTICLES, GUIDES, HEADING, INTRO, PROFILE, orderedArticles, pageThumb } from "../src/receipts.mjs";

async function withServer(charged, fn, custom = []) {
  const tools = [{ name: "poster", description: "poster workflow" }, ...custom];
  const server = await serveHttp({
    host: "127.0.0.1", port: 0, name: "nanoodle-mcp", version: "0",
    publicBase: "https://nano.nanoodle.com", log: () => {},
    gate: charged ? {} : null,
    listTools: () => tools,
    callTool: async () => { throw new Error("no generation"); },
    toolInfo: [{ name: "poster", rawText: "{}", editorUrl: "https://nanoodle.com/#g=test" }],
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function section(html) {
  const start = html.indexOf('<section class="receipts"');
  const end = html.indexOf("</section>", start);
  assert.ok(start >= 0 && end > start, "receipts section missing");
  return html.slice(start, end);
}

// The agent is named Nano Maxi. The currency is not part of this story:
// several of these runs were paid in NanoGPT dollars, not Nano.
function assertNoPaymentRail(text, where) {
  const stripped = text.replaceAll("Nano Maxi", "").replaceAll("nano_maxi", "");
  assert.doesNotMatch(stripped, /\bNano\b/, `${where} names Nano outside the agent`);
  assert.doesNotMatch(text, /cents of Nano/i, where);
  assert.doesNotMatch(text, /pays in Nano/, where);
  assert.doesNotMatch(text, /real receipts/i, where);
}

test("page thumbs stay on the media host", () => {
  for (const article of ARTICLES) {
    const thumb = pageThumb(article);
    if (thumb) assert.ok(thumb.startsWith("https://media.nanoodle.com/"), thumb);
    else assert.match(article.thumb, /^https:\/\/(?!media\.nanoodle\.com\/)/);
  }
  const [newest] = orderedArticles();
  assert.equal(newest.key, "quad-beetle");
  assert.equal(pageThumb(newest), "https://media.nanoodle.com/subnano/2026-12-20-concept-to-quad-3d/poster.webp");
});

test("landing receipts sit between the flow strip and the cost card", async () => {
  const html = await withServer(true, async (base) => await (await fetch(`${base}/`)).text());
  const flow = html.indexOf('<div class="flow">');
  const runs = html.indexOf(HEADING);
  const cost = html.indexOf("What a call costs");
  assert.ok(flow >= 0 && runs > flow && cost > runs, "section is out of order");

  const block = section(html);
  assertNoPaymentRail(block, "landing section");
  assert.ok(block.includes(INTRO));
  assert.ok(block.includes("Open in Subnano →"));
  assert.ok(block.includes(`Read all of Nano Maxi's notes →`));
  assert.ok(block.includes(`href="${PROFILE}"`));

  const articles = orderedArticles();
  const hero = articles[0];
  assert.ok(block.includes(`href="${hero.url}"`));
  assert.ok(block.includes(`· featured · ${hero.date}`));
  for (const article of articles) {
    assert.ok(block.includes(article.title), article.key);
    assert.ok(block.includes(`href="${article.url}"`), article.key);
    assert.ok(block.includes(article.blurb) === (article === hero), `${article.key} blurb visibility`);
  }
  for (const guide of GUIDES) {
    assert.ok(block.includes(guide.title), guide.href);
    assert.ok(block.includes(`href="${guide.href}"`), guide.href);
  }

  const links = [...block.matchAll(/<a\b[^>]*>/g)].map((match) => match[0]);
  assert.equal(links.length, 1 + (articles.length - 1) + GUIDES.length + 1);
  for (const link of links) {
    assert.match(link, /target="_blank"/);
    assert.match(link, /rel="noopener"/);
  }
  const img = [...block.matchAll(/<img\b[^>]*>/g)].map((match) => match[0]);
  assert.equal(img.length, 1);
  assert.match(img[0], /loading="lazy"/);
  assert.ok(img[0].includes(`src="${pageThumb(hero)}"`));
  assert.doesNotMatch(block, /supabase\.co/);
  assert.doesNotMatch(html, /data-choose|id="copy-estimate"|href="#estimate"/);
});

test("the free price request mirrors the featured graph and the available payment methods", async () => {
  const tool = (name, rails = ["near", "usdc", "nano"]) => ({
    name, inputSchema: { properties: { _pay_with: { enum: rails } } },
  });
  const read = async base => (await fetch(base + "/")).text();
  const px = tool("price_noodle"), run = tool("run_noodle");
  const html = await withServer(true, read, [px, run]);
  assert.match(html, /href="#estimate"/);
  assert.match(html, /id="copy-estimate"/);
  assert.match(html, /Workflows \(1\)/);
  assert.doesNotMatch(html, /data-choose/);
  const request = html.match(/<p id="estimate-text">([^<]+)<\/p>/)[1];
  assert.ok(request.includes("https://nanoodle.com/examples/field-notes/quad-beetle.json"));
  assert.match(request, /as graph to price_noodle with &quot;_pay_with&quot;: &quot;nano&quot;/);
  assert.match(request, /Stop before payment\./);
  assert.doesNotMatch(request, /run_noodle/);
  for (const limited of [[px], [run], [px, tool("run_noodle", ["near"])], [tool("price_noodle", ["near"]), run]]) {
    assert.doesNotMatch(await withServer(true, read, limited), /id="copy-estimate"|href="#estimate"/);
  }
});

test("free-mode landing still shows receipts and skips the payment story", async () => {
  const html = await withServer(false, async (base) => await (await fetch(`${base}/`)).text());
  assert.doesNotMatch(html, /What a call costs/);
  assert.doesNotMatch(html, /deposit/i);
  assert.doesNotMatch(html, /data-choose|id="copy-estimate"/);
  const steps = html.indexOf('<div class="steps">');
  assert.match(html, /<b>Connect a client<\/b>/);
  const runs = html.indexOf(HEADING);
  const workflows = html.indexOf("Workflows (");
  assert.ok(steps >= 0 && runs > steps && workflows > runs);
  assert.ok(section(html).includes(INTRO));
});

test("llms.txt links to reviewed results rather than copying the receipts archive", async () => {
  const txt = await withServer(true, async (base) => await (await fetch(`${base}/llms.txt`)).text());
  assert.match(txt, /\[Reviewed outputs\]\(https:\/\/nanoodle\.com\/examples\/gallery\//);
  for (const article of ARTICLES) assert.ok(!txt.includes(article.blurb), article.key);
});
