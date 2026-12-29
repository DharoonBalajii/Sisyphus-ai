import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { LocalMemorySchema, LocalRunMessageSchema, LocalSavedRunListSchema, type LocalRunMessage } from "@sisyphus/ui/contracts";
import { cli, commandFixture, loader } from "./testing/command-fixture.js";

const check = "cmp greeting.txt page.txt";

test("a stopped run continues with its plan and its finished work", { skip: process.platform === "win32" }, async (context) => {
  const { root, environment, run, git, calls } = await commandFixture(context);
  const hang = `${environment.AGENT_LOG}.hang`;
  await writeFile(hang, "");
  const child = spawn(process.execPath, ["--import", loader, cli, "run", "--repo", "project", "--agent", "bench", "--no-skills", "--verify", check, "Add a greeting and a page"], {
    stdio: "ignore", env: environment,
  });
  const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const agent = await waitFor(async () => Number(await readFile(`${hang}ing`, "utf8").catch(() => "0")));
  const during = LocalSavedRunListSchema.parse(JSON.parse((await run("runs", "--json")).stdout)).runs;
  assert.deepEqual(during.map(({ finished, total, active }) => ({ finished, total, active })), [{ finished: 1, total: 3, active: true }]);
  const busy = await run("resume", "--repo", "project");
  assert.equal(busy.code, 2);
  assert.match(busy.stderr, /still works on run-/u);
  child.kill("SIGINT");
  assert.equal(await ended, 1);
  assert.throws(() => process.kill(agent, 0), "the agent is still running");

  await rm(hang);
  const before = (await calls()).length;
  const result = await run("resume", "--repo", "project", "--json");
  assert.equal(result.code, 0, result.stderr);
  // Neither the plan nor the first requirement was paid for again.
  const made = (await calls()).slice(before);
  assert.deepEqual(made.map(({ mode, prompt }) => [mode, /REQ-0\d(?=:)/u.exec(prompt)?.[0]]), [["edit", "REQ-02"], ["read", "REQ-03"]]);
  const { branch } = (JSON.parse(result.stdout) as { result: { branch: string } }).result;
  assert.equal(git("show", `${branch}:page.txt`), "hello");
  assert.equal(git("status", "--porcelain"), "");
  // A run that passed leaves nothing to continue.
  assert.deepEqual(LocalSavedRunListSchema.parse(JSON.parse((await run("runs", "--json")).stdout)).runs, []);
  assert.deepEqual(await readdir(join(root, "state", "runs")), []);
  assert.equal((await run("resume", "--repo", "project")).code, 2);
});

test("a run that was killed without warning can be continued too", { skip: process.platform === "win32" }, async (context) => {
  const { environment, run, git } = await commandFixture(context);
  const hang = `${environment.AGENT_LOG}.hang`;
  await writeFile(hang, "");
  const child = spawn(process.execPath, ["--import", loader, cli, "run", "--repo", "project", "--agent", "bench", "--no-skills", "--verify", check, "Add a greeting and a page"], {
    stdio: "ignore", env: environment,
  });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  const agent = await waitFor(async () => Number(await readFile(`${hang}ing`, "utf8").catch(() => "0")));
  child.kill("SIGKILL");
  await ended;
  try { process.kill(agent, "SIGKILL"); } catch { /* It ended with its parent. */ }
  await rm(hang);
  const result = await run("resume", "--repo", "project");
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /continues an earlier run: 1 of 3 requirements are already finished/u);
  assert.equal(git("branch", "--list", "sisyphus/*").split("\n").length, 1);
});

test("remembers the checks of a passed run, shows what it learned, and forgets it on request", async (context) => {
  const { root, run } = await commandFixture(context);
  const request = ["run", "--repo", "project", "--agent", "bench", "--no-skills", "Add a greeting and a page"];
  const unchecked = await run(...request);
  assert.match(unchecked.stdout, /reviewed but not tested/u);
  assert.match(unchecked.stdout, /Reviewed, not tested after/u);
  assert.equal((await run(...request, "--verify", check)).code, 0);
  const again = await run(...request);
  assert.match(again.stdout, /Checks from the last passed run: cmp greeting\.txt page\.txt/u);
  assert.match(again.stdout, /\nPassed after/u);

  const memory = LocalMemorySchema.parse(JSON.parse((await run("memory", "--repo", "project", "--json")).stdout));
  assert.deepEqual(memory.checks, { setup: [], verify: [check] });
  assert.deepEqual(memory.agents.map(({ model, kind, passed, failed }) => [model, kind, passed, failed]), [
    ["bench", "backend", 3, 0], ["bench", "frontend", 3, 0],
  ]);
  const [none, cleared] = [await run(...request, "--verify", "none"), await run("memory", "--repo", "project", "--clear")];
  assert.match(none.stdout, /because of --verify none/u);
  assert.equal(cleared.code, 0);
  assert.match((await run(...request)).stdout, /reviewed but not tested/u);

  const before = await readFile(join(root, "state", "results.jsonl"), "utf8");
  assert.equal((await run(...request, "--no-memory", "--verify", check)).code, 0);
  assert.equal(await readFile(join(root, "state", "results.jsonl"), "utf8"), before);
});

test("--verify auto uses the project's own test command", async (context) => {
  const { root, run } = await commandFixture(context);
  const request = ["run", "--repo", "project", "--agent", "bench", "--no-skills", "Add a greeting and a page", "--verify", "auto"];
  assert.equal((await run(...request)).code, 2);
  await writeFile(join(root, "project", "Makefile"), `test:\n\t${check}\n`);
  await appendFile(join(root, "project", ".git", "info", "exclude"), "Makefile\n");
  const failed = await run(...request);
  // The command is found in the working tree, but the check runs on what is committed.
  assert.match(failed.stdout, /Checks: make test/u);
  assert.equal(failed.code, 1);
});

test("an app can change the plan before the work starts, or decline it", async (context) => {
  const { environment, git, calls } = await commandFixture(context);
  const start = async (answer: (plan: Extract<LocalRunMessage, { type: "plan" }>["plan"]) => unknown) => {
    const child = spawn(process.execPath, ["--import", loader, cli, "run", "--repo", "project", "--agent", "bench", "--no-skills", "--events", "--approve", "--verify", "test -f greeting.txt", "Add a greeting and a page"], {
      stdio: ["pipe", "pipe", "inherit"], env: environment,
    });
    const messages: LocalRunMessage[] = [];
    let rest = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const message = LocalRunMessageSchema.parse(JSON.parse(line));
        messages.push(message);
        if (message.type === "plan") child.stdin.write(`${JSON.stringify(answer(message.plan))}\n`);
      }
    });
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    return { code, messages, last: messages.at(-1) };
  };
  const smaller = await start((plan) => ({ type: "start", plan: { ...plan, requirements: plan.requirements.slice(0, 1) } }));
  assert.equal(smaller.code, 0);
  assert.ok(smaller.last?.type === "finished");
  assert.deepEqual(smaller.last.operation.requirements.map(({ id }) => id), ["REQ-01"]);

  const before = (await calls()).length;
  const declined = await start(() => ({ type: "decline" }));
  assert.equal(declined.code, 1);
  assert.ok(declined.last?.type === "finished");
  assert.equal(declined.last.verdict, "stopped");
  assert.equal(declined.last.resumable, false);
  assert.equal((await calls()).length, before + 1);
  assert.equal(git("branch", "--list", "sisyphus/*").split("\n").length, 1);
});

async function waitFor(read: () => Promise<number>): Promise<number> {
  for (let round = 0; round < 200; round += 1) {
    const value = await read();
    if (value > 0) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("The agent never started.");
}

test("--isolation system keeps a check away from the operator's files", { skip: process.platform !== "darwin" }, async (context) => {
  const { root, run, git } = await commandFixture(context);
  const request = ["run", "--repo", "project", "--agent", "bench", "--no-skills", "--isolation", "system", "Add a greeting and a page"];
  const good = await run(...request, "--verify", check);
  assert.equal(good.code, 0, good.stdout + good.stderr);
  const branches = git("branch", "--list", "sisyphus/*");
  // The agent's script and the log are next to the project, so writing the log is refused: nobody was called.
  const bad = await run(...request, "--verify", `cat '${join(root, "project", "README.md")}'`);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /Operation not permitted/u);
  assert.notEqual(git("branch", "--list", "sisyphus/*"), branches);
  assert.equal((await run(...request, "--isolation", "docker")).code, 2);
});
