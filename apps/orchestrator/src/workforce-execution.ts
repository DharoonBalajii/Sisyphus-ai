import { createHash, randomUUID } from "node:crypto";
import type {
  AgentPatchProposal,
  AgentReviewVerification,
  EngineeringActivity,
  EngineeringEventType,
  EngineeringRequirement,
} from "@sisyphus/domain";
import {
  EngineeringEventSummarySchema,
  EngineeringOperationSummarySchema,
  type EngineeringAgentSummary,
  type EngineeringEvidence,
  type EngineeringEventSummary,
  type EngineeringOperationSummary,
  type EngineeringScore,
} from "@sisyphus/ui/contracts";
import {
  EngineeringExecutionStoppedError,
  type ExecutionBackend,
  type ExecutionResult,
  type ProjectExecution,
  type ProjectExecutor,
} from "./execution.js";
import type {
  ControlPlaneClient,
  LeasedEngineeringTask,
  SelectedEngineeringSkill,
} from "./control-plane-client.js";
import {
  AgentCrashError,
  AgentInfrastructureError,
  BudgetExceededError,
  costOf,
  withInfrastructureRetry,
  type BackoffPolicy,
  type Spend,
} from "./failures.js";
import {
  attributeExecutionFailures,
  failureTrace,
  penaltyConfidence,
  type Attribution,
  type Suspect,
} from "./failure-attribution.js";
import {
  createLocalStaticFallbackPlan,
  createLocalStaticFallbackProposal,
  createLocalStaticFallbackReviewProposal,
} from "./local-static-fallback.js";
import { TaskOperationCoordinator } from "./operation-coordinator.js";
import { commitMessage } from "./result-text.js";
import { scanChangedFiles, scanWorkspace, type SafetyFinding } from "./safety-gate.js";
import { runDependencyGraph, SerialQueue } from "./scheduler.js";
import {
  UnchangedWorkError,
  type Difficulty,
  type ProjectKind,
  type ProposalResult,
  type SpecialistClient,
} from "./specialist-client.js";
import type { WorkforcePlan } from "./workforce-planning.js";
import type { AgentCheckout, ProjectContextFile, TaskWorkspace, WorkspaceManager } from "./workspaces.js";
import type { Attempt } from "./memory/result-log.js";
import {
  assignmentPhase,
  deriveProductContract,
  validateProposalPolicy,
  workKind,
} from "./workforce-policy.js";

const maximumAttempts = 3;
const heartbeatMilliseconds = 30_000;
/** Each round leaves out more work and runs the checks once. */
const maximumPartRounds = 3;
/** How many agents are asked in turn when a failed check does not show whose work is the cause. */
const maximumGuesses = 3;

interface PreparedAssignment {
  readonly agentId: string;
  readonly role: string;
  readonly requirement: EngineeringRequirement;
  readonly skills: readonly SelectedEngineeringSkill[];
  readonly phase: "build" | "review";
  readonly difficulty: Difficulty | undefined;
}

type AssignmentResult =
  | {
      readonly kind: "completed";
      readonly agentId: string;
      readonly branch: string;
      readonly verification?: AgentReviewVerification;
    }
  /** Only for work that was asked for as a second opinion: the agent found nothing to change. */
  | { readonly kind: "unchanged"; readonly agentId: string }
  | {
      readonly kind: "failed";
      readonly agentId: string;
      readonly message: string;
      /** False when a provider, a CLI or an earlier requirement failed rather than this agent's work. */
      readonly penalize: boolean;
    };

type CompletedAssignment = Extract<AssignmentResult, { readonly kind: "completed" }>;

interface IntegratedWorkspace {
  readonly workspace: string;
  readonly commitId: string;
}

interface FailedAssignment {
  readonly agentId: string;
  readonly requirementId: string;
  readonly message: string;
  readonly check: string;
  readonly confidence: number | null;
  readonly penalize: boolean;
}

type IntegrationResult =
  | { readonly kind: "integrated"; readonly integration: IntegratedWorkspace }
  | { readonly kind: "failed"; readonly failures: readonly FailedAssignment[] };

interface MergeConflict {
  readonly kind: "conflict";
  readonly result: CompletedAssignment;
  readonly prepared: PreparedAssignment;
  /** The merged state the branch did not fit on. */
  readonly baseCommit: string;
  readonly detail: string;
  readonly files: string;
  readonly projectContext: readonly ProjectContextFile[] | undefined;
}

/** Where the operator can find the result. */
export type ResultLocation =
  | {
      readonly kind: "branch";
      readonly branch: string;
      readonly complete: boolean;
      /** Set when only a part was delivered: that part passed every check without these requirements. */
      readonly leftOut?: readonly string[];
    }
  | { readonly kind: "directory"; readonly directory: string; readonly complete: boolean };

/** The part of the work that passes the checks on its own. */
interface PassingPart {
  readonly integration: IntegratedWorkspace;
  /** Requirements whose work is in it. */
  readonly kept: ReadonlySet<string>;
  readonly leftOut: ReadonlySet<string>;
}

interface ReviewFailure {
  readonly reviewerAgentId: string;
  readonly targetRequirementId: string;
  readonly criterion: string;
  readonly evidence: string;
  readonly correction: string;
}

interface Correction {
  readonly check: string;
  readonly detail: string;
  readonly feedback: string;
  readonly confidence: number;
  /** The agent may answer that its work is not the cause. */
  readonly optional?: boolean;
}

/** Everything one task's stages share. */
interface Run {
  readonly task: LeasedEngineeringTask;
  readonly workspace: TaskWorkspace;
  readonly coordinator: TaskOperationCoordinator;
  readonly preparedByAgentId: ReadonlyMap<string, PreparedAssignment>;
  readonly buildAssignments: readonly PreparedAssignment[];
  readonly reviewAssignments: readonly PreparedAssignment[];
  readonly plan: WorkforcePlan;
  readonly dependsOn: ReadonlyMap<string, readonly string[]>;
}

/** Everything needed to continue a run in another process. */
export interface RunCheckpoint {
  readonly plan: WorkforcePlan;
  readonly operation: EngineeringOperationSummary;
  readonly baseCommit: string;
  /** The finished work, and the agents that did it in the order of their merges. */
  readonly merged: { readonly commitId: string; readonly agentIds: readonly string[] } | undefined;
  /** The merged work has passed its reviews. */
  readonly reviewed: boolean;
  readonly tokens: number;
  readonly dollars: number;
  readonly unpriced: string | undefined;
}

/** What one run can teach the next one. */
export interface RunLessons {
  /** Every try of a builder whose outcome is known. */
  readonly attempts: readonly Attempt[];
  /** From agents whose work passed. */
  readonly notes: readonly string[];
  /** Faults that a check or a review found in the work of an agent. */
  readonly problems: readonly string[];
}

export interface WorkforceExecutionDependencies {
  readonly controlPlane: Pick<ControlPlaneClient, "selectSkills">;
  readonly workspaces: WorkspaceManager;
  /** Undefined uses the built-in static templates, which need no model at all. */
  readonly client: SpecialistClient | undefined;
  readonly executor: ProjectExecutor;
  /** The operator's repository to change. Undefined starts a new project. */
  readonly target?: { readonly repository: string; readonly baseRef?: string | undefined } | undefined;
  readonly limits: {
    readonly maxParallelAgents: number;
    readonly maxTokensPerTask?: number | undefined;
    readonly maxDollarsPerTask?: number | undefined;
    readonly backoff?: BackoffPolicy;
  };
  readonly signal?: AbortSignal | undefined;
  readonly isExecutionPermitted: () => Promise<boolean>;
  readonly publish: (
    task: LeasedEngineeringTask,
    operation: EngineeringOperationSummary,
    events: readonly EngineeringEventSummary[],
  ) => Promise<void>;
  readonly recordSkillOutcome: (input: {
    readonly task: LeasedEngineeringTask;
    readonly agent: EngineeringAgentSummary;
    readonly requirementId: string;
    readonly skills: readonly SelectedEngineeringSkill[];
    readonly outcome: "passed" | "failed";
    readonly durationMs: number;
    readonly evidence: string;
    readonly score: EngineeringScore;
  }) => Promise<void>;
  /** Called once at the end of a run that was not stopped. */
  readonly learn?: ((lessons: RunLessons) => Promise<void>) | undefined;
  /** Called whenever finished work was merged, and at the end of a run that did not pass. */
  readonly saveCheckpoint?: ((state: RunCheckpoint, workspace: TaskWorkspace) => Promise<void>) | undefined;
  /** Continues an earlier run with its plan and its finished work. */
  readonly resume?: {
    readonly state: RunCheckpoint;
    readonly loadWork: (workspace: TaskWorkspace) => Promise<void>;
  } | undefined;
}

/** Runs one leased task from plan to verified result. Create a new instance for each task. */
export class WorkforceExecution {
  readonly #stop = new AbortController();
  readonly #signal: AbortSignal;
  /** Requirements whose review findings were never resolved. They must not be reported as passed. */
  readonly #unresolvedRequirementIds = new Set<string>();
  readonly #judgedAgentIds = new Set<string>();
  /** Agents that looked at a failed check and found nothing to change in their own work. */
  readonly #clearedAgentIds = new Set<string>();
  readonly #attempts: Attempt[] = [];
  /** The last accepted try of each builder. Its outcome is known once the merged project was checked. */
  readonly #openAttempts = new Map<string, { readonly attempt: Omit<Attempt, "outcome">; readonly note: string | undefined }>();
  readonly #notes: string[] = [];
  readonly #problems = new Set<string>();
  /** Builders and reviewers in the order in which their work was last merged. */
  readonly #mergeOrder: string[] = [];
  #tokens = 0;
  #dollars = 0;
  /** An agent that used tokens without saying what they cost. */
  #unpriced: string | undefined;
  #result: ResultLocation | undefined;
  /** The last state in which every finished piece of work was merged. */
  #merged: IntegratedWorkspace | undefined;
  #reviewedCommit: string | undefined;

  public constructor(private readonly dependencies: WorkforceExecutionDependencies) {
    this.#signal = dependencies.signal === undefined
      ? this.#stop.signal
      : AbortSignal.any([this.#stop.signal, dependencies.signal]);
    const earlier = dependencies.resume?.state;
    if (earlier === undefined) return;
    this.#tokens = earlier.tokens;
    this.#dollars = earlier.dollars;
    this.#unpriced = earlier.unpriced;
    this.#mergeOrder.push(...(earlier.merged?.agentIds ?? []));
    if (earlier.reviewed) this.#reviewedCommit = earlier.merged?.commitId;
  }

  get #project(): ProjectKind {
    return this.dependencies.target === undefined ? "generated" : "existing";
  }

  /** Tokens reported by the agents so far. Some CLIs do not report any. */
  public get tokensUsed(): number {
    return this.#tokens;
  }

  /** What the agents cost so far, or undefined when at least one of them did not say. */
  public get dollarsUsed(): number | undefined {
    return this.#unpriced === undefined ? this.#dollars : undefined;
  }

  /** Resolves to the place where the result was saved, or undefined when there was nothing safe to save. */
  public async run(task: LeasedEngineeringTask): Promise<ResultLocation | undefined> {
    let workspace: TaskWorkspace | undefined;
    let coordinator: TaskOperationCoordinator | undefined;
    let run: Run | undefined;
    let stopped = false;
    const heartbeat = this.#startHeartbeat();
    try {
      await this.#assertExecutionPermitted();
      const earlier = this.dependencies.resume?.state;
      const { target } = this.dependencies;
      workspace = await this.dependencies.workspaces.createTaskWorkspace(
        task.operation.id,
        // The finished work fits on exactly the commit it started from.
        target === undefined || earlier === undefined ? target : { ...target, baseRef: earlier.baseCommit },
      );
      if (earlier?.merged !== undefined) {
        await this.dependencies.resume?.loadWork(workspace);
        this.#merged = await this.dependencies.workspaces.resetIntegration(workspace, earlier.merged.commitId);
      }
      const plan = earlier?.plan ?? (await this.#plan(task, workspace));
      const initial = this.#hire(task, plan);
      coordinator = new TaskOperationCoordinator({
        initial,
        publish: async (next, events) => this.dependencies.publish(task, next, events),
      });
      run = await this.#prepare({
        task,
        workspace,
        coordinator,
        plan,
        dependsOn: new Map(plan.requirements.map(({ id, dependsOn }) => [id, dependsOn ?? []])),
      });
      await this.#saveCheckpoint(run);

      const built = await this.#runBuildGraph(run, plan);
      if (built.kind === "failed") {
        await this.#keepPartialResult(run, built.failures);
        await this.#blockAssignments(run, built.failures);
        return this.#result;
      }
      const reviewed = built.integration.commitId === this.#reviewedCommit
        ? built.integration
        : await this.#runReviewCycle(run, built.integration);
      if (reviewed !== undefined) {
        if (this.#unresolvedRequirementIds.size === 0) this.#reviewedCommit = reviewed.commitId;
        await this.#saveCheckpoint(run);
        await this.#verify(run, reviewed);
      }
      return this.#result;
    } catch (error: unknown) {
      stopped = await this.#wasStopped(error);
      if (stopped) return undefined;
      // Saving is a courtesy here. The original failure is what the operator must see.
      if (run !== undefined) await this.#keepPartialResult(run).catch(() => undefined);
      await this.#reportFailure(task, coordinator, error);
      return this.#result;
    } finally {
      clearInterval(heartbeat);
      if (run !== undefined && run.coordinator.current().status !== "approved") await this.#saveCheckpoint(run);
      if (!stopped) {
        await this.dependencies.learn?.({ attempts: this.#attempts, notes: this.#notes, problems: [...this.#problems] })
          // Learning is a bonus. A full disk must not hide a finished result.
          .catch(() => undefined);
      }
      if (workspace !== undefined) {
        await this.dependencies.workspaces.cleanup(workspace).catch(() => undefined);
      }
    }
  }

  /** Losing a checkpoint costs time later. It must not cost the work that is going on now. */
  async #saveCheckpoint(run: Run): Promise<void> {
    const merged = this.#merged;
    await this.dependencies.saveCheckpoint?.({
      plan: run.plan,
      operation: run.coordinator.current(),
      baseCommit: run.workspace.baseCommit,
      merged: merged === undefined ? undefined : { commitId: merged.commitId, agentIds: [...this.#mergeOrder] },
      reviewed: merged !== undefined && merged.commitId === this.#reviewedCommit,
      tokens: this.#tokens,
      dollars: this.#dollars,
      unpriced: this.#unpriced,
    }, run.workspace).catch(() => undefined);
  }

  /** Keeps the lease alive during long agent runs and stops the agents as soon as an administrator does. */
  #startHeartbeat(): NodeJS.Timeout {
    return setInterval(() => {
      this.dependencies.isExecutionPermitted().then(
        (permitted) => {
          if (!permitted) this.#stop.abort(new EngineeringExecutionStoppedError());
        },
        // One missed heartbeat proves nothing. The next stage checks again.
        () => undefined,
      );
    }, heartbeatMilliseconds);
  }

  async #plan(task: LeasedEngineeringTask, workspace: TaskWorkspace): Promise<WorkforcePlan> {
    const client = this.dependencies.client;
    if (client === undefined) return createLocalStaticFallbackPlan(task.request);
    const planned = await withInfrastructureRetry({
      signal: this.#signal,
      ...(this.dependencies.limits.backoff === undefined ? {} : { policy: this.dependencies.limits.backoff }),
      operation: async () => {
        this.#assertBudget();
        const checkout = client.needsCheckout
          ? await this.dependencies.workspaces.openAgentCheckout({ task: workspace })
          : undefined;
        try {
          const projectContext = checkout !== undefined || this.#project === "generated"
            ? undefined
            : await this.dependencies.workspaces.readProjectContext(workspace.repository, { query: task.request });
          return await this.#charge(client.plan({
            request: task.request,
            modelTier: task.modelTier,
            project: this.#project,
            checkout,
            maxDollars: this.#dollarsLeft(),
            signal: this.#signal,
            ...(projectContext === undefined ? {} : { projectContext }),
          }));
        } finally {
          await checkout?.dispose();
        }
      },
    });
    return planned.plan;
  }

  #hire(task: LeasedEngineeringTask, plan: WorkforcePlan): EngineeringOperationSummary {
    const assignments = plan.requirements.map((requirement): EngineeringAgentSummary => {
      const finished = this.dependencies.resume?.state.operation.agents.find(({ id, requirementIds }) =>
        requirementIds[0] === requirement.id && this.#mergeOrder.includes(id));
      if (finished !== undefined) {
        // It keeps its identity, because its branch carries it, and gets a fresh set of attempts.
        return {
          ...finished,
          iteration: 1,
          status: "completed",
          activity: "waiting-for-integration",
          activityDetail: "Finished before the run was continued.",
          updatedAt: new Date().toISOString(),
        };
      }
      return newAgent({
        role: requirement.specialistRole,
        model: this.#modelFor(task, { role: requirement.specialistRole, difficulty: requirement.difficulty }),
        requirementId: requirement.id,
        activity: "planning-work",
        detail: "Waiting for an isolated workspace.",
      });
    });
    return EngineeringOperationSummarySchema.parse({
      ...task.operation,
      status: "working",
      requirements: plan.requirements.map((requirement, index) => ({
        id: requirement.id,
        title: requirement.title,
        acceptanceCriteria: requirement.acceptanceCriteria,
        status: "in-progress",
        ownerAgentId: assignments[index]?.id ?? null,
      })),
      agents: assignments,
    });
  }

  async #prepare(input: Pick<Run, "task" | "workspace" | "coordinator" | "plan" | "dependsOn">): Promise<Run> {
    const { coordinator } = input;
    const difficulties = new Map(input.plan.requirements.map(({ id, difficulty }) => [id, difficulty]));
    const finished = coordinator.current().agents.filter(({ id }) => this.#mergeOrder.includes(id)).length;
    await coordinator.transition({
      reduce: (current) => current,
      events: (current) => [
        event(
          current.id,
          "SPECIFICATION_CREATED",
          this.dependencies.resume === undefined
            ? "Sisyphus created a requirement specification from the request."
            : `Sisyphus continues an earlier run: ${finished} of ${current.requirements.length} requirements are already finished.`,
        ),
        event(
          current.id,
          "AGENTS_HIRED",
          `Sisyphus assigned ${current.agents.length} specialist agents from the requirement plan.`,
        ),
      ],
    });
    const prepared = await Promise.all(
      coordinator.current().agents.map(async (agent) => {
        const requirement = coordinator
          .current()
          .requirements.find((candidate) => candidate.id === agent.requirementIds[0]);
        if (requirement === undefined) {
          throw new Error("An engineering assignment is missing its requirement.");
        }
        return this.#prepareAssignment({ ...input, agent, requirement, difficulty: difficulties.get(requirement.id) });
      }),
    );
    const reviewAssignments = prepared.filter((assignment) => assignment.phase === "review");
    const buildAssignments = prepared.filter((assignment) => assignment.phase === "build");
    if (buildAssignments.length === 0) {
      throw new Error("The workforce plan did not assign an implementation specialist.");
    }
    if (reviewAssignments.length > 0) {
      const reviewerIds = new Set(reviewAssignments.map((assignment) => assignment.agentId));
      await coordinator.transition({
        reduce: (current) => ({
          ...current,
          agents: current.agents.map((agent) =>
            reviewerIds.has(agent.id)
              ? {
                  ...agent,
                  status: "waiting",
                  activity: "waiting-for-integration",
                  activityDetail: "Waiting for a real integrated project snapshot before review.",
                  updatedAt: new Date().toISOString(),
                }
              : agent,
          ),
        }),
        events: [],
      });
    }
    return {
      ...input,
      preparedByAgentId: new Map(prepared.map((item) => [item.agentId, item])),
      buildAssignments,
      reviewAssignments,
    };
  }

  async #prepareAssignment(input: {
    readonly task: LeasedEngineeringTask;
    readonly coordinator: TaskOperationCoordinator;
    readonly agent: EngineeringAgentSummary;
    readonly requirement: EngineeringRequirement;
    readonly difficulty: Difficulty | undefined;
  }): Promise<PreparedAssignment> {
    await this.#assertExecutionPermitted();
    const phase = assignmentPhase(input.agent.role);
    let selectedSkills: readonly SelectedEngineeringSkill[] = [];
    let selectionFailure: string | undefined;
    try {
      selectedSkills = await this.dependencies.controlPlane.selectSkills({
        tenantId: input.task.tenantId,
        request: input.task.request,
        role: input.agent.role,
        requirement: input.requirement,
        phase,
      });
    } catch (error: unknown) {
      selectionFailure = error instanceof Error ? error.message.slice(0, 240) : "The skill registry did not return a response.";
    }
    await input.coordinator.transition({
      reduce: (current) =>
        replaceAgent(current, {
          ...(current.agents.find((agent) => agent.id === input.agent.id) ?? input.agent),
          selectedSkills: selectedSkills.map((skill) => ({
            id: skill.id,
            name: skill.name,
            skillVersionId: skill.skillVersionId,
            contentHash: skill.contentHash,
          })),
          activityDetail:
            selectionFailure === undefined
              ? `${selectedSkills.length} relevant skill instruction${selectedSkills.length === 1 ? "" : "s"} selected for this requirement.`
              : "Skill selection was unavailable; the assignment will continue with Sisyphus safety policy only.",
          updatedAt: new Date().toISOString(),
        }),
      events: (current) => [
        event(
          current.id,
          "SKILLS_SELECTED",
          selectionFailure === undefined
            ? `${input.agent.role} received ${selectedSkills.length} relevant skill instruction${selectedSkills.length === 1 ? "" : "s"} for ${input.requirement.id}.`
            : `${input.agent.role} could not load a skill instruction for ${input.requirement.id}: ${selectionFailure}`,
        ),
      ],
    });
    return {
      agentId: input.agent.id,
      role: input.agent.role,
      requirement: input.requirement,
      skills: selectedSkills,
      phase,
      difficulty: input.difficulty,
    };
  }

  /**
   * Each builder starts once the requirements it depends on are merged, working on top of
   * them. Merges happen one at a time, so every conflict is found against real code.
   */
  async #runBuildGraph(run: Run, plan: WorkforcePlan): Promise<IntegrationResult> {
    const merges = new SerialQueue();
    let head = this.#merged;
    const byRequirementId = new Map(
      run.buildAssignments
        .filter(({ agentId }) => !this.#mergeOrder.includes(agentId))
        .map((assignment) => [assignment.requirement.id, assignment]),
    );
    const dependencies = new Map(plan.requirements.map((requirement) => [requirement.id, requirement.dependsOn ?? []]));
    const outcomes = await runDependencyGraph({
      nodes: [...byRequirementId.keys()].map((id) => ({
        id,
        dependsOn: (dependencies.get(id) ?? []).filter((dependency) => byRequirementId.has(dependency)),
      })),
      concurrency: this.dependencies.limits.maxParallelAgents,
      run: async (requirementId) => {
        const assignment = byRequirementId.get(requirementId);
        if (assignment === undefined) throw new Error(`No agent owns ${requirementId}.`);
        const start = await merges.run(async () => ({
          baseCommit: head?.commitId,
          projectContext: await this.#contextFor(run, head, assignment),
        }));
        // What was wrong in the earlier run is the best thing to know before trying again.
        const earlier = this.dependencies.resume?.state.operation.evidence
          .findLast((item) => item.requirementId === requirementId && item.outcome === "failed")?.detail;
        const result = await this.#runAssignment({ run, assignment, ...start, ...(earlier === undefined ? {} : { feedback: earlier }) });
        if (result.kind !== "completed") throw new AssignmentFailedError(failuresFromResults([result], run.preparedByAgentId));
        const first = await merges.run(async () => {
          const outcome = await this.#merge(run, [result], head?.commitId);
          if (outcome.kind === "integrated") head = outcome.integration;
          return outcome;
        });
        if (first.kind === "integrated") return;
        // Redoing the work takes as long as doing it, so the other agents keep merging meanwhile.
        const redone = await this.#redoAfterConflict(run, first);
        if (redone.kind === "failed") throw new AssignmentFailedError(redone.failures);
        // A second conflict is solved while holding the queue: nobody can move the target again.
        const merged = await merges.run(async () => {
          const integrated = await this.#integrateAssignments({ run, results: [redone.result], baseCommit: head?.commitId });
          if (integrated.kind === "integrated") head = integrated.integration;
          return integrated;
        });
        if (merged.kind === "failed") throw new AssignmentFailedError(merged.failures);
      },
    });
    const failures: FailedAssignment[] = [];
    for (const [requirementId, outcome] of outcomes) {
      if (outcome.kind === "completed") continue;
      if (outcome.kind === "failed") {
        if (!(outcome.error instanceof AssignmentFailedError)) throw outcome.error;
        failures.push(...outcome.error.failures);
        continue;
      }
      failures.push({
        agentId: byRequirementId.get(requirementId)?.agentId ?? "unknown-agent",
        requirementId,
        message: `${requirementId} did not start because ${outcome.because} was not finished.`,
        check: "Requirement dependency",
        confidence: null,
        penalize: false,
      });
    }
    if (failures.length > 0) return { kind: "failed", failures };
    if (head === undefined) throw new Error("The build stage finished without any merged work.");
    return { kind: "integrated", integration: head };
  }

  /** CLI agents read their checkout. API models need the relevant files in the request. */
  async #contextFor(
    run: Pick<Run, "task" | "workspace">,
    head: IntegratedWorkspace | undefined,
    assignment: PreparedAssignment,
    prefer: readonly string[] = [],
  ): Promise<readonly ProjectContextFile[] | undefined> {
    if (this.dependencies.client?.needsCheckout === true) return undefined;
    if (head === undefined && this.#project === "generated") return undefined;
    return this.dependencies.workspaces.readProjectContext(head?.workspace ?? run.workspace.repository, {
      prefer,
      query: `${assignment.requirement.title} ${assignment.requirement.acceptanceCriteria.join(" ")} ${run.task.request}`,
    });
  }

  async #runParallelAssignments(
    run: Run,
    assignments: readonly PreparedAssignment[],
    input: {
      readonly integration: IntegratedWorkspace;
      readonly reviewableRequirements?: readonly EngineeringRequirement[];
      readonly startAttempts?: ReadonlyMap<string, number>;
      readonly optionalAgentIds?: ReadonlySet<string>;
      readonly feedbackByAgentId?: ReadonlyMap<string, string>;
    },
  ): Promise<readonly AssignmentResult[]> {
    const byAgentId = new Map(assignments.map((assignment) => [assignment.agentId, assignment]));
    const outcomes = await runDependencyGraph({
      nodes: assignments.map((assignment) => ({ id: assignment.agentId, dependsOn: [] })),
      concurrency: this.dependencies.limits.maxParallelAgents,
      run: async (agentId) => {
        const assignment = byAgentId.get(agentId);
        if (assignment === undefined) throw new Error("A concurrent assignment could not be matched to its agent.");
        const startAttempt = input.startAttempts?.get(agentId);
        const feedback = input.feedbackByAgentId?.get(agentId);
        return this.#runAssignment({
          run,
          assignment,
          baseCommit: input.integration.commitId,
          projectContext: await this.#contextFor(run, input.integration, assignment),
          mayLeaveUnchanged: input.optionalAgentIds?.has(agentId) === true,
          ...(input.reviewableRequirements === undefined ? {} : { reviewableRequirements: input.reviewableRequirements }),
          ...(startAttempt === undefined ? {} : { startAttempt }),
          ...(feedback === undefined ? {} : { feedback }),
        });
      },
    });
    return assignments.map((assignment) => {
      const outcome = outcomes.get(assignment.agentId);
      if (outcome?.kind === "completed") return outcome.value;
      throw outcome?.kind === "failed" ? outcome.error : new Error("An assignment ended without a result.");
    });
  }

  async #runReviewCycle(run: Run, built: IntegratedWorkspace): Promise<IntegratedWorkspace | undefined> {
    let integration = built;
    let pendingReviews = run.reviewAssignments;
    const reviewableRequirements = run.buildAssignments.map((assignment) => assignment.requirement);

    while (pendingReviews.length > 0) {
      const reviewResults = await this.#runParallelAssignments(run, pendingReviews, { integration, reviewableRequirements });
      const failedReviews = failuresFromResults(reviewResults, run.preparedByAgentId);
      // Nobody else can stand in for a security review, so a missing one stops the task.
      const missingSecurityReview = failedReviews.filter((failure) => isSecurityReviewer(failure.agentId, run.preparedByAgentId));
      if (missingSecurityReview.length > 0) {
        await this.#blockAssignments(run, missingSecurityReview);
        return undefined;
      }
      if (failedReviews.length > 0) await this.#recordMissingReviews(run, failedReviews);
      const completed = completedResults(reviewResults);
      // A review report is a file of a generated project, but has no place in the operator's own.
      if (completed.length > 0 && this.#project === "generated") {
        const reviewed = await this.#integrateAssignments({ run, results: completed, baseCommit: integration.commitId });
        if (reviewed.kind === "failed") {
          await this.#blockAssignments(run, reviewed.failures);
          return undefined;
        }
        integration = reviewed.integration;
      }

      const reviewFailures = reviewFailuresFromResults(reviewResults);
      if (reviewFailures.length === 0) return integration;
      const corrections = this.#correctionsFromReview(run, reviewFailures);
      const exhausted = this.#exhaustedBuilders(run, [...corrections.keys()]).map((assignment): FailedAssignment => ({
        agentId: assignment.agentId,
        requirementId: assignment.requirement.id,
        message: `Review evidence still found unresolved issues in ${assignment.requirement.id} after the third implementation attempt.`,
        check: "Review verification",
        confidence: 0.8,
        penalize: true,
      }));
      if (exhausted.length > 0) {
        if (reviewFailures.some((failure) => isSecurityReviewer(failure.reviewerAgentId, run.preparedByAgentId))) {
          await this.#blockAssignments(run, exhausted);
          return undefined;
        }
        for (const failure of reviewFailures) this.#unresolvedRequirementIds.add(failure.targetRequirementId);
        await this.#recordReviewWarning({ coordinator: run.coordinator, failures: reviewFailures, exhausted });
        return integration;
      }

      const corrected = await this.#correct(run, integration, corrections, "Source inspection found a failed acceptance criterion before sandbox execution.");
      if (corrected === undefined) return undefined;
      integration = corrected;
      // Only the reviewers that found something look again, each with a fresh set of attempts.
      const reviewerIds = new Set(reviewFailures.map((failure) => failure.reviewerAgentId));
      pendingReviews = run.reviewAssignments.filter((assignment) => reviewerIds.has(assignment.agentId));
    }
    return integration;
  }

  #correctionsFromReview(run: Run, failures: readonly ReviewFailure[]): ReadonlyMap<string, readonly Correction[]> {
    const builders = new Map(run.buildAssignments.map((assignment) => [assignment.requirement.id, assignment]));
    const corrections = new Map<string, Correction[]>();
    for (const failure of failures) {
      const builder = builders.get(failure.targetRequirementId);
      if (builder === undefined) {
        throw new Error(`A review finding targeted the unknown implementation requirement ${failure.targetRequirementId}.`);
      }
      corrections.set(builder.agentId, [
        ...(corrections.get(builder.agentId) ?? []),
        {
          check: "Review verification",
          detail: `${failure.criterion}: ${failure.evidence}`,
          feedback: `Requirement ${failure.targetRequirementId} failed ${failure.criterion}. Evidence: ${failure.evidence} Required correction: ${failure.correction}`,
          confidence: 0.8,
        },
      ]);
    }
    return corrections;
  }

  #exhaustedBuilders(run: Run, agentIds: readonly string[]): readonly PreparedAssignment[] {
    return agentIds.flatMap((agentId) => {
      const agent = run.coordinator.current().agents.find((candidate) => candidate.id === agentId);
      const assignment = run.preparedByAgentId.get(agentId);
      return agent === undefined || assignment === undefined || agent.iteration < maximumAttempts ? [] : [assignment];
    });
  }

  /** Sends exact findings back to the builders that own them and merges what they return. */
  async #correct(
    run: Run,
    integration: IntegratedWorkspace,
    corrections: ReadonlyMap<string, readonly Correction[]>,
    reason: string,
  ): Promise<IntegratedWorkspace | undefined> {
    const assignments = [...corrections.keys()].flatMap((agentId) => run.preparedByAgentId.get(agentId) ?? []);
    for (const [agentId, items] of corrections) {
      const certain = items.find((item) => item.optional !== true && item.confidence >= penaltyConfidence);
      if (certain === undefined) continue;
      this.#settleAttempt(agentId, "failed");
      this.#problems.add(`${certain.check}: ${certain.detail}`);
    }
    const startAttempts = new Map(
      assignments.map(({ agentId }) => [
        agentId,
        (run.coordinator.current().agents.find((agent) => agent.id === agentId)?.iteration ?? 1) + 1,
      ]),
    );
    await run.coordinator.transition({
      reduce: (current) => ({
        ...current,
        status: "retrying",
        agents: current.agents.map((agent) => {
          const count = corrections.get(agent.id)?.length;
          return count === undefined
            ? agent
            : {
                ...agent,
                status: "retrying",
                activity: "preparing-retry",
                activityDetail: `Applying targeted corrections for ${count} finding${count === 1 ? "" : "s"}.`,
                updatedAt: new Date().toISOString(),
              };
        }),
        evidence: [
          ...current.evidence,
          ...assignments.flatMap((assignment) =>
            (corrections.get(assignment.agentId) ?? []).map((correction) =>
              evidence({
                check: correction.check,
                outcome: "failed",
                detail: correction.detail,
                requirementId: assignment.requirement.id,
                primaryAgentId: assignment.agentId,
                confidence: correction.confidence,
              }),
            ),
          ),
        ].slice(-50),
      }),
      events: (current) => [
        event(current.id, "TEST_FAILED", reason),
        ...assignments.flatMap((assignment) => [
          event(current.id, "FAILURE_ATTRIBUTED", `Sisyphus attributed the finding to ${assignment.role}'s requirement ownership.`),
          event(current.id, "FEEDBACK_GENERATED", `Sisyphus generated precise corrective feedback for ${assignment.requirement.id}.`),
          event(current.id, "AGENT_RETRYING", `${assignment.role} is retrying only ${assignment.requirement.id}.`),
        ]),
      ],
    });
    const optionalAgentIds = new Set(
      [...corrections].flatMap(([agentId, items]) => items.every((item) => item.optional === true) ? [agentId] : []),
    );
    const results = await this.#runParallelAssignments(run, assignments, {
      integration,
      startAttempts,
      optionalAgentIds,
      feedbackByAgentId: new Map(
        [...corrections].map(([agentId, items]) => [agentId, items.map((item) => item.feedback).join("\n")]),
      ),
    });
    // The checks run again either way, so a second opinion that led nowhere stops nothing.
    for (const result of results) if (result.kind === "unchanged") this.#clearedAgentIds.add(result.agentId);
    const failures = failuresFromResults(results, run.preparedByAgentId).filter(({ agentId }) => !optionalAgentIds.has(agentId));
    // What the others did correct belongs in the result that is kept.
    const completed = completedResults(results);
    if (failures.length > 0 && completed.length > 0) await this.#merge(run, completed, integration.commitId);
    const merged: IntegrationResult = failures.length > 0
      ? { kind: "failed", failures }
      : await this.#integrateAssignments({ run, results: completed, baseCommit: integration.commitId });
    if (merged.kind === "integrated") return merged.integration;
    await this.#keepPartialResult(run, merged.failures);
    await this.#blockAssignments(run, merged.failures);
    return undefined;
  }

  async #recordMissingReviews(run: Run, failures: readonly FailedAssignment[]): Promise<void> {
    await run.coordinator.transition({
      reduce: (current) => ({
        ...current,
        evidence: [
          ...current.evidence,
          ...failures.map((failure) =>
            evidence({
              check: "Review unavailable",
              outcome: "blocked",
              detail: `This review did not happen: ${failure.message}`,
              requirementId: failure.requirementId,
            }),
          ),
        ].slice(-50),
      }),
      events: (current) =>
        failures.map((failure) =>
          event(current.id, "REVIEW_WARNING_RECORDED", `The review ${failure.requirementId} did not happen. The checks still run, but the result needs your own review.`),
        ),
    });
    for (const failure of failures) this.#unresolvedRequirementIds.add(failure.requirementId);
  }

  /** Safety, then real execution. A failure goes back to the agent it points at while attempts remain. */
  async #verify(run: Run, reviewed: IntegratedWorkspace): Promise<void> {
    let integration = reviewed;
    let guesses = 0;
    for (;;) {
      await run.coordinator.transition({
        reduce: (current) => ({ ...current, status: "safety-review", safety: { status: "running", findings: 0 } }),
        events: (current) => [
          event(current.id, "SAFETY_SCAN_STARTED", "Sisyphus started the project safety gate."),
        ],
      });
      const changedFiles = await this.dependencies.workspaces.changedSinceBase(run.workspace, integration.commitId);
      const safety = this.#project === "existing"
        ? { ...(await scanChangedFiles(integration.workspace, changedFiles)), executionPlan: "package" as const }
        : await scanWorkspace(integration.workspace);
      if (!safety.passed) {
        const corrected = await this.#correctSafety(run, integration, safety.findings);
        if (corrected === undefined) return;
        integration = corrected;
        continue;
      }
      await run.coordinator.transition({
        reduce: (current) => ({
          ...current,
          status: "sandbox-running",
          safety: { status: "passed", findings: safety.findings.length },
          sandbox: { status: "queued", buildId: null, detectedPort: null },
        }),
        events: (current) => [event(current.id, "SAFETY_SCAN_PASSED", "The project passed the static safety gate.")],
      });
      const execution = await this.#execute(run, integration, safety.executionPlan);
      const attributions = execution.result === undefined || execution.result.passed ? [] : this.#blame(run, execution.result);
      const [attribution, ...others] = attributions;
      const isGuess = attribution !== undefined && attribution.confidence < penaltyConfidence;
      if (
        execution.result !== undefined &&
        attribution !== undefined &&
        this.dependencies.client !== undefined &&
        this.#mayAsk(run, attribution.agentId) &&
        (!isGuess || (guesses < maximumGuesses && !this.#clearedAgentIds.has(attribution.agentId)))
      ) {
        if (isGuess) guesses += 1;
        const trace = failureTrace(execution.result);
        const feedback = [
          "The merged project failed its checks. Compare what the failed check expects with the request, then fix the cause.",
          "Never change, weaken or remove a check that the project had before this request.",
          "Only a test that was written for this request can be the mistake itself: if it expects something that the request does not say, correct the test instead of the code.",
        ].join(" ");
        const alsoAsked = others.filter(({ agentId }) => this.#mayAsk(run, agentId));
        const corrected = await this.#correct(
          run,
          integration,
          new Map([attribution, ...alsoAsked].map((item, index) => [item.agentId, [{
            check: "Execution verification",
            detail: trace,
            feedback: isGuess
              ? `${feedback} The output does not show whose work is the cause. If yours is not, change nothing.\n${trace}`
              : index === 0
                ? `${feedback}\n${trace}`
                : `${feedback} The output names your files, but another agent looks at it too. If your own work is not the cause, change nothing.\n${trace}`,
            confidence: item.confidence,
            optional: isGuess || index > 0,
          }]])),
          `The ${execution.backend} execution failed, so its output went back to the responsible agent.`,
        );
        if (corrected === undefined) return;
        integration = corrected;
        continue;
      }
      const part = attribution === undefined ? undefined : await this.#findPassingPart(run, integration, [attribution.requirementId]);
      const kept = part === undefined
        ? await this.#keepResult(
            run,
            integration,
            execution.result?.passed !== true ? "unverified" : this.#unresolvedRequirementIds.size > 0 ? "unreviewed" : "verified",
          )
        : await this.#keepResult(run, part.integration, "part", part.leftOut);
      await run.coordinator.transition({
        reduce: (current) => {
          const next = projectExecutionResult(current, execution, attribution, this.#unresolvedRequirementIds);
          return { ...markPassingPart(next, part), evidence: [...next.evidence, kept.evidence].slice(-50) };
        },
        events: (current) => [
          event(current.id, "FILE_CHANGED", kept.summary),
          ...executionEvents(current.id, execution, this.#unresolvedRequirementIds),
        ],
      });
      await this.#recordExecutionSkillOutcomes(run, execution.result, attribution);
      return;
    }
  }

  async #correctSafety(
    run: Run,
    integration: IntegratedWorkspace,
    findings: readonly SafetyFinding[],
  ): Promise<IntegratedWorkspace | undefined> {
    const critical = findings.filter((finding) => finding.severity === "critical").map((finding) => finding.detail);
    const detail = critical.join(" ") || "The safety policy rejected the project.";
    const owner = this.#suspects(run).find((suspect) => suspect.filesChanged.some((path) => detail.includes(path)));
    const canCorrect = owner !== undefined &&
      this.dependencies.client !== undefined &&
      this.#exhaustedBuilders(run, [owner.agentId]).length === 0;
    if (canCorrect) {
      return this.#correct(
        run,
        integration,
        new Map([[owner.agentId, [{
          check: "Safety gate",
          detail,
          feedback: `The safety gate rejected your files. Reach the same goal without this: ${detail}`,
          confidence: 0.9,
        }]]]),
        "The safety gate rejected the project, so its findings went back to the responsible agent.",
      );
    }
    await run.coordinator.transition({
      reduce: (current) => ({
        ...block(current, evidence({ check: "Safety gate", outcome: "failed", detail })),
        safety: { status: "failed", findings: findings.length },
      }),
      events: (current) => [
        event(current.id, "SAFETY_SCAN_FAILED", "The safety gate blocked project execution."),
        event(current.id, "WORKFLOW_BLOCKED", "The safety gate blocked project execution."),
      ],
    });
    return undefined;
  }

  /** Everyone whose work is in the project, latest merge last. */
  #suspects(run: Run): readonly Suspect[] {
    const agents = new Map(run.coordinator.current().agents.map((agent) => [agent.id, agent]));
    return run.buildAssignments
      .toSorted((left, right) => this.#mergeOrder.indexOf(left.agentId) - this.#mergeOrder.indexOf(right.agentId))
      .map((assignment) => ({
        agentId: assignment.agentId,
        requirementId: assignment.requirement.id,
        filesChanged: agents.get(assignment.agentId)?.filesChanged ?? [],
      }));
  }

  /** When the output points at nobody for certain, those who have not looked at it yet come first. */
  #blame(run: Run, result: ExecutionResult): readonly Attribution[] {
    const suspects = this.#suspects(run);
    const found = attributeExecutionFailures(result, suspects);
    const confidence = found[0]?.confidence ?? 1;
    if (confidence >= penaltyConfidence) return found;
    const open = suspects.filter(({ agentId }) => this.#mayAsk(run, agentId) && !this.#clearedAgentIds.has(agentId));
    if (open.length === 0) return found;
    return attributeExecutionFailures(result, open).map((item) => ({ ...item, confidence: Math.min(item.confidence, confidence) }));
  }

  #mayAsk(run: Run, agentId: string): boolean {
    return this.#exhaustedBuilders(run, [agentId]).length === 0;
  }

  async #execute(
    run: Run,
    integration: IntegratedWorkspace,
    expectedPlan: "package" | "static-site",
  ): Promise<ProjectExecution> {
    return this.dependencies.executor.execute({
      taskId: run.coordinator.current().id,
      integrationCommit: integration.commitId,
      workspace: integration.workspace,
      expectedPlan,
      signal: this.#signal,
      shouldContinue: () => this.dependencies.isExecutionPermitted(),
      onExecutionStarted: async ({ backend, executionId, detectedPort }) => {
        await run.coordinator.transition({
          reduce: (current) => ({
            ...current,
            sandbox: { status: "running", buildId: executionId, detectedPort },
          }),
          events: (current) => executionStartedEvents(current.id, backend, executionId),
        });
      },
    });
  }

  /**
   * One requirement that cannot be finished must not cost the operator everything the other
   * agents did finish. The part that passes the checks is kept, or else everything that was
   * merged, unless the safety gate objects to it.
   */
  async #keepPartialResult(run: Run, failures: readonly FailedAssignment[] = []): Promise<void> {
    const merged = this.#merged;
    if (merged === undefined || this.#result !== undefined) return;
    const part = failures.length === 0
      ? undefined
      : await this.#findPassingPart(run, merged, failures.map((failure) => failure.requirementId));
    if (part === undefined) {
      await this.dependencies.workspaces.resetIntegration(run.workspace, merged.commitId);
      if (!(await this.#isSafe(run, merged))) return;
    }
    const kept = part === undefined
      ? await this.#keepResult(run, merged, "unfinished")
      : await this.#keepResult(run, part.integration, "part", part.leftOut);
    await run.coordinator.transition({
      reduce: (current) => ({ ...markPassingPart(current, part), evidence: [...current.evidence, kept.evidence].slice(-50) }),
      events: (current) => [event(current.id, "FILE_CHANGED", kept.summary)],
    });
  }

  async #isSafe(run: Run, integration: IntegratedWorkspace): Promise<boolean> {
    const safety = this.#project === "existing"
      ? await scanChangedFiles(
          integration.workspace,
          await this.dependencies.workspaces.changedSinceBase(run.workspace, integration.commitId),
        )
      : await scanWorkspace(integration.workspace);
    return safety.passed;
  }

  /**
   * Leaves out the failed requirements and whatever depends on them, then runs the checks on
   * the rest. This costs no model call, and only checks that pass count as an answer.
   */
  async #findPassingPart(
    run: Run,
    integration: IntegratedWorkspace,
    failedRequirementIds: readonly string[],
  ): Promise<PassingPart | undefined> {
    if (this.#project !== "existing" || this.dependencies.executor.runsChecks !== true) return undefined;
    const leftOut = new Set(failedRequirementIds);
    for (let round = 1; round <= maximumPartRounds; round += 1) {
      addDependents(leftOut, run.dependsOn);
      if (run.buildAssignments.every(({ requirement }) => leftOut.has(requirement.id))) return undefined;
      const rest = await this.dependencies.workspaces.withoutAssignments({
        task: run.workspace,
        commitId: integration.commitId,
        assignmentIds: run.buildAssignments.filter(({ requirement }) => leftOut.has(requirement.id)).map(({ agentId }) => agentId),
      });
      if (rest === undefined || !(await this.#isSafe(run, rest))) return undefined;
      const { result } = await this.#execute(run, rest, "package");
      if (result === undefined) return undefined;
      if (result.passed) {
        const passing = run.buildAssignments
          .filter(({ requirement }) => !leftOut.has(requirement.id) && !this.#unresolvedRequirementIds.has(requirement.id));
        for (const { agentId } of passing) this.#settleAttempt(agentId, "passed");
        const kept = passing.map(({ requirement }) => requirement.id);
        return { integration: rest, kept: new Set(kept), leftOut };
      }
      const next = attributeExecutionFailures(result, this.#suspects(run).filter(({ requirementId }) => !leftOut.has(requirementId)))[0];
      if (next === undefined || next.confidence < penaltyConfidence) return undefined;
      leftOut.add(next.requirementId);
    }
    return undefined;
  }

  /** Work is never thrown away: a failed result is kept under a name that says so. */
  async #keepResult(
    run: Run,
    integration: IntegratedWorkspace,
    state: "verified" | "unreviewed" | "unverified" | "unfinished" | "part",
    leftOut: ReadonlySet<string> = new Set(),
  ): Promise<{ readonly evidence: EngineeringEvidence; readonly summary: string }> {
    const complete = state === "verified";
    if (this.#project === "generated") {
      const archive = await this.dependencies.workspaces.archiveIntegration(integration.workspace);
      this.#result = { kind: "directory", directory: archive.directory, complete };
      return {
        evidence: evidence({
          check: "Generated source archive",
          outcome: "passed",
          detail: `Saved the ${complete ? "integrated" : state} source to ${archive.directory}.`,
        }),
        summary: `Saved the ${complete ? "generated" : state} source to execution folder ${archive.slot}.`,
      };
    }
    const delivery = await this.dependencies.workspaces.deliver({
      task: run.workspace,
      commitId: integration.commitId,
      branch: `sisyphus/${run.task.operation.id}${complete ? "" : "-needs-attention"}`,
      summary: commitMessage(run.coordinator.current(), state === "part" ? [...leftOut] : []),
    });
    this.#result = {
      kind: "branch",
      branch: delivery.branch,
      complete,
      ...(state === "part" ? { leftOut: [...leftOut].toSorted() } : {}),
    };
    const detail = state === "part"
      ? `Added the part that passes every check to the target repository as branch ${delivery.branch}. It leaves out ${[...leftOut].toSorted().join(", ")}.`
      : `Added the ${state} result to the target repository as branch ${delivery.branch}.`;
    return {
      evidence: evidence({ check: "Delivery branch", outcome: "passed", detail }),
      summary: `${detail} The working tree was not changed.`,
    };
  }

  async #recordReviewWarning(input: {
    readonly coordinator: TaskOperationCoordinator;
    readonly failures: readonly ReviewFailure[];
    readonly exhausted: readonly FailedAssignment[];
  }): Promise<void> {
    const affectedBuilderIds = new Set(input.exhausted.map((failure) => failure.agentId));
    const reviewerIds = new Set(input.failures.map((failure) => failure.reviewerAgentId));
    const detail = input.failures
      .map((failure) => `${failure.criterion}: ${failure.evidence}`)
      .join(" ")
      .slice(0, 500);
    await input.coordinator.transition({
      reduce: (current) => ({
        ...current,
        status: "integrating",
        agents: current.agents.map((agent) => {
          if (affectedBuilderIds.has(agent.id)) {
            return {
              ...agent,
              status: "completed",
              activity: "waiting-for-integration",
              activityDetail: "Review retries reached the limit; continuing to deterministic local verification.",
              score: reviewWarningScore(),
              updatedAt: new Date().toISOString(),
            };
          }
          if (reviewerIds.has(agent.id)) {
            return {
              ...agent,
              status: "completed",
              score: reviewFindingScore(),
              updatedAt: new Date().toISOString(),
            };
          }
          return agent;
        }),
        evidence: [
          ...current.evidence,
          evidence({
            check: "Review warning",
            outcome: "failed",
            detail: `Review retries reached the limit. Sisyphus is continuing to the safety and local verification gates. ${detail}`.slice(0, 500),
            requirementId: input.exhausted[0]?.requirementId ?? null,
            primaryAgentId: input.exhausted[0]?.agentId ?? null,
            confidence: 0.8,
          }),
        ].slice(-50),
      }),
      events: (current) => [
        ...input.exhausted.map((failure) =>
          event(current.id, "FAILURE_ATTRIBUTED", `Sisyphus recorded a non-terminal review warning for ${failure.requirementId}.`),
        ),
        event(current.id, "REVIEW_WARNING_RECORDED", "Review retries reached their limit; proceeding to deterministic safety and local verification."),
        event(current.id, "SCORE_UPDATED", "Sisyphus updated scores from the recorded review evidence."),
      ],
    });
  }

  async #runAssignment(input: {
    readonly run: Run;
    readonly assignment: PreparedAssignment;
    readonly baseCommit?: string | undefined;
    readonly projectContext?: readonly ProjectContextFile[] | undefined;
    readonly reviewableRequirements?: readonly EngineeringRequirement[];
    readonly startAttempt?: number;
    readonly feedback?: string;
    readonly mayLeaveUnchanged?: boolean;
  }): Promise<AssignmentResult> {
    const client = this.dependencies.client;
    if (client === undefined) return this.#runLocalStaticAssignment(input);
    const { run, assignment } = input;
    const { coordinator, task } = run;
    const startedAt = Date.now();
    const readAgent = (): EngineeringAgentSummary => {
      const agent = coordinator.current().agents.find((candidate) => candidate.id === assignment.agentId);
      if (agent === undefined) throw new Error("The assignment agent is no longer present in the operation snapshot.");
      return agent;
    };
    let feedback = input.feedback;
    let rejectedDigest: string | undefined;
    let repeated = false;
    for (let attempt = input.startAttempt ?? 1; attempt <= maximumAttempts; attempt += 1) {
      // The last attempt, or an agent that repeats itself, gets a different model or CLI.
      const reassigned =
        (attempt === maximumAttempts || repeated) &&
        client.hasFallbackModel({ modelTier: task.modelTier, role: assignment.role });
      const { role, difficulty } = assignment;
      const writtenBy = assignment.phase === "review"
        ? run.buildAssignments.flatMap(({ agentId }) => coordinator.current().agents.find(({ id }) => id === agentId)?.model ?? [])
        : undefined;
      const work = { role, difficulty, ...(writtenBy === undefined ? {} : { writtenBy }) };
      const model = this.#modelFor(task, { ...work, iteration: attempt, reassigned });
      // A failed attempt can also have moved the work to a stronger model of the same agent.
      const moved = reassigned || (attempt > 1 && model !== this.#modelFor(task, { ...work, iteration: attempt - 1 }));
      const workingAgent: EngineeringAgentSummary = {
        ...readAgent(),
        model,
        iteration: attempt,
        status: "working",
        activity: assignment.phase === "review" ? "reviewing-failure" : "editing-files",
        activityDetail:
          assignment.phase === "review"
            ? `Reviewing the integrated project for ${assignment.requirement.id}.`
            : `Working on ${assignment.requirement.id} in an isolated branch.`,
        updatedAt: new Date().toISOString(),
      };
      await coordinator.transition({
        reduce: (current) => ({ ...replaceAgent(current, workingAgent), status: "working" }),
        events: (current) => [
          ...(moved
            ? [event(current.id, "AGENT_REASSIGNED", `${workingAgent.role} moved to ${workingAgent.model} for this attempt.`)]
            : []),
          event(current.id, "AGENT_STARTED", `${workingAgent.role} started iteration ${attempt} for ${assignment.requirement.id}.`),
        ],
      });
      let checkout: AgentCheckout | undefined;
      const attemptedAt = Date.now();
      let answered: ProposalResult | undefined;
      const describeAttempt = (): Omit<Attempt, "outcome"> => ({
        model: answered?.model ?? model,
        kind: workKind(assignment.role),
        difficulty,
        durationMs: Date.now() - attemptedAt,
        tokens: answered?.tokens,
        dollars: answered?.dollars,
      });
      try {
        const answer = await withInfrastructureRetry({
          signal: this.#signal,
          ...(this.dependencies.limits.backoff === undefined ? {} : { policy: this.dependencies.limits.backoff }),
          operation: async (): Promise<ProposalResult> => {
            this.#assertBudget();
            await this.#assertExecutionPermitted();
            // A retry after an outage starts from a clean copy, never from half-finished edits.
            await checkout?.dispose();
            checkout = client.needsCheckout
              ? await this.dependencies.workspaces.openAgentCheckout({ task: run.workspace, baseCommit: input.baseCommit })
              : undefined;
            return this.#charge(client.proposePatch({
              request: task.request,
              modelTier: task.modelTier,
              project: this.#project,
              requirement: assignment.requirement,
              ...work,
              iteration: attempt,
              skills: assignment.skills,
              checkout,
              maxDollars: this.#dollarsLeft(),
              signal: this.#signal,
              ...(feedback === undefined ? {} : { feedback }),
              ...(input.projectContext === undefined ? {} : { projectContext: input.projectContext }),
              ...(input.reviewableRequirements === undefined ? {} : { reviewableRequirements: input.reviewableRequirements }),
              ...(reassigned ? { reassigned: true } : {}),
            }));
          },
          onRetry: async (failure, delayMs) => {
            await coordinator.transition({
              reduce: (current) =>
                replaceAgent(current, {
                  ...readAgent(),
                  activityDetail: `${delayMs === 0 ? "Moving to another agent" : `Waiting ${Math.ceil(delayMs / 1_000)} s`} after a provider problem (${failure.reason}). This does not use an attempt.`,
                  updatedAt: new Date().toISOString(),
                }),
              events: [],
            });
          },
        });
        answered = answer;
        const digest = proposalDigest(answer.proposal);
        if (digest === rejectedDigest) {
          throw new RepeatedProposalError(feedback ?? "The same change was already rejected.");
        }
        rejectedDigest = digest;
        const rejections = [
          ...validateProposalPolicy({
            role: assignment.role,
            proposal: answer.proposal,
            productContract: this.#project === "existing" ? undefined : deriveProductContract(task.request),
            project: this.#project,
            ...(answer.change === undefined ? {} : { changedPaths: [...answer.change.changedPaths, ...answer.change.deletedPaths] }),
          }),
          ...validateReviewVerification({
            phase: assignment.phase,
            verification: answer.proposal.verification,
            reviewableRequirements: input.reviewableRequirements ?? [],
          }),
        ];
        if (rejections.length > 0) throw new Error(rejections.join(" "));
        const change = await this.dependencies.workspaces.applyAgentProposal({
          task: run.workspace,
          assignmentId: assignment.agentId,
          role: assignment.role,
          iteration: attempt,
          proposal: answer.proposal,
          ...(input.baseCommit === undefined ? {} : { baseCommit: input.baseCommit }),
          ...(answer.change === undefined || checkout === undefined
            ? {}
            : {
                checkout: {
                  directory: (checkout as AgentCheckout).directory,
                  commitId: answer.change.commitId,
                  changedPaths: [...answer.change.changedPaths, ...answer.change.deletedPaths],
                },
              }),
        });
        if (assignment.phase === "build") {
          this.#openAttempts.set(assignment.agentId, { attempt: describeAttempt(), note: answer.note });
        }
        const completedAgent: EngineeringAgentSummary = {
          ...workingAgent,
          model: answer.model,
          branch: change.branch,
          status: "completed",
          activity: answer.proposal.safeActivity,
          activityDetail: answer.proposal.safeActivityDetail,
          // A correction adds to the agent's earlier files. Blame needs all of them.
          filesChanged: [...new Set([...change.filesChanged, ...workingAgent.filesChanged])].slice(0, 200),
          commitId: change.commitId,
          updatedAt: new Date().toISOString(),
        };
        await coordinator.transition({
          reduce: (current) => replaceAgent(current, completedAgent),
          events: (current) => [
            event(current.id, "FILE_CHANGED", `${completedAgent.role} committed ${change.filesChanged.length} changed files for ${assignment.requirement.id}.`),
            event(current.id, "AGENT_COMPLETED", `${completedAgent.role} completed its isolated assignment.`),
          ],
        });
        return {
          kind: "completed",
          agentId: assignment.agentId,
          branch: change.branch,
          ...(answer.proposal.verification === undefined ? {} : { verification: answer.proposal.verification }),
        };
      } catch (error: unknown) {
        // Stopping, or running out of budget, ends the task. It is not something the agent did wrong.
        if (this.#signal.aborted || error instanceof EngineeringExecutionStoppedError || error instanceof BudgetExceededError) {
          throw error;
        }
        if (input.mayLeaveUnchanged === true && error instanceof UnchangedWorkError) {
          const agent: EngineeringAgentSummary = {
            ...readAgent(),
            status: "completed",
            activity: "waiting-for-integration",
            activityDetail: "Looked at the failed check and found nothing to change in its own work.",
            updatedAt: new Date().toISOString(),
          };
          await coordinator.transition({
            reduce: (current) => replaceAgent(current, agent),
            events: (current) => [event(current.id, "AGENT_COMPLETED", `${agent.role} found nothing to change for the failed check.`)],
          });
          return { kind: "unchanged", agentId: assignment.agentId };
        }
        const infrastructure = error instanceof AgentInfrastructureError;
        const crashed = error instanceof AgentCrashError;
        if (!infrastructure && assignment.phase === "build") this.#attempts.push({ ...describeAttempt(), outcome: "failed" });
        const message = (error instanceof Error ? error.message : "The agent did not return an accepted change.").slice(0, 2_000);
        const finalAttempt = infrastructure || attempt === maximumAttempts;
        repeated = error instanceof RepeatedProposalError;
        const failedAgent: EngineeringAgentSummary = {
          ...readAgent(),
          iteration: attempt,
          status: finalAttempt ? "failed" : "retrying",
          activity: infrastructure ? "blocked-by-configuration" : "preparing-retry",
          activityDetail: infrastructure
            ? "The agent could not be reached. Its work was not judged."
            : finalAttempt
              ? "The three-attempt limit was reached."
              : "Preparing targeted corrective feedback.",
          updatedAt: new Date().toISOString(),
        };
        await coordinator.transition({
          reduce: (current) => ({
            ...replaceAgent(current, failedAgent),
            status: finalAttempt ? current.status : "retrying",
          }),
          events: (current) =>
            infrastructure
              ? [event(current.id, "FAILURE_ATTRIBUTED", `${assignment.role} could not run: ${message}`)]
              : finalAttempt
                ? [event(current.id, "FAILURE_ATTRIBUTED", `${assignment.role} exhausted the targeted attempt limit for ${assignment.requirement.id}.`)]
                : [
                    event(current.id, "FEEDBACK_GENERATED", `Sisyphus generated focused feedback for ${assignment.requirement.id}: ${message}`),
                    event(current.id, "AGENT_RETRYING", `${assignment.role} is retrying only ${assignment.requirement.id}.`),
                  ],
        });
        if (infrastructure || (crashed && finalAttempt)) {
          return { kind: "failed", agentId: assignment.agentId, message, penalize: false };
        }
        if (finalAttempt) {
          await this.#recordSkillOutcome({
            task,
            agent: failedAgent,
            requirementId: assignment.requirement.id,
            skills: assignment.skills,
            outcome: "failed",
            durationMs: Date.now() - startedAt,
            evidence: message.slice(0, 1_000),
            score: rejectedBeforeSandboxScore(),
          });
          return { kind: "failed", agentId: assignment.agentId, message, penalize: true };
        }
        // The next attempt cannot fix a crash of the program that ran this one.
        if (!crashed) feedback = message;
      } finally {
        await (checkout as AgentCheckout | undefined)?.dispose();
      }
    }
    return { kind: "failed", agentId: assignment.agentId, message: "No attempt was left for this assignment.", penalize: false };
  }

  async #runLocalStaticAssignment(input: {
    readonly run: Run;
    readonly assignment: PreparedAssignment;
    readonly baseCommit?: string | undefined;
    readonly projectContext?: readonly ProjectContextFile[] | undefined;
    readonly reviewableRequirements?: readonly EngineeringRequirement[];
  }): Promise<AssignmentResult> {
    await this.#assertExecutionPermitted();
    const currentAgent = input.run.coordinator.current().agents.find((agent) => agent.id === input.assignment.agentId);
    if (currentAgent === undefined) {
      throw new Error("The local static assignment agent is no longer present in the operation snapshot.");
    }
    const workingAgent: EngineeringAgentSummary = {
      ...currentAgent,
      model: "local-static-fallback",
      iteration: 1,
      status: "working",
      activity: input.assignment.phase === "review" ? "analyzing-requirements" : "editing-files",
      activityDetail:
        input.assignment.phase === "review"
          ? `Reviewing the integrated browser preview for ${input.assignment.requirement.id}.`
          : `Preparing a browser-only implementation for ${input.assignment.requirement.id}.`,
      updatedAt: new Date().toISOString(),
    };
    await input.run.coordinator.transition({
      reduce: (current) => ({ ...replaceAgent(current, workingAgent), status: "working" }),
      events: (current) => [
        event(
          current.id,
          "AGENT_STARTED",
          input.assignment.phase === "review"
            ? `${workingAgent.role} started an evidence-based review for ${input.assignment.requirement.id}.`
            : `${workingAgent.role} started the local static implementation for ${input.assignment.requirement.id}.`,
        ),
      ],
    });
    const proposal = input.assignment.phase === "review"
      ? createLocalStaticFallbackReviewProposal({
          request: input.run.task.request,
          requirement: input.assignment.requirement,
          role: workingAgent.role,
          projectContext: input.projectContext ?? [],
          reviewableRequirements: input.reviewableRequirements ?? [],
        })
      : createLocalStaticFallbackProposal({
          request: input.run.task.request,
          requirement: input.assignment.requirement,
          iteration: workingAgent.iteration,
        });
    const policyFailures = validateProposalPolicy({
      role: workingAgent.role,
      proposal,
      productContract: deriveProductContract(input.run.task.request),
    });
    if (policyFailures.length > 0) throw new Error(policyFailures.join(" "));
    const change = await this.dependencies.workspaces.applyAgentProposal({
      task: input.run.workspace,
      assignmentId: workingAgent.id,
      role: workingAgent.role,
      iteration: workingAgent.iteration,
      proposal,
      ...(input.baseCommit === undefined ? {} : { baseCommit: input.baseCommit }),
    });
    const completedAgent: EngineeringAgentSummary = {
      ...workingAgent,
      branch: change.branch,
      status: "completed",
      activity: proposal.safeActivity,
      activityDetail: proposal.safeActivityDetail,
      filesChanged: [...change.filesChanged],
      commitId: change.commitId,
      updatedAt: new Date().toISOString(),
    };
    await input.run.coordinator.transition({
      reduce: (current) => replaceAgent(current, completedAgent),
      events: (current) => [
        event(
          current.id,
          "FILE_CHANGED",
          `${completedAgent.role} created ${change.filesChanged.length} ${input.assignment.phase === "review" ? "review evidence" : "local static"} file${change.filesChanged.length === 1 ? "" : "s"} for ${input.assignment.requirement.id}.`,
        ),
        event(
          current.id,
          "AGENT_COMPLETED",
          `${completedAgent.role} completed the local static ${input.assignment.phase === "review" ? "review" : "implementation"}.`,
        ),
      ],
    });
    return {
      kind: "completed",
      agentId: completedAgent.id,
      branch: change.branch,
      ...(proposal.verification === undefined ? {} : { verification: proposal.verification }),
    };
  }

  #modelFor(
    task: LeasedEngineeringTask,
    work: Omit<Parameters<SpecialistClient["modelForRole"]>[0], "modelTier">,
  ): string {
    return this.dependencies.client?.modelForRole({ modelTier: task.modelTier, ...work }) ?? "local-static-fallback";
  }

  /** Merges the branches in order. After a conflict, only the agent whose branch did not fit does its work again. */
  async #integrateAssignments(input: {
    readonly run: Run;
    readonly results: readonly CompletedAssignment[];
    readonly baseCommit?: string | undefined;
  }): Promise<IntegrationResult> {
    let baseCommit = input.baseCommit;
    let pending = [...input.results];
    for (;;) {
      const outcome = await this.#merge(input.run, pending, baseCommit);
      if (outcome.kind === "integrated") return outcome;
      const redone = await this.#redoAfterConflict(input.run, outcome);
      if (redone.kind === "failed") return redone;
      baseCommit = outcome.baseCommit;
      pending = [redone.result, ...pending.slice(pending.indexOf(outcome.result) + 1)];
    }
  }

  async #merge(
    run: Run,
    pending: readonly CompletedAssignment[],
    baseCommit: string | undefined,
  ): Promise<{ readonly kind: "integrated"; readonly integration: IntegratedWorkspace } | MergeConflict> {
    await run.coordinator.transition({
      reduce: (current) => ({ ...current, status: "integrating" }),
      events: (current) => [
        event(current.id, "INTEGRATION_STARTED", "Sisyphus began merging specialist branches into an isolated integration workspace."),
      ],
    });
    const integration = await this.dependencies.workspaces.integrate({
      task: run.workspace,
      branches: pending.map((result) => result.branch),
      ...(baseCommit === undefined ? {} : { baseCommit }),
      combineAdditions: this.dependencies.executor.runsChecks === true,
    });
    if (integration.kind === "integrated") {
      const { combinedFiles } = integration;
      if (combinedFiles.length > 0) {
        await run.coordinator.transition({
          reduce: (current) => current,
          events: (current) => [
            event(current.id, "FILE_CHANGED", `More than one agent added lines at the same place in ${combinedFiles.join(", ")}. Sisyphus kept them all, and the checks run on the result.`),
          ],
        });
      }
      for (const { agentId } of pending) {
        const earlier = this.#mergeOrder.indexOf(agentId);
        if (earlier >= 0) this.#mergeOrder.splice(earlier, 1);
        this.#mergeOrder.push(agentId);
      }
      this.#merged = { workspace: integration.workspace, commitId: integration.commitId };
      await this.#saveCheckpoint(run);
      return { kind: "integrated", integration: this.#merged };
    }
    const result = pending.find((candidate) => candidate.branch === integration.branch);
    const prepared = result === undefined ? undefined : run.preparedByAgentId.get(result.agentId);
    if (result === undefined || prepared === undefined) {
      throw new Error(`A merge conflict in ${integration.conflictingFiles.join(", ")} could not be matched to an agent.`);
    }
    return {
      kind: "conflict",
      result,
      prepared,
      baseCommit: integration.baseCommit,
      detail: integration.detail,
      files: integration.conflictingFiles.join(", "),
      // Read now: the integration folder moves on as soon as the next branch is merged.
      projectContext: await this.#contextFor(
        run,
        { workspace: integration.workspace, commitId: integration.baseCommit },
        prepared,
        integration.conflictingFiles,
      ),
    };
  }

  async #redoAfterConflict(
    run: Run,
    conflict: MergeConflict,
  ): Promise<
    | { readonly kind: "completed"; readonly result: CompletedAssignment }
    | { readonly kind: "failed"; readonly failures: readonly FailedAssignment[] }
  > {
    const { prepared, files, detail } = conflict;
    const agent = run.coordinator.current().agents.find((candidate) => candidate.id === prepared.agentId);
    if (agent === undefined) throw new Error(`A merge conflict in ${files} could not be matched to an agent.`);
    if (agent.iteration >= maximumAttempts) {
      return {
        kind: "failed",
        failures: [{
          agentId: agent.id,
          requirementId: prepared.requirement.id,
          message: detail,
          check: "Integration conflict",
          confidence: 0.95,
          // Two agents touched the same lines. That is a planning problem, not a skill problem.
          penalize: false,
        }],
      };
    }
    await run.coordinator.transition({
      reduce: (current) => ({
        ...replaceAgent(current, {
          ...agent,
          status: "retrying",
          activity: "resolving-conflict",
          activityDetail: `Resolving an integration conflict in ${files}.`,
          updatedAt: new Date().toISOString(),
        }),
        status: "retrying",
        evidence: [
          ...current.evidence,
          evidence({
            check: "Integration conflict",
            outcome: "failed",
            detail,
            requirementId: prepared.requirement.id,
            primaryAgentId: agent.id,
            confidence: 0.95,
          }),
        ].slice(-50),
      }),
      events: (current) => [
        event(current.id, "INTEGRATION_CONFLICT", `The integration workspace found a real Git conflict in ${files}.`),
        event(current.id, "FEEDBACK_GENERATED", `Sisyphus generated scoped conflict feedback for ${prepared.requirement.id}.`),
        event(current.id, "AGENT_RETRYING", `${agent.role} is redoing only ${prepared.requirement.id} on top of the merged work.`),
      ],
    });
    const retried = await this.#runAssignment({
      run,
      assignment: prepared,
      baseCommit: conflict.baseCommit,
      startAttempt: agent.iteration + 1,
      projectContext: conflict.projectContext,
      feedback: `Your change could not be merged. ${detail}\nYou now start from the merged project, which already contains the other agent's version of ${files}. Keep their work and add what ${prepared.requirement.id} needs to it.`,
    });
    return retried.kind !== "completed"
      ? { kind: "failed", failures: failuresFromResults([retried], run.preparedByAgentId) }
      : { kind: "completed", result: retried };
  }

  async #blockAssignments(run: Run, failures: readonly FailedAssignment[]): Promise<void> {
    const failureByAgentId = new Map(failures.map((failure) => [failure.agentId, failure]));
    await run.coordinator.transition({
      reduce: (current) => ({
        ...current,
        status: "blocked",
        requirements: current.requirements.map((requirement) => {
          const failure = failures.find((candidate) => candidate.requirementId === requirement.id);
          return failure === undefined
            ? requirement
            : { ...requirement, status: failure.penalize ? "failed" as const : "blocked" as const };
        }),
        agents: current.agents.map((agent) => {
          const failure = failureByAgentId.get(agent.id);
          if (failure === undefined) return agent;
          return {
            ...agent,
            status: failure.penalize ? "failed" as const : "blocked" as const,
            score: failure.penalize ? rejectedBeforeSandboxScore() : agent.score,
            updatedAt: new Date().toISOString(),
          };
        }),
        evidence: [
          ...current.evidence,
          ...failures.map((failure) =>
            evidence({
              check: failure.check,
              outcome: failure.penalize ? "failed" : "blocked",
              detail: failure.message,
              requirementId: failure.requirementId,
              primaryAgentId: failure.agentId,
              confidence: failure.confidence,
            }),
          ),
        ].slice(-50),
      }),
      events: (current) => [
        ...failures.map((failure) =>
          event(current.id, "FAILURE_ATTRIBUTED", `${failure.requirementId} stopped the task (${failure.check}): ${failure.message}`),
        ),
        event(current.id, "WORKFLOW_BLOCKED", "The project needs attention after targeted recovery did not finish every requirement."),
      ],
    });
    await Promise.all(
      failures.filter((failure) => failure.penalize).map(async (failure) => {
        const prepared = run.preparedByAgentId.get(failure.agentId);
        const agent = run.coordinator.current().agents.find((candidate) => candidate.id === failure.agentId);
        if (prepared === undefined || agent === undefined) return;
        await this.#recordSkillOutcome({
          task: run.task,
          agent,
          requirementId: prepared.requirement.id,
          skills: prepared.skills,
          outcome: "failed",
          durationMs: 0,
          evidence: failure.message.slice(0, 1_000),
          score: rejectedBeforeSandboxScore(),
        });
      }),
    );
  }

  async #recordExecutionSkillOutcomes(
    run: Run,
    result: ExecutionResult | undefined,
    attribution: Attribution | undefined,
  ): Promise<void> {
    if (result === undefined) return;
    // A result that nobody tested or reviewed proves nothing about the agents.
    const isJudged = run.reviewAssignments.length > 0 || result.checks.some((check) => check.status === "passed");
    if (result.passed && !isJudged) this.#attempts.length = 0;
    const durationMs = result.checks.reduce((total, check) => total + check.durationMs, 0);
    const outcomes = run.coordinator.current().agents.flatMap((agent): readonly {
      readonly agent: EngineeringAgentSummary;
      readonly prepared: PreparedAssignment;
      readonly outcome: "passed" | "failed";
    }[] => {
      const prepared = run.preparedByAgentId.get(agent.id);
      if (prepared === undefined) return [];
      if (result.passed) {
        return this.#unresolvedRequirementIds.has(prepared.requirement.id) ? [] : [{ agent, prepared, outcome: "passed" }];
      }
      return attribution?.agentId === agent.id && attribution.confidence >= penaltyConfidence
        ? [{ agent, prepared, outcome: "failed" }]
        : [];
    });
    if (!result.passed || isJudged) {
      for (const { agent, outcome } of outcomes) this.#settleAttempt(agent.id, outcome);
    }
    await Promise.all(
      outcomes.map(({ agent, prepared, outcome }) =>
        this.#recordSkillOutcome({
          task: run.task,
          agent,
          requirementId: prepared.requirement.id,
          skills: prepared.skills,
          outcome,
          durationMs,
          evidence: outcome === "passed"
            ? "The integrated project passed the acceptance pipeline."
            : `Execution evidence points to this agent with confidence ${attribution?.confidence ?? 0}.`,
          score: scoreFromExecution(result),
        }),
      ),
    );
  }

  #settleAttempt(agentId: string, outcome: Attempt["outcome"]): void {
    const open = this.#openAttempts.get(agentId);
    if (open === undefined) return;
    this.#openAttempts.delete(agentId);
    this.#attempts.push({ ...open.attempt, outcome });
    if (outcome === "passed" && open.note !== undefined) this.#notes.push(open.note);
  }

  /** One agent gets one verdict per task, however many stages report on it. */
  async #recordSkillOutcome(input: Parameters<WorkforceExecutionDependencies["recordSkillOutcome"]>[0]): Promise<void> {
    if (this.#judgedAgentIds.has(input.agent.id)) return;
    this.#judgedAgentIds.add(input.agent.id);
    await this.dependencies.recordSkillOutcome(input);
  }

  /** Counts what an agent run cost, whether or not it led to anything. */
  async #charge<T extends Spend & { readonly model: string }>(run: Promise<T>): Promise<T> {
    try {
      const result = await run;
      this.#count(result, result.model);
      return result;
    } catch (error: unknown) {
      const spend = costOf(error);
      // A run that never started, or was killed before it reported anything, tells nothing about its cost.
      this.#count({ tokens: spend.tokens ?? 0, dollars: spend.dollars }, "An agent");
      throw error;
    }
  }

  #count({ tokens, dollars }: Spend, model: string): void {
    this.#tokens += tokens ?? 0;
    this.#dollars += dollars ?? 0;
    if (dollars === undefined && tokens !== 0) this.#unpriced ??= model;
  }

  /** Checked before an agent starts. Work that is already paid for is always used. */
  #assertBudget(): void {
    const { maxTokensPerTask: tokens, maxDollarsPerTask: dollars } = this.dependencies.limits;
    if (tokens !== undefined && this.#tokens >= tokens) {
      throw new BudgetExceededError(
        "Token budget",
        `The task has used ${this.#tokens} tokens, so its limit of ${tokens} allows no further agent run.`,
      );
    }
    if (dollars === undefined) return;
    if (this.#dollars >= dollars) {
      throw new BudgetExceededError(
        "Cost budget",
        `The task has cost $${this.#dollars.toFixed(2)}, so its limit of $${dollars.toFixed(2)} allows no further agent run.`,
      );
    }
    if (this.#unpriced !== undefined) {
      throw new BudgetExceededError(
        "Cost budget",
        `${this.#unpriced} did not say what its work cost, so the limit of $${dollars.toFixed(2)} cannot be kept. Set its price with SISYPHUS_AGENT_PRICES.`,
      );
    }
  }

  /** An agent that can limit itself gets what is left, so one long run cannot use far more. */
  #dollarsLeft(): number | undefined {
    const limit = this.dependencies.limits.maxDollarsPerTask;
    return limit === undefined ? undefined : limit - this.#dollars;
  }

  async #assertExecutionPermitted(): Promise<void> {
    this.#signal.throwIfAborted();
    const permitted = await this.dependencies.isExecutionPermitted().catch((error: unknown) => {
      // The control plane did not answer. No agent caused that, and waiting usually helps.
      throw new AgentInfrastructureError({
        reason: "unavailable",
        message: error instanceof Error ? error.message : "The control plane did not answer.",
      });
    });
    if (!permitted) {
      const stopped = new EngineeringExecutionStoppedError();
      // Agents that are still running stop too, instead of finishing work nobody will accept.
      this.#stop.abort(stopped);
      throw stopped;
    }
  }

  /** After a stop the control plane rejects every update, so a rejected update can also mean "stopped". */
  async #wasStopped(error: unknown): Promise<boolean> {
    if (this.#signal.aborted || error instanceof EngineeringExecutionStoppedError) return true;
    return !(await this.dependencies.isExecutionPermitted().catch(() => true));
  }

  async #reportFailure(
    task: LeasedEngineeringTask,
    coordinator: TaskOperationCoordinator | undefined,
    error: unknown,
  ): Promise<void> {
    const detail = error instanceof Error ? error.message : "The engineering orchestrator encountered an unknown failure.";
    const overBudget = error instanceof BudgetExceededError;
    const check = overBudget ? error.check : "Engineering orchestrator";
    const failure = evidence({ check, outcome: overBudget ? "blocked" : "failed", detail });
    const events = [event(task.operation.id, "WORKFLOW_BLOCKED", `The task could not finish: ${detail}`)];
    if (coordinator === undefined) {
      await this.dependencies.publish(task, block(task.operation, failure), events);
      return;
    }
    await coordinator.transition({ reduce: (current) => block(current, failure), events });
  }
}

class AssignmentFailedError extends Error {
  public constructor(public readonly failures: readonly FailedAssignment[]) {
    super(failures.map((failure) => failure.message).join(" "));
    this.name = "AssignmentFailedError";
  }
}

class RepeatedProposalError extends Error {
  public constructor(reason: string) {
    super(`You returned the same change that was already rejected. Take a different approach. ${reason}`);
    this.name = "RepeatedProposalError";
  }
}

function proposalDigest(proposal: AgentPatchProposal): string {
  return createHash("sha256")
    .update(JSON.stringify([proposal.files, proposal.deletedPaths ?? [], proposal.verification ?? null]))
    .digest("hex");
}

function completedResults(
  results: readonly AssignmentResult[],
): readonly Extract<AssignmentResult, { readonly kind: "completed" }>[] {
  return results.filter(
    (result): result is Extract<AssignmentResult, { readonly kind: "completed" }> => result.kind === "completed",
  );
}

function failuresFromResults(
  results: readonly AssignmentResult[],
  preparedByAgentId: ReadonlyMap<string, PreparedAssignment>,
): readonly FailedAssignment[] {
  return results.flatMap((result) => {
    if (result.kind !== "failed") return [];
    const prepared = preparedByAgentId.get(result.agentId);
    return [
      {
        agentId: result.agentId,
        requirementId: prepared?.requirement.id ?? "assignment",
        message: result.message,
        check: result.penalize ? "Agent assignment" : "Agent availability",
        confidence: result.penalize ? 1 : null,
        penalize: result.penalize,
      },
    ];
  });
}

function reviewFailuresFromResults(results: readonly AssignmentResult[]): readonly ReviewFailure[] {
  return results.flatMap((result) => {
    if (result.kind !== "completed" || result.verification?.verdict !== "failed") return [];
    return result.verification.findings.map((finding) => ({
      reviewerAgentId: result.agentId,
      targetRequirementId: finding.requirementId,
      criterion: finding.criterion,
      evidence: finding.evidence,
      correction: finding.correction,
    }));
  });
}

function isSecurityReviewer(
  agentId: string,
  preparedByAgentId: ReadonlyMap<string, PreparedAssignment>,
): boolean {
  return /\bsecurity\b/iu.test(preparedByAgentId.get(agentId)?.role ?? "");
}

function validateReviewVerification(input: {
  readonly phase: PreparedAssignment["phase"];
  readonly verification: AgentReviewVerification | undefined;
  readonly reviewableRequirements: readonly EngineeringRequirement[];
}): readonly string[] {
  if (input.phase !== "review") return [];
  if (input.verification === undefined) {
    return ["The review assignment did not return the required structured verification verdict."];
  }
  if (input.verification.verdict === "passed") return [];
  const allowedRequirementIds = new Set(input.reviewableRequirements.map((requirement) => requirement.id));
  if (allowedRequirementIds.size === 0) {
    return ["The review assignment has no implementation requirement available for failure attribution."];
  }
  return input.verification.findings.flatMap((finding) =>
    allowedRequirementIds.has(finding.requirementId)
      ? []
      : [`Review finding ${finding.criterion} must target an implementation requirement, not the review assignment.`],
  );
}

function newAgent(input: {
  role: string;
  model: string;
  requirementId: string;
  activity: EngineeringActivity;
  detail: string;
}): EngineeringAgentSummary {
  return {
    id: `agent-${randomUUID()}`,
    role: input.role,
    model: input.model,
    requirementIds: [input.requirementId],
    branch: "pending",
    iteration: 1,
    status: "planned",
    activity: input.activity,
    activityDetail: input.detail,
    selectedSkills: [],
    score: null,
    filesChanged: [],
    commitId: null,
    updatedAt: new Date().toISOString(),
  };
}

function replaceAgent(
  operation: EngineeringOperationSummary,
  nextAgent: EngineeringAgentSummary,
): EngineeringOperationSummary {
  return {
    ...operation,
    agents: operation.agents.map((agent) => (agent.id === nextAgent.id ? nextAgent : agent)),
  };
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
    detail: input.detail.trim().slice(0, 500) || "No detail was reported.",
    primaryAgentId: input.primaryAgentId ?? null,
    attributionConfidence: input.confidence ?? null,
  };
}

function block(
  operation: EngineeringOperationSummary,
  failedEvidence: EngineeringEvidence,
): EngineeringOperationSummary {
  return {
    ...operation,
    status: "blocked",
    agents: operation.agents.map((agent) =>
      agent.id === failedEvidence.primaryAgentId
        ? { ...agent, score: rejectedBeforeSandboxScore(), status: "failed" }
        : agent,
    ),
    evidence: [...operation.evidence, failedEvidence].slice(-50),
  };
}

function projectExecutionResult(
  operation: EngineeringOperationSummary,
  execution: ProjectExecution,
  attribution: Attribution | undefined,
  unresolvedRequirementIds: ReadonlySet<string>,
): EngineeringOperationSummary {
  const { executionId, result } = execution;
  if (result === undefined) {
    return block(
      {
        ...operation,
        sandbox: { status: "failed", buildId: executionId, detectedPort: null },
      },
      evidence({
        check: `${execution.backend} result artifact`,
        outcome: "failed",
        detail: `${execution.backend} completed without a structured execution result artifact.`,
      }),
    );
  }
  const blamed = attribution !== undefined && attribution.confidence >= penaltyConfidence ? attribution : undefined;
  const checks = result.checks.flatMap((check) => {
    if (check.status === "skipped") {
      // Saying nothing here would let an unverified result look verified.
      return check.name === "verification"
        ? [evidence({ check: check.name, outcome: "blocked", detail: check.stdout })]
        : [];
    }
    if (check.status === "passed") {
      return [evidence({ check: check.name, outcome: "passed", detail: `${check.name} completed in ${check.durationMs} ms.` })];
    }
    return [evidence({
      requirementId: attribution?.requirementId ?? null,
      check: check.name,
      outcome: "failed",
      detail: `${check.name} failed with exit code ${check.exitCode ?? "unavailable"}.`,
      primaryAgentId: attribution?.agentId ?? null,
      confidence: attribution?.confidence ?? null,
    })];
  });
  return {
    ...operation,
    // Passing checks do not replace a review that found something or never happened.
    status: result.passed && unresolvedRequirementIds.size === 0 ? "approved" : "blocked",
    requirements: operation.requirements.map((requirement) => ({
      ...requirement,
      status: unresolvedRequirementIds.has(requirement.id)
        ? "failed"
        : result.passed
          ? "passed"
          : requirement.id === blamed?.requirementId ? "failed" : requirement.status,
    })),
    agents: operation.agents.map((agent) => ({
      ...agent,
      score: (result.passed && !agent.requirementIds.some((id) => unresolvedRequirementIds.has(id))) || agent.id === blamed?.agentId
        ? scoreFromExecution(result)
        : agent.score,
    })),
    sandbox: {
      status: result.passed ? "passed" : "failed",
      buildId: executionId,
      detectedPort: result.detectedPort,
    },
    evidence: [...operation.evidence, ...checks].slice(-50),
  };
}

/** A requirement built on something that is missing cannot work either. */
function addDependents(leftOut: Set<string>, dependsOn: ReadonlyMap<string, readonly string[]>): void {
  for (let before = -1; before !== leftOut.size; ) {
    before = leftOut.size;
    for (const [id, needs] of dependsOn) if (needs.some((need) => leftOut.has(need))) leftOut.add(id);
  }
}

function markPassingPart(operation: EngineeringOperationSummary, part: PassingPart | undefined): EngineeringOperationSummary {
  if (part === undefined) return operation;
  return {
    ...operation,
    requirements: operation.requirements.map((requirement) => ({
      ...requirement,
      status: part.kept.has(requirement.id)
        ? "passed"
        : part.leftOut.has(requirement.id) && requirement.status !== "failed" ? "blocked" : requirement.status,
    })),
  };
}

function executionStartedEvents(taskId: string, backend: ExecutionBackend, executionId: string): EngineeringEventSummary[] {
  switch (backend) {
    case "local-static":
      return [
        event(taskId, "LOCAL_EXECUTION_STARTED", `Local static executor ${executionId} started a guarded loopback verification run.`),
        event(taskId, "BUILD_STARTED", "The local executor is verifying the generated static artifact without running generated commands."),
        event(taskId, "TEST_STARTED", "The local static executor records only deterministic delivery and health checks."),
      ];
    case "local-project":
      return [
        event(taskId, "LOCAL_EXECUTION_STARTED", `Local project executor ${executionId} started in the integration workspace.`),
        event(taskId, "TEST_STARTED", "Sisyphus is running the operator's own verification commands."),
      ];
    case "codebuild":
      return [
        event(taskId, "AWS_SANDBOX_STARTED", `CodeBuild ${executionId} accepted the isolated source artifact.`),
        event(taskId, "BUILD_STARTED", "The trusted sandbox runner started dependency installation and the project build."),
        event(taskId, "TEST_STARTED", "The trusted sandbox runner will execute the project's declared automated tests."),
      ];
  }
}

function executionEvents(
  taskId: string,
  execution: ProjectExecution,
  unresolvedRequirementIds: ReadonlySet<string>,
): EngineeringEventSummary[] {
  const { result } = execution;
  if (result === undefined) {
    return [
      event(taskId, "BUILD_FAILED", `${execution.backend} did not publish the required structured result artifact.`),
      event(taskId, "WORKFLOW_BLOCKED", "The project needs execution evidence before it can be approved."),
    ];
  }
  const checkEvents = result.checks.flatMap((check) => {
    if (check.name === "health-check") {
      return [
        event(taskId, "DEV_SERVER_STARTED", execution.backend === "local-static" ? "The local executor started a guarded loopback static server." : "The sandbox started a supervised development server for runtime verification."),
        event(taskId, check.status === "passed" ? "HEALTH_CHECK_PASSED" : "HEALTH_CHECK_FAILED", `Health check ${check.status}.`),
      ];
    }
    if (check.name === "tests" && check.status === "failed") {
      return [event(taskId, "TEST_FAILED", "Automated tests reported a real failure.")];
    }
    if (check.name === "dependency-security" && check.status === "failed") {
      return [event(taskId, "SECURITY_FAILED", "Dependency security checks failed in the sandbox.")];
    }
    return [];
  });
  return [
    event(taskId, result.passed ? "BUILD_PASSED" : "BUILD_FAILED", `The ${execution.backend} execution ${result.passed ? "passed" : "reported a failure"}.`),
    ...checkEvents,
    event(taskId, "SCORE_UPDATED", "Sisyphus updated agent scores from execution evidence."),
    !result.passed
      ? event(taskId, "WORKFLOW_BLOCKED", "The project needs attention after execution evidence reported a failure.")
      : unresolvedRequirementIds.size > 0
        ? event(taskId, "WORKFLOW_BLOCKED", `The checks passed, but the review of ${[...unresolvedRequirementIds].toSorted().join(", ")} did not.`)
        : event(taskId, "PROJECT_APPROVED", "The integrated project passed the execution acceptance pipeline."),
  ];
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

function scoreFromExecution(result: ExecutionResult): EngineeringScore {
  const status = (names: readonly string[]): number => {
    const checks = result.checks.filter((check) => names.includes(check.name));
    if (checks.length === 0) return 50;
    return Math.round(
      checks.reduce((total, check) => {
        if (check.status === "passed") return total + 100;
        if (check.status === "failed") return total;
        return total + 50;
      }, 0) / checks.length,
    );
  };
  const functional = status(["build", "health-check"]);
  const contractTests = status(["tests"]);
  const security = status(["dependency-security"]);
  const requirementCompliance = result.passed ? 100 : 0;
  const codeQuality = status(["lint", "typecheck", "static-check"]);
  const total = Math.round(
    functional * 0.4 +
      contractTests * 0.25 +
      security * 0.2 +
      requirementCompliance * 0.1 +
      codeQuality * 0.05,
  );
  return { total, functional, contractTests, security, requirementCompliance, codeQuality };
}

function rejectedBeforeSandboxScore(): EngineeringScore {
  return {
    total: 0,
    functional: 0,
    contractTests: 0,
    security: 0,
    requirementCompliance: 0,
    codeQuality: 0,
  };
}

function reviewWarningScore(): EngineeringScore {
  return {
    total: 65,
    functional: 70,
    contractTests: 60,
    security: 80,
    requirementCompliance: 55,
    codeQuality: 65,
  };
}

function reviewFindingScore(): EngineeringScore {
  return {
    total: 80,
    functional: 80,
    contractTests: 85,
    security: 80,
    requirementCompliance: 80,
    codeQuality: 75,
  };
}
