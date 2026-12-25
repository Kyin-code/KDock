// REQ-10: Lazy Environment Setup Workbench (top tabs, dismissible banner,
// per-task terminal bottom dock with bounded scroll & category switch race guard).
// Zero innerHTML; supports runtime language switching and explicit destroy().
import { createBottomDock, createPanelRegistry } from "./workbench-dock.js";
import "./styles/env-page.css";

const MAX_LINES_PER_TASK = 2000;

/**
 * Pure per-task terminal state manager for Environment Setup:
 * - Isolates log lines by task ID; untagged logs go to runningTaskId || "system" (never a previously failed activeTaskId).
 * - Prevents duplicate concurrent starts while a task is already running.
 * - Guarantees failed/pending tasks never resolve to status="ok".
 * - setProgress() updates task.detail without overwriting task.label.
 * - Caps stored lines per task so 1000+ line logs never bloat memory or expand layout.
 */
export function createEnvTerminalState({ maxLines = MAX_LINES_PER_TASK } = {}) {
  const tasks = new Map(); // taskId -> { id, label, detail, status, pct, lines: [] }
  let activeTaskId = "system";
  let runningTaskId = null;

  function ensureTask(id, label) {
    const key = String(id || "system");
    let task = tasks.get(key);
    if (!task) {
      task = { id: key, label: label || key, detail: "", status: "idle", pct: 0, lines: [] };
      tasks.set(key, task);
    } else if (label && !task.label) {
      task.label = label;
    }
    return task;
  }

  ensureTask("system", "常规输出");

  function beginTask(id, label) {
    if (runningTaskId) {
      return { ok: false, reason: "busy", runningTaskId };
    }
    const task = ensureTask(id, label);
    if (label) task.label = label;
    task.detail = "";
    task.status = "running";
    task.pct = 2;
    runningTaskId = task.id;
    activeTaskId = task.id;
    return { ok: true, task };
  }

  function appendLine(text, taskId) {
    // Route explicit taskId strictly to that task; otherwise only to a currently running task or "system".
    // Never leak scan/system/progress lines into a previously failed task being viewed!
    const targetId = taskId || runningTaskId || "system";
    const task = ensureTask(targetId);
    const raw = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
    for (const line of raw) {
      if (!line.trim() && raw.length > 1) continue;
      task.lines.push(line);
    }
    if (task.lines.length > maxLines) {
      task.lines.splice(0, task.lines.length - maxLines);
    }
    return task;
  }

  function setProgress(pct, detail, taskId) {
    const targetId = taskId || runningTaskId || "system";
    const task = ensureTask(targetId);
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    task.pct = clamped;
    // Never overwrite task.label; keep progress stage in task.detail!
    if (detail != null) task.detail = String(detail);
    return task;
  }

  function appendProgressEvent(pct, text) {
    const targetId = runningTaskId || "system";
    if (pct != null) setProgress(pct, text || "", targetId);
    if (text) appendLine(text, targetId);
    return ensureTask(targetId);
  }

  function setTaskLabel(id, label) {
    const task = tasks.get(String(id));
    if (task && label) task.label = label;
  }

  function finishTask(id, { ok, status, error = "" } = {}) {
    const key = String(id || runningTaskId || "system");
    const task = ensureTask(key);
    const resolvedStatus = status || (ok ? "ok" : "error");
    if (resolvedStatus === "ok") {
      task.status = "ok";
      task.pct = 100;
      task.detail = "";
    } else if (resolvedStatus === "pending") {
      task.status = "pending";
      task.pct = 100;
      if (error) appendLine(error, key);
    } else {
      task.status = "error";
      task.pct = 0;
      if (error) appendLine(error, key);
    }
    if (runningTaskId === key) runningTaskId = null;
    return task;
  }

  function selectTask(id) {
    const key = String(id || "system");
    if (tasks.has(key)) activeTaskId = key;
    return tasks.get(activeTaskId);
  }

  function clearTask(id = activeTaskId) {
    const task = tasks.get(String(id));
    if (task) task.lines.length = 0;
  }

  return {
    beginTask,
    appendLine,
    setProgress,
    appendProgressEvent,
    setTaskLabel,
    finishTask,
    selectTask,
    clearTask,
    ensureTask,
    getActiveTask: () => tasks.get(activeTaskId) || ensureTask("system"),
    getRunningTaskId: () => runningTaskId,
    listTasks: () => [...tasks.values()].map((t) => ({
      id: t.id,
      label: t.label,
      detail: t.detail,
      status: t.status,
      pct: t.pct,
      lineCount: t.lines.length,
    })),
    getTask: (id) => tasks.get(String(id)) || null,
  };
}

/**
 * Pure category-switch & filter race guard (E5):
 * Ensures slow async fetch/render for category A cannot overwrite active category B.
 */
export function createEnvCategoryGuard(initialCategory = "全部") {
  let activeCategory = initialCategory;
  let generation = 0;
  let committedItems = [];

  function switchCategory(category) {
    activeCategory = String(category || "全部");
    generation += 1;
    const reqGen = generation;
    const reqCat = activeCategory;
    return {
      category: reqCat,
      gen: reqGen,
      commit(items) {
        if (reqGen !== generation || reqCat !== activeCategory) return false;
        committedItems = Array.isArray(items) ? items.slice() : [];
        return true;
      },
      isCurrent: () => reqGen === generation && reqCat === activeCategory,
    };
  }

  return {
    switchCategory,
    getState: () => ({
      category: activeCategory,
      gen: generation,
      items: committedItems.slice(),
    }),
  };
}

let mountedEnvApi = null;

export function mountEnvWorkbench({
  english = () => document.documentElement.dataset.lang === "en",
  onTabChange,
} = {}) {
  if (mountedEnvApi) return mountedEnvApi;
  const $ = (id) => document.getElementById(id);
  const tr = (zh, en) => (english() ? en : zh);
  const term = createEnvTerminalState();
  const catGuard = createEnvCategoryGuard("全部");
  let activeTab = "components";
  let bannerDismissed = false;
  let dock = null;
  let tabLblEl = null;
  let toggleBtnEl = null;
  let clearBtnEl = null;
  let tasksBarAriaEl = null;

  term.setTaskLabel("system", tr("常规输出", "General Output"));

  function statusLabel(status) {
    if (status === "running") return tr("运行中", "Running");
    if (status === "ok") return tr("已完成", "Done");
    if (status === "pending") return tr("待重启/确认", "Action Required");
    if (status === "error") return tr("失败", "Failed");
    return tr("空闲", "Idle");
  }

  function renderTerminal() {
    const task = term.getActiveTask();
    const tasksBar = $("env-term-tasks");
    if (tasksBar) {
      tasksBar.textContent = "";
      for (const t of term.listTasks()) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "env-term-task-btn" + (t.id === task.id ? " active" : "");
        b.dataset.taskId = t.id;
        b.dataset.status = t.status;
        b.textContent = t.label + (t.lineCount ? ` (${t.lineCount})` : "");
        b.onclick = () => {
          term.selectTask(t.id);
          renderTerminal();
        };
        tasksBar.appendChild(b);
      }
    }
    const statusEl = $("env-term-status");
    if (statusEl) {
      statusEl.dataset.status = task.status;
      statusEl.textContent = statusLabel(task.status);
    }
    const nm = $("env-prog-name");
    if (nm) {
      nm.textContent = task.detail ? `${task.label} · ${task.detail}` : task.label;
    }
    const barWrap = $("env-term-bar");
    if (barWrap) barWrap.dataset.status = task.status;
    const bar = $("env-bar");
    if (bar) bar.style.width = `${task.pct}%`;
    const logEl = $("env-log");
    if (logEl) {
      logEl.textContent = task.lines.join("\n") + (task.lines.length ? "\n" : "");
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  const dockHost = $("env-bottom-dock");
  if (dockHost) {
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

    registry.register("output", {
      label: tr("安装与分析器输出", "Install & Analyzer Output"),
      createInstance() {
        const panel = document.createElement("div");
        panel.className = "wb-dock-panel env-term-panel";

        const head = document.createElement("div");
        head.className = "env-term-head";
        const tasksDiv = document.createElement("div");
        tasksDiv.id = "env-term-tasks";
        tasksDiv.className = "env-term-tasks";
        tasksDiv.setAttribute("role", "tablist");
        tasksDiv.setAttribute("aria-label", tr("输出任务", "Output tasks"));
        tasksBarAriaEl = tasksDiv;

        const progName = document.createElement("span");
        progName.id = "env-prog-name";
        progName.className = "lb";

        const statusBadge = document.createElement("span");
        statusBadge.id = "env-term-status";
        statusBadge.className = "env-term-status";
        statusBadge.dataset.status = "idle";
        statusBadge.textContent = tr("空闲", "Idle");

        const spacer = document.createElement("span");
        spacer.className = "grow";

        const clearBtn = document.createElement("button");
        clearBtn.id = "env-log-clear";
        clearBtn.type = "button";
        clearBtn.className = "btn tiny";
        clearBtn.textContent = tr("清空当前输出", "Clear Output");
        clearBtn.onclick = () => {
          term.clearTask();
          renderTerminal();
        };
        clearBtnEl = clearBtn;

        head.append(tasksDiv, progName, statusBadge, spacer, clearBtn);

        const barWrap = document.createElement("div");
        barWrap.id = "env-term-bar";
        barWrap.className = "env-term-bar";
        barWrap.dataset.status = "idle";
        const barFill = document.createElement("div");
        barFill.id = "env-bar";
        barWrap.appendChild(barFill);

        const pre = document.createElement("pre");
        pre.id = "env-log";
        pre.className = "env-term-log";

        panel.append(head, barWrap, pre);
        return { el: panel };
      },
      mount(container, st) {
        container.replaceChildren(st.el);
        renderTerminal();
      },
      unmount(_container, st) {
        st.el.remove();
      },
    });

    const syncBar = () => {
      const st = dock.getState();
      const isOpen = !st.collapsed && !!st.activeId;
      wrap.dataset.open = isOpen ? "1" : "0";
      tabBtn.classList.toggle("active", isOpen);
      tabBtn.setAttribute("aria-selected", String(isOpen));
      toggleBtn.textContent = isOpen ? "▾" : "▴";
    };

    dock = createBottomDock({
      id: "env-dock",
      registry,
      storageKey: "kdock_env_dock_tab",
      defaultCollapsed: true,
      onStateChange: syncBar,
    });

    const tabBtn = document.createElement("button");
    tabBtn.type = "button";
    tabBtn.className = "wb-dock-tab";
    tabBtn.dataset.dockTab = "output";
    tabBtn.dataset.helpTopic = "help-env-progress";
    tabBtn.setAttribute("role", "tab");
    tabBtn.setAttribute("aria-selected", "false");
    const tabLbl = document.createElement("span");
    tabLbl.className = "help-label";
    tabLbl.textContent = tr("安装与分析器输出", "Install & Analyzer Output");
    tabLblEl = tabLbl;
    tabBtn.appendChild(tabLbl);
    tabBtn.onclick = () => {
      const st = dock.getState();
      if (!st.collapsed && st.activeId === "output") dock.setCollapsed(true, { animate: false });
      else dock.openPanel("output");
    };
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "wb-dock-toggle";
    toggleBtn.title = tr("展开 / 收起终端输出", "Toggle output terminal");
    toggleBtn.onclick = () => tabBtn.click();
    toggleBtnEl = toggleBtn;
    bar.append(tabBtn, toggleBtn);
    wrap.append(bar, body);
    dockHost.replaceChildren(wrap);
    dock.bindBody(body);
    syncBar();
  }

  function setTab(tab) {
    activeTab = tab === "analyzer" ? "analyzer" : "components";
    document.querySelectorAll(".env-tab").forEach((btn) => {
      const on = btn.dataset.envTab === activeTab;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
    });
    const compPane = $("env-view-components");
    const anaPane = $("env-view-analyzer");
    if (compPane) compPane.hidden = activeTab !== "components";
    if (anaPane) anaPane.hidden = activeTab !== "analyzer";
    onTabChange?.(activeTab);
  }

  document.querySelectorAll(".env-tab").forEach((btn) => {
    btn.onclick = () => setTab(btn.dataset.envTab);
  });

  $("env-banner-close")?.addEventListener("click", () => {
    bannerDismissed = true;
    const b = $("env-first-banner");
    if (b) b.hidden = true;
  });

  function syncFirstBanner({ hasMissing = false, hasError = false, summaryText = "" } = {}) {
    const b = $("env-first-banner");
    const txt = $("env-banner-text");
    if (!b) return;
    if (bannerDismissed || (!hasMissing && !hasError)) {
      b.hidden = true;
      return;
    }
    // Preserve .help-label inside data-help-topic="help-env-first" (CR #594)!
    if (txt && summaryText) {
      const lbl = txt.querySelector(".help-label") || txt;
      lbl.textContent = summaryText;
    }
    b.hidden = false;
  }

  function openOutputDock() {
    if (dock) {
      const st = dock.getState();
      if (st.collapsed || st.activeId !== "output") dock.openPanel("output");
    }
    renderTerminal();
  }

  function refreshLang() {
    term.setTaskLabel("system", tr("常规输出", "General Output"));
    if (term.getTask("scan")) term.setTaskLabel("scan", tr("环境扫描", "Environment Scan"));
    if (tabLblEl) tabLblEl.textContent = tr("安装与分析器输出", "Install & Analyzer Output");
    if (toggleBtnEl) toggleBtnEl.title = tr("展开 / 收起终端输出", "Toggle output terminal");
    if (clearBtnEl) clearBtnEl.textContent = tr("清空当前输出", "Clear Output");
    if (tasksBarAriaEl) tasksBarAriaEl.setAttribute("aria-label", tr("输出任务", "Output tasks"));
    renderTerminal();
  }

  function destroy() {
    if (dockHost) dockHost.textContent = "";
    dock = null;
    mountedEnvApi = null;
  }

  mountedEnvApi = {
    term,
    catGuard,
    dock,
    setTab,
    getTab: () => activeTab,
    openOutputDock,
    renderTerminal,
    syncFirstBanner,
    refreshLang,
    destroy,
    resetBannerDismiss() {
      bannerDismissed = false;
    },
    isBannerDismissed: () => bannerDismissed,
    ensureScanTask() {
      term.ensureTask("scan", tr("环境扫描", "Environment Scan"));
      term.setTaskLabel("scan", tr("环境扫描", "Environment Scan"));
    },
    appendLog(line, taskId) {
      term.appendLine(line, taskId);
      renderTerminal();
    },
    appendProgressEvent(pct, text) {
      term.appendProgressEvent(pct, text);
      renderTerminal();
    },
    beginTask(id, label) {
      const res = term.beginTask(id, label);
      if (res.ok) openOutputDock();
      return res;
    },
    setProgress(pct, detail, taskId) {
      term.setProgress(pct, detail, taskId);
      renderTerminal();
    },
    finishTask(id, opts) {
      term.finishTask(id, opts);
      renderTerminal();
    },
  };
  return mountedEnvApi;
}
