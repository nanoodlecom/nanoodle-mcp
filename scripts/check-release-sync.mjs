#!/usr/bin/env node
// Read-only companion to the offline release guard. Check the tags an
// unversioned install follows, even if no publish workflow was ever dispatched.
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { readBoundedText } from '../src/bounded-response.mjs';

const read = (path) => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
const hosts = ['mcp.nanoodle.com', 'nano.nanoodle.com', 'near.nanoodle.com'];
const sdkRepo = 'nanoodle-js';
const mcpRepo = 'nanoodle-mcp';
const serverName = 'io.github.nanoodlecom/nanoodle-mcp';
const registry = 'https://registry.modelcontextprotocol.io/v0.1/servers/' +
  encodeURIComponent(serverName) + '/versions/';
const tagFor = (version) => version.includes('-') ? 'next' : 'latest';

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const signal = AbortSignal.timeout(10_000);
      const response = await fetch(url, { signal, redirect: 'error', headers: { 'cache-control': 'no-cache' } });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('HTTP ' + response.status);
      }
      return JSON.parse(await readBoundedText(response, 2_000_000, signal));
    } catch (error) {
      if (attempt === 3) throw new Error('Could not check ' + url + ' (' + error.message + ')');
      await delay(attempt * 1000);
    }
  }
}

// Scheduled checks can overlap testing, activation and npm propagation. Bound
// the grace period to the manifest commit, never the latest unrelated push.
async function rollingOut(repo, get, now) {
  const [change] = await get('https://api.github.com/repos/nanoodlecom/' + repo +
    '/commits?sha=main&path=package.json&per_page=1');
  const age = now - Date.parse(change?.commit?.committer?.date);
  return age >= 0 && age < 30 * 60_000;
}

export async function checkReleaseSync({
  pkg = read('package.json'), sdkLock = read('package-lock.json').packages['node_modules/nanoodle'],
  get = getJson, allowRollout = false, now = Date.now(),
} = {}) {
  const tag = tagFor(pkg.version);
  const [source, sdk, mcp, entry, ...hosted] = await Promise.all([
    get('https://raw.githubusercontent.com/nanoodlecom/nanoodle-js/main/package.json'),
    get('https://registry.npmjs.org/nanoodle'),
    get('https://registry.npmjs.org/nanoodle-mcp'),
    get(registry + (tag === 'latest' ? 'latest' : pkg.version)),
    ...hosts.map((host) => get('https://' + host + '/version')),
  ]);
  const issues = [];
  function expect(repo, label, actual, expected) {
    if (expected === undefined || actual !== expected) {
      issues.push({ repo, label, expected, actual: actual ?? null });
    }
  }
  const pin = pkg.dependencies.nanoodle;
  const sdkTag = tagFor(source.version);
  const sdkLatest = sdk['dist-tags']?.latest;
  const mcpVersion = mcp['dist-tags']?.[tag];
  const published = mcp.versions?.[mcpVersion];
  expect(sdkRepo, 'SDK package on main', source.name, 'nanoodle');
  expect(sdkRepo, 'nanoodle@' + sdkTag, sdk['dist-tags']?.[sdkTag], source.version);
  expect(sdkRepo, 'MCP dependency on the stable SDK', pin, sdkLatest);
  expect(mcpRepo, 'SDK lockfile', sdkLock.version, pin);
  expect(mcpRepo, 'SDK archive', sdk.versions?.[pin]?.dist?.integrity, sdkLock.integrity);
  expect(mcpRepo, 'nanoodle-mcp@' + tag, mcpVersion, pkg.version);
  expect(mcpRepo, 'Published package name', published?.name, pkg.name);
  expect(mcpRepo, 'Published MCP manifest', published?.version, pkg.version);
  expect(mcpRepo, 'Published SDK dependency', published?.dependencies?.nanoodle, pin);
  expect(mcpRepo, 'Published MCP identity', published?.mcpName, serverName);
  expect(mcpRepo, 'MCP Registry name', entry.server?.name, serverName);
  expect(mcpRepo, 'MCP Registry version', entry.server?.version, pkg.version);
  const cli = entry.server?.packages?.find((p) => p.registryType === 'npm' && p.identifier === pkg.name);
  expect(mcpRepo, 'MCP Registry npm version', cli?.version, pkg.version);
  expect(mcpRepo, 'MCP Registry transport', cli?.transport?.type, 'stdio');
  const graphs = cli?.packageArguments?.find((arg) => arg.name === '--graphs');
  const key = cli?.environmentVariables?.find((variable) => variable.name === 'NANOGPT_API_KEY');
  expect(mcpRepo, 'Optional --graphs', Boolean(graphs && !graphs.isRequired), true);
  expect(mcpRepo, 'Optional secret API key', Boolean(key?.isSecret && !key.isRequired), true);
  for (const [index, host] of hosts.entries()) {
    expect(mcpRepo, host + ' package', hosted[index].name, pkg.name);
    expect(mcpRepo, host + ' version', hosted[index].version, pkg.version);
  }

  const pending = new Set();
  if (allowRollout) {
    for (const repo of new Set(issues.map((issue) => issue.repo))) {
      if (await rollingOut(repo, get, now)) pending.add(repo);
    }
  }
  return {
    npm: { nanoodle: sdkLatest, 'nanoodle-mcp': mcpVersion }, pin,
    registry: entry.server?.version, hosted: hosted.map((server) => server.version),
    errors: issues.filter((issue) => !pending.has(issue.repo)),
    rollingOut: issues.filter((issue) => pending.has(issue.repo)),
  };
}

if (import.meta.main) {
  const report = await checkReleaseSync({ allowRollout: process.env.GITHUB_EVENT_NAME === 'schedule' });
  console.log(JSON.stringify(report));
  if (report.rollingOut.length) console.log('::warning::Release still propagating. The grace period ends 30 minutes after the manifest change.');
  if (report.errors.length) {
    console.error('::error::Release drift detected. Check the publish runs, SDK pin and Registry steps in PUBLISHING.md.');
    process.exitCode = 1;
  }
}
