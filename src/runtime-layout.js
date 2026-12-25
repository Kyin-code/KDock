import { clamp, verticalGrip } from "./vertical-grip.js";

if (typeof document !== "undefined" && document.head && !document.head.querySelector('link[data-kdock-style="runtime-layout"]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.setAttribute("data-kdock-style", "runtime-layout");
  link.href = new URL("./runtime-layout.css", import.meta.url).href;
  document.head.appendChild(link);
}

const $ = (id) => document.getElementById(id);
const mountedRuntimeLayouts = new WeakMap();

export function bindRuntimeLayout(translate, shouldExpandLog = () => true) {
  const work = document.querySelector('.workpane[data-work="runtime"]');
  const param = document.querySelector('.parampane[data-param="runtime"]');
  const log = $("rt-log");
  const logBox = $("rt-logbox");
  const grip = $("rt-log-grip");
  const logCount = $("rt-log-count");
  const logClear = $("rt-log-clear");
  if (!work || !param || !grip || !log) {
    return { refresh: () => {}, openTab: () => {}, setCollapsed: () => {}, getState: () => ({}), destroy: () => {} };
  }
  if (param.dataset.rtDockMounted === "1" && mountedRuntimeLayouts.has(param)) {
    const existing = mountedRuntimeLayouts.get(param);
    existing.refresh();
    return existing;
  }
  param.dataset.rtDockMounted = "1";

  // Move compact analyzer readiness badge into top toolbar so right sidebar is gone
  const topRow = work.querySelector(":scope > .trow");
  const sideAnalyzer = $("rt-side-analyzer");
  const rtState = $("rt-state");
  if (topRow && sideAnalyzer) {
    if (rtState && rtState.parentElement === topRow) topRow.insertBefore(sideAnalyzer, rtState);
    else topRow.appendChild(sideAnalyzer);
  }
  const oldStatusRow = param.querySelector(".rt-status-row");
  if (oldStatusRow && !oldStatusRow.children.length) oldStatusRow.remove();

  // Build bottom 3-tab dock: Display Strategy | Advanced | Log
  const dockBar = document.createElement("div");
  dockBar.className = "rt-dock-bar";
  dockBar.id = "rt-dock-bar";
  dockBar.setAttribute("role", "tablist");

  const tabsMeta = [
    { id: "display", zh: "显示策略", en: "Display Strategy" },
    { id: "advanced", zh: "高级参数", en: "Advanced" },
    { id: "log", zh: "日志", en: "Log", badgeEl: logCount },
  ];

  const tabBtns = new Map();
  const tabLabelEls = new Map();
  for (const meta of tabsMeta) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rt-dock-tab";
    btn.setAttribute("role", "tab");
    btn.dataset.rtTab = meta.id;
    btn.setAttribute("aria-selected", "false");
    const txt = document.createElement("span");
    txt.textContent = translate(meta.zh, meta.en);
    btn.appendChild(txt);
    tabLabelEls.set(meta.id, { el: txt, zh: meta.zh, en: meta.en });
    if (meta.badgeEl) btn.appendChild(meta.badgeEl);
    tabBtns.set(meta.id, btn);
    dockBar.appendChild(btn);
  }

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.id = "rt-dock-toggle";
  toggleBtn.className = "btn tiny rt-dock-toggle";
  toggleBtn.setAttribute("aria-expanded", "true");
  dockBar.appendChild(toggleBtn);

  const dockBody = document.createElement("div");
  dockBody.className = "rt-dock-body";
  dockBody.id = "rt-dock-body";

  const panels = new Map();
  const mkPanel = (id) => {
    const p = document.createElement("div");
    p.className = "rt-dock-panel";
    p.id = `rt-dock-panel-${id}`;
    p.dataset.rtPanel = id;
    p.setAttribute("role", "tabpanel");
    p.hidden = true;
    panels.set(id, p);
    dockBody.appendChild(p);
    return p;
  };

  // Tab 1: Display Strategy (+ chain controls + selected function card)
  const pDisplay = mkPanel("display");
  for (const id of ["rt-display", "rt-chain-section", "rt-selected"]) {
    const node = $(id);
    if (node) pDisplay.appendChild(node);
  }

  // Tab 2: Advanced (+ firmware target / BIN params + collapse groups + ELF guide)
  const pAdv = mkPanel("advanced");
  const targetSec = $("rt-target");
  const advSec = $("rt-advanced");
  if (targetSec) pAdv.appendChild(targetSec);
  if (advSec) pAdv.appendChild(advSec);

  // Tab 3: Analysis Log
  const pLog = mkPanel("log");
  const logHead = document.createElement("div");
  logHead.className = "rt-log-panel-head";
  const logTitle = document.createElement("span");
  logTitle.className = "rt-log-panel-title";
  logHead.appendChild(logTitle);
  if (logClear) logHead.appendChild(logClear);
  log.hidden = false;
  pLog.append(logHead, log);

  if (logBox) {
    logBox.dataset.rtDocked = "1";
    logBox.hidden = true;
  }

  grip.setAttribute("aria-controls", "rt-dock-body");
  param.replaceChildren(grip, dockBar, dockBody);

  const compact = 44; // 10px grip + 34px tab bar
  const minimum = 128;
  const advAlreadyOpen = Boolean(advSec?.open);
  let activeTab = advAlreadyOpen ? "advanced" : "display";
  let collapsed = false;
  let lastOpen = Number(localStorage.getItem("kdock_rt_dock_open")) || 0;
  let bottomDock = null;
  let userTouchedDock = advAlreadyOpen;
  let syncingGrip = false;
  let destroyed = false;
  let advObs = null;
  let dockSyncTimer = 0;
  let lastSyncedTab = null;
  let lastSyncedCollapsed = null;

  const hostParent = param.closest(".split") || param.parentElement || work.parentElement || document.body;

  function limits() {
    const totalH = hostParent?.clientHeight || window.innerHeight || 720;
    const max = Math.max(minimum, Math.min(Math.floor(totalH * 0.56), totalH - 180));
    const idleCollapsed = !shouldExpandLog() && !userTouchedDock;
    const initial = totalH < 320 || idleCollapsed ? compact : clamp(totalH * 0.25, minimum, 224);
    return { min: compact, max, initial, snap: minimum };
  }

  function flushBottomDock(animate = false) {
    if (destroyed || !bottomDock) return;
    if (lastSyncedCollapsed === collapsed && (collapsed || lastSyncedTab === activeTab)) return;
    lastSyncedCollapsed = collapsed;
    lastSyncedTab = activeTab;
    if (!collapsed) bottomDock.openPanel(activeTab, { panelId: activeTab });
    else bottomDock.setCollapsed(true, { animate });
  }

  function applyTabUi({ animate = false, deferPersist = false } = {}) {
    param.classList.toggle("rt-dock-collapsed", collapsed);
    toggleBtn.setAttribute("aria-expanded", String(!collapsed));
    toggleBtn.textContent = collapsed
      ? translate("展开 ▴", "Expand ▴")
      : translate("收起 ▾", "Collapse ▾");
    for (const [id, btn] of tabBtns) {
      btn.setAttribute("aria-selected", String(!collapsed && activeTab === id));
    }
    for (const [id, panel] of panels) {
      panel.hidden = collapsed || activeTab !== id;
    }
    dockBody.hidden = collapsed;
    if (!bottomDock) return;
    if (deferPersist || grip.classList.contains("dragging")) {
      clearTimeout(dockSyncTimer);
      dockSyncTimer = setTimeout(() => {
        dockSyncTimer = 0;
        if (!grip.classList.contains("dragging")) flushBottomDock(false);
      }, 140);
      return;
    }
    clearTimeout(dockSyncTimer);
    dockSyncTimer = 0;
    flushBottomDock(animate);
  }

  const resize = verticalGrip(
    grip,
    hostParent,
    limits,
    (height) => {
      syncingGrip = true;
      const show = height > compact;
      const atEnd = log.scrollHeight - log.clientHeight - log.scrollTop < 4;
      collapsed = !show;
      param.style.height = height + "px";
      dockBody.style.height = show ? Math.max(60, height - compact) + "px" : "0px";
      applyTabUi({ animate: false, deferPersist: grip.classList.contains("dragging") });
      if (show && activeTab === "log" && atEnd) log.scrollTop = log.scrollHeight;
      syncingGrip = false;
    },
    "kdock_rt_dock_h",
  );

  const onGripDragEnd = () => {
    if (destroyed) return;
    clearTimeout(dockSyncTimer);
    dockSyncTimer = 0;
    flushBottomDock(false);
  };
  grip.addEventListener("pointerup", onGripDragEnd);
  grip.addEventListener("pointercancel", onGripDragEnd);

  function openTab(tabId, { user = false, auto = false } = {}) {
    if (!panels.has(tabId)) return;
    if (user) userTouchedDock = true;
    if (auto && userTouchedDock && collapsed) return;
    activeTab = tabId;
    if (tabId === "advanced" && advSec && !advSec.open) advSec.open = true;
    if (collapsed) {
      collapsed = false;
      const { max, initial } = limits();
      const targetH = clamp(lastOpen || Math.max(minimum, initial), minimum, max);
      resize.set(targetH, user);
    } else {
      applyTabUi({ animate: false });
    }
    if (tabId === "log") log.scrollTop = log.scrollHeight;
  }

  function setCollapsed(nextCollapsed, { user = false } = {}) {
    if (user) userTouchedDock = true;
    const want = Boolean(nextCollapsed);
    if (want) {
      if (!collapsed) {
        const cur = resize.height();
        if (cur > compact) {
          lastOpen = cur;
          try { localStorage.setItem("kdock_rt_dock_open", String(lastOpen)); } catch (_) {}
        }
      }
      collapsed = true;
      resize.set(compact, user);
    } else {
      collapsed = false;
      const { max, initial } = limits();
      const targetH = clamp(lastOpen || Math.max(minimum, initial), minimum, max);
      resize.set(targetH, user);
    }
  }

  for (const [id, btn] of tabBtns) {
    btn.onclick = () => {
      userTouchedDock = true;
      if (!collapsed && activeTab === id) {
        setCollapsed(true, { user: true });
      } else {
        openTab(id, { user: true });
      }
    };
  }
  toggleBtn.onclick = () => {
    setCollapsed(!collapsed, { user: true });
  };

  // Compatibility: when external caller/test explicitly opens #rt-advanced, surface the Advanced tab.
  if (advSec && typeof MutationObserver !== "undefined") {
    advObs = new MutationObserver(() => {
      if (destroyed) return;
      if (advSec.open && (collapsed || activeTab !== "advanced")) {
        openTab("advanced", { user: true });
      }
    });
    advObs.observe(advSec, { attributes: true, attributeFilter: ["open"] });
  }

  // Lazily wire shared createBottomDock primitive (zero initial bundle delta)
  void import("./workbench-dock.js")
    .then(({ createBottomDock, createPanelRegistry }) => {
      if (destroyed || !param.isConnected) return;
      const registry = createPanelRegistry();
      for (const meta of tabsMeta) {
        registry.register(meta.id, {
          label: meta.en,
          defaultSlot: "bottom",
          mount() {
            for (const [pid, pEl] of panels) pEl.hidden = pid !== meta.id;
          },
        });
      }
      bottomDock = createBottomDock({
        id: "runtime",
        registry,
        storageKey: "kdock_runtime_dock_v5",
        defaultCollapsed: !shouldExpandLog(),
        defaultRatio: 0.25,
      });
      bottomDock.bindBody(dockBody);
      if (!userTouchedDock && !syncingGrip) {
        const saved = bottomDock.getState();
        if (saved.activeId && panels.has(saved.activeId)) activeTab = saved.activeId;
      }
      applyTabUi({ animate: false });
    })
    .catch(() => {});

  const sync = () => {
    if (destroyed || !param.isConnected) return;
    const hint = translate("拖动调整底部面板高度，双击复位", "Drag to resize bottom dock, double-click to reset");
    grip.title = hint;
    grip.setAttribute("aria-label", translate("运行图底部停靠栏高度", "Runtime dock height"));
    dockBar.setAttribute("aria-label", translate("运行图控制面板", "Runtime graph panels"));
    logTitle.textContent = translate("分析日志", "Analysis log");
    for (const item of tabLabelEls.values()) {
      item.el.textContent = translate(item.zh, item.en);
    }
    applyTabUi({ animate: false });
    resize.refresh();
  };

  sync();
  const offLang = window.kdockOnLang?.(sync);

  const api = {
    refresh: () => { if (!destroyed) resize.refresh(); },
    openTab,
    setCollapsed,
    getState: () => ({ activeTab, collapsed, height: resize.height() }),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(dockSyncTimer);
      dockSyncTimer = 0;
      resize.observer?.disconnect?.();
      advObs?.disconnect?.();
      advObs = null;
      grip.removeEventListener("pointerup", onGripDragEnd);
      grip.removeEventListener("pointercancel", onGripDragEnd);
      for (const btn of tabBtns.values()) btn.onclick = null;
      toggleBtn.onclick = null;
      bottomDock?.destroy?.();
      bottomDock = null;
      if (typeof offLang === "function") offLang();
      delete param.dataset.rtDockMounted;
      mountedRuntimeLayouts.delete(param);
    },
  };
  mountedRuntimeLayouts.set(param, api);
  return api;
}
