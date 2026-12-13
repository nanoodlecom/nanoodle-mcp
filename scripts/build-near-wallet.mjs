import { build } from "esbuild";
const { metafile } = await build({
  metafile: true,
  entryPoints: process.argv.includes("--site-only")
    ? { "near-site": "src/near-site-browser.mjs" }
    : { "near-wallet": "src/near-pay-browser.mjs", "near-site": "src/near-site-browser.mjs", "creator-site": "src/creator-site-browser.mjs" },
  // The SDK imports sharp only for server-side sprite decoding. Skip resolving
  // its native dependencies and verify the browser graph drops every import.
  external: ["node:*", "sharp"],
  bundle: true, platform: "browser", target: "es2022", format: "esm", minify: true, outdir: "assets",
  banner: { js: "/*! Nanoodle browser assets. Wallet dependency licenses: /near-wallet.LICENSE.txt */" },
});
for (const [path, output] of Object.entries(metafile.outputs)) {
  if (output.imports.some(i => i.external)) throw new Error(`Unexpected external import in ${path}`);
}
