import {
  DeterministicCheckResultSchema,
  JudgeResultSchema,
  createEvaluationId,
  createTimestamp,
  type EvaluationAssessment,
  type EvaluationConstraint,
  type EvaluationFinding,
  type JudgeResult,
  type StopObservation,
} from "@sisyphus/domain";

import type {
  AdvisoryResultPort,
  DeterministicEvaluator,
  EvaluationJudge,
} from "./ports.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown evaluator error";
}

export const DEFAULT_JUDGE_TIMEOUT_MILLISECONDS = 8_000;

const DEADLINE_EXPIRED = Symbol("evaluation deadline expired");

interface Deadline {
  readonly signal: AbortSignal;
  readonly expired: Promise<typeof DEADLINE_EXPIRED>;
  clear(): void;
}

function startDeadline(milliseconds: number): Deadline {
  const controller = new AbortController();
  let handle: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof DEADLINE_EXPIRED>((resolve) => {
    handle = setTimeout(() => {
      resolve(DEADLINE_EXPIRED);
      controller.abort();
    }, milliseconds);
  });
  return { signal: controller.signal, expired, clear: () => clearTimeout(handle) };
}

export class EvaluationEngine {
  readonly #deterministicEvaluators: readonly DeterministicEvaluator[];
  readonly #judge: EvaluationJudge | undefined;
  readonly #judgeTimeoutMs: number;
  readonly #advisoryResults: AdvisoryResultPort | undefined;
  readonly #now: () => Date;

  constructor(input: {
    readonly deterministicEvaluators?: readonly DeterministicEvaluator[] | undefined;
    readonly judge?: EvaluationJudge | undefined;
    readonly judgeTimeoutMs?: number | undefined;
    readonly advisoryResults?: AdvisoryResultPort | undefined;
    readonly now?: (() => Date) | undefined;
  }) {
    this.#deterministicEvaluators = input.deterministicEvaluators ?? [];
    this.#judge = input.judge;
    this.#judgeTimeoutMs =
      input.judgeTimeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MILLISECONDS;
    this.#advisoryResults = input.advisoryResults;
    this.#now = input.now ?? (() => new Date());
    if (!Number.isFinite(this.#judgeTimeoutMs) || this.#judgeTimeoutMs <= 0) {
      throw new Error("judgeTimeoutMs must be a positive finite number");
    }
  }

  async evaluate(
    observation: StopObservation,
    constraint: EvaluationConstraint,
  ): Promise<EvaluationAssessment> {
    if (
      observation.output.trim() === "" &&
      observation.capabilities.localEvidenceAccess.kind !== "supported"
    ) {
      return {
        kind: "inconclusive",
        reason: "runtime did not provide completion output evidence",
      };
    }
    // Checks and judge share one deadline. The hook stops listening shortly after it, and a
    // retry the hook never receives would still use up the retry budget.
    const deadline = startDeadline(this.#judgeTimeoutMs);
    try {
      return await this.#evaluateWithin(deadline, observation, constraint);
    } finally {
      deadline.clear();
    }
  }

  async #evaluateWithin(
    deadline: Deadline,
    observation: StopObservation,
    constraint: EvaluationConstraint,
  ): Promise<EvaluationAssessment> {
    const findings: EvaluationFinding[] = [];
    for (const evaluator of this.#deterministicEvaluators) {
      try {
        const candidate = await Promise.race([
          evaluator.evaluate({ observation, constraint, signal: deadline.signal }),
          deadline.expired,
        ]);
        if (candidate === DEADLINE_EXPIRED) {
          return {
            kind: "inconclusive",
            reason: `deterministic evaluator ${evaluator.id} exceeded the ${this.#judgeTimeoutMs}ms evaluation deadline`,
          };
        }
        const result = DeterministicCheckResultSchema.parse(candidate);
        if (result.checkId !== evaluator.id) {
          return {
            kind: "inconclusive",
            reason: `deterministic evaluator ${evaluator.id} returned result for ${result.checkId}`,
          };
        }
        if (result.kind === "fail") findings.push(...result.findings);
      } catch (error: unknown) {
        return {
          kind: "inconclusive",
          reason: `deterministic evaluator ${evaluator.id} failed: ${errorMessage(error)}`,
        };
      }
    }

    if (findings.length > 0) return { kind: "fail", findings };
    if (this.#judge === undefined) return { kind: "pass" };

    try {
      const judge = this.#judge;
      const evaluation = judge
        .evaluate({ observation, constraint })
        .then((result): { readonly kind: "result"; readonly result: JudgeResult } => ({
          kind: "result",
          result,
        }));
      const invocation = await Promise.race([evaluation, deadline.expired]);
      if (invocation === DEADLINE_EXPIRED) {
        void evaluation
          .then(({ result }) => this.#recordLateAdvisory(observation, constraint, result))
          .catch(() => undefined);
        return {
          kind: "inconclusive",
          reason: `judge exceeded ${this.#judgeTimeoutMs}ms deadline`,
        };
      }
      const result = JudgeResultSchema.parse(
        invocation.result,
      );
      switch (result.kind) {
        case "pass":
          if (
            constraint.passThreshold !== undefined &&
            result.score < constraint.passThreshold
          ) {
            return {
              kind: "fail",
              score: result.score,
              findings: [
                {
                  criterion: "score-threshold",
                  message: `Judge score ${result.score} is below the required threshold ${constraint.passThreshold}.`,
                  correction: "Address the judge criteria and return a result that meets the policy threshold.",
                  evidence: [`score=${result.score}`, `threshold=${constraint.passThreshold}`],
                },
              ],
            };
          }
          return { kind: "pass", score: result.score };
        case "fail":
          return { kind: "fail", findings: result.findings, score: result.score };
        case "inconclusive":
          return { kind: "inconclusive", reason: result.reason };
        case "late":
          return {
            kind: "inconclusive",
            reason: "judge result arrived after the deadline",
            advisory: {
              receivedAt: result.receivedAt,
              result: result.advisory,
            },
          };
        default: {
          const exhaustive: never = result;
          return exhaustive;
        }
      }
    } catch (error: unknown) {
      return { kind: "inconclusive", reason: `judge failed: ${errorMessage(error)}` };
    }
  }

  async #recordLateAdvisory(
    observation: StopObservation,
    constraint: EvaluationConstraint,
    candidate: JudgeResult,
  ): Promise<void> {
    if (this.#advisoryResults === undefined) return;
    const result = JudgeResultSchema.parse(candidate);
    if (result.kind === "inconclusive") return;
    const receivedAt =
      result.kind === "late"
        ? result.receivedAt
        : createTimestamp(this.#now().toISOString());
    const advisory = result.kind === "late" ? result.advisory : result;
    await this.#advisoryResults.record({
      evaluationId: createEvaluationId(
        `evaluation:${observation.eventId}:${constraint.policyVersionId}`,
      ),
      eventId: observation.eventId,
      policyVersionId: constraint.policyVersionId,
      receivedAt,
      advisory,
    });
  }
}
