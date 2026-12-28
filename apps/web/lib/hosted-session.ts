import "server-only";

import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import { SupabaseAccessTokenSchema } from "./auth-input";
import type { ControlPlaneCredential } from "./control-plane";
import {
  csrfTokenForDevelopmentAdminSession,
  DEVELOPMENT_ADMIN_COOKIE_NAME,
  verifyDevelopmentAdminSession,
} from "./development-admin";
import {
  csrfTokenForAccessToken,
  csrfTokenForSession,
  requestPassesMutationGuards,
} from "./hosted-auth";
import {
  loadHostedConfiguration,
  type HostedConfiguration,
} from "./hosted-config";
import type { SupabaseBrowserSettings } from "./supabase/browser";
import { createSupabaseServerClient } from "./supabase/server";

type ConfiguredHostedMode = Extract<HostedConfiguration, { kind: "configured" }>;

export type HostedPageState =
  | { readonly kind: "setup" }
  | {
      readonly kind: "login";
      readonly developmentAdminEnabled: boolean;
      readonly supabase: SupabaseBrowserSettings;
    }
  | { readonly kind: "misconfigured" }
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "authenticated";
      readonly accountLabel: string | undefined;
      readonly csrfToken: string;
      readonly sessionKind: "development-admin" | "supabase";
      readonly supabase: SupabaseBrowserSettings;
    };

export type HostedSupabaseAccess =
  | { readonly kind: "configured"; readonly supabase: SupabaseBrowserSettings }
  | { readonly kind: "misconfigured" }
  | { readonly kind: "setup" };

export type HostedRequestAuthentication =
  | {
      readonly kind: "authenticated";
      readonly configuration: ConfiguredHostedMode;
      readonly credential: ControlPlaneCredential;
      readonly csrfToken: string;
      readonly sessionKind: "development-admin" | "supabase";
      readonly subjectId: string;
    }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "forbidden" };

type SupabaseSession =
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "verified";
      readonly accessToken: string;
      readonly csrfToken: string;
      readonly email: string | undefined;
      readonly subjectId: string;
    };

async function verifiedSupabaseSession(
  configuration: ConfiguredHostedMode,
): Promise<SupabaseSession> {
  const supabase = await createSupabaseServerClient(configuration);
  const claimsResult = await supabase.auth.getClaims();
  if (claimsResult.data === null || claimsResult.error !== null) {
    // An outage does not end the session, so it must not look like a sign-out.
    return isAuthRetryableFetchError(claimsResult.error)
      ? { kind: "unavailable" }
      : { kind: "absent" };
  }
  const { email, session_id: sessionId, sub: subjectId } = claimsResult.data.claims;
  if (typeof subjectId !== "string" || subjectId.length === 0) {
    return { kind: "absent" };
  }
  const sessionResult = await supabase.auth.getSession();
  const accessToken = SupabaseAccessTokenSchema.safeParse(
    sessionResult.data.session?.access_token,
  );
  if (!accessToken.success) {
    return { kind: "absent" };
  }
  return {
    kind: "verified",
    accessToken: accessToken.data,
    csrfToken:
      typeof sessionId === "string" && sessionId.length > 0
        ? csrfTokenForSession({ sessionId, subjectId })
        : csrfTokenForAccessToken(accessToken.data),
    email: typeof email === "string" ? email : undefined,
    subjectId,
  };
}

async function verifiedDevelopmentAdminSession(
  configuration: ConfiguredHostedMode,
): Promise<
  | {
      readonly csrfToken: string;
      readonly sessionId: string;
    }
  | undefined
> {
  if (configuration.developmentAdmin.kind === "disabled") {
    return undefined;
  }
  const cookieStore = await cookies();
  const session = verifyDevelopmentAdminSession(
    cookieStore.get(DEVELOPMENT_ADMIN_COOKIE_NAME)?.value,
    {
      publicOrigin: configuration.publicOrigin,
      sessionSecret: configuration.developmentAdmin.sessionSecret,
    },
  );
  if (session === undefined) {
    return undefined;
  }
  return {
    csrfToken: csrfTokenForDevelopmentAdminSession({
      sessionId: session.sessionId,
      sessionSecret: configuration.developmentAdmin.sessionSecret,
    }),
    sessionId: session.sessionId,
  };
}

function configuredMode():
  | { readonly kind: "configured"; readonly value: ConfiguredHostedMode }
  | { readonly kind: "setup" }
  | { readonly kind: "misconfigured" } {
  let configuration: HostedConfiguration;
  try {
    configuration = loadHostedConfiguration();
  } catch {
    return { kind: "misconfigured" };
  }
  return configuration.kind === "unconfigured"
    ? { kind: "setup" }
    : { kind: "configured", value: configuration };
}

function browserSettings(configuration: ConfiguredHostedMode): SupabaseBrowserSettings {
  return {
    projectUrl: configuration.supabaseUrl,
    publishableKey: configuration.supabasePublishableKey,
  };
}

export function hostedSupabaseAccess(): HostedSupabaseAccess {
  const mode = configuredMode();
  return mode.kind === "configured"
    ? { kind: "configured", supabase: browserSettings(mode.value) }
    : mode;
}

export async function hostedPageState(): Promise<HostedPageState> {
  const mode = configuredMode();
  if (mode.kind !== "configured") {
    return mode;
  }
  const supabase = browserSettings(mode.value);
  const developmentSession = await verifiedDevelopmentAdminSession(mode.value);
  if (developmentSession !== undefined) {
    return {
      kind: "authenticated",
      accountLabel: "admin · Local testing",
      csrfToken: developmentSession.csrfToken,
      sessionKind: "development-admin",
      supabase,
    };
  }
  const developmentAdminEnabled = mode.value.developmentAdmin.kind === "enabled";
  const session = await verifiedSupabaseSession(mode.value);
  if (session.kind === "unavailable" && !developmentAdminEnabled) {
    return { kind: "unavailable" };
  }
  if (session.kind !== "verified") {
    return { kind: "login", developmentAdminEnabled, supabase };
  }
  return {
    kind: "authenticated",
    accountLabel: session.email,
    csrfToken: session.csrfToken,
    sessionKind: "supabase",
    supabase,
  };
}

export async function authenticateHostedRequest(): Promise<HostedRequestAuthentication> {
  const mode = configuredMode();
  if (mode.kind !== "configured") {
    return { kind: "unavailable" };
  }
  const developmentSession = await verifiedDevelopmentAdminSession(mode.value);
  if (
    developmentSession !== undefined &&
    mode.value.developmentAdmin.kind === "enabled"
  ) {
    return {
      kind: "authenticated",
      configuration: mode.value,
      credential: {
        kind: "development-admin",
        token: mode.value.developmentAdmin.apiToken,
      },
      csrfToken: developmentSession.csrfToken,
      sessionKind: "development-admin",
      subjectId: "local-admin",
    };
  }
  const session = await verifiedSupabaseSession(mode.value);
  if (session.kind !== "verified") {
    return { kind: session.kind === "absent" ? "unauthorized" : "unavailable" };
  }
  return {
    kind: "authenticated",
    configuration: mode.value,
    credential: { kind: "supabase", token: session.accessToken },
    csrfToken: session.csrfToken,
    sessionKind: "supabase",
    subjectId: session.subjectId,
  };
}

export async function authenticatedMutation(
  request: NextRequest,
): Promise<HostedRequestAuthentication> {
  const authentication = await authenticateHostedRequest();
  if (authentication.kind !== "authenticated") {
    return authentication;
  }
  return requestPassesMutationGuards({
    headers: request.headers,
    publicOrigin: authentication.configuration.publicOrigin,
    csrfToken: authentication.csrfToken,
  })
    ? authentication
    : { kind: "forbidden" };
}
