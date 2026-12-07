/**
 * Shared dismissal behavior for popover-like <details> elements.
 * Clicking outside or pressing Escape closes them; clicks inside are untouched.
 */
export function bindPopoverDismissal(root = document, selector = "details.more[open]") {
  const openPopovers = () => [...root.querySelectorAll(selector)];
  const visiblePopovers = () => {
    const topModal = root.querySelector(".kdmodal, .modal:not([hidden])");
    return openPopovers().filter((p) => {
      if (p.closest("[hidden]") || p.getClientRects().length === 0) return false;
      return !topModal || topModal.contains(p);
    });
  };
  const closeAll = () => {
    let closed = false;
    for (const popover of visiblePopovers()) {
      popover.open = false;
      closed = true;
    }
    return closed;
  };
  const clampUpward = (popover) => {
    if (!popover?.open) return;
    const box = popover.querySelector(".morebox");
    if (!box) return;
    if (getComputedStyle(box).bottom === "auto") return;
    const scale = Number(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    const top = popover.getBoundingClientRect().top / scale;
    const tb = root.querySelector(".titlebar")?.getBoundingClientRect();
    const minTop = tb ? tb.bottom / scale : 0;
    const avail = Math.max(120, Math.floor(top - minTop - 12));
    box.style.maxHeight = `${avail}px`;
  };
  const onToggle = (event) => {
    if (event.target instanceof Element && event.target.matches(selector)) clampUpward(event.target);
  };
  const onResize = () => {
    for (const popover of openPopovers()) clampUpward(popover);
  };
  const onPointerDown = (event) => {
    for (const popover of openPopovers()) {
      if (!(event.target instanceof Node) || !popover.contains(event.target)) popover.open = false;
    }
  };
  const onKeyDown = (event) => {
    if (event.key !== "Escape") return;
    if (closeAll()) {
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
