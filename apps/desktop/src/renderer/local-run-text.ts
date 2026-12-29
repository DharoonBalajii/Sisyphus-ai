import type { EarlierRun, LocalRunState } from "../local-run-view.js";

export function splitCommands(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

export function duration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

export function verdictLabel(verdict: EarlierRun["verdict"]): string {
  switch (verdict) {
    case "passed": return "Passed";
    case "not-tested": return "Reviewed, not tested";
    case "needs-attention": return "Needs attention";
    case "stopped": return "Stopped";
    case "failed": return "Could not run";
  }
}

export function runHeadline(run: LocalRunState): string {
  if (run.status === "stopping") return "Stopping";
  if (run.plan !== null) return "Waiting for your answer";
  if (run.status === "running") return run.operation === null || run.operation.requirements.length === 0 ? "Planning" : "Working";
  return verdictLabel(run.result?.verdict ?? "failed");
}

export function verdictTone(run: LocalRunState): "active" | "good" | "warning" | "danger" {
  if (run.status !== "finished") return "active";
  if (run.result === null) return "danger";
  return run.result.verdict === "passed" ? "good" : "warning";
}

export function requirementLabel(status: NonNullable<LocalRunState["operation"]>["requirements"][number]["status"]): string {
  switch (status) {
    case "planned": return "Waiting";
    case "in-progress": return "Working";
    case "passed": return "Done";
    case "failed": return "Failed";
    case "blocked": return "Blocked";
  }
}

export function money(dollars: number): string {
  return dollars > 0 && dollars < 0.01 ? "less than $0.01" : `$${dollars.toFixed(2)}`;
}

/** Double quotes work in sh, PowerShell and cmd. Windows paths cannot contain one, and other names get escaped. */
export function reviewCommand(project: string, branch: string): string {
  return `git -C "${project.replaceAll(/(["$`])/gu, "\\$1")}" diff ...${branch}`;
}
