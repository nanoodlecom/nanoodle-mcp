// The hosted policy and the pinned SDK agree before a provider sees anything.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NODE_TYPES, Workflow } from "nanoodle";
import { assertGraphSafe, checkGraphSafety, priceGraph } from "../src/custom-workflow.mjs";
import { isHostedMediaType } from "../src/media-policy.mjs";

const step = (id, type, fields = {}) => ({ id, type, fields });
const wire = (a, out, b, input) => ({
  id: [a, out, b, input].join("-"), from: { node: a, port: out }, to: { node: b, port: input },
});
const graph = (nodes, links = []) => ({ v: 1, nodes, links });
const check = (g, inputs) => checkGraphSafety(g, { paid: true, inputs });
const accepted = (g, inputs) => assert.deepEqual(check(g, inputs).refusals, []);
function refused(g, code, match, inputs) {
  const { refusals } = check(g, inputs);
  assert.ok(refusals.some(r => r.code === code && match.test(r.message)), JSON.stringify({ g, refusals }));
}
const qr = step("q", "qr", { text: "Hello", look: "plain" });
const video = step("v", "particles", { duration: 1 });
const model = step("m", "model3d", { model: "fixture", prompt: "A tree" });

test("every hosted media inlet refuses stored files, including bare paths and nested values", () => {
  const types = Object.keys(NODE_TYPES).filter(isHostedMediaType);
  assert.equal(types.length, 28);
  for (const type of ["collisionnet", "effectsnet", "steeringnet", "voicenet"]) {
    assert.equal(types.includes(type), false);
    assert.deepEqual(NODE_TYPES[type].inputs, []);
    for (const key of ["audio", "file", "url", ...(type === "voicenet" ? ["voice", "voice_file", "voiceUrl"] : [])]) {
      for (const value of ["../speaker.wav", { path: "speaker" }])
        refused(graph([step("n", type, { [key]: value })]), "UNSAFE_FIELD", /cannot supply/);
    }
  }
  const numbered = { mixaudio: ["audio", "audio3"], composite: ["image", "image4"], combine: ["vid1", "clip2"] };
  for (const type of types) {
    const ports = numbered[type] || NODE_TYPES[type].inputs;
    assert.ok(ports.length > 0, type);
    for (const port of ports) for (const value of ["../local.file", { path: "document" }]) {
      refused(graph([step("n", type, { [port]: value })]), "UNSAFE_FIELD", /cannot supply a file|leave media fields empty/);
    }
  }
  for (const key of ["file", "url", "html", "script", "fontFile", "image_url"]) {
    refused(graph([step("n", "lettering", { text: "Hello", [key]: "private.file" })]), "UNSAFE_FIELD", /cannot supply a file/);
  }
  for (const image of [null, ""]) {
    accepted(graph([qr, step("r", "resize", { image, width: 128 })], [wire("q", "image", "r", "image")]));
  }
});

test("all non-optional media requirements are checked before running any upstream paid node", () => {
  const required = [
    "mask", "mixaudio", "trim", "trimvideo", "extractaudio", "resize", "vframes", "lipsync", "lipsync3d", "localskeleton", "moveset",
    "combine", "composite", "soundtrack", "depthshift", "overlayvideo", "transitionvideo",
    "render3d", "slice-3d", "sprite-stack-render",
  ];
  for (const type of required) {
    const g = graph([model, step("n", type, type === "resize" ? { width: 512 } : {})]);
    refused(g, "CANNOT_RUN", /input|sound|audio|pictures|clips|connect|wire/i);
  }
  for (const type of ["combine", "transitionvideo", "overlayvideo"]) {
    const g = graph([video, step("n", type)], [wire("v", "video", "n", type === "combine" ? "clip1" : "video")]);
    refused(g, "CANNOT_RUN", /two clips|second clip|video on top/i);
  }
  for (const type of ["qr", "lettering", "vlettering"]) {
    accepted(graph([step("n", type, { text: "Hello" })]));
  }
  for (const type of ["animate2d", "transitionimage", "particles", "spellforge", "livingworlds"]) accepted(graph([step("n", type)]));
  assert.deepEqual(priceGraph({ nodes: [qr] }, {}).refusals, []);
});

test("a QR link is encoded as pixels in a real SDK run without looking it up", async () => {
  const link = "https://nanoodle.com/";
  const g = graph([step("q", "qr", { text: link, look: "plain" })]);
  const plain = graph([step("t", "text", { text: "nanoodle.com/" }), step("q", "qr", { look: "plain" })],
    [wire("t", "text", "q", "text")]);
  let calls = 0;
  const fetch = async () => { calls++; throw new Error("unexpected network access"); };
  const images = [];
  for (const candidate of [g, plain]) {
    const wf = new Workflow(assertGraphSafe(candidate, { paid: true }), { quiet: true, fetch });
    const result = await wf.run();
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.payments, []);
    assert.equal(result.costUsd, 0);
    const png = result.nodes.q.out.image;
    assert.match(png, /^data:image\/png;base64,iVBORw0KGgo/);
    images.push(png);
  }
  assert.equal(calls, 0);
  assert.equal(images[0], images[1]); // The SDK prefixes a bare domain with https://.
  for (const text of ["file:///tmp/a", "data:image/png,abc", "blob:ref"]) {
    refused(graph([step("q", "qr", { text })]), "UNSAFE_FIELD", /URLs or inline data/);
  }
  for (const fields of [{ text: "code", background: link }, { text: "code", recipe: { texture: link } }]) {
    refused(graph([step("q", "qr", fields)]), "UNSAFE_FIELD", /URLs or inline data/);
  }
  refused(graph([step("a", "text", { text: link })]), "UNSAFE_FIELD", /URLs or inline data/);
});

test("crop focus and video fitting accept only their local controls and add no priced requests", () => {
  const resize = step("r", "resize", { mode: "fill", width: 64, height: 48 });
  const crop = (port, text) => graph([qr, step("t", "text", { text }), resize],
    [wire("q", "image", "r", "image"), wire("t", "text", "r", port)]);
  const inset = port => graph([video, step("t", "text", { text: "true" }), step("o", "overlayvideo")],
    [wire("v", "video", "o", "video"), wire("v", "video", "o", "top"), wire("t", "text", "o", port)]);
  for (const g of [crop("focusX", "0x20"), crop("focusY", "100"), inset("fitInside")]) {
    accepted(g);
    const price = priceGraph(g, {});
    assert.deepEqual(price.refusals, []);
    assert.deepEqual(price.requestLimits, []);
    assert.equal(price.estimatedCostUsd, 0);
  }
  refused(crop("focusX", "101"), "CANNOT_RUN", /focusX/);
  refused(crop("focusY", "25px"), "CANNOT_RUN", /focusY/);
  refused(crop("focusZ", "50"), "UNSAFE_WIRING", /focusZ/);
  refused(inset("fitOutside"), "UNSAFE_WIRING", /fitOutside/);
});

test("known and caller-overridden text follows SDK control parsing and picture constraints", () => {
  const source = { ...step("w", "text", { text: "9999" }), name: "Width" };
  const g = graph([qr, source, step("r", "resize")], [wire("q", "image", "r", "image"), wire("w", "text", "r", "width")]);
  refused(g, "CANNOT_RUN", /8192/);
  accepted(g, { Width: "128 pixels" });
  refused(g, "CANNOT_RUN", /8192/, { Width: "  " });
  const words = graph([{ ...step("q", "qr", { text: "a".repeat(667) }), name: "URL" }]);
  refused(words, "CANNOT_RUN", /too long/i);
  accepted(words, { URL: "short" });
  const mask = from => graph([qr, step("m", "mask", { from })], [wire("q", "image", "m", "image")]);
  refused(mask("alpha"), "CANNOT_RUN", /brightness/);
  accepted(mask("brightness"));
  const animation = (type, fields) => graph([model, step("a", type, fields)]);
  refused(animation("particles", { duration: 31 }), "CANNOT_RUN", /30 seconds/);
  refused(animation("animate2d", { plan: "{" }), "CANNOT_RUN", /JSON/);
  refused(animation("transitionimage", { effect: "inktransition", plan: "{" }), "CANNOT_RUN", /JSON/);
});

test("sprite sheets, scene files and numbered frames keep their SDK output types", () => {
  const drawing = step("d", "draw2d", { model: "fixture", prompt: "fox" }), motion = step("a", "animate2d");
  const animate = (port, layout) => graph([drawing, motion], [wire("d", port, "a", "image"), ...(layout ? [wire("d", "layout", "a", "layout")] : [])]);
  accepted(animate("sheet", true));
  refused(animate("sheet"), "CANNOT_RUN", /layout output/);
  refused(animate("image", true), "CANNOT_RUN", /sprite sheet output/);
  const frames = step("f", "vframes", { frames: 1 }), resize = step("r", "resize", { width: 64 });
  const still = port => graph([video, frames, resize], [wire("v", "video", "f", "video"), wire("f", port, "r", "image")]);
  accepted(still("frame48")); // The wire raises the frame count.
  refused(still("frame49"), "UNSAFE_WIRING", /frame49/);
  for (const type of ["render3d", "slice-3d"]) accepted(graph([model, step("r", type)], [wire("m", "model2", "r", "model")]));
  const render = mode => graph([model, step("r", "render3d", { mode }), frames],
    [wire("m", "model", "r", "model"), wire("r", "video", "f", "video")]);
  refused(render("still"), "CANNOT_RUN", /Still image/);
  accepted(render("video"));
});

test("avatar audio duration is fixed at the final cut even when other cuts are dynamic", () => {
  for (const type of ["trim", "extractaudio"]) {
    const src = type === "trim" ? step("s", "tts", { prompt: "Speak", model: "speech" }) : video;
    const input = type === "trim" ? "audio" : "video";
    const g = graph([src, step("c", type), step("t", "text", { text: "3" })],
      [wire(src.id, input, "c", input), wire("t", "text", "c", "length")]);
    accepted(g);
    g.nodes.push(step("a", "lipsync", { model: "avatar" }));
    g.links.push(wire("c", "audio", "a", "audio"));
    refused(g, "UNSAFE_WIRING", /length for an avatar/);
    g.links.splice(1, 1);
    g.nodes[1].fields.length = 3;
    accepted(g);
    g.nodes.at(-1).fields.num_samples = 1.5;
    refused(g, "BAD_FIELD", /num_samples/);
    g.nodes.at(-1).fields = { model: "avatar", resolution: ["720p"] };
    refused(g, "BAD_FIELD", /resolution/);
    g.nodes.at(-1).fields = { model: "avatar", duration: { toString: "3" } };
    refused(g, "BAD_FIELD", /duration/);
  }
});

test("a quote catches image numbers or sets the selected model cannot produce", () => {
  const catalog = { image: [{ id: "fixture", pricing: { per_image: { usd: 0.01 } }, supported_parameters: { max_output_images: 2 } }] };
  const picture = variations => step("i", "image", { model: "fixture", prompt: "River", variations });
  const price = (variations, port, type) => priceGraph(assertGraphSafe(graph(
    [picture(variations), step("n", type, { width: 256 })], [wire("i", port, "n", "image")],
  ), { paid: true }), catalog);
  assert.match(price(1, "picture2", "resize").refusals[0].message, /no picture 2/);
  assert.match(price(2, "picture3", "resize").refusals[0].message, /no picture 3/);
  assert.match(price(1, "images", "composite").refusals[0].message, /at least two pictures/);
  assert.deepEqual(price(2, "images", "composite").refusals, []);
  assert.deepEqual(price(2, "images", "resize").refusals, []);
  assert.deepEqual(price(2, "picture2", "resize").refusals, []);
  refused(graph([picture(2), step("l", "llm", { model: "chat" })], [wire("i", "images", "l", "img1")]),
    "UNSAFE_WIRING", /takes an image/);
});

test("Render 3D video supplies no image, including after a mode wire or a Decide", () => {
  function scene(mode, source, decide = false) {
    const g = graph([model, step("r", "render3d", { mode }), step("crop", "resize", { width: 64 })],
      [wire("m", "model", "r", "model")]);
    if (source) {
      g.nodes.push(source);
      g.links.push(wire(source.id, "text", "r", "mode"));
    }
    if (decide) {
      g.nodes.push(step("d", "decide", { mode: "yesno", question: "Keep?", model: "fixture" }));
      g.links.push(wire("r", "image", "d", "img1"));
    }
    g.links.push(wire(decide ? "d" : "r", "image", "crop", "image"));
    return g;
  }
  const output = (text, optional = false) => ({ ...step("o", "text", { text, optional }), name: "Output" });
  for (const decide of [false, true]) {
    accepted(scene("image", null, decide));
    refused(scene("video", null, decide), "CANNOT_RUN", /no image input/);
    refused(scene("image", output(" VIDEO "), decide), "CANNOT_RUN", /no image input/);
    accepted(scene("video", output("image"), decide));
    refused(scene("image", output("image"), decide), "CANNOT_RUN", /no image input/, { Output: "video" });
    accepted(scene("video", output("video"), decide), { Output: "image" });
    refused(scene("video", output("", true), decide), "CANNOT_RUN", /no image input/);
    accepted(scene("video", output(""), decide)); // Caller still has to set the mode.
    accepted(scene("video", step("o", "llm", { model: "fixture", prompt: "Pick a mode" }), decide));
  }
  const alternate = scene("video", null, true);
  alternate.nodes.push(qr);
  alternate.links.push(wire("q", "image", "d", "img2"));
  accepted(alternate);
  // Unlike Render 3D, a turntable returns both outputs.
  accepted(graph([model, step("s", "slice-3d"), step("r", "sprite-stack-render", { turntable: true }),
    step("p", "resize", { width: 64 }), step("f", "vframes")], [
    wire("m", "model", "s", "model"), wire("s", "sheet", "r", "sheet"),
    wire("r", "image", "p", "image"), wire("r", "video", "f", "video"),
  ]));
});
