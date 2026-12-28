/**
 * Every scenario is a small, real JavaScript change split into work packages. Both tools get
 * the same packages, the same agent, the same number of parallel agents and the same checks.
 *
 * `code(project)` returns what the agent writes. It can read the agent's own checkout, because
 * a real agent also adapts to the code it finds there. `check(module)` belongs to the grader:
 * neither the agents nor the tools ever see it.
 */
const module = (name, source, test, check) => ({
  file: `src/${name}.mjs`,
  code: () => source,
  test: `import assert from "node:assert/strict";\nimport test from "node:test";\nimport * as subject from "../src/${name}.mjs";\n\ntest("${test.name}", () => {\n  ${test.body}\n});\n`,
  testFile: `test/${name}.test.mjs`,
  testName: test.name,
  check,
});

const library = {
  slug: module("slug",
    'export const slug = (text) => text.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");\n',
    { name: "slug keeps letters and digits", body: 'assert.equal(subject.slug(" Hello World 42! "), "hello-world-42");' },
    (m) => m.slug("A  b") === "a-b" && m.slug("!x!") === "x"),
  clamp: module("clamp",
    "export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));\n",
    { name: "clamp stays inside its limits", body: "assert.equal(subject.clamp(9, 1, 5), 5);\n  assert.equal(subject.clamp(-1, 1, 5), 1);" },
    (m) => m.clamp(3, 1, 5) === 3 && m.clamp(0, 1, 5) === 1),
  chunk: module("chunk",
    "export const chunk = (items, size) =>\n  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));\n",
    { name: "chunk keeps the remainder", body: "assert.deepEqual(subject.chunk([1, 2, 3], 2), [[1, 2], [3]]);" },
    (m) => JSON.stringify(m.chunk([1, 2, 3, 4], 3)) === "[[1,2,3],[4]]"),
  unique: module("unique",
    "export const unique = (items) => [...new Set(items)];\n",
    { name: "unique keeps the first of each", body: "assert.deepEqual(subject.unique([2, 1, 2]), [2, 1]);" },
    (m) => JSON.stringify(m.unique(["a", "a"])) === '["a"]'),
  range: module("range",
    "export const range = (start, end) => Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index);\n",
    { name: "range excludes its end", body: "assert.deepEqual(subject.range(1, 4), [1, 2, 3]);" },
    (m) => JSON.stringify(m.range(5, 5)) === "[]" && m.range(0, 3).length === 3),
  capitalize: module("capitalize",
    "export const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);\n",
    { name: "capitalize changes only the first letter", body: 'assert.equal(subject.capitalize("aBC"), "ABC");' },
    (m) => m.capitalize("xy") === "Xy" && m.capitalize("") === ""),
  zip: module("zip",
    "export const zip = (left, right) => left.slice(0, right.length).map((item, index) => [item, right[index]]);\n",
    { name: "zip stops at the shorter list", body: "assert.deepEqual(subject.zip([1, 2], [3]), [[1, 3]]);" },
    (m) => m.zip([1], [2, 3]).length === 1),
  mean: module("mean",
    "export const mean = (numbers) => numbers.reduce((total, number) => total + number, 0) / numbers.length;\n",
    { name: "mean divides by the count", body: "assert.equal(subject.mean([1, 2, 6]), 3);" },
    (m) => m.mean([2, 4]) === 3),
};

const roles = ["backend", "frontend", "database", "devops", "backend", "frontend", "database", "devops"];
const pick = (...names) => names.map((name, index) => ({
  id: `T${index + 1}`,
  role: roles[index],
  title: `Add src/${name}.mjs with its test`,
  dependsOn: [],
  attempts: ["ok"],
  ...library[name],
}));

/** What one agent call does, by attempt. The last entry repeats. */
const withAttempts = (tasks, attempts) => tasks.map((task) => ({ ...task, attempts: attempts[task.id] ?? task.attempts }));

const layered = () => {
  const task = (id, name, dependsOn, source, test, check) =>
    ({ id, role: roles[Number(id.slice(1)) - 1], title: `Add src/${name}.mjs with its test`, dependsOn, attempts: ["ok"], ...module(name, source, test, check) });
  return [
    task("T1", "money", [], "export const cents = (amount) => Math.round(amount * 100);\n",
      { name: "cents rounds", body: "assert.equal(subject.cents(1.005 + 0.001), 101);" }, (m) => m.cents(2) === 200),
    task("T2", "tax", ["T1"], 'import { cents } from "./money.mjs";\nexport const tax = (amount) => Math.round(cents(amount) * 0.2);\n',
      { name: "tax is a fifth", body: "assert.equal(subject.tax(10), 200);" }, (m) => m.tax(1) === 20),
    task("T3", "discount", ["T1"], 'import { cents } from "./money.mjs";\nexport const discount = (amount) => (cents(amount) >= 10_000 ? 500 : 0);\n',
      { name: "discount starts at one hundred", body: "assert.equal(subject.discount(100), 500);" }, (m) => m.discount(99) === 0),
    task("T4", "cart", ["T2", "T3"], 'import { cents } from "./money.mjs";\nimport { tax } from "./tax.mjs";\nimport { discount } from "./discount.mjs";\nexport const total = (amount) => cents(amount) + tax(amount) - discount(amount);\n',
      { name: "total adds tax and removes the discount", body: "assert.equal(subject.total(100), 11_500);" }, (m) => m.total(10) === 1_200),
    task("T5", "receipt", ["T4"], 'import { total } from "./cart.mjs";\nexport const receipt = (amount) => `Total: ${(total(amount) / 100).toFixed(2)}`;\n',
      { name: "receipt shows two decimals", body: 'assert.equal(subject.receipt(10), "Total: 12.00");' }, (m) => m.receipt(100) === "Total: 115.00"),
    task("T6", "report", ["T1"], 'import { cents } from "./money.mjs";\nexport const report = (amounts) => amounts.map(cents).reduce((sum, value) => sum + value, 0);\n',
      { name: "report sums in cents", body: "assert.equal(subject.report([1, 2]), 300);" }, (m) => m.report([]) === 0),
  ];
};

/** Each package also registers itself at the end of one shared file, as features do with a router or an index. */
const sharing = () => pick("slug", "clamp", "chunk", "unique", "range", "mean").map((task) => ({
  ...task,
  title: `${task.title}, and export it from src/index.mjs`,
  shared: { file: "src/index.mjs", line: `export * from "./${task.file.slice(4)}";` },
}));

const semantic = () => {
  const rename = {
    id: "T1", role: "backend", title: "Give total in src/total.mjs the new name sumTotal, also in every file that uses it", dependsOn: [], attempts: ["ok"],
    file: "src/total.mjs",
    code: () => "export const sumTotal = (values) => values.reduce((sum, value) => sum + value, 0);\n",
    extra: () => ({ "src/invoice.mjs": 'import { sumTotal } from "./total.mjs";\nexport const invoice = (values) => `Due: ${sumTotal(values)}`;\n' }),
    testFile: "test/total.test.mjs",
    test: 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { sumTotal } from "../src/total.mjs";\n\ntest("sumTotal adds", () => { assert.equal(sumTotal([1, 2]), 3); });\n',
    testName: "sumTotal adds",
    check: (m) => m.sumTotal([4, 5]) === 9 && m.total === undefined,
  };
  const summary = {
    id: "T2", role: "frontend", title: "Add src/summary.mjs, which uses src/total.mjs", dependsOn: [], attempts: ["ok"],
    file: "src/summary.mjs",
    // Uses whatever name the file exports in this agent's own checkout.
    code: (read) => {
      const name = /sumTotal/.test(read("src/total.mjs") ?? "") ? "sumTotal" : "total";
      return `import { ${name} } from "./total.mjs";\nexport const summary = (values) => ({ count: values.length, total: ${name}(values) });\n`;
    },
    testFile: "test/summary.test.mjs",
    test: 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { summary } from "../src/summary.mjs";\n\ntest("summary counts and adds", () => { assert.deepEqual(summary([1, 2]), { count: 2, total: 3 }); });\n',
    testName: "summary counts and adds",
    check: (m) => m.summary([5]).total === 5,
  };
  return [rename, summary, ...pick("slug", "clamp", "chunk", "unique").slice(2).map((task, index) => ({ ...task, id: `T${index + 3}` }))];
};

export const parallelAgents = 4;

export const scenarios = [
  { id: "independent", title: "Eight independent packages", tasks: pick("slug", "clamp", "chunk", "unique", "range", "capitalize", "zip", "mean") },
  { id: "dependencies", title: "Six packages in four layers that build on each other", tasks: layered() },
  { id: "crash", title: "Two of six agents crash on their first try",
    tasks: withAttempts(pick("slug", "clamp", "chunk", "unique", "range", "mean"), { T2: ["crash", "ok"], T5: ["crash", "ok"] }) },
  { id: "failing-tests", title: "Two of six agents deliver code that fails its test until they are told what failed",
    tasks: withAttempts(pick("slug", "clamp", "chunk", "unique", "range", "mean"), { T1: ["bug-until-told"], T4: ["bug-until-told"] }) },
  { id: "shared-file", title: "Six packages that all add a line to the same file", tasks: sharing() },
  { id: "semantic-conflict", title: "Two packages that merge cleanly and pass alone, but break each other", tasks: semantic() },
  { id: "rate-limit", title: "The model provider refuses the first four calls (HTTP 429)", refusedCalls: 4, tasks: pick("slug", "clamp", "chunk", "unique", "range", "mean") },
  { id: "hopeless", title: "One of six packages never works", hopeless: ["T3"],
    tasks: withAttempts(pick("slug", "clamp", "chunk", "unique", "range", "mean"), { T3: ["bug"] }) },
];

/** The repository every run starts from. Its tests pass. */
export const startingFiles = {
  "package.json": `${JSON.stringify({ name: "bench-project", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "README.md": "# Bench project\n",
  ".gitignore": "node_modules/\n.sdd/\n",
  "src/index.mjs": 'export * from "./total.mjs";\n',
  "src/total.mjs": "export const total = (values) => values.reduce((sum, value) => sum + value, 0);\n",
  "src/invoice.mjs": 'import { total } from "./total.mjs";\nexport const invoice = (values) => `Due: ${total(values)}`;\n',
  "test/total.test.mjs": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { total } from "../src/total.mjs";\n\ntest("total adds", () => { assert.equal(total([1, 2]), 3); });\n',
  "test/invoice.test.mjs": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { invoice } from "../src/invoice.mjs";\n\ntest("invoice shows the amount due", () => { assert.equal(invoice([1, 2]), "Due: 3"); });\n',
};

export const verifyCommand = "node --test";
