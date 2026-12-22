import { describe, expect, it, vi } from "vitest";
import { createRoot } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";

describe("Solid runtime", () => {
  it("stays the same instance across vi.resetModules()", async () => {
    vi.resetModules();

    const core = await import("solid-js");
    const store = await import("solid-js/store");
    const web = await import("solid-js/web");

    expect(core.createRoot).toBe(createRoot);
    expect(store.createStore).toBe(createStore);
    expect(web.render).toBe(render);
  });
});
