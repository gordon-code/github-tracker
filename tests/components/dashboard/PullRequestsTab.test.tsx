import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { createSignal } from "solid-js";
import { makePullRequest, makeTrackedItem } from "../../helpers/index";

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
import PullRequestsTab from "../../../src/app/components/dashboard/PullRequestsTab";
import { viewState, setViewState, setTabFilter, setAllExpanded, resetViewState, updateViewState, setCustomTabFilter, ignoreItem } from "../../../src/app/stores/view";
import type { TrackedUser } from "../../../src/app/stores/config";
import { updateConfig, resetConfig } from "../../../src/app/stores/config";

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  localStorageMock.clear();
  resetViewState();
  resetConfig();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("PullRequestsTab — user filter", () => {
  it("does not show User filter when allUsers has only 1 entry", () => {
    render(() => (
      <PullRequestsTab
        pullRequests={[makePullRequest()]}
        userLogin="me"
        allUsers={[{ login: "me", label: "Me" }]}
      />
    ));
    expect(screen.queryByLabelText("Filter by User")).toBeNull();
  });

  it("shows User filter when allUsers has > 1 entry", () => {
    render(() => (
      <PullRequestsTab
        pullRequests={[makePullRequest()]}
        userLogin="me"
        allUsers={[
          { login: "me", label: "Me" },
          { login: "tracked1", label: "tracked1" },
        ]}
      />
    ));
    screen.getByLabelText("Filter by User");
  });
});

describe("PullRequestsTab — user filter logic", () => {
  it("shows all PRs when user filter is 'all'", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "owner/repo-a", surfacedBy: ["me"] }),
      makePullRequest({ id: 2, title: "Tracked PR", repoFullName: "owner/repo-b", surfacedBy: ["tracked1"] }),
    ];
    setTabFilter("pullRequests", "scope", "all");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        allUsers={[
          { login: "me", label: "Me" },
          { login: "tracked1", label: "tracked1" },
        ]}
      />
    ));

    screen.getByText("My PR");
    screen.getByText("Tracked PR");
  });

  it("filters PRs to only the tracked user's items when user filter is set", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "owner/repo-a", surfacedBy: ["me"] }),
      makePullRequest({ id: 2, title: "Tracked PR", repoFullName: "owner/repo-b", surfacedBy: ["tracked1"] }),
    ];

    setTabFilter("pullRequests", "scope", "all");
    setTabFilter("pullRequests", "user", "tracked1");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        allUsers={[
          { login: "me", label: "Me" },
          { login: "tracked1", label: "tracked1" },
        ]}
      />
    ));

    expect(screen.queryByText("My PR")).toBeNull();
    screen.getByText("Tracked PR");
  });

  it("uses userLogin as fallback surfacedBy for items with undefined surfacedBy", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Legacy PR", repoFullName: "owner/repo", surfacedBy: undefined }),
    ];

    setTabFilter("pullRequests", "user", "me");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        allUsers={[
          { login: "me", label: "Me" },
          { login: "tracked1", label: "tracked1" },
        ]}
      />
    ));

    screen.getByText("Legacy PR");
  });

  it("hides legacy PRs (no surfacedBy) when filtered to tracked user", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Legacy PR", repoFullName: "owner/repo", surfacedBy: undefined }),
    ];

    setTabFilter("pullRequests", "user", "tracked1");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        allUsers={[
          { login: "me", label: "Me" },
          { login: "tracked1", label: "tracked1" },
        ]}
      />
    ));

    expect(screen.queryByText("Legacy PR")).toBeNull();
  });
});

describe("PullRequestsTab — avatar badge", () => {
  it("renders avatar img for PRs surfaced by tracked users", () => {
    const trackedUsers: TrackedUser[] = [
      { login: "tracked1", avatarUrl: "https://avatars.githubusercontent.com/u/1", name: "Tracked One", type: "user" as const },
    ];
    const prs = [
      makePullRequest({ id: 1, title: "Tracked PR", repoFullName: "owner/repo", surfacedBy: ["tracked1"] }),
    ];

    setTabFilter("pullRequests", "scope", "all");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        trackedUsers={trackedUsers}
        allUsers={[
          { login: "me", label: "Me" },
          { login: "tracked1", label: "tracked1" },
        ]}
      />
    ));

    const img = screen.getByAltText("tracked1");
    expect(img.getAttribute("src")).toBe("https://avatars.githubusercontent.com/u/1");
  });
});

// ── PullRequestsTab — monitored repos bypass (C6) ─────────────────────────────

describe("PullRequestsTab — monitored repos filter bypass", () => {
  it("shows PR from monitored repo even when user filter excludes it", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Monitored PR", repoFullName: "org/monitored", surfacedBy: ["other-user"] }),
    ];
    setTabFilter("pullRequests", "scope", "all");
    setTabFilter("pullRequests", "user", "me");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        allUsers={[{ login: "me", label: "Me" }, { login: "other-user", label: "other-user" }]}
        monitoredRepos={[{ owner: "org", name: "monitored", fullName: "org/monitored" }]}
      />
    ));

    screen.getByText("Monitored PR");
  });

  it("hides PR from non-monitored repo when user filter excludes it", () => {
    const prs = [
      makePullRequest({ id: 100, title: "Non-monitored PR", repoFullName: "org/regular", surfacedBy: ["other-user"] }),
    ];
    setTabFilter("pullRequests", "user", "me");

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        allUsers={[{ login: "me", label: "Me" }, { login: "other-user", label: "other-user" }]}
        monitoredRepos={[]}
      />
    ));

    expect(screen.queryByText("Non-monitored PR")).toBeNull();
  });

  it("renders 'Monitoring all' badge on monitored PR repo group header", () => {
    const prs = [
      makePullRequest({ id: 200, title: "PR in monitored repo", repoFullName: "org/monitored", surfacedBy: ["me"] }),
    ];

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[{ owner: "org", name: "monitored", fullName: "org/monitored" }]}
      />
    ));

    screen.getByText("Monitoring all");
  });

  it("does not render 'Monitoring all' badge on non-monitored PR repo group header", () => {
    const prs = [
      makePullRequest({ id: 300, title: "PR in regular repo", repoFullName: "org/regular", surfacedBy: ["me"] }),
    ];

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[]}
      />
    ));

    expect(screen.queryByText("Monitoring all")).toBeNull();
  });
});

// ── PullRequestsTab — scope filter ────────────────────────────────────────────

describe("PullRequestsTab — scope filter", () => {
  it("default scope shows items surfaced by tracked users (surfacedBy present)", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "org/repo", surfacedBy: ["me"] }),
      makePullRequest({ id: 2, title: "Tracked User PR", repoFullName: "org/repo", surfacedBy: ["other"] }),
    ];
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        allUsers={[{ login: "me", label: "Me" }, { login: "other", label: "other" }]}
        monitoredRepos={[]}
      />
    ));

    screen.getByText("My PR");
    screen.getByText("Tracked User PR");
  });

  it("scope 'all' shows all PRs including community items", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "org/repo", surfacedBy: ["me"] }),
      makePullRequest({ id: 2, title: "Community PR", repoFullName: "org/repo", surfacedBy: ["other"] }),
    ];
    setTabFilter("pullRequests", "scope", "all");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        allUsers={[{ login: "me", label: "Me" }, { login: "other", label: "other" }]}
        monitoredRepos={[]}
      />
    ));

    screen.getByText("My PR");
    screen.getByText("Community PR");
  });

  it("scope 'involves_me' with monitored repo shows PRs where user is author", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My monitored PR", repoFullName: "org/monitored", userLogin: "me" }),
    ];
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[{ owner: "org", name: "monitored", fullName: "org/monitored" }]}
      />
    ));

    screen.getByText("My monitored PR");
  });

  it("scope 'involves_me' with monitored repo hides community PRs (user not author/assignee/reviewer)", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Community monitored PR", repoFullName: "org/monitored", userLogin: "other-user", assigneeLogins: [], reviewerLogins: [] }),
    ];
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[{ owner: "org", name: "monitored", fullName: "org/monitored" }]}
      />
    ));

    expect(screen.queryByText("Community monitored PR")).toBeNull();
  });

  it("scope 'involves_me' with monitored repo shows PRs where user is reviewer (enriched)", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Review monitored PR", repoFullName: "org/monitored", userLogin: "other-user", assigneeLogins: [], reviewerLogins: ["me"], enriched: true }),
    ];
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[{ owner: "org", name: "monitored", fullName: "org/monitored" }]}
      />
    ));

    screen.getByText("Review monitored PR");
  });
});

// ── PullRequestsTab — left border accent ──────────────────────────────────────

describe("PullRequestsTab — left border accent in 'all' scope", () => {
  it("adds border-l-2 class to PRs involving the user in 'all' scope", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "org/repo", surfacedBy: ["me"] }),
    ];
    setTabFilter("pullRequests", "scope", "all");
    setAllExpanded("pullRequests", true);

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[{ owner: "org", name: "repo", fullName: "org/repo" }]}
      />
    ));

    const listitem = container.querySelector('[role="listitem"]');
    expect(listitem?.className).toContain("border-l-primary");
  });

  it("does not add border-l-primary to untracked monitored repo PRs in 'all' scope", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Community PR", repoFullName: "org/monitored", userLogin: "other", assigneeLogins: [], reviewerLogins: [] }),
    ];
    setTabFilter("pullRequests", "scope", "all");
    setAllExpanded("pullRequests", true);

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[{ owner: "org", name: "monitored", fullName: "org/monitored" }]}
      />
    ));

    const listitem = container.querySelector('[role="listitem"]');
    expect(listitem?.className).not.toContain("border-l-primary");
  });

  it("adds border-l-primary to tracked user PR in monitored repo in 'all' scope", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Bot PR", repoFullName: "org/monitored", surfacedBy: ["tracked-bot[bot]"] }),
    ];
    setTabFilter("pullRequests", "scope", "all");
    setAllExpanded("pullRequests", true);

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[{ owner: "org", name: "monitored", fullName: "org/monitored" }]}
      />
    ));

    const listitem = container.querySelector('[role="listitem"]');
    expect(listitem?.className).toContain("border-l-primary");
  });

  it("does not add border-l-primary in default 'involves_me' scope", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "org/repo", surfacedBy: ["me"] }),
    ];
    setAllExpanded("pullRequests", true);

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[]}
      />
    ));

    const listitem = container.querySelector('[role="listitem"]');
    expect(listitem?.className).not.toContain("border-l-primary");
  });
});

// ── PullRequestsTab — star count in repo headers ──────────────────────────────

describe("PullRequestsTab — star count in repo headers", () => {
  it("shows star count in repo header when starCount is present", () => {
    const prs = [
      makePullRequest({ id: 1, title: "PR", repoFullName: "org/repo", surfacedBy: ["me"], starCount: 1234 }),
    ];

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[]}
      />
    ));

    screen.getByLabelText("1234 stars");
  });

  it("does not show star display when starCount is undefined", () => {
    const prs = [
      makePullRequest({ id: 1, title: "PR", repoFullName: "org/repo", surfacedBy: ["me"] }),
    ];

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[]}
      />
    ));

    expect(container.textContent).not.toContain("★");
  });

  it("does not show star display when starCount is 0", () => {
    const prs = [
      makePullRequest({ id: 1, title: "PR", repoFullName: "org/repo", surfacedBy: ["me"], starCount: 0 }),
    ];

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        monitoredRepos={[]}
      />
    ));

    expect(container.textContent).not.toContain("★");
  });
});

// ── PullRequestsTab — scope toggle visibility ──────────────────────────────

describe("PullRequestsTab — scope toggle visibility", () => {
  it("does not show Scope toggle when no monitored repos and no tracked users", () => {
    const prs = [makePullRequest({ id: 1, title: "PR", repoFullName: "org/repo", surfacedBy: ["me"] })];

    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));

    expect(screen.queryByRole("checkbox", { name: /Scope filter/i })).toBeNull();
  });

  it("shows Scope toggle when monitored repos exist", () => {
    const prs = [makePullRequest({ id: 1, title: "PR", repoFullName: "org/repo", surfacedBy: ["me"] })];

    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me"
        monitoredRepos={[{ owner: "org", name: "mon", fullName: "org/mon" }]}
      />
    ));

    expect(screen.queryByRole("checkbox", { name: /Scope filter/i })).not.toBeNull();
  });

  it("shows Scope toggle when allUsers > 1", () => {
    const prs = [makePullRequest({ id: 1, title: "PR", repoFullName: "org/repo", surfacedBy: ["me"] })];

    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]}
        allUsers={[{ login: "me", label: "Me" }, { login: "other", label: "other" }]}
      />
    ));

    expect(screen.queryByRole("checkbox", { name: /Scope filter/i })).not.toBeNull();
  });

  it("auto-resets user filter to 'all' when allUsers drops to 1", () => {
    setTabFilter("pullRequests", "user", "tracked1");
    expect(viewState.tabFilters.pullRequests.user).toBe("tracked1");

    render(() => (
      <PullRequestsTab pullRequests={[]} userLogin="me" monitoredRepos={[]}
        allUsers={[{ login: "me", label: "Me" }]}
      />
    ));

    expect(viewState.tabFilters.pullRequests.user).toBe("all");
  });

  it("auto-resets scope to involves_me when scope toggle becomes hidden", () => {
    setTabFilter("pullRequests", "scope", "all");
    expect(viewState.tabFilters.pullRequests.scope).toBe("all");

    render(() => (
      <PullRequestsTab pullRequests={[]} userLogin="me" monitoredRepos={[]} />
    ));

    expect(viewState.tabFilters.pullRequests.scope).toBe("involves_me");
  });
});

// ── PullRequestsTab — blocked composite filter ────────────────────────────

describe("PullRequestsTab — checkStatus=blocked filter", () => {
  it("shows both failure and conflict PRs when checkStatus=blocked", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Failing PR", repoFullName: "org/repo", checkStatus: "failure", surfacedBy: ["me"], enriched: true }),
      makePullRequest({ id: 2, title: "Conflict PR", repoFullName: "org/repo", checkStatus: "conflict", surfacedBy: ["me"], enriched: true }),
      makePullRequest({ id: 3, title: "Passing PR", repoFullName: "org/repo", checkStatus: "success", surfacedBy: ["me"], enriched: true }),
    ];
    setTabFilter("pullRequests", "checkStatus", "blocked");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));

    screen.getByText("Failing PR");
    screen.getByText("Conflict PR");
    expect(screen.queryByText("Passing PR")).toBeNull();
  });
});

describe("PullRequestsTab — reviewDecision=mergeable filter", () => {
  it("shows APPROVED and null-review PRs, excludes CHANGES_REQUESTED", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Approved PR", repoFullName: "org/repo", reviewDecision: "APPROVED", surfacedBy: ["me"], enriched: true }),
      makePullRequest({ id: 2, title: "No Review PR", repoFullName: "org/repo", reviewDecision: null, surfacedBy: ["me"], enriched: true }),
      makePullRequest({ id: 3, title: "Changes PR", repoFullName: "org/repo", reviewDecision: "CHANGES_REQUESTED", surfacedBy: ["me"], enriched: true }),
    ];
    setTabFilter("pullRequests", "reviewDecision", "mergeable");
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));

    screen.getByText("Approved PR");
    screen.getByText("No Review PR");
    expect(screen.queryByText("Changes PR")).toBeNull();
  });
});

// ── PullRequestsTab — pin button wiring ───────────────────────────────────────

describe("PullRequestsTab — pin button wiring", () => {
  it("pin button not rendered when enableTracking is false", () => {
    updateConfig({ enableTracking: false });
    const pr = makePullRequest({ id: 1, title: "Pin test PR", repoFullName: "owner/repo", surfacedBy: ["me"] });
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={[pr]} userLogin="me" />
    ));

    expect(screen.queryByLabelText(/^Pin #/)).toBeNull();
    expect(screen.queryByLabelText(/^Unpin #/)).toBeNull();
  });

  it("pin button rendered when enableTracking is true", () => {
    updateConfig({ enableTracking: true });
    const pr = makePullRequest({ id: 1, title: "Pin test PR", repoFullName: "owner/repo", surfacedBy: ["me"] });
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={[pr]} userLogin="me" />
    ));

    expect(screen.getByLabelText(/^Pin #/)).not.toBeNull();
  });

  it("clicking pin button on untracked PR tracks it", async () => {
    const user = userEvent.setup();
    updateConfig({ enableTracking: true });
    const pr = makePullRequest({ id: 60, title: "My PR", repoFullName: "owner/repo", surfacedBy: ["me"] });
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={[pr]} userLogin="me" />
    ));

    const pinBtn = screen.getByLabelText(/^Pin #/);
    await user.click(pinBtn);

    expect(viewState.trackedItems.some(t => t.id === 60 && t.type === "pullRequest")).toBe(true);
  });

  it("clicking pin button on tracked PR untracks it", async () => {
    const user = userEvent.setup();
    updateConfig({ enableTracking: true });
    const pr = makePullRequest({ id: 61, title: "Already tracked PR", repoFullName: "owner/repo", surfacedBy: ["me"] });
    updateViewState({ trackedItems: [makeTrackedItem({ id: 61, type: "pullRequest", repoFullName: "owner/repo", title: "Already tracked PR" })] });
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={[pr]} userLogin="me" />
    ));

    const unpinBtn = screen.getByLabelText(/^Unpin #/);
    await user.click(unpinBtn);

    expect(viewState.trackedItems.some(t => t.id === 61 && t.type === "pullRequest")).toBe(false);
  });

  it("ignoring a PR also untracks it", async () => {
    const user = userEvent.setup();
    updateConfig({ enableTracking: true });
    const pr = makePullRequest({ id: 62, title: "Tracked and ignored PR", repoFullName: "owner/repo", surfacedBy: ["me"] });
    updateViewState({ trackedItems: [makeTrackedItem({ id: 62, type: "pullRequest", repoFullName: "owner/repo", title: "Tracked and ignored PR" })] });
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={[pr]} userLogin="me" />
    ));

    const ignoreBtn = screen.getByLabelText(/Ignore #/);
    await user.click(ignoreBtn);

    expect(viewState.trackedItems.some(t => t.id === 62 && t.type === "pullRequest")).toBe(false);
  });
});

describe("PullRequestsTab — empty-repo state preservation", () => {
  it("preserves expand/lock state for empty repos in configRepoNames", () => {
    setViewState(produce((s) => {
      s.expandedRepos.pullRequests["owner/empty-repo"] = true;
      s.expandedRepos.pullRequests["owner/stale-repo"] = true;
      s.lockedRepos.pullRequests = ["owner/empty-repo", "owner/stale-repo"];
    }));

    render(() => (
      <PullRequestsTab
        pullRequests={[makePullRequest({ id: 1, repoFullName: "owner/active-repo", surfacedBy: ["me"] })]}
        userLogin="me"
        configRepoNames={["owner/active-repo", "owner/empty-repo"]}
      />
    ));

    // Empty repo preserved (in configRepoNames but no items)
    expect(viewState.expandedRepos.pullRequests["owner/empty-repo"]).toBe(true);
    expect(viewState.lockedRepos["pullRequests"]).toContain("owner/empty-repo");
    // Stale repo pruned (not in configRepoNames)
    expect(viewState.expandedRepos.pullRequests["owner/stale-repo"]).toBeUndefined();
    expect(viewState.lockedRepos["pullRequests"]).not.toContain("owner/stale-repo");
  });

  it("falls back to item-derived names when configRepoNames not provided", () => {
    render(() => (
      <PullRequestsTab pullRequests={[]} userLogin="me" />
    ));
    // With empty items and no configRepoNames, guard returns early — no pruning
    expect(viewState.lockedRepos["pullRequests"]).toEqual([]);
  });

  it("renders compact stub row for a locked repo with no pull requests", () => {
    setViewState(produce((s) => {
      s.lockedRepos.pullRequests = ["owner/locked-empty"];
    }));

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={[makePullRequest({ id: 1, repoFullName: "owner/active-repo", surfacedBy: ["me"] })]}
        userLogin="me"
        configRepoNames={["owner/active-repo", "owner/locked-empty"]}
      />
    ));

    const stub = container.querySelector('[data-repo-group="owner/locked-empty"]');
    expect(stub).not.toBeNull();
    expect(stub?.textContent).toContain("owner/locked-empty");
    const headerBtn = stub?.querySelector('[aria-expanded]');
    expect(headerBtn).toBeNull();
  });

  it("does not expand a locked repo with no pull requests even when expandedRepos is set", () => {
    setViewState(produce((s) => {
      s.lockedRepos.pullRequests = ["owner/locked-empty"];
      s.expandedRepos.pullRequests["owner/locked-empty"] = true;
    }));

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={[makePullRequest({ id: 1, repoFullName: "owner/active-repo", surfacedBy: ["me"] })]}
        userLogin="me"
        configRepoNames={["owner/active-repo", "owner/locked-empty"]}
      />
    ));

    const stub = container.querySelector('[data-repo-group="owner/locked-empty"]');
    expect(stub).not.toBeNull();
    expect(stub?.querySelector('[aria-expanded]')).toBeNull();
  });

  it("shows empty state below locked stubs when only locked repos exist", () => {
    setViewState(produce((s) => {
      s.lockedRepos.pullRequests = ["owner/locked-empty"];
    }));

    const { container } = render(() => (
      <PullRequestsTab
        pullRequests={[]}
        userLogin="me"
        configRepoNames={["owner/locked-empty"]}
      />
    ));

    // Locked stub renders
    const stub = container.querySelector('[data-repo-group="owner/locked-empty"]');
    expect(stub).not.toBeNull();
    // Big empty state also renders
    expect(screen.getByText(/No open pull requests/i)).not.toBeNull();
  });
});

// ── PA-015: state filter — non-OPEN PRs are excluded ─────────────────────────

describe("PullRequestsTab — state filter", () => {
  it("does not render a MERGED PR", () => {
    const prs = [
      makePullRequest({ id: 1, title: "Open PR", repoFullName: "owner/repo", state: "OPEN", surfacedBy: ["me"] }),
      makePullRequest({ id: 2, title: "Merged PR", repoFullName: "owner/repo", state: "MERGED", surfacedBy: ["me"] }),
    ];
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" />
    ));

    screen.getByText("Open PR");
    expect(screen.queryByText("Merged PR")).toBeNull();
  });

  it("does not render a CLOSED PR", () => {
    const prs = [
      makePullRequest({ id: 3, title: "Open PR", repoFullName: "owner/repo", state: "OPEN", surfacedBy: ["me"] }),
      makePullRequest({ id: 4, title: "Closed PR", repoFullName: "owner/repo", state: "CLOSED", surfacedBy: ["me"] }),
    ];
    setAllExpanded("pullRequests", true);

    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" />
    ));

    screen.getByText("Open PR");
    expect(screen.queryByText("Closed PR")).toBeNull();
  });
});

// ── customTabId filter preset ────────────────────────────────────────────────

describe("PullRequestsTab — customTabId filter preset", () => {
  it("applies filterPreset role:author — shows only author PRs", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "org/repo", userLogin: "me", surfacedBy: ["me"] }),
      makePullRequest({ id: 2, title: "Other PR", repoFullName: "org/repo", userLogin: "other", surfacedBy: ["me"] }),
    ];
    setAllExpanded("custom-pr-tab-1", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        customTabId="custom-pr-tab-1"
        filterPreset={{ role: "author", scope: "all" }}
      />
    ));

    screen.getByText("My PR");
    expect(screen.queryByText("Other PR")).toBeNull();
  });

  it("stored customTabFilters override the preset", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "org/repo", userLogin: "me", surfacedBy: ["me"] }),
      makePullRequest({ id: 2, title: "Other PR", repoFullName: "org/repo", userLogin: "other", surfacedBy: ["me"] }),
    ];
    setCustomTabFilter("custom-pr-tab-3", "role", "all");
    setAllExpanded("custom-pr-tab-3", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        customTabId="custom-pr-tab-3"
        filterPreset={{ role: "author", scope: "all" }}
      />
    ));

    screen.getByText("My PR");
    screen.getByText("Other PR");
  });

  it("does not use global tabFilters.pullRequests when customTabId is set", () => {
    const prs = [
      makePullRequest({ id: 1, title: "My PR", repoFullName: "org/repo", userLogin: "me", surfacedBy: ["me"] }),
    ];
    setTabFilter("pullRequests", "role", "assignee");
    setAllExpanded("custom-pr-tab-5", true);

    render(() => (
      <PullRequestsTab
        pullRequests={prs}
        userLogin="me"
        customTabId="custom-pr-tab-5"
        filterPreset={{ scope: "all" }}
      />
    ));

    screen.getByText("My PR");
  });
});

// ── PullRequestsTab — depPrIds ignored-item filtering ───────────────────────

describe("PullRequestsTab — depPrIds ignored-item filtering", () => {
  it("excludes dep PR IDs from ignored items when depPrIds is provided", () => {
    ignoreItem({ id: 100, type: "pullRequest", repo: "owner/repo", title: "Dep PR", ignoredAt: Date.now() });
    ignoreItem({ id: 200, type: "pullRequest", repo: "owner/repo", title: "Normal PR", ignoredAt: Date.now() });

    render(() => <PullRequestsTab pullRequests={[]} userLogin="me" depPrIds={new Set([100])} />);

    screen.getByRole("button", { name: /1 ignored/i });
    expect(screen.queryByRole("button", { name: /2 ignored/i })).toBeNull();
  });

  it("includes all ignored PRs when depPrIds is undefined", () => {
    ignoreItem({ id: 100, type: "pullRequest", repo: "owner/repo", title: "PR A", ignoredAt: Date.now() });
    ignoreItem({ id: 200, type: "pullRequest", repo: "owner/repo", title: "PR B", ignoredAt: Date.now() });

    render(() => <PullRequestsTab pullRequests={[]} userLogin="me" />);

    screen.getByRole("button", { name: /2 ignored/i });
  });

  it("shows no badge when all ignored PRs belong to depPrIds", () => {
    ignoreItem({ id: 100, type: "pullRequest", repo: "owner/repo", title: "Dep only", ignoredAt: Date.now() });

    render(() => <PullRequestsTab pullRequests={[]} userLogin="me" depPrIds={new Set([100])} />);

    expect(screen.queryByRole("button", { name: /ignored/i })).toBeNull();
  });
});

// ── PullRequestsTab — running, waiting, and pending check states ────────────

describe("PullRequestsTab — running, waiting, and pending check states", () => {
  it("renders 'Pending action' and 'Pending condition' badges in comfortable and compact density modes", () => {
    setAllExpanded("pullRequests", true);
    const prs = [
      makePullRequest({ id: 1, title: "Running PR", repoFullName: "org/repo", checkStatus: "running", surfacedBy: ["me"], enriched: true }),
      makePullRequest({ id: 2, title: "Waiting PR", repoFullName: "org/repo", checkStatus: "waiting", surfacedBy: ["me"], enriched: true }),
      makePullRequest({ id: 3, title: "Pending PR", repoFullName: "org/repo", checkStatus: "pending", surfacedBy: ["me"], enriched: true }),
    ];

    const { unmount } = render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));

    expect(screen.getByLabelText("Checks in progress")).toBeTruthy();
    expect(screen.getByLabelText("Checks pending human action")).toBeTruthy();
    expect(screen.getByLabelText("Checks pending condition")).toBeTruthy();

    const waitingBadge = screen.getAllByText("Pending action").find((el) => el.tagName.toLowerCase() === "span");
    expect(waitingBadge).toBeDefined();
    expect(waitingBadge?.className).toContain("badge-warning");

    const pendingBadge = screen.getAllByText("Pending condition").find((el) => el.tagName.toLowerCase() === "span");
    expect(pendingBadge).toBeDefined();
    expect(pendingBadge?.className).toContain("badge-ghost");
    unmount();

    updateConfig({ viewDensity: "compact" });
    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));

    expect(screen.getAllByText("Pending action").find((el) => el.tagName.toLowerCase() === "span")).toBeDefined();
    expect(screen.getAllByText("Pending condition").find((el) => el.tagName.toLowerCase() === "span")).toBeDefined();
  });

  it("filters PRs by checkStatus=running, checkStatus=waiting, and checkStatus=pending", () => {
    setAllExpanded("pullRequests", true);
    const prs = [
      makePullRequest({ id: 1, title: "Running PR", repoFullName: "org/repo", checkStatus: "running", surfacedBy: ["me"], enriched: true }),
      makePullRequest({ id: 2, title: "Waiting PR", repoFullName: "org/repo", checkStatus: "waiting", surfacedBy: ["me"], enriched: true }),
      makePullRequest({ id: 3, title: "Pending PR", repoFullName: "org/repo", checkStatus: "pending", surfacedBy: ["me"], enriched: true }),
    ];

    setTabFilter("pullRequests", "checkStatus", "running");
    const { unmount } = render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));
    screen.getByText("Running PR");
    expect(screen.queryByText("Waiting PR")).toBeNull();
    expect(screen.queryByText("Pending PR")).toBeNull();
    unmount();

    setTabFilter("pullRequests", "checkStatus", "waiting");
    const { unmount: unmount2 } = render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));
    expect(screen.queryByText("Running PR")).toBeNull();
    screen.getByText("Waiting PR");
    expect(screen.queryByText("Pending PR")).toBeNull();
    unmount2();

    setTabFilter("pullRequests", "checkStatus", "pending");
    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));
    expect(screen.queryByText("Running PR")).toBeNull();
    expect(screen.queryByText("Waiting PR")).toBeNull();
    screen.getByText("Pending PR");
  });
});

describe("PullRequestsTab — cv-auto on expanded group bodies", () => {
  const prs = [
    makePullRequest({ id: 1, title: "PR A", repoFullName: "owner/repo-a", surfacedBy: ["me"] }),
    makePullRequest({ id: 2, title: "PR B", repoFullName: "owner/repo-b", surfacedBy: ["me"] }),
  ];

  it("applies cv-auto to the expanded list body only, not collapsed groups or the group wrapper", () => {
    setTabFilter("pullRequests", "scope", "all");
    setViewState(produce((s) => {
      s.expandedRepos.pullRequests["owner/repo-a"] = true;
    }));

    const { container } = render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));

    const expanded = container.querySelector('[data-repo-group="owner/repo-a"]')!;
    const collapsed = container.querySelector('[data-repo-group="owner/repo-b"]')!;

    const body = expanded.querySelector(".cv-auto");
    expect(body).not.toBeNull();
    expect(body?.getAttribute("role")).toBe("list");
    expect(body?.classList.contains("compact:[--cv-intrinsic-size:128px]")).toBe(true);
    expect(expanded.classList.contains("cv-auto")).toBe(false);
    expect(collapsed.querySelector(".cv-auto")).toBeNull();
    expect(container.querySelectorAll(".cv-auto")).toHaveLength(1);
  });

  it("adds cv-auto to every group on expand-all and removes it on collapse-all", () => {
    setTabFilter("pullRequests", "scope", "all");
    setAllExpanded("pullRequests", true);

    const { container } = render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} />
    ));
    expect(container.querySelectorAll('[role="list"].cv-auto')).toHaveLength(2);
    expect(container.querySelectorAll('[role="listitem"].cv-auto')).toHaveLength(0);

    setAllExpanded("pullRequests", false);
    expect(container.querySelectorAll(".cv-auto")).toHaveLength(0);
  });
});

describe("PullRequestsTab — custom tab page reset", () => {
  it("returns to page 1 when the custom tab id changes on the same instance", async () => {
    const user = userEvent.setup();
    updateConfig({ itemsPerPage: 10 });
    // 15 repos x 1 PR each => 10 per page, 2 pages
    const prs = Array.from({ length: 15 }, (_, i) =>
      makePullRequest({ id: i + 1, title: `PR ${i + 1}`, repoFullName: `owner/repo-${String(i).padStart(2, "0")}`, surfacedBy: ["me"] })
    );
    const [tabId, setTabId] = createSignal("custom-prs-a");
    render(() => (
      <PullRequestsTab pullRequests={prs} userLogin="me" monitoredRepos={[]} customTabId={tabId()} />
    ));

    screen.getByText(/Page 1 of 2/);
    await user.click(screen.getByRole("button", { name: "Next page" }));
    screen.getByText(/Page 2 of 2/);

    setTabId("custom-prs-b");
    screen.getByText(/Page 1 of 2/);
  });
});
