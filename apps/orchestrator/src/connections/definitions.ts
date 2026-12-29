import { devNull } from "node:os";
import { z } from "zod";
import { readClaudeStream, readCodexStream, readAntigravityStream, readGeminiStream, readOpenCodeStream, readPlainText, type AgentAnswer } from "./output.js";

export type { AgentAnswer } from "./output.js";
export type AgentAccess = "edit" | "read-only";

export interface AgentInvocation {
  readonly access: AgentAccess;
  readonly directory: string;
  readonly prompt: string;
  readonly model?: string;
  /** The run should end by itself once it has cost this much, where the CLI can do that. */
  readonly maxDollars?: number;
}

/**
 * How Sisyphus drives one coding-agent CLI. Adding an agent means adding one entry here,
 * or describing it in SISYPHUS_AGENT_CUSTOM_CONNECTIONS without changing any code.
 */
export interface AgentConnection {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly homepage?: string;
  readonly promptVia: "stdin" | "argument";
  /** True when the CLI prints events while it works, so silence means it is stuck. */
  readonly streams: boolean;
  /** What the CLI says about its cost. A cost limit needs dollars, or tokens and a price. */
  readonly reports: "dollars" | "tokens" | "nothing";
  arguments(input: AgentInvocation): readonly string[];
  stdin?(prompt: string): string;
  environment?(access: AgentAccess): NodeJS.ProcessEnv;
  /**
   * What isolation has to know: "own" when the CLI confines its commands itself, which cannot be
   * done twice, or the paths in the home folder that it must be able to change. Everything else
   * there stays read-only, above all settings that decide what the CLI runs next time.
   */
  readonly isolation?: "own" | { readonly state: readonly string[]; readonly settings?: readonly string[] };
  /** Sign-in through one of these variables makes the keychain unnecessary. */
  readonly signInVariables?: readonly string[];
  /** For a CLI whose flags differ between the versions people have installed. */
  forVersion?(version: string | undefined): AgentConnection;
  read(stdout: string): AgentAnswer;
}

/** Where macOS keeps sign-ins. A CLI that uses it can ask for those of other programs too. */
export const keychain = "Library/Keychains";

/*
 * Every connection grants the least access that still lets the agent do its job: edit
 * files in its own checkout, or only read. None of them turns a CLI's safety checks off.
 * An operator who wants an agent to run more by itself can say so in that CLI's own
 * settings, or in SISYPHUS_AGENT_ARGUMENTS.
 */
const openCode: AgentConnection = {
  id: "opencode",
  label: "OpenCode",
  command: "opencode",
  homepage: "https://opencode.ai/docs/cli/",
  promptVia: "stdin",
  streams: true,
  reports: "dollars",
  // Without a server of its own, version 2 can join a running one that ignores the permissions below.
  arguments: ({ model }) => ["run", "--standalone", "--format", "json", ...option("--model", model)],
  environment: (access) => ({
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      // The last matching rule wins.
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        ...["read", "glob", "grep", ...(access === "edit" ? ["edit"] : [])]
          .map((action) => ({ action, resource: "*", effect: "allow" })),
        { action: "read", resource: "*.env", effect: "deny" },
        { action: "external_directory", resource: "*", effect: "deny" },
      ],
    }),
  }),
  read: readOpenCodeStream,
  isolation: { state: [".local/share/opencode", ".local/state/opencode", ".cache/opencode"] },
  forVersion: (version) => /^[01]\./u.test(version ?? "") ? openCodeVersion1 : openCode,
};

const openCodeVersion1: AgentConnection = {
  ...openCode,
  arguments: ({ model }) => ["run", "--format", "json", ...option("--model", model)],
  environment: (access) => ({
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      permission: {
        edit: access === "edit" ? "allow" : "deny",
        bash: "deny",
        webfetch: "deny",
        external_directory: "deny",
      },
    }),
  }),
};

const builtInConnections: readonly AgentConnection[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    command: "claude",
    homepage: "https://code.claude.com/docs/en/headless",
    promptVia: "stdin",
    streams: true,
    reports: "dollars",
    arguments: ({ access, model, maxDollars }) => [
      "--print",
      "--output-format", "stream-json",
      "--verbose",
      "--no-session-persistence",
      // Project settings can start hooks and MCP servers without a trust prompt in print mode.
      "--setting-sources", "user",
      "--strict-mcp-config",
      ...(access === "edit"
        // Shell commands still need an --allowedTools rule from the operator.
        ? ["--permission-mode", "acceptEdits", "--tools", "Read,Glob,Grep,Edit,Write,NotebookEdit,Bash"]
        : ["--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep"]),
      ...option("--model", model),
      ...option("--max-budget-usd", maxDollars === undefined ? undefined : Math.max(0.01, maxDollars).toFixed(2)),
    ],
    read: readClaudeStream,
    isolation: { state: [".claude/.oauth_refresh.lock", ".claude/sessions", ".claude/cache", ".local/state/claude", keychain] },
    signInVariables: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  },
  {
    id: "codex",
    label: "Codex",
    command: "codex",
    homepage: "https://learn.chatgpt.com/docs/non-interactive-mode",
    promptVia: "stdin",
    streams: true,
    reports: "tokens",
    arguments: ({ access, model }) => [
      "exec",
      "--json",
      "--ephemeral",
      "--sandbox", access === "edit" ? "workspace-write" : "read-only",
      ...option("--model", model),
      "-",
    ],
    read: readCodexStream,
    isolation: "own",
  },
  openCode,
  {
    id: "antigravity",
    label: "Antigravity CLI",
    command: "agy",
    homepage: "https://antigravity.google/docs/cli/headless/",
    promptVia: "stdin",
    streams: true,
    reports: "tokens",
    arguments: ({ access, model }) => [
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--sandbox",
      "--mode", access === "edit" ? "accept-edits" : "plan",
      ...option("--model", model),
    ],
    stdin: (prompt) => `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
    read: readAntigravityStream,
    isolation: "own",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    command: "gemini",
    homepage: "https://geminicli.com/docs/cli/headless/",
    promptVia: "stdin",
    streams: true,
    reports: "tokens",
    arguments: ({ access, model }) => [
      "--output-format", "stream-json",
      "--approval-mode", access === "edit" ? "auto_edit" : "plan",
      // The checkout is new on every run, so it can never be in the trusted-folder list.
      "--skip-trust",
      ...option("--model", model),
    ],
    read: readGeminiStream,
    isolation: { state: [".gemini", keychain], settings: [".gemini/settings.json", ".gemini/GEMINI.md", ".gemini/commands", ".gemini/extensions", ".gemini/hooks", ".gemini/policies", ".gemini/skills", ".gemini/trustedFolders.json"] },
    signInVariables: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
  {
    id: "copilot",
    label: "GitHub Copilot CLI",
    command: "copilot",
    homepage: "https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference",
    promptVia: "stdin",
    streams: false,
    reports: "nothing",
    arguments: ({ access, model }) => [
      "--silent",
      "--no-ask-user",
      "--no-color",
      ...(access === "edit" ? ["--allow-tool=write"] : ["--deny-tool=write,shell"]),
      ...(model === undefined ? [] : [`--model=${model}`]),
    ],
    read: readPlainText,
    isolation: { state: [".copilot", keychain], settings: [".copilot/mcp-config.json", ".copilot/agents", ".copilot/hooks", ".copilot/skills", ".copilot/copilot-instructions.md"] },
    signInVariables: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
  },
  {
    id: "qwen",
    label: "Qwen Code",
    command: "qwen",
    homepage: "https://qwenlm.github.io/qwen-code-docs/en/users/features/headless/",
    promptVia: "stdin",
    streams: true,
    reports: "tokens",
    arguments: ({ access, model }) => [
      "--output-format", "stream-json",
      "--approval-mode", access === "edit" ? "auto-edit" : "plan",
      ...option("--model", model),
    ],
    read: readClaudeStream,
    isolation: { state: [".qwen"], settings: [".qwen/settings.json", ".qwen/QWEN.md", ".qwen/agents", ".qwen/commands", ".qwen/extensions", ".qwen/hooks", ".qwen/skills", ".qwen/trustedFolders.json"] },
  },
  {
    // Cursor's CLI became Grok Build. Its installer now sets up this command.
    id: "grok",
    label: "Grok Build (Cursor)",
    command: "grok",
    homepage: "https://docs.grok.com/build/cli/headless-scripting",
    promptVia: "stdin",
    streams: false,
    reports: "nothing",
    arguments: ({ access, model }) => [
      "--no-auto-update",
      "--output-format", "plain",
      // Everything that is not allowed here is refused without a question nobody could answer.
      "--permission-mode", "dontAsk",
      "--allow", "Read",
      "--allow", "Grep",
      ...(access === "edit" ? ["--allow", "Edit"] : []),
      ...option("--model", model),
      "-p",
    ],
    read: readPlainText,
    isolation: { state: [".grok", keychain], settings: [".grok/config.toml", ".grok/agents", ".grok/hooks", ".grok/plugins", ".grok/skills"] },
  },
  {
    id: "aider",
    label: "Aider",
    command: "aider",
    homepage: "https://aider.chat/docs/scripting.html",
    promptVia: "argument",
    streams: false,
    reports: "nothing",
    arguments: ({ access, prompt, model }) => [
      "--yes-always",
      // Sisyphus records the work itself, and Aider's own files must not end up in it.
      "--no-auto-commits",
      "--no-dirty-commits",
      "--no-gitignore",
      "--chat-history-file", devNull,
      "--input-history-file", devNull,
      "--no-pretty",
      "--no-stream",
      "--no-check-update",
      "--no-show-release-notes",
      "--no-suggest-shell-commands",
      "--no-detect-urls",
      ...(access === "read-only" ? ["--chat-mode", "ask", "--dry-run"] : []),
      ...option("--model", model),
      "--message", prompt,
    ],
    read: readPlainText,
    isolation: { state: [".aider"] },
  },
];

const OutputFormatSchema = z.enum(["text", "claude", "codex", "opencode", "gemini", "antigravity"]);
const readers: Readonly<Record<z.infer<typeof OutputFormatSchema>, AgentConnection["read"]>> = {
  text: readPlainText,
  claude: readClaudeStream,
  codex: readCodexStream,
  opencode: readOpenCodeStream,
  gemini: readGeminiStream,
  antigravity: readAntigravityStream,
};

const CustomConnectionSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/u, "Use lower-case letters, digits and hyphens."),
    label: z.string().trim().min(1).max(80).optional(),
    command: z.string().trim().min(1).max(500),
    /** `{prompt}`, `{directory}` and `{model}` are replaced. An argument that needs a model that is not set is left out. */
    arguments: z.array(z.string().max(2_000)).max(60).default([]),
    /** Used for planning and reviewing. Without it the agent gets `arguments` for those too. */
    readOnlyArguments: z.array(z.string().max(2_000)).max(60).optional(),
    output: OutputFormatSchema.default("text"),
    /** Paths in the home folder that the agent must be able to change when it runs isolated. */
    state: z.array(z.string().trim().min(1).max(300).refine((path) => !/^[/~]|(?:^|\/)\.\.(?:\/|$)/u.test(path), "Write it relative to the home folder, such as .my-agent.")).max(20).default([]),
  })
  .strict();

function customConnection(input: z.infer<typeof CustomConnectionSchema>): AgentConnection {
  const viaArgument = [...input.arguments, ...(input.readOnlyArguments ?? [])].some((argument) => argument.includes("{prompt}"));
  return {
    id: input.id,
    label: input.label ?? input.id,
    command: input.command,
    promptVia: viaArgument ? "argument" : "stdin",
    streams: input.output !== "text",
    reports: input.output === "text" ? "nothing" : input.output === "claude" || input.output === "opencode" ? "dollars" : "tokens",
    arguments: ({ access, directory, prompt, model }) => {
      const template = access === "read-only" ? input.readOnlyArguments ?? input.arguments : input.arguments;
      return template
        .filter((argument) => model !== undefined || !argument.includes("{model}"))
        // One pass, so a prompt that contains "{model}" is not changed.
        .map((argument) => argument.replaceAll(/\{(prompt|directory|model)\}/gu, (_match, name: string) =>
          name === "prompt" ? prompt : name === "directory" ? directory : model ?? ""));
    },
    read: readers[input.output],
    isolation: { state: input.state },
  };
}

export function availableConnections(custom: unknown = []): readonly AgentConnection[] {
  const parsed = z.array(CustomConnectionSchema).max(20).parse(custom).map(customConnection);
  const names = new Set<string>();
  for (const connection of parsed) {
    if (names.has(connection.id)) throw new Error(`The custom agent connection ${connection.id} is defined twice.`);
    names.add(connection.id);
  }
  // A custom entry may replace a built-in one, for example to add a wrapper or other flags.
  return [...parsed, ...builtInConnections.filter((connection) => !names.has(connection.id))];
}

/** Turns the operator's list into connections, in the order given. */
export function resolveConnections(ids: readonly string[], custom: unknown = []): readonly AgentConnection[] {
  const available = new Map(availableConnections(custom).map((connection) => [connection.id, connection]));
  return [...new Set(ids)].map((id) => {
    const connection = available.get(id);
    if (connection === undefined) {
      throw new Error(`Unknown agent connection ${id}. Choose from: ${[...available.keys()].join(", ")}.`);
    }
    return connection;
  });
}

function option(name: string, value: string | undefined): readonly string[] {
  return value === undefined ? [] : [name, value];
}
