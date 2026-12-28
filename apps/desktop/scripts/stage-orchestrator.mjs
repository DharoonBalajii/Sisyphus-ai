// Puts the `sisyphus` command into one folder that works without node_modules. The Electron app and
// the native macOS app both ship this folder.
//
//   node scripts/stage-orchestrator.mjs [DESTINATION]
import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const desktopDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repository = resolve(desktopDirectory, "..", "..");
const destination = resolve(process.argv[2] ?? resolve(desktopDirectory, "dist-orchestrator"));
// The folder is emptied first, so it must be one that only this script writes.
if (!["dist-orchestrator", "orchestrator"].includes(basename(destination))) {
  throw new Error("The destination folder must be called orchestrator or dist-orchestrator.");
}

await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await build({
  entryPoints: [resolve(repository, "apps", "orchestrator", "dist", "cli.js")],
  outfile: resolve(destination, "cli.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "bundle",
  // A bundled CommonJS package can still ask for one of Node's own modules.
  banner: { js: 'import { createRequire as sisyphusRequire } from "node:module"; const require = sisyphusRequire(import.meta.url);' },
  legalComments: "none",
  sourcemap: false,
});
await Promise.all([
  cp(resolve(repository, "skills"), resolve(destination, "skills"), { recursive: true }),
  // The skills come from other people. Their licenses travel with them.
  copyFile(resolve(repository, "THIRD_PARTY_NOTICES.md"), resolve(destination, "THIRD_PARTY_NOTICES.md")),
]);
