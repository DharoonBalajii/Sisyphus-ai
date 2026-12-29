import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AgentCrashError, AgentInfrastructureError, costOf } from "../failures.js";
import type { ProposalInput } from "../specialist-client.js";
import { WorkspaceManager, type AgentCheckout } from "../workspaces.js";
import { CliAgentClient, connectionsWithoutCost, type CliAgentOptions } from "./cli-client.js";
import { resolveConnections } from "./definitions.js";
import { detectConnections } from "./detection.js";

const passed = JSON.stringify({ report: "Checked every criterion.", verification: { verdict: "passed", findings: [] } });
const codexAnswer = (text: string): string => [
  { type: "thread.started", thread_id: "t" },
  { type: "item.completed", item: { id: "1", type: "agent_message", text } },
  { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 90, output_tokens: 20 } },
].map((line) => JSON.stringify(line)).join("\n");
const claudeAnswer = (text: string): string =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, usage: { input_tokens: 10, output_tokens: 5 } });

/** Each fake CLI is a real executable that logs how it was called and then runs `body`. */
async function setup(context: TestContext, clis: Readonly<Record<string, string>>): Promise<{
  readonly checkout: AgentCheckout;
  readonly client: (ids: readonly string[], options?: Partial<CliAgentOptions>) => CliAgentClient;
  readonly calls: () => Promise<readonly { cli: string; args: string[]; stdin: string; secret?: string; cwd: string }[]>;
  readonly environment: NodeJS.ProcessEnv;
}> {
  const root = await mkdtemp(join(tmpdir(), "sisyphus-cli-"));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const bin = join(root, "bin");
  const log = join(root, "calls.jsonl");
  await mkdir(bin);
  await writeFile(log, "");
  for (const [name, body] of Object.entries(clis)) {
    const file = join(bin, name);
    await writeFile(file, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(${JSON.stringify(`${name} 1.2.3`)}); process.exit(0); }
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cli: ${JSON.stringify(name)}, args, stdin, secret: process.env.SISYPHUS_ORCHESTRATOR_TOKEN, cwd: process.cwd() }) + "\\n");
${body}
`);
    await chmod(file, 0o755);
  }
  const environment = { ...process.env, PATH: bin, SISYPHUS_ORCHESTRATOR_TOKEN: "do-not-leak" };
  const manager = new WorkspaceManager(join(root, "work"), join(root, "archive"));
  const checkout = await manager.openAgentCheckout({ task: await manager.createTaskWorkspace("task-1") });
  return {
    checkout,
    environment,
    client: (ids, options = {}) => new CliAgentClient({
      connections: resolveConnections(ids),
      roleConnections: {},
      models: {},
      extraArguments: {},
      maxAgents: 12,
      timeoutMs: 20_000,
      stallTimeoutMs: 10_000,
      environment,
      environmentPassthrough: [],
      collect: (value) => manager.collectAgentCheckout(value),
      ...options,
    }),
    calls: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}

function work(checkout: AgentCheckout, role = "backend", overrides: Partial<ProposalInput> = {}): ProposalInput {
  return {
    request: "Add a health check",
    modelTier: "low",
    project: "generated",
    requirement: { id: "REQ-01", title: "Health check", acceptanceCriteria: ["GET /health returns 200"] },
    role,
    iteration: 1,
    skills: [{ id: "api-design", name: "API design", skillVersionId: "v1", instructions: "# Rules\nUse nouns." }],
    checkout,
    ...overrides,
  };
}

const writeApi = 'fs.mkdirSync("api", { recursive: true }); fs.writeFileSync("api/health.js", "ok");';

test("an agent edits its own checkout, never sees the control-plane token, and gets the least access it needs", async (context) => {
  const { checkout, client, calls } = await setup(context, {
    codex: `${writeApi} console.log(${JSON.stringify(codexAnswer("Added the endpoint."))});`,
  });
  const result = await client(["codex"], { models: { codex: ["some-model"] }, extraArguments: { codex: ["--search"] } })
    .proposePatch(work(checkout));
  assert.deepEqual(result.change?.changedPaths, ["api/health.js"]);
  assert.equal(result.proposal.summary, "Added the endpoint.");
  assert.equal(result.tokens, 120);
  assert.equal(result.model, "codex:some-model");
  const [call] = await calls();
  assert.equal(call?.secret, undefined);
  assert.match(call?.stdin ?? "", /REQ-01: Health check[\s\S]*Use nouns\./u);
  assert.deepEqual(call?.args, ["exec", "--json", "--ephemeral", "--sandbox", "workspace-write", "--model", "some-model", "-", "--search"]);
});

test("a different CLI reviews the work, without write access", async (context) => {
  const { checkout, client, calls } = await setup(context, {
    codex: "process.exit(1);",
    claude: `console.log(${JSON.stringify(claudeAnswer(`Here it is:\n${passed}`))});`,
  });
  const result = await client(["codex", "claude-code"]).proposePatch(work(checkout, "qa reviewer", {
    reviewableRequirements: [{ id: "REQ-01", title: "Health check", acceptanceCriteria: ["GET /health returns 200"] }],
  }));
  assert.equal(result.proposal.verification?.verdict, "passed");
  assert.match(result.proposal.files[0]?.path ?? "", /^reviews\//u);
  const [call] = await calls();
  assert.equal(call?.cli, "claude");
  assert.ok(call?.args.includes("Read,Glob,Grep"));
  assert.ok(!call?.args.includes("acceptEdits"));
});

test("moves on from a CLI that is missing or signed out, and does not ask it again", async (context) => {
  const { checkout, client, calls } = await setup(context, {
    claude: `console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" })); process.exit(1);`,
    codex: `${writeApi} fs.appendFileSync("api/health.js", "."); console.log(${JSON.stringify(codexAnswer("Done."))});`,
  });
  const team = client(["gemini", "claude-code", "codex"]);
  assert.equal((await team.proposePatch(work(checkout))).model, "codex");
  assert.equal(team.modelForRole({ modelTier: "low", role: "backend" }), "codex");
  await team.proposePatch(work(checkout));
  assert.deepEqual((await calls()).map((call) => call.cli), ["claude", "codex", "codex"]);
  assert.equal(team.hasFallbackModel({ modelTier: "low", role: "backend" }), false);
});

test("reports who needs attention when no CLI can be used", async (context) => {
  const { checkout, client } = await setup(context, {});
  const team = client(["codex"]);
  for (let round = 0; round < 2; round += 1) {
    await assert.rejects(team.proposePatch(work(checkout)), (error: unknown) =>
      error instanceof AgentInfrastructureError && !error.retryable && /Codex is not installed/u.test(error.message));
  }
});

test("separates a provider limit, which is worth waiting for, from a failed attempt", async (context) => {
  const { checkout, client } = await setup(context, {
    codex: `console.log(JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } })); process.exit(1);`,
    agy: `console.log(JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "the plan could not be applied" } })); process.exit(1);`,
    qwen: `console.log(${JSON.stringify(claudeAnswer("All good already."))});`,
  });
  await assert.rejects(client(["codex"]).proposePatch(work(checkout)), (error: unknown) =>
    error instanceof AgentInfrastructureError && error.reason === "rate-limited" && error.retryable);
  await assert.rejects(client(["antigravity"]).proposePatch(work(checkout)), (error: unknown) =>
    !(error instanceof AgentInfrastructureError) && error instanceof Error && /could not be applied/u.test(error.message));
  await assert.rejects(client(["qwen"]).proposePatch(work(checkout)), /without changing any file/u);
});

test("plans with a CLI, tells it what was wrong, and hands a second failure to another CLI", async (context) => {
  const plan = { projectName: "Health", requirements: [] };
  const { checkout, client, calls } = await setup(context, {
    codex: `console.log(${JSON.stringify(codexAnswer(JSON.stringify(plan)))});`,
    agy: `console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "not a plan", usage: { total_tokens: 7 } } }));`,
  });
  await assert.rejects(
    client(["codex", "antigravity"]).plan({ request: "Add a health check", modelTier: "low", project: "generated", checkout }),
    /exhausted three attempts/u,
  );
  const made = await calls();
  assert.deepEqual(made.map((call) => call.cli), ["codex", "codex", "agy"]);
  assert.match(made[1]?.stdin ?? "", /previous plan was rejected/u);
  assert.equal(JSON.parse(made[2]?.stdin ?? "{}").event, "user");
});

test("uses the CLI chosen for a role", async (context) => {
  const { client } = await setup(context, {});
  const team = client(["codex", "gemini", "claude-code"], { roleConnections: { frontend: "gemini" } });
  assert.equal(team.modelForRole({ modelTier: "low", role: "Frontend engineer" }), "gemini");
  assert.equal(team.modelForRole({ modelTier: "low", role: "backend" }), "codex");
  assert.equal(team.modelForRole({ modelTier: "low", role: "backend", reassigned: true }), "gemini");
});

test("detects what is installed without starting a session", async (context) => {
  const { environment, calls } = await setup(context, { codex: "" });
  const found = await detectConnections(resolveConnections(["codex", "gemini"]), environment);
  assert.deepEqual(found.map((status) => [status.connection.id, status.version]), [["codex", "1.2.3"], ["gemini", undefined]]);
  assert.equal(found[1]?.executable, undefined);
  assert.deepEqual(await calls(), []);
});

test("lets the next CLI take over at once while a provider is overloaded", async (context) => {
  const { checkout, client, calls } = await setup(context, {
    claude: `console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded_error" })); process.exit(1);`,
    codex: `${writeApi} console.log(${JSON.stringify(codexAnswer("Done."))});`,
  });
  const team = client(["claude-code", "codex"]);
  await assert.rejects(team.proposePatch(work(checkout)), (error: unknown) =>
    error instanceof AgentInfrastructureError && error.retryable && error.retryAfterMs === 0);
  // The overloaded one stays available as the last choice.
  assert.equal(team.hasFallbackModel({ modelTier: "low", role: "backend" }), true);
  assert.equal((await team.proposePatch(work(checkout))).model, "codex");
  assert.deepEqual((await calls()).map((call) => call.cli), ["claude", "codex"]);
});

test("does not take what the agent said about its work for a provider problem", async (context) => {
  const said = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "It returns 401 Unauthorized without a token." }] } });
  const stopped = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, usage: { input_tokens: 30, output_tokens: 12 } });
  const { checkout, client } = await setup(context, {
    claude: `console.log(${JSON.stringify(`${said}\n${stopped}`)}); process.exit(1);`,
    qwen: `console.log(${JSON.stringify(said)}); process.exit(1);`,
  });
  await assert.rejects(client(["claude-code"]).proposePatch(work(checkout)), (error: unknown) =>
    error instanceof AgentCrashError && costOf(error).tokens === 42);
  await assert.rejects(client(["qwen"]).proposePatch(work(checkout)), AgentCrashError);
});

test("reports what a run without a result has cost", async (context) => {
  const { checkout, client } = await setup(context, {
    claude: `console.log(${JSON.stringify(claudeAnswer("Nothing to do."))});`,
  });
  for (const role of ["backend", "qa tester"]) {
    await assert.rejects(client(["claude-code"]).proposePatch(work(checkout, role)), (error: unknown) => costOf(error).tokens === 15);
  }
});

test("uses a stronger model for hard work and after a failed attempt", async (context) => {
  const { checkout, client, calls } = await setup(context, {
    claude: `${writeApi} fs.appendFileSync("api/health.js", String(Math.random())); console.log(${JSON.stringify(claudeAnswer("Done."))});`,
  });
  const team = client(["claude-code"], { models: { "claude-code": ["small", "large"] } });
  assert.equal((await team.proposePatch(work(checkout, "backend", { difficulty: "easy" }))).model, "claude-code:small");
  assert.equal((await team.proposePatch(work(checkout, "backend", { difficulty: "easy", iteration: 2 }))).model, "claude-code:large");
  assert.equal((await team.proposePatch(work(checkout, "backend", { difficulty: "hard" }))).model, "claude-code:large");
  assert.deepEqual((await calls()).map(({ args }) => args[args.indexOf("--model") + 1]), ["small", "large", "large"]);
});

test("knows what a run cost, from the CLI or from its price", async (context) => {
  const claude = JSON.stringify({ ...JSON.parse(claudeAnswer("Done.")), total_cost_usd: 0.25 });
  const { checkout, client, calls } = await setup(context, {
    claude: `${writeApi} console.log(${JSON.stringify(claude)});`,
    codex: `${writeApi} console.log(${JSON.stringify(codexAnswer("Done."))});`,
  });
  assert.equal((await client(["claude-code"]).proposePatch(work(checkout, "backend", { maxDollars: 1.5 }))).dollars, 0.25);
  // The CLI ends the run itself when it reaches what is left of the limit.
  const [call] = await calls();
  assert.equal(call?.args[(call?.args.indexOf("--max-budget-usd") ?? 0) + 1], "1.50");
  assert.equal((await client(["codex"]).proposePatch(work(checkout))).dollars, undefined);
  // 120 tokens at 5 dollars per million.
  assert.equal((await client(["codex"], { prices: { codex: 5 } }).proposePatch(work(checkout))).dollars?.toFixed(6), "0.000600");
});

test("counts what an agent used before it had to be stopped", async (context) => {
  const step = JSON.stringify({ type: "step_finish", part: { cost: 0.5, tokens: { input: 100, output: 10, reasoning: 0 } } });
  const { checkout, client } = await setup(context, {
    opencode: `console.log(${JSON.stringify(step)}); setInterval(() => undefined, 1000);`,
  });
  await assert.rejects(client(["opencode"], { stallTimeoutMs: 700 }).proposePatch(work(checkout)), (error: unknown) =>
    error instanceof AgentInfrastructureError && costOf(error).dollars === 0.5 && costOf(error).tokens === 110);
});

test("names the agents whose cost cannot be known", () => {
  const connections = resolveConnections(["claude-code", "codex", "aider"]);
  const unknown = (prices: Record<string, number>, models: Record<string, string[]> = {}) =>
    connectionsWithoutCost({ connections, prices, models }).map(({ id }) => id);
  assert.deepEqual(unknown({}), ["codex", "aider"]);
  assert.deepEqual(unknown({ codex: 2 }), ["aider"]);
  assert.deepEqual(unknown({ "codex:small": 2 }, { codex: ["small", "large"] }), ["codex", "aider"]);
});

test("lets the results order the builders, and gives the review to someone who did not write the code", async (context) => {
  const { client } = await setup(context, {});
  const team = client(["codex", "gemini"], {
    roleConnections: { frontend: "codex" },
    order: (agents, kind) => kind === "backend" ? agents.toReversed() : agents,
  });
  const model = (role: string, writtenBy?: string[]) => team.modelForRole({ modelTier: "low", role, ...(writtenBy === undefined ? {} : { writtenBy }) });
  assert.equal(model("backend"), "gemini");
  assert.equal(model("database"), "codex");
  // An explicit assignment always wins.
  assert.equal(model("frontend backend"), "codex");
  assert.equal(model("qa reviewer", ["gemini"]), "codex");
  assert.equal(model("qa reviewer", ["codex:large", "codex:small", "gemini"]), "gemini");
});

test("passes on what earlier runs learned and picks up a note for later", async (context) => {
  const { checkout, client, calls } = await setup(context, {
    codex: `${writeApi} console.log(${JSON.stringify(codexAnswer("Added it.\n**Note for later:** the server restarts by itself"))});`,
  });
  const result = await client(["codex"], { guidance: () => "Notes:\n- Ports start at 4000" }).proposePatch(work(checkout, "backend", { project: "existing" }));
  assert.equal(result.note, "the server restarts by itself");
  assert.match((await calls())[0]?.stdin ?? "", /Note for later:[\s\S]*Ports start at 4000/u);
});
