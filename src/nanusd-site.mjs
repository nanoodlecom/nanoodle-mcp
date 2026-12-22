/**
 * Front door for nanusd.nanoodle.com — sibling of src/near-site.mjs.
 * Follows the Base page's honesty pattern (what is live / what is not,
 * plainly) and the NEAR door's shape. The page must never imply NanoUSD
 * payments are live before the rail opens, and never imply NanoUSD is
 * Nano: it is a USD-pegged asset on its own network, issued by Nanswap
 * against USDC reserves — a custodial claim, stated up front.
 */
import { PRODUCT_HEAD, productBar, NANO_SURFACE_CSS, previewTags } from "./brand.mjs";

/**
 * How a run is paid for, in two versions. While the rail is off the page keeps
 * the words it had before stage S7, so nothing a visitor reads changes before
 * the door can take a payment; once it is on, the terms it sells under: an
 * exact-1 run_noodle quote, and a failed run charged for the steps that ran.
 */
const PAY_PER_RUN_OFF = "<p><strong>Model cost + 20%.</strong> The quote includes the service fee. Your deposit is the most you can be charged. Unused funds return to the paying wallet in NanoUSD. A failed run refunds the whole deposit, in NanoUSD.</p>";
const PAY_PER_RUN_ON = "<p><strong>Model cost + 20%.</strong> The quote includes the service fee and states the most you can be charged. Unused funds return to the paying wallet in NanoUSD. A workflow run with <code>run_noodle</code> that fails after some of its steps ran charges only those steps' model cost, with no fee, and gives you what they produced. A saved workflow that fails charges the model cost the provider billed for its steps, with no fee, also when no finished output comes back. If nothing was billed, everything you sent returns in NanoUSD. If a paid file cannot be collected, there is no service fee.</p>";

export function nanusdSitePage({ publicBase = "https://nanusd.nanoodle.com", active = false } = {}) {
  const origin = String(publicBase).replace(/\/+$/, "");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NanoUSD preview · Nanoodle MCP</title>
<meta name="description" content="Preview how an agent would use NanoUSD with Nanoodle. NanoUSD payments are in preparation.">
<meta property="og:title" content="NanoUSD preview · Nanoodle MCP">
<meta property="og:description" content="Preview how an agent would use NanoUSD with Nanoodle. NanoUSD payments are in preparation.">
${previewTags(origin,"mcp")}
<link rel="canonical" href="${origin}/">
${PRODUCT_HEAD}
<link rel="icon" type="image/png" href="/favicon.png">
<meta name="theme-color" content="#0b0d12">
<style>
${NANO_SURFACE_CSS}
*{box-sizing:border-box}
body{max-width:66rem;margin:auto;padding:0 clamp(1rem,3.3vw,2rem) 2.5rem;background:var(--bg);color:var(--fg);line-height:1.7}
main{max-width:44rem;margin:3rem auto}
h1,h2{line-height:1.14;letter-spacing:-.02em}
h1{font-size:clamp(2.35rem,5vw,3.6rem);margin:.8rem 0}
h1 span{color:var(--accent-ink)}
h2{font-size:1.75rem;margin-top:2rem}
p,li,footer{color:var(--muted)}
.status{padding:1rem;background:var(--card);border:1px solid var(--nano-color-warning);border-radius:var(--nano-radius-card)}
.status strong{color:var(--nano-color-warning)}
.eyebrow,pre{font:.86rem/1.65 var(--nano-font-mono);color:var(--accent-ink)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid var(--edge);background:var(--card);padding:1rem;border-radius:var(--nano-radius-control)}
footer{border-top:1px solid var(--edge);padding-top:1rem;font-size:.9rem}
</style></head><body>
${productBar(null)}
<main>
<p class="eyebrow">NanoUSD · Preview</p>
<h1>Preview workflows <span>with NanoUSD.</span></h1>
<p>Make images, clips, songs and 3D models. Nanoodle turns AI workflows into tools your agent can discover, pay for and run. This preview shows how an agent would pay in <strong>NanoUSD</strong>.</p>
<p class="status"><strong>NanoUSD payments are in preparation.</strong> They are not live yet. Nothing on this page can take your NanoUSD today. The quote, settlement and refund logic is built and proven offline; the rail opens only after a live-node check and an explicit launch decision. Today, pay in <a href="https://nano.nanoodle.com/">Nano</a> or <a href="https://near.nanoodle.com/">NEAR / USDC on NEAR</a>.</p>
<h2>Setup preview</h2>
<pre>claude mcp add --transport http nanoodle ${origin}/mcp</pre>
<p>Works with Claude Code, Grok, Cursor and any MCP client.</p>
<h2>Why NanoUSD?</h2>
<ul>
<li><strong>USD in, USD out.</strong> NanoUSD is pegged 1:1 to the US dollar, so a quote needs no exchange-rate oracle and its dollar value cannot drift while you pay.</li>
<li><strong>Feeless, sub-second.</strong> The NanUSD network charges no transaction fees and confirms in under a second.</li>
<li><strong>Know what it is.</strong> NanoUSD is issued by <a href="https://nanusd.com/">Nanswap</a> and backed 1:1 by <a href="https://nanusd.com/">public USDC reserves</a>. It is a custodial claim on that reserve — a different trust shape from Nano (XNO) or NEAR, and we say so up front. NanoUSD is not Nano: it runs on its own network, and its accounts start with <code>usd_</code>.</li>
</ul>
<h2>Pay per run</h2>
<p>Quote first. Pay for one run. Get your change. No provider API keys.</p>
${active ? PAY_PER_RUN_ON : PAY_PER_RUN_OFF}
<h2>Build your own workflow</h2>
<p>Build a graph in the <a href="https://nanoodle.com">visual editor</a>, or let your agent compose one with <code>run_noodle</code>. <code>price_noodle</code> and <code>noodle_guide</code> are free.</p>
<h2>Get NanoUSD</h2>
<p>Swap on <a href="https://nanswap.com">Nanswap</a>, hold and send it with <a href="https://nanchat.com">NanChat</a>, and inspect transfers on <a href="https://nanexplorer.com/nanusd">Nanexplorer</a>.</p>
</main>
<footer><a href="https://branding.nanoodle.com/">Brand guidelines</a> · <a href="https://github.com/nanoodlecom/nanoodle-mcp">Source</a> · <a href="/llms.txt">Agent instructions</a> · <a href="https://nanoodle.com">nanoodle.com</a> · Generation runs through <a href="https://nano-gpt.com">NanoGPT</a></footer>
</body></html>`;
}
