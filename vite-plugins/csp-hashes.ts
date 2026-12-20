import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { Plugin } from "vite";

export interface HtmlFileEntry {
  relativePath: string;
  content: string;
}

export interface CspVerificationResult {
  expectedHashes: string[];
  actualHashes: string[];
}

const ALLOWED_DATA_BLOCK_TYPES = new Set(["application/ld+json"]);
const ALLOWED_EXECUTABLE_TYPES = new Set(["text/javascript", "module"]);
const ALLOWED_SCRIPT_TYPES_DESC =
  'Only omitted type, "text/javascript", "module", or data block "application/ld+json" are allowed.';
const FORBIDDEN_SCRIPT_SRC_TOKENS = new Set([
  "'unsafe-inline'",
  "'unsafe-eval'",
  "'unsafe-hashes'",
  "'strict-dynamic'",
]);
const FORBIDDEN_NONCE_TOKEN_RE = /^'nonce-.*'$/i;
const FOREIGN_CONTENT_ELEMENTS = new Set(["svg", "math"]);
const FOREIGN_INTEGRATION_POINTS = new Set([
  "foreignobject",
  "desc",
  "title",
  "mtext",
  "mi",
  "mo",
  "mn",
  "ms",
  "annotation-xml",
]);
const RAW_TEXT_AND_RCDATA_ELEMENTS = new Set([
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
]);
const CSP_HASH_TOKEN_RE = /^'sha(?:256|384|512)-.*'$/i;
const SCRIPT_SRC_DIRECTIVE_NAME = "script-src";
const SCRIPT_SRC_ELEM_DIRECTIVE_NAME = "script-src-elem";
const SCRIPT_SRC_ATTR_DIRECTIVE_NAME = "script-src-attr";
const CSP_HEADER_NAME = "content-security-policy";

function asciiLower(value: string): string {
  return value.replaceAll(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function isAsciiAlpha(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ">" || ch === "/" || /\s/.test(ch);
}

function skipWhitespace(html: string, start: number): number {
  let i = start;
  const len = html.length;
  while (i < len && /\s/.test(html[i])) i++;
  return i;
}

function readTagName(html: string, start: number): { tagName: string; endIndex: number } {
  const len = html.length;
  let endIndex = start + 1;
  while (endIndex < len && !isTagBoundary(html[endIndex])) endIndex++;
  return { tagName: asciiLower(html.slice(start, endIndex)), endIndex };
}

/**
 * Skips an HTML5 comment starting at `lt` (where `html.startsWith("<!--", lt)` is true).
 * Handles abruptly-closed comments (`<!-->` and `<!--->`), bang-closed comments (`--!>`),
 * and standard `-->`, returning the index immediately after the comment (or `html.length` if unclosed).
 */
function skipHtmlComment(html: string, lt: number): number {
  if (html.startsWith("<!-->", lt)) return lt + 5;
  if (html.startsWith("<!--->", lt)) return lt + 6;

  const len = html.length;
  let pos = lt + 4;
  while (pos < len) {
    const dashPos = html.indexOf("--", pos);
    if (dashPos === -1) return len;
    const next = html[dashPos + 2];
    if (next === ">") return dashPos + 3;
    if (next === "!" && html[dashPos + 3] === ">") return dashPos + 4;
    pos = dashPos + 1;
  }
  return len;
}

function readAttributeValue(
  html: string,
  start: number,
  name: string,
  tagName: string,
  filePath: string,
): { value: string; endIndex: number } {
  const len = html.length;
  let i = skipWhitespace(html, start);

  if (html[i] === '"' || html[i] === "'") {
    const quote = html[i];
    i++;
    const valueStart = i;
    while (i < len && html[i] !== quote) i++;
    if (i >= len) {
      throw new Error(
        `CSP check failed: unterminated quoted attribute "${name}" in <${tagName}> in ${filePath}`,
      );
    }
    return { value: html.slice(valueStart, i), endIndex: i + 1 };
  }

  const valueStart = i;
  while (i < len && !/[\s>]/.test(html[i])) i++;
  return { value: html.slice(valueStart, i), endIndex: i };
}

/**
 * Parses HTML opening tag attributes starting right after the tag name.
 * Keys are ASCII-lowercased; valueless attributes map to `null`.
 * Records any duplicate attribute names in `duplicateAttributes`.
 * Throws if the opening tag or a quoted attribute value is unclosed.
 */
function parseTagAttributes(
  html: string,
  start: number,
  filePath: string,
  tagName: string,
): {
  attributes: Map<string, string | null>;
  duplicateAttributes: Set<string>;
  endIndex: number;
  selfClosing: boolean;
} {
  const attributes = new Map<string, string | null>();
  const duplicateAttributes = new Set<string>();
  let i = start;
  const len = html.length;

  while (i < len) {
    i = skipWhitespace(html, i);
    if (i >= len) break;

    if (html[i] === ">") {
      return { attributes, duplicateAttributes, endIndex: i + 1, selfClosing: false };
    }
    if (html[i] === "/" && html[i + 1] === ">") {
      return { attributes, duplicateAttributes, endIndex: i + 2, selfClosing: true };
    }

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(html[i])) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const name = asciiLower(html.slice(nameStart, i));

    i = skipWhitespace(html, i);
    let value: string | null = null;
    if (html[i] === "=") {
      const parsed = readAttributeValue(html, i + 1, name, tagName, filePath);
      value = parsed.value;
      i = parsed.endIndex;
    }

    if (attributes.has(name)) {
      duplicateAttributes.add(name);
    } else {
      attributes.set(name, value);
    }
  }

  throw new Error(`CSP check failed: unclosed <${tagName}> opening tag in ${filePath}`);
}

/**
 * Finds the matching `</tagName ...>` closing tag starting at `start`.
 * Returns the inner body and the index immediately after `>`.
 * When `required` is true, throws if the closing tag or its `>` is missing;
 * otherwise advances to `html.length` (matching HTML5 raw-text/RCDATA EOF behavior).
 */
function findClosingTag(
  html: string,
  start: number,
  tagName: string,
  filePath: string,
  required: boolean,
): {
  body: string;
  endIndex: number;
} {
  let i = start;
  const len = html.length;
  const nameLen = tagName.length;

  while (i < len) {
    const idx = html.indexOf("<", i);
    if (idx === -1) break;

    if (
      html[idx + 1] === "/" &&
      asciiLower(html.slice(idx + 2, idx + 2 + nameLen)) === tagName &&
      isTagBoundary(html[idx + 2 + nameLen])
    ) {
      const closeGt = html.indexOf(">", idx + 2 + nameLen);
      if (closeGt === -1) {
        if (required) {
          throw new Error(`CSP check failed: unclosed </${tagName}> tag in ${filePath}`);
        }
        return { body: html.slice(start), endIndex: len };
      }
      return { body: html.slice(start, idx), endIndex: closeGt + 1 };
    }
    i = idx + 1;
  }

  if (required) {
    throw new Error(`CSP check failed: unclosed <${tagName}> tag in ${filePath}`);
  }
  return { body: html.slice(start), endIndex: len };
}

function isExecutableInlineScript(
  attributes: ReadonlyMap<string, string | null>,
  filePath: string,
): boolean {
  if (attributes.has("src")) return false;
  if (!attributes.has("type")) return true;

  const rawType = attributes.get("type");
  if (rawType === null || rawType === undefined) {
    throw new Error(
      `CSP check failed: <script> without src in ${filePath} has valueless type attribute. ${ALLOWED_SCRIPT_TYPES_DESC}`,
    );
  }

  const normalizedType = asciiLower(rawType.trim());
  if (ALLOWED_DATA_BLOCK_TYPES.has(normalizedType)) return false;

  if (!ALLOWED_EXECUTABLE_TYPES.has(normalizedType)) {
    throw new Error(
      `CSP check failed: <script> without src in ${filePath} has unsupported type="${rawType}". ${ALLOWED_SCRIPT_TYPES_DESC}`,
    );
  }
  return true;
}

function popForeignElement(foreignStack: string[], tagName: string): void {
  const isIntegrationPoint = FOREIGN_INTEGRATION_POINTS.has(tagName);
  for (let idx = foreignStack.length - 1; idx >= 0; idx--) {
    const entry = foreignStack[idx];
    if (entry === tagName) {
      foreignStack.length = idx;
      return;
    }
    if (!isIntegrationPoint && FOREIGN_INTEGRATION_POINTS.has(entry)) {
      return;
    }
    if (isIntegrationPoint && FOREIGN_CONTENT_ELEMENTS.has(entry)) {
      return;
    }
  }
}

/**
 * Extracts inline executable `<script>` bodies from an HTML document.
 *
 * Rules:
 * - HTML5 comments (`<!-- ... -->`, `<!-->`, `<!--->`, `--!>`) are skipped.
 * - Opening tag attributes are skipped respecting single- and double-quoted values so `<!--`
 *   or `<script>` inside attribute values cannot be misinterpreted.
 * - Raw-text/RCDATA elements (`style`, `textarea`, `title`, `xmp`, `iframe`, `noembed`,
 *   `noframes`) are skipped through their matching closing tag only outside HTML5 foreign content
 *   (`<svg>` / `<math>`), where `<title>` and `<style>` are parsed as markup rather than raw text.
 * - `<template>` and `<noscript>` contents continue to be scanned (fail-closed).
 * - `<script>` elements with a `src` attribute are external and ignored.
 * - `<script>` elements with duplicate `type` attributes throw (fail-closed).
 * - `<script>` elements without `src` and with `type="application/ld+json"` (case-insensitive,
 *   trimmed) are allowed data blocks and ignored.
 * - `<script>` elements without `src` and with an omitted `type`, `type="text/javascript"`, or
 *   `type="module"` are returned as inline executable script bodies.
 * - Any other `type` attribute on a `<script>` without `src` (including empty `type=""`,
 *   valueless `type`, `importmap`, `speculationrules`, `application/javascript`, etc.) throws.
 */
export function extractInlineScripts(html: string, filePath = "<html input>"): string[] {
  const scripts: string[] = [];
  const foreignStack: string[] = [];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;

    if (html.startsWith("<!--", lt)) {
      i = skipHtmlComment(html, lt);
      continue;
    }

    if (html[lt + 1] === "/" && isAsciiAlpha(html[lt + 2])) {
      const { tagName, endIndex } = readTagName(html, lt + 2);
      if (FOREIGN_CONTENT_ELEMENTS.has(tagName) || FOREIGN_INTEGRATION_POINTS.has(tagName)) {
        popForeignElement(foreignStack, tagName);
      }
      const closeGt = html.indexOf(">", endIndex);
      i = closeGt === -1 ? len : closeGt + 1;
      continue;
    }

    if (!isAsciiAlpha(html[lt + 1])) {
      i = lt + 1;
      continue;
    }

    const { tagName, endIndex: nameEnd } = readTagName(html, lt + 1);
    const {
      attributes,
      duplicateAttributes,
      endIndex: afterOpenTag,
      selfClosing,
    } = parseTagAttributes(html, nameEnd, filePath, tagName);

    if (tagName === "script") {
      if (duplicateAttributes.has("type")) {
        throw new Error(
          `CSP check failed: <script> in ${filePath} has duplicate type attributes.`,
        );
      }
      const { body, endIndex } = findClosingTag(html, afterOpenTag, "script", filePath, true);
      i = endIndex;
      if (isExecutableInlineScript(attributes, filePath)) {
        scripts.push(body);
      }
      continue;
    }

    const inForeignContent =
      foreignStack.length > 0 && FOREIGN_CONTENT_ELEMENTS.has(foreignStack[foreignStack.length - 1]);

    if (
      FOREIGN_CONTENT_ELEMENTS.has(tagName) ||
      (inForeignContent && FOREIGN_INTEGRATION_POINTS.has(tagName))
    ) {
      if (!selfClosing) {
        foreignStack.push(tagName);
      }
      i = afterOpenTag;
      continue;
    }

    if (!inForeignContent && RAW_TEXT_AND_RCDATA_ELEMENTS.has(tagName) && !selfClosing) {
      const { endIndex } = findClosingTag(html, afterOpenTag, tagName, filePath, false);
      i = endIndex;
      continue;
    }

    i = afterOpenTag;
  }

  return scripts;
}

/**
 * Computes a CSP source token (`'sha256-<base64>'`) over the normalized UTF-8 bytes of a script body
 * (normalizing `\r\n` and `\r` to `\n` per WHATWG HTML5 §13.2.3.5).
 */
export function computeScriptHash(scriptBody: string): string {
  const normalized = scriptBody.replaceAll(/\r\n?/g, "\n");
  const digest = createHash("sha256").update(normalized, "utf8").digest("base64");
  return `'sha256-${digest}'`;
}

/**
 * Recursively reads all `.html` files under `outDir`, returning entries sorted by POSIX relative path.
 */
export function readHtmlFiles(outDir: string): HtmlFileEntry[] {
  const entries: HtmlFileEntry[] = [];

  function walk(currentDir: string): void {
    const dirEntries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of dirEntries) {
      const fullPath = resolve(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".html")) {
        entries.push({
          relativePath: relative(outDir, fullPath).replaceAll("\\", "/"),
          content: readFileSync(fullPath, "utf8"),
        });
      }
    }
  }

  walk(outDir);
  entries.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));

  if (entries.length === 0) {
    throw new Error(`CSP check failed: no .html files found in ${outDir}`);
  }
  return entries;
}

interface GlobalCspHeaderMatch {
  eol: string;
  lines: string[];
  headerLineIndex: number;
  headerIndent: string;
  headerName: string;
  headerValue: string;
}

interface ScriptSrcDirectiveMatch {
  directives: string[];
  scriptSrcIndex: number;
  scriptSrcName: string;
  tokens: string[];
}

type ParsedCspScriptSrc = Omit<GlobalCspHeaderMatch, "headerValue"> & ScriptSrcDirectiveMatch;

function findGlobalCspHeader(headersContent: string): GlobalCspHeaderMatch {
  const eol = headersContent.includes("\r\n") ? "\r\n" : "\n";
  const lines = headersContent.split(/\r?\n/);

  let inGlobalRule = false;
  let headerLineIndex = -1;
  let headerIndent = "";
  let headerName = "";
  let headerValue = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    if (!/^\s/.test(line)) {
      inGlobalRule = trimmed === "/*";
      continue;
    }

    if (/^!\s*content-security-policy\b/i.test(trimmed)) {
      throw new Error(
        `CSP check failed: detaching Content-Security-Policy via "${trimmed}" is not allowed in public/_headers`,
      );
    }

    if (!inGlobalRule) continue;

    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) continue;
    const rawName = line.slice(0, colonIndex);
    if (asciiLower(rawName.trim()) !== CSP_HEADER_NAME) continue;

    if (headerLineIndex !== -1) {
      throw new Error("CSP check failed: multiple Content-Security-Policy headers found under /* in public/_headers");
    }
    headerLineIndex = i;
    headerIndent = rawName.slice(0, rawName.search(/\S/));
    headerName = rawName.trim();
    headerValue = line.slice(colonIndex + 1).trim();
  }

  if (headerLineIndex === -1) {
    throw new Error("CSP check failed: no Content-Security-Policy header found under /* in public/_headers");
  }

  return { eol, lines, headerLineIndex, headerIndent, headerName, headerValue };
}

function findScriptSrcDirective(headerValue: string): ScriptSrcDirectiveMatch {
  const directives = headerValue.split(";").map((d) => d.trim()).filter((d) => d.length > 0);
  let scriptSrcIndex = -1;
  let scriptSrcName = "";
  let tokens: string[] = [];

  for (let i = 0; i < directives.length; i++) {
    const parts = directives[i].split(/\s+/).filter((p) => p.length > 0);
    if (parts.length === 0) continue;
    const directiveName = asciiLower(parts[0]);
    if (directiveName === SCRIPT_SRC_ELEM_DIRECTIVE_NAME) {
      throw new Error(
        `CSP check failed: ${parts[0]} directive is not allowed in /* Content-Security-Policy header ` +
          `(it would override script-src). Remove it from public/_headers.`,
      );
    }
    if (directiveName === SCRIPT_SRC_ATTR_DIRECTIVE_NAME) {
      assertNoForbiddenTokens(parts.slice(1), parts[0]);
      continue;
    }
    if (directiveName !== SCRIPT_SRC_DIRECTIVE_NAME) continue;

    if (scriptSrcIndex !== -1) {
      throw new Error("CSP check failed: multiple script-src directives found in public/_headers");
    }
    scriptSrcIndex = i;
    scriptSrcName = parts[0];
    tokens = parts.slice(1);
  }

  if (scriptSrcIndex === -1) {
    throw new Error("CSP check failed: no script-src directive found in /* Content-Security-Policy header");
  }

  return { directives, scriptSrcIndex, scriptSrcName, tokens };
}

function parseGlobalCspScriptSrc(headersContent: string): ParsedCspScriptSrc {
  const { headerValue, ...header } = findGlobalCspHeader(headersContent);
  return { ...header, ...findScriptSrcDirective(headerValue) };
}

function assertNoForbiddenTokens(tokens: readonly string[], directiveName = "script-src"): void {
  for (const token of tokens) {
    const lower = asciiLower(token);
    if (FORBIDDEN_SCRIPT_SRC_TOKENS.has(lower) || FORBIDDEN_NONCE_TOKEN_RE.test(lower)) {
      throw new Error(
        `CSP check failed: ${directiveName} contains forbidden token ${token}. Remove it from public/_headers.`,
      );
    }
  }
}

/**
 * Validates inline scripts across all emitted HTML files and returns the deduplicated set of
 * expected `'sha256-...'` hashes for `index.html`.
 *
 * Throws if:
 * - any HTML file has a `<script>` without `src` and an unsupported `type` attribute,
 * - any HTML file other than `index.html` contains an inline executable script, or
 * - `index.html` is absent.
 */
export function collectExpectedCspHashes(htmlFiles: readonly HtmlFileEntry[]): string[] {
  let foundIndex = false;
  const expectedSet = new Set<string>();

  for (const file of htmlFiles) {
    const scripts = extractInlineScripts(file.content, file.relativePath);
    if (file.relativePath === "index.html") {
      foundIndex = true;
      for (const body of scripts) {
        expectedSet.add(computeScriptHash(body));
      }
    } else if (scripts.length > 0) {
      throw new Error(
        `CSP check failed: static page "${file.relativePath}" contains ${scripts.length} inline executable <script> ` +
          `tag(s). Static pages must not contain inline executable scripts (only data blocks like type="application/ld+json").`,
      );
    }
  }

  if (!foundIndex) {
    throw new Error("CSP check failed: index.html was not found in the emitted HTML files");
  }

  return [...expectedSet];
}

function formatTokenSet(tokens: readonly string[]): string {
  if (tokens.length === 0) return "(none)";
  return tokens.toSorted().join(", ");
}

/**
 * Verifies all emitted HTML files against the `/*` `Content-Security-Policy` `script-src`
 * directive in `public/_headers`.
 */
export function verifyCspHashes(
  htmlFiles: readonly HtmlFileEntry[],
  headersContent: string,
): CspVerificationResult {
  const expectedHashes = collectExpectedCspHashes(htmlFiles);
  const parsed = parseGlobalCspScriptSrc(headersContent);
  assertNoForbiddenTokens(parsed.tokens);

  const actualHashSet = new Set<string>();
  for (const token of parsed.tokens) {
    if (CSP_HASH_TOKEN_RE.test(token)) {
      actualHashSet.add(token);
    }
  }

  const expectedHashSet = new Set(expectedHashes);
  const missing = expectedHashes.filter((h) => !actualHashSet.has(h));
  const extra = [...actualHashSet].filter((h) => !expectedHashSet.has(h));

  if (missing.length > 0 || extra.length > 0) {
    const details: string[] = [];
    if (missing.length > 0) details.push(`missing: ${formatTokenSet(missing)}`);
    if (extra.length > 0) details.push(`extra/stale: ${formatTokenSet(extra)}`);
    throw new Error(
      `CSP hash mismatch in public/_headers (${details.join("; ")}). ` +
        `Expected: [${formatTokenSet(expectedHashes)}]. ` +
        `Actual: [${formatTokenSet([...actualHashSet])}]. ` +
        `Run \`pnpm csp:update\` to update public/_headers.`,
    );
  }

  return {
    expectedHashes,
    actualHashes: [...actualHashSet],
  };
}

/**
 * Replaces all `'sha256-...'` tokens in the `/*` `Content-Security-Policy` `script-src` directive
 * with `expectedHashes`, preserving all other tokens (such as `'self'` and
 * `https://challenges.cloudflare.com`) in their original order.
 */
export function updateHeadersCspHashes(
  headersContent: string,
  expectedHashes: readonly string[],
): string {
  const parsed = parseGlobalCspScriptSrc(headersContent);
  assertNoForbiddenTokens(parsed.tokens);

  const uniqueHashes = [...new Set(expectedHashes)];
  const nextTokens: string[] = [];
  let inserted = false;

  for (const token of parsed.tokens) {
    if (CSP_HASH_TOKEN_RE.test(token)) {
      if (!inserted) {
        nextTokens.push(...uniqueHashes);
        inserted = true;
      }
      continue;
    }
    nextTokens.push(token);
  }

  if (!inserted && uniqueHashes.length > 0) {
    const selfIndex = nextTokens.findIndex((t) => asciiLower(t) === "'self'");
    if (selfIndex !== -1) {
      nextTokens.splice(selfIndex + 1, 0, ...uniqueHashes);
    } else {
      nextTokens.push(...uniqueHashes);
    }
  }

  const nextDirectives = [...parsed.directives];
  nextDirectives[parsed.scriptSrcIndex] =
    nextTokens.length > 0 ? `${parsed.scriptSrcName} ${nextTokens.join(" ")}` : parsed.scriptSrcName;

  const nextLines = [...parsed.lines];
  nextLines[parsed.headerLineIndex] = `${parsed.headerIndent}${parsed.headerName}: ${nextDirectives.join("; ")}`;
  return nextLines.join(parsed.eol);
}

/**
 * Vite plugin that enforces exact CSP SHA-256 hash parity between emitted client HTML files
 * and `public/_headers` after each client bundle write. Set `CSP_CHECK=off` to skip (used only
 * by `pnpm csp:update` before regenerating hashes).
 */
export function cspHashes(): Plugin {
  return {
    name: "github-tracker:csp-hashes",
    applyToEnvironment(env) {
      return env.name === "client";
    },
    writeBundle() {
      if (process.env.CSP_CHECK === "off") return;

      const root = this.environment.config.root || process.cwd();
      const outDir = resolve(root, this.environment.config.build.outDir);
      const headersPath = resolve(root, "public", "_headers");

      try {
        const htmlFiles = readHtmlFiles(outDir);
        const headersContent = readFileSync(headersPath, "utf8");
        verifyCspHashes(htmlFiles, headersContent);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.error(message);
      }
    },
  };
}
