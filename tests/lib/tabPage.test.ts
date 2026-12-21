import { describe, it, expect } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { createTabPage } from "../../src/app/lib/tabPage";

function setup(initialCount = 5, initialTab?: string) {
  let dispose!: () => void;
  const ctx = createRoot((d) => {
    dispose = d;
    const [count, setCount] = createSignal(initialCount);
    const [tab, setTab] = createSignal<string | undefined>(initialTab);
    const [page, setPage] = createTabPage(count, tab);
    return { page, setPage, setCount, setTab };
  });
  return { ...ctx, dispose };
}

describe("createTabPage", () => {
  it("starts on the first page and follows setPage", () => {
    const t = setup();
    expect(t.page()).toBe(0);
    t.setPage(2);
    expect(t.page()).toBe(2);
    t.dispose();
  });

  it("clamps to the last page when the page count shrinks", () => {
    const t = setup(5);
    t.setPage(4);
    t.setCount(2);
    expect(t.page()).toBe(1);
    t.dispose();
  });

  it("keeps the page when the page count grows", () => {
    const t = setup(3);
    t.setPage(2);
    t.setCount(6);
    expect(t.page()).toBe(2);
    t.dispose();
  });

  it("does not reset on mount", () => {
    let dispose!: () => void;
    const page = createRoot((d) => {
      dispose = d;
      const [count] = createSignal(5);
      const [tab] = createSignal<string | undefined>("tab-a");
      const [p, setP] = createTabPage(count, tab);
      // Set before the root's initial effects run; a non-deferred reset would undo it.
      setP(3);
      return p;
    });
    expect(page()).toBe(3);
    dispose();
  });

  it("returns to the first page when the custom tab changes", () => {
    const t = setup(5, "tab-a");
    t.setPage(3);
    t.setTab("tab-b");
    expect(t.page()).toBe(0);
    t.dispose();
  });

  it("keeps the page when the custom tab object is replaced with the same id", () => {
    let dispose!: () => void;
    const t = createRoot((d) => {
      dispose = d;
      const [count] = createSignal(5);
      const [tabObj, setTabObj] = createSignal({ id: "tab-a", name: "A" });
      const [page, setPage] = createTabPage(count, () => tabObj().id);
      return { page, setPage, setTabObj };
    });
    t.setPage(3);
    t.setTabObj({ id: "tab-a", name: "A renamed" });
    expect(t.page()).toBe(3);
    dispose();
  });

  it("returns to the first page when switching from the built-in tab to a custom tab", () => {
    const t = setup(5, undefined);
    t.setPage(2);
    t.setTab("tab-a");
    expect(t.page()).toBe(0);
    t.dispose();
  });
});
