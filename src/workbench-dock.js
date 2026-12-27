/**
 * Unified Modern-IDE Composable Workbench Shell primitives:
 * - Shared PanelRegistry (type metadata + decoupled instance lifecycle)
 * - Safe layout persistence (stores only { version, slot, collapsed, ratio, activeId, panels };
 *   explicitly strips credentials/secrets and clamps geometry back into viewport on DPI/monitor changes)
 * - Smooth height + opacity collapse animation (#43 / #44, honors prefers-reduced-motion)
 * - BottomDock (IDEA / VS Code / Winc bottom tool-window tabs)
 * - SplitPaneHost (OpenCode-style flat composable '+' peer component host; autoOpen never steals focus
 *   and respects recently closed panels)
 */

const VALID_SLOTS = new Set(["bottom", "right", "left", "float"]);
const SECRET_KEY_RE = /(?:pass|pwd|secret|token|cookie|auth|credential|api[-_]?key|private[-_]?key)/i;
const MIN_RATIO = 0.12;
const MAX_RATIO = 0.72;

function clamp(n, min, max) {
  const num = Number(n);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function sanitizeId(raw, max = 64) {
  return String(raw ?? "").trim().replace(/[^a-zA-Z0-9_.:-]/g, "").slice(0, max);
}

/**
 * Strip any unknown/sensitive fields and sanitize a workbench layout snapshot.
 * Only structural metadata ({ version, slot, collapsed, ratio, activeId, panels }) survives.
 */
export function sanitizeDockLayout(raw, fallback = {}) {
  const baseSlot = VALID_SLOTS.has(fallback.slot) ? fallback.slot : "bottom";
  const baseRatio = clamp(fallback.ratio ?? 0.3, MIN_RATIO, MAX_RATIO);
  const out = {
    version: 1,
    slot: baseSlot,
    collapsed: Boolean(fallback.collapsed),
    ratio: baseRatio,
    activeId: sanitizeId(fallback.activeId || ""),
    panels: [],
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  if (VALID_SLOTS.has(raw.slot)) out.slot = raw.slot;
  if (typeof raw.collapsed === "boolean") out.collapsed = raw.collapsed;
  if (raw.ratio != null && Number.isFinite(Number(raw.ratio))) {
    out.ratio = Number(clamp(raw.ratio, MIN_RATIO, MAX_RATIO).toFixed(4));
  }
  if (typeof raw.activeId === "string") out.activeId = sanitizeId(raw.activeId);
  if (Array.isArray(raw.panels)) {
    const seen = new Set();
    for (const item of raw.panels) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const type = sanitizeId(item.type);
      const id = sanitizeId(item.id || type);
      if (!id || !type || seen.has(id)) continue;
      seen.add(id);
      const entry = {
        id,
        type,
        slot: VALID_SLOTS.has(item.slot) ? item.slot : out.slot,
        ratio: Number(clamp(item.ratio ?? out.ratio, MIN_RATIO, MAX_RATIO).toFixed(4)),
      };
      // Guard against accidental secret leakage in serialized layout descriptors.
      for (const k of Object.keys(entry)) {
        if (SECRET_KEY_RE.test(k)) delete entry[k];
      }
      out.panels.push(entry);
    }
  }
  return out;
}

export function loadDockLayout(storageKey, { storage = globalThis.localStorage, fallback = {} } = {}) {
  try {
    const raw = storage?.getItem?.(storageKey);
    if (!raw) return sanitizeDockLayout(null, fallback);
    return sanitizeDockLayout(JSON.parse(raw), fallback);
  } catch (_) {
    return sanitizeDockLayout(null, fallback);
  }
}

export function saveDockLayout(storageKey, layout, { storage = globalThis.localStorage } = {}) {
  const clean = sanitizeDockLayout(layout);
  try {
    storage?.setItem?.(storageKey, JSON.stringify(clean));
  } catch (_) {}
  return clean;
}

/**
 * Clamp a floating/saved rect back inside the active viewport so monitor unplug
 * or DPI/zoom changes never strand a panel or dialog off-screen.
 */
export function clampRectToViewport(rect, viewport, margin = 8) {
  const vw = Math.max(200, Number(viewport?.width) || 1024);
  const vh = Math.max(160, Number(viewport?.height) || 720);
  const safeTop = Math.max(margin, Number(viewport?.safeTop) || margin);
  const maxW = Math.max(160, vw - margin * 2);
  const maxH = Math.max(120, vh - safeTop - margin);
  const width = Math.round(clamp(rect?.width ?? maxW, 160, maxW));
  const height = Math.round(clamp(rect?.height ?? maxH, 120, maxH));
  const left = Math.round(clamp(rect?.left ?? margin, margin, Math.max(margin, vw - width - margin)));
  const top = Math.round(clamp(rect?.top ?? safeTop, safeTop, Math.max(safeTop, vh - height - margin)));
  return { left, top, width, height };
}

const collapseGen = new WeakMap();
const savedMinHeight = new WeakMap();

export function prefersReducedMotion() {
  try {
    return Boolean(globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  } catch (_) {
    return false;
  }
}

function clearCollapseStyles(el) {
  if (!el) return;
  el.style?.removeProperty?.("height");
  el.style?.removeProperty?.("opacity");
  el.style?.removeProperty?.("overflow");
  el.style?.removeProperty?.("transition");
  if (savedMinHeight.has(el)) {
    const prev = savedMinHeight.get(el);
    savedMinHeight.delete(el);
    if (prev) el.style?.setProperty?.("min-height", prev);
    else el.style?.removeProperty?.("min-height");
  } else if (el.dataset && "prevMinHeight" in el.dataset) {
    const prev = el.dataset.prevMinHeight;
    delete el.dataset.prevMinHeight;
    if (prev) el.style?.setProperty?.("min-height", prev);
    else el.style?.removeProperty?.("min-height");
  } else {
    el.style?.removeProperty?.("min-height");
  }
  if (el.dataset) {
    el.dataset.collapsing = "";
    delete el.dataset.collapsing;
    delete el.dataset.prevMinHeight;
  }
}

/**
 * Immediately invalidate any in-flight `animateCollapse` on `el` and clean inline styles.
 */
export function cancelCollapse(el) {
  if (!el) return;
  collapseGen.set(el, (collapseGen.get(el) || 0) + 1);
  clearCollapseStyles(el);
}

/**
 * Smooth slide-height + opacity collapse/expand animation (#43 Transfer ASIC / #44 Browser).
 * Generation-guarded so rapid toggling or tab switches never leave stale inline styles or hang tests.
 */
export function animateCollapse(el, open, {
  durationMs = 200,
  hiddenAttr = true,
  startHeight = null,
  measureLayout = false,
  reducedMotion = prefersReducedMotion(),
  onDone,
} = {}) {
  if (!el) return Promise.resolve();
  const nextOpen = Boolean(open);
  const gen = (collapseGen.get(el) || 0) + 1;
  collapseGen.set(el, gen);

  if (reducedMotion || durationMs <= 0 || typeof el.getBoundingClientRect !== "function") {
    clearCollapseStyles(el);
    if (hiddenAttr) el.hidden = !nextOpen;
    if (el.dataset) el.dataset.collapsed = nextOpen ? "0" : "1";
    onDone?.(nextOpen);
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const finish = () => {
      if (collapseGen.get(el) !== gen) {
        resolve();
        return;
      }
      clearCollapseStyles(el);
      if (hiddenAttr) el.hidden = !nextOpen;
      if (el.dataset) el.dataset.collapsed = nextOpen ? "0" : "1";
      onDone?.(nextOpen);
      resolve();
    };

    const startH = Number.isFinite(startHeight)
      ? Math.max(0, startHeight)
      : (el.hidden ? 0 : el.getBoundingClientRect().height);
    if (nextOpen && hiddenAttr) el.hidden = false;
    // Set data-collapsing BEFORE measuring scrollHeight so CSS rules like `:not([data-collapsing])`
    // keep the element participating in layout during both expand and collapse transitions.
    if (el.dataset) el.dataset.collapsing = nextOpen ? "expanding" : "collapsing";
    el.style.removeProperty("height");
    el.style.overflow = "hidden";
    // Measure the final border box, including padding that is removed only
    // during the animation, and honour the user's saved splitter height.
    if (measureLayout && nextOpen) {
      el.style.removeProperty("min-height");
      delete el.dataset.collapsing;
    }
    const targetH = nextOpen ? Math.max(0, measureLayout ? el.offsetHeight : el.scrollHeight) : 0;
    if (measureLayout && nextOpen) el.dataset.collapsing = "expanding";

    if (Math.abs(targetH - startH) < 1) {
      finish();
      return;
    }

    if (!savedMinHeight.has(el)) {
      const origMin = el.dataset && "prevMinHeight" in el.dataset
        ? el.dataset.prevMinHeight
        : (el.style?.getPropertyValue?.("min-height") || "");
      savedMinHeight.set(el, origMin);
    }
    el.style.minHeight = "0px";
    el.style.height = `${startH}px`;
    el.style.opacity = nextOpen ? "0" : "1";
    // Force style flush so the transition starts from startH cleanly.
    void el.offsetHeight;

    el.style.transition = `height ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${Math.max(120, Math.round(durationMs * 0.85))}ms ease`;
    el.style.height = `${targetH}px`;
    el.style.opacity = nextOpen ? "1" : "0";

    let done = false;
    const doneOnce = () => {
      if (done) return;
      done = true;
      el.removeEventListener?.("transitionend", onEnd);
      clearTimeout(timer);
      finish();
    };
    const onEnd = (ev) => {
      if (ev.target === el && ev.propertyName === "height") doneOnce();
    };
    el.addEventListener?.("transitionend", onEnd);
    const timer = setTimeout(doneOnce, durationMs + 60);
  });
}

/**
 * Shared panel type registry used by both BottomDock and SplitPaneHost.
 * Instances are created once per (panelId) and kept alive across slot switches/collapses
 * so connections, PTYs, drafts, and listeners are never duplicated or torn down prematurely.
 */
export function createPanelRegistry() {
  const defs = new Map();
  return {
    register(type, descriptor) {
      const key = sanitizeId(type);
      if (!key) throw new Error("Panel type is required");
      defs.set(key, {
        type: key,
        label: String(descriptor?.label || key),
        icon: String(descriptor?.icon || ""),
        singleton: descriptor?.singleton !== false,
        defaultSlot: VALID_SLOTS.has(descriptor?.defaultSlot) ? descriptor.defaultSlot : "bottom",
        createInstance: typeof descriptor?.createInstance === "function" ? descriptor.createInstance : null,
        mount: typeof descriptor?.mount === "function" ? descriptor.mount : null,
        unmount: typeof descriptor?.unmount === "function" ? descriptor.unmount : null,
      });
      return defs.get(key);
    },
    get(type) {
      return defs.get(sanitizeId(type)) || null;
    },
    has(type) {
      return defs.has(sanitizeId(type));
    },
    list() {
      return [...defs.values()];
    },
  };
}

/**
 * Shared decoupled instance manager for BottomDock & SplitPaneHost.
 * Tracks live instances independent of DOM mounting so moving/collapsing/re-mounting
 * never triggers duplicate creation or listener stacking.
 */
export function createPanelInstancePool(registry) {
  const instances = new Map(); // id -> { id, type, state, mountCount, mountedEl, dispose }
  return {
    ensure(id, type, initArgs) {
      const cleanId = sanitizeId(id || type);
      const existing = instances.get(cleanId);
      if (existing) return existing;
      const def = registry?.get(type);
      const state = def?.createInstance ? def.createInstance({ id: cleanId, type, ...initArgs }) : {};
      const record = {
        id: cleanId,
        type: sanitizeId(type),
        state,
        mountCount: 0,
        mountedEl: null,
        disposed: false,
      };
      instances.set(cleanId, record);
      return record;
    },
    get(id) {
      return instances.get(sanitizeId(id)) || null;
    },
    mount(id, container) {
      const rec = instances.get(sanitizeId(id));
      if (!rec || rec.disposed || !container) return null;
      if (rec.mountedEl === container) return rec;
      const def = registry?.get(rec.type);
      if (rec.mountedEl && def?.unmount) {
        def.unmount(rec.mountedEl, rec.state);
      }
      rec.mountedEl = container;
      rec.mountCount += 1;
      def?.mount?.(container, rec.state);
      return rec;
    },
    unmount(id) {
      const rec = instances.get(sanitizeId(id));
      if (!rec || !rec.mountedEl) return;
      const def = registry?.get(rec.type);
      def?.unmount?.(rec.mountedEl, rec.state);
      rec.mountedEl = null;
    },
    dispose(id) {
      const cleanId = sanitizeId(id);
      const rec = instances.get(cleanId);
      if (!rec) return false;
      this.unmount(cleanId);
      rec.disposed = true;
      if (typeof rec.state?.dispose === "function") rec.state.dispose();
      instances.delete(cleanId);
      return true;
    },
    list() {
      return [...instances.values()];
    },
  };
}

/**
 * Composable BottomDock controller (JetBrains IDEA / VS Code / Winc bottom tool-window).
 */
export function createBottomDock({
  id = "bottom-dock",
  registry = createPanelRegistry(),
  pool = createPanelInstancePool(registry),
  storage = globalThis.localStorage,
  storageKey = `kdock_dock_${id}`,
  defaultRatio = 0.3,
  defaultCollapsed = false,
  onStateChange,
} = {}) {
  const layout = loadDockLayout(storageKey, {
    storage,
    fallback: { slot: "bottom", collapsed: defaultCollapsed, ratio: defaultRatio },
  });
  let bodyEl = null;

  const persist = () => {
    saveDockLayout(storageKey, layout, { storage });
    onStateChange?.(getState());
  };

  const getState = () => ({
    slot: layout.slot,
    collapsed: layout.collapsed,
    ratio: layout.ratio,
    activeId: layout.activeId,
    panels: layout.panels.map((p) => ({ ...p })),
  });

  function syncActiveMount({ target = bodyEl, initArgs, animate = false } = {}) {
    if (!target) return null;
    const active = layout.activeId ? layout.panels.find((p) => p.id === layout.activeId) : null;
    if (layout.collapsed || !active) {
      if (animate) {
        void animateCollapse(target, false, { durationMs: 200 });
      } else {
        cancelCollapse(target);
        if ("hidden" in target) target.hidden = true;
        if (target.dataset) target.dataset.collapsed = "1";
      }
      return null;
    }
    const rec = pool.ensure(active.id, active.type, initArgs);
    pool.mount(active.id, target);
    if (animate) {
      void animateCollapse(target, true, { durationMs: 200 });
    } else {
      cancelCollapse(target);
      if ("hidden" in target) target.hidden = false;
      if (target.dataset) target.dataset.collapsed = "0";
    }
    return rec;
  }

  function openPanel(type, { panelId = type, ratio, initArgs, container } = {}) {
    const cleanType = sanitizeId(type);
    const cleanId = sanitizeId(panelId || cleanType);
    pool.ensure(cleanId, cleanType, initArgs);
    if (!layout.panels.some((p) => p.id === cleanId)) {
      layout.panels.push({
        id: cleanId,
        type: cleanType,
        slot: layout.slot,
        ratio: clamp(ratio ?? layout.ratio, MIN_RATIO, MAX_RATIO),
      });
    }
    const prevId = layout.activeId;
    if (prevId && prevId !== cleanId) pool.unmount(prevId);
    layout.activeId = cleanId;
    layout.collapsed = false;
    syncActiveMount({ target: container || bodyEl, initArgs, animate: false });
    persist();
    return pool.get(cleanId);
  }

  function closePanel(panelId, { dispose = false } = {}) {
    const cleanId = sanitizeId(panelId);
    const idx = layout.panels.findIndex((p) => p.id === cleanId);
    if (idx < 0) return false;
    if (dispose) pool.dispose(cleanId);
    else pool.unmount(cleanId);
    layout.panels.splice(idx, 1);
    if (layout.activeId === cleanId) {
      const next = layout.panels[Math.max(0, idx - 1)] || null;
      layout.activeId = next ? next.id : "";
      syncActiveMount({ target: bodyEl, animate: false });
    }
    persist();
    return true;
  }

  function setCollapsed(collapsed, { animate = true, el = bodyEl } = {}) {
    const next = Boolean(collapsed);
    layout.collapsed = next;
    syncActiveMount({ target: el || bodyEl, animate });
    persist();
    return layout.collapsed;
  }

  function setRatio(ratio) {
    layout.ratio = Number(clamp(ratio, MIN_RATIO, MAX_RATIO).toFixed(4));
    persist();
    return layout.ratio;
  }

  function bindBody(el) {
    bodyEl = el;
    syncActiveMount({ target: bodyEl, animate: false });
  }

  return {
    id,
    registry,
    pool,
    getState,
    bindBody,
    openPanel,
    closePanel,
    setCollapsed,
    toggleCollapsed: (opts) => setCollapsed(!layout.collapsed, opts),
    setRatio,
  };
}

/**
 * Composable flat '+' SplitPaneHost (OpenCode-style peer component host).
 * Respects recently user-closed components in `autoOpen` and never steals keyboard focus.
 */
export function createSplitPaneHost({
  id = "split-host",
  registry = createPanelRegistry(),
  pool = createPanelInstancePool(registry),
  storage = globalThis.localStorage,
  storageKey = `kdock_split_${id}`,
  defaultSlot = "right",
  defaultRatio = 0.36,
  onStateChange,
} = {}) {
  const layout = loadDockLayout(storageKey, {
    storage,
    fallback: { slot: defaultSlot, collapsed: false, ratio: defaultRatio },
  });
  const userClosed = new Set();
  let bodyEl = null;

  const persist = () => {
    saveDockLayout(storageKey, layout, { storage });
    onStateChange?.(getState());
  };

  const getState = () => ({
    slot: layout.slot,
    collapsed: layout.collapsed,
    ratio: layout.ratio,
    activeId: layout.activeId,
    panels: layout.panels.map((p) => ({ ...p })),
  });

  function syncActiveMount({ target = bodyEl, initArgs } = {}) {
    if (!target) return null;
    const active = layout.activeId ? layout.panels.find((p) => p.id === layout.activeId) : null;
    if (layout.collapsed || !active) {
      cancelCollapse(target);
      if ("hidden" in target) target.hidden = true;
      if (target.dataset) target.dataset.collapsed = "1";
      return null;
    }
    const rec = pool.ensure(active.id, active.type, initArgs);
    pool.mount(active.id, target);
    cancelCollapse(target);
    if ("hidden" in target) target.hidden = false;
    if (target.dataset) target.dataset.collapsed = "0";
    return rec;
  }

  function addComponent(type, { panelId = type, activate = true, initArgs, fromUser = true } = {}) {
    const cleanType = sanitizeId(type);
    const cleanId = sanitizeId(panelId || cleanType);
    if (fromUser) userClosed.delete(cleanId);
    pool.ensure(cleanId, cleanType, initArgs);
    if (!layout.panels.some((p) => p.id === cleanId)) {
      layout.panels.push({ id: cleanId, type: cleanType, slot: layout.slot, ratio: layout.ratio });
    }
    if (activate) {
      if (layout.activeId && layout.activeId !== cleanId) pool.unmount(layout.activeId);
      layout.activeId = cleanId;
      layout.collapsed = false;
      syncActiveMount({ target: bodyEl, initArgs });
    }
    persist();
    return pool.get(cleanId);
  }

  function removeComponent(panelId, { byUser = true, dispose = false } = {}) {
    const cleanId = sanitizeId(panelId);
    const idx = layout.panels.findIndex((p) => p.id === cleanId);
    if (idx < 0) return false;
    if (byUser) userClosed.add(cleanId);
    if (dispose) pool.dispose(cleanId);
    else pool.unmount(cleanId);
    layout.panels.splice(idx, 1);
    if (layout.activeId === cleanId) {
      const next = layout.panels[Math.max(0, idx - 1)] || null;
      layout.activeId = next ? next.id : "";
      syncActiveMount({ target: bodyEl });
    }
    persist();
    return true;
  }

  function selectComponent(panelId) {
    const cleanId = sanitizeId(panelId);
    const target = layout.panels.find((p) => p.id === cleanId);
    if (!target) return false;
    if (layout.activeId && layout.activeId !== cleanId) pool.unmount(layout.activeId);
    layout.activeId = cleanId;
    layout.collapsed = false;
    syncActiveMount({ target: bodyEl });
    persist();
    return true;
  }

  /**
   * Context-driven auto-open (e.g. Agent opens browser/terminal).
   * Respects user dismissal (`userClosed`) and never steals focus from the composer.
   */
  function autoOpen(type, { panelId = type, initArgs } = {}) {
    const cleanId = sanitizeId(panelId || type);
    if (userClosed.has(cleanId)) return { opened: false, reason: "user-dismissed" };
    const rec = addComponent(type, { panelId: cleanId, activate: true, initArgs, fromUser: false });
    return { opened: true, record: rec };
  }

  return {
    id,
    registry,
    pool,
    getState,
    bindBody(el) {
      bodyEl = el;
      syncActiveMount({ target: bodyEl });
    },
    addComponent,
    removeComponent,
    selectComponent,
    autoOpen,
    wasUserClosed: (panelId) => userClosed.has(sanitizeId(panelId)),
    clearUserClosed: (panelId) => (panelId ? userClosed.delete(sanitizeId(panelId)) : userClosed.clear()),
    setRatio(ratio) {
      layout.ratio = Number(clamp(ratio, MIN_RATIO, MAX_RATIO).toFixed(4));
      persist();
      return layout.ratio;
    },
  };
}
