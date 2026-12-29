import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
export const loader = import.meta.resolve("tsx");

/** A whole coding agent in a few lines: it plans, builds what the plan says, and reviews. */
const agent = `
const fs = require("node:fs");
const [mode, ...rest] = process.argv.slice(2);
if (mode === "--version") { console.log("bench 1.0"); process.exit(0); }
const prompt = fs.readFileSync(0, "utf8");
try { fs.appendFileSync(process.env.AGENT_LOG, JSON.stringify({ mode, prompt, secret: process.env.SISYPHUS_ORCHESTRATOR_TOKEN }) + "\\n"); } catch { /* An isolated agent cannot reach the log. */ }
if (mode === "read" && prompt.includes("HR planner")) {
  console.log("Here is the plan:\\n" + JSON.stringify({ specification: "Two files.", requirements: [
    { id: "REQ-01", title: "Write greeting.txt", acceptanceCriteria: ["greeting.txt says hello"], specialistRole: "backend" },
    { id: "REQ-02", title: "Write page.txt", acceptanceCriteria: ["page.txt repeats greeting.txt"], specialistRole: "frontend", dependsOn: ["REQ-01"] },
    { id: "REQ-03", title: "Check both files", acceptanceCriteria: ["Both files agree"], specialistRole: "qa tester" },
  ] }));
} else if (mode === "read") {
  const agree = fs.readFileSync("greeting.txt", "utf8") === fs.readFileSync("page.txt", "utf8");
  console.log(JSON.stringify({ report: "Read both files.", verification: agree ? { verdict: "passed", findings: [] } : { verdict: "failed", findings: [{ requirementId: "REQ-02", criterion: "agree", evidence: "page.txt:1", correction: "copy it" }] } }));
} else if (prompt.includes("REQ-01:")) {
  fs.writeFileSync("greeting.txt", "hello\\n");
} else if (fs.existsSync(process.env.AGENT_LOG + ".hang")) {
  fs.writeFileSync(process.env.AGENT_LOG + ".hanging", String(process.pid));
  setInterval(() => {}, 1000);
} else {
  fs.writeFileSync("page.txt", fs.readFileSync("greeting.txt", "utf8"));
}
`;

export async function commandFixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sisyphus-command-"));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const repository = join(root, "project");
  const log = join(root, "calls.jsonl");
  const script = join(root, "agent.cjs");
  await writeFile(script, agent);
  await writeFile(log, "");
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  await writeFile(join(repository, "README.md"), "project\n");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", repository, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("add", "-A");
  git("commit", "-qm", "base");
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    INIT_CWD: root,
    SISYPHUS_HOME: join(root, "state"),
    AGENT_LOG: log,
    SISYPHUS_ORCHESTRATOR_TOKEN: "do-not-leak",
    SISYPHUS_AGENT_ENV_PASSTHROUGH: "AGENT_LOG",
    SISYPHUS_AGENT_CUSTOM_CONNECTIONS: JSON.stringify([
      { id: "bench", command: process.execPath, arguments: [script, "edit"], readOnlyArguments: [script, "read"] },
    ]),
  };
  const run = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, ["--import", loader, cli, ...args], { env: environment }, (_error, stdout, stderr) => {
      resolve({ code: child.exitCode ?? -1, stdout, stderr });
    });
  });
  const calls = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { mode: string; prompt: string; secret?: string });
  return { root, environment, run, git, calls };
}
