# Sisyphus

Sisyphus supervises coding agents. It selects one managed skill for each prompt, grades root-agent and subagent completions, issues at most two corrective retries, and quarantines skill versions that repeatedly fail verified work.

It also runs a whole team of coding agents on a Git repository: it plans a request, gives each part to a specialist in its own copy of the project, merges the results, sends failures back to the agent that caused them, and adds the finished work as a new branch. See [Run a team of coding agents](#run-a-team-of-coding-agents).

The Codex integration is the v1 enforcement path. Claude Code, Cursor, and OpenCode adapters are included as capability-gated parser prototypes: they use the same domain contract and conformance kit, but never claim an enforcement feature that their runtime cannot prove. See [runtime adapter status](adapters/README.md).

## Repository layout

| Path | Purpose |
|---|---|
| `packages/domain` | Runtime-neutral observations, decisions, capabilities, and identifiers |
| `packages/kernel` | Skill resolution, evaluation, retries, quarantine, and replay |
| `packages/catalog` | Immutable canonical skills and runtime-specific wrappers |
| `packages/adapter-kit` | Adapter contract and conformance suite |
| `adapters/*` | Codex, Claude Code, Cursor, and OpenCode translations |
| `apps/worker` | Loopback worker, encrypted evidence, SQLite state, and cloud outbox |
| `apps/orchestrator` | Plans requests, runs coding agents in isolated checkouts, merges, tests, and delivers |
| `apps/api` | Fastify control plane, judge broker, signed policy bundles, and PostgreSQL schema |
| `packages/ui` | Shared dashboard and typed client contract |
| `apps/web` | Hosted Next.js dashboard |
| `apps/desktop` | Electron app for macOS and Windows: runs on this computer, and the shared dashboard |
| `apps/macos` | Native macOS app in Swift: runs on this computer |
| `plugins/sisyphus-codex` | Installable Codex lifecycle-hook bundle |
| `skills` | Skill library and registry, with the license of each source |
| `benchmarks/orchestrators` | Repeatable comparison with another orchestrator |
| `benchmarks/real-agents` | Small tasks for a real coding agent, graded with tests it has not seen |

For the decision path and trust boundaries, see [Architecture](docs/architecture.md). For the design tradeoffs, see [Design rationale](docs/design-rationale.md).

## Prerequisites

- Node.js 22 or newer
- pnpm 10 through Corepack
- PostgreSQL 17 for control-plane persistence work
- For the native macOS app: a Mac with the Xcode command line tools (`xcode-select --install`)

## Verify the repository

```sh
corepack enable
pnpm install
pnpm verify
```

`pnpm verify` checks runtime boundaries, strict TypeScript compilation, tests,
production builds, an unpacked Electron release, the authenticated worker bundled
inside that release, and one complete run in the packaged app. GitHub runs the same checks
for every pull request, and installs and starts the Windows app when it could have changed. The live PostgreSQL isolation suite runs when
`SISYPHUS_TEST_DATABASE_URL` points to a disposable test database; otherwise that one
test is reported as skipped. A skipped live suite does not verify a deployment's
migration head, grants, role separation, or row-level security policies. Run the live
suite against each deployment environment before release.

## Run a team of coding agents

This works on one computer and needs no API server, database, or extra account. The coding agents use the sign-in they already have.

```sh
pnpm build
pnpm sisyphus connections
pnpm sisyphus run --repo ../my-project --verify "npm test" "Add rate limiting to the public API"
```

`connections` shows which agents are installed. `run` shows you the plan first: start it, edit it, or decline it. At the end it tells you the name of the branch with the result. Your working tree and your current branch stay as they are.

| Command | What it does |
|---|---|
| `sisyphus run "request"` | Plans the request, builds it, reviews it, tests it, and adds the result as a new branch |
| `sisyphus run --issue 12 --pull-request` | Does the same for a GitHub issue, then pushes the branch and opens a pull request |
| `sisyphus repair 34` | Fixes the failed checks and open comments of a pull request, tests the result, and pushes it there. `--watch` waits for the new checks and repeats this up to three times |
| `sisyphus runs`, `sisyphus resume` | Lists runs that did not pass, and continues one with its plan and its finished work |
| `sisyphus memory` | Shows, or deletes with `--clear`, what Sisyphus has learned about this project and about your agents |

| Connection | Command it uses | Checked against |
|---|---|---|
| `claude-code` | `claude` | The real CLI (2.1.352) and its documentation |
| `codex` | `codex` | Documentation |
| `opencode` | `opencode` (1.x and 2.x) | Documentation and source |
| `antigravity` | `agy` | Documentation |
| `gemini`, `copilot`, `qwen`, `grok`, `aider` | The command of the same name | Documentation |

Any other agent that takes a prompt and edits files works through `SISYPHUS_AGENT_CUSTOM_CONNECTIONS`. By default an agent may read and edit files in its own checkout; shell commands are refused, switched off, or kept in that agent's own sandbox. `SISYPHUS_AGENT_ARGUMENTS` can allow more, such as one test command. If an agent is not signed in, or its provider is overloaded or down, the next installed one takes over, starting from a clean copy.

What happens during a run:

1. An agent plans the request as work packages with dependencies. `--plan FILE` uses your own plan instead.
2. Packages that do not depend on each other run at the same time, each in a private clone. An agent never sees another agent's unfinished work.
3. Finished work is merged one package at a time. When two agents only added lines at the same place, and `--verify` will test the result, Sisyphus keeps both. Any other conflict goes back to one agent, which starts again from the merged code.
4. If the plan asks for a reviewer, it reads the merged project. A safety check looks for credentials and dangerous files, and then every `--verify` command runs. A review that found something nobody fixed, or that never happened, keeps the result from counting as passed.
5. Failed output goes to the agents whose files it names. If it names nobody, up to three agents look at it in turn. Each agent has three attempts. A provider outage does not use one up.
6. If one package still fails, Sisyphus leaves it out, tests the rest, and delivers the part that passes on a branch that ends in `-needs-attention`.

The exit code is 0 only when the whole request passed. Without any check, the result is reviewed but not tested, and Sisyphus says so. `--verify auto` finds the project's own test command.

**Cost.** `--max-cost 1.50` starts no further agent once the work has cost that much, and keeps the work that is already done. `--max-tokens` does the same with tokens. A cost limit needs agents that report their cost, or a price in `SISYPHUS_AGENT_PRICES`; with any other agent Sisyphus refuses the limit instead of pretending to keep it. `--model claude-code=haiku,sonnet` names models from the cheapest to the strongest: easy packages start with the first one, and a failed attempt moves up to the next.

**What it learns.** Sisyphus keeps the result of every attempt, so agents that did a kind of work well come first the next time, and a skill that keeps failing is left out for a while. It also remembers the checks of the last run that passed, notes that agents leave for the next one, and problems that came back. All of this stays in `~/.sisyphus` on your computer. `--no-memory` turns it off for one run.

**Isolation.** Agents and check commands run with your user account, so use repositories that you trust. `--isolation system` limits them with the sandbox of macOS, or with bubblewrap on Linux: they can change only their own copy of the project and package caches, they cannot read your documents, keys, browser data or your own copy of the project, and the checks have no internet. It has three limits. Codex and Antigravity use their own sandbox instead, which protects less. An agent whose sign-in is in the macOS keychain can open the keychain; a sign-in through a variable such as `CLAUDE_CODE_OAUTH_TOKEN` avoids that. Windows has nothing comparable, so the option ends with an error there.

**GitHub.** Issues and pull requests go through your own `gh` command. Text from GitHub can be written by anyone, so comments count only from people who can push to the repository, an issue from anyone else needs your approval of the plan or `--yes`, and agents get the text marked as a description, not as instructions. Before it opens a pull request, Sisyphus checks that this would not publish other commits of yours. A result that no command has tested arrives as a draft.

To run requests from the dashboard instead, set `SISYPHUS_AGENT_CONNECTIONS` and `SISYPHUS_TARGET_REPOSITORY` for the orchestrator. All settings are in [.env.example](.env.example).

### Desktop apps

Both apps start the same `sisyphus` command, so a run behaves the same as in the terminal. You choose a project, describe the work, and watch the packages. The apps keep a laptop awake during a run, and they ask before they close one.

| App | Runs on | Needs | Build it with | Result |
|---|---|---|---|---|
| Electron | macOS | Git and a coding agent | `pnpm --filter @sisyphus/desktop package:mac` | `apps/desktop/release/*.dmg` |
| Electron | Windows, x64 | Git and a coding agent | `pnpm --filter @sisyphus/desktop package:win` | `apps/desktop/release/*.exe` |
| Swift | macOS 14 or newer | Git, a coding agent, and Node.js 22 or newer | `pnpm macos:build` | `apps/macos/build/Sisyphus for Mac.app` |

The apps show the plan before the work starts, and let you change it. They can also start from an issue, repair a pull request, limit the cost, and continue a run that did not finish.

The Electron app also has the team dashboard on its second tab. It needs a control plane; see [Run the local stack](#run-the-local-stack).

Neither app is signed with a paid developer certificate. On a computer other than the one that built it, macOS blocks the first start until you allow it under System Settings, Privacy & Security, and Windows SmartScreen shows a warning first.

### How it compares

[Bernstein](https://github.com/sipyourdrink-ltd/bernstein) is an open-source orchestrator that does the same job. In a [repeatable benchmark](benchmarks/orchestrators/README.md) with eight scenarios, three runs each, and the same simulated agents:

| | Sisyphus | Bernstein 4.1.3 |
|---|---|---|
| Packages delivered | 141 of 141 | 131 of 141 |
| Reported a failure although everything had arrived | 0 of 24 runs | 13 of 24 runs |
| Median time to the result, by scenario | 5.4 to 9.9 s | 45 to 627 s |
| Agent calls, all scenarios | 59 | 53 |

Bernstein needs fewer agent calls, because one agent gets several packages. The agents are simulated and work two seconds on a package, which makes fixed waiting times look large, and the scenarios were written for Sisyphus. The benchmark page has the method and the limits.

A [second test](benchmarks/real-agents/README.md) gives 15 programming tasks to a real agent, Claude Code with Haiku, and grades the results with hidden tests. Each task fits one agent:

| | Through Sisyphus | Claude Code alone |
|---|---|---|
| Results that pass the hidden tests | 42 of 45 | 45 of 45 |
| Median time | 59 s | 26 s |
| Average cost | 2.4 cents | 1.2 cents |

So give a task that fits one agent to one agent. Sisyphus is meant for work with several large parts, for several different agents in one run, and for work that has to be reviewed, tested, and delivered as a branch or pull request without you. The test does not measure how much it helps there.

### Skills

Each agent receives up to three skills that fit its role and its work package. They come from two libraries, both under the MIT license:

- [ECC](https://github.com/affaan-m/ECC) by Affaan Mustafa, in `skills/sources/ecc`
- [OpenSkills](https://github.com/CODE-SAURABH/OpenSkills) by CODE-SAURABH, in `skills/sources/openskills`

[Third-party notices](THIRD_PARTY_NOTICES.md) has the full license texts. Neither project endorses Sisyphus.

## Run the local stack

Copy `.env.example` into your shell environment. The worker requires four distinct local credentials: an evidence key plus hook, MCP, and desktop bearer tokens. Generate development values with Node.js:

```sh
node -e "const c=require('node:crypto'); console.log('SISYPHUS_EVIDENCE_KEY='+c.randomBytes(32).toString('base64')); for (const n of ['SISYPHUS_HOOK_TOKEN','SISYPHUS_MCP_TOKEN','SISYPHUS_DESKTOP_TOKEN']) console.log(n+'='+c.randomBytes(32).toString('base64url'))"
```

Set the printed values in the shell that launches the worker. Launch Codex from a shell containing the same hook and MCP values. The Electron app labels Codex as `setup required` until both shared values are present; it never exposes OS-stored secrets to the renderer.

Then start the services in separate terminals:

```sh
pnpm --filter @sisyphus/worker dev
pnpm --filter @sisyphus/api dev
pnpm --filter @sisyphus/web dev
```

The hosted dashboard shows connection guidance when its control-plane or Supabase
settings are absent. It does not load sample records. Configure
`SISYPHUS_WEB_API_URL`, `SISYPHUS_WEB_ORIGIN`,
`NEXT_PUBLIC_SUPABASE_URL`, and
`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` for the web app. Configure
`SISYPHUS_SUPABASE_URL` for the API. The Next.js server forwards the signed user
access token, and the API verifies the token against the project's ES256 JWKS.
Worker and device credentials keep their existing opaque-token flow. Partial hosted
configuration fails closed. See [the hosted dashboard guide](apps/web/README.md).

Electron provisions its bundled worker in one of three strict modes:

- `offline-default` applies when no policy file or cloud identity is present. The
  worker uses its built-in policy and does not connect to the control plane.
- `local-policy` applies when only `SISYPHUS_POLICY_FILE` is present. The worker loads
  that file and stays offline.
- `cloud-managed` requires the policy file, control-plane origin, tenant and device
  identity, adapter installation, local runtime profile, configuration digest, and at
  least one trusted policy key. Partial cloud configuration fails closed.

For the first `cloud-managed` launch, `SISYPHUS_DEVICE_TOKEN` can supply the enrolled
device credential. Electron encrypts it with `safeStorage`; later launches can load it
from the device secret store. Electron also stores the evidence key and the hook, MCP,
and desktop credentials through the same operating-system boundary. If secure storage
is unavailable, managed-worker startup fails. None of these secrets enters the
renderer process.

Set `SISYPHUS_API_URL` and `SISYPHUS_DESKTOP_API_TOKEN` together to connect the
renderer dashboard to a real control plane. The dashboard token remains in the
Electron main process and reaches the renderer only through validated IPC responses.
With both settings absent, the dashboard tab says what it needs, and runs on this
computer still work.

The sample [worker policy](examples/worker-policy.json) imports an immutable canonical
skill and matches it by prompt trigger. It disables cloud evidence excerpts. A local
or signed policy can instead enable `redacted-excerpts`, choose the permitted sources,
and set a maximum of 4,000 characters.

The same file can limit local storage with `retention.maximumAgeDays` (default 30) and
`retention.maximumEvidenceMegabytes` (default 512). Its `deterministicChecks` have to fit
into the eight seconds that a stop hook waits, so the worker refuses to start when their
timeouts add up to more than about 7.5 seconds. Run slower checks in CI.

Runtime wrapper files are optional. When present, the worker verifies their declared
SHA-256 hash before startup and returns the matching wrapper from the activation tool.
Without a wrapper, it returns the canonical snapshot. `plugin-resource` references
fail closed until the worker has a trusted resource loader; the worker never falls
back to canonical content for a configured but unreadable wrapper.

To prepare PostgreSQL, start `compose.yaml` and run the API migration with the schema
owner URL. Serve requests with the separate restricted application URL shown in
`.env.example`:

```sh
docker compose up -d postgres
pnpm --filter @sisyphus/api migrate
```

The Compose initialization script creates `sisyphus_app` only for a fresh development
volume. PostgreSQL does not rerun initialization scripts for an existing volume; add
the role manually or recreate only a disposable development volume before migrating.

## Codex plugin

The v1 plugin bundle is in `plugins/sisyphus-codex`. Its lifecycle hooks send vendor events only to the loopback worker. If the worker is unavailable, the hooks return valid fail-open responses without printing prompt or tool content.

Both local transports authenticate the worker before releasing private data. Hooks perform an HMAC challenge before posting a vendor event. Codex talks to a bundled stdio MCP proxy, which performs the same challenge before reading tool arguments or sending its bearer token to the loopback port.

The Codex hook uses nested deadlines. The plugin command has a 15-second budget, the
supervision request has 10 seconds, and the judge decision has 8 seconds. Runtime
version probing and each worker challenge have a 1-second budget. A timeout returns a
valid fail-open or `inconclusive` result at the boundary that owns that deadline.

Validate the bundle before installing or publishing it:

```sh
python ~/.codex/skills/.system/plugin-creator/scripts/validate_plugin.py plugins/sisyphus-codex
```

## Security and enforcement guarantees

- Full prompts, outputs, transcripts, tool evidence, and deterministic evaluator
  stdout and stderr remain in the encrypted local vault.
- Cloud evidence excerpts are disabled when `cloudEvidence` is absent or set to
  `disabled`. Only a local or signed policy can enable bounded, locally redacted
  excerpts for named sources.
- The worker projection structurally excludes native vendor payloads and screens credential-shaped values. The hosted service cannot independently prove that a generic excerpt came from the current device redactor; redaction lineage remains a deployment limitation until device attestation is added.
- Failed local redaction blocks upload and judge requests.
- Authenticated user or device credentials determine tenant scope; request bodies cannot select a tenant.
- Every run stores its runtime and adapter versions plus its capability snapshot.
- Every run also stores the adapter installation and runtime profile that produced it;
  capability changes affect only later runs.
- Unsupported policy actions degrade to visibly labeled observation.
- Only verified skill activation contributes to quarantine.
- Before the hosted service checks quarantine eligibility, it keeps only the latest
  completion for each run and logical work item. The latest record must also have
  verified attribution, enforced coverage, and supported managed routing or tool
  prevention.
- A skill version is the team-wide sanction cohort across all eligible runtimes. This
  catches failures in a canonical skill even when different runtimes produced them.
  Dashboard rankings remain separate comparison cohorts.
- A comparison cohort includes the runtime, runtime profile, adapter installation,
  runtime version, adapter version, full capability snapshot, attribution class, and
  enforcement class.
- Duplicate vendor events replay the stored decision without consuming another retry or failure sample.
- An expired signed policy keeps its denials and stricter limits. Its allowances stop until
  the worker receives a current signature, and the desktop app says so.
- Signed policy bundles are restored and reverified before the worker listens. Repeated
  unchanged policy reads return the same signed revision, while changed policy state
  reserves a new append-only revision.

Development credentials, generated signing keys, the example policy, and the in-memory API seed are not production identity or key management. Production startup stays fail-closed unless the PostgreSQL repository, migrations, and tenant policies initialize successfully.
