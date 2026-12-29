# Real-agent test

15 programming tasks for a real coding agent, done once through Sisyphus and once by the same agent alone.
The [other benchmark](../orchestrators/README.md) uses simulated agents, so it cannot say how good the code is.
This one can.

## Method

- **Tasks.** 12 small ones (bugs, features, a refactoring, an API, a page, a slow function, missing tests) and 3
  hard ones with many rules that depend on each other: a spreadsheet, a cron calculator, and a template engine.
- **Hidden tests.** Every result is graded with tests that the agent has never seen. For the task that asks for
  tests, nine mistakes are put into the code, and the tests have to notice all of them.
- **Fair tasks.** `--check` proves for every task that the hidden tests fail before the work and pass with a
  reference solution.
- **Same agent.** Claude Code 2.1.352 with the model `haiku` on both sides, three rounds. Alone, it may run
  `npm test` itself. Under Sisyphus it cannot run commands; Sisyphus runs the tests and returns what failed.
- **Settings.** `--isolation system`, `--verify "npm test"`, nothing learned from earlier runs.

## Result, 29 December 2026

First Sisyphus, then Claude Code alone. Seconds are the median, cents the average of a task.

| Task | Passed | Seconds | Cents |
|---|---|---|---|
| `fix-date-range` | 3/3 · 3/3 | 28 · 18 | 0.7 · 0.4 |
| `parse-csv` | 3/3 · 3/3 | 45 · 25 | 1.0 · 0.5 |
| `cache-with-expiry` | 3/3 · 3/3 | 54 · 21 | 1.2 · 0.4 |
| `rename-everywhere` | 3/3 · 3/3 | 33 · 15 | 0.9 · 0.4 |
| `command-options` | 3/3 · 3/3 | 59 · 31 | 1.3 · 0.7 |
| `api-pages` | 3/3 · 3/3 | 52 · 22 | 1.1 · 0.5 |
| `limited-queue` | 3/3 · 3/3 | 38 · 18 | 1.0 · 0.4 |
| `split-money` | 3/3 · 3/3 | 91 · 34 | 2.0 · 0.7 |
| `file-store` | 3/3 · 3/3 | 77 · 24 | 1.9 · 0.6 |
| `orders-page` | 2/3 · 3/3 | 110 · 39 | 2.5 · 0.9 |
| `slow-duplicates` | 3/3 · 3/3 | 62 · 26 | 1.4 · 0.6 |
| `write-tests` | 3/3 · 3/3 | 29 · 16 | 0.7 · 0.4 |
| `spreadsheet` | 1/3 · 3/3 | 365 · 247 | 8.6 · 4.9 |
| `cron` | 3/3 · 3/3 | 183 · 82 | 3.7 · 1.6 |
| `templates` | 3/3 · 3/3 | 400 · 283 | 8.5 · 5.3 |
| **All** | **42/45 · 45/45** | **59 · 26** | **2.4 · 1.2** |

**For work that fits one agent, use one agent.** Sisyphus was slower, cost twice as much, and passed less often.
It needs a plan first, and its agents cannot try out their own code.

- The three failures were reported as passed: the project's tests passed, and only the hidden ones found the
  mistake. A run is as good as the checks it is given.
- In three other runs the code was right and Sisyphus reported a problem, because a new test that the agent had
  written itself was wrong.

[results.json](results.json) has every run.

## What changed because of it

- **Fewer agents.** The planner used to add a tester and a reviewer to almost every task. Now it knows that every
  agent has to read the project again, and keeps work together that belongs together. The small tasks
  went from 2.1 to 1.3 cents on average.
- **The request counts.** One agent called a field `totalCents` that the request calls `total`. Agents now hear
  that the plan is only a summary, and planners copy names and limits exactly.
- **Wrong new tests.** After a failed check, agents were told to change only the code. Now they may correct a test
  that was written for the same request, and still no other one. This came after the measurement above. Four more
  runs of `cron` and `templates` with it passed, and none of them reported a problem.
- **Commits.** The result now has a short title and a list of its packages.

## Limits

- Every task fits one agent. Large work that several agents can do at the same time, which is what an orchestrator
  is for, is not measured here.
- Three rounds are few. A difference of one or two passed runs can be chance.
- The author of the tasks also works on Sisyphus, and changed it between rounds. Two hidden checks turned out to be
  unclear in the request. They were removed, and all finished work was graded again on both sides.
- One agent, one model, one computer.

## Run it

```bash
node benchmarks/real-agents/run.mjs --check
```

A real run costs money or counts toward the limits of your plan. All 15 tasks once are about $0.40 with Haiku:

```bash
pnpm --filter @sisyphus/orchestrator build
```

```bash
node benchmarks/real-agents/run.mjs --model haiku --isolation system --max-total 1.50
```

`--alone` gives the tasks to Claude Code without Sisyphus. `--only`, `--repeat`, `--parallel`, `--max-cost` per
task, `--max-total` for everything, and `--out` change what runs. The model has to be named, because the default of an
agent can be its most expensive one.
