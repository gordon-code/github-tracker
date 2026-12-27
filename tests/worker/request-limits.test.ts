import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import worker, { type Env } from "../../src/worker/index";
import { ALLOWED_ORIGIN, collectLogs, findLog } from "./helpers";

const CLOUD_ID = "a1b2c3d4-1234-4abc-89ef-a1b2c3d4e5f6";
let requestCounter = 0;

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async () => new Response("asset") },
    GITHUB_CLIENT_ID: "test_client_id",
    GITHUB_CLIENT_SECRET: "test_client_secret",
    JIRA_CLIENT_ID: "jira-client",
    JIRA_CLIENT_SECRET: "jira-secret",
    ALLOWED_ORIGIN,
    SENTRY_DSN: "https://abc123@o123456.ingest.sentry.io/7890123",
    SESSION_KEY: "dGVzdC1zZXNzaW9uLWtleQ==",
    SEAL_KEY: "dGVzdC1zZWFsLWtleQ==",
    TURNSTILE_SECRET_KEY: "test-turnstile-secret",
    PROXY_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    PROXY_IP_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    CREDENTIAL_NONCE_KV: { get: vi.fn(), put: vi.fn() },
    ...overrides,
  };
}

function makeRequest(path: string, body: BodyInit, options: { ip?: string; cookie?: string } = {}): Request {
  const headers: Record<string, string> = {
    "CF-Connecting-IP": options.ip ?? `10.9.0.${++requestCounter}`,
    "Content-Type": "application/json",
    "X-Requested-With": "fetch",
    "cf-turnstile-response": "turnstile-token",
    Origin: ALLOWED_ORIGIN,
  };
  if (options.cookie) headers["Cookie"] = options.cookie;
  return new Request(`https://gh.gordoncode.dev${path}`, { method: "POST", headers, body });
}

/** A chunked body (no Content-Length) that counts how much of it the Worker pulls. */
function makeStream(chunkCount: number) {
  const pulled = { chunks: 0 };
  const chunk = new TextEncoder().encode("a".repeat(16 * 1024));
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled.chunks === chunkCount) return controller.close();
        pulled.chunks++;
        return controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulled };
}

let originalFetch: typeof globalThis.fetch;
let turnstileAction: string;
let consoleSpy: Parameters<typeof collectLogs>[0];

beforeEach(() => {
  turnstileAction = "";
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
    new Request(input).url.includes("challenges.cloudflare.com")
      ? Response.json({ success: true, action: turnstileAction })
      : new Response("{}", { status: 200 })
  );
  consoleSpy = {
    info: vi.spyOn(console, "info").mockImplementation(() => {}),
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("request body limits", () => {
  it.each([
    ["/api/error-reporting", ""],
    ["/api/csp-report", ""],
    ["/api/oauth/token", ""],
    ["/api/oauth/jira/token", "jira-token"],
    ["/api/oauth/jira/refresh", ""],
    ["/api/jira/tenant-info", ""],
    ["/api/jira/proxy", ""],
    ["/api/proxy/seal", "seal"],
    ["/api/proxy/unseal", "unseal"],
  ])("%s stops reading an oversized chunked body and returns 413", async (path, action) => {
    turnstileAction = action;
    const { stream, pulled } = makeStream(64); // 1 MB

    const res = await worker.fetch(makeRequest(path, stream), makeEnv());

    expect(res.status).toBe(413);
    expect(pulled.chunks).toBeLessThan(32);
  });

  it.each([
    [16 * 1024, 400],
    [16 * 1024 + 1, 413],
  ])("answers a chunked JSON body of %i bytes with %i", async (size, status) => {
    const body = JSON.stringify({ code: "" }).padEnd(size, " ");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    const res = await worker.fetch(makeRequest("/api/oauth/token", stream), makeEnv());
    expect(res.status).toBe(status);
  });

  it.each([
    ["/api/proxy/seal", "seal", { token: "t".repeat(4096), purpose: "credential-export-bundle" }, 200],
    ["/api/proxy/unseal", "unseal", { sealed: "s".repeat(6144), purpose: "credential-export-bundle" }, 401],
    ["/api/oauth/jira/refresh", "", { sealed_refresh_token: "s".repeat(8192) }, 401],
  ])("%s accepts its longest valid field", async (path, action, body, status) => {
    turnstileAction = action;
    const res = await worker.fetch(makeRequest(path, JSON.stringify(body)), makeEnv());
    expect(res.status).toBe(status);
  });

  it.each([
    ["a small declared length on a large body", "10", 16 * 1024 + 1, 413],
    ["an invalid declared length on a small body", "abc", 20, 400],
    ["a negative declared length on a small body", "-1", 20, 400],
  ])("counts the bytes itself with %s", async (_label, contentLength, size, status) => {
    const req = makeRequest("/api/oauth/token", "{}".padEnd(size, " "));
    req.headers.set("Content-Length", contentLength);
    expect((await worker.fetch(req, makeEnv())).status).toBe(status);
  });

  it("answers 400 when the body stream fails", async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const response = worker.fetch(makeRequest("/api/error-reporting", readable), makeEnv());
    await writable.abort(new Error("connection lost"));
    expect((await response).status).toBe(400);
  });

  it("keeps the new session cookie on a proxy 413", async () => {
    const res = await worker.fetch(makeRequest("/api/jira/proxy", "a".repeat(64 * 1024 + 1)), makeEnv());
    expect(res.status).toBe(413);
    expect(res.headers.get("Set-Cookie")).toContain("__Host-session=");
  });

  it("measures the limit in bytes, not characters", async () => {
    const char = "\u20ac"; // 3 bytes in UTF-8
    const body = JSON.stringify({ endpoint: "search", cloudId: CLOUD_ID, pad: char.repeat(30 * 1024) });
    expect(body.length).toBeLessThan(64 * 1024);

    const res = await worker.fetch(makeRequest("/api/jira/proxy", body), makeEnv());

    expect(res.status).toBe(413);
  });

  it("decodes multi-byte characters split across chunks", async () => {
    const bytes = new TextEncoder().encode(`{"dsn":"https://abc123@o123456.ingest.sentry.io/7890123"}\n\u20ac`);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });

    const res = await worker.fetch(makeRequest("/api/error-reporting", stream), makeEnv());

    expect(res.status).toBe(200);
    const init = vi.mocked(globalThis.fetch).mock.calls[0][1];
    expect(init?.body).toBe(new TextDecoder().decode(bytes));
  });
});

describe("durable per-IP proxy limit", () => {
  it("charges the client IP on every request, with or without a session cookie", async () => {
    const limit = vi.fn(async (_options: { key: string }) => ({ success: true }));
    const env = makeEnv({ PROXY_IP_RATE_LIMITER: { limit } });

    const first = await worker.fetch(makeRequest("/api/jira/proxy", "{}", { ip: "10.8.0.1" }), env);
    const cookie = first.headers.get("Set-Cookie")!.split(";")[0];
    await worker.fetch(makeRequest("/api/jira/proxy", "{}", { ip: "10.8.0.1" }), env);
    await worker.fetch(makeRequest("/api/jira/proxy", "{}", { ip: "10.8.0.1", cookie }), env);

    expect(limit.mock.calls.map(([options]) => options.key)).toEqual(Array(3).fill("proxy:10.8.0.1"));
  });

  it("returns 429 without issuing a session when the IP is over the limit", async () => {
    const env = makeEnv({ PROXY_IP_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: false }) } });
    const res = await worker.fetch(makeRequest("/api/jira/proxy", "{}"), env);

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(env.PROXY_RATE_LIMITER.limit).not.toHaveBeenCalled();
    expect(findLog(collectLogs(consoleSpy), "proxy_ip_rate_limited_durable")).toBeDefined();
  });

  it.each([
    ["2001:db8:1:2:aaaa::1", "2001:db8:1:2:bbbb:cccc:dddd:eeee", "proxy:2001:db8:1:2"],
    ["2001:db8::1", "2001:db8::ffff:2", "proxy:2001:db8:0:0"],
    ["2001:db8::1", "2001:0DB8:0000:0000:1::", "proxy:2001:db8:0:0"],
    ["::1", "::", "proxy:0:0:0:0"],
    ["192.0.2.1", "::FFFF:192.0.2.1", "proxy:192.0.2.1"],
    ["64:ff9b::192.0.2.1", "64:ff9b::1", "proxy:64:ff9b:0:0"],
  ])("gives %s and %s the same key", async (a, b, key) => {
    const limit = vi.fn(async (_options: { key: string }) => ({ success: true }));
    const env = makeEnv({ PROXY_IP_RATE_LIMITER: { limit } });
    await worker.fetch(makeRequest("/api/jira/proxy", "{}", { ip: a }), env);
    await worker.fetch(makeRequest("/api/jira/proxy", "{}", { ip: b }), env);

    expect(limit.mock.calls.map(([options]) => options.key)).toEqual([key, key]);
  });

  it("fails closed when the binding is missing and open when it throws", async () => {
    const missing = makeEnv({ PROXY_IP_RATE_LIMITER: undefined as unknown as Env["PROXY_IP_RATE_LIMITER"] });
    expect((await worker.fetch(makeRequest("/api/jira/proxy", "{}"), missing)).status).toBe(503);
    expect(findLog(collectLogs(consoleSpy), "ip_rate_limiter_binding_missing")).toBeDefined();

    const failing = makeEnv({ PROXY_IP_RATE_LIMITER: { limit: vi.fn().mockRejectedValue(new Error("unavailable")) } });
    // 400 is the proxy handler rejecting "{}", so the request got past the limiter.
    expect((await worker.fetch(makeRequest("/api/jira/proxy", "{}"), failing)).status).toBe(400);
    expect(findLog(collectLogs(consoleSpy), "ip_rate_limiter_failed")).toBeDefined();
    expect(failing.PROXY_RATE_LIMITER.limit).toHaveBeenCalledOnce();
  });

  it("rejects the 61st request in a minute before calling either binding", async () => {
    const env = makeEnv();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) {
      statuses.push((await worker.fetch(makeRequest("/api/jira/proxy", "{}", { ip: "10.6.0.1" }), env)).status);
    }

    expect(statuses).toEqual([...Array<number>(60).fill(400), 429]);
    expect(env.PROXY_IP_RATE_LIMITER.limit).toHaveBeenCalledTimes(60);
    expect(env.PROXY_RATE_LIMITER.limit).toHaveBeenCalledTimes(60);
  });
});

describe("report tunnels", () => {
  it.each([
    ["/api/error-reporting", `{"dsn":"https://abc123@o123456.ingest.sentry.io/7890123"}\n{}`, 200],
    ["/api/csp-report", `{"csp-report":{"document-uri":"https://gh.gordoncode.dev/"}}`, 204],
  ])("%s does not spend the IP's budget on requests from other origins", async (path, body, okStatus) => {
    const ip = `10.7.0.${++requestCounter}`;
    for (let i = 0; i < 20; i++) {
      const foreign = makeRequest(path, body, { ip });
      foreign.headers.set("Origin", "https://other.example");
      expect((await worker.fetch(foreign, makeEnv())).status).toBe(403);
    }

    expect((await worker.fetch(makeRequest(path, body, { ip }), makeEnv())).status).toBe(okStatus);
  });

  it.each(["null", "1", '"text"'])("rejects an envelope whose header is %s with 400", async (header) => {
    const res = await worker.fetch(makeRequest("/api/error-reporting", `${header}\n{}`), makeEnv());
    expect(res.status).toBe(400);
  });
});
