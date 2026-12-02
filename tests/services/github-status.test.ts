import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createEffect, createRoot } from "solid-js";

const mockPushNotification = vi.fn();
const mockDismissNotificationBySource = vi.fn();
vi.mock("../../src/app/lib/errors", () => ({
  pushNotification: (...args: unknown[]) => mockPushNotification(...args),
  dismissNotificationBySource: (source: string) => mockDismissNotificationBySource(source),
}));

import {
  fetchGitHubStatus,
  getGitHubStatus,
  isGitHubApiOutage,
  resetGitHubStatusState,
  TRACKED_COMPONENT_NAMES,
} from "../../src/app/services/github-status";

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeComponent(name: string, status = "operational") {
  return { id: `id-${name.replace(/\s+/g, "-").toLowerCase()}`, name, status };
}

function makeIncident(overrides: {
  id: string;
  name: string;
  body: string;
  componentNames: string[];
  componentStatus?: string;
}) {
  return {
    id: overrides.id,
    name: overrides.name,
    incident_updates: [{ body: overrides.body }],
    components: overrides.componentNames.map((n) => makeComponent(n, overrides.componentStatus ?? "major_outage")),
  };
}

function makeSummary(overrides?: { components?: unknown[]; incidents?: unknown[] }) {
  return {
    page: { id: "test-page", name: "GitHub", url: "https://www.githubstatus.com" },
    status: { indicator: "none", description: "All Systems Operational" },
    components: overrides?.components ?? [...TRACKED_COMPONENT_NAMES].map((n) => makeComponent(n)),
    incidents: overrides?.incidents ?? [],
  };
}

function jsonResponse(body: unknown, init?: { status?: number; etag?: string }) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init?.etag) headers["ETag"] = init.etag;
  return new Response(JSON.stringify(body), { status: init?.status ?? 200, headers });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("fetchGitHubStatus", () => {
  beforeEach(() => {
    resetGitHubStatusState();
    mockPushNotification.mockClear();
    mockDismissNotificationBySource.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("parses a successful 200 response into a GitHubStatusSummary", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary())));

    await fetchGitHubStatus();

    const result = getGitHubStatus();
    expect(result).not.toBeNull();
    expect(result!.severity).toBe("none");
    expect(result!.incidents).toEqual([]);
    expect(result!.fetchedAt).toBeInstanceOf(Date);
  });

  it("blends to critical severity when Actions has a major_outage and other tracked components are operational, and notifies", async () => {
    const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
      makeComponent(n, n === "Actions" ? "major_outage" : "operational")
    );
    const incidents = [makeIncident({ id: "inc-1", name: "Actions Outage", body: "Investigating", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents }))));

    await fetchGitHubStatus();

    const result = getGitHubStatus();
    expect(result!.severity).toBe("critical");
    expect(result!.incidents).toHaveLength(1);
    expect(mockPushNotification).toHaveBeenCalledWith("github-status", "Actions Outage", "error", false);
  });

  it("returns severity none with no incidents when all tracked components are operational", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary())));

    await fetchGitHubStatus();

    const result = getGitHubStatus();
    expect(result!.severity).toBe("none");
    expect(result!.incidents).toEqual([]);
  });

  it("excludes an incident whose only affected component is untracked (Copilot)", async () => {
    const incidents = [makeIncident({ id: "inc-copilot", name: "Copilot Degraded", body: "Investigating", componentNames: ["Copilot"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));

    await fetchGitHubStatus();

    const result = getGitHubStatus();
    expect(result!.incidents).toEqual([]);
    expect(result!.severity).toBe("none");
    expect(mockPushNotification).not.toHaveBeenCalledWith("github-status", expect.anything(), expect.anything(), expect.anything());
  });

  it("severity isolation: an untracked component's major_outage does not blend into severity", async () => {
    const components = [
      ...[...TRACKED_COMPONENT_NAMES].map((n) => makeComponent(n, "operational")),
      makeComponent("Pages", "major_outage"),
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents: [] }))));

    await fetchGitHubStatus();

    const result = getGitHubStatus();
    expect(result!.severity).toBe("none");
    expect(result!.incidents).toEqual([]);
  });

  it("treats an unrecognized component status as none severity without throwing", async () => {
    const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
      makeComponent(n, n === "Actions" ? "under_maintenance" : "operational")
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components }))));

    await expect(fetchGitHubStatus()).resolves.toBeUndefined();

    const result = getGitHubStatus();
    expect(result!.severity).toBe("none");
  });

  it("floors severity at minor when an incident is still open but its tracked components blend to operational (CR-001)", async () => {
    // Statuspage's "Monitoring" phase: component status resets to operational
    // while the incident itself remains open and still affects a tracked
    // component — severity must not fall back to "none" in that window.
    const incidents = [makeIncident({
      id: "monitoring-1",
      name: "Actions Degradation",
      body: "We are continuing to monitor.",
      componentNames: ["Actions"],
      componentStatus: "operational",
    })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));

    await fetchGitHubStatus();

    const result = getGitHubStatus();
    expect(result!.severity).toBe("minor");
    expect(result!.incidents).toHaveLength(1);
  });

  it("dismisses the github-status notification and pushes a resolved notification when an incident clears", async () => {
    const incidents = [makeIncident({ id: "abc", name: "Actions Outage", body: "Investigating", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));
    await fetchGitHubStatus();

    mockPushNotification.mockClear();
    mockDismissNotificationBySource.mockClear();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents: [] }))));
    await fetchGitHubStatus();

    expect(mockDismissNotificationBySource).toHaveBeenCalledWith("github-status");
    expect(mockPushNotification).toHaveBeenCalledWith("github-status-resolved", "Actions Outage", "info", false);
  });

  it("two consecutive resolutions with different incident names each produce a distinct notification", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({
      incidents: [makeIncident({ id: "a", name: "Incident A", body: "x", componentNames: ["Actions"] })],
    }))));
    await fetchGitHubStatus();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({
      incidents: [makeIncident({ id: "b", name: "Incident B", body: "y", componentNames: ["Issues"] })],
    }))));
    mockPushNotification.mockClear();
    await fetchGitHubStatus();
    expect(mockPushNotification).toHaveBeenCalledWith("github-status-resolved", "Incident A", "info", false);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents: [] }))));
    mockPushNotification.mockClear();
    await fetchGitHubStatus();
    expect(mockPushNotification).toHaveBeenCalledWith("github-status-resolved", "Incident B", "info", false);
  });

  it("strips HTML tags from the latest update body", async () => {
    const incidents = [makeIncident({
      id: "abc",
      name: "Actions Outage",
      body: "Update - We are continuing to investigate.<br /><br />",
      componentNames: ["Actions"],
    })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));

    await fetchGitHubStatus();

    const result = getGitHubStatus();
    expect(result!.incidents[0].latestUpdateBody).not.toContain("<br");
  });

  it("empty incident_updates array yields an empty latestUpdateBody without throwing", async () => {
    const incident = {
      ...makeIncident({ id: "empty-1", name: "No Updates Yet", body: "unused", componentNames: ["Actions"] }),
      incident_updates: [] as { body: string }[],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents: [incident] }))));

    await expect(fetchGitHubStatus()).resolves.toBeUndefined();

    const result = getGitHubStatus();
    expect(result!.incidents).toHaveLength(1);
    expect(result!.incidents[0].latestUpdateBody).toBe("");
  });

  it("pins the raw, unescaped incident name through to pushNotification (toast/drawer escaping boundary)", async () => {
    const xssName = "<img src=x onerror=alert(1)>";
    const incidents = [makeIncident({ id: "xss-1", name: xssName, body: "Investigating", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));

    await fetchGitHubStatus();

    expect(mockPushNotification).toHaveBeenCalledWith("github-status", xssName, expect.any(String), false);
  });

  it("sends credentials: omit and cache: no-store with no custom headers (CORS simple request) even across repeated polls", async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse(makeSummary(), { etag: 'W/"etag-1"' }))
      .mockResolvedValueOnce(jsonResponse(makeSummary(), { etag: 'W/"etag-1"' }));
    vi.stubGlobal("fetch", mockFetch);

    await fetchGitHubStatus();
    await fetchGitHubStatus();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const call of mockFetch.mock.calls) {
      expect(call[0]).toBe("https://www.githubstatus.com/api/v2/summary.json");
      const options = call[1] as RequestInit;
      expect(options).toEqual(expect.objectContaining({ credentials: "omit", cache: "no-store" }));
      expect(options.headers).toBeUndefined();
    }
  });

  it("includes an AbortSignal (from AbortSignal.timeout) on the outgoing fetch call", async () => {
    const mockFetch = vi.fn().mockResolvedValue(jsonResponse(makeSummary()));
    vi.stubGlobal("fetch", mockFetch);

    await fetchGitHubStatus();

    const options = mockFetch.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("coalesces concurrent calls into a single in-flight fetch whose returned promise resolves after state updates", async () => {
    let resolveFetch!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const mockFetch = vi.fn().mockReturnValue(pending);
    vi.stubGlobal("fetch", mockFetch);

    const first = fetchGitHubStatus();
    const second = fetchGitHubStatus();

    expect(first).toBe(second);
    await vi.waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
    expect(getGitHubStatus()).toBeNull();

    resolveFetch(jsonResponse(makeSummary()));
    const [firstStatus, secondStatus] = await Promise.all([
      first.then(() => getGitHubStatus()),
      second.then(() => getGitHubStatus()),
    ]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(firstStatus).not.toBeNull();
    expect(secondStatus).toBe(firstStatus);
  });

  it("parses a 200 response with the same ETag after cold start (resetGitHubStatusState)", async () => {
    const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
      makeComponent(n, n === "Actions" ? "major_outage" : "operational")
    );
    const incidents = [makeIncident({ id: "cached-1", name: "Cached Incident", body: "Investigating", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents }), { etag: "etag-1" })));
    await fetchGitHubStatus();
    expect(getGitHubStatus()!.incidents).toHaveLength(1);

    resetGitHubStatusState();
    mockPushNotification.mockClear();
    expect(getGitHubStatus()).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents }), { etag: "etag-1" })));
    await fetchGitHubStatus();

    const result = getGitHubStatus();
    expect(result!.incidents).toHaveLength(1);
    expect(result!.incidents[0].name).toBe("Cached Incident");
    expect(mockPushNotification).toHaveBeenCalledWith("github-status", "Cached Incident", "error", false);
  });

  it("short-circuits on a consecutive 200 with identical ETag without re-setting the signal or re-running notifyTransitions", async () => {
    const incidents = [makeIncident({ id: "cached-1", name: "Cached Incident", body: "Investigating", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }), { etag: "etag-1" })));
    await fetchGitHubStatus();

    const firstSummary = getGitHubStatus();
    expect(firstSummary).not.toBeNull();

    let signalEmissions = 0;
    const dispose = createRoot((d) => {
      createEffect(() => {
        getGitHubStatus();
        signalEmissions++;
      });
      return d;
    });

    try {
      expect(signalEmissions).toBe(1);
      mockPushNotification.mockClear();
      mockDismissNotificationBySource.mockClear();

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }), { etag: "etag-1" })));
      await fetchGitHubStatus();

      // Signal was not written again and notification transitions did not re-run
      expect(signalEmissions).toBe(1);
      expect(getGitHubStatus()).toBe(firstSummary);
      expect(mockPushNotification).not.toHaveBeenCalled();
      expect(mockDismissNotificationBySource).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("re-runs parseSummary and notifyTransitions on an identical ETag after 3 consecutive failures so a dismissed ongoing incident is re-shown", async () => {
    const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
      makeComponent(n, n === "Actions" ? "major_outage" : "operational")
    );
    const incidents = [makeIncident({ id: "inc-recover", name: "Actions Outage", body: "Investigating", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents }), { etag: "etag-inc" })));
    await fetchGitHubStatus();
    const initialSummary = getGitHubStatus();
    expect(mockPushNotification).toHaveBeenCalledWith("github-status", "Actions Outage", "error", false);

    // 3 consecutive failures dismiss the active incident notification
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    mockDismissNotificationBySource.mockClear();
    await fetchGitHubStatus();
    await fetchGitHubStatus();
    await fetchGitHubStatus();
    expect(mockDismissNotificationBySource).toHaveBeenCalledWith("github-status");

    mockPushNotification.mockClear();
    mockDismissNotificationBySource.mockClear();

    // Recovery answered with the same ETag must take the full path and re-push the incident
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents }), { etag: "etag-inc" })));
    await fetchGitHubStatus();

    expect(mockPushNotification).toHaveBeenCalledTimes(1);
    expect(mockPushNotification).toHaveBeenCalledWith("github-status", "Actions Outage", "error", false);
    const recoveredSummary = getGitHubStatus();
    expect(recoveredSummary).not.toBe(initialSummary);
    expect(recoveredSummary!.incidents[0].name).toBe("Actions Outage");

    // Subsequent response with the same ETag now short-circuits normally because _consecutiveFailures was reset to 0
    mockPushNotification.mockClear();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents }), { etag: "etag-inc" })));
    await fetchGitHubStatus();
    expect(mockPushNotification).not.toHaveBeenCalled();
    expect(getGitHubStatus()).toBe(recoveredSummary);
  });

  it("treats non-OK HTTP status (e.g. 502) as a fetch failure without poisoning ETag state", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Bad Gateway", { status: 502, headers: { ETag: "etag-bad" } })));

    await expect(fetchGitHubStatus()).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledWith("[github-status] fetch failed:", "HTTP 502");
    expect(getGitHubStatus()).toBeNull();

    // Subsequent valid 200 with the same ETag must still be parsed, not short-circuited
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary(), { etag: "etag-bad" })));
    await fetchGitHubStatus();
    expect(getGitHubStatus()).not.toBeNull();
  });

  it("does not short-circuit on empty ETag headers", async () => {
    const firstIncidents = [makeIncident({ id: "inc-1", name: "First", body: "a", componentNames: ["Actions"] })];
    const secondIncidents = [makeIncident({ id: "inc-2", name: "Second", body: "b", componentNames: ["Actions"] })];
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(makeSummary({ incidents: firstIncidents })), { status: 200, headers: { "content-type": "application/json", ETag: "" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(makeSummary({ incidents: secondIncidents })), { status: 200, headers: { "content-type": "application/json", ETag: "" } }));
    vi.stubGlobal("fetch", mockFetch);

    await fetchGitHubStatus();
    expect(getGitHubStatus()!.incidents[0].name).toBe("First");

    await fetchGitHubStatus();
    expect(getGitHubStatus()!.incidents[0].name).toBe("Second");
  });

  it("resets consecutive failure counter on identical-ETag 200 after 2 transient failures", async () => {
    const incidents = [makeIncident({ id: "inc-keep", name: "Keep Me", body: "a", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }), { etag: "etag-stable" })));
    await fetchGitHubStatus();

    // 2 transient failures (< threshold of 3)
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await fetchGitHubStatus();
    await fetchGitHubStatus();

    // Recovery with the SAME ETag must NOT short-circuit before resetting _consecutiveFailures
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }), { etag: "etag-stable" })));
    await fetchGitHubStatus();

    // 1 subsequent failure must NOT cross the threshold of 3
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    mockDismissNotificationBySource.mockClear();
    await fetchGitHubStatus();
    expect(mockDismissNotificationBySource).not.toHaveBeenCalled();
  });

  it("keeps the prior value on a single fetch failure and does not dismiss the notification (CR-002)", async () => {
    const incidents = [makeIncident({ id: "x", name: "X", body: "y", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));
    await fetchGitHubStatus();
    const before = getGitHubStatus();

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    mockDismissNotificationBySource.mockClear();
    mockPushNotification.mockClear();
    await expect(fetchGitHubStatus()).resolves.toBeUndefined();

    expect(getGitHubStatus()).toEqual(before);
    expect(mockDismissNotificationBySource).not.toHaveBeenCalled();

    // A subsequent successful poll with the same unchanged incident must not
    // look like a fresh announcement — it should be pushed with the exact same
    // source+message as before, which the real errors.ts dedup treats as a no-op.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));
    await fetchGitHubStatus();
    expect(mockPushNotification).toHaveBeenCalledTimes(1);
    expect(mockPushNotification).toHaveBeenCalledWith("github-status", "X", "warning", false);
  });

  it("dismisses the notification only after 3 consecutive fetch failures (CR-002)", async () => {
    const incidents = [makeIncident({ id: "x", name: "X", body: "y", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));
    await fetchGitHubStatus();

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    mockDismissNotificationBySource.mockClear();

    await fetchGitHubStatus(); // failure 1
    expect(mockDismissNotificationBySource).not.toHaveBeenCalled();
    await fetchGitHubStatus(); // failure 2
    expect(mockDismissNotificationBySource).not.toHaveBeenCalled();
    await fetchGitHubStatus(); // failure 3
    expect(mockDismissNotificationBySource).toHaveBeenCalledWith("github-status");
  });

  it("resets the consecutive-failure counter after a successful fetch (CR-002)", async () => {
    const incidents = [makeIncident({ id: "x", name: "X", body: "y", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));
    await fetchGitHubStatus();

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await fetchGitHubStatus(); // failure 1
    await fetchGitHubStatus(); // failure 2

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));
    await fetchGitHubStatus(); // success — must reset the counter

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    mockDismissNotificationBySource.mockClear();
    await fetchGitHubStatus(); // failure 1 (post-reset)
    await fetchGitHubStatus(); // failure 2 (post-reset)

    // If the counter hadn't reset, this would be the 4th consecutive failure
    // overall and would already have crossed the threshold.
    expect(mockDismissNotificationBySource).not.toHaveBeenCalled();
  });

  it("first call with no successful fetch yet leaves getGitHubStatus() at null on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await fetchGitHubStatus();

    expect(getGitHubStatus()).toBeNull();
  });

  it("logs a schema-drift warning without throwing, and does not dismiss the notification on a single failure", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ components: "not-an-array", incidents: [] })));

    await expect(fetchGitHubStatus()).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("schema drift"), expect.anything());
    expect(mockDismissNotificationBySource).not.toHaveBeenCalled();
    expect(getGitHubStatus()).toBeNull();
  });

  it("keeps the prior value on a single schema-drift failure and does not dismiss the notification", async () => {
    const incidents = [makeIncident({ id: "x", name: "X", body: "y", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));
    await fetchGitHubStatus();
    const before = getGitHubStatus();

    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ components: "not-an-array", incidents: [] })));
    mockDismissNotificationBySource.mockClear();

    await expect(fetchGitHubStatus()).resolves.toBeUndefined();

    expect(getGitHubStatus()).toEqual(before);
    expect(mockDismissNotificationBySource).not.toHaveBeenCalled();
  });

  it("dismisses the notification after 3 consecutive schema-drift failures, sharing the counter with network failures", async () => {
    const incidents = [makeIncident({ id: "x", name: "X", body: "y", componentNames: ["Actions"] })];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));
    await fetchGitHubStatus();

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const badResponse = () => jsonResponse({ components: "not-an-array", incidents: [] });
    mockDismissNotificationBySource.mockClear();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(badResponse()));
    await fetchGitHubStatus(); // schema failure 1
    expect(mockDismissNotificationBySource).not.toHaveBeenCalled();

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await fetchGitHubStatus(); // network failure 2 — shares the same counter

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(badResponse()));
    await fetchGitHubStatus(); // schema failure 3
    expect(mockDismissNotificationBySource).toHaveBeenCalledWith("github-status");
  });

  it("resetGitHubStatusState clears the current status back to null and isGitHubApiOutage to false", async () => {
    const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
      makeComponent(n, n === "API Requests" ? "major_outage" : "operational")
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components }))));
    await fetchGitHubStatus();
    expect(getGitHubStatus()).not.toBeNull();
    expect(isGitHubApiOutage()).toBe(true);

    resetGitHubStatusState();

    expect(getGitHubStatus()).toBeNull();
    expect(isGitHubApiOutage()).toBe(false);
  });

  describe("apiSeverity and isGitHubApiOutage", () => {
    it("returns true when API Requests is major_outage (critical) or partial_outage (major)", async () => {
      const majorOutageComponents = [...TRACKED_COMPONENT_NAMES].map((n) =>
        makeComponent(n, n === "API Requests" ? "major_outage" : "operational")
      );
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components: majorOutageComponents }))));
      await fetchGitHubStatus();
      expect(getGitHubStatus()!.apiSeverity).toBe("critical");
      expect(isGitHubApiOutage()).toBe(true);

      const partialOutageComponents = [...TRACKED_COMPONENT_NAMES].map((n) =>
        makeComponent(n, n === "API Requests" ? "partial_outage" : "operational")
      );
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components: partialOutageComponents }))));
      await fetchGitHubStatus();
      expect(getGitHubStatus()!.apiSeverity).toBe("major");
      expect(isGitHubApiOutage()).toBe(true);
    });

    it("returns false for API Requests degraded_performance (minor)", async () => {
      const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
        makeComponent(n, n === "API Requests" ? "degraded_performance" : "operational")
      );
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components }))));

      await fetchGitHubStatus();

      expect(getGitHubStatus()!.apiSeverity).toBe("minor");
      expect(isGitHubApiOutage()).toBe(false);
    });

    it("returns false for operational API Requests with an open Monitoring-phase incident (CR-001 floor applies only to global severity)", async () => {
      const incidents = [makeIncident({
        id: "api-monitoring",
        name: "API Requests Recovery",
        body: "Monitoring recovery.",
        componentNames: ["API Requests"],
        componentStatus: "operational",
      })];
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents }))));

      await fetchGitHubStatus();

      expect(getGitHubStatus()!.severity).toBe("minor");
      expect(getGitHubStatus()!.apiSeverity).toBe("none");
      expect(isGitHubApiOutage()).toBe(false);
    });

    it("returns false when Actions is major_outage while API Requests is operational", async () => {
      const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
        makeComponent(n, n === "Actions" ? "major_outage" : "operational")
      );
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components }))));

      await fetchGitHubStatus();

      expect(getGitHubStatus()!.severity).toBe("critical");
      expect(getGitHubStatus()!.apiSeverity).toBe("none");
      expect(isGitHubApiOutage()).toBe(false);
    });

    it("restores apiSeverity and isGitHubApiOutage after cold start with the same ETag and clears on recovery to operational", async () => {
      const outageComponents = [...TRACKED_COMPONENT_NAMES].map((n) =>
        makeComponent(n, n === "API Requests" ? "partial_outage" : "operational")
      );
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components: outageComponents }), { etag: "etag-api" })));
      await fetchGitHubStatus();
      expect(isGitHubApiOutage()).toBe(true);

      resetGitHubStatusState();
      expect(isGitHubApiOutage()).toBe(false);

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components: outageComponents }), { etag: "etag-api" })));
      await fetchGitHubStatus();
      expect(getGitHubStatus()!.apiSeverity).toBe("major");
      expect(isGitHubApiOutage()).toBe(true);

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary())));
      await fetchGitHubStatus();
      expect(getGitHubStatus()!.apiSeverity).toBe("none");
      expect(isGitHubApiOutage()).toBe(false);
    });

    it("preserves outage state across 2 network failures, clears on failure 3, and preserves _previousIncidents for subsequent resolution", async () => {
      const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
        makeComponent(n, n === "API Requests" ? "major_outage" : "operational")
      );
      const incidents = [makeIncident({ id: "api-1", name: "API Outage", body: "Investigating", componentNames: ["API Requests"] })];
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents }))));
      await fetchGitHubStatus();
      expect(isGitHubApiOutage()).toBe(true);

      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
      await fetchGitHubStatus(); // failure 1
      expect(getGitHubStatus()).not.toBeNull();
      expect(isGitHubApiOutage()).toBe(true);

      await fetchGitHubStatus(); // failure 2
      expect(getGitHubStatus()).not.toBeNull();
      expect(isGitHubApiOutage()).toBe(true);

      await fetchGitHubStatus(); // failure 3 (CONSECUTIVE_FAILURE_THRESHOLD)
      expect(getGitHubStatus()).toBeNull();
      expect(isGitHubApiOutage()).toBe(false);

      mockPushNotification.mockClear();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents: [] }))));
      await fetchGitHubStatus();
      expect(mockPushNotification).toHaveBeenCalledWith("github-status-resolved", "API Outage", "info", false);
    });

    it("preserves outage state across 2 schema-drift failures, clears on failure 3, and preserves _previousIncidents for subsequent resolution", async () => {
      const components = [...TRACKED_COMPONENT_NAMES].map((n) =>
        makeComponent(n, n === "API Requests" ? "partial_outage" : "operational")
      );
      const incidents = [makeIncident({ id: "api-2", name: "API Degradation", body: "Investigating", componentNames: ["API Requests"] })];
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ components, incidents }))));
      await fetchGitHubStatus();
      expect(isGitHubApiOutage()).toBe(true);

      vi.spyOn(console, "warn").mockImplementation(() => {});
      const badResponse = () => jsonResponse({ components: "not-an-array", incidents: [] });

      vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(badResponse())));
      await fetchGitHubStatus(); // failure 1
      expect(getGitHubStatus()).not.toBeNull();
      expect(isGitHubApiOutage()).toBe(true);

      await fetchGitHubStatus(); // failure 2
      expect(getGitHubStatus()).not.toBeNull();
      expect(isGitHubApiOutage()).toBe(true);

      await fetchGitHubStatus(); // failure 3
      expect(getGitHubStatus()).toBeNull();
      expect(isGitHubApiOutage()).toBe(false);

      mockPushNotification.mockClear();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(makeSummary({ incidents: [] }))));
      await fetchGitHubStatus();
      expect(mockPushNotification).toHaveBeenCalledWith("github-status-resolved", "API Degradation", "info", false);
    });
  });
});
