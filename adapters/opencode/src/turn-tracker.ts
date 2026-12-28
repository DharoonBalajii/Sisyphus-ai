import type {
  OpenCodeBusEvent,
  OpenCodeChatMessage,
  OpenCodeTextComplete,
  OpenCodeTurnCompletion,
} from "./opencode-wire.js";

interface AssistantMessage {
  readonly messageId: string;
  readonly texts: ReadonlyMap<string, string>;
  readonly ended: boolean;
}

interface SessionTurn {
  readonly promptId: string | undefined;
  readonly assistant?: AssistantMessage;
  /** A compaction summary is written like an answer but is not one. */
  readonly summaryId?: string;
  readonly gradedBy?: string;
}

// OpenCode itself continues the turn after a message that ends this way.
const CONTINUING_FINISH_REASONS: ReadonlySet<string> = new Set(["tool-calls", "unknown"]);

/**
 * Finds the final text of a turn. OpenCode completes a text part before every tool call as well, so
 * a text only counts once the session goes idle and the last assistant message ended by itself. An
 * aborted or failed turn has no such message and yields no completion.
 */
export class OpenCodeTurnTracker {
  readonly #turns = new Map<string, SessionTurn>();
  readonly #subagentSessions = new Set<string>();

  startTurn(event: OpenCodeChatMessage): void {
    const { sessionID, messageID } = event.input;
    const promptId = messageID ?? promptIdOf(event);
    if (promptId !== undefined && this.#turns.get(sessionID)?.promptId === promptId) return;
    this.#turns.set(sessionID, { promptId });
  }

  recordText(event: OpenCodeTextComplete): void {
    const { sessionID, messageID, partID } = event.input;
    if (this.#turns.get(sessionID)?.summaryId === messageID) return;
    const message = this.#assistantMessage(sessionID, messageID);
    this.#update(sessionID, {
      ...message,
      texts: new Map([...message.texts, [partID, event.output.text]]),
    });
  }

  /** Returns the completion that an idle session stands for, and undefined for everything else. */
  recordBusEvent(event: OpenCodeBusEvent): OpenCodeTurnCompletion | undefined {
    switch (event.type) {
      case "session.created":
      case "session.updated":
        if (event.properties.info.parentID != null) {
          this.#subagentSessions.add(event.properties.info.id);
        }
        return undefined;
      case "session.deleted":
        this.#turns.delete(event.properties.info.id);
        this.#subagentSessions.delete(event.properties.info.id);
        return undefined;
      case "message.updated": {
        const { info } = event.properties;
        if (info.role !== "assistant") return undefined;
        if (info.summary === true) {
          this.#turns.set(info.sessionID, {
            promptId: undefined,
            ...this.#turns.get(info.sessionID),
            summaryId: info.id,
          });
          return undefined;
        }
        this.#update(info.sessionID, {
          ...this.#assistantMessage(info.sessionID, info.id),
          ended:
            info.error == null &&
            info.finish != null &&
            !CONTINUING_FINISH_REASONS.has(info.finish),
        });
        return undefined;
      }
      case "session.idle":
        return this.#completionOf(event.properties.sessionID);
      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  }

  markGraded(sessionId: string, eventId: string): void {
    const turn = this.#turns.get(sessionId);
    if (turn !== undefined) this.#turns.set(sessionId, { ...turn, gradedBy: eventId });
  }

  /** A session can report idle again without new work, so a closed turn must not be graded twice. */
  close(sessionId: string, eventId: string): void {
    if (this.#turns.get(sessionId)?.gradedBy === eventId) this.#turns.delete(sessionId);
  }

  #completionOf(sessionId: string): OpenCodeTurnCompletion | undefined {
    const assistant = this.#turns.get(sessionId)?.assistant;
    // The parent's task tool already reports the result of a subagent session.
    if (assistant?.ended !== true || this.#subagentSessions.has(sessionId)) return undefined;
    return {
      hook_event_name: "turn.completed",
      input: { sessionID: sessionId, messageID: assistant.messageId },
      output: { text: [...assistant.texts.values()].join("\n") },
    };
  }

  #assistantMessage(sessionId: string, messageId: string): AssistantMessage {
    const current = this.#turns.get(sessionId)?.assistant;
    return current?.messageId === messageId
      ? current
      : { messageId, texts: new Map(), ended: false };
  }

  #update(sessionId: string, assistant: AssistantMessage): void {
    const turn = this.#turns.get(sessionId);
    this.#turns.set(sessionId, {
      promptId: turn?.promptId,
      ...(turn?.summaryId === undefined ? {} : { summaryId: turn.summaryId }),
      assistant,
    });
  }
}

function promptIdOf(event: OpenCodeChatMessage): string | undefined {
  const id = event.output.message["id"];
  return typeof id === "string" ? id : undefined;
}
