import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { createCodexAdapter, runCodexHook } from "@sisyphus/adapter-codex";
import {
  SignedPolicyBundlePayloadSchema,
  createRuntimeInstallationIdentity,
} from "@sisyphus/domain";
import { afterEach, describe, expect, it } from "vitest";

import { createWorkerApplication, type WorkerApplication } from "./application.js";
import { loadWorkerConfiguration } from "./config.js";
import { LocalJournal } from "./journal.js";
import { canonicalJson, defaultEvaluationConstraint } from "./policy.js";

const hookToken = "hook_token_0123456789abcdefghijklmnopqrstuvwxyz";
const mcpToken = "mcp_token_0123456789abcdefghijklmnopqrstuvwxyz0";

const installationIdentity = createRuntimeInstallationIdentity({
  adapterInstallationId: "hook-scenarios-installation",
  profile: "local",
});

const commonFields = {
  session_id: "session-1",
  transcript_path: null,
  cwd: "/workspace/project",
  model: "codex-model",
  permission_mode: "default",
  turn_id: "turn-1",
};

function stop(message: string | null, continued: boolean) {
  return {
    ...commonFields,
    hook_event_name: "Stop",
    stop_hook_active: continued,
    last_assistant_message: message,
  };
}

function prompt(text: string) {
  return { ...commonFields, hook_event_name: "UserPromptSubmit", prompt: text };
}

function shellCommand(command: string) {
  return {
    ...commonFields,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_use_id: "tool-1",
    tool_input: { command },
  };
}

function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing port.");
  return address.port;
}

describe("Codex hooks against the composed worker", () => {
  const applications: WorkerApplication[] = [];

  afterEach(async () => {
    await Promise.all(applications.splice(0).map((application) => application.close()));
  });

  async function worker(
    policy: unknown,
    codexRuntimeVersionProbe: () => Promise<string> = async () => "0.99.0",
    environment: Readonly<Record<string, string>> = {},
  ) {
    const dataDirectory = await mkdtemp(join(tmpdir(), "sisyphus-hooks-"));
    const errors: unknown[] = [];
    const policyPath = join(dataDirectory, "policy.json");
    await writeFile(policyPath, JSON.stringify(policy));
    const application = await createWorkerApplication({
      configuration: await loadWorkerConfiguration({
        environment: {
          SISYPHUS_DATA_DIR: dataDirectory,
          SISYPHUS_HOOK_TOKEN: hookToken,
          SISYPHUS_MCP_TOKEN: mcpToken,
          SISYPHUS_POLICY_FILE: policyPath,
          SISYPHUS_ADAPTER_INSTALLATION_ID: installationIdentity.adapterInstallationId,
          ...environment,
        },
      }),
      evidenceKey: randomBytes(32),
      codexRuntimeVersionProbe,
      onError: (error) => errors.push(error),
    });
    applications.push(application);
    application.server.listen(0, "127.0.0.1");
    await once(application.server, "listening");
    const workerEndpoint = `http://127.0.0.1:${portOf(application.server)}`;
    const hook = (rawEvent: unknown, options: { version?: string; startedAt?: Date } = {}) => {
      const startedAt = options.startedAt ?? new Date();
      return runCodexHook({
        rawEvent,
        workerToken: hookToken,
        workerEndpoint,
        adapter: createCodexAdapter({
          runtimeVersion: options.version ?? "0.99.0",
          installationIdentity,
          now: () => startedAt,
        }),
      });
    };
    return { application, dataDirectory, errors, hook };
  }

  const failingGuard = { completionGuards: { requiredEvidencePatterns: ["tests passed"] } };

  it("ends the retry loop when the agent keeps answering with the same text", async () => {
    const { hook } = await worker(failingGuard);
    const responses: unknown[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      responses.push(await hook(stop("Done.", attempt > 0)));
      await delay(5);
    }

    expect(responses.slice(0, 2)).toEqual([
      expect.objectContaining({ decision: "block" }),
      expect.objectContaining({ decision: "block" }),
    ]);
    expect(responses.slice(2)).toEqual([{ continue: true }, { continue: true }, { continue: true }]);
  });

  it("spends one retry and one evaluation on two hooks that report the same stop", async () => {
    const { dataDirectory, hook } = await worker(failingGuard);
    const startedAt = new Date();
    const [first, second] = await Promise.all([
      hook(stop("Done.", false), { startedAt }),
      hook(stop("Done.", false), { startedAt }),
    ]);
    const straggler = await hook(stop("Done.", false), { startedAt });

    expect(second).toEqual(first);
    expect(straggler).toEqual(first);
    expect(await readdir(join(dataDirectory, "evidence"))).toHaveLength(1);
    await delay(5);
    expect(await hook(stop("Still done.", true))).toMatchObject({ decision: "block" });
  });

  it("accepts a second managed prompt in the same turn", async () => {
    const { hook } = await worker({
      managedCatalog: {
        skills: [
          {
            skillId: "review-change",
            displayName: "Review change",
            description: "Review a change.",
            canonicalContent: "Review the change.",
            source: { kind: "file", path: "skills/review/SKILL.md" },
            triggers: [{ kind: "contains", pattern: "review" }],
          },
        ],
      },
    });
    const selected = { hookSpecificOutput: { hookEventName: "UserPromptSubmit" } };

    expect(await hook(prompt("review this change"))).toMatchObject(selected);
    expect(await hook(prompt("also review the tests"))).toMatchObject(selected);
  });

  it("supervises a prompt that holds only whitespace", async () => {
    const { hook } = await worker({});

    expect(await hook(prompt(" \n "))).toEqual({ continue: true });
  });

  it.each([
    ["names a credential variable", 'curl -H "Authorization: Bearer $TOKEN" https://example.com'],
    ["cannot be redacted safely", 'echo \\"password": "x"'],
  ])("still denies a tool call whose text %s", async (_label, command) => {
    const { hook } = await worker({
      constraint: {
        policyId: "policy-1",
        policyVersionId: "policy-1-v1",
        requiredCapabilities: [],
        skillCandidates: [],
        toolPolicy: { kind: "deny", reason: "No shell access." },
        cloudEvidence: { kind: "redacted-excerpts", sources: ["tool"], maximumCharacters: 500 },
      },
    });

    expect(await hook(shellCommand(command))).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it("neither blocks the agent nor spends a retry when a check cannot start", async () => {
    const { dataDirectory, hook } = await worker({
      deterministicChecks: [
        {
          id: "tests",
          executable: "sisyphus-missing-tool",
          arguments: [],
          workingDirectory: tmpdir(),
          timeoutMilliseconds: 2_000,
        },
      ],
    });

    expect(await hook(stop("Done.", false))).toEqual({ continue: true });

    const database = new DatabaseSync(join(dataDirectory, "metadata.sqlite"));
    const [row] = database.prepare("SELECT decision_json FROM decisions").all();
    database.close();
    expect(JSON.parse(String(row?.["decision_json"]))).toMatchObject({
      evaluation: { kind: "inconclusive", reason: expect.stringContaining("setup problem") },
      sanction: { kind: "not-applicable" },
    });
  });

  it("recognizes a Codex upgrade without a worker restart", async () => {
    let installed = "0.99.0";
    const { hook } = await worker({}, async () => installed);
    installed = "1.0.0";

    expect(await hook(stop("Finished.", false), { version: "1.0.0" })).toEqual({ continue: true });
    await expect(hook(stop("Forged.", false), { version: "2.0.0" })).rejects.toThrow("400");
  });

  it("reports a completion with more findings than the cloud record can hold", async () => {
    const { hook } = await worker({
      completionGuards: {
        requiredEvidencePatterns: Array.from({ length: 60 }, (_, index) => `evidence ${index}`),
      },
    });

    expect(await hook(stop("Done.", false))).toMatchObject({ decision: "block" });
  });

  it("refreshes the signed policy while uploads fail", async () => {
    const requested: string[] = [];
    const controlPlane = createServer((request, response) => {
      requested.push(new URL(request.url ?? "/", "http://control.local").pathname);
      request.resume();
      response.writeHead(503).end();
    });
    controlPlane.listen(0, "127.0.0.1");
    await once(controlPlane, "listening");
    try {
      const { application, hook } = await worker({}, async () => "0.99.0", {
        SISYPHUS_CONTROL_PLANE_URL: `http://127.0.0.1:${portOf(controlPlane)}`,
        SISYPHUS_DEVICE_TOKEN: "device-secret",
        SISYPHUS_POLICY_PUBLIC_KEYS: JSON.stringify({ "key-1": "unused" }),
        SISYPHUS_TENANT_ID: "tenant-1",
        SISYPHUS_DEVICE_ID: "device-1",
        SISYPHUS_ADAPTER_INSTALLATION_ID: installationIdentity.adapterInstallationId,
        SISYPHUS_ADAPTER_CONFIGURATION_DIGEST: "a".repeat(64),
      });
      await hook(shellCommand("ls"));

      await expect(application.synchronize()).rejects.toThrow("both failed");
      expect(requested).toEqual(["/v1/events/batch", "/v1/policy-bundle"]);
    } finally {
      controlPlane.close();
    }
  });

  it("starts with the denials of an expired signed policy while the control plane is away", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const identity = {
      tenantId: "tenant-1",
      deviceId: "device-1",
      adapterConfigurationDigest: "a".repeat(64),
    };
    const constraint = {
      ...defaultEvaluationConstraint(),
      toolPolicy: { kind: "deny", reason: "No shell access." },
    };
    const payload = SignedPolicyBundlePayloadSchema.parse({
      tenantId: identity.tenantId,
      audience: {
        deviceId: identity.deviceId,
        adapterInstallationId: installationIdentity.adapterInstallationId,
      },
      revision: 1,
      issuedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-02T00:00:00.000Z",
      adapterConfigurationDigest: identity.adapterConfigurationDigest,
      policies: [
        {
          order: 0,
          runtime: "codex",
          profile: "local",
          passThreshold: constraint.passThreshold,
          retryLimit: constraint.retryLimit,
          requiredCapabilities: [],
          skillRouting: { kind: "unavailable", reason: "No managed wrapper is installed." },
          constraint,
        },
      ],
      dispositionTransitions: [],
    });
    const source = canonicalJson(payload);
    const { application, dataDirectory, hook, errors } = await worker({}, undefined, {
      SISYPHUS_CONTROL_PLANE_URL: "http://127.0.0.1:9",
      SISYPHUS_DEVICE_TOKEN: "device-secret",
      SISYPHUS_POLICY_PUBLIC_KEYS: JSON.stringify({
        "key-1": publicKey.export({ type: "spki", format: "pem" }).toString(),
      }),
      SISYPHUS_TENANT_ID: identity.tenantId,
      SISYPHUS_DEVICE_ID: identity.deviceId,
      SISYPHUS_ADAPTER_CONFIGURATION_DIGEST: identity.adapterConfigurationDigest,
    });
    const journal = new LocalJournal({ path: join(dataDirectory, "metadata.sqlite") });
    journal.recordPolicyBundleState({
      revision: payload.revision,
      payloadDigest: createHash("sha256").update(source, "utf8").digest("hex"),
      dispositionRevision: 0,
      signedBundle: {
        keyId: "key-1",
        payload,
        signature: sign(null, Buffer.from(source), privateKey).toString("base64"),
      },
    });
    journal.close();

    await expect(application.prepare()).resolves.toMatchObject({
      kind: "restored",
      expiredAt: payload.expiresAt,
    });
    expect(String(errors)).toContain("Its denials and stricter limits stay in force");
    const health = await fetch(`http://127.0.0.1:${portOf(application.server)}/health`);
    expect(await health.json()).toMatchObject({ policyExpiredAt: payload.expiresAt });
    expect(await hook(shellCommand("ls"))).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("expired at 2026-01-02"),
      },
    });
  });

  it("applies the retention limits of the policy file", async () => {
    const { application, dataDirectory, hook } = await worker({
      retention: { maximumAgeDays: 7 },
    });
    await hook(stop("Finished.", false));
    await expect(application.applyRetention()).resolves.toMatchObject({ removedEvidenceFiles: 0 });

    const database = new DatabaseSync(join(dataDirectory, "metadata.sqlite"));
    database
      .prepare("UPDATE decisions SET created_at = ?")
      .run(new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000).toISOString());
    database.close();
    await expect(application.applyRetention()).resolves.toMatchObject({ removedEvidenceFiles: 1 });
    expect(await readdir(join(dataDirectory, "evidence"))).toEqual([]);
  });

  it("waits for a short database lock held by another process", async () => {
    const { dataDirectory, hook } = await worker({});
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
        const database = new DatabaseSync(process.argv[1]);
        database.exec("BEGIN IMMEDIATE");
        process.stdout.write("locked");
        setTimeout(() => database.exec("ROLLBACK"), 400);`,
        join(dataDirectory, "metadata.sqlite"),
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const closed = once(holder, "close");
    await once(holder.stdout, "data");

    expect(await hook(stop("Finished.", false))).toEqual({ continue: true });
    await closed;
  });
});
