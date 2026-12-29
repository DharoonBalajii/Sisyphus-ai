export type InfrastructureFailureReason =
  | "rate-limited"
  | "unavailable"
  | "timeout"
  | "stalled"
  | "authentication"
  | "configuration";

/**
 * The model provider or the agent CLI failed, not the agent's work. These failures never
 * use up a correction attempt and never count against the skill that was in use.
 */
export class AgentInfrastructureError extends Error {
  public readonly reason: InfrastructureFailureReason;
  public readonly retryAfterMs: number | undefined;

  public constructor(input: {
    readonly reason: InfrastructureFailureReason;
    readonly message: string;
    readonly retryAfterMs?: number | undefined;
  }) {
    super(input.message);
    this.name = "AgentInfrastructureError";
    this.reason = input.reason;
    this.retryAfterMs = input.retryAfterMs;
  }

  public get retryable(): boolean {
    return this.reason !== "authentication" && this.reason !== "configuration";
  }
}

/**
 * The agent program ended with an error of its own. Another try may work, so this uses an
 * attempt, but it says nothing about the work or the skill.
 */
export class AgentCrashError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "AgentCrashError";
  }
}

/** What agent runs used. Dollars stay undefined when an agent did not say what it cost. */
export interface Spend {
  readonly tokens?: number | undefined;
  readonly dollars?: number | undefined;
}

export function addSpend(left: Spend, right: Spend): Spend {
  const add = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : a + b;
  return { tokens: add(left.tokens, right.tokens), dollars: add(left.dollars, right.dollars) };
}

const costs = new WeakMap<object, Spend>();

/** Remembers what a failed agent run cost, so that a limit counts it as well. */
export function withCost<T>(error: T, spend: Spend): T {
  if (typeof error === "object" && error !== null) costs.set(error, addSpend(costOf(error), spend));
  return error;
}

export function costOf(error: unknown): Spend {
  return typeof error === "object" && error !== null ? costs.get(error) ?? {} : {};
}

/** The task reached the operator's limit. That is not something an agent did wrong. */
export class BudgetExceededError extends Error {
  public constructor(public readonly check: "Token budget" | "Cost budget", message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export interface BackoffPolicy {
  readonly maximumRetries: number;
  readonly baseDelayMs: number;
  readonly maximumDelayMs: number;
}

export const defaultBackoff: BackoffPolicy = {
  maximumRetries: 4,
  baseDelayMs: 1_000,
  maximumDelayMs: 60_000,
};

/** Retries only infrastructure failures, waiting as long as the provider asks or with jittered backoff. */
export async function withInfrastructureRetry<T>(input: {
  readonly operation: () => Promise<T>;
  readonly policy?: BackoffPolicy;
  readonly signal?: AbortSignal | undefined;
  readonly onRetry?: (failure: AgentInfrastructureError, delayMs: number) => Promise<void>;
}): Promise<T> {
  const policy = input.policy ?? defaultBackoff;
  for (let retry = 0; ; retry += 1) {
    try {
      return await input.operation();
    } catch (error: unknown) {
      if (!(error instanceof AgentInfrastructureError) || !error.retryable || retry >= policy.maximumRetries) throw error;
      const ceiling = Math.min(policy.maximumDelayMs, policy.baseDelayMs * 2 ** retry);
      const delayMs = Math.min(
        policy.maximumDelayMs,
        error.retryAfterMs ?? Math.round(ceiling / 2 + Math.random() * (ceiling / 2)),
      );
      await input.onRetry?.(error, delayMs);
      await abortableDelay(delayMs, input.signal);
    }
  }
}

export function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectPromise(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
