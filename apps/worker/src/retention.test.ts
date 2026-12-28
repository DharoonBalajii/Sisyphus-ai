import { mkdtemp, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  RootStopObservationSchema,
  createSkillVersionId,
  createTimestamp,
  parseEvaluationConstraint,
} from "@sisyphus/domain";
import { createSupervisionKernel } from "@sisyphus/kernel";
import { afterEach, describe, expect, it } from "vitest";

import { LocalEvidenceBroker } from "./evidence-broker.js";
import { EncryptedEvidenceVault } from "./evidence-vault.js";
import { LocalJournal } from "./journal.js";
import { LocalRetention } from "./retention.js";
import { SQLiteSupervisionStore } from "./sqlite-store.js";

const DAY = 24 * 60 * 60 * 1_000;
const digest = "a".repeat(64);
const skillVersionId = createSkillVersionId("skill-1@1.0.0");
const supported = { kind: "supported" } as const;

describe("LocalRetention", () => {
  const closing: (() => void)[] = [];

  afterEach(() => {
    for (const close of closing.splice(0)) close();
  });

  async function setup(
    options: { uploadsExpected?: boolean; maximumEvidenceBytes?: number } = {},
  ) {
    const directory = await mkdtemp(join(tmpdir(), "sisyphus-retention-"));
    const databasePath = join(directory, "metadata.sqlite");
    const evidenceDirectory = join(directory, "evidence");
    const journal = new LocalJournal({ path: databasePath });
    const store = new SQLiteSupervisionStore({ path: databasePath });
    const vault = new EncryptedEvidenceVault({
      directory: evidenceDirectory,
      key: new Uint8Array(32),
    });
    const kernel = createSupervisionKernel({
      store,
      deterministicEvaluators: [
        {
          id: "tests",
          evaluate: async () => ({
            kind: "fail",
            checkId: "tests",
            findings: [
              { criterion: "tests", message: "Failed.", correction: "Fix it.", evidence: [] },
            ],
          }),
        },
      ],
    });
    const retention = new LocalRetention({
      databasePath,
      vault,
      limits: {
        maximumAgeDays: 30,
        maximumEvidenceMegabytes: (options.maximumEvidenceBytes ?? 1_000_000) / (1_024 * 1_024),
      },
      uploadsExpected: options.uploadsExpected ?? true,
    });
    const database = new DatabaseSync(databasePath);
    closing.push(() => {
      for (const connection of [retention, journal, store, database]) connection.close();
    });

    async function age(path: string, days: number): Promise<void> {
      const moment = new Date(Date.now() - days * DAY);
      await utimes(path, moment, moment);
    }

    async function record(
      eventId: string,
      input: { days: number; uploaded?: boolean; characters?: number },
    ) {
      const evidence = await vault.store({
        evidence: "x".repeat(input.characters ?? 10),
        redactedExcerpt: "",
      });
      const recorded = journal.recordDecision({
        eventId,
        envelopeDigest: digest,
        receivedAt: new Date().toISOString(),
        decision: { kind: "tool-result-decision" },
        evidence,
        cloudEvent: { eventId },
      });
      if (input.uploaded !== false) journal.acknowledge(recorded.outboxId);
      const createdAt = new Date(Date.now() - input.days * DAY).toISOString();
      database
        .prepare("UPDATE decisions SET created_at = ? WHERE event_id = ?")
        .run(createdAt, eventId);
      await age(join(evidenceDirectory, `${evidence.handle}.evidence`), input.days);
      return recorded;
    }

    /** A completion the kernel counts against the skill, as in a real turn. */
    async function failedCompletion(turn: string): Promise<void> {
      await kernel.supervise(
        RootStopObservationSchema.parse({
          kind: "root-stop",
          eventId: `stop-${turn}`,
          workItemId: `work-${turn}`,
          retryBudgetId: `budget-${turn}`,
          runId: `run-${turn}`,
          occurredAt: "2026-08-29T10:00:00.000Z",
          adapterVersion: "adapter-1",
          runtimeInstallation: { adapterInstallationId: "installation-1", profile: "local" },
          capabilities: {
            runtime: "codex",
            runtimeVersion: "0.1.0",
            promptInterception: supported,
            skillSelectionControl: supported,
            rootStopContinuation: supported,
            subagentStopContinuation: supported,
            toolPrevention: supported,
            toolObservation: supported,
            stableTokenUsage: supported,
            localEvidenceAccess: supported,
          },
          identity: { sessionId: "session-1", agent: { kind: "root", agentId: "agent-1" } },
          output: "Done.",
          attribution: {
            kind: "verified",
            skillVersionId,
            activationLeaseId: "lease-1",
            method: "activation-marker",
          },
          tokenUsage: { kind: "unavailable" },
        }),
        parseEvaluationConstraint({
          policyId: "policy-1",
          policyVersionId: "policy-version-1",
          retryLimit: 0,
          requiredCapabilities: [],
          skillCandidates: [],
          toolPolicy: { kind: "allow" },
        }),
      );
    }

    const events = () =>
      database
        .prepare("SELECT event_id FROM decisions ORDER BY event_id")
        .all()
        .map((row) => row["event_id"]);
    const count = (table: string) =>
      database.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.["total"];
    return {
      age,
      count,
      evidenceDirectory,
      events,
      failedCompletion,
      journal,
      kernel,
      record,
      retention,
      vault,
    };
  }

  it("removes uploaded decisions and their evidence after the age limit", async () => {
    const { count, evidenceDirectory, events, journal, record, retention } = await setup();
    await record("old", { days: 31 });
    await record("recent", { days: 29 });
    journal.recordCompletionAttempt({
      eventId: "old",
      runId: "run-1",
      workItemId: "work-1",
      retryBudgetId: "budget-1",
    });

    await expect(retention.sweep()).resolves.toEqual({
      removedDecisions: 1,
      removedEvidenceFiles: 1,
      bytesOverLimit: 0,
    });
    expect(events()).toEqual(["recent"]);
    expect(await readdir(evidenceDirectory)).toHaveLength(1);
    expect(count("event_receipts")).toBe(1);
    expect(count("completion_attempts")).toBe(0);
  });

  it("keeps old records that wait for an upload or were rejected by the control plane", async () => {
    const { evidenceDirectory, events, journal, record, retention } = await setup({
      maximumEvidenceBytes: 1,
    });
    await record("pending", { days: 400, uploaded: false });
    const rejected = await record("rejected", { days: 400, uploaded: false });
    journal.rejectOutboxRecord({ id: rejected.outboxId, reason: "HTTP 422" });

    const report = await retention.sweep();

    expect(report).toMatchObject({ removedDecisions: 0, removedEvidenceFiles: 0 });
    expect(report.bytesOverLimit).toBeGreaterThan(0);
    expect(events()).toEqual(["pending", "rejected"]);
    expect(await readdir(evidenceDirectory)).toHaveLength(2);
  });

  it("keeps the whole turn behind a quarantine until the skill is restored", async () => {
    const { count, events, failedCompletion, kernel, record, retention } = await setup({
      maximumEvidenceBytes: 1,
    });
    for (let turn = 0; turn < 10; turn += 1) {
      await failedCompletion(String(turn));
      await record(`stop-${turn}`, { days: 60 });
    }
    await record("unrelated", { days: 60 });
    expect((await kernel.getSkillStanding(skillVersionId)).disposition).toBe("quarantined");

    await expect(retention.sweep()).resolves.toMatchObject({ removedDecisions: 1 });
    expect(events()).not.toContain("unrelated");
    expect(events()).toHaveLength(10);

    await kernel.restoreSkill({
      skillVersionId,
      restoredAt: createTimestamp("2026-08-30T10:00:00.000Z"),
      reason: "Reviewed.",
    });
    await expect(retention.sweep()).resolves.toMatchObject({ removedDecisions: 10 });
    expect(count("kernel_decisions")).toBe(0);
    expect(count("kernel_skill_completions")).toBe(10);
  });

  it("removes the oldest evidence first when all of it is too large", async () => {
    const { events, journal, record, retention, vault } = await setup({
      maximumEvidenceBytes: 2_500,
    });
    await record("first", { days: 3, characters: 1_000 });
    await record("second", { days: 2, characters: 1_000 });
    await record("third", { days: 1, characters: 1_000 });

    await expect(retention.sweep()).resolves.toEqual({
      removedDecisions: 0,
      removedEvidenceFiles: 1,
      bytesOverLimit: 0,
    });
    const broker = new LocalEvidenceBroker({ journal, vault });
    expect(events()).toEqual(["first", "second", "third"]);
    await expect(broker.evidenceFor("first")).resolves.toBeUndefined();
    await expect(broker.evidenceFor("second")).resolves.toMatchObject({ eventId: "second" });
    await expect(retention.sweep()).resolves.toMatchObject({ removedEvidenceFiles: 0 });
  });

  it("limits evidence without a control plane but keeps the records it could still upload", async () => {
    const { evidenceDirectory, events, journal, record, retention } = await setup({
      uploadsExpected: false,
    });
    await record("old", { days: 31, uploaded: false });
    await record("recent", { days: 29, uploaded: false });

    await expect(retention.sweep()).resolves.toMatchObject({
      removedDecisions: 0,
      removedEvidenceFiles: 1,
    });
    expect(events()).toEqual(["old", "recent"]);
    expect(journal.pendingOutbox()).toHaveLength(2);
    expect(await readdir(evidenceDirectory)).toHaveLength(1);
  });

  it("removes old files that no decision refers to and leaves new ones alone", async () => {
    const { age, evidenceDirectory, retention, vault } = await setup();
    const abandoned = await vault.store({ evidence: "lost", redactedExcerpt: "" });
    const inProgress = await vault.store({ evidence: "being recorded", redactedExcerpt: "" });
    const halfWritten = join(evidenceDirectory, `${abandoned.handle}.evidence.1.tmp`);
    await writeFile(halfWritten, "partial");
    await age(join(evidenceDirectory, `${abandoned.handle}.evidence`), 31);
    await age(halfWritten, 31);

    await retention.sweep();

    expect(await readdir(evidenceDirectory)).toEqual([`${inProgress.handle}.evidence`]);
  });

  it("continues the disposition revisions of a skill after removing old decisions", async () => {
    const { journal, record, retention } = await setup();
    await record("old", { days: 31 });
    expect(journal.recordLocalDispositionRevision({ eventId: "old", skillVersionId })).toBe(1);

    await retention.sweep();

    expect(journal.recordLocalDispositionRevision({ eventId: "new", skillVersionId })).toBe(2);
  });
});
