import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { LocalRunAnswerSchema, type LocalRunMessage, type WorkforcePlan } from "@sisyphus/ui/contracts";
import { z } from "zod";
import { parseWorkforcePlan } from "../workforce-planning.js";

/** The operator looked at the plan and does not want it. */
export class PlanDeclinedError extends Error {
  public constructor() {
    super("The plan was not approved, so nothing was changed.");
    this.name = "PlanDeclinedError";
  }
}

export interface Approval {
  readonly maxAgents: number;
  readonly signal: AbortSignal;
}

/** Shows the plan in a terminal and lets the operator start, edit or decline it. */
export async function approveInTerminal(plan: WorkforcePlan, options: Approval & {
  readonly input: Readable;
  readonly output: Writable;
  readonly edit?: (text: string, signal: AbortSignal) => Promise<string>;
}): Promise<WorkforcePlan> {
  let current = plan;
  let draft: string | undefined;
  for (;;) {
    options.output.write(`${describePlan(current)}\n`);
    const answer = (await ask("Start with this plan? [y]es, [e]dit, [n]o: ", options))?.trim().toLowerCase();
    if (answer === undefined || /^no?$/u.test(answer)) throw new PlanDeclinedError();
    if (/^(?:y|yes)$/u.test(answer)) return current;
    if (!/^e(?:dit)?$/u.test(answer)) continue;
    draft = await (options.edit ?? editText)(draft ?? `${JSON.stringify(current, null, 2)}\n`, options.signal);
    try {
      current = readPlan(draft, options.maxAgents);
      draft = undefined;
    } catch (error: unknown) {
      // The draft is kept, so that one missing comma does not cost all the changes.
      options.output.write(`\nThat plan cannot be used: ${problemOf(error)}\nChoose "edit" to correct it, or start with the plan as it was.\n`);
    }
  }
}

/** Sends the plan to the app that started this command and waits for its answer. */
export async function approveThroughApp(plan: WorkforcePlan, options: Approval & {
  readonly emit: (message: LocalRunMessage) => void;
  readonly nextLine: (signal: AbortSignal) => Promise<string>;
}): Promise<WorkforcePlan> {
  let problem: string | null = null;
  for (;;) {
    options.emit({ type: "plan", plan, problem });
    const line = await options.nextLine(options.signal);
    try {
      const answer = LocalRunAnswerSchema.parse(JSON.parse(line));
      if (answer.type === "decline") throw new PlanDeclinedError();
      return parseWorkforcePlan({ content: answer.plan, maxAgents: options.maxAgents, project: "existing" });
    } catch (error: unknown) {
      if (error instanceof PlanDeclinedError) throw error;
      problem = problemOf(error);
    }
  }
}

export function describePlan(plan: WorkforcePlan): string {
  return [
    "",
    `Plan: ${plan.specification}`,
    "",
    ...plan.requirements.flatMap((requirement) => [
      `  ${requirement.id}  ${requirement.title}`,
      `          ${[
        requirement.specialistRole,
        ...(requirement.difficulty === undefined ? [] : [requirement.difficulty]),
        ...(requirement.dependsOn === undefined || requirement.dependsOn.length === 0 ? [] : [`after ${requirement.dependsOn.join(", ")}`]),
      ].join(" · ")}`,
      ...requirement.acceptanceCriteria.map((criterion) => `          - ${criterion}`),
    ]),
    "",
  ].join("\n");
}

function readPlan(text: string, maxAgents: number): WorkforcePlan {
  return parseWorkforcePlan({ content: JSON.parse(text), maxAgents, project: "existing" });
}

function problemOf(error: unknown): string {
  if (error instanceof z.ZodError) {
    const [issue] = error.issues;
    return issue === undefined ? "It is not valid." : `${issue.path.join(".") || "The plan"}: ${issue.message}`;
  }
  return error instanceof Error ? error.message : "It could not be read.";
}

/** Undefined when the input ended without an answer. */
async function ask(question: string, options: { readonly input: Readable; readonly output: Writable; readonly signal: AbortSignal }): Promise<string | undefined> {
  // An input that has already ended never reports its end again.
  if (options.input.readableEnded || options.input.destroyed) return undefined;
  // Without "terminal", Ctrl+C stays a signal and stops the run in the usual way.
  const lines = createInterface({ input: options.input, output: options.output, terminal: false });
  try {
    // Listen first: the answer can be there as soon as the question is.
    const answer = firstLine(lines, options.signal);
    options.output.write(question);
    return await answer;
  } finally {
    lines.close();
  }
}

function firstLine(lines: Interface, signal: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    lines.once("line", (line) => { signal.removeEventListener("abort", onAbort); resolve(line); });
    lines.once("close", () => { signal.removeEventListener("abort", onAbort); resolve(undefined); });
  });
}

async function editText(text: string, signal: AbortSignal): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "sisyphus-plan-"));
  const file = join(folder, "plan.json");
  try {
    await writeFile(file, text);
    // The variable can hold arguments, such as "code --wait", so the shell has to read it.
    const editor = process.env.VISUAL ?? process.env.EDITOR ?? (process.platform === "win32" ? "notepad" : "vi");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(`${editor} "${file}"`, { shell: true, stdio: "inherit", signal });
      child.once("error", reject);
      child.once("exit", () => resolve());
    });
    return await readFile(file, "utf8");
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Lines from an app. They can arrive before anybody asks for one. */
export class LineReader {
  readonly #waiting: ((line: string) => void)[] = [];
  readonly #lines: string[] = [];

  public constructor(input: Readable) {
    createInterface({ input, terminal: false }).on("line", (line) => {
      if (line.trim() === "") return;
      const next = this.#waiting.shift();
      if (next === undefined) this.#lines.push(line);
      else next(line);
    });
  }

  public next(signal: AbortSignal): Promise<string> {
    const line = this.#lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => reject(signal.reason);
      if (signal.aborted) onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      this.#waiting.push((value) => { signal.removeEventListener("abort", onAbort); resolve(value); });
    });
  }
}
