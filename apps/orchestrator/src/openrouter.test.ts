import assert from "node:assert/strict";
import test from "node:test";
import { createOpenRouterTierPolicy, modelForTierPlan } from "./model-tier-policy.js";
import { AgentInfrastructureError } from "./failures.js";
import { OpenRouterClient } from "./openrouter.js";
import { fallbackPlanForSimpleWebRequest } from "./workforce-planning.js";
import { validateWorkforceShape } from "./workforce-policy.js";

test("keeps review agents on their assigned reviewer model during retries", () => {
  const client = new OpenRouterClient(
    "test-key",
    createOpenRouterTierPolicy({
      plannerModel: "planner-model",
      specialistModel: "builder-fallback-model",
      roleModels: {
        frontend: "frontend-model",
        "qa tester": "qa-reviewer-model",
      },
    }),
    12,
  );

  assert.equal(client.hasFallbackModel({ modelTier: "low", role: "frontend engineer" }), true);
  assert.equal(
    client.modelForRole({ modelTier: "low", role: "frontend engineer", reassigned: true }),
    "planner-model",
  );
  assert.equal(client.hasFallbackModel({ modelTier: "low", role: "qa tester" }), false);
  assert.equal(
    client.modelForRole({ modelTier: "low", role: "qa tester", reassigned: true }),
    "qa-reviewer-model",
  );
});

test("routes every tier to its intended planner and specialist models", () => {
  const policy = createOpenRouterTierPolicy({
    plannerModel: undefined,
    specialistModel: undefined,
    roleModels: {},
  });
  const client = new OpenRouterClient(
    "test-key",
    policy,
    12,
  );

  assert.equal(
    modelForTierPlan({ policy, modelTier: "high", retry: false }),
    "z-ai/glm-5.3",
  );
  assert.equal(
    modelForTierPlan({ policy, modelTier: "high", retry: true }),
    "moonshotai/kimi-k2.7-code",
  );
  assert.equal(
    client.modelForRole({ modelTier: "low", role: "frontend engineer" }),
    "qwen/qwen3.7-flash",
  );
  assert.equal(
    client.modelForRole({ modelTier: "medium", role: "system architect" }),
    "google/gemini-2.5-flash",
  );
  assert.equal(
    client.modelForRole({ modelTier: "high", role: "backend engineer" }),
    "moonshotai/kimi-k2.7-code",
  );
  assert.equal(
    client.modelForRole({ modelTier: "high", role: "qa tester" }),
    "z-ai/glm-5.3",
  );
  assert.equal(
    client.modelForRole({ modelTier: "max", role: "frontend engineer" }),
    "anthropic/claude-sonnet-5",
  );
  assert.equal(
    client.modelForRole({ modelTier: "max", role: "security reviewer" }),
    "anthropic/claude-opus-5",
  );
});

test("falls back to one frontend owner for a simple landing page when a planner output remains invalid", () => {
  const plan = fallbackPlanForSimpleWebRequest(
    "Build a polished interactive landing page for Spotify.",
    12,
  );

  assert.ok(plan);
  assert.deepEqual(
    plan.requirements.map((requirement) => requirement.specialistRole),
    ["frontend", "design reviewer", "qa tester"],
  );
  assert.doesNotThrow(() => validateWorkforceShape(plan.requirements));
  assert.equal(
    fallbackPlanForSimpleWebRequest("Build a web app with a backend API and database persistence.", 12),
    undefined,
  );
});

const requirement = { id: "REQ-01", title: "Create product listing page with testimonials", acceptanceCriteria: ["Lists products."] };
const patch = { safeActivity: "editing-files", safeActivityDetail: "x", summary: "x", files: [{ path: "index.html", content: "x" }] };

async function propose(respond: () => Response, role = "frontend") {
  const original = globalThis.fetch;
  let body = "";
  globalThis.fetch = async (_url, init) => { body = String(init?.body); return respond(); };
  try {
    const client = new OpenRouterClient("test-key", createOpenRouterTierPolicy({ plannerModel: undefined, specialistModel: undefined, roleModels: {} }), 4);
    const result = await client.proposePatch({
      request: "Build a shop with a product page.", modelTier: "low", project: "generated", requirement, role, iteration: 1, skills: [],
    });
    return { result, body };
  } finally {
    globalThis.fetch = original;
  }
}
const completion = (content: string, finish_reason = "stop") => () => Response.json({ choices: [{ message: { content }, finish_reason }] });

test("a builder stays a builder when its title mentions a product or testimonials", async () => {
  const { body } = await propose(completion(JSON.stringify(patch)));
  assert.match(body, /You are the implementation owner/u);
  assert.doesNotMatch(body, /evaluation-only/u);
});

test("reads JSON that a model wrapped in a code fence", async () => {
  const { result } = await propose(completion(`Here it is:\n\`\`\`json\n${JSON.stringify(patch)}\n\`\`\``));
  assert.equal(result.proposal.files[0]?.path, "index.html");
});

test("separates provider problems from agent mistakes", async () => {
  const limited = () => new Response("{}", { status: 429, headers: { "retry-after": "7" } });
  await assert.rejects(propose(limited), (error: unknown) =>
    error instanceof AgentInfrastructureError && error.reason === "rate-limited" && error.retryAfterMs === 7_000);
  await assert.rejects(propose(() => new Response("{}", { status: 401 })), (error: unknown) =>
    error instanceof AgentInfrastructureError && !error.retryable);
  await assert.rejects(propose(() => Response.json({ error: { code: 502, message: "upstream" } })), (error: unknown) =>
    error instanceof AgentInfrastructureError && error.reason === "unavailable");
  await assert.rejects(propose(completion("{", "length")), /cut off/u);
});
