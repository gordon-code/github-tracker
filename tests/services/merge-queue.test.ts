import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeSecondaryRateLimitError } from "../helpers/secondary-rate-limit";
import { isSecondaryRateLimited, resetSecondaryRateLimit } from "../../src/app/lib/secondary-rate-limit";
import type { RepoRef } from "../../src/shared/types";
import type { RawMergeQueueMembership } from "../../src/shared/merge-queue";
import { QUEUE_ID, healthyQueue, prDbId, prNodeId, rawEntry, rawMembership, rawQueue } from "../fixtures/merge-queue";

const mockUpdateGraphqlRateLimit = vi.fn();
vi.mock("../../src/app/services/github", () => ({
  updateGraphqlRateLimit: (...args: unknown[]) => mockUpdateGraphqlRateLimit(...args),
}));

let outage = false;
vi.mock("../../src/app/services/github-status", () => ({ isGitHubApiOutage: () => outage }));

import {
  MAX_WATCHED_QUEUES,
  fetchMergeQueues,
  fetchQueueDiscovery,
  fetchQueueMembership,
  type GitHubClient,
} from "../../src/app/services/merge-queue";

const RATE_LIMIT = { cost: 1, limit: 5000, remaining: 4990, resetAt: "2026-01-10T09:00:00Z" };

type Variables = Record<string, unknown> & { ids: string[]; request: { apiSource: string } };
type Responder = (query: string, variables: Variables) => unknown;

/** A fake Octokit whose graphql() resolves with `respond`'s value or rejects with what it throws. */
function fakeClient(respond: Responder) {
  const graphql = vi.fn(async (query: string, variables: Variables) => respond(query, variables));
  return { client: { graphql } as unknown as GitHubClient, graphql };
}

function graphqlError(errors: { type?: string; path?: unknown[] }[], data: unknown): Error {
  return Object.assign(new Error("GraphQL error"), { name: "GraphqlResponseError", headers: {}, errors, data });
}

function repos(count: number): RepoRef[] {
  return Array.from({ length: count }, (_, i) => ({ owner: "acme", name: `widgets-${i}`, fullName: `acme/widgets-${i}` }));
}

/** Answers a membership query for ids made by prNodeId(). */
function memberNodes(ids: string[]): RawMergeQueueMembership[] {
  return ids.map((id) => rawMembership(Number(id.slice(3)), 1));
}

const nodeIds = (count: number) => Array.from({ length: count }, (_, i) => prNodeId(101 + i));

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  outage = false;
  mockUpdateGraphqlRateLimit.mockClear();
  resetSecondaryRateLimit();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  resetSecondaryRateLimit();
});

describe("fetchQueueMembership", () => {
  it("asks for 50 pull requests at a time and keys the result by database id", async () => {
    const { client, graphql } = fakeClient((_q, { ids }) => ({ nodes: memberNodes(ids), rateLimit: RATE_LIMIT }));
    const result = await fetchQueueMembership(client, nodeIds(120));
    expect(graphql.mock.calls.map(([, v]) => v.ids.length)).toEqual([50, 50, 20]);
    expect(graphql.mock.calls[0][1].request).toEqual({ apiSource: "mergeQueue" });
    expect(result.members.size).toBe(120);
    expect(result.members.get(prDbId(101))?.prNodeId).toBe(prNodeId(101));
    expect(result).toMatchObject({ hadErrors: false, rateLimited: false });
    expect(mockUpdateGraphqlRateLimit).toHaveBeenCalledTimes(3);
    expect(mockUpdateGraphqlRateLimit).toHaveBeenCalledWith(RATE_LIMIT);
  });

  it("makes no request for an empty list", async () => {
    const { client, graphql } = fakeClient(() => ({}));
    expect((await fetchQueueMembership(client, [])).hadErrors).toBe(false);
    expect(graphql).not.toHaveBeenCalled();
  });

  it("records FORBIDDEN and NOT_FOUND nodes without reporting an error", async () => {
    const { client } = fakeClient((_q, { ids }) => {
      const nodes: unknown[] = memberNodes(ids);
      nodes[1] = null;
      nodes[2] = null;
      throw graphqlError(
        [
          { type: "FORBIDDEN", path: ["nodes", 0, "mergeQueue"] },
          { type: "FORBIDDEN", path: ["nodes", 1] },
          { type: "NOT_FOUND", path: ["nodes", 2] },
        ],
        { nodes, rateLimit: RATE_LIMIT },
      );
    });
    const result = await fetchQueueMembership(client, nodeIds(4));
    expect(result.hadErrors).toBe(false);
    expect([...result.forbiddenPrNodeIds]).toEqual([prNodeId(101), prNodeId(102)]);
    expect([...result.missingPrNodeIds]).toEqual([prNodeId(103)]);
    expect([...result.members.keys()]).toEqual([prDbId(104)]);
    expect(mockUpdateGraphqlRateLimit).toHaveBeenCalledWith(RATE_LIMIT);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps valid nodes and reports an error when one node fails", async () => {
    const { client } = fakeClient((_q, { ids }) => {
      throw graphqlError([{ type: "INTERNAL", path: ["nodes", 0, "mergeQueueEntry"] }], { nodes: memberNodes(ids) });
    });
    const result = await fetchQueueMembership(client, nodeIds(2));
    expect(result.hadErrors).toBe(true);
    expect([...result.members.keys()]).toEqual([prDbId(102)]);
    expect(result.missingPrNodeIds.size).toBe(0);
  });

  it("treats a null node in a clean response as missing", async () => {
    const { client } = fakeClient(() => ({ nodes: [null] }));
    const result = await fetchQueueMembership(client, nodeIds(1));
    expect(result).toMatchObject({ hadErrors: false });
    expect([...result.missingPrNodeIds]).toEqual([prNodeId(101)]);
  });

  it("carries on with the next batch after a server error", async () => {
    let calls = 0;
    const { client } = fakeClient((_q, { ids }) => {
      if (++calls === 1) throw Object.assign(new Error("Bad gateway"), { status: 502 });
      return { nodes: memberNodes(ids) };
    });
    const result = await fetchQueueMembership(client, nodeIds(60));
    expect(result).toMatchObject({ hadErrors: true, rateLimited: false });
    expect(result.members.size).toBe(10);
    expect(result.missingPrNodeIds.size).toBe(0);
  });

  it("halves the batch when GitHub's resource limits leave every node null", async () => {
    const { client, graphql } = fakeClient((_q, { ids }) => {
      if (ids.length > 25) {
        throw graphqlError([{ type: "RESOURCE_LIMITS_EXCEEDED", path: ["nodes"] }], { nodes: ids.map(() => null) });
      }
      return { nodes: memberNodes(ids) };
    });
    const result = await fetchQueueMembership(client, nodeIds(60));
    expect(graphql.mock.calls.map(([, v]) => v.ids.length)).toEqual([50, 25, 25, 10]);
    expect(result.hadErrors).toBe(false);
    expect(result.members.size).toBe(60);
  });

  it("gives up once a batch of 12 still exceeds the resource limits", async () => {
    const { client, graphql } = fakeClient(() => {
      throw graphqlError([{ type: "RESOURCE_LIMITS_EXCEEDED" }], null);
    });
    const result = await fetchQueueMembership(client, nodeIds(60));
    expect(graphql.mock.calls.map(([, v]) => v.ids.length)).toEqual([50, 25, 12]);
    expect(result.hadErrors).toBe(true);
    expect(result.members.size).toBe(0);
  });

  it("does not halve when resource limits still let some nodes through", async () => {
    const { client, graphql } = fakeClient((_q, { ids }) => {
      throw graphqlError(
        [{ type: "RESOURCE_LIMITS_EXCEEDED", path: ["nodes", 1] }],
        { nodes: [memberNodes(ids)[0], null] },
      );
    });
    const result = await fetchQueueMembership(client, nodeIds(2));
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(result.hadErrors).toBe(true);
    expect(result.members.size).toBe(1);
  });

  it("starts the cooldown and stops on a secondary rate limit", async () => {
    let calls = 0;
    const { client, graphql } = fakeClient((_q, { ids }) => {
      if (++calls === 2) throw makeSecondaryRateLimitError();
      return { nodes: memberNodes(ids) };
    });
    const result = await fetchQueueMembership(client, nodeIds(150));
    expect(result).toMatchObject({ hadErrors: true, rateLimited: true });
    expect(result.members.size).toBe(50);
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(isSecondaryRateLimited("graphql")).toBe(true);

    await fetchQueueMembership(client, nodeIds(1));
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("rethrows a 401", async () => {
    const { client } = fakeClient(() => {
      throw Object.assign(new Error("Bad credentials"), { status: 401 });
    });
    await expect(fetchQueueMembership(client, nodeIds(1))).rejects.toMatchObject({ status: 401 });
  });

  it("stops remaining batches on primary GraphQL quota exhaustion (403, x-ratelimit-remaining: 0)", async () => {
    const primaryLimitErr = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999" } },
    });
    const { client, graphql } = fakeClient(() => {
      throw primaryLimitErr;
    });
    const result = await fetchQueueMembership(client, nodeIds(120));
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ hadErrors: true, rateLimited: true });
    expect(isSecondaryRateLimited("graphql")).toBe(false);
  });

  it("does not clear a queued PR on a nested NOT_FOUND for mergeQueue or mergeQueueEntry", async () => {
    const partialNode = {
      ...rawMembership(101, 1),
      isInMergeQueue: true,
      mergeQueue: null,
      mergeQueueEntry: null,
    };
    const { client } = fakeClient(() => {
      throw graphqlError(
        [{ type: "NOT_FOUND", path: ["nodes", 0, "mergeQueueEntry"] }],
        { nodes: [partialNode] },
      );
    });
    const result = await fetchQueueMembership(client, [prNodeId(101)]);
    expect(result.hadErrors).toBe(true);
    expect(result.missingPrNodeIds.size).toBe(0);
    expect(result.members.size).toBe(0);
  });

  it("stops between batches when shouldStop returns true and skips side effects when aborted", async () => {
    let stop = false;
    const { client, graphql } = fakeClient((_q, { ids }) => {
      stop = true;
      return { nodes: memberNodes(ids) };
    });
    const result = await fetchQueueMembership(client, nodeIds(120), () => stop);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ hadErrors: false, rateLimited: false });
    expect(result.members.size).toBe(0);

    const abort = new AbortController();
    const lateLimited = fakeClient(() => {
      abort.abort();
      throw makeSecondaryRateLimitError();
    });
    const abortedResult = await fetchQueueMembership(lateLimited.client, nodeIds(1), () => abort.signal.aborted, abort.signal);
    expect(abortedResult.rateLimited).toBe(false);
    expect(isSecondaryRateLimited("graphql")).toBe(false);
  });
});

describe("fetchQueueDiscovery", () => {
  const withQueue = (entries: unknown[] = []) => ({ mergeQueue: { id: QUEUE_ID, entries: { nodes: entries } } });

  it("asks for 25 repos per request and passes their names as variables", async () => {
    const { client, graphql } = fakeClient(() => ({ rateLimit: RATE_LIMIT }));
    await fetchQueueDiscovery(client, repos(30), "octocat");
    expect(graphql).toHaveBeenCalledTimes(2);
    const [query, variables] = graphql.mock.calls[0];
    expect(query).toContain("r24: repository(owner: $o24, name: $n24)");
    expect(query).not.toContain("r25:");
    expect(query).not.toMatch(/acme|widgets/);
    expect(variables).toMatchObject({ o0: "acme", n0: "widgets-0", n24: "widgets-24", request: { apiSource: "mergeQueue" } });
    expect(graphql.mock.calls[1][1]).toMatchObject({ n0: "widgets-25", n4: "widgets-29" });
    expect(mockUpdateGraphqlRateLimit).toHaveBeenCalledTimes(2);
  });

  it("finds repos without a queue and entries the viewer queued, ignoring login case", async () => {
    const { client } = fakeClient(() => ({
      r0: withQueue([
        null,
        { enqueuer: { login: "OctoCat" }, pullRequest: { id: prNodeId(101) } },
        { enqueuer: { login: "hubot" }, pullRequest: { id: prNodeId(102) } },
        { enqueuer: null, pullRequest: { id: prNodeId(103) } },
        { enqueuer: { login: "octocat" }, pullRequest: null },
      ]),
      r1: { mergeQueue: null },
    }));
    const result = await fetchQueueDiscovery(client, repos(2), "octocat");
    expect([...result.enqueuedByViewer]).toEqual([prNodeId(101)]);
    expect([...result.noQueueRepos]).toEqual(["acme/widgets-1"]);
    expect(result.hadErrors).toBe(false);
  });

  it("records FORBIDDEN and NOT_FOUND aliases without reporting an error", async () => {
    const { client } = fakeClient(() => {
      throw graphqlError(
        [
          { type: "NOT_FOUND", path: ["r0"] },
          { type: "FORBIDDEN", path: ["r1", "mergeQueue"] },
          { type: "NOT_FOUND", path: ["r2", "mergeQueue", "entries", "nodes", 0, "enqueuer"] },
        ],
        { r0: null, r1: { mergeQueue: null }, r2: withQueue([{ enqueuer: null, pullRequest: null }]) },
      );
    });
    const result = await fetchQueueDiscovery(client, repos(3), "octocat");
    expect(result.hadErrors).toBe(false);
    expect([...result.noQueueRepos]).toEqual(["acme/widgets-0"]);
    expect([...result.forbiddenRepos]).toEqual(["acme/widgets-1"]);
  });

  it("does not take a failed alias or a failed request as proof that a repo has no queue", async () => {
    const partial = fakeClient(() => {
      throw graphqlError([{ type: "INTERNAL", path: ["r0", "mergeQueue"] }], { r0: { mergeQueue: null }, r1: { mergeQueue: null } });
    });
    const result = await fetchQueueDiscovery(partial.client, repos(2), "octocat");
    expect(result.hadErrors).toBe(true);
    expect([...result.noQueueRepos]).toEqual(["acme/widgets-1"]);

    const broken = fakeClient(() => {
      throw new Error("Failed to fetch");
    });
    const failed = await fetchQueueDiscovery(broken.client, repos(2), "octocat");
    expect(failed.hadErrors).toBe(true);
    expect(failed.noQueueRepos.size).toBe(0);
  });

  it("stops between batches on a secondary rate limit and rethrows a 401", async () => {
    const limited = fakeClient(() => {
      throw makeSecondaryRateLimitError();
    });
    expect(await fetchQueueDiscovery(limited.client, repos(60), "octocat")).toMatchObject({ hadErrors: true, rateLimited: true });
    expect(limited.graphql).toHaveBeenCalledTimes(1);

    resetSecondaryRateLimit();
    const unauthorized = fakeClient(() => {
      throw Object.assign(new Error("Bad credentials"), { status: 401 });
    });
    await expect(fetchQueueDiscovery(unauthorized.client, repos(1), "octocat")).rejects.toMatchObject({ status: 401 });
  });

  it("stops remaining discovery batches on primary GraphQL quota exhaustion and when shouldStop triggers", async () => {
    const primaryLimitErr = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: { status: 403, headers: { "x-ratelimit-remaining": "0" } },
    });
    const exhausted = fakeClient(() => {
      throw primaryLimitErr;
    });
    const result = await fetchQueueDiscovery(exhausted.client, repos(60), "octocat");
    expect(exhausted.graphql).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ hadErrors: true, rateLimited: true });
    expect(isSecondaryRateLimited("graphql")).toBe(false);

    let stop = false;
    const stopped = fakeClient(() => {
      stop = true;
      return {};
    });
    const partial = await fetchQueueDiscovery(stopped.client, repos(60), "octocat", () => stop);
    expect(stopped.graphql).toHaveBeenCalledTimes(1);
    expect(partial.noQueueRepos.size).toBe(0);
  });
});

describe("an API outage that begins between batches", () => {
  it.each([
    ["membership", (client: GitHubClient) => fetchQueueMembership(client, nodeIds(60))],
    ["discovery", (client: GitHubClient) => fetchQueueDiscovery(client, repos(30), "octocat")],
  ] as const)("stops %s and keeps what was read", async (kind, fetchAll) => {
    const { client, graphql } = fakeClient((_q, { ids }) => {
      outage = true;
      return kind === "membership" ? { nodes: memberNodes(ids) } : {};
    });
    const result = await fetchAll(client);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ hadErrors: true, rateLimited: false });
    if ("members" in result) expect(result.members.size).toBe(50);
    else expect(result.noQueueRepos.size).toBe(25);
  });
});

describe("fetchMergeQueues", () => {
  it("asks for the first 20 queues in order", async () => {
    const { client, graphql } = fakeClient((_q, { ids }) => ({
      nodes: ids.map((id) => rawQueue([rawEntry(101, 1)], { id })),
      rateLimit: RATE_LIMIT,
    }));
    const ids = Array.from({ length: 25 }, (_, i) => `MQ_${i}`);
    const result = await fetchMergeQueues(client, ids);
    expect(MAX_WATCHED_QUEUES).toBe(20);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(graphql.mock.calls[0][1].ids).toEqual(ids.slice(0, 20));
    expect(graphql.mock.calls[0][1].request).toEqual({ apiSource: "mergeQueue" });
    expect(result.queues.map((q) => q.id)).toEqual(ids.slice(0, 20));
    expect(mockUpdateGraphqlRateLimit).toHaveBeenCalledWith(RATE_LIMIT);
  });

  it("leaves out empty and deleted queues", async () => {
    const { client } = fakeClient(() => ({ nodes: [rawQueue([]), null, healthyQueue] }));
    const result = await fetchMergeQueues(client, ["MQ_1", "MQ_2", QUEUE_ID]);
    expect(result.queues.map((q) => q.id)).toEqual([QUEUE_ID]);
    expect(result.hadErrors).toBe(false);
  });

  it("records forbidden queues and keeps the valid ones", async () => {
    const { client } = fakeClient(() => {
      throw graphqlError(
        [{ type: "FORBIDDEN", path: ["nodes", 0, "entries"] }, { type: "INTERNAL", path: ["nodes", 1, "entries"] }],
        { nodes: [null, rawQueue([rawEntry(101, 1)], { id: "MQ_2" }), healthyQueue] },
      );
    });
    const result = await fetchMergeQueues(client, ["MQ_1", "MQ_2", QUEUE_ID]);
    expect([...result.forbiddenIds]).toEqual(["MQ_1"]);
    expect(result.queues.map((q) => q.id)).toEqual([QUEUE_ID]);
    expect(result.hadErrors).toBe(true);
  });

  it("does not report an error when the only problem is a forbidden queue", async () => {
    const { client } = fakeClient(() => {
      throw graphqlError([{ type: "FORBIDDEN", path: ["nodes", 0] }], { nodes: [null] });
    });
    expect(await fetchMergeQueues(client, ["MQ_1"])).toMatchObject({ hadErrors: false, queues: [] });
  });

  it("reports a secondary rate limit, skips requests during it and rethrows a 401", async () => {
    const limited = fakeClient(() => {
      throw makeSecondaryRateLimitError();
    });
    expect(await fetchMergeQueues(limited.client, ["MQ_1"])).toMatchObject({ hadErrors: true, rateLimited: true });
    expect(await fetchMergeQueues(limited.client, ["MQ_1"])).toMatchObject({ hadErrors: true, rateLimited: true });
    expect(limited.graphql).toHaveBeenCalledTimes(1);

    resetSecondaryRateLimit();
    const unauthorized = fakeClient(() => {
      throw Object.assign(new Error("Bad credentials"), { status: 401 });
    });
    await expect(fetchMergeQueues(unauthorized.client, ["MQ_1"])).rejects.toMatchObject({ status: 401 });
  });
});
