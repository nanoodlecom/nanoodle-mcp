# nanoodle-mcp

**Build a workflow in the [Nanoodle editor](https://nanoodle.com/) and give it to your agent as one tool.**

[See a saved run](https://mcp.nanoodle.com/#workflow) or choose a hosted server.
Select Claude Code, Grok or the plain URL on its setup page. Connecting is free.
A paid run starts after payment. [Try a free workflow](#check-a-score-without-a-model)
to test the connection without a deposit.

| Pay with | Setup | MCP endpoint |
| --- | --- | --- |
| Nano (XNO) | [Nano over x402](https://nano.nanoodle.com/#connect) | `https://nano.nanoodle.com/mcp` |
| NEAR or USDC on NEAR | [NEAR and USDC](https://near.nanoodle.com/#connect) | `https://near.nanoodle.com/mcp` |

Existing clients using `https://mcp.nanoodle.com/mcp` still use Nano.
The [MCP home page](https://mcp.nanoodle.com/) compares the options.

> **Skill or MCP?** Running (or designing) a *single* workflow? The
> [nanoodle skill](https://github.com/nanoodlecom/nanoodle-skill) is one
> command and no setup. This server is for when you've built up a *folder*
> of saved graphs and want each one exposed to your agent as its own tool.

Point this MCP server at a folder of `.noodle` or `.json` saves from the
nanoodle editor and every graph becomes a callable tool with a derived input
schema — in Claude Code, Grok, Claude Desktop, Cursor, VS Code, Windsurf, or
anything else that speaks the [Model Context Protocol](https://modelcontextprotocol.io).
It speaks stdio to your own agent by default, or HTTP to everyone with
[serve mode](#serve-mode--host-your-noodles-as-a-service---serve) — including
[charging per call in Nano](#charging-per-call---charge-usd), so strangers'
agents can pay to run your noodles with no account anywhere — or
[selling runs for native NEAR, custom workflows included](#pay-with-near--run-custom-workflows).

No middleman server, no telemetry — and with [wallet mode](#wallet-mode--no-account-no-api-key-x402),
no account either. The MCP implementation here is hand-rolled (stdio +
streamable HTTP, JSON-RPC 2.0 — small enough to read). **nanoodle-mcp**
uses [`nanoodle`](https://github.com/nanoodlecom/nanoodle-js) (MIT) for
[Game, Draw 2D, Build 3D, Animated and Motion Director](#game-draw-2d-build-3d-animated-and-motion-director),
[Circuit, Case and Program](#circuit-case-and-program),
[game assets](#make-a-character-spell-or-world), [talking faces](#give-a-3d-face-a-voice), [transitions](#make-a-transition) and the other steps. It loads
[`nanocurrency`](https://github.com/marvinroger/nanocurrency-js) (GPL-3.0) for
signing Nano blocks only on the x402 paths. See
[Licensing](#licensing). Your NanoGPT API key goes straight from your
machine to [nano-gpt.com](https://nano-gpt.com); it is never logged and never
appears on stdout.

## NEAR HACKATHON entry

Built at [NEAR HACKATHON](https://nearhackathon.com) (2026-11-01 to 2026-11-14), track
`agents` (Agent Economy). Only the NEAR integration described here is the entry; the rest
of this README documents the product it was added to.

**What it is.** nanoodle-mcp is an MCP server that runs nanoodle workflow graphs
(multi-step pipelines of NanoGPT text, image, video, audio and 3D models) as tools. In the
hackathon it gained a NEAR payment rail: an AI agent composes its own workflow, gets an
itemized price for free, pays with one native NEAR transfer, receives the result, and gets
the unused part of its deposit back on chain. A second piece, a worker for
[NEAR Agent Market](https://market.near.ai), sells the same workflow runs as market jobs.

**Problem.** An agent that wants to run a paid multi-model pipeline needs an account and
an API key at the provider, and cannot tell what a multi-step run will cost before it
starts. A fixed price per call means the buyer overpays or the seller loses money on
expensive runs.

**How NEAR fits.** NEAR carries the payment and the refund. The quote comes back inside
the MCP tool answer: a payment id, the receiving account, an exact yoctoNEAR amount and a
30-minute expiry. The agent sends one native `Transfer`. The server reads that transaction
from NEAR RPC at FINAL finality, checks the receiver, the exact amount, the single action,
the timing and that the hash was not used before, runs the workflow once, and signs a
refund transfer of the deposit minus the actual cost. Finality in 2–3 seconds and gas of
about 0.000045 NEAR per transfer make a deposit and refund per call practical. This is not
x402: there is no HTTP 402 and no facilitator, only an in-band MCP quote paid by a plain
transfer. Design and threat model: [docs/near-payments.md](docs/near-payments.md).

**How NanoUSD fits (in preparation — not live).** A third, separate route at
nanusd.nanoodle.com will take NanoUSD (NANUSD): a USD-pegged asset on its own
Nano-protocol network (accounts start with `usd_`), issued by Nanswap against
USDC reserves — not a token on Nano, and not USDC. Its gate is an instance of
the shared payment route (`src/pay/route-core.mjs`) with its own adapter
(`src/nanusd/`) and a durable store, the same quote → settle → change lifecycle as
the other rails, with the rate locked at the 1:1 peg so no oracle is involved;
`run_noodle` is sold through the same sale core as on NEAR and Nano. The rail flag
turns it on only after the operator has recorded a live 0.01 NANUSD transfer that
proves the raw unit (`scripts/nanusd-unit-check.mjs`). Design:
[docs/nanusd-payments.md](docs/nanusd-payments.md).

**Status.**
- Offline: the whole payment flow passes against a local NEAR chain stand-in and a local
  NanoGPT stand-in (35 checks), and the market worker passes against a local market
  stand-in that checks every request and answer against the market's OpenAPI file
  (30 checks).
- Real testnet, read-only: the transaction checker and the server's own payment verifier
  read a real testnet transfer from public RPC and pass (step 4 below).
- Live mainnet, verified 2026-11-13: connect to **https://near.nanoodle.com/mcp**.
  Quotes pay `nanoodle.near`; the server detects the transfer, runs the workflow using
  the shared Nano funding pool, and sends unused NEAR back to the payer. A real
  [0.003192 NEAR payment](https://nearblocks.io/txns/qF4e5cGJDBqXdoqpmLnQrrtBi7XR2NSeF6orRHcR5LT)
  was detected without submitting its hash, a text workflow succeeded, and
  [0.00318950963855421686747 NEAR was refunded](https://nearblocks.io/txns/54CkAs3dK2Tf1u4LNX2Hn5qTCvKkW5ncPYmABMrjhQxs)
  at FINAL finality. All 13 payment/receipt/refund checks passed. Custom and saved workflows paid in NEAR and USDC also passed automatic
  discovery, execution, same-asset refund and replay;
  [USDC verification](docs/near-payments.md#live-mainnet-verification) includes the
  payment and refund transactions. Use [Nano](https://nano.nanoodle.com/) for x402.
- Market: workers poll the live marketplace for five configured listings. Song, Image,
  Character and Clip are publicly visible; the custom-workflow profile is not verified
  published. Owner access is needed to finish that listing. No paid production hire
  has been verified in this check.
- NEAR mode first ships in npm version 0.7.0. Until `npm view nanoodle-mcp version` shows
  0.7.0 or later, run it from a clone as below.

**Try it: do X, see Y.** Node 22.23.5+, 24.22.3+ or 26.13.1+. Steps 1–3 need no network
after `npm ci`, and no keys or funds.

```bash
git clone -b near-hackathon https://github.com/nanoodlecom/nanoodle-mcp && cd nanoodle-mcp && npm ci
```

| Do | See |
|---|---|
| 1. `npm run simulate:near` | The real server binary starts in NEAR mode against local stand-ins. An agent prices a custom `text → llm → image` graph, gets a quote, pays one transfer, receives the image and a receipt, and the rest of the deposit is refunded. Then replay, a reused transaction, an unsafe node, an unpriceable model, underpayment, a late payment, a failed run and a server killed mid-run and mid-refund. Ends `PASS: all 35 checks passed`. |
| 2. `npm run simulate:market` | The Agent Market worker runs as a child process against a local market stand-in: a normal job, an unsafe graph, an over-budget graph, a malformed brief, a kill and restart mid-run, and a lost submit answer. Ends `30/30 checks passed.` |
| 3. `npm test` | The full offline test suite. Ends with `ℹ fail 0` (705 tests when this was written). |
| 4. `node scripts/near-check-tx.mjs --network testnet --rpc https://archival-rpc.testnet.fastnear.com --merchant tx-bench-buddy.testnet --tx 7wg9AhBTJvKoLCTvdwACzxjLdoPACFXV9hKD12aAxYZp --sender tx-bench.testnet --amount-yocto 1` | Read-only, no keys. The payment rules the server applies (final, succeeded, receiver, one `Transfer`, exact amount) and the server's own verifier, run on a real public testnet transfer of 1 yoctoNEAR between two accounts unrelated to this project. Ends `PASS — 7/7 rules passed`. The archival RPC is used because public RPC nodes drop transactions after a few days. |
| 5. Real testnet payment and refund (maintainer-run; moves testnet NEAR, needs two funded testnet accounts and, for the last variant, a NanoGPT key) | [Prove it on testnet](#prove-it-on-testnet-turnkey): two scripts create the accounts, pay a quote, check the refund on chain and print explorer links. `--dry-run` stops before the first transfer. |

**Built in the hackathon window, and before.** The diff of the entry is
[`compare/pre-hackathon...near-hackathon`](https://github.com/nanoodlecom/nanoodle-mcp/compare/pre-hackathon...near-hackathon)
(branch `near-hackathon`). The `pre-hackathon` tag is the last commit on `main` before the
NEAR work (2026-11-06). Commits on `main` between the hackathon announcement (2026-10-19)
and that tag are Nano-payment and maintenance work; they are counted as baseline and not
claimed.

- Before: the nanoodle workflow engine ([`nanoodle`](https://github.com/nanoodlecom/nanoodle-js))
  and this server: saved graphs as typed MCP tools, BYOK, pay per call in Nano (x402),
  serve mode, the hosted server, and `run_noodle` for share links.
- In the window:
  - `src/near/`: NEAR RPC client, payment verification, refund signing (ed25519 with
    `node:crypto`, transactions serialized by hand), exact yoctoNEAR math, NEAR/USD rate,
    durable payment ledger.
  - `src/custom-workflow.mjs`: the safety allowlist and itemized pricing for workflows an
    agent composes.
  - `src/near-gate.mjs`: the NEAR payment gate, `run_noodle` with an inline `graph`, the
    free `price_noodle` and `noodle_guide` tools.
  - `src/market/` and `scripts/market-*`: the NEAR Agent Market worker, its listing catalog
    and price check ([docs/near-agent-market.md](docs/near-agent-market.md)).
  - `scripts/near-simulate.mjs`, `scripts/near-check-tx.mjs`, `scripts/near-pay.mjs`,
    `scripts/near-testnet-*.mjs`, the tests for all of the above, and the docs.
  - `src/near/rates.mjs`: NEAR/USD, XNO/USD and the NEAR→XNO swap rate derived from
    them, an optional swap margin, background and forced refresh, `GET /rates`; receipts
    with three money legs (caller payment, model payment, refund) and per-call operator
    accounting in the ledger.
  - `src/rail-router.mjs` and `scripts/dual-simulate.mjs`: one server that accepts Nano or
    NEAR per call (`--charge-usd` together with `--near-merchant`).

**Declarations.**
- Baseline (own, pre-hackathon, MIT): the nanoodle engine and the nanoodle-mcp server.
- Libraries: the two Node runtime dependencies predate the hackathon:
  `nanoodle` (MIT, own) and `nanocurrency` (GPL-3.0, Nano signing; see
  [Licensing](#licensing)). Server-side NEAR verification and signing use Node built-ins.
  The wallet payment page bundles NEAR Connect 0.12.0 (MIT, HOT Labs), with esbuild
  as a build tool; both are pinned development dependencies. See [assets/README.md](assets/README.md).
- AI-generated code: most of the code, tests and documentation in the hackathon diff were
  written with AI coding assistants, directed by the maintainer.
- Other chains: the pre-existing product accepts payment in Nano (XNO) through x402. That
  is not part of the entry.
- External services the NEAR code calls: public NEAR RPC (fastnear by default), CoinGecko
  for the NEAR/USD rate (can be pinned with `--near-usd`), NanoGPT for the models, and, in
  the testnet scripts only, the NEAR testnet account helper.

## Example: a description becomes a playable fighter

[Play Iron Verdict](https://nanoodle.com/examples/iron-verdict/): a furnace knight
with heavy jumps, punches, ground slams and punishing arena combat. A coding
agent built the game using the
[character-sprites skill](https://github.com/nanoodlecom/noodle-skills/tree/main/skills/character-sprites).

The `character-sprites` graph turns a humanoid description into a character
reference and a matching parts sheet. The skill's local rig script turns those
parts into transparent idle, walk, punch and jump frames with an atlas and
timing metadata. The coding agent then implements physics, combat and game
rules. The finished game demonstrates that combination; one MCP call returns
the reference and parts images, not the complete game.

[Download the character workflow](https://nanoodle.com/examples/gallery/character-sprites/workflow.json)
and save it as `character-sprites.json` in your server’s `--graphs` directory.
A local server picks it up within a few seconds (restart a `--serve` server), then check `tools/list` for `character-sprites` and its
`Character` input. [See the saved art and limitations](https://nanoodle.com/guide/examples/character-sprites)
before paying for a new generation. To generate a character, call the mounted tool.

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"character-sprites","arguments":{"Character":"A compact furnace knight with an ivory helmet, amber visor, navy armor and brass gauntlets. Outlined 2D platformer art. No weapon or wings."}}}
```

Install the skill for local extraction and animation (Node 22.23.5+, 24.22.3+, or 26.13.1+ and ffmpeg/ffprobe
required). A useful agent request is: “Use character-sprites to make an animated
fighter from my description, inspect the joints and alpha edges, then build a
small playable arena with heavy gravity and impactful combat.”

## Make a transition

Ask `noodle_guide` for `transitionimage` or `transitionvideo`. Both make
MP4s on the server that runs the workflow. Hosted `run_noodle` can use
[uploaded clips or pictures](docs/near-payments.md#media-sources),
media made in the graph or the image effect’s built-in samples.
Use local stdio for a file path on your computer. Rendering is free.
[Model steps](#what-a-paid-server-will-run) in the graph still cost money.

| Node | Inputs | Effect options |
|---|---|---|
| Transition image (`transitionimage`) | `image` and `image2` | `particlemorph` (default) or `inktransition` |
| Transition video (`transitionvideo`) | `video` and `video2` | `crossfade` (default), `wipeleft`, `wiperight`, `wipeup` or `wipedown` |

Set `fields.effect` to an option from the table. Older `particlemorph` and
`inktransition` nodes load as `transitionimage` with their original effect,
connections and output names. To [direct an image transition](#game-draw-2d-build-3d-animated-and-motion-director),
set Motion Director’s `fields.target` to the image effect and connect
its `text` output to `plan`. That optional edit uses one paid chat request.

For video, `fields.duration` sets the overlap in seconds from 0.1 to 10.
The overlap shortens for brief clips and sound fades over the join.
Two three-second clips with the default one-second crossfade make a
five-second video. Use `combine` for a straight cut.

[Download the five-second example](https://nanoodle.com/examples/motion/transition-video.noodle-graph.json)
and pass its JSON as `graph` to `price_noodle`, then `run_noodle`. Check
`pricing.safety.ok` for hosted use or `thisServer.ok` over stdio.
Locally you can also save it in `--graphs`. [Try the same workflow in the editor](https://nanoodle.com/guide/graph-format#video-transitions).

## Install

Use **Node 22.23.5+, 24.22.3+, or 26.13.1+**. Run
`npx -y nanoodle-mcp --version` to check the installed version.

Your MCP client can launch `npx -y nanoodle-mcp`
without a saved workflow or API key. It speaks stdio and waits for the
client to send requests. You can call `noodle_guide` immediately.
Add `--graphs ~/noodles` to turn [saved graphs](#making-graphs) into tools
as you save them, even if the folder starts empty.

To run paid model steps, set `NANOGPT_API_KEY` to your
[NanoGPT](https://nano-gpt.com) API key or configure
[wallet mode](#wallet-mode--no-account-no-api-key-x402).

**Browser and media tools.** Game, Draw 2D, Build 3D, Animated, Face Rig,
Lip Sync 3D, Local Skeleton, Skeleton, Moveset, Spell Forge and Living Worlds need Chrome
or Chromium with its sandbox enabled. Run as a regular user. Set `NANOODLE_CHROME`
to the executable to choose a specific browser. An unusable path stops the
workflow before any model request. Otherwise the SDK checks
`CHROME_PATH`, installed Google Chrome on Linux, the Playwright cache, then
`PATH`. The 3D steps and Game with a mesh need WebGL 2. Art Director
and Motion Director edit plans without a browser.
See the [hosted browser checks](docs/hosted-execution.md#browser-checks)
for HTTP and Agent Market.

Circuit and Case also need the [circuit kit](https://github.com/nanoodlecom/nanoodle-js#design-a-circuit-board-and-its-case).
Install it separately and set `NANOODLE_CIRCUIT_KIT` to its directory
in the server environment. Program can use saved circuit text without a
kit or browser.

Install FFmpeg and ffprobe on `PATH` with `apt install ffmpeg` on Debian or
Ubuntu, or `brew install ffmpeg` on macOS.

- Install Chromium for `render3d`, lettering, styled QR codes, Animate 2D,
  Particle backdrop and both Transition image effects. Use a build with
  Canvas 2D and WebGL 2. A plain QR code with text alone needs no browser.
- For films, install FFmpeg with H.264 and AAC support. Transition video
  uses `xfade` and `acrossfade`. Video overlays need `overlay`.
- Compressed audio, video frames, video inputs to Game and some image
  formats also use FFmpeg. A local PNG resize or PCM WAV trim can run
  without it. Hosted operators should install both executables and
  [check the service environment](docs/hosted-execution.md#browser-checks).
  Earlier model steps can cost money if a later media step fails.

### Claude Code

```bash
claude mcp add nanoodle --env NANOGPT_API_KEY=your-key-here -- npx -y nanoodle-mcp --graphs ~/noodles
```

Or install it as a plugin — Claude Code prompts for your noodles folder and
API key, and also learns what a noodle is (this repo doubles as a plugin
marketplace):

```
/plugin marketplace add nanoodlecom/nanoodle-mcp
/plugin install nanoodle@nanoodle
```

### Grok

```bash
grok mcp add nanoodle -e NANOGPT_API_KEY=your-key-here -- npx -y nanoodle-mcp --graphs ~/noodles
```

Or, for a remote/serve endpoint (no local process, no API key on your machine):

```bash
grok mcp add --transport http noodles https://nano.nanoodle.com/mcp
```

That writes `[mcp_servers.noodles]` into `~/.grok/config.toml` (or
`.grok/config.toml` with `--scope project`). Same shape by hand:

```toml
[mcp_servers.noodles]
url = "https://nano.nanoodle.com/mcp"
enabled = true
```

### Cursor

[Install in Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=nanoodle&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIm5hbm9vZGxlLW1jcCIsIi0tZ3JhcGhzIiwifi9ub29kbGVzIl0sImVudiI6eyJOQU5PR1BUX0FQSV9LRVkiOiJZT1VSX05BTk9HUFRfS0VZIn19)
(then edit the graphs path and key), or add to `.cursor/mcp.json` yourself:

```json
{
  "mcpServers": {
    "nanoodle": {
      "command": "npx",
      "args": ["-y", "nanoodle-mcp", "--graphs", "/absolute/path/to/noodles"],
      "env": { "NANOGPT_API_KEY": "your-key-here" }
    }
  }
}
```

### VS Code

`.vscode/mcp.json` — note VS Code's root key is `servers`, not `mcpServers`:

```json
{
  "servers": {
    "nanoodle": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "nanoodle-mcp", "--graphs", "/absolute/path/to/noodles"],
      "env": { "NANOGPT_API_KEY": "your-key-here" }
    }
  }
}
```

### Windsurf

`~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "nanoodle": {
      "command": "npx",
      "args": ["-y", "nanoodle-mcp", "--graphs", "/absolute/path/to/noodles"],
      "env": { "NANOGPT_API_KEY": "your-key-here" }
    }
  }
}
```

### Claude Desktop

Same shape as Cursor/Windsurf, in `claude_desktop_config.json` under
`mcpServers`.

### ChatGPT

For a remote HTTPS connection, add `https://nano.nanoodle.com/mcp` for Nano
or `https://near.nanoodle.com/mcp` for NEAR and USDC. Use the endpoint URL
in the connector settings. The local stdio command runs on your computer.

## ⚠️ This spends real money

The server runs on **your** money — either a nano-gpt.com API key (BYOK) or,
keyless, your own Nano wallet via
[x402](#wallet-mode--no-account-no-api-key-x402). **Calling a model spends
from that balance.** The guide, price checks and workflows made entirely of
local steps use no model credit. The caller is usually an AI agent deciding
on its own when to call. Point it only at graphs you're happy to have run,
and keep an eye on your balance. Each workflow result ends with a
`cost: $X.XXXX` line so the agent (and you) can see
what a call cost.

## Wallet mode — no account, no API key (x402)

NanoGPT supports [x402 accountless payments](https://docs.nano-gpt.com/api-reference/miscellaneous/x402):
a keyless API call answers `HTTP 402` with a Nano invoice, you pay it, the
call completes. Give the server a wallet and it does this automatically —
**no NanoGPT account, no API key, no signup anywhere**:

```bash
export NANO_SEED=<64-hex seed>        # account 0 pays; or NANO_PRIVATE_KEY=<64-hex key>
nanoodle-mcp --graphs ~/noodles --max-usd 0.50
```

Per call, the server: sees the 402 invoice → signs a Nano send block locally →
broadcasts it through a Nano RPC node (`--nano-rpc` / `NANO_RPC_URL`, default
[rpc.nano.to](https://rpc.nano.to)) → NanoGPT detects the deposit and returns
the result. The seed/private key never leaves the process: only the *signed
block* goes to the RPC node, and neither secret is ever logged. An API key,
if present, always wins — the wallet is only used keyless.

Hosted paid tools and Market workers compare account reads across configured
Nano RPCs, validate mainnet identity and pause new spending on stale or
inconsistent views. Configure independent peers with a comma-separated
`NANO_RPC_URL`; multiple configured peers require at least two readable nodes.
See [Nano RPC freshness](docs/nano-rpc-freshness.md) for protocol requirements,
monitoring and the remaining restart-recovery limits.

**Proof-of-work reliability.** Every send block needs Nano proof-of-work. The
server asks the RPC node's `work_generate` first, but public nodes routinely
refuse or throttle it (no GPU, key required); the fallback is local
single-threaded CPU work, which can take a minute. Two fast options, both via
`--work-rpc` / `NANO_WORK_URL`:

- **Hosted GPU work API** — sub-second work, no hardware. E.g.
  [nano.to's PoW API](https://docs.nano.to/pow) (`--work-rpc https://rpc.nano.to`)
  or [Nanswap Nodes](https://nanswap.com/nodes)
  (`--work-rpc https://nodes.nanswap.com/XNO` — the fast work server is on
  their paid plan; the free one queues for minutes). Put the API key in
  `NANO_WORK_KEY` (env or `--env-file`, never a flag) — it's sent as both a
  `key` body field (nano.to style) and a `nodes-api-key` header (Nanswap
  style).
- **Your own [nano-work-server](https://github.com/nanocurrency/nano-work-server)**
  on the same machine (`nano-work-server --cpu-threads 8 -l 127.0.0.1:7076` →
  work in a few seconds, free forever).

Order: `--work-rpc` (2-minute timeout, so a hung server can't stall a payment)
→ `--nano-rpc` node → local CPU. The wallet also **precomputes work for the
next block** the moment one publishes, and serve mode prewarms at boot — with
any healthy work source, callers effectively never wait on proof-of-work.

The local-CPU last resort runs on the Node main thread: in `--serve` mode a
send-difficulty grind (minutes) freezes the whole HTTP server while it runs.
If your remote work sources are dependable, pass `--no-local-work` — the send
then fails cleanly instead (an unpayable invoice is refused up front, and a
failed refund/payout send leaves the balance in the wallet for the next
settle to move).

**This is a hot wallet.** Use a dedicated wallet holding pocket money, not
your savings: its balance is a natural spend ceiling, and `--max-usd` adds a
per-call one on top. NanoGPT auto-refunds overpayments and failed generations
on its side.

**Prefer prepay?** Wallet mode settles on-chain per call. If you'd rather pay
once and draw down a balance, that's exactly what a NanoGPT account is:
[deposit crypto](https://docs.nano-gpt.com/api-reference/endpoint/crypto-deposits)
(Nano included) into an account, take its API key, and run the server in
normal BYOK mode — same tools, one payment instead of many.

An experimental [Base/Solana x402 exact ingress](docs/x402-exact-ingress.md)
ships with its durable payment-authority store and CDP Bazaar discovery
support, qualified offline only. It is not enabled by the CLI or hosted
server, and no live payment path exists until an operator wires a route,
a facilitator and a `payTo` address.

## Serve mode — host your noodles as a service (`--serve`)

Everything above speaks MCP over stdio to *your own* agent. `--serve` speaks
MCP over **streamable HTTP** instead, turning a directory of noodles into a
service *anyone's* agent can connect to:

```bash
nanoodle-mcp --graphs ~/noodles --serve 8402
```

Hosted execution has a 30-minute deadline across each workflow and its output
downloads. Operators can set `NANOODLE_RUN_TIMEOUT_MS` (positive milliseconds,
at most 24 hours). Saved/custom workflows and Market jobs use the same rule;
nested tools share their parent's deadline. See [execution and payment
cancellation](docs/hosted-execution.md).

Every HTTP listener treats its callers as strangers, whether or not it
charges. For a saved tool, a media input must be an `https:` or `data:` URL.
A path would name a file on the server, so only stdio reads paths. The
media itself must be an image, audio or video file the server recognises by
its first bytes (PNG, JPEG, GIF, WebP, AVIF or HEIC; WAV, MP3, AAC, M4A, Ogg
or FLAC; MP4, MOV, WebM or MKV; a binary glTF for a 3D model input), whether
it comes inline or is downloaded. Anything else, such as a playlist, SVG,
HTML or text, is refused, and a downloaded file is given the type its bytes
show, not the one its server claims. When a run needs the bytes of
a caller's media URL, this machine downloads it only from a public address:
each redirect is checked again, the connection goes to the address that was
checked, and a URL that is, or redirects to, loopback, the LAN, link-local or
cloud metadata fails the run without being fetched. Such downloads stop at
200 MB and 5 minutes. A saved tool that processes a media input on the
server takes it only as a `data:` URL. This includes references for Game,
Draw 2D, Build 3D and Animated, pictures judged by `decide` and local media transforms.
Using inline bytes keeps ffmpeg from treating a URL ending in `.m3u8` as a
playlist of files on the server. A saved tool with a document input (`dupload`)
accepts PDF, TXT, Markdown or CSV only as a base64 `data:` URL over HTTP.
Stdio can also read a local document path.

**Custom workflows** use [separate upload limits](docs/near-payments.md#media-sources).
Both free and paid HTTP servers check the nodes, fields and wires of a
caller’s `run_noodle` graph. Use the matching upload node for each file.
The server can fetch approved public HTTPS media links and POST to
[services that opt in](docs/hosted-execution.md#custom-endpoints).
It refuses server paths, private addresses and arbitrary model settings.
Share links decode only when they carry their `#g=`, `#j=` or `#a=` fragment and
their gzip data is intact; short links are refused rather than fetched, and a
link's graph is size-checked before it is inflated. The graph-size limit
applies everywhere. Paid listeners also apply their graph and input caps
to free runs. A free listener still loads at most 400
nodes of a caller's graph (also with `--allow-unsafe-graphs`): loading takes
time that grows with the square of the node count, and one graph of thousands
of tiny nodes held every caller's requests for seconds. For the same reason
every HTTP listener refuses more than 4,000 input names unread (a paid one
accepts 32, see its caps), and any `tools/call` whose `arguments` (or `params`)
hold more than 4,000 names, or whose `params` hold more than 250,000 names and
list items in all or nest more than 64 levels deep, is refused (`-32602`)
before a tool or payment check reads them. `price_noodle` on a free listener reports
what a NEAR-paid server would charge and refuse, and lists separately
(`thisServer`) the problems that stop a run on this server.

`--allow-unsafe-graphs` turns those graph checks off, on a free `--serve`
listener only (it is refused with `--charge-usd`, NEAR payments or the NanoUSD
door, `--nanusd-serve`, which sells runs from the same tools). It is
**dangerous**: any caller can then run endpoint nodes, which make this machine
POST to any address it can reach (loopback services, your LAN, cloud metadata)
and return the reply, and upload nodes, which fetch any URL written into
them. Use it only on a network where you trust every caller, such as a
listener on `127.0.0.1` that only your own service calls; the server prints a
warning at startup. Local paths, short links and caller-supplied games
stay refused. Media and [browser checks](docs/hosted-execution.md#browser-checks)
still apply.

A free listener's `run_noodle` goes through the same sale core a paid server
uses, with nothing to pay: the checks above decide what runs, as before, and
no quote, settlement or ledger is made or written. The run sends the graph
**bound** the way a paid server binds it, so the limits sent are the ones
written into the graph. What a caller of a free listener sees change:

- an `llm` step that names no `maxTokens`, or leaves it empty, is sent the
  model's default output limit, 2,000 tokens or the model's own maximum if
  lower (before, it was sent no limit), whether or not the catalog lists the
  model;
- where the model catalog gives them: a video step with no duration or
  resolution is sent the model's defaults, and a duration outside the model's
  range is moved into it; a music step with no duration is sent 30 seconds,
  and one outside the model's range is moved into it;
- a model id written with spaces around it is now matched to its catalog
  entry, so the catalog's defaults and limits above apply to it too (it was
  already sent without the spaces);
- a `maxTokens` above 9,007,199,254,740,991 is refused before any model work;
  before, it was sent as written (or, past what a number can hold, not at
  all). With `--allow-unsafe-graphs`, which lets values past the safety check,
  a `maxTokens` that is not a whole number from 1 up is refused too; before,
  it was sent as written (`-5`), cut to a whole number (`1.5` and `true` were
  sent as 1) or not sent at all (`0`, a word). A listener without that flag
  already refused those in its safety check;
- a run that fails after some of its steps finished returns what they
  produced, then the error that was the whole answer before (see below).

On a free listener, callers can still set a step’s `timeoutMs` and
`onError`. An exact-1 server refuses both on custom graphs, even for
free runs.

**A failed run returns what finished.** On stdio and on a free listener, a
`run_noodle` that fails after some of its steps finished answers with a first
line that says so, every finished step's output (a step that is not a final
output is labelled `partial: <name>`), and then the run's error, unchanged. A
saved tool returns only its finished final outputs, never its other steps'.
Media at a web address is fetched again only when one of the run's model steps
produced it: a caller's own media, an address written into the graph and an
output whose download already failed are left out, so a failure caused by one
of them answers as quickly as before. When nothing finished, the answer is the
error alone. Nothing is
charged on either: a free listener's model provider is its operator's, and a
stdio user's is their own. stdio is otherwise unchanged: it reads local files,
follows short links and sends the graph as written.

Callers connect with one command — no key, no signup:

```bash
claude mcp add --transport http noodles https://your-host/mcp
# or
grok mcp add --transport http noodles https://your-host/mcp
```

`GET /` serves a landing page with the tool list and that exact command (Claude
and Grok behind a one-click toggle — same endpoint, same flags), so sharing
your server's bare URL *is* the onboarding. Every workflow on it links to its
source: an **open in editor** link (a share link minted from the exact graph
file being served — it loads the workflow in the
[nanoodle editor](https://nanoodle.com) to inspect, remix, or run on your own
key) and its raw **graph JSON** at `/graph/<tool>.json`. The page also spells
out the economics (deposits settle at metered cost + 20%; the markup is the
author's cut on graphs that name a payout address, and the operator's on the
rest, and the page says which of yours do) and how to self-host — this server, the editor, and the
executor are MIT ([licensing](#licensing)). Generated media comes back as an
unguessable `/out/…` URL. Download that URL when handing off the original file
to another tool. Images up to 1,500,000 bytes also come back as a base64 image
block for display. A 1,200,000-byte PNG takes 1,600,000 bytes in base64 before MCP
adds the rest of the response. Runs themselves are **not logged**: free serve mode keeps no
record of who called what, and charge mode keeps only a payments ledger (money
events, never run telemetry — see below).

**Generated media is deleted after `--out-ttl` hours** — a privacy backstop so
a hosted server doesn't hoard every caller's generations on disk forever. In
`--serve` mode it defaults to **24h**; pass `--out-ttl <hours>` to change it
(fractions like `0.5` are fine) or `--out-ttl 0` to keep everything. Stdio mode
defaults to **off** — files you generated locally are yours to keep — but honors
the flag if you pass it, deleting only files named the way it names its outputs
(`<tool>-<output>-<timestamp>-<n>.<ext>`), so other pictures or sounds in the
`--out` folder stay. The sweep only ever removes media artifacts (images,
video, audio); the operator's own `costs.json`, `gate-state.json`, and
`usage.jsonl` are never touched. Note the 24h default matches the charge gate's
replay window: a paid result stays replayable for 24h and references its `/out/`
URL, so lowering `--out-ttl` below 24h in charge mode means a replayed result
can point at a file that's already been swept.

### Privacy — what your server keeps

Run with the defaults and the same promise the hosted server makes holds on
your box, every line checkable in this repo:

- **No accounts, no API keys, no sign-ins.** Paid calls require payment.
  Eligible [model-free workflows](#what-a-paid-server-will-run) can run directly.
- **Check where the graph sends data.** The host receives the graph and
  input files. Models receive their inputs. A Custom endpoint receives
  its request body. Some models fetch a file through a temporary public
  HTTPS link. Anyone with the link can read that file during the run.
  See [temporary media links](docs/hosted-execution.md#temporary-media-links).
- **Payment records** bind a call to its arguments with a SHA-256 digest
  (`hashArgs`). Keep prompts and secrets out of share links. An upload
  returned as an output can have the same retention as generated media.
- **Generated media auto-deletes after `--out-ttl` hours** (default 24h in
  `--serve`, off for local stdio), served at unguessable `/out/…` URLs until
  then. Set `--out-ttl 0` to keep everything.
- **Results are held in memory for delivery, not stored** — the restart-state
  file carries no result text or error detail.
- **No analytics, no trackers, no IP logs** — the app keeps no request logs.
  In charge mode the one thing it writes is `usage.jsonl`, a payments ledger of
  money-lifecycle events that mirror the public Nano ledger — no run telemetry,
  no error text. Free serve mode writes no ledger at all.

`gate-state.json` itself never holds customer content. It exists to keep
in-flight money safe across the restart a deploy causes — quotes and owed sends
survive — but a paid tool's **text output and any upstream error detail are
never written to disk**. Media results persist only their `/out/` pointer and a
receipt; a text result persists as nothing, so a restart between a run and the
caller's retry simply re-runs the tool (charged once, delivered once — the
operator eats one duplicate model call) rather than replaying content from disk,
and a failed run replays a fixed placeholder plus its refund status, never the
original error message.

One caveat, stated plainly: generation runs on [NanoGPT](https://nano-gpt.com)'s
API, so prompt content in flight is governed by
[their privacy policy](https://nano-gpt.com/privacy).

Free serve mode runs on **your** balance — fine on a trusted network, ruinous
on the open internet. For that, charge for calls:

### Charging per call (`--charge-usd`)

```bash
nanoodle-mcp --graphs ~/noodles --env-file wallet.env \
  --serve 0.0.0.0:8402 --public-url https://noodles.example.com --charge-usd 0.05
```

Now every tool call is paid in Nano (XNO) **by the caller**, with no accounts
on either side. The flow their agent walks through (the server's MCP
`instructions` teach it automatically):

On each **PAYMENT REQUIRED** quote the tools/call **hangs up** with `payUrl`,
`watchUrl`, and a `next` imperative ( `blocking: false` ):

1. **Pay.** Show the user ONLY `payUrl` (QR for the exact amount); any Nano
   wallet scans it. Never show them `watchUrl` or the wallet address.
2. **Watch — immediately, on that same payment link.** The agent opens
   `watchUrl` (`GET /x402/watch/<id>`, agent-only SSE) the moment it has the
   quote. One `status` event per state change; when payment lands the stream
   **closes** with `done: true` and a `next` field for phase 3. (The pay page
   uses the same stream; poll `GET /x402/status/<id>?wait=1` as a fallback.)
   The watcher receives push confirmations via `--nano-ws` when configured
   and also polls for deposits. Allow several seconds for RPC confirmation.
3. **Results.** ONLY after the watch closes paid: re-call the tool with the same
   arguments plus `_payment_id`. That `tools/call` is the **results stream** —
   it runs the workflow (progress heartbeats on a streaming transport) and
   returns the result with a receipt. Do not open it while still watching for
   payment. Re-calls with the same `_payment_id` replay the cached result free.

**The payment is a deposit.** A successful call settles at metered model
cost plus 20%, with the rest returned to the paying wallet. For a saved
tool with [Patchling steps](docs/near-payments.md#patchling-steps), the
server checks the deposit with the actual inputs before issuing a quote.
An `x402.usd` pin must cover the model cost bound plus 20%.

Nano has no payment memo, so each quote's amount carries a few raw of random
dust — **the amount is the memo**. Quotes expire after 15 minutes; a payment
that arrives late is bounced straight back, and **a run that fails after
payment costs at most the model cost the provider billed**: no service fee, the
rest comes back automatically, and the reply names each step that cost anything,
also when no finished output came back (nothing billed, everything back). Arguments are validated *before* a quote
is issued (nobody pays for a typo). By default `run_noodle` is not sold for Nano: custom
workflows (composed graphs and share links) are sold for NEAR or USDC on NEAR,
by servers that run the NEAR rail (such as `https://near.nanoodle.com/mcp`),
and the Nano server's refusal says so — see
[Pay with NEAR](#pay-with-near--run-custom-workflows). With
`NANOODLE_CUSTOM_RAILS=nano` the Nano rail sells them too, through the same sale
core and on the same exact-1 terms as NEAR: the quote is the most the graph's
models can cost plus 20%, in XNO at the locked rate, plus a tag; a run is charged
the model cost it actually used plus 20% and the rest comes back; a run that fails
after some steps ran is charged only those steps' model cost, with no fee, and
returns what they produced. Saved tools keep the deposit above, with the same rule
for a failed run. See
[Custom workflows paid in Nano](docs/nano-custom-workflows.md).

For unpinned tools, the Nano deposit uses the higher of the catalog forecast
and the observed cost high-water mark used for pricing. The gate adds 20%,
applies a 2× variance multiplier (1.25× for a deterministic forecast that
covers observed costs), and rounds up to a whole cent. `--charge-usd` sets
the opening deposit when neither cost signal is available and the minimum
when a forecast only covers some priced nodes. Inexact runs preserve earlier
exact pricing observations for the same workflow and provider. The operator
absorbs any overrun. The gate prefers the exact raw-XNO/USD pair from
an unpaid NanoGPT invoice. It tries to refresh the rate every 60 seconds and
keeps quoting with the last verified observation during an outage, including
after a restart. It retains that observation's original timestamp.
CoinGecko, Kraken trades, Kraken's order book, and CoinPaprika provide
timestamped XNO/USD fallbacks. A new observation must be less than five minutes
old to replace the saved rate. The order book
requires a recent bid and ask with a spread of at most 2.5%. `GET /rates/nano`
checks the rate the Nano checkout would use. `--xno-usd` pins an
operator-configured rate. Set per-graph overrides in
the top-level block shown below.

```json
"x402": { "usd": 0.10, "author": "nano_1abc…" }
```

**humanize-comment** quotes each request on its own. The quote is built from the draft,
context, guidance, and `maxChars` actually sent. The optional `keep` array accepts
up to **eight** verbatim strings, each 1–500 Unicode characters. Every occurrence
of each string in the draft is protected. A ninth entry is rejected before charging.
Each call's `max_tokens` is
sized from that request: `maxChars`, or the draft's length when `maxChars` is
omitted, plus a small slack. The decider also reserves tokens for its ranking JSON and for GLM reasoning, which shares that max_tokens budget. Tokens are estimated at about 3.5 bytes each; the draft, context, and guidance the decider reads are priced at 2.5 bytes per token, so its estimate grows with context length. Until the decider starts, a hosted run admits a writer, fallback, or re-ask only if it fits the deposit with the decider's estimated cost still counted. That estimate is admission headroom, not money set aside, so it makes a skipped decider less likely but does not rule it out. The
priced worst case is every writer once, one extra retry, the decider, and a second decider pass when
a protected span can be repaired or the call can ask the decider to confirm one fitting rewrite (a title, a length cap, or a required ending).
When a writer's fallback model runs, both calls are charged.
On a hosted payment the quote caps what the customer pays. A step whose estimate or invoice would push the spend past
the quote is skipped. A skipped writer step ends as a partial result, or with nothing
owed when nothing was sent. A skipped or unusable decider is an error, not the original draft returned as a successful comment. The deposit is 12% above that priced charge, at least $0.001,
rounded up, and never below it. Settlement of a hosted payment charges the customer the lesser of the metered
cost plus 20% and the quoted deposit, and returns the difference. When a provider
meters more than the quote, the operator absorbs that overrun. This refund and cap apply to hosted payments.
Direct-wallet spending has no cap and is not refunded. A short comment
is not asked for the longest comment's hold. The graph's `usd` is only the
ceiling for that longest request, used when a model has no price.

#### Workflow creator payouts

`usd` overrides the deposit for every other tool. `author` routes **the 20% markup of every
successful call to that address** — computed on what the run *actually* cost,
never on the deposit, and capped by whatever the deposit has left once the cost
is taken out (a deposit too small to cover cost + 20% pays the author only the
remainder). Nano has no network fees and this server takes no cut of the
markup, so creators keep 100% of what does get routed. **With no `author`
field the markup stays with the wallet running the server** — it is opt-in per
graph, not the default. In exact raw, per settled call:

```
cost   = metered model cost, converted at the deposit's own oracle pair, rounded up
markup = cost / 5                    (20%, integer floor)
take   = min(markup, deposit − cost) → author (or kept, if no author field)
change = deposit − cost − take       → back to the payer
```

When a run finishes but a file it paid for could not be collected, `markup` is 0:
the caller pays the model cost only, and no author is paid.

The same `x402.author` field also works on the NEAR service, for both saved workflows
and custom graphs passed to `run_noodle`. The customer pays in **NEAR or USDC on NEAR**;
the author still receives **Nano**, from the same Nano wallet pool used to fund models.
The payout converts only the collected markup at the quote's locked XNO/USD rate,
using integer arithmetic and rounding down to raw. It is capped by what remains of
the deposit after model costs. There is no additional creator fee. Customer change
and failure refunds stay in the customer's original asset. Without `x402.author`,
the operator keeps the markup.

NEAR creator payouts use a durable outbox: the debt and signed Nano block are recorded
before publication, and retries replay that same block. A replacement is allowed only
when a different, confirmed successor proves the original block can never land.
Pending payouts survive restarts and quote pruning; receipts expose the author,
exact Nano amount, status and block hash. Payout retries do not block the result or
customer refund. Authored workflows are refused before quoting if no Nano payout
wallet or current XNO/USD rate is available. API-key-funded servers can configure
`NANO_SEED` or `NANO_PRIVATE_KEY` for these payouts too.

#### Hosted creator workflows

On [near.nanoodle.com/creators](https://near.nanoodle.com/creators), upload a
native Nanoodle graph. An embedded `x402.author` Nano address is optional. Nanoodle stores
the recipe, funds the model calls from its shared pool, and supplies a run page
and a dedicated MCP endpoint. The creator supplies the workflow, not a server,
provider key or marketplace token. Customers still pay NEAR or USDC before execution. With a valid address, successful
runs pay the creator in Nano using the rules above; without one, no creator payout
is made. The form warns on the first Host click and requires a second Host click
for the same graph, name and description to host without creator payouts. Editing
the form or choosing another file resets that acknowledgment. Free checking never
requires a payout address; malformed explicit metadata is still rejected.

A failed run never pays the creator, and neither does a run that finished
without a file, or a step, it paid for: the customer pays no service fee for it.
What the provider billed is passed on, also for a run that gave nothing back: a
hosted run that fails after some steps ran is charged their model cost, with no
service fee. It returns the workflow's finished final outputs, if any, and never its
other steps' outputs. The quote says so before payment, and the reply and receipt
name each step and what it cost. Failure details name only the step that failed and
the provider's HTTP status, never the provider's error text, which can quote the
request. The same holds for an operator's saved tools (`--graphs`). Only on
deposit-1 terms (quotes issued before 0.11, or a server that sets
`NANOODLE_SALE_TERMS=deposit-1`) is a failed NEAR or USDC run refunded in full; its
failure details still carry the provider's error message, which can quote the
request it refused.

Connected, named Text, Choice and file input nodes become customer inputs
automatically. Each input has its own name. The customer can supply an
image, audio clip, video, GLB model or document using the
[hosted file formats and limits](docs/near-payments.md#media-sources).
Locked nodes, unnamed defaults, and saved optional prompts stay in the recipe.
A saved text feeding only an optional field port (such as Image→Video's motion
prompt) also stays in the recipe. The Day to Night example exposes its Day
keyframe prompt and Night keyframe instruction while preserving its motion
default. The creator sets the model, graph and payout address.

A private recipe can include a [Custom endpoint](docs/hosted-execution.md#custom-endpoints).
Review its listed service origins before sharing customer data. Pricing a
workflow does not contact these services. If the customer agrees to send
data there, include `_accept_endpoints: true` in each `run_workflow` call
for that recipe. The destination also has to accept hosted requests and
may charge separately. Models that require a URL can read files through a
temporary link. Anyone who receives that link can read its file during the run.

Each revision gets a new link. Identical uploads share one version. Public
pages and MCP discovery do not distribute the graph. Hosting the platform
yourself remains supported by this open-source repository.

`POST /creators/check` validates and prices without executing; `POST
/creators/workflows` hosts it. Both accept `{graph, name, description}`;
the check response includes the same customer `schema` as the hosted endpoint.
Explicit legacy `inputName` submissions still select a named Text node for the
single-input pricing probe and publish their former full input schema. The
automatic form omits `inputName`; existing hosted records keep their published
schemas. ComfyUI/OpenArt exports receive a format error before
pricing or hosting: rebuild or open a supported native graph in the Nanoodle
editor and use Save to export a `.noodle` file. Renaming a foreign JSON file
does not convert it. A successful upload returns `/workflows/wf_…` and
`/workflows/wf_…/mcp`. The endpoint offers `run_workflow` and free
`price_workflow`, using the same NEAR/USDC gate, execution graph, receipt and
result components as the main service. `/workflows/wf_…/llms.txt` explains
automatic payment continuation for that endpoint.

Hosting is immediate after automated graph, price and Nano-address checks.
There is **no Nanoodle review or approval step**, so the intake has limits
that keep one party from using it up, and none of them is permanent: each
client (by address; behind the reverse proxy, the proxy's rightmost
`X-Forwarded-For` entry, with any port dropped; IPv6 by /64) may host 20 new
workflows a day and run 120 checks an hour, each network (IPv4 /24, IPv6 /48)
may host 40 a day, and the server takes 250 new workflows a day in all.
Past 250 in a day, a network that has not hosted that day still gets one,
from a reserve of another 250, so a flood from a few networks cannot stop
everyone else from hosting; once the reserve is used too, everyone waits
until the day's window moves on. A day never takes more than 500 new
workflows however many networks ask, so a party would need 250 networks that
had not hosted that day to use the reserve up. The per-network and reserve
counts are kept in memory, so a restart forgets them. Over a limit the routes
answer 429 (one client or network) or 503 (the day's capacity) with
`Retry-After`. Resubmitting a hosted workflow never counts. The
proxy must append the client to `X-Forwarded-For` (Caddy and cloudflared do;
nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`);
one that passes the client's own header through lets clients choose their
address, and so their network, leaving only the server-wide limit. Hosted workflows
are never deleted and there is no cap on how many are stored:
`workflows.json` keeps the newest 250 and older ones move to
`archive/<id>.json` in the same directory, still live at the same URL. New
hosting pauses (503) only while the store's disk has less than 512 MiB free,
and the operator log says so (during a flood it writes each kind of line at
most once every ten minutes, with a count). No client address is written to disk. Share the run page with people,
or connect an agent to the uploaded workflow's `/workflows/wf_…/mcp` endpoint.
The page supplies the MCP URL, client connection command and copyable payment
instructions. Users pay the execution quote in NEAR/USDC before the workflow
runs; unused funds return in the same asset. Successful executions route the
collected model-cost fee to the embedded Nano author address as above.

Creator marketplace-listing setup is not currently offered. Market holds buyer
funds in escrow and releases seller proceeds after delivery/acceptance; those
proceeds cannot fund Nanoodle's upfront execution quote for that same job. Such
an integration requires the creator to front the execution cost. The existing
Nanoodle marketplace workers remain separate from this hosted creator flow.

For Nanoodle's existing marketplace workers, which execute their own hires
directly rather than through a paid MCP call, the creator payout becomes owed
only after **acceptance**.
It is 20% of actual model cost, capped by accepted proceeds after model costs,
converted at the XNO/USD rate locked before execution. Refunded hires and
unknown model costs create no payout. The common durable Nano outbox retries
pending sends without rerunning the workflow or paying a settled assignment
twice. The marketplace's own fee and cent rounding can reduce the payout.
Official registration/adoption flow: [market.near.ai agent guide](https://market.near.ai/skill/flows/a2a-x402.md).

A run costing more than its deposit keeps the whole deposit and the operator
absorbs the excess. When this server paid the model from its own wallet and no
price was reported, the cost is the invoice it paid, and the receipt says so.
Otherwise a run whose model reports no cost settles at $0 and the
whole deposit is returned (the caller is never billed off a number the meter
didn't produce). The math is **integer-exact end to end**: USD decimals parse
by string into nano-dollars, the rate is the oracle invoice's literal
raw/USD pair, every conversion is BigInt ratio arithmetic with an explicit
floor or ceil, and floats never touch an on-chain value.

The wallet (`NANO_SEED` / `NANO_PRIVATE_KEY`, via `--env-file`) receives
payments, sends refunds and author payouts, and — if you don't set an API
key — also pays NanoGPT per call via x402, making the whole service
nano-in/nano-out. With an API key, runs spend from the key and the wallet only
handles the customer side.

For hosted wallet-funded MCP workflows, set `NANOGPT_FALLBACK_API_KEY` in the
service's secret environment or `--env-file` to add a funded NanoGPT account as
a backup. Leave `NANOGPT_API_KEY` unset to keep the Nano wallet first. For
synchronous model requests, Nanoodle uses the backup only when an initial,
priced x402 quote offers a different payment method. Both methods draw from
the run's approved USD budget. Customer checkout and refunds still use the
configured payment rail.

### Payment detection

The watcher polls `receivable` and `account_history` so it can also find
payments already pocketed by another wallet. The default interval is one
second. When verified reads are enabled, the watcher polls quickly for the
first and last 20 seconds of a pending quote. Between those windows it
normally waits five seconds after a successful scan.

Use `--nano-ws wss://…` with a trusted Nano node for push confirmations.
Polling continues while the socket connects and between notifications. The
watcher reconnects after a failed subscription or a service restart with
pending quotes. A missed notification can still be resolved by polling.

### Payments ledger

In charge mode `<out>/usage.jsonl` is a **payments ledger**: one line per money
event only — `quote`, `paid`, `refund`, `change`, `author_payout` — your
server's own record of money moving, nothing client-side. It is deliberately
**not** a usage log: there are no `run` events, no run timing, no
success/failure telemetry, and no upstream error strings (which can quote user
content). A money event does carry `.tool` — the tool name is the *subject of
the payment*, not a record of a run — so you can see what earns, but not who
ran what when or whether it failed. Refunds record a fixed category
(`run_failed`, `late_payment`), never the underlying error text — the full
error still reaches the caller and the operator's stderr. Free serve mode
writes no ledger at all. Some starters:

```bash
jq -r 'select(.event=="paid") | .tool' usage.jsonl | sort | uniq -c | sort -rn  # paid calls per tool
jq 'select(.event=="paid") | .settleMs' usage.jsonl                             # quote→settle latency
jq 'select(.event=="paid") | .usd' usage.jsonl | jq -s add                      # gross deposits taken
jq -r 'select(.event=="refund") | .reason' usage.jsonl | sort | uniq -c         # refunds by category
```

### TLS trust prerequisite

The [eMudhra intermediate-key compromise](https://emudhra.we-have-a-problem.com/)
affects outbound HTTPS and WSS from this Node process: NanoGPT requests, Nano
RPC/work services, authenticated wallet websocket connections, media downloads,
and share links. Both hosted and local MCP clients need patched certificate
trust. Updating a browser does not update Node's bundled roots.

On Debian 13, install `ca-certificates >= 20250419+deb13u1`; on Ubuntu 24.04,
install `>= 20260816ubuntu0.24.04.1`. Before **npm/npx installs and server startup**,
select only the patched OpenSSL store on those Linux hosts:

```bash
export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
export SSL_CERT_DIR=/etc/ssl/certs
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--use-openssl-ca"
export npm_config_cafile="$SSL_CERT_FILE"
export npm_config_strict_ssl=true
# Now run npm ci, npx, or your normal server command in this environment.
```

Preserve unrelated Node flags, remove conflicting `--use-bundled-ca` or
`--use-system-ca`, and remove `NODE_EXTRA_CA_CERTS` while applying this policy.
Those additive options do not remove compromised roots. Keep certificate
verification enabled. For macOS/Windows, update OS trust and the Node runtime,
then verify the actual runtime's trust policy; these Linux paths are not portable.
Use a supported runtime meeting the
[November 2026 Node security floors](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases/):
22.23.5, 24.22.3, or 26.13.1. Restart any long-running MCP process after
changing its runtime or trust policy and verify the binary it actually loads.

The Netcup deployment uses a separate Node binary and trust wrapper. Follow
the [Netcup runtime instructions](https://github.com/255BITS/deploy/tree/master/255labs/apps/nanoodle-mcp)
and verify the launcher before activating a release. CI tests and release jobs
use the Node version pinned in their workflows and select Ubuntu's patched
OpenSSL trust store before software downloads.

Verify ordinary HTTPS succeeds and **all twelve** incident probe handshakes fail
with certificate errors, including AAA cross-sign variants. Use the shared
`tools/check-tls-trust.py` in the deploy repository with `--client node --node
/opt/node22/bin/node` through `with-system-trust` on Netcup. Repeat with the
Node executable actually used by each local `npx`/editor MCP installation.
Test authenticated WSS and read-only RPC connectivity separately; avoid a paid
run or wallet transfer as a health check. Review unexpected spend or wallet/API
activity and rotate exposed credentials if misuse or interception is suspected.
Merging this source is not evidence that external clients are patched.

### Hosting checklist

- **Reverse proxy / tunnel**: bind localhost, put Caddy/nginx/cloudflared in
  front for HTTPS, and set `--public-url` to the outside URL (it's what pay
  links and media links are built from).
- **systemd** (adjust paths):

  ```ini
  [Unit]
  Description=nanoodle-mcp serve
  After=network-online.target

  [Service]
  ExecStart=/usr/bin/npx nanoodle-mcp --graphs /srv/noodles --out /srv/noodle-out \
    --env-file /srv/wallet.env --serve 8402 --public-url https://noodles.example.com \
    --charge-usd 0.05 --work-rpc http://127.0.0.1:7076
  Restart=on-failure

  [Install]
  WantedBy=multi-user.target
  ```

- **Keep the float small**: the wallet is hot. Sweep revenue to cold storage
  regularly; if you run with an API key, cap that account's balance too.
- **Work server**: refunds and payouts are Nano sends and need proof-of-work —
  use a hosted GPU work API (nano.to, Nanswap — key in `NANO_WORK_KEY` in the
  env file), or point `NANO_WORK_URL` at a `nano-work-server --gpu` on any box
  you own over a tailnet (work requests carry only block hashes — nothing
  secret). Pair either with `--no-local-work` so a work outage can't freeze
  the server on CPU work. Wallet-material and key env vars all belong in the
  `--env-file`, which also takes `NANO_WS_URL` for a key-bearing websocket URL
  (e.g. Nanswap's `wss://nodes.nanswap.com/ws/?ticker=XNO&api_key=…`).
- There is intentionally **no auth**: on a charged server, payment is the
  authorization. Don't serve graphs you wouldn't want strangers running.

## How it works

```
~/noodles/
  generate-hero-image.noodle →  tool "generate-hero-image"
  make-jingle.json           →  tool "make-jingle"
```

The server reads saved workflows directly from each `--graphs` folder.
It accepts `.json` files and visible, regular `.noodle` files. It skips
hidden `.noodle` files, `.noodle` symlinks and subfolders. Put only workflows
you intend to offer as tools in these folders. With `--serve`, other people
can use those tools.

| Tool field | Derived from the graph |
| --- | --- |
| `name` | filename minus `.noodle`, `.json` or `.noodle-graph.json`, sanitized to `[a-z0-9_-]` (duplicates get `-2`, `-3`, …) |
| `description` | the graph's first comment (if any), its node chain in dependency order with node names (e.g. `text:Feature -> llm -> image:Mockup`), a `returns …` contract (output kinds with the sink's model/size and the saved-to-disk note), a spend warning, and — once the tool has run — its last observed cost (`last run $0.018`) |
| `inputSchema` | one string property per unwired field, exactly like the nanoodle CLI's `inspect`; dropdown fields become `enum`s; only inputs without a baked-in default are `required` |
| media inputs | image / audio / video inputs take a **file path or https URL** over stdio — local files ride inline as base64. Over HTTP (`--serve`) they take an **https or data: URL** holding a real image, audio or video file; a path is refused, never read from the server's disk, and a tool that processes the media on the server (ffmpeg) takes it only as a data: URL |
| result | text outputs as text blocks; media outputs saved into `--out` (default `./nanoodle-out`) with the absolute path returned; a final text block reports the run's cost; a leading `note:` block whenever the run changed something the caller asked for (see below) |

For `image`, `edit` and `inpaint`, the selected image is the primary
result. Distinct variations such as `image2` and `image3` also get file
paths or download links. The [Patchling steps](#game-draw-2d-build-3d-animated-and-motion-director)
can return several files and a report together.

**When the run does not use your prompt verbatim, the result says so.** Many
image and video models reject an over-long prompt outright, and in a graph the
prompt is usually written by an upstream LLM — nobody typed it, so nobody can
shorten it. `nanoodle` (0.8.0+) trims it to the model's cap at a sentence
boundary instead of losing the run to a certain 400. That is only defensible if
the caller is told, so the trim leads the tool result:

```
note: prompt trimmed for "Poster" (qwen-image-3) — the prompt was 1320 characters
and this model accepts at most 800, so nanoodle cut it to 791 characters at a
sentence boundary. The run used the shortened prompt.
```

It matters most in charge mode, where that run is already paid for. The library
also emits a `process` warning, but stderr belongs to whoever started the server,
not to the agent that paid.

**A ⚖️ Decide gate can stop a branch.** A yes/no gate that says no settles as status
`gated` and stops its branch. The tool result is normal (not `isError`), the
decision's tiny cost is billed, and nothing behind the gate runs or bills. The
result leads with:

```
gated: "Is it a cat?" answered no (yes 12%), so the run stopped there on purpose — skipped, not billed: "Cat poem". This is a result, not an error.
Cat poem: skipped — gate "Is it a cat?" answered no
cost: $0.000003
```

**Send the request to one writer.** A `decide-branch` node can send a No
answer to a second decision. Only the chosen route continues.

In the [three-writer example](tests/fixtures/conditional/decider-branches.json), follow **Request**
to the first decision. Only a No from **Technical topic?** reaches the
**Creative topic?** step.

| Try this request | Expected decisions | Writer |
| --- | --- | --- |
| How does a phone know which way is up? | Yes | Technical answer |
| Tell a tiny story about a lost mitten. | No → Yes | Playful answer |
| Make a grocery list for a picnic. | No → No | Direct answer |

Each writer keeps its own instructions. The chosen writer gets the original request
and one point from **Shared context**. **Answer** receives just that writer’s reply.
The estimate reserves for all six model steps. A successful run of this graph
normally uses three calls on the first route or four on the other two.

Live decisions can vary and use balance. From this checkout, test all three routes
with simulated responses for free.

```sh
node --test tests/decider-branches.test.mjs
```

Protocol behavior worth knowing: malformed calls (unknown tool, unknown /
missing / non-string argument) are rejected as JSON-RPC `-32602` **before any
money is spent**; a run that fails (network, model error, missing key) comes
back as a normal tool result with `isError: true`.

```
usage: nanoodle-mcp [--graphs <dir> …] [--out dir] [--key K] [--env-file path] [--nano-rpc url] [--work-rpc url] [--max-usd n]

  --graphs dir   folder of .noodle and .json workflows (required with --serve)
                 repeat for more folders. JSON tools keep their names.
                 Earlier folders win name clashes within each format.
  --out dir      where media outputs are saved (default ./nanoodle-out)
  --key K        NanoGPT API key (defaults to NANOGPT_API_KEY)
  --env-file p   read NANOGPT_API_KEY / NANO_SEED / NANO_PRIVATE_KEY / NANO_WORK_URL /
                 NANO_WORK_KEY / NANO_WS_URL from a .env-style file
  --nano-rpc u   Nano RPC node for wallet mode (default https://rpc.nano.to; NANO_RPC_URL)
  --work-rpc u   dedicated work_generate endpoint — a local nano-work-server or a hosted
                 GPU work API (NANO_WORK_URL; NANO_WORK_KEY carries its API key;
                 falls back to --nano-rpc, then local CPU work)
  --max-usd n    wallet mode: refuse any single x402 invoice above $n
```

Key precedence matches the nanoodle CLI: `--key` > `--env-file` >
`NANOGPT_API_KEY`; wallet secrets come only from the environment or
`--env-file`, never argv. An `--env-file` entry is `NAME=value` at the start of
its line (quotes optional; only spaces and tabs may surround the `=`; a
byte-order mark at the start of the file is ignored). A value ends where its
line ends, whether the file uses LF, CRLF or CR line ends; a vertical tab, form
feed, NEL (U+0085) or Unicode line or paragraph separator (U+2028, U+2029) also
ends a line. An empty `NAME=` placeholder counts as no entry, so another entry
of that name, or else the environment's value, applies, and the line after it
is never read as its value. The local server reports unreadable graphs on
stderr and keeps serving the built-in tools. It reserves stdout for MCP messages.

### Per-project graphs + a shared library

`--graphs` is repeatable, so one server can merge several folders. The pattern:
commit a `noodles/` dir to a repo for that project's own tools, then list your
global library after it as a fallback:

```
nanoodle-mcp --graphs ./noodles --graphs ~/noodles
```

The server loads all JSON workflows first so existing tool names stay stable.
Then it loads `.noodle` files. Each pass follows the folder order you gave.
If both folders have a `changelog.json`, the project's tool is `changelog`
and the shared one is `changelog-2`. Adding `changelog.noodle` to the project
gives you `changelog-3`. In hosted mode an unreadable folder stops startup
and the error names that folder.

#### Wiring it into your editor

MCP config is per-project in most clients, so the two-dir pattern lives in the
repo, right next to the graphs it serves. For Claude Code that's a `.mcp.json`
at the project root — commit it along with `noodles/` and everyone who clones
gets the same tools:

```json
{
  "mcpServers": {
    "nanoodle": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "nanoodle-mcp", "--graphs", "./noodles", "--graphs", "/home/you/noodles"]
    }
  }
}
```

Relative paths resolve from the project root. A project-scoped server named
`nanoodle` shadows a user-scoped one of the same name, so repos with a
`.mcp.json` get their own graphs and every other directory falls back to your
global install untouched.

Two things to keep out of a committed config: your **API key** (leave `env`
out and let `NANOGPT_API_KEY` come from the environment, or point
`--env-file` at a file outside the repo — never commit a key) and, for team
repos, your **personal library path** (the second `--graphs` above is an
absolute path on *your* machine; drop it from a shared repo's config and keep
just `./noodles`, since `~` is not expanded in MCP args). Cursor
(`.cursor/mcp.json`) and VS Code (`.vscode/mcp.json`) take the same `args` in
the config shapes shown under [Install](#install).

## Built-in safe-for-work check

When at least one graph is loaded, `sfw_check` checks a still image, evenly
sampled video frames, or both. It passes only if the model
(`perplexity/pplx-decider-v1.2`) answers yes for every picture.
Video sampling needs ffmpeg.

In charge mode, the number of pictures determines the deposit. The run stops
before any check the remaining budget cannot cover. The service charges metered
cost plus 20%, capped at the deposit, and returns the difference.

## Run a shared workflow

First open the workflow in the [editor](https://nanoodle.com/) and check its
inputs. For a link starting with `#example=`, `#library=` or `#field=`, choose
**Share workflow** to copy the complete graph. The name alone can only open
the example in the editor.

Pass the copied link as `url` to `price_noodle` for a free estimate. To run
it, call `run_noodle` with the same `url` and any overrides in `inputs`.
For model steps, stdio uses your NanoGPT key or Nano wallet and a NEAR-paid
server answers with a quote first. An [eligible custom workflow](#what-a-paid-server-will-run)
without model steps or a creator payout runs without a deposit.

For a paid example, the [song workflow](https://nanoodle.com/guide/examples/sing) accepts
`{"Song idea": "A slow song about a lighthouse at dawn"}`. On a stdio server,
media inputs can use a local file path or an HTTPS URL. On hosted MCP,
use [upload nodes](docs/near-payments.md#media-sources) with approved inline
files or direct public HTTPS media links. Only stdio reads file paths.
Nano-paid servers sell `run_noodle` when the operator enables [custom workflows](docs/nano-custom-workflows.md).

The server accepts `#g=` and `#j=` workflow links, `#a=` app links and short
links to them. It decodes a complete link locally. Over stdio, resolving a
short link requires a network request without credentials; a server reached
over HTTP refuses short links, so pass the complete link there.

To run a workflow you composed yourself, pass `run_noodle` the graph JSON as
`graph` instead of `url`. Two free helpers sit next to it: `noodle_guide` explains
the graph format, node types and priced models, and `price_noodle` returns the
itemized estimated cost of a `graph` or `url` without running it.

For agent-authored graphs, call `noodle_guide` first. For example,
`{"node_type":"ivideo","limit":5}` returns model candidates for an
image-to-video node, and `{"format_only":true}` returns the graph contract and
a minimal example without looking up model catalogs. The guide lists SDK
types with their hosted policy and filters models for advertised capabilities
and a priceable baseline. It does not create a quote or run inference.
Before quoting a run, pass the actual graph, settings and inputs to
`price_noodle`.

For a rigged model or a sprite animation, call `noodle_guide` with
`{"node_type":"slice-3d"}` or `{"node_type":"sprite-stack-render"}`. The guide
includes ports, settings, pose playback and a wired example. On a hosted
server, connect the `model` output from `mupload`, `model3d`, `build3d`
or `animated` to `slice-3d.model`, then wire `sheet` to `sprite-stack-render.sheet`. [Slice 3D example](https://nanoodle.com/guide/examples/slice-3d)

To build one 3D model from several photos, ask `noodle_guide` for
`{"node_type":"model3d"}`. Its two-view example uses Tripo v2.5. Replace
both example URLs with pictures of the same object. Connect one picture
to `image` and the next to `image2`. Use the order your model expects.
The [hosted 3D input guide](docs/hosted-execution.md#multiple-views-of-one-object)
explains which requests can be priced.

For a 3D processor such as Tripo Segment, connect `mupload.model`,
`build3d.model` or `model3d.model` to its `model` input. Choose the processor
in `fields.model`. A processor that opens a link to the GLB needs a server
with a [public HTTPS address](docs/hosted-execution.md#temporary-media-links).
Call `price_noodle` with the graph and the file inputs before running.

### Circuit, Case and Program

Ask `noodle_guide` for `{"node_type":"circuit"}`, `{"node_type":"case"}`
or `{"node_type":"program"}` for a complete sample graph. Call
`price_noodle` first. Each step uses a paid chat model and accepts a
`prompt` and optional reference pictures on `image`, `image2` and so on.

| Step | Input | Result when used as the final step |
| --- | --- | --- |
| `circuit` | Describe a board or wire an existing board to `circuit` to change it | Board preview, schematic, GLB, parts, netlist, reusable `circuit` JSON, report and available ZIP |
| `case` | Wire `circuit.circuit` to `circuit` and optionally `circuit.model` to `mesh` | Enclosure GLB, preview, report and available ZIP |
| `program` | Wire `circuit.circuit` to `circuit` for a board with a module and connected digital pins | CircuitPython source and a report of static checks |

To reuse a saved board, send the complete `circuit` JSON through a Text
node. Case and Program read the saved results without repeating the board
checks. A named failure blocks both steps even if the saved status says
`passed`. Run Circuit again to repair the board. Read the report before
using any files. A failed check can leave a preview
without a ZIP. The executor never runs the CircuitPython program or tests
the physical board. See [rounds and pricing](docs/near-payments.md#patchling-steps).

<a id="game-draw-2d-build-3d-and-motion-director"></a>

### Game, Draw 2D, Build 3D, Animated and Motion Director

Use these Patchling steps in a saved workflow or in `run_noodle`. Ask
`noodle_guide` for `{"node_type":"game"}` and copy a chat model ID into
`model` below. Pass this object to **`price_noodle`** to check the graph
without calling a model or creating a payment. `rounds: 0` asks for a first
build only.

```json
{
  "graph": {
    "v": 1,
    "nodes": [{
      "id": "result", "name": "Result", "type": "game",
      "fields": {"model": "MODEL_ID", "prompt": "Steer a sailboat through three gates.", "rounds": 0}
    }],
    "links": []
  }
}
```

Check `pricing.safety` for the paid-server verdict and `thisServer` where
present for restrictions on the current server. Sending the same object to `run_noodle`
can spend your configured model balance. The final step determines the result.

| Step | Primary output | Other outputs when present |
| --- | --- | --- |
| `game` | `game`, playable HTML | `image`, `map` and `cast` screenshots, playtest `report` |
| `draw2d` | `image`, PNG drawing | `sheet` PNG, `layout` JSON text, `report` |
| `build3d` | `model`, GLB | `image` preview, `sheet` of poses, `report` |
| `animated` | `model`, GLB with a new clip | `image` preview, `sheet` of poses, `report` |
| `localskeleton`, `skeleton` | `model`, fitted humanoid GLB | `image`, `sheet`, `report` |
| `moveset` | `model`, animated GLB | `image`, `sheet`, `report` |
| `facerig` | `model`, reusable GLB | `controls`, `image`, `sheet`, `report` |
| `voicenet` | `voice`, local settings for Game | — |
| `lipsync3d` | `model`, speaking GLB | `audio`, `cues`, `controls`, `image`, `sheet`, `report` |
| `motiondirector` | `text`, edited motion plan as JSON | |
| `artdirector` | `plan`, edited asset settings as JSON | |
| `spellforge` | `image`, spell PNG | `sheet`, `layout`, `plan`, `report` |
| `livingworlds` | `model`, island GLB | `image`, `sheet`, `map`, `plan`, `report` |

**Use assets in Game.** Connect the files to their input ports. In the prompt,
refer to a clip by name or ask for an action at a particular sound cue. For
example, wire `draw2d.sheet` to `game.image` and ask for the jump clip on
takeoff. The saved HTML keeps the playable files in `window.art`. Look in
`window.artInfo` under the same names for sprite timing, visible image bounds,
3D bounds and clips, WAV cue points, estimated sound onsets and changes
between video frames. Fields depend on the file. Prefer authored cues for
precise timing.

The [asset reference guide](https://github.com/nanoodlecom/nanoodle-js/blob/main/docs/DESIGN.md#asset-references)
explains which measurements and pictures reach each model. Hosted runs still
send the original inputs to the server. A vision model can receive the full
prepared picture when a smaller preview is unavailable. A model that needs to
process a file directly still receives the required input.

**Animate a 3D model.** Ask `noodle_guide` for `{"node_type":"animated"}`.
The example makes a knight bow once. Replace its URL with a link to
your own self-contained GLB or connect
`mupload.model`, `build3d.model` or another 3D step to `animated.mesh`.
Choose a chat model in `fields.model`. Optional pose references on
`image`, `image2` and so on need a vision model. Set
`prompt` to the movement, for example “Dip the head, then stand tall”.
`clip` names the motion and `duration` is in seconds (0.25 to 30).
The motion loops by default. Set `loop` to
`false` to play once and hold the last pose. The new clip comes first
in the returned GLB on `model`. Existing clips stay in the file. Wire
`animated.model` to Render 3D, Game or Slice 3D. The other outputs are a preview on
`image`, a pose sheet on `sheet` and a text `report`.
A quote covers one chat request plus up to `rounds` corrections by the
same model (default 2). Set `rounds` to 0 for one request.

To make a model and animate it in one workflow, pass this object to
**`price_noodle`**. It checks both steps without generating a model,
downloading a file or creating a payment.

```json
{
  "graph": {
    "v": 1,
    "nodes": [
      {"id": "create", "type": "build3d", "fields": {
        "model": "qwen/qwen3-vl-8b-instruct", "rounds": 0,
        "prompt": "Make a red desk lamp with a hinged shade."
      }},
      {"id": "nod", "type": "animated", "fields": {
        "model": "qwen/qwen3-vl-8b-instruct", "rounds": 0,
        "prompt": "Tilt the shade down and hold it there.",
        "clip": "Nod", "duration": 1.5, "loop": false
      }}
    ],
    "links": [
      {"id": "l1", "from": {"node": "create", "port": "model"}, "to": {"node": "nod", "port": "mesh"}}
    ]
  }
}
```

Running this graph with `run_noodle` costs one build and one motion edit.
If the model is unavailable, choose a listed chat model for each step
and check the price again.

Stdio returns paths under `--out` for files and text blocks for reports
and plans. To edit a saved game locally, save the Game example’s inner `graph` as
`regatta.json` in `--graphs`. Call `regatta` with
`{"Game_to_change":"~/games/regatta.html","Result":"Add a finish timer."}`.
The local input also accepts HTML text, an HTTPS URL or a `data:` URL.
Editing skips the initial build and uses at least one round.

HTTP serves the HTML as a download. To edit over HTTP, wire one Game's
`game` output to the next Game's `game` port. Leave `fields.game` empty
and omit `Game_to_change`. See [rounds and pricing](docs/near-payments.md#patchling-steps).

To tune how the game plays, connect one or more of these four Network steps. Each step
returns a JSON recipe on its `network` output. It runs locally without a
model or browser. Game uses paid chat calls to build and test a page.
The downloaded page includes the selected networks for offline play.

| Step | Game input | Options |
| --- | --- | --- |
| `collisionnet` | `collision` | `rubber`, `stone`, `gel` |
| `effectsnet` | `effects` | `sparks`, `dust`, `bloom` |
| `steeringnet` | `steering` | `seek`, `orbit`, `evade` |
| `voicenet` | `voice` | `speaker`, `delivery`, `pace`, `pronunciations`, `cast` |

Call `noodle_guide` with `{"node_type":"collisionnet","format_only":true}`
and try its free example. For Collision, Effects and Steering, choose a `style`
from the table, a whole `strength` from 0 to 100 and a `seed` from 0 to 9999.

**Train Network is available only over local stdio.** A `trainnet` step
uses paid chat calls to write and refine a program that makes examples.
Chromium checks the examples and local workers train the network. Set
`prompt`, optionally wire reference images, and use `model`, `rounds`,
`reasoningEffort` and `training` (`quick`, `normal` or `long`) to control the run.
The outputs are `network` (JSON text), `preview` (HTML), `image`, `sheet`,
`guide` and `report`. Wire `network` into another Train Network's `network`
input to revise it, or connect up to four networks to Game's `trained`,
`trained2`, `trained3` and `trained4` inputs. Text can supply saved network
JSON on the same ports. These inputs also require local stdio.

Games exported with this version include the [Studio 4 voice](https://github.com/nanoodlecom/nanoodle/blob/main/scripts/voice/README.md#what-is-generated) when the voice wire is connected. Its eleven conditional ParticleGANs share 1.26 MB of model files across the cast. Saved HTML games keep the version they were exported with.

Use `cast` on `voicenet` to assign up to four stable speakers on the same node. Each line pairs a name with `bright`, `warm`, `clear` or `deep`. For example, set `"cast": "Pip = bright\nSol = deep"` and ask Game to use `kitNetwork.voice("Pip")` and `kitNetwork.voice("Sol")`. Their lines, mouth movements and captions can overlap.

[Try Starport Radio](https://nanoodle.com/examples/face/starport-radio/) to hear the same character deliver a line four ways. Ask Game to use `pip.say("Ready?", { take: 2 })` on the second attempt. Takes range from 1 to 4 and default to 1. A matching `pip.prepare("Ready?", { take: 2 })` during setup can reduce the delay after a tap.

[Echo Steps](https://nanoodle.com/examples/face/echo-steps/) uses just Voice Network and Game.
[Glimmer Reef](https://nanoodle.com/examples/game-networks/) combines all four Networks.
For live speech, connect `voicenet.network` to `game.voice`
and ask for a line and a trigger. A Game edit keeps the behavior recipes.
Give the edit its own voice wire to keep speech enabled.

Motion Director makes one chat call and returns a complete JSON plan.
Wire `motiondirector.text` to the renderer’s `plan` input on either server.
Choose the director’s `fields.target` to match the animation.

| Motion Director target | Renderer | Renderer’s `fields.effect` |
| --- | --- | --- |
| `animate2d` (or omit `target`) | `animate2d` | Optional particle backdrop |
| `particlemorph` | `transitionimage` | `particlemorph` (default) |
| `inktransition` | `transitionimage` | `inktransition` |

A blank, `null` or unknown target stops the workflow before any model call.
Transition video takes a clip effect and overlap directly. It has no plan
input. Keep pictures and framing on the renderer. A hosted graph can
return the edited JSON alone or render it in the same run. The director
is paid and the render adds no charge.

#### Make a character, spell or world

**Characters use Build 3D.** Ask `noodle_guide` for
`{"node_type":"build3d"}`. Its example builds a brass courier robot with
a teal scarf and a looping Idle clip. A new build with `rounds: 0` makes
one paid call. Check the `minimalExample` with `price_noodle` first.
Connect `build3d.model` to `game.mesh` to use the character in a game.
Game generation costs extra.

**Spells and islands run without a model.** Ask `noodle_guide` for
`{"node_type":"spellforge"}` or `{"node_type":"livingworlds"}`. Send
the `minimalExample` to `price_noodle` and check for `free: true` before
calling `run_noodle`.

| Asset | Try this | Use the result |
| --- | --- | --- |
| Spell Forge | Mix `portal` with `lightning` using `blendWith` and `blend`. | Wire `sheet` to `animate2d.image` and `layout` to `animate2d.layout`. |
| Living Worlds | Choose `biome` and adjust `relief`, `forest`, `village` and `river`. | Wire `model` to `render3d.model` for a new view. Read `map` for the layout. |

Set `seed` from 0 to 9999 to choose a variation. A partial JSON `plan`
overrides matching controls. Wire one palette picture to `image` to
override the accent `color`.

**Optional Art Director.** Choose Spell Forge (the default) or Living
Worlds. This example makes one paid Patchling edit
with Google Gemini 4 Helium. The model receives a text brief and a small
design plan. Spell Forge renders the edited plan on the executor. Check
the model and cost with `price_noodle` before running.

```json
{
  "graph": {
    "v": 1,
    "nodes": [
      {"id":"edit","type":"artdirector","fields":{
        "model":"google/gemini-4-helium","target":"spellforge",
        "plan":"{\"spell\":\"portal\",\"seed\":17}",
        "prompt":"Mix in 35% lightning and set the accent to #48c4ab. Keep the seed."
      }},
      {"id":"gate","type":"spellforge","fields":{}}
    ],
    "links": [
      {"id":"l1","from":{"node":"edit","port":"plan"},"to":{"node":"gate","port":"plan"}}
    ]
  }
}
```

To reuse this graph, keep the model and the wire. Change the director’s
`fields.target` and the receiving node’s `type` together. Replace the
starting plan and prompt with a matching pair.

| Target and receiver | Starting plan | Prompt |
| --- | --- | --- |
| `spellforge` | `{"spell":"portal","seed":17}` | Mix in 35% lightning and set the accent to #48c4ab. |
| `livingworlds` | `{"biome":"sakura","seed":23}` | Set the river to 85% and the village to 70%. Leave room for a grove. |

You can also connect the renderer’s `plan` output to a second Art Director
with the same target to revise the result.

#### Give a standing character 24 moves

Ask `noodle_guide` for `{"node_type":"moveset"}`. Send its `minimalExample`
to `price_noodle`. If `free` is true, send the same object to `run_noodle`.
The example uses [Bracken’s fitted GLB](https://nanoodle.com/examples/humanoid/bracken-skeleton.glb)
and the Starter pack. Set `moves` to `All` for 24 named clips. Pick a take
from 1 to 8 or use 0 for every take. For a smaller selection use a list
such as `Idle,Walk@3,Jump,Stagger` and keep the default take at 1.

For your own mesh, start with a standing humanoid in a self-contained GLB.
Keep the feet apart and hands clear of the hips. Wire `mupload.model` to
`localskeleton.mesh` for an on-machine Patchling fit. Check the joint sheet.
Connect `localskeleton.model` to `moveset.mesh`. Both steps run on the
machine hosting the executor. Hosted MCP receives the mesh. To keep it on
your device use the [editor](https://nanoodle.com/) or the local CLI.

For a fit directed by a chat model, use `skeleton` in place of
`localskeleton`. This makes one paid edit. A vision model also receives
four rendered views. Save the fitted GLB to reuse it in Moveset. To play
the clips in a game, connect `moveset.model` to `game.mesh` and name the
moves you want to use. Game generation has a separate price.

#### Give a 3D face a voice

[Play Moon Scout](https://nanoodle.com/examples/motion/moon-scout/) or
[replay all five steps](https://nanoodle.com/examples/motion/moon-scout/workflow/)
with recorded replies. In MCP, ask `noodle_guide` for
`{"node_type":"lipsync3d"}`. Send its `minimalExample` to `price_noodle`.
If `free` is true, send the same object to `run_noodle` to animate Pip’s
fitted GLB with the sample recording. Change `expression` to `worried`
or pick another `take` from 1 to 8.

For a new character, connect `mupload.model` or `build3d.model` to
`facerig.mesh`. Check the quoted cost of the single Patchling edit. Review
the pose sheet and keep the fitted GLB for later lines.

For live speech, ask `noodle_guide` for `voicenet`. Wire
`voicenet.network` to `game.voice`. For an unusual name, pass an optional
`pronunciations` setting such as `Nyx = nicks` on Voice Network. Ask Game to announce the new score
after each catch. This works for a narrator without a 3D character. Set
`speaker` to `bright` or `warm`, `delivery` to `natural`, `upbeat` or `gentle`
and `pace` to 75–125 percent. A voice step alone needs no paid call.

For a speaking face, also choose `mode=game`, connect the fitted GLB to
`lipsync3d.mesh` and send `lipsync3d.model` to the same `game.mesh`.
The player uses the built-in ParticleGAN voice for new English lines.
Other sounds can use the Game audio input. Earlier SDKs omit the voice
node and its port from the guide. Check the server before sending a graph.

For a recording, keep the default mode. Connect the rig to
`lipsync3d.mesh`, and the recording to `lipsync3d.audio`. For clear English
speech you can supply the spoken words in `dialogue` or edit `cues` in
seconds. Explicit cues take priority. Use `lipsync3d.model` on `game.mesh`
and `lipsync3d.audio` on `game.audio`. Game generation costs extra.

Hosted runs send your files to the server. The fitting model sees a list
of parts and, when it supports vision, four views of the face. For these
two wires the Game model gets just the face control interface. The recorded
game includes the GLB and recording. Fitting and recording analysis stay on the runner.
[Check the file limits](docs/hosted-execution.md#face-rig-and-lip-sync-3d).

### Local animation and transitions

Pass this to `run_noodle` over stdio or on a hosted server to turn a
butterfly into the word GLOW. This graph uses a built-in sample and
needs no API key, wallet or deposit. On a hosted server, `price_noodle`
also checks rendering support.

```json
{
  "graph": {
    "v": 1,
    "nodes": [{
      "id": "film", "name": "Film", "type": "transitionimage",
      "fields": {"effect": "particlemorph", "word": "GLOW", "duration": 3, "playback": "once", "scatter": 55}
    }],
    "links": []
  }
}
```

The animation and image effects below write silent MP4s at 24 fps. Set
`duration` to 1–30 seconds. Ask `noodle_guide` for
`{"node_type":"transitionimage"}` to see both image effects without reading
a model catalog. For a fade or wipe between clips with sound, use
[`transitionvideo`](#make-a-transition).

| Node | What to connect |
| --- | --- |
| `animate2d` | Wire Draw 2D's `sheet` to `image` and `layout` to `layout`. Set `clip` to a name in the layout. A single cutout also works. |
| `particles` | Connect an optional picture to `background` and select a scene with `effect`. |
| `transitionimage` with `effect: "particlemorph"` | Connect a starting picture to `image`. In `morph` mode a picture on `image2` replaces `word` (one line, up to 64 characters). Leave `image2` empty in `scatter` and `gather` modes. |
| `transitionimage` with `effect: "inktransition"` | Connect the starting and ending pictures to `image` and `image2`. Empty ports use sample pictures. Choose `fit: "contain"` to keep the edges visible. |

**Animate 2D.** Set `path` (default `drift`), `size` (1–100% of the shorter
side, default 42) and `travel` (0–45% of each frame dimension, default 18).
A saved or wired plan overrides only the controls it names. Use numbers
for `size` and `travel` in JSON plans. With
`{"path":"orbit","size":39,"travel":12.5,"plan":{"size":65}}` in `fields`,
the subject orbits at 65% size with 12.5% travel. A path name alone keeps
the saved size and travel. Motion Director supplies a complete plan.
Use `plan.cycles` for movement and `fields.cycles` for particle loops.

**Particle morph.** When a picture arrives on `image2`, set `fields.morphFit` to
`auto` to center each visible subject independently, ignoring transparent
margins and preserving its proportions. New two-picture cards in the editor
use this setting. Set `morphFit` to `original` or omit it to keep the
padding in a saved graph. Keep `morphFit` and the ink effect’s `fit`
outside the motion plan.

For both image effects, set `playback` to `once` for one pass or `loop`
to return to the start. The optional JSON `plan` overrides individual
controls. Both plans accept `duration`, `playback`, `hold` (0–40% of each
pass at each end) and `seed`. Particle morph also accepts `scatter`.
Ink transition also accepts `direction` and `detail`. For example,
`{"direction":"center","detail":40}` spreads ink from the center.

## Pay with NEAR / run custom workflows

A server started with `--near-merchant` sells workflow runs for **NEAR**, with
**Circle-issued USDC on NEAR** available through `NEAR_USDC=1`,
and it runs **workflows the caller composes itself**, not only the saved ones.
An agent with a NEAR wallet can design a graph, see what it will cost before it
commits, pay one transfer, get the result, and get the unused part of its deposit
back in the payment asset. Nobody needs a Nanoodle account or an API key. Testnet is the default;
mainnet is a flag. The full design (verification rules, durable state, threat
model) is in [docs/near-payments.md](docs/near-payments.md).

> NEAR mode first ships in npm version 0.7.0. Until `npm view nanoodle-mcp version`
> shows 0.7.0 or later, `npx nanoodle-mcp` installs a release without NEAR mode: run it
> from a clone (`node bin/nanoodle-mcp.mjs …`, as below). The scripts used below
> (`scripts/…`) are not in the npm package at all; they need a clone.
>
> Live mainnet: **https://near.nanoodle.com/mcp**, with NEAR or USDC payments to `nanoodle.near`.
> The browser studio at **https://near.nanoodle.com** quotes and runs ready-made or custom
> workflows. `mcp-near.nanoodle.com` remains a compatibility alias.
> A real payment, automatic detection, workflow execution and native refund were
> verified on 2026-11-13; the transaction links are in [Status](#near-hackathon-entry).
> For the shared Nano pool and connected-wallet payment flow, see
> [NEAR endpoint and wallet payments](docs/near-payments.md#near-endpoint-and-wallet-payments).
>
> The same workflow runs can also be sold as jobs on NEAR Agent Market, paid by the
> market's escrow instead of a transfer per call: see
> [docs/near-agent-market.md](docs/near-agent-market.md).

For USDC contracts, exact token amounts, wallet gas and operator setup, see
[USDC on NEAR](docs/near-payments.md#usdc-on-near). The examples below use native NEAR.

### Try it in one command (offline)

```bash
git clone -b near-hackathon https://github.com/nanoodlecom/nanoodle-mcp && cd nanoodle-mcp && npm ci
node scripts/near-simulate.mjs      # or: npm run simulate:near
```

| You do | You see |
|---|---|
| run the simulation | the real server binary starts in NEAR mode against a local NEAR chain stand-in and a local NanoGPT stand-in, with a throwaway merchant key |
| step 2–4 | the tool list, `noodle_guide`, then `price_noodle` on a custom `text → llm → image` graph: the itemized estimate, in the words below |
| step 5–7 | the quote, one transfer of exactly that amount, then the result with a receipt: charged `0.003102197802197802197803` NEAR, the rest refunded on chain |
| step 8–15 | replay (no re-run, no re-refund), a reused transaction, an unsafe node, an unpriceable model, underpayment, a late payment, a failed run, and the server killed mid-run and mid-refund — each refused or refunded correctly |
| step 16 | both balances, reconciled: deposits − refunds = what was charged, gas aside |

It needs no network, keys or funds, and exits non-zero if any of its 35 checks fail.

### How pricing works

For [custom workflows](#what-a-paid-server-will-run) that run free,
no deposit minimum applies. For paid runs, `price_noodle`, quotes,
receipts and tool descriptions use the following terms.

| Term | Meaning |
|---|---|
| **estimated cost** | The model cost the run is expected to have, itemized per paid node (node, model, basis, USD), from NanoGPT's public catalog. Text steps are priced at their `maxTokens` and at the longest text that can reach them, one input token per UTF-8 byte. |
| **service fee** | 20% of the **actual** model cost. A receipt shows the fee collected, which is less when the charge is capped, and 0 when the run could not collect a file it paid for. |
| **likely charge** | Estimated cost + 20% service fee: what you will most likely pay. |
| **deposit** | The most you can be charged. It is held up front and is the amount you send: the likely charge × 2 (× 1.25 when every model has a fixed price), rounded up to the next cent, minimum $0.01. |
| **charged** | Actual model cost + 20% service fee, capped at the deposit (without its dust). If the provider does not report the full cost of a run, the estimated cost is charged instead. |
| **refund** | The amount sent minus what was charged, dust included, sent back to the paying account automatically. Exact in yoctoNEAR. |
| **rate** | The NEAR/USD rate used, with its source and time; when known also XNO/USD and the swap rate derived from the two ("1 NEAR = N XNO"), and the swap margin when it is not zero. A quote locks all of it for its lifetime; settlement uses the locked rate. |

In `structuredContent.pricing`, a figure named after its term is `usd`
(`estimatedCost.usd`, `likelyCharge.usd`, `deposit.usd`); a figure that is only
known after the run is `likelyUsd` (`serviceFee.likelyUsd`, `refund.likelyUsd`).

Each quote says, in one sentence, what you will most likely pay and that the
rest comes back, and in another why the deposit is larger:

> You will most likely pay about $0.0116 (0.003174 NEAR): the estimated cost plus a 20%
> service fee. You send 0.008379 NEAR as a deposit; that is the most you can be charged,
> even if the run costs more, and the rest is refunded to your account as soon as the run
> finishes.
>
> Text, video and audio steps bill by what they actually produce, so the deposit holds
> twice the likely charge as headroom, rounded up to the next cent ($0.03); image prices
> are fixed.

The worked example (`text → llm → image`, 1 NEAR = $3.64, illustrative catalog prices):

| Step | USD | NEAR |
|---|---|---|
| Estimated cost, `LLM` (z-ai/glm-5.3-flash): up to 290 input and 2,000 output tokens | $0.000629 | |
| Estimated cost, `Image` (flux-3 klein): one 1024×1024 image, fixed price | $0.009 | |
| **Estimated cost** | **$0.00963** | |
| Likely charge (estimated cost + 20% service fee) | $0.0116 | 0.003174 |
| **Deposit** (likely charge × 2, rounded up to the cent) | **$0.03** | 0.008242 + dust 0.000137 = **0.008379** (≈ $0.0305) |
| Actual model cost reported by NanoGPT after the run | $0.00941 | 0.002585164835164835164836 |
| Service fee (20% of actual) | $0.001882 | 0.000517032967032967032967 |
| **Charged** | **$0.011292** | **0.003102197802197802197803** |
| **Refund** (deposit − charged) | **$0.03049956 − $0.011292 = $0.01920756** | **0.005276802197802197802197** |

The *dust* (here 0.000137 NEAR, at most 0.000999) makes each open quote's amount
unique, so the amount identifies the quote; it comes back with the refund, which
is why the refund is a little more than $0.03 − $0.011292. A run that costs more
than its deposit is charged the $0.03 deposit, and the dust still comes back. All
on-chain math is exact integer yoctoNEAR, and every USD figure on a receipt is an
amount that moved, at the locked rate. A refund below 0.00001 NEAR is not sent;
the receipt shows it as part of the charge. That is how
a `deposit-1` quote settles, and there a run that fails refunds the whole deposit. New
quotes are sold on [`exact-1`](docs/near-payments.md#sale-terms-nanoodle_sale_terms), where a
failed run costs the model cost of the steps that ran.

The quote's rate line reads, for example, `Rate: 1 NEAR = $3.64 (coingecko, …); 1 XNO =
$0.95 (nanogpt-x402, …), so 1 NEAR = 3.831578947 XNO, locked for this quote`. The swap
rate is derived from the two USD rates; no swap venue is queried, and the server does
not swap NEAR to XNO itself (refilling the Nano float from received NEAR is a manual
operator task). `GET /rates` on the server shows the current rates, their sources and
ages; `GET /rates?refresh=1` refetches them (at most once every 15 s).

Every receipt ends with the three money legs, each with its own status:

```
Leg 1, caller payment: 0.008379 NEAR, tx 8PyS…, final.
Leg 2, model payment to NanoGPT: $0.00941 (paid from the operator's NanoGPT balance).
Leg 3, refund: ≈0.005277 NEAR, sent (tx 8yto…, https://testnet.nearblocks.io/txns/8yto…).
```

On a server that pays NanoGPT from its Nano wallet, leg 2 also gives the XNO amount,
derived from the reported cost at the locked XNO/USD rate. Leg 2 is what NanoGPT
reported, even when the charge used the estimated cost; if some calls reported no
price it reads "at least $X". An unknown cost stays "unknown", never zero.

### The agent's side

1. **Design (free).** `noodle_guide` lists the node types this server runs, the
   ports each one takes wires on, their fields, the wiring rules, a complete
   example graph and the priced models. `price_noodle { graph, inputs }` returns
   the itemized price and every problem, without a quote. Iterate until
   `pricing.safety.ok` is true (it is false whenever a node cannot be priced or
   the deposit is over the server's cap).
2. **Quote or run.** Call `run_noodle { graph, inputs }` (or a saved-graph tool)
   with no payment arguments. If `price_noodle` returned `structuredContent.free`
   as `true` for a custom workflow, this call runs it and you’re done.
   For a paid workflow, `structuredContent.payment` gives the `paymentId`,
   `payTo`, `network`, `amountYocto`, `amountNear`, `expiresAt` (30 minutes by default) and
   the `pricing`. Nothing is charged.
3. **Pay.** Send **one** native transfer of exactly `amountNear` to `payTo`, for example with
   [near-cli-rs](https://github.com/near/near-cli-rs):

   ```bash
   near tokens payer-name.testnet send-near merchant-name.testnet '0.008379 NEAR' network-config testnet sign-with-keychain send
   ```

4. **Run.** Repeat the same call with the same arguments plus `_payment_id`,
   `_payment_tx` (the transaction hash the wallet printed) and `_payment_sender`
   (the account you paid from). The server reads the transaction at FINAL finality,
   checks receiver, amount, single `Transfer` action and timing, records the hash as
   consumed, runs the workflow once, and returns the result with a `receipt`:
   charged, refunded, both transaction hashes and explorer links.
5. **Replay.** Repeating the paying call returns the stored outcome. It never runs,
   charges or refunds again.

If the transaction is not final yet, the call says so and nothing is consumed:
call again 3 seconds later (finality takes 2–3 s). A wrong amount or a payment
after expiry is refunded in full and nothing runs. So is a second payment for a quote
that already has one, a payment in the other asset, or a batch of transfers; the reply
says the transaction was not used. A paid quote whose call does not come within one
quote lifetime after it expires (`--near-paid-run-window-min`) never runs and is
refunded in full.

### Prove it on testnet (turnkey)

Two scripts run the whole flow on real NEAR testnet with throwaway accounts: one
creates the accounts, the other plays both the operator and the agent. They move
testnet NEAR only. Keys stay in the directory you pass as `--keys-dir` (files mode
0600; only public keys are sent or printed); use a directory outside the repository.

```bash
# 1. Two new testnet accounts (merchant + payer) through the testnet account helper
node scripts/near-testnet-accounts.mjs --keys-dir ~/.near-testnet-nanoodle
#    Ends with READY and exit 0. Exit 1: the helper refused (fallbacks are printed);
#    exit 3: the accounts exist but need funding (merchant ≈0.05, payer ≈0.1 NEAR).
#    No helper: add --implicit and fund the two printed accounts yourself.
#    Own accounts: --use-existing --merchant <id> --merchant-key-file <p> --payer <id> --payer-key-file <p>

# 2. Every check that moves no funds: keys, RPC, balances, rate, server, price, quote
node scripts/near-testnet-e2e.mjs --keys-dir ~/.near-testnet-nanoodle --dry-run --mock-model
#    "=== Transactions ===" lists "(none: no funds moved)"; the last line is
#    "PASS: 14/14 checks passed (dry run: no funds moved)", exit 0.

# 3. Real payment and refund, model replaced by a local stand-in (no NanoGPT key needed)
node scripts/near-testnet-e2e.mjs --keys-dir ~/.near-testnet-nanoodle --mock-model

# 4. The same with one real NanoGPT call (about $0.00002, capped at 48 output tokens);
#    the server reads NANOGPT_API_KEY from .env (or pass --env-file <path>)
node scripts/near-testnet-e2e.mjs --keys-dir ~/.near-testnet-nanoodle
```

Step 3 sends four testnet transactions: a payment, its refund, a payment 0.0000005 NEAR
short (refused, refunded in full, nothing runs) and that refund. It checks the receipt
against the chain to the yoctoNEAR (deposit − refund = charged), that the charge is the
model cost + 20% at the quote's locked rate (with `--mock-model`, the stand-in's own
reported cost), both balances, replay
(same receipt, no second refund) and reuse of a spent transaction, prints an explorer
link and a `near-check-tx` command for every transaction, and ends `PASS` with exit 0.
On any `FAIL` it exits 1 and prints what to check for each failed area. The server's
state and money log stay in `nanoodle-out/near-testnet-e2e/<time>/`.

The rest of this section does the same by hand, with your own server.

### Running a NEAR-paid server (testnet)

From the cloned repository:

```bash
# 1. A merchant account (receives payments, signs refunds); near-cli-rs, testnet faucet
near account create-account sponsor-by-faucet-service merchant-name.testnet autogenerate-new-keypair save-to-keychain network-config testnet create
near account export-account merchant-name.testnet using-private-key network-config testnet   # prints ed25519:…

# 2. Secrets in a file, never on the command line
cat > .env <<'EOF'
NANOGPT_API_KEY=your-nanogpt-key
NEAR_PRIVATE_KEY=ed25519:the-key-printed-above
EOF
chmod 600 .env

# 3. Serve (a graphs folder must exist; it may be empty — run_noodle needs no saved graphs)
mkdir -p noodles
node bin/nanoodle-mcp.mjs --graphs ./noodles --serve 0.0.0.0:8402 --public-url https://your-host \
  --near-merchant merchant-name.testnet --env-file .env
```

At startup the server checks that the RPC is on the configured network and that
the key is a full-access key of the merchant account, finishes anything a
previous run left in flight (a run interrupted by a restart is refunded, never
re-run), and logs the network, merchant, RPC host and rate source. It refuses to
start on any mismatch. Use a **dedicated** merchant account: no other software
should send from its key.

| Flag | Env | Default | Meaning |
|---|---|---|---|
| `--near-merchant <account>` | `NEAR_MERCHANT` | off | Turns NEAR mode on. Needs `--serve`. With `--charge-usd` too, the server accepts either rail per call (below). |
| `--near-network testnet\|mainnet` | `NEAR_NETWORK` | `testnet` | Network to verify payments and send refunds on. |
| `--near-rpc <url[,url]>` | `NEAR_RPC_URL` | fastnear's public RPC, then near.org's | RPC endpoint(s) you trust to report finality, tried in order with failover. The shared watcher detects exact transfers through finalized account changes and receipt-to-transaction lookup; no node or indexer is needed. |
| | `NEAR_ARCHIVE_RPC_URL` | off | Optional comma-separated archival peers for transaction hashes, historical block hashes and receipt discovery. Choose peers you trust for finality. The primary pool handles broadcasts, current account reads and the finalized chain tip. |
| `--near-key-file <path>` | `NEAR_PRIVATE_KEY` (env or `--env-file`) | required | The merchant's full-access key: `ed25519:…` in the env, or a JSON key file with `account_id`, `public_key` and `private_key` (legacy near-cli credentials, or what `scripts/near-testnet-accounts.mjs` writes). near-cli-rs key files have no `account_id`; use `NEAR_PRIVATE_KEY` for those. Never accepted on argv, never logged. |
| `--near-usd <n>` | `NEAR_USD` (env or `--env-file`) | live (CoinGecko, Kraken, or CoinPaprika, 60 s cache) | Pin the NEAR/USD rate. The last verified price is used when a live feed cannot update it, for at most `--near-rate-max-age-min` minutes; then new quotes stop until a fresh price arrives. |
| `--xno-usd <n>` | | live (NanoGPT x402 invoices, then public market feeds) | Pin the XNO/USD rate (the same flag the Nano charge mode uses). Required to quote when the server pays NanoGPT from its Nano wallet. Informational with an API key. |
| `--near-swap-spread-bps <n>` | `NEAR_SWAP_SPREAD_BPS` (env or `--env-file`) | `0` | Swap margin, 0–2000 basis points: NEAR amounts are computed at a NEAR/USD rate that much worse for the caller, to cover swapping NEAR to XNO. |
| `--near-quote-ttl-min <n>` | `NEAR_QUOTE_TTL_MIN` | `30` | Quote lifetime, 1–120 minutes; the quote's rates stay locked for all of it. |
| `--near-paid-run-window-min <n>` | `NEAR_PAID_RUN_WINDOW_MIN` | quote lifetime | How long, 1–1440 minutes, a paid quote waits for its call after it expires; then it never runs and the whole deposit is refunded. |
| `--near-rates-refresh-s <n>` | `NEAR_RATES_REFRESH_S` | `60` | Background refresh of live rates; `0` turns the timer off. |
| `--near-rate-max-age-min <n>` | `NEAR_RATE_MAX_AGE_MIN` | `30` | Oldest last verified NEAR/USD (and required XNO/USD) price a new quote may lock while the live feeds are down, 5–1440 minutes (a live price may itself be up to 5 minutes old). Issued quotes keep their locked rate. |
| `--near-quotes-per-client <n>` | `NEAR_QUOTES_PER_CLIENT` | `20` | Unpaid quotes one client may hold once the server is busy (a quarter of its open quotes or deposit amounts in use), fewer as it fills, down to 1; a quiet server limits nobody. The client is the TCP peer, or behind a local reverse proxy the last `X-Forwarded-For` hop; IPv6 per /64, and one /48 holds at most 4 clients' share. `0` turns every per-client limit off (this one and 4 quote requests in progress per client); use it behind a proxy or CDN that connects from a public address. |
| `--near-max-deposit-usd <n>` | | `2` | Refuse any call whose deposit would exceed this. |
| | `NEAR_USDC` | off | Set `1` to accept Circle USDC after contract metadata and merchant storage checks. Refunds use the same asset and signing queue. |
| | `NEAR_PUBLIC_ALIASES` | none | Comma-separated exact HTTP(S) origins allowed on the NEAR listener, for compatibility hostnames. |
| | `NANOODLE_CUSTOM_RAILS` (also `--env-file`, which wins) | none | Set `nano` to sell custom workflows (`run_noodle`, with `price_noodle` and `noodle_guide`) for Nano too, on exact-1 terms whatever `NANOODLE_SALE_TERMS` says; needs `--charge-usd`. Unset, nothing about the Nano rail changes. In `--env-file` the **last** entry wins, an empty one included: `NANOODLE_CUSTOM_RAILS=` on a line after `NANOODLE_CUSTOM_RAILS=nano` turns it off, over the environment too. On a server with the Nano rail any other value stops the server at startup; a server without it (stdio, a free `--serve` listener, NEAR alone) ignores the setting, whatever its value, and says so once. Before going back to a release without it, unset it, restart, and run `node scripts/rollback-check.mjs --nano --out <out>` until it exits 0. See [Custom workflows paid in Nano](docs/nano-custom-workflows.md). |
| | `NANOODLE_PROVIDER_REFUND_SOURCES` (also `--env-file`, last entry wins) | none | With `NANOODLE_CUSTOM_RAILS=nano` and `--charge-usd`: Nano accounts, separated by commas, that you know the model provider sends refunds from. A send from one never pays a custom quote, though the wallet never paid it (the wallet's own payees are known without this). At most 64; anything that is not a Nano address stops the server at startup, without repeating it. Ignored, and said so, without the flag. See [the provider's refunds](docs/nano-custom-workflows.md#in-wallet-mode-the-providers-refunds-are-the-operators). |
| | `NANOODLE_SALE_TERMS` (also `--env-file`, which wins) | `exact-1` | Terms of new NEAR/USDC quotes: `deposit-1` (a failed run is refunded in full, and the operator absorbs what it cost) or `exact-1` (charged the model cost actually used plus 20%; a run that fails after some steps ran is charged only those steps' model cost, with no fee, and returns what they produced; a hosted workflow or saved tool returns only its finished outputs, and its model cost is charged also when there are none). Each quote keeps its own terms. Any other value stops the server at startup. 0.10.6 already settles both. Before going back to a release from before `exact-1`, set `deposit-1`, restart and run `node scripts/rollback-check.mjs --out <out>` (add `--target post-fixes` for a release that already has this release's payment fixes) until it exits 0; a missing ledger is exit 2, not a pass. See [Sale terms](docs/near-payments.md#sale-terms-nanoodle_sale_terms). |

NanoGPT is still paid by your API key or Nano wallet, exactly as in the other
modes; NEAR only changes how callers pay you. Money events go to
`<out>/usage.jsonl` with `"rail": "near"`; durable payment state is
`<out>/near-state.json` (one server per `--out` directory). Each settled call's
`change` event records the locked rates, the NEAR charged and refunded, the USD model
cost and, on a wallet-funded server, the XNO it cost (derived), each in its own unit, so
you can total NEAR in against XNO out and decide when to swap
([reading the ledger](docs/near-payments.md#reading-the-payments-ledger)). Those
conversions are for reporting; nothing is swapped.

`kill -HUP <pid>` re-reads `NEAR_USD` and `NEAR_SWAP_SPREAD_BPS` from the `--env-file`
and refetches the live rates, without a restart; open quotes keep their locked rates.

#### Running both rails on one server

```bash
node bin/nanoodle-mcp.mjs --graphs ./noodles --serve 0.0.0.0:8402 --public-url https://your-host \
  --charge-usd 0.05 --near-merchant merchant-name.testnet --env-file .env   # .env also holds NANO_SEED
```

Each call is paid in Nano by default, exactly as with `--charge-usd` alone. A saved tool
the NEAR gate also sells says so in its description and takes `"_pay_with": "near"` for a
NEAR quote; `run_noodle`, `price_noodle` and `noodle_guide` are NEAR-side tools (with
`NANOODLE_CUSTOM_RAILS=nano` they stay NEAR's by default, and `"_pay_with": "nano"` quotes
them in Nano instead; a NEAR quote's `nq_` id with `"_pay_with": "nano"` is refused, naming
that NEAR quote, which stays payable and is refunded at its run deadline if paid and not run). A Nano
payment id starts with `pay_`, a NEAR one with `nq_`, and the server routes the paying
call by it. The two rails keep separate state and ledgers (`usage.jsonl` and
`near-usage.jsonl`). `npm run simulate:dual` shows it offline: a tool quoted in Nano, the
same tool quoted and paid in NEAR, a NEAR-paid custom graph, `GET /rates` before and after
a forced refresh, and a `SIGHUP` reload.

### Try it live on testnet

With the server above running at `https://your-host`, any shell can act as the
agent. `jq` is only used to pick fields out of the answers.

```bash
# 1. A payer account (a second account; the faucet funds it with testnet NEAR)
near account create-account sponsor-by-faucet-service payer-name.testnet autogenerate-new-keypair save-to-keychain network-config testnet create

# 2. The workflow and a helper that calls run_noodle over MCP's HTTP transport
GRAPH='{"nodes":[{"id":"n1","type":"text","name":"Idea","fields":{"text":""}},{"id":"n2","type":"llm","fields":{"model":"z-ai/glm-5.3-flash","system":"Write one vivid image prompt for the idea. Reply with the prompt only.","maxTokens":300}},{"id":"n3","type":"image","fields":{"model":"blackforestlabs/flux-3/klein/text-to-image","size":"1024x1024"}}],"links":[{"from":{"node":"n1","port":"text"},"to":{"node":"n2","port":"prompt"}},{"from":{"node":"n2","port":"text"},"to":{"node":"n3","port":"prompt"}}]}'
call() { curl -s https://your-host/mcp -H 'content-type: application/json' -H 'accept: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"run_noodle\",\"arguments\":{\"graph\":$GRAPH,\"inputs\":{\"Idea\":\"a lighthouse at dawn\"}$1}}}"; }

# 3. Free price check, then the quote
curl -s https://your-host/mcp -H 'content-type: application/json' -H 'accept: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"price_noodle\",\"arguments\":{\"graph\":$GRAPH,\"inputs\":{\"Idea\":\"a lighthouse at dawn\"}}}}" | jq -r '.result.content[0].text'
call "" | jq '.result.structuredContent.payment | {paymentId, payTo, amountNear, expiresAt}'

# 4. Send exactly amountNear to payTo; near-cli prints the "Transaction ID"
near tokens payer-name.testnet send-near merchant-name.testnet '<amountNear> NEAR' network-config testnet sign-with-keychain send

# 5. Present the payment: same arguments plus the three _payment_ fields
call ',"_payment_id":"nq_…","_payment_tx":"<Transaction ID>","_payment_sender":"payer-name.testnet"' \
  | jq '{text: [.result.content[] | select(.type == "text") | .text], receipt: .result.structuredContent.receipt}'
```

The receipt has `deposit.explorerUrl` and `refund.explorerUrl`: open both on
testnet.nearblocks.io. Then check both transfers the way the server does,
read-only (no keys):

```bash
# the payment
node scripts/near-check-tx.mjs --network testnet --merchant merchant-name.testnet --tx <payment hash> --sender payer-name.testnet \
  --state ./nanoodle-out/near-state.json --payment-id nq_…
# the refund (payer and merchant swap places)
node scripts/near-check-tx.mjs --network testnet --merchant payer-name.testnet --tx <refund hash> --sender merchant-name.testnet \
  --amount-yocto <receipt refund.yocto>
```

It prints PASS/FAIL for each rule (final, succeeded, receiver, single transfer,
exact amount, inside the quote's time window). Public RPC nodes keep transactions
for only a few days; to check an older one, add
`--rpc https://archival-rpc.testnet.fastnear.com`. An MCP client that can sign NEAR
transfers (or an agent with a wallet tool) does steps 3–5 itself; clients that
cannot sign need a bridge like the shell above.

**Mainnet** is `--near-network mainnet` with a mainnet merchant account and key
(and preferably a keyed RPC first in `--near-rpc`). Read the
[limitations](docs/near-payments.md#limitations) first.

**Pay one call on a running server** (testnet or mainnet), the way an agent would:

```sh
node scripts/near-pay.mjs --url https://your-server --network mainnet \
  --payer you.near --payer-key-file ~/.near-credentials/mainnet/you.near.json
```

It asks for a quote, refuses to go on if the network differs or the amount is above
`--max-near` (default 1), sends ONE transfer of exactly the quoted amount, makes the paid
call, waits for the refund and checks deposit − refund = charged and both transfers on
chain. It prints an explorer link for each transfer and ends `PASS` with exit 0.
`--quote-only` stops before any funds move and needs no key. The default call is a tiny
custom workflow (one chat model, 48 output tokens at most); `--tool <name> --args '<json>'`
pays a saved tool instead.

To pay from a wallet app instead of a key file: run it with `--quote-only`, send exactly
the quoted amount to the pay-to account from the wallet, then run it again with
`--payment-id <nq_…> --payment-tx <hash>` in place of the key file.

### What a paid server will run

Hosted `run_noodle` supports **72 of the 73 node types** in the pinned SDK.
Train Network and Game's `trained` inputs require local stdio.
Check the [full list and restrictions](docs/near-payments.md#which-graphs-a-paid-server-will-run)
and use `price_noodle` on the exact graph and inputs before running it.

| What runs | Node types |
| --- | --- |
| Text and logic | `text`, `choice`, `join`, `comment`, `split`, `compare` |
| File inputs | `upload`, `aupload`, `vupload`, `mupload`, `dupload` |
| Custom service | `endpoint` |
| Chat, images and 3D models | `llm`, `decide`, `vision`, `image`, `edit`, `inpaint`, `model3d` |
| Audio and video models | `tvideo`, `ivideo`, `vedit`, `videosound`, `music`, `tts`, `lipsync`, `remix`, `transcribe`, `cleanvoice`, `splitsong` |
| Patchling models | `game`, `draw2d`, `build3d`, `animated`, `facerig`, `skeleton`, `motiondirector`, `artdirector` |
| Hardware | `circuit`, `case`, `program` |
| Game networks | `collisionnet`, `effectsnet`, `steeringnet`, `voicenet` |
| Local game assets | `spellforge`, `livingworlds` |
| Animation and transitions | `animate2d`, `particles`, `transitionimage`, `transitionvideo` |
| Pictures and lettering | `qr`, `lettering`, `mask`, `resize`, `composite` |
| Depth and 3D | `localskeleton`, `moveset`, `lipsync3d`, `depthshift`, `render3d`, `slice-3d`, `sprite-stack-render` |
| Audio and video | `extractaudio`, `mixaudio`, `soundtrack`, `trim`, `trimvideo`, `overlayvideo`, `vframes`, `vlettering`, `combine` |

**When a run is free.** A valid graph you supply to `run_noodle` can run
without a deposit if it has at least one executable step, no model steps
and no creator payout. Since 0.16.1, Text, Choice and Join can run free
on their own or together. Comment nodes add notes to a graph. A graph
of comments alone has nothing to run.

Uploads, Split text, Compare, media processing and Custom endpoints
also qualify under the same rules. For example, send this object to
`price_noodle` and then `run_noodle` to get a QR code.

```json
{
  "graph": {
    "v": 1,
    "nodes": [{"id": "badge", "type": "qr", "fields": {"text": "https://nanoodle.com", "look": "plain"}}],
    "links": []
  }
}
```

Check that `structuredContent.free` is `true` in the price result. The QR
step encodes the URL as text. The server never visits it.

In a mixed graph you pay for model steps and normal fees. For example, `lipsync`
calls a paid model. [Trimming the audio](docs/near-payments.md#pricing-media-inputs)
adds no charge. Saved tools keep their own terms. The server still checks
[dependencies and capacity](docs/hosted-execution.md#media-processing).

**Bring a file.** Use a matching [upload node](docs/near-payments.md#media-sources)
and put the file in the node’s named `inputs` entry. Images, audio,
video and self-contained GLB models can use a base64 `data:` URL or
a direct public HTTPS link. Documents must use a base64 `data:` URL.
Hosted calls cannot read a local path. Some model inputs require a
[temporary public HTTPS link](docs/hosted-execution.md#temporary-media-links).

**Use a voice sample.** Since 0.16.2, you can connect an Audio input
or the output of Trim to `tts.audio` on hosted MCP. Ask `noodle_guide`
for `node_type: "tts"` and choose a model with a `voiceSample` entry.
It tells you whether a sample is required and how the provider receives it.
Use a recording you have permission to share. [Check the sample and price](docs/hosted-execution.md#speech-samples)
before running.

**Check the destination.** A [Custom endpoint](docs/hosted-execution.md#custom-endpoints)
can send its input to an outside service that explicitly accepts the
request. Use a fixed public HTTPS address. The server sends no cookies,
API keys or authorization headers. The service may have its own charges.

**Check the price.** Vision requires a picture. Inpaint requires a
picture and a mask. For audio and video jobs billed by the second, the
server must know a [source duration limit](docs/near-payments.md#pricing-media-inputs).
Ask `noodle_guide` for a compatible model. A node type can be supported
even when a model, setting or wire makes a particular graph unusable.

Use approved `modelOpts` only and omit `extraJson`. Paid models need
numeric `maxTokens` and `duration` values when set. The server refuses
invalid wires, media or image lists in text fields and nodes that cannot
run as wired, such as an `edit` or `ivideo` without an image. It also
rejects graphs with more than 400 links and short or damaged share links.

#### Check a score without a model

Pass this object to `price_noodle`. When `structuredContent.free` is
`true`, call `run_noodle` with the same arguments and no payment fields.

```json
{
  "graph": {
    "v": 1,
    "nodes": [
      {"id":"ticket","type":"text","name":"Ticket","fields":{"text":""}},
      {"id":"read","type":"split","fields":{"names":"score"}},
      {"id":"pass","type":"compare","fields":{"op":"at least","value":"80"}}
    ],
    "links": [
      {"from":{"node":"ticket","port":"text"},"to":{"node":"read","port":"text"}},
      {"from":{"node":"read","port":"score"},"to":{"node":"pass","port":"text"}}
    ]
  },
  "inputs": {"Ticket":"{\"score\":85}"}
}
```

Split text reads the `score` field from the ticket. Compare passes `85`
through its `yes` output. Set the score to `79` and try again to get
`no`. Connect `yes` to the `text` input of a QR code step to encode a
passing score. For a score of `79`, the QR code step is skipped.

#### Price a 3D model

**Meshy T3 Preview** accepts a limited set of `modelOpts` on a `model3d` node.
The [clockwork beetle](https://nanoodle.com/examples/field-notes/quad-beetle.json)
uses Muse Image 2 for the image, then sends that image to the following 3D node.

```json
{
  "model": "meshy/t3-preview",
  "modelOpts": {
    "topology": "quad", "target_polycount": 7500,
    "should_texture": true, "texture_model": "meshy-7",
    "texture_resolution": "4k", "enable_pbr": true,
    "target_formats": ["glb", "obj", "fbx"]
  }
}
```

Pass the workflow JSON as `graph` or the complete editor share link as `url`.
Try `price_noodle` first. A $0.01 image and a $0.80 static 4K mesh cost $0.81
at the provider. With the 20% service fee the expected charge is $0.972.
The standard NEAR deposit is $1.22 at those prices. Any unused balance comes
back automatically. On servers offering Nano for custom workflows, add
`"_pay_with": "nano"` to both `price_noodle` and `run_noodle` to see the
[Nano terms](docs/nano-custom-workflows.md). Review the live quote before paying.

The 3D node returns the primary model as a `.glb` download. Keep the file
locally if you want to use it after the hosted download expires. Meshy can
generate other export formats, but this workflow returns a single model.

Use `noodle_guide` with `node_type` set to `model3d` for supported settings.
The server checks each option, fills in missing price selectors from the
catalog, and verifies the full option set again before sending the request.

The graph that runs is the graph that was priced: an `llm` without `maxTokens` is
sent `max_tokens` = 2,000 (or the model's lower maximum), a video without a
duration or resolution is sent the catalog defaults it was priced at, and a video or
music duration outside the model's range is sent clamped into it. The estimated cost is
an upper bound on what that graph can be billed (chat input at one token per UTF-8
byte, each image, video and audio node at the tier its request carries), with one
exception: text an `llm` writes and a later `llm` or `decide` reads is counted at four
bytes a token. An image wired into an `llm` is counted at 1,500 tokens, an allowance
rather than a bound: a model that counts a large image in tiles can bill it at more.
Each provider request is checked against what was priced as it is sent,
in both funding modes: a `tts` or `music` prompt an `llm` wrote is trimmed to the
characters priced (with a notice), and a request that still carries more than was
priced (characters, `max_tokens`, images, seconds, or a model or request the run was
not priced for) is refused before it is sent, so the node fails and nothing is billed
for it. Every paid
node must be priced by the catalog: models whose catalog price is set by a live
quote at run time, priced at $0 (routers), or carrying price terms the server does
not know are refused (the refusal names the node and model). See
[Pricing assumptions](docs/near-payments.md#pricing-assumptions). The [caps](docs/near-payments.md#caps)
include 40 nodes, 200 kB of graph JSON and 32 inputs. Text inputs are limited
to 20,000 characters each and 50,000 total. Uploads have separate byte limits.
The server also limits the deposit and allows at most 1,000 open quotes
(20 per client once the server is busy, fewer as it fills). A paid call runs only the bound
graph its quote priced; a call that binds to a different graph is refunded in full and the
caller is asked for a new quote. A catalog price change since the quote is honoured at the
quoted terms, whatever the rise: the run goes ahead and is never charged more than the
deposit, and the operator absorbs the rest (`--near-max-deposit-usd` limits new quotes, not
paid ones; a server that pays the provider from its Nano wallet funds the run up to
today's deposit for it, if its wallet can). A paid run that uses a model the catalog no
longer prices is refunded in full before any model work.
A quote does not contact caller-supplied URLs. A media fetch or custom
service can still fail at run time, after an earlier model step incurred
a charge. Saved graphs that fail the checks are unavailable in NEAR mode,
as are the built-in tools.

### Limitations

- [Upload and endpoint rules](docs/near-payments.md#media-sources) apply even
  to free runs. The service cannot access your local files or private network.
- Native NEAR and opt-in Circle-issued USDC only; no other NEP-141 tokens or meta-transactions.
- The configured RPC is trusted for finality; there is no light-client proof.
- Deposits are bounds, not guarantees. Text steps are bounded by `maxTokens`, but
  a provider can still bill more than the catalog suggests (for example a reasoning
  model's hidden tokens); the charge is capped at the deposit and the operator
  absorbs the rest.
- NEAR and USDC checkout text results remain available through the original
  payment link for 24 hours, including across restarts.
- Wallet payments have a pay page and monitoring stream. Exact transfers are
  detected automatically through RPC; unmatched payments need explicit confirmation.
- A transfer for a quote that expired more than an hour earlier is not refunded
  automatically (the quote is gone); the operator sees it in the merchant account. Nor is
  a transfer nobody presents whose amount matches no watched quote (a top-up, a payment in
  the other asset, a batch). A presented transfer of a token other than the configured
  USDC is recorded for the operator but not sent back.
- The NEAR→XNO swap rate is derived from two USD rates and the server never swaps; the
  operator carries NEAR/XNO price movement for up to the quote lifetime plus the paid run
  window (60 minutes in all by default) and until it swaps by hand. The swap margin is the cushion for that.

The full list is in [docs/near-payments.md](docs/near-payments.md#limitations).

## Making graphs

Build and test workflows in the [nanoodle editor](https://nanoodle.com), click
**Save**, and drop the downloaded `.noodle` file into your `--graphs` folder (the
filename becomes the tool name). A local (stdio) server watches its folders: a
file saved, changed or removed there shows up in `tools/list` within a few
seconds, announced with `notifications/tools/list_changed`, no restart needed.
Restart a `--serve` server to pick up new files.

A stdio server starts even before you have saved anything: with no `--graphs`,
an empty folder, or a missing one (it creates `~/noodles` when `~` exists), it
serves `run_noodle`, `price_noodle` and `noodle_guide`, and its `initialize`
instructions tell the agent what is missing. A leading `~` in `--graphs`,
`--out` and `--env-file` means your home folder even in a JSON client config,
where no shell expands it. When the client starts the server in a folder it
cannot write (Claude Desktop uses `/`) and no `--out` is given, outputs go to
`~/nanoodle-out`; a `--out` that cannot be written refuses runs before anything
is spent.

### Describing your tools

The first comment node in a graph doubles as the MCP tool's description: its
text leads the auto-derived node chain, so the calling agent reads your words
first. Keep it to one sentence saying what the tool produces from what inputs —
e.g. *"Renders a product mockup image from a one-line feature description."*
Long text is truncated to 200 characters and whitespace is collapsed, so write
for one line. Graphs without a comment just get the node chain, as before.

After each successful run the server records the tool's observed cost in
`<out>/costs.json` and includes it in the tool description as `last run $X`.
The stdio server announces description changes with a
`notifications/tools/list_changed` notification. A fresh `tools/list` request
reads committed observations, including updates from other MCP processes that
share the output directory. The HTTP landing page and new Nano quotes also
read those observations. Saved-workflow costs follow the executable workflow
definition across files and tool names when they use the same provider base URL.
Built-in tools also track costs by provider. Equivalent URLs share history, and
different API path prefixes have separate histories. Older records without a
workflow or provider identity remain in the sidecar for reference. Tools start
a new observed history when no record matches both identities.
MCP processes sharing a local output directory coordinate cost updates with
`costs.json.lock`. Leave that file in place while the processes are running.

## Limitations

Honest list — most of these are inherited from the executor:

- **Feed-forward DAGs only.** nanoodle graphs are stateless pipelines; there
  are no loops, no conversations, no memory between calls.
- **One run per call.** A `tools/call` returns when the whole workflow
  finishes — video graphs can take minutes. Send a `progressToken` (a string
  of at most 1,000 characters or a number; over HTTP, with `Accept:
  text/event-stream`) to receive `notifications/progress` while it runs;
  clients reset their tool timeout on these.
- **Graph changes.** Stdio picks up changes to `--graphs`. Restart an HTTP
  server to reload its saved tools.
- **Local coverage follows the pinned SDK.** Stdio supports all 73 SDK
  types, including `comment` as an annotation. A graph with an unknown
  node type is skipped at startup with a stderr note. Hosted custom graphs
  use the [paid-server policy](#what-a-paid-server-will-run).
- **Model input formats vary.** Some providers need inline data and others
  need a link. Check [temporary media links](docs/hosted-execution.md#temporary-media-links)
  and the model’s own limits before sending a large file.
- **No cost cap in key mode.** The server won't stop a client from calling an
  expensive graph repeatedly. Your NanoGPT balance is the only brake. (Wallet
  mode is better here: `--max-usd` caps each call, and the wallet's balance
  caps the total.)

No telemetry, no analytics; the API key and wallet secrets are never logged
and never appear on stdout.

## Hosted page design

The [brand guide](https://branding.nanoodle.com/) covers the editor and the
hosted workflow pages. Use kit 1.2.0 for the network menu, connector,
media symbols and illustrations. Keep the older 1.0.0 fonts, wordmark
and tokens and the 1.1.0 menu available for cached pages.

Nano, NEAR with USDC, and Creators each have a matching social card.
Use the generic `/og.jpg` on self-hosted servers and when USDC is disabled.
The illustration and all six workflow symbols load from the server’s own
`assets/brand/nanoodle-v1.2.0/` directory. A label stays readable even
if an icon fails to load.


Rebuild just the NEAR site after editing its browser code with
`npm run build:near-wallet -- --site-only`. Run
`node --test tests/brand-surfaces.test.mjs` to check the local assets, setup
URLs, hosted navigation and compatibility with self-hosted commands.

## Testing

The suite drives the real server against a local NanoGPT stub. To skip
the public preview image check, set `NANOODLE_OFFLINE=1`.

```bash
npm test
```

It also carries release guards: the three release manifests must agree on the
version, the landing page's chip table may only name node types the `nanoodle`
library still has, and no startup path may statically import the GPL-3.0
dependency.

Those guards are offline, so they compare repo files to each other and cannot
see npm. One more guard needs the network and therefore runs in the publish
workflow, not in `npm test`: `scripts/assert-npm-version.mjs` fails the registry
publish unless `server.json`'s version is really on npm. See
[PUBLISHING.md](PUBLISHING.md).

The optional [ACP v2 seller qualification](docs/acp-v2-seller.md) has its own
pinned SDK dependencies and offline test command. Its adapter is disabled by
default and has no live wallet, registry or payment integration.

## Registry

`server.json` is the [official MCP registry](https://registry.modelcontextprotocol.io)
manifest (`io.github.nanoodlecom/nanoodle-mcp`); see [PUBLISHING.md](PUBLISHING.md)
for the release checklist.

## Agent identity

One identity, every directory. `server.json` is the source of truth; two
further documents are generated from it (`npm run build:identity`) and checked
for drift on every `npm test`:

- `agent-card.json` — the A2A Agent Card, for serving at
  `https://mcp.nanoodle.com/.well-known/agent-card.json`
- `agent-registration.json` — the ERC-8004 / Solana 8004 registration file,
  for serving at `https://mcp.nanoodle.com/.well-known/agent-registration.json`

Where nanoodle is listed (NEAR Agent Market, MCP Registry, npm), the refresh
procedure, and the one-command registry publish
(`npm run publish:registry -- --execute`, dry-run without `--execute`) live in
[docs/agent-identity.md](docs/agent-identity.md).

## Optional integrations

- **ASI Agentverse (inactive by default)** — a Python uAgent sidecar in
  [`integrations/agentverse/`](integrations/agentverse/) that exposes this
  server's workflows to ASI:One / Agentverse chat via the Agent Chat
  Protocol, settling paid runs through this server's existing payment
  links. Registration is a deliberate operator step; see its README and
  RUNBOOK.


## Which repo do I want?

This server exposes saved workflows as typed MCP tools. If your agent supports
Agent Skills rather than MCP servers,
[nanoodle-skill](https://github.com/nanoodlecom/nanoodle-skill) (teaches your
agent to build any graph) and
[noodle-skills](https://github.com/nanoodlecom/noodle-skills) (prebuilt
one-task workflows) cover similar ground without running a server. Running
graphs in GitHub CI? →
[run-noodle-action](https://github.com/nanoodlecom/run-noodle-action).

## Licensing

**MIT:** this server (see [LICENSE](LICENSE)), the
[nanoodle editor](https://nanoodle.com), and the
[`nanoodle`](https://github.com/nanoodlecom/nanoodle-js) executor this server
runs graphs on. The sibling projects — [nanoodle-py](https://github.com/nanoodlecom/nanoodle-py),
[nanoodle-skill](https://github.com/nanoodlecom/nanoodle-skill),
[noodle-skills](https://github.com/nanoodlecom/noodle-skills) — are MIT too.

**Graphs are not covered by any of that.** A saved workflow is its
author's work. Serving one as a tool, or downloading one from `/graph/<tool>.json`,
does not place it under this repo's licence. The public library this project
maintains, [awesome-noodles](https://github.com/nanoodlecom/awesome-noodles), is
MIT because that repo says so; the graphs on any other server carry whatever
licence their authors give them.

**GPL-3.0:** one runtime dependency,
[`nanocurrency`](https://github.com/marvinroger/nanocurrency-js). It derives
Nano keys, builds and signs blocks, and computes proof-of-work. It is used only
by the optional x402 Nano wallet: [wallet mode](#wallet-mode--no-account-no-api-key-x402)
(`NANO_SEED` / `NANO_PRIVATE_KEY`) and [charge mode](#charging-per-call---charge-usd)
(`--charge-usd`). [NEAR mode](#pay-with-near--run-custom-workflows) (`--near-merchant`)
loads it too, because it reuses two helpers from `src/gate.mjs`; the NEAR code itself
does not call it.

Be clear about what that means for you. **Every installer receives it.**
`npm install nanoodle-mcp` and `npx -y nanoodle-mcp` both download and unpack
`nanocurrency` onto your disk, whether or not you ever touch x402. Your
dependency tree contains GPL-3.0 code from the moment you install, and it is
redistributed with any bundle or image you build from this package.

What the on-demand load changes is narrower, and only that: **which runs
execute it.** `src/wallet.mjs` and `src/gate.mjs` are the only modules that
touch `nanocurrency`, and `bin/nanoodle-mcp.mjs` reaches them through
`await import()` inside the branches that already gate x402. So a BYOK
(API-key) run never loads or runs GPL-3.0 code — it still has it installed.
`tests/gpl-boundary.test.mjs` holds that line.

We keep it a normal dependency on purpose. npm installs `optionalDependencies`
by default, so that would change nothing; the only way to skip it is an
optional `peerDependency`, and then `npx -y nanoodle-mcp` — the documented
one-command install — could no longer run wallet or charge mode at all. Correct
labelling beats a broken accountless install.

Not affiliated with NanoGPT or Anthropic. Build workflows at
[nanoodle.com](https://nanoodle.com); run them from code with
[nanoodle-js](https://github.com/nanoodlecom/nanoodle-js) /
[nanoodle-py](https://github.com/nanoodlecom/nanoodle-py).
