import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  containedPath,
  contentDigest,
  contentDigests,
  readContainedFile,
  selectRegistrySkills,
  SkillRegistryEntrySchema,
  SkillRegistryFileSchema,
  SkillSelectionRequestSchema,
  type SelectedSkill,
  type SkillRegistryEntry,
  type SkillRegistryFile,
  type SkillRegistryMetrics,
  type SkillSelectionRequest,
} from "@sisyphus/catalog";
import { z } from "zod";
import { isMissingFile, writeFileAtomically } from "./atomic-file.js";
import { SKILL_SOURCES, SkillSource, type SourceSnapshot } from "./skill-sources.js";

type JsonDocument = {
  readonly value: unknown;
  readonly recovered: boolean;
};

class MutationQueue {
  #tail: Promise<void> = Promise.resolve();

  public async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release: () => void = () => undefined;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

function firstJsonDocument(text: string): string | undefined {
  const start = text.search(/\S/u);
  if (start < 0) return undefined;
  const root = text.charAt(start);
  if (root !== "{" && root !== "[") return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "{" || character === "[") depth += 1;
    if (character === "}" || character === "]") depth -= 1;
    if (depth === 0) return text.slice(0, index + 1);
  }
  return undefined;
}

async function readJsonDocument(path: string): Promise<JsonDocument> {
  const text = await readFile(path, "utf8");
  try {
    const value: unknown = JSON.parse(text);
    return { value, recovered: false };
  } catch (originalCause: unknown) {
    const recoveredText = firstJsonDocument(text);
    if (recoveredText === undefined || recoveredText.trimEnd() === text.trimEnd()) {
      throw originalCause;
    }
    try {
      const value: unknown = JSON.parse(recoveredText);
      return { value, recovered: true };
    } catch {
      throw originalCause;
    }
  }
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  await writeFileAtomically(path, JSON.stringify(value, null, 2));
}

const CustomSkillInputSchema = z
  .object({
    name: z.string().trim().regex(/^[a-z0-9-]+$/u),
    description: z.string().trim().min(20).max(2_000),
    role: z.string().trim().min(2).max(100),
    category: z.string().trim().min(2).max(100),
    phase: z.string().trim().min(2).max(100),
    triggerConditions: z.array(z.string().trim().min(3).max(300)).min(1).max(20),
    executionWorkflow: z.string().trim().min(20).max(12_000),
    outputTemplate: z.string().trim().min(10).max(8_000),
    definitionOfDone: z.string().trim().min(10).max(8_000),
  })
  .strict();

export const SkillExecutionInputSchema = z
  .object({
    executionId: z.string().trim().min(1).max(240),
    skillIds: z.array(z.string().regex(/^[a-z0-9-]+$/u)).min(1).max(8),
    skillVersions: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9-]+$/u),
            skillVersionId: z.string().min(1).max(240),
            contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
          })
          .strict(),
      )
      .min(1)
      .max(8),
    taskId: z.string().trim().min(1).max(160),
    agentId: z.string().trim().min(1).max(160),
    requirementId: z.string().trim().min(1).max(160),
    model: z.string().trim().min(1).max(200),
    outcome: z.enum(["passed", "failed"]),
    attempts: z.number().int().min(1).max(3),
    durationMs: z.number().int().nonnegative().max(86_400_000),
    evidence: z.string().trim().min(1).max(1_000),
    score: z
      .object({
        total: z.number().min(0).max(100),
        functional: z.number().min(0).max(100),
        contractTests: z.number().min(0).max(100),
        security: z.number().min(0).max(100),
        requirementCompliance: z.number().min(0).max(100),
        codeQuality: z.number().min(0).max(100),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    const versionIds = new Set(value.skillVersions.map((skill) => skill.id));
    if (value.skillIds.some((skillId) => !versionIds.has(skillId))) {
      context.addIssue({ code: "custom", path: ["skillVersions"], message: "Every skill requires version evidence." });
    }
  });

const SkillExecutionRecordSchema = SkillExecutionInputSchema.extend({
  recordedAt: z.string().datetime(),
  /** Missing on records from before evidence was kept apart by tenant. */
  tenantId: z.string().min(1).max(160).optional(),
}).strict();

const SkillImprovementProposalSchema = z
  .object({
    id: z.string().regex(/^proposal-[a-f0-9]{16}$/u),
    skillId: z.string().regex(/^[a-z0-9-]+$/u),
    status: z.enum(["proposed", "applied", "rejected"]),
    observedIssue: z.string().min(1).max(1_000),
    evidence: z
      .object({
        executionCount: z.number().int().nonnegative(),
        failureCount: z.number().int().nonnegative(),
        failureExamples: z.array(z.string().min(1).max(1_000)).max(3),
      })
      .strict(),
    suggestedImprovement: z.string().min(1).max(2_000),
    expectedImpact: z.string().min(1).max(1_000),
    confidence: z.enum(["low", "medium", "high"]),
    createdAt: z.string().datetime(),
    resolvedAt: z.string().datetime().nullable(),
  })
  .strict();

export type { SelectedSkill, SkillRegistryEntry };
export type CustomSkillInput = z.infer<typeof CustomSkillInputSchema>;
export type SkillExecutionInput = z.infer<typeof SkillExecutionInputSchema>;
export type SkillImprovementProposal = z.infer<typeof SkillImprovementProposalSchema>;
export type SkillExecutionRecord = z.infer<typeof SkillExecutionRecordSchema>;
export type SkillPerformance = {
  readonly trend: readonly number[];
  readonly compatibility: readonly {
    readonly model: string;
    readonly executions: number;
    readonly successRate: number;
  }[];
  readonly recentFailures: readonly {
    readonly executionId: string;
    readonly requirementId: string;
    readonly model: string;
    readonly evidence: string;
    readonly recordedAt: string;
  }[];
};
export type SkillRegistryDetail = SkillRegistryEntry & {
  readonly instructions: string;
  readonly performance: SkillPerformance;
  readonly proposals: readonly SkillImprovementProposal[];
};

const CUSTOM_SKILL_LICENSE = "Sisyphus Custom Skill";

function triggerConditions(input: {
  readonly id: string;
  readonly description: string;
  readonly tags: readonly string[];
}): string[] {
  const extracted = /use when\s+(.+?)(?:\.|$)/iu.exec(input.description)?.[1]
    ?.split(/,|\bor\b/iu)
    .map((value) => value.trim())
    .filter(Boolean) ?? [];
  return [...new Set([...extracted, input.id, ...input.tags])].slice(0, 40);
}

function emptyMetrics(): SkillRegistryMetrics {
  return {
    executions: 0,
    failures: 0,
    successRate: null,
    averageRetries: null,
    averageExecutionMs: null,
    lastEvaluatedAt: null,
    averageScore: null,
    totalRetries: 0,
    totalExecutionMs: 0,
    totalScore: 0,
  };
}

function updateMetrics(
  current: SkillRegistryMetrics,
  record: SkillExecutionRecord,
): SkillRegistryMetrics {
  const executions = current.executions + 1;
  const failures = current.failures + (record.outcome === "failed" ? 1 : 0);
  const totalRetries = current.totalRetries + Math.max(0, record.attempts - 1);
  const totalExecutionMs = current.totalExecutionMs + record.durationMs;
  const totalScore = current.totalScore + record.score.total;
  return {
    executions,
    failures,
    successRate: Math.round(((executions - failures) / executions) * 100),
    averageRetries: totalRetries / executions,
    averageExecutionMs: totalExecutionMs / executions,
    lastEvaluatedAt: record.recordedAt,
    averageScore: Math.round(totalScore / executions),
    totalRetries,
    totalExecutionMs,
    totalScore,
  };
}

/** Identifiers are unique across sources, so a local skill keeps the one it already has. */
function localSkillIds(registry: SkillRegistryFile): ReadonlySet<string> {
  return new Set(
    registry.entries.filter((entry) => entry.source !== "upstream").map((entry) => entry.id),
  );
}

function concernsVersion(
  record: SkillExecutionRecord,
  skillId: string,
  digests: ReadonlySet<string>,
): boolean {
  return record.skillVersions.some(
    (version) =>
      version.id === skillId && digests.has(version.contentHash.replace(/^sha256:/u, "")),
  );
}

/** Counts the added record, or rebuilds totals that a crash left behind the saved evidence. */
function nextMetrics(input: {
  readonly metrics: SkillRegistryMetrics;
  readonly records: readonly SkillExecutionRecord[];
  readonly added: SkillExecutionRecord | undefined;
}): SkillRegistryMetrics {
  const counted = input.metrics.executions + (input.added === undefined ? 0 : 1);
  if (counted < input.records.length) return input.records.reduce(updateMetrics, emptyMetrics());
  return input.added === undefined ? input.metrics : updateMetrics(input.metrics, input.added);
}

function skillNeedsImprovement(metrics: SkillRegistryMetrics): boolean {
  return (
    metrics.executions >= 3 &&
    metrics.failures >= 2 &&
    metrics.failures / metrics.executions >= 0.25
  );
}

function latestRejection(proposals: readonly SkillImprovementProposal[]): string | undefined {
  return proposals
    .filter((proposal) => proposal.status === "rejected")
    .map((proposal) => proposal.resolvedAt)
    .filter((resolvedAt): resolvedAt is string => resolvedAt !== null)
    .toSorted()
    .at(-1);
}

/** Every tenant shares the skills, so only its own execution records may show their text. */
function ownFailures(
  records: readonly SkillExecutionRecord[],
  tenantId: string | undefined,
): readonly SkillExecutionRecord[] {
  return tenantId === undefined
    ? []
    : records.filter((record) => record.outcome === "failed" && record.tenantId === tenantId);
}

/** Proposals used to quote an execution. That text is not for the skill file or other tenants. */
function withoutEvidence(suggestion: string): string {
  return suggestion.replace(/\s*Recent evidence:[\s\S]*$/u, "");
}

function proposalFor(
  proposal: SkillImprovementProposal,
  failures: readonly SkillExecutionRecord[],
): SkillImprovementProposal {
  return {
    ...proposal,
    suggestedImprovement: withoutEvidence(proposal.suggestedImprovement),
    evidence: {
      ...proposal.evidence,
      failureExamples: failures
        .filter((record) => record.recordedAt <= proposal.createdAt)
        .slice(-3)
        .map((record) => record.evidence),
    },
  };
}

/** The skills on offer are not the ones that were reviewed. */
export class SkillSourceMovedError extends Error {
  public constructor() {
    super("The skill sources changed after the review. Review the update again.");
    this.name = "SkillSourceMovedError";
  }
}

export interface SkillSourceFailure {
  readonly source: string;
  readonly message: string;
  readonly cause: unknown;
}

interface SourceCommit {
  readonly source: SkillSource;
  readonly commit: string | undefined;
}

interface SourceRead extends SourceCommit {
  readonly snapshot: SourceSnapshot;
}

interface SourceStage<T> {
  readonly ready: readonly T[];
  readonly failed: readonly SkillSourceFailure[];
}

/** Runs one step for every source. A source that fails is reported and skipped from then on. */
async function forEachSource<T extends { readonly source: SkillSource }, R>(input: {
  readonly stage: SourceStage<T>;
  readonly message: string;
  readonly step: (item: T) => Promise<R>;
}): Promise<SourceStage<R>> {
  const results = await Promise.allSettled(input.stage.ready.map(input.step));
  const ready: R[] = [];
  const failed = [...input.stage.failed];
  for (const [index, item] of input.stage.ready.entries()) {
    const result = results[index];
    if (result?.status === "fulfilled") ready.push(result.value);
    else failed.push({ source: item.source.key, message: input.message, cause: result?.reason });
  }
  return { ready, failed };
}

function combinedRevision(reads: SourceStage<SourceRead>): string {
  return contentDigest(
    [
      ...reads.ready.map((read) => `${read.source.key} ${read.snapshot.revision}`),
      ...reads.failed.map((failure) => `${failure.source} unavailable`),
    ]
      .toSorted()
      .join("\n"),
  );
}

interface SkillSyncResult {
  readonly added: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly total: number;
  readonly syncedAt: string;
  readonly failedSources: readonly SkillSourceFailure[];
}

export class FileSkillRegistry {
  readonly #root: string;
  readonly #sources: readonly SkillSource[];
  readonly #registryFile: string;
  readonly #evaluationRoot: string;
  readonly #mutations = new MutationQueue();

  public constructor(root: string) {
    this.#root = resolve(root);
    this.#sources = SKILL_SOURCES.map((source) => new SkillSource(this.#root, source));
    this.#registryFile = join(this.#root, "registry", "skills.json");
    this.#evaluationRoot = join(this.#root, "evaluations");
  }

  public async list(): Promise<SkillRegistryEntry[]> {
    return (await this.#load()).entries
      .map((entry) => this.#toPublicEntry(entry))
      .toSorted((left, right) => left.name.localeCompare(right.name));
  }

  /** Without a tenant the text of recorded failures stays hidden. */
  public async detail(id: string, tenantId?: string): Promise<SkillRegistryDetail | undefined> {
    const entry = (await this.#load()).entries.find((candidate) => candidate.id === id);
    if (entry === undefined) return undefined;
    const instructions = await this.#readContent(entry.contentPath);
    const records = await this.#readExecutionRecords(entry.id);
    const proposals = await this.#readImprovementProposals(entry.id);
    const failures = ownFailures(records, tenantId);
    return {
      ...this.#toPublicEntry(entry),
      instructions,
      performance: this.#performance(records, failures),
      proposals: proposals.map((proposal) => proposalFor(proposal, failures)),
    };
  }

  public async select(input: SkillSelectionRequest | unknown): Promise<readonly SelectedSkill[]> {
    const request = SkillSelectionRequestSchema.parse(input);
    const { entries } = await this.#load();
    return selectRegistrySkills({ registryRoot: this.#root, entries, request });
  }

  /** With an expected revision, only the update an administrator reviewed is applied. */
  public async sync(
    input: { readonly expectedRevision?: string | undefined } = {},
  ): Promise<SkillSyncResult> {
    const fetched = await this.#fetchSources();
    return this.#mutations.run(async () => {
      const reads = await this.#readSources(fetched);
      if (input.expectedRevision !== undefined && input.expectedRevision !== combinedRevision(reads)) {
        throw new SkillSourceMovedError();
      }
      return this.#synchronizeIndex(await this.#applySources(reads));
    });
  }

  public async previewSync(): Promise<{
    readonly added: number;
    readonly updated: number;
    readonly unchanged: number;
    readonly total: number;
    readonly localEnhancements: number;
    readonly sourceRevision: string;
    readonly failedSources: readonly SkillSourceFailure[];
  }> {
    const reads = await this.#readSources(await this.#fetchSources());
    const previous = await this.#readRegistry();
    const { added, updated, unchanged, entries } = this.#indexSources(previous, reads);
    return {
      added,
      updated,
      unchanged,
      total: entries.length,
      localEnhancements: localSkillIds(previous).size,
      sourceRevision: combinedRevision(reads),
      failedSources: reads.failed,
    };
  }

  public async createCustom(input: CustomSkillInput | unknown): Promise<SkillRegistryEntry> {
    const value = CustomSkillInputSchema.parse(input);
    return this.#mutations.run(() => this.#createCustom(value));
  }

  async #createCustom(value: z.infer<typeof CustomSkillInputSchema>): Promise<SkillRegistryEntry> {
    const existing = await this.#loadForMutation();
    if (existing.entries.some((entry) => entry.id === value.name)) {
      throw new Error("A skill with that name already exists.");
    }
    const content = [
      "---",
      `name: ${value.name}`,
      `description: ${value.description}`,
      "---",
      "",
      `# ${value.role}`,
      "",
      "## When to Invoke",
      ...value.triggerConditions.map((condition) => `- ${condition}`),
      "",
      "## Execution Workflow",
      value.executionWorkflow,
      "",
      "## Output Template",
      value.outputTemplate,
      "",
      "## Definition of Done",
      value.definitionOfDone,
      "",
    ].join("\n");
    const relativePath = join("custom", value.name, "SKILL.md").replaceAll("\\", "/");
    const entry = SkillRegistryEntrySchema.parse({
      id: value.name,
      name: value.role,
      role: value.role,
      description: value.description,
      triggers: [
        ...new Set([
          ...value.triggerConditions,
          ...triggerConditions({ id: value.name, description: value.description, tags: [] }),
        ]),
      ].slice(0, 40),
      category: value.category,
      phase: value.phase,
      tags: [],
      source: "custom",
      status: "draft",
      version: `local-${new Date().toISOString().slice(0, 10)}`,
      contentDigest: contentDigest(content),
      contentPath: relativePath,
      sourceUrl: "https://sisyphus.local/custom-skills",
      license: CUSTOM_SKILL_LICENSE,
      lastSyncedAt: new Date().toISOString(),
      metrics: emptyMetrics(),
    });
    await this.#publishLocalSkill({
      files: new Map([[relativePath, content]]),
      registry: { ...existing, entries: [...existing.entries, entry] },
    });
    return this.#toPublicEntry(entry);
  }

  /**
   * Lets agents use a draft. The file must still be the one that was indexed, so nobody can
   * approve instructions that were changed after the review.
   */
  public async activateCustom(id: string, tenantId?: string): Promise<SkillRegistryDetail> {
    await this.#mutations.run(async () => {
      const registry = await this.#loadForMutation();
      const entry = registry.entries.find((candidate) => candidate.id === id);
      if (entry === undefined) throw new Error("The requested skill is not in the registry.");
      if (entry.source !== "custom" || entry.status !== "draft") {
        throw new Error("Only a draft custom skill can be activated.");
      }
      if (!contentDigests(await this.#readContent(entry.contentPath)).has(entry.contentDigest)) {
        throw new Error("The skill file changed after it was saved. Create the skill again.");
      }
      await this.#writeStatus(registry, entry.id, "active");
    });
    return this.#requireDetail(id, tenantId);
  }

  public async recordExecution(
    input: SkillExecutionInput | unknown,
    tenantId?: string,
  ): Promise<void> {
    const record = SkillExecutionRecordSchema.parse({
      ...SkillExecutionInputSchema.parse(input),
      recordedAt: new Date().toISOString(),
      ...(tenantId === undefined ? {} : { tenantId }),
    });
    await this.#mutations.run(() => this.#recordExecution(record));
  }

  async #recordExecution(record: SkillExecutionRecord): Promise<void> {
    const registry = await this.#loadForMutation();
    let changed = false;
    const versionRecords = new Map<string, readonly SkillExecutionRecord[]>();
    const entries = await Promise.all(
      registry.entries.map(async (entry) => {
        if (!record.skillIds.includes(entry.id)) return entry;
        const previous = await this.#readExecutionRecords(entry.id);
        const known = previous.some(
          (candidate) =>
            candidate.executionId === record.executionId && candidate.tenantId === record.tenantId,
        );
        const records = known ? previous : [...previous, record];
        if (!known) await this.#writeExecutionRecords(entry.id, records);
        // Evidence for replaced content is kept, but it says nothing about this version.
        const digests = await this.#currentDigests(entry);
        const current = records.filter((candidate) => concernsVersion(candidate, entry.id, digests));
        // Evidence that an administrator already judged harmless cannot quarantine it again.
        const rejectedAt = latestRejection(await this.#readImprovementProposals(entry.id));
        const unjudged =
          rejectedAt === undefined
            ? current
            : current.filter((candidate) => candidate.recordedAt > rejectedAt);
        versionRecords.set(entry.id, unjudged);
        const metrics = nextMetrics({
          metrics: entry.metrics,
          records: current,
          added: !known && concernsVersion(record, entry.id, digests) ? record : undefined,
        });
        if (metrics === entry.metrics) return entry;
        changed = true;
        return SkillRegistryEntrySchema.parse({
          ...entry,
          metrics,
          status:
            entry.source === "custom" && entry.status === "draft"
              ? "draft"
              : skillNeedsImprovement(
                    rejectedAt === undefined ? metrics : unjudged.reduce(updateMetrics, emptyMetrics()),
                  )
                ? "needs-improvement"
                : "active",
        });
      }),
    );
    if (changed) await this.#write({ ...registry, entries });
    await Promise.all(
      record.skillIds.map(async (skillId) => {
        const entry = entries.find((candidate) => candidate.id === skillId);
        if (entry === undefined || entry.status !== "needs-improvement") return;
        await this.#createProposalWhenNeeded(entry, versionRecords.get(skillId) ?? []);
      }),
    );
  }

  public async resolveImprovementProposal(input: {
    readonly skillId: string;
    readonly proposalId: string;
    readonly action: "apply" | "reject";
    readonly tenantId?: string;
  }): Promise<SkillRegistryDetail> {
    const resolvedId = await this.#mutations.run(() => this.#resolveImprovementProposal(input));
    return this.#requireDetail(resolvedId, input.tenantId);
  }

  /** Returns the skill that agents use from now on. */
  async #resolveImprovementProposal(input: {
    readonly skillId: string;
    readonly proposalId: string;
    readonly action: "apply" | "reject";
  }): Promise<string> {
    const registry = await this.#loadForMutation();
    const entry = registry.entries.find((candidate) => candidate.id === input.skillId);
    if (entry === undefined) throw new Error("The requested skill is not in the registry.");
    const proposals = await this.#readImprovementProposals(entry.id);
    const proposal = proposals.find((candidate) => candidate.id === input.proposalId);
    if (proposal === undefined) throw new Error("The requested improvement proposal does not exist.");
    if (proposal.status !== "proposed") throw new Error("This improvement proposal has already been resolved.");
    const resolvedAt = new Date().toISOString();
    if (input.action === "reject") {
      // The skill comes back first: a crash in between leaves a proposal that can be rejected again.
      if (entry.status === "needs-improvement") await this.#writeStatus(registry, entry.id, "active");
      await this.#writeImprovementProposals(
        entry.id,
        proposals.map((candidate) =>
          candidate.id === proposal.id
            ? SkillImprovementProposalSchema.parse({ ...candidate, status: "rejected", resolvedAt })
            : candidate,
        ),
      );
      return entry.id;
    }

    const enhancedId = `${entry.id}-enhanced`;
    if (registry.entries.some((candidate) => candidate.id === enhancedId)) {
      throw new Error("An enhanced version already exists for this skill.");
    }
    const original = await this.#readContent(entry.contentPath);
    const enhancement = [
      "",
      "## Local Improvement (human approved)",
      "",
      withoutEvidence(proposal.suggestedImprovement),
      "",
      "### Evidence context",
      "",
      `This local enhancement was approved after ${proposal.evidence.failureCount} verified failures across ${proposal.evidence.executionCount} recorded executions. It does not change the original upstream skill.`,
      "",
    ].join("\n");
    const content = `${original.trimEnd()}\n${enhancement}`;
    const relativePath = join("enhanced", entry.id, "SKILL.md").replaceAll("\\", "/");
    const files = new Map([[relativePath, content]]);
    const licensePath = this.#licensePath(entry);
    if (licensePath !== undefined) {
      files.set(
        join("enhanced", entry.id, "LICENSE").replaceAll("\\", "/"),
        await this.#readContent(licensePath),
      );
    }
    const enhanced = SkillRegistryEntrySchema.parse({
      ...entry,
      id: enhancedId,
      source: "enhanced",
      baseSkillId: entry.id,
      status: "active",
      version: `${entry.version}+enhanced.${contentDigest(content).slice(0, 10)}`,
      contentDigest: contentDigest(content),
      contentPath: relativePath,
      lastSyncedAt: resolvedAt,
      metrics: emptyMetrics(),
    });
    await this.#publishLocalSkill({
      files,
      registry: { ...registry, entries: [...registry.entries, enhanced] },
    });
    await this.#writeImprovementProposals(
      entry.id,
      proposals.map((candidate) =>
        candidate.id === proposal.id
          ? SkillImprovementProposalSchema.parse({ ...candidate, status: "applied", resolvedAt })
          : candidate,
      ),
    );
    return enhanced.id;
  }

  async #requireDetail(id: string, tenantId: string | undefined): Promise<SkillRegistryDetail> {
    const detail = await this.detail(id, tenantId);
    if (detail === undefined) throw new Error("The saved skill could not be read back.");
    return detail;
  }

  async #writeStatus(
    registry: SkillRegistryFile,
    id: string,
    status: SkillRegistryEntry["status"],
  ): Promise<void> {
    await this.#write({
      ...registry,
      entries: registry.entries.map((entry) => (entry.id === id ? { ...entry, status } : entry)),
    });
  }

  /** An enhanced copy carries the notice of the project its text came from. */
  #licensePath(entry: SkillRegistryEntry): string | undefined {
    if (entry.license === CUSTOM_SKILL_LICENSE) return undefined;
    if (entry.source === "enhanced") return join(dirname(entry.contentPath), "LICENSE");
    const source = this.#sources.find((candidate) => candidate.owns(entry.contentPath));
    return source === undefined ? undefined : join("sources", source.key, "LICENSE");
  }

  /**
   * Reads never write by themselves. The first index build and the repair of an interrupted
   * write wait their turn, so they cannot overwrite a change that is being saved.
   */
  async #load(): Promise<SkillRegistryFile> {
    const { registry, recovered } = await this.#readRegistryDocument();
    return registry.entries.length === 0 || recovered
      ? this.#mutations.run(() => this.#loadForMutation())
      : registry;
  }

  /** Must run inside the mutation queue. */
  async #loadForMutation(): Promise<SkillRegistryFile> {
    const { registry, recovered } = await this.#readRegistryDocument();
    if (registry.entries.length === 0) {
      await this.#synchronizeIndex(await this.#readSources(await this.#installedSources()));
      return this.#readRegistry();
    }
    if (recovered) await this.#write(registry);
    return registry;
  }

  async #readContent(path: string): Promise<string> {
    return readContainedFile(this.#root, path);
  }

  async #currentDigests(entry: SkillRegistryEntry): Promise<ReadonlySet<string>> {
    const content = await this.#readContent(entry.contentPath).catch(() => undefined);
    return new Set([
      entry.contentDigest,
      ...(content === undefined ? [] : contentDigests(content)),
    ]);
  }

  /** Removes the new files again when the index cannot be saved, so the action can be retried. */
  async #publishLocalSkill(input: {
    readonly files: ReadonlyMap<string, string>;
    readonly registry: SkillRegistryFile;
  }): Promise<void> {
    const written: string[] = [];
    try {
      for (const [path, content] of input.files) {
        const target = containedPath(this.#root, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, { encoding: "utf8", flag: "wx" });
        written.push(target);
      }
      await this.#write(input.registry);
    } catch (cause: unknown) {
      await Promise.all(written.map((target) => rm(target, { force: true })));
      throw cause;
    }
  }

  /** A source that was indexed before but is gone now still counts, so its loss is reported. */
  async #installedSources(): Promise<SourceStage<SourceCommit>> {
    const { entries } = await this.#readRegistry();
    const installed = await Promise.all(
      this.#sources.map(
        async (source) =>
          (await source.isInstalled()) || entries.some((entry) => source.owns(entry.contentPath)),
      ),
    );
    const ready = this.#sources
      .filter((_, index) => installed[index])
      .map((source) => ({ source, commit: undefined }));
    if (ready.length === 0) throw new Error("No skill source is installed.");
    return { ready, failed: [] };
  }

  async #fetchSources(): Promise<SourceStage<SourceCommit>> {
    return forEachSource({
      stage: await this.#installedSources(),
      message: "The source could not be checked for updates.",
      step: async ({ source }) => ({ source, commit: await source.fetchCommit() }),
    });
  }

  async #readSources(stage: SourceStage<SourceCommit>): Promise<SourceStage<SourceRead>> {
    const reads = await forEachSource({
      stage,
      message: "The source files are missing or invalid.",
      step: async ({ source, commit }) => ({ source, commit, snapshot: await source.read(commit) }),
    });
    const [firstFailure] = reads.failed;
    if (reads.ready.length === 0 && firstFailure !== undefined) throw firstFailure.cause;
    return reads;
  }

  /** Moves checkouts to the commit that was read, and then uses exactly those files. */
  async #applySources(stage: SourceStage<SourceRead>): Promise<SourceStage<SourceRead>> {
    return forEachSource({
      stage,
      message: "The source could not be moved to the reviewed version.",
      step: async (read) => {
        if (read.commit === undefined) return read;
        await read.source.applyCommit(read.commit);
        const snapshot = await read.source.read();
        if (snapshot.revision !== read.snapshot.revision) {
          throw new Error(`The ${read.source.key} skill source contains local changes.`);
        }
        return { ...read, snapshot };
      },
    });
  }

  #indexSources(
    previous: SkillRegistryFile,
    reads: SourceStage<SourceRead>,
  ): {
    readonly added: number;
    readonly updated: number;
    readonly unchanged: number;
    readonly syncedAt: string;
    readonly entries: readonly SkillRegistryEntry[];
  } {
    const syncedAt = new Date().toISOString();
    const taken = new Set(localSkillIds(previous));
    const entries: SkillRegistryEntry[] = [];
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    for (const { snapshot } of reads.ready) {
      for (const skill of snapshot.skills) {
        if (taken.has(skill.id)) continue;
        taken.add(skill.id);
        const old = previous.entries.find(
          (entry) => entry.id === skill.id && entry.source === "upstream",
        );
        // A quarantine and its evidence belong to one version. New content starts clean.
        const sameVersion =
          old !== undefined && contentDigests(skill.content).has(old.contentDigest) ? old : undefined;
        if (old === undefined) added += 1;
        else if (sameVersion !== undefined) unchanged += 1;
        else updated += 1;
        entries.push(
          SkillRegistryEntrySchema.parse({
            id: skill.id,
            name: skill.title,
            role: skill.title,
            description: skill.description,
            triggers: triggerConditions(skill),
            category: skill.category,
            phase: skill.phase,
            tags: skill.tags,
            source: "upstream",
            status: sameVersion?.status === "needs-improvement" ? "needs-improvement" : "active",
            version: snapshot.version,
            contentDigest: contentDigest(skill.content),
            contentPath: skill.contentPath,
            sourceUrl: snapshot.repository,
            license: snapshot.license,
            lastSyncedAt: syncedAt,
            metrics: sameVersion?.metrics ?? emptyMetrics(),
          }),
        );
      }
    }
    return { added, updated, unchanged, syncedAt, entries };
  }

  async #synchronizeIndex(reads: SourceStage<SourceRead>): Promise<SkillSyncResult> {
    const previous = await this.#readRegistry();
    const { added, updated, unchanged, syncedAt, entries } = this.#indexSources(previous, reads);
    const known = new Set(entries.map((entry) => entry.id));
    // The skills of a source that could not be read stay as they were.
    const unread = previous.entries.filter(
      (entry) =>
        entry.source === "upstream" &&
        !known.has(entry.id) &&
        reads.failed.some((failure) => entry.contentPath.startsWith(`sources/${failure.source}/`)),
    );
    await this.#write({
      sourceRevision: combinedRevision(reads),
      syncedAt,
      entries: [
        ...entries,
        ...unread,
        ...previous.entries.filter((entry) => entry.source !== "upstream"),
      ],
    });
    return {
      added,
      updated,
      unchanged,
      total: entries.length,
      syncedAt,
      failedSources: reads.failed,
    };
  }

  #performance(
    records: readonly SkillExecutionRecord[],
    failures: readonly SkillExecutionRecord[],
  ): SkillPerformance {
    const byModel = new Map<string, { executions: number; successes: number }>();
    for (const record of records) {
      const summary = byModel.get(record.model) ?? { executions: 0, successes: 0 };
      summary.executions += 1;
      summary.successes += record.outcome === "passed" ? 1 : 0;
      byModel.set(record.model, summary);
    }
    return {
      trend: records.slice(-10).map((record) => Math.round(record.score.total)),
      compatibility: [...byModel.entries()]
        .map(([model, value]) => ({
          model,
          executions: value.executions,
          successRate: Math.round((value.successes / value.executions) * 100),
        }))
        .toSorted((left, right) => right.successRate - left.successRate || right.executions - left.executions),
      recentFailures: failures
        .slice(-5)
        .toReversed()
        .map((record) => ({
          executionId: record.executionId,
          requirementId: record.requirementId,
          model: record.model,
          evidence: record.evidence,
          recordedAt: record.recordedAt,
        })),
    };
  }

  async #createProposalWhenNeeded(
    entry: SkillRegistryEntry,
    records: readonly SkillExecutionRecord[],
  ): Promise<void> {
    const proposals = await this.#readImprovementProposals(entry.id);
    if (proposals.some((proposal) => proposal.status === "proposed")) return;
    const failures = records.filter((record) => record.outcome === "failed");
    const failureRate = failures.length / records.length;
    if (records.length < 3 || failures.length < 2 || failureRate < 0.25) return;
    const confidence = failures.length >= 4 && failureRate >= 0.5 ? "high" : "medium";
    const proposal = SkillImprovementProposalSchema.parse({
      id: `proposal-${contentDigest(`${entry.id}\u0000${proposals.length}\u0000${records.length}\u0000${failures.length}`).slice(0, 16)}`,
      skillId: entry.id,
      status: "proposed",
      observedIssue: `Repeated verified failures were recorded while ${entry.name} was selected (${failures.length} of ${records.length} executions).`,
      evidence: {
        executionCount: records.length,
        failureCount: failures.length,
        // Filled in for each reader from its own execution records.
        failureExamples: [],
      },
      suggestedImprovement: "Add an explicit verification checkpoint to the execution workflow: before completion, inspect the relevant acceptance contract and validate the affected behavior.",
      expectedImpact: "Make the recurring verification step explicit for future agents and reduce repeat failures without changing the upstream source.",
      confidence,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    });
    await this.#writeImprovementProposals(entry.id, [...proposals, proposal]);
  }

  async #writeExecutionRecords(
    skillId: string,
    records: readonly SkillExecutionRecord[],
  ): Promise<void> {
    await mkdir(join(this.#evaluationRoot, skillId), { recursive: true });
    await writeJsonAtomically(join(this.#evaluationRoot, skillId, "results.json"), records);
  }

  async #readImprovementProposals(
    skillId: string,
  ): Promise<readonly SkillImprovementProposal[]> {
    try {
      const file = join(this.#evaluationRoot, skillId, "proposals.json");
      const document = await readJsonDocument(file);
      return z.array(SkillImprovementProposalSchema).parse(document.value);
    } catch (cause: unknown) {
      if (isMissingFile(cause)) return [];
      throw cause;
    }
  }

  async #writeImprovementProposals(
    skillId: string,
    proposals: readonly SkillImprovementProposal[],
  ): Promise<void> {
    await mkdir(join(this.#evaluationRoot, skillId), { recursive: true });
    await writeJsonAtomically(join(this.#evaluationRoot, skillId, "proposals.json"), proposals);
  }

  async #readExecutionRecords(
    skillId: string,
  ): Promise<readonly SkillExecutionRecord[]> {
    try {
      const file = join(this.#evaluationRoot, skillId, "results.json");
      const document = await readJsonDocument(file);
      return z.array(SkillExecutionRecordSchema).parse(document.value);
    } catch (cause: unknown) {
      if (isMissingFile(cause)) return [];
      throw cause;
    }
  }

  async #readRegistry(): Promise<SkillRegistryFile> {
    return (await this.#readRegistryDocument()).registry;
  }

  async #readRegistryDocument(): Promise<{
    readonly registry: SkillRegistryFile;
    readonly recovered: boolean;
  }> {
    try {
      const document = await readJsonDocument(this.#registryFile);
      return {
        registry: SkillRegistryFileSchema.parse(document.value),
        recovered: document.recovered,
      };
    } catch (cause: unknown) {
      if (isMissingFile(cause)) {
        return {
          registry: { sourceRevision: null, syncedAt: null, entries: [] },
          recovered: false,
        };
      }
      throw cause;
    }
  }

  async #write(value: SkillRegistryFile): Promise<void> {
    await mkdir(join(this.#root, "registry"), { recursive: true });
    await writeJsonAtomically(this.#registryFile, value);
  }

  #toPublicEntry(entry: SkillRegistryEntry): SkillRegistryEntry {
    const {
      contentPath: _contentPath,
      metrics: {
        totalRetries: _totalRetries,
        totalExecutionMs: _totalExecutionMs,
        totalScore: _totalScore,
        ...metrics
      },
      ...publicEntry
    } = entry;
    return { ...publicEntry, metrics } as SkillRegistryEntry;
  }
}
