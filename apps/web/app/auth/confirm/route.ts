import { type AuthDestination, authServiceIsUnavailable } from "../../../lib/auth-actions";
import { loadHostedConfiguration } from "../../../lib/hosted-config";
import { createSupabaseServerClient } from "../../../lib/supabase/server";

type SupportedEmailOtpType = "email" | "recovery" | "signup";

export async function GET(request: Request) {
  let configuration;
  try {
    configuration = loadHostedConfiguration();
  } catch {
    return redirectTo("/?authError=configuration");
  }
  if (configuration.kind === "unconfigured") {
    return redirectTo("/?authError=configuration");
  }
  const url = new URL(request.url);
  const tokenHash = url.searchParams.get("token_hash");
  const type = parseEmailOtpType(url.searchParams.get("type"));
  if (tokenHash === null || type === undefined) {
    return redirectTo("/?authError=confirmation");
  }
  const supabase = await createSupabaseServerClient(configuration);
  const { error } = await supabase.auth.verifyOtp({
    token_hash: tokenHash,
    type,
  });
  if (error === null) {
    return redirectTo(
      type === "recovery" ? "/auth/update-password" : "/?authStatus=confirmed",
    );
  }
  if (authServiceIsUnavailable(error)) {
    return redirectTo("/?authError=unavailable");
  }
  return redirectTo(
    type === "recovery" ? "/?authError=recovery" : "/?authError=confirmation",
  );
}

// Next.js answers HEAD with the GET handler unless it is defined. Mail scanners
// probe links with HEAD, which would use up the one-time token.
export function HEAD() {
  return new Response(null, { status: 204, headers: privateHeaders });
}

const privateHeaders = { "Cache-Control": "no-store, private" };

// Behind a proxy, request.url holds the internal address of this server. A
// relative location keeps the browser on the origin that receives the cookies.
function redirectTo(location: AuthDestination | "/?authError=configuration"): Response {
  return new Response(null, {
    status: 307,
    headers: { ...privateHeaders, Location: location },
  });
}

function parseEmailOtpType(input: string | null): SupportedEmailOtpType | undefined {
  return input === "email" || input === "recovery" || input === "signup"
    ? input
    : undefined;
}
