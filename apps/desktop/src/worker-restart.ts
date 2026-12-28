const maximumConsecutiveRestarts = 3;
const stableUptimeMilliseconds = 60_000;

// The limit stops a worker that crashes on every start. A worker that ran well
// for a while gets a fresh set of attempts, however long the app stays open.
export function nextWorkerRestart(input: {
  readonly previousAttempts: number;
  readonly healthyMilliseconds: number;
}): { readonly attempt: number; readonly delayMilliseconds: number } | undefined {
  const attempt =
    input.healthyMilliseconds >= stableUptimeMilliseconds ? 1 : input.previousAttempts + 1;
  return attempt > maximumConsecutiveRestarts
    ? undefined
    : { attempt, delayMilliseconds: 500 * 2 ** (attempt - 1) };
}
