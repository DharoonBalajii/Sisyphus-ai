import { createHash } from "node:crypto";

import { z } from "zod";

import {
  createActivationLeaseId,
  createAgentId,
  createEventId,
  createRetryBudgetId,
  createRunId,
  createSessionId,
  createSkillVersionId,
  createTimestamp,
  createToolCallId,
  createWorkItemId,
  type AdapterVersion,
  type HookObservation,
  type RuntimeCapabilitySnapshot,
  type RuntimeIdentity,
  type RuntimeInstallationIdentity,
  type SkillActivationEvidence,
} from "@sisyphus/domain";

const JsonValueSchema = z.json();
const JsonObjectSchema = z.record(z.string(), JsonValueSchema);
const TextPartSchema = z.object({ type: z.literal("text"), text: z.string() });

export const OpenCodeChatMessageSchema = z.object({
  hook_event_name: z.literal("chat.message"),
  input: z.object({
    sessionID: z.string().trim().min(1),
    agent: z.string().trim().min(1).optional(),
    messageID: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    message: JsonObjectSchema,
    parts: z.array(JsonValueSchema),
  }),
});

export const OpenCodeToolBeforeSchema = z.object({
  hook_event_name: z.literal("tool.execute.before"),
  input: z.object({
    tool: z.string().trim().min(1),
    sessionID: z.string().trim().min(1),
    callID: z.string().trim().min(1),
  }),
  output: z.object({ args: JsonValueSchema }),
});

export const OpenCodeToolAfterSchema = z.object({
  hook_event_name: z.literal("tool.execute.after"),
  input: z.object({
    tool: z.string().trim().min(1),
    sessionID: z.string().trim().min(1),
    callID: z.string().trim().min(1),
    args: JsonValueSchema,
  }),
  output: z.object({
    title: z.string(),
    output: z.string(),
    metadata: JsonValueSchema,
  }),
});

export const OpenCodeTextCompleteSchema = z.object({
  hook_event_name: z.literal("experimental.text.complete"),
  input: z.object({
    sessionID: z.string().trim().min(1),
    messageID: z.string().trim().min(1),
    partID: z.string().trim().min(1),
  }),
  output: z.object({ text: z.string() }),
});

const SessionInfoSchema = z.object({
  id: z.string().trim().min(1),
  parentID: z.string().trim().min(1).nullish(),
});

const MessageInfoSchema = z.object({
  id: z.string().trim().min(1),
  sessionID: z.string().trim().min(1),
  role: z.string(),
  finish: z.string().nullish(),
  error: z.unknown().optional(),
  summary: z.unknown().optional(),
});

/** The bus events that show where a turn ends. The plugin's `event` hook receives many more. */
export const OpenCodeBusEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.idle"),
    properties: z.object({ sessionID: z.string().trim().min(1) }),
  }),
  z.object({
    type: z.literal("message.updated"),
    properties: z.object({ info: MessageInfoSchema }),
  }),
  z.object({
    type: z.literal(["session.created", "session.updated", "session.deleted"]),
    properties: z.object({ info: SessionInfoSchema }),
  }),
]);

export const OpenCodeEventHookSchema = z.object({
  hook_event_name: z.literal("event"),
  input: z.object({ event: OpenCodeBusEventSchema }),
});

export const OpenCodeHookEventSchema = z.discriminatedUnion("hook_event_name", [
  OpenCodeChatMessageSchema,
  OpenCodeToolBeforeSchema,
  OpenCodeToolAfterSchema,
  OpenCodeTextCompleteSchema,
  OpenCodeEventHookSchema,
]);

export type OpenCodeHookEvent = z.infer<typeof OpenCodeHookEventSchema>;
export type OpenCodeBusEvent = z.infer<typeof OpenCodeBusEventSchema>;
export type OpenCodeChatMessage = z.infer<typeof OpenCodeChatMessageSchema>;
export type OpenCodeTextComplete = z.infer<typeof OpenCodeTextCompleteSchema>;

/** The final assistant message of a turn, put together from several plugin events. */
export interface OpenCodeTurnCompletion {
  readonly hook_event_name: "turn.completed";
  readonly input: { readonly sessionID: string; readonly messageID: string };
  readonly output: { readonly text: string };
}

/** What supervision can act on: one plugin event, or a completed turn. */
export type OpenCodeObservedEvent =
  | Exclude<OpenCodeHookEvent, { hook_event_name: "event" | "experimental.text.complete" }>
  | OpenCodeTurnCompletion;

export type OpenCodeNormalizationOptions = {
  readonly adapterVersion: AdapterVersion;
  readonly capabilities: RuntimeCapabilitySnapshot;
  readonly runtimeInstallation: RuntimeInstallationIdentity;
  readonly now: () => Date;
  readonly turnScope: string;
};

const ActivationMarkerInputSchema = z.object({
  skillVersionId: z.string().trim().min(1),
  activationLeaseId: z.string().trim().min(1),
});
const ActivationMarkerOutputSchema = z.object({
  structuredContent: z.object({
    activated: z.literal(true),
    skillVersionId: z.string().trim().min(1),
    activationLeaseId: z.string().trim().min(1),
  }),
});

export function parseOpenCodeHookEvent(input: unknown): OpenCodeHookEvent {
  return OpenCodeHookEventSchema.parse(input);
}

const TURN_BUS_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.idle",
  "session.created",
  "session.updated",
  "session.deleted",
  "message.updated",
] satisfies OpenCodeBusEvent["type"][]);

const AnyBusEventSchema = z.object({
  hook_event_name: z.literal("event"),
  input: z.object({ event: z.object({ type: z.string() }) }),
});

/** True for the many bus events, such as file or LSP updates, that say nothing about a turn. */
export function isUnrelatedOpenCodeBusEvent(input: unknown): boolean {
  const parsed = AnyBusEventSchema.safeParse(input);
  return parsed.success && !TURN_BUS_EVENT_TYPES.has(parsed.data.input.event.type);
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => left.localeCompare(right, "en"));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  throw new Error("value is not JSON serializable");
}

export function stableOpenCodeDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function parseJsonText(input: string): unknown {
  try {
    const parsed: unknown = JSON.parse(input);
    return parsed;
  } catch {
    return undefined;
  }
}

function sessionIdOf(event: OpenCodeHookEvent | OpenCodeObservedEvent): string {
  if (event.hook_event_name !== "event") return event.input.sessionID;
  const busEvent = event.input.event;
  switch (busEvent.type) {
    case "session.idle":
      return busEvent.properties.sessionID;
    case "message.updated":
      return busEvent.properties.info.sessionID;
    case "session.created":
    case "session.updated":
    case "session.deleted":
      return busEvent.properties.info.id;
    default: {
      const exhaustive: never = busEvent;
      return exhaustive;
    }
  }
}

function rootAgentId(sessionId: string) {
  return createAgentId(`opencode-root:${sessionId}`);
}

function isTaskCompletion(
  event: z.infer<typeof OpenCodeToolAfterSchema>,
): boolean {
  return event.input.tool.toLowerCase() === "task";
}

export function deriveOpenCodeIdentity(
  event: OpenCodeHookEvent | OpenCodeObservedEvent,
): RuntimeIdentity {
  const rawSessionId = sessionIdOf(event);
  const sessionId = createSessionId(rawSessionId);
  if (event.hook_event_name === "tool.execute.after" && isTaskCompletion(event)) {
    return {
      sessionId,
      agent: {
        kind: "subagent",
        agentId: createAgentId(`opencode-subagent:${rawSessionId}:${event.input.callID}`),
        parentAgentId: rootAgentId(rawSessionId),
        role: "task",
      },
    };
  }
  return { sessionId, agent: { kind: "root", agentId: rootAgentId(rawSessionId) } };
}

function activationOutput(event: z.infer<typeof OpenCodeToolAfterSchema>): unknown {
  const metadata = ActivationMarkerOutputSchema.safeParse(event.output.metadata);
  if (metadata.success) return metadata.data;
  return parseJsonText(event.output.output);
}

export function verifyOpenCodeSkillActivation(
  event: OpenCodeHookEvent,
): SkillActivationEvidence {
  if (
    event.hook_event_name !== "tool.execute.after" ||
    ![
      "sisyphus.activate_skill",
      "sisyphus_activate_skill",
      "mcp__sisyphus__activate_skill",
    ].includes(event.input.tool)
  ) {
    return { kind: "none" };
  }
  const input = ActivationMarkerInputSchema.safeParse(event.input.args);
  if (!input.success) return { kind: "none" };
  const output = ActivationMarkerOutputSchema.safeParse(activationOutput(event));
  if (
    output.success &&
    output.data.structuredContent.skillVersionId === input.data.skillVersionId &&
    output.data.structuredContent.activationLeaseId === input.data.activationLeaseId
  ) {
    return {
      kind: "verified",
      skillVersionId: createSkillVersionId(input.data.skillVersionId),
      activationLeaseId: createActivationLeaseId(input.data.activationLeaseId),
      method: "activation-marker",
    };
  }
  return {
    kind: "inferred",
    skillVersionId: createSkillVersionId(input.data.skillVersionId),
    reason: "the activation marker did not return a matching worker confirmation",
  };
}

function promptText(event: z.infer<typeof OpenCodeChatMessageSchema>): string {
  const text = event.output.parts
    .flatMap((part) => {
      const parsed = TextPartSchema.safeParse(part);
      return parsed.success ? [parsed.data.text] : [];
    })
    .join("\n")
    .trim();
  return z.string().min(1).parse(text);
}

function eventDiscriminator(event: OpenCodeObservedEvent): unknown {
  switch (event.hook_event_name) {
    case "chat.message":
      return { messageId: event.input.messageID, prompt: promptText(event) };
    case "tool.execute.before":
    case "tool.execute.after":
      return { callId: event.input.callID };
    case "turn.completed":
      return { messageId: event.input.messageID };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function eventIdFor(event: OpenCodeObservedEvent, turnScope: string) {
  return createEventId(
    `opencode:${stableOpenCodeDigest({
      sessionId: sessionIdOf(event),
      turnScope,
      hook: event.hook_event_name,
      event: eventDiscriminator(event),
    })}`,
  );
}

function inputRecord(input: z.infer<typeof JsonValueSchema>): Record<string, unknown> {
  const parsed = JsonObjectSchema.safeParse(input);
  return parsed.success ? parsed.data : { value: input };
}

function toolSucceeded(event: z.infer<typeof OpenCodeToolAfterSchema>): boolean {
  const metadataError = z.object({ isError: z.literal(true) }).safeParse(event.output.metadata);
  if (metadataError.success) return false;
  const exitCode = z.object({ exitCode: z.number() }).safeParse(event.output.metadata);
  return !exitCode.success || exitCode.data.exitCode === 0;
}

function summaryOf(output: string): string {
  return output.length <= 8_000 ? output : `${output.slice(0, 8_000)}\n[tool response truncated]`;
}

function observationBase(event: OpenCodeObservedEvent, options: OpenCodeNormalizationOptions) {
  const occurredAt = options.now();
  if (Number.isNaN(occurredAt.getTime())) throw new Error("now() returned an invalid date");
  const sessionId = sessionIdOf(event);
  const scope = z.string().trim().min(1).parse(options.turnScope);
  const retryBudgetId = createRetryBudgetId(`opencode:${sessionId}:${scope}`);
  const identity = deriveOpenCodeIdentity(event);
  const completionScope =
    identity.agent.kind === "subagent"
      ? `subagent:${identity.agent.agentId}`
      : "root";
  return {
    eventId: eventIdFor(event, scope),
    workItemId: createWorkItemId(`${retryBudgetId}:${completionScope}`),
    retryBudgetId,
    runId: createRunId(`opencode:${sessionId}:${scope}`),
    occurredAt: createTimestamp(occurredAt.toISOString()),
    adapterVersion: options.adapterVersion,
    runtimeInstallation: options.runtimeInstallation,
    capabilities: options.capabilities,
    identity,
  };
}

export function normalizeOpenCodeEvent(
  event: OpenCodeObservedEvent,
  options: OpenCodeNormalizationOptions,
): HookObservation {
  const base = observationBase(event, options);
  switch (event.hook_event_name) {
    case "chat.message":
      return { kind: "prompt", ...base, prompt: promptText(event) };
    case "tool.execute.before":
      return {
        kind: "tool-request",
        ...base,
        toolCallId: createToolCallId(event.input.callID),
        toolName: event.input.tool,
        input: inputRecord(event.output.args),
      };
    case "tool.execute.after":
      if (isTaskCompletion(event)) {
        return {
          kind: "subagent-stop",
          ...base,
          output: event.output.output,
          attribution: { kind: "none" },
          tokenUsage: { kind: "unavailable" },
        };
      }
      return {
        kind: "tool-result",
        ...base,
        toolCallId: createToolCallId(event.input.callID),
        toolName: event.input.tool,
        outcome: {
          kind: toolSucceeded(event) ? "succeeded" : "failed",
          summary: summaryOf(event.output.output),
        },
      };
    case "turn.completed":
      return {
        kind: "root-stop",
        ...base,
        output: event.output.text,
        attribution: { kind: "none" },
        tokenUsage: { kind: "unavailable" },
      };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}
