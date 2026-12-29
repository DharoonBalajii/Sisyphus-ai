import type { Difficulty } from "./specialist-client.js";

/**
 * Picks a model from a list that goes from the cheapest to the strongest. Easy work starts at
 * the bottom, hard work at the top, and every attempt that failed moves one step up.
 */
export function modelOnLadder(
  models: readonly string[],
  work: { readonly difficulty?: Difficulty | undefined; readonly iteration?: number | undefined },
): string | undefined {
  const last = models.length - 1;
  const start = work.difficulty === "easy" ? 0 : work.difficulty === "hard" ? last : Math.floor(last / 2);
  return models[Math.min(last, start + (work.iteration ?? 1) - 1)];
}
