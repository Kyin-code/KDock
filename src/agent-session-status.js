// Selection is a property of the visible page. Activity and unread replies
// belong to the session even when the user is looking at another workspace.
// V5 REQ-04/05: Persist per-session `lastReadTurnId`, never resurrect a green
// checkmark when switching away from an already-read session, and use a
// restrained semantic dot for genuinely unread completions.
let statusBootSeq = 0;

export function createSessionStatus(storage = () => localStorage) {
  const unreadKey = "kdock_unread_sessions_v1";
  const readTurnsKey = "kdock_read_turns_v1";
  const bootId = `${++statusBootSeq}-${Date.now().toString(36)}`;
  const unread = new Set();
  const lastReadTurn = new Map();

  try {
    const ids = JSON.parse(storage()?.getItem?.(unreadKey) || "[]");
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string" && id) unread.add(id);
  } catch { /* corrupt or unavailable storage */ }

  try {
    const stored = JSON.parse(storage()?.getItem?.(readTurnsKey) || "{}");
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [id, turnId] of Object.entries(stored)) {
        if (typeof id === "string" && id && (typeof turnId === "string" || typeof turnId === "number")) {
          lastReadTurn.set(id, String(turnId));
        }
      }
    }
  } catch { /* corrupt or unavailable storage */ }

  function persistUnread() {
    try {
      const store = storage();
      if (!store) return;
      if (unread.size) store.setItem(unreadKey, JSON.stringify([...unread]));
      else store.removeItem(unreadKey);
    } catch { /* Continue tracking this window even if storage is full. */ }
  }

  function persistReadTurns() {
    try {
      const store = storage();
      if (!store) return;
      if (lastReadTurn.size) store.setItem(readTurnsKey, JSON.stringify(Object.fromEntries(lastReadTurn)));
      else store.removeItem(readTurnsKey);
    } catch { /* Continue tracking this window even if storage is full. */ }
  }

  function notify(id) {
    if (!id) return;
    if (!unread.has(id)) {
      unread.add(id);
      persistUnread();
    }
  }

  const terminal = new Set();
  const result = new Map();
  const inFlight = new Set();
  const runSeq = new Map();
  const lastFinishedTurn = new Map();
  const readTokens = new Map();

  function addReadToken(id, raw) {
    if (!id || raw == null || raw === "") return "";
    const tok = String(raw);
    let set = readTokens.get(id);
    if (!set) {
      set = new Set();
      readTokens.set(id, set);
    }
    set.add(tok);
    if (set.size > 16) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    return tok;
  }

  for (const [id, turnId] of lastReadTurn.entries()) {
    addReadToken(id, turnId);
  }

  function isTurnRead(id, token) {
    if (!id || !token) return false;
    return lastReadTurn.get(id) === token || Boolean(readTokens.get(id)?.has(token));
  }

  function recordRead(id, primaryToken, ...extraTokens) {
    for (const raw of extraTokens) addReadToken(id, raw);
    const primary = addReadToken(id, primaryToken);
    if (primary && lastReadTurn.get(id) !== primary) {
      lastReadTurn.set(id, primary);
      persistReadTurns();
    }
  }

  return {
    unread,
    terminal,
    lastReadTurn,
    reconcile(sessions) {
      const ids = new Set((sessions || []).map(s => s.id));
      let unreadChanged = false;
      for (const id of unread) {
        if (!ids.has(id)) { unread.delete(id); unreadChanged = true; }
      }
      if (unreadChanged) persistUnread();
      let turnsChanged = false;
      for (const id of lastReadTurn.keys()) {
        if (!ids.has(id)) { lastReadTurn.delete(id); turnsChanged = true; }
      }
      if (turnsChanged) persistReadTurns();
      for (const map of [runSeq, lastFinishedTurn, readTokens, result]) {
        for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
      }
      for (const set of [inFlight, terminal]) {
        for (const id of set) if (!ids.has(id)) set.delete(id);
      }
    },
    viewed(id, turnId = null) {
      if (!id) return;
      const finishedToken = lastFinishedTurn.get(id) || "";
      const explicitToken = turnId != null && turnId !== "" ? String(turnId) : "";
      const primary = explicitToken || finishedToken;
      if (primary || finishedToken) {
        recordRead(id, primary, finishedToken, explicitToken);
      }
      if (unread.delete(id)) persistUnread();
      // Reading a completed session clears its transient completion state so
      // switching to another page never resurrects a stale indicator.
      if (result.get(id) === "complete") result.delete(id);
    },
    start(id) {
      if (!id) return;
      result.delete(id);
      terminal.delete(id);
      inFlight.add(id);
      runSeq.set(id, (runSeq.get(id) || 0) + 1);
    },
    error(id, watching, turnId = null) {
      inFlight.delete(id);
      result.set(id, "error");
      const token = turnId != null && turnId !== ""
        ? String(turnId)
        : (runSeq.has(id) ? `run:${bootId}:${runSeq.get(id)}` : `done:${id}:0`);
      lastFinishedTurn.set(id, token);
      if (watching) {
        recordRead(id, token);
      } else {
        notify(id);
      }
    },
    finish(id, stopped, watching, turnId = null) {
      terminal.delete(id);
      const wasRunning = inFlight.delete(id);
      if (stopped) {
        result.set(id, "stopped");
        return;
      }
      if (result.get(id) === "error") return;
      const explicitTurn = turnId != null && turnId !== "" ? String(turnId) : "";
      let token;
      if (explicitTurn) {
        token = explicitTurn;
      } else if (wasRunning) {
        token = `run:${bootId}:${runSeq.get(id) || 1}`;
      } else if (lastFinishedTurn.has(id)) {
        token = lastFinishedTurn.get(id);
      } else if (lastReadTurn.has(id) && !unread.has(id)) {
        token = lastReadTurn.get(id);
      } else {
        token = `done:${id}:0`;
      }
      lastFinishedTurn.set(id, token);
      if (watching) {
        result.delete(id);
        if (unread.delete(id)) persistUnread();
        recordRead(id, token);
        return;
      }
      // Only raise unread when this finished turn has not already been read.
      if (!isTurnRead(id, token)) {
        notify(id);
      }
    },
    forget(id) {
      if (unread.delete(id)) persistUnread();
      if (lastReadTurn.delete(id)) persistReadTurns();
      terminal.delete(id);
      inFlight.delete(id);
      runSeq.delete(id);
      lastFinishedTurn.delete(id);
      readTokens.delete(id);
      result.delete(id);
    },
    indicator(id, { running, stopping, approval, manualTerminal }) {
      if (stopping) return "stopping";
      if (approval) return "approval";
      if (manualTerminal || terminal.has(id)) return "terminal";
      if (running) return "running";
      const outcome = result.get(id);
      if (outcome === "stopped" || outcome === "error") return outcome;
      if (unread.has(id)) return "unread";
      return "";
    },
  };
}

// Shapes distinguish states even with reduced motion or limited color vision.
// Unread completions use a restrained dot (`<i></i>`) rather than a green checkmark.
const icons = {
  running:  ["运行中", "M12 7.5A5 5 0 1 1 8 3"],
  stopping: ["正在停止…", "M5 4v8m6-8v8"],
  stopped:  ["已停止", "M4 4h8v8H4z"],
  approval: ["等你批准…", "M8 1.5 14.5 8 8 14.5 1.5 8Z M8 5.3v3 M8 10.7v.1"],
  terminal: ["终端命令执行中", "m2.5 4 4 4-4 4 M8.5 12H14"],
  error:    ["出错", "M4 4l8 8 M4 12l8-8"],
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
