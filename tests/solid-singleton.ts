import { vi } from "vitest";

// Keep one Solid runtime per test file. When vite-plugin-solid inlines solid-js in test
// mode, vi.resetModules() makes re-imported modules evaluate a second copy while the
// test's static imports (render, createSignal, the JSX helpers) stay on the first.
// Owners and signals are not shared between copies, so onCleanup, onMount, and reactivity
// silently stop working. Vitest caches a mock factory's result across vi.resetModules(),
// so mocking each entry point with its real module pins the first copy.
vi.mock("solid-js", (importOriginal) => importOriginal());
vi.mock("solid-js/web", (importOriginal) => importOriginal());
vi.mock("solid-js/store", (importOriginal) => importOriginal());
