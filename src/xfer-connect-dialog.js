/**
 * Xshell-Style Floating Quick Connect / Connection Properties Modal (Lazy-loaded).
 *
 * Reparents the live `#xfer-conn-form` controls on demand so serial / TCP / UDP / SSH
 * listeners, SSH history, DPAPI password handling, and per-tab prefs remain 100% intact
 * while eliminating the permanent right-hand parameter sidebar on Transfer & Upgrade (REQ-01/07).
 */

import { bindOverlayFocus, positionViewportOverlay } from "./viewport-overlay.js";

/**
 * Multi-connection titlebar status popover (REQ-02 标注⑦, lazy-loaded).
 */
export function openMultiConnPopover({
  anchor,
  doc = document,
  en = (s) => s,
  slots = [],
  onSelectSlot,
  onOpenConnect,
  onNewConnection,
  onClosed,
} = {}) {
  if (!anchor) return null;
  const pop = doc.createElement("div");
  pop.className = "status-pop";
  pop.setAttribute("role", "menu");

  const head = doc.createElement("div");
  head.className = "status-pop-head";
  const connectedCount = slots.filter((s) => s.connected).length;
  head.textContent = `${en("连接管理")} (${connectedCount}/${Math.max(1, slots.length)})`;
  pop.appendChild(head);

  for (const slot of slots) {
    const row = doc.createElement("div");
    row.className = "status-pop-row" + (slot.active ? " active" : "");
    const dot = doc.createElement("span");
    dot.className = "xfer-tab-dot" + (slot.connected ? " ok" : "");
    const name = doc.createElement("span");
    name.className = "status-pop-name";
    name.textContent = slot.displayName || `#${slot.id}`;
    const meta = doc.createElement("span");
    meta.className = "status-pop-meta";
    meta.textContent = slot.connected ? en("已连接") : en("未连接");
    row.append(dot, name, meta);
    row.onclick = () => {
      close({ restoreFocus: false });
      onSelectSlot?.(slot);
    };
    pop.appendChild(row);
  }

  const foot = doc.createElement("div");
  foot.className = "status-pop-foot";
  const cfgBtn = doc.createElement("button");
  cfgBtn.type = "button";
  cfgBtn.className = "btn tiny";
  cfgBtn.textContent = en("连接配置…");
  cfgBtn.onclick = () => {
    close({ restoreFocus: false });
    onOpenConnect?.(anchor);
  };
  const newBtn = doc.createElement("button");
  newBtn.type = "button";
  newBtn.className = "btn tiny primary";
  newBtn.textContent = en("＋ 新建连接");
  newBtn.onclick = () => {
    close({ restoreFocus: false });
    onNewConnection?.();
  };
  foot.append(cfgBtn, newBtn);
  pop.appendChild(foot);

  doc.body.appendChild(pop);
  anchor.setAttribute("aria-expanded", "true");
  positionViewportOverlay(pop, anchor, {
    root: doc,
    preferredSide: "bottom",
    preferredAlign: "end",
    gap: 6,
    margin: 8,
    respectTitlebar: true,
  });

  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    pop.remove();
    anchor.setAttribute("aria-expanded", "false");
    onClosed?.();
  };
  const focusCtrl = bindOverlayFocus({
    overlay: pop,
    trigger: anchor,
    mode: "menu",
    root: doc,
    onClose: finish,
  });
  const close = (opts) => {
    if (closed) return;
    focusCtrl.close(opts);
  };
  return { pop, close };
}

export function createXferConnectDialog({
  doc = document,
  en = (s) => s,
  onOpen,
  onClose,
} = {}) {
  let mask = null;
  let titleEl = null;
  let subEl = null;
  let bodyEl = null;
  let parkingParent = null;
  let formEl = null;
  let focusCtrl = null;
  let openState = false;

  function ensureShell() {
    if (mask) return;
    formEl = doc.getElementById("xfer-conn-form");
    parkingParent = formEl?.parentElement || null;

    mask = doc.createElement("div");
    mask.id = "xfer-conn-modal";
    mask.className = "modal xfer-conn-modal";
    mask.setAttribute("role", "dialog");
    mask.setAttribute("aria-modal", "true");
    mask.setAttribute("aria-labelledby", "xfer-conn-title");
    mask.hidden = true;

    const box = doc.createElement("div");
    box.className = "kdbox xfer-conn-box";

    const head = doc.createElement("div");
    head.className = "xfer-conn-head";
    const headCopy = doc.createElement("div");
    headCopy.className = "xfer-conn-head-copy";
    titleEl = doc.createElement("div");
    titleEl.id = "xfer-conn-title";
    titleEl.className = "kdttl";
    titleEl.textContent = en("连接配置");
    subEl = doc.createElement("div");
    subEl.className = "xfer-conn-sub";
    headCopy.append(titleEl, subEl);

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.id = "xfer-conn-close";
    closeBtn.className = "dlgclose";
    closeBtn.dataset.cancel = "1";
    closeBtn.title = en("关闭");
    closeBtn.setAttribute("aria-label", en("关闭"));
    closeBtn.textContent = "×";
    closeBtn.onclick = () => close({ restoreFocus: true });

    head.append(headCopy, closeBtn);

    bodyEl = doc.createElement("div");
    bodyEl.className = "xfer-conn-body";

    box.append(head, bodyEl);
    mask.appendChild(box);
    mask.addEventListener("click", (ev) => {
      if (ev.target === mask) close({ restoreFocus: true });
    });
    doc.body.appendChild(mask);
  }

  function open({ opener = null, title = "", subtitle = "" } = {}) {
    ensureShell();
    if (formEl && bodyEl && formEl.parentElement !== bodyEl) {
      formEl.hidden = false;
      bodyEl.appendChild(formEl);
    }
    titleEl.textContent = title || en("连接配置");
    subEl.textContent = subtitle || "";
    subEl.hidden = !subEl.textContent;
    mask.hidden = false;
    openState = true;
    onOpen?.();

    focusCtrl?.cleanup?.();
    focusCtrl = bindOverlayFocus({
      overlay: mask,
      trigger: opener || doc.activeElement,
      mode: "modal",
      root: doc,
      initialFocusSelector: "#mode, #ports, #open",
      onClose: () => finishClose(),
    });
  }

  function finishClose() {
    if (!openState) return;
    openState = false;
    if (mask) mask.hidden = true;
    if (formEl && parkingParent && formEl.parentElement !== parkingParent) {
      parkingParent.appendChild(formEl);
    }
    focusCtrl = null;
    onClose?.();
  }

  function close({ restoreFocus = true } = {}) {
    if (!openState) return;
    if (focusCtrl) {
      const ctrl = focusCtrl;
      focusCtrl = null;
      ctrl.close({ restoreFocus });
    } else {
      finishClose();
    }
  }

  return {
    open,
    close,
    isOpen: () => openState,
    setSubtitle(text) {
      if (!subEl) return;
      subEl.textContent = text || "";
      subEl.hidden = !subEl.textContent;
    },
  };
}
