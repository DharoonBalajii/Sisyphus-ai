#!/usr/bin/env node
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LocalRunMessage, LocalRunVerdict, WorkforcePlan } from "@sisyphus/ui/contracts";
import { approveInTerminal, approveThroughApp, LineReader, PlanDeclinedError } from "./command/approval.js";
import {
  amount, asUsage, gitHubNumber, readIsolation, readModels, readOptions, repairOptions, resumeOptions, runOptions, usage, UsageError, wholeNumber,
} from "./command/options.js";
import { report, showConnections, showMemory, showRuns } from "./command/show.js";
import { GitHub } from "./github/client.js";
import { planPullRequest, pushBranch } from "./github/publishing.js";
import { findRepairWork, keyOf } from "./github/repair.js";
import { describeResult, requestFromIssue } from "./github/requests.js";
import { assertCostIsKnown, parseAgentSettings } from "./config.js";
import { availableConnections } from "./connections/definitions.js";
import { detectConnections, type ConnectionStatus } from "./connections/detection.js";
import { runLocally, type LocalRunOptions, type LocalRunResult } from "./local-run.js";
import { detectChecks, type ProjectChecks } from "./memory/detect-checks.js";
import { ProjectMemory } from "./memory/project-memory.js";
import { ResultLog } from "./memory/result-log.js";
import { isActive, RunStore, type GitHubGoal, type SavedRun } from "./memory/run-store.js";
import { projectKey, repositoryRoot, stateFolder } from "./memory/state-folder.js";

const maximumAgents = 12;
// pnpm and npm change into the package folder. Paths still mean what they meant to the user.
const from = process.env.INIT_CWD ?? process.cwd();

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "connections":
      showConnections(await detect(), readOptions(rest, { json: { type: "boolean" } }).values.json === true);
      return 0;
    case "run":
      return run(rest);
    case "runs":
      showRuns(await new RunStore(stateFolder(process.env)).list(), readOptions(rest, { json: { type: "boolean" } }).values.json === true);
      return 0;
    case "resume":
      return resume(rest);
    case "repair":
      return repair(rest);
    case "memory":
      return memory(rest);
    default:
      process.stdout.write(usage);
      return command === undefined || command === "help" || command === "--help" ? 0 : 2;
  }
}

async function detect(): Promise<readonly ConnectionStatus[]> {
  return detectConnections(availableConnections(agentSettings(process.env).custom), process.env);
}

async function memory(argv: readonly string[]): Promise<number> {
  const { values } = readOptions(argv, { repo: { type: "string" }, json: { type: "boolean" }, clear: { type: "boolean" } });
  const repository = resolve(from, values.repo ?? ".");
  const folder = stateFolder(process.env);
  const project = await ProjectMemory.open(folder, repository);
  if (values.clear === true) {
    await project.forget();
    if (values.json !== true) process.stdout.write(`Deleted what was learned about ${repository}.\n`);
  }
  const { setup, verify, notes, problems } = project.current;
  if (values.clear === true && values.json !== true) return 0;
  const detected = await detectChecks(await repositoryRoot(repository));
  showMemory({
    repository,
    checks: { setup, verify },
    detected: detected === undefined ? null : { setup: [...detected.setup], verify: [...detected.verify] },
    notes: notes.map(({ text }) => text),
    problems: problems.map(({ text }) => text),
    agents: [...new ResultLog(folder).summary()],
  }, values.json === true);
  return 0;
}

async function run(argv: readonly string[]): Promise<number> {
  const { values, positionals } = readOptions(argv, runOptions);
  const repository = resolve(from, values.repo ?? ".");
  const words = values["request-file"] === undefined
    ? positionals.join(" ").trim()
    : (await readFile(resolve(from, values["request-file"]), "utf8")).trim();
  const number = values.issue === undefined ? undefined : gitHubNumber(values.issue, "--issue");
  const github = number === undefined && values["pull-request"] !== true ? undefined : await GitHub.open(repository, process.env);
  const issue = number === undefined ? undefined : await github?.issue(number);
  const { request, leftOut } = issue === undefined ? { request: words, leftOut: 0 } : requestFromIssue(issue, words);
  if (request.length < 3) throw new UsageError("Say what should be built, for example: sisyphus run \"Add a health check\"");
  if (request.length > 20_000) throw new UsageError("The request is longer than 20,000 characters.");
  if (values.approve === true && values.yes === true) throw new UsageError("Use either --approve or --yes.");
  const isTerminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const approve = values.approve ?? (isTerminal && values.yes !== true && values.plan === undefined && values.json !== true && values.events !== true);
  if (approve && values.events !== true && !isTerminal) {
    throw new UsageError("--approve needs a terminal to ask in, or --events for an app that answers.");
  }
  if (issue !== undefined && !issue.trusted && !approve && values.yes !== true) {
    throw new UsageError(`${issue.author}, who wrote issue #${issue.number}, cannot push to ${github?.name}. Read ${issue.url} first. Then add --yes, or --approve to see the plan before any agent changes a file.`);
  }
  const goal: GitHubGoal | undefined = github === undefined || values["pull-request"] !== true
    ? undefined
    : {
        kind: "open",
        ...(await planPullRequest({ github, repository, baseRef: values.base })),
        ...(issue === undefined ? {} : { issue: issue.number }),
      };
  const { code } = await work({
    values,
    request,
    notes: [
      ...(issue === undefined ? [] : [`Issue #${issue.number} from ${issue.author}: ${issue.title}${issue.open ? "" : " (closed)"}`]),
      ...(leftOut > 0 ? [`Left out ${leftOut} comments from people or bots who cannot push to ${github?.name}.`] : []),
    ],
    github,
    goal,
    repository,
    baseRef: values.base,
    plan: values.plan === undefined ? undefined : await readPlanFile(resolve(from, values.plan)),
    folder: values["no-memory"] === true ? undefined : stateFolder(process.env),
    approve,
  });
  return code;
}

async function repair(argv: readonly string[]): Promise<number> {
  const { values, positionals } = readOptions(argv, repairOptions);
  const [first, ...words] = positionals;
  if (first === undefined) throw new UsageError("Say which pull request to repair, for example: sisyphus repair 12");
  const number = gitHubNumber(first, "sisyphus repair");
  const quiet = values.json === true || values.events === true;
  if (values.watch === true && (quiet || values["no-push"] === true)) {
    throw new UsageError("--watch cannot be combined with --json, --events or --no-push.");
  }
  const repository = resolve(from, values.repo ?? ".");
  const github = await GitHub.open(repository, process.env);
  const handled = new Set<string>();
  let budget = amount(values["max-cost"], "--max-cost");
  for (let round = 1; ; round += 1) {
    if (values.watch === true) process.stdout.write("Waiting for the checks on GitHub.\n");
    const found = await findRepairWork({
      github, repository, number, handled,
      extra: words.join(" "),
      wait: values.watch === true,
      signal: new AbortController().signal,
    });
    if ("nothing" in found) {
      if (quiet) throw new Error(found.nothing);
      process.stdout.write(`${found.nothing}\n`);
      return 0;
    }
    if (round > 3) throw new Error(`Pull request #${number} still has problems after 3 repairs. A person should look at ${found.pull.url}`);
    const { code, dollars } = await work({
      values: budget === undefined ? values : { ...values, "max-cost": String(budget) },
      request: found.request,
      notes: found.notes,
      repository,
      baseRef: found.baseRef,
      github,
      goal: values["no-push"] === true ? undefined : { kind: "update", number, branch: found.pull.branch, url: found.pull.url },
      folder: values["no-memory"] === true ? undefined : stateFolder(process.env),
      approve: false,
    });
    if (code !== 0 || values.watch !== true) return code;
    for (const review of found.reviews) handled.add(keyOf(review));
    if (budget !== undefined) budget = Math.round((budget - (dollars ?? 0)) * 100) / 100;
    if (budget !== undefined && budget <= 0) throw new Error("The cost limit is used up, so nobody waits for the new checks.");
  }
}

async function resume(argv: readonly string[]): Promise<number> {
  const { values, positionals } = readOptions(argv, resumeOptions);
  const folder = stateFolder(process.env);
  const store = new RunStore(folder);
  const [id, ...others] = positionals;
  if (others.length > 0) throw new UsageError("Name one run. \"sisyphus runs\" shows them.");
  const saved = id === undefined ? await newestOf(store, resolve(from, values.repo ?? ".")) : await store.find(id);
  if (saved === undefined) {
    throw new UsageError(id === undefined
      ? "No run of this repository is waiting to be continued. \"sisyphus runs\" shows those of other repositories."
      : `There is no saved run ${id}. "sisyphus runs" shows what can be continued.`);
  }
  if (isActive(saved) && values.force !== true) {
    throw new UsageError(`Process ${saved.processId} still works on ${saved.id}. If that process is something else, add --force.`);
  }
  const repository = values.repo === undefined ? saved.settings.repository : resolve(from, values.repo);
  const goal = saved.settings.github;
  const { code } = await work({
    values,
    request: saved.settings.request,
    repository,
    github: goal === undefined ? undefined : await GitHub.open(repository, process.env),
    goal,
    folder,
    saved,
    approve: false,
  });
  return code;
}

async function newestOf(store: RunStore, repository: string): Promise<SavedRun | undefined> {
  const key = await projectKey(repository);
  for (const candidate of await store.list()) {
    if ((await projectKey(candidate.settings.repository).catch(() => undefined)) === key) return candidate;
  }
  return undefined;
}

/** Sends a result that passed to GitHub, and returns the address of its pull request. */
async function publish(input: {
  readonly github: GitHub;
  readonly goal: GitHubGoal;
  readonly repository: string;
  readonly request: string;
  readonly verify: readonly string[];
  readonly result: LocalRunResult;
}): Promise<string | undefined> {
  const { github, goal, repository, result: { result, operation } } = input;
  if (result?.kind !== "branch") return undefined;
  if (goal.kind === "update") {
    await pushBranch({ github, repository, from: result.branch, to: goal.branch });
    return goal.url;
  }
  await pushBranch({ github, repository, from: result.branch, to: result.branch });
  const leftOut = result.leftOut ?? [];
  return github.createPullRequest({
    ...describeResult({ request: input.request, operation, verify: input.verify, leftOut, issue: goal.issue }),
    branch: result.branch,
    base: goal.base,
    // Something that nobody has tested yet should not look ready to merge.
    draft: input.verify.length === 0 || leftOut.length > 0,
  });
}

/** Runs a new request or continues a saved one. Options on the command line win over saved settings. */
async function work(input: {
  readonly values: ReturnType<typeof readOptions<typeof resumeOptions>>["values"];
  readonly request: string;
  readonly repository: string;
  readonly baseRef?: string | undefined;
  readonly plan?: unknown;
  readonly folder: string | undefined;
  readonly saved?: SavedRun | undefined;
  readonly approve: boolean;
  readonly notes?: readonly string[];
  readonly github?: GitHub | undefined;
  readonly goal?: GitHubGoal | undefined;
}): Promise<{ readonly code: number; readonly dollars: number | undefined }> {
  const { values, saved, folder, repository } = input;
  const earlier = saved?.settings;
  const agents = values.agent?.flatMap((value) => value.split(",")).map((id) => id.trim()).filter(Boolean) ??
    earlier?.agents ?? (await installedAgents());
  const settings = agentSettings({ ...process.env, SISYPHUS_AGENT_CONNECTIONS: agents.join(",") });
  if (settings.agents === undefined) throw new UsageError("Name at least one agent with --agent.");
  const savedModels = Object.fromEntries(Object.entries(earlier?.models ?? {}).filter(([id]) => agents.includes(id)));
  const team = {
    ...settings.agents,
    models: { ...settings.agents.models, ...savedModels, ...readModels(values.model ?? [], agents) },
  };
  const maxDollars = amount(values["max-cost"], "--max-cost") ?? earlier?.maxDollars;
  if (maxDollars !== undefined) asUsage(() => assertCostIsKnown(team));

  const isolation = readIsolation(values.isolation) ?? earlier?.isolation ?? settings.isolation;

  const json = values.json === true;
  const events = values.events === true;
  if (json && events) throw new UsageError("Use either --json or --events.");
  const note = (text: string): void => { if (!json && !events) process.stdout.write(`${text}\n`); };
  for (const text of input.notes ?? []) note(text);
  const { setup, verify } = await chooseChecks({ values, earlier, folder, repository, note });
  if (events) emit({ type: "started", agents: team.connections.map((connection) => connection.label), verify: [...verify] });
  if (isolation === "system") {
    const own = team.connections.filter((connection) => connection.isolation === "own").map(({ label }) => label);
    if (own.length > 0) note(`${own.join(" and ")} can only use a sandbox of its own, which protects less than the one of Sisyphus.`);
  }
  note(`Agents: ${team.connections.map((connection) => connection.label).join(", ")}`);

  const stop = new AbortController();
  const onSignal = (): void => stop.abort(new Error("Stopped by the operator."));
  // One Ctrl+C can arrive twice, from the terminal and from pnpm. After a "once" handler the
  // second one would end Sisyphus before it has stopped its agents.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
  // Windows has no signal that lets a program clean up, and an app that crashes sends none. Both close this pipe.
  const fromApp = values["stop-with-input"] === true || (events && input.approve) ? process.stdin : undefined;
  for (const end of ["end", "error"] as const) fromApp?.once(end, onSignal);
  const lines = fromApp === undefined || !input.approve ? undefined : new LineReader(fromApp);
  fromApp?.resume();
  let declined = false;
  const approvePlan = async (plan: WorkforcePlan): Promise<WorkforcePlan> => {
    try {
      const approval = { maxAgents: maximumAgents, signal: stop.signal };
      return lines === undefined
        ? await approveInTerminal(plan, { ...approval, input: process.stdin, output: process.stdout })
        : await approveThroughApp(plan, { ...approval, emit, nextLine: (signal) => lines.next(signal) });
    } catch (error: unknown) {
      declined = error instanceof PlanDeclinedError;
      stop.abort(error);
      throw error;
    }
  };
  const options: LocalRunOptions = {
    request: input.request,
    repository,
    baseRef: input.baseRef,
    agents: team,
    ...(input.plan === undefined ? {} : { plan: input.plan }),
    approvePlan: input.approve ? approvePlan : undefined,
    resume: saved,
    memory: folder,
    setup,
    verify,
    maxAgents: maximumAgents,
    maxParallelAgents: wholeNumber(values["max-parallel"], "--max-parallel", 1, maximumAgents) ?? earlier?.maxParallelAgents ?? 4,
    maxTokens: wholeNumber(values["max-tokens"], "--max-tokens", 1_000, Number.MAX_SAFE_INTEGER) ?? earlier?.maxTokens,
    maxDollars,
    skillRegistry: values["no-skills"] === true || earlier?.skills === false ? undefined : await skillRegistry(),
    maxSkillsPerAgent: 3,
    isolation,
    github: input.goal,
    signal: stop.signal,
    onLeftover: (directory) => process.stderr.write(`The temporary folder ${directory} could not be removed completely.\n`),
    onEvent: (event, operation) => {
      if (events) emit({ type: "progress", event, operation });
      else note(`${new Date(event.occurredAt).toLocaleTimeString()}  ${event.summary}`);
    },
  };
  const startedAt = Date.now();
  // An open input would keep this process alive after its work is done.
  const result = await runLocally(options).finally(() => {
    fromApp?.destroy();
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, onSignal);
  });
  const seconds = (Date.now() - startedAt) / 1_000;
  const verdict: LocalRunVerdict = stop.signal.aborted
    ? "stopped"
    : result.passed ? verify.length > 0 ? "passed" : "not-tested" : "needs-attention";
  let pullRequest: string | undefined;
  let publishingProblem: string | undefined;
  if (result.passed && !stop.signal.aborted && input.github !== undefined && input.goal !== undefined) {
    try {
      pullRequest = await publish({ github: input.github, goal: input.goal, repository, request: input.request, verify, result });
    } catch (error: unknown) {
      publishingProblem = error instanceof Error ? error.message : "GitHub did not accept the result.";
    }
  }
  if (events) {
    emit({
      type: "finished",
      verdict,
      seconds,
      tokens: result.tokens,
      dollars: result.dollars ?? null,
      branch: result.result?.kind === "branch" ? result.result.branch : null,
      leftOut: result.result?.kind === "branch" ? [...(result.result.leftOut ?? [])] : [],
      resumable: result.resumable,
      pullRequest: pullRequest ?? null,
      publishingProblem: publishingProblem ?? null,
      operation: result.operation,
    });
  } else if (json) process.stdout.write(`${JSON.stringify({ ...result, seconds, stopped: stop.signal.aborted, pullRequest, publishingProblem })}\n`);
  else if (declined) note("The plan was not approved, so nothing was changed.");
  else report(result, seconds, verdict);
  if (pullRequest !== undefined) note(`Pull request: ${pullRequest}`);
  if (publishingProblem !== undefined) note(`The branch did not get to GitHub. ${publishingProblem}`);
  return { code: result.passed && publishingProblem === undefined ? 0 : 1, dollars: result.dollars };
}

/** The command line first, then the saved run, then what the last passed run of this repository used. */
async function chooseChecks(input: {
  readonly values: { readonly verify?: string[] | undefined; readonly setup?: string[] | undefined };
  readonly earlier: SavedRun["settings"] | undefined;
  readonly folder: string | undefined;
  readonly repository: string;
  readonly note: (text: string) => void;
}): Promise<ProjectChecks> {
  const { values, earlier, folder, repository, note } = input;
  const given = values.verify ?? (values.setup === undefined ? undefined : []);
  if (given?.includes("none") === true) {
    if (given.length > 1) throw new UsageError("--verify none cannot be combined with another check.");
    note("Nothing will test the result, because of --verify none.");
    return { setup: [], verify: [] };
  }
  if (given?.includes("auto") === true) {
    const detected = await detectChecks(await repositoryRoot(repository));
    if (detected === undefined) throw new UsageError("--verify auto found no test command in this repository. Name one, such as --verify \"npm test\".");
    const checks = {
      setup: values.setup ?? detected.setup,
      verify: given.flatMap((command) => (command === "auto" ? detected.verify : [command])),
    };
    note(`Checks: ${[...checks.setup, ...checks.verify].join(", ")}`);
    return checks;
  }
  if (given !== undefined && given.length > 0) return { setup: values.setup ?? earlier?.setup ?? [], verify: given };
  if (earlier !== undefined) return { setup: values.setup ?? earlier.setup, verify: earlier.verify };
  const known = folder === undefined ? undefined : (await ProjectMemory.open(folder, repository)).current;
  if (known !== undefined && known.verify.length > 0) {
    note(`Checks from the last passed run: ${known.verify.join(", ")}. Use --verify to change them, or --verify none.`);
    return { setup: values.setup ?? known.setup, verify: known.verify };
  }
  const detected = await detectChecks(await repositoryRoot(repository));
  note(detected === undefined
    ? "No --verify command was given, so the result will be reviewed but not tested."
    : `No --verify command was given, so the result will be reviewed but not tested. This project has "${detected.verify.join("\" and \"")}": use it with --verify auto.`);
  return { setup: values.setup ?? [], verify: [] };
}

function agentSettings(environment: NodeJS.ProcessEnv): ReturnType<typeof parseAgentSettings> {
  return asUsage(() => parseAgentSettings(environment));
}

function emit(message: LocalRunMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function installedAgents(): Promise<readonly string[]> {
  const installed = (await detect()).filter((status) => status.executable !== undefined);
  if (installed.length === 0) {
    throw new UsageError("No coding agent was found. Run \"sisyphus connections\" to see which ones Sisyphus can use.");
  }
  return installed.map((status) => status.connection.id);
}

async function readPlanFile(file: string): Promise<unknown> {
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

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error: unknown) {
  const message = error instanceof Error && error.message !== "" ? error.message : "It stopped for an unknown reason.";
  const options = process.argv.slice(2, process.argv.includes("--") ? process.argv.indexOf("--") : undefined);
  if (options.includes("--events")) emit({ type: "failed", message });
  process.stderr.write(`sisyphus: ${message}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
