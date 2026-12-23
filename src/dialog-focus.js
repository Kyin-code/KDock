// Track the open order, including transient editors stacked over settings.
export function bindDialogFocus(syncBrowser) {
  const stack = [];
  const targets = {
    "settings-modal": ["#settings-close", ".modaltab.active"],
    "help-modal": ["#help-close", "#help-search"],
    "app-update-dlg": ["#app-update-close", "#app-update-background:not([hidden]), #app-update-download:not([hidden])"],
    "ag-dlg": ["#ag-dlg-cancel", "#ag-dlg-input:not([hidden]), #ag-dlg-cancel"],
  };
  const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  const controls = box => [...box.querySelectorAll("button, input, textarea, select, a[href], summary, [tabindex], [contenteditable=true]")]
    .filter(el => !el.matches(":disabled, [tabindex='-1']") && visible(el));
  const focus = el => {
    if (!visible(el) || el.matches(":disabled")) return false;
    el.focus({ preventScroll: true });
    return document.activeElement === el;
  };
  function focusDefault(box) {
    const [dismiss, start] = targets[box.id] || [null, "[data-cancel]"];
    if (focus(box.querySelector(start))) return;
    if (dismiss && focus(box.querySelector(dismiss))) return;
    focus(controls(box)[0]);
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
        const restored = (!next || next.contains(entry.trigger)) && focus(entry.trigger);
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
    watcher.observe(box, { attributes: true, attributeFilter: ["hidden"] });
    update(box);
  }
  document.addEventListener("keydown", e => {
    const top = stack.at(-1);
    if (!top || e.isComposing || e.defaultPrevented) return;
    const { box, dismiss } = top;
    if (e.key === "Escape") {
      if (box.querySelector('details[data-popover][open], #settings-search[aria-expanded="true"]')) return;
      const btn = box.querySelector(dismiss || "[data-cancel]");
      if (!btn) return; // Standalone editor owns its dismissal.
      e.preventDefault();
      e.stopImmediatePropagation();
      btn.click();
    } else if (e.key === "Tab") {
      const list = controls(box);
      const i = list.indexOf(document.activeElement);
      if (i < 0 || (e.shiftKey ? i === 0 : i === list.length - 1)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        focus(e.shiftKey ? list.at(-1) : list[0]);
      }
    }
  }, true);
}
