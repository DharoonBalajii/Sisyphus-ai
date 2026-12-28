import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { middleware } from "./middleware";

vi.mock("@supabase/ssr", () => ({
  createServerClient: (
    _url: string,
    _key: string,
    options: { cookies: { setAll: (cookies: unknown[], headers: object) => void } },
  ) => ({
    auth: {
      getClaims: async () => {
        options.cookies.setAll([{ name: "session", value: "refreshed", options: {} }], {});
      },
    },
  }),
}));

const settings = {
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test-key-for-browser-auth",
  NEXT_PUBLIC_SUPABASE_URL: "https://project-ref.supabase.co",
  SISYPHUS_WEB_API_URL: "https://control.example.test",
  SISYPHUS_WEB_ORIGIN: "https://sisyphus.example.test",
};

function configure(configured: boolean) {
  for (const [name, value] of Object.entries(settings)) {
    vi.stubEnv(name, configured ? value : undefined);
  }
  vi.stubEnv("NODE_ENV", "production");
}

function directives(response: Response): ReadonlyMap<string, readonly string[]> {
  const policy = response.headers.get("content-security-policy") ?? "";
  return new Map(
    policy.split("; ").map((directive) => {
      const [name = "", ...sources] = directive.split(" ");
      return [name, sources];
    }),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Content Security Policy", () => {
  it("allows only scripts with a fresh nonce that the page renderer also receives", async () => {
    configure(false);
    const request = () =>
      new NextRequest("https://sisyphus.example.test/", {
        headers: { "Content-Security-Policy": "script-src 'nonce-chosen-by-the-client'" },
      });
    const [first, second] = [await middleware(request()), await middleware(request())];

    expect(directives(first).get("script-src")).toEqual([
      "'self'",
      expect.stringMatching(/^'nonce-[0-9a-f]{32}'$/u),
      "'strict-dynamic'",
    ]);
    expect(first.headers.get("x-middleware-request-content-security-policy")).toBe(
      first.headers.get("content-security-policy"),
    );
    expect(directives(second).get("script-src")).not.toEqual(directives(first).get("script-src"));
    expect(first.headers.get("content-security-policy")).not.toContain("unsafe");
  });

  it("lets the browser reach only this origin and the configured Supabase project", async () => {
    configure(true);
    const response = await middleware(new NextRequest("https://sisyphus.example.test/"));

    expect(directives(response).get("connect-src")).toEqual([
      "'self'",
      "https://project-ref.supabase.co",
    ]);
    // The refreshed session must survive together with the policy.
    expect(response.headers.get("set-cookie")).toContain("session=refreshed");
    expect(response.headers.get("x-middleware-request-cookie")).toContain("session=refreshed");
    expect(response.headers.get("x-middleware-request-content-security-policy")).toBe(
      response.headers.get("content-security-policy"),
    );
  });
});
