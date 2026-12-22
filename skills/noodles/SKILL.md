---
name: noodles
description: How nanoodle workflow tools ("noodles") work — what the MCP tools this plugin serves actually do, what their inputs accept, where outputs land, and that every call spends real NanoGPT credit. Use when calling a nanoodle MCP tool or when the user asks about noodles, nanoodle graphs, or adding/changing workflow tools.
---

# What a noodle is

A **noodle** is a workflow graph built visually in the [nanoodle](https://nanoodle.com)
editor: a feed-forward DAG of AI nodes (LLM, image, video, audio, edit, ...) that
runs on the NanoGPT API with the user's own key. Saved graphs are
`noodle-graph.json` files. This plugin's MCP server scans one directory of those
files at startup and serves **each file as one MCP tool**.

# Facts that matter when calling these tools

- **Every call spends real money** from the user's nano-gpt.com balance. Don't
  loop or retry aggressively; the final content block of every result reports
  the run's cost as `cost: $X.XXXX`. Surface that cost to the user.
- **All inputs are strings.** Media-typed inputs (image / audio / video) accept
  a local file path or an `https://` URL. Local paths are read and sent inline
  (base64) — there is a ~4 MB cap, checked before any money is spent.
  `humanize-comment` is the exception: `keep` is an array of strings (verbatim
  spans that must survive exactly), `ending` is `question`, `keep_last`, or
  `any` (default `any`), `maxChars` is an integer hard cap on the rewrite, and
  `title` is a boolean (default false) that rejects a paragraph-length rewrite.
  `Guidance` is at most 600 characters; a leading one-thread prefix is not counted.
  Omit `keep`, `ending`, `maxChars`, and `title` and the call behaves as before.
- **Text outputs** come back as text blocks. **Media outputs** are saved to the
  server's output directory and the result block gives the absolute saved path
  (e.g. `Image: saved /path/to/poster-Image-....png`). Read or open that file
  to show the user.
- **A failed run is not a protocol error** — it comes back as a tool result
  with `isError: true` and the failure message as text. On a paid server it can
  still cost the model cost of the steps that ran, with no service fee, even with
  no output: tell the user what the receipt says was charged, and why. Malformed arguments
  (unknown tool, unknown/missing/non-string argument) are rejected before
  anything is spent.
- Inputs with a baked-in default can be omitted; only inputs listed in the
  tool's `required` array must be provided.

# Adding or changing noodles

The local server watches its noodles folder: a graph saved, changed or
removed there shows up in the tool list within a few seconds, and the server
sends `notifications/tools/list_changed`. To add or edit a tool:

1. Build and test the workflow at [nanoodle.com](https://nanoodle.com), click
   **Save**, and save the downloaded `.json` file into the configured noodles
   folder. The filename (minus `.json`, sanitized to `[a-z0-9_-]`) becomes the
   tool name.
2. List the tools again. If your client ignores the change notification,
   reconnect the server (in Claude Code: `/mcp` → reconnect). A `--serve`
   server loads graphs once at startup and needs a restart.

The built-in `sfw_check` tool is available whenever a graph is loaded. It judges
a still image or sampled video frames. Video sampling needs ffmpeg. In charge
mode, the deposit caps the charge and the run checks only the pictures the
remaining budget can cover.

Local-media graphs (resize, combine, trim, extract-audio, video-frames,
soundtrack) load and run headlessly — this package depends on nanoodle ≥ 0.9,
which can execute them. They need ffmpeg on PATH for formats the pure-JS
path cannot handle. Decide, Clean voice (`cleanvoice`), 3D model (`model3d`),
3D input (`mupload`), and custom endpoint nodes also load and run; they are
not skipped at startup. A closed Decide gate is a normal result (`gated`),
not an error. Unknown node types are still skipped at startup with a stderr
note.

# Custom workflows and paying in NEAR

`run_noodle` runs a share link (`url`) or a graph you composed (`graph`, a
`{ nodes, links }` object), with `inputs`. Call `noodle_guide` (free) for the
node types, wiring rules, an example graph and the priced models, then
`price_noodle` (free) with the same `graph` and `inputs` to see the estimated
cost per node, the 20% service fee, the deposit and the likely refund — fix
anything it lists before running. On a NEAR-paid server a paid call without
payment returns a quote: send ONE native NEAR transfer of exactly
`payment.amountYocto` to `payment.payTo`, then repeat the call with the same
arguments plus `_payment_id`, `_payment_tx` (the transaction hash) and
`_payment_sender`; the result carries a receipt, and the unused deposit is
refunded automatically. Repeating the paying call replays the result and never
charges twice.
