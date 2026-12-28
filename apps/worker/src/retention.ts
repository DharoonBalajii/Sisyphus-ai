import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import type { EncryptedEvidenceVault, EvidenceFile } from "./evidence-vault.js";

const DAY_MILLISECONDS = 24 * 60 * 60 * 1_000;
const MEGABYTE = 1_024 * 1_024;
// Hooks wait for the same database, so one sweep changes a bounded number of rows.
const MAXIMUM_ROWS_PER_SWEEP = 5_000;

export const RetentionLimitsSchema = z
  .object({
    maximumAgeDays: z.number().int().min(1).max(3_650).default(30),
    maximumEvidenceMegabytes: z.number().int().min(16).max(1_048_576).default(512),
  })
  .strict();
export type RetentionLimits = z.infer<typeof RetentionLimitsSchema>;

export interface RetentionReport {
  readonly removedDecisions: number;
  readonly removedEvidenceFiles: number;
  /** Evidence bytes above the limit that have to stay. */
  readonly bytesOverLimit: number;
}

interface LocalRetentionInput {
  readonly databasePath: string;
  readonly vault: EncryptedEvidenceVault;
  readonly limits: RetentionLimits;
  /** Without a control plane, records in the outbox have nowhere to go and never leave it. */
  readonly uploadsExpected: boolean;
  readonly now?: (() => Date) | undefined;
}

type SQLiteRow = Record<string, string | number | bigint | null | Uint8Array>;

function requiredString(row: SQLiteRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string") throw new Error(`Retention column ${column} is invalid.`);
  return value;
}

const AWAITS_UPLOAD = `EXISTS (
  SELECT 1 FROM outbox WHERE outbox.event_id = decisions.event_id
)`;

// Someone who reviews a quarantine needs every event of the turns that were counted against the
// skill, until an administrator restores or revokes it.
const SUPPORTS_QUARANTINE = `EXISTS (
  SELECT 1 FROM kernel_decisions
  WHERE kernel_decisions.event_id = decisions.event_id
    AND json_extract(kernel_decisions.persisted_json, '$.retryBudgetId') IN (
      SELECT json_extract(counted.persisted_json, '$.retryBudgetId')
      FROM kernel_skill_standings
      JOIN kernel_skill_completions USING (skill_version_id)
      JOIN kernel_decisions AS counted
        ON counted.event_id = kernel_skill_completions.event_id
      WHERE json_extract(kernel_skill_standings.standing_json, '$.disposition') = 'quarantined'
    )
)`;

/**
 * Bounds what the worker keeps on disk. Decisions and their evidence leave by age, and the oldest
 * evidence leaves first when all of it together is too large. Records that wait for an upload and
 * events behind an open quarantine stay. Skill standings, skill completions, disposition revisions
 * and the small per-turn retry counters are never removed: later decisions are derived from them.
 */
export class LocalRetention {
  readonly #database: DatabaseSync;
  readonly #vault: EncryptedEvidenceVault;
  readonly #maximumAgeMilliseconds: number;
  readonly #maximumEvidenceBytes: number;
  readonly #uploadsExpected: boolean;
  readonly #now: () => Date;

  /** The journal and the kernel store have to create their tables in this database first. */
  constructor(input: LocalRetentionInput) {
    this.#database = new DatabaseSync(input.databasePath);
    this.#database.exec("PRAGMA busy_timeout = 2000; PRAGMA foreign_keys = ON;");
    this.#vault = input.vault;
    this.#maximumAgeMilliseconds = input.limits.maximumAgeDays * DAY_MILLISECONDS;
    this.#maximumEvidenceBytes = input.limits.maximumEvidenceMegabytes * MEGABYTE;
    this.#uploadsExpected = input.uploadsExpected;
    this.#now = input.now ?? (() => new Date());
  }

  async sweep(): Promise<RetentionReport> {
    const cutoff = new Date(this.#now().getTime() - this.#maximumAgeMilliseconds);
    const files = await this.#vault.files();
    const sizes = new Map(files.map((file) => [file.handle, file.bytes]));
    const sizeOf = (handles: readonly string[]): number =>
      handles.reduce((total, handle) => total + (sizes.get(handle) ?? 0), 0);

    let bytes = sizeOf([...sizes.keys()]);
    const { decisions, evidence } = this.#transaction(() => {
      const decisions = this.#removeDecisions(cutoff.toISOString());
      bytes -= sizeOf(decisions);
      const evidence = this.#releaseEvidence(cutoff.toISOString(), bytes, sizes);
      bytes -= sizeOf(evidence);
      return { decisions, evidence };
    });
    const forgotten = new Set([...decisions, ...evidence]);
    const abandoned = this.#abandonedFiles(files, forgotten, cutoff);
    bytes -= sizeOf(abandoned);

    // The database forgets a file before the file goes, so no decision points at a missing one.
    const removed = [...forgotten, ...abandoned].filter((handle) => sizes.has(handle));
    for (const handle of removed) await this.#vault.remove(handle);
    await this.#vault.removeAbandonedWrites(cutoff);
    return {
      removedDecisions: decisions.length,
      removedEvidenceFiles: removed.length,
      bytesOverLimit: Math.max(0, bytes - this.#maximumEvidenceBytes),
    };
  }

  close(): void {
    this.#database.close();
  }

  /** Returns the evidence handles of the removed decisions. */
  #removeDecisions(cutoff: string): readonly string[] {
    const expired = this.#database
      .prepare(
        `SELECT event_id, evidence_handle FROM decisions
        WHERE created_at < ? AND NOT ${AWAITS_UPLOAD} AND NOT ${SUPPORTS_QUARANTINE}
        ORDER BY created_at LIMIT ${MAXIMUM_ROWS_PER_SWEEP}`,
      )
      .all(cutoff);
    const deletions = [
      "DELETE FROM activation_leases WHERE prompt_event_id = ?",
      "DELETE FROM completion_attempts WHERE event_id = ?",
      "DELETE FROM late_advisories WHERE event_id = ?",
      "DELETE FROM event_receipts WHERE event_id = ?",
      "DELETE FROM kernel_decisions WHERE event_id = ?",
      "DELETE FROM decisions WHERE event_id = ?",
    ].map((sql) => this.#database.prepare(sql));
    for (const row of expired) {
      for (const deletion of deletions) deletion.run(requiredString(row, "event_id"));
    }
    // An event whose evaluation failed leaves a receipt without a decision.
    this.#database
      .prepare(
        `DELETE FROM event_receipts WHERE received_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM decisions WHERE decisions.event_id = event_receipts.event_id
          )`,
      )
      .run(cutoff);
    return expired.map((row) => requiredString(row, "evidence_handle"));
  }

  /** Marks evidence as removed while its decision stays, and returns the handles. */
  #releaseEvidence(
    cutoff: string,
    storedBytes: number,
    sizes: ReadonlyMap<string, number>,
  ): readonly string[] {
    const candidates = this.#database
      .prepare(
        `SELECT event_id, evidence_handle, created_at FROM decisions
        WHERE evidence_removed_at IS NULL
          AND (created_at < ? OR ?)
          ${this.#uploadsExpected ? `AND NOT ${AWAITS_UPLOAD}` : ""}
          AND NOT ${SUPPORTS_QUARANTINE}
        ORDER BY created_at LIMIT ${MAXIMUM_ROWS_PER_SWEEP}`,
      )
      .all(cutoff, storedBytes > this.#maximumEvidenceBytes ? 1 : 0);
    const mark = this.#database.prepare(
      "UPDATE decisions SET evidence_removed_at = ? WHERE event_id = ?",
    );
    const removedAt = this.#now().toISOString();
    const released: string[] = [];
    let bytes = storedBytes;
    for (const row of candidates) {
      const expired = requiredString(row, "created_at") < cutoff;
      if (!expired && bytes <= this.#maximumEvidenceBytes) break;
      const handle = requiredString(row, "evidence_handle");
      mark.run(removedAt, requiredString(row, "event_id"));
      bytes -= sizes.get(handle) ?? 0;
      released.push(handle);
    }
    return released;
  }

  // A crash between storing evidence and committing its decision leaves a file nobody can find.
  #abandonedFiles(
    files: readonly EvidenceFile[],
    forgotten: ReadonlySet<string>,
    cutoff: Date,
  ): readonly string[] {
    const reference = this.#database.prepare(
      "SELECT 1 FROM decisions WHERE evidence_handle = ? AND evidence_removed_at IS NULL",
    );
    return files
      .filter(({ handle, modifiedAt }) => modifiedAt < cutoff && !forgotten.has(handle))
      .map(({ handle }) => handle)
      .filter((handle) => reference.get(handle) === undefined);
  }

  #transaction<T>(operation: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE;");
    try {
      const result = operation();
      this.#database.exec("COMMIT;");
      return result;
    } catch (error: unknown) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK;");
      throw error;
    }
  }
}
