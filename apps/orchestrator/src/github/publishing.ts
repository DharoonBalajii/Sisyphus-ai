import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitHub, PullRequest } from "./client.js";

/** The branch that the pull request should be merged into, and proof that nothing else would become public. */
export async function planPullRequest(input: {
  readonly github: GitHub;
  readonly repository: string;
  readonly baseRef: string | undefined;
}): Promise<{ readonly base: string }> {
  const { github, repository } = input;
  if (!github.canPush) throw new Error(`You cannot push to ${github.name}, so Sisyphus could not open a pull request there.`);
  const start = await git(repository, ["rev-parse", "--verify", `${input.baseRef ?? "HEAD"}^{commit}`]);
  const named = input.baseRef ?? await git(repository, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => github.defaultBranch);
  const published = await git(repository, ["ls-remote", "--heads", github.remote, `refs/heads/${named}`]);
  const base = published === "" ? github.defaultBranch : named;
  await git(repository, ["fetch", "--quiet", "--no-tags", github.remote, `refs/heads/${base}`]);
  const unpublished = Number(await git(repository, ["rev-list", "--count", start, "^FETCH_HEAD"]));
  if (unpublished > 0) {
    throw new Error(`${named} has ${unpublished} commit${unpublished === 1 ? "" : "s"} that ${unpublished === 1 ? "is" : "are"} not in ${base} on GitHub. The pull request would publish ${unpublished === 1 ? "it" : "them"} too. Push first, or start from what is published with --base ${github.remote}/${base}.`);
  }
  return { base };
}

export async function pushBranch(input: { readonly github: GitHub; readonly repository: string; readonly from: string; readonly to: string }): Promise<void> {
  // Without force: if somebody has pushed in the meantime, their work stays and this fails.
  await git(input.repository, ["push", "--quiet", input.github.remote, `${input.from}:refs/heads/${input.to}`]);
}

/** Gets the newest commit of a pull request without touching the operator's branches. */
export async function fetchPullRequest(github: GitHub, repository: string, pull: PullRequest): Promise<string> {
  await git(repository, ["fetch", "--quiet", "--no-tags", github.remote, `refs/heads/${pull.branch}`]);
  return git(repository, ["rev-parse", "FETCH_HEAD"]);
}

async function git(repository: string, argumentsList: readonly string[]): Promise<string> {
  const { stdout } = await promisify(execFile)("git", [...argumentsList], {
    cwd: repository,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
    windowsHide: true,
  }).catch((error: unknown) => {
    const reason = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
    throw new Error(`Git could not ${argumentsList[0]}: ${reason.slice(-400) || "unknown error"}`);
  });
  return stdout.trim();
}
