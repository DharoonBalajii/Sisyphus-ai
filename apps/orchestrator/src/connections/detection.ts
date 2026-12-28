import { agentEnvironment, findExecutable, runProcess } from "./process-runner.js";
import type { AgentConnection } from "./definitions.js";

export interface ConnectionStatus {
  readonly connection: AgentConnection;
  readonly executable: string | undefined;
  readonly version: string | undefined;
}

/** Looks for each CLI on this machine. It asks only for a version, so it is free and needs no sign-in. */
export async function detectConnections(
  connections: readonly AgentConnection[],
  environment: NodeJS.ProcessEnv,
): Promise<readonly ConnectionStatus[]> {
  const safeEnvironment = agentEnvironment(environment);
  return Promise.all(connections.map(async (connection) => {
    const executable = await findExecutable(connection.command, safeEnvironment);
    if (executable === undefined) return { connection, executable, version: undefined };
    return { connection, executable, version: await readVersion(executable, safeEnvironment) };
  }));
}

export async function readVersion(executable: string, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const result = await runProcess({
    executable,
    arguments: ["--version"],
    cwd: process.cwd(),
    environment,
    timeoutMs: 15_000,
    stallTimeoutMs: 0,
  }).catch(() => undefined);
  return result?.exitCode === 0 ? /\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/u.exec(result.stdout)?.[0] : undefined;
}
