import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { scanChangedFiles, scanWorkspace } from "./safety-gate.js";

async function withFiles<T>(files: Record<string, string>, run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "sisyphus-safety-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const page = { "index.html": "<html></html>" };
const token = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

test("scans nested build folders, because they ship with the project", async () => {
  const report = await withFiles({ ...page, "src/build/run.js": "require('child_process')" }, scanWorkspace);
  assert.equal(report.passed, false);
});

test("finds every way of loading a restricted module, and nothing that only looks similar", async () => {
  for (const source of ["await import('child_process')", "import 'child_process'", "import x from \"child_process\"", "import fs from 'fs/promises'", "require( `fs` )"]) {
    assert.equal((await withFiles({ ...page, "a.js": source }, scanWorkspace)).passed, false, source);
  }
  assert.equal((await withFiles({ ...page, "a.js": "import x from 'fs-friendly-name'; const evaluation = 1;" }, scanWorkspace)).passed, true);
});

test("finds a credential inside package.json", async () => {
  const report = await withFiles({ ...page, "package.json": JSON.stringify({ config: { key: token } }) }, scanWorkspace);
  assert.ok(report.findings.some((finding) => finding.category === "secret"));
});

test("in an existing repository, blocks secrets and control paths but only reports normal process use", async () => {
  await withFiles({ "run.js": "require('child_process')", "leak.js": token, ".env": "A=1", ".env.example": "A=" }, async (root) => {
    assert.equal((await scanChangedFiles(root, ["run.js", ".env.example", "deleted.js"])).passed, true);
    for (const path of ["leak.js", ".env", ".sisyphus/runner.mjs"]) {
      assert.equal((await scanChangedFiles(root, [path])).passed, false, path);
    }
  });
});
