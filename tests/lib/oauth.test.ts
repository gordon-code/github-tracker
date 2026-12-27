import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MockInstance } from "vitest";
import { createHash } from "node:crypto";
import {
  captureOAuthCallbackParams,
  takeOAuthCallbackParams,
  generateOAuthState,
  buildAuthorizeUrl,
  buildJiraAuthorizeUrl,
  buildOrgAccessUrl,
  sanitizeReturnTo,
  OAUTH_STATE_KEY,
  OAUTH_RETURN_TO_KEY,
  OAUTH_VERIFIER_KEY,
  JIRA_OAUTH_STATE_KEY,
} from "../../src/app/lib/oauth";

describe("oauth helpers", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubEnv("VITE_GITHUB_CLIENT_ID", "test-client-id");
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: { href: "", origin: "http://localhost" },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("generateOAuthState", () => {
    it("returns a non-empty string", () => {
      const state = generateOAuthState();
      expect(state).toBeTruthy();
      expect(state.length).toBeGreaterThan(0);
    });

    it("returns a base64url string — no +, /, or = characters", () => {
      const state = generateOAuthState();
      expect(state).not.toMatch(/[+/=]/);
    });

    it("generates unique values each call", () => {
      const s1 = generateOAuthState();
      const s2 = generateOAuthState();
      expect(s1).not.toBe(s2);
    });
  });

  describe("buildAuthorizeUrl", () => {
    it("stores state in sessionStorage under OAUTH_STATE_KEY", async () => {
      await buildAuthorizeUrl();
      expect(sessionStorage.getItem(OAUTH_STATE_KEY)).toBeTruthy();
    });

    it("stores returnTo in sessionStorage when provided", async () => {
      await buildAuthorizeUrl({ returnTo: "/settings" });
      expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBe("/settings");
    });

    it("does not set OAUTH_RETURN_TO_KEY when returnTo not provided", async () => {
      await buildAuthorizeUrl();
      expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBeNull();
    });

    it("clears a pre-existing OAUTH_RETURN_TO_KEY when returnTo not provided", async () => {
      sessionStorage.setItem(OAUTH_RETURN_TO_KEY, "/settings");
      await buildAuthorizeUrl();
      expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBeNull();
    });

    it("URL contains client_id param", async () => {
      const url = new URL(await buildAuthorizeUrl());
      expect(url.searchParams.get("client_id")).toBe("test-client-id");
    });

    it("URL contains redirect_uri param with /oauth/callback", async () => {
      const url = new URL(await buildAuthorizeUrl());
      expect(url.searchParams.get("redirect_uri")).toContain("/oauth/callback");
    });

    it("URL contains scope param", async () => {
      const url = new URL(await buildAuthorizeUrl());
      expect(url.searchParams.get("scope")).toBeTruthy();
    });

    it("scope value is 'repo read:org'", async () => {
      const url = new URL(await buildAuthorizeUrl());
      expect(url.searchParams.get("scope")).toBe("repo read:org");
    });

    it("URL contains state param matching sessionStorage", async () => {
      const url = new URL(await buildAuthorizeUrl());
      const urlState = url.searchParams.get("state");
      const storedState = sessionStorage.getItem(OAUTH_STATE_KEY);
      expect(urlState).toBeTruthy();
      expect(urlState).toBe(storedState);
    });

    it("URL points to GitHub authorize endpoint", async () => {
      const url = await buildAuthorizeUrl();
      expect(url).toContain("https://github.com/login/oauth/authorize");
    });
  });

  describe("buildAuthorizeUrl PKCE", () => {
    it("sends the S256 challenge of a stored single-use verifier", async () => {
      const url = new URL(await buildAuthorizeUrl());
      const verifier = sessionStorage.getItem(OAUTH_VERIFIER_KEY)!;
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const digest = createHash("sha256").update(verifier).digest("base64url");
      expect(url.searchParams.get("code_challenge")).toBe(digest);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.href).not.toContain(verifier);
    });

    it("uses a new verifier for every sign-in", async () => {
      await buildAuthorizeUrl();
      const first = sessionStorage.getItem(OAUTH_VERIFIER_KEY);
      await buildAuthorizeUrl();
      expect(sessionStorage.getItem(OAUTH_VERIFIER_KEY)).not.toBe(first);
    });
  });

  describe("callback params", () => {
    function visit(pathname: string, search: string) {
      Object.assign(window.location, { pathname, search });
    }
    let replaceState: MockInstance<History["replaceState"]>;

    beforeEach(() => {
      replaceState = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
    });
    afterEach(() => {
      replaceState.mockRestore();
      document.head.querySelectorAll('meta[name="referrer"]').forEach((el) => el.remove());
    });

    it.each(["/oauth/callback", "/jira/callback", "/oauth/callback/", "/jira/callback/"])("captures and clears the %s query", (pathname) => {
      visit(pathname, "?code=c&state=s");
      captureOAuthCallbackParams();
      expect(replaceState).toHaveBeenCalledWith(window.history.state, "", pathname);
      expect(document.head.querySelector('meta[name="referrer"]')?.getAttribute("content")).toBe("strict-origin");

      visit(pathname, "");
      const params = takeOAuthCallbackParams();
      expect(params.get("code")).toBe("c");
      expect(params.get("state")).toBe("s");
      expect(takeOAuthCallbackParams().get("code")).toBeNull();
    });

    it.each(["/dashboard", "/oauth/callbackx", "/oauth/callback/extra", "/app/jira/callback"])("leaves %s alone", (pathname) => {
      visit(pathname, "?tab=prs");
      captureOAuthCallbackParams();
      expect(replaceState).not.toHaveBeenCalled();
      expect(document.head.querySelector('meta[name="referrer"]')).toBeNull();
    });
  });

  describe("buildOrgAccessUrl", () => {
    it("returns GitHub connections URL with client ID", () => {
      const url = buildOrgAccessUrl();
      expect(url).toBe(
        "https://github.com/settings/connections/applications/test-client-id"
      );
    });

    it("throws for undefined client ID", () => {
      vi.stubEnv("VITE_GITHUB_CLIENT_ID", "");
      expect(() => buildOrgAccessUrl()).toThrow("Invalid VITE_GITHUB_CLIENT_ID");
      vi.unstubAllEnvs();
      vi.stubEnv("VITE_GITHUB_CLIENT_ID", "test-client-id");
    });

    it("throws for client ID with path traversal characters", () => {
      vi.stubEnv("VITE_GITHUB_CLIENT_ID", "../../../evil");
      expect(() => buildOrgAccessUrl()).toThrow("Invalid VITE_GITHUB_CLIENT_ID");
      vi.unstubAllEnvs();
      vi.stubEnv("VITE_GITHUB_CLIENT_ID", "test-client-id");
    });
  });

  describe("sanitizeReturnTo", () => {
    it("accepts internal non-root paths including query strings and hashes", () => {
      expect(sanitizeReturnTo("/settings")).toBe("/settings");
      expect(sanitizeReturnTo("/dashboard")).toBe("/dashboard");
      expect(sanitizeReturnTo("/app")).toBe("/app");
      expect(sanitizeReturnTo("/dashboard?tab=prs")).toBe("/dashboard?tab=prs");
      expect(sanitizeReturnTo("/settings#theme")).toBe("/settings#theme");
      expect(sanitizeReturnTo("/dashboard?tab=prs#top")).toBe("/dashboard?tab=prs#top");
    });

    it("maps root path variants and parent traversal to /app", () => {
      expect(sanitizeReturnTo("/")).toBe("/app");
      expect(sanitizeReturnTo("/?")).toBe("/app");
      expect(sanitizeReturnTo("/?foo=bar")).toBe("/app");
      expect(sanitizeReturnTo("/#")).toBe("/app");
      expect(sanitizeReturnTo("/#section")).toBe("/app");
      expect(sanitizeReturnTo("/..")).toBe("/app");
    });

    it("rejects absolute URLs", () => {
      expect(sanitizeReturnTo("https://evil.com")).toBe("/app");
    });

    it("rejects protocol-relative and backslash-prefixed URLs", () => {
      expect(sanitizeReturnTo("//evil.com")).toBe("/app");
      expect(sanitizeReturnTo("/\\evil.com")).toBe("/app");
      expect(sanitizeReturnTo("/.//evil.com")).toBe("/app");
      expect(sanitizeReturnTo("/..//evil.com")).toBe("/app");
      expect(sanitizeReturnTo("/a/..//evil.com")).toBe("/app");
      expect(sanitizeReturnTo("/%2e//evil.com")).toBe("/app");
      expect(sanitizeReturnTo("/%2e%2e//evil.com")).toBe("/app");
    });

    it("rejects javascript: URIs", () => {
      expect(sanitizeReturnTo("javascript:alert(1)")).toBe("/app");
    });

    it("returns /app for null", () => {
      expect(sanitizeReturnTo(null)).toBe("/app");
    });

    it("returns /app for empty string", () => {
      expect(sanitizeReturnTo("")).toBe("/app");
    });
  });

  describe("buildJiraAuthorizeUrl", () => {
    beforeEach(() => {
      vi.stubEnv("VITE_JIRA_CLIENT_ID", "jira-test-client-id");
    });

    it("throws for missing client ID", () => {
      vi.stubEnv("VITE_JIRA_CLIENT_ID", "");
      expect(() => buildJiraAuthorizeUrl()).toThrow("Invalid or missing VITE_JIRA_CLIENT_ID");
    });

    it("throws for client ID with special characters", () => {
      vi.stubEnv("VITE_JIRA_CLIENT_ID", "../../../evil");
      expect(() => buildJiraAuthorizeUrl()).toThrow("Invalid or missing VITE_JIRA_CLIENT_ID");
    });

    it("stores state in sessionStorage under JIRA_OAUTH_STATE_KEY", () => {
      buildJiraAuthorizeUrl();
      expect(sessionStorage.getItem(JIRA_OAUTH_STATE_KEY)).toBeTruthy();
    });

    it("URL state param matches sessionStorage value", () => {
      const url = new URL(buildJiraAuthorizeUrl());
      const urlState = url.searchParams.get("state");
      const storedState = sessionStorage.getItem(JIRA_OAUTH_STATE_KEY);
      expect(urlState).toBeTruthy();
      expect(urlState).toBe(storedState);
    });

    it("URL contains correct client_id param", () => {
      const url = new URL(buildJiraAuthorizeUrl());
      expect(url.searchParams.get("client_id")).toBe("jira-test-client-id");
    });

    it("URL contains redirect_uri pointing to /jira/callback", () => {
      const url = new URL(buildJiraAuthorizeUrl());
      expect(url.searchParams.get("redirect_uri")).toBe("http://localhost/jira/callback");
    });

    it("URL contains required scope", () => {
      const url = new URL(buildJiraAuthorizeUrl());
      expect(url.searchParams.get("scope")).toBe("read:jira-work read:jira-user offline_access");
    });

    it("URL points to Atlassian authorize endpoint", () => {
      const url = buildJiraAuthorizeUrl();
      expect(url).toContain("https://auth.atlassian.com/authorize");
    });

    it("URL contains response_type=code", () => {
      const url = new URL(buildJiraAuthorizeUrl());
      expect(url.searchParams.get("response_type")).toBe("code");
    });
  });
});
