import {
  SkillRegistrySyncRequestSchema,
  SkillRegistrySyncResponseSchema,
} from "@sisyphus/ui/contracts";
import type { NextRequest } from "next/server";

import {
  requestControlPlane,
  skillSyncTimeoutMilliseconds,
} from "../../../../lib/control-plane";
import { authenticatedMutation } from "../../../../lib/hosted-session";
import { readBoundedRequestBody, requestMediaType } from "../../../../lib/request-body";
import { apiFailure, controlPlaneResponse } from "../../../../lib/route-response";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const authentication = await authenticatedMutation(request);
  if (authentication.kind === "unavailable") {
    return apiFailure({ status: 503, error: "hosted_auth_unavailable", message: "Hosted authentication is unavailable." });
  }
  if (authentication.kind === "forbidden") {
    return apiFailure({ status: 403, error: "csrf_rejected", message: "The synchronization request failed its origin or CSRF check." });
  }
  if (authentication.kind !== "authenticated") {
    return apiFailure({ status: 401, error: "session_required", message: "An authenticated hosted session is required." });
  }
  const encodedBody = await readBoundedRequestBody({ request, maximumBytes: 1_024 });
  if (encodedBody !== "" && requestMediaType(request.headers) !== "application/json") {
    return apiFailure({ status: 400, error: "invalid_sync", message: "The synchronization request must use JSON." });
  }
  let rawBody: unknown;
  try {
    rawBody = encodedBody === undefined ? undefined : encodedBody === "" ? {} : JSON.parse(encodedBody);
  } catch {
    rawBody = undefined;
  }
  const body = SkillRegistrySyncRequestSchema.safeParse(rawBody);
  if (!body.success) {
    return apiFailure({ status: 400, error: "invalid_sync", message: "The reviewed skill revision is invalid." });
  }
  const result = await requestControlPlane({
    configuration: authentication.configuration,
    credential: authentication.credential,
    path: "/v1/skill-registry/sync",
    method: "POST",
    body: body.data,
    timeoutMilliseconds: skillSyncTimeoutMilliseconds,
    parse: (payload) => SkillRegistrySyncResponseSchema.parse(payload),
  });
  return controlPlaneResponse(result);
}
