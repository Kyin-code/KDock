import { remindUpdateLater, skipUpdate, updateIdentity } from "./app-update.js";
import { shouldYieldDialogEscape } from "./dialog-focus.js";

const APP_UPDATE_READY_KEY = "kdock_update_ready";

function digest(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : "";
}

function sameRelease(a, b) {
  return !!a && !!b && updateIdentity(a) === updateIdentity(b)
    && a.installerUrl === b.installerUrl && digest(a.sha256) === digest(b.sha256);
}

export function createAppUpdateUi({
  invoke,
  listen,
  toast,
  translate,
  syncNativeView,
  storage = localStorage,
}) {
  let pendingAppUpdate = null;
  let pendingAppUpdateDownload = null;
  let pendingAppUpdateSilent = false;
  let appUpdateBusy = false;
  let appUpdatePhase = "idle";
  let appUpdatePercent = -1;
  let appUpdateReceived = 0;
  let appUpdateTotal = 0;
  let appUpdateDownloadId = 0;
  let appUpdateSpeedBps = 0;
  let speedAnchorAt = 0;
  let speedAnchorBytes = 0;
  let appUpdateError = "";
  let launchFailed = false;
  let launching = false;
  let stateRequest = 0;
  let checkingState = 0;
  let finishedDownloadId = 0;
  let renderedRelease = null;
  let verifiedDigest = "";
  let appUpdateSuppressed = false;

  const en = (text) => translate(text);

  function hide() {
    const box = document.getElementById("app-update-dlg");
    if (box) box.hidden = true;
    syncNativeView?.();
  }

  function versionText(info = pendingAppUpdate) {
    if (!info) return "";
    const build = String(info.latestBuild || "").slice(0, 7);
    return `v${info.latestVersion || ""}${build ? ` (${build})` : ""}`;
  }

  function expectedDigest(info = pendingAppUpdate) {
    return info?.available && info.installerUrl ? digest(info.sha256) : "";
  }

  function isReady() {
    return !!pendingAppUpdateDownload && !!verifiedDigest && verifiedDigest === expectedDigest();
  }

  function matchesDownload(got) {
    const expected = expectedDigest();
    return !!expected && got?.verified === true && digest(got.sha256) === expected
      && typeof got.path === "string" && !!got.path.trim();
  }

  function verificationError() {
    return document.documentElement?.dataset?.lang === "en"
      ? "A valid, matching SHA-256 is required. Check for updates again."
      : "需要有效且匹配的 SHA-256 才能更新，请重新检查更新。";
  }

  function selectRelease(info) {
    if (sameRelease(pendingAppUpdate, info)) {
      pendingAppUpdate = info;
      return;
    }
    stateRequest++;
    pendingAppUpdate = info;
    pendingAppUpdateDownload = null;
    pendingAppUpdateSilent = false;
    verifiedDigest = "";
    launchFailed = false;
    appUpdatePhase = "idle";
    appUpdatePercent = -1;
    appUpdateReceived = 0;
    appUpdateTotal = 0;
    appUpdateSpeedBps = 0;
    speedAnchorAt = 0;
    speedAnchorBytes = 0;
    appUpdateError = "";
    if (!appUpdateBusy) restoreReady(info);
  }

  function clearPersistedReady() {
    try {
      storage.removeItem(APP_UPDATE_READY_KEY);
    } catch (_) {}
  }

  function restoreReady(info) {
    if (!info?.available || pendingAppUpdateDownload) return;
    try {
      const saved = JSON.parse(storage.getItem(APP_UPDATE_READY_KEY) || "null");
      if (!saved || saved.identity !== updateIdentity(info) || saved.url !== info.installerUrl) return;
      if (!matchesDownload(saved)) {
        clearPersistedReady();
        return;
      }
      applyReadyDownload(saved, false);
    } catch (_) {}
  }

  function persistReady() {
    if (!isReady()) return;
    try {
      storage.setItem(APP_UPDATE_READY_KEY, JSON.stringify({
        identity: updateIdentity(pendingAppUpdate),
        url: pendingAppUpdate.installerUrl,
        path: pendingAppUpdateDownload,
        silentUpdate: pendingAppUpdateSilent,
        verified: true,
        sha256: verifiedDigest,
        bytes: appUpdateReceived,
      }));
    } catch (_) {}
  }

  function resetState() {
    stateRequest++;
    pendingAppUpdate = null;
    pendingAppUpdateDownload = null;
    pendingAppUpdateSilent = false;
    // An invalidated transfer still owns the busy flag until its finally block.
    appUpdatePhase = "idle";
    appUpdatePercent = -1;
    appUpdateReceived = 0;
    appUpdateTotal = 0;
    appUpdateDownloadId = 0;
    appUpdateSpeedBps = 0;
    speedAnchorAt = 0;
    speedAnchorBytes = 0;
    appUpdateError = "";
    verifiedDigest = "";
    appUpdateSuppressed = false;
    paintIndicator();
  }

  function paintIndicator() {
    const button = document.getElementById("tb-update");
    if (!button) return;
    const available = pendingAppUpdate?.available === true;
    const visible = available && (!appUpdateSuppressed || appUpdateBusy || isReady());
    button.hidden = !visible;
    if (!visible) return;

    const state = appUpdateBusy
      ? "downloading"
      : isReady()
        ? "ready"
        : !expectedDigest() || appUpdatePhase === "error"
          ? "error"
          : "available";
    const percent = Math.max(0, Math.min(100, Number(appUpdatePercent) || 0));
    button.dataset.state = state;
    button.style.setProperty("--update-pct", `${percent}%`);
    let label = `${en("发现新版本")} ${versionText()}`;
    if (state === "downloading") {
      label = appUpdatePercent >= 0 && appUpdateTotal > 0
        ? `${en("后台下载更新")} ${Math.round(percent)}%`
        : en("后台下载更新");
    } else if (state === "ready") {
      label = `${versionText()} ${en("已下载，点击安装")}`;
    } else if (state === "error") {
      label = !expectedDigest() ? verificationError()
        : (launchFailed ? en("无法启动安装程序：") : en("下载失败：")) + appUpdateError;
    }
    if (state === "downloading" && appUpdatePhase === "verify") label = en("正在校验安装包…");
    button.title = label;
    button.setAttribute("aria-label", label);
  }

  function formatSpeed(bps) {
    if (!(bps >= 1024)) return "";
    return bps >= 1048576
      ? `${(bps / 1048576).toFixed(1)} MB/s`
      : `${Math.round(bps / 1024)} KB/s`;
  }

  function paintDialog() {
    const el = id => document.getElementById("app-update-" + id);
    const box = el("dlg");
    if (!box || !pendingAppUpdate) return;
    const info = pendingAppUpdate;
    const blocked = !expectedDigest();
    const ready = isReady();
    const failed = blocked || appUpdatePhase === "error";
    const verifying = appUpdatePhase === "verify" || appUpdatePhase === "done";
    const busy = appUpdateBusy && !ready && !failed;
    const state = failed ? "error" : ready ? "ready" : busy ? (verifying ? "verify" : "downloading") : "idle";
    box.dataset.state = state;
    const titles = {
      idle: en("发现新版本"),
      downloading: en("正在下载更新"),
      verify: en("正在校验安装包…"),
      ready: en("更新已就绪"),
      error: launchFailed ? en("无法启动安装程序") : en("下载失败"),
    };
    // Keep the live heading and release notes stable during progress events.
    const write = (id, value) => {
      const node = el(id);
      if (node.textContent !== value) node.textContent = value;
    };
    write("title", titles[state]);
    if (renderedRelease !== info) {
      renderedRelease = info;
      const sameVersion = info.currentVersion === info.latestVersion;
      for (const key of ["current", "latest"]) {
        const build = String(info[key + "Build"] || "").slice(0, 7);
        const version = "v" + info[key + "Version"];
        write(key, version + (sameVersion && build ? " (" + build + ")" : ""));
        el(key).title = build ? version + " (" + build + ")" : version;
      }
      const notes = String(info.notes || "").trim();
      el("notes").hidden = !notes;
      write("text", notes);
      const date = new Date(info.publishedAt || "");
      write("date", Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : "");
      el("text").scrollTop = 0;
    }

    const known = appUpdatePercent >= 0 && appUpdateTotal > 0;
    const percent = Math.round(appUpdatePercent);
    const mb = bytes => (bytes / 1048576).toFixed(1);
    const progressBar = el("progress");
    progressBar.hidden = !busy;
    progressBar.classList.toggle("indeterminate", !known || verifying);
    if (busy && known && !verifying) progressBar.setAttribute("aria-valuenow", String(percent));
    else progressBar.removeAttribute("aria-valuenow");
    el("progress-bar").style.width = known && !verifying ? percent + "%" : "32%";
    write("percent", busy && known && !verifying ? percent + "%" : "");
    let detail = "";
    let hint = en("下载完成后，点击右上角的更新按钮安装。");
    if (blocked) {
      detail = verificationError();
      hint = "";
    } else if (failed) {
      detail = appUpdateError;
      hint = en("重试时会重新检查最新版本。");
    } else if (ready) {
      detail = en("SHA-256 校验通过");
      if (appUpdateReceived) detail += " · " + mb(appUpdateReceived) + " MB";
      hint = pendingAppUpdateSilent
        ? en("静默更新将沿用当前安装目录，并自动重启 KDock。")
        : en("启动安装程序后，请按提示完成更新。");
    } else if (busy) {
      if (!verifying) {
        const size = known ? mb(appUpdateReceived) + " / " + mb(appUpdateTotal) + " MB"
          : appUpdateReceived ? mb(appUpdateReceived) + " MB" : en("正在连接下载服务器…");
        detail = [size, formatSpeed(appUpdateSpeedBps)].filter(Boolean).join(" · ");
      }
      hint = en("关闭窗口后仍会继续，可在右上角查看进度。");
    }
    el("status").hidden = !detail;
    el("status").classList.toggle("verified", ready);
    write("detail", detail);
    write("hint", hint);
    el("manual").hidden = !ready || !pendingAppUpdateSilent;
    el("skip").hidden = el("later").hidden = busy || ready;
    // Finishing a background transfer must not move Enter onto Install.
    if (!busy && document.activeElement === el("background")) el("close").focus({ preventScroll: true });
    el("background").hidden = !busy;
    const download = el("download");
    download.hidden = busy;
    download.disabled = blocked || busy || launching;
    el("manual").disabled = !ready || launching;
    write("download", ready
      ? pendingAppUpdateSilent ? en("立即静默更新") : en("启动安装程序")
      : failed && !blocked ? en("重试下载") : en("后台下载"));
  }

  function finishDownloadId() {
    finishedDownloadId = Math.max(finishedDownloadId, appUpdateDownloadId);
    appUpdateDownloadId = 0;
  }

  function progress(phase, pct, received, total, downloadId = 0) {
    const nextPhase = String(phase || "downloading");
    const mappedPhase = nextPhase === "download" ? "downloading" : nextPhase;
    const id = Number(downloadId) || 0;
    if (id && (id <= finishedDownloadId || (appUpdateDownloadId && id !== appUpdateDownloadId))) return;
    if (id > 0) appUpdateDownloadId = id;

    let nextPct = Number.isFinite(Number(pct)) && Number(pct) >= 0
      ? Math.max(0, Math.min(100, Number(pct)))
      : -1;
    let nextReceived = Math.max(0, Number(received) || 0);
    if (mappedPhase === "downloading" && appUpdatePhase === "downloading") {
      if (nextPct >= 0 && appUpdatePercent >= 0) nextPct = Math.max(appUpdatePercent, nextPct);
      nextReceived = Math.max(appUpdateReceived, nextReceived);
    }

    appUpdatePhase = mappedPhase;
    appUpdatePercent = nextPct;
    appUpdateReceived = nextReceived;
    appUpdateTotal = Math.max(0, Number(total) || 0);
    if (appUpdatePhase === "downloading") {
      const now = Date.now();
      if (!speedAnchorAt || nextReceived < speedAnchorBytes) {
        speedAnchorAt = now;
        speedAnchorBytes = nextReceived;
        appUpdateSpeedBps = 0;
      } else if (now - speedAnchorAt >= 500 && nextReceived > speedAnchorBytes) {
        const instant = ((nextReceived - speedAnchorBytes) * 1000) / (now - speedAnchorAt);
        appUpdateSpeedBps = appUpdateSpeedBps > 0
          ? appUpdateSpeedBps * 0.65 + instant * 0.35
          : instant;
        speedAnchorAt = now;
        speedAnchorBytes = nextReceived;
      }
    } else {
      appUpdateSpeedBps = 0;
      speedAnchorAt = 0;
      speedAnchorBytes = 0;
    }
    paintIndicator();
    paintDialog();
  }

  function applyReadyDownload(got, persist = true) {
    if (!matchesDownload(got)) return false;
    pendingAppUpdateDownload = got.path;
    pendingAppUpdateSilent = got.silentUpdate === true;
    verifiedDigest = digest(got.sha256);
    appUpdatePhase = "ready";
    appUpdatePercent = 100;
    appUpdateReceived = Number(got.bytes || appUpdateReceived);
    appUpdateTotal = appUpdateReceived;
    appUpdateError = "";
    if (persist) persistReady();
    return true;
  }

  function isStaleReleaseError(err) {
    const text = String(err || "");
    return /\bstatus\s+code\s+(?:404|410)\b|\bHTTP\s+(?:404|410)\b|\b404\b/i.test(text);
  }

  async function refreshManifestForRetry(currentInfo) {
    try {
      const fresh = await invoke("app_update_check");
      if (typeof fresh?.available !== "boolean") return { status: "error", message: verificationError() };
      if (!fresh.available) return { status: "uptodate", info: fresh };
      if (!sameRelease(fresh, currentInfo)) {
        return { status: "updated", info: fresh };
      }
      return { status: "unchanged", info: fresh };
    } catch (error) {
      return { status: "error", message: String(error) };
    }
  }

  async function runDownload(info, { silentStart = false } = {}) {
    if (!expectedDigest(info) || !sameRelease(info, pendingAppUpdate) || appUpdateBusy || launching) return;
    let request = ++stateRequest;
    launchFailed = false;
    let target = info;
    appUpdateBusy = true;
    if (!silentStart) {
      appUpdatePhase = "downloading";
      appUpdatePercent = 0;
      appUpdateReceived = 0;
      appUpdateTotal = 0;
      appUpdateDownloadId = 0;
      appUpdateSpeedBps = 0;
      speedAnchorAt = 0;
      speedAnchorBytes = 0;
      appUpdateError = "";
      paintDialog();
      paintIndicator();
      hide();
      toast(en("更新正在后台下载"));
    } else {
      paintDialog();
      paintIndicator();
    }
    const download = () => {
      const sha256 = expectedDigest(target);
      if (!sha256 || !sameRelease(target, pendingAppUpdate)) throw verificationError();
      return invoke("app_update_download", { url: target.installerUrl, sha256 });
    };
    try {
      let got;
      try {
        got = await download();
      } catch (firstErr) {
        // 滚动 test-latest 发布新版后会删除旧安装包（404）：自动刷新一次清单并切换至最新安装包续下。
        if (request !== stateRequest || !isStaleReleaseError(firstErr)) throw firstErr;
        const refreshed = await refreshManifestForRetry(target);
        if (request !== stateRequest) return;
        if (refreshed.status === "uptodate") {
          clearPersistedReady();
          resetState();
          hide();
          toast(en("已是最新版本"));
          return;
        }
        if (refreshed.status === "error") throw refreshed.message;
        if (refreshed.status !== "updated") throw firstErr;
        target = refreshed.info;
        selectRelease(target);
        request = stateRequest;
        if (!expectedDigest()) throw verificationError();
        appUpdatePhase = "downloading";
        appUpdatePercent = 0;
        finishDownloadId();
        paintDialog();
        paintIndicator();
        toast(en("检测到新版更新包，已切换至最新地址继续下载"));
        got = await download();
      }
      if (request !== stateRequest) return;
      if (!applyReadyDownload(got)) throw verificationError();
      const box = document.getElementById("app-update-dlg");
      const readyText = pendingAppUpdateSilent
        ? en("安装包下载完成，点击“立即静默更新”将沿用上次安装目录并自动重启 KDock")
        : en("安装包下载完成，请点击“启动安装程序”");
      paintDialog();
      toast(`${readyText}${box?.hidden ? en("，可从右上角更新按钮继续") : ""}`);
    } catch (e) {
      if (request !== stateRequest) return;
      appUpdatePhase = "error";
      appUpdatePercent = -1;
      appUpdateError = String(e);
      paintDialog();
      toast(String(e));
    } finally {
      finishDownloadId();
      appUpdateBusy = false;
      paintDialog();
      paintIndicator();
    }
  }

  async function syncBackendState(info = pendingAppUpdate) {
    const expected = expectedDigest(info);
    if (!expected || appUpdateBusy || launching) return;
    // Rolling releases can share a URL. A → B → A also needs a request counter.
    const request = ++stateRequest;
    const identity = updateIdentity(info);
    const url = info.installerUrl;
    checkingState = request;
    let st;
    try {
      st = await invoke("app_update_state");
    } catch (_) {
      return;
    } finally {
      if (checkingState === request) checkingState = 0;
    }
    if (request !== stateRequest || launching || appUpdateBusy || isReady() || !pendingAppUpdate?.available
      || identity !== updateIdentity(pendingAppUpdate) || url !== pendingAppUpdate.installerUrl
      || st?.url !== url || expectedDigest() !== expected || digest(st.sha256) !== expected) return;
    const id = Number(st.downloadId) || 0;
    if (id && id < finishedDownloadId) return;
    if (st.active) {
      if (id && id <= finishedDownloadId) return;
      progress(st.phase || "download", st.pct, st.received, st.total, id);
      void runDownload(pendingAppUpdate, { silentStart: true });
    } else if (st.downloaded) {
      finishedDownloadId = Math.max(finishedDownloadId, id);
      if (!applyReadyDownload(st.downloaded)) return;
      paintDialog();
      paintIndicator();
    }
  }

  function open(info = pendingAppUpdate) {
    // A pending native reply belongs to the displayed release and installer path.
    if (launching) return;
    const box = document.getElementById("app-update-dlg");
    const text = document.getElementById("app-update-text");
    if (!box || !text) return;
    document.querySelectorAll(".tb-menu-pop").forEach((p) => p.remove());
    document.querySelectorAll(".tb-menu-btn.active").forEach((b) => b.classList.remove("active"));
    if (!info?.available) return;
    selectRelease(info);
    appUpdateSuppressed = false;
    paintDialog();
    paintIndicator();
    box.hidden = false;
    syncNativeView?.();
  }

  function showForCheck(info, { manual = false, reason = "" } = {}) {
    if (launching) return;
    if (!info?.available) {
      resetState();
      hide();
      return;
    }
    selectRelease(info);
    paintDialog();
    appUpdateSuppressed = reason === "skipped" && !manual;
    paintIndicator();
    void syncBackendState(info);
  }

  async function launch(silent) {
    if (!isReady() || appUpdateBusy || launching) return;
    stateRequest++;
    launching = true;
    try {
      paintDialog();
      await invoke("app_update_launch", {
        path: pendingAppUpdateDownload,
        silent,
      });
      hide();
      toast(silent ? en("正在静默更新，KDock 将自动重启…") : en("正在启动安装程序…"));
    } catch (e) {
      const message = String(e);
      pendingAppUpdateDownload = null;
      pendingAppUpdateSilent = false;
      verifiedDigest = "";
      clearPersistedReady();
      appUpdatePhase = "error";
      launchFailed = true;
      appUpdateError = message;
      paintDialog();
      paintIndicator();
      toast(en("无法启动安装程序：") + message);
    } finally {
      launching = false;
      paintDialog();
    }
  }

  function bind() {
    const box = document.getElementById("app-update-dlg");
    if (!box) return;
    const on = (id, fn) => {
      const button = document.getElementById(id);
      if (button) button.onclick = fn;
    };
    listen("app-update://progress", (event) => {
      if (!pendingAppUpdate || launching) return;
      const p = event.payload || {};
      if (p.url && p.url !== pendingAppUpdate.installerUrl) return;
      // Only runDownload owns busy and releases it in finally. An external
      // progress event may prompt a status read, never replace a pending read.
      if (appUpdateBusy) {
        progress(p.phase, p.pct, p.received, p.total, p.downloadId);
        return;
      }
      if (pendingAppUpdateDownload || (checkingState && checkingState === stateRequest)) return;
      if (Number(p.downloadId) > finishedDownloadId && (p.phase === "download" || p.phase === "verify")) {
        void syncBackendState();
      }
    });
    on("app-update-close", hide);
    on("app-update-background", hide);
    on("app-update-skip", () => {
      if (appUpdateBusy || launching) return;
      if (pendingAppUpdate) skipUpdate(pendingAppUpdate);
      clearPersistedReady();
      resetState();
      hide();
    });
    on("app-update-later", () => {
      if (appUpdateBusy) return;
      if (pendingAppUpdate) remindUpdateLater(pendingAppUpdate);
      hide();
    });
    on("app-update-download", async () => {
      let info = pendingAppUpdate;
      if (!expectedDigest(info) || appUpdateBusy || launching) return;
      if (pendingAppUpdateDownload) {
        await launch(pendingAppUpdateSilent);
        return;
      }
      // 失败后点「重试下载」时，先尝试拉取最新滚动清单，避免继续请求已被覆盖的旧包。
      if (appUpdatePhase === "error") {
        const request = ++stateRequest;
        const refreshed = await refreshManifestForRetry(info);
        if (request !== stateRequest || appUpdateBusy || launching || isReady()) return;
        if (refreshed.status === "uptodate") {
          clearPersistedReady();
          resetState();
          hide();
          toast(en("已是最新版本"));
          return;
        }
        if (refreshed.status === "error") {
          appUpdateError = refreshed.message;
          launchFailed = false;
          paintDialog();
          paintIndicator();
          toast(appUpdateError);
          return;
        }
        if (refreshed.status === "updated") {
          info = refreshed.info;
          selectRelease(info);
          paintDialog();
          paintIndicator();
          if (isReady() || !expectedDigest()) return;
        }
      }
      await runDownload(info);
    });
    on("app-update-manual", async () => {
      await launch(false);
    });
    box.onclick = (event) => {
      if (event.target === box) hide();
    };
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || box.hidden || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector(".kdmodal") || shouldYieldDialogEscape(box)) return;
      event.preventDefault();
      event.stopPropagation();
      hide();
    }, true);
    const updateButton = document.getElementById("tb-update");
    if (updateButton) {
      updateButton.onclick = (event) => {
        event.stopPropagation();
        open(pendingAppUpdate);
      };
    }
    paintIndicator();
  }

  return { bind, hide, open, showForCheck };
}
