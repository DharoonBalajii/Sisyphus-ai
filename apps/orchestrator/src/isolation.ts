import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { findExecutable } from "./connections/process-runner.js";

export const isolationKinds = ["none", "system"] as const;
export type IsolationKind = (typeof isolationKinds)[number];

export interface Command {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
}

export interface Scope {
  /** The program may change this folder and a temporary folder of its own, and little else. */
  readonly directory: string;
  /** An agent needs its provider and a setup command its packages. A check gets only this computer. */
  readonly network: boolean;
  /** Paths inside the home folder that the program keeps its own state in. Only these may change. */
  readonly state?: readonly string[];
  /** Parts of that state that decide what runs later, so they stay as they are. */
  readonly settings?: readonly string[];
  /** More folders that stay closed, such as the operator's own copy of the project. */
  readonly closed?: readonly string[];
}

/** Paths that a confined program can and cannot use, with every link already followed. */
interface Rules {
  readonly directory: string;
  readonly temporary: string;
  /** Besides those two. */
  readonly writable: readonly string[];
  readonly fixed: readonly string[];
  readonly closed: readonly string[];
  /** Those of the closed paths that are single files. */
  readonly closedFiles: readonly string[];
  /** Tools of the program that happen to be inside a closed folder. */
  readonly opened: readonly string[];
  readonly network: boolean;
}

/** Sign-ins, keys and histories. */
const secrets = [
  ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".orbstack", ".colima", ".netrc", ".git-credentials", ".pypirc",
  ".config/gh", ".config/gcloud", ".config/op", ".config/git/credentials", ".terraform.d", ".password-store", ".vault-token",
  ".npmrc", ".cargo/credentials.toml", ".gem/credentials", ".local/share/keyrings", "Library/Keychains",
  ".bash_history", ".zsh_history", ".zsh_sessions", ".node_repl_history", ".python_history", ".psql_history", ".sisyphus",
];
const personal = [
  "Documents", "Desktop", "Downloads", "Pictures", "Movies", "Videos", "Music",
  "Library/Mail", "Library/Messages", "Library/Safari", "Library/Cookies", "Library/Calendars", "Library/Mobile Documents",
  "Library/Containers", "Library/Group Containers", "Library/Application Support/Google", "Library/Application Support/Firefox",
  "Library/Application Support/BraveSoftware", "Library/Application Support/Arc", "Library/Application Support/Microsoft Edge",
  "Library/Caches/Google", "Library/Caches/Firefox", "Library/Caches/com.apple.Safari",
  ".mozilla", ".thunderbird", ".config/google-chrome", ".config/chromium",
];
/** Where package managers keep downloads. The programs they install are elsewhere and stay read-only. */
const caches = [
  ".npm", "Library/pnpm/store", ".local/share/pnpm/store", ".bun/install/cache", ".yarn/berry/cache",
  ".cargo/registry", ".cargo/git", "go/pkg/mod", ".gradle/caches", ".gradle/daemon", ".gradle/native", ".m2/repository",
  ...["go-build", "pip", "uv", "deno", "node-gyp", "typescript", "pnpm", "Yarn", "yarn", "org.swift.swiftpm", "CocoaPods", "ms-playwright"]
    .flatMap((name) => [`.cache/${name}`, `Library/Caches/${name}`]),
];
/** Each of these leads to a program outside that would act for whoever asks it. */
const linuxServices = ["/run/user", "/run/dbus", "/run/docker.sock", "/run/podman", "/run/containerd"];
const agentVariables = ["SSH_AUTH_SOCK", "SSH_AGENT_PID", "GPG_AGENT_INFO", "DBUS_SESSION_BUS_ADDRESS", "DOCKER_HOST", "XDG_RUNTIME_DIR"];

/**
 * Keeps a program inside its own folder with what the operating system offers for that:
 * the sandbox of macOS, or bubblewrap on Linux. It cannot read keys, sign-ins or personal
 * folders, and it cannot change anything that outlives it, apart from package caches.
 */
export class SystemIsolation {
  private constructor(
    private readonly tool: { readonly kind: "macos" | "linux"; readonly executable: string },
    private readonly home: string,
  ) {}

  /** Fails right away where the operating system offers nothing, instead of running without protection. */
  public static async open(environment: NodeJS.ProcessEnv = process.env): Promise<SystemIsolation> {
    const kind = process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : undefined;
    if (kind === undefined) {
      throw new Error("Isolation is available on macOS and Linux. On Windows, run Sisyphus inside WSL to use it.");
    }
    const executable = kind === "macos" ? "/usr/bin/sandbox-exec" : await findExecutable("bwrap", environment);
    if (executable === undefined) throw new Error("Isolation needs bubblewrap. Install it with your package manager (the package is called bubblewrap).");
    const isolation = new SystemIsolation({ kind, executable }, await realpath(homedir()));
    const probe = kind === "macos"
      ? ["-p", "(version 1)(allow default)", "/usr/bin/true"]
      : ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "true"];
    await promisify(execFile)(executable, probe).catch((error: unknown) => {
      const reason = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : String(error);
      throw new Error(`Isolation does not work here: ${reason.slice(0, 300) || "the sandbox could not start."}`);
    });
    return isolation;
  }

  /** Runs `use` with the confined command. Its temporary folder is gone afterwards. */
  public async confine<Result>(command: Command, scope: Scope, use: (command: Command) => Promise<Result>): Promise<Result> {
    const directory = await realpath(scope.directory);
    const temporary = await mkdtemp(join(dirname(directory), "temporary-"));
    try {
      const rules = await this.#rules(command, { ...scope, directory }, temporary);
      const inside = [command.executable, ...command.arguments];
      return await use({
        executable: this.tool.executable,
        arguments: this.tool.kind === "macos"
          ? ["-p", macosProfile(rules), ...inside]
          : [...bubblewrapArguments(rules), "--", ...inside],
        environment: {
          ...Object.fromEntries(Object.entries(command.environment).filter(([name]) => !agentVariables.includes(name))),
          // The operator's own file can hold the token of a private registry, so it is closed.
          NPM_CONFIG_USERCONFIG: join(temporary, "npmrc"),
          TMPDIR: temporary,
          TMP: temporary,
          TEMP: temporary,
        },
      });
    } finally {
      await rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }

  async #rules(command: Command, scope: Scope, temporary: string): Promise<Rules> {
    const inHome = (paths: readonly string[]): readonly string[] => paths.map((path) => join(this.home, path));
    const state = await this.#known(inHome(scope.state ?? []));
    const closed = (await existing([...inHome([...secrets, ...personal]), ...(scope.closed ?? []), ...(this.tool.kind === "linux" ? linuxServices : [])]))
      // A program needs its own sign-in, for example from the keychain.
      .filter((path) => !state.some((own) => contains(own, path)));
    const tools = [
      dirname(command.executable),
      ...command.arguments.filter((argument) => isAbsolute(argument) && argument.length < 1_000).map(dirname),
      ...(command.environment.PATH ?? "").split(":").filter(isAbsolute).flatMap((folder) => [folder, dirname(folder)]),
    ];
    return {
      directory: scope.directory,
      temporary,
      writable: [...state, ...(await this.#known(inHome(caches))), ...(await this.#systemCache())],
      fixed: await this.#known(inHome(scope.settings ?? [])),
      closed,
      closedFiles: (await Promise.all(closed.map(async (path) => ((await stat(path)).isDirectory() ? [] : [path])))).flat(),
      // Only what is really inside: a tool in ~/Documents/tools must not open all of ~/Documents.
      opened: (await existing(tools)).filter((path) =>
        closed.some((folder) => contains(folder, path)) && !closed.some((folder) => contains(path, folder))),
      network: scope.network,
    };
  }

  /** The macOS rules also work for a path that does not exist yet. A mount needs one that does. */
  async #known(paths: readonly string[]): Promise<readonly string[]> {
    if (this.tool.kind === "linux") return existing(paths);
    return Promise.all(paths.map((path) => realpath(path).catch(() => path)));
  }

  /** Compilers on macOS keep a cache in a folder that belongs to the user but is not in the home folder. */
  async #systemCache(): Promise<readonly string[]> {
    if (this.tool.kind !== "macos") return [];
    const { stdout } = await promisify(execFile)("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"]).catch(() => ({ stdout: "" }));
    return existing(stdout.trim() === "" ? [] : [stdout.trim()]);
  }
}

/** The last rule that matches a path decides. */
export function macosProfile(rules: Rules): string {
  const paths = (list: readonly string[]): string => list.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ");
  const rule = (action: string, list: readonly string[]): readonly string[] => (list.length === 0 ? [] : [`(${action} ${paths(list)})`]);
  return [
    "(version 1)",
    "(allow default)",
    // Starting or steering a program outside the sandbox would undo all of it.
    "(deny appleevent-send) (deny job-creation) (deny lsopen)",
    "(deny signal) (allow signal (target same-sandbox))",
    "(deny file-write*)",
    ...rule("allow file-write*", [...rules.writable, "/dev"]),
    ...rule("deny file-write*", rules.fixed),
    ...rule("deny file-read* file-write*", rules.closed),
    ...rule("allow file-read*", rules.opened),
    ...(rules.network
      ? [
          // A Docker daemon or a key agent does what it is told, without this sandbox.
          ...rule("deny network-outbound", [...rules.closed, "/private/var/run/docker.sock"]),
          '(deny network-outbound (regex #"^/private/(tmp|var/run)/com\\.apple\\.launchd\\."))',
        ]
      : [
          "(deny network*)",
          // Not "network*": a connection that starts here has no local address yet, and would match.
          '(allow network-bind network-inbound (local ip "localhost:*"))',
          '(allow network-outbound (remote ip "localhost:*"))',
          `(allow network* ${paths([rules.directory, rules.temporary])})`,
        ]),
    // The working folder can be inside a folder that is closed.
    ...rule("allow file-read* file-write*", [rules.directory, rules.temporary]),
  ].join("\n");
}

/** Later mounts cover earlier ones. */
export function bubblewrapArguments(rules: Rules): readonly string[] {
  const each = (option: string, list: readonly string[]): readonly string[] => list.flatMap((path) => [option, path, path]);
  return [
    "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc",
    ...(rules.network ? [] : ["--unshare-net"]),
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    "--tmpfs", "/tmp",
    // A merged project is a linked worktree, which needs the Git folder next to it.
    ...each("--ro-bind", [dirname(rules.directory)]),
    ...each("--bind", rules.writable),
    ...each("--ro-bind", rules.fixed),
    // A folder cannot be mounted on a file, so files are covered with an empty device.
    ...rules.closed.flatMap((path) => (rules.closedFiles.includes(path) ? ["--ro-bind", "/dev/null", path] : ["--tmpfs", path])),
    ...each("--ro-bind", rules.opened),
    ...each("--bind", [rules.directory, rules.temporary]),
    "--chdir", rules.directory,
  ];
}

async function existing(paths: readonly string[]): Promise<readonly string[]> {
  const found = await Promise.all(paths.map(async (path) => {
    const real = await realpath(path).catch(() => undefined);
    return real === undefined || (await stat(real).catch(() => undefined)) === undefined ? undefined : real;
  }));
  return [...new Set(found.filter((path) => path !== undefined))];
}

function contains(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}
