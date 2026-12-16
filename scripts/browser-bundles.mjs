// The browser bundles this repository commits under assets/, and how they are
// built from their sources. scripts/build-near-wallet.mjs builds them to disk;
// tests/browser-bundles.test.mjs builds them the same way in memory and
// compares, so a source change without a rebuild is caught.
export const ENTRY_POINTS = Object.freeze({
  "near-wallet": "src/near-pay-browser.mjs", "near-site": "src/near-site-browser.mjs", "creator-site": "src/creator-site-browser.mjs",
});
export const BUILD_OPTIONS = Object.freeze({
  // The SDK imports sharp only for server-side sprite decoding. Skip resolving
  // its native dependencies and verify the browser graph drops every import.
  external: ["node:*", "sharp"],
  bundle: true, platform: "browser", target: "es2022", format: "esm", minify: true, outdir: "assets",
  banner: { js: "/*! Nanoodle browser assets. Wallet dependency licenses: /near-wallet.LICENSE.txt */" },
});
