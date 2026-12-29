import { appendFile, mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePrivately } from "./state-folder.js";

const AttemptSchema = z.object({
  type: z.literal("attempt"),
  at: z.string().datetime(),
  /** The agent and its model, such as "claude-code:haiku". */
  model: z.string().min(1).max(200),
  /** The kind of work, such as "backend". */
  kind: z.string().min(1).max(80),
  difficulty: z.enum(["easy", "normal", "hard"]).optional(),
  outcome: z.enum(["passed", "failed"]),
  durationMs: z.number().nonnegative(),
  tokens: z.number().nonnegative().optional(),
  dollars: z.number().nonnegative().optional(),
});
const SkillUseSchema = z.object({
  type: z.literal("skills"),
  at: z.string().datetime(),
  skills: z.array(z.string().min(1).max(200)).min(1),
  outcome: z.enum(["passed", "failed"]),
});
const LineSchema = z.discriminatedUnion("type", [AttemptSchema, SkillUseSchema]);
type Line = z.infer<typeof LineSchema>;

/** One try of one builder: which agent did what kind of work, and whether it was accepted. */
export type Attempt = Omit<z.infer<typeof AttemptSchema>, "type" | "at">;

export interface AgentRecord {
  readonly model: string;
  readonly kind: string;
  readonly passed: number;
  readonly failed: number;
}

const maximumLines = 5_000;
const dayMs = 24 * 60 * 60_000;
/** Agents and models change, so what happened long ago counts less and less. */
const halfLifeDays = 45;
/** Success with other kinds of work says something about an agent, but less. */
const otherKindWeight = 0.3;
/** An agent nobody has tried is expected to be good, as strongly as two results would show it. */
const expectedSuccess = 0.75;
const expectedWeight = 2;
/** The operator's order stays until there is this much evidence and a clear difference. */
const minimumEvidence = 3;
const clearDifference = 0.1;
/** A skill that keeps going with failures rests this long and is then tried again. */
const skillRestDays = 30;

/** Remembers how agents and skills did in earlier runs, one JSON object per line. */
export class ResultLog {
  readonly #file: string;
  #lines: Line[];

  public constructor(folder: string) {
    this.#file = join(folder, "results.jsonl");
    this.#lines = readLines(this.#file);
  }

  public async add(input: {
    readonly attempts?: readonly Attempt[];
    readonly skills?: readonly { readonly skills: readonly string[]; readonly outcome: "passed" | "failed" }[];
  }): Promise<void> {
    const at = new Date().toISOString();
    const lines = [
      ...(input.attempts ?? []).map((attempt) => LineSchema.parse({ type: "attempt", at, ...attempt })),
      ...(input.skills ?? []).filter(({ skills }) => skills.length > 0).map((use) => LineSchema.parse({ type: "skills", at, ...use })),
    ];
    if (lines.length === 0) return;
    this.#lines.push(...lines);
    if (this.#lines.length > maximumLines) {
      this.#lines = this.#lines.slice(-Math.floor(maximumLines / 2));
      await writePrivately(this.#file, serialize(this.#lines));
      return;
    }
    await mkdir(join(this.#file, ".."), { recursive: true, mode: 0o700 });
    // One short write, so two runs that end at the same time do not cut each other's lines.
    await appendFile(this.#file, serialize(lines), { mode: 0o600 });
  }

  /**
   * Puts the agent first that did this kind of work best, when the results show it clearly.
   * Everyone else keeps the operator's order.
   */
  public order<Agent extends { readonly model: string }>(agents: readonly Agent[], kind: string, now = Date.now()): readonly Agent[] {
    const [first, ...others] = agents.map((agent) => ({ agent, ...this.#successOf(agent.model, kind, now) }));
    if (first === undefined || first.evidence < minimumEvidence) return agents;
    const best = others.reduce((left, right) => (right.success > left.success ? right : left), first);
    if (best.success < first.success + clearDifference) return agents;
    return [best.agent, ...agents.filter((agent) => agent !== best.agent)];
  }

  #successOf(model: string, kind: string, now: number): { readonly success: number; readonly evidence: number } {
    let passed = 0;
    let evidence = 0;
    for (const line of this.#lines) {
      if (line.type !== "attempt" || line.model !== model) continue;
      const age = Math.max(0, now - Date.parse(line.at)) / dayMs;
      const weight = 0.5 ** (age / halfLifeDays) * (line.kind === kind ? 1 : otherKindWeight);
      evidence += weight;
      if (line.outcome === "passed") passed += weight;
    }
    return { success: (passed + expectedSuccess * expectedWeight) / (evidence + expectedWeight), evidence };
  }

  /** Skills whose runs failed clearly more often than the others lately. */
  public restingSkills(now = Date.now()): readonly string[] {
    const recent = this.#lines.flatMap((line) =>
      line.type === "skills" && now - Date.parse(line.at) < skillRestDays * dayMs ? [line] : []);
    const failureRate = (uses: typeof recent): number => uses.filter(({ outcome }) => outcome === "failed").length / uses.length;
    return [...new Set(recent.flatMap(({ skills }) => skills))].filter((skill) => {
      const uses = recent.filter(({ skills }) => skills.includes(skill));
      const others = recent.filter(({ skills }) => !skills.includes(skill));
      // When everything fails, the skill is not the reason.
      const usual = others.length >= 3 ? failureRate(others) : 0.5;
      return uses.length >= 3 && failureRate(uses) >= usual + 0.2;
    }).toSorted();
  }

  public summary(): readonly AgentRecord[] {
    const records = new Map<string, { model: string; kind: string; passed: number; failed: number }>();
    for (const line of this.#lines) {
      if (line.type !== "attempt") continue;
      const key = `${line.model}\n${line.kind}`;
      const record = records.get(key) ?? { model: line.model, kind: line.kind, passed: 0, failed: 0 };
      record[line.outcome] += 1;
      records.set(key, record);
    }
    return [...records.values()].toSorted((left, right) => left.kind.localeCompare(right.kind) || left.model.localeCompare(right.model));
  }
}

function serialize(lines: readonly Line[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

/** A missing file is an empty memory. A damaged line loses that line and nothing else. */
function readLines(file: string): Line[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").slice(-maximumLines - 1).flatMap((line) => {
    if (line === "") return [];
    try {
      const parsed = LineSchema.safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
}
