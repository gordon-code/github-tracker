import { createSignal } from "solid-js";
import * as z from "zod/mini";
import { dismissNotificationBySource, pushNotification } from "../lib/errors";

// ── Types ─────────────────────────────────────────────────────────────────────

export type GitHubStatusSeverity = "none" | "minor" | "major" | "critical";

export interface GitHubStatusIncident {
  id: string;
  name: string;
  latestUpdateBody: string;
  affectedComponents: string[];
}

export interface GitHubStatusSummary {
  severity: GitHubStatusSeverity;
  apiSeverity: GitHubStatusSeverity;
  incidents: GitHubStatusIncident[];
  fetchedAt: Date;
}

// Minimal raw-API shapes actually consumed — not the full Statuspage schema.
// `impact`/`shortlink` are present on the live API but intentionally dropped:
// neither is consumed anywhere in this feature (no per-incident deep link, no
// in-app incident history). Types are derived from the Zod schemas below so
// validation and typing can never drift apart.
const RawComponentSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
});

const RawIncidentSchema = z.object({
  id: z.string(),
  name: z.string(),
  incident_updates: z.array(z.object({ body: z.string() })),
  components: z.array(RawComponentSchema),
});

const RawSummaryResponseSchema = z.object({
  components: z.array(RawComponentSchema),
  incidents: z.array(RawIncidentSchema),
});

type RawComponent = z.infer<typeof RawComponentSchema>;
type RawSummaryResponse = z.infer<typeof RawSummaryResponseSchema>;

// Exact component names as returned by the live API, verified 2026-08-07 via
// `curl https://www.githubstatus.com/api/v2/summary.json`. Component names are
// Statuspage-admin-configurable free text with no stability guarantee from
// GitHub/Atlassian — if GitHub renames a tracked component (e.g. "Actions" →
// "GitHub Actions"), TRACKED_COMPONENT_NAMES.has(c.name) silently stops matching
// it with no error, no test failure, and no user-visible signal beyond an
// incorrectly-green badge during a real outage. Guarded by
// tests/services/github-status.smoke.test.ts (live network, not part of `pnpm test`).
export const API_REQUESTS_COMPONENT_NAME = "API Requests";

export const TRACKED_COMPONENT_NAMES = new Set([
  "Actions",
  API_REQUESTS_COMPONENT_NAME,
  "Git Operations",
  "Issues",
  "Pull Requests",
]);

// Note: unlike poll.ts's resetPollState()/events.ts's resetEventsState(), this
// module deliberately does not hook into onAuthCleared. GitHub's own status is a
// global fact, not scoped to the authenticated user — it should persist across a
// logout/login (or a switch between users on the same browser) exactly as-is.

// ── Severity mapping and blending ────────────────────────────────────────────

const COMPONENT_STATUS_SEVERITY: Record<string, GitHubStatusSeverity> = {
  operational: "none",
  degraded_performance: "minor",
  partial_outage: "major",
  major_outage: "critical",
};
const SEVERITY_RANK: Record<GitHubStatusSeverity, number> = { none: 0, minor: 1, major: 2, critical: 3 };

// [ASSUMPTION: unrecognized component status strings default to "none" severity
// rather than throwing — treats unknown future Statuspage status values as
// non-blocking rather than failing the whole badge]
function blendSeverity(components: RawComponent[]): GitHubStatusSeverity {
  return components.reduce<GitHubStatusSeverity>((worst, c) => {
    const s = COMPONENT_STATUS_SEVERITY[c.status] ?? "none";
    return SEVERITY_RANK[s] > SEVERITY_RANK[worst] ? s : worst;
  }, "none");
}

// ── Notification state and transition tracking ───────────────────────────────

const NOTIFICATION_SOURCE = "github-status";
const NOTIFICATION_SOURCE_RESOLVED = "github-status-resolved";
let _previousIncidents = new Map<string, string>(); // id -> name, across cycles

// ── parseSummary / notifyTransitions ─────────────────────────────────────────

function severityToNotificationLevel(s: GitHubStatusSeverity): "warning" | "error" {
  return s === "critical" || s === "major" ? "error" : "warning";
}

// Incident update bodies are HTML per Statuspage's schema (confirmed live: contains
// literal `<br />` tags). Strip to plain text here so the badge component can render
// via plain JSX text interpolation (Security Flags item 2) without leaking literal
// tags in the UI.
function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .trim();
}

// Pure: parses the raw API response and blends severity. No side effects, not
// exported — matches this codebase's established convention of never exporting
// internal parse/transform functions purely for direct unit testing (see
// src/app/services/api.ts's processIssueNode/mapCheckStatus/buildRepoQualifiers).
// Tested indirectly via fetchGitHubStatus.
function parseSummary(raw: RawSummaryResponse): GitHubStatusSummary {
  const trackedComponents = raw.components.filter((c) => TRACKED_COMPONENT_NAMES.has(c.name));
  let severity = blendSeverity(trackedComponents);
  const apiSeverity = blendSeverity(raw.components.filter((c) => c.name === API_REQUESTS_COMPONENT_NAME));

  const relevantIncidents: GitHubStatusIncident[] = raw.incidents.flatMap((inc) => {
    const affected = inc.components.filter((c) => TRACKED_COMPONENT_NAMES.has(c.name));
    if (affected.length === 0) return [];
    return [{
      id: inc.id,
      name: inc.name,
      latestUpdateBody: stripHtml(inc.incident_updates[0]?.body ?? ""),
      affectedComponents: affected.map((c) => c.name),
    }];
  });

  // Statuspage commonly resets a component's status back to "operational" during
  // an incident's "Monitoring" phase while the incident itself stays open, which
  // would otherwise blend to "none" here even though a relevant incident is still
  // active. Floor severity at "minor" in that case so the badge/notification can
  // never claim "all systems operational" while an open incident is still being
  // surfaced (CR-001) — avoids a green badge whose own popover lists an incident.
  if (severity === "none" && relevantIncidents.length > 0) {
    severity = "minor";
  }

  return { severity, apiSeverity, incidents: relevantIncidents, fetchedAt: new Date() };
}

// Side-effecting: consumes a parsed summary and dispatches notification
// transitions. Mirrors the change-detector (detectNewItems()) / dispatcher
// (dispatchNotifications()) split already established in
// src/app/lib/notifications.ts.
//
// Both pushNotification calls pass retryable=false — an outage announcement is
// not a failed/retryable operation. Message text is just the incident name(s),
// not prefixed with "GitHub status: " — NotificationDrawer.tsx/ToastContainer.tsx
// already render `{source}: {message}`, so a message-level prefix would duplicate
// the "github-status" source label already shown.
//
// [ASSUMPTION: concurrent distinct incidents are blended into one "github-status"
// notification/badge state rather than tracked individually — matches the
// single-blended-badge UI decision, avoids a list of independent toasts for a
// rare edge case]
function notifyTransitions(summary: GitHubStatusSummary): void {
  const currentIncidents = new Map(summary.incidents.map((i) => [i.id, i.name]));

  if (summary.incidents.length > 0) {
    const names = summary.incidents.map((i) => i.name).join(", ");
    pushNotification(NOTIFICATION_SOURCE, names, severityToNotificationLevel(summary.severity), false);
  } else {
    dismissNotificationBySource(NOTIFICATION_SOURCE);
  }

  const resolvedNames = [..._previousIncidents.entries()]
    .filter(([id]) => !currentIncidents.has(id))
    .map(([, name]) => name);
  if (resolvedNames.length > 0) {
    pushNotification(NOTIFICATION_SOURCE_RESOLVED, resolvedNames.join(", "), "info", false);
  }

  _previousIncidents = currentIncidents;
}

// ── fetchGitHubStatus — CORS-simple network fetch, signal ───────────────────

const STATUS_API_URL = "https://www.githubstatus.com/api/v2/summary.json";

const [_githubStatus, _setGitHubStatus] = createSignal<GitHubStatusSummary | null>(null);
export function getGitHubStatus(): GitHubStatusSummary | null {
  return _githubStatus();
}

export function isGitHubApiOutage(): boolean {
  const apiSeverity = _githubStatus()?.apiSeverity;
  return apiSeverity === "major" || apiSeverity === "critical";
}

let _inFlightFetch: Promise<void> | null = null;
let _lastEtag: string | null = null;

// Consecutive-failure gate for the catch block below (CR-002) — see comment there.
const CONSECUTIVE_FAILURE_THRESHOLD = 3;
let _consecutiveFailures = 0;

export function fetchGitHubStatus(): Promise<void> {
  if (_inFlightFetch !== null) return _inFlightFetch; // single-flight coalescing — concurrent callers await the same probe
  let inFlight: Promise<void> | null = null;
  inFlight = (async () => {
    try {
      // Plain GET with no custom headers keeps this a CORS simple request (no
      // OPTIONS preflight). Atlassian Statuspage / CloudFront caches preflight
      // responses for 1h without `Vary: Access-Control-Request-Headers`, so
      // sending `If-None-Match` fails whenever another client primes the PoP's
      // preflight cache with a different header set. Instead, compare the
      // exposed `ETag` response header in memory to avoid redundant signal
      // updates on unchanged 200 responses.
      const res = await fetch(STATUS_API_URL, {
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status}`);
      }

      const etag = res.headers.get("ETag") || null;
      if (etag !== null && etag === _lastEtag && _githubStatus() !== null && _consecutiveFailures === 0) {
        void res.body?.cancel().catch(() => {});
        return;
      }

      const data: unknown = await res.json();

      // Validate the raw shape before parsing — catches API drift (e.g. a field
      // renamed/removed upstream) as a distinct, loud log message instead of an
      // unexplained TypeError deep inside parseSummary. Treated the same as any
      // other fetch failure (see recordFetchFailure()).
      const validated = RawSummaryResponseSchema.safeParse(data);
      if (!validated.success) {
        console.warn("[github-status] response schema drift — validation failed:", validated.error);
        recordFetchFailure();
        return;
      }

      const summary = parseSummary(validated.data);
      notifyTransitions(summary);
      _setGitHubStatus(summary);
      _lastEtag = etag;
      _consecutiveFailures = 0;
    } catch (err) {
      console.warn("[github-status] fetch failed:", err instanceof Error ? err.message : String(err));
      recordFetchFailure();
    } finally {
      if (_inFlightFetch === inFlight) _inFlightFetch = null;
    }
  })();
  _inFlightFetch = inFlight;
  return inFlight;
}

// Best-effort, ancillary external signal — deliberately no pushError, don't
// pollute the notification center with transient network blips or schema drift
// for a non-critical feature the user can't act on anyway. Still DO dismiss any
// active "github-status" incident notification once failures persist:
// notifyTransitions() owns this notification's entire lifecycle end-to-end, and
// poll.ts deliberately excludes github-status from poll-level reconciliation
// (POLL_MANAGED_SOURCES), so if this fetch keeps failing while an incident
// notification is showing, nothing else would ever clear it. A single blip
// doesn't mean the incident resolved, though — dismissing on every failure made
// the next successful poll re-push an unchanged incident as if newly announced
// (CR-002). Gate dismissal on CONSECUTIVE_FAILURE_THRESHOLD consecutive
// failures instead of any single one. Shared by both failure modes (network/
// parse errors in the catch block, and schema-validation failures above) so
// neither can bypass the gate.
function recordFetchFailure(): void {
  _consecutiveFailures++;
  if (_consecutiveFailures >= CONSECUTIVE_FAILURE_THRESHOLD) {
    _setGitHubStatus(null);
    dismissNotificationBySource(NOTIFICATION_SOURCE);
  }
}

// Test-only reset — mirrors resetPollState() (poll.ts), resetNotificationState()
// (lib/errors.ts), resetEventsState() (services/events.ts). Deliberately NOT
// wired to onAuthCleared (see note above: GitHub status is global, not
// user-scoped, and must survive logout/login).
export function resetGitHubStatusState(): void {
  _previousIncidents = new Map();
  _setGitHubStatus(null);
  _inFlightFetch = null;
  _lastEtag = null;
  _consecutiveFailures = 0;
}
