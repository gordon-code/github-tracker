import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";

// ── Mocks ─────────────────────────────────────────────────────────────────────

// Partial mock: keep the REAL user()/token()/clearIdentityData()/setJiraAuth()
// (the cross-identity test drives the REAL commitImportedSettings through them),
// but replace the identity setters with spies. setAuthFromCredential is a SEPARATE
// spy so the import-commit path's call is observable and ordered.
vi.mock("../../src/app/stores/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/stores/auth")>();
  return {
    ...actual,
    setAuthFromPat: vi.fn(),
    setAuthFromCredential: vi.fn(),
    validateToken: vi.fn(actual.validateToken),
  };
});

// Partial mock: keep CredentialsSectionSchema (the component validates
// `_credentials` with it) + the real commitImportedSettings available to delegate
// to; stub the flow functions per-test.
vi.mock("../../src/app/lib/settings-transfer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/lib/settings-transfer")>();
  return {
    ...actual,
    parseImportFile: vi.fn(),
    resolveImportedCredentials: vi.fn(),
    commitImportedSettings: vi.fn(),
    hasExistingLocalConfig: vi.fn(),
  };
});

vi.mock("../../src/app/lib/proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/lib/proxy")>();
  return { ...actual, unsealCredentialBundle: vi.fn() };
});

vi.mock("../../src/app/stores/cache", () => ({
  clearCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../src/app/lib/sentry-facade", () => ({
  captureException: vi.fn(),
  reportBoundaryError: vi.fn(),
  installEarlyErrorCapture: vi.fn(),
  startSentryLoad: vi.fn(),
}));

vi.mock("../../src/app/lib/pat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/lib/pat")>();
  return {
    ...actual,
    isValidPatFormat: vi.fn(actual.isValidPatFormat),
  };
});

// Mock lazy-loaded component to prevent real imports during prefetch
vi.mock("../../src/app/components/dashboard/DashboardPage", () => ({
  default: () => null,
}));

// Full router mock — per project convention (SolidJS useNavigate requires Route context;
// partial mocks of @solidjs/router render empty divs)
const mockNavigate = vi.fn();
vi.mock("@solidjs/router", () => ({
  useNavigate: () => mockNavigate,
  MemoryRouter: (props: { children: unknown }) => props.children,
  Route: (props: { component: () => unknown }) => props.component(),
}));

// ── Imports after mocks ───────────────────────────────────────────────────────

import LoginPage from "../../src/app/pages/LoginPage";
import * as authStore from "../../src/app/stores/auth";
import * as patLib from "../../src/app/lib/pat";
import * as settingsTransfer from "../../src/app/lib/settings-transfer";
import * as proxyLib from "../../src/app/lib/proxy";
import { _resetVersionStateForTests, _setSchemaStaleForTests } from "../../src/app/lib/version";
import * as cacheStore from "../../src/app/stores/cache";
import * as configStore from "../../src/app/stores/config";
import { ConfigSchema } from "../../src/shared/schemas";
import type { CredentialBundle } from "../../src/app/lib/settings-transfer";

// ── Helpers ───────────────────────────────────────────────────────────────────

const githubUser = { login: "testuser", avatar_url: "https://avatars.githubusercontent.com/u/1", name: "Test User" };

function mockFetchOk() {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve(githubUser),
  }));
}

function mockFetch401() {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: false,
    status: 401,
  }));
}

function mockFetch503() {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: false,
    status: 503,
  }));
}

function mockFetchNetworkError() {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
}

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  authStore.clearAuth();
  authStore._resetAuthVerificationState();
  configStore.resetConfig();
  mockFetchOk();
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: { href: "", origin: "http://localhost" },
  });
  sessionStorage.clear();
  vi.stubEnv("VITE_GITHUB_CLIENT_ID", "test-client-id");
});

afterEach(() => {
  authStore.clearAuth();
  authStore._resetAuthVerificationState();
  configStore.resetConfig();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("LoginPage — OAuth view (default)", () => {
  it("shows 'Sign in with GitHub' button", () => {
    render(() => <LoginPage />);
    screen.getByText("Sign in with GitHub");
  });

  it("shows 'Use a Personal Access Token' link", () => {
    render(() => <LoginPage />);
    screen.getByText("Use a Personal Access Token");
  });

  it("shows app title and description", () => {
    render(() => <LoginPage />);
    screen.getByText("GitHub Tracker");
    screen.getByText(/Track issues, pull requests/i);
  });

  it("clicking 'Sign in with GitHub' navigates to OAuth URL", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Sign in with GitHub"));
    await waitFor(() => expect(window.location.href).toContain("https://github.com/login/oauth/authorize"));
  });

  it("shows an error when sign-in cannot start", async () => {
    vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(new Error("unavailable"));
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Sign in with GitHub"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not start sign-in/);

    await user.click(screen.getByText("Sign in with GitHub"));
    await waitFor(() => expect(window.location.href).toContain("https://github.com/login/oauth/authorize"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the stored state and verifier matched to the last navigation after two quick clicks", async () => {
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const release: (() => void)[] = [];
    const digests = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
      const gate = new Promise<void>((resolve) => { release.push(resolve); });
      const hash = await realDigest(algorithm, data);
      await gate;
      return hash;
    });
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.dblClick(screen.getByText("Sign in with GitHub"));
    expect(release).toHaveLength(2);

    // Finish the clicks in reverse, so values stored before the digest would belong to the wrong one
    release[1]();
    await waitFor(() => expect(window.location.href).toContain("https://github.com/login/oauth/authorize"));
    const secondClickUrl = window.location.href;
    release[0]();
    await waitFor(() => expect(window.location.href).not.toBe(secondClickUrl));
    digests.mockRestore();

    const url = new URL(window.location.href);
    const verifier = sessionStorage.getItem("github-tracker:oauth-code-verifier")!;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    expect(url.searchParams.get("state")).toBe(sessionStorage.getItem("github-tracker:oauth-state"));
    expect(url.searchParams.get("code_challenge")).toBe(new Uint8Array(digest).toBase64({ alphabet: "base64url", omitPadding: true }));
  });
});

describe("LoginPage — PAT form navigation", () => {
  it("clicking 'Use a Personal Access Token' shows PAT form", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));
    screen.getByText("Sign in with Token");
    screen.getByLabelText("Personal access token");
  });

  it("PAT form shows submit button and token creation links", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));
    screen.getByRole("button", { name: "Sign in" });
    screen.getByRole("link", { name: /Classic token/i });
    screen.getByRole("link", { name: /Fine-grained tokens/i });
  });

  it("shows classic token as recommended", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));
    screen.getByText(/recommended/i);
  });

  it("shows fine-grained limitations inline", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));
    screen.getByText(/only access one org at a time/i);
  });

  it("displays 'Read and write for Pull requests' in fine-grained token guidance", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));
    expect(screen.getByText(/Read and write for Pull requests/)).toBeTruthy();
  });

  it("clicking 'Use OAuth instead' returns to OAuth view and clears state", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));
    screen.getByText("Sign in with Token");
    await user.type(screen.getByLabelText("Personal access token"), "ghp_test");
    await user.click(screen.getByText("Use OAuth instead"));
    screen.getByText("Sign in with GitHub");
    expect(screen.queryByText("Sign in with Token")).toBeNull();
  });

  it("renders #pat-expiry-input only inside the PAT form (hidden on initial OAuth screen)", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    expect(document.getElementById("pat-expiry-input")).toBeNull();
    expect(screen.queryByLabelText(/expiration date/i)).toBeNull();

    await user.click(screen.getByText("Use a Personal Access Token"));
    const expiryInput = screen.getByLabelText<HTMLInputElement>(/expiration date/i);
    expect(expiryInput.id).toBe("pat-expiry-input");
    expect(expiryInput.type).toBe("date");
  });

  it("UI-002: #pat-expiry-input has aria-describedby='pat-expiry-help' pointing to local-storage helper text", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));

    const expiryInput = document.getElementById("pat-expiry-input") as HTMLInputElement;
    expect(expiryInput).not.toBeNull();
    expect(expiryInput.getAttribute("aria-describedby")).toBe("pat-expiry-help");

    const helpText = document.getElementById("pat-expiry-help");
    expect(helpText).not.toBeNull();
    expect(helpText?.textContent).toContain("Stored locally");
  });

  it("clicking 'Use OAuth instead' then reopening the PAT form clears #pat-expiry-input", async () => {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));
    const expiryInput = screen.getByLabelText<HTMLInputElement>(/expiration date/i);
    fireEvent.input(expiryInput, { target: { value: "2027-06-01" } });
    expect(expiryInput.value).toBe("2027-06-01");

    await user.click(screen.getByText("Use OAuth instead"));
    await user.click(screen.getByText("Use a Personal Access Token"));
    const reopenedInput = screen.getByLabelText<HTMLInputElement>(/expiration date/i);
    expect(reopenedInput.value).toBe("");
  });
});

describe("LoginPage — PAT form validation", () => {
  async function openPatForm() {
    const user = userEvent.setup();
    render(() => <LoginPage />);
    await user.click(screen.getByText("Use a Personal Access Token"));
    return user;
  }

  it("shows validation error for invalid token format", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({
      valid: false,
      error: "Token should start with ghp_ (classic) or github_pat_ (fine-grained)",
    });
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "bad-token");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    screen.getByRole("alert");
    expect(screen.getByRole("alert").textContent).toContain("should start with ghp_");
  });

  it("shows 'Token is invalid' error on 401 from GitHub", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    mockFetch401();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Token is invalid");
    });
    // Token was never stored — setAuthFromPat should NOT have been called
    expect(authStore.setAuthFromPat).not.toHaveBeenCalled();
  });

  it("shows status-specific error on non-401 HTTP failure", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    mockFetch503();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("503");
    });
    expect(authStore.setAuthFromPat).not.toHaveBeenCalled();
  });

  it("calls setAuthFromPat with token and user data, then navigates", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    mockFetchOk();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true });
    });
    expect(authStore.setAuthFromPat).toHaveBeenCalledWith(
      "ghp_" + "a".repeat(36),
      githubUser,
      null,
    );
  });

  it("submitting with an expiration date passes it as the 3rd argument to setAuthFromPat", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    mockFetchOk();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    fireEvent.input(screen.getByLabelText(/expiration date/i), { target: { value: "2027-06-01" } });
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true });
    });
    expect(authStore.setAuthFromPat).toHaveBeenCalledWith(
      "ghp_" + "a".repeat(36),
      githubUser,
      "2027-06-01",
    );
  });

  it("rejects an invalid expiration date with an inline error and does not submit", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    mockFetchOk();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    const expiry = screen.getByLabelText<HTMLInputElement>(/expiration date/i);
    // Bypass happy-dom's date sanitization so the handler sees the raw out-of-range year
    Object.defineProperty(expiry, "value", { configurable: true, writable: true, value: "275760-01-01" });
    fireEvent.input(expiry);
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(screen.getByRole("alert").textContent).toMatch(/enter a valid date/i);
    expect(expiry.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Personal access token").getAttribute("aria-invalid")).toBe("false");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(authStore.setAuthFromPat).not.toHaveBeenCalled();

    // Correcting the date clears the error, and the retry submits normally
    Object.defineProperty(expiry, "value", { configurable: true, writable: true, value: "2027-06-01" });
    fireEvent.input(expiry);
    expect(screen.queryByText(/enter a valid date/i)).toBeNull();
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(authStore.setAuthFromPat).toHaveBeenCalledWith("ghp_" + "a".repeat(36), githubUser, "2027-06-01");
    });
  });

  it("a stale-schema tab refuses to sign in with a token and asks the user to reload", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValue({ valid: true });
    mockFetchOk();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));

    _setSchemaStaleForTests(true);
    try {
      await user.click(screen.getByRole("button", { name: "Sign in" }));
      await waitFor(() => screen.getByText(/older version\. Reload this page, then sign in/i));
      expect(authStore.setAuthFromPat).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
    } finally {
      _resetVersionStateForTests();
    }
  });

  it("shows 'Verifying...' and disables button while submitting", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    let resolveFetch!: (v: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(
      new Promise<Response>((r) => { resolveFetch = r; })
    ));
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Verifying..." });
      expect(btn.hasAttribute("disabled")).toBe(true);
    });
    resolveFetch({ ok: true, status: 200, json: () => Promise.resolve(githubUser) } as Response);
  });

  it("re-enables button after successful submission", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    mockFetchOk();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalled();
    });
    // finally block should have run — button no longer disabled
    const btn = screen.getByRole("button", { name: "Sign in" });
    expect(btn.hasAttribute("disabled")).toBe(false);
  });

  it("shows 'Network error' on fetch failure", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    mockFetchNetworkError();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Network error");
    });
    expect(authStore.setAuthFromPat).not.toHaveBeenCalled();
  });

  it("re-enables button after network error", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    mockFetchNetworkError();
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      screen.getByRole("alert");
    });
    const btn = screen.getByRole("button", { name: "Sign in" });
    expect(btn.hasAttribute("disabled")).toBe(false);
  });

  it("does not navigate when user switches to OAuth during validation", async () => {
    vi.mocked(patLib.isValidPatFormat).mockReturnValueOnce({ valid: true });
    let resolveFetch!: (v: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(
      new Promise<Response>((r) => { resolveFetch = r; })
    ));
    const user = await openPatForm();
    await user.type(screen.getByLabelText("Personal access token"), "ghp_" + "a".repeat(36));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      screen.getByRole("button", { name: "Verifying..." });
    });
    // User switches back to OAuth view while fetch is in-flight
    await user.click(screen.getByText("Use OAuth instead"));
    // Resolve fetch as successful — but user already left
    resolveFetch({ ok: true, status: 200, json: () => Promise.resolve(githubUser) } as Response);
    // Wait for async handler to settle
    await waitFor(() => {
      expect(authStore.setAuthFromPat).not.toHaveBeenCalled();
    });
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

// ── Import from backup ────────────────────────────────────────────────────────

describe("LoginPage — Import from backup", () => {
  const CODE = "1111-2222-3333-4444-5555-6666-77"; // 26-char Crockford base32, dashed
  const IDENTITY = { login: "newuser", avatar_url: "https://a/new", name: "New User" };
  const BUNDLE: CredentialBundle = { github: { token: "ghp_new", method: "pat" }, jira: null };

  function baseConfig() {
    return ConfigSchema.parse({});
  }

  beforeEach(() => {
    // clearAllMocks (parent beforeEach) only clears CALL history; reset the flow
    // stubs' implementations so a mockReturnValue from one test can't leak.
    vi.mocked(settingsTransfer.parseImportFile).mockReset();
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockReset();
    vi.mocked(settingsTransfer.commitImportedSettings).mockReset();
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReset();
    vi.mocked(proxyLib.unsealCredentialBundle).mockReset();
  });

  async function openImport(user: ReturnType<typeof userEvent.setup>) {
    render(() => <LoginPage />);
    await user.click(screen.getByRole("button", { name: "Import from backup" }));
  }

  // Fires the file-input change; parseImportFile is mocked, so the file content
  // itself is irrelevant beyond File.text() resolving.
  function fireFileChange() {
    const input = screen.getByLabelText("Import backup file");
    const file = new File(["{}"], "settings.json", { type: "application/json" });
    fireEvent.change(input, { target: { files: [file] } });
  }

  function mockValidCredsFile() {
    vi.mocked(settingsTransfer.parseImportFile).mockReturnValue({
      ok: true,
      config: baseConfig(),
      rawJson: { _credentials: { sealed: "S", salt: "SA" } },
    });
  }

  // ── Step 2: file detection + local error area ──────────────────────────────

  it("shows a parse-error message in the local error area (never a toast)", async () => {
    vi.mocked(settingsTransfer.parseImportFile).mockReturnValue({
      ok: false,
      errors: ["File is not valid JSON."],
    });
    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/not valid JSON/i));
    expect(screen.queryByLabelText("One-time code")).toBeNull();
  });

  it("shows the sign-in-first guidance for a credentials-less export, with no code prompt", async () => {
    vi.mocked(settingsTransfer.parseImportFile).mockReturnValue({
      ok: true,
      config: baseConfig(),
      rawJson: { theme: "dark" },
    });
    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/doesn't contain credentials/i)
    );
    expect(screen.queryByLabelText("One-time code")).toBeNull();
  });

  it("treats a null _credentials as no-credentials (guidance, no TypeError, no code prompt)", async () => {
    vi.mocked(settingsTransfer.parseImportFile).mockReturnValue({
      ok: true,
      config: baseConfig(),
      rawJson: { _credentials: null },
    });
    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/doesn't contain credentials/i)
    );
    expect(screen.queryByLabelText("One-time code")).toBeNull();
  });

  it("renders a password-type one-time-code input for a valid _credentials section", async () => {
    mockValidCredsFile();
    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    expect(screen.getByLabelText<HTMLInputElement>("One-time code").type).toBe("password");
    // No error surfaced on a clean valid-creds detection.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // ── Step 3: unseal → resolve → conditional confirm → commit → navigate ──────

  it("fresh local config skips the confirmation dialog and navigates directly", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(false);
    vi.mocked(settingsTransfer.commitImportedSettings).mockResolvedValue({ jiraRestored: true });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true }));
    expect(settingsTransfer.commitImportedSettings).toHaveBeenCalledWith(
      { bundle: BUNDLE, identity: IDENTITY },
      expect.objectContaining({ theme: expect.any(String) }),
      undefined // no _viewPreferences section in this test's mocked file content
    );
    expect(screen.queryByText(/sign you in as/i)).toBeNull();
  });

  it("existing local config shows the identity dialog and navigates only after confirm", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(true);
    vi.mocked(settingsTransfer.commitImportedSettings).mockResolvedValue({ jiraRestored: true });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => screen.getByText(/sign you in as/i));
    screen.getByText(/@newuser/);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(settingsTransfer.commitImportedSettings).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true }));
    expect(settingsTransfer.commitImportedSettings).toHaveBeenCalled();
  });

  it("a commit failure on the identity-confirm path surfaces an inline error and does not navigate", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(true);
    vi.mocked(settingsTransfer.commitImportedSettings).mockRejectedValue(new Error("commit boom"));

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));
    await waitFor(() => screen.getByText(/sign you in as/i));

    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => screen.getByText(/something went wrong finishing the import/i));
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("a stale-schema tab blocks encrypted import before unsealing the single-use bundle", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);

    _setSchemaStaleForTests(true);
    try {
      await user.click(screen.getByRole("button", { name: "Restore credentials" }));
      await waitFor(() => screen.getByText(/older version\. Reload this page, then try again/i));
      expect(proxyLib.unsealCredentialBundle).not.toHaveBeenCalled();
      expect(settingsTransfer.commitImportedSettings).not.toHaveBeenCalled();
    } finally {
      _resetVersionStateForTests();
    }
  });

  it("a stale-schema tab refuses to commit the import and tells the user to reload", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(true);
    vi.mocked(settingsTransfer.commitImportedSettings).mockResolvedValue({ jiraRestored: true });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));
    await waitFor(() => screen.getByText(/sign you in as/i));

    _setSchemaStaleForTests(true);
    try {
      await user.click(screen.getByRole("button", { name: "Continue" }));
      await waitFor(() => screen.getByText(/older version and can't import settings/i));
      expect(settingsTransfer.commitImportedSettings).not.toHaveBeenCalled();
      expect(mockNavigate).not.toHaveBeenCalled();
    } finally {
      _resetVersionStateForTests();
    }
  });

  it("declining the identity dialog leaves the page in place — no navigation, no commit", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(true);

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));
    await waitFor(() => screen.getByText(/sign you in as/i));

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(settingsTransfer.commitImportedSettings).not.toHaveBeenCalled();
  });

  it("pr-test-2: concurrent double-click on Continue calls commitImportedSettings EXACTLY once (finalizeImport in-flight guard)", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(true);
    let resolveCommit!: (v: { jiraRestored: boolean }) => void;
    vi.mocked(settingsTransfer.commitImportedSettings).mockReturnValue(
      new Promise((r) => { resolveCommit = r; })
    );

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));
    await waitFor(() => screen.getByText(/sign you in as/i));

    const continueBtn = screen.getByRole<HTMLButtonElement>("button", { name: "Continue" });
    fireEvent.click(continueBtn);
    continueBtn.disabled = false;
    fireEvent.click(continueBtn);
    resolveCommit({ jiraRestored: true });

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true }));
    expect(settingsTransfer.commitImportedSettings).toHaveBeenCalledTimes(1);
  });

  it("wrong code then correct code: retries against the cached ciphertext, unseals only ONCE", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials)
      .mockResolvedValueOnce({ ok: false, error: "Couldn't decrypt credentials — check the code and file match." })
      .mockResolvedValueOnce({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(false);
    vi.mocked(settingsTransfer.commitImportedSettings).mockResolvedValue({ jiraRestored: true });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    const codeField = screen.getByLabelText("One-time code");
    await user.type(codeField, "wrong");
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/check the code and file match/i));
    expect(mockNavigate).not.toHaveBeenCalled();
    screen.getByLabelText("One-time code"); // still available for retry

    await user.clear(codeField);
    await user.type(codeField, CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true }));

    expect(proxyLib.unsealCredentialBundle).toHaveBeenCalledTimes(1);
  });

  it("an expired unseal shows the distinct expired message and withdraws the code prompt", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: false, reason: "expired" });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/expired/i));
    expect(screen.queryByLabelText("One-time code")).toBeNull(); // terminal — no retry
    screen.getByRole("button", { name: "Back to sign in" });
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("an invalid (non-expired) unseal shows the single-use terminal message, distinct from 'expired'", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: false, reason: "invalid" });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "Couldn't restore credentials — this file may already have been used (single-use), or the code/file don't match. Re-export to try again."
      )
    );
    expect(screen.getByRole("alert").textContent).not.toMatch(/expired/i);
    expect(screen.queryByLabelText("One-time code")).toBeNull(); // terminal — no retry
    screen.getByRole("button", { name: "Back to sign in" });
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("a revoked GitHub credential surfaces the distinct revoked message and keeps the code prompt", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({
      ok: false,
      error: "Imported GitHub credential is no longer valid — it may have been revoked, or the token/session has expired.",
    });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/no longer valid|revoked/i));
    screen.getByLabelText("One-time code"); // still available (retryable)
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("R-101: a turnstile failure shows a retryable message, keeps the code prompt, and re-unseals on retry", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle)
      .mockResolvedValueOnce({ ok: false, reason: "turnstile" })
      .mockResolvedValueOnce({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(false);
    vi.mocked(settingsTransfer.commitImportedSettings).mockResolvedValue({ jiraRestored: true });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/verification failed/i));
    screen.getByLabelText("One-time code"); // NON-terminal — retry still possible
    expect(mockNavigate).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Restore credentials" }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true }));
    // Re-unsealed (nonce never consumed on the client-side turnstile failure).
    expect(proxyLib.unsealCredentialBundle).toHaveBeenCalledTimes(2);
  });

  // ── Must-have: cross-identity IndexedDB isolation (REAL clearIdentityData) ───

  it("cross-identity: clears the prior identity's IndexedDB cache (real clearIdentityData) BEFORE establishing the imported identity/config", async () => {
    // Delegate to the REAL commitImportedSettings so the pre-auth (user()===null)
    // clearIdentityData ordering actually executes. Auth is partially mocked so
    // user()/clearIdentityData() are real; clearCache is mocked (no real IndexedDB).
    const actualTransfer = await vi.importActual<typeof import("../../src/app/lib/settings-transfer")>(
      "../../src/app/lib/settings-transfer"
    );
    vi.mocked(settingsTransfer.commitImportedSettings).mockImplementation(actualTransfer.commitImportedSettings);

    vi.mocked(settingsTransfer.parseImportFile).mockReturnValue({
      ok: true,
      config: ConfigSchema.parse({}),
      rawJson: { _credentials: { sealed: "S", salt: "SA" } },
    });
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({
      ok: true,
      bundle: { github: { token: "ghp_new", method: "pat" }, jira: null },
      identity: IDENTITY,
    });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(false); // skip dialog → immediate commit

    const setConfigSpy = vi.spyOn(configStore, "setConfig");

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true }));

    // clearCache (fired by the REAL clearIdentityData, pre-auth path) ran, and
    // strictly BEFORE the imported identity/config were established.
    expect(cacheStore.clearCache).toHaveBeenCalled();
    expect(authStore.setAuthFromCredential).toHaveBeenCalled();
    const clearOrder = vi.mocked(cacheStore.clearCache).mock.invocationCallOrder[0];
    const authOrder = vi.mocked(authStore.setAuthFromCredential).mock.invocationCallOrder[0];
    const cfgOrder = setConfigSpy.mock.invocationCallOrder[0];
    expect(clearOrder).toBeLessThan(authOrder);
    expect(clearOrder).toBeLessThan(cfgOrder);
  });

  // ── generation guard + in-flight close lock ─────────────────────────────────

  it("a Cancel during resolve discards the stale continuation — no auto-login/navigation as the abandoned identity", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    // Defer the resolve so the flow can be abandoned while it is pending.
    let finishResolve!: (v: { ok: true; bundle: CredentialBundle; identity: typeof IDENTITY }) => void;
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockReturnValueOnce(
      new Promise((r) => { finishResolve = r; })
    );
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(false); // would otherwise auto-login
    vi.mocked(settingsTransfer.commitImportedSettings).mockResolvedValue({ jiraRestored: true });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    // Unseal done (unsealInFlight false), resolve in flight — Cancel is enabled.
    await waitFor(() => expect(proxyLib.unsealCredentialBundle).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Cancel" })); // abandons the flow (gen++)

    // The stale resolve now completes — the generation guard must discard it, so
    // no commit and no auto-login/navigation as the abandoned file's identity.
    finishResolve({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsTransfer.commitImportedSettings).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("cancelling while onResolved is awaiting settings-transfer import does not commit or set resolvedCred", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    let finishResolve!: (v: { ok: true; bundle: CredentialBundle; identity: typeof IDENTITY }) => void;
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockReturnValueOnce(
      new Promise((r) => { finishResolve = r; })
    );
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(false);
    vi.mocked(settingsTransfer.commitImportedSettings).mockResolvedValue({ jiraRestored: true });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(settingsTransfer.resolveImportedCredentials).toHaveBeenCalledTimes(1));
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });

    // Resolve credentials; after one microtask tick, handleCodeSubmit has passed its
    // generation guard, invoked onResolved, and suspended at `await import("../lib/settings-transfer")`.
    finishResolve({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    await Promise.resolve();

    // User cancels while onResolved is awaiting the dynamic import.
    fireEvent.click(cancelBtn);
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsTransfer.hasExistingLocalConfig).not.toHaveBeenCalled();
    expect(settingsTransfer.commitImportedSettings).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.queryByText(/sign you in as/i)).toBeNull();
  });

  it("Cancel is disabled while the unseal is in flight", async () => {
    mockValidCredsFile();
    let resolveUnseal!: (v: { ok: true; ciphertext: string }) => void;
    vi.mocked(proxyLib.unsealCredentialBundle).mockReturnValue(new Promise((r) => { resolveUnseal = r; }));
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(false);
    vi.mocked(settingsTransfer.commitImportedSettings).mockResolvedValue({ jiraRestored: true });

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true)
    );
    resolveUnseal({ ok: true, ciphertext: "CT" });
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/app", { replace: true }));
  });

  it("a retryable network unseal keeps the code prompt (not terminal)", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: false, reason: "network" });
    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/network problem/i));
    screen.getByLabelText("One-time code"); // NON-terminal — retry still possible
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("a commit failure during finalize surfaces an inline error (finalizeImport catch branch)", async () => {
    mockValidCredsFile();
    vi.mocked(proxyLib.unsealCredentialBundle).mockResolvedValue({ ok: true, ciphertext: "CT" });
    vi.mocked(settingsTransfer.resolveImportedCredentials).mockResolvedValue({ ok: true, bundle: BUNDLE, identity: IDENTITY });
    vi.mocked(settingsTransfer.hasExistingLocalConfig).mockReturnValue(false); // auto-commit path
    vi.mocked(settingsTransfer.commitImportedSettings).mockRejectedValue(new Error("commit boom"));

    const user = userEvent.setup();
    await openImport(user);
    fireFileChange();
    await waitFor(() => screen.getByLabelText("One-time code"));
    await user.type(screen.getByLabelText("One-time code"), CODE);
    await user.click(screen.getByRole("button", { name: "Restore credentials" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/something went wrong/i));
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe("LoginPage — boot-outage reload recovery", () => {
  it("revalidates preserved unverified token on mount and navigates to /dashboard when onboardingComplete is true", async () => {
    authStore.setAuth({ access_token: "ghp_preserved" });
    configStore.updateConfig({ onboardingComplete: true });
    expect(authStore.token()).toBe("ghp_preserved");
    expect(authStore.isAuthenticated()).toBe(false);
    expect(authStore.hasBootValidateAttempted()).toBe(false);

    render(() => <LoginPage />);

    await waitFor(() => expect(authStore.validateToken).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/dashboard", { replace: true }));
  });

  it("revalidates preserved unverified token on mount and navigates to /onboarding when onboardingComplete is false", async () => {
    authStore.setAuth({ access_token: "ghp_preserved" });
    configStore.updateConfig({ onboardingComplete: false });

    render(() => <LoginPage />);

    await waitFor(() => expect(authStore.validateToken).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/onboarding", { replace: true }));
  });

  it("does NOT call validateToken() or redirect when already authenticated", async () => {
    await authStore.completeOAuthLogin("ghp_signed_in");
    expect(authStore.isAuthenticated()).toBe(true);
    vi.mocked(authStore.validateToken).mockClear();

    render(() => <LoginPage />);
    await Promise.resolve();
    await Promise.resolve();

    expect(authStore.validateToken).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it("does NOT call validateToken() or redirect when hasBootValidateAttempted() is already true", async () => {
    authStore.setAuth({ access_token: "ghp_preserved" });
    mockFetch503();
    expect(await authStore.validateToken()).toBe(false);
    expect(authStore.hasBootValidateAttempted()).toBe(true);
    expect(authStore.isAuthenticated()).toBe(false);

    vi.mocked(authStore.validateToken).mockClear();
    mockFetchOk();

    render(() => <LoginPage />);
    await Promise.resolve();
    await Promise.resolve();

    expect(authStore.validateToken).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});
