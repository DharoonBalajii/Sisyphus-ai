import { createHash, randomUUID } from "node:crypto";
import type { EngineeringEventType } from "@sisyphus/domain";
import {
  EngineeringEventSummarySchema,
  EngineeringOperationSummarySchema,
  type EngineeringAgentSummary,
  type EngineeringEvidence,
  type EngineeringEventSummary,
  type EngineeringOperationSummary,
  type EngineeringScore,
} from "@sisyphus/ui/contracts";
import { CodeBuildSandbox } from "./codebuild.js";
import type { OrchestratorConfiguration } from "./config.js";
import { CliAgentClient } from "./connections/cli-client.js";
import {
  ControlPlaneClient,
  type LeasedEngineeringTask,
  type SelectedEngineeringSkill,
} from "./control-plane-client.js";
import type { ProjectExecutor } from "./execution.js";
import type { SystemIsolation } from "./isolation.js";
import { LocalProjectExecutor } from "./local-project-executor.js";
import { LocalStaticExecutor } from "./local-static-executor.js";
import { OpenRouterClient } from "./openrouter.js";
import type { SpecialistClient } from "./specialist-client.js";
import { ProjectMemory } from "./memory/project-memory.js";
import { ResultLog } from "./memory/result-log.js";
import { WorkforceExecution } from "./workforce-execution.js";
import { WorkspaceManager } from "./workspaces.js";

export class EngineeringOrchestrator {
  readonly #controlPlane: ControlPlaneClient;
  readonly #workspaces: WorkspaceManager;
  readonly #agents: CliAgentClient | undefined;
  readonly #openRouter: OpenRouterClient | undefined;
  readonly #sandbox: CodeBuildSandbox | undefined;
  readonly #localExecutor: ProjectExecutor;
  /** What earlier tasks showed about the connected agents and the target project. */
  readonly #results: ResultLog | undefined;
  #memory: ProjectMemory | undefined;

  public constructor(private readonly configuration: OrchestratorConfiguration, isolation?: SystemIsolation) {
    this.#controlPlane = new ControlPlaneClient(
      configuration.apiUrl,
      configuration.orchestratorToken,
      configuration.maxSkillsPerAgent,
    );
    this.#workspaces = new WorkspaceManager(
      configuration.workspaceRoot,
      configuration.executionArchiveRoot,
    );
    const results = configuration.agents === undefined ? undefined : new ResultLog(configuration.stateFolder);
    this.#results = results;
    this.#agents =
      configuration.agents === undefined
        ? undefined
        : new CliAgentClient({
            ...configuration.agents,
            maxAgents: configuration.maxAgents,
            order: (candidates, kind) => results?.order(candidates, kind) ?? candidates,
            guidance: () => this.#memory?.guidance(),
            isolation,
            closed: configuration.project === undefined ? [] : [configuration.project.repository],
            collect: (checkout) => this.#workspaces.collectAgentCheckout(checkout),
          });
    this.#openRouter =
      configuration.openRouter.kind === "enabled"
        ? new OpenRouterClient(
            configuration.openRouter.apiKey,
            configuration.openRouter.tierPolicy,
            configuration.maxAgents,
          )
        : undefined;
    this.#sandbox =
      configuration.codebuild === undefined
        ? undefined
        : new CodeBuildSandbox(configuration.codebuild);
    this.#localExecutor = configuration.project === undefined
      ? new LocalStaticExecutor()
      : new LocalProjectExecutor({ ...configuration.project, isolation });
  }

  public async runOnce(signal?: AbortSignal): Promise<boolean> {
    const task = await this.#controlPlane.lease(this.configuration.tenantId);
    if (task === undefined) return false;
    await this.#runTask(task, signal);
    return true;
  }

  async #runTask(task: LeasedEngineeringTask, signal: AbortSignal | undefined): Promise<void> {
    if (!(await this.#isExecutionPermitted(task))) return;
    const executor = task.executionBackend === "codebuild" ? this.#sandbox : this.#localExecutor;
    if (executor === undefined) {
      await this.#block(
        task,
        "AWS CodeBuild configuration",
        "The task selected the AWS sandbox, but this orchestrator has no complete CodeBuild configuration.",
      );
      return;
    }
    const client = this.#clientFor(executor);
    // Built-in templates only make static pages. Everything else needs a real agent.
    if (client === undefined && executor.backend !== "local-static") {
      await this.#block(
        task,
        "Agent configuration",
        "Set SISYPHUS_AGENT_CONNECTIONS to use installed coding agents, or SISYPHUS_OPENROUTER_API_KEY to use hosted models.",
      );
      return;
    }
    const project = this.configuration.project;
    if (this.#agents !== undefined && project !== undefined) {
      this.#memory ??= await ProjectMemory.open(this.configuration.stateFolder, project.repository).catch(() => undefined);
    }
    await new WorkforceExecution({
      controlPlane: this.#controlPlane,
      workspaces: this.#workspaces,
      client,
      executor,
      target: executor.backend === "local-project" ? this.configuration.project : undefined,
      limits: {
        maxParallelAgents: this.configuration.maxParallelAgents,
        maxTokensPerTask: this.configuration.maxTokensPerTask,
        maxDollarsPerTask: this.configuration.maxDollarsPerTask,
      },
      signal,
      isExecutionPermitted: () => this.#isExecutionPermitted(task),
      publish: async (nextTask, operation, events) => this.#publish(nextTask, operation, events),
      recordSkillOutcome: async (input) => this.#recordSkillOutcome(input),
      learn: async ({ attempts, notes, problems }) => {
        await this.#results?.add({ attempts });
        if (executor.backend === "local-project") await this.#memory?.learn({ notes, problems });
      },
    }).run(task);
  }

  /** Connected coding agents come first. The free static demo keeps working with neither. */
  #clientFor(executor: ProjectExecutor): SpecialistClient | undefined {
    if (this.#agents !== undefined) return this.#agents;
    return executor.backend === "local-static" ? undefined : this.#openRouter;
  }

  async #block(task: LeasedEngineeringTask, check: string, detail: string): Promise<void> {
    const operation = EngineeringOperationSummarySchema.parse({
      ...task.operation,
      status: "blocked",
      safety: { status: "blocked", findings: task.operation.safety.findings },
      sandbox: { status: "blocked", buildId: null, detectedPort: null },
      evidence: [...task.operation.evidence, evidence({ check, outcome: "blocked", detail })].slice(-50),
    });
    await this.#publish(task, operation, [event(operation.id, "WORKFLOW_BLOCKED", detail)]);
  }

  async #recordSkillOutcome(input: {
    readonly task: LeasedEngineeringTask;
    readonly agent: EngineeringAgentSummary;
    readonly requirementId: string;
    readonly skills: readonly SelectedEngineeringSkill[];
    readonly outcome: "passed" | "failed";
    readonly durationMs: number;
    readonly evidence: string;
    readonly score: EngineeringScore;
  }): Promise<void> {
    if (input.skills.length === 0) return;
    await this.#controlPlane
      .recordSkillExecution({
        tenantId: input.task.tenantId,
        execution: {
          executionId: `${input.task.taskId}:${input.agent.id}:${input.outcome}`,
          skillIds: input.skills.map((skill) => skill.id),
          skillVersions: input.skills.map((skill) => ({
            id: skill.id,
            skillVersionId: skill.skillVersionId,
            contentHash: skill.contentHash,
          })),
          taskId: input.task.taskId,
          agentId: input.agent.id,
          requirementId: input.requirementId,
          model: input.agent.model,
          outcome: input.outcome,
          attempts: input.agent.iteration,
          durationMs: input.durationMs,
          evidence: input.evidence,
          score: input.score,
        },
      })
      .catch(() => undefined);
  }

  async #publish(
    task: LeasedEngineeringTask,
    operation: EngineeringOperationSummary,
    events: readonly EngineeringEventSummary[],
  ): Promise<void> {
    await this.#controlPlane.update({
      tenantId: task.tenantId,
      taskId: task.taskId,
      leaseId: task.leaseId,
      executionGeneration: task.executionGeneration,
      operation,
      events,
    });
  }

  async #isExecutionPermitted(task: LeasedEngineeringTask): Promise<boolean> {
    return this.#controlPlane.permitsExecution({
      tenantId: task.tenantId,
      taskId: task.taskId,
      leaseId: task.leaseId,
      executionGeneration: task.executionGeneration,
    });
  }
}

function evidence(input: {
  check: string;
  outcome: EngineeringEvidence["outcome"];
  detail: string;
  requirementId?: string | null;
  primaryAgentId?: string | null;
  confidence?: number | null;
}): EngineeringEvidence {
  return {
    requirementId: input.requirementId ?? null,
    check: input.check,
    outcome: input.outcome,
    detail: input.detail,
    primaryAgentId: input.primaryAgentId ?? null,
    attributionConfidence: input.confidence ?? null,
  };
}

function event(
  taskId: string,
  type: EngineeringEventType,
  summary: string,
): EngineeringEventSummary {
  return EngineeringEventSummarySchema.parse({
    id: `engineering-event-${randomUUID()}`,
    taskId,
    type,
    occurredAt: new Date().toISOString(),
    summary: summary.slice(0, 500),
    payloadDigest: createHash("sha256").update(`${taskId}\u0000${type}\u0000${summary}`, "utf8").digest("hex"),
  });
}
