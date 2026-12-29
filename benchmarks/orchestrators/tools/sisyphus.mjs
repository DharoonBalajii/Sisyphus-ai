import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parallelAgents, verifyCommand } from "../scenarios.mjs";

const cli = fileURLToPath(new URL("../../../apps/orchestrator/dist/cli.js", import.meta.url));

export const sisyphus = {
  id: "sisyphus",
  label: "Sisyphus",
  version() {
    if (!existsSync(cli)) return undefined;
    try {
      return `commit ${execFileSync("git", ["-C", dirname(cli), "describe", "--always", "--dirty"], { encoding: "utf8" }).trim()}`;
    } catch {
      return "source without Git";
    }
  },
  prepare({ directory, scenario, agentCommand }) {
    const requirement = (task) => task.id.replace("T", "REQ-0");
    writeFileSync(join(directory, "plan.json"), JSON.stringify({
      specification: scenario.title,
      requirements: scenario.tasks.map((task) => ({
        id: requirement(task),
        title: `${task.title} [bench:${task.id}]`,
        acceptanceCriteria: [`The test in ${task.testFile} passes.`],
        specialistRole: task.role,
        dependsOn: task.dependsOn.map((id) => id.replace("T", "REQ-0")),
      })),
    }));
    return {
      SISYPHUS_AGENT_CUSTOM_CONNECTIONS: JSON.stringify([{ id: "bench", command: agentCommand, arguments: [], output: "text" }]),
    };
  },
  command({ directory, repository, scenario }) {
    return [process.execPath, [
      cli, "run", "--json", "--no-memory", "--repo", repository, "--agent", "bench", "--plan", join(directory, "plan.json"),
      "--verify", verifyCommand, "--max-parallel", String(parallelAgents), scenario.title,
    ]];
  },
  /** Where the result is, and whether the tool says it is good. */
  outcome({ stdout, exitCode }) {
    try {
      const result = JSON.parse(stdout.trim().split("\n").at(-1));
      return { branch: result.result?.branch, claimsSuccess: exitCode === 0 && result.passed === true };
    } catch {
      return { branch: undefined, claimsSuccess: false };
    }
  },
};
