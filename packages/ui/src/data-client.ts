import type {
  CreateEngineeringTaskResponse,
  ClearEngineeringHistoryResponse,
  EngineeringExecutionBackendChange,
  EngineeringExecutionControlResponse,
  CreateCustomSkill,
  DashboardQuery,
  DashboardSnapshot,
  EngineeringTaskSubmission,
  RestoreSkillRequest,
  RestoreSkillResponse,
  SkillRegistryDetailResponse,
  SkillRegistryListResponse,
  SkillRegistrySyncPreview,
  SkillRegistrySyncRequest,
  SkillRegistrySyncResponse,
  ResolveSkillImprovementProposal,
} from "./contracts.js";

export interface SisyphusDataClient {
  readonly dataSource:
    | { readonly kind: "demo" }
    | { readonly kind: "authenticated-session" }
    | { readonly kind: "remote-api" };
  getDashboard(query: DashboardQuery): Promise<DashboardSnapshot>;
  createEngineeringTask(
    input: EngineeringTaskSubmission,
  ): Promise<CreateEngineeringTaskResponse>;
  clearEngineeringHistory(): Promise<ClearEngineeringHistoryResponse>;
  startEngineeringExecution(): Promise<EngineeringExecutionControlResponse>;
  stopEngineeringExecution(): Promise<EngineeringExecutionControlResponse>;
  setEngineeringExecutionBackend(
    input: EngineeringExecutionBackendChange,
  ): Promise<EngineeringExecutionControlResponse>;
  restoreSkill(
    skillVersionId: string,
    input: RestoreSkillRequest,
  ): Promise<RestoreSkillResponse>;
  listSkillRegistry(): Promise<SkillRegistryListResponse>;
  getSkillRegistryDetail(skillId: string): Promise<SkillRegistryDetailResponse>;
  previewSkillRegistrySync(): Promise<SkillRegistrySyncPreview>;
  /** Applies the update from `previewSkillRegistrySync` when its revision is passed along. */
  syncSkillRegistry(input?: SkillRegistrySyncRequest): Promise<SkillRegistrySyncResponse>;
  createCustomSkill(input: CreateCustomSkill): Promise<SkillRegistryDetailResponse>;
  /** Lets agents use a draft custom skill. */
  activateCustomSkill(skillId: string): Promise<SkillRegistryDetailResponse>;
  resolveSkillImprovementProposal(
    skillId: string,
    proposalId: string,
    input: ResolveSkillImprovementProposal,
  ): Promise<SkillRegistryDetailResponse>;
}

/** The skills on offer are no longer the ones that were reviewed. */
export const skillSourceMovedCode = "skill_source_moved";

export class SisyphusApiError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly requestId: string | undefined,
    public readonly code?: string | undefined,
  ) {
    super(message);
    this.name = "SisyphusApiError";
  }
}

export type Fetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
