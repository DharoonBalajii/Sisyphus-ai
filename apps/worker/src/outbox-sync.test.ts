import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalJournal } from "./journal.js";
import { OutboxSynchronizer } from "./outbox-sync.js";

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("OutboxSynchronizer", () => {
  it("refuses to send a device credential over remote HTTP", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sisyphus-sync-"));
    const journal = new LocalJournal({ path: join(directory, "worker.db") });

    expect(
      () =>
        new OutboxSynchronizer({
          endpoint: "http://control-plane.example.com",
          deviceToken: "device-secret",
          journal,
        }),
    ).toThrow("HTTPS");
    journal.close();
  });

  it("uploads a batch with device auth and acknowledges accepted records", async () => {
    let authorization = "";
    let requestBody = "";
    const server = createServer((request, response) => {
      authorization = request.headers.authorization ?? "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        requestBody += chunk;
      });
      request.on("end", () => {
        const parsed: unknown = JSON.parse(requestBody);
        const id = extractFirstRecordId(parsed);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ acceptedIds: [id] }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing test address.");

    const directory = await mkdtemp(join(tmpdir(), "sisyphus-sync-"));
    const journal = new LocalJournal({ path: join(directory, "worker.db") });
    journal.recordDecision({
      eventId: "event-sync",
      decision: { kind: "allow-stop" },
      envelopeDigest: "a".repeat(64),
      receivedAt: "2026-08-29T10:00:00.000Z",
      evidence: { handle: "evidence-sync", digest: "b".repeat(64) },
      cloudEvent: { kind: "evaluation", excerpt: "safe [redacted]" },
    });
    const synchronizer = new OutboxSynchronizer({
      endpoint: `http://127.0.0.1:${address.port}`,
      deviceToken: "device-secret",
      journal,
    });

    await expect(synchronizer.flush()).resolves.toBe(1);
    expect(authorization).toBe("Bearer device-secret");
    expect(requestBody).toContain("safe [redacted]");
    expect(Object.keys(extractFirstRecord(JSON.parse(requestBody)))).toEqual([
      "id",
      "eventId",
      "payload",
    ]);
    expect(journal.pendingOutbox()).toEqual([]);
    journal.close();
  });

  it("keeps records pending when the control plane rejects a batch", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(503);
      response.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing test address.");
    const directory = await mkdtemp(join(tmpdir(), "sisyphus-sync-"));
    const journal = new LocalJournal({ path: join(directory, "worker.db") });
    journal.recordDecision({
      eventId: "event-retry",
      decision: { kind: "allow-stop" },
      envelopeDigest: "c".repeat(64),
      receivedAt: "2026-08-29T10:00:00.000Z",
      evidence: { handle: "evidence-retry", digest: "d".repeat(64) },
      cloudEvent: { kind: "evaluation" },
    });
    const synchronizer = new OutboxSynchronizer({
      endpoint: `http://127.0.0.1:${address.port}`,
      deviceToken: "device-secret",
      journal,
    });

    await expect(synchronizer.flush()).rejects.toThrow("503");
    expect(journal.pendingOutbox()).toHaveLength(1);
    journal.close();
  });

  it("drains 101 offline records in bounded batches and survives partial acknowledgements", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sisyphus-sync-"));
    const journal = new LocalJournal({ path: join(directory, "worker.db") });
    for (let index = 0; index < 101; index += 1) {
      journal.recordDecision({
        eventId: `offline-event-${index.toString().padStart(3, "0")}`,
        decision: { kind: "allow-stop" },
        envelopeDigest: index.toString(16).padStart(64, "0"),
        receivedAt: "2026-08-29T10:00:00.000Z",
        evidence: {
          handle: `offline-evidence-${index}`,
          digest: (index + 1).toString(16).padStart(64, "0"),
        },
        cloudEvent: { kind: "evaluation", index },
      });
    }
    const batchSizes: number[] = [];
    let request = 0;
    const synchronizer = new OutboxSynchronizer({
      endpoint: "http://127.0.0.1:7332",
      deviceToken: "device-secret",
      journal,
      fetchImplementation: async (_url, init) => {
        expect(init?.redirect).toBe("error");
        const body: unknown = JSON.parse(String(init?.body));
        if (typeof body !== "object" || body === null || !("records" in body)) {
          throw new Error("Missing records.");
        }
        const records = (body as { records: Array<{ id: string }> }).records;
        batchSizes.push(records.length);
        const accepted = request === 0 ? records.slice(0, 40) : records;
        request += 1;
        return new Response(
          JSON.stringify({ acceptedIds: accepted.map((record) => record.id) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await expect(synchronizer.flush()).resolves.toBe(101);
    expect(batchSizes).toEqual([100, 61]);
    expect(batchSizes.every((size) => size <= 100)).toBe(true);
    expect(journal.pendingOutbox()).toEqual([]);
    journal.close();
  });

  async function journalWith(cloudEvents: readonly unknown[]): Promise<LocalJournal> {
    const directory = await mkdtemp(join(tmpdir(), "sisyphus-sync-"));
    const journal = new LocalJournal({ path: join(directory, "worker.db") });
    for (const [index, cloudEvent] of cloudEvents.entries()) {
      journal.recordDecision({
        eventId: `event-${index}`,
        decision: { kind: "allow-stop" },
        envelopeDigest: "a".repeat(64),
        receivedAt: "2026-08-29T10:00:00.000Z",
        evidence: { handle: `evidence-${index}`, digest: "b".repeat(64) },
        cloudEvent,
      });
    }
    return journal;
  }

  function uploadedRecords(init: RequestInit | undefined): readonly UploadedRecord[] {
    const body = JSON.parse(String(init?.body)) as { records: readonly UploadedRecord[] };
    return body.records;
  }

  function acceptAll(records: readonly UploadedRecord[]): Response {
    return Response.json({ acceptedIds: records.map((record) => record.id) }, { status: 202 });
  }

  it.each([400, 409])(
    "sets aside the one record that makes a batch fail with HTTP %i",
    async (status) => {
      const journal = await journalWith(
        Array.from({ length: 20 }, (_, index) => ({ kind: index === 7 ? "poison" : "good" })),
      );
      const onError = vi.fn();
      const uploaded: string[] = [];
      const synchronizer = new OutboxSynchronizer({
        endpoint: "http://127.0.0.1:7332",
        deviceToken: "device-secret",
        journal,
        onError,
        fetchImplementation: async (_url, init) => {
          const records = uploadedRecords(init);
          if (records.some((record) => record.payload.kind === "poison")) {
            return new Response(null, { status });
          }
          uploaded.push(...records.map((record) => record.eventId));
          return acceptAll(records);
        },
      });

      await expect(synchronizer.flush()).resolves.toBe(19);
      expect(new Set(uploaded).size).toBe(19);
      expect(uploaded).toHaveLength(19);
      expect(journal.pendingOutbox()).toEqual([]);
      expect(onError).toHaveBeenCalledOnce();
      expect(String(onError.mock.calls[0]?.[0])).toContain(`HTTP ${status}`);
      journal.close();
    },
  );

  it("keeps each request below the control plane body limit", async () => {
    const journal = await journalWith([
      ...Array.from({ length: 6 }, () => ({ kind: "good", text: "x".repeat(300_000) })),
      { kind: "good", text: "x".repeat(1_100_000) },
      { kind: "good" },
    ]);
    const sizes: number[] = [];
    const synchronizer = new OutboxSynchronizer({
      endpoint: "http://127.0.0.1:7332",
      deviceToken: "device-secret",
      journal,
      fetchImplementation: async (_url, init) => {
        sizes.push(Buffer.byteLength(String(init?.body)));
        return acceptAll(uploadedRecords(init));
      },
    });

    await expect(synchronizer.flush()).resolves.toBe(7);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1_048_576);
    expect(journal.pendingOutbox()).toEqual([]);
    journal.close();
  });

  it("backs off after failures and honours Retry-After", async () => {
    const journal = await journalWith([{ kind: "good" }]);
    let now = 0;
    let response = (): Response => new Response(null, { status: 503 });
    const request = vi.fn(async (_url: unknown, init?: RequestInit) =>
      response().ok ? acceptAll(uploadedRecords(init)) : response(),
    );
    const synchronizer = new OutboxSynchronizer({
      endpoint: "http://127.0.0.1:7332",
      deviceToken: "device-secret",
      journal,
      now: () => now,
      fetchImplementation: request,
    });

    await expect(synchronizer.flush()).rejects.toThrow("503");
    now = 1_999;
    await expect(synchronizer.flush()).resolves.toBe(0);
    expect(request).toHaveBeenCalledTimes(1);
    now = 2_000;
    response = () => new Response(null, { status: 429, headers: { "retry-after": "60" } });
    await expect(synchronizer.flush()).rejects.toThrow("429");
    now = 61_999;
    await expect(synchronizer.flush()).resolves.toBe(0);
    expect(request).toHaveBeenCalledTimes(2);
    now = 62_000;
    response = () => new Response(null, { status: 202 });
    await expect(synchronizer.flush()).resolves.toBe(1);
    journal.close();
  });
});

interface UploadedRecord {
  readonly id: string;
  readonly eventId: string;
  readonly payload: { readonly kind: string };
}

function extractFirstRecordId(input: unknown): string {
  const first = extractFirstRecord(input);
  if (!("id" in first) || typeof first.id !== "string") throw new Error("Invalid record.");
  return first.id;
}

function extractFirstRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || !("records" in input)) {
    throw new Error("Invalid batch.");
  }
  const records = input.records;
  if (!Array.isArray(records) || records.length === 0) throw new Error("Invalid records.");
  const first: unknown = records[0];
  if (typeof first !== "object" || first === null) {
    throw new Error("Invalid record.");
  }
  return first as Record<string, unknown>;
}
