/**
 * 只把同一会话的新 meta 合进当前视图，避免迟到事件把用户切到的另一个会话覆盖掉，
 * 同时对 `title_version` / `title_manual` 做单调保护，防止旧列表或迟到自动标题回退新标题。
 */
export function mergeSessionMeta(current, incoming) {
  if (!current || !incoming || typeof incoming !== "object") return current;
  if (!incoming.id || incoming.id !== current.id) return current;
  const merged = { ...current, ...incoming };

  const curVer = Number.isFinite(Number(current.title_version)) ? Number(current.title_version) : 0;
  const hasIncVer = incoming.title_version != null && Number.isFinite(Number(incoming.title_version));
  const incVer = hasIncVer ? Number(incoming.title_version) : curVer;
  const curManual = Boolean(current.title_manual);
  const incManual = Boolean(incoming.title_manual);

  if (hasIncVer && incVer < curVer) {
    merged.title = current.title;
    merged.title_version = curVer;
    merged.title_manual = curManual;
  } else if (incVer === curVer && curManual && !incManual) {
    merged.title = current.title;
    merged.title_version = curVer;
    merged.title_manual = true;
  } else if (!incoming.title && current.title) {
    merged.title = current.title;
    merged.title_version = Math.max(curVer, incVer);
    merged.title_manual = curManual || incManual;
  } else {
    merged.title_version = Math.max(curVer, incVer);
    merged.title_manual = incManual || (curManual && incVer === curVer);
  }
  return merged;
}

/**
 * 合并后端拉回的会话列表与本地已知会话，防止旧快照覆盖更新的 `title_version` / 手动标题。
 */
export function mergeSessionList(existingList, incomingList, activeMeta = null) {
  if (!Array.isArray(incomingList)) return [];
  const byId = new Map();
  if (Array.isArray(existingList)) {
    for (const item of existingList) {
      if (item && item.id) byId.set(item.id, item);
    }
  }
  if (activeMeta && activeMeta.id) {
    const prev = byId.get(activeMeta.id);
    byId.set(activeMeta.id, prev ? mergeSessionMeta(prev, activeMeta) : activeMeta);
  }
  return incomingList.map((item) => {
    if (!item || !item.id) return item;
    const prev = byId.get(item.id);
    return prev ? mergeSessionMeta(prev, item) : item;
  });
}

/**
 * Apply an asynchronous session rename result strictly to `targetId` using monotonic
 * `title_version` / `title_manual` merging, so switching to another session while
 * a rename request is in flight never pollutes the newly active session and
 * out-of-order responses for the same session never overwrite a newer version.
 */
export function applySessionRenameResult({
  sessions = [],
  activeMeta = null,
  targetId = "",
  title = "",
  response = null,
  manual = true,
} = {}) {
  const sid = String(targetId || "");
  if (!sid) return { sessions, activeMeta, changedActive: false };
  const existing = (Array.isArray(sessions) ? sessions.find((s) => s && s.id === sid) : null)
    || (activeMeta && activeMeta.id === sid ? activeMeta : null);
  const existingVer = Number.isFinite(Number(existing?.title_version)) ? Number(existing.title_version) : 0;
  const respVer = response && response.title_version != null && Number.isFinite(Number(response.title_version))
    ? Number(response.title_version)
    : existingVer + 1;
  const incoming = {
    ...(response && typeof response === "object" ? response : {}),
    id: sid,
    title: String(response?.title || title || existing?.title || ""),
    title_manual: response?.title_manual != null ? Boolean(response.title_manual) : Boolean(manual),
    title_version: respVer,
  };
  let found = false;
  const nextSessions = (Array.isArray(sessions) ? sessions : []).map((item) => {
    if (!item || item.id !== sid) return item;
    found = true;
    return mergeSessionMeta(item, incoming);
  });
  if (!found && existing) nextSessions.push(mergeSessionMeta(existing, incoming));
  const nextActive = activeMeta && activeMeta.id === sid
    ? mergeSessionMeta(activeMeta, incoming)
    : activeMeta;
  const changedActive = Boolean(activeMeta && nextActive && activeMeta.id === sid &&
    (activeMeta.title !== nextActive.title || activeMeta.title_version !== nextActive.title_version));
  return { sessions: nextSessions, activeMeta: nextActive, changedActive };
}

/** 会话标题或两个称呼变化时，当前对话需要立即重画。 */
export function sessionMetaDisplayChanged(before, after) {
  if (!before || !after || before.id !== after.id) return false;
  return ["title", "user_name", "agent_name"].some((key) => (before[key] || "") !== (after[key] || ""));
}

export function sessionSpeaker(meta, kind) {
  if (kind === "user") return (meta && meta.user_name) || "你";
  if (kind === "assistant") return (meta && meta.agent_name) || "Agent";
  if (kind === "err") return "出错";
  return "系统";
}

export function agentDisplayName(meta) {
  const name = String((meta && meta.agent_name) || "").trim();
  return name && name !== "Agent" ? name : "";
}

export function countUserTurns(events) {
  return (Array.isArray(events) ? events : []).reduce(
    (count, event) => count + (event && event.type === "user" ? 1 : 0),
    0,
  );
}

/** Format a persisted event timestamp in the compact style used by chat. */
export function eventTimeText(tsValue) {
  const ts = Number(tsValue || 0);
  if (!(ts > 0)) return "";
  const d = new Date(ts);
  const p2 = (n) => String(n).padStart(2, "0");
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? `${hm}:${p2(d.getSeconds())}` : `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${hm}`;
}

/** Model/time is turn-finish metadata. Intermediate assistant segments emitted
 *  before tools run must not show it while the turn is still in progress. */
export function assistantMetaText(ev, running = false) {
  if (running) return "";
  const parts = [];
  if (ev && ev.model) parts.push(String(ev.model));
  const ts = Number((ev && ev.ts) || 0);
  const time = eventTimeText(ts);
  if (time) parts.push(time);
  return parts.join(" · ");
}

/**
 * Coordinates in-flight `agent_session_load` requests against session deletion
 * so deleting a session immediately invalidates stale loads, never resurrects a
 * deleted snapshot, and never wipes a newly opened sibling session.
 */
export function createSessionLifecycleGuard() {
  let latestSeq = 0;
  let activeLoadTarget = null;
  const deletingIds = new Set();
  const deletedIds = new Set();
  const epochs = new Map();

  const epochOf = (id) => epochs.get(id) || 0;
  const bumpEpoch = (id) => {
    const next = epochOf(id) + 1;
    epochs.set(id, next);
    return next;
  };

  return {
    beginLoad(sessionId) {
      const id = String(sessionId || "");
      if (!id || deletingIds.has(id) || deletedIds.has(id)) return null;
      const seq = ++latestSeq;
      activeLoadTarget = id;
      return { seq, sessionId: id, epoch: epochOf(id) };
    },
    isLoadValid(token) {
      if (!token || !token.sessionId) return false;
      if (token.seq !== latestSeq) return false;
      if (deletingIds.has(token.sessionId) || deletedIds.has(token.sessionId)) return false;
      return epochOf(token.sessionId) === token.epoch;
    },
    isDeleted(sessionId) {
      const id = String(sessionId || "");
      return !id || deletingIds.has(id) || deletedIds.has(id);
    },
    beginDelete(sessionId) {
      const id = String(sessionId || "");
      if (!id) return;
      deletingIds.add(id);
      bumpEpoch(id);
      if (activeLoadTarget === id) {
        ++latestSeq;
        activeLoadTarget = null;
      }
    },
    confirmDeleted(sessionId) {
      const id = String(sessionId || "");
      if (!id) return;
      deletingIds.delete(id);
      deletedIds.add(id);
      bumpEpoch(id);
      if (activeLoadTarget === id) {
        ++latestSeq;
        activeLoadTarget = null;
      }
    },
    reconcileDeleteFailure(sessionId, verifiedSessions) {
      const id = String(sessionId || "");
      if (!id) return { actuallyDeleted: false };
      deletingIds.delete(id);
      if (Array.isArray(verifiedSessions)) {
        const stillPresent = verifiedSessions.some((item) => item && String(item.id) === id);
        if (!stillPresent) {
          this.confirmDeleted(id);
          return { actuallyDeleted: true };
        }
      }
      return { actuallyDeleted: false };
    },
    shouldClearActiveView(currentMetaId, deletedSessionId) {
      return Boolean(currentMetaId && deletedSessionId && String(currentMetaId) === String(deletedSessionId));
    },
  };
}

/**
 * Freezes the session delete target before awaiting confirmation so a slow
 * sibling session load finishing in the background can never redirect deletion.
 */
export function freezeSessionDeleteTarget(meta) {
  const id = String((meta && meta.id) || "");
  const title = String((meta && meta.title) || "").trim();
  return id ? { id, title } : null;
}

/**
 * Decides how to handle a delayed `agent_send` failure without clobbering
 * newer user input typed into the composer while the request was in flight.
 */
export function resolveFailedSendDraft({
  sameView,
  currentDraft,
  failedText,
  fromInput = true,
  hasAttachments = false,
}) {
  const current = String(currentDraft == null ? "" : currentDraft);
  const failed = String(failedText == null ? "" : failedText);
  const attached = Boolean(hasAttachments);
  if (!failed && !attached) {
    return {
      action: "noop",
      nextDraft: current,
      showRecovery: false,
      failedText: "",
      hasAttachments: false,
      allowDirectRetry: false,
    };
  }
  if (fromInput && sameView && current === "" && !attached) {
    return {
      action: "restore-inline",
      nextDraft: failed,
      showRecovery: false,
      failedText: failed,
      hasAttachments: false,
      allowDirectRetry: true,
    };
  }
  return {
    action: "preserve-draft",
    nextDraft: current,
    showRecovery: true,
    failedText: failed,
    hasAttachments: attached,
    allowDirectRetry: !attached,
  };
}

/**
 * Tracks failed Agent sends per session so retries never delete the recovery
 * record before `agent_send` actually succeeds, and failed sends that included
 * attachments only offer draft restoration rather than blind text-only resend.
 */
export function createFailedSendStore() {
  const entries = new Map();
  let seq = 0;
  return {
    get(sessionId) {
      const id = String(sessionId || "");
      return id ? entries.get(id) || null : null;
    },
    record(sessionId, { text = "", error = "", hasAttachments = false } = {}) {
      const id = String(sessionId || "");
      if (!id) return null;
      const attached = Boolean(hasAttachments);
      const entry = {
        token: ++seq,
        text: String(text || ""),
        error: String(error || ""),
        hasAttachments: attached,
        allowDirectRetry: !attached,
        retrying: false,
      };
      entries.set(id, entry);
      return entry;
    },
    delete(sessionId, expectedToken = null) {
      const id = String(sessionId || "");
      if (!id) return false;
      const cur = entries.get(id);
      if (!cur) return false;
      if (expectedToken != null && cur.token !== expectedToken) return false;
      return entries.delete(id);
    },
    async retry(sessionId, sendFn, onChange) {
      const id = String(sessionId || "");
      const cur = id ? entries.get(id) : null;
      if (!cur) return { ok: false, reason: "missing" };
      if (!cur.allowDirectRetry || cur.hasAttachments) return { ok: false, reason: "attachments" };
      if (cur.retrying) return { ok: false, reason: "busy" };
      cur.retrying = true;
      onChange?.();
      try {
        const res = await sendFn(cur);
        const ok = res === true || Boolean(res && typeof res === "object" && res.ok);
        if (ok) {
          this.delete(id, cur.token);
          onChange?.();
          return { ok: true, reason: "sent" };
        }
        const latest = entries.get(id);
        if (latest && latest.token === cur.token) {
          latest.retrying = false;
          if (res && typeof res === "object" && res.error) latest.error = String(res.error);
        }
        onChange?.();
        return { ok: false, reason: (res && typeof res === "object" && res.reason) || "failed" };
      } catch (err) {
        const latest = entries.get(id);
        if (latest && latest.token === cur.token) {
          latest.retrying = false;
          latest.error = String(err && err.message ? err.message : err);
        }
        onChange?.();
        return { ok: false, reason: "error", error: err };
      }
    },
  };
}

/**
 * Non-destructively restores failed message text into the composer:
 * fills directly when empty, or appends after a blank line when draft B exists.
 */
export function mergeRecoveredDraft(currentDraft, failedText) {
  const current = String(currentDraft == null ? "" : currentDraft);
  const failed = String(failedText == null ? "" : failedText);
  if (!failed) return current;
  if (!current.trim()) return failed;
  return `${current}\n\n${failed}`;
}
