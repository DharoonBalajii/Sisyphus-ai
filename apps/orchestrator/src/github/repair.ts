import { abortableDelay } from "../failures.js";
import type { Checks, GitHub, PullRequest, Review } from "./client.js";
import { fetchPullRequest } from "./publishing.js";
import { requestFromProblems } from "./requests.js";

export interface RepairWork {
  readonly pull: PullRequest;
  readonly request: string;
  readonly baseRef: string;
  readonly reviews: readonly Review[];
  readonly notes: readonly string[];
}

const pollMs = 20_000;
/** GitHub starts the checks of a new commit a little later. After this long there are none. */
const quietMs = 2 * 60_000;
const longestWaitMs = 60 * 60_000;

/** Waits until every check of a commit has ended. */
export async function finishedChecks(
  read: () => Promise<Checks>,
  signal: AbortSignal,
  delay: (milliseconds: number, signal: AbortSignal) => Promise<unknown> = abortableDelay,
): Promise<Checks> {
  for (let waited = 0; ; waited += pollMs) {
    const checks = await read();
    if (checks.running === 0 && (checks.total > 0 || waited >= quietMs)) return checks;
    if (waited >= longestWaitMs) throw new Error("The checks on GitHub did not finish within an hour.");
    await delay(pollMs, signal);
  }
}

/** Collects what is wrong with a pull request, or says why there is nothing to do. */
export async function findRepairWork(input: {
  readonly github: GitHub;
  readonly repository: string;
  readonly number: number;
  readonly extra: string;
  readonly wait: boolean;
  /** Comments that an earlier round has already worked on. Only a person can mark them as resolved. */
  readonly handled: ReadonlySet<string>;
  readonly signal: AbortSignal;
}): Promise<RepairWork | { readonly nothing: string }> {
  const { github, repository } = input;
  const pull = await github.pullRequest(input.number);
  if (!pull.open) throw new Error(`Pull request #${pull.number} is closed.`);
  if (!pull.own) throw new Error(`The branch of pull request #${pull.number} is in another repository, so its code is not from here and Sisyphus could not update it.`);
  if (!github.canPush) throw new Error(`You cannot push to ${github.name}, so Sisyphus could not update pull request #${pull.number}.`);
  const read = (): Promise<Checks> => github.checks(pull.commitId);
  const [checks, everyReview] = await Promise.all([input.wait ? finishedChecks(read, input.signal) : read(), github.openReviews(pull)]);
  const reviews = everyReview.filter((review) => !input.handled.has(keyOf(review)));
  const found = requestFromProblems(pull, checks, reviews, input.extra);
  const conflicts = pull.conflicts ? [`It has conflicts with ${pull.base}. Sisyphus does not solve those.`] : [];
  if (found === undefined) {
    const state = checks.running > 0 ? `${checks.running} of its checks still run and none has failed` : checks.total === 0 ? "it has no checks" : "all its checks passed";
    return { nothing: [`Nothing to repair in pull request #${pull.number}: ${state}, and no comment is open.`, ...conflicts].join(" ") };
  }
  const baseRef = await fetchPullRequest(github, repository, pull);
  if (baseRef !== pull.commitId) throw new Error(`Pull request #${pull.number} was changed a moment ago. Start again to work on its newest commit.`);
  return {
    pull,
    request: found.request,
    baseRef,
    reviews,
    notes: [
      `Pull request #${pull.number}: ${checks.failed.length} failed check${checks.failed.length === 1 ? "" : "s"}, ${reviews.length - found.leftOut} open comment${reviews.length - found.leftOut === 1 ? "" : "s"}.`,
      ...(checks.running > 0 ? [`${checks.running} more still run. --watch waits for them.`] : []),
      ...(found.leftOut > 0 ? [`Left out ${found.leftOut} from people or bots who cannot push to ${github.name}.`] : []),
      ...conflicts,
    ],
  };
}

export function keyOf(review: Review): string {
  return JSON.stringify([review.author, review.place, review.text]);
}
