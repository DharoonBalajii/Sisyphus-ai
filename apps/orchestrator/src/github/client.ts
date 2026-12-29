import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { findExecutable } from "../connections/process-runner.js";

const PersonSchema = z.object({ login: z.string() }).nullish().transform((person) => person?.login ?? "ghost");
const WrittenSchema = z.object({
  user: PersonSchema,
  author_association: z.string().default("NONE"),
  body: z.string().nullish().transform((body) => body ?? ""),
});
const IssueSchema = WrittenSchema.extend({
  number: z.number().int(),
  title: z.string(),
  state: z.string(),
  html_url: z.string(),
  pull_request: z.unknown().optional(),
});
const PullRequestSchema = WrittenSchema.extend({
  number: z.number().int(),
  title: z.string(),
  state: z.string(),
  html_url: z.string(),
  mergeable_state: z.string().nullish(),
  head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string() }),
});
const CheckRunsSchema = z.object({
  check_runs: z.array(z.object({
    id: z.number(),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
    app: z.object({ slug: z.string().nullish() }).nullish(),
    output: z.object({ title: z.string().nullish(), summary: z.string().nullish() }).nullish(),
  })),
});
const StatusesSchema = z.object({
  statuses: z.array(z.object({ context: z.string(), state: z.string(), description: z.string().nullish() })),
});
const RepositorySchema = z.object({
  nameWithOwner: z.string(),
  url: z.string().url(),
  viewerPermission: z.string(),
  defaultBranchRef: z.object({ name: z.string() }).nullish(),
});
const GraphCommentSchema = z.object({
  author: PersonSchema,
  authorAssociation: z.string(),
  body: z.string(),
});
const ReviewsSchema = z.object({
  data: z.object({ repository: z.object({ pullRequest: z.object({
    reviewThreads: z.object({ nodes: z.array(z.object({
      isResolved: z.boolean(),
      path: z.string(),
      line: z.number().nullish(),
      comments: z.object({ nodes: z.array(GraphCommentSchema) }),
    })) }),
    reviews: z.object({ nodes: z.array(GraphCommentSchema.extend({
      state: z.string(),
      commit: z.object({ oid: z.string() }).nullish(),
    })) }),
  }) }) }),
});
const reviewsQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100) { nodes { isResolved path line comments(first: 30) { nodes { author { login } authorAssociation body } } } }
    reviews(last: 50) { nodes { author { login } authorAssociation body state commit { oid } } }
  } }
}`;

export interface Written {
  readonly author: string;
  /** The author may push to the repository. Everybody else on the internet can write there as well. */
  readonly trusted: boolean;
  readonly text: string;
}

export interface Issue extends Written {
  readonly number: number;
  readonly title: string;
  readonly open: boolean;
  readonly url: string;
  readonly comments: readonly Written[];
}

export interface PullRequest extends Written {
  readonly number: number;
  readonly title: string;
  readonly open: boolean;
  readonly url: string;
  readonly branch: string;
  readonly commitId: string;
  readonly base: string;
  /** The branch lives in this repository and not in a copy that somebody else owns. */
  readonly own: boolean;
  readonly conflicts: boolean;
}

export interface Checks {
  readonly total: number;
  readonly running: number;
  readonly failed: readonly { readonly name: string; readonly details: string }[];
}

export interface Review extends Written {
  /** Where in the code, or undefined for a review as a whole. */
  readonly place: string | undefined;
}

/**
 * Talks to GitHub through the operator's own `gh` command, so Sisyphus never sees a password
 * or token and can do nothing that the operator could not do there.
 */
export class GitHub {
  private constructor(
    private readonly gh: string,
    private readonly repository: string,
    private readonly environment: NodeJS.ProcessEnv,
    public readonly name: string,
    public readonly defaultBranch: string,
    public readonly canPush: boolean,
    private readonly host: string,
    public readonly remote: string,
  ) {}

  public static async open(repository: string, environment: NodeJS.ProcessEnv): Promise<GitHub> {
    const gh = await findExecutable("gh", environment);
    if (gh === undefined) throw new Error("This needs the GitHub command line. Install gh from https://cli.github.com and run \"gh auth login\".");
    const found = RepositorySchema.parse(JSON.parse(await call(gh, repository, environment, [
      "repo", "view", "--json", "nameWithOwner,url,viewerPermission,defaultBranchRef",
    ])));
    return new GitHub(
      gh, repository, environment, found.nameWithOwner, found.defaultBranchRef?.name ?? "main",
      ["ADMIN", "MAINTAIN", "WRITE"].includes(found.viewerPermission),
      new URL(found.url).host,
      await remoteOf(repository, found.nameWithOwner),
    );
  }

  public async issue(number: number): Promise<Issue> {
    const [content, comments] = await Promise.all([this.#api(`issues/${number}`), this.#api(`issues/${number}/comments?per_page=100`)]);
    const issue = IssueSchema.parse(content);
    if (issue.pull_request !== undefined) throw new Error(`#${number} is a pull request, not an issue. "sisyphus repair ${number}" works on it.`);
    return {
      ...written(issue),
      number,
      title: issue.title,
      open: issue.state === "open",
      url: issue.html_url,
      comments: z.array(WrittenSchema).parse(comments).map(written),
    };
  }

  public async pullRequest(number: number): Promise<PullRequest> {
    const pull = PullRequestSchema.parse(await this.#api(`pulls/${number}`));
    return {
      ...written(pull),
      number,
      title: pull.title,
      open: pull.state === "open",
      url: pull.html_url,
      branch: pull.head.ref,
      commitId: pull.head.sha,
      base: pull.base.ref,
      own: pull.head.repo?.full_name.toLowerCase() === this.name.toLowerCase(),
      conflicts: pull.mergeable_state === "dirty",
    };
  }

  public async checks(commitId: string): Promise<Checks> {
    const [runs, statuses] = await Promise.all([
      this.#api(`commits/${commitId}/check-runs?per_page=100`).then((content) => CheckRunsSchema.parse(content).check_runs),
      this.#api(`commits/${commitId}/status?per_page=100`).then((content) => StatusesSchema.parse(content).statuses),
    ]);
    const broken = runs.filter(({ conclusion }) => ["failure", "timed_out", "startup_failure"].includes(conclusion ?? ""));
    const failed = await Promise.all(broken.map(async (run) => {
      const log = run.app?.slug === "github-actions"
        ? await this.#call(["api", ...this.#at(`actions/jobs/${run.id}/logs`)]).catch(() => undefined)
        : undefined;
      const summary = [run.output?.title, run.output?.summary].filter(Boolean).join("\n");
      return { name: run.name, details: log === undefined ? summary : failureIn(log) };
    }));
    return {
      total: runs.length + statuses.length,
      running: runs.filter(({ status }) => status !== "completed").length + statuses.filter(({ state }) => state === "pending").length,
      failed: [
        ...failed,
        ...statuses.filter(({ state }) => state === "failure" || state === "error")
          .map(({ context, description }) => ({ name: context, details: description ?? "" })),
      ],
    };
  }

  /** Comments that nobody has marked as resolved, and reviews of the newest commit that ask for changes. */
  public async openReviews(pull: PullRequest): Promise<readonly Review[]> {
    const [owner = "", name = ""] = this.name.split("/");
    const { reviewThreads, reviews } = ReviewsSchema.parse(JSON.parse(await this.#call([
      "api", "graphql", "--hostname", this.host, "-f", `query=${reviewsQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pull.number}`,
    ]))).data.repository.pullRequest;
    const said = (comment: z.infer<typeof GraphCommentSchema>): Written => ({
      author: comment.author, trusted: isTrusted(comment.authorAssociation), text: comment.body,
    });
    return [
      ...reviewThreads.nodes.filter(({ isResolved }) => !isResolved).flatMap(({ path, line, comments }) =>
        comments.nodes.map((comment) => ({ ...said(comment), place: line === null || line === undefined ? path : `${path}:${line}` }))),
      ...reviews.nodes
        .filter(({ state, commit, body }) => state === "CHANGES_REQUESTED" && commit?.oid === pull.commitId && body.trim() !== "")
        .map((review) => ({ ...said(review), place: undefined })),
    ];
  }

  public async createPullRequest(input: {
    readonly branch: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
    readonly draft: boolean;
  }): Promise<string> {
    const created = z.object({ html_url: z.string().url() }).parse(JSON.parse(await this.#call([
      "api", ...this.#at("pulls"), "--method", "POST",
      "-f", `head=${input.branch}`, "-f", `base=${input.base}`, "-f", `title=${input.title}`, "-f", `body=${input.body}`, "-F", `draft=${input.draft}`,
    ])));
    return created.html_url;
  }

  async #api(path: string): Promise<unknown> {
    return JSON.parse(await this.#call(["api", ...this.#at(path)]));
  }

  #at(path: string): readonly string[] {
    return ["--hostname", this.host, `repos/${this.name}/${path}`];
  }

  #call(argumentsList: readonly string[]): Promise<string> {
    return call(this.gh, this.repository, this.environment, argumentsList);
  }
}

async function call(gh: string, repository: string, environment: NodeJS.ProcessEnv, argumentsList: readonly string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(gh, [...argumentsList], {
    cwd: repository,
    env: { ...environment, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
    windowsHide: true,
  }).catch((error: unknown) => {
    const reason = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
    throw new Error(`GitHub answered with an error: ${reason.slice(0, 400) || "gh could not be started."}`);
  });
  return stdout;
}

/** The remote of this repository on GitHub. A single remote is used whatever its address looks like. */
async function remoteOf(repository: string, name: string): Promise<string> {
  const { stdout } = await promisify(execFile)("git", ["remote", "-v"], { cwd: repository, windowsHide: true });
  const remotes = stdout.split("\n").filter((line) => line.endsWith("(push)")).map((line) => line.split(/\s+/u));
  const matching = remotes.find(([, url = ""]) => url.replace(/\.git$/u, "").toLowerCase().endsWith(name.toLowerCase()));
  const chosen = (matching ?? (remotes.length === 1 ? remotes[0] : undefined))?.[0];
  if (chosen === undefined) throw new Error(`No Git remote of this repository leads to ${name}.`);
  return chosen;
}

function isTrusted(association: string): boolean {
  return ["OWNER", "MEMBER", "COLLABORATOR"].includes(association);
}

function written(item: z.infer<typeof WrittenSchema>): Written {
  return { author: item.user, trusted: isTrusted(item.author_association), text: item.body };
}

/** The part of a long log that explains the failure: what was printed before each reported error. */
export function failureIn(log: string): string {
  const lines = log.split(/\r?\n/u).map((line) => line
    .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/u, "")
    // eslint-disable-next-line no-control-regex
    .replaceAll(/\u001B\[[\d;]*[A-Za-z]/gu, ""));
  const errors = lines.flatMap((line, index) => (line.startsWith("##[error]") ? [index] : []));
  const keep = new Set(errors.slice(0, 5).flatMap((index) => Array.from({ length: 61 }, (_, offset) => index - 60 + offset)));
  const chosen = errors.length === 0 ? lines.slice(-100) : lines.filter((_line, index) => keep.has(index));
  return chosen.filter((line) => !/^##\[(?:group|endgroup)\]/u.test(line)).join("\n").trim().slice(-6_000);
}
