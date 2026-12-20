import { children, createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from "solid-js";
import { Tooltip as KobalteTooltip } from "@kobalte/core/tooltip";
import type { JSX } from "solid-js";

// content is plain string — JSX children are intentionally not supported to avoid needing sanitization

const TOOLTIP_CONTENT_CLASS = "z-50 max-w-xs rounded bg-neutral px-2 py-1 text-xs text-neutral-content shadow-lg";

interface TooltipProps {
  content: string;
  placement?: "top" | "bottom" | "left" | "right";
  focusable?: boolean;
  class?: string;
  contentClass?: string;
  forceClosed?: boolean;
  children: JSX.Element;
}

type ActivationIntent = "hover" | "focus";

const TRIGGER_BASE_CLASS = "inline-flex items-center";

function triggerClass(extra: string | undefined) {
  return `${TRIGGER_BASE_CLASS}${extra ? ` ${extra}` : ""}`;
}

// Tooltips are rendered on every badge of every row, but most are never hovered or focused.
// Until the first pointer or focus interaction this renders only a plain wrapper span; the
// Kobalte tooltip tree (context, signals, timers, effects) is created on that first interaction.
export function Tooltip(props: TooltipProps) {
  // Resolved once in this scope so the child nodes are created exactly once and outlive the
  // placeholder branch. The same nodes are then placed into whichever wrapper is rendered.
  const resolved = children(() => props.children);
  const [activation, setActivation] = createSignal<ActivationIntent | null>(null);
  let placeholder: HTMLSpanElement | undefined;
  let focusToRestore: HTMLElement | null = null;

  const activate = (intent: ActivationIntent) => {
    if (activation() !== null) return;
    // Activation replaces the wrapper element synchronously, so record which element held focus
    // (the wrapper itself or one of its children) before that happens.
    const active = document.activeElement;
    focusToRestore =
      placeholder && active instanceof HTMLElement && placeholder.contains(active) ? active : null;
    setActivation(intent);
  };

  return (
    <Show
      when={activation()}
      fallback={
        <span
          ref={(el) => { placeholder = el; }}
          class={triggerClass(props.class)}
          tabindex={props.focusable ? "0" : undefined}
          onPointerEnter={() => activate("hover")}
          onFocusIn={() => activate("focus")}
        >
          {resolved()}
        </span>
      }
    >
      {(intent) => (
        <ActiveTooltip
          content={props.content}
          placement={props.placement}
          focusable={props.focusable}
          class={props.class}
          contentClass={props.contentClass}
          forceClosed={props.forceClosed}
          initialIntent={intent()}
          restoreFocus={focusToRestore}
        >
          {resolved()}
        </ActiveTooltip>
      )}
    </Show>
  );
}

interface ActiveTooltipProps extends TooltipProps {
  // The interaction that triggered activation. The new trigger element did not receive that
  // pointerenter/focusin itself, so it is replayed here.
  initialIntent: ActivationIntent;
  // The element that held focus inside the replaced placeholder, if any.
  restoreFocus: HTMLElement | null;
}

function ActiveTooltip(props: ActiveTooltipProps) {
  const [isHovered, setIsHovered] = createSignal(false);
  const [isFocused, setIsFocused] = createSignal(props.initialIntent === "focus");
  const open = createMemo(() => !props.forceClosed && (isHovered() || isFocused()));

  // openDelay is ignored in controlled mode; implement the delay manually
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    clearTimeout(hoverTimer);
    clearTimeout(closeTimer);
  });

  // Assigned by the trigger's ref while this component renders, before any timer can fire.
  let triggerEl: HTMLElement | undefined;

  // A stationary pointer does not fire pointerenter again on the new trigger, so start the
  // hover delay here. If the pointer left before this trigger existed, browsers never send the
  // new trigger a pointerleave, so confirm it is still hovered when the timer fires.
  if (props.initialIntent === "hover") {
    hoverTimer = setTimeout(() => {
      if (triggerEl?.matches(":hover")) setIsHovered(true);
    }, 300);
  }

  // Replacing the wrapper (and moving focusable children out of it) drops focus to <body>.
  // Hand it back to the same child, or to the new trigger when the wrapper itself was focused.
  const restoreFocus = props.restoreFocus;
  if (restoreFocus) {
    onMount(() => {
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active && active !== document.body) return;
        const target = restoreFocus.isConnected ? restoreFocus : triggerEl;
        if (target?.isConnected) target.focus({ preventScroll: true });
      });
    });
  }

  // A consumer (e.g. GitHubStatusBadge) can force this tooltip closed while something else,
  // like a Popover, is open. Dismissing that Popover via Escape or an outside click never
  // fires a pointerleave/blur on this tooltip's own trigger, so isHovered/isFocused can be
  // left stale as `true`. Reset them when forceClosed transitions back to false so the
  // tooltip doesn't flash back open on its own — a fresh hover/focus is required to reopen it.
  createEffect(on(
    () => !!props.forceClosed,
    (forceClosed, prevForceClosed) => {
      if (prevForceClosed && !forceClosed) {
        clearTimeout(hoverTimer);
        clearTimeout(closeTimer);
        setIsHovered(false);
        setIsFocused(false);
      }
    }
  ));

  return (
    <KobalteTooltip
      open={open()}
      onOpenChange={(isOpen) => {
        if (!isOpen) {
          clearTimeout(hoverTimer);
          clearTimeout(closeTimer);
          setIsHovered(false);
          setIsFocused(false);
        }
      }}
      placement={props.placement ?? "top"}
      gutter={4}
      // Matches the trigger's own pointerleave close delay so Kobalte's hover-outside close
      // path (used when the trigger never saw a pointerleave) closes at the same pace.
      closeDelay={100}
    >
      <KobalteTooltip.Trigger
        as="span"
        ref={(el: HTMLElement) => { triggerEl = el; }}
        class={triggerClass(props.class)}
        tabindex={props.focusable ? "0" : undefined}
        onPointerEnter={() => {
          clearTimeout(hoverTimer);
          clearTimeout(closeTimer);
          hoverTimer = setTimeout(() => setIsHovered(true), 300);
        }}
        onPointerLeave={() => {
          clearTimeout(hoverTimer);
          closeTimer = setTimeout(() => setIsHovered(false), 100);
        }}
        onFocusIn={() => setIsFocused(true)}
        onFocusOut={() => setIsFocused(false)}
      >
        {props.children}
      </KobalteTooltip.Trigger>
      <KobalteTooltip.Portal>
        <KobalteTooltip.Content class={`${TOOLTIP_CONTENT_CLASS}${props.contentClass ? ` ${props.contentClass}` : ""}`}>
          <KobalteTooltip.Arrow />
          {props.content}
        </KobalteTooltip.Content>
      </KobalteTooltip.Portal>
    </KobalteTooltip>
  );
}

interface InfoTooltipProps {
  content: string;
  placement?: "top" | "bottom" | "left" | "right";
}

export function InfoTooltip(props: InfoTooltipProps) {
  return (
    <KobalteTooltip
      placement={props.placement ?? "top"}
      gutter={4}
      // Uncontrolled mode — Kobalte openDelay works here, unlike Tooltip which uses controlled mode
      openDelay={300}
    >
      <KobalteTooltip.Trigger
        as="button"
        type="button"
        aria-label="More information"
        class="inline-flex items-center justify-center w-4 h-4 rounded-full bg-base-300 text-base-content/60 text-[10px] font-bold cursor-help border-none p-0"
      >
        i
      </KobalteTooltip.Trigger>
      <KobalteTooltip.Portal>
        <KobalteTooltip.Content class={TOOLTIP_CONTENT_CLASS}>
          <KobalteTooltip.Arrow />
          {props.content}
        </KobalteTooltip.Content>
      </KobalteTooltip.Portal>
    </KobalteTooltip>
  );
}
