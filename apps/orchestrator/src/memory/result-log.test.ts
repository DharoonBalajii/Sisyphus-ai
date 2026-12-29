import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ResultLog, type Attempt } from "./result-log.js";

const day = 24 * 60 * 60_000;

async function folder(context: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sisyphus-results-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "state");
}

function attempts(model: string, kind: string, results: string): Attempt[] {
  return [...results].map((result) => ({ model, kind, outcome: result === "+" ? "passed" : "failed", durationMs: 1_000 }));
}

const agents = [{ model: "codex" }, { model: "claude-code:haiku" }];
const names = (list: readonly { readonly model: string }[]): string[] => list.map(({ model }) => model);

test("keeps the operator's order until the results clearly say something else", async (context) => {
  const log = new ResultLog(await folder(context));
  assert.deepEqual(names(log.order(agents, "backend")), ["codex", "claude-code:haiku"]);
  await log.add({ attempts: attempts("codex", "backend", "--") });
  // Two failures can be bad luck.
  assert.deepEqual(names(log.order(agents, "backend")), ["codex", "claude-code:haiku"]);
  await log.add({ attempts: attempts("codex", "backend", "-+") });
  // One of four: the other agent gets a chance although nobody has tried it.
  assert.deepEqual(names(log.order(agents, "backend")), ["claude-code:haiku", "codex"]);
  await log.add({ attempts: attempts("claude-code:haiku", "backend", "----") });
  assert.deepEqual(names(log.order(agents, "backend")), ["codex", "claude-code:haiku"]);
});

test("a failure in one kind of work counts less for another, and old results fade", async (context) => {
  const log = new ResultLog(await folder(context));
  await log.add({ attempts: attempts("codex", "frontend", "----") });
  assert.deepEqual(names(log.order(agents, "frontend")), ["claude-code:haiku", "codex"]);
  assert.deepEqual(names(log.order(agents, "database")), ["codex", "claude-code:haiku"]);
  assert.deepEqual(names(log.order(agents, "frontend", Date.now() + 120 * day)), ["codex", "claude-code:haiku"]);
});

test("remembers between runs, survives a damaged line, and is private", async (context) => {
  const state = await folder(context);
  await new ResultLog(state).add({ attempts: attempts("codex", "backend", "+-+") });
  const file = join(state, "results.jsonl");
  await appendFile(file, '{"type":"attempt","broken\n');
  await new ResultLog(state).add({ attempts: attempts("codex", "backend", "+") });
  assert.deepEqual(new ResultLog(state).summary(), [{ model: "codex", kind: "backend", passed: 3, failed: 1 }]);
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o077, 0);
  assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 5);
});

test("two logs that write at the same time keep every line", async (context) => {
  const state = await folder(context);
  const [left, right] = [new ResultLog(state), new ResultLog(state)];
  await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? left : right).add({ attempts: attempts("codex", "backend", "+-") })));
  assert.deepEqual(new ResultLog(state).summary(), [{ model: "codex", kind: "backend", passed: 20, failed: 20 }]);
});

test("rests a skill that fails more than the others, and tries it again a month later", async (context) => {
  const log = new ResultLog(await folder(context));
  const use = (skill: string, results: string) => log.add({
    skills: [...results].map((result) => ({ skills: [skill], outcome: result === "+" ? "passed" as const : "failed" as const })),
  });
  await use("good@1", "+++-");
  await use("bad@1", "--");
  assert.deepEqual(log.restingSkills(), []);
  await use("bad@1", "-");
  assert.deepEqual(log.restingSkills(), ["bad@1"]);
  assert.deepEqual(log.restingSkills(Date.now() + 31 * day), []);
});

test("does not blame a skill when everything fails", async (context) => {
  const log = new ResultLog(await folder(context));
  await log.add({ skills: ["a@1", "b@1"].flatMap((skill) => [1, 2, 3].map(() => ({ skills: [skill], outcome: "failed" as const }))) });
  assert.deepEqual(log.restingSkills(), []);
});
