import { describe, expect, it, vi } from "vitest";
import {
  createAdapterVersion,
  createRuntimeInstallationIdentity,
  type RuntimeCapabilitySnapshot,
} from "@sisyphus/domain";

import {
  ProbedRuntimeInstallationRegistry,
  StaticRuntimeInstallationRegistry,
} from "./runtime-installation-registry.js";

const capabilities: RuntimeCapabilitySnapshot = {
  runtime: "codex",
  runtimeVersion: "0.99.0",
  promptInterception: { kind: "supported" },
  skillSelectionControl: { kind: "supported" },
  rootStopContinuation: { kind: "supported" },
  subagentStopContinuation: { kind: "supported" },
  toolPrevention: { kind: "supported" },
  toolObservation: { kind: "supported" },
  stableTokenUsage: { kind: "unsupported", reason: "not reported" },
  localEvidenceAccess: { kind: "supported" },
};

function installation() {
  return {
    installationIdentity: createRuntimeInstallationIdentity({
      adapterInstallationId: "codex-installation-1",
      profile: "local",
    }),
    adapterVersion: createAdapterVersion("0.1.0"),
    capabilities,
  };
}

describe("StaticRuntimeInstallationRegistry", () => {
  it("resolves only an exact runtime, runtime version, and adapter version", () => {
    const registry = new StaticRuntimeInstallationRegistry([installation()]);

    expect(
      registry.capabilitiesFor({
        runtime: "codex",
        runtimeVersion: "0.99.0",
        adapterVersion: createAdapterVersion("0.1.0"),
        installationIdentity: createRuntimeInstallationIdentity({
          adapterInstallationId: "codex-installation-1",
          profile: "local",
        }),
      }),
    ).toMatchObject({ runtime: "codex", runtimeVersion: "0.99.0" });
    expect(
      registry.capabilitiesFor({
        runtime: "codex",
        runtimeVersion: "upgraded-forged-version",
        adapterVersion: createAdapterVersion("0.1.0"),
        installationIdentity: createRuntimeInstallationIdentity({
          adapterInstallationId: "codex-installation-1",
          profile: "local",
        }),
      }),
    ).toBeUndefined();
    expect(
      registry.capabilitiesFor({
        runtime: "codex",
        runtimeVersion: "0.99.0",
        adapterVersion: createAdapterVersion("forged-adapter"),
        installationIdentity: createRuntimeInstallationIdentity({
          adapterInstallationId: "codex-installation-1",
          profile: "local",
        }),
      }),
    ).toBeUndefined();
    expect(
      registry.capabilitiesFor({
        runtime: "codex",
        runtimeVersion: "0.99.0",
        adapterVersion: createAdapterVersion("0.1.0"),
        installationIdentity: createRuntimeInstallationIdentity({
          adapterInstallationId: "codex-installation-1",
          profile: "cloud-agent",
        }),
      }),
    ).toBeUndefined();
    expect(
      registry.capabilitiesFor({
        runtime: "codex",
        runtimeVersion: "0.99.0",
        adapterVersion: createAdapterVersion("0.1.0"),
        installationIdentity: createRuntimeInstallationIdentity({
          adapterInstallationId: "different-installation",
          profile: "local",
        }),
      }),
    ).toBeUndefined();
  });

  it("rejects duplicate installation identities", () => {
    const candidate = installation();
    expect(
      () => new StaticRuntimeInstallationRegistry([candidate, candidate]),
    ).toThrow("duplicate runtime installation");
  });
});

describe("ProbedRuntimeInstallationRegistry", () => {
  it("limits how often unknown versions start a new probe", async () => {
    let now = 0;
    const probe = vi.fn(async () => installation());
    const registry = new ProbedRuntimeInstallationRegistry({ probe, now: () => now });

    await Promise.all([registry.refresh(), registry.refresh()]);
    await registry.refresh();
    expect(probe).toHaveBeenCalledTimes(1);
    now = 30_000;
    await registry.refresh();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("keeps the last known runtime when a new probe fails", async () => {
    const onError = vi.fn();
    const probe = vi.fn(async () => installation());
    const registry = new ProbedRuntimeInstallationRegistry({ probe, onError });
    await registry.probe();
    probe.mockRejectedValueOnce(new Error("codex is being replaced"));
    await registry.refresh();

    expect(onError).toHaveBeenCalledOnce();
    expect(
      registry.capabilitiesFor({
        runtime: "codex",
        runtimeVersion: "0.99.0",
        adapterVersion: installation().adapterVersion,
        installationIdentity: installation().installationIdentity,
      }),
    ).toBeDefined();
  });
});
