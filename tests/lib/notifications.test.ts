import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  canNotify,
  detectNewItems,
  dispatchNotifications,
  isNotificationsInitialized,
  markSeen,
  sanitizeNotificationText,
  setNotifierGate,
  SEEN_ID_CAP,
  _resetNotificationState,
  _getSeenSizes,
  type NewItems,
} from "../../src/app/lib/notifications";
import { ConfigSchema, type Config } from "../../src/app/stores/config";
import type { DashboardData } from "../../src/app/services/poll";
import type { Issue, PullRequest, WorkflowRun } from "../../src/app/services/api";

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeConfig(overrides: Partial<Config["notifications"]> = {}): Config {
  return ConfigSchema.parse({
    notifications: { enabled: true, ...overrides },
  });
}

function makeIssue(id: number): Issue {
  return {
    id,
    number: id,
    title: `Issue ${id}`,
    state: "OPEN",
    htmlUrl: `https://github.com/owner/repo/issues/${id}`,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    userLogin: "user",
    userAvatarUrl: "https://github.com/images/error/octocat_happy.gif",
    labels: [],
    assigneeLogins: [],
    repoFullName: "owner/repo",
    comments: 0,
  };
}

function makePr(id: number): PullRequest {
  return {
    id,
    number: id,
    title: `PR ${id}`,
    state: "OPEN",
    draft: false,
    htmlUrl: `https://github.com/owner/repo/pull/${id}`,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    userLogin: "user",
    userAvatarUrl: "https://github.com/images/error/octocat_happy.gif",
    headSha: "abc123",
    headRef: "feat/branch",
    baseRef: "main",
    assigneeLogins: [],
    reviewerLogins: [],
    repoFullName: "owner/repo",
    checkStatus: null,
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    comments: 0,
    reviewThreads: 0,
    labels: [],
    reviewDecision: null,
    totalReviewCount: 0,
  };
}

function makeRun(id: number): WorkflowRun {
  return {
    id,
    name: `Workflow ${id}`,
    status: "completed",
    conclusion: "success",
    event: "push",
    workflowId: 1,
    headSha: "abc123",
    headBranch: "main",
    runNumber: id,
    htmlUrl: `https://github.com/owner/repo/actions/runs/${id}`,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    repoFullName: "owner/repo",
    isPrRun: false,
    runStartedAt: "2024-01-01T00:00:00Z",
    completedAt: "2024-01-01T00:05:00Z",
    runAttempt: 1,
    displayTitle: `Workflow ${id}`,
    actorLogin: "user",
  };
}

function makeData(
  issues: Issue[] = [],
  pullRequests: PullRequest[] = [],
  workflowRuns: WorkflowRun[] = []
): DashboardData {
  return { issues, pullRequests, workflowRuns, errors: [] };
}

// ── canNotify ─────────────────────────────────────────────────────────────────

describe("canNotify", () => {
  beforeEach(() => {
    Object.defineProperty(window, "Notification", {
      value: { permission: "granted" },
      writable: true,
      configurable: true,
    });
  });

  it("returns true when permission granted and enabled", () => {
    expect(canNotify(makeConfig())).toBe(true);
  });

  it("returns false when permission denied", () => {
    Object.defineProperty(window, "Notification", {
      value: { permission: "denied" },
      writable: true,
      configurable: true,
    });
    expect(canNotify(makeConfig())).toBe(false);
  });

  it("returns false when notifications disabled in config", () => {
    expect(canNotify(makeConfig({ enabled: false }))).toBe(false);
  });
});

// ── detectNewItems ────────────────────────────────────────────────────────────

describe("detectNewItems", () => {
  beforeEach(() => {
    _resetNotificationState();
  });

  it("returns no new items on first call (initialization pass)", () => {
    const result = detectNewItems(makeData([makeIssue(1)], [makePr(1)], [makeRun(1)]));
    expect(result.issues).toHaveLength(0);
    expect(result.pullRequests).toHaveLength(0);
    expect(result.workflowRuns).toHaveLength(0);
  });

  it("detects new items on second call", () => {
    // First call: initialize
    detectNewItems(makeData([makeIssue(1)]));
    // Second call: new item
    const result = detectNewItems(makeData([makeIssue(1), makeIssue(2)]));
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].id).toBe(2);
  });

  it("does not report same item twice", () => {
    detectNewItems(makeData([makeIssue(1)]));
    detectNewItems(makeData([makeIssue(1), makeIssue(2)]));
    const result = detectNewItems(makeData([makeIssue(1), makeIssue(2)]));
    expect(result.issues).toHaveLength(0);
  });

  it("detects new PRs independently from issues", () => {
    detectNewItems(makeData([], [makePr(10)]));
    const result = detectNewItems(makeData([], [makePr(10), makePr(11)]));
    expect(result.pullRequests).toHaveLength(1);
    expect(result.pullRequests[0].id).toBe(11);
  });

  it("detects new workflow runs", () => {
    detectNewItems(makeData([], [], [makeRun(100)]));
    const result = detectNewItems(makeData([], [], [makeRun(100), makeRun(101)]));
    expect(result.workflowRuns).toHaveLength(1);
    expect(result.workflowRuns[0].id).toBe(101);
  });

  it("handles all three types simultaneously", () => {
    detectNewItems(makeData([makeIssue(1)], [makePr(1)], [makeRun(1)]));
    const result = detectNewItems(
      makeData([makeIssue(1), makeIssue(2)], [makePr(1), makePr(2)], [makeRun(1), makeRun(2)])
    );
    expect(result.issues).toHaveLength(1);
    expect(result.pullRequests).toHaveLength(1);
    expect(result.workflowRuns).toHaveLength(1);
  });

  it("caps seen IDs at SEEN_ID_CAP and evicts the oldest entries in insertion order", () => {
    const initialIssues = Array.from({ length: SEEN_ID_CAP }, (_, i) => makeIssue(i + 1));
    detectNewItems(makeData(initialIssues));
    expect(_getSeenSizes().issues).toBe(SEEN_ID_CAP);

    // Add 10 new IDs past the cap -> oldest 1..10 should be evicted
    const tenMore = Array.from({ length: 10 }, (_, i) => makeIssue(SEEN_ID_CAP + i + 1));
    const addedResult = detectNewItems(makeData(tenMore));
    expect(addedResult.issues).toHaveLength(10);
    expect(_getSeenSizes().issues).toBe(SEEN_ID_CAP);

    // ID 11 should still be remembered (not reported as new), while ID 1 was evicted (reported as new)
    const probeResult = detectNewItems(makeData([makeIssue(1), makeIssue(11)]));
    expect(probeResult.issues.map((i) => i.id)).toEqual([1]);
  });

  it("refreshes an old ID's recency when re-seen so it is not evicted next", () => {
    const initialIssues = Array.from({ length: SEEN_ID_CAP }, (_, i) => makeIssue(i + 1));
    detectNewItems(makeData(initialIssues));

    // Re-see ID 1 so it moves to the most-recent position
    const reseeResult = detectNewItems(makeData([makeIssue(1)]));
    expect(reseeResult.issues).toHaveLength(0);

    // Push 1 new ID past the cap -> ID 2 (now oldest) should be evicted, while ID 1 remains
    detectNewItems(makeData([makeIssue(SEEN_ID_CAP + 1)]));
    expect(_getSeenSizes().issues).toBe(SEEN_ID_CAP);

    const probeResult = detectNewItems(makeData([makeIssue(1), makeIssue(2)]));
    expect(probeResult.issues.map((i) => i.id)).toEqual([2]);
  });

  it("refreshes existing IDs in pass 1 before inserting new IDs and evicting in pass 2 within a single poll batch", () => {
    const initialIssues = Array.from({ length: SEEN_ID_CAP }, (_, i) => makeIssue(i + 1));
    detectNewItems(makeData(initialIssues));

    // Single poll batch with a new item ahead of the oldest seen item (ID 1):
    // Pass 1 refreshes ID 1's recency before pass 2 inserts SEEN_ID_CAP + 1 and evicts ID 2.
    const batchResult = detectNewItems(makeData([makeIssue(SEEN_ID_CAP + 1), makeIssue(1)]));
    expect(batchResult.issues.map((i) => i.id)).toEqual([SEEN_ID_CAP + 1]);
    expect(_getSeenSizes().issues).toBe(SEEN_ID_CAP);

    const probeResult = detectNewItems(makeData([makeIssue(1), makeIssue(2)]));
    expect(probeResult.issues.map((i) => i.id)).toEqual([2]);
  });

  it("does not report an item as new when it disappears for several polls and reappears", () => {
    detectNewItems(makeData([makeIssue(1), makeIssue(2)]));

    // Issue 2 disappears across several polls
    expect(detectNewItems(makeData([makeIssue(1)])).issues).toHaveLength(0);
    expect(detectNewItems(makeData([makeIssue(1)])).issues).toHaveLength(0);
    expect(detectNewItems(makeData([])).issues).toHaveLength(0);

    // Issue 2 reappears -> still remembered, not reported as new
    const result = detectNewItems(makeData([makeIssue(1), makeIssue(2)]));
    expect(result.issues).toHaveLength(0);
  });

  it("does not re-notify existing workflow runs when enableActions is toggled off and back on", () => {
    const runs = [makeRun(101), makeRun(102)];
    detectNewItems(makeData([makeIssue(1)], [], runs));

    // Poll while enableActions is false (workflowRuns is empty)
    const offPoll = detectNewItems(makeData([makeIssue(1)], [], []));
    expect(offPoll.workflowRuns).toHaveLength(0);

    // Poll after enableActions is turned back on -> existing runs are not reported as new
    const onPoll = detectNewItems(makeData([makeIssue(1)], [], runs));
    expect(onPoll.workflowRuns).toHaveLength(0);
  });
});

// ── sanitizeNotificationText ──────────────────────────────────────────────────

describe("sanitizeNotificationText", () => {
  it("strips bidi override, mark, and isolate characters", () => {
    const input = [
      "a", String.fromCodePoint(0x061c),
      "b", String.fromCodePoint(0x200e),
      "c", String.fromCodePoint(0x200f),
      "d", String.fromCodePoint(0x202a),
      "e", String.fromCodePoint(0x202b),
      "f", String.fromCodePoint(0x202c),
      "g", String.fromCodePoint(0x202d),
      "h", String.fromCodePoint(0x202e),
      "i", String.fromCodePoint(0x2066),
      "j", String.fromCodePoint(0x2067),
      "k", String.fromCodePoint(0x2068),
      "l", String.fromCodePoint(0x2069),
      "m",
    ].join("");
    expect(sanitizeNotificationText(input, 80)).toBe("abcdefghijklm");
  });

  it("strips zero-width and invisible formatting characters while keeping ZWJ", () => {
    const zwj = String.fromCodePoint(0x200d);
    const input = [
      "dev",
      String.fromCodePoint(0x200b),
      String.fromCodePoint(0x200c),
      String.fromCodePoint(0x2060),
      String.fromCodePoint(0x2061),
      String.fromCodePoint(0x2062),
      String.fromCodePoint(0x2063),
      String.fromCodePoint(0x2064),
      String.fromCodePoint(0xfeff),
      ` 👩‍💻 ok`,
    ].join("");
    expect(sanitizeNotificationText(input, 80)).toBe("dev 👩‍💻 ok");
    expect(sanitizeNotificationText(input, 80)).toContain(zwj);
  });

  it("strips C0, DEL, and C1 control characters and collapses whitespace-like controls", () => {
    const input =
      "  hello" +
      String.fromCodePoint(0x0000, 0x0007, 0x001f) +
      "\t\n\r" +
      String.fromCodePoint(0x2028, 0x2029) +
      "world" +
      String.fromCodePoint(0x007f, 0x0080, 0x009f) +
      "!  ";
    expect(sanitizeNotificationText(input, 80)).toBe("hello world!");
  });

  it("truncates to exact Unicode code-point limit with ellipsis without splitting astral emoji", () => {
    expect(sanitizeNotificationText("abc", 0)).toBe("");
    expect(sanitizeNotificationText("abc", -5)).toBe("");
    expect(sanitizeNotificationText("a", 1)).toBe("a");
    expect(sanitizeNotificationText("ab", 1)).toBe("…");
    expect(sanitizeNotificationText("abcde", 5)).toBe("abcde");
    expect(sanitizeNotificationText("abcdef", 5)).toBe("abcd…");

    const emojiInput = "😀😁😂🤣";
    const truncated = sanitizeNotificationText(emojiInput, 3);
    expect(truncated).toBe("😀😁…");
    expect(Array.from(truncated)).toHaveLength(3);
  });

  it("normalizes non-integer and NaN/Infinity max limits", () => {
    expect(sanitizeNotificationText("abcdef", NaN)).toBe("");
    expect(sanitizeNotificationText("abcdef", 0.5)).toBe("");
    expect(sanitizeNotificationText("abcdef", 3.7)).toBe("ab…");
    expect(sanitizeNotificationText("abcdef", Infinity)).toBe("abcdef");
  });

  it("strips lone surrogates without fusing them across stripped characters", () => {
    expect(sanitizeNotificationText("a\ud83db\ude00c", 80)).toBe("abc");
    expect(sanitizeNotificationText("\ud83d" + String.fromCodePoint(0x200b) + "\ude00", 80)).toBe("");
    expect(sanitizeNotificationText("ok 😀 end", 80)).toBe("ok 😀 end");
  });

  it("trims trailing ZWJ before ellipsis on truncation boundary", () => {
    expect(sanitizeNotificationText("👩‍💻x", 3)).toBe("👩…");
  });

  it("SEC-005: strips soft hyphen, deprecated format controls (U+206A-U+206F), and standalone/leading/trailing/consecutive ZWJs while keeping valid emoji sequences", () => {
    const zwj = String.fromCodePoint(0x200d);
    const deprecated = String.fromCodePoint(0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f);
    const softHyphen = String.fromCodePoint(0x00ad);

    expect(sanitizeNotificationText(`soft${softHyphen}hyphen`, 80)).toBe("softhyphen");
    expect(sanitizeNotificationText(`pre${deprecated}post`, 80)).toBe("prepost");
    expect(sanitizeNotificationText(zwj, 80)).toBe("");
    expect(sanitizeNotificationText(`${zwj}${zwj}${zwj}`, 80)).toBe("");
    expect(sanitizeNotificationText(`${zwj}hello${zwj}`, 80)).toBe("hello");
    expect(sanitizeNotificationText(`a${zwj}${zwj}b`, 80)).toBe("ab");
    expect(sanitizeNotificationText(`a ${zwj} b`, 80)).toBe("a b");

    // Valid ZWJ emoji sequences remain intact
    expect(sanitizeNotificationText("👩‍💻", 80)).toBe("👩‍💻");
    expect(sanitizeNotificationText("👨‍👩‍👧‍👦", 80)).toBe("👨‍👩‍👧‍👦");
    expect(sanitizeNotificationText(`${zwj}👩‍💻 and 👨‍👩‍👧‍👦${zwj}`, 80)).toBe("👩‍💻 and 👨‍👩‍👧‍👦");
  });
});

// ── dispatchNotifications ─────────────────────────────────────────────────────

describe("dispatchNotifications", () => {
  let NotificationMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    NotificationMock = vi.fn();
    // Mock onclick assignment
    NotificationMock.prototype = { onclick: null };

    Object.defineProperty(window, "Notification", {
      value: Object.assign(NotificationMock, { permission: "granted" }),
      writable: true,
      configurable: true,
    });
  });

  function makeNewItems(overrides: Partial<NewItems> = {}): NewItems {
    return {
      issues: [],
      pullRequests: [],
      workflowRuns: [],
      ...overrides,
    };
  }

  it("does nothing when canNotify is false", () => {
    const config = makeConfig({ enabled: false });
    dispatchNotifications(makeNewItems({ issues: [makeIssue(1)] }), config);
    expect(NotificationMock).not.toHaveBeenCalled();
  });

  it("fires individual notification for a single new issue", () => {
    dispatchNotifications(makeNewItems({ issues: [makeIssue(1)] }), makeConfig());
    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][0]).toBe("[owner/repo] Issue 1");
    expect(NotificationMock.mock.calls[0][1].body).toBe("New issue · owner/repo");
  });

  it("fires batch notification when issues exceed threshold (>5)", () => {
    const issues = [1, 2, 3, 4, 5, 6].map(makeIssue);
    dispatchNotifications(makeNewItems({ issues }), makeConfig());
    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][0]).toBe("6 new issues");
    expect(NotificationMock.mock.calls[0][1].body).toBe("Issue 1, Issue 2, Issue 3…");
  });

  it("does not fire issue notifications when issues toggle is off", () => {
    dispatchNotifications(
      makeNewItems({ issues: [makeIssue(1)] }),
      makeConfig({ issues: false })
    );
    expect(NotificationMock).not.toHaveBeenCalled();
  });

  it("fires individual notification for a single new PR", () => {
    dispatchNotifications(makeNewItems({ pullRequests: [makePr(1)] }), makeConfig());
    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][0]).toBe("[owner/repo] PR 1");
    expect(NotificationMock.mock.calls[0][1].body).toBe("New PR · owner/repo");
  });

  it("fires batch notification when PRs exceed threshold (>5)", () => {
    const prs = [1, 2, 3, 4, 5, 6].map(makePr);
    dispatchNotifications(makeNewItems({ pullRequests: prs }), makeConfig());
    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][0]).toBe("6 new pull requests");
    expect(NotificationMock.mock.calls[0][1].body).toBe("PR 1, PR 2, PR 3…");
  });

  it("fires individual notification for a single new workflow run", () => {
    dispatchNotifications(makeNewItems({ workflowRuns: [makeRun(1)] }), makeConfig());
    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][0]).toBe("[owner/repo] Workflow 1");
    expect(NotificationMock.mock.calls[0][1].body).toBe("Workflow run (completed) · owner/repo");
  });

  it("fires batch notification when runs exceed threshold (>5)", () => {
    const runs = [1, 2, 3, 4, 5, 6].map(makeRun);
    dispatchNotifications(makeNewItems({ workflowRuns: runs }), makeConfig());
    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][0]).toBe("6 new workflow runs");
    expect(NotificationMock.mock.calls[0][1].body).toBe("Workflow 1, Workflow 2, Workflow 3…");
  });

  it("caps long repo prefix at 40 code points and total title at 80 code points", () => {
    const longRepo = "o".repeat(50) + "/" + "r".repeat(49);
    expect(longRepo).toHaveLength(100);
    const issue = {
      ...makeIssue(1),
      repoFullName: longRepo,
      title: "T".repeat(120),
    };

    dispatchNotifications(makeNewItems({ issues: [issue] }), makeConfig());

    expect(NotificationMock).toHaveBeenCalledTimes(1);
    const title = NotificationMock.mock.calls[0][0] as string;
    const body = NotificationMock.mock.calls[0][1].body as string;
    const match = /^\[([^\]]+)\] (.*)$/.exec(title);
    expect(match).not.toBeNull();
    expect(Array.from(match![1])).toHaveLength(40);
    expect(match![1].endsWith("…")).toBe(true);
    expect(Array.from(title)).toHaveLength(80);
    expect(title.endsWith("…")).toBe(true);
    expect(body).toBe(`New issue · ${longRepo}`);
  });

  it("trims trailing space from single-item title when sanitized item text is empty", () => {
    const issue = {
      ...makeIssue(1),
      title: String.fromCodePoint(0x202e, 0x200b, 0x0000) + "\n\t",
    };

    dispatchNotifications(makeNewItems({ issues: [issue] }), makeConfig());

    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][0]).toBe("[owner/repo]");
  });

  it("sanitizes each hostile batch title and caps each so all three are represented without ellipsis artifacts", () => {
    const hostileTitles = [
      `one${String.fromCodePoint(0x202e, 0x0007)}\n${"a".repeat(170)}`,
      `two${String.fromCodePoint(0x2066, 0x200b, 0x2028)}${"b".repeat(170)}`,
      `three${String.fromCodePoint(0xfeff, 0x009f)}\r${"c".repeat(170)}`,
      "four",
      "five",
      "six",
    ];
    const issues = hostileTitles.map((title, idx) => {
      const issue = makeIssue(idx + 1);
      issue.title = title;
      return issue;
    });

    dispatchNotifications(makeNewItems({ issues }), makeConfig());

    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][0]).toBe("6 new issues");
    const body = NotificationMock.mock.calls[0][1].body as string;
    const forbidden = [
      String.fromCodePoint(0x0007),
      String.fromCodePoint(0x009f),
      String.fromCodePoint(0x200b),
      String.fromCodePoint(0x2028),
      String.fromCodePoint(0x202e),
      String.fromCodePoint(0x2066),
      String.fromCodePoint(0xfeff),
    ];
    for (const ch of forbidden) {
      expect(body).not.toContain(ch);
    }
    expect(Array.from(body).length).toBeLessThanOrEqual(160);
    expect(body).toContain("one ");
    expect(body).toContain(", two ");
    expect(body).toContain(", three ");
    expect(body).not.toContain("……");
    expect(body).not.toContain(",…");
    expect(body.endsWith("…")).toBe(true);
  });

  it("skips leading empty sanitized titles so later valid items fill the batch body slots", () => {
    const empty = String.fromCodePoint(0x202e, 0x200b, 0x0000);
    const titles = [empty, empty, empty, "alpha", "beta", "gamma", "delta"];
    const issues = titles.map((title, idx) => {
      const issue = makeIssue(idx + 1);
      issue.title = title;
      return issue;
    });

    dispatchNotifications(makeNewItems({ issues }), makeConfig());

    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][1].body).toBe("alpha, beta, gamma…");
  });

  it("SEC-005: skips ZWJ-only titles so they do not consume batch body slots", () => {
    const zwj = String.fromCodePoint(0x200d);
    const titles = [zwj, `${zwj}${zwj}`, ` ${zwj} `, "first", "second", "third", "fourth"];
    const issues = titles.map((title, idx) => {
      const issue = makeIssue(idx + 1);
      issue.title = title;
      return issue;
    });

    dispatchNotifications(makeNewItems({ issues }), makeConfig());

    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][1].body).toBe("first, second, third…");
  });

  it("returns empty batch body when all sampled titles sanitize to empty", () => {
    const issues = [1, 2, 3, 4, 5, 6].map((id) => {
      const issue = makeIssue(id);
      issue.title = String.fromCodePoint(0x202e, 0x200b, 0x0000);
      return issue;
    });

    dispatchNotifications(makeNewItems({ issues }), makeConfig());

    expect(NotificationMock).toHaveBeenCalledTimes(1);
    expect(NotificationMock.mock.calls[0][1].body).toBe("");
  });

  it("does not fire run notifications when workflowRuns toggle is off", () => {
    dispatchNotifications(
      makeNewItems({ workflowRuns: [makeRun(1)] }),
      makeConfig({ workflowRuns: false })
    );
    expect(NotificationMock).not.toHaveBeenCalled();
  });

  it("onclick handler prevents default, focuses window, opens safe github.com URL, and closes notification", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => undefined);
    const closeSpy = vi.fn();

    let capturedOnClick: ((e: Event) => void) | undefined;
    NotificationMock.mockImplementation(function (this: { onclick: unknown; close: () => void }) {
      this.close = closeSpy;
      Object.defineProperty(this, "onclick", {
        get: () => capturedOnClick,
        set: (fn: (e: Event) => void) => { capturedOnClick = fn; },
        configurable: true,
      });
    });

    dispatchNotifications(makeNewItems({ issues: [makeIssue(1)] }), makeConfig());

    expect(capturedOnClick).toBeDefined();
    const event = { preventDefault: vi.fn() } as unknown as Event;
    capturedOnClick!(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(
      "https://github.com/owner/repo/issues/1",
      "_blank",
      "noopener,noreferrer"
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);

    openSpy.mockRestore();
    focusSpy.mockRestore();
  });

  it.each(["javascript:alert(1)", "https://evil.example/foo"])(
    "onclick handler focuses and closes without opening unsafe URL %s",
    (unsafeUrl) => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => undefined);
      const closeSpy = vi.fn();

      let capturedOnClick: ((e: Event) => void) | undefined;
      NotificationMock.mockImplementation(function (this: { onclick: unknown; close: () => void }) {
        this.close = closeSpy;
        Object.defineProperty(this, "onclick", {
          get: () => capturedOnClick,
          set: (fn: (e: Event) => void) => { capturedOnClick = fn; },
          configurable: true,
        });
      });

      const issue = { ...makeIssue(1), htmlUrl: unsafeUrl };
      dispatchNotifications(makeNewItems({ issues: [issue] }), makeConfig());

      expect(capturedOnClick).toBeDefined();
      const event = { preventDefault: vi.fn() } as unknown as Event;
      capturedOnClick!(event);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).not.toHaveBeenCalled();
      expect(closeSpy).toHaveBeenCalledTimes(1);

      openSpy.mockRestore();
      focusSpy.mockRestore();
    }
  );

  it("sets onclick handler on batch notifications to focus and close without opening a URL", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => undefined);
    const closeSpy = vi.fn();

    let capturedOnClick: ((e: Event) => void) | undefined;
    NotificationMock.mockImplementation(function (this: { onclick: unknown; close: () => void }) {
      this.close = closeSpy;
      Object.defineProperty(this, "onclick", {
        get: () => capturedOnClick,
        set: (fn: (e: Event) => void) => { capturedOnClick = fn; },
        configurable: true,
      });
    });

    const issues = [1, 2, 3, 4, 5, 6].map(makeIssue);
    dispatchNotifications(makeNewItems({ issues }), makeConfig());

    expect(capturedOnClick).toBeDefined();
    const event = { preventDefault: vi.fn() } as unknown as Event;
    capturedOnClick!(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    openSpy.mockRestore();
    focusSpy.mockRestore();
  });

  it("does not throw when Notification constructor throws TypeError: Illegal constructor", () => {
    NotificationMock.mockImplementation(() => {
      throw new TypeError(
        "Failed to construct 'Notification': Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead."
      );
    });

    expect(() =>
      dispatchNotifications(makeNewItems({ issues: [makeIssue(1)] }), makeConfig())
    ).not.toThrow();
    expect(NotificationMock).toHaveBeenCalledTimes(1);
  });

  it("continues dispatching subsequent notifications when the first Notification constructor call throws", () => {
    NotificationMock.mockImplementationOnce(() => {
      throw new TypeError(
        "Failed to construct 'Notification': Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead."
      );
    });

    expect(() =>
      dispatchNotifications(
        makeNewItems({ issues: [makeIssue(1)], pullRequests: [makePr(2)] }),
        makeConfig()
      )
    ).not.toThrow();
    expect(NotificationMock).toHaveBeenCalledTimes(2);
    expect(NotificationMock.mock.calls[0][0]).toContain("Issue 1");
    expect(NotificationMock.mock.calls[1][0]).toContain("PR 2");
  });
});

// ── setNotifierGate & markSeen ────────────────────────────────────────────────

describe("setNotifierGate and markSeen", () => {
  let NotificationMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    _resetNotificationState();
    setNotifierGate(null);
    NotificationMock = vi.fn();
    NotificationMock.prototype = { onclick: null };
    Object.defineProperty(window, "Notification", {
      value: Object.assign(NotificationMock, { permission: "granted" }),
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    setNotifierGate(null);
  });

  it("suppresses dispatchNotifications when gate returns false and allows when true or null", () => {
    const newItems: NewItems = { issues: [makeIssue(1)], pullRequests: [], workflowRuns: [] };

    setNotifierGate(() => false);
    dispatchNotifications(newItems, makeConfig());
    expect(NotificationMock).not.toHaveBeenCalled();

    setNotifierGate(() => true);
    dispatchNotifications(newItems, makeConfig());
    expect(NotificationMock).toHaveBeenCalledTimes(1);

    setNotifierGate(null);
    dispatchNotifications(newItems, makeConfig());
    expect(NotificationMock).toHaveBeenCalledTimes(2);
  });

  it("keeps recording seen IDs in detectNewItems when notifier gate is false and preserves gate across _resetNotificationState", () => {
    setNotifierGate(() => false);
    detectNewItems(makeData([makeIssue(1)]));
    const detected = detectNewItems(makeData([makeIssue(1), makeIssue(2)]));
    expect(detected.issues.map((i) => i.id)).toEqual([2]);

    dispatchNotifications(detected, makeConfig());
    expect(NotificationMock).not.toHaveBeenCalled();

    // Subsequent poll does not re-report issue 2
    expect(detectNewItems(makeData([makeIssue(1), makeIssue(2)])).issues).toHaveLength(0);

    // _resetNotificationState must not clear notifierGate
    _resetNotificationState();
    dispatchNotifications(detected, makeConfig());
    expect(NotificationMock).not.toHaveBeenCalled();
  });

  it("marks IDs seen without flipping initialized and refreshes LRU recency", () => {
    // Calling markSeen before the first detectNewItems does not flip initialized to true
    markSeen({ issueIds: [1], prIds: [10], runIds: [100] });
    const first = detectNewItems(makeData([makeIssue(2)], [makePr(20)], [makeRun(200)]));
    expect(first.issues).toHaveLength(0);
    expect(first.pullRequests).toHaveLength(0);
    expect(first.workflowRuns).toHaveLength(0);

    // After initialization, IDs added via markSeen are skipped as already seen
    markSeen({ issueIds: [3], prIds: [30], runIds: [300] });
    const second = detectNewItems(
      makeData([makeIssue(3), makeIssue(4)], [makePr(30), makePr(40)], [makeRun(300), makeRun(400)]),
    );
    expect(second.issues.map((i) => i.id)).toEqual([4]);
    expect(second.pullRequests.map((p) => p.id)).toEqual([40]);
    expect(second.workflowRuns.map((r) => r.id)).toEqual([400]);

    // LRU recency refresh: fill to SEEN_ID_CAP, refresh oldest via markSeen, add one more
    _resetNotificationState();
    const initial = Array.from({ length: SEEN_ID_CAP }, (_, i) => makeIssue(i + 1));
    detectNewItems(makeData(initial));
    markSeen({ issueIds: [1] });
    detectNewItems(makeData([makeIssue(SEEN_ID_CAP + 1)]));

    const probe = detectNewItems(makeData([makeIssue(1), makeIssue(2)]));
    expect(probe.issues.map((i) => i.id)).toEqual([2]);
  });

  it("STRUCT-I02: markSeen with { markInitialized: true } flips isNotificationsInitialized() so subsequent detectNewItems notifies genuinely new items", () => {
    expect(isNotificationsInitialized()).toBe(false);

    // Without markInitialized, initialized stays false
    markSeen({ issueIds: [1] });
    expect(isNotificationsInitialized()).toBe(false);

    // With markInitialized: true, initialized becomes true
    markSeen({ issueIds: [1, 2], prIds: [10], runIds: [100] }, { markInitialized: true });
    expect(isNotificationsInitialized()).toBe(true);

    // Subsequent detectNewItems notifies genuinely new items while skipping marked IDs
    const detected = detectNewItems(
      makeData(
        [makeIssue(1), makeIssue(2), makeIssue(3)],
        [makePr(10), makePr(11)],
        [makeRun(100), makeRun(101)],
      ),
    );
    expect(detected.issues.map((i) => i.id)).toEqual([3]);
    expect(detected.pullRequests.map((p) => p.id)).toEqual([11]);
    expect(detected.workflowRuns.map((r) => r.id)).toEqual([101]);
  });
});
