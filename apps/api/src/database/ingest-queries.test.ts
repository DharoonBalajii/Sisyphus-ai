import { drizzle } from "drizzle-orm/postgres-js";
import { describe, expect, it } from "vitest";
import { lockActiveDevice, storeNewestRun } from "./ingest-queries.js";
import * as schema from "./schema.js";

// The statements are only built here. The live PostgreSQL test runs them.
const database = drizzle.mock({ schema });

const run: typeof schema.runs.$inferInsert = {
  tenantId: "00000000-0000-4000-8000-000000000001",
  deviceId: "00000000-0000-4000-8000-000000000002",
  eventId: "event-1",
  runtimeRunId: "run-1",
  workItemId: "work-1",
  runtime: "codex",
  runtimeVersion: "1",
  adapterVersion: "1",
  adapterInstallationId: "installation-1",
  runtimeProfile: "local",
  capabilitySnapshot: {},
  agentId: "agent-1",
  project: "project",
  enforcement: "enforced",
  attribution: "exact",
  tokens: 1,
  startedAt: new Date(0),
  completedAt: new Date(0),
};

describe("ingest statements", () => {
  it("lock the device with the strength its later update needs", () => {
    const { sql } = lockActiveDevice(database, {
      tenantId: "tenant",
      deviceId: "device",
      adapterInstallationId: "installation",
    }).toSQL();
    expect(sql).toMatch(/for no key update$/u);
  });

  it("replace a run only with a newer completion", () => {
    const { sql } = storeNewestRun(database, run).toSQL();
    expect(sql).toContain('on conflict ("tenant_id","runtime_run_id","work_item_id") do update set');
    expect(sql).toMatch(
      /where \("runs"\."completed_at", "runs"\."event_id" collate "C"\) < \(excluded\.completed_at, excluded\.event_id collate "C"\) returning "id"$/u,
    );
  });
});
