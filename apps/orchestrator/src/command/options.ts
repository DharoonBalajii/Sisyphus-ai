import { parseArgs, type ParseArgsConfig } from "node:util";
import { isolationKinds, type IsolationKind } from "../isolation.js";

/** Something the operator typed or set is wrong. The command explains it and exits with 2. */
export class UsageError extends Error {}

export const usage = `Sisyphus runs a team of coding agents on a repository on this machine.

  sisyphus connections [--json]     Show which coding agents are installed
  sisyphus run [options] "request"  Plan the request, build it, review it, test it
                                    and add the result as a new branch
  sisyphus runs [--json]            Show runs that did not pass and can be continued
  sisyphus resume [ID] [options]    Continue a run with its plan and its finished work
                                    (default: the newest one of this repository)
  sisyphus repair NUMBER [options]  Repair a pull request on GitHub: fix its failed checks
                                    and open comments, test the result and push it there
  sisyphus memory [--json|--clear]  Show or delete what Sisyphus learned about this
                                    repository and about the agents

Options for run, resume and repair:
  --repo PATH         The Git repository to change (default: this folder)
  --agent ID[,ID]     Agents to use, best first (default: every one that is installed)
  --model ID=M[,M]    Models for one agent, cheapest first. Easy work starts with the first
                      one, and a failed attempt moves up to the next (repeatable)
  --verify COMMAND    A command that must succeed, such as "npm test" (repeatable).
                      "auto" finds the project's own test command, "none" tests nothing
                      (default: what the last passed run of this repository used)
  --setup COMMAND     A command to run before the checks, such as "npm ci" (repeatable)
  --max-parallel N    Agents working at the same time, 1 to 12 (default: 4)
  --max-tokens N      Start no further agent once this many tokens are used
  --max-cost DOLLARS  Start no further agent once the work has cost this much
  --isolation KIND    "system" keeps agents and checks inside their own folders, away from
                      your files, keys and sign-ins, and gives the checks no internet.
                      It works on macOS, and on Linux with bubblewrap (default: none)
  --no-skills         Do not give the agents any skill instructions
  --json              Print one JSON object with the result
  --events            Print one JSON object per line while it works, for an app that shows it
  --stop-with-input   Stop when standard input closes, for an app that starts this command

Options for run:
  --issue NUMBER      Resolve this GitHub issue. More words after it are added to it
  --pull-request      Push a result that passed and open a pull request for it
  --base REF          The commit or branch to start from (default: the current one)
  --plan FILE         Use this plan (JSON) instead of asking an agent for one
  --request-file FILE Read the request from a file
  --approve           Show the plan and wait for your answer (default in a terminal)
  --yes               Start without showing the plan first
  --no-memory         Learn nothing from this run and keep nothing to continue it

Options for resume:
  --force             Continue although another process seems to work on it

Options for repair:
  --no-push           Only add the result as a new branch here
  --watch             Wait for the checks to end, before and after, and repair up to 3 times
  --no-memory         As above

issue, pull-request and repair use the GitHub command line (gh) with your own sign-in.

Your working tree and your current branch are never changed. The exit code is 0 only when
the result passed its review and every --verify command.
Models, prices, roles, extra arguments and your own agents are set with the
SISYPHUS_AGENT_* variables in .env.example. What Sisyphus learns stays on this machine,
in ~/.sisyphus or the folder in SISYPHUS_HOME.
`;

const sharedOptions = {
  repo: { type: "string" },
  agent: { type: "string", multiple: true },
  model: { type: "string", multiple: true },
  verify: { type: "string", multiple: true },
  setup: { type: "string", multiple: true },
  "max-parallel": { type: "string" },
  "max-tokens": { type: "string" },
  "max-cost": { type: "string" },
  isolation: { type: "string" },
  "no-skills": { type: "boolean" },
  json: { type: "boolean" },
  events: { type: "boolean" },
  "stop-with-input": { type: "boolean" },
} as const satisfies ParseArgsConfig["options"];

export const runOptions = {
  ...sharedOptions,
  base: { type: "string" },
  plan: { type: "string" },
  "request-file": { type: "string" },
  approve: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  "no-memory": { type: "boolean" },
  issue: { type: "string" },
  "pull-request": { type: "boolean" },
} as const satisfies ParseArgsConfig["options"];

export const repairOptions = {
  ...sharedOptions,
  "no-memory": { type: "boolean" },
  "no-push": { type: "boolean" },
  watch: { type: "boolean" },
} as const satisfies ParseArgsConfig["options"];

export const resumeOptions = {
  ...sharedOptions,
  force: { type: "boolean" },
} as const satisfies ParseArgsConfig["options"];

export function readOptions<const Options extends NonNullable<ParseArgsConfig["options"]>>(
  argv: readonly string[],
  options: Options,
) {
  return asUsage(() => parseArgs({ args: [...argv], allowPositionals: true, options }));
}

export function asUsage<Value>(read: () => Value): Value {
  try {
    return read();
  } catch (error: unknown) {
    throw new UsageError(error instanceof Error ? error.message : "The options could not be read.");
  }
}

export function wholeNumber(value: string | undefined, name: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new UsageError(`${name} must be a whole number from ${minimum}${maximum === Number.MAX_SAFE_INTEGER ? "" : ` to ${maximum}`}.`);
  }
  return number;
}

/** Accepts 12, #12 and the address of the page. */
export function gitHubNumber(value: string, what: string): number {
  const number = Number(/^#?(\d{1,9})$|\/(?:issues|pull)\/(\d{1,9})(?:[/?#].*)?$/u.exec(value)?.slice(1).find((part) => part !== undefined));
  if (!Number.isInteger(number) || number < 1) throw new UsageError(`${what} needs the number from GitHub, such as 12.`);
  return number;
}

export function amount(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value.replace(/^\$/u, ""));
  if (value.trim() === "" || !Number.isFinite(number) || number <= 0) {
    throw new UsageError(`${name} must be an amount in dollars, such as 2.50.`);
  }
  return number;
}

export function readIsolation(value: string | undefined): IsolationKind | undefined {
  const kind = isolationKinds.find((candidate) => candidate === value);
  if (value !== undefined && kind === undefined) throw new UsageError(`--isolation must be ${isolationKinds.join(" or ")}.`);
  return kind;
}

export function readModels(values: readonly string[], agents: readonly string[]): Readonly<Record<string, readonly string[]>> {
  return Object.fromEntries(values.map((value) => {
    const [, id = agents.length === 1 ? agents[0] : undefined, list = ""] = /^(?:([a-z0-9-]+)=)?(.*)$/u.exec(value) ?? [];
    const models = list.split(",").map((model) => model.trim()).filter(Boolean);
    if (id === undefined || !agents.includes(id) || models.length === 0 || models.length > 5) {
      throw new UsageError(`--model ${value} could not be read. Write it like --model ${agents[0] ?? "claude-code"}=small-model,large-model with an agent that this run uses.`);
    }
    return [id, models];
  }));
}
