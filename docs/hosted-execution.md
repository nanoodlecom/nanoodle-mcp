# Hosted execution deadlines

HTTP tool calls, paid Nano and NEAR/USDC runs, and Agent Market workflow runners
have a 30-minute execution limit by default. Saved graphs, custom graphs,
humanizer retries and built-in tools share one deadline. A nested tool does not
start another clock. Graph fields and MCP arguments cannot raise this limit.
The same scope covers engine execution and downloading its finished outputs.

Operators can set `NANOODLE_RUN_TIMEOUT_MS` to a positive integer, up to
86400000 (24 hours), then restart the service. Invalid values prevent hosted
startup. Pick a limit that includes the whole graph: a 3D model can take
25 minutes and sequential model steps add time. Ordinary stdio use keeps its
existing behavior; this setting does not impose a deadline on local tools.

The shared helper passes an abort signal into the existing engine and runtime
transport. This stops video polling even though the library's video timeout
defaults to infinity. Stalled headers and response bodies are bounded, including
media downloads after the model finishes. Late callbacks cannot start another
HTTP request after a scope closes. The wrapper preserves streaming responses,
cost headers and final response URLs used for provider media resolution.

Cancellation waits for the engine's nodes and any already queued payment
publication/reconciliation to settle. It does not race the entire workflow and
release its financial reservation while background nodes keep spending. A
transaction already being published may need additional time to reconcile;
never replace it merely because a model deadline expired. A provider may finish
an already accepted job after local cancellation. Its costs remain the
operator's, subject to the run's prepayment budget.

For `exact-1` sales, each model request counts when the server hands it to
the network transport. If the deadline stops a request before that point,
the caller pays nothing for it. An in-flight request can still incur a
charge even if the server never receives its answer.

When the API key backup is enabled, reserving a provider quote does not
charge the caller. If the deadline prevents the retry, or the provider
refuses it with HTTP 401, 402, 403 or 429, that attempt costs the caller
nothing. A lost connection after dispatch can leave the charge uncertain.
See [the payment terms](near-payments.md) for how the server settles a run.

A failed run's finished outputs can be written afterwards. When the engine ran
and the call then failed (the engine threw, this deadline struck, or writing
the outputs failed after the engine returned), the registry's error carries the
engine's run record and a `salvage` function. Salvage reads with the run's own
transport: the same caller-media rule and priced-request guard, and only
reads, so it never sends a provider request. It takes the deadline of the
scope it is called in. Inside the scope that timed out it writes nothing. A
fresh `withHostedRun` scope, opened outside any other, gives it a deadline of
its own. Outside any scope it has none. Its files are named like any output
and are never removed by the call's failure cleanup; the `--out-ttl` sweep
removes them.

Runs nobody pays for call it too: stdio and a free `--serve` listener give a
failed run's finished outputs back before its error (src/sale/salvage.mjs
`unpaidFailure`). Their salvage reads no address a second time on the caller's
behalf: media at a web address is read only when a finished model step of the
run produced it, never the caller's own media URL or an address written into
the graph, and never an output whose download this call already failed. So a
caller's address that answers with an error or never answers is dialled once,
by the run, and the failure comes back within the run's own limit. A paid
sale's salvage reads every finished output again in its fresh scope. Whoever
calls it, a step whose output salvage cannot keep is logged on one short line
that names the step (a caller's step id escaped and cut short) and the error's
code, never the error's text, which can hold a caller's URL.

Among sales, exact-1 sales (the default on NEAR and USDC, and custom graphs sold for Nano with `NANOODLE_CUSTOM_RAILS=nano`) call
salvage, when a paid run fails after billable steps ran
(src/sale/workflow-sale.mjs), and so does a saved tool paid in Nano or NanoUSD
(src/sale/tool-failure.mjs). A caller's own `run_noodle` graph gets the output
of every finished step. A workflow whose recipe is not the caller's, a
creator-hosted workflow (`run_workflow`) or an operator's saved tool
(`--graphs`), gets only its finished final outputs; its other steps stay
private, and its failure details name only the step that failed and the
provider's HTTP status (a provider's error text can quote the request). The caller pays the model cost of
the steps that ran, with no service fee and no creator payout, also when no
output came back; the reply says so and names what each step cost. If a run's
finished outputs could not be saved here, it is refunded in full and the operator
absorbs the model cost (`absorbed` on an exact-1 record). deposit-1 terms and
the market still refund a failed run in full and answer it exactly as described
below, with no partial output.

A direct customer's failed hosted run is settled on its quote's terms. Replaying
that failed payment returns the stored outcome without paying another provider
invoice. Market failures follow the existing decline/refund process. No timeout
automatically submits another model run. This deadline does not establish safe
restart recovery for every ambiguous legacy payment; the durable journal and
single-writer audit remain separate requirements.

The private funding snapshot reports the configured limit. The five-minute
no-inference readiness check flags a scope older than that limit plus 15 minutes
for reconciliation. It observes work and sends an alert; it never retries or
executes a workflow. Snapshots from the preceding deployment, without the new
field, retain the old 45-minute stuck threshold during rollout.

Offline failure tests exercise stalled headers/bodies, indefinite video polling,
late callbacks, nested tools and an in-flight payment at cancellation. Actual
server fixtures test full refunds and replay without a second invoice for
Nano, NEAR and USDC. No real inference or funds are used in these tests.

## Browser checks

Circuit and Case use the [separate circuit kit](https://github.com/nanoodlecom/nanoodle-js#design-a-circuit-board-and-its-case).
Set `NANOODLE_CIRCUIT_KIT` to a trusted installation in the service
environment. The kit runs design code in sandboxed Chromium and may look
up parts during a run. Before quoting, the server checks the kit for each
required step, including 3D support for Case. The check sends no board or
prompt. Program uses static checks and needs no kit or browser.

Collision, Effects, Steering and Voice Network nodes return local JSON
recipes. They need no browser or provider. Wire the matching `network`
output to Game’s `collision`, `effects`, `steering` or `voice` input. The Game build
still needs a sandbox and a quote covering its model calls.

Game, Draw 2D and Build 3D run model-written code in a fresh, offline
Chromium profile. Animated uses the same sandbox to check a GLB and
render the edited keyframes. Local Skeleton, Skeleton and Moveset use
the sandbox to draw joint views and motion previews. Uploaded bodies are
checked before requesting a fit. Moveset expects a GLB with the fitted rig
from one of the two skeleton steps. Install a browser whose sandbox works for the service
user. Run it as a regular user and set `NANOODLE_CHROME` in the service
environment if the SDK would otherwise select a different browser.
On Linux the SDK prefers the installed Google Chrome over a Playwright
download. This helps when only the installed browser can start its sandbox.
On Debian, the `chromium` package on `PATH` works with the sandbox enabled
when the service user can create unprivileged user namespaces.

On a Linux host with Google Chrome and FFmpeg installed, run this from
a checkout as the service user to test with simulated model replies.
For Debian Chromium, replace the first line with
`export NANOODLE_CHROME="$(command -v chromium)"` to select it even if
the Playwright cache holds another browser.

```sh
export NANOODLE_CHROME=/opt/google/chrome/chrome
ffmpeg -version
ffprobe -version
node scripts/check-game-browser.mjs
NANOODLE_OFFLINE=1 node --test tests/maker-host.test.mjs tests/sdk-chromium.test.mjs tests/patchling.test.mjs
```

The Game check opens a fresh sandboxed browser and verifies that WebGL 2 can
draw and read back a pixel. It runs a fixed local page without a model call.

HTTP and Agent Market check required tools before quoting or running a graph,
even for steps on a conditional branch. The sandbox probe uses a fixed
test page. It checks Canvas 2D for Spell Forge and other makers. Build 3D,
Animated, Face Rig, Lip Sync 3D, Local Skeleton, Skeleton, Moveset,
Living Worlds and a mesh
wired to Game also require WebGL 2. Each probe has a 12-second deadline. Concurrent checks share
results for 30 seconds. Stdio uses the SDK’s own preflight.

[Art Director](../README.md#make-a-character-spell-or-world) edits JSON with
one text-only chat call and needs no browser. Wire the resulting plan to
Spell Forge (default) or Living Worlds. For a hosted run, the server
receives the optional palette image and reads it in Chromium. For a 3D
character, use Build 3D with a paid chat model.

Motion Director edits JSON without a browser. Use `animate2d` as the target
for Animate 2D. For Transition image, use the effect name `particlemorph`
or `inktransition`. Return the JSON alone or [wire it to a renderer](../README.md#local-animation-and-transitions)
in the same hosted workflow.

## Face Rig and Lip Sync 3D

The two steps use a sandboxed WebGL 2 browser. Provide a self-contained
GLB up to 16 MiB. A quote checks the effective inline model against the
connected step. For a public link, the check runs after download and before
model requests. Face Rig needs a neutral mesh or suitable face shape keys.
Its single Patchling chat request carries part names and placement notes.
Vision models also see one sheet of four views.

For a narrator, connect `voicenet.network` to `game.voice`. To add live mouth
motion, send a fitted GLB to Lip Sync 3D with `mode=game` and connect
`lipsync3d.model` to `game.mesh`. Keep the Voice Network wire for sound.
The game can play other sounds through its audio port.

The default recording mode also needs one clip of 0.05 to 60 seconds,
up to 12 MiB. The combined upload limit remains 20 MiB. The
browser checks decoding and duration at run time. Use clear English,
or supply an explicit cue track. The [example and port guide](../README.md#give-a-3d-face-a-voice)
show how to send the animated model and audio to Game.

## Media processing

An [eligible custom workflow](near-payments.md#which-graphs-a-paid-server-will-run)
with no model steps or creator payout runs free. Media jobs share the
same queue and deadline as paid media runs. Each process runs one workflow
with media or browser steps at a time. Its steps run one at a time and up
to four more workflows can wait. Queue time counts against the deadline.

Install dependencies as the service user with `npm ci` in a checkout.
Keep the platform packages for `sharp` and the AVIF decoder installed.
Check the following on that same account.

- **Chromium** needs Canvas 2D for lettering, styled QR codes and
  animation. `render3d` and some video lettering effects also need WebGL 2.
  The SDK uses a separate loopback browser session to draw with bundled
  assets. Allow local connections for browser control. This renderer
  cannot take over if the sandbox check for model-written code fails.
- **FFmpeg and ffprobe** must be on `PATH` for full media support.
  Use a working H.264 encoder such as `libx264`, AAC and PCM audio,
  image codecs and scaling filters. `transitionvideo` uses `xfade` and
  `acrossfade`. `overlayvideo` uses `overlay`. Checks depend on the graph,
  so a missing video filter does not block a plain QR code.
- **Source files** for hosted custom workflows come from
  [uploads or earlier steps](near-payments.md#media-sources) or built-in
  samples. [Saved tools](../README.md#serve-mode--host-your-noodles-as-a-service---serve)
  that process caller media on the server require inline `data:` inputs.
  Only stdio can read a local path.

| Refusal | What to check |
| --- | --- |
| `MAKER_HOST_UNAVAILABLE` | Check the executable, sandbox and required graphics support. Hosted runs refuse `NANOODLE_CHROME_NO_SANDBOX=1` even on a trusted listener. |
| `CIRCUIT_KIT_UNAVAILABLE` | Verify the service user's `NANOODLE_CIRCUIT_KIT` installation, kit API version 1 and sandboxed browser. Case also needs 3D support. |
| `MAKER_VIDEO_UNAVAILABLE` | A video is wired to Game. Put both `ffmpeg` and `ffprobe` on the service user's `PATH`. |
| `MEDIA_BROWSER_UNAVAILABLE` | Verify Chromium can start and draw with Canvas 2D or WebGL 2 as requested. |
| `MEDIA_FFMPEG_UNAVAILABLE` | Check the named program, filter or encoder on the service account. |
| `MAKER_HOST_BUSY` | The shared media queue is full. Retry later. |

HTTP serves Game HTML under `/out/` as an attachment with a sandbox policy
and content sniffing disabled. Download it to play locally. The normal
`--out-ttl` applies. [Agent Market](near-agent-market.md#the-deliverable)
delivers a compressed file. See [the pricing rules](near-payments.md#patchling-steps)
for model calls and repair limits.

## Public HTTPS links

Hosted custom workflows can read [media uploads](near-payments.md#media-sources)
and send data to [Custom endpoints](#custom-endpoints). Both use direct
HTTPS URLs on port 443. Use a public DNS name and a simple path made
of ASCII letters, digits, `/`, `-`, `.`, `_` or `~`. Keep the full URL
within 2,048 characters. The server refuses literal IPs, private or local
addresses, credentials, queries, fragments, percent escapes, double
slashes in the path and `.` or `..` path segments.

A quote checks the URL format without connecting. At execution time the
server checks all resolved addresses and connects only to a checked
address. It sends no saved credentials or cookies. Redirects, partial
responses and HTTP content compression are refused. For a media download,
return HTTP 200 with the complete file within 20 seconds, including DNS
lookup. The server checks the actual media type and size before use.

## Speech samples

Hosted MCP 0.16.2 can send a recording to a Speech model in place of its
named voice. Use a voice you have permission to use and share with the provider.

1. Call `noodle_guide` with `{"node_type":"tts"}`. Look for a model with
   `voiceSample`. Its `required` flag tells you whether you can leave the
   recording out. Its `delivery` tells you how the provider will read it.
2. Connect `aupload.audio` to `tts.audio`. To choose a shorter passage,
   connect `aupload.audio` to `trim.audio`, then `trim.audio` to `tts.audio`.
   Supply the recording as the Audio input's named value. Use a base64
   audio data URL or a direct public HTTPS link.
3. Call `price_noodle` with the actual workflow and inputs. Checking a price
   does not fetch your file or send it to the model. The price covers the
   spoken text or a fixed generation. The sample bytes and link do not
   count as spoken characters. Trim adds no fee.

Voxtral Mini TTS accepts inline audio. A short MP3 or WAV that fits the
request can stay in its original format. The runner converts longer,
oversized or other supported recordings to mono WAV, using up to the
first 30 seconds. Compressed input may need FFmpeg and ffprobe.

F5 TTS requires a recording. The server gives it a
[temporary HTTPS link](#temporary-media-links). Anyone with the link can
read the file while it is live. Trim the input first if the provider
should hear only part of it. The server removes the link at the end of
the run, including when the run fails.

## Multiple views of one object

Starting with 0.16.3, hosted MCP can submit several views to a 3D model
as one generation. Ask `noodle_guide` for `{"node_type":"model3d"}`. Try
the two-view example with `price_noodle` before you run it.

1. Replace the two example links with your own pictures of the same
   object. You can also use named Image input steps. Supply each picture
   separately, using a supported inline image or a direct public HTTPS URL.
2. Connect the first picture to `image` and a second one to `image2`.
   Connect further views to the numbered ports the model supports.
   Follow the model’s view order. A model with named sides may assign
   a different side to each port.
3. Use the default model settings. Each view must have a single source
   and be available when the step runs. Supply any optional image used
   for a view. A list of images, a texture reference or a view produced
   only on a conditional branch cannot be used as a numbered view.
4. Check the price with the actual inputs. The server uses the catalog’s
   multi-view rate when it has one. A model with different rates for text
   and pictures needs an explicit rate for multiple views. The normal
   deposit limit still applies.

## Temporary media links

Some model ports require a URL. For example, Clean voice, Split song
and Sound for video need the provider to fetch a file. The host can
make the file available over HTTPS for the duration of the run. This
can include a file you supplied or an output made by an earlier step.
**Anyone with the temporary URL can read the file while it is live.**
Use a provider you trust. Keep the URL out of logs and shared messages.

The host holds a checked copy in memory. It removes the copy when the
run finishes, fails, stops or times out. Links last at most 30 minutes.
A file returned to the caller as a workflow output has its own `/out/`
link and [retention period](../README.md#privacy--what-your-server-keeps).

Some 3D processors such as Tripo Segment read a mesh from a link. The
host checks a supplied GLB and serves it on its own temporary link, even
when you supplied a URL. Starting with 0.16.3, the host checks its public
address before offering a quote when that delivery method is required.
A processor that can read the GLB directly needs no public address.
The host checks conditional inputs again when the selected branch runs.

**For operators.** Set the listener’s public URL to a reachable HTTPS
origin, such as `--public-url https://noodles.example.com`. Route
`/stage/` requests to the same process that runs the workflow. Allow
`GET`, `HEAD` and byte ranges. Disable caching and keep the full
paths out of proxy access logs.

## Custom endpoints

A hosted `endpoint` sends data to a service outside Nanoodle. Review
the destination, data and service terms before running. The step adds
no model charge on MCP. The service can have its own costs or side
effects. `price_noodle` does not contact the service.

Use up to four endpoint steps. Set `fields.url` to a fixed
[public HTTPS link](#public-https-links) on a separate host from the
model provider. Set `fields.mode` directly and leave Authorization blank.
Wires cannot change the address, mode, headers or credentials. Send
text or a prompt. Each supported media port accepts one wire from the
matching upload node.

| Mode | Optional uploads | Expected result |
| --- | --- | --- |
| `json` | Image, audio, video | JSON with `text` or `data` |
| `chat` | Image, audio | Text in `choices[0].message.content` |
| `image` | Image | One image in `data[0].b64_json` or an inline `data[0].url` |
| `audio` | Audio | Inline `url` in JSON or raw `audio/mpeg` or `audio/wav` |
| `video` | Image, video | Inline `url` in JSON |

For example, set `mode` to `json` and `prompt` to `Hello!`. The service
receives `{"text":"Hello!"}` and can return `{"text":"Hello back"}`.
Use `application/json` for JSON. Return media in the response itself,
with a base64 `data:` URL where the response calls for a URL. The
server does not follow links in endpoint responses.

**Service consent.** Before sending a body, the server calls `OPTIONS`.
The service must return a successful response with headers like these.

```http
Access-Control-Allow-Origin: https://mcp.nanoodle.com
Access-Control-Allow-Methods: POST
Access-Control-Allow-Headers: content-type, x-nanoodle-endpoint
```

The service may use `*` for the origin. It must explicitly list the
method and both header names. A mixed run checks consent before model
work and may repeat the check before sending. The POST uses the same
checked destination and these headers.

```http
Origin: https://mcp.nanoodle.com
Content-Type: application/json
X-Nanoodle-Endpoint: 1
```

Return the allow-origin header on the POST response too. Allow at most
4 MiB in each direction, including any base64. DNS, OPTIONS and POST
share a 15-second deadline. OPTIONS has its own five-second limit.
