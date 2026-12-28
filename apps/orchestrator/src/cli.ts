#!/usr/bin/env node
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { LocalAgent, LocalRunMessage, LocalRunVerdict } from "@sisyphus/ui/contracts";
import { parseAgentSettings } from "./config.js";
import { availableConnections } from "./connections/definitions.js";
import { detectConnections, type ConnectionStatus } from "./connections/detection.js";
import { runLocally, type LocalRunOptions, type LocalRunResult } from "./local-run.js";

const usage = `Sisyphus runs a team of coding agents on a repository on this machine.

  sisyphus connections [--json]     Show which coding agents are installed
  sisyphus run [options] "request"  Plan the request, build it, review it, test it
                                    and add the result as a new branch

Options for run:
  --repo PATH         The Git repository to change (default: this folder)
  --base REF          The commit or branch to start from (default: the current one)
  --agent ID[,ID]     Agents to use, best first (default: every one that is installed)
  --verify COMMAND    A command that must succeed, such as "npm test" (repeatable)
  --setup COMMAND     A command to run before the checks, such as "npm ci" (repeatable)
  --plan FILE         Use this plan (JSON) instead of asking an agent for one
  --request-file FILE Read the request from a file
  --max-parallel N    Agents working at the same time, 1 to 12 (default: 4)
  --max-tokens N      Start no further agent once this many tokens are used
  --no-skills         Do not give the agents any skill instructions
  --json              Print one JSON object with the result
  --events            Print one JSON object per line while it works, for an app that shows it
  --stop-with-input   Stop when standard input closes, for an app that starts this command

Your working tree and your current branch are never changed. The exit code is 0 only when
the result passed its review and every --verify command.
Models, roles, extra arguments and your own agents are set with the SISYPHUS_AGENT_*
variables in .env.example.
`;

class UsageError extends Error {}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "connections") return showConnections(rest);
  if (command === "run") return run(rest);
  process.stdout.write(usage);
  return command === undefined || command === "help" || command === "--help" ? 0 : 2;
}

async function detect(): Promise<readonly ConnectionStatus[]> {
  return detectConnections(availableConnections(agentSettings(process.env).custom), process.env);
}

async function showConnections(argv: readonly string[]): Promise<number> {
  const { values } = readArguments(() => parseArgs({ args: [...argv], options: { json: { type: "boolean" } } }));
  const found = await detect();
  if (values.json === true) {
    const agents = found.map(({ connection, executable, version }): LocalAgent => ({
      id: connection.id,
      label: connection.label,
      installed: executable !== undefined,
      version: version ?? null,
      homepage: connection.homepage ?? null,
    }));
    process.stdout.write(`${JSON.stringify({ agents })}\n`);
    return 0;
  }
  const width = Math.max(...found.map(({ connection }) => connection.id.length));
  for (const { connection, executable, version } of found) {
    const state = executable === undefined
      ? `not installed (${connection.command})${connection.homepage === undefined ? "" : `  ${connection.homepage}`}`
      : `installed ${version ?? "(version unknown)"}  ${executable}`;
    process.stdout.write(`${connection.id.padEnd(width)}  ${connection.label.padEnd(20)}  ${state}\n`);
  }
  return 0;
}

async function run(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseRunArguments(argv);
  // pnpm and npm change into the package folder. Paths still mean what they meant to the user.
  const from = process.env.INIT_CWD ?? process.cwd();
  const request = values["request-file"] === undefined
    ? positionals.join(" ").trim()
    : (await readFile(resolve(from, values["request-file"]), "utf8")).trim();
  if (request.length < 3) throw new UsageError("Say what should be built, for example: sisyphus run \"Add a health check\"");
  if (request.length > 20_000) throw new UsageError("The request is longer than 20,000 characters.");
  const agents = values.agent?.flatMap((value) => value.split(",")).map((id) => id.trim()).filter(Boolean) ??
    (await installedAgents());
  const settings = agentSettings({ ...process.env, SISYPHUS_AGENT_CONNECTIONS: agents.join(",") });
  if (settings.agents === undefined) throw new UsageError("Name at least one agent with --agent.");

  const json = values.json === true;
  const events = values.events === true;
  if (json && events) throw new UsageError("Use either --json or --events.");
  const verify = values.verify ?? [];
  const note = (text: string): void => { if (!json && !events) process.stdout.write(`${text}\n`); };
  if (events) emit({ type: "started", agents: settings.agents.connections.map((connection) => connection.label) });
  note(`Agents: ${settings.agents.connections.map((connection) => connection.label).join(", ")}`);
  if (verify.length === 0) note("No --verify command was given, so the result will be reviewed but not tested.");

  const stop = new AbortController();
  const onSignal = (): void => stop.abort(new Error("Stopped by the operator."));
  // One Ctrl+C can arrive twice, from the terminal and from pnpm. After a "once" handler the
  // second one would end Sisyphus before it has stopped its agents.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
  const options: LocalRunOptions = {
    request,
    repository: resolve(from, values.repo ?? "."),
    baseRef: values.base,
    agents: settings.agents,
    ...(values.plan === undefined ? {} : { plan: await readPlan(resolve(from, values.plan)) }),
    setup: values.setup ?? [],
    verify,
    maxAgents: 12,
    maxParallelAgents: wholeNumber(values["max-parallel"], "--max-parallel", 1, 12) ?? 4,
    maxTokens: wholeNumber(values["max-tokens"], "--max-tokens", 1_000, Number.MAX_SAFE_INTEGER),
    skillRegistry: values["no-skills"] === true ? undefined : await skillRegistry(),
    maxSkillsPerAgent: 3,
    signal: stop.signal,
    onLeftover: (directory) => process.stderr.write(`The temporary folder ${directory} could not be removed completely.\n`),
    onEvent: (event, operation) => {
      if (events) emit({ type: "progress", event, operation });
      else note(`${new Date(event.occurredAt).toLocaleTimeString()}  ${event.summary}`);
    },
  };
  // Windows has no signal that lets a program clean up, and an app that crashes sends none. Both close this pipe.
  const input = values["stop-with-input"] === true ? process.stdin : undefined;
  for (const end of ["end", "error"] as const) input?.once(end, onSignal);
  input?.resume();
  const startedAt = Date.now();
  // An open input would keep this process alive after its work is done.
  const result = await runLocally(options).finally(() => input?.destroy());
  const seconds = (Date.now() - startedAt) / 1_000;
  const verdict: LocalRunVerdict = stop.signal.aborted
    ? "stopped"
    : result.passed ? verify.length > 0 ? "passed" : "not-tested" : "needs-attention";
  if (events) {
    emit({
      type: "finished",
      verdict,
      seconds,
      tokens: result.tokens,
      branch: result.result?.kind === "branch" ? result.result.branch : null,
      leftOut: result.result?.kind === "branch" ? [...(result.result.leftOut ?? [])] : [],
      operation: result.operation,
    });
  } else if (json) process.stdout.write(`${JSON.stringify({ ...result, seconds, stopped: stop.signal.aborted })}\n`);
  else report(result, seconds, verdict);
  return result.passed ? 0 : 1;
}

function agentSettings(environment: NodeJS.ProcessEnv): ReturnType<typeof parseAgentSettings> {
  try {
    return parseAgentSettings(environment);
  } catch (error: unknown) {
    throw new UsageError(error instanceof Error ? error.message : "The agent settings could not be read.");
  }
}

function parseRunArguments(argv: readonly string[]) {
  return readArguments(() => parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      base: { type: "string" },
      agent: { type: "string", multiple: true },
      verify: { type: "string", multiple: true },
      setup: { type: "string", multiple: true },
      plan: { type: "string" },
      "request-file": { type: "string" },
      "max-parallel": { type: "string" },
      "max-tokens": { type: "string" },
      "no-skills": { type: "boolean" },
      json: { type: "boolean" },
      events: { type: "boolean" },
      "stop-with-input": { type: "boolean" },
    },
  }));
}

function readArguments<Parsed>(parse: () => Parsed): Parsed {
  try {
    return parse();
  } catch (error: unknown) {
    throw new UsageError(error instanceof Error ? error.message : "The options could not be read.");
  }
}

function emit(message: LocalRunMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const verdicts: Readonly<Record<LocalRunVerdict, string>> = {
  passed: "Passed",
  "not-tested": "Reviewed, not tested",
  "needs-attention": "Needs attention",
  stopped: "Stopped",
};

function report(result: LocalRunResult, seconds: number, verdict: LocalRunVerdict): void {
  const { operation } = result;
  process.stdout.write("\n");
  for (const requirement of operation.requirements) {
    process.stdout.write(`  ${requirement.status.padEnd(12)} ${requirement.id}  ${requirement.title}\n`);
  }
  if (!result.passed) {
    const problems = operation.evidence.filter((item) => item.outcome !== "passed").slice(-3);
    for (const problem of problems) process.stdout.write(`\n  ${problem.check}: ${problem.detail}\n`);
  }
  process.stdout.write(`\n${verdicts[verdict]} after ${seconds.toFixed(0)} s${result.tokens > 0 ? `, ${result.tokens.toLocaleString()} tokens reported` : ""}.\n`);
  if (result.result?.kind === "branch") {
    if (result.result.leftOut !== undefined) {
      process.stdout.write(`The finished part passes every check. It leaves out ${result.result.leftOut.join(", ")}.\n`);
    }
    process.stdout.write(`The result is on branch ${result.result.branch}. Look at it with: git diff ...${result.result.branch}\n`);
  }
}

async function installedAgents(): Promise<readonly string[]> {
  const installed = (await detect()).filter((status) => status.executable !== undefined);
  if (installed.length === 0) {
    throw new UsageError("No coding agent was found. Run \"sisyphus connections\" to see which ones Sisyphus can use.");
  }
  return installed.map((status) => status.connection.id);
}

async function readPlan(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error: unknown) {
    throw new UsageError(`The plan ${file} could not be read: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

/** The skill library ships with the source tree. A copied build works without it. */
async function skillRegistry(): Promise<string | undefined> {
  const root = process.env.SISYPHUS_SKILL_REGISTRY_ROOT ?? fileURLToPath(new URL("../../../skills", import.meta.url));
  return access(root).then(() => root, () => undefined);
}

function wholeNumber(value: string | undefined, name: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new UsageError(`${name} must be a whole number from ${minimum}${maximum === Number.MAX_SAFE_INTEGER ? "" : ` to ${maximum}`}.`);
  }
  return number;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error: unknown) {
  const message = error instanceof Error && error.message !== "" ? error.message : "It stopped for an unknown reason.";
  const options = process.argv.slice(2, process.argv.includes("--") ? process.argv.indexOf("--") : undefined);
  if (options.includes("--events")) emit({ type: "failed", message });
  process.stderr.write(`sisyphus: ${message}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
