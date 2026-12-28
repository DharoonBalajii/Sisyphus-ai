import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentInfrastructureError } from "../failures.js";
import { agentEnvironment, findExecutable, runProcess, type ProcessRequest } from "./process-runner.js";

const node = (script: string, overrides: Partial<ProcessRequest> = {}): ProcessRequest => ({
  executable: process.execPath,
  arguments: ["-e", script],
  cwd: tmpdir(),
  environment: { PATH: process.env.PATH },
  timeoutMs: 10_000,
  stallTimeoutMs: 0,
  ...overrides,
});
const reason = (expected: string) => (error: unknown): boolean =>
  error instanceof AgentInfrastructureError && error.reason === expected;

test("passes the prompt through stdin and keeps split multi-byte output intact", async () => {
  const result = await runProcess(node("process.stdin.pipe(process.stdout)", { stdin: "é😀".repeat(50_000) }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "é😀".repeat(50_000));
});

test("reports a non-zero exit with its error output, even when the prompt was never read", async () => {
  const result = await runProcess(node("console.error('bad'); process.exit(3)", { stdin: "x".repeat(2_000_000) }));
  assert.equal(result.exitCode, 3);
  assert.equal(result.stderr.trim(), "bad");
});

test("stops an agent that goes quiet, but not one that keeps reporting", async () => {
  await assert.rejects(runProcess(node("setTimeout(() => {}, 60000)", { stallTimeoutMs: 300 })), reason("stalled"));
  const chatty = "let n = 0; const t = setInterval(() => { console.log(n); if (++n > 8) clearInterval(t); }, 100)";
  assert.equal((await runProcess(node(chatty, { stallTimeoutMs: 600 }))).exitCode, 0);
});

test("a timeout also stops what the agent started", { skip: process.platform === "win32" }, async () => {
  const folder = await mkdtemp(join(tmpdir(), "sisyphus-runner-"));
  try {
    const file = join(folder, "alive");
    const child = `setInterval(() => require("fs").appendFileSync(${JSON.stringify(file)}, "x"), 50)`;
    const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit" }); setTimeout(() => {}, 60000)`;
    await assert.rejects(runProcess(node(parent, { timeoutMs: 700 })), reason("timeout"));
    const size = (await readFile(file, "utf8")).length;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    assert.ok(size > 0);
    assert.equal((await readFile(file, "utf8")).length, size);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("an abort stops the agent and surfaces the original reason", async () => {
  const controller = new AbortController();
  const stopped = new Error("stopped by the administrator");
  setTimeout(() => controller.abort(stopped), 100);
  await assert.rejects(runProcess(node("setTimeout(() => {}, 60000)", { signal: controller.signal })), stopped);
});

test("agents never see the orchestrator's own secrets", () => {
  const environment = agentEnvironment(
    { PATH: "/bin", ANTHROPIC_API_KEY: "a", SISYPHUS_ORCHESTRATOR_TOKEN: "b", AWS_SECRET_ACCESS_KEY: "c", AWS_REGION: "d", DATABASE_URL: "e", ELECTRON_RUN_AS_NODE: "1" },
    ["AWS_REGION"],
  );
  assert.deepEqual(environment, { PATH: "/bin", ANTHROPIC_API_KEY: "a", AWS_REGION: "d" });
});

test("finds commands on PATH and reports a missing one", async () => {
  assert.ok(await findExecutable("node"));
  assert.equal(await findExecutable("sisyphus-no-such-command"), undefined);
  await assert.rejects(runProcess(node("", { executable: "/no/such/agent" })), reason("configuration"));
});

test("does not wait for a daemon that holds the output open after the command has finished", { skip: process.platform === "win32" }, async () => {
  const script = `const child = require("child_process").spawn("sleep", ["30"], { detached: true, stdio: "inherit" }); child.unref(); console.log(child.pid)`;
  const result = await runProcess(node(script, { timeoutMs: 1_500 }));
  process.kill(Number(result.stdout));
  assert.equal(result.exitCode, 0);
  assert.ok(result.durationMs < 10_000);
});
