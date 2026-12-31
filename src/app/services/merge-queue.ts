import { updateGraphqlRateLimit, type getClient } from "./github";
import { isGitHubApiOutage } from "./github-status";
import { extractPartialGraphqlData } from "../lib/graphql-partial";
import { isUnauthorizedError } from "../lib/http-errors";
import {
  extractRetryAfterSeconds,
  isSecondaryRateLimitError,
  isSecondaryRateLimited,
  recordSecondaryRateLimit,
} from "../lib/secondary-rate-limit";
import {
  MERGE_QUEUES_QUERY,
  MERGE_QUEUE_MEMBERSHIP_QUERY,
  mapMembership,
  mapMergeQueue,
  type MergeQueue,
  type MergeQueueMembership,
  type RawMergeQueue,
  type RawMergeQueueMembership,
} from "../../shared/merge-queue";
import type { RepoRef } from "../../shared/types";
import type { ApiCallSource } from "./api-usage";

export type GitHubClient = NonNullable<ReturnType<typeof getClient>>;

export interface FetchOutcome {
  hadErrors: boolean;
  rateLimited: boolean;
}

export const MAX_WATCHED_QUEUES = 20;

const MEMBERSHIP_BATCH_SIZE = 50;
const MIN_MEMBERSHIP_BATCH_SIZE = 12;
const DISCOVERY_BATCH_SIZE = 25;
const API_SOURCE: ApiCallSource = "mergeQueue";

interface RateLimited {
  rateLimit?: { cost?: number; limit: number; remaining: number; resetAt: string } | null;
}

interface NodesResponse<T> extends RateLimited {
  nodes: (T | null)[];
}

interface DiscoveryRepo {
  mergeQueue: {
    id: string;
    entries: {
      nodes: ({ enqueuer: { login: string } | null; pullRequest: { id: string } | null } | null)[] | null;
    } | null;
  } | null;
}

interface GraphqlErrorItem {
  type?: string;
  path?: unknown[];
}

interface QueryResult<T> {
  data: Partial<T> | null;
  errors: GraphqlErrorItem[];
  /** The request failed as a whole: no GraphQL error says which part is missing. */
  failed: boolean;
  rateLimited: boolean;
}

function graphqlErrors(err: unknown): GraphqlErrorItem[] {
  if (!err || typeof err !== "object" || !("errors" in err) || !Array.isArray(err.errors)) return [];
  return (err.errors as unknown[]).flatMap((e) => {
    if (!e || typeof e !== "object") return [];
    const { type, path } = e as { type?: unknown; path?: unknown };
    return [{
      ...(typeof type === "string" ? { type } : {}),
      ...(Array.isArray(path) ? { path: path as unknown[] } : {}),
    }];
  });
}

const OPTIONAL_ACTOR_FIELDS = new Set<unknown>(["author", "enqueuer"]);

function isPrimaryRateLimitError(err: unknown, errors: readonly GraphqlErrorItem[]): boolean {
  if (errors.some((e) => e.type === "RATE_LIMITED")) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as {
    status?: unknown;
    headers?: Record<string, string | number | undefined>;
    response?: { status?: unknown; headers?: Record<string, string | number | undefined> };
  };
  const status = e.status ?? e.response?.status;
  if (status !== 403 && status !== 429) return false;
  const remaining = e.response?.headers?.["x-ratelimit-remaining"] ?? e.headers?.["x-ratelimit-remaining"];
  return remaining !== undefined && String(remaining) === "0";
}

/** Sends one query. Resolves with whatever GitHub returned; rejects only on a 401. */
async function runQuery<T extends RateLimited>(
  client: GitHubClient,
  query: string,
  variables: Record<string, unknown>,
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<QueryResult<T>> {
  const request = signal ? { apiSource: API_SOURCE, signal } : { apiSource: API_SOURCE };
  try {
    const data = await client.graphql<T>(query, { ...variables, request });
    if (signal?.aborted || shouldStop?.()) return { data: null, errors: [], failed: false, rateLimited: false };
    if (data.rateLimit) updateGraphqlRateLimit(data.rateLimit);
    return { data, errors: [], failed: false, rateLimited: false };
  } catch (err) {
    if (signal?.aborted || shouldStop?.()) return { data: null, errors: [], failed: true, rateLimited: false };
    if (isUnauthorizedError(err)) throw err;
    const secondaryLimited = isSecondaryRateLimitError(err);
    const errors = graphqlErrors(err);
    const primaryLimited = !secondaryLimited && isPrimaryRateLimitError(err, errors);
    const rateLimited = secondaryLimited || primaryLimited;
    if (secondaryLimited) recordSecondaryRateLimit("graphql", extractRetryAfterSeconds(err));
    const data = extractPartialGraphqlData<T>(err);
    if (data?.rateLimit) updateGraphqlRateLimit(data.rateLimit);
    // Missing access and deleted items are expected and handled per item by the callers.
    if (rateLimited || errors.length === 0 || errors.some((e) => e.type !== "FORBIDDEN" && e.type !== "NOT_FOUND")) {
      console.warn("[merge-queue] GraphQL request failed:", err);
    }
    return { data, errors, failed: rateLimited || errors.length === 0, rateLimited };
  }
}

interface ItemErrors<K> {
  forbidden: Set<K>;
  /** GitHub says the item itself doesn't exist (not just something inside it). */
  notFound: Set<K>;
  errored: Set<K>;
  hadErrors: boolean;
}

/** Sorts a response's errors by the item each belongs to. `keyOf` reads the item from an error path. */
function classifyErrors<K>(result: QueryResult<unknown>, keyOf: (path: unknown[]) => { key: K; depth: number } | null): ItemErrors<K> {
  const out: ItemErrors<K> = { forbidden: new Set(), notFound: new Set(), errored: new Set(), hadErrors: result.failed };
  for (const { type, path } of result.errors) {
    const item = path ? keyOf(path) : null;
    if (item && type === "FORBIDDEN") {
      out.forbidden.add(item.key);
    } else if (item && type === "NOT_FOUND" && path) {
      if (path.length === item.depth) {
        out.notFound.add(item.key);
      } else if (!OPTIONAL_ACTOR_FIELDS.has(path[path.length - 1])) {
        out.hadErrors = true;
        out.errored.add(item.key);
      }
    } else {
      out.hadErrors = true;
      if (item) out.errored.add(item.key);
    }
  }
  return out;
}

function nodeKey(path: unknown[]): { key: number; depth: number } | null {
  const index = path[1];
  return path[0] === "nodes" && typeof index === "number" ? { key: index, depth: 2 } : null;
}

function aliasKey(path: unknown[]): { key: number; depth: number } | null {
  const match = typeof path[0] === "string" ? /^r(\d+)$/.exec(path[0]) : null;
  return match ? { key: Number(match[1]), depth: 1 } : null;
}

export async function fetchQueueMembership(
  client: GitHubClient,
  prNodeIds: readonly string[],
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<FetchOutcome & {
  members: Map<number, MergeQueueMembership>;
  forbiddenPrNodeIds: Set<string>;
  missingPrNodeIds: Set<string>;
}> {
  const out = {
    members: new Map<number, MergeQueueMembership>(),
    forbiddenPrNodeIds: new Set<string>(),
    missingPrNodeIds: new Set<string>(),
    hadErrors: false,
    rateLimited: false,
  };
  let batchSize = MEMBERSHIP_BATCH_SIZE;
  let offset = 0;
  while (offset < prNodeIds.length) {
    if (signal?.aborted || shouldStop?.()) return out;
    if (isSecondaryRateLimited("graphql")) return { ...out, hadErrors: true, rateLimited: true };
    if (isGitHubApiOutage()) return { ...out, hadErrors: true };
    const ids = prNodeIds.slice(offset, offset + batchSize);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one request at a time, so a rate limit stops the rest
    const result = await runQuery<NodesResponse<RawMergeQueueMembership>>(
      client,
      MERGE_QUEUE_MEMBERSHIP_QUERY,
      { ids },
      shouldStop,
      signal,
    );
    if (signal?.aborted || shouldStop?.()) return out;
    const nodes = result.data?.nodes ?? [];

    // The query was too expensive to answer at all: ask for fewer pull requests at a time.
    if (result.errors.some((e) => e.type === "RESOURCE_LIMITS_EXCEEDED") && nodes.every((node) => node === null)) {
      if (ids.length <= MIN_MEMBERSHIP_BATCH_SIZE) return { ...out, hadErrors: true };
      batchSize = Math.max(MIN_MEMBERSHIP_BATCH_SIZE, Math.floor(ids.length / 2));
      continue;
    }

    const errors = classifyErrors(result, nodeKey);
    if (errors.hadErrors) out.hadErrors = true;
    for (const [i, id] of ids.entries()) {
      const node = nodes[i];
      if (errors.forbidden.has(i)) out.forbiddenPrNodeIds.add(id);
      else if (errors.notFound.has(i)) out.missingPrNodeIds.add(id);
      else if (errors.errored.has(i)) continue;
      else if (node?.databaseId != null) out.members.set(node.databaseId, mapMembership(node));
      else if (!errors.hadErrors) out.missingPrNodeIds.add(id);
    }
    if (result.rateLimited) return { ...out, hadErrors: true, rateLimited: true };
    offset += ids.length;
  }
  return out;
}

/** Repo names go in as variables, never into the query text. */
function buildDiscoveryQuery(count: number): string {
  const indices = Array.from({ length: count }, (_, i) => i);
  const params = indices.map((i) => `$o${i}: String!, $n${i}: String!`).join(", ");
  const aliases = indices.map((i) => `
    r${i}: repository(owner: $o${i}, name: $n${i}) {
      mergeQueue {
        id
        entries(first: 100) {
          nodes {
            enqueuer { login }
            pullRequest { id }
          }
        }
      }
    }`).join("");
  return `query(${params}) {${aliases}
    rateLimit { cost limit remaining resetAt }
  }`;
}

/** Finds which repos have a merge queue on their default branch, and the pull requests the viewer queued there. */
export async function fetchQueueDiscovery(
  client: GitHubClient,
  repos: readonly RepoRef[],
  viewerLogin: string,
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<FetchOutcome & {
  noQueueRepos: Set<string>;
  forbiddenRepos: Set<string>;
  enqueuedByViewer: Set<string>;
  answeredRepos: Set<string>;
}> {
  const out = {
    noQueueRepos: new Set<string>(),
    forbiddenRepos: new Set<string>(),
    enqueuedByViewer: new Set<string>(),
    answeredRepos: new Set<string>(),
    hadErrors: false,
    rateLimited: false,
  };
  const viewer = viewerLogin.toLowerCase();
  for (let offset = 0; offset < repos.length; offset += DISCOVERY_BATCH_SIZE) {
    if (signal?.aborted || shouldStop?.()) return out;
    if (isSecondaryRateLimited("graphql")) return { ...out, hadErrors: true, rateLimited: true };
    if (isGitHubApiOutage()) return { ...out, hadErrors: true };
    const batch = repos.slice(offset, offset + DISCOVERY_BATCH_SIZE);
    const variables = Object.fromEntries(batch.flatMap((repo, i) => [[`o${i}`, repo.owner], [`n${i}`, repo.name]]));
    // oxlint-disable-next-line eslint/no-await-in-loop -- one request at a time, so a rate limit stops the rest
    const result = await runQuery<Record<`r${number}`, DiscoveryRepo | null> & RateLimited>(
      client,
      buildDiscoveryQuery(batch.length),
      variables,
      shouldStop,
      signal,
    );
    if (signal?.aborted || shouldStop?.()) return out;
    const errors = classifyErrors(result, aliasKey);
    if (errors.hadErrors) out.hadErrors = true;
    for (const [i, { fullName }] of batch.entries()) {
      const repo = result.data?.[`r${i}`];
      if (errors.forbidden.has(i)) out.forbiddenRepos.add(fullName);
      else if (errors.notFound.has(i)) {
        out.noQueueRepos.add(fullName);
        out.answeredRepos.add(fullName);
      } else if (errors.errored.has(i)) continue;
      else if (repo?.mergeQueue) {
        out.answeredRepos.add(fullName);
        for (const entry of repo.mergeQueue.entries?.nodes ?? []) {
          if (viewer && entry?.pullRequest && entry.enqueuer?.login.toLowerCase() === viewer) {
            out.enqueuedByViewer.add(entry.pullRequest.id);
          }
        }
      } else if (repo || !errors.hadErrors) {
        out.noQueueRepos.add(fullName);
        out.answeredRepos.add(fullName);
      }
    }
    if (result.rateLimited) return { ...out, hadErrors: true, rateLimited: true };
  }
  return out;
}

/** Loads the first MAX_WATCHED_QUEUES queues in the order given. Empty queues are left out. */
export async function fetchMergeQueues(
  client: GitHubClient,
  queueIds: readonly string[],
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<FetchOutcome & { queues: MergeQueue[]; forbiddenIds: Set<string> }> {
  const out = { queues: [] as MergeQueue[], forbiddenIds: new Set<string>(), hadErrors: false, rateLimited: false };
  const ids = queueIds.slice(0, MAX_WATCHED_QUEUES);
  if (ids.length === 0 || signal?.aborted || shouldStop?.()) return out;
  if (isSecondaryRateLimited("graphql")) return { ...out, hadErrors: true, rateLimited: true };
  const result = await runQuery<NodesResponse<RawMergeQueue>>(client, MERGE_QUEUES_QUERY, { ids }, shouldStop, signal);
  if (signal?.aborted || shouldStop?.()) return out;
  const errors = classifyErrors(result, nodeKey);
  out.hadErrors = errors.hadErrors;
  out.rateLimited = result.rateLimited;
  for (const [i, id] of ids.entries()) {
    const node = result.data?.nodes?.[i];
    if (errors.forbidden.has(i)) out.forbiddenIds.add(id);
    else if (node && !errors.errored.has(i)) {
      const queue = mapMergeQueue(node);
      if (queue) out.queues.push(queue);
    }
  }
  return out;
}
