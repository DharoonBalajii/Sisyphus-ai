import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const runner = join(repositoryRoot, "infra/codebuild/runner.mjs");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

interface RunnerCheck {
  readonly name: string;
  readonly status: string;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the sandbox runner with stand-ins for the package manager and the AWS CLI. */
async function runSandbox(input: {
  readonly scripts: Readonly<Record<string, string>>;
  readonly packageManager: "npm" | "pnpm";
  /** Shell code that sees the script name in $2, or "" to leave the command uninstalled. */
  readonly behavior: string;
  readonly environment?: Readonly<Record<string, string>>;
  /** Further files of the generated project. */
  readonly files?: Readonly<Record<string, string>>;
}) {
  const directory = await mkdtemp(join(tmpdir(), "sisyphus-codebuild-runner-"));
  directories.push(directory);
  const workspace = join(directory, "workspace");
  const commands = join(directory, "bin");
  const uploaded = join(directory, "uploaded.json");
  await mkdir(workspace);
  await mkdir(commands);
  await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: input.scripts }));
  if (input.packageManager === "pnpm") await writeFile(join(workspace, "pnpm-lock.yaml"), "");
  for (const [name, content] of Object.entries(input.files ?? {})) {
    await writeFile(join(workspace, name), content);
  }
  const install = async (name: string, body: string) => {
    await writeFile(join(commands, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(commands, name), 0o755);
  };
  if (input.behavior.length > 0) await install(input.packageManager, input.behavior);
  await install(
    "aws",
    [
      'if [ -z "$AWS_CONTAINER_CREDENTIALS_RELATIVE_URI" ]; then echo "Unable to locate credentials" >&2; exit 1; fi',
      `if [ "$3" = "-" ]; then cat > "${uploaded}"; else cp "$3" "${uploaded}"; fi`,
    ].join("\n"),
  );

  const startedAt = Date.now();
  const child = spawn(process.execPath, [runner], {
    env: {
      PATH: `${commands}:/usr/bin:/bin`,
      HOME: directory,
      CODEBUILD_SRC_DIR: workspace,
      SISYPHUS_RESULT_BUCKET: "bucket",
      SISYPHUS_RESULT_KEY: "engineering/results/run.json",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/test",
      ...input.environment,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const limit = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  clearTimeout(limit);
  const document = await readFile(uploaded, "utf8").catch(() => undefined);
  const result =
    document === undefined
      ? undefined
      : (JSON.parse(document) as {
          passed: boolean;
          detectedPort: number | null;
          checks: RunnerCheck[];
        });
  return {
    exitCode,
    stderr,
    durationMs: Date.now() - startedAt,
    result,
    check: (name: string) => result?.checks.find((check) => check.name === name),
  };
}

const serveArguments = `exec "${process.execPath}" -e '
  const accepted = process.argv.slice(1);
  const valid = JSON.stringify(accepted) === JSON.stringify(EXPECTED);
  if (!valid) { console.error("unexpected arguments " + accepted.join(" ")); process.exit(2); }
  const server = require("node:http").createServer((_, response) => response.end("ok"));
  server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port));
' -- "$@"`;

function developmentServer(expected: readonly string[]): string {
  return [
    'if [ "$2" = "dev" ]; then shift 2',
    serveArguments.replace("EXPECTED", JSON.stringify(expected).replaceAll("'", "")),
    "fi",
  ].join("\n");
}

describe.skipIf(process.platform === "win32")("CodeBuild sandbox runner", () => {
  it("uploads with the build identity but hides it from generated code", async () => {
    const outcome = await runSandbox({
      scripts: { test: "test" },
      packageManager: "npm",
      behavior: 'echo "credentials=[$AWS_CONTAINER_CREDENTIALS_RELATIVE_URI]"',
    });
    expect(outcome.stderr).toBe("");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.result?.passed).toBe(true);
    expect(outcome.check("tests")?.stdout).toContain("credentials=[]");
  }, 20_000);

  it("stops a command that never finishes and still reports the result", async () => {
    const outcome = await runSandbox({
      scripts: { test: "test" },
      packageManager: "npm",
      behavior: 'if [ "$2" = "test" ]; then trap "" TERM; sleep 60; fi',
      environment: { SISYPHUS_COMMAND_TIMEOUT_SECONDS: "1" },
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.check("tests")).toMatchObject({ status: "failed" });
    expect(outcome.check("tests")?.stderr).toContain("did not finish");
    expect(outcome.check("dependency-security")?.status).toBe("passed");
  }, 20_000);

  it("reports the remaining checks as failed when the time budget is used up", async () => {
    const outcome = await runSandbox({
      scripts: { build: "build", test: "test" },
      packageManager: "npm",
      behavior: 'if [ "$2" = "build" ]; then sleep 60; fi',
      environment: { SISYPHUS_RUN_BUDGET_SECONDS: "1" },
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.check("tests")).toMatchObject({ status: "failed" });
    expect(outcome.check("tests")?.stderr).toContain("time budget");
  }, 20_000);

  it("does not wait for a process that a finished command left behind", async () => {
    const outcome = await runSandbox({
      scripts: { test: "test" },
      packageManager: "npm",
      behavior: 'if [ "$2" = "test" ]; then sleep 60 & fi',
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.durationMs).toBeLessThan(10_000);
  }, 20_000);

  it("starts the development server with arguments each tool accepts", async () => {
    const passing = { build: "build", test: "test" };
    const [vite, next, npm] = await Promise.all([
      runSandbox({
        scripts: { ...passing, dev: "vite" },
        packageManager: "pnpm",
        behavior: developmentServer(["--host", "127.0.0.1"]),
      }),
      runSandbox({
        scripts: { ...passing, dev: "next dev" },
        packageManager: "pnpm",
        behavior: developmentServer(["--hostname", "127.0.0.1"]),
      }),
      runSandbox({
        scripts: { ...passing, dev: "vite" },
        packageManager: "npm",
        behavior: developmentServer(["--", "--host", "127.0.0.1"]),
      }),
    ]);
    for (const outcome of [vite, next, npm]) {
      expect(outcome.check("health-check")).toMatchObject({ status: "passed" });
      expect(outcome.result?.detectedPort).toBeGreaterThan(0);
      expect(outcome.exitCode).toBe(0);
    }
  }, 40_000);

  it("reports a development server that stops or cannot be started at once", async () => {
    const [stopped, missing] = await Promise.all([
      runSandbox({
        scripts: { dev: "vite", test: "test" },
        packageManager: "npm",
        behavior: 'if [ "$2" = "dev" ]; then exit 3; fi',
      }),
      runSandbox({ scripts: { dev: "vite", test: "test" }, packageManager: "pnpm", behavior: "" }),
    ]);
    expect(stopped.check("health-check")?.stderr).toContain("exit code 3");
    expect(stopped.durationMs).toBeLessThan(10_000);
    expect(missing.check("health-check")?.stderr).toContain("could not be started");
    expect(missing.exitCode).toBe(1);
  }, 40_000);
});

describe.skipIf(process.platform === "win32")("dependency audit", () => {
  // The messages are those of npm 11 and pnpm 10.
  const audit = (output: string): string =>
    `if [ "$1" = "audit" ]; then cat >&2 <<'EOF'\n${output}\nEOF\nexit 1; fi`;
  const unreachable = {
    npm: "npm warn audit request to https://registry.test/-/npm/v1/security/advisories/bulk failed, reason: getaddrinfo ENOTFOUND registry.test\nnpm error audit endpoint returned an error",
    pnpm: " ECONNREFUSED  request to https://registry.test/-/npm/v1/security/audits/quick failed, reason: connect ECONNREFUSED",
  } as const;
  const scripts = { test: "test" };

  it.each(["npm", "pnpm"] as const)("reports an unreachable %s advisory service as not checked", async (packageManager) => {
    const outcome = await runSandbox({ scripts, packageManager, behavior: audit(unreachable[packageManager]) });
    expect(outcome.check("dependency-security")).toMatchObject({
      status: "skipped",
      stdout: expect.stringContaining("not checked") as string,
      stderr: expect.stringContaining("registry.test") as string,
    });
    expect(outcome.exitCode).toBe(0);
  }, 20_000);

  it("still fails for findings, other errors and a project that chose the registry itself", async () => {
    const [findings, broken, ownRegistry] = await Promise.all([
      runSandbox({
        scripts,
        packageManager: "npm",
        behavior: audit("# npm audit report\nSeverity: high\naudit endpoint returned an error\n1 high severity vulnerability"),
      }),
      runSandbox({ scripts, packageManager: "npm", behavior: audit("npm error code ENOLOCK") }),
      runSandbox({
        scripts,
        packageManager: "npm",
        behavior: audit(unreachable.npm),
        files: { ".npmrc": "registry=https://registry.test" },
      }),
    ]);
    for (const outcome of [findings, broken, ownRegistry]) {
      expect(outcome.check("dependency-security")?.status).toBe("failed");
      expect(outcome.exitCode).toBe(1);
    }
  }, 20_000);
});

describe("development database", () => {
  it("publishes its port on the loopback interface only", async () => {
    const compose = await readFile(join(repositoryRoot, "compose.yaml"), "utf8");
    const ports = [...compose.matchAll(/^\s*- "([^"]*:5432)"$/gmu)].map((match) => match[1]);
    expect(ports).toEqual(["127.0.0.1:5432:5432"]);
  });
});
