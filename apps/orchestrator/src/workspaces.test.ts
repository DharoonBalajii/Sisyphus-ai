import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentPatchProposal } from "@sisyphus/domain";
import { WorkspaceManager } from "./workspaces.js";

async function setup(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sisyphus-workspaces-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const manager = new WorkspaceManager(join(root, "work"), join(root, "archive"));
  const task = await manager.createTaskWorkspace("task-1");
  const apply = (assignmentId: string, files: Record<string, string>, options: { baseCommit?: string; deletedPaths?: string[] } = {}) =>
    manager.applyAgentProposal({
      task,
      assignmentId,
      role: "frontend engineer",
      iteration: 1,
      ...(options.baseCommit === undefined ? {} : { baseCommit: options.baseCommit }),
      proposal: {
        safeActivity: "editing-files",
        safeActivityDetail: "x",
        summary: "x",
        files: Object.entries(files).map(([path, content]) => ({ path, content })),
        ...(options.deletedPaths === undefined ? {} : { deletedPaths: options.deletedPaths }),
      } satisfies AgentPatchProposal,
    });
  return { root, manager, task, apply };
}

test("accepts framework route names, deletions and an answer that changes nothing", async (context) => {
  const { manager, task, apply } = await setup(context);
  const first = await apply("a", { "app/(shop)/[slug]/page.tsx": "one", "old.txt": "old" });
  const second = await apply("b", { "app/(shop)/[slug]/page.tsx": "one" }, { baseCommit: first.commitId, deletedPaths: ["old.txt"] });
  const merged = await manager.integrate({ task, branches: [second.branch] });
  assert.equal(merged.kind, "integrated");
  assert.deepEqual(await manager.changedSinceBase(task, second.commitId), ["app/(shop)/[slug]/page.tsx"]);
  await apply("c", { "app/(shop)/[slug]/page.tsx": "one" }, { baseCommit: second.commitId });
});

test("rejects ignored files instead of dropping them, and paths that reach Git's own folder", async (context) => {
  const { apply } = await setup(context);
  await assert.rejects(apply("a", { "dist/app.js": "x" }), /ignores dist\/app\.js/u);
  await assert.rejects(apply("b", { "sub/.git/hooks/post-checkout": "x" }), /safe relative paths/u);
  await assert.rejects(apply("c", { "../outside.txt": "x" }), /safe relative paths/u);
});

test("reports the real conflict text", async (context) => {
  const { manager, task, apply } = await setup(context);
  const one = await apply("a", { "page.html": "from one\n" });
  const two = await apply("b", { "page.html": "from two\n" });
  const result = await manager.integrate({ task, branches: [one.branch, two.branch] });
  assert.equal(result.kind, "conflict");
  if (result.kind !== "conflict") return;
  assert.deepEqual(result.conflictingFiles, ["page.html"]);
  assert.match(result.detail, /from one[\s\S]*from two/u);
});

test("combines pure additions and refuses everything that needs judgement", async (context) => {
  const { manager, task, apply } = await setup(context);
  const start = await apply("start", {
    "routes.ts": "a\nb\n", "package.json": '{\n  "x": 1\n}\n', "deps.lock": "a\n", "marks.md": "a\nb\n",
  });
  const merge = async (name: string, path: string, left: string, right: string) => {
    const one = await apply(`${name}1`, { [path]: left }, { baseCommit: start.commitId });
    const two = await apply(`${name}2`, { [path]: right }, { baseCommit: start.commitId });
    const result = await manager.integrate({ task, branches: [one.branch, two.branch], baseCommit: start.commitId, combineAdditions: true });
    return result.kind === "conflict" ? result.kind : readFile(join(result.workspace, path), "utf8");
  };
  const block = (name: string): string => `function ${name}() {\n}\n`;
  assert.equal(await merge("add", "routes.ts", `a\n${block("one")}b\n`, `a\n${block("two")}b\n`), `a\n${block("one")}${block("two")}b\n`);
  assert.equal(await merge("change", "routes.ts", "a\nleft\n", "a\nright\n"), "conflict");
  assert.equal(await merge("delete", "routes.ts", "a\n", "a\nb2\n"), "conflict");
  assert.equal(await merge("same", "routes.ts", "a\nimport x\none\nb\n", "a\nimport x\ntwo\nb\n"), "conflict");
  assert.equal(await merge("lock", "deps.lock", "a\none\n", "a\ntwo\n"), "conflict");
  assert.equal(await merge("json", "package.json", '{\n  "x": 1,\n  "y": 2\n}\n', '{\n  "x": 1,\n  "z": 3\n}\n'), "conflict");
  assert.equal(await merge("marks", "marks.md", "a\n=======\nb\n", "a\ntwo\nb\n"), "conflict");
});

test("takes one agent's merged work out again and keeps its neighbours' lines", async (context) => {
  const { manager, task, apply } = await setup(context);
  const start = await apply("start", { "routes.txt": "home\n" });
  const work = await Promise.all(["one", "two", "three"].map((name) =>
    apply(name, { [`${name}.txt`]: name, "routes.txt": `home\n${name}\n` }, { baseCommit: start.commitId })));
  const merged = await manager.integrate({
    task, branches: work.map(({ branch }) => branch), baseCommit: start.commitId, combineAdditions: true,
  });
  assert.equal(merged.kind, "integrated");
  if (merged.kind !== "integrated") return;
  assert.deepEqual(merged.combinedFiles, ["routes.txt"]);
  const rest = await manager.withoutAssignments({ task, commitId: merged.commitId, assignmentIds: ["two"] });
  assert.ok(rest);
  assert.equal(await readFile(join(rest.workspace, "routes.txt"), "utf8"), "home\none\nthree\n");
  assert.deepEqual((await readdir(rest.workspace)).filter((name) => name.endsWith(".txt")).toSorted(), ["one.txt", "routes.txt", "three.txt"]);

  const later = await apply("later", { "two.txt": "rewritten" }, { baseCommit: merged.commitId });
  const all = await manager.integrate({ task, branches: [later.branch], baseCommit: merged.commitId });
  assert.equal(await manager.withoutAssignments({ task, commitId: all.kind === "integrated" ? all.commitId : "", assignmentIds: ["two"] }), undefined);
});

test("collects edits, deletions and commits an agent made itself, and keeps agents apart", async (context) => {
  const { manager, task, apply } = await setup(context);
  const base = await apply("a", { "keep.txt": "1", "drop.txt": "1" });
  const checkout = await manager.openAgentCheckout({ task, baseCommit: base.commitId });
  const other = await manager.openAgentCheckout({ task, baseCommit: base.commitId });
  assert.equal(execFileSync("git", ["-C", checkout.directory, "remote"], { encoding: "utf8" }), "");
  await writeFile(join(checkout.directory, "keep.txt"), "2");
  execFileSync("git", ["-C", checkout.directory, "-c", "user.name=a", "-c", "user.email=a@example.invalid", "commit", "-qam", "own commit"]);
  await unlink(join(checkout.directory, "drop.txt"));
  await mkdir(join(checkout.directory, "new folder"));
  await writeFile(join(checkout.directory, "new folder", "image.bin"), Buffer.from([0, 1, 2]));
  const change = await manager.collectAgentCheckout(checkout);
  assert.deepEqual([...change.changedPaths].sort(), ["keep.txt", "new folder/image.bin"]);
  assert.deepEqual(change.deletedPaths, ["drop.txt"]);
  assert.deepEqual(change.files.map((file) => file.path), ["keep.txt"]);
  assert.deepEqual((await readdir(other.directory)).filter((name) => name === "new folder"), []);
  await symlink("/etc/hosts", join(other.directory, "link"));
  await assert.rejects(manager.collectAgentCheckout(other), /symbolic links/u);
  await checkout.dispose();
  await assert.rejects(readdir(checkout.directory));
});

test("never runs Git settings an agent planted, and refuses a nested repository", async (context) => {
  const { root, manager, task } = await setup(context);
  const planted = join(root, "planted");
  const checkout = await manager.openAgentCheckout({ task });
  execFileSync("git", ["-C", checkout.directory, "config", "core.fsmonitor", `touch ${planted}; false`]);
  execFileSync("git", ["-C", checkout.directory, "config", "filter.x.clean", `touch ${planted}; cat`]);
  await writeFile(join(checkout.directory, ".gitattributes"), "*.txt filter=x\n");
  await writeFile(join(checkout.directory, "a.txt"), "a");
  await manager.collectAgentCheckout(checkout);
  await assert.rejects(readFile(planted), "a planted command ran");

  const redirected = await manager.openAgentCheckout({ task });
  const elsewhere = join(root, "elsewhere");
  execFileSync("git", ["clone", "-q", "--bare", redirected.directory, elsewhere]);
  execFileSync("git", ["-C", elsewhere, "config", "filter.x.clean", `touch ${planted}; cat`]);
  await writeFile(join(redirected.directory, ".git", "commondir"), elsewhere);
  await writeFile(join(redirected.directory, ".gitattributes"), "*.txt filter=x\n");
  await writeFile(join(redirected.directory, "a.txt"), "a");
  await manager.collectAgentCheckout(redirected).catch(() => undefined);
  await assert.rejects(readFile(planted), "a command from a redirected folder ran");

  const nested = await manager.openAgentCheckout({ task });
  execFileSync("git", ["init", "-q", join(nested.directory, "inner")]);
  execFileSync("git", ["-C", join(nested.directory, "inner"), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"]);
  await assert.rejects(manager.collectAgentCheckout(nested), /Git repository inside the project \(inner\)/u);
});

test("ignores the operator's Git hooks and never replaces a branch", async (context) => {
  const { root, manager } = await setup(context);
  const source = join(root, "source");
  const git = (...args: string[]): string => execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  await writeFile(join(source, "a.txt"), "a");
  git("add", "-A");
  git("commit", "-qm", "base");
  await writeFile(join(source, ".git", "hooks", "reference-transaction"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const task = await manager.createTaskWorkspace("task-2", { repository: source });
  const deliver = () => manager.deliver({ task, commitId: task.baseCommit, branch: "sisyphus/x", summary: "Result" });
  assert.equal((await deliver()).branch, "sisyphus/x");
  const kept = git("rev-parse", "sisyphus/x");
  assert.equal((await deliver()).branch, "sisyphus/x-2");
  assert.equal(git("rev-parse", "sisyphus/x"), kept);
  await assert.rejects(manager.createTaskWorkspace("task-3", { repository: source, baseRef: "--upload-pack=x" }), /no commit/u);
});

test("names the files that did not fit instead of hiding them", async (context) => {
  const { manager, task, apply } = await setup(context);
  const change = await apply("a", { "big.txt": "x".repeat(70_000), Dockerfile: "FROM node\n", "checkout.ts": "export {};\n" });
  const merged = await manager.integrate({ task, branches: [change.branch] });
  if (merged.kind !== "integrated") throw new Error("Expected a clean merge.");
  const files = await manager.readProjectContext(merged.workspace, { query: "Build the checkout flow" });
  assert.equal(files[0]?.path, "checkout.ts");
  assert.ok(files.some((file) => file.path === "Dockerfile"));
  assert.match(files.at(-1)?.content ?? "", /big\.txt/u);
});

test("never looks into a submodule an agent has filled with its own settings", async (context) => {
  const { root, manager } = await setup(context);
  const planted = join(root, "planted");
  const git = (directory: string, ...args: string[]): string =>
    execFileSync("git", ["-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  const source = join(root, "source");
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  git(source, "commit", "-q", "--allow-empty", "-m", "base");
  git(source, "update-index", "--add", "--cacheinfo", `160000,${git(source, "rev-parse", "HEAD")},library`);
  git(source, "commit", "-qm", "submodule");
  const task = await manager.createTaskWorkspace("task-2", { repository: source });
  const checkout = await manager.openAgentCheckout({ task });
  const library = join(checkout.directory, "library");
  execFileSync("git", ["init", "-q", library]);
  git(library, "commit", "-q", "--allow-empty", "-m", "x");
  git(library, "config", "core.fsmonitor", `touch ${planted}; false`);
  await writeFile(join(checkout.directory, "b.txt"), "b");
  assert.deepEqual((await manager.collectAgentCheckout(checkout)).changedPaths, ["b.txt"]);
  await assert.rejects(readFile(planted), "a command from the submodule ran");
});

test("never writes or deletes through a symbolic link", async (context) => {
  const { root, manager } = await setup(context);
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "own.txt"), "own");
  const source = join(root, "source");
  const git = (...args: string[]): string => execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  await symlink(outside, join(source, "shared"));
  git("add", "-A");
  git("commit", "-qm", "base");
  const task = await manager.createTaskWorkspace("task-2", { repository: source });
  const apply = (files: { path: string; content: string }[], deletedPaths: string[] = []) => manager.applyAgentProposal({
    task, assignmentId: "a", role: "backend", iteration: 1,
    proposal: { safeActivity: "editing-files", safeActivityDetail: "x", summary: "x", files, deletedPaths },
  });
  await assert.rejects(apply([{ path: "shared/own.txt", content: "changed" }]), /symbolic link/u);
  await assert.rejects(apply([{ path: "a.txt", content: "a" }], ["shared/own.txt"]), /symbolic link/u);
  assert.equal(await readFile(join(outside, "own.txt"), "utf8"), "own");
  assert.deepEqual((await apply([{ path: "a.txt", content: "a" }], ["shared"])).filesChanged, ["a.txt", "shared"]);
});

test("does not combine files in another encoding, or JSON in which one entry would hide the other", async (context) => {
  const { root, manager } = await setup(context);
  const source = join(root, "source");
  const git = (...args: string[]): string => execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  const latin = Buffer.from("# caf\u00e9\nend\n", "latin1");
  await writeFile(join(source, "latin.txt"), latin);
  await writeFile(join(source, "package.json"), '{\n  "dependencies": {\n    "a": "1",\n    "z": "1"\n  }\n}\n');
  git("add", "-A");
  git("commit", "-qm", "base");
  const task = await manager.createTaskWorkspace("task-2", { repository: source });
  const both = async (path: string, first: string | Buffer, second: string | Buffer) => {
    const branches: string[] = [];
    for (const [index, content] of [first, second].entries()) {
      const checkout = await manager.openAgentCheckout({ task });
      await writeFile(join(checkout.directory, path), content);
      const change = await manager.collectAgentCheckout(checkout);
      branches.push((await manager.applyAgentProposal({
        task, assignmentId: `${path.replace(".", "-")}-${index}`, role: "backend", iteration: 1,
        proposal: { safeActivity: "editing-files", safeActivityDetail: "x", summary: "x", files: [] },
        checkout: { directory: checkout.directory, commitId: change.commitId, changedPaths: change.changedPaths },
      })).branch);
    }
    return (await manager.integrate({ task, branches, combineAdditions: true })).kind;
  };
  const latinWith = (line: string): Buffer => Buffer.concat([latin.subarray(0, 7), Buffer.from(line), latin.subarray(7)]);
  assert.equal(await both("latin.txt", latinWith("one\n"), latinWith("two\n")), "conflict");
  const json = (entry: string): string => `{\n  "dependencies": {\n    "a": "1",\n    ${entry},\n    "z": "1"\n  }\n}\n`;
  assert.equal(await both("package.json", json('"zod": "^3.0.0"'), json('"zod": "^4.0.0"')), "conflict");
  assert.equal(await both("package.json", json('"left": "1"'), json('"right": "1"')), "integrated");
});

test("works from a shallow clone, and next to a branch that is called sisyphus", async (context) => {
  const { root, manager } = await setup(context);
  const full = join(root, "full");
  const git = (directory: string, ...args: string[]): string =>
    execFileSync("git", ["-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", full]);
  for (const message of ["one", "two"]) git(full, "commit", "-q", "--allow-empty", "-m", message);
  const source = join(root, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${full}`, source]);
  git(source, "branch", "sisyphus");
  const task = await manager.createTaskWorkspace("task-2", { repository: source });
  const checkout = await manager.openAgentCheckout({ task });
  await writeFile(join(checkout.directory, "a.txt"), "a");
  const { commitId, changedPaths } = await manager.collectAgentCheckout(checkout);
  const change = await manager.applyAgentProposal({
    task, assignmentId: "a", role: "backend", iteration: 1,
    proposal: { safeActivity: "editing-files", safeActivityDetail: "x", summary: "x", files: [] },
    checkout: { directory: checkout.directory, commitId, changedPaths },
  });
  const delivery = await manager.deliver({ task, commitId: change.commitId, branch: "sisyphus/run", summary: "Result" });
  assert.equal(delivery.branch, "sisyphus-run");
  assert.equal(git(source, "show", "sisyphus-run:a.txt"), "a");
});
