import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { createSignal } from "solid-js";
import { makeWorkflowRun } from "../../helpers/index";
import type { WorkflowRun } from "../../../src/app/services/api";

// ── localStorage mock ─────────────────────────────────────────────────────────

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, val: string) => { store[key] = val; },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { store = {}; },
  };
})();

Object.defineProperty(globalThis, "localStorage", {
  value: localStorageMock,
  writable: true,
  configurable: true,
});

// ── Mocks ─────────────────────────────────────────────────────────────────────

vi.mock("../../../src/app/lib/url", () => ({
  isSafeGitHubUrl: () => true,
  sizedAvatarUrl: (url: string) => url,
}));

// ── Imports ───────────────────────────────────────────────────────────────────

import { produce } from "solid-js/store";
import ActionsTab from "../../../src/app/components/dashboard/ActionsTab";
import { viewState, setViewState, resetViewState, setCustomTabFilter, setAllExpanded } from "../../../src/app/stores/view";
import { updateConfig, resetConfig } from "../../../src/app/stores/config";

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  localStorageMock.clear();
  resetViewState();
  resetConfig();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("ActionsTab — upstream exclusion note", () => {
  it("does not show upstream note when hasUpstreamRepos is false", () => {
    render(() => (
      <ActionsTab workflowRuns={[]} hasUpstreamRepos={false} />
    ));
    expect(screen.queryByText(/workflow runs are not tracked for upstream/i)).toBeNull();
  });

  it("does not show upstream note when hasUpstreamRepos is undefined", () => {
    render(() => (
      <ActionsTab workflowRuns={[]} />
    ));
    expect(screen.queryByText(/workflow runs are not tracked for upstream/i)).toBeNull();
  });

  it("shows upstream note when hasUpstreamRepos is true", () => {
    render(() => (
      <ActionsTab workflowRuns={[]} hasUpstreamRepos={true} />
    ));
    screen.getByText(/workflow runs are not tracked for upstream/i);
  });

  it("shows upstream note alongside workflow run data when hasUpstreamRepos is true", () => {
    const runs = [makeWorkflowRun({ repoFullName: "owner/repo" })];
    render(() => (
      <ActionsTab workflowRuns={runs} hasUpstreamRepos={true} />
    ));
    screen.getByText(/workflow runs are not tracked for upstream/i);
  });
});

describe("ActionsTab — empty-repo state preservation", () => {
  it("preserves expand/lock state for empty repos in configRepoNames", () => {
    setViewState(produce((s) => {
      s.expandedRepos.actions["owner/empty-repo"] = true;
      s.expandedRepos.actions["owner/stale-repo"] = true;
      s.lockedRepos.actions = ["owner/empty-repo", "owner/stale-repo"];
    }));

    render(() => (
      <ActionsTab
        workflowRuns={[makeWorkflowRun({ repoFullName: "owner/active-repo" })]}
        configRepoNames={["owner/active-repo", "owner/empty-repo"]}
      />
    ));

    // Empty repo preserved (in configRepoNames but no items)
    expect(viewState.expandedRepos.actions["owner/empty-repo"]).toBe(true);
    expect(viewState.lockedRepos["actions"]).toContain("owner/empty-repo");
    // Stale repo pruned (not in configRepoNames)
    expect(viewState.expandedRepos.actions["owner/stale-repo"]).toBeUndefined();
    expect(viewState.lockedRepos["actions"]).not.toContain("owner/stale-repo");
  });

  it("falls back to item-derived names when configRepoNames not provided", () => {
    render(() => (
      <ActionsTab workflowRuns={[]} />
    ));
    // With empty items and no configRepoNames, guard returns early — no pruning
    expect(viewState.lockedRepos["actions"]).toEqual([]);
  });

  it("renders compact stub row for a locked repo with no workflow runs", () => {
    setViewState(produce((s) => {
      s.lockedRepos.actions = ["owner/locked-empty"];
    }));

    const { container } = render(() => (
      <ActionsTab
        workflowRuns={[makeWorkflowRun({ repoFullName: "owner/active-repo" })]}
        configRepoNames={["owner/active-repo", "owner/locked-empty"]}
      />
    ));

    const stub = container.querySelector('[data-repo-group="owner/locked-empty"]');
    expect(stub).not.toBeNull();
    expect(stub?.textContent).toContain("owner/locked-empty");
    const headerBtn = stub?.querySelector('[aria-expanded]');
    expect(headerBtn).toBeNull();
  });

  it("does not expand a locked repo with no workflow runs even when expandedRepos is set", () => {
    setViewState(produce((s) => {
      s.lockedRepos.actions = ["owner/locked-empty"];
      s.expandedRepos.actions["owner/locked-empty"] = true;
    }));

    const { container } = render(() => (
      <ActionsTab
        workflowRuns={[makeWorkflowRun({ repoFullName: "owner/active-repo" })]}
        configRepoNames={["owner/active-repo", "owner/locked-empty"]}
      />
    ));

    const stub = container.querySelector('[data-repo-group="owner/locked-empty"]');
    expect(stub).not.toBeNull();
    expect(stub?.querySelector('[aria-expanded]')).toBeNull();
  });

  it("shows empty state below locked stubs when only locked repos exist", () => {
    setViewState(produce((s) => {
      s.lockedRepos.actions = ["owner/locked-empty"];
    }));

    const { container } = render(() => (
      <ActionsTab
        workflowRuns={[]}
        configRepoNames={["owner/locked-empty"]}
      />
    ));

    // Locked stub renders
    const stub = container.querySelector('[data-repo-group="owner/locked-empty"]');
    expect(stub).not.toBeNull();
    // Big empty state also renders
    expect(screen.getByText("No workflow runs found.")).not.toBeNull();
  });

  it("hides locked stubs during initial load (no skeleton + stub double render)", () => {
    setViewState(produce((s) => {
      s.lockedRepos.actions = ["owner/locked-empty"];
    }));

    const { container } = render(() => (
      <ActionsTab
        workflowRuns={[]}
        loading={true}
        configRepoNames={["owner/locked-empty"]}
      />
    ));

    // Loading skeleton shows (label is aria-label, not visible text)
    screen.getByRole("status", { name: "Loading workflow runs" });
    // Locked stub does NOT render alongside the skeleton
    const stub = container.querySelector('[data-repo-group="owner/locked-empty"]');
    expect(stub).toBeNull();
  });
});

// ── ActionsTab — RepoGroupHeader integration ──────────────────────────────────

describe("ActionsTab — RepoGroupHeader rendering", () => {
  it("renders the repo name in the group header when workflow runs are present", () => {
    const runs = [makeWorkflowRun({ repoFullName: "owner/my-repo" })];
    render(() => (
      <ActionsTab workflowRuns={runs} />
    ));
    // The header toggle button has aria-expanded, distinguishing it from pin/unpin buttons
    const headerBtn = screen.getAllByRole("button", { name: /owner\/my-repo/i })
      .find(btn => btn.hasAttribute("aria-expanded"));
    expect(headerBtn).toBeTruthy();
  });

  it("toggles repo group expanded state when header button is clicked", async () => {
    const user = userEvent.setup();
    const runs = [makeWorkflowRun({ repoFullName: "owner/repo" })];

    render(() => (
      <ActionsTab workflowRuns={runs} />
    ));

    const headerBtn = screen.getAllByRole("button", { name: /owner\/repo/i })
      .find(btn => btn.hasAttribute("aria-expanded"))!;

    // Initially collapsed
    expect(headerBtn.getAttribute("aria-expanded")).toBe("false");
    expect(viewState.expandedRepos.actions["owner/repo"]).toBeFalsy();

    // Click to expand
    await user.click(headerBtn);
    expect(headerBtn.getAttribute("aria-expanded")).toBe("true");
    expect(viewState.expandedRepos.actions["owner/repo"]).toBe(true);

    // Click again to collapse
    await user.click(headerBtn);
    expect(headerBtn.getAttribute("aria-expanded")).toBe("false");
    expect(viewState.expandedRepos.actions["owner/repo"]).toBeFalsy();
  });
});

// ── customTabId filter preset ────────────────────────────────────────────────

describe("ActionsTab — customTabId filter preset", () => {
  it("stores filter changes under customTabId key, not global tabFilters", () => {
    render(() => (
      <ActionsTab
        workflowRuns={[]}
        customTabId="custom-actions-tab-5"
        filterPreset={{}}
      />
    ));

    setCustomTabFilter("custom-actions-tab-5", "conclusion", "failure");

    expect(viewState.customTabFilters["custom-actions-tab-5"]?.["conclusion"]).toBe("failure");
    expect(viewState.tabFilters.actions.conclusion).toBe("all");
  });

  it("does not use global tabFilters.actions when customTabId is set", () => {
    const runs = [
      makeWorkflowRun({ id: 1, repoFullName: "org/repo", conclusion: "success", event: "push" }),
    ];
    setViewState(produce((s) => {
      s.tabFilters.actions.conclusion = "failure";
      s.expandedRepos["custom-actions-tab-4"] = { "org/repo": true };
    }));

    render(() => (
      <ActionsTab
        workflowRuns={runs}
        customTabId="custom-actions-tab-4"
        filterPreset={{}}
      />
    ));

    // Global conclusion:failure must NOT apply — repo group should be present
    const buttons = screen.getAllByRole("button");
    const headerBtn = buttons.find(b => b.textContent?.includes("org/repo"));
    expect(headerBtn).toBeTruthy();
  });
});

// ── Pagination & content-visibility ──────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, "0");
const repoName = (i: number) => `owner/repo-${pad2(i)}`;

const RUNS_BASE_TIME = Date.UTC(2024, 1, 28, 12, 0, 0);
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/**
 * Each repo's latest run is exactly one hour older than the previous repo's (repo 0 is
 * the most recent), so groups render in strict index order with no timestamp ties.
 */
function makeManyRepoRuns(repoCount: number, workflowsPerRepo: number): WorkflowRun[] {
  const runs: WorkflowRun[] = [];
  for (let r = 0; r < repoCount; r++) {
    for (let w = 0; w < workflowsPerRepo; w++) {
      runs.push(
        makeWorkflowRun({
          repoFullName: repoName(r),
          workflowId: w + 1,
          name: `Workflow ${w + 1}`,
          createdAt: new Date(RUNS_BASE_TIME - r * HOUR_MS + w * MINUTE_MS).toISOString(),
        })
      );
    }
  }
  return runs;
}

function renderedRepos(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-repo-group]")).map(
    (el) => el.getAttribute("data-repo-group") ?? ""
  );
}

function expectedRepos(from: number, toExclusive: number): string[] {
  return Array.from({ length: toExclusive - from }, (_, i) => repoName(from + i));
}

async function goNext(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Next page" }));
}

async function pickFilter(user: ReturnType<typeof userEvent.setup>, groupLabel: string, optionLabel: string) {
  await user.click(screen.getByRole("button", { name: `Filter by ${groupLabel}` }));
  await user.click(await screen.findByRole("button", { name: new RegExp(`^${optionLabel}$`) }));
}

describe("ActionsTab — pagination", () => {
  // 30 repos x 2 workflows = 60 workflow cards; itemsPerPage 25 => 12 repos per page (24 cards), 3 pages

  it("shows pagination controls and only page-1 groups in the DOM", () => {
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    screen.getByText(/Page 1 of 3/);
    screen.getByText(/60 workflows/);
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 12));
    expect(container.querySelector(`[data-repo-group="${repoName(12)}"]`)).toBeNull();
    expect(screen.getByRole("button", { name: "Previous page" })).toHaveProperty("disabled", true);
  });

  it("renders the remaining groups when navigating to later pages", async () => {
    const user = userEvent.setup();
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    await goNext(user);
    screen.getByText(/Page 2 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(12, 24));

    await goNext(user);
    screen.getByText(/Page 3 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(24, 30));
    expect(screen.getByRole("button", { name: "Next page" })).toHaveProperty("disabled", true);

    await user.click(screen.getByRole("button", { name: "Previous page" }));
    screen.getByText(/Page 2 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(12, 24));
  });

  it("does not show pagination controls when everything fits on one page", () => {
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(5, 2)} />);

    expect(screen.queryByText(/Page \d+ of/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 5));
  });

  it("counts workflow cards, not runs, toward the page size", () => {
    // 10 repos x 1 workflow x 5 runs = 50 runs but only 10 cards => single page at 25/page
    const runs: WorkflowRun[] = [];
    for (let r = 0; r < 10; r++) {
      for (let n = 0; n < 5; n++) {
        runs.push(makeWorkflowRun({ repoFullName: repoName(r), workflowId: 1, name: "CI" }));
      }
    }
    const { container } = render(() => <ActionsTab workflowRuns={runs} />);

    expect(screen.queryByText(/Page \d+ of/)).toBeNull();
    expect(renderedRepos(container)).toHaveLength(10);
  });

  it("honors the itemsPerPage setting", () => {
    updateConfig({ itemsPerPage: 50 });
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    // 25 repos (50 cards) per page => 2 pages
    screen.getByText(/Page 1 of 2/);
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 25));
  });

  it("does not render pagination while the first load is in flight", () => {
    render(() => <ActionsTab workflowRuns={[]} loading={true} />);
    expect(screen.queryByText(/Page \d+ of/)).toBeNull();
  });

  it("keeps the page when run data refreshes without changing the group set", async () => {
    const user = userEvent.setup();
    const [runs, setRuns] = createSignal(makeManyRepoRuns(30, 2));
    const { container } = render(() => <ActionsTab workflowRuns={runs()} />);

    await goNext(user);
    setRuns(makeManyRepoRuns(30, 2));

    screen.getByText(/Page 2 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(12, 24));
  });

  it("clamps to the last page when groups shrink below the current page", async () => {
    const user = userEvent.setup();
    const [runs, setRuns] = createSignal(makeManyRepoRuns(30, 2));
    const { container } = render(() => <ActionsTab workflowRuns={runs()} />);

    await goNext(user);
    await goNext(user);
    screen.getByText(/Page 3 of 3/);

    // 15 repos x 2 = 30 cards => 2 pages; page 3 no longer exists
    setRuns(makeManyRepoRuns(15, 2));
    screen.getByText(/Page 2 of 2/);
    expect(renderedRepos(container)).toEqual(expectedRepos(12, 15));

    // 5 repos => one page, controls disappear, all groups visible
    setRuns(makeManyRepoRuns(5, 2));
    expect(screen.queryByText(/Page \d+ of/)).toBeNull();
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 5));
  });

  it("resets to page 1 when the Result filter changes", async () => {
    const user = userEvent.setup();
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    await goNext(user);
    screen.getByText(/Page 2 of 3/);

    await pickFilter(user, "Result", "Success");
    expect(viewState.tabFilters.actions.conclusion).toBe("success");
    screen.getByText(/Page 1 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 12));
  });

  it("resets to page 1 when the Trigger filter changes", async () => {
    const user = userEvent.setup();
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    await goNext(user);
    await goNext(user);
    screen.getByText(/Page 3 of 3/);

    await pickFilter(user, "Trigger", "Push");
    expect(viewState.tabFilters.actions.event).toBe("push");
    screen.getByText(/Page 1 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 12));
  });

  it("resets to page 1 on 'Reset all'", async () => {
    const user = userEvent.setup();
    setViewState(produce((s) => {
      s.tabFilters.actions.conclusion = "success";
    }));
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    await goNext(user);
    screen.getByText(/Page 2 of 3/);

    await user.click(screen.getByText("Reset all"));
    expect(viewState.tabFilters.actions.conclusion).toBe("all");
    screen.getByText(/Page 1 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 12));
  });

  it("resets to page 1 when 'Show PR runs' is toggled", async () => {
    const user = userEvent.setup();
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    await goNext(user);
    screen.getByText(/Page 2 of 3/);

    await user.click(screen.getByRole("checkbox", { name: /Show PR runs/i }));
    expect(viewState.showPrRuns).toBe(true);
    screen.getByText(/Page 1 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 12));

    // Toggling back also resets
    await goNext(user);
    await user.click(screen.getByRole("checkbox", { name: /Show PR runs/i }));
    expect(viewState.showPrRuns).toBe(false);
    screen.getByText(/Page 1 of 3/);
  });

  it("expand-all expands groups on every page", async () => {
    const user = userEvent.setup();
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    await user.click(screen.getByRole("button", { name: "Expand all repos" }));
    expect(viewState.expandDefault.actions).toBe(true);

    const expandedOnPage = () =>
      // First aria-expanded element in each group is the repo header toggle
      // (workflow cards inside an expanded group carry their own aria-expanded).
      Array.from(container.querySelectorAll("[data-repo-group]")).map(
        (group) => group.querySelector("[aria-expanded]")?.getAttribute("aria-expanded")
      );

    expect(expandedOnPage()).toHaveLength(12);
    expect(expandedOnPage().every((v) => v === "true")).toBe(true);

    await goNext(user);
    expect(expandedOnPage()).toHaveLength(12);
    expect(expandedOnPage().every((v) => v === "true")).toBe(true);
    expect(container.querySelectorAll("[data-repo-group] .cv-auto")).toHaveLength(12);

    await goNext(user);
    expect(expandedOnPage()).toHaveLength(6);
    expect(expandedOnPage().every((v) => v === "true")).toBe(true);

    // Collapse-all also spans pages
    await user.click(screen.getByRole("button", { name: "Collapse all repos" }));
    expect(expandedOnPage().every((v) => v === "false")).toBe(true);
    expect(container.querySelectorAll("[data-repo-group] .cv-auto")).toHaveLength(0);
  });

  it("only mounts workflow cards for the current page", async () => {
    const user = userEvent.setup();
    setAllExpanded("actions", true);
    render(() => <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} />);

    // 12 expanded repos x 2 workflow cards each
    expect(screen.getAllByText("Workflow 1")).toHaveLength(12);
    await goNext(user);
    expect(screen.getAllByText("Workflow 1")).toHaveLength(12);
  });

  it("returns to page 1 when the custom tab id changes on the same instance", async () => {
    const user = userEvent.setup();
    const [tabId, setTabId] = createSignal("custom-actions-a");
    const { container } = render(() => (
      <ActionsTab workflowRuns={makeManyRepoRuns(30, 2)} customTabId={tabId()} />
    ));

    await goNext(user);
    screen.getByText(/Page 2 of 3/);

    setTabId("custom-actions-b");
    screen.getByText(/Page 1 of 3/);
    expect(renderedRepos(container)).toEqual(expectedRepos(0, 12));
  });
});

describe("ActionsTab — cv-auto on expanded group bodies", () => {
  it("applies cv-auto to the expanded workflow grid only, not collapsed groups or the group wrapper", () => {
    setViewState(produce((s) => {
      s.expandedRepos.actions[repoName(0)] = true;
    }));
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(3, 2)} />);

    const expanded = container.querySelector(`[data-repo-group="${repoName(0)}"]`)!;
    const collapsed = container.querySelector(`[data-repo-group="${repoName(1)}"]`)!;

    expect(expanded.querySelector(".cv-auto")).not.toBeNull();
    expect(expanded.classList.contains("cv-auto")).toBe(false);
    expect(expanded.querySelector(".cv-auto")?.classList.contains("grid")).toBe(true);
    // The workflow grid is much shorter than the Issues/PRs default placeholder height
    expect(expanded.querySelector(".cv-auto")?.classList.contains("[--cv-intrinsic-size:100px]")).toBe(true);
    expect(collapsed.querySelector(".cv-auto")).toBeNull();
    expect(container.querySelectorAll(".cv-auto")).toHaveLength(1);
  });

  it("adds and removes cv-auto as a group is expanded and collapsed", async () => {
    const user = userEvent.setup();
    const { container } = render(() => <ActionsTab workflowRuns={makeManyRepoRuns(1, 2)} />);

    const group = container.querySelector(`[data-repo-group="${repoName(0)}"]`)!;
    expect(group.querySelector(".cv-auto")).toBeNull();

    const headerBtn = group.querySelector("[aria-expanded]") as HTMLElement;
    await user.click(headerBtn);
    expect(group.querySelector(".cv-auto")).not.toBeNull();

    await user.click(headerBtn);
    expect(group.querySelector(".cv-auto")).toBeNull();
  });
});
