# Changelog

## 0.28.1

- Use `nanoodle` 0.43.4. Workflows saved with the former `wavespeed-ai/magixx` video ID use the current `magixx` listing. A stale MAGIXX option cannot change the video model after a quote.
- Look up the video catalog before a writer selects a model. A known MAGIXX step without a listing stops before a writer prepares its options. The hosted service still declines MAGIXX quotes when it cannot bound the charge.

## 0.28.0

- Run Circuit, Case and Program with `nanoodle` 0.43.3. Circuit and Case require the circuit kit. Program checks the source without executing it. A saved board with failed checks blocks a paid follow-up.
- Train Network and Game inputs from trained networks are available through local stdio. The hosted runner declines these jobs before charging.
- Check the selected video operation, required media and known input limits before accepting a hosted job. Decline a quote when the server cannot bound its cost.
- Keep both Avatar voices in the price calculation and count a shared speech step once. LTX 2.5, Happy and P-Video also check staged audio against the reserved duration.

## 0.27.2

- Hosted game edits can now apply both insertions when the suggested patch ends with a blank line past the end of the page. This avoids an extra chat request to repair a valid edit.
- Uses `nanoodle` 0.41.2 with Patchling 0.4.2 for workflow execution and export.

## 0.27.1

- Hosted Speech checks the selected voice model’s limits and prices the text supplied by wires and saved settings. Qwen Audio 4 counts Han characters twice. Kotoba uses UTF-8 bytes. The server keeps each step within one quoted request.
- Transcribe validates Qwen audio uploads, automatic language detection and output choices before sending. Quotes account for the provider’s minimum duration and rounding.
- Uses `nanoodle` 0.41.1 for workflow execution and export.

## 0.27.0

- Game exports use `nanoodle` 0.41.0. Studio 5 learns Natural, Upbeat and Gentle as inputs to one conditional ParticleGAN. Give a character a default delivery on Voice Network and change it for any line in Game. The speaker keeps the same voice, with mouth shapes and captions timed to that reading.

## 0.26.0

- Use `nanoodle` 0.40.0 for game exports. One Voice Network supplies four persistent characters with the Studio 4 English voice. All eleven generators use conditional ParticleGAN and run on the player’s device.

## 0.25.0

- Game uses `nanoodle` 0.39.0 for local English speech. Connect a Voice Network and ask for up to four readings of a line per character. Each speaker keeps the same voice, with the mouth and captions following the chosen take. Saved games work offline.

## 0.24.3

- Game, Draw 2D and Build 3D use `nanoodle` 0.38.3. When a change fits more than one place, the tools ask for a clearer edit. Repeating the same numbered change in a reply leaves the other copies alone.

## 0.24.2

- Game, Draw 2D and Build 3D keep more of a model's edit with `nanoodle` 0.38.2. When one part does not fit, every other part that fits still goes in, and the rest is asked for again.

## 0.24.1

- Saved workflow estimates now honor the limit on billable input tokens in `nanoodle` 0.38.1. Universal Summarizer receives the full prompt even when the forecast caps the input charge at 10,000 tokens.
- Custom quotes still require a known upper bound on every fee, including the separate request charge.

## 0.24.0

- The workflow guide and validator support a named cast with `nanoodle` 0.38.0. Set one assignment per line, such as `Pip = bright` and `Sol = deep`, and connect Voice Network to a Network input on Game.

## 0.23.2

- Load the editor's `.noodle` downloads in configured graph folders. Stdio detects additions, edits and removals without a restart. The creator upload form also accepts these files.
- JSON workflows keep their existing tool names when a new download has the same name. The hosted graph download URL remains `/graph/<tool>.json`.
- Before upgrading a hosted server, check the folders you pass to `--graphs`. Visible, regular `.noodle` files there now become tools on startup.

## 0.23.1

- Reject malformed saved Game voices before quoting or running a workflow. Connect a Voice Network to supply a voice. Blank and unset fields still work.
- Updated `nanoodle` to 0.37.1 so the local engine and the MCP tools apply the same check.

## 0.22.2

- Updated `nanoodle` to 0.36.2. Saved tools and run budget checks now use the catalog’s source, output and minimum rates for Seedance 2.0 Turbo and Mini edits, 2.5 and 2.6, MAGI 2.5, DreamActor V2, 3D to Video, Video Background Remover Pro, Depth Pro 2 and Kandinsky Video SR.
- Seedance 2.6 and Flash estimates now measure the primary video in reference mode. Unknown lengths, clips over 30 seconds and additional video references leave the step unpriced.
- Corrected MP4 length estimates for reordered frames. A 9.1-second clip counts as ten started seconds for a Seedance 2.6 edit.
- Hosted custom workflows still refuse these jobs because the server cannot verify a spending limit for them.
