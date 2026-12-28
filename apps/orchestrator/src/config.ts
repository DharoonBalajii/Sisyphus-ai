import { resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { z } from "zod";
import type { CliAgentOptions } from "./connections/cli-client.js";
import { resolveConnections } from "./connections/definitions.js";
import type { LocalProjectOptions } from "./local-project-executor.js";
import {
  createOpenRouterTierPolicy,
  type OpenRouterTierPolicy,
} from "./model-tier-policy.js";

const AbsoluteHttpUrlSchema = z
  .string()
  .url()
  .transform((value) => new URL(value))
  .superRefine((url, context) => {
    if (!new Set(["http:", "https:"]).has(url.protocol)) {
      context.addIssue({ code: "custom", message: "Expected an HTTP(S) URL." });
    }
    if (url.username.length > 0 || url.password.length > 0 || url.search.length > 0 || url.hash.length > 0) {
      context.addIssue({
        code: "custom",
        message: "The URL cannot contain credentials, a query, or a fragment.",
      });
    }
  });

const CommandListSchema = z
  .string()
  .trim()
  .min(1)
  .max(4_000)
  .transform((value) => value.split(/\r?\n|\s*;;\s*/u).map((command) => command.trim()).filter(Boolean));

const AgentEnvironmentSchema = z.object({
  SISYPHUS_AGENT_CONNECTIONS: z.string().trim().min(1).max(1_000).optional(),
  SISYPHUS_AGENT_ROLE_CONNECTIONS: z.string().trim().max(10_000).optional(),
  SISYPHUS_AGENT_MODELS: z.string().trim().max(10_000).optional(),
  SISYPHUS_AGENT_ARGUMENTS: z.string().trim().max(20_000).optional(),
  SISYPHUS_AGENT_CUSTOM_CONNECTIONS: z.string().trim().max(20_000).optional(),
  SISYPHUS_AGENT_TIMEOUT_MINUTES: z.coerce.number().min(1).max(120).default(20),
  SISYPHUS_AGENT_STALL_MINUTES: z.coerce.number().min(0).max(60).default(5),
  SISYPHUS_AGENT_ENV_PASSTHROUGH: z.string().trim().max(2_000).optional(),
});

const RawEnvironmentSchema = z.object({
  SISYPHUS_API_URL: AbsoluteHttpUrlSchema,
  SISYPHUS_ORCHESTRATOR_TOKEN: z.string().min(32).max(512),
  SISYPHUS_ORCHESTRATOR_TENANT_ID: z.string().trim().min(1).max(160),
  SISYPHUS_ORCHESTRATOR_POLL_MS: z.coerce.number().int().min(500).max(60_000).default(2_000),
  SISYPHUS_ORCHESTRATOR_MAX_AGENTS: z.coerce.number().int().min(1).max(12).default(12),
  SISYPHUS_ORCHESTRATOR_MAX_PARALLEL_AGENTS: z.coerce.number().int().min(1).max(12).default(4),
  SISYPHUS_ORCHESTRATOR_MAX_PARALLEL_TASKS: z.coerce.number().int().min(1).max(8).default(1),
  SISYPHUS_ORCHESTRATOR_MAX_TOKENS_PER_TASK: z.coerce.number().int().min(1_000).optional(),
  ...AgentEnvironmentSchema.shape,
  SISYPHUS_TARGET_REPOSITORY: z.string().trim().min(1).optional(),
  SISYPHUS_TARGET_BASE: z.string().trim().min(1).max(250).optional(),
  SISYPHUS_TARGET_SETUP: CommandListSchema.optional(),
  SISYPHUS_TARGET_VERIFY: CommandListSchema.optional(),
  SISYPHUS_ORCHESTRATOR_MAX_SKILLS_PER_AGENT: z.coerce.number().int().min(1).max(4).default(3),
  SISYPHUS_ORCHESTRATOR_WORKSPACE_ROOT: z.string().trim().min(1).optional(),
  SISYPHUS_EXECUTION_ARCHIVE_ROOT: z.string().trim().min(1).optional(),
  SISYPHUS_OPENROUTER_API_KEY: z.string().trim().min(20).max(2_000).optional(),
  SISYPHUS_OPENROUTER_MODEL: z.string().trim().min(1).max(200).optional(),
  SISYPHUS_OPENROUTER_FALLBACK_MODEL: z.string().trim().min(1).max(200).optional(),
  SISYPHUS_OPENROUTER_ROLE_MODELS: z.string().trim().max(10_000).optional(),
  SISYPHUS_EXECUTION_MODE: z.enum(["local-static", "codebuild"]).optional(),
  AWS_REGION: z.string().trim().min(1).max(80).optional(),
  SISYPHUS_CODEBUILD_PROJECT: z.string().trim().min(1).max(255).optional(),
  SISYPHUS_ARTIFACT_BUCKET: z.string().trim().min(3).max(63).optional(),
  SISYPHUS_ARTIFACT_INPUT_PREFIX: z.string().trim().min(1).max(500).default("engineering/input"),
  SISYPHUS_ARTIFACT_RESULT_PREFIX: z.string().trim().min(1).max(500).default("engineering/results"),
});

const RoleModelsSchema = z.record(
  z.string().trim().min(2).max(80),
  z.string().trim().min(1).max(200),
);
const ExtraArgumentsSchema = z.record(z.string(), z.array(z.string().max(2_000)).max(40));
type RawEnvironment = z.infer<typeof RawEnvironmentSchema>;

export type OrchestratorConfiguration = {
  apiUrl: string;
  orchestratorToken: string;
  tenantId: string;
  pollMilliseconds: number;
  maxAgents: number;
  maxSkillsPerAgent: number;
  maxParallelAgents: number;
  maxParallelTasks: number;
  maxTokensPerTask: number | undefined;
  /** Coding-agent CLIs on this machine, in order of preference. */
  agents: Omit<CliAgentOptions, "collect" | "maxAgents"> | undefined;
  /** An existing repository to change, instead of starting a new project for each task. */
  project: LocalProjectOptions | undefined;
  workspaceRoot: string;
  executionArchiveRoot: string;
  openRouter:
    | { kind: "disabled" }
    | {
        kind: "enabled";
        apiKey: string;
        tierPolicy: OpenRouterTierPolicy;
      };
  codebuild:
    | {
        kind: "codebuild";
        region: string;
        projectName: string;
        artifactBucket: string;
        inputPrefix: string;
        resultPrefix: string;
      }
    | undefined;
};

export function parseOrchestratorConfiguration(
  input: NodeJS.ProcessEnv,
): OrchestratorConfiguration {
  const environment = RawEnvironmentSchema.parse(withoutEmptyValues(input));
  const providerConfigured =
    environment.SISYPHUS_OPENROUTER_API_KEY !== undefined ||
    environment.SISYPHUS_OPENROUTER_MODEL !== undefined ||
    environment.SISYPHUS_OPENROUTER_FALLBACK_MODEL !== undefined ||
    environment.SISYPHUS_OPENROUTER_ROLE_MODELS !== undefined;
  if (
    providerConfigured &&
    environment.SISYPHUS_OPENROUTER_API_KEY === undefined
  ) {
    throw new Error(
      "SISYPHUS_OPENROUTER_API_KEY is required when OpenRouter model settings are configured.",
    );
  }
  const codeBuildConfigured =
    environment.AWS_REGION !== undefined ||
    environment.SISYPHUS_CODEBUILD_PROJECT !== undefined ||
    environment.SISYPHUS_ARTIFACT_BUCKET !== undefined;
  const executionMode = environment.SISYPHUS_EXECUTION_MODE;
  if (
    (codeBuildConfigured || executionMode === "codebuild") &&
    (environment.AWS_REGION === undefined ||
      environment.SISYPHUS_CODEBUILD_PROJECT === undefined ||
      environment.SISYPHUS_ARTIFACT_BUCKET === undefined)
  ) {
    throw new Error(
      "AWS_REGION, SISYPHUS_CODEBUILD_PROJECT, and SISYPHUS_ARTIFACT_BUCKET must be configured together.",
    );
  }
  const roleModels =
    environment.SISYPHUS_OPENROUTER_ROLE_MODELS === undefined
      ? {}
      : parseNameMap(environment.SISYPHUS_OPENROUTER_ROLE_MODELS, "SISYPHUS_OPENROUTER_ROLE_MODELS");
  const codebuild = codeBuildConfiguration(environment);
  return {
    apiUrl: environment.SISYPHUS_API_URL.toString().replace(/\/$/u, ""),
    orchestratorToken: environment.SISYPHUS_ORCHESTRATOR_TOKEN,
    tenantId: environment.SISYPHUS_ORCHESTRATOR_TENANT_ID,
    pollMilliseconds: environment.SISYPHUS_ORCHESTRATOR_POLL_MS,
    maxAgents: environment.SISYPHUS_ORCHESTRATOR_MAX_AGENTS,
    maxSkillsPerAgent: environment.SISYPHUS_ORCHESTRATOR_MAX_SKILLS_PER_AGENT,
    maxParallelAgents: environment.SISYPHUS_ORCHESTRATOR_MAX_PARALLEL_AGENTS,
    maxParallelTasks: environment.SISYPHUS_ORCHESTRATOR_MAX_PARALLEL_TASKS,
    maxTokensPerTask: environment.SISYPHUS_ORCHESTRATOR_MAX_TOKENS_PER_TASK,
    agents: agentConfiguration(environment, input),
    project: projectConfiguration(environment, input),
    workspaceRoot:
      environment.SISYPHUS_ORCHESTRATOR_WORKSPACE_ROOT ??
      resolve(tmpdir(), "sisyphus-engineering-workspaces"),
    executionArchiveRoot:
      environment.SISYPHUS_EXECUTION_ARCHIVE_ROOT ??
      resolve(homedir(), "Desktop", "Sisyphus Executions"),
    openRouter:
      environment.SISYPHUS_OPENROUTER_API_KEY === undefined
        ? { kind: "disabled" }
        : {
            kind: "enabled",
            apiKey: environment.SISYPHUS_OPENROUTER_API_KEY,
            tierPolicy: createOpenRouterTierPolicy({
              plannerModel: environment.SISYPHUS_OPENROUTER_MODEL,
              specialistModel: environment.SISYPHUS_OPENROUTER_FALLBACK_MODEL,
              roleModels,
            }),
          },
    codebuild,
  };
}

/** The agent settings on their own, for a run that has no API to connect to. */
export function parseAgentSettings(input: NodeJS.ProcessEnv): {
  readonly agents: OrchestratorConfiguration["agents"];
  /** Unchecked descriptions of the operator's own agents, for listing them. */
  readonly custom: unknown;
} {
  const environment = AgentEnvironmentSchema.parse(withoutEmptyValues(input));
  return { agents: agentConfiguration(environment, input), custom: customConnections(environment) };
}

/** `NAME=` in an env file means "not set", not "set to nothing". */
function withoutEmptyValues(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value.trim() !== ""));
}

function customConnections(environment: z.infer<typeof AgentEnvironmentSchema>): unknown {
  return environment.SISYPHUS_AGENT_CUSTOM_CONNECTIONS === undefined
    ? []
    : parseJson(environment.SISYPHUS_AGENT_CUSTOM_CONNECTIONS, "SISYPHUS_AGENT_CUSTOM_CONNECTIONS");
}

function agentConfiguration(
  environment: z.infer<typeof AgentEnvironmentSchema>,
  source: NodeJS.ProcessEnv,
): OrchestratorConfiguration["agents"] {
  if (environment.SISYPHUS_AGENT_CONNECTIONS === undefined) return undefined;
  const connections = resolveConnections(splitNames(environment.SISYPHUS_AGENT_CONNECTIONS), customConnections(environment));
  const roleConnections = parseNameMap(environment.SISYPHUS_AGENT_ROLE_CONNECTIONS, "SISYPHUS_AGENT_ROLE_CONNECTIONS");
  const models = parseNameMap(environment.SISYPHUS_AGENT_MODELS, "SISYPHUS_AGENT_MODELS");
  const extraArguments = environment.SISYPHUS_AGENT_ARGUMENTS === undefined
    ? {}
    : ExtraArgumentsSchema.parse(parseJson(environment.SISYPHUS_AGENT_ARGUMENTS, "SISYPHUS_AGENT_ARGUMENTS"));
  const configured = new Set(connections.map((connection) => connection.id));
  const unknown = [...Object.values(roleConnections), ...Object.keys(models), ...Object.keys(extraArguments)].find((id) => !configured.has(id));
  if (unknown !== undefined) {
    throw new Error(`The agent connection ${unknown} is used by a role, model or argument setting but is not in SISYPHUS_AGENT_CONNECTIONS.`);
  }
  return {
    connections,
    roleConnections,
    models,
    extraArguments,
    timeoutMs: environment.SISYPHUS_AGENT_TIMEOUT_MINUTES * 60_000,
    stallTimeoutMs: environment.SISYPHUS_AGENT_STALL_MINUTES * 60_000,
    environment: source,
    environmentPassthrough: splitNames(environment.SISYPHUS_AGENT_ENV_PASSTHROUGH ?? ""),
  };
}

function projectConfiguration(
  environment: RawEnvironment,
  source: NodeJS.ProcessEnv,
): OrchestratorConfiguration["project"] {
  if (environment.SISYPHUS_TARGET_REPOSITORY === undefined) {
    if (environment.SISYPHUS_TARGET_SETUP !== undefined || environment.SISYPHUS_TARGET_VERIFY !== undefined) {
      throw new Error("SISYPHUS_TARGET_REPOSITORY is required when target commands are configured.");
    }
    return undefined;
  }
  return {
    repository: resolve(environment.SISYPHUS_TARGET_REPOSITORY),
    baseRef: environment.SISYPHUS_TARGET_BASE,
    setup: environment.SISYPHUS_TARGET_SETUP ?? [],
    verify: environment.SISYPHUS_TARGET_VERIFY ?? [],
    environment: source,
    environmentPassthrough: splitNames(environment.SISYPHUS_AGENT_ENV_PASSTHROUGH ?? ""),
  };
}

function splitNames(value: string): readonly string[] {
  return value.split(/[\s,]+/u).filter(Boolean);
}

function parseJson(value: string, name: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${name} must be valid JSON.`);
  }
}

function parseNameMap(value: string | undefined, name: string): Readonly<Record<string, string>> {
  return value === undefined || value === "" ? {} : RoleModelsSchema.parse(parseJson(value, name));
}

function codeBuildConfiguration(
  environment: RawEnvironment,
): OrchestratorConfiguration["codebuild"] {
  if (environment.AWS_REGION === undefined) return undefined;
  const region = environment.AWS_REGION;
  const projectName = environment.SISYPHUS_CODEBUILD_PROJECT;
  const artifactBucket = environment.SISYPHUS_ARTIFACT_BUCKET;
  if (region === undefined || projectName === undefined || artifactBucket === undefined) {
    throw new Error(
      "AWS_REGION, SISYPHUS_CODEBUILD_PROJECT, and SISYPHUS_ARTIFACT_BUCKET must be configured together.",
    );
  }
  return {
    kind: "codebuild",
    region,
    projectName,
    artifactBucket,
    inputPrefix: environment.SISYPHUS_ARTIFACT_INPUT_PREFIX,
    resultPrefix: environment.SISYPHUS_ARTIFACT_RESULT_PREFIX,
  };
}
