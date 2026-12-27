import type { IJiraClient } from "./jira-client";
import { JiraApiError, JiraRateLimitError } from "./jira-client";
import { JIRA_BULK_FETCH_MAX_KEYS, JIRA_SETTINGS_ACTION, type JiraIssue } from "../../shared/jira-types";
import { extractJiraKeys } from "../../shared/validation";
import { clearJiraAuth } from "../stores/auth";
import { pushNotification } from "../lib/errors";

// Plain Map — not a module-level SolidJS signal (avoids cross-test pollution)
let _jiraKeyCache = new Map<string, JiraIssue | null>();
const JIRA_KEY_CACHE_CAP = 500;
// Per-key fallback requests sent at once. Each can cost a proxy request, and the proxy allows 10 per 10 seconds.
const FALLBACK_GROUP_SIZE = 10;
// Bumped when the cache is cleared, so a lookup already running cannot write into the new cache.
let _cacheGeneration = 0;

export function clearJiraKeyCache(): void {
  _jiraKeyCache = new Map();
  _cacheGeneration++;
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
  outcome: "done" | "retry-later" | "auth-lost";
  /** Keys with an answer: the issue, or null when it is not found or inaccessible. */
  entries: KeyEntry[];
}

/** True when Jira refused the lookup itself, as opposed to a rate limit, outage or network error. */
function isFinalError(err: unknown): boolean {
  return err instanceof JiraApiError && err.status !== 401 && err.status < 500;
}

/** Looks keys up one by one in small groups, stopping once a group has a key without a final answer. */
async function fetchIndividually(batch: string[], client: IJiraClient): Promise<BatchResult> {
  const entries: KeyEntry[] = [];
  for (let i = 0; i < batch.length; i += FALLBACK_GROUP_SIZE) {
    const group = batch.slice(i, i + FALLBACK_GROUP_SIZE);
    // oxlint-disable-next-line eslint/no-await-in-loop
    const settled = await Promise.allSettled(group.map((k) => client.getIssue(k)));
    let unanswered = false;
    settled.forEach((r, j) => {
      if (r.status === "fulfilled") entries.push([group[j], r.value]);
      else if (isFinalError(r.reason)) entries.push([group[j], null]);
      else unanswered = true;
    });
    if (unanswered) return { outcome: "retry-later", entries };
  }
  return { outcome: "done", entries };
}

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
    if (err instanceof JiraRateLimitError) return { outcome: "retry-later", entries: [] };
    if (err instanceof JiraApiError) {
      if (err.status === 401) {
        clearJiraAuth();
        pushNotification("jira", "Jira session expired — please reconnect in Settings", "warning", false, JIRA_SETTINGS_ACTION);
        return { outcome: "auth-lost", entries: [] };
      }
      if (!isFinalError(err)) return { outcome: "retry-later", entries: [] };
      return { outcome: "done", entries: batch.map((key): KeyEntry => [key, null]) };
    }
    if (err instanceof Error && err.message === "Jira auth cleared during token refresh") {
      return { outcome: "auth-lost", entries: [] };
    }
    // Network error — the bulk POST may be blocked where single GETs are not
    return fetchIndividually(batch, client);
  }
}

/**
 * Resolves keys to issues, or null when an issue is not found or inaccessible. Keys that could not be
 * looked up yet (rate limit, outage or network error) are also null in the result but stay uncached, and
 * `onIncomplete` is called so the caller can look them up again later.
 */
export async function lookupKeys(
  keys: string[],
  client: IJiraClient,
  onIncomplete?: () => void
): Promise<Map<string, JiraIssue | null>> {
  const result = new Map<string, JiraIssue | null>();
  const uncached: string[] = [];
  for (const key of keys) {
    const cached = _jiraKeyCache.get(key);
    result.set(key, cached ?? null);
    if (cached === undefined) uncached.push(key);
  }

  const generation = _cacheGeneration;
  for (let i = 0; i < uncached.length; i += JIRA_BULK_FETCH_MAX_KEYS) {
    // One batch at a time: a rate limit on one must stop the rest.
    // oxlint-disable-next-line eslint/no-await-in-loop
    const { outcome, entries } = await fetchBatch(uncached.slice(i, i + JIRA_BULK_FETCH_MAX_KEYS), client);
    if (outcome === "auth-lost" || generation !== _cacheGeneration) return new Map<string, JiraIssue | null>();
    evictToFit(entries.length);
    for (const [key, issue] of entries) {
      _jiraKeyCache.set(key, issue);
      result.set(key, issue);
    }
    if (outcome === "retry-later") {
      onIncomplete?.();
      break;
    }
  }
  return result;
}

export async function detectAndLookupJiraKeys(
  items: Array<{ title: string; headRef?: string }>,
  client: IJiraClient,
  onIncomplete?: () => void
): Promise<Map<string, JiraIssue | null>> {
  const allKeys = new Set<string>();
  for (const item of items) {
    for (const k of extractJiraKeys(item.title)) allKeys.add(k);
    if (item.headRef) {
      for (const k of extractJiraKeys(item.headRef)) allKeys.add(k);
    }
  }
  return lookupKeys([...allKeys], client, onIncomplete);
}
