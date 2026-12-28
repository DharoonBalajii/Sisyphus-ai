import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parallelAgents, startingFiles, verifyCommand } from "../scenarios.mjs";

/** Set BERNSTEIN_COMMAND to the executable of a separate installation, for example in a virtual environment. */
const executable = process.env.BERNSTEIN_COMMAND ?? "bernstein";
const waitSeconds = 1_200;
const branch = "work";
/** Each parallel run has its own server. Set BERNSTEIN_PORT when these ports are taken. */
const portOf = (slot) => Number(process.env.BERNSTEIN_PORT ?? 8_160) + slot;

export const bernstein = {
  id: "bernstein",
  label: "Bernstein",
  version() {
    try {
      return execFileSync(executable, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").at(-1);
    } catch {
      return undefined;
    }
  },
  prepare({ directory, repository, scenario, agentCommand, git }) {
    // Its generic adapter starts a command with this exact name.
    const bin = join(directory, "bin");
    const home = join(directory, "home");
    mkdirSync(bin);
    mkdirSync(home);
    symlinkSync(agentCommand, join(bin, "generic-cli"));
    writeFileSync(join(repository, "bernstein.yaml"), [
      `goal: ${JSON.stringify(scenario.title)}`,
      "cli: generic",
      "model: bench-model",
      "internal_llm_provider: none",
      "evolution_enabled: false",
      `max_agents: ${process.env.BERNSTEIN_MAX_AGENTS ?? parallelAgents}`,
      "quality_gates:",
      "  enabled: true",
      "  lint: false",
      "  type_check: false",
      "  tests: true",
      // Its cache does not notice repairs outside the package, and then repeats the old failure.
      "  cache_enabled: false",
      `  test_command: ${JSON.stringify(verifyCommand)}`,
      // By default its test gate only runs when a Python file changed.
      "  pipeline:",
      "    - {name: tests, required: true, condition: any_changed}",
      "",
    ].join("\n"));
    git(repository, "switch", "-qc", branch);
    git(repository, "add", "--all");
    git(repository, "commit", "-qm", "Configure Bernstein");
    // What `bernstein init` stores for automatic approval. The default opens pull requests on a remote.
    const runtime = join(repository, ".sdd", "runtime");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "run_config.json"), JSON.stringify({ approval: "auto", merge_strategy: "direct", auto_merge: true }));
    writeFileSync(join(directory, "plan.yaml"), plan(scenario));
    return {
      HOME: home,
      PATH: [bin, ...(executable.includes("/") ? [dirname(executable)] : []), process.env.PATH].join(":"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
  },
  command({ directory, slot }) {
    return [executable, [
      "run", join(directory, "plan.yaml"), "--cli", "generic", "--auto-approve", "--quiet",
      "--wait", String(waitSeconds), "--port", String(portOf(slot)),
    ]];
  },
  /** `bernstein stop --force` also ends whatever else listens on its default port, so this ends only its own processes. */
  cleanUp({ repository, slot }) {
    for (const name of ["watchdog", "bernstein", "spawner", "server"]) {
      try {
        const pid = Number(/^\d+/u.exec(readFileSync(join(repository, ".sdd", "runtime", `${name}.pid`), "utf8").trim())?.[0]);
        const running = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
        if (running.includes("bernstein") && running.includes(`--port ${portOf(slot)}`)) process.kill(pid);
      } catch {
        // It has ended already.
      }
    }
  },
  outcome({ exitCode, seconds, timedOut }) {
    // It also exits with 0 when its own waiting time runs out. That is not a claim of success.
    const gaveUp = seconds >= waitSeconds;
    return { branch, gaveUp, claimsSuccess: exitCode === 0 && !timedOut && !gaveUp };
  },
};

/** How it recognizes finished work. The file of a new module proves something, an old file does not. */
function signal(task) {
  return startingFiles[task.file] === undefined
    ? { type: "path_exists", value: task.file }
    : { type: "file_contains", value: `${task.testFile} :: ${task.testName}` };
}

/** Its plan has dependencies between stages, so work with dependencies gets one stage per package. */
function plan(scenario) {
  const step = (task) => [
    `      - title: ${JSON.stringify(`${task.title} [bench:${task.id}]`)}`,
    `        description: ${JSON.stringify(`${task.title}. The test in ${task.testFile} passes.`)}`,
    `        role: ${task.role}`,
    `        files: ${JSON.stringify([task.file, task.testFile, ...(task.shared === undefined ? [] : [task.shared.file]), ...Object.keys(task.extra?.() ?? {})])}`,
    `        completion_signals: [${JSON.stringify(signal(task))}]`,
  ];
  const layered = scenario.tasks.some((task) => task.dependsOn.length > 0);
  const stages = layered
    ? scenario.tasks.map((task) => [
        `  - name: ${task.id}`,
        ...(task.dependsOn.length === 0 ? [] : [`    depends_on: ${JSON.stringify(task.dependsOn)}`]),
        "    steps:",
        ...step(task),
      ])
    : [["  - name: all", "    steps:", ...scenario.tasks.flatMap(step)]];
  return [`name: ${JSON.stringify(scenario.id)}`, `description: ${JSON.stringify(scenario.title)}`, "stages:", ...stages.flat(), ""].join("\n");
}
