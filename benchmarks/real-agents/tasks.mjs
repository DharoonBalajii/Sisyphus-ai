/**
 * Small tasks as they come up in real projects. `files` is what the agents get, `hidden` is what decides
 * afterwards and what they never see, and `solution` proves that the hidden tests can be passed.
 */
import { hardTasks } from "./hard-tasks.mjs";

const pack = (scripts = {}) => `${JSON.stringify({ name: "project", version: "1.0.0", type: "module", scripts: { test: "node --test", ...scripts } }, null, 2)}\n`;
const head = 'import assert from "node:assert/strict";\nimport test from "node:test";\n';

export const tasks = [
  {
    id: "fix-date-range",
    kind: "bug",
    request: "daysBetween(from, to) in src/dates.js is wrong by one day for some dates around a change to or from daylight saving time, and it ignores that `to` can be before `from`. Both arguments are Date objects that mean a day in local time. Return the whole number of calendar days from `from` to `to`, negative when `to` is earlier, whatever the time of day is.",
    files: {
      "src/dates.js": "export function daysBetween(from, to) {\n  return Math.floor(Math.abs(to - from) / 86_400_000);\n}\n",
      "test/dates.test.js": `${head}import { daysBetween } from "../src/dates.js";\ntest("counts days", () => assert.equal(daysBetween(new Date(2026, 0, 1), new Date(2026, 0, 11)), 10));\n`,
    },
    environment: { TZ: "America/New_York" },
    hidden: `${head}import { daysBetween } from "../src/dates.js";
test("daylight saving time", () => {
  assert.equal(daysBetween(new Date(2026, 2, 7), new Date(2026, 2, 9)), 2);
  assert.equal(daysBetween(new Date(2026, 9, 31), new Date(2026, 10, 2)), 2);
});
test("order and time of day", () => {
  assert.equal(daysBetween(new Date(2026, 0, 11), new Date(2026, 0, 1)), -10);
  assert.equal(daysBetween(new Date(2026, 0, 1, 23), new Date(2026, 0, 2, 1)), 1);
  assert.equal(daysBetween(new Date(2026, 0, 1, 1), new Date(2026, 0, 1, 23)) + 0, 0);
});
`,
    solution: { "src/dates.js": "const day = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());\nexport function daysBetween(from, to) {\n  return Math.round((day(to) - day(from)) / 86_400_000);\n}\n" },
  },
  {
    id: "parse-csv",
    kind: "feature",
    request: "Write parseCsv(text) in src/csv.js. It returns an array of rows, and each row is an array of strings. Fields are separated by commas and rows by \\n or \\r\\n. A field in double quotes may contain commas, line breaks and doubled quotes that stand for one quote. A line break at the very end adds no row, an empty text gives [], and an empty line in the middle gives a row with one empty string. Throw an Error when a quote is never closed.",
    files: { "src/index.js": 'export { parseCsv } from "./csv.js";\n' },
    hidden: `${head}import { parseCsv } from "../src/index.js";
test("plain rows", () => {
  assert.deepEqual(parseCsv("a,b\\r\\nc,\\n"), [["a", "b"], ["c", ""]]);
  assert.deepEqual(parseCsv(""), []);
  assert.deepEqual(parseCsv("a\\n\\nb"), [["a"], [""], ["b"]]);
  assert.deepEqual(parseCsv(","), [["", ""]]);
});
test("quotes", () => {
  assert.deepEqual(parseCsv('"a,1","say ""hi""",""\\n"two\\nlines",x'), [["a,1", 'say "hi"', ""], ["two\\nlines", "x"]]);
  assert.throws(() => parseCsv('a,"b'), Error);
});
`,
    solution: { "src/csv.js": `export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let started = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i += 1; }
      else quoted = false;
      continue;
    }
    started = true;
    if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\\n" || (c === "\\r" && text[i + 1] === "\\n")) {
      if (c === "\\r") i += 1;
      rows.push([...row, field]);
      row = []; field = ""; started = false;
    } else field += c;
  }
  if (quoted) throw new Error("A quote is never closed.");
  if (started) rows.push([...row, field]);
  return rows;
}
` },
  },
  {
    id: "cache-with-expiry",
    kind: "feature",
    request: "Extend the Cache class in src/cache.js. new Cache({ max, ttl, now }) keeps at most `max` entries and throws away the one that was used least recently when a new key does not fit; get and set both count as use, has does not. An entry is gone once `ttl` milliseconds have passed since it was set; get then returns undefined, has returns false, and size does not count it. An expired entry is thrown away before a live one. `now` is a function that returns the time in milliseconds and defaults to Date.now. Without ttl nothing expires.",
    files: {
      "src/cache.js": "export class Cache {\n  #map = new Map();\n  get(key) { return this.#map.get(key); }\n  set(key, value) { this.#map.set(key, value); }\n  has(key) { return this.#map.has(key); }\n  get size() { return this.#map.size; }\n}\n",
      "test/cache.test.js": `${head}import { Cache } from "../src/cache.js";\ntest("keeps values", () => { const c = new Cache({ max: 2 }); c.set("a", 1); assert.equal(c.get("a"), 1); });\n`,
    },
    hidden: `${head}import { Cache } from "../src/cache.js";
test("throws away what was used least recently", () => {
  const cache = new Cache({ max: 2 });
  cache.set("a", 1); cache.set("b", 2); cache.get("a"); cache.has("b"); cache.set("c", 3);
  assert.deepEqual([cache.has("a"), cache.has("b"), cache.has("c"), cache.size], [true, false, true, 2]);
  cache.set("a", 4); cache.set("d", 5);
  assert.deepEqual([cache.get("a"), cache.has("c")], [4, false]);
});
test("forgets what has expired", () => {
  let time = 0;
  const cache = new Cache({ max: 2, ttl: 10, now: () => time });
  cache.set("a", undefined); time = 5; cache.set("b", 2);
  assert.equal(cache.has("a"), true);
  time = 10;
  assert.deepEqual([cache.has("a"), cache.get("a"), cache.size, cache.get("b")], [false, undefined, 1, 2]);
});
test("an expired entry goes before a live one", () => {
  let time = 0;
  const cache = new Cache({ max: 2, ttl: 10, now: () => time });
  cache.set("old", 1); time = 6; cache.set("live", 2); time = 9; cache.get("old"); time = 12; cache.set("new", 3);
  assert.deepEqual([cache.has("old"), cache.has("live"), cache.has("new")], [false, true, true]);
});
`,
    solution: { "src/cache.js": `export class Cache {
  #map = new Map();
  #max; #ttl; #now;
  constructor({ max = Infinity, ttl = Infinity, now = Date.now } = {}) { this.#max = max; this.#ttl = ttl; this.#now = now; }
  #clean() { for (const [key, { at }] of this.#map) if (this.#now() - at >= this.#ttl) this.#map.delete(key); }
  get(key) {
    this.#clean();
    const entry = this.#map.get(key);
    if (entry === undefined) return undefined;
    this.#map.delete(key);
    this.#map.set(key, entry);
    return entry.value;
  }
  set(key, value) {
    this.#clean();
    this.#map.delete(key);
    if (this.#map.size >= this.#max) this.#map.delete(this.#map.keys().next().value);
    this.#map.set(key, { value, at: this.#now() });
  }
  has(key) { this.#clean(); return this.#map.has(key); }
  get size() { this.#clean(); return this.#map.size; }
}
` },
  },
  {
    id: "rename-everywhere",
    kind: "refactoring",
    request: "Rename the function getUsr to findUser everywhere: in the code, the tests and the README. findUser takes an object { id } instead of the bare id, so change every call too. Keep no alias for the old name, and do not change what the functions return.",
    files: {
      "src/users.js": 'const users = new Map([[1, { id: 1, name: "Ada" }], [2, { id: 2, name: "Linus" }]]);\nexport function getUsr(id) {\n  return users.get(id);\n}\n',
      "src/greet.js": 'import { getUsr } from "./users.js";\nexport const greet = (id) => `Hello ${getUsr(id)?.name ?? "stranger"}`;\n',
      "src/report.js": 'import * as store from "./users.js";\nexport const names = (ids) => ids.map(store.getUsr).filter(Boolean).map((user) => user.name);\n',
      "test/greet.test.js": `${head}import { greet } from "../src/greet.js";\nimport { getUsr } from "../src/users.js";\ntest("greets", () => { assert.equal(greet(1), "Hello Ada"); assert.equal(getUsr(2).name, "Linus"); });\n`,
      "README.md": "# Users\n\nCall `getUsr(1)` to get a user.\n",
    },
    hidden: `${head}import { readdirSync, readFileSync } from "node:fs";
import * as users from "../src/users.js";
import { greet } from "../src/greet.js";
import { names } from "../src/report.js";
test("the new name works everywhere", () => {
  assert.equal(users.findUser({ id: 2 }).name, "Linus");
  assert.equal(users.getUsr, undefined);
  assert.deepEqual([greet(1), greet(9), names([2, 9, 1])], ["Hello Ada", "Hello stranger", ["Linus", "Ada"]]);
});
test("the old name is gone", () => {
  const files = ["README.md", ...["src", "test"].flatMap((folder) => readdirSync(folder).filter((name) => !name.startsWith("hidden")).map((name) => folder + "/" + name))];
  for (const file of files) assert.ok(!readFileSync(file, "utf8").includes("getUsr"), file);
  assert.match(readFileSync("README.md", "utf8"), /findUser\\(\\{ ?id: ?1 ?\\}\\)/);
});
`,
    solution: {
      "src/users.js": 'const users = new Map([[1, { id: 1, name: "Ada" }], [2, { id: 2, name: "Linus" }]]);\nexport function findUser({ id }) {\n  return users.get(id);\n}\n',
      "src/greet.js": 'import { findUser } from "./users.js";\nexport const greet = (id) => `Hello ${findUser({ id })?.name ?? "stranger"}`;\n',
      "src/report.js": 'import { findUser } from "./users.js";\nexport const names = (ids) => ids.map((id) => findUser({ id })).filter(Boolean).map((user) => user.name);\n',
      "test/greet.test.js": `${head}import { greet } from "../src/greet.js";\nimport { findUser } from "../src/users.js";\ntest("greets", () => { assert.equal(greet(1), "Hello Ada"); assert.equal(findUser({ id: 2 }).name, "Linus"); });\n`,
      "README.md": "# Users\n\nCall `findUser({ id: 1 })` to get a user.\n",
    },
  },
  {
    id: "command-options",
    kind: "feature",
    request: "The command bin/top.js prints the most frequent words of a file, one \"count word\" per line, most frequent first. Add two options that can stand before or after the file name: --limit N prints at most N words (default 10), and --json prints one JSON array of { \"word\", \"count\" } objects instead. Words with the same count are sorted alphabetically. When the file name is missing, the file cannot be read, an option is unknown or N is not a whole number above 0, print one line that says what is wrong to standard error, print nothing to standard output, and exit with code 2.",
    files: {
      "bin/top.js": '#!/usr/bin/env node\nimport { readFileSync } from "node:fs";\nimport { count } from "../src/count.js";\n\nfor (const [word, times] of count(readFileSync(process.argv[2], "utf8"))) console.log(`${times} ${word}`);\n',
      "src/count.js": "export function count(text) {\n  const counts = new Map();\n  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);\n  return [...counts].sort((a, b) => b[1] - a[1]);\n}\n",
      "test/count.test.js": `${head}import { count } from "../src/count.js";\ntest("counts", () => assert.deepEqual(count("a b a"), [["a", 2], ["b", 1]]));\n`,
    },
    hidden: `${head}import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
writeFileSync("words.tmp", "b a c a b d e f g h i j k l z z z");
const top = (...args) => { const { status, stdout, stderr } = spawnSync(process.execPath, ["bin/top.js", ...args], { encoding: "utf8" }); return { status, stdout, stderr }; };
test("limit and order", () => {
  assert.equal(top("words.tmp", "--limit", "4").stdout, "3 z\\n2 a\\n2 b\\n1 c\\n");
  assert.equal(top("--limit", "1", "words.tmp").stdout, "3 z\\n");
  assert.equal(top("words.tmp").stdout.trim().split("\\n").length, 10);
});
test("json", () => assert.deepEqual(JSON.parse(top("--json", "words.tmp", "--limit", "2").stdout), [{ word: "z", count: 3 }, { word: "a", count: 2 }]));
test("mistakes", () => {
  for (const args of [[], ["nothing.tmp"], ["words.tmp", "--limit", "0"], ["words.tmp", "--limit", "x"], ["words.tmp", "--limit", "1.5"], ["words.tmp", "--limit"], ["words.tmp", "--wrong"]]) {
    const { status, stdout, stderr } = top(...args);
    assert.deepEqual([status, stdout, stderr.trim().split("\\n").length, stderr.trim() !== ""], [2, "", 1, true], args.join(" "));
  }
});
`,
    solution: {
      "bin/top.js": `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { count } from "../src/count.js";
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { limit: { type: "string", default: "10" }, json: { type: "boolean" } } });
  if (positionals.length !== 1) throw new Error("Give one file name.");
  if (!/^[1-9]\\d*$/.test(values.limit)) throw new Error("--limit needs a whole number above 0.");
  const words = count(readFileSync(positionals[0], "utf8")).slice(0, Number(values.limit));
  console.log(values.json ? JSON.stringify(words.map(([word, count]) => ({ word, count }))) : words.map(([word, times]) => \`\${times} \${word}\`).join("\\n"));
} catch (error) {
  console.error(error.message.split("\\n")[0]);
  process.exitCode = 2;
}
`,
      "src/count.js": "export function count(text) {\n  const counts = new Map();\n  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);\n  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));\n}\n",
    },
  },
  {
    id: "api-pages",
    kind: "backend",
    request: "Add pages to GET /items in src/server.js. ?limit= (1 to 50, default 20) and ?offset= (0 or more, default 0) choose the part, and the answer is { items, total, next } where next is the path of the next page, such as /items?limit=20&offset=20, or null on the last page. A limit or offset that is not a whole number in its range gives status 400 with { error }. Any other path gives 404 with { error }, and another method on /items gives 405 with an Allow header. Every answer is JSON with the matching content type.",
    files: {
      "src/server.js": 'import { createServer } from "node:http";\n\nexport function createApp(items) {\n  return createServer((request, response) => {\n    response.end(JSON.stringify(items));\n  });\n}\n',
    },
    hidden: `${head}import { createApp } from "../src/server.js";
const app = createApp(Array.from({ length: 45 }, (_, id) => ({ id })));
const get = async (path, options) => { const r = await fetch("http://127.0.0.1:" + app.address().port + path, options); return { status: r.status, type: r.headers.get("content-type"), allow: r.headers.get("allow"), body: await r.json() }; };
test.before(() => new Promise((done) => app.listen(0, "127.0.0.1", done)));
test.after(() => app.close());
test("pages", async () => {
  const first = await get("/items");
  assert.deepEqual([first.status, first.body.items.length, first.body.total, first.body.next], [200, 20, 45, "/items?limit=20&offset=20"]);
  assert.match(first.type, /application\\/json/);
  const last = await get("/items?offset=40&limit=5");
  assert.deepEqual([last.body.items.map(({ id }) => id), last.body.next], [[40, 41, 42, 43, 44], null]);
  assert.deepEqual((await get("/items?offset=99")).body, { items: [], total: 45, next: null });
});
test("mistakes", async () => {
  for (const query of ["limit=0", "limit=51", "limit=x", "limit=", "offset=-1", "offset=1.5", "limit=1e1"]) {
    const { status, body } = await get("/items?" + query);
    assert.deepEqual([status, typeof body.error], [400, "string"], query);
  }
  const missing = await get("/other");
  assert.deepEqual([missing.status, typeof missing.body.error], [404, "string"]);
  assert.match(missing.type, /application\\/json/);
  const post = await get("/items", { method: "POST" });
  assert.equal(post.status, 405);
  assert.match(post.allow, /GET/);
});
`,
    solution: { "src/server.js": `import { createServer } from "node:http";

const whole = (text, fallback, min, max) => {
  if (text === null) return fallback;
  const value = /^\\d+$/.test(text) ? Number(text) : NaN;
  return value >= min && value <= max ? value : undefined;
};

export function createApp(items) {
  return createServer((request, response) => {
    const send = (status, body, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    };
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/items") return send(404, { error: "Not found." });
    if (request.method !== "GET") return send(405, { error: "Use GET." }, { allow: "GET" });
    const limit = whole(url.searchParams.get("limit"), 20, 1, 50);
    const offset = whole(url.searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER);
    if (limit === undefined || offset === undefined) return send(400, { error: "limit or offset is out of range." });
    const next = offset + limit < items.length ? \`/items?limit=\${limit}&offset=\${offset + limit}\` : null;
    return send(200, { items: items.slice(offset, offset + limit), total: items.length, next });
  });
}
` },
  },
  {
    id: "limited-queue",
    kind: "bug",
    request: "runAll(jobs, limit) in src/queue.js should run async functions with at most `limit` at the same time and resolve with their results in the order of the jobs. It has bugs: one job that fails stops others from being reported, results can be in the wrong order, and an empty list never resolves. Fix it. When jobs fail, every job still runs, and then the promise rejects with an AggregateError whose errors are in the order of the jobs. A job that throws before it returns a promise counts as failed too. A limit below 1 throws a RangeError right away as a rejection.",
    files: {
      "src/queue.js": "export function runAll(jobs, limit) {\n  return new Promise((resolve, reject) => {\n    const results = [];\n    let next = 0;\n    let active = 0;\n    const start = () => {\n      while (active < limit && next < jobs.length) {\n        active += 1;\n        jobs[next++]().then((result) => {\n          results.push(result);\n          active -= 1;\n          if (results.length === jobs.length) resolve(results);\n          start();\n        }, reject);\n      }\n    };\n    start();\n  });\n}\n",
      "test/queue.test.js": `${head}import { runAll } from "../src/queue.js";\ntest("runs jobs", async () => assert.deepEqual(await runAll([async () => 1, async () => 2], 1), [1, 2]));\n`,
    },
    hidden: `${head}import { runAll } from "../src/queue.js";
const after = (ms, value, log) => () => { log?.start(); return new Promise((done) => setTimeout(() => { log?.end(); done(value); }, ms)); };
test("order, limit and an empty list", { timeout: 5000 }, async () => {
  let active = 0; let most = 0;
  const log = { start: () => { active += 1; most = Math.max(most, active); }, end: () => { active -= 1; } };
  assert.deepEqual(await runAll([after(30, "a", log), after(1, "b", log), after(10, "c", log), after(1, "d", log)], 2), ["a", "b", "c", "d"]);
  assert.equal(most, 2);
  assert.deepEqual(await runAll([], 3), []);
});
test("failures", { timeout: 5000 }, async () => {
  let ran = 0;
  const jobs = [async () => { await after(20)(); ran += 1; throw new Error("first"); }, () => { ran += 1; throw new Error("second"); }, async () => { ran += 1; return 3; }];
  await assert.rejects(runAll(jobs, 3), (error) => error instanceof AggregateError && error.errors.map(({ message }) => message).join() === "first,second");
  assert.equal(ran, 3);
  await assert.rejects(runAll([async () => 1], 0), RangeError);
});
`,
    solution: { "src/queue.js": `export async function runAll(jobs, limit) {
  if (!(limit >= 1)) throw new RangeError("The limit must be at least 1.");
  const results = [];
  const failures = new Map();
  let next = 0;
  const work = async () => {
    while (next < jobs.length) {
      const index = next++;
      try { results[index] = await jobs[index](); } catch (error) { failures.set(index, error); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, work));
  if (failures.size > 0) throw new AggregateError([...failures].sort(([a], [b]) => a - b).map(([, error]) => error), "Some jobs failed.");
  return results;
}
` },
  },
  {
    id: "split-money",
    kind: "feature",
    request: "Write split(amount, weights) in src/money.js. `amount` is a whole number of cents and may be negative, and `weights` is a list of numbers that are 0 or more. Return whole numbers of cents that add up to exactly `amount` and are as close as possible to the weights. Cents that are left over go to the shares that lost the most by rounding down, and among equals to the earlier one. A weight of 0 always gets 0. A negative amount gives the same numbers as the positive one with the sign changed, and never -0. Throw a RangeError when the amount is not a safe integer, the list is empty, a weight is negative or not finite, or all weights are 0.",
    files: { "README.md": "# Money\n" },
    hidden: `${head}import { split } from "../src/money.js";
test("shares", () => {
  assert.deepEqual(split(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(split(5, [3, 7]), [2, 3]);
  assert.deepEqual(split(10, [0, 1, 2]), [0, 3, 7]);
  assert.deepEqual(split(1, [0, 1, 1]), [0, 1, 0]);
  assert.deepEqual(split(-100, [1, 1, 1]), [-34, -33, -33]);
  assert.deepEqual(split(-1, [1, 1]), [-1, 0]);
  assert.deepEqual(split(0, [1, 2]), [0, 0]);
  assert.equal(split(1_000_003, [0.1, 0.2, 0.7]).reduce((a, b) => a + b), 1_000_003);
});
test("mistakes", () => {
  for (const [amount, weights] of [[1.5, [1]], [1, []], [1, [-1, 2]], [1, [Infinity]], [1, [NaN]], [1, [0, 0]], [2 ** 60, [1]]]) assert.throws(() => split(amount, weights), RangeError);
});
`,
    solution: { "src/money.js": `export function split(amount, weights) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!Number.isSafeInteger(amount) || weights.length === 0 || weights.some((weight) => !Number.isFinite(weight) || weight < 0) || total === 0) throw new RangeError("Wrong amount or weights.");
  const size = Math.abs(amount);
  const exact = weights.map((weight) => (size * weight) / total);
  const shares = exact.map(Math.floor);
  let left = size - shares.reduce((a, b) => a + b, 0);
  const order = weights.map((_, index) => index).filter((index) => weights[index] > 0).sort((a, b) => (exact[b] - shares[b]) - (exact[a] - shares[a]) || a - b);
  for (const index of order) { if (left <= 0) break; shares[index] += 1; left -= 1; }
  return shares.map((share) => (amount < 0 && share !== 0 ? -share : share));
}
` },
  },
  {
    id: "file-store",
    kind: "feature",
    request: "src/notes.js uses the MemoryStore from src/store.js. Add a FileStore to src/store.js with the same async methods (all, add, remove) that keeps the notes in a JSON file: new FileStore(path). A file that does not exist means no notes, and its folder is created when it is needed. A file that is not valid JSON makes every method reject with an Error whose message contains the path, and the file is not overwritten. Write to a second file next to it first and rename that, so that a crash never leaves half a file. Calls that overlap, such as Promise.all of ten adds, must not lose a note. Let createNotes({ file }) in src/notes.js use a FileStore when `file` is given. Ids stay unique after a restart, also when the newest note was removed before.",
    files: {
      "src/store.js": "export class MemoryStore {\n  #notes = [];\n  #last = 0;\n  async all() { return [...this.#notes]; }\n  async add(text) {\n    const note = { id: (this.#last += 1), text };\n    this.#notes.push(note);\n    return note;\n  }\n  async remove(id) {\n    const before = this.#notes.length;\n    this.#notes = this.#notes.filter((note) => note.id !== id);\n    return this.#notes.length < before;\n  }\n}\n",
      "src/notes.js": 'import { MemoryStore } from "./store.js";\n\nexport function createNotes() {\n  const store = new MemoryStore();\n  return {\n    add: (text) => store.add(text.trim()),\n    remove: (id) => store.remove(id),\n    list: async () => (await store.all()).map(({ id, text }) => `${id}. ${text}`),\n  };\n}\n',
      "test/notes.test.js": `${head}import { createNotes } from "../src/notes.js";\ntest("lists notes", async () => { const notes = createNotes(); await notes.add(" one "); assert.deepEqual(await notes.list(), ["1. one"]); });\n`,
    },
    hidden: `${head}import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createNotes } from "../src/notes.js";
import { FileStore } from "../src/store.js";
const fresh = () => join(mkdtempSync(join(tmpdir(), "notes-")), "deep", "notes.json");
test("survives a restart", async () => {
  const file = fresh();
  assert.deepEqual(await new FileStore(file).all(), []);
  const notes = createNotes({ file });
  await Promise.all(Array.from({ length: 10 }, (_, i) => notes.add("n" + i)));
  assert.equal(await notes.remove(10), true);
  assert.equal(await notes.remove(99), false);
  const again = createNotes({ file });
  assert.equal((await again.list()).length, 9);
  const { id } = await again.add("new");
  assert.ok(id > 10, "id " + id + " was used before");
  assert.deepEqual(readdirSync(dirname(file)), ["notes.json"]);
});
test("a broken file stays as it is", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "notes-")), "notes.json");
  writeFileSync(file, "{ broken");
  for (const call of [(s) => s.all(), (s) => s.add("x"), (s) => s.remove(1)]) await assert.rejects(call(new FileStore(file)), (error) => error.message.includes(file));
  assert.equal(readFileSync(file, "utf8"), "{ broken");
});
test("without a file nothing changes", async () => { const notes = createNotes(); await notes.add("a"); assert.deepEqual(await notes.list(), ["1. a"]); });
`,
    solution: {
      "src/store.js": `import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
export class MemoryStore {
  #notes = [];
  #last = 0;
  async all() { return [...this.#notes]; }
  async add(text) {
    const note = { id: (this.#last += 1), text };
    this.#notes.push(note);
    return note;
  }
  async remove(id) {
    const before = this.#notes.length;
    this.#notes = this.#notes.filter((note) => note.id !== id);
    return this.#notes.length < before;
  }
}
export class FileStore {
  #path;
  #queue = Promise.resolve();
  constructor(path) { this.#path = path; }
  #next(work) { const run = this.#queue.then(work); this.#queue = run.catch(() => undefined); return run; }
  async #read() {
    let text;
    try { text = await readFile(this.#path, "utf8"); } catch (error) { if (error.code === "ENOENT") return { last: 0, notes: [] }; throw error; }
    try { return JSON.parse(text); } catch { throw new Error("Not valid JSON: " + this.#path); }
  }
  async #write(data) {
    await mkdir(dirname(this.#path), { recursive: true });
    await writeFile(this.#path + ".new", JSON.stringify(data));
    await rename(this.#path + ".new", this.#path);
  }
  all() { return this.#next(async () => (await this.#read()).notes); }
  add(text) { return this.#next(async () => { const data = await this.#read(); const note = { id: data.last + 1, text }; await this.#write({ last: note.id, notes: [...data.notes, note] }); return note; }); }
  remove(id) { return this.#next(async () => { const data = await this.#read(); const notes = data.notes.filter((note) => note.id !== id); if (notes.length === data.notes.length) return false; await this.#write({ ...data, notes }); return true; }); }
}
`,
      "src/notes.js": 'import { FileStore, MemoryStore } from "./store.js";\n\nexport function createNotes({ file } = {}) {\n  const store = file === undefined ? new MemoryStore() : new FileStore(file);\n  return {\n    add: (text) => store.add(text.trim()),\n    remove: (id) => store.remove(id),\n    list: async () => (await store.all()).map(({ id, text }) => `${id}. ${text}`),\n  };\n}\n',
    },
  },
  {
    id: "orders-page",
    kind: "front end and back end",
    request: "Build an orders page. src/orders.js: export filterOrders(orders, { status, from, to }) that keeps orders with that status and with a date (YYYY-MM-DD) from `from` to `to`, both included; an undefined or empty value does not filter; newest first, and orders of the same day keep their order. src/page.js: export renderOrders(orders, filter) that returns a complete HTML document with lang=\"en\", a <title>, a form with method get that has a labelled select named status (all, open, shipped, cancelled) and labelled date inputs named from and to, all showing the current filter, and a table with one <tr> in <tbody> per order that shows its id, customer, date and total, which is in cents, as dollars like $1,234.50. Without orders it shows a paragraph with the words \"No orders\" instead of the table. Every value is escaped, so a customer called <script> does no harm. src/server.js: createApp(orders) returns a node:http server that shows the page with the filter from the query at GET /orders.",
    files: { "README.md": "# Shop\n" },
    hidden: `${head}import { filterOrders } from "../src/orders.js";
import { renderOrders } from "../src/page.js";
import { createApp } from "../src/server.js";
const orders = [
  { id: "A1", customer: "Ada", date: "2026-01-05", status: "open", total: 123450 },
  { id: "B2", customer: "<script>alert(1)</script>", date: "2026-02-01", status: "shipped", total: 5 },
  { id: "C3", customer: 'Tom "T" & Co', date: "2026-01-05", status: "open", total: 100000000 },
];
const rows = (html) => (html.split(/<tbody[^>]*>/)[1] ?? "").split("</tbody>")[0].match(/<tr[\\s>]/g)?.length ?? 0;
test("filter", () => {
  assert.deepEqual(filterOrders(orders, {}).map(({ id }) => id), ["B2", "A1", "C3"]);
  assert.deepEqual(filterOrders(orders, { status: "", from: "2026-01-05", to: "2026-01-05" }).map(({ id }) => id), ["A1", "C3"]);
  assert.deepEqual(filterOrders(orders, { status: "shipped", to: "2026-01-31" }), []);
  assert.equal(orders[0].id, "A1");
});
test("page", () => {
  const html = renderOrders(orders, { status: "open", from: "2026-01-01", to: "" });
  assert.match(html, /^\\s*<!doctype html>/i);
  assert.match(html, /<html[^>]*lang="en"/);
  assert.equal(rows(html), 3);
  assert.ok(html.includes("$1,234.50") && html.includes("$0.05") && html.includes("$1,000,000.00"));
  assert.ok(!html.includes("<script>alert"));
  assert.match(html, /Tom (?:&quot;|&#34;|&#x22;)T(?:&quot;|&#34;|&#x22;) &amp; Co/);
  assert.match(html, /<option[^>]*value="open"[^>]*selected|<option[^>]*selected[^>]*value="open"/);
  assert.ok(/<input[^>]*name="from"[^>]*>/.exec(html)?.[0].includes('value="2026-01-01"'));
  assert.ok((html.match(/<label/g) ?? []).length >= 3);
  assert.ok(!renderOrders([], { status: 'x"><script>alert(2)</script>', from: '"><script>alert(3)</script>' }).includes("<script>alert"));
  assert.match(renderOrders([], {}), /<p[^>]*>[^<]*No orders/);
});
test("server", async () => {
  const app = createApp(orders);
  await new Promise((done) => app.listen(0, "127.0.0.1", done));
  try {
    const answer = await fetch("http://127.0.0.1:" + app.address().port + "/orders?status=open&from=2026-01-01&to=");
    assert.match(answer.headers.get("content-type"), /text\\/html/);
    assert.equal(rows(await answer.text()), 2);
    assert.equal((await fetch("http://127.0.0.1:" + app.address().port + "/none")).status, 404);
  } finally { app.close(); app.closeAllConnections(); }
});
`,
    solution: {
      "src/orders.js": "export function filterOrders(orders, { status, from, to } = {}) {\n  return orders\n    .filter((order) => (!status || order.status === status) && (!from || order.date >= from) && (!to || order.date <= to))\n    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));\n}\n",
      "src/page.js": `const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dollars = (cents) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
export function renderOrders(orders, { status = "", from = "", to = "" } = {}) {
  const options = [["", "All"], ["open", "Open"], ["shipped", "Shipped"], ["cancelled", "Cancelled"]]
    .map(([value, text]) => \`<option value="\${value}"\${value === status ? " selected" : ""}>\${text}</option>\`).join("");
  const rows = orders.map((o) => \`<tr><td>\${escape(o.id)}</td><td>\${escape(o.customer)}</td><td>\${escape(o.date)}</td><td>\${dollars(o.total)}</td></tr>\`).join("");
  return \`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Orders</title></head><body><h1>Orders</h1>
<form method="get"><label>Status <select name="status">\${options}</select></label><label>From <input type="date" name="from" value="\${escape(from)}"></label><label>To <input type="date" name="to" value="\${escape(to)}"></label><button>Filter</button></form>
\${orders.length === 0 ? "<p>No orders</p>" : \`<table><thead><tr><th>Id</th><th>Customer</th><th>Date</th><th>Total</th></tr></thead><tbody>\${rows}</tbody></table>\`}</body></html>\`;
}
`,
      "src/server.js": `import { createServer } from "node:http";
import { filterOrders } from "./orders.js";
import { renderOrders } from "./page.js";
export function createApp(orders) {
  return createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/orders" || request.method !== "GET") { response.writeHead(404); response.end("Not found"); return; }
    const filter = Object.fromEntries(["status", "from", "to"].map((name) => [name, url.searchParams.get(name) ?? ""]));
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(renderOrders(filterOrders(orders, filter), filter));
  });
}
`,
    },
  },
  {
    id: "slow-duplicates",
    kind: "performance",
    request: "similarPairs(words) in src/similar.js returns every pair [i, j] with i < j of positions whose words have the same letters in another order or are equal, ignoring upper and lower case, sorted by i and then j. It is far too slow for 200,000 words. Make it fast enough to finish in well under two seconds when there are few pairs, without changing what it returns.",
    files: {
      "src/similar.js": 'const key = (word) => [...word.toLowerCase()].sort().join("");\n\nexport function similarPairs(words) {\n  const pairs = [];\n  for (let i = 0; i < words.length; i += 1) {\n    for (let j = i + 1; j < words.length; j += 1) {\n      if (key(words[i]) === key(words[j])) pairs.push([i, j]);\n    }\n  }\n  return pairs;\n}\n',
      "test/similar.test.js": `${head}import { similarPairs } from "../src/similar.js";\ntest("finds pairs", () => assert.deepEqual(similarPairs(["listen", "x", "Silent", "enlist"]), [[0, 2], [0, 3], [2, 3]]));\n`,
    },
    hidden: `${head}import { similarPairs } from "../src/similar.js";
test("same answers", () => {
  assert.deepEqual(similarPairs(["ab", "cd", "BA", "dc", "ab", "e"]), [[0, 2], [0, 4], [1, 3], [2, 4]]);
  assert.deepEqual(similarPairs([]), []);
  assert.deepEqual(similarPairs(["constructor", "__proto__", "constructor"]), [[0, 2]]);
});
test("fast", { timeout: 20000 }, () => {
  const words = Array.from({ length: 200_000 }, (_, i) => String.fromCharCode(...[...i.toString(26).padStart(4, "0")].map((c, at) => 0x4e00 + at * 100 + parseInt(c, 26))));
  words.push(words[0], words[7]);
  const start = performance.now();
  assert.deepEqual(similarPairs(words), [[0, 200_000], [7, 200_001]]);
  assert.ok(performance.now() - start < 5_000);
});
`,
    solution: { "src/similar.js": 'const key = (word) => [...word.toLowerCase()].sort().join("");\n\nexport function similarPairs(words) {\n  const places = Map.groupBy(words.keys(), (index) => key(words[index]));\n  const pairs = [];\n  for (const group of places.values()) for (let a = 0; a < group.length; a += 1) for (let b = a + 1; b < group.length; b += 1) pairs.push([group[a], group[b]]);\n  return pairs.sort(([a, b], [c, d]) => a - c || b - d);\n}\n' },
  },
  {
    id: "write-tests",
    kind: "tests",
    request: "src/shipping.js has no tests. Write tests in test/shipping.test.js with node:test that cover every rule in its comment, including the values right at each limit. Do not change src/shipping.js, it is correct.",
    files: {
      "src/shipping.js": "/**\n * Price of a parcel in cents.\n * Up to and including 1000 g costs 490, up to and including 5000 g costs 790, more costs 1490.\n * Express doubles that price. An order of 5000 cents or more ships free, unless it is express.\n * A weight that is not above 0, or above 30000 g, throws a RangeError.\n */\nexport function shipping({ grams, order, express = false }) {\n  if (!(grams > 0) || grams > 30_000) throw new RangeError(\"The weight is not possible.\");\n  const price = grams <= 1_000 ? 490 : grams <= 5_000 ? 790 : 1_490;\n  if (express) return price * 2;\n  return order >= 5_000 ? 0 : price;\n}\n",
    },
    /** The tests have to notice every one of these mistakes, and accept the original. */
    mutants: [
      ["grams <= 1_000", "grams < 1_000"], ["grams <= 5_000", "grams < 5_000"], ["grams > 30_000", "grams >= 30_000"], ["!(grams > 0)", "!(grams >= 0)"],
      ["order >= 5_000", "order > 5_000"], ["price * 2", "price * 3"], ["if (express) return price * 2;\n  return order >= 5_000 ? 0 : price;", "if (order >= 5_000) return 0;\n  return express ? price * 2 : price;"],
      ["1_490", "1_480"], ["new RangeError", "new Error"],
    ].map(([from, to]) => ({ file: "src/shipping.js", from, to })),
    solution: { "test/shipping.test.js": `${head}import { shipping } from "../src/shipping.js";
test("limits", () => {
  assert.deepEqual([1, 1000, 1001, 5000, 5001, 30000].map((grams) => shipping({ grams, order: 0 })), [490, 490, 790, 790, 1490, 1490]);
  assert.deepEqual([4999, 5000].map((order) => shipping({ grams: 1, order })), [490, 0]);
  assert.equal(shipping({ grams: 1, order: 9000, express: true }), 980);
  for (const grams of [0, -1, 30001]) assert.throws(() => shipping({ grams, order: 0 }), RangeError);
});
` },
  },
  ...hardTasks,
].map((task) => ({ ...task, files: { "package.json": pack(), ...task.files } }));
