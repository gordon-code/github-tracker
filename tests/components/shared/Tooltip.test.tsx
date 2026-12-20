import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createSignal } from "solid-js";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import { Tooltip, InfoTooltip } from "../../../src/app/components/shared/Tooltip";
import { setSimulatedHover } from "../../setup";
import { hoverTooltip, isTooltipOpen } from "../../helpers/tooltip";

describe("Tooltip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders children correctly", () => {
    render(() => (
      <Tooltip content="Tooltip text">
        <button type="button">Click me</button>
      </Tooltip>
    ));
    expect(screen.getByRole("button", { name: "Click me" })).toBeTruthy();
  });

  it("trigger has inline-flex class", () => {
    const { container } = render(() => (
      <Tooltip content="Tooltip text">
        <span>Child</span>
      </Tooltip>
    ));
    const trigger = container.querySelector("span.inline-flex");
    expect(trigger).not.toBeNull();
  });

  it("focusable prop adds tabindex='0' to trigger span", () => {
    const { container } = render(() => (
      <Tooltip content="Tooltip text" focusable>
        <span>Badge</span>
      </Tooltip>
    ));
    const trigger = container.querySelector("span.inline-flex");
    expect(trigger?.getAttribute("tabindex")).toBe("0");
  });

  it("without focusable, trigger span has no tabindex", () => {
    const { container } = render(() => (
      <Tooltip content="Tooltip text">
        <span>Badge</span>
      </Tooltip>
    ));
    const trigger = container.querySelector("span.inline-flex");
    expect(trigger?.hasAttribute("tabindex")).toBe(false);
  });

  it("class prop merges with trigger span classes", () => {
    const { container } = render(() => (
      <Tooltip content="Tooltip text" class="relative z-10">
        <span>Child</span>
      </Tooltip>
    ));
    const trigger = container.querySelector("span.inline-flex");
    expect(trigger?.classList.contains("inline-flex")).toBe(true);
    expect(trigger?.classList.contains("relative")).toBe(true);
    expect(trigger?.classList.contains("z-10")).toBe(true);
  });

  it("tooltip content is not visible before hover", () => {
    render(() => (
      <Tooltip content="tooltip text">
        <span>Trigger</span>
      </Tooltip>
    ));
    expect(document.body.textContent).not.toContain("tooltip text");
  });

  it("shows tooltip content after 300ms hover delay", () => {
    const { container } = render(() => (
      <Tooltip content="tooltip text">
        <span>Trigger</span>
      </Tooltip>
    ));
    const trigger = container.querySelector("span.inline-flex")!;
    fireEvent.pointerEnter(trigger);
    // Content should not be visible before delay fires
    expect(document.body.textContent).not.toContain("tooltip text");
    vi.advanceTimersByTime(300);
    expect(document.body.textContent).toContain("tooltip text");
  });

  it("cancels tooltip if pointer leaves before 300ms delay", () => {
    const { container } = render(() => (
      <Tooltip content="tooltip text">
        <span>Trigger</span>
      </Tooltip>
    ));
    // The first pointerenter replaces the wrapper span, so re-query the trigger afterwards.
    fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
    const trigger = container.querySelector("span.inline-flex")!;
    vi.advanceTimersByTime(150);
    fireEvent.pointerLeave(trigger);
    vi.advanceTimersByTime(300);
    expect(document.body.textContent).not.toContain("tooltip text");
  });

  it("closes tooltip state when pointer leaves after it is visible", () => {
    const { container } = render(() => (
      <Tooltip content="tooltip text">
        <span>Trigger</span>
      </Tooltip>
    ));
    fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
    const trigger = container.querySelector("span.inline-flex")!;
    vi.advanceTimersByTime(300);
    expect(trigger.getAttribute("data-expanded")).toBe("");
    fireEvent.pointerLeave(trigger);
    // closeDelay is 100ms. Advance 300ms to cover both the 100ms closeDelay and Kobalte's
    // globalSkipDelayTimeout (300ms), so global tooltip state resets before the next test.
    vi.advanceTimersByTime(300);
    expect(trigger.hasAttribute("data-expanded")).toBe(false);
  });

  it("re-entering during closeDelay cancels the close timer", () => {
    const { container } = render(() => (
      <Tooltip content="tooltip text">
        <span>Trigger</span>
      </Tooltip>
    ));
    fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
    const trigger = container.querySelector("span.inline-flex")!;
    vi.advanceTimersByTime(300);
    expect(trigger.getAttribute("data-expanded")).toBe("");
    fireEvent.pointerLeave(trigger);
    // Re-enter within 100ms closeDelay — should cancel close
    vi.advanceTimersByTime(50);
    fireEvent.pointerEnter(trigger);
    // The tooltip should still be expanded (closeTimer was cancelled before it fired)
    expect(trigger.getAttribute("data-expanded")).toBe("");
    // Clean up: close the tooltip so Kobalte's global state resets
    fireEvent.pointerLeave(trigger);
    vi.advanceTimersByTime(500);
  });

  it("shows tooltip on focusIn (keyboard access)", () => {
    const { container } = render(() => (
      <Tooltip content="focus tooltip" focusable>
        <span>Badge</span>
      </Tooltip>
    ));
    const trigger = container.querySelector("span.inline-flex")!;
    fireEvent.focusIn(trigger);
    expect(document.body.textContent).toContain("focus tooltip");
  });

  it("closes tooltip state on focusOut", () => {
    const { container } = render(() => (
      <Tooltip content="focus tooltip" focusable>
        <span>Badge</span>
      </Tooltip>
    ));
    fireEvent.focusIn(container.querySelector("span.inline-flex")!);
    const trigger = container.querySelector("span.inline-flex")!;
    expect(trigger.getAttribute("data-expanded")).toBe("");
    fireEvent.focusOut(trigger);
    expect(trigger.hasAttribute("data-expanded")).toBe(false);
  });

  it("closes tooltip on Escape key via onOpenChange", () => {
    const { container } = render(() => (
      <Tooltip content="escape tooltip" focusable>
        <span>Badge</span>
      </Tooltip>
    ));
    // Open via focus (activation replaces the wrapper, so re-query the trigger)
    fireEvent.focusIn(container.querySelector("span.inline-flex")!);
    const trigger = container.querySelector("span.inline-flex")!;
    expect(trigger.getAttribute("data-expanded")).toBe("");
    // Escape should close via Kobalte's onOpenChange(false)
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(trigger.hasAttribute("data-expanded")).toBe(false);
    // Advance past Kobalte's globalSkipDelayTimeout (300ms) so global state resets
    vi.advanceTimersByTime(500);
  });

  it("forceClosed suppresses tooltip even after hover delay", () => {
    const { container } = render(() => (
      <Tooltip content="X" forceClosed={true}>
        <span>Trigger</span>
      </Tooltip>
    ));
    const trigger = container.querySelector("span.inline-flex")!;
    fireEvent.pointerEnter(trigger);
    vi.advanceTimersByTime(300);
    expect(document.body.textContent).not.toContain("X");
  });

  it("forceClosed={false} or omitted does not change existing hover behavior", () => {
    const { container: containerFalse } = render(() => (
      <Tooltip content="X" forceClosed={false}>
        <span>Trigger</span>
      </Tooltip>
    ));
    const triggerFalse = containerFalse.querySelector("span.inline-flex")!;
    const liveTriggerFalse = hoverTooltip(triggerFalse);
    vi.advanceTimersByTime(300);
    expect(document.body.textContent).toContain("X");
    fireEvent.pointerLeave(liveTriggerFalse);
    vi.advanceTimersByTime(500);
    expect(isTooltipOpen()).toBe(false);

    const { container: containerOmitted } = render(() => (
      <Tooltip content="Y">
        <span>Trigger</span>
      </Tooltip>
    ));
    const triggerOmitted = containerOmitted.querySelector("span.inline-flex")!;
    const liveTriggerOmitted = hoverTooltip(triggerOmitted);
    vi.advanceTimersByTime(300);
    expect(document.body.textContent).toContain("Y");
    // Clean up: close the tooltip and let Kobalte's global skip-delay warm state
    // reset, so later tests (e.g. InfoTooltip's real openDelay) aren't affected.
    fireEvent.pointerLeave(liveTriggerOmitted);
    vi.advanceTimersByTime(500);
    expect(isTooltipOpen()).toBe(false);
  });

  it("resets stale hover state when forceClosed transitions back to false", () => {
    const [forceClosed, setForceClosed] = createSignal(false);
    const { container } = render(() => (
      <Tooltip content="X" forceClosed={forceClosed()}>
        <span>Trigger</span>
      </Tooltip>
    ));
    fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
    const trigger = container.querySelector("span.inline-flex")!;
    vi.advanceTimersByTime(300);
    // Kobalte keeps the tooltip's content node mounted (for exit transitions) even once
    // closed, marking it data-closed rather than removing it — so once opened, textContent
    // checks can't distinguish open/closed. Check the data-expanded state instead, matching
    // this file's existing convention (see "forceClosed suppresses tooltip..." above).
    let tooltipContent = document.querySelector('[role="tooltip"]');
    expect(tooltipContent?.hasAttribute("data-expanded")).toBe(true);

    // Force-close while the pointer never leaves the trigger — isHovered stays stale as true.
    setForceClosed(true);
    tooltipContent = document.querySelector('[role="tooltip"]');
    expect(tooltipContent?.hasAttribute("data-expanded")).toBe(false);

    // Un-force-closing must not let the stale hover reopen the tooltip on its own.
    setForceClosed(false);
    tooltipContent = document.querySelector('[role="tooltip"]');
    expect(tooltipContent?.hasAttribute("data-expanded")).toBe(false);

    // A fresh hover still works normally afterward.
    fireEvent.pointerLeave(trigger);
    vi.advanceTimersByTime(500);
    fireEvent.pointerEnter(trigger);
    vi.advanceTimersByTime(300);
    tooltipContent = document.querySelector('[role="tooltip"]');
    expect(tooltipContent?.hasAttribute("data-expanded")).toBe(true);
    fireEvent.pointerLeave(trigger);
    vi.advanceTimersByTime(500);
  });

  describe("lazy activation", () => {
    const isOpen = () => document.querySelector('[role="tooltip"]')?.hasAttribute("data-expanded") === true;

    it("renders a plain wrapper with no Kobalte trigger state or content before any interaction", () => {
      const { container } = render(() => (
        <Tooltip content="idle text" focusable>
          <span>Badge</span>
        </Tooltip>
      ));
      const wrapper = container.querySelector("span.inline-flex")!;
      expect(wrapper).not.toBeNull();
      expect(wrapper.getAttribute("tabindex")).toBe("0");
      for (const attr of ["data-closed", "data-expanded", "aria-describedby", "type"]) {
        expect(wrapper.hasAttribute(attr)).toBe(false);
      }
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(document.body.textContent).not.toContain("idle text");
    });

    it("first interaction swaps the wrapper for a Kobalte trigger carrying tooltip state", () => {
      const { container } = render(() => (
        <Tooltip content="swap text">
          <span>Badge</span>
        </Tooltip>
      ));
      const placeholder = container.querySelector("span.inline-flex")!;
      fireEvent.pointerEnter(placeholder);
      const trigger = container.querySelector("span.inline-flex")!;
      expect(trigger).not.toBe(placeholder);
      expect(placeholder.isConnected).toBe(false);
      expect(trigger.hasAttribute("data-closed")).toBe(true);
      expect(container.querySelectorAll("span.inline-flex").length).toBe(1);
      fireEvent.pointerLeave(trigger);
      vi.advanceTimersByTime(500);
    });

    it("renders children exactly once and keeps their DOM identity across activation", () => {
      let renders = 0;
      let clicks = 0;
      function Probe() {
        renders += 1;
        return (
          <button type="button" data-testid="probe" onClick={() => { clicks += 1; }}>
            Probe
          </button>
        );
      }
      const { container } = render(() => (
        <Tooltip content="identity text">
          <Probe />
        </Tooltip>
      ));
      const probe = screen.getByTestId("probe");
      const placeholder = container.querySelector("span.inline-flex")!;
      expect(probe.parentElement).toBe(placeholder);
      expect(renders).toBe(1);

      fireEvent.pointerEnter(placeholder);
      const trigger = container.querySelector("span.inline-flex")!;
      expect(trigger).not.toBe(placeholder);
      expect(screen.getByTestId("probe")).toBe(probe);
      expect(probe.parentElement).toBe(trigger);
      expect(container.querySelectorAll('[data-testid="probe"]').length).toBe(1);
      expect(renders).toBe(1);

      // Handlers attached before activation still fire on the moved node.
      fireEvent.click(probe);
      expect(clicks).toBe(1);

      // Opening the tooltip afterwards does not re-render the children either.
      vi.advanceTimersByTime(300);
      expect(isOpen()).toBe(true);
      expect(renders).toBe(1);
      fireEvent.pointerLeave(trigger);
      vi.advanceTimersByTime(500);
    });

    it("keeps children created once when focus activates the tooltip", () => {
      let renders = 0;
      function Probe() {
        renders += 1;
        return <span data-testid="focus-probe">Badge</span>;
      }
      const { container } = render(() => (
        <Tooltip content="focus identity" focusable>
          <Probe />
        </Tooltip>
      ));
      const probe = screen.getByTestId("focus-probe");
      fireEvent.focusIn(container.querySelector("span.inline-flex")!);
      expect(screen.getByTestId("focus-probe")).toBe(probe);
      expect(probe.parentElement).toBe(container.querySelector("span.inline-flex"));
      expect(renders).toBe(1);
    });

    it("a tooltip first activated while forceClosed is true never opens", () => {
      const [forceClosed, setForceClosed] = createSignal(true);
      const { container } = render(() => (
        <Tooltip content="never shown" forceClosed={forceClosed()} focusable>
          <span>Trigger</span>
        </Tooltip>
      ));
      fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
      vi.advanceTimersByTime(300);
      expect(isOpen()).toBe(false);
      fireEvent.focusIn(container.querySelector("span.inline-flex")!);
      expect(isOpen()).toBe(false);

      // Lifting forceClosed resets the stale hover/focus state rather than revealing it.
      setForceClosed(false);
      vi.advanceTimersByTime(500);
      expect(isOpen()).toBe(false);
    });

    it("a tooltip first activated by focus while forceClosed is true never opens", () => {
      const { container } = render(() => (
        <Tooltip content="never shown" forceClosed={true} focusable>
          <span>Trigger</span>
        </Tooltip>
      ));
      fireEvent.focusIn(container.querySelector("span.inline-flex")!);
      vi.advanceTimersByTime(500);
      expect(isOpen()).toBe(false);
    });

    it("keeps focus on the trigger when focusing the wrapper activates the tooltip", async () => {
      const { container } = render(() => (
        <Tooltip content="focus kept" focusable>
          <span>Badge</span>
        </Tooltip>
      ));
      const placeholder = container.querySelector<HTMLElement>("span.inline-flex")!;
      placeholder.focus();

      // The wrapper is replaced synchronously; focus is handed to the new trigger in a microtask.
      await Promise.resolve();
      const trigger = container.querySelector<HTMLElement>("span.inline-flex")!;
      expect(trigger).not.toBe(placeholder);
      expect(document.activeElement).toBe(trigger);
      expect(isOpen()).toBe(true);
    });

    it("keeps focus on a focused child across activation", async () => {
      const { container } = render(() => (
        <Tooltip content="child focus kept">
          <button type="button">Action</button>
        </Tooltip>
      ));
      const button = screen.getByRole("button", { name: "Action" });
      button.focus();

      await Promise.resolve();
      expect(container.querySelector("span.inline-flex")!.contains(button)).toBe(true);
      expect(document.activeElement).toBe(button);
      expect(isOpen()).toBe(true);
    });

    it("does not steal focus the user already moved elsewhere during activation", async () => {
      const { container } = render(() => (
        <>
          <Tooltip content="no steal" focusable>
            <span>Badge</span>
          </Tooltip>
          <button type="button">Elsewhere</button>
        </>
      ));
      const placeholder = container.querySelector<HTMLElement>("span.inline-flex")!;
      placeholder.focus();
      const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
      elsewhere.focus();
      await Promise.resolve();
      expect(document.activeElement).toBe(elsewhere);
    });

    describe("hover-intent gate after placeholder activation", () => {
      it("does not open when the pointer left before 300ms without the new trigger seeing a pointerleave", () => {
        const { container } = render(() => (
          <Tooltip content="gated text">
            <span>Trigger</span>
          </Tooltip>
        ));
        fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
        vi.advanceTimersByTime(100);
        // The pointer left the old wrapper in the same tick it was replaced: browsers never send
        // the new trigger a pointerleave, so only the :hover check can stop the tooltip.
        setSimulatedHover(false);
        vi.advanceTimersByTime(500);
        expect(isOpen()).toBe(false);
        expect(document.body.textContent).not.toContain("gated text");
      });

      it("does not open when the pointer leaves the new trigger before 300ms", () => {
        const { container } = render(() => (
          <Tooltip content="gated text">
            <span>Trigger</span>
          </Tooltip>
        ));
        fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
        const trigger = container.querySelector("span.inline-flex")!;
        vi.advanceTimersByTime(100);
        fireEvent.pointerLeave(trigger);
        vi.advanceTimersByTime(500);
        expect(isOpen()).toBe(false);
      });

      it("opens at 300ms, not before, while the pointer is still over the trigger", () => {
        const { container } = render(() => (
          <Tooltip content="held text">
            <span>Trigger</span>
          </Tooltip>
        ));
        fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
        const trigger = container.querySelector("span.inline-flex")!;
        vi.advanceTimersByTime(299);
        expect(isOpen()).toBe(false);
        vi.advanceTimersByTime(1);
        expect(isOpen()).toBe(true);
        expect(trigger.getAttribute("data-expanded")).toBe("");
        fireEvent.pointerLeave(trigger);
        vi.advanceTimersByTime(500);
      });

      it("opens when hovering a child of the wrapper while the pointer stays over it", () => {
        render(() => (
          <Tooltip content="child hover">
            <button type="button">Child</button>
          </Tooltip>
        ));
        const child = screen.getByRole("button", { name: "Child" });
        // Pointer events target the deepest node; the wrapper's own pointerenter follows.
        fireEvent.pointerOver(child);
        fireEvent.pointerEnter(child.parentElement!);
        vi.advanceTimersByTime(300);
        expect(isOpen()).toBe(true);
        fireEvent.pointerLeave(child.parentElement!);
        vi.advanceTimersByTime(500);
      });

      it("a later pointerenter on the live trigger still opens normally after the gate suppressed the first attempt", () => {
        const { container } = render(() => (
          <Tooltip content="retry text">
            <span>Trigger</span>
          </Tooltip>
        ));
        fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
        setSimulatedHover(false);
        vi.advanceTimersByTime(500);
        expect(isOpen()).toBe(false);

        setSimulatedHover(null);
        const trigger = container.querySelector("span.inline-flex")!;
        fireEvent.pointerEnter(trigger);
        vi.advanceTimersByTime(300);
        expect(isOpen()).toBe(true);
        fireEvent.pointerLeave(trigger);
        vi.advanceTimersByTime(500);
      });
    });

    it("closes 100ms after pointerleave following activation", () => {
      const { container } = render(() => (
        <Tooltip content="close delay">
          <span>Trigger</span>
        </Tooltip>
      ));
      fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
      const trigger = container.querySelector("span.inline-flex")!;
      vi.advanceTimersByTime(300);
      expect(isOpen()).toBe(true);
      fireEvent.pointerLeave(trigger);
      vi.advanceTimersByTime(99);
      expect(isOpen()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(isOpen()).toBe(false);
      vi.advanceTimersByTime(500);
    });

    it("closes 100ms after the pointer moves away without a trigger pointerleave (Kobalte closeDelay)", () => {
      const { container } = render(() => (
        <Tooltip content="hover outside">
          <span>Trigger</span>
        </Tooltip>
      ));
      fireEvent.pointerEnter(container.querySelector("span.inline-flex")!);
      vi.advanceTimersByTime(300);
      expect(isOpen()).toBe(true);

      // A browser that never delivers pointerleave to the new trigger (pointer left before it
      // existed) is only noticed by Kobalte's document pointermove hover-outside check, which
      // closes after the root closeDelay.
      fireEvent.pointerMove(document.body, { clientX: 5000, clientY: 5000 });
      vi.advanceTimersByTime(99);
      expect(isOpen()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(isOpen()).toBe(false);
      vi.advanceTimersByTime(500);
    });
  });
});

describe("InfoTooltip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders (i) button with aria-label 'More information'", () => {
    render(() => <InfoTooltip content="Helpful info" />);
    const btn = screen.getByRole("button", { name: "More information" });
    expect(btn).toBeTruthy();
    expect(btn.textContent?.trim()).toBe("i");
  });

  it("button has cursor-help class", () => {
    render(() => <InfoTooltip content="Helpful info" />);
    const btn = screen.getByRole("button", { name: "More information" });
    expect(btn.classList.contains("cursor-help")).toBe(true);
  });

  it("shows tooltip content after hover (openDelay=300ms)", () => {
    render(() => <InfoTooltip content="helpful info text" />);
    const btn = screen.getByRole("button", { name: "More information" });
    fireEvent.pointerEnter(btn);
    expect(document.body.textContent).not.toContain("helpful info text");
    vi.advanceTimersByTime(300);
    expect(document.body.textContent).toContain("helpful info text");
  });
});
