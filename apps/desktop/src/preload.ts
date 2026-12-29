import { contextBridge, ipcRenderer } from "electron";
import {
  CreateEngineeringTaskResponseSchema,
  ClearEngineeringHistoryResponseSchema,
  EngineeringExecutionBackendChangeSchema,
  EngineeringExecutionControlResponseSchema,
  CreateCustomSkillSchema,
  DashboardQuerySchema,
  DashboardSnapshotSchema,
  EngineeringTaskSubmissionSchema,
  HostContextSchema,
  LocalAgentSchema,
  LocalRunAnswerSchema,
  RestoreSkillRequestSchema,
  RestoreSkillResponseSchema,
  SkillRegistryDetailResponseSchema,
  SkillRegistryListResponseSchema,
  SkillRegistrySyncPreviewSchema,
  SkillRegistrySyncRequestSchema,
  ResolveSkillImprovementProposalSchema,
  type DashboardQuery,
  type DashboardSnapshot,
  type EngineeringTaskSubmission,
  type LocalAgent,
  type LocalRunAnswer,
  type RestoreSkillRequest,
  type RestoreSkillResponse,
} from "@sisyphus/ui/contracts";
import { z } from "zod";
import {
  DesktopAuthenticationStateSchema,
  DesktopLoginCredentialsSchema,
  LocalEvidenceResponseSchema,
  SkillSyncOutcomeSchema,
  desktopChannels,
  type LocalEvidenceResponse,
  type SkillSyncOutcome,
} from "./ipc.js";
import { LocalRunInputSchema, LocalRunViewSchema, type LocalRunInput, type LocalRunView } from "./local-run-view.js";

export interface SisyphusDesktopApi {
  authenticate(input: {
    username: string;
    password: string;
  }): Promise<boolean>;
  getAuthenticationState(): Promise<"authenticated" | "login-required">;
  getHostContext(): Promise<ReturnType<typeof HostContextSchema.parse>>;
  getLocalEvidence(eventId: string): Promise<LocalEvidenceResponse>;
  getDataSource(): Promise<"unavailable" | "remote-api">;
  getDashboard(query: DashboardQuery): Promise<DashboardSnapshot>;
  createEngineeringTask(input: EngineeringTaskSubmission): Promise<
    ReturnType<typeof CreateEngineeringTaskResponseSchema.parse>
  >;
  clearEngineeringHistory(): Promise<ReturnType<typeof ClearEngineeringHistoryResponseSchema.parse>>;
  startEngineeringExecution(): Promise<ReturnType<typeof EngineeringExecutionControlResponseSchema.parse>>;
  stopEngineeringExecution(): Promise<ReturnType<typeof EngineeringExecutionControlResponseSchema.parse>>;
  setEngineeringExecutionBackend(input: unknown): Promise<ReturnType<typeof EngineeringExecutionControlResponseSchema.parse>>;
  listSkillRegistry(): Promise<ReturnType<typeof SkillRegistryListResponseSchema.parse>>;
  getSkillRegistryDetail(skillId: string): Promise<ReturnType<typeof SkillRegistryDetailResponseSchema.parse>>;
  syncSkillRegistry(input: unknown): Promise<SkillSyncOutcome>;
  activateCustomSkill(skillId: string): Promise<ReturnType<typeof SkillRegistryDetailResponseSchema.parse>>;
  previewSkillRegistrySync(): Promise<ReturnType<typeof SkillRegistrySyncPreviewSchema.parse>>;
  createCustomSkill(input: unknown): Promise<ReturnType<typeof SkillRegistryDetailResponseSchema.parse>>;
  resolveSkillImprovementProposal(skillId: string, proposalId: string, input: unknown): Promise<ReturnType<typeof SkillRegistryDetailResponseSchema.parse>>;
  restoreSkill(
    skillVersionId: string,
    input: RestoreSkillRequest,
  ): Promise<RestoreSkillResponse>;
  getLocalRunView(): Promise<LocalRunView>;
  listLocalAgents(): Promise<readonly LocalAgent[]>;
  /** Opens the folder dialog. */
  chooseLocalProject(): Promise<LocalRunView>;
  startLocalRun(input: LocalRunInput): Promise<LocalRunView>;
  stopLocalRun(): Promise<LocalRunView>;
  answerLocalRun(answer: LocalRunAnswer): Promise<LocalRunView>;
  resumeLocalRun(): Promise<LocalRunView>;
}

const desktopApi: SisyphusDesktopApi = {
  async authenticate(input) {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.authenticate,
      DesktopLoginCredentialsSchema.parse(input),
    );
    return z.boolean().parse(response);
  },
  async getAuthenticationState() {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.authenticationState,
    );
    return DesktopAuthenticationStateSchema.parse(response);
  },
  async getHostContext() {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.hostContext);
    return HostContextSchema.parse(response);
  },
  async getLocalEvidence(eventId) {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.localEvidence,
      eventId,
    );
    return LocalEvidenceResponseSchema.parse(response);
  },
  async getDataSource() {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.dataSource);
    return z.enum(["unavailable", "remote-api"]).parse(response);
  },
  async getDashboard(query) {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.dashboard,
      DashboardQuerySchema.parse(query),
    );
    return DashboardSnapshotSchema.parse(response);
  },
  async createEngineeringTask(input) {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.createEngineeringTask,
      EngineeringTaskSubmissionSchema.parse(input),
    );
    return CreateEngineeringTaskResponseSchema.parse(response);
  },
  async clearEngineeringHistory() {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.clearEngineeringHistory);
    return ClearEngineeringHistoryResponseSchema.parse(response);
  },
  async startEngineeringExecution() {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.startEngineeringExecution);
    return EngineeringExecutionControlResponseSchema.parse(response);
  },
  async stopEngineeringExecution() {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.stopEngineeringExecution);
    return EngineeringExecutionControlResponseSchema.parse(response);
  },
  async setEngineeringExecutionBackend(input) {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.setEngineeringExecutionBackend,
      EngineeringExecutionBackendChangeSchema.parse(input),
    );
    return EngineeringExecutionControlResponseSchema.parse(response);
  },
  async listSkillRegistry() {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.skillRegistryList);
    return SkillRegistryListResponseSchema.parse(response);
  },
  async getSkillRegistryDetail(skillId) {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.skillRegistryDetail, z.string().regex(/^[a-z0-9-]+$/u).parse(skillId));
    return SkillRegistryDetailResponseSchema.parse(response);
  },
  async syncSkillRegistry(input) {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.skillRegistrySync,
      SkillRegistrySyncRequestSchema.parse(input),
    );
    return SkillSyncOutcomeSchema.parse(response);
  },
  async activateCustomSkill(skillId) {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.skillRegistryActivate, z.string().regex(/^[a-z0-9-]+$/u).parse(skillId));
    return SkillRegistryDetailResponseSchema.parse(response);
  },
  async previewSkillRegistrySync() {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.skillRegistrySyncPreview);
    return SkillRegistrySyncPreviewSchema.parse(response);
  },
  async createCustomSkill(input) {
    const response: unknown = await ipcRenderer.invoke(desktopChannels.skillRegistryCustom, CreateCustomSkillSchema.parse(input));
    return SkillRegistryDetailResponseSchema.parse(response);
  },
  async resolveSkillImprovementProposal(skillId, proposalId, input) {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.skillRegistryProposal,
      z.string().regex(/^[a-z0-9-]+$/u).parse(skillId),
      z.string().regex(/^proposal-[a-f0-9]{16}$/u).parse(proposalId),
      ResolveSkillImprovementProposalSchema.parse(input),
    );
    return SkillRegistryDetailResponseSchema.parse(response);
  },
  async restoreSkill(skillVersionId, input) {
    const response: unknown = await ipcRenderer.invoke(
      desktopChannels.restoreSkill,
      z.string().trim().min(1).parse(skillVersionId),
      RestoreSkillRequestSchema.parse(input),
    );
    return RestoreSkillResponseSchema.parse(response);
  },
  async getLocalRunView() {
    return LocalRunViewSchema.parse(await ipcRenderer.invoke(desktopChannels.localRunView));
  },
  async listLocalAgents() {
    return z.array(LocalAgentSchema).parse(await ipcRenderer.invoke(desktopChannels.localRunAgents));
  },
  async chooseLocalProject() {
    return LocalRunViewSchema.parse(await ipcRenderer.invoke(desktopChannels.localRunChooseProject));
  },
  async startLocalRun(input) {
    return LocalRunViewSchema.parse(
      await ipcRenderer.invoke(desktopChannels.localRunStart, LocalRunInputSchema.parse(input)),
    );
  },
  async stopLocalRun() {
    return LocalRunViewSchema.parse(await ipcRenderer.invoke(desktopChannels.localRunStop));
  },
  async answerLocalRun(answer) {
    return LocalRunViewSchema.parse(await ipcRenderer.invoke(desktopChannels.localRunAnswer, LocalRunAnswerSchema.parse(answer)));
  },
  async resumeLocalRun() {
    return LocalRunViewSchema.parse(await ipcRenderer.invoke(desktopChannels.localRunResume));
  },
};

contextBridge.exposeInMainWorld("sisyphusDesktop", desktopApi);
