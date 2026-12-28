// Builds the native macOS app into "apps/macos/build/Sisyphus for Mac.app". It needs only the command
// line tools of Xcode, not Xcode itself.
//
//   node apps/macos/scripts/build-app.mjs [--zip]
//
// SISYPHUS_SIGNING_IDENTITY names a "Developer ID Application" certificate. Without one the app is
// signed for this Mac only, and other Macs warn when they open it.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("The native app can only be built on a Mac.");

const directory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repository = resolve(directory, "..", "..");
// The Electron app is called Sisyphus.app. Both fit into the Applications folder.
const app = join(directory, "build", "Sisyphus for Mac.app");
const contents = join(app, "Contents");
const run = (command, ...args) => execFileSync(command, args, { cwd: directory, stdio: "inherit" });
const read = (command, ...args) => execFileSync(command, args, { cwd: directory, encoding: "utf8" }).trim();

run("swift", "build", "--configuration", "release", "--product", "Sisyphus");
const binaries = read("swift", "build", "--configuration", "release", "--show-bin-path");

rmSync(app, { recursive: true, force: true });
mkdirSync(join(contents, "MacOS"), { recursive: true });
mkdirSync(join(contents, "Resources"), { recursive: true });
copyFileSync(join(binaries, "Sisyphus"), join(contents, "MacOS", "Sisyphus"));
run(process.execPath, join(repository, "apps", "desktop", "scripts", "stage-orchestrator.mjs"), join(contents, "Resources", "orchestrator"));

const icons = join(mkdtempSync(join(tmpdir(), "sisyphus-icon-")), "Sisyphus.iconset");
mkdirSync(icons);
const picture = join(repository, "apps", "desktop", "build", "icon.png");
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
    execFileSync("sips", ["-Z", String(size * scale), picture, "--out", join(icons, name)], { stdio: "ignore" });
  }
}
run("iconutil", "--convert", "icns", icons, "--output", join(contents, "Resources", "Sisyphus.icns"));
rmSync(dirname(icons), { recursive: true, force: true });

const { version } = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
writeFileSync(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>Sisyphus</string>
  <key>CFBundleIconFile</key><string>Sisyphus</string>
  <key>CFBundleIdentifier</key><string>dev.sisyphus.mac</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Sisyphus</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`);

const identity = process.env.SISYPHUS_SIGNING_IDENTITY ?? "-";
run("codesign", "--force", "--sign", identity, ...(identity === "-" ? [] : ["--options", "runtime", "--timestamp"]), app);
run("codesign", "--verify", "--strict", app);
if (process.argv.includes("--zip")) {
  run("ditto", "-c", "-k", "--keepParent", app, join(directory, "build", `Sisyphus-${version}-native-${process.arch}.zip`));
}
process.stdout.write(`Built ${app}\n`);
