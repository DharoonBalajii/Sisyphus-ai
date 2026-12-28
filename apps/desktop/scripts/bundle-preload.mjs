import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const desktopDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Electron runs a sandboxed preload as one CommonJS script. It cannot load ES
// modules, and `require` finds only Electron's own modules there.
await build({
  entryPoints: [resolve(desktopDirectory, "src", "preload.ts")],
  outfile: resolve(process.argv[2] ?? resolve(desktopDirectory, "dist-electron"), "preload.cjs"),
  bundle: true,
  external: ["electron"],
  platform: "browser",
  format: "cjs",
  target: "chrome138",
  legalComments: "none",
  sourcemap: false,
});
