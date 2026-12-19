import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const check = fileURLToPath(new URL('../.github/scripts/check-release.mjs', import.meta.url));

// Exercise the real check against Git trees, including tags, deletions and a
// second change after a missed bump. No network or the caller's Git identity.
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'nanoodle-version-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const write = (path, data) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), JSON.stringify(data));
  };
  const pkg = { name: 'nanoodle-mcp', version: '0.9.0', dependencies: { example: '1.0.0' } };
  function commit() {
    write('package.json', pkg);
    write('package-lock.json', { version: pkg.version, packages: { '': { version: pkg.version, dependencies: pkg.dependencies } } });
    git('add', '-A');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q');
  write('src/old.mjs', 'old');
  const base = commit();
  git('tag', 'v' + pkg.version);
  function run(expected, baseSha = base) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [check], {
      cwd, env: { ...env, BASE_SHA: baseSha }, encoding: 'utf8',
    });
    assert.equal(status, expected ? 1 : 0, stdout + stderr);
    if (expected) assert.match(stderr, expected);
  }
  return { write, git, pkg, commit, run };
}

test('documentation, CI, tests and dev-only edits do not require an npm release', (t) => {
  const { write, pkg, commit, run } = fixture(t);
  for (const file of ['README.md', 'docs/x.md', 'tests/example.test.mjs', '.github/workflows/test.yml']) {
    write(file, 'content');
  }
  pkg.devDependencies = { example: '2.0.0' };
  pkg.scripts = { test: 'node --test' };
  commit();
  run();
});

test('a shipped change needs a bump even after a second docs-only commit', (t) => {
  const { write, pkg, commit, run } = fixture(t);
  write('bin/cli.mjs', 'new');
  const missed = commit();
  run(/without a version bump/);
  write('README.md', 'edited');
  commit();
  run(/without a version bump/, missed);
  pkg.version = '0.10.0';
  commit();
  run(null, missed);
});

test('removal of installed code and runtime dependency changes are guarded', (t) => {
  const { git, pkg, commit, run } = fixture(t);
  git('rm', '-q', 'src/old.mjs');
  commit();
  run(/without a version bump/);
  git('restore', '--source=v0.9.0', '--', 'src/old.mjs');
  pkg.dependencies.example = '2.0.0';
  commit();
  run(/without a version bump/);
});

test('release versions advance and cannot reuse an existing tag', (t) => {
  const { git, pkg, commit, run } = fixture(t);
  pkg.version = '0.8.1';
  commit();
  run(/version must increase/);
  git('tag', 'v0.9.1');
  pkg.version = '0.9.1';
  commit();
  run(/already exists/);
  pkg.version = '0.9.2-rc.1';
  const prerelease = commit();
  run();
  pkg.version = '0.9.2';
  commit();
  run(null, prerelease);
});

test('a release tag still in flight falls back to the PR base', (t) => {
  const { git, write, commit, run } = fixture(t);
  git('tag', '-d', 'v0.9.0');
  write('assets/example.png', 'changed');
  commit();
  run(/without a version bump/);
  run(/Expected the PR base/, 'not-a-revision');
});

test('the offline MCP bump updates the two npm files, registry and both identity files together', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'nanoodle-prepare-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  for (const file of ['scripts/prepare-release.mjs', 'scripts/build-identity.mjs',
    'package.json', 'package-lock.json', 'server.json', 'agent-card.json', 'agent-registration.json']) {
    copyFileSync(new URL('../' + file, import.meta.url), join(cwd, file));
  }
  const read = (path) => JSON.parse(readFileSync(join(cwd, path), 'utf8'));
  const run = (...args) => execFileSync(process.execPath, args, {
    cwd, env: { ...process.env, npm_config_cache: join(cwd, 'cache'), npm_config_offline: 'true' },
  });
  const original = read('package.json');
  run('scripts/prepare-release.mjs', 'patch');
  const prepared = read('package.json');
  assert.notEqual(prepared.version, original.version);
  assert.deepEqual(prepared.dependencies, original.dependencies);
  assert.equal(read('package-lock.json').version, prepared.version);
  assert.equal(read('package-lock.json').packages[''].version, prepared.version);
  assert.equal(read('server.json').version, prepared.version);
  assert.ok(read('server.json').packages.every((p) => p.version === prepared.version));
  run('scripts/build-identity.mjs', '--check');
});
