import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { FileSkillRegistry, type SelectedSkill } from "./skill-registry.js";

const run = promisify(execFile);
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

interface SkillFixture {
  readonly name: string;
  readonly body?: string;
  readonly path?: string;
  readonly category?: string;
  readonly tags?: readonly string[];
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sisyphus-skill-integrity-"));
  directories.push(directory);
  return directory;
}

function skillContent(skill: SkillFixture): string {
  return [
    "---",
    `name: ${skill.name}`,
    `description: Guidance for ${skill.name} work.`,
    "---",
    "",
    `# ${skill.name}`,
    "",
    skill.body ?? "Follow the documented steps.",
    "",
  ].join("\n");
}

async function writeSource(sourceRoot: string, skills: readonly SkillFixture[]): Promise<void> {
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(join(sourceRoot, "LICENSE"), "MIT", "utf8");
  await writeFile(
    join(sourceRoot, "skills.json"),
    JSON.stringify({
      version: "1.0.0",
      repository: "https://example.test/skills",
      license: "MIT",
      skills: skills.map((skill) => ({
        name: skill.name,
        path: skill.path ?? `${skill.name}/SKILL.md`,
        category: skill.category ?? "general",
        phase: "build",
        description: `Guidance for ${skill.name} work.`,
        tags: skill.tags ?? [],
      })),
    }),
    "utf8",
  );
  for (const skill of skills) {
    if (skill.path !== undefined) continue;
    const target = join(sourceRoot, skill.name, "SKILL.md");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, skillContent(skill), "utf8");
  }
}

async function registryRoot(skills: readonly SkillFixture[]): Promise<string> {
  const root = await temporaryDirectory();
  await writeSource(join(root, "sources", "openskills"), skills);
  return root;
}

async function git(directory: string, ...args: string[]): Promise<string> {
  const result = await run("git", ["-C", directory, ...args], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.test",
    },
  });
  return result.stdout.trim();
}

async function commit(directory: string): Promise<string> {
  await git(directory, "add", "--all");
  await git(directory, "commit", "--quiet", "--message", "update");
  return git(directory, "rev-parse", "HEAD");
}

async function selectOne(registry: FileSkillRegistry): Promise<SelectedSkill> {
  const [skill] = await registry.select({
    request: "Build the alpha feature for this product.",
    role: "alpha engineer",
    phase: "build",
    limit: 1,
  });
  if (skill === undefined) throw new Error("No skill was selected.");
  return skill;
}

function execution(skill: SelectedSkill, index: number, outcome: "passed" | "failed" = "failed") {
  return {
    executionId: `execution-${index}`,
    skillIds: [skill.id],
    skillVersions: [
      { id: skill.id, skillVersionId: skill.skillVersionId, contentHash: skill.contentHash },
    ],
    taskId: "task-1",
    agentId: "agent-1",
    requirementId: "requirement-1",
    model: "model-1",
    outcome,
    attempts: 1,
    durationMs: 10,
    evidence: `Recorded ${outcome} evidence ${index}.`,
    score: {
      total: outcome === "passed" ? 100 : 0,
      functional: 0,
      contractTests: 0,
      security: 0,
      requirementCompliance: 0,
      codeQuality: 0,
    },
  };
}

const customSkill = {
  name: "local-skill",
  description: "A locally written skill for the integrity tests.",
  role: "Local specialist",
  category: "general",
  phase: "build",
  triggerConditions: ["local work"],
  executionWorkflow: "Inspect the request, then apply the change.",
  outputTemplate: "A short written summary.",
  definitionOfDone: "The change was verified.",
};

describe("upstream skill synchronization", () => {
  it("never runs a hook that the pulled repository ships", async () => {
    const base = await temporaryDirectory();
    const upstream = join(base, "upstream");
    await writeSource(upstream, [{ name: "alpha" }]);
    await git(upstream, "init", "--quiet", "--initial-branch=main");
    await commit(upstream);
    const root = join(base, "registry-root");
    await mkdir(join(root, "sources"), { recursive: true });
    await git(base, "clone", "--quiet", upstream, join(root, "sources", "openskills"));

    const marker = join(base, "hook-was-executed");
    await mkdir(join(upstream, "NUL"));
    await writeFile(join(upstream, "NUL", "post-merge"), `#!/bin/sh\ntouch "${marker}"\n`, "utf8");
    await chmod(join(upstream, "NUL", "post-merge"), 0o755);
    await writeSource(upstream, [{ name: "alpha" }, { name: "beta" }]);
    await commit(upstream);

    const registry = new FileSkillRegistry(root);
    await expect(registry.previewSync()).resolves.toMatchObject({ total: 2 });
    await expect(registry.sync()).resolves.toMatchObject({ total: 2 });
    await expect(stat(marker)).rejects.toThrow(/ENOENT/u);
  });

  it("does not pull the application repository when the source is vendored in it", async () => {
    const base = await temporaryDirectory();
    const upstream = join(base, "application-upstream");
    await writeSource(join(upstream, "skills", "sources", "openskills"), [{ name: "alpha" }]);
    await git(upstream, "init", "--quiet", "--initial-branch=main");
    await commit(upstream);
    const checkout = join(base, "application");
    await git(base, "clone", "--quiet", upstream, checkout);
    const before = await git(checkout, "rev-parse", "HEAD");
    await writeFile(join(upstream, "unreviewed.txt"), "new application code", "utf8");
    await commit(upstream);

    const registry = new FileSkillRegistry(join(checkout, "skills"));
    await expect(registry.previewSync()).resolves.toMatchObject({ added: 1, total: 1 });
    await expect(registry.sync()).resolves.toMatchObject({ added: 1, total: 1 });
    await expect(git(checkout, "rev-parse", "HEAD")).resolves.toBe(before);
  });

  it("does not follow a source link or path to a file outside the source", async () => {
    const root = await registryRoot([{ name: "alpha" }]);
    const secret = join(await temporaryDirectory(), "secret.txt");
    await writeFile(secret, "private host content", "utf8");
    const target = join(root, "sources", "openskills", "alpha", "SKILL.md");
    await rm(target);
    await symlink(secret, target);
    await expect(new FileSkillRegistry(root).sync()).rejects.toThrow(/escaped/u);

    const linkedLater = await registryRoot([{ name: "alpha" }]);
    const registry = new FileSkillRegistry(linkedLater);
    await registry.sync();
    const indexed = join(linkedLater, "sources", "openskills", "alpha", "SKILL.md");
    await rm(indexed);
    await symlink(secret, indexed);
    await expect(registry.detail("alpha")).rejects.toThrow(/escaped/u);

    const traversal = await registryRoot([{ name: "alpha", path: "../../registry/private.md" }]);
    await mkdir(join(traversal, "registry"), { recursive: true });
    await writeFile(join(traversal, "registry", "private.md"), "private", "utf8");
    await expect(new FileSkillRegistry(traversal).sync()).rejects.toThrow(/escaped/u);
  });

  it("keeps a local skill when upstream later uses the same identifier", async () => {
    const root = await registryRoot([{ name: "alpha" }]);
    const registry = new FileSkillRegistry(root);
    await registry.createCustom(customSkill);
    await writeSource(join(root, "sources", "openskills"), [
      { name: "alpha" },
      { name: customSkill.name },
    ]);

    await expect(registry.previewSync()).resolves.toMatchObject({ total: 1 });
    await registry.sync();

    const matching = (await registry.list()).filter((entry) => entry.id === customSkill.name);
    expect(matching).toMatchObject([{ source: "custom" }]);
  });

  it("does not count changed line endings as a new skill version", async () => {
    const root = await registryRoot([{ name: "alpha" }]);
    const registry = new FileSkillRegistry(root);
    await registry.sync();
    const target = join(root, "sources", "openskills", "alpha", "SKILL.md");
    await writeFile(target, (await readFile(target, "utf8")).replaceAll("\n", "\r\n"), "utf8");

    await expect(registry.previewSync()).resolves.toMatchObject({ unchanged: 1, updated: 0 });
    await expect(registry.sync()).resolves.toMatchObject({ unchanged: 1, updated: 0 });
  });
});

describe("skill quarantine", () => {
  it("applies to one version: replaced content starts clean and ignores late evidence", async () => {
    const root = await registryRoot([{ name: "alpha" }]);
    const registry = new FileSkillRegistry(root);
    const failing = await selectOne(registry);
    for (let index = 0; index < 3; index += 1) await registry.recordExecution(execution(failing, index));
    await expect(registry.detail("alpha")).resolves.toMatchObject({ status: "needs-improvement" });
    await expect(selectOne(registry)).rejects.toThrow(/No skill/u);

    await registry.sync();
    await expect(registry.detail("alpha")).resolves.toMatchObject({ status: "needs-improvement" });

    await writeSource(join(root, "sources", "openskills"), [
      { name: "alpha", body: "Follow the corrected steps." },
    ]);
    await expect(registry.sync()).resolves.toMatchObject({ updated: 1 });
    await expect(registry.detail("alpha")).resolves.toMatchObject({
      status: "active",
      metrics: { executions: 0 },
    });

    for (let index = 10; index < 13; index += 1) await registry.recordExecution(execution(failing, index));
    await expect(registry.detail("alpha")).resolves.toMatchObject({
      status: "active",
      metrics: { executions: 0 },
    });
    expect((await selectOne(registry)).instructions).toContain("corrected steps");
  });

  it("counts evidence that was saved before a crash stopped the metrics update", async () => {
    const root = await registryRoot([{ name: "alpha" }]);
    const registry = new FileSkillRegistry(root);
    const skill = await selectOne(registry);
    const index = join(root, "registry", "skills.json");
    const beforeFailures = await readFile(index, "utf8");
    await registry.recordExecution(execution(skill, 1));
    await registry.recordExecution(execution(skill, 2));
    await writeFile(index, beforeFailures, "utf8");

    await registry.recordExecution(execution(skill, 2));

    await expect(registry.detail("alpha")).resolves.toMatchObject({
      metrics: { executions: 2, failures: 2 },
    });
  });
});

describe("skill selection", () => {
  it("matches role aliases on whole words", async () => {
    const root = await registryRoot([
      { name: "frontend-kit", tags: ["frontend", "react", "component", "html", "css"] },
      { name: "requirements-guide", tags: ["requirements", "analysis"] },
    ]);
    const [selected] = await new FileSkillRegistry(root).select({
      request: "Write down what the customer portal has to do.",
      role: "requirements analyst",
      phase: "build",
      limit: 1,
    });
    expect(selected?.id).toBe("requirements-guide");
  });

  it("still selects a usable skill when another one or its history is unreadable", async () => {
    const root = await registryRoot([{ name: "alpha" }, { name: "beta" }, { name: "gamma" }]);
    const registry = new FileSkillRegistry(root);
    await registry.sync();
    await rm(join(root, "sources", "openskills", "alpha", "SKILL.md"));
    await mkdir(join(root, "evaluations", "beta"), { recursive: true });
    await writeFile(join(root, "evaluations", "beta", "results.json"), "not json", "utf8");

    const selected = await registry.select({
      request: "Build the alpha, beta and gamma features for this product.",
      role: "engineer",
      phase: "build",
      limit: 2,
    });
    expect(selected.map((skill) => skill.id)).toEqual(["beta", "gamma"]);
  });
});

describe("local skill creation", () => {
  it("survives an index build that a reader started at the same time", async () => {
    const root = await registryRoot(
      Array.from({ length: 60 }, (_, index) => ({ name: `upstream-${index}` })),
    );
    const registry = new FileSkillRegistry(root);
    let created = false;
    const creation = registry.createCustom(customSkill).finally(() => {
      created = true;
    });
    const readers: Promise<unknown>[] = [];
    while (!created) {
      readers.push(registry.list());
      await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.all([creation, ...readers]);

    expect((await registry.list()).map((entry) => entry.id)).toContain(customSkill.name);
  });

  it("can be retried after the index could not be saved", async () => {
    const root = await registryRoot([{ name: "alpha" }]);
    const registry = new FileSkillRegistry(root);
    await registry.sync();
    await chmod(join(root, "registry"), 0o555);
    await expect(registry.createCustom(customSkill)).rejects.toThrow();
    await chmod(join(root, "registry"), 0o755);

    await expect(registry.createCustom(customSkill)).resolves.toMatchObject({ id: customSkill.name });
  });
});
