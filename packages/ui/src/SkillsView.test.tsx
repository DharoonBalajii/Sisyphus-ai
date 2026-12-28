import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SkillRegistryDetail } from "./contracts.js";
import { SisyphusApiError, skillSourceMovedCode, type SisyphusDataClient } from "./data-client.js";
import { createDemoDataClient } from "./demo-client.js";
import { SkillsView } from "./SkillsView.js";

afterEach(() => {
  cleanup();
});

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function skill(id: string, proposals: SkillRegistryDetail["proposals"] = []): SkillRegistryDetail {
  return {
    id,
    name: `Skill ${id}`,
    role: "Reviewer",
    description: `Reviews the work of ${id} before release.`,
    triggers: ["review"],
    category: "quality",
    phase: "review",
    tags: [],
    source: "upstream",
    baseSkillId: null,
    status: "active",
    version: "1.0.0",
    contentDigest: "a".repeat(64),
    sourceUrl: "https://example.test/skills",
    license: "MIT",
    lastSyncedAt: "2026-08-30T10:00:00.000Z",
    metrics: {
      executions: 0,
      failures: 0,
      successRate: null,
      averageRetries: null,
      averageExecutionMs: null,
      lastEvaluatedAt: null,
      averageScore: null,
    },
    instructions: "## Review\nRead the change.",
    performance: { trend: [], compatibility: [], recentFailures: [] },
    proposals,
  };
}

function client(overrides: Partial<SisyphusDataClient> = {}): SisyphusDataClient {
  return {
    ...createDemoDataClient(),
    listSkillRegistry: vi.fn(async () => ({ items: [entry("alpha"), entry("beta")] })),
    getSkillRegistryDetail: vi.fn(async (id: string) => ({ skill: skill(id) })),
    ...overrides,
  };
}

function entry(id: string) {
  const { instructions: _instructions, performance: _performance, proposals: _proposals, ...summary } = skill(id);
  return summary;
}

describe("SkillsView", () => {
  it("opens the skill that was clicked last when responses arrive out of order", async () => {
    const user = userEvent.setup();
    const alpha = deferred<{ skill: SkillRegistryDetail }>();
    const beta = deferred<{ skill: SkillRegistryDetail }>();
    render(
      <SkillsView
        canManageSkills
        client={client({
          getSkillRegistryDetail: (id) => (id === "alpha" ? alpha.promise : beta.promise),
        })}
      />,
    );

    await user.click(await screen.findByRole("button", { name: /Skill alpha/u }));
    await user.click(screen.getByRole("button", { name: /Skill beta/u }));
    await act(async () => beta.resolve({ skill: skill("beta") }));
    await act(async () => alpha.resolve({ skill: skill("alpha") }));

    expect(screen.getByRole("heading", { name: "Skill beta" })).toBeInTheDocument();
  });

  it("queues one evaluation per click and confirms it on the open skill", async () => {
    const user = userEvent.setup();
    const created = deferred<Awaited<ReturnType<SisyphusDataClient["createEngineeringTask"]>>>();
    const createEngineeringTask = vi.fn(() => created.promise);
    render(<SkillsView canManageSkills client={client({ createEngineeringTask })} />);

    await user.click(await screen.findByRole("button", { name: /Skill alpha/u }));
    const evaluate = await screen.findByRole("button", { name: "Evaluate Skill" });
    await user.dblClick(evaluate);
    expect(createEngineeringTask).toHaveBeenCalledOnce();
    await act(async () =>
      created.resolve({
        operation: {
          id: "task-evaluation",
          requestSummary: "Evaluate the alpha skill.",
          status: "queued",
          createdAt: "2026-08-30T10:00:00.000Z",
          updatedAt: "2026-08-30T10:00:00.000Z",
          requirements: [],
          agents: [],
          safety: { status: "not-started", findings: 0 },
          sandbox: { status: "queued", buildId: null, detectedPort: null },
          evidence: [],
        },
      }),
    );

    expect(screen.getByRole("status")).toHaveTextContent("Evaluation task task-evaluation is queued.");
    expect(evaluate).toBeEnabled();
  });

  it("says why a skill improvement could not be applied", async () => {
    const user = userEvent.setup();
    const proposal: SkillRegistryDetail["proposals"][number] = {
      id: "proposal-0123456789abcdef",
      skillId: "alpha",
      observedIssue: "Reviews miss failing tests.",
      evidence: { failureCount: 3, executionCount: 5, failureExamples: [] },
      suggestedImprovement: "Run the tests first.",
      expectedImpact: "Fewer repeated failures.",
      confidence: "medium",
      status: "proposed",
      createdAt: "2026-08-30T10:00:00.000Z",
      resolvedAt: null,
    };
    render(
      <SkillsView
        canManageSkills
        client={client({
          getSkillRegistryDetail: vi
            .fn()
            .mockResolvedValueOnce({ skill: skill("alpha", [proposal]) })
            .mockRejectedValue(new Error("offline")),
          resolveSkillImprovementProposal: async () => {
            throw new Error("Only administrators can apply improvements.");
          },
        })}
      />,
    );

    await user.click(await screen.findByRole("button", { name: /Skill alpha/u }));
    await user.click(await screen.findByRole("button", { name: "Apply Improvement" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Only administrators can apply improvements.",
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Apply Improvement" })).toBeEnabled(),
    );
  });

  it("explains invalid custom skill fields and does not send them", async () => {
    const user = userEvent.setup();
    const createCustomSkill = vi.fn();
    render(<SkillsView canManageSkills client={client({ createCustomSkill })} />);

    await user.click(await screen.findByRole("button", { name: "Create Skill" }));
    const name = screen.getByRole("textbox", { name: "Skill Name" });
    // Browsers compile the attribute with the v flag.
    const pattern = new RegExp(`^(?:${name.getAttribute("pattern")})$`, "v");
    expect(pattern.test("release-review-2")).toBe(true);
    expect(pattern.test("Release Review")).toBe(false);

    await user.type(name, "release-review");
    await user.type(screen.getByRole("textbox", { name: "Description" }), "Too short");
    for (const field of ["Role", "Category", "Phase"]) {
      await user.type(screen.getByRole("textbox", { name: field }), "review");
    }
    await user.type(screen.getByRole("textbox", { name: "Trigger Conditions" }), "review a release");
    for (const field of ["Execution Workflow", "Output Template", "Definition of Done"]) {
      await user.type(screen.getByRole("textbox", { name: field }), "Check every changed file twice.");
    }
    await user.click(screen.getByRole("button", { name: "Save Custom Skill" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Description needs at least 20 characters.",
    );
    expect(createCustomSkill).not.toHaveBeenCalled();
  });

  const revision = "d".repeat(64);
  const preview = {
    added: 2,
    updated: 1,
    unchanged: 0,
    total: 3,
    localEnhancements: 0,
    sourceRevision: revision,
  };
  const synchronized = {
    added: 2,
    updated: 1,
    unchanged: 0,
    total: 3,
    syncedAt: "2026-08-30T10:00:00.000Z",
  };

  it("applies exactly the reviewed revision and names a library that could not be read", async () => {
    const user = userEvent.setup();
    const failedSources = [{ source: "ecc", message: "The source files are missing or invalid." }];
    const syncSkillRegistry = vi.fn(async () => ({ ...synchronized, failedSources }));
    render(
      <SkillsView
        canManageSkills
        client={client({
          previewSkillRegistrySync: async () => ({ ...preview, failedSources }),
          syncSkillRegistry,
        })}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Sync Skills" }));
    const review = await screen.findByRole("region", { name: "Skill update review" });
    expect(within(review).getByRole("alert")).toHaveTextContent(
      "ECC could not be read, so its skills stay as they are.",
    );
    await user.click(within(review).getByRole("button", { name: "Apply Sync" }));

    expect(syncSkillRegistry).toHaveBeenCalledExactlyOnceWith({ expectedRevision: revision });
    expect(await screen.findByRole("status")).toHaveTextContent(
      /3 skills synchronized\..*ECC could not be read/u,
    );
  });

  it("offers a new review when the skills changed after the last one", async () => {
    const user = userEvent.setup();
    const next = "e".repeat(64);
    const syncSkillRegistry = vi
      .fn<SisyphusDataClient["syncSkillRegistry"]>()
      .mockRejectedValueOnce(new SisyphusApiError("Moved.", 409, "r-1", skillSourceMovedCode))
      .mockResolvedValueOnce(synchronized);
    render(
      <SkillsView
        canManageSkills
        client={client({
          previewSkillRegistrySync: vi
            .fn()
            .mockResolvedValueOnce(preview)
            .mockResolvedValueOnce({ ...preview, sourceRevision: next }),
          syncSkillRegistry,
        })}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Sync Skills" }));
    await user.click(await screen.findByRole("button", { name: "Apply Sync" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The skills changed after your review" + "Nothing was applied.",
    );
    expect(screen.queryByRole("button", { name: "Apply Sync" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Review Again" }));
    await user.click(await screen.findByRole("button", { name: "Apply Sync" }));

    expect(syncSkillRegistry.mock.calls).toEqual([
      [{ expectedRevision: revision }],
      [{ expectedRevision: next }],
    ]);
  });

  const draft: SkillRegistryDetail = { ...skill("draft"), source: "custom", status: "draft" };

  it("lets only an administrator activate a draft custom skill", async () => {
    const user = userEvent.setup();
    const activateCustomSkill = vi.fn(async () => ({ skill: { ...draft, status: "active" as const } }));
    const drafts = client({
      activateCustomSkill,
      getSkillRegistryDetail: async () => ({ skill: draft }),
      listSkillRegistry: vi.fn(async () => ({ items: [entry("alpha")] })),
    });
    const { rerender } = render(<SkillsView canManageSkills={false} client={drafts} />);
    await user.click(await screen.findByRole("button", { name: /Skill alpha/u }));
    await screen.findByRole("heading", { name: "Skill draft" });
    expect(screen.queryByRole("button", { name: "Activate" })).not.toBeInTheDocument();

    rerender(<SkillsView canManageSkills client={drafts} />);
    await user.dblClick(screen.getByRole("button", { name: "Activate" }));

    expect(activateCustomSkill).toHaveBeenCalledExactlyOnceWith("draft");
    expect(await screen.findByRole("status")).toHaveTextContent("Skill draft is active.");
    expect(screen.queryByRole("button", { name: "Activate" })).not.toBeInTheDocument();
    expect(drafts.listSkillRegistry).toHaveBeenCalledTimes(2);
  });

  it("does not reopen a skill that was closed while it was being activated", async () => {
    const user = userEvent.setup();
    const activated = deferred<{ skill: SkillRegistryDetail }>();
    render(
      <SkillsView
        canManageSkills
        client={client({
          activateCustomSkill: () => activated.promise,
          getSkillRegistryDetail: async () => ({ skill: draft }),
        })}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /Skill alpha/u }));
    await user.click(await screen.findByRole("button", { name: "Activate" }));
    await user.click(screen.getByRole("button", { name: "Back to Skills" }));
    await act(async () => activated.resolve({ skill: { ...draft, status: "active" } }));

    expect(screen.getByRole("heading", { name: "Skills Overview" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Skill draft is active.");
  });

  it("credits each skill from its own source and lists both libraries", async () => {
    const user = userEvent.setup();
    const ecc = { sourceUrl: "https://github.com/affaan-m/ECC", license: "MIT" };
    const items = [
      { ...entry("one"), ...ecc },
      { ...entry("two"), sourceUrl: "https://github.com/CODE-SAURABH/OpenSkills" },
      { ...entry("three"), ...ecc, source: "enhanced" as const },
      { ...entry("four"), sourceUrl: "https://example.test/other/skills.git", license: "Apache-2.0" },
      { ...entry("five"), source: "custom" as const },
    ];
    render(
      <SkillsView
        canManageSkills
        client={client({
          getSkillRegistryDetail: async () => ({ skill: { ...skill("four"), ...items[3] } }),
          listSkillRegistry: async () => ({ items }),
        })}
      />,
    );

    expect(await screen.findByText("ECC · Active")).toBeInTheDocument();
    expect(screen.getByText("OpenSkills · Active")).toBeInTheDocument();
    expect(screen.getByText("Local Enhanced, based on ECC · Active")).toBeInTheDocument();
    expect(screen.getByText("example.test/other/skills · Active")).toBeInTheDocument();
    expect(screen.getByText("Sisyphus Custom · Active")).toBeInTheDocument();
    expect(screen.getByText(/^Skill libraries:/u)).toHaveTextContent(
      "OpenSkills by CODE-SAURABH (https://github.com/CODE-SAURABH/OpenSkills, MIT license) and ECC by Affaan Mustafa (https://github.com/affaan-m/ECC, MIT license)",
    );

    await user.selectOptions(screen.getByRole("combobox", { name: "Filter by Source" }), "ECC");
    expect(screen.getByText("Showing 1 of 5 skills")).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Filter by Source" }), "all");
    await user.click(screen.getByRole("button", { name: /Skill four/u }));
    expect(
      await screen.findByText("Source: https://example.test/other/skills.git · License: Apache-2.0"),
    ).toBeInTheDocument();
  });

  it("credits no outside source for an enhanced copy of a custom skill", async () => {
    const user = userEvent.setup();
    const enhanced = {
      source: "enhanced" as const,
      sourceUrl: "https://sisyphus.local/custom-skills",
      license: "Sisyphus Custom Skill",
    };
    render(
      <SkillsView
        canManageSkills
        client={client({
          getSkillRegistryDetail: async () => ({ skill: { ...skill("own"), ...enhanced } }),
          listSkillRegistry: async () => ({ items: [{ ...entry("own"), ...enhanced }] }),
        })}
      />,
    );

    expect(await screen.findByText("Local Enhanced, based on Sisyphus Custom · Active")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Skill own/u }));
    await screen.findByRole("heading", { name: "Skill own" });
    expect(screen.queryByText(/sisyphus\.local/u)).not.toBeInTheDocument();
  });
});
