import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentPatchProposal, AgentReviewVerification } from "@sisyphus/domain";
import type { EngineeringEventSummary, EngineeringOperationSummary } from "@sisyphus/ui/contracts";
import type { LeasedEngineeringTask } from "./control-plane-client.js";
import { AgentCrashError, AgentInfrastructureError, withCost } from "./failures.js";
import { LocalProjectExecutor } from "./local-project-executor.js";
import { UnchangedWorkError, type ProposalInput, type SpecialistClient } from "./specialist-client.js";
import { WorkforceExecution, type RunLessons, type WorkforceExecutionDependencies } from "./workforce-execution.js";
import type { WorkforcePlan } from "./workforce-planning.js";
import { WorkspaceManager } from "./workspaces.js";

type Requirement = WorkforcePlan["requirements"][number];
type Answer = AgentPatchProposal | Promise<AgentPatchProposal>;

const instantRetry = { maximumRetries: 4, baseDelayMs: 1, maximumDelayMs: 2 };

function requirement(id: string, specialistRole: string, dependsOn?: string[]): Requirement {
  return {
    id,
    title: `Work package ${id}`,
    acceptanceCriteria: [`${id} is done.`],
    specialistRole,
    ...(dependsOn === undefined ? {} : { dependsOn }),
  };
}

function change(files: Record<string, string>, extra: Partial<AgentPatchProposal> = {}): AgentPatchProposal {
  return {
    safeActivity: "editing-files",
    safeActivityDetail: "Edited files.",
    summary: "Done.",
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    ...extra,
  };
}

function review(input: ProposalInput, verification: AgentReviewVerification): AgentPatchProposal {
  return change({ [`reviews/${input.requirement.id}-${input.iteration}.md`]: "Report" }, { verification });
}

function finding(requirementId: string): AgentReviewVerification {
  return {
    verdict: "failed",
    findings: [{ requirementId, criterion: "Works", evidence: "app.txt:1 is wrong", correction: "Fix line 1" }],
  };
}

async function harness(context: TestContext, input: {
  readonly requirements: Requirement[];
  readonly answer: (input: ProposalInput) => Answer;
  readonly files?: Record<string, string>;
  readonly verify?: string[];
  readonly overrides?: Partial<WorkforceExecutionDependencies>;
  readonly fallback?: boolean;
  readonly dollars?: number;
  readonly model?: SpecialistClient["modelForRole"];
  readonly note?: (input: ProposalInput) => string;
}) {
  const root = await mkdtemp(join(tmpdir(), "sisyphus-engine-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "target");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", repository, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  for (const [path, content] of Object.entries({ "README.md": "target\n", ...input.files })) {
    await writeFile(join(repository, path), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "base");

  const calls: ProposalInput[] = [];
  const published: { operation: EngineeringOperationSummary; events: readonly EngineeringEventSummary[] }[] = [];
  const outcomes: { role: string; outcome: string }[] = [];
  const lessons: RunLessons[] = [];
  const client: SpecialistClient = {
    needsCheckout: false,
    modelForRole: input.model ?? (({ reassigned }) => (reassigned ? "backup" : "main")),
    hasFallbackModel: () => input.fallback ?? false,
    plan: async () => ({ plan: { specification: "Do it.", requirements: input.requirements }, model: "main", tokens: 10, dollars: 0 }),
    proposePatch: async (proposal) => {
      calls.push(proposal);
      return {
        proposal: await input.answer(proposal),
        model: input.model?.(proposal) ?? "main",
        tokens: 100,
        dollars: input.dollars,
        note: input.note?.(proposal),
      };
    },
  };
  const now = new Date().toISOString();
  const task: LeasedEngineeringTask = {
    tenantId: "tenant",
    taskId: "task-1",
    request: "Change the target project as described.",
    modelTier: "low",
    leaseId: "7b0e0f4e-6a59-4b8f-9b43-0f6f3c1c9a11",
    executionGeneration: 1,
    executionBackend: "local-static",
    operation: {
      id: "task-1", requestSummary: "Change the target project", status: "planning", createdAt: now, updatedAt: now,
      requirements: [], agents: [],
      safety: { status: "not-started", findings: 0 },
      sandbox: { status: "not-started", buildId: null, detectedPort: null },
      evidence: [],
    },
  };
  const location = await new WorkforceExecution({
    controlPlane: { selectSkills: async () => [] },
    workspaces: new WorkspaceManager(join(root, "work"), join(root, "archive")),
    client,
    executor: new LocalProjectExecutor({
      repository, setup: [], verify: input.verify ?? ["true"], environment: process.env, environmentPassthrough: [],
    }),
    target: { repository },
    limits: { maxParallelAgents: 4, backoff: instantRetry },
    isExecutionPermitted: async () => true,
    publish: async (_task, operation, events) => { published.push({ operation, events }); },
    recordSkillOutcome: async ({ agent, outcome }) => { outcomes.push({ role: agent.role, outcome }); },
    learn: async (lesson) => { lessons.push(lesson); },
    ...input.overrides,
  }).run(task);
  return {
    calls, outcomes, lessons, git, repository, location,
    final: published.at(-1)?.operation,
    events: published.flatMap((entry) => entry.events.map((item) => item.type)),
    show: (path: string, branch = "sisyphus/task-1") => git("show", `${branch}:${path}`),
  };
}

test("starts dependent work only after its dependency is merged, and shows it that work", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend", ["REQ-02"]), requirement("REQ-02", "database")],
    answer: (input) => change({ [`${input.requirement.id}.txt`]: "content\n" }),
  });
  assert.deepEqual(result.calls.map((call) => call.requirement.id), ["REQ-02", "REQ-01"]);
  assert.ok(result.calls[1]?.projectContext?.some((file) => file.path === "REQ-02.txt"));
  assert.equal(result.final?.status, "approved");
});

test("runs independent work at the same time", async (context) => {
  let active = 0;
  let peak = 0;
  await harness(context, {
    requirements: ["REQ-01", "REQ-02", "REQ-03"].map((id) => requirement(id, "backend")),
    answer: async (input) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
      active -= 1;
      return change({ [`${input.requirement.id}.txt`]: "content\n" });
    },
  });
  assert.equal(peak, 3);
});

test("delivers one clean branch without touching the operator's working tree", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "qa tester")],
    answer: (input) => input.role === "backend"
      ? change({ "app.txt": "new\n" }, { deletedPaths: ["old.txt"] })
      : review(input, { verdict: "passed", findings: [] }),
    files: { "old.txt": "old\n" },
  });
  assert.equal(result.show("app.txt"), "new");
  assert.equal(result.git("ls-tree", "-r", "--name-only", "sisyphus/task-1"), "README.md\napp.txt");
  assert.equal(result.git("rev-list", "--count", "main..sisyphus/task-1"), "1");
  assert.equal(result.git("status", "--porcelain"), "");
  assert.equal(result.git("branch", "--show-current"), "main");
});

test("redoes a conflicting change on top of the merged work and keeps both sides", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database")],
    files: { "shared.txt": "base\n" },
    answer: (input) => {
      const current = input.projectContext?.find((file) => file.path === "shared.txt")?.content ?? "";
      return change({ "shared.txt": current.replace("base", input.requirement.id).trimEnd() + (current.includes("base") ? "\n" : `\n${input.requirement.id}\n`) });
    },
  });
  assert.equal(result.final?.status, "approved");
  assert.deepEqual(result.show("shared.txt").split("\n").sort(), ["REQ-01", "REQ-02"]);
  assert.match(result.calls.at(-1)?.feedback ?? "", /<<<<<<<[\s\S]*=======/u);
});

test("other agents keep merging while one redoes its conflicting work", async (context) => {
  let othersMovedOn = (): void => undefined;
  const moved = new Promise<void>((resolve) => { othersMovedOn = resolve; });
  const slow = new Promise<never>((_resolve, reject) => {
    context.after(() => clearTimeout(timer));
    const timer = setTimeout(() => reject(new Error("The merge queue was held during the redo.")), 8_000);
  });
  slow.catch(() => undefined);
  const result = await harness(context, {
    requirements: [
      requirement("REQ-01", "backend"),
      requirement("REQ-02", "database"),
      requirement("REQ-03", "devops"),
      requirement("REQ-04", "frontend", ["REQ-03"]),
    ],
    answer: async (input) => {
      const id = input.requirement.id;
      if (id === "REQ-04") othersMovedOn();
      if (id === "REQ-03") {
        // Finishes only after the other two have collided.
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      if (id === "REQ-03" || id === "REQ-04") return change({ [`${id}.txt`]: "x\n" });
      if (input.feedback === undefined) return change({ "shared.txt": `${id}\n` });
      await Promise.race([moved, slow]);
      return change({ "shared.txt": "REQ-01\nREQ-02\n" });
    },
  });
  assert.equal(result.final?.status, "approved");
  assert.equal(result.calls.length, 5);
  assert.equal(result.show("REQ-04.txt"), "x");
});

test("sends a failed check back to the agent whose file it names, then approves the repair", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database")],
    verify: ["grep -q good api.txt || { echo 'api.txt:1 expected good' >&2; exit 1; }"],
    answer: (input) => input.role === "backend"
      ? change({ "api.txt": input.feedback === undefined ? "bad\n" : "good\n" })
      : change({ "schema.txt": "schema\n" }),
  });
  assert.equal(result.final?.status, "approved");
  assert.equal(result.calls.length, 3);
  assert.equal(result.calls[2]?.requirement.id, "REQ-01");
  assert.match(result.calls[2]?.feedback ?? "", /api\.txt:1 expected good/u);
  assert.equal(result.show("api.txt"), "good");
});

test("keeps work that never passes under a name that says so, and blames only the agent the evidence names", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database")],
    verify: ["echo 'api.txt:1 is wrong' >&2; exit 1"],
    answer: (input) => change({ [input.role === "backend" ? "api.txt" : "schema.txt"]: `${input.iteration}\n` }),
  });
  assert.equal(result.final?.status, "blocked");
  assert.equal(result.show("api.txt", "sisyphus/task-1-needs-attention"), "3");
  assert.deepEqual(result.outcomes, [{ role: "backend", outcome: "failed" }]);
});

test("keeps what the other agents finished when one requirement cannot be done", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database"), requirement("REQ-03", "frontend", ["REQ-02"])],
    answer: (input) => {
      if (input.role === "database") throw new Error("cannot do this");
      return change({ [`${input.requirement.id}.txt`]: "done\n" });
    },
  });
  assert.equal(result.final?.status, "blocked");
  assert.equal(result.show("REQ-01.txt", "sisyphus/task-1-needs-attention"), "done");
  assert.deepEqual(result.location, {
    kind: "branch", branch: "sisyphus/task-1-needs-attention", complete: false, leftOut: ["REQ-02", "REQ-03"],
  });
  assert.deepEqual(result.final?.requirements.map(({ status }) => status), ["passed", "failed", "blocked"]);
  assert.deepEqual(result.outcomes.filter((item) => item.outcome === "failed"), [{ role: "database", outcome: "failed" }]);
});

test("delivers the part that passes when one merged piece stays broken", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database"), requirement("REQ-03", "frontend", ["REQ-02"])],
    files: { "index.txt": "start\n" },
    verify: ["if [ -f schema.txt ]; then echo 'schema.txt:1 is wrong' >&2; exit 1; fi", "test -f api.txt"],
    answer: (input) => {
      if (input.role === "backend") return change({ "api.txt": "api\n" });
      if (input.role === "database") return change({ "schema.txt": `${input.iteration}\n` });
      return change({ "page.txt": "page\n" });
    },
  });
  const branch = "sisyphus/task-1-needs-attention";
  assert.equal(result.final?.status, "blocked");
  assert.deepEqual(result.location, { kind: "branch", branch, complete: false, leftOut: ["REQ-02", "REQ-03"] });
  assert.equal(result.git("ls-tree", "-r", "--name-only", branch), "README.md\napi.txt\nindex.txt");
  assert.deepEqual(result.final?.requirements.map(({ status }) => status), ["passed", "failed", "blocked"]);
  assert.deepEqual(result.outcomes, [{ role: "database", outcome: "failed" }]);
});

test("repairs two independent failures in one round, and accepts that a second opinion changes nothing", async (context) => {
  const verify = ["fail=0; for f in api schema; do grep -q good $f.txt || { echo \"$f.txt:1 expected good\" >&2; fail=1; }; done; exit $fail"];
  const requirements = [requirement("REQ-01", "backend"), requirement("REQ-02", "database")];
  const file = (input: ProposalInput): string => input.role === "backend" ? "api.txt" : "schema.txt";
  const both = await harness(context, {
    requirements, verify,
    answer: (input) => change({ [file(input)]: input.feedback === undefined ? "bad\n" : "good\n" }),
  });
  assert.equal(both.final?.status, "approved");
  assert.equal(both.calls.length, 4);
  // The third call must start before the fourth is needed: one failed check, one round of repairs.
  assert.equal(both.events.filter((type) => type === "TEST_FAILED").length, 1);

  const one = await harness(context, {
    requirements,
    verify: ["grep -q good api.txt || { echo 'api.txt:1 api.txt:2 broke schema.txt:1' >&2; exit 1; }"],
    answer: (input) => {
      if (input.feedback === undefined) return change({ [file(input)]: "first\n" });
      if (input.role === "database") throw new UnchangedWorkError("Nothing to change.");
      return change({ "api.txt": "good\n" });
    },
  });
  assert.equal(one.final?.status, "approved");
  assert.equal(one.show("schema.txt"), "first");
  assert.deepEqual(one.outcomes.map(({ outcome }) => outcome), ["passed", "passed"]);
});

test("keeps two additions at the same place without another agent run, but only when checks will judge it", async (context) => {
  const run = (verify: string[]) => harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database")],
    files: { "routes.txt": "home\n" },
    verify,
    answer: (input) => change({
      "routes.txt": input.feedback === undefined ? `home\n${input.role}\n` : "home\nbackend\ndatabase\n",
    }),
  });
  const checked = await run(["true"]);
  assert.equal(checked.final?.status, "approved");
  assert.equal(checked.calls.length, 2);
  assert.deepEqual(checked.show("routes.txt").split("\n").toSorted(), ["backend", "database", "home"]);
  assert.equal((await run([])).calls.length, 3);
});

test("waits out a provider outage without using an attempt or blaming the skill", async (context) => {
  let failures = 3;
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend")],
    answer: () => {
      failures -= 1;
      if (failures >= 0) throw new AgentInfrastructureError({ reason: "rate-limited", message: "429" });
      return change({ "app.txt": "ok\n" });
    },
  });
  assert.equal(result.final?.status, "approved");
  assert.equal(result.final?.agents[0]?.iteration, 1);
  assert.deepEqual(result.outcomes, [{ role: "backend", outcome: "passed" }]);
});

test("tries again after a crash without asking the agent to fix it, and never blames the skill", async (context) => {
  const crash = (times: number) => harness(context, {
    requirements: [requirement("REQ-01", "backend")],
    answer: (input) => {
      if (input.iteration <= times) throw new AgentCrashError("The program stopped with exit code 1: TypeError");
      return change({ "api.txt": "api\n" });
    },
  });
  const once = await crash(1);
  assert.equal(once.final?.status, "approved");
  assert.deepEqual(once.calls.map(({ feedback }) => feedback), [undefined, undefined]);
  const always = await crash(3);
  assert.equal(always.final?.status, "blocked");
  assert.equal(always.calls.length, 3);
  assert.deepEqual(always.outcomes, []);
});

test("blocks without blame when no agent can sign in, and skips the work that needed it", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "database"), requirement("REQ-02", "backend", ["REQ-01"])],
    answer: () => { throw new AgentInfrastructureError({ reason: "authentication", message: "Not logged in" }); },
  });
  assert.equal(result.final?.status, "blocked");
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.final?.requirements.map((item) => item.status), ["blocked", "blocked"]);
  assert.deepEqual(result.outcomes, []);
});

test("an administrator stop ends the run quietly and is never an agent failure", async (context) => {
  let permitted = true;
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database", ["REQ-01"])],
    answer: (input) => { permitted = false; return change({ [`${input.requirement.id}.txt`]: "x\n" }); },
    overrides: { isExecutionPermitted: async () => permitted },
  });
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.outcomes, []);
  assert.ok(!result.events.includes("AGENT_RETRYING"));
  assert.ok(!result.events.includes("WORKFLOW_BLOCKED"));
});

test("gives a reviewer fresh attempts each round, so one bad answer cannot block the project", async (context) => {
  let reviews = 0;
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "qa tester")],
    answer: (input) => {
      if (input.role === "backend") return change({ "app.txt": `version ${input.iteration}\n` });
      reviews += 1;
      if (reviews === 1) return change({ "reviews/r.md": "no verdict" });
      return review(input, reviews < 4 ? finding("REQ-01") : { verdict: "passed", findings: [] });
    },
  });
  assert.equal(result.final?.status, "approved");
  assert.equal(result.show("app.txt"), "version 3");
});

test("does not report a requirement as passed when its review findings were never resolved", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "qa tester")],
    answer: (input) => input.role === "backend"
      ? change({ "app.txt": `version ${input.iteration}\n` })
      : review(input, finding("REQ-01")),
  });
  assert.equal(result.final?.requirements[0]?.status, "failed");
  assert.equal(result.final?.status, "blocked");
  assert.deepEqual(result.location, { kind: "branch", branch: "sisyphus/task-1-needs-attention", complete: false });
  assert.ok(!result.events.includes("PROJECT_APPROVED"));
  assert.ok(!result.outcomes.some((item) => item.role === "backend" && item.outcome === "passed"));
});

test("does not approve a project whose review never happened", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "qa tester")],
    answer: (input) => {
      if (input.role === "backend") return change({ "app.txt": "x\n" });
      throw new AgentCrashError("The program stopped.");
    },
  });
  assert.equal(result.final?.status, "blocked");
  assert.equal(result.location?.complete, false);
  assert.deepEqual(result.final?.requirements.map((item) => item.status), ["passed", "failed"]);
});

test("delivers a reviews folder of the project itself, but no review report", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "qa tester")],
    answer: (input) => input.role === "backend"
      ? change({ "reviews/models.py": "class Review: ...\n" })
      : review(input, { verdict: "passed", findings: [] }),
  });
  assert.equal(result.final?.status, "approved");
  assert.equal(result.git("ls-tree", "-r", "--name-only", "sisyphus/task-1"), "README.md\nreviews/models.py");
});

test("asks the next agent when a failure names nobody and the first one is not the cause", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database", ["REQ-01"])],
    files: { "check.sh": "grep -q good api.txt || { echo 'expected 200' >&2; exit 1; }\n" },
    verify: ["sh check.sh"],
    answer: (input) => {
      if (input.role === "backend") return change({ "api.txt": input.feedback === undefined ? "bad\n" : "good\n" });
      if (input.feedback !== undefined) throw new UnchangedWorkError("My work is not the cause.");
      return change({ "schema.txt": "schema\n" });
    },
  });
  assert.equal(result.final?.status, "approved");
  assert.deepEqual(result.calls.map((call) => call.requirement.id), ["REQ-01", "REQ-02", "REQ-02", "REQ-01"]);
  assert.ok(result.outcomes.every(({ outcome }) => outcome === "passed"));
});

test("keeps a finished correction when another agent cannot finish its own", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "database")],
    files: { "check.sh": "code=0; grep -q good api.txt || { echo 'api.txt is wrong'; code=1; }; grep -q good schema.txt || { echo 'schema.txt is wrong'; code=1; }; exit $code\n" },
    verify: ["sh check.sh"],
    answer: (input) => {
      const file = input.role === "backend" ? "api.txt" : "schema.txt";
      if (input.feedback === undefined && input.iteration === 1) return change({ [file]: "bad\n" });
      if (input.role === "backend") return change({ [file]: "good\n" });
      throw new AgentInfrastructureError({ reason: "authentication", message: "Not logged in" });
    },
  });
  assert.equal(result.final?.status, "blocked");
  assert.equal(result.show("api.txt", "sisyphus/task-1-needs-attention"), "good");
});

test("waits for a control plane that does not answer without using an attempt", async (context) => {
  let calls = 0;
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend")],
    answer: () => change({ "app.txt": "x\n" }),
    overrides: { isExecutionPermitted: async () => { calls += 1; if (calls >= 3 && calls <= 5) throw new Error("fetch failed"); return true; } },
  });
  assert.equal(result.final?.status, "approved");
  assert.deepEqual(result.calls.map(({ iteration }) => iteration), [1]);
});

test("stops an unresolved security finding before anything runs", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "security reviewer")],
    answer: (input) => input.role === "backend"
      ? change({ "app.txt": `version ${input.iteration}\n` })
      : review(input, finding("REQ-01")),
  });
  assert.equal(result.final?.status, "blocked");
  assert.ok(!result.events.includes("LOCAL_EXECUTION_STARTED"));
});

test("moves an agent that repeats a rejected answer to the fallback early", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "qa tester")],
    fallback: true,
    answer: (input) => {
      if (input.role === "backend") return change({ "app.txt": "same\n" });
      return change({ "reviews/r.md": "still no verdict" });
    },
  });
  const reviewer = result.calls.filter((call) => call.role === "qa tester");
  assert.deepEqual(reviewer.map((call) => call.reassigned === true), [false, false, true]);
  assert.match(reviewer[2]?.feedback ?? "", /same change/u);
});

test("stops at the token budget", async (context) => {
  const result = await harness(context, {
    requirements: ["REQ-01", "REQ-02", "REQ-03", "REQ-04"].map((id) => requirement(id, "backend")),
    answer: (input) => change({ [`${input.requirement.id}.txt`]: "x\n" }),
    overrides: { limits: { maxParallelAgents: 1, maxTokensPerTask: 150, backoff: instantRetry } },
  });
  assert.equal(result.calls.length, 2);
  assert.equal(result.final?.status, "blocked");
  assert.equal(result.final?.evidence.at(-1)?.check, "Token budget");
  assert.deepEqual(result.outcomes, []);
  // Both finished pieces were paid for, so both are kept.
  const branch = "sisyphus/task-1-needs-attention";
  assert.deepEqual([result.show("REQ-01.txt", branch), result.show("REQ-02.txt", branch)], ["x", "x"]);
});

test("counts runs without a result towards the token budget", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend")],
    answer: () => { throw withCost(new UnchangedWorkError("Nothing changed."), { tokens: 100 }); },
    overrides: { limits: { maxParallelAgents: 1, maxTokensPerTask: 150, backoff: instantRetry } },
  });
  assert.equal(result.calls.length, 2);
  assert.equal(result.final?.evidence.at(-1)?.check, "Token budget");
});

test("stops at the cost limit, tells each agent what is left, and keeps the paid work", async (context) => {
  const left: (number | undefined)[] = [];
  const result = await harness(context, {
    requirements: ["REQ-01", "REQ-02", "REQ-03"].map((id) => requirement(id, "backend")),
    answer: (input) => { left.push(input.maxDollars); return change({ [`${input.requirement.id}.txt`]: "x\n" }); },
    dollars: 0.5,
    overrides: { limits: { maxParallelAgents: 1, maxDollarsPerTask: 1, backoff: instantRetry } },
  });
  assert.deepEqual(left, [1, 0.5]);
  assert.equal(result.final?.evidence.at(-1)?.check, "Cost budget");
  assert.equal(result.show("REQ-02.txt", "sisyphus/task-1-needs-attention"), "x");
});

test("does not go on under a cost limit when an agent hides its cost", async (context) => {
  const result = await harness(context, {
    requirements: ["REQ-01", "REQ-02"].map((id) => requirement(id, "backend")),
    answer: (input) => change({ [`${input.requirement.id}.txt`]: "x\n" }),
    overrides: { limits: { maxParallelAgents: 1, maxDollarsPerTask: 1, backoff: instantRetry } },
  });
  assert.equal(result.calls.length, 1);
  assert.match(result.final?.evidence.at(-1)?.detail ?? "", /did not say what its work cost/u);
});

test("passes the difficulty on and says when the work moves to a stronger model", async (context) => {
  const seen: unknown[] = [];
  const result = await harness(context, {
    requirements: [{ ...requirement("REQ-01", "backend"), difficulty: "easy" }],
    model: ({ iteration = 1 }) => (iteration > 1 ? "large" : "small"),
    answer: (input) => {
      seen.push(input.difficulty);
      if (input.iteration === 1) throw new Error("Not good enough.");
      return change({ "app.txt": "x\n" });
    },
  });
  assert.deepEqual(seen, ["easy", "easy"]);
  assert.equal(result.events.filter((type) => type === "AGENT_REASSIGNED").length, 1);
  assert.equal(result.final?.status, "approved");
});

test("learns which tries failed and which one passed, and keeps the note of the one that passed", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend"), requirement("REQ-02", "qa tester")],
    model: ({ iteration = 1, writtenBy }) => writtenBy === undefined ? `agent:${iteration}` : "reviewer",
    note: ({ iteration }) => `Seen on try ${iteration}`,
    answer: (input) => {
      if (input.role === "qa tester") {
        return review(input, input.projectContext?.some(({ content }) => content === "good\n") ? { verdict: "passed", findings: [] } : finding("REQ-01"));
      }
      if (input.iteration === 1) throw new Error("No usable answer.");
      return change({ "app.txt": input.iteration === 2 ? "bad\n" : "good\n" });
    },
  });
  assert.equal(result.final?.status, "approved");
  const [lesson] = result.lessons;
  assert.deepEqual(lesson?.attempts.map(({ model, kind, outcome }) => [model, kind, outcome]), [
    ["agent:1", "backend", "failed"], ["agent:2", "backend", "failed"], ["agent:3", "backend", "passed"],
  ]);
  assert.deepEqual(lesson?.notes, ["Seen on try 3"]);
  assert.match(lesson?.problems[0] ?? "", /Review verification: Works: app\.txt:1 is wrong/u);
  // The reviewer can tell who wrote the code it judges.
  assert.deepEqual(result.calls.find(({ role }) => role === "qa tester")?.writtenBy, ["agent:2"]);
});

test("learns nothing about agents from a result that nobody checked", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend")],
    verify: [],
    answer: () => change({ "app.txt": "x\n" }),
  });
  assert.equal(result.final?.status, "approved");
  assert.deepEqual(result.lessons.map(({ attempts }) => attempts), [[]]);
});

test("blocks a credential an agent wrote and never delivers it", async (context) => {
  const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend")],
    answer: () => change({ "app.txt": `key = ${key}\n${Math.random()}` }),
  });
  assert.equal(result.final?.status, "blocked");
  assert.equal(result.calls.length, 3);
  assert.equal(result.git("branch", "--list", "sisyphus/*"), "");
});

test("says so when nothing was tested", async (context) => {
  const result = await harness(context, {
    requirements: [requirement("REQ-01", "backend")],
    verify: [],
    answer: () => change({ "app.txt": "x\n" }),
  });
  assert.ok(result.final?.evidence.some((item) => item.check === "verification" && item.outcome === "blocked"));
  assert.equal(await readFile(join(result.repository, "README.md"), "utf8"), "target\n");
});
