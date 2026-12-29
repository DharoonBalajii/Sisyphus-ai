import { EngineeringOperationSummarySchema, LocalRunVerdictSchema, WorkforcePlanSchema } from "@sisyphus/ui/contracts";
import { z } from "zod";

const CommandSchema = z.string().trim().min(1).max(1_000);

/** What the form keeps from one run to the next. */
export const LocalRunSettingsSchema = z
  .object({
    agents: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/iu)).max(30).default([]),
    checks: z.array(CommandSchema).max(20).default([]),
    setup: z.array(CommandSchema).max(20).default([]),
    parallelAgents: z.number().int().min(1).max(12).default(4),
    tokenLimit: z.number().int().min(1_000).nullable().default(null),
    skills: z.boolean().default(true),
    /** In dollars. */
    costLimit: z.number().positive().max(10_000).nullable().default(null),
    /** Models of one agent per line, from the cheapest to the strongest, like "claude-code=haiku,sonnet". */
    models: z.array(CommandSchema).max(20).default([]),
    /** Waits for an answer to the plan before any agent changes a file. */
    showPlan: z.boolean().default(true),
    isolate: z.boolean().default(false),
    /** Pushes a result that passed and opens a pull request for it. */
    pullRequest: z.boolean().default(false),
  })
  .strict();
export type LocalRunSettings = z.infer<typeof LocalRunSettingsSchema>;

export const LocalRunInputSchema = LocalRunSettingsSchema.extend({
  /** What the run starts from. An issue and a pull request need their number, and words may be added. */
  task: z.enum(["request", "issue", "pull-request"]).default("request"),
  number: z.number().int().positive().max(999_999_999).nullable().default(null),
  request: z.string().trim().max(20_000),
  agents: LocalRunSettingsSchema.shape.agents.unwrap().min(1),
}).refine(({ task, number, request }) => (task === "request" ? request.length >= 3 : number !== null), {
  message: "Say what should be built, or give the number of the issue or pull request.",
});
export type LocalRunInput = z.infer<typeof LocalRunInputSchema>;

export const LocalRunStateSchema = z
  .object({
    id: z.string().min(1),
    request: z.string(),
    project: z.string(),
    startedAt: z.string().datetime(),
    status: z.enum(["running", "stopping", "finished"]),
    agents: z.array(z.string()),
    /** The commands that will test the result. Null until they are known. */
    checks: z.array(z.string()).nullable(),
    /** A plan that waits for an answer. */
    plan: z.object({ plan: WorkforcePlanSchema, problem: z.string().nullable() }).strict().nullable(),
    operation: EngineeringOperationSummarySchema.nullable(),
    log: z.array(z.object({ id: z.string(), at: z.string(), text: z.string() }).strict()),
    result: z
      .object({
        verdict: LocalRunVerdictSchema,
        seconds: z.number(),
        tokens: z.number(),
        dollars: z.number().nullable(),
        branch: z.string().nullable(),
        leftOut: z.array(z.string()),
        resumable: z.boolean(),
        pullRequest: z.string().nullable(),
        publishingProblem: z.string().nullable(),
      })
      .strict()
      .nullable(),
    /** Why there is no result. */
    problem: z.string().nullable(),
  })
  .strict();
export type LocalRunState = z.infer<typeof LocalRunStateSchema>;

export const EarlierRunSchema = z
  .object({
    id: z.string().min(1),
    request: z.string(),
    project: z.string(),
    finishedAt: z.string().datetime(),
    verdict: z.union([LocalRunVerdictSchema, z.literal("failed")]),
    branch: z.string().nullable(),
  })
  .strict();
export type EarlierRun = z.infer<typeof EarlierRunSchema>;

export const LocalRunViewSchema = z
  .object({
    project: z.object({ path: z.string(), name: z.string() }).strict().nullable(),
    settings: LocalRunSettingsSchema,
    run: LocalRunStateSchema.nullable(),
    earlier: z.array(EarlierRunSchema),
  })
  .strict();
export type LocalRunView = z.infer<typeof LocalRunViewSchema>;
