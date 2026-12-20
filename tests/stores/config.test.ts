import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../../src/app/lib/dashboard-snapshot", () => ({
  clearSnapshot: vi.fn().mockResolvedValue(undefined),
  loadSnapshot: vi.fn().mockResolvedValue(null),
  writeSnapshot: vi.fn(),
  flushSnapshot: vi.fn().mockResolvedValue(undefined),
}));
import {
  ConfigSchema, TrackedUserSchema, loadConfig, config, updateConfig, resetConfig, setMonitoredRepo,
  addCustomTab, updateCustomTab, removeCustomTab, reorderCustomTab, getCustomTab, isBuiltinTab,
  CustomTabSchema, updateJiraConfig, updateJiraCustomFields, updateJiraCustomScopes,
  preParseConfigFixups, postParseConfigFixups, initConfigPersistence, flushConfigPersistence,
  discardPendingConfigPersistence, requestConfigFullOverwrite, setConfig,
} from "../../src/app/stores/config";
import { _resetVersionStateForTests, _setSchemaStaleForTests } from "../../src/app/lib/version";
import { getNotifications, resetNotificationState } from "../../src/app/lib/errors";
import type { CustomTab } from "../../src/app/stores/config";
import { clearJiraAuth, clearJiraConfigFull } from "../../src/app/stores/auth";
import { JiraConfigSchema, JiraCustomFieldSchema } from "../../src/shared/schemas";
import { JiraFiltersSchema } from "../../src/app/stores/view";
import { createRoot } from "solid-js";
import { createStore, produce } from "solid-js/store";

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value;
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
  };
})();

Object.defineProperty(globalThis, "localStorage", {
  value: localStorageMock,
  writable: true,
});

const STORAGE_KEY = "github-tracker:config";

describe("ConfigSchema", () => {
  it("returns full defaults when given empty object", () => {
    const result = ConfigSchema.parse({});
    expect(result.selectedOrgs).toEqual([]);
    expect(result.selectedRepos).toEqual([]);
    expect(result.refreshInterval).toBe(300);
    expect(result.backgroundRefreshInterval).toBe(300);
    expect(result.maxWorkflowsPerRepo).toBe(5);
    expect(result.maxRunsPerWorkflow).toBe(3);
    expect(result.notifications.enabled).toBe(false);
    expect(result.notifications.issues).toBe(true);
    expect(result.notifications.pullRequests).toBe(true);
    expect(result.notifications.workflowRuns).toBe(true);
    expect(result.theme).toBe("auto");
    expect(result.viewDensity).toBe("comfortable");
    expect(result.itemsPerPage).toBe(25);
    expect(result.defaultTab).toBe("issues");
    expect(result.rememberLastTab).toBe(true);
    expect(result.onboardingComplete).toBe(false);
    expect(result.authMethod).toBe("oauth");
    expect(result.patExpiresAt).toBeNull();
    expect(result.enableActions).toBe(true);
    expect(result.lastSeenVersion).toBeNull();
    expect(result.dependencies.excludedOrgs).toEqual([]);
    expect(result.dependencies.excludedRepos).toEqual([]);
  });

  it("round-trips excludedOrgs/excludedRepos when provided", () => {
    const result = ConfigSchema.parse({
      dependencies: {
        enabled: true,
        rebaseLabel: "rebase",
        excludedOrgs: ["some-org"],
        excludedRepos: [{ owner: "some-org", name: "repo", fullName: "some-org/repo" }],
      },
    });
    expect(result.dependencies.excludedOrgs).toEqual(["some-org"]);
    expect(result.dependencies.excludedRepos).toEqual([{ owner: "some-org", name: "repo", fullName: "some-org/repo" }]);
  });

  it("defaults excludedOrgs/excludedRepos to [] for a pre-migration persisted config missing the new fields", () => {
    const result = ConfigSchema.parse({
      dependencies: {
        enabled: true,
        rebaseLabel: "rebase",
      },
    });
    expect(result.dependencies.excludedOrgs).toEqual([]);
    expect(result.dependencies.excludedRepos).toEqual([]);
  });

  it("enableActions defaults to true (Actions tab enabled by default)", () => {
    expect(ConfigSchema.parse({}).enableActions).toBe(true);
    expect(ConfigSchema.parse({ enableActions: false }).enableActions).toBe(false);
    expect(ConfigSchema.parse({ enableActions: true }).enableActions).toBe(true);
  });

  it("fills missing fields from defaults when partial input given", () => {
    const result = ConfigSchema.parse({ refreshInterval: 600 });
    expect(result.refreshInterval).toBe(600);
    expect(result.maxWorkflowsPerRepo).toBe(5);
    expect(result.theme).toBe("auto");
  });

  it("throws on invalid refreshInterval (below min)", () => {
    expect(() => ConfigSchema.parse({ refreshInterval: -1 })).toThrow(/refreshInterval|Too small|>=30/i);
  });

  it("throws on invalid refreshInterval (above max)", () => {
    expect(() => ConfigSchema.parse({ refreshInterval: 9999 })).toThrow(/refreshInterval|Too big|<=3600/i);
  });

  it("throws on invalid theme value", () => {
    expect(() => ConfigSchema.parse({ theme: "invalid" })).toThrow(/Invalid/i);
  });

  it("throws on invalid itemsPerPage (below min)", () => {
    expect(() => ConfigSchema.parse({ itemsPerPage: 5 })).toThrow(/itemsPerPage|Too small|>=10/i);
  });

  it("throws on invalid itemsPerPage (above max)", () => {
    expect(() => ConfigSchema.parse({ itemsPerPage: 999 })).toThrow(/itemsPerPage|Too big|<=200/i);
  });

  it("allows refreshInterval of 0 (disabled)", () => {
    const result = ConfigSchema.parse({ refreshInterval: 0 });
    expect(result.refreshInterval).toBe(0);
  });

  describe("backgroundRefreshInterval", () => {
    it("defaults to 300", () => {
      expect(ConfigSchema.parse({}).backgroundRefreshInterval).toBe(300);
    });

    it("accepts valid integer values within 300..3600", () => {
      expect(ConfigSchema.parse({ backgroundRefreshInterval: 300 }).backgroundRefreshInterval).toBe(300);
      expect(ConfigSchema.parse({ backgroundRefreshInterval: 600 }).backgroundRefreshInterval).toBe(600);
      expect(ConfigSchema.parse({ backgroundRefreshInterval: 900 }).backgroundRefreshInterval).toBe(900);
      expect(ConfigSchema.parse({ backgroundRefreshInterval: 1800 }).backgroundRefreshInterval).toBe(1800);
      expect(ConfigSchema.parse({ backgroundRefreshInterval: 3600 }).backgroundRefreshInterval).toBe(3600);
    });

    it("rejects 299 (below min)", () => {
      expect(ConfigSchema.safeParse({ backgroundRefreshInterval: 299 }).success).toBe(false);
    });

    it("rejects 3601 (above max)", () => {
      expect(ConfigSchema.safeParse({ backgroundRefreshInterval: 3601 }).success).toBe(false);
    });

    it("rejects non-integer values", () => {
      expect(ConfigSchema.safeParse({ backgroundRefreshInterval: 300.5 }).success).toBe(false);
    });

    it("defaults persisted configs without the key to 300", () => {
      localStorageMock.setItem(STORAGE_KEY, JSON.stringify({ theme: "dark" }));
      const loaded = loadConfig();
      expect(loaded.backgroundRefreshInterval).toBe(300);
    });
  });

  describe("hotPollInterval", () => {
    it("defaults to 30", () => {
      expect(ConfigSchema.parse({}).hotPollInterval).toBe(30);
    });

    it("accepts valid values (10, 60, 120)", () => {
      expect(ConfigSchema.parse({ hotPollInterval: 10 }).hotPollInterval).toBe(10);
      expect(ConfigSchema.parse({ hotPollInterval: 60 }).hotPollInterval).toBe(60);
      expect(ConfigSchema.parse({ hotPollInterval: 120 }).hotPollInterval).toBe(120);
    });

    it("rejects values below min (9)", () => {
      expect(() => ConfigSchema.parse({ hotPollInterval: 9 })).toThrow(/hotPollInterval|Too small|>=10/i);
    });

    it("rejects values above max (121)", () => {
      expect(() => ConfigSchema.parse({ hotPollInterval: 121 })).toThrow(/hotPollInterval|Too big|<=120/i);
    });

    it("persists through config round-trip", () => {
      const stored = ConfigSchema.parse({ hotPollInterval: 45 });
      const roundTripped = ConfigSchema.parse(JSON.parse(JSON.stringify(stored)));
      expect(roundTripped.hotPollInterval).toBe(45);
    });
  });

  describe("patExpiresAt", () => {
    it("defaults to null", () => {
      expect(ConfigSchema.parse({}).patExpiresAt).toBeNull();
    });

    it("accepts valid ISO dates including leap day 2028-02-29 and null", () => {
      expect(ConfigSchema.safeParse({ patExpiresAt: "2027-06-01" }).success).toBe(true);
      expect(ConfigSchema.safeParse({ patExpiresAt: "2028-02-29" }).success).toBe(true);
      expect(ConfigSchema.safeParse({ patExpiresAt: null }).success).toBe(true);
    });

    it("rejects invalid formats and non-existent calendar dates", () => {
      expect(ConfigSchema.safeParse({ patExpiresAt: "2026-02-29" }).success).toBe(false);
      expect(ConfigSchema.safeParse({ patExpiresAt: "2026-04-31" }).success).toBe(false);
      expect(ConfigSchema.safeParse({ patExpiresAt: "2026/11/25" }).success).toBe(false);
      expect(ConfigSchema.safeParse({ patExpiresAt: "" }).success).toBe(false);
    });
  });

  describe("lastSeenVersion", () => {
    it("defaults to null and accepts valid version strings or null", () => {
      expect(ConfigSchema.parse({}).lastSeenVersion).toBeNull();
      expect(ConfigSchema.parse({ lastSeenVersion: null }).lastSeenVersion).toBeNull();
      expect(ConfigSchema.parse({ lastSeenVersion: "0.1.0" }).lastSeenVersion).toBe("0.1.0");
    });

    it("rejects strings exceeding 32 characters", () => {
      expect(() => ConfigSchema.parse({ lastSeenVersion: "v".repeat(33) })).toThrow(
        /lastSeenVersion|Too big|<=32/i,
      );
    });

    it("persists through loadConfig and updateConfig round-trip", () => {
      const stored = ConfigSchema.parse({ lastSeenVersion: "0.1.1" });
      localStorageMock.setItem(STORAGE_KEY, JSON.stringify(stored));
      expect(loadConfig().lastSeenVersion).toBe("0.1.1");

      createRoot((dispose) => {
        resetConfig();
        expect(config.lastSeenVersion).toBeNull();
        updateConfig({ lastSeenVersion: "0.2.0" });
        expect(config.lastSeenVersion).toBe("0.2.0");
        dispose();
      });
    });
  });
});

describe("ConfigSchema — upstream repos and tracked users", () => {
  it("defaults upstreamRepos to empty array", () => {
    const result = ConfigSchema.parse({});
    expect(result.upstreamRepos).toEqual([]);
  });

  it("defaults trackedUsers to empty array", () => {
    const result = ConfigSchema.parse({});
    expect(result.trackedUsers).toEqual([]);
  });

  it("accepts valid tracked users", () => {
    const result = ConfigSchema.parse({
      trackedUsers: [
        { login: "octocat", avatarUrl: "https://avatars.githubusercontent.com/u/583231", name: "The Octocat" },
      ],
    });
    expect(result.trackedUsers).toHaveLength(1);
    expect(result.trackedUsers[0].login).toBe("octocat");
  });

  it("rejects trackedUsers array exceeding max of 10", () => {
    const users = Array.from({ length: 11 }, (_, i) => ({
      login: `user${i}`,
      avatarUrl: `https://avatars.githubusercontent.com/u/${i}`,
      name: null,
    }));
    expect(() => ConfigSchema.parse({ trackedUsers: users })).toThrow(/trackedUsers|Too big|<=10/i);
  });

  it("rejects trackedUser with non-GitHub-CDN avatar URL", () => {
    expect(() => ConfigSchema.parse({
      trackedUsers: [
        { login: "evil", avatarUrl: "https://evil.com/avatar.png", name: null },
      ],
    })).toThrow(/avatarUrl|Invalid/i);
  });

  it("accepts trackedUser with null name", () => {
    const result = ConfigSchema.parse({
      trackedUsers: [
        { login: "noname", avatarUrl: "https://avatars.githubusercontent.com/u/1", name: null },
      ],
    });
    expect(result.trackedUsers[0].name).toBeNull();
  });

  it("accepts valid upstream repos", () => {
    const result = ConfigSchema.parse({
      upstreamRepos: [{ owner: "org", name: "repo", fullName: "org/repo" }],
    });
    expect(result.upstreamRepos).toHaveLength(1);
  });

  it("TrackedUserSchema defaults type to 'user' when omitted", () => {
    const result = TrackedUserSchema.parse({
      login: "octocat",
      avatarUrl: "https://avatars.githubusercontent.com/u/583231",
      name: null,
    });
    expect(result.type).toBe("user");
  });

  it("TrackedUserSchema accepts type:'bot'", () => {
    const result = TrackedUserSchema.parse({
      login: "dependabot[bot]",
      avatarUrl: "https://avatars.githubusercontent.com/u/27347476",
      name: null,
      type: "bot",
    });
    expect(result.type).toBe("bot");
  });

  it("TrackedUserSchema accepts type:'user'", () => {
    const result = TrackedUserSchema.parse({
      login: "octocat",
      avatarUrl: "https://avatars.githubusercontent.com/u/583231",
      name: null,
      type: "user",
    });
    expect(result.type).toBe("user");
  });

  it("TrackedUserSchema rejects invalid type value", () => {
    expect(() => TrackedUserSchema.parse({
      login: "octocat",
      avatarUrl: "https://avatars.githubusercontent.com/u/583231",
      name: null,
      type: "organization",
    })).toThrow(/Invalid/i);
  });

  it("ConfigSchema preserves tracked user type through round-trip", () => {
    const result = ConfigSchema.parse({
      trackedUsers: [
        {
          login: "dependabot[bot]",
          avatarUrl: "https://avatars.githubusercontent.com/u/27347476",
          name: null,
          type: "bot",
        },
      ],
    });
    expect(result.trackedUsers[0].type).toBe("bot");
  });
});

describe("loadConfig", () => {
  beforeEach(() => {
    localStorageMock.clear();
  });

  it("returns defaults when localStorage is empty", () => {
    const cfg = loadConfig();
    expect(cfg.refreshInterval).toBe(300);
    expect(cfg.theme).toBe("auto");
  });

  it("returns stored config when valid data exists", () => {
    const stored = ConfigSchema.parse({ refreshInterval: 120, theme: "dark" });
    localStorageMock.setItem(STORAGE_KEY, JSON.stringify(stored));
    const cfg = loadConfig();
    expect(cfg.refreshInterval).toBe(120);
    expect(cfg.theme).toBe("dark");
  });

  it("falls back to defaults when localStorage contains corrupted JSON", () => {
    localStorageMock.setItem(STORAGE_KEY, "not valid json {{{{");
    const cfg = loadConfig();
    expect(cfg.refreshInterval).toBe(300);
  });

  it("falls back to defaults when localStorage contains invalid schema values", () => {
    localStorageMock.setItem(
      STORAGE_KEY,
      JSON.stringify({ refreshInterval: -999, theme: "ultraviolet" })
    );
    const cfg = loadConfig();
    expect(cfg.refreshInterval).toBe(300);
    expect(cfg.theme).toBe("auto");
  });

  it("resets stale defaultTab to 'issues' when the custom tab no longer exists", () => {
    localStorageMock.setItem(
      STORAGE_KEY,
      JSON.stringify({
        defaultTab: "deleted-tab-id",
        customTabs: [{ id: "other-tab", name: "Other", baseType: "issues", orgScope: [], repoScope: [], filterPreset: {}, exclusive: false }],
      })
    );
    const cfg = loadConfig();
    expect(cfg.defaultTab).toBe("issues");
  });

  it("preserves defaultTab when the custom tab still exists", () => {
    localStorageMock.setItem(
      STORAGE_KEY,
      JSON.stringify({
        defaultTab: "my-tab",
        customTabs: [{ id: "my-tab", name: "My Tab", baseType: "issues", orgScope: [], repoScope: [], filterPreset: {}, exclusive: false }],
      })
    );
    const cfg = loadConfig();
    expect(cfg.defaultTab).toBe("my-tab");
  });
});

// ── Extracted config migration fixups (preParseConfigFixups / postParseConfigFixups) ──
// These functions are the reusable migration logic shared by loadConfig() and
// settings-transfer.ts's parseImportFile(). The pre-parse/post-parse split
// relative to ConfigSchema.safeParse() is load-bearing (see their doc comments).
describe("preParseConfigFixups", () => {
  beforeEach(() => {
    localStorageMock.clear();
  });

  it("salvages an invalid theme in place while leaving valid fields untouched", () => {
    const raw = preParseConfigFixups({ theme: "nope", refreshInterval: 120 }) as Record<string, unknown>;
    expect(raw.theme).toBe("auto");
    expect(raw.refreshInterval).toBe(120);
  });

  it("strips a doubled [bot] suffix from tracked user logins", () => {
    const raw = preParseConfigFixups({
      trackedUsers: [{ login: "renovate[bot][bot]" }],
    }) as { trackedUsers: { login: string }[] };
    expect(raw.trackedUsers[0].login).toBe("renovate[bot]");
  });

  it("via loadConfig(): an invalid theme is salvaged (not a total fallback), other fields survive", () => {
    // "all other fields valid" — only theme is invalid. refreshInterval:120 (a
    // non-default) surviving proves the salvage path, not a wholesale fallback to
    // ConfigSchema defaults (which would yield refreshInterval:300).
    localStorageMock.setItem(STORAGE_KEY, JSON.stringify({ theme: "invalid-value", refreshInterval: 120 }));
    const cfg = loadConfig();
    expect(cfg.theme).toBe("auto");
    expect(cfg.refreshInterval).toBe(120);
  });

  it("via loadConfig(): a RAW doubled [bot][bot] login is stripped to a single [bot] and survives parse", () => {
    // Constructed as RAW pre-parse input: a doubled suffix cannot pass safeParse
    // on its own (VALID_TRACKED_LOGIN allows only ONE optional [bot]), so this
    // record would be rejected entirely if the fixup were misplaced post-parse.
    localStorageMock.setItem(
      STORAGE_KEY,
      JSON.stringify({
        trackedUsers: [
          { login: "renovate[bot][bot]", avatarUrl: "https://avatars.githubusercontent.com/u/1", name: null },
        ],
      })
    );
    const cfg = loadConfig();
    expect(cfg.trackedUsers).toHaveLength(1);
    expect(cfg.trackedUsers[0].login).toBe("renovate[bot]");
  });

  it("salvages corrupted patExpiresAt to null without wiping other config fields", () => {
    const raw = preParseConfigFixups({ patExpiresAt: "2026-02-29", refreshInterval: 120 }) as Record<string, unknown>;
    expect(raw.patExpiresAt).toBeNull();
    expect(raw.refreshInterval).toBe(120);

    localStorageMock.setItem(
      STORAGE_KEY,
      JSON.stringify({ patExpiresAt: "not-a-date", refreshInterval: 120, theme: "dark" })
    );
    const cfg = loadConfig();
    expect(cfg.patExpiresAt).toBeNull();
    expect(cfg.refreshInterval).toBe(120);
    expect(cfg.theme).toBe("dark");
  });
});

describe("postParseConfigFixups", () => {
  it("resets a defaultTab referencing a deleted custom tab to the schema default", () => {
    // ConfigSchema itself does NOT reject a defaultTab that names a nonexistent
    // tab (it's just a string), so this fixup must run post-parse.
    const parsed = ConfigSchema.parse({
      defaultTab: "deleted-tab-id",
      customTabs: [
        { id: "other-tab", name: "Other", baseType: "issues", orgScope: [], repoScope: [], filterPreset: {}, exclusive: false },
      ],
    });
    expect(parsed.defaultTab).toBe("deleted-tab-id");
    expect(postParseConfigFixups(parsed).defaultTab).toBe("issues");
  });

  it("preserves a defaultTab that references an existing custom tab", () => {
    const parsed = ConfigSchema.parse({
      defaultTab: "keep-tab",
      customTabs: [
        { id: "keep-tab", name: "Keep", baseType: "issues", orgScope: [], repoScope: [], filterPreset: {}, exclusive: false },
      ],
    });
    expect(postParseConfigFixups(parsed).defaultTab).toBe("keep-tab");
  });

  it("preserves a built-in defaultTab", () => {
    const parsed = ConfigSchema.parse({ defaultTab: "pullRequests" });
    expect(postParseConfigFixups(parsed).defaultTab).toBe("pullRequests");
  });
});

// Tests SolidJS store merge mechanics in isolation (does NOT exercise the real
// updateConfig export — see "updateConfig (real export)" block below for that).
describe("store merge behavior (produce + Object.assign)", () => {
  function makeStore() {
    const [cfg, setCfg] = createStore(ConfigSchema.parse({}));
    const update = (partial: Partial<ReturnType<typeof ConfigSchema.parse>>) => {
      setCfg(produce((draft) => {
        Object.assign(draft, partial);
      }));
    };
    return { cfg, update };
  }

  it("merges top-level fields correctly", () => {
    createRoot((dispose) => {
      const { cfg, update } = makeStore();
      update({ refreshInterval: 600 });
      expect(cfg.refreshInterval).toBe(600);
      expect(cfg.theme).toBe("auto");
      expect(cfg.maxWorkflowsPerRepo).toBe(5);
      dispose();
    });
  });

  it("merges nested notifications object correctly when spread", () => {
    createRoot((dispose) => {
      const { cfg, update } = makeStore();
      update({
        notifications: {
          ...cfg.notifications,
          enabled: true,
        },
      });
      expect(cfg.notifications.enabled).toBe(true);
      expect(cfg.notifications.issues).toBe(true);
      expect(cfg.notifications.pullRequests).toBe(true);
      dispose();
    });
  });

  it("preserves existing fields when updating a single field", () => {
    createRoot((dispose) => {
      const { cfg, update } = makeStore();
      update({ theme: "dark" });
      expect(cfg.theme).toBe("dark");
      expect(cfg.refreshInterval).toBe(300);
      expect(cfg.onboardingComplete).toBe(false);
      dispose();
    });
  });

  it("can update selectedOrgs", () => {
    createRoot((dispose) => {
      const { cfg, update } = makeStore();
      update({ selectedOrgs: ["myorg", "anotherorg"] });
      expect(cfg.selectedOrgs).toEqual(["myorg", "anotherorg"]);
      dispose();
    });
  });

  it("can update onboardingComplete", () => {
    createRoot((dispose) => {
      const { cfg, update } = makeStore();
      update({ onboardingComplete: true });
      expect(cfg.onboardingComplete).toBe(true);
      dispose();
    });
  });
});

describe("updateConfig (real export)", () => {
  // resetConfig() only calls setConfig(defaults) — no reactive effects, safe outside a root
  beforeEach(() => {
    resetConfig();
  });

  it("applies valid partial updates", () => {
    createRoot((dispose) => {
      updateConfig({ hotPollInterval: 60 });
      expect(config.hotPollInterval).toBe(60);
      dispose();
    });
  });

  it("rejects out-of-bounds values without modifying store", () => {
    createRoot((dispose) => {
      updateConfig({ hotPollInterval: 5 }); // below min of 10
      expect(config.hotPollInterval).toBe(30); // unchanged from default
      dispose();
    });
  });

  it("rejects values above max without modifying store", () => {
    createRoot((dispose) => {
      updateConfig({ hotPollInterval: 999 }); // above max of 120
      expect(config.hotPollInterval).toBe(30); // unchanged from default
      dispose();
    });
  });

  it("does nothing when called with empty object", () => {
    createRoot((dispose) => {
      updateConfig({ theme: "dark" });
      updateConfig({});
      expect(config.theme).toBe("dark");
      dispose();
    });
  });

  it("rejects entire update when any field is invalid", () => {
    createRoot((dispose) => {
      updateConfig({ theme: "dark" });
      updateConfig({ theme: "forest", hotPollInterval: 5 }); // hotPollInterval below min
      expect(config.theme).toBe("dark");
      expect(config.hotPollInterval).toBe(30);
      dispose();
    });
  });

  // Structural guard: updating ANY single field must never wipe other fields.
  // Catches Zod v4 .partial().safeParse() default inflation (BUG-001 class).
  it.each([
    ["selectedOrgs", { selectedOrgs: ["new-org"] }],
    ["selectedRepos", { selectedRepos: [{ owner: "x", name: "y", fullName: "x/y" }] }],
    ["upstreamRepos", { upstreamRepos: [{ owner: "u", name: "v", fullName: "u/v" }] }],
    ["trackedUsers", { trackedUsers: [{ login: "bob", avatarUrl: "https://avatars.githubusercontent.com/u/1", name: null, type: "user" as const }] }],
    ["refreshInterval", { refreshInterval: 120 }],
    ["backgroundRefreshInterval", { backgroundRefreshInterval: 900 }],
    ["hotPollInterval", { hotPollInterval: 60 }],
    ["maxWorkflowsPerRepo", { maxWorkflowsPerRepo: 10 }],
    ["maxRunsPerWorkflow", { maxRunsPerWorkflow: 5 }],
    ["notifications", { notifications: { enabled: true, issues: false, pullRequests: true, workflowRuns: false } }],
    ["theme", { theme: "dark" as const }],
    ["viewDensity", { viewDensity: "compact" as const }],
    ["itemsPerPage", { itemsPerPage: 50 }],
    ["defaultTab", { defaultTab: "actions" as const }],
    ["rememberLastTab", { rememberLastTab: false }],
    ["onboardingComplete", { onboardingComplete: true }],
    ["authMethod", { authMethod: "pat" as const }],
    ["patExpiresAt", { patExpiresAt: "2027-06-01" }],
  ])("updating only %s preserves all other fields", (fieldName, patch) => {
    createRoot((dispose) => {
      // Seed config with non-default values for every field
      const seed = {
        selectedOrgs: ["seed-org"],
        selectedRepos: [{ owner: "s", name: "r", fullName: "s/r" }],
        upstreamRepos: [{ owner: "a", name: "b", fullName: "a/b" }],
        trackedUsers: [{ login: "alice", avatarUrl: "https://avatars.githubusercontent.com/u/2", name: "Alice", type: "user" as const }],
        refreshInterval: 600,
        backgroundRefreshInterval: 1800,
        hotPollInterval: 45,
        maxWorkflowsPerRepo: 8,
        maxRunsPerWorkflow: 2,
        notifications: { enabled: true, issues: false, pullRequests: false, workflowRuns: true },
        theme: "dracula" as const,
        viewDensity: "compact" as const,
        itemsPerPage: 50,
        defaultTab: "pullRequests" as const,
        rememberLastTab: false,
        onboardingComplete: true,
        authMethod: "pat" as const,
        patExpiresAt: "2026-12-31",
      };
      updateConfig(seed);

      // Snapshot before the single-field update
      const before = JSON.parse(JSON.stringify(config));

      // Apply the single-field patch
      updateConfig(patch);

      // The patched field should have changed
      expect((config as Record<string, unknown>)[fieldName]).toEqual(
        (patch as Record<string, unknown>)[fieldName]
      );

      // Every OTHER field must be identical to the snapshot
      for (const key of Object.keys(before)) {
        if (key === fieldName) continue;
        // monitoredRepos is pruned when selectedRepos changes — skip the cross-check for that case
        if (fieldName === "selectedRepos" && key === "monitoredRepos") continue;
        expect(
          (config as Record<string, unknown>)[key],
          `updateConfig({ ${fieldName} }) must not change ${key}`
        ).toEqual((before as Record<string, unknown>)[key]);
      }
      dispose();
    });
  });
});

// ── monitoredRepos config schema + setMonitoredRepo (C3) ─────────────────────

describe("ConfigSchema — monitoredRepos", () => {
  it("defaults monitoredRepos to empty array", () => {
    const result = ConfigSchema.parse({});
    expect(result.monitoredRepos).toEqual([]);
  });

  it("accepts valid monitoredRepos", () => {
    const result = ConfigSchema.parse({
      monitoredRepos: [{ owner: "org", name: "repo", fullName: "org/repo" }],
    });
    expect(result.monitoredRepos).toHaveLength(1);
    expect(result.monitoredRepos[0].fullName).toBe("org/repo");
  });
});

describe("updateConfig — monitoredRepos pruning on selectedRepos change", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("prunes monitoredRepos when selectedRepos removes a repo", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [
          { owner: "org", name: "a", fullName: "org/a" },
          { owner: "org", name: "b", fullName: "org/b" },
        ],
        monitoredRepos: [
          { owner: "org", name: "a", fullName: "org/a" },
          { owner: "org", name: "b", fullName: "org/b" },
        ],
      });
      // Remove org/b from selectedRepos
      updateConfig({
        selectedRepos: [{ owner: "org", name: "a", fullName: "org/a" }],
      });
      expect(config.monitoredRepos).toHaveLength(1);
      expect(config.monitoredRepos[0].fullName).toBe("org/a");
      dispose();
    });
  });

  it("does not prune monitoredRepos when selectedRepos is not in the update", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [{ owner: "org", name: "a", fullName: "org/a" }],
        monitoredRepos: [{ owner: "org", name: "a", fullName: "org/a" }],
      });
      // Update theme only
      updateConfig({ theme: "dark" });
      expect(config.monitoredRepos).toHaveLength(1);
      dispose();
    });
  });
});

// ── customTabs orgScope/repoScope pruning on selectedRepos change ───────────
// Same reconciliation bug class as monitoredRepos above: CustomTabModal's
// availableOrgs/availableRepos derive from selectedRepos (not selectedOrgs),
// so a custom tab's scope must be reconciled against selectedRepos, not
// against config.selectedOrgs.

describe("updateConfig — customTabs scope pruning on selectedRepos change", () => {
  beforeEach(() => {
    resetConfig();
  });

  function seedTab() {
    updateConfig({
      selectedRepos: [
        { owner: "org", name: "a", fullName: "org/a" },
        { owner: "org", name: "b", fullName: "org/b" },
        { owner: "other", name: "c", fullName: "other/c" },
      ],
      customTabs: [
        {
          id: "t1", name: "Mixed Scope", baseType: "issues",
          orgScope: ["org"],
          repoScope: [{ owner: "other", name: "c", fullName: "other/c" }],
          filterPreset: {}, exclusive: false,
        },
      ],
    });
  }

  it("prunes repoScope entries whose repo is no longer selected", () => {
    createRoot((dispose) => {
      seedTab();
      updateConfig({
        selectedRepos: [
          { owner: "org", name: "a", fullName: "org/a" },
          { owner: "org", name: "b", fullName: "org/b" },
        ],
      });
      expect(config.customTabs[0].repoScope).toEqual([]);
      // orgScope("org") is untouched — org/a and org/b are both still selected
      expect(config.customTabs[0].orgScope).toEqual(["org"]);
      dispose();
    });
  });

  it("prunes orgScope entries once no selected repo has that owner", () => {
    createRoot((dispose) => {
      seedTab();
      updateConfig({
        selectedRepos: [{ owner: "other", name: "c", fullName: "other/c" }],
      });
      expect(config.customTabs[0].orgScope).toEqual([]);
      // repoScope(other/c) is untouched — still selected
      expect(config.customTabs[0].repoScope).toEqual([
        { owner: "other", name: "c", fullName: "other/c" },
      ]);
      dispose();
    });
  });

  it("matches orgScope against selectedRepos owners case-insensitively", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [{ owner: "Org", name: "a", fullName: "Org/a" }],
        customTabs: [{
          id: "t2", name: "Case Test", baseType: "issues",
          orgScope: ["org"], repoScope: [], filterPreset: {}, exclusive: false,
        }],
      });
      // Re-apply the same selectedRepos (still "Org") — orgScope("org") must survive
      updateConfig({ selectedRepos: [{ owner: "Org", name: "a", fullName: "Org/a" }] });
      expect(config.customTabs[0].orgScope).toEqual(["org"]);
      dispose();
    });
  });

  it("preserves object identity when pruning removes nothing", () => {
    createRoot((dispose) => {
      seedTab();
      const before = config.customTabs[0];
      // selectedRepos changes but every scoped repo/owner survives
      updateConfig({
        selectedRepos: [
          { owner: "org", name: "a", fullName: "org/a" },
          { owner: "org", name: "b", fullName: "org/b" },
          { owner: "other", name: "c", fullName: "other/c" },
          { owner: "extra", name: "d", fullName: "extra/d" },
        ],
      });
      expect(config.customTabs[0]).toBe(before);
      dispose();
    });
  });

  it("does not prune customTabs scope when selectedRepos is not in the update", () => {
    createRoot((dispose) => {
      seedTab();
      updateConfig({ theme: "dark" });
      expect(config.customTabs[0].orgScope).toEqual(["org"]);
      expect(config.customTabs[0].repoScope).toEqual([
        { owner: "other", name: "c", fullName: "other/c" },
      ]);
      dispose();
    });
  });
});

// ── Structural invariant: repo-referencing config fields must reconcile
// against selectedRepos when it shrinks ──────────────────────────────────────
//
// Regression guard for a bug class where a persisted list references repos
// (or orgs derived from repos) but nothing prunes it when selectedRepos
// shrinks — the stale entry then survives forever (see the customTabs scope
// and monitoredRepos fixes above). Add a row to `dependentFields` for every
// NEW config field that stores a repo/org reference derived from
// selectedRepos — a missing row means a future field could reintroduce this
// bug class without any test catching it.
//
// Fields reviewed and confirmed INTENTIONALLY independent (do NOT need a row
// here — they are not derived from selectedRepos):
//   - upstreamRepos: a disjoint category from selectedRepos (repos the user
//     doesn't own), not a value derived from it — see discoverUpstreamRepos.
//   - trackedUsers: references GitHub user logins, not repos/orgs; manually
//     curated via explicit add/remove UI, never auto-merged from a live fetch.
//   - selectedOrgs: reconciled against a live fetchOrgs() result rather than
//     a sibling config field — covered separately in OrgSelector.test.tsx.
//   - dependencies.excludedOrgs / dependencies.excludedRepos: available pool
//     is the union of selectedRepos + upstreamRepos + monitoredRepos, not
//     selectedRepos alone — pruning against selectedRepos shrinkage alone
//     would incorrectly drop valid exclusions for a repo still reachable via
//     the other two. Unlike customTabs.orgScope/repoScope above, this pair is
//     not pruned under the `if ("selectedRepos" in partial)` guard.
describe("updateConfig — structural invariant: repo-referencing fields reconcile with selectedRepos", () => {
  beforeEach(() => {
    resetConfig();
  });

  const STALE_REPO = { owner: "stale", name: "repo", fullName: "stale/repo" };
  const SURVIVING_REPO = { owner: "keep", name: "repo", fullName: "keep/repo" };

  const dependentFields: Array<{ name: string; seed: () => void; getValue: () => unknown }> = [
    {
      name: "monitoredRepos",
      seed: () => updateConfig({
        selectedRepos: [STALE_REPO, SURVIVING_REPO],
        monitoredRepos: [STALE_REPO, SURVIVING_REPO],
      }),
      getValue: () => config.monitoredRepos,
    },
    {
      name: "customTabs[].repoScope",
      seed: () => updateConfig({
        selectedRepos: [STALE_REPO, SURVIVING_REPO],
        customTabs: [{
          id: "dep-repo-scope", name: "T", baseType: "issues",
          orgScope: [], repoScope: [STALE_REPO, SURVIVING_REPO],
          filterPreset: {}, exclusive: false,
        }],
      }),
      getValue: () => config.customTabs[0].repoScope,
    },
    {
      name: "customTabs[].orgScope",
      seed: () => updateConfig({
        selectedRepos: [STALE_REPO, SURVIVING_REPO],
        customTabs: [{
          id: "dep-org-scope", name: "T", baseType: "issues",
          orgScope: [STALE_REPO.owner, SURVIVING_REPO.owner], repoScope: [],
          filterPreset: {}, exclusive: false,
        }],
      }),
      getValue: () => config.customTabs[0].orgScope,
    },
  ];

  it.each(dependentFields.map((f) => [f.name, f] as const))(
    "%s drops references to a repo removed from selectedRepos",
    (_name, field) => {
      createRoot((dispose) => {
        field.seed();
        // Remove STALE_REPO from selectedRepos — every dependent field above
        // referenced it and must no longer contain any trace of it.
        updateConfig({ selectedRepos: [SURVIVING_REPO] });

        const serialized = JSON.stringify(field.getValue());
        expect(serialized).not.toContain(STALE_REPO.owner);
        expect(serialized).toContain(SURVIVING_REPO.owner);
        dispose();
      });
    }
  );

  it("dependencies.excludedOrgs/excludedRepos survive a selectedRepos update that drops a repo still present via upstreamRepos", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [STALE_REPO, SURVIVING_REPO],
        upstreamRepos: [STALE_REPO],
        dependencies: {
          ...config.dependencies,
          excludedOrgs: ["unrelated-org"],
          excludedRepos: [STALE_REPO],
        },
      });

      // STALE_REPO drops out of selectedRepos but remains available via
      // upstreamRepos — its exclusion entries must NOT be pruned, unlike
      // monitoredRepos/customTabs above (see the block comment before this
      // describe for why excludedOrgs/excludedRepos are intentionally exempt).
      updateConfig({ selectedRepos: [SURVIVING_REPO] });

      expect(config.dependencies.excludedRepos).toEqual([STALE_REPO]);
      expect(config.dependencies.excludedOrgs).toEqual(["unrelated-org"]);
      dispose();
    });
  });
});

describe("setMonitoredRepo (C3)", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("adds a repo to monitoredRepos when monitored=true and repo is in selectedRepos", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [{ owner: "org", name: "a", fullName: "org/a" }],
      });
      setMonitoredRepo({ owner: "org", name: "a", fullName: "org/a" }, true);
      expect(config.monitoredRepos).toHaveLength(1);
      expect(config.monitoredRepos[0].fullName).toBe("org/a");
      dispose();
    });
  });

  it("is idempotent — adding same repo twice results in one entry", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [{ owner: "org", name: "a", fullName: "org/a" }],
      });
      setMonitoredRepo({ owner: "org", name: "a", fullName: "org/a" }, true);
      setMonitoredRepo({ owner: "org", name: "a", fullName: "org/a" }, true);
      expect(config.monitoredRepos).toHaveLength(1);
      dispose();
    });
  });

  it("removes a repo from monitoredRepos when monitored=false", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [
          { owner: "org", name: "a", fullName: "org/a" },
          { owner: "org", name: "b", fullName: "org/b" },
        ],
        monitoredRepos: [
          { owner: "org", name: "a", fullName: "org/a" },
          { owner: "org", name: "b", fullName: "org/b" },
        ],
      });
      setMonitoredRepo({ owner: "org", name: "a", fullName: "org/a" }, false);
      expect(config.monitoredRepos).toHaveLength(1);
      expect(config.monitoredRepos[0].fullName).toBe("org/b");
      dispose();
    });
  });

  it("is idempotent — removing non-monitored repo is a no-op", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [{ owner: "org", name: "a", fullName: "org/a" }],
        monitoredRepos: [],
      });
      setMonitoredRepo({ owner: "org", name: "a", fullName: "org/a" }, false);
      expect(config.monitoredRepos).toHaveLength(0);
      dispose();
    });
  });

  it("rejects repo not in selectedRepos — does not add to monitoredRepos", () => {
    createRoot((dispose) => {
      updateConfig({
        selectedRepos: [{ owner: "org", name: "a", fullName: "org/a" }],
      });
      setMonitoredRepo({ owner: "org", name: "notselected", fullName: "org/notselected" }, true);
      expect(config.monitoredRepos).toHaveLength(0);
      dispose();
    });
  });

  it("enforces max 10 monitored repos", () => {
    createRoot((dispose) => {
      const repos = Array.from({ length: 11 }, (_, i) => ({
        owner: "org",
        name: `repo-${i}`,
        fullName: `org/repo-${i}`,
      }));
      updateConfig({ selectedRepos: repos, monitoredRepos: repos.slice(0, 10) });
      // 10 is the max — adding an 11th should be rejected
      setMonitoredRepo(repos[10], true);
      expect(config.monitoredRepos).toHaveLength(10);
      dispose();
    });
  });
});

describe("ConfigSchema — enableTracking", () => {
  it("defaults enableTracking to false", () => {
    const result = ConfigSchema.parse({});
    expect(result.enableTracking).toBe(false);
  });

  it("accepts enableTracking: true", () => {
    const result = ConfigSchema.parse({ enableTracking: true });
    expect(result.enableTracking).toBe(true);
  });

  it("defaultTab accepts 'tracked'", () => {
    const result = ConfigSchema.parse({ defaultTab: "tracked" });
    expect(result.defaultTab).toBe("tracked");
  });

  it("defaultTab rejects empty string", () => {
    expect(() => ConfigSchema.parse({ defaultTab: "" })).toThrow(/defaultTab|Too small|>=1/i);
  });

  it("defaultTab rejects string longer than 50 chars", () => {
    expect(() => ConfigSchema.parse({ defaultTab: "a".repeat(51) })).toThrow(/defaultTab|Too big|<=50/i);
  });

  it("defaultTab accepts custom tab ID strings", () => {
    const result = ConfigSchema.parse({ defaultTab: "abc12345" });
    expect(result.defaultTab).toBe("abc12345");
  });
});

describe("ConfigSchema — monitoredRepos max constraint", () => {
  it("rejects more than 10 monitored repos at schema level", () => {
    const repos = Array.from({ length: 11 }, (_, i) => ({
      owner: "org",
      name: `repo-${i}`,
      fullName: `org/repo-${i}`,
    }));
    const result = ConfigSchema.safeParse({ monitoredRepos: repos });
    expect(result.success).toBe(false);
  });

  it("accepts exactly 10 monitored repos", () => {
    const repos = Array.from({ length: 10 }, (_, i) => ({
      owner: "org",
      name: `repo-${i}`,
      fullName: `org/repo-${i}`,
    }));
    const result = ConfigSchema.safeParse({ monitoredRepos: repos });
    expect(result.success).toBe(true);
  });
});

// ── Custom Tab helpers (addCustomTab, updateCustomTab, removeCustomTab, reorderCustomTab, getCustomTab, isBuiltinTab) ─────

function makeTab(overrides: Partial<CustomTab> = {}): CustomTab {
  return {
    id: "tab-abc123",
    name: "My Tab",
    baseType: "issues",
    orgScope: [],
    repoScope: [],
    filterPreset: {},
    exclusive: false,
    ...overrides,
  };
}

describe("isBuiltinTab", () => {
  it("returns true for 'issues'", () => {
    expect(isBuiltinTab("issues")).toBe(true);
  });

  it("returns true for 'pullRequests'", () => {
    expect(isBuiltinTab("pullRequests")).toBe(true);
  });

  it("returns true for 'actions'", () => {
    expect(isBuiltinTab("actions")).toBe(true);
  });

  it("returns true for 'tracked'", () => {
    expect(isBuiltinTab("tracked")).toBe(true);
  });

  it("returns false for arbitrary string", () => {
    expect(isBuiltinTab("my-custom-tab")).toBe(false);
  });

  it("returns false for empty string", () => {
    expect(isBuiltinTab("")).toBe(false);
  });
});

describe("addCustomTab", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("adds a tab in the happy path", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab());
      expect(config.customTabs).toHaveLength(1);
      expect(config.customTabs[0].id).toBe("tab-abc123");
      expect(config.customTabs[0].name).toBe("My Tab");
      dispose();
    });
  });

  it("rejects adding when at cap of 10 tabs", () => {
    createRoot((dispose) => {
      for (let i = 0; i < 10; i++) {
        addCustomTab(makeTab({ id: `tab-${i}`, name: `Tab ${i}` }));
      }
      expect(config.customTabs).toHaveLength(10);
      addCustomTab(makeTab({ id: "tab-overflow", name: "Overflow" }));
      expect(config.customTabs).toHaveLength(10);
      dispose();
    });
  });

  it("rejects adding a tab with a duplicate ID", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-dup" }));
      addCustomTab(makeTab({ id: "tab-dup", name: "Duplicate" }));
      expect(config.customTabs).toHaveLength(1);
      dispose();
    });
  });

  it("rejects adding a tab with built-in ID 'issues'", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "issues" }));
      expect(config.customTabs).toHaveLength(0);
      dispose();
    });
  });

  it("rejects adding a tab with built-in ID 'tracked'", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tracked" }));
      expect(config.customTabs).toHaveLength(0);
      dispose();
    });
  });

  it("rejects adding a tab with built-in ID 'pullRequests'", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "pullRequests" }));
      expect(config.customTabs).toHaveLength(0);
      dispose();
    });
  });

  it("rejects adding a tab with built-in ID 'actions'", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "actions" }));
      expect(config.customTabs).toHaveLength(0);
      dispose();
    });
  });
});

describe("updateCustomTab", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("updates the name of an existing tab (partial field update)", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-1", name: "Old Name" }));
      updateCustomTab("tab-1", { name: "New Name" });
      expect(config.customTabs[0].name).toBe("New Name");
      expect(config.customTabs[0].baseType).toBe("issues"); // unchanged
      dispose();
    });
  });

  it("updates multiple fields at once", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-1", name: "Old", baseType: "issues" }));
      updateCustomTab("tab-1", { name: "New", baseType: "pullRequests" });
      expect(config.customTabs[0].name).toBe("New");
      expect(config.customTabs[0].baseType).toBe("pullRequests");
      dispose();
    });
  });

  it("is a no-op for a nonexistent tab ID", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-1", name: "Existing" }));
      updateCustomTab("tab-nonexistent", { name: "Ghost" });
      expect(config.customTabs).toHaveLength(1);
      expect(config.customTabs[0].name).toBe("Existing");
      dispose();
    });
  });

  it("ignores id field in updates — tab id remains unchanged", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-orig", name: "Original" }));
      updateCustomTab("tab-orig", { id: "new-id", name: "Renamed" });
      expect(config.customTabs[0].id).toBe("tab-orig");
      expect(config.customTabs[0].name).toBe("Renamed");
      dispose();
    });
  });
});

describe("removeCustomTab", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("removes an existing tab", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-1" }));
      addCustomTab(makeTab({ id: "tab-2", name: "Tab 2" }));
      removeCustomTab("tab-1");
      expect(config.customTabs).toHaveLength(1);
      expect(config.customTabs[0].id).toBe("tab-2");
      dispose();
    });
  });

  it("resets defaultTab to 'issues' when the deleted tab was the default", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-custom" }));
      updateConfig({ defaultTab: "tab-custom" });
      expect(config.defaultTab).toBe("tab-custom");
      removeCustomTab("tab-custom");
      expect(config.defaultTab).toBe("issues");
      dispose();
    });
  });

  it("does not change defaultTab when a different tab is deleted", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-1" }));
      addCustomTab(makeTab({ id: "tab-2", name: "Tab 2" }));
      updateConfig({ defaultTab: "tab-2" });
      removeCustomTab("tab-1");
      expect(config.defaultTab).toBe("tab-2");
      dispose();
    });
  });

  it("is a no-op for a nonexistent tab ID", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-1" }));
      removeCustomTab("tab-nonexistent");
      expect(config.customTabs).toHaveLength(1);
      dispose();
    });
  });

  it("resets viewState.lastActiveTab when it matches the deleted tab", async () => {
    const { viewState, updateViewState } = await import("../../src/app/stores/view");
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-del" }));
      updateViewState({ lastActiveTab: "tab-del" });
      expect(viewState.lastActiveTab).toBe("tab-del");
      removeCustomTab("tab-del");
      expect(viewState.lastActiveTab).toBe("issues");
      dispose();
    });
  });

  it("preserves viewState.lastActiveTab when it does not match the deleted tab", async () => {
    const { viewState, updateViewState } = await import("../../src/app/stores/view");
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-keep" }));
      addCustomTab(makeTab({ id: "tab-other", name: "Other" }));
      updateViewState({ lastActiveTab: "tab-other" });
      removeCustomTab("tab-keep");
      expect(viewState.lastActiveTab).toBe("tab-other");
      dispose();
    });
  });
});

describe("reorderCustomTab", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("moves a tab up by swapping with its predecessor", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-a", name: "A" }));
      addCustomTab(makeTab({ id: "tab-b", name: "B" }));
      addCustomTab(makeTab({ id: "tab-c", name: "C" }));
      reorderCustomTab("tab-b", "up");
      expect(config.customTabs[0].id).toBe("tab-b");
      expect(config.customTabs[1].id).toBe("tab-a");
      expect(config.customTabs[2].id).toBe("tab-c");
      dispose();
    });
  });

  it("moves a tab down by swapping with its successor", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-a", name: "A" }));
      addCustomTab(makeTab({ id: "tab-b", name: "B" }));
      addCustomTab(makeTab({ id: "tab-c", name: "C" }));
      reorderCustomTab("tab-b", "down");
      expect(config.customTabs[0].id).toBe("tab-a");
      expect(config.customTabs[1].id).toBe("tab-c");
      expect(config.customTabs[2].id).toBe("tab-b");
      dispose();
    });
  });

  it("is a no-op when moving the first item up", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-a", name: "A" }));
      addCustomTab(makeTab({ id: "tab-b", name: "B" }));
      reorderCustomTab("tab-a", "up");
      expect(config.customTabs[0].id).toBe("tab-a");
      expect(config.customTabs[1].id).toBe("tab-b");
      dispose();
    });
  });

  it("is a no-op when moving the last item down", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-a", name: "A" }));
      addCustomTab(makeTab({ id: "tab-b", name: "B" }));
      reorderCustomTab("tab-b", "down");
      expect(config.customTabs[0].id).toBe("tab-a");
      expect(config.customTabs[1].id).toBe("tab-b");
      dispose();
    });
  });
});

describe("getCustomTab", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("returns the tab when found by ID", () => {
    createRoot((dispose) => {
      addCustomTab(makeTab({ id: "tab-found", name: "Found" }));
      const result = getCustomTab("tab-found");
      expect(result).toBeDefined();
      expect(result?.name).toBe("Found");
      dispose();
    });
  });

  it("returns undefined for a missing ID", () => {
    createRoot((dispose) => {
      const result = getCustomTab("tab-missing");
      expect(result).toBeUndefined();
      dispose();
    });
  });
});

describe("CustomTabSchema — field validation", () => {
  it("rejects id with spaces", () => {
    expect(CustomTabSchema.safeParse({ id: "bad id", name: "Tab", baseType: "issues" }).success).toBe(false);
  });

  it("rejects id longer than 50 characters", () => {
    expect(CustomTabSchema.safeParse({ id: "a".repeat(51), name: "Tab", baseType: "issues" }).success).toBe(false);
  });

  it("accepts id at max length (50 chars)", () => {
    expect(CustomTabSchema.safeParse({ id: "a".repeat(50), name: "Tab", baseType: "issues" }).success).toBe(true);
  });

  it("rejects empty name", () => {
    expect(CustomTabSchema.safeParse({ id: "tab-valid", name: "", baseType: "issues" }).success).toBe(false);
  });

  it("rejects name longer than 30 characters", () => {
    expect(CustomTabSchema.safeParse({ id: "tab-valid", name: "a".repeat(31), baseType: "issues" }).success).toBe(false);
  });

  it("accepts name at max length (30 chars)", () => {
    expect(CustomTabSchema.safeParse({ id: "tab-valid", name: "a".repeat(30), baseType: "issues" }).success).toBe(true);
  });

  it("rejects orgScope with more than 100 entries", () => {
    expect(CustomTabSchema.safeParse({
      id: "tab-valid", name: "Tab", baseType: "issues",
      orgScope: Array.from({ length: 101 }, (_, i) => `org${i}`),
    }).success).toBe(false);
  });

  it("rejects invalid baseType", () => {
    expect(CustomTabSchema.safeParse({ id: "tab-valid", name: "Tab", baseType: "tracked" }).success).toBe(false);
  });

  it("applies defaults for optional fields", () => {
    const result = CustomTabSchema.safeParse({ id: "tab-valid", name: "Tab", baseType: "pullRequests" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.orgScope).toEqual([]);
      expect(result.data.repoScope).toEqual([]);
      expect(result.data.filterPreset).toEqual({});
      expect(result.data.exclusive).toBe(false);
    }
  });
});

// ── JiraCustomFieldSchema + JiraConfigSchema (comp-3) ────────────────────────

describe("JiraCustomFieldSchema", () => {
  it("accepts valid id and name", () => {
    const result = JiraCustomFieldSchema.safeParse({ id: "customfield_10001", name: "Story Points" });
    expect(result.success).toBe(true);
  });

  it("rejects id with invalid characters", () => {
    const result = JiraCustomFieldSchema.safeParse({ id: "custom field;DROP", name: "Bad" });
    expect(result.success).toBe(false);
  });

  it("rejects id with spaces", () => {
    const result = JiraCustomFieldSchema.safeParse({ id: "custom field", name: "Spaced" });
    expect(result.success).toBe(false);
  });

  it("rejects name exceeding 200 chars", () => {
    const result = JiraCustomFieldSchema.safeParse({ id: "customfield_10001", name: "a".repeat(201) });
    expect(result.success).toBe(false);
  });

  it("accepts name at max length (200 chars)", () => {
    const result = JiraCustomFieldSchema.safeParse({ id: "customfield_10001", name: "a".repeat(200) });
    expect(result.success).toBe(true);
  });
});

describe("JiraConfigSchema — customFields and customScopes", () => {
  it("defaults customFields to empty array", () => {
    const result = JiraConfigSchema.parse({});
    expect(result.customFields).toEqual([]);
  });

  it("defaults customScopes to empty array", () => {
    const result = JiraConfigSchema.parse({});
    expect(result.customScopes).toEqual([]);
  });

  it("accepts exactly 10 customFields", () => {
    const fields = Array.from({ length: 10 }, (_, i) => ({ id: `customfield_${i}`, name: `Field ${i}` }));
    const result = JiraConfigSchema.safeParse({ customFields: fields });
    expect(result.success).toBe(true);
  });

  it("rejects more than 10 customFields", () => {
    const fields = Array.from({ length: 11 }, (_, i) => ({ id: `customfield_${i}`, name: `Field ${i}` }));
    const result = JiraConfigSchema.safeParse({ customFields: fields });
    expect(result.success).toBe(false);
  });

  it("accepts exactly 20 customScopes", () => {
    const scopes = Array.from({ length: 20 }, (_, i) => ({ id: `customfield_${i}`, name: `Scope ${i}` }));
    const result = JiraConfigSchema.safeParse({ customScopes: scopes });
    expect(result.success).toBe(true);
  });

  it("rejects more than 20 customScopes", () => {
    const scopes = Array.from({ length: 21 }, (_, i) => ({ id: `customfield_${i}`, name: `Scope ${i}` }));
    const result = JiraConfigSchema.safeParse({ customScopes: scopes });
    expect(result.success).toBe(false);
  });
});

describe("JiraFiltersSchema — scope field", () => {
  it("parses 'assigned' (built-in scope)", () => {
    const result = JiraFiltersSchema.safeParse({ scope: "assigned" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.scope).toBe("assigned");
  });

  it("parses 'reported' (built-in scope)", () => {
    const result = JiraFiltersSchema.safeParse({ scope: "reported" });
    expect(result.success).toBe(true);
  });

  it("parses 'customfield_10001' (custom field ID via string fallback)", () => {
    const result = JiraFiltersSchema.safeParse({ scope: "customfield_10001" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.scope).toBe("customfield_10001");
  });

  it("rejects 'custom field;DROP' (invalid chars in string fallback)", () => {
    const result = JiraFiltersSchema.safeParse({ scope: "custom field;DROP" });
    expect(result.success).toBe(false);
  });

  it("rejects scope with spaces", () => {
    const result = JiraFiltersSchema.safeParse({ scope: "my scope" });
    expect(result.success).toBe(false);
  });

  it("defaults scope to 'assigned' when not provided", () => {
    const result = JiraFiltersSchema.parse({});
    expect(result.scope).toBe("assigned");
  });
});

describe("updateJiraCustomFields", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("stores fields in config.jira.customFields", () => {
    createRoot((dispose) => {
      updateJiraCustomFields([{ id: "customfield_10001", name: "Story Points" }]);
      expect(config.jira.customFields).toHaveLength(1);
      expect(config.jira.customFields[0].id).toBe("customfield_10001");
      dispose();
    });
  });

  it("updates config.jira.customFields in the store", () => {
    createRoot((dispose) => {
      updateJiraCustomFields([{ id: "customfield_10001", name: "Story Points" }]);
      expect(config.jira.customFields[0].name).toBe("Story Points");
      dispose();
    });
  });

  it("caps at 10 fields (slices excess)", () => {
    createRoot((dispose) => {
      const fields = Array.from({ length: 15 }, (_, i) => ({ id: `customfield_${i}`, name: `F${i}` }));
      updateJiraCustomFields(fields);
      expect(config.jira.customFields).toHaveLength(10);
      dispose();
    });
  });
});

describe("updateJiraCustomScopes", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("stores scopes in config.jira.customScopes", () => {
    createRoot((dispose) => {
      updateJiraCustomScopes([{ id: "customfield_10002", name: "Assignee" }]);
      expect(config.jira.customScopes).toHaveLength(1);
      expect(config.jira.customScopes[0].id).toBe("customfield_10002");
      dispose();
    });
  });

  it("updates config.jira.customScopes in the store", () => {
    createRoot((dispose) => {
      updateJiraCustomScopes([{ id: "customfield_10002", name: "Assignee" }]);
      expect(config.jira.customScopes[0].name).toBe("Assignee");
      dispose();
    });
  });

  it("caps at 20 scopes (slices excess)", () => {
    createRoot((dispose) => {
      const scopes = Array.from({ length: 25 }, (_, i) => ({ id: `customfield_${i}`, name: `S${i}` }));
      updateJiraCustomScopes(scopes);
      expect(config.jira.customScopes).toHaveLength(20);
      dispose();
    });
  });
});

describe("clearJiraAuth — preserves customFields and customScopes", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("preserves customFields across clearJiraAuth", () => {
    createRoot((dispose) => {
      updateJiraCustomFields([{ id: "customfield_10001", name: "Story Points" }]);
      clearJiraAuth();
      expect(config.jira.customFields).toHaveLength(1);
      expect(config.jira.customFields[0].id).toBe("customfield_10001");
      dispose();
    });
  });

  it("preserves customScopes across clearJiraAuth", () => {
    createRoot((dispose) => {
      updateJiraCustomScopes([{ id: "customfield_10002", name: "Assignee" }]);
      clearJiraAuth();
      expect(config.jira.customScopes).toHaveLength(1);
      expect(config.jira.customScopes[0].id).toBe("customfield_10002");
      dispose();
    });
  });

  it("preserves enabled, authMethod, cloudId, siteUrl, siteName, email, expandIssueDetails, customFields, and customScopes across clearJiraAuth", () => {
    createRoot((dispose) => {
      updateJiraConfig({
        enabled: true,
        authMethod: "token",
        cloudId: "cloud-123",
        siteUrl: "https://acme.atlassian.net",
        siteName: "Acme",
        email: "dev@acme.com",
        expandIssueDetails: true,
      });
      updateJiraCustomFields([{ id: "customfield_10001", name: "Story Points" }]);
      updateJiraCustomScopes([{ id: "customfield_10002", name: "Assignee" }]);
      clearJiraAuth();
      expect(config.jira.enabled).toBe(true);
      expect(config.jira.authMethod).toBe("token");
      expect(config.jira.cloudId).toBe("cloud-123");
      expect(config.jira.siteUrl).toBe("https://acme.atlassian.net");
      expect(config.jira.siteName).toBe("Acme");
      expect(config.jira.email).toBe("dev@acme.com");
      expect(config.jira.expandIssueDetails).toBe(true);
      expect(config.jira.customFields).toHaveLength(1);
      expect(config.jira.customScopes).toHaveLength(1);
      dispose();
    });
  });
});

describe("clearJiraConfigFull — wipes all Jira config", () => {
  beforeEach(() => {
    resetConfig();
  });

  it("wipes customFields", () => {
    createRoot((dispose) => {
      updateJiraCustomFields([{ id: "customfield_10001", name: "Story Points" }]);
      clearJiraConfigFull();
      expect(config.jira.customFields).toEqual([]);
      dispose();
    });
  });

  it("wipes customScopes", () => {
    createRoot((dispose) => {
      updateJiraCustomScopes([{ id: "customfield_10002", name: "Assignee" }]);
      clearJiraConfigFull();
      expect(config.jira.customScopes).toEqual([]);
      dispose();
    });
  });

  it("wipes all Jira config fields including auth fields", () => {
    createRoot((dispose) => {
      updateJiraCustomFields([{ id: "customfield_10001", name: "Story Points" }]);
      clearJiraConfigFull();
      expect(config.jira.enabled).toBe(false);
      expect(config.jira.customFields).toEqual([]);
      expect(config.jira.customScopes).toEqual([]);
      expect(config.jira.cloudId).toBeUndefined();
      dispose();
    });
  });
});

describe("flushConfigPersistence", () => {
  beforeEach(() => {
    localStorageMock.clear();
    resetConfig();
    resetNotificationState();
  });

  it("cancels pending 200ms debounce timer and writes config synchronously once", () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(localStorageMock, "setItem");
    try {
      let dispose!: () => void;
      createRoot((d) => {
        dispose = d;
        initConfigPersistence();
      });

      updateConfig({ theme: "dracula" });
      setItemSpy.mockClear();

      flushConfigPersistence();
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("dracula");

      // Advancing past 200ms should not fire a second debounced write
      vi.advanceTimersByTime(300);
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      dispose();
    } finally {
      setItemSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not overwrite a newer config another tab saved when this tab has no changes of its own", () => {
    // Establish this tab's baseline: its own config is what it last wrote.
    updateConfig({ theme: "forest" });
    flushConfigPersistence();

    // Another tab saves a different config for the same key.
    const otherTabJson = JSON.stringify({ ...config, theme: "dracula" });
    localStorageMock.setItem(STORAGE_KEY, otherTabJson);

    const setItemSpy = vi.spyOn(localStorageMock, "setItem");
    try {
      // This tab only reloads (e.g. for an update) without having changed anything.
      flushConfigPersistence();
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(localStorageMock.getItem(STORAGE_KEY)).toBe(otherTabJson);

      // Once this tab changes its config, the flush writes it.
      updateConfig({ theme: "nord" });
      flushConfigPersistence();
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("nord");
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("writes on flush after resetConfig + removeItem + updateConfig even when the config matches what this tab last wrote", () => {
    // Establish baseline with authMethod: "pat" and default settings
    updateConfig({ authMethod: "pat" });
    flushConfigPersistence();
    expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").authMethod).toBe("pat");

    // Simulate identity switch in setAuthFromPat: resetConfig -> removeItem -> updateConfig({ authMethod: "pat" })
    resetConfig();
    localStorageMock.removeItem(STORAGE_KEY);
    updateConfig({ authMethod: "pat" });

    // resetConfig() forces the next write to replace the whole stored config, so the
    // flush must write even though nothing differs from this tab's last write.
    flushConfigPersistence();
    expect(localStorageMock.getItem(STORAGE_KEY)).not.toBeNull();
    expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").authMethod).toBe("pat");
  });

  it("does not synchronously flush a stale pending write on intermediate mutations while initConfigPersistence is active, and schedules a debounced write when resetConfig matches in-memory state", () => {
    vi.useFakeTimers();
    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      initConfigPersistence();
    });
    const setItemSpy = vi.spyOn(localStorageMock, "setItem");
    try {
      // Mutate within the 200ms mount debounce window: effect re-run must NOT flush the stale initial pending write synchronously
      setItemSpy.mockClear();
      updateConfig({ theme: "dracula" });
      expect(setItemSpy).not.toHaveBeenCalled();

      // Settle the 200ms debounce
      vi.advanceTimersByTime(250);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("dracula");

      // Reset to defaults and let it settle
      resetConfig();
      vi.advanceTimersByTime(250);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("auto");

      // Another tab writes theme: "nord" while this tab is already at defaults in memory.
      // Calling resetConfig() again must still schedule a debounced write via persistTrigger.
      localStorageMock.setItem(STORAGE_KEY, JSON.stringify({ ...config, theme: "nord" }));
      resetConfig();
      vi.advanceTimersByTime(250);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("auto");
    } finally {
      setItemSpy.mockRestore();
      dispose();
      vi.useRealTimers();
    }
  });

  it("catches localStorage quota errors and pushes localStorage:config warning notification without throwing", () => {
    updateConfig({ theme: "forest" });
    const setItemSpy = vi.spyOn(localStorageMock, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });
    try {
      expect(() => flushConfigPersistence()).not.toThrow();
      const notifications = getNotifications();
      expect(notifications.some((n) => n.source === "localStorage:config")).toBe(true);
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("keeps a change pending after a failed write and writes it on the next flush", () => {
    // Settle the full overwrite queued by beforeEach's resetConfig() so the next write is per-key.
    flushConfigPersistence();
    expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("auto");

    updateConfig({ theme: "forest" });
    const setItemSpy = vi.spyOn(localStorageMock, "setItem").mockImplementationOnce(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });
    try {
      flushConfigPersistence();
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("auto");

      // The failed write must not have been recorded as saved, so this flush retries it.
      flushConfigPersistence();
      expect(setItemSpy).toHaveBeenCalledTimes(2);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("forest");
    } finally {
      setItemSpy.mockRestore();
    }
  });
});

describe("config persistence — cross-tab sync and per-key writes", () => {
  beforeEach(() => {
    localStorageMock.clear();
    resetConfig();
    resetNotificationState();
  });

  function dispatchConfigStorage(newValue: string | null): void {
    window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue }));
  }

  // Hosts initConfigPersistence() in a root with fake timers; the root is always disposed so
  // its storage listener and effect never outlive the test.
  function withConfigPersistence(fn: () => void): void {
    vi.useFakeTimers();
    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      initConfigPersistence();
    });
    try {
      fn();
    } finally {
      dispose();
      vi.useRealTimers();
    }
  }

  function configWith(overrides: Record<string, unknown>): string {
    return JSON.stringify({ ...JSON.parse(JSON.stringify(config)), ...overrides });
  }

  it("flushes a pending debounced write synchronously on disposal, and a later flush does not write again", () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(localStorageMock, "setItem");
    let dispose!: () => void;
    try {
      createRoot((d) => {
        dispose = d;
        initConfigPersistence();
      });
      updateConfig({ theme: "dracula" });
      expect(setItemSpy).not.toHaveBeenCalled();

      // Dispose before the 200ms debounce timer fires.
      dispose();
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").theme).toBe("dracula");

      flushConfigPersistence();
      vi.advanceTimersByTime(300);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
    } finally {
      setItemSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("applies another tab's config write to the live store without writing it back", () => {
    withConfigPersistence(() => {
      const otherTabJson = configWith({ theme: "dracula", refreshInterval: 120 });
      localStorageMock.setItem(STORAGE_KEY, otherTabJson);
      const setItemSpy = vi.spyOn(localStorageMock, "setItem");
      try {
        dispatchConfigStorage(otherTabJson);
        expect(config.theme).toBe("dracula");
        expect(config.refreshInterval).toBe(120);

        vi.advanceTimersByTime(250);
        flushConfigPersistence();
        expect(setItemSpy).not.toHaveBeenCalled();
        expect(localStorageMock.getItem(STORAGE_KEY)).toBe(otherTabJson);
      } finally {
        setItemSpy.mockRestore();
      }
    });
  });

  it("keeps this tab's pending change to a key when another tab writes a different value, and writes it on top", () => {
    withConfigPersistence(() => {
      updateConfig({ theme: "forest" });
      const otherTabJson = configWith({ theme: "dracula", refreshInterval: 120 });
      localStorageMock.setItem(STORAGE_KEY, otherTabJson);

      dispatchConfigStorage(otherTabJson);
      expect(config.theme).toBe("forest");
      expect(config.refreshInterval).toBe(120);

      vi.advanceTimersByTime(250);
      const onDisk = JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}");
      expect(onDisk.theme).toBe("forest");
      expect(onDisk.refreshInterval).toBe(120);
    });
  });

  it("only writes the keys this tab changed and never reverts another tab's value on a later write", () => {
    updateConfig({ theme: "forest" });
    flushConfigPersistence();
    localStorageMock.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}"), refreshInterval: 120 }),
    );

    updateConfig({ itemsPerPage: 50 });
    flushConfigPersistence();
    let onDisk = JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}");
    expect(onDisk).toMatchObject({ theme: "forest", itemsPerPage: 50, refreshInterval: 120 });

    // A second write from this tab, which never saw the other tab's refreshInterval, must not revert it.
    updateConfig({ viewDensity: "compact" });
    flushConfigPersistence();
    onDisk = JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}");
    expect(onDisk).toMatchObject({ viewDensity: "compact", itemsPerPage: 50, refreshInterval: 120 });
  });

  it("adopts a config another tab saved between module load and initConfigPersistence(), without writing", () => {
    localStorageMock.setItem(STORAGE_KEY, configWith({ theme: "dracula" }));
    const setItemSpy = vi.spyOn(localStorageMock, "setItem");
    try {
      withConfigPersistence(() => {
        expect(config.theme).toBe("dracula");
        vi.advanceTimersByTime(250);
        expect(setItemSpy).not.toHaveBeenCalled();
      });
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("ignores removal, malformed, and non-object storage events, and drops individually invalid fields", () => {
    withConfigPersistence(() => {
      dispatchConfigStorage(null);
      dispatchConfigStorage("{not valid json");
      dispatchConfigStorage("[1,2,3]");
      dispatchConfigStorage(JSON.stringify({ theme: "dracula", refreshInterval: 99999, futureKey: true }));
      expect(config.theme).toBe("dracula");
      expect(config.refreshInterval).toBe(300);
      expect("futureKey" in config).toBe(false);
    });
  });

  it("ignores another tab's write while a resetConfig() is waiting to be written, then fully overwrites it", () => {
    withConfigPersistence(() => {
      updateConfig({ selectedOrgs: ["mine"] });
      vi.advanceTimersByTime(250);

      resetConfig();
      const otherTabJson = configWith({ selectedOrgs: ["other-identity-org"] });
      localStorageMock.setItem(STORAGE_KEY, otherTabJson);
      dispatchConfigStorage(otherTabJson);
      expect(config.selectedOrgs).toEqual([]);

      vi.advanceTimersByTime(250);
      expect(JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}").selectedOrgs).toEqual([]);
    });
  });

  afterEach(() => {
    _resetVersionStateForTests();
  });

  function readDisk(): Record<string, unknown> {
    return JSON.parse(localStorageMock.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
  }

  function configSnapshot(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
  }

  function throwQuotaError(): never {
    throw new DOMException("QuotaExceededError", "QuotaExceededError");
  }

  const REPO_A = { owner: "alpha", name: "a", fullName: "alpha/a" };
  const REPO_B = { owner: "beta", name: "b", fullName: "beta/b" };

  it("keeps a resetConfig() full overwrite pending after a failed write, ignoring other tabs until it lands", () => {
    withConfigPersistence(() => {
      updateConfig({ selectedOrgs: ["mine"] });
      vi.advanceTimersByTime(250);

      resetConfig();
      const setItemSpy = vi.spyOn(localStorageMock, "setItem").mockImplementationOnce(throwQuotaError);
      try {
        flushConfigPersistence();
        expect(setItemSpy).toHaveBeenCalledTimes(1);
        expect(readDisk().selectedOrgs).toEqual(["mine"]);

        const otherTabJson = configWith({ selectedOrgs: ["other"], refreshInterval: 120 });
        localStorageMock.setItem(STORAGE_KEY, otherTabJson);
        dispatchConfigStorage(otherTabJson);
        expect(config.selectedOrgs).toEqual([]);
        expect(config.refreshInterval).toBe(300);

        flushConfigPersistence();
        expect(readDisk()).toEqual(JSON.parse(JSON.stringify(ConfigSchema.parse({}))));
      } finally {
        setItemSpy.mockRestore();
      }
    });
  });

  it("an import that requests a full overwrite replaces a divergent on-disk value that memory and the last save already match", () => {
    withConfigPersistence(() => {
      vi.advanceTimersByTime(250); // settle this tab's boot write (refreshInterval 300)
      localStorageMock.setItem(STORAGE_KEY, configWith({ refreshInterval: 120 }));

      requestConfigFullOverwrite();
      setConfig(ConfigSchema.parse({ refreshInterval: 300 }));
      flushConfigPersistence();

      expect(readDisk().refreshInterval).toBe(300);
    });
  });

  it("ignores another tab's write that arrives after a full-overwrite import but before its debounced write", () => {
    withConfigPersistence(() => {
      vi.advanceTimersByTime(250);

      requestConfigFullOverwrite();
      setConfig(ConfigSchema.parse({ refreshInterval: 300, theme: "forest" }));
      const otherTabJson = configWith({ refreshInterval: 120 });
      localStorageMock.setItem(STORAGE_KEY, otherTabJson);
      dispatchConfigStorage(otherTabJson);
      expect(config.refreshInterval).toBe(300);

      vi.advanceTimersByTime(250);
      expect(readDisk()).toMatchObject({ refreshInterval: 300, theme: "forest" });
    });
  });

  it("schedules the full-overwrite write for an import identical to memory, so another tab's write is not ignored indefinitely", () => {
    withConfigPersistence(() => {
      vi.advanceTimersByTime(250);

      requestConfigFullOverwrite();
      setConfig(ConfigSchema.parse({ refreshInterval: 300 }));
      const otherTabJson = configWith({ refreshInterval: 120 });
      localStorageMock.setItem(STORAGE_KEY, otherTabJson);
      dispatchConfigStorage(otherTabJson);
      expect(config.refreshInterval).toBe(300);

      vi.advanceTimersByTime(250);
      expect(readDisk().refreshInterval).toBe(300);
    });
  });

  it("drops unknown keys and a literal __proto__ key from the on-disk blob when writing", () => {
    withConfigPersistence(() => {
      vi.advanceTimersByTime(250);
      // A literal "__proto__" key spliced in at the JSON-text level, which JSON.parse turns
      // into an own property (an object literal would set the prototype instead).
      const tainted = configWith({ futureKey: "should not survive" }).slice(0, -1) + ',"__proto__":{"polluted":true}}';
      localStorageMock.setItem(STORAGE_KEY, tainted);

      updateConfig({ theme: "forest" });
      vi.advanceTimersByTime(250);

      const onDisk = readDisk();
      expect(onDisk.theme).toBe("forest");
      expect(Object.hasOwn(onDisk, "futureKey")).toBe(false);
      expect(Object.hasOwn(onDisk, "__proto__")).toBe(false);
      expect(Object.getPrototypeOf({})).not.toHaveProperty("polluted");
    });
  });

  it("replaces an invalid on-disk value with this tab's value when writing", () => {
    withConfigPersistence(() => {
      updateConfig({ itemsPerPage: 50 });
      vi.advanceTimersByTime(250);
      localStorageMock.setItem(STORAGE_KEY, configWith({ itemsPerPage: 5, refreshInterval: "fast" }));

      updateConfig({ theme: "forest" });
      vi.advanceTimersByTime(250);

      expect(readDisk()).toMatchObject({ theme: "forest", itemsPerPage: 50, refreshInterval: 300 });
    });
  });

  it("writes this tab's value for a key missing from the on-disk blob even though it has not changed", () => {
    withConfigPersistence(() => {
      updateConfig({ itemsPerPage: 50 });
      vi.advanceTimersByTime(250);
      const stale = readDisk();
      delete stale.itemsPerPage;
      localStorageMock.setItem(STORAGE_KEY, JSON.stringify(stale));

      updateConfig({ theme: "forest" });
      vi.advanceTimersByTime(250);

      expect(readDisk()).toMatchObject({ theme: "forest", itemsPerPage: 50 });
    });
  });

  it.each([
    ["malformed JSON", "{not valid json"],
    ["a JSON array", "[1,2,3]"],
  ])("writes the full snapshot when the on-disk blob is %s", (_label, raw) => {
    withConfigPersistence(() => {
      updateConfig({ itemsPerPage: 50 });
      vi.advanceTimersByTime(250);
      localStorageMock.setItem(STORAGE_KEY, raw);

      updateConfig({ theme: "forest" });
      vi.advanceTimersByTime(250);

      const onDisk = readDisk();
      expect(onDisk).toEqual(configSnapshot());
      expect(onDisk).toMatchObject({ theme: "forest", itemsPerPage: 50, refreshInterval: 300 });
    });
  });

  it("repairs a stored defaultTab naming a deleted custom tab on startup and writes the repair", () => {
    localStorageMock.setItem(STORAGE_KEY, JSON.stringify({ defaultTab: "deleted-tab-id", customTabs: [] }));
    setConfig(loadConfig());
    withConfigPersistence(() => {
      expect(config.defaultTab).toBe("issues");
      vi.advanceTimersByTime(250);
      expect(readDisk().defaultTab).toBe("issues");
    });
  });

  it("salvages the valid keys of a stored config whose blob fails whole-schema validation", () => {
    localStorageMock.setItem(STORAGE_KEY, JSON.stringify({ refreshInterval: -999, itemsPerPage: 50 }));
    // loadConfig() rejects the whole blob, so the store starts from defaults.
    setConfig(loadConfig());
    expect(config.itemsPerPage).toBe(25);
    withConfigPersistence(() => {
      expect(config.itemsPerPage).toBe(50);
      expect(config.refreshInterval).toBe(300);
      vi.advanceTimersByTime(250);
      expect(readDisk()).toMatchObject({ itemsPerPage: 50, refreshInterval: 300 });
    });
  });

  it("keeps monitored repos and custom-tab scopes within the selected repos after adopting another tab's values", () => {
    withConfigPersistence(() => {
      updateConfig({
        selectedRepos: [REPO_A, REPO_B],
        monitoredRepos: [REPO_A],
        customTabs: [makeTab({ id: "scoped", orgScope: ["alpha", "beta"], repoScope: [REPO_A, REPO_B] })],
      });
      vi.advanceTimersByTime(250);

      const otherTabJson = configWith({ selectedRepos: [REPO_A], monitoredRepos: [REPO_A, REPO_B] });
      localStorageMock.setItem(STORAGE_KEY, otherTabJson);
      dispatchConfigStorage(otherTabJson);

      expect(config.selectedRepos).toEqual([REPO_A]);
      expect(config.monitoredRepos).toEqual([REPO_A]);
      expect(config.customTabs[0].orgScope).toEqual(["alpha"]);
      expect(config.customTabs[0].repoScope).toEqual([REPO_A]);

      // The repaired values differ from what was adopted, so they are written back.
      vi.advanceTimersByTime(250);
      const onDisk = readDisk() as { selectedRepos: unknown; monitoredRepos: unknown; customTabs: CustomTab[] };
      expect(onDisk.selectedRepos).toEqual([REPO_A]);
      expect(onDisk.monitoredRepos).toEqual([REPO_A]);
      expect(onDisk.customTabs[0].orgScope).toEqual(["alpha"]);
      expect(onDisk.customTabs[0].repoScope).toEqual([REPO_A]);
    });
  });

  it("falls back to the issues tab when an adopted defaultTab or customTabs leaves defaultTab naming a missing tab", () => {
    withConfigPersistence(() => {
      updateConfig({ customTabs: [makeTab({ id: "mine" })], defaultTab: "mine" });
      vi.advanceTimersByTime(250);

      dispatchConfigStorage(configWith({ defaultTab: "ghost" }));
      expect(config.defaultTab).toBe("issues");
      vi.advanceTimersByTime(250);
      expect(readDisk().defaultTab).toBe("issues");

      updateConfig({ defaultTab: "mine" });
      vi.advanceTimersByTime(250);
      dispatchConfigStorage(configWith({ customTabs: [] }));
      expect(config.customTabs).toEqual([]);
      expect(config.defaultTab).toBe("issues");
    });
  });

  it("neither writes nor adopts while the stored schema is stale, then writes the pending change once it clears", () => {
    withConfigPersistence(() => {
      vi.advanceTimersByTime(250);
      _setSchemaStaleForTests(true);
      const setItemSpy = vi.spyOn(localStorageMock, "setItem");
      try {
        updateConfig({ theme: "forest" });
        vi.advanceTimersByTime(250);
        flushConfigPersistence();
        expect(setItemSpy).not.toHaveBeenCalled();

        dispatchConfigStorage(configWith({ refreshInterval: 120 }));
        expect(config.refreshInterval).toBe(300);

        _setSchemaStaleForTests(false);
        flushConfigPersistence();
        expect(setItemSpy).toHaveBeenCalledTimes(1);
        expect(readDisk()).toMatchObject({ theme: "forest", refreshInterval: 300 });
      } finally {
        setItemSpy.mockRestore();
        _setSchemaStaleForTests(false);
      }
    });
  });

  it("discardPendingConfigPersistence() drops this tab's unsaved change so it is never written", () => {
    withConfigPersistence(() => {
      vi.advanceTimersByTime(250);
      const setItemSpy = vi.spyOn(localStorageMock, "setItem");
      try {
        updateConfig({ theme: "forest" });
        discardPendingConfigPersistence();
        vi.advanceTimersByTime(250);
        flushConfigPersistence();
        expect(setItemSpy).not.toHaveBeenCalled();
        expect(readDisk().theme).toBe("auto");
      } finally {
        setItemSpy.mockRestore();
      }
    });
  });
});
