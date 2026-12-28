import { describe, expect, it } from "vitest";

import { nextWorkerRestart } from "./worker-restart.js";

describe("managed worker restarts", () => {
  it("backs off and gives up on a worker that never stays up", () => {
    const attempts = [0, 1, 2, 3].map((previousAttempts) =>
      nextWorkerRestart({ previousAttempts, healthyMilliseconds: 0 }),
    );
    expect(attempts).toEqual([
      { attempt: 1, delayMilliseconds: 500 },
      { attempt: 2, delayMilliseconds: 1_000 },
      { attempt: 3, delayMilliseconds: 2_000 },
      undefined,
    ]);
  });

  it("restarts again after a stable run, however many restarts came before", () => {
    expect(nextWorkerRestart({ previousAttempts: 3, healthyMilliseconds: 60_000 })).toEqual({
      attempt: 1,
      delayMilliseconds: 500,
    });
  });
});
