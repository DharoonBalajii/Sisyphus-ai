import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export interface ProjectChecks {
  readonly setup: readonly string[];
  readonly verify: readonly string[];
}

const ManifestSchema = z.object({
  scripts: z.record(z.string(), z.string()).default({}),
  dependencies: z.record(z.string(), z.unknown()).default({}),
  devDependencies: z.record(z.string(), z.unknown()).default({}),
});

/** Finds the project's own test command. It only reads files and never guesses beyond them. */
export async function detectChecks(repository: string): Promise<ProjectChecks | undefined> {
  const has = (file: string): Promise<boolean> => access(join(repository, file)).then(() => true, () => false);
  const read = (file: string): Promise<string> => readFile(join(repository, file), "utf8").catch(() => "");

  const node = await nodeChecks(await read("package.json"), has);
  if (node !== undefined) return node;
  if (/^test\s*:/mu.test(await read("Makefile"))) return { setup: [], verify: ["make test"] };
  if (await has("Cargo.toml")) return { setup: [], verify: ["cargo test"] };
  if (await has("go.mod")) return { setup: [], verify: ["go test ./..."] };
  if (await has("Package.swift")) return { setup: [], verify: ["swift test"] };
  if (await has("gradlew")) return { setup: [], verify: ["./gradlew test"] };
  if (await has("pom.xml")) return { setup: [], verify: ["mvn -q test"] };
  const python = `${await read("pyproject.toml")}\n${await read("requirements-dev.txt")}\n${await read("requirements.txt")}`;
  if ((await has("pytest.ini")) || /\bpytest\b/u.test(python)) return { setup: [], verify: ["python3 -m pytest"] };
  return undefined;
}

async function nodeChecks(text: string, has: (file: string) => Promise<boolean>): Promise<ProjectChecks | undefined> {
  const manifest = ManifestSchema.safeParse(parseJson(text)).data;
  const test = manifest?.scripts.test;
  // npm init writes a test script that always fails.
  if (manifest === undefined || test === undefined || /no test specified/iu.test(test)) return undefined;
  const [install, run] = (await has("pnpm-lock.yaml"))
    ? ["pnpm install --frozen-lockfile", "pnpm"]
    : (await has("yarn.lock"))
      ? ["yarn install --frozen-lockfile", "yarn"]
      : (await has("bun.lock")) || (await has("bun.lockb"))
        ? ["bun install --frozen-lockfile", "bun run"]
        : [(await has("package-lock.json")) ? "npm ci" : "npm install", "npm run"];
  const needsPackages = Object.keys(manifest.dependencies).length + Object.keys(manifest.devDependencies).length > 0;
  return {
    setup: needsPackages ? [install] : [],
    verify: [...(manifest.scripts.typecheck === undefined ? [] : [`${run} typecheck`]), `${run} test`],
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
