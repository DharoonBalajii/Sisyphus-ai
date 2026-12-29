export interface AgentAnswer {
  readonly text: string;
  readonly tokens: number | undefined;
  /** What the CLI says the run cost. With a subscription this is the price the API would have asked. */
  readonly dollars?: number | undefined;
  /** Set when the CLI reported that the run itself failed, even if it exited with zero. */
  readonly failure?: string | undefined;
  /** The failure may repeat what the agent said, so its words prove nothing about the provider. */
  readonly quotesAgent?: true;
}

type JsonObject = Readonly<Record<string, unknown>>;

export function readPlainText(stdout: string): AgentAnswer {
  return { text: stdout.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/gu, "").trim(), tokens: undefined };
}

/** Claude Code, and Qwen Code, which prints the same messages. The last result is the final one. */
export function readClaudeStream(stdout: string): AgentAnswer {
  let text = "";
  let result: JsonObject | undefined;
  for (const line of jsonLines(stdout)) {
    if (line.type === "result") result = line;
    if (line.type === "assistant" && line.parent_tool_use_id == null) {
      const spoken = contentText(objectOf(line.message)?.content);
      if (spoken !== "") text = spoken;
    }
  }
  if (result === undefined) return incomplete(stdout, text);
  const answer = stringOf(result.result) || text;
  const usage = objectOf(result.usage);
  return {
    text: answer,
    // Cache reads cost a tenth of the price, but they do count towards usage limits.
    tokens: sum(usage, ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"]),
    ...dollarsOf(result.total_cost_usd),
    ...(result.is_error === true || (typeof result.subtype === "string" && result.subtype !== "success")
      ? { failure: stringOf(result.result) || errorText(result.error) || errorText(firstOf(result.errors)) || `The run ended with ${String(result.subtype)}.` }
      : {}),
  };
}

export function readCodexStream(stdout: string): AgentAnswer {
  let text = "";
  let tokens: number | undefined;
  let finished = false;
  let failure: string | undefined;
  for (const line of jsonLines(stdout)) {
    const item = objectOf(line.item);
    if (line.type === "item.completed" && item?.type === "agent_message") text = stringOf(item.text) || text;
    if (line.type === "turn.completed") {
      finished = true;
      tokens = add(tokens, sum(objectOf(line.usage), ["input_tokens", "output_tokens"]));
    }
    // An error event can also be a notice about reconnecting, so only an unfinished run counts as failed.
    if (line.type === "error") failure = errorText(line) ?? failure;
    if (line.type === "turn.failed") {
      finished = false;
      failure = errorText(line.error) ?? failure ?? "The turn failed.";
    }
  }
  if (finished) return { text, tokens };
  return failure === undefined ? incomplete(stdout, text) : { text, tokens, failure };
}

export function readAntigravityStream(stdout: string): AgentAnswer {
  let result: JsonObject | undefined;
  for (const line of jsonLines(stdout)) {
    if (line.event === "result") result = objectOf(line.result);
    // The plain "json" format prints the same object without the event around it.
    else if (typeof line.status === "string" && "response" in line) result = line;
  }
  if (result === undefined) return incomplete(stdout, "");
  const text = stringOf(result.response).trim();
  return {
    text,
    tokens: numberOf(objectOf(result.usage)?.total_tokens),
    ...(result.status === "SUCCESS" ? {} : { failure: errorText(result.error) ?? `The run ended with status ${String(result.status)}.` }),
  };
}

export function readGeminiStream(stdout: string): AgentAnswer {
  let text = "";
  let result: JsonObject | undefined;
  let failure: string | undefined;
  for (const line of jsonLines(stdout)) {
    if (line.type === "message" && line.role === "assistant") {
      const content = stringOf(line.content);
      text = line.delta === true ? text + content : content;
    }
    // Anything said before a tool ran is a progress note, not the answer.
    if (line.type === "tool_use") text = "";
    if (line.type === "error" && line.severity === "error") failure = errorText(line) ?? failure;
    if (line.type === "result") result = line;
  }
  if (result === undefined) return failure === undefined ? incomplete(stdout, text) : { text, tokens: undefined, failure };
  return {
    text: text.trim(),
    tokens: numberOf(objectOf(result.stats)?.total_tokens),
    ...(result.status === "error" ? { failure: errorText(result.error) ?? failure ?? "The run failed." } : {}),
  };
}

/** Versions 1 and 2 print the same events. Neither prints a final one, so the exit code matters too. */
export function readOpenCodeStream(stdout: string): AgentAnswer {
  let text = "";
  let tokens: number | undefined;
  let dollars: number | undefined;
  let failure: string | undefined;
  let events = 0;
  for (const line of jsonLines(stdout)) {
    if (typeof line.type !== "string") continue;
    events += 1;
    const part = objectOf(line.part);
    if (line.type === "text") text = [text, stringOf(part?.text)].filter(Boolean).join("\n");
    // Anything said before a tool ran is a progress note, not the answer.
    if (line.type === "tool_use") text = "";
    if (line.type === "step_finish") {
      const usage = objectOf(part?.tokens);
      tokens = add(tokens, sum(usage, ["input", "output", "reasoning"]));
      tokens = add(tokens, sum(objectOf(usage?.cache), ["read", "write"]));
      dollars = add(dollars, numberOf(part?.cost));
    }
    if (line.type === "error") failure = errorText(line.error) ?? "The run failed.";
  }
  if (events === 0) return incomplete(stdout, "");
  // It prints zero for a model whose price it does not know, which is not the same as free.
  return { text, tokens, ...dollarsOf(dollars || undefined), ...(failure === undefined ? {} : { failure }) };
}

function dollarsOf(value: unknown): Pick<AgentAnswer, "dollars"> {
  const dollars = numberOf(value);
  return dollars === undefined ? {} : { dollars };
}

function* jsonLines(stdout: string): Generator<JsonObject> {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      const object = objectOf(value);
      if (object !== undefined) yield object;
    } catch {
      // A warning or a cut-off line. The final event decides the outcome.
    }
  }
}

/** The process stopped before it printed its final event, so its text cannot be trusted as an answer. */
function incomplete(stdout: string, text: string): AgentAnswer {
  const tail = stdout.trim().slice(-400);
  const [event] = jsonLines(stdout);
  return {
    text,
    tokens: undefined,
    failure: tail === "" ? "It printed nothing." : `It stopped before finishing: ${tail}`,
    ...(event === undefined ? {} : { quotesAgent: true as const }),
  };
}

function firstOf(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : undefined;
}

function objectOf(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonObject : undefined;
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => objectOf(block))
    .filter((block) => block?.type === "text")
    .map((block) => stringOf(block?.text))
    .join("\n");
}

function errorText(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  const object = objectOf(value);
  if (object === undefined) return undefined;
  return errorText(objectOf(object.data)?.message) ?? errorText(object.message) ?? errorText(object.error) ?? errorText(object.name);
}

function sum(usage: JsonObject | undefined, fields: readonly string[]): number | undefined {
  return fields.reduce<number | undefined>((total, field) => add(total, numberOf(usage?.[field])), undefined);
}

function add(left: number | undefined, right: number | undefined): number | undefined {
  return left === undefined ? right : right === undefined ? left : left + right;
}
