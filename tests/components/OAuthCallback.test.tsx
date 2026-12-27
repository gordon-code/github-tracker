import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@solidjs/testing-library";
import { MemoryRouter, Route } from "@solidjs/router";

const mockNavigate = vi.fn();

vi.mock("@solidjs/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solidjs/router")>();
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// Mock auth store before importing the component
vi.mock("../../src/app/stores/auth", () => ({
  completeOAuthLogin: vi.fn(),
  clearAuth: vi.fn(),
}));

import * as authStore from "../../src/app/stores/auth";
import OAuthCallback from "../../src/app/pages/OAuthCallback";
import { OAUTH_STATE_KEY, OAUTH_RETURN_TO_KEY, OAUTH_VERIFIER_KEY } from "../../src/app/lib/oauth";

/** Render OAuthCallback inside a proper router context (useNavigate requires a Route). */
function renderCallback() {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={OAuthCallback} />
    </MemoryRouter>
  ));
}

describe("OAuthCallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setWindowSearch(params: Record<string, string>) {
    const search = "?" + new URLSearchParams(params).toString();
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: {
        href: `http://localhost/oauth/callback${search}`,
        search,
        origin: "http://localhost",
        pathname: "/oauth/callback",
        hash: "",
        hostname: "localhost",
        port: "",
        protocol: "http:",
        host: "localhost",
        assign: vi.fn(),
        replace: vi.fn(),
        reload: vi.fn(),
      },
    });
  }

  function setupValidState() {
    sessionStorage.setItem(OAUTH_STATE_KEY, "teststate");
  }

  it("shows loading state while exchanging code and sets document.title", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));

    renderCallback();
    screen.getByText(/Completing sign in/i);
    await waitFor(() => {
      expect(document.title).toBe("Signing in — GitHub Tracker");
    });
  });

  it("calls Worker OAuth endpoint with code on success", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: "tok123" }),
    });
    vi.stubGlobal("fetch", mockFetch);
    vi.mocked(authStore.completeOAuthLogin).mockResolvedValue(true);

    renderCallback();

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/oauth/token",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ code: "fakecode" }),
        })
      );
    });
  });

  it("sends the stored PKCE verifier once and clears the query before the exchange", async () => {
    setupValidState();
    sessionStorage.setItem(OAUTH_VERIFIER_KEY, "test-verifier");
    setWindowSearch({ code: "fakecode", state: "teststate" });
    const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
    let clearedBeforeExchange = false;
    const mockFetch = vi.fn((_url: string, _init: RequestInit) => {
      clearedBeforeExchange = replaceState.mock.calls.some((call) => call[2] === "/oauth/callback");
      return new Promise(() => {});
    });
    vi.stubGlobal("fetch", mockFetch);

    renderCallback();

    await waitFor(() => expect(mockFetch).toHaveBeenCalledOnce());
    expect(clearedBeforeExchange).toBe(true);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body as string)).toEqual({
      code: "fakecode",
      code_verifier: "test-verifier",
    });
    expect(sessionStorage.getItem(OAUTH_VERIFIER_KEY)).toBeNull();
  });

  it("on success delegates access_token to completeOAuthLogin", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ access_token: "tok123", token_type: "bearer" }),
      })
    );
    vi.mocked(authStore.completeOAuthLogin).mockResolvedValue(true);

    renderCallback();

    await waitFor(() => {
      expect(authStore.completeOAuthLogin).toHaveBeenCalledWith("tok123");
    });
  });

  it("rejects blank access_token without calling completeOAuthLogin", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ access_token: "   " }),
      })
    );

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Failed to complete sign in/i);
    });
    expect(authStore.completeOAuthLogin).not.toHaveBeenCalled();
  });

  it("shows error when OAuth endpoint returns non-ok response", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ error: "bad_verification_code" }),
      })
    );

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Failed to complete sign in/i);
    });
  });

  it("shows retry link on error", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ error: "bad_code" }),
      })
    );

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Return to sign in/i);
    });
  });

  it("handles network error with error message", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network error")));

    renderCallback();

    await waitFor(() => {
      screen.getByText(/network error/i);
    });
  });

  it("shows CSRF error when state param is missing from URL", async () => {
    sessionStorage.setItem(OAUTH_STATE_KEY, "teststate");
    setWindowSearch({ code: "fakecode" }); // no state param

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Invalid OAuth state/i);
    });
  });

  it("shows CSRF error when state param does not match sessionStorage", async () => {
    sessionStorage.setItem(OAUTH_STATE_KEY, "expected-state");
    sessionStorage.setItem(OAUTH_VERIFIER_KEY, "test-verifier");
    setWindowSearch({ code: "fakecode", state: "wrong-state" });

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Invalid OAuth state/i);
    });
    expect(sessionStorage.getItem(OAUTH_VERIFIER_KEY)).toBeNull();
  });

  it("shows CSRF error when sessionStorage has no stored state", async () => {
    setWindowSearch({ code: "fakecode", state: "teststate" });

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Invalid OAuth state/i);
    });
  });

  it("sessionStorage state key is removed after mount (single-use)", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    // Keep fetch pending so component stays mounted
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));

    renderCallback();

    // onMount runs asynchronously — wait for the key to be cleared
    await waitFor(() => {
      expect(sessionStorage.getItem(OAUTH_STATE_KEY)).toBeNull();
    });
  });

  it("clears CSRF state BEFORE calling the token exchange fetch", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    // The fetch mock checks that sessionStorage was already cleared when it's called.
    // If the code clears state AFTER fetch, this assertion fails.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        expect(sessionStorage.getItem(OAUTH_STATE_KEY)).toBeNull();
        return new Promise(() => {}); // keep pending
      })
    );

    renderCallback();

    await waitFor(() => {
      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledOnce();
    });
  });

  it("handles missing code param", async () => {
    sessionStorage.setItem(OAUTH_STATE_KEY, "teststate");
    setWindowSearch({ state: "teststate" });

    renderCallback();

    await waitFor(() => {
      screen.getByText(/No authorization code/i);
    });
  });

  it("shows error without calling clearAuth when completeOAuthLogin returns false after token exchange", async () => {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ access_token: "tok123" }),
      })
    );
    vi.mocked(authStore.completeOAuthLogin).mockResolvedValue(false);

    renderCallback();

    await waitFor(() => {
      expect(authStore.completeOAuthLogin).toHaveBeenCalledWith("tok123");
      expect(authStore.clearAuth).not.toHaveBeenCalled();
      screen.getByText(/Could not verify token/i);
    });
  });

  // ── returnTo redirect tests ────────────────────────────────────────────────

  function setupSuccessfulCallback() {
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ access_token: "tok123" }),
      })
    );
    vi.mocked(authStore.completeOAuthLogin).mockResolvedValue(true);
  }

  it("navigates to returnTo path when OAUTH_RETURN_TO_KEY is set to /settings", async () => {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, "/settings");
    setupSuccessfulCallback();
    renderCallback();

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/settings", { replace: true });
    });
    expect(authStore.completeOAuthLogin).toHaveBeenCalled();
    expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBeNull();
  });

  it("OAUTH_RETURN_TO_KEY is preserved while token exchange is in flight", async () => {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, "/settings");
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));

    renderCallback();

    // returnTo is not consumed until auth completes — preserved for retry on failure
    await new Promise((r) => setTimeout(r, 50));
    expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBe("/settings");
  });

  it("OAUTH_RETURN_TO_KEY is preserved when CSRF check fails (only consumed on success)", async () => {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, "/settings");
    sessionStorage.setItem(OAUTH_STATE_KEY, "expected-state");
    setWindowSearch({ code: "fakecode", state: "wrong-state" });

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Invalid OAuth state/i);
    });
    // returnTo is preserved for the user's next legitimate auth attempt
    expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBe("/settings");
  });

  it("OAUTH_RETURN_TO_KEY is preserved when completeOAuthLogin returns false", async () => {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, "/settings");
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ access_token: "tok123" }),
      })
    );
    vi.mocked(authStore.completeOAuthLogin).mockResolvedValue(false);

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Could not verify token/i);
    });
    expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBe("/settings");
  });

  it("OAUTH_RETURN_TO_KEY is preserved when token exchange fails", async () => {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, "/settings");
    setupValidState();
    setWindowSearch({ code: "fakecode", state: "teststate" });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ error: "bad_verification_code" }),
      })
    );

    renderCallback();

    await waitFor(() => {
      screen.getByText(/Failed to complete sign in/i);
    });
    expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBe("/settings");
  });

  it("navigates to /app when OAUTH_RETURN_TO_KEY is not set", async () => {
    setupSuccessfulCallback();
    renderCallback();

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true });
    });
    expect(authStore.completeOAuthLogin).toHaveBeenCalled();
    expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBeNull();
  });

  it("rejects absolute URL returnTo (open-redirect protection)", async () => {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, "https://evil.com");
    setupSuccessfulCallback();
    renderCallback();

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true });
    });
    expect(authStore.completeOAuthLogin).toHaveBeenCalled();
    // Key consumed regardless
    expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBeNull();
  });

  it("rejects protocol-relative URL returnTo (// attack)", async () => {
    sessionStorage.setItem(OAUTH_RETURN_TO_KEY, "//evil.com");
    setupSuccessfulCallback();
    renderCallback();

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true });
    });
    expect(authStore.completeOAuthLogin).toHaveBeenCalled();
    expect(sessionStorage.getItem(OAUTH_RETURN_TO_KEY)).toBeNull();
  });

  // returnTo validation is tested via sanitizeReturnTo in tests/lib/oauth.test.ts

});
