import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { z } from "zod";

import { createInMemorySkillCatalog } from "./catalog.js";

export const SkillRegistryMetricsSchema = z
  .object({
    executions: z.number().int().nonnegative(),
    failures: z.number().int().nonnegative(),
    successRate: z.number().min(0).max(100).nullable(),
    averageRetries: z.number().nonnegative().nullable(),
    averageExecutionMs: z.number().nonnegative().nullable(),
    lastEvaluatedAt: z.string().datetime().nullable(),
    averageScore: z.number().min(0).max(100).nullable().default(null),
    totalRetries: z.number().int().nonnegative(),
    totalExecutionMs: z.number().int().nonnegative(),
    totalScore: z.number().nonnegative().default(0),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.failures > value.executions) {
      context.addIssue({
        code: "custom",
        path: ["failures"],
        message: "failures cannot exceed executions",
      });
    }
  });
export type SkillRegistryMetrics = z.infer<typeof SkillRegistryMetricsSchema>;

export const SkillRegistryEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/u),
    name: z.string().min(1),
    role: z.string().min(1),
    description: z.string().min(1),
    triggers: z.array(z.string().min(1)).min(1).max(40),
    category: z.string().min(1),
    phase: z.string().min(1),
    tags: z.array(z.string()).max(40),
    source: z.enum(["upstream", "enhanced", "custom"]),
    baseSkillId: z.string().regex(/^[a-z0-9-]+$/u).nullable().default(null),
    status: z.enum(["active", "needs-improvement", "draft"]),
    version: z.string().min(1),
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    contentPath: z.string().min(1),
    sourceUrl: z.string().url(),
    license: z.string().min(1),
    lastSyncedAt: z.string().datetime(),
    metrics: SkillRegistryMetricsSchema,
  })
  .strict();
export type SkillRegistryEntry = z.infer<typeof SkillRegistryEntrySchema>;

export const SkillRegistryFileSchema = z
  .object({
    sourceRevision: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
    syncedAt: z.string().datetime().nullable(),
    entries: z.array(SkillRegistryEntrySchema),
  })
  .strict();
export type SkillRegistryFile = z.infer<typeof SkillRegistryFileSchema>;

export const SkillSelectionRequestSchema = z
  .object({
    request: z.string().trim().min(20).max(4_000),
    role: z.string().trim().min(2).max(80),
    phase: z.enum(["build", "review"]),
    limit: z.number().int().min(1).max(4).default(3),
  })
  .strict();
export type SkillSelectionRequest = z.infer<typeof SkillSelectionRequestSchema>;

const MAXIMUM_INSTRUCTION_LENGTH = 300_000;

export const SelectedSkillSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/u),
    name: z.string().min(1),
    description: z.string().min(1),
    skillVersionId: z.string().min(1),
    stableVersionKey: z.string().min(1),
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    instructions: z.string().min(1).max(MAXIMUM_INSTRUCTION_LENGTH),
  })
  .strict();
export type SelectedSkill = z.infer<typeof SelectedSkillSchema>;

export function contentDigest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** A checkout may rewrite line endings, which does not make it another skill version. */
export function contentDigests(content: string): ReadonlySet<string> {
  const unixContent = content.replaceAll("\r\n", "\n");
  return new Set([
    contentDigest(content),
    contentDigest(unixContent),
    contentDigest(unixContent.replaceAll("\n", "\r\n")),
  ]);
}

export function containedPath(root: string, path: string): string {
  const candidate = resolve(root, path);
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    throw new Error("A skill source path escaped the registry root.");
  }
  return candidate;
}

/** Resolves symbolic links, because the upstream repository decides what its files point to. */
export async function readContainedFile(root: string, path: string): Promise<string> {
  const absoluteRoot = resolve(root);
  const [realRoot, target] = await Promise.all([
    realpath(absoluteRoot),
    realpath(containedPath(absoluteRoot, path)),
  ]);
  return readFile(containedPath(realRoot, target), "utf8");
}

// Words that appear in almost every request or skill and name no subject.
const COMMON_WORDS = new Set(
  `a about above add after against agent all also always an and any app application are as at be
  before below best between both build builder building but by can change changing check code
  complete correct could create current customer data deliver dev develop developer developing
  development do does done each engineer engineering ensure every exist existing expert feature
  file fix for from full function get give good great guide handle has have high how if
  implement implementation implementer implementing important improve in include into is it item
  its keep let like list make manage many may more most must need new no not of on one only open
  or other our out over owner page part pattern per phase possible practice production project
  proper provide quality real request require requirement result return role run safe same see
  senior service set should show skill so some software specialist standard step such support
  sure system task team than that the their them then there these they thing this those through
  time to tool two under up update us use user using value verify version via want way we web
  well were what when where which while who will with without work workflow write writing you
  your enhanced acceptance criteria`.split(/\s+/u),
);

/** Parts of a job title that do not tell one agent from another. */
const TITLE_WORDS = new Set(
  "agent builder code developer engineer expert implementer lead senior software specialist web".split(" "),
);

/** Spellings of one subject. Both sides of a comparison go through this list. */
const SUBJECT_SPELLINGS: ReadonlyMap<string, string> = new Map(Object.entries({
  accessibility: "a11y",
  accessible: "a11y",
  wcag: "a11y",
  endpoint: "api",
  restful: "rest",
  route: "api",
  authentication: "auth",
  authenticate: "auth",
  authorization: "auth",
  login: "auth",
  signin: "auth",
  jwt: "auth",
  oauth: "auth",
  auditor: "audit",
  auditing: "audit",
  audit: "review",
  reviewer: "review",
  reviewing: "review",
  cached: "caching",
  cache: "caching",
  containerize: "docker",
  containerise: "docker",
  container: "docker",
  dockerfile: "docker",
  db: "database",
  debug: "debugger",
  debugging: "debugger",
  deploy: "deployment",
  deploying: "deployment",
  deployed: "deployment",
  documentation: "docs",
  document: "docs",
  doc: "docs",
  handling: "handle",
  indexing: "index",
  indices: "index",
  js: "javascript",
  k8s: "kubernetes",
  migrate: "migration",
  migrating: "migration",
  mock: "mocking",
  node: "nodejs",
  optimise: "optimization",
  optimize: "optimization",
  optimisation: "optimization",
  optimizer: "optimization",
  perf: "performance",
  postgresql: "postgres",
  psql: "postgres",
  py: "python",
  refactor: "refactoring",
  retry: "retries",
  secure: "security",
  slow: "optimization",
  slower: "optimization",
  faster: "optimization",
  vulnerability: "security",
  tester: "test",
  testing: "test",
  tested: "test",
  ts: "typescript",
  tsx: "react",
  jsx: "react",
  validate: "validation",
  validating: "validation",
}));

const UNCHANGED_PLURALS = new Set(["aws", "devops", "kubernetes", "postgres"]);

function canonicalWord(word: string): string {
  const base = singular(word);
  const spelling = SUBJECT_SPELLINGS.get(word) ?? SUBJECT_SPELLINGS.get(base) ?? base;
  return SUBJECT_SPELLINGS.get(spelling) ?? spelling;
}

function singular(word: string): string {
  if (UNCHANGED_PLURALS.has(word) || /(?:ss|us|is|js)$/u.test(word)) return word;
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  return word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word;
}

function words(text: string): readonly string[] {
  const normalized = text
    .toLowerCase()
    .replaceAll(/\bfront[ -]end\b/gu, "frontend")
    .replaceAll(/\bback[ -]end\b/gu, "backend")
    .replaceAll(/\bfull[ -]?stack\b/gu, "fullstack")
    .replaceAll(/\bend[ -]to[ -]end\b/gu, "e2e")
    .replaceAll(/\bci\s*\/\s*cd\b/gu, "cicd")
    .replaceAll(/\b(next|node)\.js\b/gu, "$1js");
  return (normalized.match(/[a-z0-9]{2,}/gu) ?? []).map(canonicalWord);
}

function namesSubject(word: string): boolean {
  return !COMMON_WORDS.has(word);
}

/** "Go" is a language in "a Go service" and a verb in "Go to the page". */
function namesGoLanguage(text: string): boolean {
  const particles = "to|through|back|ahead|over|into|live|on|up|down|with|and|for|beyond|from|directly";
  return (
    new RegExp(`\\bGo\\b(?!\\s+(?:${particles})\\b)`, "u").test(text) ||
    /\bgolang\b|\bgo\.mod\b|\.go\b/iu.test(text) ||
    /\bgo (?:service|microservice|module|package|code|handler|server|api|backend|binary|cli|program|project|tests?)\b/iu.test(text)
  );
}

function requestWords(text: string): ReadonlySet<string> {
  const found = new Set(words(text));
  found.delete("go");
  if (namesGoLanguage(text)) found.add("golang");
  return found;
}

function subjectWords(text: string): readonly string[] {
  return words(text).map((word) => (word === "go" ? "golang" : word));
}

type Domain = "frontend" | "backend" | "database" | "infrastructure" | "test" | "security";

const DOMAIN_SUBJECTS: Readonly<Record<Domain, ReadonlySet<string>>> = {
  frontend: new Set(["frontend", "react", "ui", "ux", "css", "a11y", "nextjs", "typescript"]),
  backend: new Set(["backend", "api", "rest", "nodejs", "express", "typescript", "python", "golang", "java", "mcp"]),
  database: new Set(["database", "sql", "postgres", "migration", "mongodb", "etl"]),
  infrastructure: new Set(["docker", "kubernetes", "cicd", "terraform", "deployment", "devops"]),
  test: new Set(["test", "qa", "e2e", "playwright", "regression"]),
  security: new Set(["security", "owasp", "auth"]),
};

const DOMAINS = Object.keys(DOMAIN_SUBJECTS) as readonly Domain[];

interface RoleProfile {
  readonly pattern: RegExp;
  /** Subjects this role needs even when the request does not name them, one list per profession. */
  readonly professions: readonly (readonly string[])[];
  readonly domains: readonly Domain[];
}

const ROLE_PROFILES: readonly RoleProfile[] = [
  { pattern: /^fullstack$/u, professions: [["frontend"], ["backend"]], domains: ["frontend", "backend", "database"] },
  { pattern: /^(?:frontend|ui|ux|visual)$/u, professions: [["frontend", "ui"]], domains: ["frontend"] },
  { pattern: /^a11y$/u, professions: [["a11y"]], domains: ["frontend"] },
  { pattern: /^(?:backend|api|server)$/u, professions: [["backend", "api"]], domains: ["backend", "database", "security"] },
  { pattern: /^(?:database|sql|postgres)$/u, professions: [["database", "sql"]], domains: ["database"] },
  { pattern: /^(?:qa|test)$/u, professions: [["test", "qa"]], domains: ["test"] },
  { pattern: /^security$/u, professions: [["security"]], domains: ["security"] },
  { pattern: /^auth$/u, professions: [["auth", "security"]], domains: ["security", "backend"] },
  {
    pattern: /^(?:devops|cloud|deployment|infrastructure|infra|sre)$/u,
    professions: [["devops", "deployment"]],
    domains: ["infrastructure"],
  },
];

interface SkillSubject {
  readonly key: string;
  readonly words: readonly string[];
  readonly weight: number;
}

interface SkillProfile {
  readonly entry: SkillRegistryEntry;
  readonly subjects: readonly SkillSubject[];
  readonly descriptionWords: ReadonlySet<string>;
}

// The endings that say what kind of skill it is, not what it is about.
const IDENTIFIER_ENDINGS = new Set([
  "pattern",
  "development",
  "dev",
  "developer",
  "engineer",
  "builder",
  "enhanced",
]);

/** The subjects a skill declares: its identifier, tags, category and an operator's own triggers. */
function skillSubjects(entry: SkillRegistryEntry): readonly SkillSubject[] {
  const subjects = new Map<string, SkillSubject>();
  // A tag such as "page-objects" is one subject. The word "page" alone does not name it.
  const add = (parts: readonly string[], weight: number): void => {
    const [first, ...others] = [...new Set(parts)].toSorted();
    if (first === undefined) return;
    const key = [first, ...others].join("+");
    if ((subjects.get(key)?.weight ?? 0) >= weight) return;
    subjects.set(key, { key, words: [first, ...others], weight });
  };
  add(
    subjectWords(entry.id.replace(/^ecc-/u, "")).filter((word) => !IDENTIFIER_ENDINGS.has(word)),
    5,
  );
  for (const tag of entry.tags) add(subjectWords(tag), 3);
  add(subjectWords(entry.category).filter(namesSubject), 1);
  if (entry.source === "custom") {
    for (const word of subjectWords(entry.role).filter(namesSubject)) add([word], 2);
    for (const word of entry.triggers.flatMap(subjectWords).filter(namesSubject)) add([word], 1);
  }
  return [...subjects.values()];
}

function skillProfile(entry: SkillRegistryEntry): SkillProfile {
  return {
    entry,
    subjects: skillSubjects(entry),
    descriptionWords: new Set(subjectWords(entry.description).filter(namesSubject)),
  };
}

interface ScoredSubject extends SkillSubject {
  /** How much of the skill is about this subject. */
  readonly strength: number;
  readonly value: number;
}

interface Candidate {
  readonly entry: SkillRegistryEntry;
  readonly matched: readonly ScoredSubject[];
  readonly descriptionValue: number;
  readonly factor: number;
}

// Points a skill keeps for a subject that an already chosen skill covers.
const REPEATED_SUBJECT = 0.35;
// Points left for a skill of another profession, for example Postgres for a frontend engineer.
const OTHER_DOMAIN = 0.1;
// A skill must add at least this share of what the best one offers.
const MINIMUM_SHARE = 0.45;

function roleProfiles(role: ReadonlySet<string>): readonly RoleProfile[] {
  return ROLE_PROFILES.filter((profile) => [...role].some((word) => profile.pattern.test(word)));
}

function phaseFactor(phase: string, wanted: SkillSelectionRequest["phase"], testing: boolean): number {
  switch (phase.toLowerCase()) {
    case "build":
      return wanted === "build" ? 1 : 0.8;
    case "test":
      return wanted === "review" || testing ? 1.1 : 0.7;
    case "review":
      return wanted === "review" ? 1.2 : 0.7;
    default:
      // Planning, release and reflection skills rarely help an agent that edits or reviews files.
      return 0.5;
  }
}

/** The share of a skill that belongs to the work of the role. */
function domainFactor(subjects: readonly SkillSubject[], domains: ReadonlySet<Domain>): number {
  if (domains.size === 0) return 1;
  const belongsTo = (subject: SkillSubject, domain: Domain): boolean =>
    subject.words.some((word) => DOMAIN_SUBJECTS[domain].has(word));
  const professional = subjects.filter((subject) => DOMAINS.some((domain) => belongsTo(subject, domain)));
  if (professional.length === 0) return 1;
  const total = professional.reduce((sum, subject) => sum + subject.weight, 0);
  const own = professional
    .filter((subject) => [...domains].some((domain) => belongsTo(subject, domain)))
    .reduce((sum, subject) => sum + subject.weight, 0);
  return OTHER_DOMAIN + (1 - OTHER_DOMAIN) * (own / total);
}

/**
 * Compares the subjects a skill declares with the subjects the role and the request name.
 * Rare subjects count more than common ones. The description only supports a declared
 * subject, so a long text cannot win by containing more words.
 */
function scoreCandidates(
  entries: readonly SkillRegistryEntry[],
  request: Pick<SkillSelectionRequest, "request" | "role" | "phase">,
): readonly Candidate[] {
  const profiles = entries.map(skillProfile);
  const rarity = (matching: number): number => Math.log(1 + profiles.length / matching);
  const averageSubjects =
    profiles.reduce((total, profile) => total + profile.subjects.length, 0) / Math.max(profiles.length, 1);
  const subjectUse = new Map<string, number>();
  const descriptionUse = new Map<string, number>();
  for (const profile of profiles) {
    for (const { key } of profile.subjects) subjectUse.set(key, (subjectUse.get(key) ?? 0) + 1);
    for (const word of profile.descriptionWords) {
      descriptionUse.set(word, (descriptionUse.get(word) ?? 0) + 1);
    }
  }

  const requested = requestWords(request.request);
  const roleWords = subjectWords(request.role).filter((word) => !TITLE_WORDS.has(word));
  // An "accessibility reviewer" is there for accessibility. The phase already says it is a review.
  const specialties = roleWords.filter((word) => word !== "review");
  const roleSubjects = new Set(specialties.length === 0 ? roleWords : specialties);
  const roles = roleProfiles(roleSubjects);
  const focus = new Set([...roleSubjects, ...roles.flatMap((role) => role.professions.flat())]);
  const domains = new Set(roles.flatMap((role) => role.domains));
  const testing = domains.has("test");

  return profiles.flatMap((profile) => {
    // A skill about one thing helps more with it than a skill that also lists six others.
    const depth = 1 / (0.6 + (0.4 * profile.subjects.length) / averageSubjects);
    const fromRole: ScoredSubject[] = [];
    const matched = profile.subjects.flatMap((subject): readonly ScoredSubject[] => {
      const relevant = subject.words.every((word) => requested.has(word) || focus.has(word));
      // The task says more about the skill it needs than the title of the agent does.
      const named =
        subject.words.every((word) => requested.has(word)) && subject.words.some(namesSubject);
      const byRole = subject.words.some((word) => focus.has(word));
      if (!relevant || !(named || byRole)) return [];
      const emphasis = named ? (byRole ? 2 : 1.5) : 1;
      const strength = subject.weight * depth;
      const scored = {
        ...subject,
        strength,
        value: strength * emphasis * rarity(subjectUse.get(subject.key) ?? 1),
      };
      if (named) return [scored];
      fromRole.push(scored);
      return [];
    });
    // "frontend" and "ui" describe one role, so a skill that lists both fits it only once.
    const [bestFromRole] = fromRole.toSorted((left, right) => right.value - left.value);
    if (bestFromRole !== undefined) matched.push(bestFromRole);
    if (matched.length === 0) return [];
    const declared = matched.reduce((total, subject) => total + subject.value, 0);
    const supporting = [...profile.descriptionWords].filter((word) => requested.has(word));
    const support =
      supporting.reduce((total, word) => total + rarity(descriptionUse.get(word) ?? 1), 0) /
      Math.sqrt(Math.max(profile.descriptionWords.size, 16) / 16);
    return [
      {
        entry: profile.entry,
        matched,
        descriptionValue: Math.min(support, declared / 2),
        factor: phaseFactor(profile.entry.phase, request.phase, testing) * domainFactor(profile.subjects, domains),
      },
    ];
  });
}

/** What a skill still adds when the chosen skills already cover some of its subjects. */
function candidateValue(candidate: Candidate, covered: ReadonlyMap<string, number>): number {
  const declared = candidate.matched.reduce((total, subject) => {
    const missing = 1 - (covered.get(subject.key) ?? 0) / subject.strength;
    return total + subject.value * Math.max(missing, REPEATED_SUBJECT);
  }, 0);
  return (declared + candidate.descriptionValue) * candidate.factor;
}

function selectableEntries(
  entries: readonly SkillRegistryEntry[],
  exclude: readonly string[],
): readonly SkillRegistryEntry[] {
  const enhancedBases = new Set(
    entries
      .filter((entry) => entry.source === "enhanced" && entry.status === "active")
      .map((entry) => entry.baseSkillId),
  );
  return entries.filter(
    (entry) =>
      entry.status === "active" &&
      !exclude.includes(entry.id) &&
      (entry.source !== "upstream" || !enhancedBases.has(entry.id)),
  );
}

/**
 * Picks the best skill, then skills that add something the chosen ones do not cover.
 * It stops early instead of filling the list, because every skill costs the agent context.
 */
export async function chooseSkills(input: {
  readonly entries: readonly SkillRegistryEntry[];
  readonly request: SkillSelectionRequest;
  readonly exclude?: readonly string[];
  /** Returns nothing for a skill that cannot be used, so the next best one is tried. */
  readonly load: (entry: SkillRegistryEntry) => Promise<string | undefined>;
}): Promise<readonly { readonly entry: SkillRegistryEntry; readonly instructions: string }[]> {
  let candidates = scoreCandidates(selectableEntries(input.entries, input.exclude ?? []), input.request);
  const professions = roleProfiles(new Set(subjectWords(input.request.role))).flatMap(
    (role) => role.professions,
  );
  const covered = new Map<string, number>();
  const chosen: { entry: SkillRegistryEntry; instructions: string }[] = [];
  let minimum = 0;
  while (chosen.length < input.request.limit) {
    const best = candidates
      .map((candidate) => ({ candidate, value: candidateValue(candidate, covered) }))
      .toSorted(
        (left, right) =>
          right.value - left.value ||
          (left.candidate.entry.id < right.candidate.entry.id ? -1 : 1),
      )[0];
    if (best === undefined || best.value < minimum) break;
    candidates = candidates.filter((candidate) => candidate !== best.candidate);
    const instructions = await input.load(best.candidate.entry);
    if (instructions === undefined) continue;
    if (chosen.length === 0) minimum = best.value * MINIMUM_SHARE;
    chosen.push({ entry: best.candidate.entry, instructions });
    for (const subject of best.candidate.matched) {
      covered.set(subject.key, Math.max(covered.get(subject.key) ?? 0, subject.strength));
      // One skill for the profession is enough. Others need a subject from the task.
      const profession = professions.find((subjects) => subjects.includes(subject.key)) ?? [];
      for (const key of profession) covered.set(key, Number.POSITIVE_INFINITY);
    }
  }
  return chosen;
}

/** Reads a skill only when it is still the version that was indexed. */
async function readIndexedSkill(root: string, entry: SkillRegistryEntry): Promise<string | undefined> {
  const content = await readContainedFile(root, entry.contentPath).catch(() => undefined);
  if (content === undefined || content.length === 0 || content.length > MAXIMUM_INSTRUCTION_LENGTH) {
    return undefined;
  }
  return contentDigests(content).has(entry.contentDigest) ? content : undefined;
}

export async function selectRegistrySkills(input: {
  readonly registryRoot: string;
  readonly entries: readonly SkillRegistryEntry[];
  readonly request: SkillSelectionRequest;
  readonly exclude?: readonly string[];
}): Promise<readonly SelectedSkill[]> {
  const root = resolve(input.registryRoot);
  const chosen = await chooseSkills({
    entries: input.entries,
    request: input.request,
    ...(input.exclude === undefined ? {} : { exclude: input.exclude }),
    load: (entry) => readIndexedSkill(root, entry),
  });
  const catalog = createInMemorySkillCatalog();
  return chosen.map(({ entry, instructions }) => {
    const { version } = catalog.importSkill({
      skillId: entry.id,
      displayName: entry.name,
      description: entry.description,
      canonicalContent: instructions,
      source: { kind: "file", path: containedPath(root, entry.contentPath) },
      triggers: entry.triggers.map((pattern) => ({ kind: "contains" as const, pattern })),
    });
    return SelectedSkillSchema.parse({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      skillVersionId: version.skillVersionId,
      stableVersionKey: version.stableVersionKey,
      contentHash: version.contentHash,
      instructions,
    });
  });
}

/** Selects skills straight from the registry folder, for a caller that runs without the API. */
export async function selectLocalSkills(input: {
  readonly registryRoot: string;
  readonly role: string;
  readonly phase: "build" | "review";
  readonly request: string;
  readonly limit: number;
  readonly exclude?: readonly string[];
}): Promise<
  readonly {
    readonly id: string;
    readonly name: string;
    readonly skillVersionId: string;
    readonly contentHash: string;
    readonly instructions: string;
  }[]
> {
  const { registryRoot, exclude, ...selection } = input;
  const request = SkillSelectionRequestSchema.parse(selection);
  const text = await readFile(join(registryRoot, "registry", "skills.json"), "utf8");
  const registry = SkillRegistryFileSchema.parse(JSON.parse(text));
  const selected = await selectRegistrySkills({
    registryRoot,
    entries: registry.entries,
    request,
    ...(exclude === undefined ? {} : { exclude }),
  });
  return selected.map(({ id, name, skillVersionId, contentHash, instructions }) => ({
    id,
    name,
    skillVersionId,
    contentHash,
    instructions,
  }));
}
