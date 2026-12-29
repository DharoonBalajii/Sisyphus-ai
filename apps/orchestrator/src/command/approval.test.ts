import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { LocalRunMessage, WorkforcePlan } from "@sisyphus/ui/contracts";
import { approveInTerminal, approveThroughApp, PlanDeclinedError } from "./approval.js";

const plan: WorkforcePlan = {
  specification: "Add a health check.",
  requirements: [
    { id: "REQ-01", title: "Add the endpoint", acceptanceCriteria: ["GET /health returns 200"], specialistRole: "backend", difficulty: "easy" },
    { id: "REQ-02", title: "Document it", acceptanceCriteria: ["README names it"], specialistRole: "documentation writer", dependsOn: ["REQ-01"] },
  ],
};

/** A terminal in which somebody answers each question as soon as it appears. */
function terminal(answers: readonly string[]) {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const waiting = [...answers];
  let shown = "";
  output.setEncoding("utf8").on("data", (text: string) => {
    shown += text;
    if (!text.includes("Start with this plan?")) return;
    const answer = waiting.shift();
    if (answer === undefined) input.end();
    else input.write(`${answer}\n`);
  });
  return { input, output, shown: () => shown };
}

const options = { maxAgents: 12, signal: new AbortController().signal };

test("shows who does what and starts after a yes", async () => {
  const { input, output, shown } = terminal(["what?", "yes"]);
  assert.deepEqual(await approveInTerminal(plan, { ...options, input, output }), plan);
  assert.match(shown(), /REQ-01 {2}Add the endpoint\n\s+backend · easy\n\s+- GET \/health returns 200/u);
  assert.match(shown(), /documentation writer · after REQ-01/u);
});

test("a no, or a terminal that closes, starts nothing", async () => {
  for (const answers of [["n"], []]) {
    const { input, output } = terminal(answers);
    await assert.rejects(approveInTerminal(plan, { ...options, input, output }), PlanDeclinedError);
  }
});

test("keeps an edited plan that has a mistake so that it can be corrected", async () => {
  const { input, output, shown } = terminal(["e", "edit", "y"]);
  const seen: string[] = [];
  const edits = [
    (text: string) => text.replace("[\n        \"REQ-01\"\n      ]", "[\n        \"REQ-07\"\n      ]"),
    (text: string) => text.replace("REQ-07", "REQ-01").replace("Document it", "Describe it"),
  ];
  const approved = await approveInTerminal(plan, {
    ...options, input, output,
    edit: async (text) => { seen.push(text); return edits.shift()?.(text) ?? text; },
  });
  assert.match(shown(), /That plan cannot be used: .*REQ-07/u);
  assert.match(seen[1] ?? "", /REQ-07/u);
  assert.equal(approved.requirements[1]?.title, "Describe it");
});

test("stops waiting when the run is stopped", async () => {
  const stop = new AbortController();
  const { input, output } = { input: new PassThrough(), output: new PassThrough() };
  setTimeout(() => stop.abort(new Error("Stopped.")), 20);
  await assert.rejects(approveInTerminal(plan, { maxAgents: 12, signal: stop.signal, input, output }), /Stopped\./u);
});

test("asks the app again with the reason when its answer cannot be used", async () => {
  const sent: LocalRunMessage[] = [];
  const answers = [
    "not json",
    JSON.stringify({ type: "start", plan: { ...plan, requirements: [] } }),
    JSON.stringify({ type: "start", plan: { ...plan, specification: "Smaller." } }),
  ];
  const approved = await approveThroughApp(plan, { ...options, emit: (message) => { sent.push(message); }, nextLine: async () => answers.shift() ?? "" });
  assert.equal(approved.specification, "Smaller.");
  assert.deepEqual(sent.map((message) => message.type === "plan" && message.problem !== null), [false, true, true]);
  await assert.rejects(approveThroughApp(plan, { ...options, emit: () => undefined, nextLine: async () => '{"type":"decline"}' }), PlanDeclinedError);
});
