import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";
import { contentSecurityPolicy } from "./lib/content-security-policy";
import type { HostedConfiguration } from "./lib/hosted-auth";
import { loadHostedConfiguration } from "./lib/hosted-config";

const contentSecurityPolicyHeader = "Content-Security-Policy";

export async function middleware(request: NextRequest) {
  const configuration = usableConfiguration();
  const policy = contentSecurityPolicy({
    development: process.env.NODE_ENV === "development",
    nonce: crypto.randomUUID().replaceAll("-", ""),
    supabaseUrl: configuration?.supabaseUrl,
  });
  // Next.js reads the nonce for its own scripts from this request header.
  request.headers.set(contentSecurityPolicyHeader, policy);
  const response =
    configuration === undefined
      ? NextResponse.next({ request })
      : await refreshSession(request, configuration);
  response.headers.set(contentSecurityPolicyHeader, policy);
  return response;
}

function usableConfiguration() {
  try {
    const configuration = loadHostedConfiguration();
    return configuration.kind === "configured" ? configuration : undefined;
  } catch {
    return undefined;
  }
}

async function refreshSession(
  request: NextRequest,
  configuration: Extract<HostedConfiguration, { kind: "configured" }>,
): Promise<NextResponse> {
  let response = NextResponse.next({ request });
  const supabase = createServerClient(
    configuration.supabaseUrl,
    configuration.supabasePublishableKey,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll(cookiesToSet, headers) {
          for (const { name, value } of cookiesToSet) {
            request.cookies.set(name, value);
          }
          response = NextResponse.next({ request });
          for (const { name, value, options } of cookiesToSet) {
            response.cookies.set(name, value, options);
          }
          for (const [name, value] of Object.entries(headers)) {
            response.headers.set(name, value);
          }
        },
      },
    },
  );

  await supabase.auth.getClaims();
  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|icon.jpg|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
