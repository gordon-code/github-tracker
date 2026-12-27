import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => {
  // The dev server only passes declared secrets to the Worker, while `cf deploy` fails when a
  // declared secret is not set. Optional secrets are therefore declared in development only;
  // a deploy keeps every secret already set on the Worker, declared or not. Worker tests build
  // their own Env, so test mode declares none and ignores a local .dev.vars.
  const requiredSecret = mode === "test" ? undefined : bindings.secret();
  const optionalSecret = mode === "development" ? bindings.secret() : undefined;

  return {
    worker: {
      name: "github-tracker",
      entrypoint: "src/worker/index.ts",
      compatibilityDate: "2026-03-01",
      compatibilityFlags: [
        "global_fetch_strictly_public",
        // Required by @sentry/cloudflare v11 (AsyncLocalStorage, diagnostics_channel, module).
        "nodejs_compat",
      ],
      workersDev: false,
      // DEPLOY: Change this to your custom domain.
      domains: ["gh.gordoncode.dev"],
      // The files themselves come from Vite's client build, which includes `public/`.
      assets: {
        notFoundHandling: "none",
        runWorkerFirst: ["/", "/landing", "/landing.html", "/api/*"],
      },
      env: {
        ASSETS: bindings.assets(),
        PROXY_RATE_LIMITER: bindings.rateLimit({
          namespace: "1001",
          simple: { limit: 10, period: 10 },
        }),
        // Limits each client IP on proxy routes (per Cloudflare location), whatever session it presents.
        // `namespace` must be unique among the rate limits in your Cloudflare account.
        PROXY_IP_RATE_LIMITER: bindings.rateLimit({
          namespace: "1002",
          simple: { limit: 60, period: 60 },
        }),
        // Single-use nonce store for /api/proxy/unseal — blocks unseal-then-reseal expiry
        // renewal of a credential-export bundle. Holds only opaque nonce values (never
        // plaintext, ciphertext, or tokens), TTL bounded by the bundle's own expiry window.
        // DEPLOY: Change this to your KV namespace ID.
        CREDENTIAL_NONCE_KV: bindings.kv({ id: "6eb3cac2fc7b416f870e7c28f39aa63f" }),

        ALLOWED_ORIGIN: requiredSecret,
        GITHUB_CLIENT_ID: requiredSecret,
        GITHUB_CLIENT_SECRET: requiredSecret,
        SESSION_KEY: requiredSecret,
        SEAL_KEY: requiredSecret,
        TURNSTILE_SECRET_KEY: requiredSecret,

        SESSION_KEY_NEXT: optionalSecret,
        SEAL_KEY_NEXT: optionalSecret,
        SENTRY_DSN: optionalSecret,
        SENTRY_SECURITY_TOKEN: optionalSecret,
        JIRA_CLIENT_ID: optionalSecret,
        JIRA_CLIENT_SECRET: optionalSecret,
      },
      observability: {
        enabled: true,
        headSamplingRate: 1,
        // OAuth callback URLs reach the Worker with the authorization code in the query string.
        redactQueryString: true,
        logs: {
          enabled: true,
          headSamplingRate: 1,
          persist: true,
          invocationLogs: true,
        },
      },
    },
  };
});
