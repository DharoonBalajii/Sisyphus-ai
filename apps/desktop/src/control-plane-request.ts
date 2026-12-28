import { ApiErrorSchema } from "@sisyphus/ui/contracts";

const defaultTimeoutMilliseconds = 10_000;
// The control plane allows one Git transfer 20 seconds and then reads every
// skill, so synchronization needs longer than an ordinary request.
export const skillSyncTimeoutMilliseconds = 60_000;

export class ControlPlaneRequestError extends Error {
  public constructor(
    message: string,
    public readonly code: string | undefined,
  ) {
    super(message);
    this.name = "ControlPlaneRequestError";
  }
}

export async function requestControlPlane(input: {
  readonly origin: string;
  readonly token: string;
  readonly path: string;
  readonly method?: "GET" | "POST" | "DELETE";
  readonly body?: unknown;
  readonly timeoutMilliseconds?: number;
  readonly fetcher?: typeof fetch;
}): Promise<unknown> {
  const response = await (input.fetcher ?? fetch)(`${input.origin}${input.path}`, {
    method: input.method ?? "GET",
    headers: {
      authorization: `Bearer ${input.token}`,
      // The control plane rejects an empty body that is declared as JSON.
      ...(input.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
    redirect: "error",
    signal: AbortSignal.timeout(input.timeoutMilliseconds ?? defaultTimeoutMilliseconds),
  });
  const payload: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const parsed = ApiErrorSchema.safeParse(payload);
    throw new ControlPlaneRequestError(
      parsed.success ? parsed.data.message : `Control plane returned HTTP ${response.status}.`,
      parsed.success ? parsed.data.error : undefined,
    );
  }
  if (payload === undefined) {
    throw new Error("The control plane returned an unreadable response.");
  }
  return payload;
}
