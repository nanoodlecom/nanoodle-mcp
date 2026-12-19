#!/usr/bin/env node
// Prepare the checked-in release files only. The tested main workflow publishes.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { buildIdentity } from './build-identity.mjs';

const root = new URL('../', import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const [release, ...extra] = process.argv.slice(2);
if (!/^(?:patch|minor|major|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.test(release) || extra.length) {
  throw new Error('Usage: node scripts/prepare-release.mjs patch|minor|major|VERSION');
}
const server = read('server.json');
const pkg = read('package.json');
const lock = read('package-lock.json');
if (pkg.name !== 'nanoodle-mcp' || server.name !== pkg.mcpName ||
    !server.packages.some((entry) => entry.registryType === 'npm' && entry.identifier === pkg.name) ||
    [lock.version, lock.packages[''].version, server.version, ...server.packages.map((p) => p.version)]
      .some((version) => version !== pkg.version)) {
  throw new Error('Start from consistent package, lock and registry versions. See PUBLISHING.md.');
}

// Let npm handle semver, including graduation from a prerelease. No hooks, Git
// writes, registry calls or network resolution of the existing dependency tree.
execFileSync('npm', ['version', release, '--offline', '--no-git-tag-version', '--ignore-scripts'], {
  cwd: root, stdio: 'inherit',
});
server.version = read('package.json').version;
for (const entry of server.packages) entry.version = server.version;
for (const [path, doc] of Object.entries({ 'server.json': server, ...buildIdentity(server) })) {
  writeFileSync(new URL(path, root), JSON.stringify(doc, null, 2) + '\n');
}
console.log('Prepared nanoodle-mcp@' + server.version + '. Review the diff and run npm test.');
