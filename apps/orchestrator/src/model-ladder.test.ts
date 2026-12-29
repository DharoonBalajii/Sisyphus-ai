import assert from "node:assert/strict";
import test from "node:test";
import { modelOnLadder } from "./model-ladder.js";

const models = ["small", "medium", "large"];

test("starts easy work with the cheapest model and hard work with the strongest", () => {
  assert.equal(modelOnLadder(models, { difficulty: "easy" }), "small");
  assert.equal(modelOnLadder(models, {}), "medium");
  assert.equal(modelOnLadder(models, { difficulty: "hard" }), "large");
  // With two models, normal work tries the cheap one first.
  assert.equal(modelOnLadder(["small", "large"], { difficulty: "normal" }), "small");
});

test("moves one step up after each failed attempt and stays at the top", () => {
  assert.deepEqual([1, 2, 3, 4].map((iteration) => modelOnLadder(models, { difficulty: "easy", iteration })), ["small", "medium", "large", "large"]);
});

test("one model is always used, and none leaves the choice to the agent", () => {
  assert.equal(modelOnLadder(["only"], { difficulty: "easy", iteration: 3 }), "only");
  assert.equal(modelOnLadder([], { difficulty: "hard" }), undefined);
});
