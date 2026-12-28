"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";
import { authServiceIsUnavailable, saveNewPassword } from "../../../lib/auth-actions";
import {
  createSupabaseBrowserClient,
  type SupabaseBrowserSettings,
} from "../../../lib/supabase/browser";
import { AccessPanel } from "../../AccessPanel";

type UpdatePageState =
  | { readonly kind: "checking" }
  | { readonly kind: "ready" }
  | { readonly kind: "submitting" };

export function UpdatePasswordForm({
  supabaseSettings,
}: {
  supabaseSettings: SupabaseBrowserSettings;
}) {
  const router = useRouter();
  const { projectUrl, publishableKey } = supabaseSettings;
  const [state, setState] = useState<UpdatePageState>({ kind: "checking" });
  const [feedback, setFeedback] = useState<string | undefined>();

  useEffect(() => {
    let active = true;

    async function verifyRecoverySession() {
      const { auth } = createSupabaseBrowserClient({ projectUrl, publishableKey });
      const { data, error } = await auth.getUser();
      if (!active) return;
      if (error !== null || data.user === null) {
        router.replace(
          error !== null && authServiceIsUnavailable(error)
            ? "/?authError=unavailable"
            : "/?authError=recovery",
        );
        router.refresh();
        return;
      }
      setState({ kind: "ready" });
    }

    void verifyRecoverySession();
    return () => {
      active = false;
    };
  }, [projectUrl, publishableKey, router]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.kind !== "ready") return;
    const form = new FormData(event.currentTarget);
    setFeedback(undefined);
    setState({ kind: "submitting" });
    try {
      const { auth } = createSupabaseBrowserClient({ projectUrl, publishableKey });
      const outcome = await saveNewPassword({ auth, form });
      if (outcome.kind === "saved") {
        router.replace("/?authStatus=password-updated");
        router.refresh();
        return;
      }
      setFeedback(outcome.message);
    } catch {
      setFeedback("The password could not be saved. Try again.");
    }
    setState({ kind: "ready" });
  }

  return (
    <AccessPanel announceChanges title="Choose a new password">
      {state.kind === "checking" ? (
        <p>Checking your secure reset link…</p>
      ) : (
        <>
          <p>Use at least 8 characters. You will sign in again when it is saved.</p>
          {feedback === undefined ? null : (
            <p className="access-feedback" role="status">
              {feedback}
            </p>
          )}
          <form className="access-form" onSubmit={submit}>
            <label>
              <span>New password</span>
              <input
                autoComplete="new-password"
                maxLength={128}
                minLength={8}
                name="password"
                required
                type="password"
              />
            </label>
            <label>
              <span>Confirm new password</span>
              <input
                autoComplete="new-password"
                maxLength={128}
                minLength={8}
                name="passwordConfirmation"
                required
                type="password"
              />
            </label>
            <button disabled={state.kind === "submitting"} type="submit">
              {state.kind === "submitting"
                ? "Saving password…"
                : "Save new password"}
            </button>
          </form>
        </>
      )}
    </AccessPanel>
  );
}
