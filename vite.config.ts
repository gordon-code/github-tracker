import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import tailwindcss from "@tailwindcss/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { visualizer } from "rollup-plugin-visualizer";
import { buildMeta } from "./vite-plugins/build-meta.ts";
import { cspHashes } from "./vite-plugins/csp-hashes.ts";

export default defineConfig({
  plugins: [
    ...buildMeta(),
    solid(),
    tailwindcss(),
    // The Worker declares its own `Env` interface, so no types are generated from the config.
    cloudflare({ types: { generate: false } }),
    cspHashes(),
    ...(process.env.BUNDLE_REPORT === "1"
      ? [
          {
            ...visualizer({
              template: "raw-data",
              filename: "dist-report/stats.json",
            }),
            applyToEnvironment: (env: { name: string }) => env.name === "client",
          },
        ]
      : []),
  ],
  environments: {
    client: {
      build: {
        assetsDir: "_app",
        rolldownOptions: {
          input: {
            index: "index.html",
            landing: "landing.html",
            privacy: "privacy.html",
          },
        },
      },
    },
  },
});
