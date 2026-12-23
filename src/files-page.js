import {
  applyFilesPrefs,
  createFilesContextGuard,
  createTftpServerController,
  shouldReplayFilesColdAction,
  shouldReplayFilesColdChange,
  shouldRunFilesOnShow,
} from "./files-guard.js";

export const FL_NET_MODES = ["ftp", "ftps", "ftps_implicit", "tftp"];
export const FL_NO_KEY = "kdock_fl_no";

/**
 * Splits a POSIX or Windows-like remote directory path into clickable Winc/Zed-style
 * breadcrumb segments, always anchored at root `/` with normalized separators.
 */
export function buildPathBreadcrumbs(rawPath) {
  const cleaned = String(rawPath || "/").trim().replace(/\\+/g, "/").replace(/\/+/g, "/");
  if (!cleaned || cleaned === "/") return [{ label: "/", path: "/" }];
  const parts = cleaned.split("/").filter((seg) => seg && seg !== ".");
  const crumbs = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc += `/${part}`;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

const FL_BADGE_BY_EXT = Object.freeze({
  c: { label: "C", kind: "code", lang: "c" },
  h: { label: "C", kind: "code", lang: "c" },
  cc: { label: "C++", kind: "code", lang: "cpp" },
  cpp: { label: "C++", kind: "code", lang: "cpp" },
  cxx: { label: "C++", kind: "code", lang: "cpp" },
  hpp: { label: "C++", kind: "code", lang: "cpp" },
  hh: { label: "C++", kind: "code", lang: "cpp" },
  hxx: { label: "C++", kind: "code", lang: "cpp" },
  py: { label: "PY", kind: "code", lang: "python" },
  pyi: { label: "PY", kind: "code", lang: "python" },
  rs: { label: "RS", kind: "code", lang: "rust" },
  js: { label: "JS", kind: "code", lang: "javascript" },
  mjs: { label: "JS", kind: "code", lang: "javascript" },
  cjs: { label: "JS", kind: "code", lang: "javascript" },
  ts: { label: "TS", kind: "code", lang: "javascript" },
  tsx: { label: "TS", kind: "code", lang: "javascript" },
  sh: { label: "SH", kind: "code", lang: "shell" },
  bash: { label: "SH", kind: "code", lang: "shell" },
  ps1: { label: "PS1", kind: "code", lang: "shell" },
  bat: { label: "BAT", kind: "code", lang: "shell" },
  cmd: { label: "CMD", kind: "code", lang: "shell" },
  json: { label: "JSON", kind: "config", lang: "json" },
  toml: { label: "TOML", kind: "config", lang: "json" },
  yaml: { label: "YAML", kind: "config", lang: "json" },
  yml: { label: "YAML", kind: "config", lang: "json" },
  ini: { label: "INI", kind: "config", lang: "text" },
  cfg: { label: "CFG", kind: "config", lang: "text" },
  conf: { label: "CFG", kind: "config", lang: "text" },
  md: { label: "MD", kind: "doc", lang: "text" },
  txt: { label: "TXT", kind: "doc", lang: "text" },
  log: { label: "LOG", kind: "doc", lang: "text" },
  csv: { label: "CSV", kind: "doc", lang: "text" },
  bin: { label: "BIN", kind: "bin", lang: "" },
  elf: { label: "ELF", kind: "bin", lang: "" },
  hex: { label: "HEX", kind: "bin", lang: "" },
  s19: { label: "S19", kind: "bin", lang: "" },
  uf2: { label: "UF2", kind: "bin", lang: "" },
  img: { label: "IMG", kind: "bin", lang: "" },
  fw: { label: "FW", kind: "bin", lang: "" },
  png: { label: "IMG", kind: "img", lang: "" },
  jpg: { label: "IMG", kind: "img", lang: "" },
  jpeg: { label: "IMG", kind: "img", lang: "" },
  webp: { label: "IMG", kind: "img", lang: "" },
  bmp: { label: "IMG", kind: "img", lang: "" },
  gif: { label: "IMG", kind: "img", lang: "" },
  svg: { label: "SVG", kind: "img", lang: "" },
});

/**
 * Classifies a file entry into a semantic Winc/Zed-style type badge + language tag.
 */
export function classifyFileBadge(item) {
  if (!item || item.is_dir) return { label: "DIR", kind: "dir", lang: "" };
  const name = String(item.name || "").trim();
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toLowerCase();
    if (FL_BADGE_BY_EXT[ext]) return FL_BADGE_BY_EXT[ext];
  }
  return { label: "FILE", kind: "file", lang: "" };
}

/**
 * Case-insensitive local live filter on directory entries.
 */
export function filterFileEntries(entries, rawQuery) {
  const list = Array.isArray(entries) ? entries : [];
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return list;
  return list.filter((it) => String(it?.name || "").toLowerCase().includes(q));
}

/** 拼一个本机路径：带盘符/反斜杠的就用反斜杠，其余用正斜杠 */
function joinFile(dir, name) {
  const dd = String(dir || "").replace(/[\\/]+$/, "");
  if (!dd) return name;
  const sep = /^[A-Za-z]:|\\/.test(dd) ? "\\" : "/";
  return `${dd}${sep}${name}`;
}

function joinPath(dir, name) {
  const d = (dir || "/").replace(/\/+$/, "");
  return `${d === "" ? "" : d}/${name}`;
}

function flFormatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "—";
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Lazy-loaded Files service page controller (Serial / TCP / FTP / FTPS / TFTP + built-in TFTP server).
 * Keeps `src/files-guard.js` and all Files-page DOM/network state out of the initial entry bundle.
 */
export function createFilesPage({
  $,
  invoke,
  listen,
  readFile,
  dlgOpen,
  dlgSave,
  toast,
  notify,
  en,
  agDialog,
  agConfirm,
  hex8,
  switchMode,
  switchPaneMode,
  syncPaneCtl,
  setCurrentBaud,
  doOpen,
  doClose,
  refreshPorts,
  refreshStats,
  initialMainConnected = false,
  userEditedIds = null,
  loadCodeOutline = () => import("./code-outline.js"),
}) {
  let flEntries = [];
  let flDirOf = "";
  let flFilterQuery = "";
  let flLastMainConnected = !!initialMainConnected;
  let flSelectedName = "";
  let flEmptyMessage = "未连接";
  let flNetId = 0;
  let flNetOpening = false;
  let flSendFile = null; // { name, bytes }
  let flPreviewSeq = 0;
  let flCodeOutlineMod = null;
  const FL_MAX_PREVIEW_BYTES = 512 * 1024;
  const flUtf8Encoder = new TextEncoder();
  const flUtf8ByteLength = (str) => flUtf8Encoder.encode(str).byteLength;
  const isEnglish = () => typeof document !== "undefined" && document.documentElement?.dataset?.lang === "en";

  function flClearCodePreview({ bumpSeq = true, clearMeta = true } = {}) {
    if (bumpSeq) flPreviewSeq += 1;
    const codeEl = $("fl-preview-code");
    const outlineEl = $("fl-preview-outline-slot");
    const meta = $("fl-preview-meta");
    const langEl = $("fl-preview-lang");
    if (codeEl) codeEl.textContent = "";
    if (outlineEl) outlineEl.textContent = "";
    if (clearMeta) {
      if (meta) meta.textContent = en("未选中文件");
      if (langEl) {
        langEl.hidden = true;
        langEl.textContent = "";
        langEl.className = "fl-badge is-file";
      }
    }
  }

  async function flMountCodePreview({ name = "", text = "", lang = "", seq = null } = {}) {
    if (seq != null && seq !== flPreviewSeq) return null;
    const runSeq = seq != null ? seq : ++flPreviewSeq;
    const raw = String(text ?? "");
    if (raw.length > FL_MAX_PREVIEW_BYTES || flUtf8ByteLength(raw) > FL_MAX_PREVIEW_BYTES) {
      flClearCodePreview({ bumpSeq: false, clearMeta: true });
      return null;
    }
    const codeEl = $("fl-preview-code");
    const outlineEl = $("fl-preview-outline-slot");
    const meta = $("fl-preview-meta");
    const langEl = $("fl-preview-lang");
    const badge = name ? classifyFileBadge({ name, is_dir: false }) : { label: "", kind: "file", lang: "" };
    const resolvedLang = String(lang || (badge.lang === "javascript" ? "js" : badge.lang) || "");
    if (outlineEl) outlineEl.textContent = "";
    if (codeEl) codeEl.textContent = raw;
    if (meta) meta.textContent = name || en("未选中文件");
    if (langEl) {
      if (resolvedLang) {
        langEl.hidden = false;
        langEl.className = `fl-badge is-${badge.kind || "code"}`;
        langEl.textContent = resolvedLang.toUpperCase();
      } else {
        langEl.hidden = true;
        langEl.textContent = "";
        langEl.className = "fl-badge is-file";
      }
    }
    if ($("fl-preview-drawer")) $("fl-preview-drawer").open = true;
    if (!codeEl || typeof codeEl.replaceChildren !== "function" || typeof document?.createElement !== "function") {
      return null;
    }
    try {
      flCodeOutlineMod ||= (async () => loadCodeOutline())()
        .catch((err) => { flCodeOutlineMod = null; throw err; });
      const mod = await flCodeOutlineMod;
      const createCodeWorkspace = mod?.createCodeWorkspace;
      if (runSeq !== flPreviewSeq || typeof createCodeWorkspace !== "function") return null;
      const ws = createCodeWorkspace({
        text: raw,
        name: String(name || ""),
        english: isEnglish(),
        ...(resolvedLang && ["c", "cpp", "python", "rust", "js", "json", "shell", "text"].includes(resolvedLang)
          ? { language: resolvedLang }
          : {}),
      });
      if (outlineEl) outlineEl.textContent = "";
      codeEl.replaceChildren(ws.root);
      return ws;
    } catch {
      return null;
    }
  }

  function flTryPreviewBytes(name, buf, seq = ++flPreviewSeq) {
    if (seq !== flPreviewSeq) return false;
    const bytes = buf instanceof Uint8Array ? buf : (buf ? new Uint8Array(buf) : null);
    const badge = classifyFileBadge({ name, is_dir: false });
    if (!badge.lang || !bytes || bytes.byteLength > FL_MAX_PREVIEW_BYTES) {
      flClearCodePreview({ bumpSeq: false, clearMeta: true });
      return false;
    }
    for (let i = 0; i < Math.min(bytes.byteLength, 4096); i += 1) {
      if (bytes[i] === 0) {
        flClearCodePreview({ bumpSeq: false, clearMeta: true });
        return false;
      }
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      void flMountCodePreview({ name, text, lang: badge.lang === "javascript" ? "js" : badge.lang, seq });
      return true;
    } catch {
      flClearCodePreview({ bumpSeq: false, clearMeta: true });
      return false;
    }
  }

  const flCtxGuard = createFilesContextGuard();
  const flIsNet = () => FL_NET_MODES.includes($("fl-mode")?.value || "");
  const flNetProto = () => $("fl-mode")?.value || "serial";
  const flNoOn = () => localStorage.getItem(FL_NO_KEY) === "1";
  const flVisibleEntries = () => filterFileEntries(flEntries, flFilterQuery);

  function flRenderBreadcrumbs(pathOverride = null) {
    const bar = $("fl-breadcrumbs");
    if (!bar) return;
    const raw = pathOverride != null ? pathOverride : (flDirOf || $("fl-dir")?.value || "/");
    const crumbs = buildPathBreadcrumbs(raw);
    bar.textContent = "";
    const frag = document.createDocumentFragment();
    crumbs.forEach((seg, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span");
        sep.className = "fl-crumb-sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "/";
        frag.appendChild(sep);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "fl-crumb" + (idx === crumbs.length - 1 ? " is-current" : "");
      btn.textContent = seg.label;
      btn.title = seg.path;
      btn.dataset.path = seg.path;
      btn.onclick = () => {
        if ($("fl-dir")) $("fl-dir").value = seg.path;
        void flList();
      };
      frag.appendChild(btn);
    });
    bar.appendChild(frag);
  }

  function flSyncPreviewMeta() {
    const meta = $("fl-preview-meta");
    const langEl = $("fl-preview-lang");
    if (!meta && !langEl) return;
    const it = flEntries.find((x) => x.name === flSelectedName);
    if (!it) {
      if (meta) meta.textContent = en("未选中文件");
      if (langEl) {
        langEl.hidden = true;
        langEl.textContent = "";
        langEl.className = "fl-badge is-file";
      }
      return;
    }
    const info = classifyFileBadge(it);
    if (meta) {
      const sz = it.is_dir ? en("目录") : flFormatBytes(it.size);
      meta.textContent = `${it.name} · ${sz}`;
    }
    if (langEl) {
      if (info.lang) {
        langEl.hidden = false;
        langEl.className = `fl-badge is-${info.kind}`;
        langEl.textContent = info.label;
      } else {
        langEl.hidden = true;
        langEl.textContent = "";
        langEl.className = "fl-badge is-file";
      }
    }
  }

  function flSyncFilterUi(visibleCount) {
    const cnt = $("fl-filter-count");
    const clr = $("fl-filter-clear");
    const hasQ = flFilterQuery.trim().length > 0;
    if (clr) clr.hidden = !hasQ;
    if (cnt) {
      cnt.textContent = hasQ ? `${visibleCount} / ${flEntries.length}` : (flEntries.length ? `${flEntries.length}` : "");
    }
  }

  function flState(text, cls) {
    const el = $("fl-state");
    if (!el) return;
    el.textContent = en(text);
    el.className = "dot" + (cls ? " " + cls : "");
  }

  function flNetPort() {
    const v = $("fl-net-port")?.value.trim() || "";
    if (v) return Number(v);
    return flNetProto() === "tftp" ? 69 : flNetProto() === "ftps_implicit" ? 990 : 21;
  }

  function flNoSet(on) {
    try { localStorage.setItem(FL_NO_KEY, on ? "1" : "0"); } catch (_) {}
    if ($("fl-no")) $("fl-no").checked = !!on;
    flRenderItems();
  }

  function flReadNetDraft() {
    return {
      netId: flNetId,
      proto: flNetProto(),
      host: $("fl-net-host")?.value.trim() || "",
      port: flNetPort(),
      user: $("fl-net-user")?.value.trim() || "",
    };
  }

  function flCurrentTargetLabel() {
    const m = $("fl-mode")?.value || "serial";
    if (FL_NET_MODES.includes(m)) {
      const bound = flCtxGuard.boundNetTarget();
      if (bound && bound.netId === flNetId) return bound.label;
      const h = $("fl-net-host")?.value.trim() || "";
      return `${m.toUpperCase()} ${h}:${flNetPort()}`;
    }
    return m === "serial"
      ? ($("fl-ports")?.value || "Serial")
      : `TCP ${$("fl-host")?.value.trim() || ""}:${$("fl-port")?.value || ""}`;
  }

  function flCurrentCtx() {
    return { mode: $("fl-mode")?.value || "serial", netId: flNetId };
  }

  function flResetFileView(msg = "未连接", { invalidate = true } = {}) {
    const g = invalidate ? flCtxGuard.invalidateConnection() : flCtxGuard.connGen;
    flClearCodePreview({ bumpSeq: true, clearMeta: true });
    flEntries = [];
    flSelectedName = "";
    flDirOf = "";
    flFilterQuery = "";
    if ($("fl-filter")) $("fl-filter").value = "";
    flEmptyMessage = msg;
    flRenderBreadcrumbs();
    flRenderItems();
    flSyncButtons();
    return g;
  }

  function flSelectName(name, { scroll = false, forceClear = false, syncButtons = true } = {}) {
    const nextName = name || "";
    const changed = nextName !== flSelectedName;
    flSelectedName = nextName;
    if (changed || forceClear || !nextName) {
      flClearCodePreview({ bumpSeq: true, clearMeta: true });
    }
    const list = $("fl-items");
    if (list) {
      list.dataset.value = flSelectedName;
      let activeRow = null;
      for (const row of list.querySelectorAll(".fl-row")) {
        const active = row.dataset.name === flSelectedName;
        row.classList.toggle("selected", active);
        row.setAttribute("aria-selected", String(active));
        if (active) activeRow = row;
      }
      if (activeRow) {
        list.setAttribute("aria-activedescendant", activeRow.id);
        if (scroll && typeof activeRow.scrollIntoView === "function") {
          activeRow.scrollIntoView({ block: "nearest" });
        }
      } else {
        list.removeAttribute("aria-activedescendant");
      }
    }
    flSyncPreviewMeta();
    if (syncButtons) flSyncButtons();
  }

  function flRenderItems({ skipSelectSync = false } = {}) {
    const list = $("fl-items");
    if (!list) return;
    list.textContent = "";
    const visible = flVisibleEntries();
    flSyncFilterUi(visible.length);
    if (!flEntries.length) {
      flSelectedName = "";
      list.dataset.value = "";
      list.removeAttribute("aria-activedescendant");
      const empty = document.createElement("div");
      empty.className = "fl-empty";
      empty.textContent = en(flEmptyMessage);
      list.appendChild(empty);
      flClearCodePreview({ bumpSeq: true, clearMeta: true });
      return;
    }
    if (!visible.length) {
      flSelectedName = "";
      list.dataset.value = "";
      list.removeAttribute("aria-activedescendant");
      const empty = document.createElement("div");
      empty.className = "fl-empty";
      empty.textContent = en("没有匹配过滤条件的文件");
      list.appendChild(empty);
      flClearCodePreview({ bumpSeq: true, clearMeta: true });
      return;
    }
    const nextSelected = visible.some((x) => x.name === flSelectedName) ? flSelectedName : visible[0].name;
    const showNo = flNoOn();
    const frag = document.createDocumentFragment();
    visible.forEach((it, idx) => {
      const row = document.createElement("div");
      const isSel = it.name === nextSelected;
      const badgeInfo = classifyFileBadge(it);
      row.id = `fl-opt-${idx}`;
      row.className = "fl-row" + (isSel ? " selected" : "");
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(isSel));
      row.dataset.name = it.name;
      row.dataset.kind = badgeInfo.kind;
      if (it.is_dir) row.dataset.dir = "1";
      if (showNo) {
        const no = document.createElement("span");
        no.className = "fl-col-no";
        no.textContent = String(idx + 1);
        row.appendChild(no);
      }
      const badge = document.createElement("span");
      badge.className = `fl-badge is-${badgeInfo.kind}`;
      badge.textContent = badgeInfo.label;
      const nameEl = document.createElement("span");
      nameEl.className = "fl-col-name";
      nameEl.textContent = it.name;
      nameEl.title = it.name;
      const sizeEl = document.createElement("span");
      sizeEl.className = "fl-col-size";
      sizeEl.textContent = it.is_dir ? "—" : flFormatBytes(it.size);
      if (!it.is_dir && Number.isFinite(Number(it.size))) sizeEl.title = `${it.size} B`;
      row.append(badge, nameEl, sizeEl);
      if (it.mtime) {
        const timeEl = document.createElement("span");
        timeEl.className = "fl-col-time";
        timeEl.textContent = String(it.mtime);
        row.appendChild(timeEl);
      }
      row.onclick = () => flSelectName(it.name);
      row.ondblclick = () => { flSelectName(it.name); void flPull(); };
      frag.appendChild(row);
    });
    list.appendChild(frag);
    if (!skipSelectSync) {
      flSelectName(nextSelected, { syncButtons: false });
    }
  }

  function flSyncButtons(mainConnected) {
    if (typeof mainConnected === "boolean") flLastMainConnected = mainConnected;
    const isNet = !!($("fl-mode") && flIsNet());
    const netOn = isNet && !!flNetId;
    const connected = isNet ? netOn : flLastMainConnected;
    if (!connected && !flEntries.length && flEmptyMessage !== "（读不到）" && flEmptyMessage !== "未连接") {
      flEmptyMessage = "未连接";
      flRenderItems();
    }
    if ($("fl-reconnect")) $("fl-reconnect").hidden = connected;
    if ($("fl-list")) $("fl-list").classList.toggle("primary", connected);
    if ($("fl-mkdir")) $("fl-mkdir").disabled = !netOn;
    if ($("fl-del")) $("fl-del").disabled = !netOn || !flSelectedName;
  }

  async function flListNet(dir, netId = flNetId) {
    if (!netId) throw new Error(en("先点「连接」（FTP/FTPS 要登录；TFTP 只是记一下地址）"));
    const items = await invoke("netfs_list", { id: netId, path: dir });
    return items.map((x) => ({
      name: x.name,
      size: x.size,
      is_dir: x.is_dir,
      mtime: x.mtime || "",
    }));
  }

  async function flList() {
    const dir = $("fl-dir").value.trim() || "/";
    const expectedMode = $("fl-mode")?.value || "serial";
    const expectedNetId = flNetId;
    const ticket = flCtxGuard.nextListSeq();
    flState("读取目录 ...");
    try {
      const items = FL_NET_MODES.includes(expectedMode)
        ? await flListNet(dir, expectedNetId)
        : await invoke("device_list", { path: dir });
      if (!flCtxGuard.isListCurrent(ticket, $("fl-mode")?.value || "serial", flNetId, expectedMode, expectedNetId)) return;
      const prevSelected = flSelectedName;
      const dirChanged = dir !== flDirOf;
      flEntries = items;
      flDirOf = dir;
      if (dirChanged) {
        flFilterQuery = "";
        if ($("fl-filter")) $("fl-filter").value = "";
      }
      flEmptyMessage = "（空目录）";
      const visible = flVisibleEntries();
      const nextSelected = !dirChanged && prevSelected && visible.some((x) => x.name === prevSelected)
        ? prevSelected
        : (visible.length ? visible[0].name : "");
      flRenderBreadcrumbs(dir);
      flRenderItems({ skipSelectSync: true });
      flSelectName(nextSelected, { forceClear: dirChanged || nextSelected !== prevSelected });
      flState(`${items.length} ${en("项")}`);
    } catch (e) {
      if (!flCtxGuard.isListCurrent(ticket, $("fl-mode")?.value || "serial", flNetId, expectedMode, expectedNetId)) return;
      flEntries = [];
      flSelectedName = "";
      flEmptyMessage = "（读不到）";
      flClearCodePreview({ bumpSeq: true, clearMeta: true });
      flRenderItems();
      flSyncButtons();
      flState("失败: " + e, "err");
      toast(String(e), true);
    }
  }

  async function flPull() {
    const name = flSelectedName;
    if (!name) {
      toast("先在列表里选一个文件（双击也能取）");
      return;
    }
    const it = flEntries.find((x) => x.name === name);
    const dir = flDirOf || ($("fl-dir").value.trim() || "/");
    if (it && it.is_dir) {
      $("fl-dir").value = joinPath(dir, name);
      flList();
      return;
    }
    const snap = flCtxGuard.capture({ ...flCurrentCtx(), dir, targetLabel: flCurrentTargetLabel() });
    const pullSeq = ++flPreviewSeq;
    const path = joinPath(dir, name);
    const fname = name.replace(/\/+$/, "");
    const saveDir = $("fl-save-dir").value.trim();
    const tftpHostSnap = snap.mode === "tftp" ? ($("fl-net-host")?.value.trim() || "") : null;
    const tftpPortSnap = flNetPort();
    const tftpLocalSnap = $("fl-iface") ? $("fl-iface").value || null : null;
    let save = joinFile(saveDir, fname);
    try {
      const picked = await dlgSave({
        title: `把设备上的 ${path} 保存到本机`,
        defaultPath: save,
      });
      if (!picked) { flState("已取消"); return; }
      save = picked;
      const d0 = picked.replace(/[\\/][^\\/]*$/, "");
      if (d0) $("fl-save-dir").value = d0;
    } catch (e) {
      void notify({ level: "warn", title: en("文件管理"), message: String(e), duration: 4000, dedupeKey: "fl-save-dlg" });
    }
    if (!flCtxGuard.matches(snap, flCurrentCtx())) {
      const msg = en("文件连接或模式已变更，下载已取消");
      flState(msg, "err");
      toast(msg, true);
      return;
    }
    try { localStorage.setItem("kdock_save_dir", $("fl-save-dir").value.trim()); } catch (_) {}
    flState(`传输中 ... ${path}`);
    try {
      let r;
      if (FL_NET_MODES.includes(snap.mode)) {
        r = await invoke("netfs_get", {
          id: snap.netId, path, saveTo: save,
          tftpHost: tftpHostSnap,
          tftpPort: tftpPortSnap,
          tftpLocal: tftpLocalSnap,
        });
      } else {
        r = await invoke("device_pull", { path, saveTo: save });
      }
      if (!flCtxGuard.matches(snap, flCurrentCtx())) return;
      flState(`已保存到 ${save}   ${r.bytes} B   crc32=${hex8(r.crc32)}`, "ok");
      toast(`已保存到 ${save}（${r.bytes} B）`, false);
      void notify({ level: "success", title: en("文件管理"), message: `${save} (${r.bytes} B · CRC32 ${hex8(r.crc32)})`, duration: 3600, dedupeKey: "fl-xfer" });
      if (pullSeq === flPreviewSeq) {
        if (r.bytes > 0 && r.bytes <= FL_MAX_PREVIEW_BYTES && classifyFileBadge({ name: fname, is_dir: false }).lang) {
          void readFile(save).then((buf) => {
            if (pullSeq !== flPreviewSeq || !flCtxGuard.matches(snap, flCurrentCtx())) return;
            flTryPreviewBytes(fname, buf, pullSeq);
          }).catch(() => {
            if (pullSeq === flPreviewSeq && flCtxGuard.matches(snap, flCurrentCtx())) {
              flClearCodePreview({ bumpSeq: false, clearMeta: true });
            }
          });
        } else {
          flClearCodePreview({ bumpSeq: false, clearMeta: true });
        }
      }
    } catch (e) {
      if (!flCtxGuard.matches(snap, flCurrentCtx())) return;
      if (pullSeq === flPreviewSeq) flClearCodePreview({ bumpSeq: false, clearMeta: true });
      flState("失败: " + e, "err");
      toast(String(e), true);
    }
  }

  async function flOpenNet() {
    if (flNetOpening) return;
    flNetOpening = true;
    if ($("fl-open")) $("fl-open").disabled = true;
    if ($("fl-close")) $("fl-close").disabled = true;
    const proto = flNetProto();
    const label = en("连接") + " " + proto.toUpperCase();
    flState(label + " …");
    let openGen = 0;
    try {
      if (flNetId) await flCloseNet(true);
      else flResetFileView("未连接");
      openGen = flCtxGuard.connGen;
      const openTarget = Object.freeze({
        proto,
        host: $("fl-net-host").value.trim(),
        port: flNetPort(),
        user: $("fl-net-user").value.trim(),
      });
      const rawPortDraft = $("fl-net-port").value.trim();
      if ($("fl-mode").value !== openTarget.proto) return;
      const r = await invoke("netfs_open", {
        proto: openTarget.proto,
        host: openTarget.host,
        port: openTarget.port,
        user: openTarget.user,
        password: $("fl-net-pass").value,
        insecure: !!($("fl-net-insecure") && $("fl-net-insecure").checked),
        localAddr: $("fl-iface") ? $("fl-iface").value || null : null,
      });
      const newId = Number(r.id) || 0;
      if (!flCtxGuard.isCurrentGen(openGen) || $("fl-mode").value !== openTarget.proto) {
        if (newId) await invoke("netfs_close", { id: newId }).catch(() => {});
        return;
      }
      flNetId = newId;
      flCtxGuard.bindNetTarget(newId, openTarget);
      flState(`${r.label}  ${r.note || ""}`, "ok");
      void notify({ level: "success", title: en("文件管理"), message: `${r.label}${r.note ? " (" + r.note + ")" : ""}`, duration: 3200, dedupeKey: "fl-net" });
      try {
        localStorage.setItem("kdock_fl_net", JSON.stringify({
          proto: openTarget.proto, host: openTarget.host, port: rawPortDraft, user: openTarget.user,
        }));
      } catch (_) {}
      if (openTarget.proto === "tftp") {
        flEntries = [];
        flSelectedName = "";
        flEmptyMessage = "（TFTP 没有列表：直接填路径取/送）";
        flRenderItems();
      } else {
        if (!$("fl-dir").value.trim()) $("fl-dir").value = "/";
        flList();
      }
    } catch (e) {
      if (!openGen || flCtxGuard.isCurrentGen(openGen)) {
        flNetId = 0;
        flState(en("失败: ") + e, "err");
        toast(String(e), true);
      }
    } finally {
      flNetOpening = false;
      void refreshStats();
    }
  }

  async function flCloseNet(silent, emptyMsg = "未连接") {
    const oldId = flNetId;
    const oldProto = flCtxGuard.boundNetTarget()?.proto || flNetProto();
    await flCtxGuard.closeSession({
      netId: oldId,
      onSyncClear: () => {
        flNetId = 0;
        flResetFileView(emptyMsg, { invalidate: false });
        flState(en("未连接"));
      },
      closeRemote: (id) => invoke("netfs_close", { id }).catch(() => {}),
      onAfterClose: () => {
        if (!silent) {
          if (oldId) void notify({ level: "info", title: en("文件管理"), message: `${oldProto.toUpperCase()} #${oldId}`, duration: 2600, dedupeKey: "fl-net" });
          void refreshStats();
        }
      },
    });
  }

  function tftpSrvState(text, cls, runningFlag = false) {
    const d = $("fl-tftp-state");
    if (d) { d.textContent = text; d.className = "dot" + (cls ? " " + cls : ""); }
    const b = $("fl-tftp-go"), s = $("fl-tftp-stop");
    if (b) b.disabled = !!runningFlag;
    if (s) s.disabled = !runningFlag;
  }

  function tftpSrvLog(text) {
    const box = $("fl-tftp-log");
    if (!box) return;
    box.textContent += `[${new Date().toLocaleTimeString()}] ${text}\n`;
    if (box.textContent.length > 40000) box.textContent = box.textContent.slice(-30000);
    box.scrollTop = box.scrollHeight;
  }

  function flSyncTftpWriteWarn(show) {
    if ($("fl-tftp-write-warn")) {
      const visible = typeof show === "boolean"
        ? show
        : Boolean(tftpSrvCtrl?.runningSnapshot?.()?.allowWrite || ($("fl-tftp-write") && $("fl-tftp-write").checked));
      $("fl-tftp-write-warn").hidden = !visible;
    }
  }

  const tftpSrvCtrl = createTftpServerController({
    invoke,
    confirm: (...args) => agConfirm(...args),
    readSnapshot: () => ({
      root: $("fl-tftp-root")?.value || "",
      port: Number($("fl-tftp-port")?.value) || 69,
      allowWrite: Boolean($("fl-tftp-write")?.checked),
    }),
    onState: tftpSrvState,
    onLog: tftpSrvLog,
    onWarnSync: flSyncTftpWriteWarn,
    onPersist: (cfg) => localStorage.setItem("kdock_tftp", JSON.stringify(cfg)),
    onToast: (msg, isErr) => toast(msg, !!isErr),
    onNotify: (n) => void notify(n),
    en: (t, values) => en(t, values),
  });

  async function flConnect() {
    const m = $("fl-mode").value;
    if (FL_NET_MODES.includes(m)) return flOpenNet();
    flResetFileView("未连接");
    $("mode").value = m;
    switchMode(m);
    if (m === "serial") {
      if ($("fl-ports").value) $("ports").value = $("fl-ports").value;
      if ($("fl-baud").value) { $("baud").value = $("fl-baud").value; setCurrentBaud(Number($("fl-baud").value)); }
    } else {
      $("tcp-client-host").value = $("fl-host").value.trim();
      $("tcp-client-port").value = $("fl-port").value;
      if ($("fl-iface") && $("tcp-client-iface")) $("tcp-client-iface").value = $("fl-iface").value;
    }
    await doOpen();
  }

  function flRestorePrefs() {
    let netPrefs = null;
    let tftpPrefs = null;
    try { netPrefs = JSON.parse(localStorage.getItem("kdock_fl_net") || "null"); } catch (_) {}
    try { tftpPrefs = JSON.parse(localStorage.getItem("kdock_tftp") || "null"); } catch (_) {}
    applyFilesPrefs({
      netPrefs,
      tftpPrefs,
      els: {
        mode: $("fl-mode"),
        netHost: $("fl-net-host"),
        netPort: $("fl-net-port"),
        netUser: $("fl-net-user"),
        tftpRoot: $("fl-tftp-root"),
        tftpPort: $("fl-tftp-port"),
        tftpWrite: $("fl-tftp-write"),
      },
      userEditedIds,
      switchPaneMode,
    });
    tftpSrvCtrl.invalidateConfirmation();
    tftpSrvState(en("未启动"), "", false);
  }

  // Bind DOM handlers once upon lazy initialization.
  if ($("fl-no")) {
    $("fl-no").checked = flNoOn();
    $("fl-no").onchange = () => flNoSet($("fl-no").checked);
  }
  if ($("fl-mode")) $("fl-mode").onchange = () => {
    const next = $("fl-mode").value;
    const emptyMsg = next === "tftp" ? "（TFTP 没有列表：直接填路径取/送）" : "未连接";
    if (flNetId) {
      void flCloseNet(true, emptyMsg);
    } else {
      flResetFileView(emptyMsg);
    }
    switchPaneMode("fl", next);
    flSyncButtons();
    void refreshStats();
  };
  if ($("fl-items")) $("fl-items").onkeydown = (e) => {
    const visible = flVisibleEntries();
    if (!visible.length) return;
    const idx = visible.findIndex((x) => x.name === flSelectedName);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      flSelectName(visible[Math.min(visible.length - 1, Math.max(0, idx) + 1)].name, { scroll: true });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      flSelectName(visible[Math.max(0, (idx < 0 ? 0 : idx) - 1)].name, { scroll: true });
    } else if (e.key === "Home") {
      e.preventDefault();
      flSelectName(visible[0].name, { scroll: true });
    } else if (e.key === "End") {
      e.preventDefault();
      flSelectName(visible[visible.length - 1].name, { scroll: true });
    } else if (e.key === "Enter") {
      e.preventDefault();
      void flPull();
    } else if (e.key === "Backspace") {
      e.preventDefault();
      $("fl-up")?.click();
    }
  };
  if ($("fl-filter")) {
    $("fl-filter").oninput = () => {
      flFilterQuery = $("fl-filter").value || "";
      flRenderItems();
      flSyncButtons();
    };
    $("fl-filter").onkeydown = (e) => {
      if (e.key === "Escape" && $("fl-filter").value) {
        e.preventDefault();
        flFilterQuery = "";
        $("fl-filter").value = "";
        flRenderItems();
        flSyncButtons();
      }
    };
  }
  if ($("fl-filter-clear")) {
    $("fl-filter-clear").onclick = () => {
      flFilterQuery = "";
      if ($("fl-filter")) {
        $("fl-filter").value = "";
        $("fl-filter").focus();
      }
      flRenderItems();
      flSyncButtons();
    };
  }
  if ($("fl-save-dir-pick")) $("fl-save-dir-pick").onclick = async () => {
    try {
      const p = await dlgOpen({ directory: true, multiple: false, title: en("选择下载目录") });
      if (!p) return;
      const dir = typeof p === "string" ? p : p.path;
      if (dir) {
        $("fl-save-dir").value = dir;
        try { localStorage.setItem("kdock_save_dir", dir); } catch (_) {}
      }
    } catch (e) { toast(String(e), true); }
  };
  if ($("fl-open")) $("fl-open").onclick = flConnect;
  if ($("fl-reconnect")) $("fl-reconnect").onclick = flConnect;
  if ($("fl-close")) $("fl-close").onclick = async () => {
    if (flIsNet()) await flCloseNet();
    else await doClose();
  };
  if ($("fl-refresh")) $("fl-refresh").onclick = refreshPorts;
  if ($("fl-mkdir")) $("fl-mkdir").onclick = async () => {
    if (!flIsNet()) return toast(en("「新建目录」只在 FTP / FTPS 下可用"));
    const snap = flCtxGuard.capture({ ...flCurrentCtx(), dir: flDirOf || $("fl-dir").value.trim() || "/" });
    const name = await agDialog({ title: en("新建目录"), text: en("目录名（建在当前路径下）"), input: true });
    if (!name.ok || !name.value) return;
    if (!flCtxGuard.matches(snap, flCurrentCtx())) {
      toast(en("文件连接或模式已变更，操作已取消"), true);
      return;
    }
    try {
      await invoke("netfs_mkdir", { id: snap.netId, path: joinPath(snap.dir, name.value.trim()) });
      if (flCtxGuard.matches(snap, flCurrentCtx())) flList();
    } catch (e) { flState(en("失败: ") + e, "err"); }
  };
  if ($("fl-del")) $("fl-del").onclick = async () => {
    if (!flIsNet()) return toast(en("「删除」只在 FTP / FTPS 下可用"));
    const name = flSelectedName;
    if (!name) return toast(en("先在列表里选一个"));
    const bound = flCtxGuard.boundNetTarget();
    if (!bound || bound.netId !== flNetId || !flCtxGuard.matchesDraft(flReadNetDraft())) {
      const msg = en("连接目标已修改，请重新连接后再删除");
      flState(msg, "err");
      toast(msg, true);
      return;
    }
    const it = flEntries.find((x) => x.name === name);
    const dir = flDirOf || ($("fl-dir").value.trim() || "/");
    const snap = flCtxGuard.capture({ ...flCurrentCtx(), dir, targetLabel: bound.label });
    const path = joinPath(dir, name);
    const r = await agDialog({
      title: en("删除"),
      text: `${en("目标：")}${snap.targetLabel}\n${en("路径：")}${path}${it && it.is_dir ? en("（目录）") : ""}\n\n${en("确定永久删除？删除后无法恢复。")}`,
      danger: true,
      okText: en("删除"),
    });
    if (!r.ok) return;
    if (!flCtxGuard.matches(snap, flCurrentCtx()) || !flCtxGuard.matchesDraft(flReadNetDraft())) {
      const msg = en("文件连接或模式已变更，删除已取消");
      flState(msg, "err");
      toast(msg, true);
      return;
    }
    try {
      await invoke("netfs_delete", { id: snap.netId, path, isDir: !!(it && it.is_dir) });
      if (flCtxGuard.matches(snap, flCurrentCtx())) flList();
    } catch (e) { flState(en("失败: ") + e, "err"); }
  };
  if ($("fl-tftp-go")) $("fl-tftp-go").onclick = () => tftpSrvCtrl.start();
  if ($("fl-tftp-stop")) $("fl-tftp-stop").onclick = () => tftpSrvCtrl.stop();
  if ($("fl-tftp-pick")) $("fl-tftp-pick").onclick = async () => {
    const p = await dlgOpen({ directory: true, multiple: false, title: en("选 TFTP 根目录") });
    if (p) {
      $("fl-tftp-root").value = typeof p === "string" ? p : p.path;
      tftpSrvCtrl.invalidateConfirmation();
    }
  };
  if ($("fl-tftp-root")) $("fl-tftp-root").addEventListener("input", () => tftpSrvCtrl.invalidateConfirmation());
  if ($("fl-tftp-port")) $("fl-tftp-port").addEventListener("input", () => tftpSrvCtrl.invalidateConfirmation());
  if ($("fl-tftp-write")) $("fl-tftp-write").onchange = () => { void tftpSrvCtrl.onWriteCheckboxChanged(); };

  if ($("fl-pick")) $("fl-pick").onclick = async () => {
    const pickSeq = ++flPreviewSeq;
    try {
      const p = await dlgOpen({ title: "选择要发到设备的文件", multiple: false, directory: false });
      if (!p || pickSeq !== flPreviewSeq) return;
      const path0 = typeof p === "string" ? p : p.path;
      const name = path0.replace(/^.*[\\/]/, "");
      const buf = await readFile(path0);
      if (pickSeq !== flPreviewSeq) return;
      flSendFile = { name, bytes: Array.from(buf) };
      if (!$("fl-send-path").value.trim()) {
        const dir = flDirOf || ($("fl-dir").value.trim() || "/");
        $("fl-send-path").value = joinPath(dir, name);
      }
      flState(`待发送 ${name}   ${flSendFile.bytes.length} B`);
      flTryPreviewBytes(name, buf, pickSeq);
    } catch (e) {
      if (pickSeq === flPreviewSeq) {
        flClearCodePreview({ bumpSeq: false, clearMeta: true });
        flState("选文件失败: " + e, "err");
      }
    }
  };
  if ($("fl-send")) $("fl-send").onclick = async () => {
    if (!flSendFile) { toast(en("先选一个本机文件")); return; }
    const path = $("fl-send-path").value.trim();
    if (!path) { toast(en("填一下设备上的目标路径")); return; }
    const snap = flCtxGuard.capture({ ...flCurrentCtx(), dir: flDirOf || $("fl-dir").value.trim() || "/" });
    const bytes = flSendFile.bytes;
    const n = bytes.length;
    const tftpHostSnap = snap.mode === "tftp" ? ($("fl-net-host")?.value.trim() || "") : null;
    const tftpPortSnap = flNetPort();
    const tftpLocalSnap = $("fl-iface") ? $("fl-iface").value || null : null;
    flState(`发送中 ... ${path}`);
    try {
      let crc;
      if (FL_NET_MODES.includes(snap.mode)) {
        const r = await invoke("netfs_put", {
          id: snap.netId, path, data: bytes,
          tftpHost: tftpHostSnap,
          tftpPort: tftpPortSnap,
          tftpLocal: tftpLocalSnap,
        });
        crc = r.crc32;
      } else {
        crc = await invoke("device_upload", { path, data: bytes });
      }
      if (!flCtxGuard.matches(snap, flCurrentCtx())) return;
      flState(`已发送 ${n} B  crc32=${hex8(crc)}`, "ok");
      void notify({ level: "success", title: en("文件管理"), message: `${path} (${n} B · CRC32 ${hex8(crc)})`, duration: 3400, dedupeKey: "fl-xfer" });
      flList();
    } catch (e) {
      if (!flCtxGuard.matches(snap, flCurrentCtx())) return;
      flState("失败: " + e, "err");
      toast(String(e), true);
    }
  };
  if ($("fl-list")) $("fl-list").onclick = flList;
  if ($("fl-pull")) $("fl-pull").onclick = flPull;
  if ($("fl-dir")) $("fl-dir").onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") flList(); };
  if ($("fl-up")) $("fl-up").onclick = () => {
    const d = ($("fl-dir").value.trim() || "/").replace(/\/+$/, "");
    const i = d.lastIndexOf("/");
    $("fl-dir").value = i <= 0 ? "/" : d.slice(0, i);
    flList();
  };

  if (typeof listen === "function") {
    void listen("tftp://log", (ev) => {
      const p = ev.payload || {};
      if (p.text) tftpSrvLog(String(p.text));
    });
    void listen("tftp://state", (ev) => {
      tftpSrvCtrl.onExternalState(ev.payload);
    });
  }

  flRestorePrefs();
  flRenderBreadcrumbs();
  flSyncPreviewMeta();
  flSyncButtons(flLastMainConnected);

  return {
    onShow() {
      flRenderBreadcrumbs();
      if (!flIsNet()) {
        syncPaneCtl("fl");
        if (!flEntries.length) void flList();
      }
      flSyncButtons(flLastMainConnected);
    },
    syncButtons: flSyncButtons,
    resetView: (msg = "未连接") => flResetFileView(msg),
    netStatus: () => ({ netId: flNetId, opening: flNetOpening }),
    getPreviewSlot: () => ({
      drawer: $("fl-preview-drawer"),
      codeEl: $("fl-preview-code"),
      outlineEl: $("fl-preview-outline-slot"),
      selectedEntry: flEntries.find((x) => x.name === flSelectedName) || null,
    }),
    setPreviewContent(opts = {}) {
      void flMountCodePreview(opts);
    },
    previewCode: flMountCodePreview,
    canReplayColdAction: (before, after) => shouldReplayFilesColdAction(before, after),
    canReplayColdChange: (before, after) => shouldReplayFilesColdChange(before, after),
    canRunColdOnShow: (visitGen, currentVisitGen, currentTab) => shouldRunFilesOnShow(visitGen, currentVisitGen, currentTab),
  };
}
