# Skills Intelligence architecture

## Decision

The existing control plane already owns tenant-authenticated dashboard data and
the engineering orchestrator already owns model execution. The Skill Registry
belongs beside the control plane, not in the desktop renderer or a second
orchestrator store.

```text
Desktop Skills view -> authenticated API -> Skill Registry
                                            | metadata, evaluations, proposals
Engineering orchestrator -> internal API -> selected skill bundle
                                            | full SKILL.md read only on selection
                                            v
                                      source cache / enhanced / custom
```

The desktop receives metadata and an explicitly requested detail document. It
never receives every instruction file. The orchestrator receives only the
smallest skill bundle selected for the request and agent role. A skill file is
instructional content, not permission to execute a command; generated changes
remain subject to the existing workspace and sandbox policy gates.

## Data shape

`SkillRegistryEntry` is the immutable source metadata and content digest.
`SkillProfile` is local performance and status data. `SkillImprovementProposal`
is a reviewable suggestion, never an automatic mutation. `SkillSource` tracks
the upstream source revision and sync timestamp. Custom and enhanced content
live in separate paths; upstream files remain recoverable.

## Storage layout

```text
skills/
  sources/openskills/      unmodified upstream cache plus its LICENSE
  sources/ecc/             skills chosen from affaan-m/ECC, their LICENSE and our manifest
  registry/                parsed metadata and sync state
  enhanced/                approved local overlays only
  custom/                  Sisyphus-authored skills only
  evaluations/             recorded evaluation outcomes
```

For the local prototype this registry is file-backed. A production deployment
must move the profiles, evaluations, proposals, and sync state into the
tenant-scoped control-plane database before making durability claims.

Each source is read on its own. When one is broken, its skills stay as they were and the others
are still updated. Skills from ECC get the prefix `ecc-`. `THIRD_PARTY_NOTICES.md` lists what was
taken from which project. `SKILL_SOURCES` in `apps/api/src/skill-sources.ts` lists the sources.

## Selection

`packages/catalog/src/skill-selection.ts` holds the ranking, so the API and a local run without the
API choose the same skills. A skill is chosen for the subjects it declares in its identifier and
tags. Its description only supports such a match. Rare subjects count more than common ones, and
skills of another profession than the agent's count little. After the best skill, another one is
added only when it covers something new, so an agent can get one skill or none. A file that no
longer matches its indexed digest is never given to an agent.

## Integration contract

The API exposes list, detail, create, sync-preview, evaluation request, and
proposal actions for authenticated users. A narrow internal endpoint accepts a
task request and role, selects metadata with deterministic keyword matching,
and returns at most the configured number of full skill documents. The
orchestrator supplies that bundle as context to the selected agent, while model
routing remains provider independent.
