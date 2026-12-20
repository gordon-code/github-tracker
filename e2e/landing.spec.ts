import { test, expect } from "@playwright/test";
import { setupAuth } from "./helpers";

test("unauthenticated / renders static landing page and CTA navigates to /login", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { level: 1, name: "GitHub Tracker" })).toBeVisible();
  await expect(page.getByText(/Cross-repo issues, PRs, and Actions/i)).toBeVisible();
  await expect(page.getByText(/Live CI hot-polling/i)).toBeVisible();
  await expect(page.getByText(/Tracked items, custom tabs, dependencies & Jira/i)).toBeVisible();
  await expect(page.getByText(/Tokens stay in your browser/i)).toBeVisible();

  const cta = page.getByRole("main").getByRole("link", { name: "Sign in with GitHub" }).first();
  await expect(cta).toHaveAttribute("href", "/login");

  const githubLink = page.getByRole("main").getByRole("link", { name: "View on GitHub" });
  await expect(githubLink).toHaveAttribute("href", "https://github.com/gordon-code/github-tracker");
  await expect(githubLink).toHaveAttribute("rel", "noopener noreferrer");

  await cta.click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("button", { name: /sign in with github/i })).toBeVisible();
});

test("authenticated / redirects through /app to /dashboard", async ({ page }) => {
  await setupAuth(page);
  await page.goto("/");

  await expect(page).toHaveURL(/\/dashboard$/, { timeout: 10000 });
  await expect(page.getByRole("tablist")).toBeVisible();
});

test("/privacy renders static privacy policy with Sentry link and home link", async ({ page }) => {
  await page.goto("/privacy");

  await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible();
  await expect(page.getByRole("link", { name: /privacy policy/i })).toHaveAttribute("href", "https://sentry.io/privacy/");
  await expect(page.getByRole("link", { name: /back to home/i })).toHaveAttribute("href", "/");
});

test("/landing and /landing.html redirect with 301 to /", async ({ request }) => {
  for (const path of ["/landing", "/landing.html"]) {
    const resp = await request.get(path, { maxRedirects: 0 });
    expect(resp.status()).toBe(301);
    expect(resp.headers()["location"]).toBe("/");
  }
});
