import { CloudSupervisionEnvelopeSchema, type CloudSupervisionEnvelope } from "@sisyphus/domain";
import type { AgentRuntime } from "@sisyphus/ui/contracts";
import { createDemoSnapshot } from "@sisyphus/ui/demo";
import { describe, expect, it } from "vitest";
import type { AuthContext } from "./auth.js";
import { projectAcceptedCloudRecords, roundDashboardRates } from "./projection.js";
import { createInMemoryRepository } from "./repository.js";

const tenantId = "tenant-acme";
const skillVersionId = "skill-sanction-test@1.0.0";
const auth: Extract<AuthContext, { kind: "device" }> = {
  kind: "device",
  tenantId,
  subjectId: "device-delta",
  adapterInstallationId: "installation-codex-local",
  role: "device",
};
const supported = { kind: "supported" } as const;

function completion(input: {
  readonly id: string;
  readonly outcome: "pass" | "terminal-failure";
  readonly occurredAt: string;
  readonly runtime?: AgentRuntime;
  readonly runId?: string;
}): CloudSupervisionEnvelope {
  const runtime = input.runtime ?? "codex";
  const evaluation = {
    evaluationId: `evaluation-${input.id}`,
    policyId: "policy-default",
    policyVersionId: "policy-default@1",
    evaluatorVersion: "sanction-test-1",
    attempts: 1,
    latencyMs: 20,
    cost: { kind: "unavailable" },
  };
  return CloudSupervisionEnvelopeSchema.parse({
    id: `record-${input.id}`,
    eventId: `event-${input.id}`,
    payload: {
      schemaVersion: 1,
      kind: "completion",
      occurredAt: input.occurredAt,
      runId: input.runId ?? `run-${input.id}`,
      workItemId: "work-1",
      project: "sanction-test",
      runtime,
      runtimeVersion: "1.0.0",
      adapterVersion: "0.1.0",
      runtimeInstallation: {
        adapterInstallationId: auth.adapterInstallationId,
        profile: "local",
      },
      capabilities: {
        runtime,
        runtimeVersion: "1.0.0",
        promptInterception: supported,
        skillSelectionControl: supported,
        rootStopContinuation: supported,
        subagentStopContinuation: supported,
        toolPrevention: supported,
        toolObservation: supported,
        stableTokenUsage: supported,
        localEvidenceAccess: supported,
      },
      identity: {
        sessionId: "session-1",
        agent: { kind: "root", agentId: "agent-sanction" },
      },
      enforcement: { kind: "enforced" },
      evidenceDigest: "a".repeat(64),
      redactedExcerpts: [],
      completionKind: "root",
      attribution: {
        kind: "verified",
        skillVersionId,
        activationLeaseId: `lease-${input.id}`,
        method: "activation-marker",
      },
      tokenUsage: { kind: "reported", inputTokens: 100, outputTokens: 50 },
      evaluation:
        input.outcome === "pass"
          ? { ...evaluation, kind: "pass", score: 1 }
          : {
              ...evaluation,
              kind: "terminal-failure",
              score: 0,
              reason: "retries-exhausted",
              findings: [{ criterion: "tests", message: "Tests fail.", correction: "Fix them." }],
            },
      provisionalDisposition: { kind: "none" },
    },
  });
}

function failures(occurredAt: string, runtime?: AgentRuntime): CloudSupervisionEnvelope[] {
  return Array.from({ length: 5 }, (_, index) =>
    completion({
      id: `failure-${index}`,
      outcome: "terminal-failure",
      occurredAt,
      ...(runtime === undefined ? {} : { runtime }),
    }),
  );
}

async function sanctionedSkills(repository: ReturnType<typeof createInMemoryRepository>) {
  const snapshot = await repository.dashboard(tenantId, {});
  return (snapshot?.skills ?? []).filter((skill) => skill.skillVersionId === skillVersionId);
}

describe("team-wide skill sanctions", () => {
  it("cover a runtime that reports the skill for the first time", async () => {
    const repository = createInMemoryRepository();
    await repository.ingestBatch({ auth, records: failures("2026-08-29T10:00:00.000Z") });
    await repository.ingestBatch({
      auth,
      records: Array.from({ length: 6 }, (_, index) =>
        completion({
          id: `second-runtime-${index}`,
          outcome: "pass",
          occurredAt: "2026-08-29T11:00:00.000Z",
          runtime: "claude-code",
        }),
      ),
    });
    expect((await sanctionedSkills(repository)).map((skill) => skill.disposition)).toEqual([
      "quarantined",
      "quarantined",
    ]);

    await repository.restoreSkill({
      tenantId,
      actor: "admin@acme.test",
      skillVersionId,
      reason: "Reviewed after the adapter was corrected.",
    });
    await repository.ingestBatch({
      auth,
      records: [
        completion({
          id: "third-runtime",
          outcome: "pass",
          occurredAt: new Date().toISOString(),
          runtime: "cursor",
        }),
      ],
    });
    expect((await sanctionedSkills(repository)).map((skill) => skill.disposition)).toEqual([
      "probation",
      "probation",
      "probation",
    ]);
  });

  it("survive when the only run of a runtime is replaced by a retry", async () => {
    const repository = createInMemoryRepository();
    const run = (id: string, occurredAt: string) =>
      completion({ id, runId: "run-replaced", outcome: "pass", occurredAt });
    await repository.ingestBatch({ auth, records: failures("2026-08-29T10:00:00.000Z", "cursor") });
    await repository.restoreSkill({
      tenantId,
      actor: "admin@acme.test",
      skillVersionId,
      reason: "Reviewed after the adapter was corrected.",
    });
    await repository.ingestBatch({ auth, records: [run("first-attempt", "2026-08-29T11:00:00.000Z")] });
    await repository.ingestBatch({ auth, records: [run("retry", "2026-08-29T11:05:00.000Z")] });
    expect((await sanctionedSkills(repository)).map((skill) => skill.disposition)).toEqual([
      "probation",
      "probation",
    ]);
  });

  it("restores every runtime row without replacing its own statistics", async () => {
    const repository = createInMemoryRepository();
    await repository.ingestBatch({
      auth,
      records: [
        completion({
          id: "other-runtime",
          outcome: "pass",
          occurredAt: "2026-08-29T09:00:00.000Z",
          runtime: "claude-code",
        }),
        ...failures("2026-08-29T10:00:00.000Z"),
      ],
    });

    await repository.restoreSkill({
      tenantId,
      actor: "admin@acme.test",
      skillVersionId,
      reason: "Reviewed after the adapter was corrected.",
    });

    const skills = await sanctionedSkills(repository);
    expect(skills.map((skill) => skill.disposition)).toEqual(["probation", "probation"]);
    expect(new Map(skills.map((skill) => [skill.runtime, skill.runs]))).toEqual(
      new Map([
        ["codex", 5],
        ["claude-code", 1],
      ]),
    );
  });

  it("does not reuse failures from before a restoration when a device clock runs ahead", async () => {
    const repository = createInMemoryRepository();
    const tomorrow = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    await repository.ingestBatch({ auth, records: failures(tomorrow) });
    await repository.restoreSkill({
      tenantId,
      actor: "admin@acme.test",
      skillVersionId,
      reason: "Reviewed after the adapter was corrected.",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    await repository.ingestBatch({
      auth,
      records: [completion({ id: "after-restoration", outcome: "pass", occurredAt: tomorrow })],
    });

    expect((await sanctionedSkills(repository)).map((skill) => skill.disposition)).toEqual([
      "probation",
    ]);
  });
});

describe("incremental dashboard rates", () => {
  it("keep moving after many runs", () => {
    const records = [
      completion({ id: "first", outcome: "terminal-failure", occurredAt: "2026-08-29T10:00:00.000Z" }),
      ...Array.from({ length: 199 }, (_, index) =>
        completion({ id: `pass-${index}`, outcome: "pass", occurredAt: "2026-08-29T10:00:00.000Z" }),
      ),
    ];
    const snapshot = roundDashboardRates(
      projectAcceptedCloudRecords({
        snapshot: createDemoSnapshot(),
        deviceId: auth.subjectId,
        records,
      }),
    );

    expect(snapshot.agents.find((agent) => agent.name === "agent-sanction")).toMatchObject({
      runs: 200,
      passRate: 99.5,
      averageScore: 99.5,
    });
    expect(
      snapshot.skills.find((skill) => skill.skillVersionId === skillVersionId),
    ).toMatchObject({ passRate: 99.5 });
  });
});
