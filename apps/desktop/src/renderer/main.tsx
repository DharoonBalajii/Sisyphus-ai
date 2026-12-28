import {
  DashboardApp,
  HostContextSchema,
  SisyphusApiError,
  skillSourceMovedCode,
  type HostContext,
  type SisyphusDataClient,
} from "@sisyphus/ui";
import React, {
  type FormEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import "@sisyphus/ui/styles.css";
import { LocalRunScreen } from "./LocalRunScreen.js";
import "./renderer.css";

function dataClient(): SisyphusDataClient {
  return {
    dataSource: { kind: "remote-api" },
    getDashboard: (query) => window.sisyphusDesktop.getDashboard(query),
    createEngineeringTask: (input) =>
      window.sisyphusDesktop.createEngineeringTask(input),
    clearEngineeringHistory: () => window.sisyphusDesktop.clearEngineeringHistory(),
    startEngineeringExecution: () => window.sisyphusDesktop.startEngineeringExecution(),
    stopEngineeringExecution: () => window.sisyphusDesktop.stopEngineeringExecution(),
    setEngineeringExecutionBackend: (input) => window.sisyphusDesktop.setEngineeringExecutionBackend(input),
    listSkillRegistry: () => window.sisyphusDesktop.listSkillRegistry(),
    getSkillRegistryDetail: (skillId) => window.sisyphusDesktop.getSkillRegistryDetail(skillId),
    syncSkillRegistry: async (input = {}) => {
      const outcome = await window.sisyphusDesktop.syncSkillRegistry(input);
      if (outcome.kind === "synchronized") return outcome.result;
      throw new SisyphusApiError(outcome.message, 409, undefined, skillSourceMovedCode);
    },
    activateCustomSkill: (skillId) => window.sisyphusDesktop.activateCustomSkill(skillId),
    previewSkillRegistrySync: () => window.sisyphusDesktop.previewSkillRegistrySync(),
    createCustomSkill: (input) => window.sisyphusDesktop.createCustomSkill(input),
    resolveSkillImprovementProposal: (skillId, proposalId, input) =>
      window.sisyphusDesktop.resolveSkillImprovementProposal(skillId, proposalId, input),
    restoreSkill: (skillVersionId, input) =>
      window.sisyphusDesktop.restoreSkill(skillVersionId, input),
  };
}

function DesktopApp() {
  const remoteClient = useMemo(() => dataClient(), []);
  const [authenticationState, setAuthenticationState] = useState<
    "authenticated" | "checking" | "login-required"
  >("checking");
  const [client, setClient] = useState<SisyphusDataClient>();
  const [startupError, setStartupError] = useState<string>();
  const [connected, setConnected] = useState(true);
  const [hostContext, setHostContext] = useState<HostContext>(() =>
    HostContextSchema.parse({
      kind: "desktop",
      worker: { kind: "offline", reason: "Connecting to local worker." },
      localEvidence: { kind: "unsupported", reason: "Connecting to local worker." },
      adapterAccess: [],
    }),
  );

  useEffect(() => {
    void window.sisyphusDesktop
      .getAuthenticationState()
      .then(setAuthenticationState)
      .catch(() => setAuthenticationState("login-required"));
  }, []);

  useEffect(() => {
    if (authenticationState !== "authenticated") return;
    let active = true;
    let refreshTimer: number | undefined;

    const scheduleRefresh = () => {
      if (!active) return;
      refreshTimer = window.setTimeout(() => void refreshHostContext(), 2_000);
    };
    const refreshHostContext = async () => {
      try {
        const nextContext = await window.sisyphusDesktop.getHostContext();
        if (active) setHostContext(nextContext);
      } catch (error: unknown) {
        if (active) {
          setHostContext(
            HostContextSchema.parse({
              kind: "desktop",
              worker: {
                kind: "offline",
                reason:
                  error instanceof Error
                    ? error.message
                    : "The local worker status is unavailable.",
              },
              localEvidence: {
                kind: "unsupported",
                reason: "The local worker status is unavailable.",
              },
              adapterAccess: [],
            }),
          );
        }
      } finally {
        scheduleRefresh();
      }
    };
    const bootstrap = async () => {
      try {
        const [nextContext, source] = await Promise.all([
          window.sisyphusDesktop.getHostContext(),
          window.sisyphusDesktop.getDataSource(),
        ]);
        if (!active) return;
        setHostContext(nextContext);
        if (source === "unavailable") {
          setConnected(false);
          return;
        }
        setClient(remoteClient);
        scheduleRefresh();
      } catch (error: unknown) {
        if (active) {
          setStartupError(
            error instanceof Error
              ? error.message
              : "The desktop data source could not be selected.",
          );
        }
      }
    };
    void bootstrap();
    return () => {
      active = false;
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
    };
  }, [authenticationState, remoteClient]);

  if (authenticationState === "checking") {
    return <main className="desktop-bootstrap">Preparing secure access…</main>;
  }
  if (authenticationState === "login-required") {
    return (
      <DesktopLogin
        onAuthenticated={() => setAuthenticationState("authenticated")}
      />
    );
  }

  return <DesktopShell dashboard={dashboard()} />;

  function dashboard(): ReactNode {
    if (startupError !== undefined) {
      return <main className="desktop-bootstrap desktop-bootstrap--error">{startupError}</main>;
    }
    if (!connected) {
      return (
        <main className="desktop-bootstrap">
          This tab shows the work of a team and needs its control plane. Set SISYPHUS_API_URL and
          SISYPHUS_DESKTOP_API_TOKEN together, then restart the app. Runs on this computer work without it.
        </main>
      );
    }
    if (client === undefined) {
      return <main className="desktop-bootstrap">Connecting to Sisyphus…</main>;
    }
    return (
      <DashboardApp
        key={client.dataSource.kind}
        client={client}
        hostContext={hostContext}
        readLocalEvidence={(eventId) => window.sisyphusDesktop.getLocalEvidence(eventId)}
      />
    );
  }
}

function DesktopShell({ dashboard }: { dashboard: ReactNode }) {
  const [tab, setTab] = useState<"runs" | "dashboard">("runs");
  const [busy, setBusy] = useState(false);
  return (
    <div className="desktop-shell">
      <nav className="desktop-tabs" aria-label="Sisyphus">
        <span className="sisyphus-logo desktop-tabs__logo" aria-hidden="true" />
        <button aria-current={tab === "runs" ? "page" : undefined} type="button" onClick={() => setTab("runs")}>
          This computer{busy ? <span className="desktop-tabs__busy"> · working</span> : null}
        </button>
        <button aria-current={tab === "dashboard" ? "page" : undefined} type="button" onClick={() => setTab("dashboard")}>
          Team dashboard
        </button>
      </nav>
      {/* Hidden rather than removed, so that a half-written request survives a look at the other tab. */}
      <LocalRunScreen hidden={tab !== "runs"} onBusy={setBusy} />
      {tab === "dashboard" ? dashboard : null}
    </div>
  );
}

function DesktopLogin({
  onAuthenticated,
}: {
  onAuthenticated: () => void;
}) {
  const [feedback, setFeedback] = useState<string>();
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setFeedback(undefined);
    const form = new FormData(event.currentTarget);
    let authenticated = false;
    try {
      authenticated = await window.sisyphusDesktop.authenticate({
        username: String(form.get("username") ?? ""),
        password: String(form.get("password") ?? ""),
      });
    } catch {
      setFeedback("Desktop authentication is unavailable.");
      setPending(false);
      return;
    }
    if (!authenticated) {
      setFeedback("The username or password is incorrect.");
      setPending(false);
      return;
    }
    onAuthenticated();
  }

  return (
    <main className="desktop-login-page">
      <section className="desktop-login-card">
        <div className="desktop-login-brand">Sisyphus</div>
        <h1>Local test access</h1>
        <p>Use admin as both the username and password.</p>
        {feedback === undefined ? null : (
          <p className="desktop-login-feedback" role="status">
            {feedback}
          </p>
        )}
        <form onSubmit={submit}>
          <label>
            <span>Username</span>
            <input
              autoComplete="username"
              defaultValue="admin"
              name="username"
              required
              type="text"
            />
          </label>
          <label>
            <span>Password</span>
            <input
              autoComplete="current-password"
              defaultValue="admin"
              name="password"
              required
              type="password"
            />
          </label>
          <button disabled={pending} type="submit">
            {pending ? "Opening dashboard…" : "Open dashboard"}
          </button>
        </form>
      </section>
    </main>
  );
}

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Desktop renderer root is missing.");
}
createRoot(container).render(
  <React.StrictMode>
    <DesktopApp />
  </React.StrictMode>,
);
