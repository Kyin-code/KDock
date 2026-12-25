/**
 * Shared dismissal & viewport-clamped positioning behavior for popover-like <details> elements.
 * Powered by `ViewportOverlay` so popovers never clip above the titlebar or outside the viewport,
 * and Escape always restores keyboard focus to the triggering `<summary>`.
 */
import { positionViewportOverlay } from "./viewport-overlay.js";

export function bindPopoverDismissal(root = document, selector = "details.more[open]") {
  const openPopovers = () => [...root.querySelectorAll(selector)];
  const visiblePopovers = () => {
    const topModal = root.querySelector("dialog[open], .kdmodal, .modal:not([hidden])");
    return openPopovers().filter((p) => {
      if (p.closest("[hidden]") || p.getClientRects().length === 0) return false;
      return !topModal || topModal.contains(p);
    });
  };
  const resetBox = (popover) => {
    const box = popover?.querySelector(".morebox");
    if (!box) return;
    box.scrollTop = 0;
    box.scrollLeft = 0;
    box.style.removeProperty("position");
    box.style.removeProperty("top");
    box.style.removeProperty("left");
    box.style.removeProperty("right");
    box.style.removeProperty("bottom");
    box.style.removeProperty("max-height");
    box.style.removeProperty("max-width");
    box.style.removeProperty("overflow-y");
    delete box.dataset.overlaySide;
  };
  const closeAll = ({ restoreFocus = false } = {}) => {
    let closed = false;
    let triggerToFocus = null;
    for (const popover of visiblePopovers()) {
      if (!triggerToFocus) triggerToFocus = popover.querySelector("summary");
      popover.open = false;
      resetBox(popover);
      closed = true;
    }
    if (restoreFocus && triggerToFocus?.isConnected) triggerToFocus.focus({ preventScroll: true });
    return closed;
  };
  const clampOverlay = (popover, { resetScroll = false } = {}) => {
    if (!popover?.open) {
      resetBox(popover);
      return;
    }
    const box = popover.querySelector(".morebox");
    const trigger = popover.querySelector("summary") || popover;
    if (!box || !trigger) return;
    const preferTop = popover.id === "more-panel" || popover.dataset.overlaySide === "top";
    positionViewportOverlay(box, trigger, {
      root,
      preferredSide: preferTop ? "top" : "bottom",
      preferredAlign: "end",
      gap: 6,
      margin: 8,
      respectTitlebar: true,
    });
    if (resetScroll) {
      box.scrollTop = 0;
      box.scrollLeft = 0;
    }
  };
  const onToggle = (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.matches(selector)) clampOverlay(target, { resetScroll: true });
    else if (target.matches("details.more") && !target.open) resetBox(target);
  };
  const onResize = () => {
    for (const popover of openPopovers()) clampOverlay(popover, { resetScroll: false });
  };
  const onPointerDown = (event) => {
    for (const popover of openPopovers()) {
      if (!(event.target instanceof Node) || !popover.contains(event.target)) {
        popover.open = false;
        resetBox(popover);
      }
    }
  };
  const onKeyDown = (event) => {
    if (event.key !== "Escape") return;
    if (closeAll({ restoreFocus: true })) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
  };
  root.addEventListener("toggle", onToggle, true);
  window.addEventListener("resize", onResize);
  root.addEventListener("pointerdown", onPointerDown, true);
  root.addEventListener("keydown", onKeyDown, true);
  return () => {
    root.removeEventListener("toggle", onToggle, true);
    window.removeEventListener("resize", onResize);
    root.removeEventListener("pointerdown", onPointerDown, true);
    root.removeEventListener("keydown", onKeyDown, true);
  };
}

/**
 * Shared toggle/dismissal controller for non-<details> hidden popovers (e.g. #ag-more-pop).
 * Handles outside pointerdown, Escape with focus restoration, and aria-expanded sync.
 */
export function bindHiddenPopover({
  trigger,
  popover,
  container = popover?.parentElement,
  root = document,
  onOpen,
  onClose,
}) {
  if (!trigger || !popover) return null;
  const setOpen = (next, { restoreFocus = false } = {}) => {
    const isOpen = !popover.hidden;
    if (isOpen === next) return;
    popover.hidden = !next;
    trigger.setAttribute("aria-expanded", String(next));
    if (next) onOpen?.();
    else {
      onClose?.();
      if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    }
  };
  const onTriggerClick = (event) => {
    event.stopPropagation();
    setOpen(popover.hidden);
  };
  const onPointerDown = (event) => {
    if (popover.hidden) return;
    const target = event.target;
    if (target instanceof Node && (container?.contains(target) || popover.contains(target) || trigger.contains(target))) {
      return;
    }
    setOpen(false);
  };
  const onKeyDown = (event) => {
    if (event.key !== "Escape" || popover.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    setOpen(false, { restoreFocus: true });
  };
  trigger.setAttribute("aria-expanded", String(!popover.hidden));
  trigger.addEventListener("click", onTriggerClick);
  root.addEventListener("pointerdown", onPointerDown, true);
  root.addEventListener("keydown", onKeyDown, true);
  return {
    open: () => setOpen(true),
    close: (opts) => setOpen(false, opts),
    toggle: () => setOpen(popover.hidden),
    destroy() {
      trigger.removeEventListener("click", onTriggerClick);
      root.removeEventListener("pointerdown", onPointerDown, true);
      root.removeEventListener("keydown", onKeyDown, true);
    },
  };
}
