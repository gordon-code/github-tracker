import * as Sentry from "@sentry/cloudflare";
import {
  type CryptoEnv,
  deriveKey,
  sealToken,
  unsealTokenWithRotation,
  sealWithExpiry,
  unsealWithExpiry,
  CREDENTIAL_BUNDLE_EXPIRY_MS,
  SEAL_SALT,
} from "./crypto";
import { JIRA_BULK_FETCH_MAX_KEYS } from "../shared/jira-types";
import { type SessionEnv, ensureSession } from "./session";
import { type TurnstileEnv, verifyTurnstile, extractTurnstileToken } from "./turnstile";
import { validateProxyRequest, validateOrigin } from "./validation";
import { getWorkerSentryOptions } from "./sentry";
import { OAUTH_CALLBACK_PATH_RE } from "../shared/oauth-callback";

// Local interface — project does not install @cloudflare/workers-types.
// Matches the real Cloudflare ExecutionContext (waitUntil + passThroughOnException).
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

// Local interface — project does not install @cloudflare/workers-types.
// Matches the subset of Cloudflare's KVNamespace this worker uses (nonce store).
interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface Env extends CryptoEnv, SessionEnv, TurnstileEnv {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  JIRA_CLIENT_ID?: string;
  JIRA_CLIENT_SECRET?: string;
  ALLOWED_ORIGIN: string;
  SENTRY_DSN?: string; // e.g. "https://key@o123456.ingest.sentry.io/7890123"
  SENTRY_SECURITY_TOKEN?: string; // Optional: Sentry security token for Allowed Domains validation
  PROXY_RATE_LIMITER: RateLimiter; // Workers Rate Limiting Binding (per session or token exchange)
  PROXY_IP_RATE_LIMITER: RateLimiter; // Workers Rate Limiting Binding (per client IP on proxy routes)
  // Single-use nonce store for /api/proxy/unseal. Optional at the type level so
  // existing hand-built test Env fixtures (which never exercise unseal) remain
  // valid; a genuinely missing binding is caught at runtime and surfaced as 503.
  CREDENTIAL_NONCE_KV?: KVNamespace;
}

type ErrorCode =
  | "token_exchange_failed"
  | "invalid_request"
  | "payload_too_large"
  | "method_not_allowed"
  | "not_found"
  | "origin_mismatch"
  | "cross_site_request"
  | "missing_csrf_header"
  | "invalid_content_type"
  | "turnstile_failed"
  | "rate_limited"
  | "seal_failed"
  | "internal_error"
  | "jira_token_exchange_failed"
  | "jira_refresh_failed"
  | "jira_proxy_error"
  | "expired"
  | "invalid";

// Structured logging — Cloudflare auto-indexes JSON fields for querying.
// NEVER log secrets: codes, tokens, client_secret, cookie values.
function log(
  level: "info" | "warn" | "error",
  event: string,
  data: Record<string, unknown>,
  request?: Request
): void {
  const entry: Record<string, unknown> = {
    worker: "github-tracker",
    event,
    ...data,
  };
  if (request) {
    const cf = (request as unknown as { cf?: Record<string, unknown> }).cf;
    entry.origin = request.headers.get("Origin");
    entry.user_agent = request.headers.get("User-Agent");
    entry.cf_country = cf?.country;
    entry.cf_colo = cf?.colo;
    entry.cf_city = cf?.city;
  }
  console[level](JSON.stringify(entry));
}

function errorResponse(
  code: ErrorCode,
  status: number,
  corsHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders,
      ...SECURITY_HEADERS,
    },
  });
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
};

// Simple in-memory rate limiter factory.
// Not durable across isolate restarts, but catches burst abuse.
// Note: CF-Connecting-IP is set by Cloudflare's proxy layer; if the workers.dev
// route is enabled, an attacker could spoof this header. Disable the workers.dev
// route in the Cloudflare dashboard for production use.
const PRUNE_THRESHOLD = 100;

function createIpRateLimiter(limit: number, windowMs: number): { check(ip: string): boolean } {
  const map = new Map<string, { count: number; resetAt: number }>();
  return {
    check(ip: string): boolean {
      const now = Date.now();
      const entry = map.get(ip);
      if (!entry || now >= entry.resetAt) {
        map.set(ip, { count: 1, resetAt: now + windowMs });
        return true;
      }
      entry.count++;
      // Periodic cleanup — runs on both allowed and denied paths to prevent
      // unbounded map growth during distributed attacks where all IPs are over-limit.
      if (map.size >= PRUNE_THRESHOLD) {
        for (const [k, e] of map) {
          if (now >= e.resetAt) map.delete(k);
        }
      }
      if (entry.count > limit) return false;
      return true;
    },
  };
}

const tokenRateLimiter = createIpRateLimiter(10, 60_000);        // token exchange: 10/min
const jiraTokenRateLimiter = createIpRateLimiter(10, 60_000);   // jira token exchange: 10/min
const jiraRefreshRateLimiter = createIpRateLimiter(30, 60_000); // jira token refresh: 30/min (more frequent, separate bucket)
const jiraTenantInfoLimiter = createIpRateLimiter(10, 60_000); // jira tenant info lookup: 10/min
const sentryRateLimiter = createIpRateLimiter(15, 60_000);    // sentry tunnel: 15/min
const cspRateLimiter = createIpRateLimiter(15, 60_000);       // csp report: 15/min
// proxy pre-gate: same limit as PROXY_IP_RATE_LIMITER, but per isolate and without a binding call. Rejects
// bursts first and still applies when a binding errors.
const proxyPreGateLimiter = createIpRateLimiter(60, 60_000);
const unsealRateLimiter = createIpRateLimiter(5, 60_000);    // credential unseal: 5/min (pre-auth oracle — tighter than proxy pre-gate)

// CF-Connecting-IP is set by Cloudflare's proxy layer in production and by
// miniflare/workerd in local dev. Always present in any real request path.
// Returns null only for malformed/synthetic requests — callers must reject.
function getClientIp(request: Request): string | null {
  return request.headers.get("CF-Connecting-IP");
}

/** Rate-limit key for a client: IPv6 clients usually hold a whole /64, so its addresses share one key. */
function ipRateLimitKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  // An IPv4-mapped address identifies one IPv4 client, not a /64.
  const mapped = /^::ffff:([\d.]+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head = "", tail] = ip.toLowerCase().split("::");
  const headGroups = head.split(":").filter(Boolean);
  const tailGroups = (tail ?? "").split(":").filter(Boolean);
  const zeros = Array<string>(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill("0");
  return [...headGroups, ...zeros, ...tailGroups]
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}

// Content-Length pre-check for readBodyText — optimization only, not a security boundary.
// Absent, non-integer, or negative Content-Length passes through to the byte count.
function checkContentLength(request: Request, maxBytes: number): boolean {
  const cl = request.headers.get("Content-Length");
  if (cl === null) return true;
  const parsed = Number(cl);
  if (!Number.isInteger(parsed) || parsed < 0) return true;
  return parsed <= maxBytes;
}

// Largest JSON body the token, seal and tenant-info endpoints accept. Their longest field, a sealed
// refresh token, is capped at 8192 characters.
const JSON_BODY_MAX_BYTES = 16 * 1024;

type BodyResult<T> = { ok: true; value: T } | { ok: false; code: "invalid_request" | "payload_too_large"; status: number };

/** Reads the request body as text, cancelling the stream as soon as it exceeds `maxBytes`. */
async function readBodyText(request: Request, maxBytes: number): Promise<BodyResult<string>> {
  const tooLarge = { ok: false, code: "payload_too_large", status: 413 } as const;
  if (!checkContentLength(request, maxBytes)) return tooLarge;
  if (!request.body) return { ok: true, value: "" };
  try {
    // An explicit reader: when a client disconnects mid-body, `for await` on the stream leaves an
    // unhandled rejection behind in workerd even though the error is caught here.
    const reader = (request.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let bytesRead = 0;
    let text = "";
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const { done, value } = await reader.read();
      if (done) return { ok: true, value: text + decoder.decode() };
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        reader.cancel().catch(() => {});
        return tooLarge;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return { ok: false, code: "invalid_request", status: 400 };
  }
}

async function readJsonBody(request: Request): Promise<BodyResult<unknown>> {
  const body = await readBodyText(request, JSON_BODY_MAX_BYTES);
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.value) as unknown };
  } catch {
    return { ok: false, code: "invalid_request", status: 400 };
  }
}

// Must check requestOrigin === allowedOrigin before reflecting.
// Returns empty object if no match — never reflects untrusted origins.
function buildCorsHeaders(
  requestOrigin: string | null,
  allowedOrigin: string,
  methods: string,
  allowHeaders: string
): Record<string, string> {
  if (requestOrigin !== allowedOrigin) return {};
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": methods,
    "Access-Control-Allow-Headers": allowHeaders,
    "Vary": "Origin",
  };
}

// ── Proxy route patterns ─────────────────────────────────────────────────────
function isProxyPath(pathname: string): boolean {
  return (
    pathname.startsWith("/api/proxy/") ||
    pathname.startsWith("/api/jira/")
  );
}

// ── Validation gate for proxy routes ─────────────────────────────────────────
// Returns a Response if rejected, null if validation passes.
// Caller must ensure pathname is a proxy path before calling.
function validateAndGuardProxyRoute(request: Request, env: Env, pathname: string): Response | null {
  const origin = request.headers.get("Origin");

  // Handle OPTIONS preflight for proxy routes explicitly.
  // Legitimate SPA requests are same-origin and don't trigger preflight,
  // so this handler exists only to explicitly reject cross-origin preflights.
  if (request.method === "OPTIONS") {
    const corsHeaders = buildCorsHeaders(origin, env.ALLOWED_ORIGIN, "POST, GET", "Content-Type, X-Requested-With, cf-turnstile-response");
    if (Object.keys(corsHeaders).length === 0) {
      return new Response(null, { status: 403, headers: SECURITY_HEADERS });
    }
    return new Response(null, {
      status: 204,
      headers: { ...corsHeaders, "Access-Control-Max-Age": "86400", ...SECURITY_HEADERS },
    });
  }

  const result = validateProxyRequest(request, env.ALLOWED_ORIGIN);
  if (!result.ok) {
    log("warn", "proxy_validation_failed", { code: result.code, pathname }, request);
    const corsHeaders = buildCorsHeaders(origin, env.ALLOWED_ORIGIN, "POST, GET", "Content-Type, X-Requested-With, cf-turnstile-response");
    return errorResponse(result.code as ErrorCode, result.status, corsHeaders);
  }

  return null;
}

// ── Sealed-token endpoint ────────────────────────────────────────────────────
// The one purpose string for the credential-export-bundle flow. Single-sourced
// here so the seal allowlist (VALID_PURPOSES), the seal-side size cap +
// sealWithExpiry branch, and the unseal-side allowlist all reference ONE value —
// changing it can never leave the seal and unseal sides silently disagreeing
// (which would drop bundles back to the 2048 cap + plain sealToken while unseal
// accepts only the new value). Declared before VALID_PURPOSES so it can be
// referenced in the Set initializer without hitting the TDZ.
const CREDENTIAL_BUNDLE_PURPOSE = "credential-export-bundle";
const VALID_PURPOSES = new Set(["jira-api-token", "jira-refresh-token", CREDENTIAL_BUNDLE_PURPOSE]);
const ALLOWED_SEARCH_PARAMS = new Set(["jql", "maxResults", "fields", "startAt"]);
const ALLOWED_ISSUE_PARAMS = new Set(["issueIdsOrKeys", "fields"]);

// Module-level cache for derived seal keys (used in token exchange, refresh, and proxy seal/re-seal).
// Keyed by purpose; invalidated when SEAL_KEY_NEXT changes.
const _nextKeyCache = new Map<string, CryptoKey>();
let _nextKeyFingerprint = "";

/** Get or derive the active encryption key for the given purpose, using SEAL_KEY_NEXT if set. */
async function getEncryptKey(env: Env, purpose: string): Promise<CryptoKey> {
  const activeKey = env.SEAL_KEY_NEXT ?? env.SEAL_KEY;
  const fingerprint = activeKey;
  if (fingerprint !== _nextKeyFingerprint) {
    _nextKeyCache.clear();
    _nextKeyFingerprint = fingerprint;
  }
  let key = _nextKeyCache.get(purpose);
  if (key === undefined) {
    key = await deriveKey(activeKey, SEAL_SALT, purpose, "encrypt");
    _nextKeyCache.set(purpose, key);
  }
  return key;
}

async function handleProxySeal(request: Request, env: Env, sessionId: string): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", 405);
  }

  // Session + rate limiting (done by caller, sessionId passed in)
  // Extract Turnstile token and verify
  const turnstileToken = extractTurnstileToken(request);
  if (!turnstileToken) {
    log("warn", "seal_turnstile_missing", {}, request);
    return errorResponse("turnstile_failed", 403);
  }
  if (turnstileToken.length > 2048) {
    log("warn", "seal_turnstile_token_too_long", { token_length: turnstileToken.length }, request);
    return errorResponse("turnstile_failed", 403);
  }

  const ip = request.headers.get("CF-Connecting-IP");
  const turnstileResult = await verifyTurnstile(turnstileToken, ip, env, "seal");
  if (!turnstileResult.success) {
    log("warn", "seal_turnstile_failed", { error_codes: turnstileResult.errorCodes }, request);
    return errorResponse("turnstile_failed", 403);
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return errorResponse(parsedBody.code, parsedBody.status);
  const body = parsedBody.value;

  if (typeof body !== "object" || body === null) {
    return errorResponse("invalid_request", 400);
  }

  const token = (body as Record<string, unknown>)["token"];
  const purpose = (body as Record<string, unknown>)["purpose"];

  if (typeof token !== "string") {
    return errorResponse("invalid_request", 400);
  }
  // Purpose field required for token audience binding
  if (typeof purpose !== "string" || purpose.length === 0) {
    return errorResponse("invalid_request", 400);
  }
  if (!VALID_PURPOSES.has(purpose)) {
    return errorResponse("invalid_request", 400);
  }
  // Purpose-keyed size cap: the credential-export bundle carries a GitHub token
  // plus Jira credentials envelope-encrypted client-side, so it needs headroom
  // (4096) for future growth; all other purposes stay at 2048. Checked AFTER the
  // purpose is validated so the raise is scoped to exactly one purpose.
  const maxTokenLength = purpose === CREDENTIAL_BUNDLE_PURPOSE ? 4096 : 2048;
  if (token.length > maxTokenLength) {
    return errorResponse("invalid_request", 400);
  }

  let sealed: string;
  try {
    // Use SEAL_KEY_NEXT if set (matches token exchange/refresh behavior), falling back to SEAL_KEY.
    const key = await getEncryptKey(env, "aes-gcm-key:" + purpose);
    // The credential-export bundle is wrapped with a server-clock timestamp +
    // content-fingerprint nonce (for expiry + single-use); all other purposes
    // use the plain sealToken path unchanged.
    sealed = purpose === CREDENTIAL_BUNDLE_PURPOSE
      ? await sealWithExpiry(token, key)
      : await sealToken(token, key);
  } catch (err) {
    // Log error server-side — do not expose crypto error details in response
    log("error", "seal_failed", {
      error: err instanceof Error ? err.message : "unknown",
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-seal" } });
    return errorResponse("seal_failed", 500);
  }

  log("info", "token_sealed", {
    sessionId,
    purpose,
    token_length: token.length,
  }, request);

  return new Response(JSON.stringify({ sealed }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ...SECURITY_HEADERS,
    },
  });
}

// ── Credential-bundle unseal endpoint ──────────────────────────────────────
// Pre-auth-reachable decryption oracle BY CONSTRUCTION. It only ever returns
// the still-code-encrypted inner ciphertext (payload), NEVER plaintext — the
// one-time code is verified client-side after unseal. Turnstile + tighter rate
// limiting are abuse-cost multipliers, not the security boundary. Rejections use
// a uniform generic errorResponse("invalid", 401) for every reason EXCEPT expiry
// (errorResponse("expired", 401)), which leaks nothing attacker-exploitable.
// Outer sealed length cap (6144) is intentionally larger than the seal endpoint's
// 4096 inner cap: the outer blob is the inner ciphertext (≤4096) plus the
// {createdAt,nonce} wrapper plus sealToken overhead and base64url expansion.
const UNSEAL_SEALED_MAX_LENGTH = 6144;

async function handleProxyUnseal(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", 405);
  }

  // Missing/misconfigured KV binding is a deploy error — surface it as a 503 up
  // front (mirroring the rate_limiter_binding_missing pattern) rather than every
  // import silently failing with the user-facing "check the code and file match."
  // A binding that EXISTS but throws is handled below (fail closed → invalid).
  const nonceKv = env.CREDENTIAL_NONCE_KV;
  if (!nonceKv || typeof nonceKv.get !== "function") {
    log("error", "unseal_nonce_kv_binding_missing", {}, request);
    return errorResponse("internal_error", 503);
  }

  const ip = getClientIp(request);
  if (!ip) {
    return errorResponse("invalid_request", 400);
  }

  // IP rate limit BEFORE Turnstile (cheapest check first) — an over-limit
  // attacker is rejected without forcing a Turnstile round-trip per request.
  if (!unsealRateLimiter.check(ip)) {
    log("warn", "unseal_rate_limited", {}, request);
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "60", ...SECURITY_HEADERS },
    });
  }

  const turnstileToken = extractTurnstileToken(request);
  if (!turnstileToken) {
    log("warn", "unseal_turnstile_missing", {}, request);
    return errorResponse("turnstile_failed", 403);
  }
  if (turnstileToken.length > 2048) {
    log("warn", "unseal_turnstile_token_too_long", { token_length: turnstileToken.length }, request);
    return errorResponse("turnstile_failed", 403);
  }
  const turnstileResult = await verifyTurnstile(turnstileToken, ip, env, "unseal");
  if (!turnstileResult.success) {
    log("warn", "unseal_turnstile_failed", { error_codes: turnstileResult.errorCodes }, request);
    return errorResponse("turnstile_failed", 403);
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return errorResponse(parsedBody.code, parsedBody.status);
  const body = parsedBody.value;
  if (typeof body !== "object" || body === null) {
    return errorResponse("invalid_request", 400);
  }

  const sealed = (body as Record<string, unknown>)["sealed"];
  const purpose = (body as Record<string, unknown>)["purpose"];

  if (typeof sealed !== "string" || sealed.length === 0) {
    return errorResponse("invalid_request", 400);
  }
  // Length guard BEFORE any decode/crypto work (cheapest-check-first).
  if (sealed.length > UNSEAL_SEALED_MAX_LENGTH) {
    log("warn", "unseal_sealed_too_long", { sealed_length: sealed.length }, request);
    return errorResponse("invalid_request", 400);
  }
  // Single-value allowlist — a standalone equality check, NOT an iteration over
  // VALID_PURPOSES; any other value is treated identically to a corrupted blob
  // (generic invalid), so Jira's sealed-token purposes gain no path here.
  if (purpose !== CREDENTIAL_BUNDLE_PURPOSE) {
    return errorResponse("invalid", 401);
  }

  const result = await unsealWithExpiry(
    sealed,
    env.SEAL_KEY,
    env.SEAL_KEY_NEXT,
    SEAL_SALT,
    "aes-gcm-key:credential-export-bundle",
    CREDENTIAL_BUNDLE_EXPIRY_MS
  );
  if (!result.ok) {
    return errorResponse(result.reason === "expired" ? "expired" : "invalid", 401);
  }

  // Check-and-consume the content-fingerprint nonce. FAIL CLOSED on any KV error
  // — never return the payload if the nonce could not be checked-and-recorded,
  // otherwise a KV outage would silently disable the single-use protection. This
  // also blunts the unseal-then-reseal renewal loophole: resealing the same
  // payload reproduces the identical nonce (deterministic), so a resealed copy is
  // rejected as already-consumed even though its own createdAt is fresh. This is
  // best-effort and bounded by the nonce's TTL below: once the nonce expires from
  // KV a resealed copy becomes unsealable again. That is harmless — a code-less
  // unseal only ever yields the inert, still-code-encrypted ciphertext, so
  // single-use here is an availability guarantee, not a confidentiality one.
  try {
    const consumed = await nonceKv.get(result.nonce);
    if (consumed !== null) {
      log("info", "unseal_nonce_already_consumed", {}, request);
      return errorResponse("invalid", 401);
    }
    // KV rejects sub-60s TTLs, so floor at 60 — a bundle unsealed in the last 60s
    // of its life (or with small clock skew) would otherwise throw. The nonce
    // record need not outlive the bundle (an expired bundle is rejected anyway).
    const expirationTtl = Math.max(
      60,
      Math.ceil((result.createdAt + CREDENTIAL_BUNDLE_EXPIRY_MS - Date.now()) / 1000)
    );
    await nonceKv.put(result.nonce, "1", { expirationTtl });
  } catch (err) {
    log("error", "unseal_nonce_kv_failed", {
      error: err instanceof Error ? err.message : "unknown",
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-unseal-nonce" } });
    return errorResponse("invalid", 401);
  }

  log("info", "credential_bundle_unsealed", {}, request);

  // Return ONLY the still-code-encrypted inner ciphertext — never plaintext.
  return new Response(JSON.stringify({ payload: result.payload }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ...SECURITY_HEADERS,
    },
  });
}

// ── Sentry tunnel ─────────────────────────────────────────────────────────
// Proxies Sentry event envelopes through our own domain so the browser
// treats them as same-origin (no CSP change, no ad-blocker interference).
// The envelope DSN is validated against env.SENTRY_DSN to prevent open proxy abuse.
const SENTRY_ENVELOPE_MAX_BYTES = 256 * 1024; // 256 KB — Sentry rejects >200KB compressed

interface ParsedDsn { host: string; projectId: string; publicKey: string }

// Module-level cache is safe here: value derived entirely from env.SENTRY_DSN
// (a deployment constant, never user input). Shared across requests in the same
// Worker isolate, which is intentional for performance. Do NOT follow this pattern
// for request-scoped or user-controlled data.
let _dsnCache: { dsn: string; parsed: ParsedDsn | null } | undefined;

/** Parse host, project ID, and public key from a Sentry DSN URL. Returns null if invalid. */
function parseSentryDsn(dsn: string): ParsedDsn | null {
  if (!dsn) return null;
  try {
    const url = new URL(dsn);
    const projectId = url.pathname.split("/").findLast(Boolean) ?? "";
    if (!url.hostname || !projectId || !url.username) return null;
    return { host: url.hostname, projectId, publicKey: url.username };
  } catch {
    return null;
  }
}

/** Get cached parsed DSN, re-parsing only when the DSN string changes. */
function getOrCacheDsn(env: Env): ParsedDsn | null {
  const dsn = env.SENTRY_DSN ?? "";
  if (!_dsnCache || _dsnCache.dsn !== dsn) {
    _dsnCache = { dsn, parsed: parseSentryDsn(dsn) };
  }
  return _dsnCache.parsed;
}

async function handleSentryTunnel(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: SECURITY_HEADERS });
  }

  const ip = getClientIp(request);
  if (!ip) {
    return new Response(null, { status: 400, headers: SECURITY_HEADERS });
  }
  // Origin first: another site must not be able to spend a visitor's report budget.
  const originResult = validateOrigin(request, env.ALLOWED_ORIGIN);
  if (!originResult.ok) {
    log("warn", "sentry_tunnel_origin_rejected", { origin: request.headers.get("Origin") }, request);
    return new Response(null, { status: 403, headers: SECURITY_HEADERS });
  }
  if (!sentryRateLimiter.check(ip)) {
    log("warn", "sentry_tunnel_rate_limited", {}, request);
    return new Response(null, { status: 429, headers: { "Retry-After": "60", ...SECURITY_HEADERS } });
  }

  const allowedDsn = getOrCacheDsn(env);
  if (!allowedDsn) {
    log("warn", "sentry_tunnel_not_configured", {}, request);
    return new Response(null, { status: 404, headers: SECURITY_HEADERS });
  }

  const bodyResult = await readBodyText(request, SENTRY_ENVELOPE_MAX_BYTES);
  if (!bodyResult.ok) {
    const event = bodyResult.code === "payload_too_large" ? "sentry_tunnel_payload_too_large" : "sentry_tunnel_body_read_failed";
    log("warn", event, {}, request);
    return new Response(null, { status: bodyResult.status, headers: SECURITY_HEADERS });
  }
  const body = bodyResult.value;

  // Sentry envelope format: first line is JSON header with dsn field
  const firstNewline = body.indexOf("\n");
  if (firstNewline === -1) {
    log("warn", "sentry_tunnel_invalid_envelope", {}, request);
    return new Response(null, { status: 400, headers: SECURITY_HEADERS });
  }

  let envelopeHeader: { dsn?: unknown };
  try {
    const parsedHeader = JSON.parse(body.substring(0, firstNewline)) as unknown;
    if (typeof parsedHeader !== "object" || parsedHeader === null) throw new Error("not an object");
    envelopeHeader = parsedHeader;
  } catch {
    log("warn", "sentry_tunnel_header_parse_failed", {}, request);
    return new Response(null, { status: 400, headers: SECURITY_HEADERS });
  }

  if (typeof envelopeHeader.dsn !== "string") {
    // client_report envelopes may omit dsn — drop silently
    log("info", "sentry_tunnel_no_dsn", {}, request);
    return new Response(null, { status: 200, headers: SECURITY_HEADERS });
  }

  // Validate envelope DSN matches our project — prevents open proxy abuse
  const envelopeDsn = parseSentryDsn(envelopeHeader.dsn);
  if (!envelopeDsn) {
    log("warn", "sentry_tunnel_invalid_dsn", {}, request);
    return new Response(null, { status: 400, headers: SECURITY_HEADERS });
  }

  if (envelopeDsn.host !== allowedDsn.host || envelopeDsn.projectId !== allowedDsn.projectId) {
    log("warn", "sentry_tunnel_dsn_mismatch", {
      dsn_host: envelopeDsn.host,
      dsn_project: envelopeDsn.projectId,
    }, request);
    return new Response(null, { status: 403, headers: SECURITY_HEADERS });
  }

  // Forward to Sentry ingest endpoint
  const sentryUrl = `https://${allowedDsn.host}/api/${allowedDsn.projectId}/envelope/`;
  try {
    const sentryHeaders: Record<string, string> = {
      "Content-Type": "application/x-sentry-envelope",
    };
    if (env.SENTRY_SECURITY_TOKEN) {
      sentryHeaders["X-Sentry-Token"] = env.SENTRY_SECURITY_TOKEN;
    }
    const sentryResp = await fetch(sentryUrl, {
      method: "POST",
      headers: sentryHeaders,
      body,
      redirect: "manual",
    });

    log("info", "sentry_tunnel_forwarded", {
      sentry_status: sentryResp.status,
    }, request);

    return new Response(null, {
      status: sentryResp.status,
      headers: SECURITY_HEADERS,
    });
  } catch (err) {
    log("error", "sentry_tunnel_fetch_failed", {
      error: err instanceof Error ? err.message : "unknown",
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-sentry-tunnel" } });
    return new Response(null, { status: 502, headers: SECURITY_HEADERS });
  }
}

// ── CSP report tunnel ────────────────────────────────────────────────────
// Receives browser CSP violation reports, scrubs OAuth params from URLs,
// then forwards to Sentry's security ingest endpoint.
const CSP_REPORT_MAX_BYTES = 64 * 1024;
const CSP_OAUTH_PARAMS_RE = /([?&])(code|state|access_token|client_secret)=[^&\s]*/gi;
const CSP_TOKEN_PREFIX_RE = /\b(ghu_|ghp_|gho_|github_pat_)[A-Za-z0-9_]+/g;

function scrubReportUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  return url
    .replace(CSP_OAUTH_PARAMS_RE, "$1$2=[REDACTED]")
    .replace(CSP_TOKEN_PREFIX_RE, "$1[REDACTED]");
}

const CSP_FIELD_MAX_LENGTH = 2048;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

function sanitizeCspField(value: unknown): unknown {
  if (typeof value !== "string") return value;
  // Strip control characters and cap length to prevent log/SIEM injection via Sentry
  return value.replace(CONTROL_CHARS_RE, "").slice(0, CSP_FIELD_MAX_LENGTH);
}

function scrubCspReportBody(body: Record<string, unknown>): Record<string, unknown> {
  const scrubbed = { ...body };
  // Scrub OAuth params and token prefixes from URL fields FIRST (before truncation)
  const urlKeys = [
    "document-uri", "blocked-uri", "source-file", "referrer",
    "documentURL", "blockedURL", "sourceFile",
  ];
  for (const key of urlKeys) {
    if (typeof scrubbed[key] === "string") scrubbed[key] = scrubReportUrl(scrubbed[key]);
  }
  // Then sanitize all string fields (control-char strip + length cap)
  for (const key of Object.keys(scrubbed)) {
    scrubbed[key] = sanitizeCspField(scrubbed[key]);
  }
  return scrubbed;
}

async function handleCspReport(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: SECURITY_HEADERS });
  }

  const ip = getClientIp(request);
  if (!ip) {
    return new Response(null, { status: 400, headers: SECURITY_HEADERS });
  }
  // Same-origin CSP reports (report-uri /api/csp-report) always include Origin.
  // Reject missing Origin — only non-browser clients (curl, scripts) omit it.
  // Checked before the rate limit so another site cannot spend a visitor's report budget.
  const origin = request.headers.get("Origin");
  if (origin !== env.ALLOWED_ORIGIN) {
    log("warn", "csp_report_origin_rejected", { origin }, request);
    return new Response(null, { status: 403, headers: SECURITY_HEADERS });
  }
  if (!cspRateLimiter.check(ip)) {
    log("warn", "csp_report_rate_limited", {}, request);
    return new Response(null, { status: 429, headers: { "Retry-After": "60", ...SECURITY_HEADERS } });
  }

  const allowedDsn = getOrCacheDsn(env);
  if (!allowedDsn) {
    return new Response(null, { status: 404, headers: SECURITY_HEADERS });
  }

  const bodyResult = await readBodyText(request, CSP_REPORT_MAX_BYTES);
  if (!bodyResult.ok) {
    if (bodyResult.code === "payload_too_large") log("warn", "csp_report_too_large", {}, request);
    return new Response(null, { status: bodyResult.status, headers: SECURITY_HEADERS });
  }
  const bodyText = bodyResult.value;

  const contentType = request.headers.get("Content-Type") ?? "";
  let scrubbedPayloads: Array<Record<string, unknown>> = [];

  try {
    if (contentType.includes("application/reports+json")) {
      // report-to format: array of report objects
      const reports = JSON.parse(bodyText) as Array<{ type?: string; body?: Record<string, unknown> }>;
      for (const report of reports) {
        if (report.type === "csp-violation" && report.body) {
          scrubbedPayloads.push({ "csp-report": scrubCspReportBody(report.body) });
        }
      }
    } else {
      // Legacy report-uri format: { "csp-report": { ... } }
      const parsed = JSON.parse(bodyText) as { "csp-report"?: Record<string, unknown> };
      if (parsed["csp-report"]) {
        scrubbedPayloads.push({ "csp-report": scrubCspReportBody(parsed["csp-report"]) });
      }
    }
  } catch {
    log("warn", "csp_report_parse_failed", {}, request);
    return new Response(null, { status: 400, headers: SECURITY_HEADERS });
  }

  if (scrubbedPayloads.length === 0) {
    return new Response(null, { status: 204, headers: SECURITY_HEADERS });
  }

  // Cap fan-out to prevent amplification from crafted report-to batches
  if (scrubbedPayloads.length > 20) {
    scrubbedPayloads = scrubbedPayloads.slice(0, 20);
  }

  // Sentry security endpoint expects individual csp-report JSON objects
  const sentryUrl = `https://${allowedDsn.host}/api/${allowedDsn.projectId}/security/?sentry_key=${allowedDsn.publicKey}`;

  const results = await Promise.all(
    scrubbedPayloads.map((payload) =>
      fetch(sentryUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/csp-report",
          ...(env.SENTRY_SECURITY_TOKEN ? { "X-Sentry-Token": env.SENTRY_SECURITY_TOKEN } : {}),
        },
        body: JSON.stringify(payload),
        redirect: "manual",
      }).catch(() => null)
    )
  );

  log("info", "csp_report_forwarded", {
    count: scrubbedPayloads.length,
    sentry_ok: results.some((r) => r?.ok),
  }, request);

  return new Response(null, { status: 204, headers: SECURITY_HEADERS });
}

// GitHub OAuth code format validation: alphanumeric, hyphens, underscores, 1-40 chars.
// GitHub's code format is undocumented and has changed historically — validate
// loosely here; GitHub's server validates the actual code.
const VALID_CODE_RE = /^[a-zA-Z0-9_-]{1,40}$/;
// PKCE code_verifier format (RFC 7636 section 4.1).
const VALID_CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

async function handleTokenExchange(
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== "POST") {
    log("warn", "token_exchange_wrong_method", { method: request.method }, request);
    return errorResponse("method_not_allowed", 405, cors);
  }

  const ip = getClientIp(request);
  if (!ip) {
    return errorResponse("invalid_request", 400, cors);
  }
  if (!tokenRateLimiter.check(ip)) {
    log("warn", "token_exchange_rate_limited", {}, request);
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": "60",
        ...cors,
        ...SECURITY_HEADERS,
      },
    });
  }

  // Durable rate limiting — enforces global cross-isolate limit via CF binding.
  // Keyed by "token:{ip}" to avoid collision with session-keyed proxy limits.
  // Missing binding = deployment bug → fail closed. Transient error → fail open.
  if (typeof env.PROXY_RATE_LIMITER?.limit === "function") {
    try {
      const { success } = await env.PROXY_RATE_LIMITER.limit({ key: `token:${ip}` });
      if (!success) {
        log("warn", "token_exchange_rate_limited_durable", {}, request);
        return new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "60",
            ...cors,
            ...SECURITY_HEADERS,
          },
        });
      }
    } catch (err) {
      log("error", "token_rate_limiter_failed", {
        error: err instanceof Error ? err.message : "unknown",
      }, request);
    }
  } else {
    log("error", "rate_limiter_binding_missing", {}, request);
    return errorResponse("internal_error", 503, cors);
  }

  log("info", "token_exchange_started", {}, request);

  const contentType = request.headers.get("Content-Type") ?? "";
  if (!contentType.includes("application/json")) {
    log("warn", "token_exchange_bad_content_type", { content_type: contentType }, request);
    return errorResponse("invalid_request", 400, cors);
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    log("warn", "token_exchange_body_rejected", { code: parsedBody.code }, request);
    return errorResponse(parsedBody.code, parsedBody.status, cors);
  }
  const body = parsedBody.value;

  if (
    typeof body !== "object" ||
    body === null ||
    typeof (body as Record<string, unknown>)["code"] !== "string"
  ) {
    log("warn", "token_exchange_missing_code", {
      has_code: body !== null && typeof body === "object" && "code" in body,
      code_type: body !== null && typeof body === "object" && "code" in body
        ? typeof (body as Record<string, unknown>)["code"]
        : "n/a",
    }, request);
    return errorResponse("invalid_request", 400, cors);
  }

  const code = (body as Record<string, unknown>)["code"] as string;

  // Strict code format validation before touching GitHub
  if (!VALID_CODE_RE.test(code)) {
    log("warn", "token_exchange_invalid_code_format", {
      code_length: code.length,
      code_has_spaces: code.includes(" "),
      code_has_newlines: code.includes("\n"),
    }, request);
    return errorResponse("invalid_request", 400, cors);
  }

  // Optional: a sign-in started by an older build has no verifier. GitHub itself rejects a missing
  // or wrong verifier whenever the authorization request carried a challenge.
  const codeVerifier = (body as Record<string, unknown>)["code_verifier"];
  if (
    codeVerifier !== undefined &&
    (typeof codeVerifier !== "string" || !VALID_CODE_VERIFIER_RE.test(codeVerifier))
  ) {
    log("warn", "token_exchange_invalid_code_verifier", {}, request);
    return errorResponse("invalid_request", 400, cors);
  }

  log("info", "github_oauth_request_sent", {}, request);

  let githubData: Record<string, unknown>;
  let githubStatus: number;
  try {
    const githubResp = await fetch(
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          code_verifier: codeVerifier,
        }),
        redirect: "manual",
      }
    );
    githubStatus = githubResp.status;
    githubData = (await githubResp.json()) as Record<string, unknown>;
  } catch (err) {
    log("error", "github_oauth_fetch_failed", {
      error: err instanceof Error ? err.message : "unknown",
      error_name: err instanceof Error ? err.name : "unknown",
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-token-exchange" } });
    return errorResponse("token_exchange_failed", 400, cors);
  }

  // GitHub returns 200 even on error — check for error field
  if (
    typeof githubData["error"] === "string" ||
    typeof githubData["access_token"] !== "string"
  ) {
    log("error", "github_oauth_error_response", {
      github_status: githubStatus,
      github_error: githubData["error"],
      github_error_description: githubData["error_description"],
      github_error_uri: githubData["error_uri"],
      has_access_token: "access_token" in githubData,
    }, request);
    return errorResponse("token_exchange_failed", 400, cors);
  }

  log("info", "token_exchange_succeeded", {
    github_status: githubStatus,
    scope: githubData["scope"],
    token_type: githubData["token_type"],
  }, request);

  // Return only allowed fields — never forward full GitHub response.
  const allowed = {
    access_token: githubData["access_token"],
    token_type: githubData["token_type"] ?? "bearer",
    scope: githubData["scope"] ?? "",
  };

  return new Response(JSON.stringify(allowed), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ...cors,
      ...SECURITY_HEADERS,
    },
  });
}

// ── UUID v4 validation for cloudId (SSRF/path traversal prevention) ──────────
const CLOUD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Max proxy body size: 64 KB
const JIRA_PROXY_MAX_BYTES = 64 * 1024;

async function handleJiraTokenExchange(
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  if (!env.JIRA_CLIENT_ID || !env.JIRA_CLIENT_SECRET) {
    return errorResponse("not_found", 404, cors);
  }

  const validationResult = validateProxyRequest(request, env.ALLOWED_ORIGIN);
  if (!validationResult.ok) {
    return errorResponse(validationResult.code as ErrorCode, validationResult.status, cors);
  }

  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", 405, cors);
  }

  const ip = getClientIp(request);
  if (!ip) return errorResponse("invalid_request", 400, cors);
  if (!jiraTokenRateLimiter.check(ip)) {
    log("warn", "jira_token_exchange_rate_limited", {}, request);
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "60", ...cors, ...SECURITY_HEADERS },
    });
  }

  const turnstileToken = extractTurnstileToken(request);
  if (!turnstileToken || turnstileToken.length > 2048) {
    log("warn", "jira_token_turnstile_missing", {}, request);
    return errorResponse("turnstile_failed", 403, cors);
  }
  const turnstileResult = await verifyTurnstile(turnstileToken, ip, env, "jira-token");
  if (!turnstileResult.success) {
    log("warn", "jira_token_turnstile_failed", { error_codes: turnstileResult.errorCodes }, request);
    return errorResponse("turnstile_failed", 403, cors);
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return errorResponse(parsedBody.code, parsedBody.status, cors);
  const body = parsedBody.value;

  if (typeof body !== "object" || body === null) {
    return errorResponse("invalid_request", 400, cors);
  }

  const code = (body as Record<string, unknown>)["code"];
  if (typeof code !== "string" || code.length === 0 || code.length > 2048) {
    log("warn", "jira_token_exchange_missing_code", {}, request);
    return errorResponse("invalid_request", 400, cors);
  }

  // redirect_uri constructed server-side — never from client request
  const redirectUri = `${env.ALLOWED_ORIGIN}/jira/callback`;

  let atlassianData: Record<string, unknown>;
  let atlassianStatus: number;
  try {
    const atlassianResp = await fetch("https://auth.atlassian.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: env.JIRA_CLIENT_ID,
        client_secret: env.JIRA_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
      }),
      redirect: "manual",
    });
    atlassianStatus = atlassianResp.status;
    atlassianData = (await atlassianResp.json()) as Record<string, unknown>;
  } catch (err) {
    log("error", "jira_token_exchange_fetch_failed", {
      error: err instanceof Error ? err.message : "unknown",
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-jira-token-exchange" } });
    return errorResponse("jira_token_exchange_failed", 400, cors);
  }

  if (
    typeof atlassianData["access_token"] !== "string" ||
    typeof atlassianData["refresh_token"] !== "string"
  ) {
    log("error", "jira_token_exchange_bad_response", {
      atlassian_status: atlassianStatus,
      has_access_token: "access_token" in atlassianData,
      has_refresh_token: "refresh_token" in atlassianData,
    }, request);
    return errorResponse("jira_token_exchange_failed", 400, cors);
  }

  const refreshToken = atlassianData["refresh_token"];
  const accessToken = atlassianData["access_token"];
  const expiresIn = atlassianData["expires_in"] ?? 3600;

  let sealedRefreshToken: string;
  try {
    const key = await getEncryptKey(env, "aes-gcm-key:jira-refresh-token");
    sealedRefreshToken = await sealToken(refreshToken, key);
  } catch (err) {
    log("error", "jira_token_seal_failed", {
      error: err instanceof Error ? err.message : "unknown",
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-jira-seal" } });
    return errorResponse("seal_failed", 500, cors);
  }

  log("info", "jira_token_exchange_succeeded", { atlassian_status: atlassianStatus }, request);

  return new Response(JSON.stringify({ access_token: accessToken, sealed_refresh_token: sealedRefreshToken, expires_in: expiresIn }), {
    status: 200,
    headers: { "Content-Type": "application/json", ...cors, ...SECURITY_HEADERS },
  });
}

async function handleJiraTokenRefresh(
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  if (!env.JIRA_CLIENT_ID || !env.JIRA_CLIENT_SECRET) {
    return errorResponse("not_found", 404, cors);
  }

  const validationResult = validateProxyRequest(request, env.ALLOWED_ORIGIN);
  if (!validationResult.ok) {
    return errorResponse(validationResult.code as ErrorCode, validationResult.status, cors);
  }

  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", 405, cors);
  }

  const ip = getClientIp(request);
  if (!ip) return errorResponse("invalid_request", 400, cors);
  if (!jiraRefreshRateLimiter.check(ip)) {
    log("warn", "jira_token_refresh_rate_limited", {}, request);
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "60", ...cors, ...SECURITY_HEADERS },
    });
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return errorResponse(parsedBody.code, parsedBody.status, cors);
  const body = parsedBody.value;

  if (typeof body !== "object" || body === null) {
    return errorResponse("invalid_request", 400, cors);
  }

  const sealedRefreshToken = (body as Record<string, unknown>)["sealed_refresh_token"];
  if (typeof sealedRefreshToken !== "string" || sealedRefreshToken.length === 0 || sealedRefreshToken.length > 8192) {
    return errorResponse("invalid_request", 400, cors);
  }

  const plainRefreshToken = await unsealTokenWithRotation(
    sealedRefreshToken,
    env.SEAL_KEY,
    env.SEAL_KEY_NEXT,
    SEAL_SALT,
    "aes-gcm-key:jira-refresh-token"
  );

  if (plainRefreshToken === null) {
    log("warn", "jira_token_refresh_unseal_failed", {}, request);
    return errorResponse("jira_refresh_failed", 401, cors);
  }

  let atlassianData: Record<string, unknown>;
  let atlassianStatus: number;
  try {
    const atlassianResp = await fetch("https://auth.atlassian.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: env.JIRA_CLIENT_ID,
        client_secret: env.JIRA_CLIENT_SECRET,
        refresh_token: plainRefreshToken,
      }),
      redirect: "manual",
    });
    atlassianStatus = atlassianResp.status;
    atlassianData = (await atlassianResp.json()) as Record<string, unknown>;
  } catch (err) {
    log("error", "jira_token_refresh_fetch_failed", {
      error: err instanceof Error ? err.message : "unknown",
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-jira-refresh" } });
    return errorResponse("jira_refresh_failed", 400, cors);
  }

  if (
    typeof atlassianData["access_token"] !== "string" ||
    typeof atlassianData["refresh_token"] !== "string"
  ) {
    log("error", "jira_token_refresh_bad_response", {
      atlassian_status: atlassianStatus,
    }, request);
    return errorResponse("jira_refresh_failed", 400, cors);
  }

  const newRefreshToken = atlassianData["refresh_token"];
  const newAccessToken = atlassianData["access_token"];
  const expiresIn = atlassianData["expires_in"] ?? 3600;

  let newSealedRefreshToken: string;
  try {
    // Always seal with active key (SEAL_KEY_NEXT if set) for natural key rotation
    const key = await getEncryptKey(env, "aes-gcm-key:jira-refresh-token");
    newSealedRefreshToken = await sealToken(newRefreshToken, key);
  } catch (err) {
    log("error", "jira_refresh_seal_failed", {
      error: err instanceof Error ? err.message : "unknown",
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-jira-refresh-seal" } });
    return errorResponse("seal_failed", 500, cors);
  }

  log("info", "jira_token_refresh_succeeded", { atlassian_status: atlassianStatus }, request);

  return new Response(JSON.stringify({ access_token: newAccessToken, sealed_refresh_token: newSealedRefreshToken, expires_in: expiresIn }), {
    status: 200,
    headers: { "Content-Type": "application/json", ...cors, ...SECURITY_HEADERS },
  });
}

const ATLASSIAN_HOST_RE = /^[a-z0-9-]+\.atlassian\.net$/i;

async function handleJiraTenantInfo(
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  log("info", "jira_tenant_info_entry", { cors_keys: Object.keys(cors).join(","), method: request.method }, request);

  const validationResult = validateProxyRequest(request, env.ALLOWED_ORIGIN);
  if (!validationResult.ok) {
    log("warn", "jira_tenant_info_validation_failed", { code: validationResult.code }, request);
    return errorResponse(validationResult.code as ErrorCode, validationResult.status, cors);
  }

  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", 405, cors);
  }

  const ip = getClientIp(request);
  if (!ip) return errorResponse("invalid_request", 400, cors);
  if (!jiraTenantInfoLimiter.check(ip)) {
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "60", ...cors, ...SECURITY_HEADERS },
    });
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return errorResponse(parsedBody.code, parsedBody.status, cors);
  const body = parsedBody.value;

  const siteUrl = (body as Record<string, unknown>)?.["siteUrl"];
  if (typeof siteUrl !== "string" || siteUrl.length === 0 || siteUrl.length > 200) {
    return errorResponse("invalid_request", 400, cors);
  }

  let parsed: URL;
  try {
    parsed = new URL(siteUrl);
  } catch {
    return errorResponse("invalid_request", 400, cors);
  }

  if (parsed.protocol !== "https:" || !ATLASSIAN_HOST_RE.test(parsed.hostname)) {
    log("warn", "jira_tenant_info_invalid_host", { hostname: parsed.hostname }, request);
    return errorResponse("invalid_request", 400, cors);
  }

  let resp: Response;
  try {
    resp = await fetch(`${parsed.origin}/_edge/tenant_info`, {
      method: "GET",
      headers: { "Accept": "application/json" },
      redirect: "manual",
    });
  } catch (err) {
    log("error", "jira_tenant_info_fetch_failed", {
      error: err instanceof Error ? err.message : "unknown",
    }, request);
    return new Response(JSON.stringify({ error: "jira_tenant_info_failed" }), {
      status: 502,
      headers: { "Content-Type": "application/json", ...cors, ...SECURITY_HEADERS },
    });
  }

  log("info", "jira_tenant_info_response", { status: resp.status }, request);

  if (!resp.ok || resp.status >= 300) {
    log("warn", "jira_tenant_info_upstream_error", { status: resp.status }, request);
    return new Response(JSON.stringify({ error: "jira_tenant_info_failed" }), {
      status: 502,
      headers: { "Content-Type": "application/json", ...cors, ...SECURITY_HEADERS },
    });
  }

  let data: unknown;
  try {
    data = await resp.json();
  } catch {
    return new Response(JSON.stringify({ error: "jira_tenant_info_failed" }), {
      status: 502,
      headers: { "Content-Type": "application/json", ...cors, ...SECURITY_HEADERS },
    });
  }

  const cloudId = (data as Record<string, unknown>)?.["cloudId"];
  if (typeof cloudId !== "string" || !CLOUD_ID_RE.test(cloudId)) {
    log("warn", "jira_tenant_info_invalid_cloud_id", {}, request);
    return new Response(JSON.stringify({ error: "jira_tenant_info_failed" }), {
      status: 502,
      headers: { "Content-Type": "application/json", ...cors, ...SECURITY_HEADERS },
    });
  }

  return new Response(JSON.stringify({ cloudId }), {
    status: 200,
    headers: { "Content-Type": "application/json", ...cors, ...SECURITY_HEADERS },
  });
}

async function handleJiraProxy(
  request: Request,
  env: Env,
  sessionId: string,
  setCookie: string | undefined
): Promise<Response> {
  // No JIRA_CLIENT_ID check: this proxy serves API-token mode, which authenticates
  // to Atlassian with basic auth (email + the unsealed API token) and never uses
  // the OAuth client id. Requiring it would wrongly block token-only deployments.
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", 405);
  }

  const bodyResult = await readBodyText(request, JIRA_PROXY_MAX_BYTES);
  if (!bodyResult.ok) {
    if (bodyResult.code === "payload_too_large") log("warn", "jira_proxy_body_too_large", {}, request);
    return buildProxyResponse(errorResponse(bodyResult.code, bodyResult.status), setCookie);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyResult.value);
  } catch {
    return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
  }

  if (typeof parsed !== "object" || parsed === null) {
    return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
  }

  // Destructure only non-secret fields for logging; never log email or sealed
  const { endpoint, cloudId, params } = parsed as Record<string, unknown>;
  const email = (parsed as Record<string, unknown>)["email"];
  const sealed = (parsed as Record<string, unknown>)["sealed"];

  if (typeof endpoint !== "string" || (endpoint !== "search" && endpoint !== "issue" && endpoint !== "fields")) {
    log("warn", "jira_proxy_invalid_endpoint", { endpoint }, request);
    return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
  }

  if (typeof cloudId !== "string" || !CLOUD_ID_RE.test(cloudId)) {
    log("warn", "jira_proxy_invalid_cloud_id", { sessionId }, request);
    return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
  }

  if (typeof email !== "string" || email.length === 0 || email.length > 254) {
    return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
  }

  if (typeof sealed !== "string" || sealed.length === 0) {
    return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
  }

  // maxResults cap for search endpoint
  if (endpoint === "search") {
    const maxResultsRaw = (params as Record<string, unknown> | null | undefined)?.["maxResults"];
    const maxResults = typeof maxResultsRaw === "number" ? maxResultsRaw : Number(maxResultsRaw);
    if (!Number.isFinite(maxResults) || maxResults > 100) {
      log("warn", "jira_proxy_max_results_exceeded", { endpoint, sessionId }, request);
      return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
    }
  }

  // issueIdsOrKeys cap and per-element validation for issue/bulkfetch endpoint
  if (endpoint === "issue") {
    const issueIdsOrKeys = (params as Record<string, unknown> | null | undefined)?.["issueIdsOrKeys"];
    if (Array.isArray(issueIdsOrKeys)) {
      if (issueIdsOrKeys.length > JIRA_BULK_FETCH_MAX_KEYS) {
        log("warn", "jira_proxy_issue_keys_exceeded", { count: issueIdsOrKeys.length, sessionId }, request);
        return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
      }
      if (!issueIdsOrKeys.every((k: unknown) => typeof k === "string" && k.length > 0 && k.length <= 50)) {
        log("warn", "jira_proxy_issue_keys_invalid", { sessionId }, request);
        return buildProxyResponse(errorResponse("invalid_request", 400), setCookie);
      }
    }
  }

  // Unseal API token — plaintext never logged or forwarded to client
  const apiToken = await unsealTokenWithRotation(
    sealed,
    env.SEAL_KEY,
    env.SEAL_KEY_NEXT,
    SEAL_SALT,
    "aes-gcm-key:jira-api-token"
  );

  if (apiToken === null) {
    log("warn", "jira_proxy_unseal_failed", { sessionId }, request);
    return buildProxyResponse(errorResponse("jira_proxy_error", 401), setCookie);
  }

  // Construct target URL server-side — cloudId validated above
  const endpointPath = endpoint === "search" ? "search/jql" : endpoint === "issue" ? "issue/bulkfetch" : "field";
  const baseUrl = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/${endpointPath}`;
  const auth = `Basic ${btoa(`${email}:${apiToken}`)}`;

  let jiraUrl: string;
  let jiraInit: RequestInit;

  if (endpoint === "search") {
    // GET with params as query string — only allowlisted keys forwarded
    const searchParams = new URLSearchParams();
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
        if (!ALLOWED_SEARCH_PARAMS.has(k) || v === undefined || v === null) continue;
        if (Array.isArray(v)) {
          searchParams.set(
            k,
            v.filter((item): item is string | number | boolean => typeof item === "string" || typeof item === "number" || typeof item === "boolean").join(","),
          );
        } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          searchParams.set(k, String(v));
        }
      }
    }
    jiraUrl = `${baseUrl}?${searchParams.toString()}`;
    jiraInit = {
      method: "GET",
      headers: { "Authorization": auth, "Accept": "application/json" },
      redirect: "manual",
    };
  } else if (endpoint === "issue") {
    // POST with params as JSON body — only allowlisted keys forwarded
    const filteredParams: Record<string, unknown> = {};
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
        if (ALLOWED_ISSUE_PARAMS.has(k)) filteredParams[k] = v;
      }
    }
    jiraUrl = baseUrl;
    jiraInit = {
      method: "POST",
      headers: {
        "Authorization": auth,
        "Accept": "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(filteredParams),
      redirect: "manual",
    };
  } else {
    // fields endpoint — no query params, simple GET
    jiraUrl = baseUrl;
    jiraInit = {
      method: "GET",
      headers: { "Authorization": auth, "Accept": "application/json" },
      redirect: "manual",
    };
  }

  log("info", "jira_proxy_request", { endpoint, cloudId, sessionId }, request);

  let jiraResp: Response;
  try {
    jiraResp = await fetch(jiraUrl, jiraInit);
  } catch (err) {
    log("error", "jira_proxy_fetch_failed", {
      error: err instanceof Error ? err.message : "unknown",
      endpoint,
    }, request);
    Sentry.captureException(err, { tags: { source: "worker-jira-proxy" } });
    return buildProxyResponse(errorResponse("jira_proxy_error", 502), setCookie);
  }

  if (!jiraResp.ok) {
    // Return generic error — never forward Jira error bodies (may contain PII or internals).
    // Normalize Jira 5xx to 502 (bad gateway) so clients don't interpret upstream errors
    // as worker errors. Preserve 4xx status codes (auth/permission failures).
    const outStatus = jiraResp.status >= 500 ? 502 : jiraResp.status;
    log("warn", "jira_proxy_jira_error", { jira_status: jiraResp.status, out_status: outStatus, endpoint, sessionId }, request);
    return buildProxyResponse(
      new Response(JSON.stringify({ error: "jira_proxy_error", status: jiraResp.status }), {
        status: outStatus,
        headers: { "Content-Type": "application/json", ...SECURITY_HEADERS },
      }),
      setCookie
    );
  }

  let responseData: unknown;
  try {
    responseData = await jiraResp.json();
  } catch {
    return buildProxyResponse(errorResponse("jira_proxy_error", 502), setCookie);
  }

  if (endpoint === "fields" && !Array.isArray(responseData)) {
    return buildProxyResponse(errorResponse("jira_proxy_error", 502), setCookie);
  }

  // Re-seal on access for key rotation — only when SEAL_KEY_NEXT is set
  let resealed: string | undefined;
  if (env.SEAL_KEY_NEXT) {
    try {
      const nextKey = await getEncryptKey(env, "aes-gcm-key:jira-api-token");
      resealed = await sealToken(apiToken, nextKey);
    } catch {
      // Non-fatal: skip re-seal if it fails
    }
  }

  const responseBody =
    resealed && typeof responseData === "object" && responseData !== null && !Array.isArray(responseData)
      ? { ...(responseData as Record<string, unknown>), resealed }
      : responseData;

  log("info", "jira_proxy_success", { endpoint, jira_status: jiraResp.status, sessionId }, request);

  return buildProxyResponse(
    new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { "Content-Type": "application/json", ...SECURITY_HEADERS },
    }),
    setCookie
  );
}

function buildProxyResponse(response: Response, setCookie: string | undefined): Response {
  if (!setCookie) return response;
  const headers = new Headers(response.headers);
  headers.set("Set-Cookie", setCookie);
  return new Response(response.body, { status: response.status, headers });
}

export default Sentry.withSentry(
  (env: Env) => getWorkerSentryOptions(env),
  {
    async fetch(request: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      const origin = request.headers.get("Origin");
      const cors = buildCorsHeaders(origin, env.ALLOWED_ORIGIN, "POST", "Content-Type, X-Requested-With, cf-turnstile-response");
      const corsMatched = Object.keys(cors).length > 0;

      // Log all API requests (skip static asset requests to reduce noise)
      if (url.pathname.startsWith("/api/")) {
        log("info", "api_request", {
          method: request.method,
          pathname: url.pathname,
          cors_matched: corsMatched,
        }, request);

        if (!corsMatched && origin !== null) {
          log("warn", "cors_origin_mismatch", {
            request_origin: origin,
            allowed_origin: env.ALLOWED_ORIGIN,
          }, request);
        }
      }

      // CORS preflight for OAuth token endpoints
      const CORS_PATHS = new Set([
        "/api/oauth/token",
        "/api/oauth/jira/token",
        "/api/oauth/jira/refresh",
        "/api/jira/tenant-info",
        "/api/jira/proxy",
      ]);
      if (request.method === "OPTIONS" && CORS_PATHS.has(url.pathname)) {
        log("info", "cors_preflight", { cors_matched: corsMatched, pathname: url.pathname }, request);
        return new Response(null, {
          status: 204,
          headers: { ...cors, "Access-Control-Max-Age": "86400", ...SECURITY_HEADERS },
        });
      }

      // Sentry tunnel — same-origin proxy, no CORS needed (browser sends as first-party)
      if (url.pathname === "/api/error-reporting") {
        return handleSentryTunnel(request, env);
      }

      // CSP report tunnel — scrubs OAuth params before forwarding to Sentry
      if (url.pathname === "/api/csp-report") {
        return handleCspReport(request, env);
      }

      if (url.pathname === "/api/oauth/token") {
        return handleTokenExchange(request, env, cors);
      }

      if (url.pathname === "/api/health" && request.method === "GET") {
        return new Response("OK", {
          headers: SECURITY_HEADERS,
        });
      }

      if (url.pathname === "/api/jira/tenant-info") {
        return handleJiraTenantInfo(request, env, cors);
      }

      // ── Proxy routes: validation, session, and rate limiting ─────────────────
      // Applies to /api/proxy/*, /api/jira/*
      // validateAndGuardProxyRoute handles OPTIONS preflight for proxy routes.
      // Proxy routes assume SPA fetch() callers — browser navigation GETs do not send Origin.
      if (isProxyPath(url.pathname)) {
        const guardResponse = validateAndGuardProxyRoute(request, env, url.pathname);
        if (guardResponse !== null) return guardResponse;

        // Step 2.5: IP pre-gate — rejects burst abuse before any crypto work (HKDF, HMAC)
        const proxyIp = getClientIp(request);
        if (!proxyIp) {
          return new Response(JSON.stringify({ error: "invalid_request" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...SECURITY_HEADERS },
          });
        }
        if (!proxyPreGateLimiter.check(proxyIp)) {
          log("warn", "proxy_ip_rate_limited", { pathname: url.pathname }, request);
          return new Response(JSON.stringify({ error: "rate_limited" }), {
            status: 429,
            headers: { "Content-Type": "application/json", "Retry-After": "60", ...SECURITY_HEADERS },
          });
        }

        // Step 2.6: Durable per-IP limit. A caller gets a fresh session by dropping its cookie, so the
        // session limit below only spreads load within a browser and cannot bound a client on its own.
        // Same failure policy as the session limit: missing binding → 503, transient error → allow.
        if (typeof env.PROXY_IP_RATE_LIMITER?.limit !== "function") {
          log("error", "ip_rate_limiter_binding_missing", {}, request);
          return errorResponse("internal_error", 503);
        }
        try {
          const { success } = await env.PROXY_IP_RATE_LIMITER.limit({ key: `proxy:${ipRateLimitKey(proxyIp)}` });
          if (!success) {
            log("warn", "proxy_ip_rate_limited_durable", { pathname: url.pathname }, request);
            return new Response(JSON.stringify({ error: "rate_limited" }), {
              status: 429,
              headers: { "Content-Type": "application/json", "Retry-After": "60", ...SECURITY_HEADERS },
            });
          }
        } catch (err) {
          log("error", "ip_rate_limiter_failed", {
            error: err instanceof Error ? err.message : "unknown",
          }, request);
          Sentry.captureException(err, { tags: { source: "worker-ip-rate-limiter" } });
        }

        // Step 3: Session middleware — ensureSession never throws
        const { sessionId, setCookie } = await ensureSession(request, env);

        // Step 4: Durable rate limiting using session ID as key.
        // Missing binding = deployment bug → fail closed (503).
        // Transient .limit() error on existing binding → fail open (IP pre-gate still protects).
        let rateLimited = false;
        if (typeof env.PROXY_RATE_LIMITER?.limit !== "function") {
          log("error", "rate_limiter_binding_missing", {}, request);
          const r503 = errorResponse("internal_error", 503);
          const h503 = new Headers(r503.headers);
          if (setCookie) h503.set("Set-Cookie", setCookie);
          return new Response(r503.body, { status: 503, headers: h503 });
        }
        try {
          const { success } = await env.PROXY_RATE_LIMITER.limit({ key: sessionId });
          rateLimited = !success;
        } catch (err) {
          log("error", "rate_limiter_failed", {
            error: err instanceof Error ? err.message : "unknown",
          }, request);
          Sentry.captureException(err, { tags: { source: "worker-rate-limiter" } });
        }
        if (rateLimited) {
          log("warn", "proxy_rate_limited", { pathname: url.pathname }, request);
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "Retry-After": "60",
            ...SECURITY_HEADERS,
          };
          if (setCookie) headers["Set-Cookie"] = setCookie;
          return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers });
        }

        // Step 5: Sealed-token endpoint
        if (url.pathname === "/api/proxy/seal") {
          const sealResponse = await handleProxySeal(request, env, sessionId);
          if (setCookie) {
            const headers = new Headers(sealResponse.headers);
            headers.set("Set-Cookie", setCookie);
            return new Response(sealResponse.body, {
              status: sealResponse.status,
              headers,
            });
          }
          return sealResponse;
        }

        // Credential-bundle unseal endpoint (pre-auth-reachable decryption oracle)
        if (url.pathname === "/api/proxy/unseal") {
          const unsealResponse = await handleProxyUnseal(request, env);
          if (setCookie) {
            const headers = new Headers(unsealResponse.headers);
            headers.set("Set-Cookie", setCookie);
            return new Response(unsealResponse.body, {
              status: unsealResponse.status,
              headers,
            });
          }
          return unsealResponse;
        }

        if (url.pathname === "/api/jira/proxy") {
          return handleJiraProxy(request, env, sessionId, setCookie);
        }

        // Other proxy routes not yet implemented — fall through to 404
      }

      if (url.pathname === "/api/oauth/jira/token") {
        return handleJiraTokenExchange(request, env, cors);
      }

      if (url.pathname === "/api/oauth/jira/refresh") {
        return handleJiraTokenRefresh(request, env, cors);
      }

      if (url.pathname.startsWith("/api/")) {
        log("warn", "api_not_found", {
          method: request.method,
          pathname: url.pathname,
        }, request);
        return errorResponse("not_found", 404, cors);
      }

      if (request.method === "GET" || request.method === "HEAD") {
        if (url.pathname === "/landing" || url.pathname === "/landing.html") {
          return new Response(null, {
            status: 301,
            headers: { Location: "/", ...SECURITY_HEADERS },
          });
        }
        if (url.pathname === "/") {
          return env.ASSETS.fetch(new Request(new URL("/landing", url), request));
        }
      }

      // Forward non-API requests to static assets
      const assetResponse = await env.ASSETS.fetch(request);
      const isStaleChunk =
        url.pathname.startsWith("/_app/") &&
        (assetResponse.status === 404 ||
          (assetResponse.status === 200 &&
            (assetResponse.headers.get("content-type") ?? "").startsWith("text/html")));
      if (isStaleChunk) {
        log("warn", "stale_asset_404", { pathname: url.pathname }, request);
        return new Response(request.method === "HEAD" ? null : "Not Found", {
          status: 404,
          headers: {
            ...SECURITY_HEADERS,
            "Cache-Control": "no-store",
            "Content-Type": "text/plain; charset=utf-8",
          },
        });
      }
      if (
        assetResponse.status === 404 &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        const spaResponse = await env.ASSETS.fetch(new Request(new URL("/", url), request));
        if (!OAUTH_CALLBACK_PATH_RE.test(url.pathname)) return spaResponse;
        // Asset requests start before the app can clear the query, so no Referer may carry it.
        const headers = new Headers(spaResponse.headers);
        headers.set("Referrer-Policy", "no-referrer");
        return new Response(spaResponse.body, { status: spaResponse.status, headers });
      }
      return assetResponse;
    },
  }
);
