import type { LocalAgent, LocalMemory, LocalRunVerdict, LocalSavedRun } from "@sisyphus/ui/contracts";
import type { ConnectionStatus } from "../connections/detection.js";
import type { LocalRunResult } from "../local-run.js";
import { isActive, type SavedRun } from "../memory/run-store.js";

const print = (text: string): void => { process.stdout.write(text); };

export function showConnections(found: readonly ConnectionStatus[], json: boolean): void {
  if (json) {
    const agents = found.map(({ connection, executable, version }): LocalAgent => ({
      id: connection.id,
      label: connection.label,
      installed: executable !== undefined,
      version: version ?? null,
      homepage: connection.homepage ?? null,
    }));
    print(`${JSON.stringify({ agents })}\n`);
    return;
  }
  const width = Math.max(...found.map(({ connection }) => connection.id.length));
  for (const { connection, executable, version } of found) {
    const state = executable === undefined
      ? `not installed (${connection.command})${connection.homepage === undefined ? "" : `  ${connection.homepage}`}`
      : `installed ${version ?? "(version unknown)"}  ${executable}`;
    print(`${connection.id.padEnd(width)}  ${connection.label.padEnd(20)}  ${state}\n`);
  }
}

export function showRuns(saved: readonly SavedRun[], json: boolean): void {
  const runs = saved.map((run): LocalSavedRun => ({
    id: run.id,
    request: run.state.operation.requestSummary,
    repository: run.settings.repository,
    savedAt: run.savedAt,
    finished: run.state.merged?.agentIds.length ?? 0,
    total: run.state.plan.requirements.length,
    active: isActive(run),
  }));
  if (json) {
    print(`${JSON.stringify({ runs })}\n`);
    return;
  }
  if (runs.length === 0) print("No run is waiting to be continued.\n");
  for (const run of runs) {
    print(`${run.id}  ${run.finished} of ${run.total} finished${run.active ? ", still working" : ""}  ${new Date(run.savedAt).toLocaleString()}\n  ${run.request}\n  ${run.repository}\n`);
  }
}

export function showMemory(memory: LocalMemory, json: boolean): void {
  if (json) {
    print(`${JSON.stringify(memory)}\n`);
    return;
  }
  const list = (title: string, items: readonly string[]): void => {
    if (items.length > 0) print(`${title}\n${items.map((item) => `  - ${item}\n`).join("")}\n`);
  };
  print(`${memory.repository}\n\n`);
  list("Checks of the last passed run:", [...memory.checks.setup.map((command) => `${command} (setup)`), ...memory.checks.verify]);
  if (memory.checks.verify.length === 0) list("The project's own test command, for --verify auto:", memory.detected?.verify ?? []);
  list("Notes:", memory.notes);
  list("What went wrong before:", memory.problems);
  list(
    "Tries of each agent, from every project:",
    memory.agents.map(({ kind, model, passed, failed }) => `${kind}: ${model} passed ${passed} of ${passed + failed}`),
  );
  if (memory.checks.verify.length + memory.notes.length + memory.problems.length + memory.agents.length === 0) print("Nothing was learned yet.\n");
}

export const verdicts: Readonly<Record<LocalRunVerdict, string>> = {
  passed: "Passed",
  "not-tested": "Reviewed, not tested",
  "needs-attention": "Needs attention",
  stopped: "Stopped",
};

export function report(result: LocalRunResult, seconds: number, verdict: LocalRunVerdict): void {
  const { operation } = result;
  print("\n");
  for (const requirement of operation.requirements) {
    print(`  ${requirement.status.padEnd(12)} ${requirement.id}  ${requirement.title}\n`);
  }
  if (!result.passed) {
    const problems = operation.evidence.filter((item) => item.outcome !== "passed").slice(-3);
    for (const problem of problems) print(`\n  ${problem.check}: ${problem.detail}\n`);
  }
  const used = [
    `${seconds.toFixed(0)} s`,
    ...(result.tokens > 0 ? [`${result.tokens.toLocaleString()} tokens reported`] : []),
    ...(result.dollars !== undefined && result.dollars > 0 ? [`$${result.dollars.toFixed(2)}`] : []),
  ];
  print(`\n${verdicts[verdict]} after ${used.join(", ")}.\n`);
  if (result.result?.kind === "branch") {
    if (result.result.leftOut !== undefined) {
      print(`The finished part passes every check. It leaves out ${result.result.leftOut.join(", ")}.\n`);
    }
    print(`The result is on branch ${result.result.branch}. Look at it with: git diff ...${result.result.branch}\n`);
  }
  if (result.resumable) print(`Continue from the finished work with: sisyphus resume ${operation.id}\n`);
}
