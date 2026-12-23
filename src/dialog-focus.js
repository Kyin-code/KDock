// Track the open order, including transient editors stacked over settings,
// and coordinate layered Escape + focus restoration with native <dialog> top layers.

function isFocusableVisible(el) {
  return !!(el && el.isConnected && !el.matches?.(":disabled, [tabindex='-1']") &&
    el.getClientRects?.().length && getComputedStyle(el).visibility !== "hidden");
}

function tryFocus(el) {
  if (!isFocusableVisible(el)) return false;
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

/**
 * Determine whether Escape should be yielded to an inner control/popover or
 * a Top-Layer native <dialog> before closing the current modal.
 */
export function shouldYieldDialogEscape(box, doc = document) {
  if (!box) return true;
  if (doc.querySelector?.("dialog[open]")) return true;
  if (box.querySelector?.('details[data-popover][open], #settings-search[aria-expanded="true"], .agselect-menu:not([hidden])')) {
    return true;
  }
  const helpSearch = box.querySelector?.("#help-search");
  if (helpSearch && doc.activeElement === helpSearch && helpSearch.value) return true;
  return false;
}

/**
 * Open a native Top-Layer <dialog> with consistent layered Escape handling
 * (dismiss open inner menus/popovers first) and focus restoration on close.
 */
export function showNativeDialog(dialog, { opener = document.activeElement, initialFocus = null } = {}) {
  if (!dialog) return;
  const trigger = opener && opener !== document.body ? opener : null;
  if (!dialog.__kdNativeBound) {
    dialog.__kdNativeBound = true;
    dialog.addEventListener("cancel", (event) => {
      const innerMenu = dialog.querySelector(".agselect-menu:not([hidden])");
      if (innerMenu) {
        event.preventDefault();
        innerMenu.hidden = true;
        const ctl = innerMenu.id && dialog.querySelector(`[aria-controls="${innerMenu.id}"]`);
        ctl?.setAttribute("aria-expanded", "false");
        tryFocus(ctl);
        return;
      }
      const innerPopover = dialog.querySelector("details[data-popover][open]");
      if (innerPopover) {
        event.preventDefault();
        innerPopover.open = false;
        tryFocus(innerPopover.querySelector("summary"));
      }
    });
    dialog.addEventListener("close", () => {
      const target = dialog.__kdOpener;
      dialog.__kdOpener = null;
      if (target) tryFocus(target);
    });
  }
  dialog.__kdOpener = trigger;
  if (!dialog.open) dialog.showModal();
  if (initialFocus) tryFocus(initialFocus);
}

export function bindDialogFocus(syncBrowser) {
  const stack = [];
  const targets = {
    "settings-modal": ["#settings-close", ".modaltab.active"],
    "help-modal": ["#help-close", "#help-search"],
    "app-update-dlg": ["#app-update-close", "#app-update-background:not([hidden]), #app-update-download:not([hidden])"],
    "ag-dlg": ["#ag-dlg-cancel", "#ag-dlg-input:not([hidden]), #ag-dlg-cancel"],
  };
  const controls = box => [...box.querySelectorAll("button, input, textarea, select, a[href], summary, [tabindex], [contenteditable=true]")]
    .filter(el => isFocusableVisible(el));
  function focusDefault(box) {
    const [dismiss, start] = targets[box.id] || [null, "[data-cancel]"];
    if (tryFocus(box.querySelector(start))) return;
    if (dismiss && tryFocus(box.querySelector(dismiss))) return;
    tryFocus(controls(box)[0]);
  }

  // A pending action can disable its button, or a child editor can take focus
  // synchronously, before the observer sees the new dialog.
  document.addEventListener("focusin", e => {
    const top = stack.at(-1);
    if (top?.box.contains(e.target)) top.lastFocused = e.target;
  });

  function update(box) {
    const index = stack.findIndex(entry => entry.box === box);
    if (!box.isConnected || box.hidden) {
      if (index < 0) return;
      const [entry] = stack.splice(index, 1);
      box.style.removeProperty("z-index");
      const next = stack.at(-1)?.box;
      if (index === stack.length) {
        const restored = (!next || next.contains(entry.trigger)) && tryFocus(entry.trigger);
        if (next && !restored) focusDefault(next);
      } else if (box.contains(stack[index].trigger)) stack[index].trigger = entry.trigger;
    } else {
      if (index >= 0) return;
      const trigger = stack.at(-1)?.lastFocused ?? document.activeElement;
      const lastFocused = box.contains(document.activeElement) ? document.activeElement : null;
      stack.push({ box, trigger, lastFocused, dismiss: targets[box.id]?.[0] });
      // Keep native dialogs over existing editors even if their DOM order differs.
      if (stack.length > 1) box.style.zIndex = String(2100 + stack.length);
      if (!lastFocused) focusDefault(box);
    }
    syncBrowser();
  }
  const watcher = new MutationObserver(records => {
    for (const rec of records) {
      if (rec.type === "attributes") update(rec.target);
      else for (const n of [...rec.removedNodes, ...rec.addedNodes]) if (n.matches?.(".kdmodal")) update(n);
    }
  });
  watcher.observe(document.body, { childList: true });
  for (const id of Object.keys(targets)) {
    const box = document.getElementById(id);
    if (!box) continue;
    watcher.observe(box, { attributes: true, attributeFilter: ["hidden"] });
    update(box);
  }
  document.addEventListener("keydown", e => {
    const top = stack.at(-1);
    if (!top || e.isComposing || e.defaultPrevented) return;
    const { box, dismiss } = top;
    if (e.key === "Escape") {
      if (shouldYieldDialogEscape(box, document)) return;
      const btn = box.querySelector(dismiss || "[data-cancel]");
      if (!btn) return; // Standalone editor owns its dismissal.
      e.preventDefault();
      e.stopImmediatePropagation();
      btn.click();
    } else if (e.key === "Tab") {
      if (document.querySelector("dialog[open]")) return;
      const list = controls(box);
      const i = list.indexOf(document.activeElement);
      if (i < 0 || (e.shiftKey ? i === 0 : i === list.length - 1)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        tryFocus(e.shiftKey ? list.at(-1) : list[0]);
      }
    }
  }, true);
}
