import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { LocalAgentListSchema, LocalRunMessageSchema } from "@sisyphus/ui/contracts";

const cli = fileURLToPath(new URL("cli.ts", import.meta.url));
const loader = import.meta.resolve("tsx");

/** A whole coding agent in a few lines: it plans, builds what the plan says, and reviews. */
const agent = `
const fs = require("node:fs");
const [mode, ...rest] = process.argv.slice(2);
if (mode === "--version") { console.log("bench 1.0"); process.exit(0); }
const prompt = fs.readFileSync(0, "utf8");
fs.appendFileSync(process.env.AGENT_LOG, JSON.stringify({ mode, prompt, secret: process.env.SISYPHUS_ORCHESTRATOR_TOKEN }) + "\\n");
if (mode === "read" && prompt.includes("HR planner")) {
  console.log("Here is the plan:\\n" + JSON.stringify({ specification: "Two files.", requirements: [
    { id: "REQ-01", title: "Write greeting.txt", acceptanceCriteria: ["greeting.txt says hello"], specialistRole: "backend" },
    { id: "REQ-02", title: "Write page.txt", acceptanceCriteria: ["page.txt repeats greeting.txt"], specialistRole: "frontend", dependsOn: ["REQ-01"] },
    { id: "REQ-03", title: "Check both files", acceptanceCriteria: ["Both files agree"], specialistRole: "qa tester" },
  ] }));
} else if (mode === "read") {
  const agree = fs.readFileSync("greeting.txt", "utf8") === fs.readFileSync("page.txt", "utf8");
  console.log(JSON.stringify({ report: "Read both files.", verification: agree ? { verdict: "passed", findings: [] } : { verdict: "failed", findings: [{ requirementId: "REQ-02", criterion: "agree", evidence: "page.txt:1", correction: "copy it" }] } }));
} else if (prompt.includes("REQ-01:")) {
  fs.writeFileSync("greeting.txt", "hello\\n");
} else {
  fs.writeFileSync("page.txt", fs.readFileSync("greeting.txt", "utf8"));
}
`;

async function setup(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sisyphus-command-"));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const repository = join(root, "project");
  const log = join(root, "calls.jsonl");
  const script = join(root, "agent.cjs");
  await writeFile(script, agent);
  await writeFile(log, "");
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  await writeFile(join(repository, "README.md"), "project\n");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", repository, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("add", "-A");
  git("commit", "-qm", "base");
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    INIT_CWD: root,
    AGENT_LOG: log,
    SISYPHUS_ORCHESTRATOR_TOKEN: "do-not-leak",
    SISYPHUS_AGENT_ENV_PASSTHROUGH: "AGENT_LOG",
    SISYPHUS_AGENT_CUSTOM_CONNECTIONS: JSON.stringify([
      { id: "bench", command: process.execPath, arguments: [script, "edit"], readOnlyArguments: [script, "read"] },
    ]),
  };
  const run = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, ["--import", loader, cli, ...args], { env: environment }, (_error, stdout, stderr) => {
      resolve({ code: child.exitCode ?? -1, stdout, stderr });
    });
  });
  const calls = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { mode: string; prompt: string; secret?: string });
  return { root, environment, run, git, calls };
}

test("plans, builds, reviews and tests a request, and leaves the working tree alone", async (context) => {
  const { run, git, calls } = await setup(context);
  const result = await run(
    "run", "--repo", "project", "--agent", "bench", "--json", "--verify", "cmp greeting.txt page.txt", "Add a greeting and a page that shows it",
  );
  assert.equal(result.code, 0, result.stderr);
  const answer = JSON.parse(result.stdout) as { passed: boolean; result: { kind: string; branch: string; complete: boolean } };
  assert.equal(answer.passed, true);
  assert.equal(answer.result.complete, true);
  assert.equal(git("show", `${answer.result.branch}:page.txt`), "hello");
  assert.equal(git("ls-tree", "-r", "--name-only", answer.result.branch), "README.md\ngreeting.txt\npage.txt");
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("branch", "--show-current"), "main");
  const made = await calls();
  assert.deepEqual(made.map(({ mode }) => mode), ["read", "edit", "edit", "read"]);
  assert.ok(made.every(({ secret }) => secret === undefined));
  assert.match(made[1]?.prompt ?? "", /<skill name=/u);
});

test("reports a failed check with exit code 1 and keeps the work under a name that says so", async (context) => {
  const { run, git } = await setup(context);
  const result = await run("run", "--repo", "project", "--agent", "bench", "--no-skills", "--verify", "echo nothing works; exit 1", "Add a greeting");
  assert.equal(result.code, 1);
  assert.match(result.stdout, /Needs attention after/u);
  const branch = /branch (sisyphus\/\S+-needs-attention)/u.exec(result.stdout)?.[1];
  assert.equal(git("show", `${branch}:greeting.txt`), "hello");
});

test("explains wrong usage with exit code 2 and lists connections", async (context) => {
  const { run } = await setup(context);
  const [noRequest, unknown, option, connections, help] = await Promise.all([
    run("run", "--agent", "bench"),
    run("run", "--agent", "nope", "Add a greeting"),
    run("run", "--fast", "Add a greeting"),
    run("connections"),
    run("help"),
  ]);
  assert.deepEqual([noRequest, unknown, option].map(({ code }) => code), [2, 2, 2]);
  assert.match(unknown.stderr, /Unknown agent connection nope\. Choose from: bench, claude-code/u);
  assert.equal(connections.code, 0);
  assert.match(connections.stdout, /^bench\s+bench\s+installed/mu);
  assert.match(connections.stdout, /^opencode\s/mu);
  assert.match(connections.stdout, /^antigravity\s/mu);
  assert.equal(help.code, 0);
});

test("one Ctrl+C that arrives twice still stops the agents and removes the temporary folder", { skip: process.platform === "win32" }, async (context) => {
  const { root, environment } = await setup(context);
  const temporary = join(root, "temporary");
  await mkdir(temporary);
  const started = join(root, "started");
  const script = join(root, "waiting.cjs");
  await writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(started)}, String(process.pid)); process.on("SIGTERM", () => setTimeout(() => process.exit(0), 500)); setInterval(() => {}, 1000);`);
  const plan = join(root, "plan.json");
  await writeFile(plan, JSON.stringify({ specification: "x", requirements: [{ id: "REQ-01", title: "Wait", acceptanceCriteria: ["done"], specialistRole: "backend" }] }));
  const child = spawn(process.execPath, ["--import", loader, cli, "run", "--repo", "project", "--agent", "bench", "--no-skills", "--plan", plan, "Wait for it"], {
    stdio: "ignore",
    env: {
      ...environment,
      TMPDIR: temporary,
      SISYPHUS_AGENT_CUSTOM_CONNECTIONS: JSON.stringify([{ id: "bench", command: process.execPath, arguments: [script] }]),
    },
  });
  const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  let agentId = 0;
  for (let round = 0; round < 200 && agentId === 0; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    agentId = Number(await readFile(started, "utf8").catch(() => "0"));
  }
  assert.ok(agentId > 0, "the agent never started");
  context.after(() => { try { process.kill(agentId, "SIGKILL"); } catch { /* It has ended, as it should. */ } });
  child.kill("SIGINT");
  // The agent needs half a second to stop, so the second signal always arrives during the cleanup.
  setTimeout(() => child.kill("SIGINT"), 50);
  assert.deepEqual(await ended, { code: 1, signal: null });
  assert.throws(() => process.kill(agentId, 0), "the agent is still running");
  assert.deepEqual((await readdir(temporary)).filter((name) => name.startsWith("sisyphus-run-")), []);
});

test("--events prints the progress and the result as lines that the desktop apps can read", async (context) => {
  const { run, git } = await setup(context);
  const [finished, failed, agents] = await Promise.all([
    run("run", "--repo", "project", "--agent", "bench", "--no-skills", "--events", "--verify", "cmp greeting.txt page.txt", "--", "--Add a greeting"),
    run("run", "--agent", "nope", "--events", "Add a greeting"),
    run("connections", "--json"),
  ]);
  assert.equal(finished.code, 0, finished.stderr);
  const messages = finished.stdout.trim().split("\n").map((line) => LocalRunMessageSchema.parse(JSON.parse(line)));
  assert.deepEqual(messages[0], { type: "started", agents: ["bench"] });
  assert.ok(messages.slice(1, -1).every(({ type }) => type === "progress"));
  assert.ok(messages.length > 5);
  const last = messages.at(-1);
  assert.ok(last?.type === "finished");
  assert.equal(last.verdict, "passed");
  assert.equal(last.operation.requestSummary, "--Add a greeting");
  assert.equal(git("show", `${last.branch}:page.txt`), "hello");

  assert.equal(failed.code, 2);
  const failure = LocalRunMessageSchema.parse(JSON.parse(failed.stdout));
  assert.ok(failure.type === "failed");
  assert.match(failure.message, /Unknown agent connection nope/u);

  const list = LocalAgentListSchema.parse(JSON.parse(agents.stdout)).agents;
  assert.deepEqual(list.find(({ id }) => id === "bench")?.installed, true);
  assert.ok(list.some(({ id }) => id === "opencode"));
});

test("--stop-with-input stops the agents when the app that started it goes away", async (context) => {
  const { root, environment } = await setup(context);
  const started = join(root, "started");
  const script = join(root, "waiting.cjs");
  await writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const plan = join(root, "plan.json");
  await writeFile(plan, JSON.stringify({ specification: "x", requirements: [{ id: "REQ-01", title: "Wait", acceptanceCriteria: ["done"], specialistRole: "backend" }] }));
  const child = spawn(process.execPath, ["--import", loader, cli, "run", "--repo", "project", "--agent", "bench", "--no-skills", "--events", "--stop-with-input", "--plan", plan, "Wait for it"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...environment, SISYPHUS_AGENT_CUSTOM_CONNECTIONS: JSON.stringify([{ id: "bench", command: process.execPath, arguments: [script] }]) },
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; });
  const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
  let agentId = 0;
  for (let round = 0; round < 200 && agentId === 0; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    agentId = Number(await readFile(started, "utf8").catch(() => "0"));
  }
  assert.ok(agentId > 0, "the agent never started");
  context.after(() => { try { process.kill(agentId, "SIGKILL"); } catch { /* It has ended, as it should. */ } });
  child.stdin.end();
  assert.equal(await ended, 1);
  assert.throws(() => process.kill(agentId, 0), "the agent is still running");
  const last = LocalRunMessageSchema.parse(JSON.parse(output.trim().split("\n").at(-1) ?? ""));
  assert.ok(last.type === "finished");
  assert.equal(last.verdict, "stopped");
});
