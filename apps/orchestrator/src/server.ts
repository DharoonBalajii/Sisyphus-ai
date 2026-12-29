import { parseOrchestratorConfiguration } from "./config.js";
import { abortableDelay } from "./failures.js";
import { SystemIsolation } from "./isolation.js";
import { EngineeringOrchestrator } from "./orchestrator.js";

const configuration = parseOrchestratorConfiguration(process.env);
const orchestrator = new EngineeringOrchestrator(
  configuration,
  configuration.isolation === "system" ? await SystemIsolation.open() : undefined,
);

const idle = new AbortController();
const running = new AbortController();

/** The first signal finishes current tasks and takes no new ones. A second one stops the agents too. */
function stop(): void {
  if (idle.signal.aborted) {
    running.abort(new Error("The orchestrator was asked to stop now."));
    return;
  }
  idle.abort(new Error("The orchestrator is stopping."));
  process.stderr.write("Sisyphus is finishing the current work. Send the signal again to stop now.\n");
}

async function loop(): Promise<void> {
  while (!idle.signal.aborted) {
    let worked = false;
    try {
      worked = await orchestrator.runOnce(running.signal);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Unknown orchestrator failure.";
      process.stderr.write(`Sisyphus engineering orchestrator: ${message}\n`);
    }
    if (!worked) await abortableDelay(configuration.pollMilliseconds, idle.signal).catch(() => undefined);
  }
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await Promise.all(Array.from({ length: configuration.maxParallelTasks }, () => loop()));
