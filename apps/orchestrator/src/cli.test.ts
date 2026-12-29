import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { LocalAgentListSchema, LocalRunMessageSchema } from "@sisyphus/ui/contracts";
import { cli, commandFixture as setup, loader } from "./testing/command-fixture.js";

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
  assert.equal(
    git("log", "-1", "--format=%B", answer.result.branch),
    "Add a greeting and a page that shows it\n\n- Write greeting.txt\n- Write page.txt\n- Check both files",
  );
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
  assert.deepEqual(messages[0], { type: "started", agents: ["bench"], verify: ["cmp greeting.txt page.txt"] });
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
