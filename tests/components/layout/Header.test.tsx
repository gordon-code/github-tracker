import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, fireEvent } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";


const mockNavigate = vi.fn();

// Mock @solidjs/router to avoid needing a real router context in unit tests.
// useNavigate() requires router context, which the HMR wrapper accesses outside render.
vi.mock("@solidjs/router", () => ({
  useNavigate: () => mockNavigate,
  MemoryRouter: ({ children }: { children: unknown }) => children,
  createMemoryHistory: () => ({ set: vi.fn() }),
  Route: vi.fn(),
  Router: vi.fn(),
}));

// Mock auth store — plain functions match signal accessor signature
vi.mock("../../../src/app/stores/auth", () => ({
  token: () => "test-token",
  user: () => ({
    login: "octocat",
    avatar_url: "https://github.com/images/error/octocat_happy.gif",
    name: "The Octocat",
  }),
  clearAuth: vi.fn(),
  onAuthCleared: vi.fn(),
}));

// Mock errors module so Header's notification imports work
vi.mock("../../../src/app/lib/errors", () => ({
  getUnreadCount: vi.fn(() => 0),
  markAllAsRead: vi.fn(),
  getNotifications: vi.fn(() => []),
  clearNotifications: vi.fn(),
  pushNotification: vi.fn(),
  pushError: vi.fn(),
  dismissError: vi.fn(),
  dismissNotificationBySource: vi.fn(),
  getErrors: vi.fn(() => []),
  clearErrors: vi.fn(),
  addMutedSource: vi.fn(),
  isMuted: vi.fn(() => false),
  clearMutedSources: vi.fn(),
}));

// Mock github-status module so Header's GitHubStatusBadge import works
vi.mock("../../../src/app/services/github-status", () => ({
  getGitHubStatus: vi.fn(() => null),
  isGitHubApiOutage: vi.fn(() => false),
}));

import Header from "../../../src/app/components/layout/Header";
import * as authStore from "../../../src/app/stores/auth";
import * as errorsModule from "../../../src/app/lib/errors";
import * as githubStatusModule from "../../../src/app/services/github-status";
import { config, resetConfig, updateConfig } from "../../../src/app/stores/config";
import { _resetChangelogCacheForTests, loadChangelog } from "../../../src/app/lib/changelog";
import { render, waitFor } from "@solidjs/testing-library";

beforeEach(() => {
  resetConfig();
  _resetChangelogCacheForTests();
  mockNavigate.mockClear();
  vi.mocked(authStore.clearAuth).mockClear();
  vi.mocked(errorsModule.getUnreadCount).mockReturnValue(0);
  vi.mocked(errorsModule.markAllAsRead).mockClear();
  vi.mocked(githubStatusModule.getGitHubStatus).mockReturnValue(null);
});

describe("Header", () => {
  it("renders app title", () => {
    render(() => <Header />);
    screen.getByText("GitHub Tracker");
  });

  it("renders settings link", () => {
    render(() => <Header />);
    const settingsLink = screen.getByLabelText("Settings");
    expect(settingsLink).toBeDefined();
    expect((settingsLink as HTMLAnchorElement).getAttribute("href")).toBe(
      "/settings"
    );
  });

  it("shows user name when authenticated with name", () => {
    render(() => <Header />);
    screen.getByText("The Octocat");
  });

  it("shows user login when name is null", () => {
    vi.spyOn(authStore, "user").mockReturnValue({
      login: "octocat",
      avatar_url: "https://github.com/images/error/octocat_happy.gif",
      name: null,
    });
    render(() => <Header />);
    screen.getByText("octocat");
    vi.mocked(authStore.user).mockRestore();
  });

  it("logout button calls clearAuth", async () => {
    const user = userEvent.setup();
    render(() => <Header />);
    const logoutButton = screen.getByLabelText("Sign out");
    await user.click(logoutButton);
    expect(authStore.clearAuth).toHaveBeenCalledOnce();
  });

  it("renders logout button with correct aria-label", () => {
    render(() => <Header />);
    screen.getByLabelText("Sign out");
  });

  it("bell button renders with aria-label Notifications", () => {
    render(() => <Header />);
    expect(screen.getByLabelText("Notifications")).toBeDefined();
  });

  it("unread badge hidden when unread count is 0", () => {
    vi.mocked(errorsModule.getUnreadCount).mockReturnValue(0);
    render(() => <Header />);
    expect(screen.queryByText("1")).toBeNull();
  });

  it("unread badge shows count when getUnreadCount > 0", () => {
    vi.mocked(errorsModule.getUnreadCount).mockReturnValue(3);
    render(() => <Header />);
    expect(screen.getByText("3")).toBeDefined();
  });

  it("badge shows 9+ when unread count exceeds 9", () => {
    vi.mocked(errorsModule.getUnreadCount).mockReturnValue(10);
    render(() => <Header />);
    expect(screen.getByText("9+")).toBeDefined();
  });

  it("clicking bell button calls markAllAsRead", async () => {
    const user = userEvent.setup();
    render(() => <Header />);
    const bellBtn = screen.getByLabelText("Notifications");
    await user.click(bellBtn);
    expect(errorsModule.markAllAsRead).toHaveBeenCalled();
  });

  it("bell button aria-expanded toggles on click", async () => {
    const user = userEvent.setup();
    render(() => <Header />);
    const bellBtn = screen.getByLabelText("Notifications");
    expect(bellBtn.getAttribute("aria-expanded")).toBe("false");
    await user.click(bellBtn);
    expect(bellBtn.getAttribute("aria-expanded")).toBe("true");
  });

  it("closing drawer via close button resets bell state", async () => {
    const user = userEvent.setup();
    render(() => <Header />);
    const bellBtn = screen.getByLabelText("Notifications");
    await user.click(bellBtn);
    expect(bellBtn.getAttribute("aria-expanded")).toBe("true");
    // Close via drawer close button (Kobalte Dialog modal sets pointer-events:none on body while open)
    const closeBtn = screen.getByLabelText("Close notifications");
    fireEvent.click(closeBtn);
    expect(bellBtn.getAttribute("aria-expanded")).toBe("false");
    expect(errorsModule.markAllAsRead).toHaveBeenCalledTimes(1);
  });

  it("renders GitHub status badge with checking state before first fetch", () => {
    render(() => <Header />);
    expect(screen.getByLabelText("Checking GitHub status…")).toBeDefined();
  });

  it("renders GitHub status badge reflecting operational status", () => {
    vi.mocked(githubStatusModule.getGitHubStatus).mockReturnValue({
      severity: "none",
      apiSeverity: "none",
      incidents: [],
      fetchedAt: new Date(),
    });
    render(() => <Header />);
    expect(screen.getByLabelText("All systems operational")).toBeDefined();
  });

  it("renders GitHub status badge reflecting an active critical incident", () => {
    vi.mocked(githubStatusModule.getGitHubStatus).mockReturnValue({
      severity: "critical",
      apiSeverity: "none",
      incidents: [{ id: "1", name: "Actions Outage", latestUpdateBody: "Investigating", affectedComponents: ["Actions"] }],
      fetchedAt: new Date(),
    });
    render(() => <Header />);
    expect(screen.getByLabelText("Critical GitHub service outage")).toBeDefined();
  });

  it("renders the user avatar with s=56 on avatars.githubusercontent.com URLs without lazy loading", () => {
    vi.spyOn(authStore, "user").mockReturnValue({
      login: "octocat",
      avatar_url: "https://avatars.githubusercontent.com/u/583231",
      name: "The Octocat",
    });
    render(() => <Header />);
    const img = screen.getByAltText("octocat");
    expect(img.getAttribute("src")).toBe("https://avatars.githubusercontent.com/u/583231?s=56");
    expect(img.getAttribute("loading")).toBeNull();
    vi.mocked(authStore.user).mockRestore();
  });

  it("shows the What's new unseen dot when lastSeenVersion is null or older, and hides the dot after opening WhatsNewDialog", async () => {
    const user = userEvent.setup();
    render(() => <Header />);

    const whatsNewBtn = screen.getByLabelText("What's new");
    expect(whatsNewBtn.getAttribute("aria-expanded")).toBe("false");

    await waitFor(() => {
      expect(screen.getByTestId("whats-new-dot")).toBeDefined();
    });

    await user.click(whatsNewBtn);

    expect(whatsNewBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("What's New")).toBeDefined();
    expect(config.lastSeenVersion).toBe("0.1.0");
    expect(screen.queryByTestId("whats-new-dot")).toBeNull();
  });

  it("hides the What's new dot when lastSeenVersion already matches the latest release", async () => {
    updateConfig({ lastSeenVersion: "0.1.0" });
    render(() => <Header />);

    // Header's own load was scheduled first (setTimeout 0), so once this tick passes the entries are applied.
    await loadChangelog();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId("whats-new-dot")).toBeNull();

    // Control: the same loaded entries do flag an older lastSeenVersion, so the absence above
    // comes from hasUnseen() and not from a changelog that never loaded.
    updateConfig({ lastSeenVersion: "0.0.9" });
    expect(screen.getByTestId("whats-new-dot")).toBeDefined();
  });

  it("announces unread release notes in the What's new button label only while the dot is shown", async () => {
    render(() => <Header />);

    expect(screen.getByLabelText("What's new")).toBeDefined();

    await waitFor(() => {
      expect(screen.getByLabelText("What's new, unread release notes")).toBeDefined();
    });
    expect(screen.getByTestId("whats-new-dot")).toBeDefined();

    updateConfig({ lastSeenVersion: "0.1.0" });
    expect(screen.queryByLabelText("What's new, unread release notes")).toBeNull();
    expect(screen.getByLabelText("What's new")).toBeDefined();
  });

  it("uses requestIdleCallback when available, loads changelog on demand if clicked before idle, and calls cancelIdleCallback on unmount", async () => {
    const user = userEvent.setup();
    const requestIdleSpy = vi.fn(() => 42);
    const cancelIdleSpy = vi.fn();
    Object.defineProperty(window, "requestIdleCallback", {
      value: requestIdleSpy,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "cancelIdleCallback", {
      value: cancelIdleSpy,
      configurable: true,
      writable: true,
    });

    try {
      const { unmount } = render(() => <Header />);
      expect(requestIdleSpy).toHaveBeenCalledTimes(1);
      // Idle callback has not run yet, so dot is not shown
      expect(screen.queryByTestId("whats-new-dot")).toBeNull();

      // Clicking "What's new" before idle triggers on-demand loadChangelog()
      const whatsNewBtn = screen.getByLabelText("What's new");
      await user.click(whatsNewBtn);

      await waitFor(() => {
        expect(screen.getByText("v0.1.0")).toBeDefined();
      });

      unmount();
      expect(cancelIdleSpy).toHaveBeenCalledWith(42);
    } finally {
      Reflect.deleteProperty(window, "requestIdleCallback");
      Reflect.deleteProperty(window, "cancelIdleCallback");
    }
  });
});
