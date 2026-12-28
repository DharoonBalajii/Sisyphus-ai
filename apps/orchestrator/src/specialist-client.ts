import type {
  AgentPatchProposal,
  EngineeringModelTier,
  EngineeringRequirement,
} from "@sisyphus/domain";
import type { WorkforcePlan } from "./workforce-planning.js";
import type { AgentCheckout, CollectedChange, ProjectContextFile } from "./workspaces.js";

export type ProjectKind = "generated" | "existing";

export interface PlanInput {
  readonly request: string;
  readonly modelTier: EngineeringModelTier;
  readonly project: ProjectKind;
  readonly projectContext?: readonly ProjectContextFile[];
  readonly checkout?: AgentCheckout | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PlanResult {
  readonly plan: WorkforcePlan;
  readonly model: string;
  readonly tokens: number | undefined;
}

export interface ProposalInput {
  readonly request: string;
  readonly modelTier: EngineeringModelTier;
  readonly project: ProjectKind;
  readonly requirement: Pick<EngineeringRequirement, "id" | "title" | "acceptanceCriteria">;
  readonly role: string;
  readonly iteration: number;
  readonly feedback?: string;
  readonly reassigned?: boolean;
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
  readonly signal?: AbortSignal | undefined;
}

export interface ProposalResult {
  readonly proposal: AgentPatchProposal;
  readonly model: string;
  readonly tokens: number | undefined;
  /** Set when the agent edited its checkout directly instead of returning file contents. */
  readonly change?: CollectedChange;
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
  }): string;
  hasFallbackModel(input: { readonly modelTier: EngineeringModelTier; readonly role: string }): boolean;
  plan(input: PlanInput): Promise<PlanResult>;
  proposePatch(input: ProposalInput): Promise<ProposalResult>;
}
