/**
 * Unified Viewport-Clamped Overlay Engine (`ViewportPopover` / `ViewportOverlay`).
 *
 * Guarantees every dropdown menu, "More" popover, context menu, and floating dialog:
 * - Never clips above the titlebar (`safeTop`) or below the bottom viewport edge (`vh - margin`),
 * - Auto-flips vertically (up <-> down) and shifts horizontally inside `[margin, vw - margin]`,
 * - Clamps `maxHeight` with internal scrolling when space is constrained (e.g. 900x600 or 150% zoom),
 * - Separates focus strategies:
 *   · `mode: "menu"` — dismiss on outside pointerdown or Escape, restoring focus to the trigger;
 *   · `mode: "modal"` — Tab/Shift+Tab focus trap, yields Escape to open inner popovers first,
 *     restores focus to the opener button on close.
 */

const FOCUSABLE_SEL = "button, input, textarea, select, a[href], summary, [tabindex], [contenteditable='true']";

function isVisibleFocusable(el) {
  if (!el || !el.isConnected) return false;
  if (el.matches?.(":disabled, [hidden], [aria-hidden='true'], [tabindex='-1']")) return false;
  if (el.closest?.("[hidden]")) return false;
  if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
  try {
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  } catch (_) {
    return true;
  }
}

export function safeFocus(el) {
  if (!isVisibleFocusable(el)) return false;
  try {
    el.focus({ preventScroll: true });
  } catch (_) {
    return false;
  }
  return document.activeElement === el;
}

/**
 * Pure geometric placement calculation (unit-testable in Node without DOM).
 */
export function computeOverlayRect({
  anchorRect,
  overlaySize,
  viewport,
  preferredSide = "bottom",
  preferredAlign = "start",
  gap = 6,
  margin = 8,
} = {}) {
  const vw = Math.max(160, Number(viewport?.width) || 1024);
  const vh = Math.max(160, Number(viewport?.height) || 720);
  const safeTop = Math.max(margin, Math.ceil(Number(viewport?.safeTop) || margin));
  const safeBottom = Math.max(safeTop + 80, Math.floor(vh - Math.max(margin, Number(viewport?.safeBottom) || 0)));

  const aLeft = Number(anchorRect?.left) || 0;
  const aRight = Number(anchorRect?.right) ?? (aLeft + (Number(anchorRect?.width) || 0));
  const aTop = Number(anchorRect?.top) || 0;
  const aBottom = Number(anchorRect?.bottom) ?? (aTop + (Number(anchorRect?.height) || 0));

  const maxWidth = Math.max(120, Math.floor(vw - margin * 2));
  const naturalW = Math.max(80, Math.ceil(Number(overlaySize?.width) || 220));
  const naturalH = Math.max(40, Math.ceil(Number(overlaySize?.height) || 180));
  const effW = Math.min(naturalW, maxWidth);
  const totalAvail = Math.max(80, safeBottom - safeTop);

  // Horizontal side placement ("left" | "right"), e.g. agent rail preview flyout.
  if (preferredSide === "left" || preferredSide === "right") {
    const availLeft = Math.max(0, Math.floor(aLeft - gap - margin));
    const availRight = Math.max(0, Math.floor(vw - margin - (aRight + gap)));
    let side = preferredSide;
    let flipped = false;
    if (side === "left" && effW > availLeft && availRight > availLeft) {
      side = "right";
      flipped = true;
    } else if (side === "right" && effW > availRight && availLeft > availRight) {
      side = "left";
      flipped = true;
    }
    const availW = side === "left" ? availLeft : availRight;
    const clampedW = Math.min(effW, Math.max(120, availW >= 120 ? availW : maxWidth));
    let left = side === "left"
      ? Math.floor(aLeft - gap - clampedW)
      : Math.ceil(aRight + gap);
    left = Math.max(margin, Math.min(left, Math.max(margin, vw - margin - clampedW)));

    const maxHeight = totalAvail;
    const effH = Math.min(naturalH, maxHeight);
    let top;
    if (preferredAlign === "center") top = Math.round((aTop + aBottom - effH) / 2);
    else if (preferredAlign === "end") top = Math.floor(aBottom - effH);
    else top = Math.floor(aTop);
    top = Math.max(safeTop, Math.min(top, Math.max(safeTop, safeBottom - effH)));

    return {
      top,
      left,
      maxHeight,
      maxWidth: clampedW,
      width: clampedW,
      height: effH,
      side,
      flipped,
      scrollable: naturalH > maxHeight,
    };
  }

  const availAbove = Math.max(0, Math.floor(aTop - gap - safeTop));
  const belowStart = Math.max(safeTop, Math.ceil(aBottom + gap));
  const availBelow = Math.max(0, Math.floor(safeBottom - belowStart));

  let side = preferredSide === "top" ? "top" : "bottom";
  let flipped = false;
  if (side === "top") {
    if (naturalH > availAbove && availBelow > availAbove) {
      side = "bottom";
      flipped = true;
    }
  } else if (naturalH > availBelow && availAbove > availBelow) {
    side = "top";
    flipped = true;
  }

  const avail = side === "top" ? availAbove : availBelow;
  // If neither side has >= 120px, use full safe viewport height and clamp cleanly.
  const useFullClamp = avail < 120 && totalAvail > avail;
  const maxHeight = Math.max(80, Math.min(totalAvail, useFullClamp ? totalAvail : avail));
  const effH = Math.min(naturalH, maxHeight);

  let top;
  if (useFullClamp) {
    top = safeTop;
  } else if (side === "top") {
    top = Math.max(safeTop, Math.floor(aTop - gap - effH));
  } else {
    top = Math.min(safeBottom - effH, belowStart);
  }
  top = Math.max(safeTop, Math.min(top, Math.max(safeTop, safeBottom - effH)));

  let left;
  if (preferredAlign === "end") left = Math.floor(aRight - effW);
  else if (preferredAlign === "center") left = Math.round((aLeft + aRight - effW) / 2);
  else left = Math.floor(aLeft);

  left = Math.max(margin, Math.min(left, Math.max(margin, vw - margin - effW)));

  return {
    top,
    left,
    maxHeight,
    maxWidth,
    width: effW,
    height: effH,
    side,
    flipped,
    scrollable: naturalH > maxHeight,
  };
}

/**
 * Measure live viewport geometry accounting for `--ui-scale` / CSS zoom and `.titlebar`.
 */
export function measureLogicalViewport(root = document, { respectTitlebar = true } = {}) {
  const docEl = root.documentElement || document.documentElement;
  const scale = Number(getComputedStyle(docEl).getPropertyValue("--ui-scale")) || 1;
  const uiRoot = root.getElementById?.("ui-root");
  const width = uiRoot?.clientWidth || Math.floor(window.innerWidth / scale);
  const height = uiRoot?.clientHeight || Math.floor(window.innerHeight / scale);
  let safeTop = 8;
  if (respectTitlebar) {
    const tb = root.querySelector?.(".titlebar");
    if (tb) {
      const tbRect = tb.getBoundingClientRect();
      if (tbRect.height > 0) safeTop = Math.ceil(tbRect.bottom / scale) + 4;
    }
  }
  return { width, height, safeTop, safeBottom: 0, scale };
}

/**
 * Position a floating DOM overlay relative to an anchor element inside the logical viewport.
 */
export function positionViewportOverlay(overlayEl, anchorEl, {
  root = document,
  preferredSide = "bottom",
  preferredAlign = "start",
  gap = 6,
  margin = 8,
  respectTitlebar = true,
  minHeightFloor = 0,
  maxHeight = Infinity,
  preserveOverflow = false,
} = {}) {
  if (!overlayEl || !anchorEl) return null;
  const vp = measureLogicalViewport(root, { respectTitlebar });
  const scale = vp.scale || 1;
  const rawAnchor = anchorEl.getBoundingClientRect();
  const anchorRect = {
    left: rawAnchor.left / scale,
    right: rawAnchor.right / scale,
    top: rawAnchor.top / scale,
    bottom: rawAnchor.bottom / scale,
    width: rawAnchor.width / scale,
    height: rawAnchor.height / scale,
  };

  // Move to (0,0) and clear old constraints so the browser measures true natural width/height
  // without shrink-to-fit distortion from an anchor near the viewport's right or bottom edge.
  overlayEl.style.position = "fixed";
  overlayEl.style.top = "0px";
  overlayEl.style.left = "0px";
  overlayEl.style.right = "auto";
  overlayEl.style.bottom = "auto";
  overlayEl.style.maxHeight = "";
  overlayEl.style.maxWidth = `${Math.max(120, Math.floor(vp.width - margin * 2))}px`;

  const rawBox = overlayEl.getBoundingClientRect();
  // Account for non-viewport fixed containing blocks (e.g. ancestors with backdrop-filter/transform/contain).
  const cbLeft = rawBox.left / scale;
  const cbTop = rawBox.top / scale;
  const naturalW = Math.max(overlayEl.offsetWidth || 0, overlayEl.scrollWidth || 0, rawBox.width / scale);
  const rawNaturalH = Math.max(overlayEl.offsetHeight || 0, overlayEl.scrollHeight || 0, rawBox.height / scale);
  const hasCap = Number.isFinite(maxHeight) && maxHeight > 0;
  const naturalH = hasCap ? Math.min(rawNaturalH, maxHeight) : rawNaturalH;

  const placed = computeOverlayRect({
    anchorRect,
    overlaySize: { width: naturalW, height: naturalH },
    viewport: vp,
    preferredSide,
    preferredAlign,
    gap,
    margin,
  });

  const cappedMaxH = hasCap ? Math.min(placed.maxHeight, maxHeight) : placed.maxHeight;
  const finalMaxH = Math.max(minHeightFloor, cappedMaxH);
  overlayEl.style.top = `${Math.round(placed.top - cbTop)}px`;
  overlayEl.style.left = `${Math.round(placed.left - cbLeft)}px`;
  overlayEl.style.maxHeight = `${finalMaxH}px`;
  overlayEl.style.maxWidth = `${placed.maxWidth}px`;
  if (!preserveOverflow) {
    overlayEl.style.overflowY = (placed.scrollable || rawNaturalH > finalMaxH) ? "auto" : "";
  }
  overlayEl.dataset.overlaySide = placed.side;

  // Post-placement verification: if rendered rect still exceeds right/bottom edge (e.g. font/scrollbar shift), shift inward.
  const settled = overlayEl.getBoundingClientRect();
  const settledRight = settled.right / scale;
  if (settledRight > vp.width - margin) {
    const shiftX = Math.ceil(settledRight - (vp.width - margin));
    const clampedLeft = Math.max(margin, placed.left - shiftX);
    overlayEl.style.left = `${Math.round(clampedLeft - cbLeft)}px`;
    placed.left = clampedLeft;
  }
  const settledBottom = settled.bottom / scale;
  if (settledBottom > vp.height - margin) {
    const shiftY = Math.ceil(settledBottom - (vp.height - margin));
    const clampedTop = Math.max(vp.safeTop, placed.top - shiftY);
    overlayEl.style.top = `${Math.round(clampedTop - cbTop)}px`;
    placed.top = clampedTop;
  }
  return placed;
}

/**
 * Bind lifecycle + focus policy for a menu popover or modal dialog.
 */
export function bindOverlayFocus({
  overlay,
  trigger = null,
  mode = "menu",
  root = document,
  onClose,
  initialFocusSelector = null,
  yieldInnerEscapeSelector = "details[data-popover][open], .agselect-menu:not([hidden]), .tb-menu-pop",
} = {}) {
  if (!overlay) return () => {};
  const opener = trigger || (document.activeElement && document.activeElement !== document.body ? document.activeElement : null);

  const getControls = () => [...overlay.querySelectorAll(FOCUSABLE_SEL)].filter(isVisibleFocusable);

  if (mode === "modal") {
    const first = (initialFocusSelector && overlay.querySelector(initialFocusSelector)) || getControls()[0];
    if (first && !overlay.contains(document.activeElement)) safeFocus(first);
  }

  let closed = false;
  const close = ({ restoreFocus = true } = {}) => {
    if (closed) return;
    closed = true;
    cleanup();
    onClose?.();
    if (restoreFocus && opener && opener.isConnected) {
      safeFocus(opener);
    }
  };

  const onKeyDown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      if (mode === "modal" && yieldInnerEscapeSelector) {
        const inner = overlay.querySelector(yieldInnerEscapeSelector);
        if (inner && inner !== overlay) return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      close({ restoreFocus: true });
      return;
    }
    if (mode === "modal" && event.key === "Tab") {
      const list = getControls();
      if (!list.length) return;
      const idx = list.indexOf(document.activeElement);
      if (idx < 0 || (event.shiftKey ? idx === 0 : idx === list.length - 1)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        safeFocus(event.shiftKey ? list.at(-1) : list[0]);
      }
    }
  };

  const onPointerDown = (event) => {
    if (mode !== "menu") return;
    const target = event.target;
    if (target instanceof Node && (overlay.contains(target) || trigger?.contains?.(target))) return;
    close({ restoreFocus: false });
  };

  root.addEventListener("keydown", onKeyDown, true);
  if (mode === "menu") root.addEventListener("pointerdown", onPointerDown, true);

  function cleanup() {
    root.removeEventListener("keydown", onKeyDown, true);
    if (mode === "menu") root.removeEventListener("pointerdown", onPointerDown, true);
  }

  return { close, cleanup };
}
