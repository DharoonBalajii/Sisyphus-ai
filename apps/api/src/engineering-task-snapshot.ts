import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { EngineeringModelTierSchema } from "@sisyphus/domain";
import {
  EngineeringExecutionStateSchema,
  EngineeringOperationSummarySchema,
} from "@sisyphus/ui/contracts";
import { z } from "zod";
import { isMissingFile, writeFileAtomically } from "./atomic-file.js";

const TenantIdSchema = z.string().trim().min(1).max(160);

const PersistedEngineeringTaskSchema = z
  .object({
    tenantId: TenantIdSchema,
    request: z.string().min(1),
    modelTier: EngineeringModelTierSchema,
    operation: EngineeringOperationSummarySchema,
    lease: z
      .object({
        id: z.string().min(1),
        executionGeneration: z.number().int().nonnegative(),
        expiresAt: z.number().int().nonnegative(),
        durationMs: z.number().int().positive(),
      })
      .strict()
      .nullable(),
    closedLease: z
      .object({
        id: z.string().min(1),
        executionGeneration: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    leaseAttempts: z.number().int().nonnegative(),
    recentEventIds: z.array(z.string().min(1)),
  })
  .strict();
export type PersistedEngineeringTask = z.infer<typeof PersistedEngineeringTaskSchema>;

const PersistedExecutionSchema = z
  .object({ tenantId: TenantIdSchema, execution: EngineeringExecutionStateSchema })
  .strict();
export type PersistedEngineeringExecution = z.infer<typeof PersistedExecutionSchema>;

const SnapshotDocumentSchema = z
  .object({
    version: z.literal(1),
    executions: z.array(z.unknown()),
    tasks: z.array(z.unknown()),
  })
  .strict();

export interface EngineeringTaskSnapshot {
  readonly executions: readonly PersistedEngineeringExecution[];
  readonly tasks: readonly PersistedEngineeringTask[];
}

export interface EngineeringTaskPersistence {
  save(read: () => EngineeringTaskSnapshot): Promise<void>;
}

export class FileEngineeringTaskSnapshot implements EngineeringTaskPersistence {
  #tail: Promise<void> = Promise.resolve();
  #queued: Promise<void> | undefined;

  public constructor(private readonly filePath: string) {}

  /**
   * Restores every readable record. When any part cannot be read, the original file is
   * copied aside first, because the next save replaces it.
   */
  public async load(): Promise<{
    readonly snapshot: EngineeringTaskSnapshot;
    readonly warning: string | undefined;
  }> {
    let source: string;
    try {
      source = await readFile(this.filePath, "utf8");
    } catch (error: unknown) {
      if (isMissingFile(error)) {
        return { snapshot: { executions: [], tasks: [] }, warning: undefined };
      }
      throw error;
    }
    const document = SnapshotDocumentSchema.safeParse(parseJson(source));
    if (!document.success) {
      return {
        snapshot: { executions: [], tasks: [] },
        warning: `The engineering task snapshot is unreadable. It was kept as ${await this.#preserve()} and no task was restored.`,
      };
    }
    const executions = readableEntries(PersistedExecutionSchema, document.data.executions);
    const tasks = readableEntries(PersistedEngineeringTaskSchema, document.data.tasks);
    const unreadable =
      document.data.executions.length - executions.length +
      (document.data.tasks.length - tasks.length);
    return {
      snapshot: { executions, tasks },
      warning:
        unreadable === 0
          ? undefined
          : `The engineering task snapshot has ${unreadable} unreadable record(s). The original was kept as ${await this.#preserve()}.`,
    };
  }

  /** Saves that arrive before the next write starts share it, since it reads the latest state. */
  public save(read: () => EngineeringTaskSnapshot): Promise<void> {
    if (this.#queued !== undefined) return this.#queued;
    const job = this.#tail.then(async () => {
      this.#queued = undefined;
      const content = JSON.stringify({ version: 1, ...read() });
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFileAtomically(this.filePath, content, 0o600);
    });
    this.#queued = job;
    this.#tail = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  async #preserve(): Promise<string> {
    const target = `${this.filePath}.corrupt-${randomUUID()}`;
    await copyFile(this.filePath, target);
    return target;
  }
}

function readableEntries<T>(schema: z.ZodType<T>, entries: readonly unknown[]): T[] {
  return entries.flatMap((entry) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}
