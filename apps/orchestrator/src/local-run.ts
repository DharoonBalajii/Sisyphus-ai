import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { selectLocalSkills } from "@sisyphus/catalog";
import type { EngineeringEventSummary, EngineeringOperationSummary } from "@sisyphus/ui/contracts";
import { CliAgentClient, type CliAgentOptions } from "./connections/cli-client.js";
import type { LeasedEngineeringTask, SelectedEngineeringSkill } from "./control-plane-client.js";
import type { BackoffPolicy } from "./failures.js";
import { SystemIsolation, type IsolationKind } from "./isolation.js";
import { LocalProjectExecutor } from "./local-project-executor.js";
import { ProjectMemory } from "./memory/project-memory.js";
import { ResultLog } from "./memory/result-log.js";
import { RunStore, type GitHubGoal, type RunSettings, type SavedRun } from "./memory/run-store.js";
import type { SpecialistClient } from "./specialist-client.js";
import { WorkforceExecution, type ResultLocation, type RunCheckpoint } from "./workforce-execution.js";
import { parseWorkforcePlan, type WorkforcePlan } from "./workforce-planning.js";
import { WorkspaceManager, type TaskWorkspace } from "./workspaces.js";

export interface LocalRunOptions {
  readonly request: string;
  readonly repository: string;
  readonly baseRef?: string | undefined;
  readonly agents: Omit<CliAgentOptions, "collect" | "maxAgents" | "order" | "guidance" | "isolation" | "closed">;
  /** A plan written by the operator. Without one, the first agent plans the work. */
  readonly plan?: unknown;
  readonly setup: readonly string[];
  readonly verify: readonly string[];
  readonly maxAgents: number;
  readonly maxParallelAgents: number;
  readonly maxTokens?: number | undefined;
  readonly maxDollars?: number | undefined;
  readonly skillRegistry?: string | undefined;
  readonly maxSkillsPerAgent: number;
  /** The folder with what earlier runs learned. Undefined learns nothing and keeps nothing to continue. */
  readonly memory?: string | undefined;
  /** An earlier run to continue. Its request, plan and finished work are used again. */
  readonly resume?: SavedRun | undefined;
  /** Shows the plan before any agent starts to build. It returns the plan to use, or throws to stop. */
  readonly approvePlan?: ((plan: WorkforcePlan) => Promise<WorkforcePlan>) | undefined;
  /** "system" keeps agents and checks inside their own folders. */
  readonly isolation?: IsolationKind | undefined;
  /** Only saved with the run, so that a later process knows what the result was for. */
  readonly github?: GitHubGoal | undefined;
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
  /** Undefined when an agent did not report what it cost. */
  readonly dollars: number | undefined;
  /** The run was saved and can be continued under the id of its operation. */
  readonly resumable: boolean;
}

/** Runs one request on a repository on this machine. It needs no API, database or account of its own. */
export async function runLocally(options: LocalRunOptions): Promise<LocalRunResult> {
  const isolation = options.isolation === "system" ? await SystemIsolation.open(options.agents.environment) : undefined;
  const workspaceRoot = await mkdtemp(join(tmpdir(), "sisyphus-run-"));
  try {
    const workspaces = new WorkspaceManager(workspaceRoot, resolve(homedir(), "Desktop", "Sisyphus Executions"));
    const results = options.memory === undefined ? undefined : new ResultLog(options.memory);
    const project = options.memory === undefined ? undefined : await ProjectMemory.open(options.memory, resolve(options.repository));
    const restingSkills = results?.restingSkills() ?? [];
    const agents = new CliAgentClient({
      ...options.agents,
      maxAgents: options.maxAgents,
      order: results === undefined ? undefined : (candidates, kind) => results.order(candidates, kind),
      guidance: project === undefined ? undefined : () => project.guidance(),
      isolation,
      closed: [resolve(options.repository)],
      collect: (checkout) => workspaces.collectAgentCheckout(checkout),
    });
    const target = { repository: resolve(options.repository), baseRef: options.baseRef };
    const { resume } = options;
    const runs = options.memory === undefined ? undefined : new RunStore(options.memory);
    let operation = newOperation(options.request, resume?.id);
    let lastState: RunCheckpoint | undefined;
    const save = async (state: RunCheckpoint, workspace: TaskWorkspace, processId: number | null): Promise<void> => {
      await runs?.save(
        { id: state.operation.id, processId, settings: settingsOf(options), state: savedState(state) },
        async (file) => workspaces.exportWork({
          task: workspace,
          commitId: state.merged?.commitId ?? state.baseCommit,
          assignmentIds: state.merged?.agentIds ?? [],
          file,
        }),
      );
      lastState = state;
    };
    const planned = options.plan === undefined ? agents : withFixedPlan(agents, options.plan, options.maxAgents);
    const execution = new WorkforceExecution({
      controlPlane: { selectSkills: (input) => selectSkills(options, input, restingSkills) },
      workspaces,
      client: options.approvePlan === undefined ? planned : withApproval(planned, options.approvePlan),
      executor: new LocalProjectExecutor({
        ...target,
        setup: options.setup,
        verify: options.verify,
        environment: options.agents.environment,
        environmentPassthrough: options.agents.environmentPassthrough,
        isolation,
      }),
      target,
      limits: {
        maxParallelAgents: options.maxParallelAgents,
        maxTokensPerTask: options.maxTokens,
        maxDollarsPerTask: options.maxDollars,
        ...(options.backoff === undefined ? {} : { backoff: options.backoff }),
      },
      signal: options.signal,
      isExecutionPermitted: async () => options.signal?.aborted !== true,
      publish: async (_task, next, events) => {
        operation = next;
        for (const event of events) options.onEvent?.(event, next);
      },
      saveCheckpoint: (state, workspace) => save(state, workspace, process.pid),
      resume: resume === undefined
        ? undefined
        : {
            state: { ...resume.state, merged: resume.state.merged, unpriced: resume.state.unpriced },
            loadWork: async (workspace) => {
              const file = runs?.workOf(resume);
              if (file === undefined) throw new Error(`The finished work of ${resume.id} was not saved.`);
              await workspaces.importWork(workspace, file);
            },
          },
      recordSkillOutcome: async ({ skills, outcome }) => {
        await results?.add({ skills: [{ skills: skills.map(skillVersion), outcome }] }).catch(() => undefined);
      },
      learn: async ({ attempts, notes, problems }) => {
        await results?.add({ attempts });
        const passed = operation.status === "approved" && options.verify.length > 0;
        await project?.learn({ checks: passed ? { setup: options.setup, verify: options.verify } : undefined, notes, problems });
      },
    });
    const result = await execution.run(newTask(options.request, operation));
    const passed = operation.status === "approved";
    if (passed) await runs?.remove(operation.id).catch(() => undefined);
    else if (lastState !== undefined) await runs?.release(operation.id).catch(() => undefined);
    await runs?.prune().catch(() => undefined);
    return {
      passed,
      operation,
      result,
      tokens: execution.tokensUsed,
      dollars: execution.dollarsUsed,
      resumable: !passed && lastState !== undefined,
    };
  } finally {
    // A check can leave read-only folders behind. That must not hide a finished result.
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => options.onLeftover?.(workspaceRoot));
  }
}

function withPlanner(client: SpecialistClient, plan: SpecialistClient["plan"]): SpecialistClient {
  return {
    needsCheckout: client.needsCheckout,
    modelForRole: (input) => client.modelForRole(input),
    hasFallbackModel: (input) => client.hasFallbackModel(input),
    plan,
    proposePatch: (input) => client.proposePatch(input),
  };
}

function withFixedPlan(client: SpecialistClient, content: unknown, maxAgents: number): SpecialistClient {
  const plan = parseWorkforcePlan({ content, maxAgents, project: "existing" });
  return withPlanner(client, async () => ({ plan, model: "operator", tokens: 0 }));
}

function withApproval(client: SpecialistClient, approve: (plan: WorkforcePlan) => Promise<WorkforcePlan>): SpecialistClient {
  return withPlanner(client, async (input) => {
    const result = await client.plan(input);
    return { ...result, plan: await approve(result.plan) };
  });
}

/** What a later process needs to continue in the same way. Settings from the environment are read again then. */
function settingsOf(options: LocalRunOptions): RunSettings {
  return {
    request: options.request,
    repository: resolve(options.repository),
    agents: options.agents.connections.map(({ id }) => id),
    models: Object.fromEntries(Object.entries(options.agents.models).map(([id, models]) => [id, [...models]])),
    setup: [...options.setup],
    verify: [...options.verify],
    maxParallelAgents: options.maxParallelAgents,
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    ...(options.maxDollars === undefined ? {} : { maxDollars: options.maxDollars }),
    skills: options.skillRegistry !== undefined,
    ...(options.isolation === undefined ? {} : { isolation: options.isolation }),
    ...(options.github === undefined ? {} : { github: options.github }),
  };
}

function savedState(state: RunCheckpoint): SavedRun["state"] {
  const { merged, unpriced, ...rest } = state;
  return {
    ...rest,
    ...(merged === undefined ? {} : { merged: { commitId: merged.commitId, agentIds: [...merged.agentIds] } }),
    ...(unpriced === undefined ? {} : { unpriced }),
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
  resting: readonly string[],
): Promise<readonly SelectedEngineeringSkill[]> {
  if (options.skillRegistry === undefined || options.maxSkillsPerAgent === 0) return [];
  const exclude: string[] = [];
  for (;;) {
    const selected = await selectLocalSkills({
      registryRoot: options.skillRegistry,
      role: input.role,
      phase: input.phase,
      // The work package says more about the skill it needs than the whole request does.
      request: [input.requirement.title, ...input.requirement.acceptanceCriteria, input.request].join("\n").slice(0, 4_000),
      limit: options.maxSkillsPerAgent,
      exclude,
    });
    const tired = selected.filter((skill) => resting.includes(skillVersion(skill)));
    if (tired.length === 0) return selected.map((skill) => ({ ...skill, description: skill.name, stableVersionKey: skill.skillVersionId }));
    exclude.push(...tired.map(({ id }) => id));
  }
}

/** A skill that was changed since starts with a clean record. */
function skillVersion(skill: Pick<SelectedEngineeringSkill, "id" | "contentHash">): string {
  return `${skill.id}@${skill.contentHash.slice(-12)}`;
}

function newOperation(request: string, id?: string): EngineeringOperationSummary {
  const now = new Date().toISOString();
  const summary = request.replaceAll(/\s+/gu, " ").trim();
  return {
    id: id ?? `run-${now.slice(0, 10)}-${randomUUID().slice(0, 8)}`,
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
