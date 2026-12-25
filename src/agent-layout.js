export const AGENT_CHAT_MIN = 140;
export const AGENT_INPUT_MIN = 88;
export const AGENT_INPUT_DEFAULT = 96;
const AGENT_INPUT_AUTO_MAX = 220;

const AGENT_INPUT_KEY = "kdock_agent_input_h";
const LEGACY_CHAT_KEY = "kdock_agent_chat_h";

function uiZoomScale() {
  const s = Number(typeof window !== "undefined" && typeof window.kdockUiScale === "function"
    ? window.kdockUiScale()
    : 1);
  return Number.isFinite(s) && s > 0 ? s : 1;
}

export function unscaledHeight(el) {
  return (el?.getBoundingClientRect().height || 0) / uiZoomScale();
}

export function clampAgentInputHeight(inputHeight, availableHeight) {
  const max = Math.max(AGENT_INPUT_MIN, availableHeight - AGENT_CHAT_MIN);
  return Math.round(Math.max(AGENT_INPUT_MIN, Math.min(inputHeight, max)));
}

/** Remember the first visible message and its screen position across a layout
 *  change. Expanding the workspace when the inspector closes makes message
 *  bubbles reflow; without an explicit anchor the browser can scroll the
 *  conversation to a different message, which looks like the output jumped. */
export function captureAgentChatAnchor(doc = document) {
  const chat = doc.getElementById("ag-chat");
  if (!chat || chat.getBoundingClientRect().height <= 0) return null;
  const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight <= 2;
  const children = [...chat.children];
  if (atBottom) return { atBottom: true, scrollTop: chat.scrollTop };
  const viewTop = chat.getBoundingClientRect().top;
  const index = children.findIndex((element) => {
    const rect = element.getBoundingClientRect();
    return rect.bottom > viewTop + 1;
  });
  if (index < 0) return { atBottom: false, index: -1, scrollTop: chat.scrollTop, top: 0 };
  return {
    atBottom: false,
    index,
    scrollTop: chat.scrollTop,
    top: children[index].getBoundingClientRect().top,
  };
}

export function restoreAgentChatAnchor(anchor, doc = document) {
  if (!anchor) return;
  const chat = doc.getElementById("ag-chat");
  if (!chat) return;
  if (anchor.atBottom) {
    chat.scrollTop = chat.scrollHeight;
    return;
  }
  const element = anchor.index >= 0 ? chat.children[anchor.index] : null;
  if (!element) {
    chat.scrollTop = anchor.scrollTop;
    return;
  }
  const delta = (element.getBoundingClientRect().top - anchor.top) / uiZoomScale();
  if (Math.abs(delta) > 0.5) chat.scrollTop += delta;
}

/** Resize the conversation/input split.
 *  - Empty composer defaults to a sleek 96px (within 88–104px including action bar).
 *  - Multiline typing auto-grows cleanly up to 220px without overwriting manual drags.
 *  - Manual drag persists `kdock_agent_input_h` and reveals 1-click reset (plus dblclick on grip). */
export function bindAgentResize(doc = document, storage = localStorage) {
  const grip = doc.getElementById("ag-chat-grip");
  const box = doc.getElementById("ag-box");
  const inputPane = grip?.nextElementSibling?.classList.contains("inpane")
    ? grip.nextElementSibling
    : null;
  const workpane = box?.closest('.workpane[data-work="agent"]');
  const split = workpane?.closest(".split");
  const resetBtn = doc.getElementById("ag-input-reset");
  if (!grip || !box || !inputPane || !workpane) return;

  storage.removeItem(LEGACY_CHAT_KEY);

  const savedHeight = () => {
    const v = Number(storage.getItem(AGENT_INPUT_KEY) || 0);
    return Number.isFinite(v) && v >= AGENT_INPUT_MIN ? v : 0;
  };

  const syncResetUi = () => {
    const custom = savedHeight() > 0;
    if (custom) inputPane.dataset.customHeight = "1";
    else delete inputPane.dataset.customHeight;
    if (resetBtn) resetBtn.hidden = !custom;
  };

  const apply = (height) => {
    const rounded = Math.round(height);
    inputPane.style.flex = `0 1 ${rounded}px`;
    split?.style.setProperty("--agent-input-height", `${rounded}px`);
  };

  const initialSaved = savedHeight();
  if (initialSaved) {
    apply(initialSaved);
  } else {
    apply(AGENT_INPUT_DEFAULT);
  }
  syncResetUi();

  let startY = 0;
  let startInput = 0;
  let active = false;
  grip.addEventListener("pointerdown", (event) => {
    if (event.button != null && event.button !== 0) return;
    if (event.target?.closest?.("#ag-input-reset")) return;
    startY = event.clientY;
    startInput = unscaledHeight(inputPane);
    active = true;
    grip.classList.add("dragging");
    try {
      grip.setPointerCapture(event.pointerId);
    } catch (_) {
      // Synthetic events and a few WebView2 versions do not support capture.
    }
    event.preventDefault();
  });
  grip.addEventListener("pointermove", (event) => {
    if (!active) return;
    const scale = uiZoomScale();
    const availableHeight = unscaledHeight(box) + unscaledHeight(inputPane);
    const wanted = startInput - (event.clientY - startY) / scale;
    apply(clampAgentInputHeight(wanted, availableHeight));
    event.preventDefault();
  });
  const stop = () => {
    if (!active) return;
    active = false;
    grip.classList.remove("dragging");
    storage.setItem(
      AGENT_INPUT_KEY,
      String(Math.round(unscaledHeight(inputPane))),
    );
    syncResetUi();
  };
  grip.addEventListener("pointerup", stop);
  grip.addEventListener("pointercancel", stop);

  const resetHeight = () => {
    storage.removeItem(AGENT_INPUT_KEY);
    inputPane.style.removeProperty("flex");
    syncResetUi();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(clampSaved);
    else clampSaved();
  };
  grip.addEventListener("dblclick", resetHeight);
  resetBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    resetHeight();
  });

  const textarea = doc.getElementById("ag-input");
  const extraCardsHeight = () => {
    let h = 0;
    for (const id of ["ag-goal-card", "ag-attachments", "ag-pending", "ag-send-fail"]) {
      const node = doc.getElementById(id);
      if (node && !node.hidden) h += unscaledHeight(node) + 6;
    }
    return h;
  };
  const autoTarget = (availableHeight) => {
    const extras = extraCardsHeight();
    const cap = Math.min(AGENT_INPUT_AUTO_MAX + extras, Math.max(AGENT_INPUT_MIN, availableHeight - AGENT_CHAT_MIN));
    if (!textarea) return Math.min(cap, AGENT_INPUT_DEFAULT + extras);
    const val = textarea.value || "";
    if (!val && !extras) return Math.min(cap, AGENT_INPUT_DEFAULT);
    const chrome = 54 + extras;
    const prevHeight = textarea.style.height;
    textarea.style.height = "0px";
    const scrollH = textarea.scrollHeight || 36;
    textarea.style.height = prevHeight;
    const lines = Math.max(1, val.split("\n").length);
    const desiredText = Math.max(38, Math.min(Math.max(scrollH, lines * 21 + 10), cap - chrome));
    return Math.round(Math.max(AGENT_INPUT_DEFAULT, Math.min(chrome + desiredText, cap)));
  };

  const clampSaved = () => {
    if (active || unscaledHeight(workpane) <= 0) return;
    const availableHeight = unscaledHeight(box) + unscaledHeight(inputPane);
    const preferred = savedHeight();
    const target = preferred ? preferred : autoTarget(availableHeight);
    const next = clampAgentInputHeight(target, availableHeight);
    apply(next);
    syncResetUi();
  };
  if (textarea) {
    textarea.addEventListener("input", () => {
      if (savedHeight()) return;
      if (unscaledHeight(workpane) <= 0) return;
      clampSaved();
    });
  }
  window.addEventListener("resize", clampSaved);
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(clampSaved).observe(workpane);
  }
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(clampSaved);
  else clampSaved();
}
