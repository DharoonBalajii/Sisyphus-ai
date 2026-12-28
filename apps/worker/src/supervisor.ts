import { performance } from "node:perf_hooks";

import {
  AdapterVersionSchema,
  AgentRuntimeSchema,
  RuntimeCapabilitySnapshotSchema,
  RuntimeEventIdSchema,
  RuntimeIdentitySchema,
  RuntimeInstallationIdentitySchema,
  SkillActivationEvidenceSchema,
  createEventId,
  createTimestamp,
  parseHookObservation,
  type EvaluationConstraint,
  type HookObservation,
  type RuntimeCapabilitySnapshot,
  type RuntimeEventId,
  type RuntimeIdentity,
  type StopObservation,
  type SupervisionDecision,
} from "@sisyphus/domain";
import { z } from "zod";

import {
  ActivationLeaseAuthority,
  type StoredActivationLease,
  type WorkerIssuedActivationLease,
} from "./activation-lease.js";
import { canonicalSha256 } from "./canonical-json.js";
import { projectCloudSupervisionRecord } from "./cloud-projection.js";
import type { EvidenceRecord } from "./evidence-vault.js";
import type {
  EvaluationEvidenceCollector,
  LocalEvaluationEvidence,
} from "./evaluation-evidence.js";
import {
  JournalEventCollisionError,
  type LocalJournal,
  type RecordedDecision,
} from "./journal.js";
import { redactEvidenceOrWithhold } from "./redaction.js";
import type { RuntimeInstallationRegistry } from "./runtime-installation-registry.js";

const ACTIVATION_LEASE_LIFETIME_MILLISECONDS = 5 * 60 * 1_000;

export const WorkerSupervisionEnvelopeSchema = z
  .object({
    runtime: AgentRuntimeSchema,
    adapterVersion: AdapterVersionSchema,
    runtimeInstallation: RuntimeInstallationIdentitySchema,
    eventId: RuntimeEventIdSchema,
    event: z.unknown(),
    nativeEvent: z.unknown().optional(),
    identity: RuntimeIdentitySchema,
    activation: SkillActivationEvidenceSchema,
  })
  .strict();
export type WorkerSupervisionEnvelope = z.infer<typeof WorkerSupervisionEnvelopeSchema>;

const ClaimedCapabilitiesSourceSchema = z
  .object({ capabilities: z.unknown() })
  .passthrough();

export interface WorkerSupervisionResponse {
  readonly decision: unknown;
  readonly activationLease?: WorkerIssuedActivationLease;
}

export interface SupervisionKernelPort {
  supervise(
    event: HookObservation,
    constraint: EvaluationConstraint,
  ): Promise<SupervisionDecision>;
}

export interface EvidenceVaultPort {
  store(input: {
    readonly evidence: string;
    readonly redactedExcerpt: string;
  }): Promise<EvidenceRecord>;
}

export interface PolicyProvider {
  constraintFor(event: HookObservation): Promise<EvaluationConstraint>;
}

interface WorkerSupervisorInput {
  readonly journal: LocalJournal;
  readonly kernel: SupervisionKernelPort;
  readonly evidenceVault: EvidenceVaultPort;
  readonly policyProvider: PolicyProvider;
  readonly leaseAuthority: ActivationLeaseAuthority;
  readonly runtimeInstallations: RuntimeInstallationRegistry;
  readonly evaluationEvidence: EvaluationEvidenceCollector;
  readonly now?: (() => Date) | undefined;
  readonly activationLeaseLifetimeMilliseconds?: number | undefined;
  readonly maximumCloudExcerptCharacters?: number | undefined;
  readonly evaluatorVersion?: string | undefined;
}

export class WorkerRequestError extends Error {}

function identitiesMatch(left: RuntimeIdentity, right: RuntimeIdentity): boolean {
  if (left.sessionId !== right.sessionId || left.agent.kind !== right.agent.kind) return false;
  if (left.agent.agentId !== right.agent.agentId) return false;
  if (left.agent.kind === "root" && right.agent.kind === "root") return true;
  return (
    left.agent.kind === "subagent" &&
    right.agent.kind === "subagent" &&
    left.agent.parentAgentId === right.agent.parentAgentId
  );
}

function isStop(event: HookObservation): event is StopObservation {
  return event.kind === "root-stop" || event.kind === "subagent-stop";
}

const StopRetrySchema = z
  .object({ kind: z.literal("stop-decision"), action: z.literal("retry") })
  .passthrough();

const DecisionRecordSchema = z.record(z.string(), z.unknown());

const OCCURRENCE_SUFFIX = /#occurrence-(\d+)$/u;

function nextOccurrenceId(eventId: RuntimeEventId): RuntimeEventId {
  const ordinal = Number(OCCURRENCE_SUFFIX.exec(eventId)?.[1] ?? "1");
  return createEventId(
    `${eventId.replace(OCCURRENCE_SUFFIX, "")}#occurrence-${ordinal + 1}`,
  );
}

// Runtimes give a stop hook no ID of its own, so an agent that answers a retry with the same
// text produces the same event ID. A hook that started after the retry was committed is that
// next completion; one that started before is a concurrent duplicate and gets the same reply.
function isStopAfterRetry(replay: RecordedDecision, event: HookObservation): boolean {
  return (
    StopRetrySchema.safeParse(replay.decision).success &&
    Date.parse(event.occurredAt) > Date.parse(replay.committedAt)
  );
}

function envelopeDigest(
  envelope: WorkerSupervisionEnvelope,
  event: HookObservation,
): string {
  try {
    const { occurredAt: _synthesizedOccurredAt, ...eventWithoutOccurredAt } = event;
    const nativeEventDigest = canonicalSha256(
      envelope.nativeEvent ?? eventWithoutOccurredAt,
    );
    return canonicalSha256({
      runtime: envelope.runtime,
      adapterVersion: envelope.adapterVersion,
      runtimeInstallation: envelope.runtimeInstallation,
      eventId: envelope.eventId,
      identity: envelope.identity,
      activation: envelope.activation,
      normalizedEvent: eventWithoutOccurredAt,
      capabilitySnapshot: event.capabilities,
      nativeEventPresent: envelope.nativeEvent !== undefined,
      nativeEventDigest,
    });
  } catch (error: unknown) {
    throw new WorkerRequestError("Supervision envelope is not canonical JSON.", {
      cause: error,
    });
  }
}

function serializeEvidence(
  envelope: WorkerSupervisionEnvelope,
  event: HookObservation,
  evaluationEvidence: readonly LocalEvaluationEvidence[],
): string {
  const serialized = JSON.stringify({
    normalizedEvent: event,
    nativeEvent: envelope.nativeEvent ?? event,
    submittedActivation: envelope.activation,
    evaluationEvidence,
  });
  if (serialized === undefined) {
    throw new WorkerRequestError("Supervision evidence is not JSON serializable.");
  }
  return serialized;
}

export class WorkerSupervisor {
  readonly #journal: LocalJournal;
  readonly #kernel: SupervisionKernelPort;
  readonly #evidenceVault: EvidenceVaultPort;
  readonly #policyProvider: PolicyProvider;
  readonly #leaseAuthority: ActivationLeaseAuthority;
  readonly #runtimeInstallations: RuntimeInstallationRegistry;
  readonly #evaluationEvidence: EvaluationEvidenceCollector;
  readonly #now: () => Date;
  readonly #activationLeaseLifetimeMilliseconds: number;
  readonly #maximumCloudExcerptCharacters: number;
  readonly #evaluatorVersion: string;
  readonly #inFlight = new Map<RuntimeEventId, Promise<RecordedDecision>>();

  constructor(input: WorkerSupervisorInput) {
    this.#journal = input.journal;
    this.#kernel = input.kernel;
    this.#evidenceVault = input.evidenceVault;
    this.#policyProvider = input.policyProvider;
    this.#leaseAuthority = input.leaseAuthority;
    this.#runtimeInstallations = input.runtimeInstallations;
    this.#evaluationEvidence = input.evaluationEvidence;
    this.#now = input.now ?? (() => new Date());
    this.#activationLeaseLifetimeMilliseconds =
      input.activationLeaseLifetimeMilliseconds ??
      ACTIVATION_LEASE_LIFETIME_MILLISECONDS;
    if (
      !Number.isSafeInteger(this.#activationLeaseLifetimeMilliseconds) ||
      this.#activationLeaseLifetimeMilliseconds <= 0
    ) {
      throw new Error("Activation lease lifetime must be a positive integer.");
    }
    this.#maximumCloudExcerptCharacters = input.maximumCloudExcerptCharacters ?? 2_000;
    this.#evaluatorVersion = z
      .string()
      .trim()
      .min(1)
      .max(160)
      .parse(input.evaluatorVersion ?? "sisyphus-kernel@0.1.0");
  }

  async supervise(input: unknown): Promise<WorkerSupervisionResponse> {
    const envelope = WorkerSupervisionEnvelopeSchema.parse(input);
    const claimedCapabilitiesSource = ClaimedCapabilitiesSourceSchema.parse(
      envelope.event,
    ).capabilities;
    const claimedCapabilities = RuntimeCapabilitySnapshotSchema.strict().parse(
      claimedCapabilitiesSource,
    );
    if (
      canonicalSha256(claimedCapabilitiesSource) !==
      canonicalSha256(claimedCapabilities)
    ) {
      throw new WorkerRequestError(
        "Event capabilities contain fields outside the registered snapshot contract.",
      );
    }
    const parsedEvent = parseHookObservation(envelope.event);
    this.#assertConsistent(envelope, parsedEvent);
    await this.#assertRegistered(parsedEvent, claimedCapabilities);
    return this.#responseFor(await this.#decide(envelope, parsedEvent), parsedEvent.eventId);
  }

  async #decide(
    envelope: WorkerSupervisionEnvelope,
    parsedEvent: HookObservation,
  ): Promise<RecordedDecision> {
    const digest = envelopeDigest(envelope, parsedEvent);
    const receiptCandidate = this.#now();
    if (Number.isNaN(receiptCandidate.getTime())) {
      throw new Error("Worker clock is invalid.");
    }
    let receivedAt: string;
    try {
      receivedAt = this.#journal.recordEventReceipt({
        eventId: parsedEvent.eventId,
        envelopeDigest: digest,
        receivedAt: receiptCandidate.toISOString(),
      }).receivedAt;
    } catch (error: unknown) {
      if (error instanceof JournalEventCollisionError) {
        throw new WorkerRequestError(error.message, { cause: error });
      }
      throw error;
    }
    const receivedEvent: HookObservation = {
      ...parsedEvent,
      occurredAt: createTimestamp(receivedAt),
    };

    const replay = this.#journal.decisionFor(parsedEvent.eventId);
    if (replay !== undefined) {
      this.#assertReplayMatches(replay, digest);
      if (!isStopAfterRetry(replay, parsedEvent)) return replay;
      const eventId = nextOccurrenceId(parsedEvent.eventId);
      return this.#decide({ ...envelope, eventId }, { ...parsedEvent, eventId });
    }

    // Two installed hooks can report one event at the same time; evaluate it once.
    const active = this.#inFlight.get(parsedEvent.eventId);
    if (active !== undefined) return active;
    const evaluation = this.#evaluate({ envelope, receivedEvent, digest, receivedAt }).finally(
      () => this.#inFlight.delete(parsedEvent.eventId),
    );
    this.#inFlight.set(parsedEvent.eventId, evaluation);
    return evaluation;
  }

  async #evaluate(input: {
    readonly envelope: WorkerSupervisionEnvelope;
    readonly receivedEvent: HookObservation;
    readonly digest: string;
    readonly receivedAt: string;
  }): Promise<RecordedDecision> {
    const { envelope, receivedEvent, digest, receivedAt } = input;
    const event = this.#authoritativeAttribution(receivedEvent);
    const serializedEventEvidence = serializeEvidence(envelope, event, []);
    const redactedExcerpt = redactEvidenceOrWithhold({
      source: serializedEventEvidence,
      maximumCharacters: this.#maximumCloudExcerptCharacters,
    });
    const constraint = await this.#policyProvider.constraintFor(event);
    const attempts = isStop(event)
      ? this.#journal.recordCompletionAttempt({
          eventId: event.eventId,
          runId: event.runId,
          workItemId: event.workItemId,
          retryBudgetId: event.retryBudgetId,
        })
      : 1;
    const evaluationStartedAt = performance.now();
    const evaluated = await this.#evaluationEvidence.collect(() =>
      this.#kernel.supervise(event, constraint),
    );
    const decision = evaluated.result;
    const latencyMs = Math.max(0, Math.round(performance.now() - evaluationStartedAt));
    const evidence = await this.#evidenceVault.store({
      evidence: serializeEvidence(envelope, event, evaluated.evidence),
      redactedExcerpt,
    });
    const activationLease = this.#issueActivationLease(event, decision);
    const localDispositionRevision =
      decision.kind === "stop-decision" &&
      decision.sanction.kind === "quarantined"
        ? this.#journal.recordLocalDispositionRevision({
            eventId: event.eventId,
            skillVersionId: decision.sanction.skillVersionId,
          })
        : undefined;
    const cloudRecord = projectCloudSupervisionRecord({
      event,
      decision,
      constraint,
      evidence,
      nativeEvent: envelope.nativeEvent ?? event,
      attempts,
      latencyMs,
      evaluatorVersion: this.#evaluatorVersion,
      ...(localDispositionRevision === undefined
        ? {}
        : { localDispositionRevision }),
    });
    let recorded: RecordedDecision;
    try {
      recorded = this.#journal.recordDecision({
        eventId: event.eventId,
        envelopeDigest: digest,
        receivedAt,
        decision,
        evidence: { handle: evidence.handle, digest: evidence.digest },
        cloudEvent: cloudRecord,
        ...(activationLease === undefined
          ? {}
          : { activationLease: activationLease.record }),
      });
    } catch (error: unknown) {
      if (error instanceof JournalEventCollisionError) {
        throw new WorkerRequestError(error.message, { cause: error });
      }
      throw error;
    }
    return recorded;
  }

  #authoritativeAttribution(event: HookObservation): HookObservation {
    if (!isStop(event)) return event;
    const consumed = this.#journal.activationFor({
      runId: event.runId,
      workItemId: event.retryBudgetId,
    });
    if (consumed === undefined) {
      return { ...event, attribution: { kind: "none" } };
    }
    const lease = this.#leaseAuthority.leaseFor(consumed);
    return {
      ...event,
      attribution: {
        kind: "verified",
        skillVersionId: lease.skillVersionId,
        activationLeaseId: lease.activationLeaseId,
        method: "activation-marker",
      },
    };
  }

  #issueActivationLease(
    event: HookObservation,
    decision: SupervisionDecision,
  ):
    | {
        readonly record: StoredActivationLease;
        readonly lease: WorkerIssuedActivationLease;
      }
    | undefined {
    if (
      event.kind !== "prompt" ||
      decision.kind !== "prompt-decision" ||
      decision.resolution.kind !== "selected"
    ) {
      return undefined;
    }
    const now = this.#now();
    if (Number.isNaN(now.getTime())) throw new Error("Worker clock is invalid.");
    const issuedAt = createTimestamp(now.toISOString());
    const expiresAt = createTimestamp(
      new Date(now.getTime() + this.#activationLeaseLifetimeMilliseconds).toISOString(),
    );
    return this.#leaseAuthority.issue({
      promptEventId: event.eventId,
      runtime: event.capabilities.runtime,
      runId: event.runId,
      workItemId: event.retryBudgetId,
      skillVersionId: decision.resolution.selected.skillVersionId,
      issuedAt,
      expiresAt,
    });
  }

  #responseFor(
    recorded: RecordedDecision,
    submittedEventId: RuntimeEventId,
  ): WorkerSupervisionResponse {
    return {
      // The hook only accepts a decision for the event ID it sent.
      decision:
        recorded.eventId === submittedEventId
          ? recorded.decision
          : { ...DecisionRecordSchema.parse(recorded.decision), eventId: submittedEventId },
      ...(recorded.activationLease === undefined
        ? {}
        : { activationLease: this.#leaseAuthority.leaseFor(recorded.activationLease) }),
    };
  }

  #assertReplayMatches(recorded: RecordedDecision, digest: string): void {
    if (recorded.envelopeDigest !== digest) {
      throw new WorkerRequestError(
        `Event ID ${recorded.eventId} belongs to a different envelope.`,
      );
    }
  }

  async #assertRegistered(
    event: HookObservation,
    claimedCapabilities: RuntimeCapabilitySnapshot,
  ): Promise<void> {
    const lookup = {
      runtime: event.capabilities.runtime,
      runtimeVersion: event.capabilities.runtimeVersion,
      adapterVersion: event.adapterVersion,
      installationIdentity: event.runtimeInstallation,
    };
    let authoritative = this.#runtimeInstallations.capabilitiesFor(lookup);
    if (authoritative === undefined) {
      await this.#runtimeInstallations.refresh?.();
      authoritative = this.#runtimeInstallations.capabilitiesFor(lookup);
    }
    if (authoritative === undefined) {
      throw new WorkerRequestError("No registered runtime installation matches this event.");
    }
    if (canonicalSha256(authoritative) !== canonicalSha256(claimedCapabilities)) {
      throw new WorkerRequestError(
        "Event capabilities do not match the registered capability snapshot.",
      );
    }
  }

  #assertConsistent(
    envelope: WorkerSupervisionEnvelope,
    event: HookObservation,
  ): void {
    if (envelope.eventId !== event.eventId) {
      throw new WorkerRequestError("Envelope eventId does not match the normalized event.");
    }
    if (envelope.adapterVersion !== event.adapterVersion) {
      throw new WorkerRequestError(
        "Envelope adapterVersion does not match the normalized event.",
      );
    }
    if (
      canonicalSha256(envelope.runtimeInstallation) !==
      canonicalSha256(event.runtimeInstallation)
    ) {
      throw new WorkerRequestError(
        "Envelope runtime installation does not match the normalized event.",
      );
    }
    if (envelope.runtime !== event.capabilities.runtime) {
      throw new WorkerRequestError("Envelope runtime does not match the capability snapshot.");
    }
    if (!identitiesMatch(envelope.identity, event.identity)) {
      throw new WorkerRequestError("Envelope identity does not match the normalized event.");
    }
  }
}
