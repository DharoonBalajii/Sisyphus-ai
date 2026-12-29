import { SkillRegistrySyncResponseSchema } from "@sisyphus/ui/contracts";
import { z } from "zod";

export const desktopChannels = {
  authenticate: "sisyphus:authenticate",
  authenticationState: "sisyphus:authentication-state",
  hostContext: "sisyphus:host-context",
  localEvidence: "sisyphus:local-evidence",
  dataSource: "sisyphus:data-source",
  dashboard: "sisyphus:dashboard",
  createEngineeringTask: "sisyphus:create-engineering-task",
  clearEngineeringHistory: "sisyphus:clear-engineering-history",
  startEngineeringExecution: "sisyphus:start-engineering-execution",
  stopEngineeringExecution: "sisyphus:stop-engineering-execution",
  setEngineeringExecutionBackend: "sisyphus:set-engineering-execution-backend",
  skillRegistryList: "sisyphus:skill-registry-list",
  skillRegistryDetail: "sisyphus:skill-registry-detail",
  skillRegistrySync: "sisyphus:skill-registry-sync",
  skillRegistrySyncPreview: "sisyphus:skill-registry-sync-preview",
  skillRegistryCustom: "sisyphus:skill-registry-custom",
  skillRegistryProposal: "sisyphus:skill-registry-proposal",
  skillRegistryActivate: "sisyphus:skill-registry-activate",
  restoreSkill: "sisyphus:restore-skill",
  localRunView: "sisyphus:local-run-view",
  localRunAgents: "sisyphus:local-run-agents",
  localRunChooseProject: "sisyphus:local-run-choose-project",
  localRunStart: "sisyphus:local-run-start",
  localRunStop: "sisyphus:local-run-stop",
  localRunAnswer: "sisyphus:local-run-answer",
  localRunResume: "sisyphus:local-run-resume",
} satisfies Record<string, string>;

export const DesktopLoginCredentialsSchema = z
  .object({
    username: z.string().trim().min(1).max(128),
    password: z.string().min(1).max(128),
  })
  .strict();

export const DesktopAuthenticationStateSchema = z.enum([
  "authenticated",
  "login-required",
]);

/** Electron keeps only the message of an error, so the renderer gets this case as a value. */
export const SkillSyncOutcomeSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("synchronized"), result: SkillRegistrySyncResponseSchema })
    .strict(),
  z.object({ kind: z.literal("source-moved"), message: z.string().min(1) }).strict(),
]);
export type SkillSyncOutcome = z.infer<typeof SkillSyncOutcomeSchema>;

export const LocalEvidenceResponseSchema = z
  .object({
    eventId: z.string().trim().min(1).max(512),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
    evidence: z.string().max(8 * 1024 * 1024),
  })
  .strict();
export type LocalEvidenceResponse = z.infer<typeof LocalEvidenceResponseSchema>;
