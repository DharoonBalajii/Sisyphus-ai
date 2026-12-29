/** Harder tasks with many rules that depend on each other. Same form as in tasks.mjs. */
const head = 'import assert from "node:assert/strict";\nimport test from "node:test";\n';

export const hardTasks = [
  {
    id: "spreadsheet",
    kind: "hard",
    request: `Build a spreadsheet engine: class Sheet in src/sheet.js.

set(cell, input) stores a string in a cell. Names go from A1 to ZZ999 and ignore upper and lower case; any other name throws a RangeError. An empty string clears the cell. An input that starts with = is a formula. Any other input that is a decimal number after trimming, such as 12, -3.5 or 1e3, is a number, and everything else is text exactly as given. set returns the names of all cells whose value changed because of it, in upper case, sorted by column (A, B, ..., Z, AA, ...) and then by row.
get(cell) returns the value: a number, a string, a boolean, or null for an empty cell. An error is one of the strings below.

Formulas have numbers, text in double quotes (a doubled quote stands for one), TRUE and FALSE, cell names, parentheses, and these operators from the weakest to the strongest: the comparisons = <> < <= > >=, then & which joins text, then + and -, then * and /, then the sign - in front, then ^. ^ groups from the right, everything else from the left, so -2^2 is -4 and 2^-1 is 0.5. Spaces between the parts do not matter. Names of cells and functions ignore upper and lower case.
Functions: SUM, MIN, MAX, COUNT and AVERAGE take one or more values and ranges such as A1:B3 (the corners can be given in any order). They count only the numbers in a range and ignore everything else there except errors. SUM, MIN, MAX and COUNT of no numbers are 0, AVERAGE of no numbers is #DIV/0!. IF(condition, a, b) looks only at the part that it needs, and b can be left out, which gives FALSE. Ranges are allowed only as arguments of the five functions above.

An empty cell is 0 in calculations and in comparisons with numbers, and empty text for &. The value of a formula that is just an empty cell is 0. TRUE and FALSE count as 1 and 0 in calculations and are written TRUE and FALSE by &. Text in a calculation, as a condition, or as a direct argument of the five functions gives #VALUE!. Comparing values of different types with = gives FALSE and with <> gives TRUE, and with the other four gives #VALUE!. Text is compared without regard to upper and lower case.
Errors: #SYNTAX! for a formula that cannot be read, also when a name in it is neither a cell nor followed by a parenthesis, #NAME? for an unknown function, #DIV/0! for a division by zero, #VALUE! as described and for a result that is not a finite number, and #CYCLE! for every cell that is part of a circle or needs a cell in one. An error in a cell that is used becomes the result, the leftmost one first.`,
    files: { "README.md": "# Spreadsheet\n" },
    hidden: `${head}import { Sheet } from "../src/sheet.js";
const value = (formula, cells = {}) => { const sheet = new Sheet(); for (const [name, input] of Object.entries(cells)) sheet.set(name, input); sheet.set("ZZ999", formula); return sheet.get("zz999"); };
test("plain values", () => {
  assert.deepEqual([" 12 ", "-3.5", "1e3", "12a", "", " x ", "0x10", "Infinity"].map((input) => value(input)), [12, -3.5, 1000, "12a", null, " x ", "0x10", "Infinity"]);
  for (const name of ["A0", "AAA1", "A1000", "1A", "", "A01"]) assert.throws(() => new Sheet().set(name, "1"), RangeError, name);
});
test("operators", () => {
  const expected = { "=1+2*3": 7, "=-2^2": -4, "=2^3^2": 512, "=2^-1": 0.5, "=(1+2)*3": 9, "=10-4-3": 3, "=8/4/2": 1, "= 1 + 2 ": 3, '="a"&1+1&"b"': "a2b", '="say ""hi"""': 'say "hi"', "=1+1=2": true, "=1<>1": false, '="A"="a"': true, '="b">"A"': true, '=1="1"': false, '=1<>"1"': true, '=1<"1"': "#VALUE!", "=TRUE+1": 2, '=TRUE&""': "TRUE", "=1/0": "#DIV/0!", '="a"+1': "#VALUE!", "=10^999": "#VALUE!", "=--1": 1, "=2*-3": -6 };
  for (const [formula, result] of Object.entries(expected)) assert.deepEqual(value(formula), result, formula);
});
test("syntax", () => {
  for (const formula of ["=", "=1+", "=(1", "=1 2", "=A1:B2", "=SUM(", '="a', "=A1:B2+1", "=SUM(1,)", "=IF(A1:A2,1,2)", "=1..2", "=FOO"]) assert.equal(value(formula), "#SYNTAX!", formula);
  assert.equal(value("=NOPE(1)"), "#NAME?");
});
test("functions and ranges", () => {
  const cells = { A1: "1", B1: "text", A2: "=A1*4", B2: "10" };
  const expected = { "=sum(a1:b2)": 15, "=SUM(B2:A1,5)": 20, "=MIN(A1:B2)": 1, "=MAX(A1:B2)": 10, "=COUNT(A1:C9)": 3, "=AVERAGE(A1:B2)": 5, "=AVERAGE(C1:C3)": "#DIV/0!", "=MAX(C1:C3)": 0, '=SUM("x")': "#VALUE!", "=IF(A1=1,2,1/0)": 2, "=IF(0,1)": false, '=IF("x",1,2)': "#VALUE!", "=C1": 0, '=C1&"x"': "x", "=C1=0": true, "=C1+1": 1, "=B1": "text" };
  for (const [formula, result] of Object.entries(expected)) assert.deepEqual(value(formula, cells), result, formula);
});
test("errors travel", () => {
  assert.equal(value("=A1+B1", { A1: "=1/0", B1: '="x"*1' }), "#DIV/0!");
  assert.equal(value("=SUM(A1:B1)", { A1: "1", B1: "=1/0" }), "#DIV/0!");
});
test("changes and circles", () => {
  const sheet = new Sheet();
  assert.deepEqual(sheet.set("a1", "1"), ["A1"]);
  assert.deepEqual(sheet.set("AA1", "=A1+1"), ["AA1"]);
  assert.deepEqual(sheet.set("B10", "=AA1*0"), ["B10"]);
  assert.deepEqual(sheet.set("B2", "=SUM(A1:A9)"), ["B2"]);
  assert.deepEqual(sheet.set("A1", "5"), ["A1", "B2", "AA1"]);
  assert.deepEqual(sheet.set("A1", "=2+3"), []);
  assert.deepEqual(sheet.set("A1", "=B10"), ["A1", "B2", "B10", "AA1"]);
  assert.deepEqual(["A1", "B2", "B10", "AA1"].map((name) => sheet.get(name)), ["#CYCLE!", "#CYCLE!", "#CYCLE!", "#CYCLE!"]);
  sheet.set("A1", "");
  assert.deepEqual(["A1", "B2", "B10", "AA1"].map((name) => sheet.get(name)), [null, 0, 0, 1]);
  assert.equal(value("=A1", { A1: "=A1" }), "#CYCLE!");
});
test("a long chain", { timeout: 20000 }, () => {
  const sheet = new Sheet();
  sheet.set("A1", "1");
  for (let row = 2; row <= 900; row += 1) sheet.set("A" + row, "=A" + (row - 1) + "+A" + (row - 1) + "*0+1");
  assert.equal(sheet.get("A900"), 900);
  assert.equal(sheet.set("A1", "2").length, 900);
});
`,
    solution: { "src/sheet.js": `const errors = new Set(["#SYNTAX!", "#NAME?", "#DIV/0!", "#VALUE!", "#CYCLE!"]);
class Problem extends Error { constructor(code) { super(code); this.code = code; } }
const fail = (code) => { throw new Problem(code); };
const place = (name) => {
  const match = /^([A-Z]{1,2})([1-9]\\d{0,2})$/.exec(String(name).toUpperCase());
  return match === null ? undefined : { column: [...match[1]].reduce((sum, c) => sum * 26 + c.charCodeAt(0) - 64, 0), row: Number(match[2]) };
};
const nameOf = ({ column, row }) => (column > 26 ? String.fromCharCode(64 + Math.floor((column - 1) / 26)) : "") + String.fromCharCode(65 + ((column - 1) % 26)) + row;
const tokenPattern = /\\s*(?:(\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?|\\.\\d+)|"((?:[^"]|"")*)"|([A-Za-z]+\\d*)|(<>|<=|>=|[-+*\\/^&=<>(),:]))/y;
function parse(text) {
  const tokens = [];
  tokenPattern.lastIndex = 0;
  const source = text.trimEnd();
  while (tokenPattern.lastIndex < source.length) {
    const match = tokenPattern.exec(source);
    if (match === null) fail("#SYNTAX!");
    if (match[1] !== undefined) tokens.push({ type: "number", value: Number(match[1]) });
    else if (match[2] !== undefined) tokens.push({ type: "text", value: match[2].replaceAll('""', '"') });
    else if (match[3] !== undefined) tokens.push({ type: "name", value: match[3].toUpperCase() });
    else tokens.push({ type: match[4] });
  }
  let at = 0;
  const is = (...types) => types.includes(tokens[at]?.type);
  const need = (type) => { if (!is(type)) fail("#SYNTAX!"); return tokens[at++]; };
  const left = (next, ...types) => () => { let node = next(); while (is(...types)) { const operator = tokens[at++].type; node = { operator, a: node, b: next() }; } return node; };
  const power = () => { const a = atom(); if (!is("^")) return a; at += 1; return { operator: "^", a, b: sign() }; };
  const sign = () => { if (!is("-")) return power(); at += 1; return { operator: "sign", a: sign() }; };
  const compare = left(left(left(left(sign, "*", "/"), "+", "-"), "&"), "=", "<>", "<", "<=", ">", ">=");
  const argument = () => {
    if (is("name") && tokens[at + 1]?.type === ":") {
      const from = place(tokens[at].value); at += 2; const to = place(need("name").value);
      if (!from || !to) fail("#SYNTAX!");
      return { range: [from, to] };
    }
    return compare();
  };
  function atom() {
    if (is("number", "text")) return { value: tokens[at++].value };
    if (is("(")) { at += 1; const node = compare(); need(")"); return node; }
    const { value: name } = need("name");
    if (is("(")) {
      at += 1;
      const items = [argument()];
      while (is(",")) { at += 1; items.push(argument()); }
      need(")");
      if (name === "IF" && (items.length < 2 || items.length > 3)) fail("#SYNTAX!");
      if (name === "IF" && items.some((item) => item.range)) fail("#SYNTAX!");
      return { call: name, items };
    }
    if (name === "TRUE" || name === "FALSE") return { value: name === "TRUE" };
    if (!place(name)) fail("#SYNTAX!");
    return { cell: name };
  }
  const node = compare();
  if (at < tokens.length) fail("#SYNTAX!");
  return node;
}
const number = (value) => (value === null ? 0 : typeof value === "string" ? fail("#VALUE!") : Number(value));
const finite = (value) => (Number.isFinite(value) ? value : fail("#VALUE!"));
const written = (value) => (value === null ? "" : typeof value === "boolean" ? String(value).toUpperCase() : String(value));
function compareValues(operator, a, b) {
  if (a === null) a = typeof b === "string" ? "" : typeof b === "boolean" ? false : 0;
  if (b === null) b = typeof a === "string" ? "" : typeof a === "boolean" ? false : 0;
  if (typeof a !== typeof b) return operator === "=" ? false : operator === "<>" ? true : fail("#VALUE!");
  if (typeof a === "string") { a = a.toLowerCase(); b = b.toLowerCase(); }
  return { "=": a === b, "<>": a !== b, "<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b }[operator];
}
export class Sheet {
  #cells = new Map();
  #values = new Map();
  set(cell, input) {
    const at = place(cell);
    if (at === undefined) throw new RangeError("There is no cell " + cell);
    const name = nameOf(at);
    if (input === "") this.#cells.delete(name);
    else if (input.startsWith("=")) {
      try { this.#cells.set(name, { node: parse(input.slice(1)) }); } catch (error) { this.#cells.set(name, { node: { error: error.code ?? fail(error) } }); }
    } else this.#cells.set(name, { value: /^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?$/i.test(input.trim()) ? Number(input) : input });
    const before = this.#values;
    this.#values = new Map();
    const active = new Set();
    for (const each of this.#cells.keys()) this.#value(each, active);
    for (const [each, value] of this.#values) if (value === null) this.#values.delete(each);
    return [...new Set([...before.keys(), ...this.#values.keys()])]
      .filter((each) => !Object.is(before.get(each) ?? null, this.#values.get(each) ?? null))
      .map((each) => ({ each, ...place(each) })).sort((a, b) => a.column - b.column || a.row - b.row).map(({ each }) => each);
  }
  get(cell) {
    const at = place(cell);
    if (at === undefined) throw new RangeError("There is no cell " + cell);
    return this.#values.get(nameOf(at)) ?? null;
  }
  #value(name, active) {
    if (this.#values.has(name)) return this.#values.get(name);
    const cell = this.#cells.get(name);
    if (cell === undefined) return null;
    if (cell.node === undefined) { this.#values.set(name, cell.value); return cell.value; }
    if (active.has(name)) fail("#CYCLE!");
    active.add(name);
    let value;
    try { value = this.#work(cell.node, active) ?? 0; } catch (error) { if (!(error instanceof Problem)) throw error; value = error.code; }
    active.delete(name);
    this.#values.set(name, value);
    return value;
  }
  #used(name, active) {
    const value = this.#value(name, active);
    const formula = this.#cells.get(name)?.node !== undefined;
    return formula && errors.has(value) ? fail(value) : value;
  }
  #work(node, active) {
    if (node.error) fail(node.error);
    if ("value" in node) return node.value;
    if (node.cell) return this.#used(node.cell, active);
    if (node.call) return this.#call(node, active);
    const a = this.#work(node.a, active);
    if (node.operator === "sign") return finite(-number(a));
    const b = this.#work(node.b, active);
    switch (node.operator) {
      case "+": return finite(number(a) + number(b));
      case "-": return finite(number(a) - number(b));
      case "*": return finite(number(a) * number(b));
      case "/": { const [x, y] = [number(a), number(b)]; return y === 0 ? fail("#DIV/0!") : finite(x / y); }
      case "^": return finite(number(a) ** number(b));
      case "&": return written(a) + written(b);
      default: return compareValues(node.operator, a, b);
    }
  }
  #call({ call, items }, active) {
    if (call === "IF") return number(this.#work(items[0], active)) !== 0 ? this.#work(items[1], active) : items[2] ? this.#work(items[2], active) : false;
    if (!["SUM", "MIN", "MAX", "COUNT", "AVERAGE"].includes(call)) fail("#NAME?");
    const numbers = [];
    for (const item of items) {
      if (!item.range) { numbers.push(number(this.#work(item, active))); continue; }
      const [a, b] = item.range;
      for (let row = Math.min(a.row, b.row); row <= Math.max(a.row, b.row); row += 1) for (let column = Math.min(a.column, b.column); column <= Math.max(a.column, b.column); column += 1) {
        const value = this.#used(nameOf({ column, row }), active);
        if (typeof value === "number") numbers.push(value);
      }
    }
    const sum = numbers.reduce((x, y) => x + y, 0);
    if (call === "COUNT") return numbers.length;
    if (call === "SUM") return finite(sum);
    if (call === "AVERAGE") return numbers.length === 0 ? fail("#DIV/0!") : finite(sum / numbers.length);
    return numbers.length === 0 ? 0 : numbers.reduce((x, y) => Math[call.toLowerCase()](x, y));
  }
}
` },
  },
  {
    id: "cron",
    kind: "hard",
    request: `Write nextRun(expression, after) in src/cron.js. It returns the first Date after the Date "after" (never "after" itself) at which a cron expression matches, with seconds and milliseconds 0, in UTC.

An expression has five fields separated by spaces or tabs: minute 0-59, hour 0-23, day of the month 1-31, month 1-12, day of the week 0-7, where 0 and 7 are both Sunday. A field is a list separated by commas. Each part of it is *, a number, or a range a-b, and a * or a range can have a step, such as */15 or 10-30/5; a number with a step, such as 5/20, means from that number to the end of the field. Months can also be JAN to DEC and days SUN to SAT, in upper or lower case, also in ranges. A range of week days can end with 7 or start with SUN, but a range whose start is after its end is a mistake, so FRI-MON is one.
When both the day of the month and the day of the week are restricted, a day matches if either of them matches. A field counts as not restricted only when it starts with *, so */2 is not restricted in this sense, and then both fields have to match.
@hourly, @daily, @weekly, @monthly and @yearly stand for 0 * * * *, 0 0 * * *, 0 0 * * 0, 0 0 1 * * and 0 0 1 1 *.
Return null when the expression can never match, such as 0 0 30 2 *. Throw a SyntaxError that names the field (minute, hour, day of month, month, day of week) when a field is wrong, and a SyntaxError when the number of fields is wrong. The function must be fast also when the next match is years away.`,
    files: { "README.md": "# Cron\n" },
    hidden: `${head}import { nextRun } from "../src/cron.js";
const next = (expression, after = "2026-01-01T00:00:00Z") => nextRun(expression, new Date(after))?.toISOString().slice(0, 16) ?? null;
test("simple fields", () => {
  assert.equal(next("* * * * *"), "2026-01-01T00:01");
  assert.equal(next("0 0 1 1 *"), "2027-01-01T00:00");
  assert.equal(next("*/15 * * * *", "2026-01-01T10:46:59.999Z"), "2026-01-01T11:00");
  assert.equal(next("5/20 3 * * *"), "2026-01-01T03:05");
  assert.equal(next("5/20 3 * * *", "2026-01-01T03:25:00Z"), "2026-01-01T03:45");
  assert.equal(next("10-30/5,59 0\\t* * *", "2026-01-01T00:30:00Z"), "2026-01-01T00:59");
  assert.equal(nextRun("* * * * *", new Date("2026-01-01T00:00:30.500Z")).getTime(), Date.UTC(2026, 0, 1, 0, 1));
});
test("days", () => {
  assert.equal(next("0 9 * * MON-FRI", "2026-01-02T09:00:00Z"), "2026-01-05T09:00");
  assert.equal(next("0 0 * * 7"), "2026-01-04T00:00");
  assert.equal(next("0 0 * * 5-7", "2026-01-03T00:00:00Z"), "2026-01-04T00:00");
  assert.equal(next("0 0 * * sun-tue", "2026-01-06T00:00:00Z"), "2026-01-11T00:00");
  assert.equal(next("0 0 13 * FRI"), "2026-01-02T00:00");
  assert.equal(next("0 0 13 * FRI", "2026-01-09T00:00:00Z"), "2026-01-13T00:00");
  assert.equal(next("0 0 */2 * MON"), "2026-01-05T00:00");
  assert.equal(next("0 0 */2 * MON", "2026-01-05T00:00:00Z"), "2026-01-19T00:00");
  assert.equal(next("0 0 31 feb,apr-MAY *"), "2026-05-31T00:00");
});
test("far away and never", { timeout: 5000 }, () => {
  assert.equal(next("0 0 29 2 *"), "2028-02-29T00:00");
  assert.equal(next("0 0 29 2 *", "2096-03-01T00:00:00Z"), "2104-02-29T00:00");
  assert.equal(next("59 23 31 12 *", "2026-12-31T23:59:00Z"), "2027-12-31T23:59");
  assert.equal(next("0 0 30 2 *"), null);
  assert.equal(next("0 0 31 4,6,9,11 *"), null);
  assert.equal(next("0 0 30 2 MON"), "2026-02-02T00:00");
});
test("short names", () => {
  assert.deepEqual(["@hourly", "@daily", "@weekly", "@monthly", "@yearly"].map((name) => next(name)), ["2026-01-01T01:00", "2026-01-02T00:00", "2026-01-04T00:00", "2026-02-01T00:00", "2027-01-01T00:00"]);
});
test("mistakes", () => {
  const wrong = { "60 * * * *": /minute/, "* 24 * * *": /hour/, "* * 0 * *": /day of month/, "* * * 13 *": /month/, "* * * * 8": /day of week/, "* * * * FRI-MON": /day of week/, "*/0 * * * *": /minute/, "1,,2 * * * *": /minute/, "5-1 * * * *": /minute/, "a * * * *": /minute/, "* * * FOO *": /month/, "1.5 * * * *": /minute/, "-1 * * * *": /minute/, "JAN * * * *": /minute/, "* * * *": /./, "* * * * * *": /./, "": /./, "@never": /./ };
  for (const [expression, message] of Object.entries(wrong)) assert.throws(() => next(expression), (error) => error instanceof SyntaxError && message.test(error.message), expression);
});
`,
    solution: { "src/cron.js": `const months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const fields = [["minute", 0, 59], ["hour", 0, 23], ["day of month", 1, 31], ["month", 1, 12, months, 1], ["day of week", 0, 7, days, 0]];
const short = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *" };
function read(text, [name, min, max, names, first]) {
  const wrong = () => { throw new SyntaxError("Wrong " + name + ": " + text); };
  const number = (word) => {
    const index = names?.indexOf(word.toUpperCase()) ?? -1;
    if (index >= 0) return index + first;
    if (!/^\\d{1,2}$/.test(word)) wrong();
    const value = Number(word);
    return value < min || value > max ? wrong() : value;
  };
  const found = new Set();
  for (const part of text.split(",")) {
    const [range, step, more] = part.split("/");
    if (more !== undefined || (step !== undefined && !/^0*[1-9]\\d*$/.test(step))) wrong();
    const ends = range.split("-");
    if (ends.length > 2) wrong();
    const from = range === "*" ? min : number(ends[0]);
    const to = range === "*" ? (name === "day of week" ? 6 : max) : ends.length === 2 ? number(ends[1]) : step === undefined ? from : max;
    if (from > to) wrong();
    for (let value = from; value <= to; value += Number(step ?? 1)) found.add(name === "day of week" ? value % 7 : value);
  }
  return found;
}
export function nextRun(expression, after) {
  const texts = (short[expression.trim()] ?? expression).trim().split(/[ \\t]+/);
  if (texts.length !== 5) throw new SyntaxError("An expression needs five fields.");
  const [minutes, hours, dates, monthSet, weekdays] = texts.map((text, index) => read(text, fields[index]));
  const either = !texts[2].startsWith("*") && !texts[4].startsWith("*");
  const start = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const day = new Date(start);
  day.setUTCHours(0, 0, 0, 0);
  const last = day.getUTCFullYear() + 41;
  const hourList = [...hours].sort((a, b) => a - b);
  const minuteList = [...minutes].sort((a, b) => a - b);
  while (day.getUTCFullYear() < last) {
    if (!monthSet.has(day.getUTCMonth() + 1)) { day.setUTCMonth(day.getUTCMonth() + 1, 1); continue; }
    const [a, b] = [dates.has(day.getUTCDate()), weekdays.has(day.getUTCDay())];
    if (either ? a || b : a && b) {
      for (const hour of hourList) for (const minute of minuteList) {
        const time = day.getTime() + (hour * 60 + minute) * 60_000;
        if (time >= start) return new Date(time);
      }
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return null;
}
` },
  },
  {
    id: "templates",
    kind: "hard",
    request: `Write a template engine: compile(template, { helpers }) in src/template.js returns a function that takes data and returns text.

{{path}} prints a value with & < > " ' escaped as &amp; &lt; &gt; &quot; &#39;, and {{{path}}} prints it as it is. null, undefined and false print nothing, 0 prints 0. A path is this, a name, or names joined by dots such as user.address.city; a missing part anywhere gives undefined and never throws. ../ in front goes to the data outside of the current block and can be repeated. Only own properties are visible, so {{constructor}} and {{list.length}} print nothing, except that length works on arrays and texts. {{! text }} is a comment and prints nothing.
{{#if path}} ... {{else if path}} ... {{else}} ... {{/if}}: null, undefined, false, 0, an empty text and an empty array count as no. {{#unless path}} is the opposite and can have {{else}}, but no else if. if and unless do not change what this means, and ../ does not count them.
{{#each path}} ... {{else}} ... {{/each}} goes over an array, or over the own keys of an object; inside, this is the item, and @index, @key (the key, or the index as a number for arrays), @first and @last are available. The else part is used when there is nothing to go over. {{#with path}} makes the value to this, and its {{else}} part is used when the value counts as no. Inside of nested each blocks, ../@index is the index of the outer one.
{{name argument ...}} calls a helper from helpers with the values of its arguments; an argument is a path, a text in double or single quotes, a number, true, false or null. The result is escaped like any other value. A single name without arguments is a helper when there is one with this name, otherwise data. Helpers can be used as conditions too, such as {{#if (equal status "open")}}, and calls in parentheses can also be arguments.
A tag of a block, an else, an end or a comment that stands alone on its line, with only spaces or tabs around it, removes the whole line with its line break. A ~ next to the braces, such as {{~name~}} or {{~#if x}}, removes all white space on that side up to the next text or tag.
A mistake throws a SyntaxError when compile is called, with a message that contains the line number as "line N", where the wrong tag starts: a tag that is never closed, an end that does not fit, a block without an end (the line of its start), an unknown block, an else outside of a block, a second else, an empty tag, or a call of an unknown helper with arguments.`,
    files: { "README.md": "# Templates\n" },
    hidden: `${head}import { compile } from "../src/template.js";
const helpers = { equal: (a, b) => a === b, upper: (text) => String(text).toUpperCase(), join: (...parts) => parts.join("-"), now: () => "<now>" };
const show = (template, data = {}) => compile(template, { helpers })(data);
test("values", () => {
  assert.equal(show("{{a}} {{{a}}}", { a: "<\\"&'>" }), "&lt;&quot;&amp;&#39;&gt; <\\"&'>");
  assert.equal(show("[{{a}}{{b}}{{c}}{{d}}{{e}}]", { a: null, c: false, d: 0, e: true }), "[0true]");
  assert.equal(show("{{ user.address.city }}|{{user.x.y.z}}|{{this.user.name}}", { user: { address: { city: "Rome" }, name: "Ada" } }), "Rome||Ada");
  assert.equal(show("{{constructor}}{{list.length}}{{word.length}}{{list.map}}{{o.length}}{{toString}}", { list: [1, 2], word: "abc", o: {} }), "23");
  assert.equal(show("a{{! no {x} }}b"), "ab");
  assert.equal(compile("{{x}}")({ x: "$&" }), "$&amp;");
});
test("conditions", () => {
  const template = "{{#if a}}A{{else if b}}B{{else}}C{{/if}}";
  assert.deepEqual([{ a: 1 }, { b: "x" }, {}, { a: [], b: 0 }, { a: {} }, { a: "" , b: [0] }].map((data) => show(template, data)), ["A", "B", "C", "C", "A", "B"]);
  assert.equal(show("{{#unless a}}no{{else}}yes{{/unless}}", { a: 1 }), "yes");
  assert.equal(show("{{#with u}}{{#if on}}{{name}}{{../name}}{{/if}}{{/with}}", { name: "out", u: { on: true, name: "in" } }), "inout");
});
test("loops", () => {
  assert.equal(show("{{#each l}}{{@index}}{{@key}}{{this}}{{#if @first}}F{{/if}}{{#if @last}}L{{/if}};{{else}}none{{/each}}", { l: ["a", "b"] }), "00aF;11bL;");
  assert.equal(show("{{#each o}}{{@key}}={{this.v}},{{/each}}", { o: { x: { v: 1 }, y: { v: 2 } } }), "x=1,y=2,");
  assert.deepEqual([[], {}, undefined, null].map((l) => show("{{#each l}}x{{else}}none{{/each}}", { l })), ["none", "none", "none", "none"]);
  assert.equal(show("{{#each r}}{{#each this}}{{../@index}}{{@index}}{{this}}{{../../t}} {{/each}}{{/each}}", { t: "!", r: [["a"], ["b", "c"]] }), "00a! 10b! 11c! ");
  assert.equal(show("{{#with a}}{{b}}{{else}}-{{/with}}{{#with z}}{{b}}{{else}}-{{/with}}", { a: { b: 1 } }), "1-");
});
test("helpers", () => {
  assert.equal(show('{{#if (equal s "open")}}{{upper s}}{{/if}}', { s: "open" }), "OPEN");
  assert.equal(show("{{join a 'b  c' 2 -1.5 true null (upper \\"x\\")}}", { a: "a" }), "a-b  c-2--1.5-true--X");
  assert.equal(show("{{now}}{{{now}}}{{other}}", { now: "data", other: "o" }), "&lt;now&gt;<now>o");
  assert.equal(show("{{#each (equal 1 1)}}x{{else}}y{{/each}}"), "y");
});
test("lines and white space", () => {
  assert.equal(show("<ul>\\n  {{#each l}}\\n  <li>{{this}}</li>\\n  {{/each}}\\n</ul>\\n", { l: [1, 2] }), "<ul>\\n  <li>1</li>\\n  <li>2</li>\\n</ul>\\n");
  assert.equal(show("a\\r\\n\\t{{! x }} \\r\\nb"), "a\\r\\nb");
  assert.equal(show("a {{#if x}} b {{/if}} c\\n{{x}}\\nd", { x: 1 }), "a  b  c\\n1\\nd");
  assert.equal(show("a \\n {{~x~}} \\n b{{~#if x}} c {{~/if}}", { x: 1 }), "a1b c");
  assert.equal(show("{{#if x}}\\nyes\\n{{else}}\\nno\\n{{/if}}", { x: 0 }), "no\\n");
});
test("mistakes", () => {
  const wrong = { "a\\n{{b": 2, "{{#if a}}\\n{{/each}}": 2, "\\n\\n{{#each a}}\\n": 3, "{{#foo a}}{{/foo}}": 1, "x\\n{{else}}": 2, "{{#if a}}\\n{{else}}\\n{{else}}\\n{{/if}}": 3, "{{}}": 1, "\\n{{nope 1}}": 2, "{{/if}}": 1, "{{#if a}}\\n{{else}}{{else if b}}{{/if}}": 2, "{{#unless a}}{{else if b}}{{/unless}}": 1, "{{#if (nope 1)}}{{/if}}": 1 };
  for (const [template, line] of Object.entries(wrong)) assert.throws(() => compile(template, { helpers }), (error) => error instanceof SyntaxError && new RegExp("line " + line + "\\\\b").test(error.message), JSON.stringify(template));
});
`,
    solution: { "src/template.js": `const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const own = (value, name) => {
  if (value === null || value === undefined) return undefined;
  if (name === "length") return Array.isArray(value) || typeof value === "string" || (typeof value === "object" && Object.hasOwn(value, name)) ? value.length : undefined;
  return Object.hasOwn(Object(value), name) ? value[name] : undefined;
};
const yes = (value) => Boolean(value) && !(Array.isArray(value) && value.length === 0);
const print = (value) => (value === null || value === undefined || value === false ? "" : String(value));

function split(template) {
  const parts = [];
  let at = 0;
  let line = 1;
  const text = (end) => { parts.push({ text: template.slice(at, end) }); line += template.slice(at, end).split("\\n").length - 1; at = end; };
  for (let open = template.indexOf("{{"); open >= 0; open = template.indexOf("{{", at)) {
    text(open);
    const wrong = (why) => { throw new SyntaxError(why + " (line " + line + ")"); };
    const raw = /^\\{\\{\\{/.test(template.slice(open));
    let end = open + (raw ? 3 : 2);
    let before = false;
    if (template[end] === "~") { before = true; end += 1; }
    const comment = /^\\s*!/.test(template.slice(end));
    const start = end;
    const close = raw ? "}}}" : "}}";
    let quote;
    for (; ; end += 1) {
      if (end >= template.length) wrong("A tag is never closed");
      const c = template[end];
      if (quote !== undefined) { if (c === quote) quote = undefined; } else if (!comment && (c === '"' || c === "'")) quote = c;
      else if (template.startsWith(close, end) || (c === "~" && template.startsWith(close, end + 1))) break;
    }
    const after = template[end] === "~";
    const source = template.slice(start, end).trim();
    if (source === "") wrong("A tag is empty");
    const part = { source, raw, comment, before, after, line, wrong: ((l) => (why) => { throw new SyntaxError(why + " (line " + l + ")"); })(line) };
    const stop = end + close.length + (after ? 1 : 0);
    line += template.slice(at, stop).split("\\n").length - 1;
    at = stop;
    parts.push(part);
  }
  text(template.length);
  const standing = parts.map((part, i) => {
    if (part.text !== undefined || part.raw || !(part.comment || /^[#/]|^else\\b/.test(part.source))) return false;
    const [left, right] = [parts[i - 1].text, parts[i + 1].text];
    return (/(?:^|\\n)[ \\t]*$/.test(left) && (left.includes("\\n") || i === 1)) && (/^[ \\t]*\\r?\\n/.test(right) || (/^[ \\t]*$/.test(right) && i + 2 === parts.length));
  });
  parts.forEach((part, i) => {
    if (part.text !== undefined) return;
    const [left, right] = [parts[i - 1], parts[i + 1]];
    if (standing[i]) { left.end = (left.text.match(/[ \\t]*$/) ?? [""])[0].length; right.start = (right.text.match(/^[ \\t]*(?:\\r?\\n)?/) ?? [""])[0].length; }
    if (part.before) left.end = left.text.length - left.text.trimEnd().length;
    if (part.after) right.start = right.text.length - right.text.trimStart().length;
  });
  for (const part of parts) if (part.text !== undefined) part.text = part.text.slice(part.start ?? 0, Math.max(part.start ?? 0, part.text.length - (part.end ?? 0)));
  return parts;
}

function expression(source, helpers, wrong) {
  const tokens = [];
  const pattern = /\\s*(?:"([^"]*)"|'([^']*)'|([()])|([^\\s()"']+))/y;
  while (pattern.lastIndex < source.length) {
    const match = pattern.exec(source);
    if (match === null) wrong("A tag cannot be read");
    tokens.push(match[3] ? { mark: match[3] } : match[4] ? { word: match[4] } : { text: match[1] ?? match[2] });
  }
  let at = 0;
  const path = (word) => {
    let up = 0;
    while (word.startsWith("../")) { up += 1; word = word.slice(3); }
    if (word === "..") { up += 1; word = "this"; }
    if (word === "") wrong("A path is empty");
    if (word.startsWith("@")) return (scope) => { for (let i = 0; i < up; i += 1) scope = scope?.outer; while (scope && !scope.extra) scope = scope.outer; return own(scope?.extra, word.slice(1)); };
    const names = word.split(".");
    if (names[0] === "this") names.shift();
    return (scope) => { for (let i = 0; i < up; i += 1) scope = scope?.outer; return names.reduce(own, scope?.data); };
  };
  const call = (nested) => {
    const head = tokens[at++];
    if (head === undefined || head.mark === ")") wrong("A tag cannot be read");
    if (head.mark === "(") { const value = call(true); if (tokens[at++]?.mark !== ")") wrong("A bracket is not closed"); if (nested || at < tokens.length) wrong("A tag cannot be read"); return value; }
    const items = [];
    while (at < tokens.length && tokens[at].mark !== ")") {
      const token = tokens[at];
      if (token.mark === "(") { at += 1; items.push(call(true)); if (tokens[at++]?.mark !== ")") wrong("A bracket is not closed"); continue; }
      at += 1;
      items.push(token.text !== undefined ? () => token.text : literal(token.word));
    }
    const helper = head.word !== undefined && Object.hasOwn(helpers, head.word) ? helpers[head.word] : undefined;
    if (helper) return (scope) => helper(...items.map((item) => item(scope)));
    if (items.length > 0 || nested) wrong("There is no helper " + (head.word ?? head.text));
    return head.text !== undefined ? () => head.text : literal(head.word);
  };
  const literal = (word) => {
    if (/^-?\\d+(?:\\.\\d+)?$/.test(word)) return () => Number(word);
    if (["true", "false", "null"].includes(word)) return () => JSON.parse(word);
    return path(word);
  };
  const value = call(false);
  if (at < tokens.length) wrong("A tag cannot be read");
  return value;
}

export function compile(template, { helpers = {} } = {}) {
  const parts = split(template);
  let at = 0;
  const all = (nodes, scope) => nodes.map((node) => node(scope)).join("");
  /** Reads up to a tag that ends or continues the block. */
  function body(block) {
    const nodes = [];
    for (; at < parts.length; at += 1) {
      const part = parts[at];
      if (part.text !== undefined) { nodes.push(() => part.text); continue; }
      if (part.comment) continue;
      const { source, wrong } = part;
      if (!part.raw && (source.startsWith("/") || /^else(?:\\s|$)/.test(source))) {
        if (block === undefined) wrong("This tag is outside of a block");
        return nodes;
      }
      if (!part.raw && source.startsWith("#")) { nodes.push(readBlock(part)); continue; }
      const value = expression(source, helpers, wrong);
      nodes.push(part.raw ? (scope) => print(value(scope)) : (scope) => print(value(scope)).replace(/[&<>"']/g, (c) => entities[c]));
    }
    if (block !== undefined) block.wrong("The block " + block.source + " has no end");
    return nodes;
  }
  function readBlock(part) {
    const [, name, rest] = /^#\\s*(\\S*)\\s*([^]*)$/.exec(part.source);
    if (!["if", "unless", "each", "with"].includes(name)) part.wrong("There is no block " + name);
    const branches = [{ value: expression(rest, helpers, part.wrong) }];
    let otherwise;
    for (;;) {
      at += 1;
      const nodes = body(part);
      if (otherwise === undefined) branches.at(-1).nodes = nodes; else otherwise = nodes;
      const { source, wrong } = parts[at];
      if (source.startsWith("/")) { if (source.slice(1).trim() !== name) wrong("This end does not fit to " + name); break; }
      if (otherwise !== undefined) wrong("This is a second else");
      const condition = /^else\\s+if\\s+([^]+)$/.exec(source);
      if (condition) { if (name !== "if") wrong("else if fits only to if"); branches.push({ value: expression(condition[1], helpers, wrong) }); } else if (source === "else") otherwise = []; else wrong("This else cannot be read");
    }
    const other = otherwise ?? [];
    const [{ value, nodes }] = branches;
    if (name === "if") return (scope) => all(branches.find((branch) => yes(branch.value(scope)))?.nodes ?? other, scope);
    if (name === "unless") return (scope) => all(yes(value(scope)) ? other : nodes, scope);
    if (name === "with") return (scope) => { const data = value(scope); return yes(data) ? all(nodes, { data, outer: scope }) : all(other, scope); };
    return (scope) => {
      const list = value(scope);
      const entries = Array.isArray(list) ? list.map((item, index) => [index, item]) : list !== null && typeof list === "object" ? Object.entries(list) : [];
      if (entries.length === 0) return all(other, scope);
      return entries.map(([key, data], index) => all(nodes, { data, outer: scope, extra: { index, key, first: index === 0, last: index === entries.length - 1 } })).join("");
    };
  }
  const nodes = body(undefined);
  return (data) => all(nodes, { data });
}
` },
  },
];
