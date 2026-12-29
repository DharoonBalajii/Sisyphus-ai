import type { LocalRunAnswer, WorkforcePlan } from "@sisyphus/ui/contracts";
import React, { useState } from "react";
import { splitCommands } from "./local-run-text.js";

type Requirement = WorkforcePlan["requirements"][number];

/** Shows who will do what before any agent changes a file. Everything in it can be corrected. */
export function PlanCard({ plan, problem, onAnswer }: {
  plan: WorkforcePlan;
  problem: string | null;
  onAnswer: (answer: LocalRunAnswer) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(plan);
  const [sent, setSent] = useState(false);
  // An empty field would be refused, and the answer to that is the plan from before the changes.
  const complete = draft.requirements.every(({ title, acceptanceCriteria, specialistRole }) =>
    title.trim() !== "" && acceptanceCriteria.length > 0 && specialistRole.trim() !== "");

  const change = (id: string, values: Partial<Requirement>): void => setDraft({
    ...draft,
    requirements: draft.requirements.map((requirement) => (requirement.id === id ? { ...requirement, ...values } : requirement)),
  });
  const remove = (id: string): void => setDraft({
    ...draft,
    requirements: draft.requirements.filter((requirement) => requirement.id !== id).map((requirement) => ({
      ...requirement,
      ...(requirement.dependsOn === undefined ? {} : { dependsOn: requirement.dependsOn.filter((other) => other !== id) }),
    })),
  });
  const answer = async (value: LocalRunAnswer): Promise<void> => {
    setSent(true);
    if (!(await onAnswer(value))) setSent(false);
  };

  return (
    <div className="local-run__card">
      <h2>Is this the right plan?</h2>
      <p>{draft.specification}</p>
      {problem === null ? null : <p className="local-run__problem" role="alert">This plan cannot be used: {problem}</p>}
      <ol className="local-run__plan">
        {draft.requirements.map((requirement) => (
          <li key={requirement.id}>
            <label className="local-run__field">
              <span>{requirement.id}</span>
              <input maxLength={240} type="text" value={requirement.title} onChange={(event) => change(requirement.id, { title: event.target.value })} />
            </label>
            <label className="local-run__field">
              <span>Done when</span>
              <textarea
                defaultValue={requirement.acceptanceCriteria.join("\n")}
                rows={Math.min(6, requirement.acceptanceCriteria.length + 1)}
                onChange={(event) => change(requirement.id, { acceptanceCriteria: splitCommands(event.target.value) })}
              />
            </label>
            <div className="local-run__pair">
              <label className="local-run__field">
                <span>Role</span>
                <input maxLength={80} type="text" value={requirement.specialistRole} onChange={(event) => change(requirement.id, { specialistRole: event.target.value })} />
              </label>
              <label className="local-run__field">
                <span>Difficulty</span>
                <select
                  value={requirement.difficulty ?? "normal"}
                  onChange={(event) => change(requirement.id, { difficulty: event.target.value as NonNullable<Requirement["difficulty"]> })}
                >
                  <option value="easy">Easy</option>
                  <option value="normal">Normal</option>
                  <option value="hard">Hard</option>
                </select>
              </label>
            </div>
            <div className="local-run__headline">
              <small>{(requirement.dependsOn ?? []).length === 0 ? "Starts right away" : `Starts after ${requirement.dependsOn?.join(", ")}`}</small>
              <button className="local-run__quiet" disabled={sent || draft.requirements.length === 1} type="button" onClick={() => remove(requirement.id)}>
                Remove {requirement.id}
              </button>
            </div>
          </li>
        ))}
      </ol>
      <div className="local-run__answers">
        <button className="local-run__start" disabled={sent || !complete} type="button" onClick={() => void answer({ type: "start", plan: draft })}>Start with this plan</button>
        <button className="local-run__stop" disabled={sent} type="button" onClick={() => void answer({ type: "decline" })}>Do not start</button>
      </div>
    </div>
  );
}
