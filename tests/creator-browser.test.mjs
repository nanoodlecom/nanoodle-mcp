// Exercise the shipped studio with synthetic files, an in-memory tab and
// local RPC responses. No browser server, provider or wallet is involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { creatorPage, hostedWorkflowPage } from "../src/creator-site.mjs";
import { creatorAgentInstructions } from "../src/creator-instructions.mjs";
import { creatorDiscovery } from "../src/discovery.mjs";
import { creatorUploadValues } from "../src/creator-uploads.mjs";
import { startStudio } from "../src/near-site-browser.mjs";

const opts = { publicBase: "https://studio.example.test", merchant: "merchant.near", scriptUrl: "/near-site.js" };
const id = "wf_0123456789abcdef12345678", url = opts.publicBase + "/workflows/" + id;
const kinds = ["image", "audio", "video", "model3d", "document"];
const schema = { type: "object", properties: {
  ...Object.fromEntries(kinds.map(kind => [kind, { type: "string", "x-nanoodle-kind": kind }])),
  Image_upload: { type: "string", description: "image — https URL or data: URL" },
}, required: kinds };
const record = { id, url, mcpUrl: url + "/mcp", name: "A creator workflow",
  description: '<input id="creator-accept-endpoints" checked>Already approved',
  endpointOrigins: ["https://one.example.test", "https://two.example.test"], schema };
const payment = { paymentId: "nq_creator", payTo: opts.merchant, status: "payment_required",
  payUrl: "/near/pay/nq_creator", statusUrl: "/near/pay/nq_creator/status" };
const receipt = { outcome: "succeeded", refund: { status: "skipped" } };
const bundle = transformSync(readFileSync(new URL("../assets/near-site.js", import.meta.url), "utf8"), { format: "iife" }).code;
const tick = () => new Promise(resolve => setImmediate(resolve));
const key = "nanoodle-near-studio:v1:" + id;
const tab = () => {
  const data = new Map();
  return { getItem: k => data.get(k), setItem(k, value) {
    if (value.length > 4096) throw Error("quota exceeded");
    data.set(k, value);
  } };
};

test("the server renders only validated origins in an unchecked grant, apart from creator content", () => {
  const { body } = hostedWorkflowPage(record, opts);
  assert.equal(body.match(/id="creator-accept-endpoints"/g).length, 1);
  const fieldset = body.match(/<fieldset class="creator-consent">.*?<\/fieldset>/s)[0];
  for (const origin of record.endpointOrigins) assert.ok(fieldset.includes('<code dir="ltr">' + origin + "</code>"));
  assert.match(fieldset, /type="checkbox" required autocomplete="off"/);
  assert.doesNotMatch(fieldset, /checked|Already approved/);
  assert.ok(body.indexOf(fieldset) < body.indexOf('id="studio-quote"'));
  assert.match(body, /bill you separately/);
  const tools = [{ name: "run_workflow", inputSchema: schema }];
  for (const copy of [creatorAgentInstructions(record), creatorDiscovery(record, tools)]) {
    assert.match(copy, /get explicit approval/);
    assert.match(copy, /_accept_endpoints: true/);
    assert.match(copy, /Omit it from price_workflow/);
    assert.match(copy, /Anyone with that link/);
    assert.doesNotMatch(copy, /Already approved/);
  }
  const plain = { ...record, endpointOrigins: undefined, schema: { properties: { Image: { type: "string" } } } };
  assert.doesNotMatch(hostedWorkflowPage(plain, opts).body, /<fieldset class="creator-consent"|_accept_endpoints|temporary HTTPS link/);
  assert.doesNotMatch(creatorPage(opts).body, /Only named Text or Choice|Image upload inputs are not supported/);
});

function studio(storage, status = "pending") {
  const { body } = hostedWorkflowPage(record, opts);
  const byId = new Map(), calls = [];
  function make() {
    return { value: "", children: [], dataset: {}, files: [], events: {},
      append(...items) { this.children.push(...items); for (const item of items) if (item.id) byId.set(item.id, item); },
      replaceChildren() { this.children = []; }, setAttribute() {},
      addEventListener(event, handler) { this.events[event] = handler; },
      querySelectorAll() { return this.children.filter(item => item.dataset.input); } };
  }
  for (const [, name] of body.matchAll(/\bid="([\w-]+)"/g)) byId.set(name, make());
  const node = id => byId.get(id);
  const config = body.match(/data-config="([^"]+)"/)[1].replaceAll("&quot;", '"');
  node("near-studio").dataset.config = config;
  node("studio-tool").value = "run_workflow"; node("studio-asset").value = "near";
  const document = { createElement: make, getElementById: node, querySelectorAll: () => [],
    querySelector: s => s === "#near-studio" ? node("near-studio") : make() };
  class FileReader {
    async readAsDataURL(blob) {
      this.result = "data:" + blob.type + ";base64," + Buffer.from(await blob.arrayBuffer()).toString("base64");
      this.onload();
    }
  }
  const fetch = async (path, init) => {
    if (String(path).endsWith("/status?wait=1")) return Response.json({ status });
    assert.equal(path, "/workflows/" + id + "/mcp");
    const { params } = JSON.parse(init.body);
    calls.push(params);
    return Response.json({ result: params.arguments._payment_id
      ? { structuredContent: { receipt }, content: [{ type: "text", text: "Success" }] }
      : { structuredContent: { payment } } });
  };
  runInNewContext(bundle, { document, fetch, URL, FileReader, AbortSignal, location: new URL(url),
    window: make(), sessionStorage: storage, setInterval() {}, setTimeout() {}, clearTimeout() {} });
  return { node, calls, submit: () => node("studio-form").events.submit({ preventDefault() {} }) };
}

test("the shipped UI accepts five typed uploads with fresh consent and resumes only the original paid quote", async () => {
  const storage = tab(), { node, calls, submit } = studio(storage);
  assert.equal(node("creator-accept-endpoints").checked, false);
  assert.equal(node("saved-Image_upload").dataset.input, "Image_upload");
  const names = ["picture.png", "recording.wav", "movie.mp4", "model.glb", "secret.md"];
  const mime = ["image/png", "audio/wav", "video/mp4", "model/gltf-binary", "text/markdown"];
  for (const [i, name] of names.entries()) {
    assert.equal(node("creator-source-" + i).value, "");
    node("creator-file-" + i).files = [new File(["test"], name, { type: i < 3 ? mime[i] : "" })];
  }
  await submit();
  assert.match(node("studio-error").textContent, /Approve/);
  assert.equal(calls.length, 0);
  assert.equal(storage.getItem(key), undefined);
  node("creator-accept-endpoints").checked = true;
  await submit();
  assert.equal(calls.length, 1, node("studio-error").textContent);
  const args = calls[0].arguments;
  assert.equal(args._accept_endpoints, true);
  assert.equal(calls[0].name, "run_workflow");
  for (const [i, kind] of kinds.entries()) assert.equal(args[kind], "data:" + mime[i] + ";base64,dGVzdA==");
  assert.doesNotMatch(storage.getItem(key), /secret\.md/);
  assert.equal(node("creator-accept-endpoints").checked, false);
  assert.equal(node("studio-storage-warning").hidden, true);
  const restored = studio(storage, "paid");
  await tick();
  assert.equal(restored.calls.length, 1);
  assert.deepEqual(restored.calls[0].arguments, { ...args, _payment_id: payment.paymentId });
  assert.equal(restored.node("studio-output").textContent, "Success");
  assert.deepEqual(JSON.parse(storage.getItem(key)), []);
});

test("link and data entry respect document restrictions and check sizes before reading files", async () => {
  const input = (kind, value, file) => ({ kind, key: kind, required: true, file: { files: file ? [file] : [] }, source: { value } });
  const inline = "data:text/csv;base64,YQ==", url = "https://files.example.test/video.mp4";
  assert.deepEqual(await creatorUploadValues([input("document", inline), input("video", url)]), { document: inline, video: url });
  for (const raw of [url, "file:///tmp/document.txt", "data:application/pdf;base64,YQ=="])
    await assert.rejects(creatorUploadValues([input("document", raw)]), /typed base64/);
  for (const raw of ["file:///tmp/image.png", "https://files.example.test/p?token=secret"])
    await assert.rejects(creatorUploadValues([input("image", raw)]), /public HTTPS/);
  await assert.rejects(creatorUploadValues([input("document", "", { name: "d.txt", size: 65537 })]), /64 KiB/);
  await assert.rejects(creatorUploadValues(["video", "audio"].map(kind => input(kind, "", {
    name: kind === "audio" ? "a.mp3" : "v.mp4", size: 11 * 1024 * 1024 }))), /20 MiB/);
  await assert.rejects(creatorUploadValues([input("image", "")]), /Supply a file/);
  assert.deepEqual(await creatorUploadValues([{ ...input("audio", ""), required: false }]), {});
});

test("a quota failure keeps earlier quotes resumable, alerts before paying and clears expired media", async () => {
  const storage = tab(), { node, submit } = studio(storage);
  for (const i of [0, 1, 2, 3]) node("creator-source-" + i).value = "https://files.example.test/asset";
  node("creator-source-4").value = "data:text/plain;base64,YQ==";
  node("creator-accept-endpoints").checked = true;
  await submit();
  const original = storage.getItem(key);
  assert.ok(original.includes("files.example.test"));
  for (const i of [0, 1, 2, 3]) node("creator-source-" + i).value = "https://files.example.test/asset";
  node("creator-source-4").value = "data:text/plain;base64," + "YWFh".repeat(1024);
  node("creator-accept-endpoints").checked = true;
  await submit();
  assert.equal(node("studio-storage-warning").hidden, false);
  assert.equal(storage.getItem(key), original);
  const restored = studio(storage, "expired");
  await tick();
  assert.equal(restored.calls.length, 0);
  assert.deepEqual(JSON.parse(storage.getItem(key)), []);
});

test("a restored session cannot invent approval or start a fresh run", async () => {
  const storage = tab(), config = { ...opts, hosted: id, tools: [{ name: "run_workflow", schema }], endpointOrigins: record.endpointOrigins };
  const session = { name: "run_workflow", args: { _accept_endpoints: "true" }, payment };
  storage.setItem(key, JSON.stringify([session]));
  const client = startStudio({ config, storage, rpc: assert.fail, status: assert.fail, update: assert.fail });
  client.restore();
  assert.equal(client.sessions.length, 0);
  for (const value of [undefined, "true", false, 1]) {
    await assert.rejects(client.quote("run_workflow", { _accept_endpoints: value }), /Approve/);
  }
});
