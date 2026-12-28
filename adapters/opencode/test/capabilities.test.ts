import { describe, expect, it } from "vitest";

import type { RootStopObservation, ToolRequestObservation } from "@sisyphus/domain";

import {
  createOpenCodeAdapter,
  parseOpenCodeHookEvent,
} from "../src/index.js";
import { finishAssistantMessage, loadFixture } from "./fixture.js";

const sessionID = "opencode-session-1";

function textComplete(messageID: string, text: string, partID = `${messageID}-part`) {
  return {
    hook_event_name: "experimental.text.complete",
    input: { sessionID, messageID, partID },
    output: { text },
  };
}

function busEvent(type: string, properties: unknown) {
  return { hook_event_name: "event", input: { event: { id: "event-id", type, properties } } };
}

function messageUpdated(id: string, info: Record<string, unknown>) {
  return busEvent("message.updated", {
    sessionID,
    info: { id, sessionID, role: "assistant", ...info },
  });
}

const idle = busEvent("session.idle", { sessionID });

describe("OpenCode turn completion", () => {
  function startedAdapter() {
    const adapter = createOpenCodeAdapter();
    adapter.parseEvent(loadFixture("chat-message.json"));
    return adapter;
  }

  it("grades only the final text of a turn that uses tools", () => {
    const adapter = startedAdapter();
    const observed = [
      textComplete("message-a", "I will read the parser first."),
      messageUpdated("message-a", { finish: "tool-calls" }),
      busEvent("message.part.updated", { part: { type: "tool" } }),
      messageUpdated("message-b", {}),
      textComplete("message-b", "The parser is fixed.", "part-1"),
      textComplete("message-b", "All tests pass.", "part-2"),
      messageUpdated("message-b", { finish: "stop" }),
      idle,
    ].map((event) => adapter.observe(event));

    expect(observed.slice(0, -1).every((observation) => observation === undefined)).toBe(true);
    expect(observed.at(-1)).toMatchObject({
      kind: "root-stop",
      output: "The parser is fixed.\nAll tests pass.",
    });
  });

  it.each([
    ["was aborted", { finish: "stop", error: { name: "MessageAbortedError" } }],
    ["stopped in the middle of a tool call", { finish: "tool-calls" }],
    ["never finished", {}],
  ])("does not grade a turn that %s", (_label, info) => {
    const adapter = startedAdapter();
    adapter.observe(textComplete("message-a", "I will read the parser first."));
    adapter.observe(messageUpdated("message-a", info));

    expect(adapter.observe(idle)).toBeUndefined();
    expect(() => adapter.parseEvent(idle)).toThrow("does not complete a turn");
  });

  it("does not grade the previous answer when the next turn fails before its first text", () => {
    const adapter = startedAdapter();
    finishAssistantMessage(adapter);
    expect(adapter.observe(idle)).toMatchObject({ kind: "root-stop" });
    adapter.observe({
      hook_event_name: "chat.message",
      input: { sessionID },
      output: { message: { id: "message-2" }, parts: [{ type: "text", text: "Rename it." }] },
    });

    expect(adapter.observe(idle)).toBeUndefined();
  });

  it("reports a repeated idle event as the same completion, and not at all once it is decided", () => {
    const adapter = startedAdapter();
    finishAssistantMessage(adapter);
    const first = adapter.parseEvent(idle);
    if (first.kind !== "root-stop") throw new Error("invalid stop");
    expect(adapter.parseEvent(idle).eventId).toBe(first.eventId);

    adapter.renderDecision<RootStopObservation>(first, {
      kind: "stop-decision",
      eventId: first.eventId,
      enforcement: { kind: "enforced" },
      action: "allow",
      evaluation: { kind: "pass" },
      sanction: { kind: "not-eligible", reason: "fixture has no attribution" },
    });
    expect(adapter.observe(idle)).toBeUndefined();
  });

  it("leaves the session of a subagent to the task tool of its parent", () => {
    const adapter = createOpenCodeAdapter();
    adapter.observe(
      busEvent("session.created", {
        sessionID,
        info: { id: sessionID, parentID: "parent-session" },
      }),
    );
    finishAssistantMessage(adapter);

    expect(adapter.observe(idle)).toBeUndefined();
  });

  it("does not take a compaction summary for the answer", () => {
    const adapter = startedAdapter();
    finishAssistantMessage(adapter);
    adapter.observe(messageUpdated("message-summary", { summary: true }));
    adapter.observe(textComplete("message-summary", "The user asked for a parser."));
    adapter.observe(messageUpdated("message-summary", { finish: "stop", summary: true }));

    expect(adapter.observe(idle)).toMatchObject({
      output: "Implemented and verified the parser.",
    });
  });
});

describe("OpenCode capability guardrails", () => {
  it("reports stop continuation unsupported until a continuation path is proven", async () => {
    const capabilities = await createOpenCodeAdapter({ runtimeVersion: "1.17.1" }).probe();
    expect(capabilities.rootStopContinuation.kind).toBe("unsupported");
    expect(capabilities.subagentStopContinuation.kind).toBe("unsupported");
    expect(capabilities.toolPrevention.kind).toBe("supported");
  });

  it("never renders a forced continuation for an accidental retry decision", () => {
    const adapter = createOpenCodeAdapter();
    finishAssistantMessage(adapter);
    const stop = adapter.parseEvent(loadFixture("session-idle.json"));
    if (stop.kind !== "root-stop") throw new Error("invalid stop fixture");
    const response = adapter.renderDecision<RootStopObservation>(stop, {
      kind: "stop-decision",
      eventId: stop.eventId,
      enforcement: { kind: "enforced" },
      action: "retry",
      evaluation: {
        kind: "retryable-failure",
        retryOrdinal: 1,
        findings: [{ criterion: "tests", message: "Failed.", correction: "Fix it.", evidence: [] }],
      },
      feedback: {
        summary: "Tests failed.",
        findings: [{ criterion: "tests", message: "Failed.", correction: "Fix it.", evidence: [] }],
      },
      sanction: { kind: "not-applicable" },
    });

    expect(response).toEqual({
      action: "observe",
      reason: "OpenCode stop continuation is unsupported; record a terminal failure.",
    });
    expect(JSON.stringify(response)).not.toMatch(/followup|continue|retry/i);
  });

  it("maps Task completion to a subagent completion with stable identity", () => {
    const adapter = createOpenCodeAdapter();
    const first = adapter.parseEvent(loadFixture("task-after.json"));
    const second = adapter.parseEvent(loadFixture("task-after.json"));
    expect(first.kind).toBe("subagent-stop");
    expect(first.identity).toEqual(second.identity);
  });

  it("correlates two consecutive messages to separate work items", () => {
    const adapter = createOpenCodeAdapter();
    const promptFixture = parseOpenCodeHookEvent(loadFixture("chat-message.json"));
    if (promptFixture.hook_event_name !== "chat.message") {
      throw new Error("invalid prompt fixture");
    }

    const firstPrompt = adapter.parseEvent(promptFixture);
    finishAssistantMessage(adapter);
    const firstStop = adapter.parseEvent(loadFixture("session-idle.json"));
    if (firstStop.kind !== "root-stop") throw new Error("invalid first stop");
    expect(firstPrompt.workItemId).toBe(firstStop.workItemId);
    adapter.renderDecision<RootStopObservation>(firstStop, {
      kind: "stop-decision",
      eventId: firstStop.eventId,
      enforcement: {
        kind: "observation",
        reason: "Continuation is unsupported.",
        missingCapabilities: ["rootStopContinuation"],
      },
      action: "allow",
      evaluation: { kind: "pass" },
      sanction: { kind: "not-eligible", reason: "fixture has no attribution" },
    });

    const secondPrompt = adapter.parseEvent({
      ...promptFixture,
      input: { ...promptFixture.input, messageID: "message-2" },
    });
    adapter.observe(textComplete("assistant-message-2", "Renamed the parser."));
    adapter.observe(messageUpdated("assistant-message-2", { finish: "stop" }));
    const secondStop = adapter.parseEvent(loadFixture("session-idle.json"));

    expect(secondPrompt.workItemId).toBe(secondStop.workItemId);
    expect(secondPrompt.workItemId).not.toBe(firstPrompt.workItemId);
  });

  it("renders an observation-only denial without a blocking action", () => {
    const adapter = createOpenCodeAdapter();
    const tool = adapter.parseEvent(loadFixture("tool-before.json"));
    if (tool.kind !== "tool-request") throw new Error("invalid tool fixture");
    expect(adapter.renderDecision<ToolRequestObservation>(tool, {
      kind: "tool-request-decision",
      eventId: tool.eventId,
      enforcement: {
        kind: "observation",
        reason: "Tool prevention is unavailable.",
        missingCapabilities: ["toolPrevention"],
      },
      action: "observe-denial",
      reason: "The policy would deny this tool.",
    })).toEqual({ action: "observe", reason: "The policy would deny this tool." });
  });
});
