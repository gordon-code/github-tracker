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

function cacheKeys(entries: Array<[string, JiraIssue | null]>): void {
  evictToFit(entries.length);
  for (const [key, issue] of entries) _jiraKeyCache.set(key, issue);
}

/**
 * Fetches one batch of keys into the cache. Returns "rate-limited" when Jira or the proxy asked us
 * to slow down; those keys stay uncached so a later lookup retries them.
 */
async function fetchBatch(batch: string[], client: IJiraClient): Promise<"done" | "rate-limited" | "auth-lost"> {
  try {
    const result = await client.bulkFetch(batch);
    const byKey = new Map(result.issues.map((i) => [i.key, i]));
    // Keys reported as errors or left out of the response are not found or inaccessible
    const errored = new Set((result.errors ?? []).flatMap((e) => e.issueIdsOrKeys));
    cacheKeys(batch.map((key) => [key, errored.has(key) ? null : (byKey.get(key) ?? null)]));
    return "done";
  } catch (err) {
    if (err instanceof JiraRateLimitError) return "rate-limited";
    if (err instanceof JiraApiError) {
      if (err.status === 401) {
        clearJiraAuth();
        pushNotification("jira", "Jira session expired — please reconnect in Settings", "warning", false, JIRA_SETTINGS_ACTION);
        return "auth-lost";
      }
      // Cache null for all keys in the failed batch — don't throw, return partial map
      cacheKeys(batch.map((key) => [key, null]));
      return "done";
    }
    if (err instanceof Error && err.message === "Jira auth cleared during token refresh") return "auth-lost";
    // Network error — fall back to concurrent individual getIssue calls
    // (CORS for POST to api.atlassian.com with OAuth Bearer is verified working)
    const settled = await Promise.allSettled(batch.map((k) => client.getIssue(k)));
    const entries: Array<[string, JiraIssue | null]> = [];
    let rateLimited = false;
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") entries.push([batch[i], r.value]);
      else if (r.reason instanceof JiraRateLimitError) rateLimited = true;
      else entries.push([batch[i], null]);
    });
    cacheKeys(entries);
    return rateLimited ? "rate-limited" : "done";
  }
}

export async function lookupKeys(
  keys: string[],
  client: IJiraClient
): Promise<Map<string, JiraIssue | null>> {
  if (keys.length === 0) return new Map<string, JiraIssue | null>();

  const uncached = keys.filter((k) => !_jiraKeyCache.has(k));

  for (let i = 0; i < uncached.length; i += BULK_FETCH_MAX_KEYS) {
    // One batch at a time: a rate limit on one must stop the rest.
    // oxlint-disable-next-line eslint/no-await-in-loop
    const outcome = await fetchBatch(uncached.slice(i, i + BULK_FETCH_MAX_KEYS), client);
    if (outcome === "auth-lost") return new Map<string, JiraIssue | null>();
    if (outcome === "rate-limited") break;
  }

  const result = new Map<string, JiraIssue | null>();
  for (const k of keys) {
    if (_jiraKeyCache.has(k)) result.set(k, _jiraKeyCache.get(k)!);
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
