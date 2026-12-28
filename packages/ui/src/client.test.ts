import { describe, expect, it, vi } from "vitest";
import { createHttpDataClient } from "./client.js";
import { createDemoSnapshot, createRestoredAuditEvent } from "./demo-data.js";
import { createSessionDataClient } from "./session-client.js";

const csrfToken = "a".repeat(64);
const execution = {
  status: "running",
  backend: "local-static",
  generation: 1,
  changedAt: "2026-08-30T10:00:00.000Z",
  changedBy: "admin",
} as const;

describe("same-origin session data client", () => {
  it("uses cookies and CSRF without adding a bearer header", async () => {
    const snapshot = createDemoSnapshot();
    const skill = snapshot.skills.find(
      (candidate) => candidate.skillVersionId === "skill-refactor@1.9.2",
    );
    if (skill === undefined) throw new Error("Missing demo skill.");
    const restoredSkill: typeof skill = { ...skill, disposition: "probation" };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(
        Response.json({
          skill: restoredSkill,
          auditEvent: createRestoredAuditEvent({
            skillName: skill.name,
            runtime: skill.runtime,
            reason: "Verified by the session client regression test.",
          }),
        }),
      );
    const client = createSessionDataClient({
      csrfToken: "a".repeat(64),
      fetcher,
    });

    await client.getDashboard({ runtime: "codex" });
    await client.restoreSkill(skill.skillVersionId, {
      reason: "Verified by the session client regression test.",
    });

    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      "/api/dashboard?runtime=codex",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    const dashboardHeaders = fetcher.mock.calls[0]?.[1]?.headers;
    expect(dashboardHeaders).not.toHaveProperty("Authorization");
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "/api/skills/skill-refactor%401.9.2/restore",
      expect.objectContaining({
        credentials: "same-origin",
        headers: expect.objectContaining({ "X-Sisyphus-CSRF": "a".repeat(64) }),
      }),
    );
  });

  it("reports the HTTP status when a proxy answers without JSON", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response("<html>Bad gateway</html>", { status: 502 }));

    await expect(
      createSessionDataClient({ csrfToken, fetcher }).getDashboard({}),
    ).rejects.toThrow("Request failed (502)");
    await expect(
      createHttpDataClient({ baseUrl: "http://127.0.0.1:7330", token: "t", fetcher }).getDashboard({}),
    ).rejects.toThrow("Request failed (502)");
  });

  it("reports a contract mismatch without printing validation internals", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ unexpected: true }));

    await expect(
      createSessionDataClient({ csrfToken, fetcher }).getDashboard({}),
    ).rejects.toThrow(/^The control plane returned data that does not match/u);
  });

  it("announces an ended session so the host can return to sign-in", async () => {
    const onSessionEnded = vi.fn();
    const failure = (status: number) =>
      Response.json({ error: "failed", message: "Failed.", requestId: "r-1" }, { status });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(failure(503))
      .mockResolvedValueOnce(failure(401));
    const client = createSessionDataClient({ csrfToken, fetcher, onSessionEnded });

    await expect(client.getDashboard({})).rejects.toThrow("Failed.");
    expect(onSessionEnded).not.toHaveBeenCalled();
    await expect(client.getDashboard({})).rejects.toThrow("Failed.");
    expect(onSessionEnded).toHaveBeenCalledOnce();
  });

  it("gives every request a deadline so a stalled connection cannot stop the feed", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ execution }));
    await createSessionDataClient({ csrfToken, fetcher }).startEngineeringExecution();
    await createHttpDataClient({
      baseUrl: "http://127.0.0.1:7330",
      token: "t",
      fetcher,
    }).startEngineeringExecution();

    expect(fetcher.mock.calls.map((call) => call[1]?.signal)).toEqual([
      expect.any(AbortSignal),
      expect.any(AbortSignal),
    ]);
  });

  it("declares JSON only when the direct client sends a body", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ execution }));
    const client = createHttpDataClient({ baseUrl: "http://127.0.0.1:7330", token: "t", fetcher });

    await client.startEngineeringExecution();
    await client.setEngineeringExecutionBackend({ backend: "local-static" });

    expect(fetcher.mock.calls[0]?.[1]?.headers).not.toHaveProperty("Content-Type");
    expect(fetcher.mock.calls[1]?.[1]?.headers).toHaveProperty("Content-Type", "application/json");
  });

  it("sends the reviewed revision and names the reason when the skills moved", async () => {
    const expectedRevision = "b".repeat(64);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json(
        { error: "skill_source_moved", message: "Review the update again.", requestId: "r-1" },
        { status: 409 },
      ),
    );
    const client = createSessionDataClient({ csrfToken, fetcher });

    await expect(client.syncSkillRegistry({ expectedRevision })).rejects.toMatchObject({
      code: "skill_source_moved",
      message: "Review the update again.",
      status: 409,
    });
    await expect(client.activateCustomSkill("release-review")).rejects.toMatchObject({ status: 409 });

    expect(fetcher.mock.calls.map(([path, init]) => [path, init?.method, init?.body])).toEqual([
      ["/api/skill-registry/sync", "POST", JSON.stringify({ expectedRevision })],
      ["/api/skill-registry/release-review/activate", "POST", undefined],
    ]);
  });
});
