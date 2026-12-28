import { afterEach, describe, expect, it } from "vitest";
import { createApp, type CreateAppOptions } from "./app.js";
import { engineeringEvent, InMemoryEngineeringTaskStore } from "./engineering-store.js";
import { createInMemoryRepository, demoCredentials } from "./repository.js";
import { CredentialVerificationUnavailableError } from "./supabase-auth.js";

const orchestratorToken = "test-orchestrator-token-with-enough-length";
const internal = { "x-sisyphus-orchestrator-token": orchestratorToken };
const admin = { authorization: `Bearer ${demoCredentials.acmeAdmin}` };
const openApps: Awaited<ReturnType<typeof createApp>>[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map(async (app) => app.close()));
});

async function testApp(options: CreateAppOptions = {}) {
  const app = await createApp({ orchestratorToken, ...options });
  openApps.push(app);
  return app;
}

describe("orchestrator endpoints", () => {
  it("answers an idle poll with an explicit null task", async () => {
    const app = await testApp();
    const response = await app.inject({
      method: "POST",
      url: "/v1/internal/engineering/tasks/lease",
      headers: internal,
      payload: { tenantId: "tenant-acme" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ task: null });
  });

  it("keeps a long run leased while the orchestrator asks for permits", async () => {
    let now = Date.parse("2026-08-30T00:00:00.000Z");
    const store = new InMemoryEngineeringTaskStore();
    const app = await testApp({ clock: () => new Date(now), engineeringTaskStore: store });
    await app.inject({ method: "POST", url: "/v1/engineering/execution/start", headers: admin });
    await app.inject({
      method: "POST",
      url: "/v1/engineering/tasks",
      headers: admin,
      payload: { request: "Build a simple static landing page with a product heading." },
    });
    const poll = () =>
      app.inject({
        method: "POST",
        url: "/v1/internal/engineering/tasks/lease",
        headers: internal,
        payload: { tenantId: "tenant-acme" },
      });
    const { task } = (await poll()).json();
    for (let minutes = 0; minutes < 60; minutes += 20) {
      now += 20 * 60_000;
      const permit = await app.inject({
        method: "POST",
        url: `/v1/internal/engineering/tasks/${task.taskId}/permit`,
        headers: internal,
        payload: {
          tenantId: "tenant-acme",
          leaseId: task.leaseId,
          executionGeneration: task.executionGeneration,
        },
      });
      expect(permit.json()).toEqual({ allowed: true });
      expect((await poll()).json()).toEqual({ task: null });
    }

    const foreignEvent = await app.inject({
      method: "POST",
      url: `/v1/internal/engineering/tasks/${task.taskId}/update`,
      headers: internal,
      payload: {
        tenantId: "tenant-acme",
        leaseId: task.leaseId,
        executionGeneration: task.executionGeneration,
        operation: task.operation,
        events: [
          engineeringEvent({
            taskId: "task-of-someone-else",
            type: "PROJECT_APPROVED",
            occurredAt: new Date(now).toISOString(),
            summary: "This event names another task.",
          }),
        ],
      },
    });
    expect(foreignEvent.statusCode).toBe(400);
  });
});

describe("API error responses", () => {
  it("reports an unreadable request as a client error", async () => {
    const app = await testApp();
    const send = (contentType: string, payload: string) =>
      app.inject({
        method: "POST",
        url: "/v1/engineering/tasks",
        headers: { ...admin, "content-type": contentType },
        payload,
      });
    expect((await send("application/json", '{"request":')).statusCode).toBe(400);
    expect((await send("application/xml", "<request/>")).statusCode).toBe(415);
    const tooLarge = await send("application/json", JSON.stringify({ request: "a".repeat(1_100_000) }));
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json()).toMatchObject({ error: "payload_too_large" });
  });

  it("logs the reason for an internal error without returning it", async () => {
    const lines: string[] = [];
    const repository = createInMemoryRepository();
    repository.dashboard = async () => {
      throw new Error("projection storage is unavailable");
    };
    const app = await testApp({
      repository,
      logger: { level: "error", stream: { write: (line) => lines.push(line) } },
    });
    const response = await app.inject({ method: "GET", url: "/v1/dashboard", headers: admin });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("projection storage");
    expect(lines.join("")).toContain("projection storage is unavailable");
  });

  it("answers 503 when sign-in keys cannot be reached", async () => {
    const app = await testApp({
      externalCredentialResolver: {
        resolveCredential: async () => {
          throw new CredentialVerificationUnavailableError(new Error("fetch failed"));
        },
      },
    });
    const response = await app.inject({
      method: "GET",
      url: "/v1/dashboard",
      headers: { authorization: "Bearer external-token" },
    });
    expect(response.statusCode).toBe(503);
  });
});
