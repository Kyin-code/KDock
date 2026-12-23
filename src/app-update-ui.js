import { remindUpdateLater, skipUpdate, updateIdentity } from "./app-update.js";
import { shouldYieldDialogEscape } from "./dialog-focus.js";

const APP_UPDATE_READY_KEY = "kdock_update_ready";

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
  let appUpdateVerified = false;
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

  function selectRelease(info) {
    const same = pendingAppUpdate && updateIdentity(pendingAppUpdate) === updateIdentity(info)
      && pendingAppUpdate.installerUrl === info.installerUrl;
    if (!same) stateRequest++;
    pendingAppUpdate = info;
    return same;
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
      if (!saved || saved.identity !== updateIdentity(info) || !saved.path) return;
      if (saved.url != null && saved.url !== info.installerUrl) return;
      pendingAppUpdateDownload = String(saved.path);
      pendingAppUpdateSilent = Boolean(saved.silentUpdate);
      appUpdateVerified = Boolean(saved.verified);
      appUpdatePhase = "ready";
      appUpdatePercent = 100;
      appUpdateReceived = Number(saved.bytes || 0);
      appUpdateTotal = appUpdateReceived;
    } catch (_) {}
  }

  function persistReady() {
    if (!pendingAppUpdate?.available || !pendingAppUpdateDownload) return;
    try {
      storage.setItem(APP_UPDATE_READY_KEY, JSON.stringify({
        identity: updateIdentity(pendingAppUpdate),
        url: pendingAppUpdate.installerUrl,
        path: pendingAppUpdateDownload,
        silentUpdate: pendingAppUpdateSilent,
        verified: appUpdateVerified,
        bytes: appUpdateReceived,
      }));
    } catch (_) {}
  }

  function resetState() {
    stateRequest++;
    pendingAppUpdate = null;
    pendingAppUpdateDownload = null;
    pendingAppUpdateSilent = false;
    appUpdateBusy = false;
    appUpdatePhase = "idle";
    appUpdatePercent = -1;
    appUpdateReceived = 0;
    appUpdateTotal = 0;
    appUpdateDownloadId = 0;
    appUpdateSpeedBps = 0;
    speedAnchorAt = 0;
    speedAnchorBytes = 0;
    appUpdateError = "";
    appUpdateVerified = false;
    appUpdateSuppressed = false;
    paintIndicator();
  }

  function paintIndicator() {
    const button = document.getElementById("tb-update");
    if (!button) return;
    const available = pendingAppUpdate?.available === true;
    const visible = available && (!appUpdateSuppressed || appUpdateBusy || !!pendingAppUpdateDownload);
    button.hidden = !visible;
    if (!visible) return;

    const state = appUpdateBusy
      ? "downloading"
      : pendingAppUpdateDownload
        ? "ready"
        : appUpdatePhase === "error"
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
      label = (launchFailed ? en("无法启动安装程序：") : en("下载失败：")) + appUpdateError;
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
    const ready = !!pendingAppUpdateDownload;
    const failed = appUpdatePhase === "error";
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
    if (failed) {
      detail = appUpdateError;
      hint = en("重试时会重新检查最新版本。");
    } else if (ready) {
      detail = appUpdateVerified ? en("SHA-256 校验通过") : en("更新清单未提供 SHA-256，无法校验");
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
    el("status").classList.toggle("verified", ready && appUpdateVerified);
    write("detail", detail);
    write("hint", hint);
    el("manual").hidden = !ready || !pendingAppUpdateSilent;
    el("skip").hidden = el("later").hidden = busy || ready;
    // Finishing a background transfer must not move Enter onto Install.
    if (!busy && document.activeElement === el("background")) el("close").focus({ preventScroll: true });
    el("background").hidden = !busy;
    const download = el("download");
    download.hidden = busy;
    download.disabled = busy || launching;
    el("manual").disabled = launching;
    write("download", ready
      ? pendingAppUpdateSilent ? en("立即静默更新") : en("启动安装程序")
      : failed ? en("重试下载") : en("后台下载"));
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

  function applyReadyDownload(got) {
    pendingAppUpdateDownload = got.path;
    pendingAppUpdateSilent = Boolean(got.silentUpdate);
    appUpdateVerified = Boolean(got.verified);
    appUpdatePhase = "ready";
    appUpdatePercent = 100;
    appUpdateReceived = Number(got.bytes || appUpdateReceived);
    appUpdateTotal = appUpdateReceived;
    appUpdateError = "";
    persistReady();
  }

  function isStaleReleaseError(err) {
    const text = String(err || "");
    return /\bstatus\s+code\s+(?:404|410)\b|\bHTTP\s+(?:404|410)\b|\b404\b/i.test(text);
  }

  async function refreshManifestForRetry(currentInfo) {
    try {
      const fresh = await invoke("app_update_check");
      if (!fresh || typeof fresh !== "object") return { status: "unchanged", info: currentInfo };
      if (!fresh.available) return { status: "uptodate", info: fresh };
      if (fresh.installerUrl && fresh.installerUrl !== currentInfo?.installerUrl) {
        return { status: "updated", info: fresh };
      }
      return { status: "unchanged", info: fresh };
    } catch (_) {
      return { status: "unchanged", info: currentInfo };
    }
  }

  async function runDownload(info, { silentStart = false } = {}) {
    if (!info || appUpdateBusy || launching) return;
    stateRequest++;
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
    try {
      let got;
      try {
        got = await invoke("app_update_download", {
          url: target.installerUrl,
          sha256: String(target.sha256 || ""),
        });
      } catch (firstErr) {
        // 滚动 test-latest 发布新版后会删除旧安装包（404）：自动刷新一次清单并切换至最新安装包续下。
        if (!isStaleReleaseError(firstErr)) throw firstErr;
        const refreshed = await refreshManifestForRetry(target);
        if (refreshed.status === "uptodate") {
          clearPersistedReady();
          resetState();
          hide();
          toast(en("已是最新版本"));
          return;
        }
        if (refreshed.status !== "updated") throw firstErr;
        target = refreshed.info;
        selectRelease(target);
        pendingAppUpdateDownload = null;
        pendingAppUpdateSilent = false;
        appUpdatePhase = "downloading";
        appUpdatePercent = 0;
        appUpdateReceived = 0;
        appUpdateTotal = 0;
        finishDownloadId();
        appUpdateSpeedBps = 0;
        speedAnchorAt = 0;
        speedAnchorBytes = 0;
        appUpdateError = "";
        paintDialog();
        paintIndicator();
        toast(en("检测到新版更新包，已切换至最新地址继续下载"));
        got = await invoke("app_update_download", {
          url: target.installerUrl,
          sha256: String(target.sha256 || ""),
        });
      }
      applyReadyDownload(got);
      const box = document.getElementById("app-update-dlg");
      const readyText = pendingAppUpdateSilent
        ? en("安装包下载完成，点击“立即静默更新”将沿用上次安装目录并自动重启 KDock")
        : en("安装包下载完成，请点击“启动安装程序”");
      paintDialog();
      toast(`${readyText}${box?.hidden ? en("，可从右上角更新按钮继续") : ""}`);
    } catch (e) {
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
    if (!info?.available || !info.installerUrl || appUpdateBusy || launching) return;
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
    if (request !== stateRequest || launching || appUpdateBusy || !pendingAppUpdate?.available
      || identity !== updateIdentity(pendingAppUpdate) || url !== pendingAppUpdate.installerUrl
      || st?.url !== url) return;
    const id = Number(st.downloadId) || 0;
    if (id && id < finishedDownloadId) return;
    if (st.active) {
      if (id && id <= finishedDownloadId) return;
      progress(st.phase || "download", st.pct, st.received, st.total, id);
      void runDownload(pendingAppUpdate, { silentStart: true });
    } else if (st.downloaded && !pendingAppUpdateDownload) {
      finishedDownloadId = Math.max(finishedDownloadId, id);
      applyReadyDownload(st.downloaded);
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
    if (appUpdateBusy) {
      if (!pendingAppUpdate) return;
      appUpdateSuppressed = false;
      paintDialog();
      paintIndicator();
      box.hidden = false;
      syncNativeView?.();
      return;
    }
    if (!info?.available) return;
    if (!selectRelease(info)) {
      pendingAppUpdateDownload = null;
      pendingAppUpdateSilent = false;
      appUpdateBusy = false;
      appUpdatePhase = "idle";
      appUpdatePercent = -1;
      appUpdateReceived = 0;
      appUpdateTotal = 0;
      appUpdateSpeedBps = 0;
      speedAnchorAt = 0;
      speedAnchorBytes = 0;
      appUpdateError = "";
      appUpdateVerified = false;
      restoreReady(info);
    }
    appUpdateSuppressed = false;
    paintDialog();
    paintIndicator();
    box.hidden = false;
    syncNativeView?.();
  }

  function showForCheck(info, { manual = false, reason = "" } = {}) {
    if (launching) return;
    if (!info?.available) {
      if (!appUpdateBusy && !pendingAppUpdateDownload) resetState();
      return;
    }
    if (appUpdateBusy) {
      paintIndicator();
      return;
    }
    if (!selectRelease(info)) {
      pendingAppUpdateDownload = null;
      pendingAppUpdateSilent = false;
      appUpdateBusy = false;
      appUpdatePhase = "idle";
      appUpdatePercent = -1;
      appUpdateReceived = 0;
      appUpdateTotal = 0;
      appUpdateSpeedBps = 0;
      speedAnchorAt = 0;
      speedAnchorBytes = 0;
      appUpdateError = "";
      appUpdateVerified = false;
      restoreReady(info);
    }
    appUpdateSuppressed = reason === "skipped" && !manual;
    paintIndicator();
    void syncBackendState(info);
  }

  async function launch(silent) {
    if (!pendingAppUpdateDownload || appUpdateBusy || launching) return;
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
      appUpdateVerified = false;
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
      if (!info || appUpdateBusy) return;
      if (pendingAppUpdateDownload) {
        await launch(pendingAppUpdateSilent);
        return;
      }
      // 失败后点「重试下载」时，先尝试拉取最新滚动清单，避免继续请求已被覆盖的旧包。
      if (appUpdatePhase === "error") {
        const refreshed = await refreshManifestForRetry(info);
        if (refreshed.status === "uptodate") {
          clearPersistedReady();
          resetState();
          hide();
          toast(en("已是最新版本"));
          return;
        }
        if (refreshed.status === "updated") {
          info = refreshed.info;
          selectRelease(info);
          paintDialog();
          paintIndicator();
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
