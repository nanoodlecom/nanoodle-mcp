import { build } from "esbuild";
import { ENTRY_POINTS, BUILD_OPTIONS } from "./browser-bundles.mjs";

const { metafile } = await build({
  ...BUILD_OPTIONS,
  metafile: true,
  entryPoints: process.argv.includes("--site-only") ? { "near-site": ENTRY_POINTS["near-site"] } : ENTRY_POINTS,
});
for (const [path, output] of Object.entries(metafile.outputs)) {
  if (output.imports.some(i => i.external)) throw new Error(`Unexpected external import in ${path}`);
}
