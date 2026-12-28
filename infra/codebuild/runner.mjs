import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const maximumOutput = 24_000;
const workspace = resolve(process.env.CODEBUILD_SRC_DIR ?? process.cwd());
// The orchestrator waits 20 minutes for the whole build, including the time CodeBuild needs
// to provision it. The runner stops earlier so that it can still report what happened.
const commandTimeoutMs = positiveSeconds("SISYPHUS_COMMAND_TIMEOUT_SECONDS", 8 * 60);
const deadline = Date.now() + positiveSeconds("SISYPHUS_RUN_BUDGET_SECONDS", 15 * 60);
const uploadTimeoutMs = 60_000;
const exitGraceMs = 1_000;

const result = {
  version: 1,
  passed: false,
  detectedPort: null,
  checks: [],
};

try {
  const manifest = JSON.parse(await readFile(join(workspace, "package.json"), "utf8"));
  const packageManager = await detectPackageManager();
  const scripts = manifest.scripts ?? {};

  await recordCommand("dependency-install", packageManager, installArguments(packageManager));
  if (scripts.build !== undefined) {
    await recordCommand("build", packageManager, ["run", "build"]);
  } else {
    recordSkipped("build", "No build script was declared.");
  }

  if (scripts.dev === undefined) {
    recordSkipped("development-server", "No dev script was declared.");
    recordSkipped("health-check", "No dev script was declared.");
  } else {
    const server = startDevelopmentServer(packageManager, scripts.dev);
    try {
      const port = await waitForHealthyPort(server);
      result.detectedPort = port;
      result.checks.push({
        name: "health-check",
        status: "passed",
        exitCode: 0,
        durationMs: 0,
        stdout: `HTTP health check passed on port ${port}.`,
        stderr: "",
      });
    } catch (error) {
      result.checks.push({
        name: "health-check",
        status: "failed",
        exitCode: null,
        durationMs: 0,
        stdout: clip(server.output()),
        stderr: clip(error instanceof Error ? error.message : "Development server health check failed."),
      });
    } finally {
      await stopDevelopmentServer(server);
    }
  }

  if (scripts.test !== undefined) {
    await recordCommand("tests", packageManager, ["run", "test"]);
  } else {
    result.checks.push({
      name: "tests",
      status: "failed",
      exitCode: null,
      durationMs: 0,
      stdout: "",
      stderr: "No automated test script was declared; the acceptance pipeline requires tests.",
    });
  }
  if (scripts["test:integration"] !== undefined) {
    await recordCommand("integration-tests", packageManager, ["run", "test:integration"]);
  }
  if (scripts["test:e2e"] !== undefined) {
    await recordCommand("e2e-tests", packageManager, ["run", "test:e2e"]);
  }
  if (scripts.lint !== undefined) {
    await recordCommand("lint", packageManager, ["run", "lint"]);
  }
  if (scripts.typecheck !== undefined) {
    await recordCommand("typecheck", packageManager, ["run", "typecheck"]);
  }
  if (scripts.lint === undefined && scripts.typecheck === undefined) {
    recordSkipped("static-check", "No lint or typecheck script was declared.");
  }
  await recordDependencyAudit(packageManager);
  result.passed = result.checks.every((check) => check.status !== "failed");
} catch (error) {
  result.checks.push({
    name: "sandbox-runner",
    status: "failed",
    exitCode: null,
    durationMs: 0,
    stdout: "",
    stderr: clip(error instanceof Error ? error.message : "The sandbox runner failed."),
  });
}

const uploaded = await uploadResult();
// A process that generated code left behind must not keep the build running.
process.exit(result.passed && uploaded ? 0 : 1);

async function detectPackageManager() {
  try {
    await readFile(join(workspace, "pnpm-lock.yaml"));
    return "pnpm";
  } catch {
    return "npm";
  }
}

function installArguments(packageManager) {
  return packageManager === "pnpm"
    ? ["install", "--frozen-lockfile", "--ignore-scripts"]
    : ["ci", "--ignore-scripts"];
}

function auditArguments(packageManager) {
  return packageManager === "pnpm"
    ? ["audit", "--prod", "--audit-level", "high"]
    : ["audit", "--omit=dev", "--audit-level=high"];
}

/**
 * An unreachable advisory service says nothing about the dependencies, so the check counts as
 * skipped. A project that chooses its own registry could cause that itself and gets no such pass.
 */
async function recordDependencyAudit(packageManager) {
  await recordCommand("dependency-security", packageManager, auditArguments(packageManager));
  const check = result.checks.at(-1);
  if (check.status !== "failed" || !isUnansweredAudit(`${check.stdout}\n${check.stderr}`)) return;
  if (await configuresRegistry()) return;
  check.status = "skipped";
  check.stdout = "The advisory service could not be reached, so the dependencies were not checked.";
}

function isUnansweredAudit(output) {
  if (/\bvulnerabilit(?:y|ies)\b|\bseverity\b/iu.test(output)) return false;
  return /audit endpoint returned an error|ERR_PNPM_AUDIT_BAD_RESPONSE|request to \S+\/security\/\S+ failed/iu.test(output);
}

async function configuresRegistry() {
  const files = await Promise.all(
    [".npmrc", "pnpm-workspace.yaml"].map((name) => readFile(join(workspace, name), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    })),
  );
  return files.some((content) => /registr|proxy|offline/iu.test(content));
}

async function recordCommand(name, command, args) {
  const startedAt = Date.now();
  const timeoutMs = Math.min(commandTimeoutMs, deadline - startedAt);
  const outcome = timeoutMs > 0
    ? await run(command, args, { cwd: workspace, env: safeEnvironment(), timeoutMs })
    : { exitCode: null, stdout: "", stderr: "Not started because the time budget of the sandbox run is used up." };
  result.checks.push({
    name,
    status: outcome.exitCode === 0 ? "passed" : "failed",
    exitCode: outcome.exitCode,
    durationMs: Date.now() - startedAt,
    stdout: clip(outcome.stdout),
    stderr: clip(outcome.stderr),
  });
}

function recordSkipped(name, detail) {
  result.checks.push({
    name,
    status: "skipped",
    exitCode: null,
    durationMs: 0,
    stdout: detail,
    stderr: "",
  });
}

function startDevelopmentServer(packageManager, script) {
  const hostOption = /\bnext\b/u.test(script) ? "--hostname" : "--host";
  // npm needs the separator. pnpm would hand it to the script as an argument.
  const separator = packageManager === "npm" ? ["--"] : [];
  const child = spawn(packageManager, ["run", "dev", ...separator, hostOption, "127.0.0.1"], {
    cwd: workspace,
    detached: process.platform !== "win32",
    env: safeEnvironment(),
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let stopped;
  collect(child.stdout, (chunk) => { output = clip(`${output}${chunk}`); });
  collect(child.stderr, (chunk) => { output = clip(`${output}${chunk}`); });
  child.once("error", (error) => { stopped = `The development server could not be started: ${error.message}`; });
  child.once("exit", (exitCode, signal) => {
    stopped ??= `The development server stopped with ${signal ?? `exit code ${exitCode}`}.`;
  });
  return { child, output: () => output, stopped: () => stopped };
}

async function waitForHealthyPort(server) {
  const healthDeadline = Math.min(Date.now() + 30_000, deadline);
  while (Date.now() < healthDeadline) {
    const ports = [...server.output().matchAll(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\s)(\d{2,5})/gu)]
      .map((match) => Number(match[1]))
      .filter((port) => Number.isInteger(port) && port > 0 && port < 65_536);
    for (const port of new Set(ports)) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) });
        if (response.status >= 200 && response.status < 500) return port;
      } catch {
        // The server may still be starting, so the port is tried again.
      }
    }
    if (server.stopped() !== undefined) throw new Error(server.stopped());
    await delay(500);
  }
  throw new Error("The development server did not expose a healthy detected port within 30 seconds.");
}

async function stopDevelopmentServer(server) {
  signalGroup(server.child, "SIGTERM");
  const forceAt = Date.now() + exitGraceMs;
  while (server.stopped() === undefined && Date.now() < forceAt) await delay(50);
  signalGroup(server.child, "SIGKILL");
  server.child.stdout.destroy();
  server.child.stderr.destroy();
}

/** Every command leads its own process group, so this also reaches what the command started. */
function signalGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    // The whole group has already ended.
  }
}

function collect(stream, onText) {
  stream.setEncoding("utf8");
  stream.on("data", onText);
}

function run(command, args, { cwd, env, timeoutMs, input }) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      shell: false,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (exitCode, detail = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Processes left in the background would hold the output open or change later checks.
      signalGroup(child, "SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      resolvePromise({ exitCode, stdout, stderr: detail.length === 0 ? stderr : `${stderr}\n${detail}`.trim() });
    };
    const timer = setTimeout(() => {
      finish(null, `Stopped after ${Math.round(timeoutMs / 1_000)} seconds because the command did not finish.`);
    }, timeoutMs);
    collect(child.stdout, (chunk) => { stdout = clip(`${stdout}${chunk}`); });
    collect(child.stderr, (chunk) => { stderr = clip(`${stderr}${chunk}`); });
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (exitCode) => finish(exitCode));
    child.once("exit", (exitCode) => setTimeout(() => finish(exitCode), exitGraceMs));
    if (input !== undefined) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    }
  });
}

async function uploadResult() {
  const bucket = requiredEnvironment("SISYPHUS_RESULT_BUCKET");
  const key = requiredEnvironment("SISYPHUS_RESULT_KEY");
  // The result goes through a pipe, because generated code could replace a file. Only this
  // trusted command receives the AWS identity of the build.
  const outcome = await run("aws", ["s3", "cp", "-", `s3://${bucket}/${key}`, "--only-show-errors"], {
    cwd: tmpdir(),
    env: process.env,
    timeoutMs: uploadTimeoutMs,
    input: JSON.stringify(result),
  });
  if (outcome.exitCode === 0) return true;
  process.stderr.write(`Sisyphus result upload failed: ${clip(outcome.stderr)}\n`);
  return false;
}

function delay(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function positiveSeconds(name, fallback) {
  const seconds = Number(process.env[name]);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : fallback) * 1_000;
}

function requiredEnvironment(name) {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} is required by the trusted sandbox runner.`);
  return value;
}

function safeEnvironment() {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "/tmp",
    CI: "true",
    npm_config_ignore_scripts: "true",
    NO_COLOR: "1",
  };
}

function clip(value) {
  return redact(value).slice(-maximumOutput);
}

function redact(value) {
  return value.replace(/(?:AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~-]{20,})/gu, "[REDACTED]");
}
