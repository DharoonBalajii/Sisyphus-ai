import {
  createEventId,
  createPolicyVersionId,
} from "@sisyphus/domain";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  JudgeBroker,
  type JudgeProvider,
  OpenAiResponsesJudgeProvider,
} from "./judge.js";
import { createInMemoryRepository } from "./repository.js";
import { AesGcmSecretCipher } from "./secret-cipher.js";

describe("OpenAiResponsesJudgeProvider", () => {
  it("refuses to send provider keys over remote plaintext HTTP", () => {
    expect(
      () =>
        new OpenAiResponsesJudgeProvider({
          endpoint: "http://judge.example.test/v1/responses",
        }),
    ).toThrow(/HTTPS/u);
  });

  it("uses stateless strict structured output", async () => {
    let requestBody: unknown;
    const provider = new OpenAiResponsesJudgeProvider({
      fetcher: async (_request, init) => {
        expect(init?.redirect).toBe("error");
        if (typeof init?.body === "string") {
          requestBody = JSON.parse(init.body);
        }
        return new Response(
          JSON.stringify({ output_text: JSON.stringify({ kind: "pass", score: 0.88 }) }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const result = await provider.judge({
      apiKey: "sk-test-provider-key-abcdefghijklmnopqrstuvwxyz",
      model: "gpt-5-mini",
      eventId: createEventId("judge-provider-event"),
      policyVersionId: createPolicyVersionId("policy-v1"),
      redactedInput: "The output includes passing test evidence.",
      signal: new AbortController().signal,
    });

    const RequestSchema = z
      .object({
        model: z.literal("gpt-5-mini"),
        store: z.literal(false),
        input: z.string(),
        text: z
          .object({
            format: z
              .object({
                type: z.literal("json_schema"),
                name: z.literal("sisyphus_judge_result"),
                strict: z.literal(true),
                schema: z.record(z.string(), z.unknown()),
              })
              .strict(),
            verbosity: z.literal("low"),
          })
          .strict(),
      })
      .passthrough();
    const parsedRequest = RequestSchema.parse(requestBody);
    expect(parsedRequest.store).toBe(false);
    expect(parsedRequest.text.format.strict).toBe(true);
    expect(result).toEqual({ kind: "pass", score: 0.88 });
  });
});

describe("OpenAI Responses wire format", () => {
  function respondingProvider(payload: unknown, requests: unknown[] = []) {
    return new OpenAiResponsesJudgeProvider({
      fetcher: async (_request, init) => {
        if (typeof init?.body === "string") requests.push(JSON.parse(init.body));
        return Response.json(payload);
      },
    });
  }
  const request = {
    apiKey: "sk-test-provider-key-abcdefghijklmnopqrstuvwxyz",
    model: "gpt-5-mini",
    eventId: createEventId("judge-wire-event"),
    policyVersionId: createPolicyVersionId("policy-v1"),
    redactedInput: "The output includes passing test evidence.",
    signal: new AbortController().signal,
  };

  it("reads the result from the message items of a real API response", async () => {
    const provider = respondingProvider({
      id: "resp_1",
      object: "response",
      status: "completed",
      output: [
        { type: "reasoning", id: "rs_1", summary: [] },
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({ result: { kind: "pass", score: 0.75 } }),
              annotations: [],
            },
          ],
        },
      ],
    });
    await expect(provider.judge(request)).resolves.toEqual({ kind: "pass", score: 0.75 });
  });

  it("sends a strict schema whose root is an object", async () => {
    const requests: unknown[] = [];
    await respondingProvider(
      { output_text: JSON.stringify({ kind: "pass", score: 1 }) },
      requests,
    ).judge(request);
    expect(requests[0]).toMatchObject({
      text: { format: { schema: { type: "object", required: ["result"] } } },
    });
    expect(requests[0]).not.toHaveProperty("text.format.schema.anyOf");
  });

  it("rejects refused and incomplete responses", async () => {
    await expect(
      respondingProvider({
        status: "completed",
        output: [{ type: "message", content: [{ type: "refusal", refusal: "No." }] }],
      }).judge(request),
    ).rejects.toThrow(/no text output/u);
    await expect(
      respondingProvider({
        status: "incomplete",
        output: [{ type: "message", content: [{ type: "output_text", text: "{" }] }],
      }).judge(request),
    ).rejects.toThrow(/incomplete/u);
  });
});

describe("JudgeBroker persistence boundary", () => {
  it("answers inconclusive when the stored credential can no longer be decrypted", async () => {
    const encrypting = new AesGcmSecretCipher(new Uint8Array(32).fill(1));
    const rotated = new AesGcmSecretCipher(new Uint8Array(32).fill(2));
    const repository = createInMemoryRepository({
      secretCipher: {
        encrypt: (plaintext, context) => encrypting.encrypt(plaintext, context),
        decrypt: (secret, context) => rotated.decrypt(secret, context),
      },
    });
    await repository.configureJudgeProvider({
      tenantId: "tenant-acme",
      apiKey: "sk-test-persisted-provider-key-abcdefghijklmnopqrstuvwxyz",
      model: "gpt-5-mini",
    });
    const broker = new JudgeBroker(
      repository,
      { judge: async () => ({ kind: "pass", score: 1 }) },
      100,
    );

    await expect(
      broker.judge({
        tenantId: "tenant-acme",
        eventId: createEventId("judge-rotated-key"),
        policyVersionId: createPolicyVersionId("policy-v1"),
        redactedInput: "Typecheck passed.",
      }),
    ).resolves.toMatchObject({ kind: "inconclusive" });
  });

  it("deduplicates across broker instances and detects changed input", async () => {
    const repository = createInMemoryRepository();
    await repository.configureJudgeProvider({
      tenantId: "tenant-acme",
      apiKey: "sk-test-persisted-provider-key-abcdefghijklmnopqrstuvwxyz",
      model: "gpt-5-mini",
    });
    let calls = 0;
    const provider: JudgeProvider = {
      async judge() {
        calls += 1;
        return { kind: "pass", score: 0.91 };
      },
    };
    const firstBroker = new JudgeBroker(repository, provider, 100);
    const secondBroker = new JudgeBroker(repository, provider, 100);
    const request = {
      tenantId: "tenant-acme",
      eventId: createEventId("judge-persisted-event"),
      policyVersionId: createPolicyVersionId("policy-persisted-v1"),
      redactedInput: "Typecheck and the integration fixture passed.",
    };

    await expect(firstBroker.judge(request)).resolves.toEqual({
      kind: "pass",
      score: 0.91,
    });
    await expect(secondBroker.judge(request)).resolves.toEqual({
      kind: "pass",
      score: 0.91,
    });
    await expect(
      secondBroker.judge({
        ...request,
        redactedInput: "A different redacted input was replayed.",
      }),
    ).rejects.toThrow(/replayed with different input/u);
    expect(calls).toBe(1);
  });
});
