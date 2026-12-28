import { EngineeringOperationSummarySchema, LocalRunVerdictSchema } from "@sisyphus/ui/contracts";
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
  })
  .strict();
export type LocalRunSettings = z.infer<typeof LocalRunSettingsSchema>;

export const LocalRunInputSchema = LocalRunSettingsSchema.extend({
  request: z.string().trim().min(3).max(20_000),
  agents: LocalRunSettingsSchema.shape.agents.unwrap().min(1),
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
    operation: EngineeringOperationSummarySchema.nullable(),
    log: z.array(z.object({ id: z.string(), at: z.string(), text: z.string() }).strict()),
    result: z
      .object({
        verdict: LocalRunVerdictSchema,
        seconds: z.number(),
        tokens: z.number(),
        branch: z.string().nullable(),
        leftOut: z.array(z.string()),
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
