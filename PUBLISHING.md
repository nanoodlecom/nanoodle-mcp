# Publishing Nanoodle MCP

Merges to `main` run the offline suite, then build and install the npm tarball
in a clean directory. MCP npm releases depend on an exact Nanoodle engine version so
npm can install the correct media libraries for the caller's platform. Publish the
engine before preparing an MCP release that depends on it. The workflow
publishes through Trusted Publishing on version-changing main pushes or an
explicit main dispatch. It then registers that same npm version in the official
MCP Registry. Each publishing job skips an already registered version.

## Prepare a release

Include a new version in each PR that changes installed code, assets, runtime
dependencies or the Registry manifest. Docs, tests, CI and development tooling
alone can keep the current version. **Check npm release version** compares with
the PR base and current tag. Update the branch and choose a fresh version if
another release lands first.

1. For an SDK upgrade, wait for the [tested SDK release](https://github.com/nanoodlecom/nanoodle-js/actions/workflows/test.yml).
   Run `npm install --save-exact nanoodle@<version>`. The release guard checks
   the exact npm pin, archive URL and integrity in the lockfile.
2. Run `node scripts/prepare-release.mjs patch`. Use `minor`, `major` or an
   exact release version as appropriate. This command works offline, updates
   the two npm files and `server.json`, and regenerates the two identity files.
   It leaves commits, tags and publishing to the usual review and CI process.
3. Review and commit all five files. Run `npm ci`, `npm test` and
   `npm run simulate:market`. CI installs the packed archive outside the
   checkout and checks stdio startup and tool discovery without arguments.
4. Merge the tested bump. Follow the [deployment](https://github.com/nanoodlecom/nanoodle-mcp/actions/workflows/deploy.yml)
   and the subsequent [publication run](https://github.com/nanoodlecom/nanoodle-mcp/actions/workflows/test.yml).
   An empty-cache npx check verifies the public install after npm accepts it.
   Prereleases use the next tag.

## Check for drift

Run `node scripts/check-release-sync.mjs` on current main after a release.
It checks both npm tags, the SDK pin and integrity, the official Registry
entry and all three hosted versions. The [public availability workflow](https://github.com/nanoodlecom/nanoodle-mcp/actions/workflows/public-check.yml)
also checks between releases. Scheduled checks show a warning for discrepancies
during the first 30 minutes after the affected package manifest changes. Later
discrepancies fail the check. Manual checks are strict immediately.

After registration, the publisher runs `node scripts/check-release-sync.mjs --registration`
against the tested MCP revision. It checks the published SDK dependency and
the pinned archive's name, version, URL and integrity. A later stable SDK
can reach main or npm during registration. This job lists that change under
`sdkUpdates` and emits a warning. An older or missing tag, a different
published pin, and mismatched archives, Registry entries or hosted versions
still fail immediately. The scheduled check keeps tracking the latest SDK.

- If npm serves an old version, inspect the main test run and release jobs.
  An accepted archive may take several minutes to appear. Rerun the failed
  jobs on the same commit. The publisher verifies an existing archive before
  skipping it and refuses different bytes.
- If the published SDK has moved ahead of the MCP pin, update the exact pin,
  prepare a new MCP release and rerun compatibility tests.
- If the hosted versions differ, check activation of the tested main revision.
  If only registration failed, retry registration as described below.

The npm package carries the server (`src/`, `bin/`) and assets. Run the
simulations, testnet scripts, chain checker and Agent Market worker CLI from a
clone.

## Set up publishing

In the existing npm package settings, add the GitHub Trusted Publisher for
`nanoodlecom/nanoodle-mcp`, workflow `test.yml`, and environment `npm`. Enable
direct `npm publish`. The GitHub `npm` environment accepts the `main` branch.

The main push runs the tests and packs the npm distribution. After the hosted
deployment activates that revision, the deploy workflow dispatches the
`test` workflow on `main` to publish the release version.

If npm succeeded and Registry publishing needs a retry, rerun the failed jobs
or dispatch `publish-mcp-registry` on `main` with the already published version.
To verify the exact npm version independently, run
`node scripts/assert-npm-version.mjs`.

A manual local publish (dry run by default) wraps the same preflight plus the
`mcp-publisher` steps in one command: `npm run publish:registry` — see
[docs/agent-identity.md](docs/agent-identity.md) for the full identity/refresh
picture, including the A2A agent card and ERC-8004 registration generated from
`server.json`.

## 2. Optional later: the `com.nanoodle/*` namespace

`io.github.nanoodlecom/nanoodle-mcp` works today with plain GitHub auth. If we
ever want the vanity namespace `com.nanoodle/mcp`, that requires domain
verification of nanoodle.com (`mcp-publisher login dns` or `login http` — DNS
TXT record or a well-known HTTP challenge). Not a launch blocker; the GitHub
namespace can stay forever.

## 3. Claude Code plugin — nothing to publish

The plugin marketplace is just this repo (`.claude-plugin/marketplace.json`).
It goes live the moment the repo is public:

```
/plugin marketplace add nanoodlecom/nanoodle-mcp
/plugin install nanoodle@nanoodle
```

Bump `version` in `.claude-plugin/plugin.json` and
`.claude-plugin/marketplace.json` when the plugin's behavior changes — users
only receive plugin updates when that version string changes.
