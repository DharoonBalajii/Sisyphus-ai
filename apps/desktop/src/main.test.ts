import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { LocalChallengeNonceSchema, signLocalChallenge } from "@sisyphus/local-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { desktopChannels } from "./ipc.js";

type Handler = (event: unknown, ...values: unknown[]) => unknown;

const rendererUrl = "http://127.0.0.1:4173/";
const electron = vi.hoisted(() => ({
  ownsInstanceLock: true,
  quit: vi.fn(),
  ready: Promise.resolve(),
  window: { focus: vi.fn(), isMinimized: () => true, restore: vi.fn(), show: vi.fn() },
  appHandlers: new Map<string, (event?: { preventDefault: () => void }) => void>(),
  awake: new Set<number>(),
  dialogAnswer: 1,
  dialogs: vi.fn(),
  run: { busy: false, start: vi.fn(async () => undefined), stop: vi.fn(), end: () => undefined as void, ended: Promise.resolve() },
  fork: vi.fn(),
  ipcHandlers: new Map<string, (event: unknown, ...values: unknown[]) => unknown>(),
  log: [] as string[],
  navigation: new Map<string, (event: { preventDefault: () => void }, url: string) => void>(),
  userData: "",
  webContents: { mainFrame: { url: "" } } as Record<string, unknown>,
}));

vi.mock("./local-runs.js", () => ({
  LocalRuns: class {
    get busy() { return electron.run.busy; }
    start = electron.run.start;
    stop = electron.run.stop;
    resume = electron.run.start;
    ended = () => electron.run.ended;
    view = async () => ({ project: null, settings: {}, run: null, earlier: [] });
  },
}));

vi.mock("electron", () => ({
  dialog: {
    showMessageBoxSync: () => {
      electron.dialogs();
      return electron.dialogAnswer;
    },
  },
  powerSaveBlocker: {
    start: () => { electron.awake.add(1); return 1; },
    stop: (id: number) => electron.awake.delete(id),
  },
  app: {
    getPath: () => electron.userData,
    isPackaged: false,
    on: (name: string, handler: () => void) => electron.appHandlers.set(name, handler),
    quit: electron.quit,
    requestSingleInstanceLock: () => electron.ownsInstanceLock,
    whenReady: () => electron.ready,
  },
  BrowserWindow: class {
    static getAllWindows = () => [];
    webContents = Object.assign(electron.webContents, {
      on: (name: string, handler: never) => electron.navigation.set(name, handler),
      setWindowOpenHandler: () => undefined,
    });
    constructor() {
      electron.log.push("window");
    }
    focus = electron.window.focus;
    isMinimized = electron.window.isMinimized;
    loadURL = async () => undefined;
    on = () => undefined;
    once = () => undefined;
    restore = electron.window.restore;
    show = electron.window.show;
  },
  ipcMain: {
    handle: (channel: string, handler: Handler) => electron.ipcHandlers.set(channel, handler),
  },
  safeStorage: {
    decryptString: (value: Buffer) => value.toString("utf8"),
    encryptString: (value: string) => Buffer.from(value, "utf8"),
    getSelectedStorageBackend: () => "keychain",
    isEncryptionAvailable: () => true,
  },
  session: { defaultSession: { setPermissionRequestHandler: () => undefined } },
  utilityProcess: { fork: electron.fork },
}));

class FakeWorker extends EventEmitter {
  kill = vi.fn();
}

let started: Promise<unknown>;

beforeEach(async () => {
  electron.userData = await mkdtemp(join(tmpdir(), "sisyphus-desktop-"));
  electron.log.length = 0;
  electron.webContents.mainFrame = { url: rendererUrl };
  const entrypoint = join(electron.userData, "worker.js");
  await writeFile(entrypoint, "");
  vi.stubEnv("SISYPHUS_WORKER_ENTRYPOINT", entrypoint);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
  electron.fork.mockImplementation(() => {
    electron.log.push("worker");
    return new FakeWorker();
  });
  electron.ownsInstanceLock = true;
  electron.run.busy = false;
  electron.run.ended = new Promise((resolve) => {
    electron.run.end = () => { electron.run.busy = false; resolve(); };
  });
  electron.appHandlers.clear();
  vi.resetModules();
});

async function launch(): Promise<void> {
  // Like the real Electron, which is not ready before the main file has loaded.
  let becomeReady = (): void => undefined;
  electron.ready = new Promise((resolve) => { becomeReady = resolve; });
  started = import("./main.js");
  await started;
  becomeReady();
  await vi.waitFor(() => expect(electron.fork).toHaveBeenCalledOnce(), { timeout: 2_000 });
}

afterEach(async () => {
  electron.run.busy = false;
  electron.appHandlers.get("before-quit")?.();
  await started;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  await rm(electron.userData, { recursive: true, force: true });
});

function invoke(channel: string, ...values: unknown[]): Promise<unknown> {
  const event = { sender: electron.webContents, senderFrame: electron.webContents.mainFrame };
  return Promise.resolve().then(() => electron.ipcHandlers.get(channel)?.(event, ...values));
}

describe("desktop main process", () => {
  it("leaves a second launch without a window, a worker, or new secrets", async () => {
    electron.ownsInstanceLock = false;
    const files = await readdir(electron.userData);
    started = import("./main.js");
    await started;

    expect(electron.quit).toHaveBeenCalledOnce();
    expect(electron.log).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(await readdir(electron.userData)).toEqual(files);
  });

  it("brings the first window forward when the app is launched again", async () => {
    await launch();
    electron.appHandlers.get("second-instance")?.();

    expect(electron.window.restore).toHaveBeenCalledOnce();
    expect(electron.window.focus).toHaveBeenCalledOnce();
    expect(electron.log).toEqual(["window", "worker"]);
    expect(electron.fork).toHaveBeenCalledOnce();
  });

  it("asks before it ends a run, and quits only once the agents have stopped", async () => {
    await launch();
    const quit = () => {
      const event = { preventDefault: vi.fn() };
      electron.appHandlers.get("before-quit")?.(event);
      return event.preventDefault.mock.calls.length > 0;
    };
    electron.run.busy = true;
    electron.dialogAnswer = 1;
    expect(quit()).toBe(true);
    expect(electron.run.stop).not.toHaveBeenCalled();

    electron.dialogAnswer = 0;
    expect(quit()).toBe(true);
    expect(quit()).toBe(true);
    expect(electron.dialogs).toHaveBeenCalledTimes(2);
    expect(electron.run.stop).toHaveBeenCalledOnce();
    expect(electron.quit).not.toHaveBeenCalled();
    electron.run.end();
    await vi.waitFor(() => expect(electron.quit).toHaveBeenCalledOnce());
    expect(quit()).toBe(false);
  });

  it("keeps the computer awake during a run and rejects a run without a request", async () => {
    await launch();
    const signedIn = await invoke(desktopChannels.authenticate, { username: "admin", password: "admin" });
    expect(signedIn).toBe(true);
    const settings = { agents: ["codex"], checks: [], setup: [], parallelAgents: 4, tokenLimit: null, skills: true };
    await expect(invoke(desktopChannels.localRunStart, { ...settings, request: "" })).rejects.toThrow();
    expect(electron.awake.size).toBe(0);
    await invoke(desktopChannels.localRunStart, { ...settings, request: "Add a page" });
    expect(electron.awake.size).toBe(1);
    electron.run.end();
    await vi.waitFor(() => expect(electron.awake.size).toBe(0));
    await expect(invoke(desktopChannels.localRunStart, { ...settings, request: "", task: "issue" })).rejects.toThrow();
    await expect(invoke(desktopChannels.localRunAnswer, { type: "maybe" })).rejects.toThrow();
  });

  it("opens the window and handles quitting before the worker is healthy", async () => {
    await launch();
    expect(electron.log).toEqual(["window", "worker"]);
    await invoke(desktopChannels.authenticate, { username: "admin", password: "admin" });
    await expect(invoke(desktopChannels.hostContext)).resolves.toMatchObject({
      worker: { kind: "offline", reason: "The local worker is starting." },
    });

    electron.appHandlers.get("before-quit")?.();
    const worker = electron.fork.mock.results[0]?.value as FakeWorker;
    expect(worker.kill).toHaveBeenCalledOnce();
  });

  it("passes on when the signed policy expired and explains an unusable health answer", async () => {
    await launch();
    await invoke(desktopChannels.authenticate, { username: "admin", password: "admin" });
    const [, , options] = electron.fork.mock.calls[0] as [string, string[], { env: Record<string, string> }];
    const token = options.env.SISYPHUS_DESKTOP_TOKEN ?? "";
    let health: Record<string, unknown> = {};
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return Response.json({ status: "ok", service: "sisyphus-worker", version: "0.1.0", ...health });
      }
      if (url.pathname !== "/v1/challenge") return new Response(null, { status: 404 });
      const challenge = {
        channel: "desktop" as const,
        nonce: LocalChallengeNonceSchema.parse(url.searchParams.get("nonce")),
      };
      return Response.json({ ...challenge, proof: signLocalChallenge({ ...challenge, token }) });
    });
    const worker = async () =>
      ((await invoke(desktopChannels.hostContext)) as { worker: Record<string, unknown> }).worker;
    expect(await worker()).toEqual({ kind: "online", version: "0.1.0", policyMode: expect.any(String) });
    health = { policyExpiredAt: "2026-01-02T00:00:00.000Z" };
    expect(await worker()).toMatchObject({ kind: "online", ...health });
    await vi.waitFor(async () => {
      // The app says "starting" until the worker has answered its own check, which runs every 100 ms.
      health = {};
      await new Promise((resolve) => setTimeout(resolve, 120));
      health = { service: "another-program" };
      expect(await worker()).toEqual({
        kind: "offline",
        reason: "No Sisyphus worker answers at the local worker address.",
      });
    }, { timeout: 3_000 });
  });

  it("serves IPC only to the authenticated main frame of the renderer", async () => {
    await launch();
    await expect(invoke(desktopChannels.dashboard, {})).rejects.toThrow(
      "Desktop authentication is required.",
    );
    electron.webContents.mainFrame = { url: "https://attacker.example.test/" };
    await expect(
      invoke(desktopChannels.authenticate, { username: "admin", password: "admin" }),
    ).rejects.toThrow("limited to the Sisyphus renderer");
  });

  it("passes the reviewed skill revision on and reports moved skills as a value", async () => {
    await launch();
    await invoke(desktopChannels.authenticate, { username: "admin", password: "admin" });
    const controlPlane = vi.mocked(fetch);
    controlPlane.mockClear();
    const conflict = (error: string) => async () =>
      Response.json({ error, message: "Review the update again.", requestId: "r-1" }, { status: 409 });
    const expectedRevision = "a".repeat(64);
    const calls = () =>
      controlPlane.mock.calls
        .map(([url, init]) => [String(url), init?.body])
        .filter(([url]) => String(url).includes("/v1/skill-registry"));

    controlPlane.mockImplementation(conflict("skill_source_moved"));
    await expect(invoke(desktopChannels.skillRegistrySync, { expectedRevision })).resolves.toEqual({
      kind: "source-moved",
      message: "Review the update again.",
    });
    await expect(invoke(desktopChannels.skillRegistrySync, { expectedRevision: "latest" })).rejects.toThrow();
    controlPlane.mockImplementation(conflict("skill_activation_conflict"));
    await expect(invoke(desktopChannels.skillRegistryActivate, "release-review")).rejects.toThrow(
      "Review the update again.",
    );
    await expect(invoke(desktopChannels.skillRegistryActivate, "../policies")).rejects.toThrow();

    expect(calls()).toEqual([
      ["http://127.0.0.1:7330/v1/skill-registry/sync", JSON.stringify({ expectedRevision })],
      ["http://127.0.0.1:7330/v1/skill-registry/release-review/activate", undefined],
    ]);
  });

  it.each(["will-navigate", "will-redirect"])("blocks %s to another origin", async (name) => {
    await launch();
    const visit = (url: string) => {
      const preventDefault = vi.fn();
      electron.navigation.get(name)?.({ preventDefault }, url);
      return preventDefault.mock.calls.length;
    };
    expect(visit(rendererUrl)).toBe(0);
    expect(visit("https://attacker.example.test/")).toBe(1);
    expect(visit(pathToFileURL("/etc/hosts").href)).toBe(1);
  });
});
