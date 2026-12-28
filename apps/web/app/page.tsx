import { AccessPanel, ConnectionGuidance } from "./AccessPanel";
import { AuthPanel } from "./AuthPanel";
import { HostedDashboard } from "./HostedDashboard";
import { hostedPageState } from "../lib/hosted-session";
import type { SupabaseBrowserSettings } from "../lib/supabase/browser";

export const dynamic = "force-dynamic";

interface DashboardPageProps {
  searchParams: Promise<{
    readonly authError?: string | string[];
    readonly authStatus?: string | string[];
  }>;
}

export default async function DashboardPage({ searchParams }: DashboardPageProps) {
  const [state, query] = await Promise.all([hostedPageState(), searchParams]);
  switch (state.kind) {
    case "setup":
    case "misconfigured":
      return <ConnectionGuidance kind={state.kind} />;
    case "unavailable":
      return (
        <AccessPanel title="Authentication is temporarily unavailable">
          Sisyphus could not verify your session. You are still signed in. Reload
          this page in a moment.
        </AccessPanel>
      );
    case "authenticated":
      return (
        <HostedDashboard
          access={{
            kind: "authenticated",
            accountLabel: state.accountLabel,
            csrfToken: state.csrfToken,
            sessionKind: state.sessionKind,
          }}
          supabaseSettings={state.supabase}
        />
      );
    case "login":
      return (
        <LoginPanel
          developmentAdminEnabled={state.developmentAdminEnabled}
          initialMessage={
            query.authStatus === "confirmed"
              ? "Email confirmed. Sign in to continue."
              : query.authStatus === "password-updated"
                ? "Password updated. Sign in with your new password."
              : query.authError === "confirmation"
                ? "The confirmation link is invalid or expired."
                : query.authError === "recovery"
                  ? "The password-reset link is invalid or expired. Request a new one."
                : query.authError === "configuration"
                  ? "Supabase authentication is not configured."
                : query.authError === "unavailable"
                  ? "The sign-in service did not respond. Open the link from your email again in a moment."
                  : undefined
          }
          supabaseSettings={state.supabase}
        />
      );
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

function LoginPanel({
  developmentAdminEnabled,
  initialMessage,
  supabaseSettings,
}: {
  developmentAdminEnabled: boolean;
  initialMessage: string | undefined;
  supabaseSettings: SupabaseBrowserSettings;
}) {
  return (
    <AccessPanel title="Welcome to Sisyphus">
      <AuthPanel
        developmentAdminEnabled={developmentAdminEnabled}
        initialMessage={initialMessage}
        supabaseSettings={supabaseSettings}
      />
    </AccessPanel>
  );
}
