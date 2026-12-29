import assert from "node:assert/strict";
import test from "node:test";
import {
  assignmentPhase,
  isReviewRole,
  validateDependencies,
  validateProposalPolicy,
  validateWorkforceShape,
} from "./workforce-policy.js";

test("classifies advisory roles as review work without demoting database architecture", () => {
  assert.equal(isReviewRole("system architect"), true);
  assert.equal(isReviewRole("accessibility reviewer"), true);
  assert.equal(isReviewRole("ui ux designer"), true);
  assert.equal(isReviewRole("ui engineer"), false);
  assert.equal(isReviewRole("database architect"), false);
  assert.equal(assignmentPhase("performance reviewer"), "review");
  assert.equal(assignmentPhase("authentication engineer"), "build");
});

test("whoever writes tests, documents or faster code may change files, and whoever judges may not", () => {
  for (const role of ["test engineer", "documentation writer", "performance engineer", "security engineer", "technical writer"]) {
    assert.equal(assignmentPhase(role), "build", role);
  }
  for (const role of ["qa tester", "qa engineer", "test engineer reviewer", "security reviewer", "security", "code quality engineer"]) {
    assert.equal(assignmentPhase(role), "review", role);
  }
});

test("allows a concurrent specialist workforce with distinct implementation domains", () => {
  assert.doesNotThrow(() =>
    validateWorkforceShape([
      { specialistRole: "frontend engineer" },
      { specialistRole: "authentication engineer" },
      { specialistRole: "backend api engineer" },
      { specialistRole: "database architect" },
      { specialistRole: "security reviewer" },
      { specialistRole: "qa tester" },
    ]),
  );
  assert.throws(() =>
    validateWorkforceShape([
      { specialistRole: "frontend engineer" },
      { specialistRole: "ui engineer" },
    ]),
  );
});

test("keeps authentication proposals in their isolated path ownership", () => {
  const allowed = validateProposalPolicy({
    role: "authentication engineer",
    proposal: {
      safeActivity: "editing-files",
      safeActivityDetail: "editing auth/session.ts",
      summary: "Implemented the isolated authentication requirement.",
      files: [{ path: "auth/session.ts", content: "export const session = true;" }],
    },
    productContract: undefined,
  });
  const blocked = validateProposalPolicy({
    role: "authentication engineer",
    proposal: {
      safeActivity: "editing-files",
      safeActivityDetail: "editing index.html",
      summary: "Attempted to edit the frontend.",
      files: [{ path: "index.html", content: "<!doctype html>" }],
    },
    productContract: undefined,
  });

  assert.deepEqual(allowed, []);
  assert.equal(blocked.length, 1);
});

test("matches whole words, so a builder is never mistaken for a UI or test role", () => {
  assert.equal(isReviewRole("testimonials developer"), false);
  assert.equal(isReviewRole("latest news engineer"), false);
  const write = (role: string, path: string) => validateProposalPolicy({
    role,
    proposal: { safeActivity: "editing-files", safeActivityDetail: "x", summary: "x", files: [{ path, content: "x" }] },
    productContract: undefined,
  });
  assert.deepEqual(write("full-stack builder", "api/orders.ts"), []);
  assert.deepEqual(write("build engineer", "api/orders.ts"), []);
  assert.deepEqual(write("backend authentication engineer", "auth/session.ts"), []);
  assert.equal(write("front-end engineer", "api/orders.ts").length, 1);
});

test("applies ownership rules to deleted files too", () => {
  const errors = validateProposalPolicy({
    role: "backend engineer",
    proposal: {
      safeActivity: "editing-files", safeActivityDetail: "x", summary: "x",
      files: [{ path: "api/a.ts", content: "x" }], deletedPaths: ["index.html"],
    },
    productContract: undefined,
  });
  assert.equal(errors.length, 1);
});

test("rejects dependencies that could never finish", () => {
  const plan = (...items: [string, string, string[]][]) => () =>
    validateDependencies(items.map(([id, specialistRole, dependsOn]) => ({ id, specialistRole, dependsOn })));
  assert.doesNotThrow(plan(["REQ-01", "database", []], ["REQ-02", "backend", ["REQ-01"]]));
  assert.throws(plan(["REQ-01", "backend", ["REQ-02"]], ["REQ-02", "database", ["REQ-01"]]), /cycle/u);
  assert.throws(plan(["REQ-01", "backend", ["REQ-09"]]), /not another requirement/u);
  assert.throws(plan(["REQ-01", "backend", ["REQ-02"]], ["REQ-02", "qa tester", []]), /review requirement/u);
  assert.throws(plan(["REQ-01", "backend", []], ["REQ-01", "database", []]), /twice/u);
});

test("no agent may change the settings of an agent tool, even with a file the proposal leaves out", () => {
  const proposal = { safeActivity: "editing-files", safeActivityDetail: "x", summary: "x", files: [{ path: "a.txt", content: "" }] } as const;
  const check = (path: string): readonly string[] =>
    validateProposalPolicy({ role: "backend", proposal: { ...proposal, files: [...proposal.files] }, productContract: undefined, project: "existing", changedPaths: [path] });
  for (const path of [".claude/settings.json", "web/.claude/settings.local.json", ".mcp.json", ".codex/config.toml", "opencode.json", ".gemini/settings.json"]) {
    assert.match(check(path).join(" "), /Only the operator may change it/u, path);
  }
  for (const path of [".claude/skills/x/SKILL.md", ".cursor/rules/style.mdc", "src/opencode.json.ts", "CLAUDE.md"]) assert.deepEqual(check(path), [], path);
});
