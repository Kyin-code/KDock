// Selection is a property of the visible page. Activity and unread replies
// belong to the session even when the user is looking at another workspace.
export function createSessionStatus() {
  const key = "kdock_unread_sessions_v1";
  const unread = new Set();
  try {
    const ids = JSON.parse(localStorage.getItem(key) || "[]");
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string" && id) unread.add(id);
  } catch { /* corrupt or unavailable storage */ }
  function persist() {
    try {
      if (unread.size) localStorage.setItem(key, JSON.stringify([...unread]));
      else localStorage.removeItem(key);
    } catch { /* Continue tracking this window even if storage is full. */ }
  }
  function notify(id) {
    if (!unread.has(id)) {
      unread.add(id);
      persist();
    }
  }
  const terminal = new Set();
  const result = new Map();
  let lastViewed = null;
  return {
    unread, terminal,
    reconcile(sessions) {
      if (!unread.size) return;
      const ids = new Set(sessions.map(s => s.id));
      const size = unread.size;
      for (const id of unread) if (!ids.has(id)) unread.delete(id);
      if (size !== unread.size) persist();
    },
    viewed(id) {
      if (!id) return;
      lastViewed = id;
      if (unread.delete(id)) {
        if (!result.has(id)) result.set(id, "complete");
        persist();
      }
    },
    start(id) {
      result.delete(id);
      terminal.delete(id);
    },
    error(id, watching) {
      result.set(id, "error");
      if (!watching) notify(id);
    },
    finish(id, stopped, watching) {
      terminal.delete(id);
      if (stopped) result.set(id, "stopped");
      else if (result.get(id) !== "error") {
        result.set(id, "complete");
        if (!watching) notify(id);
      }
    },
    forget(id) {
      if (id === lastViewed) lastViewed = null;
      if (unread.delete(id)) persist();
      terminal.delete(id);
      result.delete(id);
    },
    indicator(id, { active, running, stopping, approval, manualTerminal }) {
      if (stopping) return "stopping";
      if (approval) return "approval";
      if (manualTerminal || terminal.has(id)) return "terminal";
      if (running) return "running";
      const outcome = result.get(id);
      if (outcome === "stopped" || outcome === "error") return outcome;
      if (unread.has(id)) return "unread";
      if (id === lastViewed && !active) return outcome === "complete" ? "complete" : "recent";
      return "";
    },
  };
}

// Shapes distinguish states even with reduced motion or limited color vision.
const icons = {
  running:  ["运行中", "M12 7.5A5 5 0 1 1 8 3"],
  stopping: ["正在停止…", "M5 4v8m6-8v8"],
  stopped:  ["已停止", "M4 4h8v8H4z"],
  approval: ["等你批准…", "M8 1.5 14.5 8 8 14.5 1.5 8Z M8 5.3v3 M8 10.7v.1"],
  terminal: ["终端命令执行中", "m2.5 4 4 4-4 4 M8.5 12H14"],
  error:    ["出错", "M4 4l8 8 M4 12l8-8"],
  complete: ["已完成 · 上次查看", "m2.5 8.5 3.5 3.4 7.5-8"],
  recent:   ["上次查看", "M4 2.5h8v11L8 11l-4 2.5Z"],
  unread:   ["有未读回复", ""],
};

export function paintSessionRow(row, state, active, unread, en) {
  row.classList.toggle("active", active);
  if (active) row.setAttribute("aria-current", "page");
  else row.removeAttribute("aria-current");
  const [label, path] = icons[state] || ["", ""];
  const description = [label && en(label), unread && state !== "unread" && en("有未读回复")].filter(Boolean).join(" · ");
  const mark = row.querySelector(".session-mark");
  if (mark.dataset.tip === description && row.dataset.state === state && row.classList.contains("unread") === unread) return;
  row.dataset.state = state;
  row.classList.toggle("unread", unread);
  mark.dataset.tip = description;
  mark.setAttribute("aria-label", description);
  mark.hidden = !description;
  // Only paths from the static table above are inserted.
  mark.innerHTML = (unread ? '<i></i>' : "") + (path
    ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="' + path + '"/></svg>' : "");
}
