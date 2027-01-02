---
name: noodles
description: How nanoodle workflow tools ("noodles") work — what the MCP tools this plugin serves actually do, what their inputs accept, where outputs land, and which calls spend real NanoGPT credit. Use when calling a nanoodle MCP tool or when the user asks about noodles, nanoodle graphs, or adding/changing workflow tools.
---

# What a noodle is

A **noodle** is a workflow graph built visually in the [nanoodle](https://nanoodle.com)
editor. It can combine local steps, NanoGPT model calls and approved
custom endpoints. Saved graphs are
`noodle-graph.json` files. This plugin's MCP server scans one directory of those
files at startup and serves **each file as one MCP tool**.

# Facts that matter when calling these tools

- **Model steps spend real money.** Check the estimate first. Avoid
  repeated attempts. Surface the reported cost or receipt to the user.
  Local text logic, media processing and price checks use no model credit.
- **On stdio**, workflow inputs are strings. Media inputs accept
  a local file path or an `https://` URL. Local paths are read and sent inline
  (base64) — there is a ~4 MB cap, checked before any money is spent.
  `humanize-comment` is the exception: `keep` is an array of strings (verbatim
  spans that must survive exactly), `ending` is `question`, `keep_last`, or
  `any` (default `any`), `maxChars` is an integer hard cap on the rewrite, and
  `title` is a boolean (default false) that rejects a paragraph-length rewrite.
  `Guidance` is at most 600 characters; a leading one-thread prefix is not counted.
  Omit `keep`, `ending`, `maxChars`, and `title` and the call behaves as before.
- **Text outputs** come back as text blocks. Hosted **media outputs** use
  temporary links. Over stdio the result gives the absolute saved path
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

Install `ffmpeg` and `ffprobe` on the server’s PATH for media processing.
Install Chromium for lettering, 3D renders, Animate 2D and Transition image.
Game, Draw 2D, Build 3D, Animated, Face Rig, Lip Sync 3D, Local Skeleton, Skeleton, Moveset,
Spell Forge and Living Worlds also require a working browser sandbox.
Motion Director can return a JSON plan without launching a browser.
Wire its `text` output to `plan` on the matching renderer to get a film.

On stdio, Decide, Clean voice (`cleanvoice`), 3D model (`model3d`), 3D input
(`mupload`) and custom endpoint nodes also load and run. A closed Decide
gate is a normal result (`gated`). Unknown node types are skipped at
startup with a stderr note.

# Custom workflows and paying in NEAR

`run_noodle` runs a share link (`url`) or a graph you composed (`graph`, a
`{ nodes, links }` object), with `inputs`. Call `noodle_guide` (free) for the
node types, wiring rules, an example graph and the priced models, then
`price_noodle` (free) with the same `graph` and `inputs` to see the estimated
cost per node, the 20% service fee, the deposit and the likely refund — fix
anything it lists before running.

Hosted `run_noodle` supports 72 of the SDK's 73 node types.
Train Network (`trainnet`) and Game's `trained`, `trained2`, … inputs
require local stdio. Check the actual model, settings, wires and inputs with
`price_noodle`. A caller-supplied graph with at least one executable
step, no model steps and no creator payout can run free. Since 0.16.1,
this includes graphs made entirely of Text, Choice or Join. Comments
are optional notes and cannot run alone. Saved tools keep their own terms.

- Use named file inputs for larger files. A hosted upload takes a
  base64 `data:` URL. Images, audio, video and self-contained GLBs
  can also use direct public HTTPS links. Documents must be inline.
  Only stdio reads local paths.
- Some models receive a temporary public HTTPS link to a file. Anyone
  with that link can read the file during the run. Keep it private.
- For a 3D character, ask `noodle_guide` for `{"node_type":"build3d"}`.
  A new Build 3D model with `rounds: 0` costs one paid call. To add the
  character to a game, wire `build3d.model` to `game.mesh`.
- For a spell or island, ask `noodle_guide` for `spellforge` or
  `livingworlds` as `node_type`. Both examples run without a model.
  Wire one optional palette picture to `image`. Hosted runs upload it.
- For a text-directed edit, ask for `{"node_type":"artdirector"}`. Set
  `target` to `spellforge` (default) or `livingworlds`. Connect
  `artdirector.plan` to the matching step’s `plan`. The director makes
  one paid Patchling request. Keep pictures on the asset step.
- For Game behaviors, wire `collisionnet.network` to `game.collision`,
  `effectsnet.network` to `game.effects` or `steeringnet.network` to
  `game.steering`. Get free examples by asking `noodle_guide` about each
  network. Each recipe is local. Price the Game build separately.
- For a standing humanoid, use `mupload.model` → `localskeleton.mesh` →
  `localskeleton.model` → `moveset.mesh`. Use `moves` = `All` for 24 clips
  or a list such as `Idle,Walk@3,Jump,Stagger`. Check the joint sheet first.
  Both steps use local models on the executor. Hosted MCP receives the GLB.
  Use `skeleton` for one paid chat-directed fit. Game generation costs extra.
  Wire `moveset.model` to `game.mesh` and refer to the clips by name.
- For local English speech in a game, check that `noodle_guide` lists
  `voicenet`. Wire `voicenet.network` to `game.voice`. Describe
  the words and the trigger in the Game prompt. No character or sound
  file is required. Repeat the voice wire on edits that should speak.
- To give a 3D face a voice, ask `noodle_guide` for `{"node_type":"lipsync3d"}`.
  Reuse a fitted GLB on `mesh`. Fitting a new face costs one chat call.
  Choose `mode=game` for interactive English dialogue.
  Connect `lipsync3d.model` to `game.mesh` for the mouth and Voice Network
  to `game.voice` for sound. For recorded lines, keep the default, supply `audio`
  and connect both `model` and `audio` to Game. Check `price_noodle` before
  running. Hosted runs upload the connected files.
- For Game, wire assets to their ports and describe the desired action in
  words. Wire `draw2d.sheet` to `game.image` to play a sprite clip by name.
  Use `window.artInfo` in saved HTML for bounds, clip times and audio cues
  when available. Keep base64 out of the prompt. Hosted runs upload the files.
- To animate a GLB, ask `noodle_guide` for `{"node_type":"animated"}`.
  Wire the model to `mesh`, describe the motion in `prompt`, and set
  `loop` to `false` to hold the final pose. The first clip on
  `animated.model` is the new one. Existing clips remain available.
- Since 0.16.3, ask for `{"node_type":"model3d"}` to see a two-view
  example. Wire one picture to `image`, one to `image2` and check the price
  with the exact model and inputs. For a mesh processor, wire a GLB to
  `model`. A processor that fetches the GLB by link needs a public host.
- Since 0.16.2, use `noodle_guide` with `{"node_type":"tts"}` to find
  Speech models with `voiceSample`. Check `required` and `delivery`
  before wiring a recording to `tts.audio`. Use a recording you have
  permission to share with the provider.
- A Custom endpoint sends data to a separate service. Check the
  destination and what will be sent. Use a fixed public HTTPS URL,
  no credentials and a service that explicitly accepts the POST.
- Vision and Inpaint are paid. Audio and video models need bounded
  prices. Use a fixed cut or a supported `maxSourceSeconds` limit
  for recordings of unknown length. A limit does not trim the source.

If `price_noodle` returns `structuredContent.free` set to `true`, call
`run_noodle` with the same arguments and no payment fields.

On a NEAR-paid server a paid call without payment returns a quote.
For a native NEAR quote, send ONE transfer of exactly
`payment.amountYocto` to `payment.payTo`, then repeat the call with the same
arguments plus `_payment_id`, `_payment_tx` (the transaction hash) and
`_payment_sender`; the result carries a receipt, and the unused deposit is
refunded automatically. Repeating the paying call replays the result and never
charges twice.
