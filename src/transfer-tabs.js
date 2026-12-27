/**
 * 主传输页多实例（多标签页）状态管理与独立存储路径模板解析：
 * - 每个主连接拥有稳定递增编号（主连接#1, #2, ...），关闭任意标签绝不重排其余序号；
 * - 每个实例隔离缓冲、历史、草稿、显示/分帧设置、连接配置与存储路径模板；
 * - 支持重启恢复，缺失串口保留「未接入」占位而不丢失配置；
 * - 同标签栏原生支持只读「对比」标签页（CLion 风格右键与指定主连接对比）。
 */

import {
  readGlobalAsciiDefault,
  resolveEffectiveAsciiMode,
  sanitizeTransferPrefs,
} from "./transfer-prefs.js";
import {
  formatHexDump,
  formatRawPacketLines,
  recordPausedTransferData,
  recordPausedTransferTail,
  removeTransferEntry,
  splitTransferFrameLines,
} from "./transfer-log.js";

export const TRANSFER_TABS_KEY = "kdock_transfer_tabs";
export const SESSION_ROOT_FOLDER = "KDock-Sessions";
export const DEFAULT_PATH_TEMPLATE = "{root}/KDock-Sessions/{target}";
export const CONNECTION_NAMES_FILE = "connection-names.json";
export const CONNECTION_NAMES_KEY = "kdock_connection_names";
export const MAX_CONNECTION_ALIAS_LEN = 32;

/**
 * 规范化用户自定义连接名称：
 * - 禁止换行与制表符（替换为空格并折叠多余空白）；
 * - 上限 32 个 Unicode 字符（避免撑破标签页与下拉框）；
 * - 空串或纯空白返回 ""（视为清除自定义命名）。
 */
export function sanitizeConnectionAlias(raw) {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, MAX_CONNECTION_ALIAS_LEN).join("").trim();
}

export function sanitizeConnectionNamesStore(raw) {
  const byKey = {};
  const bySlot = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const srcKey = raw.byKey && typeof raw.byKey === "object" && !Array.isArray(raw.byKey) ? raw.byKey : null;
    const srcSlot = raw.bySlot && typeof raw.bySlot === "object" && !Array.isArray(raw.bySlot) ? raw.bySlot : null;
    if (srcKey) {
      for (const [k, v] of Object.entries(srcKey)) {
        const ck = String(k || "").trim().slice(0, 96);
        const cv = sanitizeConnectionAlias(v);
        if (ck && cv) byKey[ck] = cv;
      }
    }
    if (srcSlot) {
      for (const [k, v] of Object.entries(srcSlot)) {
        const sid = String(Math.trunc(Number(k)));
        const cv = sanitizeConnectionAlias(v);
        if (/^\d+$/.test(sid) && Number(sid) > 0 && cv) bySlot[sid] = cv;
      }
    }
    // 兼容用户手写扁平映射（如 { "COM7#1": "烧录器" }）
    if (!srcKey && !srcSlot) {
      for (const [k, v] of Object.entries(raw)) {
        if (k === "version") continue;
        const ck = String(k || "").trim().slice(0, 96);
        const cv = sanitizeConnectionAlias(v);
        if (ck && cv) byKey[ck] = cv;
      }
    }
  }
  return { version: 1, byKey, bySlot };
}

export function buildConnectionNameKey(tab, availablePorts = null) {
  if (!tab) return "";
  const id = Math.max(1, Math.trunc(Number(tab.id) || 1));
  const sub = formatTabSubLabel(tab, availablePorts);
  const ep = String(sub.text || "").trim();
  if (!ep) return "";
  const mode = String(tab.prefs?.mode || "serial").toLowerCase();
  const normalizedEp = mode === "serial" && /^com\d+$/i.test(ep) ? ep.toUpperCase() : ep;
  return `${normalizedEp}#${id}`;
}

/**
 * 统一格式化连接显示名（确保序号后缀 #N 永不丢弃）：
 * - 已命名 + 有端口：full = "烧录器 (COM7#1)"，标签栏 label = "烧录器" / sub = "COM7#1"
 * - 已命名 + 无端口：full = "烧录器#1"，标签栏 label = "烧录器#1" / sub = ""
 * - 未命名 + 有端口：full = "COM7#1"，标签栏保持原样 label = "主连接#1" / sub = "COM7"
 * - 未命名 + 无端口：full = "主连接#1"，标签栏 label = "主连接#1" / sub = ""
 */
export function formatTransferDisplayName(tab, { en = (s) => s, availablePorts = null } = {}) {
  const id = Math.max(1, Math.trunc(Number(tab?.id) || 1));
  const alias = sanitizeConnectionAlias(tab?.alias);
  const sub = formatTabSubLabel(tab || {}, availablePorts);
  const endpoint = String(sub.text || "").trim();
  const indexedEp = endpoint ? `${endpoint}#${id}` : "";
  if (alias) {
    return {
      alias,
      endpoint,
      missing: !!sub.missing,
      full: indexedEp ? `${alias} (${indexedEp})` : `${alias}#${id}`,
      tabLabel: endpoint ? alias : `${alias}#${id}`,
      tabSub: indexedEp,
      endpointFull: sub.full || endpoint,
    };
  }
  const base = `${en("主连接")}#${id}`;
  return {
    alias: "",
    endpoint,
    missing: !!sub.missing,
    full: indexedEp || base,
    tabLabel: base,
    tabSub: endpoint,
    endpointFull: sub.full || endpoint,
  };
}

export function sanitizePathSegment(raw, fallback = "default") {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[\s._]+|[\s._]+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function isIpLiteral(raw) {
  const s = String(raw || "").trim().replace(/^\[|\]$/g, "");
  if (!s) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(s)) return true;
  if (s.includes(":") && /^[0-9a-fA-F:]+$/.test(s)) return true;
  return false;
}

/**
 * 从 SSH 会话收到的终端提示符 / OSC 窗口标题中提取远端主机名（如 `pi@raspberrypi:~$ ` -> `raspberrypi`），
 * 方便用 IP 连接 SSH 时仍按真实主机名归类对话历史文件夹。
 */
export function extractSshHostname(entries) {
  if (!Array.isArray(entries) || !entries.length) return "";
  const isValidHost = (h) => {
    if (!h || h.length > 48) return false;
    if (isIpLiteral(h)) return false;
    if (!/[A-Za-z]/.test(h)) return false;
    const lower = h.toLowerCase();
    if (lower === "localhost" || lower === "unknown" || lower === "none") return false;
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(h);
  };
  // 从近期 RX 输出倒序扫描（最近 80 条足够命中 shell 提示符或 OSC 标题）
  const start = Math.max(0, entries.length - 80);
  for (let i = entries.length - 1; i >= start; i--) {
    const e = entries[i];
    if (!e || e.dir !== "RX") continue;
    const raw = String(e.text || "");
    if (!raw) continue;
    // 1) OSC 窗口标题：\x1b]0;user@hostname: ...\x07
    const osc = raw.match(/\u001b\][02];[^\u0007\u001b\r\n]*?[A-Za-z0-9_][A-Za-z0-9._-]{0,31}@([A-Za-z0-9][A-Za-z0-9._-]{0,47})(?:[: \t\u0007\u001b]|$)/);
    if (osc && isValidHost(osc[1])) return osc[1];
    // 2) 剥离 ANSI（含 ConPTY 光标行跳转 \x1b[row;colH -> \n）后的常见提示符：
    //    `dev@board:~$ ` / `user@linux-box:~$ ls` / `[root@arm-node ~]# ` / `10001@HOST-PC C:\Users\10001>hostname`
    const clean = stripAnsiAndBackspace(raw);
    const lines = clean.split(/\r?\n/);
    for (let j = lines.length - 1; j >= 0; j--) {
      const line = lines[j].trim();
      if (!line || line.length > 220) continue;
      const m = line.match(/^(?:\([^)\r\n]{1,32}\)\s*)?(?:\[)?[A-Za-z0-9_][A-Za-z0-9._-]{0,31}@([A-Za-z0-9][A-Za-z0-9._-]{0,47})(?:[: \t][^\r\n]{0,80}?)?(?:\])?(?:[#$%](?:\s|$)|>(?:\s|$|\S))/);
      if (m && isValidHost(m[1])) return m[1];
    }
  }
  return "";
}

function stripHostPort(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const v6 = s.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (v6) return v6[1];
  const idx = s.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(s.slice(idx + 1)) && s.indexOf(":") === idx) {
    return s.slice(0, idx);
  }
  return s;
}

/**
 * 为当前连接生成易于追溯的分类子文件夹名：
 * - 串口：直接用端口名（如 `COM7`）；
 * - SSH：优先主机名（如 `raspberrypi` / `jetson-orin`），仅知 IP 时用 `ssh_<ip>`；
 * - TCP：`tcp_<ip>`（服务端未连入时用 `tcp_server_<port>`）；
 * - UDP：`udp_<ip>`（仅监听本地端口时用 `udp_port_<port>`）。
 */
export function resolveSessionTarget({
  mode = "serial",
  port = "",
  host = "",
  remoteHost = "",
  localPort = "",
  serverPort = "",
  statsLabel = "",
  detectedHostname = "",
  index = 1,
} = {}) {
  const idx = Math.max(1, Number(index) || 1);
  const label = String(statsLabel || "").trim();
  const m = String(mode || "serial").toLowerCase();

  if (m === "serial") {
    const com = (label.match(/\b(COM\d+)\b/i) || String(port || "").match(/\b(COM\d+)\b/i));
    if (com) return com[1].toUpperCase();
    const dev = String(port || "").trim().split(/[\\/]/).pop();
    if (dev) return sanitizePathSegment(dev, `serial_${idx}`);
    return `serial_main_${idx}`;
  }

  if (m === "ssh") {
    const mLbl = label.match(/^SSH\s+(?:[^@\s]+@)?(\[[^\]]+\]|[^\s:]+)(?::\d+)?$/i);
    const cfgHost = stripHostPort(mLbl ? mLbl[1] : host);
    if (cfgHost && !isIpLiteral(cfgHost)) {
      return sanitizePathSegment(cfgHost, `ssh_${idx}`);
    }
    const det = String(detectedHostname || "").trim();
    if (det && !isIpLiteral(det)) {
      return sanitizePathSegment(det, `ssh_${idx}`);
    }
    if (cfgHost) {
      return sanitizePathSegment(`ssh_${cfgHost}`, `ssh_${idx}`);
    }
    return `ssh_main_${idx}`;
  }

  if (m === "tcp_client") {
    const mLbl = label.match(/^TCP\s+(?!监听)(\S+)/i);
    const ip = stripHostPort(mLbl ? mLbl[1] : host);
    if (ip) return sanitizePathSegment(`tcp_${ip}`, `tcp_${idx}`);
    return `tcp_main_${idx}`;
  }

  if (m === "tcp_server") {
    const isWildcard = (h) => !h || h === "0.0.0.0" || h === "::" || h === "[::]";
    const mListen = label.match(/^TCP\s+监听\s+(\S+)/i);
    if (mListen) {
      const bound = stripHostPort(mListen[1]);
      if (!isWildcard(bound)) return sanitizePathSegment(`tcp_${bound}`, `tcp_${idx}`);
    } else {
      const peer = label.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
      if (peer && !isWildcard(peer[1])) return sanitizePathSegment(`tcp_${peer[1]}`, `tcp_${idx}`);
    }
    const sp = String(serverPort || "").trim();
    return sanitizePathSegment(sp ? `tcp_server_${sp}` : `tcp_server_${idx}`, `tcp_${idx}`);
  }

  if (m === "udp") {
    const mLbl = label.match(/^UDP\s+\S+\s*<->\s*(\S+)/i);
    const ip = stripHostPort(mLbl ? mLbl[1] : remoteHost);
    if (ip && ip !== "0.0.0.0" && ip !== "::") return sanitizePathSegment(`udp_${ip}`, `udp_${idx}`);
    const mLocal = label.match(/^UDP\s+本地\s+(\S+)/i);
    const localHost = mLocal ? stripHostPort(mLocal[1]) : "";
    if (localHost && localHost !== "0.0.0.0" && localHost !== "::") {
      return sanitizePathSegment(`udp_${localHost}`, `udp_${idx}`);
    }
    const lp = String(localPort || "").trim();
    return sanitizePathSegment(lp ? `udp_port_${lp}` : `udp_main_${idx}`, `udp_${idx}`);
  }

  return sanitizePathSegment(`${m}_${idx}`, `main_${idx}`);
}

export function buildSessionFileName({ target = "session", ext = "jsonl", now = new Date() } = {}) {
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}_${p2(now.getHours())}-${p2(now.getMinutes())}-${p2(now.getSeconds())}`;
  const tag = sanitizePathSegment(target, "session");
  const cleanExt = String(ext || "jsonl").replace(/^\.+/, "") || "jsonl";
  return `${stamp}_${tag}.${cleanExt}`;
}

function normalizeBaseRoot(rawRoot, sep) {
  const clean = String(rawRoot || "").trim().replace(/[\\/]+$/, "");
  if (!clean) return { baseRoot: "", sessionsRoot: "" };
  const escFolder = SESSION_ROOT_FOLDER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reNested = new RegExp(`^(.*?)[\\\\/]${escFolder}(?:[\\\\/].*)?$`, "i");
  const m = clean.match(reNested);
  if (m) {
    if (m[1]) {
      const base = m[1].replace(/[\\/]+$/, "");
      return { baseRoot: base, sessionsRoot: `${base}${sep}${SESSION_ROOT_FOLDER}` };
    }
    if (clean.startsWith("/")) {
      return { baseRoot: "/", sessionsRoot: `/${SESSION_ROOT_FOLDER}` };
    }
  }
  return { baseRoot: clean, sessionsRoot: `${clean}${sep}${SESSION_ROOT_FOLDER}` };
}

export function resolveStoragePath({
  root = "",
  template = "",
  index = 1,
  name = "",
  port = "",
  host = "",
  remoteHost = "",
  localPort = "",
  serverPort = "",
  statsLabel = "",
  detectedHostname = "",
  mode = "serial",
  now = new Date(),
  fileName = "",
} = {}) {
  const rawRoot = String(root || "").trim().replace(/[\\/]+$/, "");
  const sep = rawRoot.includes("\\") ? "\\" : (rawRoot.includes("/") ? "/" : "\\");
  const { baseRoot, sessionsRoot } = normalizeBaseRoot(rawRoot, sep);
  const p2 = (n) => String(n).padStart(2, "0");
  const dateStr = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
  const timeStr = `${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  const idxStr = String(Math.max(1, Number(index) || 1));
  const modeSeg = sanitizePathSegment(mode || "serial", "serial");
  const targetSeg = resolveSessionTarget({
    mode,
    port,
    host,
    remoteHost,
    localPort,
    serverPort,
    statsLabel,
    detectedHostname,
    index,
  });
  const portSeg = mode === "serial" ? sanitizePathSegment(port || targetSeg, targetSeg) : targetSeg;
  const hostSeg = sanitizePathSegment(detectedHostname || stripHostPort(host || remoteHost) || targetSeg, targetSeg);
  const nameSeg = sanitizePathSegment(name || `main_${idxStr}`, `main_${idxStr}`);
  const sessionSeg = `main_${idxStr}`;

  const rawTpl = String(template || "").trim();
  let dir = sessionsRoot ? `${sessionsRoot}${sep}${targetSeg}` : targetSeg;
  let usedTemplate = false;
  if (rawTpl) {
    usedTemplate = true;
    const vars = {
      root: baseRoot,
      sessionsroot: sessionsRoot,
      target: targetSeg,
      host: hostSeg,
      index: idxStr,
      name: nameSeg,
      port: portSeg,
      mode: modeSeg,
      date: dateStr,
      time: timeStr,
      session: sessionSeg,
    };
    let expanded = rawTpl.replace(/\{(root|sessionsroot|target|host|index|name|port|mode|date|time|session)\}/gi, (_, key) => {
      return vars[key.toLowerCase()] ?? "";
    });
    const hasRootToken = /\{(root|sessionsroot)\}/i.test(rawTpl);
    const isAbs = /^[A-Za-z]:[\\/]/.test(expanded) || expanded.startsWith("/") || expanded.startsWith("\\\\");
    if (!hasRootToken && !isAbs && baseRoot) {
      expanded = `${baseRoot}${sep}${expanded}`;
    }
    // 清理相对段与多余分隔符，保留盘符 / UNC 前缀
    const isUnc = expanded.startsWith("\\\\");
    const parts = expanded
      .replace(/[\\/]+/g, sep)
      .split(sep)
      .filter((seg, i) => {
        if (i === 0 && seg === "" && (expanded.startsWith("/") || isUnc)) return true;
        if (!seg || seg === "." || seg === "..") return false;
        return true;
      });
    dir = isUnc
      ? "\\\\" + parts.filter(Boolean).join("\\")
      : (expanded.startsWith("/") && !isUnc ? "/" + parts.filter(Boolean).join("/") : parts.join(sep));
  }

  const cleanFile = String(fileName || "").trim();
  const fullPath = cleanFile
    ? (dir ? `${dir.replace(/[\\/]+$/, "")}${sep}${cleanFile}` : cleanFile)
    : dir;
  return { baseRoot, sessionsRoot, target: targetSeg, dir, fullPath, usedTemplate };
}

export function sanitizeTabsState(raw, fallbackPrefs = null) {
  const fallbackClean = sanitizeTransferPrefs(fallbackPrefs) || {};
  const list = Array.isArray(raw?.tabs) ? raw.tabs : [];
  const seen = new Set();
  const tabs = [];
  let maxId = 0;

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (item.kind && item.kind !== "link") continue;
    const id = Math.trunc(Number(item.id));
    if (!Number.isFinite(id) || id < 1 || seen.has(id)) continue;
    seen.add(id);
    if (id > maxId) maxId = id;
    const alias = sanitizeConnectionAlias(item.alias);
    const prefs = sanitizeTransferPrefs(item.prefs) || {};
    tabs.push({ id, alias, prefs });
    if (tabs.length >= 24) break;
  }

  if (!tabs.length) {
    tabs.push({ id: 1, alias: "", prefs: fallbackClean });
    maxId = 1;
  }

  const rawNext = Math.trunc(Number(raw?.nextId));
  const nextId = Number.isFinite(rawNext) && rawNext > maxId ? rawNext : maxId + 1;
  const rawActive = Math.trunc(Number(raw?.activeId));
  const activeId = seen.has(rawActive) ? rawActive : tabs[0].id;

  return { version: 1, nextId, activeId, tabs };
}

export function readStoredTabsState(storage = localStorage, fallbackPrefs = null) {
  try {
    const raw = JSON.parse(storage.getItem(TRANSFER_TABS_KEY) || "null");
    if (raw && typeof raw === "object") return sanitizeTabsState(raw, fallbackPrefs);
  } catch (_) {}
  return sanitizeTabsState(null, fallbackPrefs);
}

export function writeStoredTabsState(state, storage = localStorage) {
  const clean = sanitizeTabsState(state);
  try {
    storage.setItem(TRANSFER_TABS_KEY, JSON.stringify(clean));
  } catch (_) {}
  return clean;
}

function formatSshSubLabel(user, host, port) {
  const h = String(host || "").trim();
  const u = String(user || "").trim();
  const p = String(port || "").trim();
  if (!h) return { text: "SSH", full: "SSH" };
  const hostPort = p && p !== "22" ? `${h}:${p}` : h;
  const full = u ? `SSH ${u}@${h}${p ? `:${p}` : ""}` : `SSH ${h}${p ? `:${p}` : ""}`;
  if (u) {
    const userHost = `${u}@${hostPort}`;
    // 兼顾身份与主机：短长度优先显示 user@ip；过长时退回只显示 ip/host，完整 user@ip:port 放悬停提示。
    return {
      text: userHost.length <= 22 ? userHost : hostPort,
      full,
    };
  }
  return { text: hostPort, full };
}

export function formatTabSubLabel(tab, availablePorts = null) {
  const stats = tab.stats;
  if (stats?.connected && stats.label) {
    const ep = shortEndpointLabel(stats.label);
    return { text: ep.text, full: ep.full, missing: false };
  }
  const p = tab.prefs || {};
  const mode = p.mode || "serial";
  if (mode === "serial") {
    const port = (p.port || "").trim();
    if (!port) return { text: "", full: "", missing: false };
    const missing = Array.isArray(availablePorts) && !availablePorts.includes(port);
    return { text: port, full: port, missing };
  }
  if (mode === "tcp_client") {
    const host = (p.tcpClientHost || "").trim();
    const port = (p.tcpClientPort || "").trim();
    const text = host ? (port ? `${host}:${port}` : host) : "TCP";
    return { text, full: host ? `TCP ${text}` : "TCP", missing: false };
  }
  if (mode === "tcp_server") {
    const port = (p.tcpServerPort || "").trim();
    const text = port ? `Srv:${port}` : "TCP Srv";
    return { text, full: text, missing: false };
  }
  if (mode === "udp") {
    const port = (p.udpLocalPort || "").trim();
    const rHost = (p.udpRemoteHost || "").trim();
    const rPort = (p.udpRemotePort || "").trim();
    const text = rHost ? (rPort ? `${rHost}:${rPort}` : rHost) : (port ? `UDP:${port}` : "UDP");
    return { text, full: port && rHost ? `UDP :${port} <-> ${text}` : text, missing: false };
  }
  if (mode === "ssh") {
    const ssh = formatSshSubLabel(p.sshUser, p.sshHost, p.sshPort);
    return { text: ssh.text, full: ssh.full, missing: false };
  }
  return { text: "", full: "", missing: false };
}

function shortEndpointLabel(label) {
  const s = String(label || "").trim();
  const com = s.match(/\b(COM\d+)\b/i);
  if (com) return { text: com[1].toUpperCase(), full: s };
  const ssh = s.match(/^SSH\s+(?:([^@\s]+)@)?(\[[^\]]+\]|[^\s:]+)(?::(\d+))?$/i);
  if (ssh) return formatSshSubLabel(ssh[1], ssh[2], ssh[3]);
  const tcp = s.match(/^TCP\s+(\S+)$/i);
  if (tcp) return { text: tcp[1], full: s };
  const udp = s.match(/^UDP\s+\S+\s*<->\s*(\S+)/i);
  if (udp) return { text: udp[1], full: s };
  return { text: s.length > 22 ? s.slice(0, 21) + "…" : s, full: s };
}

export function createLinkTabRuntime(saved, globalAsciiDefault = false) {
  const prefs = sanitizeTransferPrefs(saved?.prefs) || {};
  return {
    kind: "link",
    key: `link:${saved.id}`,
    id: saved.id,
    alias: saved.alias || "",
    prefs,
    rxBuffer: [],
    rxPending: [],
    rxPausedQueue: [],
    tailEntry: null,
    rxEntryNo: 0,
    dataVersion: 0,
    clearFenceMs: 0,
    lastLiveTs: 0,
    history: [],
    txDraft: "",
    sshPassDraft: "",
    rxPaused: false,
    asciiMode: resolveEffectiveAsciiMode(prefs, globalAsciiDefault),
    stats: null,
    unread: 0,
  };
}

export function createTransferTabsManager({
  initialState,
  onPersist,
  maxRx = 5000,
  getGlobalAsciiDefault = () => false,
}) {
  const clean = sanitizeTabsState(initialState);
  let nextId = clean.nextId;
  let compareSeq = 1;
  const tabs = clean.tabs.map((t) => createLinkTabRuntime(t, Boolean(getGlobalAsciiDefault())));
  let activeKey = `link:${clean.activeId}`;
  let activeLinkId = clean.activeId;

  const linkTabs = () => tabs.filter((t) => t.kind === "link");
  const getTabByKey = (key) => tabs.find((t) => t.key === key) || null;
  const getLinkTab = (id) => tabs.find((t) => t.kind === "link" && t.id === id) || null;
  const activeTab = () => getTabByKey(activeKey) || getLinkTab(activeLinkId) || linkTabs()[0];
  const activeLinkTab = () => getLinkTab(activeLinkId) || linkTabs()[0];

  function toPersistable() {
    return sanitizeTabsState({
      version: 1,
      nextId,
      activeId: activeLinkId,
      tabs: linkTabs().map((t) => ({
        id: t.id,
        alias: t.alias || "",
        prefs: t.prefs || {},
      })),
    });
  }

  function persist() {
    const snap = toPersistable();
    onPersist?.(snap);
    return snap;
  }

  function addLinkTab({ cloneFrom = null, alias = "", activate = true } = {}) {
    const id = nextId++;
    const basePrefs = cloneFrom ? { ...(cloneFrom.prefs || {}) } : {};
    // 复制串口配置到新标签时清空原串口，避免两个标签默认抢占同一个 COM 口
    if (cloneFrom && (basePrefs.mode || "serial") === "serial") {
      delete basePrefs.port;
    }
    const tab = createLinkTabRuntime({ id, alias, prefs: basePrefs }, Boolean(getGlobalAsciiDefault()));
    tabs.push(tab);
    if (activate) {
      activeKey = tab.key;
      activeLinkId = tab.id;
    }
    persist();
    return tab;
  }

  function openCompareTab({ leftId, rightId }) {
    const existing = tabs.find(
      (t) => t.kind === "compare" && t.leftId === leftId && t.rightId === rightId,
    );
    if (existing) {
      activeKey = existing.key;
      return existing;
    }
    const key = `cmp:${compareSeq++}`;
    const tab = {
      kind: "compare",
      key,
      leftId,
      rightId,
    };
    tabs.push(tab);
    activeKey = tab.key;
    return tab;
  }

  function closeTab(key) {
    const idx = tabs.findIndex((t) => t.key === key);
    if (idx < 0) return { closed: null, nextActive: activeTab() };
    const target = tabs[idx];
    if (target.kind === "link" && linkTabs().length <= 1) {
      return { closed: null, nextActive: activeTab(), blocked: "last" };
    }
    tabs.splice(idx, 1);
    // 若关联的主连接被关闭，自动关闭依赖它的对比标签？保留对比快照更友好，仅更新激活项
    if (activeKey === key) {
      const neighbor = tabs[Math.min(idx, tabs.length - 1)] || linkTabs()[0];
      activeKey = neighbor.key;
      if (neighbor.kind === "link") activeLinkId = neighbor.id;
    } else if (target.kind === "link" && activeLinkId === target.id) {
      const first = linkTabs()[0];
      if (first) activeLinkId = first.id;
    }
    if (target.kind === "link") persist();
    return { closed: target, nextActive: activeTab() };
  }

  function activate(key) {
    const target = getTabByKey(key);
    if (!target) return null;
    activeKey = target.key;
    if (target.kind === "link") {
      activeLinkId = target.id;
      target.unread = 0;
      persist();
    }
    return target;
  }

  function pushBackgroundEntry(slotId, entry) {
    const tab = getLinkTab(slotId);
    if (!tab) return null;
    if (entry && entry.no == null) {
      tab.rxEntryNo = (tab.rxEntryNo || 0) + 1;
      entry.no = tab.rxEntryNo;
    }
    tab.rxBuffer.push(entry);
    if (tab.rxBuffer.length > maxRx) {
      tab.rxBuffer = tab.rxBuffer.slice(-maxRx);
      if (tab.tailEntry && !tab.rxBuffer.includes(tab.tailEntry)) tab.tailEntry = null;
    }
    tab.unread = Math.min(999, (tab.unread || 0) + 1);
    return tab;
  }

  return {
    get tabs() { return tabs; },
    get activeKey() { return activeKey; },
    get activeLinkId() { return activeLinkId; },
    get nextId() { return nextId; },
    linkTabs,
    getTabByKey,
    getLinkTab,
    activeTab,
    activeLinkTab,
    addLinkTab,
    openCompareTab,
    closeTab,
    activate,
    pushBackgroundEntry,
    toPersistable,
    persist,
  };
}

export function mountTransferTabsUi({
  manager,
  doc = document,
  en = (s) => s,
  onSelect,
  onAdd,
  onConfigure,
  onClone,
  onRename,
  onClose,
  onCompare,
}) {
  const barEl = doc.getElementById("xfer-tabbar");
  const listEl = doc.getElementById("xfer-tabs");
  const addBtn = doc.getElementById("xfer-tab-add");
  const cmpBtn = doc.getElementById("xfer-tab-compare");
  let availablePorts = null;
  let activeMenu = null;
  const tabNodes = new Map();
  let initialized = false;

  function dismissMenu() {
    if (activeMenu) {
      activeMenu.remove();
      activeMenu = null;
    }
  }

  function setTipText(el, text) {
    if (!el) return;
    if (el.dataset && el.dataset.tip !== undefined) {
      if (el.dataset.tip !== text) el.dataset.tip = text;
    } else if (el.title !== text) {
      el.title = text;
    }
  }

  function showContextMenu(tab, clientX, clientY) {
    dismissMenu();
    const menu = doc.createElement("div");
    menu.className = "xfer-ctxmenu";
    menu.setAttribute("role", "menu");

    const addItem = (label, { cls = "", disabled = false, hint = "", onClick } = {}) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      if (cls) btn.className = cls;
      btn.disabled = disabled;
      const span = doc.createElement("span");
      span.textContent = label;
      btn.appendChild(span);
      if (hint) {
        const sub = doc.createElement("span");
        sub.className = "xfer-tab-sub";
        sub.textContent = hint;
        btn.appendChild(sub);
      }
      btn.onclick = () => {
        dismissMenu();
        return onClick?.();
      };
      menu.appendChild(btn);
    };

    const addSep = () => {
      const sep = doc.createElement("div");
      sep.className = "xfer-ctxmenu-sep";
      menu.appendChild(sep);
    };

    if (!tab) {
      // 页签栏空白区域右键菜单：支持直接新建或复制当前主连接配置
      const head = doc.createElement("div");
      head.className = "xfer-ctxmenu-head";
      head.textContent = en("主传输标签页");
      menu.appendChild(head);
      addItem(en("新建主连接"), { onClick: () => onAdd?.() });
      const activeLink = manager.activeLinkTab();
      if (activeLink) {
        addItem(en("复制配置到新标签"), { onClick: () => onClone?.(activeLink) });
      }
    } else if (tab.kind === "compare") {
      const head = doc.createElement("div");
      head.className = "xfer-ctxmenu-head";
      head.textContent = `${en("对比")}: #${tab.leftId} ↔ #${tab.rightId}`;
      menu.appendChild(head);
      addItem(en("新建主连接"), { onClick: () => onAdd?.() });
      addSep();
      addItem(en("关闭标签"), {
        cls: "danger",
        onClick: () => onClose?.(tab.key),
      });
    } else {
      const disp = formatTransferDisplayName(tab, { en, availablePorts });
      const head = doc.createElement("div");
      head.className = "xfer-ctxmenu-head";
      head.textContent = disp.full;
      menu.appendChild(head);

      if (onRename) {
        addItem(en("重命名连接…"), { onClick: () => onRename(tab) });
      }
      if (onConfigure) {
        addItem(en("连接设置…"), { onClick: () => onConfigure(tab) });
      }

      const others = manager.linkTabs().filter((t) => t.id !== tab.id);
      if (onCompare) {
        addSep();
        const cmpHead = doc.createElement("div");
        cmpHead.className = "xfer-ctxmenu-head";
        cmpHead.textContent = en("与…对比");
        menu.appendChild(cmpHead);
        if (others.length) {
          for (const other of others) {
            const otherDisp = formatTransferDisplayName(other, { en, availablePorts });
            addItem(`${en("对比")} ${otherDisp.full}`, {
              hint: otherDisp.alias ? "" : otherDisp.endpoint,
              onClick: () => onCompare(tab, other),
            });
          }
        } else {
          addItem(en("再开一个标签页即可对比"), { disabled: true });
        }
      }

      addSep();
      addItem(en("新建主连接"), { onClick: () => onAdd?.() });
      addItem(en("复制配置到新标签"), { onClick: () => onClone?.(tab) });
      addItem(en("关闭标签"), {
        cls: "danger",
        disabled: manager.linkTabs().length <= 1,
        onClick: () => onClose?.(tab.key),
      });
    }

    doc.body.appendChild(menu);
    activeMenu = menu;
    const vw = doc.documentElement.clientWidth || 1200;
    const vh = doc.documentElement.clientHeight || 800;
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(clientX, vw - rect.width - 8));
    const y = Math.max(8, Math.min(clientY, vh - rect.height - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
  }

  function createTabNode(tab) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.dataset.tabKey = tab.key;

    const dot = doc.createElement("span");
    dot.className = "xfer-tab-dot";
    btn.appendChild(dot);

    const label = doc.createElement("span");
    label.className = "xfer-tab-label";
    btn.appendChild(label);

    const sub = doc.createElement("span");
    sub.className = "xfer-tab-sub";
    sub.hidden = true;
    btn.appendChild(sub);

    const badge = doc.createElement("span");
    badge.className = "xfer-tab-unread";
    badge.hidden = true;
    btn.appendChild(badge);

    const close = doc.createElement("span");
    close.className = "xfer-tab-close";
    close.textContent = "×";
    close.title = en("关闭标签");
    close.hidden = true;
    close.onclick = (e) => {
      e.stopPropagation();
      return onClose?.(tab.key);
    };
    btn.appendChild(close);

    btn.onclick = () => {
      dismissMenu();
      return onSelect?.(tab.key);
    };
    btn.ondblclick = (e) => {
      if (e.target === close) return;
      e.stopPropagation();
      dismissMenu();
      const latest = manager.getTabByKey(tab.key);
      if (latest && latest.kind === "link") onRename?.(latest);
    };
    btn.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const latest = manager.getTabByKey(tab.key);
      if (latest) showContextMenu(latest, e.clientX, e.clientY);
    };
    return { btn, dot, label, sub, badge, close, lastTip: null };
  }

  function render() {
    if (!listEl) return;
    // 仅在首次挂载时清空静态 HTML 占位；后续全部就地更新，绝不重建按钮节点：
    // 1) 杜绝 500ms 轮询/数据刷屏时在 mousedown->mouseup 间销毁按钮导致单击失灵（#4）
    // 2) 杜绝悬停在页签上时 tooltip 每 500ms 被迫重置跳动（#5）
    if (!initialized) {
      listEl.innerHTML = "";
      initialized = true;
    }
    const linkCount = manager.linkTabs().length;
    if (cmpBtn) {
      cmpBtn.hidden = linkCount < 2;
      cmpBtn.disabled = linkCount < 2;
    }
    const aliveKeys = new Set(manager.tabs.map((t) => t.key));
    for (const [key, node] of tabNodes.entries()) {
      if (!aliveKeys.has(key)) {
        node.btn.remove();
        tabNodes.delete(key);
      }
    }

    manager.tabs.forEach((tab, index) => {
      const isActive = tab.key === manager.activeKey;
      let node = tabNodes.get(tab.key);
      if (!node) {
        node = createTabNode(tab);
        tabNodes.set(tab.key, node);
      }
      const { btn, dot, label, sub, badge, close } = node;

      const nextBtnCls = "xfer-tab"
        + (tab.kind === "compare" ? " compare-tab" : "")
        + (isActive ? " active" : "");
      if (btn.className !== nextBtnCls) btn.className = nextBtnCls;
      const ariaSel = isActive ? "true" : "false";
      if (btn.getAttribute?.("aria-selected") !== ariaSel) btn.setAttribute("aria-selected", ariaSel);

      let nextTip = "";
      if (tab.kind === "compare") {
        if (dot.className !== "xfer-tab-dot ok") dot.className = "xfer-tab-dot ok";
        const lt = manager.getLinkTab(tab.leftId);
        const rt = manager.getLinkTab(tab.rightId);
        const leftFull = lt ? formatTransferDisplayName(lt, { en, availablePorts }).full : `${en("主连接")}#${tab.leftId}`;
        const rightFull = rt ? formatTransferDisplayName(rt, { en, availablePorts }).full : `${en("主连接")}#${tab.rightId}`;
        const lbText = `${en("对比")}: #${tab.leftId} ↔ #${tab.rightId}`;
        if (label.textContent !== lbText) label.textContent = lbText;
        if (!sub.hidden) sub.hidden = true;
        if (!badge.hidden) badge.hidden = true;
        if (close.hidden) close.hidden = false;
        nextTip = `${en("只读对比")}: ${leftFull} ↔ ${rightFull}`;
      } else {
        const disp = formatTransferDisplayName(tab, { en, availablePorts });
        const st = tab.stats;
        const dotCls = "xfer-tab-dot"
          + (st?.connected ? " ok"
            : (st?.reconnecting || st?.listening) ? " warn"
              : disp.missing ? " miss" : "");
        if (dot.className !== dotCls) dot.className = dotCls;

        if (label.textContent !== disp.tabLabel) label.textContent = disp.tabLabel;

        if (disp.tabSub) {
          const subCls = "xfer-tab-sub" + (disp.missing ? " miss" : "");
          const subText = disp.missing ? `${disp.tabSub} (${en("未接入")})` : disp.tabSub;
          if (sub.className !== subCls) sub.className = subCls;
          if (sub.textContent !== subText) sub.textContent = subText;
          if (sub.hidden) sub.hidden = false;
        } else if (!sub.hidden) {
          sub.hidden = true;
        }

        const showUnread = !isActive && tab.unread > 0;
        if (showUnread) {
          const unreadText = tab.unread > 99 ? "99+" : String(tab.unread);
          if (badge.textContent !== unreadText) badge.textContent = unreadText;
          if (badge.hidden) badge.hidden = false;
        } else if (!badge.hidden) {
          badge.hidden = true;
        }

        const showClose = linkCount > 1;
        if (close.hidden !== !showClose) close.hidden = !showClose;

        const statusDesc = st?.connected ? en("已连接")
          : st?.reconnecting ? en("重连中")
            : st?.listening ? en("监听中")
              : disp.missing ? `${disp.endpoint} ${en("未接入")}` : en("未连接");
        const tipHead = disp.alias
          ? disp.full
          : `${disp.tabLabel}${disp.endpointFull ? " · " + disp.endpointFull : ""}`;
        nextTip = `${tipHead}（${statusDesc}）· ${en("双击可重命名，右键可对比或管理标签")}`;
      }

      if (node.lastTip !== nextTip) {
        node.lastTip = nextTip;
        setTipText(btn, nextTip);
      }

      const curAt = listEl.children?.[index];
      if (curAt !== btn) {
        if (typeof listEl.insertBefore === "function") listEl.insertBefore(btn, curAt || null);
        else listEl.appendChild(btn);
      }
    });
  }

  const onBarContextMenu = (e) => {
    if (e.target?.closest?.(".xfer-tab")) return;
    e.preventDefault();
    showContextMenu(null, e.clientX, e.clientY);
  };
  const menuTarget = barEl || listEl;
  if (menuTarget && !menuTarget.dataset?.xferCtxBound) {
    if (menuTarget.dataset) menuTarget.dataset.xferCtxBound = "1";
    menuTarget.addEventListener("contextmenu", onBarContextMenu);
  }

  if (addBtn && !addBtn.dataset.xferBound) {
    addBtn.dataset.xferBound = "1";
    addBtn.onclick = () => {
      dismissMenu();
      return onAdd?.();
    };
  }
  if (cmpBtn && !cmpBtn.dataset.xferBound) {
    cmpBtn.dataset.xferBound = "1";
    cmpBtn.onclick = () => {
      dismissMenu();
      const links = manager.linkTabs();
      if (links.length < 2) return;
      const left = manager.activeLinkTab() || links[0];
      const right = links.find((t) => t.id !== left.id) || links[1];
      if (left && right) return onCompare?.(left, right);
    };
  }

  const onDocClick = (e) => {
    if (activeMenu && !activeMenu.contains(e.target)) dismissMenu();
  };
  const onDocKey = (e) => {
    if (e.key === "Escape") dismissMenu();
  };
  doc.addEventListener("pointerdown", onDocClick);
  doc.addEventListener("keydown", onDocKey);

  return {
    render,
    dismissMenu,
    setAvailablePorts(ports) {
      availablePorts = Array.isArray(ports) ? ports.slice() : null;
      render();
    },
    destroy() {
      dismissMenu();
      menuTarget?.removeEventListener("contextmenu", onBarContextMenu);
      doc.removeEventListener("pointerdown", onDocClick);
      doc.removeEventListener("keydown", onDocKey);
    },
  };
}

function stripAnsiAndBackspace(text) {
  const s = String(text || "");
  const out = [];
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\u001b") {
      const m = /^\u001b(?:\[([0-9;?><!]*)[ -/]*([@-~])|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[()][0-9A-Za-z]|[@-Z\\-_])/.exec(s.slice(i));
      if (m) {
        const csiParams = m[1] || "";
        const csiFinal = m[2] || "";
        // ConPTY 常用 CSI CUP (\x1b[4;1H) 或清屏 (\x1b[2J) 换行而非输出 \n：补一个换行防止把两行粘在一起
        if ((csiFinal === "H" || csiFinal === "f" || (csiFinal === "J" && (csiParams === "2" || csiParams === "3")))
            && out.length && out[out.length - 1] !== "\n") {
          out.push("\n");
        }
        i += m[0].length;
        continue;
      }
    }
    const ch = s[i++];
    if (ch === "\b") {
      if (out.length && out[out.length - 1] !== "\n") out.pop();
    } else {
      out.push(ch);
    }
  }
  return out.join("");
}

/**
 * 按主传输界面实际渲染规则生成页签的所见文本（供只读对比页使用）：
 * - ASCII 交互模式下走 VT 终端渲染（与 #rx 完全一致：无时间戳、不逐字符拆行、TX/RX 回显去重）；
 * - 普通日志模式下严格遵循 rxOnly / showTs / showDir / rxMode(TEXT|HEX) / 退格与 ANSI 清理。
 */
export async function formatTabVisibleText(tab, {
  fmtTs = () => "",
  decode = (e) => String(e?.text ?? ""),
  fallback = {},
  loadTerminal = () => import("./terminal.js"),
} = {}) {
  if (!tab) return "";
  const entries = [...(tab.rxBuffer || []), ...(tab.rxPending || [])];
  if (!entries.length) return "";
  const p = tab.prefs || {};
  const rxOnly = typeof p.rxOnly === "boolean" ? p.rxOnly : !!fallback.rxOnly;
  const shown = rxOnly ? entries.filter((e) => e.dir === "RX") : entries;
  if (!shown.length) return "";

  if (tab.asciiMode) {
    const localEcho = typeof p.localEcho === "boolean" ? p.localEcho : !!fallback.localEcho;
    const { createTermRenderer } = await loadTerminal();
    const renderer = createTermRenderer();
    return renderer.render(shown, {
      localEcho,
      decode,
      maxLines: 5000,
    }).text;
  }

  const showTs = typeof p.showTs === "boolean" ? p.showTs : !!fallback.showTs;
  const showDir = typeof p.showDir === "boolean" ? p.showDir : !!fallback.showDir;
  const isHex = (p.rxMode || fallback.rxMode) === "hex";
  const lines = [];
  for (const e of shown) {
    const pfx = showTs
      ? `[${fmtTs(e.ts_ms)}${showDir ? " " + e.dir : ""}] `
      : showDir ? `${e.dir} ` : "";
    if (isHex && e.dir !== "SYS") {
      const hexParts = formatHexDump(e.hex, { text: decode(e) });
      hexParts.forEach((part, idx) => {
        lines.push(idx === 0 ? pfx + part : part);
      });
      continue;
    }
    const frameLines = splitTransferFrameLines(stripAnsiAndBackspace(decode(e)));
    frameLines.forEach((seg, idx) => {
      lines.push(idx === 0 ? pfx + seg.text : seg.text);
    });
  }
  return lines.join("\n");
}

export async function createTransferTabsBridge(ctx) {
  const {
    invoke,
    prefsMod,
    doc = document,
    storage = localStorage,
    en = (s) => s,
    maxRx = 5000,
    getBaud,
    getMode,
    getRxMode,
    fmtTs,
    decodeEntry,
    applyHooks,
    captureRuntime,
    restoreRuntime,
    ensureMissingPort,
    onPathChange,
    onRefreshStats,
    onSyncAscii,
    onApplyMountedAscii,
    getGlobalAsciiDefault,
    onSyncFraming,
    onSetSlotFraming,
    onEnterCompare,
    onBeforeSwitchSlot,
    onAfterRestoreTab,
    onBeforeCloseSlot,
    onAfterCloseSlot,
    onUiPrefsSave,
    onNamesChanged,
    onCompare,
    onConfigureTab,
    onAddTabOpened,
    getPageContext = null,
    onArchiveError = null,
  } = ctx;

  const $ = (id) => doc.getElementById(id);
  const resolveGlobalAscii = () => (
    typeof getGlobalAsciiDefault === "function"
      ? Boolean(getGlobalAsciiDefault())
      : readGlobalAsciiDefault(storage)
  );
  const fallback = prefsMod.readStoredTransferPrefs(storage);
  const initial = readStoredTabsState(storage, fallback);
  let lastPorts = [];
  let compareRenderer = null;
  let compareCtrlPromise = null;
  // 记录当前真正挂载在全局 rxBuffer / DOM 上的主连接槽位号：
  // captureActive() 永远只回写到 mountedLinkId，绝不会误把旧页签数组引用覆盖到新建或刚切换的目标页签上。
  let mountedLinkId = null;
  let switchSeq = 0;
  let compareTransition;
  let lastPreviewDir = null;

  function ensureCompareCtrl() {
    if (compareCtrlPromise) return compareCtrlPromise;
    compareCtrlPromise = import("./transfer-compare.js").then(({ createTransferCompareController }) =>
      createTransferCompareController({
        hostEl: $("xfer-compare-host"),
        invoke,
        doc,
        en,
        getLinkTabs: () => manager.linkTabs(),
        getLogText,
        getRawPacketText,
        getTabRev: (id) => manager.getLinkTab(id)?.dataVersion || 0,
        getTabMeta: (id) => {
          const t = manager.getLinkTab(id);
          if (!t) return { title: `${en("主连接")}#${id}`, sub: "", alive: false };
          const disp = formatTransferDisplayName(t, { en, availablePorts: lastPorts });
          return {
            title: disp.full,
            sub: "",
            alive: true,
          };
        },
        onPairChange: () => {
          ui.render();
        },
      }),
    );
    return compareCtrlPromise;
  }

  const manager = createTransferTabsManager({
    initialState: initial,
    maxRx,
    getGlobalAsciiDefault: resolveGlobalAscii,
    onPersist: (snap) => {
      writeStoredTabsState(snap, storage);
      onUiPrefsSave?.();
    },
  });

  let namesStore = sanitizeConnectionNamesStore(null);
  try {
    const rawLocal = JSON.parse(storage.getItem(CONNECTION_NAMES_KEY) || "null");
    namesStore = sanitizeConnectionNamesStore(rawLocal);
  } catch (_) {}

  function resolveNamesDir() {
    const root = $("sess-dir")?.value.trim()
      || storage.getItem("kdock_sess_dir")?.trim()
      || $("fl-save-dir")?.value.trim()
      || storage.getItem("kdock_output_dir")?.trim()
      || "";
    if (!root) return "";
    return resolveStoragePath({ root }).sessionsRoot || "";
  }

  async function persistNamesStore() {
    namesStore = sanitizeConnectionNamesStore(namesStore);
    try { storage.setItem(CONNECTION_NAMES_KEY, JSON.stringify(namesStore)); } catch (_) {}
    const dir = resolveNamesDir();
    if (dir) {
      await invoke("write_connection_names", { dir, data: namesStore }).catch(() => {});
    }
    return namesStore;
  }

  async function loadNamesStoreFromDisk() {
    const dir = resolveNamesDir();
    if (!dir) return;
    const diskRaw = await invoke("read_connection_names", { dir }).catch(() => null);
    if (!diskRaw || typeof diskRaw !== "object") return;
    const disk = sanitizeConnectionNamesStore(diskRaw);
    namesStore = sanitizeConnectionNamesStore({
      version: 1,
      byKey: { ...namesStore.byKey, ...disk.byKey },
      bySlot: { ...namesStore.bySlot, ...disk.bySlot },
    });
    try { storage.setItem(CONNECTION_NAMES_KEY, JSON.stringify(namesStore)); } catch (_) {}
  }

  function syncTabAliasWithNames(tab, { persistFile = false } = {}) {
    if (!tab) return false;
    const key = buildConnectionNameKey(tab, lastPorts);
    const prevKey = tab._lastNameKey || "";
    tab._lastNameKey = key;
    let changed = false;
    let storeDirty = false;
    if (key && namesStore.byKey[key]) {
      const mapped = namesStore.byKey[key];
      if (tab.alias !== mapped) {
        tab.alias = mapped;
        changed = true;
      }
    } else if (!tab.alias && !prevKey && namesStore.bySlot[String(tab.id)]) {
      tab.alias = namesStore.bySlot[String(tab.id)];
      changed = true;
      if (key && !namesStore.byKey[key]) {
        namesStore.byKey[key] = tab.alias;
        storeDirty = true;
      }
    } else if (tab.alias && key && !namesStore.byKey[key]) {
      // 用户在选定/连上端口前就已给该标签命名：绑定到「端口#序号」键，断开重连自动恢复
      namesStore.byKey[key] = tab.alias;
      storeDirty = true;
    }
    if (storeDirty && persistFile) void persistNamesStore();
    return changed;
  }

  async function renameTab(slotId, rawAlias) {
    const tab = manager.getLinkTab(slotId);
    if (!tab) return "";
    const prevAlias = sanitizeConnectionAlias(tab.alias);
    const nextAlias = sanitizeConnectionAlias(rawAlias);
    const key = buildConnectionNameKey(tab, lastPorts);
    tab.alias = nextAlias;
    tab._lastNameKey = key;
    const slotKey = String(tab.id);
    if (nextAlias) {
      namesStore.bySlot[slotKey] = nextAlias;
      if (key) namesStore.byKey[key] = nextAlias;
    } else {
      delete namesStore.bySlot[slotKey];
      if (key) delete namesStore.byKey[key];
      // 清除同一槽位此前以旧端口键关联的同名记录，避免断开/切换端口时误回弹
      const suffix = `#${tab.id}`;
      for (const [k, v] of Object.entries(namesStore.byKey)) {
        if (k.endsWith(suffix) && (k === key || (prevAlias && v === prevAlias))) {
          delete namesStore.byKey[k];
        }
      }
    }
    manager.persist();
    await persistNamesStore();
    ui.render();
    if (compareCtrlPromise && manager.activeTab()?.kind === "compare") {
      void compareCtrlPromise.then((ctrl) => ctrl?.renderTab(manager.activeTab(), { refreshSnapshot: false })).catch(() => {});
    }
    onNamesChanged?.(tab);
    return nextAlias;
  }

  function openRenameModal(tab) {
    if (!tab || tab.kind !== "link") return;
    const existing = doc.getElementById("xfer-rename-modal");
    if (existing) existing.remove();

    const mask = doc.createElement("div");
    mask.id = "xfer-rename-modal";
    mask.className = "kdmodal";

    const box = doc.createElement("div");
    box.className = "kdbox";

    const ttl = doc.createElement("div");
    ttl.className = "kdttl";
    ttl.textContent = `${en("重命名连接")} · ${en("主连接")}#${tab.id}`;
    box.appendChild(ttl);

    const field = doc.createElement("div");
    field.className = "kdfield";
    const lbl = doc.createElement("label");
    lbl.textContent = en("自定义名称");
    lbl.setAttribute("for", "xfer-rename-input");
    const input = doc.createElement("input");
    input.id = "xfer-rename-input";
    input.type = "text";
    input.maxLength = MAX_CONNECTION_ALIAS_LEN;
    input.value = tab.alias || "";
    input.placeholder = en("如：烧录器 / 被测板（留空恢复默认）");
    field.appendChild(lbl);
    field.appendChild(input);
    box.appendChild(field);

    const preview = doc.createElement("div");
    preview.className = "hint";
    preview.id = "xfer-rename-preview";
    box.appendChild(preview);

    const acts = doc.createElement("div");
    acts.className = "kdacts";
    const clearBtn = doc.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "btn small";
    clearBtn.textContent = en("清除命名");
    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn small";
    cancelBtn.textContent = en("取消");
    const okBtn = doc.createElement("button");
    okBtn.type = "button";
    okBtn.className = "btn small primary";
    okBtn.textContent = en("保存");
    acts.appendChild(clearBtn);
    acts.appendChild(cancelBtn);
    acts.appendChild(okBtn);
    box.appendChild(acts);
    mask.appendChild(box);

    const updatePreview = () => {
      const noNewline = String(input.value || "").replace(/[\r\n\t]+/g, " ");
      if (noNewline !== input.value) input.value = noNewline;
      const clean = sanitizeConnectionAlias(input.value);
      const disp = formatTransferDisplayName({ ...tab, alias: clean }, { en, availablePorts: lastPorts });
      const count = Array.from(clean).length;
      preview.textContent = `${en("显示效果")}：${disp.full}  (${count}/${MAX_CONNECTION_ALIAS_LEN})`;
      clearBtn.disabled = !clean && !tab.alias;
    };

    const close = () => {
      doc.removeEventListener("keydown", onKey);
      mask.remove();
    };
    const commit = async (val) => {
      close();
      await renameTab(tab.id, val);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); close(); }
    };

    input.addEventListener("input", updatePreview);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); void commit(input.value); }
    });
    clearBtn.onclick = () => { void commit(""); };
    cancelBtn.onclick = close;
    okBtn.onclick = () => { void commit(input.value); };
    mask.onclick = (e) => { if (e.target === mask) close(); };
    doc.addEventListener("keydown", onKey);
    doc.body.appendChild(mask);
    updatePreview();
    if (typeof input.focus === "function") input.focus();
    if (typeof input.select === "function") input.select();
  }

  await loadNamesStoreFromDisk();
  let anyHydrated = false;
  let needDiskSync = false;
  for (const t of manager.linkTabs()) {
    const key = buildConnectionNameKey(t, lastPorts);
    t._lastNameKey = key;
    if (key && namesStore.byKey[key]) {
      if (t.alias !== namesStore.byKey[key]) { t.alias = namesStore.byKey[key]; anyHydrated = true; }
    } else if (!t.alias && namesStore.bySlot[String(t.id)]) {
      t.alias = namesStore.bySlot[String(t.id)];
      anyHydrated = true;
    } else if (t.alias) {
      namesStore.bySlot[String(t.id)] = t.alias;
      if (key) namesStore.byKey[key] = t.alias;
      needDiskSync = true;
    }
    await invoke("main_slot_ensure", { slotId: t.id }).catch(() => {});
    if (t.id !== manager.activeLinkId) {
      onSyncAscii?.(t.asciiMode, t.id);
    }
  }
  if (anyHydrated) manager.persist();
  if (needDiskSync) void persistNamesStore();
  await invoke("main_slot_activate", { slotId: manager.activeLinkId }).catch(() => {});

  function resolvePathForTab(tab, fileName = "") {
    const isMounted = !!(tab && tab.id === mountedLinkId);
    const p = tab?.prefs || {};
    const root = (isMounted ? $("sess-dir")?.value.trim() : (p.sessDir || "").trim())
      || $("sess-dir")?.value.trim()
      || storage.getItem("kdock_sess_dir")?.trim()
      || $("fl-save-dir")?.value.trim()
      || storage.getItem("kdock_output_dir")?.trim()
      || "";
    const tpl = (isMounted ? $("sess-path-tpl")?.value.trim() : (p.pathTemplate || "").trim()) || "";
    const curMode = isMounted ? getMode() : (p.mode || "serial");
    const portVal = curMode === "serial"
      ? (isMounted ? ($("ports")?.value || $("ports")?.dataset?.savedPort || p.port || "") : (p.port || ""))
      : "";
    const hostVal = curMode === "ssh"
      ? (isMounted ? ($("ssh-host")?.value.trim() || p.sshHost || "") : (p.sshHost || ""))
      : curMode === "tcp_client"
        ? (isMounted ? ($("tcp-client-host")?.value.trim() || p.tcpClientHost || "") : (p.tcpClientHost || ""))
        : "";
    const remoteHost = curMode === "udp"
      ? (isMounted ? ($("udp-remote-host")?.value.trim() || p.udpRemoteHost || "") : (p.udpRemoteHost || ""))
      : "";
    const localPort = curMode === "udp"
      ? (isMounted ? ($("udp-local-port")?.value.trim() || p.udpLocalPort || "") : (p.udpLocalPort || ""))
      : "";
    const serverPort = curMode === "tcp_server"
      ? (isMounted ? ($("tcp-server-port")?.value.trim() || p.tcpServerPort || "") : (p.tcpServerPort || ""))
      : "";
    const statsLabel = (tab?.stats?.connected || tab?.stats?.listening) ? (tab.stats.label || "") : "";

    let detectedHostname = "";
    if (curMode === "ssh" && tab) {
      const mLbl = statsLabel.match(/^SSH\s+(?:[^@\s]+@)?(\[[^\]]+\]|[^\s:]+)(?::\d+)?$/i);
      const sshHostNow = stripHostPort(mLbl ? mLbl[1] : hostVal);
      if (tab.detectedHostKey !== sshHostNow) {
        tab.detectedHostKey = sshHostNow;
        tab.detectedHostname = "";
        tab._hostScanCount = 0;
      }
      if (!tab.detectedHostname && (!sshHostNow || isIpLiteral(sshHostNow))) {
        const rt = isMounted ? captureRuntime() : tab;
        const bufLen = (rt?.rxBuffer?.length || 0) + (rt?.rxPending?.length || 0);
        if (bufLen > 0 && bufLen !== tab._hostScanCount) {
          tab._hostScanCount = bufLen;
          const entries = rt?.rxPending?.length
            ? [...(rt.rxBuffer || []), ...rt.rxPending]
            : (rt?.rxBuffer || []);
          const found = extractSshHostname(entries);
          if (found) tab.detectedHostname = found;
        }
      }
      detectedHostname = tab.detectedHostname || "";
    }

    return resolveStoragePath({
      root,
      template: tpl,
      index: tab ? tab.id : 1,
      name: tab ? tab.alias : "",
      port: portVal,
      host: hostVal,
      remoteHost,
      localPort,
      serverPort,
      statsLabel,
      detectedHostname,
      mode: curMode,
      fileName,
    });
  }

  function resolvePath(fileName = "") {
    return resolvePathForTab(manager.activeLinkTab(), fileName);
  }

  const archiveTimers = new Map();
  function formatStamp(now = new Date()) {
    const p2 = (n) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}_${p2(now.getHours())}-${p2(now.getMinutes())}-${p2(now.getSeconds())}`;
  }

  async function flushArchive(slotId, resetAfter = false) {
    const tmr = archiveTimers.get(slotId);
    if (tmr) {
      clearTimeout(tmr);
      archiveTimers.delete(slotId);
    }
    const tab = manager.getLinkTab(slotId);
    if (!tab) return { ok: true, status: "skipped", stem: null };
    const resolved = resolvePathForTab(tab);
    const hasArchiveDir = Boolean(
      resolved.dir && (resolved.baseRoot || /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(resolved.dir)),
    );
    if (!hasArchiveDir) {
      if (resetAfter) {
        tab.archiveStamp = "";
        tab.archivePrevStem = "";
      }
      return { ok: true, status: "skipped", stem: null };
    }
    if (!tab.archiveStamp) tab.archiveStamp = formatStamp();
    const stem = `${tab.archiveStamp}_${sanitizePathSegment(resolved.target, "session")}`;
    const header = tab.stats?.label || resolved.target;
    try {
      const savedStem = await invoke("sync_session_archive", {
        slotId: tab.id,
        dir: resolved.dir,
        fileStem: stem,
        prevStemPath: tab.archivePrevStem || null,
        header,
      });
      if (savedStem) tab.archivePrevStem = savedStem;
      tab.archiveError = "";
    } catch (err) {
      const errMsg = String(err || "归档写入失败");
      tab.archiveError = errMsg;
      const retryFn = (resetAfter && typeof tab._closeArchiveRetry === "function")
        ? tab._closeArchiveRetry
        : (() => flushArchive(tab.id, resetAfter));
      onArchiveError?.({
        slotId: tab.id,
        dir: resolved.dir,
        fileStem: stem,
        error: errMsg,
        retry: retryFn,
      });
      return { ok: false, status: "error", stem: null, error: errMsg };
    }
    const resultStem = tab.archivePrevStem || null;
    if (resetAfter) {
      tab.archiveStamp = "";
      tab.archivePrevStem = "";
    }
    return { ok: true, status: "ok", stem: resultStem };
  }

  function noteTraffic(slotId) {
    const tab = manager.getLinkTab(slotId);
    if (!tab) return;
    if (!tab.archiveStamp) tab.archiveStamp = formatStamp();
    if (archiveTimers.has(slotId)) return;
    const tmr = setTimeout(() => {
      archiveTimers.delete(slotId);
      void flushArchive(slotId, false);
    }, 2000);
    archiveTimers.set(slotId, tmr);
  }

  function syncAgentOpened(slotId, ep, applyEndpointToUi) {
    if (!ep) return;
    const tab = manager.getLinkTab(slotId);
    if (tab) {
      tab.archiveStamp = "";
      tab.archivePrevStem = "";
      tab.detectedHostname = "";
      tab.detectedHostKey = "";
      tab._hostScanCount = 0;
    }
    if (slotId === mountedLinkId) {
      applyEndpointToUi?.(ep);
      saveCurrentPrefs();
      return;
    }
    if (!tab) return;
    const nextPrefs = { ...(tab.prefs || {}), mode: ep.mode || tab.prefs?.mode || "serial" };
    if (ep.mode === "serial") {
      if (ep.port) nextPrefs.port = ep.port;
      if (ep.config?.baud) nextPrefs.baud = Number(ep.config.baud);
    } else if (ep.mode === "tcp_client") {
      nextPrefs.tcpClientHost = ep.host || "";
      nextPrefs.tcpClientPort = String(ep.port ?? "");
    } else if (ep.mode === "tcp_server") {
      nextPrefs.tcpServerHost = ep.host || "0.0.0.0";
      nextPrefs.tcpServerPort = String(ep.port ?? "");
    } else if (ep.mode === "udp") {
      nextPrefs.udpLocalPort = String(ep.local_port ?? "");
      nextPrefs.udpRemoteHost = ep.remote_host || "";
      nextPrefs.udpRemotePort = String(ep.remote_port ?? "");
    } else if (ep.mode === "ssh") {
      nextPrefs.sshHost = ep.host || "";
      nextPrefs.sshPort = String(ep.port ?? 22);
      nextPrefs.sshUser = ep.user || "";
    }
    tab.prefs = nextPrefs;
    manager.persist();
    ui.render();
  }

  function refreshPreview(force = false) {
    const el = $("sess-path-preview");
    const resolved = resolvePath();
    const dirChanged = lastPreviewDir !== null && resolved.dir !== lastPreviewDir;
    const text = resolved.dir ? `${en("保存路径预览")}: ${resolved.dir}` : "";
    if (el && el.textContent !== text) el.textContent = text;
    if (force || lastPreviewDir === null || dirChanged) {
      lastPreviewDir = resolved.dir;
      onPathChange?.(resolved, dirChanged);
    }
    return resolved;
  }

  async function prepareSaveTarget(ext = "jsonl") {
    const base = resolvePath();
    const fileName = buildSessionFileName({ target: base.target, ext });
    const resolved = resolvePath(fileName);
    if (resolved.dir) {
      await invoke("ensure_dir", { path: resolved.dir }).catch(() => {});
    }
    return resolved;
  }

  async function defaultLoadDir() {
    const r = resolvePath();
    const candidate = r.dir || r.sessionsRoot || r.baseRoot;
    if (!candidate) return "";
    return (await invoke("resolve_existing_dir", { path: candidate }).catch(() => null))
      || r.baseRoot
      || candidate;
  }

  function rememberRootDir(filePath) {
    const d0 = String(filePath || "").replace(/[\\/][^\\/]*$/, "").trim();
    if (!d0) return "";
    const cur = resolvePath();
    const sep = d0.includes("\\") ? "\\" : (d0.includes("/") ? "/" : "\\");
    let nextRoot = "";
    if (cur.dir && d0.toLowerCase() === cur.dir.toLowerCase() && cur.baseRoot) {
      nextRoot = cur.baseRoot;
    } else {
      nextRoot = normalizeBaseRoot(d0, sep).baseRoot || d0;
    }
    if (!nextRoot) return "";
    const prevSaved = storage.getItem("kdock_sess_dir") || "";
    try { storage.setItem("kdock_sess_dir", nextRoot); } catch (_) {}
    const dirInput = $("sess-dir");
    if (dirInput && (!dirInput.value.trim() || dirInput.value.trim() === prevSaved)) {
      dirInput.value = nextRoot;
    }
    return nextRoot;
  }

  async function saveSession({ dlgSave, toast, pushSys, outPathSet }) {
    try {
      const target = await prepareSaveTarget("jsonl");
      const p = await dlgSave({ title: "保存会话日志", defaultPath: target.fullPath });
      if (!p) return;
      rememberRootDir(p);
      const n = await invoke("save_session", { path: p, slotId: manager.activeLinkId });
      outPathSet(p);
      toast(`已保存 ${n} 行到 ${p}`, false);
      void window.kdockNotify?.show?.({ level: "success", title: en("保存会话"), message: `${n} · ${p}`, duration: 3200, dedupeKey: "xfer-session" });
    } catch (e) { toast(String(e), true); }
  }

  async function loadSession({ dlgOpen, toast, pushSys, outPathSet, reloadFromBackend, onSessionLoaded }) {
    try {
      const defaultPath = await defaultLoadDir();
      const p = await dlgOpen({
        title: "加载会话日志",
        multiple: false,
        directory: false,
        defaultPath: defaultPath || undefined,
        filters: [{ name: "日志", extensions: ["jsonl", "json", "txt"] }],
      });
      if (!p) return;
      const path0 = typeof p === "string" ? p : p.path;
      rememberRootDir(path0);
      const slotId = manager.activeLinkId;
      const n = await invoke("load_session", { path: path0, slotId });
      outPathSet(path0);
      toast(`已从 ${path0} 加载 ${n} 行`, false);
      void window.kdockNotify?.show?.({ level: "info", title: en("加载会话"), message: `${n} · ${path0}`, duration: 3200, dedupeKey: "xfer-session" });
      const entries = await reloadFromBackend();
      onSessionLoaded?.({ slotId, path: path0, count: n, entries: Array.isArray(entries) ? entries : [] });
    } catch (e) { toast(String(e), true); }
  }

  async function exportCsv({ dlgSave, toast, pushSys, outPathSet }) {
    try {
      const target = await prepareSaveTarget("csv");
      const p = await dlgSave({ title: "导出 CSV", defaultPath: target.fullPath });
      if (!p) return;
      rememberRootDir(p);
      const n = await invoke("export_csv", { path: p, slotId: manager.activeLinkId });
      outPathSet(p);
      toast(`已导出 ${n} 行到 ${p}`, false);
      void window.kdockNotify?.show?.({ level: "success", title: en("导出 CSV"), message: `${n} · ${p}`, duration: 3200, dedupeKey: "xfer-session" });
    } catch (e) { toast(String(e), true); }
  }

  function flushTabPending(tab) {
    if (!tab || !tab.rxPending?.length) return;
    for (const x of tab.rxPending) tab.rxBuffer.push(x);
    tab.rxPending.length = 0;
    if (tab.rxBuffer.length > maxRx) {
      tab.rxBuffer = tab.rxBuffer.slice(-maxRx);
      if (tab.tailEntry && !tab.rxBuffer.includes(tab.tailEntry)) tab.tailEntry = null;
    }
  }

  function captureActive() {
    if (mountedLinkId === null) return;
    const cur = manager.getLinkTab(mountedLinkId);
    if (!cur) return;
    Object.assign(cur, captureRuntime());
    flushTabPending(cur);
    const cap = prefsMod.captureTransferPrefsFromDom(doc, getBaud());
    if (cap) cur.prefs = cap;
  }

  function restoreTab(tab) {
    const p = tab.prefs || {};
    const portSel = $("ports");
    if (portSel) {
      portSel.dataset.savedPort = p.port || "";
      Array.from(portSel.options).forEach((o) => { if (o.dataset.missing === "1") o.remove(); });
    }
    flushTabPending(tab);
    const asciiScope = p.asciiScope === "custom" ? "custom" : "follow";
    const effectiveAscii = resolveEffectiveAsciiMode(p, resolveGlobalAscii());
    tab.asciiMode = effectiveAscii;
    mountedLinkId = tab.id;
    restoreRuntime(tab);
    if ($("tx")) $("tx").value = tab.txDraft || "";
    if ($("ssh-pass")) $("ssh-pass").value = tab.sshPassDraft || "";
    if ($("pause")) $("pause").checked = !!tab.rxPaused;
    if ($("ascii-scope")) $("ascii-scope").value = asciiScope;
    if ($("ascii-mode")) $("ascii-mode").checked = effectiveAscii;
    if ($("rx")) $("rx").classList.toggle("typing", effectiveAscii);
    if ($("rx-hint")) $("rx-hint").hidden = !effectiveAscii;
    if (Object.keys(p).length) {
      const hooks = applyHooks();
      prefsMod.applyTransferPrefsToDom(p, {
        ...hooks,
        globalAsciiDefault: resolveGlobalAscii(),
        setBaud: (v, isCustom) => {
          hooks.setBaud(v, isCustom);
          if (isCustom && $("baud-custom")) $("baud-custom").oninput?.();
          else for (const id of ["upg-baud", "fl-baud", "sq-baud"]) { if ($(id)) $(id).value = String(v); }
        },
        setRxMode: (v) => {
          hooks.setRxMode(v);
        },
        setRxFraming: (m, g) => {
          onSetSlotFraming?.(tab.id, m, g);
        },
        doc,
        storage,
      });
    }
    if (portSel && p.port && lastPorts.length && !lastPorts.includes(p.port)) {
      ensureMissingPort(portSel, p.port);
    }
    refreshPreview(true);
    onAfterRestoreTab?.(tab);
    onSyncAscii?.(effectiveAscii, tab.id);
    onSyncFraming?.(false, tab.id);
  }

  function syncGlobalAsciiDefault(on) {
    const next = Boolean(on);
    for (const tab of manager.linkTabs()) {
      if (tab.prefs?.asciiScope === "custom") continue;
      tab.asciiMode = next;
      if (tab.id === mountedLinkId) {
        if ($("ascii-scope")) $("ascii-scope").value = "follow";
        if ($("ascii-mode")) $("ascii-mode").checked = next;
        if ($("rx")) $("rx").classList.toggle("typing", next);
        if ($("rx-hint")) $("rx-hint").hidden = !next;
        if (typeof onApplyMountedAscii === "function") {
          onApplyMountedAscii(next, tab.id);
        } else {
          onSyncAscii?.(next, tab.id);
        }
      } else {
        onSyncAscii?.(next, tab.id);
      }
    }
  }

  async function switchTo(key, { refreshCompare = true, capturePrev = true } = {}) {
    const seq = ++switchSeq;
    const prevLinkId = mountedLinkId;
    if (capturePrev && mountedLinkId !== null) captureActive();
    const next = manager.activate(key);
    if (!next) return;
    const termHost = $("xfer-terminal-host");
    const cmpHost = $("xfer-compare-host");
    const tabs = $("xfer-tabbar");
    const input = termHost?.querySelector?.(".txpane");
    compareTransition?.cancel();
    compareTransition = null;
    if (next.kind === "compare") {
      onEnterCompare?.(next);
      // Keep the same tablist (including listeners and focus) outside the hidden terminal.
      if (tabs && cmpHost?.parentElement) cmpHost.before(tabs);
      if (input?.offsetHeight && input.animate && !globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
        const anim = input.animate([
          { clipPath: "inset(0)", opacity: 1 },
          { clipPath: "inset(0 0 100% 0)", opacity: 0 },
        ], { duration: 160, easing: "ease-out", fill: "forwards" });
        compareTransition = anim;
        await anim.finished.catch(() => {});
        anim.cancel();
        if (seq !== switchSeq || manager.activeKey !== next.key) return;
        compareTransition = null;
      }
      if (termHost) termHost.hidden = true;
      if (cmpHost) cmpHost.hidden = false;
      ui.render();
      if (compareRenderer) {
        await compareRenderer(next);
      } else {
        const ctrl = await ensureCompareCtrl();
        if (seq !== switchSeq) return;
        await ctrl.renderTab(next, { refreshSnapshot: refreshCompare });
      }
      return;
    }
    if (prevLinkId !== null && prevLinkId !== next.id) {
      onBeforeSwitchSlot?.(prevLinkId, next.id);
    }
    if (tabs && input?.parentElement && tabs.nextElementSibling !== input) input.before(tabs);
    if (termHost) termHost.hidden = false;
    if (cmpHost) cmpHost.hidden = true;
    // 必须同步先切前端缓冲引用与 mountedLinkId，再通知 Rust 后端切换 active slot，
    // 防止 await 期间到达的 link://data 按新 slotId 误写入旧页签的 rxBuffer。
    restoreTab(next);
    ui.render();
    await invoke("main_slot_activate", { slotId: next.id }).catch(() => {});
    if (seq !== switchSeq || manager.activeKey !== next.key) return;
    await onRefreshStats?.();
  }

  async function openCompare(leftId, rightId) {
    captureActive();
    const cmpTab = manager.openCompareTab({ leftId, rightId });
    await switchTo(cmpTab.key, { refreshCompare: true });
    return cmpTab;
  }

  function saveCurrentPrefs() {
    const cur = mountedLinkId !== null ? manager.getLinkTab(mountedLinkId) : manager.activeLinkTab();
    let aliasChanged = false;
    if (cur) {
      const cap = prefsMod.captureTransferPrefsFromDom(doc, getBaud());
      if (cap) {
        cur.prefs = cap;
        cur.asciiMode = resolveEffectiveAsciiMode(cap, resolveGlobalAscii());
      }
      aliasChanged = syncTabAliasWithNames(cur, { persistFile: true });
      manager.persist();
    }
    ui.render();
    refreshPreview();
    if (aliasChanged) onNamesChanged?.(cur);
  }

  async function getLogText(slotId) {
    if (slotId === mountedLinkId) captureActive();
    const tab = manager.getLinkTab(slotId);
    if (!tab) return "";
    return formatTabVisibleText(tab, {
      fmtTs,
      decode: decodeEntry || ((e) => String(e?.text ?? "")),
      fallback: {
        showTs: !!$("show-ts")?.checked,
        showDir: !!$("show-dir")?.checked,
        rxOnly: !!$("rx-only")?.checked,
        localEcho: !!$("local-echo")?.checked,
        rxMode: getRxMode(),
      },
    });
  }

  async function getRawPacketText(slotId) {
    if (slotId === mountedLinkId) captureActive();
    const tab = manager.getLinkTab(slotId);
    if (!tab) return "";
    const entries = [...(tab.rxBuffer || []), ...(tab.rxPending || []), ...(tab.rxPausedQueue || [])];
    if (!entries.length) return "";
    return formatRawPacketLines(entries, {
      fmtTs,
      decode: decodeEntry || ((e) => String(e?.text ?? "")),
    }).join("\n");
  }

  function noteSourceUpdated(slotId) {
    const tab = manager.getLinkTab(slotId);
    if (!tab) return;
    tab.dataVersion = (tab.dataVersion || 0) + 1;
    if (compareCtrlPromise) {
      void compareCtrlPromise.then((ctrl) => ctrl?.markSourceUpdated?.(slotId)).catch(() => {});
    }
  }

  async function closeTabByKey(key, { requireArchiveSuccess = false } = {}) {
    const target = manager.getTabByKey(key);
    if (!target) return { ok: false, reason: "missing" };
    const closingMounted = target.kind === "link" && target.id === mountedLinkId;
    if (target.kind === "link") {
      if (manager.linkTabs().length <= 1) return { ok: false, reason: "last-tab" };
      if (target._closing) return { ok: false, reason: "busy" };
      target._closing = true;
      let archiveFailed = false;
      let failedStamp = "";
      const prevStamp = target.archiveStamp || "";
      const prevStem = target.archivePrevStem || "";
      target._closeArchiveRetry = () => {
        if (manager.getTabByKey(target.key) !== target || (failedStamp && target.archiveStamp !== failedStamp)) {
          return Promise.resolve({ ok: false, status: "error", stem: null, error: "session-changed" });
        }
        return closeTabByKey(target.key, { requireArchiveSuccess: true });
      };
      onBeforeCloseSlot?.(target.id);
      try {
        const archRes = await flushArchive(target.id, true);
        if (!archRes.ok || (requireArchiveSuccess && archRes.status !== "ok")) {
          archiveFailed = true;
          if (archRes.status === "skipped") {
            if (!target.archiveStamp && prevStamp) target.archiveStamp = prevStamp;
            if (!target.archivePrevStem && prevStem) target.archivePrevStem = prevStem;
          }
          failedStamp = target.archiveStamp || "";
          return {
            ok: false,
            reason: archRes.status === "skipped" ? "archive-skipped" : "archive-failed",
            status: archRes.status,
            error: archRes.error || "",
          };
        }
        await invoke("main_slot_remove", { slotId: target.id }).catch(() => {});
      } finally {
        delete target._closeArchiveRetry;
        target._closing = false;
        onAfterCloseSlot?.(target.id, { aborted: archiveFailed });
      }
    } else if (target.kind === "compare" && compareCtrlPromise) {
      const ctrl = await compareCtrlPromise.catch(() => null);
      ctrl?.removeTab(target.key);
    }
    if (closingMounted) mountedLinkId = null;
    const { nextActive } = manager.closeTab(key);
    if (nextActive) await switchTo(nextActive.key, { capturePrev: !closingMounted });
    else ui.render();
    onNamesChanged?.(null);
    return { ok: true };
  }

  async function addNewTab({ opener = null } = {}) {
    const startSwitchSeq = switchSeq;
    const startActiveKey = manager.activeKey;
    const startPage = getPageContext ? getPageContext() : null;
    const tab = manager.addLinkTab({ activate: false });
    syncTabAliasWithNames(tab, { persistFile: false });
    await invoke("main_slot_ensure", { slotId: tab.id }).catch(() => {});
    ui.render();
    onNamesChanged?.(tab);
    if (
      !manager.getTabByKey(tab.key)
      || switchSeq !== startSwitchSeq
      || manager.activeKey !== startActiveKey
      || (getPageContext ? getPageContext() : null) !== startPage
    ) {
      return null;
    }
    await switchTo(tab.key);
    if (
      manager.activeKey !== tab.key
      || mountedLinkId !== tab.id
      || (getPageContext ? getPageContext() : null) !== startPage
    ) {
      return null;
    }
    onAddTabOpened?.(tab, { opener, expectedTab: startPage });
    return tab;
  }

  const ui = mountTransferTabsUi({
    manager,
    doc,
    en,
    onSelect: (key) => { void switchTo(key); },
    onAdd: () => addNewTab({ opener: doc.getElementById("xfer-tab-add") }),
    onConfigure: (tab) => {
      if (!tab) return;
      const startPage = getPageContext ? getPageContext() : null;
      if (tab.key !== manager.activeKey) {
        void switchTo(tab.key).then(() => {
          if (
            manager.activeKey === tab.key
            && mountedLinkId === tab.id
            && (getPageContext ? getPageContext() : null) === startPage
          ) {
            onConfigureTab?.(tab, { expectedTab: startPage });
          }
        });
      } else if (mountedLinkId === tab.id) {
        onConfigureTab?.(tab, { expectedTab: startPage });
      }
    },
    onClone: async (src) => {
      captureActive();
      const startSwitchSeq = switchSeq;
      const startActiveKey = manager.activeKey;
      const startPage = getPageContext ? getPageContext() : null;
      const tab = manager.addLinkTab({ cloneFrom: src, activate: false });
      syncTabAliasWithNames(tab, { persistFile: false });
      await invoke("main_slot_ensure", { slotId: tab.id }).catch(() => {});
      ui.render();
      onNamesChanged?.(tab);
      if (
        !manager.getTabByKey(tab.key)
        || switchSeq !== startSwitchSeq
        || manager.activeKey !== startActiveKey
        || (getPageContext ? getPageContext() : null) !== startPage
      ) {
        return;
      }
      await switchTo(tab.key);
      if (manager.activeKey === tab.key && mountedLinkId === tab.id) onNamesChanged?.(tab);
    },
    onRename: (tab) => {
      openRenameModal(tab);
    },
    onClose: (key) => closeTabByKey(key),
    onCompare: (leftTab, rightTab) => {
      if (onCompare) onCompare(leftTab, rightTab);
      else void openCompare(leftTab.id, rightTab.id);
    },
  });

  const active = manager.activeLinkTab();
  if (active) restoreTab(active);
  ui.render();
  refreshPreview();

  function pushBgEntry(slotId, entry, { completeTail } = {}) {
    const bg = manager.getLinkTab(slotId);
    if (!bg || (bg.clearFenceMs && entry.ts_ms && entry.ts_ms <= bg.clearFenceMs)) return;
    if (bg.rxPaused) {
      recordPausedTransferData(bg, entry, { maxRx, completesTail: Boolean(completeTail) });
      noteSourceUpdated(slotId);
      return;
    }
    if (completeTail && bg.tailEntry) {
      completeTail({ pending: bg.rxPending, buffer: bg.rxBuffer, tail: bg.tailEntry, entry });
      bg.tailEntry = null;
      bg.unread = Math.min(999, (bg.unread || 0) + 1);
    } else {
      manager.pushBackgroundEntry(slotId, entry);
    }
    noteSourceUpdated(slotId);
    ui.render();
  }

  function pushBgTail(slotId, chunk, updateTail) {
    const bg = manager.getLinkTab(slotId);
    if (!bg) return;
    if (chunk && bg.clearFenceMs && chunk.ts_ms && chunk.ts_ms <= bg.clearFenceMs) return;
    if (bg.rxPaused) {
      recordPausedTransferTail(
        bg,
        chunk ? { ts_ms: chunk.ts_ms || Date.now(), text: chunk.text || "", hex: chunk.hex || "", ascii: chunk.ascii || "" } : null,
      );
      return;
    }
    if (!chunk && !bg.tailEntry) return;
    bg.tailEntry = updateTail({
      pending: bg.rxPending,
      buffer: bg.rxBuffer,
      tail: bg.tailEntry,
      partial: chunk ? { ts_ms: chunk.ts_ms || Date.now(), text: chunk.text || "", hex: chunk.hex || "", ascii: chunk.ascii || "" } : null,
      nextNo: () => { bg.rxEntryNo = (bg.rxEntryNo || 0) + 1; return bg.rxEntryNo; },
    });
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => {
      for (const t of manager.linkTabs()) {
        if (t.archiveStamp || (t.stats?.log_lines || 0) > 0) void flushArchive(t.id, false);
      }
    });
  }

  function formatSlotDisplay(slotId) {
    const tab = manager.getLinkTab(slotId);
    if (!tab) return `${en("主连接")}#${slotId}`;
    return formatTransferDisplayName(tab, { en, availablePorts: lastPorts }).full;
  }

  function syncAliasesFromStats() {
    let changed = false;
    for (const tab of manager.linkTabs()) {
      if (syncTabAliasWithNames(tab, { persistFile: true })) changed = true;
    }
    if (changed) {
      manager.persist();
      ui.render();
      onNamesChanged?.(null);
    }
    return changed;
  }

  function listWorkflowSlots() {
    return manager.linkTabs().map((t) => {
      const disp = formatTransferDisplayName(t, { en, availablePorts: lastPorts });
      return {
        conn: `main#${t.id}`,
        id: t.id,
        active: t.id === manager.activeLinkId,
        connected: !!t.stats?.connected,
        alias: t.alias || "",
        label: t.stats?.label || t.prefs?.port || t.prefs?.sshHost || t.prefs?.tcpClientHost || "",
        displayName: disp.full,
      };
    });
  }

  function clearBgSlotView(slotId) {
    const bg = manager.getLinkTab(slotId);
    if (!bg) return false;
    if (Array.isArray(bg.rxPending)) bg.rxPending.length = 0;
    if (Array.isArray(bg.rxBuffer)) bg.rxBuffer.length = 0;
    if (Array.isArray(bg.rxPausedQueue)) bg.rxPausedQueue.length = 0;
    bg.tailEntry = null;
    bg.rxPausedCompletedTail = false;
    bg.rxPausedTail = null;
    bg.rxEntryNo = 0;
    bg.clearFenceMs = Date.now();
    noteSourceUpdated(slotId);
    return true;
  }

  function removeBgEntry(slotId, entry) {
    if (!entry) return false;
    const bg = manager.getLinkTab(slotId);
    if (!bg) return false;
    let removed = false;
    if (Array.isArray(bg.rxPending)) removed = removeTransferEntry(bg.rxPending, entry) || removed;
    if (Array.isArray(bg.rxBuffer)) removed = removeTransferEntry(bg.rxBuffer, entry) || removed;
    if (Array.isArray(bg.rxPausedQueue)) removed = removeTransferEntry(bg.rxPausedQueue, entry) || removed;
    if (removed) noteSourceUpdated(slotId);
    return removed;
  }

  return {
    manager,
    ui,
    switchTo,
    addNewTab,
    openCompare,
    renameTab,
    openRenameModal,
    formatSlotDisplay,
    syncAliasesFromStats,
    saveCurrentPrefs,
    syncGlobalAsciiDefault,
    resolvePath,
    resolvePathForTab,
    refreshPreview,
    prepareSaveTarget,
    defaultLoadDir,
    rememberRootDir,
    saveSession,
    loadSession,
    exportCsv,
    noteTraffic,
    flushArchive,
    closeTab: closeTabByKey,
    syncAgentOpened,
    listWorkflowSlots,
    getLogText,
    getRawPacketText,
    noteSourceUpdated,
    clearBgSlotView,
    removeBgEntry,
    isCompareActive: () => manager.activeTab()?.kind === "compare",
    pushBgEntry,
    pushBgTail,
    setAvailablePorts(ports) {
      lastPorts = Array.isArray(ports) ? ports.slice() : [];
      ui.setAvailablePorts(lastPorts);
      refreshPreview();
    },
    setCompareRenderer(fn) {
      compareRenderer = fn;
    },
  };
}

export function decodeBackendLogLines(lines) {
  const dec = new TextDecoder();
  return (lines || []).map((l) => {
    const bytes = (l.data.match(/[0-9A-Fa-f]{2}/g) || []).map((h) => parseInt(h, 16));
    return {
      dir: l.dir,
      ts_ms: l.ts_ms,
      text: dec.decode(new Uint8Array(bytes)),
      hex: bytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" "),
      ascii: bytes.map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".")).join(""),
    };
  });
}

export function startLogReplay({
  snapshot,
  speed,
  box,
  lineRows,
  shouldScroll,
  isCurrent,
  setTimer,
  toast,
}) {
  if (!snapshot?.length || !box) return;
  let i = 0;
  box.innerHTML = "";
  const step = () => {
    if (!isCurrent()) return;
    if (i >= snapshot.length) {
      setTimer(null);
      toast("回放结束");
      return;
    }
    box.insertAdjacentHTML("beforeend", lineRows(snapshot[i]));
    if (shouldScroll()) box.scrollTop = box.scrollHeight;
    const curTs = Number(snapshot[i].ts_ms) || 0;
    const nextTs = i + 1 < snapshot.length ? (Number(snapshot[i + 1].ts_ms) || curTs) : curTs;
    const delay = i + 1 < snapshot.length ? Math.min(3000, Math.max(0, nextTs - curTs)) / speed : 0;
    i += 1;
    setTimer(setTimeout(step, delay));
  };
  toast(`回放 ${snapshot.length} 行，速度 x${speed}`);
  step();
}
