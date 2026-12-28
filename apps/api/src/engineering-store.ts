import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CreateEngineeringTaskSchema,
  type EngineeringModelTier,
  type EngineeringEventType,
} from "@sisyphus/domain";
import {
  EngineeringDashboardSchema,
  EngineeringExecutionStateSchema,
  EngineeringEventSummarySchema,
  EngineeringOperationSummarySchema,
  type EngineeringDashboard,
  type EngineeringExecutionBackend,
  type EngineeringExecutionState,
  type EngineeringEventSummary,
  type EngineeringOperationSummary,
} from "@sisyphus/ui/contracts";
import {
  FileEngineeringEventJournal,
  type EngineeringEventJournal,
} from "./engineering-event-journal.js";
import {
  FileEngineeringTaskSnapshot,
  type EngineeringTaskPersistence,
  type EngineeringTaskSnapshot,
} from "./engineering-task-snapshot.js";
import { acquireProcessLock, errorCode } from "./process-lock.js";

export interface EngineeringTaskLease {
  readonly tenantId: string;
  readonly taskId: string;
  readonly request: string;
  readonly modelTier: EngineeringModelTier;
  readonly leaseId: string;
  readonly executionGeneration: number;
  readonly executionBackend: EngineeringExecutionBackend;
  readonly operation: EngineeringOperationSummary;
}

export type EngineeringExecutionBackendChangeResult =
  | {
      readonly kind: "updated";
      readonly execution: EngineeringExecutionState;
    }
  | {
      readonly kind: "execution-running";
      readonly execution: EngineeringExecutionState;
    };

export interface EngineeringTaskStore {
  create(input: {
    tenantId: string;
    actor: string;
    request: string;
    modelTier?: EngineeringModelTier;
    now: Date;
  }): Promise<EngineeringOperationSummary>;
  dashboard(input: {
    tenantId: string;
    canManageExecution: boolean;
  }): Promise<EngineeringDashboard>;
  clearHistory(input: { tenantId: string }): Promise<{ removedTaskCount: number; removedEventCount: number }>;
  lease(input: {
    tenantId: string;
    leaseId: string;
    now: Date;
    leaseDurationMs: number;
  }): Promise<EngineeringTaskLease | undefined>;
  updateLeasedTask(input: {
    tenantId: string;
    taskId: string;
    leaseId: string;
    executionGeneration: number;
    operation: EngineeringOperationSummary;
    events: readonly EngineeringEventSummary[];
    now: Date;
  }): Promise<boolean>;
  setExecution(input: {
    tenantId: string;
    actor: string;
    status: EngineeringExecutionState["status"];
    now: Date;
  }): Promise<EngineeringExecutionState>;
  setExecutionBackend(input: {
    tenantId: string;
    actor: string;
    backend: EngineeringExecutionBackend;
    now: Date;
  }): Promise<EngineeringExecutionBackendChangeResult>;
  permitsExecution(input: {
    tenantId: string;
    taskId: string;
    leaseId: string;
    executionGeneration: number;
    now: Date;
  }): Promise<boolean>;
}

interface LeaseIdentity {
  readonly id: string;
  readonly executionGeneration: number;
}

interface ActiveLease extends LeaseIdentity {
  readonly expiresAt: number;
  readonly durationMs: number;
}

interface StoredEngineeringTask {
  readonly tenantId: string;
  readonly request: string;
  readonly modelTier: EngineeringModelTier;
  readonly operation: EngineeringOperationSummary;
  readonly lease: ActiveLease | null;
  /** The lease that finished the task, so a repeated final update is still recognized. */
  readonly closedLease: LeaseIdentity | null;
  readonly leaseAttempts: number;
  readonly recentEventIds: readonly string[];
}

export interface EngineeringTaskStoreOptions {
  readonly persistence?: EngineeringTaskPersistence;
  readonly restored?: EngineeringTaskSnapshot;
  readonly onPersistenceError?: (message: string) => void;
}

/** A task is leased again after a lost worker, but not endlessly. */
export const MAXIMUM_LEASE_ATTEMPTS = 3;
// One update carries at most 100 events, so this always covers the update being retried.
const RECENT_EVENT_IDS = 200;
// Heartbeats arrive every few seconds. Renewing only after a tenth of the lease has
// passed keeps the durable expiry current without a disk write for each heartbeat.
const RENEWAL_THRESHOLD = 0.9;

const terminalStatuses = new Set<EngineeringOperationSummary["status"]>([
  "approved",
  "rejected",
  "blocked",
]);

const defaultExecutionState = EngineeringExecutionStateSchema.parse({
  status: "stopped",
  backend: "local-static",
  generation: 0,
  changedAt: "1970-01-01T00:00:00.000Z",
  changedBy: "system",
});

function payloadDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function requestSummary(request: string): string {
  const normalized = request.replaceAll(/\s+/gu, " ").trim();
  return normalized.length <= 280 ? normalized : `${normalized.slice(0, 277)}…`;
}

function initialEvent(input: {
  taskId: string;
  occurredAt: string;
  request: string;
  modelTier: EngineeringModelTier;
}): EngineeringEventSummary {
  return EngineeringEventSummarySchema.parse({
    id: `engineering-event-${randomUUID()}`,
    taskId: input.taskId,
    type: "TASK_CREATED" satisfies EngineeringEventType,
    occurredAt: input.occurredAt,
    summary: `${input.modelTier.replace(/^./u, (letter) => letter.toUpperCase())} tier task created: ${requestSummary(input.request)}`,
    payloadDigest: payloadDigest({
      taskId: input.taskId,
      request: input.request,
      modelTier: input.modelTier,
    }),
  });
}

export class InMemoryEngineeringTaskStore implements EngineeringTaskStore {
  readonly #tasks = new Map<string, StoredEngineeringTask>();
  readonly #eventsByTenant = new Map<string, EngineeringEventSummary[]>();
  readonly #executionByTenant = new Map<string, EngineeringExecutionState>();

  public constructor(
    private readonly journal?: EngineeringEventJournal,
    private readonly options: EngineeringTaskStoreOptions = {},
  ) {
    for (const { tenantId, execution } of options.restored?.executions ?? []) {
      this.#executionByTenant.set(tenantId, execution);
    }
    for (const task of options.restored?.tasks ?? []) {
      this.#tasks.set(taskKey(task.tenantId, task.operation.id), task);
    }
  }

  public async create(input: {
    tenantId: string;
    actor: string;
    request: string;
    modelTier?: EngineeringModelTier;
    now: Date;
  }): Promise<EngineeringOperationSummary> {
    const { request, modelTier } = CreateEngineeringTaskSchema.parse({
      request: input.request,
      modelTier: input.modelTier,
    });
    const id = `task-${randomUUID()}`;
    const occurredAt = input.now.toISOString();
    const operation = EngineeringOperationSummarySchema.parse({
      id,
      requestSummary: requestSummary(request),
      status: "queued",
      createdAt: occurredAt,
      updatedAt: occurredAt,
      requirements: [],
      agents: [],
      safety: { status: "not-started", findings: 0 },
      sandbox: { status: "not-started", buildId: null, detectedPort: null },
      evidence: [],
    });
    const key = taskKey(input.tenantId, id);
    this.#tasks.set(key, {
      tenantId: input.tenantId,
      request,
      modelTier,
      operation,
      lease: null,
      closedLease: null,
      leaseAttempts: 0,
      recentEventIds: [],
    });
    try {
      await this.#persist();
    } catch (error: unknown) {
      // The caller is told the task was not accepted, so it must not run later.
      this.#tasks.delete(key);
      throw error;
    }
    await this.#recordEvents(input.tenantId, [
      initialEvent({ taskId: id, occurredAt, request, modelTier }),
    ]);
    return operation;
  }

  public async dashboard(input: {
    tenantId: string;
    canManageExecution: boolean;
  }): Promise<EngineeringDashboard> {
    const operations = [...this.#tasks.entries()]
      .filter(([, task]) => task.tenantId === input.tenantId)
      .map(([, task]) => task.operation)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
    const persistedEvents = await this.journal
      ?.recent({ tenantId: input.tenantId, limit: 100 })
      .catch(() => []);
    return EngineeringDashboardSchema.parse({
      execution: this.#executionState(input.tenantId),
      canManageExecution: input.canManageExecution,
      operations: operations.slice(0, 20),
      events: deduplicateEvents([
        ...(this.#eventsByTenant.get(input.tenantId) ?? []),
        ...(persistedEvents ?? []),
      ]).slice(0, 100),
    });
  }

  public async clearHistory(input: { tenantId: string }): Promise<{ removedTaskCount: number; removedEventCount: number }> {
    const removedTaskIds = [...this.#tasks.entries()]
      .filter(([, task]) => task.tenantId === input.tenantId && terminalStatuses.has(task.operation.status))
      .map(([, task]) => task.operation.id);
    const activeTaskIds = [...this.#tasks.entries()]
      .filter(([, task]) => task.tenantId === input.tenantId && !terminalStatuses.has(task.operation.status))
      .map(([, task]) => task.operation.id);
    const activeTaskIdSet = new Set(activeTaskIds);
    for (const taskId of removedTaskIds) {
      this.#tasks.delete(taskKey(input.tenantId, taskId));
    }
    const inMemoryRemovedEventCount = (this.#eventsByTenant.get(input.tenantId) ?? []).filter(
      (event) => !activeTaskIdSet.has(event.taskId),
    ).length;
    this.#eventsByTenant.set(
      input.tenantId,
      (this.#eventsByTenant.get(input.tenantId) ?? []).filter(
        (event) => activeTaskIdSet.has(event.taskId),
      ),
    );
    await this.#persist();
    const persistedRemovedEventCount = await this.journal?.clearPromptHistory({
      tenantId: input.tenantId,
      preserveTaskIds: activeTaskIds,
    });
    return {
      removedTaskCount: removedTaskIds.length,
      removedEventCount: persistedRemovedEventCount ?? inMemoryRemovedEventCount,
    };
  }

  public async lease(input: {
    tenantId: string;
    leaseId: string;
    now: Date;
    leaseDurationMs: number;
  }): Promise<EngineeringTaskLease | undefined> {
    const execution = this.#executionState(input.tenantId);
    if (execution.status !== "running") return undefined;
    const now = input.now.getTime();
    const candidates = [...this.#tasks.entries()]
      .filter(
        ([, task]) =>
          task.tenantId === input.tenantId &&
          !terminalStatuses.has(task.operation.status) &&
          (task.lease === null || task.lease.expiresAt <= now),
      )
      .sort(([, left], [, right]) => Date.parse(left.operation.createdAt) - Date.parse(right.operation.createdAt));

    const abandonedEvents: EngineeringEventSummary[] = [];
    let leased: EngineeringTaskLease | undefined;
    for (const [key, task] of candidates) {
      if (task.leaseAttempts >= MAXIMUM_LEASE_ATTEMPTS) {
        abandonedEvents.push(this.#blockAbandonedTask(key, task, input.now));
        continue;
      }
      const operation = EngineeringOperationSummarySchema.parse({
        ...task.operation,
        status: task.operation.status === "queued" ? "planning" : task.operation.status,
        updatedAt: input.now.toISOString(),
      });
      this.#tasks.set(key, {
        ...task,
        operation,
        lease: {
          id: input.leaseId,
          executionGeneration: execution.generation,
          expiresAt: now + input.leaseDurationMs,
          durationMs: input.leaseDurationMs,
        },
        leaseAttempts: task.leaseAttempts + 1,
      });
      leased = {
        tenantId: input.tenantId,
        taskId: operation.id,
        request: task.request,
        modelTier: task.modelTier,
        leaseId: input.leaseId,
        executionGeneration: execution.generation,
        executionBackend: execution.backend,
        operation,
      };
      break;
    }
    if (leased !== undefined || abandonedEvents.length > 0) {
      await this.#persistOrReport();
      await this.#recordEvents(input.tenantId, abandonedEvents);
    }
    return leased;
  }

  public async updateLeasedTask(input: {
    tenantId: string;
    taskId: string;
    leaseId: string;
    executionGeneration: number;
    operation: EngineeringOperationSummary;
    events: readonly EngineeringEventSummary[];
    now: Date;
  }): Promise<boolean> {
    const key = taskKey(input.tenantId, input.taskId);
    const existing = this.#tasks.get(key);
    if (existing === undefined || input.operation.id !== input.taskId) return false;
    const known = new Set(existing.recentEventIds);
    const newEvents = input.events
      .map((event) => EngineeringEventSummarySchema.parse(event))
      .filter((event) => {
        if (known.has(event.id)) return false;
        known.add(event.id);
        return true;
      });
    if (isSameLease(existing.closedLease, input)) {
      // The response to the final update was lost, and the worker sent it again.
      return newEvents.length === 0 && existing.operation.status === input.operation.status;
    }
    const lease = this.#currentLease(existing, input);
    if (lease === undefined) return false;
    const replayed = input.events.length > 0 && newEvents.length === 0;
    const operation = replayed
      ? existing.operation
      : EngineeringOperationSummarySchema.parse({
          ...input.operation,
          updatedAt: input.now.toISOString(),
        });
    const finished = terminalStatuses.has(operation.status);
    this.#tasks.set(key, {
      ...existing,
      operation,
      lease: finished ? null : renewedLease(lease, input.now),
      closedLease: finished
        ? { id: lease.id, executionGeneration: lease.executionGeneration }
        : null,
      recentEventIds: [
        ...existing.recentEventIds,
        ...newEvents.map((event) => event.id),
      ].slice(-RECENT_EVENT_IDS),
    });
    await this.#persistOrReport();
    await this.#recordEvents(input.tenantId, newEvents);
    return true;
  }

  public async setExecution(input: {
    tenantId: string;
    actor: string;
    status: EngineeringExecutionState["status"];
    now: Date;
  }): Promise<EngineeringExecutionState> {
    const current = this.#executionState(input.tenantId);
    // A new generation cancels running leases, so a repeated request must not create one.
    if (current.status === input.status) {
      await this.#persist();
      return current;
    }
    const next = EngineeringExecutionStateSchema.parse({
      status: input.status,
      backend: current.backend,
      generation: current.generation + 1,
      changedAt: input.now.toISOString(),
      changedBy: input.actor,
    });
    this.#executionByTenant.set(input.tenantId, next);
    if (next.status === "stopped") {
      const events: EngineeringEventSummary[] = [];
      for (const [key, task] of this.#tasks.entries()) {
        if (task.tenantId !== input.tenantId || task.lease === null || terminalStatuses.has(task.operation.status)) {
          continue;
        }
        this.#tasks.set(key, blockedTask(task, input.now));
        events.push(
          engineeringEvent({
            taskId: task.operation.id,
            type: "WORKFLOW_BLOCKED",
            occurredAt: input.now.toISOString(),
            summary: "Execution was stopped by a tenant administrator; the active worker lease was cancelled.",
            payload: { reason: "execution-stopped" },
          }),
        );
      }
      await this.#recordEvents(input.tenantId, events);
    }
    await this.#persist();
    return next;
  }

  public async setExecutionBackend(input: {
    tenantId: string;
    actor: string;
    backend: EngineeringExecutionBackend;
    now: Date;
  }): Promise<EngineeringExecutionBackendChangeResult> {
    const current = this.#executionState(input.tenantId);
    if (current.status === "running") {
      return { kind: "execution-running", execution: current };
    }
    if (current.backend === input.backend) {
      return { kind: "updated", execution: current };
    }
    const execution = EngineeringExecutionStateSchema.parse({
      status: "stopped",
      backend: input.backend,
      generation: current.generation + 1,
      changedAt: input.now.toISOString(),
      changedBy: input.actor,
    });
    this.#executionByTenant.set(input.tenantId, execution);
    await this.#persist();
    return { kind: "updated", execution };
  }

  public async permitsExecution(input: {
    tenantId: string;
    taskId: string;
    leaseId: string;
    executionGeneration: number;
    now: Date;
  }): Promise<boolean> {
    const key = taskKey(input.tenantId, input.taskId);
    const task = this.#tasks.get(key);
    if (task === undefined) return false;
    const lease = this.#currentLease(task, input);
    if (lease === undefined) return false;
    // The orchestrator asks for a permit while it waits, so this doubles as its heartbeat.
    const renewed = renewedLease(lease, input.now);
    if (renewed !== lease) {
      this.#tasks.set(key, { ...task, lease: renewed });
      await this.#persistOrReport();
    }
    return true;
  }

  #currentLease(
    task: StoredEngineeringTask,
    input: {
      readonly tenantId: string;
      readonly leaseId: string;
      readonly executionGeneration: number;
      readonly now: Date;
    },
  ): ActiveLease | undefined {
    const execution = this.#executionState(input.tenantId);
    if (
      task.lease === null ||
      !isSameLease(task.lease, input) ||
      task.lease.expiresAt < input.now.getTime() ||
      execution.status !== "running" ||
      execution.generation !== input.executionGeneration
    ) {
      return undefined;
    }
    return task.lease;
  }

  #blockAbandonedTask(
    key: string,
    task: StoredEngineeringTask,
    now: Date,
  ): EngineeringEventSummary {
    const detail = `The orchestrator lost this task ${task.leaseAttempts} times before it finished. Check the orchestrator log, then submit the task again.`;
    const blocked = blockedTask(task, now);
    this.#tasks.set(key, {
      ...blocked,
      operation: EngineeringOperationSummarySchema.parse({
        ...blocked.operation,
        evidence: [
          ...blocked.operation.evidence,
          {
            requirementId: null,
            check: "Orchestrator lease",
            outcome: "blocked",
            detail,
            primaryAgentId: null,
            attributionConfidence: null,
          },
        ].slice(-50),
      }),
    });
    return engineeringEvent({
      taskId: task.operation.id,
      type: "WORKFLOW_BLOCKED",
      occurredAt: now.toISOString(),
      summary: detail,
      payload: { reason: "lease-attempts-exhausted", attempts: task.leaseAttempts },
    });
  }

  async #persist(): Promise<void> {
    await this.options.persistence?.save(() => ({
      executions: [...this.#executionByTenant].map(([tenantId, execution]) => ({
        tenantId,
        execution,
      })),
      tasks: [...this.#tasks.values()].map((task) => ({
        ...task,
        recentEventIds: [...task.recentEventIds],
      })),
    }));
  }

  /** A full disk must not cancel running work. Memory stays correct and the next save repeats it. */
  async #persistOrReport(): Promise<void> {
    try {
      await this.#persist();
    } catch (error: unknown) {
      this.#report("The engineering task snapshot could not be saved", error);
    }
  }

  #report(message: string, error: unknown): void {
    this.options.onPersistenceError?.(
      `${message}: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }

  async #recordEvents(tenantId: string, events: readonly EngineeringEventSummary[]): Promise<void> {
    this.#prependEvents(tenantId, events);
    await this.journal?.append({ tenantId, events }).catch((error: unknown) => {
      this.#report("Engineering events could not be written to the journal", error);
    });
  }

  #prependEvents(tenantId: string, events: readonly EngineeringEventSummary[]): void {
    if (events.length === 0) return;
    this.#eventsByTenant.set(tenantId, [
      ...[...events].sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt)),
      ...(this.#eventsByTenant.get(tenantId) ?? []),
    ].slice(0, 100));
  }

  #executionState(tenantId: string): EngineeringExecutionState {
    return this.#executionByTenant.get(tenantId) ?? defaultExecutionState;
  }
}

/**
 * Opens the store on a directory, so tasks and their audit events both survive a restart.
 * Fails while another process uses the directory: each would erase the other's tasks.
 */
export async function openFileEngineeringTaskStore(input: {
  readonly directory: string;
  readonly onWarning: (message: string) => void;
}): Promise<EngineeringTaskStore> {
  await lockDirectory(input);
  const persistence = new FileEngineeringTaskSnapshot(
    join(input.directory, "engineering-tasks.json"),
  );
  const { snapshot, warning } = await persistence.load();
  if (warning !== undefined) input.onWarning(warning);
  return new InMemoryEngineeringTaskStore(
    new FileEngineeringEventJournal(join(input.directory, "engineering-events.jsonl")),
    { persistence, restored: snapshot, onPersistenceError: input.onWarning },
  );
}

async function lockDirectory(input: {
  readonly directory: string;
  readonly onWarning: (message: string) => void;
}): Promise<void> {
  try {
    await mkdir(input.directory, { recursive: true });
    await acquireProcessLock(join(input.directory, "engineering-tasks.lock"));
  } catch (cause: unknown) {
    // Where no lock can be written, no process can save tasks either.
    if (!["EACCES", "EPERM", "EROFS"].includes(errorCode(cause) ?? "")) throw cause;
    input.onWarning("The engineering task directory is read-only, so tasks will not survive a restart.");
  }
}

function isSameLease(
  lease: LeaseIdentity | null,
  input: { readonly leaseId: string; readonly executionGeneration: number },
): boolean {
  return (
    lease !== null &&
    lease.id === input.leaseId &&
    lease.executionGeneration === input.executionGeneration
  );
}

function renewedLease(lease: ActiveLease, now: Date): ActiveLease {
  const remaining = lease.expiresAt - now.getTime();
  return remaining > lease.durationMs * RENEWAL_THRESHOLD
    ? lease
    : { ...lease, expiresAt: now.getTime() + lease.durationMs };
}

function blockedTask(task: StoredEngineeringTask, now: Date): StoredEngineeringTask {
  return {
    ...task,
    operation: EngineeringOperationSummarySchema.parse({
      ...task.operation,
      status: "blocked",
      updatedAt: now.toISOString(),
      safety: { status: "blocked", findings: task.operation.safety.findings },
      sandbox: { ...task.operation.sandbox, status: "blocked" },
    }),
    lease: null,
  };
}

function deduplicateEvents(events: readonly EngineeringEventSummary[]): EngineeringEventSummary[] {
  const seen = new Set<string>();
  return [...events]
    .sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt))
    .filter((event) => {
      if (seen.has(event.id)) return false;
      seen.add(event.id);
      return true;
    });
}

function taskKey(tenantId: string, taskId: string): string {
  return `${tenantId}\u0000${taskId}`;
}

export function engineeringEvent(input: {
  taskId: string;
  type: EngineeringEventType;
  occurredAt: string;
  summary: string;
  payload?: unknown;
}): EngineeringEventSummary {
  return EngineeringEventSummarySchema.parse({
    id: `engineering-event-${randomUUID()}`,
    taskId: input.taskId,
    type: input.type,
    occurredAt: input.occurredAt,
    summary: input.summary,
    payloadDigest: payloadDigest(input.payload ?? {}),
  });
}
