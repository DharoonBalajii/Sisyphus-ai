"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { completeAuthentication } from "../../../lib/auth-actions";
import {
  createSupabaseBrowserClient,
  type SupabaseBrowserSettings,
} from "../../../lib/supabase/browser";
import { AccessPanel } from "../../AccessPanel";

export function CompleteAuthentication({
  supabaseSettings,
}: {
  supabaseSettings: SupabaseBrowserSettings;
}) {
  const router = useRouter();
  const { projectUrl, publishableKey } = supabaseSettings;

  useEffect(() => {
    let active = true;

    async function complete() {
      const { auth } = createSupabaseBrowserClient({ projectUrl, publishableKey });
      const destination = await completeAuthentication({
        auth,
        currentUrl: () => window.location.href,
      }).catch(() => "/?authError=unavailable" as const);
      if (!active) {
        return;
      }
      router.replace(destination);
      router.refresh();
    }

    void complete();
    return () => {
      active = false;
    };
  }, [projectUrl, publishableKey, router]);

  return (
    <AccessPanel announceChanges title="Finishing authentication">
      <p>Securing your session and opening the next step…</p>
    </AccessPanel>
  );
}
