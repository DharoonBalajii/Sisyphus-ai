import { readFileSync } from "node:fs";

export function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8"));
}

interface EventReceiver {
  observe(input: unknown): unknown;
}

/** Feeds the events that OpenCode sends for the final message, up to but without session.idle. */
export function finishAssistantMessage(adapter: EventReceiver): void {
  adapter.observe(loadFixture("text-complete.json"));
  adapter.observe(loadFixture("message-updated.json"));
}
