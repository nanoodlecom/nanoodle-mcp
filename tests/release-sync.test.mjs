import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkReleaseSync } from '../scripts/check-release-sync.mjs';

const version = '0.9.0', pin = '0.16.0';
const name = 'nanoodle-mcp', mcpName = 'io.github.nanoodlecom/nanoodle-mcp';
const registry = 'https://registry.modelcontextprotocol.io/v0.1/servers/' + encodeURIComponent(mcpName) + '/versions/';
const now = Date.parse('2026-12-19T18:00:00Z');

function fixture() {
  const pkg = { name, version, mcpName, dependencies: { nanoodle: pin } };
  const sdkLock = { version: pin, integrity: 'sha512-expected' };
  const sdk = { 'dist-tags': { latest: pin }, versions: { [pin]: { dist: { integrity: sdkLock.integrity } } } };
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
  return { run, errors, pkg, source, sdk, mcp, server, cli, responses };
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

test('a scheduled run warns only during the first 30 minutes of the affected manifest change', async () => {
  const { mcp, source, responses, run } = fixture();
  mcp['dist-tags'].latest = '0.8.0';
  source.version = '0.16.1';
  const setAge = (repo, minutes) => {
    const date = new Date(now - minutes * 60_000).toISOString();
    responses['https://api.github.com/repos/nanoodlecom/' + repo + '/commits?sha=main&path=package.json&per_page=1'] =
      [{ commit: { committer: { date } } }];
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
