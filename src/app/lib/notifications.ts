import type { Config } from "../stores/config";
import type { DashboardData } from "../services/poll";
import type { Issue, PullRequest, WorkflowRun } from "../services/api";
import { isSafeGitHubUrl, openGitHubUrl } from "./url";

// ── Permission management ─────────────────────────────────────────────────────

export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (!("Notification" in window)) return "denied";
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  return Notification.requestPermission();
}

export function canNotify(config: Config): boolean {
  return (
    "Notification" in window &&
    Notification.permission === "granted" &&
    config.notifications.enabled
  );
}

// ── New item detection ────────────────────────────────────────────────────────

export const SEEN_ID_CAP = 20_000;

// In-memory sets of seen IDs — not persisted across page loads
const seenIssueIds = new Set<number>();
const seenPrIds = new Set<number>();
const seenRunIds = new Set<number>();

// True after the first fetch completes — prevents flood on initial load
let initialized = false;

// Optional module-level gate (e.g. leader election) controlling OS notification dispatch.
// Intentionally NOT cleared by _resetNotificationState() so auth/config resets do not drop it.
let notifierGate: (() => boolean) | null = null;

export function setNotifierGate(fn: (() => boolean) | null): void {
  notifierGate = fn;
}

export function markSeen(
  ids: {
    issueIds?: readonly number[];
    prIds?: readonly number[];
    runIds?: readonly number[];
  },
  options?: { markInitialized?: boolean },
): void {
  if (ids.issueIds) {
    for (const id of ids.issueIds) markIdSeen(seenIssueIds, id);
  }
  if (ids.prIds) {
    for (const id of ids.prIds) markIdSeen(seenPrIds, id);
  }
  if (ids.runIds) {
    for (const id of ids.runIds) markIdSeen(seenRunIds, id);
  }
  if (options?.markInitialized) {
    initialized = true;
  }
}

export function isNotificationsInitialized(): boolean {
  return initialized;
}

function markIdSeen(set: Set<number>, id: number): void {
  set.delete(id);
  set.add(id);
  if (set.size > SEEN_ID_CAP) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
}

function collectNewAndMarkSeen<T extends { id: number }>(set: Set<number>, items: T[]): T[] {
  for (const item of items) {
    if (set.has(item.id)) {
      markIdSeen(set, item.id);
    }
  }
  const newItems: T[] = [];
  for (const item of items) {
    if (!set.has(item.id)) {
      newItems.push(item);
      markIdSeen(set, item.id);
    }
  }
  return newItems;
}

export interface NewItems {
  issues: Issue[];
  pullRequests: PullRequest[];
  workflowRuns: WorkflowRun[];
}

export function detectNewItems(current: DashboardData): NewItems {
  if (!initialized) {
    // First fetch: populate seen sets without notifying
    for (const item of current.issues) markIdSeen(seenIssueIds, item.id);
    for (const item of current.pullRequests) markIdSeen(seenPrIds, item.id);
    for (const item of current.workflowRuns) markIdSeen(seenRunIds, item.id);
    initialized = true;
    console.debug(`[notifications] seeded: ${seenIssueIds.size} issues, ${seenPrIds.size} PRs, ${seenRunIds.size} runs`);
    return { issues: [], pullRequests: [], workflowRuns: [] };
  }

  const newIssues = collectNewAndMarkSeen(seenIssueIds, current.issues);
  const newPrs = collectNewAndMarkSeen(seenPrIds, current.pullRequests);
  const newRuns = collectNewAndMarkSeen(seenRunIds, current.workflowRuns);

  console.debug(`[notifications] detected: ${newIssues.length} new issues, ${newPrs.length} new PRs, ${newRuns.length} new runs (seen: ${seenIssueIds.size}/${seenPrIds.size}/${seenRunIds.size})`);
  return { issues: newIssues, pullRequests: newPrs, workflowRuns: newRuns };
}

// Exposed for testing only
export function _resetNotificationState(): void {
  seenIssueIds.clear();
  seenPrIds.clear();
  seenRunIds.clear();
  initialized = false;
}

export function _getSeenSizes(): { issues: number; pullRequests: number; workflowRuns: number } {
  return {
    issues: seenIssueIds.size,
    pullRequests: seenPrIds.size,
    workflowRuns: seenRunIds.size,
  };
}

// ── Text sanitization ─────────────────────────────────────────────────────────

const TITLE_MAX_LENGTH = 80;
const REPO_PREFIX_MAX_LENGTH = 40;
const BODY_MAX_LENGTH = 160;
const BATCH_BODY_SAMPLE_COUNT = 3;
const ZWJ = String.fromCodePoint(0x200d);

function isStrippedCodePoint(code: number): boolean {
  return (
    code <= 0x001f ||
    (code >= 0x007f && code <= 0x009f) ||
    code === 0x00ad ||
    code === 0x061c ||
    code === 0x200b ||
    code === 0x200c ||
    // Keep U+200D (ZWJ) so valid emoji sequences such as 👩‍💻 render intact;
    // standalone/leading/trailing/consecutive ZWJs are stripped below.
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x206f) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    code === 0xfeff
  );
}

/**
 * Normalizes untrusted notification text by collapsing whitespace-like controls,
 * stripping control/bidi/invisible formatting characters, soft hyphens, deprecated
 * format chars, lone surrogates, and standalone ZWJ (while keeping ZWJ inside emoji
 * sequences), and truncating to `max` Unicode code points with an ellipsis.
 */
export function sanitizeNotificationText(s: string, max: number): string {
  const limit = Number.isNaN(max) ? 0 : Math.floor(max);
  if (limit <= 0) return "";
  let cleaned = "";
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (
      code === 0x0009 ||
      code === 0x000a ||
      code === 0x000d ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      cleaned += " ";
    } else if (!isStrippedCodePoint(code)) {
      cleaned += ch;
    }
  }
  const collapsed = cleaned.replaceAll(/\s+/g, " ").trim();
  const rawCodePoints = Array.from(collapsed);
  const filtered: string[] = [];
  for (let i = 0; i < rawCodePoints.length; i++) {
    const ch = rawCodePoints[i];
    if (ch === ZWJ) {
      const prev = rawCodePoints[i - 1];
      const next = rawCodePoints[i + 1];
      if (!prev || !next || prev === ZWJ || next === ZWJ || /\s/.test(prev) || /\s/.test(next)) {
        continue;
      }
    }
    filtered.push(ch);
  }
  const normalized = filtered.join("").replaceAll(/\s+/g, " ").trim();
  const codePoints = Array.from(normalized);
  if (codePoints.length <= limit) return normalized;
  if (limit === 1) return "…";
  let end = limit - 1;
  while (end > 0 && codePoints[end - 1] === ZWJ) {
    end--;
  }
  return codePoints.slice(0, end).join("") + "…";
}

function formatItemTitle(repoFullName: string, text: string): string {
  const repo = sanitizeNotificationText(repoFullName, REPO_PREFIX_MAX_LENGTH);
  const prefix = `[${repo}] `;
  const remaining = Math.max(0, TITLE_MAX_LENGTH - Array.from(prefix).length);
  const itemText = sanitizeNotificationText(text, remaining);
  return itemText ? `${prefix}${itemText}` : prefix.trimEnd();
}

function formatBatchBody(titles: readonly string[]): string {
  const nonEmpty: string[] = [];
  for (const title of titles) {
    const sanitized = sanitizeNotificationText(title, BODY_MAX_LENGTH);
    if (sanitized.length > 0) {
      nonEmpty.push(sanitized);
      if (nonEmpty.length >= BATCH_BODY_SAMPLE_COUNT) break;
    }
  }
  if (nonEmpty.length === 0) return "";
  const perTitleMax = Math.floor(
    (BODY_MAX_LENGTH - (nonEmpty.length - 1) * 2 - 1) / nonEmpty.length
  );
  const capped = nonEmpty.map((t) => sanitizeNotificationText(t, perTitleMax));
  const joined = capped.join(", ");
  const withEllipsis = joined.endsWith("…") ? joined : `${joined}…`;
  return sanitizeNotificationText(withEllipsis, BODY_MAX_LENGTH);
}

// ── Notification dispatch ─────────────────────────────────────────────────────

const BATCH_THRESHOLD = 5;

function fireNotification(
  title: string,
  body: string,
  tag: string,
  url?: string
): void {
  try {
    const n = new Notification(
      sanitizeNotificationText(title, TITLE_MAX_LENGTH),
      {
        body: sanitizeNotificationText(body, BODY_MAX_LENGTH),
        tag,
        icon: "/assets/logo-192.png",
      }
    );
    n.onclick = (e: Event) => {
      e.preventDefault();
      window.focus();
      if (url && isSafeGitHubUrl(url)) {
        openGitHubUrl(url);
      }
      n.close();
    };
  } catch (err) {
    console.debug("[notifications] Notification constructor failed:", err);
  }
}

export function dispatchNotifications(newItems: NewItems, config: Config): void {
  if (notifierGate && !notifierGate()) {
    console.debug("[notifications] dispatch skipped — notifierGate=false");
    return;
  }
  if (!canNotify(config)) {
    console.debug("[notifications] dispatch skipped — canNotify=false", {
      notificationApi: "Notification" in window,
      permission: "Notification" in window ? Notification.permission : "N/A",
      enabled: config.notifications.enabled,
    });
    return;
  }
  console.debug("[notifications] dispatching", { issues: newItems.issues.length, prs: newItems.pullRequests.length, runs: newItems.workflowRuns.length });

  const { issues, pullRequests, workflowRuns } = newItems;
  const notifCfg = config.notifications;

  // Issues
  if (notifCfg.issues && issues.length > 0) {
    if (issues.length > BATCH_THRESHOLD) {
      fireNotification(
        sanitizeNotificationText(`${issues.length} new issues`, TITLE_MAX_LENGTH),
        formatBatchBody(issues.map((i) => i.title)),
        "issues-batch"
      );
    } else {
      for (const issue of issues) {
        fireNotification(
          formatItemTitle(issue.repoFullName, issue.title),
          sanitizeNotificationText(`New issue · ${issue.repoFullName}`, BODY_MAX_LENGTH),
          `issue-${issue.id}`,
          issue.htmlUrl
        );
      }
    }
  }

  // Pull Requests
  if (notifCfg.pullRequests && pullRequests.length > 0) {
    if (pullRequests.length > BATCH_THRESHOLD) {
      fireNotification(
        sanitizeNotificationText(`${pullRequests.length} new pull requests`, TITLE_MAX_LENGTH),
        formatBatchBody(pullRequests.map((p) => p.title)),
        "prs-batch"
      );
    } else {
      for (const pr of pullRequests) {
        fireNotification(
          formatItemTitle(pr.repoFullName, pr.title),
          sanitizeNotificationText(`New PR · ${pr.repoFullName}`, BODY_MAX_LENGTH),
          `pr-${pr.id}`,
          pr.htmlUrl
        );
      }
    }
  }

  // Workflow Runs
  if (notifCfg.workflowRuns && workflowRuns.length > 0) {
    if (workflowRuns.length > BATCH_THRESHOLD) {
      fireNotification(
        sanitizeNotificationText(`${workflowRuns.length} new workflow runs`, TITLE_MAX_LENGTH),
        formatBatchBody(workflowRuns.map((r) => r.name)),
        "runs-batch"
      );
    } else {
      for (const run of workflowRuns) {
        fireNotification(
          formatItemTitle(run.repoFullName, run.name),
          sanitizeNotificationText(`Workflow run (${run.status}) · ${run.repoFullName}`, BODY_MAX_LENGTH),
          `run-${run.id}`,
          run.htmlUrl
        );
      }
    }
  }
}
