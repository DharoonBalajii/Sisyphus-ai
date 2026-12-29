import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalRunSettingsSchema, type LocalRunInput } from "./local-run-view.js";
import { LocalRuns } from "./local-runs.js";
import { loginEnvironment } from "./login-environment.js";
import { duration, reviewCommand, runHeadline, splitCommands } from "./renderer/local-run-text.js";

const now = "2026-01-01T10:20:30.456Z";
const operation = {
  id: "run-1", requestSummary: "x", status: "approved", createdAt: now, updatedAt: now,
  requirements: [], agents: [], safety: { status: "passed", findings: 0 },
  sandbox: { status: "passed", buildId: null, detectedPort: null }, evidence: [],
};
const started = { type: "started", agents: ["Codex"], verify: ["npm test"] };
const progress = {
  type: "progress",
  event: { id: "e1", taskId: "t", type: "PLANNED", occurredAt: now, summary: "Planned", payloadDigest: "0".repeat(64) },
  operation,
};
const finished = (verdict: string) => ({
  type: "finished", verdict, seconds: 2, tokens: 0, dollars: 0.02, branch: "sisyphus/x", leftOut: [],
  resumable: verdict === "stopped", pullRequest: null, publishingProblem: null, operation,
});
const input = (values: Partial<LocalRunInput> = {}): LocalRunInput => ({
  ...LocalRunSettingsSchema.parse({}), agents: ["codex"], request: "Add a page", ...values,
});

let folder: string;
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), "sisyphus-local-runs-")); });
afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

/** A stand-in for the command: a real child process that behaves the way cli.js does. */
async function runs(script: string): Promise<LocalRuns> {
  const file = join(folder, "cli.cjs");
  await writeFile(file, `const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");\n${script}`);
  return new LocalRuns({
    command: async () => ({ executable: process.execPath, arguments: [file], environment: process.env }),
    file: join(folder, "state", "local-runs.json"),
  });
}

describe("runs on this computer", () => {
  it("follows a run, passes every option and remembers the result", async () => {
    const local = await runs(`
      require("node:fs").writeFileSync(${JSON.stringify(join(folder, "arguments.json"))}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write("(node) Warning: not a message\\n");
      say(${JSON.stringify(started)}); say(${JSON.stringify(progress)}); say(${JSON.stringify(finished("passed"))});`);
    await expect(local.start(input())).rejects.toThrow("Choose a project first.");
    await local.chooseProject("/tmp/my project");
    const first = local.start(input({ request: "--Add a page", checks: ["npm test"], setup: ["npm ci"], tokenLimit: 5_000, skills: false }));
    // Not after "await first": the stand-in can be done by then.
    await expect(local.start(input())).rejects.toThrow("already in progress");
    await first;
    await local.ended();

    expect(JSON.parse(await readFile(join(folder, "arguments.json"), "utf8"))).toEqual([
      "run", "--events", "--stop-with-input", "--repo=/tmp/my project", "--agent=codex", "--setup=npm ci", "--verify=npm test",
      "--max-parallel=4", "--max-tokens=5000", "--no-skills", "--approve", "--", "--Add a page",
    ]);
    const { run } = await local.view();
    expect(run).toMatchObject({ status: "finished", agents: ["Codex"], problem: null, result: { verdict: "passed", branch: "sisyphus/x" } });
    expect(run?.log).toEqual([{ id: "e1", at: now, text: "Planned" }]);
    const reopened = await (await runs("")).view();
    expect(reopened.project).toEqual({ path: "/tmp/my project", name: "my project" });
    expect(reopened.settings.checks).toEqual(["npm test"]);
    expect(reopened.earlier).toMatchObject([{ request: "--Add a page", verdict: "passed", branch: "sisyphus/x" }]);
    expect(reopened.run).toBeNull();
  });

  it("passes the options for cost, models, isolation and GitHub", async () => {
    const file = join(folder, "arguments.json");
    const local = await runs(`require("node:fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify(process.argv.slice(2)));`);
    await local.chooseProject("/p");
    const passed = async (values: Partial<LocalRunInput>) => {
      await local.start(input(values));
      await local.ended();
      return JSON.parse(await readFile(file, "utf8")) as string[];
    };
    const more = { costLimit: 1.5, models: ["codex=small,large"], isolate: true, pullRequest: true };
    expect(await passed({ ...more, task: "issue", number: 12, request: "" })).toEqual([
      "run", "--events", "--stop-with-input", "--repo=/p", "--agent=codex", "--max-parallel=4", "--max-cost=1.5", "--model=codex=small,large",
      "--isolation=system", "--approve", "--pull-request", "--issue=12", "--",
    ]);
    expect((await local.view()).run?.request).toBe("Issue #12");
    expect(await passed({ ...more, task: "pull-request", number: 7, request: "Keep it small" })).toEqual([
      "repair", "--events", "--stop-with-input", "--repo=/p", "--agent=codex", "--max-parallel=4", "--max-cost=1.5", "--model=codex=small,large",
      "--isolation=system", "--", "7", "Keep it small",
    ]);
  });

  it("shows a plan, sends the answer and continues a run that did not finish", async () => {
    const plan = { specification: "x", requirements: [{ id: "REQ-01", title: "Do it", acceptanceCriteria: ["done"], specialistRole: "backend" }] };
    const local = await runs(`
      if (process.argv[2] === "resume") { process.stderr.write(process.argv.slice(2).join(" ")); process.exit(1); }
      say(${JSON.stringify(started)}); say(${JSON.stringify({ type: "plan", plan, problem: null })});
      require("node:readline").createInterface({ input: process.stdin }).once("line", (line) => {
        const answer = JSON.parse(line);
        say({ ...${JSON.stringify(finished("stopped"))}, operation: { ...${JSON.stringify(operation)}, requestSummary: answer.plan.specification } });
        process.exit(1);
      });`);
    await local.chooseProject(folder);
    expect(() => local.answer({ type: "decline" })).toThrow("No plan");
    await expect(local.resume()).rejects.toThrow("no run to continue");
    await local.start(input());
    await vi.waitFor(async () => expect((await local.view()).run?.plan?.plan).toEqual(plan), { timeout: 5_000 });
    const { run } = await local.view();
    expect(run === null ? "" : runHeadline(run)).toBe("Waiting for your answer");
    expect(run?.checks).toEqual(["npm test"]);
    local.answer({ type: "start", plan: { ...plan, specification: "changed" } });
    await local.ended();
    expect((await local.view()).run).toMatchObject({ plan: null, operation: { requestSummary: "changed" }, result: { resumable: true, dollars: 0.02 } });
    await local.resume();
    await local.ended();
    expect((await local.view()).run?.problem).toBe(`resume --events --stop-with-input --repo=${folder} -- run-1`);
  });

  it("stops a run by closing its input", async () => {
    const local = await runs(`say(${JSON.stringify(started)});
      process.stdin.on("end", () => { say(${JSON.stringify(finished("stopped"))}); process.exit(1); }).resume();`);
    await local.chooseProject(folder);
    await local.start(input());
    await vi.waitFor(async () => expect((await local.view()).run?.agents).toEqual(["Codex"]), { timeout: 5_000 });
    local.stop();
    expect((await local.view()).run?.status).toBe("stopping");
    await local.ended();
    expect((await local.view()).run?.result?.verdict).toBe("stopped");
    expect(local.busy).toBe(false);
  });

  it("says why a run has no result", async () => {
    const local = await runs(`process.stderr.write("sisyphus: it broke"); process.exitCode = 3;`);
    await local.chooseProject(folder);
    await local.start(input());
    await local.ended();
    const { run, earlier } = await local.view();
    expect(run).toMatchObject({ status: "finished", result: null, problem: "sisyphus: it broke" });
    expect(earlier[0]?.verdict).toBe("failed");
    await expect(local.agents()).rejects.toThrow("it broke");
  });
});

describe("the environment of the login shell", () => {
  it.skipIf(process.platform === "win32")("reads what the shell exports and ignores what a profile prints", async () => {
    const shell = join(folder, "shell");
    await writeFile(shell, `#!/bin/sh\necho Welcome\nexport FROM_PROFILE="two\nlines"\nexport PATH="/custom:$PATH"\neval "$2"\n`, { mode: 0o755 });
    const environment = await loginEnvironment({ current: { PATH: "/bin", KEPT: "yes" }, shell });
    expect(environment).toMatchObject({ KEPT: "yes", FROM_PROFILE: "two\nlines" });
    expect(environment.PATH?.split(":").slice(0, 2)).toEqual(["/custom", "/bin"]);
    expect(environment.PATH).toContain(join(homedir(), ".local", "bin"));
  });

  it.skipIf(process.platform === "win32")("goes on without a shell that hangs or does not exist", async () => {
    const shell = join(folder, "shell");
    await writeFile(shell, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const answers = await Promise.all([
      loginEnvironment({ current: { PATH: "/bin" }, shell, timeoutMilliseconds: 200 }),
      loginEnvironment({ current: { PATH: "/bin" }, shell: "/no/such/shell" }),
    ]);
    for (const { PATH } of answers) expect(PATH).toMatch(/^\/bin:/u);
  });
});

describe("the words on the screen", () => {
  it("reads commands, durations and states", () => {
    expect(splitCommands("npm test\n\n  npm run lint \r\n")).toEqual(["npm test", "npm run lint"]);
    expect([duration(9.6), duration(125)]).toEqual(["10 s", "2 min 5 s"]);
    expect(reviewCommand('/tmp/a "b" $c', "sisyphus/x")).toBe('git -C "/tmp/a \\"b\\" \\$c" diff ...sisyphus/x');
    const run = { id: "1", request: "x", project: "/x", startedAt: now, status: "running" as const, agents: [], checks: null, plan: null, operation: null, log: [], result: null, problem: null };
    expect(runHeadline(run)).toBe("Planning");
    expect(runHeadline({ ...run, status: "finished", problem: "no" })).toBe("Could not run");
  });
});
