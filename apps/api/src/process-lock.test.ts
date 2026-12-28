import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFileEngineeringTaskStore } from "./engineering-store.js";

const directories: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function lockedDirectory(holder: unknown): Promise<{ directory: string; lock: string }> {
  const directory = await mkdtemp(join(tmpdir(), "sisyphus-process-lock-"));
  directories.push(directory);
  const lock = join(directory, "engineering-tasks.lock");
  await writeFile(lock, typeof holder === "string" ? holder : JSON.stringify(holder), "utf8");
  return { directory, lock };
}

/** Another process of this machine that does nothing but stay alive. */
function runningProcess(): { readonly pid: number; stop(): Promise<void> } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("The helper process did not start.");
  return {
    pid: child.pid,
    stop: () =>
      new Promise((resolve) => {
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      }),
  };
}

function open(directory: string) {
  return openFileEngineeringTaskStore({ directory, onWarning: () => undefined });
}

async function holderOf(lock: string): Promise<number> {
  return (JSON.parse(await readFile(lock, "utf8")) as { pid: number }).pid;
}

describe("engineering task directory lock", () => {
  it("refuses a second API process and takes over when the first one is gone", async () => {
    const other = runningProcess();
    const { directory, lock } = await lockedDirectory({
      token: "other",
      pid: other.pid,
      host: hostname(),
      createdAt: Date.now(),
    });

    await expect(open(directory)).rejects.toThrow(`process ${other.pid}`);
    expect(await holderOf(lock)).toBe(other.pid);

    await other.stop();
    await open(directory);
    expect(await holderOf(lock)).toBe(process.pid);
  });

  it("judges a holder in another container by its heartbeat", async () => {
    const { directory, lock } = await lockedDirectory({
      token: "other",
      pid: process.pid,
      host: "another-container",
      createdAt: Date.now(),
    });
    await expect(open(directory)).rejects.toThrow(/another-container/u);

    const silent = new Date(Date.now() - 60_000);
    await utimes(lock, silent, silent);
    await open(directory);
    expect(await holderOf(lock)).toBe(process.pid);
  });

  it("does not trust a process number from before the last boot", async () => {
    const other = runningProcess();
    const { directory } = await lockedDirectory({
      token: "other",
      pid: other.pid,
      host: hostname(),
      createdAt: 0,
    });
    await expect(open(directory)).resolves.toBeDefined();
  });

  it("waits out a damaged lock before it replaces it", async () => {
    const { directory, lock } = await lockedDirectory("{");
    await expect(open(directory)).rejects.toThrow(/Another Sisyphus API is using/u);
    const silent = new Date(Date.now() - 60_000);
    await utimes(lock, silent, silent);
    await expect(open(directory)).resolves.toBeDefined();
  });

  it("lets only one of several starting processes replace a stale lock", async () => {
    const { directory, lock } = await lockedDirectory({
      token: "gone",
      pid: 999_999_999,
      host: hostname(),
      createdAt: Date.now(),
    });
    const script = [
      'const { acquireProcessLock } = await import(process.argv[1]);',
      'await acquireProcessLock(process.argv[2]).then(() => console.log("held"), () => console.log("refused"));',
      "setTimeout(() => {}, 3000);",
    ].join("\n");
    const module = new URL("./process-lock.ts", import.meta.url).href;
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", script, module, lock],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        children.push(child);
        return new Promise<string>((resolve) =>
          child.stdout.setEncoding("utf8").once("data", (text: string) => resolve(text.trim())),
        );
      }),
    );
    expect(outcomes.toSorted()).toEqual(["held", "refused", "refused", "refused", "refused", "refused"]);
  }, 20_000);
});
