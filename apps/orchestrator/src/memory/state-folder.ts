import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

/**
 * Where Sisyphus keeps what it learned, away from every project: results of agents, notes
 * about projects and runs that can be resumed. Nothing in it ever leaves this machine.
 */
export function stateFolder(environment: NodeJS.ProcessEnv): string {
  const chosen = environment.SISYPHUS_HOME?.trim();
  return chosen === undefined || chosen === "" ? join(homedir(), ".sisyphus") : resolve(chosen);
}

/** The same for every folder and linked worktree of one repository. */
export async function projectKey(repository: string): Promise<string> {
  const folder = await locate(repository, "--git-common-dir");
  return createHash("sha256").update(await realpath(folder)).digest("hex").slice(0, 16);
}

/** The top folder of the repository, where its checks run. */
export async function repositoryRoot(repository: string): Promise<string> {
  return locate(repository, "--show-toplevel");
}

async function locate(repository: string, what: string): Promise<string> {
  const { stdout } = await promisify(execFile)(
    "git",
    ["rev-parse", "--path-format=absolute", what],
    { cwd: repository, windowsHide: true },
  ).catch(() => {
    throw new Error(`${repository} is not a Git repository.`);
  });
  return stdout.trim();
}

/** A reader sees the old file or the new one, never a half-written one. Only this user can read it. */
export async function writePrivately(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
