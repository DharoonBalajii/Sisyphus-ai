import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { createInterface } from "node:readline";
import { LocalAgentListSchema, LocalRunMessageSchema, type LocalAgent, type LocalRunAnswer, type LocalRunMessage } from "@sisyphus/ui/contracts";
import { z } from "zod";
import {
  EarlierRunSchema,
  LocalRunSettingsSchema,
  type EarlierRun,
  type LocalRunInput,
  type LocalRunSettings,
  type LocalRunState,
  type LocalRunView,
} from "./local-run-view.js";

const maximumLogEntries = 400;
const maximumEarlierRuns = 20;

const StoredSchema = z.object({
  project: z.string().min(1).nullable(),
  settings: LocalRunSettingsSchema,
  earlier: z.array(EarlierRunSchema),
});

/** How to start the `sisyphus` command that ships with the app. */
export interface SisyphusCommand {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
}

type Changeable<Value> = { -readonly [Key in keyof Value]: Value[Key] };

/** Runs one request at a time on a project of this computer and remembers what came of the last ones. */
export class LocalRuns {
  readonly #command: () => Promise<SisyphusCommand>;
  readonly #file: string;
  readonly #loaded: Promise<void>;
  #project: string | null = null;
  #settings: LocalRunSettings = LocalRunSettingsSchema.parse({});
  #earlier: readonly EarlierRun[] = [];
  #run: Changeable<LocalRunState> | undefined;
  #child: ChildProcess | undefined;
  #ended: Promise<void> = Promise.resolve();
  #saving: Promise<void> = Promise.resolve();

  public constructor(options: { readonly command: () => Promise<SisyphusCommand>; readonly file: string }) {
    this.#command = options.command;
    this.#file = options.file;
    this.#loaded = this.#load();
  }

  public get busy(): boolean {
    return this.#run !== undefined && this.#run.status !== "finished";
  }

  public async view(): Promise<LocalRunView> {
    await this.#loaded;
    return {
      project: this.#project === null ? null : { path: this.#project, name: basename(this.#project) },
      settings: this.#settings,
      run: this.#run === undefined ? null : { ...this.#run },
      earlier: [...this.#earlier],
    };
  }

  public async agents(): Promise<readonly LocalAgent[]> {
    const command = await this.#command();
    const child = this.#spawn(command, ["connections", "--json"]);
    child.stdin?.end();
    let output = "";
    let problem = "";
    child.stdout?.setEncoding("utf8").on("data", (text: string) => { output += text; });
    child.stderr?.setEncoding("utf8").on("data", (text: string) => { problem += text; });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (code !== 0) throw new Error(problem.trim().slice(0, 500) || "The installed agents could not be listed.");
    return LocalAgentListSchema.parse(JSON.parse(output)).agents;
  }

  /** Only the folder dialog of the main process calls this. The window cannot name a folder itself. */
  public async chooseProject(path: string): Promise<void> {
    await this.#loaded;
    this.#project = path;
    await this.#save();
  }

  public async start(input: LocalRunInput): Promise<void> {
    await this.#loaded;
    if (this.busy) throw new Error("A run is already in progress.");
    if (this.#project === null) throw new Error("Choose a project first.");
    const { request, task, number, ...settings } = input;
    this.#settings = settings;
    const what = task === "issue" ? `Issue #${number}` : task === "pull-request" ? `Repair pull request #${number}` : "";
    await this.#begin(this.#project, [what, request].filter(Boolean).join(": "), runArguments(this.#project, input));
  }

  /** Continues the last run from its plan and its finished work. */
  public async resume(): Promise<void> {
    await this.#loaded;
    if (this.busy) throw new Error("A run is already in progress.");
    const last = this.#run;
    if (last?.result?.resumable !== true || last.operation === null) throw new Error("There is no run to continue.");
    await this.#begin(last.project, last.request, ["resume", "--events", "--stop-with-input", `--repo=${last.project}`, "--", last.operation.id]);
  }

  /** The command checks the plan and asks again when it cannot be used. */
  public answer(answer: LocalRunAnswer): void {
    if (this.#run?.status !== "running" || this.#run.plan === null) throw new Error("No plan is waiting for an answer.");
    this.#run.plan = null;
    this.#child?.stdin?.write(`${JSON.stringify(answer)}\n`);
  }

  async #begin(project: string, request: string, args: readonly string[]): Promise<void> {
    const run: Changeable<LocalRunState> = {
      id: randomUUID(),
      request,
      project,
      startedAt: new Date().toISOString(),
      status: "running",
      agents: [],
      checks: null,
      plan: null,
      operation: null,
      log: [],
      result: null,
      problem: null,
    };
    // From here on a second call sees the run as busy.
    this.#run = run;
    this.#ended = this.#follow(run, args);
    await this.#save();
  }

  /** Closing its input makes the command stop its agents and remove its temporary folder. */
  public stop(): void {
    if (this.#run?.status !== "running") return;
    this.#run.status = "stopping";
    this.#run.plan = null;
    this.#child?.stdin?.end();
  }

  /** Resolves when no run is in progress. */
  public async ended(): Promise<void> {
    await this.#ended;
  }

  async #follow(run: Changeable<LocalRunState>, args: readonly string[]): Promise<void> {
    let complaint = "";
    try {
      const command = await this.#command();
      const child = this.#spawn(command, args);
      this.#child = child;
      // Stop can be pressed before the command has started.
      if (run.status !== "running") child.stdin?.end();
      child.stderr?.setEncoding("utf8").on("data", (text: string) => { complaint = `${complaint}${text}`.slice(-2_000); });
      if (child.stdout === null) throw new Error("The output of the run could not be read.");
      const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
      lines.on("line", (line) => note(run, line));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      if (run.result === null && run.problem === null) {
        run.problem = complaint.trim() || `The run ended without a result (code ${code ?? "unknown"}).`;
      }
    } catch (error: unknown) {
      run.problem = error instanceof Error ? error.message : "The run could not start.";
    }
    this.#child = undefined;
    run.plan = null;
    run.status = "finished";
    const ended: EarlierRun = {
      id: run.id,
      request: run.request,
      project: run.project,
      finishedAt: new Date().toISOString(),
      verdict: run.result?.verdict ?? "failed",
      branch: run.result?.branch ?? null,
    };
    this.#earlier = [ended, ...this.#earlier].slice(0, maximumEarlierRuns);
    await this.#save();
  }

  #spawn(command: SisyphusCommand, args: readonly string[]): ChildProcess {
    const child = spawn(command.executable, [...command.arguments, ...args], {
      cwd: homedir(),
      env: command.environment,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    // Writing to a command that has already ended is no error of this app.
    child.stdin.on("error", () => undefined);
    return child;
  }

  async #load(): Promise<void> {
    try {
      const stored = StoredSchema.parse(JSON.parse(await readFile(this.#file, "utf8")));
      this.#project = stored.project;
      this.#settings = stored.settings;
      this.#earlier = stored.earlier;
    } catch {
      // A first start, or a file from another version. The app begins without memories.
    }
  }

  async #save(): Promise<void> {
    const content = JSON.stringify({ project: this.#project, settings: this.#settings, earlier: this.#earlier });
    this.#saving = this.#saving.then(async () => {
      await mkdir(dirname(this.#file), { recursive: true });
      await writeFile(`${this.#file}.new`, content, { mode: 0o600 });
      await rename(`${this.#file}.new`, this.#file);
    }).catch(() => undefined);
    await this.#saving;
  }
}

function runArguments(project: string, input: LocalRunInput): readonly string[] {
  // "--name=value" keeps a value that starts with a dash from being read as an option.
  const repairs = input.task === "pull-request";
  return [
    repairs ? "repair" : "run",
    "--events",
    "--stop-with-input",
    `--repo=${project}`,
    `--agent=${input.agents.join(",")}`,
    ...input.setup.map((command) => `--setup=${command}`),
    ...input.checks.map((command) => `--verify=${command}`),
    `--max-parallel=${input.parallelAgents}`,
    ...(input.tokenLimit === null ? [] : [`--max-tokens=${input.tokenLimit}`]),
    ...(input.costLimit === null ? [] : [`--max-cost=${input.costLimit}`]),
    ...input.models.map((models) => `--model=${models}`),
    ...(input.isolate ? ["--isolation=system"] : []),
    ...(input.skills ? [] : ["--no-skills"]),
    // A repair follows from the failed checks and comments, so there is no plan to agree on.
    ...(input.showPlan && !repairs ? ["--approve"] : []),
    ...(input.pullRequest && !repairs ? ["--pull-request"] : []),
    ...(input.task === "issue" ? [`--issue=${input.number}`] : []),
    "--",
    ...(repairs ? [String(input.number)] : []),
    ...(input.request === "" ? [] : [input.request]),
  ];
}

function note(run: Changeable<LocalRunState>, line: string): void {
  const message = readMessage(line);
  if (message === undefined) return;
  if (message.type === "started") {
    run.agents = message.agents;
    run.checks = message.verify;
  }
  if (message.type === "plan" && run.status === "running") run.plan = { plan: message.plan, problem: message.problem };
  if (message.type === "failed") run.problem = message.message;
  if (message.type === "progress") {
    run.operation = message.operation;
    run.log = [...run.log, { id: message.event.id, at: message.event.occurredAt, text: message.event.summary }]
      .slice(-maximumLogEntries);
  }
  if (message.type === "finished") {
    const { type: _type, operation, ...result } = message;
    run.operation = operation;
    run.result = result;
  }
}

function readMessage(line: string): LocalRunMessage | undefined {
  try {
    return LocalRunMessageSchema.parse(JSON.parse(line));
  } catch {
    return undefined;
  }
}
