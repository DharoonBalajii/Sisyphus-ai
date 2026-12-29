import assert from "node:assert/strict";
import test from "node:test";
import { commitMessage, oneLine, resultTitle } from "./result-text.js";

test("cuts a long text after a whole word", () => {
  assert.equal(oneLine("one\n two", 20), "one two");
  assert.equal(oneLine("Make the start of the program faster, please", 38), "Make the start of the program faster…");
  assert.equal(oneLine("12345 789", 6), "12345…");
  assert.equal(oneLine("x".repeat(20), 10), `${"x".repeat(9)}…`);
});

test("writes a commit message with a short title and the packages below it", () => {
  const requirements = [{ id: "REQ-01", title: "Write the parser" }, { id: "REQ-02", title: "Test the parser" }] as unknown as Parameters<typeof commitMessage>[0]["requirements"];
  const requestSummary = "Write parseCsv(text) in src/csv.js. It returns an array of rows, and each row is an array of strings.";
  assert.equal(
    commitMessage({ requestSummary, requirements }, ["REQ-02"]),
    "Write parseCsv(text) in src/csv.js\n\n- Write the parser\n\nNot included, because it did not pass:\n- Test the parser",
  );
  assert.equal(commitMessage({ requestSummary, requirements: requirements.slice(0, 1) }, []), "Write the parser");
  assert.equal(resultTitle("The start of the program takes much too long when there are many files in the folder", []), "The start of the program takes much too long when there are many files…");
});
