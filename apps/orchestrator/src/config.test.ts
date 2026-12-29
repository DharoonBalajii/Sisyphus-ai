import assert from "node:assert/strict";
import test from "node:test";
import { parseOrchestratorConfiguration } from "./config.js";

function environment(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    SISYPHUS_API_URL: "http://127.0.0.1:7330",
    SISYPHUS_ORCHESTRATOR_TOKEN: "a".repeat(32),
    SISYPHUS_ORCHESTRATOR_TENANT_ID: "tenant-local",
    ...overrides,
  };
}

test("uses only the guarded local static executor when AWS is not configured", () => {
  const configuration = parseOrchestratorConfiguration(environment());
  assert.equal(configuration.codebuild, undefined);
});

test("uses the fixed tier policy when only an OpenRouter key is configured", () => {
  const configuration = parseOrchestratorConfiguration(
    environment({ SISYPHUS_OPENROUTER_API_KEY: "o".repeat(20) }),
  );
  if (configuration.openRouter.kind !== "enabled") {
    throw new Error("OpenRouter should be enabled when its API key is configured.");
  }

  assert.equal(configuration.openRouter.tierPolicy.low.plannerModel, "deepseek/deepseek-v4-flash");
  assert.equal(configuration.openRouter.tierPolicy.high.specialistModel, "moonshotai/kimi-k2.7-code");
  assert.equal(configuration.openRouter.tierPolicy.max.plannerModel, "anthropic/claude-opus-5");
});

test("keeps legacy OpenRouter settings as Low-tier overrides", () => {
  const configuration = parseOrchestratorConfiguration(
    environment({
      SISYPHUS_OPENROUTER_API_KEY: "o".repeat(20),
      SISYPHUS_OPENROUTER_MODEL: "legacy-planner",
      SISYPHUS_OPENROUTER_FALLBACK_MODEL: "legacy-specialist",
      SISYPHUS_OPENROUTER_ROLE_MODELS: '{"frontend":"legacy-frontend"}',
    }),
  );
  if (configuration.openRouter.kind !== "enabled") {
    throw new Error("OpenRouter should be enabled when its API key is configured.");
  }

  assert.equal(configuration.openRouter.tierPolicy.low.plannerModel, "legacy-planner");
  assert.equal(configuration.openRouter.tierPolicy.low.specialistModel, "legacy-specialist");
  assert.equal(configuration.openRouter.tierPolicy.low.roleModels.frontend, "legacy-frontend");
  assert.equal(configuration.openRouter.tierPolicy.medium.plannerModel, "google/gemini-2.5-flash");
});

test("requires a complete CodeBuild configuration only when CodeBuild is selected", () => {
  assert.throws(() =>
    parseOrchestratorConfiguration(
      environment({ SISYPHUS_EXECUTION_MODE: "codebuild" }),
    ),
  );
});

test("enables both local static and CodeBuild execution when AWS is configured", () => {
  const configuration = parseOrchestratorConfiguration(
    environment({
      AWS_REGION: "ap-south-1",
      SISYPHUS_CODEBUILD_PROJECT: "sisyphus-sandbox",
      SISYPHUS_ARTIFACT_BUCKET: "sisyphus-artifacts",
    }),
  );
  assert.deepEqual(configuration.codebuild, {
    kind: "codebuild",
    region: "ap-south-1",
    projectName: "sisyphus-sandbox",
    artifactBucket: "sisyphus-artifacts",
    inputPrefix: "engineering/input",
    resultPrefix: "engineering/results",
  });
});

test("treats an empty value from an env file as not set", () => {
  const configuration = parseOrchestratorConfiguration(environment({
    SISYPHUS_OPENROUTER_API_KEY: "", SISYPHUS_OPENROUTER_MODEL: "", AWS_REGION: "", SISYPHUS_CODEBUILD_PROJECT: "",
    SISYPHUS_ARTIFACT_BUCKET: "", SISYPHUS_AGENT_CONNECTIONS: " ", SISYPHUS_TARGET_VERIFY: "",
  }));
  assert.equal(configuration.openRouter.kind, "disabled");
  assert.equal(configuration.codebuild, undefined);
  assert.equal(configuration.agents, undefined);
});

test("reads agents, roles, models and target commands", () => {
  const configuration = parseOrchestratorConfiguration(environment({
    SISYPHUS_AGENT_CONNECTIONS: "opencode, antigravity mine",
    SISYPHUS_AGENT_CUSTOM_CONNECTIONS: '[{"id":"mine","command":"my-agent","arguments":["{prompt}"]}]',
    SISYPHUS_AGENT_ROLE_CONNECTIONS: '{"frontend":"antigravity"}',
    SISYPHUS_AGENT_MODELS: '{"opencode":"provider/model","antigravity":["small","large"]}',
    SISYPHUS_AGENT_ARGUMENTS: '{"antigravity":["--effort","high"]}',
    SISYPHUS_TARGET_REPOSITORY: "/tmp/project",
    SISYPHUS_TARGET_VERIFY: "npm test ;; npm run lint",
  }));
  assert.deepEqual(configuration.agents?.connections.map((connection) => connection.id), ["opencode", "antigravity", "mine"]);
  assert.deepEqual(configuration.agents?.models, { opencode: ["provider/model"], antigravity: ["small", "large"] });
  assert.deepEqual(configuration.agents?.extraArguments, { antigravity: ["--effort", "high"] });
  assert.deepEqual(configuration.project?.verify, ["npm test", "npm run lint"]);
});

test("refuses settings that name an agent which is not connected, and target commands without a target", () => {
  assert.throws(() => parseOrchestratorConfiguration(environment({
    SISYPHUS_AGENT_CONNECTIONS: "codex", SISYPHUS_AGENT_ROLE_CONNECTIONS: '{"qa":"opencode"}',
  })), /opencode is used by a role, model or argument setting/u);
  assert.throws(() => parseOrchestratorConfiguration(environment({ SISYPHUS_TARGET_VERIFY: "npm test" })), /SISYPHUS_TARGET_REPOSITORY is required/u);
  assert.throws(() => parseOrchestratorConfiguration(environment({
    SISYPHUS_AGENT_CONNECTIONS: "codex", SISYPHUS_AGENT_MODELS: "{oops",
  })), /SISYPHUS_AGENT_MODELS must be valid JSON/u);
});

test("refuses a cost limit that could not be kept", () => {
  const limited = (agents: string, prices = ""): unknown => parseOrchestratorConfiguration(environment({
    SISYPHUS_AGENT_CONNECTIONS: agents, SISYPHUS_AGENT_PRICES: prices, SISYPHUS_ORCHESTRATOR_MAX_DOLLARS_PER_TASK: "2.5",
  }));
  assert.throws(() => limited("claude-code codex"), /Codex yet, because it reports tokens but no price/u);
  assert.throws(() => limited("aider"), /Aider, because it does not report what it uses/u);
  assert.doesNotThrow(() => limited("claude-code codex", '{"codex":4}'));
});
