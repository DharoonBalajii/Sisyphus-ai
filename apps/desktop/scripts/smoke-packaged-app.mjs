/**
 * Starts the packaged app the way a person would and lets it finish one run with a stand-in agent:
 * the window opens, the form is filled in, the plan is shown and accepted, and the result arrives as
 * a branch. It works on Windows, macOS and Linux and changes nothing outside a temporary folder.
 *
 *   node scripts/smoke-packaged-app.mjs [--app PATH] [--screenshot FILE.png]
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { app: { type: "string" }, screenshot: { type: "string" } } });
const output = resolve(import.meta.dirname, "..", "release");

async function packagedApp() {
  if (values.app !== undefined) return resolve(values.app);
  if (process.platform === "win32") return join(output, "win-unpacked", "Sisyphus.exe");
  if (process.platform === "linux") return join(output, "linux-unpacked", "sisyphus");
  const folder = (await readdir(output)).find((name) => name.startsWith("mac"));
  if (folder === undefined) throw new Error("Build the app first with: pnpm package:dir");
  return join(output, folder, "Sisyphus.app", "Contents", "MacOS", "Sisyphus");
}

async function until(what, read, seconds = 30) {
  const end = Date.now() + seconds * 1_000;
  let problem;
  while (Date.now() < end) {
    try {
      const value = await Promise.race([
        read(),
        new Promise((_done, late) => setTimeout(() => late(new Error("No answer within 5 seconds.")), 5_000).unref()),
      ]);
      if (value) return value;
    } catch (error) {
      problem = error;
    }
    await new Promise((next) => setTimeout(next, 200));
  }
  throw new Error(`Waited ${seconds} seconds for ${what}.`, { cause: problem });
}

/** Speaks the DevTools protocol, which every Electron app has, so no test framework is needed. */
async function connect(port) {
  const page = await until("the window", async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return targets.find((target) => target.type === "page");
  });
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((open, fail) => {
    socket.addEventListener("open", open, { once: true });
    socket.addEventListener("error", () => fail(new Error("The window could not be reached.")), { once: true });
  });
  const waiting = new Map();
  let last = 0;
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const settle = waiting.get(id);
    waiting.delete(id);
    if (error === undefined) settle?.resolve(result);
    else settle?.reject(new Error(error.message));
  });
  const send = (method, params = {}) => new Promise((resolveSent, reject) => {
    last += 1;
    waiting.set(last, { resolve: resolveSent, reject });
    socket.send(JSON.stringify({ id: last, method, params }));
  });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails !== undefined) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  return { send, evaluate };
}

const root = await mkdtemp(join(tmpdir(), "sisyphus-smoke-"));
const project = join(root, "a project");
const profile = join(root, "profile");
let child;
let said = "";
try {
  execFileSync("git", ["init", "-q", "-b", "main", project]);
  await writeFile(join(project, "README.md"), "project\n");
  const git = (...args) => execFileSync("git", ["-C", project, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("add", "-A");
  git("commit", "-qm", "start");
  const agent = join(root, "agent.cjs");
  await writeFile(agent, `
    const fs = require("node:fs");
    if (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }
    fs.readFileSync(0, "utf8");
    if (process.argv[2] === "edit") fs.writeFileSync("greeting.txt", "hello\\n");
    else console.log(JSON.stringify({ specification: "Add one file.", requirements: [
      { id: "REQ-01", title: "Write the greeting", acceptanceCriteria: ["It says hello"], specialistRole: "backend", difficulty: "easy" },
    ] }));
  `);
  const settings = { agents: ["stand-in"], checks: ["git grep hello -- greeting.txt"] };
  await mkdir(profile);
  await writeFile(join(profile, "local-runs.json"), JSON.stringify({ project, settings, earlier: [] }));

  const { ELECTRON_RUN_AS_NODE: _node, ...environment } = process.env;
  // A new build is a stranger to the keychain of macOS, which would open a dialog and wait for a person.
  const keychain = process.platform === "darwin" ? ["--use-mock-keychain"] : [];
  child = spawn(await packagedApp(), ["--remote-debugging-port=0", `--user-data-dir=${profile}`, ...keychain], {
    env: {
      ...environment,
      SISYPHUS_HOME: join(root, "state"),
      SISYPHUS_AGENT_CUSTOM_CONNECTIONS: JSON.stringify([{
        id: "stand-in", label: "Stand-in", command: process.execPath, arguments: [agent, "edit"], readOnlyArguments: [agent, "read"],
      }]),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { said = `${said}${text}`.slice(-4_000); });
  let ended = false;
  child.once("exit", () => { ended = true; });
  child.once("error", (error) => { said += error.message; ended = true; });

  const port = await until("the app to start", async () => {
    if (ended) return -1;
    return Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
  });
  if (port === -1) throw new Error("The app ended right after it was started.");
  const { send, evaluate } = await connect(port);
  const click = (label) => `(() => {
    const button = [...document.querySelectorAll("button")].find((each) => each.textContent.trim() === ${JSON.stringify(label)});
    if (button === undefined || button.disabled) return false;
    button.click();
    return true;
  })()`;
  const headline = () => evaluate(`document.querySelector(".local-run__verdict")?.textContent ?? ""`);

  await until("the agent in the form", () => evaluate(`document.querySelector(".local-run__choice input")?.checked === true`));
  await evaluate(`(() => {
    const field = document.querySelector("textarea[maxlength]");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Add a greeting");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await until("the start button", () => evaluate(click("Start")));
  await until("the plan", async () => (await headline()) === "Waiting for your answer");
  if (values.screenshot !== undefined) {
    const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(resolve(values.screenshot), Buffer.from(data, "base64"));
  }
  await until("the answer to the plan", () => evaluate(click("Start with this plan")));
  const verdict = await until("the end of the run", () => evaluate(`document.querySelector(".local-run__verdict:not(.local-run__verdict--active)")?.textContent`));
  if (verdict !== "Passed") throw new Error(`The run ended with "${verdict}": ${await evaluate(`document.querySelector(".local-run__progress").innerText`)}`);
  const branch = git("branch", "--list", "sisyphus/*", "--format=%(refname:short)");
  if (git("show", `${branch}:greeting.txt`) !== "hello") throw new Error("The branch does not contain the work of the agent.");
  if (git("status", "--porcelain") !== "") throw new Error("The working tree was changed.");
  process.stdout.write(`The packaged app works on ${process.platform}: ${branch}\n`);
} catch (error) {
  process.stderr.write(`${said}\n`);
  throw error;
} finally {
  if (child?.exitCode === null) {
    const gone = new Promise((exited) => child.once("exit", exited));
    // On Windows only this also reaches the windows and helpers that the app has started.
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill();
    await Promise.race([gone, new Promise((late) => setTimeout(late, 10_000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => undefined);
}
