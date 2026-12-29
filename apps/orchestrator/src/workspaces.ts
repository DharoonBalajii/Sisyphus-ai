import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, relative, sep } from "node:path";
import { promisify } from "node:util";
import { agentEnvironment } from "./connections/process-runner.js";
import type { AgentPatchProposal } from "@sisyphus/domain";

const execFileAsync = promisify(execFile);

export interface TaskWorkspace {
  readonly root: string;
  readonly repository: string;
  readonly baseCommit: string;
  /** The operator's own repository, when the task changes existing code. */
  readonly source?: string;
}

/** A private clone that one CLI agent may edit freely. It shares nothing with other agents. */
export interface AgentCheckout {
  readonly directory: string;
  readonly baseCommit: string;
  /** The checkout's own Git settings, as they were before the agent could touch them. */
  readonly gitSettings: string;
  readonly dispose: () => Promise<void>;
}

export interface CollectedChange {
  readonly commitId: string;
  readonly files: readonly ProjectContextFile[];
  readonly changedPaths: readonly string[];
  readonly deletedPaths: readonly string[];
}

export interface Delivery {
  readonly branch: string;
  readonly commitId: string;
}

export interface AppliedAgentChange {
  readonly workspaceId: string;
  readonly branch: string;
  readonly filesChanged: readonly string[];
  readonly diffDigest: string;
  readonly commitId: string;
}

export interface ExecutionArchiveResult {
  readonly directory: string;
  readonly slot: number;
}

export interface ProjectContextFile {
  readonly path: string;
  readonly content: string;
}

export class WorkspaceManager {
  #sequence = 0;

  public constructor(
    private readonly workspaceRoot: string,
    private readonly executionArchiveRoot: string,
  ) {}

  public async createTaskWorkspace(
    taskId: string,
    source?: { readonly repository: string; readonly baseRef?: string | undefined },
  ): Promise<TaskWorkspace> {
    const safeTaskId = safeSegment(taskId, "task ID");
    await mkdir(this.workspaceRoot, { recursive: true });
    const root = await mkdtemp(join(this.workspaceRoot, `${safeTaskId}-`));
    const repository = join(root, "repository");
    try {
      if (source !== undefined) return await cloneSource({ root, repository, source });
      await mkdir(repository);
      await runGit(repository, ["init", "--initial-branch=main"]);
      await writeFile(join(repository, ".gitignore"), "node_modules/\ndist/\n.env\n", "utf8");
      await writeFile(
        join(repository, "README.md"),
        "# Sisyphus generated project\n\nThis source bundle is evaluated only in the Sisyphus sandbox.\n",
        "utf8",
      );
      await runGit(repository, ["add", "--", ".gitignore", "README.md"]);
      await commit(repository, "Orchestrator", "Initialize Sisyphus task workspace");
      return { root, repository, baseCommit: await gitOutput(repository, ["rev-parse", "HEAD"]) };
    } catch (error: unknown) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      throw error;
    }
  }

  public async openAgentCheckout(input: {
    readonly task: TaskWorkspace;
    readonly baseCommit?: string | undefined;
  }): Promise<AgentCheckout> {
    const directory = await mkdtemp(join(input.task.root, "agent-"));
    const baseCommit = input.baseCommit ?? input.task.baseCommit;
    const dispose = async (): Promise<void> => {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    };
    try {
      await runGit(directory, ["init", "--initial-branch=work"]);
      // Fetching a commit by ID copies only the history the agent needs. No remote is left behind.
      await runGit(directory, ["fetch", "--quiet", "--no-tags", "--update-shallow", input.task.repository, baseCommit]);
      await runGit(directory, ["reset", "--quiet", "--hard", baseCommit]);
      const gitSettings = await readFile(join(directory, ".git", "config"), "utf8");
      return { directory, baseCommit, gitSettings, dispose };
    } catch (error: unknown) {
      await dispose();
      throw error;
    }
  }

  /** Records everything the agent changed, including work it committed itself. */
  public async collectAgentCheckout(checkout: AgentCheckout): Promise<CollectedChange> {
    await restoreGitSettings(checkout);
    await runGit(checkout.directory, ["add", "--all"]);
    // Read from the index, so nothing is committed before it has been checked.
    const fields = (await gitOutput(checkout.directory, [
      "diff", "--cached", "--raw", "--no-renames", "-z", checkout.baseCommit,
    ])).split("\u0000");
    const changedPaths: string[] = [];
    const deletedPaths: string[] = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [, mode = "", , , status = ""] = (fields[index] ?? "").split(" ");
      const path = fields[index + 1];
      if (path === undefined || path.length === 0) continue;
      if (status === "D") {
        deletedPaths.push(path);
        continue;
      }
      if (mode === "120000") throw new Error(`Agents may not add symbolic links (${path}).`);
      if (mode === "160000") throw new Error(`Agents may not add a Git repository inside the project (${path}).`);
      changedPaths.push(path);
    }
    await commit(checkout.directory, "Agent", "Record agent changes", ["--allow-empty"]);
    const commitId = await gitOutput(checkout.directory, ["rev-parse", "HEAD"]);
    const files: ProjectContextFile[] = [];
    for (const path of changedPaths) {
      const target = join(checkout.directory, path);
      const metadata = await lstat(target);
      if (!metadata.isFile() || metadata.size > 1_000_000) continue;
      const content = await readFile(target, "utf8");
      if (!content.includes("\u0000")) files.push({ path, content });
    }
    return { commitId, files, changedPaths, deletedPaths };
  }

  public async applyAgentProposal(input: {
    task: TaskWorkspace;
    assignmentId: string;
    role: string;
    iteration: number;
    baseCommit?: string;
    proposal: AgentPatchProposal;
    /** Set when a CLI agent already made the change in its own checkout. */
    checkout?: { readonly directory: string; readonly commitId: string; readonly changedPaths: readonly string[] };
  }): Promise<AppliedAgentChange> {
    const safeAssignmentId = safeSegment(input.assignmentId, "assignment ID");
    const safeRole = safeSegment(input.role.replaceAll(" ", "-"), "role");
    // Reviews can repeat an iteration number, so the branch name carries its own sequence.
    this.#sequence += 1;
    const workspaceId = `workspace-${safeAssignmentId}-${input.iteration}-${this.#sequence}`;
    const branch = `task/${safeAssignmentId}/${safeRole}/attempt-${input.iteration}-${this.#sequence}`;
    const baseCommit = input.baseCommit ?? input.task.baseCommit;
    if (input.checkout !== undefined) {
      await runGit(input.task.repository, [
        "fetch", "--quiet", "--no-tags", input.checkout.directory,
        `${input.checkout.commitId}:refs/heads/${branch}`,
      ]);
      return {
        workspaceId,
        branch,
        filesChanged: input.checkout.changedPaths,
        diffDigest: await diffDigest(input.task.repository, baseCommit, input.checkout.commitId),
        commitId: input.checkout.commitId,
      };
    }
    const written = input.proposal.files.map((file) => normalizeRelativePath(file.path));
    const deleted = (input.proposal.deletedPaths ?? []).map(normalizeRelativePath);
    const filesChanged = [...written, ...deleted];
    if (new Set(filesChanged).size !== filesChanged.length) {
      throw new Error("An agent proposal cannot contain the same file twice.");
    }
    const worktree = join(input.task.root, workspaceId);
    await runGit(input.task.repository, ["worktree", "add", "--detach", worktree, baseCommit]);
    try {
      await runGit(worktree, ["checkout", "-b", branch]);
      for (const path of deleted) {
        const target = resolve(worktree, path);
        assertDescendant(worktree, target);
        // Removing a link is fine. Removing something behind a link would leave the workspace.
        await assertNoSymbolicLink(worktree, dirname(path));
        await rm(target, { force: true });
      }
      for (const file of input.proposal.files) {
        const path = normalizeRelativePath(file.path);
        const target = resolve(worktree, path);
        assertDescendant(worktree, target);
        await assertNoSymbolicLink(worktree, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, file.content, "utf8");
      }
      const ignored = await ignoredPaths(worktree, written);
      if (ignored.length > 0) {
        throw new Error(`The project ignores ${ignored.join(", ")}. Write source files outside ignored folders.`);
      }
      await runGit(worktree, ["add", "--all"]);
      // Returning content that is already there is a valid answer, not a failed attempt.
      await commit(
        worktree,
        "Agent",
        `Apply ${safeRole} assignment ${safeAssignmentId} attempt ${input.iteration}`,
        ["--allow-empty"],
      );
      const commitId = await gitOutput(worktree, ["rev-parse", "HEAD"]);
      return {
        workspaceId,
        branch,
        filesChanged,
        diffDigest: await diffDigest(worktree, baseCommit, commitId),
        commitId,
      };
    } finally {
      await runGit(input.task.repository, ["worktree", "remove", "--force", worktree]);
    }
  }

  public async integrate(input: {
    task: TaskWorkspace;
    branches: readonly string[];
    baseCommit?: string;
    /** Keeps both sides where agents only added lines. Safe only when checks run on the result. */
    combineAdditions?: boolean;
  }): Promise<
    | {
        readonly kind: "integrated";
        readonly workspace: string;
        readonly commitId: string;
        /** Files in which Sisyphus kept the additions of more than one agent. */
        readonly combinedFiles: readonly string[];
      }
    | {
        readonly kind: "conflict";
        readonly workspace: string;
        readonly branch: string;
        readonly detail: string;
        readonly conflictingFiles: readonly string[];
        readonly baseCommit: string;
      }
  > {
    const integrationWorkspace = join(input.task.root, "integration");
    const baseCommit = input.baseCommit ?? input.task.baseCommit;
    const combinedFiles: string[] = [];
    await prepareIntegration(input.task.repository, integrationWorkspace, baseCommit);
    for (const branch of input.branches) {
      try {
        await runGit(integrationWorkspace, [
          "-c",
          "user.name=Sisyphus Integrator",
          "-c",
          "user.email=integrator@sisyphus.invalid",
          "merge",
          "--no-ff",
          "--no-edit",
          branch,
        ]);
      } catch (error: unknown) {
        const conflictingFiles = await unmergedFiles(integrationWorkspace);
        // A merge that failed without a content conflict is a Git problem, not an agent problem.
        if (conflictingFiles.length === 0) throw error;
        const hunks = await gitOutput(integrationWorkspace, ["diff", "--diff-filter=U"]).catch(() => "");
        if (input.combineAdditions === true && (await settleConflicts(integrationWorkspace, conflictingFiles, combineAdditions))) {
          await commit(integrationWorkspace, "Integrator", `Merge ${branch} and keep the additions of both sides`);
          combinedFiles.push(...conflictingFiles);
          continue;
        }
        await runGit(integrationWorkspace, ["merge", "--abort"]);
        return {
          kind: "conflict",
          branch,
          workspace: integrationWorkspace,
          detail: conflictDetail(conflictingFiles, hunks),
          conflictingFiles,
          baseCommit: await gitOutput(integrationWorkspace, ["rev-parse", "HEAD"]),
        };
      }
    }
    return {
      kind: "integrated",
      workspace: integrationWorkspace,
      commitId: await gitOutput(integrationWorkspace, ["rev-parse", "HEAD"]),
      combinedFiles: [...new Set(combinedFiles)],
    };
  }

  /**
   * Takes everything some agents merged out again, newest first. Returns undefined when
   * other work was built on top of theirs, so it cannot be removed cleanly.
   */
  public async withoutAssignments(input: {
    readonly task: TaskWorkspace;
    readonly commitId: string;
    readonly assignmentIds: readonly string[];
  }): Promise<{ readonly workspace: string; readonly commitId: string } | undefined> {
    const workspace = join(input.task.root, "integration");
    await prepareIntegration(input.task.repository, workspace, input.commitId);
    if (input.assignmentIds.length === 0) return { workspace, commitId: input.commitId };
    const tips = new Set((await gitOutput(input.task.repository, [
      "for-each-ref", "--format=%(objectname)",
      ...input.assignmentIds.map((id) => `refs/heads/task/${safeSegment(id, "assignment ID")}/`),
    ])).split("\n"));
    const merges = (await gitOutput(workspace, [
      "log", "--first-parent", "--merges", "--format=%H %P", `${input.task.baseCommit}..${input.commitId}`,
    ])).split("\n").map((line) => line.split(" "));
    for (const [merge, , mergedTip] of merges) {
      if (merge === undefined || mergedTip === undefined || !tips.has(mergedTip)) continue;
      try {
        await runGit(workspace, ["revert", "--no-commit", "--mainline", "1", merge]);
      } catch (error: unknown) {
        const files = await unmergedFiles(workspace);
        const settled = files.length > 0 && (await settleConflicts(workspace, files, removeAddition));
        if (!settled) {
          await runGit(workspace, ["reset", "--quiet", "--hard", input.commitId]);
          if (files.length === 0) throw error;
          return undefined;
        }
      }
      await commit(workspace, "Integrator", "Leave out work that did not pass", ["--allow-empty"]);
    }
    return { workspace, commitId: await gitOutput(workspace, ["rev-parse", "HEAD"]) };
  }

  /** Puts the integration folder at a known commit, for example after a merge that did not work out. */
  public async resetIntegration(
    task: TaskWorkspace,
    commitId: string,
  ): Promise<{ readonly workspace: string; readonly commitId: string }> {
    const workspace = join(task.root, "integration");
    await prepareIntegration(task.repository, workspace, commitId);
    return { workspace, commitId };
  }

  /** Writes the merged work into one small file, which needs the base commit to be read again. */
  public async exportWork(input: {
    readonly task: TaskWorkspace;
    readonly commitId: string;
    readonly assignmentIds: readonly string[];
    readonly file: string;
  }): Promise<void> {
    const { repository, baseCommit } = input.task;
    await runGit(repository, ["update-ref", mergedReference, input.commitId]);
    // Each agent's own branch is needed to take that agent's work out again later.
    const branches = (await gitOutput(repository, [
      "for-each-ref", "--format=%(refname)", `--merged=${input.commitId}`,
      ...input.assignmentIds.map((id) => `refs/heads/task/${safeSegment(id, "assignment ID")}/`),
    ])).split("\n").filter((reference) => input.assignmentIds.length > 0 && reference !== "");
    await runGit(repository, ["bundle", "create", "--quiet", input.file, `^${baseCommit}`, mergedReference, ...branches]);
  }

  public async importWork(task: TaskWorkspace, file: string): Promise<void> {
    await runGit(task.repository, ["fetch", "--quiet", "--no-tags", file, "refs/heads/task/*:refs/heads/task/*", `${mergedReference}:${mergedReference}`]);
  }

  public async changedSinceBase(task: TaskWorkspace, commitId: string): Promise<readonly string[]> {
    return (await gitOutput(task.repository, ["diff", "--name-only", "--no-renames", "-z", task.baseCommit, commitId]))
      .split("\u0000")
      .filter((path) => path.length > 0);
  }

  /**
   * Adds the result to the operator's repository as one new branch. Their working tree,
   * index and current branch are never touched. An existing branch keeps its commits: a
   * second result gets a numbered name.
   */
  public async deliver(input: {
    readonly task: TaskWorkspace;
    readonly commitId: string;
    readonly branch: string;
    readonly summary: string;
  }): Promise<Delivery> {
    const source = input.task.source;
    if (source === undefined) throw new Error("This task has no source repository to deliver to.");
    const worktree = join(input.task.root, "delivery");
    await runGit(input.task.repository, ["worktree", "add", "--detach", worktree, input.commitId]);
    try {
      // One commit on top of the original base keeps agent attempts out of the history.
      await runGit(worktree, ["reset", "--quiet", "--soft", input.task.baseCommit]);
      await commit(worktree, "Orchestrator", input.summary, ["--allow-empty"]);
      const commitId = await gitOutput(worktree, ["rev-parse", "HEAD"]);
      await runGit(source, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", input.task.repository, commitId]);
      const isTaken = (branch: string): Promise<boolean> =>
        gitOutput(source, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
      // Git cannot create "sisyphus/run" next to a branch that is called "sisyphus".
      const folder = input.branch.split("/")[0] ?? input.branch;
      const name = folder !== input.branch && (await isTaken(folder)) ? input.branch.replaceAll("/", "-") : input.branch;
      for (let copy = 1; ; copy += 1) {
        const branch = copy === 1 ? name : `${name}-${copy}`;
        const reference = `refs/heads/${branch}`;
        if (await isTaken(branch)) continue;
        // The all-zero old value makes Git refuse if the branch appeared in the meantime.
        await runGit(source, ["update-ref", reference, commitId, "0".repeat(commitId.length)]);
        return { branch, commitId };
      }
    } finally {
      await runGit(input.task.repository, ["worktree", "remove", "--force", worktree]).catch(() => undefined);
    }
  }

  public async cleanup(task: TaskWorkspace): Promise<void> {
    await access(task.root);
    await rm(task.root, { recursive: true, force: true, maxRetries: 3 });
  }

  public async archiveIntegration(integrationWorkspace: string): Promise<ExecutionArchiveResult> {
    await mkdir(this.executionArchiveRoot, { recursive: true });
    for (let slot = 1; slot <= Number.MAX_SAFE_INTEGER; slot += 1) {
      const destination = join(this.executionArchiveRoot, String(slot));
      try {
        await mkdir(destination);
      } catch (error: unknown) {
        if (isAlreadyExistsError(error)) continue;
        throw error;
      }
      try {
        const entries = await readdir(integrationWorkspace, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name === ".git") continue;
          await cp(join(integrationWorkspace, entry.name), join(destination, entry.name), {
            recursive: true,
            force: false,
            errorOnExist: true,
          });
        }
        return { directory: destination, slot };
      } catch (error: unknown) {
        await rm(destination, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
        throw error;
      }
    }
    throw new Error("No safe execution archive slot is available.");
  }

  /**
   * Returns the source an agent should see. Preferred files come first, then the ones
   * whose path shares words with the work. Anything left out is named, so an agent never
   * mistakes a missing file for one that does not exist.
   */
  public async readProjectContext(
    workspace: string,
    focus: { readonly prefer?: readonly string[]; readonly query?: string } = {},
  ): Promise<readonly ProjectContextFile[]> {
    const paths = (await gitOutput(workspace, ["ls-files", "-z"]))
      .split("\u0000")
      .filter((path) => path.length > 0 && isReviewableSource(path));
    const preferred = new Set(focus.prefer ?? []);
    const words = new Set((focus.query ?? "").toLowerCase().split(/[^a-z0-9]+/u).filter((word) => word.length > 3));
    const rank = (path: string): number =>
      (preferred.has(path) ? 100 : 0) +
      path.toLowerCase().split(/[^a-z0-9]+/u).filter((word) => words.has(word)).length;
    const ranked = paths
      .map((path) => ({ path, rank: rank(path) }))
      .sort((left, right) => right.rank - left.rank || left.path.localeCompare(right.path));
    const files: ProjectContextFile[] = [];
    const omitted: string[] = [];
    let remaining = 60_000;
    for (const { path } of ranked) {
      const target = join(workspace, path);
      const metadata = await lstat(target).catch(() => undefined);
      if (metadata === undefined || !metadata.isFile()) continue;
      if (files.length >= 24 || metadata.size > remaining) {
        omitted.push(path);
        continue;
      }
      const content = await readFile(target, "utf8");
      if (content.includes("\u0000")) continue;
      files.push({ path, content });
      remaining -= content.length;
    }
    if (omitted.length > 0) {
      files.push({
        path: "SISYPHUS-OMITTED-FILES.txt",
        content: `These project files exist but did not fit in this snapshot:\n${omitted.slice(0, 200).join("\n")}`,
      });
    }
    return files;
  }
}

const mergedReference = "refs/heads/merged";

async function cloneSource(input: {
  readonly root: string;
  readonly repository: string;
  readonly source: { readonly repository: string; readonly baseRef?: string | undefined };
}): Promise<TaskWorkspace> {
  const top = await gitOutput(input.source.repository, ["rev-parse", "--show-toplevel"]).catch(() => {
    throw new Error("The target project is not a Git repository with a working tree.");
  });
  const baseCommit = await gitOutput(top, [
    "rev-parse", "--verify", "--end-of-options", `${input.source.baseRef ?? "HEAD"}^{commit}`,
  ]).catch(() => {
    throw new Error(`The target repository has no commit at ${input.source.baseRef ?? "HEAD"}.`);
  });
  await mkdir(input.repository);
  await runGit(input.repository, ["init", "--initial-branch=main"]);
  // The operator's clone may be shallow. Then this one has to be as well.
  await runGit(input.repository, ["fetch", "--quiet", "--no-tags", "--update-shallow", top, baseCommit]);
  await runGit(input.repository, ["reset", "--quiet", "--hard", baseCommit]);
  return { root: input.root, repository: input.repository, baseCommit, source: top };
}

/** Moves the integration tree to a commit, reusing the folder so installed packages survive. */
async function prepareIntegration(repository: string, workspace: string, baseCommit: string): Promise<void> {
  try {
    await access(join(workspace, ".git"));
    await runGit(workspace, ["checkout", "--quiet", "--force", "--detach", baseCommit]);
    await runGit(workspace, ["clean", "-fdq"]);
    return;
  } catch {
    await runGit(repository, ["worktree", "remove", "--force", workspace]).catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 2 });
    await runGit(repository, ["worktree", "prune"]);
    await runGit(repository, ["worktree", "add", "--detach", workspace, baseCommit]);
  }
}

async function commit(
  cwd: string,
  actor: "Orchestrator" | "Agent" | "Integrator",
  message: string,
  options: readonly string[] = [],
): Promise<void> {
  await runGit(cwd, [
    "-c", `user.name=Sisyphus ${actor}`,
    "-c", `user.email=${actor.toLowerCase()}@sisyphus.invalid`,
    "commit", "--quiet", "--no-gpg-sign", "--no-verify", ...options, "-m", message,
  ]);
}

async function unmergedFiles(cwd: string): Promise<readonly string[]> {
  return (await gitOutput(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]).catch(() => ""))
    .split("\u0000")
    .filter((path) => path.length > 0);
}

/** One place where two versions differ, as lines including their line endings. */
interface ConflictHunk {
  readonly ours: readonly string[];
  readonly base: readonly string[];
  readonly theirs: readonly string[];
}

type HunkRule = (hunk: ConflictHunk) => readonly string[] | undefined;

/**
 * Two agents that each registered something in the same place did not disagree. An agent
 * would keep both lines, so Sisyphus does it without paying for another agent run.
 */
function combineAdditions({ ours, base, theirs }: ConflictHunk): readonly string[] | undefined {
  if (base.length > 0) return undefined;
  const known = new Set(ours.map((line) => line.trim()));
  // The same import or name on both sides would be declared twice.
  return theirs.some((line) => /[\p{L}\p{N}]/u.test(line) && known.has(line.trim())) ? undefined : [...ours, ...theirs];
}

/** Removes an earlier addition although others have added lines right next to it since. */
function removeAddition({ ours, base, theirs }: ConflictHunk): readonly string[] | undefined {
  if (theirs.length > 0 || base.length === 0) return undefined;
  for (let start = 0; start + base.length <= ours.length; start += 1) {
    if (base.every((line, offset) => ours[start + offset] === line)) {
      return [...ours.slice(0, start), ...ours.slice(start + base.length)];
    }
  }
  return undefined;
}

/** Applies a rule to every conflict. When it does not fit everywhere, nothing counts as settled. */
async function settleConflicts(cwd: string, paths: readonly string[], rule: HunkRule): Promise<boolean> {
  for (const path of paths) {
    // A generated file that is stitched together by lines is wrong even when it parses.
    if (isLockFile(path)) return false;
    const stages = (await gitOutput(cwd, ["ls-files", "--unmerged", "-z", "--", path])).split("\u0000").filter(Boolean);
    if (stages.length !== 3 || !stages.every((stage) => stage.startsWith("100"))) return false;
    await runGit(cwd, ["checkout", "--conflict=diff3", "--", path]);
    const target = join(cwd, path);
    const text = decodeUtf8(await readFile(target));
    const settled = text === undefined ? undefined : settleHunks(text, rule);
    if (settled === undefined || (path.endsWith(".json") && !isUnambiguousJson(settled))) return false;
    await writeFile(target, settled, "utf8");
    await runGit(cwd, ["add", "--", path]);
  }
  return true;
}

function settleHunks(text: string, rule: HunkRule): string | undefined {
  const result: string[] = [];
  let hunk: { ours: string[]; base: string[]; theirs: string[] } | undefined;
  let side: "ours" | "base" | "theirs" = "ours";
  let settled = 0;
  for (const line of text.split(/(?<=\n)/u)) {
    const marker = /^(?:(<{7}) |(\|{7}) |(={7})\r?\n|(>{7}) )/u.exec(line);
    if (hunk === undefined) {
      if (marker?.[1] === undefined) result.push(line);
      else [hunk, side] = [{ ours: [], base: [], theirs: [] }, "ours"];
    } else if (marker === null) {
      hunk[side].push(line);
    } else if (marker[2] !== undefined && side === "ours") {
      side = "base";
    } else if (marker[3] !== undefined && side === "base") {
      side = "theirs";
    } else if (marker[4] !== undefined && side === "theirs") {
      const lines = rule(hunk);
      if (lines === undefined) return undefined;
      result.push(...lines);
      hunk = undefined;
      settled += 1;
    } else {
      // The file itself contains lines that look like conflict markers.
      return undefined;
    }
  }
  return hunk === undefined && settled > 0 ? result.join("") : undefined;
}

/** Undefined for any other encoding, because writing it back would damage lines nobody touched. */
function decodeUtf8(content: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    return undefined;
  }
}

/** JSON.parse keeps only the last of two equal keys, so one agent's entry would silently disappear. */
function isUnambiguousJson(text: string): boolean {
  try {
    JSON.parse(text);
  } catch {
    return false;
  }
  const open: (Set<string> | undefined)[] = [];
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\.)*")(?=\s*:)|"(?:[^"\\]|\\.)*"|[{}[\]]/gu)) {
    if (token === "{") open.push(new Set());
    else if (token === "[") open.push(undefined);
    else if (token === "}" || token === "]") open.pop();
    else if (key !== undefined) {
      const keys = open.at(-1);
      if (keys?.has(key) === true) return false;
      keys?.add(key);
    }
  }
  return true;
}

async function diffDigest(cwd: string, from: string, to: string): Promise<string> {
  const diff = await gitOutput(cwd, ["diff", "--binary", from, to]);
  return createHash("sha256").update(diff, "utf8").digest("hex");
}

async function ignoredPaths(cwd: string, paths: readonly string[]): Promise<readonly string[]> {
  // A forced add would hide the mistake, so compare what Git would add with what was written.
  const visible = new Set(
    (await gitOutput(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...paths])).split("\u0000"),
  );
  return paths.filter((path) => !visible.has(path));
}

function conflictDetail(files: readonly string[], hunks: string): string {
  const compact = hunks
    .split(/\r?\n/u)
    .filter((line) => !/^(?:diff --cc|index |--- |\+\+\+ )/u.test(line))
    .join("\n");
  return `Both sides changed ${files.join(", ")}.\n${compact}`.slice(0, 2_000);
}

// The operator's Git settings (hooks, signing, line endings, aliases) must not change what
// agents produce, and Git must never stop to ask for a password.
const gitEnvironment = {
  ...agentEnvironment(process.env),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/**
 * Git runs commands named in a repository's own settings, such as content filters. The
 * agent had write access to this folder, so its version of those settings is not used.
 */
async function restoreGitSettings(checkout: AgentCheckout): Promise<void> {
  const gitDirectory = join(checkout.directory, ".git");
  const metadata = await lstat(gitDirectory).catch(() => undefined);
  if (metadata?.isDirectory() !== true) throw new Error("The agent removed or replaced the .git folder of its checkout.");
  // This file would make Git read its settings from another folder.
  await rm(join(gitDirectory, "commondir"), { recursive: true, force: true });
  const settings = join(gitDirectory, "config");
  await rm(settings, { recursive: true, force: true });
  await writeFile(settings, checkout.gitSettings, "utf8");
  // Git also looks into submodules, which have settings of their own.
  const tracked = (await gitOutput(checkout.directory, ["ls-tree", "-r", "-z", checkout.baseCommit])).split("\u0000");
  for (const entry of tracked) {
    if (!entry.startsWith("160000 ")) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    await assertNoSymbolicLink(checkout.directory, path);
    await rm(join(checkout.directory, path, ".git"), { recursive: true, force: true });
  }
}

async function runGit(cwd: string, arguments_: readonly string[]): Promise<void> {
  await gitOutput(cwd, arguments_);
}

async function gitOutput(cwd: string, arguments_: readonly string[]): Promise<string> {
  const result = await execFileAsync(
    "git",
    ["--literal-pathspecs", "-c", "core.hooksPath=/dev/null", ...arguments_],
    { cwd, env: gitEnvironment, shell: false, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  return result.stdout.trim();
}

function safeSegment(value: string, label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/u.test(value)) {
    throw new Error(`The ${label} is not safe for a trusted Git workspace.`);
  }
  return value;
}

function normalizeRelativePath(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    normalized.split("/").some((segment) => /^(?:|\.|\.\.|\.git)$/iu.test(segment))
  ) {
    throw new Error("Agent file paths must be safe relative paths.");
  }
  return normalized;
}

function assertDescendant(root: string, target: string): void {
  const relativePath = relative(root, target);
  if (relativePath === "" || relativePath.startsWith(`..${sep}`) || relativePath === "..") {
    throw new Error("Agent file path escapes its assigned workspace.");
  }
}

async function assertNoSymbolicLink(root: string, path: string): Promise<void> {
  let current = root;
  for (const segment of path.split("/")) {
    current = join(current, segment);
    const metadata = await lstat(current).catch(() => undefined);
    if (metadata === undefined) return;
    if (metadata.isSymbolicLink()) {
      throw new Error(`${path} is reached through a symbolic link. Change the file it points to by its own path.`);
    }
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  );
}

function isLockFile(path: string): boolean {
  return /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb?|[\w.-]+\.lock|go\.sum)$/iu.test(path);
}

/** Every tracked text file counts as source. Listing extensions hid files such as Dockerfile from agents. */
function isReviewableSource(path: string): boolean {
  if (/(?:^|\/)(?:node_modules|dist|\.next)\//u.test(path) || /(?:^|\/)\.env(?!\.(?:example|sample|template)$)/u.test(path)) return false;
  if (isLockFile(path)) return false;
  return !/\.(?:png|jpe?g|gif|webp|avif|ico|icns|bmp|pdf|zip|gz|tgz|tar|7z|jar|woff2?|ttf|otf|eot|mp[34]|mov|wav|webm|wasm|exe|dll|so|dylib|class|pyc|sqlite|db)$/iu.test(path);
}
