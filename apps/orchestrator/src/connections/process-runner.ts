import { spawn, type ChildProcess } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { delimiter, extname, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { AgentInfrastructureError } from "../failures.js";

export interface ProcessRequest {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly stdin?: string | undefined;
  readonly timeoutMs: number;
  /** Stops an agent that prints nothing for this long. Zero turns the check off. */
  readonly stallTimeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  /** Gets what the program had printed when it was stopped before its end. */
  readonly onStopped?: ((stdout: string) => void) | undefined;
}

export interface ProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

const maximumOutput = 32 * 1024 * 1024;
const terminationGraceMs = 3_000;

/** Finds a command without a shell, honoring PATHEXT on Windows. */
export async function findExecutable(
  command: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const extensions = process.platform === "win32" && extname(command) === ""
    ? (environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  const folders = isAbsolute(command) ? [""] : (environment.PATH ?? "").split(delimiter).filter(Boolean);
  for (const folder of folders) {
    for (const extension of extensions) {
      const candidate = folder === "" ? `${command}${extension}` : join(folder, `${command}${extension}`);
      try {
        await access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {
        // Not here. Keep looking.
      }
    }
  }
  return undefined;
}

export async function runProcess(request: ProcessRequest): Promise<ProcessResult> {
  request.signal?.throwIfAborted();
  const startedAt = Date.now();
  const child = start(request);
  return new Promise((resolvePromise, rejectPromise) => {
    const stdout = new OutputBuffer();
    const stderr = new OutputBuffer();
    let failure: unknown;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (reason: unknown): void => {
      if (failure !== undefined) return;
      failure = reason;
      killTree(child, "SIGTERM");
      killTimer = setTimeout(() => killTree(child, "SIGKILL"), terminationGraceMs);
    };
    const deadline = setTimeout(
      () => stop(new AgentInfrastructureError({
        reason: "timeout",
        message: `The agent did not finish within ${Math.round(request.timeoutMs / 1_000)} seconds.`,
      })),
      request.timeoutMs,
    );
    let stall: NodeJS.Timeout | undefined;
    let exited = false;
    const noteActivity = (): void => {
      if (request.stallTimeoutMs <= 0 || exited) return;
      clearTimeout(stall);
      stall = setTimeout(
        () => stop(new AgentInfrastructureError({
          reason: "stalled",
          message: `The agent printed nothing for ${Math.round(request.stallTimeoutMs / 1_000)} seconds and was stopped.`,
        })),
        request.stallTimeoutMs,
      );
    };
    const onAbort = (): void => stop(request.signal?.reason);
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (): void => {
      clearTimeout(deadline);
      clearTimeout(stall);
      clearTimeout(killTimer);
      request.signal?.removeEventListener("abort", onAbort);
    };
    noteActivity();
    child.stdout?.on("data", (chunk: Buffer) => { noteActivity(); stdout.append(chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { noteActivity(); stderr.append(chunk); });
    child.once("error", (error) => {
      finish();
      rejectPromise(new AgentInfrastructureError({
        reason: "configuration",
        message: `The agent command could not start: ${error.message}`,
      }));
    });
    // A background tool can hold the output pipe open after the agent itself has exited.
    child.once("exit", () => {
      // From here on the agent is done, so neither time limit applies to it any more.
      exited = true;
      clearTimeout(deadline);
      clearTimeout(stall);
      const leftover = setTimeout(() => {
        killTree(child, "SIGKILL");
        // A daemon in a session of its own survives that. Waiting for it would never end.
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, terminationGraceMs);
      child.once("close", () => clearTimeout(leftover));
    });
    child.once("close", (exitCode) => {
      finish();
      // A CLI can exit while a tool it launched keeps running. Nothing may outlive the attempt.
      killTree(child, "SIGKILL");
      if (failure !== undefined) {
        request.onStopped?.(stdout.text());
        rejectPromise(failure);
        return;
      }
      resolvePromise({ exitCode, stdout: stdout.text(), stderr: stderr.text(), durationMs: Date.now() - startedAt });
    });
    // An agent that exits without reading its prompt closes the pipe. Its exit code tells the story.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(request.stdin ?? "");
  });
}

function start(request: ProcessRequest): ChildProcess {
  const options = {
    cwd: request.cwd,
    env: request.environment,
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // A process group of its own lets one signal reach everything the agent started.
    detached: process.platform !== "win32",
  };
  if (process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(request.executable)) {
    // npm installs CLIs as .cmd files, which need cmd.exe. Its quoting is unsafe, so only
    // plain arguments may pass. Prompts always travel through stdin.
    const unsafe = request.arguments.find((argument) => !/^[\w@%+=:,./\\ -]*$/u.test(argument));
    if (unsafe !== undefined) {
      throw new AgentInfrastructureError({
        reason: "configuration",
        message: "An agent argument contains characters that cannot be passed safely to a Windows command file.",
      });
    }
    const quoted = [request.executable, ...request.arguments].map((argument) => `"${argument}"`).join(" ");
    return spawn(`"${quoted}"`, { ...options, shell: true });
  }
  return spawn(request.executable, [...request.arguments], { ...options, shell: false });
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    if (child.exitCode === null) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The whole group has already exited.
  }
}

/** Keeps the end of very long output, which is where agents print their result. */
class OutputBuffer {
  readonly #decoder = new StringDecoder("utf8");
  #parts: string[] = [];
  #length = 0;

  public append(chunk: Buffer): void {
    const text = this.#decoder.write(chunk);
    this.#parts.push(text);
    this.#length += text.length;
    while (this.#length > maximumOutput && this.#parts.length > 1) {
      this.#length -= this.#parts.shift()?.length ?? 0;
    }
  }

  public text(): string {
    return this.#parts.join("") + this.#decoder.end();
  }
}

const withheldName = /^(?:SISYPHUS_|SUPABASE_|NEXT_PUBLIC_SUPABASE_|RESEND_|SEND_EMAIL_|AWS_|GIT_)|^(?:DATABASE_URL|PGPASSWORD|CLAUDECODE|ELECTRON_RUN_AS_NODE)$|^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$|^CLAUDE_CODE_(?:ENTRYPOINT|SESSION|SSE_PORT)/u;

/**
 * Agents run model-chosen commands, so the control-plane token, database URL and cloud
 * credentials stay out of their environment. Each CLI keeps its own sign-in.
 */
export function agentEnvironment(
  source: NodeJS.ProcessEnv,
  passthrough: readonly string[] = [],
): NodeJS.ProcessEnv {
  const allowed = new Set(passthrough);
  return Object.fromEntries(
    Object.entries(source).filter(([name]) => allowed.has(name) || !withheldName.test(name)),
  );
}
