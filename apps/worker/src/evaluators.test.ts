import { EventEmitter } from "node:events";

import { createInMemoryKernel } from "@sisyphus/kernel";
import { describe, expect, it, vi } from "vitest";

import {
  RootStopObservationSchema,
  parseEvaluationConstraint,
} from "@sisyphus/domain";

import { CommandEvaluator, CompletionGuardEvaluator } from "./evaluators.js";
import { EvaluationEvidenceCollector } from "./evaluation-evidence.js";

const evaluationInput = {
  observation: RootStopObservationSchema.parse({
    kind: "root-stop",
    eventId: "event-1",
    workItemId: "work-1",
    retryBudgetId: "budget-1",
    runId: "run-1",
    occurredAt: "2026-08-29T10:00:00.000Z",
    adapterVersion: "adapter-1",
    runtimeInstallation: {
      adapterInstallationId: "installation-1",
      profile: "local",
    },
    capabilities: {
      runtime: "codex",
      runtimeVersion: "0.1.0",
      promptInterception: { kind: "supported" },
      skillSelectionControl: { kind: "supported" },
      rootStopContinuation: { kind: "supported" },
      subagentStopContinuation: { kind: "supported" },
      toolPrevention: { kind: "supported" },
      toolObservation: { kind: "supported" },
      stableTokenUsage: { kind: "supported" },
      localEvidenceAccess: { kind: "supported" },
    },
    identity: {
      sessionId: "session-1",
      agent: { kind: "root", agentId: "agent-1" },
    },
    output: "Implemented the change. Verification: 14 tests passed.",
    attribution: { kind: "none" },
    tokenUsage: { kind: "reported", inputTokens: 100, outputTokens: 40 },
  }),
  constraint: parseEvaluationConstraint({
    policyId: "policy-1",
    policyVersionId: "policy-version-1",
    requiredCapabilities: [],
    skillCandidates: [],
    toolPolicy: { kind: "allow" },
  }),
};

describe("CommandEvaluator", () => {
  it("passes a successful configured command", async () => {
    const evidenceCollector = new EvaluationEvidenceCollector();
    const evaluator = new CommandEvaluator({
      configuration: {
        id: "tests",
        executable: process.execPath,
        arguments: ["-e", "process.stdout.write('ok')"],
        workingDirectory: process.cwd(),
        timeoutMilliseconds: 2_000,
      },
      evidenceCollector,
    });

    await expect(
      evidenceCollector.collect(() => evaluator.evaluate(evaluationInput)),
    ).resolves.toEqual({
      result: { kind: "pass", checkId: "tests" },
      evidence: [
        expect.objectContaining({
          kind: "deterministic-command",
          checkId: "tests",
          outcome: expect.objectContaining({ output: "ok" }),
        }),
      ],
    });
  });

  it("returns safe retry metadata and captures raw failure evidence", async () => {
    const evidenceCollector = new EvaluationEvidenceCollector();
    const evaluator = new CommandEvaluator({
      configuration: {
        id: "typecheck",
        executable: process.execPath,
        arguments: ["-e", "process.stderr.write('bad type'); process.exit(2)"],
        workingDirectory: process.cwd(),
        timeoutMilliseconds: 2_000,
      },
      evidenceCollector,
    });

    const evaluated = await evidenceCollector.collect(() =>
      evaluator.evaluate(evaluationInput),
    );

    expect(evaluated.result).toMatchObject({
      kind: "fail",
      checkId: "typecheck",
      findings: [
        {
          criterion: "typecheck",
          correction:
            "Inspect encrypted local evidence for event event-1, fix the reported typecheck failures, and rerun the check.",
        },
      ],
    });
    expect(JSON.stringify(evaluated.result)).not.toContain("bad type");
    expect(JSON.stringify(evaluated.result)).toContain(
      "encryptedLocalEvidenceEvent=event-1",
    );
    expect(JSON.stringify(evaluated.evidence)).toContain("bad type");
  });

  it("does not expose worker credentials to evaluated commands", async () => {
    const previous = process.env.SISYPHUS_HOOK_TOKEN;
    process.env.SISYPHUS_HOOK_TOKEN = "worker-secret-that-must-not-cross-the-boundary";
    try {
      const evidenceCollector = new EvaluationEvidenceCollector();
      const evaluator = new CommandEvaluator({
        configuration: {
          id: "secret-boundary",
          executable: process.execPath,
          arguments: [
            "-e",
            "process.stdout.write(process.env.SISYPHUS_HOOK_TOKEN ?? 'absent'); process.exit(2)",
          ],
          workingDirectory: process.cwd(),
          timeoutMilliseconds: 2_000,
        },
        evidenceCollector,
      });

      const evaluated = await evidenceCollector.collect(() =>
        evaluator.evaluate(evaluationInput),
      );

      expect(JSON.stringify(evaluated.result)).not.toContain("absent");
      expect(JSON.stringify(evaluated.evidence)).toContain("absent");
      expect(JSON.stringify(evaluated)).not.toContain(
        "worker-secret-that-must-not-cross-the-boundary",
      );
    } finally {
      if (previous === undefined) delete process.env.SISYPHUS_HOOK_TOKEN;
      else process.env.SISYPHUS_HOOK_TOKEN = previous;
    }
  });
});

describe.skipIf(process.platform === "win32")("CommandEvaluator termination", () => {
  it.each([
    ["ignores SIGTERM", ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"]],
    [
      "leaves a child holding its output",
      [
        "-e",
        "require('node:child_process').spawn('sleep', ['20'], { stdio: 'inherit', detached: true }); setInterval(() => {}, 1000)",
      ],
    ],
  ])("returns soon after the timeout when the command %s", async (_label, arguments_) => {
    const evidenceCollector = new EvaluationEvidenceCollector();
    const evaluator = new CommandEvaluator({
      configuration: {
        id: "stuck",
        executable: process.execPath,
        arguments: arguments_,
        workingDirectory: process.cwd(),
        timeoutMilliseconds: 300,
      },
      evidenceCollector,
    });
    const startedAt = performance.now();

    const evaluated = await evidenceCollector.collect(() => evaluator.evaluate(evaluationInput));

    expect(performance.now() - startedAt).toBeLessThan(3_000);
    expect(JSON.stringify(evaluated.result)).toContain("timed out after 300 ms");
  });

  it("stops the command when the evaluation is aborted", async () => {
    const evidenceCollector = new EvaluationEvidenceCollector();
    const evaluator = new CommandEvaluator({
      configuration: {
        id: "slow",
        executable: process.execPath,
        arguments: ["-e", "setInterval(() => {}, 1000)"],
        workingDirectory: process.cwd(),
        timeoutMilliseconds: 60_000,
      },
      evidenceCollector,
    });

    const evaluated = await evidenceCollector.collect(() =>
      evaluator.evaluate({ ...evaluationInput, signal: AbortSignal.timeout(100) }),
    );

    expect(evaluated.result).toMatchObject({ kind: "fail" });
  });

  it.each([
    ["executable does not exist", "sisyphus-missing-tool", process.cwd(), []],
    ["executable is a directory", process.cwd(), process.cwd(), []],
    ["working directory does not exist", process.execPath, "/sisyphus/missing", ["-e", "0"]],
    ["arguments cannot be passed on", process.execPath, process.cwd(), ["-e", "0\u0000"]],
  ])(
    "reports a setup problem when the %s",
    async (_label, executable, workingDirectory, commandArguments) => {
      const evidenceCollector = new EvaluationEvidenceCollector();
      const logged: unknown[] = [];
      const evaluator = new CommandEvaluator({
        configuration: {
          id: "tests",
          executable,
          arguments: commandArguments,
          workingDirectory,
          timeoutMilliseconds: 2_000,
        },
        evidenceCollector,
        onError: (error) => logged.push(error),
      });

      const evaluated = await evidenceCollector.collect(() =>
        createInMemoryKernel({ deterministicEvaluators: [evaluator] }).supervise(
          evaluationInput.observation,
          evaluationInput.constraint,
        ),
      );

      expect(evaluated.result).toMatchObject({
        kind: "stop-decision",
        action: "allow",
        evaluation: {
          kind: "inconclusive",
          reason: expect.stringContaining('the "tests" check could not start'),
        },
        sanction: { kind: "not-applicable" },
      });
      expect(JSON.stringify(evaluated.result)).not.toContain(workingDirectory);
      expect(String(logged)).toContain(`executable "${executable}"`);
      expect(JSON.stringify(evaluated.evidence)).toContain("startError");
    },
  );

  // Node returns a child without streams when the process has no free file descriptors.
  it("survives a start failure that leaves the child without output streams", async () => {
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      spawn: () => {
        const child = new EventEmitter();
        process.nextTick(() => child.emit("error", new Error("spawn EMFILE")));
        return child;
      },
    }));
    try {
      const { CommandEvaluator: IsolatedEvaluator } = await import("./evaluators.js");
      const evidenceCollector = new EvaluationEvidenceCollector();
      const evaluator = new IsolatedEvaluator({
        configuration: {
          id: "tests",
          executable: process.execPath,
          arguments: [],
          workingDirectory: process.cwd(),
          timeoutMilliseconds: 2_000,
        },
        evidenceCollector,
      });

      await expect(
        evidenceCollector.collect(() => evaluator.evaluate(evaluationInput)),
      ).rejects.toThrow("could not start");
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });
});

describe("CompletionGuardEvaluator", () => {
  it("checks token limits and required verification evidence", async () => {
    const evaluator = new CompletionGuardEvaluator({
      maximumOutputTokens: 20,
      requiredEvidencePatterns: ["tests passed", "typecheck passed"],
    });

    const result = await evaluator.evaluate(evaluationInput);

    expect(result).toMatchObject({ kind: "fail", checkId: "completion-guards" });
    expect(JSON.stringify(result)).toContain("output-token-limit");
    expect(JSON.stringify(result)).toContain("typecheck passed");
  });
});
