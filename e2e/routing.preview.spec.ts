import { test, expect } from "@playwright/test";

// Runs against `pnpm build && vite preview` (the `chromium-preview` project) so
// Cloudflare's real router + static-asset worker handles every request.
test.describe("Production preview Worker & static-asset routing", () => {
  test("routes /api/health and POST /api/oauth/token to the User Worker", async ({ request }) => {
    const health = await request.get("/api/health");
    expect(health.status()).toBe(200);
    expect(await health.text()).toBe("OK");
    expect(health.headers()["content-type"]).toContain("text/plain");

    // Without ALLOWED_ORIGIN / valid payload, the Worker rejects with 400/403 JSON —
    // never 405 Method Not Allowed from the Asset Worker.
    const oauth = await request.post("/api/oauth/token", {
      data: {},
    });
    expect(oauth.status()).not.toBe(405);
    expect(oauth.headers()["content-type"]).toContain("application/json");
  });

  test("returns 404 no-store for missing /_app/* chunks (subresource and navigation)", async ({
    request,
  }) => {
    const headerVariants: Record<string, string>[] = [
      {},
      { "Sec-Fetch-Mode": "navigate", Accept: "text/html" },
    ];
    for (const headers of headerVariants) {
      const resp = await request.get("/_app/nonexistent-chunk.js", { headers });
      expect(resp.status()).toBe(404);
      expect(await resp.text()).toBe("Not Found");
      expect(resp.headers()["cache-control"]).toBe("no-store");
      expect(resp.headers()["x-frame-options"]).toBe("DENY");
      expect(resp.headers()["content-type"]).toContain("text/plain");
    }
  });

  test("serves landing at /, 301s /landing*, static /privacy, and SPA shell at /app and /dashboard", async ({
    request,
  }) => {
    const landing = await request.get("/");
    expect(landing.status()).toBe(200);
    expect(landing.headers()["content-security-policy"]).toBeTruthy();
    expect(landing.headers()["x-frame-options"]).toBe("DENY");
    const landingHtml = await landing.text();
    expect(landingHtml).toContain("application/ld+json");
    expect(landingHtml).not.toContain('name="robots" content="noindex"');

    for (const redirectPath of ["/landing", "/landing.html"]) {
      const resp = await request.get(redirectPath, { maxRedirects: 0 });
      expect(resp.status()).toBe(301);
      expect(resp.headers()["location"]).toBe("/");
      expect(resp.headers()["x-frame-options"]).toBe("DENY");
    }

    const privacy = await request.get("/privacy");
    expect(privacy.status()).toBe(200);
    expect(privacy.headers()["content-security-policy"]).toBeTruthy();
    const privacyHtml = await privacy.text();
    expect(privacyHtml).toContain("Privacy Policy");
    expect(privacyHtml).not.toContain('name="robots" content="noindex"');

    for (const spaPath of ["/app", "/dashboard"]) {
      const resp = await request.get(spaPath);
      expect(resp.status()).toBe(200);
      expect(resp.headers()["content-security-policy"]).toBeTruthy();
      expect(resp.headers()["cache-control"]).toContain("max-age=0");
      const html = await resp.text();
      expect(html).toContain('name="robots" content="noindex"');
    }
  });

  test("serves metadata files, favicon, and unhashed assets with 1-hour non-immutable caching", async ({
    request,
  }) => {
    for (const assetPath of [
      "/robots.txt",
      "/sitemap.xml",
      "/manifest.webmanifest",
      "/favicon.ico",
      "/assets/landing/dashboard.webp",
    ]) {
      const resp = await request.get(assetPath);
      expect(resp.status(), `${assetPath} status`).toBe(200);
      expect(resp.headers()["cache-control"], `${assetPath} cache-control`).toBe(
        "public, max-age=3600",
      );
      expect(resp.headers()["content-security-policy"], `${assetPath} CSP`).toBeTruthy();
    }
  });
});
