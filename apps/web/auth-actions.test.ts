import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import {
  closeLocalAdminSession,
  completeAuthentication,
  openLocalAdminSession,
  requestPasswordReset,
  saveNewPassword,
  signIn,
} from "./lib/auth-actions";

const origin = "https://sisyphus.example.test";
const unreachable = new AuthRetryableFetchError("fetch failed", 0);

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
}

describe("signing in", () => {
  const credentials = form({ email: "ada@example.test", password: "correct horse" });

  it.each([
    [unreachable, /could not reach the sign-in service/u],
    [new AuthApiError("Slow down", 429, "over_request_rate_limit"), /Too many attempts/u],
    [new AuthApiError("Not confirmed", 400, "email_not_confirmed"), /Confirm your email/u],
    [new AuthApiError("Invalid", 400, "invalid_credentials"), /password is incorrect/u],
  ])("explains %s", async (error, message) => {
    const signInWithPassword = vi.fn().mockResolvedValue({ data: {}, error });
    const outcome = await signIn({ auth: { signInWithPassword }, form: credentials });
    expect(outcome).toEqual({ kind: "feedback", message: expect.stringMatching(message) });
  });

  it("answers the local login form when the server is down", async () => {
    const outcome = await openLocalAdminSession({
      fetcher: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
      form: form({ username: "admin", password: "admin" }),
    });
    expect(outcome).toEqual({
      kind: "feedback",
      message: expect.stringContaining("did not respond"),
    });
  });

  it("does not report a sign-out that the server refused", async () => {
    const close = (response: Promise<Response>) =>
      closeLocalAdminSession({ csrfToken: "a".repeat(64), fetcher: () => response });

    await expect(close(Promise.reject(new TypeError("Failed to fetch")))).rejects.toThrow(/still signed in/u);
    await expect(close(Promise.resolve(new Response(null, { status: 403 })))).rejects.toThrow(/still signed in/u);
    await expect(close(Promise.resolve(new Response(null, { status: 401 })))).resolves.toBeUndefined();
  });
});

describe("password recovery", () => {
  it("reports only requests that never got an answer", async () => {
    const request = (error: unknown) =>
      requestPasswordReset({
        auth: { resetPasswordForEmail: vi.fn().mockResolvedValue({ data: null, error }) },
        form: form({ email: "ada@example.test" }),
        origin,
      });

    expect(await request(unreachable)).toMatchObject({
      message: expect.stringContaining("could not reach"),
    });
    // The mail hook fails only for accounts that exist.
    expect(await request(new AuthRetryableFetchError("Hook failed", 502))).toEqual(await request(null));
  });

  it("ends every session after the password changes and names a reused password", async () => {
    const signOut = vi.fn().mockResolvedValue({ error: null });
    const updateUser = vi.fn().mockResolvedValue({ data: {}, error: null });
    const password = form({ password: "correct horse", passwordConfirmation: "correct horse" });

    expect(await saveNewPassword({ auth: { signOut, updateUser }, form: password })).toEqual({ kind: "saved" });
    expect(signOut).toHaveBeenCalledWith({ scope: "global" });

    updateUser.mockResolvedValue({ error: new AuthApiError("Same", 422, "same_password") });
    expect(await saveNewPassword({ auth: { signOut, updateUser }, form: password })).toMatchObject({
      message: expect.stringContaining("different from your current one"),
    });
  });
});

describe("completing an authentication link", () => {
  const session = { access_token: "header.payload.signature" };

  function complete(input: { url: string; urlAfter?: string; error?: unknown }) {
    let url = input.url;
    return completeAuthentication({
      auth: {
        getSession: vi.fn().mockResolvedValue({ data: { session }, error: null }),
        initialize: vi.fn(async () => {
          url = input.urlAfter ?? url;
          return { error: (input.error ?? null) as null };
        }),
      },
      currentUrl: () => url,
    });
  }

  it("continues only after the browser redeems its own code", async () => {
    const recovery = `${origin}/auth/complete?next=%2Fauth%2Fupdate-password`;

    expect(await complete({ url: `${recovery}&code=abc`, urlAfter: recovery })).toBe("/auth/update-password");
    expect(await complete({ url: `${recovery}&code=abc` })).toBe("/?authError=recovery");
    expect(await complete({ url: `${origin}/auth/complete?code=abc`, error: unreachable })).toBe(
      "/?authError=unavailable",
    );
  });

  it("refuses a link that carries somebody else's session tokens", async () => {
    vi.resetModules();
    const cookieJar = { cookie: "" };
    const location = {
      href: `${origin}/auth/complete#access_token=attacker.session.token&refresh_token=attacker&expires_in=3600&token_type=bearer`,
    };
    const requests = vi.fn<typeof fetch>(async () => Response.json({ id: "attacker" }));
    vi.stubGlobal("fetch", requests);
    vi.stubGlobal("document", Object.assign(cookieJar, { visibilityState: "visible" }));
    vi.stubGlobal("window", {
      addEventListener: () => undefined,
      document: cookieJar,
      history: { replaceState: () => undefined, state: null },
      location,
    });
    try {
      const { createSupabaseBrowserClient } = await import("./lib/supabase/browser");
      const { auth } = createSupabaseBrowserClient({
        projectUrl: "https://project-ref.supabase.co",
        publishableKey: "sb_publishable_test-key-for-browser-auth",
      });

      expect(await completeAuthentication({ auth, currentUrl: () => location.href })).toBe(
        "/?authError=confirmation",
      );
      await auth.stopAutoRefresh();
      expect(cookieJar.cookie).toBe("");
      expect(requests).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
