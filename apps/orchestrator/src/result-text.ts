import type { EngineeringOperationSummary } from "@sisyphus/ui/contracts";

/** Cuts a long text after a whole word, unless that word alone is most of it. */
export function oneLine(text: string, length: number): string {
  const line = text.replaceAll(/\s+/gu, " ").trim();
  if (line.length <= length) return line;
  const cut = line.slice(0, length - 1);
  const space = line[length - 1] === " " ? cut.length : cut.lastIndexOf(" ");
  return `${(space > length / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/u, "")}…`;
}

/** A short title, as Git and GitHub show it in lists: the first sentence, if that is short enough. */
export function resultTitle(request: string, requirements: EngineeringOperationSummary["requirements"]): string {
  const [first] = requirements;
  const text = requirements.length === 1 && first !== undefined ? first.title : request.trim().split("\n")[0] ?? "";
  return /^(.{10,72}?)[.!?](?:\s|$)/u.exec(text)?.[1] ?? oneLine(text, 72);
}

/** The message of the one commit that a run adds to the operator's repository. */
export function commitMessage(operation: Pick<EngineeringOperationSummary, "requestSummary" | "requirements">, leftOut: readonly string[]): string {
  const list = (items: EngineeringOperationSummary["requirements"]): string => items.map(({ title }) => `- ${oneLine(title, 200)}`).join("\n");
  const missing = operation.requirements.filter(({ id }) => leftOut.includes(id));
  // The title already says all of it.
  if (operation.requirements.length === 1 && missing.length === 0) return resultTitle("", operation.requirements);
  return [
    resultTitle(operation.requestSummary, operation.requirements) || "Add the result of a run",
    list(operation.requirements.filter(({ id }) => !leftOut.includes(id))),
    missing.length === 0 ? "" : `Not included, because it did not pass:\n${list(missing)}`,
  ].filter((part) => part !== "").join("\n\n");
}
