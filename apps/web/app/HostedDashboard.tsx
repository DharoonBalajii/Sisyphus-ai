"use client";

import { DashboardApp } from "@sisyphus/ui/dashboard";
import { createSessionDataClient } from "@sisyphus/ui/session-client";
import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { closeLocalAdminSession } from "../lib/auth-actions";
import {
  createSupabaseBrowserClient,
  type SupabaseBrowserSettings,
} from "../lib/supabase/browser";

type HostedDashboardAccess = {
  readonly kind: "authenticated";
  readonly accountLabel: string | undefined;
  readonly csrfToken: string;
  readonly sessionKind: "development-admin" | "supabase";
};

export function HostedDashboard({
  access,
  supabaseSettings,
}: {
  access: HostedDashboardAccess;
  supabaseSettings: SupabaseBrowserSettings;
}) {
  const router = useRouter();
  const client = useMemo(
    () =>
      createSessionDataClient({
        csrfToken: access.csrfToken,
        // The server decides what to show next, so an ended session returns to
        // the sign-in panel instead of polling as if the feed were reconnecting.
        onSessionEnded: () => router.refresh(),
      }),
    [access.csrfToken, router],
  );
  const { projectUrl, publishableKey } = supabaseSettings;
  const supabase = useMemo(
    () => createSupabaseBrowserClient({ projectUrl, publishableKey }),
    [projectUrl, publishableKey],
  );

  async function signOut() {
    if (access.sessionKind === "development-admin") {
      await closeLocalAdminSession({
        csrfToken: access.csrfToken,
        fetcher: (request, init) => fetch(request, init),
      });
    } else {
      await supabase.auth.signOut({ scope: "local" });
    }
    router.replace("/");
    router.refresh();
  }

  return (
    <div className="hosted-dashboard">
      <DashboardApp
        accountLabel={access.accountLabel}
        client={client}
        hostContext={{ kind: "web" }}
        onSignOut={signOut}
      />
    </div>
  );
}
