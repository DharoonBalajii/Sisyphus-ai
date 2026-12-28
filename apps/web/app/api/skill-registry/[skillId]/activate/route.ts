import { SkillRegistryDetailResponseSchema } from "@sisyphus/ui/contracts";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { requestControlPlane } from "../../../../../lib/control-plane";
import { authenticatedMutation } from "../../../../../lib/hosted-session";
import { apiFailure, controlPlaneResponse } from "../../../../../lib/route-response";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface ActivateSkillRouteContext {
  params: Promise<{ readonly skillId: string }>;
}

export async function POST(request: NextRequest, context: ActivateSkillRouteContext) {
  const authentication = await authenticatedMutation(request);
  if (authentication.kind === "unavailable") {
    return apiFailure({ status: 503, error: "hosted_auth_unavailable", message: "Hosted authentication is unavailable." });
  }
  if (authentication.kind === "forbidden") {
    return apiFailure({ status: 403, error: "csrf_rejected", message: "The skill activation request failed its origin or CSRF check." });
  }
  if (authentication.kind !== "authenticated") {
    return apiFailure({ status: 401, error: "session_required", message: "An authenticated hosted session is required." });
  }
  const params = z.object({ skillId: z.string().regex(/^[a-z0-9-]+$/u) }).strict().safeParse(await context.params);
  if (!params.success) {
    return apiFailure({ status: 400, error: "invalid_skill", message: "The skill identifier is invalid." });
  }
  const result = await requestControlPlane({
    configuration: authentication.configuration,
    credential: authentication.credential,
    path: `/v1/skill-registry/${encodeURIComponent(params.data.skillId)}/activate`,
    method: "POST",
    parse: (payload) => SkillRegistryDetailResponseSchema.parse(payload),
  });
  return controlPlaneResponse(result);
}
