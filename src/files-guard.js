/**
 * Pure state & snapshot guards for the Files service page & built-in TFTP server (#354):
 * - TFTP server: freezes `(root, port, allowWrite)` per start attempt, requires explicit
 *   confirmation on write-enabled starts (including after preference restore or root/port change),
 *   serializes all start/stop/restart operations, preserves true state & retryability on errors,
 *   and immediately rolls back a write-enabled start if the user unchecks Allow writes in flight.
 * - Remote file operations: isolates `flList` / `flPull` / `flDelete` / `flSend` across mode switches
 *   and connection generation changes (`connGen` + `listSeq`).
 */

export function createFilesContextGuard() {
  let connGen = 0;
  let listSeq = 0;
  let boundTarget = null;

  const normalizeTarget = (t = {}) => ({
    proto: String(t.proto || ""),
    host: String(t.host || "").trim(),
    port: Number(t.port) || 0,
    user: String(t.user || "").trim(),
  });
  const formatTargetLabel = (t) => `${t.proto.toUpperCase()} ${t.user ? `${t.user}@` : ""}${t.host}:${t.port}`;

  return {
    get connGen() { return connGen; },
    get listSeq() { return listSeq; },
    invalidateConnection() {
      connGen += 1;
      listSeq += 1;
      boundTarget = null;
      return connGen;
    },
    isCurrentGen(gen) {
      return gen === connGen;
    },
    bindNetTarget(netId, target) {
      const norm = normalizeTarget(target);
      boundTarget = Object.freeze({
        netId: Number(netId) || 0,
        ...norm,
        label: formatTargetLabel(norm),
      });
      return boundTarget;
    },
    boundNetTarget() {
      return boundTarget;
    },
    matchesDraft(draft) {
      if (!boundTarget || !draft) return false;
      const norm = normalizeTarget(draft);
      return (
        (Number(draft.netId) || 0) === boundTarget.netId
        && norm.proto === boundTarget.proto
        && norm.host === boundTarget.host
        && norm.port === boundTarget.port
        && norm.user === boundTarget.user
      );
    },
    async closeSession({ netId = 0, onSyncClear = null, closeRemote = null, onAfterClose = null } = {}) {
      const closeGen = this.invalidateConnection();
      onSyncClear?.(closeGen);
      if (netId && typeof closeRemote === "function") {
        await closeRemote(netId);
      }
      if (!this.isCurrentGen(closeGen)) {
        return { ok: false, stale: true, closeGen };
      }
      onAfterClose?.(closeGen);
      return { ok: true, stale: false, closeGen };
    },
    nextListSeq() {
      listSeq += 1;
      return { seq: listSeq, connGen };
    },
    isListCurrent(ticket, currentMode, currentNetId, expectedMode, expectedNetId) {
      return (
        ticket.seq === listSeq
        && ticket.connGen === connGen
        && currentMode === expectedMode
        && currentNetId === expectedNetId
      );
    },
    capture({ mode = "", netId = 0, dir = "/", targetLabel = "" } = {}) {
      return Object.freeze({
        connGen,
        mode: String(mode || ""),
        netId: Number(netId) || 0,
        dir: String(dir || "/"),
        targetLabel: String(targetLabel || ""),
      });
    },
    matches(snap, { mode = "", netId = 0 } = {}) {
      return (
        Boolean(snap)
        && snap.connGen === connGen
        && snap.mode === String(mode || "")
        && snap.netId === (Number(netId) || 0)
      );
    },
  };
}

export function createTftpServerController({
  invoke,
  confirm,
  readSnapshot,
  onState = () => {},
  onLog = () => {},
  onWarnSync = () => {},
  onPersist = () => {},
  onToast = () => {},
  onNotify = () => {},
  en = (s) => s,
} = {}) {
  let running = false;
  let runningSnap = null;
  let confirmedWriteKey = "";
  let pendingStart = false;
  let queue = Promise.resolve();

  const writeKeyOf = (snap) => `${snap.root}|${snap.port}`;
  const safe = (fn, ...args) => {
    try { fn(...args); } catch (_) {}
  };
  const syncWarn = () => {
    const cur = readSnapshot();
    safe(onWarnSync, Boolean(runningSnap?.allowWrite || cur.allowWrite));
  };

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  function invalidateConfirmation() {
    confirmedWriteKey = "";
    syncWarn();
  }

  async function doStartInternal() {
    if (running) {
      return { ok: false, reason: "already-running", snap: runningSnap };
    }
    const snap = Object.freeze({
      root: String(readSnapshot().root || "").trim(),
      port: Number(readSnapshot().port) || 69,
      allowWrite: Boolean(readSnapshot().allowWrite),
    });
    if (!snap.root) {
      safe(onToast, en("先选一个 TFTP 根目录"), true);
      syncWarn();
      return { ok: false, reason: "no-root" };
    }
    if (snap.allowWrite) {
      const key = writeKeyOf(snap);
      if (confirmedWriteKey !== key) {
        const prompt = `${en("TFTP 协议无身份认证，开启写入后同网段任意设备均可向根目录写入或覆盖文件。")}\n${en("根目录：")}${snap.root}\n${en("端口：")}UDP ${snap.port}\n\n${en("确定以允许写入模式启动 TFTP 服务吗？")}`;
        const ok = await confirm(prompt, en("确认启动 TFTP 写入服务"), true, en("确认启动"));
        if (!ok) {
          syncWarn();
          return { ok: false, reason: "cancelled" };
        }
        const afterConfirm = readSnapshot();
        if (!afterConfirm.allowWrite || String(afterConfirm.root || "").trim() !== snap.root || (Number(afterConfirm.port) || 69) !== snap.port) {
          safe(onToast, en("TFTP 配置在确认期间已变更，启动已取消"), true);
          syncWarn();
          return { ok: false, reason: "changed" };
        }
        confirmedWriteKey = key;
      }
    }
    let r;
    try {
      r = await invoke("tftp_server_start", {
        root: snap.root,
        port: snap.port,
        allowWrite: snap.allowWrite,
      });
    } catch (e) {
      running = false;
      runningSnap = null;
      confirmedWriteKey = "";
      safe(onState, `${en("启动失败: ")}${e}`, "err", false);
      safe(onToast, String(e), true);
      syncWarn();
      return { ok: false, reason: "start-failed", error: String(e) };
    }
    const actualPort = Number(r?.port) || snap.port;
    const actualRoot = String(r?.root || snap.root);
    const afterStart = readSnapshot();
    // If user unchecked Allow writes while start was in-flight, stop immediately so no silent writable server remains.
    if (snap.allowWrite && !afterStart.allowWrite) {
      try {
        await invoke("tftp_server_stop");
        running = false;
        runningSnap = null;
        confirmedWriteKey = "";
        safe(onState, en("已停止（启动期间取消了写入授权）"), "", false);
        safe(onToast, en("启动期间已撤销写入授权，TFTP 服务已停止"), false);
        syncWarn();
        return { ok: false, reason: "write-revoked-in-flight" };
      } catch (stopErr) {
        running = true;
        runningSnap = Object.freeze({ root: actualRoot, port: actualPort, allowWrite: true });
        safe(onState, `${en("停止失败，写入仍开启")} · UDP ${actualPort}`, "err", true);
        safe(onToast, `${en("撤销写入后停止 TFTP 失败：")}${stopErr}`, true);
        syncWarn();
        return { ok: false, reason: "stop-failed", error: String(stopErr) };
      }
    }
    running = true;
    runningSnap = Object.freeze({ root: actualRoot, port: actualPort, allowWrite: snap.allowWrite });
    // Isolate local preference persistence and notification errors from the running server state.
    safe(onPersist, { root: actualRoot, port: actualPort, write: snap.allowWrite });
    const modeTag = snap.allowWrite ? en("允许写入") : en("只读");
    safe(onState, `${en("已启动")} · ${modeTag} · UDP ${actualPort} · ${actualRoot}`, "ok", true);
    safe(onLog, `UDP ${actualPort} (${modeTag}) · ${actualRoot}`);
    safe(onNotify, { level: "success", title: "TFTP", message: `UDP ${actualPort} (${modeTag}) · ${actualRoot}`, duration: 3200, dedupeKey: "fl-tftp" });
    syncWarn();
    return { ok: true, snap: runningSnap };
  }

  async function doStopInternal() {
    if (!running) {
      runningSnap = null;
      confirmedWriteKey = "";
      safe(onState, en("未启动"), "", false);
      syncWarn();
      return { ok: true };
    }
    try {
      await invoke("tftp_server_stop");
      running = false;
      runningSnap = null;
      confirmedWriteKey = "";
      safe(onState, en("未启动"), "", false);
      syncWarn();
      return { ok: true };
    } catch (e) {
      safe(onState, `${en("停止失败: ")}${e}`, "err", true);
      safe(onToast, String(e), true);
      syncWarn();
      return { ok: false, reason: "stop-failed", error: String(e) };
    }
  }

  return {
    start: () => {
      if (pendingStart) {
        return Promise.resolve({ ok: false, reason: "already-running", snap: runningSnap });
      }
      pendingStart = true;
      return enqueue(async () => {
        try {
          return await doStartInternal();
        } finally {
          pendingStart = false;
        }
      });
    },
    stop: () => enqueue(() => doStopInternal()),
    restart: () => enqueue(async () => {
      if (running) {
        const stopped = await doStopInternal();
        if (!stopped.ok) return stopped;
      }
      return doStartInternal();
    }),
    onWriteCheckboxChanged: () => {
      const cur = readSnapshot();
      if (!cur.allowWrite) confirmedWriteKey = "";
      syncWarn();
      if (running) {
        return enqueue(async () => {
          const stopped = await doStopInternal();
          if (!stopped.ok) return stopped;
          return doStartInternal();
        });
      }
      return Promise.resolve({ ok: true, deferred: true });
    },
    invalidateConfirmation,
    isRunning: () => running,
    runningSnapshot: () => runningSnap,
  };
}
