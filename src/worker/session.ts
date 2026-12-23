// Session cookie infrastructure for proxy request binding.
//
// The __Host-session cookie is for rate-limiting binding ONLY,
// NOT authentication. It proves a browser initiated the request; it does
// not prove who the user is. API tokens are managed separately via sealed
// blobs in localStorage.
//
// Local dev note: The __Host- prefix requires HTTPS, except on http://localhost in
// Chrome and Firefox. Safari never stores the cookie from `pnpm dev`.
// See DEPLOY.md "## Local Development" for details.

import * as Sentry from "@sentry/cloudflare";
import {
  deriveKey,
  signSession,
  verifySession,
  toBase64Url,
  fromBase64Url,
} from "./crypto";

export interface SessionEnv {
  SESSION_KEY: string;
  SESSION_KEY_NEXT?: string;
}

export interface SessionPayload {
  sid: string; // random session ID (crypto.randomUUID())
  iat: number; // issued-at (epoch seconds)
  exp: number; // expiry (epoch seconds)
}

const SESSION_COOKIE_NAME = "__Host-session";
const SESSION_HMAC_SALT = "github-tracker-session-v1";
const SESSION_HMAC_INFO = "session-hmac";
const SESSION_MAX_AGE = 28800; // 8 hours in seconds

// Module-level cache for derived session HMAC keys, keyed by slot ("current" | "next").
// Invalidated on SESSION_KEY rotation via compound fingerprint comparison.
const _sessionKeyCache = new Map<string, CryptoKey>();
let _sessionKeyFingerprint = "";

async function getSessionHmacKey(
  env: SessionEnv,
  slot: "current" | "next"
): Promise<CryptoKey> {
  const raw = slot === "current" ? env.SESSION_KEY : env.SESSION_KEY_NEXT!;
  const fp = `${env.SESSION_KEY}:${env.SESSION_KEY_NEXT ?? ""}`;
  if (fp !== _sessionKeyFingerprint) {
    _sessionKeyCache.clear();
    _sessionKeyFingerprint = fp;
  }
  const cached = _sessionKeyCache.get(slot);
  if (cached !== undefined) return cached;
  const key = await deriveKey(raw, SESSION_HMAC_SALT, SESSION_HMAC_INFO, "sign");
  _sessionKeyCache.set(slot, key);
  return key;
}

/**
 * Issues a new signed session cookie.
 * Returns the Set-Cookie header value and the sessionId for rate-limiting.
 */
export async function issueSession(
  env: SessionEnv
): Promise<{ cookie: string; sessionId: string }> {
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    sid: crypto.randomUUID(),
    iat: now,
    exp: now + SESSION_MAX_AGE,
  };

  const json = JSON.stringify(payload);
  // Sign with NEXT key if rotation is in progress, otherwise current
  const signingSlot = env.SESSION_KEY_NEXT !== undefined ? "next" : "current";
  const hmacKey = await getSessionHmacKey(env, signingSlot);
  const signature = await signSession(json, hmacKey);

  // base64url(JSON(payload)).base64url(HMAC-SHA256(JSON(payload)))
  const encodedPayload = toBase64Url(new TextEncoder().encode(json));

  const cookieValue = `${encodedPayload}.${signature}`;
  const cookie = `${SESSION_COOKIE_NAME}=${cookieValue}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE}`;

  return { cookie, sessionId: payload.sid };
}

/**
 * Parses and verifies a session from the Cookie header string.
 * Returns null if missing, invalid, tampered, or expired. Never throws.
 */
export async function parseSession(
  cookieHeader: string | null,
  env: SessionEnv
): Promise<SessionPayload | null> {
  if (!cookieHeader) return null;

  try {
    // Extract the __Host-session cookie value from the Cookie header
    const cookies = cookieHeader.split(";").map((c) => c.trim());
    const entry = cookies.find((c) =>
      c.startsWith(`${SESSION_COOKIE_NAME}=`)
    );
    if (!entry) return null;

    const cookieValue = entry.slice(`${SESSION_COOKIE_NAME}=`.length);
    const dotIndex = cookieValue.lastIndexOf(".");
    if (dotIndex === -1) return null;

    const encodedPayload = cookieValue.slice(0, dotIndex);
    const signature = cookieValue.slice(dotIndex + 1);

    // Decode and parse the payload
    const json = new TextDecoder().decode(fromBase64Url(encodedPayload));
    const payload = JSON.parse(json) as SessionPayload;

    // Verify HMAC signature (rotation-aware, using cached derived keys).
    // During rotation, sessions may be signed with either key:
    //   - current (SESSION_KEY): pre-rotation sessions
    //   - next (SESSION_KEY_NEXT): sessions issued after rotation started
    const currentKey = await getSessionHmacKey(env, "current");
    let valid = await verifySession(json, signature, currentKey);
    if (!valid && env.SESSION_KEY_NEXT !== undefined) {
      const nextKey = await getSessionHmacKey(env, "next");
      valid = await verifySession(json, signature, nextKey);
    }
    if (!valid) return null;

    // Check expiry
    if (payload.exp <= Math.floor(Date.now() / 1000)) return null;

    return payload;
  } catch {
    return null;
  }
}

/**
 * Returns the existing session ID if valid, or issues a new session.
 * Never throws — all error paths return a value.
 * Callers must attach setCookie to their response if present.
 */
export async function ensureSession(
  request: Request,
  env: SessionEnv
): Promise<{ sessionId: string; setCookie?: string }> {
  const cookieHeader = request.headers.get("Cookie");
  const existing = await parseSession(cookieHeader, env);

  if (existing) {
    return { sessionId: existing.sid };
  }

  try {
    const { cookie, sessionId } = await issueSession(env);
    return { sessionId, setCookie: cookie };
  } catch (error) {
    console.error(JSON.stringify({
      worker: "github-tracker",
      event: "session_issue_failed",
      error: error instanceof Error ? error.message : "unknown",
    }));
    Sentry.captureException(error, { tags: { source: "worker-session-issue" } });
    return { sessionId: crypto.randomUUID() };
  }
}
