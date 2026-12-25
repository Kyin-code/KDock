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

export const FTP_ONLY_MODES = Object.freeze(["ftp", "ftps", "ftps_implicit"]);

export function isFtpOnlyMode(mode) {
  return FTP_ONLY_MODES.includes(String(mode || "").toLowerCase());
}

/**
 * Normalizes a local filesystem path for FileZilla left-pane navigation
 * (supports Windows drive roots like `C:\`, subdirectories, and POSIX roots `/`).
 */
export function normalizeLocalPath(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^[A-Za-z]:[\\/]*$/.test(s)) return `${s[0].toUpperCase()}:\\`;
  if (/^[A-Za-z]:/.test(s)) {
    return `${s[0].toUpperCase()}:${s.slice(2).replace(/[\\/]+/g, "\\").replace(/\\+$/, "") || "\\"}`;
  }
  const clean = s.replace(/\\+/g, "/").replace(/\/+/g, "/");
  return clean === "/" ? "/" : clean.replace(/\/+$/, "");
}

export function parentLocalPath(raw) {
  const norm = normalizeLocalPath(raw);
  if (!norm) return "";
  if (/^[A-Za-z]:\\$/.test(norm)) return norm;
  if (/^[A-Za-z]:\\/.test(norm)) {
    const idx = norm.lastIndexOf("\\");
    return idx <= 2 ? `${norm.slice(0, 2)}\\` : norm.slice(0, idx);
  }
  if (norm === "/") return "/";
  const idx = norm.lastIndexOf("/");
  return idx <= 0 ? "/" : norm.slice(0, idx);
}

export function isSafeLocalFileName(name) {
  if (typeof name !== "string") return false;
  // Reject leading/trailing whitespace or trailing dot so OS/trim normalization
  // can never silently rewrite the filename and bypass overwrite checks.
  if (!name || name !== name.trim()) return false;
  if (name === "." || name === ".." || name.endsWith(".")) return false;
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name)) return false;
  return true;
}

export function normalizeLocalPathKey(path) {
  const norm = normalizeLocalPath(path);
  if (!norm) return "";
  return /^[A-Za-z]:/.test(norm) ? norm.toLowerCase() : norm;
}

export function joinLocalPath(dir, name) {
  if (!isSafeLocalFileName(name)) {
    throw new Error("非法文件名：禁止包含首尾空白、路径分隔符、相对路径段或非法字符");
  }
  const norm = normalizeLocalPath(dir);
  if (!norm) return name;
  if (/^[A-Za-z]:/.test(norm)) {
    return norm.endsWith("\\") ? `${norm}${name}` : `${norm}\\${name}`;
  }
  return norm.endsWith("/") ? `${norm}${name}` : `${norm}/${name}`;
}

export function shouldRefreshLocalAfterDownload({
  localState = "idle",
  localDir = "",
  inFlightCount = 0,
  targetLocalPath = "",
} = {}) {
  if (localState !== "ready" || inFlightCount > 0 || !localDir || !targetLocalPath) return false;
  return normalizeLocalPathKey(parentLocalPath(targetLocalPath)) === normalizeLocalPathKey(localDir);
}

export function shouldAutoLoadLocalOnShow({ localState = "idle", hasEntries = false } = {}) {
  return localState === "idle" && !hasEntries;
}

export function findDownloadPathConflict({
  targetPath = "",
  localEntries = [],
  localDir = "",
  queueJobs = [],
  excludeTransferId = "",
} = {}) {
  const targetKey = normalizeLocalPathKey(targetPath);
  if (!targetKey) return null;
  for (const job of queueJobs || []) {
    if (!job || job.direction !== "download") continue;
    if (excludeTransferId && job.transferId === excludeTransferId) continue;
    if (job.status !== "queued" && job.status !== "running") continue;
    if (normalizeLocalPathKey(job.localPath) === targetKey) {
      return { kind: "queued", job, pathKey: targetKey };
    }
  }
  for (const entry of localEntries || []) {
    if (!entry || entry.is_dir) continue;
    let entryPath = entry.path || "";
    if (!entryPath && localDir && isSafeLocalFileName(entry.name)) {
      entryPath = joinLocalPath(localDir, entry.name);
    }
    if (entryPath && normalizeLocalPathKey(entryPath) === targetKey) {
      return { kind: "existing", entry, pathKey: targetKey };
    }
  }
  return null;
}

/**
 * Pure FIFO streaming transfer queue for FTP/FTPS (`netfs_put_file` / `netfs_get` / `netfs_cancel`).
 * Guarantees one active transfer per session, matches `netfs://progress` strictly by non-empty
 * `sessionId` + `transferId`, distinguishes requested/accepted/rejected cancel outcomes so a
 * rejected cancel never marks a completed transfer cancelled or retires a healthy session, and
 * invalidates remaining queued jobs of a retired session before any next job can run on it.
 */
export function createFtpTransferQueue({
  runUpload,
  runDownload,
  cancelRemote = async () => false,
  onChange = () => {},
  onJobDone = () => {},
  onCancelledSession = () => {},
  makeId = null,
} = {}) {
  let seq = 0;
  const jobs = [];
  let draining = false;
  const emit = () => {
    try { onChange(list()); } catch (_) {}
  };
  const nextId = () => (typeof makeId === "function" ? makeId() : `ftp-${Date.now().toString(36)}-${++seq}`);

  function list() {
    return jobs.map(({ _cancelPromise, ...pub }) => ({ ...pub }));
  }

  function retireSessionJobs(sessionId) {
    const sid = Number(sessionId) || 0;
    if (!sid) return false;
    let changed = false;
    for (const j of jobs) {
      if (j.sessionId !== sid) continue;
      if (j.status === "queued") {
        j.cancelState = "accepted";
        j.cancelRequested = true;
        j.status = "cancelled";
        j.finishedAt = Date.now();
        changed = true;
      }
    }
    return changed;
  }

  async function awaitPendingCancel(job) {
    if (job._cancelPromise) {
      try { await job._cancelPromise; } catch (_) {}
    }
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (true) {
        const job = jobs.find((j) => j.status === "queued");
        if (!job) break;
        job.status = "running";
        job.startedAt = Date.now();
        emit();
        try {
          const res = job.direction === "upload"
            ? await runUpload(job)
            : await runDownload(job);
          if (job.cancelState === "requested") {
            await awaitPendingCancel(job);
          }
          // Only mark cancelled & retire session if backend actually accepted cancellation.
          // If cancelRemote returned false or threw and the transfer succeeded, settle as done!
          if (job.cancelState === "accepted") {
            job.status = "cancelled";
            job.finishedAt = Date.now();
            retireSessionJobs(job.sessionId);
            emit();
            onCancelledSession(job.sessionId, job);
            continue;
          }
          if (res && Number.isFinite(Number(res.bytes))) {
            job.doneBytes = Number(res.bytes);
            if (!job.totalBytes) job.totalBytes = job.doneBytes;
          }
          if (res && res.crc32 != null) job.crc32 = res.crc32;
          job.status = "done";
          job.finishedAt = Date.now();
          emit();
          onJobDone(job, res);
        } catch (err) {
          if (job.cancelState === "requested") {
            await awaitPendingCancel(job);
          }
          const msg = String(err?.message || err || "");
          job.finishedAt = Date.now();
          if (job.cancelState === "accepted" || /取消|cancel/i.test(msg)) {
            job.cancelState = "accepted";
            job.cancelRequested = true;
            job.status = "cancelled";
            job.error = msg;
            retireSessionJobs(job.sessionId);
            emit();
            onCancelledSession(job.sessionId, job);
          } else {
            job.status = "error";
            job.error = msg;
            emit();
          }
        }
      }
    } finally {
      draining = false;
    }
  }

  function enqueue({
    direction,
    sessionId,
    localPath,
    remotePath,
    name = "",
    totalBytes = 0,
    overwriteConfirmed = false,
  } = {}) {
    const dir = direction === "upload" ? "upload" : "download";
    const loc = String(localPath || "");
    if (dir === "download" && loc) {
      const targetKey = normalizeLocalPathKey(loc);
      const conflict = jobs.find(
        (j) => j.direction === "download"
          && (j.status === "queued" || j.status === "running")
          && normalizeLocalPathKey(j.localPath) === targetKey,
      );
      if (conflict) {
        throw new Error(`目标路径已有排队或传输中的下载任务：${conflict.name || loc}`);
      }
    }
    const job = {
      transferId: nextId(),
      direction: dir,
      sessionId: Number(sessionId) || 0,
      localPath: loc,
      remotePath: String(remotePath || ""),
      name: String(name || remotePath || localPath).replace(/^.*[\\/]/, ""),
      totalBytes: Math.max(0, Number(totalBytes) || 0),
      doneBytes: 0,
      status: "queued",
      cancelState: "none",
      cancelRequested: false,
      overwriteConfirmed: Boolean(overwriteConfirmed),
      error: "",
      crc32: null,
      startedAt: 0,
      finishedAt: 0,
      _cancelPromise: null,
    };
    jobs.push(job);
    emit();
    void drain();
    const { _cancelPromise, ...pub } = job;
    return pub;
  }

  function onProgress(payload) {
    if (!payload || typeof payload !== "object") return false;
    const tid = String(payload.transferId ?? "").trim();
    const sid = Number(payload.id);
    if (!tid || !Number.isSafeInteger(sid) || sid <= 0) return false;
    const job = jobs.find((j) => j.transferId === tid && j.sessionId === sid && j.status === "running");
    if (!job) return false;
    const bytes = Number(payload.bytes);
    if (Number.isFinite(bytes) && bytes >= 0) {
      job.doneBytes = bytes;
      if (job.totalBytes > 0 && bytes > job.totalBytes) job.totalBytes = bytes;
    }
    emit();
    return true;
  }

  async function cancel(transferId) {
    const job = jobs.find((j) => j.transferId === transferId);
    if (!job) return false;
    if (job.status === "queued") {
      job.cancelState = "accepted";
      job.cancelRequested = true;
      job.status = "cancelled";
      job.finishedAt = Date.now();
      emit();
      return true;
    }
    if (job.status === "running") {
      if (job.cancelState === "requested" || job.cancelState === "accepted") return false;
      job.cancelState = "requested";
      job.cancelRequested = true;
      emit();
      const p = (async () => {
        try {
          const accepted = Boolean(await cancelRemote(job.sessionId, job.transferId));
          if (job.status === "running") {
            job.cancelState = accepted ? "accepted" : "rejected";
            job.cancelRequested = accepted;
            emit();
          } else if (accepted) {
            job.cancelState = "accepted";
          } else {
            job.cancelState = "rejected";
            job.cancelRequested = false;
          }
          return accepted;
        } catch (_) {
          job.cancelState = "rejected";
          job.cancelRequested = false;
          emit();
          return false;
        } finally {
          if (job._cancelPromise === p) job._cancelPromise = null;
        }
      })();
      job._cancelPromise = p;
      return await p;
    }
    return false;
  }

  function cancelSession(sessionId) {
    const sid = Number(sessionId) || 0;
    if (!sid) return;
    let changed = retireSessionJobs(sid);
    for (const job of jobs) {
      if (job.sessionId !== sid || job.status !== "running") continue;
      if (job.cancelState === "none" || job.cancelState === "rejected") {
        void cancel(job.transferId);
        changed = true;
      }
    }
    if (changed) emit();
  }

  function clearFinished() {
    let changed = false;
    for (let i = jobs.length - 1; i >= 0; i--) {
      if (jobs[i].status !== "queued" && jobs[i].status !== "running") {
        jobs.splice(i, 1);
        changed = true;
      }
    }
    if (changed) emit();
  }

  return {
    enqueue,
    onProgress,
    cancel,
    cancelSession,
    clearFinished,
    list,
    activeCount: () => jobs.filter((j) => j.status === "running" || j.status === "queued").length,
    finishedCount: () => jobs.filter((j) => j.status !== "running" && j.status !== "queued").length,
  };
}
