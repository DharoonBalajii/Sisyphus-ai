import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileEngineeringEventJournal } from "./engineering-event-journal.js";
import {
  engineeringEvent,
  InMemoryEngineeringTaskStore,
  MAXIMUM_LEASE_ATTEMPTS,
  openFileEngineeringTaskStore,
  type EngineeringTaskLease,
  type EngineeringTaskStore,
} from "./engineering-store.js";

const tenantId = "tenant-test";
const start = Date.parse("2026-08-30T00:00:00.000Z");
const leaseDurationMs = 60_000;
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sisyphus-engineering-store-"));
  directories.push(directory);
  return directory;
}

async function openStore(directory: string, warnings: string[] = []): Promise<EngineeringTaskStore> {
  return openFileEngineeringTaskStore({
    directory,
    onWarning: (message) => warnings.push(message),
  });
}

function at(milliseconds: number): Date {
  return new Date(start + milliseconds);
}

async function startedTask(store: EngineeringTaskStore) {
  const operation = await store.create({
    tenantId,
    actor: "tester",
    request: "Build a simple static landing page with an accessible product heading.",
    now: at(0),
  });
  await store.setExecution({ tenantId, actor: "admin", status: "running", now: at(0) });
  return operation;
}

async function lease(store: EngineeringTaskStore, now: number, leaseId = `lease-${now}`) {
  return store.lease({ tenantId, leaseId, now: at(now), leaseDurationMs });
}

async function requireLease(store: EngineeringTaskStore, now: number): Promise<EngineeringTaskLease> {
  const leased = await lease(store, now);
  if (leased === undefined) throw new Error("The test task was not leased.");
  return leased;
}

function identity(leased: EngineeringTaskLease) {
  return {
    tenantId: leased.tenantId,
    taskId: leased.taskId,
    leaseId: leased.leaseId,
    executionGeneration: leased.executionGeneration,
  };
}

function progressEvent(taskId: string, milliseconds: number) {
  return engineeringEvent({
    taskId,
    type: "AGENT_STARTED",
    occurredAt: at(milliseconds).toISOString(),
    summary: `Agent started at ${milliseconds}.`,
  });
}

describe("engineering lease lifetime", () => {
  it("renews the lease for every accepted update and permit", async () => {
    const store = new InMemoryEngineeringTaskStore();
    await startedTask(store);
    const leased = await requireLease(store, 0);

    await expect(store.permitsExecution({ ...identity(leased), now: at(40_000) })).resolves.toBe(true);
    await expect(
      store.updateLeasedTask({
        ...identity(leased),
        operation: { ...leased.operation, status: "working" },
        events: [],
        now: at(90_000),
      }),
    ).resolves.toBe(true);

    await expect(lease(store, 140_000)).resolves.toBeUndefined();
    await expect(store.permitsExecution({ ...identity(leased), now: at(140_000) })).resolves.toBe(true);
  });

  it("does not let a permit revive an expired lease", async () => {
    const store = new InMemoryEngineeringTaskStore();
    await startedTask(store);
    const leased = await requireLease(store, 0);

    await expect(store.permitsExecution({ ...identity(leased), now: at(60_001) })).resolves.toBe(false);
    await expect(lease(store, 60_002)).resolves.toMatchObject({ taskId: leased.taskId });
  });

  it("blocks a task that keeps losing its worker and continues with the next one", async () => {
    const store = new InMemoryEngineeringTaskStore();
    const crashing = await startedTask(store);
    const next = await store.create({
      tenantId,
      actor: "tester",
      request: "Build another simple static landing page with a product heading.",
      now: at(1),
    });

    for (let attempt = 0; attempt < MAXIMUM_LEASE_ATTEMPTS; attempt += 1) {
      const leased = await lease(store, attempt * (leaseDurationMs + 1));
      expect(leased?.taskId).toBe(crashing.id);
    }
    const afterwards = await lease(store, MAXIMUM_LEASE_ATTEMPTS * (leaseDurationMs + 1));
    expect(afterwards?.taskId).toBe(next.id);

    const dashboard = await store.dashboard({ tenantId, canManageExecution: true });
    expect(dashboard.operations.find((operation) => operation.id === crashing.id)).toMatchObject({
      status: "blocked",
      evidence: [{ check: "Orchestrator lease", outcome: "blocked" }],
    });
    expect(dashboard.events).toContainEqual(
      expect.objectContaining({ taskId: crashing.id, type: "WORKFLOW_BLOCKED" }),
    );
  });

  it("keeps the active lease when an administrator presses start twice", async () => {
    const store = new InMemoryEngineeringTaskStore();
    await startedTask(store);
    const leased = await requireLease(store, 0);

    await expect(
      store.setExecution({ tenantId, actor: "admin", status: "running", now: at(1_000) }),
    ).resolves.toMatchObject({ generation: leased.executionGeneration });
    await expect(store.permitsExecution({ ...identity(leased), now: at(2_000) })).resolves.toBe(true);
  });
});

describe("engineering update idempotency", () => {
  it("records each event once and keeps newer progress when an update is repeated", async () => {
    const directory = await temporaryDirectory();
    const store = await openStore(directory);
    await startedTask(store);
    const leased = await requireLease(store, 0);
    const update = {
      ...identity(leased),
      operation: { ...leased.operation, status: "working" as const },
      events: [progressEvent(leased.taskId, 1_000)],
      now: at(1_000),
    };
    await expect(store.updateLeasedTask(update)).resolves.toBe(true);
    await expect(
      store.updateLeasedTask({
        ...update,
        operation: { ...leased.operation, status: "integrating" },
        events: [progressEvent(leased.taskId, 2_000)],
        now: at(2_000),
      }),
    ).resolves.toBe(true);

    await expect(store.updateLeasedTask({ ...update, now: at(3_000) })).resolves.toBe(true);

    const dashboard = await store.dashboard({ tenantId, canManageExecution: true });
    expect(dashboard.operations[0]?.status).toBe("integrating");
    const journal = await readFile(join(directory, "engineering-events.jsonl"), "utf8");
    expect(journal.trimEnd().split("\n")).toHaveLength(3);
  });

  it("accepts a repeated final update, but nothing new after it", async () => {
    const store = new InMemoryEngineeringTaskStore();
    await startedTask(store);
    const leased = await requireLease(store, 0);
    const final = {
      ...identity(leased),
      operation: { ...leased.operation, status: "approved" as const },
      events: [progressEvent(leased.taskId, 1_000)],
      now: at(1_000),
    };
    await expect(store.updateLeasedTask(final)).resolves.toBe(true);
    await expect(store.updateLeasedTask({ ...final, now: at(2_000) })).resolves.toBe(true);

    await expect(
      store.updateLeasedTask({ ...final, events: [progressEvent(leased.taskId, 3_000)], now: at(3_000) }),
    ).resolves.toBe(false);
    await expect(
      store.updateLeasedTask({
        ...final,
        operation: { ...leased.operation, status: "working" },
        now: at(3_000),
      }),
    ).resolves.toBe(false);
    await expect(
      store.updateLeasedTask({ ...final, leaseId: "another-lease", now: at(3_000) }),
    ).resolves.toBe(false);
  });
});

describe("engineering task durability", () => {
  it("restores tasks, execution state, and the active lease after a restart", async () => {
    const directory = await temporaryDirectory();
    const first = await openStore(directory);
    const operation = await startedTask(first);
    const leased = await requireLease(first, 0);
    const event = progressEvent(leased.taskId, 1_000);
    const update = {
      ...identity(leased),
      operation: { ...leased.operation, status: "working" as const },
      events: [event],
      now: at(1_000),
    };
    await first.updateLeasedTask(update);

    const second = await openStore(directory);
    await expect(second.dashboard({ tenantId, canManageExecution: true })).resolves.toMatchObject({
      execution: { status: "running", generation: leased.executionGeneration },
      operations: [{ id: operation.id, status: "working" }],
    });
    await expect(second.updateLeasedTask({ ...update, now: at(2_000) })).resolves.toBe(true);
    await expect(second.permitsExecution({ ...identity(leased), now: at(3_000) })).resolves.toBe(true);
    await expect(lease(second, 4_000)).resolves.toBeUndefined();
    const journal = await readFile(join(directory, "engineering-events.jsonl"), "utf8");
    expect(journal.split(event.id)).toHaveLength(2);
  });

  it("counts lost leases across restarts", async () => {
    const directory = await temporaryDirectory();
    await startedTask(await openStore(directory));
    for (let attempt = 0; attempt < MAXIMUM_LEASE_ATTEMPTS; attempt += 1) {
      await expect(
        lease(await openStore(directory), attempt * (leaseDurationMs + 1)),
      ).resolves.toBeDefined();
    }
    await expect(
      lease(await openStore(directory), MAXIMUM_LEASE_ATTEMPTS * (leaseDurationMs + 1)),
    ).resolves.toBeUndefined();
  });

  it("starts with a corrupted snapshot and keeps the original for recovery", async () => {
    const directory = await temporaryDirectory();
    await writeFile(join(directory, "engineering-tasks.json"), '{"version":1,"tasks":[{"req', "utf8");
    const warnings: string[] = [];

    const store = await openStore(directory, warnings);
    await startedTask(store);

    expect(warnings).toHaveLength(1);
    const kept = (await readdir(directory)).filter((name) => name.includes(".corrupt-"));
    expect(kept).toHaveLength(1);
    await expect(readFile(join(directory, kept[0] ?? ""), "utf8")).resolves.toBe(
      '{"version":1,"tasks":[{"req',
    );
  });

  it("restores the readable tasks when one record is damaged", async () => {
    const directory = await temporaryDirectory();
    const operation = await startedTask(await openStore(directory));
    const file = join(directory, "engineering-tasks.json");
    const document = JSON.parse(await readFile(file, "utf8")) as { tasks: unknown[] };
    document.tasks.push({ request: "damaged" });
    await writeFile(file, JSON.stringify(document), "utf8");
    const warnings: string[] = [];

    const store = await openStore(directory, warnings);

    expect(warnings).toHaveLength(1);
    await expect(store.dashboard({ tenantId, canManageExecution: true })).resolves.toMatchObject({
      operations: [{ id: operation.id }],
    });
    expect((await readdir(directory)).some((name) => name.includes(".corrupt-"))).toBe(true);
  });

  it("saves every concurrent change and leaves no temporary file", async () => {
    const directory = await temporaryDirectory();
    const store = await openStore(directory);
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        store.create({
          tenantId,
          actor: "tester",
          request: `Build a simple static landing page with product heading number ${index}.`,
          now: at(index),
        }),
      ),
    );
    const document = JSON.parse(
      await readFile(join(directory, "engineering-tasks.json"), "utf8"),
    ) as { tasks: unknown[] };
    expect(document.tasks).toHaveLength(25);
    expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect((await stat(join(directory, "engineering-tasks.json"))).mode & 0o077).toBe(0);
  });

  it("refuses a task it cannot store, but lets running work continue", async () => {
    const reports: string[] = [];
    let failing = false;
    const store = new InMemoryEngineeringTaskStore(undefined, {
      persistence: {
        save: async () => {
          if (failing) throw new Error("no space left on device");
        },
      },
      onPersistenceError: (message) => reports.push(message),
    });
    await startedTask(store);
    const leased = await requireLease(store, 0);
    failing = true;

    await expect(
      store.create({
        tenantId,
        actor: "tester",
        request: "Build a page that cannot be stored on this full disk.",
        now: at(1),
      }),
    ).rejects.toThrow(/no space left/u);
    await expect(
      store.updateLeasedTask({
        ...identity(leased),
        operation: { ...leased.operation, status: "working" },
        events: [],
        now: at(2),
      }),
    ).resolves.toBe(true);

    expect(reports).toHaveLength(1);
    const dashboard = await store.dashboard({ tenantId, canManageExecution: true });
    expect(dashboard.operations).toHaveLength(1);
  });
});

describe("engineering event journal recovery", () => {
  it("keeps the next event readable after an interrupted append", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "events.jsonl");
    const before = progressEvent("task-before", 1);
    await new FileEngineeringEventJournal(file).append({ tenantId, events: [before] });
    await appendFile(file, '{"tenantId":"tenant-test","event":{"id":"half', "utf8");

    const journal = new FileEngineeringEventJournal(file);
    const after = progressEvent("task-after", 2);
    await journal.append({ tenantId, events: [after] });

    await expect(journal.recent({ tenantId, limit: 10 })).resolves.toEqual([after, before]);
  });

  it("replaces the journal in one step when history is cleared", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "events.jsonl");
    const journal = new FileEngineeringEventJournal(file);
    const kept = progressEvent("task-keep", 1);
    await journal.append({ tenantId, events: [kept, progressEvent("task-delete", 2)] });
    const previous = await stat(file);

    await journal.clearPromptHistory({ tenantId, preserveTaskIds: ["task-keep"] });

    expect((await stat(file)).ino).not.toBe(previous.ino);
    await expect(journal.recent({ tenantId, limit: 10 })).resolves.toEqual([kept]);
    expect(await readdir(directory)).toEqual(["events.jsonl"]);
  });
});
