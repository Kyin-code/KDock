/**
 * Screen share / remote stream page (DXGI desktop capture + VNC / RTSP / RTMP / H.264),
 * lazy-loaded on first visit to the Capture page or when Agent invokes `capture_save`.
 */

if (typeof document !== "undefined" && document.head && !document.head.querySelector('link[data-kdock-style="capture-page"]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.setAttribute("data-kdock-style", "capture-page");
  link.href = new URL("./styles/capture-page.css", import.meta.url).href;
  document.head.appendChild(link);
}

const CAP_SRC_LABEL = { desktop: "本机桌面", vnc: "VNC", rtsp: "RTSP", rtmp: "RTMP", h264: "H.264" };
const CAP_SRC_BACKEND = { desktop: "desktop", vnc: "rs", rtsp: "rs", rtmp: "rs", h264: "rs" };
const CAP_HISTORY_MODES = new Set(["vnc", "rtsp", "rtmp", "h264", "ffmpeg"]);
const CAP_DEFAULT_PORT = { vnc: 5900, rtsp: 554, rtmp: 1935 };

export function sanitizeHistoryAlias(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  // Reject any alias containing URL/credential syntax or disallowed punctuation as a whole
  // so no partial password/token fragments can ever be persisted.
  if (/[^\p{L}\p{N} _\-.()（）]/u.test(text)) return "";
  return [...text].slice(0, 64).join("").trim();
}

function normalizeBareHost(raw) {
  const host = String(raw ?? "").trim();
  if (!host || /[\s/@?#\\]/.test(host)) return "";
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!bare) return "";
  // IPv6 literal (contains colons, only hex/colon/dot)
  if (bare.includes(":")) {
    if (!/^[0-9a-fA-F:.]+$/.test(bare)) return "";
    return bare.toLowerCase();
  }
  // IPv4 literal
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)) {
    const parts = bare.split(".").map(Number);
    if (parts.every((n) => n >= 0 && n <= 255)) return parts.join(".");
    return "";
  }
  // DNS hostname matching src-tauri/src/remote_screen/history.rs
  if (bare.length > 253) return "";
  const labels = bare.split(".");
  for (const part of labels) {
    if (!part || part.length > 63 || part.startsWith("-") || part.endsWith("-")) return "";
    if (!/^[A-Za-z0-9-]+$/.test(part)) return "";
  }
  return bare.toLowerCase();
}

/**
 * Extract a sanitized, credential-free `{ host, port, mode, alias }` target matching
 * `src-tauri/src/remote_screen/history.rs` (`#[serde(deny_unknown_fields)]`).
 * Never persists URL paths, queries, passwords, or local file paths.
 */
export function extractRemoteHistoryTarget(src, fields = {}) {
  const mode = String(src ?? "").trim().toLowerCase();
  if (!CAP_HISTORY_MODES.has(mode)) return null;
  const alias = sanitizeHistoryAlias(fields.alias || "");
  if (mode === "vnc") {
    const host = normalizeBareHost(fields.host);
    const portNum = Number(String(fields.port ?? "").trim());
    if (!host || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return { host, port: portNum, mode: "vnc", alias };
  }
  const rawUrl = String(fields.url ?? "").trim();
  if (!rawUrl || !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return null;
  }
  const proto = parsed.protocol.replace(/:$/, "").toLowerCase();
  // Only persist schemes that round-trip losslessly in the 4-field history target;
  // skip TLS/non-lossless schemes (rtsps, rtmps, https, wss, etc.) to forbid silent plaintext downgrade.
  const expectedProto = mode === "rtsp" ? "rtsp" : mode === "rtmp" ? "rtmp" : "tcp";
  if (proto !== expectedProto) {
    return null;
  }
  const host = normalizeBareHost(parsed.hostname);
  const rawPort = parsed.port ? Number(parsed.port) : (CAP_DEFAULT_PORT[mode] || 0);
  if (!host || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) return null;
  return { host, port: rawPort, mode, alias };
}

export function formatHistoryEndpoint(target) {
  if (!target?.host || !target?.port) return "";
  const host = target.host.includes(":") && !target.host.startsWith("[")
    ? `[${target.host}]`
    : target.host;
  return `${host}:${target.port}`;
}

export function buildUrlFromHistoryTarget(target) {
  const ep = formatHistoryEndpoint(target);
  if (!ep) return "";
  if (target.mode === "rtsp") return `rtsp://${ep}/`;
  if (target.mode === "rtmp") return `rtmp://${ep}/`;
  if (target.mode === "h264" || target.mode === "ffmpeg") return `tcp://${ep}`;
  return ep;
}

export function vncEndpoint(host, port, allowControl = false) {
  const name = String(host ?? "").trim();
  const raw = String(port ?? "").trim();
  if (!name || /[\s/@?#]/.test(name) || !/^\d{1,5}$/.test(raw) || +raw < 1 || +raw > 65535) {
    throw new Error(globalThis.document?.documentElement?.dataset?.lang === "en"
      ? "Enter a VNC host and a port from 1 to 65535" : "请填写 VNC 主机和 1 至 65535 的端口");
  }
  return { host: name, port: Number(raw), viewOnly: allowControl !== true };
}

export function createCapturePage({
  $,
  invoke,
  listen,
  toast,
  notify,
  en,
  escapeHtml,
  dlgOpen,
  dlgSave,
}) {
  let capImg = null;
  let capLatest = null;
  let capApplying = false;
  let capFrames = 0;
  let capFpsT0 = 0;
  let capFps = 0;
  let capRunning = false;
  let capSession = 0;
  let capBackend = "desktop";
  let capWH = { w: 0, h: 0 };
  let capFs = false;
  let capStopping = false;
  let saving = false;
  let temporary = null;
  let opening = null;
  let activeSource = "";
  let capBtnMask = 0;
  let lastPointer = null;
  let selectedMonitor = "";
  let capStarting = false, controlGranted = false, monitorCount = 0, refreshId = 0;
  const tr = (zh, eng) => document.documentElement.dataset.lang === "en" ? eng : zh;
  let listenersReady = false;
  let listenerPromise = null;
  let historyUiMounted = false;
  let historyEntries = [];
  let historyRevision = 0;
  let renderHistoryList = () => {};
  let syncCaptureLabels = () => {};

  function capSrcName() { return activeSource || $("cap-src").value; }

  function busy() { return capStarting || capStopping || saving || !!temporary; }

  function capSetSrc(src) {
    if (busy() || capRunning) {
      if (activeSource) $("cap-src").value = activeSource;
      return;
    }
    controlGranted = false;
    $("cap-ctl").checked = false;
    capBackend = CAP_SRC_BACKEND[src] || "desktop";
    capSyncButtons();
    document.querySelectorAll("[data-caps]").forEach((el) => {
      el.hidden = !String(el.dataset.caps || "").split(/\s+/).includes(src);
    });
    if ($("cap-src-label")) $("cap-src-label").textContent = en(CAP_SRC_LABEL[src] || src);
    if ($("cap-ctl-wrap")) $("cap-ctl-wrap").hidden = src !== "vnc";
    const view = $("cap-view");
    if (view) view.classList.toggle("remote", capBackend === "rs" && src === "vnc");
  }

  function capRsArgs() {
    const src = capSrcName();
    const [sw, sh] = String($("cap-size").value || "1280x720").split("x").map(Number);
    const scale = Number($("cap-scale").value) || 1;
    const base = {
      kind: src === "vnc" ? "vnc" : src,
      fps: Number($("cap-fps").value) || 8,
      quality: Number($("cap-q").value) || 70,
      scale,
    };
    if (src === "vnc") {
      return {
        ...base,
        ...vncEndpoint($("cap-vnc-host").value, $("cap-vnc-port").value, $("cap-ctl").checked),
        password: $("cap-vnc-pass").value,
      };
    }
    const url = src === "rtsp" ? $("cap-rtsp-url").value.trim()
      : src === "rtmp" ? $("cap-rtmp-url").value.trim()
      : $("cap-h264-url").value.trim();
    return {
      ...base,
      url,
      sizeW: sw || 1280,
      sizeH: sh || 720,
      transport: src === "rtsp" ? $("cap-rtsp-tr").value : "auto",
    };
  }

  function capState(t, cls) {
    const mode = capSrcName() === "vnc" && capRunning
      ? (controlGranted ? tr("允许控制", "Control enabled") : tr("仅查看", "View only")) : "";
    $("cap-state").textContent = [capSrcName() === "desktop" ? en("本机桌面") : CAP_SRC_LABEL[capSrcName()], mode, t].filter(Boolean).join(" · ");
    $("cap-state").className = "dot" + (cls ? " " + cls : "");
  }

  function capApplyLatest() {
    if (!capImg || !capLatest) { capApplying = false; return; }
    const f = capLatest;
    capLatest = null;
    capWH = { w: Number(f.w) || 0, h: Number(f.h) || 0 };
    capImg.src = "data:image/jpeg;base64," + f.data;
    capFrames += 1;
    const now = Date.now();
    if (now - capFpsT0 >= 500) {
      capFps = capFrames * 1000 / (now - capFpsT0);
      capFrames = 0;
      capFpsT0 = now;
    }
    const fpsTxt = capFps >= 0.1 ? `${capFps.toFixed(1)} fps` : "统计中…";
    if (capRunning) capState(`${f.w}x${f.h} · ${fpsTxt} · ${Math.round(f.bytes / 1024)} KB/帧`, "ok");
    requestAnimationFrame(() => { capApplying = false; if (capLatest) { capApplying = true; capApplyLatest(); } });
  }

  function capPushFrame(f) {
    capLatest = f;
    if (!capApplying && capImg) { capApplying = true; capApplyLatest(); }
  }

  async function capSaveShot() {
    const img = $("cap-view") && $("cap-view").querySelector("img");
    if (!img || !img.src.startsWith("data:")) { toast(en("还没有画面可存")); return; }
    const picked = await dlgSave({
      title: en("把当前画面另存为"),
      defaultPath: "kdock-screen.png",
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (!picked) return;
    const cv = document.createElement("canvas");
    cv.width = img.naturalWidth || capWH.w || 1;
    cv.height = img.naturalHeight || capWH.h || 1;
    cv.getContext("2d").drawImage(img, 0, 0);
    try {
      const path = await invoke("scope_save_png", { path: picked, dataUrl: cv.toDataURL("image/png") });
      toast(en("已保存：") + path, false);
      void notify({ level: "success", title: en("屏幕共享"), message: path, duration: 3200, dedupeKey: "cap-save" });
    } catch (e) { toast(String(e)); }
  }

  // Keep window commands in order even if the user leaves during F11.
  let fullscreenTransition = Promise.resolve();
  function capSetFullscreen(on) {
    if (on && document.documentElement.dataset.tab !== "capture") return;
    capFs = !!on;
    if (capFs) document.documentElement.dataset.fs = "1";
    else delete document.documentElement.dataset.fs;
    const hint = $("cap-fs-hint");
    if (hint) hint.hidden = !on;
    if ($("cap-fs")) $("cap-fs").textContent = on ? en("⛶ 退出全屏") : en("⛶ 全屏");
    fullscreenTransition = fullscreenTransition
      .then(() => invoke("win_ctl", { action: on ? "fullscreen" : "unfullscreen" }))
      .catch(() => { /* Web preview has no native window controls. */ });
    return fullscreenTransition;
  }

  function capRemoteXY(ev) {
    const img = $("cap-view") && $("cap-view").querySelector("img");
    if (!img || !capWH.w || !capWH.h) return null;
    const box = img.getBoundingClientRect();
    const iw = capWH.w, ih = capWH.h;
    const k = Math.min(box.width / iw, box.height / ih);
    const cw = iw * k, ch = ih * k;
    const ox = box.left + (box.width - cw) / 2, oy = box.top + (box.height - ch) / 2;
    const x = Math.max(0, Math.min(iw - 1, Math.round((ev.clientX - ox) / k)));
    const y = Math.max(0, Math.min(ih - 1, Math.round((ev.clientY - oy) / k)));
    return { x, y };
  }

  function capKeysym(e) {
    const k = e.key;
    const sp = {
      Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b, " ": 0x20,
      Delete: 0xffff, Insert: 0xff63, Home: 0xff50, End: 0xff57,
      PageUp: 0xff55, PageDown: 0xff56, ArrowLeft: 0xff51, ArrowUp: 0xff52,
      ArrowRight: 0xff53, ArrowDown: 0xff54, Shift: 0xffe1, Control: 0xffe3,
      Alt: 0xffe9, Meta: 0xffeb, CapsLock: 0xffe5, NumLock: 0xff7f, ScrollLock: 0xff14,
      ContextMenu: 0xff67, PrintScreen: 0xff61, Pause: 0xff13,
    };
    if (sp[k] != null) return sp[k];
    if (/^F\d{1,2}$/.test(k)) return 0xffbe + (Number(k.slice(1)) - 1);
    if (k.length === 1) {
      const cp = k.codePointAt(0);
      return cp <= 0xff ? cp : 0x01000000 | cp;
    }
    return 0;
  }

  function capCtlOn() { return !capStopping && controlGranted && capRunning && capSession > 0 && $("cap-ctl").checked; }

  function capSendPointer(ev, mask) {
    if (!capRunning || capSrcName() !== "vnc" || !capCtlOn()) return;
    const p = capRemoteXY(ev);
    if (!p) return;
    lastPointer = { id: capSession, x: p.x, y: p.y };
    invoke("rs_pointer", { ...lastPointer, mask: mask ?? capBtnMask }).catch(() => {});
  }

  function releasePointer() {
    const pressed = capBtnMask;
    capBtnMask = 0;
    if (pressed && lastPointer && lastPointer.id === capSession) {
      invoke("rs_pointer", { ...lastPointer, mask: 0 }).catch(() => {});
    }
  }

  function capSyncButtons() {
    const fixed = busy() || capRunning;
    $("cap-start").disabled = fixed || (capBackend === "desktop" && !monitorCount);
    for (const id of ["cap-src", "cap-mon", "cap-reload", "cap-fps", "cap-q", "cap-vnc-host", "cap-vnc-port", "cap-vnc-pass"]) {
      if ($(id)) $(id).disabled = fixed;
    }
    $("cap-ctl").disabled = busy() || (capRunning && !controlGranted);
    if (!fixed) {
      controlGranted = false;
      capBtnMask = 0;
      $("cap-ctl").checked = false;
    }
    if ($("cap-shot")) $("cap-shot").disabled = !capRunning || busy();
    if ($("cap-stop")) $("cap-stop").disabled = capStopping || capStarting || saving || (!capRunning && !temporary);
    if ($("cap-hist-alias")) $("cap-hist-alias").disabled = fixed;
    if (historyUiMounted) renderHistoryList();
  }

  function clearSession() {
    lastPointer = null;
    capBtnMask = 0;
    capRunning = false;
    capSession = 0;
    capLatest = null;
    capWH = { w: 0, h: 0 };
    controlGranted = false;
    if (activeSource) $("cap-src").value = activeSource;
    activeSource = "";
    capSyncButtons();
  }

  async function capStopShared() {
    if (capStopping || capStarting || saving || (!capRunning && !temporary)) return;
    releasePointer();
    capStopping = true;
    controlGranted = false;
    $("cap-ctl").checked = false;
    capSyncButtons();
    try {
      if (temporary || capBackend === "desktop") await invoke("capture_stop");
      else await invoke("rs_stop", { id: capSession });
      temporary = null;
      clearSession();
      capState(en("已停止"));
      void notify({ level: "info", title: en("屏幕共享"), message: en("已停止"), duration: 2400, dedupeKey: "cap-state" });
    } catch (error) {
      capState(String(error), "err");
      toast(String(error), true);
    } finally {
      capStopping = false;
      capSyncButtons();
    }
  }

  // Desktop and remote sessions use independent counters. A fast failure may
  // arrive before the start reply, so retain terminal events until its ID is known.
  function handleCapture(backend, kind, p) {
    const id = Number(p?.session);
    if (!Number.isSafeInteger(id) || id < 1) return;
    if (opening?.backend === backend && (kind === "error" || kind === "stopped")) {
      if (kind === "error" || !opening.ended.has(id)) opening.ended.set(id, p.msg || en("已停止"));
      return;
    }
    if (temporary && backend === "desktop") {
      if (id !== temporary.id) return;
      if (kind === "frame") temporary.frame = p;
      if (kind === "stopped" || kind === "error") {
        temporary.ended = true;
        if (!saving) { temporary = null; capSyncButtons(); }
      }
      return;
    }
    if (!capRunning || capStopping || capBackend !== backend || id !== capSession) return;
    if (kind === "frame") capPushFrame(p);
    else if (kind === "info") {
      if (p.w) capWH = { w: Number(p.w) || 0, h: Number(p.h) || 0 };
      if (p.name) capState(`${p.name} · ${p.w}x${p.h}`, "ok");
    } else if (kind === "clipboard" && p.text) {
      void notify({ level: "info", title: "VNC", message: String(p.text).slice(0, 160), duration: 3000, dedupeKey: "vnc-clip" });
    } else if (kind === "error" || kind === "stopped") {
      clearSession();
      if (kind === "error") {
        capState(String(p.msg), "err");
        void notify({ level: "error", title: en("屏幕共享"), message: String(p.msg), dedupeKey: "cap-err" });
      } else capState(en("已停止"));
    }
  }

  const listenerUnlistens = new Map();
  const listenerSpecs = ["capture://frame", "capture://error", "capture://stopped",
    "rs://frame", "rs://info", "rs://clipboard", "rs://error", "rs://stopped"].map(name => {
    const [prefix, kind] = name.split("://");
    return [name, ev => handleCapture(prefix === "rs" ? "rs" : "desktop", kind, ev.payload)];
  });

  async function ensureListeners() {
    if (listenersReady) return true;
    if (!listenerPromise) {
      listenerPromise = (async () => {
        const added = [];
        try {
          for (const [evName, handler] of listenerSpecs) {
            if (listenerUnlistens.has(evName)) continue;
            const unlisten = await listen(evName, handler);
            listenerUnlistens.set(evName, unlisten);
            added.push(evName);
          }
          listenersReady = true;
          return true;
        } catch (err) {
          // 任一监听注册失败时原子回滚本次已绑定的事件（等待异步解绑并吸收拒绝），保证重试不出现重复绑定
          for (const evName of added) {
            const un = listenerUnlistens.get(evName);
            listenerUnlistens.delete(evName);
            try { if (typeof un === "function") await un(); } catch (_) {}
          }
          listenerPromise = null;
          throw err;
        }
      })();
    }
    return listenerPromise;
  }

  const view = $("cap-view");
  view.innerHTML = `<div class="placeholder">${tr("点击上方「开始」查看本机画面或连接远端", "Click Start above to view screen or connect remote")}</div>`;

  async function refreshHistory() {
    if (!historyUiMounted) return;
    try {
      const rev = ++historyRevision;
      const list = await invoke("rs_history_list");
      if (rev !== historyRevision) return;
      historyEntries = Array.isArray(list) ? list : [];
      renderHistoryList();
    } catch (_) {}
  }

  async function saveCurrentHistory(src, remoteArgs) {
    if (!historyUiMounted) return;
    const target = extractRemoteHistoryTarget(src, {
      host: remoteArgs?.host,
      port: remoteArgs?.port,
      url: remoteArgs?.url,
      alias: $("cap-hist-alias")?.value || "",
    });
    if (!target) return;
    try {
      const list = await invoke("rs_history_save", { target });
      if (Array.isArray(list)) {
        historyRevision++;
        historyEntries = list;
        renderHistoryList();
      }
    } catch (_) {}
  }

  function applyHistoryEntry(entry) {
    const t = entry?.target;
    if (!t || busy() || capRunning) return false;
    const mode = CAP_SRC_BACKEND[t.mode] ? t.mode : "h264";
    $("cap-src").value = mode;
    capSetSrc(mode);
    if (mode === "vnc") {
      if ($("cap-vnc-host")) $("cap-vnc-host").value = t.host;
      if ($("cap-vnc-port")) $("cap-vnc-port").value = String(t.port);
      if ($("cap-vnc-pass")) $("cap-vnc-pass").value = "";
    } else if (mode === "rtsp") {
      if ($("cap-rtsp-url")) $("cap-rtsp-url").value = buildUrlFromHistoryTarget(t);
    } else if (mode === "rtmp") {
      if ($("cap-rtmp-url")) $("cap-rtmp-url").value = buildUrlFromHistoryTarget(t);
    } else {
      if ($("cap-h264-url")) $("cap-h264-url").value = buildUrlFromHistoryTarget(t);
    }
    if ($("cap-hist-alias")) $("cap-hist-alias").value = t.alias || "";
    return true;
  }

  function mountCaptureWorkbench() {
    if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
    const work = document.querySelector('.workpane[data-work="capture"]');
    const capbar = work?.querySelector(".capbar");
    const param = document.querySelector('.parampane[data-param="capture"]');
    if (!work || !capbar || !param || work.dataset.capMounted === "1") return;
    work.dataset.capMounted = "1";
    historyUiMounted = true;

    // 1. Preserve hidden metadata spans for compatibility
    const srMeta = document.createElement("span");
    srMeta.className = "cap-sr-meta";
    if ($("cap-src-label")) srMeta.appendChild($("cap-src-label"));
    if ($("cap-badge")) srMeta.appendChild($("cap-badge"));

    // 2. Build clean inline source inputs moved from right sidebar
    const srcEl = $("cap-src");
    const mkInline = (caps, ...els) => {
      const g = document.createElement("div");
      g.className = "cap-inline-group";
      g.dataset.caps = caps;
      for (const el of els) if (el) g.appendChild(el);
      return g;
    };
    const grpDesktop = mkInline("desktop", $("cap-mon"), $("cap-reload"));
    const grpVnc = mkInline("vnc", $("cap-vnc-host"), $("cap-vnc-port"), $("cap-vnc-pass"));
    const grpRtsp = mkInline("rtsp", $("cap-rtsp-url"), $("cap-rtsp-tr"));
    const grpRtmp = mkInline("rtmp", $("cap-rtmp-url"));
    const grpH264 = mkInline("h264", $("cap-h264-url"), $("cap-h264-pick"));
    const startBtn = $("cap-start");
    const stopBtn = $("cap-stop");
    const stateEl = $("cap-state");
    if (startBtn) startBtn.classList.add("small");
    if (stopBtn) stopBtn.classList.add("small");

    // 3. History & Video Options toggles
    const histToggle = document.createElement("button");
    histToggle.type = "button";
    histToggle.id = "cap-hist-toggle";
    histToggle.className = "btn small";
    histToggle.setAttribute("aria-expanded", "false");
    const histToggleText = document.createElement("span");
    const histBadge = document.createElement("span");
    histBadge.id = "cap-hist-count";
    histBadge.className = "cap-hist-badge";
    histToggle.append(histToggleText, histBadge);

    const optsToggle = document.createElement("button");
    optsToggle.type = "button";
    optsToggle.id = "cap-opts-toggle";
    optsToggle.className = "btn small";
    optsToggle.dataset.helpTopic = "help-capture-view";
    optsToggle.setAttribute("aria-expanded", "false");
    const optsToggleText = document.createElement("span");
    optsToggleText.className = "help-label";
    optsToggle.appendChild(optsToggleText);

    const srcWrap = document.createElement("span");
    srcWrap.className = "cap-src-wrap";
    srcWrap.dataset.helpTopic = "help-capture-source";
    const srcLabel = document.createElement("span");
    srcLabel.className = "lb help-label";
    srcWrap.appendChild(srcLabel);
    if (srcEl) srcWrap.appendChild(srcEl);

    const ctlWrap = $("cap-ctl-wrap");
    const fsBtn = $("cap-fs");
    const shotBtn = $("cap-shot");
    const grow = document.createElement("span");
    grow.className = "grow";

    capbar.replaceChildren(
      srMeta,
      srcWrap,
      grpDesktop,
      grpVnc,
      grpRtsp,
      grpRtmp,
      grpH264,
      ...(startBtn ? [startBtn] : []),
      ...(stopBtn ? [stopBtn] : []),
      ...(stateEl ? [stateEl] : []),
      grow,
      ...(ctlWrap ? [ctlWrap] : []),
      histToggle,
      optsToggle,
      ...(shotBtn ? [shotBtn] : []),
      ...(fsBtn ? [fsBtn] : []),
    );

    // 4. Collapsible Video Options strip (hidden by default)
    const optsBar = document.createElement("div");
    optsBar.id = "cap-opts-bar";
    optsBar.className = "cap-subbar";
    optsBar.hidden = true;
    const optLabels = [];
    const addOpt = (zh, enText, control, caps = "") => {
      if (!control) return;
      const item = document.createElement("div");
      item.className = "cap-opt-item";
      if (caps) item.dataset.caps = caps;
      const lb = document.createElement("label");
      if (control.id) lb.htmlFor = control.id;
      optLabels.push({ el: lb, zh, enText });
      item.append(lb, control);
      optsBar.appendChild(item);
    };
    addOpt("帧率", "FPS", $("cap-fps"));
    addOpt("画质", "Quality", $("cap-q"));
    addOpt("缩放", "Scale", $("cap-scale"));
    addOpt("显示", "Fit", $("cap-mode"), "desktop rtmp h264");
    addOpt("解码尺寸", "Decode size", $("cap-size"), "rtsp rtmp h264");
    const optsTip = document.createElement("span");
    optsTip.className = "cap-subbar-tip";
    optsBar.appendChild(optsTip);

    // 5. Collapsible SSH-Style Saved Connection History Drawer
    const histPanel = document.createElement("section");
    histPanel.id = "cap-hist-bar";
    histPanel.className = "cap-hist-panel";
    histPanel.hidden = true;
    const histHead = document.createElement("div");
    histHead.className = "cap-hist-head";
    const histTitle = document.createElement("span");
    histTitle.className = "cap-hist-title";
    const aliasInput = document.createElement("input");
    aliasInput.id = "cap-hist-alias";
    aliasInput.type = "text";
    aliasInput.maxLength = 64;
    const histRefresh = document.createElement("button");
    histRefresh.type = "button";
    histRefresh.id = "cap-hist-refresh";
    histRefresh.className = "btn tiny";
    const histGrow = document.createElement("span");
    histGrow.className = "grow";
    histHead.append(histTitle, aliasInput, histGrow, histRefresh);

    const histList = document.createElement("div");
    histList.id = "cap-hist-list";
    histList.className = "cap-hist-list";
    histPanel.append(histHead, histList);

    work.insertBefore(optsBar, view);
    work.insertBefore(histPanel, view);

    // Clear legacy parampane so hidden duplicate [data-caps] wrappers don't linger
    param.replaceChildren();

    // History and video options share the space above the live preview.
    const panels = [[histToggle,histPanel],[optsToggle,optsBar]];
    function reveal(active) {
      for (const [button,section] of panels) {
        section.hidden = section !== active;
        button.setAttribute("aria-expanded", String(!section.hidden));
      }
      if (active === histPanel) void refreshHistory();
    }
    for (const [button,section] of panels) {
      button.setAttribute("aria-controls", section.id);
      section.setAttribute("aria-labelledby", button.id);
      button.onclick = () => reveal(section.hidden ? section : null);
      const escape = e => {
        if (e.key !== "Escape" || e.isComposing || section.hidden) return;
        e.preventDefault();
        e.stopPropagation();
        reveal(null);
        button.focus();
      };
      button.addEventListener("keydown",escape);
      section.addEventListener("keydown",escape);
    }
    histRefresh.onclick = () => void refreshHistory();

    renderHistoryList = () => {
      histBadge.textContent = historyEntries.length ? String(historyEntries.length) : "";
      histList.replaceChildren();
      if (!historyEntries.length) {
        const empty = document.createElement("div");
        empty.className = "cap-hist-empty";
        empty.textContent = tr("暂无历史连接（不保存密码）", "No saved targets. Passwords are never saved.");
        histList.appendChild(empty);
        return;
      }
      const locked = busy() || capRunning;
      for (const entry of historyEntries) {
        const t = entry?.target;
        if (!t) continue;
        const card = document.createElement("div");
        card.className = "cap-hist-card";
        card.dataset.capHistItem = `${t.mode}:${t.host}:${t.port}`;

        const proto = document.createElement("span");
        proto.className = "cap-hist-proto";
        proto.textContent = String(t.mode || "").toUpperCase();

        const info = document.createElement("div");
        info.className = "cap-hist-info";
        const name = document.createElement("span");
        name.className = "cap-hist-name";
        name.textContent = t.alias || formatHistoryEndpoint(t);
        const ep = document.createElement("span");
        ep.className = "cap-hist-ep";
        ep.textContent = formatHistoryEndpoint(t);
        info.append(name, ep);
        info.setAttribute("role","button");
        info.setAttribute("aria-label", tr("填入连接信息", "Fill target") + " · " + name.textContent);
        info.tabIndex = locked ? -1 : 0;
        info.setAttribute("aria-disabled",String(locked));
        info.onkeydown = event => {
          if (event.isComposing || locked || !["Enter"," "].includes(event.key)) return;
          event.preventDefault();
          card.click();
        };

        const acts = document.createElement("div");
        acts.className = "cap-hist-acts";

        const connBtn = document.createElement("button");
        connBtn.type = "button";
        connBtn.className = "btn tiny primary";
        connBtn.dataset.capHistConnect = "1";
        connBtn.textContent = tr("连接", "Connect");
        connBtn.disabled = locked;
        connBtn.onclick = (ev) => {
          ev.stopPropagation();
          if (applyHistoryEntry(entry)) void $("cap-start").onclick();
        };

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn tiny danger";
        delBtn.dataset.capHistRemove = "1";
        delBtn.textContent = "×";
        delBtn.title = tr("删除记录", "Remove target");
        delBtn.setAttribute("aria-label", delBtn.title + " · " + name.textContent);
        delBtn.onclick = async (ev) => {
          ev.stopPropagation();
          try {
            const next = await invoke("rs_history_remove", { target: t });
            if (Array.isArray(next)) {
              historyRevision++;
              historyEntries = next;
              renderHistoryList();
            }
          } catch (err) {
            toast(String(err));
          }
        };

        acts.append(connBtn, delBtn);
        card.append(proto, info, acts);
        card.onclick = () => {
          if (applyHistoryEntry(entry)) {
            toast(tr("已填入连接信息", "Connection target filled"));
          }
        };
        histList.appendChild(card);
      }
    };

    syncCaptureLabels = () => {
      srcLabel.textContent = tr("来源", "Source");
      histToggleText.textContent = tr("历史", "History");
      optsToggleText.textContent = tr("画面参数", "Options");
      histTitle.textContent = tr("历史连接", "Saved Targets");
      aliasInput.placeholder = tr("备注名（可选）", "Alias (optional)");
      histRefresh.textContent = tr("刷新", "Refresh");
      optsTip.textContent = tr("F11 全屏 · Esc 退出", "F11 fullscreen · Esc exit");
      for (const item of optLabels) item.el.textContent = tr(item.zh, item.enText);
      const ph = view.querySelector(".placeholder");
      if (ph && !capRunning) {
        ph.textContent = tr("点击上方「开始」查看本机画面或连接远端", "Click Start above to view screen or connect remote");
      }
      renderHistoryList();
    };

    syncCaptureLabels();
    if (typeof MutationObserver !== "undefined") {
      const langObserver = new MutationObserver(() => syncCaptureLabels());
      langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-lang"] });
    }
  }

  mountCaptureWorkbench();

  const refresh = async () => {
    if (busy() || capRunning) return;
    const request = ++refreshId;
    try {
      const result = await invoke("capture_list");
      if (request !== refreshId) return;
      const list = Array.isArray(result) ? result : [];
      monitorCount = list.length;
      const sel = $("cap-mon");
      selectedMonitor = sel.value || selectedMonitor;
      sel.innerHTML = "";
      list.forEach((m) => {
        const o = document.createElement("option");
        o.value = String(m.id);
        o.textContent = en("显示器 ") + (m.id + 1) + " · " + m.width + "x" + m.height;
        sel.appendChild(o);
      });
      if (!list.length) sel.innerHTML = '<option disabled value="">' + en("（没找到显示器）") + "</option>";
      else if (selectedMonitor && list.some(m => String(m.id) === selectedMonitor)) sel.value = selectedMonitor;
      else if (selectedMonitor) {
        const missing = document.createElement("option");
        missing.textContent = tr("请重新选择显示器", "Select a display");
        missing.value = "";
        missing.disabled = true;
        sel.insertBefore(missing, sel.firstChild);
        sel.value = "";
      }
      return monitorCount;
    } catch (e) {
      if (request !== refreshId) return;
      monitorCount = 0;
      $("cap-mon").innerHTML = `<option disabled value="">${escapeHtml(String(e))}</option>`;
      toast(String(e), true);
    } finally {
      capSyncButtons();
    }
  };

  $("cap-start").onclick = async () => {
    if (busy() || capRunning) return;
    if (capBackend === "desktop" && (!monitorCount || !$("cap-mon").value)) return toast(tr("请选择可用显示器", "Select an available display"), true);
    ++refreshId;
    activeSource = capSrcName();
    const desktop = {
      monitor: Number($("cap-mon").value) || 0,
      fps: Number($("cap-fps").value) || 8,
      quality: Number($("cap-q").value) || 70,
    };
    capStarting = true;
    capSyncButtons();
    try {
      const remote = capBackend === "rs" ? capRsArgs() : null;
      await ensureListeners();
      opening = { backend: capBackend, ended: new Map() };
      view.classList.toggle("fit", $("cap-mode").value === "fit");
      view.innerHTML = "";
      capImg = document.createElement("img");
      view.appendChild(capImg);
      capFrames = 0; capFpsT0 = Date.now();
      const sid = Number(remote ? (await invoke("rs_open", remote)).id : await invoke("capture_start", desktop));
      if (!Number.isSafeInteger(sid) || sid < 1) throw new Error("Invalid capture session");
      if (opening.ended.has(sid)) throw new Error(opening.ended.get(sid));
      controlGranted = remote?.kind === "vnc" && remote.viewOnly === false;
      capSession = sid;
      capRunning = true;
      capState(capBackend === "desktop" ? "采集中…" : "连接中…", "ok");
      if (remote && historyUiMounted) {
        void saveCurrentHistory(activeSource, remote);
      }
      void notify({
        level: "success",
        title: en("屏幕共享"),
        message: capBackend === "desktop"
          ? `${en("显示器 ")}${desktop.monitor} · ${desktop.fps}fps`
          : [CAP_SRC_LABEL[capSrcName()], remote.host].filter(Boolean).join(" · "),
        duration: 2800,
        dedupeKey: "cap-state",
      });
    } catch (e) {
      clearSession();
      capState(en("启动失败: ") + e, "err");
      toast(String(e));
    } finally {
      opening = null;
      capStarting = false;
      capSyncButtons();
    }
  };

  $("cap-stop").onclick = () => capStopShared();
  $("cap-mode").onchange = () => view.classList.toggle("fit", $("cap-mode").value === "fit");
  $("cap-mon").onchange = e => { selectedMonitor = e.currentTarget.value; };
  $("cap-reload").onclick = async () => {
    const count = await refresh();
    if (count != null) toast(tr(`显示器列表已刷新（${count} 个）`, `Displays found · ${count}`));
  };
  $("cap-src").onchange = () => capSetSrc($("cap-src").value);
  for (const id of ["cap-vnc-host", "cap-vnc-port"]) {
    $(id)?.addEventListener("input", () => { $("cap-ctl").checked = false; });
  }
  $("cap-ctl").onchange = () => {
    if (capRunning && !$("cap-ctl").checked) {
      releasePointer();
      controlGranted = false;
      capSyncButtons();
      capSetFullscreen(capFs);
      capState(tr("重新连接后可启用控制", "Reconnect to enable control"));
    }
  };
  $("cap-fs").onclick = () => capSetFullscreen(!capFs);
  $("cap-shot").onclick = capSaveShot;
  capSyncButtons();

  $("cap-h264-pick").onclick = async () => {
    const p = await dlgOpen({
      title: en("选一个 H.264 / 视频文件"),
      multiple: false,
      directory: false,
      filters: [{ name: "视频 / 裸流", extensions: ["h264", "264", "hevc", "mp4", "ts", "mkv", "flv", "avi"] }, { name: "全部", extensions: ["*"] }],
    });
    if (p) $("cap-h264-url").value = typeof p === "string" ? p : p.path;
  };

  view.addEventListener("mousemove", (e) => capSendPointer(e));
  view.addEventListener("mousedown", (e) => {
    capBtnMask |= e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0;
    capSendPointer(e);
    if (capSrcName() === "vnc" && capCtlOn()) e.preventDefault();
  });
  view.addEventListener("mouseup", (e) => {
    capBtnMask &= ~(e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0);
    capSendPointer(e);
  });
  view.addEventListener("mouseleave", releasePointer);
  window.addEventListener("mouseup", releasePointer);
  window.addEventListener("blur", releasePointer);
  view.addEventListener("contextmenu", (e) => { if (capSrcName() === "vnc" && capCtlOn()) e.preventDefault(); });
  view.addEventListener("wheel", (e) => {
    if (capSrcName() !== "vnc" || !capCtlOn() || !capRunning) return;
    const bit = e.deltaY < 0 ? 8 : 16;
    const p = capRemoteXY(e);
    if (!p) return;
    invoke("rs_pointer", { id: capSession, x: p.x, y: p.y, mask: capBtnMask | bit }).catch(() => {});
    const session = capSession;
    setTimeout(() => {
      if (capCtlOn() && session === capSession) {
        invoke("rs_pointer", { id: session, x: p.x, y: p.y, mask: capBtnMask }).catch(() => {});
      }
    }, 30);
    e.preventDefault();
  }, { passive: false });
  view.addEventListener("keydown", (e) => {
    if (capSrcName() !== "vnc" || !capCtlOn() || !capRunning) return;
    const ks = capKeysym(e);
    if (!ks) return;
    invoke("rs_key", { id: capSession, keysym: ks, down: true }).catch(() => {});
    if (e.key.length === 1 || ["Backspace", "Enter", "Tab"].includes(e.key)) e.preventDefault();
  });
  view.addEventListener("keyup", (e) => {
    if (capSrcName() !== "vnc" || !capCtlOn() || !capRunning) return;
    const ks = capKeysym(e);
    if (ks) invoke("rs_key", { id: capSession, keysym: ks, down: false }).catch(() => {});
  });
  document.addEventListener("keydown", (e) => {
    if (document.documentElement.dataset.tab !== "capture") return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (e.key === "Escape" && capFs) { e.preventDefault(); capSetFullscreen(false); }
  });
  capSetSrc($("cap-src").value);

  async function captureSave(a, sid) {
    if (busy()) throw new Error(tr("抓屏忙，请稍后重试", "Capture is busy"));
    saving = true;
    capSyncButtons();
    try {
      await ensureListeners();
      return await saveSnapshot(a, sid);
    } finally {
      saving = false;
      capSyncButtons();
    }
  }

  async function saveSnapshot(a, sid) {
    const monitor = Number(a && a.monitor) || 0;
    const rel = String((a && a.save_as) || "shot.png").replace(/[\\/]+/g, "/").replace(/^\/+/, "");
    let src = capRunning ? capImg?.src || "" : "";
    if (!capRunning) {
      // A temporary desktop capture has its own frame buffer and never changes
      // the selected source, the remote session, or the shared preview image.
      const shot = { id: 0, frame: null, ended: false };
      temporary = shot;
      try {
        shot.id = Number(await invoke("capture_start", { monitor, fps: 6, quality: 80 }));
        const deadline = Date.now() + 2400;
        while (!shot.frame && !shot.ended && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 80));
        }
        if (shot.frame) src = "data:image/jpeg;base64," + shot.frame.data;
      } finally {
        if (shot.id && !shot.ended) {
          // Keep the stop button available for retry if shutdown fails.
          await invoke("capture_stop");
        }
        temporary = null;
      }
    }
    if (!src.startsWith("data:")) return "抓屏没拿到帧";
    let finalDataUrl = src;
    if (/\.png$/i.test(rel) && !src.startsWith("data:image/png")) {
      try {
        const img = document.createElement("img");
        img.src = src;
        if (!img.complete) await new Promise((r) => { img.onload = r; img.onerror = r; setTimeout(r, 600); });
        const w = img.naturalWidth || capWH.w || 0;
        const h = img.naturalHeight || capWH.h || 0;
        if (w > 0 && h > 0) {
          const cv = document.createElement("canvas");
          cv.width = w; cv.height = h;
          cv.getContext("2d").drawImage(img, 0, 0);
          finalDataUrl = cv.toDataURL("image/png");
        }
      } catch (_) {}
    }
    const bin = atob(finalDataUrl.split(",")[1]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const saved = await invoke("agent_workspace_write_bytes", {
      sessionId: sid,
      path: rel,
      data: Array.from(bytes),
    });
    return "已存 " + saved + `（${bytes.length} 字节）`;
  }

  return {
    onShow() {
      syncCaptureLabels();
      void ensureListeners().catch(() => {});
      void refresh();
      void refreshHistory();
    },
    onLeaveTab() {
      if (capFs || document.documentElement.dataset.fs === "1") capSetFullscreen(false);
    },
    toggleFullscreen() {
      void capSetFullscreen(!capFs);
    },
    captureSave,
  };
}
