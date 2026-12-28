import { createHash, randomUUID } from "node:crypto";
import {
  JudgeResultSchema,
  type JudgeResult,
  type PolicyVersionId,
  type RuntimeEventId,
} from "@sisyphus/domain";
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";

export interface JudgeProviderInput {
  apiKey: string;
  model: string;
  eventId: RuntimeEventId;
  policyVersionId: PolicyVersionId;
  redactedInput: string;
  signal: AbortSignal;
}

export interface JudgeProvider {
  judge(input: JudgeProviderInput): Promise<JudgeResult>;
}

function providerEndpoint(value: string): string {
  const endpoint = new URL(z.string().url().parse(value));
  const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]).has(
    endpoint.hostname,
  );
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) {
    throw new Error("The judge provider endpoint must use HTTPS or loopback HTTP.");
  }
  if (endpoint.username !== "" || endpoint.password !== "" || endpoint.hash !== "") {
    throw new Error("The judge provider endpoint cannot contain credentials or a fragment.");
  }
  return endpoint.toString();
}

export interface JudgeConfigurationStore {
  judgeProviderConfiguration(tenantId: string): Promise<
    | { apiKey: string; model: string }
    | undefined
  >;
  claimJudgeRequest(input: {
    tenantId: string;
    eventId: RuntimeEventId;
    policyVersionId: PolicyVersionId;
    inputDigest: string;
    leaseId: string;
    leaseExpiresAt: string;
  }): Promise<JudgeRequestClaim>;
  completeJudgeRequest(input: {
    tenantId: string;
    eventId: RuntimeEventId;
    policyVersionId: PolicyVersionId;
    inputDigest: string;
    leaseId: string;
    result: JudgeResult;
  }): Promise<JudgeResult>;
  judgeRequestResult(input: {
    tenantId: string;
    eventId: RuntimeEventId;
    policyVersionId: PolicyVersionId;
    inputDigest: string;
  }): Promise<JudgeResult | "pending" | "collision" | undefined>;
}

export type JudgeRequestClaim =
  | { kind: "owner" }
  | { kind: "pending" }
  | { kind: "collision" }
  | { kind: "completed"; result: JudgeResult };

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

// The Responses API returns message items. `output_text` at the top level is a shortcut
// that only the official SDKs and some compatible gateways add.
const OpenAiResponseSchema = z
  .object({
    status: z.string().optional(),
    output_text: z.string().min(1).optional(),
    output: z
      .array(
        z
          .object({
            type: z.string(),
            content: z
              .array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())
              .optional(),
          })
          .passthrough(),
      )
      .default([]),
  })
  .passthrough();

function responseText(payload: z.infer<typeof OpenAiResponseSchema>): string {
  if (payload.status !== undefined && payload.status !== "completed") {
    throw new Error(`The judge response ended with status ${payload.status}.`);
  }
  const text = payload.output
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text")
    .map((part) => part.text ?? "")
    .join("");
  const result = text.length > 0 ? text : payload.output_text;
  if (result === undefined) throw new Error("The judge response contains no text output.");
  return result;
}

const WrappedJudgeResultSchema = z.object({ result: JudgeResultSchema }).strict();

const judgeResultVariants = {
  anyOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "score"],
      properties: {
        kind: { type: "string", enum: ["pass"] },
        score: { type: "number", minimum: 0, maximum: 1 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "score", "findings"],
      properties: {
        kind: { type: "string", enum: ["fail"] },
        score: { type: "number", minimum: 0, maximum: 1 },
        findings: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["criterion", "message", "correction", "evidence"],
            properties: {
              criterion: { type: "string", minLength: 1 },
              message: { type: "string", minLength: 1 },
              correction: { type: "string", minLength: 1 },
              evidence: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "reason"],
      properties: {
        kind: { type: "string", enum: ["inconclusive"] },
        reason: { type: "string", minLength: 1 },
      },
    },
  ],
} satisfies Record<string, unknown>;

// Strict structured outputs refuse a schema whose root is a union.
const judgeResultJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["result"],
  properties: { result: judgeResultVariants },
} satisfies Record<string, unknown>;

export class OpenAiResponsesJudgeProvider implements JudgeProvider {
  readonly #fetcher: Fetcher;
  readonly #endpoint: string;

  public constructor(input?: { fetcher?: Fetcher; endpoint?: string }) {
    this.#fetcher = input?.fetcher ?? ((request, init) => globalThis.fetch(request, init));
    this.#endpoint = providerEndpoint(
      input?.endpoint ?? "https://api.openai.com/v1/responses",
    );
  }

  public async judge(input: JudgeProviderInput): Promise<JudgeResult> {
    const response = await this.#fetcher(this.#endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        "Content-Type": "application/json",
      },
      signal: input.signal,
      body: JSON.stringify({
        model: input.model,
        store: false,
        max_output_tokens: 1400,
        instructions:
          "Grade the supplied coding-agent output. Score correctness, instruction compliance, completeness, verification evidence, and token efficiency. Cite only evidence present in the redacted input. Return inconclusive when the evidence cannot support a reliable grade.",
        input: input.redactedInput,
        text: {
          format: {
            type: "json_schema",
            name: "sisyphus_judge_result",
            strict: true,
            schema: judgeResultJsonSchema,
          },
          verbosity: "low",
        },
      }),
    });
    if (!response.ok) {
      throw new Error(`OpenAI Responses API returned HTTP ${response.status}.`);
    }
    const payload = OpenAiResponseSchema.parse(await response.json());
    const result: unknown = JSON.parse(responseText(payload));
    const wrapped = WrappedJudgeResultSchema.safeParse(result);
    return wrapped.success ? wrapped.data.result : JudgeResultSchema.parse(result);
  }
}

export class JudgeIdempotencyCollisionError extends Error {
  public constructor(eventId: string) {
    super(`Judge event ${eventId} was replayed with different input.`);
    this.name = "JudgeIdempotencyCollisionError";
  }
}

export class JudgeBroker {
  public constructor(
    private readonly store: JudgeConfigurationStore,
    private readonly provider: JudgeProvider,
    private readonly deadlineMs = 8000,
  ) {}

  public async judge(input: {
    tenantId: string;
    eventId: RuntimeEventId;
    policyVersionId: PolicyVersionId;
    redactedInput: string;
  }): Promise<JudgeResult> {
    const digest = createHash("sha256")
      .update(canonicalJson({
        eventId: input.eventId,
        policyVersionId: input.policyVersionId,
        redactedInput: input.redactedInput,
      }))
      .digest("hex");
    const leaseId = randomUUID();
    const claim = await this.store.claimJudgeRequest({
      tenantId: input.tenantId,
      eventId: input.eventId,
      policyVersionId: input.policyVersionId,
      inputDigest: digest,
      leaseId,
      leaseExpiresAt: new Date(
        Date.now() + this.deadlineMs + 2_000,
      ).toISOString(),
    });
    switch (claim.kind) {
      case "collision":
        throw new JudgeIdempotencyCollisionError(input.eventId);
      case "completed":
        return claim.result;
      case "pending":
        return this.waitForJudgeResult({ ...input, inputDigest: digest });
      case "owner": {
        const result = await this.runJudge(input);
        return this.store.completeJudgeRequest({
          tenantId: input.tenantId,
          eventId: input.eventId,
          policyVersionId: input.policyVersionId,
          inputDigest: digest,
          leaseId,
          result,
        });
      }
      default: {
        const exhaustive: never = claim;
        return exhaustive;
      }
    }
  }

  private async waitForJudgeResult(input: {
    tenantId: string;
    eventId: RuntimeEventId;
    policyVersionId: PolicyVersionId;
    redactedInput: string;
    inputDigest: string;
  }): Promise<JudgeResult> {
    const deadline = Date.now() + this.deadlineMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      const stored = await this.store.judgeRequestResult(input);
      if (stored === "collision") {
        throw new JudgeIdempotencyCollisionError(input.eventId);
      }
      if (stored !== undefined && stored !== "pending") {
        return JudgeResultSchema.parse(stored);
      }
    }
    return {
      kind: "inconclusive",
      reason: "An equivalent judge request is still in progress.",
    };
  }

  private async runJudge(input: {
    tenantId: string;
    eventId: RuntimeEventId;
    policyVersionId: PolicyVersionId;
    redactedInput: string;
  }): Promise<JudgeResult> {
    let configuration: { apiKey: string; model: string } | undefined;
    try {
      configuration = await this.store.judgeProviderConfiguration(input.tenantId);
    } catch {
      // For example a key that was encrypted before the server key changed.
      return {
        kind: "inconclusive",
        reason: "The stored judge provider credential could not be read. Configure it again.",
      };
    }
    if (configuration === undefined) {
      return {
        kind: "inconclusive",
        reason: "No judge provider is configured for this tenant.",
      };
    }

    const abortController = new AbortController();
    let deadlineHandle: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<JudgeResult>((resolve) => {
      deadlineHandle = setTimeout(() => {
        abortController.abort();
        resolve({
          kind: "inconclusive",
          reason: "The judge provider exceeded the evaluation deadline.",
        });
      }, this.deadlineMs);
    });
    const providerResult = this.provider
      .judge({
        ...configuration,
        eventId: input.eventId,
        policyVersionId: input.policyVersionId,
        redactedInput: input.redactedInput,
        signal: abortController.signal,
      })
      .then((result) => JudgeResultSchema.parse(result))
      .catch((): JudgeResult => ({
        kind: "inconclusive",
        reason: "The judge provider was unavailable or returned an invalid result.",
      }));
    const result = await Promise.race([providerResult, deadline]);
    if (deadlineHandle !== undefined) {
      clearTimeout(deadlineHandle);
    }
    return JudgeResultSchema.parse(result);
  }
}
