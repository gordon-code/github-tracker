import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectExpectedCspHashes,
  computeScriptHash,
  cspHashes,
  extractInlineScripts,
  readHtmlFiles,
  updateHeadersCspHashes,
  verifyCspHashes,
} from "../../vite-plugins/csp-hashes";

function makeHeaders(scriptSrc: string): string {
  return [
    "/*",
    `  Content-Security-Policy: default-src 'none'; ${scriptSrc}; style-src-elem 'self'`,
    "  X-Content-Type-Options: nosniff",
    "",
    "/_app/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n");
}

describe("csp-hashes helpers", () => {
  describe("extractInlineScripts", () => {
    it("extracts multiple inline executable scripts including multi-line bodies", () => {
      const html = [
        "<!DOCTYPE html><html><head>",
        "<script>\n  const a = 1;\n  const b = 2;\n</script>",
        '<script type="text/javascript">window.x = 1;</script>',
        '<script type="module">console.log("hi");</script>',
        "</head><body></body></html>",
      ].join("\n");

      expect(extractInlineScripts(html, "index.html")).toEqual([
        "\n  const a = 1;\n  const b = 2;\n",
        "window.x = 1;",
        'console.log("hi");',
      ]);
    });

    it("ignores external <script src=...> tags and HTML comments", () => {
      const html = [
        "<!-- <script>alert(1)</script> -->",
        '<script src="/_app/main.js"></script>',
        '<script type="module" src="/_app/entry.js"></script>',
        "<script data-a='x>y'>ok();</script>",
      ].join("\n");

      expect(extractInlineScripts(html, "index.html")).toEqual(["ok();"]);
    });

    it("ignores <script type='application/ld+json'> data blocks (case-insensitive and trimmed)", () => {
      const html = [
        '<script type="application/ld+json">{"@context":"https://schema.org"}</script>',
        '<script TYPE="  Application/LD+JSON  ">{"@type":"SoftwareApplication"}</script>',
      ].join("\n");

      expect(extractInlineScripts(html, "landing.html")).toEqual([]);
    });

    it.each([
      ['type=""', '<script type="">x()</script>'],
      ["valueless type", "<script type>x()</script>"],
      ['type="importmap"', '<script type="importmap">{}</script>'],
      ['type="speculationrules"', '<script type="speculationrules">{}</script>'],
      ['type="text/ecmascript"', '<script type="text/ecmascript">x()</script>'],
      ['type="application/javascript"', '<script type="application/javascript">x()</script>'],
      ["unquoted unknown type", "<script type=module-shim>x()</script>"],
    ])("rejects inline <script> with %s", (_label, tag) => {
      expect(() => extractInlineScripts(tag, "index.html")).toThrow(/type/i);
    });

    it("handles case-insensitive tag and attribute names", () => {
      const html = [
        '<SCRIPT SRC="/a.js"></SCRIPT>',
        '<SCRIPT TYPE="Module">export {};</SCRIPT>',
        '<Script Type=\'TEXT/JAVASCRIPT\'>var y = 1;</Script>',
      ].join("\n");

      expect(extractInlineScripts(html, "index.html")).toEqual(["export {};", "var y = 1;"]);
    });

    it.each([
      ["abruptly closed <!-->", "<!--><script>alert(1)</script><!-- -->"],
      ["abruptly closed <!--->", "<!---><script>alert(1)</script><!-- -->"],
      ["bang-closed --!>", "<!-- foo --!><script>alert(1)</script><!-- bar -->"],
      ["bang-closed before later -->", "<!-- a --!><script>alert(1)</script><!-- b -->"],
    ])("handles HTML5 comment ending: %s", (_label, html) => {
      expect(extractInlineScripts(html, "index.html")).toEqual(["alert(1)"]);
    });

    it("advances to EOF for an unclosed HTML comment", () => {
      expect(extractInlineScripts("<!-- unclosed <script>alert(1)</script>", "index.html")).toEqual([]);
    });

    it("scans repeated --!> comment endings cleanly in linear time", () => {
      const repeated = "<!-- --!x ".repeat(2000) + "-->";
      const html = `${repeated}<script>after()</script>${"<!-- --!>".repeat(500)}`;
      expect(extractInlineScripts(html, "index.html")).toEqual(["after()"]);
    });

    it("does not skip script following self-closing raw-text/RCDATA element in foreign content", () => {
      const html = "<svg><title/><script>alert(1)</script></svg>";
      expect(extractInlineScripts(html, "index.html")).toEqual(["alert(1)"]);
    });

    it.each([
      ["<svg><title><script>", "<svg><title><script>alert(1)</script></title></svg>"],
      ["<svg><style><script>", "<svg><style><script>alert(1)</script></style></svg>"],
      ["<math><style><script>", "<math><style><script>alert(1)</script></style></math>"],
      ["nested <svg><svg><title><script>", "<svg><svg><title><script>alert(1)</script></title></svg></svg>"],
      ["mixed-case <SVG><TITLE><SCRIPT>", "<SVG><TITLE><SCRIPT>alert(1)</SCRIPT></TITLE></SVG>"],
      [
        "premature </svg> inside <foreignObject> integration point",
        "<svg><foreignObject></svg></foreignObject><style><script>alert(1)</script></style></svg>",
      ],
      [
        "HTML <style> with <!-- inside <svg><foreignObject>",
        "<svg><foreignObject><style>/* <!-- */</style><script>alert(1)</script><!-- --></foreignObject></svg>",
      ],
      [
        "HTML <title> with <!-- inside <svg><foreignObject>",
        "<svg><foreignObject><title><!--</title><script>alert(1)</script><!-- --></foreignObject></svg>",
      ],
    ])("detects inline script inside foreign content raw-text/RCDATA element (%s)", (_label, html) => {
      expect(extractInlineScripts(html, "index.html")).toEqual(["alert(1)"]);
    });

    it("restores HTML raw-text skipping after </svg>, </math>, cross-nested close, stray close, and self-closing <svg/>", () => {
      expect(
        extractInlineScripts("<svg></svg><style><script>ignored()</script></style>", "index.html"),
      ).toEqual([]);
      expect(
        extractInlineScripts("<math></math><title><script>ignored()</script></title>", "index.html"),
      ).toEqual([]);
      expect(
        extractInlineScripts("<svg/><style><script>ignored()</script></style>", "index.html"),
      ).toEqual([]);
      expect(
        extractInlineScripts("<svg><math></svg><style><script>ignored()</script></style>", "index.html"),
      ).toEqual([]);
      expect(
        extractInlineScripts("</svg><style><script>ignored()</script></style>", "index.html"),
      ).toEqual([]);
      expect(extractInlineScripts("<svg></svg", "index.html")).toEqual([]);
    });

    it.each([
      ["style with <!--", "<style>/* <!-- */</style><script>alert(1)</script><!-- end -->"],
      ["title with <!--", "<title><!--</title><script>alert(1)</script><!-- end -->"],
      ["textarea with <!--", "<textarea><!--</textarea><script>alert(1)</script><!-- end -->"],
      ["xmp with <!--", "<xmp><!--</xmp><script>alert(1)</script><!-- end -->"],
      ["iframe with <!--", "<iframe><!--</iframe><script>alert(1)</script><!-- end -->"],
      ["noembed with <!--", "<noembed><!--</noembed><script>alert(1)</script><!-- end -->"],
      ["noframes with <!--", "<noframes><!--</noframes><script>alert(1)</script><!-- end -->"],
      ["meta attribute with <!--", '<meta content="<!--"><script>alert(1)</script><!-- end -->'],
      ["single-quoted attribute with <!--", "<meta content='<!--'><script>alert(1)</script><!-- end -->"],
    ])("prevents comment smuggling via %s", (_label, html) => {
      expect(extractInlineScripts(html, "index.html")).toEqual(["alert(1)"]);
    });

    it("does not report false positives for <script> inside raw-text/RCDATA elements", () => {
      expect(extractInlineScripts("<style><script>x</script></style>", "index.html")).toEqual([]);
      expect(extractInlineScripts("<title><script>x</script></title>", "index.html")).toEqual([]);
      expect(extractInlineScripts("<textarea><script>x</script></textarea>", "index.html")).toEqual([]);
      expect(extractInlineScripts("<SCRIPT><script>x</script></SCRIPT>", "index.html")).toEqual([
        "<script>x",
      ]);
    });

    it("still extracts scripts inside <template> and <noscript> (fail-closed)", () => {
      const html = "<template><script>a()</script></template><noscript><script>b()</script></noscript>";
      expect(extractInlineScripts(html, "index.html")).toEqual(["a()", "b()"]);
    });

    it("handles </SCRIPT > closing tags with trailing whitespace", () => {
      expect(extractInlineScripts("<script>ok()</SCRIPT  \n\t>", "index.html")).toEqual(["ok()"]);
    });

    it("treats data-src as non-external while ignoring true src", () => {
      const html = [
        '<script data-src="/fake.js">alert(1)</script>',
        '<script src="/real.js">ignored()</script>',
      ].join("\n");
      expect(extractInlineScripts(html, "index.html")).toEqual(["alert(1)"]);
    });

    it.each([
      ["unclosed <script>", "<script>alert(1)"],
      ["unclosed opening <script tag", "<script type='module'"],
      ["unterminated quoted attribute", '<script type="module>alert(1)</script>'],
      ["self-closing <script/>", "<script/>"],
      ["duplicate type (ld+json then text/javascript)", '<script type="application/ld+json" type="text/javascript">alert(1)</script>'],
      ["duplicate type (text/javascript then ld+json)", '<script type="text/javascript" type="application/ld+json">alert(1)</script>'],
    ])("fails closed on %s", (_label, html) => {
      expect(() => extractInlineScripts(html, "index.html")).toThrow(/CSP check failed/);
    });
  });

  describe("verifyCspHashes", () => {
    it("passes when index.html has multiple inline scripts and all hashes match exactly", () => {
      const first = "window.a = 1;";
      const second = "export const b = 2;";
      const h1 = computeScriptHash(first);
      const h2 = computeScriptHash(second);
      const html = `<script>${first}</script><script type="module">${second}</script>`;
      const headers = makeHeaders(`script-src 'self' ${h1} ${h2} https://challenges.cloudflare.com`);

      const result = verifyCspHashes([{ relativePath: "index.html", content: html }], headers);
      expect(new Set(result.expectedHashes)).toEqual(new Set([h1, h2]));
      expect(new Set(result.actualHashes)).toEqual(new Set([h1, h2]));
    });

    it("allows data blocks on landing.html and privacy.html while rejecting inline executable scripts", () => {
      const boot = "window.boot = true;";
      const hash = computeScriptHash(boot);
      const headers = makeHeaders(`script-src 'self' ${hash}`);

      expect(() =>
        verifyCspHashes(
          [
            { relativePath: "index.html", content: `<script>${boot}</script>` },
            {
              relativePath: "landing.html",
              content: '<script type="application/ld+json">{"@type":"WebSite"}</script>',
            },
            {
              relativePath: "privacy.html",
              content: '<script type="module" src="/_app/privacy.js"></script>',
            },
          ],
          headers,
        ),
      ).not.toThrow();

      expect(() =>
        verifyCspHashes(
          [
            { relativePath: "index.html", content: `<script>${boot}</script>` },
            { relativePath: "landing.html", content: "<script>alert(1)</script>" },
          ],
          headers,
        ),
      ).toThrow(/landing\.html.*inline executable/i);

      expect(() =>
        verifyCspHashes(
          [
            { relativePath: "index.html", content: `<script>${boot}</script>` },
            { relativePath: "privacy.html", content: '<script type="module">alert(1)</script>' },
          ],
          headers,
        ),
      ).toThrow(/privacy\.html.*inline executable/i);
    });

    it("fails when a hash is missing and suggests running pnpm csp:update", () => {
      const s1 = "window.a = 1;";
      const s2 = "window.b = 2;";
      const h1 = computeScriptHash(s1);
      const h2 = computeScriptHash(s2);
      const headers = makeHeaders(`script-src 'self' ${h1}`);

      expect(() =>
        verifyCspHashes(
          [{ relativePath: "index.html", content: `<script>${s1}</script><script>${s2}</script>` }],
          headers,
        ),
      ).toThrow(new RegExp(`missing.*${h2.replace(/[+]/g, "\\+")}.*Expected:.*Actual:.*pnpm csp:update`, "s"));
    });

    it("fails when _headers contains an extra/stale sha256 token", () => {
      const boot = "window.a = 1;";
      const validHash = computeScriptHash(boot);
      const staleHash = computeScriptHash("old script");
      const headers = makeHeaders(`script-src 'self' ${validHash} ${staleHash}`);

      expect(() =>
        verifyCspHashes([{ relativePath: "index.html", content: `<script>${boot}</script>` }], headers),
      ).toThrow(new RegExp(`extra/stale.*${staleHash.replace(/[+]/g, "\\+")}.*pnpm csp:update`, "s"));
    });

    it.each(["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "'strict-dynamic'", "'nonce-abc123'"])(
      "fails when script-src contains %s",
      (forbidden) => {
        const boot = "window.a = 1;";
        const hash = computeScriptHash(boot);
        const headers = makeHeaders(`script-src 'self' ${hash} ${forbidden}`);

        expect(() =>
          verifyCspHashes([{ relativePath: "index.html", content: `<script>${boot}</script>` }], headers),
        ).toThrow(new RegExp(forbidden));
      },
    );

    it.each(["'sha384-abc='", "'sha512-xyz='"])(
      "treats non-sha256 hash token %s as extra/stale in verifyCspHashes and strips it in updateHeadersCspHashes",
      (otherHash) => {
        const boot = "window.a = 1;";
        const hash = computeScriptHash(boot);
        const headers = makeHeaders(`script-src 'self' ${hash} ${otherHash} https://challenges.cloudflare.com`);

        expect(() =>
          verifyCspHashes([{ relativePath: "index.html", content: `<script>${boot}</script>` }], headers),
        ).toThrow(/extra\/stale/i);

        const updated = updateHeadersCspHashes(headers, [hash]);
        expect(updated).not.toContain(otherHash);
        expect(updated).toContain(`script-src 'self' ${hash} https://challenges.cloudflare.com;`);
      },
    );

    it("rejects script-src-elem directive", () => {
      const boot = "window.a = 1;";
      const hash = computeScriptHash(boot);
      const headers = makeHeaders(`script-src 'self' ${hash}; script-src-elem 'self'`);

      expect(() =>
        verifyCspHashes([{ relativePath: "index.html", content: `<script>${boot}</script>` }], headers),
      ).toThrow(/script-src-elem/i);
    });

    it.each(["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'"])(
      "rejects script-src-attr containing %s",
      (forbidden) => {
        const boot = "window.a = 1;";
        const hash = computeScriptHash(boot);
        const headers = makeHeaders(`script-src 'self' ${hash}; script-src-attr ${forbidden}`);

        expect(() =>
          verifyCspHashes([{ relativePath: "index.html", content: `<script>${boot}</script>` }], headers),
        ).toThrow(new RegExp(`script-src-attr.*${forbidden}`, "i"));
      },
    );

    it("allows script-src-attr 'none'", () => {
      const boot = "window.a = 1;";
      const hash = computeScriptHash(boot);
      const headers = makeHeaders(`script-src 'self' ${hash}; script-src-attr 'none'`);

      expect(() =>
        verifyCspHashes([{ relativePath: "index.html", content: `<script>${boot}</script>` }], headers),
      ).not.toThrow();
    });

    it("rejects nested non-root HTML path containing an inline executable script", () => {
      const boot = "window.boot = true;";
      const hash = computeScriptHash(boot);
      const headers = makeHeaders(`script-src 'self' ${hash}`);

      expect(() =>
        verifyCspHashes(
          [
            { relativePath: "index.html", content: `<script>${boot}</script>` },
            { relativePath: "foo/index.html", content: "<script>alert(1)</script>" },
          ],
          headers,
        ),
      ).toThrow(/foo\/index\.html.*inline executable/i);
    });

    it("rejects disallowed script type on index.html and static pages", () => {
      const headers = makeHeaders("script-src 'self'");
      expect(() =>
        verifyCspHashes(
          [{ relativePath: "index.html", content: '<script type="importmap">{}</script>' }],
          headers,
        ),
      ).toThrow(/importmap/);
      expect(() =>
        verifyCspHashes(
          [
            { relativePath: "index.html", content: "" },
            { relativePath: "landing.html", content: '<script type="speculationrules">{}</script>' },
          ],
          headers,
        ),
      ).toThrow(/speculationrules/);
    });

    it("normalizes CRLF and CR line endings to LF in computeScriptHash", () => {
      const lf = "const a = 1;\nconst b = 2;\n";
      const crlf = "const a = 1;\r\nconst b = 2;\r\n";
      const cr = "const a = 1;\rconst b = 2;\r";
      expect(computeScriptHash(crlf)).toBe(computeScriptHash(lf));
      expect(computeScriptHash(cr)).toBe(computeScriptHash(lf));
    });

    it.each([
      [
        "under /*",
        [
          "/*",
          `  Content-Security-Policy: default-src 'none'; script-src 'self' ${computeScriptHash("ok()")}`,
          "  ! Content-Security-Policy",
          "",
        ].join("\n"),
      ],
      [
        "under /landing",
        [
          "/*",
          `  Content-Security-Policy: default-src 'none'; script-src 'self' ${computeScriptHash("ok()")}`,
          "",
          "/landing",
          "  ! Content-Security-Policy",
          "",
        ].join("\n"),
      ],
      [
        "without space after bang",
        [
          "/*",
          `  Content-Security-Policy: default-src 'none'; script-src 'self' ${computeScriptHash("ok()")}`,
          "",
          "/landing",
          "  !content-security-policy",
          "",
        ].join("\n"),
      ],
    ])("rejects Content-Security-Policy detach line %s", (_label, headers) => {
      expect(() =>
        verifyCspHashes(
          [{ relativePath: "index.html", content: "<script>ok()</script>" }],
          headers,
        ),
      ).toThrow(/detaching Content-Security-Policy/i);
    });
  });

  describe("updateHeadersCspHashes", () => {
    it("replaces old sha256 tokens while preserving 'self' and https://challenges.cloudflare.com", () => {
      const old1 = computeScriptHash("old-1");
      const old2 = computeScriptHash("old-2");
      const next = computeScriptHash("new-script");
      const headers = makeHeaders(
        `script-src 'self' ${old1} ${old2} https://challenges.cloudflare.com`,
      );

      const updated = updateHeadersCspHashes(headers, [next]);
      expect(updated).toContain(
        `script-src 'self' ${next} https://challenges.cloudflare.com;`,
      );
      expect(updated).not.toContain(old1);
      expect(updated).not.toContain(old2);
      expect(updated).toContain("/_app/*");
    });

    it("preserves comments and indentation", () => {
      const oldHash = computeScriptHash("old");
      const newHash = computeScriptHash("new");
      const headers = [
        "# Global security headers",
        "/*",
        "    # Indented comment",
        `    Content-Security-Policy: default-src 'none'; script-src 'self' ${oldHash} https://challenges.cloudflare.com; style-src-elem 'self'`,
        "    X-Content-Type-Options: nosniff",
        "",
        "/_app/*",
        "  Cache-Control: public, max-age=31536000, immutable",
        "",
      ].join("\n");

      const updated = updateHeadersCspHashes(headers, [newHash]);
      expect(updated).toBe(
        [
          "# Global security headers",
          "/*",
          "    # Indented comment",
          `    Content-Security-Policy: default-src 'none'; script-src 'self' ${newHash} https://challenges.cloudflare.com; style-src-elem 'self'`,
          "    X-Content-Type-Options: nosniff",
          "",
          "/_app/*",
          "  Cache-Control: public, max-age=31536000, immutable",
          "",
        ].join("\n"),
      );
    });

    it("fails when /* block is missing", () => {
      const headers = ["/_app/*", "  Cache-Control: public, max-age=31536000, immutable", ""].join("\n");
      expect(() => updateHeadersCspHashes(headers, [computeScriptHash("x")])).toThrow(/under \/\*/);
    });

    it("fails when script-src directive is missing", () => {
      const headers = ["/*", "  Content-Security-Policy: default-src 'none'", ""].join("\n");
      expect(() => updateHeadersCspHashes(headers, [computeScriptHash("x")])).toThrow(/no script-src/i);
    });

    it("inserts hashes after 'self' when script-src has no existing sha256 tokens", () => {
      const hash = computeScriptHash("boot()");
      const headers = makeHeaders("script-src 'self' https://challenges.cloudflare.com");
      const updated = updateHeadersCspHashes(headers, [hash]);
      expect(updated).toContain(
        `script-src 'self' ${hash} https://challenges.cloudflare.com;`,
      );
    });

    it("appends hashes when script-src has neither existing sha256 tokens nor 'self'", () => {
      const hash = computeScriptHash("boot()");
      const headers = makeHeaders("script-src https://challenges.cloudflare.com");
      const updated = updateHeadersCspHashes(headers, [hash]);
      expect(updated).toContain(`script-src https://challenges.cloudflare.com ${hash};`);
    });

    it("removes existing sha256 tokens when expectedHashes is empty and deduplicates duplicates", () => {
      const oldHash = computeScriptHash("old");
      const dupHash = computeScriptHash("dup");
      const headers = makeHeaders(`script-src 'self' ${oldHash} https://challenges.cloudflare.com`);

      const stripped = updateHeadersCspHashes(headers, []);
      expect(stripped).toContain("script-src 'self' https://challenges.cloudflare.com;");
      expect(stripped).not.toContain(oldHash);

      const deduped = updateHeadersCspHashes(headers, [dupHash, dupHash]);
      expect(deduped.split(dupHash)).toHaveLength(2);
    });

    it("preserves CRLF line endings when updating _headers", () => {
      const oldHash = computeScriptHash("old");
      const newHash = computeScriptHash("new");
      const headers = [
        "/*",
        `  Content-Security-Policy: default-src 'none'; script-src 'self' ${oldHash}; style-src-elem 'self'`,
        "  X-Content-Type-Options: nosniff",
        "",
      ].join("\r\n");

      const updated = updateHeadersCspHashes(headers, [newHash]);
      expect(updated).toBe(
        [
          "/*",
          `  Content-Security-Policy: default-src 'none'; script-src 'self' ${newHash}; style-src-elem 'self'`,
          "  X-Content-Type-Options: nosniff",
          "",
        ].join("\r\n"),
      );
    });

    it("rejects multiple Content-Security-Policy headers under /* and multiple script-src directives", () => {
      const hash = computeScriptHash("ok()");
      const duplicateCsp = [
        "/*",
        `  Content-Security-Policy: default-src 'none'; script-src 'self' ${hash}`,
        `  Content-Security-Policy: default-src 'none'; script-src 'self' ${hash}`,
        "",
      ].join("\n");
      expect(() =>
        verifyCspHashes([{ relativePath: "index.html", content: "<script>ok()</script>" }], duplicateCsp),
      ).toThrow(/multiple Content-Security-Policy headers/i);

      const duplicateScriptSrc = makeHeaders(`script-src 'self' ${hash}; script-src 'self' ${hash}`);
      expect(() =>
        verifyCspHashes([{ relativePath: "index.html", content: "<script>ok()</script>" }], duplicateScriptSrc),
      ).toThrow(/multiple script-src directives/i);
    });

    it("throws when index.html is absent in collectExpectedCspHashes", () => {
      expect(() =>
        collectExpectedCspHashes([{ relativePath: "landing.html", content: "<html></html>" }]),
      ).toThrow(/index\.html was not found/i);
    });
  });

  describe("readHtmlFiles", () => {
    const tempDirs: string[] = [];

    afterEach(() => {
      for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("throws when outDir contains no .html files", () => {
      const emptyDir = mkdtempSync(resolve(process.cwd(), ".csp-empty-"));
      tempDirs.push(emptyDir);
      writeFileSync(resolve(emptyDir, "robots.txt"), "User-agent: *\n", "utf8");
      expect(() => readHtmlFiles(emptyDir)).toThrow(/no \.html files found/i);
    });
  });

  describe("cspHashes Vite plugin", () => {
    const tempDirs: string[] = [];
    const originalCspCheck = process.env.CSP_CHECK;

    afterEach(() => {
      if (originalCspCheck === undefined) {
        delete process.env.CSP_CHECK;
      } else {
        process.env.CSP_CHECK = originalCspCheck;
      }
      for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function createTempProject(files: Record<string, string>): string {
      const dir = mkdtempSync(resolve(process.cwd(), ".csp-test-"));
      tempDirs.push(dir);
      for (const [relPath, content] of Object.entries(files)) {
        const fullPath = resolve(dir, relPath);
        mkdirSync(resolve(fullPath, ".."), { recursive: true });
        writeFileSync(fullPath, content, "utf8");
      }
      return dir;
    }

    it("applies only to the client environment", () => {
      const plugin = cspHashes();
      const applyToEnvironment = plugin.applyToEnvironment as (env: { name: string }) => boolean;
      expect(applyToEnvironment({ name: "client" })).toBe(true);
      expect(applyToEnvironment({ name: "ssr" })).toBe(false);
      expect(applyToEnvironment({ name: "worker" })).toBe(false);
    });

    it("skips verification when CSP_CHECK=off", () => {
      process.env.CSP_CHECK = "off";
      const plugin = cspHashes();
      const errorSpy = vi.fn((message: string) => {
        throw new Error(message);
      });
      const writeBundle = plugin.writeBundle as unknown as (this: {
        environment: { config: { root: string; build: { outDir: string } } };
        error: typeof errorSpy;
      }) => void;

      writeBundle.call({
        environment: { config: { root: tmpdir(), build: { outDir: "nonexistent-csp-dir" } } },
        error: errorSpy,
      });

      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("calls this.error on mismatch and succeeds on exact match", () => {
      delete process.env.CSP_CHECK;
      const script = "window.testBoot = 1;";
      const hash = computeScriptHash(script);
      const root = createTempProject({
        "dist/client/index.html": `<script>${script}</script>`,
        "public/_headers": makeHeaders("script-src 'self' 'sha256-stale='"),
      });

      const plugin = cspHashes();
      const errorSpy = vi.fn((message: string) => {
        throw new Error(message);
      });
      const writeBundle = plugin.writeBundle as unknown as (this: {
        environment: { config: { root: string; build: { outDir: string } } };
        error: typeof errorSpy;
      }) => void;

      const ctx = {
        environment: { config: { root, build: { outDir: "dist/client" } } },
        error: errorSpy,
      };

      expect(() => writeBundle.call(ctx)).toThrow(/pnpm csp:update/);
      expect(errorSpy).toHaveBeenCalledOnce();

      writeFileSync(
        resolve(root, "public/_headers"),
        makeHeaders(`script-src 'self' ${hash}`),
        "utf8",
      );
      errorSpy.mockClear();
      expect(() => writeBundle.call(ctx)).not.toThrow();
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });
});
