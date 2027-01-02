import { createStore, produce } from "solid-js/store";
import { batch, untrack } from "solid-js";
import { createFieldPersistence } from "../lib/field-persistence";
import { schemaStale } from "../lib/version";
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
// Mirrored in index.html inline script — update both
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

export const [config, setConfig] = createStore<Config>(loadConfig());

/**
 * Drops monitored repos and custom-tab scope entries that no longer correspond to a
 * selected repo. customTabs scope is derived from selectedRepos (see CustomTabModal's
 * availableOrgs/availableRepos props).
 */
function pruneToSelectedRepos(draft: Config): void {
  const selectedSet = new Set(draft.selectedRepos.map((r) => r.fullName.toLowerCase()));
  draft.monitoredRepos = draft.monitoredRepos.filter((r) => selectedSet.has(r.fullName.toLowerCase()));

  const ownerSet = new Set(draft.selectedRepos.map((r) => r.owner.toLowerCase()));
  draft.customTabs = draft.customTabs.map((tab) => {
    const filteredOrgScope = tab.orgScope.filter((o) => ownerSet.has(o.toLowerCase()));
    const filteredRepoScope = tab.repoScope.filter((r) => selectedSet.has(r.fullName.toLowerCase()));
    if (filteredOrgScope.length === tab.orgScope.length && filteredRepoScope.length === tab.repoScope.length) {
      return tab;
    }
    return { ...tab, orgScope: filteredOrgScope, repoScope: filteredRepoScope };
  });
}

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
      if ("selectedRepos" in partial) pruneToSelectedRepos(draft);
    })
  );
}

export function setMonitoredRepo(repo: z.infer<typeof RepoRefSchema>, monitored: boolean): void {
  const fullName = repo.fullName.toLowerCase();
  setConfig(
    produce((draft) => {
      if (monitored) {
        const inSelected = draft.selectedRepos.some((r) => r.fullName.toLowerCase() === fullName);
        if (!inSelected) return;
        if (draft.monitoredRepos.length >= 10) return;
        const alreadyMonitored = draft.monitoredRepos.some((r) => r.fullName.toLowerCase() === fullName);
        if (!alreadyMonitored) {
          draft.monitoredRepos.push(repo);
        }
      } else {
        draft.monitoredRepos = draft.monitoredRepos.filter((r) => r.fullName.toLowerCase() !== fullName);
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
  configPersistence.requestFullOverwrite();
  // schedule() queues the full write even when the store already holds the defaults.
  batch(() => {
    setConfig(ConfigSchema.parse({}));
    configPersistence.schedule();
  });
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

const CONFIG_KEYS = new Set(Object.keys(ConfigSchema.shape));

function validateConfigField<K extends keyof Config>(key: K, value: unknown): Config[K] | undefined {
  const mask = { [key]: true } as Record<keyof Config, true>;
  const result = z.pick(ConfigSchema, mask).safeParse({ [key]: value });
  // Every ConfigSchema field has a default, so undefined only ever means validation failed.
  return result.success ? ((result.data as Record<string, unknown>)[key] as Config[K]) : undefined;
}

/**
 * Validates a parsed config blob (read from localStorage or carried by another tab's
 * `storage` event) one top-level key at a time, after the same pre-parse fixups
 * loadConfig() applies, so one malformed or version-skewed field cannot discard the rest.
 * Unknown keys are dropped. Returns undefined for anything that is not a plain object.
 */
function validateConfigFields(parsed: unknown): Record<string, unknown> | undefined {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const fixed = preParseConfigFixups(parsed) as Record<string, unknown>;
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fixed)) {
    if (!CONFIG_KEYS.has(key)) continue;
    const validated = validateConfigField(key as keyof Config, value);
    if (validated !== undefined) filtered[key] = validated;
  }
  return filtered;
}

/**
 * Applies another tab's validated values key by key, then restores the rules that span
 * keys: monitored repos and custom-tab scopes must stay within the selected repos, and
 * `defaultTab` must name an existing tab. A repair that changes a value leaves it pending,
 * so it is written on the next commit.
 */
function applyForeignConfig(patch: Record<string, unknown>): void {
  setConfig(
    produce((draft) => {
      Object.assign(draft, patch);
      if ("selectedRepos" in patch || "monitoredRepos" in patch || "customTabs" in patch) {
        pruneToSelectedRepos(draft);
      }
      if ("defaultTab" in patch || "customTabs" in patch) {
        draft.defaultTab = postParseConfigFixups(draft).defaultTab;
      }
    })
  );
}

const configPersistence = createFieldPersistence({
  storageKey: CONFIG_STORAGE_KEY,
  snapshot: () => JSON.parse(JSON.stringify(untrack(() => config))) as Record<string, unknown>,
  trackedSnapshot: () => JSON.parse(JSON.stringify(config)) as Record<string, unknown>,
  validate: validateConfigFields,
  apply: applyForeignConfig,
  isReadOnly: () => schemaStale(),
  failureSource: "localStorage:config",
  failureMessage: "Config write failed — storage may be full",
});

export const initConfigPersistence = configPersistence.init;
/** Synchronously commits this tab's pending config changes before the page unloads. */
export const flushConfigPersistence = configPersistence.flush;
/** Drops this tab's unsaved config changes (used when another tab changes the signed-in identity). */
export const discardPendingConfigPersistence = configPersistence.discardPending;
/**
 * Makes the next write replace the whole stored config, and schedules it even when the
 * replacement equals what the store already holds. Call before replacing the config wholesale.
 */
export function requestConfigFullOverwrite(): void {
  configPersistence.requestFullOverwrite();
  configPersistence.schedule();
}
