import { flushConfigPersistence } from "../stores/config";
import { flushViewPersistence } from "../stores/view";

export const CHUNK_RELOAD_KEY = "github-tracker:chunk-reload";
export const CHUNK_RELOAD_MAX_AGE = 10_000;

/**
 * Reloads the page to pick up current hashed assets after a dynamic import
 * failed (a tab that outlived a deploy). Reloads at most once per
 * CHUNK_RELOAD_MAX_AGE so a persistently missing chunk cannot cause a
 * reload loop. Flushes debounced store persistence before reloading.
 * Returns true when a reload was triggered.
 */
export function reloadOnceForStaleChunk(): boolean {
  const now = Date.now();
  try {
    const last = sessionStorage.getItem(CHUNK_RELOAD_KEY);
    const parsed = Number(last);
    if (!last || !Number.isFinite(parsed) || now - parsed > CHUNK_RELOAD_MAX_AGE) {
      sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
      flushConfigPersistence();
      flushViewPersistence();
      window.location.reload();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function handleVitePreloadError(event: Event): void {
  if (reloadOnceForStaleChunk()) {
    event.preventDefault();
  }
}

export function installChunkReloadHandler(): () => void {
  window.addEventListener("vite:preloadError", handleVitePreloadError);
  return () => {
    window.removeEventListener("vite:preloadError", handleVitePreloadError);
  };
}
