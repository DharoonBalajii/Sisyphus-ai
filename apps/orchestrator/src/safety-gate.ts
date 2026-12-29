import { lstat, readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { z } from "zod";

const PackageJsonSchema = z
  .object({
    scripts: z.record(z.string(), z.string()).optional(),
    dependencies: z.record(z.string(), z.string()).optional(),
    devDependencies: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export type SafetyFinding = {
  category: "dependency" | "script" | "secret" | "filesystem" | "network" | "source";
  severity: "warning" | "critical";
  detail: string;
};

export type SafetyReport = {
  passed: boolean;
  findings: readonly SafetyFinding[];
  packageManager: "npm" | "pnpm" | "none";
  executionPlan: "package" | "static-site";
  commands: {
    build: boolean;
    dev: boolean;
    test: boolean;
    lint: boolean;
  };
};

const allowedScripts = new Set(["build", "dev", "test", "test:e2e", "lint", "typecheck"]);
const forbiddenScriptPattern = /(?:^|\s)(?:rm|del|rmdir|curl|wget|powershell|cmd|bash|sh|chmod|chown|sudo|docker|git)\b|[;&|`]|\$\(|>\s*\S/iu;
const credentialPattern = /\b(?:AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,}|gh[oprsu]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{20,}|AIza[A-Za-z0-9_-]{35}|sb_publishable_[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/u;
// A module can be loaded by `from`, a bare `import`, `import()` or `require()`.
const moduleReference = String.raw`(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["'\x60]`;
const unsafeSourcePattern = new RegExp(
  String.raw`node:child_process|${moduleReference}child_process\b|\beval\s*\(|\bFunction\s*\(|process\.binding\s*\(`,
  "u",
);
const hostFilesystemPattern = new RegExp(String.raw`node:fs|${moduleReference}fs(?:\/promises)?["'\x60]`, "u");
const outboundNetworkPattern = new RegExp(String.raw`node:https?|${moduleReference}https?["'\x60]`, "u");

export async function scanWorkspace(workspace: string): Promise<SafetyReport> {
  const findings: SafetyFinding[] = [];
  const files = await sourceFiles(workspace, findings);
  const packageJsonPath = join(workspace, "package.json");
  if (!files.includes("package.json")) {
    await inspectSources(workspace, files, findings);
    if (!isStaticSite(files)) {
      findings.push({
        category: "dependency",
        severity: "critical",
        detail: "The generated project has neither package.json nor a static index.html entry point, so Sisyphus cannot determine a safe execution plan.",
      });
    }
    return {
      passed: !findings.some((finding) => finding.severity === "critical"),
      findings,
      packageManager: "none",
      executionPlan: "static-site",
      commands: { build: false, dev: false, test: false, lint: false },
    };
  }

  const manifest = PackageJsonSchema.safeParse(
    parseJson(await readFile(packageJsonPath, "utf8")),
  );
  if (!manifest.success) {
    findings.push({
      category: "dependency",
      severity: "critical",
      detail: "package.json is not a valid manifest for the sandbox policy.",
    });
  } else {
    inspectManifest(manifest.data, findings);
  }

  const hasPnpm = files.includes("pnpm-lock.yaml");
  const hasNpm = files.includes("package-lock.json");
  const dependencyFreeStaticProject =
    manifest.success && isDependencyFreeStaticManifest(manifest.data);
  if (dependencyFreeStaticProject && !isStaticSite(files)) {
    findings.push({
      category: "dependency",
      severity: "critical",
      detail: "A dependency-free static project must include index.html as its safe entry point.",
    });
  }
  if (hasPnpm === hasNpm && !dependencyFreeStaticProject) {
    findings.push({
      category: "dependency",
      severity: "critical",
      detail: "Exactly one supported lockfile (pnpm-lock.yaml or package-lock.json) is required.",
    });
  }
  await inspectSources(workspace, files, findings);
  const scripts = manifest.success ? manifest.data.scripts ?? {} : {};
  return {
    passed: !findings.some((finding) => finding.severity === "critical"),
    findings,
    packageManager: hasPnpm ? "pnpm" : "npm",
    executionPlan: dependencyFreeStaticProject ? "static-site" : "package",
    commands: {
      build: scripts.build !== undefined,
      dev: scripts.dev !== undefined,
      test: scripts.test !== undefined,
      lint: scripts.lint !== undefined || scripts.typecheck !== undefined,
    },
  };
}

function isStaticSite(files: readonly string[]): boolean {
  return files.includes("index.html");
}

async function inspectSources(
  workspace: string,
  files: readonly string[],
  findings: SafetyFinding[],
): Promise<void> {
  for (const file of files) {
    const content = await readFile(join(workspace, file), "utf8");
    if (file === "package.json") {
      // The manifest has its own policy; it still must not carry a credential.
      if (credentialPattern.test(content)) findings.push(credentialFinding(file));
      continue;
    }
    inspectSource(file, content, findings);
  }
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isDependencyFreeStaticManifest(manifest: z.infer<typeof PackageJsonSchema>): boolean {
  return (
    Object.keys(manifest.scripts ?? {}).length === 0 &&
    Object.keys(manifest.dependencies ?? {}).length === 0 &&
    Object.keys(manifest.devDependencies ?? {}).length === 0
  );
}

function inspectManifest(
  manifest: z.infer<typeof PackageJsonSchema>,
  findings: SafetyFinding[],
): void {
  for (const [name, script] of Object.entries(manifest.scripts ?? {})) {
    if (!allowedScripts.has(name)) {
      findings.push({
        category: "script",
        severity: "critical",
        detail: `The ${name} lifecycle script is not allowed in the generated sandbox project.`,
      });
      continue;
    }
    if (forbiddenScriptPattern.test(script)) {
      findings.push({
        category: "script",
        severity: "critical",
        detail: `The ${name} script contains a forbidden command form.`,
      });
    }
  }
  for (const version of Object.values({
    ...(manifest.dependencies ?? {}),
    ...(manifest.devDependencies ?? {}),
  })) {
    if (/^(?:file:|git\+|https?:|github:|gitlab:)/iu.test(version)) {
      findings.push({
        category: "dependency",
        severity: "critical",
        detail: "Dependencies must resolve from the configured package registry, not local paths or arbitrary Git/HTTP sources.",
      });
      break;
    }
  }
}

export function looksLikeCredential(text: string): boolean {
  return credentialPattern.test(text);
}

function credentialFinding(file: string): SafetyFinding {
  return {
    category: "secret",
    severity: "critical",
    detail: `Credential-shaped content was found in ${file}.`,
  };
}

/**
 * Checks only what the agents changed in a repository the operator already owns. Process,
 * filesystem and network use are normal there, so they are reported rather than blocked.
 */
export async function scanChangedFiles(
  workspace: string,
  changedFiles: readonly string[],
): Promise<Pick<SafetyReport, "passed" | "findings">> {
  const findings: SafetyFinding[] = [];
  for (const file of changedFiles) {
    if (file === ".git" || file.startsWith(".git/") || file === ".sisyphus" || file.startsWith(".sisyphus/")) {
      findings.push({ category: "source", severity: "critical", detail: `Agents may not change the control path ${file}.` });
      continue;
    }
    if (/(?:^|\/)\.env(?:\.(?!example$|sample$|template$)[^/]+)?$/iu.test(file)) {
      findings.push({ category: "secret", severity: "critical", detail: `Agents may not change the environment file ${file}.` });
      continue;
    }
    const target = join(workspace, file);
    const metadata = await lstat(target).catch(() => undefined);
    if (metadata === undefined) continue;
    if (metadata.isSymbolicLink()) {
      findings.push({ category: "filesystem", severity: "critical", detail: `Agents may not add symbolic links (${file}).` });
      continue;
    }
    if (!metadata.isFile() || metadata.size > 5_000_000) continue;
    const content = await readFile(target, "utf8");
    if (credentialPattern.test(content)) findings.push(credentialFinding(file));
    if (unsafeSourcePattern.test(content)) {
      findings.push({ category: "source", severity: "warning", detail: `Process execution or dynamic evaluation appears in ${file}.` });
    }
  }
  return { passed: !findings.some((finding) => finding.severity === "critical"), findings };
}

function inspectSource(file: string, content: string, findings: SafetyFinding[]): void {
  if (file === ".sisyphus" || file.startsWith(".sisyphus/")) {
    findings.push({
      category: "source",
      severity: "critical",
      detail: "The .sisyphus control directory is reserved for the trusted sandbox runner.",
    });
  }
  if (credentialPattern.test(content)) {
    findings.push(credentialFinding(file));
  }
  if (unsafeSourcePattern.test(content)) {
    findings.push({
      category: "source",
      severity: "critical",
      detail: `Unsafe process execution or dynamic evaluation was found in ${file}.`,
    });
  }
  if (hostFilesystemPattern.test(content)) {
    findings.push({
      category: "filesystem",
      severity: "critical",
      detail: `Host filesystem access was found in ${file}.`,
    });
  }
  if (outboundNetworkPattern.test(content)) {
    findings.push({
      category: "network",
      severity: "warning",
      detail: `Outbound network code was found in ${file}; CodeBuild egress must remain registry-only for the MVP.`,
    });
  }
}

async function sourceFiles(root: string, findings: SafetyFinding[]): Promise<string[]> {
  const output: string[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      // The archive leaves out these folders only at the root. A nested build/ or dist/
      // folder ships with the project, so it has to be scanned.
      if (entry.name === ".git") continue;
      if (directory === root && ["node_modules", "dist", "build", ".next"].includes(entry.name)) continue;
      const absolutePath = join(directory, entry.name);
      const relativePath = relative(root, absolutePath).replaceAll("\\", "/");
      const metadata = await lstat(absolutePath);
      if (metadata.isSymbolicLink()) {
        findings.push({
          category: "filesystem",
          severity: "critical",
          detail: `Symbolic links are not allowed (${relativePath}).`,
        });
        continue;
      }
      if (metadata.isDirectory()) {
        await visit(absolutePath);
        continue;
      }
      if (!metadata.isFile()) continue;
      if (metadata.size > 1_000_000) {
        findings.push({
          category: "source",
          severity: "critical",
          detail: `A generated source file exceeds the 1 MB policy limit (${relativePath}).`,
        });
        continue;
      }
      output.push(relativePath);
    }
  }
  await visit(root);
  return output;
}
