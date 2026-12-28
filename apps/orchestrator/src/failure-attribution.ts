import type { ExecutionResult } from "./execution.js";

export interface Suspect {
  readonly agentId: string;
  readonly requirementId: string;
  readonly filesChanged: readonly string[];
}

export interface Attribution {
  readonly agentId: string;
  readonly requirementId: string;
  readonly confidence: number;
}

/** Below this, a failure is still sent back for repair but never counts against a skill. */
export const penaltyConfidence = 0.7;

/** One full path. Below that, a file name could belong to anybody. */
const namedFile = 3;

/**
 * Finds whose work a failed check points at by looking for changed files in its output.
 * The best match comes first. The others follow only when the output names one of their
 * files in full, so independent failures can be repaired at the same time.
 *
 * Suspects are listed in merge order; without any evidence the last one is asked to look,
 * at a confidence too low to blame it.
 */
export function attributeExecutionFailures(
  result: ExecutionResult,
  suspects: readonly Suspect[],
): readonly Attribution[] {
  const last = suspects.at(-1);
  if (last === undefined) return [];
  if (suspects.length === 1) return [{ agentId: last.agentId, requirementId: last.requirementId, confidence: 0.9 }];
  const output = result.checks
    .filter((check) => check.status === "failed")
    .map((check) => `${check.stdout}\n${check.stderr}`)
    .join("\n")
    .replaceAll("\\", "/")
    .split("\n")
    // Many test runners also list what passed. That is no evidence against anybody, and
    // neither is a file that the check command itself names.
    .filter((line) => !passedLine.test(line) && !echoedCommand.test(line))
    .join("\n");
  const scores = suspects.map((suspect) => ({
    suspect,
    score: suspect.filesChanged.reduce((total, path) => total + mentions(output, path), 0),
  }));
  const total = scores.reduce((sum, { score }) => sum + score, 0);
  if (total === 0) return [{ agentId: last.agentId, requirementId: last.requirementId, confidence: 0.3 }];
  return scores
    .toSorted((left, right) => right.score - left.score)
    .filter(({ score }, index) => index === 0 || score >= namedFile)
    .map(({ suspect, score }) => ({
      agentId: suspect.agentId,
      requirementId: suspect.requirementId,
      confidence: Math.round((0.5 + 0.45 * (score / total)) * 100) / 100,
    }));
}

export function attributeExecutionFailure(
  result: ExecutionResult,
  suspects: readonly Suspect[],
): Attribution | undefined {
  return attributeExecutionFailures(result, suspects)[0];
}

// Sisyphus, pnpm and Yarn print a command after "$ ", npm and pnpm after "> ".
const echoedCommand = /^[$>] /u;

// Colour codes may come before the mark.
const passedLine = /^(?:\s|\u001b\[[0-9;]*m)*(?:[✓✔√]|PASS(?:ED)?\b|ok\s+\d+\b)|\sPASSED\b/u;

function mentions(output: string, path: string): number {
  if (occurs(output, path)) return namedFile;
  const name = path.slice(path.lastIndexOf("/") + 1);
  // Names such as index.ts exist everywhere, so they prove nothing on their own.
  return /^(?:index|main|app|package|readme)\./iu.test(name) || !occurs(output, name) ? 0 : 1;
}

function occurs(output: string, name: string): boolean {
  for (let index = output.indexOf(name); index >= 0; index = output.indexOf(name, index + 1)) {
    const before = output[index - 1] ?? " ";
    const after = output[index + name.length] ?? " ";
    if (!/[\w-]/u.test(before) && !/[\w-]/u.test(after)) return true;
  }
  return false;
}

/** The part of the output an agent needs to fix the failure: the end of each failed check. */
export function failureTrace(result: ExecutionResult): string {
  return result.checks
    .filter((check) => check.status === "failed")
    .map((check) => {
      const output = [check.stdout, check.stderr].map((text) => text.trim()).filter(Boolean).join("\n");
      return `Check "${check.name}" failed with exit code ${check.exitCode ?? "none"}.\n${output.slice(-2_400)}`;
    })
    .join("\n\n")
    .slice(0, 5_000);
}
