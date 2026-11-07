import { createStore, produce } from "solid-js/store";
import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { pushNotification } from "../lib/errors";
import { viewState, updateViewState } from "./view";
import { ConfigSchema, type RepoRefSchema, THEME_OPTIONS, BUILTIN_TAB_IDS, CustomTabSchema } from "../../shared/schemas";
import type { Config, ThemeId, CustomTab, JiraConfig, JiraCustomField } from "../../shared/schemas";
import * as z from "zod/mini";

// ── Re-exports from shared/schemas (backward compat for existing importers) ───
export {
  ConfigSchema, RepoRefSchema, TrackedUserSchema, THEME_OPTIONS,
  CustomTabSchema, BUILTIN_TAB_IDS, isBuiltinTab, isActionsBasedTab, isTabUnscoped,
  type Config, type TrackedUser, type ThemeId, type CustomTab, type BuiltinTabId,
  type JiraConfig,
} from "../../shared/schemas";

export const CONFIG_STORAGE_KEY = "github-tracker:config";

// ── Browser-only theme helpers ────────────────────────────────────────────────
// These use window.matchMedia and must stay in the browser layer.
export const DARK_THEMES: ReadonlySet<string> = new Set(["dim", "dracula", "dark", "forest"]);
export const AUTO_LIGHT_THEME = "corporate" as const;
export const AUTO_DARK_THEME = "dim" as const;

export function resolveTheme(theme: ThemeId): string {
  if (theme !== "auto") return theme;
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  return prefersDark ? AUTO_DARK_THEME : AUTO_LIGHT_THEME;
}

/**
 * Migrations applied to RAW (unvalidated) config data BEFORE
 * `ConfigSchema.safeParse()`. BOTH fixups here MUST run pre-parse — the split
 * relative to `safeParse` is load-bearing:
 *  - Invalid-`theme` reset: a bad `theme` value would otherwise fail the whole
 *    parse for an otherwise-valid config; salvaging it to `"auto"` first lets
 *    the rest of the record survive validation.
 *  - Tracked-user `[bot]`-suffix stripping: `VALID_TRACKED_LOGIN` rejects a
 *    doubled `"renovate[bot][bot]"` suffix, so a post-parse fixup would never
 *    run for that input (the record would already be rejected). Stripping the
 *    suffix pre-parse is the only way to self-heal it.
 * Shared by `loadConfig()` and `parseImportFile()` (src/app/lib/settings-transfer.ts).
 */
export function preParseConfigFixups(raw: unknown): unknown {
  if (raw && typeof raw === "object" && "theme" in raw) {
    if (!THEME_OPTIONS.includes((raw as Record<string, unknown>).theme as typeof THEME_OPTIONS[number])) {
      (raw as Record<string, unknown>).theme = "auto";
    }
  }
  if (raw && typeof raw === "object" && "patExpiresAt" in raw) {
    const rawExpiry = (raw as Record<string, unknown>).patExpiresAt;
    if (rawExpiry !== null && !z.iso.date().safeParse(rawExpiry).success) {
      (raw as Record<string, unknown>).patExpiresAt = null;
    }
  }
  // Migrate tracked user logins: strip [bot] suffix from stored logins.
  // handleTrackBot now stores base names only, but pre-migration data may
  // have "renovate[bot]" which causes a doubled "renovate[bot][bot]" variant.
  if (raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).trackedUsers)) {
    const users = (raw as Record<string, unknown>).trackedUsers as { login?: string }[];
    for (const u of users) {
      if (typeof u.login === "string" && /\[bot\]$/i.test(u.login)) {
        u.login = u.login.replace(/\[bot\]$/i, "");
      }
    }
  }
  return raw;
}

/**
 * Migration applied to a validated Config AFTER `ConfigSchema.safeParse()`.
 * Only the stale-`defaultTab` cleanup belongs here — it needs the parsed
 * `customTabs` array to check against.
 * Shared by `loadConfig()` and `parseImportFile()` (src/app/lib/settings-transfer.ts).
 */
export function postParseConfigFixups(config: Config): Config {
  const validTabIds = new Set<string>([...BUILTIN_TAB_IDS, ...config.customTabs.map((t) => t.id)]);
  if (!validTabIds.has(config.defaultTab)) {
    return { ...config, defaultTab: "issues" };
  }
  return config;
}

export function loadConfig(): Config {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw === null) return ConfigSchema.parse({});
    const parsed = preParseConfigFixups(JSON.parse(raw) as unknown);
    const result = ConfigSchema.safeParse(parsed);
    if (result.success) {
      return postParseConfigFixups(result.data);
    }
    return ConfigSchema.parse({});
  } catch {
    return ConfigSchema.parse({});
  }
}

const [config, _setConfig] = createStore<Config>(loadConfig());
let configDirty = false;
const [persistTrigger, setPersistTrigger] = createSignal(0);

export { config };

export const setConfig: typeof _setConfig = (...args: unknown[]) => {
  const result = (_setConfig as (...a: unknown[]) => unknown)(...args);
  configDirty = true;
  setPersistTrigger((n) => n + 1);
  return result;
};

export function updateConfig(partial: Partial<Config>): void {
  const validated = z.partial(ConfigSchema).safeParse(partial);
  if (!validated.success) return;
  // Only merge keys the caller actually provided: Zod .partial().safeParse()
  // still applies per-field .default() values for absent keys, inflating
  // validated.data with defaults that would overwrite live state.
  const filtered = Object.fromEntries(
    (Object.keys(partial) as (keyof Config)[]).map((k) => [k, validated.data[k]])
  );
  setConfig(
    produce((draft) => {
      Object.assign(draft, filtered);
      if ("selectedRepos" in partial) {
        const selectedSet = new Set(draft.selectedRepos.map((r) => r.fullName));
        draft.monitoredRepos = draft.monitoredRepos.filter((r) => selectedSet.has(r.fullName));

        // customTabs scope is derived from selectedRepos (see CustomTabModal's
        // availableOrgs/availableRepos props) — prune scope entries that no
        // longer correspond to a tracked repo, same as monitoredRepos above.
        const ownerSet = new Set(draft.selectedRepos.map((r) => r.owner.toLowerCase()));
        draft.customTabs = draft.customTabs.map((tab) => {
          const filteredOrgScope = tab.orgScope.filter((o) => ownerSet.has(o.toLowerCase()));
          const filteredRepoScope = tab.repoScope.filter((r) => selectedSet.has(r.fullName));
          if (filteredOrgScope.length === tab.orgScope.length && filteredRepoScope.length === tab.repoScope.length) {
            return tab;
          }
          return { ...tab, orgScope: filteredOrgScope, repoScope: filteredRepoScope };
        });
      }
    })
  );
}

export function setMonitoredRepo(repo: z.infer<typeof RepoRefSchema>, monitored: boolean): void {
  setConfig(
    produce((draft) => {
      if (monitored) {
        const inSelected = draft.selectedRepos.some((r) => r.fullName === repo.fullName);
        if (!inSelected) return;
        if (draft.monitoredRepos.length >= 10) return;
        const alreadyMonitored = draft.monitoredRepos.some((r) => r.fullName === repo.fullName);
        if (!alreadyMonitored) {
          draft.monitoredRepos.push(repo);
        }
      } else {
        draft.monitoredRepos = draft.monitoredRepos.filter((r) => r.fullName !== repo.fullName);
      }
    })
  );
}

export function setMcpRelayEnabled(enabled: boolean): void {
  updateConfig({ mcpRelayEnabled: enabled });
}

export function setMcpRelayPort(port: number): void {
  updateConfig({ mcpRelayPort: port });
}

export function updateJiraConfig(partial: Partial<JiraConfig>): void {
  updateConfig({ jira: { ...config.jira, ...partial } });
}

export function updateJiraCustomFields(fields: JiraCustomField[]): void {
  updateJiraConfig({ customFields: fields.slice(0, 10) });
}

export function updateJiraCustomScopes(scopes: JiraCustomField[]): void {
  updateJiraConfig({ customScopes: scopes.slice(0, 20) });
}

export function resetConfig(): void {
  const defaults = ConfigSchema.parse({});
  setConfig(defaults);
}

export function getCustomTab(id: string): CustomTab | undefined {
  return config.customTabs.find((t) => t.id === id);
}

export function addCustomTab(tab: CustomTab): void {
  setConfig(
    produce((draft) => {
      if (draft.customTabs.length >= 10) return;
      if (draft.customTabs.some((t) => t.id === tab.id)) return;
      // Prevent routing collision with built-in tab IDs
      if ((BUILTIN_TAB_IDS as readonly string[]).includes(tab.id)) return;
      draft.customTabs.push(tab);
    })
  );
}

export function updateCustomTab(id: string, updates: Partial<CustomTab>): void {
  setConfig(
    produce((draft) => {
      const idx = draft.customTabs.findIndex((t) => t.id === id);
      if (idx === -1) return;
      const { id: _ignored, ...safeUpdates } = updates;
      const merged = { ...draft.customTabs[idx], ...safeUpdates };
      const parsed = CustomTabSchema.safeParse(merged);
      if (!parsed.success) return;
      Object.assign(draft.customTabs[idx], parsed.data);
    })
  );
}

export function removeCustomTab(id: string): void {
  setConfig(
    produce((draft) => {
      draft.customTabs = draft.customTabs.filter((t) => t.id !== id);
      if (draft.defaultTab === id) {
        draft.defaultTab = "issues";
      }
    })
  );
  // Clean up stale lastActiveTab in viewState (prevents next session from
  // trying to restore a deleted tab). Only reset if it matches the deleted ID.
  if (viewState.lastActiveTab === id) {
    updateViewState({ lastActiveTab: "issues" });
  }
}

export function reorderCustomTab(id: string, direction: "up" | "down"): void {
  setConfig(
    produce((draft) => {
      const idx = draft.customTabs.findIndex((t) => t.id === id);
      if (idx === -1) return;
      const targetIdx = direction === "up" ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= draft.customTabs.length) return;
      const tmp = draft.customTabs[idx];
      draft.customTabs[idx] = draft.customTabs[targetIdx];
      draft.customTabs[targetIdx] = tmp;
    })
  );
}

let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let pendingJson: string | undefined;
// The config this tab last loaded from, or wrote to, localStorage. Config is not synced
// between tabs, so writing this tab's whole config when it has no changes of its own
// would overwrite a newer config another tab saved in the meantime.
let lastPersistedJson = JSON.stringify(config);

function writeConfigJson(json: string): boolean {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, json);
    lastPersistedJson = json;
    configDirty = false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Synchronously commits a debounced config change before the page unloads. A no-op
 * when this tab has not changed its config since it loaded or last wrote it.
 */
export function flushConfigPersistence(): void {
  clearTimeout(debounceTimer);
  debounceTimer = undefined;
  pendingJson = undefined;
  const json = JSON.stringify(untrack(() => config));
  if (!configDirty && json === lastPersistedJson) return;
  if (!writeConfigJson(json)) {
    pushNotification("localStorage:config", "Config write failed — storage may be full", "warning");
  }
}

export function initConfigPersistence(): void {
  lastPersistedJson = JSON.stringify(untrack(() => config));
  configDirty = false;

  createEffect(() => {
    persistTrigger();
    const snapshot = JSON.parse(JSON.stringify(config)) as Config;
    const json = JSON.stringify(snapshot);
    pendingJson = json;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      pendingJson = undefined;
      if (!writeConfigJson(json)) {
        pushNotification("localStorage:config", "Config write failed — storage may be full", "warning");
      }
    }, 200);
  });

  // Registered on the outer owner rather than inside createEffect so effect
  // re-runs on intermediate config mutations do not synchronously flush stale
  // pendingJson or prematurely clear configDirty.
  onCleanup(() => {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
    if (pendingJson !== undefined) {
      writeConfigJson(pendingJson);
      pendingJson = undefined;
    }
  });
}
