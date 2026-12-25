// REQ-13: Lazy Android ADB Device Explorer, APK Context Menu & Collapsible Bottom Dock.
// Imported lazily when the ADB page is opened so initial bundle stays strictly <= 645 kB.
import { createBottomDock, createPanelRegistry } from "./workbench-dock.js";
import { positionViewportOverlay } from "./viewport-overlay.js";
import { assertAdbResult } from "./adb-pages.js";
import "./styles/adb-page.css";

/** Normalize a POSIX device path without stripping internal spaces in file/folder names. */
export function normalizeDevicePath(raw) {
  const s = String(raw ?? "");
  if (!s.trim()) return "/sdcard";
  const withSlash = s.startsWith("/") ? s : "/" + s;
  const parts = [];
  for (const seg of withSlash.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return "/" + parts.join("/");
}

/** Build breadcrumb segments preserving verbatim segment text (including spaces). */
export function buildBreadcrumbs(path) {
  const norm = normalizeDevicePath(path);
  const crumbs = [{ label: "/", path: "/" }];
  if (norm === "/") return crumbs;
  const parts = norm.slice(1).split("/");
  let acc = "";
  for (const part of parts) {
    acc += "/" + part;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

/** Join parent directory and child name preserving exact spaces. */
export function joinDevicePath(dir, name) {
  const base = normalizeDevicePath(dir);
  const cleanName = String(name ?? "").replace(/^\/+|\/+$/g, "");
  if (!cleanName) return base;
  return base === "/" ? "/" + cleanName : base + "/" + cleanName;
}

/** Return true iff filename/path ends with .apk (case-insensitive). */
export function isApkFile(entryOrPath) {
  const name = typeof entryOrPath === "string"
    ? entryOrPath
    : String(entryOrPath?.name || entryOrPath?.path || "");
  if (typeof entryOrPath === "object" && entryOrPath?.type === "dir") return false;
  return /\.apk$/i.test(name.trim());
}

/**
 * Pure context-menu item builder for Device Explorer & Installed Packages.
 * - Non-.apk files MUST NOT expose an enabled "install" action.
 * - Folder entries expose upload, mkdir, copyPath, delete (empty dir).
 * - Package entries expose uninstall (double confirm) and copyPackage.
 */
export function buildAdbContextMenuItems(target, { kind = "entry", english = false } = {}) {
  const tr = (zh, en) => (english ? en : zh);
  if (kind === "package") {
    return [
      { id: "copy-pkg", label: tr("复制包名", "Copy package name"), danger: false },
      { id: "sep-1", separator: true },
      { id: "uninstall-pkg", label: tr("卸载应用…", "Uninstall app…"), danger: true },
    ];
  }
  if (!target || kind === "background") {
    return [
      { id: "upload-here", label: tr("上传本机文件到当前目录 (Push)…", "Upload local file here (Push)…"), danger: false },
      { id: "mkdir", label: tr("新建文件夹…", "New folder…"), danger: false },
      { id: "copy-dir-path", label: tr("复制当前目录路径", "Copy current directory path"), danger: false },
      { id: "refresh", label: tr("刷新目录", "Refresh directory"), danger: false },
    ];
  }
  if (target.type === "dir") {
    return [
      { id: "open-dir", label: tr("打开目录", "Open folder"), danger: false },
      { id: "upload-to-dir", label: tr("上传本机文件到此文件夹 (Push)…", "Upload local file into folder (Push)…"), danger: false },
      { id: "mkdir-in-dir", label: tr("在此文件夹中新建文件夹…", "New folder inside…"), danger: false },
      { id: "copy-path", label: tr("复制路径", "Copy path"), danger: false },
      { id: "sep-dir", separator: true },
      { id: "delete-entry", label: tr("删除空文件夹…", "Delete empty folder…"), danger: true },
    ];
  }
  const items = [];
  if (isApkFile(target)) {
    items.push(
      { id: "install-device-apk", label: tr("安装 APK（覆盖安装）", "Install APK (reinstall)"), danger: false },
      { id: "sep-apk", separator: true },
    );
  }
  items.push(
    { id: "pull-entry", label: tr("拉取到本机 (Pull)…", "Pull to computer…"), danger: false },
    { id: "copy-path", label: tr("复制路径", "Copy path"), danger: false },
    { id: "sep-file", separator: true },
    { id: "delete-entry", label: tr("删除文件…", "Delete file…"), danger: true },
  );
  return items;
}

/**
 * Pure state/concurrency coordinator for Device Explorer & Packages:
 * - Prevents slow device A response from overwriting fast device B.
 * - Captures device+generation snapshot for menus/confirmations so switching device cancels pending actions.
 * - Preserves current directory path on same-device refresh; resets to /sdcard on real device switch.
 */
export function createAdbExplorerCoordinator() {
  let activeSerial = "";
  let deviceGen = 0;
  let listReqGen = 0;
  let pkgReqGen = 0;
  let currentPath = "/sdcard";
  let entries = [];
  let packages = [];

  function setDevice(serial) {
    const next = String(serial || "");
    const changed = next !== activeSerial;
    if (changed) {
      activeSerial = next;
      deviceGen += 1;
      listReqGen += 1;
      pkgReqGen += 1;
      entries = [];
      packages = [];
      currentPath = "/sdcard";
    }
    return { serial: activeSerial, gen: deviceGen, changed };
  }

  function snapshot() {
    return { serial: activeSerial, gen: deviceGen, path: currentPath };
  }

  function isSnapshotValid(snap) {
    return !!snap && !!snap.serial && snap.serial === activeSerial && snap.gen === deviceGen;
  }

  function beginList(path) {
    const targetPath = normalizeDevicePath(path || currentPath);
    const reqGen = ++listReqGen;
    const reqSerial = activeSerial;
    const reqDeviceGen = deviceGen;
    return {
      path: targetPath,
      serial: reqSerial,
      reqGen,
      commit(nextEntries) {
        if (reqGen !== listReqGen || reqSerial !== activeSerial || reqDeviceGen !== deviceGen) {
          return false;
        }
        currentPath = targetPath;
        entries = Array.isArray(nextEntries) ? nextEntries.slice() : [];
        return true;
      },
      isCurrent() {
        return reqGen === listReqGen && reqSerial === activeSerial && reqDeviceGen === deviceGen;
      },
    };
  }

  function beginPackages() {
    const reqGen = ++pkgReqGen;
    const reqSerial = activeSerial;
    const reqDeviceGen = deviceGen;
    return {
      serial: reqSerial,
      reqGen,
      commit(nextPkgs) {
        if (reqGen !== pkgReqGen || reqSerial !== activeSerial || reqDeviceGen !== deviceGen) {
          return false;
        }
        packages = Array.isArray(nextPkgs) ? nextPkgs.slice() : [];
        return true;
      },
      isCurrent() {
        return reqGen === pkgReqGen && reqSerial === activeSerial && reqDeviceGen === deviceGen;
      },
    };
  }

  return {
    setDevice,
    snapshot,
    isSnapshotValid,
    beginList,
    beginPackages,
    getState: () => ({
      serial: activeSerial,
      gen: deviceGen,
      path: currentPath,
      entries: entries.slice(),
      packages: packages.slice(),
    }),
  };
}

function formatBytes(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return "-";
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatMtime(sec) {
  const num = Number(sec);
  if (!Number.isFinite(num) || num <= 0) return "-";
  const d = new Date(num * 1000);
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const ADB_QUICK_CMDS = [
  ["型号", "Model", "getprop ro.product.model"],
  ["安卓版本", "Android Version", "getprop ro.build.version.release"],
  ["分辨率", "Screen Size", "wm size"],
  ["电量", "Battery", "dumpsys battery | grep -E 'level|status'"],
  ["存储占用", "Storage", "df -h /data"],
  ["内存", "Memory", "cat /proc/meminfo | head -n 3"],
  ["IP 地址", "IP Address", "ip addr show | grep -E 'inet '"],
  ["日志(60行)", "Logcat (60)", "logcat -d -t 60"],
  ["进程列表", "Processes", "ps -A | head -n 25"],
  ["重启设备", "Reboot", "reboot"],
];

let mountedInstance = null;

export function mountAdbWorkbench({
  invoke,
  dlgOpen,
  dlgSave,
  dialog,
  ask,
  toast,
  log,
  getSerial,
  isReady,
  syncControls,
  english = () => document.documentElement.dataset.lang === "en",
}) {
  if (mountedInstance) return mountedInstance;
  const $ = (id) => document.getElementById(id);
  const tr = (zh, en) => (english() ? en : zh);
  const coord = createAdbExplorerCoordinator();
  let selectedEntry = null;
  let selectedPkg = "";
  let activeSubtab = "files";
  let menuEl = null;
  let menuCleanup = null;
  let logObserver = null;
  let dock = null;
  let dockBarEl = null;
  let dockToggleBtn = null;
  let shellRefs = null;
  let auxRefs = null;

  const ensureMenu = () => {
    if (menuEl && menuEl.isConnected) return menuEl;
    menuEl = document.createElement("div");
    menuEl.id = "adb-exp-menu";
    menuEl.className = "adb-ctxmenu";
    menuEl.setAttribute("role", "menu");
    menuEl.hidden = true;
    document.body.appendChild(menuEl);
    return menuEl;
  };

  const closeMenu = () => {
    if (menuEl) {
      menuEl.hidden = true;
      menuEl.textContent = "";
    }
    if (menuCleanup) {
      menuCleanup();
      menuCleanup = null;
    }
  };

  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(String(text));
      toast(tr("已复制：", "Copied: ") + text);
    } catch (_) {
      toast(tr("复制失败", "Copy failed"), true);
    }
  };

  const syncDockVisibility = (adbPage) => {
    const dockHost = $("adb-bottom-dock");
    if (!dockHost) return;
    // Avoid duplicating the full-page logs view when on the dedicated "logs" tab.
    dockHost.hidden = adbPage === "logs";
  };

  const mirrorLogIntoDock = () => {
    const src = $("adb-log");
    const dst = $("adb-dock-log");
    if (src && dst) {
      dst.textContent = src.textContent;
      dst.scrollTop = dst.scrollHeight;
    }
  };

  const populateQuickSelect = (sel) => {
    if (!sel) return;
    sel.textContent = "";
    const opt0 = document.createElement("option");
    opt0.value = "";
    opt0.textContent = tr("常用命令…", "Quick commands…");
    sel.appendChild(opt0);
    for (const [zh, enName, cmd] of ADB_QUICK_CMDS) {
      const o = document.createElement("option");
      o.value = cmd;
      o.textContent = english() ? enName : zh;
      sel.appendChild(o);
    }
  };

  // Mount collapsible bottom dock via workbench-dock.js (zero innerHTML)
  const dockHost = $("adb-bottom-dock");
  if (dockHost) {
    const registry = createPanelRegistry();
    const wrap = document.createElement("div");
    wrap.className = "wb-dock";
    wrap.dataset.open = "0";
    const bar = document.createElement("div");
    bar.className = "wb-dock-bar";
    bar.setAttribute("role", "tablist");
    dockBarEl = bar;
    const body = document.createElement("div");
    body.className = "wb-dock-body";
    body.hidden = true;

    const buildShellPanel = (panel) => {
      panel.className = "wb-dock-panel adb-dock-panel";
      const row = document.createElement("div");
      row.className = "trow";
      const lbl = document.createElement("span");
      lbl.className = "lb";
      lbl.textContent = tr("快捷命令", "Quick Shell");
      const sel = document.createElement("select");
      sel.id = "adb-dock-quick";
      sel.className = "tight";
      sel.setAttribute("aria-label", tr("预设命令", "Preset command"));
      populateQuickSelect(sel);
      const cmdInput = document.createElement("input");
      cmdInput.id = "adb-dock-cmd";
      cmdInput.className = "grow";
      cmdInput.placeholder = "getprop ro.product.model / ls -la /sdcard";
      const runBtn = document.createElement("button");
      runBtn.id = "adb-dock-run";
      runBtn.type = "button";
      runBtn.className = "btn small primary";
      runBtn.textContent = tr("执行", "Run");
      const clrBtn = document.createElement("button");
      clrBtn.id = "adb-dock-clear";
      clrBtn.type = "button";
      clrBtn.className = "btn small";
      clrBtn.textContent = tr("清空", "Clear");
      row.append(lbl, sel, cmdInput, runBtn, clrBtn);

      const pre = document.createElement("pre");
      pre.id = "adb-dock-log";
      pre.className = "adb-dock-log";
      panel.append(row, pre);

      sel.onchange = () => {
        if (!sel.value) return;
        cmdInput.value = sel.value;
        sel.value = "";
        cmdInput.focus();
      };
      const runCmd = () => {
        const cmd = cmdInput.value.trim();
        if (!cmd) return;
        const mainCmd = $("adb-cmd");
        const mainRun = $("adb-run");
        if (mainCmd && mainRun) {
          mainCmd.value = cmd;
          mainRun.click();
        }
      };
      runBtn.onclick = runCmd;
      cmdInput.onkeydown = (e) => {
        if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") runCmd();
      };
      clrBtn.onclick = () => {
        const mainLog = $("adb-log");
        if (mainLog) mainLog.textContent = "";
        mirrorLogIntoDock();
      };
      shellRefs = { lbl, sel, runBtn, clrBtn };
      mirrorLogIntoDock();
    };

    const buildAuxPanel = (panel) => {
      panel.className = "wb-dock-panel adb-dock-panel";
      const row = document.createElement("div");
      row.className = "trow";
      const shotBtn = document.createElement("button");
      shotBtn.id = "adb-dock-shot";
      shotBtn.type = "button";
      shotBtn.className = "btn small";
      shotBtn.textContent = tr("截图存盘", "Save Screenshot");
      shotBtn.onclick = () => $("adb-shot-save")?.click();
      const refFilesBtn = document.createElement("button");
      refFilesBtn.id = "adb-dock-refresh-files";
      refFilesBtn.type = "button";
      refFilesBtn.className = "btn small";
      refFilesBtn.textContent = tr("刷新当前目录", "Refresh Folder");
      refFilesBtn.onclick = () => void loadDirectory(coord.getState().path);
      const refPkgsBtn = document.createElement("button");
      refPkgsBtn.id = "adb-dock-refresh-pkgs";
      refPkgsBtn.type = "button";
      refPkgsBtn.className = "btn small";
      refPkgsBtn.textContent = tr("刷新已安装应用", "Refresh Apps");
      refPkgsBtn.onclick = () => void loadPackages();
      const spacer = document.createElement("span");
      spacer.className = "grow";
      const tip = document.createElement("span");
      tip.className = "lb";
      tip.textContent = tr("所有文件与 APK 操作均可直接在列表右键执行。", "Right-click any file, folder, or package for actions.");
      row.append(shotBtn, refFilesBtn, refPkgsBtn, spacer, tip);
      panel.appendChild(row);
      auxRefs = { shotBtn, refFilesBtn, refPkgsBtn, tip };
    };

    const tabDefs = [
      { id: "shell", label: () => tr("命令与日志", "Shell & Logs"), render: buildShellPanel },
      { id: "aux", label: () => tr("辅助操作", "Auxiliary"), render: buildAuxPanel },
    ];

    for (const def of tabDefs) {
      registry.register(def.id, {
        label: def.label(),
        createInstance() {
          const el = document.createElement("div");
          def.render(el);
          return { el };
        },
        mount(container, st) {
          container.replaceChildren(st.el);
          if (def.id === "shell") mirrorLogIntoDock();
        },
        unmount(_container, st) {
          st.el.remove();
        },
      });
    }

    const syncBar = () => {
      const st = dock.getState();
      const isOpen = !st.collapsed && !!st.activeId;
      wrap.dataset.open = isOpen ? "1" : "0";
      for (const b of bar.querySelectorAll(".wb-dock-tab")) {
        const on = isOpen && b.dataset.dockTab === st.activeId;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", String(on));
      }
      toggleBtn.textContent = isOpen ? "▾" : "▴";
    };

    dock = createBottomDock({
      id: "adb-dock",
      registry,
      storageKey: "kdock_adb_dock_tab",
      defaultCollapsed: true,
      onStateChange: syncBar,
    });

    for (const def of tabDefs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "wb-dock-tab";
      btn.dataset.dockTab = def.id;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", "false");
      btn.textContent = def.label();
      btn.onclick = () => {
        const st = dock.getState();
        if (!st.collapsed && st.activeId === def.id) dock.setCollapsed(true, { animate: false });
        else dock.openPanel(def.id);
      };
      bar.appendChild(btn);
    }
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "wb-dock-toggle";
    toggleBtn.title = tr("展开 / 收起底栏", "Toggle bottom dock");
    toggleBtn.onclick = () => {
      const st = dock.getState();
      if (!st.collapsed && st.activeId) dock.setCollapsed(true, { animate: false });
      else dock.openPanel(st.activeId || "shell");
    };
    dockToggleBtn = toggleBtn;
    bar.appendChild(toggleBtn);
    wrap.append(bar, body);
    dockHost.replaceChildren(wrap);
    dock.bindBody(body);
    syncBar();
  }

  // Observe #adb-log mutations to keep bottom dock log mirrored cleanly
  const mainLogEl = $("adb-log");
  if (mainLogEl && typeof MutationObserver === "function") {
    logObserver = new MutationObserver(() => mirrorLogIntoDock());
    logObserver.observe(mainLogEl, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  }

  function renderBreadcrumbs() {
    const box = $("adb-exp-crumbs");
    const input = $("adb-exp-path");
    const path = coord.getState().path;
    if (input && document.activeElement !== input) input.value = path;
    if (!box) return;
    box.textContent = "";
    const crumbs = buildBreadcrumbs(path);
    crumbs.forEach((c, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span");
        sep.className = "adb-crumb-sep";
        sep.textContent = "›";
        box.appendChild(sep);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "adb-crumb-btn" + (idx === crumbs.length - 1 ? " is-current" : "");
      btn.textContent = c.label;
      btn.title = c.path;
      btn.dataset.path = c.path;
      btn.onclick = () => void loadDirectory(c.path);
      box.appendChild(btn);
    });
  }

  function updateStatusLine(msg) {
    const el = $("adb-exp-status-text");
    if (el) el.textContent = msg;
    const pullBtn = $("adb-pull");
    if (pullBtn) {
      pullBtn.disabled = !isReady() || !selectedEntry || selectedEntry.type === "dir";
    }
  }

  function renderEntries({ loading = false, error = "" } = {}) {
    renderBreadcrumbs();
    const list = $("adb-exp-list");
    if (!list) return;
    list.textContent = "";
    const st = coord.getState();
    if (!st.serial || !isReady()) {
      const empty = document.createElement("div");
      empty.className = "adb-exp-empty";
      empty.textContent = tr("请先连接并选择一台已授权设备，即可浏览设备文件。", "Connect and select an authorized device to browse files.");
      list.appendChild(empty);
      updateStatusLine(tr("未连接设备", "No active device"));
      return;
    }
    if (loading) {
      const empty = document.createElement("div");
      empty.className = "adb-exp-empty";
      empty.textContent = tr("正在读取目录…", "Loading directory…");
      list.appendChild(empty);
      updateStatusLine(`${st.serial} · ${st.path} · ${tr("加载中…", "Loading…")}`);
      return;
    }
    if (error) {
      const empty = document.createElement("div");
      empty.className = "adb-exp-empty";
      empty.textContent = tr("读取目录失败：", "Failed to list directory: ") + error;
      list.appendChild(empty);
      updateStatusLine(tr("读取失败", "Load failed"));
      return;
    }
    if (!st.entries.length) {
      const empty = document.createElement("div");
      empty.className = "adb-exp-empty";
      empty.textContent = tr("此目录为空（右键可上传文件或新建文件夹）", "Directory is empty (right-click to upload or create folder)");
      list.appendChild(empty);
      updateStatusLine(`${st.serial} · 0 ${tr("项", "items")}`);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const entry of st.entries) {
      const row = document.createElement("div");
      row.className = "adb-exp-row" + (selectedEntry?.path === entry.path ? " is-selected" : "");
      row.dataset.path = entry.path;
      row.dataset.entryType = entry.type;
      row.setAttribute("role", "row");
      row.tabIndex = 0;

      const nameCell = document.createElement("div");
      nameCell.className = "adb-exp-name";
      const ico = document.createElement("span");
      ico.className = "adb-exp-ico";
      ico.textContent = entry.type === "dir" ? "📁" : isApkFile(entry) ? "📦" : entry.type === "symlink" ? "🔗" : "📄";
      const label = document.createElement("span");
      label.className = "adb-exp-label";
      label.textContent = entry.name; // verbatim, preserves spaces!
      label.title = entry.path;
      nameCell.append(ico, label);

      const typeCell = document.createElement("span");
      typeCell.className = "adb-exp-cell";
      typeCell.textContent = entry.type === "dir"
        ? tr("文件夹", "Folder")
        : isApkFile(entry) ? "APK" : entry.type === "symlink" ? tr("链接", "Link") : tr("文件", "File");

      const sizeCell = document.createElement("span");
      sizeCell.className = "adb-exp-cell";
      sizeCell.textContent = entry.type === "dir" ? "-" : formatBytes(entry.size);

      const timeCell = document.createElement("span");
      timeCell.className = "adb-exp-cell";
      timeCell.textContent = formatMtime(entry.mtime);

      row.append(nameCell, typeCell, sizeCell, timeCell);

      row.onclick = () => {
        selectedEntry = entry;
        list.querySelectorAll(".adb-exp-row.is-selected").forEach((n) => n.classList.remove("is-selected"));
        row.classList.add("is-selected");
        updateStatusLine(`${st.serial} · ${entry.path}`);
      };
      row.ondblclick = () => {
        if (entry.type === "dir") void loadDirectory(entry.path);
        else void pullEntry(entry, coord.snapshot());
      };
      row.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        selectedEntry = entry;
        list.querySelectorAll(".adb-exp-row.is-selected").forEach((n) => n.classList.remove("is-selected"));
        row.classList.add("is-selected");
        openContextMenu({ kind: "entry", target: entry, x: e.clientX, y: e.clientY });
      };
      frag.appendChild(row);
    }
    list.appendChild(frag);
    updateStatusLine(`${st.serial} · ${st.entries.length} ${tr("项", "items")}`);
  }

  async function loadDirectory(path) {
    closeMenu();
    const serial = getSerial();
    coord.setDevice(serial);
    if (!serial || !isReady()) {
      selectedEntry = null;
      renderEntries();
      return;
    }
    const req = coord.beginList(path || coord.getState().path);
    selectedEntry = null;
    renderEntries({ loading: true });
    try {
      const list = await invoke("adb_file_list", { serial: req.serial, path: req.path });
      if (!req.commit(list)) return; // Stale device / stale request discarded!
      renderEntries();
    } catch (err) {
      if (!req.isCurrent()) return;
      log(tr("目录读取失败：", "Directory list failed: ") + String(err));
      renderEntries({ error: String(err) });
    }
  }

  function selectPkgRow(pkgName, box, row) {
    selectedPkg = pkgName;
    const pkgInput = $("adb-pkg");
    if (pkgInput) pkgInput.value = pkgName;
    syncControls?.();
    box.querySelectorAll(".adb-pkg-row.is-selected").forEach((n) => n.classList.remove("is-selected"));
    row.classList.add("is-selected");
  }

  function renderPackages({ loading = false, error = "" } = {}) {
    const box = $("adb-pkg-rows");
    if (!box) return;
    box.textContent = "";
    const st = coord.getState();
    if (!st.serial || !isReady()) {
      const empty = document.createElement("div");
      empty.className = "adb-exp-empty";
      empty.textContent = tr("请先连接并选择一台已授权设备，再列出第三方应用。", "Connect and select an authorized device to list apps.");
      box.appendChild(empty);
      return;
    }
    if (loading) {
      const empty = document.createElement("div");
      empty.className = "adb-exp-empty";
      empty.textContent = tr("正在读取已安装应用…", "Loading installed packages…");
      box.appendChild(empty);
      return;
    }
    if (error) {
      const empty = document.createElement("div");
      empty.className = "adb-exp-empty";
      empty.textContent = tr("读取应用列表失败：", "Failed to list packages: ") + error;
      box.appendChild(empty);
      return;
    }
    if (!st.packages.length) {
      const empty = document.createElement("div");
      empty.className = "adb-exp-empty";
      empty.textContent = tr("未匹配到第三方应用（可清空过滤条件后刷新）", "No third-party packages found.");
      box.appendChild(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const pkgName of st.packages) {
      const row = document.createElement("div");
      row.className = "adb-pkg-row" + (selectedPkg === pkgName ? " is-selected" : "");
      row.dataset.pkg = pkgName;
      const ico = document.createElement("span");
      ico.className = "adb-exp-ico";
      ico.textContent = "📦";
      const name = document.createElement("span");
      name.className = "adb-pkg-name";
      name.textContent = pkgName;
      name.title = pkgName;
      row.append(ico, name);
      row.onclick = () => selectPkgRow(pkgName, box, row);
      row.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        selectPkgRow(pkgName, box, row);
        openContextMenu({ kind: "package", target: pkgName, x: e.clientX, y: e.clientY });
      };
      frag.appendChild(row);
    }
    box.appendChild(frag);
  }

  async function loadPackages() {
    closeMenu();
    const serial = getSerial();
    coord.setDevice(serial);
    if (!serial || !isReady()) {
      renderPackages();
      return;
    }
    const filter = ($("adb-pkg")?.value || "").trim();
    const req = coord.beginPackages();
    renderPackages({ loading: true });
    try {
      const list = await invoke("adb_packages", { serial: req.serial, filter });
      if (!req.commit(list)) return;
      renderPackages();
      log(tr(`已刷新第三方应用：${list.length} 个`, `Loaded ${list.length} third-party packages`));
    } catch (err) {
      if (!req.isCurrent()) return;
      log(tr("列包失败：", "List packages failed: ") + String(err));
      renderPackages({ error: String(err) });
    }
  }

  function ensureSnapshot(snap) {
    if (!coord.isSnapshotValid(snap) || !isReady()) {
      const msg = tr("设备已切换或断开，操作已取消。", "Device changed or disconnected. Operation cancelled.");
      log(msg);
      toast(msg, true);
      return false;
    }
    return true;
  }

  async function pushToDir(targetDir, snap) {
    if (!ensureSnapshot(snap)) return;
    const local = await dlgOpen({ title: tr("选择要推送到设备的文件", "Choose local file to upload"), multiple: false, directory: false });
    if (!local) return;
    if (!ensureSnapshot(snap)) return;
    const baseName = String(local).replace(/^.*[\\/]/, "");
    const remote = joinDevicePath(targetDir, baseName);
    log(`push [${snap.serial}] ${local} → ${remote}`);
    try {
      const r = assertAdbResult(await invoke("adb_push", { serial: snap.serial, local: String(local), remote }));
      log(r.text || "ok");
      toast(tr("上传成功：", "Uploaded: ") + remote);
      if (coord.isSnapshotValid(snap)) void loadDirectory(coord.getState().path);
    } catch (err) {
      log(tr("推送失败：", "Push failed: ") + String(err));
      toast(String(err), true);
    }
  }

  async function pullEntry(entry, snap) {
    if (!entry || entry.type === "dir") return;
    if (!ensureSnapshot(snap)) return;
    const saveTo = await dlgSave({ title: tr("拉取文件到本机", "Pull file to computer"), defaultPath: entry.name });
    if (!saveTo) return;
    if (!ensureSnapshot(snap)) return;
    log(`pull [${snap.serial}] ${entry.path} → ${saveTo}`);
    try {
      const r = assertAdbResult(await invoke("adb_pull", { serial: snap.serial, remote: entry.path, saveTo: String(saveTo) }));
      log(`${r.text || "ok"}（${r.bytes ?? 0} B）`);
      toast(tr("拉取成功：", "Pulled: ") + entry.name);
    } catch (err) {
      log(tr("拉取失败：", "Pull failed: ") + String(err));
      toast(String(err), true);
    }
  }

  async function createFolderIn(parentDir, snap) {
    if (!ensureSnapshot(snap)) return;
    const name = await ask(tr("新建文件夹名称", "New folder name"), "", tr("新建文件夹", "New folder"));
    if (name === null) return;
    const clean = String(name).trim();
    if (!clean || clean.includes("/") || clean === "." || clean === "..") {
      toast(tr("文件夹名称无效", "Invalid folder name"), true);
      return;
    }
    if (!ensureSnapshot(snap)) return;
    const fullPath = joinDevicePath(parentDir, clean);
    log(`mkdir [${snap.serial}] ${fullPath}`);
    try {
      await invoke("adb_file_mkdir", { serial: snap.serial, path: fullPath });
      toast(tr("已创建文件夹：", "Created folder: ") + fullPath);
      if (coord.isSnapshotValid(snap)) void loadDirectory(coord.getState().path);
    } catch (err) {
      log(tr("新建文件夹失败：", "Create folder failed: ") + String(err));
      toast(String(err), true);
    }
  }

  async function deleteEntryWithDoubleConfirm(entry, snap) {
    if (!entry) return;
    if (!ensureSnapshot(snap)) return;
    const isDir = entry.type === "dir";
    const kindLabel = isDir ? tr("空文件夹", "empty folder") : tr("文件", "file");
    const dirNote = isDir ? tr("\n（仅支持删除空目录，非空目录会失败）", "\n(Only empty folders can be removed; non-empty folders will fail.)") : "";
    const first = await dialog({
      title: isDir ? tr("删除设备空文件夹", "Delete empty folder on device") : tr("删除设备文件", "Delete file on device"),
      danger: true,
      okText: tr("继续", "Continue"),
      text: tr(`确定从设备 ${snap.serial} 删除${kindLabel}：\n${entry.path}${dirNote}`, `Delete ${kindLabel} from ${snap.serial}?\n${entry.path}${dirNote}`),
    });
    if (!first?.ok) return;
    if (!ensureSnapshot(snap)) return;
    const second = await dialog({
      title: tr("二次确认删除", "Confirm permanent delete"),
      danger: true,
      okText: tr("永久删除", "Delete permanently"),
      text: tr(`此操作无法撤销。确认在设备 ${snap.serial} 上永久删除${kindLabel}：\n${entry.path}`, `This cannot be undone. Permanently delete ${kindLabel} on ${snap.serial}?\n${entry.path}`),
    });
    if (!second?.ok) return;
    if (!ensureSnapshot(snap)) return;
    log(`delete [${snap.serial}] ${entry.path}`);
    try {
      await invoke("adb_file_delete", { serial: snap.serial, path: entry.path, isDir });
      toast(tr("已删除：", "Deleted: ") + entry.name);
      if (coord.isSnapshotValid(snap)) void loadDirectory(coord.getState().path);
    } catch (err) {
      log(tr("删除失败：", "Delete failed: ") + String(err));
      toast(String(err), true);
    }
  }

  async function installLocalApk(snap) {
    if (!ensureSnapshot(snap)) return;
    const apk = await dlgOpen({
      title: tr("选择要安装的 APK", "Choose APK to install"),
      multiple: false,
      directory: false,
      filters: [{ name: "APK", extensions: ["apk"] }],
    });
    if (!apk) return;
    if (!ensureSnapshot(snap)) return;
    const reinstall = !!$("adb-apk-r")?.checked;
    log(`install [${snap.serial}] ${apk}`);
    try {
      const r = assertAdbResult(await invoke("adb_install", { serial: snap.serial, apk: String(apk), reinstall }));
      log(r.text || "ok");
      toast(tr("APK 安装成功", "APK installed"));
      if (activeSubtab === "apps" && coord.isSnapshotValid(snap)) void loadPackages();
    } catch (err) {
      log(tr("安装失败：", "Install failed: ") + String(err));
      toast(String(err), true);
    }
  }

  async function installDeviceApk(entry, snap) {
    if (!entry || !isApkFile(entry)) return;
    if (!ensureSnapshot(snap)) return;
    const reinstall = !!$("adb-apk-r")?.checked;
    const escaped = "'" + entry.path.replace(/'/g, "'\\''") + "'";
    const cmd = `pm install ${reinstall ? "-r " : ""}${escaped}`;
    log(`$ ${cmd} [${snap.serial}]`);
    try {
      const r = assertAdbResult(await invoke("adb_shell", { serial: snap.serial, cmd }));
      if (r.stdout) log(r.stdout.trimEnd());
      if (r.stderr) log("[stderr] " + r.stderr.trim());
      toast(tr("设备 APK 安装完成", "Device APK installed"));
    } catch (err) {
      log(tr("安装失败：", "Install failed: ") + String(err));
      toast(String(err), true);
    }
  }

  async function uninstallPackageWithDoubleConfirm(pkgName, snap) {
    if (!pkgName) return;
    if (!ensureSnapshot(snap)) return;
    const first = await dialog({
      title: tr("卸载应用", "Uninstall app"),
      danger: true,
      okText: tr("继续", "Continue"),
      text: tr(`从设备 ${snap.serial} 卸载 ${pkgName}？`, `Uninstall ${pkgName} from ${snap.serial}?`),
    });
    if (!first?.ok) return;
    if (!ensureSnapshot(snap)) return;
    const second = await dialog({
      title: tr("确认永久卸载", "Confirm permanent uninstall"),
      danger: true,
      okText: tr("卸载", "Uninstall"),
      text: tr(`设备 ${snap.serial} 上的 ${pkgName} 及其数据将被删除，无法撤销。确定卸载？`, `Remove ${pkgName} and its data from ${snap.serial}? This cannot be undone.`),
    });
    if (!second?.ok) return;
    if (!ensureSnapshot(snap)) return;
    try {
      const r = assertAdbResult(await invoke("adb_uninstall", { serial: snap.serial, pkg: pkgName }));
      if (!/^Success\b/im.test(r.text || "")) {
        throw new Error(r.text || tr("设备未确认卸载", "Uninstall not confirmed"));
      }
      if (selectedPkg === pkgName) selectedPkg = "";
      const pkgInput = $("adb-pkg");
      if (pkgInput && pkgInput.value.trim() === pkgName) pkgInput.value = "";
      syncControls?.();
      log(`${pkgName} · ${r.text}`);
      toast(tr("已卸载：", "Uninstalled: ") + pkgName);
      if (coord.isSnapshotValid(snap)) void loadPackages();
    } catch (err) {
      log(tr("卸载失败：", "Uninstall failed: ") + String(err));
      toast(String(err), true);
    }
  }

  function openContextMenu({ kind, target, x, y }) {
    closeMenu();
    const snap = coord.snapshot();
    if (!snap.serial || !isReady()) return;
    const items = buildAdbContextMenuItems(target, { kind, english: english() });
    const el = ensureMenu();
    el.textContent = "";

    const head = document.createElement("div");
    head.className = "adb-ctxmenu-head";
    head.textContent = kind === "package"
      ? String(target)
      : target?.name || snap.path;
    el.appendChild(head);

    for (const item of items) {
      if (item.separator) {
        const sep = document.createElement("hr");
        sep.className = "adb-ctxmenu-sep";
        el.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "adb-ctxmenu-item" + (item.danger ? " is-danger" : "");
      btn.dataset.adbAction = item.id;
      btn.setAttribute("role", "menuitem");
      btn.textContent = item.label;
      btn.onclick = () => {
        closeMenu();
        // Verify device snapshot was not switched after opening the menu!
        if (item.id !== "copy-path" && item.id !== "copy-dir-path" && item.id !== "copy-pkg") {
          if (!ensureSnapshot(snap)) return;
        }
        if (item.id === "open-dir" && target) void loadDirectory(target.path);
        else if (item.id === "upload-here") void pushToDir(snap.path, snap);
        else if (item.id === "upload-to-dir" && target) void pushToDir(target.path, snap);
        else if (item.id === "mkdir") void createFolderIn(snap.path, snap);
        else if (item.id === "mkdir-in-dir" && target) void createFolderIn(target.path, snap);
        else if (item.id === "pull-entry" && target) void pullEntry(target, snap);
        else if (item.id === "delete-entry" && target) void deleteEntryWithDoubleConfirm(target, snap);
        else if (item.id === "install-device-apk" && target) void installDeviceApk(target, snap);
        else if (item.id === "copy-path" && target) void copyText(target.path);
        else if (item.id === "copy-dir-path") void copyText(snap.path);
        else if (item.id === "refresh") void loadDirectory(snap.path);
        else if (item.id === "copy-pkg") void copyText(target);
        else if (item.id === "uninstall-pkg") void uninstallPackageWithDoubleConfirm(target, snap);
      };
      el.appendChild(btn);
    }

    el.hidden = false;
    const virtualAnchor = {
      getBoundingClientRect: () => ({ left: x, right: x, top: y, bottom: y, width: 0, height: 0 }),
    };
    positionViewportOverlay(el, virtualAnchor, { preferredSide: "bottom", preferredAlign: "start", gap: 2, margin: 8 });
    const onDown = (ev) => {
      if (!el.contains(ev.target)) closeMenu();
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") closeMenu();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    menuCleanup = () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }

  function setSubtab(name) {
    activeSubtab = name === "apps" ? "apps" : "files";
    document.querySelectorAll(".adb-subtab").forEach((b) => {
      const on = b.dataset.adbSubtab === activeSubtab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    const expPane = $("adb-explorer-pane");
    const apkPane = $("adb-apk-pane");
    if (expPane) expPane.hidden = activeSubtab !== "files";
    if (apkPane) apkPane.hidden = activeSubtab !== "apps";
    closeMenu();
    if (activeSubtab === "files") {
      if (isReady() && !coord.getState().entries.length) void loadDirectory(coord.getState().path);
    } else {
      if (isReady() && !coord.getState().packages.length) void loadPackages();
    }
  }

  // Bind toolbar & explorer controls
  document.querySelectorAll(".adb-subtab").forEach((b) => {
    b.onclick = () => setSubtab(b.dataset.adbSubtab);
  });
  $("adb-exp-up")?.addEventListener("click", () => {
    const cur = coord.getState().path;
    if (cur === "/") return;
    const parent = cur.replace(/\/[^/]+$/, "") || "/";
    void loadDirectory(parent);
  });
  $("adb-exp-refresh")?.addEventListener("click", () => {
    if (activeSubtab === "apps") void loadPackages();
    else void loadDirectory(coord.getState().path);
  });
  $("adb-exp-path")?.addEventListener("keydown", (e) => {
    if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") {
      void loadDirectory(e.currentTarget.value);
    }
  });
  document.querySelectorAll("[data-adb-root]").forEach((btn) => {
    btn.addEventListener("click", () => void loadDirectory(btn.dataset.adbRoot));
  });
  $("adb-exp-list")?.addEventListener("contextmenu", (e) => {
    if (e.target.closest(".adb-exp-row")) return;
    e.preventDefault();
    openContextMenu({ kind: "background", target: null, x: e.clientX, y: e.clientY });
  });
  $("adb-push")?.addEventListener("click", () => void pushToDir(coord.getState().path, coord.snapshot()));
  $("adb-pull")?.addEventListener("click", () => {
    if (!selectedEntry || selectedEntry.type === "dir") {
      toast(tr("请先在文件树中选中一个文件", "Select a file in the explorer first"));
      return;
    }
    void pullEntry(selectedEntry, coord.snapshot());
  });
  $("adb-exp-mkdir")?.addEventListener("click", () => void createFolderIn(coord.getState().path, coord.snapshot()));
  $("adb-apk-go")?.addEventListener("click", () => void installLocalApk(coord.snapshot()));
  $("adb-pkg-list")?.addEventListener("click", () => void loadPackages());
  $("adb-pkg")?.addEventListener("keydown", (e) => {
    if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") void loadPackages();
  });

  function onDeviceChanged() {
    closeMenu();
    const serial = getSerial();
    const ready = isReady();
    const { changed } = coord.setDevice(serial);
    if (changed || !ready) {
      selectedEntry = null;
      selectedPkg = "";
      const pkgInput = $("adb-pkg");
      if (pkgInput) pkgInput.value = "";
      syncControls?.();
    }
    renderEntries();
    renderPackages();
    const toolsVisible = !document.querySelector('[data-adbpage="tools"]')?.hidden;
    if (toolsVisible && serial && ready) {
      if (activeSubtab === "apps") void loadPackages();
      else void loadDirectory(coord.getState().path);
    }
  }

  function onPageChanged(page) {
    closeMenu();
    syncDockVisibility(page);
    if (page === "tools") {
      const serial = getSerial();
      coord.setDevice(serial);
      if (serial && isReady()) {
        if (activeSubtab === "apps") void loadPackages();
        else void loadDirectory(coord.getState().path);
      } else {
        renderEntries();
        renderPackages();
      }
    }
  }

  function refreshLang() {
    if (dockBarEl) {
      const shBtn = dockBarEl.querySelector('[data-dock-tab="shell"]');
      const axBtn = dockBarEl.querySelector('[data-dock-tab="aux"]');
      if (shBtn) shBtn.textContent = tr("命令与日志", "Shell & Logs");
      if (axBtn) axBtn.textContent = tr("辅助操作", "Auxiliary");
    }
    if (dockToggleBtn) dockToggleBtn.title = tr("展开 / 收起底栏", "Toggle bottom dock");
    if (shellRefs) {
      shellRefs.lbl.textContent = tr("快捷命令", "Quick Shell");
      shellRefs.sel.setAttribute("aria-label", tr("预设命令", "Preset command"));
      populateQuickSelect(shellRefs.sel);
      shellRefs.runBtn.textContent = tr("执行", "Run");
      shellRefs.clrBtn.textContent = tr("清空", "Clear");
    }
    if (auxRefs) {
      auxRefs.shotBtn.textContent = tr("截图存盘", "Save Screenshot");
      auxRefs.refFilesBtn.textContent = tr("刷新当前目录", "Refresh Folder");
      auxRefs.refPkgsBtn.textContent = tr("刷新已安装应用", "Refresh Apps");
      auxRefs.tip.textContent = tr("所有文件与 APK 操作均可直接在列表右键执行。", "Right-click any file, folder, or package for actions.");
    }
    renderEntries();
    renderPackages();
  }

  function destroy() {
    closeMenu();
    if (menuEl) { menuEl.remove(); menuEl = null; }
    if (logObserver) { logObserver.disconnect(); logObserver = null; }
    if (dockHost) dockHost.textContent = "";
    dock = null;
    mountedInstance = null;
  }

  onPageChanged(localStorage.getItem("kdock_adb_page") || "connect");

  mountedInstance = {
    coord,
    dock,
    loadDirectory,
    loadPackages,
    onDeviceChanged,
    onPageChanged,
    setSubtab,
    closeMenu,
    refreshLang,
    destroy,
  };
  return mountedInstance;
}
