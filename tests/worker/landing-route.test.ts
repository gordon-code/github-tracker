import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import worker, { SECURITY_HEADERS, type Env } from "../../src/worker/index";
import { ALLOWED_ORIGIN } from "./helpers";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async () => new Response("asset") },
    GITHUB_CLIENT_ID: "test_client_id",
    GITHUB_CLIENT_SECRET: "test_client_secret",
    ALLOWED_ORIGIN,
    SENTRY_DSN: "https://abc123@o123456.ingest.sentry.io/7890123",
    SESSION_KEY: "dGVzdC1zZXNzaW9uLWtleQ==",
    SEAL_KEY: "dGVzdC1zZWFsLWtleQ==",
    TURNSTILE_SECRET_KEY: "test-turnstile-secret",
    PROXY_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    PROXY_IP_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    ...overrides,
  };
}

describe("Worker landing page and /landing redirect routing", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rewrites GET / to ASSETS /landing preserving original headers", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response("<!doctype html><html><body>landing</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })
    );
    const env = makeEnv({ ASSETS: { fetch: fetchSpy } });

    const req = new Request("https://gh.gordoncode.dev/?ref=test", {
      method: "GET",
      headers: { "X-Custom-Header": "hello" },
    });

    const resp = await worker.fetch(req, env);

    expect(resp.status).toBe(200);
    expect(await resp.text()).toContain("landing");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const forwardedReq = (fetchSpy.mock.calls[0] as unknown as [Request])[0];
    expect(new URL(forwardedReq.url).pathname).toBe("/landing");
    expect(new URL(forwardedReq.url).search).toBe("");
    expect(forwardedReq.method).toBe("GET");
    expect(forwardedReq.headers.get("X-Custom-Header")).toBe("hello");
  });

  it("rewrites HEAD / to ASSETS /landing with HEAD method and empty body", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(null, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })
    );
    const env = makeEnv({ ASSETS: { fetch: fetchSpy } });

    const req = new Request("https://gh.gordoncode.dev/", { method: "HEAD" });
    const resp = await worker.fetch(req, env);

    expect(resp.status).toBe(200);
    expect(resp.body).toBeNull();
    expect(await resp.text()).toBe("");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const forwardedReq = (fetchSpy.mock.calls[0] as unknown as [Request])[0];
    expect(new URL(forwardedReq.url).pathname).toBe("/landing");
    expect(forwardedReq.method).toBe("HEAD");
  });

  it("does not intercept POST / as landing page", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response("Method Not Allowed", { status: 405 })
    );
    const env = makeEnv({ ASSETS: { fetch: fetchSpy } });

    const req = new Request("https://gh.gordoncode.dev/", { method: "POST" });
    const resp = await worker.fetch(req, env);

    expect(resp.status).toBe(405);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const forwardedReq = (fetchSpy.mock.calls[0] as unknown as [Request])[0];
    expect(new URL(forwardedReq.url).pathname).toBe("/");
    expect(forwardedReq.method).toBe("POST");
  });

  it.each([
    ["GET", "/landing"],
    ["HEAD", "/landing"],
    ["GET", "/landing.html"],
    ["HEAD", "/landing.html"],
  ])("returns 301 Location: / with SECURITY_HEADERS for %s %s", async (method, pathname) => {
    const fetchSpy = vi.fn(async () => new Response("should not be called"));
    const env = makeEnv({ ASSETS: { fetch: fetchSpy } });

    const req = new Request(`https://gh.gordoncode.dev${pathname}`, { method });
    const resp = await worker.fetch(req, env);

    expect(resp.status).toBe(301);
    expect(resp.headers.get("Location")).toBe("/");
    expect(resp.body).toBeNull();
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      expect(resp.headers.get(key)).toBe(value);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["/landing", "/landing.html"])("does not 301-redirect POST %s", async (pathname) => {
    const fetchSpy = vi.fn(async () =>
      new Response("Method Not Allowed", { status: 405 })
    );
    const env = makeEnv({ ASSETS: { fetch: fetchSpy } });

    const req = new Request(`https://gh.gordoncode.dev${pathname}`, { method: "POST" });
    const resp = await worker.fetch(req, env);

    expect(resp.status).toBe(405);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const forwardedReq = (fetchSpy.mock.calls[0] as unknown as [Request])[0];
    expect(new URL(forwardedReq.url).pathname).toBe(pathname);
    expect(forwardedReq.method).toBe("POST");
  });
});

describe("Referrer-Policy on SPA documents", () => {
  const assets = {
    fetch: async (request: Request) =>
      new URL(request.url).pathname === "/"
        ? new Response("spa", { headers: { "Referrer-Policy": "strict-origin-when-cross-origin", "X-Frame-Options": "DENY" } })
        : new Response(null, { status: 404 }),
  };

  it.each(["/oauth/callback", "/jira/callback", "/oauth/callback/", "/jira/callback/"])(
    "serves %s with no-referrer and keeps the other asset headers",
    async (pathname) => {
      const req = new Request(`https://gh.gordoncode.dev${pathname}?code=test-code&state=test-state`);
      const resp = await worker.fetch(req, makeEnv({ ASSETS: assets }));

      expect(resp.status).toBe(200);
      expect(await resp.text()).toBe("spa");
      expect(resp.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(resp.headers.get("X-Frame-Options")).toBe("DENY");
    },
  );

  it("sends no-referrer on HEAD requests for a callback page", async () => {
    const req = new Request("https://gh.gordoncode.dev/oauth/callback", { method: "HEAD" });
    const resp = await worker.fetch(req, makeEnv({ ASSETS: assets }));
    expect(resp.headers.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("leaves the policy of other SPA routes unchanged", async () => {
    const resp = await worker.fetch(new Request("https://gh.gordoncode.dev/dashboard"), makeEnv({ ASSETS: assets }));
    expect(resp.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  });
});
