"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useMemo, useState, useTransition } from "react";
import {
  type AuthOutcome,
  openLocalAdminSession,
  requestPasswordReset,
  signIn,
  signUp,
} from "../lib/auth-actions";
import {
  createSupabaseBrowserClient,
  type SupabaseBrowserSettings,
} from "../lib/supabase/browser";

type AuthMode = "local-admin" | "recover" | "sign-in" | "sign-up";

export function AuthPanel({
  developmentAdminEnabled,
  initialMessage,
  supabaseSettings,
}: {
  developmentAdminEnabled: boolean;
  initialMessage: string | undefined;
  supabaseSettings: SupabaseBrowserSettings;
}) {
  const router = useRouter();
  const { projectUrl, publishableKey } = supabaseSettings;
  const supabase = useMemo(
    () => createSupabaseBrowserClient({ projectUrl, publishableKey }),
    [projectUrl, publishableKey],
  );
  const [mode, setMode] = useState<AuthMode>(
    developmentAdminEnabled ? "local-admin" : "sign-in",
  );
  const [submitting, setSubmitting] = useState(false);
  const [opening, startOpening] = useTransition();
  const [feedback, setFeedback] = useState<string | undefined>(initialMessage);
  const pending = submitting || opening;

  function authenticate(form: FormData): Promise<AuthOutcome> {
    const { auth } = supabase;
    const { origin } = window.location;
    switch (mode) {
      case "local-admin":
        return openLocalAdminSession({
          fetcher: (request, init) => fetch(request, init),
          form,
        });
      case "recover":
        return requestPasswordReset({ auth, form, origin });
      case "sign-in":
        return signIn({ auth, form });
      case "sign-up":
        return signUp({ auth, form, origin });
      default: {
        const exhaustive: never = mode;
        return exhaustive;
      }
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    setSubmitting(true);
    setFeedback(undefined);
    try {
      const outcome = await authenticate(form);
      if (outcome.kind === "feedback") {
        setFeedback(outcome.message);
        return;
      }
      startOpening(() => {
        router.replace("/");
        router.refresh();
      });
    } catch {
      setFeedback("Authentication could not be completed. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <p>
        {mode === "local-admin"
          ? "Local testing is enabled. Use admin as both the username and password to open the live dashboard."
          : mode === "recover"
          ? "Enter your account email and Sisyphus will send a secure password-reset link."
          : "Sign in with your Sisyphus user account. New accounts must confirm their email before the live dashboard opens."}
      </p>
      <div
        className={
          developmentAdminEnabled
            ? "auth-mode-switch has-local-admin"
            : "auth-mode-switch"
        }
        aria-label="Authentication mode"
      >
        {developmentAdminEnabled ? (
          <button
            aria-pressed={mode === "local-admin"}
            className={mode === "local-admin" ? "is-active" : undefined}
            onClick={() => {
              setMode("local-admin");
              setFeedback(undefined);
            }}
            type="button"
          >
            Test admin
          </button>
        ) : null}
        <button
          aria-pressed={mode === "sign-in"}
          className={mode === "sign-in" ? "is-active" : undefined}
          onClick={() => {
            setMode("sign-in");
            setFeedback(undefined);
          }}
          type="button"
        >
          Sign in
        </button>
        <button
          aria-pressed={mode === "sign-up"}
          className={mode === "sign-up" ? "is-active" : undefined}
          onClick={() => {
            setMode("sign-up");
            setFeedback(undefined);
          }}
          type="button"
        >
          Create account
        </button>
      </div>
      {feedback === undefined ? null : (
        <p className="access-feedback" role="status">
          {feedback}
        </p>
      )}
      <form className="access-form" onSubmit={submit}>
        {mode === "sign-up" ? (
          <label>
            <span>Name</span>
            <input
              autoComplete="name"
              maxLength={80}
              name="name"
              required
              type="text"
            />
          </label>
        ) : null}
        {mode === "local-admin" ? (
          <label>
            <span>Username</span>
            <input
              autoComplete="username"
              defaultValue="admin"
              maxLength={128}
              name="username"
              required
              type="text"
            />
          </label>
        ) : (
          <label>
            <span>Email</span>
            <input
              autoComplete="email"
              maxLength={320}
              name="email"
              required
              type="email"
            />
          </label>
        )}
        {mode === "recover" ? null : (
          <label>
            <span>Password</span>
            <input
              autoComplete={
                mode === "sign-up" ? "new-password" : "current-password"
              }
              defaultValue={mode === "local-admin" ? "admin" : undefined}
              maxLength={128}
              minLength={mode === "local-admin" ? 5 : 8}
              name="password"
              required
              type="password"
            />
          </label>
        )}
        {mode === "sign-in" ? (
          <button
            className="auth-text-button"
            onClick={() => {
              setMode("recover");
              setFeedback(undefined);
            }}
            type="button"
          >
            Forgot password?
          </button>
        ) : mode === "recover" ? (
          <button
            className="auth-text-button"
            onClick={() => {
              setMode("sign-in");
              setFeedback(undefined);
            }}
            type="button"
          >
            Back to sign in
          </button>
        ) : null}
        <button disabled={pending} type="submit">
          {pending
            ? "Please wait…"
            : mode === "recover"
              ? "Send reset link"
              : mode === "local-admin"
                ? "Open local dashboard"
                : mode === "sign-in"
                  ? "Sign in securely"
                  : "Create account"}
        </button>
      </form>
    </>
  );
}
