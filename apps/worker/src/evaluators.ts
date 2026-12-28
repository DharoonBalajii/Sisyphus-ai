import { spawn, type ChildProcess } from "node:child_process";

import { z } from "zod";

import type {
  DeterministicCheckResult,
  EvaluationFinding,
} from "@sisyphus/domain";
import type {
  DeterministicEvaluationInput,
  DeterministicEvaluator,
  EvaluationInput,
} from "@sisyphus/kernel";
import type { EvaluationEvidenceCollector } from "./evaluation-evidence.js";

const DEFAULT_MAXIMUM_EVIDENCE_CHARACTERS = 128_000;
const TERMINATION_GRACE_MILLISECONDS = 250;

/**
 * The longest total run time that lets every check report its own result, timeout included,
 * before the evaluation deadline ends the grading as inconclusive.
 */
export function maximumTotalCheckMilliseconds(input: {
  readonly evaluationDeadlineMilliseconds: number;
  readonly checkCount: number;
}): number {
  return (
    input.evaluationDeadlineMilliseconds -
    (input.checkCount + 1) * TERMINATION_GRACE_MILLISECONDS
  );
}

export const CommandEvaluatorInputSchema = z.object({
  id: z.string().trim().min(1),
  executable: z.string().trim().min(1),
  arguments: z.array(z.string()),
  workingDirectory: z.string().trim().min(1),
  timeoutMilliseconds: z.number().int().positive().max(10 * 60_000),
  maximumEvidenceCharacters: z
    .number()
    .int()
    .positive()
    .max(1_000_000)
    .optional(),
});

export type CommandEvaluatorInput = z.input<typeof CommandEvaluatorInputSchema>;

interface CommandOutcome {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly timedOut: boolean;
  readonly startError?: string;
}

const subprocessEnvironmentKeys = [
  "COMSPEC",
  "HOME",
  "LANG",
  "LC_ALL",
  "NO_COLOR",
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "WINDIR",
] as const;

function subprocessEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of subprocessEnvironmentKeys) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

// A check such as "pnpm test" starts further processes, so signal the whole group.
function signalProcessTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform === "win32" || child.pid === undefined) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

async function runCommand(
  input: z.output<typeof CommandEvaluatorInputSchema>,
  abortSignal: AbortSignal | undefined,
): Promise<CommandOutcome> {
  return new Promise((resolve) => {
    let output = "";
    let outputTruncated = false;
    let timedOut = false;
    const notStarted = (error: unknown): void =>
      resolve({
        exitCode: null,
        signal: null,
        output,
        outputTruncated,
        timedOut: false,
        startError: error instanceof Error ? error.message : "unknown start error",
      });
    let child: ChildProcess;
    try {
      child = spawn(input.executable, input.arguments, {
        cwd: input.workingDirectory,
        env: subprocessEnvironment(),
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error: unknown) {
      notStarted(error);
      return;
    }
    const append = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      const maximumCharacters =
        input.maximumEvidenceCharacters ??
        DEFAULT_MAXIMUM_EVIDENCE_CHARACTERS;
      const remaining = maximumCharacters - output.length;
      if (remaining <= 0) {
        outputTruncated = true;
        return;
      }
      output += text.slice(0, remaining);
      if (text.length > remaining) outputTruncated = true;
    };
    // Without free file descriptors the child has no output streams at all.
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    let forcedKill: ReturnType<typeof setTimeout> | undefined;
    const terminate = (): void => {
      if (timedOut) return;
      timedOut = true;
      signalProcessTree(child, "SIGTERM");
      forcedKill = setTimeout(() => {
        signalProcessTree(child, "SIGKILL");
        // "close" waits for every holder of these pipes, even one that left the group.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, TERMINATION_GRACE_MILLISECONDS);
    };
    const timeout = setTimeout(terminate, input.timeoutMilliseconds);
    timeout.unref();
    const settle = (): void => {
      clearTimeout(timeout);
      clearTimeout(forcedKill);
      abortSignal?.removeEventListener("abort", terminate);
    };
    child.on("error", (error) => {
      if (child.pid !== undefined) return;
      settle();
      notStarted(error);
    });
    child.once("close", (exitCode, signal) => {
      settle();
      resolve({ exitCode, signal, output, outputTruncated, timedOut });
    });
    if (abortSignal?.aborted === true) terminate();
    else abortSignal?.addEventListener("abort", terminate, { once: true });
  });
}

export class CommandEvaluator implements DeterministicEvaluator {
  readonly id: string;
  readonly #input: z.output<typeof CommandEvaluatorInputSchema>;
  readonly #evidenceCollector: EvaluationEvidenceCollector;
  readonly #onError: (error: unknown) => void;

  constructor(input: {
    readonly configuration: CommandEvaluatorInput;
    readonly evidenceCollector: EvaluationEvidenceCollector;
    readonly onError?: ((error: unknown) => void) | undefined;
  }) {
    this.#input = CommandEvaluatorInputSchema.parse(input.configuration);
    this.#evidenceCollector = input.evidenceCollector;
    this.#onError = input.onError ?? (() => undefined);
    this.id = this.#input.id;
  }

  async evaluate(input: DeterministicEvaluationInput): Promise<DeterministicCheckResult> {
    const outcome = await runCommand(this.#input, input.signal);
    this.#evidenceCollector.capture({
      kind: "deterministic-command",
      eventId: input.observation.eventId,
      checkId: this.id,
      executable: this.#input.executable,
      arguments: this.#input.arguments,
      workingDirectory: this.#input.workingDirectory,
      timeoutMilliseconds: this.#input.timeoutMilliseconds,
      outcome,
    });
    // The agent cannot repair the worker's configuration. The engine turns a thrown error into an
    // inconclusive result, which costs neither a retry nor a mark against a skill.
    if (outcome.startError !== undefined) {
      this.#onError(
        new Error(
          `Check "${this.id}" could not start: ${outcome.startError} (executable "${this.#input.executable}", working directory "${this.#input.workingDirectory}").`,
        ),
      );
      // This text can reach the control plane, so it names no local path.
      throw new Error(
        `the "${this.id}" check could not start, which is a setup problem and not a result. Make sure that its executable and workingDirectory in the worker policy exist and can be used; the worker log names both.`,
      );
    }
    if (outcome.exitCode === 0 && !outcome.timedOut) {
      return { kind: "pass", checkId: this.id };
    }
    const reason = outcome.timedOut
      ? `timed out after ${this.#input.timeoutMilliseconds} ms`
      : outcome.exitCode !== null
        ? `exited with code ${outcome.exitCode}`
        : outcome.signal !== null
          ? `terminated by signal ${outcome.signal}`
          : "failed with an unknown process status";
    return {
      kind: "fail",
      checkId: this.id,
      findings: [
        {
          criterion: this.id,
          message: `Configured ${this.id} check ${reason}.`,
          correction: `Inspect encrypted local evidence for event ${input.observation.eventId}, fix the reported ${this.id} failures, and rerun the check.`,
          evidence: [
            `encryptedLocalEvidenceEvent=${input.observation.eventId}`,
            `exitCode=${outcome.exitCode ?? "unavailable"}`,
            `signal=${outcome.signal ?? "unavailable"}`,
            `capturedOutputCharacters=${outcome.output.length}`,
            `outputTruncated=${outcome.outputTruncated}`,
          ],
        },
      ],
    };
  }
}

export const CompletionGuardInputSchema = z.object({
  maximumOutputTokens: z.number().int().positive().optional(),
  requiredEvidencePatterns: z.array(z.string().trim().min(1)).default([]),
});

export type CompletionGuardInput = z.input<typeof CompletionGuardInputSchema>;

export class CompletionGuardEvaluator implements DeterministicEvaluator {
  readonly id = "completion-guards";
  readonly #input: z.output<typeof CompletionGuardInputSchema>;

  constructor(input: CompletionGuardInput) {
    this.#input = CompletionGuardInputSchema.parse(input);
  }

  async evaluate(input: EvaluationInput): Promise<DeterministicCheckResult> {
    const findings: EvaluationFinding[] = [];
    if (input.observation.output.trim() === "") {
      findings.push({
        criterion: "nonempty-output",
        message: "The agent completed without an output.",
        correction: "Return a concrete completion summary and verification evidence.",
        evidence: [],
      });
    }
    if (
      this.#input.maximumOutputTokens !== undefined &&
      input.observation.tokenUsage.kind !== "unavailable" &&
      input.observation.tokenUsage.outputTokens > this.#input.maximumOutputTokens
    ) {
      findings.push({
        criterion: "output-token-limit",
        message: `Output used ${input.observation.tokenUsage.outputTokens} tokens; the limit is ${this.#input.maximumOutputTokens}.`,
        correction: "Remove redundant output while preserving the required result and evidence.",
        evidence: [`reported output tokens: ${input.observation.tokenUsage.outputTokens}`],
      });
    }
    const normalizedOutput = input.observation.output.toLocaleLowerCase("en");
    for (const pattern of this.#input.requiredEvidencePatterns) {
      if (normalizedOutput.includes(pattern.toLocaleLowerCase("en"))) continue;
      findings.push({
        criterion: "verification-evidence",
        message: `Completion did not contain required evidence: ${pattern}.`,
        correction: `Run the verification and include evidence matching "${pattern}".`,
        evidence: [],
      });
    }
    if (findings.length === 0) return { kind: "pass", checkId: this.id };
    return { kind: "fail", checkId: this.id, findings };
  }
}
