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
const historyUrl = (repo) => 'https://api.github.com/repos/nanoodlecom/' + repo +
  '/commits?sha=main&path=package.json&per_page=1';
const historyUrls = new Set([sdkRepo, mcpRepo].map(historyUrl));
const serverName = 'io.github.nanoodlecom/nanoodle-mcp';
const registry = 'https://registry.modelcontextprotocol.io/v0.1/servers/' +
  encodeURIComponent(serverName) + '/versions/';
const tagFor = (version) => version.includes('-') ? 'next' : 'latest';

// The registration job runs without installing dependencies. Compare only
// canonical stable versions, leaving prereleases on the strict path.
function stableParts(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) return null;
  const parts = value.split('.').map(Number);
  return parts.every(Number.isSafeInteger) && parts.join('.') === value ? parts : null;
}

function newerStable(candidate, previous) {
  const a = stableParts(candidate), b = stableParts(previous);
  if (!a || !b) return false;
  const first = a.findIndex((n, index) => n !== b[index]);
  return first >= 0 && a[first] > b[first];
}

async function getJson(url, historyToken) {
  const headers = { 'cache-control': 'no-cache' };
  const authenticated = historyToken && historyUrls.has(url);
  if (authenticated) headers.authorization = 'Bearer ' + historyToken;
  for (let attempt = 1; ; attempt++) {
    let httpError;
    try {
      const signal = AbortSignal.timeout(10_000);
      const response = await fetch(url, { signal, redirect: 'error', headers });
      if (!response.ok) {
        httpError = 'HTTP ' + response.status;
        await response.body?.cancel();
        throw new Error(httpError);
      }
      return JSON.parse(await readBoundedText(response, 2_000_000, signal));
    } catch (error) {
      if (attempt === 3) {
        // Fetch and JSON errors can quote request headers or response text.
        const reason = authenticated ? httpError ?? 'history unavailable' : error.message;
        throw new Error('Could not check ' + url + ' (' + reason + ')');
      }
      await delay(attempt * 1000);
    }
  }
}

// Scheduled checks can overlap testing, activation and npm propagation. Bound
// the grace period to the manifest commit, never the latest unrelated push.
async function rollingOut(repo, get, now) {
  const changes = await get(historyUrl(repo));
  const date = Array.isArray(changes) && changes[0]?.commit?.committer?.date;
  const changedAt = typeof date === 'string' ? Date.parse(date) : NaN;
  if (!Number.isFinite(changedAt)) throw new Error('Missing or invalid manifest commit date for ' + repo);
  const age = now - changedAt;
  return age >= 0 && age < 30 * 60_000;
}

export async function checkReleaseSync({
  pkg = read('package.json'), sdkLock = read('package-lock.json').packages['node_modules/nanoodle'],
  historyToken, get = (url) => getJson(url, historyToken),
  allowRollout = false, registration = false, now = Date.now(),
} = {}) {
  if (registration && allowRollout) throw new Error('Registration checks cannot use the scheduled grace period');
  const tag = tagFor(pkg.version);
  const [source, sdk, mcp, entry, ...hosted] = await Promise.all([
    get('https://raw.githubusercontent.com/nanoodlecom/nanoodle-js/main/package.json'),
    get('https://registry.npmjs.org/nanoodle'),
    get('https://registry.npmjs.org/nanoodle-mcp'),
    get(registry + (tag === 'latest' ? 'latest' : pkg.version)),
    ...hosts.map((host) => get('https://' + host + '/version')),
  ]);
  const issues = [], sdkUpdates = [];
  function expect(repo, label, actual, expected, findings = issues) {
    if (expected === undefined || actual !== expected) {
      findings.push({ repo, label, expected, actual: actual ?? null });
    }
  }
  const pin = pkg.dependencies.nanoodle;
  const sdkTag = tagFor(source.version);
  const sdkLatest = sdk['dist-tags']?.latest;
  const mcpVersion = mcp['dist-tags']?.[tag];
  const published = mcp.versions?.[mcpVersion];
  // The next SDK can merge or publish while this exact MCP release is
  // registering. Report forward movement separately only in that job.
  // Scheduled and manual checks still require the latest SDK on main.
  const latest = sdk.versions?.[sdkLatest];
  const newerPublished = newerStable(sdkLatest, pin) && latest?.name === 'nanoodle' && latest.version === sdkLatest;
  const advances = registration && tag === 'latest' && sdkTag === 'latest'
    && (sdkLatest === pin || newerPublished)
    && (source.version === sdkLatest || newerStable(source.version, sdkLatest));
  const currency = advances ? sdkUpdates : issues;
  expect(sdkRepo, 'SDK package on main', source.name, 'nanoodle');
  expect(sdkRepo, 'nanoodle@' + sdkTag, sdk['dist-tags']?.[sdkTag], source.version, currency);
  expect(sdkRepo, 'MCP dependency on the stable SDK', pin, sdkLatest, currency);
  const pinned = sdk.versions?.[pin];
  if (registration) {
    expect(mcpRepo, 'Pinned SDK name', pinned?.name, 'nanoodle');
    expect(mcpRepo, 'Pinned SDK version', pinned?.version, pin);
    expect(mcpRepo, 'SDK archive URL', pinned?.dist?.tarball, sdkLock.resolved);
  }
  expect(mcpRepo, 'SDK lockfile', sdkLock.version, pin);
  expect(mcpRepo, 'SDK archive', pinned?.dist?.integrity, sdkLock.integrity);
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
    ...(registration && { sdkUpdates }),
    errors: issues.filter((issue) => !pending.has(issue.repo)),
    rollingOut: issues.filter((issue) => pending.has(issue.repo)),
  };
}

if (import.meta.main) {
  const report = await checkReleaseSync({
    allowRollout: process.env.GITHUB_EVENT_NAME === 'schedule',
    historyToken: process.env.RELEASE_HISTORY_TOKEN,
    registration: process.argv.includes('--registration'),
  });
  console.log(JSON.stringify(report));
  if (report.sdkUpdates?.length) console.log('::warning::A newer SDK is in progress. The scheduled release check tracks the latest SDK separately.');
  if (report.rollingOut.length) console.log('::warning::Release still propagating. The grace period ends 30 minutes after the manifest change.');
  if (report.errors.length) {
    console.error('::error::Release drift detected. Check the publish runs, SDK pin and Registry steps in PUBLISHING.md.');
    process.exitCode = 1;
  }
}
