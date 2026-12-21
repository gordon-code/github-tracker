import { test, expect } from "@playwright/test";
import { setupAuth } from "./helpers";

// Tooltips mount their Kobalte tree lazily on first pointer interaction. These tests drive a real
// browser pointer (and real :hover) rather than the happy-dom shim the unit tests rely on.

test.beforeEach(async ({ page }) => {
  await setupAuth(page);
  await page.goto("/dashboard");
});

test(
  "tooltip opens after the hover delay and closes when the pointer leaves",
  { tag: "@cross-browser" },
  async ({ page }) => {
    const trigger = page.getByRole("link", { name: /settings/i }).first();
    await expect(trigger).toBeVisible();
    const tooltip = page.getByRole("tooltip");

    await expect(tooltip).toHaveCount(0);
    await trigger.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText("Settings");

    await page.mouse.move(5, 400);
    await expect(tooltip).toHaveCount(0);
  },
);

test(
  "a pointer pass shorter than the hover delay never opens the tooltip",
  { tag: "@cross-browser" },
  async ({ page }) => {
    const trigger = page.getByRole("link", { name: /settings/i }).first();
    await expect(trigger).toBeVisible();
    const box = await trigger.boundingBox();
    if (!box) throw new Error("trigger has no bounding box");

    // Enter and leave with single moves, so the lazily created trigger never sees a pointerleave.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.move(5, 400);

    // Outlast the 300ms hover delay; the :hover re-check must keep the tooltip closed.
    await page.waitForTimeout(600);
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    // The pass did reach the trigger: the placeholder was swapped for Kobalte's (closed) trigger.
    const wrapper = trigger.locator("xpath=ancestor::span[contains(@class, 'inline-flex')][1]");
    await expect(wrapper).toHaveAttribute("data-closed", "");
  },
);
