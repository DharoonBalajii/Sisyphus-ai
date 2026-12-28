import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LocalProjectExecutor } from "./local-project-executor.js";

async function execute(context: TestContext, setup: readonly string[], verify: readonly string[], signal?: AbortSignal) {
  const workspace = await mkdtemp(join(tmpdir(), "sisyphus-executor-"));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const executor = new LocalProjectExecutor({
    repository: "/not/used",
    setup,
    verify,
    environment: { ...process.env, SISYPHUS_ORCHESTRATOR_TOKEN: "secret", KEEP: "yes" },
    environmentPassthrough: [],
  });
  const execution = await executor.execute({
    taskId: "task-1", integrationCommit: "0".repeat(40), workspace, expectedPlan: "package",
    shouldContinue: async () => true, signal,
  });
  return { checks: execution.result?.checks ?? [], passed: execution.result?.passed, workspace };
}

test("runs every check in the merged copy, even after one fails, without the orchestrator's secrets", async (context) => {
  const { checks, passed, workspace } = await execute(context, ["echo ready > setup.txt"], [
    "npm test --version >/dev/null; cat setup.txt && exit 3",
    "echo \"[$SISYPHUS_ORCHESTRATOR_TOKEN][$KEEP][$CI]\" | tee lint.txt",
  ]);
  assert.equal(passed, false);
  assert.deepEqual(checks.map((check) => [check.name, check.status, check.exitCode]), [
    ["setup", "passed", 0], ["tests", "failed", 3], ["lint", "passed", 0],
  ]);
  assert.equal((await readFile(join(workspace, "lint.txt"), "utf8")).trim(), "[][yes][1]");
});

test("stops at a failed setup, because every later failure would only repeat it", async (context) => {
  const { checks } = await execute(context, ["echo no packages >&2; exit 1", "true"], ["true"]);
  assert.deepEqual(checks.map((check) => check.status), ["failed"]);
  assert.match(checks[0]?.stderr ?? "", /no packages/u);
});

test("says so when nothing was tested", async (context) => {
  const { checks } = await execute(context, [], []);
  assert.deepEqual(checks.map((check) => check.status), ["skipped"]);
});

test("a stopped run ends its command at once", async (context) => {
  const startedAt = Date.now();
  await assert.rejects(execute(context, [], ["sleep 30"], AbortSignal.timeout(300)));
  assert.ok(Date.now() - startedAt < 5_000);
});
