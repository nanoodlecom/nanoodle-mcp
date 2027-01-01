import { PRODUCT_HEAD, productBar, previewTags, routeArt } from "./brand.mjs";
import { nearSitePage, studioHtml, BRAND_BASE } from "./near-site.mjs";
import { creatorAgentInstructions, creatorMediaPrivacy } from "./creator-instructions.mjs";
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const header = opts => productBar("near", "location", !!opts.usdc?.enabled);
const footer = `<footer class="near-footer"><a href="/">Nanoodle on NEAR</a> · <a href="/creators">Creators</a> · <a href="https://github.com/nanoodlecom/nanoodle-mcp">Source</a> · <a href="/llms.txt">Agent instructions</a> · <a href="https://branding.nanoodle.com/">Brand guidelines</a><a class="labs-brand" href="https://255labs.xyz"><img src="${BRAND_BASE}/255labs-lockup-paper.svg" width="140" height="36" alt="255labs"></a></footer>`;
const css = `.creator-intro{padding:3rem 0 1rem;max-width:47rem}.creator-intro h1,.creator-intro .eyebrow{text-align:left}.creator-intro p{color:var(--muted)}.creator-form{padding:1.5rem;border:1px solid var(--edge);border-radius:12px;background:var(--card);max-width:47rem}.creator-form label{display:block;font-weight:600;margin:1.1rem 0 .45rem}.creator-form textarea,.creator-form input,.creator-form select{width:100%;box-sizing:border-box}.creator-form input:not([type=file]){min-height:48px;padding:.7rem .8rem;border:1px solid #64708b;border-radius:8px;background:#0b0d12;color:var(--fg);font:inherit}.creator-form textarea{font:13px/1.6 var(--nano-font-mono)}.creator-actions{display:flex;gap:1rem;flex-wrap:wrap;margin:1.5rem 0 .5rem}.creator-actions button{cursor:pointer}.creator-check{margin-top:1.5rem;padding:1.3rem;border:1px solid var(--edge);border-radius:10px;overflow-wrap:anywhere}.creator-check h2{font-size:1.4rem;margin:0 0 .7rem}.creator-check p{margin:.5rem 0}.agent-help{margin:1rem 0 2rem}.agent-instructions{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.7 var(--nano-font-mono)}.payout-address{font:12px/1.7 var(--nano-font-mono);overflow-wrap:anywhere}.hosted-connect{padding:1rem;border:1px solid var(--edge);border-radius:10px}.hosted-connect pre{white-space:pre-wrap;overflow-wrap:anywhere}.creator-error{color:#ffb4b4}.hosted-description{white-space:pre-wrap}button:disabled{opacity:.5;cursor:wait}@media(max-width:550px){.creator-form{padding:1rem}.creator-intro{padding-top:2rem}.top nav{gap:.7rem}}`;
const uploadCss = `
  .creator-layout{display:grid;grid-template-columns:minmax(0,1.8fr) minmax(0,1fr);gap:clamp(1.5rem,4vw,3rem);align-items:start}
  .creator-layout .creator-intro{padding-top:1rem}
  .creator-layout .creator-intro h2{margin:0 0 .8rem;line-height:1.2}
  .creator-layout .eyebrow{margin:0 0 .8rem;text-align:left;color:var(--accent-ink)}
  .creator-layout .form-help{font-size:.91rem;text-align:left}
  .creator-layout .creator-form{border-radius:var(--nano-radius-card)}
  .creator-form :is(textarea,input:not([type=file])){border-color:var(--nano-color-control-line);background:var(--bg);border-radius:var(--nano-radius-control)}
  .creator-form input::file-selector-button{min-height:var(--nano-control-height);margin-right:.75rem;padding:.5rem .8rem;border-radius:var(--nano-radius-control);background:var(--card2);color:var(--fg);font:650 .9rem/1.4 var(--nano-font-body);border:1px solid var(--nano-color-control-line);cursor:pointer}
  .creator-form input::file-selector-button:hover{border-color:var(--accent-ink)}
  .creator-form .creator-actions{gap:.6rem}
  .creator-form .creator-actions button{flex:auto}
  @media(max-width:51rem){.creator-layout{grid-template-columns:1fr}.creator-layout>*{max-width:none}}
`;
function base(opts) { return nearSitePage({ ...opts, tools: [], cards: "" }); }

const runCss = `
  .creator-file,.creator-consent{min-width:0;margin:1.2rem 0;padding:1rem;border:1px solid var(--edge);border-radius:var(--nano-radius-control);overflow-wrap:anywhere}
  .creator-file legend,.creator-consent legend{font-size:.9rem;font-weight:650;padding:0 .3rem}
  .creator-file input[type=file]{display:block;width:100%;font-size:.8rem}
  .creator-file input::file-selector-button{cursor:pointer;min-height:44px;margin-right:.5rem;padding:.5rem .8rem;border:1px solid var(--nano-color-control-line);border-radius:var(--nano-radius-control);background:var(--card2);color:var(--fg)}
  .creator-file textarea{min-height:3rem;font-size:.8rem}
  .creator-file .form-help{margin:0 0 .7rem}
  .creator-consent{border-color:var(--accent-ink);background:var(--bg);font-size:.85rem;line-height:1.6}
  .creator-consent ul{padding:0;margin:0;list-style:none}
  .creator-consent code{display:block;white-space:normal;overflow-wrap:anywhere;color:var(--accent-ink)}
  .creator-consent label{display:flex;align-items:start;gap:.65rem;min-height:44px;margin:0;padding:.55rem 0;cursor:pointer}
  .creator-consent input{flex:none;margin:0;width:1.3rem;height:1.3rem}
  #studio-storage-warning{color:#ffcf90;font-size:.9rem}
`;

function creatorNotice(record) {
  const files = Object.values(record.schema.properties).some(field => field["x-nanoodle-kind"]);
  // List only the server's validated origins, separately from creator-supplied
  // descriptions, field labels or choice values. No preselected grant.
  return (files ? `<p class="form-help">Up to 20 MiB total. ${creatorMediaPrivacy} Keep this tab open. It holds your inputs while the quote is active so it can resume after payment.</p>` : "") +
    (record.endpointOrigins?.length ? `<fieldset class="creator-consent"><legend>External destinations</legend>
      <ul>${record.endpointOrigins.map(origin => `<li><code dir="ltr">${esc(origin)}</code></li>`).join("")}</ul>
      <p id="creator-endpoint-notice">This workflow may send your inputs and its outputs to the services above. They may bill you separately from Nanoodle’s quote.</p>
      <label><input id="creator-accept-endpoints" type="checkbox" required autocomplete="off" aria-describedby="creator-endpoint-notice">I agree to share data with these destinations for this run.</label>
    </fieldset>` : "");
}

export function creatorPage(opts) {
  const theme = base(opts);
  const title = "Host your workflow · nanoodle";
  const desc = "Upload one Nanoodle workflow to get a page people can run and an MCP endpoint for agents. Creator payouts in Nano are optional.";
  const url = esc(opts.publicBase) + "/creators";
  const assets = opts.usdc?.enabled ? "NEAR or USDC" : "NEAR";
  const head = PRODUCT_HEAD +
    `<meta name="description" content="${desc}"><meta name="theme-color" content="#0b0d12"><link rel="canonical" href="${url}">` +
    `<meta property="og:type" content="website"><meta property="og:site_name" content="nanoodle"><meta property="og:url" content="${url}">` +
    `<meta property="og:title" content="${title}"><meta property="og:description" content="${desc}">` +
    `<meta name="twitter:title" content="${title}"><meta name="twitter:description" content="${desc}">` +
    previewTags(opts.publicBase, opts.publicBase === "https://near.nanoodle.com" ? "creators" : "mcp");
  return { title, head, css: theme.css + css + uploadCss,
    body: `${header(opts)}
    <section class="agent-intro" aria-labelledby="creator-title">
      ${routeArt("creators")}
      <p class="eyebrow">Nanoodle Creators</p>
      <h1 id="creator-title">Host a workflow. <span>Share a link.</span></h1>
      <p class="sub">Upload the JSON from the <a href="https://nanoodle.com/">Nanoodle editor</a>. You get a page for people and an MCP endpoint for agents. Nanoodle runs the models and handles payment.</p>
    </section>
    <div class="creator-layout">
    <form id="creator-form" class="creator-form"><p class="eyebrow">01 · UPLOAD YOUR WORKFLOW</p><label for="creator-file">Workflow file (.noodle or .json)</label><input id="creator-file" type="file" accept=".json,.noodle,application/json,application/x-nanoodle"><label for="creator-graph">Or paste graph JSON</label><textarea id="creator-graph" rows="9" required spellcheck="false" placeholder='{"nodes":[…],"links":[…]}'></textarea>
    <p class="form-help">Nanoodle stores your graph privately. Anyone with the link can run it. Keep credentials and private files out of the graph.</p><label for="creator-name">Workflow name</label><input id="creator-name" maxlength="80" required placeholder="For example: Idea to poster"><label for="creator-description">What does it make?</label><textarea id="creator-description" maxlength="2000" rows="3" placeholder="What should a customer provide, and what will they get back?"></textarea><p id="creator-inputs" class="form-help" aria-live="polite">Customer inputs are detected automatically when you check the workflow.</p>
    <p class="form-help">Connect named Text, Choice or upload nodes for customer inputs. Uploads support images, audio, video, GLB models and documents. Locked prompts and saved optional prompts stay in the recipe. If you use Endpoint nodes, customers must approve the destination domains before running the workflow.</p>
    <p class="form-help"><strong>Creator payouts are optional.</strong> Include a public Nano address in <code>x402.author</code> to receive the collected creator fee on successful runs. Without an address, confirm the warning to host without payouts.</p>
    <p class="form-help">A failed run pays no creator fee: customers pay only its model cost, also when none of your workflow's outputs finished. Customers then receive at most your workflow's finished outputs, never your other steps' outputs, though a model provider's error message about the failed step may be passed on, and some quote the prompt they refused.</p>
    <p class="form-help">Each upload creates an immutable version. A revision gets a new link.</p><div class="creator-actions"><button class="secondary-link" type="button" id="creator-check">Check workflow · free</button><button class="primary-button" type="submit" id="creator-host">Host this workflow ↗</button></div><p id="creator-error" class="creator-error" role="alert"></p><div id="creator-preview" class="creator-check" hidden aria-live="polite"></div></form>
    <section class="creator-intro"><p class="eyebrow">02 · RUN IT AND SHARE IT</p><h2>One link for people. One endpoint for agents.</h2><p>People can enter inputs, get a quote and pay in ${assets} from their wallet. Unused funds return to them. They can watch each step, then view or download the result. Agents use the same workflow through its MCP endpoint.</p><p>Automated checks verify the graph, model prices and any supplied Nano address before hosting. There’s no Nanoodle approval step. The platform is <a href="https://github.com/nanoodlecom/nanoodle-mcp">open source</a>.</p><p class="form-help">If supplied, your payout address is public; the recipe stays on Nanoodle. Opted-in creator fees are paid from the shared Nano pool at the quote’s exchange rate, capped by the fee collected after model costs. <a href="https://github.com/nanoodlecom/nanoodle-mcp#workflow-creator-payouts">Read the payout rules ↗</a>. Upload only workflows you have the right to host.</p></section></div>${footer}<script type="module" src="${esc(opts.creatorScriptUrl)}"></script>` };
}

export function hostedWorkflowPage(record, opts) {
  const theme = base(opts), tool = { name: "run_workflow", title: record.name, inputSchema: record.schema };
  const config = { publicBase: opts.publicBase, merchant: opts.merchant, usdc: opts.usdc, hosted: record.id,
    ...(record.endpointOrigins?.length ? { endpointOrigins: record.endpointOrigins } : {}),
    mcpPath: `/workflows/${record.id}/mcp`, tools: [{ name: tool.name, title: tool.title, schema: tool.inputSchema }] };
  return { title: `${record.name} · nanoodle`, head: PRODUCT_HEAD + `<meta name="description" content="${esc(record.description)}"><link rel="canonical" href="${esc(record.url)}">`, css: theme.css + css + runCss,
    body: `${header(opts)}<section class="creator-intro"><p class="eyebrow">A CREATOR WORKFLOW · HOSTED BY NANOODLE</p><h1>${esc(record.name)}</h1><p class="hosted-description">${esc(record.description)}</p><p>Pay per run in NEAR or USDC. Quote first, watch the steps run, then get your result and change.</p>${record.author ? `<details><summary>Creator payout</summary><p class="payout-address">Nano earnings go to ${esc(record.author)}</p></details>` : `<p>No creator payout is configured for this workflow. Runs still require payment.</p>`}</section>
    <section id="connect" class="connect-section agent-connect"><div class="connect-heading"><b>Give your agent this ability.</b><select id="connect-client" aria-label="MCP client"><option value="claude">Claude Code</option><option value="grok">Grok</option><option value="url">Any MCP client · URL</option></select></div><div class="connect"><pre id="connect-command">${esc(`claude mcp add --transport http nanoodle ${record.mcpUrl}`)}</pre><button type="button" id="connect-copy">Copy</button></div><p class="copy-note" role="status"></p></section>
    <details class="agent-help"><summary>Payment instructions for your agent</summary><pre id="agent-instructions" class="agent-instructions">${esc(creatorAgentInstructions(record))}</pre><button type="button" id="agent-copy" class="secondary-link">Copy agent instructions</button></details>
    ${studioHtml({ config, tools: [tool], usdc: opts.usdc, creatorNotice: creatorNotice(record) })}${footer}<script type="module" src="${esc(opts.scriptUrl)}"></script>` };
}
