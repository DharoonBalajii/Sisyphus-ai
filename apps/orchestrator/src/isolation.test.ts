import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { bubblewrapArguments, macosProfile, SystemIsolation, type Command } from "./isolation.js";

const rules = {
  directory: "/runs/one/work", temporary: "/runs/one/temporary-1", writable: ["/home/a/.agent"], fixed: ["/home/a/.agent/settings.json"],
  closed: ["/home/a/.ssh", "/home/a/.netrc", "/home/a/Documents"], closedFiles: ["/home/a/.netrc"], opened: ["/home/a/Documents/tools"], network: false,
};

test("the rules for macOS end with the most specific ones, because the last match decides", () => {
  const lines = macosProfile(rules).split("\n");
  const at = (text: string): number => lines.findIndex((line) => line.includes(text));
  assert.ok(at("(deny file-write*)") < at('"/home/a/.agent")'));
  assert.ok(at('(allow file-write* (subpath "/home/a/.agent")') < at("settings.json"));
  assert.ok(at('"/home/a/.ssh"') < at('(allow file-read* (subpath "/home/a/Documents/tools"))'));
  assert.equal(at('(allow file-read* file-write* (subpath "/runs/one/work")'), lines.length - 1);
  assert.ok(lines.includes("(deny network*)"));
  assert.ok(!macosProfile({ ...rules, network: true }).includes("(deny network*)"));
  // A quote in a folder name cannot end the text and add a rule.
  assert.match(macosProfile({ ...rules, directory: '/runs/a") (allow file-write*' }), /\/runs\/a\\"\) \(allow/u);
});

test("the mounts for Linux cover private folders before they open the working folder", () => {
  const line = bubblewrapArguments(rules).join(" ");
  assert.match(line, /--unshare-net/u);
  assert.match(line, /--tmpfs \/home\/a\/\.ssh --ro-bind \/dev\/null \/home\/a\/\.netrc --tmpfs \/home\/a\/Documents --ro-bind \/home\/a\/Documents\/tools/u);
  assert.match(line, /--bind \/home\/a\/\.agent \/home\/a\/\.agent --ro-bind \/home\/a\/\.agent\/settings\.json/u);
  assert.match(line, /--bind \/runs\/one\/work \/runs\/one\/work --bind \/runs\/one\/temporary-1 \S+ --chdir \/runs\/one\/work$/u);
  assert.doesNotMatch(bubblewrapArguments({ ...rules, network: true }).join(" "), /--unshare-net/u);
});

/** On Linux this needs bubblewrap and on macOS a process that is not in a sandbox already. */
async function open(context: TestContext): Promise<SystemIsolation | undefined> {
  try {
    return await SystemIsolation.open();
  } catch (error: unknown) {
    if (process.env.SISYPHUS_REQUIRE_ISOLATION === "1") throw error;
    context.skip(error instanceof Error ? error.message : "not available");
    return undefined;
  }
}

test("a confined program changes its own folder and nothing else", async (context) => {
  const isolation = await open(context);
  if (isolation === undefined) return;
  const root = await realpath(await mkdtemp(join(tmpdir(), "sisyphus-isolation-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const [directory, operator] = [join(root, "work"), join(root, "operator")];
  await mkdir(directory);
  await mkdir(operator);
  await writeFile(join(operator, ".env"), "SECRET=1");
  const shell = (script: string, network = false) => {
    const command: Command = { executable: "/bin/sh", arguments: ["-c", script], environment: { ...process.env, SSH_AUTH_SOCK: "/tmp/agent.sock" } };
    return isolation.confine(command, { directory, network, closed: [operator] }, (inside) => new Promise<{ failed: boolean; output: string }>((resolve) => {
      execFile(inside.executable, [...inside.arguments], { cwd: directory, env: inside.environment, timeout: 20_000 }, (error, stdout, stderr) => {
        resolve({ failed: error !== null, output: stdout + stderr });
      });
    }));
  };
  assert.deepEqual(await shell('echo hello > a.txt && echo t > "$TMPDIR/t" && cat a.txt "$TMPDIR/t"'), { failed: false, output: "hello\nt\n" });
  assert.equal((await shell(`echo no > "${root}/outside.txt"`)).failed, true);
  assert.equal((await shell(`echo no > "${homedir()}/sisyphus-isolation-test.txt"`)).failed, true);
  const secret = await shell(`cat "${operator}/.env"`);
  assert.equal(secret.failed, true);
  assert.doesNotMatch(secret.output, /SECRET/u);
  assert.equal((await shell('test -z "$SSH_AUTH_SOCK"')).failed, false);
  // Neither another program nor the internet can be reached. The computer itself can, for tests with a server.
  assert.equal((await shell(`kill -0 ${process.pid}`)).failed, true);
  const connect = (host: string, port: number | string): string =>
    `"${process.execPath}" -e 'const n=require("node:net");const c=n.connect(${port},"${host}");c.on("connect",()=>process.exit(0));c.on("error",(e)=>{console.log(e.code);process.exit(1)})'`;
  assert.match((await shell(connect("1.1.1.1", 443))).output, /EPERM|ENETUNREACH|EACCES/u);
  const local = `"${process.execPath}" -e 'const h=require("node:http");const s=h.createServer((q,r)=>r.end("hi")).listen(0,"127.0.0.1",()=>fetch("http://127.0.0.1:"+s.address().port).then((r)=>r.text()).then((t)=>{console.log(t);process.exit(0)}))'`;
  assert.deepEqual(await shell(local), { failed: false, output: "hi\n" });
  assert.deepEqual((await readdir(root)).sort(), ["operator", "work"]);
});
