// REQ-16: Lazy Sequence/Workflow Orchestration 3-tab bottom dock & node inspector state guard.
// Zero innerHTML; supports runtime language switching and explicit destroy().
import { createBottomDock, createPanelRegistry } from "./workbench-dock.js";
import "./styles/seq-page.css";

/**
 * Pure ID-bound node inspector patcher (F4):
 * Guarantees edits from a stale/detached input belonging to Node A never cross-write Node B,
 * even when Node A and Node B have identical display labels/types.
 */
export function applyNodeInspectorPatch({ nodes, activeNodeId, targetNodeId, patch }) {
  if (!activeNodeId || !targetNodeId || activeNodeId !== targetNodeId) {
    return { applied: false, reason: "selection_mismatch" };
  }
  const node = Array.isArray(nodes) ? nodes.find((n) => n && n.id === targetNodeId) : null;
  if (!node) {
    return { applied: false, reason: "node_not_found" };
  }
  if (!patch || typeof patch !== "object") {
    return { applied: false, reason: "invalid_patch" };
  }
  Object.assign(node, patch);
  return { applied: true, node };
}

/**
 * Pure Sequence Inspector state machine (F3 / F4):
 * Tracks current selected node ID and cleanly zeroes inspector fields on deselect or delete.
 */
export function createSeqInspectorState() {
  let selectedId = null;
  let version = 0;

  return {
    select(id) {
      const next = id ? String(id) : null;
      if (next !== selectedId) {
        selectedId = next;
        version += 1;
      }
      return { selectedId, version };
    },
    clear() {
      selectedId = null;
      version += 1;
      return { selectedId, version };
    },
    onNodeDeleted(deletedId) {
      if (selectedId && String(deletedId) === selectedId) {
        selectedId = null;
        version += 1;
        return true;
      }
      return false;
    },
    canCommit(boundId, boundVersion) {
      return !!selectedId && selectedId === String(boundId) && version === boundVersion;
    },
    snapshot: () => ({ selectedId, version }),
  };
}

let mountedSeqDock = null;

/**
 * Idempotently mounts the 3-tab collapsible bottom dock (`logs` / `conns` / `plans`) into `#sq-logbox`.
 * Re-calling across repeated tab switches never duplicates DOM elements or event listeners (F5).
 */
export function mountSeqDock({
  english = () => document.documentElement.dataset.lang === "en",
  getSummary,
  onTabChange,
} = {}) {
  if (mountedSeqDock) {
    mountedSeqDock.refreshSummary();
    return mountedSeqDock;
  }
  const $ = (id) => document.getElementById(id);
  const tr = (zh, en) => (english() ? en : zh);
  const host = $("sq-logbox");
  if (!host) return null;

  host.classList.add("seq-dock-host");
  const registry = createPanelRegistry();
  const wrap = document.createElement("div");
  wrap.className = "wb-dock";
  wrap.dataset.open = "0";
  const bar = document.createElement("div");
  bar.className = "wb-dock-bar";
  bar.setAttribute("role", "tablist");
  const body = document.createElement("div");
  body.className = "wb-dock-body";
  body.hidden = true;
  const parking = $("sq-dock-parking");

  const tabDefs = [
    { id: "logs", label: () => tr("运行日志", "Run Logs"), sourceId: "sq-pane-logs" },
    { id: "conns", label: () => tr("连接与限制", "Connections & Limits"), sourceId: "sq-pane-conns" },
    { id: "plans", label: () => tr("编排文件", "Workflow Plans"), sourceId: "sq-pane-plans" },
  ];

  for (const def of tabDefs) {
    registry.register(def.id, {
      label: def.label(),
      createInstance() {
        const panel = document.createElement("div");
        panel.className = "wb-dock-panel seq-dock-pane";
        panel.dataset.seqPane = def.id;
        return { el: panel, sourceId: def.sourceId };
      },
      mount(container, st) {
        const src = $(st.sourceId);
        if (src && src.parentElement !== st.el) {
          src.hidden = false;
          st.el.appendChild(src);
        }
        container.replaceChildren(st.el);
        if (def.id === "plans") refreshSummary();
      },
      unmount(_container, st) {
        const src = st.el.querySelector(`#${st.sourceId}`);
        if (src && parking) parking.appendChild(src);
        st.el.remove();
      },
    });
  }

  let dock = null;
  const syncBar = () => {
    const st = dock.getState();
    const isOpen = !st.collapsed && !!st.activeId;
    wrap.dataset.open = isOpen ? "1" : "0";
    for (const b of bar.querySelectorAll(".wb-dock-tab")) {
      const on = isOpen && b.dataset.dockTab === st.activeId;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    }
    toggleBtn.textContent = isOpen ? "▾" : "▴";
    onTabChange?.(isOpen ? st.activeId : null);
  };

  dock = createBottomDock({
    id: "seq-dock",
    registry,
    storageKey: "kdock_seq_dock_tab",
    defaultCollapsed: true,
    onStateChange: syncBar,
  });

  for (const def of tabDefs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "wb-dock-tab";
    btn.dataset.dockTab = def.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", "false");
    btn.textContent = def.label();
    btn.onclick = () => {
      const st = dock.getState();
      if (!st.collapsed && st.activeId === def.id) dock.setCollapsed(true, { animate: false });
      else dock.openPanel(def.id);
    };
    bar.appendChild(btn);
  }
  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "wb-dock-toggle";
  toggleBtn.title = tr("展开 / 收起底栏", "Toggle bottom dock");
  toggleBtn.onclick = () => {
    const st = dock.getState();
    if (!st.collapsed && st.activeId) dock.setCollapsed(true, { animate: false });
    else dock.openPanel(st.activeId || "logs");
  };
  bar.appendChild(toggleBtn);
  wrap.append(bar, body);
  host.replaceChildren(wrap);
  dock.bindBody(body);
  syncBar();

  function refreshSummary() {
    const el = $("sq-plans-meta");
    if (!el || typeof getSummary !== "function") return;
    const info = getSummary();
    if (!info) return;
    el.textContent = tr(
      `当前画布：${info.nodes} 个节点 · ${info.edges} 条连线 · ${info.conns} 个中控连接`,
      `Canvas: ${info.nodes} nodes · ${info.edges} edges · ${info.conns} connections`,
    );
  }

  function refreshLang() {
    for (const def of tabDefs) {
      const btn = bar.querySelector(`[data-dock-tab="${def.id}"]`);
      if (btn) btn.textContent = def.label();
    }
    toggleBtn.title = tr("展开 / 收起底栏", "Toggle bottom dock");
    refreshSummary();
  }

  function destroy() {
    for (const def of tabDefs) {
      const src = $(def.sourceId);
      if (src && parking && src.parentElement !== parking) parking.appendChild(src);
    }
    host.textContent = "";
    dock = null;
    mountedSeqDock = null;
  }

  mountedSeqDock = {
    dock,
    openTab(id) {
      if (!id) return;
      const st = dock.getState();
      if (st.collapsed || st.activeId !== id) dock.openPanel(id);
    },
    close() {
      dock.setCollapsed(true, { animate: false });
    },
    activeTab: () => {
      const st = dock.getState();
      return st.collapsed ? null : (st.activeId || null);
    },
    refreshSummary,
    refreshLang,
    destroy,
  };
  return mountedSeqDock;
}
