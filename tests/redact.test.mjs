import { test } from "node:test";
import assert from "node:assert/strict";
import { redactUrl, urlOrigins } from "../src/redact.mjs";

test("redactUrl masks credential query params, keeps the rest", () => {
  assert.equal(
    redactUrl("wss://nodes.nanswap.com/ws/?ticker=XNO&api_key=SECRET123"),
    "wss://nodes.nanswap.com/ws/?ticker=XNO&api_key=***",
  );
  // work URL with a key
  assert.equal(
    redactUrl("https://nodes.nanswap.com/XNO?api_key=abcDEF"),
    "https://nodes.nanswap.com/XNO?api_key=***",
  );
  // no secret param → untouched
  assert.equal(redactUrl("https://rpc.nano.to"), "https://rpc.nano.to");
});

test("redactUrl handles a comma-separated list, redacting only keyed entries", () => {
  const out = redactUrl("http://100.90.104.57:7076,https://rpc.nano.to,https://nodes.nanswap.com/XNO?api_key=zzz");
  assert.equal(out, "http://100.90.104.57:7076,https://rpc.nano.to,https://nodes.nanswap.com/XNO?api_key=***");
  assert.doesNotMatch(out, /zzz/);
});

test("redactUrl scrubs even unparseable input rather than leak a key", () => {
  const out = redactUrl("not-a-url?token=hunter2&foo=bar");
  assert.doesNotMatch(out, /hunter2/);
  assert.match(out, /foo=bar/); // non-secret survives
});

test("redactUrl passes through empty/nullish", () => {
  assert.equal(redactUrl(""), "");
  assert.equal(redactUrl(null), null);
  assert.equal(redactUrl(undefined), undefined);
});

test("urlOrigins cuts every http(s) URL in free text to its host, keeps sentence punctuation, and never shows credentials (S4 close)", () => {
  assert.equal(urlOrigins("couldn't download media (404): https://nano-gpt.com/media/41.png?sig=abc"), "couldn't download media (404): https://nano-gpt.com/…");
  assert.equal(urlOrigins("see https://a.example/x/y, then http://b.example:8080/z."), "see https://a.example/…, then http://b.example:8080/….");
  assert.equal(urlOrigins("(at https://a.example/p/q)"), "(at https://a.example/…)");
  assert.equal(urlOrigins('{"error":"gone: https://a.example/k/v"}'), '{"error":"gone: https://a.example/…"}');
  // A bare host has nothing to cut; user and password never reach the reply.
  assert.equal(urlOrigins("host https://a.example/ is down"), "host https://a.example is down");
  assert.equal(urlOrigins("https://user:hunter2@a.example/file"), "https://a.example/…");
  assert.equal(urlOrigins("no address here"), "no address here");
  assert.equal(urlOrigins("http://[bad"), "(a URL)");
  // A long URL that ends in punctuation is read in linear time; check the size, then a slice.
  const long = urlOrigins(`x https://a.example/${"a".repeat(200_000)}${".".repeat(200_000)} y`);
  assert.equal(long.length, "x https://a.example/… y".length + 200_000);
  assert.equal(long.slice(0, 22), "x https://a.example/….");
  assert.equal(long.slice(-3), ". y");
});
