/**
 * Screen share / remote stream page (DXGI desktop capture + VNC / RTSP / RTMP / H.264),
 * lazy-loaded on first visit to the Capture page or when Agent invokes `capture_save`.
 */

const CAP_SRC_LABEL = { desktop: "本机桌面", vnc: "VNC", rtsp: "RTSP", rtmp: "RTMP", h264: "H.264" };
const CAP_SRC_BACKEND = { desktop: "desktop", vnc: "rs", rtsp: "rs", rtmp: "rs", h264: "rs" };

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
  let capStarting = false, controlGranted = false, monitorCount = 0, refreshId = 0;
  const tr = (zh, eng) => document.documentElement.dataset.lang === "en" ? eng : zh;
  let listenersReady = false;
  let listenerPromise = null;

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

  async function capSetFullscreen(on) {
    capFs = !!on;
    try { await invoke("win_ctl", { action: on ? "fullscreen" : "unfullscreen" }); } catch (_) {}
    document.documentElement.dataset.fs = on ? "1" : "0";
    const hint = $("cap-fs-hint");
    if (hint) hint.hidden = !on;
    if ($("cap-fs")) $("cap-fs").textContent = on ? en("⛶ 退出全屏") : en("⛶ 全屏");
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
    invoke("rs_pointer", { id: capSession, x: p.x, y: p.y, mask: mask == null ? capBtnMask : mask }).catch(() => {});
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
  }

  function clearSession() {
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
  view.innerHTML = '<div class="placeholder">点右边【开始】后这里显示屏幕画面</div>';

  const refresh = async () => {
    if (busy() || capRunning) return;
    const request = ++refreshId;
    try {
      const list = await invoke("capture_list");
      if (request !== refreshId) return;
      monitorCount = Array.isArray(list) ? list.length : 0;
      const sel = $("cap-mon");
      sel.innerHTML = "";
      list.forEach((m) => {
        const o = document.createElement("option");
        o.value = String(m.id);
        o.textContent = en("显示器 ") + (m.id + 1) + " · " + m.width + "x" + m.height;
        sel.appendChild(o);
      });
      if (!list.length) sel.innerHTML = '<option disabled value="">' + en("（没找到显示器）") + "</option>";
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
    if (capBackend === "desktop" && !monitorCount) return toast(en("（没找到显示器）"), true);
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
      controlGranted = false;
      capBtnMask = 0;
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
  window.addEventListener("mouseup", () => { capBtnMask = 0; });
  window.addEventListener("blur", () => { capBtnMask = 0; });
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
      void ensureListeners().catch(() => {});
      void refresh();
    },
    toggleFullscreen() {
      void capSetFullscreen(!capFs);
    },
    captureSave,
  };
}
