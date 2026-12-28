import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as readDashboard } from "./app/api/dashboard/route";
import { POST as startExecution } from "./app/api/engineering/execution/start/route";
import { POST as createTask } from "./app/api/engineering/tasks/route";
import { POST as activateSkill } from "./app/api/skill-registry/[skillId]/activate/route";
import { POST as createSkill } from "./app/api/skill-registry/custom/route";
import { POST as synchronizeSkills } from "./app/api/skill-registry/sync/route";
import CompleteAuthenticationPage from "./app/auth/complete/page";
import { GET as confirmEmail, HEAD as probeEmailLink } from "./app/auth/confirm/route";
import UpdatePasswordPage from "./app/auth/update-password/page";
import { hostedPageState } from "./lib/hosted-session";

const supabase = vi.hoisted(() => ({
  getClaims: vi.fn(),
  getSession: vi.fn(),
  verifyOtp: vi.fn(),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
}));
vi.mock("@supabase/ssr", () => ({
  createBrowserClient: () => {
    throw new Error("The browser client must not be created on the server.");
  },
  createServerClient: () => ({ auth: supabase }),
}));

const publicOrigin = "https://sisyphus.example.test";
const settings = {
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test-key-for-browser-auth",
  NEXT_PUBLIC_SUPABASE_URL: "https://project-ref.supabase.co",
  SISYPHUS_WEB_API_URL: "https://control.example.test",
  SISYPHUS_WEB_ORIGIN: publicOrigin,
};
const controlPlane = vi.fn<typeof fetch>();

function configure(values: Partial<Record<keyof typeof settings, string>>) {
  for (const name of Object.keys(settings) as (keyof typeof settings)[]) {
    vi.stubEnv(name, values[name]);
  }
}

function signedIn(accessToken: string) {
  supabase.getClaims.mockResolvedValue({
    data: { claims: { email: "ada@example.test", session_id: "session-1", sub: "user-1" } },
    error: null,
  });
  supabase.getSession.mockResolvedValue({
    data: { session: { access_token: accessToken } },
    error: null,
  });
}

async function pageCsrfToken(): Promise<string> {
  const state = await hostedPageState();
  if (state.kind !== "authenticated") throw new Error(`Unexpected state: ${state.kind}`);
  return state.csrfToken;
}

function mutation(csrfToken: string, body?: unknown): NextRequest {
  return new NextRequest(`${publicOrigin}/api`, {
    method: "POST",
    headers: {
      Origin: publicOrigin,
      "Sec-Fetch-Site": "same-origin",
      "X-Sisyphus-CSRF": csrfToken,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  configure(settings);
  vi.stubGlobal("fetch", controlPlane);
  controlPlane.mockImplementation(async () =>
    Response.json({ error: "conflict", message: "Reached the control plane.", requestId: "r-1" }, { status: 409 }),
  );
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hosted sessions", () => {
  it("accepts the CSRF token of an open page after Supabase rotates the access token", async () => {
    signedIn("header.first.signature");
    const csrfToken = await pageCsrfToken();
    signedIn("header.second.signature");

    const response = await startExecution(mutation(csrfToken));

    expect(response.status).toBe(409);
    expect(controlPlane.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer header.second.signature",
    });
  });

  it("rejects a CSRF token from another session of the same user", async () => {
    signedIn("header.first.signature");
    const csrfToken = await pageCsrfToken();
    supabase.getClaims.mockResolvedValue({
      data: { claims: { session_id: "session-2", sub: "user-1" } },
      error: null,
    });

    expect((await startExecution(mutation(csrfToken))).status).toBe(403);
    expect(controlPlane).not.toHaveBeenCalled();
  });

  it("does not report an identity-provider outage as a sign-out", async () => {
    supabase.getClaims.mockResolvedValue({
      data: null,
      error: new AuthRetryableFetchError("fetch failed", 0),
    });
    expect((await readDashboard(new NextRequest(`${publicOrigin}/api/dashboard`))).status).toBe(503);
    expect(await hostedPageState()).toEqual({ kind: "unavailable" });

    supabase.getClaims.mockResolvedValue({
      data: null,
      error: new AuthApiError("Invalid Refresh Token", 400, "refresh_token_not_found"),
    });
    expect((await readDashboard(new NextRequest(`${publicOrigin}/api/dashboard`))).status).toBe(401);
    expect(await hostedPageState()).toMatchObject({ kind: "login" });
  });
});

describe("control-plane proxy limits", () => {
  it("forwards a task of 4,000 characters in any script", async () => {
    signedIn("header.first.signature");
    const csrfToken = await pageCsrfToken();
    const request = "அ".repeat(4_000);

    expect((await createTask(mutation(csrfToken, { request }))).status).toBe(409);
    expect((await createTask(mutation(csrfToken, { request: `${request}அ` }))).status).toBe(400);
    expect(controlPlane).toHaveBeenCalledOnce();
  });

  it("forwards a custom skill whose fields all have their maximum length", async () => {
    signedIn("header.first.signature");
    const response = await createSkill(
      mutation(await pageCsrfToken(), {
        name: "release-review",
        description: "d".repeat(2_000),
        role: "r".repeat(100),
        category: "c".repeat(100),
        phase: "p".repeat(100),
        triggerConditions: Array.from({ length: 20 }, () => "t".repeat(300)),
        executionWorkflow: "w".repeat(12_000),
        outputTemplate: "o".repeat(8_000),
        definitionOfDone: "f".repeat(8_000),
      }),
    );

    expect(response.status).toBe(409);
  });

  it("waits for a skill synchronization longer than for an ordinary request", async () => {
    signedIn("header.first.signature");
    const csrfToken = await pageCsrfToken();
    const timeout = vi.spyOn(AbortSignal, "timeout");

    await startExecution(mutation(csrfToken));
    await synchronizeSkills(mutation(csrfToken));

    expect(timeout.mock.calls).toEqual([[10_000], [60_000]]);
  });
});

describe("skill registry administration", () => {
  const forwarded = () =>
    controlPlane.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body]);

  it("forwards only a valid reviewed revision", async () => {
    signedIn("header.first.signature");
    const csrfToken = await pageCsrfToken();
    const expectedRevision = "a".repeat(64);
    const withoutMediaType = mutation(csrfToken, { expectedRevision });
    withoutMediaType.headers.set("Content-Type", "text/plain");

    expect((await synchronizeSkills(mutation(csrfToken, { expectedRevision }))).status).toBe(409);
    expect((await synchronizeSkills(mutation(csrfToken))).status).toBe(409);
    for (const rejected of [
      mutation(csrfToken, { expectedRevision: "latest" }),
      mutation(csrfToken, { expectedRevision, force: true }),
      mutation(csrfToken, { expectedRevision: "a".repeat(5_000) }),
      withoutMediaType,
    ]) {
      expect((await synchronizeSkills(rejected)).status).toBe(400);
    }
    expect(forwarded()).toEqual([
      ["https://control.example.test/v1/skill-registry/sync", "POST", JSON.stringify({ expectedRevision })],
      ["https://control.example.test/v1/skill-registry/sync", "POST", "{}"],
    ]);
  });

  it("keeps the reason of a conflict, so the dashboard can offer a new review", async () => {
    signedIn("header.first.signature");
    controlPlane.mockImplementation(async () =>
      Response.json({ error: "skill_source_moved", message: "Moved.", requestId: "r-1" }, { status: 409 }),
    );
    const response = await synchronizeSkills(mutation(await pageCsrfToken()));

    expect(await response.json()).toMatchObject({ error: "skill_source_moved" });
  });

  it("activates one valid skill for a request that passes the mutation guards", async () => {
    signedIn("header.first.signature");
    const csrfToken = await pageCsrfToken();
    const activate = (request: NextRequest, skillId: string) =>
      activateSkill(request, { params: Promise.resolve({ skillId }) });

    expect((await activate(mutation("0".repeat(64)), "release-review")).status).toBe(403);
    expect((await activate(mutation(csrfToken), "../policies")).status).toBe(400);
    expect(controlPlane).not.toHaveBeenCalled();
    expect((await activate(mutation(csrfToken), "release-review")).status).toBe(409);
    expect(forwarded()).toEqual([
      ["https://control.example.test/v1/skill-registry/release-review/activate", "POST", undefined],
    ]);
  });
});

describe("email links", () => {
  const link = "http://localhost:3000/auth/confirm?token_hash=0123456789abcdef";

  it("stays on the public origin when the server runs behind a proxy", async () => {
    supabase.verifyOtp.mockResolvedValue({ error: null });

    const recovery = await confirmEmail(new Request(`${link}&type=recovery`));
    const signup = await confirmEmail(new Request(`${link}&type=signup&next=https://attacker.example.test`));

    expect(recovery.headers.get("location")).toBe("/auth/update-password");
    expect(signup.headers.get("location")).toBe("/?authStatus=confirmed");
  });

  it("keeps the one-time token when a mail scanner probes the link", async () => {
    expect(probeEmailLink().status).toBe(204);
    expect(supabase.verifyOtp).not.toHaveBeenCalled();
  });

  it("tells an outage apart from an expired link", async () => {
    supabase.verifyOtp.mockResolvedValueOnce({ error: new AuthRetryableFetchError("fetch failed", 0) });
    const outage = await confirmEmail(new Request(`${link}&type=recovery`));
    supabase.verifyOtp.mockResolvedValueOnce({ error: new AuthApiError("Expired", 403, "otp_expired") });
    const expired = await confirmEmail(new Request(`${link}&type=recovery`));

    expect(outage.headers.get("location")).toBe("/?authError=unavailable");
    expect(expired.headers.get("location")).toBe("/?authError=recovery");
  });
});

describe("authentication pages without a complete configuration", () => {
  it.each([UpdatePasswordPage, CompleteAuthenticationPage])(
    "renders guidance and never creates a browser client",
    (page) => {
      configure({});
      expect(renderToStaticMarkup(page())).toContain("Connect the live control plane");

      configure({ NEXT_PUBLIC_SUPABASE_URL: settings.NEXT_PUBLIC_SUPABASE_URL });
      expect(renderToStaticMarkup(page())).toContain("Hosted authentication is misconfigured");

      configure(settings);
      expect(renderToStaticMarkup(page())).toMatch(/Choose a new password|Finishing authentication/u);
    },
  );
});
