import type { LocalAgent } from "@sisyphus/ui";
import type { LocalRunAnswer } from "@sisyphus/ui/contracts";
import React, { type FormEvent, useCallback, useEffect, useState } from "react";
import type { EarlierRun, LocalRunInput, LocalRunState, LocalRunView } from "../local-run-view.js";
import { PlanCard } from "./PlanCard.js";
import {
  duration,
  money,
  requirementLabel,
  reviewCommand,
  runHeadline,
  splitCommands,
  verdictLabel,
  verdictTone,
} from "./local-run-text.js";

/** Windows has nothing that could keep a program inside one folder without a setup by an administrator. */
const onWindows = navigator.userAgent.includes("Windows");

function message(error: unknown): string {
  // Electron puts its own words in front of an error from the main process.
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/u, "")
    : "Something went wrong.";
}

/** Runs a request on a project of this computer. It needs no account and no control plane. */
export function LocalRunScreen({ hidden, onBusy }: { hidden: boolean; onBusy: (busy: boolean) => void }) {
  const [view, setView] = useState<LocalRunView>();
  const [problem, setProblem] = useState<string>();
  const busy = view?.run != null && view.run.status !== "finished";

  const update = useCallback(async (next: () => Promise<LocalRunView>): Promise<boolean> => {
    try {
      setView(await next());
      setProblem(undefined);
      return true;
    } catch (error: unknown) {
      setProblem(message(error));
      return false;
    }
  }, []);

  useEffect(() => {
    void update(() => window.sisyphusDesktop.getLocalRunView());
  }, [update]);

  useEffect(() => {
    onBusy(busy);
    if (!busy) return;
    const timer = window.setTimeout(() => void update(() => window.sisyphusDesktop.getLocalRunView()), 700);
    return () => window.clearTimeout(timer);
  }, [busy, onBusy, update, view]);

  return (
    <main className="local-run" hidden={hidden}>
      {view === undefined ? (
        <p className="local-run__note">{problem ?? "Loading…"}</p>
      ) : (
        <>
          <RunForm
            busy={busy}
            problem={problem}
            view={view}
            onChooseProject={() => void update(() => window.sisyphusDesktop.chooseLocalProject())}
            onStart={(input) => update(() => window.sisyphusDesktop.startLocalRun(input))}
          />
          <section className="local-run__progress" aria-live="polite">
            {view.run === null ? <Welcome /> : (
              <RunProgress
                run={view.run}
                onAnswer={(answer) => update(() => window.sisyphusDesktop.answerLocalRun(answer))}
                onResume={() => void update(() => window.sisyphusDesktop.resumeLocalRun())}
                onStop={() => void update(() => window.sisyphusDesktop.stopLocalRun())}
              />
            )}
            <EarlierRuns runs={view.earlier.filter((earlier) => earlier.id !== view.run?.id)} />
          </section>
        </>
      )}
    </main>
  );
}

function RunForm({ busy, problem, view, onChooseProject, onStart }: {
  busy: boolean;
  problem: string | undefined;
  view: LocalRunView;
  onChooseProject: () => void;
  onStart: (input: LocalRunInput) => Promise<boolean>;
}) {
  const { settings, project } = view;
  const [agents, setAgents] = useState<readonly LocalAgent[]>();
  const [agentProblem, setAgentProblem] = useState<string>();
  const [chosen, setChosen] = useState<readonly string[] | undefined>(settings.agents.length === 0 ? undefined : settings.agents);
  const [request, setRequest] = useState("");
  const [checks, setChecks] = useState(settings.checks.join("\n"));
  const [setup, setSetup] = useState(settings.setup.join("\n"));
  const [parallelAgents, setParallelAgents] = useState(String(settings.parallelAgents));
  const [tokenLimit, setTokenLimit] = useState(settings.tokenLimit === null ? "" : String(settings.tokenLimit));
  const [skills, setSkills] = useState(settings.skills);
  const [task, setTask] = useState<LocalRunInput["task"]>("request");
  const [number, setNumber] = useState("");
  const [costLimit, setCostLimit] = useState(settings.costLimit === null ? "" : String(settings.costLimit));
  const [models, setModels] = useState(settings.models.join("\n"));
  const [showPlan, setShowPlan] = useState(settings.showPlan);
  const [isolate, setIsolate] = useState(settings.isolate);
  const [pullRequest, setPullRequest] = useState(settings.pullRequest);

  const findAgents = useCallback(async () => {
    setAgents(undefined);
    setAgentProblem(undefined);
    try {
      setAgents(await window.sisyphusDesktop.listLocalAgents());
    } catch (error: unknown) {
      setAgents([]);
      setAgentProblem(message(error));
    }
  }, []);
  useEffect(() => void findAgents(), [findAgents]);

  const installed = agents?.filter((agent) => agent.installed) ?? [];
  const missing = agents?.filter((agent) => !agent.installed) ?? [];
  const selected = installed.map(({ id }) => id).filter((id) => chosen === undefined || chosen.includes(id));
  const ready = !busy && project !== null && selected.length > 0 &&
    (task === "request" ? request.trim().length >= 3 : /^[1-9]\d{0,8}$/u.test(number.trim()));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready) return;
    const started = await onStart({
      request: request.trim(),
      agents: [...selected],
      checks: splitCommands(checks),
      setup: splitCommands(setup),
      parallelAgents: Number(parallelAgents),
      tokenLimit: tokenLimit.trim() === "" ? null : Number(tokenLimit),
      skills,
      task,
      number: task === "request" ? null : Number(number),
      costLimit: costLimit.trim() === "" ? null : Number(costLimit),
      models: splitCommands(models),
      showPlan,
      isolate: isolate && !onWindows,
      pullRequest,
    });
    if (started) {
      setRequest("");
      setNumber("");
    }
  }

  return (
    <form className="local-run__form" onSubmit={(event) => void submit(event)}>
      <h1>New run</h1>
      <div className="local-run__field">
        <span>Project</span>
        <button className="local-run__project" disabled={busy} type="button" onClick={onChooseProject}>
          <strong>{project?.name ?? "Choose a folder"}</strong>
          <small>{project?.path ?? "It has to be a Git repository with at least one commit."}</small>
        </button>
      </div>
      <div className="local-run__pair">
        <label className="local-run__field">
          <span>Start from</span>
          <select value={task} onChange={(event) => setTask(event.target.value as LocalRunInput["task"])}>
            <option value="request">A description</option>
            <option value="issue">A GitHub issue</option>
            <option value="pull-request">A pull request to repair</option>
          </select>
        </label>
        {task === "request" ? null : (
          <label className="local-run__field">
            <span>Number on GitHub</span>
            <input min={1} placeholder="12" required step={1} type="number" value={number} onChange={(event) => setNumber(event.target.value)} />
          </label>
        )}
      </div>
      {task !== "pull-request" ? null : (
        <small>Sisyphus fixes its failed checks and open comments, tests the result and pushes it to the pull request.</small>
      )}
      <label className="local-run__field">
        <span>{task === "request" ? "What should be built?" : "Anything to add?"}</span>
        <textarea
          maxLength={20_000}
          placeholder="Add a page that lists all orders and can filter them by date"
          rows={5}
          value={request}
          onChange={(event) => setRequest(event.target.value)}
        />
      </label>
      <fieldset className="local-run__field">
        <legend>Coding agents</legend>
        {agents === undefined ? <small>Looking for installed agents…</small> : null}
        {agentProblem === undefined ? null : <small className="local-run__problem">{agentProblem}</small>}
        {agents !== undefined && agentProblem === undefined && installed.length === 0 ? (
          <small>No coding agent was found. Install one from the list below and sign in to it.</small>
        ) : null}
        {installed.map((agent) => (
          <label className="local-run__choice" key={agent.id}>
            <input
              checked={selected.includes(agent.id)}
              type="checkbox"
              onChange={(event) => setChosen(event.target.checked
                ? [...selected, agent.id]
                : selected.filter((id) => id !== agent.id))}
            />
            <span>{agent.label}</span>
            <small>{agent.version ?? ""}</small>
          </label>
        ))}
        {missing.length === 0 ? null : (
          <details>
            <summary>{missing.length} more can be installed</summary>
            <ul className="local-run__missing">
              {missing.map((agent) => (
                <li key={agent.id}><span>{agent.label}</span><small>{agent.homepage ?? ""}</small></li>
              ))}
            </ul>
          </details>
        )}
        <button className="local-run__quiet" disabled={agents === undefined} type="button" onClick={() => void findAgents()}>
          Look again
        </button>
      </fieldset>
      <label className="local-run__field">
        <span>Commands that must succeed</span>
        <textarea placeholder="npm test" rows={2} value={checks} onChange={(event) => setChecks(event.target.value)} />
        <small>One per line. “auto” finds the project’s own. Empty uses those of the last run that passed here.</small>
      </label>
      <details className="local-run__more">
        <summary>More options</summary>
        <label className="local-run__field">
          <span>Commands to run before the checks</span>
          <textarea placeholder="npm ci" rows={2} value={setup} onChange={(event) => setSetup(event.target.value)} />
        </label>
        <label className="local-run__field">
          <span>Cost limit in dollars</span>
          <input min={0.01} placeholder="None" step={0.01} type="number" value={costLimit} onChange={(event) => setCostLimit(event.target.value)} />
        </label>
        <div className="local-run__pair">
          <label className="local-run__field">
            <span>Agents at the same time</span>
            <input max={12} min={1} required type="number" value={parallelAgents} onChange={(event) => setParallelAgents(event.target.value)} />
          </label>
          <label className="local-run__field">
            <span>Token limit</span>
            <input min={1_000} placeholder="None" step={1} type="number" value={tokenLimit} onChange={(event) => setTokenLimit(event.target.value)} />
          </label>
        </div>
        <label className="local-run__field">
          <span>Models</span>
          <textarea placeholder="claude-code=haiku,sonnet" rows={2} value={models} onChange={(event) => setModels(event.target.value)} />
          <small>One agent per line, cheapest model first. Easy work starts with the first one, and a failed attempt moves up.</small>
        </label>
        <label className="local-run__choice">
          <input checked={skills} type="checkbox" onChange={(event) => setSkills(event.target.checked)} />
          <span>Give the agents matching skills</span>
        </label>
        <label className="local-run__choice">
          <input checked={showPlan} type="checkbox" onChange={(event) => setShowPlan(event.target.checked)} />
          <span>Show me the plan before the work starts</span>
        </label>
        {onWindows ? null : (
          <label className="local-run__choice">
            <input checked={isolate} type="checkbox" onChange={(event) => setIsolate(event.target.checked)} />
            <span>Keep agents and checks away from my other files</span>
          </label>
        )}
        {task === "pull-request" ? null : (
          <label className="local-run__choice">
            <input checked={pullRequest} type="checkbox" onChange={(event) => setPullRequest(event.target.checked)} />
            <span>Open a pull request on GitHub when it passed</span>
          </label>
        )}
      </details>
      {problem === undefined ? null : <p className="local-run__problem" role="alert">{problem}</p>}
      <button className="local-run__start" disabled={!ready} type="submit">{busy ? "A run is in progress" : "Start"}</button>
      <small>
        Agents start from your last commit; changes you have not committed are not included.
        They use your own accounts, so a run counts toward your limits there.
      </small>
    </form>
  );
}

function Welcome() {
  return (
    <div className="local-run__card">
      <h2>The result arrives as a new branch</h2>
      <p>
        Sisyphus splits your request into packages, gives each one to an agent in its own copy of the project,
        merges the work, reviews it and runs your commands. Your files and your current branch stay as they are.
      </p>
    </div>
  );
}

function RunProgress({ run, onAnswer, onResume, onStop }: {
  run: LocalRunState;
  onAnswer: (answer: LocalRunAnswer) => Promise<boolean>;
  onResume: () => void;
  onStop: () => void;
}) {
  const seconds = run.result?.seconds ?? (Date.now() - Date.parse(run.startedAt)) / 1_000;
  const requirements = run.operation?.requirements ?? [];
  const problems = run.result === null || run.result.verdict === "passed" || run.result.verdict === "not-tested"
    ? []
    : (run.operation?.evidence ?? []).filter(({ outcome }) => outcome !== "passed").slice(-3);
  return (
    <>
      <div className="local-run__card">
        <div className="local-run__headline">
          <div>
            <span className={`local-run__verdict local-run__verdict--${verdictTone(run)}`}>{runHeadline(run)}</span>
            <small>
              {run.status === "finished" && run.result === null ? "" : duration(seconds)}
              {run.result?.dollars == null || run.result.dollars === 0 ? "" : ` · ${money(run.result.dollars)}`}
            </small>
          </div>
          {run.status === "finished" ? null : (
            <button className="local-run__stop" disabled={run.status === "stopping"} type="button" onClick={onStop}>
              {run.status === "stopping" ? "Stopping…" : "Stop"}
            </button>
          )}
          {run.status === "finished" && run.result?.resumable === true ? (
            <button className="local-run__stop" type="button" onClick={onResume}>Continue from here</button>
          ) : null}
        </div>
        <h2>{run.request.length > 280 ? `${run.request.slice(0, 277)}…` : run.request}</h2>
        <small>{run.project}{run.agents.length === 0 ? "" : ` · ${run.agents.join(", ")}`}</small>
        {run.checks === null ? null : (
          <small>{run.checks.length === 0 ? "No command will test the result." : `Tested with ${run.checks.join(", ")}`}</small>
        )}
        {run.problem === null ? null : <p className="local-run__problem" role="alert">{run.problem}</p>}
        {problems.map((item, index) => (
          <p className="local-run__problem" key={`${item.check}-${index}`}><strong>{item.check}:</strong> {item.detail}</p>
        ))}
        {run.result?.publishingProblem == null ? null : (
          <p className="local-run__problem" role="alert">The branch did not get to GitHub. {run.result.publishingProblem}</p>
        )}
        {run.result?.pullRequest == null ? null : <p>Pull request: <span className="local-run__address">{run.result.pullRequest}</span></p>}
        {run.result?.branch == null ? null : <Branch branch={run.result.branch} leftOut={run.result.leftOut} project={run.project} />}
      </div>
      {run.plan === null ? null : (
        <PlanCard key={JSON.stringify(run.plan)} plan={run.plan.plan} problem={run.plan.problem} onAnswer={onAnswer} />
      )}
      {requirements.length === 0 ? null : (
        <div className="local-run__card">
          <h3>Packages</h3>
          <ul className="local-run__packages">
            {requirements.map((requirement) => {
              const agent = run.operation?.agents.find(({ id }) => id === requirement.ownerAgentId);
              return (
                <li key={requirement.id}>
                  <span className={`local-run__status local-run__status--${requirement.status}`}>{requirementLabel(requirement.status)}</span>
                  <div>
                    <strong>{requirement.title}</strong>
                    {agent === undefined ? null : <small>{agent.role} · {agent.model} · {agent.activityDetail}</small>}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {run.log.length === 0 ? null : (
        <div className="local-run__card">
          <h3>What happened</h3>
          <ol className="local-run__log">
            {run.log.toReversed().map((entry) => (
              <li key={entry.id}><time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString()}</time><span>{entry.text}</span></li>
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

function Branch({ branch, leftOut, project }: { branch: string; leftOut: readonly string[]; project: string }) {
  const [copied, setCopied] = useState(false);
  const command = reviewCommand(project, branch);
  return (
    <div className="local-run__branch">
      <div>
        <small>The result is on the branch</small>
        <strong>{branch}</strong>
        {leftOut.length === 0 ? null : <small>It leaves out {leftOut.join(", ")}.</small>}
      </div>
      <button
        type="button"
        onClick={() => void navigator.clipboard.writeText(command).then(() => setCopied(true), () => setCopied(false))}
      >
        {copied ? "Copied" : "Copy the command that shows it"}
      </button>
    </div>
  );
}

function EarlierRuns({ runs }: { runs: readonly EarlierRun[] }) {
  if (runs.length === 0) return null;
  return (
    <div className="local-run__card">
      <h3>Earlier runs</h3>
      <ul className="local-run__earlier">
        {runs.map((run) => (
          <li key={run.id}>
            <strong>{run.request}</strong>
            <small>
              {verdictLabel(run.verdict)} · {new Date(run.finishedAt).toLocaleString()}
              {run.branch === null ? "" : ` · ${run.branch}`}
            </small>
          </li>
        ))}
      </ul>
    </div>
  );
}
