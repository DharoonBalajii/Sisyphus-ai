/**
 * Lets a real coding agent do small tasks through Sisyphus and grades the results with tests it has not seen.
 *
 *   node benchmarks/real-agents/run.mjs --check                 proves that the tasks are fair, without an agent
 *   node benchmarks/real-agents/run.mjs --model haiku           runs every task (this costs money)
 *
 * Options: --agent ID (claude-code), --model A[,B], --only ID[,ID], --repeat N (1), --parallel N (3),
 * --max-cost DOLLARS per task (0.30), --max-total DOLLARS for everything (2), --isolation none|system, --out FILE,
 * --alone (gives each task to one Claude Code, without Sisyphus, to compare)
 *
 * The projects stay in a temporary folder, so that a failure can be looked at. Its path is printed at the end.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { tasks } from "./tasks.mjs";

const { values } = parseArgs({
  options: {
    check: { type: "boolean" },
    agent: { type: "string", default: "claude-code" },
    model: { type: "string" },
    only: { type: "string" },
    alone: { type: "boolean", default: false },
    repeat: { type: "string", default: "1" },
    parallel: { type: "string", default: "3" },
    "max-cost": { type: "string", default: "0.30" },
    "max-total": { type: "string", default: "2" },
    isolation: { type: "string", default: "none" },
    out: { type: "string" },
  },
});
const cli = fileURLToPath(new URL("../../apps/orchestrator/dist/cli.js", import.meta.url));
const only = values.only?.split(",");
const chosen = tasks.filter(({ id }) => only === undefined || only.includes(id));
if (chosen.length === 0) throw new Error(`Choose from: ${tasks.map(({ id }) => id).join(", ")}`);
// The default model of an agent can be its most expensive one, so it is never used by accident.
if (values.check !== true && values.model === undefined) throw new Error("Name the model with --model, such as --model haiku.");
if (values.alone && (values.agent !== "claude-code" || values.model?.includes(","))) throw new Error("--alone works with claude-code and one model.");

const root = await mkdtemp(join(tmpdir(), "sisyphus-real-"));

function command(executable, args, options = {}) {
  return new Promise((done) => {
    const { input = "", ...others } = options;
    const child = execFile(executable, args, { maxBuffer: 64 * 1024 * 1024, ...others }, (_error, stdout, stderr) => {
      done({ code: child.exitCode ?? -1, stdout, stderr });
    });
    child.stdin?.on("error", () => {}).end(input);
  });
}

async function write(folder, files) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, name)), { recursive: true });
    await writeFile(join(folder, name), content);
  }
}

const node = (folder, task, args) => command(process.execPath, args, {
  // "node --test" inside of "node --test" would report to the outer one instead of running.
  // One task starts with code that is far too slow, and --check has to wait for it.
  cwd: folder, timeout: values.check === true ? 15_000 : 60_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...task.environment },
});

/** Returns what is wrong with a finished project, or undefined. */
async function grade(folder, task) {
  if (task.hidden !== undefined) {
    await write(folder, { "test/hidden.test.js": task.hidden });
    const { code, stdout } = await node(folder, task, ["--test", "--test-reporter=tap", "test/hidden.test.js"]);
    if (code === 0) return undefined;
    const failed = stdout.split("\n").filter((line) => /^\s*not ok/u.test(line)).map((line) => line.trim().replace(/^not ok \d+ - /u, ""));
    return `hidden tests: ${failed.join("; ") || "did not run"}`;
  }
  const original = await node(folder, task, ["--test", "--test-reporter=tap"]);
  if (original.code !== 0 || !/^# pass [1-9]/mu.test(original.stdout)) return "its tests do not pass";
  const missed = [];
  for (const { file, from, to } of task.mutants) {
    const source = await readFile(join(folder, file), "utf8");
    if (source !== task.files[file]) return `${file} was changed`;
    await writeFile(join(folder, file), source.replace(from, to));
    if ((await node(folder, task, ["--test"])).code === 0) missed.push(`${from} → ${to}`.replaceAll(/\s+/gu, " "));
    await writeFile(join(folder, file), source);
  }
  return missed.length === 0 ? undefined : `its tests miss ${missed.length} of ${task.mutants.length} mistakes: ${missed.join(" | ")}`;
}

async function check(task) {
  const [before, after] = [join(root, `${task.id}-before`), join(root, `${task.id}-after`)];
  await write(before, task.files);
  await write(after, { ...task.files, ...task.solution });
  const open = await grade(before, task);
  const solved = await grade(after, task);
  const visible = await node(after, task, ["--test"]);
  const problem = open === undefined ? "passes without any work" : solved ?? (visible.code === 0 ? undefined : "the solution fails the visible tests");
  process.stdout.write(`${problem === undefined ? "fair " : "WRONG"} ${task.id}${problem === undefined ? "" : `: ${problem}`}\n`);
  return problem === undefined;
}

/** An agent that was started by another Claude Code session must not take itself for a part of it. */
const outside = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^CLAUDECODE$|^CLAUDE_CODE_(?:ENTRYPOINT|SESSION|SSE_PORT)/u.test(name)));

const git = (folder, ...args) => execFileSync("git", ["-C", folder, "-c", "user.name=Benchmark", "-c", "user.email=benchmark@example.invalid", ...args], { stdio: "ignore" });

/** The same flags that Sisyphus uses, but this agent may also run the tests, because nobody else does it. */
async function runAlone(folder, task, maxCost) {
  const started = Date.now();
  const { stdout, stderr } = await command("claude", [
    "--print", "--output-format", "json", "--no-session-persistence", "--setting-sources", "user", "--strict-mcp-config",
    "--permission-mode", "acceptEdits", "--tools", "Read,Glob,Grep,Edit,Write,NotebookEdit,Bash", "--allowedTools", "Bash(npm test:*)",
    "--model", values.model, "--max-budget-usd", maxCost.toFixed(2),
  ], { cwd: folder, env: { ...outside, ...task.environment }, input: `${task.request}\n\nRun "npm test" and make sure that it passes.` });
  let answer;
  try { answer = JSON.parse(stdout); } catch { return { error: stderr.trim().slice(-300) }; }
  git(folder, "checkout", "-qb", "result");
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", "result", "--allow-empty");
  const usage = answer.usage ?? {};
  return {
    passed: answer.is_error !== true,
    dollars: answer.total_cost_usd,
    tokens: ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].reduce((sum, name) => sum + (usage[name] ?? 0), 0),
    seconds: (Date.now() - started) / 1000,
    result: { branch: "result" },
  };
}

async function runWithSisyphus(folder, task, maxCost) {
  const { stdout, stderr } = await command(process.execPath, [
    cli, "run", "--json", "--yes", "--no-memory", `--repo=${folder}`, `--agent=${values.agent}`, `--model=${values.agent}=${values.model}`,
    "--verify=npm test", `--max-cost=${maxCost.toFixed(2)}`, `--isolation=${values.isolation}`, "--", task.request,
  ], { env: { ...outside, ...task.environment } });
  // It ends with an error message instead when it cannot start.
  try { return JSON.parse(stdout.trim().split("\n").at(-1)); } catch { return { error: stderr.trim().slice(-300) }; }
}

let spent = 0;
let reserved = 0;
let released = Promise.withResolvers();

/** Sets the whole limit of a task aside, so that tasks at the same time cannot pass the total together. */
async function reserve() {
  const wanted = Number(values["max-cost"]);
  const total = Number(values["max-total"]);
  while (spent + reserved + wanted > total + 1e-9) {
    // A running task usually costs less than its limit, so there can be enough again once it ends.
    if (reserved < 1e-9) return false;
    await released.promise;
  }
  reserved += wanted;
  return true;
}

function release(dollars) {
  const wanted = Number(values["max-cost"]);
  reserved -= wanted;
  // Without a number the whole limit counts, because the work before an error was not free.
  spent += dollars ?? wanted;
  released.resolve();
  released = Promise.withResolvers();
}

async function run(task, round) {
  const maxCost = Number(values["max-cost"]);
  const about = { id: task.id, round, kind: task.kind };
  if (!(await reserve())) return { ...about, passed: false, claimed: false, failure: "not started, the total cost limit is used up" };
  const folder = join(root, `${task.id}-${round}`);
  await write(folder, task.files);
  git(folder, "init", "-q", "-b", "main");
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", "start");
  const result = await (values.alone ? runAlone : runWithSisyphus)(folder, task, maxCost);
  release(result.dollars);
  const branch = result.result?.branch;
  let wrong = result.error !== undefined ? `no result: ${result.error}` : branch === undefined ? "nothing was delivered" : undefined;
  if (branch !== undefined) {
    const delivered = `${folder}-delivered`;
    execFileSync("git", ["clone", "-q", "--branch", branch, folder, delivered], { stdio: "ignore" });
    wrong = await grade(delivered, task);
  }
  const problems = (result.operation?.evidence ?? []).filter(({ outcome }) => outcome !== "passed");
  return {
    ...about,
    passed: wrong === undefined,
    claimed: result.passed === true,
    ...(wrong === undefined ? {} : { failure: wrong }),
    ...(problems.length === 0 ? {} : { problems: problems.map(({ check: name, detail }) => `${name}: ${detail.slice(0, 300)}`) }),
    seconds: Math.round(result.seconds ?? 0),
    tokens: result.tokens ?? 0,
    dollars: Math.round((result.dollars ?? 0) * 10_000) / 10_000,
    ...(values.alone ? {} : { agents: (result.operation?.agents ?? []).map(({ role, model }) => `${role} (${model})`) }),
  };
}

const results = [];
const waiting = Array.from({ length: values.check === true ? 1 : Number(values.repeat) }, (_, index) => chosen.map((task) => ({ task, round: index + 1 }))).flat();
const workers = Math.min(8, Math.max(1, Number(values.parallel)));
await Promise.all(Array.from({ length: workers }, async () => {
  for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
    const { task, round } = next;
    if (values.check === true) {
      if (!(await check(task))) process.exitCode = 1;
      continue;
    }
    const result = await run(task, round);
    results.push(result);
    const said = result.passed === result.claimed ? "" : `  [it said ${result.claimed ? "passed" : "not passed"}]`;
    process.stdout.write(`${result.passed ? "pass" : "FAIL"} ${task.id.padEnd(20)} ${String(result.seconds ?? 0).padStart(4)} s  $${(result.dollars ?? 0).toFixed(3)}  ${result.failure ?? ""}${said}\n`);
  }
}));
if (values.check !== true) {
  const place = ({ id }) => chosen.findIndex((task) => task.id === id);
  results.sort((a, b) => place(a) - place(b) || a.round - b.round);
  const sum = (name) => results.reduce((total, result) => total + (result[name] ?? 0), 0);
  process.stdout.write(`\n${results.filter(({ passed }) => passed).length} of ${results.length} passed, $${sum("dollars").toFixed(2)}, ${sum("tokens").toLocaleString("en-US")} tokens\n`);
  if (values.out !== undefined) {
    const summary = {
      date: new Date().toISOString().slice(0, 10), with: values.alone ? "the agent alone" : "Sisyphus",
      agent: values.agent, model: values.model, ...(values.alone ? {} : { isolation: values.isolation }), results,
    };
    await writeFile(resolve(values.out), `${JSON.stringify(summary, null, 2)}\n`);
  }
}
process.stdout.write(`The projects are in ${root}\n`);
