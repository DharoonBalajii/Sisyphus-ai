import type { SupabaseClient } from "@supabase/supabase-js";
import {
  parseAuthEmail,
  parseEmailPassword,
  parsePasswordUpdate,
  parseSignUpCredentials,
  safeAuthContinuation,
} from "./auth-input";

type SupabaseAuth = SupabaseClient["auth"];

type AuthFailure = {
  readonly code?: string | undefined;
  readonly name: string;
  readonly status?: number | undefined;
};

export type AuthOutcome =
  | { readonly kind: "feedback"; readonly message: string }
  | { readonly kind: "signed-in" };

export type AuthDestination =
  | "/?authError=confirmation"
  | "/?authError=recovery"
  | "/?authError=unavailable"
  | "/?authStatus=confirmed"
  | "/?authStatus=password-updated"
  | "/auth/update-password";

const tooManyAttempts = "Too many attempts. Wait a moment and try again.";
const serviceUnreachable =
  "Sisyphus could not reach the sign-in service. Check your connection and try again.";

export function authServiceIsUnavailable(error: AuthFailure): boolean {
  return error.name === "AuthRetryableFetchError";
}

function feedback(message: string): AuthOutcome {
  return { kind: "feedback", message };
}

function failureFeedback(error: AuthFailure, message: string): AuthOutcome {
  if (error.status === 429) return feedback(tooManyAttempts);
  return feedback(authServiceIsUnavailable(error) ? serviceUnreachable : message);
}

export async function openLocalAdminSession(input: {
  readonly fetcher: typeof fetch;
  readonly form: FormData;
}): Promise<AuthOutcome> {
  let response: Response;
  try {
    response = await input.fetcher("/api/auth/development-session", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: input.form.get("username"),
        password: input.form.get("password"),
      }),
    });
  } catch {
    return feedback(
      "The local dashboard server did not respond. Check that it is running and try again.",
    );
  }
  if (response.ok) return { kind: "signed-in" };
  return feedback(
    response.status === 401
      ? "The username or password is incorrect."
      : "The local testing login is unavailable. Open the dashboard on its configured origin and try again.",
  );
}

export async function closeLocalAdminSession(input: {
  readonly csrfToken: string;
  readonly fetcher: typeof fetch;
}): Promise<void> {
  const response = await input
    .fetcher("/api/auth/development-session", {
      method: "DELETE",
      credentials: "same-origin",
      headers: { "X-Sisyphus-CSRF": input.csrfToken },
    })
    .catch(() => undefined);
  // A 401 means the session has already ended.
  if (response?.ok === true || response?.status === 401) return;
  throw new Error("Sign-out did not complete. You are still signed in. Try again.");
}

export async function requestPasswordReset(input: {
  readonly auth: Pick<SupabaseAuth, "resetPasswordForEmail">;
  readonly form: FormData;
  readonly origin: string;
}): Promise<AuthOutcome> {
  let email: string;
  try {
    email = parseAuthEmail(input.form.get("email"));
  } catch {
    return feedback("Enter a valid email address.");
  }
  const { error } = await input.auth.resetPasswordForEmail(email, {
    redirectTo: `${input.origin}/auth/complete?next=${encodeURIComponent("/auth/update-password")}`,
  });
  if (error?.status === 429) return feedback(tooManyAttempts);
  // Only a request that never got an answer is reported. Any answered failure
  // keeps the neutral message, because it can reveal that an account exists.
  if (error !== null && authServiceIsUnavailable(error) && !error.status) {
    return feedback(serviceUnreachable);
  }
  return feedback(
    "If a Sisyphus account exists for that email, a reset link is on its way.",
  );
}

export async function signIn(input: {
  readonly auth: Pick<SupabaseAuth, "signInWithPassword">;
  readonly form: FormData;
}): Promise<AuthOutcome> {
  let credentials;
  try {
    credentials = parseEmailPassword({
      email: input.form.get("email"),
      password: input.form.get("password"),
    });
  } catch {
    return feedback("Enter a valid email and a password of at least 8 characters.");
  }
  const { error } = await input.auth.signInWithPassword(credentials);
  if (error === null) return { kind: "signed-in" };
  if (error.code === "email_not_confirmed") {
    return feedback("Confirm your email from the link in your inbox, then sign in.");
  }
  return failureFeedback(error, "The email or password is incorrect.");
}

export async function signUp(input: {
  readonly auth: Pick<SupabaseAuth, "signUp">;
  readonly form: FormData;
  readonly origin: string;
}): Promise<AuthOutcome> {
  let credentials;
  try {
    credentials = parseSignUpCredentials({
      email: input.form.get("email"),
      name: input.form.get("name"),
      password: input.form.get("password"),
    });
  } catch {
    return feedback(
      "Enter your name, a valid email, and a password of at least 8 characters.",
    );
  }
  const { data, error } = await input.auth.signUp({
    email: credentials.email,
    password: credentials.password,
    options: {
      data: { name: credentials.name },
      emailRedirectTo: `${input.origin}/auth/complete`,
    },
  });
  if (error !== null) {
    return failureFeedback(
      error,
      "The account could not be created. Check the details and try again.",
    );
  }
  return data.session === null
    ? feedback("Check your inbox to confirm the account, then return to sign in.")
    : { kind: "signed-in" };
}

// The Supabase client reads the link itself and accepts only a PKCE code that
// this browser requested. Session tokens in the URL are never adopted, because
// anyone could send a link that signs the reader in to someone else's account.
export async function completeAuthentication(input: {
  readonly auth: Pick<SupabaseAuth, "getSession" | "initialize">;
  readonly currentUrl: () => string;
}): Promise<AuthDestination> {
  const continuation = safeAuthContinuation(
    new URL(input.currentUrl()).searchParams.get("next"),
  );
  const invalidLink =
    continuation === undefined ? "/?authError=confirmation" : "/?authError=recovery";
  const link = await input.auth.initialize();
  if (link.error !== null) {
    return authServiceIsUnavailable(link.error) ? "/?authError=unavailable" : invalidLink;
  }
  // A successful exchange removes the code. One that is still present was not
  // redeemed, so an existing session must not be mistaken for its result.
  if (new URL(input.currentUrl()).searchParams.has("code")) return invalidLink;
  const { data, error } = await input.auth.getSession();
  if (error !== null || data.session === null) return invalidLink;
  return continuation ?? "/?authStatus=confirmed";
}

export async function saveNewPassword(input: {
  readonly auth: Pick<SupabaseAuth, "signOut" | "updateUser">;
  readonly form: FormData;
}): Promise<{ readonly kind: "saved" } | Extract<AuthOutcome, { kind: "feedback" }>> {
  let update;
  try {
    update = parsePasswordUpdate({
      password: input.form.get("password"),
      passwordConfirmation: input.form.get("passwordConfirmation"),
    });
  } catch {
    return {
      kind: "feedback",
      message: "Use at least 8 characters and enter the same password twice.",
    };
  }
  const { error } = await input.auth.updateUser({ password: update.password });
  if (error !== null) {
    return {
      kind: "feedback",
      message:
        error.status === 429
          ? tooManyAttempts
          : authServiceIsUnavailable(error)
            ? serviceUnreachable
            : error.code === "same_password"
              ? "Choose a password that is different from your current one."
              : "The password could not be updated. Request a new reset link and try again.",
    };
  }
  // A reset must also end any session that prompted it.
  await input.auth.signOut({ scope: "global" });
  return { kind: "saved" };
}
