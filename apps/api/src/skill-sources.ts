import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { contentDigest, readContainedFile } from "@sisyphus/catalog";
import { z } from "zod";
import { isMissingFile } from "./atomic-file.js";

const execFileAsync = promisify(execFile);

// A relative path such as "NUL" would be looked up inside the pulled repository, which
// could then ship its own hook and run it here.
const DISABLED_GIT_HOOKS = `core.hooksPath=${devNull}`;

interface SkillSourceDefinition {
  /** The folder below `sources/`. */
  readonly key: string;
  /** Keeps identifiers unique when two projects use the same skill name. */
  readonly idPrefix: string;
}

export const SKILL_SOURCES: readonly SkillSourceDefinition[] = [
  { key: "openskills", idPrefix: "" },
  { key: "ecc", idPrefix: "ecc-" },
];

const SourceManifestSchema = z
  .object({
    version: z.string().trim().min(1),
    repository: z.string().url(),
    /** The upstream commit a vendored copy was taken from. */
    revision: z.string().regex(/^[a-f0-9]{40}$/u).optional(),
    license: z.literal("MIT"),
    skills: z
      .array(
        z
          .object({
            name: z.string().trim().regex(/^[a-z0-9-]+$/u),
            path: z.string().trim().min(1),
            category: z.string().trim().min(1),
            phase: z.string().trim().min(1),
            description: z.string().trim().min(1),
            tags: z.array(z.string().trim().min(1)).default([]),
          })
          .passthrough(),
      )
      .min(1),
  })
  .passthrough();

export interface SourceSkill {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly phase: string;
  readonly tags: readonly string[];
  readonly contentPath: string;
  readonly content: string;
}

export interface SourceSnapshot {
  readonly version: string;
  readonly repository: string;
  readonly license: string;
  /** Changes with the manifest and with the text of every skill, but not with line endings. */
  readonly revision: string;
  readonly skills: readonly SourceSkill[];
}

function unfold(lines: readonly string[]): string {
  return lines.map((line) => line.trim()).filter((line) => line.length > 0).join(" ");
}

export function parseFrontmatter(content: string): {
  readonly name: string | undefined;
  readonly description: string | undefined;
} {
  const lines = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content)?.[1]?.split(/\r?\n/u) ?? [];
  const fields = new Map<string, string>();
  for (const [index, line] of lines.entries()) {
    const field = /^([a-zA-Z][a-zA-Z0-9_-]*):\s*(.*)$/u.exec(line);
    const key = field?.[1];
    const inline = field?.[2]?.trim();
    if (key === undefined || inline === undefined) continue;
    if (!/^[>|][+-]?$/u.test(inline)) {
      fields.set(key, inline.replace(/^['"]|['"]$/gu, "").trim());
      continue;
    }
    const following = lines.slice(index + 1);
    const end = following.findIndex((next) => /^\S/u.test(next));
    fields.set(key, unfold(end < 0 ? following : following.slice(0, end)));
  }
  const value = (key: string): string | undefined => fields.get(key) || undefined;
  return { name: value("name"), description: value("description") };
}

function titleFromMarkdown(content: string, fallback: string): string {
  const match = /^#\s+(.+)$/mu.exec(content);
  return match?.[1]?.replace(/^\p{Emoji_Presentation}\s*/u, "").trim() || fallback;
}

/** One upstream project, either vendored in this repository or kept as its own Git checkout. */
export class SkillSource {
  public readonly key: string;
  readonly #idPrefix: string;
  readonly #root: string;

  public constructor(registryRoot: string, definition: SkillSourceDefinition) {
    this.key = definition.key;
    this.#idPrefix = definition.idPrefix;
    this.#root = join(registryRoot, "sources", definition.key);
  }

  public async isInstalled(): Promise<boolean> {
    return exists(this.#root);
  }

  /** Whether an indexed file belongs to this source. */
  public owns(contentPath: string): boolean {
    return contentPath.startsWith(`sources/${this.key}/`);
  }

  /**
   * Downloads the newest upstream commit without applying it. A vendored source has none:
   * Git would act on the repository around it, so it runs only in the source's own checkout.
   */
  public async fetchCommit(): Promise<string | undefined> {
    if (!(await exists(join(this.#root, ".git")))) return undefined;
    await this.#git(["fetch", "--quiet", "origin", "HEAD"], 20_000);
    return (await this.#git(["rev-parse", "--verify", "FETCH_HEAD"])).trim();
  }

  public async applyCommit(commit: string): Promise<void> {
    await this.#git(["merge", "--ff-only", "--quiet", commit], 20_000);
  }

  /** Reads the files on disk, or those of a fetched commit. */
  public async read(commit?: string): Promise<SourceSnapshot> {
    const readText = (path: string): Promise<string> =>
      commit === undefined
        ? readContainedFile(this.#root, path)
        : this.#git(["show", `${commit}:${path.replaceAll("\\", "/")}`]);
    const manifestText = await readText("skills.json");
    const manifest = SourceManifestSchema.parse(JSON.parse(manifestText));
    // The licence terms require the notice to stay with every copy of the skills.
    if ((await readText("LICENSE")).trim().length === 0) {
      throw new Error(`The ${this.key} skill source has no licence text.`);
    }
    const skills: SourceSkill[] = [];
    for (const skill of manifest.skills) {
      const content = await readText(skill.path);
      const frontmatter = parseFrontmatter(content);
      if (frontmatter.name !== undefined && frontmatter.name !== skill.name) {
        throw new Error(`Skill manifest and frontmatter disagree for ${skill.name}.`);
      }
      skills.push({
        id: `${this.#idPrefix}${skill.name}`,
        title: titleFromMarkdown(content, skill.name),
        description: frontmatter.description ?? skill.description,
        category: skill.category,
        phase: skill.phase,
        tags: skill.tags,
        contentPath: join("sources", this.key, skill.path).replaceAll("\\", "/"),
        content,
      });
    }
    return {
      version:
        manifest.revision === undefined
          ? manifest.version
          : `${manifest.version}+${manifest.revision.slice(0, 12)}`,
      repository: manifest.repository,
      license: manifest.license,
      revision: contentDigest(
        [manifestText, ...skills.map((skill) => skill.content)]
          .map((text) => contentDigest(text.replaceAll("\r\n", "\n")))
          .join("\n"),
      ),
      skills,
    };
  }

  async #git(args: readonly string[], timeout = 10_000): Promise<string> {
    const result = await execFileAsync(
      "git",
      ["-c", DISABLED_GIT_HOOKS, "-C", this.#root, ...args],
      {
        timeout,
        windowsHide: true,
        maxBuffer: 1_000_000,
        // Keeps Git from walking up to a surrounding repository.
        env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(this.#root) },
      },
    );
    return result.stdout;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (cause: unknown) {
    if (isMissingFile(cause)) return false;
    throw cause;
  }
}
