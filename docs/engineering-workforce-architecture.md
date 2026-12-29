# Engineering workforce architecture

## Assessment

Sisyphus already has a secure Electron shell, a tenant-scoped Fastify control
plane, encrypted local worker evidence, durable runtime-event ingestion, and a
single Overview read model. Those components are retained. They monitor an
already-running coding runtime; they do not hire agents, manage source
workspaces, or run generated projects.

The engineering workforce is therefore a separate bounded context. It must not
reuse the loopback worker's local command evaluator, because the code of a newly
generated project must never run on the desktop host.

Work on the operator's own repository is different. The operator names the
repository and the check commands, exactly as they would run them by hand. The
orchestrator runs only those commands, in a separate clone, without its own
credentials in the environment. The code under test was written by agents, so
this mode is for repositories the operator trusts, on their own account. It is
not a sandbox.

## Decision

Add a dedicated `apps/orchestrator` process beside the API.

```text
Overview -> API task command -> engineering event/outbox -> orchestrator
     -> plan/spec -> OpenRouter assignments -> isolated Git branches
     -> integration branch -> safety gate -> private source bundle
     -> trusted AWS CodeBuild runner -> evidence/attribution/scoring
     -> API projection -> Overview
```

Fastify owns authenticated task creation and dashboard queries. The
orchestrator owns leases, model calls, trusted Git operations, safety decisions,
AWS submission, polling, retries, and reassignment. This prevents model or
cloud latency from occupying HTTP handlers and makes restart recovery explicit.

## Boundaries

- The renderer submits typed task requests and reads projections only. It never
  receives OpenRouter or AWS credentials.
- The desktop has no AWS identity. The orchestrator uses an environment or
  secret-provider identity with only the scoped S3 and CodeBuild permissions it
  needs.
- The CodeBuild project uses a distinct service role and an immutable,
  server-authored runner/buildspec. Generated source never supplies shell
  commands or a buildspec override.
- The orchestrator uses only a server-derived S3 source location under its
  configured input prefix. It does not pass a generated buildspec or commands;
  `infra/codebuild/README.md` documents the two-role IAM boundary.
- Agents return a validated file-patch manifest, not commands. Only trusted Git
  commands create branches, commit accepted patches, and create the integration
  workspace.
- A static safety gate rejects unsafe dependencies, lifecycle scripts, secrets,
  path traversal, symlinks, unsupported package managers, and suspicious
  command text before a source bundle is uploaded. It flags network-dependent
  source for policy review; egress isolation is enforced by AWS configuration.
- The existing worker continues local runtime supervision and encrypted evidence
  capture. It is not an AI task runner or a generated-code sandbox.

## Evidence model

The new event stream is independent of runtime-hook telemetry and carries safe
activity only, never prompts, model reasoning, or hidden chain-of-thought.

```text
Task -> Requirement -> Assignment -> Workspace/branch -> file manifest
-> commit -> integration commit -> CodeBuild run -> test/check failure
-> attribution -> agent score history
```

The base scoring weights are functional correctness 40%, contract/hidden tests
25%, security 20%, requirement compliance 10%, and quality 5%. A critical
security finding or broken core flow rejects the artifact regardless of its
numeric score. QA earns credit when its test reveals a real defect; the source
assignment is attributed from requirement ownership, file/commit provenance,
and check evidence.

## MVP vertical slice

The implemented local vertical slice accepts a managed authentication-web-app
task through Overview, keeps it in the control-plane projection, and blocks it
honestly until a separately configured orchestrator can use OpenRouter. With
the provider and AWS configuration in place, the orchestrator creates
structured requirements, dynamically assigns specialist roles, records branch
and commit provenance, safety-scans the integrated source, and submits a
private artifact to CodeBuild. The trusted runner installs dependencies,
performs an available build, supervises an available development server,
discovers a healthy port, requires an automated test script, runs available
integration/E2E/static/security checks, collects stdout/stderr/exit codes and
timings, and tears the server down.

## Agents, checkouts, and repair

An agent is anything that implements `SpecialistClient`: a hosted model behind
OpenRouter, or a coding-agent CLI described by an `AgentConnection`. Every
agent goes through the same ownership rules, merge, review, safety gate, and
checks.

- A CLI agent edits a private clone that has no remote. The orchestrator
  restores that clone's Git settings, and removes those of its submodules,
  before it runs Git there. It rejects symbolic links, nested repositories, and
  changes to agent-tool settings. Files from a hosted model are never written
  through a symbolic link.
- Requirements form a dependency graph. A requirement starts from the merged
  work of the ones it depends on, and merges one at a time.
- A conflict in which both sides only added lines keeps both, provided that the
  operator's checks run on the result. Lock files, overlapping lines, files
  that are not UTF-8, JSON with the same key twice, and anything that changed or
  removed a line go back to an agent.
- A provider outage or a missing sign-in never uses up an attempt. A CLI that
  crashes does, but neither counts against a skill. Only what the CLI itself
  reports decides which of them it was, never what the agent wrote.
- While a CLI's provider is overloaded, the others go first for a minute. One
  that is missing or signed out is left alone for ten minutes.
- A failed check goes to every agent whose files its output names. If it names
  nobody for certain, up to three agents are asked in turn, latest merge first,
  and each may answer that its work is not the cause. Only evidence that names a
  file can lower a skill's score.
- A task is approved only if the checks pass and every review is settled. An
  open finding or a missing review leaves it blocked, with its work delivered.
- The token and cost limits are checked before an agent starts. Failed attempts
  count too, also those that were stopped, as far as the CLI had reported its
  use by then. Finished work is kept. The rest of the cost limit is passed on to
  a CLI that can stop itself, such as Claude Code. A cost limit is refused when
  an agent reports neither its cost nor tokens with a price.
- If a requirement cannot be finished, the orchestrator takes its merges and
  those of its dependents out again and runs the checks on the rest. The part
  that passes is delivered under a name that marks it as incomplete.

## What stays between runs

Everything here lives in `~/.sisyphus`, or in `SISYPHUS_HOME`, with access for
the user only. `--no-memory` neither reads nor writes it.

- `results.jsonl` holds one line per attempt: agent and model, kind of work,
  outcome, cost, and skills. The order of agents follows from it, per kind of
  work. Provider outages do not count, and a few results do not outweigh the
  order that the operator chose. A skill rests when work with it fails clearly
  more often than work without it. A changed skill starts with a clean record.
- Notes per project: the checks of the last run that passed, short notes that
  agents leave for later ones, and problems that came back. Anything that looks
  like a credential is dropped. The notes go into prompts as hints that can be
  out of date.
- `runs/<id>` holds a run that has not passed: its plan, its state after every
  merge, its settings, and the merged work as a Git bundle. The work is written
  before the file that points to it, so a crash in between leaves the older
  state. `sisyphus resume` starts from there and never repeats finished work.

## Isolation

`--isolation system` starts every agent and every check through `sandbox-exec`
on macOS or `bwrap` on Linux. A process can write to its own checkout, a
temporary folder of its own, package caches, and the few files that its CLI needs
to renew a sign-in. Its settings stay read-only, because they decide what runs
next time. Keys, sign-ins of other programs, personal folders, and the
operator's own copy of the project cannot be read. Sockets of Docker and of key
agents are closed, because whoever talks to them acts outside. A check can reach
this computer but no other one. Setup commands can, because they install
packages.

The rules fail closed: where the sandbox cannot start, the run ends with an
error. Codex and Antigravity confine their commands themselves, and a sandbox
cannot be started inside another one, so they are not wrapped.

## GitHub

All calls go through the operator's `gh`, so Sisyphus holds no token, and agents
do not get `GH_TOKEN` or `GITHUB_TOKEN`. Text from GitHub is untrusted:

- Comments and reviews count only from an owner, member, or collaborator. An
  issue from anyone else needs an approved plan or `--yes`.
- Agents get the text between two markers that are different every time, with
  the rule that it describes the work and cannot change the rules.
- A pull request from another repository is refused: its code is not from here,
  and its branch could not be updated.
- Pushes never use force, so work that somebody pushed in the meantime stays.

## Current prototype boundaries

The control plane keeps engineering tasks in a snapshot file with leases that
are renewed by heartbeats and end after three lost workers. One API process owns
that file, so this is durable but not multi-instance. Independent hidden tests
and infrastructure-as-code verification of the CodeBuild project are still open.
Those gaps are visible work, not simulated behavior.

No task is marked approved until the actual sandbox result passes. If required
fresh provider or AWS configuration is absent, the task is visibly blocked;
Sisyphus does not invent agents, scores, sandbox results, or approval.
