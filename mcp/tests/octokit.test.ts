// ── octokit.ts unit tests ──────────────────────────────────────────────────────
// Tests createOctokitClient (write guard), getOptionalOctokitClient (singleton),
// getOctokitClient (throws without token), and validateTokenScopes.

import { describe, it, expect, vi, afterEach } from "vitest";

// ── Write guard tests ─────────────────────────────────────────────────────────

describe("createOctokitClient — write guard hook", () => {
  it("allows GET requests through", async () => {
    const { createOctokitClient } = await import("../src/octokit.js");
    const client = createOctokitClient("fake-token");

    let capturedMethod: string | undefined;
    client.hook.wrap("request", async (_request, options) => {
      capturedMethod = (options.method ?? "GET").toUpperCase();
      return { data: {}, headers: {}, status: 200, url: options.url };
    });

    await client.request("GET /user");
    expect(capturedMethod).toBe("GET");
  });

  it("allows POST /graphql through", async () => {
    const { createOctokitClient } = await import("../src/octokit.js");
    const client = createOctokitClient("fake-token");

    let capturedUrl: string | undefined;
    client.hook.wrap("request", async (_request, options) => {
      capturedUrl = options.url;
      return { data: {}, headers: {}, status: 200, url: options.url };
    });

    await client.request("POST /graphql", { query: "{ viewer { login } }" });
    expect(capturedUrl).toBe("/graphql");
  });

  it("blocks PUT requests", async () => {
    const { createOctokitClient } = await import("../src/octokit.js");
    const client = createOctokitClient("fake-token");
    // No hook.wrap — before hook fires and throws before any network call
    await expect(
      client.request("PUT /repos/{owner}/{repo}/contents/{path}" as Parameters<typeof client.request>[0], {
        owner: "o", repo: "r", path: "f.txt", message: "u", content: "dA==", sha: "abc",
      })
    ).rejects.toThrow("Write operation blocked");
  });

  it("blocks DELETE requests", async () => {
    const { createOctokitClient } = await import("../src/octokit.js");
    const client = createOctokitClient("fake-token");
    await expect(
      client.request("DELETE /repos/{owner}/{repo}" as Parameters<typeof client.request>[0], {
        owner: "o", repo: "r",
      })
    ).rejects.toThrow("Write operation blocked");
  });

  it("blocks GraphQL mutations (including addPullRequestReview) on POST /graphql", async () => {
    const { createOctokitClient } = await import("../src/octokit.js");
    const client = createOctokitClient("fake-token");

    await expect(
      client.request("POST /graphql", {
        query: `mutation ApprovePullRequest($pullRequestId: ID!, $commitOID: GitObjectID!) {
          addPullRequestReview(input: { pullRequestId: $pullRequestId, commitOID: $commitOID, event: APPROVE }) {
            pullRequestReview { state }
          }
        }`,
        variables: {
          pullRequestId: "PR_kwDOtest42",
          commitOID: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
        },
      })
    ).rejects.toThrow(/Write operation blocked/);

    await expect(
      client.request("POST /graphql", {
        query: `mutation { mergePullRequest(input: { pullRequestId: "PR_kwDOtest42" }) { clientMutationId } }`,
      })
    ).rejects.toThrow(/Write operation blocked/);

    await expect(
      client.request("POST /graphql", {
        query: `# query { viewer { login } }\nmutation { closePullRequest(input: { pullRequestId: "PR_kwDOtest42" }) { clientMutationId } }`,
      })
    ).rejects.toThrow(/Write operation blocked/);

    await expect(
      client.request("POST /graphql", {
        query: `subscription { viewer { login } }`,
      })
    ).rejects.toThrow(/Write operation blocked/);
  });

  it("blocks MARK_PR_READY_MUTATION (markPullRequestReadyForReview) on POST /graphql", async () => {
    const { createOctokitClient } = await import("../src/octokit.js");
    const { MARK_PR_READY_MUTATION } = await import("../../src/shared/validation.js");
    const client = createOctokitClient("fake-token");

    await expect(
      client.request("POST /graphql", {
        query: MARK_PR_READY_MUTATION,
        variables: {
          pullRequestId: "PR_kwDOtest42",
        },
      })
    ).rejects.toThrow(/Write operation blocked/);
  });
});

// ── Error and rate-limit policy tests ─────────────────────────────────────────

describe("createOctokitClient — errors", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function requestError(token: string): Promise<Error & { status?: number }> {
    const { createOctokitClient } = await import("../src/octokit.js");
    try {
      await createOctokitClient(token).request("GET /user", { request: { retries: 0 } });
    } catch (err) {
      return err as Error;
    }
    throw new Error("expected the request to fail");
  }

  function stubFetch(status: number, body: string, headers: Record<string, string> = {}) {
    const fetchMock = vi.fn(async () =>
      new Response(body, { status, headers: { "content-type": "application/json", ...headers } }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("redacts a malformed token that fetch quotes in its error", async () => {
    // Node's own fetch rejects the header before opening a connection.
    const error = await requestError("ghp_first\nghp_second\n");
    expect(error.message).toContain("invalid header value");
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain("ghp_");
  });

  it.each(["Bearer ", "token ", "  bearer Bearer  ", "Bearer \nBearer "])("redacts a token given with the prefix %j", async (prefix) => {
    const error = await requestError(`${prefix}ghp_FAKEaaa\nFAKEbbb`);
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain("FAKE");
  });

  it("redacts a token that crosses the length limit", async () => {
    const token = `ghp_${"FAKE".repeat(9)}`;
    stubFetch(401, JSON.stringify({ message: "x".repeat(490) + token }));
    const error = await requestError(token);
    expect(error.message).not.toContain("ghp_");
  });

  // The throttling plugin waits on timers, so these are faked.
  it.each([
    ["primary", 10, 2], ["primary", 11, 1],
    ["secondary", 10, 2], ["secondary", 11, 1],
  ])("a %s rate limit with a %is wait makes %i request(s)", async (kind, wait, calls) => {
    // Load the module first: an import still pending would outlast the clock advance below.
    await import("../src/octokit.js");
    vi.useFakeTimers({ now: 1_000_000_000_000 });
    try {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const fetchMock = kind === "primary"
        // The plugin waits one second past the reset time. A getter, because the limiter shared
        // between tests can delay the request on the fake clock.
        ? stubFetch(403, JSON.stringify({ message: "API rate limit exceeded" }), {
            "x-ratelimit-remaining": "0",
            get "x-ratelimit-reset"() { return String(Math.floor(Date.now() / 1000) + wait - 1); },
          })
        : stubFetch(403, JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
            "retry-after": String(wait),
          });
      const pending = requestError("fake-token");
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await pending).message).toContain("rate limit");
      expect(fetchMock).toHaveBeenCalledTimes(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shortens an HTML error page and keeps the status", async () => {
    stubFetch(502, `<html>${"x".repeat(50_000)}</html>`, { "content-type": "text/html" });
    const error = await requestError("fake-token");
    expect(error.status).toBe(502);
    expect(error.message.length).toBeLessThanOrEqual(501);
    expect(error.message).toMatch(/^<html>x+…$/);
  });

  it.each([
    ["cut-off JSON", '{"total_count": 3, "items": [', {}],
    ["an empty body", "", {}],
    ["an HTML page", "<html>Sign in to the network</html>", { "content-type": "text/html" }],
  ])("rejects a successful response with %s", async (_name, body, headers) => {
    stubFetch(200, body, headers);
    const error = await requestError("fake-token");
    expect(error.message).toBe("GitHub's response was incomplete or not JSON");
  });

  it("retries once when the rate limit has already reset", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = stubFetch(403, JSON.stringify({ message: "API rate limit exceeded" }), {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1",
    });
    await requestError("fake-token");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// ── Singleton tests ───────────────────────────────────────────────────────────

describe("getOptionalOctokitClient", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("returns null when GITHUB_TOKEN is not set", async () => {
    delete process.env.GITHUB_TOKEN;
    vi.resetModules();
    const { getOptionalOctokitClient } = await import("../src/octokit.js");
    expect(getOptionalOctokitClient()).toBeNull();
  });

  it("returns null when GITHUB_TOKEN is blank", async () => {
    vi.stubEnv("GITHUB_TOKEN", "  \n");
    vi.resetModules();
    const { getOptionalOctokitClient } = await import("../src/octokit.js");
    expect(getOptionalOctokitClient()).toBeNull();
  });

  it("returns an Octokit instance when GITHUB_TOKEN is set", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_testtoken");
    vi.resetModules();
    const { getOptionalOctokitClient } = await import("../src/octokit.js");
    const client = getOptionalOctokitClient();
    expect(client).not.toBeNull();
    expect(typeof client?.request).toBe("function");
  });

  it("returns the same singleton on repeated calls", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_testtoken");
    vi.resetModules();
    const { getOptionalOctokitClient } = await import("../src/octokit.js");
    expect(getOptionalOctokitClient()).toBe(getOptionalOctokitClient());
  });
});

describe("getOctokitClient", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("throws when GITHUB_TOKEN is not set", async () => {
    delete process.env.GITHUB_TOKEN;
    vi.resetModules();
    const { getOctokitClient } = await import("../src/octokit.js");
    expect(() => getOctokitClient()).toThrow("GITHUB_TOKEN");
  });
});

// ── validateTokenScopes ───────────────────────────────────────────────────────

describe("validateTokenScopes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("returns false when GITHUB_TOKEN is not set", async () => {
    delete process.env.GITHUB_TOKEN;
    vi.resetModules();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { validateTokenScopes } = await import("../src/octokit.js");
    expect(await validateTokenScopes()).toBe(false);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("No GITHUB_TOKEN set"));
  });

  it("detects fine-grained PAT (no x-oauth-scopes header)", async () => {
    vi.stubEnv("GITHUB_TOKEN", "github_pat_fake");
    vi.resetModules();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { getOptionalOctokitClient, validateTokenScopes } = await import("../src/octokit.js");
    const client = getOptionalOctokitClient()!;
    vi.spyOn(client, "request").mockResolvedValue({
      data: { login: "testuser" },
      headers: {},
      status: 200,
      url: "",
    } as never);

    expect(await validateTokenScopes()).toBe(true);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("fine-grained PAT"));
  });

  it("validates classic PAT with all required scopes", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_classic");
    vi.resetModules();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { getOptionalOctokitClient, validateTokenScopes } = await import("../src/octokit.js");
    const client = getOptionalOctokitClient()!;
    vi.spyOn(client, "request").mockResolvedValue({
      data: { login: "octocat" },
      headers: { "x-oauth-scopes": "repo, read:org" },
      status: 200,
      url: "",
    } as never);

    expect(await validateTokenScopes()).toBe(true);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("Token validated"));
  });

  it("warns when required scopes are missing", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_limited");
    vi.resetModules();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { getOptionalOctokitClient, validateTokenScopes } = await import("../src/octokit.js");
    const client = getOptionalOctokitClient()!;
    vi.spyOn(client, "request").mockResolvedValue({
      data: { login: "partial" },
      headers: { "x-oauth-scopes": "read:user" },
      status: 200,
      url: "",
    } as never);

    expect(await validateTokenScopes()).toBe(true);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("missing required scopes"));
  });

  it("returns false when request throws", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_bad");
    vi.resetModules();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { getOptionalOctokitClient, validateTokenScopes } = await import("../src/octokit.js");
    const client = getOptionalOctokitClient()!;
    vi.spyOn(client, "request").mockRejectedValue(new Error("401 Unauthorized"));

    expect(await validateTokenScopes()).toBe(false);
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining("Token validation failed"),
      expect.stringContaining("401 Unauthorized")
    );
  });
});
