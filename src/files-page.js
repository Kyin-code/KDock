import {
  applyFilesPrefs,
  createFilesContextGuard,
  createFtpTransferQueue,
  createTftpServerController,
  findDownloadPathConflict,
  FTP_ONLY_MODES,
  isFtpOnlyMode,
  isSafeLocalFileName,
  joinLocalPath,
  normalizeLocalPath,
  normalizeLocalPathKey,
  parentLocalPath,
  shouldAutoLoadLocalOnShow,
  shouldRefreshLocalAfterDownload,
  shouldReplayFilesColdAction,
  shouldReplayFilesColdChange,
  shouldRunFilesOnShow,
} from "./files-guard.js";
import { positionViewportOverlay } from "./viewport-overlay.js";

if (typeof document !== "undefined" && document.head && !document.head.querySelector('link[data-kdock-style="files-page"]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.setAttribute("data-kdock-style", "files-page");
  link.href = new URL("./styles/files-page.css", import.meta.url).href;
  document.head.appendChild(link);
}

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
  let flLocalDir = "";
  let flLocalState = "idle"; // "idle" | "loading" | "ready" | "error"
  let flLocalInFlight = 0;
  let flLocalEntries = [];
  let flLocalSelectedPath = "";
  let flLocalFilterQuery = "";
  let flLocalEmptyMsg = "点击浏览或输入本机目录";
  let flFzMounted = false;
  let flDockCtrl = null;
  let flDockActiveTab = "queue";
  let flDockCollapsed = true;
  let flCtxMenuCleanup = null;
  let flLocalListSeq = 0;
  const FL_MAX_PREVIEW_BYTES = 512 * 1024;
  const flUtf8Encoder = new TextEncoder();
  const flUtf8ByteLength = (str) => flUtf8Encoder.encode(str).byteLength;
  const isEnglish = () => typeof document !== "undefined" && document.documentElement?.dataset?.lang === "en";
  const pick = (zh, enText) => (isEnglish() ? enText : zh);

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
      row.ondblclick = () => {
        flSelectName(it.name);
        if (flFzMounted) {
          if (it.is_dir) {
            const dir = flDirOf || ($("fl-dir")?.value?.trim() || "/");
            if ($("fl-dir")) $("fl-dir").value = joinPath(dir, it.name);
            void flList();
          } else {
            void flQueueDownload(it);
          }
        } else {
          void flPull();
        }
      };
      if (flFzMounted) {
        row.draggable = !it.is_dir;
        row.ondragstart = (ev) => {
          if (it.is_dir) { ev.preventDefault(); return; }
          flSelectName(it.name);
          ev.dataTransfer?.setData("application/x-kdock-ftp", JSON.stringify({
            side: "remote",
            name: it.name,
            size: Number(it.size) || 0,
            path: joinPath(flDirOf || $("fl-dir")?.value?.trim() || "/", it.name),
          }));
        };
        row.oncontextmenu = (ev) => {
          ev.preventDefault();
          flSelectName(it.name);
          flOpenRemoteContextMenu(ev, it);
        };
      }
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
    if (flFzMounted && $("fl-close")) $("fl-close").disabled = !netOn && !flNetOpening;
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
    flCloseContextMenu();
    const oldId = flNetId;
    if (oldId) transferQueue.cancelSession(oldId);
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
      if (flFzMounted) {
        const it = flEntries.find((x) => x.name === flSelectedName);
        if (!it) return;
        if (it.is_dir) {
          const dir = flDirOf || ($("fl-dir")?.value?.trim() || "/");
          if ($("fl-dir")) $("fl-dir").value = joinPath(dir, it.name);
          void flList();
        } else {
          void flQueueDownload(it);
        }
      } else {
        void flPull();
      }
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
    void listen("netfs://progress", (ev) => {
      transferQueue.onProgress(ev.payload);
    });
  }

  /* ==================== FileZilla Dual-Pane FTP/FTPS Workbench (REQ-09) ==================== */
  const flPreGetInFlight = new Set();
  const flPreGetCancelled = new Set();
  const flPreGetNeedsClose = new Set();
  const transferQueue = createFtpTransferQueue({
    runUpload: (job) => invoke("netfs_put_file", {
      id: job.sessionId,
      path: job.remotePath,
      localPath: job.localPath,
      transferId: job.transferId,
    }),
    runDownload: async (job) => {
      const isJobAborted = () => (
        flPreGetCancelled.has(job.transferId)
        || job.cancelRequested
        || job.cancelState === "requested"
        || job.cancelState === "accepted"
        || !flNetId
        || flNetId !== job.sessionId
      );
      if (isJobAborted()) {
        flPreGetCancelled.delete(job.transferId);
        throw new Error(pick("下载已取消或会话已断开", "Download cancelled or session disconnected"));
      }
      // Strictly fail-closed pre-write verification when overwrite wasn't explicitly confirmed
      if (!job.overwriteConfirmed) {
        const destDir = job.localPath ? parentLocalPath(job.localPath) : "";
        if (!destDir) {
          const msg = pick("无法校验目标保存目录，已中止下载，请刷新本机目录后重试", "Cannot verify destination directory; download aborted — refresh local folder and retry");
          toast(msg, true);
          throw new Error(msg);
        }
        let fresh;
        flPreGetInFlight.add(job.transferId);
        try {
          fresh = await invoke("netfs_local_list", { path: destDir });
        } catch (err) {
          if (isJobAborted()) {
            flPreGetCancelled.delete(job.transferId);
            throw new Error(pick("下载已取消或会话已断开", "Download cancelled or session disconnected"));
          }
          const msg = pick(
            `无法校验目标目录（${err?.message || err}），已中止下载，请刷新后重试`,
            `Destination directory verification failed (${err?.message || err}); download aborted — refresh and retry`,
          );
          toast(msg, true);
          throw new Error(msg);
        } finally {
          flPreGetInFlight.delete(job.transferId);
        }
        if (isJobAborted()) {
          flPreGetCancelled.delete(job.transferId);
          throw new Error(pick("下载已取消或会话已断开", "Download cancelled or session disconnected"));
        }
        if (!Array.isArray(fresh)) {
          const msg = pick("目标目录校验结果异常，已中止下载，请刷新本机目录后重试", "Invalid destination directory listing; download aborted — refresh local folder and retry");
          toast(msg, true);
          throw new Error(msg);
        }
        const hit = findDownloadPathConflict({
          targetPath: job.localPath,
          localEntries: fresh,
          localDir: destDir,
        });
        if (hit?.kind === "existing") {
          const msg = pick("目标文件已存在且未确认覆盖，已中止下载", "Target file already exists without overwrite confirmation; download aborted");
          toast(msg, true);
          throw new Error(msg);
        }
      }
      return invoke("netfs_get", {
        id: job.sessionId,
        path: job.remotePath,
        saveTo: job.localPath,
        transferId: job.transferId,
      });
    },
    cancelRemote: (id, transferId) => {
      if (flPreGetInFlight.has(transferId)) {
        flPreGetCancelled.add(transferId);
        flPreGetNeedsClose.add(transferId);
        return Promise.resolve(true);
      }
      return invoke("netfs_cancel", { id, transferId });
    },
    onChange: () => flRenderTransferQueue(),
    onJobDone: (job, res) => {
      const bytes = Number(res?.bytes ?? job.doneBytes) || 0;
      const msg = job.direction === "upload"
        ? pick(`已上传 ${job.name} (${flFormatBytes(bytes)})`, `Uploaded ${job.name} (${flFormatBytes(bytes)})`)
        : pick(`已下载 ${job.name} (${flFormatBytes(bytes)})`, `Downloaded ${job.name} (${flFormatBytes(bytes)})`);
      flState(msg, "ok");
      toast(msg, false);
      if (job.direction === "upload" && flNetId === job.sessionId) void flList();
      if (job.direction === "download") {
        if (shouldRefreshLocalAfterDownload({
          localState: flLocalState,
          localDir: flLocalDir,
          inFlightCount: flLocalInFlight,
          targetLocalPath: job.localPath,
        })) {
          void flListLocal(flLocalDir, { silent: true });
        }
        if (bytes > 0 && bytes <= FL_MAX_PREVIEW_BYTES && classifyFileBadge({ name: job.name, is_dir: false }).lang) {
          const seq = ++flPreviewSeq;
          void readFile(job.localPath).then((buf) => flTryPreviewBytes(job.name, buf, seq)).catch(() => {});
        }
      }
    },
    onCancelledSession: (sid, job) => {
      const needsClose = Boolean(job && flPreGetNeedsClose.delete(job.transferId));
      if (!sid) return;
      transferQueue.cancelSession(sid);
      if (flNetId === sid) {
        flNetId = 0;
        flCtxGuard.invalidateConnection();
        flResetFileView(pick("传输已取消，请重新连接", "Transfer cancelled — please reconnect"), { invalidate: false });
        flSyncButtons();
        void refreshStats();
        if (needsClose) {
          void invoke("netfs_close", { id: sid }).catch(() => {});
        }
        flState(pick("传输已取消，请重新连接会话", "Transfer cancelled — please reconnect"), "err");
        toast(pick("FTP 传输已取消，请重新连接", "FTP transfer cancelled; please reconnect"), true);
      }
    },
  });

  function flCloseContextMenu() {
    if (flCtxMenuCleanup) {
      const fn = flCtxMenuCleanup;
      flCtxMenuCleanup = null;
      fn();
    }
  }

  function flShowContextMenu(ev, items) {
    flCloseContextMenu();
    if (typeof document === "undefined" || !document.body) return;
    const menu = document.createElement("div");
    menu.className = "fz-ctx-menu";
    menu.setAttribute("role", "menu");
    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "fz-ctx-sep";
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      btn.textContent = item.label;
      if (item.danger) btn.className = "danger";
      if (item.disabled) btn.disabled = true;
      btn.onclick = () => {
        flCloseContextMenu();
        void item.action?.();
      };
      menu.appendChild(btn);
    }
    const anchor = document.createElement("span");
    anchor.style.cssText = `position:fixed;left:${Math.round(ev.clientX)}px;top:${Math.round(ev.clientY)}px;width:1px;height:1px;pointer-events:none;opacity:0;`;
    document.body.append(anchor, menu);
    positionViewportOverlay(menu, anchor, { preferredSide: "bottom", preferredAlign: "start", gap: 2, margin: 8 });
    const onPointerDown = (e) => {
      if (!menu.contains(e.target)) flCloseContextMenu();
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        flCloseContextMenu();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", flCloseContextMenu, { once: true });
    flCtxMenuCleanup = () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", flCloseContextMenu);
      menu.remove();
      anchor.remove();
    };
  }

  function flQueueUpload(localItem) {
    if (!localItem || localItem.is_dir) return;
    if (!flNetId) {
      toast(pick("请先连接 FTP / FTPS 服务器", "Connect to an FTP / FTPS server first"), true);
      return;
    }
    const remoteDir = flDirOf || ($("fl-dir")?.value?.trim() || "/");
    const remotePath = joinPath(remoteDir, localItem.name);
    flOpenDockTab("queue");
    transferQueue.enqueue({
      direction: "upload",
      sessionId: flNetId,
      localPath: localItem.path,
      remotePath,
      name: localItem.name,
      totalBytes: Number(localItem.size) || 0,
    });
  }

  async function flQueueDownload(remoteItem) {
    if (!remoteItem || remoteItem.is_dir) return;
    if (!flNetId) {
      toast(pick("请先连接 FTP / FTPS 服务器", "Connect to an FTP / FTPS server first"), true);
      return;
    }
    if (!isSafeLocalFileName(remoteItem.name)) {
      toast(pick("远端文件名包含非法路径字符，已阻止下载", "Remote filename contains unsafe path segments; download blocked"), true);
      return;
    }
    if (flLocalState !== "ready" || !flLocalDir) {
      toast(pick("本机目录加载中或不可用，无法直接保存（请先选择有效的本机目录）", "Local directory is loading or unavailable; select a valid local folder first"), true);
      return;
    }
    const snapNetId = flNetId;
    const snapLocalDir = flLocalDir;
    const remoteDir = flDirOf || ($("fl-dir")?.value?.trim() || "/");
    const remotePath = joinPath(remoteDir, remoteItem.name);
    let saveTo = "";
    try {
      saveTo = joinLocalPath(snapLocalDir, remoteItem.name);
    } catch (e) {
      toast(String(e?.message || e), true);
      return;
    }
    const conflict = findDownloadPathConflict({
      targetPath: saveTo,
      localEntries: flLocalEntries,
      localDir: snapLocalDir,
      queueJobs: transferQueue.list(),
    });
    if (conflict?.kind === "queued") {
      toast(pick("队列中已有指向同一本机路径的下载任务，请等待完成后再试", "A queued or running download already targets this local path"), true);
      return;
    }
    let overwriteConfirmed = false;
    if (conflict?.kind === "existing") {
      const ok = await agConfirm(
        pick(`本机目录已存在「${remoteItem.name}」，确定覆盖吗？`, `Local file "${remoteItem.name}" already exists. Overwrite?`),
        pick("确认覆盖本机文件", "Overwrite Local File"),
        true,
        pick("覆盖", "Overwrite"),
      );
      if (!ok) return;
      if (flNetId !== snapNetId || flLocalState !== "ready" || normalizeLocalPathKey(flLocalDir) !== normalizeLocalPathKey(snapLocalDir)) {
        toast(pick("会话或本机目录已变更，下载已取消", "Session or local directory changed; download cancelled"), true);
        return;
      }
      const postConflict = findDownloadPathConflict({
        targetPath: saveTo,
        queueJobs: transferQueue.list(),
      });
      if (postConflict?.kind === "queued") {
        toast(pick("队列中已有指向同一本机路径的下载任务，已取消重复入队", "A queued or running download already targets this local path"), true);
        return;
      }
      overwriteConfirmed = true;
    }
    flOpenDockTab("queue");
    try {
      transferQueue.enqueue({
        direction: "download",
        sessionId: snapNetId,
        localPath: saveTo,
        remotePath,
        name: remoteItem.name,
        totalBytes: Number(remoteItem.size) || 0,
        overwriteConfirmed,
      });
    } catch (e) {
      toast(String(e?.message || e), true);
    }
  }

  async function flRenameRemote(remoteItem) {
    if (!remoteItem || !flNetId) return;
    const dir = flDirOf || ($("fl-dir")?.value?.trim() || "/");
    const snap = flCtxGuard.capture({ ...flCurrentCtx(), dir });
    const res = await agDialog({
      title: pick("重命名远端项", "Rename remote item"),
      text: `${pick("原名称：", "Current: ")}${remoteItem.name}`,
      input: true,
      def: remoteItem.name,
    });
    const nextName = res?.ok ? String(res.value || "").trim() : "";
    if (!nextName || nextName === remoteItem.name) return;
    if (!flCtxGuard.matches(snap, flCurrentCtx())) return;
    try {
      await invoke("netfs_rename", {
        id: snap.netId,
        from: joinPath(dir, remoteItem.name),
        to: joinPath(dir, nextName),
      });
      if (flCtxGuard.matches(snap, flCurrentCtx())) void flList();
    } catch (e) {
      flState(`${pick("重命名失败: ", "Rename failed: ")}${e}`, "err");
      toast(String(e), true);
    }
  }

  function flOpenLocalContextMenu(ev, item) {
    const isFile = Boolean(item && !item.is_dir);
    flShowContextMenu(ev, [
      {
        label: pick("上传到远端", "Upload to Remote"),
        disabled: !isFile || !flNetId,
        action: () => flQueueUpload(item),
      },
      {
        label: pick("打开目录", "Open Directory"),
        disabled: !item?.is_dir,
        action: () => flListLocal(item.path),
      },
      { sep: true },
      {
        label: pick("刷新本机目录", "Refresh Local"),
        action: () => flListLocal(flLocalDir || $("fl-local-dir")?.value || ""),
      },
      {
        label: pick("复制本机路径", "Copy Local Path"),
        disabled: !item?.path,
        action: async () => {
          try {
            await navigator.clipboard?.writeText?.(item.path);
            toast(pick("已复制本机路径", "Local path copied"));
          } catch (_) {}
        },
      },
    ]);
  }

  function flOpenRemoteContextMenu(ev, item) {
    const isFile = Boolean(item && !item.is_dir);
    const hasNet = Boolean(flNetId);
    flShowContextMenu(ev, [
      {
        label: pick("下载到本机", "Download to Local"),
        disabled: !isFile || !hasNet || flLocalState !== "ready" || !isSafeLocalFileName(item?.name),
        action: () => flQueueDownload(item),
      },
      {
        label: pick("进入目录", "Open Directory"),
        disabled: !item?.is_dir || !hasNet,
        action: () => {
          $("fl-dir").value = joinPath(flDirOf || $("fl-dir")?.value?.trim() || "/", item.name);
          void flList();
        },
      },
      { sep: true },
      {
        label: pick("新建目录", "New Folder"),
        disabled: !hasNet,
        action: () => $("fl-mkdir")?.click(),
      },
      {
        label: pick("重命名", "Rename"),
        disabled: !item || !hasNet,
        action: () => flRenameRemote(item),
      },
      {
        label: pick("删除", "Delete"),
        danger: true,
        disabled: !item || !hasNet,
        action: () => $("fl-del")?.click(),
      },
      { sep: true },
      {
        label: pick("刷新远端目录", "Refresh Remote"),
        disabled: !hasNet,
        action: () => flList(),
      },
      {
        label: pick("复制远端路径", "Copy Remote Path"),
        disabled: !item,
        action: async () => {
          const p = joinPath(flDirOf || $("fl-dir")?.value?.trim() || "/", item.name);
          try {
            await navigator.clipboard?.writeText?.(p);
            toast(pick("已复制远端路径", "Remote path copied"));
          } catch (_) {}
        },
      },
    ]);
  }

  function flFmtLocalMtime(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return "";
    const d = new Date(n * 1000);
    const pad2 = (v) => String(v).padStart(2, "0");
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function flRenderLocalItems() {
    const list = $("fl-local-items");
    if (!list) return;
    list.textContent = "";
    const visible = filterFileEntries(flLocalEntries, flLocalFilterQuery);
    const cntEl = $("fl-local-count");
    if (cntEl) cntEl.textContent = flLocalFilterQuery.trim() ? `${visible.length}/${flLocalEntries.length}` : (flLocalEntries.length ? String(flLocalEntries.length) : "");
    if (!flLocalEntries.length) {
      const empty = document.createElement("div");
      empty.className = "fl-empty";
      empty.textContent = flLocalEmptyMsg;
      list.appendChild(empty);
      return;
    }
    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "fl-empty";
      empty.textContent = pick("没有匹配的本机文件", "No matching local files");
      list.appendChild(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    visible.forEach((it, idx) => {
      const row = document.createElement("div");
      const badgeInfo = classifyFileBadge(it);
      const isSel = it.path === flLocalSelectedPath;
      row.id = `fl-local-opt-${idx}`;
      row.className = "fl-row" + (isSel ? " selected" : "");
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(isSel));
      row.dataset.path = it.path;
      row.dataset.name = it.name;
      if (it.is_dir) row.dataset.dir = "1";
      row.draggable = !it.is_dir;

      const badge = document.createElement("span");
      badge.className = `fl-badge is-${badgeInfo.kind}`;
      badge.textContent = badgeInfo.label;
      const nameEl = document.createElement("span");
      nameEl.className = "fl-col-name";
      nameEl.textContent = it.name;
      nameEl.title = it.path;
      const sizeEl = document.createElement("span");
      sizeEl.className = "fl-col-size";
      sizeEl.textContent = it.is_dir ? "—" : flFormatBytes(it.size);
      const timeEl = document.createElement("span");
      timeEl.className = "fl-col-time";
      timeEl.textContent = flFmtLocalMtime(it.mtime);
      row.append(badge, nameEl, sizeEl, timeEl);

      row.onclick = () => {
        flLocalSelectedPath = it.path;
        for (const r of list.querySelectorAll(".fl-row")) {
          const active = r.dataset.path === flLocalSelectedPath;
          r.classList.toggle("selected", active);
          r.setAttribute("aria-selected", String(active));
        }
      };
      row.ondblclick = () => {
        if (it.is_dir) void flListLocal(it.path);
        else flQueueUpload(it);
      };
      row.ondragstart = (ev) => {
        if (it.is_dir) { ev.preventDefault(); return; }
        ev.dataTransfer?.setData("application/x-kdock-ftp", JSON.stringify({
          side: "local",
          name: it.name,
          size: Number(it.size) || 0,
          path: it.path,
        }));
      };
      row.oncontextmenu = (ev) => {
        ev.preventDefault();
        flLocalSelectedPath = it.path;
        row.click();
        flOpenLocalContextMenu(ev, it);
      };
      frag.appendChild(row);
    });
    list.appendChild(frag);
  }

  async function flListLocal(targetPath, { silent = false } = {}) {
    const norm = normalizeLocalPath(targetPath || $("fl-local-dir")?.value || flLocalDir || "C:\\");
    if (!norm) return;
    const seq = ++flLocalListSeq;
    flLocalInFlight += 1;
    flLocalState = "loading";
    flLocalDir = "";
    flLocalEntries = [];
    flLocalEmptyMsg = pick("读取本机目录中…", "Loading local directory…");
    flRenderLocalItems();
    if ($("fl-local-dir")) $("fl-local-dir").value = norm;
    try {
      const items = await invoke("netfs_local_list", { path: norm });
      if (seq !== flLocalListSeq) return;
      flLocalDir = norm;
      flLocalState = "ready";
      flLocalEntries = Array.isArray(items) ? items : [];
      flLocalEmptyMsg = pick("（本机目录为空）", "(Local directory is empty)");
      try {
        localStorage.setItem("kdock_fl_local_dir", norm);
        localStorage.setItem("kdock_save_dir", norm);
      } catch (_) {}
      if ($("fl-save-dir")) $("fl-save-dir").value = norm;
      flRenderLocalItems();
    } catch (e) {
      if (seq !== flLocalListSeq) return;
      flLocalState = "error";
      flLocalDir = "";
      flLocalEntries = [];
      flLocalEmptyMsg = `${pick("无法读取目录：", "Cannot read directory: ")}${e}`;
      flRenderLocalItems();
      if (!silent) toast(String(e), true);
    } finally {
      flLocalInFlight = Math.max(0, flLocalInFlight - 1);
    }
  }

  function flSyncDockUi() {
    const dockEl = $("fz-dock");
    const bodyEl = $("fz-dock-body");
    const toggleBtn = $("fz-dock-toggle");
    if (!dockEl || !bodyEl) return;
    dockEl.dataset.collapsed = flDockCollapsed ? "1" : "0";
    bodyEl.hidden = flDockCollapsed;
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", String(!flDockCollapsed));
      toggleBtn.textContent = flDockCollapsed ? pick("展开 ▴", "Expand ▴") : pick("收起 ▾", "Collapse ▾");
    }
    for (const btn of dockEl.querySelectorAll(".fz-dock-tab")) {
      btn.setAttribute("aria-selected", String(!flDockCollapsed && btn.dataset.fzTab === flDockActiveTab));
    }
    for (const panel of bodyEl.querySelectorAll(".fz-dock-panel")) {
      panel.hidden = flDockCollapsed || panel.dataset.fzPanel !== flDockActiveTab;
    }
  }

  function flOpenDockTab(tabId) {
    flDockActiveTab = tabId || "queue";
    flDockCollapsed = false;
    if (flDockCtrl) flDockCtrl.openPanel(flDockActiveTab, { panelId: flDockActiveTab });
    flSyncDockUi();
  }

  function flToggleDock(forceCollapsed = null) {
    flDockCollapsed = forceCollapsed == null ? !flDockCollapsed : Boolean(forceCollapsed);
    if (flDockCtrl) {
      if (!flDockCollapsed && !flDockCtrl.getState().activeId) {
        flDockCtrl.openPanel(flDockActiveTab, { panelId: flDockActiveTab });
      } else {
        flDockCtrl.setCollapsed(flDockCollapsed, { animate: false });
      }
    }
    flSyncDockUi();
  }

  function flRenderTransferQueue() {
    if (!flFzMounted) return;
    const all = transferQueue.list();
    const active = all.filter((j) => j.status === "running" || j.status === "queued");
    const done = all.filter((j) => j.status !== "running" && j.status !== "queued").reverse();
    if ($("fz-q-badge")) $("fz-q-badge").textContent = String(active.length);
    if ($("fz-h-badge")) $("fz-h-badge").textContent = String(done.length);

    const renderList = (boxId, items, emptyText) => {
      const box = $(boxId);
      if (!box) return;
      box.textContent = "";
      if (!items.length) {
        const p = document.createElement("p");
        p.className = "hint";
        p.textContent = emptyText;
        box.appendChild(p);
        return;
      }
      const frag = document.createDocumentFragment();
      for (const job of items) {
        const row = document.createElement("div");
        row.className = "fz-job-row";
        row.dataset.transferId = job.transferId;
        const dir = document.createElement("span");
        dir.className = "fz-job-dir";
        dir.textContent = job.direction === "upload" ? "↑" : "↓";
        dir.title = job.direction === "upload" ? pick("上传", "Upload") : pick("下载", "Download");

        const pathEl = document.createElement("span");
        pathEl.className = "fz-job-path";
        pathEl.textContent = job.direction === "upload"
          ? `${job.name} → ${job.remotePath}`
          : `${job.remotePath} → ${job.name}`;
        pathEl.title = `${job.localPath} ↔ ${job.remotePath}`;

        const prog = document.createElement("div");
        prog.className = "fz-job-prog";
        const bar = document.createElement("div");
        bar.className = "fz-job-bar";
        const fill = document.createElement("i");
        const pct = job.status === "done"
          ? 100
          : (job.totalBytes > 0 ? Math.min(100, Math.round((job.doneBytes / job.totalBytes) * 100)) : (job.status === "running" ? 25 : 0));
        fill.style.width = `${pct}%`;
        bar.appendChild(fill);
        const bytesEl = document.createElement("span");
        bytesEl.className = "fz-job-bytes";
        bytesEl.textContent = job.totalBytes > 0
          ? `${flFormatBytes(job.doneBytes)} / ${flFormatBytes(job.totalBytes)} (${pct}%)`
          : flFormatBytes(job.doneBytes);
        prog.append(bar, bytesEl);

        const st = document.createElement("span");
        st.className = "fz-job-status" + (job.status === "done" ? " ok" : job.status === "error" || job.status === "cancelled" ? " err" : "");
        st.textContent = job.status === "running"
          ? (job.cancelState === "requested" || job.cancelState === "accepted" ? pick("取消中…", "Cancelling…") : pick("传输中", "Transferring"))
          : job.status === "queued" ? pick("排队中", "Queued")
          : job.status === "done" ? pick("已完成", "Done")
          : job.status === "cancelled" ? pick("已取消", "Cancelled")
          : (job.error || pick("失败", "Failed"));
        st.title = st.textContent;

        const act = document.createElement("button");
        act.type = "button";
        act.className = "btn tiny" + (job.status === "running" || job.status === "queued" ? " danger" : "");
        if (job.status === "running" || job.status === "queued") {
          act.textContent = pick("取消", "Cancel");
          act.disabled = job.cancelState === "requested" || job.cancelState === "accepted";
          act.onclick = () => void transferQueue.cancel(job.transferId);
        } else {
          act.hidden = true;
        }
        row.append(dir, pathEl, prog, st, act);
        frag.appendChild(row);
      }
      box.appendChild(frag);
    };
    renderList("fz-queue-list", active, pick("当前没有正在进行或排队的传输（双击或右键文件即可上传/下载）", "No active or queued transfers (double-click or right-click files to transfer)"));
    renderList("fz-history-list", done, pick("暂无已完成或失败的传输记录", "No completed or failed transfers yet"));
  }

  function flSyncFtpConnectTls() {
    const tlsWrap = $("fz-tls-wrap");
    if (!tlsWrap) return;
    const m = $("fl-mode")?.value || "ftp";
    tlsWrap.hidden = m !== "ftps" && m !== "ftps_implicit";
    if ($("fl-net-port") && !$("fl-net-port").value.trim()) {
      $("fl-net-port").placeholder = m === "ftps_implicit" ? "990" : "21";
    }
  }

  function mountFileZillaWorkbench() {
    if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
    const work = document.querySelector('.workpane[data-work="files"]');
    const param = document.querySelector('.parampane[data-param="files"]');
    if (!work || !param || work.dataset.v5FilesMounted === "1") return;
    work.dataset.v5FilesMounted = "1";
    flFzMounted = true;

    const mk = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    const fzLabelUpdaters = [];
    const bindLabel = (el, zh, enText, attr = "text") => {
      const apply = () => {
        const val = pick(zh, enText);
        if (attr === "text") el.textContent = val;
        else if (attr === "placeholder") el.placeholder = val;
        else if (attr === "title") el.title = val;
        else el.setAttribute(attr, val);
      };
      apply();
      fzLabelUpdaters.push(apply);
      return el;
    };

    // Restrict visible protocol choices strictly to FTP / FTPS in the new FileZilla workbench
    const modeSel = $("fl-mode");
    if (modeSel) {
      for (const opt of [...modeSel.options]) {
        const ok = isFtpOnlyMode(opt.value);
        opt.hidden = !ok;
        opt.disabled = !ok;
      }
      if (!isFtpOnlyMode(modeSel.value)) {
        const wasTftp = modeSel.value === "tftp";
        modeSel.value = "ftp";
        if (wasTftp && $("fl-net-port") && $("fl-net-port").value.trim() === "69") {
          $("fl-net-port").value = "";
        }
        switchPaneMode("fl", "ftp");
      }
    }

    // 1. Top Single-Row FileZilla Quick-Connect Bar
    const connectBar = mk("div", "fz-connect-bar");
    connectBar.id = "fz-connect-bar";
    const addQField = (zh, enText, inputEl) => {
      if (!inputEl) return;
      const f = mk("span", "fz-qfield");
      const lb = bindLabel(mk("label"), zh, enText);
      if (inputEl.id) lb.htmlFor = inputEl.id;
      f.append(lb, inputEl);
      connectBar.appendChild(f);
    };
    addQField("协议", "Proto", modeSel);
    addQField("主机", "Host", $("fl-net-host"));
    addQField("端口", "Port", $("fl-net-port"));
    addQField("用户", "User", $("fl-net-user"));
    addQField("密码", "Pass", $("fl-net-pass"));

    if ($("fl-net-insecure")) {
      const tlsLab = mk("label", "fz-tls-chk");
      tlsLab.id = "fz-tls-wrap";
      tlsLab.append($("fl-net-insecure"), bindLabel(mk("span"), "允许自签名", "Self-signed TLS"));
      connectBar.appendChild(tlsLab);
    }
    if ($("fl-open")) connectBar.appendChild($("fl-open"));
    if ($("fl-close")) connectBar.appendChild($("fl-close"));
    if ($("fl-state")) connectBar.appendChild($("fl-state"));

    // 2. Center Dual-Pane (Left Local Site + Right Remote Site)
    const dual = mk("div", "fz-dual");

    // Left Local Site
    const localPane = mk("section", "fz-pane");
    localPane.id = "fz-local-pane";
    const localHead = mk("div", "fz-pane-head");
    const localTag = bindLabel(mk("span", "fz-pane-tag"), "本机站点", "Local");
    const localUp = mk("button", "btn small", "↑");
    localUp.type = "button";
    localUp.id = "fl-local-up";
    bindLabel(localUp, "上级本机目录", "Parent local directory", "title");
    const localDirIn = mk("input", "dirinput");
    localDirIn.id = "fl-local-dir";
    localDirIn.placeholder = "C:\\";
    bindLabel(localDirIn, "本机目录", "Local directory", "aria-label");
    const localBrowse = mk("button", "btn small", "…");
    localBrowse.type = "button";
    localBrowse.id = "fl-local-browse";
    bindLabel(localBrowse, "选择本机目录", "Browse local folder", "title");
    const localRefresh = mk("button", "btn small", "↻");
    localRefresh.type = "button";
    localRefresh.id = "fl-local-refresh";
    bindLabel(localRefresh, "刷新本机目录", "Refresh local directory", "title");
    localHead.append(localTag, localUp, localDirIn, localBrowse, localRefresh);

    const localSub = mk("div", "fz-pane-sub");
    const localFilter = mk("input", "fz-local-filter");
    localFilter.type = "search";
    localFilter.id = "fl-local-filter";
    bindLabel(localFilter, "过滤本机文件…", "Filter local…", "placeholder");
    const localCount = mk("span", "fl-filter-count", "");
    localCount.id = "fl-local-count";
    localSub.append(localFilter, localCount);

    const localCols = mk("div", "fz-pane-list-head");
    localCols.append(
      bindLabel(mk("span"), "类型", "Type"),
      bindLabel(mk("span"), "名称", "Name"),
      bindLabel(mk("span"), "大小", "Size"),
      bindLabel(mk("span"), "修改时间", "Modified"),
    );
    const localList = mk("div", "fz-pane-list fl-list biglist");
    localList.id = "fl-local-items";
    localList.setAttribute("role", "listbox");
    localList.tabIndex = 0;
    bindLabel(localList, "本机文件列表", "Local files", "aria-label");
    localPane.append(localHead, localSub, localCols, localList);

    // Right Remote Site (reusing existing #fl-up, #fl-dir, #fl-list, #fl-mkdir, #fl-del, #fl-breadcrumbs, #fl-filter, #fl-items)
    const remotePane = mk("section", "fz-pane");
    remotePane.id = "fz-remote-pane";
    const remoteHead = mk("div", "fz-pane-head");
    remoteHead.dataset.helpTopic = "help-files-dir";
    const remoteTag = bindLabel(mk("span", "fz-pane-tag help-label"), "远端站点", "Remote");
    remoteHead.append(remoteTag);
    if ($("fl-reconnect")) bindLabel($("fl-reconnect"), "重新连接", "Reconnect");
    for (const id of ["fl-up", "fl-dir", "fl-list", "fl-mkdir", "fl-del", "fl-reconnect"]) {
      if ($(id)) remoteHead.appendChild($(id));
    }
    const remoteSub = mk("div", "fz-pane-sub");
    if ($("fl-breadcrumbs")) remoteSub.appendChild($("fl-breadcrumbs"));
    if ($("fl-filter")) remoteSub.appendChild($("fl-filter"));
    if ($("fl-filter-count")) remoteSub.appendChild($("fl-filter-count"));
    if ($("fl-filter-clear")) remoteSub.appendChild($("fl-filter-clear"));

    const remoteCols = mk("div", "fz-pane-list-head");
    remoteCols.append(
      bindLabel(mk("span"), "类型", "Type"),
      bindLabel(mk("span"), "名称", "Name"),
      bindLabel(mk("span"), "大小", "Size"),
      bindLabel(mk("span"), "时间", "Time"),
    );
    const remoteList = $("fl-items");
    if (remoteList) remoteList.classList.add("fz-pane-list");
    remotePane.append(remoteHead, remoteSub, remoteCols);
    if (remoteList) remotePane.appendChild(remoteList);

    // Drag & Drop between Local <-> Remote panes
    const bindDropPane = (paneEl, expectedSide, onDropItem) => {
      paneEl.addEventListener("dragover", (ev) => {
        if (!ev.dataTransfer?.types?.includes("application/x-kdock-ftp")) return;
        ev.preventDefault();
        paneEl.classList.add("is-drop-target");
      });
      paneEl.addEventListener("dragleave", () => paneEl.classList.remove("is-drop-target"));
      paneEl.addEventListener("drop", (ev) => {
        paneEl.classList.remove("is-drop-target");
        const raw = ev.dataTransfer?.getData("application/x-kdock-ftp");
        if (!raw) return;
        ev.preventDefault();
        try {
          const item = JSON.parse(raw);
          if (item?.side === expectedSide) onDropItem(item);
        } catch (_) {}
      });
    };
    bindDropPane(remotePane, "local", (item) => flQueueUpload(item));
    bindDropPane(localPane, "remote", (item) => void flQueueDownload(item));

    localList.addEventListener("contextmenu", (ev) => {
      if (ev.target === localList || ev.target.classList?.contains("fl-empty")) {
        ev.preventDefault();
        flOpenLocalContextMenu(ev, null);
      }
    });
    if (remoteList) {
      remoteList.addEventListener("contextmenu", (ev) => {
        if (ev.target === remoteList || ev.target.classList?.contains("fl-empty")) {
          ev.preventDefault();
          flOpenRemoteContextMenu(ev, null);
        }
      });
    }

    dual.append(localPane, remotePane);

    // 3. Bottom Collapsible Transfer Queue & Progress Dock (reusing createBottomDock)
    const dockEl = mk("section", "fz-dock");
    dockEl.id = "fz-dock";
    dockEl.dataset.collapsed = "1";
    const dockBar = mk("div", "fz-dock-bar");
    dockBar.setAttribute("role", "tablist");
    for (const [id, zh, enText, badgeId] of [
      ["queue", "传输队列", "Transfer Queue", "fz-q-badge"],
      ["history", "已完成 / 失败", "Completed / Failed", "fz-h-badge"],
      ["preview", "预览与大纲", "Preview & Outline", ""],
    ]) {
      const b = mk("button", "fz-dock-tab");
      b.type = "button";
      b.setAttribute("role", "tab");
      b.dataset.fzTab = id;
      b.setAttribute("aria-selected", "false");
      b.appendChild(bindLabel(mk("span"), zh, enText));
      if (badgeId) {
        const badge = mk("span", "fz-dock-badge", "0");
        badge.id = badgeId;
        b.appendChild(badge);
      }
      b.onclick = () => {
        if (!flDockCollapsed && flDockActiveTab === id) flToggleDock(true);
        else flOpenDockTab(id);
      };
      dockBar.appendChild(b);
    }
    dockBar.appendChild(mk("span", "grow"));
    const clearBtn = bindLabel(mk("button", "btn tiny"), "清空记录", "Clear Done");
    clearBtn.type = "button";
    clearBtn.id = "fz-q-clear";
    clearBtn.onclick = () => transferQueue.clearFinished();
    const toggleBtn = mk("button", "btn tiny", pick("展开 ▴", "Expand ▴"));
    toggleBtn.type = "button";
    toggleBtn.id = "fz-dock-toggle";
    toggleBtn.setAttribute("aria-expanded", "false");
    toggleBtn.onclick = () => flToggleDock();
    dockBar.append(clearBtn, toggleBtn);

    const dockBody = mk("div", "fz-dock-body");
    dockBody.id = "fz-dock-body";
    dockBody.hidden = true;
    const pQueue = mk("div", "fz-dock-panel");
    pQueue.dataset.fzPanel = "queue";
    const qList = mk("div", "fz-queue-list");
    qList.id = "fz-queue-list";
    pQueue.appendChild(qList);

    const pHist = mk("div", "fz-dock-panel");
    pHist.dataset.fzPanel = "history";
    pHist.hidden = true;
    const hList = mk("div", "fz-queue-list");
    hList.id = "fz-history-list";
    pHist.appendChild(hList);

    const pPrev = mk("div", "fz-dock-panel");
    pPrev.dataset.fzPanel = "preview";
    pPrev.hidden = true;
    const previewDrawer = $("fl-preview-drawer");
    if (previewDrawer) pPrev.appendChild(previewDrawer);

    dockBody.append(pQueue, pHist, pPrev);
    dockEl.append(dockBar, dockBody);

    // Clear old wrapper rows in workpane cleanly and mount FileZilla shell
    for (const old of [...work.children]) old.remove();
    work.append(connectBar, dual, dockEl);

    // Local pane events
    localUp.onclick = () => void flListLocal(parentLocalPath(flLocalDir || localDirIn.value || "C:\\"));
    localRefresh.onclick = () => void flListLocal(flLocalDir || localDirIn.value || "C:\\");
    localDirIn.onkeydown = (e) => { if (!e.isComposing && e.key === "Enter") void flListLocal(localDirIn.value); };
    localBrowse.onclick = async () => {
      try {
        const p = await dlgOpen({ directory: true, multiple: false, title: pick("选择本机目录", "Choose local directory") });
        if (!p) return;
        const dir = typeof p === "string" ? p : p.path;
        if (dir) void flListLocal(dir);
      } catch (e) { toast(String(e), true); }
    };
    localFilter.oninput = () => {
      flLocalFilterQuery = localFilter.value || "";
      flRenderLocalItems();
    };
    modeSel?.addEventListener("change", flSyncFtpConnectTls);

    // Wire shared createBottomDock controller lazily to keep initial bundle delta minimal
    void import("./workbench-dock.js").then(({ createBottomDock }) => {
      flDockCtrl = createBottomDock({
        id: "files-queue",
        storageKey: "kdock_dock_files",
        defaultCollapsed: true,
        defaultRatio: 0.28,
      });
      flDockCtrl.bindBody(dockBody);
      flSyncDockUi();
    }).catch(() => {});

    flSyncFtpConnectTls();
    flSyncDockUi();
    flRenderTransferQueue();

    const syncAllFzLabels = () => {
      for (const fn of fzLabelUpdaters) fn();
      flSyncDockUi();
      flRenderTransferQueue();
      flRenderLocalItems();
    };
    if (typeof MutationObserver !== "undefined" && document.documentElement) {
      const fzLangObs = new MutationObserver(syncAllFzLabels);
      fzLangObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-lang"] });
    }

    const savedLocal = (() => {
      try { return localStorage.getItem("kdock_fl_local_dir") || localStorage.getItem("kdock_save_dir") || ""; }
      catch (_) { return ""; }
    })();
    flLocalDir = normalizeLocalPath(savedLocal || "C:\\");
    localDirIn.value = flLocalDir;
  }

  flRestorePrefs();
  mountFileZillaWorkbench();
  flRenderBreadcrumbs();
  flSyncPreviewMeta();
  flSyncButtons(flLastMainConnected);

  return {
    onShow() {
      flRenderBreadcrumbs();
      if (flFzMounted) {
        if (shouldAutoLoadLocalOnShow({ localState: flLocalState, hasEntries: flLocalEntries.length > 0 })) {
          void flListLocal($("fl-local-dir")?.value || flLocalDir || "C:\\", { silent: true });
        }
      } else if (!flIsNet()) {
        syncPaneCtl("fl");
        if (!flEntries.length) void flList();
      }
      flSyncButtons(flLastMainConnected);
    },
    syncButtons: flSyncButtons,
    resetView: (msg = "未连接") => flResetFileView(msg),
    netStatus: () => ({ netId: flNetId, opening: flNetOpening }),
    localState: () => ({ state: flLocalState, dir: flLocalDir, inFlight: flLocalInFlight }),
    getTransferQueue: () => transferQueue,
    listLocal: (dir) => flListLocal(dir),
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
