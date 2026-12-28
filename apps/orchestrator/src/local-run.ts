import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { selectLocalSkills } from "@sisyphus/catalog";
import type { EngineeringEventSummary, EngineeringOperationSummary } from "@sisyphus/ui/contracts";
import { CliAgentClient, type CliAgentOptions } from "./connections/cli-client.js";
import type { LeasedEngineeringTask, SelectedEngineeringSkill } from "./control-plane-client.js";
import type { BackoffPolicy } from "./failures.js";
import { LocalProjectExecutor } from "./local-project-executor.js";
import type { SpecialistClient } from "./specialist-client.js";
import { WorkforceExecution, type ResultLocation } from "./workforce-execution.js";
import { parseWorkforcePlan } from "./workforce-planning.js";
import { WorkspaceManager } from "./workspaces.js";

export interface LocalRunOptions {
  readonly request: string;
  readonly repository: string;
  readonly baseRef?: string | undefined;
  readonly agents: Omit<CliAgentOptions, "collect" | "maxAgents">;
  /** A plan written by the operator. Without one, the first agent plans the work. */
  readonly plan?: unknown;
  readonly setup: readonly string[];
  readonly verify: readonly string[];
  readonly maxAgents: number;
  readonly maxParallelAgents: number;
  readonly maxTokens?: number | undefined;
  readonly skillRegistry?: string | undefined;
  readonly maxSkillsPerAgent: number;
  readonly backoff?: BackoffPolicy;
  readonly signal?: AbortSignal | undefined;
  /** Called when the temporary folder could not be removed. The result is not affected. */
  readonly onLeftover?: (directory: string) => void;
  readonly onEvent?: (event: EngineeringEventSummary, operation: EngineeringOperationSummary) => void;
}

export interface LocalRunResult {
  readonly passed: boolean;
  readonly operation: EngineeringOperationSummary;
  readonly result: ResultLocation | undefined;
  readonly tokens: number;
}

/** Runs one request on a repository on this machine. It needs no API, database or account of its own. */
export async function runLocally(options: LocalRunOptions): Promise<LocalRunResult> {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "sisyphus-run-"));
  try {
    const workspaces = new WorkspaceManager(workspaceRoot, resolve(homedir(), "Desktop", "Sisyphus Executions"));
    const agents = new CliAgentClient({
      ...options.agents,
      maxAgents: options.maxAgents,
      collect: (checkout) => workspaces.collectAgentCheckout(checkout),
    });
    const target = { repository: resolve(options.repository), baseRef: options.baseRef };
    let operation = newOperation(options.request);
    const execution = new WorkforceExecution({
      controlPlane: { selectSkills: (input) => selectSkills(options, input) },
      workspaces,
      client: options.plan === undefined ? agents : withFixedPlan(agents, options.plan, options.maxAgents),
      executor: new LocalProjectExecutor({
        ...target,
        setup: options.setup,
        verify: options.verify,
        environment: options.agents.environment,
        environmentPassthrough: options.agents.environmentPassthrough,
      }),
      target,
      limits: {
        maxParallelAgents: options.maxParallelAgents,
        maxTokensPerTask: options.maxTokens,
        ...(options.backoff === undefined ? {} : { backoff: options.backoff }),
      },
      signal: options.signal,
      isExecutionPermitted: async () => options.signal?.aborted !== true,
      publish: async (_task, next, events) => {
        operation = next;
        for (const event of events) options.onEvent?.(event, next);
      },
      recordSkillOutcome: async () => undefined,
    });
    const result = await execution.run(newTask(options.request, operation));
    return { passed: operation.status === "approved", operation, result, tokens: execution.tokensUsed };
  } finally {
    // A check can leave read-only folders behind. That must not hide a finished result.
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => options.onLeftover?.(workspaceRoot));
  }
}

function withFixedPlan(client: SpecialistClient, content: unknown, maxAgents: number): SpecialistClient {
  const plan = parseWorkforcePlan({ content, maxAgents, project: "existing" });
  return {
    needsCheckout: client.needsCheckout,
    modelForRole: (input) => client.modelForRole(input),
    hasFallbackModel: (input) => client.hasFallbackModel(input),
    plan: async () => ({ plan, model: "operator", tokens: 0 }),
    proposePatch: (input) => client.proposePatch(input),
  };
}

async function selectSkills(
  options: LocalRunOptions,
  input: {
    readonly request: string;
    readonly role: string;
    readonly requirement: { readonly title: string; readonly acceptanceCriteria: readonly string[] };
    readonly phase: "build" | "review";
  },
): Promise<readonly SelectedEngineeringSkill[]> {
  if (options.skillRegistry === undefined || options.maxSkillsPerAgent === 0) return [];
  const selected = await selectLocalSkills({
    registryRoot: options.skillRegistry,
    role: input.role,
    phase: input.phase,
    // The work package says more about the skill it needs than the whole request does.
    request: [input.requirement.title, ...input.requirement.acceptanceCriteria, input.request].join("\n").slice(0, 4_000),
    limit: options.maxSkillsPerAgent,
  });
  return selected.map((skill) => ({ ...skill, description: skill.name, stableVersionKey: skill.skillVersionId }));
}

function newOperation(request: string): EngineeringOperationSummary {
  const now = new Date().toISOString();
  const summary = request.replaceAll(/\s+/gu, " ").trim();
  return {
    id: `run-${now.slice(0, 10)}-${randomUUID().slice(0, 8)}`,
    requestSummary: summary.length > 280 ? `${summary.slice(0, 277)}...` : summary,
    status: "planning",
    createdAt: now,
    updatedAt: now,
    requirements: [],
    agents: [],
    safety: { status: "not-started", findings: 0 },
    sandbox: { status: "not-started", buildId: null, detectedPort: null },
    evidence: [],
  };
}

function newTask(request: string, operation: EngineeringOperationSummary): LeasedEngineeringTask {
  return {
    tenantId: "local",
    taskId: operation.id,
    request,
    modelTier: "high",
    leaseId: randomUUID(),
    executionGeneration: 1,
    executionBackend: "local-static",
    operation,
  };
}
