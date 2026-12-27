import { test, expect } from "@playwright/test";
import { setupAuth } from "./helpers";

// ── Login page ───────────────────────────────────────────────────────────────

test("login page renders sign in button", async ({ page }) => {
  await page.goto("/login");
  const btn = page.getByRole("button", { name: /sign in with github/i });
  await expect(btn).toBeVisible();
});

// ── OAuth callback flow ──────────────────────────────────────────────────────

test("OAuth callback flow completes and redirects", async ({ page }) => {
  const fakeState = "teststate123";

  // Pre-populate sessionStorage with the CSRF state before navigation.
  await page.addInitScript((state) => {
    sessionStorage.setItem("github-tracker:oauth-state", state);
  }, fakeState);

  // Catch-all: abort any unmocked GitHub API request so failures are loud
  await page.route("https://api.github.com/**", (route) => route.abort());

  // Mock the token exchange endpoint and the /user validation
  await page.route("**/api/oauth/token", (route) =>
    route.fulfill({
      status: 200,
      json: {
        access_token: "fake-token",
        token_type: "bearer",
        scope: "repo read:org notifications",
      },
    })
  );
  await page.route("https://api.github.com/user", (route) =>
    route.fulfill({
      status: 200,
      json: {
        login: "testuser",
        name: "Test User",
        avatar_url: "https://github.com/testuser.png",
      },
    })
  );
  // After validateToken succeeds the callback navigates to '/app' which redirects
  // to /dashboard (onboardingComplete) or /onboarding. We need config set.
  await page.addInitScript(() => {
    localStorage.setItem(
      "github-tracker:config",
      JSON.stringify({
        selectedOrgs: ["testorg"],
        selectedRepos: [{ owner: "testorg", name: "testrepo", fullName: "testorg/testrepo" }],
        onboardingComplete: true,
      })
    );
  });
  // Intercept downstream dashboard API calls
  await page.route(
    "https://api.github.com/repos/*/*/actions/runs*",
    (route) =>
      route.fulfill({
        status: 200,
        json: { total_count: 0, workflow_runs: [] },
      })
  );
  await page.route("https://api.github.com/graphql", (route) =>
    route.fulfill({
      status: 200,
      json: {
        data: {
          involved: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          prReviewReq: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          rateLimit: { limit: 5000, remaining: 4999, resetAt: "2099-01-01T00:00:00Z" },
        },
      },
    })
  );
  await page.route("https://api.github.com/notifications*", (route) =>
    route.fulfill({ status: 200, json: [] })
  );

  await page.goto(`/oauth/callback?code=fakecode&state=${fakeState}`);

  // After successful auth the callback navigates to '/app' which redirects
  // to /dashboard (if onboardingComplete) or /onboarding (first login)
  await expect(page).toHaveURL(/\/(dashboard|onboarding)/);
});

for (const [provider, stateKey] of [
  ["oauth", "github-tracker:oauth-state"],
  ["jira", "github-tracker:jira-oauth-state"],
] as const) {
  test(`${provider} callback keeps the code out of the URL and every Referer`, { tag: "@cross-browser" }, async ({ page }) => {
    const referers: string[] = [];
    const workerCalls: { search: string; origin?: string }[] = [];
    await page.addInitScript((key) => sessionStorage.setItem(key, "teststate123"), stateKey);
    await page.route("**/*", async (route) => {
      const request = route.request();
      const headers = await request.allHeaders();
      if (headers["referer"]) referers.push(headers["referer"]);
      if (new URL(request.url()).pathname !== "/api/oauth/token") return route.continue();
      workerCalls.push({ search: new URL(page.url()).search, origin: headers["origin"] });
      return route.fulfill({ status: 400, json: { error: "token_exchange_failed" } });
    });

    const response = await page.goto(`/${provider}/callback?code=secretcode&state=teststate123`);
    expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
    await expect(page).toHaveURL(`/${provider}/callback`);
    // Jira's own exchange needs a Turnstile site key, so the test sends that page's request itself.
    if (provider === "jira") {
      await page.evaluate(() => fetch("/api/oauth/token", { method: "POST", body: "{}" }));
    }
    await expect.poll(() => workerCalls.length).toBe(1);

    const origin = new URL(page.url()).origin;
    expect(workerCalls.every((call) => call.search === "" && call.origin === origin)).toBe(true);
    expect(referers.filter((referer) => referer.includes("secretcode"))).toEqual([]);
  });
}

// ── Dashboard ────────────────────────────────────────────────────────────────

test("dashboard loads with tab bar visible", async ({ page }) => {
  await setupAuth(page);
  await page.goto("/dashboard");

  await expect(page).toHaveTitle("Dashboard — GitHub Tracker");
  const tablist = page.getByRole("tablist");
  await expect(tablist).toBeVisible();

  await expect(page.getByRole("tab", { name: /^issues/i })).toBeVisible();
  await expect(
    page.getByRole("tab", { name: /^pull requests/i })
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: /^actions/i })).toBeVisible();
});

test("switching tabs changes active tab indicator", async ({ page }) => {
  await setupAuth(page);
  await page.goto("/dashboard");

  const issuesTab = page.getByRole("tab", { name: /^issues/i });
  const prTab = page.getByRole("tab", { name: /^pull requests/i });
  const actionsTab = page.getByRole("tab", { name: /^actions/i });

  // Default tab should be issues (or whatever config says; we didn't set defaultTab)
  await expect(issuesTab).toBeVisible();

  // Click Pull Requests tab
  await prTab.click();
  await expect(prTab).toHaveAttribute("aria-selected", "true");
  await expect(issuesTab).not.toHaveAttribute("aria-selected", "true");

  // Click Actions tab
  await actionsTab.click();
  await expect(actionsTab).toHaveAttribute("aria-selected", "true");
});

test("fixed elements compensate for scrollbar width when scroll is locked", async ({ page }) => {
  await setupAuth(page);
  await page.goto("/dashboard");

  const navbar = page.locator(".navbar");
  const footer = page.locator(".app-footer");
  await expect(navbar).toBeVisible();
  await expect(footer).toBeVisible();

  // Baseline: navbar 0.5rem (8px) from daisyUI, footer 0px (no base padding)
  expect(parseFloat(await navbar.evaluate((el) => getComputedStyle(el).paddingRight))).toBeCloseTo(8, 0);
  expect(parseFloat(await footer.evaluate((el) => getComputedStyle(el).paddingRight))).toBeCloseTo(0, 0);

  // Simulate solid-prevent-scroll setting --scrollbar-width on body
  await page.evaluate(() => {
    document.body.style.setProperty("--scrollbar-width", "15px");
  });

  // Navbar: 8px + 15px = 23px, footer: 0px + 15px = 15px
  expect(parseFloat(await navbar.evaluate((el) => getComputedStyle(el).paddingRight))).toBeCloseTo(23, 0);
  expect(parseFloat(await footer.evaluate((el) => getComputedStyle(el).paddingRight))).toBeCloseTo(15, 0);

  // Clear — both return to baseline
  await page.evaluate(() => {
    document.body.style.removeProperty("--scrollbar-width");
  });
  expect(parseFloat(await navbar.evaluate((el) => getComputedStyle(el).paddingRight))).toBeCloseTo(8, 0);
  expect(parseFloat(await footer.evaluate((el) => getComputedStyle(el).paddingRight))).toBeCloseTo(0, 0);
});

test("dashboard shows empty state with no data", async ({ page }) => {
  await setupAuth(page);
  await page.goto("/dashboard");

  // With empty mocked responses the dashboard should not show a loading spinner
  // indefinitely — wait for the tab bar to appear then confirm no data rows
  const tablist = page.getByRole("tablist");
  await expect(tablist).toBeVisible();

  // The issues tab content area should render (even if empty)
  await expect(page.getByRole("main")).toBeVisible();
});

test("OG and Twitter meta tags are present", async ({ page }) => {
  await page.goto("/login");
  await expect(page).toHaveTitle("Sign in — GitHub Tracker");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex");
  await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute("content", "GitHub Tracker");
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", /social-preview\.png$/);
  await expect(page.locator('meta[property="og:image:alt"]')).toHaveAttribute("content", /GitHub Tracker/);
  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute("content", "summary_large_image");
  await expect(page.locator('meta[name="twitter:image:alt"]')).toHaveAttribute("content", /GitHub Tracker/);
  await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", /Dashboard for tracking/);
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
});

test("unknown path redirects to login when unauthenticated", async ({ page }) => {
  await page.goto("/this-path-does-not-exist");
  // catch-all → Navigate "/app" → RootRedirect → validateToken() fails → Navigate "/login"
  await expect(page).toHaveURL(/\/login/, { timeout: 10000 });
});

test("unknown path redirects to dashboard when authenticated", async ({ page }) => {
  await setupAuth(page);
  await page.goto("/this-path-does-not-exist");
  // catch-all → Navigate "/app" → RootRedirect → validateToken() succeeds → Navigate "/dashboard"
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 10000 });
});

// ── Tracked items ─────────────────────────────────────────────────────────────

test("tracked items tab appears when enabled", async ({ page }) => {
  // setupAuth FIRST — registers catch-all and default GraphQL handler
  await setupAuth(page, { enableTracking: true });
  // Override GraphQL AFTER setupAuth — Playwright matches routes LIFO, so this wins
  await page.route("https://api.github.com/graphql", (route) =>
    route.fulfill({
      status: 200,
      json: {
        data: {
          involved: {
            issueCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              __typename: "Issue",
              databaseId: 1001,
              number: 42,
              title: "Test tracked issue",
              state: "OPEN",
              url: "https://github.com/testorg/testrepo/issues/42",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-02T00:00:00Z",
              author: { login: "testuser" },
              labels: { nodes: [] },
              assignees: { nodes: [] },
              comments: { totalCount: 0 },
              repository: { nameWithOwner: "testorg/testrepo", stargazerCount: 5 },
            }],
          },
          prReviewReq: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          rateLimit: { limit: 5000, remaining: 4999, resetAt: "2099-01-01T00:00:00Z" },
        },
      },
    })
  );
  await page.goto("/dashboard");

  // Verify Tracked tab is visible
  await expect(page.getByRole("tab", { name: /tracked/i })).toBeVisible();

  // Wait for issue data to render, then expand the repo group
  await page.getByText("testorg/testrepo").click();
  await expect(page.getByText("Test tracked issue")).toBeVisible();

  // Hover the row's group container to reveal the pin button (opacity-0 → group-hover:opacity-100)
  const row = page.locator(".group").filter({ hasText: "Test tracked issue" });
  await row.hover();
  const pinBtn = page.getByRole("button", { name: /^Pin #42/i });
  await expect(pinBtn).toBeVisible();
  await pinBtn.click();

  // Switch to Tracked tab
  await page.getByRole("tab", { name: /tracked/i }).click();

  // Verify the pinned item appears in the Tracked tab
  await expect(page.getByText("Test tracked issue")).toBeVisible();
});

test("tracked items tab hidden when disabled", async ({ page }) => {
  await setupAuth(page);
  await page.goto("/dashboard");

  // Verify Tracked tab is NOT visible
  await expect(page.getByRole("tab", { name: /tracked/i })).toHaveCount(0);

  // Verify no pin buttons exist
  await expect(page.locator("[aria-label^='Pin']")).toHaveCount(0);
});
