import { createHash, timingSafeEqual } from "node:crypto";
import { HostedCsrfTokenSchema } from "@sisyphus/ui/contracts";
import { SupabaseAccessTokenSchema } from "./auth-input";

export {
  loadHostedConfiguration,
  parseHostedConfiguration,
  type HostedConfiguration,
} from "./hosted-config";

export function csrfTokenForAccessToken(accessToken: string): string {
  const token = SupabaseAccessTokenSchema.parse(accessToken);
  return createHash("sha256")
    .update("sisyphus-hosted-csrf:v2\0", "utf8")
    .update(token, "utf8")
    .digest("hex");
}

// Supabase replaces the access token about once an hour. The session ID stays
// the same, so an open dashboard keeps a CSRF token that the server accepts.
export function csrfTokenForSession(input: {
  readonly sessionId: string;
  readonly subjectId: string;
}): string {
  return createHash("sha256")
    .update("sisyphus-hosted-csrf:v3\0", "utf8")
    .update(input.subjectId, "utf8")
    .update("\0", "utf8")
    .update(input.sessionId, "utf8")
    .digest("hex");
}

export function requestPassesMutationGuards(input: {
  headers: Headers;
  publicOrigin: string;
  csrfToken: string;
}): boolean {
  if (!requestHasTrustedOrigin(input)) {
    return false;
  }
  const providedToken = input.headers.get("x-sisyphus-csrf");
  const expected = HostedCsrfTokenSchema.safeParse(input.csrfToken);
  const provided = HostedCsrfTokenSchema.safeParse(providedToken);
  if (!expected.success || !provided.success) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(expected.data, "hex"),
    Buffer.from(provided.data, "hex"),
  );
}

export function requestHasTrustedOrigin(input: {
  headers: Headers;
  publicOrigin: string;
}): boolean {
  const origin = input.headers.get("origin");
  const fetchSite = input.headers.get("sec-fetch-site");
  if (origin === input.publicOrigin) {
    return fetchSite === "same-origin" || fetchSite === "none";
  }
  return (
    (origin === null || origin === "null") && fetchSite === "same-origin"
  );
}
