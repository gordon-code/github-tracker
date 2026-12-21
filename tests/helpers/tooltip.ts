import { fireEvent } from "@solidjs/testing-library";

/**
 * Hovers a Tooltip trigger and returns the live trigger element.
 *
 * Tooltip renders a plain placeholder span until the first pointerenter or focusin, then
 * replaces it with the Kobalte trigger and moves the children into the new element. The
 * element passed in is therefore detached after activation, and later events fired on it
 * (such as pointerleave) never reach the tooltip. This fires pointerenter and returns the
 * element that now wraps the original first child, which is the node to use for pointerleave.
 */
export function hoverTooltip(trigger: Element): HTMLElement {
  const firstChild = trigger.firstChild;
  if (!firstChild) {
    throw new Error("hoverTooltip needs a trigger with at least one child to re-locate it");
  }
  fireEvent.pointerEnter(trigger);
  const live = firstChild.parentElement;
  if (!live || !live.isConnected) {
    throw new Error("hoverTooltip could not find the live trigger after activation");
  }
  return live;
}

/** True while any Kobalte tooltip content is in its expanded (open) state. */
export function isTooltipOpen(): boolean {
  return document.querySelector('[role="tooltip"][data-expanded]') !== null;
}
