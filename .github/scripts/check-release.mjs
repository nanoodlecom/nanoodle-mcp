// Run on the tested PR merge commit and again on main, before deployment.
// This check only reads Git and the manifests. It never tags or publishes.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { newer, versionParts } from './release-version.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const at = (ref) => JSON.parse(git('show', ref + ':package.json'));

// Ignore development scripts and descriptive metadata. Keep anything that
// changes installation, the CLI, exports, supported runtimes or dependencies.
function runtimeManifest(pkg) {
  const { description, keywords, author, contributors, homepage, bugs, repository,
    license, funding, devDependencies, scripts = {}, ...runtime } = pkg;
  const hooks = ['preinstall', 'install', 'postinstall', 'prepare'];
  return { ...runtime, hooks: hooks.map((name) => scripts[name]) };
}

function checkRelease(base, pkg) {
  if (!/^[0-9a-f]{40}$/.test(base) || base === '0'.repeat(40)) {
    throw new Error('Expected the PR base or previous main commit');
  }
  const previous = at(base);
  if (pkg.name !== 'nanoodle-mcp' || pkg.name !== previous.name) {
    throw new Error('Unexpected npm package identity');
  }
  const version = versionParts(pkg.version);
  const tag = 'v' + pkg.version;
  const tagged = git('tag', '--list', tag) === tag;
  if (pkg.version !== previous.version) {
    if (!newer(version, versionParts(previous.version))) throw new Error('The npm version must increase');
    if (tagged && git('rev-parse', 'refs/tags/' + tag + '^{commit}') !== git('rev-parse', 'HEAD')) {
      throw new Error(tag + ' already exists on another commit. Choose a new version.');
    }
    return 'Release ' + pkg.name + '@' + pkg.version;
  }

  // A docs-only follow-up must not deploy a previous unversioned change.
  // The tag can still be in flight while a release is being published.
  const ref = tagged ? 'refs/tags/' + tag : base;
  const files = git('diff', '--name-only', '--no-renames', '-z', ref, 'HEAD', '--',
    'src', 'bin', 'assets', 'server.json', '.npmignore', 'npm-shrinkwrap.json').split('\0');
  const changed = files.some((path) => path && !/\.md$/i.test(path));
  if (changed || !isDeepStrictEqual(runtimeManifest(at(ref)), runtimeManifest(pkg))) {
    throw new Error(pkg.name + '@' + pkg.version + ' has shipped changes without a version bump. ' +
      'Run node scripts/prepare-release.mjs patch or choose a larger release.');
  }
  return 'No shipped changes since ' + ref;
}

const pkg = read('package.json');
const outcome = checkRelease(process.env.BASE_SHA, pkg);
const lock = read('package-lock.json');
if (pkg.version !== lock.version || pkg.version !== lock.packages[''].version ||
    !isDeepStrictEqual(pkg.dependencies, lock.packages[''].dependencies)) {
  throw new Error('Sync the root version and dependencies in package-lock.json with package.json');
}
console.log(outcome);
