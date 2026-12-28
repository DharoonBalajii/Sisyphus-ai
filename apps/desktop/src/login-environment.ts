import { spawn } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { delimiter, join } from "node:path";

const mark = "__sisyphus_environment__";
const shellOnly = new Set(["_", "OLDPWD", "PWD", "SHLVL"]);

/**
 * An app opened from Finder or a Linux menu does not get the PATH that the user's terminal has,
 * so it would not find coding agents. This asks the login shell, as VS Code does.
 */
export async function loginEnvironment(input: {
  readonly current: NodeJS.ProcessEnv;
  readonly shell?: string | undefined;
  readonly timeoutMilliseconds?: number;
}): Promise<NodeJS.ProcessEnv> {
  const shell = input.shell ?? input.current.SHELL ?? userInfo().shell ?? "/bin/sh";
  const found = await askShell(shell, input.current, input.timeoutMilliseconds ?? 10_000);
  const environment = { ...input.current, ...found };
  return { ...environment, PATH: withUsualFolders(environment.PATH) };
}

function askShell(
  shell: string,
  environment: NodeJS.ProcessEnv,
  timeoutMilliseconds: number,
): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    // The marks separate the variables from whatever a profile prints.
    const child = spawn(shell, ["-ilc", `printf %s ${mark}; /usr/bin/env -0; printf %s ${mark}`], {
      env: environment,
      cwd: homedir(),
      stdio: ["ignore", "pipe", "ignore"],
      // An interactive shell must not take over the terminal that the app was started from.
      detached: true,
    });
    const chunks: Buffer[] = [];
    const finish = (): void => {
      clearTimeout(timer);
      child.stdout.destroy();
      resolve(readVariables(Buffer.concat(chunks).toString("utf8")));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish();
    }, timeoutMilliseconds);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.once("error", finish);
    // A profile can leave a program running that holds the output open, so "close" may never come.
    child.once("exit", () => setTimeout(finish, 50));
  });
}

function readVariables(output: string): Record<string, string> {
  const start = output.indexOf(mark);
  const end = output.lastIndexOf(mark);
  if (start === end) return {};
  return Object.fromEntries(
    output
      .slice(start + mark.length, end)
      .split("\0")
      .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)] as const)
      .filter(([name]) => name !== "" && !shellOnly.has(name)),
  );
}

function withUsualFolders(path: string | undefined): string {
  const folders = (path ?? "").split(delimiter).filter(Boolean);
  const usual = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return [...folders, ...usual.filter((folder) => !folders.includes(folder))].join(delimiter);
}
