export const NANOODLE_BRAND = "/brand/nanoodle-v1.0.0";
export const IDENTITY = "/brand/nanoodle-v1.2.0";
export const NANO_BRAND_HEAD =
  `<link rel="stylesheet" href="${NANOODLE_BRAND}/tokens/tokens.css"><link rel="stylesheet" href="${NANOODLE_BRAND}/fonts/fonts.css">`;
export const NANO_CONNECTOR = `<img src="${IDENTITY}/connector.png" alt="" width="26" height="26">`;
export const NANO_WORDMARK = `<img class="product-wordmark" src="${NANOODLE_BRAND}/assets/wordmark-gradient.svg" width="8727" height="1517" alt="nanoodle">`;
export const NANO_SURFACE_CSS = `
  :root {
    color-scheme:dark;
    --fg:var(--nano-color-ink); --bg:var(--nano-color-canvas); --muted:var(--nano-color-muted);
    --card:var(--nano-color-panel); --card2:var(--nano-color-raised); --edge:var(--nano-color-line);
    --accent:var(--nano-color-accent); --accent-ink:var(--nano-color-accent-ink);
    --ok:var(--nano-color-success);
  }
  body{font-family:var(--nano-font-body)}
  h1,h2{font-family:var(--nano-font-display);font-weight:400}
  code,pre{font-family:var(--nano-font-mono)}
  a{color:var(--accent-ink)}
  a:hover{color:var(--fg)}
  :focus-visible{outline:var(--nano-control-focus-width) solid var(--accent-ink);outline-offset:3px}
`;
export const NANO_PORT_CSS = `
  .chip.k-text,.chip.k-llm{--port:var(--nano-color-text-port)}
  .chip.k-image{--port:var(--nano-color-image-port)}
  .chip.k-video{--port:var(--nano-color-video-port)}
  .chip.k-audio{--port:var(--nano-color-audio-port)}
  .chip.k-model3d{--port:var(--nano-color-model3d-port)}
  .chip[class*="k-"]{display:inline-flex;align-items:center;gap:.38em;max-width:100%;white-space:normal;overflow-wrap:anywhere;background:color-mix(in srgb,var(--port,var(--muted)) 11%,var(--card));color:var(--fg)}
  .chip.k-text{--symbol:url("${IDENTITY}/type-text.svg")}
  .chip.k-llm{--symbol:url("${IDENTITY}/llm.svg")}
  .chip.k-image{--symbol:url("${IDENTITY}/type-image.svg")}
  .chip.k-video{--symbol:url("${IDENTITY}/type-video.svg")}
  .chip.k-audio{--symbol:url("${IDENTITY}/type-audio.svg")}
  .chip.k-model3d{--symbol:url("${IDENTITY}/type-model3d.svg")}
  .chip:is(.k-text,.k-image,.k-audio,.k-video,.k-model3d,.k-llm)::before{content:"";width:1.25em;height:1.25em;background:var(--symbol) center/contain no-repeat;flex:none}
`;

// The bar is additive. Existing versioned token and font URLs stay immutable.
export const PRODUCT_BAR = IDENTITY + "/product-bar.css";
export const PRODUCT_HEAD = NANO_BRAND_HEAD + `<link rel="stylesheet" href="${PRODUCT_BAR}">`;

// Keep the generic card for custom deployments and for networks that have
// different payment options. Each public destination has one descriptive card.
const shareCards = {
  mcp: ["/og.jpg", "Nanoodle MCP. Connect your agent. Five noodles weave between inputs and media symbols."],
  nano: [IDENTITY + "/nano-social.jpg", "Nanoodle MCP. Run workflows with Nano. A terminal connects to five media types."],
  near: [IDENTITY + "/near-pay-social.jpg", "Nanoodle MCP. Run workflows with NEAR or USDC. An agent and a browser connect to five media types."],
  creators: [IDENTITY + "/creators-social.jpg", "Nanoodle Creators. Host a workflow. Share a link. One workflow connects to a browser and an agent."],
};
const esc = value => String(value).replace(/[&<>"]/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;" }[c]));

export function previewTags(origin, key) {
  const [path, alt] = shareCards[key];
  const url = esc(origin + path);
  return `<meta property="og:image" content="${url}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">` +
    `<meta property="og:image:alt" content="${esc(alt)}"><meta name="twitter:card" content="summary_large_image">` +
    `<meta name="twitter:image" content="${url}"><meta name="twitter:image:alt" content="${esc(alt)}">`;
}

export function routeArt(key) {
  const [name, width, height] = {nano:["agent",600,420], near:["agent-browser",600,420], creators:["publish",574,400]}[key];
  return `<img class="route-art" src="${IDENTITY}/${name}.svg" width="${width}" height="${height}" alt="">`;
}

export function productBar(active, current = "page", usdc = true) {
  // The Nano edge rewrites absolute upstream URLs to the Nano origin for
  // installation commands. Keep the overview a real cross-site link there.
  const overview = active === "nano" ? "//mcp.nanoodle.com/" : "https://mcp.nanoodle.com/";
  const link = (id, url, label) => `<a href="${url}"${active === id ? ` aria-current="${current}"` : ""}>${label}</a>`;
  return `<header class="nano-bar">
    <a class="nano-signature" href="/" aria-label="nanoodle home">${NANO_CONNECTOR}${NANO_WORDMARK}<span>MCP</span></a>
    <nav aria-label="Nanoodle">
      ${link("overview", overview, "Overview")}
      ${link("nano", "https://nano.nanoodle.com/", "Nano")}
      ${link("near", "https://near.nanoodle.com/", usdc ? "NEAR + USDC" : "NEAR")}
      <a href="https://nanoodle.com/">Editor ↗</a>
    </nav>
  </header>`;
}


export const MCP_LANDING_CSS = `
  main:has(>.nano-bar){max-width:66rem;padding:0 clamp(1rem,3.3vw,2rem) 2.5rem}
  .agent-intro{text-align:center;padding:clamp(2.15rem,5vw,3.5rem) 0 1.85rem}
  .agent-intro:has(.route-art){display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);align-items:center;column-gap:clamp(1rem,4vw,3rem);padding:clamp(2.25rem,5vw,4rem) 0}
  .agent-intro .route-art{grid-column:2;grid-row:1 / span 4;place-self:center;width:100%;height:auto}
  .agent-intro:has(.route-art) :is(.eyebrow,h1,.sub){text-align:left;margin-inline:0}
  .agent-intro:has(.route-art) .sub{margin-bottom:0;text-wrap:pretty}
  .agent-intro:has(.route-art) :is(.hero-links,.intro-actions){justify-content:flex-start}
  .agent-intro:has(.route-art) h1 span{display:block;text-wrap:balance}
  .agent-intro:has(.route-art) h1{font-size:clamp(2.3rem,5.05vw,3.45rem);text-wrap:wrap}
  .agent-intro:has(.route-art) + .agent-connect{max-width:none}
  .agent-intro .eyebrow{font:400 .8rem/1.5 var(--nano-font-mono);letter-spacing:.085em;margin:0 0 1rem}
  .agent-intro h1{font-size:clamp(2.35rem,5.2vw,3.75rem);line-height:1.1;letter-spacing:-.025em;text-wrap:balance}
  .agent-intro h1 span{color:var(--nano-color-accent-ink)}
  .agent-intro .sub{font-size:1rem;line-height:1.7;max-width:39rem;margin:1.15rem auto}
  .agent-intro .hero-links,.agent-intro .intro-actions{display:flex;gap:.65rem;flex-wrap:wrap;justify-content:center;margin:1.45rem 0 0}
  .agent-intro :is(.hero-links,.intro-actions) a{display:inline-flex;align-items:center;justify-content:center;font:700 .88rem/1.45 var(--nano-font-body);padding:.6rem .9rem;border:1px solid var(--nano-color-control-line);border-radius:var(--nano-radius-control);min-height:var(--nano-control-height);color:var(--fg);background:var(--card);text-decoration:none}
  .agent-intro :is(.intro-actions,.hero-links) a:first-child,.agent-connect .connect button{border:1px solid var(--accent);color:var(--nano-color-on-accent);background:var(--accent)}
  .agent-intro :is(.intro-actions,.hero-links) a:hover,.agent-connect .connect button:hover{border-color:var(--accent-ink);filter:brightness(1.12)}
  .agent-connect{max-width:49rem;margin:0 auto 2.25rem;scroll-margin-top:1rem}
  .agent-connect .connect-heading{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem 1rem;font-size:.875rem}
  .agent-connect .connect-heading b{font-weight:700}
  .agent-connect .connect-heading select{font:inherit;color:var(--fg);padding:.45rem .65rem;min-height:var(--nano-control-height);border:1px solid var(--nano-color-control-line);background:var(--bg);border-radius:var(--nano-radius-control)}
  .agent-connect .connect{margin:.65rem 0 0;display:flex;align-items:center;gap:.65rem;border:1px solid var(--nano-color-control-line);border-radius:var(--nano-radius-card);box-shadow:none;padding:.9rem}
  .agent-connect .connect pre{font:400 .85rem/1.6 var(--nano-font-mono);min-width:0;color:var(--accent-ink);user-select:all}
  .agent-connect .connect button{font:750 .875rem/1.35 var(--nano-font-body);border-radius:var(--nano-radius-control);min-height:var(--nano-control-height);padding:.6rem .85rem}
  .agent-connect .copy-note{margin:.4rem 0 0;text-align:center;font-size:.85rem;color:var(--muted)}
  .agent-connect .copy-note:empty{margin:0}
  .agent-connect .form-help{color:var(--muted);font-size:.85rem;line-height:1.65;text-align:center;margin:.7rem 0}
  @media(max-width:48rem){
    .agent-intro:has(.route-art){grid-template-columns:minmax(0,1fr) 28%;column-gap:.6rem;padding:1.65rem 0 2rem}
    .agent-intro .route-art{grid-row:2}
    .agent-intro:has(.route-art) :is(.eyebrow,.sub,.hero-links,.intro-actions){grid-column:1 / -1}
    .agent-intro:has(.route-art) h1{font-size:clamp(1.78rem,6.6vw,2.85rem)}
    .agent-intro:has(.route-art) #intro-title{font-size:clamp(1.52rem,6.15vw,2.85rem)}
    .agent-intro:has(.route-art) .eyebrow{font-size:.75rem;letter-spacing:.055em;margin-bottom:.75rem}
    .agent-intro:has(.route-art) .sub{margin-top:.9rem}
    .agent-intro:has(.route-art) :is(.intro-actions,.hero-links){margin-top:1rem}
  }
  @media(max-width:25rem){.agent-connect .connect-heading select{width:100%}}
  @media(max-width:32rem){
    .agent-intro .sub{font-size:.94rem}
    .agent-intro :is(.intro-actions,.hero-links) a{font-size:.83rem;padding:.55rem .65rem}
    .agent-connect .connect-heading select{flex:auto}
    .agent-connect .connect{padding:.7rem}
    .agent-connect .connect pre{font-size:.78rem}
  }
`;
