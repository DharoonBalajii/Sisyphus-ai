import type {
  RuntimeEventId,
  RetryBudgetId,
  SkillCompletionRecord,
  SkillVersionId,
  WorkItemId,
} from "@sisyphus/domain";

import type {
  PersistedEventDecision,
  SupervisionStore,
  SupervisionTransaction,
} from "./ports.js";
import type { RetryBudgetState, SkillStanding, WorkItemState } from "./state.js";

/** A map write that can be undone when the surrounding transaction throws. */
function setWithUndo<K, V>(map: Map<K, V>, key: K, value: V, undo: (() => void)[]): void {
  const previous = map.get(key);
  undo.push(previous === undefined ? () => map.delete(key) : () => map.set(key, previous));
  map.set(key, value);
}

export class InMemorySupervisionStore implements SupervisionStore {
  readonly #decisions = new Map<RuntimeEventId, PersistedEventDecision>();
  readonly #workItems = new Map<WorkItemId, WorkItemState>();
  readonly #retryBudgets = new Map<RetryBudgetId, RetryBudgetState>();
  readonly #standings = new Map<SkillVersionId, SkillStanding>();
  readonly #completions = new Map<SkillVersionId, readonly SkillCompletionRecord[]>();
  readonly #windowStarts = new Map<SkillVersionId, number>();

  async transaction<T>(operation: (transaction: SupervisionTransaction) => T): Promise<T> {
    const undo: (() => void)[] = [];
    const transaction: SupervisionTransaction = {
      getDecision: (eventId) => this.#decisions.get(eventId),
      putDecision: (eventId, persisted) => {
        setWithUndo(this.#decisions, eventId, persisted, undo);
      },
      getWorkItem: (workItemId) => this.#workItems.get(workItemId) ?? {},
      putWorkItem: (workItemId, state) => {
        setWithUndo(this.#workItems, workItemId, state, undo);
      },
      getRetryBudget: (retryBudgetId) =>
        this.#retryBudgets.get(retryBudgetId) ?? { retryDirectives: 0 },
      putRetryBudget: (retryBudgetId, state) => {
        setWithUndo(this.#retryBudgets, retryBudgetId, state, undo);
      },
      getSkillStanding: (skillVersionId) =>
        this.#standings.get(skillVersionId) ?? { disposition: "active" },
      putSkillStanding: (skillVersionId, standing) => {
        setWithUndo(this.#standings, skillVersionId, standing, undo);
      },
      listSkillCompletions: (skillVersionId) =>
        this.#completions.get(skillVersionId) ?? [],
      appendSkillCompletion: (record) => {
        const existing = this.#completions.get(record.skillVersionId) ?? [];
        setWithUndo(this.#completions, record.skillVersionId, [...existing, record], undo);
      },
      getSkillWindowStart: (skillVersionId) => this.#windowStarts.get(skillVersionId) ?? 0,
      putSkillWindowStart: (skillVersionId, offset) => {
        setWithUndo(this.#windowStarts, skillVersionId, offset, undo);
      },
    };
    try {
      return operation(transaction);
    } catch (error: unknown) {
      for (const revert of undo.reverse()) revert();
      throw error;
    }
  }
}
