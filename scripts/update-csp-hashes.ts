// Updates public/_headers with exact SHA-256 hashes of inline executable <script> tags
// in the built index.html while enforcing the same strict validation as the Vite build plugin.
// Usage: pnpm csp:update (runs `pnpm build:nocsp && node scripts/update-csp-hashes.ts && pnpm build`).

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  collectExpectedCspHashes,
  readHtmlFiles,
  updateHeadersCspHashes,
} from "../vite-plugins/csp-hashes.ts";

const root = process.cwd();
const outDir = resolve(root, ".cloudflare/output/v1/workers/default/assets");
const headersPath = resolve(root, "public", "_headers");

const htmlFiles = readHtmlFiles(outDir);
const expectedHashes = collectExpectedCspHashes(htmlFiles);
const currentHeaders = readFileSync(headersPath, "utf8");
const updatedHeaders = updateHeadersCspHashes(currentHeaders, expectedHashes);

if (updatedHeaders === currentHeaders) {
  process.stdout.write(`CSP hashes already up to date (${expectedHashes.join(", ") || "none"})\n`);
} else {
  writeFileSync(headersPath, updatedHeaders, "utf8");
  process.stdout.write(`Updated public/_headers CSP hashes: ${expectedHashes.join(", ") || "none"}\n`);
}
