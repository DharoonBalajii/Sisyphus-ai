import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, uptime } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { isMissingFile } from "./atomic-file.js";

const HEARTBEAT_MS = 10_000;
/** After this silence, a holder on another host or in another container counts as gone. */
const SILENT_HOLDER_MS = 45_000;
/** The clock can be corrected shortly after a boot. */
const CLOCK_TOLERANCE_MS = 60_000;

const LockSchema = z
  .object({
    token: z.string().min(1),
    pid: z.number().int().positive(),
    host: z.string(),
    createdAt: z.number().nonnegative(),
  })
  .strict();

interface LockFile {
  readonly content: string;
  /** Missing when the content is damaged. */
  readonly holder: z.infer<typeof LockSchema> | undefined;
  readonly modifiedAt: number;
}

export class ProcessLockedError extends Error {
  public constructor(path: string, lock: LockFile) {
    const holder =
      lock.holder === undefined ? "" : ` (process ${lock.holder.pid} on ${lock.holder.host})`;
    super(
      `Another Sisyphus API${holder} is using these files. Stop it first. If none is running, delete ${path}.`,
    );
    this.name = "ProcessLockedError";
  }
}

const releases = new Map<string, () => void>();

/**
 * Two processes would overwrite each other's files, so only one may hold this lock. It is
 * released when the process ends. A lock whose holder is gone is taken over.
 */
export async function acquireProcessLock(path: string): Promise<void> {
  const token = randomUUID();
  const content = JSON.stringify({ token, pid: process.pid, host: hostname(), createdAt: Date.now() });
  while (!(await create(path, content))) {
    const lock = await readLock(path);
    if (lock === undefined) continue;
    if (isHeld(lock)) throw new ProcessLockedError(path, lock);
    await removeStale(path);
  }

  const heartbeat = setInterval(() => {
    const now = new Date();
    // The directory can disappear. The next start then finds no lock, which is correct.
    void utimes(path, now, now).catch(() => undefined);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  releases.get(path)?.();
  if (releases.size === 0) process.once("exit", releaseAll);
  releases.set(path, () => {
    clearInterval(heartbeat);
    try {
      if (readFileSync(path, "utf8") === content) rmSync(path);
    } catch {
      // The lock is gone already.
    }
  });
}

function releaseAll(): void {
  for (const release of releases.values()) release();
}

async function create(path: string, content: string): Promise<boolean> {
  try {
    await writeFile(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return true;
  } catch (cause: unknown) {
    if (errorCode(cause) === "EEXIST") return false;
    throw cause;
  }
}

async function readLock(path: string): Promise<LockFile | undefined> {
  try {
    const [content, status] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { content, holder: parseHolder(content), modifiedAt: status.mtimeMs };
  } catch (cause: unknown) {
    if (isMissingFile(cause)) return undefined;
    throw cause;
  }
}

function parseHolder(content: string): LockFile["holder"] {
  try {
    return LockSchema.safeParse(JSON.parse(content)).data;
  } catch {
    return undefined;
  }
}

function isHeld({ holder, modifiedAt }: LockFile): boolean {
  if (holder === undefined || holder.host !== hostname()) {
    return Date.now() - modifiedAt < SILENT_HOLDER_MS;
  }
  // A restarted container gets the same process number, and a reboot hands them out again.
  const bootedAt = Date.now() - uptime() * 1_000;
  if (holder.pid === process.pid || holder.createdAt < bootedAt - CLOCK_TOLERANCE_MS) return false;
  try {
    process.kill(holder.pid, 0);
    return true;
  } catch (cause: unknown) {
    return errorCode(cause) === "EPERM";
  }
}

/**
 * Removes a lock whose holder is gone. Several processes can start at once, so only the one
 * with the takeover file may do that, and it looks at the lock again first. Otherwise a slow
 * process could remove the lock that a faster one has just taken.
 */
async function removeStale(path: string): Promise<void> {
  const takeover = `${path}.takeover`;
  if (!(await create(takeover, ""))) {
    const other = await readLock(takeover);
    if (other !== undefined && !isHeld(other)) await rm(takeover, { force: true });
    else await delay(50);
    return;
  }
  try {
    const lock = await readLock(path);
    if (lock !== undefined && !isHeld(lock)) await rm(path, { force: true });
  } finally {
    await rm(takeover, { force: true });
  }
}

export function errorCode(cause: unknown): string | undefined {
  return typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string"
    ? cause.code
    : undefined;
}
