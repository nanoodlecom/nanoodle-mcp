// Check the public command from a new directory and npm cache on every launch.
import { spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { newer, versionParts } from './release-version.mjs';

const name = 'nanoodle-mcp';
const origin = 'https://registry.npmjs.org/';
const registry = origin + name;
const check = fileURLToPath(new URL('./check-stdio.sh', import.meta.url));
const accept = 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*';
const transient = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

// The tag endpoint, npm's install metadata and the archive propagate separately.
async function pending(version, tag, request) {
  const archive = `${registry}/-/${name}-${version}.tgz`;
  async function read(url, method = 'GET', headers = {}) {
    const res = await request(url, { method, headers: { 'cache-control': 'no-cache', ...headers },
      redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw Object.assign(new Error(`${url} returned HTTP ${res.status}`), { status: res.status });
    return method === 'GET' ? res.json() : null;
  }
  try {
    const info = await read(registry + '/' + tag);
    const index = await read(registry, 'GET', { accept });
    if (info.name !== name || index.name !== name) throw new Error('Unexpected npm package identity');
    let skew;
    for (const [source, value] of [['tag endpoint', info.version], ['install-v1', index['dist-tags']?.[tag]]]) {
      if (value === version) continue;
      skew = `${source} has ${tag}=${value ?? 'missing'}, expected ${version}`;
      if (value && !newer(versionParts(version), versionParts(value))) throw new Error(skew);
    }
    if (skew) return skew;
    const row = index.versions?.[version];
    if (!row?.dist?.tarball) return `install-v1 has no archive for ${version}`;
    if (row.version !== version || row.dist.tarball !== archive || (row.name != null && row.name !== name)) {
      throw new Error('Unexpected install-v1 version or tarball');
    }
    await read(archive, 'HEAD');
  } catch (error) {
    if (error.status === 404 || error.status === 429 || (error.status >= 500 && error.status < 600) ||
        error.name === 'TimeoutError' || transient.has(error.cause?.code)) return error.message;
    throw error;
  }
}

function start(version, spec, launch) {
  const cwd = mkdtempSync(join(tmpdir(), 'verify-npx-'));
  const cache = join(cwd, 'cache');
  try {
    const { status, stdout, error } = launch('bash', [check, version, 'npx', '--yes', spec], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, npm_config_cache: cache, npm_config_registry: origin,
        npm_config_ignore_scripts: 'true', npm_config_audit: 'false' },
    });
    if (error) throw error;
    // Only check-stdio's version mismatch can be retried. Require evidence
    // that npx installed that older release and the CLI reported it correctly.
    if (status !== 0 && status !== 75) throw new Error(`${spec} startup or stdio verification failed`);
    const actual = status === 0 ? version : stdout.trim();
    const files = globSync(join(cache, '_npx/*/node_modules', name, 'package.json'));
    const pkg = files.length === 1 && JSON.parse(readFileSync(files[0], 'utf8'));
    if (pkg?.name !== name || pkg.version !== actual) {
      throw new Error(`Unexpected npx install. MCP reported ${actual} but the cache has ${pkg?.version ?? 'no unique version'}`);
    }
    if (status === 0) { console.log(stdout.trim()); return; }
    if (!newer(versionParts(version), versionParts(actual))) throw new Error(`Unexpected npx version ${actual}, expected ${version}`);
    return `npx resolved ${spec} to ${actual}, expected ${version}`;
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

export async function verifyInstall(version, { request = fetch, launch = spawnSync, wait = sleep } = {}) {
  versionParts(version);
  const tag = version.includes('-') ? 'next' : 'latest';
  const spec = tag === 'latest' ? name : name + '@next';
  // Reserve time for the final three reads and 180s startup in the 12-minute job.
  const deadline = performance.now() + 300_000;
  for (let attempt = 1; ; attempt++) {
    const reason = await pending(version, tag, request) ?? start(version, spec, launch);
    if (!reason) return;
    if (attempt >= 31 || performance.now() >= deadline) throw new Error(`npm ${spec} did not converge. ${reason}`);
    console.warn(`npm check ${attempt}: ${reason}. Retrying in 10s.`);
    await wait(10_000);
  }
}

if (import.meta.main) await verifyInstall(process.env.VERSION);
