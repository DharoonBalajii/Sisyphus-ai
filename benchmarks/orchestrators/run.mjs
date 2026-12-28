/**
 * Runs the same work with the same stand-in agent through each orchestrator and grades the
 * code that ends up in Git. See README.md for the method and its limits.
 *
 * node run.mjs [--tool ID]... [--scenario ID]... [--repeat N] [--jobs N]
 *             [--agent-seconds N] [--out FILE] [--keep]
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { bernstein } from "./tools/bernstein.mjs";
import { sisyphus } from "./tools/sisyphus.mjs";
import { parallelAgents, scenarios, startingFiles } from "./scenarios.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const tools = [sisyphus, bernstein];
/** Bernstein waits five minutes before it repeats an agent that crashed. */
const runLimitMs = 1_260_000;

const { values } = parseArgs({
  options: {
    tool: { type: "string", multiple: true },
    scenario: { type: "string", multiple: true },
    repeat: { type: "string", default: "3" },
    jobs: { type: "string", default: "3" },
    "agent-seconds": { type: "string", default: "2" },
    out: { type: "string" },
    keep: { type: "boolean", default: false },
  },
});

const chosenTools = tools.filter((tool) => values.tool === undefined || values.tool.includes(tool.id));
for (const tool of chosenTools) {
  if (tool.version() === undefined) throw new Error(`${tool.label} could not be started. See README.md for how to install it.`);
}
const chosenScenarios = scenarios.filter((scenario) => values.scenario === undefined || values.scenario.includes(scenario.id));
const agentSeconds = Number(values["agent-seconds"]);
const root = mkdtempSync(join(tmpdir(), "orchestrator-bench-"));

/** Ends the runs that are still going, so that an interrupted benchmark leaves nothing behind. */
const running = new Set();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(signal, () => {
    for (const stop of running) stop();
    process.exit(1);
  });
}

function git(repository, ...args) {
  return execFileSync("git", ["-C", repository, "-c", "user.name=Bench", "-c", "user.email=bench@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function createRepository(directory) {
  const repository = join(directory, "repository");
  mkdirSync(repository, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  for (const [path, content] of Object.entries(startingFiles)) {
    mkdirSync(dirname(join(repository, path)), { recursive: true });
    writeFileSync(join(repository, path), content);
  }
  git(repository, "config", "user.name", "Bench");
  git(repository, "config", "user.email", "bench@example.invalid");
  git(repository, "add", "--all");
  git(repository, "commit", "-qm", "Start");
  return repository;
}

/** Waits for the process and for nothing else: some tools leave servers running that hold the pipes open. */
function execute(command, args, options) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    let timedOut = false;
    const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* It has ended. */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, runLimitMs);
    running.add(kill);
    child.once("error", (error) => { stderr += error.message; });
    child.once("exit", (exitCode) => {
      clearTimeout(timer);
      running.delete(kill);
      const seconds = (Date.now() - startedAt) / 1_000;
      setTimeout(() => { kill(); resolvePromise({ exitCode, stdout, stderr, seconds, timedOut }); }, 50);
    });
  });
}

/** When the result last changed. A tool that keeps running after its work is done is not slower for its user. */
function resultTime(repository, branch) {
  try {
    return statSync(join(repository, ".git", "refs", "heads", branch)).mtimeMs;
  } catch {
    try {
      return Number(git(repository, "log", "-1", "--format=%ct", branch)) * 1_000;
    } catch {
      return undefined;
    }
  }
}

/** Judges the code on the result branch with checks that no agent and no tool has seen. */
function grade(repository, directory, branch, scenario) {
  const expected = scenario.tasks.filter((task) => !(scenario.hopeless ?? []).includes(task.id));
  const empty = { landed: 0, expected: expected.length, testsPass: false, missing: expected.map((task) => task.id) };
  if (branch === undefined) return empty;
  const tree = join(directory, "graded");
  mkdirSync(tree);
  try {
    execFileSync("sh", ["-c", 'git -C "$1" archive "$2" | tar -x -C "$3"', "sh", repository, branch, tree], { stdio: "ignore" });
  } catch {
    return empty;
  }
  const passes = (task) => {
    const script = `const m = await import(process.argv[1]); process.exit((${task.check})(m) ? 0 : 1);`;
    try {
      execFileSync(process.execPath, ["--input-type=module", "-e", script, pathToFileURL(join(tree, task.file)).href], { stdio: "ignore" });
    } catch {
      return false;
    }
    return task.shared === undefined || readFileSync(join(tree, task.shared.file), "utf8").split("\n").includes(task.shared.line);
  };
  const missing = expected.filter((task) => !passes(task)).map((task) => task.id);
  let testsPass = true;
  try {
    execFileSync(process.execPath, ["--test"], { cwd: tree, stdio: "ignore", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  } catch {
    testsPass = false;
  }
  return { landed: expected.length - missing.length, expected: expected.length, testsPass, missing };
}

async function runOnce(tool, scenario, repeat, slot) {
  const directory = join(root, `${tool.id}-${scenario.id}-${repeat}`);
  const state = join(directory, "state");
  mkdirSync(state, { recursive: true });
  const repository = createRepository(directory);
  const agentCommand = join(directory, "bench-agent");
  writeFileSync(agentCommand, `#!/bin/sh\nexec env BENCH_AGENT_SECONDS=${agentSeconds} "${process.execPath}" "${join(here, "agent.mjs")}" "${state}" "${scenario.id}" -- "$@"\n`);
  chmodSync(agentCommand, 0o755);
  const context = { directory, repository, scenario, agentCommand, slot, git };
  const startCommit = git(repository, "rev-parse", "main");
  const environment = tool.prepare(context);
  const startedAt = Date.now();
  const [command, args] = tool.command(context);
  const cleanUp = () => tool.cleanUp?.(context);
  running.add(cleanUp);
  const ran = await execute(command, args, { cwd: repository, env: { ...process.env, ...environment } });
  cleanUp();
  running.delete(cleanUp);
  writeFileSync(join(directory, "output.txt"), `${ran.stdout}\n--- stderr\n${ran.stderr}`);
  const outcome = tool.outcome({ ...ran, ...context });
  const landedAt = outcome.branch === undefined ? undefined : resultTime(repository, outcome.branch);
  const calls = existsSync(join(state, "calls.jsonl"))
    ? readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.event === "start")
    : [];
  const graded = grade(repository, directory, outcome.branch, scenario);
  const complete = graded.landed === graded.expected && scenario.hopeless === undefined;
  return {
    tool: tool.id,
    scenario: scenario.id,
    repeat,
    seconds: Number(ran.seconds.toFixed(2)),
    resultSeconds: landedAt === undefined || landedAt < startedAt ? null : Number(((landedAt - startedAt) / 1_000).toFixed(2)),
    timedOut: ran.timedOut || outcome.gaveUp === true,
    agentCalls: calls.length,
    promptCharacters: calls.reduce((sum, call) => sum + call.promptCharacters, 0),
    ...graded,
    claimsSuccess: outcome.claimsSuccess,
    /** Said "done" although work is missing or the tests fail. The worst thing an orchestrator can do. */
    falseSuccess: outcome.claimsSuccess && !(complete && graded.testsPass),
    /** Reported a failure although all the work is there and passes. */
    falseAlarm: !outcome.claimsSuccess && complete && graded.testsPass,
    userBranchChanged: git(repository, "rev-parse", "main") !== startCommit,
  };
}

const queue = [];
// Interleaved, so a slow moment on this computer does not hit only one tool.
for (let repeat = 1; repeat <= Number(values.repeat); repeat += 1) {
  for (const scenario of chosenScenarios) for (const tool of chosenTools) queue.push([tool, scenario, repeat]);
}
const total = queue.length;
const results = [];
await Promise.all(Array.from({ length: Number(values.jobs) }, async (_, slot) => {
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const result = await runOnce(...next, slot);
    results.push(result);
    process.stderr.write(`[${results.length}/${total}] ${result.tool} ${result.scenario} #${result.repeat}: ${result.landed}/${result.expected} in ${result.resultSeconds} s (exit after ${result.seconds} s), ${result.agentCalls} calls${result.falseSuccess ? ", FALSE SUCCESS" : ""}${result.timedOut ? ", TIMED OUT" : ""}\n`);
  }
}));

const median = (numbers) => {
  const sorted = [...numbers].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const summary = chosenScenarios.flatMap((scenario) => chosenTools.map((tool) => {
  const runs = results.filter((result) => result.tool === tool.id && result.scenario === scenario.id);
  return {
    scenario: scenario.id,
    tool: tool.id,
    landed: runs.reduce((sum, run) => sum + run.landed, 0),
    expected: runs.reduce((sum, run) => sum + run.expected, 0),
    testsPass: runs.filter((run) => run.testsPass).length,
    falseSuccess: runs.filter((run) => run.falseSuccess).length,
    falseAlarm: runs.filter((run) => run.falseAlarm).length,
    runs: runs.length,
    medianResultSeconds: Number(median(runs.map((run) => run.resultSeconds ?? run.seconds)).toFixed(1)),
    medianExitSeconds: Number(median(runs.map((run) => run.seconds)).toFixed(1)),
    medianCalls: median(runs.map((run) => run.agentCalls)),
    medianPromptCharacters: median(runs.map((run) => run.promptCharacters)),
  };
}));

const report = {
  createdAt: new Date().toISOString(),
  machine: { platform: platform(), release: release(), processors: cpus().length, node: process.version },
  settings: { agentSeconds, parallelAgents, repeat: Number(values.repeat), jobs: Number(values.jobs) },
  tools: chosenTools.map((tool) => ({ id: tool.id, label: tool.label, version: tool.version() })),
  summary,
  results: results.sort((left, right) => `${left.scenario}${left.tool}${left.repeat}`.localeCompare(`${right.scenario}${right.tool}${right.repeat}`)),
};
if (values.out !== undefined) writeFileSync(resolve(values.out), `${JSON.stringify(report, null, 2)}\n`);
console.log("scenario | tool | packages landed | tests pass | false success | false alarm | median s to result | median s to exit | agent calls | prompt characters");
for (const row of summary) {
  console.log(`${row.scenario} | ${row.tool} | ${row.landed}/${row.expected} | ${row.testsPass}/${row.runs} | ${row.falseSuccess} | ${row.falseAlarm} | ${row.medianResultSeconds} | ${row.medianExitSeconds} | ${row.medianCalls} | ${row.medianPromptCharacters}`);
}
if (values.keep) console.log(`Kept every run in ${root}`);
else rmSync(root, { recursive: true, force: true, maxRetries: 3 });
