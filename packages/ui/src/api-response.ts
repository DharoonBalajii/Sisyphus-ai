import type { z } from "zod";

import { ApiErrorSchema } from "./contracts.js";
import { SisyphusApiError } from "./data-client.js";

const readTimeoutMilliseconds = 15_000;
// Skill synchronization can wait up to a minute for a Git transfer.
const mutationTimeoutMilliseconds = 75_000;

// A request that never settles would stop the live feed, because the next
// refresh is scheduled only after the current one finishes.
export function requestTimeout(method: "GET" | "POST" | "DELETE"): AbortSignal {
  return AbortSignal.timeout(
    method === "GET" ? readTimeoutMilliseconds : mutationTimeoutMilliseconds,
  );
}

export async function readApiResponse<T>(
  response: Response,
  schema: z.ZodType<T>,
): Promise<T> {
  const payload = parsedJson(await response.text());
  if (!response.ok) {
    const parsedError = ApiErrorSchema.safeParse(payload);
    throw new SisyphusApiError(
      parsedError.success ? parsedError.data.message : `Request failed (${response.status})`,
      response.status,
      parsedError.success ? parsedError.data.requestId : undefined,
      parsedError.success ? parsedError.data.error : undefined,
    );
  }
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new SisyphusApiError(
      "The control plane returned data that does not match the dashboard contract.",
      502,
      undefined,
    );
  }
  return result.data;
}

// A proxy or a crashed server can answer with HTML or an empty body.
function parsedJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
