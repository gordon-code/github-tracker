import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { createRoot } from "solid-js";
import { PAT_EXPIRY_DISMISSED_KEY } from "../../src/shared/types";

// Mock cache.ts so clearAuth() doesn't try to open IndexedDB
const mockClearCache = vi.fn().mockResolvedValue(undefined);
vi.mock("../../src/app/stores/cache", () => ({
  clearCache: (...args: unknown[]) => mockClearCache(...args),
}));

const mockClearSnapshot = vi.fn().mockResolvedValue(undefined);
vi.mock("../../src/app/lib/dashboard-snapshot", () => ({
  clearSnapshot: (...args: unknown[]) => mockClearSnapshot(...args),
}));

const mockPushNotification = vi.fn();
const mockDismissNotificationBySource = vi.fn();
vi.mock("../../src/app/lib/errors", () => ({
  pushNotification: (...args: unknown[]) => mockPushNotification(...args),
  dismissNotificationBySource: (...args: unknown[]) => mockDismissNotificationBySource(...args),
}));

const mockCaptureException = vi.fn();
vi.mock("../../src/app/lib/sentry-facade", () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

const mockFetchGitHubStatus = vi.fn().mockResolvedValue(undefined);
const mockIsGitHubApiOutage = vi.fn().mockReturnValue(false);
const mockGetGitHubStatus = vi.fn().mockReturnValue(null);
vi.mock("../../src/app/services/github-status", () => ({
  fetchGitHubStatus: (...args: unknown[]) => mockFetchGitHubStatus(...args),
  isGitHubApiOutage: (...args: unknown[]) => mockIsGitHubApiOutage(...args),
  getGitHubStatus: (...args: unknown[]) => mockGetGitHubStatus(...args),
}));

// Mock localStorage with full control (same pattern as config.test.ts)
const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value;
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
  };
})();

Object.defineProperty(globalThis, "localStorage", {
  value: localStorageMock,
  writable: true,
  configurable: true,
});

// auth.ts reads localStorage on import (to initialize token signal from persisted value).
// Each describe block uses vi.resetModules() + dynamic import to get clean signal state.
// Tests that seed localStorage must do so BEFORE the dynamic import.

// auth.ts registers a module-scope "storage" listener on every (re-)import, and
// some tests import more than one instance. Track them all and detach after each
// test so listeners from earlier instances don't react to later cross-tab events.
const storageListeners = new Set<EventListenerOrEventListenerObject>();
const originalAddEventListener = window.addEventListener.bind(window);
window.addEventListener = ((
  type: string,
  listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions,
) => {
  if (type === "storage") storageListeners.add(listener);
  originalAddEventListener(type, listener, options);
}) as typeof window.addEventListener;

afterEach(() => {
  for (const listener of storageListeners) window.removeEventListener("storage", listener);
  storageListeners.clear();
});

describe("setAuth / token signal", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.restoreAllMocks();
  });

  it("sets the token signal in memory", () => {
    mod.setAuth({ access_token: "ghs_abc123" });
    expect(mod.token()).toBe("ghs_abc123");
  });

  it("persists access token to localStorage", () => {
    mod.setAuth({ access_token: "ghs_abc123" });
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBe("ghs_abc123");
  });

  it("token signal starts as null on fresh module load with empty localStorage", async () => {
    localStorageMock.clear();
    vi.resetModules();
    const fresh = await import("../../src/app/stores/auth");
    expect(fresh.token()).toBeNull();
  });

  it("token signal initializes from localStorage on module load", async () => {
    localStorageMock.setItem("github-tracker:auth-token", "ghs_persisted");
    vi.resetModules();
    const fresh = await import("../../src/app/stores/auth");
    expect(fresh.token()).toBe("ghs_persisted");
  });

  it("sets token in memory and warns when localStorage.setItem throws", () => {
    const origSetItem = localStorageMock.setItem;
    localStorageMock.setItem = () => { throw new DOMException("QuotaExceededError"); };
    mockPushNotification.mockClear();

    try {
      mod.setAuth({ access_token: "ghs_quota" });
      expect(mod.token()).toBe("ghs_quota");
      expect(mockPushNotification).toHaveBeenCalledWith(
        "localStorage:auth",
        expect.stringContaining("storage may be full"),
        "warning",
      );
    } finally {
      localStorageMock.setItem = origSetItem;
    }
  });
});

describe("isAuthenticated", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
  });

  it("returns false when no token and no user", () => {
    expect(mod.isAuthenticated()).toBe(false);
  });

  it("returns false when only token is set (no user yet)", () => {
    mod.setAuth({ access_token: "ghs_abc" });
    // user() is still null — isAuthenticated requires BOTH token and user
    expect(mod.isAuthenticated()).toBe(false);
  });
});

describe("clearAuth", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.unstubAllGlobals();
  });

  it("clears token signal to null", () => {
    mod.setAuth({ access_token: "ghs_abc" });
    mod.clearAuth();
    expect(mod.token()).toBeNull();
  });

  it("removes auth token from localStorage", () => {
    mod.setAuth({ access_token: "ghs_abc" });
    mod.clearAuth();
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBeNull();
  });

  it("removes config, view, dep-meta, dashboard-bodies, and PAT_EXPIRY_DISMISSED_KEY keys from localStorage", () => {
    localStorageMock.setItem("github-tracker:config", "{}");
    localStorageMock.setItem("github-tracker:view", "{}");
    localStorageMock.setItem("github-tracker:dep-meta", '{"1":{}}');
    localStorageMock.setItem("github-tracker:dashboard-bodies", '{"DASH_1":{"updatedAt":"2026-04-01T00:00:00Z","deps":[]}}');
    localStorageMock.setItem(PAT_EXPIRY_DISMISSED_KEY, "2027-01-15:7d");
    mod.clearAuth();
    expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:view")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:dep-meta")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:dashboard-bodies")).toBeNull();
    expect(localStorageMock.getItem(PAT_EXPIRY_DISMISSED_KEY)).toBeNull();
  });

  it("does not call /api/oauth/logout (OAuth App uses permanent tokens)", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mod.clearAuth();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("expireToken", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.unstubAllGlobals();
  });

  it("clears token signal to null", () => {
    mod.setAuth({ access_token: "ghs_abc" });
    mod.expireToken();
    expect(mod.token()).toBeNull();
  });

  it("clears user signal to null", () => {
    // Simulate a validated session: set token + manually set user via validateToken mock
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: () => Promise.resolve({ login: "wgordon", avatar_url: "", name: "Will" }),
    }));
    mod.setAuth({ access_token: "ghs_abc" });
    // Directly test that user is cleared — validateToken would set it, but
    // we can verify the signal reset by checking after expireToken
    mod.expireToken();
    expect(mod.user()).toBeNull();
  });

  it("removes auth token, dashboard cache, dep-meta, and dashboard-bodies from localStorage — config, view, jira-auth, and last-user preserved", () => {
    const jiraBlob = JSON.stringify({
      accessToken: "atl-tok",
      sealedRefreshToken: "sealed",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    localStorageMock.setItem("github-tracker:dashboard", '{"cached":true}');
    localStorageMock.setItem("github-tracker:dep-meta", '{"1":{}}');
    localStorageMock.setItem("github-tracker:dashboard-bodies", '{"DASH_1":{"updatedAt":"2026-04-01T00:00:00Z","deps":[]}}');
    mod.setAuthFromPat("ghs_abc", { login: "alice", avatar_url: "", name: "Alice" });
    mod.setJiraAuth(JSON.parse(jiraBlob) as import("../../src/shared/jira-types").JiraAuthState);
    mod.expireToken();
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:dashboard")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:dep-meta")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:dashboard-bodies")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
    expect(mod.jiraAuth()?.accessToken).toBe("atl-tok");
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).not.toBeNull();
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBe("alice");
  });

  it("invokes onAuthCleared callbacks (cross-user isolation on token expiry)", () => {
    const cb = vi.fn();
    mod.onAuthCleared(cb);
    mod.expireToken();
    expect(cb).toHaveBeenCalledOnce();
  });

  it("clearIdentityData() wipes jiraAuth, JIRA_AUTH_STORAGE_KEY, and LAST_USER_STORAGE_KEY", async () => {
    mod.setAuthFromPat("ghs_abc", { login: "alice", avatar_url: "", name: "Alice" });
    mod.setJiraAuth({
      accessToken: "atl-tok",
      sealedRefreshToken: "sealed",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    await mod.clearIdentityData();
    expect(mod.jiraAuth()).toBeNull();
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBeNull();
  });

  it("cross-identity PAT login after expireToken (User A -> expireToken -> User B) wipes jira-auth, config, and view while keeping User B's LAST_USER_STORAGE_KEY", async () => {
    mod.setAuthFromPat("ghp_a", { login: "usera", avatar_url: "", name: "User A" });
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setJiraAuth({
      accessToken: "atl-a",
      sealedRefreshToken: "sealed-a",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://a.atlassian.net",
      siteName: "Site A",
    });

    mod.expireToken();
    expect(mod.jiraAuth()?.accessToken).toBe("atl-a");

    mod.setAuthFromPat("ghp_b", { login: "UserB", avatar_url: "", name: "User B" });
    await Promise.resolve();
    await Promise.resolve();

    expect(mod.jiraAuth()).toBeNull();
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:view")).toBeNull();
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBe("userb");
  });

  it("fail-closed unknown_with_jira on fresh PAT login (missing LAST_USER_STORAGE_KEY + existing jira-auth) wipes Jira auth while preserving config/view", () => {
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setJiraAuth({
      accessToken: "atl-legacy",
      sealedRefreshToken: "sealed-legacy",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://legacy.atlassian.net",
      siteName: "Legacy",
    });
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBeNull();

    mod.setAuthFromPat("ghp_fresh", { login: "alice", avatar_url: "", name: "Alice" });

    expect(mod.jiraAuth()).toBeNull();
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBe("alice");
  });

  it("same-user case-insensitive re-auth after expireToken (Alice -> expireToken -> alice) preserves jira-auth, config, and view", () => {
    mod.setAuthFromPat("ghp_a1", { login: "Alice", avatar_url: "", name: "Alice" });
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setJiraAuth({
      accessToken: "atl-alice",
      sealedRefreshToken: "sealed-alice",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://alice.atlassian.net",
      siteName: "Alice Site",
    });

    mod.expireToken();
    mod.setAuthFromPat("ghp_a2", { login: "alice", avatar_url: "", name: "Alice" });

    expect(mod.jiraAuth()?.accessToken).toBe("atl-alice");
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).not.toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
  });
});

describe("onAuthCleared callbacks", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("invokes a registered callback when clearAuth() is called", () => {
    const cb = vi.fn();
    mod.onAuthCleared(cb);
    mod.clearAuth();
    expect(cb).toHaveBeenCalledOnce();
  });

  it("invokes all registered callbacks when clearAuth() is called", () => {
    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const cb3 = vi.fn();
    mod.onAuthCleared(cb1);
    mod.onAuthCleared(cb2);
    mod.onAuthCleared(cb3);
    mod.clearAuth();
    expect(cb1).toHaveBeenCalledOnce();
    expect(cb2).toHaveBeenCalledOnce();
    expect(cb3).toHaveBeenCalledOnce();
  });

  it("subsequent callbacks still run when an earlier callback throws", () => {
    const cb1 = vi.fn(() => {
      throw new Error("cb1 error");
    });
    const cb2 = vi.fn();
    mod.onAuthCleared(cb1);
    mod.onAuthCleared(cb2);

    // clearAuth has try-catch around each callback — throwing does not break the chain
    expect(() => mod.clearAuth()).not.toThrow();
    expect(cb1).toHaveBeenCalledOnce();
    expect(cb2).toHaveBeenCalledOnce();
  });

  it("reentrancy guard: callback that calls clearAuth() does not cause infinite recursion", () => {
    const innerClearCalls: number[] = [];
    const reentrantCb = vi.fn(() => {
      // This reentrant call should be a no-op due to _clearing flag
      mod.clearAuth();
      innerClearCalls.push(1);
    });
    const normalCb = vi.fn();
    mod.onAuthCleared(reentrantCb);
    mod.onAuthCleared(normalCb);

    expect(() => mod.clearAuth()).not.toThrow();
    // Both callbacks ran exactly once (reentrant clearAuth was a no-op)
    expect(reentrantCb).toHaveBeenCalledOnce();
    expect(normalCb).toHaveBeenCalledOnce();
  });
});

describe("validateToken", () => {
  let mod: typeof import("../../src/app/stores/auth");

  // Pre-warm Vite's transform cache before vi.useFakeTimers() so the first
  // dynamic import("./auth-401") resolves synchronously within microtasks.
  beforeAll(async () => {
    await import("../../src/app/stores/auth-401");
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorageMock.clear();
    mockCaptureException.mockReset();
    mockPushNotification.mockReset();
    mockDismissNotificationBySource.mockReset();
    mockFetchGitHubStatus.mockReset().mockResolvedValue(undefined);
    mockIsGitHubApiOutage.mockReset().mockReturnValue(false);
    mockGetGitHubStatus.mockReset().mockReturnValue(null);
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("returns false immediately when no token is set", async () => {
    const result = await mod.validateToken();
    expect(result).toBe(false);
  });

  it("calls GET /user and populates user() on 200 success", async () => {
    const githubUser = { login: "wgordon", avatar_url: "https://github.com/wgordon.png", name: "Will" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(githubUser),
    }));

    mod.setAuth({ access_token: "ghs_valid" });
    const result = await mod.validateToken();
    expect(result).toBe(true);
    expect(mod.user()?.login).toBe("wgordon");
    expect(mod.user()?.name).toBe("Will");
  });

  it("expires token after three consecutive 401s and captures sanitized auth-validate-401 to Sentry", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) });
    vi.stubGlobal("fetch", fetchMock);

    mod.setAuth({ access_token: "ghs_revoked_secret_token" });
    const promise = mod.validateToken();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;
    expect(result).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mod.token()).toBeNull();
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBeNull();
    expect(mockCaptureException).toHaveBeenCalledOnce();
    const [err, opts] = mockCaptureException.mock.calls[0] as [Error, { tags: Record<string, string> }];
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toContain("ghs_revoked_secret_token");
    expect(opts.tags.source).toBe("auth-validate-401");
    expect(opts.tags.endpointKind).toBe("user");
  });

  it("recovers on transient 401 when check #2 succeeds", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve({ login: "wgordon", avatar_url: "", name: "Will" }),
      })
    );

    mod.setAuth({ access_token: "ghs_transient2" });
    const promise = mod.validateToken();
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;
    expect(result).toBe(true);
    expect(mod.token()).toBe("ghs_transient2");
    expect(mod.user()?.login).toBe("wgordon");
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("recovers on transient 401 when check #3 succeeds after two 401s", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve({ login: "wgordon", avatar_url: "", name: "Will" }),
      })
    );

    mod.setAuth({ access_token: "ghs_transient3" });
    const promise = mod.validateToken();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;
    expect(result).toBe(true);
    expect(mod.token()).toBe("ghs_transient3");
    expect(mod.user()?.login).toBe("wgordon");
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("preserves token and does not push auth-outage-suspended or initialize outage timer on boot 3x 401 during GitHub API outage", async () => {
    mockIsGitHubApiOutage.mockReturnValue(true);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValue({ ok: false, status: 401, json: () => Promise.resolve({}) })
    );

    mod.setAuth({ access_token: "ghs_outage_boot" });
    const promise = mod.validateToken();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;

    expect(result).toBe(false);
    expect(mod.token()).toBe("ghs_outage_boot");
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBe("ghs_outage_boot");
    expect(mockPushNotification).not.toHaveBeenCalledWith(
      "auth-outage-suspended",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(mockCaptureException).not.toHaveBeenCalled();

    // Advance 25 minutes — subsequent handleRuntimeUnauthorized must start a fresh 30-min window
    // (proving boot validateToken did NOT initialize _outageSuspendStartedAt).
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    const runtimeOutcome = await mod.handleRuntimeUnauthorized("ghs_outage_boot", { endpointKind: "rest" });
    expect(runtimeOutcome).toBe("preserved");
    expect(mockPushNotification).toHaveBeenCalledWith(
      "auth-outage-suspended",
      expect.stringContaining("GitHub API outage detected"),
      "warning",
      false,
      { label: "Sign in again", href: "/login" },
    );

    // Advancing another 20 minutes (45m from boot, only 20m from runtime start) is STILL < 30m cap
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const secondOutcome = await mod.handleRuntimeUnauthorized("ghs_outage_boot", { endpointKind: "rest" });
    expect(secondOutcome).toBe("preserved");
    expect(mod.token()).toBe("ghs_outage_boot");
  });

  it("returns false without throwing TypeError when 200 response returns malformed JSON ({})", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    }));

    mod.setAuth({ access_token: "ghs_malformed" });
    const result = await mod.validateToken();
    expect(result).toBe(false);
    expect(mod.user()).toBeNull();
    expect(mod.token()).toBe("ghs_malformed");
  });

  it("first-upgrade boot with missing LAST_USER_STORAGE_KEY and existing jira-auth preserves config/view/jira-auth and backfills LAST_USER_STORAGE_KEY", async () => {
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setJiraAuth({
      accessToken: "atl-upgrade",
      sealedRefreshToken: "sealed-upgrade",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://upgrade.atlassian.net",
      siteName: "Upgrade",
    });
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "UpgradedUser", avatar_url: "https://github.com/u.png", name: "Upgraded" }),
    }));

    mod.setAuth({ access_token: "ghs_upgrade" });
    const result = await mod.validateToken();
    expect(result).toBe(true);
    expect(mod.jiraAuth()?.accessToken).toBe("atl-upgrade");
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).not.toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBe("upgradeduser");
  });

  it("preserves token when retry returns non-401 error (e.g. 500)", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: () => Promise.resolve({}) })
    );

    mod.setAuth({ access_token: "ghs_retry500" });
    const promise = mod.validateToken();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await promise;
    expect(result).toBe(false);
    // Token preserved — server error on retry doesn't confirm revocation
    expect(mod.token()).toBe("ghs_retry500");
  });

  it("preserves token when retry throws network error", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    );

    mod.setAuth({ access_token: "ghs_retrynet" });
    const promise = mod.validateToken();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await promise;
    expect(result).toBe(false);
    // Token preserved — network error on retry doesn't confirm revocation
    expect(mod.token()).toBe("ghs_retrynet");
  });

  it("preserves token and returns false when the retry 200 body is not valid JSON", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("Unexpected token")),
      })
    );

    mod.setAuth({ access_token: "ghs_retry_badjson" });
    const promise = mod.validateToken();
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;

    expect(result).toBe(false);
    expect(mod.token()).toBe("ghs_retry_badjson");
    expect(mod.user()).toBeNull();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("does not invalidate a new token set during the retry window (race condition guard)", async () => {
    vi.stubGlobal("fetch", vi.fn()
      // First GET /user returns 401
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      // Retry also returns 401 — but token was replaced mid-window
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
    );

    mod.setAuth({ access_token: "ghs_old" });
    const promise = mod.validateToken();
    // Simulate user re-authenticating during the retry delay
    mod.setAuth({ access_token: "ghs_new" });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;
    expect(result).toBe(false);
    // The NEW token must survive — guard prevents expireToken() from running
    expect(mod.token()).toBe("ghs_new");
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBe("ghs_new");
  });

  it("preserves user config and view state when token expires (not a full logout)", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
    );

    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setAuth({ access_token: "ghs_expired" });
    const promise = mod.validateToken();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await promise;
    // Token cleared
    expect(mod.token()).toBeNull();
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBeNull();
    // Config and view preserved — expireToken() does NOT wipe user data
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
  });

  it("returns false and leaves token unchanged on non-200/non-401 response (e.g., 503)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: () => Promise.resolve({}),
    }));

    mod.setAuth({ access_token: "ghs_healthy" });
    const result = await mod.validateToken();

    expect(result).toBe(false);
    // Token must remain — 503 is not an auth failure
    expect(mod.token()).toBe("ghs_healthy");
    // user() should still be null (no successful GET /user)
    expect(mod.user()).toBeNull();
  });

  it("returns false and does not throw when fetch throws a network error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    mod.setAuth({ access_token: "ghs_network" });
    const result = await mod.validateToken();

    expect(result).toBe(false);
    // Token should remain untouched — network error is not an auth failure
    expect(mod.token()).toBe("ghs_network");
  });

  it("token survives transient network errors (permanent token not cleared on network failure)", async () => {
    // Seed localStorage so token initializes on module load
    localStorageMock.setItem("github-tracker:auth-token", "ghs_permanent");
    vi.resetModules();
    const freshMod = await import("../../src/app/stores/auth");

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const result = await freshMod.validateToken();

    expect(result).toBe(false);
    expect(freshMod.token()).toBe("ghs_permanent");
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBe("ghs_permanent");
  });

  it("QA-003: cross-identity mismatch wipes config, view, Jira auth, PAT_EXPIRY_DISMISSED_KEY, and cache before setting new user and LAST_USER_STORAGE_KEY", async () => {
    localStorageMock.setItem(mod.LAST_USER_STORAGE_KEY, "usera");
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    localStorageMock.setItem(PAT_EXPIRY_DISMISSED_KEY, "2026-12-01:7d");
    mod.setJiraAuth({
      accessToken: "atl-a",
      sealedRefreshToken: "sealed-a",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://a.atlassian.net",
      siteName: "Site A",
    });

    let resolveCache!: () => void;
    mockClearCache.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveCache = resolve; }),
    );
    mockClearSnapshot.mockResolvedValueOnce(undefined);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "UserB", avatar_url: "https://github.com/b.png", name: "User B" }),
    }));

    mod.setAuth({ access_token: "ghs_userb" });
    const p = mod.validateToken();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Before cache clear finishes, user() must not yet be populated with UserB
    expect(mockClearCache).toHaveBeenCalledOnce();
    expect(mod.user()).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:view")).toBeNull();
    expect(localStorageMock.getItem(PAT_EXPIRY_DISMISSED_KEY)).toBeNull();
    expect(mod.jiraAuth()).toBeNull();
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBeNull();

    resolveCache();
    const result = await p;

    expect(result).toBe(true);
    expect(mod.user()?.login).toBe("UserB");
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBe("userb");
  });

  it("keeps authMethod and patExpiresAt across a boot-time identity mismatch reset", async () => {
    const configMod = await import("../../src/app/stores/config");
    configMod.updateConfig({ authMethod: "pat", patExpiresAt: "2099-01-01" });
    localStorageMock.setItem(mod.LAST_USER_STORAGE_KEY, "usera");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "UserB", avatar_url: "https://github.com/b.png", name: "User B" }),
    }));

    mod.setAuth({ access_token: "ghp_userb" });
    expect(await mod.validateToken()).toBe(true);

    expect(configMod.config.authMethod).toBe("pat");
    expect(configMod.config.patExpiresAt).toBe("2099-01-01");
    expect(mod.user()?.login).toBe("UserB");
  });

  it("QA-003: returns false without setting user() when token is replaced or cleared mid-wipe during mismatch", async () => {
    // 1. Token replaced while clearIdentityData() is awaiting clearCache()
    localStorageMock.setItem(mod.LAST_USER_STORAGE_KEY, "usera");
    let resolveCache1!: () => void;
    mockClearCache.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveCache1 = resolve; }),
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "UserB", avatar_url: "https://github.com/b.png", name: "User B" }),
    }));

    mod.setAuth({ access_token: "ghs_userb_1" });
    const p1 = mod.validateToken();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    mod.setAuth({ access_token: "ghs_replacement" });
    resolveCache1();
    expect(await p1).toBe(false);
    expect(mod.user()).toBeNull();
    expect(mod.token()).toBe("ghs_replacement");

    // 2. Token cleared while clearIdentityData() is awaiting clearCache()
    localStorageMock.setItem(mod.LAST_USER_STORAGE_KEY, "usera");
    let resolveCache2!: () => void;
    mockClearCache.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveCache2 = resolve; }),
    );
    const p2 = mod.validateToken();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    mod.expireToken();
    resolveCache2();
    expect(await p2).toBe(false);
    expect(mod.user()).toBeNull();
    expect(mod.token()).toBeNull();
  });

  it("API-001/PLAN-001/QA-002/STRUCT-103: honors 10s AbortSignal.timeout and parent AbortSignal when AbortSignal.any is undefined", async () => {
    const origAnyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
    Object.defineProperty(AbortSignal, "any", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    const timeoutCtrl1 = new AbortController();
    const timeoutCtrl2 = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(timeoutCtrl1.signal)
      .mockReturnValueOnce(timeoutCtrl2.signal);

    try {
      const capturedSignals: AbortSignal[] = [];
      vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
        if (init?.signal) capturedSignals.push(init.signal);
        return new Promise<Response>(() => {}); // hang forever
      }));

      // 1. 10s timeout signal aborts the combined signal
      mod.setAuth({ access_token: "ghs_timeout_fallback" });
      void mod.validateToken();
      await Promise.resolve();
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);
      expect(capturedSignals).toHaveLength(1);
      expect(capturedSignals[0].aborted).toBe(false);

      timeoutCtrl1.abort(new DOMException("Timeout", "TimeoutError"));
      expect(capturedSignals[0].aborted).toBe(true);

      // 2. Parent AbortSignal (aborted by setAuth replacement) aborts combined signal
      mod.setAuth({ access_token: "ghs_parent_abort" });
      void mod.validateToken();
      await Promise.resolve();
      expect(capturedSignals).toHaveLength(2);
      expect(capturedSignals[1].aborted).toBe(false);

      mod.setAuth({ access_token: "ghs_newer" });
      expect(capturedSignals[1].aborted).toBe(true);
    } finally {
      if (origAnyDescriptor) {
        Object.defineProperty(AbortSignal, "any", origAnyDescriptor);
      } else {
        delete (AbortSignal as unknown as Record<string, unknown>).any;
      }
    }
  });
});

describe("cross-tab auth sync", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
    // Safe default fetch stub for every test in this describe block. auth.ts
    // registers its "storage" listener as a module-level side effect (detached
    // after each test by the file-level listener tracker). The stub guards the
    // current test's own listener: its cross-tab branch fires an un-awaited
    // `/user` fetch that, without a stub, would hit the real network and abort
    // on teardown (throwing unhandled AbortError/ERR_INVALID_STATE). Individual
    // tests below override this with their own `vi.stubGlobal("fetch", ...)`
    // when they care about the specific response.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401, json: () => Promise.resolve({}) }));
  });

  afterEach(async () => {
    mod._resetAuthVerificationState();
    // Flush pending microtasks BEFORE restoring globals, so the /user fetch
    // this test's storage listener kicked off fully settles against the
    // still-active mock rather than racing `vi.unstubAllGlobals()` below and
    // falling through to the real fetch.
    await new Promise((r) => setTimeout(r, 50));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("calls expireToken and redirects to /login when another tab clears the token", () => {
    const replaceMock = vi.fn();
    vi.stubGlobal("location", { href: window.location.href, replace: replaceMock });

    mod.setAuth({ access_token: "ghs_abc" });
    // Simulate another tab removing the token from localStorage
    localStorageMock.removeItem("github-tracker:auth-token");

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: null,
    }));

    expect(mod.token()).toBeNull();
    expect(replaceMock).toHaveBeenCalledWith("/login");
  });

  describe("unsaved config/view changes when another tab changes the signed-in identity", () => {
    async function withPendingChanges(fn: (stores: {
      config: typeof import("../../src/app/stores/config");
      view: typeof import("../../src/app/stores/view");
    }) => Promise<void> | void): Promise<void> {
      const config = await import("../../src/app/stores/config");
      const view = await import("../../src/app/stores/view");
      let dispose!: () => void;
      createRoot((d) => {
        dispose = d;
        config.initConfigPersistence();
        view.initViewPersistence();
      });
      try {
        mod.setAuth({ access_token: "ghs_abc" });
        config.updateConfig({ theme: "dracula" });
        view.updateViewState({ lastActiveTab: "actions" });
        await fn({ config, view });
        // Let the debounce window pass: a discarded change must stay unwritten.
        await new Promise((r) => setTimeout(r, 300));
        expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
        expect(localStorageMock.getItem("github-tracker:view")).toBeNull();
      } finally {
        dispose();
      }
    }

    it("drops them when another tab replaces the token", async () => {
      await withPendingChanges(({ config, view }) => {
        window.dispatchEvent(new StorageEvent("storage", {
          key: "github-tracker:auth-token",
          newValue: "ghs_replacement",
        }));
        config.flushConfigPersistence();
        view.flushViewPersistence();
      });
    });

    it("drops them when another tab signs out", async () => {
      vi.stubGlobal("location", { href: window.location.href, replace: vi.fn() });
      await withPendingChanges(({ config, view }) => {
        localStorageMock.removeItem("github-tracker:auth-token");
        window.dispatchEvent(new StorageEvent("storage", {
          key: "github-tracker:auth-token",
          newValue: null,
        }));
        config.flushConfigPersistence();
        view.flushViewPersistence();
      });
    });

    it("keeps them when an unrelated key changes", async () => {
      const config = await import("../../src/app/stores/config");
      const view = await import("../../src/app/stores/view");
      mod.setAuth({ access_token: "ghs_abc" });
      config.updateConfig({ theme: "dracula" });
      view.updateViewState({ lastActiveTab: "actions" });

      window.dispatchEvent(new StorageEvent("storage", {
        key: "github-tracker:some-other-key",
        newValue: "x",
      }));
      config.flushConfigPersistence();
      view.flushViewPersistence();

      expect(JSON.parse(localStorageMock.getItem("github-tracker:config") ?? "{}").theme).toBe("dracula");
      expect(JSON.parse(localStorageMock.getItem("github-tracker:view") ?? "{}").lastActiveTab).toBe("actions");
    });
  });

  it("does not call expireToken when key does not match", () => {
    mod.setAuth({ access_token: "ghs_abc" });
    localStorageMock.removeItem("github-tracker:auth-token");

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:some-other-key",
      newValue: null,
    }));

    // Token unchanged — wrong key means the listener is a no-op for this module
    expect(mod.token()).toBe("ghs_abc");
  });

  it("updates token signal when another tab writes a different non-null value", async () => {
    // A different non-null value fires the listener's fire-and-forget /user fetch
    // (auth.ts) to refresh the profile for the adopted token. Stub it so the request
    // never hits the real happy-dom network and cannot leak past teardown.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "replaced", avatar_url: "", name: null }),
    });
    vi.stubGlobal("fetch", fetchMock);

    mod.setAuth({ access_token: "ghs_abc" });

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghs_replacement",
    }));

    // Token updated to the replacement value synchronously
    expect(mod.token()).toBe("ghs_replacement");

    // Let the fire-and-forget fetch settle so nothing survives into teardown.
    await new Promise((r) => setTimeout(r, 0));
  });

  it("same-value StorageEvent is a no-op (dedup guard)", () => {
    mod.setAuth({ access_token: "ghs_abc" });

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghs_abc",
    }));

    expect(mod.token()).toBe("ghs_abc");
  });

  it("fires /user fetch on token replacement, but reloads instead of adopting the identity when this tab has no confirmable prior identity (user() null)", async () => {
    const userData = { login: "replaceduser", avatar_url: "https://avatars.githubusercontent.com/u/2", name: "Replaced" };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(userData),
    });
    vi.stubGlobal("fetch", fetchMock);
    const reloadSpy = vi.spyOn(mod.crossTabReload, "reloadForIdentitySwitch").mockImplementation(() => {});

    // Token-only auth, deliberately no user() set — mirrors a tab with no
    // confirmable prior identity (e.g. post-expireToken()).
    mod.setAuth({ access_token: "ghs_abc" });

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghs_replacement",
    }));

    // Token is updated synchronously
    expect(mod.token()).toBe("ghs_replacement");

    // Wait for microtasks from fire-and-forget fetch to settle
    await new Promise((r) => setTimeout(r, 50));

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/user",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer ghs_replacement",
        }),
      })
    );
    // With no confirmable prior identity, the fetched identity is NOT
    // adopted in place — this tab reloads instead so it re-initializes
    // cleanly rather than risk rendering a different identity against
    // whatever config/view it's still holding.
    expect(reloadSpy).toHaveBeenCalledOnce();
    expect(mod.user()).toBeNull();
  });

  it("user preserved when /user fetch fails after token replacement", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    mod.setAuthFromPat("ghs_abc", { login: "origuser", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Orig" });
    expect(mod.user()?.login).toBe("origuser");

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghs_replacement",
    }));

    await new Promise((r) => setTimeout(r, 50));

    // user() preserved from before — fetch failure does not clear it
    expect(mod.user()?.login).toBe("origuser");
    // Token still updated synchronously
    expect(mod.token()).toBe("ghs_replacement");
  });

  it("reloads the tab when the cross-tab token belongs to a DIFFERENT identity (not just a token rotation)", async () => {
    const reloadSpy = vi.spyOn(mod.crossTabReload, "reloadForIdentitySwitch").mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "newidentity", avatar_url: "https://avatars.githubusercontent.com/u/9", name: "New Identity" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    mod.setAuthFromPat("ghs_old", { login: "olduser", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Old" });

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghs_new_identity_token",
    }));

    await new Promise((r) => setTimeout(r, 50));

    expect(reloadSpy).toHaveBeenCalledOnce();
    // setUser is deliberately NOT called for an identity switch — the tab
    // reloads instead, so user() is left as whatever it was before (a real
    // reload would replace the whole page with the new identity's state).
    expect(mod.user()?.login).toBe("olduser");
    // Token IS still updated synchronously regardless (unchanged pre-fetch behavior).
    expect(mod.token()).toBe("ghs_new_identity_token");
  });

  it("does NOT reload on a same-identity token rotation (case-insensitive login match) and leaves config/view untouched", async () => {
    const reloadSpy = vi.spyOn(mod.crossTabReload, "reloadForIdentitySwitch").mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "SAMEUSER", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Same User" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    mod.setAuthFromPat("ghs_old", { login: "sameuser", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Same User" });
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghs_rotated",
    }));

    await new Promise((r) => setTimeout(r, 50));

    expect(reloadSpy).not.toHaveBeenCalled();
    // Rotation still adopts the refreshed user data, same as before this fix.
    expect(mod.user()?.login).toBe("SAMEUSER");
    // Config/view are untouched by a same-identity rotation (no reset triggered).
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
  });

  it("reloads instead of adopting a DIFFERENT identity when this tab's user() is null after expireToken() (prior identity's config/view retained)", async () => {
    const reloadSpy = vi.spyOn(mod.crossTabReload, "reloadForIdentitySwitch").mockImplementation(() => {});

    // Authenticate as X and seed non-default config/view for that identity.
    mod.setAuthFromPat("ghp_x", { login: "userx", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "User X" });
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');

    // This tab's token becomes invalid (e.g. revoked/expired). expireToken()
    // clears user() to null but deliberately PRESERVES config/view so the
    // same user can silently re-auth.
    mod.expireToken();
    expect(mod.user()).toBeNull();

    // A DIFFERENT identity (Y) signs in via another tab.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "usery", avatar_url: "https://avatars.githubusercontent.com/u/2", name: "User Y" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghp_y",
    }));

    await new Promise((r) => setTimeout(r, 50));

    // Bleed prevented: with previousLogin unconfirmable (user() was null),
    // the fix reloads rather than quietly adopting identity Y while this tab
    // still holds identity X's config/view in memory/localStorage.
    expect(reloadSpy).toHaveBeenCalledOnce();
    expect(mod.user()).toBeNull();
  });

  it("does not call expireToken when no token is set in memory", () => {
    // No setAuth call — token signal is null, guard `_token()` prevents action
    localStorageMock.removeItem("github-tracker:auth-token");

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: null,
    }));

    expect(mod.token()).toBeNull();
  });

  it("skips expireToken if localStorage was repopulated (rapid sign-out/sign-in race)", () => {
    mod.setAuth({ access_token: "ghs_abc" });
    // Do NOT remove from localStorage — simulates another tab signing back in
    // immediately after signing out, so getItem returns a value when the event fires

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: null,
    }));

    // The listener bails out because localStorage.getItem(AUTH_STORAGE_KEY) !== null
    expect(mod.token()).toBe("ghs_abc");
  });
});

// ── Jira auth signals ────────────────────────────────────────────────────────

describe("setJiraAuth / jiraAuth signal", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.restoreAllMocks();
  });

  function makeJiraAuth(overrides = {}): import("../../src/shared/jira-types").JiraAuthState {
    return {
      accessToken: "atl-access-tok",
      sealedRefreshToken: "sealed-blob",
      expiresAt: Date.now() + 3600_000,
      cloudId: "cloud-abc",
      siteUrl: "https://mysite.atlassian.net",
      siteName: "My Site",
      ...overrides,
    };
  }

  it("setJiraAuth persists to localStorage", () => {
    mod.setJiraAuth(makeJiraAuth());
    const stored = localStorageMock.getItem("github-tracker:jira-auth");
    expect(stored).not.toBeNull();
    const parsed = JSON.parse(stored);
    expect(parsed.accessToken).toBe("atl-access-tok");
    expect(parsed.cloudId).toBe("cloud-abc");
  });

  it("setJiraAuth updates the jiraAuth signal", () => {
    const state = makeJiraAuth();
    mod.setJiraAuth(state);
    expect(mod.jiraAuth()?.accessToken).toBe("atl-access-tok");
    expect(mod.jiraAuth()?.cloudId).toBe("cloud-abc");
  });

  it("jiraAuth signal initializes from localStorage on module load", async () => {
    const state = makeJiraAuth({ accessToken: "persisted-tok" });
    localStorageMock.setItem("github-tracker:jira-auth", JSON.stringify(state));
    vi.resetModules();
    const fresh = await import("../../src/app/stores/auth");
    expect(fresh.jiraAuth()?.accessToken).toBe("persisted-tok");
  });

  it("jiraAuth signal starts null when localStorage is empty", () => {
    expect(mod.jiraAuth()).toBeNull();
  });

  it("jiraAuth signal starts null when localStorage contains malformed JSON", async () => {
    localStorageMock.setItem("github-tracker:jira-auth", "{{not-json}}");
    vi.resetModules();
    const fresh = await import("../../src/app/stores/auth");
    expect(fresh.jiraAuth()).toBeNull();
  });

  it("jiraAuth signal starts null and evicts localStorage when JSON is valid but wrong shape", async () => {
    localStorageMock.setItem("github-tracker:jira-auth", JSON.stringify({ someField: "value" }));
    vi.resetModules();
    const fresh = await import("../../src/app/stores/auth");
    expect(fresh.jiraAuth()).toBeNull();
    expect(localStorageMock.getItem("github-tracker:jira-auth")).toBeNull();
  });
});

describe("isJiraAuthenticated", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
  });

  it("returns false when no Jira auth state", () => {
    expect(mod.isJiraAuthenticated()).toBe(false);
  });

  it("returns true after setJiraAuth", () => {
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "sealed",
      expiresAt: Date.now() + 3600_000,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    expect(mod.isJiraAuthenticated()).toBe(true);
  });
});

describe("clearJiraAuth", () => {
  let mod: typeof import("../../src/app/stores/auth");
  let configMod: typeof import("../../src/app/stores/config");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
    configMod = await import("../../src/app/stores/config");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.restoreAllMocks();
  });

  it("removes jira-auth from localStorage", () => {
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "s",
      expiresAt: Date.now() + 3600_000,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    expect(localStorageMock.getItem("github-tracker:jira-auth")).not.toBeNull();
    mod.clearJiraAuth();
    expect(localStorageMock.getItem("github-tracker:jira-auth")).toBeNull();
  });

  it("resets jiraAuth signal to null", () => {
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "s",
      expiresAt: Date.now() + 3600_000,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    mod.clearJiraAuth();
    expect(mod.jiraAuth()).toBeNull();
    expect(mod.isJiraAuthenticated()).toBe(false);
  });

  it("preserves all config.jira fields across clearJiraAuth", () => {
    configMod.updateJiraConfig({
      enabled: true,
      authMethod: "token",
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
      email: "user@example.com",
      issueKeyDetection: false,
      expandIssueDetails: true,
      customFields: [{ id: "customfield_10001", name: "Story Points" }],
      customScopes: [{ id: "customfield_10002", name: "Team" }],
    });
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "",
      expiresAt: Number.MAX_SAFE_INTEGER,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
      email: "user@example.com",
    });

    mod.clearJiraAuth();

    expect(configMod.config.jira?.enabled).toBe(true);
    expect(configMod.config.jira?.authMethod).toBe("token");
    expect(configMod.config.jira?.cloudId).toBe("c1");
    expect(configMod.config.jira?.siteUrl).toBe("https://x.atlassian.net");
    expect(configMod.config.jira?.siteName).toBe("X");
    expect(configMod.config.jira?.email).toBe("user@example.com");
    expect(configMod.config.jira?.issueKeyDetection).toBe(false);
    expect(configMod.config.jira?.expandIssueDetails).toBe(true);
    expect(configMod.config.jira?.customFields).toEqual([
      { id: "customfield_10001", name: "Story Points" },
    ]);
    expect(configMod.config.jira?.customScopes).toEqual([
      { id: "customfield_10002", name: "Team" },
    ]);
  });

  it("backfills missing cloudId, siteUrl, siteName, and email from jiraAuth when config.jira.enabled is true", () => {
    configMod.updateJiraConfig({
      enabled: true,
      authMethod: "token",
    });
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "",
      expiresAt: Number.MAX_SAFE_INTEGER,
      cloudId: "backfilled-cloud",
      siteUrl: "https://backfilled.atlassian.net",
      siteName: "Backfilled",
      email: "backfilled@example.com",
    });

    mod.clearJiraAuth();

    expect(configMod.config.jira?.enabled).toBe(true);
    expect(configMod.config.jira?.cloudId).toBe("backfilled-cloud");
    expect(configMod.config.jira?.siteUrl).toBe("https://backfilled.atlassian.net");
    expect(configMod.config.jira?.siteName).toBe("Backfilled");
    expect(configMod.config.jira?.email).toBe("backfilled@example.com");
  });
});

describe("clearAuth clears Jira auth via onAuthCleared", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.restoreAllMocks();
  });

  it("GitHub clearAuth removes jira-auth from localStorage", () => {
    localStorageMock.setItem("github-tracker:jira-auth", JSON.stringify({
      accessToken: "tok",
      sealedRefreshToken: "s",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    }));
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "s",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    mod.clearAuth();
    expect(localStorageMock.getItem("github-tracker:jira-auth")).toBeNull();
  });

  it("GitHub clearAuth resets jiraAuth signal to null", () => {
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "s",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    mod.clearAuth();
    expect(mod.jiraAuth()).toBeNull();
  });
});

describe("ensureJiraTokenValid", () => {
  let mod: typeof import("../../src/app/stores/auth");
  let configMod: typeof import("../../src/app/stores/config");

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
    configMod = await import("../../src/app/stores/config");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setFreshOAuthJiraAuth() {
    mod.setJiraAuth({
      accessToken: "fresh-access-tok",
      sealedRefreshToken: "sealed-refresh",
      expiresAt: Date.now() + 3600_000, // fresh: 1h from now
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
  }

  function setExpiredOAuthJiraAuth() {
    mod.setJiraAuth({
      accessToken: "expired-access-tok",
      sealedRefreshToken: "sealed-refresh",
      expiresAt: Date.now() + 60_000, // expiring: < 5min buffer
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
  }

  it("returns false when no jira auth", async () => {
    expect(await mod.ensureJiraTokenValid()).toBe(false);
  });

  it("returns true without refresh when token is fresh", async () => {
    setFreshOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn());
    const result = await mod.ensureJiraTokenValid();
    expect(result).toBe(true);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("returns true for API token mode without refresh (authMethod=token guard)", async () => {
    mod.setJiraAuth({
      accessToken: "sealed-api-token",
      sealedRefreshToken: "",
      expiresAt: Number.MAX_SAFE_INTEGER,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    configMod.updateJiraConfig({ authMethod: "token" });
    vi.stubGlobal("fetch", vi.fn());
    const result = await mod.ensureJiraTokenValid();
    expect(result).toBe(true);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("returns true for empty sealedRefreshToken without refresh (API token mode guard)", async () => {
    mod.setJiraAuth({
      accessToken: "sealed-api-token",
      sealedRefreshToken: "",
      expiresAt: Number.MAX_SAFE_INTEGER,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    vi.stubGlobal("fetch", vi.fn());
    const result = await mod.ensureJiraTokenValid();
    expect(result).toBe(true);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("calls refresh endpoint when token is near expiry", async () => {
    setExpiredOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: "new-access-tok",
        sealed_refresh_token: "new-sealed",
        expires_in: 3600,
      }),
    }));

    const result = await mod.ensureJiraTokenValid();
    expect(result).toBe(true);
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledWith(
      "/api/oauth/jira/refresh",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Requested-With": "fetch" }),
      })
    );
    expect(mod.jiraAuth()?.accessToken).toBe("new-access-tok");
    expect(mod.jiraAuth()?.sealedRefreshToken).toBe("new-sealed");
  });

  it("concurrent ensureJiraTokenValid calls share a single-flight promise", async () => {
    setExpiredOAuthJiraAuth();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: "new-tok",
        sealed_refresh_token: "new-sealed",
        expires_in: 3600,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const [r1, r2, r3] = await Promise.all([
      mod.ensureJiraTokenValid(),
      mod.ensureJiraTokenValid(),
      mod.ensureJiraTokenValid(),
    ]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(r3).toBe(true);
    // Only one actual fetch — concurrent calls share the same promise
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  describe("when the connection changes while a refresh is in flight", () => {
    const newAccount = {
      accessToken: "account-b-access",
      sealedRefreshToken: "account-b-sealed",
      cloudId: "c2",
      siteUrl: "https://b.atlassian.net",
      siteName: "B",
    };
    const refreshed = {
      ok: true,
      status: 200,
      json: async () => ({ access_token: "account-a-late", sealed_refresh_token: "account-a-late-sealed", expires_in: 3600 }),
    };

    function startRefresh() {
      setExpiredOAuthJiraAuth();
      let respond!: (resp: unknown) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => { respond = resolve; })));
      const result = mod.ensureJiraTokenValid();
      return { result, respond };
    }

    it("a late success leaves the newly connected account untouched", async () => {
      const { result, respond } = startRefresh();
      const connected = { ...newAccount, expiresAt: Date.now() + 3600_000 };
      mod.setJiraAuth(connected);
      respond(refreshed);

      expect(await result).toBe(true);
      expect(mod.jiraAuth()).toEqual(connected);
      expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBe(JSON.stringify(connected));
    });

    it("a late 401 does not disconnect the newly connected account", async () => {
      mockPushNotification.mockClear();
      const { result, respond } = startRefresh();
      const connected = { ...newAccount, expiresAt: Date.now() + 3600_000 };
      mod.setJiraAuth(connected);
      respond({ ok: false, status: 401 });

      expect(await result).toBe(true);
      expect(mod.jiraAuth()).toEqual(connected);
      expect(mockPushNotification).not.toHaveBeenCalled();
    });

    it.each([
      ["success", refreshed],
      ["401", { ok: false, status: 401 }],
      ["400", { ok: false, status: 400 }],
    ])("a late %s switches to an account another tab stored before its storage event arrives", async (_label, resp) => {
      const { result, respond } = startRefresh();
      const connected = { ...newAccount, expiresAt: Date.now() + 3600_000 };
      localStorageMock.setItem(mod.JIRA_AUTH_STORAGE_KEY, JSON.stringify(connected));
      respond(resp);

      expect(await result).toBe(true);
      expect(mod.jiraAuth()).toEqual(connected);
      expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBe(JSON.stringify(connected));
    });

    it.each([
      ["success", refreshed],
      ["401", { ok: false, status: 401 }],
    ])("a late %s changes nothing after the user removed the connection", async (_label, resp) => {
      mockPushNotification.mockClear();
      const { result, respond } = startRefresh();
      mod.clearJiraAuth();
      respond(resp);

      expect(await result).toBe(false);
      expect(mod.jiraAuth()).toBeNull();
      expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBeNull();
      expect(mockPushNotification).not.toHaveBeenCalled();
    });

    it("a late success leaves an API-token connection untouched", async () => {
      const { result, respond } = startRefresh();
      const connected = { ...newAccount, sealedRefreshToken: "", email: "b@example.com", expiresAt: Number.MAX_SAFE_INTEGER };
      mod.setJiraAuth(connected);
      respond(refreshed);

      expect(await result).toBe(true);
      expect(mod.jiraAuth()).toEqual(connected);
    });

    it("uses a token another tab refreshed before this tab started, without a request", async () => {
      setExpiredOAuthJiraAuth();
      const rotated = { ...mod.jiraAuth()!, accessToken: "rotated", sealedRefreshToken: "rotated-sealed", expiresAt: Date.now() + 3600_000 };
      localStorageMock.setItem(mod.JIRA_AUTH_STORAGE_KEY, JSON.stringify(rotated));
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      expect(await mod.ensureJiraTokenValid()).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mod.jiraAuth()).toEqual(rotated);
    });

    it("treats a connection another tab removed as disconnected", async () => {
      setExpiredOAuthJiraAuth();
      localStorageMock.removeItem(mod.JIRA_AUTH_STORAGE_KEY);
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      expect(await mod.ensureJiraTokenValid()).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mod.jiraAuth()).toBeNull();
    });

    it.each([
      ["an older connection", true],
      ["nothing", false],
    ])("refreshes the in-memory connection when a failed write left %s in storage", async (_label, hasOlder) => {
      if (hasOlder) mod.setJiraAuth({ ...newAccount, expiresAt: 0 });
      const setItem = vi.spyOn(localStorageMock, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
      setExpiredOAuthJiraAuth();
      setItem.mockRestore();
      const fetchMock = vi.fn().mockResolvedValue(refreshed);
      vi.stubGlobal("fetch", fetchMock);

      expect(await mod.ensureJiraTokenValid()).toBe(true);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({ sealed_refresh_token: "sealed-refresh" });
      expect(mod.jiraAuth()?.accessToken).toBe("account-a-late");
    });

    it("reports an expired replacement connection as unusable", async () => {
      const { result, respond } = startRefresh();
      mod.setJiraAuth({ ...newAccount, expiresAt: Date.now() - 1 });
      respond(refreshed);

      expect(await result).toBe(false);
      expect(mod.jiraAuth()?.accessToken).toBe(newAccount.accessToken);
    });

    it("uses the replacement connection when the refresh request itself fails", async () => {
      setExpiredOAuthJiraAuth();
      let fail!: (err: Error) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise((_resolve, reject) => { fail = reject; })));
      const result = mod.ensureJiraTokenValid();
      mod.setJiraAuth({ ...newAccount, expiresAt: Date.now() + 3600_000 });
      fail(new TypeError("Failed to fetch"));

      expect(await result).toBe(true);
    });

    it("treats a corrupt value another tab stored as disconnected", async () => {
      setExpiredOAuthJiraAuth();
      localStorageMock.setItem(mod.JIRA_AUTH_STORAGE_KEY, "{{x}}");

      expect(await mod.ensureJiraTokenValid()).toBe(false);
      expect(mod.jiraAuth()).toBeNull();
    });

    it("does not bring back a removed connection that storage refused to delete", async () => {
      setExpiredOAuthJiraAuth();
      vi.spyOn(localStorageMock, "removeItem").mockImplementation(() => { throw new Error("SecurityError"); });
      mod.clearJiraAuth();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      expect(await mod.ensureJiraTokenValid()).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mod.jiraAuth()).toBeNull();
    });

    it.each([
      ["a 400", { ok: false, status: 400 }],
      ["an incomplete body", { ok: true, status: 200, json: async () => ({ access_token: "only" }) }],
    ])("keeps an unchanged connection after %s", async (_label, resp) => {
      mockPushNotification.mockClear();
      const { result, respond } = startRefresh();
      const before = mod.jiraAuth();
      respond(resp);

      expect(await result).toBe(false);
      expect(mod.jiraAuth()).toEqual(before);
      expect(mockPushNotification).not.toHaveBeenCalled();
    });

    it("starts a new refresh after an unreadable response", async () => {
      setExpiredOAuthJiraAuth();
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("bad JSON")) })
        .mockResolvedValueOnce(refreshed);
      vi.stubGlobal("fetch", fetchMock);

      await expect(mod.ensureJiraTokenValid()).rejects.toThrow("bad JSON");
      expect(await mod.ensureJiraTokenValid()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("keeps the connection and refreshes it when storage cannot be read", async () => {
      setExpiredOAuthJiraAuth();
      vi.spyOn(localStorageMock, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(refreshed));

      expect(await mod.ensureJiraTokenValid()).toBe(true);
      expect(mod.jiraAuth()?.accessToken).toBe("account-a-late");
    });
  });

  it("failed refresh (401) clears Jira auth and pushes notification with JIRA_SETTINGS_ACTION", async () => {
    mockPushNotification.mockClear();
    setExpiredOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
    }));

    const result = await mod.ensureJiraTokenValid();
    expect(result).toBe(false);
    expect(mod.jiraAuth()).toBeNull();
    expect(mod.isJiraAuthenticated()).toBe(false);
    expect(mockPushNotification).toHaveBeenCalledWith(
      "jira:refresh",
      "Jira session expired — please reconnect in Settings.",
      "warning",
      false,
      { label: "Open Jira settings", href: "/settings#jira" }
    );
  });

  it("network error preserves tokens and returns false", async () => {
    setExpiredOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")));

    const result = await mod.ensureJiraTokenValid();
    expect(result).toBe(false);
    // Token preserved — network error is not auth failure
    expect(mod.jiraAuth()?.accessToken).toBe("expired-access-tok");
    expect(mod.isJiraAuthenticated()).toBe(true);
  });

  it("non-401 server error preserves tokens and returns false", async () => {
    setExpiredOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 503,
    }));

    const result = await mod.ensureJiraTokenValid();
    expect(result).toBe(false);
    expect(mod.jiraAuth()?.accessToken).toBe("expired-access-tok");
  });

  it("uses fallback expiresAt of 3600s when refresh response expires_in is 0", async () => {
    setExpiredOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: "new-access-tok",
        sealed_refresh_token: "new-sealed",
        expires_in: 0,
      }),
    }));

    const before = Date.now();
    const result = await mod.ensureJiraTokenValid();
    const after = Date.now();

    expect(result).toBe(true);
    expect(mod.jiraAuth()?.accessToken).toBe("new-access-tok");
    expect(mod.jiraAuth()?.sealedRefreshToken).toBe("new-sealed");
    const expiresAt = mod.jiraAuth()!.expiresAt;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
    expect(expiresAt).toBeLessThanOrEqual(after + 3600_000);
  });

  it("uses fallback expiresAt of 3600s when refresh response expires_in is negative", async () => {
    setExpiredOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: "new-access-tok",
        sealed_refresh_token: "new-sealed",
        expires_in: -1,
      }),
    }));

    const before = Date.now();
    const result = await mod.ensureJiraTokenValid();
    const after = Date.now();

    expect(result).toBe(true);
    expect(mod.jiraAuth()?.accessToken).toBe("new-access-tok");
    expect(mod.jiraAuth()?.sealedRefreshToken).toBe("new-sealed");
    const expiresAt = mod.jiraAuth()!.expiresAt;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
    expect(expiresAt).toBeLessThanOrEqual(after + 3600_000);
  });

  it("uses fallback expiresAt of 3600s when refresh response expires_in is missing", async () => {
    setExpiredOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: "new-access-tok",
        sealed_refresh_token: "new-sealed",
      }),
    }));

    const before = Date.now();
    const result = await mod.ensureJiraTokenValid();
    const after = Date.now();

    expect(result).toBe(true);
    expect(mod.jiraAuth()?.accessToken).toBe("new-access-tok");
    expect(mod.jiraAuth()?.sealedRefreshToken).toBe("new-sealed");
    const expiresAt = mod.jiraAuth()!.expiresAt;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
    expect(expiresAt).toBeLessThanOrEqual(after + 3600_000);
  });

  it("returns false and preserves auth state when refresh response is missing sealed_refresh_token", async () => {
    setExpiredOAuthJiraAuth();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: "new-tok",
        expires_in: 3600,
      }),
    }));

    const result = await mod.ensureJiraTokenValid();
    expect(result).toBe(false);
    expect(mod.jiraAuth()?.accessToken).toBe("expired-access-tok");
    expect(mod.jiraAuth()?.sealedRefreshToken).toBe("sealed-refresh");
  });
});

describe("cross-tab Jira auth sync", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("updates jiraAuth signal when another tab writes a new value", () => {
    const newState = {
      accessToken: "new-tok-from-other-tab",
      sealedRefreshToken: "new-sealed",
      expiresAt: 9999999999999,
      cloudId: "c2",
      siteUrl: "https://y.atlassian.net",
      siteName: "Y",
    };
    localStorageMock.setItem("github-tracker:jira-auth", JSON.stringify(newState));

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:jira-auth",
      newValue: JSON.stringify(newState),
    }));

    expect(mod.jiraAuth()?.accessToken).toBe("new-tok-from-other-tab");
  });

  it("resets jiraAuth signal to null when another tab removes the key", () => {
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "s",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });
    localStorageMock.removeItem("github-tracker:jira-auth");

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:jira-auth",
      newValue: null,
    }));

    expect(mod.jiraAuth()).toBeNull();
  });

  it("ignores a delayed event for a write made before this tab connected an account", () => {
    const connected = {
      accessToken: "tok",
      sealedRefreshToken: "s",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    };
    mod.setJiraAuth(connected);

    window.dispatchEvent(new StorageEvent("storage", { key: "github-tracker:jira-auth", newValue: null }));
    expect(mod.jiraAuth()).toEqual(connected);
  });

  it("uses the event's value when storage cannot be read", () => {
    vi.spyOn(localStorageMock, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    const other = { accessToken: "b", sealedRefreshToken: "s", expiresAt: 1, cloudId: "c2", siteUrl: "https://y.atlassian.net", siteName: "Y" };

    window.dispatchEvent(new StorageEvent("storage", { key: "github-tracker:jira-auth", newValue: JSON.stringify(other) }));
    expect(mod.jiraAuth()).toEqual(other);
  });

  it("does not react to unrelated storage keys", () => {
    mod.setJiraAuth({
      accessToken: "tok",
      sealedRefreshToken: "s",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://x.atlassian.net",
      siteName: "X",
    });

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:config",
      newValue: null,
    }));

    expect(mod.jiraAuth()?.accessToken).toBe("tok");
  });
});

describe("JiraConfigSchema defaults", () => {
  it("parse({}) produces correct defaults", async () => {
    vi.resetModules();
    const { JiraConfigSchema } = await import("../../src/shared/schemas");
    const result = JiraConfigSchema.parse({});
    expect(result.enabled).toBe(false);
    expect(result.authMethod).toBe("oauth");
    expect(result.issueKeyDetection).toBe(true);
    expect(result.cloudId).toBeUndefined();
    expect(result.siteUrl).toBeUndefined();
    expect(result.siteName).toBeUndefined();
    expect(result.email).toBeUndefined();
  });

  it("parse with partial fields fills defaults for missing ones", async () => {
    vi.resetModules();
    const { JiraConfigSchema } = await import("../../src/shared/schemas");
    const result = JiraConfigSchema.parse({ enabled: true, authMethod: "token", cloudId: "c1" });
    expect(result.enabled).toBe(true);
    expect(result.authMethod).toBe("token");
    expect(result.cloudId).toBe("c1");
    expect(result.issueKeyDetection).toBe(true); // default preserved
    expect(result.siteUrl).toBeUndefined();
  });

  it("ConfigSchema.parse({}) nests jira with correct defaults", async () => {
    vi.resetModules();
    const { ConfigSchema } = await import("../../src/shared/schemas");
    const result = ConfigSchema.parse({});
    expect(result.jira.enabled).toBe(false);
    expect(result.jira.authMethod).toBe("oauth");
    expect(result.jira.issueKeyDetection).toBe(true);
  });

  it("ConfigSchema preserves existing non-jira fields when jira defaults apply", async () => {
    vi.resetModules();
    const { ConfigSchema } = await import("../../src/shared/schemas");
    const result = ConfigSchema.parse({ theme: "dark", refreshInterval: 120 });
    expect(result.theme).toBe("dark");
    expect(result.refreshInterval).toBe(120);
    expect(result.jira.enabled).toBe(false);
  });
});

describe("setAuthFromPat", () => {
  let mod: typeof import("../../src/app/stores/auth");
  let configMod: typeof import("../../src/app/stores/config");

  const testUser = { login: "testuser", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Test User" };

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
    configMod = await import("../../src/app/stores/config");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.restoreAllMocks();
  });

  it("stores token in localStorage", () => {
    mod.setAuthFromPat("ghp_testtoken123", testUser);
    expect(localStorageMock.getItem("github-tracker:auth-token")).toBe("ghp_testtoken123");
  });

  it("sets token signal", () => {
    mod.setAuthFromPat("ghp_testtoken123", testUser);
    expect(mod.token()).toBe("ghp_testtoken123");
  });

  it("populates user signal", () => {
    mod.setAuthFromPat("ghp_testtoken123", testUser);
    expect(mod.user()).toEqual(testUser);
  });

  it("sets isAuthenticated to true", () => {
    mod.setAuthFromPat("ghp_testtoken123", testUser);
    expect(mod.isAuthenticated()).toBe(true);
  });

  it("sets config.authMethod to 'pat'", () => {
    mod.setAuthFromPat("ghp_testtoken123", testUser);
    expect(configMod.config.authMethod).toBe("pat");
  });

  it("clearAuth resets authMethod to 'oauth'", () => {
    mod.setAuthFromPat("ghp_testtoken123", testUser);
    expect(configMod.config.authMethod).toBe("pat");
    mod.clearAuth();
    expect(configMod.config.authMethod).toBe("oauth");
  });

  it("persists provided valid patExpiresAt and clears PAT_EXPIRY_DISMISSED_KEY", () => {
    localStorageMock.setItem(PAT_EXPIRY_DISMISSED_KEY, "2026-12-01:7d");
    mod.setAuthFromPat("ghp_testtoken123", testUser, "2027-06-01");
    expect(configMod.config.authMethod).toBe("pat");
    expect(configMod.config.patExpiresAt).toBe("2027-06-01");
    expect(localStorageMock.getItem(PAT_EXPIRY_DISMISSED_KEY)).toBeNull();
  });

  it("normalizes empty string and invalid calendar dates ('2026-02-29') to null", () => {
    mod.setAuthFromPat("ghp_testtoken123", testUser, "");
    expect(configMod.config.authMethod).toBe("pat");
    expect(configMod.config.patExpiresAt).toBeNull();

    mod.setAuthFromPat("ghp_testtoken123", testUser, "2026-02-29");
    expect(configMod.config.authMethod).toBe("pat");
    expect(configMod.config.patExpiresAt).toBeNull();
  });

  it("clears stale patExpiresAt and PAT_EXPIRY_DISMISSED_KEY when patExpiresAt is omitted", () => {
    mod.setAuthFromPat("ghp_old", testUser, "2027-06-01");
    localStorageMock.setItem(PAT_EXPIRY_DISMISSED_KEY, "2027-06-01:7d");
    expect(configMod.config.patExpiresAt).toBe("2027-06-01");

    mod.setAuthFromPat("ghp_new", testUser);
    expect(configMod.config.authMethod).toBe("pat");
    expect(configMod.config.patExpiresAt).toBeNull();
    expect(localStorageMock.getItem(PAT_EXPIRY_DISMISSED_KEY)).toBeNull();
  });
});

describe("setAuthFromPat — identity switch", () => {
  let mod: typeof import("../../src/app/stores/auth");

  const userA = { login: "usera", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "User A" };
  const userB = { login: "userb", avatar_url: "https://avatars.githubusercontent.com/u/2", name: "User B" };

  beforeEach(async () => {
    localStorageMock.clear();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.restoreAllMocks();
  });

  it("does not run onAuthCleared callbacks on the first setAuthFromPat call (no previous identity)", () => {
    const cb = vi.fn();
    mod.onAuthCleared(cb);
    mod.setAuthFromPat("ghp_token1", userA);
    expect(cb).not.toHaveBeenCalled();
  });

  it("does not run onAuthCleared callbacks when replacing a token for the same identity (case-insensitive)", () => {
    mod.setAuthFromPat("ghp_token1", userA);
    const cb = vi.fn();
    mod.onAuthCleared(cb);
    mod.setAuthFromPat("ghp_token2", { ...userA, login: userA.login.toUpperCase() });
    expect(cb).not.toHaveBeenCalled();
  });

  it("runs onAuthCleared callbacks when setAuthFromPat switches to a different GitHub identity", () => {
    mod.setAuthFromPat("ghp_token1", userA);
    const cb = vi.fn();
    mod.onAuthCleared(cb);
    mod.setAuthFromPat("ghp_token2", userB);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(mod.user()).toEqual(userB);
  });

  it("still adopts the new identity even if a registered callback throws during an identity switch", () => {
    mod.setAuthFromPat("ghp_token1", userA);
    mod.onAuthCleared(() => {
      throw new Error("boom");
    });
    expect(() => mod.setAuthFromPat("ghp_token2", userB)).not.toThrow();
    expect(mod.user()).toEqual(userB);
    expect(mod.token()).toBe("ghp_token2");
  });

  it("clears config, view, dep-meta, and dashboard-bodies localStorage keys on a genuine identity switch", () => {
    mod.setAuthFromPat("ghp_token1", userA);
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    localStorageMock.setItem("github-tracker:dep-meta", '{"1":{}}');
    localStorageMock.setItem("github-tracker:dashboard-bodies", '{"DASH_1":{"updatedAt":"2026-04-01T00:00:00Z","deps":[]}}');

    mod.setAuthFromPat("ghp_token2", userB);

    expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:view")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:dep-meta")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:dashboard-bodies")).toBeNull();
  });

  it("preserves config, view, dep-meta, and dashboard-bodies localStorage keys when replacing a token for the same identity", () => {
    mod.setAuthFromPat("ghp_token1", userA);
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    localStorageMock.setItem("github-tracker:dep-meta", '{"1":{}}');
    localStorageMock.setItem("github-tracker:dashboard-bodies", '{"DASH_1":{"updatedAt":"2026-04-01T00:00:00Z","deps":[]}}');

    mod.setAuthFromPat("ghp_token2", userA);

    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
    expect(localStorageMock.getItem("github-tracker:dep-meta")).toBe('{"1":{}}');
    expect(localStorageMock.getItem("github-tracker:dashboard-bodies")).toBe(
      '{"DASH_1":{"updatedAt":"2026-04-01T00:00:00Z","deps":[]}}'
    );
  });
});

describe("identityEpoch and clearSnapshot integration", () => {
  let mod: typeof import("../../src/app/stores/auth");

  beforeEach(async () => {
    localStorageMock.clear();
    mockClearCache.mockReset().mockResolvedValue(undefined);
    mockClearSnapshot.mockReset().mockResolvedValue(undefined);
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401, json: () => Promise.resolve({}) }));
  });

  afterEach(async () => {
    mod._resetAuthVerificationState();
    await new Promise((r) => setTimeout(r, 50));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("clearAuth() calls clearSnapshot() and increments identityEpoch()", () => {
    const beforeEpoch = mod.identityEpoch();
    mod.clearAuth();
    expect(mod.identityEpoch()).toBe(beforeEpoch + 1);
    expect(mockClearSnapshot).toHaveBeenCalledTimes(1);
  });

  it("expireToken() calls clearSnapshot() and increments identityEpoch()", () => {
    const beforeEpoch = mod.identityEpoch();
    mod.expireToken();
    expect(mod.identityEpoch()).toBe(beforeEpoch + 1);
    expect(mockClearSnapshot).toHaveBeenCalledTimes(1);
  });

  it("cross-tab auth-key removal calls clearSnapshot() and increments identityEpoch()", () => {
    const replaceMock = vi.fn();
    vi.stubGlobal("location", { href: window.location.href, replace: replaceMock });
    mod.setAuth({ access_token: "ghs_abc" });
    localStorageMock.removeItem("github-tracker:auth-token");

    const beforeEpoch = mod.identityEpoch();
    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: null,
    }));

    expect(mod.identityEpoch()).toBe(beforeEpoch + 1);
    expect(mockClearSnapshot).toHaveBeenCalled();
    expect(replaceMock).toHaveBeenCalledWith("/login");
  });

  it("cross-tab token change to a different identity increments identityEpoch() and clears the snapshot before reload", async () => {
    mod.setAuthFromPat("ghs_old", { login: "alice", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Alice" });
    mockClearSnapshot.mockClear();
    const beforeEpoch = mod.identityEpoch();
    let epochAtReload = -1;
    let snapshotClearsAtReload = -1;

    const reloadSpy = vi.spyOn(mod.crossTabReload, "reloadForIdentitySwitch").mockImplementation(() => {
      epochAtReload = mod.identityEpoch();
      snapshotClearsAtReload = mockClearSnapshot.mock.calls.length;
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "bob", avatar_url: "https://avatars.githubusercontent.com/u/2", name: "Bob" }),
    }));

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghs_bob_token",
    }));

    await new Promise((r) => setTimeout(r, 50));

    expect(reloadSpy).toHaveBeenCalledOnce();
    expect(epochAtReload).toBe(beforeEpoch + 1);
    expect(mod.identityEpoch()).toBe(beforeEpoch + 1);
    expect(snapshotClearsAtReload).toBe(1);
    expect(mockClearSnapshot).toHaveBeenCalledOnce();
  });

  it("same-user token rotation does NOT increment identityEpoch() or clear the snapshot", async () => {
    mod.setAuthFromPat("ghs_old", { login: "alice", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Alice" });
    mockClearSnapshot.mockClear();
    const beforeEpoch = mod.identityEpoch();
    const reloadSpy = vi.spyOn(mod.crossTabReload, "reloadForIdentitySwitch").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "ALICE", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Alice" }),
    }));

    window.dispatchEvent(new StorageEvent("storage", {
      key: "github-tracker:auth-token",
      newValue: "ghs_alice_rotated",
    }));

    await new Promise((r) => setTimeout(r, 50));

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(mod.identityEpoch()).toBe(beforeEpoch);
    expect(mockClearSnapshot).not.toHaveBeenCalled();
  });

  describe("persistence while a cross-tab token change is being checked", () => {
    const ALICE = { login: "alice", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Alice" };

    afterEach(async () => {
      const fp = await import("../../src/app/lib/field-persistence");
      fp.resumePersistence();
    });

    // `userResponse` may be a factory so a rejection is only created when fetch is called.
    async function setup(userResponse: Promise<unknown> | (() => Promise<unknown>)) {
      const config = await import("../../src/app/stores/config");
      mod.setAuthFromPat("ghs_old", ALICE);
      config.flushConfigPersistence();
      localStorageMock.removeItem("github-tracker:config");

      vi.spyOn(mod.crossTabReload, "reloadForIdentitySwitch").mockImplementation(() => {});
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => (typeof userResponse === "function" ? userResponse() : userResponse)),
      );
      window.dispatchEvent(new StorageEvent("storage", {
        key: "github-tracker:auth-token",
        newValue: "ghs_rotated",
      }));

      // A change made while the check is outstanding must not be written.
      config.updateConfig({ theme: "dracula" });
      config.flushConfigPersistence();
      expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
      return config;
    }

    it("resumes writes once the /user check confirms the same user", async () => {
      const okAlice = { ok: true, status: 200, json: () => Promise.resolve({ ...ALICE, login: "ALICE" }) };
      const config = await setup(Promise.resolve(okAlice));
      await new Promise((r) => setTimeout(r, 50));

      config.updateConfig({ theme: "forest" });
      config.flushConfigPersistence();
      expect(JSON.parse(localStorageMock.getItem("github-tracker:config") ?? "{}").theme).toBe("forest");
    });

    it("stays paused when the check finds a different identity and the tab is reloading", async () => {
      const okBob = {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ login: "bob", avatar_url: "https://avatars.githubusercontent.com/u/2", name: "Bob" }),
      };
      const config = await setup(Promise.resolve(okBob));
      await new Promise((r) => setTimeout(r, 50));

      config.updateConfig({ theme: "forest" });
      config.flushConfigPersistence();
      expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
    });

    it("stays paused and warns when the /user check fails, because the account was never confirmed", async () => {
      mockPushNotification.mockClear();
      const config = await setup(Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({}) }));
      await new Promise((r) => setTimeout(r, 50));

      config.updateConfig({ theme: "forest" });
      config.flushConfigPersistence();
      expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
      expect(mockPushNotification).toHaveBeenCalledWith(
        "auth:cross-tab-unconfirmed",
        expect.stringContaining("couldn't confirm which one"),
        "warning",
      );
    });

    it("stays paused and warns when the /user request errors or times out", async () => {
      mockPushNotification.mockClear();
      const config = await setup(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
      await new Promise((r) => setTimeout(r, 50));

      config.updateConfig({ theme: "forest" });
      config.flushConfigPersistence();
      expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
      expect(mockPushNotification).toHaveBeenCalledWith(
        "auth:cross-tab-unconfirmed",
        expect.any(String),
        "warning",
      );
    });

    it("sends the /user check with a timeout signal", async () => {
      const okAlice = { ok: true, status: 200, json: () => Promise.resolve({ ...ALICE, login: "ALICE" }) };
      await setup(Promise.resolve(okAlice));
      const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
      expect(init.signal).toBeInstanceOf(AbortSignal);
      await new Promise((r) => setTimeout(r, 50));
    });

    it("on resume, adopts what the other tab saved meanwhile and writes this tab's own change", async () => {
      const configModule = await import("../../src/app/stores/config");
      let dispose!: () => void;
      createRoot((d) => {
        dispose = d;
        configModule.initConfigPersistence();
      });
      try {
        let release!: (value: unknown) => void;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        await setup(() => held);
        // Another tab saves while this tab's identity check is outstanding.
        localStorageMock.setItem(
          "github-tracker:config",
          JSON.stringify({ ...JSON.parse(JSON.stringify(configModule.config)), refreshInterval: 120 }),
        );
        expect(configModule.config.refreshInterval).not.toBe(120);

        release({ ok: true, status: 200, json: () => Promise.resolve({ ...ALICE, login: "ALICE" }) });
        await new Promise((r) => setTimeout(r, 400));

        expect(configModule.config.refreshInterval).toBe(120);
        expect(JSON.parse(localStorageMock.getItem("github-tracker:config") ?? "{}").theme).toBe("dracula");
      } finally {
        dispose();
      }
    });

    it("resumes persistence after a failed cross-tab check when this tab explicitly signs out and signs back in", async () => {
      const config = await setup(Promise.resolve({ ok: false, status: 403 }));
      await new Promise((r) => setTimeout(r, 50));

      // Persistence stayed paused after the failed cross-tab check
      config.updateConfig({ theme: "dracula" });
      config.flushConfigPersistence();
      expect(localStorageMock.getItem("github-tracker:config")).toBeNull();

      // Explicit local sign-out and sign-in claims ownership and resumes persistence
      mod.clearAuth();
      mod.setAuthFromPat("ghp_" + "b".repeat(36), ALICE, "2027-06-01");
      config.updateConfig({ theme: "forest" });
      config.flushConfigPersistence();

      const saved = JSON.parse(localStorageMock.getItem("github-tracker:config") ?? "{}") as {
        theme?: string;
        patExpiresAt?: string | null;
      };
      expect(saved.theme).toBe("forest");
      expect(saved.patExpiresAt).toBe("2027-06-01");
    });

    it("does not re-suspend persistence when local sign-in runs during an in-flight cross-tab check", async () => {
      let release!: (v: unknown) => void;
      const config = await setup(new Promise((resolve) => { release = resolve; }));

      mod.setAuthFromPat("ghp_" + "c".repeat(36), ALICE);
      release({ ok: true, status: 200, json: () => Promise.resolve(ALICE) });
      await new Promise((r) => setTimeout(r, 50));

      config.updateConfig({ theme: "nord" });
      config.flushConfigPersistence();
      expect(JSON.parse(localStorageMock.getItem("github-tracker:config") ?? "{}").theme).toBe("nord");
    });

    it("does not adopt another user's on-disk config when local re-auth reclaims a suspended tab", async () => {
      const configModule = await import("../../src/app/stores/config");
      let dispose!: () => void;
      createRoot((d) => {
        dispose = d;
        configModule.initConfigPersistence();
      });

      try {
        mod.setAuthFromPat("ghp_" + "a".repeat(36), ALICE);
        configModule.updateConfig({ selectedOrgs: ["alice-org"], theme: "nord" });
        configModule.flushConfigPersistence();

        // Another tab switches to Bob and writes Bob's config + token to localStorage,
        // while this tab's /user check fails and leaves persistence suspended.
        localStorageMock.setItem(
          "github-tracker:config",
          JSON.stringify({ selectedOrgs: ["bob-secret-org"], theme: "dracula" }),
        );
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));
        window.dispatchEvent(new StorageEvent("storage", {
          key: "github-tracker:auth-token",
          newValue: "ghp_" + "b".repeat(36),
        }));
        await new Promise((r) => setTimeout(r, 50));

        // User re-enters Alice's token in this tab: must NOT adopt Bob's on-disk config,
        // and must overwrite localStorage with Alice's own config.
        mod.setAuthFromPat("ghp_" + "d".repeat(36), ALICE);
        configModule.flushConfigPersistence();

        expect(configModule.config.selectedOrgs).toEqual(["alice-org"]);
        expect(configModule.config.theme).toBe("nord");
        const stored = JSON.parse(localStorageMock.getItem("github-tracker:config") ?? "{}") as {
          selectedOrgs?: string[];
          theme?: string;
        };
        expect(stored.selectedOrgs).toEqual(["alice-org"]);
        expect(stored.theme).toBe("nord");
      } finally {
        dispose();
      }
    });
  });

  it("clearIdentityData() invokes clearSnapshot() synchronously before clearCache() resolves, awaits both, and survives either rejecting", async () => {
    const order: string[] = [];
    let resolveCache!: () => void;
    let resolveSnapshot!: () => void;

    mockClearCache.mockImplementation(() => {
      order.push("clearCache:called");
      return new Promise<void>((resolve) => {
        resolveCache = () => {
          order.push("clearCache:resolved");
          resolve();
        };
      });
    });

    mockClearSnapshot.mockImplementation(() => {
      order.push("clearSnapshot:called");
      return new Promise<void>((resolve) => {
        resolveSnapshot = () => {
          order.push("clearSnapshot:resolved");
          resolve();
        };
      });
    });

    const beforeEpoch = mod.identityEpoch();
    let settled = false;
    const clearPromise = mod.clearIdentityData().then(() => {
      settled = true;
      return undefined;
    });

    // Both clearSnapshot and clearCache are invoked synchronously before the first await resolves
    expect(mod.identityEpoch()).toBe(beforeEpoch + 1);
    expect(order).toEqual(["clearSnapshot:called", "clearCache:called"]);
    expect(settled).toBe(false);

    resolveCache();
    await Promise.resolve();
    await Promise.resolve();
    // Still waiting on snapshotClear
    expect(settled).toBe(false);

    resolveSnapshot();
    await clearPromise;
    expect(settled).toBe(true);
    expect(order).toEqual([
      "clearSnapshot:called",
      "clearCache:called",
      "clearCache:resolved",
      "clearSnapshot:resolved",
    ]);

    // Survives clearCache rejecting and still awaits clearSnapshot
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockClearCache.mockRejectedValueOnce(new Error("cache error"));
    mockClearSnapshot.mockRejectedValueOnce(new Error("snapshot error"));
    await expect(mod.clearIdentityData()).resolves.toBeUndefined();
  });

  it("clearIdentityData() removes PAT_EXPIRY_DISMISSED_KEY synchronously", async () => {
    localStorageMock.setItem(PAT_EXPIRY_DISMISSED_KEY, "2027-06-01:7d");
    let resolveCache!: () => void;
    mockClearCache.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveCache = resolve; })
    );

    const promise = mod.clearIdentityData();
    expect(localStorageMock.getItem(PAT_EXPIRY_DISMISSED_KEY)).toBeNull();
    resolveCache();
    await promise;
  });
});

describe("completeOAuthLogin", () => {
  let mod: typeof import("../../src/app/stores/auth");
  let configMod: typeof import("../../src/app/stores/config");

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorageMock.clear();
    mockClearCache.mockReset().mockResolvedValue(undefined);
    mockClearSnapshot.mockReset().mockResolvedValue(undefined);
    mockCaptureException.mockReset();
    mockPushNotification.mockReset();
    mockDismissNotificationBySource.mockReset();
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
    configMod = await import("../../src/app/stores/config");
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects blank or whitespace-only token without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(await mod.completeOAuthLogin("")).toBe(false);
    expect(await mod.completeOAuthLogin("   \t\n  ")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorageMock.getItem(mod.AUTH_STORAGE_KEY)).toBeNull();
  });

  it("retries up to 3x on transient 401 and succeeds on check #3 with authMethod='oauth'", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ login: "oauthuser", avatar_url: "https://github.com/u.png", name: "OAuth User" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const promise = mod.completeOAuthLogin("gho_valid_retry");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;

    expect(result).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mod.token()).toBe("gho_valid_retry");
    expect(mod.user()?.login).toBe("oauthuser");
    expect(configMod.config.authMethod).toBe("oauth");
    expect(localStorageMock.getItem(mod.AUTH_STORAGE_KEY)).toBe("gho_valid_retry");
  });

  it("returns false on 3x 401 failure without writing AUTH_STORAGE_KEY or touching config/view/jira-auth/LAST_USER_STORAGE_KEY", async () => {
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    localStorageMock.setItem(mod.LAST_USER_STORAGE_KEY, "alice");
    mod.setJiraAuth({
      accessToken: "atl-alice",
      sealedRefreshToken: "sealed",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://alice.atlassian.net",
      siteName: "Alice",
    });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({}),
    }));

    const promise = mod.completeOAuthLogin("gho_bad");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;

    expect(result).toBe(false);
    expect(mod.token()).toBeNull();
    expect(localStorageMock.getItem(mod.AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBe("alice");
    expect(mod.jiraAuth()?.accessToken).toBe("atl-alice");
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("returns false without throwing TypeError when 200 response returns malformed JSON ({})", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    }));

    const result = await mod.completeOAuthLogin("gho_malformed");
    expect(result).toBe(false);
    expect(mod.token()).toBeNull();
    expect(localStorageMock.getItem(mod.AUTH_STORAGE_KEY)).toBeNull();
  });

  it.each<[string, () => Promise<unknown>]>([
    ["the retry throws a network error", () => Promise.reject(new TypeError("Failed to fetch"))],
    [
      "the retry returns a non-401 error status",
      () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }),
    ],
    [
      "the retry returns 200 with an unparseable user payload",
      () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    ],
    [
      "the retry returns 200 with a body that is not valid JSON",
      () => Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("Unexpected token")),
      }),
    ],
  ])("returns false without persisting auth or wiping state when %s", async (_label, retryResponse) => {
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem(mod.LAST_USER_STORAGE_KEY, "alice");
    mod.setJiraAuth({
      accessToken: "atl-alice",
      sealedRefreshToken: "sealed",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://alice.atlassian.net",
      siteName: "Alice",
    });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) })
      .mockImplementationOnce(retryResponse);
    vi.stubGlobal("fetch", fetchMock);

    const promise = mod.completeOAuthLogin("gho_retry_fail");
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;

    expect(result).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mod.token()).toBeNull();
    expect(localStorageMock.getItem(mod.AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBe("alice");
    expect(mod.jiraAuth()?.accessToken).toBe("atl-alice");
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("awaits cross-identity wipe before calling setAuth() on User A -> expireToken -> User B", async () => {
    mod.setAuthFromPat("ghp_a", { login: "usera", avatar_url: "", name: "User A" });
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setJiraAuth({
      accessToken: "atl-a",
      sealedRefreshToken: "sealed-a",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://a.atlassian.net",
      siteName: "A",
    });
    mod.expireToken();

    let resolveCache!: () => void;
    mockClearCache.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveCache = resolve; })
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "UserB", avatar_url: "https://github.com/b.png", name: "User B" }),
    }));

    let settled = false;
    const promise = mod.completeOAuthLogin("gho_userb").then((res) => {
      settled = true;
      return res;
    });

    await vi.waitFor(() => expect(mockClearCache).toHaveBeenCalledTimes(1));
    // clearCache is still pending — AUTH_STORAGE_KEY must NOT be written yet
    expect(settled).toBe(false);
    expect(localStorageMock.getItem(mod.AUTH_STORAGE_KEY)).toBeNull();
    expect(mod.jiraAuth()).toBeNull();
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBeNull();
    expect(localStorageMock.getItem("github-tracker:view")).toBeNull();

    resolveCache();
    expect(await promise).toBe(true);
    expect(localStorageMock.getItem(mod.AUTH_STORAGE_KEY)).toBe("gho_userb");
    expect(localStorageMock.getItem(mod.LAST_USER_STORAGE_KEY)).toBe("userb");
    expect(configMod.config.authMethod).toBe("oauth");
  });

  it("wipes Jira auth fail-closed on unknown_with_jira while preserving config and view", async () => {
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setJiraAuth({
      accessToken: "atl-legacy",
      sealedRefreshToken: "sealed",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://legacy.atlassian.net",
      siteName: "Legacy",
    });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "alice", avatar_url: "", name: "Alice" }),
    }));

    expect(await mod.completeOAuthLogin("gho_alice")).toBe(true);
    expect(mod.jiraAuth()).toBeNull();
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
  });

  it("preserves jira-auth, config, and view on same-user case-insensitive OAuth re-auth", async () => {
    mod.setAuthFromPat("ghp_a", { login: "Alice", avatar_url: "", name: "Alice" });
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setJiraAuth({
      accessToken: "atl-alice",
      sealedRefreshToken: "sealed",
      expiresAt: 9999999999999,
      cloudId: "c1",
      siteUrl: "https://alice.atlassian.net",
      siteName: "Alice",
    });
    mod.expireToken();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "alice", avatar_url: "", name: "Alice" }),
    }));

    expect(await mod.completeOAuthLogin("gho_alice_new")).toBe(true);
    expect(mod.jiraAuth()?.accessToken).toBe("atl-alice");
    expect(localStorageMock.getItem(mod.JIRA_AUTH_STORAGE_KEY)).not.toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(localStorageMock.getItem("github-tracker:view")).toBe('{"lastActiveTab":"actions"}');
  });

  it("clears config.patExpiresAt to null and removes PAT_EXPIRY_DISMISSED_KEY", async () => {
    mod.setAuthFromPat("ghp_a", { login: "alice", avatar_url: "", name: "Alice" }, "2027-06-01");
    localStorageMock.setItem(PAT_EXPIRY_DISMISSED_KEY, "2027-06-01:7d");
    expect(configMod.config.patExpiresAt).toBe("2027-06-01");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ login: "alice", avatar_url: "", name: "Alice" }),
    }));

    expect(await mod.completeOAuthLogin("gho_alice_oauth")).toBe(true);
    expect(configMod.config.authMethod).toBe("oauth");
    expect(configMod.config.patExpiresAt).toBeNull();
    expect(localStorageMock.getItem(PAT_EXPIRY_DISMISSED_KEY)).toBeNull();
  });
});

describe("handleRuntimeUnauthorized", () => {
  let mod: typeof import("../../src/app/stores/auth");
  let redirectSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    localStorageMock.clear();
    mockCaptureException.mockReset();
    mockPushNotification.mockReset();
    mockDismissNotificationBySource.mockReset();
    mockFetchGitHubStatus.mockReset().mockResolvedValue(undefined);
    mockIsGitHubApiOutage.mockReset().mockReturnValue(false);
    mockGetGitHubStatus.mockReset().mockReturnValue(null);
    vi.resetModules();
    mod = await import("../../src/app/stores/auth");
    redirectSpy = vi.spyOn(mod.authNavigation, "redirectToLogin").mockImplementation(() => {});
  });

  afterEach(() => {
    mod._resetAuthVerificationState();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("confirmed 3x 401 captures sanitized Sentry event (with valid githubRequestId), expires token once, and redirects once", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal("fetch", fetchMock);
    localStorageMock.setItem("github-tracker:config", '{"theme":"dark"}');
    localStorageMock.setItem("github-tracker:view", '{"lastActiveTab":"actions"}');
    mod.setAuth({ access_token: "ghp_secret_runtime_token" });

    const promise = mod.handleRuntimeUnauthorized("ghp_secret_runtime_token", {
      endpointKind: "graphql",
      requestId: "AB12:34CD:56EF",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const outcome = await promise;

    expect(outcome).toBe("expired");
    expect(fetchMock).toHaveBeenCalledTimes(2); // triggering call was #1, retries #2 and #3
    expect(mod.token()).toBeNull();
    expect(localStorageMock.getItem(mod.AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorageMock.getItem("github-tracker:config")).toBe('{"theme":"dark"}');
    expect(redirectSpy).toHaveBeenCalledOnce();
    expect(mockCaptureException).toHaveBeenCalledOnce();
    const [err, opts] = mockCaptureException.mock.calls[0] as [Error, { tags: Record<string, string> }];
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("Confirmed GitHub 401 — expiring token");
    expect(JSON.stringify(opts)).not.toContain("ghp_secret_runtime_token");
    expect(opts.tags.source).toBe("auth-runtime-401");
    expect(opts.tags.endpointKind).toBe("graphql");
    expect(opts.tags.githubRequestId).toBe("AB12:34CD:56EF");
  });

  it("rejects invalid githubRequestId header characters from Sentry tags", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    mod.setAuth({ access_token: "ghp_bad_reqid" });

    const promise = mod.handleRuntimeUnauthorized("ghp_bad_reqid", {
      endpointKind: "rest",
      requestId: "bad\nheader value!",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await promise).toBe("expired");

    const [, opts] = mockCaptureException.mock.calls[0] as [Error, { tags: Record<string, string> }];
    expect(opts.tags.githubRequestId).toBeUndefined();
  });

  it("coalesces 5 concurrent calls into 1 verification flight", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal("fetch", fetchMock);
    mod.setAuth({ access_token: "ghp_coalesce" });

    const promises = Array.from({ length: 5 }, () =>
      mod.handleRuntimeUnauthorized("ghp_coalesce", { endpointKind: "rest" })
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const outcomes = await Promise.all(promises);

    expect(outcomes).toEqual(["expired", "expired", "expired", "expired", "expired"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledOnce();
    expect(redirectSpy).toHaveBeenCalledOnce();
  });

  it("stale-token call returns 'ignored' without overwriting an active verification flight", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal("fetch", fetchMock);
    mod.setAuth({ access_token: "ghp_active" });

    const activePromise = mod.handleRuntimeUnauthorized("ghp_active");
    const staleOutcome = await mod.handleRuntimeUnauthorized("ghp_stale_from_old_client");
    expect(staleOutcome).toBe("ignored");

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await activePromise).toBe("expired");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("post-preserved 15s cooldown absorbs staggered 401s (even if clearAuthOutageSuspension runs) and allows new verification after 15s or setAuth()", async () => {
    const fetchMock = vi.fn()
      // Flight 1: attempt 2 returns 200 -> preserved
      .mockResolvedValueOnce({ ok: true, status: 200, body: { cancel: vi.fn() } })
      // Flight 2 (after 15s): attempt 2 returns 401, attempt 3 returns 200
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true, status: 200, body: { cancel: vi.fn() } })
      // Flight 3 (after setAuth resets cooldown immediately): attempt 2 & 3 return 401 -> expired
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: false, status: 401 });
    vi.stubGlobal("fetch", fetchMock);
    mod.setAuth({ access_token: "ghp_cooldown" });

    const p1 = mod.handleRuntimeUnauthorized("ghp_cooldown");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p1).toBe("preserved");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Clear outage suspension mid-cooldown — must NOT defeat the 15s cooldown
    mod.clearAuthOutageSuspension();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await mod.handleRuntimeUnauthorized("ghp_cooldown")).toBe("preserved");
    expect(fetchMock).toHaveBeenCalledTimes(1); // 0 new fetches

    // Advance past 15s cooldown (total 15_001 ms)
    await vi.advanceTimersByTimeAsync(10_001);
    const p2 = mod.handleRuntimeUnauthorized("ghp_cooldown");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p2).toBe("preserved");
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Same-token setAuth() clears cooldown immediately without waiting 15s
    mod.setAuth({ access_token: "ghp_cooldown" });
    const p3 = mod.handleRuntimeUnauthorized("ghp_cooldown");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p3).toBe("expired");
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("transient 200 recovery on attempt 2 and attempt 3 preserves token, skips Sentry, and clears outage suspension", async () => {
    // First seed an active outage suspension
    mockIsGitHubApiOutage.mockReturnValue(true);
    mod.setAuth({ access_token: "ghp_recover" });
    expect(await mod.handleRuntimeUnauthorized("ghp_recover")).toBe("preserved");
    expect(mockPushNotification).toHaveBeenCalledWith(
      "auth-outage-suspended",
      expect.any(String),
      "warning",
      false,
      expect.objectContaining({ href: "/login" }),
    );

    // Advance past cooldown and recover on attempt 3
    await vi.advanceTimersByTimeAsync(15_001);
    mockIsGitHubApiOutage.mockReturnValue(false);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true, status: 200, body: { cancel: vi.fn() } });
    vi.stubGlobal("fetch", fetchMock);

    const p = mod.handleRuntimeUnauthorized("ghp_recover");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p).toBe("preserved");
    expect(mod.token()).toBe("ghp_recover");
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockDismissNotificationBySource).toHaveBeenCalledWith("auth-outage-suspended");
  });

  it("same-token setAuth() clears active outage suspension and dismisses notification", async () => {
    mockIsGitHubApiOutage.mockReturnValue(true);
    mod.setAuth({ access_token: "ghp_same" });
    expect(await mod.handleRuntimeUnauthorized("ghp_same")).toBe("preserved");
    mockDismissNotificationBySource.mockClear();

    mod.setAuth({ access_token: "ghp_same" });
    expect(mockDismissNotificationBySource).toHaveBeenCalledWith("auth-outage-suspended");
  });

  it.each([
    { label: "500", setup: (m: ReturnType<typeof vi.fn>) => m.mockResolvedValueOnce({ ok: false, status: 500 }) },
    { label: "503", setup: (m: ReturnType<typeof vi.fn>) => m.mockResolvedValueOnce({ ok: false, status: 503 }) },
    { label: "403", setup: (m: ReturnType<typeof vi.fn>) => m.mockResolvedValueOnce({ ok: false, status: 403 }) },
    { label: "network error", setup: (m: ReturnType<typeof vi.fn>) => m.mockRejectedValueOnce(new TypeError("Failed to fetch")) },
    { label: "timeout error", setup: (m: ReturnType<typeof vi.fn>) => m.mockRejectedValueOnce(new DOMException("The operation timed out", "TimeoutError")) },
  ])("preserves token and skips Sentry on inconclusive $label during verification", async ({ setup }) => {
    const fetchMock = vi.fn();
    setup(fetchMock);
    vi.stubGlobal("fetch", fetchMock);
    mod.setAuth({ access_token: "ghp_inconclusive" });

    const p = mod.handleRuntimeUnauthorized("ghp_inconclusive");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p).toBe("preserved");
    expect(mod.token()).toBe("ghp_inconclusive");
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(redirectSpy).not.toHaveBeenCalled();
  });

  it("sends cache: 'no-store' on GET https://api.github.com/user verification checks", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, body: { cancel: vi.fn() } });
    vi.stubGlobal("fetch", fetchMock);
    mod.setAuth({ access_token: "ghp_cache_check" });

    const p = mod.handleRuntimeUnauthorized("ghp_cache_check");
    await vi.advanceTimersByTimeAsync(1_000);
    await p;

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/user",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("triple-guard aborts on stale identityEpoch, mid-flight token replacement, and localStorage mismatch", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));

    // 1. Stale identityEpoch via expireToken() mid-flight
    mod.setAuth({ access_token: "ghp_epoch" });
    const p1 = mod.handleRuntimeUnauthorized("ghp_epoch");
    mod.expireToken();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await p1).toBe("ignored");
    expect(mockCaptureException).not.toHaveBeenCalled();

    // 2. Mid-flight token replacement
    mod.setAuth({ access_token: "ghp_old_tok" });
    const p2 = mod.handleRuntimeUnauthorized("ghp_old_tok");
    mod.setAuth({ access_token: "ghp_new_tok" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await p2).toBe("ignored");
    expect(mod.token()).toBe("ghp_new_tok");
    expect(mockCaptureException).not.toHaveBeenCalled();

    // 3. localStorage mismatch while _tokenPersistedToStorage is true
    mod.setAuth({ access_token: "ghp_ls_tok" });
    const p3 = mod.handleRuntimeUnauthorized("ghp_ls_tok");
    localStorageMock.setItem(mod.AUTH_STORAGE_KEY, "ghp_other_tab_tok");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await p3).toBe("ignored");
    expect(mod.token()).toBe("ghp_ls_tok");
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("verifies cleanly for memory-only (QuotaExceededError) session", async () => {
    const origSetItem = localStorageMock.setItem;
    localStorageMock.setItem = () => { throw new DOMException("QuotaExceededError"); };
    try {
      mod.setAuth({ access_token: "ghp_mem_only" });
    } finally {
      localStorageMock.setItem = origSetItem;
    }

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    const p = mod.handleRuntimeUnauthorized("ghp_mem_only");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p).toBe("expired");
    expect(mod.token()).toBeNull();
    expect(redirectSpy).toHaveBeenCalledOnce();
  });

  it("suspends on fresh pre-expiry outage probe, resets 30-min timer via clearAuthOutageSuspension(), and expires after 30-min cap", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    mod.setAuth({ access_token: "ghp_outage_cap" });

    // Outage not yet flagged before check #2, but fresh probe after 3x 401 detects it
    mockIsGitHubApiOutage.mockReturnValueOnce(false).mockReturnValue(true);

    const p1 = mod.handleRuntimeUnauthorized("ghp_outage_cap");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p1).toBe("preserved");
    expect(mockFetchGitHubStatus).toHaveBeenCalledOnce();
    expect(mockPushNotification).toHaveBeenCalledWith(
      "auth-outage-suspended",
      expect.stringContaining("GitHub API outage detected"),
      "warning",
      false,
      { label: "Sign in again", href: "/login" },
    );

    // Advance 25 minutes, then clearAuthOutageSuspension() simulates recovery between Outage #1 and Outage #2
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    mod.clearAuthOutageSuspension();
    expect(mockDismissNotificationBySource).toHaveBeenCalledWith("auth-outage-suspended");

    // Outage #2 starts a fresh 30-min window: 20 minutes later (45m total, 20m into Outage #2) is still preserved
    expect(await mod.handleRuntimeUnauthorized("ghp_outage_cap")).toBe("preserved");
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(await mod.handleRuntimeUnauthorized("ghp_outage_cap")).toBe("preserved");

    // Advance past 30-min cap of Outage #2 (another 11m = 31m into Outage #2) -> expires even during outage
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const pCap = mod.handleRuntimeUnauthorized("ghp_outage_cap");
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pCap).toBe("expired");
    expect(mod.token()).toBeNull();
    expect(mockCaptureException).toHaveBeenCalledOnce();
    expect(redirectSpy).toHaveBeenCalledOnce();
  });

  it("STRUCT-002: setAuth() with the SAME token while handleRuntimeUnauthorized() is in flight aborts pending verification and returns 'ignored'", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    mod.setAuth({ access_token: "ghp_same_token" });

    const p = mod.handleRuntimeUnauthorized("ghp_same_token");
    await Promise.resolve();

    mod.setAuth({ access_token: "ghp_same_token" });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(await p).toBe("ignored");
    expect(mod.token()).toBe("ghp_same_token");
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(redirectSpy).not.toHaveBeenCalled();
  });

  it("STRUCT-102: expireToken() and clearAuth() clear token, user, bump identityEpoch, and run cleanup when localStorage.removeItem throws SecurityError", () => {
    const onCleared = vi.fn();
    mod.onAuthCleared(onCleared);
    const origRemoveItem = localStorageMock.removeItem;
    localStorageMock.removeItem = () => {
      throw new DOMException("Blocked", "SecurityError");
    };

    try {
      mod.setAuthFromPat("ghp_sec_1", { login: "alice", avatar_url: "", name: "Alice" });
      const epochBeforeExpire = mod.identityEpoch();
      expect(() => mod.expireToken()).not.toThrow();
      expect(mod.token()).toBeNull();
      expect(mod.user()).toBeNull();
      expect(mod.identityEpoch()).toBe(epochBeforeExpire + 1);
      expect(onCleared).toHaveBeenCalledTimes(1);

      mod.setAuthFromPat("ghp_sec_2", { login: "alice", avatar_url: "", name: "Alice" });
      const epochBeforeClear = mod.identityEpoch();
      expect(() => mod.clearAuth()).not.toThrow();
      expect(mod.token()).toBeNull();
      expect(mod.user()).toBeNull();
      expect(mod.identityEpoch()).toBe(epochBeforeClear + 1);
      expect(onCleared).toHaveBeenCalledTimes(2);
    } finally {
      localStorageMock.removeItem = origRemoveItem;
    }
  });
});
