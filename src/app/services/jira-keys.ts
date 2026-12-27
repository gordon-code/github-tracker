import type { IJiraClient } from "./jira-client";
import { JiraApiError, JiraRateLimitError } from "./jira-client";
import { JIRA_SETTINGS_ACTION, type JiraIssue } from "../../shared/jira-types";
import { extractJiraKeys } from "../../shared/validation";
import { clearJiraAuth } from "../stores/auth";
import { pushNotification } from "../lib/errors";

// Plain Map — not a module-level SolidJS signal (avoids cross-test pollution)
let _jiraKeyCache = new Map<string, JiraIssue | null>();
const JIRA_KEY_CACHE_CAP = 500;
// Atlassian and the Worker proxy both reject a bulk fetch of more than 100 issues.
const BULK_FETCH_MAX_KEYS = 100;

export function clearJiraKeyCache(): void {
  _jiraKeyCache = new Map();
}

// Evict oldest entries to make room — call before writing `incoming` new entries.
function evictToFit(incoming: number): void {
  const excess = _jiraKeyCache.size + incoming - JIRA_KEY_CACHE_CAP;
  if (excess <= 0) return;
  const iter = _jiraKeyCache.keys();
  for (let i = 0; i < excess; i++) {
    const key = iter.next().value;
    if (key !== undefined) _jiraKeyCache.delete(key);
  }
}

type KeyEntry = [string, JiraIssue | null];

interface BatchResult {
  outcome: "done" | "rate-limited" | "auth-lost";
  /** Keys with an answer: the issue, or null when it is not found or inaccessible. */
  entries: KeyEntry[];
}

/** Rate-limited keys are left out of `entries`, so they stay uncached and a later lookup retries them. */
async function fetchBatch(batch: string[], client: IJiraClient): Promise<BatchResult> {
  try {
    const { issues, errors } = await client.bulkFetch(batch);
    const byKey = new Map(issues.map((i) => [i.key, i]));
    const errored = new Set((errors ?? []).flatMap((e) => e.issueIdsOrKeys));
    return {
      outcome: "done",
      entries: batch.map((key): KeyEntry => [key, errored.has(key) ? null : (byKey.get(key) ?? null)]),
    };
  } catch (err) {
    if (err instanceof JiraRateLimitError) return { outcome: "rate-limited", entries: [] };
    if (err instanceof JiraApiError) {
      if (err.status === 401) {
        clearJiraAuth();
        pushNotification("jira", "Jira session expired — please reconnect in Settings", "warning", false, JIRA_SETTINGS_ACTION);
        return { outcome: "auth-lost", entries: [] };
      }
      return { outcome: "done", entries: batch.map((key): KeyEntry => [key, null]) };
    }
    if (err instanceof Error && err.message === "Jira auth cleared during token refresh") {
      return { outcome: "auth-lost", entries: [] };
    }
    // Network error — fall back to concurrent individual getIssue calls
    // (CORS for POST to api.atlassian.com with OAuth Bearer is verified working)
    const settled = await Promise.allSettled(batch.map((k) => client.getIssue(k)));
    const entries: KeyEntry[] = [];
    let outcome: BatchResult["outcome"] = "done";
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") entries.push([batch[i], r.value]);
      else if (r.reason instanceof JiraRateLimitError) outcome = "rate-limited";
      else entries.push([batch[i], null]);
    });
    return { outcome, entries };
  }
}

export async function lookupKeys(
  keys: string[],
  client: IJiraClient
): Promise<Map<string, JiraIssue | null>> {
  const result = new Map<string, JiraIssue | null>();
  const uncached: string[] = [];
  for (const key of keys) {
    if (_jiraKeyCache.has(key)) result.set(key, _jiraKeyCache.get(key) ?? null);
    else uncached.push(key);
  }

  for (let i = 0; i < uncached.length; i += BULK_FETCH_MAX_KEYS) {
    // One batch at a time: a rate limit on one must stop the rest.
    // oxlint-disable-next-line eslint/no-await-in-loop
    const { outcome, entries } = await fetchBatch(uncached.slice(i, i + BULK_FETCH_MAX_KEYS), client);
    if (outcome === "auth-lost") return new Map<string, JiraIssue | null>();
    evictToFit(entries.length);
    for (const [key, issue] of entries) {
      _jiraKeyCache.set(key, issue);
      result.set(key, issue);
    }
    if (outcome === "rate-limited") break;
  }
  return result;
}

export async function detectAndLookupJiraKeys(
  items: Array<{ title: string; headRef?: string }>,
  client: IJiraClient
): Promise<Map<string, JiraIssue | null>> {
  const allKeys = new Set<string>();
  for (const item of items) {
    for (const k of extractJiraKeys(item.title)) allKeys.add(k);
    if (item.headRef) {
      for (const k of extractJiraKeys(item.headRef)) allKeys.add(k);
    }
  }
  return lookupKeys([...allKeys], client);
}
