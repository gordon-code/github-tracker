import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_OPTIONS } from "../../src/shared/schemas";
import {
  AUTO_DARK_THEME,
  AUTO_LIGHT_THEME,
  CONFIG_STORAGE_KEY,
} from "../../src/app/stores/config";
import { extractInlineScripts } from "../../vite-plugins/csp-hashes";

const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
const inlineScripts = extractInlineScripts(indexHtml, "index.html");

interface RunOptions {
  prefersDark?: boolean;
  localStorage?: Pick<Storage, "getItem"> | undefined;
  matchMedia?: typeof window.matchMedia | undefined;
}

function runBootScript(prefersDarkOrOptions: boolean | RunOptions): Record<string, unknown> {
  const opts: RunOptions =
    typeof prefersDarkOrOptions === "boolean"
      ? { prefersDark: prefersDarkOrOptions }
      : prefersDarkOrOptions;
  const prefersDark = opts.prefersDark ?? false;

  const mockMatchMedia =
    "matchMedia" in opts
      ? opts.matchMedia
      : vi.fn((query: string) => ({
          matches: query.includes("dark") ? prefersDark : !prefersDark,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }));

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: mockMatchMedia,
  });

  const sandbox: Record<string, unknown> = {
    localStorage: "localStorage" in opts ? opts.localStorage : window.localStorage,
    matchMedia: mockMatchMedia,
    document,
  };
  // Evaluate the exact extracted script body in an isolated VM context backed by happy-dom globals.
  runInNewContext(inlineScripts[0], sandbox);
  return sandbox;
}

describe("index.html theme/density boot script", () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    delete document.documentElement.dataset.density;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("contains exactly one inline executable script in index.html", () => {
    expect(inlineScripts).toHaveLength(1);
  });

  it("mirrors THEME_OPTIONS exactly", () => {
    const match = /var\s+THEMES\s*=\s*(\[[^\]]+\])\s*;/.exec(inlineScripts[0]);
    expect(match).not.toBeNull();
    const parsedThemes = JSON.parse(match![1]) as string[];
    expect(parsedThemes).toEqual([...THEME_OPTIONS]);
  });

  it("mirrors AUTO_DARK_THEME and AUTO_LIGHT_THEME for auto resolution", () => {
    window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify({ theme: "auto" }));
    runBootScript(true);
    expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_DARK_THEME);

    runBootScript(false);
    expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_LIGHT_THEME);
  });

  it.each(THEME_OPTIONS.filter((t) => t !== "auto"))(
    "applies stored concrete theme '%s'",
    (theme) => {
      window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify({ theme }));
      runBootScript(false);
      expect(document.documentElement.getAttribute("data-theme")).toBe(theme);
    },
  );

  it("falls back to auto resolution for invalid/injection theme values", () => {
    window.localStorage.setItem(
      CONFIG_STORAGE_KEY,
      JSON.stringify({ theme: '<img>' }),
    );
    runBootScript(true);
    expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_DARK_THEME);

    runBootScript(false);
    expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_LIGHT_THEME);
  });

  it("applies valid viewDensity values and defaults invalid values to comfortable", () => {
    window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify({ viewDensity: "compact" }));
    runBootScript(false);
    expect(document.documentElement.dataset.density).toBe("compact");

    window.localStorage.setItem(
      CONFIG_STORAGE_KEY,
      JSON.stringify({ viewDensity: "comfortable" }),
    );
    runBootScript(false);
    expect(document.documentElement.dataset.density).toBe("comfortable");

    window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify({ viewDensity: "huge" }));
    runBootScript(false);
    expect(document.documentElement.dataset.density).toBe("comfortable");
  });

  it("handles missing or malformed localStorage JSON without throwing", () => {
    expect(() => runBootScript(false)).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_LIGHT_THEME);
    expect(document.documentElement.dataset.density).toBe("comfortable");

    window.localStorage.setItem(CONFIG_STORAGE_KEY, "{not-valid-json");
    expect(() => runBootScript(true)).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_DARK_THEME);
    expect(document.documentElement.dataset.density).toBe("comfortable");
  });

  it.each(["null", "123", '"str"', "[]"])(
    "handles non-object JSON value %s in localStorage without throwing",
    (rawValue) => {
      window.localStorage.setItem(CONFIG_STORAGE_KEY, rawValue);
      expect(() => runBootScript(true)).not.toThrow();
      expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_DARK_THEME);
      expect(document.documentElement.dataset.density).toBe("comfortable");
    },
  );

  it("applies matchMedia theme and default density when localStorage.getItem throws SecurityError", () => {
    const throwingStorage = {
      getItem: vi.fn(() => {
        throw new DOMException("Access denied", "SecurityError");
      }),
    };

    expect(() => runBootScript({ prefersDark: true, localStorage: throwingStorage })).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_DARK_THEME);
    expect(document.documentElement.dataset.density).toBe("comfortable");
  });

  it("falls back to AUTO_LIGHT_THEME and preserves stored viewDensity when matchMedia is undefined", () => {
    window.localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify({ viewDensity: "compact" }));
    expect(() => runBootScript({ matchMedia: undefined })).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe(AUTO_LIGHT_THEME);
    expect(document.documentElement.dataset.density).toBe("compact");
  });

  it("does not leak variables onto the global object", () => {
    window.localStorage.setItem(
      CONFIG_STORAGE_KEY,
      JSON.stringify({ theme: "nord", viewDensity: "compact" }),
    );
    const sandbox = runBootScript(false);
    for (const leaked of ["THEMES", "DENSITIES", "c", "raw", "t", "d"]) {
      expect(Object.prototype.hasOwnProperty.call(sandbox, leaked)).toBe(false);
    }
  });
});
