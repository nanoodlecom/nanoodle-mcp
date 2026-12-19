# Publishing Nanoodle MCP

Merges to `main` run the offline suite, then build and install the npm tarball
in a clean directory. MCP npm releases depend on an exact Nanoodle engine version so
npm can install the correct media libraries for the caller's platform. Publish the
engine before preparing an MCP release that depends on it. The workflow
publishes through Trusted Publishing on version-changing main pushes or an
explicit main dispatch. It then registers that same npm version in the official
MCP Registry. Each publishing job skips an already registered version.

## Prepare a release

1. Check that the desired SDK version is on npm with `npm view nanoodle@<version> dist.integrity`.
   If the hosted server has used a GitHub archive, replace it with the published
   SDK using `npm install --save-exact nanoodle@<version>`.
2. Bump the version in `package.json`, `server.json`, and the npm package entry in
   `server.json`. Run `npm install --package-lock-only` and `npm run build:identity`.
3. Run `npm ci`, `npm test` and `npm run simulate:market`. Include the lockfile
   and both generated identity files in the release PR.
4. Merge the tested version change and follow the deployment and publication
   jobs below. In an empty directory, check that `npx -y nanoodle-mcp --version`
   reports the new release and `npm view nanoodle-mcp dependencies.nanoodle`
   reports the expected SDK version.

The Registry reads the exact npm version and uses its `mcpName` to verify that
the package belongs to `io.github.nanoodlecom/nanoodle-mcp`. The workflow verifies
npm before submitting the Registry entry.

**Offline — `npm test`.** `tests/manifest-versions.test.mjs` fails when the
three version fields disagree, or when `package-lock.json` still records the old
version or the old dependency set. Run `npm install` after the bump so the
lockfile follows.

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
