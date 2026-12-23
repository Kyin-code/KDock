/**
 * Screen share / remote stream page (DXGI desktop capture + VNC / RTSP / RTMP / H.264),
 * lazy-loaded on first visit to the Capture page or when Agent invokes `capture_save`.
 */

const CAP_SRC_LABEL = { desktop: "本机桌面", vnc: "VNC", rtsp: "RTSP", rtmp: "RTMP", h264: "H.264" };
const CAP_SRC_BACKEND = { desktop: "desktop", vnc: "rs", rtsp: "rs", rtmp: "rs", h264: "rs" };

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
  let capWanted = false;
  let capBtnMask = 0;
  let listenersReady = false;
  let listenerPromise = null;

  function capEventMine(p) {
    if (!capWanted) return false;
    const sid = Number(p && p.session) || 0;
    if (!sid) return true;
    return !capSession || sid === capSession;
  }

  function capSrcName() { return $("cap-src").value; }

  function capSetSrc(src) {
    capBackend = CAP_SRC_BACKEND[src] || "desktop";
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
        host: $("cap-vnc-host").value.trim(),
        port: Number($("cap-vnc-port").value) || 5900,
        password: $("cap-vnc-pass").value,
        viewOnly: !($("cap-ctl") && $("cap-ctl").checked),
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
    $("cap-state").textContent = t;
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

  function capEnsureImg() {
    const view = $("cap-view");
    if (!view) return null;
    if (capImg && capImg.isConnected) return capImg;
    view.innerHTML = "";
    capImg = document.createElement("img");
    view.appendChild(capImg);
    return capImg;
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

  function capCtlOn() { return $("cap-ctl") && $("cap-ctl").checked; }

  function capSendPointer(ev, mask) {
    if (!capRunning || capSrcName() !== "vnc" || !capCtlOn()) return;
    const p = capRemoteXY(ev);
    if (!p) return;
    invoke("rs_pointer", { id: capSession, x: p.x, y: p.y, mask: mask == null ? capBtnMask : mask }).catch(() => {});
  }

  function capSyncButtons() {
    if ($("cap-shot")) $("cap-shot").disabled = !capRunning;
    if ($("cap-stop")) $("cap-stop").disabled = !capRunning;
  }

  async function capStopShared(quiet) {
    capRunning = false;
    capWanted = false;
    capSyncButtons();
    const sid = capSession;
    capSession = 0;
    if (capBackend === "desktop") await invoke("capture_stop").catch(() => {});
    else if (sid) await invoke("rs_stop", { id: sid }).catch(() => {});
    if (!quiet) {
      capState(en("已停止"));
      void notify({ level: "info", title: en("屏幕共享"), message: en("已停止"), duration: 2400, dedupeKey: "cap-state" });
    }
  }

  const listenerUnlistens = new Map();
  const listenerSpecs = [
    ["capture://frame", (ev) => { capPushFrame(ev.payload); }],
    ["capture://error", (ev) => {
      const p = ev.payload || {};
      if (!capEventMine(p)) return;
      capRunning = false;
      capSyncButtons();
      capState("出错: " + (p.msg != null ? p.msg : p), "err");
      void notify({ level: "error", title: en("屏幕共享"), message: String(p.msg != null ? p.msg : p), dedupeKey: "cap-err" });
    }],
    ["capture://stopped", (ev) => {
      const p = ev.payload || {};
      if (!capEventMine(p)) return;
      capRunning = false;
      capSyncButtons();
      capState("已停止");
    }],
    ["rs://frame", (ev) => {
      const p = ev.payload || {};
      if (!capEventMine(p)) return;
      capPushFrame(p);
    }],
    ["rs://info", (ev) => {
      const p = ev.payload || {};
      if (!capEventMine(p)) return;
      if (p.w) capWH = { w: Number(p.w) || 0, h: Number(p.h) || 0 };
      if (p.name) capState(`${p.name} · ${p.w}x${p.h}`, "ok");
    }],
    ["rs://clipboard", (ev) => {
      const p = ev.payload || {};
      if (!capEventMine(p) || !p.text) return;
      void notify({ level: "info", title: "VNC", message: String(p.text).slice(0, 160), duration: 3000, dedupeKey: "vnc-clip" });
    }],
    ["rs://error", (ev) => {
      const p = ev.payload || {};
      if (!capEventMine(p)) return;
      capRunning = false;
      capWanted = false;
      capSyncButtons();
      capState("出错: " + (p.msg != null ? p.msg : p), "err");
      void notify({ level: "error", title: en("屏幕共享"), message: String(p.msg != null ? p.msg : p), dedupeKey: "cap-err" });
    }],
    ["rs://stopped", (ev) => {
      const p = ev.payload || {};
      if (!capEventMine(p)) return;
      capRunning = false;
      capWanted = false;
      capSyncButtons();
      capState("已停止");
    }],
  ];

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
    try {
      const list = await invoke("capture_list");
      const sel = $("cap-mon");
      sel.innerHTML = "";
      list.forEach((m) => {
        const o = document.createElement("option");
        o.value = String(m.id);
        o.textContent = en("显示器 ") + (m.id + 1) + " · " + m.width + "x" + m.height;
        sel.appendChild(o);
      });
      if (!list.length) sel.innerHTML = '<option value="0">' + en("（没找到显示器）") + "</option>";
    } catch (e) {
      $("cap-mon").innerHTML = `<option value="0">${escapeHtml(String(e))}</option>`;
    }
  };

  $("cap-start").onclick = async () => {
    try {
      await ensureListeners();
      await capStopShared(true);
      await new Promise((r) => setTimeout(r, 150));
      view.classList.toggle("fit", $("cap-mode").value === "fit");
      view.innerHTML = "";
      capImg = document.createElement("img");
      view.appendChild(capImg);
      capRunning = true;
      capWanted = true;
      capSyncButtons();
      capFrames = 0; capFpsT0 = Date.now();
      capSession = 0;
      const sid = capBackend === "desktop"
        ? await invoke("capture_start", {
            monitor: Number($("cap-mon").value) || 0,
            fps: Number($("cap-fps").value) || 8,
            quality: Number($("cap-q").value) || 70,
          })
        : (await invoke("rs_open", capRsArgs())).id;
      capSession = Number(sid) || 0;
      capState(capBackend === "desktop" ? "采集中…" : "连接中…", "ok");
      void notify({
        level: "success",
        title: en("屏幕共享"),
        message: capBackend === "desktop"
          ? `${en("显示器 ")}${$("cap-mon").value} · ${$("cap-fps").value}fps`
          : `${CAP_SRC_LABEL[capSrcName()]} · ${capRsArgs().url || $("cap-vnc-host").value}`,
        duration: 2800,
        dedupeKey: "cap-state",
      });
    } catch (e) {
      capRunning = false;
      capWanted = false;
      capSyncButtons();
      capState(en("启动失败: ") + e, "err");
      toast(String(e));
    }
  };

  $("cap-stop").onclick = () => capStopShared();
  $("cap-mode").onchange = () => view.classList.toggle("fit", $("cap-mode").value === "fit");
  $("cap-reload").onclick = async () => { await refresh(); toast(`显示器列表已刷新（${$("cap-mon").options.length} 个）`); };
  $("cap-src").onchange = () => capSetSrc($("cap-src").value);
  $("cap-ctl").onchange = () => { if (!capCtlOn()) capSetFullscreen(capFs); };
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
    setTimeout(() => invoke("rs_pointer", { id: capSession, x: p.x, y: p.y, mask: capBtnMask }).catch(() => {}), 30);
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
    await ensureListeners();
    const monitor = Number(a && a.monitor) || 0;
    const rel = String((a && a.save_as) || "shot.png").replace(/[\\/]+/g, "/").replace(/^\/+/, "");
    const img = capEnsureImg();
    if (!img) return "屏幕视图未初始化";
    const alreadyRunning = !!capRunning;
    let startedByAgent = false;
    let src = alreadyRunning && img.src && img.src.startsWith("data:") ? img.src : "";
    try {
      if (!alreadyRunning) {
        capBackend = "desktop";
        capWanted = true;
        img.src = "";
        const capId = await invoke("capture_start", { monitor, fps: 6, quality: 80 });
        capSession = Number(capId) || 0;
        startedByAgent = true;
        const deadline = Date.now() + 2400;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 120));
          if (img.src && img.src.startsWith("data:")) { src = img.src; break; }
        }
      }
    } finally {
      if (startedByAgent) {
        capWanted = false;
        capSession = 0;
        await invoke("capture_stop").catch(() => {});
      }
    }
    if (!src.startsWith("data:")) return "抓屏没拿到帧";
    let finalDataUrl = src;
    if (/\.png$/i.test(rel) && !src.startsWith("data:image/png")) {
      try {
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
