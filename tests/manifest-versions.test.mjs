/**
 * Offline guards for the MCP package, lockfile and registration manifests.
 * The publish preflight checks the exact version on npm. The public availability
 * check also compares npm defaults, SDK integrity, hosted versions and the
 * Registry entry between releases. See scripts/check-release-sync.mjs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));

const pkg = readJson("package.json");
const server = readJson("server.json");
const lock = readJson("package-lock.json");
const plugin = readJson(".claude-plugin/plugin.json");
const market = readJson(".claude-plugin/marketplace.json");

test("server.json version matches package.json", () => {
  assert.equal(
    server.version,
    pkg.version,
    `server.json .version is ${server.version} but package.json is ${pkg.version} — ` +
      "bump both (see PUBLISHING.md)",
  );
});

test("every server.json package entry matches package.json", () => {
  assert.ok(Array.isArray(server.packages) && server.packages.length, "server.json needs a packages array");
  for (const p of server.packages) {
    assert.equal(
      p.version,
      pkg.version,
      `server.json packages[] entry "${p.identifier}" is ${p.version} but package.json is ${pkg.version}`,
    );
  }
});

test("server.json names the npm package this repo publishes", () => {
  const npmEntry = server.packages.find((p) => p.registryType === "npm");
  assert.ok(npmEntry, "server.json needs an npm package entry");
  assert.equal(npmEntry.identifier, pkg.name);
  // The registry rejects a publish whose npm tarball mcpName differs from server.json name.
  assert.equal(pkg.mcpName, server.name);
});

test("the Registry lets a stdio client start before saving graphs or configuring a key", () => {
  const entry = server.packages.find((p) => p.registryType === "npm");
  assert.equal(entry.transport.type, "stdio");
  assert.equal(entry.packageArguments.find((arg) => arg.name === "--graphs").isRequired, false);
  const key = entry.environmentVariables.find((variable) => variable.name === "NANOGPT_API_KEY");
  assert.equal(key.isRequired, false);
  assert.equal(key.isSecret, true);
});

test("package-lock.json records this package's own version", () => {
  // A lockfile left at the previous version means `npm ci` builds the old tree.
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
});

test("package-lock.json root deps match package.json deps", () => {
  assert.deepEqual(lock.packages[""].dependencies || {}, pkg.dependencies || {});
});

test("server.json remotes lists the hosted streamable-http endpoint", () => {
  const remotes = server.remotes || [];
  const hosted = remotes.find((r) => r.url === "https://mcp.nanoodle.com/mcp");
  assert.ok(hosted, "server.json remotes must include https://mcp.nanoodle.com/mcp");
  assert.equal(hosted.type, "streamable-http");
});

test("plugin.json and marketplace.json agree on the plugin version", () => {
  // The plugin version is deliberately independent of the npm version (it tracks
  // plugin behavior), but the two manifests that declare it must agree — Claude
  // Code only offers an update when that string changes.
  const listed = market.plugins.find((p) => p.name === plugin.name);
  assert.ok(listed, `marketplace.json has no plugin named "${plugin.name}"`);
  assert.equal(listed.version, plugin.version);
});

test("MCP installs an exact published SDK from npm with a locked archive", () => {
  const sdk = pkg.dependencies.nanoodle;
  assert.match(sdk, /^\d+\.\d+\.\d+$/, "Use npm install --save-exact nanoodle@<version>");
  const entry = lock.packages["node_modules/nanoodle"];
  assert.equal(entry.version, sdk);
  assert.equal(entry.resolved, "https://registry.npmjs.org/nanoodle/-/nanoodle-" + sdk + ".tgz");
  assert.match(entry.integrity ?? "", /^sha512-[a-zA-Z0-9+/]{86}==$/);
});
