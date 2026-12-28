import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DashboardSnapshot, EngineeringOperationSummary, HostContext } from "./contracts.js";
import type { SisyphusDataClient } from "./data-client.js";
import { DashboardApp } from "./DashboardApp.js";
import { createDemoDataClient } from "./demo-client.js";
import { createEmptyDashboardSnapshot } from "./empty-snapshot.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const agentRoles = ["planner", "designer", "frontend", "backend", "tester", "auditor", "writer", "release manager"];

function operation(id: string, requestSummary: string, updatedAt: string): EngineeringOperationSummary {
  return {
    id,
    requestSummary,
    status: "working",
    createdAt: updatedAt,
    updatedAt,
    requirements: [],
    agents: agentRoles.map((role) => ({
      id: `${id}-${role}`,
      role: `${id} ${role}`,
      model: "local-model",
      status: "working",
      activityDetail: `Works on ${requestSummary}`,
      lastActivityAt: updatedAt,
      iteration: 1,
      filesChanged: [],
      score: null,
    })),
    safety: { status: "not-started", findings: 0 },
    sandbox: { status: "queued", buildId: null, detectedPort: null },
    evidence: [],
  } as unknown as EngineeringOperationSummary;
}

function snapshot(): DashboardSnapshot {
  const empty = createEmptyDashboardSnapshot();
  return {
    ...empty,
    engineering: {
      ...empty.engineering,
      operations: [
        operation("portal", "Customer portal", "2026-08-30T10:00:00.000Z"),
        operation("shop", "Bakery shop", "2026-08-30T09:00:00.000Z"),
      ],
      events: [
        { id: "e-1", taskId: "portal", type: "BUILD_PASSED", occurredAt: "2026-08-30T10:00:00.000Z", summary: "The portal build passed.", payloadDigest: "a".repeat(64) },
        { id: "e-2", taskId: "shop", type: "TEST_FAILED", occurredAt: "2026-08-30T09:00:00.000Z", summary: "The checkout test failed.", payloadDigest: "b".repeat(64) },
      ],
    },
  };
}

async function open(
  value: DashboardSnapshot = snapshot(),
  hostContext: HostContext = { kind: "web" },
): Promise<void> {
  const client: SisyphusDataClient = { ...createDemoDataClient(), getDashboard: async () => value };
  render(<DashboardApp client={client} hostContext={hostContext} />);
  await vi.waitFor(() => expect(screen.queryByText("Connecting to Sisyphus…")).not.toBeInTheDocument());
}

describe("workspace controls", () => {
  it("moves back and forward through the visited views", async () => {
    const user = userEvent.setup();
    await open();
    const back = screen.getByRole("button", { name: "Back" });
    const forward = screen.getByRole("button", { name: "Forward" });
    expect(back).toBeDisabled();
    expect(forward).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Active Agents" }));
    await user.click(screen.getByRole("button", { name: "Live Logs" }));
    await user.click(back);
    expect(screen.getByRole("heading", { name: "Agents Overview" })).toBeInTheDocument();
    await user.click(forward);
    expect(screen.getByRole("heading", { name: /Live Logs/u })).toBeInTheDocument();
    expect(forward).toBeDisabled();

    await user.click(back);
    await user.click(back);
    expect(back).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Skills" }));
    expect(forward).toBeDisabled();
  });

  it("opens the project that was clicked instead of the current one", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(await screen.findByRole("button", { name: "Bakery shop" }));

    expect(screen.getByText("Shop Planner")).toBeInTheDocument();
    expect(screen.queryByText("Portal Planner")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Customer portal" })).toBeInTheDocument();
  });

  it.each(["{Meta>}k{/Meta}", "{Control>}k{/Control}"])("searches loaded work after %s", async (shortcut) => {
    const user = userEvent.setup();
    await open();
    await screen.findByRole("button", { name: "Bakery shop" });
    await user.click(screen.getByRole("textbox", { name: "Task draft" }));
    await user.keyboard(shortcut);
    const search = screen.getByRole("textbox", { name: "Search workspace" });
    expect(search).toHaveFocus();

    await user.keyboard("shop release");
    const results = screen.getByRole("group", { name: "Search results" });
    expect(within(results).getAllByRole("button")).toHaveLength(1);
    await user.keyboard("{Enter}");

    // The eighth agent is on the second page.
    expect(screen.getByText("Shop Release Manager").closest("article")).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("8 to 8 of 8 agents")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Search results" })).not.toBeInTheDocument();
  });

  it("says when nothing matches and closes with Escape", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(screen.getByRole("button", { name: /^Search/u }));
    await user.keyboard("no such thing");
    expect(screen.getByText("No projects, agents, or events match.")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByText("No projects, agents, or events match.")).not.toBeInTheDocument();
  });

  it("lists recent events as notifications and opens one in the logs", async () => {
    const user = userEvent.setup();
    await open();
    await screen.findByRole("button", { name: "Bakery shop" });
    await user.click(screen.getByRole("button", { name: "Notifications" }));
    const events = within(screen.getByRole("group", { name: "Recent events" })).getAllByRole("button");
    expect(events.map((event) => event.textContent)).toEqual([
      expect.stringContaining("The portal build passed."),
      expect.stringContaining("The checkout test failed."),
    ]);
    await user.click(events[1] as HTMLElement);

    expect(screen.getByRole("textbox", { name: "Search live logs" })).toHaveValue("The checkout test failed.");
    expect(screen.getByText("1 visible audit event")).toBeInTheDocument();
  });

  it("closes the notifications on an outside click and explains an empty list", async () => {
    const user = userEvent.setup();
    await open(createEmptyDashboardSnapshot());
    await user.click(screen.getByRole("button", { name: "Notifications" }));
    expect(screen.getByText("No events are recorded yet.")).toBeInTheDocument();
    await user.click(screen.getByRole("heading", { name: "What do you want to build today?" }));
    expect(screen.queryByText("No events are recorded yet.")).not.toBeInTheDocument();
  });

  it("collapses and expands the sidebar", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(screen.queryByRole("navigation", { name: "Workspace navigation" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(screen.getByRole("navigation", { name: "Workspace navigation" })).toBeInTheDocument();
  });

  it("reports whether an event trace was copied", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("denied"));
    await open();
    await user.click(screen.getByRole("button", { name: "Live Logs" }));
    const [trace] = await screen.findAllByTitle("Copy event trace");
    await user.click(trace as HTMLElement);
    expect(trace).toHaveTextContent("Copy failed");
    await user.click(trace as HTMLElement);
    expect(trace).toHaveTextContent("Copied");
    expect(writeText).toHaveBeenLastCalledWith("a".repeat(64));
  });

  it("offers no control without a function", async () => {
    const user = userEvent.setup();
    await open();
    for (const view of ["Active Agents", "Skills"]) {
      await user.click(screen.getByRole("button", { name: view }));
      expect(screen.queryByRole("button", { name: /options$|^Voice input$|^Add context$/u })).not.toBeInTheDocument();
    }
  });

  it("draws no trend on the statistics cards, because the snapshot holds no history", async () => {
    const user = userEvent.setup();
    await open();
    for (const [view, label] of [["Active Agents", "Agents Working"], ["Skills", "Total Skills"]] as const) {
      await user.click(screen.getByRole("button", { name: view }));
      const card = screen.getByText(label).closest("article");
      expect(card?.querySelector("svg")).toBeNull();
      expect(card).not.toHaveTextContent(/[↑↓]/u);
    }
  });

  const online = { kind: "online", version: "0.1.0", policyMode: "cloud-managed" } as const;
  const desktop = (worker: Extract<HostContext, { kind: "desktop" }>["worker"]): HostContext => ({
    kind: "desktop",
    worker,
    localEvidence: { kind: "supported" },
    adapterAccess: [],
  });

  it.each([
    [
      desktop({ kind: "offline", reason: "The managed worker exited with code 1." }),
      /^Local worker offline The managed worker exited with code 1\.$/u,
    ],
    [
      desktop({ ...online, policyExpiredAt: "2026-01-15T12:00:00.000Z" }),
      /^Signed policy expired It expired on Jan 15, .*restrictions still apply.*allowances are paused/u,
    ],
  ])("shows a worker problem in every view", async (context, message) => {
    const user = userEvent.setup();
    await open(snapshot(), context);
    for (const view of ["Active Agents", "Live Logs", "Skills"]) {
      await user.click(screen.getByRole("button", { name: view }));
      expect(screen.getByText(/^(?:Local worker offline|Signed policy expired)$/u).parentElement).toHaveTextContent(message);
    }
  });

  it.each([[desktop(online)], [{ kind: "web" } as const]])(
    "shows no worker message when all is well or on the web",
    async (context) => {
      await open(snapshot(), context);
      expect(document.querySelector(".reference-worker-notice")).toBeNull();
    },
  );
});
