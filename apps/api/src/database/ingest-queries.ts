import { and, eq, isNull, sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import * as schema from "./schema.js";

type Executor = Pick<
  PgDatabase<PostgresJsQueryResultHKT, typeof schema>,
  "select" | "insert"
>;

/**
 * Finds the enrolled device and keeps it from being revoked meanwhile. The same transaction
 * updates the row later, so a shared lock would let two batches of one device deadlock.
 */
export function lockActiveDevice(
  executor: Executor,
  input: {
    readonly tenantId: string;
    readonly deviceId: string;
    readonly adapterInstallationId: string;
  },
) {
  return executor
    .select({ id: schema.devices.id })
    .from(schema.devices)
    .where(
      and(
        eq(schema.devices.tenantId, input.tenantId),
        eq(schema.devices.id, input.deviceId),
        eq(schema.devices.adapterInstallationId, input.adapterInstallationId),
        isNull(schema.devices.revokedAt),
      ),
    )
    .limit(1)
    .for("no key update");
}

/**
 * Stores the newest completion of a run. A completion that arrives late changes nothing and
 * returns no row. The order is the one the dashboard projection uses.
 */
export function storeNewestRun(executor: Executor, values: typeof schema.runs.$inferInsert) {
  return executor
    .insert(schema.runs)
    .values(values)
    .onConflictDoUpdate({
      target: [schema.runs.tenantId, schema.runs.runtimeRunId, schema.runs.workItemId],
      set: values,
      setWhere: sql`(${schema.runs.completedAt}, ${schema.runs.eventId} collate "C") < (excluded.completed_at, excluded.event_id collate "C")`,
    })
    .returning({ id: schema.runs.id });
}

export function findRun(
  executor: Executor,
  run: { readonly tenantId: string; readonly runtimeRunId: string; readonly workItemId: string },
) {
  return executor
    .select({ id: schema.runs.id })
    .from(schema.runs)
    .where(
      and(
        eq(schema.runs.tenantId, run.tenantId),
        eq(schema.runs.runtimeRunId, run.runtimeRunId),
        eq(schema.runs.workItemId, run.workItemId),
      ),
    )
    .limit(1);
}
