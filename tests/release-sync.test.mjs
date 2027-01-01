import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkReleaseSync } from '../scripts/check-release-sync.mjs';

const version = '0.9.0', pin = '0.16.0';
const name = 'nanoodle-mcp', mcpName = 'io.github.nanoodlecom/nanoodle-mcp';
const registry = 'https://registry.modelcontextprotocol.io/v0.1/servers/' + encodeURIComponent(mcpName) + '/versions/';
const now = Date.parse('2026-12-19T18:00:00Z');
const historyUrl = repo => 'https://api.github.com/repos/nanoodlecom/' + repo +
  '/commits?sha=main&path=package.json&per_page=1';

function fixture() {
  const pkg = { name, version, mcpName, dependencies: { nanoodle: pin } };
  const sdkLock = { version: pin, integrity: 'sha512-expected',
    resolved: 'https://registry.npmjs.org/nanoodle/-/nanoodle-' + pin + '.tgz' };
  const sdk = { 'dist-tags': { latest: pin }, versions: { [pin]: {
    name: 'nanoodle', version: pin, dist: { integrity: sdkLock.integrity, tarball: sdkLock.resolved },
  } } };
  const source = { name: 'nanoodle', version: pin };
  const mcp = { 'dist-tags': { latest: version }, versions: { [version]: structuredClone(pkg) } };
  const cli = {
    version, identifier: name, registryType: 'npm', transport: { type: 'stdio' },
    packageArguments: [{ name: '--graphs' }],
    environmentVariables: [{ name: 'NANOGPT_API_KEY', isSecret: true }],
  };
  const server = { name: mcpName, version, packages: [cli] };
  const responses = {
    'https://raw.githubusercontent.com/nanoodlecom/nanoodle-js/main/package.json': source,
    'https://registry.npmjs.org/nanoodle': sdk,
    'https://registry.npmjs.org/nanoodle-mcp': mcp,
    [registry + 'latest']: { server },
    'https://mcp.nanoodle.com/version': { name, version },
    'https://nano.nanoodle.com/version': { name, version },
    'https://near.nanoodle.com/version': { name, version },
  };
  async function get(url) {
    if (!Object.hasOwn(responses, url)) throw new Error('Unavailable ' + url);
    return responses[url];
  }
  const run = (options) => checkReleaseSync({ pkg, sdkLock, get, now, ...options });
  const errors = async () => (await run()).errors.map((issue) => issue.label);
  return { run, errors, pkg, source, sdk, sdkLock, mcp, server, cli, responses };
}

test('published releases, exact SDK and all three hosted versions agree', async () => {
  const { run } = fixture();
  const result = await run({ allowRollout: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rollingOut, []);
  assert.deepEqual(result.hosted, [version, version, version]);
});

test('an old default install fails even when both exact versions exist', async () => {
  const { sdk, mcp, errors } = fixture();
  sdk['dist-tags'].latest = '0.15.2';
  mcp['dist-tags'].latest = '0.8.0';
  const labels = await errors();
  assert.ok(labels.includes('nanoodle@latest'));
  assert.ok(labels.includes('nanoodle-mcp@latest'));
});

test('catches a skipped SDK publish, outdated MCP pin and wrong SDK archive', async () => {
  const { source, sdk, mcp, errors } = fixture();
  source.version = '0.16.1';
  assert.deepEqual(await errors(), ['nanoodle@latest']);
  sdk['dist-tags'].latest = source.version;
  assert.deepEqual(await errors(), ['MCP dependency on the stable SDK']);
  source.version = sdk['dist-tags'].latest = pin;
  sdk.versions[pin].dist.integrity = 'different';
  mcp.versions[version].dependencies.nanoodle = 'https://example.invalid/engine.tgz';
  assert.deepEqual(await errors(), ['SDK archive', 'Published SDK dependency']);
});

test('a stale Registry entry, missing CLI, required startup arguments and a lagging host fail', async () => {
  const { server, cli, responses, errors } = fixture();
  server.version = cli.version = '0.8.0';
  cli.packageArguments[0].isRequired = true;
  cli.environmentVariables[0].isRequired = true;
  responses['https://near.nanoodle.com/version'].version = '0.8.0';
  assert.deepEqual(await errors(), [
    'MCP Registry version', 'MCP Registry npm version', 'Optional --graphs',
    'Optional secret API key', 'near.nanoodle.com version',
  ]);
  server.packages = [];
  assert.ok((await errors()).includes('MCP Registry transport'));
});

test('unreachable registries never count as synchronized', async () => {
  const { responses, run } = fixture();
  delete responses[registry + 'latest'];
  await assert.rejects(run({ allowRollout: true }), /Unavailable/);
});

test('only scheduled manifest history requests carry the read-only token and redirects are disabled', async t => {
  const { run, source, mcp, responses } = fixture();
  source.version = '0.16.1';
  mcp['dist-tags'].latest = '0.8.0';
  const history = ['nanoodle-js', 'nanoodle-mcp'].map(historyUrl);
  const historyToken = 'synthetic-history-token';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    if (history.includes(url)) return Response.json([{ commit: { committer: { date: new Date(now).toISOString() } } }]);
    return Response.json(responses[url]);
  });
  for (const mode of [{}, { registration: true }, { allowRollout: true }]) {
    const report = await run({ ...mode, get: undefined, historyToken });
    const authorized = mode.allowRollout ? history : [];
    assert.equal(report.rollingOut.length > 0, Boolean(mode.allowRollout));
    assert.equal(report.errors.length > 0, !mode.allowRollout);
    assert.ok(!JSON.stringify(report).includes(historyToken));
    assert.deepEqual(requests.map(r => r.url).sort(), [...Object.keys(responses), ...authorized].sort());
    for (const { url, init } of requests) {
      assert.equal(init.redirect, 'error');
      assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
        'cache-control': 'no-cache',
        ...(authorized.includes(url) && { authorization: 'Bearer ' + historyToken }),
      });
    }
    requests.length = 0;
  }
});

test('unavailable GitHub history fails the check without exposing credentials', async t => {
  const { run, source, responses } = fixture();
  source.version = '0.16.1';
  const history = historyUrl('nanoodle-js');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url !== history) return Response.json(responses[url]);
    const auth = new Headers(init.headers).get('authorization');
    if (auth === 'Bearer synthetic-denied') return new Response(auth, { status: 403 });
    if (auth === 'Bearer synthetic-redirect') return Response.redirect('https://example.invalid/');
    if (auth === 'Bearer synthetic-json') return new Response(auth);
    throw new Error('Invalid header ' + auth);
  });
  await Promise.all([
    ['synthetic-denied', 'HTTP 403'],
    ['synthetic-redirect', 'HTTP 302'],
    ['synthetic-json', 'history unavailable'],
    ['synthetic-invalid', 'history unavailable'],
  ].map(([historyToken, reason]) => assert.rejects(
    run({ allowRollout: true, get: undefined, historyToken }),
    { message: 'Could not check ' + history + ' (' + reason + ')' },
  )));
});

test('missing or malformed commit dates cannot grant a grace period', async () => {
  const { run, source, responses } = fixture();
  source.version = '0.16.1';
  for (const changes of [[], [{ commit: { committer: { date: 'invalid' } } }]]) {
    responses[historyUrl('nanoodle-js')] = changes;
    await assert.rejects(run({ allowRollout: true }), /Missing or invalid manifest commit date for nanoodle-js/);
  }
});

test('a scheduled run warns only during the first 30 minutes of the affected manifest change', async () => {
  const { mcp, source, responses, run } = fixture();
  mcp['dist-tags'].latest = '0.8.0';
  source.version = '0.16.1';
  const setAge = (repo, minutes) => {
    const date = new Date(now - minutes * 60_000).toISOString();
    responses[historyUrl(repo)] = [{ commit: { committer: { date } } }];
  };
  setAge('nanoodle-mcp', 29);
  setAge('nanoodle-js', 30);
  const scheduled = await run({ allowRollout: true });
  assert.ok(scheduled.rollingOut.some((issue) => issue.label === 'nanoodle-mcp@latest'));
  assert.deepEqual(scheduled.errors.map((issue) => issue.label), ['nanoodle@latest']);
  const strict = await run();
  assert.deepEqual(strict.rollingOut, []);
  assert.ok(strict.errors.some((issue) => issue.label === 'nanoodle-mcp@latest'));
  setAge('nanoodle-mcp', 30);
  assert.deepEqual((await run({ allowRollout: true })).rollingOut, []);
  setAge('nanoodle-mcp', -1);
  assert.deepEqual((await run({ allowRollout: true })).rollingOut, []);
});

test('a deliberate prerelease follows next and checks its own registration', async () => {
  const { run, pkg, mcp, source, sdk, server, cli, responses } = fixture();
  pkg.version = mcp['dist-tags'].next = server.version = cli.version = '0.9.1-rc.1';
  mcp.versions[pkg.version] = structuredClone(pkg);
  source.version = sdk['dist-tags'].next = '0.17.0-rc.1';
  responses[registry + pkg.version] = { server };
  delete responses[registry + 'latest'];
  for (const host of ['near', 'nano', 'mcp']) responses['https://' + host + '.nanoodle.com/version'].version = pkg.version;
  assert.deepEqual((await run()).errors, []);
});

test('registration verifies the published pin while the next SDK is being built or has just shipped', async () => {
  const { run, source, sdk, responses } = fixture();
  source.version = '0.17.0';
  responses[historyUrl('nanoodle-js')] =
    [{ commit: { committer: { date: new Date(now - 31 * 60_000).toISOString() } } }];
  for (const published of [false, true]) {
    if (published) {
      sdk['dist-tags'].latest = source.version;
      sdk.versions[source.version] = { name: 'nanoodle', version: source.version };
    }
    const label = published ? 'MCP dependency on the stable SDK' : 'nanoodle@latest';
    const registration = await run({ registration: true });
    assert.deepEqual(registration.errors, []);
    assert.deepEqual(registration.sdkUpdates.map(x => x.label), [label]);
    for (const options of [{}, { allowRollout: true }]) {
      assert.deepEqual((await run(options)).errors.map(x => x.label), [label]);
    }
  }
});

test('an SDK update cannot hide a wrong published dependency, archive, lock, host or Registry entry', async () => {
  const { run, source, sdk, sdkLock, mcp, server, responses } = fixture();
  source.version = '0.17.0';
  mcp.versions[version].dependencies.nanoodle = source.version;
  sdkLock.version = '0.15.0';
  const archive = sdk.versions[pin];
  archive.name = 'unrelated';
  archive.version = source.version;
  archive.dist.tarball = 'https://example.invalid/other.tgz';
  archive.dist.integrity = 'wrong';
  server.version = '0.8.0';
  responses['https://near.nanoodle.com/version'].version = '0.8.0';
  const result = await run({ registration: true });
  assert.deepEqual(result.errors.map(x => x.label).sort(), [
    'Pinned SDK name', 'Pinned SDK version', 'SDK archive URL', 'SDK lockfile', 'SDK archive',
    'Published SDK dependency', 'MCP Registry version', 'near.nanoodle.com version',
  ].sort());
  assert.deepEqual(result.rollingOut, []);
});

test('a later published SDK cannot substitute for an absent pinned archive', async () => {
  const { source, sdk, run } = fixture();
  source.version = sdk['dist-tags'].latest = '0.100.0';
  sdk.versions[source.version] = { ...sdk.versions[pin], version: source.version };
  delete sdk.versions[pin];
  const { errors, sdkUpdates } = await run({ registration: true });
  assert.deepEqual(sdkUpdates.map(x => x.label), ['MCP dependency on the stable SDK']);
  assert.ok(errors.some(x => x.label === 'SDK archive'));
});

test('registration refuses missing, malformed or regressing SDK tags and unverified advances', async () => {
  const { run, source, sdk } = fixture();
  for (const [main, latest] of [['0.17.0', undefined], ['0.17.0', '0.9.0'], ['0.17.0', '0.16.bad'],
    ['0.17.0', '0.17.0'], ['0.15.0', pin], ['0.16.00', pin], ['0.17.0-rc.1', pin]]) {
    source.version = main;
    sdk['dist-tags'].latest = latest;
    assert.ok((await run({ registration: true })).errors.length, main + '/' + latest);
  }
  await assert.rejects(run({ registration: true, allowRollout: true }), /registration/i);
});

test('only the Registry verification job selects registration mode', () => {
  const workflow = name => readFileSync(new URL('../.github/workflows/' + name, import.meta.url), 'utf8');
  assert.match(workflow('publish-mcp-registry.yml'), /node scripts\/check-release-sync\.mjs --registration /);
  assert.match(workflow('public-check.yml'), /node scripts\/check-release-sync\.mjs \|/);
  assert.doesNotMatch(workflow('public-check.yml'), /--registration/);
});

test('only the scheduled comparison step receives the workflow read token', () => {
  const workflow = readFileSync(new URL('../.github/workflows/public-check.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^permissions:\n  contents: read\n\n/m);
  assert.equal(workflow.match(/github\.token/g)?.length, 1);
  const step = workflow.split('\n      - ').find(s => s.includes('run: node scripts/check-release-sync.mjs'));
  assert.ok(step.includes("\n        env:\n          RELEASE_HISTORY_TOKEN: ${{ github.event_name == 'schedule' && github.token || '' }}\n"));
});
