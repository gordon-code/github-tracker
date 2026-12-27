import { untrack } from "solid-js";
import { DEFAULT_FIELDS, JiraApiError, JiraClient, JiraProxyClient, type IJiraClient } from "../services/jira-client";
import { adoptStoredJiraAuth, jiraAuth, ensureJiraTokenValid } from "../stores/auth";

// Callers match this message to stay silent: the request's connection is gone, not broken.
const CONNECTION_CHANGED_MESSAGE = "Jira auth cleared during token refresh";

const VALID_FIELD_ID = /^[a-zA-Z0-9_-]+$/;

export function mergeCustomFields(customFields: Array<{ id: string }>): string[] {
  const ids = customFields.map((f) => f.id).filter((id) => VALID_FIELD_ID.test(id));
  return [...DEFAULT_FIELDS, ...ids];
}

/**
 * Callers disconnect Jira on a 401. One that arrives after the connection was replaced, refreshed or
 * removed says nothing about the current token, so it is reported as a changed connection instead.
 */
function guardLate401(client: IJiraClient): IJiraClient {
  const guard = async <T>(request: () => Promise<T>): Promise<T> => {
    const tokenBefore = untrack(jiraAuth)?.accessToken;
    try {
      return await request();
    } catch (err) {
      if (err instanceof JiraApiError && err.status === 401) {
        adoptStoredJiraAuth();
        if (jiraAuth()?.accessToken !== tokenBefore) throw new Error(CONNECTION_CHANGED_MESSAGE, { cause: err });
      }
      throw err;
    }
  };
  return {
    getIssue: (key, fields) => guard(() => client.getIssue(key, fields)),
    searchJql: (jql, opts) => guard(() => client.searchJql(jql, opts)),
    bulkFetch: (keys, fields) => guard(() => client.bulkFetch(keys, fields)),
    getFields: () => guard(() => client.getFields()),
  };
}

export function createJiraClient(
  authMethod: "oauth" | "token" | undefined,
  onResealed?: (resealed: string) => void,
): IJiraClient | null {
  if (!authMethod) return null;
  const auth = jiraAuth();
  if (!auth) return null;
  if (authMethod === "token") {
    if (!auth.email) return null;
    // A re-sealed token replaces only the token it was made from, never a newer connection's.
    const applyResealed = onResealed && ((resealed: string) => {
      adoptStoredJiraAuth();
      if (jiraAuth()?.accessToken === auth.accessToken) onResealed(resealed);
    });
    return guardLate401(new JiraProxyClient(auth.cloudId, auth.email, auth.accessToken, applyResealed));
  }
  return guardLate401(new JiraClient(auth.cloudId, async () => {
    await ensureJiraTokenValid();
    const currentAuth = jiraAuth();
    // The connection may have been removed or replaced meanwhile. This client targets the site it was
    // built for, and another connection's token sent there would fail and disconnect that connection.
    // Only OAuth connections have a sealed refresh token, so the last check catches a change of mode.
    if (
      !currentAuth ||
      currentAuth.cloudId !== auth.cloudId ||
      Boolean(currentAuth.sealedRefreshToken) !== Boolean(auth.sealedRefreshToken)
    ) {
      throw new Error(CONNECTION_CHANGED_MESSAGE);
    }
    return currentAuth.accessToken;
  }));
}

export function jiraJqlForScope(scope: string): string {
  const builtinFields: Record<string, string> = {
    assigned: "assignee = currentUser()",
    reported: "reporter = currentUser()",
    watching: "watcher = currentUser()",
  };
  if (builtinFields[scope]) {
    return `${builtinFields[scope]} AND statusCategory != Done ORDER BY priority DESC`;
  }
  if (!VALID_FIELD_ID.test(scope)) {
    return `assignee = currentUser() AND statusCategory != Done ORDER BY priority DESC`;
  }
  return `${scope} in (currentUser()) AND statusCategory != Done ORDER BY priority DESC`;
}
