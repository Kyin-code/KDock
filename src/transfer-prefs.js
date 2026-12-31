/**
 * Persistent Transfer page configuration.
 *
 * Stored in BOTH localStorage (fast startup restore) and ui-prefs.json in
 * app_data_dir (survives NSIS updates, portable/installed migration, and
 * WebView2 origin changes). SSH passwords are never persisted here.
 */

import { sanitizeThemeStudio } from "./theme-scenes.js";

export const TRANSFER_PREFS_KEY = "kdock_transfer_prefs";
export const ASCII_DEFAULT_KEY = "kdock_ascii_default";
export const PREFS_SCHEMA_VERSION = 2;

const VALID_MODES = new Set(["serial", "tcp_client", "tcp_server", "udp", "ssh"]);
const VALID_RX_MODES = new Set(["text", "hex"]);
const VALID_ENCODINGS = new Set(["utf-8", "gbk"]);
const VALID_FRAMINGS = new Set(["auto", "line", "idle"]);
const VALID_GAPS = new Set(["4", "20", "50"]);
const VALID_LINE_ENDINGS = new Set(["none", "lf", "cr", "crlf"]);
const VALID_TERM_EOLS = new Set(["cr", "crlf", "lf"]);
const VALID_ASCII_SCOPES = new Set(["follow", "custom"]);
const KNOWN_UI_PREF_KEYS = new Set([
  "prefsVersion",
  "theme",
  "scheme",
  "themeStudio",
  "splashBgHsl",
  "lang",
  "fontScale",
  "zoom",
  "font",
  "outputDir",
  "asciiDefault",
  "shortcuts",
  "transfer",
  "transferTabs",
]);

export function readGlobalAsciiDefault(storage = localStorage) {
  try {
    return storage?.getItem(ASCII_DEFAULT_KEY) === "1";
  } catch (_) {
    return false;
  }
}

export function writeGlobalAsciiDefault(on, storage = localStorage) {
  const next = Boolean(on);
  const encoded = next ? "1" : "0";
  try {
    if (storage?.getItem?.(ASCII_DEFAULT_KEY) !== encoded) {
      storage?.setItem(ASCII_DEFAULT_KEY, encoded);
    }
  } catch (_) {}
  return next;
}

export function resolveEffectiveAsciiMode(prefs, globalDefault = false) {
  if (prefs && typeof prefs === "object") {
    if (prefs.asciiScope === "custom") return Boolean(prefs.asciiMode);
    if (prefs.asciiScope === "follow") return Boolean(globalDefault);
    // Schema migration fallback: legacy prefs with explicit boolean asciiMode but no asciiScope
    if (typeof prefs.asciiMode === "boolean") return prefs.asciiMode;
  }
  return Boolean(globalDefault);
}

function str(v, max = 512) {
  return typeof v === "string" ? v.slice(0, max) : "";
}

function bool(v, fallback) {
  return typeof v === "boolean" ? v : fallback;
}

export function sanitizeTransferPrefs(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (VALID_MODES.has(raw.mode)) out.mode = raw.mode;
  if (typeof raw.port === "string" && raw.port.trim()) out.port = raw.port.trim().slice(0, 64);
  const baud = Number(raw.baud);
  if (Number.isFinite(baud) && baud >= 1 && baud <= 4_000_000) out.baud = Math.trunc(baud);
  if (typeof raw.baudCustom === "boolean") out.baudCustom = raw.baudCustom;
  for (const [k, allowed] of [
    ["dataBits", new Set(["five", "six", "seven", "eight"])],
    ["stopBits", new Set(["one", "two"])],
    ["parity", new Set(["none", "odd", "even"])],
    ["flow", new Set(["none", "software", "hardware"])],
  ]) {
    if (allowed.has(raw[k])) out[k] = raw[k];
  }
  if (typeof raw.dtr === "boolean") out.dtr = raw.dtr;
  if (typeof raw.rts === "boolean") out.rts = raw.rts;

  for (const k of [
    "tcpClientHost", "tcpClientPort", "tcpClientIface",
    "tcpServerHost", "tcpServerPort", "tcpServerIface",
    "udpLocalPort", "udpIface", "udpRemoteHost", "udpRemotePort",
    "sshHost", "sshPort", "sshUser", "sshExtra",
    "loopMs", "sessDir", "pathTemplate",
  ]) {
    if (typeof raw[k] === "string" || typeof raw[k] === "number") {
      out[k] = str(String(raw[k]), k === "sessDir" || k === "pathTemplate" || k === "sshExtra" ? 512 : 128);
    }
  }
  if (VALID_RX_MODES.has(raw.rxMode)) out.rxMode = raw.rxMode;
  if (VALID_RX_MODES.has(raw.txMode)) out.txMode = raw.txMode;
  if (typeof raw.txLinkRx === "boolean") out.txLinkRx = raw.txLinkRx;
  if (typeof raw.showTs === "boolean") out.showTs = raw.showTs;
  if (typeof raw.showNo === "boolean") out.showNo = raw.showNo;
  if (typeof raw.showDir === "boolean") out.showDir = raw.showDir;
  if (typeof raw.showDelta === "boolean") out.showDelta = raw.showDelta;
  if (typeof raw.showCtrl === "boolean") out.showCtrl = raw.showCtrl;
  if (VALID_ENCODINGS.has(raw.encoding)) out.encoding = raw.encoding;
  if (VALID_FRAMINGS.has(raw.rxFraming)) out.rxFraming = raw.rxFraming;
  if (VALID_GAPS.has(String(raw.rxGap))) out.rxGap = String(raw.rxGap);
  if (typeof raw.autoscroll === "boolean") out.autoscroll = raw.autoscroll;
  if (typeof raw.rxOnly === "boolean") out.rxOnly = raw.rxOnly;
  if (VALID_LINE_ENDINGS.has(raw.lineEnding)) out.lineEnding = raw.lineEnding;
  if (typeof raw.lineEndingExplicit === "boolean") out.lineEndingExplicit = raw.lineEndingExplicit;
  if (["", "key", "password"].includes(raw.sshAuth)) out.sshAuth = raw.sshAuth;
  if (raw.sshAuth === "key" && typeof raw.sshKey === "string") out.sshKey = raw.sshKey;
  if (VALID_TERM_EOLS.has(raw.termEol)) out.termEol = raw.termEol;
  if (typeof raw.localEcho === "boolean") out.localEcho = raw.localEcho;
  if (VALID_ASCII_SCOPES.has(raw.asciiScope)) {
    out.asciiScope = raw.asciiScope;
    // 只在用户选择「自定义」时才写入该传输独立的 asciiMode 值；「跟随全局」不落盘独立开关
    if (raw.asciiScope === "custom") {
      out.asciiMode = typeof raw.asciiMode === "boolean" ? raw.asciiMode : false;
    }
  } else if (typeof raw.asciiMode === "boolean") {
    // 兼容旧版或迁移数据：仅保存了布尔 asciiMode 时保留为自定义，避免升级后配置丢失
    out.asciiScope = "custom";
    out.asciiMode = raw.asciiMode;
  }

  return Object.keys(out).length ? out : null;
}

export function migrateUiPrefs(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { prefs: null, extras: {}, migrated: false };
  }
  const extras = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!KNOWN_UI_PREF_KEYS.has(k) && k !== "asciiMode") {
      extras[k] = v;
    }
  }
  const fromVersion = Number(raw.prefsVersion) || 1;
  const out = { ...raw };
  let migrated = fromVersion < PREFS_SCHEMA_VERSION;

  // 旧版若曾存在顶层 asciiMode，平滑迁移至全局默认 asciiDefault
  if (typeof out.asciiDefault !== "boolean" && typeof raw.asciiMode === "boolean") {
    out.asciiDefault = raw.asciiMode;
    migrated = true;
  }
  if ("asciiMode" in out) {
    delete out.asciiMode;
    migrated = true;
  }
  if (out.transfer && typeof out.transfer === "object" && !Array.isArray(out.transfer)) {
    const cleaned = sanitizeTransferPrefs(out.transfer);
    if (cleaned) out.transfer = cleaned;
  }
  if (out.transferTabs && typeof out.transferTabs === "object" && Array.isArray(out.transferTabs.tabs)) {
    out.transferTabs = {
      ...out.transferTabs,
      tabs: out.transferTabs.tabs.map((t) => {
        if (!t || typeof t !== "object") return t;
        const cleaned = sanitizeTransferPrefs(t.prefs);
        return cleaned ? { ...t, prefs: cleaned } : t;
      }),
    };
  }
  out.prefsVersion = PREFS_SCHEMA_VERSION;
  return { prefs: out, extras, migrated };
}

export function readStoredTransferPrefs(storage = localStorage) {
  try {
    return sanitizeTransferPrefs(JSON.parse(storage.getItem(TRANSFER_PREFS_KEY) || "null"));
  } catch (_) {
    return null;
  }
}

export function writeStoredTransferPrefs(prefs, storage = localStorage) {
  const clean = sanitizeTransferPrefs(prefs);
  if (!clean) return null;
  const encoded = JSON.stringify(clean);
  try {
    if (storage?.getItem?.(TRANSFER_PREFS_KEY) !== encoded) {
      storage.setItem(TRANSFER_PREFS_KEY, encoded);
    }
  } catch (_) {}
  return clean;
}

const VERIFIED_SSH_FIELDS = [
  ["ssh-host", "sshHost"],
  ["ssh-port", "sshPort"],
  ["ssh-user", "sshUser"],
  ["ssh-extra", "sshExtra"],
  ["ssh-auth", "sshAuth"],
  ["ssh-key", "sshKey"],
];

/**
 * Stamps verified SSH connection fields on the DOM so `captureTransferPrefsFromDom`
 * persists ONLY authenticated SSH targets and never leaks unverified draft inputs.
 */
export function markVerifiedSshDom(doc = document, profile = null) {
  const byId = (id) => doc?.getElementById?.(id);
  const values = {
    "ssh-host": profile?.host ?? profile?.sshHost,
    "ssh-port": profile?.port != null ? String(profile.port) : profile?.sshPort,
    "ssh-user": profile?.user ?? profile?.sshUser,
    "ssh-extra": profile?.extra ?? profile?.sshExtra,
    "ssh-auth": profile?.authMode ?? profile?.sshAuth,
    "ssh-key": profile?.keyPath ?? profile?.sshKey,
  };
  for (const [id] of VERIFIED_SSH_FIELDS) {
    const el = byId(id);
    if (!el || !el.dataset) continue;
    const raw = values[id];
    if (raw != null && String(raw) !== "") {
      el.dataset.verifiedSsh = String(raw);
    } else {
      delete el.dataset.verifiedSsh;
    }
  }
}

export function captureTransferPrefsFromDom(doc = document, currentBaud = 115200) {
  const byId = (id) => doc.getElementById(id);
  const val = (id, fallback = "") => {
    const el = byId(id);
    return el ? String(el.value ?? "") : fallback;
  };
  const verifiedSsh = (id) => {
    const el = byId(id);
    return el?.dataset && typeof el.dataset.verifiedSsh === "string"
      ? el.dataset.verifiedSsh
      : undefined;
  };
  const checked = (id, fallback) => {
    const el = byId(id);
    return el ? !!el.checked : fallback;
  };
  const rxRadio = doc.querySelector('input[name="rx-mode"]:checked');
  const txRadio = doc.querySelector('input[name="tx-mode"]:checked');
  const baudCustom = checked("baud-custom-chk", false);
  const customBaudVal = Number(val("baud-custom"));
  const stdBaudVal = Number(val("baud"));
  const baud = baudCustom && customBaudVal > 0
    ? customBaudVal
    : (stdBaudVal > 0 ? stdBaudVal : currentBaud);
  const portEl = byId("ports");
  const port = (portEl?.value || portEl?.dataset?.savedPort || "").trim();

  const asciiScopeEl = byId("ascii-scope");
  const asciiScope = asciiScopeEl && VALID_ASCII_SCOPES.has(asciiScopeEl.value)
    ? asciiScopeEl.value
    : "follow";
  const asciiPart = asciiScope === "custom"
    ? { asciiScope: "custom", asciiMode: checked("ascii-mode", false) }
    : { asciiScope: "follow" };

  return sanitizeTransferPrefs({
    mode: val("mode", "serial"),
    port,
    baud,
    baudCustom,
    dataBits: val("data-bits", "eight"),
    stopBits: val("stop-bits", "one"),
    parity: val("parity", "none"),
    flow: val("flow", "none"),
    dtr: checked("serial-dtr", true),
    rts: checked("serial-rts", false),
    tcpClientHost: val("tcp-client-host"),
    tcpClientPort: val("tcp-client-port"),
    tcpClientIface: val("tcp-client-iface") || byId("tcp-client-iface")?.dataset?.savedVal || "",
    tcpServerHost: val("tcp-server-host"),
    tcpServerPort: val("tcp-server-port"),
    tcpServerIface: val("tcp-server-iface") || byId("tcp-server-iface")?.dataset?.savedVal || "",
    udpLocalPort: val("udp-local-port"),
    udpIface: val("udp-iface") || byId("udp-iface")?.dataset?.savedVal || "",
    udpRemoteHost: val("udp-remote-host"),
    udpRemotePort: val("udp-remote-port"),
    sshHost: verifiedSsh("ssh-host"),
    sshPort: verifiedSsh("ssh-port"),
    sshUser: verifiedSsh("ssh-user"),
    sshExtra: verifiedSsh("ssh-extra"),
    sshAuth: verifiedSsh("ssh-auth"),
    sshKey: verifiedSsh("ssh-key"),
    rxMode: rxRadio ? rxRadio.value : "text",
    txMode: txRadio ? txRadio.value : "text",
    txLinkRx: checked("tx-link-rx", false),
    showTs: checked("show-ts", true),
    showNo: checked("show-no", true),
    showDir: checked("show-dir", false),
    showDelta: checked("show-delta", false),
    showCtrl: checked("show-ctrl", false),
    encoding: val("encoding", "utf-8"),
    rxFraming: val("rx-framing", "auto"),
    rxGap: val("rx-gap", "20"),
    autoscroll: checked("autoscroll", true),
    rxOnly: checked("rx-only", false),
    lineEnding: val("line-ending", "crlf"),
    lineEndingExplicit: byId("line-ending")?.dataset?.explicit === "1",
    termEol: val("term-eol", "cr"),
    loopMs: val("loop-ms", "1000"),
    localEcho: checked("local-echo", false),
    ...asciiPart,
    sessDir: val("sess-dir"),
    pathTemplate: val("sess-path-tpl"),
  });
}

export function applyTransferPrefsToDom(raw, hooks = {}) {
  const p = sanitizeTransferPrefs(raw);
  if (!p) return false;
  const doc = hooks.doc || document;
  const storage = hooks.storage || localStorage;
  const byId = (id) => doc.getElementById(id);

  const setSelect = (id, value) => {
    const el = byId(id);
    if (!el || value == null || value === "") return;
    if ([...el.options].some((o) => o.value === String(value))) {
      el.value = String(value);
    }
  };
  const setInput = (id, value) => {
    const el = byId(id);
    if (el && value != null) el.value = String(value);
  };
  const setIface = (id, value) => {
    const el = byId(id);
    if (!el || value == null) return;
    el.dataset.savedVal = String(value);
    if ([...el.options].some((o) => o.value === String(value))) {
      el.value = String(value);
    }
  };

  if (p.mode) {
    setSelect("mode", p.mode);
    hooks.switchMode?.(p.mode);
  }

  if (p.port) {
    const portSel = byId("ports");
    if (portSel) {
      portSel.dataset.savedPort = p.port;
      if ([...portSel.options].some((o) => o.value === p.port)) {
        portSel.value = p.port;
      }
    }
  }

  if (p.baud) {
    const baudSel = byId("baud");
    const chk = byId("baud-custom-chk");
    const custom = byId("baud-custom");
    const isStd = baudSel && [...baudSel.options].some((o) => Number(o.value) === p.baud);
    if (p.baudCustom || !isStd) {
      if (chk) chk.checked = true;
      if (custom) {
        custom.disabled = false;
        custom.value = String(p.baud);
      }
      if (baudSel) baudSel.disabled = true;
      hooks.setBaud?.(p.baud, true);
    } else {
      if (chk) chk.checked = false;
      if (custom) {
        custom.disabled = true;
        custom.value = "";
      }
      if (baudSel) {
        baudSel.disabled = false;
        baudSel.value = String(p.baud);
      }
      hooks.setBaud?.(p.baud, false);
    }
  }

  setSelect("data-bits", p.dataBits);
  setSelect("stop-bits", p.stopBits);
  setSelect("parity", p.parity);
  setSelect("flow", p.flow);
  if (typeof p.dtr === "boolean") {
    const el = byId("serial-dtr");
    if (el) el.checked = p.dtr;
    try { storage.setItem("kdock_serial_dtr", p.dtr ? "1" : "0"); } catch (_) {}
  }
  if (typeof p.rts === "boolean") {
    const el = byId("serial-rts");
    if (el) el.checked = p.rts;
    try { storage.setItem("kdock_serial_rts", p.rts ? "1" : "0"); } catch (_) {}
  }
  if (byId("serial-rts")) byId("serial-rts").disabled = byId("flow")?.value === "hardware";

  setInput("tcp-client-host", p.tcpClientHost);
  setInput("tcp-client-port", p.tcpClientPort);
  setIface("tcp-client-iface", p.tcpClientIface);
  setInput("tcp-server-host", p.tcpServerHost);
  setInput("tcp-server-port", p.tcpServerPort);
  setIface("tcp-server-iface", p.tcpServerIface);
  setInput("udp-local-port", p.udpLocalPort);
  setIface("udp-iface", p.udpIface);
  setInput("udp-remote-host", p.udpRemoteHost);
  setInput("udp-remote-port", p.udpRemotePort);
  setInput("ssh-host", p.sshHost);
  setInput("ssh-port", p.sshPort);
  setInput("ssh-user", p.sshUser);
  setInput("ssh-extra", p.sshExtra);
  setInput("ssh-auth", p.sshAuth || "");
  setInput("ssh-key", p.sshKey || "");
  syncSshAuth(doc);
  markVerifiedSshDom(doc, p);

  if (p.rxMode) {
    const radio = doc.querySelector(`input[name="rx-mode"][value="${p.rxMode}"]`);
    if (radio) radio.checked = true;
    hooks.setRxMode?.(p.rxMode);
  }
  const nextTxMode = p.txMode || (p.txLinkRx && p.rxMode ? p.rxMode : "text");
  {
    const radio = doc.querySelector(`input[name="tx-mode"][value="${nextTxMode}"]`);
    if (radio) radio.checked = true;
    hooks.setTxMode?.(nextTxMode);
  }
  if (byId("tx-link-rx")) {
    byId("tx-link-rx").checked = !!p.txLinkRx;
    hooks.setTxLinkRx?.(!!p.txLinkRx);
  }
  if (typeof p.showTs === "boolean" && byId("show-ts")) {
    byId("show-ts").checked = p.showTs;
    try { storage.setItem("kdock_show_ts", p.showTs ? "1" : "0"); } catch (_) {}
  }
  if (typeof p.showNo === "boolean") {
    hooks.setShowNo?.(p.showNo);
  }
  if (typeof p.showDir === "boolean" && byId("show-dir")) {
    byId("show-dir").checked = p.showDir;
    try { storage.setItem("kdock_show_dir", p.showDir ? "1" : "0"); } catch (_) {}
  }
  if (byId("show-delta")) {
    byId("show-delta").checked = !!p.showDelta;
    hooks.setShowDelta?.(!!p.showDelta);
  }
  if (byId("show-ctrl")) {
    byId("show-ctrl").checked = !!p.showCtrl;
    hooks.setShowCtrl?.(!!p.showCtrl);
  }
  if (p.encoding) {
    setSelect("encoding", p.encoding);
    try { storage.setItem("kdock_enc", p.encoding); } catch (_) {}
    hooks.setEncoding?.(p.encoding);
  }
  if (p.rxFraming) {
    setSelect("rx-framing", p.rxFraming);
  }
  if (p.rxGap) {
    setSelect("rx-gap", p.rxGap);
  }
  if (hooks.setRxFraming) {
    hooks.setRxFraming(p.rxFraming || "auto", p.rxGap || "20");
  } else if (p.rxFraming || p.rxGap) {
    const sel = byId("rx-framing");
    if (sel) sel.dispatchEvent(new Event("change"));
  }
  if (typeof p.autoscroll === "boolean" && byId("autoscroll")) {
    byId("autoscroll").checked = p.autoscroll;
  }
  if (typeof p.rxOnly === "boolean" && byId("rx-only")) {
    byId("rx-only").checked = p.rxOnly;
    try { storage.setItem("kdock_rx_only", p.rxOnly ? "1" : "0"); } catch (_) {}
    hooks.setRxOnly?.(p.rxOnly);
  }
  restoreDebugEnding(doc, p, p.mode || byId("mode")?.value);
  if (p.termEol) {
    setSelect("term-eol", p.termEol);
  } else {
    setSelect("term-eol", "cr");
  }
  if (p.loopMs) setInput("loop-ms", p.loopMs);
  if (typeof p.localEcho === "boolean" && byId("local-echo")) {
    byId("local-echo").checked = p.localEcho;
  }
  const globalAscii = typeof hooks.globalAsciiDefault === "boolean"
    ? hooks.globalAsciiDefault
    : readGlobalAsciiDefault(storage);
  const asciiScope = p.asciiScope === "custom" ? "custom" : "follow";
  const effectiveAscii = resolveEffectiveAsciiMode(p, globalAscii);
  setSelect("ascii-scope", asciiScope);
  if (byId("ascii-mode")) byId("ascii-mode").checked = effectiveAscii;
  hooks.setAsciiMode?.(effectiveAscii, asciiScope);
  if (p.sessDir != null) setInput("sess-dir", p.sessDir);
  if (p.pathTemplate != null) setInput("sess-path-tpl", p.pathTemplate);

  hooks.redrawRx?.();
  return true;
}

// Old saved choices predate the explicit flag and must continue to win.
export function restoreDebugEnding(doc, prefs, mode) {
  const field = doc.getElementById("line-ending");
  if (!field) return;
  const explicit = !!prefs.lineEnding && prefs.lineEndingExplicit !== false;
  const value = explicit ? prefs.lineEnding : mode === "ssh" ? "lf" : "crlf";
  if (field.dataset) field.dataset.explicit = explicit ? "1" : "0";
  field.value = value;
  const mirror = doc.getElementById("tx-eol");
  if (mirror) mirror.value = value;
  const hint = doc.getElementById("ssh-eol-hint");
  if (hint) hint.hidden = explicit || mode !== "ssh";
}

export function syncSshAuth(doc) {
  const byId = id => doc.getElementById(id);
  const key = byId("ssh-auth")?.value === "key";
  const password = byId("ssh-pass"), remember = byId("ssh-remember");
  for (const input of [password, remember]) {
    if (!input) continue;
    input.disabled = key;
    if (input.parentElement) input.parentElement.hidden = key;
  }
  if (key && password) password.value = "";
  if (key && remember) remember.checked = false;
  const path = byId("ssh-key")?.closest?.(".ssh-key-field");
  if (path) path.hidden = !key;
  if (byId("ssh-key-hint")) byId("ssh-key-hint").hidden = !key;
}

export function sshAuthOptions(doc, english = false) {
  const value = id => doc.getElementById(id)?.value || "";
  const authMode = value("ssh-auth");
  const keyPath = authMode === "key" ? value("ssh-key").trim() : "";
  const extra = value("ssh-extra").trim();
  if (authMode === "key" && !keyPath) throw new Error(english ? "Choose a private key file." : "请选择私钥文件");
  if (keyPath && /(?:^|\s)-i/.test(extra)) {
    throw new Error(english ? "Remove -i from extra options when a key file is selected." : "已选密钥文件，请移除附加参数中的 -i");
  }
  if (/^ssh(?:\.exe)?(?:\s|$)/i.test(extra) || (extra && !extra.startsWith("-"))) {
    throw new Error(english ? "Enter SSH options only, without the command or file path." : "附加参数仅填 SSH 选项，请勿填完整命令或独立路径");
  }
  return { authMode, keyPath, extra, password: keyPath ? "" : value("ssh-pass") };
}

const CHANGE_IDS = [
  "mode", "ports", "baud", "baud-custom-chk", "data-bits", "stop-bits", "parity", "flow",
  "serial-dtr", "serial-rts",
  "tcp-client-iface", "tcp-server-iface", "udp-iface",
  "show-ts", "show-no", "show-dir", "show-delta", "show-ctrl",
  "encoding", "rx-framing", "rx-gap",
  "autoscroll", "rx-only", "line-ending", "tx-eol", "tx-link-rx", "term-eol", "local-echo",
];
const INPUT_IDS = [
  "baud-custom",
  "tcp-client-host", "tcp-client-port",
  "tcp-server-host", "tcp-server-port",
  "udp-local-port", "udp-remote-host", "udp-remote-port",
  "loop-ms", "sess-dir", "sess-path-tpl",
];

export function bindTransferPrefListeners(onSave, doc = document) {
  let timer = null;
  const immediate = () => {
    clearTimeout(timer);
    onSave();
  };
  const debounced = () => {
    clearTimeout(timer);
    timer = setTimeout(onSave, 260);
  };
  for (const id of CHANGE_IDS) {
    const el = doc.getElementById(id);
    if (!el || el.dataset.tpBound) continue;
    el.dataset.tpBound = "1";
    el.addEventListener("change", () => {
      if (id === "ports" && el.value) el.dataset.savedPort = el.value;
      if (id.endsWith("-iface")) el.dataset.savedVal = el.value;
      immediate();
    });
  }
  for (const id of INPUT_IDS) {
    const el = doc.getElementById(id);
    if (!el || el.dataset.tpBound) continue;
    el.dataset.tpBound = "1";
    el.addEventListener("input", debounced);
    el.addEventListener("change", immediate);
  }
  doc.querySelectorAll('input[name="rx-mode"], input[name="tx-mode"]').forEach((r) => {
    if (r.dataset.tpBound) return;
    r.dataset.tpBound = "1";
    r.addEventListener("change", immediate);
  });
}

export function shouldHydrateSavedPort(portSelect, opts) {
  const saved = portSelect?.dataset?.savedPort || "";
  return Boolean(saved && opts.some((o) => o.value === saved)) ? saved : "";
}

export function createPrefsStore({
  invoke,
  getLang,
  getBaud,
  uiFontCustomPrefix,
  sanitizeUiFontName,
  applyTheme,
  splashBgHsl,
  applyThemeStudio,
  applyLang,
  applyUiScale,
  syncUiScaleControls,
  applyAsciiDefault,
  onLoadError = null,
  onSaveError = null,
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  doc = typeof document !== "undefined" ? document : null,
}) {
  let ready = false;
  let lastKey = "";
  let inFlight = false;
  let pendingDirty = false;
  let pendingSnapshot = null;
  let pendingResolvers = [];
  let preservedExtras = {};

  function snapshot() {
    let shortcuts = {}, transfer = null, transferTabs = null, themeStudio = null;
    try {
      const parsed = JSON.parse(storage.getItem("kdock_shortcuts") || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) shortcuts = parsed;
    } catch (_) {}
    transfer = readStoredTransferPrefs(storage);
    try {
      const parsedTabs = JSON.parse(storage.getItem("kdock_transfer_tabs") || "null");
      if (parsedTabs && typeof parsedTabs === "object" && Array.isArray(parsedTabs.tabs)) {
        transferTabs = parsedTabs;
      }
    } catch (_) {}
    try {
      const parsedTs = JSON.parse(storage.getItem("kdock_theme_studio") || "null");
      if (parsedTs && typeof parsedTs === "object" && !Array.isArray(parsedTs)) {
        themeStudio = parsedTs;
      }
    } catch (_) {}
    return {
      ...preservedExtras,
      prefsVersion: PREFS_SCHEMA_VERSION,
      theme: storage.getItem("kdock_theme") || "dark",
      ...(splashBgHsl ? { splashBgHsl: splashBgHsl() } : {}),
      themeStudio,
      lang: getLang(),
      fontScale: storage.getItem("kdock_font_scale") || "normal",
      zoom: storage.getItem("kdock_ui_zoom") || "1",
      font: storage.getItem("kdock_ui_font") || "system",
      outputDir: storage.getItem("kdock_output_dir") || "",
      asciiDefault: readGlobalAsciiDefault(storage),
      shortcuts,
      transfer,
      transferTabs,
    };
  }

  function keyOf(p) {
    return JSON.stringify([
      preservedExtras,
      p.prefsVersion,
      p.theme,
      p.splashBgHsl,
      p.themeStudio,
      p.lang,
      p.fontScale,
      p.zoom,
      p.font,
      p.outputDir,
      p.asciiDefault,
      p.shortcuts,
      p.transfer,
      p.transferTabs,
    ]);
  }

  function flushNext() {
    if (!ready || inFlight) return;
    const p = pendingSnapshot ?? snapshot();
    pendingSnapshot = null;
    pendingDirty = false;
    const key = keyOf(p);
    // Deduplicate ONLY when no write is in-flight so A -> B -> A never drops the return to A.
    if (key === lastKey) {
      const done = pendingResolvers.splice(0);
      for (const resolve of done) resolve(true);
      return;
    }
    inFlight = true;
    const batch = pendingResolvers.splice(0);
    let writeP;
    try {
      writeP = Promise.resolve(invoke("ui_prefs_set", { prefs: p }));
    } catch (err) {
      inFlight = false;
      onSaveError?.(err);
      for (const resolve of batch) resolve(false);
      if (pendingDirty) flushNext();
      return;
    }
    writeP.then(
      () => {
        inFlight = false;
        lastKey = key;
        for (const resolve of batch) resolve(true);
        if (pendingDirty) flushNext();
      },
      (err) => {
        inFlight = false;
        onSaveError?.(err);
        for (const resolve of batch) resolve(false);
        if (pendingDirty) flushNext();
      },
    );
  }

  function save() {
    if (!ready) return Promise.resolve(false);
    const snap = snapshot();
    if (!inFlight) {
      const key = keyOf(snap);
      if (key === lastKey) return Promise.resolve(true);
      pendingSnapshot = snap;
      pendingDirty = true;
      return new Promise((resolve) => {
        pendingResolvers.push(resolve);
        flushNext();
      });
    }
    pendingSnapshot = snap;
    pendingDirty = true;
    return new Promise((resolve) => {
      pendingResolvers.push(resolve);
    });
  }

  function saveTransfer() {
    const captured = captureTransferPrefsFromDom(doc, getBaud());
    if (captured) writeStoredTransferPrefs(captured, storage);
    return save();
  }

  async function load() {
    let raw = null;
    try {
      raw = await invoke("ui_prefs_get");
    } catch (err) {
      onLoadError?.(err);
      return false;
    }
    if (raw !== null && raw !== undefined && (typeof raw !== "object" || Array.isArray(raw))) {
      onLoadError?.(new Error("Invalid ui-prefs data"));
      return false;
    }
    const isAbsentOrEmpty = raw === null || raw === undefined || Object.keys(raw).length === 0;
    if (isAbsentOrEmpty) {
      preservedExtras = {};
      ready = true;
      await save();
      return true;
    }
    const { prefs: p, extras, migrated } = migrateUiPrefs(raw);
    preservedExtras = extras || {};
    const hasKnown = Boolean(
      p && (
        p.theme || p.scheme || p.themeStudio || p.lang || p.outputDir
        || typeof p.asciiDefault === "boolean"
        || p.transfer || p.transferTabs
        || Object.keys(preservedExtras).length
      ),
    );
    if (!hasKnown) {
      ready = true;
      lastKey = keyOf(snapshot());
      return true;
    }
    const setIfChanged = (k, v) => {
      try {
        if (storage.getItem(k) !== v) storage.setItem(k, v);
      } catch (_) {}
    };
    if (p.theme) setIfChanged("kdock_theme", p.theme);

    if (p.themeStudio && typeof p.themeStudio === "object" && !Array.isArray(p.themeStudio)) {
      const normalizedStudio = sanitizeThemeStudio(p.themeStudio, p.theme || "dark");
      try { setIfChanged("kdock_theme_studio", JSON.stringify(normalizedStudio)); } catch (_) {}
    }
    if (p.lang) setIfChanged("kdock_lang", p.lang);
    if (p.fontScale) setIfChanged("kdock_font_scale", p.fontScale);
    if (p.zoom) setIfChanged("kdock_ui_zoom", String(p.zoom));
    if (p.font) {
      setIfChanged("kdock_ui_font", p.font);
      if (String(p.font).startsWith(uiFontCustomPrefix)) {
        setIfChanged("kdock_ui_font_custom", sanitizeUiFontName(String(p.font).slice(uiFontCustomPrefix.length)));
      }
    }
    if (typeof p.outputDir === "string") setIfChanged("kdock_output_dir", p.outputDir);
    if (typeof p.asciiDefault === "boolean") {
      writeGlobalAsciiDefault(p.asciiDefault, storage);
    }
    if (p.shortcuts && typeof p.shortcuts === "object" && !Array.isArray(p.shortcuts)) {
      setIfChanged("kdock_shortcuts", JSON.stringify(p.shortcuts));
    }
    if (p.transfer && typeof p.transfer === "object" && !Array.isArray(p.transfer)) {
      writeStoredTransferPrefs(p.transfer, storage);
    }
    if (p.transferTabs && typeof p.transferTabs === "object" && Array.isArray(p.transferTabs.tabs)) {
      try { setIfChanged("kdock_transfer_tabs", JSON.stringify(p.transferTabs)); } catch (_) {}
    }
    ready = true;
    if (p.themeStudio && typeof applyThemeStudio === "function") {
      applyThemeStudio(p.themeStudio);
    } else {
      if (p.theme) applyTheme(p.theme);
    }
    if (p.lang && p.lang !== getLang()) applyLang(p.lang);
    applyUiScale();
    syncUiScaleControls();
    applyAsciiDefault?.(readGlobalAsciiDefault(storage));
    const changedTheme = splashBgHsl && (
      JSON.stringify(p.splashBgHsl) !== JSON.stringify(splashBgHsl()) ||
      JSON.stringify(p.themeStudio) !== JSON.stringify(snapshot().themeStudio)
    );
    if (migrated || changedTheme) {
      save();
    } else {
      lastKey = keyOf(snapshot());
    }
  }

  function restoreAndBindTransfer(hooks) {
    const saved = readStoredTransferPrefs(storage);
    if (saved) {
      applyTransferPrefsToDom(saved, { ...hooks, doc, storage });
    } else {
      saveTransfer();
    }
    bindTransferPrefListeners(saveTransfer, doc);
  }

  return { load, save, saveTransfer, restoreAndBindTransfer };
}
