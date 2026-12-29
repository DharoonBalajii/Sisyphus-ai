import type {
  AgentPatchProposal,
  EngineeringModelTier,
  EngineeringRequirement,
} from "@sisyphus/domain";
import type { WorkforcePlan } from "./workforce-planning.js";
import type { AgentCheckout, CollectedChange, ProjectContextFile } from "./workspaces.js";

export type ProjectKind = "generated" | "existing";
/** How hard the planner expects a work package to be. It decides which model starts. */
export type Difficulty = "easy" | "normal" | "hard";

export interface PlanInput {
  readonly request: string;
  readonly modelTier: EngineeringModelTier;
  readonly project: ProjectKind;
  readonly projectContext?: readonly ProjectContextFile[];
  readonly checkout?: AgentCheckout | undefined;
  /** What is left of the operator's cost limit. */
  readonly maxDollars?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PlanResult {
  readonly plan: WorkforcePlan;
  readonly model: string;
  readonly tokens: number | undefined;
  readonly dollars?: number | undefined;
}

export interface ProposalInput {
  readonly request: string;
  readonly modelTier: EngineeringModelTier;
  readonly project: ProjectKind;
  readonly requirement: Pick<EngineeringRequirement, "id" | "title" | "acceptanceCriteria">;
  readonly role: string;
  readonly difficulty?: Difficulty | undefined;
  readonly iteration: number;
  readonly feedback?: string;
  readonly reassigned?: boolean;
  /** For a review: the agents and models that wrote the code. Someone else should judge it. */
  readonly writtenBy?: readonly string[];
  readonly projectContext?: readonly ProjectContextFile[];
  readonly reviewableRequirements?: readonly Pick<
    EngineeringRequirement,
    "id" | "title" | "acceptanceCriteria"
  >[];
  readonly skills: readonly {
    readonly id: string;
    readonly name: string;
    readonly skillVersionId: string;
    readonly instructions: string;
  }[];
  readonly checkout?: AgentCheckout | undefined;
  /** What is left of the operator's cost limit. */
  readonly maxDollars?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ProposalResult {
  readonly proposal: AgentPatchProposal;
  readonly model: string;
  readonly tokens: number | undefined;
  readonly dollars?: number | undefined;
  /** Set when the agent edited its checkout directly instead of returning file contents. */
  readonly change?: CollectedChange;
  /** Something about the project that will help later runs. */
  readonly note?: string | undefined;
}

/** The agent ran and decided that there was nothing to change. */
export class UnchangedWorkError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UnchangedWorkError";
  }
}

/**
 * Anything that can plan work and carry out one requirement: a hosted model behind an
 * API, or a coding-agent CLI. Every implementation goes through the same ownership rules,
 * review, safety gate and verification.
 */
export interface SpecialistClient {
  /** True when the agent edits files itself and needs its own copy of the project. */
  readonly needsCheckout: boolean;
  modelForRole(input: {
    readonly modelTier: EngineeringModelTier;
    readonly role: string;
    readonly reassigned?: boolean;
    readonly difficulty?: Difficulty | undefined;
    readonly iteration?: number;
    readonly writtenBy?: readonly string[];
  }): string;
  hasFallbackModel(input: { readonly modelTier: EngineeringModelTier; readonly role: string }): boolean;
  plan(input: PlanInput): Promise<PlanResult>;
  proposePatch(input: ProposalInput): Promise<ProposalResult>;
}
