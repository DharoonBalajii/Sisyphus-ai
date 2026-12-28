# Sisyphus for Mac

The native macOS app. It is written in Swift and SwiftUI and runs on macOS 14 or newer.

```sh
pnpm install
pnpm macos:build          # builds apps/macos/build/Sisyphus for Mac.app
pnpm macos:test
```

It needs the Xcode command line tools, not Xcode itself. `node apps/macos/scripts/build-app.mjs --zip` also
packs the app into a zip file.

## How it works

The app contains the `sisyphus` command and the skill library. It starts `sisyphus run --events` with your
Node.js and reads one JSON object per line. The schema of these lines is `LocalRunMessageSchema` in
`packages/ui/src/contracts.ts`; the Electron app reads the same ones.

- `SisyphusCore` starts the command, reads its progress and remembers runs. It works without a window, and the
  tests cover it.
- `SisyphusViews` has the windows.
- `Sisyphus` puts both into an app.

An app opened from Finder does not get the `PATH` of your terminal. Sisyphus therefore asks your login shell
for its environment, which is also how your `SISYPHUS_AGENT_*` settings reach it.

Closing the app closes the input of the command. The command then stops its agents and removes its temporary
folder, even if the app has crashed.

Runs are kept in `~/Library/Application Support/Sisyphus for Mac/runs.json`.

## Give it to someone else

Without a certificate the app is signed for your own Mac only. Set `SISYPHUS_SIGNING_IDENTITY` to a "Developer ID
Application" certificate to sign it for others. Apple also has to notarize it, which this script does not do.
