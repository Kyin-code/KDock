/**
 * Pure state & snapshot guards for the Files service page & built-in TFTP server (#354):
 * - TFTP server: freezes `(root, port, allowWrite)` per start attempt, requires explicit
 *   confirmation on write-enabled starts (including after preference restore or root/port change),
 *   serializes all start/stop/restart operations, preserves true state & retryability on errors,
 *   and immediately rolls back a write-enabled start if the user unchecks Allow writes in flight.
 * - Remote file operations: isolates `flList` / `flPull` / `flDelete` / `flSend` across mode switches
 *   and connection generation changes (`connGen` + `listSeq`).
 */

const VALID_FILES_NET_MODES = new Set(["ftp", "ftps", "ftps_implicit", "tftp"]);
const FILES_NET_PREF_IDS = ["fl-mode", "fl-net-host", "fl-net-port", "fl-net-user"];
const FILES_TFTP_PREF_IDS = ["fl-tftp-root", "fl-tftp-port", "fl-tftp-write"];

export function shouldReplayFilesColdAction(before, after) {
  return Boolean(
    before
    && after
    && before.tab === "files"
    && after.tab === "files"
    && before.visitGen === after.visitGen
    && before.editGen === after.editGen
    && before.mode === after.mode
    && before.target === after.target
    && before.tftpTarget === after.tftpTarget
  );
}

export function shouldReplayFilesColdChange(before, after) {
  return Boolean(
    before
    && after
    && before.tab === "files"
    && after.tab === "files"
    && before.visitGen === after.visitGen
    && before.ctrlGen === after.ctrlGen
  );
}

export function shouldRunFilesOnShow(visitGen, currentVisitGen, currentTab) {
  return visitGen === currentVisitGen && currentTab === "files";
}

/**
 * Atomically restores saved network (`kdock_fl_net`) and built-in TFTP (`kdock_tftp`)
 * preference groups so HTML default values (such as `#fl-net-host="192.168.1.100"` or
 * `#fl-tftp-port="69"`) never block restoring persisted settings, while avoiding mixing
 * old preferences into any group the user already edited during cold load.
 */
export function applyFilesPrefs({
  netPrefs = null,
  tftpPrefs = null,
  els = {},
  userEditedIds = null,
  switchPaneMode = null,
} = {}) {
  const edited = userEditedIds instanceof Set ? userEditedIds : new Set(userEditedIds || []);
  const netGroupEdited = FILES_NET_PREF_IDS.some((id) => edited.has(id));
  const tftpGroupEdited = FILES_TFTP_PREF_IDS.some((id) => edited.has(id));

  if (netPrefs && typeof netPrefs === "object" && VALID_FILES_NET_MODES.has(netPrefs.proto) && !netGroupEdited) {
    if (els.mode) els.mode.value = netPrefs.proto;
    if (typeof switchPaneMode === "function") switchPaneMode("fl", netPrefs.proto);
    if (els.netHost && typeof netPrefs.host === "string" && netPrefs.host.trim()) {
      els.netHost.value = netPrefs.host.trim();
    }
    if (els.netPort && netPrefs.port != null) {
      els.netPort.value = String(netPrefs.port).trim();
    }
    if (els.netUser && typeof netPrefs.user === "string") {
      els.netUser.value = netPrefs.user.trim();
    }
  } else if (els.mode && edited.has("fl-mode") && typeof switchPaneMode === "function") {
    switchPaneMode("fl", els.mode.value);
  }

  if (tftpPrefs && typeof tftpPrefs === "object" && !tftpGroupEdited) {
    if (els.tftpRoot && typeof tftpPrefs.root === "string" && tftpPrefs.root.trim()) {
      els.tftpRoot.value = tftpPrefs.root.trim();
    }
    if (els.tftpPort && tftpPrefs.port != null && String(tftpPrefs.port).trim() !== "") {
      els.tftpPort.value = String(tftpPrefs.port).trim();
    }
    if (els.tftpWrite && typeof tftpPrefs.write === "boolean") {
      els.tftpWrite.checked = tftpPrefs.write;
    }
  }
}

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
  let inFlightOp = false;
  let stopEventSeenInFlight = false;
  let lastStopFailed = false;
  let pendingStopEvents = 0;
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
    inFlightOp = true;
    try {
      r = await invoke("tftp_server_start", {
        root: snap.root,
        port: snap.port,
        allowWrite: snap.allowWrite,
      });
    } catch (e) {
      inFlightOp = false;
      running = false;
      lastStopFailed = false;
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
      stopEventSeenInFlight = false;
      try {
        await invoke("tftp_server_stop");
        inFlightOp = false;
        running = false;
        lastStopFailed = false;
        if (!stopEventSeenInFlight) pendingStopEvents += 1;
        runningSnap = null;
        confirmedWriteKey = "";
        safe(onState, en("已停止（启动期间取消了写入授权）"), "", false);
        safe(onToast, en("启动期间已撤销写入授权，TFTP 服务已停止"), false);
        syncWarn();
        return { ok: false, reason: "write-revoked-in-flight" };
      } catch (stopErr) {
        inFlightOp = false;
        running = true;
        lastStopFailed = true;
        runningSnap = Object.freeze({ root: actualRoot, port: actualPort, allowWrite: true });
        safe(onState, `${en("停止失败，写入仍开启")} · UDP ${actualPort}`, "err", true);
        safe(onToast, `${en("撤销写入后停止 TFTP 失败：")}${stopErr}`, true);
        syncWarn();
        return { ok: false, reason: "stop-failed", error: String(stopErr) };
      }
    }
    inFlightOp = false;
    running = true;
    lastStopFailed = false;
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
      lastStopFailed = false;
      runningSnap = null;
      confirmedWriteKey = "";
      safe(onState, en("未启动"), "", false);
      syncWarn();
      return { ok: true };
    }
    inFlightOp = true;
    stopEventSeenInFlight = false;
    try {
      await invoke("tftp_server_stop");
      inFlightOp = false;
      running = false;
      lastStopFailed = false;
      if (!stopEventSeenInFlight) pendingStopEvents += 1;
      runningSnap = null;
      confirmedWriteKey = "";
      safe(onState, en("未启动"), "", false);
      syncWarn();
      return { ok: true };
    } catch (e) {
      inFlightOp = false;
      lastStopFailed = true;
      safe(onState, `${en("停止失败: ")}${e}`, "err", true);
      safe(onToast, String(e), true);
      syncWarn();
      return { ok: false, reason: "stop-failed", error: String(e) };
    }
  }

  function onExternalState(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const extRunning = Boolean(p.running);
    const extPort = Number(p.port) || runningSnap?.port || Number(readSnapshot().port) || 69;
    const extRoot = String(p.root || runningSnap?.root || readSnapshot().root || "");
    const extAllowWrite = typeof p.allowWrite === "boolean"
      ? p.allowWrite
      : (typeof p.write === "boolean" ? p.write : Boolean(runningSnap?.allowWrite));

    if (inFlightOp) {
      if (!extRunning) stopEventSeenInFlight = true;
      syncWarn();
      return { ignored: true, reason: "in-flight" };
    }
    if (extRunning) {
      if (running) {
        if (!runningSnap) {
          runningSnap = Object.freeze({ root: extRoot, port: extPort, allowWrite: extAllowWrite });
        } else if (typeof p.allowWrite === "boolean" || typeof p.write === "boolean") {
          runningSnap = Object.freeze({
            root: extRoot || runningSnap.root,
            port: extPort || runningSnap.port,
            allowWrite: Boolean(runningSnap.allowWrite || extAllowWrite),
          });
        }
        if (!lastStopFailed) {
          const modeTag = runningSnap.allowWrite ? en("允许写入") : en("只读");
          safe(onState, `${en("已启动")} · ${modeTag} · UDP ${runningSnap.port} · ${runningSnap.root}`, "ok", true);
        }
        syncWarn();
        return { applied: true, running: true };
      }
      running = true;
      lastStopFailed = false;
      runningSnap = Object.freeze({ root: extRoot, port: extPort, allowWrite: extAllowWrite });
      const modeTag = runningSnap.allowWrite ? en("允许写入") : en("只读");
      safe(onState, `${en("已启动")} · ${modeTag} · UDP ${runningSnap.port} · ${runningSnap.root}`, "ok", true);
      syncWarn();
      return { applied: true, running: true };
    }

    if (running) {
      if (pendingStopEvents > 0) {
        pendingStopEvents -= 1;
        syncWarn();
        return { ignored: true, reason: "stale-stop-event" };
      }
      const matchesPort = p.port == null || Number(p.port) === runningSnap?.port;
      const matchesRoot = !p.root || String(p.root) === runningSnap?.root;
      if (lastStopFailed || !matchesPort || !matchesRoot) {
        syncWarn();
        return { ignored: true, reason: "stale-stop-mismatch" };
      }
    } else if (pendingStopEvents > 0) {
      pendingStopEvents -= 1;
    }
    running = false;
    lastStopFailed = false;
    runningSnap = null;
    confirmedWriteKey = "";
    safe(onState, en("未启动"), "", false);
    syncWarn();
    return { applied: true, running: false };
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
    onExternalState,
    invalidateConfirmation,
    isRunning: () => running,
    runningSnapshot: () => runningSnap,
  };
}
