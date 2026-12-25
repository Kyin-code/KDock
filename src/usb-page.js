/**
 * USB 诊断与抓包 / 网络抓包（懒加载模块 src/usb-page.js）：
 * 仅在首次切换到「监听」页时加载，移出首包预算。
 */
if (typeof document !== "undefined" && document.head && !document.head.querySelector('link[data-kdock-style="usb-page"]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.setAttribute("data-kdock-style", "usb-page");
  link.href = new URL("./styles/usb-page.css", import.meta.url).href;
  document.head.appendChild(link);
}

export function captureInterface(value, devices) {
  const key = String(value ?? "").trim();
  if (!key || key.startsWith("-") || /[\x00-\x1f\x7f]/.test(key) || !devices.some(d => d?.device === key)) return null;
  return key;
}

export function usbPrimaryCategory(d, coms) {
  if (d && d.problem) return "bad";
  if (coms && coms.length) return "com";
  const cls = String(d?.class || "").toLowerCase();
  const service = String(d?.service || "").toLowerCase();
  const name = String(d?.name || "").toLowerCase();
  const inst = String(d?.instance || "").toLowerCase();
  const all = name + " " + inst;
  if (name.includes("j-link") || name.includes("st-link") || name.includes("cmsis-dap") || name.includes("debug probe")) return "debug";
  if (all.includes("hub") || inst.includes("root_hub")) return "hub";
  if (cls.includes("bluetooth") || name.includes("bluetooth")) return "bt";
  if (cls.includes("usbstor") || name.includes("mass storage")) return "storage";
  if (cls.includes("net") || name.includes("ethernet") || name.includes("wi-fi")) return "net";
  if (cls.includes("audio")) return "audio";
  if (cls.includes("image") || name.includes("camera")) return "cam";
  if (cls.includes("hid") || name.includes("input device")) return "hid";
  if (cls.includes("printer")) return "prn";
  if (name.includes("host controller")) return "host";
  if (service === "usbccgp" || name.includes("composite device")) return "composite";
  return "other";
}

export function formatUsbBreadcrumbs(rawPath, emptyLabel = "未设置保存目录") {
  const clean = String(rawPath || "").trim().replace(/[\\/]+$/, "");
  if (!clean) return [{ text: emptyLabel, last: true }];
  let parts = clean.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return [{ text: clean, last: true }];
  if (parts.length > 4) parts = ["…", ...parts.slice(-3)];
  return parts.map((text, idx) => ({ text, last: idx === parts.length - 1 }));
}

function usbDirOfPath(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  const idx = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
  if (idx <= 0) return s;
  if (idx === 2 && /^[a-zA-Z]:/.test(s)) return s.slice(0, 3);
  return s.slice(0, idx);
}

function usbJoinPath(dir, name) {
  const d = String(dir || "").trim();
  if (!d) return name;
  const sep = d.includes("\\") ? "\\" : "/";
  return d.replace(/[\\/]+$/, "") + sep + name;
}

export function resolveUsbDefaultSavePath({ mode = "local", customPath = "", saveDir = "", fallbackDir = "" } = {}) {
  const custom = String(customPath || "").trim();
  if (custom) return custom;
  const baseName = mode === "net" ? "net-capture.txt" : "usb-capture.txt";
  const dir = String(saveDir || fallbackDir || "").trim();
  return usbJoinPath(dir, baseName);
}

export function createUsbPage({
  $,
  invoke,
  listen,
  dlgSave,
  toast,
  T,
  openEnvWithQuery,
}) {
  let usbData = null;
  let usbBusy = false;
  let usbScanErr = "";
  let usbSel = null;
  let usbAutoTimer = null;

  function setMonAction(id, label, onClick) {
    const btn = $(id);
    if (!btn) return;
    if (!label) {
      btn.hidden = true;
      btn.onclick = null;
      return;
    }
    btn.textContent = label;
    btn.onclick = onClick;
    btn.hidden = false;
  }

  const USB_PROBLEM = {
    1: "设备未配置", 10: "无法启动", 22: "已停用", 24: "设备未安装",
    28: "没有驱动", 31: "驱动加载失败", 43: "驱动故障",
  };
  const usbProblemText = (c) => (c ? (USB_PROBLEM[c] ? T(USB_PROBLEM[c]) : T("问题码") + " " + c) : "");

  function usbMsg(t, bad) {
    const n = $("usb-sum");
    if (!n) return;
    n.textContent = t || "";
    n.style.color = bad ? "hsl(var(--destructive))" : "";
  }

  async function usbRefresh() {
    if (usbBusy) return;
    usbBusy = true;
    try {
      const fresh = await invoke("usb_diag");
      usbScanErr = "";
      if (usbData && usbData.admin && (!fresh.hubs || !fresh.hubs.length)) {
        usbData = { ...fresh, admin: true, hubs: usbData.hubs };
      } else {
        usbData = fresh;
      }
      usbRenderAll();
    } catch (e) {
      usbScanErr = String(e && e.message ? e.message : e);
      usbMsg(usbScanErr, true);
      usbRenderList();
    } finally { usbBusy = false; }
  }

  async function usbElevate() {
    if (usbBusy) return;
    usbBusy = true;
    usbMsg(T("等待 UAC 授权…"));
    try {
      usbData = await invoke("usb_diag_elevated");
      usbRenderAll();
      toast(T("已读到端口 / 描述符"));
    } catch (e) {
      const m = String(e && e.message ? e.message : e);
      usbMsg(m, true);
      toast(m);
    } finally { usbBusy = false; }
  }

  const pickUsb = (zh, enText) => (document.documentElement?.dataset?.lang === "en" ? enText : zh);
  const USB_SAVE_DIR_KEY = "kdock_usb_save_dir";
  const USB_SAVE_PATH_KEYS = {
    local: "kdock_usb_save_path_local",
    net: "kdock_usb_save_path_net",
  };
  let usbSaveDir = "";
  const usbSavePaths = { local: "", net: "" };
  try {
    usbSaveDir = localStorage.getItem(USB_SAVE_DIR_KEY) || "";
    usbSavePaths.local = localStorage.getItem(USB_SAVE_PATH_KEYS.local) || "";
    usbSavePaths.net = localStorage.getItem(USB_SAVE_PATH_KEYS.net) || "";
  } catch (_) {}

  let usbAdminBarEl = null;
  let usbAdminHintEl = null;
  let usbSaveCrumbsEl = null;
  let usbSaveDirBtn = null;
  let usbSavePickBtn = null;
  let usbPktCountEl = null;
  let usbStatusNoteEl = null;

  function normUsbMode(mode = monMode) {
    return mode === "net" ? "net" : "local";
  }

  function getUsbSavePath(mode = monMode) {
    return usbSavePaths[normUsbMode(mode)] || "";
  }

  function setUsbSavePath(mode, fullPath) {
    const m = normUsbMode(mode);
    const clean = String(fullPath || "").trim();
    if (!clean) return;
    usbSavePaths[m] = clean;
    usbSaveDir = usbDirOfPath(clean);
    try {
      localStorage.setItem(USB_SAVE_PATH_KEYS[m], clean);
      localStorage.setItem(USB_SAVE_DIR_KEY, usbSaveDir);
    } catch (_) {}
  }

  function resolveUsbSaveDir(mode = monMode) {
    const modePath = getUsbSavePath(mode);
    if (modePath) return usbDirOfPath(modePath);
    if (usbSaveDir) return usbSaveDir;
    const globalOut = $("set-output-dir")?.value?.trim?.();
    return globalOut || "";
  }

  function getUsbDefaultSavePath(mode = monMode) {
    const m = normUsbMode(mode);
    return resolveUsbDefaultSavePath({
      mode: m,
      customPath: getUsbSavePath(m),
      saveDir: usbSaveDir,
      fallbackDir: $("set-output-dir")?.value?.trim?.() || "",
    });
  }

  function renderUsbSavePath() {
    if (!usbSaveCrumbsEl) return;
    const shown = getUsbSavePath(monMode) || resolveUsbSaveDir(monMode);
    const crumbs = formatUsbBreadcrumbs(shown, pickUsb("未设置保存目录", "No save folder"));
    usbSaveCrumbsEl.textContent = "";
    crumbs.forEach((seg, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span");
        sep.className = "csep";
        sep.textContent = "\u203a";
        usbSaveCrumbsEl.appendChild(sep);
      }
      const sp = document.createElement("span");
      sp.className = "crumb" + (seg.last ? " last" : "");
      sp.textContent = seg.text;
      usbSaveCrumbsEl.appendChild(sp);
    });
    if (usbSaveDirBtn) {
      usbSaveDirBtn.title = (shown ? shown + "\n" : "") + pickUsb("打开抓包保存目录（未设置时点击选择路径）", "Open capture folder (click to choose path if unset)");
    }
    if (usbSavePickBtn) {
      usbSavePickBtn.textContent = pickUsb("保存路径…", "Save path…");
    }
  }

  function updateUsbPktCount() {
    if (!usbPktCountEl) return;
    if (monMode === "net") {
      usbPktCountEl.textContent = pickUsb(
        `${netRecords.length} 条记录`,
        `${netRecords.length} packets`,
      );
    } else {
      usbPktCountEl.textContent = pickUsb(
        `${usbCapRecords.length} 条记录`,
        `${usbCapRecords.length} records`,
      );
    }
  }

  function syncUsbAdminFooter() {
    const isAdmin = Boolean(usbData && usbData.admin);
    if (usbAdminHintEl) {
      usbAdminHintEl.textContent = isAdmin
        ? pickUsb("已获取管理员端口拓扑权限", "Admin port topology enabled")
        : pickUsb("端口拓扑需管理员权限：点击右侧按钮读取", "Port topology requires admin rights");
    }
    if (usbAdminBarEl) {
      usbAdminBarEl.hidden = false;
    }
  }

  async function usbPickSavePath() {
    if (typeof dlgSave !== "function") return;
    const modeAtStart = normUsbMode(monMode);
    const defaultPath = getUsbDefaultSavePath(modeAtStart);
    const p = await dlgSave({
      defaultPath,
      filters: [{ name: T("文本"), extensions: ["txt"] }],
    });
    const path = typeof p === "string" ? p : (p && p.path);
    if (!path) return;
    setUsbSavePath(modeAtStart, path);
    renderUsbSavePath();
    toast(pickUsb("已设置抓包保存路径：", "Capture save path set: ") + path);
  }

  function mountUsbWorkbench() {
    if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
    const work = document.querySelector('.workpane[data-work="usb"]');
    const param = document.querySelector('.parampane[data-param="usb"]');
    if (!work || work.dataset.usbMounted === "1") return;
    work.dataset.usbMounted = "1";

    // 1. Consolidate top bar: mode toggle + active capture controls + compact right options
    const oldRows = [...work.querySelectorAll(":scope > .trow")];
    const modeEl = $("mon-mode");
    const localBar = $("usb-local-bar");
    const netBar = $("net-bar");
    const capState = $("usb-cap-state");
    const capAction = $("usb-cap-action");
    const netStateEl = $("net-state");
    const netActionEl = $("net-action");
    const netHintEl = $("net-hint");
    const fullChk = $("usb-full-data")?.closest?.("label.chk");
    const autoChk = $("usb-autoscroll")?.closest?.("label.chk");
    const ctlChk = $("usb-ctl-only")?.closest?.("label.chk");
    const clearBtn = $("usb-trace-clear");
    const saveBtn = $("usb-trace-save");
    const usbTrace = $("usb-trace");
    const netTrace = $("net-trace");

    const topbar = document.createElement("div");
    topbar.className = "usb-topbar";
    const modeGrp = document.createElement("div");
    modeGrp.className = "usb-mode-group";
    if (modeEl) modeGrp.appendChild(modeEl);
    topbar.appendChild(modeGrp);

    const sep1 = document.createElement("span");
    sep1.className = "usb-topbar-sep";
    topbar.appendChild(sep1);

    if (localBar) {
      localBar.classList.remove("trow");
      localBar.classList.add("usb-mode-cluster");
      if (ctlChk) localBar.appendChild(ctlChk);
      topbar.appendChild(localBar);
    }
    if (netBar) {
      netBar.classList.remove("trow");
      netBar.classList.add("usb-mode-cluster");
      topbar.appendChild(netBar);
    }

    const optsGrp = document.createElement("div");
    optsGrp.className = "usb-opts-group";
    if (fullChk) optsGrp.appendChild(fullChk);
    if (autoChk) optsGrp.appendChild(autoChk);
    if (clearBtn) optsGrp.appendChild(clearBtn);
    if (saveBtn) optsGrp.appendChild(saveBtn);
    topbar.appendChild(optsGrp);

    // 2. Unified Capture Shell Card (Transfer-style save path header + traces + bottom status bar)
    const card = document.createElement("div");
    card.className = "usb-capture-card";

    const outhead = document.createElement("div");
    outhead.className = "outhead usb-outhead";
    const dirBtn = document.createElement("button");
    dirBtn.type = "button";
    dirBtn.id = "usb-save-dir";
    dirBtn.className = "outdir";
    dirBtn.innerHTML = '<svg class="ofi" aria-hidden="true"><use href="#ni-files"></use></svg>';
    const crumbs = document.createElement("span");
    crumbs.className = "crumbs";
    crumbs.id = "usb-save-crumbs";
    dirBtn.appendChild(crumbs);
    dirBtn.onclick = async () => {
      const dir = resolveUsbSaveDir();
      if (!dir) {
        await usbPickSavePath();
        return;
      }
      try { await invoke("open_folder", { path: dir }); }
      catch (e) { toast(String(e)); }
    };

    const pickBtn = document.createElement("button");
    pickBtn.type = "button";
    pickBtn.id = "usb-save-dir-pick";
    pickBtn.className = "btn tiny usb-save-pick";
    pickBtn.onclick = () => { void usbPickSavePath(); };

    const pktCount = document.createElement("span");
    pktCount.id = "usb-pkt-count";
    pktCount.className = "usb-pkt-count";

    outhead.append(dirBtn, pickBtn, pktCount);
    usbSaveDirBtn = dirBtn;
    usbSaveCrumbsEl = crumbs;
    usbSavePickBtn = pickBtn;
    usbPktCountEl = pktCount;

    // 3. Bottom status bar (moves capture status & elevation/env notices off top bar)
    const statusBar = document.createElement("div");
    statusBar.className = "usb-statusbar";
    statusBar.id = "usb-statusbar";
    if (capState) statusBar.appendChild(capState);
    if (capAction) statusBar.appendChild(capAction);
    if (netStateEl) statusBar.appendChild(netStateEl);
    if (netActionEl) statusBar.appendChild(netActionEl);
    if (netHintEl) statusBar.appendChild(netHintEl);
    const note = document.createElement("span");
    note.className = "usb-statusbar-note";
    note.id = "usb-statusbar-note";
    statusBar.appendChild(note);
    usbStatusNoteEl = note;

    card.appendChild(outhead);
    if (usbTrace) card.appendChild(usbTrace);
    if (netTrace) card.appendChild(netTrace);
    card.appendChild(statusBar);

    for (const r of oldRows) {
      if (r !== localBar && r !== netBar) r.remove();
    }
    work.append(topbar, card);

    // 4. Right Device Manager sidebar: move summary & admin-elevation notice into bottom footer
    if (param) {
      const sumEl = $("usb-sum");
      const elevBtn = $("usb-elev2");
      const footer = document.createElement("div");
      footer.className = "usb-side-footer";
      footer.id = "usb-side-footer";
      if (sumEl) footer.appendChild(sumEl);
      const adminBar = document.createElement("div");
      adminBar.className = "usb-admin-bar";
      const adminHint = document.createElement("p");
      adminHint.className = "usb-admin-hint";
      adminHint.id = "usb-admin-hint";
      adminBar.appendChild(adminHint);
      if (elevBtn) adminBar.appendChild(elevBtn);
      footer.appendChild(adminBar);
      usbAdminBarEl = adminBar;
      usbAdminHintEl = adminHint;
      const listEl = $("usb-list");
      if (listEl) listEl.after(footer);
      else param.appendChild(footer);
    }

    renderUsbSavePath();
    syncUsbAdminFooter();
    updateUsbPktCount();
  }

  function usbRenderSummary() {
    if (!usbData) return;
    const devs = usbData.devices || [];
    const hubs = usbData.hubs || [];
    const ports = hubs.reduce((n, h) => n + ((h.ports || []).length), 0);
    let text = T("USB 设备 {n} · 端口设备 {m} · 串口 {s}")
      .replace("{n}", devs.length)
      .replace("{m}", ports)
      .replace("{s}", ((usbData.serial || []).length));
    if (!usbData.admin) text += " · " + T("只读设备列表");
    const warns = (usbData.warnings || []).length;
    if (warns) text += " · " + T("警告 {n}").replace("{n}", warns);
    usbMsg(text);
    syncUsbAdminFooter();
  }

  function usbKindTags(d, coms) {
    const out = [];
    const add = (cls, text) => {
      if (text && !out.some((x) => x.cls === cls && x.text === text)) out.push({ cls, text });
    };
    if (coms && coms.length) add("com", coms.join("/"));
    const cls = String(d.class || "").toLowerCase();
    const service = String(d.service || "").toLowerCase();
    const name = String(d.name || "").toLowerCase();
    const inst = String(d.instance || "").toLowerCase();
    const all = name + " " + inst;
    if (all.includes("hub") || inst.includes("root_hub")) add("hub", T("Hub"));
    if (cls.includes("bluetooth") || name.includes("bluetooth")) add("bt", "BT");
    else if (cls.includes("hid") || name.includes("input device")) add("hid", "HID");
    else if (cls.includes("usbstor") || name.includes("mass storage")) add("storage", T("存储"));
    else if (cls.includes("net") || name.includes("ethernet") || name.includes("wi-fi")) add("net", T("网络"));
    else if (cls.includes("audio")) add("audio", T("音频"));
    else if (cls.includes("image") || name.includes("camera")) add("cam", T("相机"));
    else if (cls.includes("printer")) add("prn", T("打印机"));
    if (name.includes("j-link") || name.includes("st-link") || name.includes("cmsis-dap") || name.includes("debug probe")) add("debug", T("调试器"));
    if (name.includes("host controller")) add("host", "HOST");
    if (service === "usbccgp" || name.includes("composite device")) add("composite", T("复合"));
    return out;
  }

  function usbRenderList() {
    const box = $("usb-list");
    if (!box) return;
    const keepTop = box.scrollTop;
    box.textContent = "";
    const serials = (usbData && usbData.serial) || [];
    const hubs = (usbData && usbData.hubs) || [];
    const devices = (usbData && usbData.devices) || [];
    if (!serials.length && !hubs.length && !devices.length) {
      const empty = document.createElement("div");
      empty.className = "mon-empty";
      const title = document.createElement("strong");
      const desc = document.createElement("p");
      desc.className = "hint";
      if (usbScanErr) {
        title.textContent = T("设备扫描失败");
        desc.textContent = usbScanErr;
        const retry = document.createElement("button");
        retry.className = "btn small";
        retry.textContent = T("重试");
        retry.onclick = () => usbRefresh();
        empty.append(title, desc, retry);
      } else if (!usbData) {
        title.textContent = T("正在扫描设备…");
        desc.textContent = T("点击右上「重新扫描」可立即刷新设备列表。");
        empty.append(title, desc);
      } else {
        title.textContent = T("未检测到设备");
        desc.textContent = T("请确认 USB 设备已接入并供电，或点右上按钮重新扫描。");
        const retry = document.createElement("button");
        retry.className = "btn small";
        retry.textContent = T("重新扫描");
        retry.onclick = () => usbRefresh();
        empty.append(title, desc, retry);
      }
      box.appendChild(empty);
      return;
    }
    if (serials.length) {
      const sh = document.createElement("div");
      sh.className = "usbhub";
      sh.textContent = T("串口（COM）");
      box.appendChild(sh);
      for (const sp of serials) {
        const row = document.createElement("div");
        const sel = usbSel && usbSel.kind === "com" && usbSel.key === sp.port;
        row.className = "usbrow usbcom" + (sel ? " sel" : "");
        row.dataset.usbCat = "com";
        row.title = sp.product || sp.port;
        const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = sp.port;
        const id = document.createElement("span"); id.className = "id";
        id.textContent = sp.vid ? sp.vid + ":" + sp.pid : T("非 USB");
        const tag = document.createElement("span"); tag.className = "tag com"; tag.textContent = "COM";
        row.append(nm, id, tag);
        row.onclick = () => { usbSel = { kind: "com", key: sp.port }; usbRenderList(); };
        box.appendChild(row);
      }
    }
    if (hubs.length) {
      for (const h of hubs) {
        const head = document.createElement("div");
        head.className = "usbhub";
        head.textContent = T("Hub") + " · " + (h.instance || "");
        box.appendChild(head);
        for (const p of (h.ports || [])) {
          const key = (h.instance || "") + "#" + p.port;
          const row = document.createElement("div");
          row.className = "usbrow usbport" + (usbSel && usbSel.kind === "port" && usbSel.key === key ? " sel" : "");
          row.dataset.usbCat = p.isHub ? "hub" : "other";
          row.title = T("端口 {n} · {s}").replace("{n}", p.port).replace("{s}", p.speed);
          const nm = document.createElement("span"); nm.className = "nm";
          nm.textContent = "Port " + p.port + (p.isHub ? " · " + T("Hub") : "");
          const id = document.createElement("span"); id.className = "id";
          id.textContent = p.vid + ":" + p.pid;
          row.append(nm, id);
          row.onclick = () => { usbSel = { kind: "port", key }; usbRenderList(); };
          box.appendChild(row);
        }
      }
    }
    const head2 = document.createElement("div");
    head2.className = "usbhub";
    head2.textContent = T("所有 USB 设备（SetupAPI）");
    box.appendChild(head2);
    const comMap = new Map();
    for (const sp of ((usbData && usbData.serial) || [])) {
      if (!sp.vid || !sp.pid) continue;
      const k = sp.vid + ":" + sp.pid;
      comMap.set(k, (comMap.get(k) || []).concat([sp.port]));
    }
    for (const d of ((usbData && usbData.devices) || [])) {
      const row = document.createElement("div");
      const sel = usbSel && usbSel.kind === "dev" && usbSel.key === d.instance;
      const bad = !!d.problem;
      const coms = comMap.get((d.vid || "") + ":" + (d.pid || ""));
      row.className = "usbrow" + (sel ? " sel" : "") + (bad ? " problem" : "");
      row.dataset.usbCat = usbPrimaryCategory(d, coms);
      row.title = d.instance;
      const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = d.name || d.instance;
      const id = document.createElement("span"); id.className = "id";
      id.textContent = (d.vid || "----") + ":" + (d.pid || "----");
      row.append(nm, id);
      for (const tagInfo of usbKindTags(d, coms)) {
        const tag = document.createElement("span");
        tag.className = "tag " + tagInfo.cls;
        tag.textContent = tagInfo.text;
        row.appendChild(tag);
      }
      if (bad) {
        const tag = document.createElement("span");
        tag.className = "tag bad";
        tag.textContent = usbProblemText(d.problem);
        row.appendChild(tag);
      }
      row.onclick = () => { usbSel = { kind: "dev", key: d.instance }; usbRenderList(); };
      box.appendChild(row);
    }
    box.scrollTop = keepTop;
  }

  function usbRenderAll() {
    usbRenderList();
    usbCapFillTargets();
    usbRenderSummary();
  }

  let usbCapInit = false;
  let usbCapRunning = false;
  let usbCapStopTimer = null;
  let usbCapSeq = 0;
  let usbCapFilter = "";
  let usbCapFull = localStorage.getItem("kdock_usb_full_data") === "1";
  let usbCapDevices = [];
  const usbCapRecords = [];
  const USB_CAP_MAX = 50000;

  function usbCapState(kind, text) {
    const n = $("usb-cap-state");
    if (!n) return;
    n.textContent = text || "";
    n.style.color = kind === "on" ? "hsl(var(--success))" : kind === "bad" ? "hsl(var(--destructive))" : "";
  }

  function usbCapTargets() {
    const out = [];
    for (const h of ((usbData && usbData.hubs) || [])) {
      for (const p of (h.ports || [])) {
        if (!p.addr) continue;
        const dev = ((usbData.devices || []).find((d) => d.vid === p.vid && d.pid === p.pid));
        const sp = ((usbData.serial || []).find((x) => x.vid === p.vid && x.pid === p.pid));
        out.push({ addr: p.addr, vid: p.vid, pid: p.pid, name: dev ? dev.name : "", com: sp ? sp.port : "" });
      }
    }
    return out;
  }

  function usbCapFillTargets() {
    const sel = $("usb-cap-target");
    if (!sel) return;
    const cur = sel.value;
    sel.textContent = "";
    const all = document.createElement("option");
    all.value = ""; all.textContent = T("全部设备"); sel.appendChild(all);
    for (const t of usbCapTargets()) {
      const o = document.createElement("option");
      o.value = String(t.addr);
      o.textContent = T("地址") + " " + t.addr + " · " + t.vid + ":" + t.pid
        + (t.com ? " · " + t.com : "") + (t.name ? " · " + t.name : "");
      sel.appendChild(o);
    }
    const com = [...sel.options].find((o) => /COM\d+/.test(o.textContent));
    if (cur && [...sel.options].some((o) => o.value === cur)) sel.value = cur;
    else if (com) sel.value = com.value;
  }

  function usbTraceMark(text) {
    const box = $("usb-trace");
    if (!box) return;
    const row = document.createElement("div");
    row.className = "trmark";
    row.textContent = text;
    box.appendChild(row);
    if ($("usb-autoscroll") && $("usb-autoscroll").checked) box.scrollTop = box.scrollHeight;
  }

  function usbHexStr(u8, max) {
    const n = Math.min(u8.length, max);
    const parts = new Array(n);
    for (let i = 0; i < n; i++) parts[i] = u8[i].toString(16).padStart(2, "0");
    let s = parts.join(" ");
    if (u8.length > n) s += " … (+" + (u8.length - n) + ")";
    return s;
  }

  function usbAsciiStr(u8, max) {
    const n = Math.min(u8.length, max);
    const parts = new Array(n);
    for (let i = 0; i < n; i++) parts[i] = (u8[i] >= 32 && u8[i] < 127) ? String.fromCharCode(u8[i]) : ".";
    return parts.join("");
  }

  function usbCapTime(us) {
    const d = new Date(Math.floor(us / 1000));
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    const ms = String(Math.floor((us % 1000000) / 1000)).padStart(3, "0");
    return hh + ":" + mm + ":" + ss + "." + ms;
  }

  function usbCapRow(r) {
    const row = document.createElement("div");
    row.className = "trrow cap " + (r.dir === "IN" ? "in" : "out") + (usbCapFilter ? "" : " all-dev");
    const u8 = Uint8Array.from(atob(r.data || ""), (c) => c.charCodeAt(0));
    const no = document.createElement("span"); no.className = "no"; no.textContent = r.n == null ? "" : r.n;
    const t = document.createElement("span"); t.className = "t"; t.textContent = usbCapTime(r.t);
    const epAddr = parseInt(r.ep, 16);
    const epNo = Number.isFinite(epAddr) ? (epAddr & 0x0F) : r.ep;
    const ep = document.createElement("span"); ep.className = "ep"; ep.textContent = "EP" + epNo;
    ep.title = T("端点") + " " + r.ep;
    const ty = document.createElement("span"); ty.className = "ty"; ty.textContent = r.dir;
    ty.title = ({ ctl: "Control", bulk: "Bulk", int: "Interrupt", iso: "Isochronous" }[r.xfer] || r.xfer) + " " + r.dir;
    const st = document.createElement("span"); st.className = "st" + (r.status ? " bad" : "");
    st.textContent = r.status ? "✕" : "✓";
    st.title = r.status ? T("传输失败") + " · status 0x" + r.status.toString(16).toUpperCase() : T("传输成功") + " · status 0";
    const limit = usbCapFull ? Infinity : 128;
    const h = document.createElement("span"); h.className = "h"; h.textContent = usbHexStr(u8, limit);
    const a = document.createElement("span"); a.className = "a";
    if (r.setup) {
      a.textContent = r.setup.type + " " + r.setup.dir
        + " bm=" + r.setup.bmRequestType + " bReq=" + r.setup.bRequest
        + " wV=" + r.setup.wValue + " wI=" + r.setup.wIndex + " wL=" + r.setup.wLength;
    } else {
      a.textContent = usbAsciiStr(u8, limit);
    }
    row.title = T("总线") + " " + r.bus + " · " + T("设备") + " " + r.dev + " · " + T("端点") + " " + r.ep
      + " · " + (r.xfer || "") + " " + r.dir
      + (r.status ? " · status 0x" + r.status.toString(16).toUpperCase() : " · status 0");
    if (usbCapFilter) {
      row.append(no, t, ep, ty, st, h, a);
    } else {
      const dev = document.createElement("span"); dev.className = "dev"; dev.textContent = r.bus + "." + r.dev;
      row.append(no, t, dev, ep, ty, st, h, a);
    }
    return row;
  }

  function usbCapAddMany(list) {
    if (!list || !list.length) return;
    for (const r of list) { if (r.n == null) r.n = ++usbCapSeq; usbCapRecords.push(r); }
    if (usbCapRecords.length > USB_CAP_MAX) usbCapRecords.splice(0, usbCapRecords.length - USB_CAP_MAX);
    const box = $("usb-trace");
    if (!box) return;
    const onlyCtl = $("usb-ctl-only") && $("usb-ctl-only").checked;
    const frag = document.createDocumentFragment();
    for (const r of list) {
      if (onlyCtl && r.xfer !== "ctl") continue;
      frag.appendChild(usbCapRow(r));
    }
    box.appendChild(frag);
    while (box.children.length > 2000) box.firstChild.remove();
    if ($("usb-autoscroll") && $("usb-autoscroll").checked) box.scrollTop = box.scrollHeight;
    updateUsbPktCount();
  }

  function usbCapRedraw() {
    const box = $("usb-trace");
    if (!box) return;
    box.textContent = "";
    const onlyCtl = $("usb-ctl-only") && $("usb-ctl-only").checked;
    const list = usbCapRecords.filter((r) => !onlyCtl || r.xfer === "ctl");
    for (const r of list.slice(-2000)) box.appendChild(usbCapRow(r));
    if ($("usb-autoscroll") && $("usb-autoscroll").checked) box.scrollTop = box.scrollHeight;
  }

  async function usbCapInfo() {
    setMonAction("usb-cap-action", null);
    try {
      const d = await invoke("usbpcap_info");
      usbCapDevices = d.devices || [];
      if (!d.commandInstalled && !d.installed) {
        usbCapState("bad", T("未安装 USBPcap"));
        setMonAction("usb-cap-action", T("前往环境配置"), () => openEnvWithQuery("USBPcap"));
        if ($("usb-cap-start")) $("usb-cap-start").disabled = true;
        return;
      }
      if (!d.driverReady && d.driverState === "missing") {
        usbCapState("bad", T("已安装 · 需要重启一次"));
        if ($("usb-cap-start")) $("usb-cap-start").disabled = true;
        return;
      }
      if (!d.driverReady) {
        usbCapState("bad", T("USBPcap 驱动状态未知，请重新插拔设备或重启电脑"));
        setMonAction("usb-cap-action", T("重试"), () => usbCapInfo());
        if ($("usb-cap-start")) $("usb-cap-start").disabled = true;
        return;
      }
      if (!usbCapDevices.length) {
        usbCapState("bad", T("没有可用的根 Hub"));
        setMonAction("usb-cap-action", T("重试"), () => usbCapInfo());
        if ($("usb-cap-start")) $("usb-cap-start").disabled = true;
        return;
      }
      if ($("usb-cap-start")) $("usb-cap-start").disabled = false;
      usbCapState("off", d.driverState === "elevation-required"
        ? T("已就绪（开始抓包时会请求管理员权限）")
        : T("已就绪"));
    } catch (e) {
      usbCapState("bad", String(e && e.message ? e.message : e));
      setMonAction("usb-cap-action", T("重试"), () => usbCapInfo());
      if ($("usb-cap-start")) $("usb-cap-start").disabled = true;
    }
  }

  const listenerUnlistens = new Map();
  let listenersReady = false;
  let listenerPromise = null;
  let netRunning = false;
  const listenerSpecs = [
    ["usb://cap", (ev) => {
      const list = (ev.payload && ev.payload.records) || [];
      usbCapAddMany(list);
    }],
    ["usb://cap-end", (ev) => {
      if (usbCapStopTimer) clearTimeout(usbCapStopTimer);
      usbCapStopTimer = null;
      usbCapRunning = false;
      if ($("usb-cap-start")) $("usb-cap-start").disabled = !usbCapDevices.length;
      const err = ev.payload && ev.payload.error;
      if (err) {
        usbCapState("bad", String(err));
        toast(String(err));
      } else {
        usbCapState("off", T("已停止 · {n} 条").replace("{n}", usbCapRecords.length));
      }
    }],
    ["net://cap", (ev) => {
      const r = ev.payload && ev.payload.record;
      if (r && (netRunning || netOpening)) netAdd(r);
    }],
    ["net://cap-end", () => {
      if (!netRunning && !netOpening) return;
      netOpening = false;
      netRevision++;
      netRunning = false;
      netPending = false;
      netState("off", T("未抓包"));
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
            const un = await listen(evName, handler);
            listenerUnlistens.set(evName, un);
            added.push(evName);
          }
          listenersReady = true;
          return true;
        } catch (err) {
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

  async function usbCapStart() {
    try { await ensureListeners(); } catch (e) { toast(String(e), true); return; }
    const dev = usbCapDevices[0];
    if (!dev) return toast(T("没有可抓包的根 Hub"));
    if (usbCapRunning) return;
    usbCapRunning = true;
    if ($("usb-cap-start")) $("usb-cap-start").disabled = true;
    usbCapState("off", T("正在启动抓包…"));
    try {
      const target = $("usb-cap-target") && $("usb-cap-target").value;
      await invoke("usbpcap_start", { device: dev, devices: target || null });
      if (!usbCapRunning) {
        invoke("usbpcap_stop").catch(() => {});
        return;
      }
      const nextFilter = target || "";
      if (nextFilter !== usbCapFilter) { usbCapFilter = nextFilter; usbCapRedraw(); }
      usbCapState("on", T("抓包中 · 实时"));
      usbTraceMark(T("—— 开始抓包 ") + dev + " ——");
    } catch (e) {
      usbCapRunning = false;
      if ($("usb-cap-start")) $("usb-cap-start").disabled = false;
      usbCapState("bad", String(e && e.message ? e.message : e));
      toast(String(e && e.message ? e.message : e));
    }
  }

  async function usbCapStop() {
    if (!usbCapRunning) return;
    usbCapRunning = false;
    if ($("usb-cap-start")) $("usb-cap-start").disabled = false;
    usbCapState("off", T("正在停止…"));
    if (usbCapStopTimer) clearTimeout(usbCapStopTimer);
    usbCapStopTimer = setTimeout(() => {
      usbCapStopTimer = null;
      usbCapState("bad", T("停止超时（看 %TEMP% 下 kdock-usbpcap-*.err）"));
    }, 10000);
    try { await invoke("usbpcap_stop"); } catch (e) {
      if (usbCapStopTimer) clearTimeout(usbCapStopTimer);
      usbCapStopTimer = null;
      usbCapState("bad", String(e));
    }
    usbTraceMark(T("—— 已停止抓包 ——"));
  }

  function usbCapClear() {
    usbCapRecords.length = 0;
    usbCapSeq = 0;
    const box = $("usb-trace");
    if (box) box.textContent = "";
    updateUsbPktCount();
  }

  async function usbCapSave() {
    if (!usbCapRecords.length) return toast(T("还没有数据"));
    const p = await dlgSave({
      defaultPath: getUsbDefaultSavePath("local"),
      filters: [{ name: T("文本"), extensions: ["txt"] }],
    });
    const path = typeof p === "string" ? p : (p && p.path);
    if (!path) return;
    let out = "KDock USB capture — " + new Date().toLocaleString() + "\n";
    out += "# time            bus.dev ep     type      status data | ascii/setup\n";
    const hexLimit = usbCapFull ? Infinity : 128;
    const asciiLimit = usbCapFull ? Infinity : 256;
    for (const r of usbCapRecords) {
      const u8 = Uint8Array.from(atob(r.data || ""), (c) => c.charCodeAt(0));
      const extra = r.setup
        ? r.setup.type + " " + r.setup.dir + " bm=" + r.setup.bmRequestType + " bReq=" + r.setup.bRequest
          + " wValue=" + r.setup.wValue + " wIndex=" + r.setup.wIndex + " wLength=" + r.setup.wLength
        : usbAsciiStr(u8, asciiLimit);
      out += usbCapTime(r.t) + "  " + (r.bus + "." + r.dev).padEnd(7) + " " + r.ep.padEnd(6) + " "
        + (r.xfer + " " + r.dir).padEnd(9) + " " + (r.status ? "0x" + r.status.toString(16) : "OK").padEnd(6)
        + " " + usbHexStr(u8, hexLimit) + " |" + extra + "|\n";
    }
    try {
      await invoke("file_write_text", { path, content: out });
      setUsbSavePath("local", path);
      renderUsbSavePath();
      toast(T("已保存：") + path);
    } catch (e) { toast(String(e)); }
  }

  let monMode = "local";
  let netInit = false;
  let netSeq = 0;
  const netRecords = [];
  const NET_MAX = 4000;

  let netDevices = [], netRevision = 0, netPending = false, netOpening = false;
  const pane = $("usb-list")?.closest?.('[data-param="usb"]');
  const network = document.createElement("section");
  network.hidden = true;
  const netHeading = document.createElement("div");
  netHeading.className = "cardtitle";
  netHeading.dataset.helpTopic = "help-usb-network";
  const title = document.createElement("span");
  title.className = "help-label";
  netHeading.append(title);
  const summary = document.createElement("p");
  summary.style.overflowWrap = "anywhere";
  const count = document.createElement("p");
  const rescan = document.createElement("button");
  rescan.type = "button";
  rescan.className = "btn small";
  rescan.onclick = () => netInfo();
  network.append(netHeading, summary, count, rescan);
  pane?.append(network);
  function netPanel() {
    const english = document.documentElement.dataset.lang === "en";
    title.textContent = english ? "Network capture" : "网络抓包";
    rescan.textContent = english ? "Refresh interfaces" : "刷新网卡";
    const sel = $("net-iface");
    const dev = netDevices.find(d => d.device === sel?.value);
    summary.textContent = [dev?.name || dev?.device, $("net-state")?.textContent].filter(Boolean).join(" · ");
    count.textContent = english ? `${netRecords.length} packets in view · ${netSeq} received` : `当前 ${netRecords.length} 包 · 共收到 ${netSeq} 包`;
    rescan.disabled = netPending || netRunning;
    if (sel) sel.disabled = netPending || netRunning;
    if ($("net-start")) $("net-start").disabled = netPending || netRunning || !captureInterface(sel?.value, netDevices);
    if ($("net-stop")) $("net-stop").disabled = netPending || !netRunning;
  }
  if ($("net-iface")) $("net-iface").onchange = netPanel;

  function netState(kind, text) {
    const n = $("net-state");
    if (!n) return;
    n.textContent = text || "";
    n.style.color = kind === "on" ? "hsl(var(--success))" : kind === "bad" ? "hsl(var(--destructive))" : "";
    netPanel();
  }

  function netRow(r) {
    const row = document.createElement("div");
    row.className = "trrow net";
    const no = document.createElement("span"); no.className = "no"; no.textContent = r.n == null ? "" : r.n;
    const t = document.createElement("span"); t.className = "t"; t.textContent = usbCapTime(r.t);
    const src = document.createElement("span"); src.className = "src"; src.textContent = r.src || "";
    const dst = document.createElement("span"); dst.className = "dst"; dst.textContent = r.dst || "";
    const proto = document.createElement("span"); proto.className = "proto"; proto.textContent = r.proto || "";
    const len = document.createElement("span"); len.className = "len"; len.textContent = r.len || "";
    const info = document.createElement("span"); info.className = "info"; info.textContent = r.info || "";
    row.append(no, t, src, dst, proto, len, info);
    return row;
  }

  function netAdd(r) {
    r.n = ++netSeq;
    netRecords.push(r);
    if (netRecords.length > NET_MAX) netRecords.shift();
    if (!network.hidden && !netPanel.frame) {
      netPanel.frame = requestAnimationFrame(() => { netPanel.frame = 0; netPanel(); });
    }
    const box = $("net-trace");
    if (!box) return;
    box.appendChild(netRow(r));
    while (box.children.length > NET_MAX) box.firstChild.remove();
    if ($("usb-autoscroll") && $("usb-autoscroll").checked) box.scrollTop = box.scrollHeight;
    updateUsbPktCount();
  }

  function netClear() {
    netRecords.length = 0;
    netSeq = 0;
    netPanel();
    const box = $("net-trace");
    if (box) box.textContent = "";
    updateUsbPktCount();
  }

  function netSave() {
    if (!netRecords.length) return toast(T("还没有数据"));
    dlgSave({
      defaultPath: getUsbDefaultSavePath("net"),
      filters: [{ name: T("文本"), extensions: ["txt"] }],
    }).then(async (p) => {
      const path = typeof p === "string" ? p : (p && p.path);
      if (!path) return;
      let out = "KDock network capture — " + new Date().toLocaleString() + "\n";
      out += "# time            src                          dst                          proto   len  info\n";
      for (const r of netRecords) {
        out += usbCapTime(r.t) + "  " + String(r.src || "").padEnd(28) + " " + String(r.dst || "").padEnd(28)
          + " " + String(r.proto || "").padEnd(7) + " " + String(r.len || "").padStart(5) + "  " + (r.info || "") + "\n";
      }
      try {
        await invoke("file_write_text", { path, content: out });
        setUsbSavePath("net", path);
        renderUsbSavePath();
        toast(T("已保存：") + path);
      } catch (e) { toast(String(e)); }
    });
  }

  async function netInfo() {
    const sel = $("net-iface");
    if (!sel || netRunning || netPending) return;
    netPending = true;
    const request = ++netRevision;
    const selected = sel.value;
    netDevices = [];
    netPanel();
    setMonAction("net-action", null);
    try {
      const d = await invoke("tshark_info");
      if (request !== netRevision) return;
      sel.textContent = "";
      if (!d.installed) {
        const o = document.createElement("option"); o.textContent = T("未安装 tshark"); sel.appendChild(o);
        netState("bad", T("未安装 tshark"));
        setMonAction("net-action", T("前往环境配置"), () => openEnvWithQuery("tshark"));
        if ($("net-start")) $("net-start").disabled = true;
        return;
      }
      netDevices = Array.isArray(d.interfaces) ? d.interfaces.filter(dev => captureInterface(dev?.device, [dev])) : [];
      if (!netDevices.length) {
        const o = document.createElement("option"); o.textContent = T("没有网卡"); sel.appendChild(o);
        netState("bad", T("没有网卡"));
        setMonAction("net-action", T("重试"), () => netInfo());
        if ($("net-start")) $("net-start").disabled = true;
        return;
      }
      for (const it of netDevices) {
        const o = document.createElement("option");
        o.value = it.device;
        o.textContent = it.name || it.device;
        sel.appendChild(o);
      }
      if (captureInterface(selected, netDevices)) sel.value = selected;
      netState("off", T("未抓包"));
    } catch (e) {
      if (request !== netRevision) return;
      sel.textContent = "";
      netState("bad", String(e && e.message ? e.message : e));
      setMonAction("net-action", T("重试"), () => netInfo());
    } finally {
      if (request === netRevision) {
        netPending = false;
        netPanel();
      }
    }
  }

  async function netStart() {
    if (netRunning || netPending || monMode !== "net") return;
    const dev = captureInterface($("net-iface")?.value, netDevices);
    if (!dev) return toast(T("没有网卡"), true);
    const request = ++netRevision;
    netPending = true;
    netPanel();
    try {
      await ensureListeners();
      if (request !== netRevision || dev !== $("net-iface").value || monMode !== "net") return;
      netOpening = true;
      await invoke("tshark_start", { iface: dev });
      if (request !== netRevision) return;
      netRunning = true;
      netState("on", T("抓包中"));
    } catch (e) {
      if (request !== netRevision) return;
      netState("bad", String(e?.message || e));
      toast(String(e?.message || e), true);
    } finally {
      if (request === netRevision) {
        netPending = false;
        netOpening = false;
        netPanel();
      }
    }
  }

  async function netStop() {
    if (!netRunning || netPending) return;
    const request = ++netRevision;
    netPending = true;
    netPanel();
    try {
      await invoke("tshark_stop");
      if (request !== netRevision) return;
      // The reader emits one untagged cap-end after its final packet. Keep
      // the start gate closed until that event, even if stop returned first.
      netState("off", document.documentElement.dataset.lang === "en" ? "Stopping…" : "正在停止…");
    } catch (e) {
      if (request !== netRevision) return;
      netPending = false;
      netState("bad", String(e?.message || e));
    }
  }

  function monSetMode(m) {
    monMode = m === "net" ? "net" : "local";
    if ($("usb-local-bar")) $("usb-local-bar").hidden = monMode !== "local";
    if ($("net-bar")) $("net-bar").hidden = monMode !== "net";
    if ($("usb-trace")) $("usb-trace").hidden = monMode !== "local";
    if ($("net-trace")) $("net-trace").hidden = monMode !== "net";
    if ($("usb-cap-state")) $("usb-cap-state").hidden = monMode !== "local";
    if ($("usb-cap-action") && monMode !== "local") $("usb-cap-action").hidden = true;
    if ($("net-state")) $("net-state").hidden = monMode !== "net";
    if ($("net-action") && monMode !== "net") $("net-action").hidden = true;
    if ($("net-hint")) $("net-hint").hidden = monMode !== "net";
    network.hidden = monMode !== "net";
    if (pane) for (const child of pane.children) {
      if (child !== network) child.hidden = monMode === "net";
    }
    if (usbStatusNoteEl) {
      usbStatusNoteEl.textContent = monMode === "net"
        ? pickUsb("网络抓包（tshark）", "Network capture (tshark)")
        : pickUsb("本机 USB 抓包（USBPcap）", "Local USB capture (USBPcap)");
    }
    updateUsbPktCount();
    renderUsbSavePath();
    if (monMode === "net") netPanel();
    if (monMode === "net" && !netInit) { netInit = true; netInfo(); }
  }

  function usbOnShow() {
    void ensureListeners().catch(() => {});
    if (!usbData) usbRefresh();
    if (!usbCapInit) { usbCapInit = true; usbCapInfo(); }
    if (usbAutoTimer) clearInterval(usbAutoTimer);
    usbAutoTimer = setInterval(() => {
      if (document.hidden || document.documentElement.dataset.tab !== "usb") return;
      const auto = $("usb-auto");
      if (auto && !auto.checked) return;
      usbRefresh();
    }, 3000);
  }

  // Bind DOM once on creation
  if ($("usb-rescan2")) $("usb-rescan2").onclick = () => usbRefresh();
  if ($("usb-elev2")) $("usb-elev2").onclick = () => usbElevate();
  if ($("usb-cap-start")) $("usb-cap-start").onclick = () => usbCapStart();
  if ($("usb-cap-stop")) $("usb-cap-stop").onclick = () => usbCapStop();
  if ($("usb-ctl-only")) $("usb-ctl-only").onchange = () => usbCapRedraw();
  const fullData = $("usb-full-data");
  if (fullData) {
    fullData.checked = usbCapFull;
    fullData.onchange = () => {
      usbCapFull = fullData.checked;
      localStorage.setItem("kdock_usb_full_data", usbCapFull ? "1" : "0");
      usbCapRedraw();
    };
  }
  if ($("usb-trace-clear")) $("usb-trace-clear").onclick = () => (monMode === "net" ? netClear() : usbCapClear());
  if ($("usb-trace-save")) $("usb-trace-save").onclick = () => (monMode === "net" ? netSave() : usbCapSave());
  if ($("net-start")) $("net-start").onclick = () => netStart();
  if ($("net-stop")) $("net-stop").onclick = () => netStop();
  document.querySelectorAll("#mon-mode input").forEach((i) => { i.onchange = () => monSetMode(i.value); });
  for (const id of ["usb-trace", "net-trace"]) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener("wheel", (e) => {
      const chk = $("usb-autoscroll");
      if (!chk) return;
      if (e.deltaY < 0 && chk.checked) chk.checked = false;
      else if (e.deltaY > 0 && !chk.checked && el.scrollTop + el.clientHeight >= el.scrollHeight - 40) chk.checked = true;
    }, { passive: true });
  }
  mountUsbWorkbench();
  monSetMode("local");

  return {
    onShow() {
      renderUsbSavePath();
      usbOnShow();
    },
    onLangChange() {
      if (usbData) usbRenderAll();
      renderUsbSavePath();
      syncUsbAdminFooter();
      updateUsbPktCount();
      if (usbStatusNoteEl) {
        usbStatusNoteEl.textContent = monMode === "net"
          ? pickUsb("网络抓包（tshark）", "Network capture (tshark)")
          : pickUsb("本机 USB 抓包（USBPcap）", "Local USB capture (USBPcap)");
      }
      netPanel();
    },
    renderAll: usbRenderAll,
    refresh: usbRefresh,
    timer: () => usbAutoTimer,
  };
}
