import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutionResult } from "./execution.js";
import { attributeExecutionFailure, attributeExecutionFailures, failureTrace, penaltyConfidence } from "./failure-attribution.js";

const failed = (stderr: string): ExecutionResult => ({
  version: 1, passed: false, detectedPort: null,
  checks: [{ name: "tests", status: "failed", exitCode: 1, durationMs: 1, stdout: "", stderr }],
});
const suspects = [
  { agentId: "a", requirementId: "REQ-01", filesChanged: ["src/api/orders.ts", "src/index.ts"] },
  { agentId: "b", requirementId: "REQ-02", filesChanged: ["src/ui/cart.tsx"] },
];

test("points at the agent whose file the output names", () => {
  const attribution = attributeExecutionFailure(failed("at total (/tmp/x/src/ui/cart.tsx:12:3)"), suspects);
  assert.equal(attribution?.agentId, "b");
  assert.ok((attribution?.confidence ?? 0) >= penaltyConfidence);
});

test("never blames anyone without evidence", () => {
  for (const output of ["Segmentation fault", "error in index.ts", "mycart.tsx.snap is old"]) {
    assert.ok((attributeExecutionFailure(failed(output), suspects)?.confidence ?? 1) < penaltyConfidence, output);
  }
  assert.equal(attributeExecutionFailure(failed("x"), []), undefined);
});

test("splits its confidence when two agents are named", () => {
  const attribution = attributeExecutionFailure(failed("src/api/orders.ts and src/ui/cart.tsx disagree"), suspects);
  assert.ok((attribution?.confidence ?? 0) > 0.7 && (attribution?.confidence ?? 1) < 0.8);
});

test("asks everyone the output names in full, and ignores files whose tests passed", () => {
  const ids = (output: string) => attributeExecutionFailures(failed(output), suspects).map(({ agentId }) => agentId);
  assert.deepEqual(ids("src/ui/cart.tsx:1 src/ui/cart.tsx:2\nsrc/api/orders.ts:3"), ["b", "a"].toSorted());
  assert.deepEqual(ids(" \u001b[32m✓\u001b[39m src/api/orders.ts (3 tests)\nFAIL src/ui/cart.tsx"), ["b"]);
  assert.deepEqual(ids("src/ui/cart.tsx:1 broke orders.ts"), ["b"]);
});

test("keeps the end of a long log, where the error is", () => {
  assert.match(failureTrace(failed(`${"noise\n".repeat(5_000)}the real error`)), /the real error/u);
});

test("does not blame the author of a file that only the check command names", () => {
  for (const output of ["$ sh src/ui/cart.tsx", "> app@1.0.0 test\n> vitest run src/ui/cart.tsx"]) {
    assert.ok((attributeExecutionFailure(failed(`${output}\nexpected 200`), suspects)?.confidence ?? 1) < penaltyConfidence, output);
  }
});
