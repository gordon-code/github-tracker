import { createSignal, createMemo, createEffect, Show, For, onCleanup, onMount } from "solid-js";
import { Select } from "@kobalte/core/select";
import { Dialog } from "@kobalte/core/dialog";
import { captureException } from "../../lib/sentry-facade";
import { getRelayStatus } from "../../lib/mcp-relay";
import { useNavigate } from "@solidjs/router";
import { config, setConfig, requestConfigFullOverwrite, updateConfig, updateJiraConfig, updateJiraCustomFields, updateJiraCustomScopes, setMonitoredRepo, isActionsBasedTab } from "../../stores/config";
import type { Config, JiraCustomField } from "../../../shared/schemas";
import {
  buildExportPayload,
  buildEncryptedCredentialsSection,
  commitImportedSettings,
} from "../../lib/settings-transfer";
import { createCredentialImport } from "../../lib/use-credential-import";
import { viewState, updateViewState, setTabFilter, applyImportedViewState } from "../../stores/view";
import { clearAuth, jiraAuth, setJiraAuth, clearJiraAuth, clearJiraConfigFull, isJiraAuthenticated, token, setAuthFromPat } from "../../stores/auth";
import type { GitHubUser } from "../../stores/auth";
import { isValidPatFormat, isValidPatExpiryDate, PAT_EXPIRY_INVALID_MESSAGE } from "../../lib/pat";
import {
  getPatExpiryStatus,
  formatPatExpiryBadgeLabel,
  clearPatExpiryDismissal,
  checkPatExpiryReminder,
  type PatExpiryStatus,
} from "../../lib/pat-expiry";
import { clearCache } from "../../stores/cache";
import { pushNotification, dismissNotificationBySource } from "../../lib/errors";
import { buildOrgAccessUrl, buildJiraAuthorizeUrl } from "../../lib/oauth";
import { sealApiToken } from "../../lib/proxy";
import { isSafeGitHubUrl, openGitHubUrl } from "../../lib/url";
import { discardResponseBody } from "../../lib/http-errors";
import { CHANGELOG_URL, RELEASES_URL, REPO_URL, USER_GUIDE_URL } from "../../lib/repo-links";
import { displayVersion, schemaStale } from "../../lib/version";
import { relativeTime, formatScopeSummary } from "../../lib/format";
import { fetchOrgs } from "../../services/api";
import { getClient } from "../../services/github";
import { getUsageSnapshot, getUsageResetAt, resetUsageData, checkAndResetIfExpired, SOURCE_LABELS } from "../../services/api-usage";
import OrgSelector from "../onboarding/OrgSelector";
import RepoSelector from "../onboarding/RepoSelector";
import Section from "./Section";
import SettingsTOC from "./SettingsTOC";
import SettingRow from "./SettingRow";
import ThemePicker from "./ThemePicker";
import DensityPicker from "./DensityPicker";
import TrackedUsersSection from "./TrackedUsersSection";
import CustomTabsSection from "./CustomTabsSection";
import DependencyExclusionModal from "./DependencyExclusionModal";
import WhatsNewDialog from "../shared/WhatsNewDialog";
import { InfoTooltip } from "../shared/Tooltip";
import { createJiraClient } from "../../lib/jira-utils";
import { clearJiraKeyCache } from "../../services/jira-keys";
import { JIRA_SETTINGS_ACTION } from "../../../shared/jira-types";
import type { IJiraClient } from "../../services/jira-client";
import JiraFieldPicker from "./JiraFieldPicker";
import JiraScopePicker from "./JiraScopePicker";
import type { RepoRef } from "../../services/api";

const PAT_EXPIRY_BADGE_CLASS = {
  info: "badge-ghost",
  warning: "badge-warning",
  error: "badge-error",
} as const satisfies Record<PatExpiryStatus["severity"], string>;

/**
 * True while a date input holds an in-progress entry: an incomplete segment (`badInput`, value
 * reported as "") or a year still being typed digit-by-digit (`0002-`, `0020-`, `0202-`).
 */
function isPartialDateEntry(input: HTMLInputElement): boolean {
  return input.validity.badInput || /^0\d{3}-/.test(input.value);
}

const VALID_JIRA_CLIENT_ID_RE = /^[A-Za-z0-9_-]+$/;
const VALID_JIRA_SITE_URL_RE = /^https:\/\/[a-z0-9-]+\.atlassian\.net$/i;
const VALID_JIRA_CLOUD_ID_RE = /^[a-zA-Z0-9-]+$/;

interface NumberSelectOption {
  value: number;
  label: string;
}

interface StringSelectOption {
  value: string;
  label: string;
}

export const SETTINGS_PAGE_SECTION_IDS = [
  "orgs-repos",
  "tracked-users",
  "refresh",
  "api-usage",
  "appearance",
  "tabs",
  "custom-tabs",
  "actions",
  "notifications",
  "mcp-relay",
  "jira",
  "dependencies",
  "data",
] as const;

const VALID_SETTINGS_SECTION_IDS = new Set<string>(SETTINGS_PAGE_SECTION_IDS);

// Built-in Jira scope values, duplicated from JiraAssignedTab.tsx's BUILTIN_SCOPE_OPTIONS
// (not exported there to avoid a cross-component coupling for 3 literal strings).
const BUILTIN_JIRA_SCOPES = ["assigned", "reported", "watching"];

/**
 * Returns the scope value to fall back to if `activeScope` no longer exists in
 * `scopes` (e.g. the custom scope backing it was just deleted, or Jira was
 * disconnected and `scopes` is empty) — otherwise null. Guards against firing
 * an invalid JQL query with a stale custom scope ID (BUG-008).
 */
export function staleJiraScopeReset(activeScope: string, scopes: JiraCustomField[]): string | null {
  const validScopeIds = new Set([...BUILTIN_JIRA_SCOPES, ...scopes.map((s) => s.id)]);
  return validScopeIds.has(activeScope) ? null : "assigned";
}

export default function SettingsPage() {
  const navigate = useNavigate();

  // Local UI state for expandable panels
  const [orgPanelOpen, setOrgPanelOpen] = createSignal(false);
  const [repoPanelOpen, setRepoPanelOpen] = createSignal(false);
  const [confirmClearCache, setConfirmClearCache] = createSignal(false);
  const [confirmReset, setConfirmReset] = createSignal(false);
  const [cacheClearing, setCacheClearing] = createSignal(false);
  const [merging, setMerging] = createSignal(false);
  const [notifPermission, setNotifPermission] = createSignal<NotificationPermission>(
    typeof Notification !== "undefined" ? Notification.permission : "default"
  );

  // Replace token panel
  const [showReplaceToken, setShowReplaceToken] = createSignal(false);
  const [replacePatInput, setReplacePatInput] = createSignal("");
  const [replacePatExpiry, setReplacePatExpiry] = createSignal("");
  const [replacePatExpiryError, setReplacePatExpiryError] = createSignal<string | null>(null);
  const [replacePatError, setReplacePatError] = createSignal<string | null>(null);
  const [replaceSubmitting, setReplaceSubmitting] = createSignal(false);
  const patExpiryStatus = createMemo(() => getPatExpiryStatus(config.patExpiresAt ?? null));
  const [patExpiryError, setPatExpiryError] = createSignal<string | null>(null);

  function resetReplaceForm(): void {
    replaceAbortCtrl?.abort();
    setReplacePatInput("");
    setReplacePatExpiry("");
    setReplacePatError(null);
    setReplacePatExpiryError(null);
  }
  let replaceInputRef: HTMLInputElement | undefined;
  let replaceButtonRef: HTMLButtonElement | undefined;
  let replaceAbortCtrl: AbortController | undefined;

  // Save indicator
  const [showSaved, setShowSaved] = createSignal(false);
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingFocusHandler: (() => void) | undefined;

  function saveWithFeedback(patch: Parameters<typeof updateConfig>[0]) {
    if (schemaStale()) return;
    updateConfig(patch);
    clearTimeout(saveTimer);
    setShowSaved(true);
    saveTimer = setTimeout(() => setShowSaved(false), 1500);
  }

  onCleanup(() => {
    clearTimeout(saveTimer);
    if (pendingFocusHandler) {
      window.removeEventListener("focus", pendingFocusHandler);
    }
  });

  const [scrolled, setScrolled] = createSignal(false);
  onMount(() => {
    document.title = "Settings — GitHub Tracker";
    const onScroll = () => {
      if (document.documentElement.dataset.scrollLock) return;
      const y = window.scrollY;
      if (scrolled() && y < 10) setScrolled(false);
      else if (!scrolled() && y > 50) setScrolled(true);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onCleanup(() => window.removeEventListener("scroll", onScroll));
  });

  onMount(() => checkAndResetIfExpired());
  const usageSnapshot = createMemo(() => getUsageSnapshot());

  // The org/repo editors read the config store directly: a settings import in this tab or a
  // change adopted from another tab replaces these arrays without a reload, and an editor
  // holding its own copy would save the stale selection on the next edit.

  const monitoredRepoNames = createMemo(() =>
    config.monitoredRepos.map(r => r.fullName).join(", ")
  );

  const dependencyExclusionPool = createMemo(() => {
    const seen = new Map<string, RepoRef>();
    for (const r of [...config.selectedRepos, ...config.upstreamRepos, ...config.monitoredRepos]) {
      seen.set(r.fullName.toLowerCase(), r);
    }
    return [...seen.values()];
  });
  const dependencyExclusionOrgs = createMemo(() =>
    [...new Set(dependencyExclusionPool().map((r) => r.owner))]
  );
  const excludedCounts = createMemo(() => ({
    orgs: (config.dependencies?.excludedOrgs ?? []).length,
    repos: (config.dependencies?.excludedRepos ?? []).length,
  }));

  // ── Helpers ──────────────────────────────────────────────────────────────

  async function mergeNewOrgs() {
    const client = getClient();
    if (!client) return;
    setMerging(true);
    const snapshot = [...config.selectedOrgs];
    try {
      const allOrgs = await fetchOrgs(client);
      // Case-insensitive comparison — GitHub logins are case-insensitive
      const currentSet = new Set(snapshot.map((o) => o.toLowerCase()));
      const newOrgs = allOrgs
        .map((o) => o.login)
        .filter((login) => !currentSet.has(login.toLowerCase()));
      if (newOrgs.length > 0) {
        const merged = [...snapshot, ...newOrgs];
        saveWithFeedback({ selectedOrgs: merged });
        console.info(`[settings] merged ${newOrgs.length} new org(s)`);
      }
    } catch {
      pushNotification("org-sync", "Failed to sync organizations — try again or manage manually", "warning");
    } finally {
      setMerging(false);
    }
  }

  function handleGrantOrgs() {
    const url = buildOrgAccessUrl();
    if (!isSafeGitHubUrl(url)) return;
    openGitHubUrl(url);
    // Remove any prior focus listener before adding a new one (dedup on rapid clicks)
    if (pendingFocusHandler) {
      window.removeEventListener("focus", pendingFocusHandler);
    }
    const onFocus = () => {
      window.removeEventListener("focus", onFocus);
      pendingFocusHandler = undefined;
      void mergeNewOrgs();
    };
    pendingFocusHandler = onFocus;
    window.addEventListener("focus", onFocus);
  }

  function handleOrgsChange(orgs: string[]) {
    saveWithFeedback({ selectedOrgs: orgs });
  }

  function handleReposChange(repos: RepoRef[]) {
    saveWithFeedback({ selectedRepos: repos });
  }

  function handleUpstreamChange(repos: RepoRef[]) {
    saveWithFeedback({ upstreamRepos: repos });
  }

  async function handleRequestNotificationPermission() {
    if (typeof Notification === "undefined") return;
    const perm = await Notification.requestPermission();
    setNotifPermission(perm);
    if (perm === "granted" && !config.notifications.enabled) {
      saveWithFeedback({ notifications: { ...config.notifications, enabled: true } });
    }
  }

  async function handleClearCache() {
    if (!confirmClearCache()) {
      setConfirmClearCache(true);
      return;
    }
    setCacheClearing(true);
    try {
      await clearCache();
    } finally {
      setCacheClearing(false);
      setConfirmClearCache(false);
    }
  }

  // ── Export settings ────────────────────────────────────────────────────────
  // The Export button opens a choice dialog (config only vs. with encrypted
  // credentials). Choosing "with credentials" runs the seal flow and, on
  // success, the one-time code is shown in a SEPARATE modal — the file
  // download is DEFERRED until the user acknowledges that modal, since the
  // code is shown only once.
  const [showExportChoice, setShowExportChoice] = createSignal(false);
  const [exporting, setExporting] = createSignal(false);
  const [exportCode, setExportCode] = createSignal<string | null>(null);
  const [codeCopied, setCodeCopied] = createSignal(false);
  let pendingExportJson: string | null = null;

  function triggerDownload(jsonText: string) {
    const blob = new Blob([jsonText], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "github-tracker-settings.json";
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleOpenExportChoice() {
    // Re-entry guard: while the one-time-code modal is open, reopening the
    // export-choice dialog would let a second export mint a NEW code while
    // the old one is still displayed. The Kobalte Dialog traps + restores
    // focus (so the Export button can't be re-fired behind the modal), and
    // this guard closes the gap for any other trigger path.
    if (exportCode() !== null) return;
    setShowExportChoice(true);
  }

  function handleExportConfigOnly() {
    const payload = buildExportPayload(config, viewState);
    triggerDownload(JSON.stringify(payload, null, 2));
    setShowExportChoice(false);
  }

  async function handleExportWithCredentials() {
    if (exporting()) return; // re-entry guard: exactly one seal in flight
    setExporting(true);
    try {
      const payload = buildExportPayload(config, viewState);
      // buildEncryptedCredentialsSection generates the code, encrypts the bundle
      // with it, THEN seals the ciphertext (encrypt-then-seal). No secret is
      // logged here.
      const { sealed, salt, oneTimeCode } = await buildEncryptedCredentialsSection();
      // Defense-in-depth: the choice dialog's onOpenChange/buttons already block
      // dismissal while exporting() is true, so this should be unreachable — but
      // if the dialog was somehow closed out from under this await, discard the
      // freshly-minted single-use code instead of popping it after the user
      // backed out.
      if (!showExportChoice()) return;
      pendingExportJson = JSON.stringify({ ...payload, _credentials: { sealed, salt } }, null, 2);
      setCodeCopied(false);
      // Close the choice dialog, then open the code modal — only one of the
      // two export dialogs is ever visible at a time.
      setShowExportChoice(false);
      setExportCode(oneTimeCode); // opens the modal; download deferred to ack
    } catch {
      // Turnstile rejection / SealError / oversized pre-check — leave the
      // export-choice dialog open so the user can retry; do NOT download
      // anything.
      pushNotification(
        "settings-export",
        "Couldn't prepare encrypted credentials for export — please try again.",
        "warning"
      );
    } finally {
      setExporting(false);
    }
  }

  async function handleCopyExportCode() {
    const code = exportCode();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCodeCopied(true);
    } catch {
      // clipboard unavailable — user can still select/copy the shown code
    }
  }

  function handleAcknowledgeExportCode() {
    if (pendingExportJson) {
      triggerDownload(pendingExportJson);
      pendingExportJson = null;
    }
    setExportCode(null);
    setCodeCopied(false);
  }

  function handleDismissExportCode() {
    // Dismiss without downloading. The sealed blob held in memory is inert
    // ciphertext without the code; nothing needs cleanup.
    pendingExportJson = null;
    setExportCode(null);
    setCodeCopied(false);
  }

  // ── Import settings (plaintext) ────────────────────────────────────────────
  // pendingImport holds the parsed-and-validated Config (+ the file's raw,
  // as-yet-unvalidated _viewPreferences section, if any) awaiting confirmation;
  // non-null doubles as the two-click confirm state (mirrors confirmReset).
  const [pendingImport, setPendingImport] = createSignal<{ config: Config; viewPreferences: unknown } | null>(null);
  let importInputRef: HTMLInputElement | undefined;

  // ── Import settings (encrypted credentials) ───────────────────────────────
  // credentialImport.credImport() is set when the selected file has a valid
  // _credentials section. On success it always shows the identity-confirm
  // step below (unlike the Login page, which can skip it on a fresh session).
  const [committing, setCommitting] = createSignal(false);
  const credentialImport = createCredentialImport({
    expiredMessage:
      "This export's credentials have expired — re-export from a machine where you're still signed in, or import the settings without credentials.",
    onReadError: (message) => pushNotification("settings-import", message, "warning"),
    onParseError: (message) => pushNotification("settings-import", message, "warning"),
    onNoCredentials: (importedConfig, viewPreferences) => setPendingImport({ config: importedConfig, viewPreferences }),
    onResolved: (bundle, identity) => credentialImport.setResolvedCred({ bundle, identity }),
  });

  async function handleImportFileSelected(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    // Allow re-selecting the same file (change won't fire otherwise).
    try { input.value = ""; } catch { /* ignore if unsupported */ }
    if (!file) return;
    await credentialImport.handleFileSelected(file);
  }

  function handleConfirmImport() {
    if (schemaStale()) return;
    const pending = pendingImport();
    if (!pending) return;
    if (
      !pending.config.jira?.enabled ||
      !pending.config.jira.cloudId ||
      jiraAuth()?.cloudId !== pending.config.jira.cloudId
    ) {
      clearJiraAuth();
    }
    // Wholesale replace — parseImportFile returns a fully-parsed Config (every
    // top-level key present), so setConfig is safe (NOT updateConfig's partial merge). The
    // overwrite request makes the next write replace the stored config instead of merging.
    // Preserve local authMethod and patExpiresAt since plaintext import does not replace the token.
    requestConfigFullOverwrite();
    setConfig({
      ...pending.config,
      authMethod: config.authMethod,
      patExpiresAt: config.authMethod === "pat" ? (config.patExpiresAt ?? null) : null,
    });
    // Identity is already established on this page (Settings is post-auth) —
    // applyImportedViewState is total/no-throw, so this is safe even when the
    // file carries no _viewPreferences section at all.
    applyImportedViewState(pending.viewPreferences);
    setPendingImport(null);
    pushNotification("settings-import", "Settings imported", "info");
  }

  function handleCancelImport() {
    setPendingImport(null);
  }

  async function handleConfirmCredImport() {
    if (committing() || schemaStale()) return; // re-entry and stale-schema guard
    const cred = credentialImport.credImport();
    const rc = credentialImport.resolvedCred();
    if (!cred || !rc) return;
    setCommitting(true);
    try {
      await commitImportedSettings(rc, cred.config, cred.viewPreferences);
      credentialImport.reset();
      pushNotification("settings-import", "Settings and credentials imported", "info");
    } catch {
      pushNotification("settings-import", "Something went wrong finishing the import — please try again.", "warning");
    } finally {
      setCommitting(false);
    }
  }

  function handleContinueWithoutCredentials() {
    if (schemaStale()) return;
    const cred = credentialImport.credImport();
    if (!cred) return;
    const { config: cfg, viewPreferences } = cred;
    credentialImport.reset();
    // Route the plaintext-only path through the SAME two-click confirm the
    // plaintext import uses (pendingImport), so both wholesale-replace paths
    // confirm consistently. handleConfirmImport applies it + resyncs the editors.
    setPendingImport({ config: cfg, viewPreferences });
  }

  function handleCancelCredImport() {
    credentialImport.reset();
  }

  function handleResetAll() {
    if (!confirmReset()) {
      setConfirmReset(true);
      return;
    }
    // clearAuth handles: token + user signals, localStorage (auth/config/view),
    // IndexedDB cache, and onAuthCleared callbacks
    clearAuth();
    window.location.reload();
  }

  async function handleReplaceToken() {
    if (replaceSubmitting()) return;
    setReplaceSubmitting(true);
    setReplacePatError(null);
    setReplacePatExpiryError(null);
    const trimmedToken = replacePatInput().trim();
    const nextExpiry = replacePatExpiry() || null;

    if (trimmedToken === token()) {
      setReplacePatError("This is already your current token");
      setReplaceSubmitting(false);
      return;
    }

    const validation = isValidPatFormat(trimmedToken);
    if (!validation.valid) {
      setReplacePatError(validation.error);
      setReplaceSubmitting(false);
      return;
    }

    if (nextExpiry !== null && !isValidPatExpiryDate(nextExpiry)) {
      setReplacePatExpiryError(PAT_EXPIRY_INVALID_MESSAGE);
      setReplaceSubmitting(false);
      return;
    }

    replaceAbortCtrl = new AbortController();
    try {
      const resp = await fetch("https://api.github.com/user", {
        headers: {
          Authorization: `Bearer ${trimmedToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: replaceAbortCtrl.signal,
      });
      if (!showReplaceToken()) {
        discardResponseBody(resp);
        return;
      }
      if (!resp.ok) {
        discardResponseBody(resp);
        setReplacePatError(
          resp.status === 401
            ? "Token is invalid — check that you entered it correctly"
            : `GitHub returned ${resp.status} — try again later`
        );
        return;
      }
      const userData = (await resp.json()) as GitHubUser;
      setAuthFromPat(trimmedToken, userData, nextExpiry);
      setPatExpiryError(null);
      clearPatExpiryDismissal();
      checkPatExpiryReminder("pat", nextExpiry);
      setReplacePatInput("");
      setReplacePatExpiry("");
      setShowReplaceToken(false);
      replaceButtonRef?.focus();
      pushNotification("pat-replace", "Token replaced successfully", "info");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      captureException(err, { tags: { source: "pat-replace" } });
      setReplacePatError("Network error — please try again");
    } finally {
      setReplaceSubmitting(false);
    }
  }

  function handleSignOut() {
    clearAuth();
    navigate("/login");
  }

  // ── Jira integration ──────────────────────────────────────────────────────

  const jiraClientId = import.meta.env.VITE_JIRA_CLIENT_ID as string | undefined;
  const jiraEnabled = !!jiraClientId && VALID_JIRA_CLIENT_ID_RE.test(jiraClientId);

  const [jiraApiEmail, setJiraApiEmail] = createSignal("");
  const [jiraApiToken, setJiraApiToken] = createSignal("");
  const [jiraApiSubdomain, setJiraApiSubdomain] = createSignal("");
  const [jiraApiConnecting, setJiraApiConnecting] = createSignal(false);
  const [jiraApiError, setJiraApiError] = createSignal<string | null>(null);
  const [jiraApiMode, setJiraApiMode] = createSignal(false);
  const [showFieldPicker, setShowFieldPicker] = createSignal(false);
  const [showScopePicker, setShowScopePicker] = createSignal(false);
  const [showDependencyExclusionModal, setShowDependencyExclusionModal] = createSignal(false);
  const [showWhatsNewDialog, setShowWhatsNewDialog] = createSignal(false);

  // Replace Jira API token panel
  const [showReplaceJiraToken, setShowReplaceJiraToken] = createSignal(false);
  const [highlightReplaceJiraToken, setHighlightReplaceJiraToken] = createSignal(false);
  const [replaceJiraEmail, setReplaceJiraEmail] = createSignal("");
  const [replaceJiraTokenInput, setReplaceJiraTokenInput] = createSignal("");
  const [replaceJiraError, setReplaceJiraError] = createSignal<string | null>(null);
  const [replaceJiraSubmitting, setReplaceJiraSubmitting] = createSignal(false);
  let replaceJiraTokenInputRef: HTMLInputElement | undefined;
  let replaceJiraButtonRef: HTMLButtonElement | undefined;
  let replaceJiraAbortCtrl: AbortController | undefined;
  let replaceJiraHighlightTimer: ReturnType<typeof setTimeout> | undefined;
  let deepLinkTimer: ReturnType<typeof setTimeout> | undefined;
  let deepLinkScrollTimer: ReturnType<typeof setTimeout> | undefined;

  function triggerReplaceJiraHighlight() {
    clearTimeout(replaceJiraHighlightTimer);
    setHighlightReplaceJiraToken(true);
    replaceJiraHighlightTimer = setTimeout(() => {
      setHighlightReplaceJiraToken(false);
    }, 1500);
  }

  function openReplaceJiraTokenPanel(focusInput = true, pulse = false) {
    if (!showReplaceJiraToken()) {
      setReplaceJiraEmail(jiraAuth()?.email ?? config.jira?.email ?? "");
      setReplaceJiraTokenInput("");
      setReplaceJiraError(null);
      setShowReplaceJiraToken(true);
    }
    if (pulse) {
      triggerReplaceJiraHighlight();
    }
    if (focusInput) {
      setTimeout(() => replaceJiraTokenInputRef?.focus(), 0);
    }
  }

  function closeReplaceJiraTokenPanel(restoreFocus = false) {
    replaceJiraAbortCtrl?.abort();
    clearTimeout(replaceJiraHighlightTimer);
    setHighlightReplaceJiraToken(false);
    setShowReplaceJiraToken(false);
    setReplaceJiraTokenInput("");
    setReplaceJiraError(null);
    if (restoreFocus) replaceJiraButtonRef?.focus();
  }

  function handleSettingsDeepLink() {
    if (typeof window === "undefined") return;
    const hash = window.location.hash ?? "";
    if (typeof hash !== "string" || !hash.startsWith("#")) return;
    const sectionId = hash.slice(1);
    if (!VALID_SETTINGS_SECTION_IDS.has(sectionId)) return;

    const shouldOpenReplaceJira =
      sectionId === "jira" &&
      config.jira?.authMethod === "token" &&
      (isJiraAuthenticated() || config.jira.enabled);
    if (shouldOpenReplaceJira) {
      openReplaceJiraTokenPanel(false, true);
    }
    clearTimeout(deepLinkScrollTimer);
    deepLinkScrollTimer = setTimeout(() => {
      deepLinkScrollTimer = undefined;
      document.getElementById(sectionId)?.scrollIntoView?.({
        behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "instant" : "smooth",
        block: "start",
      });
      if (shouldOpenReplaceJira) {
        replaceJiraTokenInputRef?.focus({ preventScroll: true });
      }
    }, 0);
  }

  function handleSettingsDeepLinkClick(e: MouseEvent) {
    const target = e.target as Element | null;
    const anchor = target?.closest?.('a[href^="/settings#"]');
    const sectionId = anchor?.getAttribute("href")?.slice("/settings#".length);
    if (sectionId && VALID_SETTINGS_SECTION_IDS.has(sectionId)) {
      clearTimeout(deepLinkTimer);
      deepLinkTimer = setTimeout(handleSettingsDeepLink, 0);
    }
  }

  onMount(() => {
    handleSettingsDeepLink();
    // @solidjs/router commits window.history.pushState in a .finally() microtask
    // after mounting the route component on SPA link clicks (<a href="/settings#jira">),
    // so re-check on the next macrotask once window.location.hash has settled.
    deepLinkTimer = setTimeout(handleSettingsDeepLink, 0);
    window.addEventListener("hashchange", handleSettingsDeepLink);
    document.addEventListener("click", handleSettingsDeepLinkClick);
  });

  onCleanup(() => {
    replaceJiraAbortCtrl?.abort();
    clearTimeout(replaceJiraHighlightTimer);
    clearTimeout(deepLinkTimer);
    clearTimeout(deepLinkScrollTimer);
    if (typeof window !== "undefined") {
      window.removeEventListener("hashchange", handleSettingsDeepLink);
      document.removeEventListener("click", handleSettingsDeepLinkClick);
    }
  });

  createEffect(() => {
    if (!isJiraAuthenticated()) {
      setShowFieldPicker(false);
      setShowScopePicker(false);
    }
  });

  const jiraClient = createMemo<IJiraClient | null>(() => {
    const base = createJiraClient(config.jira?.authMethod);
    if (!base) return null;
    return {
      getIssue: (key, fields) => base.getIssue(key, fields),
      searchJql: (jql, opts) => base.searchJql(jql, opts),
      bulkFetch: (keys, fields) => base.bulkFetch(keys, fields),
      getFields: async () => {
        try {
          return await base.getFields();
        } catch (err) {
          if ((err as { status?: number })?.status === 401) {
            clearJiraAuth();
            pushNotification("jira", "Jira session expired — please reconnect in Settings", "warning", false, JIRA_SETTINGS_ACTION);
          }
          throw err;
        }
      },
    };
  });

  const jiraApiSiteUrl = () => {
    const sub = jiraApiSubdomain().trim();
    return sub ? `https://${sub}.atlassian.net` : "";
  };

  function handleJiraOAuthConnect() {
    try {
      const url = buildJiraAuthorizeUrl();
      window.location.href = url;
    } catch {
      pushNotification("jira:connect", "Jira client ID is not configured — check VITE_JIRA_CLIENT_ID", "warning");
    }
  }

  async function handleJiraApiTokenConnect() {
    const email = jiraApiEmail().trim();
    const apiToken = jiraApiToken().trim();
    const siteUrl = jiraApiSiteUrl();
    if (!email || !apiToken || !siteUrl) {
      setJiraApiError("Email, API token, and site name are all required.");
      return;
    }
    setJiraApiConnecting(true);
    setJiraApiError(null);
    try {
      // Auto-discover Cloud ID from site URL
      const tenantResp = await fetch("/api/jira/tenant-info", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
        body: JSON.stringify({ siteUrl }),
      });
      if (!tenantResp.ok) {
        setJiraApiError("Could not look up your Jira site — check the site URL and try again.");
        return;
      }
      const tenantData = await tenantResp.json() as { cloudId: string };
      const cloudId = tenantData.cloudId;
      if (!cloudId) {
        setJiraApiError("Could not determine Cloud ID from your Jira site URL.");
        return;
      }

      const sealedToken = await sealApiToken(apiToken, "jira-api-token");
      // Validate by making a search request through the proxy
      const resp = await fetch("/api/jira/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
        body: JSON.stringify({
          endpoint: "search",
          cloudId,
          email,
          sealed: sealedToken,
          params: { jql: "assignee = currentUser() AND statusCategory != Done", maxResults: 1 },
        }),
      });
      if (!resp.ok) {
        setJiraApiError("Could not connect — check your email and API token.");
        return;
      }
      let siteName: string;
      try { siteName = new URL(siteUrl).hostname.split(".")[0]; } catch { siteName = cloudId; }
      setJiraAuth({
        accessToken: sealedToken,
        sealedRefreshToken: "",
        expiresAt: Number.MAX_SAFE_INTEGER,
        cloudId,
        siteUrl,
        siteName,
        email,
      });
      updateJiraConfig({ enabled: true, cloudId, email, authMethod: "token", siteUrl, siteName });
      setJiraApiEmail("");
      setJiraApiToken("");
      setJiraApiSubdomain("");
      setJiraApiMode(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      console.error("[jira-connect]", err);
      captureException(err, { tags: { source: "jira-api-token-connect" } });
      setJiraApiError(`Connection failed: ${msg}`);
    } finally {
      setJiraApiConnecting(false);
    }
  }

  async function handleReplaceJiraToken() {
    if (replaceJiraSubmitting()) return;
    const email = replaceJiraEmail().trim();
    const newToken = replaceJiraTokenInput().trim();
    if (!email || !newToken) {
      setReplaceJiraError("Email and API token are both required.");
      return;
    }
    const siteUrl = (jiraAuth()?.siteUrl ?? config.jira?.siteUrl ?? "").replace(/\/+$/, "");
    if (!VALID_JIRA_SITE_URL_RE.test(siteUrl)) {
      setReplaceJiraError("Stored Jira site URL is missing or invalid — please disconnect and reconnect.");
      return;
    }
    let cloudId = jiraAuth()?.cloudId ?? config.jira?.cloudId ?? "";
    replaceJiraAbortCtrl = new AbortController();
    setReplaceJiraSubmitting(true);
    setReplaceJiraError(null);
    try {
      if (!cloudId || !VALID_JIRA_CLOUD_ID_RE.test(cloudId)) {
        const tenantResp = await fetch("/api/jira/tenant-info", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
          body: JSON.stringify({ siteUrl }),
          signal: replaceJiraAbortCtrl.signal,
        });
        if (!showReplaceJiraToken()) return;
        if (!tenantResp.ok) {
          setReplaceJiraError("Could not look up your Jira site — try again later.");
          return;
        }
        const tenantData = (await tenantResp.json()) as { cloudId?: string };
        cloudId = tenantData.cloudId ?? "";
        if (!cloudId || !VALID_JIRA_CLOUD_ID_RE.test(cloudId)) {
          setReplaceJiraError("Could not look up your Jira site — try again later.");
          return;
        }
      }

      const sealedToken = await sealApiToken(newToken, "jira-api-token");
      if (!showReplaceJiraToken()) return;

      const resp = await fetch("/api/jira/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
        signal: replaceJiraAbortCtrl.signal,
        body: JSON.stringify({
          endpoint: "search",
          cloudId,
          email,
          sealed: sealedToken,
          params: { jql: "assignee = currentUser() AND statusCategory != Done", maxResults: 1 },
        }),
      });
      if (!showReplaceJiraToken()) return;
      if (!resp.ok) {
        setReplaceJiraError(
          resp.status === 401 || resp.status === 403
            ? "API token or email is invalid — check your credentials and try again."
            : `Jira returned ${resp.status} — try again later.`
        );
        return;
      }

      let siteName = jiraAuth()?.siteName ?? config.jira?.siteName ?? "";
      if (!siteName) {
        try {
          siteName = new URL(siteUrl).hostname.split(".")[0];
        } catch {
          siteName = cloudId;
        }
      }

      clearJiraKeyCache();
      setJiraAuth({
        accessToken: sealedToken,
        sealedRefreshToken: "",
        expiresAt: Number.MAX_SAFE_INTEGER,
        cloudId,
        siteUrl,
        siteName,
        email,
      });
      updateJiraConfig({ enabled: true, cloudId, email, authMethod: "token", siteUrl, siteName });
      dismissNotificationBySource("jira");
      dismissNotificationBySource("jira:refresh");
      dismissNotificationBySource("settings-import-jira");
      closeReplaceJiraTokenPanel(true);
      pushNotification("jira-replace", "Jira API token replaced successfully", "info");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      captureException(err, { tags: { source: "jira-token-replace" } });
      setReplaceJiraError("Connection failed — please try again.");
    } finally {
      setReplaceJiraSubmitting(false);
    }
  }

  function handleJiraDisconnect() {
    closeReplaceJiraTokenPanel(false);
    setShowFieldPicker(false);
    setShowScopePicker(false);
    clearJiraConfigFull();
    // DefaultTab guard: reset to issues if pointing at Jira tab
    if (config.defaultTab === "jiraAssigned") {
      updateConfig({ defaultTab: "issues" });
    }
    if (viewState.lastActiveTab === "jiraAssigned") {
      updateViewState({ lastActiveTab: "issues" });
    }
    // Stale scope guard: clearJiraConfigFull() wipes customScopes, so a tab
    // filter pointing at a custom scope ID would otherwise survive reconnect
    // and fire an invalid JQL query against the new Jira instance (BUG-008).
    const reset = staleJiraScopeReset(viewState.tabFilters.jiraAssigned.scope, []);
    if (reset) setTabFilter("jiraAssigned", "scope", reset);
  }

  // ── Refresh interval options ──────────────────────────────────────────────

  const refreshOptions: NumberSelectOption[] = [
    { value: 60, label: "1 minute" },
    { value: 120, label: "2 minutes" },
    { value: 300, label: "5 minutes (default)" },
    { value: 600, label: "10 minutes" },
    { value: 900, label: "15 minutes" },
    { value: 1800, label: "30 minutes" },
    { value: 0, label: "Off" },
  ];

  const backgroundRefreshOptions: NumberSelectOption[] = [
    { value: 300, label: "5 minutes" },
    { value: 600, label: "10 minutes" },
    { value: 900, label: "15 minutes" },
    { value: 1800, label: "30 minutes" },
    { value: 3600, label: "60 minutes" },
  ];

  const tabOptions = createMemo<StringSelectOption[]>(() => [
    { value: "issues", label: "Issues" },
    { value: "pullRequests", label: "Pull Requests" },
    ...(config.enableActions ? [{ value: "actions", label: "GitHub Actions" }] : []),
    ...(config.enableTracking ? [{ value: "tracked", label: "Tracked Items" }] : []),
    ...(config.dependencies?.enabled ? [{ value: "dependencies", label: "Dependencies" }] : []),
    ...(config.jira?.enabled ? [{ value: "jiraAssigned", label: "Jira" }] : []),
    ...config.customTabs.filter((t) => config.enableActions || t.baseType !== "actions").map((t) => ({ value: t.id, label: t.name })),
  ]);


  const itemsPerPageOptions: NumberSelectOption[] = [
    { value: 10, label: "10" },
    { value: 25, label: "25" },
    { value: 50, label: "50" },
    { value: 100, label: "100" },
  ];

  return (
    <div class="bg-base-200 min-h-screen">
      {/* Page header */}
      <div class="settings-header sticky top-0 z-40 border-b border-base-300 bg-base-100">
        <div class={`mx-auto max-w-5xl px-4 sm:px-6 transition-[padding] duration-200 ${scrolled() ? "py-2" : "py-6"}`}>
          <div class="flex items-center gap-3">
            <a
              href="/dashboard"
              class="text-base-content/40 hover:text-base-content/60"
              aria-label="Back to dashboard"
            >
              <svg class="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path
                  fill-rule="evenodd"
                  d="M9.707 16.707a1 1 0 01-1.414 0l-6-6a1 1 0 010-1.414l6-6a1 1 0 011.414 1.414L5.414 9H17a1 1 0 110 2H5.414l4.293 4.293a1 1 0 010 1.414z"
                  clip-rule="evenodd"
                />
              </svg>
            </a>
            <h1 class="text-2xl font-bold text-base-content">Settings</h1>
            <Show when={showSaved()}>
              <span class="ml-auto text-sm font-medium text-success animate-pulse">
                Saved
              </span>
            </Show>
          </div>
        </div>
      </div>

      <div class="mx-auto max-w-5xl px-4 py-8 sm:px-6">
        <div class="flex flex-col lg:flex-row gap-6 lg:gap-8">
          <SettingsTOC />
          <div class="settings-content flex-1 min-w-0 flex flex-col gap-6 max-w-3xl">
        {/* A tab on an older build than the deployed one must not change stored settings. `inert`
            also stops pointer events on widgets a disabled fieldset doesn't cover (custom selects, role="button"). */}
        <fieldset class="contents" disabled={schemaStale()} inert={schemaStale()}>
        {/* ── Data Sources ─────────────────────────────────────────────────── */}
        <p class="text-xs font-semibold uppercase tracking-wider text-base-content/40 px-1">Data Sources</p>
        {/* Section 1: Orgs & Repos */}
        <Section id="orgs-repos" title="Organizations & Repositories">
          <div class="flex flex-col gap-3 px-4 py-3">
            <div class="flex items-center justify-between">
              <div>
                <p class="text-sm font-medium text-base-content">Organizations</p>
                <p class="text-xs text-base-content/60">
                  {config.selectedOrgs.length} selected
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOrgPanelOpen((v) => !v)}
                class="btn btn-sm btn-outline"
              >
                Manage Organizations
              </button>
            </div>
            <Show when={orgPanelOpen()}>
              <div class="rounded-lg border border-base-300 p-4">
                <OrgSelector
                  selected={config.selectedOrgs}
                  onChange={handleOrgsChange}
                />
              </div>
            </Show>

            <Show when={config.authMethod !== "pat"}>
              <div class="border-t border-base-300 pt-3">
                <div class="flex items-center justify-between">
                  <div>
                    <p class="text-sm font-medium text-base-content">
                      Organization Access
                    </p>
                    <p class="text-xs text-base-content/60">
                      Request access for restricted orgs on GitHub — new orgs sync when you return
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleGrantOrgs}
                    disabled={merging()}
                    class="btn btn-sm btn-outline"
                  >
                    {merging() ? "Syncing..." : "Manage org access"}
                  </button>
                </div>
              </div>
            </Show>

            <div class="border-t border-base-300 pt-3">
              <div class="flex items-center justify-between">
                <div>
                  <p class="text-sm font-medium text-base-content">Repositories</p>
                  <p class="text-xs text-base-content/60">
                    {config.selectedRepos.length + config.upstreamRepos.length} selected{config.upstreamRepos.length > 0 ? ` (${config.upstreamRepos.length} upstream)` : ""}
                  </p>
                  <Show when={config.selectedRepos.length > 50}>
                    <p class="text-xs text-warning">
                      Tracking {config.selectedRepos.length} repos will use significant API quota per poll cycle
                    </p>
                  </Show>
                  <Show when={config.monitoredRepos.length > 0}>
                    <p class="text-xs text-info flex items-center gap-1 mt-0.5">
                      <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width={2} aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                        <path stroke-linecap="round" stroke-linejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                      </svg>
                      Monitoring all: {monitoredRepoNames()}
                    </p>
                  </Show>
                </div>
                <button
                  type="button"
                  onClick={() => setRepoPanelOpen((v) => !v)}
                  class="btn btn-sm btn-outline"
                >
                  Manage Repositories
                </button>
              </div>
            </div>
            <Show when={repoPanelOpen()}>
              <div class="rounded-lg border border-base-300 p-4">
                <RepoSelector
                  selectedOrgs={config.selectedOrgs}
                  selected={config.selectedRepos}
                  onChange={handleReposChange}
                  showUpstreamDiscovery={true}
                  upstreamRepos={config.upstreamRepos}
                  onUpstreamChange={handleUpstreamChange}
                  trackedUsers={config.trackedUsers}
                  monitoredRepos={config.monitoredRepos}
                  onMonitorToggle={setMonitoredRepo}
                />
              </div>
            </Show>
          </div>
        </Section>

        {/* Section 2: Tracked Users */}
        <Section id="tracked-users" title="Tracked Users">
          <div class="flex flex-col gap-3 px-4 py-3">
            <p class="text-xs text-base-content/60">
              Track another GitHub user's issues and pull requests alongside yours.
            </p>
            <TrackedUsersSection
              users={config.trackedUsers}
              onSave={(users) => saveWithFeedback({ trackedUsers: users })}
            />
          </div>
        </Section>

        {/* Section 3: Refresh */}
        <Section id="refresh" title="Refresh">
          <SettingRow
            label="Refresh interval"
            description="How often to poll GitHub for new data"
          >
            <Select
              options={refreshOptions}
              optionValue="value"
              optionTextValue="label"
              value={refreshOptions.find((opt) => opt.value === config.refreshInterval) ?? null}
              disabled={schemaStale()}
              onChange={(opt) => opt && saveWithFeedback({ refreshInterval: opt.value })}
              itemComponent={(itemProps) => (
                <Select.Item
                  item={itemProps.item}
                  class="px-3 py-2 cursor-pointer hover:bg-base-200 data-[highlighted]:bg-base-200 outline-none"
                >
                  <Select.ItemLabel>{itemProps.item.rawValue.label}</Select.ItemLabel>
                </Select.Item>
              )}
            >
              <Select.Trigger class="select select-sm">
                <Select.Value<NumberSelectOption>>
                  {(state) => state.selectedOption()?.label ?? ""}
                </Select.Value>
              </Select.Trigger>
              <Select.Portal>
                <Select.Content class="bg-base-100 border border-base-300 rounded-lg shadow-lg z-50 py-1">
                  <Select.Listbox />
                </Select.Content>
              </Select.Portal>
            </Select>
          </SettingRow>
          <SettingRow
            label="CI status refresh"
            labelSuffix={<InfoTooltip content="Targeted refresh for in-flight CI checks and pending PR status. Separate from the full refresh cycle." />}
            description="How often to re-check in-flight CI checks and workflow runs (10-120s)"
          >
            <input
              type="number"
              min={10}
              max={120}
              value={config.hotPollInterval}
              onInput={(e) => {
                const val = parseInt(e.currentTarget.value, 10);
                if (!isNaN(val) && val >= 10 && val <= 120) {
                  saveWithFeedback({ hotPollInterval: val });
                }
              }}
              class="input input-sm w-20"
            />
          </SettingRow>
        </Section>

        {/* Section 4: API Usage */}
        <Section id="api-usage" title="API Usage">
          <div class="px-4 py-3 flex flex-col gap-3">
            <Show
              when={usageSnapshot().length > 0}
              fallback={<p class="p-4 text-base-content/50">No API calls tracked yet.</p>}
            >
              <div class="overflow-x-auto">
                <table class="table table-xs">
                  <thead>
                    <tr>
                      <th>Source</th>
                      <th>Pool</th>
                      <th>Usage</th>
                      <th>Last Called</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={usageSnapshot()}>
                      {(record) => (
                        <tr>
                          <td>{SOURCE_LABELS[record.source] ?? record.source}</td>
                          <td>
                            <Show
                              when={record.pool === "graphql"}
                              fallback={<span class="badge badge-xs badge-outline">core</span>}
                            >
                              <span class="badge badge-xs badge-ghost">graphql</span>
                            </Show>
                          </td>
                          <td class="tabular-nums">{record.count.toLocaleString()}</td>
                          <td>{relativeTime(new Date(record.lastCalledAt).toISOString())}</td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={2} class="font-medium">Total</td>
                      <td class="tabular-nums font-medium">
                        {usageSnapshot().reduce((sum, r) => sum + r.count, 0).toLocaleString()}
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </Show>
            <div class="flex items-center justify-between flex-wrap gap-2">
              <Show when={getUsageResetAt() != null}>
                <p class="text-xs text-base-content/60">
                  Window resets at {new Date(getUsageResetAt()!).toLocaleTimeString()}
                </p>
              </Show>
              <button
                type="button"
                onClick={() => resetUsageData()}
                class="btn btn-xs btn-ghost"
              >
                Reset usage
              </button>
            </div>
          </div>
        </Section>

        {/* ── Display ────────────────────────────────────────────────────── */}
        <p class="text-xs font-semibold uppercase tracking-wider text-base-content/40 px-1">Display</p>
        {/* Section 5: Appearance */}
        <Section id="appearance" title="Appearance">
          <div class="px-4 py-2 border-b border-base-300">
            <p class="text-sm font-medium text-base-content mb-2">Theme</p>
            <ThemePicker />
          </div>
          <div class="px-4 py-2 border-b border-base-300">
            <p class="text-sm font-medium text-base-content mb-2">View density</p>
            <DensityPicker />
          </div>
          <SettingRow
            label="Items per page"
            description="Number of items to show in each tab"
          >
            <Select
              options={itemsPerPageOptions}
              optionValue="value"
              optionTextValue="label"
              value={itemsPerPageOptions.find((opt) => opt.value === config.itemsPerPage) ?? null}
              disabled={schemaStale()}
              onChange={(opt) => opt && saveWithFeedback({ itemsPerPage: opt.value })}
              itemComponent={(itemProps) => (
                <Select.Item
                  item={itemProps.item}
                  class="px-3 py-2 cursor-pointer hover:bg-base-200 data-[highlighted]:bg-base-200 outline-none"
                >
                  <Select.ItemLabel>{itemProps.item.rawValue.label}</Select.ItemLabel>
                </Select.Item>
              )}
            >
              <Select.Trigger class="select select-sm">
                <Select.Value<NumberSelectOption>>
                  {(state) => state.selectedOption()?.label ?? ""}
                </Select.Value>
              </Select.Trigger>
              <Select.Portal>
                <Select.Content class="bg-base-100 border border-base-300 rounded-lg shadow-lg z-50 py-1">
                  <Select.Listbox />
                </Select.Content>
              </Select.Portal>
            </Select>
          </SettingRow>
        </Section>

        {/* Section 6: Tabs */}
        <Section id="tabs" title="Tabs">
          <SettingRow
            label="Default tab"
            description="Tab shown when opening the dashboard fresh"
          >
            <Select
              options={tabOptions()}
              optionValue="value"
              optionTextValue="label"
              value={tabOptions().find((opt) => opt.value === config.defaultTab) ?? null}
              disabled={schemaStale()}
              onChange={(opt) => opt && saveWithFeedback({ defaultTab: opt.value })}
              itemComponent={(itemProps) => (
                <Select.Item
                  item={itemProps.item}
                  class="px-3 py-2 cursor-pointer hover:bg-base-200 data-[highlighted]:bg-base-200 outline-none"
                >
                  <Select.ItemLabel>{itemProps.item.rawValue.label}</Select.ItemLabel>
                </Select.Item>
              )}
            >
              <Select.Trigger class="select select-sm">
                <Select.Value<StringSelectOption>>
                  {(state) => state.selectedOption()?.label ?? ""}
                </Select.Value>
              </Select.Trigger>
              <Select.Portal>
                <Select.Content class="bg-base-100 border border-base-300 rounded-lg shadow-lg z-50 py-1">
                  <Select.Listbox />
                </Select.Content>
              </Select.Portal>
            </Select>
          </SettingRow>
          <SettingRow
            label="Remember last tab"
            description="Return to the last active tab on revisit"
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={config.rememberLastTab}
              aria-label="Remember last tab"
              checked={config.rememberLastTab}
              onChange={(e) => saveWithFeedback({ rememberLastTab: e.currentTarget.checked })}
              class="toggle toggle-primary"
            />
          </SettingRow>
          <SettingRow
            label="Enable tracked items"
            description="Show a Tracked tab to pin issues and PRs for quick access"
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={config.enableTracking}
              aria-label="Enable tracked items"
              checked={config.enableTracking}
              onChange={(e) => {
                const val = e.currentTarget.checked;
                saveWithFeedback({
                  enableTracking: val,
                  ...(!val && config.defaultTab === "tracked" ? { defaultTab: "issues" as const } : {}),
                });
                if (!val && viewState.lastActiveTab === "tracked") {
                  updateViewState({ lastActiveTab: "issues" });
                }
              }}
              class="toggle toggle-primary"
            />
          </SettingRow>
        </Section>

        {/* Section 7: Custom Tabs */}
        <Section id="custom-tabs" title="Custom Tabs" description="Create custom views with saved filters and scoping">
          <CustomTabsSection
            availableOrgs={[...new Set(config.selectedRepos.map((r) => r.owner))]}
            availableRepos={config.selectedRepos}
          />
        </Section>

        {/* ── Integrations ──────────────────────────────────────────────── */}
        <p class="text-xs font-semibold uppercase tracking-wider text-base-content/40 px-1">Integrations</p>
        {/* Section 8: GitHub Actions */}
        <Section id="actions" title="GitHub Actions">
          <SettingRow
            label="Show Actions tab"
            description="Show the Actions tab and track workflow runs. Disable to reduce API usage and simplify the dashboard."
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={config.enableActions}
              aria-label="Show Actions tab"
              checked={config.enableActions}
              onChange={(e) => {
                const val = e.currentTarget.checked;
                const needsDefaultReset = !val && isActionsBasedTab(config.defaultTab, config.customTabs);
                const needsLastTabReset = !val && isActionsBasedTab(viewState.lastActiveTab, config.customTabs);
                saveWithFeedback({
                  enableActions: val,
                  ...(needsDefaultReset ? { defaultTab: "issues" as const } : {}),
                  ...(!val ? { notifications: { ...config.notifications, workflowRuns: false } } : {}),
                });
                if (needsLastTabReset) {
                  updateViewState({ lastActiveTab: "issues" });
                }
              }}
              class="toggle toggle-primary"
            />
          </SettingRow>
          <SettingRow
            label="Max workflows per repo"
            description="Number of active workflows to track per repository (1–20)"
          >
            <input
              type="number"
              min={1}
              max={20}
              value={config.maxWorkflowsPerRepo}
              disabled={!config.enableActions}
              onInput={(e) => {
                const val = parseInt(e.currentTarget.value, 10);
                if (!isNaN(val) && val >= 1 && val <= 20) {
                  saveWithFeedback({ maxWorkflowsPerRepo: val });
                }
              }}
              class={`input input-sm w-20${!config.enableActions ? " opacity-50" : ""}`}
            />
          </SettingRow>
          <SettingRow
            label="Max runs per workflow"
            description="Number of recent runs to show per workflow (1–10)"
          >
            <input
              type="number"
              min={1}
              max={10}
              value={config.maxRunsPerWorkflow}
              disabled={!config.enableActions}
              onInput={(e) => {
                const val = parseInt(e.currentTarget.value, 10);
                if (!isNaN(val) && val >= 1 && val <= 10) {
                  saveWithFeedback({ maxRunsPerWorkflow: val });
                }
              }}
              class={`input input-sm w-20${!config.enableActions ? " opacity-50" : ""}`}
            />
          </SettingRow>
        </Section>

        {/* Section 9: Notifications */}
        <Section id="notifications" title="Notifications">
          <SettingRow
            label="Enable notifications"
            description="Show browser notifications for new activity"
          >
            <div class="flex items-center gap-3">
              <Show when={notifPermission() !== "granted" && !config.notifications.enabled}>
                <button
                  type="button"
                  onClick={() => void handleRequestNotificationPermission()}
                  class="btn btn-ghost btn-xs"
                >
                  Grant permission
                </button>
              </Show>
              <Show when={notifPermission() === "denied"}>
                <span class="text-xs text-error">
                  Permission denied in browser
                </span>
              </Show>
              <input
                type="checkbox"
                role="switch"
                aria-checked={config.notifications.enabled}
                aria-label="Enable notifications"
                checked={config.notifications.enabled}
                disabled={notifPermission() === "denied"}
                onChange={(e) => {
                  const val = e.currentTarget.checked;
                  if (val && notifPermission() !== "granted") {
                    void handleRequestNotificationPermission();
                  } else {
                    saveWithFeedback({
                      notifications: { ...config.notifications, enabled: val },
                    });
                  }
                }}
                class="toggle toggle-primary"
              />
            </div>
          </SettingRow>
          <SettingRow label="Issues" description="Notify when new issues are opened">
            <input
              type="checkbox"
              role="switch"
              aria-checked={config.notifications.issues}
              aria-label="Issues notifications"
              checked={config.notifications.issues}
              disabled={!config.notifications.enabled}
              onChange={(e) =>
                saveWithFeedback({
                  notifications: { ...config.notifications, issues: e.currentTarget.checked },
                })
              }
              class="toggle toggle-primary"
            />
          </SettingRow>
          <SettingRow label="Pull Requests" description="Notify when PRs are opened or updated">
            <input
              type="checkbox"
              role="switch"
              aria-checked={config.notifications.pullRequests}
              aria-label="Pull requests notifications"
              checked={config.notifications.pullRequests}
              disabled={!config.notifications.enabled}
              onChange={(e) =>
                saveWithFeedback({
                  notifications: { ...config.notifications, pullRequests: e.currentTarget.checked },
                })
              }
              class="toggle toggle-primary"
            />
          </SettingRow>
          <SettingRow
            label="Workflow Runs"
            description={!config.enableActions ? "Disabled — GitHub Actions is off" : "Notify when workflow runs complete"}
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={config.notifications.workflowRuns}
              aria-label="Workflow runs notifications"
              checked={config.notifications.workflowRuns}
              disabled={!config.notifications.enabled || !config.enableActions}
              onChange={(e) =>
                saveWithFeedback({
                  notifications: { ...config.notifications, workflowRuns: e.currentTarget.checked },
                })
              }
              class="toggle toggle-primary"
            />
          </SettingRow>
          <SettingRow
            label="Background refresh"
            description={
              config.refreshInterval === 0
                ? "Auto-refresh is Off, so background checks are off too."
                : "When notifications are on, one tab open on the dashboard keeps checking for new items while hidden. Browsers may delay or pause background tabs, so alerts can arrive late. Notifications only work while at least one GitHub Tracker tab is open on the dashboard."
            }
          >
            <Select
              options={backgroundRefreshOptions}
              optionValue="value"
              optionTextValue="label"
              value={backgroundRefreshOptions.find((opt) => opt.value === config.backgroundRefreshInterval) ?? null}
              disabled={!config.notifications.enabled || config.refreshInterval === 0 || schemaStale()}
              onChange={(opt) => opt && saveWithFeedback({ backgroundRefreshInterval: opt.value })}
              itemComponent={(itemProps) => (
                <Select.Item
                  item={itemProps.item}
                  class="px-3 py-2 cursor-pointer hover:bg-base-200 data-[highlighted]:bg-base-200 outline-none"
                >
                  <Select.ItemLabel>{itemProps.item.rawValue.label}</Select.ItemLabel>
                </Select.Item>
              )}
            >
              <Select.Trigger aria-label="Background refresh" class="select select-sm">
                <Select.Value<NumberSelectOption>>
                  {(state) => state.selectedOption()?.label ?? ""}
                </Select.Value>
              </Select.Trigger>
              <Select.Portal>
                <Select.Content class="bg-base-100 border border-base-300 rounded-lg shadow-lg z-50 py-1">
                  <Select.Listbox />
                </Select.Content>
              </Select.Portal>
            </Select>
          </SettingRow>
        </Section>

        {/* Section 10: MCP Server Relay */}
        <Section
          id="mcp-relay"
          title="MCP Server Relay"
          description="Allow a local MCP server to read dashboard data. Enable this if you use Claude Code or another AI client with the GitHub Tracker MCP server."
        >
          <SettingRow label="Enable relay">
            <input
              type="checkbox"
              role="switch"
              aria-checked={config.mcpRelayEnabled}
              aria-label="Enable MCP relay"
              class="toggle toggle-primary"
              checked={config.mcpRelayEnabled}
              onChange={(e) => saveWithFeedback({ mcpRelayEnabled: e.currentTarget.checked })}
            />
          </SettingRow>
          <Show when={config.mcpRelayEnabled}>
            <SettingRow label="Relay status">
              <span
                class={
                  getRelayStatus() === "connected"
                    ? "text-sm text-success"
                    : getRelayStatus() === "connecting"
                      ? "text-sm text-warning"
                      : "text-sm text-base-content/60"
                }
              >
                {getRelayStatus() === "connected"
                  ? "Connected"
                  : getRelayStatus() === "connecting"
                    ? "Connecting..."
                    : "Not connected"}
              </span>
            </SettingRow>
            <SettingRow label="Port">
              <input
                type="number"
                aria-label="MCP relay port"
                class="input input-sm w-24"
                value={config.mcpRelayPort}
                min={1024}
                max={65535}
                onBlur={(e) => {
                  const port = parseInt(e.currentTarget.value, 10);
                  if (port >= 1024 && port <= 65535) {
                    saveWithFeedback({ mcpRelayPort: port });
                  } else {
                    e.currentTarget.value = String(config.mcpRelayPort);
                  }
                }}
              />
            </SettingRow>
          </Show>
        </Section>

        {/* Section 11: Jira Cloud Integration */}
        <Section id="jira" title="Jira Cloud Integration">
            <Show
              when={isJiraAuthenticated() || config.jira?.enabled}
              fallback={
                <div class="flex flex-col gap-3 px-4 py-3">
                  <Show
                    when={!jiraApiMode()}
                    fallback={
                      <div class="flex flex-col gap-3">
                        <p class="text-xs text-base-content/60">
                          Enter your Atlassian email, an{" "}
                          <a
                            href="https://id.atlassian.com/manage-profile/security/api-tokens"
                            target="_blank"
                            rel="noopener noreferrer"
                            class="link link-primary"
                          >
                            API token
                          </a>
                          , and your Jira Cloud ID. Use <strong>Create API token</strong> (not "with
                          scopes") — it inherits your account's access to Jira projects. The token is
                          used read-only and encrypted before storage.
                        </p>
                        <input
                          type="email"
                          placeholder="your@email.com"
                          value={jiraApiEmail()}
                          onInput={(e) => setJiraApiEmail(e.currentTarget.value)}
                          class="input input-sm w-full"
                          aria-label="Atlassian account email"
                        />
                        <input
                          type="password"
                          placeholder="API token"
                          value={jiraApiToken()}
                          onInput={(e) => setJiraApiToken(e.currentTarget.value)}
                          class="input input-sm w-full"
                          aria-label="Atlassian API token"
                        />
                        <div class="flex items-center gap-1">
                          <span class="text-sm text-base-content/60 shrink-0">https://</span>
                          <input
                            type="text"
                            placeholder="yoursite"
                            value={jiraApiSubdomain()}
                            onInput={(e) => setJiraApiSubdomain(e.currentTarget.value)}
                            class="input input-sm w-32"
                            aria-label="Jira site name"
                          />
                          <span class="text-sm text-base-content/60">.atlassian.net</span>
                        </div>
                        <Show when={jiraApiError()}>
                          <p class="text-xs text-error">{jiraApiError()}</p>
                        </Show>
                        <div class="flex gap-2">
                          <button
                            type="button"
                            onClick={() => void handleJiraApiTokenConnect()}
                            disabled={jiraApiConnecting()}
                            class="btn btn-sm btn-primary"
                          >
                            {jiraApiConnecting() ? "Connecting..." : "Connect"}
                          </button>
                          <button
                            type="button"
                            onClick={() => { setJiraApiMode(false); setJiraApiError(null); setJiraApiSubdomain(""); }}
                            class="btn btn-sm btn-ghost"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    }
                  >
                    <p class="text-xs text-base-content/60">
                      Connect your Jira Cloud account to see assigned issues and detect Jira keys in GitHub items.
                    </p>
                    <div class="flex gap-2 flex-wrap">
                      <Show when={jiraEnabled}>
                        <button
                          type="button"
                          onClick={handleJiraOAuthConnect}
                          class="btn btn-sm btn-primary"
                        >
                          Connect with Jira OAuth
                        </button>
                      </Show>
                      <button
                        type="button"
                        onClick={() => setJiraApiMode(true)}
                        aria-expanded={jiraApiMode()}
                        class={jiraEnabled ? "btn btn-sm btn-outline" : "btn btn-sm btn-primary"}
                      >
                        Use API token
                      </button>
                    </div>
                  </Show>
                </div>
              }
            >
              <Show when={!isJiraAuthenticated()}>
                <div role="alert" data-testid="jira-settings-expired-banner" class="mx-4 mt-3 alert alert-warning text-xs flex items-center justify-between gap-2">
                  <span>
                    {config.jira?.authMethod === "token"
                      ? "Your Jira API token has expired or is invalid. Replace your token below to resume syncing — all your Jira settings are preserved."
                      : "Your Jira OAuth session has expired. Reconnect below to resume syncing — all your Jira settings are preserved."}
                  </span>
                  <Show when={config.jira?.authMethod === "token" && !showReplaceJiraToken()}>
                    <button
                      type="button"
                      onClick={() => openReplaceJiraTokenPanel(true, true)}
                      class="btn btn-xs btn-neutral shrink-0"
                    >
                      Replace token
                    </button>
                  </Show>
                  <Show when={config.jira?.authMethod !== "token" && jiraEnabled}>
                    <button
                      type="button"
                      onClick={handleJiraOAuthConnect}
                      class="btn btn-xs btn-neutral shrink-0"
                    >
                      Reconnect
                    </button>
                  </Show>
                </div>
              </Show>
              <SettingRow
                label="Connected site"
                description={jiraAuth()?.siteUrl ?? config.jira?.siteUrl ?? ""}
              >
                <span class="text-sm font-medium">{jiraAuth()?.siteName ?? config.jira?.siteName ?? ""}</span>
              </SettingRow>
              <SettingRow
                label="Auth method"
                description="How this Jira integration authenticates"
              >
                <div class="flex items-center gap-2">
                  <span class="text-sm">{config.jira?.authMethod === "token" ? "API Token" : "OAuth"}</span>
                  <Show when={config.jira?.authMethod === "token"}>
                    <button
                      ref={(el) => { replaceJiraButtonRef = el; }}
                      type="button"
                      onClick={() => {
                        if (!showReplaceJiraToken()) {
                          openReplaceJiraTokenPanel(true, true);
                        } else {
                          closeReplaceJiraTokenPanel(false);
                        }
                      }}
                      class={isJiraAuthenticated() ? "btn btn-xs btn-outline" : "btn btn-xs btn-warning"}
                      aria-expanded={showReplaceJiraToken()}
                      aria-controls="replace-jira-token-panel"
                    >
                      Replace
                    </button>
                  </Show>
                </div>
              </SettingRow>
              <Show when={showReplaceJiraToken()}>
                <div
                  id="replace-jira-token-panel"
                  class={`mx-4 my-3 p-4 rounded-lg border-2 shadow-sm flex flex-col gap-2.5 transition-shadow ${
                    isJiraAuthenticated()
                      ? "border-primary/40 bg-primary/5"
                      : "border-warning/60 bg-warning/10"
                  }${highlightReplaceJiraToken() ? " animate-reorder-highlight ring-2 ring-warning" : ""}`}
                >
                  <div class="flex items-center justify-between">
                    <span class="text-xs font-semibold text-base-content">
                      Replace Jira API Token
                    </span>
                  </div>
                  <p class="text-xs text-base-content/70">
                    Generate a new token at{" "}
                    <a
                      href="https://id.atlassian.com/manage-profile/security/api-tokens"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="link link-primary font-medium"
                    >
                      Atlassian API tokens
                    </a>{" "}
                    (use <strong>Create API token</strong>, not "with scopes").
                  </p>
                  <form onSubmit={(e) => { e.preventDefault(); void handleReplaceJiraToken(); }}>
                    <div class="flex flex-col gap-2">
                      <input
                        type="email"
                        placeholder="your@email.com"
                        class="input input-sm w-full"
                        aria-label="Atlassian account email"
                        value={replaceJiraEmail()}
                        onInput={(e) => setReplaceJiraEmail(e.currentTarget.value)}
                      />
                      <input
                        ref={(el) => { replaceJiraTokenInputRef = el; }}
                        type="password"
                        autocomplete="new-password"
                        placeholder="New Atlassian API token"
                        class={`input input-sm w-full${replaceJiraError() ? " input-error" : ""}`}
                        aria-label="New Atlassian API token"
                        aria-invalid={!!replaceJiraError()}
                        aria-describedby={replaceJiraError() ? "replace-jira-token-error" : undefined}
                        value={replaceJiraTokenInput()}
                        onInput={(e) => setReplaceJiraTokenInput(e.currentTarget.value)}
                      />
                      <Show when={replaceJiraError()}>
                        <p id="replace-jira-token-error" role="alert" class="text-error text-xs">{replaceJiraError()}</p>
                      </Show>
                      <div class="flex gap-2">
                        <button
                          type="submit"
                          disabled={replaceJiraSubmitting()}
                          aria-busy={replaceJiraSubmitting()}
                          class="btn btn-sm btn-primary"
                        >
                          {replaceJiraSubmitting() ? "Validating..." : "Replace token"}
                        </button>
                        <button
                          type="button"
                          onClick={() => closeReplaceJiraTokenPanel(true)}
                          class="btn btn-sm btn-ghost"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  </form>
                </div>
              </Show>
              <SettingRow
                label="Issue key detection"
                description="Detect Jira issue keys in GitHub issue and PR titles"
              >
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={config.jira?.issueKeyDetection ?? true}
                  aria-label="Issue key detection"
                  checked={config.jira?.issueKeyDetection ?? true}
                  onChange={(e) => updateJiraConfig({ issueKeyDetection: e.currentTarget.checked })}
                  class="toggle toggle-primary"
                />
              </SettingRow>
              <SettingRow
                label="Expand issue details"
                description="Show custom field pills on Jira issues by default"
              >
                <input
                  type="checkbox"
                  checked={config.jira?.expandIssueDetails ?? false}
                  onChange={(e) => updateJiraConfig({ expandIssueDetails: e.currentTarget.checked })}
                  class="toggle toggle-primary"
                />
              </SettingRow>
              <SettingRow
                label="Custom Fields"
                description={
                  (config.jira?.customFields ?? []).length > 0
                    ? (config.jira?.customFields ?? []).map((f) => f.name).join(", ")
                    : "None configured"
                }
              >
                <button
                  type="button"
                  class="btn btn-sm btn-outline"
                  disabled={!isJiraAuthenticated()}
                  onClick={() => {
                    setShowFieldPicker((v) => !v);
                    setTimeout(() => { document.querySelector<HTMLElement>("[data-picker-search]")?.focus(); }, 0);
                  }}
                  aria-expanded={showFieldPicker()}
                >
                  Configure fields
                </button>
              </SettingRow>
              <Show when={showFieldPicker() && jiraClient()}>
                <div class="px-4 pb-3">
                  <JiraFieldPicker
                    client={jiraClient()!}
                    selectedFields={config.jira?.customFields ?? []}
                    onSave={(fields) => { updateJiraCustomFields(fields); setShowFieldPicker(false); }}
                    onCancel={() => setShowFieldPicker(false)}
                  />
                </div>
              </Show>
              <SettingRow
                label="Filter Scopes"
                description={
                  (config.jira?.customScopes ?? []).length > 0
                    ? (config.jira?.customScopes ?? []).map((s) => s.name).join(", ")
                    : "None configured"
                }
              >
                <button
                  type="button"
                  class="btn btn-sm btn-outline"
                  disabled={!isJiraAuthenticated()}
                  onClick={() => {
                    setShowScopePicker((v) => !v);
                    setTimeout(() => { document.querySelector<HTMLElement>("[data-picker-search]")?.focus(); }, 0);
                  }}
                  aria-expanded={showScopePicker()}
                >
                  Configure filter scopes
                </button>
              </SettingRow>
              <Show when={showScopePicker() && jiraClient()}>
                <div class="px-4 pb-3">
                  <JiraScopePicker
                    client={jiraClient()!}
                    selectedScopes={config.jira?.customScopes ?? []}
                    onSave={(scopes) => {
                      updateJiraCustomScopes(scopes);
                      setShowScopePicker(false);
                      // Stale scope guard: if the active Jira tab filter pointed at a
                      // custom scope that was just removed, reset it before it can fire
                      // an invalid JQL query (BUG-008).
                      const reset = staleJiraScopeReset(viewState.tabFilters.jiraAssigned.scope, scopes);
                      if (reset) setTabFilter("jiraAssigned", "scope", reset);
                    }}
                    onCancel={() => setShowScopePicker(false)}
                  />
                </div>
              </Show>
              <SettingRow
                label="Disconnect"
                description="Remove Jira connection and clear stored credentials"
              >
                <button
                  type="button"
                  onClick={handleJiraDisconnect}
                  class="btn btn-sm btn-error btn-outline"
                >
                  Disconnect
                </button>
              </SettingRow>
            </Show>
          </Section>

        {/* Section 12: Dependencies */}
        <Section id="dependencies" title="Dependencies">
          <SettingRow
            label="Dependencies tab"
            description="Auto-show a Dependencies tab when dependency bot PRs are detected"
          >
            <input
              type="checkbox"
              class="toggle toggle-primary"
              aria-label="Enable dependencies tab"
              checked={config.dependencies?.enabled ?? true}
              onChange={() => {
                const val = !(config.dependencies?.enabled ?? true);
                saveWithFeedback({
                  dependencies: { ...config.dependencies, enabled: val },
                  ...(!val && config.defaultTab === "dependencies" ? { defaultTab: "issues" as const } : {}),
                });
                if (!val && viewState.lastActiveTab === "dependencies") {
                  updateViewState({ lastActiveTab: "issues" });
                }
              }}
            />
          </SettingRow>
          <SettingRow
            label="Rebase label"
            description="Label name Renovate uses to signal a PR needs rebasing"
          >
            <input
              type="text"
              class="input input-sm w-40"
              aria-label="Rebase label"
              value={config.dependencies?.rebaseLabel ?? "rebase"}
              maxLength={50}
              placeholder="rebase"
              onInput={(e) => saveWithFeedback({ dependencies: { ...config.dependencies, rebaseLabel: e.currentTarget.value || "rebase" } })}
            />
          </SettingRow>
          <SettingRow
            label="Excluded repos/orgs"
            description="Hide specific repos or entire orgs from the Dependencies tab only — their dependency-bot PRs won't reappear in Pull Requests, but regular issues, pull requests, and workflow runs for those repos are unaffected"
          >
            <div class="flex items-center gap-3">
              <span class="text-xs text-base-content/60">
                {excludedCounts().orgs === 0 && excludedCounts().repos === 0
                  ? "None excluded"
                  : formatScopeSummary(excludedCounts().orgs, excludedCounts().repos, true)}
              </span>
              <button
                type="button"
                class="btn btn-sm btn-outline"
                onClick={() => setShowDependencyExclusionModal(true)}
              >
                Manage
              </button>
            </div>
          </SettingRow>
        </Section>

        {/* ── Account ─────────────────────────────────────────────────── */}
        <p class="text-xs font-semibold uppercase tracking-wider text-base-content/40 px-1">Account</p>
        {/* Section 13: Data */}
        <Section id="data" title="Data">
          {/* Authentication method */}
          <SettingRow
            label="Authentication"
            description={config.authMethod === "pat" ? "Signed in with Personal Access Token" : "Signed in with OAuth"}
          >
            <div class="flex items-center gap-2">
              <span class="text-sm">{config.authMethod === "pat" ? "Personal Access Token" : "OAuth"}</span>
              <Show when={config.authMethod === "pat"}>
                <button
                  ref={(el) => { replaceButtonRef = el; }}
                  type="button"
                  onClick={() => {
                    const opening = !showReplaceToken();
                    setShowReplaceToken(opening);
                    if (opening) {
                      setTimeout(() => replaceInputRef?.focus(), 0);
                    } else {
                      resetReplaceForm();
                    }
                  }}
                  class="btn btn-xs btn-outline"
                  aria-expanded={showReplaceToken()}
                  aria-controls="replace-token-panel"
                >
                  Replace
                </button>
              </Show>
            </div>
          </SettingRow>
          <Show when={showReplaceToken()}>
            <div id="replace-token-panel" class="px-4 py-3 flex flex-col gap-2">
              <form onSubmit={(e) => { e.preventDefault(); void handleReplaceToken(); }}>
                <div class="flex flex-col gap-2">
                  <input
                    ref={(el) => { replaceInputRef = el; }}
                    type="password"
                    autocomplete="new-password"
                    placeholder="ghp_... or github_pat_..."
                    class={`input input-sm w-full${replacePatError() ? " input-error" : ""}`}
                    aria-label="New personal access token"
                    aria-invalid={!!replacePatError()}
                    aria-describedby={replacePatError() ? "replace-pat-error" : undefined}
                    value={replacePatInput()}
                    onInput={(e) => setReplacePatInput(e.currentTarget.value)}
                  />
                  <Show when={replacePatError()}>
                    <p id="replace-pat-error" role="alert" class="text-error text-xs">{replacePatError()}</p>
                  </Show>
                  <label for="replace-pat-expiry" class="text-xs text-base-content/70">Expiration date (optional)</label>
                  <input
                    id="replace-pat-expiry"
                    type="date"
                    max="9999-12-31"
                    class={`input input-sm input-bordered w-full${replacePatExpiryError() ? " input-error" : ""}`}
                    aria-invalid={!!replacePatExpiryError()}
                    aria-describedby={replacePatExpiryError() ? "replace-pat-expiry-error" : undefined}
                    value={replacePatExpiry()}
                    onInput={(e) => {
                      setReplacePatExpiry(e.currentTarget.value);
                      setReplacePatExpiryError(null);
                    }}
                  />
                  <Show when={replacePatExpiryError()}>
                    <p id="replace-pat-expiry-error" role="alert" class="text-error text-xs">{replacePatExpiryError()}</p>
                  </Show>
                  <div class="flex gap-2">
                    <button
                      type="submit"
                      disabled={replaceSubmitting()}
                      aria-busy={replaceSubmitting()}
                      class="btn btn-sm btn-primary"
                    >
                      {replaceSubmitting() ? "Validating..." : "Replace token"}
                    </button>
                    <button
                      type="button"
                      onClick={() => { resetReplaceForm(); setShowReplaceToken(false); replaceButtonRef?.focus(); }}
                      class="btn btn-sm btn-ghost"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </Show>

          <Show when={config.authMethod === "pat"}>
            <SettingRow
              label="Token expiration reminder"
              description="Optional date to warn you before your PAT expires (stored locally only)"
            >
              <div class="flex items-center gap-2 flex-wrap">
                <Show
                  when={patExpiryStatus()}
                  fallback={<span class="text-xs text-base-content/50">Not set</span>}
                >
                  {(status) => (
                    <span class={`badge badge-sm ${PAT_EXPIRY_BADGE_CLASS[status().severity]}`}>
                      {formatPatExpiryBadgeLabel(status())}
                    </span>
                  )}
                </Show>
                <input
                  type="date"
                  max="9999-12-31"
                  aria-label="PAT expiration date"
                  aria-invalid={patExpiryError() !== null}
                  aria-describedby={patExpiryError() !== null ? "pat-expiry-error" : undefined}
                  class={`input input-xs input-bordered${patExpiryError() !== null ? " input-error" : ""}`}
                  value={config.patExpiresAt ?? ""}
                  onChange={(e) => {
                    const raw = e.currentTarget.value;
                    // Chromium fires change per segment while typing; skip partial entries until blur.
                    if (isPartialDateEntry(e.currentTarget)) return;
                    if (raw && !isValidPatExpiryDate(raw)) {
                      e.currentTarget.value = config.patExpiresAt ?? "";
                      setPatExpiryError(PAT_EXPIRY_INVALID_MESSAGE);
                      return;
                    }
                    setPatExpiryError(null);
                    const val = raw || null;
                    saveWithFeedback({ patExpiresAt: val });
                    clearPatExpiryDismissal();
                    checkPatExpiryReminder(config.authMethod, val);
                  }}
                  onBlur={(e) => {
                    if (!isPartialDateEntry(e.currentTarget)) return;
                    e.currentTarget.value = config.patExpiresAt ?? "";
                    setPatExpiryError(PAT_EXPIRY_INVALID_MESSAGE);
                  }}
                />
                <Show when={Boolean(config.patExpiresAt)}>
                  <button
                    type="button"
                    aria-label="Clear PAT expiration date"
                    class="btn btn-xs btn-ghost"
                    onClick={() => {
                      setPatExpiryError(null);
                      saveWithFeedback({ patExpiresAt: null });
                      clearPatExpiryDismissal();
                    }}
                  >
                    Clear
                  </button>
                </Show>
                <Show when={patExpiryError() !== null}>
                  <p id="pat-expiry-error" role="alert" class="text-error text-xs w-full">
                    {patExpiryError()}
                  </p>
                </Show>
              </div>
            </SettingRow>
          </Show>

          {/* Clear cache */}
          <SettingRow
            label="Clear cache"
            description="Remove all cached API responses from IndexedDB"
          >
            <Show
              when={!confirmClearCache()}
              fallback={
                <div class="flex items-center gap-2">
                  <span class="text-xs text-base-content/60">Are you sure?</span>
                  <button
                    type="button"
                    onClick={() => void handleClearCache()}
                    disabled={cacheClearing()}
                    class="btn btn-error btn-xs"
                  >
                    {cacheClearing() ? "Clearing..." : "Yes, clear"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearCache(false)}
                    class="btn btn-ghost btn-xs"
                  >
                    Cancel
                  </button>
                </div>
              }
            >
              <button
                type="button"
                onClick={() => void handleClearCache()}
                class="btn btn-sm btn-outline"
              >
                Clear cache
              </button>
            </Show>
          </SettingRow>

          {/* Export settings */}
          <SettingRow
            label="Export settings"
            description="Download your configuration as a JSON file"
          >
            <button
              type="button"
              onClick={handleOpenExportChoice}
              class="btn btn-sm btn-outline"
            >
              Export
            </button>
          </SettingRow>

          {/* Import settings */}
          <SettingRow
            label="Import settings"
            description="Replace your configuration from a previously exported JSON file"
          >
            <Show
              when={pendingImport()}
              fallback={
                <Show when={!credentialImport.credImport()}>
                  <input
                    ref={(el) => { importInputRef = el; }}
                    type="file"
                    accept="application/json,.json"
                    class="hidden"
                    aria-label="Import settings file"
                    onChange={(e) => void handleImportFileSelected(e)}
                  />
                  <button
                    type="button"
                    onClick={() => importInputRef?.click()}
                    class="btn btn-sm btn-outline"
                  >
                    Import
                  </button>
                </Show>
              }
            >
              <div class="flex items-center gap-2">
                <span class="text-xs text-base-content/60">This will replace your current settings — continue?</span>
                <button
                  type="button"
                  onClick={handleConfirmImport}
                  class="btn btn-warning btn-xs"
                >
                  Yes, import
                </button>
                <button
                  type="button"
                  onClick={handleCancelImport}
                  class="btn btn-ghost btn-xs"
                >
                  Cancel
                </button>
              </div>
            </Show>
          </SettingRow>

          {/* Reset all */}
          <SettingRow
            label="Reset all"
            description="Clear all settings, cache, and auth — reloads the page"
          >
            <Show
              when={!confirmReset()}
              fallback={
                <div class="flex items-center gap-2">
                  <span class="text-xs text-base-content/60">Are you sure?</span>
                  <button
                    type="button"
                    onClick={() => handleResetAll()}
                    class="btn btn-error btn-xs"
                  >
                    Yes, reset
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmReset(false)}
                    class="btn btn-ghost btn-xs"
                  >
                    Cancel
                  </button>
                </div>
              }
            >
              <button
                type="button"
                onClick={() => handleResetAll()}
                class="btn btn-sm btn-error btn-outline"
              >
                Reset all
              </button>
            </Show>
          </SettingRow>

          {/* Sign out */}
          <SettingRow
            label="Sign out"
            description="Clear auth tokens and return to login"
          >
            <button
              type="button"
              onClick={handleSignOut}
              class="btn btn-sm btn-outline"
            >
              Sign out
            </button>
          </SettingRow>

          {/* About */}
          <SettingRow
            label="About"
            description="Current build version and release history"
          >
            <div class="flex items-center gap-3 text-sm">
              <a
                href={isSafeGitHubUrl(RELEASES_URL) ? RELEASES_URL : undefined}
                target="_blank"
                rel="noopener noreferrer"
                class="font-mono text-xs link link-hover"
              >
                {displayVersion()}
              </a>
              <span aria-hidden="true" class="text-base-content/40">·</span>
              <button
                type="button"
                onClick={() => setShowWhatsNewDialog(true)}
                class="text-xs link link-hover"
              >
                What's new
              </button>
              <span aria-hidden="true" class="text-base-content/40">·</span>
              <a
                href={isSafeGitHubUrl(CHANGELOG_URL) ? CHANGELOG_URL : undefined}
                target="_blank"
                rel="noopener noreferrer"
                class="text-xs link link-hover"
              >
                Changelog
              </a>
            </div>
          </SettingRow>
        </Section>
        </fieldset>
          </div>
        </div>

        <WhatsNewDialog
          open={showWhatsNewDialog()}
          onOpenChange={setShowWhatsNewDialog}
        />

        <DependencyExclusionModal
          open={showDependencyExclusionModal()}
          onClose={() => setShowDependencyExclusionModal(false)}
          availableOrgs={dependencyExclusionOrgs()}
          availableRepos={dependencyExclusionPool()}
          excludedOrgs={config.dependencies?.excludedOrgs ?? []}
          excludedRepos={config.dependencies?.excludedRepos ?? []}
          onSave={(orgs, repos) =>
            saveWithFeedback({ dependencies: { ...config.dependencies, excludedOrgs: orgs, excludedRepos: repos } })
          }
        />

        {/* Export-choice dialog: config only vs. with encrypted credentials.
            On success the "with credentials" path closes this dialog and opens
            the one-time-code modal below — only one of the two is ever open.
            While a seal is in flight (exporting()), dismissal is blocked — both
            via onOpenChange (Escape/overlay click) and by disabling the other
            buttons — so a cancel-during-seal can't pop the one-time-code modal
            after the user has already backed out. */}
        <Dialog
          open={showExportChoice()}
          onOpenChange={(isOpen) => { if (!isOpen && !exporting()) setShowExportChoice(false); }}
          modal
        >
          <Dialog.Portal>
            <Dialog.Overlay class="fixed inset-0 bg-black/50 z-50" />
            <Dialog.Content class="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-full max-w-md bg-base-100 rounded-xl shadow-xl z-[51] p-6 flex flex-col gap-4">
              <Dialog.Title class="text-lg font-semibold">Export settings</Dialog.Title>
              <Dialog.Description class="text-sm text-base-content/70">
                Choose what to include in the exported file.
              </Dialog.Description>
              <button
                type="button"
                onClick={handleExportConfigOnly}
                disabled={exporting()}
                class="btn btn-sm btn-outline w-full justify-start"
              >
                Export config only
              </button>
              <div class="flex flex-col gap-2">
                <p id="export-credentials-warning" class="text-xs text-warning">
                  This is a one-time transfer, not a durable backup — the encrypted
                  credentials can be imported once and expire in 30 days.
                </p>
                <button
                  type="button"
                  onClick={() => void handleExportWithCredentials()}
                  disabled={exporting()}
                  aria-busy={exporting()}
                  aria-describedby="export-credentials-warning"
                  class="btn btn-sm btn-primary w-full justify-start"
                >
                  {exporting() ? "Preparing..." : "Export with encrypted credentials"}
                </button>
              </div>
              <div class="flex justify-end">
                <button
                  type="button"
                  onClick={() => { if (!exporting()) setShowExportChoice(false); }}
                  disabled={exporting()}
                  class="btn btn-sm btn-ghost"
                >
                  Cancel
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog>

        {/* One-time-code modal (encrypted export). Download is deferred until ack.
            Kobalte Dialog provides the focus trap + focus restoration that keeps
            the Export button from being re-fired behind the open modal. */}
        <Dialog
          open={exportCode() !== null}
          onOpenChange={(isOpen) => { if (!isOpen) handleDismissExportCode(); }}
          modal
        >
          <Dialog.Portal>
            <Dialog.Overlay class="fixed inset-0 bg-black/50 z-50" />
            <Dialog.Content class="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-full max-w-md bg-base-100 rounded-xl shadow-xl z-[51] p-6 flex flex-col gap-4">
              <Dialog.Title class="text-lg font-semibold">Save your one-time code</Dialog.Title>
              <Dialog.Description class="text-sm text-base-content/70">
                Save this code separately from the export file — you'll need both to restore
                credentials, and it's shown only once.
              </Dialog.Description>
              <Show when={exportCode()}>
                {(code) => (
                  <div class="flex items-center gap-2">
                    <code class="flex-1 select-all rounded bg-base-200 px-3 py-2 font-mono text-sm break-all">
                      {code()}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyExportCode()}
                      class="btn btn-sm btn-outline"
                    >
                      {codeCopied() ? "Copied" : "Copy"}
                    </button>
                  </div>
                )}
              </Show>
              <div class="flex justify-end gap-2">
                <button type="button" onClick={handleDismissExportCode} class="btn btn-sm btn-ghost">
                  Cancel
                </button>
                <button type="button" onClick={handleAcknowledgeExportCode} class="btn btn-sm btn-primary">
                  I've saved my code — download
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog>

        {/* Encrypted-credentials import dialog: one-time-code entry → identity confirm.
            Kobalte Dialog adds focus trap / Escape / scroll-lock / focus restore.
            While a network unseal is in flight the close controls are disabled so
            the single-use nonce can't be abandoned mid-flight. */}
        <Dialog
          open={credentialImport.credImport() !== null}
          onOpenChange={(isOpen) => { if (!isOpen && !credentialImport.unsealInFlight() && !committing()) handleCancelCredImport(); }}
          modal
        >
          <Dialog.Portal>
            <Dialog.Overlay class="fixed inset-0 bg-black/50 z-50" />
            <Dialog.Content class="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-full max-w-md bg-base-100 rounded-xl shadow-xl z-[51] p-6 flex flex-col gap-4">
              <Show
                when={credentialImport.resolvedCred()}
                fallback={
                  <Show
                    when={!credentialImport.terminalError()}
                    fallback={
                      <>
                        <Dialog.Title class="text-lg font-semibold">Credentials unavailable</Dialog.Title>
                        <p role="alert" class="text-sm text-error">{credentialImport.terminalError()}</p>
                        <div class="flex justify-end gap-2">
                          <button type="button" onClick={handleCancelCredImport} class="btn btn-sm btn-ghost">
                            Cancel
                          </button>
                          <button type="button" onClick={handleContinueWithoutCredentials} disabled={schemaStale()} class="btn btn-sm btn-primary">
                            Continue without credentials
                          </button>
                        </div>
                      </>
                    }
                  >
                    <Dialog.Title class="text-lg font-semibold">Restore encrypted credentials</Dialog.Title>
                    <p class="text-sm text-base-content/70">
                      Enter the one-time code shown when this file was exported.
                    </p>
                    <form onSubmit={(e) => { e.preventDefault(); void credentialImport.handleCodeSubmit(); }}>
                      <div class="flex items-center gap-2">
                        <input
                          type={credentialImport.showCode() ? "text" : "password"}
                          class="input input-sm w-full font-mono"
                          aria-label="One-time code"
                          autocomplete="off"
                          placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX"
                          value={credentialImport.codeInput()}
                          onInput={(e) => credentialImport.setCodeInput(e.currentTarget.value)}
                        />
                        <button
                          type="button"
                          onClick={() => credentialImport.setShowCode((v) => !v)}
                          class="btn btn-sm btn-ghost"
                          aria-pressed={credentialImport.showCode()}
                        >
                          {credentialImport.showCode() ? "Hide" : "Show"}
                        </button>
                      </div>
                      <Show when={credentialImport.error()}>
                        <p role="alert" class="text-error text-xs mt-2">{credentialImport.error()}</p>
                      </Show>
                      <div class="flex justify-end gap-2 mt-4">
                        <button type="button" onClick={handleCancelCredImport} disabled={credentialImport.unsealInFlight()} class="btn btn-sm btn-ghost">
                          Cancel
                        </button>
                        <button type="button" onClick={handleContinueWithoutCredentials} disabled={credentialImport.unsealInFlight() || schemaStale()} class="btn btn-sm btn-outline">
                          Continue without credentials
                        </button>
                        <button
                          type="submit"
                          disabled={credentialImport.unsealInFlight() || schemaStale()}
                          aria-busy={credentialImport.unsealInFlight()}
                          class="btn btn-sm btn-primary"
                        >
                          {credentialImport.unsealInFlight() ? "Checking..." : "Submit"}
                        </button>
                      </div>
                    </form>
                  </Show>
                }
              >
                {(rc) => (
                  <>
                    <Dialog.Title class="text-lg font-semibold">Confirm identity</Dialog.Title>
                    <div class="flex items-center gap-3">
                      <img
                        src={rc().identity.avatar_url}
                        alt=""
                        class="h-10 w-10 rounded-full"
                      />
                      <p class="text-sm">
                        This will sign you in as <strong>@{rc().identity.login}</strong> and replace
                        your current settings — continue?
                      </p>
                    </div>
                    <Show when={schemaStale()}>
                      <p role="alert" class="text-error text-xs">
                        This tab is on an older version. Reload this page, then import again.
                      </p>
                    </Show>
                    <div class="flex justify-end gap-2">
                      <button type="button" onClick={handleCancelCredImport} disabled={committing()} class="btn btn-sm btn-ghost">
                        Cancel
                      </button>
                      <button type="button" onClick={handleContinueWithoutCredentials} disabled={committing() || schemaStale()} class="btn btn-sm btn-outline">
                        Continue without credentials
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleConfirmCredImport()}
                        disabled={committing() || schemaStale()}
                        aria-busy={committing()}
                        class="btn btn-sm btn-primary"
                      >
                        {committing() ? "Importing..." : "Continue"}
                      </button>
                    </div>
                  </>
                )}
              </Show>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog>

        <footer class="mt-8 border-t border-base-300 pt-4 pb-8 text-xs text-base-content/50 text-center">
          <div class="flex items-center justify-center gap-3">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              class="link link-hover"
            >
              Source
            </a>
            <span aria-hidden="true">·</span>
            <a
              href={USER_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              class="link link-hover"
            >
              Guide
            </a>
            <span aria-hidden="true">·</span>
            <a
              href="/privacy"
              rel="external"
              class="link link-hover"
            >
              Privacy
            </a>
          </div>
        </footer>
      </div>
    </div>
  );
}
