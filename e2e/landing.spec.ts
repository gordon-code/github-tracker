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

test("landing page has SEO metadata, canonical URL, no noindex, and valid JSON-LD", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveTitle("GitHub Tracker — one dashboard for issues, PRs and Actions across all your repos");
  await expect(page.locator('meta[name="robots"][content*="noindex"]')).toHaveCount(0);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://gh.gordoncode.dev/");
  await expect(page.locator('meta[property="og:image:alt"]')).toHaveAttribute("content", /GitHub Tracker/);
  await expect(page.locator('meta[name="twitter:image:alt"]')).toHaveAttribute("content", /GitHub Tracker/);
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");

  const ldJsonRaw = await page.locator('script[type="application/ld+json"]').textContent();
  expect(ldJsonRaw).not.toBeNull();
  const ldJson = JSON.parse(ldJsonRaw!) as {
    "@context": string;
    "@type": string;
    name: string;
    url: string;
    offers: { "@type": string; price: string; priceCurrency: string };
  };
  expect(ldJson["@context"]).toBe("https://schema.org");
  expect(ldJson["@type"]).toBe("SoftwareApplication");
  expect(ldJson.name).toBe("GitHub Tracker");
  expect(ldJson.url).toBe("https://gh.gordoncode.dev/");
  expect(ldJson.offers.price).toBe("0");
});

test("privacy page has canonical URL and no noindex", async ({ page }) => {
  await page.goto("/privacy");

  await expect(page).toHaveTitle("Privacy — GitHub Tracker");
  await expect(page.locator('meta[name="robots"][content*="noindex"]')).toHaveCount(0);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://gh.gordoncode.dev/privacy");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
});

test("public metadata files return 200 and valid content", async ({ request }) => {
  const robotsResp = await request.get("/robots.txt");
  expect(robotsResp.status()).toBe(200);
  const robotsText = await robotsResp.text();
  expect(robotsText).toContain("Sitemap: https://gh.gordoncode.dev/sitemap.xml");
  expect(robotsText).not.toContain("Disallow: /app");
  expect(robotsText).not.toContain("Disallow: /login");

  const sitemapResp = await request.get("/sitemap.xml");
  expect(sitemapResp.status()).toBe(200);
  const sitemapText = await sitemapResp.text();
  expect(sitemapText).toContain("<loc>https://gh.gordoncode.dev/</loc>");
  expect(sitemapText).toContain("<loc>https://gh.gordoncode.dev/privacy</loc>");

  const manifestResp = await request.get("/manifest.webmanifest");
  expect(manifestResp.status()).toBe(200);
  const manifest = await manifestResp.json() as {
    name: string;
    start_url: string;
    icons: Array<{ src: string; purpose?: string }>;
  };
  expect(manifest.name).toBe("GitHub Tracker");
  expect(manifest.start_url).toBe("/app");
  expect(manifest.icons.some((i) => i.purpose === "maskable")).toBe(true);
  for (const icon of manifest.icons) {
    const iconResp = await request.get(icon.src);
    expect(iconResp.status(), icon.src).toBe(200);
    expect(iconResp.headers()["content-type"], icon.src).toMatch(/image\/png/i);
  }

  const faviconResp = await request.get("/favicon.ico");
  expect(faviconResp.status()).toBe(200);
  expect(faviconResp.headers()["content-type"]).toMatch(/image\/(x-icon|vnd\.microsoft\.icon)/i);
  const faviconBytes = await faviconResp.body();
  expect(faviconBytes.length).toBeGreaterThanOrEqual(4);
  expect(faviconBytes[0]).toBe(0);
  expect(faviconBytes[1]).toBe(0);
  expect(faviconBytes[2]).toBe(1);
  expect(faviconBytes[3]).toBe(0);
});
