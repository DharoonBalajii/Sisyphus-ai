import { z } from "zod";

import type { LocalJournal, OutboxRecord } from "./journal.js";
import { controlPlaneEndpoint } from "./control-plane-endpoint.js";

// The control plane reads request bodies up to 1 MiB.
const MAXIMUM_BATCH_BYTES = 1_000_000;
const MAXIMUM_BATCH_RECORDS = 100;
const FIRST_RETRY_DELAY_MILLISECONDS = 2_000;
const MAXIMUM_RETRY_DELAY_MILLISECONDS = 5 * 60_000;
// These statuses judge the content of a batch, so the same batch can never succeed later.
const CONTENT_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 409, 413, 422]);

interface OutboxSynchronizerInput {
  readonly endpoint: string;
  readonly deviceToken: string;
  readonly journal: LocalJournal;
  readonly fetchImplementation?: typeof fetch;
  readonly now?: (() => number) | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
}

interface EncodedRecord {
  readonly id: string;
  readonly json: string;
  readonly bytes: number;
}

type UploadOutcome =
  | { readonly kind: "accepted"; readonly acceptedIds: ReadonlySet<string> }
  | { readonly kind: "content-rejected"; readonly status: number };

const batchResponseSchema = z.object({
  acceptedIds: z.array(z.string().min(1)),
});

class OutboxUploadError extends Error {
  readonly retryAfterMilliseconds: number;

  constructor(response: Response) {
    super(`Control plane rejected outbox batch with HTTP ${response.status}.`);
    const seconds = Number(response.headers.get("retry-after") ?? "0");
    this.retryAfterMilliseconds =
      Number.isFinite(seconds) && seconds > 0
        ? Math.min(seconds * 1_000, MAXIMUM_RETRY_DELAY_MILLISECONDS)
        : 0;
  }
}

function encodeRecord({ id, eventId, payload }: OutboxRecord): EncodedRecord {
  const json = JSON.stringify({ id, eventId, payload });
  return { id, json, bytes: Buffer.byteLength(json, "utf8") };
}

export class OutboxSynchronizer {
  readonly #endpoint: URL;
  readonly #deviceToken: string;
  readonly #journal: LocalJournal;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #onError: (error: unknown) => void;
  #consecutiveFailures = 0;
  #retryAt = 0;

  constructor(input: OutboxSynchronizerInput) {
    this.#endpoint = controlPlaneEndpoint({
      baseUrl: input.endpoint,
      pathname: "/v1/events/batch",
      purpose: "Outbox control plane",
    });
    if (input.deviceToken.trim() === "") throw new Error("A device token is required for sync.");
    this.#deviceToken = input.deviceToken;
    this.#journal = input.journal;
    this.#fetch = input.fetchImplementation ?? fetch;
    this.#now = input.now ?? Date.now;
    this.#onError = input.onError ?? (() => undefined);
  }

  async flush(): Promise<number> {
    if (this.#now() < this.#retryAt) return 0;
    try {
      const acknowledged = await this.#drain();
      this.#consecutiveFailures = 0;
      return acknowledged;
    } catch (error: unknown) {
      const backoff = Math.min(
        FIRST_RETRY_DELAY_MILLISECONDS * 2 ** this.#consecutiveFailures,
        MAXIMUM_RETRY_DELAY_MILLISECONDS,
      );
      this.#consecutiveFailures = Math.min(this.#consecutiveFailures + 1, 30);
      const requested =
        error instanceof OutboxUploadError ? error.retryAfterMilliseconds : 0;
      this.#retryAt = this.#now() + Math.max(backoff, requested);
      throw error;
    }
  }

  async #drain(): Promise<number> {
    let acknowledgedTotal = 0;
    while (true) {
      const batch = this.#nextBatch();
      if (batch.length === 0) return acknowledgedTotal;
      const { acknowledged, rejected } = await this.#deliver(batch);
      acknowledgedTotal += acknowledged;
      if (acknowledged + rejected === 0) return acknowledgedTotal;
    }
  }

  #nextBatch(): readonly EncodedRecord[] {
    const batch: EncodedRecord[] = [];
    let bytes = 0;
    for (const record of this.#journal.pendingOutbox(MAXIMUM_BATCH_RECORDS)) {
      const encoded = encodeRecord(record);
      if (batch.length > 0 && bytes + encoded.bytes > MAXIMUM_BATCH_BYTES) break;
      batch.push(encoded);
      bytes += encoded.bytes + 1;
    }
    return batch;
  }

  // One unacceptable record fails its whole batch, so split until only that record is left.
  async #deliver(
    batch: readonly EncodedRecord[],
  ): Promise<{ readonly acknowledged: number; readonly rejected: number }> {
    const [first] = batch;
    if (first === undefined) return { acknowledged: 0, rejected: 0 };
    const outcome: UploadOutcome =
      batch.length === 1 && first.bytes > MAXIMUM_BATCH_BYTES
        ? { kind: "content-rejected", status: 413 }
        : await this.#upload(batch);
    if (outcome.kind === "accepted") {
      for (const id of outcome.acceptedIds) this.#journal.acknowledge(id);
      return { acknowledged: outcome.acceptedIds.size, rejected: 0 };
    }
    if (batch.length === 1) {
      const reason = `HTTP ${outcome.status}`;
      this.#journal.rejectOutboxRecord({ id: first.id, reason });
      this.#onError(
        new Error(`Control plane permanently rejected outbox record ${first.id}: ${reason}.`),
      );
      return { acknowledged: 0, rejected: 1 };
    }
    const middle = Math.ceil(batch.length / 2);
    const left = await this.#deliver(batch.slice(0, middle));
    const right = await this.#deliver(batch.slice(middle));
    return {
      acknowledged: left.acknowledged + right.acknowledged,
      rejected: left.rejected + right.rejected,
    };
  }

  async #upload(batch: readonly EncodedRecord[]): Promise<UploadOutcome> {
    const response = await this.#fetch(this.#endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.#deviceToken}`,
        "content-type": "application/json",
      },
      body: `{"records":[${batch.map(({ json }) => json).join(",")}]}`,
      signal: AbortSignal.timeout(10_000),
    });
    if (CONTENT_REJECTION_STATUSES.has(response.status)) {
      await response.body?.cancel();
      return { kind: "content-rejected", status: response.status };
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new OutboxUploadError(response);
    }
    const parsed = batchResponseSchema.parse(await response.json());
    const pendingIds = new Set(batch.map((record) => record.id));
    return {
      kind: "accepted",
      acceptedIds: new Set(parsed.acceptedIds.filter((id) => pendingIds.has(id))),
    };
  }
}
