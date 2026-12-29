import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { EngineeringOperationSummarySchema } from "@sisyphus/ui/contracts";
import { z } from "zod";
import { isolationKinds } from "../isolation.js";
import { WorkforcePlanSchema } from "../workforce-planning.js";
import { writePrivately } from "./state-folder.js";

/** What happens on GitHub with a result that passed. */
const GitHubGoalSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("open"), base: z.string().min(1), issue: z.number().int().positive().optional() }),
  z.object({ kind: z.literal("update"), number: z.number().int().positive(), branch: z.string().min(1), url: z.string().url() }),
]);
export type GitHubGoal = z.infer<typeof GitHubGoalSchema>;

const CommitSchema = z.string().regex(/^[a-f0-9]{40,64}$/u);
const SettingsSchema = z.object({
  request: z.string().min(1),
  repository: z.string().min(1),
  agents: z.array(z.string().min(1)).min(1),
  models: z.record(z.string(), z.array(z.string().min(1))),
  setup: z.array(z.string()),
  verify: z.array(z.string()),
  maxParallelAgents: z.number().int().min(1).max(12),
  maxTokens: z.number().positive().optional(),
  maxDollars: z.number().positive().optional(),
  skills: z.boolean(),
  isolation: z.enum(isolationKinds).optional(),
  github: GitHubGoalSchema.optional(),
});
const SavedRunSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^run-[a-z0-9-]{1,60}$/u),
  savedAt: z.string().datetime(),
  /** The process that is working on it, or null when nobody is. */
  processId: z.number().int().positive().nullable(),
  settings: SettingsSchema,
  state: z.object({
    plan: WorkforcePlanSchema,
    operation: EngineeringOperationSummarySchema,
    baseCommit: CommitSchema,
    merged: z.object({ commitId: CommitSchema, agentIds: z.array(z.string().min(1)) }).optional(),
    reviewed: z.boolean(),
    tokens: z.number().nonnegative(),
    dollars: z.number().nonnegative(),
    unpriced: z.string().optional(),
  }),
});
export type SavedRun = z.infer<typeof SavedRunSchema>;
export type RunSettings = z.infer<typeof SettingsSchema>;

const maximumRuns = 20;

/** Runs that did not pass, with their plan and their finished work, so that they can be continued. */
export class RunStore {
  readonly #folder: string;

  public constructor(folder: string) {
    this.#folder = join(folder, "runs");
  }

  /** The work is written before the file that points to it, so a crash in between leaves the older state. */
  public async save(
    run: Omit<SavedRun, "version" | "savedAt">,
    exportWork: (file: string) => Promise<void>,
  ): Promise<void> {
    const folder = this.#of(run.id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const { merged } = run.state;
    if (merged !== undefined) {
      const file = join(folder, workFile(merged.commitId));
      if (!(await readdir(folder)).includes(workFile(merged.commitId))) {
        await exportWork(`${file}.tmp`);
        await rename(`${file}.tmp`, file);
      }
    }
    await writePrivately(join(folder, "run.json"), `${JSON.stringify({ version: 1, savedAt: new Date().toISOString(), ...run })}\n`);
    for (const name of await readdir(folder)) {
      if (name.endsWith(".bundle") && name !== (merged === undefined ? undefined : workFile(merged.commitId))) {
        await rm(join(folder, name), { force: true });
      }
    }
  }

  public workOf(run: SavedRun): string | undefined {
    return run.state.merged === undefined ? undefined : join(this.#of(run.id), workFile(run.state.merged.commitId));
  }

  /** Newest first. A run that can no longer be read is left out. */
  public async list(): Promise<readonly SavedRun[]> {
    const names = await readdir(this.#folder).catch(() => []);
    const runs = await Promise.all(names.map((name) => this.find(name)));
    return runs.filter((run) => run !== undefined).toSorted((left, right) => right.savedAt.localeCompare(left.savedAt));
  }

  public async find(id: string): Promise<SavedRun | undefined> {
    if (!/^run-[a-z0-9-]{1,60}$/u.test(id)) return undefined;
    const text = await readFile(join(this.#of(id), "run.json"), "utf8").catch(() => undefined);
    if (text === undefined) return undefined;
    try {
      return SavedRunSchema.safeParse(JSON.parse(text)).data;
    } catch {
      return undefined;
    }
  }

  /** The process that worked on it is done with it. */
  public async release(id: string): Promise<void> {
    const run = await this.find(id);
    if (run !== undefined) await writePrivately(join(this.#of(id), "run.json"), `${JSON.stringify({ ...run, processId: null })}\n`);
  }

  public async remove(id: string): Promise<void> {
    await rm(this.#of(id), { recursive: true, force: true });
  }

  /** Forgets the oldest runs that nobody is working on. */
  public async prune(): Promise<void> {
    const idle = (await this.list()).filter((run) => !isActive(run));
    for (const run of idle.slice(maximumRuns)) await this.remove(run.id);
  }

  #of(id: string): string {
    return join(this.#folder, id);
  }
}

export function isActive(run: Pick<SavedRun, "processId">): boolean {
  if (run.processId === null) return false;
  try {
    process.kill(run.processId, 0);
    return true;
  } catch (error: unknown) {
    // The process exists but belongs to someone else.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function workFile(commitId: string): string {
  return `${commitId.slice(0, 16)}.bundle`;
}
