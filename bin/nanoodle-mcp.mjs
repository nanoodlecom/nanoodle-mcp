#!/usr/bin/env node
/**
 * nanoodle-mcp — MCP server that exposes saved nanoodle workflow graphs as tools.
 *
 *   nanoodle-mcp [--graphs <dir> …] [--out dir] [--out-ttl h] [--key K] [--env-file path] [--nano-rpc url] [--max-usd n]
 *   nanoodle-mcp --graphs <dir> --serve [host:]port [--charge-usd n] [--public-url u] [--nano-ws url]
 *   nanoodle-mcp --graphs <dir> --serve [host:]port --near-merchant <account> [--near-network testnet|mainnet]
 *                [--near-rpc url] [--near-key-file path] [--near-usd n] [--near-max-deposit-usd n]
 *                [--near-swap-spread-bps n] [--near-quote-ttl-min n] [--near-rates-refresh-s n]
 *                [--near-rate-max-age-min n] [--near-quotes-per-client n]
 *   --charge-usd and --near-merchant together: one server, callers pay each call in Nano or NEAR.
 *
 * Default transport is MCP over stdio. --serve speaks MCP over streamable HTTP
 * instead — host a directory of noodles as a service — and --charge-usd puts an
 * x402 payment gate in front of every call: callers pay in Nano (XNO), no
 * accounts anywhere, refunds on failed runs, optional per-graph author payouts.
 * --near-merchant instead sells runs for native NEAR, custom workflows included:
 * a quote, one transfer of the exact deposit, one run, an automatic refund of
 * whatever the run did not use (docs/near-payments.md). The refund key comes from
 * --near-key-file or NEAR_PRIVATE_KEY (env or --env-file) — never from argv.
 *
 * Every *.json noodle-graph save in a --graphs dir becomes one MCP tool. --graphs
 * may be repeated to serve several dirs (e.g. a per-project ./noodles plus a shared
 * ~/noodles); dirs are scanned in order, so on a name clash the earlier one wins.
 * Each tools/call
 * runs the workflow on the NanoGPT API and SPENDS from your key's balance — or, in
 * wallet mode, pays each call's x402 invoice in Nano from your own wallet.
 *
 * API key: NANOGPT_API_KEY env var, --key <key>, or --env-file <path> (.env-style file).
 * Precedence: --key > --env-file > NANOGPT_API_KEY (same as the nanoodle CLI).
 * NANOGPT_BASE_URL overrides the default https://nano-gpt.com.
 *
 * Wallet mode (accountless x402, used only when no API key is set):
 * NANO_PRIVATE_KEY (64-hex secret key) or NANO_SEED (64-hex seed, account 0), from the
 * environment or --env-file (env-file wins, mirroring the key). Never a CLI flag — argv
 * leaks via `ps`. NANO_RPC_URL / --nano-rpc picks the Nano node (default rpc.nano.to);
 * --max-usd refuses any single invoice above $n.
 */
import { NANOGPT_API_ORIGIN } from "../src/nanogpt-origin.mjs";
import { nearAgentGuide } from "../src/near/agent-guide.mjs";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import process from "node:process";
import { loadTools, attachEstimates, attachCatalogs } from "../src/tools.mjs";
import { LOST_FILE_TERMS } from "../src/custom-workflow.mjs";
import { TOOL_FAILURE_INSTRUCTIONS } from "../src/sale/failure-terms.mjs";
import { knownUsd } from "../src/usd.mjs";
import { warnIfFfmpegMissing } from "../src/ffmpeg-check.mjs";
import { serveMcp } from "../src/server.mjs";
import { serveHttp } from "../src/http.mjs";
import { redactUrl } from "../src/redact.mjs";
// Every reader of --env-file: a value ends at its line's end (CR, LF, CRLF), and only spaces and tabs pad the "=".
import { envFileEntry, envFileLastEntry, envFileWord, envFileHasEntry } from "../src/env-file.mjs";
import { withUnpaidSalvage } from "../src/sale/salvage.mjs";
import { startSweeper } from "../src/sweep.mjs";
import { acquireWriterLocks, canonicalStatePath } from "../src/process-lock.mjs";
import { createMaintenanceBarrier, maintenanceConfig } from "../src/maintenance.mjs";
import { maintenanceProcessIdentity } from "../src/maintenance-report.mjs";
import { selectNanoCheckpoint } from "../src/nano-checkpoint.mjs";
import { writePrivateStateSync } from "../src/private-state.mjs";
import { createServiceLifecycle, moneyStateStatus } from "../src/service-lifecycle.mjs";
import { createMoneyLog } from "../src/money-log.mjs";
import { verifyStartupState } from "../src/startup-state.mjs";
import { createMarketRateReader } from "../src/market-rates.mjs";
import { expandHome, prepareGraphDir, readableGraphDirs, graphDirsProblems, graphDirsSignature, watchGraphDirs,
  chooseStdioOutDir, outDirProblem } from "../src/stdio-graphs.mjs";
/*
 * src/wallet.mjs and src/gate.mjs are the ONLY modules that reach `nanocurrency`,
 * and they load on demand (see loadWalletMod / loadGateMod below). `nanocurrency`
 * is GPL-3.0 while the rest of this stack is MIT, so a BYOK run must not even
 * execute it — and it is the heaviest import in the tree (a WASM proof-of-work
 * module plus bignumber.js and blakejs), which a key-only run never needs.
 * Keep every nanocurrency-touching import behind these two loaders.
 */
const loadWalletMod = () => import("../src/wallet.mjs");
const loadGateMod = () => import("../src/gate.mjs");
// The NEAR rail shares pure helpers with the Nano gate module, so it loads on demand too.
const loadNearMods = () => Promise.all([import("../src/near/index.mjs"), import("../src/near-gate.mjs")]);

function usage(code = 1) {
  console.error(`usage:
  nanoodle-mcp [--graphs <dir> …] [--out dir] [--out-ttl h] [--key K] [--env-file path] [--nano-rpc url] [--max-usd n]
  nanoodle-mcp --graphs <dir> --serve [host:]port [--charge-usd n] [--public-url u] [--nano-ws url]
  nanoodle-mcp --graphs <dir> --serve [host:]port --near-merchant acct [--near-network n] [--near-rpc u]
               [--near-key-file p] [--near-usd n] [--near-max-deposit-usd n] [--public-url u]
               [--near-swap-spread-bps n] [--near-quote-ttl-min n] [--near-rates-refresh-s n]
               [--near-paid-run-window-min n]
               [--near-rate-max-age-min n] [--near-quotes-per-client n]
  nanoodle-mcp --version

  --graphs dir   directory of noodle-graph.json saves — each becomes an MCP tool (repeat to serve
                 several dirs — scanned in order, so an earlier dir wins name clashes). Required
                 with --serve. Over stdio the server also starts with none, or with an empty or
                 missing dir (it makes a missing one when its parent exists), and loads
                 workflows saved there later without a restart
  --out dir      where media outputs are saved (default ./nanoodle-out; over stdio,
                 ~/nanoodle-out when the working directory is not writable)
  --out-ttl h    privacy: auto-delete generated media older than h hours (fractions ok;
                 0 disables). Default 24 in --serve mode (a hosted server must not hoard
                 customers' generations), off in stdio mode (local files are yours to keep).
                 Only media artifacts are ever deleted — never costs.json/gate-state.json/usage.jsonl
  --key K        NanoGPT API key (defaults to NANOGPT_API_KEY)
  --env-file p   read NanoGPT API keys and Nano / NEAR wallet secrets from a .env-style file
                 (--key wins over its NANOGPT_API_KEY if both given)
  --nano-rpc u   Nano RPC node(s) for wallet reads/publishes, comma-separated,
                 tried in order with failover so one throttling node can't end a
                 settlement (default: a resilient public chain; NANO_RPC_URL)
  --work-rpc u   dedicated work_generate endpoint(s), comma-separated, tried in order —
                 nano-work-server boxes and/or hosted GPU work APIs like rpc.nano.to
                 (NANO_WORK_URL; falls back to --nano-rpc, then local CPU work.
                 NANO_WORK_KEY — env or --env-file, never a flag — adds the API key as
                 both a \`key\` body field and a \`nodes-api-key\` header)
  --max-usd n    wallet mode: refuse any single x402 invoice above $n
  --no-local-work  never compute proof-of-work on this machine's CPU — if every
                 remote work source fails, the send fails cleanly instead. Local
                 CPU work blocks the whole process for minutes; recommended off
                 in --serve mode when --work-rpc points somewhere dependable

Serve mode (host your noodles over HTTP instead of stdio):
  --serve [h:]p    speak MCP over streamable HTTP on [host:]port (default 127.0.0.1:8402);
                   also serves a landing page, /pay pages, and generated media under /out/
  --charge-usd n   charge for tool calls, paid in Nano via x402: a deposit up front, settled
                   at the run's ACTUAL metered cost + 20% with the rest returned to the payer
                   as change; the 20% goes to the graph's x402.author address if set, else stays.
                   $n is the COLD-START deposit (used before a tool can be priced), not a cap:
                   each tool's per-run cost is forecast up front from the public catalog and
                   its quote tracks that (and its real observed cost once it runs), so expensive
                   graphs deposit what they actually cost. Change still returns any slack.
                   Per-graph deposit override: "x402": {"usd": 0.10} in the graph JSON.
                   Requires the wallet (NANO_SEED / NANO_PRIVATE_KEY) — it receives payments
                   and sends refunds/change/payouts. Payments (not runs) are logged to a
                   ledger at <out>/usage.jsonl — money events only, no run telemetry.
  --public-url u   absolute base URL callers see in pay links / media links
                   (required in practice behind a reverse proxy or tunnel)
  --nano-ws u      Nano node websocket (wss://…) for push payment detection;
                   polling via --nano-rpc is the always-on fallback (NANO_WS_URL —
                   env or --env-file — keeps a key-bearing ws URL off the command line)
  --allow-unsafe-graphs  DANGEROUS — free --serve only (refused with --charge-usd, NEAR
                   payments or --nanusd-serve), and only on a network where you trust
                   every caller. By default, HTTP listeners apply the same run_noodle
                   safety checks as a NEAR-paid server. All SDK node types are supported
                   with validated media, bounded model requests and opt-in HTTPS
                   endpoints. Use price_noodle to check a graph. This flag disables
                   those checks.
                   Any caller can then run endpoint nodes that POST to any address this
                   machine can reach (loopback services, your LAN, cloud metadata) and
                   read the reply, or run upload nodes that fetch arbitrary URLs at your
                   expense. Local file paths in inputs and short links stay refused, and
                   media inputs are still checked either way
  --xno-usd n      static XNO/USD rate override (default: NanoGPT's own x402 invoices
                   are the rate oracle — the rate we pay is the rate we charge; cached 60s).
                   The NEAR rail uses it too, for its XNO/USD and NEAR→XNO swap rate

Paid in NEAR (custom workflows too; see docs/near-payments.md):
  --near-merchant a  sell tool calls for native NEAR, paid to account a (NEAR_MERCHANT).
                     Callers get a quote, send ONE transfer of the exact deposit, and call
                     again with _payment_id/_payment_tx/_payment_sender; the run settles at
                     actual model cost + 20% service fee and the rest is refunded in NEAR.
                     run_noodle runs callers' own graphs (allowlisted node types only);
                     price_noodle and noodle_guide stay free. Requires --serve. With
                     --charge-usd as well, one server accepts both: Nano by default, NEAR
                     with "_pay_with": "near". NanoGPT is still paid by your API key or Nano wallet.
  --near-network n   testnet (default) or mainnet (NEAR_NETWORK)
  --near-serve [h:]p second HTTP listener, NEAR by default (NEAR_SERVE); shares the
                     existing Nano funding wallet and NEAR ledger in this process
  --near-public-url u public origin for that listener (NEAR_PUBLIC_URL), e.g.
                     https://mcp-near.nanoodle.com; requires --near-serve
  --near-rpc u       NEAR JSON-RPC endpoint(s) you trust for finality, comma-separated,
                     tried in order with failover (NEAR_RPC_URL; default fastnear's
                     public RPC, then near.org's). No node of your own is needed.
  --near-key-file p  near-cli credentials JSON for the merchant's full-access key, used
                     to sign refunds; or NEAR_PRIVATE_KEY=ed25519:… in the env / --env-file.
                     Never accepted on the command line, never logged
  --near-usd n       static NEAR/USD rate (NEAR_USD) for tests and demos; default is
                     the live market price (CoinGecko, else Kraken or CoinPaprika), cached 60s
  --near-max-deposit-usd n  refuse any call whose deposit would exceed $n (default 2)
  --near-swap-spread-bps n  swap margin, 0-2000 basis points (NEAR_SWAP_SPREAD_BPS; default 0):
                     NEAR amounts are computed at a NEAR/USD rate n bps worse for the caller,
                     to cover swapping received NEAR to XNO (a manual operator task)
  --near-quote-ttl-min n    NEAR quote lifetime in minutes, 1-120 (NEAR_QUOTE_TTL_MIN; default 30);
                     a quote's rates stay locked for all of it
  --near-paid-run-window-min n  minutes, 1-1440, that a paid NEAR quote waits for its call after the quote
                     expires (NEAR_PAID_RUN_WINDOW_MIN; default the quote lifetime); then it never runs
                     and the whole deposit is refunded automatically
  --near-rates-refresh-s n  background refresh of live rates every n seconds (NEAR_RATES_REFRESH_S;
                     default 60, 0 disables). GET /rates shows them; /rates?refresh=1 refetches
                     (at most once per 15s); SIGHUP re-reads NEAR_USD / NEAR_SWAP_SPREAD_BPS
                     from --env-file and refetches
  --near-rate-max-age-min n  while the live feeds are down, new quotes use the last verified
                     NEAR/USD (and required XNO/USD) price only if it is at most n minutes old,
                     5-1440 (NEAR_RATE_MAX_AGE_MIN; default 30; a live price may itself be up to
                     5 minutes old); then quoting stops until a fresh price arrives. Quotes
                     already issued keep their locked rate
  --near-quotes-per-client n  unpaid quotes one client may hold once the server is busy (fewer
                     as it fills), 0-1000 (NEAR_QUOTES_PER_CLIENT; default 20, 0 turns every
                     per-client limit off). The client is the TCP peer, or behind a reverse
                     proxy on this host or a private network the last X-Forwarded-For hop; set
                     0 behind a proxy or CDN that connects from a public address

Paid in NanoUSD (its own route; see docs/nanusd-payments.md):
  --nanusd-serve [h:]p second HTTP listener serving the NanoUSD front door (NANUSD_SERVE)
  --nanusd-public-url u public origin for that listener (NANUSD_PUBLIC_URL), e.g.
                     https://nanusd.nanoodle.com; requires --nanusd-serve
                     The door serves its front page and llms.txt as soon as it is
                     configured, but the rail stays OFF until NANOODLE_NANUSD_ENABLED=1
                     with NANUSD_RPC_URL and NANUSD_MERCHANT_SEED (or NANUSD_MERCHANT_KEY)
                     set and a live 0.01 NANUSD transfer recorded in --out by
                     scripts/nanusd-unit-check.mjs — while off, /nanusd/health answers
                     503 {active:false} and no tool can be paid. The door's state is
                     <out>/nanusd-door.json; NANOODLE_NANUSD_ENABLED=drain settles it
                     and quotes nothing new. The merchant secret is env/--env-file only,
                     never a command-line value, never logged.

No API key? Set NANO_SEED or NANO_PRIVATE_KEY (env or --env-file) to run accountless:
each call's HTTP 402 invoice is paid in Nano (XNO) from that wallet via x402.
Use a dedicated wallet with a small balance — it doubles as your spend cap.

Without --serve the server speaks MCP over stdio — wire it into an MCP client.
Every tools/call spends real money (your NanoGPT balance, or your Nano wallet).`);
  process.exit(code);
}

let serviceLifecycle = null, finishStartup = () => {};

async function main() {
  const argv = process.argv.slice(2);
  const graphDirs = []; // --graphs is repeatable; order = precedence on name clashes
  let outDir = null, keyFlag = null, envFile = null, nanoRpcFlag = null, workRpcFlag = null, maxUsdFlag = null, outTtlFlag = null;
  let serveSpec = null, chargeUsdFlag = null, publicUrlFlag = null, nanoWsFlag = null, xnoUsdFlag = null, noLocalWork = false;
  let nearMerchantFlag = null, nearNetworkFlag = null, nearRpcFlag = null, nearKeyFile = null, nearUsdFlag = null, nearMaxDepositFlag = null;
  let nearSpreadFlag = null, nearQuoteTtlFlag = null, nearRefreshFlag = null, nearPaidRunFlag = null;
  let nearRateMaxAgeFlag = null, nearPerClientFlag = null;
  let nearServeFlag = null, nearPublicFlag = null;
  let nanusdServeFlag = null, nanusdPublicFlag = null;
  let allowUnsafeGraphs = false;
  let i = 0;
  const val = (flag) => {
    const v = argv[++i];
    if (v === undefined) { console.error(`${flag} expects a value`); usage(); }
    return v;
  };
  for (; i < argv.length; i++) {
    const a = argv[i];
    // A JSON client config passes "~/noodles" with no shell to expand it.
    if (a === "--graphs") graphDirs.push(expandHome(val("--graphs")));
    else if (a === "--out") outDir = expandHome(val("--out"));
    else if (a === "--out-ttl") outTtlFlag = val("--out-ttl");
    else if (a === "--key") keyFlag = val("--key");
    else if (a === "--env-file") envFile = expandHome(val("--env-file"));
    else if (a === "--nano-rpc") nanoRpcFlag = val("--nano-rpc");
    else if (a === "--work-rpc") workRpcFlag = val("--work-rpc");
    else if (a === "--max-usd") maxUsdFlag = val("--max-usd");
    else if (a === "--serve") {
      // the value is optional: `--serve` alone binds 127.0.0.1:8402
      serveSpec = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : "";
    }
    else if (a === "--charge-usd") chargeUsdFlag = val("--charge-usd");
    else if (a === "--public-url") publicUrlFlag = val("--public-url");
    else if (a === "--nano-ws") nanoWsFlag = val("--nano-ws");
    else if (a === "--xno-usd") xnoUsdFlag = val("--xno-usd");
    else if (a === "--no-local-work") noLocalWork = true;
    else if (a === "--allow-unsafe-graphs") allowUnsafeGraphs = true;
    else if (a === "--near-merchant") nearMerchantFlag = val("--near-merchant");
    else if (a === "--near-serve") nearServeFlag = val("--near-serve");
    else if (a === "--near-public-url") nearPublicFlag = val("--near-public-url");
    else if (a === "--nanusd-serve") nanusdServeFlag = val("--nanusd-serve");
    else if (a === "--nanusd-public-url") nanusdPublicFlag = val("--nanusd-public-url");
    else if (a === "--near-network") nearNetworkFlag = val("--near-network");
    else if (a === "--near-rpc") nearRpcFlag = val("--near-rpc");
    else if (a === "--near-key-file") nearKeyFile = val("--near-key-file");
    else if (a === "--near-usd") nearUsdFlag = val("--near-usd");
    else if (a === "--near-max-deposit-usd") nearMaxDepositFlag = val("--near-max-deposit-usd");
    else if (a === "--near-swap-spread-bps") nearSpreadFlag = val("--near-swap-spread-bps");
    else if (a === "--near-quote-ttl-min") nearQuoteTtlFlag = val("--near-quote-ttl-min");
    else if (a === "--near-paid-run-window-min") nearPaidRunFlag = val("--near-paid-run-window-min");
    else if (a === "--near-rates-refresh-s") nearRefreshFlag = val("--near-rates-refresh-s");
    else if (a === "--near-rate-max-age-min") nearRateMaxAgeFlag = val("--near-rate-max-age-min");
    else if (a === "--near-quotes-per-client") nearPerClientFlag = val("--near-quotes-per-client");
    else if (a === "--near-key" || a === "--near-private-key") {
      console.error(`${a} is not accepted: a key on the command line leaks via ps and shell history. ` +
        "Use --near-key-file <near-cli credentials JSON> or NEAR_PRIVATE_KEY in the environment or --env-file.");
      usage();
    }
    else if (a === "--help" || a === "-h") usage(0);
    else if (a === "--version") {
      const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
      console.log(`nanoodle-mcp ${pkg.version}`);
      process.exit(0);
    } else { console.error("unknown argument: " + a); usage(); }
  }
  // A hosted listener serves a folder of graphs and needs one. Over stdio the server starts without
  // one too (the client would otherwise just show "failed to start"): it serves run_noodle,
  // price_noodle and noodle_guide, and its initialize instructions say how to add --graphs.
  if (!graphDirs.length && serveSpec !== null) { console.error("--graphs <dir> is required"); usage(); }
  let maxUsd = null;
  if (maxUsdFlag != null) {
    maxUsd = knownUsd(maxUsdFlag);
    if (maxUsd == null || maxUsd <= 0) { console.error("--max-usd expects a positive number"); usage(); }
  }
  const positive = (flag, v) => {
    if (v == null) return null;
    const n = knownUsd(v);
    if (n == null || n <= 0) { console.error(`${flag} expects a positive number`); usage(); }
    return n;
  };
  const chargeUsd = positive("--charge-usd", chargeUsdFlag);
  const xnoUsd = positive("--xno-usd", xnoUsdFlag);
  let serveHost = "127.0.0.1", servePort = 8402;
  if (serveSpec !== null && serveSpec !== "") {
    const m = serveSpec.match(/^(?:([^:]+):)?(\d+)$/);
    if (!m) { console.error(`--serve expects [host:]port, got "${serveSpec}"`); usage(); }
    if (m[1]) serveHost = m[1];
    servePort = Number(m[2]);
  }
  if (chargeUsd != null && serveSpec === null) { console.error("--charge-usd only makes sense with --serve"); usage(); }

  // NEAR mode: explicit operator config only (flags, or the NEAR_* environment).
  const nearMerchant = nearMerchantFlag || process.env.NEAR_MERCHANT || null;
  const nearMode = !!nearMerchant;
  const nearNetwork = nearNetworkFlag || process.env.NEAR_NETWORK || "testnet";
  let nearUsdText = nearUsdFlag ?? process.env.NEAR_USD ?? null;
  let nearSpreadText = nearSpreadFlag ?? process.env.NEAR_SWAP_SPREAD_BPS ?? null;
  const nearMaxDeposit = positive("--near-max-deposit-usd", nearMaxDepositFlag);
  if (!nearMode && (nearNetworkFlag || nearRpcFlag || nearKeyFile || nearUsdFlag || nearMaxDepositFlag || nearSpreadFlag || nearQuoteTtlFlag || nearRefreshFlag || nearPaidRunFlag || nearRateMaxAgeFlag || nearPerClientFlag || nearServeFlag || nearPublicFlag)) {
    console.error("the --near-* options need --near-merchant <account> (or NEAR_MERCHANT)"); usage();
  }
  // stdio already runs anything for its one local user, and a paid listener
  // sells only what it can price safely: the opt-out means nothing there. The
  // NanoUSD door is a paid listener on the same registry, so it is refused too.
  if (allowUnsafeGraphs && (serveSpec === null || chargeUsd != null || nearMode || (nanusdServeFlag ?? process.env.NANUSD_SERVE ?? null) !== null)) {
    console.error("--allow-unsafe-graphs only applies to a free --serve listener (no --charge-usd, no --near-merchant, no --nanusd-serve)"); usage();
  }
  // Two listeners, one wallet queue and one NEAR ledger. A separate wallet
  // process for the NEAR hostname would race the existing Nano account.
  const nearServeSpec = nearServeFlag ?? process.env.NEAR_SERVE ?? null;
  const nearPublicUrl = nearPublicFlag ?? process.env.NEAR_PUBLIC_URL ?? null;
  let nearServeHost = "127.0.0.1", nearServePort = null;
  if (nearServeSpec !== null) {
    const m = nearServeSpec.match(/^(?:([^:]+):)?(\d+)$/);
    if (!nearMode || !m || Number(m[2]) < 1 || Number(m[2]) > 65535 || !nearPublicUrl) {
      console.error("--near-serve (NEAR_SERVE) needs --near-merchant, [host:]port (1-65535), and --near-public-url (NEAR_PUBLIC_URL)"); usage();
    }
    nearServeHost = m[1] || nearServeHost;
    nearServePort = Number(m[2]);
    if (nearServePort === servePort && nearServeHost === serveHost) { console.error("--near-serve must use a different listener from --serve"); usage(); }
  }
  if (nearPublicUrl != null) {
    let u;
    try { u = new URL(nearPublicUrl); } catch { /* rejected below */ }
    if (!nearMode || !nearServePort || !u || !["https:", "http:"].includes(u.protocol) || u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
      console.error("--near-public-url (NEAR_PUBLIC_URL) must be an HTTP(S) origin and needs --near-serve"); usage();
    }
  }
  // NanoUSD door: its own listener, its own route — never composed with
  // NEAR (the rail router still seats exactly one composition rail on the
  // main listener; this door wraps the registry with the NanoUSD gate
  // directly). Config only: the rail flag ships OFF (see src/nanusd/host.mjs).
  const nanusdServeSpec = nanusdServeFlag ?? process.env.NANUSD_SERVE ?? null;
  const nanusdPublicUrl = nanusdPublicFlag ?? process.env.NANUSD_PUBLIC_URL ?? null;
  let nanusdServeHost = "127.0.0.1", nanusdServePort = null;
  if (nanusdServeSpec !== null) {
    const m = String(nanusdServeSpec).match(/^(?:([^:]+):)?(\d+)$/);
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535 || !nanusdPublicUrl) {
      console.error("--nanusd-serve (NANUSD_SERVE) needs [host:]port (1-65535) and --nanusd-public-url (NANUSD_PUBLIC_URL)"); usage();
    }
    nanusdServeHost = m[1] || nanusdServeHost;
    nanusdServePort = Number(m[2]);
    if (nanusdServePort === servePort && nanusdServeHost === serveHost) { console.error("--nanusd-serve must use a different listener from --serve"); usage(); }
    if (nearServePort && nanusdServePort === nearServePort && nanusdServeHost === nearServeHost) { console.error("--nanusd-serve must use a different listener from --near-serve"); usage(); }
  }
  if (nanusdPublicUrl != null) {
    let u;
    try { u = new URL(nanusdPublicUrl); } catch { /* rejected below */ }
    if (!nanusdServePort || !u || !["https:", "http:"].includes(u.protocol) || u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
      console.error("--nanusd-public-url (NANUSD_PUBLIC_URL) must be an HTTP(S) origin and needs --nanusd-serve"); usage();
    }
  }

  let nearQuoteTtlMin = 30, nearRefreshS = 60, nearPaidRunMin = null, nearRateMaxAgeMin = 30, nearQuotesPerClient = 20;
  if (nearMode) {
    if (serveSpec === null) { console.error("--near-merchant only makes sense with --serve (NEAR payments are for a hosted server)"); usage(); }
    if (nearNetwork !== "testnet" && nearNetwork !== "mainnet") { console.error(`--near-network must be testnet or mainnet, got "${nearNetwork}"`); usage(); }
    if (nearUsdText != null) positive("--near-usd", nearUsdText);
    const ttl = nearQuoteTtlFlag ?? process.env.NEAR_QUOTE_TTL_MIN ?? null;
    if (ttl != null) {
      nearQuoteTtlMin = Number(ttl);
      if (!Number.isInteger(nearQuoteTtlMin) || nearQuoteTtlMin < 1 || nearQuoteTtlMin > 120) { console.error("--near-quote-ttl-min expects a whole number of minutes from 1 to 120"); usage(); }
    }
    const paidRun = nearPaidRunFlag ?? process.env.NEAR_PAID_RUN_WINDOW_MIN ?? null;
    if (paidRun != null) {
      nearPaidRunMin = Number(paidRun);
      if (!Number.isInteger(nearPaidRunMin) || nearPaidRunMin < 1 || nearPaidRunMin > 1440) { console.error("--near-paid-run-window-min expects a whole number of minutes from 1 to 1440"); usage(); }
    }
    const rs = nearRefreshFlag ?? process.env.NEAR_RATES_REFRESH_S ?? null;
    if (rs != null) {
      nearRefreshS = Number(rs);
      if (!Number.isInteger(nearRefreshS) || nearRefreshS < 0 || nearRefreshS > 86_400) { console.error("--near-rates-refresh-s expects a whole number of seconds from 0 to 86400 (0 disables)"); usage(); }
    }
    const age = nearRateMaxAgeFlag ?? process.env.NEAR_RATE_MAX_AGE_MIN ?? null;
    if (age != null) {
      nearRateMaxAgeMin = Number(age);
      // At least 5: a live price may already be five minutes old when it is verified.
      if (!Number.isInteger(nearRateMaxAgeMin) || nearRateMaxAgeMin < 5 || nearRateMaxAgeMin > 1440) { console.error("--near-rate-max-age-min expects a whole number of minutes from 5 to 1440"); usage(); }
    }
    const perClient = nearPerClientFlag ?? process.env.NEAR_QUOTES_PER_CLIENT ?? null;
    if (perClient != null) {
      nearQuotesPerClient = Number(perClient);
      if (!Number.isInteger(nearQuotesPerClient) || nearQuotesPerClient < 0 || nearQuotesPerClient > 1000) { console.error("--near-quotes-per-client expects a whole number from 0 to 1000 (0 turns the per-client limits off)"); usage(); }
    }
  }

  // --out-ttl: auto-delete generated media older than N hours (fractions allowed; 0 disables).
  // Default differs by mode: a hosted --serve server must not hoard customers' generations, so
  // it defaults to 24h; a local stdio user saved those files to their own disk on purpose, so
  // it defaults OFF (but honors the flag if they pass it). 24h is deliberately the same window
  // as the charge gate's RETAIN_MS: a paid quote's cached result references /out/ URLs and is
  // replayable for 24h, so keeping media 24h keeps replay links alive exactly that long.
  // Lowering --out-ttl below 24h in charge mode means replayed results may point at deleted files.
  const serveMode = serveSpec !== null;
  let outTtlHours;
  if (outTtlFlag != null) {
    outTtlHours = Number(outTtlFlag);
    if (!Number.isFinite(outTtlHours) || outTtlHours < 0) { console.error("--out-ttl expects a non-negative number of hours (0 disables)"); usage(); }
  } else {
    outTtlHours = serveMode ? 24 : 0;
  }
  const outTtlMs = outTtlHours > 0 ? outTtlHours * 60 * 60 * 1000 : 0;

  // key precedence: --key > --env-file > NANOGPT_API_KEY (mirrors the nanoodle CLI)
  let apiKey = keyFlag ?? process.env.NANOGPT_API_KEY;
  let backupKey = process.env.NANOGPT_FALLBACK_API_KEY?.trim();
  // wallet material: --env-file > environment; never argv (it leaks via `ps`)
  let nanoSeed = process.env.NANO_SEED, nanoKey = process.env.NANO_PRIVATE_KEY;
  let workUrl = workRpcFlag || process.env.NANO_WORK_URL || null;
  let workKey = process.env.NANO_WORK_KEY || null;
  let nanoWs = nanoWsFlag || process.env.NANO_WS_URL || null;
  // The terms new NEAR/USDC quotes are sold on: the environment, or --env-file, which wins.
  let saleTermsText = process.env.NANOODLE_SALE_TERMS;
  // The rails besides NEAR that sell custom graphs (run_noodle): the environment, or --env-file, which wins.
  let customRailsText = process.env.NANOODLE_CUSTOM_RAILS;
  // The model provider's refund accounts the operator names (custom graphs sold for Nano only).
  let providerSourcesText = process.env.NANOODLE_PROVIDER_REFUND_SOURCES;
  let envText = null;
  if (envFile) {
    try { envText = await readFile(envFile, "utf8"); }
    catch (e) { console.error(`--env-file: cannot read ${envFile}: ${e.message}`); process.exit(1); }
    const entry = (name) => envFileEntry(envText, name);
    const fileKey = entry("NANOGPT_API_KEY");
    const fileBackupKey = entry("NANOGPT_FALLBACK_API_KEY");
    if (fileKey && keyFlag == null) apiKey = fileKey;
    backupKey = fileBackupKey ?? backupKey;
    nanoSeed = entry("NANO_SEED") ?? nanoSeed;
    nanoKey = entry("NANO_PRIVATE_KEY") ?? nanoKey;
    if (!workRpcFlag) workUrl = entry("NANO_WORK_URL") ?? workUrl;
    workKey = entry("NANO_WORK_KEY") ?? workKey;
    if (!nanoWsFlag) nanoWs = entry("NANO_WS_URL") ?? nanoWs;
    // Pinned NEAR-rail values: a flag wins, then the env file, then the environment (SIGHUP re-reads the file).
    if (nearUsdFlag == null) nearUsdText = entry("NEAR_USD") ?? nearUsdText;
    if (nearSpreadFlag == null) nearSpreadText = entry("NEAR_SWAP_SPREAD_BPS") ?? nearSpreadText;
    if (nearMode && nearUsdText != null) positive("--near-usd (NEAR_USD)", nearUsdText);
    saleTermsText = entry("NANOODLE_SALE_TERMS") ?? saleTermsText;
    // The file's LAST entry wins, an empty one included: `NANOODLE_CUSTOM_RAILS=` turns custom graphs
    // off for Nano even when the environment, or an earlier line of the file, turns them on, so a
    // file edited by appending a line means what its last line says (envFileEntry would read the
    // first entry with a value, and an empty one as none).
    customRailsText = envFileLastEntry(envText, "NANOODLE_CUSTOM_RAILS") ?? customRailsText;
    providerSourcesText = envFileLastEntry(envText, "NANOODLE_PROVIDER_REFUND_SOURCES") ?? providerSourcesText;
    if (!fileKey && !fileBackupKey && entry("NANO_SEED") === undefined && entry("NANO_PRIVATE_KEY") === undefined && !(nearMode && envFileHasEntry(envText, "NEAR_PRIVATE_KEY"))) {
      console.error(`--env-file: no NanoGPT API key or wallet credential entry in ${envFile}`);
      process.exit(1);
    }
  }
  if (nearMode && nearSpreadText != null && !(/^\d{1,4}$/.test(String(nearSpreadText).trim()) && Number(String(nearSpreadText).trim()) <= 2000)) {
    console.error("--near-swap-spread-bps (NEAR_SWAP_SPREAD_BPS): the swap spread must be a whole number of basis points from 0 to 2000"); usage();
  }
  // The terms new NEAR/USDC quotes are sold on (src/sale/terms.mjs): exact-1 unless the
  // operator sets deposit-1. Read once, here; every record keeps the terms it was sold on.
  // A value that names no terms is a typo in this server's configuration, not a chain that is
  // down: it stops the server before any RPC, with both rails on too (where a NEAR startup
  // problem otherwise leaves the Nano rail serving with NEAR off).
  let saleTerms = null;
  if (nearMode) {
    const { saleTermsSetting } = await import("../src/sale/terms.mjs");
    try { saleTerms = saleTermsSetting(saleTermsText); }
    catch (e) { console.error("nanoodle-mcp: " + e.message); process.exit(1); }
  }
  // NANOODLE_CUSTOM_RAILS=nano (src/sale/terms.mjs customRailsSetting): the Nano rail sells custom
  // graphs too, through the same sale core as NEAR. Unset, nothing about the Nano rail changes.
  // A value that names no rail stops a server with the Nano rail here, as a bad NANOODLE_SALE_TERMS
  // does. Any other server (stdio, a free --serve listener, NEAR alone) has no Nano rail for it to
  // change: it says once that the setting is ignored, and starts, whatever the value.
  let customRails = new Set();
  if (customRailsText != null && customRailsText !== "") {
    if (chargeUsd == null) {
      console.error("nanoodle-mcp: NANOODLE_CUSTOM_RAILS is ignored: it applies only to the Nano rail (--charge-usd)");
    } else {
      const { customRailsSetting } = await import("../src/sale/terms.mjs");
      try { customRails = customRailsSetting(customRailsText); }
      catch (e) { console.error("nanoodle-mcp: " + e.message); process.exit(1); }
    }
  }
  const nanoSellsCustom = customRails.has("nano") && chargeUsd != null;
  // NANOODLE_PROVIDER_REFUND_SOURCES (gate.mjs providerRefundSourcesSetting): read only where the Nano
  // rail sells custom graphs, where a provider's refund could land on a quote's amount.
  let providerRefundSources = [];
  if (providerSourcesText != null && providerSourcesText.trim() !== "") {
    if (!nanoSellsCustom) {
      console.error("nanoodle-mcp: NANOODLE_PROVIDER_REFUND_SOURCES is ignored: it applies only with NANOODLE_CUSTOM_RAILS=nano and --charge-usd");
    } else {
      const { providerRefundSourcesSetting } = await loadGateMod();
      try { providerRefundSources = providerRefundSourcesSetting(providerSourcesText); }
      catch (e) { console.error("nanoodle-mcp: " + e.message); process.exit(1); }
    }
  }

  let resolvedOut = resolve(outDir || "./nanoodle-out");
  // stdio: the client picks the working directory, and it may be one nobody can write ("/").
  // Without --out the outputs then go to ~/nanoodle-out, so a paid run never loses its media.
  let stdioOutProblem = null;
  if (serveSpec === null) {
    const chosen = await chooseStdioOutDir({ outFlag: outDir, cwdDefault: "./nanoodle-out" });
    resolvedOut = chosen.dir;
    stdioOutProblem = chosen.problem;
    if (chosen.fellBack) {
      console.error(`nanoodle-mcp: cannot write ${chosen.wanted} (${chosen.wantedProblem}) — the working directory ${process.cwd()} ` +
        `is not writable, so outputs go to ${chosen.dir} (pass --out <dir> to choose)`);
    } else if (chosen.problem) {
      console.error(`nanoodle-mcp: warning — cannot write --out ${chosen.dir} (${chosen.problem}); ` +
        "tool calls are refused before they run until it is writable");
    }
  }
  const maintenance = serveSpec === null ? null : createMaintenanceBarrier(maintenanceConfig());
  return maintenance ? maintenance.start(initialize, { onWait: () => console.error("nanoodle-mcp: startup paused; waiting for a process-bound operator permit") }) : initialize();

  async function initialize(nanoCheckpoint = null) {
    const httpServers = [];
    let gate = null, near = null, marketService = null, usageWriter = null;
    let recordNanoHandoff = null;
    const moneyState = () => moneyStateStatus([gate?.persistenceStatus(), near?.persistenceStatus(), marketService?.persistenceStatus(), usageWriter?.status(), near?.usageStatus()]);
    if (maintenance) {
      const startup = new Promise(resolve => { finishStartup = resolve; });
      // The startup scope counts initialization; callbacks still need admission.
      const startupLifetime = startup;
      serviceLifecycle = createServiceLifecycle({ maintenance, startup: startupLifetime, servers: () => httpServers,
        market: () => marketService,
        stopPayments: async () => { await Promise.all([gate?.stop(), near?.watcher.stop()]); },
        storageHealthy: () => { const state = moneyState(); return state.ok && state.pendingWrites === 0; },
        recordDrain: () => recordNanoHandoff?.(),
        log: line => console.error("nanoodle-mcp: " + line) });
      for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
        serviceLifecycle.stop(signal).then(({ exitCode }) => process.exit(exitCode), () => {
          console.error("nanoodle-mcp: shutdown could not be qualified"); process.exit(1);
        });
      });
    }
    const paidFunding = serveSpec !== null && (chargeUsd != null || nearMode);
    if (backupKey && (!paidFunding || apiKey || !(nanoKey || nanoSeed))) {
      console.error("nanoodle-mcp: NANOGPT_FALLBACK_API_KEY requires hosted payments and a Nano wallet as the primary model funding source");
      process.exit(1);
    }
    const marketEnabled = serveSpec !== null && !!(process.env.MARKET_AGENTS_FILE || process.env.MARKET_AGENT_TOKEN_FILE || process.env.MARKET_AGENT_TOKEN);
    // A configured rail/worker that failed initialization cannot qualify a
    // maintenance handoff. Runtime funding still observes the active writers.
    const maintenanceMoneyState = () => moneyStateStatus([
      ...(chargeUsd != null ? [gate?.persistenceStatus(), usageWriter?.status()] : []),
      ...(nearMode ? [near?.persistenceStatus(), near?.usageStatus()] : []),
      ...(marketEnabled ? [marketService?.persistenceStatus()] : []),
    ], { requireAll: true });
    const guardedFunding = paidFunding || marketEnabled;
    const checkpointFile = guardedFunding && process.env.NANOODLE_STATE_POLICY && process.env.NANOODLE_MAINTENANCE_STARTUP_FILE
      ? join(canonicalStatePath(resolvedOut), "nano-wallet-checkpoint.json") : null;
    let fundingSources = null;
    let writerLocks = null;
    // The wallet exists for two independent jobs: paying NanoGPT x402 invoices when
    // there's no API key (a key always wins for runs, matching the library), and — in
    // --charge-usd mode — receiving callers' payments and sending refunds/payouts.
    // NEAR creator payouts share that wallet too, including API-key-funded runs.
    let wallet = null;
    if ((nanoKey || nanoSeed) && (!apiKey || chargeUsd != null || nearMode)) {
      try {
        const { createNanoWallet, resolveWalletKey } = await loadWalletMod();
        if (guardedFunding) {
          const [{ createHostedFundingSources }, { defaultStateDir }] = await Promise.all([
            import("../src/hosted-funding.mjs"), import("../src/market/service.mjs"),
          ]);
          fundingSources = createHostedFundingSources({ nanoFile: join(resolvedOut, "gate-state.json"),
            nearFile: join(resolvedOut, "near-state.json"), marketRoot: resolve(process.env.MARKET_STATE_DIR || defaultStateDir()) });
        }
        wallet = createNanoWallet({
          secretKey: resolveWalletKey({ privateKey: nanoKey, seed: nanoSeed }),
          rpcUrl: nanoRpcFlag || process.env.NANO_RPC_URL || undefined,
          rpcReserveUrl: guardedFunding ? process.env.NANO_RPC_READ_RESERVE_URL : undefined,
          rpcStandby: guardedFunding ? { url: process.env.NANO_RPC_STANDBY_URL,
            requestsPerMinute: process.env.NANO_RPC_STANDBY_REQUESTS_PER_MINUTE } : undefined,
          workUrl,
          workKey,
          localWork: !noLocalWork,
          maxUsd,
          maintenance,
          fundingLiabilities: context => fundingSources ? fundingSources.liabilitiesRaw(context) : 0n,
          nanoTransferClaimed: (hash, id) => fundingSources?.nanoTransferClaimed(hash, id) === true,
          // Any provider invoice paid from a hosted checkout wallet needs a
          // reservation, including when model calls normally use an API key.
          requireFunding: paidFunding,
          protectTransfers: guardedFunding,
          verifyRpcReads: guardedFunding,
          trustOwnedPrimary: process.env.NANO_RPC_TRUST_OWNED_PRIMARY === "1",
          checkpointFile,
          fundingReportFile: guardedFunding ? join(resolvedOut, "funding-health.json") : null,
          assertWriter: () => {
            if (!writerLocks) throw Error("Payment writer protection not acquired");
            writerLocks.assertHeld();
          },
          log: (line) => console.error("nanoodle-mcp: " + line),
        });
      } catch (e) { console.error("nanoodle-mcp: " + e.message); process.exit(1); }
    }
    if (apiKey && (nanoKey || nanoSeed) && chargeUsd == null && !nearMode) {
      console.error("nanoodle-mcp: both an API key and a Nano wallet are configured — using the key (wallet ignored)");
    }
    if (chargeUsd != null && !wallet) {
      console.error("nanoodle-mcp: --charge-usd needs a Nano wallet (NANO_SEED or NANO_PRIVATE_KEY, env or --env-file) " +
        "to receive payments and send refunds");
      process.exit(1);
    }

    if (nearMode && !apiKey && !wallet) {
      console.error("nanoodle-mcp: --near-merchant needs a NanoGPT funding source to run the workflows it sells — " +
        "NANOGPT_API_KEY (env, --key or --env-file) or a Nano wallet (NANO_SEED / NANO_PRIVATE_KEY)");
      process.exit(1);
    }

    // createNanoWallet only constructs callbacks. Lock before invoking any of
    // them, loading tools, sweeping files, resuming ledgers or starting workers.
    // Account locks also cover another output directory or a stdio wallet client.
    let marketRoot = null;
    if (marketEnabled) {
      const { defaultStateDir } = await import("../src/market/service.mjs");
      marketRoot = resolve(process.env.MARKET_STATE_DIR || defaultStateDir());
    }
    const writerResources = [
      ...(wallet ? [`nano:${wallet.address}`] : []),
      ...(nearMode ? [`near:${nearNetwork}:${nearMerchant}`] : []),
      ...(guardedFunding ? [`state:${canonicalStatePath(resolvedOut)}`] : []),
      ...(marketRoot ? [`market:${canonicalStatePath(marketRoot)}`] : []),
    ];
    if (writerResources.length) {
      writerLocks = acquireWriterLocks({ resources: writerResources });
      process.once("exit", writerLocks.close); // Never release while asynchronous work drains.
    }
    let requiredState = null;
    if (process.env.NANOODLE_STATE_POLICY) {
      let marketHandles = marketEnabled ? [""] : [];
      if (marketEnabled && process.env.MARKET_AGENTS_FILE) {
        try {
          const catalog = JSON.parse(await readFile(process.env.MARKET_AGENTS_FILE, "utf8"));
          marketHandles = catalog.agents.map(a => a.handle);
        } catch { throw Error("Cannot read Market catalog for required payment state policy"); }
      }
      requiredState = verifyStartupState({ policyFile: process.env.NANOODLE_STATE_POLICY, outDir: resolvedOut,
        nanoAddress: wallet?.address ?? null, chargeNano: chargeUsd != null,
        nearMerchant, nearNetwork, marketRoot, marketHandles });
      fundingSources?.requireFiles(requiredState.files);
      console.error(`nanoodle-mcp: required payment state verified (${requiredState.files.length} files)`);
    }
    if (checkpointFile && wallet) await wallet.ops.loadRestartCheckpoint(nanoCheckpoint);
    else if (nanoCheckpoint) {
      if (!wallet || !guardedFunding) throw Error("Startup permit requires an active guarded Nano wallet");
      await wallet.ops.verifyCheckpoint(nanoCheckpoint);
    }
    if (maintenance && guardedFunding && wallet) {
      recordNanoHandoff = () => {
        const { token, operation, revision } = maintenance.snapshot();
        if (!token) return; // A normal SIGTERM has no operator handoff request.
        writerLocks.assertHeld();
        const checkpoint = selectNanoCheckpoint(wallet.ops.checkpoint(), wallet.address);
        const request = { v: 1, token, operation, revision };
        writePrivateStateSync(join(resolvedOut, "nano-handoff.json"),
          JSON.stringify({ v: 1, request, process: maintenanceProcessIdentity(), checkpoint }) + "\n");
      };
    }

    const publicBase = (publicUrlFlag || `http://${serveHost === "0.0.0.0" ? "127.0.0.1" : serveHost}:${servePort}`).replace(/\/+$/, "");
    if (chargeUsd != null && serveHost === "0.0.0.0" && !publicUrlFlag) {
      console.error("nanoodle-mcp: warning — charging on 0.0.0.0 without --public-url: pay links will point at 127.0.0.1");
    }

    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    // stdio: make a missing graphs folder (its parent must exist), and load the folders that can be read.
    if (serveSpec === null) {
      for (const dir of graphDirs) {
        const state = await prepareGraphDir(dir);
        if (state === "created") console.error(`nanoodle-mcp: created ${resolve(dir)} — save workflows there from the nanoodle editor (Save downloads a .json file)`);
        else if (state === "missing") console.error(`nanoodle-mcp: --graphs ${resolve(dir)} does not exist and its parent folder does not either; serving the built-in tools until it appears`);
        else if (state.startsWith("cannot create")) console.error(`nanoodle-mcp: --graphs ${resolve(dir)} does not exist and ${state}; serving the built-in tools until it appears`);
        else if (state !== "exists") console.error(`nanoodle-mcp: cannot read --graphs ${resolve(dir)} (${state}); serving the built-in tools until it can be read`);
      }
    }
    const toolOptions = {
      apiKey,
      payment: wallet && !apiKey ? wallet.payment : undefined,
      backupKey,
      authorizeBackup: wallet?.ops.authorizeBackup,
      baseUrl: process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN,
      outDir: resolvedOut,
      publicBase: serveSpec !== null ? publicBase : null,
      // hosted is billing (--charge-usd). remote is the HTTP transport: every
      // --serve listener refuses local paths and short links, and runs a
      // caller's graph only after the same safety check a NEAR-paid server
      // applies, whether or not it charges. Only stdio reads files on this machine.
      hosted: chargeUsd != null,
      remote: serveSpec !== null,
      allowUnsafeGraphs,
    };
    const loadGraphs = async () => loadTools({ ...toolOptions, dirs: serveSpec === null ? await readableGraphDirs(graphDirs) : graphDirs });
    // The signature is taken before the load, so a file saved during it is picked up by the next check.
    const graphsAtStart = serveSpec === null ? await graphDirsSignature(graphDirs) : null;
    let registry = await loadGraphs();

    // With several dirs in play, a bare filename is ambiguous — qualify it with its dir.
    const multiDir = graphDirs.length > 1;
    const label = (rec) => (multiDir ? join(rec.dir, rec.file) : rec.file);
    const dirList = graphDirs.map((d) => resolve(d)).join(", ");
    for (const f of registry.failures) {
      console.error(`nanoodle-mcp: skipping ${label(f)}: ${f.reason}`);
    }
    // A NEAR-paid server sells run_noodle (custom workflows), so it may start with no saved graphs.
    // stdio always starts (see src/stdio-graphs.mjs); it says what is missing below.
    if (!registry.tools.length && !nearMode && serveSpec !== null) {
      console.error(`nanoodle-mcp: no runnable graphs in ${dirList} — ` +
        (registry.failures.length
          ? "every .json file was skipped (reasons above)."
          : "no .json files found. Save workflows into that directory from the nanoodle editor (its Save button downloads a .json file)."));
      process.exit(1);
    }
    if (!apiKey && !wallet) {
      console.error("nanoodle-mcp: warning — no NanoGPT API key (NANOGPT_API_KEY / --key / --env-file) " +
        "and no x402 wallet (NANO_SEED / NANO_PRIVATE_KEY); tool calls that hit the API will fail");
    }
    // Local-media tools (resize/vframes/combine/audio) fall back to ffmpeg for formats
    // the pure-JS path can't handle. Missing on a server = mid-run failures (auto-refunded
    // in charge mode). Warn once at boot, naming the at-risk tools, instead of per call.
    await warnIfFfmpegMissing(registry.tools);
    // Hand the public model catalog to every graph's Workflow so the library's
    // catalog-driven payload limits apply — variations clamped to the model's real
    // max_output_images, refs to max_input_images — instead of the MCP paying for
    // whatever the graph asked for. Charge mode gets this from its own hourly
    // estimate refresh below (same fetch, also priced), so only do it here.
    // Best-effort: no catalog just means no clamp, exactly as before.
    if (chargeUsd == null && !nearMode) {
      const catalogOpts = {
        baseUrl: process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN,
        log: (line) => console.error("nanoodle-mcp: " + line),
      };
      // Fire-and-forget: the catalog is an optimization, and Workflow reads
      // `catalog` at run time, so it can land after the server is already
      // answering. Awaiting it would put a slow endpoint between the client and
      // server startup — MCP clients time out a launch long before a fetch does.
      attachCatalogs(registry, catalogOpts).then(
        (c) => { if (Object.keys(c).length) console.error(`nanoodle-mcp: model catalog loaded (${Object.keys(c).sort().join(", ")}) — payload limits apply`); },
        () => {});
      // Long-lived stdio servers shouldn't run all week on boot-time limits.
      const catTimer = setInterval(
        () => attachCatalogs(registry, { ...catalogOpts, maxAgeMs: 0 }).catch(() => {}),
        60 * 60 * 1000);
      if (catTimer.unref) catTimer.unref();
    }
    if (wallet) {
      console.error(`nanoodle-mcp: wallet mode (accountless x402) — paying from ${wallet.address}` +
        (maxUsd != null ? `, capped at $${maxUsd}/call` : ", no per-call cap (--max-usd)") +
        (workUrl ? `, work via ${redactUrl(workUrl)}${workKey ? " (keyed)" : ""}` : ""));
    }

    console.error(`nanoodle-mcp ${pkg.version}: serving ${registry.tools.length} tool(s)${graphDirs.length ? ` from ${dirList}` : ""}`);
    for (const t of registry.tools) console.error(`  - ${t.name} (${label(t)}): ${t.description}`);
    if (nearMode) {
      console.error("  - run_noodle: custom workflows enabled (NEAR-paid" + (nanoSellsCustom ? " and Nano-paid (NANOODLE_CUSTOM_RAILS=nano)" : "") +
        ", allowlisted nodes); price_noodle and noodle_guide are free");
    } else if (serveSpec === null) {
      console.error("  - run_noodle: runs any nanoodle share link or custom graph on the fly (always available)");
    } else if (chargeUsd == null && allowUnsafeGraphs) {
      console.error("  - run_noodle: runs any caller graph, safety checks OFF (--allow-unsafe-graphs); no local files, no short links");
      console.error(`nanoodle-mcp: WARNING — --allow-unsafe-graphs: anyone who can reach ${serveHost}:${servePort} can make this machine ` +
        "POST to any address it can reach (loopback services, your LAN, cloud metadata) and read the reply, through an endpoint node. " +
        "Use it only on a trusted network, never on the open internet or behind a public proxy.");
    } else if (chargeUsd == null) {
      console.error("  - run_noodle: runs share links and custom graphs that pass the paid-server safety checks (allowlisted nodes, no local files, no short links)");
    } else if (nanoSellsCustom) {
      console.error("  - run_noodle: custom workflows sold for Nano on exact-1 terms (NANOODLE_CUSTOM_RAILS=nano, allowlisted nodes); price_noodle and noodle_guide are free");
    } else {
      console.error("  - run_noodle: not sold for Nano — custom workflows are sold on the NEAR / USDC rail (--near-merchant)");
    }

    // Privacy backstop: delete generated media once it's older than the TTL, so a hosted
    // server stops hoarding customers' artifacts. Runs in both transports (off by default in
    // stdio unless --out-ttl was passed); the interval is unref()'d, so it never holds the
    // process open on its own.
    if (outTtlMs > 0) {
      // A local --out may be a folder of the user's own media: there only this server's own file names go.
      startSweeper({ dir: resolvedOut, ttlMs: outTtlMs, generatedOnly: serveSpec === null, log: (line) => console.error("nanoodle-mcp: " + line) });
      console.error(`nanoodle-mcp: --out-ttl ${outTtlHours}h — generated media in ${resolvedOut} is deleted after ${outTtlHours}h`);
    }

    if (serveSpec === null) {
      if (maxUsd != null && !wallet) {
        console.error("nanoodle-mcp: warning — --max-usd caps wallet-mode invoices only; with an API key it limits nothing " +
          "(the key's own balance is the limit)");
      }
      const catalogOpts = { baseUrl: process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN, log: (line) => console.error("nanoodle-mcp: " + line) };
      const graphTools = () => registry.tools.filter((t) => t.wf).length;
      if (!graphDirs.length) {
        console.error("nanoodle-mcp: no --graphs folder given — serving only run_noodle, price_noodle and noodle_guide. " +
          "Add --graphs <dir> (e.g. --graphs ~/noodles) to serve saved workflows as tools.");
      } else if (!graphTools()) {
        console.error(`nanoodle-mcp: no saved workflows in ${dirList} yet — save one there from the nanoodle editor ` +
          "(Save downloads a .json file); it becomes a tool without a restart");
      }
      // What the agent is told at initialize: only what is missing right now, in the words it can act on.
      const instructions = () => {
        const lines = [];
        if (!graphDirs.length) {
          lines.push("This nanoodle-mcp server was started without --graphs, so none of the user's saved workflows are tools here. " +
            "To add them, add `--graphs <folder>` to this server's command (for example `npx -y nanoodle-mcp --graphs ~/noodles`) " +
            "and save workflows into that folder from the nanoodle.com editor (its Save button downloads a .json file).");
        } else if (!graphTools()) {
          lines.push(`No saved workflows are loaded yet from ${dirList}. To add one, open a workflow in the nanoodle.com editor, ` +
            "click Save, and put the downloaded .json file in that folder: it becomes a tool here within a few seconds, with no restart.");
        }
        if (registry.failures.length) {
          const cut = (t) => (t.length > 160 ? t.slice(0, 157) + "..." : t);
          lines.push(`${registry.failures.length === 1 ? "One file" : `${registry.failures.length} files`} in the --graphs folders could not be loaded as workflows: ` +
            registry.failures.slice(0, 5).map((f) => `${label(f)} (${cut(f.reason)})`).join("; ") + (registry.failures.length > 5 ? "; …" : "") + ".");
        }
        if (!apiKey && !wallet) {
          lines.push("No NanoGPT API key is set, so tools that call models fail until one is. Set NANOGPT_API_KEY in this server's " +
            "environment (the \"env\" of its entry in the MCP client's config, or `claude mcp add nanoodle --env NANOGPT_API_KEY=<key> -- …`), " +
            "or start it with --env-file <file>. Keys come from https://nano-gpt.com. price_noodle and noodle_guide work without one.");
        }
        if (stdioOutProblem) {
          lines.push(`This server cannot write its output folder ${resolvedOut} (${stdioOutProblem}), so it refuses runs until that is fixed: ` +
            "start it with --out <a writable folder>.");
        }
        if (lines.length && !graphTools()) {
          lines.push("Meanwhile run_noodle runs any nanoodle share link or a graph you compose (noodle_guide explains the format, price_noodle prices it for free).");
        }
        return lines.length ? lines.join("\n\n") : undefined;
      };
      // Refused before anything runs or spends: a run whose outputs cannot be saved loses what it paid for.
      const FREE_TOOLS = new Set(["price_noodle", "noodle_guide"]);
      const outDirReady = async (params) => {
        const name = params && typeof params === "object" ? params.name : null;
        if (FREE_TOOLS.has(name)) return null;
        const problem = await outDirProblem(resolvedOut);
        if (!problem) return null;
        return { content: [{ type: "text", text: `Nothing was run or spent: this server cannot save outputs to ${resolvedOut} (${problem}). ` +
          "Restart it with --out <a folder it can write> (in the MCP client's config for this server)." }], isError: true };
      };
      let watcher = null;
      const runTool = withUnpaidSalvage((params, ctx) => registry.callTool(params, ctx).then(({ costUsd, costExact, textOutput, ...r }) => r));
      const srv = serveMcp({
        name: "nanoodle-mcp",
        version: pkg.version,
        instructions,
        listTools: () => registry.listTools(),
        // A client that lists again sees a workflow saved a moment ago, before the next poll.
        refreshCosts: async () => { await watcher?.check(); await registry.refreshCosts(); },
        // strip the gate-facing sidecars (costUsd, costExact, textOutput) — stdio clients get pure MCP content.
        // stdio stays on the registry's own path (its user is the operator: local files and short links
        // work), and takes only the salvage: a run that fails after some steps finished returns their
        // outputs, then the error (src/sale/salvage.mjs; a saved tool returns only its final outputs).
        callTool: async (params, ctx) => (await outDirReady(params)) ?? runTool(params, ctx),
      });
      // A run's observed cost lands in the tool's description — tell the client to re-list.
      registry.onToolsChanged = () => srv.notify("notifications/tools/list_changed");
      // Workflows saved, changed or removed in the --graphs folders while the server runs: load the
      // folders again and swap the registry. A call already running keeps the registry it started on.
      watcher = !graphDirs.length ? null : watchGraphDirs({
        dirs: graphDirs,
        initial: graphsAtStart,
        log: (line) => console.error("nanoodle-mcp: " + line),
        onChange: async () => {
          const next = await loadGraphs();
          for (const f of next.failures) console.error(`nanoodle-mcp: skipping ${label(f)}: ${f.reason}`);
          for (const p of await graphDirsProblems(graphDirs)) console.error(`nanoodle-mcp: cannot read --graphs ${resolve(p.dir)} (${p.code})`);
          next.onToolsChanged = () => srv.notify("notifications/tools/list_changed");
          registry = next;
          const names = next.tools.filter((t) => t.wf).map((t) => t.name);
          console.error(`nanoodle-mcp: --graphs changed — now serving ${names.length} saved workflow(s)${names.length ? `: ${names.join(", ")}` : ""}`);
          srv.notify("notifications/tools/list_changed");
          await warnIfFfmpegMissing(next.tools);
          attachCatalogs(next, catalogOpts).catch(() => {});
        },
      });
      return;
    }

    /* ---- --serve: MCP over streamable HTTP, optionally charging per call ---- */

    // Long-lived server: have send work ready before the first payment arrives.
    // (Not done in stdio mode — a session that never pays would waste one work per boot.)
    if (wallet) wallet.ops.prewarm();

    // Append-only PAYMENTS LEDGER — the operator's own record of money moving,
    // nothing client-side. It exists only in charge mode: money lifecycle events
    // (quote, paid, refund, change, author_payout) and nothing else. Free serve
    // mode writes NO ledger at all — it moves no money, and run telemetry (which
    // tool ran, timing, and upstream error strings that can quote user content)
    // is deliberately not recorded anywhere on the server.
    let usagePath = null;
    let usageLog = () => {};

    let listTools = () => registry.listTools();
    let callTool;
    let instructions;
    let paymentNote = null;
    let nearInfo = null;
    const catalogOrigin = process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN;
    // The public NanoGPT hosts retired XNO x402. An alternate configured
    // provider may still offer an invoice rate.
    const probeInvoiceRate = !["api.nano-gpt.com", "nano-gpt.com"].includes(URL.parse(catalogOrigin)?.hostname);
    const marketRates = createMarketRateReader({
      stateFile: paidFunding ? join(canonicalStatePath(resolvedOut), "last-market-rates.json") : null,
      assertWriter: () => writerLocks.assertHeld(),
      log: line => console.error("nanoodle-mcp: " + line),
    });
    const nearHealth = nearMode ? { merchant: nearMerchant, network: nearNetwork } : null;
    if (nearMode) {
      try {
        near = await startNearMode({
          registry, merchant: nearMerchant, network: nearNetwork, rpcFlag: nearRpcFlag, keyFile: nearKeyFile,
          envText, envFile, usdText: nearUsdText, usdFlag: nearUsdFlag != null, spreadText: nearSpreadText, spreadFlag: nearSpreadFlag != null,
          xnoUsdText: xnoUsdFlag, quoteTtlMin: nearQuoteTtlMin, paidRunMin: nearPaidRunMin, refreshS: nearRefreshS,
          rateMaxAgeMin: nearRateMaxAgeMin, quotesPerClient: nearQuotesPerClient,
          modelPayment: apiKey ? "api_key" : backupKey ? "wallet_with_key_backup" : wallet ? "wallet" : null,
          nanoOps: wallet?.ops,
          fundingSources, maintenance, nanoSellsCustom,
          requireExistingState: requiredState?.requireExisting === true, probeInvoiceRate, marketRates, saleTerms,
          assertWriter: () => writerLocks.assertHeld(),
          maxDepositUsd: nearMaxDeposit, outDir: resolvedOut, publicBase: nearPublicUrl?.replace(/\/+$/, "") || publicBase, dual: chargeUsd != null,
        });
        ({ listTools, callTool, instructions, paymentNote, nearInfo, usagePath } = near);
        nearHealth.usdc = near.usdc;
        nearHealth.funding = nearInfo.funding;
      } catch (e) {
        // Only reachable with both rails configured (NEAR alone exits inside startNearMode).
        // The Nano rail is the production default; it keeps serving and NEAR stays off until a restart.
        if (chargeUsd == null) throw e;
        near = null;
        console.error(`nanoodle-mcp: NEAR PAYMENTS ARE OFF — ${(e && e.message) || e}`);
        console.error("nanoodle-mcp: the Nano rail is serving normally. Fix the NEAR setting above and restart to turn NEAR on.");
      }
    }
    if (chargeUsd != null) {
      usagePath = join(resolvedOut, "usage.jsonl");
      usageWriter = createMoneyLog({ file: usagePath, maintenance,
        log: line => console.error("nanoodle-mcp: " + line) });
      usageLog = usageWriter.write;
      // Forecast each graph's per-run cost from the public catalog so the FIRST quote
      // for a never-run tool already deposits enough to cover it (change returns the
      // slack). Best-effort — a catalog that won't load just leaves the flat opening
      // deposit in place. Refreshed hourly so estimates track catalog/price changes;
      // the timer is unref()'d so it never holds the process open.
      const catalogBase = process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN;
      const refreshEstimates = () => attachEstimates(registry, {
        baseUrl: catalogBase,
        log: (line) => console.error("nanoodle-mcp: " + line),
      }).then((est) => {
        const n = est ? Object.keys(est).length : 0;
        if (n) console.error(`nanoodle-mcp: cost forecast ready for ${n}/${registry.tools.length} tool(s) — deposits track estimated model cost`);
      }).catch(() => {});
      await refreshEstimates();
      const estTimer = setInterval(refreshEstimates, 60 * 60 * 1000);
      if (estTimer.unref) estTimer.unref();

      const { createChargeGate } = await loadGateMod();
      gate = createChargeGate({
        address: wallet.address,
        ops: wallet.ops,
        usd: chargeUsd,
        validate: (p) => registry.prepareCall(p),
        xnoUsd,
        oracleBase: process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN,
        probeInvoiceRate, marketRates,
        wsUrl: nanoWs,
        publicBase,
        // In-flight money (pending quotes, queued refunds) survives restarts here.
        stateFile: join(resolvedOut, "gate-state.json"),
        requireExistingState: requiredState?.requireExisting === true,
        fundRun: !apiKey ? wallet.ops.withFunding : null,
        canQuote: () => !fundingSources || fundingSources.ready(),
        canFundQuote: fundingSources?.canFundQuote ?? null,
        verifyPaymentReads: guardedFunding,
        log: (line) => console.error("nanoodle-mcp: " + line),
        usage: usageLog, maintenance,
        // The wallet's invoices are the meter's evidence when it pays the model provider: for a saved
        // tool's failed run too (src/sale/tool-failure.mjs).
        fundDebited: !apiKey ? wallet.ops.fundingDebited ?? null : null,
        fundOverBudget: !apiKey ? wallet.ops.fundingOverBudget ?? null : null,
        // Custom graphs for Nano (NANOODLE_CUSTOM_RAILS=nano): priced from the registry's catalogs.
        ...(nanoSellsCustom && {
          customWorkflows: true, catalogBase, providerRefundSources,
          // A step refused only because the XNO price fell since the quote: said as that, not as our estimate.
          fundRateMoved: !apiKey ? wallet.ops.fundingRateMoved ?? null : null,
        }),
      });
      fundingSources?.registerNano(gate.fundingLiabilitiesRaw, gate.nanoTransferClaims);
      if (maintenance) await maintenance.recover(() => gate.resume());
      else await gate.resume();
      const nanoWrapped = gate.wrapRegistry(registry);
      ({ listTools, callTool } = nanoWrapped);
      const nanoInstructions =
        "Every tool on this server is paid per call in Nano (XNO) — no account or API key needed. " +
        "When a tools/call returns PAYMENT REQUIRED it HANGS UP with a payUrl and a watchUrl. " +
        "On that payment link: show your user ONLY the payUrl (QR; confirms on-screen when paid) — never the watch URL or wallet address — " +
        "and IMMEDIATELY open structuredContent.x402.watchUrl yourself (GET /x402/watch/<paymentId>, Accept: text/event-stream; agent-only). " +
        "Wait until that watch stream CLOSES with status paid, done:true, and a next field. " +
        "ONLY THEN call the same tool again with identical arguments plus _payment_id — that tools/call is the RESULTS stream " +
        "(progress heartbeats, then the result). Do not open results while still watching for payment, and do not hold a tools/call open to wait for payment. " +
        "Paying is the consent — nothing to ask the user. " +
        "The amount paid is a DEPOSIT: the real price is the run's actual metered model cost + 20% (the markup goes to the " +
        "workflow's author when its graph names a payout address, and to the operator when it does not), and the difference " +
        "is sent back to the paying wallet as change after the run. " +
        `Quotes expire after 15 minutes. ${TOOL_FAILURE_INSTRUCTIONS} ` + LOST_FILE_TERMS +
        // Custom graphs (NANOODLE_CUSTOM_RAILS=nano) are sold on exact-1 terms: their own failure terms.
        (nanoSellsCustom
          ? " Custom workflows are sold here too: run_noodle runs a graph you compose (design it with noodle_guide, price it free with " +
            "price_noodle). Its quote is the most the run can cost plus 20%; you pay the model cost it actually uses plus 20% and the rest " +
            "comes back after the run. If such a run fails after some steps ran, you pay only those steps' model cost, with no fee, and " +
            "receive what they produced; if no step cost anything, the whole payment is refunded."
          : "");
      instructions = nanoInstructions;
      if (nanoSellsCustom) console.error("nanoodle-mcp: custom workflows (run_noodle) are sold for Nano too, on exact-1 terms (NANOODLE_CUSTOM_RAILS=nano)");
      if (near) {
        // Both rails on one server: a small router sends each call to the gate that issued (or will issue) its quote.
        const { createRailRouter } = await import("../src/rail-router.mjs");
        const router = createRailRouter({ nano: nanoWrapped, near: near.wrapped });
        ({ listTools, callTool } = router);
        instructions =
          "This server accepts two payment rails per call: Nano (XNO) over x402, the default, and native NEAR. " +
          "NANO (default): " + nanoInstructions.replace(/^Every tool on this server is paid per call in Nano \(XNO\) — no account or API key needed\. /, "") +
          " NEAR: " + near.instructions +
          ` A saved tool whose description says it can be paid in NEAR takes "_pay_with": "near" for a NEAR quote; ` +
          (nanoSellsCustom
            ? 'run_noodle (custom workflows), price_noodle and noodle_guide go to NEAR unless the call adds "_pay_with": "nano" (or resumes a pay_ id). '
            : "run_noodle (custom workflows), price_noodle and noodle_guide are NEAR-side tools. ") +
          "A Nano payment id starts with pay_, a NEAR one with nq_; pass the id back unchanged.";
        paymentNote = near.paymentNote;
        usagePath = join(resolvedOut, "usage.jsonl");
      }
    } else if (!near) {
      // Free serve mode writes NO usage.jsonl — no money moves, so there is no
      // payments ledger, and we deliberately don't log run telemetry either
      // (which tool ran, or upstream error text that can quote user content).
      // Strip the gate-facing sidecars (costUsd, costExact, textOutput) so HTTP clients get pure MCP.
      // A caller's run_noodle goes through the sale core with the no-payment port (stage S10): the
      // same check this listener always applied (or none with --allow-unsafe-graphs), binding, no
      // quote, no settlement, nothing written; a failed run returns its finished outputs. Saved tools
      // stay on the registry's path and take only the salvage (their final outputs). The core loads
      // no Nano code, so a key-paid listener still never runs it (tests/gpl-boundary.test.mjs).
      const { unpaidCallTool } = await import("../src/sale/workflow-sale.mjs");
      callTool = unpaidCallTool(registry);
    }

    // Filled in when the Agent Market worker has started (below); until then the route answers 503.
    const marketWebhook = { handle: null };
    let creators = null, creatorPayments = null;
    if (fundingSources) {
      const { startFundingReport } = await import("../src/funding-report.mjs");
      await startFundingReport({ outDir: resolvedOut,
        snapshot: async () => ({ ...await wallet.ops.fundingReport(), creatorReservations: near?.creatorReservations === true }),
        rpcStatus: wallet.ops.fundingReadStatus,
        sources: fundingSources, durableState: moneyState,
        mediaRetentionMs: Number.isFinite(outTtlMs) ? outTtlMs : 0,
        writerProtection: () => {
          writerLocks.assertHeld();
          return { enforced: true, requiredState: requiredState?.requireExisting === true };
        },
        log: line => console.error("nanoodle-mcp: " + line) });
    }
    if (near?.gate.authorPayouts) {
      const [{ createHostedWorkflows }, { createMarketCreatorPayments }] = await Promise.all([
        import("../src/hosted-workflows.mjs"), import("../src/market/creators.mjs"),
      ]);
      creatorPayments = createMarketCreatorPayments({ rates: near.rates, payouts: near.gate.authorPayouts });
      creators = createHostedWorkflows({ dir: join(resolvedOut, "hosted-workflows"), callTool: near.wrapped.callTool,
        mediaBase: registry.publicBase,
        publicBase: (nearServePort ? nearPublicUrl : publicBase).replace(/\/+$/, ""), merchant: nearInfo.merchant,
        network: nearInfo.network, usdc: near.usdc, maxDepositUsd: nearMaxDeposit ?? 2, baseUrl: process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN,
        log: (line) => console.error("nanoodle-mcp: " + line) });
    }
    if (serviceLifecycle.isStopping()) return;
    httpServers.push(await serveHttp({
      host: serveHost,
      port: servePort,
      name: "nanoodle-mcp",
      version: pkg.version,
      listTools,
      refreshCosts: registry.refreshCosts,
      callTool,
      instructions,
      gate,
      nearGate: near?.gate || null,
      nearHealth, nearWatcher: near?.watcher || null, usdc: near?.usdc || null,
      paymentNote,
      rates: near ? near.rates : null,
      toolInfo: registry.tools,
      costs: registry.costs,
      outDir: resolvedOut,
      publicBase,
      marketWebhook,
      creators: !gate ? creators : null, maintenance,
      log: (...a) => console.error(...a),
    }));
    if (nearServePort) {
      // Advertise no runnable tools if merchant verification fails; the Nano
      // endpoint continues serving while the NEAR account awaits funding.
      const unavailable = () => ({ content: [{ type: "text", text: "NEAR payments are unavailable. The merchant account must be funded and its refund key verified before any workflows can run." }], isError: true });
      try {
        httpServers.push(await serveHttp({
          host: nearServeHost, port: nearServePort, name: "nanoodle-mcp", version: pkg.version,
          listTools: near ? near.wrapped.listTools : () => [],
          refreshCosts: registry.refreshCosts,
          callTool: near ? near.wrapped.callTool : unavailable,
          instructions: near ? near.nearInstructions : unavailable().content[0].text,
          paymentNote: near ? near.nearPaymentNote : unavailable().content[0].text,
          nearGate: near?.gate || null, rates: near?.rates || null,
          nearHealth, nearWatcher: near?.watcher || null, usdc: near?.usdc || null,
          allowedOrigins: (process.env.NEAR_PUBLIC_ALIASES || "").split(",").map((s) => s.trim()).filter(Boolean),
          toolInfo: registry.tools, costs: registry.costs, outDir: resolvedOut,
          publicBase: nearPublicUrl.replace(/\/+$/, ""),
          creators, maintenance,
          log: (...a) => console.error(...a),
        }));
        console.error(`nanoodle-mcp: NEAR endpoint ${nearPublicUrl}/mcp on ${nearServeHost}:${nearServePort} — shared Nano funding pool${near ? "" : "; NEAR payments unavailable"}`);
      } catch (e) {
        console.error(`nanoodle-mcp: NEAR endpoint ${nearPublicUrl} could not listen on ${nearServeHost}:${nearServePort}: ${e.message}`);
        console.error("nanoodle-mcp: the primary MCP listener remains available; fix --near-serve and restart to enable the second endpoint.");
      }
    }
    if (nanusdServePort) {
      // The NanoUSD door: front page + llms.txt as soon as it is configured;
      // the gate exists only when the rail flag and config turn it on
      // (src/nanusd/host.mjs). A door problem never takes the other
      // endpoints down.
      try {
        const { nanusdConfig, createNanusdDoor, nanusdWriterResources } = await import("../src/nanusd/host.mjs");
        const nanusdEnv = { ...process.env };
        if (envText) {
          const entry = (name) => envFileEntry(envText, name);
          for (const name of ["NANUSD_RPC_URL", "NANUSD_MERCHANT_SEED", "NANUSD_MERCHANT_KEY", "NANUSD_MERCHANT", "NANOODLE_NANUSD_ENABLED", "NANUSD_OPENING_DEPOSIT_USD"]) {
            const v = entry(name); if (v !== undefined) nanusdEnv[name] = v;
          }
        }
        const doorConfig = nanusdConfig({ serveSpec: nanusdServeSpec, publicUrl: nanusdPublicUrl, env: nanusdEnv });
        // Cost forecasts so the door's first quotes price off the catalog, like the charge gate's.
        await attachEstimates(registry, { baseUrl: catalogOrigin, log: (line) => console.error("nanoodle-mcp: " + line) }).catch(() => {});
        // An active door holds its store and merchant as a payment writer, as the other rails hold
        // theirs: a second process on either would claim and refund the same payments. The hold lasts
        // the process's life (released by the kernel at exit), like the writer locks above.
        const lockWriter = ({ stateDir, merchant }) => {
          const held = acquireWriterLocks({ resources: nanusdWriterResources({ stateDir, merchant, canonical: canonicalStatePath }) });
          process.once("exit", held.close);
          return held;
        };
        // Model steps paid from the Nano wallet (no API key) run inside a budget of each quote's most, as on
        // the Nano and NEAR rails: the wallet's funding scope, priced at an XNO/USD rate this server reads
        // (the Nano rail's, the NEAR rail's, --xno-usd, or else NanoGPT's own x402 invoice pair, read at
        // most once a minute). A run that cannot read one does not start (src/nanusd/sale.mjs).
        let doorFunding = null;
        if (!apiKey && wallet) {
          const { parseUsdNano } = await import("../src/usd.mjs");
          const { probeX402Pair, x402ProbeUrl } = await import("../src/gate.mjs");
          let probed = null;
          const probe = async () => {
            if (probed && Date.now() - probed.at < 60_000) return probed.pair;
            const pair = await probeX402Pair({ fetch: globalThis.fetch, url: x402ProbeUrl(catalogOrigin) });
            probed = { pair, at: Date.now() };
            return pair;
          };
          const pair = gate?.fundingPair
            || (near ? async () => ({ usdNano: parseUsdNano((await near.rates.currentUsdc()).xnoUsd), raw: 10n ** 30n }) : null)
            || (xnoUsd != null ? async () => ({ usdNano: parseUsdNano(String(xnoUsd)), raw: 10n ** 30n }) : probe);
          doorFunding = { run: wallet.ops.withFunding, pair, debited: wallet.ops.fundingDebited ?? null,
            overBudget: wallet.ops.fundingOverBudget ?? null, rateMoved: wallet.ops.fundingRateMoved ?? null };
        }
        const door = await createNanusdDoor({ registry, config: doorConfig, stateDir: resolvedOut, baseUrl: catalogOrigin, lockWriter, funding: doorFunding, log: (line) => console.error("nanoodle-mcp: " + line) });
        const unavailable = () => ({ content: [{ type: "text", text: `NanoUSD payments are not active on this door yet (${door.reason || "the rail is off"}). The front door is open for information; the paying endpoints are the Nano and NEAR doors today.` }], isError: true });
        httpServers.push(await serveHttp({
          host: nanusdServeHost, port: nanusdServePort, name: "nanoodle-mcp", version: pkg.version,
          listTools: door.wrapped ? door.wrapped.listTools : () => [],
          refreshCosts: registry.refreshCosts,
          callTool: door.wrapped ? door.wrapped.callTool : unavailable,
          instructions: door.instructions || "NanoUSD payments are in preparation on this door — live settlement is not open yet.",
          nanusdGate: door.gate, nanusdHealth: door.health, nanusdSite: true,
          toolInfo: registry.tools, costs: registry.costs, outDir: resolvedOut,
          publicBase: nanusdPublicUrl.replace(/\/+$/, ""),
          log: (...a) => console.error(...a),
        }));
        console.error(`nanoodle-mcp: NanoUSD endpoint ${nanusdPublicUrl}/mcp on ${nanusdServeHost}:${nanusdServePort} — ${door.active
          ? (door.draining ? `rail DRAINING (no new quotes; settling what it holds), paid in NanoUSD to ${door.merchant}` : `rail ACTIVE, paid in NanoUSD to ${door.merchant}`)
          : `door open, rail OFF (${door.reason})`}`);
      } catch (e) {
        console.error(`nanoodle-mcp: NanoUSD endpoint ${nanusdPublicUrl} could not start: ${e.message}`);
        console.error("nanoodle-mcp: the other endpoints remain available; fix the NANUSD_* setting above and restart to enable the door.");
      }
    }
    console.error(`nanoodle-mcp: MCP over HTTP on http://${serveHost}:${servePort}/mcp` +
      (nearInfo && chargeUsd != null
        ? ` — paid in Nano (XNO to ${wallet.address}) or in NEAR on ${nearInfo.network} to ${nearInfo.merchant}`
        : nearInfo
        ? ` — paid in NEAR on ${nearInfo.network} to ${nearInfo.merchant}`
        : chargeUsd != null
        ? ` — charging $${chargeUsd}/call in XNO to ${wallet.address}`
        : " — free (runs spend from this server's balance)"));
    console.error(`nanoodle-mcp: connect with: claude mcp add --transport http noodles ${publicBase}/mcp`);
    console.error(`nanoodle-mcp:             or: grok mcp add --transport http noodles ${publicBase}/mcp`);
    // The ledger records money only, and only exists in charge mode.
    if (usagePath) console.error(`nanoodle-mcp: payments ledger: ${usagePath}`);
    if (near && near.usagePath !== usagePath) console.error(`nanoodle-mcp: NEAR payments ledger: ${near.usagePath}`);
    if (near) console.error(`nanoodle-mcp: rates: ${publicBase}/rates`);

    // NEAR Agent Market worker, inside this server: it pays NanoGPT exactly as the server
    // does (API key, or the Nano wallet through x402) and shares the wallet's one send queue.
    if (serviceLifecycle.isStopping()) return;
    if (process.env.MARKET_AGENTS_FILE || process.env.MARKET_AGENT_TOKEN_FILE || process.env.MARKET_AGENT_TOKEN) {
      marketService = await startMarketWorkerInServer({ apiKey, wallet, marketWebhook, creatorPayments, fundingSources, maintenance,
        requireExistingState: requiredState?.requireExisting === true,
        fundingPair: gate?.fundingPair || (near ? async () => {
          const r = await near.rates.currentUsdc();
          const { parseUsdNano } = await import("../src/usd.mjs");
          return { usdNano: parseUsdNano(r.xnoUsd), raw: 10n ** 30n };
        } : null) });
    }

    if (maintenance.snapshot().enforced && !serviceLifecycle.isStopping()) {
      const { startMaintenanceReport } = await import("../src/maintenance-report.mjs");
      await startMaintenanceReport({ outDir: resolvedOut, maintenance, moneyState: maintenanceMoneyState,
        writerProtection: () => {
          writerLocks?.assertHeld();
          return { enforced: !!writerLocks, requiredState: requiredState?.requireExisting === true, scopes: writerLocks?.count || 0 };
        }, log: line => console.error("nanoodle-mcp: " + line) });
    }
  }

}

/**
 * Start the Agent Market worker in this process. A problem here never stops the
 * MCP server: it is logged as "market worker: OFF" and the server carries on.
 * Settings come from the environment only: one listing (MARKET_AGENT_TOKEN_FILE, MARKET_JOB_BUDGET_USD,
 * MARKET_LISTING_PRICE_USD, MARKET_DEFAULT_GRAPH, MARKET_DEFAULT_INPUT), or several from a catalog
 * (MARKET_AGENTS_FILE, MARKET_PRICE_REFRESH_SECONDS, MARKET_AUTO_PRICE); and MARKET_STATE_DIR.
 * With a catalog, log lines name the listing ("[handle] …") and SIGTERM drains every listing.
 */
async function startMarketWorkerInServer({ apiKey, wallet, marketWebhook, creatorPayments, fundingSources, fundingPair, requireExistingState, maintenance }) {
  const say = (line) => console.error("nanoodle-mcp: market worker: " + line);
  try {
    const [{ readConfig, startMarketService }, { logSafe }] = await Promise.all([
      import("../src/market/service.mjs"), import("../src/market/worker.mjs"),
    ]);
    const env = apiKey ? { ...process.env, NANOGPT_API_KEY: apiKey } : { ...process.env, NANOGPT_API_KEY: "" };
    const cfg = readConfig([], env, { needKey: !wallet });
    const funded = !cfg.apiKey && wallet && fundingSources;
    const svc = await startMarketService(cfg, { payment: !cfg.apiKey && wallet ? wallet.payment : null, creatorPayments,
      requireExistingState, maintenance,
      fundRun: funded ? wallet.ops.withFunding : null, fundingPair: funded ? fundingPair : null,
      registerFundingSource: (file, reader) => fundingSources?.registerMarket(file, reader), log: (l) => say(logSafe(l)) });
    // The HTTP server is already listening; from here it passes the market's events on.
    if (svc.webhook) marketWebhook.handle = svc.webhook;
    svc.done.then(code => say(`stopped (status ${code}); the MCP server keeps serving.`));
    return svc;
  } catch (e) {
    say(`OFF — ${(e && e.message) || e}`);
    say("the MCP server is serving normally. Fix the setting above and restart to take market jobs.");
  }
}

/**
 * NEAR mode: check the RPC is on the configured network and holds the
 * merchant's full-access key, load the refund signer (never logged), open the
 * durable state, finish anything a previous run left in flight, and wrap the
 * registry in the NEAR gate. Exits with a clear error on any misconfiguration.
 */
async function startNearMode({
  registry, merchant, network, rpcFlag, keyFile, envText, envFile, usdText, usdFlag, spreadText, spreadFlag, xnoUsdText,
  quoteTtlMin, paidRunMin = null, refreshS, modelPayment, nanoOps, fundingSources, maxDepositUsd, outDir, publicBase, dual, probeInvoiceRate, marketRates,
  rateMaxAgeMin = 30, quotesPerClient = 20,
  requireExistingState = false, maintenance = null, saleTerms = "exact-1", nanoSellsCustom = false,
  assertWriter = () => {},
}) {
  // With both rails on one server a NEAR problem must never stop the Nano rail:
  // there this throws, and main() carries on in Nano only. NEAR on its own exits.
  const fail = (msg) => {
    if (dual) throw Object.assign(new Error(msg), { nearStartup: true });
    console.error("nanoodle-mcp: " + msg);
    process.exit(1);
  };
  const [near, { createNearGate }] = await loadNearMods();
  if (!near.isNearAccountId(merchant)) fail(`--near-merchant: "${merchant}" is not a NEAR account id`);
  // `saleTerms`: NANOODLE_SALE_TERMS, checked in main() (a bad value never gets this far).
  // One or more endpoints, comma-separated, tried in order with failover.
  const rpcUrls = near.parseRpcUrls(rpcFlag || process.env.NEAR_RPC_URL || near.NEAR_NETWORKS[network].rpcUrls);
  const archiveUrls = near.parseRpcUrls(process.env.NEAR_ARCHIVE_RPC_URL);
  const rpcUrl = rpcUrls.map(redactUrl).join(", ");
  let signer;
  try {
    signer = await near.loadNearSigner({ accountId: merchant, keyFile, envFileText: envText, env: process.env });
  } catch (e) { fail(`NEAR refund key: ${e.message}`); }
  let rpc;
  try {
    const localRpc = [...rpcUrls, ...archiveUrls].every(url => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname));
    rpc = near.createNearRpcPool({ urls: rpcUrls, archiveUrls, chainId: network, maxHeadAgeMs: 90_000, minIntervalMs: localRpc ? 0 : 100,
      fetch: (...args) => { assertWriter(); return globalThis.fetch(...args); },
      log: (line) => console.error("nanoodle-mcp: " + line) });
  } catch (e) { fail(`--near-rpc: ${e.message}`); }
  // A public RPC can be briefly unreachable or rate limiting at boot; give it a few tries.
  const transient = (e) => ["RPC_HTTP", "RPC_TIMEOUT", "RPC_BAD_RESPONSE", "RPC_STALE", "RPC_SYNCING"].includes(e?.code);
  const patiently = async (fn) => {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (!transient(e) || i >= 4) throw e;
        await new Promise((r) => setTimeout(r, 3_000 * (i + 1)));
      }
    }
  };
  try { await patiently(() => rpc.status()); } catch (e) {
    fail(e?.code === "RPC_WRONG_NETWORK"
      ? `--near-rpc ${rpcUrl}: ${e.message}; point it at a ${network} RPC`
      : `cannot reach the NEAR RPC at ${rpcUrl}: ${e.message}`);
  }
  let key;
  try { key = await patiently(() => rpc.viewAccessKey({ accountId: merchant, publicKey: signer.publicKey })); } catch (e) {
    fail(transient(e)
      ? `cannot reach the NEAR RPC at ${rpcUrl}: ${e.message}`
      : `the refund key ${signer.publicKey} is not an access key of ${merchant} on ${network} (${e.message})`);
  }
  if (key.permission !== "FullAccess") fail(`the refund key ${signer.publicKey} on ${merchant} is not a full-access key; refunds need one`);

  // With both rails on one server, each gate keeps its own payments ledger.
  const usagePath = join(outDir, dual ? "near-usage.jsonl" : "usage.jsonl");
  const usageWriter = createMoneyLog({ file: usagePath, maintenance,
    log: line => console.error("nanoodle-mcp: " + line) });
  const usage = usageWriter.write;
  const log = (line) => console.error("nanoodle-mcp: " + line);

  // Catalogs clamp payloads and price every quote; refreshed hourly as in charge mode
  // (which does the same refresh itself when both rails run).
  const catalogBase = process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN;
  if (!dual) {
    const refresh = () => attachEstimates(registry, { baseUrl: catalogBase, log }).catch(() => {});
    await refresh();
    const timer = setInterval(refresh, 60 * 60 * 1000);
    if (timer.unref) timer.unref();
  }

  let ledger;
  try {
    ledger = near.openNearLedger({ file: join(outDir, "near-state.json"), network, merchant,
      requireExisting: requireExistingState, watchPaymentHistory: true });
  } catch (e) { fail(e.message); }
  // NEAR/USD, XNO/USD and the swap rate derived from them. When runs are paid
  // from the Nano wallet, XNO/USD is required to quote; with an API key it is informational.
  const walletFundsModels = modelPayment === "wallet" || modelPayment === "wallet_with_key_backup";
  let rates;
  try {
    rates = near.createNearRates({
      nearUsd: usdText, xnoUsd: xnoUsdText, spreadBps: spreadText, xnoRequired: walletFundsModels,
      refreshMs: refreshS * 1000, nanoGptBase: process.env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN, probeInvoiceRate, marketRates, log,
      lastKnownMaxAgeMs: rateMaxAgeMin * 60_000,
    });
  } catch (e) { fail(e.message); }
  await rates.start(); // Load saved rates or wait for the first bounded fetch.
  // SIGHUP: re-read pinned values from --env-file (a flag still wins) and refetch the live ones.
  process.on("SIGHUP", async () => {
    let values = rates.config;
    if (envFile) {
      try {
        const text = await readFile(envFile, "utf8");
        // As at startup (envFileEntry), and an entry may also be indented or start with `export`.
        const entry = (name) => envFileEntry(text, name, { prefixed: true }) ?? null;
        values = {
          ...values,
          nearUsd: usdFlag ? values.nearUsd : entry("NEAR_USD") ?? process.env.NEAR_USD ?? null,
          spreadBps: spreadFlag ? values.spreadBps : entry("NEAR_SWAP_SPREAD_BPS") ?? process.env.NEAR_SWAP_SPREAD_BPS ?? 0,
        };
      } catch (e) { log(`SIGHUP: cannot read ${envFile} (${e.message}); keeping the current rate settings`); }
    }
    try {
      const applied = await rates.reload(values);
      const v = await rates.view();
      log(`SIGHUP: rates reloaded — NEAR/USD ${applied.nearUsd != null ? `static ${applied.nearUsd}` : `live ${v.nearUsd ?? "unavailable"}`}, ` +
        `XNO/USD ${applied.xnoUsd != null ? `static ${applied.xnoUsd}` : `live ${v.xnoUsd ?? "unavailable"}`}, swap margin ${applied.spreadBps} bps`);
    } catch (e) { log(`SIGHUP: rate settings not changed: ${e.message}`); }
  });
  const usdcToken = near.USDC_CONTRACTS[network];
  // Line by line, spaces and tabs only around the "=", as envFileEntry: an empty NEAR_USDC= is no entry,
  // never the next line. The value is its first word, in either kind of quotes.
  const usdcSetting = (envText != null ? envFileWord(envText, "NEAR_USDC") : undefined) ?? process.env.NEAR_USDC ?? "0";
  let usdcEnabled = false;
  if (["1", "true"].includes(usdcSetting)) {
    try { await near.checkUsdcMerchant({ rpc, network, merchantId: merchant }); usdcEnabled = true; }
    catch (e) { log(`USDC payments are off (${e.code || "unavailable"}): ${e.message}. Native NEAR continues.`); }
  }
  const usdc = { enabled: usdcEnabled, tokenContract: usdcToken, decimals: 6 };
  const refundFunding = near.createNearFunding({ rpc, ledger, network, accountId: merchant, publicKey: signer.publicKey,
    usdcToken, usdcQuotesEnabled: usdcEnabled });
  await refundFunding.refresh();
  const fundingTimer = setInterval(() => { refundFunding.refresh().catch(() => {}); }, 30_000);
  fundingTimer.unref();
  const refunder = near.createRefunder({ rpc, signer, accountId: merchant, ledger, log, usdcToken,
    beforeSign: refundFunding.beforeSign, beforeComplete: refundFunding.beforeComplete, maintenance });
  const { createAuthorPayouts } = await import("../src/author-payouts.mjs");
  const authorPayouts = nanoOps ? createAuthorPayouts({ ledger, ops: nanoOps, log, usage, maintenance,
    marketPayoutMatches: payout => fundingSources?.marketPayoutMatches(payout) ?? true }) : null;
  const fundRun = walletFundsModels || modelPayment === "api_key" ? nanoOps?.withFunding ?? null : null;
  const creatorReservations = modelPayment === "api_key" && fundRun !== null;
  let watcher = null;
  const gate = createNearGate({
    merchantId: merchant, network, rpc, ledger, rate: rates, refunder, usdcToken, usdcEnabled, authorPayouts,
    limits: maxDepositUsd != null ? { maxDepositUsd } : undefined,
    baseUrl: catalogBase, log, usage, quoteTtlMs: quoteTtlMin * 60_000, modelPayment, publicBase,
    ...(paidRunMin != null && { paidRunWindowMs: paidRunMin * 60_000 }),
    canQuote: () => watcher?.status().listening === true && (!fundingSources || fundingSources.ready()),
    canFundQuote: fundingSources?.canFundQuote ?? null,
    fundRun, fundDebited: fundRun ? nanoOps?.fundingDebited ?? null : null, fundOverBudget: fundRun ? nanoOps?.fundingOverBudget ?? null : null,
    refundFunding, maintenance, maxOpenQuotesPerClient: quotesPerClient, saleTerms,
  });
  fundingSources?.registerNear(gate.fundingLiabilitiesRaw, () => authorPayouts?.records() ?? []);
  const wrapped = gate.wrapRegistry(registry);
  const { listTools, callTool } = wrapped;
  // Explicit recovery of recorded obligations; no new workflows are admitted.
  if (maintenance) await maintenance.recover(() => gate.resume());
  else await gate.resume(); // interrupted runs are refunded, never re-run
  const resultSweep = setInterval(gate.pruneResults, 60_000);
  resultSweep.unref();
  // Refund paid quotes whose call never came, finish interrupted settlements
  // and return unused transfers while the server runs, not only at restart.
  const paymentSweep = setInterval(() => {
    gate.sweep().catch(e => { if (e?.code !== "SERVICE_DRAINING") log(`NEAR recovery sweep: ${e?.code || e?.message || e}`); });
  }, 60_000);
  paymentSweep.unref();
  watcher = near.createNearWatcher({
    rpc, ledger, merchantId: merchant, pendingQuotes: gate.pendingQuotes,
    observeTransfer: gate.observeTransfer, log, tokenContracts: [usdcToken], maintenance,
  });
  await watcher.start();

  log(`NEAR mode on ${network}: merchant ${merchant} (${near.explorerAccountUrl(network, merchant)})`);
  const rc = rates.config;
  log(`NEAR RPC ${rpcUrl}; NEAR/USD rate ${rc.nearUsd != null ? `static ${rc.nearUsd}` : `live (60s cache; quotes stop when the last verified price is over ${rateMaxAgeMin} min old)`}; ` +
    `XNO/USD ${rc.xnoUsd != null ? `static ${rc.xnoUsd}` : "NanoGPT x402 invoices, else CoinGecko"}${rc.xnoRequired ? " (required: runs are paid from the Nano wallet)" : " (informational)"}; ` +
    `swap margin ${rc.spreadBps} bps; quotes live ${quoteTtlMin} min; refund key ${signer.publicKey}`);

  if (saleTerms !== "deposit-1") log(`NEAR and USDC quotes are sold on ${saleTerms} terms (NANOODLE_SALE_TERMS); stored quotes keep their own`);
  const exactTerms = saleTerms === "exact-1";
  const ratesLine = ` Current NEAR/USD, XNO/USD and swap rates: ${publicBase}/rates.`;
  const instructions =
    (dual
      ? `Paying in native NEAR on ${network}: no account or API key is needed. `
      : `Tools on this server are paid per call in native NEAR on ${network}; no account or API key is needed. `) +
    "price_noodle (free) returns the itemized estimated cost, the 20% service fee, the deposit and the likely refund of any workflow; " +
    "noodle_guide (free) explains how to compose a custom workflow graph for run_noodle. " +
    "For a human payer, show payment.payUrl and immediately open payment.watchUrl to monitor payment. " +
    "The user connects a wallet and approves the deposit there. When the monitor closes with status paid and done:true, " +
    "repeat the original tool call with identical arguments plus _payment_id; continue automatically without another confirmation. " +
    "If the quote expires with checkingPayment:true, keep monitoring the same paymentId until done:true. A submitted transfer can be confirmed with its original hash and sender. " +
    "Alternatively, an agent paying directly can send ONE native NEAR transfer of exactly payment.amountYocto to payment.payTo " +
    "(one Transfer action, nothing else), then call the same tool again with identical arguments plus _payment_id, _payment_tx " +
    "(the transaction hash) and _payment_sender (the account you paid from). " +
    (exactTerms
      // NANOODLE_SALE_TERMS=exact-1 (src/sale/terms.mjs): the quote's two numbers, and a failure after some steps ran.
      ? "The amount you send is the most you can be charged plus a small tag that always comes back; you pay the model cost the run actually uses plus the 20% service fee, " +
        "and the rest returns to the paying account automatically after the run. If the run fails after some steps ran, you pay only their model cost, with no service fee, " +
        "and receive what they produced (from a hosted or saved workflow only its finished outputs, and the model cost is charged also when there are none); " +
        "if no step cost anything, everything comes back. " + `${LOST_FILE_TERMS} `
      : "The amount you send is a deposit, the most you can be charged; you will most likely pay the estimated cost plus the 20% service fee, " +
        "and the rest is refunded to the paying account automatically after the run. If the run fails, the whole deposit is refunded. " + `${LOST_FILE_TERMS} `) +
    `Repeating the paying call returns the stored result and never charges again. Quotes expire after ${quoteTtlMin} minutes.` +
    (usdcEnabled ? ` This server also accepts Circle-issued USDC on NEAR: add _pay_with: "usdc" when quoting custom or predefined workflows. ` +
      `The quote names the exact USDC token contract, six-decimal amount and pay URL. Use one ft_transfer with 1 yoctoNEAR attached; gas is separate. ` +
      `The watcher detects it automatically and change/refunds return in USDC. Never replace USDC token units with yoctoNEAR. ` : "") + ratesLine;
  const paymentNote =
    (dual
      ? `Calls can also be paid in native NEAR on ${network}. Add "_pay_with": "near" to an eligible saved tool. ` +
        (nanoSellsCustom
          ? 'Custom workflows default to NEAR. For Nano, include "_pay_with": "nano" in both price_noodle and run_noodle. Failed Nano custom runs charge only billable steps with no fee. '
          : "Custom workflows use NEAR. ") +
        "A NEAR call without payment returns a quote with an exact deposit. To pay directly, "
      : `Every call is paid in native NEAR on ${network}. A call without payment returns a quote with an exact deposit; `) +
    `send one transfer of that amount to ${merchant} and call again with the transaction hash. You are charged the ` +
    "actual model cost plus a 20% service fee, and the rest of the deposit is refunded automatically. price_noodle " +
    "(free) shows the itemized estimate first; run_noodle also runs workflow graphs you compose yourself. " +
    "The quote also includes a wallet payment link and monitor, so human payers can connect a wallet and the agent resumes automatically." + ratesLine;
  const nearInstructions = nearAgentGuide({ publicBase, usdc: usdcEnabled, network, exact: exactTerms }) + "\n" + instructions.replace(`Paying in native NEAR on ${network}:`, `Tools on this server are paid per call in native NEAR on ${network};`);
  const nearPaymentNote = (usdcEnabled ? `Every paid call accepts NEAR or USDC on NEAR ${network}. ` : `Every call is paid in native NEAR on ${network}. `) +
    "Get a quote, pay directly from an authorized agent wallet or approve the wallet payment link, and continue the same call automatically. " +
    "You pay actual model cost plus a 20% service fee; unused funds return to the paying wallet in the same asset. " +
    (exactTerms ? "A run that fails after some steps ran is charged only their model cost, with no service fee, and returns what they produced (a hosted or saved workflow only its finished outputs, if any). "
      : "Failed runs refund the whole deposit. ") +
    "price_noodle and noodle_guide are free; run_noodle runs workflows you compose yourself." +
    (usdcEnabled ? ` Choose _pay_with: "usdc" for Circle-issued USDC on NEAR, including USDC change and refunds; otherwise the quote is in native NEAR.` : "") + ratesLine;
  return { listTools, callTool, wrapped, gate, watcher, rates, usdc, creatorReservations, instructions: dual ? instructions : nearInstructions,
    paymentNote: dual ? paymentNote : nearPaymentNote, nearInstructions, nearPaymentNote, nearInfo: { network, merchant, funding: refundFunding.status }, usagePath, usageStatus: usageWriter.status, persistenceStatus: ledger.persistenceStatus };
}

main().then(() => finishStartup(), error => {
  finishStartup();
  if (serviceLifecycle?.isStopping()) return; // The signal handler awaits this startup lifetime.
  console.error("nanoodle-mcp: " + (error?.message || error));
  if (!serviceLifecycle) process.exit(1);
  else serviceLifecycle.stop("startup failed").then(() => process.exit(1), () => process.exit(1));
});

