import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_STORAGE_KEY } from "../../src/app/stores/auth";

const ROOT = resolve(import.meta.dirname, "../..");
const LANDING_TS_PATH = resolve(ROOT, "src/app/landing/landing.ts");

describe("src/app/landing/landing.ts", () => {
  const originalLocation = window.location;
  let replaceSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    replaceSpy = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: {
        href: "http://localhost/",
        origin: "http://localhost",
        pathname: "/",
        search: "",
        hash: "",
        hostname: "localhost",
        port: "",
        protocol: "http:",
        host: "localhost",
        assign: vi.fn(),
        replace: replaceSpy,
        reload: vi.fn(),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: originalLocation,
    });
  });

  it("stays in sync with AUTH_STORAGE_KEY from src/app/stores/auth.ts", () => {
    const source = readFileSync(LANDING_TS_PATH, "utf8");
    const match = /localStorage\.getItem\(\s*["']([^"']+)["']\s*\)/.exec(source);
    expect(match?.[1]).toBe(AUTH_STORAGE_KEY);
  });

  it("redirects to /app when an auth token is present in localStorage", async () => {
    localStorage.setItem(AUTH_STORAGE_KEY, "gho_present");
    await import("../../src/app/landing/landing");
    expect(replaceSpy).toHaveBeenCalledWith("/app");
  });

  it("does not redirect when no auth token is stored", async () => {
    await import("../../src/app/landing/landing");
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("swallows storage SecurityError without throwing or redirecting", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });

    await expect(import("../../src/app/landing/landing")).resolves.toBeDefined();
    expect(replaceSpy).not.toHaveBeenCalled();
  });
});
