# Orchestrator benchmark

Compares Sisyphus with [Bernstein](https://github.com/sipyourdrink-ltd/bernstein), an open-source
orchestrator that does the same job: it takes a plan, runs command-line coding agents in separate Git
worktrees, checks their work, repeats what failed, and merges the result.

Rex and Herdr are not in here. They manage terminals and sessions for agents. They do not plan, check,
or merge work, so there is no common task to measure.

## Method

- **Same work.** Each scenario is a list of small JavaScript modules with tests. Both tools get the same
  packages, dependencies, files, test command (`node --test`), and limit of four parallel agents.
- **Same agent.** `agent.mjs` stands in for a coding agent. It is free, works a fixed time on each package,
  and makes the same mistakes at the same points. On a retry it also repairs files of other packages, if the
  prompt contains the failed output that names them. Any difference comes from the orchestrator.
- **Graded from outside.** The harness takes the branch each tool leaves behind and checks every module with
  code that neither the tool nor the agent has seen. What a tool says about itself does not count.
- **False success** means that a tool reported success although work was missing or the tests failed.
  **False alarm** means that it reported a failure although everything was there and passed.
- **Time to result** ends when the result branch changes for the last time, not when the command exits.
- Runs of the two tools alternate, each in a new repository.

| Scenario | What happens |
|---|---|
| `independent` | Eight packages that do not depend on each other |
| `dependencies` | Six packages in four layers that import each other |
| `crash` | Two agents crash on their first attempt |
| `failing-tests` | Two agents deliver a bug, and fix it only when the prompt names the failing test |
| `shared-file` | Six packages that each add a line to the same file |
| `semantic-conflict` | Two packages that pass alone and break together |
| `rate-limit` | The provider refuses the first four calls |
| `hopeless` | One package never works. The other five should still arrive |

## Settings for Bernstein

Bernstein 4.1.3 runs with its defaults, except where they would have put it at a disadvantage:

- It merges directly, as `bernstein init` sets it up for automatic approval. The default opens pull requests
  and needs a remote.
- Its test gate runs on every change. By default it only runs when a Python file changed.
- The cache of its test gate is off. It repeats an old failure when the repair was made outside the package.
- Its planner, model calls, and self-improvement are off, because the plan is given.
- It gets twenty minutes for each run, because it waits five minutes before it repeats an agent that crashed or was refused.
  Running out of that time counts as unfinished, not as a false success, even though it exits with 0.
- It does a package called "Rename X to Y" itself, without an agent. In 4.1.3 that change stays uncommitted in
  the working folder, so the branch lacks it. `semantic-conflict` words its package differently, so that an agent
  does the work in both tools.
- Work without dependencies is one stage. Otherwise each package is a stage of its own, with its exact
  dependencies.
- The agent follows its instructions to the letter: do every package in the prompt, commit once, and report
  each one with `bernstein task complete`.

## Results

Three runs per scenario and tool, on an Apple silicon Mac with 12 cores. Each cell shows **Sisyphus · Bernstein**.
Times and calls are medians. The agent works two seconds on a package. Every single run is in
[results.json](results.json).

| Scenario | Packages delivered | Seconds to result | Seconds to exit | Agent calls |
|---|---|---|---|---|
| `independent` | 24/24 · 24/24 | 5.6 · 52 | 5.6 · 95 | 8 · 4 |
| `dependencies` | 18/18 · 18/18 | 9.8 · 91 | 9.8 · 137 | 6 · 7 |
| `crash` | 18/18 · 18/18 | 7.5 · 357 | 7.5 · 403 | 8 · 6 |
| `failing-tests` | 18/18 · 17/18 | 7.8 · 70 | 7.9 · 124 | 8 · 9 |
| `shared-file` | 18/18 · 18/18 | 5.6 · 46 | 5.6 · 59 | 6 · 6 |
| `semantic-conflict` | 12/12 · 9/12 | 5.4 · 58 | 5.4 · 120 | 5 · 8 |
| `rate-limit` | 18/18 · 12/18 | 6.2 · 627 | 6.3 · 672 | 10 · 6 |
| `hopeless` | 15/15 · 15/15 | 9.9 · 45 | 10.0 · 120 | 8 · 7 |

Over all 24 runs of each tool:

| | Sisyphus | Bernstein |
|---|---|---|
| Packages delivered | 141 of 141 | 131 of 141 |
| Runs whose result passes all tests | 24 | 23 |
| False successes | 0 | 0 |
| False alarms | 0 | 13 |

The same two tools with agents that work 20 seconds on a package ([results-slow.json](results-slow.json)):

| Scenario | Packages delivered | Seconds to result | Seconds to exit | Agent calls |
|---|---|---|---|---|
| `independent` | 24/24 · 24/24 | 42 · 85 | 42 · 131 | 8 · 4 |
| `dependencies` | 18/18 · 18/18 | 82 · 233 | 82 · 246 | 6 · 7 |

What is behind the numbers:

- **Waiting.** Bernstein starts at most two agents in ten seconds for each kind of agent, and 4.1.3 has no setting
  for it. A start above that limit counts as a failed task, which it repeats after about 30 seconds. After an agent that
  crashed or was refused, it waits five minutes. Sisyphus starts agents as soon as their dependencies are merged and
  repeats after a short, growing pause.
- **Missing packages.** In `rate-limit`, Bernstein's own start limit used up the attempts of two packages after the
  provider worked again. In `semantic-conflict`, two packages that break each other stayed merged, so later ones
  failed as well. Its retry prompt contains the failed output in some attempts and not in others. That is why its result
  varies there: 4, 1, and 4 of 4 packages.
- **False alarms.** The same start limit makes Bernstein exit with an error although everything has arrived.
- **Where Bernstein is better.** It gives one agent all open packages of a role. In `independent` that took 4 calls
  instead of 8 and 11% less prompt text, which can cost less with a paid model.

## Limits

- The agent is simulated. The benchmark shows what an orchestrator does with good and bad work. It says
  nothing about how good a real agent's code is with either prompt. It also never runs the tests on its own, so
  a retry without the failed output cannot help it. A real agent may find the bug anyway.
- The author of the scenarios also works on Sisyphus, and Sisyphus was improved while running them. Bernstein
  was not. New scenarios from someone else would be a fairer test.
- Short agents make waiting times look large. With agents that work for minutes, the same fixed delays matter
  less.
- One computer, one version of each tool. Bernstein has much that is not measured here, such as cost limits,
  model routing, audit logs, and many more agent adapters.

## Run it

```bash
pnpm --filter @sisyphus/orchestrator build
```

```bash
node benchmarks/orchestrators/run.mjs --tool sisyphus --repeat 1
```

For the comparison, install Bernstein in an environment of its own and pass its path:

```bash
uv venv .bernstein && uv pip install --python .bernstein/bin/python bernstein==4.1.3
```

```bash
BERNSTEIN_COMMAND="$PWD/.bernstein/bin/bernstein" node benchmarks/orchestrators/run.mjs --out results.json
```

`--scenario`, `--repeat`, `--jobs`, and `--agent-seconds` change what runs. `--keep` keeps every repository,
prompt, and log for a closer look. Bernstein's servers use the ports from 8160 up; `BERNSTEIN_PORT` changes that.
