import { createHmac, timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_EMAIL_TEMPLATE_ALIASES,
  parseAuthEmailConfiguration,
  parseAuthEmailHookPayload,
  planAuthEmails,
} from "../../supabase/functions/_shared/auth-email";

// The function runs on Deno and loads this package by URL. The stand-in checks
// signatures as the Standard Webhooks specification describes.
vi.mock("https://esm.sh/standardwebhooks@1.0.0", () => ({
  Webhook: class {
    constructor(private readonly secret: string) {}
    verify(body: string, headers: Record<string, string>): unknown {
      const expected = Buffer.from(signature(this.secret, body));
      const received = Buffer.from(headers["webhook-signature"] ?? "");
      if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
        throw new Error("No matching signature found");
      }
      return JSON.parse(body);
    }
  },
}));

const configuration = parseAuthEmailConfiguration({
  hookSecret: "v1,whsec_this-is-a-long-test-hook-secret",
  privacyUrl: undefined,
  resendApiKey: "re_this-is-a-long-test-resend-key",
  sender: undefined,
  unsubscribeUrl: undefined,
  webOrigin: "http://localhost:3000",
});

describe("Supabase auth email hook planning", () => {
  it("maps signup to the published verification and welcome templates", () => {
    const hook = parseAuthEmailHookPayload(
      hookPayload({ action: "signup", name: "  Ada   Lovelace  " }),
    );
    const emails = planAuthEmails(hook, configuration);

    expect(emails).toHaveLength(2);
    expect(emails.map((email) => email.request.template.id)).toEqual([
      AUTH_EMAIL_TEMPLATE_ALIASES.verification,
      AUTH_EMAIL_TEMPLATE_ALIASES.welcome,
    ]);
    expect(emails[0]?.request.template.variables).toEqual({
      name: "Ada Lovelace",
      verification_code: "305805",
      verification_url:
        "http://localhost:3000/auth/confirm?token_hash=0123456789abcdef0123456789abcdef&type=signup",
    });
    expect(emails[1]?.request.template.variables).toEqual({
      dashboard_url: "http://localhost:3000/",
      name: "Ada Lovelace",
      privacy_url: "http://localhost:3000/privacy",
      unsubscribe_url: "http://localhost:3000/unsubscribe",
    });
    expect(emails[1]?.idempotencyKey).toBe(
      "sisyphus/welcome/8484b834-f29e-4af2-bf42-80644d154f76",
    );
  });

  it("maps recovery to the published password reset template", () => {
    const hook = parseAuthEmailHookPayload(
      hookPayload({ action: "recovery", name: undefined }),
    );
    const [email] = planAuthEmails(hook, configuration);

    expect(email?.request.template).toEqual({
      id: AUTH_EMAIL_TEMPLATE_ALIASES.passwordReset,
      variables: {
        name: "Developer",
        reset_url:
          "http://localhost:3000/auth/confirm?token_hash=0123456789abcdef0123456789abcdef&type=recovery",
      },
    });
  });

  it("uses only the configured origin and rejects unsupported actions", () => {
    const hook = parseAuthEmailHookPayload(
      hookPayload({ action: "signup", name: "Grace" }),
    );
    const [email] = planAuthEmails(hook, configuration);

    expect(email?.request.template.variables.verification_url).not.toContain(
      "attacker.example.test",
    );
    expect(() =>
      parseAuthEmailHookPayload(
        hookPayload({ action: "magiclink", name: "Grace" }),
      ),
    ).toThrow(/Unsupported email action/u);
  });

  it.each([
    ["Ada Lovelace", "Ada Lovelace"],
    ["Miles O'Brien & Co", "Miles O&#39;Brien &amp; Co"],
    ['<img src=x onerror="alert(1)"> Ada', "&lt;img src=x onerror=&quot;alert(1)&quot;&gt; Ada"],
    ['Ada <a href="https://attacker.example.test">click</a>', "Ada &lt;a"],
    ["You won! Claim at https://attacker.example.test/free now", "You won! Claim at now"],
    ["Visit attacker.com/free or www.attacker.test", "Visit or"],
    ["Pay ATTACKER.COM Attacker.Com Attacker\u3002Com", "Pay Attacker. Com Attacker. Com"],
    ["Write to win@attacker.test or javascript:alert(1)", "Write to or"],
    ["Open attacker\u200b.com or attacker\u3002com or 203.0.113.7/x", "Open or or"],
    ["Ada\u0000\u0007 Love\u202elace\nX", "Ada Lovelace X"],
    ["Dr.Smith J.R.R. Tolkien", "Dr. Smith J.R.R. Tolkien"],
    ["Priya s/o Raman", "Priya s/o Raman"],
    ["\u0b85\u0b95\u0bbf\u0bb2\u0ba9\u0bcd", "\u0b85\u0b95\u0bbf\u0bb2\u0ba9\u0bcd"],
    ["n".repeat(500), "n".repeat(80)],
    ["<".repeat(500), "Developer"],
    ["https://attacker.example.test", "Developer"],
  ])("makes the user-chosen name %j safe for email", (name, expected) => {
    const hook = parseAuthEmailHookPayload(hookPayload({ action: "signup", name }));
    const emails = planAuthEmails(hook, configuration);

    expect(emails.map((email) => email.request.template.variables.name)).toEqual([
      expected,
      expected,
    ]);
  });

  it("rejects public HTTP origins and malformed secrets", () => {
    expect(() =>
      parseAuthEmailConfiguration({
        hookSecret: "v1,whsec_this-is-a-long-test-hook-secret",
        privacyUrl: undefined,
        resendApiKey: "re_this-is-a-long-test-resend-key",
        sender: undefined,
        unsubscribeUrl: undefined,
        webOrigin: "http://sisyphus.example.test",
      }),
    ).toThrow(/HTTPS/u);
    expect(() =>
      parseAuthEmailConfiguration({
        hookSecret: "not-a-standard-webhook-secret",
        privacyUrl: undefined,
        resendApiKey: "re_this-is-a-long-test-resend-key",
        sender: undefined,
        unsubscribeUrl: undefined,
        webOrigin: "http://localhost:3000",
      }),
    ).toThrow(/invalid format/u);
  });
});

describe("Supabase auth email hook delivery", () => {
  const provider = vi.fn<typeof fetch>();
  let handler: (request: Request) => Promise<Response>;

  beforeEach(async () => {
    const environment: Record<string, string> = {
      RESEND_API_KEY: "re_this-is-a-long-test-resend-key",
      SEND_EMAIL_HOOK_SECRET: `v1,whsec_${hookSecret}`,
      SISYPHUS_WEB_ORIGIN: "https://sisyphus.example.test",
    };
    vi.resetModules();
    vi.stubGlobal("fetch", provider);
    vi.stubGlobal("Deno", {
      env: { get: (name: string) => environment[name] },
      serve: (serve: typeof handler) => {
        handler = serve;
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Deno loads this file, so the web TypeScript project does not resolve it.
    const entrypoint = "../../supabase/functions/send-auth-email/index.ts";
    await import(entrypoint);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    provider.mockReset();
    vi.unstubAllGlobals();
  });

  function answerPerTemplate(statuses: Record<string, number>) {
    provider.mockImplementation(async (_url, init) => {
      const { template } = JSON.parse(String(init?.body)) as { template: { id: string } };
      return Response.json({ id: "email-1" }, { status: statuses[template.id] ?? 200 });
    });
  }

  it("completes the sign-up when only the welcome email is refused", async () => {
    answerPerTemplate({ [AUTH_EMAIL_TEMPLATE_ALIASES.welcome]: 409 });
    const response = await handler(signedHook(hookPayload({ action: "signup", name: "Ada" })));

    expect(response.status).toBe(200);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("HTTP 409"));
  });

  it("fails the sign-up when the verification email is refused", async () => {
    answerPerTemplate({ [AUTH_EMAIL_TEMPLATE_ALIASES.verification]: 500 });
    const response = await handler(signedHook(hookPayload({ action: "signup", name: "Ada" })));

    expect(response.status).toBe(502);
  });

  it("gives the email provider a deadline shorter than the hook's own", async () => {
    answerPerTemplate({});
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await handler(signedHook(hookPayload({ action: "recovery", name: "Ada" })));

    expect(timeout).toHaveBeenCalledWith(4_000);
    expect(provider.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects an unsigned or altered payload before any email is sent", async () => {
    const signed = signedHook(hookPayload({ action: "signup", name: "Ada" }));
    const altered = new Request(signed.url, {
      method: "POST",
      headers: signed.headers,
      body: JSON.stringify(hookPayload({ action: "recovery", name: "Ada" })),
    });

    expect((await handler(altered)).status).toBe(401);
    expect(provider).not.toHaveBeenCalled();
  });

  it("stops reading an oversized unauthenticated body at the limit", async () => {
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        if (chunks > 1_000) controller.close();
        else controller.enqueue(new Uint8Array(16 * 1_024));
      },
    });
    const response = await handler(
      new Request("https://functions.example.test", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    );

    expect(response.status).toBe(413);
    expect(chunks).toBeLessThan(10);
  });
});

const hookSecret = Buffer.from("a test secret of 32 bytes length").toString("base64");

function signature(secret: string, body: string): string {
  const key = Buffer.from(secret, "base64");
  return `v1,${createHmac("sha256", key).update(`msg-1.1.${body}`).digest("base64")}`;
}

function signedHook(payload: unknown): Request {
  const body = JSON.stringify(payload);
  return new Request("https://functions.example.test", {
    method: "POST",
    headers: {
      "webhook-id": "msg-1",
      "webhook-signature": signature(hookSecret, body),
      "webhook-timestamp": "1",
    },
    body,
  });
}

function hookPayload(input: Readonly<{ action: string; name: string | undefined }>) {
  return {
    email_data: {
      email_action_type: input.action,
      redirect_to: "https://attacker.example.test/steal",
      site_url: "https://attacker.example.test",
      token: "305805",
      token_hash: "0123456789abcdef0123456789abcdef",
    },
    user: {
      email: "DEVELOPER@EXAMPLE.COM",
      id: "8484b834-f29e-4af2-bf42-80644d154f76",
      user_metadata: input.name === undefined ? {} : { name: input.name },
    },
  };
}
