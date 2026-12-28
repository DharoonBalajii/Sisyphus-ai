/**
 * The stand-in coding agent. It costs nothing and always behaves the same, so a difference
 * between two runs comes from the orchestrator. It finds its packages by the [bench:ID]
 * marks in the prompt, works on each for a fixed time, and edits files in the folder it was started in.
 *
 * Usage: node agent.mjs STATE_DIRECTORY SCENARIO -- [whatever the orchestrator passes]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scenarios } from "./scenarios.mjs";

const [state, scenarioId, , ...args] = process.argv.slice(2);
if (args.length === 1 && ["--version", "-v"].includes(args[0])) {
  console.log("bench-agent 1.0.0");
  process.exit(0);
}
const scenario = scenarios.find((candidate) => candidate.id === scenarioId);
const mark = /\[bench:(T\d+)\]/;
const argumentText = args.join("\n");
const prompt = mark.test(argumentText) ? argumentText : `${argumentText}\n${readFileSync(0, "utf8")}`;
// Bernstein gives one agent all open packages of a role, and asks it to report each one with a command that
// names the package. Without such commands, the prompt is about one package, and it may mention others.
const reports = [...prompt.matchAll(/^\s*bernstein task complete ([0-9a-f]{6,}) .*$/gmu)].map(([line, taskId]) => ({ taskId, id: mark.exec(line)?.[1] }));
const ids = reports.length > 0 ? [...new Set(reports.map(({ id }) => id))] : [mark.exec(prompt)?.[1]];
const tasks = ids.map((id) => scenario.tasks.find((candidate) => candidate.id === id));

/** Creating a file that must not exist yet is atomic, so parallel agents never share a number. */
function take(name) {
  for (let number = 1; ; number += 1) {
    try {
      closeSync(openSync(join(state, `${name}.${number}`), "wx"));
      return number;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

function log(entry) {
  appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
}

function fail(reason, message) {
  log({ event: "fail", ids, reason });
  console.error(message);
  process.exit(1);
}

const read = (path) => {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
};
const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

async function work(task) {
  const attempt = take(`attempt-${task.id}`);
  writeFileSync(join(state, `prompt-${task.id}-${attempt}.txt`), prompt);
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.BENCH_AGENT_SECONDS) * 1_000));
  const behavior = task.attempts[Math.min(attempt, task.attempts.length) - 1];
  if (behavior === "crash") fail("crash", "TypeError: Cannot read properties of undefined (reading 'content')\n    at Agent.step");

  // "Told" means a retry whose prompt names the test that failed. That name appears only in the output of
  // the checks, never in the work package. "It failed" alone helps nobody.
  const told = attempt > 1 && prompt.includes(task.testName);
  const buggy = behavior === "bug" || (behavior === "bug-until-told" && !told);
  const code = task.code(read);
  write(task.file, buggy ? code.replace(/=> /, "=> undefined && ") : code);
  write(task.testFile, task.test);
  for (const [path, content] of Object.entries(task.extra?.() ?? {})) write(path, content);
  if (task.shared !== undefined) {
    const lines = (read(task.shared.file) ?? "").split("\n").filter((line) => line !== "" && !/^(?:<{7}|={7}|>{7}|\|{7})/.test(line));
    write(task.shared.file, `${[...new Set([...lines, task.shared.line])].join("\n")}\n`);
  }
  if (attempt > 1) repairOthers();
  log({ event: "work", id: task.id, attempt, outcome: buggy ? "buggy" : "done" });
}

/** A real agent also repairs a file outside its package when the output of the checks points at it. */
function repairOthers() {
  for (const other of scenario.tasks) {
    if (ids.includes(other.id) || other.attempts.at(-1) === "bug" || read(other.file) === undefined) continue;
    const isNamed = prompt.split("\n").some((line) =>
      /file:\/\/|^\s*(?:✖|test at|at ) /u.test(line) && (line.includes(other.file) || line.includes(other.testFile)));
    const code = other.code(read);
    if (!isNamed || read(other.file) === code) continue;
    write(other.file, code);
    log({ event: "repair", id: other.id, by: ids });
  }
}

// Logged first, because an orchestrator may end the agent at any moment.
log({ event: "start", ids, promptCharacters: prompt.length, folder: process.cwd() });
if (tasks.includes(undefined)) fail("no-package", "The prompt does not name a work package.");
if (scenario.refusedCalls !== undefined && take("provider") <= scenario.refusedCalls) {
  fail("refused", "API Error: 429 rate limit exceeded. Please try again later.");
}
for (const task of tasks) await work(task);
// Bernstein asks for one commit with everything, and then for all the reports, in one go.
if (reports.length > 0) {
  execFileSync("git", ["add", "--all"]);
  spawnSync("git", ["-c", "user.name=Agent", "-c", "user.email=agent@example.invalid", "commit", "-qm", `Work on ${ids.join(", ")}`]);
  spawnSync("sh", ["-c", reports.map(({ taskId, id }) => `bernstein task complete ${taskId} --summary "Finished ${id}"`).join("\n")], { stdio: "ignore" });
}
console.log(`Changed ${tasks.map(({ file }) => file).join(", ")} and added the tests.`);
