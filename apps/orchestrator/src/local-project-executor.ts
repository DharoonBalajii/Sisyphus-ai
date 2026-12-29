import { randomUUID } from "node:crypto";
import { agentEnvironment, runProcess, type ProcessResult } from "./connections/process-runner.js";
import type { Command, SystemIsolation } from "./isolation.js";
import { AgentInfrastructureError } from "./failures.js";
import {
  ExecutionResultSchema,
  type ExecutionResult,
  type ProjectExecution,
  type ProjectExecutor,
} from "./execution.js";

export interface LocalProjectOptions {
  readonly repository: string;
  readonly baseRef?: string | undefined;
  /** Commands that prepare the project, such as installing packages. */
  readonly setup: readonly string[];
  /** Commands that must succeed before a result counts as verified. */
  readonly verify: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly environmentPassthrough: readonly string[];
  /** The commands run code that agents wrote. This keeps it inside the merged copy. */
  readonly isolation?: SystemIsolation | undefined;
}

const commandTimeoutMs = 15 * 60_000;

/**
 * Runs the operator's own commands in the merged copy of their project. The commands come
 * from configuration, never from an agent or a task, and the operator's checkout is not used.
 */
export class LocalProjectExecutor implements ProjectExecutor {
  public readonly backend = "local-project";

  public constructor(private readonly options: LocalProjectOptions) {}

  public get runsChecks(): boolean {
    return this.options.verify.length > 0;
  }

  public async execute(input: Parameters<ProjectExecutor["execute"]>[0]): Promise<ProjectExecution> {
    const executionId = `local-project-${randomUUID()}`;
    await input.onExecutionStarted?.({ backend: this.backend, executionId, detectedPort: null });
    if (this.options.verify.length === 0) {
      return this.#finish(executionId, [{
        name: "verification",
        status: "skipped",
        exitCode: null,
        durationMs: 0,
        stdout: "No verification command is configured, so this result was reviewed but not tested.",
        stderr: "",
      }]);
    }
    const checks: ExecutionResult["checks"] = [];
    for (const command of this.options.setup) {
      const check = await this.#run("setup", command, input);
      checks.push(check);
      // Without its packages, every later check would fail for the same reason.
      if (check.status === "failed") return this.#finish(executionId, checks);
    }
    // Every check runs even after a failure, so the agent gets all the evidence at once.
    for (const command of this.options.verify) checks.push(await this.#run(checkName(command), command, input));
    return this.#finish(executionId, checks);
  }

  async #run(
    name: string,
    command: string,
    input: Parameters<ProjectExecutor["execute"]>[0],
  ): Promise<ExecutionResult["checks"][number]> {
    const windows = process.platform === "win32";
    const environment = agentEnvironment(this.options.environment, this.options.environmentPassthrough);
    const startedAt = Date.now();
    try {
      const confined: Command = {
        executable: windows ? environment.ComSpec ?? "cmd.exe" : "/bin/sh",
        arguments: windows ? ["/d", "/s", "/c", command] : ["-c", command],
        environment: { ...environment, CI: "1" },
      };
      const start = (inside: Command): Promise<ProcessResult> => runProcess({
        ...inside,
        cwd: input.workspace,
        timeoutMs: commandTimeoutMs,
        stallTimeoutMs: 0,
        signal: input.signal,
      });
      const { isolation } = this.options;
      const result = await (isolation === undefined
        ? start(confined)
        : isolation.confine(confined, {
            directory: input.workspace,
            // Packages come from the internet. A check has no reason to talk to anyone.
            network: name === "setup",
            closed: [this.options.repository],
          }, start));
      return {
        name,
        status: result.exitCode === 0 ? "passed" : "failed",
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        stdout: `$ ${command}\n${result.stdout.slice(-20_000)}`,
        stderr: result.stderr.slice(-20_000),
      };
    } catch (error: unknown) {
      if (!(error instanceof AgentInfrastructureError)) throw error;
      return { name, status: "failed", exitCode: null, durationMs: Date.now() - startedAt, stdout: `$ ${command}`, stderr: error.message };
    }
  }

  #finish(executionId: string, checks: ExecutionResult["checks"]): ProjectExecution {
    return {
      backend: this.backend,
      executionId,
      result: ExecutionResultSchema.parse({
        version: 1,
        passed: checks.every((check) => check.status !== "failed"),
        detectedPort: null,
        checks: checks.slice(0, 20),
      }),
    };
  }
}

/** Scores group checks by these names. Anything else keeps its command as its name. */
function checkName(command: string): string {
  if (/\b(?:typecheck|type-check|tsc|mypy|pyright)\b/iu.test(command)) return "typecheck";
  if (/\b(?:lint|eslint|ruff|clippy|biome)\b/iu.test(command)) return "lint";
  if (/\btests?\b|\b(?:vitest|jest|pytest)\b/iu.test(command)) return "tests";
  if (/\bbuild\b/iu.test(command)) return "build";
  return command.slice(0, 160);
}
