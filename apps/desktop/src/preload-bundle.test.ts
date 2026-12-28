import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Script } from "node:vm";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { desktopChannels } from "./ipc.js";

const bundler = fileURLToPath(new URL("../scripts/bundle-preload.mjs", import.meta.url));
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "sisyphus-preload-"));
  await promisify(execFile)(process.execPath, [bundler, directory]);
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("sandboxed preload bundle", () => {
  it("exposes the desktop API with only the modules that the sandbox offers", async () => {
    const exposeInMainWorld = vi.fn();
    const invoke = vi.fn(async () => "login-required");
    const sandboxRequire = (name: string) => {
      if (name !== "electron") throw new Error(`module not found: ${name}`);
      return { contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke } };
    };
    // Electron wraps the file in a function, so ES module syntax cannot load.
    const source = await readFile(join(directory, "preload.cjs"), "utf8");
    const run = new Script(`(function (require, module, exports) {${source}\n})`).runInThisContext();
    const module = { exports: {} };
    run(sandboxRequire, module, module.exports);

    expect(exposeInMainWorld).toHaveBeenCalledOnce();
    const [name, api] = exposeInMainWorld.mock.calls[0] ?? [];
    expect(name).toBe("sisyphusDesktop");
    await expect(api.getAuthenticationState()).resolves.toBe("login-required");
    expect(invoke).toHaveBeenCalledWith(desktopChannels.authenticationState);
  });

  it("is the file that the window loads", async () => {
    const main = await readFile(new URL("./main.ts", import.meta.url), "utf8");
    expect(main).toContain('new URL("./preload.cjs", import.meta.url)');
  });
});
