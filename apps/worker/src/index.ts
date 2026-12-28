import { once } from "node:events";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createWorkerApplication } from "./application.js";
import { loadWorkerConfiguration } from "./config.js";
import { EnvironmentDeviceKeyProvider } from "./device-key.js";

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : "unknown worker error";
}

const bootstrapSecretNames = [
  "SISYPHUS_DEVICE_TOKEN",
  "SISYPHUS_DESKTOP_TOKEN",
  "SISYPHUS_EVIDENCE_KEY",
  "SISYPHUS_HOOK_TOKEN",
  "SISYPHUS_MCP_TOKEN",
] as const;

function scrubProcessBootstrapSecrets(
  environment: Readonly<Record<string, string | undefined>>,
): void {
  if (environment !== process.env) return;
  for (const name of bootstrapSecretNames) delete process.env[name];
}

export async function main(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  const configuration = await loadWorkerConfiguration({ environment });
  const evidenceKey = await new EnvironmentDeviceKeyProvider({ environment }).load();
  scrubProcessBootstrapSecrets(environment);
  const application = await createWorkerApplication({
    configuration,
    evidenceKey,
    onError: (error) => console.error(`Sisyphus supervision error: ${errorSummary(error)}`),
  });
  const preparation = await application.prepare();
  if (preparation.kind === "restored") {
    const bundle =
      preparation.expiredAt === undefined
        ? "the verified stored bundle"
        : `only the restrictions of the stored bundle, which expired at ${preparation.expiredAt}`;
    console.error(
      `Sisyphus policy refresh deferred; using ${bundle}: ${preparation.reason}`,
    );
  }
  application.server.listen(configuration.port, configuration.host);
  await once(application.server, "listening");
  console.error(
    `Sisyphus worker listening on http://${configuration.host}:${configuration.port}`,
  );

  let synchronizationActive = false;
  const synchronize = async (): Promise<void> => {
    if (synchronizationActive) return;
    synchronizationActive = true;
    try {
      await application.synchronize();
    } catch (error: unknown) {
      console.error(`Sisyphus synchronization deferred: ${errorSummary(error)}`);
    } finally {
      synchronizationActive = false;
    }
  };
  void synchronize();
  const interval = setInterval(() => void synchronize(), 2_000);
  interval.unref();

  const applyRetention = async (): Promise<void> => {
    try {
      const { bytesOverLimit } = await application.applyRetention();
      if (bytesOverLimit === 0) return;
      console.error(
        `Sisyphus evidence exceeds its size limit by ${bytesOverLimit} bytes; the rest waits for an upload or belongs to a quarantined skill.`,
      );
    } catch (error: unknown) {
      console.error(`Sisyphus retention deferred: ${errorSummary(error)}`);
    }
  };
  void applyRetention();
  const retentionInterval = setInterval(() => void applyRetention(), 60 * 60 * 1_000);
  retentionInterval.unref();

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    clearInterval(interval);
    clearInterval(retentionInterval);
    try {
      await application.close();
    } catch (error: unknown) {
      process.exitCode = 1;
      console.error(`Sisyphus shutdown error: ${errorSummary(error)}`);
    }
  };
  // One Ctrl+C can arrive twice, from the terminal and from pnpm. The second must not cut the shutdown short.
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const invokedPath = process.argv[1];
// Node resolves links for a module's own URL but not for the path it was started with.
if (invokedPath !== undefined && realpathSync(invokedPath) === realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}

export * from "./application.js";
export * from "./config.js";
export * from "./evaluators.js";
export * from "./hosted-judge.js";
export * from "./policy.js";
export * from "./supervisor.js";
