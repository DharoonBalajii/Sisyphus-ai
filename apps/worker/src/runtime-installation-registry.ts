import {
  AdapterVersionSchema,
  RuntimeCapabilitySnapshotSchema,
  RuntimeInstallationIdentitySchema,
  type AdapterVersion,
  type AgentRuntime,
  type RuntimeCapabilitySnapshot,
  type RuntimeInstallationIdentity,
} from "@sisyphus/domain";
import { z } from "zod";

const RegisteredRuntimeInstallationSchema = z
  .object({
    installationIdentity: RuntimeInstallationIdentitySchema,
    adapterVersion: AdapterVersionSchema,
    capabilities: RuntimeCapabilitySnapshotSchema,
  })
  .strict();

export type RegisteredRuntimeInstallation = z.infer<
  typeof RegisteredRuntimeInstallationSchema
>;

export interface RuntimeInstallationLookup {
  readonly runtime: AgentRuntime;
  readonly runtimeVersion: string;
  readonly adapterVersion: AdapterVersion;
  readonly installationIdentity: RuntimeInstallationIdentity;
}

export interface RuntimeInstallationRegistry {
  capabilitiesFor(
    identity: RuntimeInstallationLookup,
  ): RuntimeCapabilitySnapshot | undefined;
  /** Looks again for installed runtimes after a lookup found nothing. */
  refresh?(): Promise<void>;
}

function installationKey(identity: RuntimeInstallationLookup): string {
  return JSON.stringify([
    identity.installationIdentity.adapterInstallationId,
    identity.installationIdentity.profile,
    identity.runtime,
    identity.runtimeVersion,
    identity.adapterVersion,
  ]);
}

export class StaticRuntimeInstallationRegistry implements RuntimeInstallationRegistry {
  readonly #installations = new Map<string, RuntimeCapabilitySnapshot>();

  constructor(input: readonly RegisteredRuntimeInstallation[]) {
    for (const candidate of input) {
      const installation = RegisteredRuntimeInstallationSchema.parse(candidate);
      const key = installationKey({
        installationIdentity: installation.installationIdentity,
        runtime: installation.capabilities.runtime,
        runtimeVersion: installation.capabilities.runtimeVersion,
        adapterVersion: installation.adapterVersion,
      });
      if (this.#installations.has(key)) {
        throw new Error("Cannot register a duplicate runtime installation.");
      }
      this.#installations.set(key, installation.capabilities);
    }
  }

  capabilitiesFor(
    identity: RuntimeInstallationLookup,
  ): RuntimeCapabilitySnapshot | undefined {
    return this.#installations.get(installationKey(identity));
  }
}

const MINIMUM_PROBE_INTERVAL_MILLISECONDS = 30_000;

interface ProbedRuntimeInstallationRegistryInput {
  readonly probe: () => Promise<RegisteredRuntimeInstallation>;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Registers the runtime version found on this device. The runtime can be installed or upgraded
 * while the worker runs, so an unknown version triggers a new probe. The version an event claims
 * is never registered on its own word.
 */
export class ProbedRuntimeInstallationRegistry implements RuntimeInstallationRegistry {
  readonly #probe: () => Promise<RegisteredRuntimeInstallation>;
  readonly #onError: (error: unknown) => void;
  readonly #now: () => number;
  #current = new StaticRuntimeInstallationRegistry([]);
  #active: Promise<void> | undefined;
  #nextProbeAt = Number.NEGATIVE_INFINITY;

  constructor(input: ProbedRuntimeInstallationRegistryInput) {
    this.#probe = input.probe;
    this.#onError = input.onError ?? (() => undefined);
    this.#now = input.now ?? (() => performance.now());
  }

  capabilitiesFor(
    identity: RuntimeInstallationLookup,
  ): RuntimeCapabilitySnapshot | undefined {
    return this.#current.capabilitiesFor(identity);
  }

  async probe(): Promise<void> {
    this.#current = new StaticRuntimeInstallationRegistry([await this.#probe()]);
  }

  refresh(): Promise<void> {
    if (this.#active !== undefined) return this.#active;
    if (this.#now() < this.#nextProbeAt) return Promise.resolve();
    this.#nextProbeAt = this.#now() + MINIMUM_PROBE_INTERVAL_MILLISECONDS;
    this.#active = this.probe()
      .catch((error: unknown) => this.#onError(error))
      .finally(() => {
        this.#active = undefined;
      });
    return this.#active;
  }
}
