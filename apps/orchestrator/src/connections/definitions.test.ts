import assert from "node:assert/strict";
import test from "node:test";
import { availableConnections, resolveConnections } from "./definitions.js";
import { readAntigravityStream, readClaudeStream, readCodexStream, readGeminiStream, readOpenCodeStream } from "./output.js";

const lines = (...events: readonly unknown[]): string => events.map((event) => JSON.stringify(event)).join("\n");

test("no built-in connection switches off the safety checks of its CLI", () => {
  const all = availableConnections().flatMap((connection) =>
    connection.forVersion === undefined ? [connection] : [connection.forVersion("1.19.6"), connection.forVersion("2.6.7")]);
  for (const connection of all) {
    const read = connection.arguments({ access: "read-only", directory: "/p", prompt: "P" });
    const edit = connection.arguments({ access: "edit", directory: "/p", prompt: "P" });
    assert.doesNotMatch([...read, ...edit].join(" "), /dangerously|bypass|yolo|danger-full-access|allow-all/iu, connection.id);
    assert.notDeepEqual([read, connection.environment?.("read-only")], [edit, connection.environment?.("edit")], `${connection.id} must treat planning and reviewing as read-only`);
    assert.equal(edit.includes("P"), connection.promptVia === "argument", connection.id);
  }
});

test("a custom agent needs no code, and a prompt cannot change its arguments", () => {
  const [custom] = resolveConnections(["mine"], [{
    id: "mine",
    command: "my-agent",
    arguments: ["run", "--dir={directory}", "--model={model}", "{prompt}"],
    readOnlyArguments: ["ask", "{prompt}"],
  }]);
  assert.equal(custom?.promptVia, "argument");
  assert.deepEqual(custom?.arguments({ access: "edit", directory: "/p", prompt: "say {model} $& {directory}" }), [
    "run", "--dir=/p", "say {model} $& {directory}",
  ]);
  assert.deepEqual(custom?.arguments({ access: "read-only", directory: "/p", prompt: "x", model: "m" }), ["ask", "x"]);
});

test("a custom entry can replace a built-in one, and unknown names are refused", () => {
  const [codex] = resolveConnections(["codex"], [{ id: "codex", command: "codex-wrapper", output: "codex" }]);
  assert.equal(codex?.command, "codex-wrapper");
  assert.equal(codex?.streams, true);
  assert.throws(() => resolveConnections(["nope"]), /Unknown agent connection nope\. Choose from: claude-code/u);
  assert.throws(() => resolveConnections(["a"], [{ id: "a", command: "a" }, { id: "a", command: "b" }]), /defined twice/u);
  assert.throws(() => resolveConnections(["a"], [{ id: "a", command: "a", typo: 1 }]));
});

test("a stream that stops early is a failure, not an answer", () => {
  for (const read of [readClaudeStream, readCodexStream, readAntigravityStream, readGeminiStream]) {
    assert.match(read("").failure ?? "", /printed nothing/u);
    assert.match(read('{"type":"init"}\n{"type":"assi').failure ?? "", /stopped before finishing/u);
  }
});

test("reads the final answer, not the notes before it or a subagent's text", () => {
  assert.equal(readClaudeStream(lines(
    { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Looking." }] } },
    { type: "assistant", parent_tool_use_id: "tool-1", message: { content: [{ type: "text", text: "subagent" }] } },
    { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 5 } },
  )).text, "Looking.");
  const gemini = readGeminiStream(lines(
    { type: "message", role: "user", content: "question" },
    { type: "message", role: "assistant", content: "Let me look. ", delta: true },
    { type: "tool_use", tool_name: "read_file" },
    { type: "message", role: "assistant", content: "It is ", delta: true },
    { type: "message", role: "assistant", content: "fine.", delta: true },
    { type: "result", status: "success", stats: { total_tokens: 42 } },
  ));
  assert.deepEqual(gemini, { text: "It is fine.", tokens: 42 });
});

test("treats a reconnect notice as harmless once the turn completes, and a failed turn as a failure", () => {
  const notice = { type: "error", message: "Reconnecting... 1/5" };
  const message = { type: "item.completed", item: { type: "agent_message", text: "Done." } };
  assert.equal(readCodexStream(lines(notice, message, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })).failure, undefined);
  assert.equal(readCodexStream(lines(notice, message)).failure, "Reconnecting... 1/5");
  assert.equal(readCodexStream(lines(message, { type: "turn.failed", error: { message: "limit" } })).failure, "limit");
  assert.equal(readAntigravityStream(lines({ event: "result", result: { status: "WAITING", response: "" } })).failure, "The run ended with status WAITING.");
});

test("uses the flags and permission format of the installed OpenCode version", () => {
  const [connection] = resolveConnections(["opencode"]);
  const call = (version: string | undefined) => {
    const chosen = connection?.forVersion?.(version);
    return {
      flags: chosen?.arguments({ access: "read-only", directory: "/p", prompt: "P" }) ?? [],
      settings: JSON.parse(chosen?.environment?.("read-only").OPENCODE_CONFIG_CONTENT ?? "{}") as Record<string, unknown>,
    };
  };
  assert.ok(!call("1.19.6").flags.includes("--standalone"));
  assert.deepEqual(Object.keys(call("1.19.6").settings), ["permission"]);
  assert.ok(call("2.6.7").flags.includes("--standalone"));
  assert.ok(!JSON.stringify(call(undefined).settings).includes('"edit"'));
});

test("reads both OpenCode versions", () => {
  assert.deepEqual(readOpenCodeStream(lines(
    { type: "text", part: { text: "Let me look." } },
    { type: "tool_use", part: { tool: "read" } },
    { type: "step_finish", part: { reason: "tool-calls", tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 5, write: 0 } } } },
    { type: "text", part: { text: "Fixed." } },
    { type: "step_finish", part: { reason: "stop", tokens: { input: 1, output: 1, reasoning: 1, cache: { read: 0, write: 0 } } } },
  )), { text: "Fixed.", tokens: 20 });
  assert.equal(readOpenCodeStream(lines({ type: "error", error: { name: "APIError", data: { message: "Rate limit" } } })).failure, "Rate limit");
  assert.equal(readOpenCodeStream(lines({ type: "error", error: { type: "auth", message: "Sign in" } })).failure, "Sign in");
  assert.match(readOpenCodeStream("").failure ?? "", /printed nothing/u);
});
