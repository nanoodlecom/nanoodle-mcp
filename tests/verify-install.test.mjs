import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyInstall } from '../.github/scripts/verify-install.mjs';

const name = 'nanoodle-mcp', previous = '0.27.1', stable = '0.27.2';
const registry = 'https://registry.npmjs.org/' + name;
const linux = { skip: process.platform !== 'linux' || (!process.env.CI && spawnSync('jq', ['--version']).error != null) };

// Run the real stdio checker with a local npx stand-in and no registry access.
function cli({ cwd, env }, args, reported, installed, fault) {
  const dir = join(env.npm_config_cache, '_npx/fake/node_modules', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: installed }));
  const replies = [
    { id: 1, result: { serverInfo: { name, version: reported } } },
    { id: 2, result: { tools: ['noodle_guide', 'price_noodle', 'run_noodle'].map(name => ({ name })) } },
    { id: 3, result: { structuredContent: { free: true, pricing: { safety: { ok: true },
      estimatedCost: { items: [] }, unpriced: [], deposit: { usd: '0' } }, price: { maxUsd: '0' } } } },
  ];
  if (fault === 'bad-tools') replies[1].result.tools.pop();
  if (fault === 'bad-price') replies[2].result.structuredContent.payment = {};
  if (fault === 'rpc-error') replies.push({ id: 4, error: { code: -32600 } });
  if (fault === 'bad-protocol') replies[0].jsonrpc = '1.0';
  writeFileSync(join(cwd, 'replies'), replies.map(r => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n'));
  writeFileSync(join(cwd, 'npx'), `#!/bin/bash
cat > requests
cat replies
exit ${fault === 'exit75' ? 75 : 0}
`, { mode: 0o755 });
  const result = spawnSync('bash', args, { cwd, encoding: 'utf8', timeout: 10000,
    env: { PATH: cwd + ':/usr/bin:/bin', HOME: cwd, npm_config_cache: env.npm_config_cache } });
  assert.ifError(result.error);
  const requests = readFileSync(join(cwd, 'requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(requests.map(r => r.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  assert.equal(requests[3].params.name, 'price_noodle');
  return result;
}

function fixture(t, issue, version = stable) {
  const tag = version.includes('-') ? 'next' : 'latest';
  const archive = `${registry}/-/${name}-${version}.tgz`;
  const starts = [], caches = [], warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  let attempt = 1;
  async function request(url, { method, headers }) {
    const problem = attempt === 1 || issue === 'forever' ? issue : '';
    if (typeof problem === 'number') return new Response(null, { status: problem });
    if (problem === 'timeout') throw new DOMException('deadline', 'TimeoutError');
    if (problem === 'malformed') return new Response('not JSON');
    if (url === registry + '/' + tag) return Response.json({ name, version: problem === 'tag' ? previous : version });
    if (url === registry && headers.accept?.startsWith('application/vnd.npm.install-v1+json')) {
      const selected = ['index', 'forever'].includes(problem) ? previous : problem === 'ahead' ? '1.0.0' : version;
      const row = { version, dist: { tarball: archive } };
      if (problem === 'missing-archive') delete row.dist;
      if (problem === 'wrong-archive') row.dist.tarball += '.wrong';
      return Response.json({ name, 'dist-tags': { [tag]: selected }, versions: problem === 'missing-version' ? {} : { [version]: row } });
    }
    if (url === archive && method === 'HEAD') return new Response(null, { status: problem === 'unavailable' ? 404 : 200 });
    throw new Error('Unexpected registry read ' + url);
  }
  function launch(bin, args, options) {
    assert.equal(bin, 'bash');
    assert.deepEqual(args.slice(1), [version, 'npx', '--yes', tag === 'latest' ? name : name + '@next']);
    const cache = options.env.npm_config_cache;
    assert.equal(options.env.npm_config_registry, 'https://registry.npmjs.org/');
    assert.equal(options.env.npm_config_ignore_scripts, 'true');
    assert.equal(options.env.npm_config_audit, 'false');
    assert.ok(cache.startsWith(options.cwd + '/'));
    assert.equal(existsSync(cache), false);
    assert.ok(!caches.includes(cache));
    caches.push(cache);
    starts.push(attempt);
    const reported = attempt > 1 || issue === 'false-success' ? version : issue === 'newer' ? '1.0.0' : previous;
    if (issue === 'false-success') return cli(options, args, reported, previous, issue);
    return cli(options, args, reported, issue === 'misreported' ? version : reported, issue);
  }
  async function wait(ms) { assert.equal(ms, 10000); attempt++; }
  return { starts, warnings, run: () => verifyInstall(version, { request, launch, wait }) };
}

test('the public install job uses the verified npx command without npm cache restoration', () => {
  const job = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8').split('  verify-install:')[1];
  assert.match(job, /package-manager-cache: false/);
  assert.match(job, /run: node \.github\/scripts\/verify-install\.mjs/);
});

test('the tag, install index and archive must agree before npx runs', linux, async t => {
  for (const issue of ['tag', 'index', 'missing-version', 'missing-archive', 'unavailable', 'timeout', 429, 503]) {
    const { run, starts, warnings } = fixture(t, issue);
    await run();
    assert.deepEqual(starts, [2], issue);
    assert.match(warnings[0], /tag endpoint|install-v1|HTTP (404|429|503)|deadline/);
  }
});

test('a stale healthy install retries cold using the same unpinned command, including @next', linux, async t => {
  for (const version of [stable, '0.28.0-rc.1']) {
    const { run, starts, warnings } = fixture(t, 'old-install', version);
    await run();
    assert.deepEqual(starts, [1, 2]);
    assert.match(warnings[0], /npx resolved .* to 0\.27\.1/);
  }
});

test('permanently stale install metadata has a finite retry budget', async t => {
  const { run, starts, warnings } = fixture(t, 'forever');
  await assert.rejects(run(), /did not converge.*install-v1/);
  assert.equal(warnings.length, 30);
  assert.deepEqual(starts, []);
});

test('newer installs, misreported versions and protocol or process failures stop immediately', linux, async t => {
  for (const issue of ['newer', 'misreported', 'false-success', 'bad-tools', 'bad-price', 'rpc-error', 'bad-protocol', 'exit75']) {
    const { run, starts, warnings } = fixture(t, issue);
    await assert.rejects(run(), /Unexpected npx|stdio verification failed/);
    assert.deepEqual(starts, [1], issue);
    assert.deepEqual(warnings, []);
  }
});

test('registry errors unrelated to propagation stop without running npx', async t => {
  for (const issue of [400, 401, 403, 'malformed', 'wrong-archive', 'ahead']) {
    const { run, starts, warnings } = fixture(t, issue);
    await assert.rejects(run(), /HTTP 40[013]|JSON|install-v1/);
    assert.deepEqual(starts, []);
    assert.deepEqual(warnings, []);
  }
});
