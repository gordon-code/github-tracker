import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import { makeIssue, makePullRequest, makeTrackedItem } from "../../helpers/index";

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

import TrackedTab, { _getItemRefsCount } from "../../../src/app/components/dashboard/TrackedTab";
import { viewState, resetViewState, updateViewState, untrackItem, untrackJiraItem } from "../../../src/app/stores/view";
import { setConfig, resetConfig } from "../../../src/app/stores/config";
import { commitMergeQueueState, resetMergeQueueState } from "../../../src/app/stores/merge-queue";
import { mapMembership, mapMergeQueue } from "../../../src/shared/merge-queue";
import { healthyQueue, prDbId, rawMembership } from "../../fixtures/merge-queue";

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  localStorageMock.clear();
  resetViewState();
  resetConfig();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("TrackedTab — empty state", () => {
  it("renders empty state when no items tracked", () => {
    render(() => <TrackedTab issues={[]} pullRequests={[]} userLogin="testuser" />);
    expect(screen.getByText(/No tracked items/)).toBeTruthy();
  });
});

describe("TrackedTab — type badges", () => {
  it("renders tracked issues with type badge", () => {
    const issue = makeIssue({ id: 1, title: "My issue" });
    const tracked = makeTrackedItem({ id: 1, type: "issue", title: "My issue" });
    updateViewState({ trackedItems: [tracked] });

    render(() => <TrackedTab issues={[issue]} pullRequests={[]} userLogin="testuser" />);

    const badges = screen.getAllByText("Issue");
    expect(badges.length).toBeGreaterThan(0);
  });

  it("renders tracked PRs with type badge", () => {
    const pr = makePullRequest({ id: 2, title: "My PR" });
    const tracked = makeTrackedItem({ id: 2, type: "pullRequest", title: "My PR" });
    updateViewState({ trackedItems: [tracked] });

    render(() => <TrackedTab issues={[]} pullRequests={[pr]} userLogin="testuser" />);

    const badges = screen.getAllByText("PR");
    expect(badges.length).toBeGreaterThan(0);
  });
});

describe("TrackedTab — ordering", () => {
  it("renders items in tracked order (not alphabetical)", () => {
    const issue1 = makeIssue({ id: 10, title: "Zebra Issue" });
    const issue2 = makeIssue({ id: 11, title: "Apple Issue" });
    const issue3 = makeIssue({ id: 12, title: "Mango Issue" });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 10, type: "issue", title: "Zebra Issue" }),
        makeTrackedItem({ id: 11, type: "issue", title: "Apple Issue" }),
        makeTrackedItem({ id: 12, type: "issue", title: "Mango Issue" }),
      ],
    });

    render(() => <TrackedTab issues={[issue1, issue2, issue3]} pullRequests={[]} userLogin="testuser" />);

    // The items should appear in tracked order: Zebra, Apple, Mango
    const zebra = screen.getByText("Zebra Issue");
    const apple = screen.getByText("Apple Issue");
    const mango = screen.getByText("Mango Issue");

    // Verify DOM order: Zebra comes before Apple, Apple comes before Mango
    expect(
      zebra.compareDocumentPosition(apple) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      apple.compareDocumentPosition(mango) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });
});

describe("TrackedTab — fallback row", () => {
  it("shows minimal row when live data not found", () => {
    const tracked = makeTrackedItem({ id: 999, type: "issue", title: "Missing Issue" });
    updateViewState({ trackedItems: [tracked] });

    // Don't pass the issue with id 999 in props — simulating it's not in current data
    render(() => <TrackedTab issues={[]} pullRequests={[]} userLogin="testuser" />);

    expect(screen.getByText(/not in current data/)).toBeTruthy();
    expect(screen.getByText("Missing Issue")).toBeTruthy();
  });

  it("clicking fallback unpin button untracks item", () => {
    const tracked = makeTrackedItem({ id: 888, type: "issue", title: "Stale Item" });
    updateViewState({ trackedItems: [tracked] });

    render(() => <TrackedTab issues={[]} pullRequests={[]} userLogin="testuser" />);

    const unpinBtn = screen.getByLabelText("Unpin #888 Stale Item");
    fireEvent.click(unpinBtn);

    expect(viewState.trackedItems).toHaveLength(0);
  });

  it("shows fallback row for a tracked PR whose live state is MERGED", () => {
    const pr = makePullRequest({ id: 777, number: 777, title: "Merged PR", state: "MERGED" });
    const tracked = makeTrackedItem({ id: 777, number: 777, type: "pullRequest", title: "Merged PR" });
    updateViewState({ trackedItems: [tracked] });

    render(() => <TrackedTab issues={[]} pullRequests={[pr]} userLogin="testuser" />);

    expect(screen.getByText(/not in current data/)).toBeTruthy();
    expect(screen.getByText("Merged PR")).toBeTruthy();
    expect(screen.getByLabelText("Unpin #777 Merged PR")).toBeTruthy();
  });
});

describe("TrackedTab — move button disabled states", () => {
  it("move up button disabled on first item", () => {
    const issue1 = makeIssue({ id: 20, title: "First Item" });
    const issue2 = makeIssue({ id: 21, title: "Second Item" });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 20, type: "issue", title: "First Item" }),
        makeTrackedItem({ id: 21, type: "issue", title: "Second Item" }),
      ],
    });

    render(() => <TrackedTab issues={[issue1, issue2]} pullRequests={[]} userLogin="testuser" />);

    const upButtons = screen.getAllByLabelText(/^Move up:/);
    expect((upButtons[0] as HTMLButtonElement).disabled).toBe(true);
    expect((upButtons[1] as HTMLButtonElement).disabled).toBe(false);
  });

  it("move down button disabled on last item", () => {
    const issue1 = makeIssue({ id: 30, title: "First Item" });
    const issue2 = makeIssue({ id: 31, title: "Second Item" });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 30, type: "issue", title: "First Item" }),
        makeTrackedItem({ id: 31, type: "issue", title: "Second Item" }),
      ],
    });

    render(() => <TrackedTab issues={[issue1, issue2]} pullRequests={[]} userLogin="testuser" />);

    const downButtons = screen.getAllByLabelText(/^Move down:/);
    expect((downButtons[0] as HTMLButtonElement).disabled).toBe(false);
    expect((downButtons[1] as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("TrackedTab — reordering", () => {
  it("clicking move up reorders items", () => {
    const issue1 = makeIssue({ id: 40, title: "First Item" });
    const issue2 = makeIssue({ id: 41, title: "Second Item" });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 40, type: "issue", title: "First Item" }),
        makeTrackedItem({ id: 41, type: "issue", title: "Second Item" }),
      ],
    });

    render(() => <TrackedTab issues={[issue1, issue2]} pullRequests={[]} userLogin="testuser" />);

    const upButtons = screen.getAllByLabelText(/^Move up:/);
    // Click move up on second item
    fireEvent.click(upButtons[1]);

    // Second item (id=41) should now be first
    expect(viewState.trackedItems[0].id).toBe(41);
    expect(viewState.trackedItems[1].id).toBe(40);
  });

  it("clicking move down reorders items", () => {
    const issue1 = makeIssue({ id: 50, title: "First Item" });
    const issue2 = makeIssue({ id: 51, title: "Second Item" });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 50, type: "issue", title: "First Item" }),
        makeTrackedItem({ id: 51, type: "issue", title: "Second Item" }),
      ],
    });

    render(() => <TrackedTab issues={[issue1, issue2]} pullRequests={[]} userLogin="testuser" />);

    const downButtons = screen.getAllByLabelText(/^Move down:/);
    // Click move down on first item
    fireEvent.click(downButtons[0]);

    // First item (id=50) should now be second
    expect(viewState.trackedItems[0].id).toBe(51);
    expect(viewState.trackedItems[1].id).toBe(50);
  });
});

describe("TrackedTab — mixed types", () => {
  it("renders both issues and PRs with correct type badges", () => {
    const issue = makeIssue({ id: 80, title: "Mixed Issue" });
    const pr = makePullRequest({ id: 81, title: "Mixed PR" });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 80, type: "issue", title: "Mixed Issue" }),
        makeTrackedItem({ id: 81, type: "pullRequest", title: "Mixed PR" }),
      ],
    });

    render(() => <TrackedTab issues={[issue]} pullRequests={[pr]} userLogin="testuser" />);

    expect(screen.getByText("Mixed Issue")).toBeTruthy();
    expect(screen.getByText("Mixed PR")).toBeTruthy();

    const issueBadges = screen.getAllByText("Issue");
    const prBadges = screen.getAllByText("PR");
    expect(issueBadges.length).toBeGreaterThan(0);
    expect(prBadges.length).toBeGreaterThan(0);
  });
});

describe("TrackedTab — pin button", () => {
  it("clicking pin button untracks item", () => {
    const issue = makeIssue({ id: 60, title: "Tracked Issue" });
    const tracked = makeTrackedItem({ id: 60, type: "issue", title: "Tracked Issue" });
    updateViewState({ trackedItems: [tracked] });

    render(() => <TrackedTab issues={[issue]} pullRequests={[]} userLogin="testuser" />);

    // Find the Unpin button (pin button in TrackedTab always has isTracked=true)
    const unpinBtn = screen.getByLabelText(`Unpin #${issue.number} ${issue.title}`);
    fireEvent.click(unpinBtn);

    expect(viewState.trackedItems).toHaveLength(0);
  });
});

describe("TrackedTab — no ignore action", () => {
  it("does not render ignore button on tracked items", () => {
    const issue = makeIssue({ id: 70, title: "Ignorable Issue" });
    const tracked = makeTrackedItem({ id: 70, type: "issue", title: "Ignorable Issue" });
    updateViewState({ trackedItems: [tracked] });

    render(() => <TrackedTab issues={[issue]} pullRequests={[]} userLogin="testuser" />);

    // Ignore button should NOT be present — TrackedTab only allows untracking
    expect(screen.queryByLabelText(`Ignore #${issue.number} ${issue.title}`)).toBeNull();
  });
});

describe("TrackedTab — Jira items", () => {
  const jiraTracked = makeTrackedItem({
    id: -42,
    type: "jiraIssue",
    source: "jira",
    jiraKey: "PROJ-42",
    jiraProjectKey: "PROJ",
    jiraStatus: "In Progress",
    repoFullName: "mysite.atlassian.net/PROJ",
    title: "Fix login flow",
    htmlUrl: "https://mysite.atlassian.net/browse/PROJ-42",
    number: undefined,
  });

  it("renders Jira tracked item with key and title", () => {
    updateViewState({ trackedItems: [jiraTracked] });
    render(() => <TrackedTab issues={[]} pullRequests={[]} userLogin="testuser" />);

    expect(screen.getByText("PROJ-42")).toBeTruthy();
    expect(screen.getByText("Fix login flow")).toBeTruthy();
  });

  it("Jira item links to correct URL via htmlUrl", () => {
    updateViewState({ trackedItems: [jiraTracked] });
    render(() => <TrackedTab issues={[]} pullRequests={[]} userLogin="testuser" />);

    const link = screen.getByText("PROJ-42").closest("a");
    expect(link?.getAttribute("href")).toBe("https://mysite.atlassian.net/browse/PROJ-42");
  });

  it("Jira item shows status label", () => {
    updateViewState({ trackedItems: [jiraTracked] });
    render(() => <TrackedTab issues={[]} pullRequests={[]} userLogin="testuser" />);

    expect(screen.getByText("In Progress")).toBeTruthy();
  });

  it("mixed GitHub + Jira items render together", () => {
    const issue = makeIssue({ id: 80, title: "GitHub Issue" });
    const githubTracked = makeTrackedItem({ id: 80, type: "issue", title: "GitHub Issue" });
    updateViewState({ trackedItems: [githubTracked, jiraTracked] });

    render(() => <TrackedTab issues={[issue]} pullRequests={[]} userLogin="testuser" />);

    expect(screen.getByText("GitHub Issue")).toBeTruthy();
    expect(screen.getByText("Fix login flow")).toBeTruthy();
  });

  it("unpinning Jira item via untrackJiraItem removes it", () => {
    updateViewState({ trackedItems: [jiraTracked] });
    render(() => <TrackedTab issues={[]} pullRequests={[]} userLogin="testuser" />);

    untrackJiraItem("PROJ-42");
    expect(viewState.trackedItems).toHaveLength(0);
  });

  it("removing Jira item does not affect GitHub items", () => {
    const githubTracked = makeTrackedItem({ id: 90, type: "issue", title: "Stays" });
    updateViewState({ trackedItems: [githubTracked, jiraTracked] });

    untrackJiraItem("PROJ-42");
    expect(viewState.trackedItems).toHaveLength(1);
    expect(viewState.trackedItems[0].source).toBe("github");
  });

  it("Jira item does not render issue number prefix", () => {
    updateViewState({ trackedItems: [jiraTracked] });
    render(() => <TrackedTab issues={[]} pullRequests={[]} userLogin="testuser" />);

    // Should NOT show "#-42" or any number prefix — Jira items have number: undefined
    expect(screen.queryByText(/#-42/)).toBeNull();
  });
});

describe("TrackedTab — auto-merge badge and Approve action", () => {
  const validSha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

  it("renders auto-merge badge on live PR rows in comfortable and compact density, and omits when null or unenriched", () => {
    const prAuto = makePullRequest({
      id: 901,
      number: 901,
      title: "Auto Tracked PR",
      autoMergeMethod: "MERGE",
      enriched: true,
    });
    const prUnenriched = makePullRequest({
      id: 902,
      number: 902,
      title: "Unenriched Tracked PR",
      autoMergeMethod: "MERGE",
      enriched: false,
    });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 901, number: 901, type: "pullRequest", title: "Auto Tracked PR" }),
        makeTrackedItem({ id: 902, number: 902, type: "pullRequest", title: "Unenriched Tracked PR" }),
      ],
    });

    const { unmount } = render(() => (
      <TrackedTab issues={[]} pullRequests={[prAuto, prUnenriched]} userLogin="testuser" />
    ));
    const badges = screen.getAllByTestId("auto-merge-badge");
    expect(badges).toHaveLength(1);
    expect(badges[0].className).toContain("badge-sm");
    unmount();

    setConfig("viewDensity", "compact");
    render(() => (
      <TrackedTab issues={[]} pullRequests={[prAuto, prUnenriched]} userLogin="testuser" />
    ));
    const compactBadges = screen.getAllByTestId("auto-merge-badge");
    expect(compactBadges).toHaveLength(1);
    expect(compactBadges[0].className).toContain("badge-xs");
  });

  it("renders Approve button on eligible live PR rows, suppresses on issue/fallback/self-authored rows, and calls onApprovePR(pr) on confirmation", () => {
    const onApprovePR = vi.fn();
    const eligiblePR = makePullRequest({
      id: 910,
      number: 910,
      title: "Eligible Tracked PR",
      userLogin: "otheruser",
      nodeId: "PR_kwDOtrack910",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      enriched: true,
    });
    const selfPR = makePullRequest({
      id: 911,
      number: 911,
      title: "Self Tracked PR",
      userLogin: "testuser",
      nodeId: "PR_kwDOtrack911",
      headSha: validSha,
      reviewDecision: "REVIEW_REQUIRED",
      enriched: true,
    });
    const liveIssue = makeIssue({ id: 912, number: 912, title: "Tracked Issue" });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 910, number: 910, type: "pullRequest", title: "Eligible Tracked PR" }),
        makeTrackedItem({ id: 911, number: 911, type: "pullRequest", title: "Self Tracked PR" }),
        makeTrackedItem({ id: 912, number: 912, type: "issue", title: "Tracked Issue" }),
        makeTrackedItem({ id: 913, number: 913, type: "pullRequest", title: "Fallback Missing PR" }),
      ],
    });

    render(() => (
      <TrackedTab
        issues={[liveIssue]}
        pullRequests={[eligiblePR, selfPR]}
        userLogin="testuser"
        onApprovePR={onApprovePR}
      />
    ));

    const approveBtn = screen.getByLabelText("Approve #910 Eligible Tracked PR");
    expect(screen.queryByLabelText(/Approve #911/)).toBeNull();
    expect(screen.queryByLabelText(/Approve #912/)).toBeNull();
    expect(screen.queryByLabelText(/Approve #913/)).toBeNull();

    fireEvent.click(approveBtn);
    expect(onApprovePR).not.toHaveBeenCalled();
    expect(approveBtn.textContent).toBe("Confirm?");

    fireEvent.click(approveBtn);
    expect(onApprovePR).toHaveBeenCalledOnce();
    expect(onApprovePR).toHaveBeenCalledWith(eligiblePR);
  });

  it("hides Approve button on tracked PR when pr.checkStatus is 'failure'", () => {
    const onApprovePR = vi.fn();
    const failingPR = makePullRequest({
      id: 920,
      number: 920,
      title: "Failing Tracked PR",
      userLogin: "otheruser",
      nodeId: "PR_kwDOtrack920",
      headSha: validSha,
      checkStatus: "failure",
      reviewDecision: "REVIEW_REQUIRED",
      viewerReviewRequested: true,
      enriched: true,
    });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 920, number: 920, type: "pullRequest", title: "Failing Tracked PR" }),
      ],
    });

    render(() => (
      <TrackedTab
        issues={[]}
        pullRequests={[failingPR]}
        userLogin="testuser"
        onApprovePR={onApprovePR}
      />
    ));

    expect(screen.queryByLabelText(/Approve #920/)).toBeNull();
  });

  it("renders interactive DraftBadge button on live self-authored draft PR rows and invokes onMarkPRReady(pr) on confirmation", () => {
    const onMarkPRReady = vi.fn();
    const ownDraftPR = makePullRequest({
      id: 930,
      number: 930,
      title: "My Tracked Draft PR",
      userLogin: "testuser",
      nodeId: "PR_kwDOtrack930",
      draft: true,
      enriched: true,
    });
    const otherDraftPR = makePullRequest({
      id: 931,
      number: 931,
      title: "Other Tracked Draft PR",
      userLogin: "otheruser",
      nodeId: "PR_kwDOtrack931",
      draft: true,
      enriched: true,
    });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 930, number: 930, type: "pullRequest", title: "My Tracked Draft PR" }),
        makeTrackedItem({ id: 931, number: 931, type: "pullRequest", title: "Other Tracked Draft PR" }),
      ],
    });

    const { unmount } = render(() => (
      <TrackedTab
        issues={[]}
        pullRequests={[ownDraftPR, otherDraftPR]}
        userLogin="testuser"
        onMarkPRReady={onMarkPRReady}
      />
    ));

    const badges = screen.getAllByTestId("draft-badge");
    expect(badges).toHaveLength(2);

    const ownBtn = screen.getByLabelText<HTMLButtonElement>("Mark #930 My Tracked Draft PR ready for review");
    expect(ownBtn.tagName.toLowerCase()).toBe("button");
    expect(ownBtn.textContent).toBe("Draft");

    const otherSpan = badges.find((el) => el !== ownBtn)!;
    expect(otherSpan.tagName.toLowerCase()).toBe("span");
    expect(otherSpan.textContent).toBe("Draft");

    fireEvent.click(ownBtn);
    expect(onMarkPRReady).not.toHaveBeenCalled();
    expect(ownBtn.textContent).toBe("Ready?");

    fireEvent.click(ownBtn);
    expect(onMarkPRReady).toHaveBeenCalledOnce();
    expect(onMarkPRReady).toHaveBeenCalledWith(ownDraftPR);
    unmount();

    // Compact density
    onMarkPRReady.mockClear();
    setConfig("viewDensity", "compact");
    render(() => (
      <TrackedTab
        issues={[]}
        pullRequests={[ownDraftPR, otherDraftPR]}
        userLogin="testuser"
        onMarkPRReady={onMarkPRReady}
      />
    ));

    const compactOwnBtn = screen.getByLabelText<HTMLButtonElement>("Mark #930 My Tracked Draft PR ready for review");
    expect(compactOwnBtn.textContent).toBe("D");
    fireEvent.click(compactOwnBtn);
    expect(compactOwnBtn.textContent).toBe("Ready?");
    fireEvent.click(compactOwnBtn);
    expect(onMarkPRReady).toHaveBeenCalledOnce();
    expect(onMarkPRReady).toHaveBeenCalledWith(ownDraftPR);
  });

  it("renders 'Pending action' and 'Pending condition' badges and StatusDot labels on tracked PR rows in comfortable and compact density", () => {
    const runningPR = makePullRequest({
      id: 940,
      number: 940,
      title: "Running Tracked PR",
      checkStatus: "running",
      enriched: true,
    });
    const waitingPR = makePullRequest({
      id: 941,
      number: 941,
      title: "Waiting Tracked PR",
      checkStatus: "waiting",
      enriched: true,
    });
    const pendingPR = makePullRequest({
      id: 942,
      number: 942,
      title: "Pending Tracked PR",
      checkStatus: "pending",
      enriched: true,
    });
    const unenrichedWaitingPR = makePullRequest({
      id: 943,
      number: 943,
      title: "Unenriched Waiting Tracked PR",
      checkStatus: "waiting",
      enriched: false,
    });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 940, number: 940, type: "pullRequest", title: "Running Tracked PR" }),
        makeTrackedItem({ id: 941, number: 941, type: "pullRequest", title: "Waiting Tracked PR" }),
        makeTrackedItem({ id: 942, number: 942, type: "pullRequest", title: "Pending Tracked PR" }),
        makeTrackedItem({ id: 943, number: 943, type: "pullRequest", title: "Unenriched Waiting Tracked PR" }),
      ],
    });

    const { unmount } = render(() => (
      <TrackedTab
        issues={[]}
        pullRequests={[runningPR, waitingPR, pendingPR, unenrichedWaitingPR]}
        userLogin="testuser"
      />
    ));

    expect(screen.getByLabelText("Checks in progress")).toBeTruthy();
    expect(screen.getByLabelText("Checks pending human action")).toBeTruthy();
    expect(screen.getByLabelText("Checks pending condition")).toBeTruthy();

    const waitingBadges = screen.getAllByText("Pending action");
    expect(waitingBadges).toHaveLength(1);
    expect(waitingBadges[0].className).toContain("badge-warning");

    const pendingBadges = screen.getAllByText("Pending condition");
    expect(pendingBadges).toHaveLength(1);
    expect(pendingBadges[0].className).toContain("badge-ghost");
    unmount();

    setConfig("viewDensity", "compact");
    render(() => (
      <TrackedTab
        issues={[]}
        pullRequests={[runningPR, waitingPR, pendingPR, unenrichedWaitingPR]}
        userLogin="testuser"
      />
    ));

    expect(screen.getAllByText("Pending action")).toHaveLength(1);
    expect(screen.getAllByText("Pending condition")).toHaveLength(1);
  });
});

describe("TrackedTab — itemRefs cleanup on untrack and unmount", () => {
  it("tracks 3 item refs when rendered, drops to 2 when one item is untracked, and clears to 0 on unmount", () => {
    const issue1 = makeIssue({ id: 1001, title: "Tracked 1" });
    const issue2 = makeIssue({ id: 1002, title: "Tracked 2" });
    const issue3 = makeIssue({ id: 1003, title: "Tracked 3" });

    updateViewState({
      trackedItems: [
        makeTrackedItem({ id: 1001, type: "issue", title: "Tracked 1" }),
        makeTrackedItem({ id: 1002, type: "issue", title: "Tracked 2" }),
        makeTrackedItem({ id: 1003, type: "issue", title: "Tracked 3" }),
      ],
    });

    const { unmount } = render(() => (
      <TrackedTab issues={[issue1, issue2, issue3]} pullRequests={[]} userLogin="testuser" />
    ));

    expect(_getItemRefsCount()).toBe(3);

    untrackItem(1002, "issue");
    expect(_getItemRefsCount()).toBe(2);

    unmount();
    expect(_getItemRefsCount()).toBe(0);
  });
});

describe("TrackedTab — merge queue badge", () => {
  it("follows the auto-merge badge in comfortable and compact density", () => {
    commitMergeQueueState({
      queues: [mapMergeQueue(healthyQueue)!],
      members: { [prDbId(103)]: mapMembership(rawMembership(103, 3)) },
      watchedPrIds: {},
      unreadableQueueIds: {},
      updatedAt: 1,
      loadFailed: false,
    });
    const pr = makePullRequest({ id: prDbId(103), number: 103, title: "Queued PR", autoMergeMethod: "SQUASH" });
    updateViewState({ trackedItems: [makeTrackedItem({ id: pr.id, number: 103, type: "pullRequest", title: "Queued PR" })] });
    const expectBadge = (text: string) => {
      const badge = screen.getByTestId("merge-queue-badge");
      expect(badge.textContent).toBe(text);
      const auto = screen.getByTestId("auto-merge-badge");
      expect(auto.parentElement?.nextElementSibling).toBe(badge.parentElement);
    };

    const { unmount } = render(() => <TrackedTab issues={[]} pullRequests={[pr]} userLogin="octocat" />);
    expectBadge("Queue 3 of 5");
    unmount();

    setConfig("viewDensity", "compact");
    render(() => <TrackedTab issues={[]} pullRequests={[pr]} userLogin="octocat" />);
    expectBadge("Q3");
    resetMergeQueueState();
    expect(screen.queryByTestId("merge-queue-badge")).toBeNull();
  });

  it("shows the badge before the pull request's details have loaded", () => {
    commitMergeQueueState({
      queues: [mapMergeQueue(healthyQueue)!],
      members: { [prDbId(103)]: mapMembership(rawMembership(103, 3)) },
      watchedPrIds: {},
      unreadableQueueIds: {},
      updatedAt: 1,
      loadFailed: false,
    });
    const pr = makePullRequest({ id: prDbId(103), number: 103, title: "Queued PR", enriched: false });
    updateViewState({ trackedItems: [makeTrackedItem({ id: pr.id, number: 103, type: "pullRequest", title: "Queued PR" })] });
    const { unmount } = render(() => <TrackedTab issues={[]} pullRequests={[pr]} userLogin="octocat" />);
    expect(screen.getByTestId("merge-queue-badge").textContent).toBe("Queue 3 of 5");
    unmount();

    setConfig("viewDensity", "compact");
    render(() => <TrackedTab issues={[]} pullRequests={[pr]} userLogin="octocat" />);
    expect(screen.getByTestId("merge-queue-badge").textContent).toBe("Q3");
    resetMergeQueueState();
  });
});
