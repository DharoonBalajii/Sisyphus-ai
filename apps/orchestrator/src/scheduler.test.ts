import assert from "node:assert/strict";
import test from "node:test";
import { runDependencyGraph, SerialQueue } from "./scheduler.js";

const pause = (milliseconds: number): Promise<void> => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

test("starts a node when its own dependencies finish, not when the whole wave does", async () => {
  const log: string[] = [];
  await runDependencyGraph({
    nodes: [
      { id: "slow", dependsOn: [] },
      { id: "fast", dependsOn: [] },
      { id: "after-fast", dependsOn: ["fast"] },
    ],
    concurrency: 3,
    run: async (id) => {
      await pause(id === "slow" ? 80 : 5);
      log.push(id);
    },
  });
  assert.deepEqual(log, ["fast", "after-fast", "slow"]);
});

test("gives a scarce slot to the longest chain and never exceeds the limit", async () => {
  const started: string[] = [];
  let active = 0;
  let peak = 0;
  await runDependencyGraph({
    nodes: [
      { id: "leaf", dependsOn: [] },
      { id: "root", dependsOn: [] },
      { id: "middle", dependsOn: ["root"] },
      { id: "end", dependsOn: ["middle"] },
    ],
    concurrency: 1,
    run: async (id) => {
      started.push(id);
      active += 1;
      peak = Math.max(peak, active);
      await pause(1);
      active -= 1;
    },
  });
  assert.equal(started[0], "root");
  assert.equal(peak, 1);
});

test("a failure skips only the work that needed it", async () => {
  const outcomes = await runDependencyGraph({
    nodes: [
      { id: "bad", dependsOn: [] },
      { id: "needs-bad", dependsOn: ["bad"] },
      { id: "needs-needs-bad", dependsOn: ["needs-bad"] },
      { id: "independent", dependsOn: [] },
    ],
    concurrency: 2,
    run: async (id) => {
      if (id === "bad") throw new Error("no");
      return id;
    },
  });
  assert.deepEqual([...outcomes].map(([id, outcome]) => `${id}:${outcome.kind}`).sort(), [
    "bad:failed", "independent:completed", "needs-bad:skipped", "needs-needs-bad:skipped",
  ]);
});

test("rejects unknown dependencies and cycles instead of waiting forever", async () => {
  const run = async (): Promise<void> => undefined;
  await assert.rejects(runDependencyGraph({ nodes: [{ id: "a", dependsOn: ["x"] }], concurrency: 1, run }), /unknown node/u);
  await assert.rejects(
    runDependencyGraph({ nodes: [{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }], concurrency: 1, run }),
    /cycle/u,
  );
});

test("the serial queue keeps order and survives a failed job", async () => {
  const queue = new SerialQueue();
  const log: number[] = [];
  const failed = queue.run(async () => { await pause(10); throw new Error("no"); });
  const next = queue.run(async () => { log.push(2); });
  await assert.rejects(failed);
  await next;
  assert.deepEqual(log, [2]);
});
