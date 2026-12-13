import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
// 原生文件对话框 / 文件读写：WebView 里 window.prompt 是空实现，路径类交互一律走这两个
import { open as dlgOpen, save as dlgSave } from "@tauri-apps/plugin-dialog";
import { readFile, writeFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { FLASH_ROM_TOOLS, flashToolUi, isFlashRomTool, isSerialRomTool } from "./flash-rom.js";
import { ADVANCED_TABS, initAdvancedNav, openAdvancedNavFor } from "./nav-advanced.js";
import { createShortcutManager } from "./shortcuts.js";
import { TS_LEGACY_DARK, TS_LEGACY_LIGHT, accentToken, foreground } from "./theme-colors.js";
import { bindDialogFocus } from "./dialog-focus.js";
import { effectiveTheme, normalizeScene } from "./theme-scenes.js";
import {
  agentDisplayName,
  assistantMetaText,
  countUserTurns,
  eventTimeText,
  mergeSessionMeta,
  sessionMetaDisplayChanged,
  sessionSpeaker,
} from "./agent-session.js";
import {
  buildActivityItems,
  partitionAgentTurns,
  summarizeActivity,
  summarizeToolArgs,
} from "./agent-activity.js";
import { isWebBrowserUrl, normalizeBrowserUrl } from "./browser-url.js";
import { bindAgentResize, captureAgentChatAnchor, restoreAgentChatAnchor } from "./agent-layout.js";
import { agentRunPresentation, pendingBatchText } from "./agent-pending.js";
import { showAdbPage } from "./adb-pages.js";
import { findAdbConnectService, normalizeAdbAddress, pairGuidFromText, parseAdbMdns } from "./adb-wireless.js";
import { logNumberColumnWidth } from "./log-gutter.js";
import { createAsciiHistory, loadAsciiHistory, saveAsciiHistory } from "./ascii-history.js";
import { bindPopoverDismissal } from "./popover.js";
import {
  appendAsciiTxEntry,
  clearTransferEntries,
  completeTransferTail,
  createLiveTimestampGuard,
  formatHexDump,
  removeTransferEntry,
  splitTransferLines,
  updateTransferTail,
} from "./transfer-log.js";
import { EN } from "./locales/en.js";
import {
  loadHelpPage,
  loadHelpView,
  loadLiveChartPage,
  loadLogicPage,
  loadRuntimePage,
  loadToolsPage,
  loadUPlot,
} from "./lazy-pages.js";
import {
  applyDomLanguage,
  changeLanguage,
  createI18n,
  syncDataLanguage,
  translate,
  translatedOrNull,
} from "./i18n.js";

const $ = (id) => document.getElementById(id);
window.kdockToast = (text) => toast(text);
window.kdockUiScale = () => uiScaleValue();

function lazyPageError(page, error) {
  const message = `${en("页面加载失败：")}${page}: ${error && error.message ? error.message : error}`;
  toast(message, true);
}

/* ── 悬停提示：自绘气泡（接管原生 title）─────────────────────────────────────
   原生 title 的气泡是系统画的：延迟 ~1 秒才出来、样式跟系统走（Windows 上是个
   发白的方框），而且卡片是 overflow:hidden 的，气泡还会被裁掉一半。
   这里统一接管，全项目照旧写 title 就行：
     · MutationObserver 盯着 title 属性 —— 读到就搬进 dataset.tip 并把 title 抹掉
       （抹掉只是为了让系统别再画那个丑框，文本一条不丢）
     · 真气泡是挂在 body 上的浮层（position:fixed），不受任何容器裁剪
     · 悬停 380ms 才出（"停一下才出来"）；移开 / 滚动 / 点击 / 按键立刻收
   翻译：langWalk 认 dataset.tip（见那里的注释）。 */
const TIP_DELAY = 380;
let tipBox = null, tipTimer = null, tipOwner = null, tipPtrY = 0;

function tipOf(el) {
  if (!el || el.nodeType !== 1) return "";
  const t = el.dataset.tip != null ? el.dataset.tip : el.getAttribute("title");
  return String(t == null ? "" : t).trim();
}
/** title → data-tip：抹掉给系统看的 title，文本转存到 dataset.tip */
function adoptTip(el) {
  if (!el || el.nodeType !== 1) return;
  const t = el.getAttribute("title");
  if (t === null) return;
  el.dataset.tip = t;
  el.removeAttribute("title");
}
function tipHide() {
  if (tipTimer !== null) { clearTimeout(tipTimer); tipTimer = null; }
  tipOwner = null;
  if (tipBox) { tipBox.classList.remove("on"); tipBox.hidden = true; }
}
function tipShow() {
  const el = tipOwner;
  if (!el) return;
  const text = tipOf(el);
  if (!text || !el.isConnected || !el.getClientRects().length || !el.matches?.(":hover")) { tipHide(); return; }
  if (!tipBox) {
    tipBox = document.createElement("div");
    tipBox.className = "kdtip";
    tipBox.setAttribute("aria-hidden", "true");
    document.body.appendChild(tipBox);
  }
  tipBox.textContent = text;
  tipBox.hidden = false;
  // 先摆位再淡入：量尺寸要它已经在文档里（hidden=false），但这时候别让人看见误差一帧
  const r = el.getBoundingClientRect();
  const b = tipBox.getBoundingClientRect();
  const gap = 8;
  let top = r.height > 120 && tipPtrY > 0 ? tipPtrY + 14 : r.bottom + gap;
  if (top + b.height > window.innerHeight - 6) {
    top = r.height > 120 && tipPtrY > 0
      ? tipPtrY - gap - b.height
      : (r.top - gap - b.height > 6 ? r.top - gap - b.height : window.innerHeight - b.height - 6);
  }
  let left = r.width < 240 ? r.left + r.width / 2 - b.width / 2 : r.left;
  left = Math.max(6, Math.min(left, window.innerWidth - b.width - 6));
  tipBox.style.top = Math.max(6, Math.round(top)) + "px";
  tipBox.style.left = Math.round(left) + "px";
  tipBox.classList.add("on");
}
function bindTooltips() {
  document.querySelectorAll("[title]").forEach(adoptTip);   // 静态那一批
  // 运行时冒出来的两类都要认，不然它们还挂着系统那个原生 title：
  //   · attributes：JS 直接 el.title = "..."（模型名、状态、路径……）
  //   · childList ：innerHTML 拼出来的片段（里面写了 title="..."）—— 建节点不会触发属性变更
  new MutationObserver((recs) => {
    for (const r of recs) {
      if (r.type === "attributes") { adoptTip(r.target); continue; }
      for (const n of r.addedNodes) {
        if (!(n instanceof Element)) continue;
        adoptTip(n);
        n.querySelectorAll("[title]").forEach(adoptTip);
      }
    }
  }).observe(document.body, { attributes: true, attributeFilter: ["title"], childList: true, subtree: true });

  document.addEventListener("pointerover", (e) => {
    tipPtrY = e.clientY || 0;
    const el = e.target instanceof Element ? e.target.closest("[data-tip],[title]") : null;
    if (el === tipOwner) return;              // 在同一个元素内部挪动：别闪
    tipHide();
    if (!el || !tipOf(el)) return;
    tipOwner = el;
    tipTimer = setTimeout(() => { tipTimer = null; tipShow(); }, TIP_DELAY);
  });
  // 用户已经在干别的了：立刻把气泡收掉（scroll 仅在滚动容器包含 tipOwner 时关闭，避免后台重绘误触发）
  document.addEventListener("pointerdown", tipHide, true);
  document.addEventListener("keydown", tipHide, true);
  document.addEventListener("wheel", tipHide, true);
  document.addEventListener("scroll", (e) => {
    if (tipOwner && (!e.target || e.target === document || e.target.contains?.(tipOwner))) tipHide();
  }, true);
  document.addEventListener("pointerleave", tipHide);
  window.addEventListener("blur", tipHide);
}

/**
 * 一次性迁移：早期版本把本地设置存在 `h7test_*` 名下（那时项目还叫别的名字）。
 * 现在统一成 `kdock_*` —— 老用户升级上来时把值搬过去一次，别让人白设一遍主题/配色。
 */
function migrateLocalPrefs() {
  const keys = ["theme", "scheme", "le", "enc", "upg_url", "save_dir", "flash_tools", "inpane_h",
                "seq_graph", "quick", "tray", "reconnect", "lang"];
  try {
    for (const k of keys) {
      const oldV = localStorage.getItem("h7test_" + k);
      if (oldV !== null && localStorage.getItem("kdock_" + k) === null) {
        localStorage.setItem("kdock_" + k, oldV);
      }
    }
  } catch (_) { /* 本地存储不可用就算了 */ }
}

const BAUDS = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const DATA_BITS = [["five", "5"], ["six", "6"], ["seven", "7"], ["eight", "8"]];
const STOP_BITS = [["one", "1"], ["two", "2"]];
const PARITY = [["none", "None"], ["odd", "Odd"], ["even", "Even"]];
const FLOW = [["none", "无"], ["hardware", "硬件 RTS/CTS"], ["software", "软件 XON/XOFF"]];
const LINE_ENDINGS = [["none", "无"], ["cr", "CR"], ["lf", "LF"], ["crlf", "CRLF"]];

// ── 传输模式：只有参数区随模式切换，收发消息框是同一个 ──
let mode = "serial";
let NET_IFACES = [];
let currentBaud = 115200;
let rxPaused = false;
let loopTimer = null;
let history = [];
let rxBuffer = [];
let rxMode = "text";
let rxOnly = localStorage.getItem("kdock_rx_only") === "1";
let rxFramingApply = () => Promise.resolve();
const rxFramingReady = import("./rx-framing.js")
  .then(({ rxFramingSync }) => {
    rxFramingApply = rxFramingSync;
    return rxFramingApply(mode);
  })
  .catch(() => {});
let xferTabs = null;
function activeMainSlotId() { return xferTabs ? xferTabs.manager.activeLinkId : 1; }
const rxFramingSync = (save = false) => rxFramingReady.then(() => rxFramingApply(mode, save, activeMainSlotId()));
let tailEntry = null;      // "正在长的半行"（设备还没发换行），渲染在最后一行、就地更新
let rxEntryNo = 0;
let rxRedrawDeferred = false;
let rxPointerHold = false;
let rxClearAfter = 0;
let rxClearTimer = null;
const liveTs = createLiveTimestampGuard(() => Date.now());
let currentTermModes = { applicationCursor: false, bracketedPaste: false };
let sshHistoryControllerPromise = null;
let terminalKeysPromise = null;
let terminalKeys = null;
let termMod = null;
let termRenderer = null;
let flLogNo = 0;            // 烧录日志的行号
let sqLogNo = 0;            // 编排运行日志的行号

/** 序号开关（默认开）：三处日志（传输 #rx / 烧录 #fl-log / 编排 #sq-log）和文件列表共用一个设置 */
const logNoOn = () => localStorage.getItem("kdock_show_no") !== "0";
/** 一行日志的 DOM 串：左边行号栏（不可选、复制不带）+ 右边正文 */
function logRowHtml(no, inner, cls) {
  return `<div class="rxline"><span class="nox" aria-hidden="true">${no == null ? "" : no}</span>` +
    `<span class="rxtx${cls ? " " + cls : ""}">${inner}</span></div>`;
}

function applyLogNoWidth(box, maxNo) {
  if (box) box.style.setProperty("--rx-no-w", logNumberColumnWidth(maxNo));
}
/** 纯文本：从「一行一行」的结构里取正文（复制 / 统计用，不含行号） */
function logPlainText(boxId) {
  const box = $(boxId);
  if (!box) return "";
  const rows = [...box.querySelectorAll(".rxline .rxtx")];
  if (!rows.length) return box.textContent || "";
  return rows.map((r) => r.textContent).join("\n");
}          // 已经来了多少条日志 —— 给「序号」用（一条一个号；单调递增，裁掉老行或切显示模式都不会乱）
// 高数据量时的两条保护（参考 OxideSerial 的做法）：
//   1) 入队后不立刻重绘，攒到下一帧(RAF)一次性重绘 —— 否则每个分片都全量重刷 DOM
//   2) 日志上限，超了丢最老的 —— 之前是无上限，长时间跑会把内存和渲染都拖垮
const MAX_RX = 2000;
const RX_FLUSH_MS = 16;
let rxPending = [];
let rxTimer = null;
let rxRaf = null;
let rxDirty = false;
let rxTrimmed = false;

function flushRxPending() {
  if (rxTimer !== null) { clearTimeout(rxTimer); rxTimer = null; }
  if (rxRaf !== null) { cancelAnimationFrame(rxRaf); rxRaf = null; }
  if (!rxPending.length && !rxDirty) return;
  stopReplay();
  rxDirty = false;
  if (rxPending.length) {
    for (const x of rxPending) rxBuffer.push(x);
    rxPending = [];
    if (rxBuffer.length > MAX_RX) {
      rxBuffer = rxBuffer.slice(-MAX_RX);
      rxTrimmed = true;
      if (tailEntry && !rxBuffer.includes(tailEntry)) tailEntry = null;
    }
  }
  redrawRx();
}

function scheduleRxFlush() {
  if (rxTimer !== null) return;
  // 攒 ~16ms 一帧再重绘；窗口被遮挡/最小化时浏览器不给 rAF，
  // 所以 setTimeout 兜底，rAF 抢先在可见时更跟手。
  rxTimer = setTimeout(flushRxPending, RX_FLUSH_MS);
  rxRaf = requestAnimationFrame(flushRxPending);
}

function pushEntry(e) {
  if (rxPaused) return;
  if (e.no == null) e.no = ++rxEntryNo;              // 一条一个号（多行的话只在这一条的第一行显示）
  rxPending.push(e);
  scheduleRxFlush();
}

function isStaleRxEvent(ts) {
  const stamp = Number(ts);
  return rxClearAfter > 0 && Number.isFinite(stamp) && stamp > 0 && stamp <= rxClearAfter;
}

function setRxTail(payload) {
  if (payload && rxPaused) return;
  if (!payload && !tailEntry) return;
  if (payload && isStaleRxEvent(payload.ts_ms)) return;
  tailEntry = updateTransferTail({
    pending: rxPending,
    buffer: rxBuffer,
    tail: tailEntry,
    partial: payload ? {
      ts_ms: liveTs(payload.ts_ms),
      text: payload.text || "",
      hex: payload.hex || "",
      ascii: payload.ascii || "",
    } : null,
    nextNo: () => ++rxEntryNo,
  });
  rxDirty = true;
  scheduleRxFlush();
}

function clearRxView() {
  stopReplay();
  if (rxTimer !== null) {
    clearTimeout(rxTimer);
    rxTimer = null;
  }
  if (rxRaf !== null) {
    cancelAnimationFrame(rxRaf);
    rxRaf = null;
  }
  rxDirty = false;
  clearTransferEntries(rxPending, rxBuffer);
  termRenderer?.reset();
  tailEntry = null;
  rxEntryNo = 0;
  rxRedrawDeferred = false;
  stickBottom = true;
  if ($("rx-jump")) $("rx-jump").hidden = true;
  rxClearAfter = liveTs(Date.now());
  if (rxClearTimer !== null) clearTimeout(rxClearTimer);
  rxClearTimer = setTimeout(() => {
    rxClearAfter = 0;
    rxClearTimer = null;
  }, 1500);
  redrawRx(true);
}

// 跟随最新：只有"本来就在底部"才自动滚；用户上翻时停下并亮出"↓ 最新"徽章
// （贴底统一在 redrawRx 里做 —— 必须"重画完再滚"：先滚会被重画带回原位，
//   表现出来就是"数据一多滚轮滚不上去"，详见那里的注释）
let stickBottom = true;
function bindScrollFollow() {
  const el = $("rx");
  el.addEventListener("pointerdown", (e) => {
    if (e.button === 0) rxPointerHold = true;
  });
  const releaseSelectionHold = () => {
    if (!rxPointerHold) return;
    setTimeout(() => {
      rxPointerHold = false;
      if (rxRedrawDeferred && !rxSelectionActive()) redrawRx();
    }, 0);
  };
  document.addEventListener("pointerup", releaseSelectionHold);
  document.addEventListener("pointercancel", releaseSelectionHold);
  window.addEventListener("blur", releaseSelectionHold);
  el.addEventListener("scroll", () => {
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 40;
    if (atBottom !== stickBottom) {
      stickBottom = atBottom;
      $("rx-jump").hidden = atBottom;
    }
  });
  // 滚轮往上翻：**立刻**停掉"跟随最新"。只等 scroll 事件是不够的 —— 数据还在流的时候，
  // 下一块先重画+贴底，手感就是"滚轮滚不上去，只能拉进度条"（实测反馈）。
  el.addEventListener("wheel", (e) => {
    if (e.deltaY < 0) {
      stickBottom = false;
      $("rx-jump").hidden = false;
    } else if (el.scrollTop + el.clientHeight >= el.scrollHeight - 40) {
      stickBottom = true;
      $("rx-jump").hidden = true;
    }
  }, { passive: true });
  $("rx-jump").onclick = () => {
    stickBottom = true;
    $("rx-jump").hidden = true;
    el.scrollTop = el.scrollHeight;
  };
  document.addEventListener("selectionchange", () => {
    if (rxRedrawDeferred && !rxSelectionActive()) redrawRx();
  });
}
// ASCII 交互(终端)模式：直接在输出区敲键盘，收到的字节原样铺开
let asciiMode = false;

let notifyP = null;
const notifier = () => (notifyP ||= import("./notify.js")
  .then((m) => (window.kdockNotify = m.createNotifier({ translate: en })))
  .catch((e) => { notifyP = null; throw e; }));
const notify = (o) => notifier().then((a) => a.show(o)).catch(() => null);
window.kdockNotify = new Proxy({}, {
  get: (_, k) => (...a) => notifier().then((n) => n[k]?.(...a)).catch(() => null),
});

function toast(msg, isErr, silentPopup) {
  const el = $("toast");
  const text = String(msg ?? "");
  const isWarn = isErr === "warn";
  const err = isErr === true || (isErr !== false && !isWarn && /(失败|错误|拒绝访问|Access is denied|PermissionDenied|os error|Error:|Failed)/i.test(text));
  if (el) {
    el.classList.toggle("err", err || isWarn);
    el.textContent = text;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.textContent = ""; el.classList.remove("err"); }, err || isWarn ? 9000 : 6000);
  }
  if (text && !silentPopup && (err || isWarn)) {
    void notify({ level: isWarn ? "warn" : "error", message: text, dedupeKey: `t:${text.slice(0, 64)}` });
  }
}

function fillSelect(el, items, selected) {
  el.innerHTML = "";
  for (const [value, label] of items) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    if (value === selected) o.selected = true;
    el.appendChild(o);
  }
}

function initControls() {
  // 传输页和升级页各一份波特率，内容一致
  for (const id of ["baud", "upg-baud", "fl-baud", "sq-baud"]) {
    const baudSel = $(id);
    baudSel.innerHTML = "";
    for (const b of BAUDS) {
      const o = document.createElement("option");
      o.value = String(b);
      o.textContent = String(b);
      if (b === currentBaud) o.selected = true;
      baudSel.appendChild(o);
    }
  }
  $("baud").onchange = () => {
    const v = Number($("baud").value);
    if (v > 0) currentBaud = v;
  };
  fillSelect($("data-bits"), DATA_BITS, "eight");
  fillSelect($("stop-bits"), STOP_BITS, "one");
  fillSelect($("parity"), PARITY, "none");
  fillSelect($("flow"), FLOW, "none");
  const dtrEl = $("serial-dtr");
  const rtsEl = $("serial-rts");
  if (dtrEl) dtrEl.checked = localStorage.getItem("kdock_serial_dtr") !== "0";
  if (rtsEl) rtsEl.checked = localStorage.getItem("kdock_serial_rts") === "1";
  const syncRtsDisabled = () => {
    if (rtsEl) rtsEl.disabled = $("flow")?.value === "hardware";
  };
  const pushSignals = () => {
    if (dtrEl) localStorage.setItem("kdock_serial_dtr", dtrEl.checked ? "1" : "0");
    if (rtsEl) localStorage.setItem("kdock_serial_rts", rtsEl.checked ? "1" : "0");
    invoke("set_serial_signals", {
      dtr: dtrEl ? dtrEl.checked : true,
      rts: rtsEl && !rtsEl.disabled ? rtsEl.checked : null,
      slotId: activeMainSlotId(),
    }).catch((e) => toast(String(e), true));
  };
  if (dtrEl) dtrEl.onchange = pushSignals;
  if (rtsEl) rtsEl.onchange = pushSignals;
  if ($("flow")) $("flow").onchange = syncRtsDisabled;
  syncRtsDisabled();
  // 默认 CRLF：默认"无"的话，第一次点发送只会看到设备回显、不执行，像坏了一样
  const le0 = localStorage.getItem("kdock_le") || "crlf";
  fillSelect($("line-ending"), LINE_ENDINGS, le0);
  $("line-ending").onchange = () => localStorage.setItem("kdock_le", $("line-ending").value);
}

function serialConfig() {
  return {
    baud: currentBaud,
    data_bits: $("data-bits").value,
    stop_bits: $("stop-bits").value,
    parity: $("parity").value,
    flow_control: $("flow").value,
    dtr: $("serial-dtr") ? $("serial-dtr").checked : true,
    rts: $("serial-rts") ? $("serial-rts").checked : false,
  };
}

/** 构造给后端的 Endpoint（mode 决定读哪些字段）。 */
function buildEndpoint() {
  if (mode === "serial") {
    const port = $("ports").value;
    if (!port) throw new Error("先选一个串口");
    return { mode: "serial", port, config: serialConfig() };
  }
  if (mode === "tcp_client") {
    return { mode: "tcp_client", host: $("tcp-client-host").value.trim(), port: num($("tcp-client-port").value),
      local_addr: $("tcp-client-iface") ? $("tcp-client-iface").value || null : null };
  }
  if (mode === "tcp_server") {
    const picked = $("tcp-server-iface") ? $("tcp-server-iface").value : "";
    return { mode: "tcp_server", host: picked || $("tcp-server-host").value.trim(), port: num($("tcp-server-port").value) };
  }
  if (mode === "ssh") {
    const host = $("ssh-host").value.trim();
    if (!host) throw new Error(en("填一下 SSH 主机"));
    return {
      mode: "ssh", host, port: num($("ssh-port").value) || 22,
      user: $("ssh-user").value.trim(), password: $("ssh-pass").value,
      extra: $("ssh-extra") ? $("ssh-extra").value.trim() : "",
    };
  }
  return {
    mode: "udp",
    local_addr: $("udp-iface") ? $("udp-iface").value || null : null,
    local_port: num($("udp-local-port").value),
    remote_host: $("udp-remote-host").value.trim(),
    remote_port: num($("udp-remote-port").value),
  };
}

/** agent 用 port_open 连上主连接后，把界面里的「方式 / 参数」也切到它用的那套
 *  （不然用户看到的参数和实际连接对不上；状态和按钮本来就是轮询 get_stats 的，会自动跟上）。 */
function applyEndpointToUi(ep) {
  try {
    const t = ep.mode;
    if (!["serial", "tcp_client", "tcp_server", "udp", "ssh"].includes(t)) return;
    const sel = $("mode");
    if (sel) sel.value = t;
    switchMode(t);
    const setSel = (id, v) => {
      const s = $(id);
      if (!s) return;
      const o = [...s.options].find((x) => x.value === String(v));
      if (o) s.value = String(v);
    };
    if (t === "serial") {
      const port = ep.port || "";
      const portSel = $("ports");
      if (port && portSel && ![...portSel.options].some((x) => x.value === port)) {
        const opt = document.createElement("option");
        opt.value = port;
        opt.textContent = port;
        portSel.appendChild(opt);
      }
      setSel("ports", port);
      if (ep.config) {
        if (ep.config.baud) {
          const b = Number(ep.config.baud);
          const baudSel = $("baud");
          const hasStd = baudSel && [...baudSel.options].some((x) => x.value === String(ep.config.baud));
          if (hasStd) {
            if ($("baud-custom-chk")?.checked) {
              $("baud-custom-chk").checked = false;
              $("baud-custom-chk").dispatchEvent(new Event("change"));
            }
            if (b > 0) currentBaud = b;
            baudSel.value = String(ep.config.baud);
            baudSel.dispatchEvent(new Event("change"));
          } else if (b > 0 && $("baud-custom")) {
            if ($("baud-custom-chk") && !$("baud-custom-chk").checked) {
              $("baud-custom-chk").checked = true;
              $("baud-custom-chk").dispatchEvent(new Event("change"));
            }
            $("baud-custom").value = String(b);
            $("baud-custom").dispatchEvent(new Event("input"));
          }
        }
        if (ep.config.data_bits) setSel("data-bits", ep.config.data_bits);
        if (ep.config.stop_bits) setSel("stop-bits", ep.config.stop_bits);
        if (ep.config.parity) setSel("parity", ep.config.parity);
        if (ep.config.flow_control) setSel("flow", ep.config.flow_control);
        if (typeof ep.config.dtr === "boolean" && $("serial-dtr")) $("serial-dtr").checked = ep.config.dtr;
        if (typeof ep.config.rts === "boolean" && $("serial-rts")) $("serial-rts").checked = ep.config.rts;
        if ($("serial-rts")) $("serial-rts").disabled = $("flow")?.value === "hardware";
      }
    } else if (t === "tcp_client") {
      $("tcp-client-host").value = ep.host || "";
      $("tcp-client-port").value = ep.port ?? "";
      if ($("tcp-client-iface")) $("tcp-client-iface").value = ep.local_addr || "";
    } else if (t === "tcp_server") {
      $("tcp-server-host").value = ep.host || "0.0.0.0";
      $("tcp-server-port").value = ep.port ?? "";
      if ($("tcp-server-iface")) $("tcp-server-iface").value = ep.host || "";
    } else if (t === "ssh") {
      $("ssh-host").value = ep.host || "";
      $("ssh-port").value = ep.port ?? 22;
      $("ssh-user").value = ep.user || "";
    } else {
      $("udp-local-port").value = ep.local_port ?? "";
      if ($("udp-iface")) $("udp-iface").value = ep.local_addr || "";
      $("udp-remote-host").value = ep.remote_host || "";
      $("udp-remote-port").value = ep.remote_port ?? "";
    }
  } catch (_) { /* 界面字段对不上就算了，别因为这个报错 */ }
}

function num(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`端口不合法: ${v}`);
  return n;
}

function sshHistoryController() {
  if (!sshHistoryControllerPromise) {
    sshHistoryControllerPromise = import("./ssh-history.js").then(
      ({ createSshHistoryController }) => createSshHistoryController({
        doOpen,
        toast,
        translate: en,
      }),
    );
  }
  return sshHistoryControllerPromise;
}

async function ensureTerminalKeys() {
  if (!terminalKeysPromise) {
    terminalKeysPromise = Promise.all([import("./terminal-keys.js"), import("./terminal.js")])
      .catch((err) => { terminalKeysPromise = null; throw err; });
  }
  const [keys, term] = await terminalKeysPromise;
  terminalKeys = keys;
  termMod = term;
  if (!termRenderer) termRenderer = term.createTermRenderer();
  return terminalKeys;
}

function switchMode(next) {
  if (mode !== next) stopLoop();
  mode = next;
  document.querySelectorAll("[data-mode]").forEach((el) => {
    el.hidden = el.dataset.mode !== next;
  });
  void rxFramingSync();
  if (next === "ssh") {
    sshHistoryController().then((controller) => controller.bind()).catch(() => {});
  }
  // 收发消息框不重置：切换模式后输入内容与显示历史都保留
  refreshStats();
}

function fmtTs(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

// 解码：设备打印非 UTF-8(有些固件打的是 GB2312/GBK)时，切到 GBK 就从原始 hex 重新解码，
// 所以切编码对**历史记录**也立即生效（和它的 hex/ascii/gbk 三份都存在是一个思路）。
let encMode = localStorage.getItem("kdock_enc") || "utf-8";
const gbkCache = new Map();
function decodeEntry(e) {
  const raw = String(e.text ?? "");
  if (encMode !== "gbk" || !e.hex) return raw;
  if (gbkCache.has(e.hex)) return gbkCache.get(e.hex);
  let out = raw;
  try {
    const bytes = new Uint8Array((e.hex.match(/[0-9A-Fa-f]{2}/g) || []).map((h) => parseInt(h, 16)));
    out = new TextDecoder("gbk").decode(bytes);
  } catch (_) { /* 不支持就退回原文 */ }
  if (gbkCache.size > 4000) gbkCache.clear();
  gbkCache.set(e.hex, out);
  return out;
}

function displayEntryText(e) {
  const text = decodeEntry(e);
  return e.dir === "SYS" && window.kdockTranslateText
    ? window.kdockTranslateText(text)
    : text;
}

function bindEncoding() {
  const sel = $("encoding");
  sel.value = encMode;
  sel.onchange = () => {
    encMode = sel.value;
    localStorage.setItem("kdock_enc", encMode);
    gbkCache.clear();
    redrawRx();
    const msg = `${en("显示编码已切到 ")}${encMode.toUpperCase()}`;
    toast(msg, false);
  };
}

// ANSI 颜色（elog 的打印颜色控制）：`\033[31;22m...\033[0m`，还有 1m 加粗 / 4m 下划线，
// 级别色：ERROR 红 / WARN 黄 / INFO 青 / DEBUG 绿 / ASSERT 品红。
// 带色的话按 span 渲染；其它 CSI（清屏/移动光标）直接丢掉，别让它们跑到屏幕上。
const ANSI_FG = {
  30: "#5b6472", 31: "#ff6b6b", 32: "#3ddc97", 33: "#ffc857", 34: "#6ec6ff",
  35: "#b388ff", 36: "#4dd0e1", 37: "#dfe6ee",
  90: "#8b98a8", 91: "#ff9f9f", 92: "#8ef0c0", 93: "#ffdd8f",
  94: "#a5d8ff", 95: "#d0b8ff", 96: "#9ae8f0", 97: "#ffffff",
};
const ANSI_BG = {
  40: "#000000", 41: "#5c1f1f", 42: "#1f4d33", 43: "#5c4a1f",
  44: "#1f3357", 45: "#3f2050", 46: "#12494f", 47: "#3a4150",
};

function ansiToHtml(text) {
  const s = String(text)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\u001b\[(?![0-9;]*m)[0-9;?><!]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[()][0-9A-Za-z]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "");
  const re = /\u001b\[([0-9;]*)m/g;
  let out = "", last = 0, m, style = null;
  const close = () => { if (style) { out += "</span>"; style = null; } };
  const open = (st) => {
    close();
    if (!st) return;
    const parts = [];
    if (st.fg) parts.push(`color:${st.fg}`);
    if (st.bg) parts.push(`background:${st.bg};border-radius:3px;padding:0 3px`);
    if (st.bold) parts.push("font-weight:700");
    if (st.under) parts.push("text-decoration:underline");
    if (!parts.length) return;
    out += `<span style="${parts.join(";")}">`;
    style = st;
  };
  while ((m = re.exec(s))) {
    out += escapeHtml(s.slice(last, m.index));
    last = m.index + m[0].length;
    const codes = m[1] === "" ? [0] : m[1].split(";").map((x) => (x === "" ? 0 : Number(x)));
    let st = style ? { ...style } : {};
    for (const c of codes) {
      if (c === 0) st = {};
      else if (c === 1) st.bold = true;
      else if (c === 22) st.bold = false;
      else if (c === 4) st.under = true;
      else if (c === 24) st.under = false;
      else if (c === 39) st.fg = null;
      else if (c === 49) st.bg = null;
      else if (ANSI_FG[c]) st.fg = ANSI_FG[c];
      else if (ANSI_BG[c]) st.bg = ANSI_BG[c];
    }
    open(st.fg || st.bg || st.bold || st.under ? st : null);
  }
  out += escapeHtml(s.slice(last));
  close();
  return out;
}

/** 一条记录里可能含好几行（设备一次吐一批），按行拆开显示，时间戳沿用这条记录的时间 */
function entryLines(e) {
  if (rxMode === "hex" && e.dir !== "SYS") {
    return formatHexDump(e.hex, { text: displayEntryText(e) })
      .map((line) => `<span class="hexdump">${escapeHtml(line)}</span>`);
  }
  return splitTransferLines(ansiBackspaceText(displayEntryText(e))).map(ansiToHtml);
}

/** Backspace is an editing command in a log too; showing literal \b helps nobody. */
function ansiBackspaceText(text) {
  const s = String(text || ""), out = [];
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\u001b") {
      const m = /^\u001b(?:\[[0-9;?><!]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[()][0-9A-Za-z]|[@-Z\\-_])/.exec(s.slice(i));
      if (m) { out.push(m[0]); i += m[0].length; continue; }
    }
    const ch = s[i++];
    if (ch === "\b") {
      let j = out.length - 1;
      while (j >= 0 && out[j].startsWith("\u001b")) j--;
      if (j >= 0 && out[j] !== "\n") out.splice(j, 1);
    } else out.push(ch);
  }
  return out.join("");
}

function visibleEntries(entries = rxBuffer) {
  return rxOnly ? entries.filter((entry) => entry.dir === "RX") : entries;
}

function pushAsciiTx(text, ack) {
  const entry = {
    dir: "TX",
    ts_ms: liveTs(Date.now()),
    text,
    hex: ack?.hex || "",
    ascii: ack?.ascii || "",
    interactive: true,
  };
  const openAsciiTx = (entries) => {
    const last = entries[entries.length - 1];
    return !!last
      && last.dir === "TX"
      && last.interactive
      && !/[\r\n\u0003]$/.test(last.text || "");
  };
  const needsRedraw = !asciiMode || !!$("local-echo")?.checked;
  const pendingTail = rxPending[rxPending.length - 1];
  if (pendingTail && openAsciiTx(rxPending)) {
    appendAsciiTxEntry(rxPending, entry);
    if (needsRedraw) {
      rxDirty = true;
      scheduleRxFlush();
    }
    return;
  }
  if (!pendingTail && rxBuffer.length && openAsciiTx(rxBuffer)) {
    appendAsciiTxEntry(rxBuffer, entry);
    if (needsRedraw) {
      rxDirty = true;
      scheduleRxFlush();
    }
    return;
  }
  if (needsRedraw || rxPending.length) {
    pushEntry(entry);
    return;
  }
  entry.no = ++rxEntryNo;
  rxBuffer.push(entry);
  if (rxBuffer.length > MAX_RX) {
    rxBuffer = rxBuffer.slice(-MAX_RX);
    rxTrimmed = true;
    if (tailEntry && !rxBuffer.includes(tailEntry)) tailEntry = null;
  }
}

/** 增量重放终端屏（RX 原样，SYS 补换行，并在 (row, col) 渲染实时光标） */
function termRender() {
  if (!termRenderer) {
    void ensureTerminalKeys().then(() => { if (asciiMode) redrawRx(); });
    return "";
  }
  const localEcho = !!$("local-echo")?.checked;
  const res = termRenderer.render(visibleEntries(rxBuffer), {
    localEcho,
    key: `${localEcho ? 1 : 0}:${rxOnly ? 1 : 0}:${encMode}`,
    decode: displayEntryText,
    maxLines: 1000,
  });
  currentTermModes = res.modes;
  return res.html;
}

/** 一行日志的 HTML：左边一格是行号栏（不可选），右边是正文 —— 折行只缩进正文那一列 */
function lineRows(e) {
  const cls = e.dir === "TX" ? "tx" : e.dir === "SYS" ? "sys" : "rx-l";
  const tsOn = $("show-ts")?.checked;
  const dirOn = $("show-dir")?.checked;
  const dir = `<span class="${cls}">${e.dir}</span>`;
  // 方向标记跟时间戳绑在一起（一个方括号前缀，SSCOM 那样）；只有方向没时间戳时才单独占一个词
  const pfx = tsOn
    ? `<span class="ts">[${fmtTs(e.ts_ms)}${dirOn ? " " + dir : ""}]</span> `
    : dirOn ? dir + " " : "";
  const no = e.no ?? rxEntryNo + 1;   // 半行（还没成整行）先按下一条的号显示
  return entryLines(e).filter(Boolean).map((l, i) => logRowHtml(i === 0 ? no : null, pfx + l)).join("");
}

/** 序号开关统一走这里：存本机、两个页面的勾选框同步、所有日志容器的列跟着显隐、文件列表重画 */
function logNoSet(on, silent) {
  localStorage.setItem("kdock_show_no", on ? "1" : "0");
  for (const id of ["show-no", "fl-no"]) { const c = $(id); if (c) c.checked = on; }
  for (const el of document.querySelectorAll(".lognum")) el.classList.toggle("with-no", on);
  if ($("rx")) redrawRx();
  if (!silent && $("fl-items")) flList();
}

function rxSelectionActive() {
  const selection = window.getSelection();
  const box = $("rx");
  if (rxPointerHold) return true;
  if (!selection || selection.isCollapsed || !selection.rangeCount || !box) return false;
  return box.contains(selection.anchorNode) || box.contains(selection.focusNode);
}

function redrawRx(force = false) {
  stopReplay();
  const box = $("rx");
  if (!box) return;
  // Replacing innerHTML destroys the native selection. While the user is
  // selecting/copying, keep ingesting data but defer the DOM rebuild.
  if (!force && rxSelectionActive()) {
    rxRedrawDeferred = true;
    return;
  }
  rxRedrawDeferred = false;
  // 重画会重建整段内容：先记住用户现在看的位置，画完再放回去（跟随最新时才跳到底部）
  const keepTop = box.scrollTop;
  const wasBottom = stickBottom || keepTop + box.clientHeight >= box.scrollHeight - 8;
  const shown = visibleEntries(rxBuffer);
  let trimPx = 0;
  if (rxTrimmed) {
    rxTrimmed = false;
    if (!wasBottom && !asciiMode && keepTop > 0 && shown.length && box.firstElementChild) {
      const firstNo = String(shown[0].no);
      const baseTop = box.firstElementChild.offsetTop;
      for (const row of box.children) {
        if (row.firstChild && row.firstChild.textContent === firstNo) {
          trimPx = Math.max(0, row.offsetTop - baseTop);
          break;
        }
      }
    }
  }
  box.classList.toggle("with-no", logNoOn());            // 只管左边那一列显不显示
  const maxNo = Math.max(rxEntryNo, ...shown.map((e) => Number(e.no) || 0));
  applyLogNoWidth(box, maxNo);
  if (asciiMode) box.innerHTML = termRender();          // 终端走转义 HTML 以显示实时光标
  else box.innerHTML = shown.map(lineRows).join("");
  if (wasBottom && $("autoscroll").checked) {
    box.scrollTop = box.scrollHeight;
  } else {
    box.scrollTop = Math.max(0, keepTop - trimPx);        // 用户在上翻：扣除前段裁切高度，稳住视野
  }
}

function pushSys(text) {
  // 设备/升级日志经常一次给好几行（还夹着空行）：拆成"一行一条"，
  // 否则输出框里会出现字面量 "\n" 和空行。
  if (rxPaused) return;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    pushEntry({ dir: "SYS", ts_ms: liveTs(Date.now()), text: line, hex: "", ascii: "" });
  }
}

function ensureMissingPortOption(sel, savedPort) {
  if (!sel || !savedPort) return;
  Array.from(sel.options).forEach((o) => { if (o.dataset.missing === "1") o.remove(); });
  if (!Array.from(sel.options).some((o) => o.value === savedPort)) {
    const miss = document.createElement("option");
    miss.value = savedPort;
    miss.dataset.missing = "1";
    miss.textContent = `${savedPort}（${en("未接入")}）`;
    sel.insertBefore(miss, sel.firstChild);
  }
  sel.value = savedPort;
}

function applyPorts(ports) {
  {
    const preferred = ports.find((p) =>
      /Infineon DAS JDS|J-?Link/i.test(`${p.friendly || ""} ${p.description || ""}`));
    const opts = ports.length
      ? ports.map((p) => {
          const desc = p.friendly || p.description || "";
          return { value: p.port_name, label: desc ? `${p.port_name} — ${desc}` : p.port_name };
        })
      : [{ value: "", label: en("（没有检测到串口）") }];
    // 两个页面各有一份串口列表，内容保持一致
    for (const id of ["ports", "upg-ports", "fl-ports", "fl-rom-port", "sq-ports"]) {
      const sel = $(id);
      if (!sel) continue;
      const prev = sel.value;
      const saved = sel.dataset.savedPort || "";
      sel.innerHTML = "";
      for (const o of opts) {
        const n = document.createElement("option");
        n.value = o.value;
        n.textContent = o.label;
        if (o.value === prev) n.selected = true;
        sel.appendChild(n);
      }
      // 主传输页：如果恢复的标签绑定了已拔出的串口，保留「未接入」占位，绝不静默改绑到别的串口。
      if (id === "ports" && saved && !Array.from(sel.options).some((o) => o.value === saved)) {
        ensureMissingPortOption(sel, saved);
      } else if (opts.length && !sel.value) {
        const has = (v) => v && Array.from(sel.options).some((o) => o.value === v);
        const pick = has(saved) ? saved : (preferred && has(preferred.port_name) ? preferred.port_name : opts[0].value);
        if (pick) sel.value = pick;
      }
    }
    xferTabs?.setAvailablePorts(ports.map((p) => p.port_name));
  }
}

async function refreshPorts() {
  try {
    applyPorts(await invoke("list_ports"));
  } catch (e) {
    toast(String(e));
  }
}

/** 多网卡选择：所有 .net-iface 下拉共用同一份实际 IPv4 列表。 */
let netIfacesAt = 0;
async function refreshNetIfaces(force) {
  if (!force && Date.now() - netIfacesAt < 10000) return;   // 切页时顺手刷新，10 秒内不重复跑
  netIfacesAt = Date.now();
  try {
    NET_IFACES = (await invoke("net_interfaces")) || [];
  } catch (_) {
    NET_IFACES = [];
  }
  const list = NET_IFACES.slice().sort((a, b) =>
    String(a.InterfaceAlias || "").localeCompare(String(b.InterfaceAlias || ""))
    || String(a.IPAddress || "").localeCompare(String(b.IPAddress || "")));
  document.querySelectorAll("select.net-iface").forEach((sel) => {
    const prev = sel.value;
    sel.innerHTML = "";
    const auto = document.createElement("option");
    auto.value = "";
    auto.textContent = en("自动 / 全部网卡");
    sel.appendChild(auto);
    for (const it of list) {
      const ip = String(it.IPAddress || "");
      if (!ip) continue;
      const o = document.createElement("option");
      o.value = ip;
      o.textContent = `${it.InterfaceAlias || "网卡"} — ${ip}`;
      sel.appendChild(o);
    }
    const want = prev || sel.dataset.savedVal || "";
    if (want && Array.from(sel.options).some((o) => o.value === want)) sel.value = want;
  });
}

/** 顶栏那个连接状态：文字 / 颜色 / 悬停提示一起更新。
 *  窄窗口（≤720px）它只剩一个点，全靠在 title 上挂全文。 */
function chipSet(text, ok) {
  const c = $("status-chip");
  if (!c) return;
  c.textContent = text;
  c.className = "chip" + (ok ? " ok" : "");
  c.title = text;
}

/* ── 公网 IP 归属地：后端只回国家/地区，顶栏绝不显示或保存公网 IP ── */
let agNetip = null;
// 国家/地区名不进后端持久化：只保存 country code，按当前界面语言现场生成。
// 这样切语言时不会残留上一次语言的国家名，也不会把中文写死进 netip.json。
const NETIP_REGION_ZH = { HK: "中国香港", MO: "中国澳门", TW: "中国台湾" };
function netipCountryLabel(code) {
  const cc = String(code || "").trim().toUpperCase();
  if (!cc) return en("未知");
  if (LANG === "zh" && NETIP_REGION_ZH[cc]) return NETIP_REGION_ZH[cc];
  try {
    return new Intl.DisplayNames([LANG === "zh" ? "zh-CN" : "en"], { type: "region" }).of(cc) || cc;
  } catch (_) {
    return cc;
  }
}
function netipPaint(st) {
  if (st) agNetip = st;
  const b = agNetip || {};
  const label = netipCountryLabel(b.country);
  const chip = $("ip-location-chip");
  if (chip) {
    chip.textContent = en("公网 IP：") + (b.country ? label : en("未获取"));
    chip.title = b.updatedAt
      ? `${en("公网 IP 归属地")} · ${label}${b.city ? " · " + b.city : ""}`
      : en("公网 IP 归属地");
    chip.classList.toggle("blocked", !!b.blocked && !!b.country);
  }
  const summary = $("netip-summary");
  if (summary) {
    const place = [b.city, b.region].filter(Boolean).join(" / ") || "—";
    const updated = b.updatedAt ? new Date(b.updatedAt).toLocaleString(LANG === "zh" ? "zh-CN" : "en-US") : "—";
    summary.innerHTML =
      `<div class="row"><span class="k">${escapeHtml(en("归属地"))}</span><span class="v">${escapeHtml(label)}</span></div>` +
      `<div class="row"><span class="k">${escapeHtml(en("城市 / 地区"))}</span><span class="v">${escapeHtml(place)}</span></div>` +
      `<div class="row"><span class="k">${escapeHtml(en("网络组织"))}</span><span class="v wrap">${escapeHtml(b.org || "—")}</span></div>` +
      `<div class="row"><span class="k">${escapeHtml(en("最后更新"))}</span><span class="v">${escapeHtml(updated)}</span></div>`;
  }
  const budget = $("netip-budget");
  if (budget) {
    const used = Number(b.todayRequests || 0), max = Number(b.dailyLimit || 100);
    const pct = Math.min(100, Math.round((used / Math.max(1, max)) * 100));
    budget.innerHTML =
      `<div class="row"><span class="k">${escapeHtml(en("今日已请求"))}</span><span class="v">${used} / ${max}</span></div>` +
      `<div class="row"><span class="k">${escapeHtml(en("剩余"))}</span><span class="v">${Math.max(0, max - used)}</span></div>` +
      `<div class="row"><span class="k">${escapeHtml(en("统计日期"))}</span><span class="v">${escapeHtml(b.day || "—")}</span></div>` +
      `<div class="agctx-bar"><i style="width:${pct}%;background:hsl(var(--primary));display:block;height:100%"></i></div>` +
      (b.blocked ? `<div class="sub" style="color:hsl(var(--destructive))">${escapeHtml(en("今日额度已用完，明天自动恢复。"))}</div>` : "");
  }
  const stateEl = $("netip-state");
  if (stateEl) {
    if (b.refreshing) stateEl.textContent = en("后台更新中…");
    else if (b.nextRetryAt && Number(b.nextRetryAt) > Date.now()) {
      const sec = Math.max(1, Math.ceil((Number(b.nextRetryAt) - Date.now()) / 1000));
      stateEl.textContent = `${en("等待重试")} · ${sec}s`;
    } else if (b.lastError) stateEl.textContent = b.lastError;
    else if (b.updatedAt) stateEl.textContent = en("已刷新");
  }
  if ($("netip-retry") && b.retryCount != null) $("netip-retry").value = String(b.retryCount);
  if ($("netip-debounce") && b.debounceMs != null) $("netip-debounce").value = String(b.debounceMs);
}
async function netipLoad() {
  try { netipPaint(await invoke("netip_status")); } catch (_) { netipPaint(null); }
}
async function netipSave() {
  const retry = Math.max(0, Math.min(10, Number(($("netip-retry") || {}).value || 0)));
  const debounce = Math.max(200, Math.min(60000, Number(($("netip-debounce") || {}).value || 2500)));
  try {
    netipPaint(await invoke("netip_settings", { retryCount: retry, debounceMs: debounce }));
    toast(en("网络与代理设置已保存"));
  } catch (e) { toast(String(e)); }
}
async function netipRefresh() {
  const state = $("netip-state");
  if (state) state.textContent = en("正在查询…");
  try {
    netipPaint(await invoke("netip_refresh"));
    if (state) state.textContent = en("已刷新");
  } catch (e) {
    if (state) state.textContent = String(e);
    toast(String(e));
  }
}
function bindNetip() {
  netipLoad();
  if ($("netip-save")) $("netip-save").onclick = netipSave;
  if ($("netip-refresh")) $("netip-refresh").onclick = netipRefresh;
}
async function bindNetipEvents() {
  await listen("netip://changed", (ev) => netipPaint(ev.payload || null));
}
let statsSeq = 0;
let linkBusyOp = false;
function setMainLinkButtonsDisabled(disabled) {
  for (const id of ["open", "close", "upg-open", "upg-close"]) {
    const el = $(id);
    if (el) el.disabled = disabled;
  }
  if (!flIsNet()) {
    if ($("fl-open")) $("fl-open").disabled = disabled;
    if ($("fl-close")) $("fl-close").disabled = disabled;
  }
}

async function refreshStats() {
  const seq = ++statsSeq;
  const sid = activeMainSlotId();
  try {
    const [s, allSlots] = await Promise.all([
      invoke("get_stats", { slotId: sid }),
      xferTabs && xferTabs.manager.linkTabs().length > 1
        ? invoke("main_slots_list").catch(() => null)
        : Promise.resolve(null),
    ]);
    if (seq !== statsSeq || sid !== activeMainSlotId()) return;
    if (xferTabs) {
      const curTab = xferTabs.manager.getLinkTab(sid);
      if (curTab) curTab.stats = s;
      if (Array.isArray(allSlots)) {
        for (const item of allSlots) {
          const t = xferTabs.manager.getLinkTab(item.id);
          if (t) t.stats = item;
        }
      }
      xferTabs.syncAliasesFromStats();
      xferTabs.ui.render();
      xferTabs.refreshPreview();
    }
    const curTab = xferTabs?.manager.getLinkTab(sid);
    const hasAlias = !!curTab?.alias;
    const namedDisplay = hasAlias ? xferTabs.formatSlotDisplay(sid) : "";
    const reconnectLabel = LANG === "en"
      ? `Reconnecting ${s.reconnect_attempt || 0}/20`
      : `重连中 ${s.reconnect_attempt || 0}/20`;
    const state = s.connected
      ? en("已连接")
      : s.reconnecting ? reconnectLabel
        : s.listening ? en("监听中") : en("未连接");
    const multiPrefix = xferTabs && xferTabs.manager.linkTabs().length > 1 ? `#${sid} · ` : "";
    const chip = hasAlias
      ? (s.connected ? namedDisplay : `${namedDisplay} · ${state}`)
      : (multiPrefix + (s.connected ? (s.label || en("已连接")) : state));
    chipSet(chip, s.connected);
    syncUpgradeSummary();
    $("status").textContent = hasAlias
      ? (s.connected ? `${namedDisplay} · ${state} · ${s.label || ""}` : `${namedDisplay} · ${state}`)
      : (multiPrefix + (s.connected ? `${state} · ${s.label || ""}` : state));
    /* 只看收/发字符数(和字节数)，不要时长/速率 */
    $("stats").textContent =
      `${en("接收")} ${s.rx_chars ?? 0} ${en("字符")} / ${s.rx_bytes} B\n` +
      `${en("发送")} ${s.tx_chars ?? 0} ${en("字符")} / ${s.tx_bytes} B\n` +
      `${en("日志")} ${s.log_lines}${en(" 行")}`;
    // 升级页也看一眼"升级会挂在哪条连接上"
    const linkDesc = s.connected
      ? (hasAlias ? `${namedDisplay} · ${s.label || ""}` : `${s.label || ""}`)
      : s.reconnecting ? (hasAlias ? `${namedDisplay} · ${reconnectLabel}` : reconnectLabel)
        : s.listening ? (hasAlias ? `${namedDisplay} · ${en("监听中（等对端接入）")}` : en("监听中（等对端接入）"))
          : (hasAlias ? `${namedDisplay} · ${en("未连接")}` : en("未连接"));
    $("upg-link").textContent = linkDesc;
    $("upg-link").className = "dot" + (s.connected ? " ok" : s.reconnecting ? " warn" : "");
    $("fl-link").textContent = linkDesc;
    $("fl-link").className = "dot" + (s.connected ? " ok" : s.reconnecting ? " warn" : "");
    // 「连接」按钮跟着**真实状态**走：连上（不管谁连的：用户点的还是 agent 的 port_open）就变成
    // 「已连接」并点不动，断开之后才回到「连接」。
    const busy = !!(s.connected || s.listening || s.reconnecting);
    const label = s.connected ? "已连接" : s.reconnecting ? "重连中" : s.listening ? "监听中" : "连接";
    $("send").classList.toggle("primary", !!s.connected);
    const openBtn = $("open");
    if (openBtn) {
      if (openBtn.textContent !== en(label)) openBtn.textContent = en(label);
      openBtn.className = busy ? "btn connected" : "btn primary";
      openBtn.disabled = busy || linkBusyOp;
      const openTip = busy ? en("已连上，要换连接先点「断开」") : "";
      if (tipOf(openBtn) !== openTip) openBtn.dataset.tip = openTip;
    }
    const closeBtn = $("close");
    if (closeBtn) closeBtn.disabled = !busy || linkBusyOp;
    if ($("upg-open")) $("upg-open").disabled = busy || linkBusyOp;
    if ($("upg-close")) $("upg-close").disabled = !busy || linkBusyOp;
    if (!flIsNet()) {
      if ($("fl-open")) $("fl-open").disabled = busy || linkBusyOp;
      if ($("fl-close")) $("fl-close").disabled = !busy || linkBusyOp;
    } else {
      if ($("fl-open")) $("fl-open").disabled = !!flNetOpening;
      if ($("fl-close")) $("fl-close").disabled = !flNetId || !!flNetOpening;
    }
    flSyncButtons(busy);
  } catch (_) {
    /* 还没连接时拿不到，忽略 */
  }
}

async function doOpen() {
  if (linkBusyOp) return false;
  linkBusyOp = true;
  setMainLinkButtonsDisabled(true);
  const sid = activeMainSlotId();
  try {
    await rxFramingSync(true);
    const endpoint = buildEndpoint();
    const msg = await invoke("open_transport", { endpoint, slotId: sid });
    const shown = window.kdockTranslateText ? window.kdockTranslateText(msg) : msg;
    toast(shown, false);
    void notify({ level: "success", title: en("已连接"), message: shown, duration: 3200, dedupeKey: "main-link" });
    chartOnSlotReconnected(sid);
    if (sid === activeMainSlotId()) saveTransferPrefs();
    if (endpoint.mode === "ssh") {
      try {
        await (await sshHistoryController()).record(endpoint);
      } catch (_) { /* history is best-effort; connection stays usable */ }
    }
    return true;
  } catch (e) {
    const text = window.kdockTranslateText ? window.kdockTranslateText(String(e)) : String(e);
    toast(text, true, true);
    void window.kdockNotify.connectionError(text, { onRefreshPorts: () => { void refreshPorts(); } });
    return false;
  } finally {
    linkBusyOp = false;
    await refreshStats();
  }
}

async function doClose() {
  if (linkBusyOp) return;
  stopLoop();
  stopReplay();
  linkBusyOp = true;
  setMainLinkButtonsDisabled(true);
  const sid = activeMainSlotId();
  try {
    await xferTabs?.flushArchive(sid, true);
    const msg = await invoke("close_transport", { slotId: sid });
    const shown = window.kdockTranslateText ? window.kdockTranslateText(msg) : msg;
    toast(shown, false);
    void notify({ level: "info", title: en("已断开"), message: shown, duration: 2800, dedupeKey: "main-link" });
  } catch (e) {
    toast(String(e), true);
  } finally {
    linkBusyOp = false;
    await refreshStats();
  }
}

/** 发送与输出共用同一个“显示”模式：不再维护第二套 文本/HEX 开关。 */
function txMode() {
  return rxMode === "hex" ? "hex" : "text";
}
function beginTxLog(text) {
  if (rxPaused) return null;
  const entry = {
    dir: "TX",
    ts_ms: liveTs(Date.now()),
    text: String(text || ""),
    hex: "",
    ascii: "",
    awaitingAck: true,
  };
  pushEntry(entry);
  return entry;
}
function finishTxLog(entry, ack) {
  if (!entry) return;
  entry.text = ack.text;
  entry.hex = ack.hex;
  entry.ascii = ack.ascii;
  entry.awaitingAck = false;
  redrawRx();
}
function cancelTxLog(entry) {
  if (!entry) return;
  removeTransferEntry(rxPending, entry);
  removeTransferEntry(rxBuffer, entry);
  redrawRx();
}
async function doSend() {
  const payload = $("tx").value;
  const txm = txMode();
  const le = txm === "hex" ? "none" : $("line-ending").value;
  if (!payload.trim()) return toast(en("没有可发送的内容"));
  const sid = activeMainSlotId();
  const txEntry = beginTxLog(payload);
  try {
    // 后端返回真正写到线上的字节，TX 行直接用它渲染
    const ack = await invoke("write_data", { payload, mode: txm, lineEnding: le, slotId: sid });
    if (sid === activeMainSlotId()) {
      finishTxLog(txEntry, ack);
      if (payload && history[0] !== payload) {
        history.unshift(payload);
        history = history.slice(0, 30);
        refreshHistory();
      }
    } else if (txEntry) {
      txEntry.text = ack.text;
      txEntry.hex = ack.hex;
      txEntry.ascii = ack.ascii;
      txEntry.awaitingAck = false;
    }
    toast(`${en("已发送")} ${ack.bytes} B`);
    return true;
  } catch (e) {
    if (sid === activeMainSlotId()) cancelTxLog(txEntry);
    toast(String(e), true);
    return false;
  }
}

let loopBusy = false;
let loopGen = 0;
function stopLoop() {
  loopGen++;
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
  loopBusy = false;
  if ($("loop")) $("loop").checked = false;
}
function toggleLoop() {
  loopGen++;
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
  if ($("loop").checked) {
    const gen = loopGen;
    const ms = Math.max(10, Number($("loop-ms").value) || 1000);
    loopTimer = setInterval(async () => {
      if (gen !== loopGen || loopBusy) return;
      loopBusy = true;
      try {
        const ok = await doSend();
        if (gen === loopGen && !ok) stopLoop();
      } finally {
        loopBusy = false;
      }
    }, ms);
  }
}

async function reloadFromBackend() {
  const lines = await invoke("get_log", { slotId: activeMainSlotId() });
  stopReplay();
  if (rxTimer !== null) { clearTimeout(rxTimer); rxTimer = null; }
  rxPending = [];
  termRenderer?.reset();
  tailEntry = null;
  rxEntryNo = 0;
  const dec = new TextDecoder();
  const decoded = lines.map((l) => {
    const bytes = (l.data.match(/[0-9A-Fa-f]{2}/g) || []).map((h) => parseInt(h, 16));
    return {
      dir: l.dir,
      ts_ms: l.ts_ms,
      text: dec.decode(new Uint8Array(bytes)),
      hex: bytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" "),
      ascii: bytes.map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".")).join(""),
    };
  });
  const slice = decoded.length > MAX_RX ? decoded.slice(-MAX_RX) : decoded;
  rxBuffer = slice.map((e) => ({ ...e, no: ++rxEntryNo }));
  redrawRx();
  return decoded;
}

let replayTimer = null, replayGen = 0;
function stopReplay() {
  replayGen++;
  if (replayTimer !== null) { clearTimeout(replayTimer); replayTimer = null; }
}

function doReplay() {
  stopReplay();
  if (asciiMode) {
    const el = $("ascii-mode");
    if (el) { el.checked = false; el.dispatchEvent(new Event("change")); }
  }
  const speed = Math.max(0.1, Number($("speed").value) || 1);
  const snapshot = visibleEntries(rxBuffer).slice();
  if (!snapshot.length) return;
  const gen = replayGen;
  const box = $("rx");
  let i = 0;
  box.innerHTML = "";
  const step = () => {
    if (gen !== replayGen) return;
    if (i >= snapshot.length) {
      replayTimer = null;
      toast("回放结束");
      return;
    }
    box.insertAdjacentHTML("beforeend", lineRows(snapshot[i]));
    if (stickBottom && $("autoscroll").checked) box.scrollTop = box.scrollHeight;
    const curTs = Number(snapshot[i].ts_ms) || 0;
    const nextTs = i + 1 < snapshot.length ? (Number(snapshot[i + 1].ts_ms) || curTs) : curTs;
    const delay = i + 1 < snapshot.length ? Math.min(3000, Math.max(0, nextTs - curTs)) / speed : 0;
    i += 1;
    replayTimer = setTimeout(step, delay);
  };
  toast(`回放 ${snapshot.length} 行，速度 x${speed}`);
  step();
}


// ---------------- 升级页：本页自己连 + 选版本 + 升级 ----------------
// 过程信息全部走右边输出窗口(upgrade://log -> SYS 行)，界面只占几行。
let upgSource = "local";
let upgLocal = null;   // { name, bytes, info }
let upgItems = [];     // 读到的候选包（喂给版本下拉框）
let upgRunning = false;

function syncUpgradeSummary() {
  const summary = $("upgrade-summary");
  summary.hidden = document.documentElement.dataset.tab !== "upgrade";
  if (summary.hidden) return;
  const chip = $("status-chip");
  const target = chip.classList.contains("ok") ? chip.textContent : en("未连接设备");
  const fw = upgSource === "local" ? (upgLocal && {name: upgLocal.name, version: upgLocal.info.version})
    : upgItems[$("upg-version").selectedIndex];
  const file = fw ? fw.name + " · v" + fw.version : en("未选择固件");
  const text = target + "   /   " + file;
  if (summary.textContent !== text) summary.title = summary.textContent = text;
}
$("upg-version").addEventListener("change", syncUpgradeSummary);
function upgState(text, cls) {
  syncUpgradeSummary();
  const el = $("upg-state");
  el.textContent = en(text);
  el.className = "dot" + (cls ? " " + cls : "");
}

function hex8(v) {
  return (v >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

// ── 每页各自的连接块(升级页 / 文件页)：各有各的"方式 + 参数 + 连接/断开"，
//    但设备只有一条连接，所以最终都写回【传输】页那套控件上，只是三个入口 ──
function switchPaneMode(pfx, m) {
  $(`${pfx}-mode`).value = m;
  // data-<pfx>m 可以写多个值（空格隔开）：像"FTP / FTPS / TFTP 这一组字段"就共用一整块
  document.querySelectorAll(`[data-${pfx}m]`).forEach((el) => {
    el.hidden = !String(el.dataset[`${pfx}m`] || "").split(/\s+/).includes(m);
  });
}
/** 传输页 -> 这个页：切到该标签时同步一次，让用户看到当前连接参数 */
function syncPaneCtl(pfx) {
  const sel = $(`${pfx}-mode`);
  const cur = $("mode").value;
  const supported = sel && [...sel.options].some((o) => o.value === cur);
  const m = supported ? cur : "serial";
  switchPaneMode(pfx, m);
  if (m === "serial") {
    if ($("ports").value) $(`${pfx}-ports`).value = $("ports").value;
    $(`${pfx}-baud`).value = $("baud").value;
  } else if (m === "tcp_client") {
    $(`${pfx}-host`).value = $("tcp-client-host").value;
    $(`${pfx}-port`).value = $("tcp-client-port").value;
    if ($(`${pfx}-iface`) && $("tcp-client-iface")) $(`${pfx}-iface`).value = $("tcp-client-iface").value;
  } else if (m === "udp") {
    $(`${pfx}-host`).value = $("udp-remote-host").value;
    $(`${pfx}-port`).value = $("udp-remote-port").value;
    if ($(`${pfx}-iface`) && $("udp-iface")) $(`${pfx}-iface`).value = $("udp-iface").value;
  }
}
function wirePaneLink(pfx) {
  $(`${pfx}-mode`).onchange = () => switchPaneMode(pfx, $(`${pfx}-mode`).value);
  if ($(`${pfx}-refresh`)) $(`${pfx}-refresh`).onclick = refreshPorts;
  $(`${pfx}-open`).onclick = async () => {
    const m = $(`${pfx}-mode`).value;
    $("mode").value = m;
    switchMode(m);
    if (m === "serial") {
      if ($(`${pfx}-ports`).value) $("ports").value = $(`${pfx}-ports`).value;
      if ($(`${pfx}-baud`).value) { $("baud").value = $(`${pfx}-baud`).value; currentBaud = Number($(`${pfx}-baud`).value); }
    } else if (m === "udp") {
      $("udp-local-port").value = "0";
      $("udp-remote-host").value = $(`${pfx}-host`).value.trim();
      $("udp-remote-port").value = $(`${pfx}-port`).value;
      if ($(`${pfx}-iface`) && $("udp-iface")) $("udp-iface").value = $(`${pfx}-iface`).value;
    } else {
      $("tcp-client-host").value = $(`${pfx}-host`).value.trim();
      $("tcp-client-port").value = $(`${pfx}-port`).value;
      if ($(`${pfx}-iface`) && $("tcp-client-iface")) $("tcp-client-iface").value = $(`${pfx}-iface`).value;
    }
    await doOpen();
  };
  $(`${pfx}-close`).onclick = doClose;
}
wirePaneLink("upg");
function syncUpgProtocol() {
  const el = $("upg-protocol-note");
  if (!el) return;
  const mode = $("upg-mode").value;
  el.textContent = en(mode === "serial"
    ? "串口：KDock 自有 cshell + YMODEM，只接受 .fw；不是 STM32/ESP 出厂 ROM 下载器。"
    : mode === "udp"
      ? "UDP：KDock 自有 SVC1 服务通道，按偏移写入 .fw；不是厂商 ROM Bootloader。"
      : "TCP：KDock 自有 SVC1 服务通道，按偏移写入 .fw；不是厂商 ROM Bootloader。");
}
$("upg-mode").addEventListener("change", syncUpgProtocol);
function syncUpgCtl() { syncPaneCtl("upg"); syncUpgProtocol(); }

// ── 版本下拉框 / 读版本 ──
function fillVersions(items) {
  upgItems = items || [];
  const sel = $("upg-version");
  sel.innerHTML = "";
  if (!upgItems.length) {
    sel.innerHTML = '<option value="">（还没有读版本）</option>';
    return;
  }
  upgItems.forEach((it) => {
    const o = document.createElement("option");
    o.value = it.url || "";
    o.textContent = `v${it.version}   ${it.name}${it.size ? `   ${it.size} B` : ""}`;
    sel.appendChild(o);
  });
  sel.selectedIndex = 0;
  syncUpgradeSummary();
}

/** 版本内容也打到右边输出框 */
function printItems(src, items) {
  pushSys(`[升级] 读版本: ${src}`);
  if (!items.length) { pushSys("[升级]   没有可用固件"); return; }
  pushSys(`[升级]   共 ${items.length} 个（新的在上）:`);
  items.forEach((it) => {
    let s = `[升级]     v${it.version}   ${it.name}`;
    if (it.size) s += `   ${it.size} B`;
    if (it.crc32 != null) s += `   crc32=${hex8(it.crc32)}`;
    if (it.payload_crc32 != null) s += `   payload=${hex8(it.payload_crc32)}`;
    if (it.board) s += `   board=${it.board}`;
    pushSys(s);
  });
}

async function readVersions() {
  if (upgSource === "local") {
    if (!upgLocal) { toast("先选一个 .fw 文件"); return; }
    const it = {
      version: upgLocal.info.version, name: upgLocal.name, url: "", size: upgLocal.bytes.length,
      crc32: upgLocal.info.file_crc32, payload_crc32: upgLocal.info.payload_crc32, board: upgLocal.info.board,
    };
    fillVersions([it]);
    printItems(`本地文件 ${upgLocal.name}`, [it]);
    upgState(`${upgLocal.name}   v${it.version}`, "ok");
    return;
  }
  const url = $("upg-url").value.trim();
  if (!url) { toast("先填服务器地址"); return; }
  upgState("读取服务器 ...");
  try {
    const items = await invoke("server_fw_list", { url });
    fillVersions(items);
    printItems(url, items);
    upgState(`读到 ${items.length} 个版本`);
  } catch (e) {
    fillVersions([]);
    upgState("读版本失败: " + e, "err");
    pushSys(`[升级] 读版本失败: ${e}`);
  }
}
$("upg-read").onclick = readVersions;

// ── 来源：本地文件 / 服务器 ──
function switchUpgSource(v) {
  upgSource = v;
  $("upg-local-row").hidden = v !== "local";
  $("upg-url-row").hidden = v !== "server";
  upgLocal = null;
  fillVersions([]);
  if (v === "local") {
    upgState("未选择固件");
  } else if ($("upg-url").value.trim()) {
    readVersions();                 // 地址已经填好了就直接读，不用再点一下
  } else {
    upgState("填服务器地址后点【读版本】");
  }
}
$("upg-source").onchange = (e) => switchUpgSource(e.target.value);
$("upg-pick").onclick = async () => {
  try {
    const p = await dlgOpen({ title: "选择固件包", multiple: false, directory: false,
                              filters: [{ name: "固件包", extensions: ["fw"] }] });
    if (!p) return;
    const path0 = typeof p === "string" ? p : p.path;
    const name = path0.replace(/^.*[\\/]/, "");
    const buf = await readFile(path0);
    const bytes = Array.from(buf);
    const info = await invoke("fw_info_local", { name, data: bytes });
    upgLocal = { name, bytes, info };
    fillVersions([{
      version: info.version, name, url: "", size: bytes.length,
      crc32: info.file_crc32, payload_crc32: info.payload_crc32, board: info.board,
    }]);
    printItems(`本地文件 ${name}`, upgItems);
    upgState(`${name}   v${info.version}`, "ok");
  } catch (err) {
    upgLocal = null;
    fillVersions([]);
    upgState("这个文件不能用: " + err, "err");
  }
};

// 固件服务器地址直接填：给「目录」「manifest.json」或「单个 .fw 的 URL」都行
// （后端会自动补 /manifest.json，见 normalize_server_url / fetch_server_items）。
// 填过一次就记住，下次进来还在。
$("upg-url").value = (localStorage.getItem("kdock_upg_url") || "").replace(/\/manifest\.json$/i, "");
$("upg-url").onchange = () => {
  localStorage.setItem("kdock_upg_url", $("upg-url").value.trim());
  readVersions();
};
$("upg-url").onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") readVersions(); };

// ── 升级 ──
$("upg-go").onclick = async () => {
  if (upgRunning) return;
  if (upgSource === "local") {
    if (!upgLocal) { toast("先选一个 .fw 固件"); return; }
  } else if (!$("upg-version").value) {
    toast("先点【读版本】选一个版本");
    return;
  }
  try {
    await invoke("start_upgrade", {
      source: upgSource,
      url: upgSource === "server" ? $("upg-version").value : "",
      name: upgLocal ? upgLocal.name : "",
      data: upgLocal ? upgLocal.bytes : [],
    });
    upgState("准备升级 ...");
  } catch (e) {
    upgState("启动失败: " + e, "err");
  }
};

async function refreshUpgState() {
  try {
    const st = await invoke("upgrade_state");
    upgRunning = st.running;
    $("upg-go").disabled = st.running;
    $("upg-go").textContent = st.running ? `${en("升级中")} ${Math.round(st.percent || 0)}%` : en("升级");
    // 升级状态只写升级页；左下角那行只显示"连接状态"，两边不再抢
    if (st.running) upgState(st.text || "");
    else if (st.text) upgState(st.text, st.text.includes("失败") ? "err" : st.percent >= 100 ? "ok" : "");
  } catch (e) { /* ignore */ }
}


// ---------------- 文件页：列设备目录 / 把文件拉回本机 ----------------
// 网口走服务通道(LIST/OPEN/READ/CLOSE)，串口走 cshell 的 ls / get -t base64
let flEntries = [];
let flDirOf = "";
let flSeq = 0;      // 列目录可能并发(切页自动列 + 手动点)，只认最后一次

function flState(text, cls) {
  const el = $("fl-state");
  el.textContent = en(text);
  el.className = "dot" + (cls ? " " + cls : "");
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

let flLastMainConnected = false;
function flSyncButtons(mainConnected) {
  if (typeof mainConnected === "boolean") flLastMainConnected = mainConnected;
  const isNet = !!($("fl-mode") && flIsNet());
  const netOn = isNet && !!flNetId;
  const connected = isNet ? netOn : flLastMainConnected;
  const sel = $("fl-items");
  if (sel && !connected && !flEntries.length && (!sel.options.length || (sel.options.length === 1 && !sel.options[0].value))) {
    sel.innerHTML = '<option value="">' + en("未连接") + '</option>';
  }
  if ($("fl-reconnect")) $("fl-reconnect").hidden = connected;
  if ($("fl-list")) $("fl-list").classList.toggle("primary", connected);
  if ($("fl-mkdir")) $("fl-mkdir").disabled = !netOn;
  if ($("fl-del")) $("fl-del").disabled = !netOn || !(sel && sel.value);
}

async function flList() {
  const dir = $("fl-dir").value.trim() || "/";
  const my = ++flSeq;
  flState("读取目录 ...");
  try {
    // 网络盘（FTP/FTPS）用 netfs 那套；串口 / TCP 服务通道还是走设备的 cshell / 6666 服务
    const items = flIsNet() ? await flListNet(dir) : await invoke("device_list", { path: dir });
    if (my !== flSeq) return;          // 已经有更新的请求了，别拿旧结果覆盖
    flEntries = items;
    flDirOf = dir;
    const sel = $("fl-items");
    sel.innerHTML = "";
    let idx = 1;
    for (const it of items) {
      const o = document.createElement("option");
      o.value = it.name;
      if (it.is_dir) o.dataset.dir = "1";
      const noTxt = logNoOn() ? String(idx++).padStart(3) + "  " : "";      // 左边序号（跟日志同一开关）
      o.textContent = `${noTxt}${it.is_dir ? "DIR " : "FILE"}   ${String(it.size).padStart(10)}   ${it.name}`;
      sel.appendChild(o);
    }
    if (!items.length) sel.innerHTML = '<option value="">' + en("（空目录）") + '</option>';
    else sel.selectedIndex = 0;      // 动态塞进去的 option 不会自动选中第一项
    flSyncButtons();
    flState(`${items.length} ${en("项")}`);
  } catch (e) {
    if (my !== flSeq) return;
    flEntries = [];
    $("fl-items").innerHTML = '<option value="">' + en("（读不到）") + '</option>';
    flSyncButtons();
    flState("失败: " + e, "err");
    toast(String(e), true);
  }
}

async function flPull() {
  const name = $("fl-items").value;
  if (!name) {
    toast("先在列表里选一个文件（双击也能取）");
    return;
  }
  const it = flEntries.find((x) => x.name === name);
  const dir = flDirOf || ($("fl-dir").value.trim() || "/");
  if (it && it.is_dir) {                       // 目录就进去
    $("fl-dir").value = joinPath(dir, name);
    flList();
    return;
  }
  const path = joinPath(dir, name);
  const fname = name.replace(/\/+$/, "");
  const saveDir = $("fl-save-dir").value.trim();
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
  localStorage.setItem("kdock_save_dir", $("fl-save-dir").value.trim());
  flState(`传输中 ... ${path}`);
  try {
    let r;
    if (flIsNet()) {
      // FTP 走 RETR；TFTP 走 RRQ（后端按 tftp_host 有没有值来分）
      const h = $("fl-net-host").value.trim();
      r = await invoke("netfs_get", {
        id: flNetId, path, saveTo: save,
        tftpHost: flNetProto() === "tftp" ? h : null,
        tftpPort: flNetPort(),
        tftpLocal: $("fl-iface") ? $("fl-iface").value || null : null,
      });
    } else {
      r = await invoke("device_pull", { path, saveTo: save });
    }
    flState(`已保存到 ${save}   ${r.bytes} B   crc32=${hex8(r.crc32)}`, "ok");
    toast(`已保存到 ${save}（${r.bytes} B）`, false);
    void notify({ level: "success", title: en("文件管理"), message: `${save} (${r.bytes} B · CRC32 ${hex8(r.crc32)})`, duration: 3600, dedupeKey: "fl-xfer" });
  } catch (e) {
    flState("失败: " + e, "err");
    toast(String(e), true);
  }
}

/* ── 文件页的"网络盘"：FTP / FTPS（显式 + 隐式）/ TFTP ─────────────────────────
   串口和 TCP Client 那两条老路走主连接（device_list / device_pull / device_upload），
   网络盘走 netfs_*（后端自己维护一条有状态的控制连接）；TFTP 没有会话，后端按次问。
   两者在界面上是同一套动作：列目录 / 取回本机 / 发到设备。 */
const FL_NET_MODES = ["ftp", "ftps", "ftps_implicit", "tftp"];
let flNetId = 0;
function flIsNet() { return FL_NET_MODES.includes($("fl-mode").value); }
function flNetProto() { return $("fl-mode").value; }
function flNetPort() {
  const v = $("fl-net-port").value.trim();
  if (v) return Number(v);
  return flNetProto() === "tftp" ? 69 : flNetProto() === "ftps_implicit" ? 990 : 21;
}

/** 列目录：网络盘走 netfs_list，返回同样的 {name,size,is_dir} */
async function flListNet(dir) {
  if (!flNetId) throw new Error(en("先点「连接」（FTP/FTPS 要登录；TFTP 只是记一下地址）"));
  const items = await invoke("netfs_list", { id: flNetId, path: dir });
  return items.map((x) => ({
    name: x.name,
    size: x.size,
    is_dir: x.is_dir,
    mtime: x.mtime || "",
  }));
}

let flNetOpening = false;
async function flOpenNet() {
  if (flNetOpening) return;
  flNetOpening = true;
  if ($("fl-open")) $("fl-open").disabled = true;
  if ($("fl-close")) $("fl-close").disabled = true;
  const proto = flNetProto();
  const label = en("连接") + " " + proto.toUpperCase();
  flState(label + " …");
  try {
    if (flNetId) await flCloseNet(true);
    const r = await invoke("netfs_open", {
      proto,
      host: $("fl-net-host").value.trim(),
      port: flNetPort(),
      user: $("fl-net-user").value.trim(),
      password: $("fl-net-pass").value,
      insecure: !!($("fl-net-insecure") && $("fl-net-insecure").checked),
      localAddr: $("fl-iface") ? $("fl-iface").value || null : null,
    });
    flNetId = Number(r.id) || 0;
    flState(`${r.label}  ${r.note || ""}`, "ok");
    void notify({ level: "success", title: en("文件管理"), message: `${r.label}${r.note ? " (" + r.note + ")" : ""}`, duration: 3200, dedupeKey: "fl-net" });
    localStorage.setItem("kdock_fl_net", JSON.stringify({
      proto, host: $("fl-net-host").value.trim(), port: $("fl-net-port").value.trim(),
      user: $("fl-net-user").value.trim(),
    }));
    if (proto === "tftp") {
      $("fl-items").innerHTML = '<option value="">' + en("（TFTP 没有列表：直接填路径取/送）") + '</option>';
      flEntries = [];
    } else {
      if (!$("fl-dir").value.trim()) $("fl-dir").value = "/";
      flList();
    }
  } catch (e) {
    flNetId = 0;
    flState(en("失败: ") + e, "err");
    toast(String(e), true);
  } finally {
    flNetOpening = false;
    void refreshStats();
  }
}

async function flCloseNet(silent) {
  if (flNetId) {
    const oldId = flNetId;
    flNetId = 0;
    await invoke("netfs_close", { id: oldId }).catch(() => {});
    if (!silent) void notify({ level: "info", title: en("文件管理"), message: `${flNetProto().toUpperCase()} #${oldId}`, duration: 2600, dedupeKey: "fl-net" });
  }
  flState(en("未连接"));
  flEntries = [];
  flSyncButtons();
  if (!silent) void refreshStats();
}

/** 内置 TFTP 服务端：把本机当 TFTP 服务器（设备来取固件 / 把日志写回来） */
let tftpSrvOn = false;
function tftpSrvState(text, cls) {
  const d = $("fl-tftp-state");
  if (d) { d.textContent = en(text); d.className = "dot" + (cls ? " " + cls : ""); }
  const b = $("fl-tftp-go"), s = $("fl-tftp-stop");
  if (b) b.disabled = tftpSrvOn;
  if (s) s.disabled = !tftpSrvOn;
}
function tftpSrvLog(text) {
  const box = $("fl-tftp-log");
  if (!box) return;
  box.textContent += `[${new Date().toLocaleTimeString()}] ${text}\n`;
  if (box.textContent.length > 40000) box.textContent = box.textContent.slice(-30000);
  box.scrollTop = box.scrollHeight;
}
async function tftpSrvStart() {
  const root = $("fl-tftp-root").value.trim();
  if (!root) { toast(en("先选一个 TFTP 根目录")); return; }
  try {
    const r = await invoke("tftp_server_start", {
      root, port: Number($("fl-tftp-port").value) || 69,
      allowWrite: !!($("fl-tftp-write") && $("fl-tftp-write").checked),
    });
    tftpSrvOn = true;
    localStorage.setItem("kdock_tftp", JSON.stringify({ root, port: r.port, write: !!$("fl-tftp-write").checked }));
    tftpSrvState(`已启动 · UDP ${r.port} · ${r.root}`, "ok");
    tftpSrvLog(`UDP ${r.port} · ${r.root}`);
    void notify({ level: "success", title: "TFTP", message: `UDP ${r.port} · ${r.root}`, duration: 3200, dedupeKey: "fl-tftp" });
  } catch (e) {
    tftpSrvOn = false;
    tftpSrvState(en("启动失败: ") + e, "err");
    toast(String(e));
  }
}
async function tftpSrvStop() {
  await invoke("tftp_server_stop").catch(() => {});
  tftpSrvOn = false;
  tftpSrvState("未启动");
}

/** 连接/断开：串口/TCP 走主连接，网络盘走 netfs */
async function flConnect() {
  const m = $("fl-mode").value;
  if (FL_NET_MODES.includes(m)) return flOpenNet();
  $("mode").value = m;
  switchMode(m);
  if (m === "serial") {
    if ($("fl-ports").value) $("ports").value = $("fl-ports").value;
    if ($("fl-baud").value) { $("baud").value = $("fl-baud").value; currentBaud = Number($("fl-baud").value); }
  } else {
    $("tcp-client-host").value = $("fl-host").value.trim();
    $("tcp-client-port").value = $("fl-port").value;
    if ($("fl-iface") && $("tcp-client-iface")) $("tcp-client-iface").value = $("fl-iface").value;
  }
  await doOpen();
}

$("fl-mode").onchange = () => {
  const next = $("fl-mode").value;
  if (!FL_NET_MODES.includes(next) && flNetId) {
    void flCloseNet(true);
    flEntries = [];
    if ($("fl-items")) $("fl-items").innerHTML = "";
  }
  switchPaneMode("fl", next);
  flSyncButtons();
  void refreshStats();
};
if ($("fl-items")) $("fl-items").onchange = () => flSyncButtons();
$("fl-open").onclick = flConnect;
if ($("fl-reconnect")) $("fl-reconnect").onclick = flConnect;
$("fl-close").onclick = async () => {
  if (flIsNet()) await flCloseNet();
  else await doClose();
};
$("fl-refresh").onclick = refreshPorts;
if ($("fl-mkdir")) $("fl-mkdir").onclick = async () => {
  if (!flIsNet()) return toast(en("「新建目录」只在 FTP / FTPS 下可用"));
  const name = await agDialog({ title: en("新建目录"), text: en("目录名（建在当前路径下）"), input: true });
  if (!name.ok || !name.value) return;
  try {
    await invoke("netfs_mkdir", { id: flNetId, path: joinPath(flDirOf || $("fl-dir").value.trim() || "/", name.value.trim()) });
    flList();
  } catch (e) { flState(en("失败: ") + e, "err"); }
};
if ($("fl-del")) $("fl-del").onclick = async () => {
  if (!flIsNet()) return toast(en("「删除」只在 FTP / FTPS 下可用"));
  const name = $("fl-items").value;
  if (!name) return toast(en("先在列表里选一个"));
  const it = flEntries.find((x) => x.name === name);
  const path = joinPath(flDirOf || $("fl-dir").value.trim() || "/", name);
  const r = await agDialog({
    title: en("删除"),
    text: `确定删掉 ${path}${it && it.is_dir ? en("（目录）") : ""}？删了回不来。`,
    danger: true,
    okText: en("删除"),
  });
  if (!r.ok) return;
  try {
    await invoke("netfs_delete", { id: flNetId, path, isDir: !!(it && it.is_dir) });
    flList();
  } catch (e) { flState(en("失败: ") + e, "err"); }
};
if ($("fl-tftp-go")) $("fl-tftp-go").onclick = tftpSrvStart;
if ($("fl-tftp-stop")) $("fl-tftp-stop").onclick = tftpSrvStop;
if ($("fl-tftp-pick")) $("fl-tftp-pick").onclick = async () => {
  const p = await dlgOpen({ directory: true, multiple: false, title: en("选 TFTP 根目录") });
  if (p) { $("fl-tftp-root").value = typeof p === "string" ? p : p.path; }
};
if ($("fl-tftp-write")) $("fl-tftp-write").onchange = () => {
  if (tftpSrvOn) { tftpSrvStop().then(tftpSrvStart); }   // 开关改了要重启才生效
};

/** 文件页的持久化：上次用哪种方式 / FTP 服务器 / 内置 TFTP 服务端的根目录与端口 */
function flRestorePrefs() {
  try {
    const j = JSON.parse(localStorage.getItem("kdock_fl_net") || "null");
    if (j && j.proto) {
      $("fl-mode").value = j.proto;
      switchPaneMode("fl", j.proto);
      if (j.host) $("fl-net-host").value = j.host;
      if (j.port) $("fl-net-port").value = j.port;
      if (j.user) $("fl-net-user").value = j.user;
    }
  } catch (_) {}
  try {
    const t = JSON.parse(localStorage.getItem("kdock_tftp") || "null");
    if (t) {
      if (t.root) $("fl-tftp-root").value = t.root;
      if (t.port) $("fl-tftp-port").value = t.port;
      $("fl-tftp-write").checked = !!t.write;
    }
  } catch (_) {}
  tftpSrvState("未启动");
}

let flSendFile = null;   // { name, bytes }

$("fl-pick").onclick = async () => {
  try {
    const p = await dlgOpen({ title: "选择要发到设备的文件", multiple: false, directory: false });
    if (!p) return;
    const path0 = typeof p === "string" ? p : p.path;
    const name = path0.replace(/^.*[\\/]/, "");
    const buf = await readFile(path0);
    flSendFile = { name, bytes: Array.from(buf) };
    if (!$("fl-send-path").value.trim()) {
      const dir = flDirOf || ($("fl-dir").value.trim() || "/");
      $("fl-send-path").value = joinPath(dir, name);
    }
    flState(`待发送 ${name}   ${flSendFile.bytes.length} B`);
  } catch (e) { flState("选文件失败: " + e, "err"); }
};

$("fl-send").onclick = async () => {
  if (!flSendFile) { toast(en("先选一个本机文件")); return; }
  const path = $("fl-send-path").value.trim();
  if (!path) { toast(en("填一下设备上的目标路径")); return; }
  const n = flSendFile.bytes.length;
  flState(`发送中 ... ${path}`);
  try {
    let crc;
    if (flIsNet()) {
      const h = $("fl-net-host").value.trim();
      const r = await invoke("netfs_put", {
        id: flNetId, path, data: flSendFile.bytes,
        tftpHost: flNetProto() === "tftp" ? h : null,
        tftpPort: flNetPort(),
        tftpLocal: $("fl-iface") ? $("fl-iface").value || null : null,
      });
      crc = r.crc32;
    } else {
      crc = await invoke("device_upload", { path, data: flSendFile.bytes });
    }
    flState(`已发送 ${n} B  crc32=${hex8(crc)}`, "ok");
    void notify({ level: "success", title: en("文件管理"), message: `${path} (${n} B · CRC32 ${hex8(crc)})`, duration: 3400, dedupeKey: "fl-xfer" });
    flList();                                  // 刷新列表，能马上看到
  } catch (e) {
    flState("失败: " + e, "err");
    toast(String(e), true);
  }
};

$("fl-list").onclick = flList;
$("fl-pull").onclick = flPull;
$("fl-items").ondblclick = flPull;
$("fl-dir").onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") flList(); };
$("fl-up").onclick = () => {
  const d = ($("fl-dir").value.trim() || "/").replace(/\/+$/, "");
  const i = d.lastIndexOf("/");
  $("fl-dir").value = i <= 0 ? "/" : d.slice(0, i);
  flList();
};

// ---------------- 左栏标签页：传输 / 升级 / 文件 ----------------
/** 导航 key -> 中间用哪块操作区（升级沿用输出/输入那块"壳"） */
const WORK_OF = {
  link: "shell", upgrade: "shell", files: "files", cmds: "shell",
  chart: "chart", seq: "seq", flash: "flash", scope: "scope", capture: "capture", logic: "logic",
  debug: "debug",
  agent: "agent",
  env: "env",
  usb: "usb",
  kb: "kb",
  adb: "adb",
};

/** 窄窗时参数区是「整行挪到下面」的一条：按当前这张面板的内容量决定它多高（30~55vh 之间），
    内容少就不占地方、内容多也别逼着用户在小窗口里滚。宽窗（右栏模式）下这条不起作用。 */
function syncParamStrip() {
  const scale = uiScaleValue();
  // 用 UI 根节点的逻辑尺寸，而不是窗口像素 / scale；前者在 CSS zoom 和系统 DPI
  // 叠加时才是真正参与布局的尺寸。
  const root = document.getElementById("ui-root");
  const layoutW = root ? root.clientWidth : window.innerWidth / scale;
  if (layoutW > 1180) { document.documentElement.style.removeProperty('--param-max'); return; }
  const box = document.querySelector('.params');
  if (!box) return;
  const pane = [...box.querySelectorAll('[data-param]')].find((p) => !p.hidden);
  if (!pane) { document.documentElement.style.removeProperty('--param-max'); return; }
  const need = pane.scrollHeight + 24;                    // 上下留点缝
  const layoutH = root ? root.clientHeight : window.innerHeight / scale;
  const lo = Math.round(layoutH * 0.3), hi = Math.round(layoutH * 0.45);   // 上限跟容器查询里的 45cqh 一致：工作区得留得住
  document.documentElement.style.setProperty('--param-max', Math.min(hi, Math.max(lo, need)) + 'px');
}

/** 切页：左导航高亮 + 中间换操作区 + 右边换参数区 */
let agAutoParamsCollapsed = false;
let agParamsManualOpen = false;
let kbAutoParamsCollapsed = false;

function appLayoutWidth() {
  return document.getElementById("ui-root")?.clientWidth || window.innerWidth;
}

function paintParamToggle() {
  const btn = document.getElementById("tb-params");
  if (!btn) return;
  const off = document.documentElement.classList.contains("noparam");
  btn.classList.toggle("on", off);
  btn.title = off ? en("显示参数区") : en("收起参数区");
}

function setNoParam(off, persist = false) {
  const agentAnchor = document.documentElement.dataset.tab === "agent"
    ? captureAgentChatAnchor()
    : null;
  document.documentElement.classList.toggle("noparam", off);
  if (persist) localStorage.setItem("kdock_noparam", off ? "1" : "0");
  paintParamToggle();
  syncParamStrip();
  if (agentAnchor) {
    const restore = () => restoreAgentChatAnchor(agentAnchor);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(restore));
    } else {
      restore();
    }
  }
}

/** 窄窗口的 Agent 页优先保住对话与输入区；右栏自动折叠，
 *  用户仍可用顶部「参数区」按钮临时展开。 */
function syncAgentParamsAuto(tab) {
  const narrow = appLayoutWidth() <= 980;
  const root = document.documentElement;
  if (tab !== "agent" || !narrow) {
    if (agAutoParamsCollapsed) {
      if (localStorage.getItem("kdock_noparam") !== "1") setNoParam(false, false);
      agAutoParamsCollapsed = false;
    }
    agParamsManualOpen = false;
    return;
  }
  if (agParamsManualOpen) return;
  if (!root.classList.contains("noparam")) {
    setNoParam(true, false);
    agAutoParamsCollapsed = true;
  }
}

/** 浏览器以网页为主：进入时默认收起右侧说明栏，顶部参数按钮仍可临时展开。 */
function syncBrowserParamsAuto(tab) {
  const root = document.documentElement;
  if (tab !== "kb") {
    if (kbAutoParamsCollapsed) {
      setNoParam(false, false);
      kbAutoParamsCollapsed = false;
    }
    return;
  }
  if (!root.classList.contains("noparam")) {
    setNoParam(true, false);
    kbAutoParamsCollapsed = true;
  }
}

function closeTransientPopovers() {
  tbCloseMenus();
  document.querySelectorAll("details[data-popover][open]").forEach((d) => { d.open = false; });
  document.querySelectorAll(".agselect-menu").forEach((el) => { el.hidden = true; });
  document.querySelectorAll(".agselect-trigger[aria-expanded='true']").forEach((el) => el.setAttribute("aria-expanded", "false"));
  const morePop = document.getElementById("ag-more-pop");
  if (morePop) morePop.hidden = true;
}

function showPane(tab) {
  closeTransientPopovers();
  const btn = document.querySelector(`.navitem[data-tab="${tab}"]`);
  if (btn) document.querySelectorAll(".navitem").forEach((b) => b.classList.toggle("active", b === btn));
  const advToggle = document.getElementById("nav-advanced-toggle");
  if (advToggle) advToggle.classList.toggle("has-active", ADVANCED_TABS.has(tab));
  if (ADVANCED_TABS.has(tab)) openAdvancedNavFor(tab, true);
  const work = WORK_OF[tab] || tab;
  document.querySelectorAll("[data-work]").forEach((p) => { p.hidden = p.dataset.work !== work; });
  if (work === "agent") agUnreadClear();      // 切过来就算看过了，清掉未读角标
  document.querySelectorAll("[data-param]").forEach((p) => { p.hidden = p.dataset.param !== tab; });
  document.documentElement.dataset.tab = tab;      // 窄窗样式要按"当前这一页"决定收不收那条参数带（如计算器）
  syncUpgradeSummary();
  syncAgentParamsAuto(tab);
  syncBrowserParamsAuto(tab);
  if (tab === "runtime") void initRuntimePage();
  if (window.kdockSyncDataLang) window.kdockSyncDataLang();
  syncParamStrip();
  if (tab === "upgrade") syncUpgCtl();
  if (tab === "files") {
    // 网络盘模式（FTP/FTPS/TFTP）没连之前别去列目录：那会报"先点连接"
    if (!flIsNet()) {
      syncPaneCtl("fl");
      if (!flEntries.length) flList();
    }
  }
  if (tab === "adb") adbOnShow();
  const pg = $("tb-page");
  if (pg) { const p = TB_PAGES.find((x) => x[0] === tab); pg.textContent = p ? en(p[1]) : tab; }
  if (tab === "chart") void ensureLiveChart().then((api) => api?.onShow());
  // 网卡可能在软件运行期间插拔（USB 网卡 / 切换 Wi-Fi），进这几个页面时顺手刷新一次
  if (["link", "flow", "upgrade", "flash", "files"].includes(tab)) refreshNetIfaces();
  if (tab === "flash") { flashSync(); flashBootstrap(); }
  if (tab === "capture" && capRefresh) capRefresh();
  if (tab === "agent") agOnShow();
  if (tab === "batch") void initToolsPage("batch");
  if (tab === "calc" || tab === "datacalc") void initToolsPage("calc");
  if (tab === "logic") void initLogicPage();
  // 切页保持缓存，避免每次进入都重扫整套驱动/工具链；
  // 外部安装或卸载驱动后，用页面上的「扫描本机 / 重新扫描」强制同步。
  if (tab === "env") envRefresh();
  if (tab === "usb") usbOnShow();
  if (tab === "scope") { scSetView(scView); scResizePlot(); }
  kbSyncSoon();                                 // 浏览器页：进来就贴、离开就收（详见 kbSync）
  if (LANG === "en") langWalk();   // 这一页里"切过来才渲染"的文字（提示语/空态）再扫一遍
}

async function initToolsPage(page) {
  try {
    const module = await loadToolsPage();
    if (page === "batch") module.initBatch({ pushTx: pushEntry });
    else module.initCalc();
    if (LANG === "en") langWalk();
  } catch (error) {
    lazyPageError(page, error);
  }
}

async function initLogicPage() {
  try {
    const module = await loadLogicPage();
    module.initLogic();
    if (LANG === "en") langWalk();
  } catch (error) {
    lazyPageError("logic", error);
  }
}

async function initRuntimePage() {
  try {
    await loadRuntimePage();
    if (window.rtInit) await window.rtInit();
    if (LANG === "en") langWalk();
  } catch (error) {
    lazyPageError("runtime", error);
  }
}

/** 调试页（GDB/MI）暂时隐藏：代码全都在（页面、后端 debug.rs、解析都保留），
 *  把这一行改成 true 就能把左导航的「调试」重新放出来。 */
const DEBUG_UI = false;

/* ==========================================================================
   浏览器页：一块共享内部浏览器（后端 kbview.rs 的 WebView2 子视图）。
   页面、登录态和导航历史由浏览器页与 Agent 浏览器共同使用。
   ========================================================================== */
const KB_HOME_KEY = "kdock_browser_home";
const KBB_KIND = "browser";
let kbActivePage = KBB_KIND;
const kbPages = new Map();
let kbLastPlace = "";            // "x,y,w,h|url"，用来判断"要不要真的动它"
let kbSyncing = false;
let kbSyncQueued = false;
let kbSyncQueuedForce = false;
let kbWasCreated = false;
let kbAddressDirty = false;
let kbLastPlaceError = "";
let kbUrl = "";
const kbStoredHome = (localStorage.getItem(KB_HOME_KEY) || "").trim();
if (kbStoredHome) {
  if (kbIsWebUrl(kbStoredHome)) kbUrl = kbStoredHome;
  else localStorage.removeItem(KB_HOME_KEY);
}
// 旧版知识库有管理页 / 对话页两个地址。迁移时优先用管理页，并在任何情况下
// 清掉旧键，避免用户清空新首页后旧地址又在下次启动时复活。
const kbLegacyMgmt = (localStorage.getItem("kdock_kb_mgmt") || "").trim();
const kbLegacyChat = (localStorage.getItem("kdock_kb_chat") || "").trim();
const kbLegacyHome = kbLegacyMgmt || kbLegacyChat;
if (kbLegacyHome) {
  if (!kbUrl && kbIsWebUrl(kbLegacyHome)) {
    kbUrl = kbLegacyHome;
    localStorage.setItem(KB_HOME_KEY, kbLegacyHome);
  }
}
localStorage.removeItem("kdock_kb_mgmt");
localStorage.removeItem("kdock_kb_chat");
localStorage.removeItem("kdock_kb_focus");
kbPages.set(KBB_KIND, {
  id: KBB_KIND,
  url: kbUrl,
  title: "",
  icon: "",
  loading: false,
  created: false,
});


/** 地址补全：没写协议就按 https 来（Dify 这类都是 https） */
const kbNorm = normalizeBrowserUrl;

function kbWebUrlError(u) {
  if (kbIsWebUrl(u)) return "";
  return en("共享浏览器只支持 http:// 和 https:// 网址");
}

function kbIsWebUrl(u) {
  return isWebBrowserUrl(u);
}

function kbPageOf(id = kbActivePage) {
  let page = kbPages.get(id);
  if (!page) {
    page = { id, url: "", title: "", icon: "", loading: false, created: false };
    kbPages.set(id, page);
  }
  return page;
}

function kbSafeIcon(icon) {
  const value = String(icon || "").trim();
  return value.startsWith("data:image/") || value.startsWith("http://") || value.startsWith("https://")
    ? value : "";
}

function kbPaintIcon(box, icon) {
  if (!box) return;
  const safe = kbSafeIcon(icon);
  if (safe) {
    const img = document.createElement("img");
    img.src = safe;
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    box.replaceChildren(img);
  } else {
    box.innerHTML = '<svg aria-hidden="true"><use href="#ni-globe"></use></svg>';
  }
}

function kbSetPageIcon(id, icon) {
  const page = kbPageOf(id);
  page.icon = kbSafeIcon(icon);
  if (id === kbActivePage) kbPaintIcon($("kb-location-icon"), page.icon);
  kbRenderTabs();
}

function kbPageTitle(page) {
  return page.title || kbAddressLabel(page.url) || en("新页面");
}

function kbRenderTabs() {
  const box = $("kb-tabs");
  if (!box) return;
  box.innerHTML = "";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "kbtabnew";
  add.textContent = "＋";
  add.title = en("新页面");
  add.onclick = () => kbNewTab(true);
  box.appendChild(add);
  for (const page of kbPages.values()) {
    const tab = document.createElement("div");
    tab.className = "kbtab" + (page.id === kbActivePage ? " active" : "");
    tab.tabIndex = 0;
    tab.title = page.url || kbPageTitle(page);
    const title = document.createElement("span");
    title.className = "kbtabtitle";
    title.textContent = kbPageTitle(page);
    const icon = document.createElement("span");
    icon.className = "kbtabicon";
    kbPaintIcon(icon, page.icon);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "kbtabclose";
    close.textContent = "×";
    close.title = en("关闭页面");
    close.onclick = (event) => {
      event.stopPropagation();
      kbCloseTab(page.id).catch((e) => toast(String(e)));
    };
    tab.append(icon, title, close);
    tab.onclick = () => kbSelectPage(page.id).catch((e) => toast(String(e)));
    tab.onkeydown = (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        kbSelectPage(page.id).catch((e) => toast(String(e)));
      }
    };
    box.appendChild(tab);
  }
}

async function kbSelectPage(id, edit = false) {
  if (!kbPages.has(id)) return;
  kbActivePage = id;
  kbLastPlace = "";
  const page = kbPageOf(id);
  kbUrl = page.url || "";
  kbWasCreated = !!page.created;
  await invoke("kb_page_activate", { page: id }).catch(() => {});
  kbSetAddress(kbUrl, true);
  kbRenderTabs();
  kbEmptyText();
  if (edit) kbShowAddressEditor(true);
  kbSyncSoon();
}

function kbNewTab(edit = true) {
  const current = kbPages.get(kbActivePage);
  if (current && !current.created && !current.url && kbPages.size === 1) {
    kbPages.delete(current.id);
  }
  const id = `browser-${Date.now().toString(36)}-${kbPages.size + 1}`;
  kbPages.set(id, { id, url: "", title: "", icon: "", loading: false, created: false });
  kbSelectPage(id, edit).catch((e) => toast(String(e)));
}

async function kbCloseTab(id) {
  const ids = [...kbPages.keys()];
  const at = ids.indexOf(id);
  const page = kbPages.get(id);
  kbPages.delete(id);
  if (page?.created) await invoke("kb_page_close", { page: id }).catch(() => {});
  if (!kbPages.size) {
    kbPages.set(KBB_KIND, {
      id: KBB_KIND, url: "", title: "", icon: "", loading: false, created: false,
    });
    kbActivePage = KBB_KIND;
  } else if (id === kbActivePage) {
    const remaining = [...kbPages.keys()];
    kbActivePage = remaining[Math.min(Math.max(0, at), remaining.length - 1)] || remaining[0];
  }
  await kbSelectPage(kbActivePage);
  kbRenderTabs();
}

function kbAddressLabel(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(kbNorm(raw));
    const path = u.pathname && u.pathname !== "/" ? u.pathname : "";
    return `${u.hostname}${u.port ? ":" + u.port : ""}${path}`;
  } catch (_) {
    return raw.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  }
}

function kbSetLocation(url) {
  const text = $("kb-location-text");
  const location = $("kb-location");
  kbPaintIcon($("kb-location-icon"), kbPageOf().icon);
  if (text) text.textContent = kbAddressLabel(url) || en("由 Agent 打开页面，或点击输入地址");
  if (location) location.title = url || en("点击输入网址");
}

function kbShowAddressEditor(show) {
  const editor = $("kb-address-editor");
  const location = $("kb-location");
  const input = $("kb-url");
  if (!editor || !location || !input) return;
  editor.hidden = !show;
  location.hidden = show;
  if (show) {
    input.value = kbUrl || "";
    kbAddressDirty = false;
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  } else {
    kbAddressDirty = false;
    kbSetLocation(kbUrl);
  }
}

function kbSetAddress(url, force) {
  kbUrl = url;
  kbPageOf().url = url || "";
  kbSetLocation(url);
  const input = $("kb-url");
  if (input && (force || !kbAddressDirty)) input.value = url;
  kbRenderTabs();
}

/** 浏览页和 Agent 共用的入口：已有视图就导航，否则先建一块隐藏视图。 */
async function kbOpenUrl(url, page = kbActivePage) {
  const target = kbPageOf(page);
  kbSetLoading(true);
  try {
    await invoke("kb_open", { kind: page, url });
    target.url = url;
    target.created = true;
    kbActivePage = page;
    kbPageOf(page).created = true;
    kbWasCreated = true;
    kbLastPlace = "";
    kbRenderTabs();
  } catch (e) {
    kbSetLoading(false);
    throw e;
  }
}

/** 浏览器页现在露着吗（还得不是在弹窗或菜单浮层后面 —— 子视图是原生层，会盖住浮层） */
function kbVisible() {
  const pane = document.querySelector('[data-work="kb"]');
  if (!pane || pane.hidden) return false;
  const modal = document.getElementById("settings-modal");
  if (modal && !modal.hidden) return false;
  const help = document.getElementById("help-modal");
  if (help && !help.hidden) return false;
  const agdlg = document.getElementById("ag-dlg");
  if (agdlg && !agdlg.hidden) return false;
  const updDlg = document.getElementById("app-update-dlg");
  if (updDlg && !updDlg.hidden) return false;
  if (document.querySelector(".tb-menu-pop, .wsctxmenu, .kdmodal, .agselect-menu:not([hidden])")) {
    return false;
  }
  return true;
}

// 顶部菜单 / 右键菜单 / .kdmodal / 策略菜单出现或隐藏时，立刻同步隐藏原生 WebView2 防止遮挡浮层
if (typeof MutationObserver === "function" && document.body) {
  const KB_OVERLAY_SEL = ".tb-menu-pop, .wsctxmenu, .kdmodal, .agselect-menu";
  const hasOverlay = (nodes) => [...nodes].some(
    (n) => n.nodeType === 1 && (n.matches?.(KB_OVERLAY_SEL) || n.querySelector?.(KB_OVERLAY_SEL)),
  );
  const obs = new MutationObserver((records) => {
    if (!kbWasCreated) return;
    if (records.some((r) => hasOverlay(r.addedNodes) || hasOverlay(r.removedNodes))) {
      void kbSync(false);
    }
  });
  obs.observe(document.body, { childList: true });
  const tbMenu = document.getElementById("tb-menu");
  if (tbMenu) obs.observe(tbMenu, { childList: true, subtree: true });
}

/** 占位区（那块要被子视图盖住的矩形）在窗口客户区里的位置，CSS 像素 */
function kbRect(id) {
  const el = document.getElementById(id);
  if (!el) return null;
  const b = el.getBoundingClientRect();
  if (b.width < 60 || b.height < 60) return null;   // 没布局出来（页还没显示）就先不贴
  return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) };
}

async function kbPlace(hostId, url, emptyId, force) {
  // 没有首页又没有当前页时，不要保留一块空的原生视图。
  if (!url) {
    if (kbWasCreated) await invoke("kb_hide", { kind: kbActivePage }).catch(() => {});
    kbLastPlace = "";
    return;
  }
  const empty = document.getElementById(emptyId);
  const r = kbRect(hostId);
  if (!url || !r) {
    if (url) { await invoke("kb_hide", { kind: kbActivePage }).catch(() => {}); }
    kbLastPlace = "";
    return;
  }
  if (empty) empty.hidden = true;
  const live = await invoke("kb_current_url", { kind: kbActivePage }).catch(() => "");
  const key = `${r.x},${r.y},${r.w},${r.h}|${live || url}`;
  if (!force && kbLastPlace === key) return;
  if (!force && kbLastPlaceError === key) return;
  try {
    // 已有页面时只移动大小并显示，不重新导航，保留登录跳转。
    await invoke("kb_show", { kind: kbActivePage, url, x: r.x, y: r.y, w: r.w, h: r.h });
    kbLastPlace = key;
    kbLastPlaceError = "";
    kbWasCreated = true;
    kbStateText("");
  } catch (e) {
    kbSetLoading(false);
    kbLastPlace = "";
    kbLastPlaceError = key;
    kbEmptyText();
    kbStateText(String(e).slice(0, 80), "err");
    toast(String(e));
  }
}

function kbStateText(t, cls) {
  const el = $("kb-state");
  if (!el) return;
  el.textContent = t || "";
  el.title = t || "";
  el.style.color = cls === "err" ? "hsl(var(--destructive))" : "";
}

function kbSetLoading(on) {
  const progress = $("kb-progress");
  if (!progress) return;
  progress.classList.toggle("on", !!on);
  progress.setAttribute("aria-hidden", on ? "false" : "true");
}

/** 空态那块提示（没配地址 / 还没建起来） */
function kbEmptyText() {
  const el = $("kb-empty");
  if (!el) return;
  el.innerHTML = "";
  const icon = document.createElement("div");
  icon.className = "kbemptyicon";
  icon.innerHTML = '<svg aria-hidden="true"><use href="#ni-globe"></use></svg>';
  const title = document.createElement("div");
  title.className = "kbemptytitle";
  title.textContent = en("等待 Agent 打开页面");
  const sub = document.createElement("div");
  sub.className = "kbemptysub";
  sub.textContent = en("Agent 打开的页面会显示在这里；需要手动访问时再输入网址");
  const manual = document.createElement("button");
  manual.type = "button";
  manual.className = "btn small kbmanual";
  manual.textContent = en("输入网址");
  manual.onclick = (event) => {
    event.stopPropagation();
    kbShowAddressEditor(true);
  };
  el.append(icon, title, sub, manual);
  el.hidden = !!kbUrl && kbWasCreated;
  el.onclick = () => kbShowAddressEditor(true);
}

/** 贴 / 挪 / 收 —— 切页、改窗口大小、拖分栏都会调它（重复调不会重新加载页面） */
async function kbSync(force) {
  if (kbSyncing) {
    kbSyncQueued = true;
    kbSyncQueuedForce = kbSyncQueuedForce || !!force;
    return;
  }
  kbSyncing = true;
  try {
    if (!kbVisible()) {
      if (kbLastPlace || kbWasCreated) {
        await invoke("kb_hide_all").catch(() => {});
      }
      // 原生视图已经收起。缓存必须一起失效，否则切回同一布局时会被
      // 误判为“已经贴好”而跳过 kb_show，整块网页一直隐藏。
      kbLastPlace = "";
      return;
    }
    kbEmptyText();
    // Agent 可能在浏览器页不可见时创建 / 导航过共享页面。事件监听虽然平时
    // 都在，但冷启动计划任务等时序下可能错过；进入浏览器页时以后端当前 URL
    // 为准，避免明明有页面却显示空态。
    const live = await invoke("kb_current_url", { kind: kbActivePage }).catch(() => "");
    if (live) {
      kbUrl = live;
      kbWasCreated = true;
    }
    kbSetLocation(kbUrl || live);
    if ($("kb-url") && !kbAddressDirty && kbUrl) $("kb-url").value = kbUrl;
    await kbPlace("kb-host", kbUrl, "kb-empty", force);
    if (force) kbEmptyText();
  } finally {
    kbSyncing = false;
    if (kbSyncQueued) {
      const againForce = kbSyncQueuedForce;
      kbSyncQueued = false;
      kbSyncQueuedForce = false;
      setTimeout(() => { kbSync(againForce).catch(() => {}); }, 0);
    }
  }
}

/** 下一帧再同步（切页那一刻 DOM 刚显隐，直接量坐标会拿到 0） */
function kbSyncSoon() {
  setTimeout(() => { kbSync(false).catch(() => {}); }, 60);
}

function bindKb() {
  if (!$("kb-url")) return;
  const urlIn = $("kb-url");
  kbRenderTabs();
  invoke("kb_pages").then((pages) => {
    for (const page of pages || []) {
      const known = kbPageOf(page.id);
      known.url = page.url || known.url;
      known.title = page.title || known.title;
      known.icon = kbSafeIcon(page.icon) || known.icon;
      known.loading = !!page.loading;
      known.created = true;
      if (page.active) kbActivePage = page.id;
    }
    kbRenderTabs();
  }).catch(() => {});
  urlIn.value = kbUrl;
  kbSetLocation(kbUrl);
  kbEmptyText();
  urlIn.addEventListener("input", () => { kbAddressDirty = true; });

  const open = async () => {
    const u = kbNorm(urlIn.value);
    if (!u) { toast(en("先填个地址")); urlIn.focus(); return; }
    const bad = kbWebUrlError(u);
    if (bad) { toast(bad); urlIn.focus(); return; }
    const previous = kbUrl;
    kbUrl = u;
    try {
      await kbOpenUrl(u);
    } catch (e) {
      kbUrl = previous;
      toast(String(e));
      return;
    }
    kbAddressDirty = false;
    kbSetAddress(u, true);
    kbShowAddressEditor(false);
    await kbSync(true);
    kbEmptyText();
  };
  $("kb-open").onclick = () => open().catch((e) => toast(String(e)));
  $("kb-location")?.addEventListener("click", () => kbShowAddressEditor(true));
  urlIn.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") { e.preventDefault(); $("kb-open").click(); }
    if (e.key === "Escape") {
      kbShowAddressEditor(false);
    }
  });
  globalThis.__kdockBrowserReload = () => {
    if (!kbWasCreated) { toast(en("还没打开过")); return; }
    invoke("kb_reload", { kind: kbActivePage }).catch((e) => toast(String(e)));
  };
  $("kb-back").onclick = () => invoke("kb_back", { kind: kbActivePage }).catch((e) => toast(String(e)));
  $("kb-external").onclick = () => {
    const u = kbNorm(urlIn.value || kbUrl);
    if (!u) { toast(en("先填个地址")); return; }
    const bad = kbWebUrlError(u);
    if (bad) { toast(bad); return; }
    invoke("browser_open_external", { path: u }).catch((e) => toast(String(e)));
  };
  const me = $("kb-empty");
  if (me) {
    me.onclick = () => kbShowAddressEditor(true);
  }
  if ($("set-kb-home")) $("set-kb-home").value = localStorage.getItem(KB_HOME_KEY) || "";
  if ($("set-kb-save")) {
    $("set-kb-save").onclick = () => {
      const u = kbNorm($("set-kb-home").value);
      const bad = u ? kbWebUrlError(u) : "";
      if (bad) { toast(bad); return; }
      if (u) localStorage.setItem(KB_HOME_KEY, u); else localStorage.removeItem(KB_HOME_KEY);
      $("set-kb-home").value = u;
      if (u) { kbUrl = u; urlIn.value = u; }
      if ($("set-kb-state")) $("set-kb-state").textContent = en("已保存");
      toast(en("共享浏览器首页已保存"));
    };
  }
  if ($("set-kb-go")) {
    $("set-kb-go").onclick = () => {
      closeSettings();
      showPane("kb");
      if (!kbUrl) kbShowAddressEditor(true);
    };
  }
  document.querySelector("[data-kb-focus-main]")?.addEventListener("click", () => {
    kbShowAddressEditor(true);
    kbSyncSoon();
  });
  // 位置跟随：窗口缩放 / 拖分栏 / 抽屉式布局变化都算
  window.addEventListener("resize", () => { if (kbVisible()) kbSyncSoon(); syncParamStrip(); });
  // 参数区里的折叠卡展开/收起后，条带高度跟着变（toggle 不冒泡，用捕获接）
  document.addEventListener("toggle", (e) => { if (e.target && e.target.closest && e.target.closest(".params")) syncParamStrip(); }, true);
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => { if (kbVisible()) kbSyncSoon(); });
    const el = document.getElementById("kb-host");
    if (el) ro.observe(el);
  }
  if (window.kdockOnLang) window.kdockOnLang(kbEmptyText);
  // 兜底：有些变化（拖左栏/右栏的把手、改缩放）不会触发上面两个
  setInterval(() => { if (kbVisible()) kbSync(false).catch(() => {}); }, 700);
}

function bindTabs() {
  // 只绑带 data-tab 的；底部那个"设置"齿轮不是页面切换，别把它的 onclick 覆盖了
  document.querySelectorAll(".navitem[data-tab]").forEach((btn) => {
    btn.onclick = () => showPane(btn.dataset.tab);
  });
  if (!DEBUG_UI) {
    // 只是藏起来：不显示入口，也就进不去（页面本体留着，重开时不用再写一遍）
    const b = document.querySelector('.navitem[data-tab="debug"]');
    if (b) b.hidden = true;
  }
  initAdvancedNav();
  // 开局先把右栏对到当前页 —— 以前只有"点一下左导航"才会调 showPane，
  // 所以冷启动时右边是空的（连接参数、统计全都不见），得先点别的页再点回来才出来。
  const act = document.querySelector(".navitem.active[data-tab]");
  if (act) showPane(act.dataset.tab);
}

// ---------------- 实时图表（懒加载模块 src/live-chart.js，基于 uPlot） ----------------
let uPlotConstructor = null;
let liveChartApi = null;
let liveChartPromise = null;
const pendingChartHistory = new Map();

async function ensureUPlot() {
  if (!uPlotConstructor) uPlotConstructor = await loadUPlot();
  return uPlotConstructor;
}

function getSlotRxEntriesForChart(slotId) {
  const sid = Number(slotId) || activeMainSlotId();
  const isAct = sid === activeMainSlotId();
  const tab = isAct ? null : xferTabs?.manager?.getLinkTab(sid);
  const buf = isAct ? rxBuffer : (tab?.rxBuffer || []);
  const pend = isAct ? rxPending : (tab?.rxPending || []);
  const tail = isAct ? tailEntry : (tab?.tailEntry || null);
  const out = [];
  for (const list of [buf, pend]) {
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      if (e && e.dir === "RX" && e.text) out.push(e);
    }
  }
  if (tail && tail.text) out.push({ dir: "RX", ts_ms: tail.ts_ms || Date.now(), text: tail.text });
  return out;
}

async function openChartFile() {
  const picked = await dlgOpen({
    multiple: false,
    directory: false,
    filters: [{ name: "Data / Log", extensions: ["csv", "tsv", "jsonl", "json", "log", "txt"] }],
  });
  if (!picked) return null;
  const path0 = typeof picked === "string" ? picked : picked.path;
  if (!path0) return null;
  const text = new TextDecoder().decode(await readFile(path0));
  return { name: path0.replace(/^.*[\\/]/, "") || path0, path: path0, text };
}

async function saveChartFile({ defaultPath, filters, content, binary }) {
  const picked = await dlgSave({ defaultPath, filters });
  if (!picked) return false;
  if (binary) await writeFile(picked, content);
  else await writeTextFile(picked, content);
  return true;
}

async function ensureLiveChart() {
  if (liveChartApi) return liveChartApi;
  if (!liveChartPromise) {
    liveChartPromise = loadLiveChartPage().then(({ createLiveChart }) => {
      const workEl = document.querySelector('.workpane[data-work="chart"]');
      const paramEl = document.querySelector('.parampane[data-param="chart"]');
      if (!workEl || !paramEl) return null;
      liveChartApi = createLiveChart({
        workEl,
        paramEl,
        getLang: () => LANG,
        ensureUPlot,
        getActiveSlotId: activeMainSlotId,
        listSlots: () => (xferTabs ? xferTabs.listWorkflowSlots() : [{ id: 1, conn: "main#1", active: true, connected: false, displayName: `${en("主连接")}#1` }]),
        getSlotLogEntries: getSlotRxEntriesForChart,
        openFile: window.__TAURI_INTERNALS__ ? openChartFile : null,
        toast,
        saveFile: window.__TAURI_INTERNALS__ ? saveChartFile : null,
        onError: (err) => lazyPageError("chart", err),
      });
      if (pendingChartHistory.size) {
        for (const payload of pendingChartHistory.values()) {
          liveChartApi.syncSessionHistory({ ...payload, silentToast: true });
        }
        pendingChartHistory.clear();
      }
      window.__liveChart = liveChartApi;
      return liveChartApi;
    }).catch((error) => {
      liveChartPromise = null;
      lazyPageError("chart", error);
      return null;
    });
  }
  return liveChartPromise;
}

function chartFeed(slotId, text) {
  liveChartApi?.feed(slotId, text);
}

function chartSyncSessionHistory(payload) {
  if (!payload) return;
  const sid = Number(payload.slotId) || activeMainSlotId();
  if (liveChartApi) liveChartApi.syncSessionHistory(payload);
  else pendingChartHistory.set(sid, payload);
}

function chartOnSlotReconnected(slotId) {
  const sid = Number(slotId) || activeMainSlotId();
  pendingChartHistory.delete(sid);
  liveChartApi?.onSlotReconnected(sid);
}

function chartResize() {
  liveChartApi?.resize();
}

function bindChart() {
  window.addEventListener("resize", () => { liveChartApi?.resize(); });
}

// ---------------- 烧录：拉外部烧录器（openocd / J-Link / STM32CubeProgrammer） ----------------
// 只负责拼命令行 + 把输出流回中间那块日志；烧录器自己会去连探针。
const FL_TOOLS = {
  openocd: {
    exe: "openocd",
    mk: (o) => {
      const a = ["-f", `interface/${o.adapter}.cfg`, "-c", `adapter speed ${o.speed}`, "-f", `target/${o.target}.cfg`];
      const file = o.file ? o.file.replace(/\\/g, "/") : "";
      // 地址只对裸 .bin 有意义（hex/elf 自带地址），没选文件时也不拼
      const addr = o.file && /\.bin$/i.test(o.file) && o.addr ? ` ${o.addr}` : "";
      if (o.action === "flash") a.push("-c", `program ${file}${addr} verify reset exit`);
      else if (o.action === "erase") a.push("-c", "reset halt", "-c", `flash erase_address ${o.addr} 0x200000`, "-c", "exit");
      else if (o.action === "verify") a.push("-c", `verify_image ${file}${addr}`, "-c", "exit");
      else a.push("-c", "reset run", "-c", "exit");
      return a;
    },
  },
  jlink: {
    // 标准安装位置；版本号目录各家不同，界面上可以直接改（存 localStorage）
    exe: "C:/Program Files/SEGGER/JLink/JLink.exe",
    script: (o) => {
      const isBin = /\.bin$/i.test(o.file || "");
      const lines = [`device ${o.jlinkDev}`, `si ${o.iface.toUpperCase()}`, `speed ${o.speed}`, "connect"];
      const file = o.file;
      if (o.action === "flash") {
        lines.push(`loadfile ${file}${isBin ? " " + o.addr : ""}`);
        // .hex/.elf 的 loadfile 本身就会读回比对；只有 .bin 需要单独 VerifyBin
        if (isBin) lines.push(`verifybin ${file}, ${o.addr}`);
      } else if (o.action === "erase") {
        lines.push("erase");
      } else if (o.action === "verify") {
        if (isBin) lines.push(`verifybin ${file}, ${o.addr}`);
        else lines.push(`// ${file} 是 hex/elf，LoadFile 会自带校验，无需单独 verify`);
      }
      lines.push(o.action === "reset" ? "r" : "r", "go", "qc");
      return lines.filter(Boolean).join("\n");
    },
  },
  stm32cli: {
    exe: "STM32_Programmer_CLI",
    mk: (o) => {
      const a = ["-c", `port=${o.iface.toUpperCase()} mode=UR`];
      const isBin = /\.bin$/i.test(o.file || "");
      if (o.action === "flash") {
        a.push("-w", o.file);
        if (isBin) a.push(String(o.addr || "0x08000000").trim());
        a.push("-v", "-rst");
      } else if (o.action === "erase") {
        a.push("-e", "all", "-rst");
      } else if (o.action === "verify") {
        a.push("-v", o.file);
        if (isBin) a.push(String(o.addr || "0x08000000").trim());
      } else if (o.action === "reset") {
        a.push("-rst");
      }
      return a;
    },
  },
  pyocd: {
    exe: "pyocd",
    mk: (o) => {
      const isBin = /\.bin$/i.test(o.file || "");
      const target = (o.jlinkDev || o.target || "").trim();
      if (!target) throw new Error("pyOCD 需要目标芯片型号（fl-target）");
      if (o.action === "erase") {
        const a = ["erase", "-c", "-t", target];
        if (o.probe) a.push("-u", o.probe);
        return a;
      }
      if (o.action === "reset") {
        const a = ["reset", "-t", target];
        if (o.probe) a.push("-u", o.probe);
        return a;
      }
      if (o.action !== "flash") throw new Error("pyOCD 只支持烧录 / 擦除 / 复位");
      const a = ["flash", "-t", target];
      if (o.probe) a.push("-u", o.probe);
      if (isBin) a.push("-a", o.addr || "0x08000000");
      a.push(o.file);
      return a;
    },
  },
  netudp: {
    exe: "UDP 服务通道",
    mk: () => [],
  },
  wchlink: {
    exe: "wlink.exe",
    mk: (o) => {
      // wlink 的全局参数要放在子命令前面；--chip 可省略（自动识别）
      const chip = /^CH[0-9A-Z]+$/i.test(o.rawTarget || "") ? ["--chip", String(o.rawTarget).toUpperCase()] : [];
      if (o.action === "erase") return [...chip, "erase"];
      if (o.action === "reset") return [...chip, "reset"];
      if (o.action !== "flash") throw new Error("wlink 只支持烧录 / 擦除 / 复位");
      const a = [...chip, "flash"];
      if (/\.bin$/i.test(o.file)) a.push("-a", o.addr || "0x08000000");
      a.push(o.file);
      return a;
    },
  },
  aurix: {
    exe: "AURIXFlasher.exe",
    mk: (o) => {
      const a = ["-hex", o.file];
      if (o.target) a.push("-device", o.target);
      return a;
    },
  },
};
Object.assign(FL_TOOLS, FLASH_ROM_TOOLS);

// ---- 烧录工具路径：换电脑时可以在界面上指定，存 localStorage ----
const FL_CFG_KEYS = ["openocd", "openocd_scripts", "jlink", "stm32cli", "pyocd", "esptool", "wchlink", "aurix", "extra"];
let FL_CFG = {};
function flCfgLoad() {
  try { FL_CFG = JSON.parse(localStorage.getItem("kdock_flash_tools") || "{}") || {}; } catch (_) { FL_CFG = {}; }
  for (const k of FL_CFG_KEYS) if (typeof FL_CFG[k] !== "string") FL_CFG[k] = "";
  $("fl-tool-openocd").value = FL_CFG.openocd;
  $("fl-tool-scripts").value = FL_CFG.openocd_scripts;
  $("fl-tool-jlink").value = FL_CFG.jlink;
  $("fl-tool-stm32").value = FL_CFG.stm32cli;
  $("fl-tool-pyocd").value = FL_CFG.pyocd;
  $("fl-tool-esptool").value = FL_CFG.esptool;
  $("fl-tool-wch").value = FL_CFG.wchlink;
  $("fl-tool-aurix").value = FL_CFG.aurix;
  $("fl-extra").value = FL_CFG.extra;
}
function flCfgSave() {
  FL_CFG = {
    openocd: $("fl-tool-openocd").value.trim(),
    openocd_scripts: $("fl-tool-scripts").value.trim(),
    jlink: $("fl-tool-jlink").value.trim(),
    stm32cli: $("fl-tool-stm32").value.trim(),
    pyocd: $("fl-tool-pyocd").value.trim(),
    esptool: $("fl-tool-esptool").value.trim(),
    wchlink: $("fl-tool-wch").value.trim(),
    aurix: $("fl-tool-aurix").value.trim(),
    extra: $("fl-extra").value.trim(),
  };
  localStorage.setItem("kdock_flash_tools", JSON.stringify(FL_CFG));
}
/** 检测/校验烧录工具：结果回填到输入框，并把"找没找到/版本/来源"写到状态行 */
async function flDetectTools(clearFirst) {
  if (clearFirst) {
    for (const id of ["fl-tool-openocd", "fl-tool-scripts", "fl-tool-jlink", "fl-tool-stm32", "fl-tool-pyocd", "fl-tool-esptool", "fl-tool-wch", "fl-tool-aurix", "fl-extra"]) $(id).value = "";
  }
  flCfgSave();
  $("fl-tool-state").textContent = en("检测中…");
  try {
    flBootSet(30, en("检测烧录器…"));
    const r = await invoke("flash_tools", { overrides: FL_CFG });
    const seg = [];
    const map = [
      ["openocd", "fl-tool-openocd"], ["jlink", "fl-tool-jlink"], ["stm32cli", "fl-tool-stm32"],
      ["pyocd", "fl-tool-pyocd"], ["esptool", "fl-tool-esptool"], ["wchlink", "fl-tool-wch"], ["aurix", "fl-tool-aurix"],
    ];
    for (const pair of map) {
      const key = pair[0], id = pair[1];
      const t = r[key] || {};
      if (t.found) $(id).value = t.exe;
      const from = t.from === "manual" ? en("手动") : t.from === "path" ? "PATH" : en("自动找到");
      seg.push(key + (t.found ? " ✓ " + (t.version || "") + " (" + from + ")" : " ✗ " + en("没找到")));
    }
    const sc = (r.openocd || {}).scripts || "";
    if (sc) $("fl-tool-scripts").value = sc;
    seg.push("scripts" + (sc ? " ✓" : " ✗"));
    flBootSet(40, en("枚举探针…"));
    try {
      // 串口枚举和 pyOCD 探针查询互不依赖：并行跑，别让 Python 启动时间叠加
      const [ports, cmsis] = await Promise.all([
        invoke("list_ports").catch(() => []),
        invoke("cmsis_probe_detail").catch(() => null),
      ]);
      const das = (ports || []).find((p) => /Infineon DAS JDS/i.test(`${p.friendly || ""} ${p.description || ""}`));
      seg.push(das ? `DAS ✓ ${das.port_name}` : "DAS ✗");
      const jlink = (ports || []).find((p) => /J-?Link/i.test(`${p.friendly || ""} ${p.description || ""}`));
      seg.push(jlink ? `J-Link probe ✓ ${jlink.port_name}` : "J-Link probe ✗");
      seg.push(cmsis ? `CMSIS-DAP ✓ ${cmsis}` : "CMSIS-DAP ✗");
    } catch (_) {
      seg.push("DAS ✗");
    }
    flCfgSave();
    $("fl-tool-state").textContent = seg.join("  ·  ");
  } catch (e) {
    $("fl-tool-state").textContent = en("检测失败: ") + e;
  }
}

function flashOpts(action) {
  return {
    tool: $("fl-tool").value,
    adapter: $("fl-adapter") ? $("fl-adapter").value : "cmsis-dap",
    iface: ($("fl-swd-iface") ? $("fl-swd-iface").value : "swd"),
    speed: Number($("fl-speed").value) || 4000,
    target: $("fl-target").value.trim() || "stm32f4x",
    rawTarget: $("fl-target").value.trim(),
    jlinkDev: ($("fl-target").value.trim() || "STM32F407VG").toUpperCase(),
    file: $("fl-path").value.trim(),
    addr: $("fl-addr").value.trim(),
    action,
    netHost: $("fl-netudp-host") ? $("fl-netudp-host").value.trim() : "",
    netPort: $("fl-netudp-port") ? Number($("fl-netudp-port").value) || 6666 : 6666,
    netIface: $("fl-netudp-iface") ? $("fl-netudp-iface").value || null : null,
    probe: $("fl-probe") ? $("fl-probe").value.trim() : "",
    extra: $("fl-extra") ? $("fl-extra").value.trim() : "",
    port: $("fl-rom-port") ? $("fl-rom-port").value : "",
    baud: $("fl-rom-baud") ? Number($("fl-rom-baud").value) || 460800 : 460800,
  };
}

let FL_DEVS = [];          // 合并后的器件清单：{name, desc, group, src, path?, vendor?, core?}
let FL_DEVS_SRC = "";
let FL_PICK = null;        // 当前选中的器件
let FL_JLINK_PATH = "";

const flBadge = (x) => (x.src === "jlink" ? "J-Link"
  : en(x.group === "target" ? "openocd 芯片" : x.group === "board" ? "openocd 开发板" : "openocd 适配器"));

async function flLoadDevs(quiet) {
  $("fl-dev-src").textContent = en("读取中…");
  flBootSet(50, "扫描 OpenOCD 器件库…");
  const out = [];
  const srcTxt = [];
  // 1) openocd scripts（芯片 / 开发板 / 适配器）
  try {
    const list = await invoke("flash_scripts", { kind: "all", scriptsDir: FL_CFG.openocd_scripts || null });
    const GORD = { target: 0, board: 1, interface: 2 };
    list.sort((a, b) => ((GORD[a.group] == null ? 9 : GORD[a.group]) - (GORD[b.group] == null ? 9 : GORD[b.group]))
      || String(a.name).localeCompare(String(b.name)));
    for (const x of list) out.push({ ...x, src: "openocd" });
    const n = { target: 0, board: 0, interface: 0 };
    list.forEach((x) => { n[x.group] = (n[x.group] || 0) + 1; });
    srcTxt.push(`${en("openocd：芯片")} ${n.target} / ${en("开发板")} ${n.board} / ${en("适配器")} ${n.interface}`);
    // 适配器下拉顺便用 interface 列表填
    const sel = $("fl-adapter");
    const cur = sel.value;
    sel.innerHTML = "";
    list.filter((x) => x.group === "interface").forEach((x) => {
      const o = document.createElement("option");
      o.value = x.name; o.textContent = x.name;
      sel.appendChild(o);
    });
    if (Array.from(sel.options).some((o) => o.value === cur)) sel.value = cur;
  } catch (e) {
    if (!quiet) { flashLog(`[openocd] 器件库读取失败: ${e}\n`); toast(String(e), true); }
  }
  flBootSet(68, "枚举 J-Link / CMSIS-DAP…");
  // 2) J-Link 的 JLinkDevices.xml
  try {
    const r = await invoke("flash_jlink_devices", { path: null, exe: FL_CFG.jlink || null });
    const devs = (r && r.devices) || [];
    for (const d of devs) {
      const desc = [d.vendor, d.core, d.ram_addr ? `RAM ${d.ram_addr}/${d.ram_size}` : ""].filter(Boolean).join(" · ");
      out.push({ name: d.name, desc, group: "jlink", src: "jlink", vendor: d.vendor, core: d.core });
    }
    FL_JLINK_PATH = (r && r.path) || "";
    srcTxt.push(en("J-Link：") + devs.length + en("（") + en(String((r && r.source) || "库")) + en("）"));
    $("fl-dev-src").title = FL_JLINK_PATH ? `J-Link device DB: ${FL_JLINK_PATH}` : en("没找到 J-Link 器件库");
  } catch (e) {
    srcTxt.push(en("J-Link 器件库：没找到 JLinkDevices.xml"));
  }
  FL_DEVS = out;
  FL_DEVS_SRC = srcTxt.join("  |  ");
  flBootSet(88, "整理器件列表…");
  $("fl-dev-src").textContent = FL_DEVS_SRC;
  $("fl-dev-src").title = FL_DEVS_SRC;        // 窄窗会截断成省略号，悬停能看全
  if (!quiet) flashLog(`${FL_DEVS_SRC}\n`);
  flRenderDevs();
}

function flRenderDevs() {
  const box = $("fl-dev-list");
  if (!box) return;
  const kw = ($("fl-dev-filter").value || "").trim().toLowerCase();
  const src = $("fl-src").value;
  box.innerHTML = "";
  if (!FL_DEVS.length) {
    box.innerHTML = '<p class="hint">' + en("还没有器件库，点右上角「↻ 刷新」。") + '</p>';
    return;
  }
  const frag = document.createDocumentFragment();
  let shown = 0;
  for (const x of FL_DEVS) {
    if (src === "jlink" ? x.src !== "jlink" : (src !== "all" && !(x.src === "openocd" && x.group === src))) continue;
    if (kw && !(x.name.toLowerCase().includes(kw) || (x.desc || "").toLowerCase().includes(kw))) continue;
    if (shown++ >= 600) break;
    const b = document.createElement("button");
    b.className = "devitem";
    b.title = x.desc || x.path || "";
    const n = document.createElement("span"); n.className = "dn"; n.textContent = x.name;
    const d = document.createElement("span"); d.className = "dd"; d.textContent = x.desc || (x.path || "");
    const g = document.createElement("span"); g.className = "badge" + (x.src === "jlink" ? " jlink" : " openocd"); g.textContent = flBadge(x);
    b.appendChild(n); b.appendChild(d); b.appendChild(g);
    b.onclick = () => flPickDev(x);
    frag.appendChild(b);
  }
  box.appendChild(frag);   // 一次性挂载，避免 600 次重排
  if (!shown) box.innerHTML = '<p class="hint">没匹配的型号（换个来源或关键字试试）。</p>';
}

/** 点器件：J-Link 器件 = 用 J-Link Commander 烧；openocd 芯片 = 目标芯片；开发板 = 读它的 cfg 反查 */
async function flPickDev(x) {
  FL_PICK = x;
  $("fl-dev-pick").textContent = x.src === "jlink" ? `J-Link · ${x.name}` : `${x.group} · ${x.name}`;
  if (x.src === "jlink") {
    $("fl-tool").value = "jlink";
    $("fl-target").value = x.name;
    flashSync();
    return toast(`J-Link 器件 = ${x.name}`);
  }
  if (x.group === "target") {
    $("fl-target").value = x.name;
    flashSync();
    return toast(`目标芯片 = ${x.name}`);
  }
  if (x.group === "interface") {
    $("fl-adapter").value = x.name;
    flashSync();
    return toast(`适配器 = ${x.name}`);
  }
  try {
    const txt = await invoke("flash_cfg_text", { path: x.path });
    const t = txt.match(/target\/([\w.\-]+)\.cfg/);
    const i = txt.match(/interface\/([\w.\-]+)\.cfg/);
    const got = [];
    if (t) { $("fl-target").value = t[1]; got.push(`芯片 ${t[1]}`); }
    if (i && Array.from($("fl-adapter").options).some((o) => o.value === i[1])) { $("fl-adapter").value = i[1]; got.push(`适配器 ${i[1]}`); }
    flashSync();
    toast(got.length ? `开发板 ${x.name}: 已选 ${got.join(" / ")}` : `开发板 ${x.name} 里没写 target/interface，芯片得手选`);
  } catch (e) { toast("读板级 cfg 失败: " + e); }
}

function flashSync() {
  $("fl-path").title = $("fl-path").value;
  $("flash-copy").disabled = !$("fl-path").value.trim();
  const o = flashOpts("flash");
  const t = FL_TOOLS[o.tool];
  const ui = flashToolUi(o.tool);
  for (const el of document.querySelectorAll(".fl-probe-only")) el.hidden = !ui.probe;
  if ($("fl-netudp-row")) $("fl-netudp-row").hidden = !ui.kdockOta;
  if ($("fl-rom-serial-row")) $("fl-rom-serial-row").hidden = !ui.serialRom;
  if ($("fl-rom-dfu-note")) $("fl-rom-dfu-note").hidden = !ui.dfu;
  if ($("fl-file-addr-row")) $("fl-file-addr-row").hidden = ui.kdockOta;
  if ($("fl-addr-label")) $("fl-addr-label").textContent = en(o.tool === "esprom" ? "Flash 偏移" : "地址");
  if ($("fl-rom-port")) $("fl-rom-port").disabled = !ui.serialRom;
  const hints = {
    stm32dfu: "STM32 系统 Bootloader · USB DFU：BOOT0=1 后复位/上电，使用 CubeProgrammer 的 USB1。",
    stm32uart: "STM32 系统 Bootloader · UART：BOOT0=1 后复位/上电，连接芯片指定的 USART。",
    esprom: "ESP32 / ESP8266 串口 ROM：拉低 GPIO0（BOOT）后复位；只烧 .bin，合并镜像通常从 0x0 开始。",
    netudp: "这是 KDock 自有 OTA（SVC1 + .fw），不是厂商出厂 ROM Bootloader。",
  };
  if ($("fl-route-hint")) $("fl-route-hint").textContent = en(hints[o.tool]
    || "调试探针直接通过 SWD/JTAG 写片上 Flash，不依赖设备里的 bootloader。");
  if ($("fl-fw-hint")) {
    $("fl-fw-hint").textContent = en(o.tool === "esprom"
      ? "ESP ROM 只接受 .bin；多镜像请先用 esptool merge_bin 合并，再填写合并后的起始偏移。"
      : ui.rom
        ? ".hex / .elf 自带地址；.bin 需要填写芯片 Flash 地址。此路径使用厂商出厂 ROM Bootloader。"
        : ".hex / .elf 自带地址；.bin 需填写起始地址。.fw 请在「固件升级」页使用。");
  }
  let preview = "";
  try {
    if (ui.kdockOta) preview = `KDock OTA · UDP ${o.netHost}:${o.netPort} · ${o.file || "<选择 .fw 固件>"}`;
    else if (o.tool === "jlink") preview = `${t.exe} -CommanderScript <临时脚本>\n脚本内容:\n${t.script(o)}`;
    else preview = `${t.exe} ${t.mk(o).join(" ") }`;
  } catch (e) {
    preview = `${en("配置未完成")}: ${e.message || e}`;
  }
  $("fl-cmd").textContent = preview;
}

/** 烧录日志：一行一行进，每行带行号（清空后从 1 重数） */
function flashLog(text) {
  const el = $("fl-log");
  if (!el) return;
  el.classList.toggle("with-no", logNoOn());
  const lines = String(text == null ? "" : text).split("\n");
  while (lines.length && lines[0] === "" && !el.childElementCount) lines.shift();   // 开头那个换行不留空行
  let html = "";
  for (const line of lines) html += line.trim() === "" ? logRowHtml(null, "") : logRowHtml(++flLogNo, escapeHtml(line));   // 空行不占号（跟传输页的多行日志一致）
  applyLogNoWidth(el, flLogNo);
  el.insertAdjacentHTML("beforeend", html);
  el.scrollTop = el.scrollHeight;
}

function flBootShow(text) {
  const box = $("fl-boot");
  if (!box) return;
  box.hidden = false;
  $("fl-boot-text").textContent = en(text);
  $("fl-boot-bar").style.width = "5%";
  if ($("fl-boot-pct")) $("fl-boot-pct").textContent = "5%";
}
function flBootSet(pct, text) {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  if ($("fl-boot-bar")) $("fl-boot-bar").style.width = `${p}%`;
  if ($("fl-boot-pct")) $("fl-boot-pct").textContent = `${p}%`;
  if ($("fl-boot-text") && text) $("fl-boot-text").textContent = en(text);
}
function flBootHide() {
  const box = $("fl-boot");
  if (box) box.hidden = true;
}
const flYield = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

async function flashAction(action) {
  const o = flashOpts(action);
  const t = FL_TOOLS[o.tool];
  if (isSerialRomTool(o.tool) && !o.port) return toast("先选择串口");
  if (o.tool === "esprom" && ["flash", "verify"].includes(action)) {
    if (!o.file) return toast("先选择固件文件");
    if (!/\.bin$/i.test(o.file)) return toast("ESP ROM 烧录只接受 .bin；多镜像请先合并");
  }
  if (o.tool === "netudp") {
    if (action !== "flash") return toast("UDP 网络设备只支持烧录");
    if (!o.file) return toast("先选 .fw 固件");
    if (!/\.fw$/i.test(o.file)) return toast("UDP 网络设备烧录只接受 .fw 包");
    if (!o.netHost) return toast("填目标 IP");
    try {
      $("mode").value = "udp";
      switchMode("udp");
      $("udp-local-port").value = "0";
      $("udp-remote-host").value = o.netHost;
      $("udp-remote-port").value = String(o.netPort);
      if ($("udp-iface") && o.netIface) $("udp-iface").value = o.netIface;
      const opened = await doOpen();
      if (!opened) return;
      const buf = await readFile(o.file);
      const name = o.file.replace(/^.*[\\/]/, "");
      pushSys(`[烧录] UDP 服务通道 ${o.netHost}:${o.netPort}，发送 ${name}`);
      await invoke("start_upgrade", { source: "local", url: "", name, data: Array.from(buf) });
    } catch (e) {
      flashLog(`启动失败: ${e}\n`);
      toast(String(e), true);
    }
    return;
  }
  if ((action === "flash" || action === "verify") && !o.file) return toast("先选固件文件");
  flashLog(`\n===== ${action} =====\n`);
  $("fl-log").classList.remove("err");
  try {
    let args = t.mk ? t.mk(o) : [];
    if (o.tool === "jlink") {
      const path0 = await invoke("write_temp_file", { name: "kdock.jlink", content: t.script(o) });
      args = ["-CommanderScript", path0, "-ExitOnError", "1"];
    }
    // 工具路径：界面上填了就用界面上的（换电脑时用），否则用默认/自动检测结果
    const exe = o.tool === "openocd" ? (FL_CFG.openocd || t.exe)
      : o.tool === "jlink" ? (FL_CFG.jlink || t.exe)
      : o.tool === "pyocd" ? (FL_CFG.pyocd || t.exe)
      : o.tool === "esprom" ? (FL_CFG.esptool || t.exe)
      : o.tool === "wchlink" ? (FL_CFG.wchlink || t.exe)
      : o.tool === "aurix" ? (FL_CFG.aurix || t.exe)
      : (FL_CFG.stm32cli || t.exe);
    if (o.tool === "openocd" && FL_CFG.openocd_scripts) args = ["-s", FL_CFG.openocd_scripts, ...args];
    if (o.extra) args = [...args, ...o.extra.split(/\s+/).filter(Boolean)];
    flashLog(`> ${exe} ${args.join(" ")}\n`);
    await invoke("flash_run", { exe, args });
  } catch (e) {
    flashLog(`启动失败: ${e}\n`);
    toast(String(e));
  }
}

function bindFlash() {
  $("flash-copy").onclick = async () => {
    try { await navigator.clipboard.writeText($("fl-path").value); toast(en("已复制路径"), false); }
    catch (e) { toast(String(e), true); }
  };
  const on = () => flashSync();
  ["fl-tool", "fl-adapter", "fl-swd-iface", "fl-speed", "fl-target", "fl-probe", "fl-path", "fl-addr", "fl-extra", "fl-rom-port", "fl-rom-baud", "fl-netudp-host", "fl-netudp-port", "fl-netudp-iface"].forEach((id) => {
    const el = $(id);
    if (el) { el.onchange = on; el.oninput = on; }
  });
  if ($("fl-tool")) $("fl-tool").onchange = () => {
    const tool = $("fl-tool").value;
    const addr = $("fl-addr").value.trim();
    if (tool === "esprom" && (!addr || addr === "0x08000000")) $("fl-addr").value = "0x0";
    else if (tool !== "esprom" && addr === "0x0") $("fl-addr").value = "0x08000000";
    const baud = Number($("fl-rom-baud").value) || 0;
    if (tool === "esprom" && (!baud || baud === 115200)) $("fl-rom-baud").value = "460800";
    else if (tool === "stm32uart" && (!baud || baud === 460800)) $("fl-rom-baud").value = "115200";
    if (isFlashRomTool(tool)) $("fl-dev-pick").textContent = en("ROM Bootloader");
    flashSync();
  };
  if ($("fl-rom-refresh")) $("fl-rom-refresh").onclick = refreshPorts;
  $("fl-fw").onclick = async () => {
    try {
      const p = await dlgOpen({ title: "选择固件（.hex / .elf / .bin / .fw）", multiple: false, directory: false,
        filters: [{ name: "固件", extensions: ["hex", "elf", "bin", "fw"] }, { name: "所有文件", extensions: ["*"] }] });
      if (!p) return;
      const path0 = typeof p === "string" ? p : p.path;
      $("fl-path").value = path0;
      if (/\.bin$/i.test(path0) && !$("fl-addr").value) {
        $("fl-addr").value = $("fl-tool").value === "esprom" ? "0x0" : "0x08000000";
      }
      // 选完给个反馈：大小 + 需不需要地址
      invoke("file_size", { path: path0 }).then((n) => {
        const kb = (n / 1024).toFixed(1);
        const isBin = /\.bin$/i.test(path0);
        toast(`已选 ${path0.replace(/^.*[\\/]/, "")}（${kb} KB）${isBin ? " · bin 需要地址 " + $("fl-addr").value : " · 自带地址"}`, false);
      }).catch(() => {
        toast("已选 " + path0, false);
      });
      flashSync();
    } catch (e) { toast("选文件失败: " + e); }
  };
  $("fl-do").onclick = () => flashAction("flash");
  $("fl-erase").onclick = async () => {
    if (!(await agConfirm(en("确定擦除芯片闪存？此操作不可撤销。"), en("擦除芯片"), true, en("擦除")))) return;
    flashAction("erase");
  };
  $("fl-verify").onclick = () => flashAction("verify");
  $("fl-reset").onclick = () => flashAction("reset");
  $("fl-path").oninput = () => {
    const p = $("fl-path").value.trim();
    if (/\.bin$/i.test(p) && !$("fl-addr").value) {
      $("fl-addr").value = $("fl-tool").value === "esprom" ? "0x0" : "0x08000000";
    }
    flashSync();
  };
  $("fl-dev-filter").oninput = flRenderDevs;
  $("fl-src").onchange = flRenderDevs;
  $("fl-dev-reload").onclick = async () => {
    flBootShow("刷新器件库…");
    try { await flLoadDevs(false); }
    finally { flBootHide(); }
  };
  $("fl-log-clear").onclick = () => { $("fl-log").innerHTML = ""; flLogNo = 0; };
  $("fl-dev-goto").onclick = () => { $("fl-dev-filter").focus(); $("fl-dev-filter").select(); };
  // 烧录工具路径：浏览 / 自动检测 / 清空
  const browseTool = (btnId, inputId, dir) => {
    $(btnId).onclick = async () => {
      try {
        const p = await dlgOpen({ title: dir ? "选择目录" : "选择可执行文件", multiple: false, directory: !!dir,
          filters: dir ? undefined : [{ name: "可执行文件", extensions: ["exe"] }, { name: "所有文件", extensions: ["*"] }] });
        if (!p) return;
        const path0 = typeof p === "string" ? p : p.path;
        $(inputId).value = path0;
        flCfgSave();
        await flDetectTools(false);
      } catch (e) { toast(String(e)); }
    };
  };
  browseTool("fl-browse-openocd", "fl-tool-openocd", false);
  browseTool("fl-browse-scripts", "fl-tool-scripts", true);
  browseTool("fl-browse-jlink", "fl-tool-jlink", false);
  browseTool("fl-browse-stm32", "fl-tool-stm32", false);
  browseTool("fl-browse-pyocd", "fl-tool-pyocd", false);
  browseTool("fl-browse-esptool", "fl-tool-esptool", false);
  browseTool("fl-browse-wch", "fl-tool-wch", false);
  browseTool("fl-browse-aurix", "fl-tool-aurix", false);
  for (const id of ["fl-tool-openocd", "fl-tool-scripts", "fl-tool-jlink", "fl-tool-stm32", "fl-tool-pyocd", "fl-tool-esptool", "fl-tool-wch", "fl-tool-aurix"]) $(id).oninput = () => flCfgSave();
  if ($("fl-extra")) $("fl-extra").oninput = () => { flCfgSave(); flashSync(); };
  $("fl-tool-detect").onclick = () => flDetectTools(false);
  $("fl-tool-clear").onclick = () => flDetectTools(true);
  flashSync();
  flCfgLoad();
  // 工具检测 + 器件库（要跑 `openocd --version`、甚至让 JLink.exe 导出器件库，很慢）
  // 改成**第一次打开「烧录」页**时才做，别拖慢启动 —— 见 flashBootstrap()
}

let flashBootstrapped = false;
/** 首次进「烧录」页时才做的重活：找烧录工具 → 拉器件库（J-Link 那步会真的起 JLink.exe） */
function flashBootstrap() {
  if (flashBootstrapped) return;
  flashBootstrapped = true;
  (async () => {
    flBootShow("准备烧录工具…");
    await flYield();
    flBootSet(18, en("检测烧录器…"));
    await flDetectTools(false);
    await flYield();
    flBootSet(48, "扫描 openocd 器件库…");
    await flYield();
    await flLoadDevs(true);
    flLoadPyocdTargets();            // 后台补 pyOCD 芯片名，不拖慢进度条
    flBootSet(92, "整理器件列表…");
    await flYield();
  flBootSet(100, en("器件库就绪"));
    await new Promise((r) => setTimeout(r, 250));
    flBootHide();
  })().catch((e) => {
    flBootSet(100, "加载失败: " + e);
    flashLog(`器件库加载失败: ${e}\n`);
    toast(String(e), true);
    setTimeout(flBootHide, 1200);
  });
}

let flPyocdLoaded = false;
/** pyOCD 的芯片名和 OpenOCD 的 cfg 名不是一套，挂成 datalist 供目标芯片输入联想。 */
async function flLoadPyocdTargets() {
  if (flPyocdLoaded) return;
  flPyocdLoaded = true;
  try {
    const list = await invoke("pyocd_targets", { exe: FL_CFG.pyocd || null });
    const dl = $("fl-pyocd-targets");
    if (!dl || !Array.isArray(list) || !list.length) return;
    const frag = document.createDocumentFragment();
    for (const t of list) {
      const o = document.createElement("option");
      o.value = t.name;
      o.label = t.vendor || "pyOCD";
      frag.appendChild(o);
    }
    dl.appendChild(frag);
  } catch (_) { flPyocdLoaded = false; }
}

// ---------------- 示波器：SCPI（Rigol DS1000Z 那套） ----------------
let scPlot = null;
let scDrawPromise = null;
let scWaves = {};           // ch -> { x: [], y: [] }
let scInfo = null;          // scope_info 的结果
let scShotData = null;      // 最近一次截屏 { path, dataUrl, bytes }
let scMeasTimer = null;
let scWaveTimer = null;
let scView = "wave";

const SC_COLORS = { 1: "#ffc857", 2: "#4f8cff", 3: "#3ddc97", 4: "#ff6b6b" };
const SC_SCALES = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10];
const SC_TB = [1e-9, 2e-9, 5e-9, 1e-8, 2e-8, 5e-8, 1e-7, 2e-7, 5e-7, 1e-6, 2e-6, 5e-6, 1e-5, 2e-5, 5e-5,
               1e-4, 2e-4, 5e-4, 1e-3, 2e-3, 5e-3, 1e-2, 2e-2, 5e-2, 0.1, 0.2, 0.5, 1];
// 测量项（短名 → 中文名）；单位/小数位统一在 scMeasValue 里定
const SC_MEAS_ITEMS = [["FREQ", "频率"], ["PER", "周期"], ["VPP", "峰峰值"], ["VMAX", "最大值"],
                       ["VMIN", "最小值"], ["VAVG", "平均值"], ["VRMS", "有效值"], ["VTOP", "顶电平"],
                       ["VBASE", "底电平"], ["RTIM", "上升时间"], ["FTIM", "下降时间"],
                       ["PDUT", "正占空"], ["NDUT", "负占空"]];

/** 秒 → 顺眼的单位（时基、周期、跨度都用它） */
function scFmtTime(v) {
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1) return v.toFixed(4) + " s";
  if (a >= 1e-3) return (v * 1e3).toFixed(4) + " ms";
  if (a >= 1e-6) return (v * 1e6).toFixed(4) + " µs";
  return (v * 1e9).toFixed(1) + " ns";
}

/** 伏 → 顺眼的单位（档位显示用） */
function scFmtV(v) {
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1) return (v === Math.round(v) ? v.toFixed(0) : v.toFixed(2)) + " V";
  return (v * 1e3).toFixed(0) + " mV";
}

/** 测量项的显示值；null = 这一路没信号 / 测不到 */
function scMeasValue(item, v) {
  if (v == null) return "—";
  switch (item) {
    case "FREQ": return v >= 1000 ? (v / 1e3).toFixed(4) + " kHz" : v.toFixed(4) + " Hz";
    case "PER": case "RTIM": case "FTIM": return scFmtTime(v);
    case "PDUT": case "NDUT": return v.toFixed(2) + " %";
    default: return v.toFixed(4) + " V";
  }
}

/** 这页现在露着吗（自动刷新只在露着的时候干活） */
function scPaneVisible() {
  const p = document.querySelector('[data-work="scope"]');
  return !!p && !p.hidden;
}

function scRow(k, v, cls) {
  const r = document.createElement("div");
  r.className = "row";
  const a = document.createElement("span");
  a.className = "k"; a.textContent = k;
  const b = document.createElement("span");
  b.className = "v" + (cls ? " " + cls : "");
  b.textContent = v;
  r.append(a, b);
  return r;
}

function scStatus(t, cls) {
  const el = $("sc-state");
  if (el) {
    el.textContent = t;
    el.className = "dot" + (cls ? " " + cls : "");
  }
  const stage = $("sc-stage-status");
  if (stage) {
    stage.textContent = t;
    stage.className = "scopelive" + (cls ? " " + cls : "");
  }
}

/** SCPI 控制台的记录（只留最后 80 条，免得越堆越多） */
let scLogLines = [];
function scLog(line) {
  scLogLines.push(line);
  if (scLogLines.length > 80) scLogLines = scLogLines.slice(-80);
  const box = $("sc-log");
  if (!box) return;
  box.textContent = scLogLines.join("\n");
  box.scrollTop = box.scrollHeight;
}

/** 通道下拉（测量通道 / 触发源）按机型能拿到几个通道就填几个 */
function scChannelNumbers() {
  const chs = (scInfo && scInfo.channels) || [];
  return chs.length ? chs.map((c) => c.n) : [1, 2];
}

function scFillSelects() {
  const chans = scChannelNumbers();
  const meas = $("sc-meas-ch");
  if (meas && scInfo) {
    const old = Number(meas.value) || 0;
    meas.innerHTML = "";
    for (const n of chans) {
      const o = document.createElement("option");
      o.value = String(n);
      o.textContent = "CH" + n;
      meas.appendChild(o);
    }
    const opened = (scInfo.channels || []).filter((c) => c.display).map((c) => c.n);
    const want = chans.includes(old) ? old : (opened[0] || chans[0]);
    meas.value = String(want);
  }
  const src = $("sc-trig-src");
  if (src && scInfo) {
    src.innerHTML = "";
    for (const n of chans) {
      const o = document.createElement("option");
      o.value = "CHAN" + n;
      o.textContent = "CH" + n;
      src.appendChild(o);
    }
    const cur = (scInfo.trigger && scInfo.trigger.source) || "";
    if (cur) src.value = cur;
  }
  const tb = $("sc-tb");
  if (tb && !tb.options.length) {
    for (const v of SC_TB) {
      const o = document.createElement("option");
      o.value = String(v);
      o.textContent = scFmtTime(v) + "/div";
      tb.appendChild(o);
    }
  }
  if (tb && scInfo && scInfo.timebase) {
    // 档位是 1-2-5 序列，浮点相等靠不住：挑对数上最近的那个
    let best = null, bestD = Infinity;
    for (const o of tb.options) {
      const d = Math.abs(Math.log(Number(o.value) / scInfo.timebase));
      if (d < bestD) { bestD = d; best = o; }
    }
    if (best) tb.value = best.value;
  }
  const lev = $("sc-trig-lev");
  if (lev && scInfo && scInfo.trigger && scInfo.trigger.level != null && document.activeElement !== lev) {
    lev.value = String(Number(scInfo.trigger.level.toFixed(3)));
  }
}

function scRenderInfo() {
  const box = $("sc-info");
  if (!box) return;
  box.innerHTML = "";
  if (!scInfo) {
    box.appendChild(scRow(en("状态"), en("还没连上（点上面的「连接」）"), "warn"));
    if ($("sc-model")) $("sc-model").textContent = "";
    return;
  }
  if ($("sc-model")) $("sc-model").textContent = scInfo.model || "";
  box.appendChild(scRow(en("型号"), scInfo.idn || "?"));
  box.appendChild(scRow(en("时基"), scFmtTime(scInfo.timebase) + " /div"));
  box.appendChild(scRow(en("采样率"), scInfo.sample_rate ? scInfo.sample_rate.toExponential(3) + " Sa/s" : "—"));
  if (scInfo.memory_depth && String(scInfo.memory_depth).trim()) {
    box.appendChild(scRow(en("存储深度"), String(scInfo.memory_depth).trim()));
  }
  const t = scInfo.trigger || {};
  box.appendChild(scRow(en("触发"),
    `${t.source || "?"} · ${t.level != null ? t.level.toFixed(3) + " V" : "—"} · ${t.sweep || "?"} · ${t.status || "?"}`));
}

/** 通道卡片：显示开关 / 档位 / 偏移 / 应用 */
function scRenderChannels() {
  const box = $("sc-channels");
  if (!box) return;
  box.innerHTML = "";
  if (!scInfo) {
    box.innerHTML = '<p class="hint">' + en("连上之后这里会列出通道。") + "</p>";
    return;
  }
  for (const c of scInfo.channels) {
    const card = document.createElement("div");
    card.className = "scchan" + (c.display ? "" : " off");
    const head = document.createElement("div");
    head.className = "scchan-head";
    const nm = document.createElement("b");
    nm.textContent = "CH" + c.n;
    nm.style.color = SC_COLORS[c.n] || "";
    const state = document.createElement("span");
    state.className = "lb";
    state.textContent = c.display ? en("开") : en("关");
    const sp = document.createElement("span");
    sp.className = "grow";
    const cbx = document.createElement("input");
    cbx.type = "checkbox";
    cbx.checked = !!c.display;
    const lbl = document.createElement("label");
    lbl.className = "chk";
    lbl.append(cbx, document.createTextNode(en("显示")));
    head.append(nm, state, sp, lbl);
    card.appendChild(head);

    const row = document.createElement("div");
    row.className = "trow";
    const sel = document.createElement("select");
    sel.className = "tight grow";
    for (const v of SC_SCALES) {
      const o = document.createElement("option");
      o.value = String(v);
      o.textContent = scFmtV(v) + "/div";
      sel.appendChild(o);
    }
    if (c.scale) {
      sel.value = String(SC_SCALES.reduce((a, b) => (Math.abs(b - c.scale) < Math.abs(a - c.scale) ? b : a)));
    }
    const off = document.createElement("input");
    off.type = "number";
    off.className = "num";
    off.step = "0.1";
    off.style.width = "76px";
    off.value = c.offset != null ? c.offset : 0;
    off.title = en("垂直偏移（V）");
    const ap = document.createElement("button");
    ap.className = "btn small";
    ap.textContent = en("应用");
    row.append(sel, off, ap);
    card.appendChild(row);
    if (c.coupling || c.probe) {
      const extra = document.createElement("div");
      extra.className = "lb";
      extra.textContent = `${c.coupling || ""}${c.probe ? " · " + en("探头") + " " + c.probe.toFixed(0) + "x" : ""}`;
      card.appendChild(extra);
    }
    const apply = async () => {
      try {
        await invoke("scope_control", {
          args: { channel: c.n, display: cbx.checked, scale: Number(sel.value), offset: Number(off.value) },
        });
        await scRefreshInfo(true);
      } catch (e) { toast(String(e)); }
    };
    ap.onclick = apply;
    cbx.onchange = apply;
    box.appendChild(card);
  }
}

async function scRefreshInfo(silent) {
  if (!silent) scStatus(en("读取状态…"));
  try {
    scInfo = await invoke("scope_info");
    scStatus(scInfo.model || en("已连接"), "ok");
    scRenderInfo();
    scRenderChannels();
    scFillSelects();
  } catch (e) {
    scStatus(en("读不到状态"), "err");
    scLog(String(e));
    if (!silent) toast(String(e));
  }
}

/** 自动测量：一次读全 13 项（测不到的项显示 —） */
/** 示波器的 socket 同时只认一个客户端：被别人抢走、或者它自己把空闲连接断了，
 *  就会突然"还没连接"。这里自动连回去一次（用页面上填的 IP/端口）。 */
let scReconnecting = false;
async function scAutoReconnect() {
  if (scReconnecting) return false;
  scReconnecting = true;
  try {
    // 默认值只做占位，别写死某个具体机器（仓库是公开的）
    const host = ($("sc-host").value || "").trim() || "192.168.1.100";
    const port = Number($("sc-port").value) || 5555;
    const idn = await invoke("scope_open", { host, port });
    scLog(`自动重连 ${host}:${port} → ${idn}`);
    scStatus(idn || en("已连接"), "ok");
    return true;
  } catch (e) {
    scLog("自动重连失败：" + String(e));
    return false;
  } finally {
    scReconnecting = false;
  }
}

/** 掉线了就先连回来，再把这个动作重做一次 */
async function scRetryOnDrop(e, again) {
  if (!/还没连接|没连接/.test(String(e))) return false;
  if (!(await scAutoReconnect())) return false;
  try { await again(); return true; } catch (e2) { toast(String(e2)); return false; }
}

async function scMeasureNow() {
  const box = $("sc-meas-out");
  if (!box) return;
  if (window.__scMeasBusy) return;      // 连续模式 2 秒一次，别叠起来
  window.__scMeasBusy = true;
  const ch = Number($("sc-meas-ch").value) || 1;
  try {
    await scMeasureNow2(ch, box);
  } catch (e) {
    if (!(await scRetryOnDrop(e, () => scMeasureNow2(ch, box)))) {
      box.innerHTML = "";
      box.appendChild(scRow(en("出错"), String(e), "bad"));
    }
  } finally {
    window.__scMeasBusy = false;
  }
}

/** 测量渲染本体（单独拆出来，方便掉线重连后重做一次） */
async function scMeasureNow2(ch, box) {
  const items = SC_MEAS_ITEMS.map(([k]) => k);
  const r = await invoke("scope_measure", { channel: ch, items });
  const m = (r && r.items) || {};
  box.innerHTML = "";
  for (const [k, name] of SC_MEAS_ITEMS) {
    const key = k === "RTIM" ? "RIS" : k === "FTIM" ? "FALL" : k;
    const v = m[key];
    box.appendChild(scRow(en(name), scMeasValue(k, v == null ? null : Number(v)), v == null ? "" : "ok"));
  }
}

/** 读波形：开着的通道各读一份（点数 >1200 自动走深存储） */
async function scReadWave() {
  const st = $("sc-wave-state");
  if (window.__scWaveBusy) return;      // 自动刷新别和手点叠在一起
  window.__scWaveBusy = true;
  const points = Number($("sc-wave-points").value) || 1200;
  const mode = points > 1200 ? "RAW" : "NORM";
  const chans = scInfo && scInfo.channels ? scInfo.channels.filter((c) => c.display).map((c) => c.n) : [1];
  if (!chans.length) { window.__scWaveBusy = false; toast(en("示波器上现在没有打开的通道")); return; }
  if (st) st.textContent = en("读取中…");
  try {
    await scReadWave2(chans, points, mode, st);
  } catch (e) {
    if (!(await scRetryOnDrop(e, () => scReadWave2(chans, points, mode, st)))) {
      if (st) st.textContent = "";
      toast(String(e));
    }
    if (points > 1200) $("sc-wave-points").value = "1200";   // 深存储读不动就退回屏幕数据
  } finally {
    window.__scWaveBusy = false;
  }
}

/** 读波形的本体（掉线重连后要能重做一次，所以单独拆出来） */
async function scReadWave2(chans, points, mode, st) {
  const t0 = Date.now();
  const next = {};
  for (const n of chans) {
    const d = await invoke("scope_waveform", { channel: n, points, mode });
    next[n] = { x: d.x || [], y: d.y || [], acquired: d.acquired, stride: d.stride };
  }
  scWaves = next;
  scSetView("wave");
  scDraw();
  const first = next[chans[0]] || { y: [] };
  const acq = first.acquired || first.y.length;
  if (st) st.textContent = `${acq} ${en("点")} · ${Date.now() - t0} ms`;
  if (mode === "RAW" && acq < points) {
    // 存储深度是 AUTO 的时候，深存储也只给屏幕那 1200 点 —— 说清楚，别让人以为读坏了
    toast(`${en("示波器只给了")} ${acq} ${en("点（存储深度 AUTO）；想真深存储：先在示波器上按 STOP，把存储深度调大")}`);
  }
}

function scResizePlot() {
  const box = $("sc-plot");
  if (!scPlot || !box) return;
  scPlot.setSize({ width: box.clientWidth || 600, height: box.clientHeight || 300 });
}

/** 画波形：一个通道一条线（颜色跟通道卡片一致），鼠标悬停看读数 */
async function scDraw() {
  if (scDrawPromise) return scDrawPromise;
  scDrawPromise = (async () => {
  try {
  const box = $("sc-plot");
  if (!box) return;
  const nums = Object.keys(scWaves).map(Number).sort((a, b) => a - b);
  const empty = $("sc-empty");
  if (empty) empty.hidden = nums.length > 0;
  if (!nums.length) return;
  let Plot;
  try {
    Plot = await ensureUPlot();
  } catch (error) {
    lazyPageError("scope", error);
    return;
  }
  const w = box.clientWidth || 600, h = box.clientHeight || 300;
  const base = scWaves[nums[0]];
  const data = [base.x];
  const series = [{ label: "t", value: (u, v) => (v == null ? "—" : scFmtTime(v)) }];
  for (const n of nums) {
    const d = scWaves[n];
    const y = new Array(base.x.length);
    for (let i = 0; i < base.x.length; i++) y[i] = d.y[i] == null ? null : d.y[i];
    data.push(y);
    series.push({
      label: "CH" + n,
      stroke: SC_COLORS[n] || "#4f8cff",
      width: 1.6,
      value: (u, v) => (v == null ? "—" : v.toFixed(4) + " V"),
    });
  }
  if (scPlot) scPlot.destroy();
  scPlot = new Plot({
    width: w, height: h, series,
    axes: [
      { stroke: "#8b98a8", grid: { stroke: "rgba(139,152,168,.15)" }, values: (u, sp) => sp.map(scFmtTime) },
      { stroke: "#8b98a8", grid: { stroke: "rgba(139,152,168,.15)" }, size: 56,
        values: (u, sp) => sp.map((v) => v.toFixed(3)) },
    ],
    legend: { show: true, live: true },
    cursor: { points: { size: 6 } },
  }, data, box);
  } catch (error) {
    lazyPageError("scope", error);
  }
  })().finally(() => { scDrawPromise = null; });
  return scDrawPromise;
}

/** 波形 / 截屏 两个视图来回切 */
function scSetView(name) {
  scView = name;
  if ($("sc-plot-wrap")) $("sc-plot-wrap").hidden = name !== "wave";
  if ($("sc-plot")) $("sc-plot").hidden = name !== "wave";
  if ($("sc-shot")) $("sc-shot").hidden = name !== "shot";
  if ($("sc-shot-bar")) $("sc-shot-bar").hidden = name !== "shot" || !scShotData;
  if ($("sc-empty")) $("sc-empty").hidden = name !== "wave" || Object.keys(scWaves).length > 0;
  if ($("sc-view-wave")) $("sc-view-wave").classList.toggle("primary", name === "wave");
  if ($("sc-view-shot")) $("sc-view-shot").classList.toggle("primary", name === "shot");
  if (name === "wave") scResizePlot();
}

/** 截屏：后端读 TMC 里的二进制 PNG、存文件，这里直接显示（CSP 允许 data:） */
async function scShotGo() {
  try {
    const r = await invoke("scope_screenshot", {});
    scShotData = r;
    const img = $("sc-shot");
    img.src = r.dataUrl;
    img.hidden = false;
    // 只显示文件名（完整路径放 title）：界面上没必要铺一串本地路径
    const short = String(r.path || "").split(/[\\/]/).pop() || "(截图)";
    $("sc-shot-info").textContent = `${short} · ${(r.bytes / 1024).toFixed(1)} KB`;
    $("sc-shot-info").title = r.path || "";
    scSetView("shot");
    scLog(`截屏 → ${r.path}`);
  } catch (e) { toast(String(e)); }
}

async function scShotSave() {
  if (!scShotData) return;
  try {
    const p = await dlgSave({
      title: en("保存示波器截屏"), defaultPath: "scope.png",
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (!p) return;
    const saved = await invoke("scope_save_png", {
      path: typeof p === "string" ? p : p.path, dataUrl: scShotData.dataUrl,
    });
    toast(en("已保存：") + saved);
  } catch (e) { toast(String(e)); }
}

async function scAsk(cmd) {
  const r = await invoke("scope_cmd", { cmd });
  scLog(`${cmd} -> ${r || "(无回复)"}`);
  return r;
}

function bindScope() {
  $("sc-open").onclick = async () => {
    const host = $("sc-host").value.trim();
    const port = Number($("sc-port").value) || 5555;
    scStatus(en("连接中…"));
    try {
      const idn = await invoke("scope_open", { host, port });
      scStatus(idn || en("已连接"), "ok");
      scLog(`已连接 ${host}:${port} → ${idn}`);
      void notify({ level: "success", title: en("示波器"), message: idn || `${host}:${port}`, duration: 3200, dedupeKey: "scope-link" });
      devHistRemember("sc-host", host);
      devHistRemember("sc-port", String(port));
      await new Promise((r) => setTimeout(r, 150));   // 让示波器把命令队列消化一下
      await scRefreshInfo(true);
      if (!scInfo) { await new Promise((r) => setTimeout(r, 500)); await scRefreshInfo(true); }
      if (!scInfo) toast(en("连上了，但状态没读到（示波器在忙？再点一次「连接」）"));
      await scMeasureNow();
    } catch (e) {
      scStatus(en("连接失败"), "err");
      toast(String(e), true);
      scLog(String(e));
    }
  };
  $("sc-close").onclick = async () => {
    if (scMeasTimer) { clearInterval(scMeasTimer); scMeasTimer = null; }
    if (scWaveTimer) { clearInterval(scWaveTimer); scWaveTimer = null; }
    if ($("sc-meas-auto")) $("sc-meas-auto").checked = false;
    if ($("sc-wave-auto")) $("sc-wave-auto").checked = false;
    await invoke("scope_close").catch(() => {});
    scStatus(en("未连接"));
    scInfo = null;
    scWaves = {};
    if (scPlot) { scPlot.destroy(); scPlot = null; }
    scRenderInfo();
    scRenderChannels();
  };
  $("sc-idn").onclick = () => scAsk("*IDN?").catch((e) => toast(String(e)));
  $("sc-send").onclick = () => {
    const c = $("sc-cmd").value.trim();
    if (c) scAsk(c).catch((e) => { toast(String(e)); scLog(String(e)); });
  };
  $("sc-meas").onclick = () => scMeasureNow();
  $("sc-meas-auto").onchange = (e) => {
    if (scMeasTimer) { clearInterval(scMeasTimer); scMeasTimer = null; }
    if (e.target.checked) scMeasTimer = setInterval(() => { if (scPaneVisible()) scMeasureNow(); }, 2000);
  };
  $("sc-meas-ch").onchange = () => { if ($("sc-meas-auto").checked) scMeasureNow(); };
  $("sc-wave").onclick = () => scReadWave();
  $("sc-wave-auto").onchange = (e) => {
    if (scWaveTimer) { clearInterval(scWaveTimer); scWaveTimer = null; }
    if (e.target.checked) scWaveTimer = setInterval(() => { if (scPaneVisible()) scReadWave(); }, 2000);
  };
  $("sc-wave-points").onchange = () => { if (scWaveTimer) scReadWave(); };
  $("sc-view-wave").onclick = () => scSetView("wave");
  $("sc-view-shot").onclick = () => scSetView("shot");
  $("sc-shot-btn").onclick = () => scShotGo();
  $("sc-shot-save").onclick = () => scShotSave();
  $("sc-tb-apply").onclick = async () => {
    try {
      await invoke("scope_control", { args: { timebase: Number($("sc-tb").value) } });
      toast(en("时基已改"));
      await scRefreshInfo(true);
    } catch (e) { toast(String(e)); }
  };
  $("sc-trig-apply").onclick = async () => {
    try {
      await invoke("scope_control", {
        args: { trigger_source: $("sc-trig-src").value, trigger_level: Number($("sc-trig-lev").value) },
      });
      toast(en("触发已改"));
      await scRefreshInfo(true);
    } catch (e) { toast(String(e)); }
  };
  $("sc-run").onclick = () => invoke("scope_control", { args: { run: true } })
    .then(() => { toast("RUN"); return scRefreshInfo(true); }).catch((e) => toast(String(e)));
  $("sc-stop").onclick = () => invoke("scope_control", { args: { run: false } })
    .then(() => { toast("STOP"); return scRefreshInfo(true); }).catch((e) => toast(String(e)));
  $("sc-aut").onclick = async () => {
    try {
      toast(en("自动设置中…（示波器要几秒）"));
      await invoke("scope_control", { args: { autoset: true } });
      await scRefreshInfo(true);
      await scReadWave();
      await scMeasureNow();
    } catch (e) { toast(String(e)); }
  };
  scRenderInfo();
  scRenderChannels();
}

// ---------------- 屏幕捕获：DXGI 抓屏 → JPEG → 显示 ----------------
// 后端给的是**原始分辨率**的 JPEG；1:1 模式就让 img 用原始尺寸放在 overflow:hidden 的
// 容器里（窗口没那么大时自然只露左上角），"适应窗口"模式给容器加 .fit 让 img 缩放进窗口。
let capImg = null;
let capLatest = null;
let capApplying = false;
let capFrames = 0;
let capFpsT0 = 0;
let capFps = 0;
let capRunning = false;
let capSession = 0;        // 当前这一路捕获的会话号（后端每开一路给一个）
let capRefresh = null;     // 枚举显示器的函数（第一次进「屏幕共享」页才跑）
let capBackend = "desktop";     // desktop（DXGI）| rs（VNC / RTSP / RTMP / H.264）
let capWH = { w: 0, h: 0 };     // 最近一帧的原始尺寸（VNC 回传坐标要用它换算）
let capFs = false;              // 是不是全屏中
let capWanted = false;          // 这一次"开始"我们还在等后端把会话号给我们

/** 事件是不是属于"当前这一次"的？
 *  后端的线程一起就会发事件（错误/首帧），那时候 rs_open 的返回值还没回到 JS，
 *  我们手里的会话号还是 0 —— 所以"还没拿到号"的那一小段时间要**先收下**，
 *  否则第一个错误（比如 VNC 密码不对）会被当成旧会话丢掉，界面一直卡在"连接中…"。 */
function capEventMine(p) {
  if (!capWanted) return false;
  const sid = Number(p && p.session) || 0;
  if (!sid) return true;
  return !capSession || sid === capSession;
}

/** 当前的"来源"：desktop / vnc / rtsp / rtmp / h264 */
function capSrcName() { return $("cap-src").value; }
const CAP_SRC_LABEL = { desktop: "本机桌面", vnc: "VNC", rtsp: "RTSP", rtmp: "RTMP", h264: "H.264" };
const CAP_SRC_BACKEND = { desktop: "desktop", vnc: "rs", rtsp: "rs", rtmp: "rs", h264: "rs" };

/** 切来源：显示/隐藏各组字段，工具栏标签也跟着变 */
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

/** rs_open 的参数（VNC / RTSP / RTMP / H.264 共用） */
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
    return { ...base, host: $("cap-vnc-host").value.trim(), port: Number($("cap-vnc-port").value) || 5900,
      password: $("cap-vnc-pass").value, viewOnly: !($("cap-ctl") && $("cap-ctl").checked) };
  }
  const url = src === "rtsp" ? $("cap-rtsp-url").value.trim()
    : src === "rtmp" ? $("cap-rtmp-url").value.trim()
    : $("cap-h264-url").value.trim();
  return { ...base, url, sizeW: sw || 1280, sizeH: sh || 720,
    transport: src === "rtsp" ? $("cap-rtsp-tr").value : "auto" };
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
  if (now - capFpsT0 >= 500) {              // 半秒一算，别等一秒（首帧不至于显示 0.0）
    capFps = capFrames * 1000 / (now - capFpsT0);
    capFrames = 0;
    capFpsT0 = now;
  }
  const fpsTxt = capFps >= 0.1 ? `${capFps.toFixed(1)} fps` : "统计中…";
  if (capRunning) capState(`${f.w}x${f.h} · ${fpsTxt} · ${Math.round(f.bytes / 1024)} KB/帧`, "ok");
  // 下一帧用 rAF 应用：一来跟渲染节奏对齐，二来**自动丢旧帧**（抓得比画得快时不积压）
  requestAnimationFrame(() => { capApplying = false; if (capLatest) { capApplying = true; capApplyLatest(); } });
}

/** 确保 #cap-view 里已经挂上 <img>，让 capture://frame 推送的帧不会被静默丢弃 */
function capEnsureImg() {
  const view = $("cap-view");
  if (!view) return null;
  if (capImg && capImg.isConnected) return capImg;
  view.innerHTML = "";
  capImg = document.createElement("img");
  view.appendChild(capImg);
  return capImg;
}

/** 统一入口：桌面捕获（capture://frame）和远端画面（rs://frame）都走这里 */
function capPushFrame(f) {
  capLatest = f;
  if (!capApplying && capImg) { capApplying = true; capApplyLatest(); }
}

/** 把当前这一帧另存为 PNG（走 canvas 转 PNG，复用后端那个"写 PNG"命令） */
async function capSaveShot() {
  const img = $("cap-view") && $("cap-view").querySelector("img");
  if (!img || !img.src.startsWith("data:")) { toast(en("还没有画面可存")); return; }
  const picked = await dlgSave({ title: en("把当前画面另存为"), defaultPath: "kdock-screen.png",
    filters: [{ name: "PNG", extensions: ["png"] }] });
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

/** 全屏：窗口级全屏 + 隐藏我们的标题栏/导航（Esc / F11 退出） */
async function capSetFullscreen(on) {
  capFs = !!on;
  try { await invoke("win_ctl", { action: on ? "fullscreen" : "unfullscreen" }); } catch (_) {}
  document.documentElement.dataset.fs = on ? "1" : "0";
  const hint = $("cap-fs-hint");
  if (hint) hint.hidden = !on;
  if ($("cap-fs")) $("cap-fs").textContent = on ? en("⛶ 退出全屏") : en("⛶ 全屏");
  setTimeout(() => { if (capRunning && capBackend === "desktop") capRefresh && 0; }, 50);
}

/** 画面上的鼠标 → VNC PointerEvent：把浏览器坐标换算成远端帧坐标 */
function capRemoteXY(ev) {
  const img = $("cap-view") && $("cap-view").querySelector("img");
  if (!img || !capWH.w || !capWH.h) return null;
  const box = img.getBoundingClientRect();
  const iw = capWH.w, ih = capWH.h;
  // object-fit: contain —— 先算出真实显示的内容区（可能有黑边）
  const k = Math.min(box.width / iw, box.height / ih);
  const cw = iw * k, ch = ih * k;
  const ox = box.left + (box.width - cw) / 2, oy = box.top + (box.height - ch) / 2;
  let x = Math.round((ev.clientX - ox) / k);
  let y = Math.round((ev.clientY - oy) / k);
  x = Math.max(0, Math.min(iw - 1, x));
  y = Math.max(0, Math.min(ih - 1, y));
  return { x, y };
}

/** 浏览器按键 → X11 keysym（VNC 键事件用） */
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
    return cp <= 0xff ? cp : 0x01000000 | cp;   // X11 keysym: Latin-1 直接映射，其余 Unicode 加 0x01000000
  }
  return 0;
}

function capCtlOn() { return $("cap-ctl") && $("cap-ctl").checked; }
let capBtnMask = 0;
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

async function bindCapture() {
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
      if (!list.length) sel.innerHTML = '<option value="0">' + en("（没找到显示器）") + '</option>';
    } catch (e) {
      $("cap-mon").innerHTML = `<option value="0">${escapeHtml(String(e))}</option>`;
    }
  };
  $("cap-start").onclick = async () => {
    try {
      await capStopShared(true);                  // 先把上一路停干净（它的收尾事件不该串到这一次）
      await new Promise((r) => setTimeout(r, 150));
      view.classList.toggle("fit", $("cap-mode").value === "fit");
      view.innerHTML = "";
      capImg = document.createElement("img");
      view.appendChild(capImg);
      capRunning = true;
      capWanted = true;                           // 后端线程一启动就会推事件，先"开门收着"
      capSyncButtons();
      capFrames = 0; capFpsT0 = Date.now();
      // 会话号：后端每开一路捕获就给一个，帧/出错/停止事件都带着它。
      // 上一路线程退出时也会发 stopped，必须按会话过滤 —— 否则"先开 1 号屏、再开 2 号屏"
      // 时，1 号屏线程退出的那个 stopped 会把刚起来的 2 号屏顶成"已停止"（画面却还在刷）。
      capSession = 0;
      // 注意：capture_start 直接返回会话号；rs_open 返回的是 {id,label,…} 这个对象
      // （曾经这里统一按数字取，rs 那路取到 NaN → 会话号一直是 0 → 键鼠回传全被后端拒掉）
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
    const p = await dlgOpen({ title: en("选一个 H.264 / 视频文件"), multiple: false, directory: false,
      filters: [{ name: "视频 / 裸流", extensions: ["h264", "264", "hevc", "mp4", "ts", "mkv", "flv", "avi"] }, { name: "全部", extensions: ["*"] }] });
    if (p) $("cap-h264-url").value = typeof p === "string" ? p : p.path;
  };
  // 画面上的鼠标 / 键盘 → 被控端（只在 VNC + 打开「允许控制键鼠」时发）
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
    const bit = e.deltaY < 0 ? 8 : 16;                 // VNC：8=滚上，16=滚下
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
  // F11 / Esc：全屏切换（只在「屏幕共享」页生效，输入框里打字不抢键）
  document.addEventListener("keydown", (e) => {
    if (document.documentElement.dataset.tab !== "capture") return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (e.key === "Escape" && capFs) { e.preventDefault(); capSetFullscreen(false); }
  });
  capSetSrc($("cap-src").value);
  // 枚举显示器要过 DXGI，启动时也要花点时间 —— 留到第一次进「屏幕共享」页再列（见 showPane）
  capRefresh = refresh;
}

/* ══════════ 安卓 ADB：设备 / shell / 推拉 / APK / 投屏（内置轮询 + scrcpy）══════════
   后端（android.rs）只负责调 adb.exe / scrcpy.exe，这里只画界面、把命令拼出来。
   投屏帧走 adb://frame（和屏幕共享一个形状），画面里点一下 = adb shell input tap。 */
let adbDevs = [];
let adbSession = 0;          // 投屏会话号（后端每开一路给一个）
let adbMirroring = false;
let adbImg = null, adbLatest = null, adbApplying = false, adbFrames = 0, adbFpsT0 = 0, adbFps = 0;
let adbWH = { w: 0, h: 0 };
let adbReady = null;         // 第一次进这一页才去问 adb 在不在
let adbStCount = 1;          // 编号（adb push 能推出多台，这里给"多设备"留位置）

function adbState(text, cls) {
  const d = $("adb-state");
  if (d) {
    d.textContent = en(cls === "err" ? "需要处理" : adbDevs.length ? "ADB 已连接" : "ADB 未连接");
  }
  const dot = $("adb-dot");
  if (dot) dot.className = "dot" + (cls === "err" ? " err" : adbDevs.length ? " ok" : "");
  const summary = $("adb-side-summary");
  if (summary) summary.textContent = en(text);
}
function adbLog(text) {
  const box = $("adb-log");
  if (!box) return;
  const lines = en(String(text)).replace(/\r\n/g, "\n").split("\n");
  for (const l of lines) {
    if (!l.trim() && lines.length > 1) continue;
    box.textContent += `[${new Date().toLocaleTimeString()}] ${l}\n`;
  }
  if (box.textContent.length > 200000) box.textContent = box.textContent.slice(-150000);
  box.scrollTop = box.scrollHeight;
}
function adbSerial() {
  const s = $("adb-dev");
  return s && s.value ? s.value : "";
}
const ADB_PAIRED_KEY = "kdock_adb_paired";
let adbMdnsLast = [];

function adbPairedAll() {
  try {
    const a = JSON.parse(localStorage.getItem(ADB_PAIRED_KEY) || "[]");
    return Array.isArray(a) ? a.filter((x) => x && x.host) : [];
  } catch (_) { return []; }
}
function adbPairedSave(a) {
  localStorage.setItem(ADB_PAIRED_KEY, JSON.stringify((a || []).slice(0, 20)));
}
function adbPairedRemember(o) {
  const host = String(o.host || "").trim();
  if (!host) return;
  const guid = String(o.guid || "").trim();
  const port = Number(o.port) || 0;
  const a = adbPairedAll();
  const idx = a.findIndex((x) => (guid && x.guid === guid) || (!guid && x.host === host && Number(x.port) === port));
  const rec = { ...(idx >= 0 ? a[idx] : {}), ...o, host, guid, port, at: Date.now() };
  if (idx >= 0) a[idx] = rec; else a.unshift(rec);
  adbPairedSave(a);
}
function adbWirelessTag(row, tag) {
  const x = document.createElement("span");
  x.className = "tag " + tag.cls;
  x.textContent = tag.text;
  row.appendChild(x);
}
function adbSetConnectAddress(service) {
  if (!service || !$("adb-connect-addr")) return;
  $("adb-connect-addr").value = service.host + ":" + service.port;
}
async function adbConnectWireless(service) {
  if (!service || !service.host || !service.port) {
    throw new Error("没有拿到无线调试的连接端口，请先重新扫描设备");
  }
  adbSetConnectAddress(service);
  const got = await invoke("adb_connect", { host: service.host, port: service.port });
  adbPairedRemember({
    guid: service.guid || service.name || "",
    host: service.host,
    port: service.port,
    model: service.model || "",
  });
  await adbRefreshDevices(true);
  await adbMdnsScan(true);
  return got;
}
function renderAdbWireless(services) {
  const box = $("adb-wl-found");
  if (!box) return;
  box.textContent = "";
  const devSerials = new Set((adbDevs || []).filter((d) => d.state === "device").map((d) => d.serial));
  const saved = adbPairedAll();
  const rows = [];
  const seen = new Set();
  for (const svc of (services || [])) {
    if (svc.kind !== "adb-tls-connect" && svc.kind !== "adb") continue;
    const hit = saved.find((x) => x.guid && x.guid === svc.name) || saved.find((x) => x.host === svc.host && Number(x.port) === svc.port);
    const target = svc.host + ":" + svc.port;
    const live = (adbDevs || []).find((d) => d.serial === target);
    rows.push({ ...svc, guid: svc.name, paired: !!hit, connected: devSerials.has(target), model: (hit && hit.model) || (live && live.model) || "", legacy: svc.kind === "adb" });
    seen.add(svc.name + "|" + target);
  }
  for (const x of saved) {
    const target = x.host + ":" + (Number(x.port) || 0);
    if (!x.port || seen.has((x.guid || "") + "|" + target) || seen.has("|" + target)) continue;
    rows.push({ name: x.guid || "saved", guid: x.guid || "", host: x.host, port: Number(x.port), paired: true, connected: devSerials.has(target), model: x.model || "", legacy: false, offline: true });
  }
  if (!rows.length) {
    const d = document.createElement("div");
    d.className = "adbfound-empty";
    d.textContent = T("还没发现无线调试设备。手机打开「无线调试」后点上面的「扫描设备」。");
    box.appendChild(d);
    return;
  }
  for (const r of rows) {
    const row = document.createElement("div");
    row.className = "adbfound-row";
    const main = document.createElement("div"); main.className = "adbfound-main";
    const nm = document.createElement("div"); nm.className = "adbfound-name";
    nm.textContent = r.model || (r.legacy ? T("无线 ADB 设备") : T("无线调试设备"));
    const ad = document.createElement("div"); ad.className = "adbfound-addr"; ad.textContent = r.host + ":" + r.port;
    main.append(nm, ad); row.appendChild(main);
    if (r.connected) adbWirelessTag(row, { cls: "ok", text: T("已连接") });
    else if (r.paired) adbWirelessTag(row, { cls: "ok", text: T("已配对") });
    else adbWirelessTag(row, { cls: "warn", text: T("直接连接") });
    const btn = document.createElement("button");
    btn.className = "btn small " + (r.connected ? "" : "primary");
    btn.textContent = T(r.connected ? "断开" : "连接");
    btn.onclick = async () => {
      try {
        if (r.connected) {
          adbSetConnectAddress(r);
          await invoke("adb_disconnect", { host: r.host, port: r.port });
          await adbRefreshDevices(true);
          await adbMdnsScan(true);
        } else {
          await adbConnectWireless(r);
          void notify({ level: "success", title: en("安卓 ADB"), message: `${T("已连接")} ${r.host}:${r.port}`, duration: 3000, dedupeKey: "adb-link" });
        }
      } catch (e) {
        const m = String(e);
        if (/auth|unauthorized|pair/i.test(m)) {
          toast(T("这台设备可能还没配对：只有第一次需要配对，配对后再点连接"));
        } else toast(m);
      }
    };
    row.appendChild(btn);
    box.appendChild(row);
  }
}
async function adbMdnsScan(silent) {
  try {
    const r = await invoke("adb_mdns");
    adbMdnsLast = parseAdbMdns(r.list || []);
    renderAdbWireless(adbMdnsLast);
    const connectable = adbMdnsLast.find((service) => service.kind === "adb-tls-connect")
      || adbMdnsLast.find((service) => service.kind === "adb");
    if (connectable && $("adb-connect-addr") && !$("adb-connect-addr").value.trim()) {
      adbSetConnectAddress(connectable);
    }
    if (!silent) return r;
  } catch (e) {
    if (!silent) toast(String(e));
  }
  return null;
}
function adbPushFrame(f) {
  adbLatest = f;
  if (!adbApplying && adbImg) { adbApplying = true; adbApplyLatest(); }
}
function adbApplyLatest() {
  if (!adbImg || !adbLatest) { adbApplying = false; return; }
  const f = adbLatest;
  adbLatest = null;
  adbWH = { w: Number(f.srcW) || Number(f.w) || 0, h: Number(f.srcH) || Number(f.h) || 0 };
  adbImg.src = "data:image/jpeg;base64," + f.data;
  adbFrames += 1;
  const now = Date.now();
  if (now - adbFpsT0 >= 500) {
    adbFps = adbFrames * 1000 / (now - adbFpsT0);
    adbFrames = 0; adbFpsT0 = now;
  }
  if (adbMirroring) {
    $("adb-mir-state").textContent = `${f.w}x${f.h} · ${adbFps.toFixed(1)} fps · ${Math.round(f.bytes / 1024)} KB/帧`;
  }
  requestAnimationFrame(() => { adbApplying = false; if (adbLatest) { adbApplying = true; adbApplyLatest(); } });
}
/** 画面坐标 → 手机坐标（缩放后要乘回去） */
function adbRemoteXY(ev) {
  const img = $("adb-view") && $("adb-view").querySelector("img");
  if (!img || !adbWH.w || !adbWH.h) return null;
  const box = img.getBoundingClientRect();
  const k = Math.min(box.width / adbWH.w, box.height / adbWH.h);
  const cw = adbWH.w * k, ch = adbWH.h * k;
  const ox = box.left + (box.width - cw) / 2, oy = box.top + (box.height - ch) / 2;
  return {
    x: Math.max(0, Math.min(adbWH.w - 1, Math.round((ev.clientX - ox) / k))),
    y: Math.max(0, Math.min(adbWH.h - 1, Math.round((ev.clientY - oy) / k))),
  };
}
async function adbRefreshDevices(silent) {
  try {
    const list = await invoke("adb_devices");
    adbDevs = list;
    const sel = $("adb-dev");
    const keep = sel.value;
    sel.innerHTML = "";
    for (const d of list) {
      const o = document.createElement("option");
      o.value = d.serial;
      o.textContent = `${d.model || d.serial}  ·  ${d.serial}  ·  ${d.state}`;
      sel.appendChild(o);
    }
    if (!list.length) {
      sel.innerHTML = '<option value="">' + en("（没有设备：USB 调试开了吗？）") + '</option>';
      adbState("没有设备（打开手机上的 USB 调试，插线后允许本机）", "err");
    } else {
      const back = list.find((x) => x.serial === keep);
      if (back) sel.value = keep;
      const ok = list.filter((x) => x.state === "device").length;
      adbState(`${list.length} 台（${ok} 台可用）`, ok ? "ok" : "err");
    }
    renderAdbWireless(adbMdnsLast);
    if (!silent) toast(`ADB: ${list.length}`, false);
  } catch (e) {
    adbDevs = [];
    $("adb-dev").innerHTML = '<option value="">' + en("（adb 不可用）") + '</option>';
    adbState(String(e), "err");
    if ($("adb-hint")) $("adb-hint").textContent = String(e);
  }
}
async function adbMirrorStart() {
  const serial = adbSerial();
  if (!serial) { toast(en("先选一台设备")); return; }
  await adbStopMirror(true);
  $("adb-view").innerHTML = "";
  adbImg = document.createElement("img");
  $("adb-view").appendChild(adbImg);
  adbMirroring = true;
  adbFrames = 0; adbFpsT0 = Date.now();
  try {
    const sid = await invoke("adb_mirror_start", {
      serial,
      fps: Number($("adb-fps").value) || 6,
      quality: Number($("adb-q").value) || 75,
      scale: Number($("adb-scale").value) || 1,
    });
    adbSession = Number(sid) || 0;
    adbState("投屏中（抓屏轮询）", "ok");
    void notify({ level: "success", title: en("安卓 ADB"), message: serial, duration: 2600, dedupeKey: "adb-mirror" });
  } catch (e) {
    adbMirroring = false;
    adbState(en("投屏失败: ") + e, "err");
    toast(String(e));
  }
}
async function adbStopMirror(quiet) {
  const had = adbMirroring;
  adbMirroring = false;
  adbSession = 0;
  await invoke("adb_mirror_stop").catch(() => {});
  if (had && !quiet) {
    adbState("投屏已停止");
    void notify({ level: "info", title: en("安卓 ADB"), message: en("已停止"), duration: 2400, dedupeKey: "adb-mirror" });
  }
}
function adbOnShow() {
  if (!adbReady) adbReady = adbInit();
  else adbMdnsScan(true);
}
async function adbInit() {
  const st = await invoke("adb_status").catch((e) => ({ ok: false, path: "", version: String(e) }));
  if (!st.ok) {
    adbState(en("没找到 adb"), "err");
    adbLog(en("没找到 adb.exe —— 到「环境配置 → Android Platform Tools（adb）」点一键安装。"));
    if ($("adb-hint")) $("adb-hint").textContent = en("没找到 adb.exe：到「环境配置」一键安装，或者把 platform-tools 目录加到 PATH。");
    return;
  }
  adbLog(`adb：${st.path}\n${st.version || ""}`);
  adbLog(st.scrcpy ? `scrcpy：${st.scrcpy}` : en("scrcpy：没找到（要丝滑投屏就到「环境配置」装一下）"));
  adbState("已找到 adb", "ok");
  await adbRefreshDevices(true);
  await adbMdnsScan(true);
}
async function adbWaitForConnectService(guid, host, attempts = 8) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await adbMdnsScan(true);
    const service = findAdbConnectService(adbMdnsLast, { guid, host });
    if (service) return service;
    await new Promise((resolve) => setTimeout(resolve, 650));
  }
  return null;
}
async function adbAutoConnectAfterPair(guid, host, wlLog) {
  wlLog(en("等待无线调试连接服务广播…"));
  const service = await adbWaitForConnectService(guid, host);
  if (!service) {
    wlLog(en("已配对，但暂时没发现连接端口。请保持「无线调试」页面打开，再点「扫描设备」。"));
    return false;
  }
  adbSetConnectAddress(service);
  wlLog(`$ adb connect ${service.host}:${service.port}`);
  try {
    const result = await adbConnectWireless(service);
    wlLog(result.text || en("已连接"));
    void notify({ level: "success", title: en("安卓 ADB"), message: `${service.host}:${service.port}`, duration: 3000, dedupeKey: "adb-link" });
    return true;
  } catch (error) {
    wlLog(en("自动连接失败：") + String(error));
    return false;
  }
}
function bindAdb() {
  adbOnShow();
  document.querySelectorAll(".adbtab").forEach((button) => {
    button.onclick = () => showAdbPage(button.dataset.adbp);
  });
  document.querySelectorAll("[data-adb-open]").forEach((button) => {
    button.onclick = () => showAdbPage(button.dataset.adbOpen);
  });
  document.querySelectorAll("[data-adb-preset]").forEach((button) => {
    button.onclick = () => {
      const preset = button.dataset.adbPreset;
      if (preset === "usb") {
        showAdbPage("connect");
        void adbRefreshDevices();
      } else if (preset === "wireless") {
        showAdbPage("connect");
        const pair = $("adb-pair-addr");
        const det = pair?.closest("details");
        if (det) det.open = true;
        pair?.focus();
        void adbMdnsScan(true);
      } else if (preset === "smooth") {
        $("adb-fps").value = "20";
        $("adb-q").value = "65";
        $("adb-scale").value = "0.6";
        showAdbPage("mirror");
      } else if (preset === "sharp") {
        $("adb-fps").value = "8";
        $("adb-q").value = "90";
        $("adb-scale").value = "1";
        showAdbPage("mirror");
      }
    };
  });
  showAdbPage(localStorage.getItem("kdock_adb_page") || "connect");
  $("adb-refresh").onclick = () => adbRefreshDevices();
  // ── 无线调试（Android 11+）：配对 → 等连接广播 → connect ──
  const wlLog = (t) => {
    const box = $("adb-wl-log");
    if (!box) return;
    box.hidden = false;
    box.textContent += t + "\n";
  };
  const pairArgs = () => normalizeAdbAddress($("adb-pair-addr").value);
  const connectArgs = () => normalizeAdbAddress($("adb-connect-addr").value);
  if ($("adb-mdns")) $("adb-mdns").onclick = async () => {
    wlLog("$ adb mdns services");
    const r = await adbMdnsScan(false);
    if (!r) { wlLog("扫描失败"); return; }
    wlLog((r.raw || "").trim() || en("（没发现广播：设备上要打开「无线调试」，两边要在同一网段）"));
    const first = adbMdnsLast.find((x) => x.kind === "adb-tls-connect") || adbMdnsLast.find((x) => x.kind === "adb");
    if (first) adbSetConnectAddress(first);
  };
  if ($("adb-pair")) $("adb-pair").onclick = async () => {
    const a = pairArgs();
    const code = $("adb-wl-code").value.trim();
    if (!a.host || !a.port || !code) { toast(en("配对要填 地址 + 配对端口 + 6 位配对码")); return; }
    wlLog(`$ adb pair ${a.target} ${code}`);
    try {
      const r = await invoke("adb_pair", { host: a.host, port: a.port, code });
      const text = r.text || "";
      const guid = pairGuidFromText(text);
      adbPairedRemember({ guid, host: a.host });
      wlLog(text || en("配对成功"));
      void notify({ level: "success", title: en("安卓 ADB"), message: en("配对成功，正在自动连接"), duration: 3000, dedupeKey: "adb-link" });
      await adbAutoConnectAfterPair(guid, a.host, wlLog);
    } catch (e) {
      const m = String(e);
      if (/already|known|paired/i.test(m)) {
        adbPairedRemember({ host: a.host });
        wlLog(en("这台设备已经配对过，跳过配对，直接查找连接端口。"));
        toast(en("已配对过，正在自动连接"));
        await adbAutoConnectAfterPair("", a.host, wlLog);
      } else {
        wlLog(en("配对失败：") + m);
        toast(m);
      }
    }
  };
  if ($("adb-connect")) $("adb-connect").onclick = async () => {
    const a = connectArgs();
    if (!a.host || !a.port) { toast(en("要填 mDNS 扫描到的连接地址，不能使用配对端口")); return; }
    wlLog(`$ adb connect ${a.target}`);
    try {
      const r = await invoke("adb_connect", { host: a.host, port: a.port });
      wlLog(r.text || "已连接");
      adbPairedRemember({ host: a.host, port: a.port });
      await adbRefreshDevices(true);
      await adbMdnsScan(true);
    } catch (e) { wlLog(en("连接失败：") + e); toast(String(e)); }
  };
  if ($("adb-disconnect")) $("adb-disconnect").onclick = async () => {
    const a = connectArgs();
    if (!a.host || !a.port) { toast(en("要填连接地址")); return; }
    try {
      const r = await invoke("adb_disconnect", { host: a.host, port: a.port });
      wlLog(r.text || "已断开");
      await adbRefreshDevices(true);
    } catch (e) { wlLog(en("断开失败：") + e); }
  };
  $("adb-mir").onclick = adbMirrorStart;
  $("adb-mir-stop").onclick = () => adbStopMirror();
  $("adb-scrcpy").onclick = async () => {
    try {
      const r = await invoke("adb_scrcpy_run", { serial: adbSerial(), args: $("adb-scrcpy-args").value.trim() });
      adbLog(`scrcpy 已启动（pid ${r.pid}）：${r.exe}`);
      void notify({ level: "success", title: en("安卓 ADB"), message: `scrcpy (pid ${r.pid})`, duration: 2800, dedupeKey: "adb-mirror" });
    } catch (e) { adbLog("scrcpy 启动失败：" + e); toast(String(e)); }
  };
  $("adb-scrcpy-stop").onclick = () => invoke("adb_scrcpy_stop").catch(() => {});
  $("adb-run").onclick = async () => {
    const cmd = $("adb-cmd").value.trim();
    if (!cmd) return;
    adbLog("$ " + cmd);
    try {
      const r = await invoke("adb_shell", { serial: adbSerial(), cmd });
      if (r.stdout) adbLog(r.stdout.replace(/\r\n/g, "\n").replace(/\n$/, ""));
      if (r.stderr) adbLog("[stderr] " + r.stderr.trim());
      adbLog(`（退出码 ${r.code}）`);
    } catch (e) { adbLog("执行失败：" + e); }
  };
  $("adb-cmd").onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") $("adb-run").click(); };
  $("adb-clear").onclick = () => { $("adb-log").textContent = ""; };
  $("adb-key-back").onclick = () => adbKey(4);
  $("adb-key-home").onclick = () => adbKey(3);
  $("adb-key-apps").onclick = () => adbKey(187);
  $("adb-key-power").onclick = () => adbKey(26);
  $("adb-text-send").onclick = async () => {
    const t = $("adb-text").value;
    if (!t) return;
    try { await invoke("adb_input", { serial: adbSerial(), kind: "text", text: t }); adbLog(`input text ${t}`); }
    catch (e) { adbLog("输入失败：" + e); }
  };
  $("adb-text").onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") $("adb-text-send").click(); };
  // 传文件
  $("adb-pick").onclick = async () => {
    const p = await dlgOpen({ title: en("选要推到设备的文件"), multiple: false, directory: false });
    if (!p) return;
    $("adb-push-to").dataset.local = String(p);
    $("adb-push-to").value = "/sdcard/Download/" + String(p).replace(/^.*[\\/]/, "");
    adbLog("选了：" + p);
  };
  $("adb-push").onclick = async () => {
    const local = ($("adb-push-to").dataset.local || "").trim();
    if (!local) { toast(en("先点「选择本机文件」")); return; }
    const to = $("adb-push-to").value.trim();
    adbLog(`push ${local} → ${to}`);
    try {
      const r = await invoke("adb_push", { serial: adbSerial(), local, remote: to });
      adbLog(r.text || "ok");
    } catch (e) { adbLog("推送失败：" + e); }
  };
  $("adb-pull").onclick = async () => {
    const from = $("adb-pull-from").value.trim();
    if (!from) { toast(en("先填设备上的路径")); return; }
    const save = await dlgSave({ title: en("存到本机"), defaultPath: from.replace(/^.*\//, "") });
    if (!save) return;
    adbLog(`pull ${from} → ${save}`);
    try {
      const r = await invoke("adb_pull", { serial: adbSerial(), remote: from, saveTo: save });
      adbLog(`${r.text || "ok"}（${r.bytes} B）`);
    } catch (e) { adbLog("取回失败：" + e); }
  };
  $("adb-shot-save").onclick = async () => {
    const save = await dlgSave({ title: en("把设备截图存到本机"), defaultPath: "android-shot.png",
      filters: [{ name: "PNG", extensions: ["png"] }] });
    if (!save) return;
    try {
      const r = await invoke("adb_screenshot", { serial: adbSerial(), saveTo: save });
      adbLog(`截图已存：${r.path}（${r.bytes} B）`);
    } catch (e) { adbLog("截图失败：" + e); }
  };
  // APK
  $("adb-apk-pick").onclick = async () => {
    const p = await dlgOpen({ title: en("选 APK"), multiple: false, directory: false,
      filters: [{ name: "APK", extensions: ["apk"] }] });
    if (p) { $("adb-pkg").dataset.apk = p; adbLog("APK：" + p); }
  };
  $("adb-apk-go").onclick = async () => {
    const apk = ($("adb-pkg").dataset.apk || "").trim();
    if (!apk) { toast(en("先选一个 APK")); return; }
    adbLog(`install ${apk}`);
    try {
      const r = await invoke("adb_install", { serial: adbSerial(), apk, reinstall: $("adb-apk-r").checked });
      adbLog(r.text || "ok");
    } catch (e) { adbLog("安装失败：" + e); }
  };
  $("adb-pkg-list").onclick = async () => {
    try {
      const list = await invoke("adb_packages", { serial: adbSerial(), filter: $("adb-pkg").value.trim() });
      adbLog(`第三方包 ${list.length} 个：\n` + list.join("\n"));
      if (list.length && !$("adb-pkg").value.trim()) $("adb-pkg").value = list[0];
    } catch (e) { adbLog("列包失败：" + e); }
  };
  $("adb-pkg-rm").onclick = async () => {
    const pkg = $("adb-pkg").value.trim();
    if (!pkg) { toast(en("先填包名")); return; }
    const r = await agDialog({ title: en("卸载"), text: `确定卸载 ${pkg}？`, danger: true });
    if (!r.ok) return;
    try { adbLog((await invoke("adb_uninstall", { serial: adbSerial(), pkg })).text || "ok"); }
    catch (e) { adbLog("卸载失败：" + e); }
  };
  // 常用命令
  const QUICK = [
    ["型号", "getprop ro.product.model"],
    ["安卓版本", "getprop ro.build.version.release"],
    ["分辨率", "wm size"],
    ["电量", "dumpsys battery | grep -E 'level|status'"],
    ["存储占用", "df -h /data"],
    ["CPU 占用", "top -n 1 -b | head -n 12"],
    ["内存", "cat /proc/meminfo | head -n 3"],
    ["SD 卡目录", "ls -l /sdcard"],
    ["日志(最近 60 行)", "logcat -d -t 60"],
    ["进程列表", "ps -A | head -n 25"],
    ["IP 地址", "ip addr show | grep -E 'inet '"],
    ["重启", "reboot"],
  ];
  const box = $("adb-quick");
  box.textContent = "";
  for (const [name, cmd] of QUICK) {
    const b = document.createElement("button");
    b.className = "btn small"; b.textContent = en(name); b.title = cmd;
    b.onclick = () => { $("adb-cmd").value = cmd; $("adb-run").click(); };
    box.appendChild(b);
  }
  // 画面里点一下 = 点手机；拖动 = 滑动
  const view = $("adb-view");
  let down = null;
  view.addEventListener("mousedown", (e) => {
    if (!adbMirroring || !($("adb-ctl") && $("adb-ctl").checked)) return;
    const p = adbRemoteXY(e);
    if (!p) return;
    down = { ...p, t: Date.now() };
    e.preventDefault();
  });
  view.addEventListener("mouseup", async (e) => {
    if (!down) return;
    const p = adbRemoteXY(e);
    const d0 = down; down = null;
    if (!p) return;
    const dist = Math.hypot(p.x - d0.x, p.y - d0.y);
    const kind = dist > 12 ? "swipe" : "tap";
    try {
      if (kind === "swipe") {
        await invoke("adb_input", { serial: adbSerial(), kind: "swipe", a: d0.x, b: d0.y, c: p.x, d: p.y, duration: Math.max(120, Date.now() - d0.t) });
        adbLog(`swipe ${d0.x},${d0.y} → ${p.x},${p.y}`);
      } else {
        await invoke("adb_input", { serial: adbSerial(), kind: "tap", a: p.x, b: p.y });
        adbLog(`tap ${p.x},${p.y}`);
      }
    } catch (err) { adbLog("输入失败：" + err); }
  });
}
async function adbKey(code) {
  try { await invoke("adb_input", { serial: adbSerial(), kind: "key", text: String(code) }); adbLog(`keyevent ${code}`); }
  catch (e) { adbLog("按键失败：" + e); }
}

// ---------------- 传输页顶部那行：日志路径（面包屑）+ 对话时间 ----------------
// 输出框是"一整张卡片"里的中间那块，卡片顶部这行专门放"日志路径 + 时间"，
// 面包屑点一下直接在资源管理器里打开（跟文件管理器一个手感）。
const SESSION_T0 = Date.now();      // 本次打开软件的时间，用来算"已运行"
let outLogPath = "";                // 最近一次保存/导出的完整路径；没存过就显示默认目录
const dirOfPath = (p) => { const d = String(p).replace(/[\\/][^\\/]*$/, ""); return d || String(p); };
function outHeadRefresh() {
  const box = $("out-crumbs");
  if (!box) return;
  const resolved = xferTabs ? xferTabs.resolvePath() : { dir: "" };
  const p = outLogPath || resolved.dir || $("sess-dir").value.trim() || $("fl-save-dir").value.trim();
  box.innerHTML = "";
  const push = (txt2, cls) => {
    const sp = document.createElement("span");
    sp.className = cls; sp.textContent = txt2;
    box.appendChild(sp);
  };
  if (!p) { push(en("未设置"), "crumb last"); }
  else {
    let parts = p.replace(/[\\/]+$/, "").split(/[\\/]+/);
    if (parts.length > 4) parts = ["…"].concat(parts.slice(-3));   // 太长只留最后几段（当前目录一定看得见）
    parts.forEach((seg, i) => {
      if (i) push("\u203a", "csep");
      push(seg, "crumb" + (i === parts.length - 1 ? " last" : ""));
    });
  }
  const btn = $("out-dir");
  if (btn) btn.title = (p ? p + "\n" : "") + en("打开输出目录");
}
function outPathSet(p) { if (p) outLogPath = String(p); outHeadRefresh(); }
function outClockTick() {
  const el = $("out-clock");
  if (!el) return;
  const p2 = (n) => String(n).padStart(2, "0");
  const d = new Date();
  el.textContent = p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds());
  const s0 = new Date(SESSION_T0);
  const sec = Math.floor((Date.now() - SESSION_T0) / 1000);
  const up = p2(Math.floor(sec / 3600)) + ":" + p2(Math.floor(sec / 60) % 60) + ":" + p2(sec % 60);
  el.title = en("会话开始") + " " + p2(s0.getHours()) + ":" + p2(s0.getMinutes()) + ":" + p2(s0.getSeconds())
    + " · " + en("已运行") + " " + up;
}
function bindOutHead() {
  if ($("out-dir")) {
    $("out-dir").onclick = async () => {
      const p = outLogPath
        ? dirOfPath(outLogPath)
        : ((xferTabs && xferTabs.resolvePath().dir) || $("sess-dir").value.trim() || $("fl-save-dir").value.trim());
      if (!p) return toast(LANG === "en" ? "Pick a folder first (Options \u2192 Session)" : "先设一个目录（⋯ \u2192 会话）");
      try { await invoke("open_folder", { path: p }); }
      catch (e) { toast(String(e)); }
    };
  }
  if ($("sess-dir")) $("sess-dir").addEventListener("input", outHeadRefresh);
  outHeadRefresh();
  outClockTick();
  setInterval(outClockTick, 1000);
}

/** 输入区能长到多高：整张卡的高度刨掉"固定的那几块"，再给输出区留出它的最小高度。
 *  OUT_MIN 必须跟 styles.css 里 .shellcard .outpane 的 min-height 一致（96px）—— 对不上的话，
 *  窗口一矮 / 工具行一换行，输出区就会被挤到 min-height 以下、整张卡溢出、输入框被裁。 */
const INPANE_MIN = 72;      // 跟 styles.css 里 .shellcard .inpane.txpane 的 min-height 一致
const OUTPANE_MIN = 96;      // 跟 .shellcard .outpane 的 min-height 一致（窄窗那个 64 是更松的下限）
function inpaneMaxH(box) {
  const card = box.parentElement;
  const h = (sel) => {
    const el = card.querySelector(sel);
    return el ? el.getBoundingClientRect().height : 0;
  };
  const rest = h(".outhead") + h(".toolbar") + h(".outfoot") + OUTPANE_MIN;
  return Math.max(INPANE_MIN, Math.round(card.getBoundingClientRect().height - rest));
}

/** 拖输出框右下角那个小角手，改下面输入区的高度（存 localStorage，下次还记得） */
function bindInpaneResize() {
  const grip = $("rx-grip");
  const box = document.querySelector(".workpane.shell .inpane");
  if (!grip || !box) return;
  // 记下来的高度在别的窗口尺寸下可能"太高"（会把输出区挤没、把输入框顶出去），
  // 所以每次都按当前卡片高度夹一下；窗口拉小 / 拖左右分栏 / 改缩放都会重新夹一遍。
  const clamp = () => {
    if (!box.style.height) return;
    const cur = parseFloat(box.style.height) || 0;
    const max = inpaneMaxH(box);
    if (cur > max) box.style.height = max + "px";
  };
  const saved = Number(localStorage.getItem("kdock_inpane_h") || 0);
  if (saved > 50) box.style.height = saved + "px";
  clamp();
  if (window.ResizeObserver) new ResizeObserver(clamp).observe(box.parentElement);
  else window.addEventListener("resize", clamp);
  let sy = 0, h0 = 0;
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    sy = e.clientY; h0 = box.offsetHeight;
    grip.classList.add("dragging");
    try { grip.setPointerCapture(e.pointerId); } catch (_) {}
    e.preventDefault(); e.stopPropagation();
  });
  grip.addEventListener("pointermove", (e) => {
    if (!grip.classList.contains("dragging")) return;
    const want = Math.max(INPANE_MIN, Math.min(h0 - (e.clientY - sy), inpaneMaxH(box)));
    box.style.height = want + "px";
  });
  const done = () => {
    if (!grip.classList.contains("dragging")) return;
    grip.classList.remove("dragging");
    localStorage.setItem("kdock_inpane_h", String(Math.round(box.getBoundingClientRect().height)));
  };
  grip.addEventListener("pointerup", done);
  grip.addEventListener("pointercancel", done);
  // 双击复位（跟左栏 / 日志 / agent 那几条拖动条一个手感）；角手的提示语里写了这条
  grip.addEventListener("dblclick", () => {
    box.style.height = "";
    localStorage.removeItem("kdock_inpane_h");
  });
}

// ---------------- 中控编排：步骤节点画布 ----------------
// 一步 = 绑一个连接（主连接 / 中控连接 / 临时 TCP / 本机命令）+ 发什么 + (可选)发完等什么 + 发完延时，
// 失败、超时分别走不同出口。图数据：{nodes:[{id,type,x,y,...cfg}], edges:[{from,port,to}]}
let sqConns = [];                       // 中控自建连接 [{id,label}]
let sqGraph = { nodes: [], edges: [] };
let sqSel = null;
let sqView = { x: 60, y: 34, k: 1 };
let sqRunning = false, sqStop = false;
let sqSeq = 1;
let sqTemp = null, sqRunNode = null, sqDrag = null, sqSnap = null;
let sqRunnerMod = null, sqActiveWaiter = null, sqRxSeq = 0;
const sqRx = [];                        // 各连接收到的文本 {id,text,hex,seq}

const SQ_NS = "http://www.w3.org/2000/svg";
const SQ_KINDS = {
  start:  { name: "开始", cls: "k-start",  ins: 1 },   // 有输入口 -> 循环可以回到开始
  step:   { name: "步骤", cls: "k-step",   ins: 1 },
  delay:  { name: "延时", cls: "k-delay",  ins: 1 },
  branch: { name: "条件", cls: "k-branch", ins: 1 },
  end:    { name: "结束", cls: "k-end",    ins: 1 },
  fail:   { name: "失败", cls: "k-fail",   ins: 1 },
};
/** 每个节点的输出口（step 的"超时"口只有在勾了"发送后等待"时才出现） */
function sqOuts(n) {
  if (n.type === "start") return [["out", "开始"]];
  if (n.type === "step") {
    const o = [["ok", "成功"], ["err", "失败"]];
    if (n.wait) o.push(["timeout", "超时"]);
    return o;
  }
  if (n.type === "delay") return [["out", "继续"]];
  if (n.type === "branch") return [["true", "是"], ["false", "否"]];
  if (n.type === "end" || n.type === "fail") return [["out", "继续 / 回流"]];
  return [];
}
function sqHasOut(n, port) {
  return !!n && sqOuts(n).some((o) => o[0] === port);
}
const sqNewId = () => "n" + (sqSeq++);
const sqNode = (id) => sqGraph.nodes.find((n) => n.id === id);
const sqKey = (e) => e.from + "|" + e.port + "|" + e.to;
function sqEdgesFrom(id, port) { return sqGraph.edges.filter((e) => e.from === id && e.port === port); }
function sqEdgeFrom(id, port) { return sqEdgesFrom(id, port)[0]; }
function sqEdgesInto(id) { return sqGraph.edges.filter((e) => e.to === id); }
function sqNowTag() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  return `[${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}] `;
}
function sqLog(text, cls) {
  const box = $("sq-log");
  box.classList.toggle("with-no", logNoOn());
  applyLogNoWidth(box, sqLogNo + 1);
  box.insertAdjacentHTML("beforeend", logRowHtml(++sqLogNo, escapeHtml(sqNowTag() + text), "l" + (cls ? " " + cls : "")));
  box.scrollTop = box.scrollHeight;
  while (box.childElementCount > 400) box.removeChild(box.firstChild);
}
function sqRequestStop() {
  sqStop = true;
  sqActiveWaiter?.abort();
}
function sqPushRx(id, text, hex) {
  sqRx.push({ id, text: text || "", hex: hex || "", seq: ++sqRxSeq });
  if (sqRx.length > 4000) sqRx.splice(0, 1000);
  sqActiveWaiter?.wakeRx();
}
function sqSave() { localStorage.setItem("kdock_seq_graph", JSON.stringify(sqGraph)); }
/** 体检：丢掉不认识的节点类型（比如老版本存的 send/wait）、重复 id 和悬空连线 */
function sqSanitize() {
  const ok = new Set();
  sqGraph.nodes = (sqGraph.nodes || []).filter((n) => {
    if (!n || !n.id || !SQ_KINDS[n.type] || ok.has(n.id)) return false;
    ok.add(n.id);
    return true;
  });
  sqGraph.edges = (sqGraph.edges || []).filter((e) =>
    e && ok.has(e.from) && ok.has(e.to) && sqHasOut(sqNode(e.from), e.port)
  );
  if (sqSel && sqSel.kind === "node" && !ok.has(sqSel.id)) sqSel = null;
  if (sqSel && sqSel.kind === "edge" && !sqGraph.edges.some((e) => sqKey(e) === sqSel.id)) sqSel = null;
}
function sqSyncSeq() {
  let maxId = 0;
  for (const n of sqGraph.nodes || []) {
    const num = Number(String(n && n.id || "").replace(/^n/, ""));
    if (Number.isFinite(num) && num > maxId) maxId = num;
  }
  sqSeq = Math.max(1, maxId + 1);
}
function sqLoadCfg() {
  try {
    const g = JSON.parse(localStorage.getItem("kdock_seq_graph") || "null");
    if (g && Array.isArray(g.nodes) && g.nodes.length) { sqGraph = { nodes: g.nodes, edges: g.edges || [] }; sqSanitize(); sqSyncSeq(); return; }
  } catch (_) {}
  sqGraph = { nodes: [], edges: [] };
  sqSeq = 1;
}
function sqEnsureStart() {
  if (!sqGraph.nodes.some((n) => n.type === "start")) {
    sqGraph.nodes.unshift({ id: sqNewId(), type: "start", x: 70, y: 40 });
  }
}
function sqDefaultMainConn() {
  return `main#${activeMainSlotId()}`;
}
function sqMigrateLegacyConns() {
  const slots = xferTabs ? xferTabs.listWorkflowSlots() : [];
  let migrated = 0;
  let needsAttention = 0;
  for (const n of sqGraph.nodes || []) {
    if (!n || n.type !== "step") continue;
    const raw = n.conn == null ? "" : String(n.conn).trim();
    if (!raw || raw === "main") {
      if (slots.length === 1 && Number(slots[0]?.id) > 0) {
        n.conn = `main#${slots[0].id}`;
        migrated += 1;
      } else {
        n.conn = "main";
        needsAttention += 1;
      }
    }
  }
  if (migrated > 0) sqSave();
  return { migrated, needsAttention };
}
function sqNewNode(type) {
  const n = { id: sqNewId(), type, x: 0, y: 0 };
  if (type === "step") {
    n.conn = sqDefaultMainConn(); n.payload = ""; n.hex = false;
    n.wait = false; n.expect = ""; n.timeout = 5000; n.after = 0;
    n.waitMode = "contains"; n.expectIc = false; n.maskMask = "";
    n.host = "192.168.1.100"; n.port = 23; n.localPort = 0;
    n.comPort = ""; n.comBaud = 115200; n.cmd = "ping -n 1 -w 1000 192.168.1.100";
    n.expectOut = ""; n.cmdTimeout = 4000;
    // 临时 SSH（conn === "ssh"）用这几个
    n.sshHost = "192.168.1.10"; n.sshPort = 22; n.sshUser = "root";
    n.sshPass = ""; n.sshExtra = ""; n.sshReady = 6000;
  }
  if (type === "delay") n.ms = 50;
  if (type === "branch") { n.mode = "contains"; n.value = ""; }
  return n;
}
/** 一键整理：按"从开始算的层数"分列，同层纵向排开，线短了就不乱了 */
function sqAutoLayout() {
  if (!sqGraph.nodes.length) return;
  const start = sqGraph.nodes.find((n) => n.type === "start");
  const level = {};
  if (start) level[start.id] = 0;
  for (let pass = 0; pass < 40; pass++) {
    let changed = false;
    for (const e of sqGraph.edges) {
      if (level[e.from] == null) continue;
      const want = level[e.from] + 1;
      if (level[e.to] == null || level[e.to] < want) { level[e.to] = want; changed = true; }
    }
    if (!changed) break;
  }
  let maxLv = 0;
  for (const n of sqGraph.nodes) { if (level[n.id] == null) level[n.id] = 0; maxLv = Math.max(maxLv, level[n.id]); }
  const rowOf = {};
  for (const n of sqGraph.nodes) {
    const lv = level[n.id];
    rowOf[lv] = (rowOf[lv] || 0);
    n.x = 70 + lv * 250;
    n.y = 40 + rowOf[lv] * 130;
    rowOf[lv] += 1;
  }
  sqSave(); sqRender(); sqFit();
  sqLog("已按「从开始往下」分层整理：共 " + (maxLv + 1) + " 列", "ok");
}

function sqFreeSpot() {
  const colW = 240, rowH = 130;
  const left = -sqView.x / sqView.k, top = -sqView.y / sqView.k;
  const c0i = Math.ceil((left - 70) / colW), r0i = Math.ceil((top - 40) / rowH);
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 4; c++) {
      const x = 70 + (c0i + c) * colW, y = 40 + (r0i + r) * rowH;
      if (!sqGraph.nodes.some((n) => Math.abs(n.x - x) < 215 && Math.abs(n.y - y) < 110)) return { x, y };
    }
  }
  return { x: 70, y: 40 };
}
function sqAddNode(type, x, y) {
  const n = sqNewNode(type);
  n.x = Math.round(x); n.y = Math.round(y);
  sqGraph.nodes.push(n);
  sqSel = { kind: "node", id: n.id };
  sqSave(); sqRender();
  return n;
}
function sqDeleteNode(id) {
  const n = sqNode(id);
  if (n && n.type === "start") return toast("开始节点不能删");
  sqGraph.nodes = sqGraph.nodes.filter((x) => x.id !== id);
  sqGraph.edges = sqGraph.edges.filter((e) => e.from !== id && e.to !== id);
  if (sqSel && sqSel.kind === "node" && sqSel.id === id) sqSel = null;
  sqSave(); sqRender();
}
function sqDeleteEdge(key) {
  sqGraph.edges = sqGraph.edges.filter((e) => sqKey(e) !== key);
  if (sqSel && sqSel.kind === "edge" && sqSel.id === key) sqSel = null;
  sqSave(); sqRender();
}
function sqConnect(from, port, to) {
  if (from === to) { toast("不能连到自己"); return false; }
  const fn = sqNode(from);
  if (!fn || !sqHasOut(fn, port)) return false;
  const toNode = sqNode(to);
  if (!toNode || !SQ_KINDS[toNode.type].ins) { toast("这个节点没有输入口"); return false; }
  // 一个节点可以像函数一样被多处调用（多入边）；一个出口也可以连多条线（扇出）
  if (sqGraph.edges.some((e) => e.from === from && e.port === port && e.to === to)) {
    toast("这条线已经有了");
    return false;
  }
  const edge = { from, port, to };
  sqGraph.edges.push(edge);
  // 新连线立即成为选中项：右侧直接显示两端，用户不用再回头点线。
  sqSel = { kind: "edge", id: sqKey(edge) };
  sqSave(); sqRender();
  return true;
}

// ---------- 视图 ----------
function sqApplyView() {
  $("sq-nodes").style.transform = "translate(" + sqView.x + "px, " + sqView.y + "px) scale(" + sqView.k + ")";
  $("sq-edges-g").setAttribute("transform", "translate(" + sqView.x + " " + sqView.y + ") scale(" + sqView.k + ")");
}
/** 屏幕坐标 → 画布世界坐标。CSS zoom 会先放大整个 #ui-root，必须一起除掉。 */
function sqScreenToWorld(clientX, clientY) {
  const cv = $("sq-canvas");
  const r = cv.getBoundingClientRect();
  const ui = uiScaleValue();
  return {
    x: ((clientX - r.left) / ui - sqView.x) / sqView.k,
    y: ((clientY - r.top) / ui - sqView.y) / sqView.k,
  };
}
function sqFit() {
  const cv = $("sq-canvas");
  if (!sqGraph.nodes.length) return;
  const xs = sqGraph.nodes.map((n) => n.x), ys = sqGraph.nodes.map((n) => n.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs) + 220;
  const y0 = Math.min(...ys), y1 = Math.max(...ys) + 170;
  sqView.k = Math.min(1.4, Math.max(0.45, Math.min(cv.clientWidth / (x1 - x0 + 80), cv.clientHeight / (y1 - y0 + 80))));
  sqView.x = 40 - x0 * sqView.k;
  sqView.y = 30 - y0 * sqView.k;
  sqApplyView(); sqRedrawEdges();
}
function sqPortPos(id, port) {
  const n = sqNode(id);
  const el = document.querySelector(".seqnode[data-id=\"" + id + "\"] .seqport[data-port=\"" + port + "\"]");
  if (!n || !el) return null;
  // 用节点的世界坐标 + 端口相对节点的布局坐标，避开 CSS zoom / DPI / 边框带来的误差。
  return {
    x: n.x + el.offsetLeft + el.offsetWidth / 2,
    y: n.y + el.offsetTop + el.offsetHeight / 2,
  };
}
/** 折线路由：正向(目标在下面)走 S 形；回流(目标在上方/同排)绕到侧面，避免糊成一团 */
function sqRoutePoints(a, b) {
  const down = b.y - a.y;
  if (down > 40) {
    const mid = a.y + down / 2;
    return [[a.x, a.y], [a.x, mid], [b.x, mid], [b.x, b.y]];
  }
  const lane = a.y + 26;                    // 从源口先往下一小段
  const top = b.y - 26;                     // 从目标口上方一小段进
  const side = b.x >= a.x ? Math.max(a.x, b.x) + 34 : Math.min(a.x, b.x) - 34;
  return [[a.x, a.y], [a.x, lane], [side, lane], [side, top], [b.x, top], [b.x, b.y]];
}
/** 把折线拐角磨圆 */
function sqRoundPath(pts, r) {
  r = r || 10;
  let d = "M " + pts[0][0] + " " + pts[0][1];
  for (let i = 1; i < pts.length - 1; i++) {
    const px = pts[i - 1][0], py = pts[i - 1][1];
    const cx = pts[i][0], cy = pts[i][1];
    const nx = pts[i + 1][0], ny = pts[i + 1][1];
    const l1 = Math.hypot(cx - px, cy - py) || 1;
    const l2 = Math.hypot(nx - cx, ny - cy) || 1;
    const r1 = Math.min(r, l1 / 2), r2 = Math.min(r, l2 / 2);
    const x1 = cx - (cx - px) / l1 * r1, y1 = cy - (cy - py) / l1 * r1;
    const x2 = cx + (nx - cx) / l2 * r2, y2 = cy + (ny - cy) / l2 * r2;
    d += " L " + x1 + " " + y1 + " Q " + cx + " " + cy + " " + x2 + " " + y2;
  }
  const last = pts[pts.length - 1];
  d += " L " + last[0] + " " + last[1];
  return d;
}
function sqPathD(a, b) { return sqRoundPath(sqRoutePoints(a, b), 10); }
function sqRedrawEdges() {
  const g = $("sq-edges-g");
  while (g.firstChild) g.removeChild(g.firstChild);
  // 当前选中的那条线（选中时压暗其它线、并把这条挪到最上层，免得被别的线盖住）
  const selEdge = (sqSel && sqSel.kind === "edge") ? sqGraph.edges.find((x) => sqKey(x) === sqSel.id) : null;
  // 每条线包成一个 <g>：里面先放**透明加宽命中区**（2px 的线缩放后只剩 1px 多，鼠标很难点中），
  // 再放看得见的线。这样整条 14px 宽的带子都能 hover/点击，而且两条线的 z 序不会被插花。
  let selGrp = null;
  for (const e of sqGraph.edges) {
    const a = sqPortPos(e.from, e.port), b = sqPortPos(e.to, "in");
    if (!a || !b) continue;
    const d = sqPathD(a, b);
    const isSel = selEdge === e;
    const grp = document.createElementNS(SQ_NS, "g");
    grp.setAttribute("class", "seqedgegrp" + (isSel ? " selgrp" : ""));
    grp.dataset.key = sqKey(e);
    const hit = document.createElementNS(SQ_NS, "path");
    hit.setAttribute("d", d);
    hit.setAttribute("class", "seqhit");
    const vis = document.createElementNS(SQ_NS, "path");
    vis.setAttribute("d", d);
    let cls = "seqedge";
    if (isSel) cls += " sel";
    else if (selEdge) cls += " dim";
    if (e.port === "err" || e.port === "timeout" || e.port === "false") cls += " warn";
    vis.setAttribute("class", cls);
    grp.appendChild(hit);
    grp.appendChild(vis);
    g.appendChild(grp);
    if (isSel) selGrp = grp;
  }
  if (selGrp) g.appendChild(selGrp);        // appendChild 已有节点 = 挪到最上面（别被其它线盖住）
  if (sqTemp) {
    const p = document.createElementNS(SQ_NS, "path");
    p.setAttribute("d", sqPathD(sqTemp.a, sqTemp.b));
    p.setAttribute("class", "seqedge");
    p.setAttribute("stroke-dasharray", "5 4");
    p.setAttribute("stroke", "hsl(217 92% 74%)");
    g.appendChild(p);
  }
}
/** 节点短标签，例如 "1 步骤"（起点/终点筹码用） */
function sqNodeLabel(n) {
  if (!n) return "?";
  const idx = sqGraph.nodes.filter((x) => x.type === "step").indexOf(n) + 1;
  return (idx ? idx + " " : "") + en(SQ_KINDS[n.type].name);
}
/** 在鼠标附近找端口；缩放后圆点很小，不能只依赖 e.target。 */
function sqPortHitAt(x, y, selector, extraPad = 5) {
  const cv = $("sq-canvas");
  let best = null;
  for (const el of cv.querySelectorAll(selector)) {
    const r = el.getBoundingClientRect();
    const d = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
    const pad = Math.max(10, r.width / 2 + extraPad);
    if (d <= pad && (!best || d < best.d)) {
      best = { el, nodeEl: el.closest(".seqnode"), d };
    }
  }
  return best;
}
function sqClearSnap() {
  document.querySelectorAll(".seqport.snap").forEach((el) => el.classList.remove("snap"));
  sqSnap = null;
}
/** 高亮鼠标附近可用的端口，作为“松手即连接”的可视提示。 */
function sqSetSnap(x, y, selector, excludeNode, extraPad) {
  const hit = sqPortHitAt(x, y, selector, extraPad);
  if (!hit || (excludeNode && hit.nodeEl?.dataset.id === excludeNode)) {
    sqClearSnap();
    return null;
  }
  if (sqSnap?.el !== hit.el) {
    sqClearSnap();
    hit.el.classList.add("snap");
    sqSnap = hit;
  }
  return sqSnap;
}
/** 把某个节点挪到画布正中间（点连线两端的筹码时用） */
function sqCenterOn(id) {
  const n = sqNode(id), cv = $("sq-canvas");
  if (!n || !cv) return;
  sqView.x = cv.clientWidth / 2 - (n.x + 93) * sqView.k;
  sqView.y = cv.clientHeight / 2 - (n.y + 40) * sqView.k;
  sqApplyView();
  sqRedrawEdges();
}
function sqConnLabel(id) {
  const s = String(id == null ? "" : id).trim();
  if (s === "main:all") return en("所有已连接传输页（广播）");
  if (!s || s === "main") return en("⚠ 旧版未编号（需指定）");
  const m = /^main#(\d+)$/.exec(s);
  if (m) {
    const sid = Number(m[1]);
    const t = xferTabs?.manager.getLinkTab(sid);
    if (!t && xferTabs) return `${en("主连接")}#${sid} (${en("已关闭")})`;
    return xferTabs ? xferTabs.formatSlotDisplay(sid) : `${en("主连接")}#${sid}`;
  }
  const c = sqConns.find((x) => String(x.id) === s);
  return c ? ("#" + c.id + " " + c.label) : ("#" + s);
}
/** 这一步用的连接显示名 */
function sqConnText(n) {
  if (n.conn === "local") return "本机命令";
  if (n.conn === "tcp") return "TCP " + (n.host || "?") + ":" + (n.port || "?");
  if (n.conn === "udp") return "UDP " + (n.host || "?") + ":" + (n.port || "?");
  if (n.conn === "serial") return "串口 " + (n.comPort || "?") + " @" + (n.comBaud || 115200);
  if (n.conn === "ssh") return "SSH " + (n.sshUser ? n.sshUser + "@" : "") + (n.sshHost || "?") + ":" + (n.sshPort || 22);
  return sqConnLabel(n.conn);
}

// ---------- 渲染节点 ----------
function sqNodeEl(n) {
  const K = SQ_KINDS[n.type];
  if (!K) return null;
  const selEdge = (sqSel && sqSel.kind === "edge") ? sqGraph.edges.find((x) => sqKey(x) === sqSel.id) : null;
  const linked = !!selEdge && (selEdge.from === n.id || selEdge.to === n.id);
  const el = document.createElement("div");
  el.className = "seqnode " + K.cls + (sqSel && sqSel.kind === "node" && sqSel.id === n.id ? " sel" : "")
    + (linked ? " linked" : "")
    + (sqRunning && sqRunNode === n.id ? " running" : "");
  el.dataset.id = n.id;
  el.style.left = n.x + "px";
  el.style.top = n.y + "px";
  const hd = document.createElement("div");
  hd.className = "nhd";
  const kd = document.createElement("span"); kd.className = "nkind"; kd.textContent = K.name;
  hd.appendChild(kd);
  const seqn = document.createElement("span"); seqn.className = "nseq";
  seqn.textContent = String(sqGraph.nodes.filter((x) => x.type === "step").indexOf(n) + 1) || "";
  if (n.type === "step") hd.appendChild(seqn);
  el.appendChild(hd);
  const body = document.createElement("div");
  body.className = "nbd";
  const add = (label, val) => {
    const d = document.createElement("div");
    d.className = "kv";
    const b = document.createElement("b"); b.textContent = label;
    const s = document.createElement("span"); s.className = "pv"; s.textContent = val;
    d.appendChild(b); d.appendChild(s);
    body.appendChild(d);
  };
  if (n.type === "step") {
    add("连接", sqConnText(n));
    if (n.conn === "local") {
      add("命令", n.cmd || "（空）");
      if (n.expectOut) add("看输出", n.expectOut);
    } else {
      add("发送", (n.hex ? "[HEX] " : "") + (n.payload || "（空）"));
      if (n.wait) add("等", sqExpectLabel(n) + " " + (n.timeout || 0) + "ms");
    }
    if (n.after) add("延时", n.after + "ms");
  } else if (n.type === "delay") { add("延时", (n.ms || 0) + "ms"); }
  else if (n.type === "branch") {
    const how = n.mode === "regex" ? "正则" : n.mode === "nonempty" ? "非空" : "包含";
    add("判断", how); add("值", n.value || "（空）");
  } else { body.textContent = n.type === "start" ? "流程入口" : n.type === "fail" ? "失败结束" : "正常结束"; }
  el.appendChild(body);
  if (K.ins) {
    const i = document.createElement("div");
    i.className = "seqport in"; i.dataset.port = "in";
    el.appendChild(i);
    const into = sqEdgesInto(n.id).length;
    const outN = sqGraph.edges.filter((e) => e.from === n.id).length;
    if (into > 1 || outN > 1 || n.type === "step" || n.type === "delay" || n.type === "branch") {
      const c = document.createElement("span");
      c.className = "ncount";
      c.textContent = (into > 1 ? en("调用 ×") + into : "") +
        (outN > 1 ? (into > 1 ? " · " : "") + en("出线 ×") + outN : "");
      if (c.textContent) hd.insertBefore(c, n.type === "step" ? seqn : null);
    }
  }
  const outs = sqOuts(n);
  outs.forEach((o, idx) => {
    const left = (100 / (outs.length + 1)) * (idx + 1);
    const p = document.createElement("div");
    p.className = "seqport out" + (o[0] === "err" || o[0] === "timeout" ? " warn" : "");
    p.dataset.port = o[0];
    p.style.left = "calc(" + left + "% - 7.5px)";
    el.appendChild(p);
    const lb = document.createElement("div");
    lb.className = "seqport-lb";
    lb.style.left = left + "%";
    lb.textContent = o[1];
    el.appendChild(lb);
  });
  return el;
}
function sqRefreshNode(id) {
  const n = sqNode(id);
  const old = document.querySelector(".seqnode[data-id=\"" + id + "\"]");
  if (n && old) {
    const before = sqGraph.edges.length;
    sqSanitize();
    if (sqGraph.edges.length !== before) {
      sqSave();
      sqRender();
      return;
    }
    old.replaceWith(sqNodeEl(n));
    sqRedrawEdges();
  }
}
function sqRender() {
  const wrap = $("sq-nodes");
  while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
  for (const n of sqGraph.nodes) { const el = sqNodeEl(n); if (el) wrap.appendChild(el); }
  sqApplyView();
  sqRedrawEdges();
  sqRenderCfg();
}

// ---------- 右侧：选中节点/连线的配置 ----------
// 面板是每次"重建"出来的，切语言那次 DOM 扫描扫不到后建的控件；
// 所以重建完补一次 applyLang（只在语言系统就绪之后补，避免初始化时乱套）。
function sqRenderCfg() {
  sqRenderCfgInner();
  // 注意别递归：applyLang 结尾也会重画画布，那时 __langBusy 为真，这里就跳过
  if (window.__langReady && !window.__langBusy) applyLang(LANG);
}
function sqRenderCfgInner() {
  const box = $("sq-node-cfg");
  while (box.firstChild) box.removeChild(box.firstChild);
  if (!sqSel) { box.innerHTML = "<p class=\"hint\">在中间点一下节点或连线，这里改参数。</p>"; return; }
  if (sqSel.kind === "edge") {
    const e = sqGraph.edges.find((x) => sqKey(x) === sqSel.id);
    if (!e) { sqSel = null; return sqRenderCfg(); }
    const from = sqNode(e.from), to = sqNode(e.to);
    if (!from || !to) { sqSel = null; return sqRenderCfg(); }
    const p = document.createElement("p"); p.className = "hint";
    p.textContent = LANG === "en"
      ? "Wire: " + en(SQ_KINDS[from.type].name) + " · " + e.port + " → " + en(SQ_KINDS[to.type].name)
      : "连线：" + SQ_KINDS[from.type].name + " · " + e.port + " → " + SQ_KINDS[to.type].name;
    box.appendChild(p);
    // 两端节点：画布上已经点亮了，这里再列出来，点一下就能选中并居中
    const ends = document.createElement("div"); ends.className = "edgeends";
    const chip = (node, tag) => {
      const b = document.createElement("button");
      b.className = "echip"; b.title = en("点一下选中并居中");
      const t1 = document.createElement("b"); t1.textContent = en(tag);
      const t2 = document.createElement("span"); t2.textContent = sqNodeLabel(node);
      b.appendChild(t1); b.appendChild(t2);
      b.onclick = () => { sqSel = { kind: "node", id: node.id }; sqCenterOn(node.id); sqRender(); };
      return b;
    };
    ends.appendChild(chip(from, "起点"));
    const ar = document.createElement("span"); ar.className = "earrow"; ar.textContent = "→";
    ends.appendChild(ar);
    ends.appendChild(chip(to, "终点"));
    box.appendChild(ends);
    const row = document.createElement("div"); row.className = "btnrow";
    const del = document.createElement("button");
    del.className = "btn danger"; del.textContent = "删除这条线";
    del.onclick = () => sqDeleteEdge(sqSel.id);
    row.appendChild(del);
    box.appendChild(row);
    return;
  }
  const n = sqNode(sqSel.id);
  if (!n) { sqSel = null; return sqRenderCfg(); }
  const K = SQ_KINDS[n.type];
  const t = document.createElement("p");
  t.className = "hint";
  t.textContent = LANG === "en" ? "Node: " + en(K.name) + " (" + n.id + ")" : "节点：" + K.name + "（" + n.id + "）";
  box.appendChild(t);
  const field = (label, el) => {
    const d = document.createElement("div"); d.className = "field";
    const l = document.createElement("label"); l.textContent = label;
    d.appendChild(l); d.appendChild(el); box.appendChild(d);
  };
  const txt = (v, ph, on) => {
    const i = document.createElement("input");
    i.value = v == null ? "" : v; i.placeholder = ph || "";
    i.oninput = () => { on(i.value); sqSave(); sqRefreshNode(n.id); };
    return i;
  };
  const num = (v, on) => {
    const i = document.createElement("input"); i.type = "number"; i.value = v;
    i.oninput = () => { on(Number(i.value) || 0); sqSave(); sqRefreshNode(n.id); };
    return i;
  };
  const chk = (label, val, on) => {
    const c = document.createElement("input"); c.type = "checkbox"; c.checked = !!val;
    c.onchange = () => { on(c.checked); sqSave(); sqRenderCfg(); sqRefreshNode(n.id); };
    const l = document.createElement("label"); l.className = "chk";
    l.appendChild(c); l.appendChild(document.createTextNode(" " + label));
    box.appendChild(l);
    return c;
  };
  if (n.type === "step") {
    // 1) 连接：每步都绑一个明确编号的传输页，或显式广播 / 中控 / 临时连接（移除无标号「主连接」）
    const sel = document.createElement("select");
    const add = (v, t2) => { const o = document.createElement("option"); o.value = v; o.textContent = t2; sel.appendChild(o); };
    const curConn = String(n.conn || "").trim();
    const mainSlots = xferTabs ? xferTabs.listWorkflowSlots() : [{ conn: "main#1", id: 1, label: "" }];
    if (!curConn || curConn === "main") {
      add("main", en("⚠ 旧版「主连接」（未编号，请改选）"));
    }
    for (const s of mainSlots) {
      add(s.conn, s.displayName || (s.label ? `${s.label}#${s.id}` : `${en("主连接")}#${s.id}`));
    }
    if (/^main#\d+$/.test(curConn) && !mainSlots.some((s) => s.conn === curConn)) {
      add(curConn, `${sqConnLabel(curConn)}`);
    }
    add("main:all", en("所有已连接传输页（广播）"));
    for (const c of sqConns) add(String(c.id), "#" + c.id + " " + c.label);
    add("tcp", "临时 TCP（本步指定 IP:端口）");
    add("udp", "临时 UDP（本步指定 IP:端口）");
    add("serial", "临时串口（本步指定 COM 口）");
    add("ssh", "临时 SSH（本步指定主机/账号）");
    add("local", "本机命令（ping 等）");
    sel.value = curConn || "main";
    sel.onchange = () => { n.conn = sel.value; sqSave(); sqRenderCfg(); sqRefreshNode(n.id); };
    field("连接", sel);
    if (!curConn || curConn === "main") {
      const w = document.createElement("p");
      w.className = "hint";
      w.textContent = en("旧版无标号「主连接」在多开模式下已禁用，请改选具体编号或显式广播。");
      box.appendChild(w);
    } else if (curConn === "main:all") {
      const w = document.createElement("p");
      w.className = "hint";
      w.textContent = en("显式广播：执行时向全部已连接的传输页发送，并在日志记录实际投递节点与数量。");
      box.appendChild(w);
    }
    if (n.conn === "serial") {
      const psel = document.createElement("select");
      const opts = Array.from($("ports").options).map((o) => [o.value, o.textContent]).filter((p2) => p2[0]);
      if (!opts.length) opts.push(["", "（没扫到串口）"]);
      for (const pair of opts) { const o = document.createElement("option"); o.value = pair[0]; o.textContent = pair[1]; psel.appendChild(o); }
      if (!n.comPort) n.comPort = opts[0][0];
      psel.value = n.comPort;
      psel.onchange = () => { n.comPort = psel.value; sqSave(); sqRefreshNode(n.id); };
      field("串口", psel);
      const bsel = document.createElement("select");
      for (const b of BAUDS) { const o = document.createElement("option"); o.value = String(b); o.textContent = String(b); bsel.appendChild(o); }
      if (!Array.from(bsel.options).some((o) => Number(o.value) === Number(n.comBaud))) {
        const o = document.createElement("option"); o.value = String(n.comBaud); o.textContent = String(n.comBaud); bsel.appendChild(o);
      }
      bsel.value = String(n.comBaud || 115200);
      bsel.onchange = () => { n.comBaud = Number(bsel.value) || 115200; sqSave(); sqRefreshNode(n.id); };
      field("波特率", bsel);
    }
    if (n.conn === "tcp" || n.conn === "udp") {
      field("目标 IP", txt(n.host, "192.168.1.100", (v) => (n.host = v)));
      field("端口", num(n.port || 0, (v) => (n.port = v)));
      const nsel = document.createElement("select");
      const a0 = document.createElement("option"); a0.value = ""; a0.textContent = "自动 / 全部网卡"; nsel.appendChild(a0);
      for (const it of NET_IFACES) {
        const ip = String(it.IPAddress || "");
        if (!ip) continue;
        const o = document.createElement("option"); o.value = ip; o.textContent = `${it.InterfaceAlias || "网卡"} — ${ip}`; nsel.appendChild(o);
      }
      nsel.value = n.localAddr || "";
      nsel.onchange = () => { n.localAddr = nsel.value; sqSave(); sqRefreshNode(n.id); };
      field("网卡", nsel);
      if (n.conn === "udp") field("本地端口", num(n.localPort || 0, (v) => (n.localPort = v)));
    }
    if (n.conn === "ssh") {
      field("主机", txt(n.sshHost, "192.168.1.10", (v) => (n.sshHost = v)));
      field("端口", num(n.sshPort || 22, (v) => (n.sshPort = v)));
      field("用户名", txt(n.sshUser, "root", (v) => (n.sshUser = v)));
      field("密码", txt(n.sshPass, "留空=密钥/自己敲", (v) => (n.sshPass = v)));
      field("附加参数", txt(n.sshExtra, "-i C:\\keys\\id_ed25519", (v) => (n.sshExtra = v)));
      field("登录取 Prompt 超时(ms)", num(n.sshReady || 6000, (v) => (n.sshReady = v)));
    }
    if (n.conn === "local") {
      field("命令（cmd /C）", txt(n.cmd, "ping -n 1 -w 1000 192.168.1.100", (v) => (n.cmd = v)));
      field("要求输出包含", txt(n.expectOut, "留空=只看退出码 0", (v) => (n.expectOut = v)));
      field("命令超时(ms)", num(n.cmdTimeout || 4000, (v) => (n.cmdTimeout = v)));
    } else {
      field("发送内容", txt(n.payload, n.hex ? "如 a0000028d000" : "要发出去的文本", (v) => (n.payload = v)));
      chk("HEX（内容按十六进制解析）", n.hex, (v) => (n.hex = v));
      chk("发送后等待数据", n.wait, (v) => (n.wait = v));
      if (n.wait) {
        const wm = document.createElement("select");
        for (const pair of [["contains", "包含文本"], ["regex", "正则表达式"],
                            ["mask", "位判断(HEX)"], ["any", "任意数据"]]) {
          const o = document.createElement("option"); o.value = pair[0]; o.textContent = pair[1]; wm.appendChild(o);
        }
        wm.value = n.waitMode || "contains";
        wm.onchange = () => { n.waitMode = wm.value; sqSave(); sqRenderCfg(); sqRefreshNode(n.id); };
        field("期待方式", wm);
        const wmod = n.waitMode || "contains";
        if (wmod === "contains") {
          field("期待文本", txt(n.expect, "留空=收到任意数据就算成功", (v) => (n.expect = v)));
        } else if (wmod === "regex") {
          field("正则表达式", txt(n.expect, "如 ^SVR1 或 Directory", (v) => (n.expect = v)));
          chk("忽略大小写", n.expectIc, (v) => (n.expectIc = v));
        } else if (wmod === "mask") {
          field("期望值(HEX)", txt(n.expect, "如 A0000028D000", (v) => (n.expect = v)));
          field("掩码(HEX)", txt(n.maskMask, "同长度，留空=逐字节比较；如 F00000000000", (v) => (n.maskMask = v)));
          const h2 = document.createElement("p"); h2.className = "hint";
          h2.textContent = "在收到的字节流里找一段，使 (数据 & 掩码) == (期望值 & 掩码)。";
          box.appendChild(h2);
        }
        field("超时(ms)", num(n.timeout || 5000, (v) => (n.timeout = v)));
      }
    }
    field("发送后延时(ms)", num(n.after || 0, (v) => (n.after = v)));
    const p = document.createElement("p"); p.className = "hint";
    p.textContent = n.wait ? "出口：成功 / 失败(发送错) / 超时(等不到)。" : "出口：成功 / 失败。";
    box.appendChild(p);
  } else if (n.type === "delay") {
    field("延时(ms)", num(n.ms || 0, (v) => (n.ms = v)));
  } else if (n.type === "branch") {
    const sel = document.createElement("select");
    for (const pair of [["contains", "包含"], ["regex", "正则匹配"], ["nonempty", "不为空"]]) {
      const o = document.createElement("option"); o.value = pair[0]; o.textContent = pair[1]; sel.appendChild(o);
    }
    sel.value = n.mode || "contains";
    sel.onchange = () => { n.mode = sel.value; sqSave(); sqRenderCfg(); sqRefreshNode(n.id); };
    field("判断方式", sel);
    field("值", txt(n.value, "要匹配的文本 / 正则", (v) => (n.value = v)));
    const p = document.createElement("p"); p.className = "hint";
    p.textContent = "对最近 600 字符的接收内容判断；是 / 否 分别从两个底部圆点引出。";
    box.appendChild(p);
  } else {
    const p = document.createElement("p"); p.className = "hint";
    p.textContent = n.type === "start" ? "流程入口，只能有一个。"
      : n.type === "fail" ? "失败结束（流程以失败收尾）。" : "正常结束。";
    box.appendChild(p);
  }
  if (n.type !== "start") {
    const row = document.createElement("div"); row.className = "btnrow";
    const del = document.createElement("button");
    del.className = "btn danger"; del.textContent = "删除这个节点";
    del.onclick = () => sqDeleteNode(n.id);
    row.appendChild(del);
    box.appendChild(row);
  }
}

function sqRenderConns() {
  const box = $("sq-conns");
  box.innerHTML = "";
  if (!sqConns.length) box.innerHTML = "<span class=\"lb\">（还没有中控连接；用「主连接#N」也可以）</span>";
  sqConns.forEach((c) => {
    const row = document.createElement("div");
    row.className = "connrow";
    row.innerHTML = "<span class=\"cdot\"></span><span class=\"clabel\"></span>";
    row.querySelector(".clabel").textContent = "#" + c.id + " " + c.label;
    const del = document.createElement("button");
    del.className = "btn small"; del.textContent = "断开";
    del.onclick = async () => {
      await invoke("extra_close", { id: c.id }).catch(() => {});
      sqConns = sqConns.filter((x) => x.id !== c.id);
      sqRenderConns(); sqRender();
      sqLog("连接 #" + c.id + " 已断开");
    };
    row.appendChild(del);
    box.appendChild(row);
  });
}

// ---------- 画布交互 ----------
function sqBindCanvas() {
  const cv = $("sq-canvas");
  cv.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = cv.getBoundingClientRect();
    const ui = uiScaleValue();
    const mx = (e.clientX - r.left) / ui, my = (e.clientY - r.top) / ui;
    const k0 = sqView.k;
    const k = Math.min(1.8, Math.max(0.45, k0 * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    sqView.x = mx - (mx - sqView.x) * (k / k0);
    sqView.y = my - (my - sqView.y) * (k / k0);
    sqView.k = k;
    sqApplyView(); sqRedrawEdges();
  }, { passive: false });

  cv.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const port = e.target.closest ? e.target.closest(".seqport.out") : null;
    const nodeEl = e.target.closest ? e.target.closest(".seqnode") : null;
    const pathEl = e.target.closest ? e.target.closest(".seqedgegrp") : null;
    const portHit = (port && nodeEl) ? { el: port, nodeEl } : sqPortHitAt(e.clientX, e.clientY, ".seqport.out");
    if (portHit && portHit.nodeEl) {
      const outPort = portHit.el;
      sqSel = { kind: "node", id: portHit.nodeEl.dataset.id };
      const a = sqPortPos(portHit.nodeEl.dataset.id, outPort.dataset.port);
      sqTemp = { from: portHit.nodeEl.dataset.id, port: outPort.dataset.port, a: a, b: a };
      sqDrag = { mode: "link" };
      cv.classList.add("linking");
      try { cv.setPointerCapture(e.pointerId); } catch (_) {}
      sqRenderCfg();
      e.preventDefault();
      return;
    }
    if (pathEl) {
      sqSel = { kind: "edge", id: pathEl.dataset.key };
      sqRenderCfg(); sqRedrawEdges();
      e.preventDefault();
      return;
    }
    if (nodeEl) {
      const n = sqNode(nodeEl.dataset.id);
      if (!n) return;
      sqSel = { kind: "node", id: n.id };
      const w = sqScreenToWorld(e.clientX, e.clientY);
      sqDrag = { mode: "node", id: n.id, dx: w.x - n.x, dy: w.y - n.y };
      try { cv.setPointerCapture(e.pointerId); } catch (_) {}
      sqRenderCfg(); sqRender();
      e.preventDefault();
      return;
    }
    sqSel = null;
    sqDrag = { mode: "pan", lastX: e.clientX, lastY: e.clientY };
    cv.classList.add("panning");
    try { cv.setPointerCapture(e.pointerId); } catch (_) {}
    sqRenderCfg(); sqRedrawEdges();
  });

  cv.addEventListener("pointermove", (e) => {
    if (!sqDrag) {
      sqSetSnap(e.clientX, e.clientY, ".seqport.out", null, 10);
      return;
    }
    if (sqDrag.mode === "pan") {
      const ui = uiScaleValue();
      sqView.x += (e.clientX - sqDrag.lastX) / ui;
      sqView.y += (e.clientY - sqDrag.lastY) / ui;
      sqDrag.lastX = e.clientX;
      sqDrag.lastY = e.clientY;
      sqApplyView(); sqRedrawEdges();
    } else if (sqDrag.mode === "node") {
      const n = sqNode(sqDrag.id);
      if (!n) return;
      const w = sqScreenToWorld(e.clientX, e.clientY);
      n.x = Math.round(w.x - sqDrag.dx);
      n.y = Math.round(w.y - sqDrag.dy);
      const el = document.querySelector(".seqnode[data-id=\"" + n.id + "\"]");
      if (el) { el.style.left = n.x + "px"; el.style.top = n.y + "px"; }
      sqRedrawEdges();
    } else if (sqDrag.mode === "link" && sqTemp) {
      const snap = sqSetSnap(e.clientX, e.clientY, ".seqport.in", sqTemp.from, 12);
      sqTemp.b = snap
        ? sqPortPos(snap.nodeEl.dataset.id, "in")
        : sqScreenToWorld(e.clientX, e.clientY);
      sqRedrawEdges();
    }
  });

  cv.addEventListener("pointerleave", () => {
    if (!sqDrag) sqClearSnap();
  });

  const endDrag = (e) => {
    cv.classList.remove("panning", "linking");
    if (sqDrag && sqDrag.mode === "link" && sqTemp) {
      const under = document.elementFromPoint(e.clientX, e.clientY);
      const snapped = sqSetSnap(e.clientX, e.clientY, ".seqport.in", sqTemp.from, 12);
      const target = snapped?.nodeEl
        || (under && under.closest ? under.closest(".seqnode") : null)
        || (sqPortHitAt(e.clientX, e.clientY, ".seqport.in") || {}).nodeEl
        || null;
      if (target && target.dataset.id !== sqTemp.from) sqConnect(sqTemp.from, sqTemp.port, target.dataset.id);
    }
    if (sqDrag && sqDrag.mode === "node") sqSave();
    sqDrag = null; sqTemp = null;
    sqClearSnap();
    sqRedrawEdges();
  };
  cv.addEventListener("pointerup", endDrag);
  cv.addEventListener("pointercancel", endDrag);

  cv.addEventListener("dblclick", (e) => {
    if (e.target.closest && e.target.closest(".seqnode")) return;
    const c0 = cv.getBoundingClientRect();
    sqAddNode("step", (e.clientX - c0.left - sqView.x) / sqView.k - 93, (e.clientY - c0.top - sqView.y) / sqView.k - 20);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Delete" && e.key !== "Backspace") return;
    if ($("sq-canvas").closest("[hidden]") || !sqSel) return;
    const ae = document.activeElement;
    if (ae && /INPUT|SELECT|TEXTAREA/.test(ae.tagName)) return;
    if (sqSel.kind === "node") sqDeleteNode(sqSel.id); else sqDeleteEdge(sqSel.id);
    e.preventDefault();
  });
}

// ---------- 运行 ----------
function sqMark(id) {
  sqRunNode = id;
  document.querySelectorAll(".seqnode").forEach((el) => el.classList.toggle("running", sqRunning && el.dataset.id === id));
}
/** 给日志/节点正文用的一行描述 */
function sqExpectLabel(n) {
  const m = n.waitMode || "contains";
  if (m === "any") return en("任意数据");
  if (m === "regex") return en("正则") + " “" + (n.expect || "(空)") + "”";
  if (m === "mask") return en("位判断") + " " + (n.expect || "?") + " & " + (n.maskMask || "FF");
  return n.expect ? "“" + n.expect + "”" : en("任意数据");
}
let sqLastRunResult = "空闲";
async function sqRunGraph() {
  if (sqRunning) return;
  const start = sqGraph.nodes.find((n) => n.type === "start");
  if (!start) return toast("画布上没有「开始」节点");
  sqRunning = true; sqStop = false;
  sqLastRunResult = "完成";
  $("sq-run").disabled = true;
  const stateEl = $("sq-state");
  let stateCtrl = null;
  const applySqState = (s, running = sqRunning) => {
    if (!stateEl) return;
    if (stateEl.textContent !== s) stateEl.textContent = s;
    stateEl.classList.toggle("running", !!running);
  };
  applySqState(en("运行中"), true);
  try {
    if (!sqRunnerMod) sqRunnerMod = await import("./seq-runner.js");
    sqActiveWaiter = sqRunnerMod.createSeqWaiter({ isStopped: () => sqStop });
    stateCtrl = sqRunnerMod.createSeqStateStabilizer({
      delayMs: 120,
      apply: (s) => applySqState(s, sqRunning),
    });
    stateCtrl.set(en("运行中"), true);
    const out = await sqRunnerMod.runSeqGraph({
      graph: sqGraph,
      kinds: SQ_KINDS,
      rx: sqRx,
      invoke,
      lineEnding: () => $("line-ending").value,
      connText: sqConnText,
      expectLabel: sqExpectLabel,
      mark: sqMark,
      log: sqLog,
      setState: (s) => stateCtrl.set(s, false),
      en,
      isStopped: () => sqStop,
      waiter: sqActiveWaiter,
      getMainSlots: () => (xferTabs ? xferTabs.listWorkflowSlots() : []),
    });
    sqLastRunResult = out.result;
  } catch (err) {
    sqLastRunResult = "出错：" + err;
    sqLog("运行出错：" + err, "err");
  } finally {
    stateCtrl?.clear();
    sqActiveWaiter?.abort();
    sqActiveWaiter = null;
    sqRunning = false; sqStop = false;
    $("sq-run").disabled = false;
    applySqState(en("空闲"), false);
    sqMark(null);
  }
}

/** 示例：本机 ping 设备 →(通) TCP 23 发一串 HEX →(有回) 串口发命令 → 结束；
 *          ping 不通 → TCP 服务端口发一帧 HEX → 有回=结束 / 没回=失败结束 */
function sqLoadExample() {
  sqGraph = { nodes: [], edges: [] };
  sqSeq = 1;
  const mk = (type, x, y, cfg) => { const n = sqNewNode(type); n.x = x; n.y = y; Object.assign(n, cfg || {}); sqGraph.nodes.push(n); return n; };
  const start = mk("start", 70, 40);
  const ping = mk("step", 70, 160, { conn: "local", cmd: "ping -n 1 -w 1000 192.168.1.100", cmdTimeout: 4000 });
  const d1 = mk("delay", 330, 250, { ms: 50 });
  const s23 = mk("step", 70, 300, { conn: "tcp", host: "192.168.1.100", port: 23, payload: "48 65 6C 6C 6F 0D 0A", hex: true, wait: true, expect: "", timeout: 3000, after: 200 });
  const sCom = mk("step", 70, 450, { conn: sqDefaultMainConn(), payload: "ls", wait: true, expect: "", timeout: 5000, after: 50 });
  // 服务端口那条路：发一帧自定义 HEX 协议，等设备回一帧
  const sSvc = mk("step", 620, 300, { conn: "tcp", host: "192.168.1.100", port: 6666,
    payload: "53 56 43 31 00 07 00 02 00 00 00 01 C3", hex: true,
    wait: true, expect: "", timeout: 5000, after: 100 });
  const e1 = mk("end", 330, 600);
  const e2 = mk("end", 620, 470);
  const e3 = mk("fail", 880, 470);
  const link = (a, p, b) => sqGraph.edges.push({ from: a.id, port: p, to: b.id });
  link(start, "out", ping);
  link(ping, "ok", d1);
  link(d1, "out", s23);
  link(ping, "err", sSvc);
  link(s23, "ok", sCom);
  link(s23, "err", sSvc);
  link(s23, "timeout", sSvc);
  link(sCom, "ok", e1);
  link(sCom, "timeout", e3);
  link(sCom, "err", e3);
  link(sSvc, "ok", e2);
  link(sSvc, "timeout", e3);
  link(sSvc, "err", e3);
  sqSel = null;
  sqSave(); sqRender(); sqFit();
  sqLog("已载入示例：本机 ping → TCP 23 发一段 HEX → 串口发一条命令；ping 不通走服务端口（6666）发一帧 HEX", "ok");
  toast("示例编排已载入");
}

// ---------- 绑定 ----------
function bindSeq() {
  sqLoadCfg();
  sqEnsureStart();
  fillSelect($("sq-ports"), Array.from($("ports").options).map((o) => [o.value, o.textContent]), $("ports").value);
  fillSelect($("sq-baud"), BAUDS.map((b) => [String(b), String(b)]), String(currentBaud));
  const swMode = () => {
    document.querySelectorAll("[data-sqm]").forEach((e) => { e.hidden = e.dataset.sqm !== $("sq-mode").value; });
  };
  $("sq-mode").onchange = swMode; swMode();
  $("sq-add-conn").onclick = async () => {
    const m = $("sq-mode").value;
    const ep = m === "serial"
      ? { mode: "serial", port: $("sq-ports").value, config: { baud: Number($("sq-baud").value), data_bits: "eight", stop_bits: "one", parity: "none", flow_control: "none" } }
      : { mode: "tcp_client", host: $("sq-host").value.trim(), port: Number($("sq-port").value) };
    try {
      const r = await invoke("extra_open", { endpoint: ep });
      sqConns.push({ id: r.id, label: r.label });
      sqRenderConns(); sqRender();
      sqLog("连接已建立 #" + r.id + " " + r.label);
    } catch (e) { toast("添加连接失败: " + e); }
  };
  const closeSeqPop = (el) => { const d = el?.closest?.("details[data-popover]"); if (d) d.open = false; };
  document.querySelectorAll("[data-add]").forEach((b) => {
    b.onclick = () => { closeSeqPop(b); const s2 = sqFreeSpot(); sqAddNode(b.dataset.add, s2.x, s2.y); };
  });
  $("sq-example").onclick = (e) => { closeSeqPop(e.currentTarget); sqLoadExample(); };
  $("sq-fit").onclick = (e) => { closeSeqPop(e.currentTarget); sqFit(); };
  $("sq-tidy").onclick = (e) => { closeSeqPop(e.currentTarget); sqAutoLayout(); };
  $("sq-run").onclick = sqRunGraph;
  $("sq-stop").onclick = () => { sqRequestStop(); sqLog("收到停止请求"); };
  $("sq-clear-log").onclick = () => { $("sq-log").innerHTML = ""; sqLogNo = 0; };
  $("sq-clear").onclick = () => {
    sqGraph = { nodes: [], edges: [] };
    sqEnsureStart(); sqSel = null; sqSave(); sqRender();
    sqLog("画布已清空");
  };
  $("sq-save").onclick = async () => {
    try {
      const p = await dlgSave({ title: "导出编排", defaultPath: "workflow.json", filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!p) return;
      await writeTextFile(p, JSON.stringify(sqGraph, null, 2));
      toast("已导出到 " + p);
    } catch (e) { toast(String(e)); }
  };
  $("sq-load").onclick = async () => {
    try {
      const p = await dlgOpen({ title: "导入编排", multiple: false, directory: false, filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!p) return;
      const path0 = typeof p === "string" ? p : p.path;
      const txt = new TextDecoder().decode(await readFile(path0));
      const v = JSON.parse(txt);
      if (!Array.isArray(v.nodes)) throw new Error("不是编排文件");
      sqGraph = { nodes: v.nodes, edges: v.edges || [] };
      sqSanitize();
      const mig = sqMigrateLegacyConns();
      sqSel = null; sqSyncSeq();
      sqEnsureStart(); sqSave(); sqRender(); sqFit();
      if (mig.needsAttention > 0) {
        toast(`已导入，但有 ${mig.needsAttention} 个旧版未编号步骤需先指定主连接序号`, true, true);
      } else {
        toast("已导入 " + sqGraph.nodes.length + " 节点 / " + sqGraph.edges.length + " 连线");
      }
    } catch (e) { toast(String(e)); }
  };
  sqBindCanvas();
  sqRenderConns();
  sqRender();
  $("sq-state").textContent = "空闲";
  sqLog("画布就绪：加「步骤」节点，每步绑一个连接；发完可以勾「发送后等待数据」。");
}


/* ── 指令表：可编辑、可持久化 ─────────────────────────────────────────
 * 结构：{ groups: [ { name, items: [ { name, args, desc } ] } ] }
 * 内置的那份（CSHELL_CMDS，标准 Linux 指令）按需懒加载，减少首屏包体；
 * 第一次运行写进 agent/commands.json，之后用户加/改/删都以文件为准。 */
let CMD_TABLE = { groups: [] };

const cmdDefaults = async () => {
  const { CSHELL_CMDS } = await import("./cmds-data.js");
  const groups = [];
  for (const [name, args, desc, grp] of CSHELL_CMDS) {
    let g = groups.find((x) => x.name === grp);
    if (!g) { g = { name: grp, items: [] }; groups.push(g); }
    g.items.push({ name, args, desc });
  }
  return { groups };
};

async function cmdTableLoad() {
  let t = null;
  try { t = await invoke("command_table_get"); } catch (_) { t = null; }
  if (!t || !Array.isArray(t.groups) || !t.groups.length) {
    CMD_TABLE = await cmdDefaults();
    await cmdTableSave();          // 首次运行：把默认指令集落盘
  } else {
    CMD_TABLE = t;
  }
  buildCmdTable();
}

async function cmdTableSave() {
  try { await invoke("command_table_save", { table: CMD_TABLE }); }
  catch (e) { toast(en("指令表保存失败：") + String(e)); }
}

function buildCmdTable() {
  const box = $("cmd-table");
  const kw = ($("cmd-filter").value || "").trim().toLowerCase();
  box.innerHTML = "";
  for (const g of CMD_TABLE.groups) {
    const items = (g.items || []).filter((it) => {
      if (!kw) return true;
      const line = `${it.name} ${it.args || ""}`.toLowerCase();
      return line.includes(kw) || String(it.desc || "").toLowerCase().includes(kw);
    });
    if (!items.length && kw) continue;
    const h = document.createElement("div");
    h.className = "navgroup cmdgrp";
    const gt = document.createElement("span");
    gt.textContent = en(g.name) + `（${(g.items || []).length}）`;
    h.append(gt);
    box.appendChild(h);

    for (const it of items) {
      const row = document.createElement("div");
      row.className = "cmdrow";
      const btn = document.createElement("button");
      btn.className = "cname";
      btn.textContent = it.name;
      btn.title = en("填进输入框");
      btn.onclick = () => {
        $("tx").value = it.args ? `${it.name} ${it.args}` : it.name;
        $("tx").focus();
        toast(en("已填入：") + $("tx").value);
      };
      const d2 = document.createElement("div");
      d2.className = "cdesc";
      const descShow = en(it.desc || "");
      d2.title = [it.args, descShow].filter(Boolean).join(" — ");
      d2.innerHTML = it.args ? `<code>${escapeHtml(it.args)}</code> — ${escapeHtml(descShow)}` : escapeHtml(descShow);
      const go = document.createElement("button");
      go.className = "btn small cgo";
      go.textContent = "▶";
      go.title = en("直接发送");
      go.onclick = async () => {
        if (it.args) {                 // 带参数的不直接发，先填进去让用户改
          $("tx").value = `${it.name} ${it.args}`;
          $("tx").focus();
          toast(en("这条要带参数，已填进输入框"));
          return;
        }
        await sendPayload(it.name, false);
      };
      row.append(btn, d2, go);
      box.appendChild(row);
    }
  }
  if (!box.children.length) box.innerHTML = '<p class="hint">' + en("没匹配的命令") + '</p>';
}

/* ── 指令表编辑器：加组 / 加指令 / 改名 / 删除 / 恢复默认，全在这个弹窗里 ── */
/** 新增一条指令（选组 + 填名字/参数/说明） */
async function cmdEditCommand(presetGroup) {
  if (!CMD_TABLE.groups.length) CMD_TABLE.groups.push({ name: en("自定义"), items: [] });
  const v = await kdForm({
    title: en("新增指令"),
    fields: [
      { id: "group", label: en("指令组"), value: presetGroup || CMD_TABLE.groups[0].name, ph: en("可以填新组名，会自动创建") },
      { id: "name", label: en("名字"), ph: "reboot" },
      { id: "args", label: en("参数模板"), ph: "[-f]" },
      { id: "desc", label: en("说明"), ph: en("这条是干什么的") },
    ],
  });
  if (!v || !v.name.trim()) return false;
  const gname = v.group.trim() || en("自定义");
  let g = CMD_TABLE.groups.find((x) => x.name === gname);
  if (!g) { g = { name: gname, items: [] }; CMD_TABLE.groups.push(g); }
  g.items.push({ name: v.name.trim(), args: v.args.trim(), desc: v.desc.trim() });
  await cmdTableSave(); buildCmdTable();
  toast(en("已加入指令表：") + v.name.trim());
  return true;
}

/** 改一条已有指令 */
async function cmdEditOne(g, it) {
  const v = await kdForm({
    title: en("编辑指令"),
    fields: [
      { id: "name", label: en("名字"), value: it.name },
      { id: "args", label: en("参数模板"), value: it.args || "", ph: "[-l] [dir]" },
      { id: "desc", label: en("说明"), value: it.desc || "", ph: "(optional)" },
    ],
  });
  if (!v) return false;
  it.name = v.name.trim() || it.name;
  it.args = v.args.trim();
  it.desc = v.desc.trim();
  await cmdTableSave(); buildCmdTable();
  return true;
}

/** 主页面那个「✎ 编辑指令表」打开的弹窗：所有增删改都在这儿 */
function cmdOpenEditor() {
  const mask = document.createElement("div");
  mask.className = "kdmodal";
  const box = document.createElement("div");
  box.className = "kdbox wide cmdedit";
  const head = document.createElement("div");
  head.className = "kdttl";
  head.textContent = en("指令表编辑器");
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = en("主页面只管用：点名字填进输入框、▶ 直接发。加 / 改 / 删都在这里做，改完立刻存进 agent/commands.json。");

  const mkBtn = (label, cls, title) => {
    const b = document.createElement("button");
    b.className = "btn small" + (cls ? " " + cls : "");
    b.textContent = label;
    if (title) b.title = title;
    return b;
  };
  const bar = document.createElement("div");
  bar.className = "trow cmdbar";
  const addGrp = mkBtn(en("+ 新增指令组"), "");
  const addCmd = mkBtn(en("+ 新增指令"), "primary");
  const sp = document.createElement("span");
  sp.className = "grow";
  const reset = mkBtn(en("恢复默认"), "danger", en("回到内置的标准 Linux 指令集"));
  const close = mkBtn(en("关闭"), "");
  bar.append(addGrp, addCmd, sp, reset, close);

  const list = document.createElement("div");
  list.className = "cmdlistscroll scrollable";

  // ── 拖动排序（HTML5 DnD）：指令组之间能拖动排顺序，组内的指令也能 ──
  // 只在行首的抓手「⋮⋮」上起拖：整行可拖会和"点名字填进输入框 / 选中代码"打架。
  let drag = null;                      // { kind: "group", g } | { kind: "item", g, it }
  const clearDrop = () => list.querySelectorAll(".dropb,.dropa").forEach((e) => e.classList.remove("dropb", "dropa"));
  const mkGrip = (title, target, onStart) => {
    const el = document.createElement("span");
    el.className = "grip";
    el.textContent = "⋮⋮";
    el.title = title;
    el.draggable = true;
    el.ondragstart = (e) => {
      onStart();
      e.dataTransfer.effectAllowed = "move";
      try { e.dataTransfer.setDragImage(target, 10, 10); } catch (_) { /* 某些环境不给设拖影 */ }
      target.classList.add("dragging");
    };
    el.ondragend = () => { drag = null; target.classList.remove("dragging"); clearDrop(); };
    return el;
  };
  /** 只接"同类"的拖动：拖组时高亮组头，拖指令时只高亮同组的指令行 */
  const dragOver = (e, node, kind, g) => {
    if (!drag || drag.kind !== kind) return;
    if (kind === "item" && drag.g !== g) return;
    e.preventDefault();
    const r = node.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    node.classList.toggle("dropb", !after);
    node.classList.toggle("dropa", after);
  };
  const dropOn = async (e, node, kind, g, it) => {
    if (!drag || drag.kind !== kind) return;
    if (kind === "item" && drag.g !== g) return;
    e.preventDefault();
    const r = node.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    if (kind === "group") {
      const from = CMD_TABLE.groups.indexOf(drag.g);
      if (from < 0 || drag.g === g) { clearDrop(); return; }
      CMD_TABLE.groups.splice(from, 1);
      const to = CMD_TABLE.groups.indexOf(g) + (after ? 1 : 0);
      CMD_TABLE.groups.splice(to, 0, drag.g);
    } else {
      const items = g.items || (g.items = []);
      const from = items.indexOf(drag.it);
      if (from < 0 || drag.it === it) { clearDrop(); return; }
      items.splice(from, 1);
      const to = items.indexOf(it) + (after ? 1 : 0);
      items.splice(to, 0, drag.it);
    }
    drag = null; clearDrop();
    await cmdTableSave(); buildCmdTable(); redraw();
  };

  const closeMask = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => {
    const modals = document.querySelectorAll(".kdmodal");
    if (e.key === "Escape" && modals[modals.length - 1] === mask) {
      e.preventDefault(); e.stopPropagation(); closeMask();
    }
  };
  document.addEventListener("keydown", onKey);
  close.onclick = closeMask;
  mask.onclick = (e) => { if (e.target === mask) closeMask(); };

  const redraw = () => {
    list.innerHTML = "";
    if (!CMD_TABLE.groups.length) {
      list.innerHTML = '<p class="hint">' + en("（空的：点「+ 新增指令组」或者「恢复默认」）") + '</p>';
      return;
    }
    for (const g of CMD_TABLE.groups) {
      const gh = document.createElement("div");
      gh.className = "cmdeditgrp";
      const gt = document.createElement("b");
      gt.textContent = en(g.name);
      const gn = document.createElement("span");
      gn.className = "lb";
      gn.textContent = `${(g.items || []).length} ${en("条")}`;
      const gSp = document.createElement("span");
      gSp.className = "grow";
      const gRen = mkBtn("✎", "", en("改组名"));
      const gDel = mkBtn("✕", "danger", en("删掉这个组（连同组里的指令）"));
      const addHere = mkBtn(en("+ 加一条到本组"), "", en("往这个组里加一条指令"));
      const gGrip = mkGrip(en("拖动排序（整个指令组）"), gh, () => { drag = { kind: "group", g }; });
      gh.ondragover = (e) => dragOver(e, gh, "group", null);
      gh.ondragleave = () => gh.classList.remove("dropb", "dropa");
      gh.ondrop = (e) => dropOn(e, gh, "group", g, null);
      gh.append(gGrip, gt, gn, gSp, addHere, gRen, gDel);
      list.appendChild(gh);
      gRen.onclick = async () => {
        const v = await kdForm({ title: en("改指令组名"), fields: [{ id: "name", label: en("组名"), value: g.name }] });
        if (!v) return;
        g.name = v.name.trim() || g.name;
        await cmdTableSave(); buildCmdTable(); redraw();
      };
      gDel.onclick = async () => {
        if (!(await agConfirm(`${en("删掉指令组")}「${g.name}」${en("连同里面的")} ${(g.items || []).length} ${en("条指令？")}`, en("删除指令组"), true))) return;
        CMD_TABLE.groups = CMD_TABLE.groups.filter((x) => x !== g);
        await cmdTableSave(); buildCmdTable(); redraw();
      };
      addHere.onclick = async () => { if (await cmdEditCommand(g.name)) redraw(); };

      for (const it of g.items || []) {
        const row = document.createElement("div");
        row.className = "cmdrow ed";
        const nm = document.createElement("button");
        nm.className = "cname";
        nm.textContent = it.name;
        nm.title = en("点一下填进输入框并关掉这个弹窗");
        nm.onclick = () => {
          $("tx").value = it.args ? `${it.name} ${it.args}` : it.name;
          $("tx").focus();
          closeMask();
        };
        const d2 = document.createElement("div");
        d2.className = "cdesc";
        d2.innerHTML = it.args
          ? `<code>${escapeHtml(it.args)}</code> — ${escapeHtml(en(it.desc || ""))}`
          : escapeHtml(en(it.desc || ""));
        const ed = mkBtn("✎", "", en("编辑这条指令"));
        ed.onclick = async () => { if (await cmdEditOne(g, it)) redraw(); };
        const del = mkBtn("✕", "danger", en("删掉这条指令"));
        del.onclick = async () => {
          g.items = (g.items || []).filter((x) => x !== it);
          await cmdTableSave(); buildCmdTable(); redraw();
        };
        const grip = mkGrip(en("拖动排序（同一组内）"), row, () => { drag = { kind: "item", g, it }; });
        row.ondragover = (e) => dragOver(e, row, "item", g);
        row.ondragleave = () => row.classList.remove("dropb", "dropa");
        row.ondrop = (e) => dropOn(e, row, "item", g, it);
        row.append(grip, nm, d2, ed, del);
        list.appendChild(row);
      }
      const hr = document.createElement("div");
      hr.className = "cmdedithr";
      list.appendChild(hr);
    }
  };

  addGrp.onclick = async () => {
    const v = await kdForm({ title: en("新增指令组"), fields: [{ id: "name", label: en("组名"), ph: en("例：我的板子专用") }] });
    if (!v || !v.name.trim()) return;
    if (CMD_TABLE.groups.some((x) => x.name === v.name.trim())) return toast(en("这个组已经存在"));
    CMD_TABLE.groups.push({ name: v.name.trim(), items: [] });
    await cmdTableSave(); buildCmdTable(); redraw();
  };
  addCmd.onclick = async () => { if (await cmdEditCommand()) redraw(); };
  reset.onclick = async () => {
    if (!(await agConfirm(en("恢复成内置的标准 Linux 指令集？你自己加的组和指令会丢掉。"), en("恢复默认指令表"), true, en("恢复")))) return;
    CMD_TABLE = await cmdDefaults();
    await cmdTableSave(); buildCmdTable(); redraw();
    toast(en("已恢复默认指令表"));
  };

  box.append(head, hint, bar, list);
  mask.appendChild(box);
  document.body.appendChild(mask);
  redraw();
}

function bindCmdTable() {
  cmdTableLoad();                  // 后端那份为准（没有就写默认）
  $("cmd-filter").oninput = buildCmdTable;
  if ($("cmd-help")) $("cmd-help").onclick = cmdHelp;
  if ($("cmd-edit")) $("cmd-edit").onclick = () => cmdOpenEditor();
}

/** 指令表帮助 */
function cmdHelp() {
  toast([
    en("点名字=填进发送框；▶=直接发（带参数的会先填进去让你补）"),
    en("要加 / 改 / 删就点「✎ 编辑指令表」：组和指令都在那个弹窗里管，组名可以随便起"),
    en("改完立刻存进 agent/commands.json，下次开机还在（「设置 → 本地数据与缓存」里能看到、也能删）"),
    en("弹窗里的「恢复默认」= 回到内置的标准 Linux 指令集"),
  ].join("\n"));
}

// ---------------- 快捷发送：常用命令一键发 ----------------
// 默认给几条最常敲的通用命令；用户可以在右边自己改（存在 localStorage 里）
const QS_DEFAULT = [
  { label: "ls", payload: "ls", hex: false },
  { label: "pwd", payload: "pwd", hex: false },
  { label: "空间", payload: "df -h", hex: false },
  { label: "内存", payload: "free -h", hex: false },
  { label: "时间", payload: "date", hex: false },
  { label: "进程", payload: "ps aux", hex: false },
];
function qsLoad() {
  try {
    const v = JSON.parse(localStorage.getItem("kdock_quick") || "null");
    if (Array.isArray(v) && v.length) return v;
  } catch (_) {}
  return QS_DEFAULT.slice();
}
let qsItems = qsLoad();
function qsSave() { localStorage.setItem("kdock_quick", JSON.stringify(qsItems)); }

async function sendPayload(payload, hex) {
  if (!payload) return;
  const txEntry = beginTxLog(payload);
  try {
    const le = hex ? "none" : $("line-ending").value;
    const ack = await invoke("write_data", { payload, mode: hex ? "hex" : "text", lineEnding: le, slotId: activeMainSlotId() });
    finishTxLog(txEntry, ack);
    if ($("history") && !hex && history[0] !== payload) {
      history.unshift(payload);
      history = history.slice(0, 30);
      refreshHistory();
    }
  } catch (e) {
    cancelTxLog(txEntry);
    toast(String(e), true);
  }
}

function refreshHistory() {
  const sel = $("history");
  if (!sel) return;
  sel.innerHTML = `<option value="">${en("历史记录…")}</option>`;
  history.forEach((h, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = h.length > 60 ? h.slice(0, 60) + "…" : h;
    sel.appendChild(o);
  });
}

/* ── 快捷发送：主页面只管"点一下发"，增 / 改 / 删都在弹窗里（跟指令表一个路子） ── */
function qsCell(cls, text, tip) {
  const e = document.createElement("span");
  e.className = "c " + cls;
  e.textContent = text;
  if (tip) e.title = tip;
  return e;
}
const QS_ICONS = { play: "ni-play", edit: "ni-edit", del: "ni-x" };
function qsActBtn(icon, tip, fn, cls) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "qsic" + (cls ? " " + cls : "");
  const sym = QS_ICONS[icon];
  if (sym) b.innerHTML = `<svg class="qsico" aria-hidden="true"><use href="#${sym}"></use></svg>`;
  else b.textContent = icon;
  b.title = en(tip);
  b.setAttribute("aria-label", b.title);
  b.onclick = (ev) => { ev.stopPropagation(); fn(); };
  return b;
}

/** 一条快捷项的编辑器（新增传 -1，改传下标）：名称 / 内容 / HEX */
async function qsEditEntry(i) {
  const cur = i >= 0 ? qsItems[i] : null;
  const v = await kdForm({
    title: en(cur ? "编辑快捷发送" : "新增快捷发送"),
    okText: en(cur ? "保存" : "添加"),
    fields: [
      { id: "label", label: en("名称"), value: cur ? cur.label || "" : "", ph: en("列表里显示的名字（留空就用内容前几个字）") },
      { id: "payload", label: en("内容"), value: cur ? cur.payload || "" : "", ph: en("文本直接写；HEX 形如 41 54 0D 0A"), mono: true },
      { id: "hex", label: en("HEX"), type: "checkbox", value: !!(cur && cur.hex) },
    ],
  });
  if (!v) return false;
  const payload = String(v.payload == null ? "" : v.payload).trim();
  if (!payload) { toast(en("先填要发送的内容")); return false; }
  const one = { label: String(v.label == null ? "" : v.label).trim() || payload.slice(0, 12), payload, hex: !!v.hex };
  if (i >= 0) { qsItems[i] = one; toast(en("已保存")); }
  else { qsItems.push(one); toast(en("已加入快捷发送")); }
  qsSave();
  qsRender();
  return true;
}

/** 「✎ 编辑」打开的弹窗：整张表都能在这儿增删改（样式借指令表编辑器那套） */
function qsOpenEditor() {
  closeTransientPopovers();
  const mask = document.createElement("div");
  mask.className = "kdmodal";
  const box = document.createElement("div");
  box.className = "kdbox cmdedit";
  box.style.width = "min(620px, 94vw)";
  box.style.maxWidth = "min(620px, 94vw)";
  const head = document.createElement("div");
  head.className = "dlghead";
  const t = document.createElement("div");
  t.className = "kdttl";
  t.textContent = en("快捷发送编辑器");
  const xbtn = document.createElement("button");
  xbtn.type = "button";
  xbtn.className = "dlgclose";
  xbtn.textContent = "×";
  xbtn.title = en("关闭");
  head.append(t, xbtn);
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = en("主页面点一行就直接发出去；加 / 改 / 删都在这里做，改完立刻存到本地。");
  const bar = document.createElement("div");
  bar.className = "trow cmdbar";
  const add = document.createElement("button");
  add.className = "btn small primary";
  add.textContent = en("＋ 新增一条");
  const sp = document.createElement("span");
  sp.className = "grow";
  const close = document.createElement("button");
  close.className = "btn small";
  close.textContent = en("关闭");
  bar.append(add, sp, close);
  const list = document.createElement("div");
  list.className = "cmdlistscroll scrollable";
  const redraw = () => {
    list.innerHTML = "";
    if (!qsItems.length) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = en("（还没有快捷项，点上面「＋ 新增一条」）");
      list.appendChild(p);
      return;
    }
    qsItems.forEach((it, i) => {
      const row = document.createElement("div");
      row.className = "qsrow";
      row.append(qsCell("lab", it.label || it.payload), qsCell("pay", it.payload), qsCell("kind", it.hex ? "HEX" : en("文本")));
      const acts = document.createElement("span");
      acts.className = "acts";
      acts.append(
        qsActBtn("play", "直接发送", () => sendPayload(it.payload, it.hex)),
        qsActBtn("edit", "改这一条", async () => { if (await qsEditEntry(i)) redraw(); }),
        qsActBtn("del", "删除这一条", async () => {
          if (await qsDelItem(i)) redraw();
        }, "del"),
      );
      row.appendChild(acts);
      list.appendChild(row);
    });
  };
  redraw();
  const closeMask = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => {
    const modals = document.querySelectorAll(".kdmodal");
    if (e.key === "Escape" && modals[modals.length - 1] === mask) {
      e.preventDefault(); e.stopPropagation(); closeMask();
    }
  };
  document.addEventListener("keydown", onKey);
  add.onclick = async () => { if (await qsEditEntry(-1)) redraw(); };
  close.onclick = closeMask;
  xbtn.onclick = closeMask;
  mask.onclick = (e) => { if (e.target === mask) closeMask(); };
  box.append(head, hint, bar, list);
  mask.appendChild(box);
  document.body.appendChild(mask);
  if (LANG === "en") langWalk();
}

function qsRender() {
  const box = $("qs-list");
  if (!box) return;
  const q = ($("qs-filter").value || "").trim().toLowerCase();
  const hit = (it) => !q || (it.label + " " + it.payload).toLowerCase().includes(q);
  const shown = qsItems.map((it, i) => ({ it, i })).filter((x) => hit(x.it));
  box.innerHTML = "";
  if (!shown.length) {
    box.appendChild(qsCell("muted", en(qsItems.length ? "没有匹配的条目" : "（还没有快捷项，点上面的「✎ 编辑」加一条）")));
  }
  for (const { it, i } of shown) {
    const row = document.createElement("div");
    row.className = "qsrow";
    row.title = en("点这一行 = 直接发出去");
    row.append(
      qsCell("lab", en(it.label || it.payload)),
      qsCell("pay", it.payload, (it.hex ? "HEX: " : "") + it.payload),
      qsCell("kind", it.hex ? "HEX" : en("文本")),
    );
    const acts = document.createElement("span");
    acts.className = "acts";
    acts.append(
      qsActBtn("play", "直接发送", () => sendPayload(it.payload, it.hex)),
      qsActBtn("edit", "改这一条", () => qsEditEntry(i)),
      qsActBtn("del", "删除这一条", () => { void qsDelItem(i); }, "del"),
    );
    acts.onclick = (e) => e.stopPropagation();
    row.appendChild(acts);
    row.onclick = () => sendPayload(it.payload, it.hex);
    box.appendChild(row);
  }
  if ($("qs-count")) {
    $("qs-count").textContent = q ? shown.length + " / " + qsItems.length : (qsItems.length ? String(qsItems.length) : "");
  }
  if (LANG === "en") langWalk();       // 行是现拼的，英文界面下补翻一次
}
async function qsDelItem(i) {
  const it = qsItems[i];
  if (!it) return false;
  const label = it.label || it.payload || "";
  if (!(await agConfirm(`${en("确定删除快捷发送")}「${label}」？`, en("删除快捷发送"), true, en("删除")))) return false;
  if (qsItems[i] !== it) return false;
  qsItems.splice(i, 1);
  qsSave();
  qsRender();
  return true;
}

function bindQuickSend() {
  qsRender();
  if ($("qs-edit")) $("qs-edit").onclick = () => qsOpenEditor();
  if ($("qs-filter")) $("qs-filter").oninput = () => qsRender();
}

/* ══════════ USB 诊断：设备树 / 描述符 / 热插拔（免驱，不装过滤驱动） ══════════
   SetupAPI 列设备（普通权限即可）；Hub IOCTL 读端口拓扑 + 设备/配置/接口/端点描述符
   （Windows 要求管理员 —— 点「以管理员读取端口」会拉起自己（--usb-dump）读一次再返回）。 */
/** 这个模块沿用 T() 的写法；en 在文件后面才定义，所以这里包一层惰性调用 */
const T = (s) => en(s);
let usbData = null;
let usbBusy = false;
let usbScanErr = "";
let usbSel = null;          // { kind: "port" | "dev", key }
let usbAutoTimer = null;

function openEnvWithQuery(query) {
  showPane("env");
  const inp = $("env-search");
  if (inp) {
    inp.value = query || "";
    envQuery = inp.value;
    envKind = "全部";
    const seg = $("env-kinds");
    if (seg) seg.dataset.built = "";
    envRenderGrid();
  }
}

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

/** Windows 设备问题码（CM_PROB_*）的常见几项 */
const USB_PROBLEM = { 1: "设备未配置", 10: "无法启动", 22: "已停用", 24: "设备未安装", 28: "没有驱动", 31: "驱动加载失败", 43: "驱动故障" };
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
    // 若用户之前通过 UAC「管理员读取」拿到了 Hub 端口拓扑，定期无权限轮询绝不能把 hubs 清空覆盖掉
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
}

/** 设备类型标签：COM / Hub / 蓝牙 / HID / 存储 / 网络 / 调试器 … */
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
/** 右侧设备管理器：串口 / Hub 端口树 / SetupAPI 设备列表 */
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
      row.title = sp.product || sp.port;
      const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = sp.port;
      const id = document.createElement("span"); id.className = "id";
      id.textContent = sp.vid ? sp.vid + ":" + sp.pid : T("非 USB");
      row.append(nm, id);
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
  } else {
    const d = document.createElement("p"); d.className = "hint";
    d.textContent = T("端口拓扑要管理员权限：点上面的「以管理员读取端口」。");
    box.appendChild(d);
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
    row.className = "usbrow" + (sel ? " sel" : "") + (bad ? " problem" : "");
    row.title = d.instance;
    const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = d.name || d.instance;
    const id = document.createElement("span"); id.className = "id";
    id.textContent = (d.vid || "----") + ":" + (d.pid || "----");
    row.append(nm, id);
    const coms = comMap.get((d.vid || "") + ":" + (d.pid || ""));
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
/* ────────── USBPcap 抓包：解析 pcap 里的 USB 传输 ────────── */
let usbCapInit = false;
let usbCapRunning = false;
let usbCapStopTimer = null;
let usbCapSeq = 0;
let usbCapFilter = "";
let usbCapFull = localStorage.getItem("kdock_usb_full_data") === "1";
let usbCapDevices = [];
const usbCapRecords = [];     // 原始记录（保存用）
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

/** 设备下拉：默认选 COM 对应的那个 USB 节点 */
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
  // DOM 只保留最近 2000 行（记录本身保留，用于保存 / 过滤重绘）
  while (box.children.length > 2000) box.firstChild.remove();
  if ($("usb-autoscroll") && $("usb-autoscroll").checked) box.scrollTop = box.scrollHeight;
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
    // 驱动是否加载要看设备节点，不要看系统级“有待重启的更新”：
    // 那个标志与 USBPcap 无关，重启后也可能被别的更新重新种上。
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
    // elevation-required 是正常状态：控制设备存在，但当前进程没提权，
    // 真正开始抓包时会弹一次 UAC。不要把它当成故障拦下来。
    usbCapState("off", d.driverState === "elevation-required"
      ? T("已就绪（开始抓包时会请求管理员权限）")
      : T("已就绪"));
  } catch (e) {
    usbCapState("bad", String(e && e.message ? e.message : e));
    setMonAction("usb-cap-action", T("重试"), () => usbCapInfo());
    if ($("usb-cap-start")) $("usb-cap-start").disabled = true;
  }
}

async function usbCapStart() {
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
}

async function usbCapSave() {
  if (!usbCapRecords.length) return toast(T("还没有数据"));
  const p = await dlgSave({
    defaultPath: "usb-capture.txt",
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
    toast(T("已保存：") + path);
  } catch (e) { toast(String(e)); }
}

/* ────────── 网络抓包（tshark） ────────── */
let monMode = "local";
let netInit = false;
let netSeq = 0;
const netRecords = [];
const NET_MAX = 4000;

function netState(kind, text) {
  const n = $("net-state");
  if (!n) return;
  n.textContent = text || "";
  n.style.color = kind === "on" ? "hsl(var(--success))" : kind === "bad" ? "hsl(var(--destructive))" : "";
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
  const box = $("net-trace");
  if (!box) return;
  box.appendChild(netRow(r));
  while (box.children.length > NET_MAX) box.firstChild.remove();
  if ($("usb-autoscroll") && $("usb-autoscroll").checked) box.scrollTop = box.scrollHeight;
}

function netClear() {
  netRecords.length = 0;
  netSeq = 0;
  const box = $("net-trace");
  if (box) box.textContent = "";
}

function netSave() {
  if (!netRecords.length) return toast(T("还没有数据"));
  dlgSave({ defaultPath: "net-capture.txt", filters: [{ name: T("文本"), extensions: ["txt"] }] }).then(async (p) => {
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
      toast(T("已保存：") + path);
    } catch (e) { toast(String(e)); }
  });
}

async function netInfo() {
  const sel = $("net-iface");
  if (!sel) return;
  setMonAction("net-action", null);
  try {
    const d = await invoke("tshark_info");
    sel.textContent = "";
    if (!d.installed) {
      const o = document.createElement("option"); o.textContent = T("未安装 tshark"); sel.appendChild(o);
      netState("bad", T("未安装 tshark"));
      setMonAction("net-action", T("前往环境配置"), () => openEnvWithQuery("tshark"));
      if ($("net-start")) $("net-start").disabled = true;
      return;
    }
    if (!d.interfaces.length) {
      const o = document.createElement("option"); o.textContent = T("没有网卡"); sel.appendChild(o);
      netState("bad", T("没有网卡"));
      setMonAction("net-action", T("重试"), () => netInfo());
      if ($("net-start")) $("net-start").disabled = true;
      return;
    }
    for (const it of d.interfaces) {
      const o = document.createElement("option");
      o.value = it.device;
      o.textContent = it.name || it.device;
      sel.appendChild(o);
    }
    if ($("net-start")) $("net-start").disabled = false;
    netState("off", T("未抓包"));
  } catch (e) {
    netState("bad", String(e && e.message ? e.message : e));
    setMonAction("net-action", T("重试"), () => netInfo());
    if ($("net-start")) $("net-start").disabled = true;
  }
}

let netRunning = false;
async function netStart() {
  if (netRunning) return;
  const dev = $("net-iface") && $("net-iface").value;
  if (!dev) return toast(T("没有网卡"));
  netRunning = true;
  if ($("net-start")) $("net-start").disabled = true;
  try {
    await invoke("tshark_start", { iface: dev });
    netState("on", T("抓包中"));
  } catch (e) {
    netRunning = false;
    if ($("net-start")) $("net-start").disabled = false;
    netState("bad", String(e && e.message ? e.message : e));
    toast(String(e && e.message ? e.message : e));
  }
}

async function netStop() {
  if (!netRunning) return;
  netRunning = false;
  if ($("net-start")) $("net-start").disabled = false;
  try { await invoke("tshark_stop"); } catch (_) {}
  netState("off", T("未抓包"));
}

function monSetMode(m) {
  monMode = m === "net" ? "net" : "local";
  if ($("usb-local-bar")) $("usb-local-bar").hidden = monMode !== "local";
  if ($("net-bar")) $("net-bar").hidden = monMode !== "net";
  if ($("usb-trace")) $("usb-trace").hidden = monMode !== "local";
  if ($("net-trace")) $("net-trace").hidden = monMode !== "net";
  if (monMode === "net" && !netInit) { netInit = true; netInfo(); }
}

function usbOnShow() {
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

// 便于自测 / 排障：手动触发一次设备管理器与概要重绘
window.__usbRender = () => usbRenderAll();
window.__usbRefresh = () => usbRefresh();
window.__usbTimer = () => usbAutoTimer;

function bindUsb() {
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
  document.querySelectorAll('#mon-mode input').forEach((i) => { i.onchange = () => monSetMode(i.value); });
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
  monSetMode("local");
  listen("usb://cap", (ev) => {
    const list = (ev.payload && ev.payload.records) || [];
    usbCapAddMany(list);
  });
  listen("usb://cap-end", (ev) => {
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
  });
  listen("net://cap", (ev) => {
    const r = ev.payload && ev.payload.record;
    if (r) netAdd(r);
  });
  listen("net://cap-end", () => {
    netRunning = false;
    if ($("net-start")) $("net-start").disabled = false;
    netState("off", T("未抓包"));
  });
}

/* ══════════ 环境配置：驱动 / 工具链 的检测与一键安装 ══════════
   后端（env_setup.rs）负责真干活：扫描（PATH / 注册表 / pnputil / 各盘常见目录）、
   下载（到"下载"文件夹）、解包 / 装 MSI / 跑安装器 / winget / git clone，进度走 env://progress 事件。
   前端只做：列出来、给按钮、把日志和进度画出来。 */
let envData = null;                 // env_scan 的结果
let envKind = "全部";               // 类别过滤
let envQuery = "";                  // 搜索关键词
let envBusy = null;                 // 正在装的组件 id

/** 这一块元素多，抽个建元素的小工具（main.js 其它页是手搓 document.createElement） */
function envEl(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

const envDirPref = () => (localStorage.getItem("kdock_env_dir") || "").trim();
function envSyncDirInputs() {
  const v = envDirPref();
  for (const id of ["env-dir", "env-dir2"]) {
    const e = $(id);
    if (e && document.activeElement !== e) e.value = v;
  }
}
/** 后端（env_setup.rs）的日志是中文的。英文界面下按模式过一遍：整行是拼出来的，查不到字典。
    顺序有讲究：越具体的放前面（"（模拟）会跑 winget…" 要在通用的 "（模拟）…" 之前）。 */
const ENV_LOG_EN = [
  [/^准备安装 (.+)$/, (m) => "Preparing to install " + en(m[1])],
  [/^已存在，直接用：(.+)$/, (m) => "Already there, reusing: " + m[1]],
  [/^开始下载 (.+)$/, (m) => "Starting download " + m[1]],
  [/^下载中 (\d+)%$/, (m) => "Downloading " + m[1] + "%"],
  [/^下载完成：(\d+) MB$/, (m) => "Download finished: " + m[1] + " MB"],
  [/^下载失败[:：]?\s*(.*)$/, (m) => "Download failed" + (m[1] ? ": " + m[1] : "")],
  [/^等待 UAC 授权 \/ 安装中…$/, "Waiting for UAC / installing…"],
  [/^安装中…$/, "Installing…"],
  [/^安装命令已执行$/, "Install command finished"],
  [/^PowerShell 没返回输出（可能被 UAC 拒绝）$/, "PowerShell returned nothing (UAC may have been denied)"],
  [/^不认识的组件：(.+)$/, (m) => "Unknown component: " + m[1]],
  [/^内置驱动：(.+)$/, (m) => "Bundled driver: " + m[1]],
  [/^用了内置驱动：$/, "Used the bundled driver:"],
  [/^已执行：(.+)$/, (m) => "Ran: " + m[1]],
  [/^（模拟）会跑 winget install --id (.+) --silent$/, (m) => "(dry run) would run: winget install --id " + m[1] + " --silent"],
  [/^（模拟）会在 (.+) 里跑 git pull$/, (m) => "(dry run) would run git pull in " + m[1]],
  [/^（模拟）会 git clone (\S+) (\S+)$/, (m) => "(dry run) would git clone " + m[1] + " " + m[2]],
  [/^（模拟）会解压 (.+) → (.+)（strip (\d+) 层）$/, (m) => "(dry run) would unzip " + m[1] + " → " + m[2] + " (strip " + m[3] + " levels)"],
  [/^（模拟）下载到 (.+)，会执行：(.+)$/, (m) => "(dry run) would download to " + m[1] + ", then run: " + m[2]],
  [/^（模拟）会执行 (.+)$/, (m) => "(dry run) would run " + m[1]],
  [/^（模拟）(.+)$/, (m) => "(dry run) " + m[1]],
  [/^已有仓库，执行 git pull$/, "Repo already there — running git pull"],
  [/^git clone 失败（PATH 里有 git 吗？）$/, "git clone failed (is git on PATH?)"],
  [/^已注册驱动 (.+)$/, (m) => "Driver registered " + m[1]],
  [/^注册表 (.+)$/, (m) => "Registry " + m[1]],
  [/^完成$/, "Done"],
  [/^「(.+)」没有直接的自动下载地址（要登录\/授权），请到官网下载安装：(.+)$/,
    (m) => "\u201c" + en(m[1]) + "\u201d has no direct download (needs login / consent) — get it from: " + m[2]],
];
function envLogLine(line) {
  if (LANG !== "en") return line;
  for (const [re, to] of ENV_LOG_EN) {
    const m = line.match(re);
    if (!m) continue;
    return typeof to === "function" ? to(m) : line.replace(re, to);
  }
  return en(line);
}
function envLog(text) {
  const box = $("env-log");
  if (!box) return;
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  for (const l of lines) {
    if (!l.trim() && lines.length > 1) continue;
    box.textContent += `[${new Date().toLocaleTimeString()}] ${envLogLine(l)}\n`;
  }
  box.scrollTop = box.scrollHeight;
}
function envProg(pct, name) {
  const bar = $("env-bar"), nm = $("env-prog-name");
  if (bar) bar.style.width = Math.max(0, Math.min(100, pct)) + "%";
  if (nm && name != null) nm.textContent = en(name);
}

let envScanState = "idle"; // "idle" | "scanning" | "ready" | "error"
let envScanErr = "";

function envSyncRequiredBtn() {
  const btn = $("env-fix-required");
  if (!btn) return;
  if (envScanState === "scanning" || envScanState === "idle") {
    btn.disabled = true;
    btn.classList.remove("primary");
    btn.textContent = en(envScanState === "scanning" ? "正在扫描本机…" : "尚未扫描");
    return;
  }
  if (envScanState === "error") {
    btn.disabled = false;
    btn.classList.remove("primary");
    btn.textContent = en("重新扫描");
    return;
  }
  const all = (envData && envData.items) || [];
  const miss = all.filter((x) => x.required && !x.installed);
  const autoMiss = miss.filter((x) => x.autoInstall);
  if (!miss.length) {
    btn.disabled = true;
    btn.classList.remove("primary");
    btn.textContent = en("必需项已就绪");
  } else if (autoMiss.length) {
    btn.disabled = false;
    btn.classList.add("primary");
    btn.textContent = `${en("安装必需项")} (${autoMiss.length})`;
  } else {
    btn.disabled = false;
    btn.classList.remove("primary");
    btn.textContent = `${en("查看缺失必需项")} (${miss.length})`;
  }
}

async function envRefresh(force) {
  const box = $("env-grid");
  if (!box) return;
  envSyncDirInputs();
  if (!envData || force) {
    envScanState = "scanning";
    envScanErr = "";
    envSyncRequiredBtn();
    envRenderFirst();
    if (!envData) { box.textContent = ""; box.appendChild(envEl("p", "hint", en("正在扫描本机…"))); }
    try {
      envData = await invoke("env_scan", { force: !!force, dir: envDirPref() || null });
      envScanState = "ready";
    } catch (e) {
      envScanState = "error";
      envScanErr = String(e);
      envSyncRequiredBtn();
      envRenderFirst();
      box.textContent = "";
      const empty = envEl("div", "envempty");
      empty.appendChild(envEl("p", "hint", en("扫描失败：") + envScanErr));
      const retry = envEl("button", "btn small primary", en("重新扫描"));
      retry.onclick = () => envRefresh(true);
      empty.appendChild(retry);
      box.appendChild(empty);
      return;
    }
  } else {
    envScanState = "ready";
  }
  envSyncRequiredBtn();
  envRenderGrid();
  envRenderFirst();
}

function envRenderGrid() {
  const box = $("env-grid");
  if (!box || !envData) return;
  const all = envData.items || [];
  const onlyMissing = $("env-only-missing") && $("env-only-missing").checked;
  const kinds = ["全部", ...new Set(all.map((x) => x.kind))];
  const seg = $("env-kinds");
  const wantKey = LANG + "|" + kinds.join("|");      // 语言也要算进 key：切语言时标签得重画
  if (seg && seg.dataset.built !== wantKey) {
    seg.dataset.built = wantKey;
    seg.textContent = "";
    for (const k of kinds) {
      const label = envEl("label");
      const inp = document.createElement("input");
      inp.type = "radio"; inp.name = "env-kind"; inp.value = k;
      inp.checked = k === envKind;
      inp.onchange = () => { envKind = k; envRenderGrid(); };
      label.appendChild(inp);
      label.appendChild(document.createTextNode(" " + en(k)));
      seg.appendChild(label);
    }
  }
  const tokens = envQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matchQuery = (x) => {
    if (!tokens.length) return true;
    const hay = [x.id, x.name, en(x.name), x.desc, en(x.desc), x.kind, en(x.kind), x.path, x.detail]
      .filter(Boolean).join(" ").toLowerCase();
    return tokens.every((tk) => hay.includes(tk));
  };
  const baseMatched = all.filter((x) => (!onlyMissing || !x.installed || x.outdated) && matchQuery(x));
  const items = baseMatched.filter((x) => envKind === "全部" || x.kind === envKind);
  if ($("env-sum")) {
    const ok = all.filter((x) => x.installed).length;
    const bad = all.filter((x) => !x.installed).length;
    const up = all.filter((x) => x.outdated).length;
    const qNote = tokens.length ? en(" · 匹配 ") + items.length : "";
    $("env-sum").textContent = en("已装 ") + ok + "/" + all.length +
      (bad ? en(" · 未装 ") + bad : "") + (up ? en(" · 可更新 ") + up : "") + qNote;
  }
  if ($("env-hint-line")) {
    const miss = (envData.missingRequired || []).map((k) => {
      const it = all.find((x) => x.id === k);
      return en(it ? it.name : k);
    });
    $("env-hint-line").textContent = miss.length ? en("缺必需项：") + miss.join("、") : en("必需项已就绪");
  }
  box.textContent = "";
  if (!items.length) {
    const empty = envEl("div", "envempty");
    empty.appendChild(envEl("p", "hint", en("没有符合条件的组件")));
    if (tokens.length && envKind !== "全部" && baseMatched.length) {
      const btnAll = envEl("button", "btn small", `${en("在全部类别中查看")} (${baseMatched.length})`);
      btnAll.onclick = () => {
        envKind = "全部";
        if (seg) seg.dataset.built = "";
        envRenderGrid();
      };
      empty.appendChild(btnAll);
    }
    box.appendChild(empty);
    return;
  }
  for (const it of items) {
    const card = envEl("div", "envcard" + (it.installed ? (it.outdated ? "" : " ok") : " bad"));
    const top = envEl("div", "ktop");
    top.appendChild(envEl("span", "kname", en(it.name)));
    const issue = it.installed && !!it.warning;
    top.appendChild(envEl("span", "kbadge" + (it.installed ? (it.outdated || issue ? " warn" : " ok") : ""),
      it.installed
        ? (issue
          ? (it.detected && !it.driverReady ? en("检测到设备") + " · " + en(it.warning) : en("已装") + " · " + en(it.warning))
          : (it.outdated ? en("可更新") : (it.version ? "v" + it.version : en("已装"))))
        : en("未安装")));
    top.appendChild(envEl("span", "kbadge kind", en(it.kind)));
    card.appendChild(top);
    card.appendChild(envEl("div", "kmeta", it.path || envLogLine(it.detail || "")));
    card.appendChild(envEl("div", "kdesc", en(it.desc)));
    const acts = envEl("div", "kacts");
    if (it.autoInstall) {
      const installedCheck = it.id === "usbpcap" && it.installed;
      const b = envEl("button", "btn small" + (it.installed && !it.warning ? "" : " primary"),
        en(installedCheck ? "检查状态" : (it.warning ? "修复 / 重装" : (it.installed ? "更新 / 重装" : "一键安装"))));
      b.onclick = () => envInstall(it.id);
      acts.appendChild(b);
    } else {
      const b = envEl("button", "btn small", en("打开官网"));
      b.title = en("需在官网下载安装包，放入内置驱动目录后可本地安装。");
      b.onclick = () => openExternal(it.url);
      acts.appendChild(b);
      const b2 = envEl("button", "btn small", en("从本地包安装"));
      b2.title = en("将安装包放入 <exe 同目录>\\drivers\\<组件id>\\ 后点击安装");
      b2.onclick = () => envInstall(it.id);
      acts.appendChild(b2);
    }
    if (it.path) {
      const b3 = envEl("button", "btn small", en("定位"));
      b3.onclick = () => invoke("open_folder", { path: String(it.path).replace(/[\\/][^\\/]*$/, "") }).catch(() => {});
      acts.appendChild(b3);
    }
    card.appendChild(acts);
    box.appendChild(card);
  }
  if (LANG === "en") langWalk();
  syncParamStrip();
}

function envRenderFirst() {
  const box = $("env-first");
  if (!box) return;
  box.textContent = "";
  const row = (k, v, cls) => {
    const d = envEl("div", "row");
    d.appendChild(envEl("span", "k", k));
    d.appendChild(envEl("span", "v" + (cls ? " " + cls : ""), v));
    box.appendChild(d);
  };
  if (envScanState === "scanning" || (envScanState === "idle" && !envData)) {
    row(en("状态"), en(envScanState === "scanning" ? "正在扫描本机…" : "尚未扫描"), "");
    return;
  }
  if (envScanState === "error" && !envData) {
    row(en("状态"), en("扫描失败"), "err");
    return;
  }
  if (!envData) return;
  const all = envData.items || [];
  const miss = all.filter((x) => x.required && !x.installed);
  const up = all.filter((x) => x.outdated);
  row(en("必需项"), miss.length ? miss.map((x) => en(x.name)).join("、") : en("已就绪"), miss.length ? "err" : "");
  row(en("可更新"), up.length ? up.map((x) => en(x.name) + " " + x.version + " → " + (x.minVersion || "")).join("、") : en("无"), "");
  row(en("上次扫描"), new Date().toLocaleTimeString(), "");
}

/** 装 / 更新一项。opts.throw = 出错时抛出（agent 走这条路，好让它知道失败原因）；
    返回值是给 agent 看的文本小结（界面上的日志/进度照旧画）。 */
async function envInstall(id, opts) {
  if (envBusy) {
    const m = en("先等这个装完：") + envBusy;
    toast(m);
    if (opts && opts.throw) throw new Error(m);
    return null;
  }
  const it = envData && (envData.items || []).find((x) => x.id === id);
  const dry = localStorage.getItem("kdock_env_dry") === "1";
  envBusy = id;
  envProg(2, it ? en(it.name) : id);
  envLog(`=== ${en("开始")} ${it ? en(it.name) : id}${dry ? en("（模拟，不真装）") : ""} ===`);
  try {
    const log = await invoke("env_install", {
      id,
      dir: (opts && opts.dir) || envDirPref() || null,
      dry,
      // USBPcap 永远先检测；只有“未安装”时后端才允许真正拉起安装器。
      force: id !== "usbpcap" && !!(it && it.installed && !it.warning),
    });
    if (log) envLog(String(log));
    const rebootRequired = String(log || "").includes("KDOCK_REBOOT_REQUIRED");
    envLog(en("完成，重新扫描…"));
    envData = null;
    await envRefresh(true);
    const all = (envData && envData.items) || [];
    const miss = (envData && envData.missingRequired) || [];
    const now = all.find((x) => x.id === id);
    const driverStillPending = !!it && /驱动/.test(String(it.kind || "")) && (!now || !now.installed);
    const wchPending = id === "wchlink" && now && !now.driverReady;
    if (rebootRequired) {
      const msg = en("驱动安装已完成，但 Windows 需要完整重启后才能加载。") + "\n" +
        en("请使用开始菜单的「重启」；不要关机后再开机，因为快速启动可能不会重新加载驱动。");
      envLog(msg);
      toast(en("驱动已安装，请完整重启 Windows"));
      agDialog({ title: en("需要重启"), text: msg, okText: en("知道了") });
    } else if (wchPending) {
      const msg = now.detected
        ? en("检测到 WCH-Link，但调试接口仍未就绪。请先拔插一次设备，再点「刷新同步」；不需要为此重启 Windows。")
        : (now.warning === "未检测到设备"
          ? en("WCH 官方驱动已注册，但当前没有检测到调试器。请接上或重新插拔 WCH-Link，再点「刷新同步」。")
          : en("WCH-Link 调试驱动尚未就绪。请检查 UAC 是否允许安装，完成后重新扫描；不需要为此重启 Windows。"));
      envLog(msg);
      toast(en("WCH-Link 状态需要确认"));
      agDialog({ title: en("WCH-Link 驱动"), text: msg, okText: en("知道了") });
    } else if (driverStillPending) {
      const msg = en("驱动安装已完成，但 Windows 需要完整重启后才能加载。") + "\n" +
        en("请使用开始菜单的「重启」；不要关机后再开机，因为快速启动可能不会重新加载驱动。");
      envLog(msg);
      toast(en("驱动已安装，请完整重启 Windows"));
      agDialog({ title: en("需要重启"), text: msg, okText: en("知道了") });
    }
    return `${it ? it.name : id}：${log ? String(log) : "ok"}\n` +
      `重扫：已装 ${all.filter((x) => x.installed).length}/${all.length}；` +
      (miss.length ? `仍缺必需项 ${miss.join(", ")}` : "必需项齐了");
  } catch (e) {
    envLog(en("失败：") + String(e));
    toast(String(e));
    if (opts && opts.throw) throw new Error(String(e));
    return null;
  } finally {
    envBusy = null;
    envProg(0, "");
  }
}

/** 首次运行：缺必需驱动就提示一次（只提示，不自动装；用户点了「去看看」才进环境配置页） */
async function envFirstRunCheck() {
  if (localStorage.getItem("kdock_env_skip") === "1") return;
  try {
    const d = await invoke("env_scan", { dir: envDirPref() || null });
    if (!envData) envData = d;
    if (d.missingRequired && d.missingRequired.length) {
      const names = d.missingRequired.map((k) => {
        const it = (d.items || []).find((x) => x.id === k);
        return en(it ? it.name : k);
      }).join("、");
      const msg = en("环境检查：缺少必需组件：") + names + (LANG === "en" ? ".\n" : "。\n") +
        en("现在去「环境配置」一键安装？（需要提权的会弹一次 UAC）");
      agDialog({ title: en("环境配置"), text: msg, okText: en("去看看") }).then((r) => {
        if (r.ok) showPane("env");
        else localStorage.setItem("kdock_env_skip", "1");    // 以后不再啰嗦
      });
    } else if (d.outdated && d.outdated.length) {
      toast(en("有 ") + d.outdated.length + en(" 个组件可以更新（环境配置页）"));
    }
  } catch (_) {}
}

async function __envRuntimeRefresh() {
  const el = $("env-rt-state");
  if (!el) return null;
  try {
    const s = await invoke("runtime_analyzer_status");
    el.textContent = s.installed ? en("已就绪") : en("未准备");
    el.className = "rtbadge " + (s.installed ? "ok" : "bad");
    el.title = s.path || en("点击「准备 / 更新分析器」");
    if ($("env-rt-open")) $("env-rt-open").disabled = !s.installed;
    return s;
  } catch (e) {
    el.textContent = en("检测失败");
    el.className = "rtbadge bad";
    el.title = String(e);
    return null;
  }
}
async function __envRuntimePrepare() {
  const btn = $("env-rt-prepare"), state = $("env-rt-state");
  if (!btn) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = en("准备中…（首次需下载 ~500 MB）");
  if (state) { state.textContent = en("准备中…"); state.className = "rtbadge warn"; }
  envLog(en("开始准备固件运行结构分析器。KDock 会自带 Python 3.13，不使用系统 Python。"));
  try {
    const r = await invoke("runtime_prepare");
    envLog(r.message || "分析器已准备完成");
    envLog("完成后可以在「运行结构」页选择 ELF/BIN 并直接分析。");
    await __envRuntimeRefresh();
  } catch (e) {
    envLog("分析器准备失败：" + String(e));
    toast(String(e));
    if (state) { state.textContent = "准备失败"; state.className = "rtbadge bad"; }
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}
function __envRuntimeBind() {
  const b = $("env-rt-prepare");
  if (b) b.onclick = __envRuntimePrepare;
  const o = $("env-rt-open");
  if (o) o.onclick = async () => {
    const s = await __envRuntimeRefresh();
    if (s && s.path) invoke("open_folder", { path: s.path.replace(/[\\/][^\\/]*$/, "") }).catch(() => {});
  };
  __envRuntimeRefresh();
}
function bindEnv() {
  envSyncDirInputs();
  const setDir = (v) => { localStorage.setItem("kdock_env_dir", v || ""); envSyncDirInputs(); };
  if ($("env-scan")) $("env-scan").onclick = async () => { envLog(en("开始扫描本机…")); await envRefresh(true); envLog(en("扫描完成")); };
  if ($("env-fix-required")) $("env-fix-required").onclick = async () => {
    if (envScanState === "error") { await envRefresh(true); return; }
    const miss = (envData ? envData.items || [] : []).filter((x) => x.required && !x.installed);
    const autoMiss = miss.filter((x) => x.autoInstall);
    if (!autoMiss.length) {
      if (miss.length && $("env-only-missing")) {
        $("env-only-missing").checked = true;
        envKind = "全部";
        const seg = $("env-kinds");
        if (seg) seg.dataset.built = "";
        envRenderGrid();
      }
      return toast(en("无自动安装的必需项，请通过对应卡片的官网链接下载安装"));
    }
    for (const m of autoMiss) await envInstall(m.id);
  };
  for (const [btn, inp] of [["env-dir-pick", "env-dir"], ["env-dir-pick2", "env-dir2"]]) {
    if ($(btn)) $(btn).onclick = async () => {
      const p = await dlgOpen({ directory: true, multiple: false, title: en("选一个统一的安装位置") });
      const dir = typeof p === "string" ? p : (p && p.path);
      if (dir) setDir(dir);
    };
  }
  for (const id of ["env-dir", "env-dir2"]) if ($(id)) $(id).onchange = (e) => setDir(e.target.value.trim());
  if ($("env-only-missing")) $("env-only-missing").onchange = () => envRenderGrid();
  const envSearch = $("env-search");
  if (envSearch) {
    envSearch.oninput = () => { envQuery = envSearch.value; envRenderGrid(); };
    envSearch.onkeydown = (e) => {
      if (e.key === "Escape" && envSearch.value) {
        e.preventDefault();
        envSearch.value = "";
        envQuery = "";
        envRenderGrid();
      }
    };
  }
  // 后端装东西时的进度：下载百分比 / 解包 / 装驱动 / git clone
  __envRuntimeBind();
  listen("env://progress", (ev) => {
    const p = ev.payload || {};
    if (p.pct != null) envProg(p.pct, p.text || "");
    if (p.text) envLog(p.text);
  });
  // 切语言时这一页是运行时画的，得自己重画一遍
  window.kdockOnLang(() => {
    __envRuntimeBind();
    envSyncRequiredBtn();
    if (envData) { envRenderGrid(); envRenderFirst(); }
    else envRenderFirst();
  });
  envSyncRequiredBtn();
  envRefresh();
}

// ---------------- 全局错误兜底：出错别白屏、也别悄悄不干活 ----------------
let errbarTimer = null;
function bindErrorBanner() {
  const el = $("errbar");
  const hide = () => {
    if (errbarTimer) { clearTimeout(errbarTimer); errbarTimer = null; }
    if (el) { el.hidden = true; el.textContent = ""; }
  };
  if (el) el.onclick = hide;
  const show = (msg) => {
    const clean = String(msg || "").replace(/^(?:Error:\s*)+/i, "").trim() || String(msg || "");
    if (!el) return;
    el.textContent = en("出错了：") + clean;
    el.hidden = false;
    el.title = clean;
    if (errbarTimer) clearTimeout(errbarTimer);
    errbarTimer = setTimeout(hide, 9000);
  };
  window.addEventListener("error", (e) => show(e.message || String(e.error || e)));
  window.addEventListener("unhandledrejection", (e) => show(String((e.reason && e.reason.message) || e.reason)));
}

// ---------------- 左右分栏可拖动 ----------------
/** 只保留**最小**限制：左中右各自不能被拖到 min 以下；除此之外不封顶（能一直拉大），
 *  上限只由"另外两栏还得留出自己的最小宽度"算出来 —— 不再有写死的 max。 */
function bindOneGutter(id, cssVar, storeKey, min, otherVar, otherMin, centerMin, fromLeft) {
  const root = document.documentElement;
  /** 窄窗（≤1180px）里参数区被挪到第二行、不再占横向空间 —— 网格轨道从 5 条变 3 条。
   *  判错了会怎样：继续减掉参数区的 min，左栏能拉的上限就被算小一大截（900px 窗口只剩 220px，
   *  而窄窗的默认宽度就是 260px，一拖反而变窄），而且媒体查询里写的是 --left-w，JS 写的是
   *  --nav-w，两边对不上 —— 干脆拖了没反应。 */
  const stacked = () => {
    const sp = document.querySelector(".split");
    if (!sp) return false;
    return getComputedStyle(sp).gridTemplateColumns.trim().split(/\s+/).length <= 3;
  };
  const maxFor = () => {
    const sp = document.querySelector(".split");
    const cs = sp ? getComputedStyle(sp) : null;
    const total = sp
      ? sp.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)
      : window.innerWidth;
    const other = parseInt(cs ? cs.getPropertyValue(otherVar) : "") || otherMin;
    const reserve = stacked() ? 0 : Math.max(other, otherMin);   // 并排时才需要给另一栏留位置
    // 别忘了中间那条分隔条自己也有宽度，漏掉它中间栏就会差几个像素被压到 min 以下
    const gutter = el ? el.getBoundingClientRect().width : 0;
    return Math.max(min, Math.floor(total - reserve - gutter - centerMin));
  };
  const el = $(id);
  const saved = Number(localStorage.getItem(storeKey) || 0);
  if (saved >= min) root.style.setProperty(cssVar, Math.min(saved, maxFor()) + "px");
  if (!el) return;
  let dragging = false;
  const onMove = (e) => {
    if (!dragging) return;
    const raw = fromLeft ? e.clientX - 10 : window.innerWidth - e.clientX - 10;
    const w = Math.max(min, Math.min(maxFor(), raw));
    root.style.setProperty(cssVar, Math.round(w) + "px");
  };
  const stop = () => {
    if (!dragging) return;
    dragging = false;
    const v = parseInt(getComputedStyle(root).getPropertyValue(cssVar)) || min;
    localStorage.setItem(storeKey, String(v));
    document.body.style.cursor = "";
  };
  el.addEventListener("pointerdown", (e) => {
    dragging = true;
    document.body.style.cursor = "col-resize";
    e.preventDefault();
  });
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", stop);
  el.addEventListener("dblclick", () => {
    root.style.removeProperty(cssVar);
    localStorage.removeItem(storeKey);
  });
}

function bindGutter() {
  // (id, cssVar, storeKey, min, 另一侧的 cssVar, 另一侧 min, 中间栏 min, 从左边拖)
  bindOneGutter("gutter", "--nav-w", "kdock_nav_w", 96, "--param-w", 260, 420, true);
  bindOneGutter("gutter-r", "--param-w", "kdock_param_w", 260, "--nav-w", 96, 420, false);
}

// ---------------- 工具选项：关闭到托盘 / 开机自启 ----------------
async function bindToolOptions() {
  const trayOn = localStorage.getItem("kdock_tray") === "1";
  $("opt-tray").checked = trayOn;
  try { await invoke("set_close_to_tray", { v: trayOn }); } catch (_) {}
  $("opt-tray").onchange = async () => {
    const on = $("opt-tray").checked;
    localStorage.setItem("kdock_tray", on ? "1" : "0");
    try {
      await invoke("set_close_to_tray", { v: on });
      toast(on ? "已开启关闭到托盘（托盘图标右键可退出）" : "关闭窗口即退出");
    } catch (e) { toast(String(e)); }
  };

  const rcOn = localStorage.getItem("kdock_reconnect") !== "0";
  $("opt-reconnect").checked = rcOn;
  try { await invoke("set_auto_reconnect", { v: rcOn }); } catch (_) {}
  $("opt-reconnect").onchange = async () => {
    const on = $("opt-reconnect").checked;
    localStorage.setItem("kdock_reconnect", on ? "1" : "0");
    try { await invoke("set_auto_reconnect", { v: on }); toast(on ? "已开启断线自动重连" : "已关闭断线自动重连"); }
    catch (e) { toast(String(e)); }
  };

  if ($("opt-ascii-default")) {
    $("opt-ascii-default").checked = getGlobalAsciiDefault();
    syncAsciiScopeLabels();
    $("opt-ascii-default").onchange = () => {
      setGlobalAsciiDefault($("opt-ascii-default").checked);
    };
  }

  try {
    const { isEnabled, enable, disable } = await import("@tauri-apps/plugin-autostart");
    $("opt-autostart").checked = await isEnabled();
    $("opt-autostart").onchange = async () => {
      const want = $("opt-autostart").checked;
      try {
        if (want) await enable(); else await disable();
        toast(want ? "已设置开机自启" : "已关闭开机自启");
      } catch (e) {
        toast("自启设置失败: " + e);
        $("opt-autostart").checked = !want;
      }
    };
  } catch (e) {
    $("opt-autostart").disabled = true;
    $("opt-autostart").title = "自启插件不可用: " + e;
  }
}

// ---------------- 外观：Theme Studio（主题画廊 + 动态氛围 + 自定义背景图） ----------------
const THEME_STUDIO_KEY = "kdock_theme_studio";
function normalizeThemeStudioFast(raw) {
  const lt = localStorage.getItem("kdock_theme") || "dark", ls = localStorage.getItem("kdock_scheme") || "ocean";
  const base = {
    scene: normalizeScene(raw?.scene),
    mode: lt === "light" || lt === "auto" ? lt : "dark",
    darkPreset: TS_LEGACY_DARK[ls] || "obsidian", lightPreset: TS_LEGACY_LIGHT[ls] || "porcelain",
    accent: "", accentHex: "#38bdf8", atmosphere: "aurora", atmIntensity: 68, glass: 46, glassBlur: 12, terminalTheme: "follow",
    bg: { enabled: false, source: "file", file: "", folder: "", order: "random", intervalMin: 0, scope: "window", opacity: 55, blur: 0, dim: 10, fit: "cover", anchor: "center", lastImage: "" },
  };
  if (!raw || typeof raw !== "object") return base;
  const merged = { ...base, ...raw, scene: base.scene, bg: { ...base.bg, ...(raw.bg && typeof raw.bg === "object" ? raw.bg : {}) } };
  if (raw.glassBlur == null && typeof raw.glass === "number") {
    merged.glassBlur = Math.round((Math.max(0, Math.min(100, raw.glass)) / 100) * 16);
  }
  return merged;
}

let themeStudioState = normalizeThemeStudioFast(null);
let themeStudioApi = null, themeStudioPromise = null, themeStudioStarted = false;

const themeIsLight = () =>
  document.documentElement.dataset.resolvedTheme === "light" ||
  document.documentElement.dataset.theme === "light" ||
  (document.documentElement.dataset.theme === "auto" && matchMedia("(prefers-color-scheme: light)").matches);

function applyThemeStudioFast(st, persistLocal = false) {
  themeStudioState = normalizeThemeStudioFast(st);
  const view = effectiveTheme(themeStudioState);
  const { scene } = view;
  const root = document.documentElement, r = root.style;
  if (scene.id) root.dataset.scene = scene.id;
  else delete root.dataset.scene;
  root.toggleAttribute("data-falling-leaves", scene.id === "autumn" && scene.leaves && scene.opacity > 0);
  r.setProperty("--scene-opacity", String(scene.opacity / 100));
  const resolvedLight = view.mode === "light" ||
    (view.mode === "auto" && matchMedia("(prefers-color-scheme: light)").matches);
  root.dataset.theme = view.mode;
  root.dataset.resolvedTheme = resolvedLight ? "light" : "dark";
  root.dataset.preset = resolvedLight ? view.lightPreset : view.darkPreset;
  root.dataset.atm = view.atmosphere;
  root.dataset.termTheme = view.terminalTheme;
  root.dataset.bgScope = view.bg.scope;
  const hasBackdrop = view.atmosphere !== "none" || view.bg.enabled;
  const glassVal = Math.max(0, Math.min(100, Number(view.glass) || 0));
  const blurVal = Math.max(0, Math.min(24, Math.round(Number(view.glassBlur ?? 10) || 0)));
  root.dataset.glass = scene.id || (glassVal > 0 && hasBackdrop) ? "1" : "0";
  const g = glassVal / 100;
  r.setProperty("--atm-intensity", String((themeStudioState.atmIntensity || 68) / 100));
  // 面板通透度（0% 实心 → 100% 晶透玻璃）与磨砂模糊度（0px–24px）解耦控制，并联动饱和度增强玻璃质感
  r.setProperty("--glass-chrome", `${Math.round(98 - g * 80)}%`);
  r.setProperty("--glass-surf", `${Math.round(96 - g * 84)}%`);
  r.setProperty("--glass-work", `${Math.round(96 - g * 88)}%`);
  r.setProperty("--glass-card", `${Math.round(96 - g * 84)}%`);
  r.setProperty("--glass-content", `${Math.round(96 - g * 90)}%`);
  r.setProperty("--glass-input", `${Math.round(96 - g * 60)}%`);
  r.setProperty("--glass-input-focus", `${Math.round(98 - g * 46)}%`);
  r.setProperty("--glass-modal", `${Math.round(96 - g * 44)}%`);
  r.setProperty("--glass-blur", `${glassVal > 0 ? blurVal : 0}px`);
  r.setProperty("--glass-sat", (1 + g * 0.75).toFixed(2));
  r.setProperty("--glass-edge-a", (0.06 + g * 0.16).toFixed(2));
  const v = accentToken(view, resolvedLight);
  if (v) {
    r.setProperty("--primary", v); r.setProperty("--ring", v);
    r.setProperty("--primary-foreground", foreground(v));
  } else {
    r.removeProperty("--primary"); r.removeProperty("--ring"); r.removeProperty("--primary-foreground");
  }
  if (persistLocal) {
    try { localStorage.setItem(THEME_STUDIO_KEY, JSON.stringify(themeStudioState)); localStorage.setItem("kdock_theme", themeStudioState.mode); } catch (_) {}
  }
}

function ensureThemeStudio() {
  if (themeStudioApi) return Promise.resolve(themeStudioApi);
  if (!themeStudioPromise) {
    themeStudioPromise = import("./theme-studio.js").then(({ createThemeStudio, sanitizeThemeStudio }) => {
      themeStudioState = sanitizeThemeStudio(themeStudioState);
      themeStudioApi = createThemeStudio({
        invoke, dlgOpen, toast, en, getLang: () => LANG, onPersist: () => uiPrefsSave(),
        applyCoreTheme: (next) => applyThemeStudioFast(next, true),
        getState: () => themeStudioState,
        setState: (next) => {
          themeStudioState = sanitizeThemeStudio(next);
          try { localStorage.setItem(THEME_STUDIO_KEY, JSON.stringify(themeStudioState)); localStorage.setItem("kdock_theme", themeStudioState.mode); } catch (_) {}
        },
      });
      return themeStudioApi;
    });
  }
  return themeStudioPromise;
}

function syncThemeStudioRuntimeIfNeeded(onStartup = false) {
  const a = themeStudioState.atmosphere;
  if (!(a === "nebula" || a === "matrix" || a === "circadian" || themeStudioState.bg.enabled || themeStudioApi)) return;
  const firstStart = onStartup && !themeStudioStarted;
  if (onStartup) themeStudioStarted = true;
  void ensureThemeStudio().then((api) => api.syncRuntime({ onStartup: firstStart }));
}

function applyScheme(id) {
  localStorage.setItem("kdock_scheme", id);
  applyThemeStudioFast({ ...themeStudioState, darkPreset: TS_LEGACY_DARK[id] || themeStudioState.darkPreset, lightPreset: TS_LEGACY_LIGHT[id] || themeStudioState.lightPreset }, true);
  themeStudioApi?.refreshUi(); uiPrefsSave();
}
function applyTheme(mode) {
  const { scene } = themeStudioState;
  applyThemeStudioFast({ ...themeStudioState, scene: { ...scene, id: "" }, mode: mode === "light" || mode === "auto" ? mode : "dark" }, true);
  if (scene.id) syncThemeStudioRuntimeIfNeeded();
  else themeStudioApi?.syncRuntime({ skipBgReload: true });
  uiPrefsSave();
}
function applyThemeStudioExternal(raw) { applyThemeStudioFast(raw, true); syncThemeStudioRuntimeIfNeeded(true); }

// ── 字号 / 放大 / 字体 ─────────────────────────────────────────────
// 字号是 UI 逻辑尺寸的一档，放大倍数是第二档；两者相乘后写到 #ui-root 的 zoom，
// 所以控件、文字、间距和布局会一起变化，而不是只改字号。
const UI_FONT_STEPS = [["small", "小", 0.9], ["normal", "标准", 1.0], ["large", "大", 1.12], ["xlarge", "特大", 1.25]];
const UI_ZOOM_STEPS = [["0.8", "80%"], ["0.9", "90%"], ["1", "100%"], ["1.1", "110%"], ["1.25", "125%"], ["1.4", "140%"], ["1.6", "160%"]];
const UI_FONTS = [
  ["system", "系统默认", ""],
  ["segoe", "Segoe UI", '"Segoe UI Variable", "Segoe UI"'],
  ["yahei", "微软雅黑", '"Microsoft YaHei UI", "Microsoft YaHei"'],
  ["misans", "MiSans", '"MiSans", "MiSans VF", "MiSans Normal"'],
  ["harmony", "HarmonyOS Sans SC", '"HarmonyOS Sans SC", "HarmonyOS Sans"'],
  ["pingfang", "PingFang SC", '"PingFang SC", "PingFang TC"'],
  ["noto", "思源黑体 / Noto", '"Noto Sans SC", "Source Han Sans SC", "HarmonyOS Sans SC"'],
  ["sourcehan", "Source Han Sans SC", '"Source Han Sans SC", "Source Han Sans CN"'],
  ["dengxian", "等线 DengXian", '"DengXian", "DengXian Light"'],
  ["simhei", "黑体 SimHei", '"SimHei"'],
  ["kaiti", "楷体 KaiTi", '"KaiTi", "STKaiti"'],
  ["lxgw", "霞鹜文楷 LXGW WenKai", '"LXGW WenKai", "LXGW WenKai Screen", "霞鹜文楷"'],
  ["inter", "Inter / 系统无衬线", 'Inter, "Segoe UI Variable", system-ui'],
  ["custom", "自定义字体…", ""],
];
const UI_FONT_CUSTOM = "custom:";
function sanitizeUiFontName(value) {
  return String(value || "")
    .replace(/[\u0000-\u001f"'`;{}<>\\]/g, "")
    .trim()
    .slice(0, 80);
}
function uiFontSelection(raw = localStorage.getItem("kdock_ui_font") || "system") {
  const value = String(raw || "system");
  if (value.startsWith(UI_FONT_CUSTOM)) {
    return { id: "custom", custom: sanitizeUiFontName(value.slice(UI_FONT_CUSTOM.length)) };
  }
  const preset = UI_FONTS.find((x) => x[0] === value);
  if (preset) return { id: preset[0], custom: "" };
  return { id: "custom", custom: sanitizeUiFontName(value) };
}
function uiFontStack(selection = uiFontSelection()) {
  if (selection.id === "custom") {
    return selection.custom ? `"${selection.custom}"` : "";
  }
  return (UI_FONTS.find((x) => x[0] === selection.id) || UI_FONTS[0])[2];
}
function paintUiFontPreview(stack) {
  const preview = $("ui-font-preview");
  if (!preview) return;
  preview.style.fontFamily = stack ? `${stack}, var(--font-ui)` : "var(--font-ui)";
}
function uiScaleValue() {
  const f = (UI_FONT_STEPS.find((x) => x[0] === (localStorage.getItem("kdock_font_scale") || "normal")) || UI_FONT_STEPS[1])[2];
  const z = Number(localStorage.getItem("kdock_ui_zoom") || "1") || 1;
  return Math.min(3, Math.max(0.5, Math.round(f * z * 1000) / 1000));
}
function applyUiScale() {
  const scale = uiScaleValue();
  const root = document.documentElement;
  // 用 CSS zoom 缩放整个工作台，而不是 WebView2 的页面 zoom：后者在当前 WebView2 版本里
  // 返回成功但不会改变布局。container query 会按缩放后的逻辑宽度触发响应式断点。
  root.style.setProperty("--ui-scale", String(scale));
  root.style.setProperty("--app-vw", (window.innerWidth / scale / 100) + "px");
  root.style.setProperty("--app-vh", (window.innerHeight / scale / 100) + "px");
  root.dataset.uiScale = scale.toFixed(3);
  const selection = uiFontSelection();
  const fam = uiFontStack(selection);
  if (fam) root.style.setProperty("--ui-font", `${fam}, var(--font-ui)`);
  else root.style.removeProperty("--ui-font");
  paintUiFontPreview(fam);
  syncParamStrip();
}
function refreshUiFontOptions() {
  const fm = $("ui-font");
  if (!fm) return;
  fillSelect(fm, UI_FONTS.map((x) => [x[0], en(x[1])]), uiFontSelection().id);
  syncUiScaleControls();
}
function syncUiScaleControls() {
  const set = (id, v) => { const s = $(id); if (s && v != null) s.value = String(v); };
  set("ui-font-scale", localStorage.getItem("kdock_font_scale") || "normal");
  set("ui-zoom", String(Number(localStorage.getItem("kdock_ui_zoom") || "1")));
  const selection = uiFontSelection();
  set("ui-font", selection.id);
  const custom = $("ui-font-custom");
  if (custom) {
    custom.hidden = selection.id !== "custom";
    custom.value = selection.custom;
  }
  paintUiFontPreview(uiFontStack(selection));
  if (agNetip) {
    set("netip-retry", agNetip.retryCount);
    set("netip-debounce", agNetip.debounceMs);
  }
}
function bindUiScale() {
  const fs = $("ui-font-scale"), zm = $("ui-zoom"), fm = $("ui-font");
  if (fs) {
    fillSelect(fs, UI_FONT_STEPS.map((x) => [x[0], x[1]]), localStorage.getItem("kdock_font_scale") || "normal");
    fs.onchange = () => { localStorage.setItem("kdock_font_scale", fs.value); applyUiScale(); uiPrefsSave(); };
  }
  if (zm) {
    fillSelect(zm, UI_ZOOM_STEPS.map((x) => [x[0], x[1]]), String(Number(localStorage.getItem("kdock_ui_zoom") || "1")));
    zm.onchange = () => { localStorage.setItem("kdock_ui_zoom", zm.value); applyUiScale(); uiPrefsSave(); };
  }
  if (fm) {
    refreshUiFontOptions();
    const custom = $("ui-font-custom");
    const commitCustom = (silent) => {
      const name = sanitizeUiFontName(custom ? custom.value : "");
      if (custom && custom.value !== name) custom.value = name;
      localStorage.setItem("kdock_ui_font_custom", name);
      localStorage.setItem("kdock_ui_font", UI_FONT_CUSTOM + name);
      applyUiScale();
      if (!silent) uiPrefsSave();
    };
    fm.onchange = () => {
      if (fm.value === "custom") {
        const name = localStorage.getItem("kdock_ui_font_custom") || "";
        localStorage.setItem("kdock_ui_font", UI_FONT_CUSTOM + name);
        if (custom) {
          custom.hidden = false;
          custom.value = name;
          custom.focus();
        }
        applyUiScale();
        uiPrefsSave();
      } else {
        localStorage.setItem("kdock_ui_font", fm.value);
        if (custom) custom.hidden = true;
        applyUiScale();
        uiPrefsSave();
      }
    };
    if (custom) {
      let customTimer = null;
      custom.oninput = () => {
        clearTimeout(customTimer);
        commitCustom(true);
        customTimer = setTimeout(() => uiPrefsSave(), 350);
      };
      custom.onchange = () => commitCustom(false);
      custom.onkeydown = (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          commitCustom(false);
        }
      };
    }
    const reset = $("ui-font-reset");
    if (reset) reset.onclick = () => {
      localStorage.setItem("kdock_ui_font", "system");
      fm.value = "system";
      if (custom) custom.hidden = true;
      applyUiScale();
      uiPrefsSave();
    };
  }
  syncUiScaleControls();
  applyUiScale();
  // 换显示器 / 改系统缩放到 WebView 会重排：把用户那份再下发一次，保证是"叠加"而不是被顶掉
  let t = 0;
  window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(applyUiScale, 200); });
}

function bindTheme() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(THEME_STUDIO_KEY) || "null"); } catch (_) {}
  applyThemeStudioFast(saved, false);
  tbSyncTheme();
  matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if ((themeStudioState.mode || "dark") === "auto") {
      applyThemeStudioFast(themeStudioState, false);
      themeStudioApi?.syncRuntime({ skipBgReload: true });
    }
  });
  bindUiScale();
}

/* ── 界面偏好与传输页配置落盘（后端 app_data/ui-prefs.json + localStorage） ── */
let prefsStore = null;
let prefsMod = null;
function getGlobalAsciiDefault() {
  return localStorage.getItem("kdock_ascii_default") === "1";
}
function syncAsciiScopeLabels() {
  const sel = $("ascii-scope");
  if (!sel) return;
  const gOn = getGlobalAsciiDefault();
  const followOpt = sel.querySelector('option[value="follow"]');
  if (followOpt) followOpt.textContent = en(gOn ? "跟随全局（开）" : "跟随全局（关）");
  const customOpt = sel.querySelector('option[value="custom"]');
  if (customOpt) customOpt.textContent = en("自定义（此连接）");
}
function applyMountedAsciiState(on, slotId = activeMainSlotId()) {
  asciiMode = !!on;
  if ($("ascii-mode")) $("ascii-mode").checked = asciiMode;
  $("rx")?.classList.toggle("typing", asciiMode);
  if ($("rx-hint")) $("rx-hint").hidden = !asciiMode;
  void invoke("set_ascii_mode", { enabled: asciiMode, slotId }).catch(() => {});
  if (asciiMode && !termRenderer) {
    void ensureTerminalKeys().then(() => { if (asciiMode) redrawRx(true); });
  }
  redrawRx(true);
}
function setGlobalAsciiDefault(on, { followCurrentTab = false, silent = false } = {}) {
  const next = !!on;
  try { localStorage.setItem("kdock_ascii_default", next ? "1" : "0"); } catch (_) {}
  if ($("opt-ascii-default")) $("opt-ascii-default").checked = next;
  syncAsciiScopeLabels();
  if (followCurrentTab && $("ascii-scope")) {
    $("ascii-scope").value = "follow";
    saveTransferPrefs();
  }
  xferTabs?.syncGlobalAsciiDefault(next);
  uiPrefsSave();
  if (!silent) {
    void notify({
      level: "info",
      title: "ASCII",
      message: en(next ? "全局默认 ASCII 交互已开启" : "全局默认 ASCII 交互已关闭"),
      duration: 2400,
      dedupeKey: "xfer-ascii-global",
    });
  }
}
function uiPrefsSave() { prefsStore?.save(); }
function saveTransferPrefs() {
  xferTabs?.saveCurrentPrefs();
  prefsStore?.saveTransfer();
}
async function uiPrefsLoad() {
  prefsMod = await import("./transfer-prefs.js");
  prefsStore = prefsMod.createPrefsStore({
    invoke,
    getLang: () => LANG,
    getBaud: () => currentBaud,
    uiFontCustomPrefix: UI_FONT_CUSTOM,
    sanitizeUiFontName,
    applyTheme,
    applyScheme,
    applyThemeStudio: applyThemeStudioExternal,
    applyLang,
    applyUiScale,
    syncUiScaleControls,
    applyAsciiDefault: (on) => {
      if ($("opt-ascii-default")) $("opt-ascii-default").checked = !!on;
      syncAsciiScopeLabels();
    },
  });
  await prefsStore.load();
  syncThemeStudioRuntimeIfNeeded(true);
}
async function initTransferTabs() {
  const { createTransferTabsBridge } = await import("./transfer-tabs.js");
  if (!prefsMod) prefsMod = await import("./transfer-prefs.js");
  xferTabs = await createTransferTabsBridge({
    invoke,
    prefsMod,
    en,
    maxRx: MAX_RX,
    getBaud: () => currentBaud,
    getMode: () => mode,
    getRxMode: () => rxMode,
    fmtTs,
    decodeEntry: displayEntryText,
    applyHooks: () => ({
      switchMode,
      setBaud: (v) => { currentBaud = v; },
      setRxMode: (v) => { rxMode = v; },
      setShowNo: (on) => logNoSet(on, true),
      setEncoding: (v) => { encMode = v; gbkCache.clear(); },
      setRxOnly: (on) => { rxOnly = on; },
      redrawRx,
    }),
    captureRuntime: () => ({
      rxBuffer, rxPending, tailEntry, rxEntryNo, clearFenceMs: rxClearAfter, history,
      txDraft: $("tx") ? $("tx").value : "",
      sshPassDraft: $("ssh-pass") ? $("ssh-pass").value : "",
      rxPaused, asciiMode,
    }),
    restoreRuntime: (tab) => {
      stopLoop(); stopReplay();
      if (rxTimer !== null) { clearTimeout(rxTimer); rxTimer = null; }
      if (rxRaf !== null) { cancelAnimationFrame(rxRaf); rxRaf = null; }
      rxDirty = false;
      rxBuffer = tab.rxBuffer || (tab.rxBuffer = []);
      rxPending = tab.rxPending || (tab.rxPending = []);
      tailEntry = tab.tailEntry || null;
      rxEntryNo = tab.rxEntryNo || rxBuffer.length;
      rxClearAfter = tab.clearFenceMs || 0;
      history = tab.history || (tab.history = []);
      rxPaused = !!tab.rxPaused;
      asciiMode = !!tab.asciiMode;
      outLogPath = "";
      termRenderer?.reset();
      refreshHistory();
      redrawRx(true);
      liveChartApi?.refreshSources();
    },
    ensureMissingPort: ensureMissingPortOption,
    onPathChange: (_, ch) => { if (ch) outLogPath = ""; outHeadRefresh(); },
    onRefreshStats: refreshStats,
    getGlobalAsciiDefault,
    onApplyMountedAscii: applyMountedAsciiState,
    onSyncAscii: (on, id) => {
      void invoke("set_ascii_mode", { enabled: !!on, slotId: id }).catch(() => {});
      if (on && id === activeMainSlotId() && !termRenderer) {
        void ensureTerminalKeys().then(() => { if (asciiMode) redrawRx(true); });
      }
    },
    onSyncFraming: (save) => { void rxFramingSync(save); },
    onUiPrefsSave: uiPrefsSave,
    onNamesChanged: () => { sqRender(); liveChartApi?.refreshSources(); void refreshStats(); },
  });
  prefsMod.bindTransferPrefListeners(saveTransferPrefs, document);
  window.__xferTabs = xferTabs;
}

// ---------------- 内嵌调试（GDB/MI + GDB Server） ----------------
// 前端负责：把 gdb 的 MI 输出解成人看的文本、认领面板查询的应答、记住路径与参数。
// 后端只负责起进程和转发（见 src-tauri/src/debug.rs）。
const miPairs = (s, key) => {
  const out = [];
  const re = new RegExp(key + "=\\{([^}]*)\\}", "g");
  let m;
  while ((m = re.exec(s))) {
    const o = {};
    const re2 = /([a-zA-Z_-]+)="((?:[^"\\]|\\.)*)"/g;
    let x;
    while ((x = re2.exec(m[1]))) o[x[1]] = x[2].replace(/\\(.)/g, "$1");
    out.push(o);
  }
  return out;
};
// MI 里还有一类结果是没有逐项 key 的数组：
//   variables=[{name="a",value="1"},…] / register-values=[{number="0",value="0x…"},…]
// （真机验过：J-Link + arm-none-eabi-gdb 就是这么回的，所以这两种必须单独解）
const miArray = (s, key) => {
  const i = s.indexOf(key + "=[");
  if (i < 0) return [];
  const inner = s.slice(i + key.length + 2).split("]")[0];
  const out = [];
  const re = /\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(inner))) {
    const o = {};
    const re2 = /([a-zA-Z_-]+)="((?:[^"\\]|\\.)*)"/g;
    let x;
    while ((x = re2.exec(m[1]))) o[x[1]] = x[2].replace(/\\(.)/g, "$1");
    out.push(o);
  }
  return out;
};
// register-names=["r0","r1",…]：纯字符串数组
const miNames = (s, key) => {
  const i = s.indexOf(key + "=[");
  if (i < 0) return [];
  return s.slice(i + key.length + 2).split("]")[0].split(",").map((x) => x.trim().replace(/^"|"$/g, ""));
};
let dbgRegNames = [];
const dbgRows = (box, rows, fmt) => {
  const el = $(box);
  if (!el) return;
  el.innerHTML = rows.length
    ? rows.map((r) => `<div class="r">${fmt(r)}</div>`).join("")
    : '<div class="none">（空）</div>';
};
function dbgPrint(text) {
  const o = $("dbg-out");
  if (!o) return;
  o.textContent += text;
  o.scrollTop = o.scrollHeight;
}
function bindDebug() {
  if (!$("dbg-out")) return;
  const saved = (k, d) => localStorage.getItem("kdock_dbg_" + k) || d || "";
  const wire = (id, key) => {
    const el = $(id);
    if (!el) return;
    el.value = saved(key, el.value);
    el.oninput = () => localStorage.setItem("kdock_dbg_" + key, el.value);
  };
  [["dbg-gdb-path", "gdb-path"], ["dbg-gdb-args", "gdb-args"], ["dbg-server-prog", "server-prog"],
   ["dbg-server-args", "server-args"], ["dbg-elf", "elf"]].forEach(([id, k]) => wire(id, k));
  const send = (line) => invoke("debug_gdb_cmd", { line }).catch((e) => dbgPrint(`\n[kdock] ${e}\n`));
  const args = (v) => (v || "").match(/"[^"]*"|\S+/g)?.map((x) => x.replace(/^"|"$/g, "")) || [];
  let dbgStarted = false;
  const DBG_CTRL_IDS = ["dbg-cont", "dbg-halt", "dbg-step", "dbg-next", "dbg-finish", "dbg-reset",
    "dbg-load", "dbg-refresh", "dbg-send", "dbg-bkpt-add", "dbg-gdb-stop"];
  const paintState = (running) => {
    const el = $("dbg-state");
    if (el) {
      el.textContent = !dbgStarted ? en("未启动") : (running ? en("运行中…") : en("已停下"));
      el.className = "dot" + (dbgStarted && running ? " ok" : "");
    }
    for (const id of DBG_CTRL_IDS) if ($(id)) $(id).disabled = !dbgStarted;
  };
  const refreshAll = () => {
    if (!dbgRegNames.length) send("-data-list-register-names");
    ["-stack-list-frames", "-stack-list-variables --simple-values", "-data-list-register-values x", "-break-list"]
      .forEach((mi) => send(mi));
  };
  const onGdb = (raw) => {
    const m = /^([~@&])"(.*)"$/.exec(raw);
    if (m) { dbgPrint(m[2].replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\")); return; }
    if (raw.startsWith("*running")) { dbgStarted = true; paintState(true); return; }
    if (raw.startsWith("*stopped")) {
      dbgStarted = true;
      paintState(false);
      if ($("dbg-auto") && $("dbg-auto").checked) setTimeout(refreshAll, 120);
      return;
    }
    if (raw.startsWith("^done")) {
      if (!dbgStarted) { dbgStarted = true; paintState(false); }
      if (raw.includes("stack=[")) {
        const rows = miPairs(raw, "frame");
        dbgRows("dbg-stack", rows, (r) => `<span class="k">#${escapeHtml(r.level || "?")}</span><span class="v">${escapeHtml(r.func || "?")} ${escapeHtml(r.addr || "")} ${r.file ? escapeHtml(r.file + ":" + (r.line || "")) : ""}</span>`);
      }
      if (raw.includes("bkpt=")) {
        const rows = miPairs(raw, "bkpt");
        dbgRows("dbg-bkpt", rows, (r) => `<span class="k">${escapeHtml(r.number)}</span><span class="v">${r.enabled === "n" ? "（停用）" : ""}${escapeHtml(r.func || r.addr || "")} ${r.file ? escapeHtml(r.file + ":" + (r.line || "")) : ""} · ${escapeHtml(r.times || 0)} 次</span>`);
      }
      if (raw.includes("variables=[")) {
        const rows = miArray(raw, "variables");
        dbgRows("dbg-vars", rows, (r) => `<span class="k">${escapeHtml(r.name)}</span><span class="v">${escapeHtml(r.value || r.type || "")}</span>`);
      }
      if (raw.includes("register-names=[")) {
        dbgRegNames = miNames(raw, "register-names");
      }
      if (raw.includes("register-values=[")) {
        const rows = miArray(raw, "register-values");
        dbgRows("dbg-regs", rows, (r) => {
          const n = dbgRegNames[Number(r.number)];
          return `<span class="k">${escapeHtml(n || "#" + r.number)}</span><span class="v">${escapeHtml(r.value || "")}</span>`;
        });
      }
      return;
    }
    if (raw.startsWith("^error")) { dbgPrint(`\n[kdock] gdb 报错：${raw.slice(6).trim()}\n`); return; }
    dbgPrint(raw + "\n");
  };
  window.__dbgOnGdb = onGdb;
  paintState(false);

  if ($("dbg-gdb-start")) $("dbg-gdb-start").onclick = async () => {
    try {
      await invoke("debug_gdb_start", { path: $("dbg-gdb-path").value.trim(), args: args($("dbg-gdb-args").value), cwd: "" });
      dbgStarted = true;
      paintState(false);
    } catch (e) { dbgPrint(`\n[kdock] ${e}\n`); }
  };
  if ($("dbg-gdb-stop")) $("dbg-gdb-stop").onclick = async () => {
    await invoke("debug_gdb_stop").catch(() => {});
    dbgStarted = false;
    paintState(false);
  };
  if ($("dbg-server-start")) $("dbg-server-start").onclick = async () => {
    try { await invoke("debug_server_start", { program: $("dbg-server-prog").value.trim(), args: args($("dbg-server-args").value), cwd: "" }); }
    catch (e) { dbgPrint(`\n[kdock] ${e}\n`); }
  };
  if ($("dbg-server-stop")) $("dbg-server-stop").onclick = () => invoke("debug_server_stop").catch(() => {});
  if ($("dbg-elf-pick")) $("dbg-elf-pick").onclick = async () => {
    try {
      const p = await dlgOpen({ title: "选择 ELF / axf", multiple: false, directory: false,
        filters: [{ name: "固件", extensions: ["elf", "axf", "out", "bin"] }, { name: "全部", extensions: ["*"] }] });
      if (!p) return;
      const path0 = typeof p === "string" ? p : p.path;
      $("dbg-elf").value = path0;
      localStorage.setItem("kdock_dbg_elf", path0);
    } catch (e) { toast(String(e)); }
  };
  if ($("dbg-load")) $("dbg-load").onclick = async () => {
    const f = $("dbg-elf").value.trim();
    if (!f) return toast("先选一个 ELF");
    await send(`file ${f}`);
    await send("load");
  };
  [["dbg-cont", "-exec-continue"], ["dbg-halt", "-exec-interrupt"], ["dbg-step", "-exec-step"],
   ["dbg-next", "-exec-next"], ["dbg-finish", "-exec-finish"], ["dbg-reset", "monitor reset halt"]]
    .forEach(([id, mi]) => { if ($(id)) $(id).onclick = () => send(mi); });
  if ($("dbg-send")) $("dbg-send").onclick = async () => {
    const v = $("dbg-in").value.trim();
    if (!v) return;
    $("dbg-in").value = "";
    await send(v);
  };
  if ($("dbg-in")) $("dbg-in").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("dbg-send").click(); }
  });
  if ($("dbg-clear")) $("dbg-clear").onclick = () => { $("dbg-out").textContent = ""; };
  if ($("dbg-refresh")) $("dbg-refresh").onclick = () => refreshAll();
  if ($("dbg-bkpt-add")) $("dbg-bkpt-add").onclick = async () => {
    const v = await kdForm({ title: en("加断点"), fields: [{ id: "at", label: en("位置"), ph: "main / 文件:行号 / 地址" }] });
    if (!v || !v.at.trim()) return;
    await send(`break ${v.at.trim()}`);
    await send("-break-list");
  };
}
// ---------------- 时间戳 / 方向标记开关 ----------------
function bindTimestamp() {
  if ($("show-ts")) {
    const tsSaved = localStorage.getItem("kdock_show_ts");
    if (tsSaved !== null) $("show-ts").checked = tsSaved !== "0";
    $("show-ts").onchange = () => {
      localStorage.setItem("kdock_show_ts", $("show-ts").checked ? "1" : "0");
      redrawRx();
    };
  }
  if ($("show-no")) {
    $("show-no").checked = logNoOn();
    $("show-no").onchange = () => logNoSet($("show-no").checked);
  }
  if ($("fl-no")) {
    $("fl-no").checked = logNoOn();
    $("fl-no").onchange = () => logNoSet($("fl-no").checked);
  }
  logNoSet(logNoOn(), true);      // 开机就把行号栏的显隐定下来（默认开）
  if ($("show-dir")) {
    $("show-dir").checked = localStorage.getItem("kdock_show_dir") === "1";
    $("show-dir").onchange = () => {
      localStorage.setItem("kdock_show_dir", $("show-dir").checked ? "1" : "0");
      redrawRx();
    };
  }
}

// ---------------- ASCII 交互：直接在输出区敲键盘跟设备对话 ----------------
async function sendRawText(text) {
  if (!text) return;
  const sid = activeMainSlotId();
  try {
    // raw:true —— 后端不做任何行尾加工，敲什么发什么（回车就是一个 \r）
    const ack = await invoke("write_data", {
      payload: text, mode: "text", lineEnding: "none", raw: true, slotId: sid,
    });
    if (sid !== activeMainSlotId()) {
      xferTabs?.pushBgEntry(sid, {
        dir: "TX", ts_ms: Date.now(), text: ack?.text ?? text, hex: ack?.hex || "", ascii: ack?.ascii || "", interactive: true,
      });
      return;
    }
    if (!rxPaused) pushAsciiTx(text, ack);
  } catch (e) {
    toast(String(e));
  }
}

function bindAsciiMode() {
  const historyStore = loadAsciiHistory(localStorage);
  const commandHistory = createAsciiHistory(historyStore);
  let asciiLine = "";
  let asciiCursor = 0;
  let asciiLineKnown = true;
  let rawBuf = "";
  let rawBusy = false;

  const lineEnding = () => {
    // SSH 远端 PTY 会自行把 CR 映射成换行；发 \r\n 会导致双回车（重复提示符 / 跳过确认）
    if (mode === "ssh") return "\r";
    const le = $("line-ending").value;
    return le === "crlf" ? "\r\n" : le === "lf" ? "\n" : "\r";
  };
  const drainRaw = async () => {
    if (rawBusy) return;
    rawBusy = true;
    try {
      while (rawBuf) {
        const chunk = rawBuf;
        rawBuf = "";
        await sendRawText(chunk);
      }
    } finally {
      rawBusy = false;
    }
  };
  const queueRaw = (text) => {
    if (!text) return;
    if ($("autoscroll")?.checked) stickBottom = true;
    rawBuf += text;
    void drainRaw();
  };
  const paintResend = () => {
    const button = $("ascii-resend");
    if (!button) return;
    button.disabled = commandHistory.size === 0;
    const last = commandHistory.entries[commandHistory.size - 1] || "";
    button.title = last ? `重发上一条：${last}` : "还没有可重发的命令";
  };
  const persistHistory = () => {
    saveAsciiHistory(localStorage, commandHistory.entries);
    paintResend();
  };
  const resetAsciiLine = () => {
    asciiLine = "";
    asciiCursor = 0;
    asciiLineKnown = true;
    commandHistory.reset();
  };
  const replaceAsciiLine = (next) => {
    const len = [...asciiLine].length;
    const end = terminalKeys?.terminalKeySequence({ key: "End" }, currentTermModes) || "\u001b[F";
    const erase = len > 0 ? end + "\b".repeat(len) : "";
    asciiLine = next;
    asciiCursor = [...next].length;
    asciiLineKnown = true;
    if (erase || next) queueRaw(erase + next);
  };
  const submitAsciiLine = () => {
    const submitted = asciiLineKnown ? asciiLine : "";
    queueRaw(lineEnding());
    if (submitted.trim()) {
      commandHistory.commit(submitted);
      persistHistory();
    }
    asciiLine = "";
    asciiCursor = 0;
    asciiLineKnown = true;
  };

  paintResend();
  syncAsciiScopeLabels();
  $("ascii-mode").onchange = async (e) => {
    asciiMode = e.target.checked;
    // 在单个传输连接上直接切换开关时，自动切为「自定义（此连接）」，仅对该传输生效、不改动全局默认与其他标签
    if ($("ascii-scope")) $("ascii-scope").value = "custom";
    $("rx").classList.toggle("typing", asciiMode);
    $("rx-hint").hidden = !asciiMode;         // 顶栏那个小标只在真开着的时候亮
    void invoke("set_ascii_mode", { enabled: asciiMode, slotId: activeMainSlotId() }).catch(() => {});
    saveTransferPrefs();
    if (asciiMode) {
      try {
        await ensureTerminalKeys();
      } catch (error) {
        e.target.checked = false;
        asciiMode = false;
        void invoke("set_ascii_mode", { enabled: false, slotId: activeMainSlotId() }).catch(() => {});
        $("rx").classList.remove("typing");
        $("rx-hint").hidden = true;
        saveTransferPrefs();
        toast(String(error));
        return;
      }
      if (!asciiMode) return;
      $("rx").focus();
      void notify({ level: "info", title: "ASCII", message: en("ASCII 交互已开启"), duration: 2200, dedupeKey: "xfer-ascii" });
    } else {
      void notify({ level: "info", title: "ASCII", message: en("ASCII 交互已关闭"), duration: 2200, dedupeKey: "xfer-ascii" });
      resetAsciiLine();
    }
    redrawRx();
  };
  if ($("ascii-scope")) $("ascii-scope").onchange = async (e) => {
    const scope = e.target.value === "custom" ? "custom" : "follow";
    if (scope === "follow") {
      const nextAscii = getGlobalAsciiDefault();
      applyMountedAsciiState(nextAscii);
      if (!nextAscii) resetAsciiLine();
      saveTransferPrefs();
      void notify({
        level: "info",
        title: "ASCII",
        message: en(nextAscii ? "已切换为跟随全局（当前：开启）" : "已切换为跟随全局（当前：关闭）"),
        duration: 2200,
        dedupeKey: "xfer-ascii",
      });
    } else {
      saveTransferPrefs();
      void notify({
        level: "info",
        title: "ASCII",
        message: en("已切换为当前连接独立设置"),
        duration: 2200,
        dedupeKey: "xfer-ascii",
      });
    }
  };
  if ($("ascii-set-global")) $("ascii-set-global").onclick = () => {
    setGlobalAsciiDefault(!!$("ascii-mode")?.checked, { followCurrentTab: true });
  };
  if ($("local-echo")) $("local-echo").onchange = () => redrawRx();
  if ($("ascii-resend")) $("ascii-resend").onclick = async () => {
    const last = commandHistory.entries[commandHistory.size - 1];
    if (!last) return;
    if (!asciiMode) {
      $("tx").value = last;
      $("tx").focus();
      toast("上一条命令已填入发送框");
      return;
    }
    await ensureTerminalKeys();
    const len = [...asciiLine].length;
    const erase = len > 0
      ? terminalKeys.terminalKeySequence({ key: "End" }, currentTermModes) + "\b".repeat(len)
      : "";
    queueRaw(erase + last + lineEnding());
    asciiLine = "";
    asciiCursor = 0;
    asciiLineKnown = true;
    commandHistory.commit(last);
    commandHistory.reset();
    persistHistory();
  };
  // 输出区顶栏那个小标：点一下就退出 ASCII 交互（不用再翻「更多」面板找开关）
  $("rx-hint").onclick = () => {
    const cb = $("ascii-mode");
    if (!cb.checked) return;
    cb.checked = false;
    cb.dispatchEvent(new Event("change"));
  };
  // ASCII 交互时，点右边这块任意空白也把焦点还给输出区（不然点完按钮就敲不动了）
  document.querySelector(".work").addEventListener("mousedown", (ev) => {
    if (!asciiMode) return;
    if (ev.target.closest("input, textarea, button, select")) return;
    $("rx").focus();
  });
  $("rx").addEventListener("keydown", (ev) => {
    if (!asciiMode || ev.isComposing || ev.keyCode === 229) return;
    if (!terminalKeys) { void ensureTerminalKeys(); return; }
    const key = ev.key;
    const lowerKey = key.toLowerCase();

    // Ctrl+Shift+C 或有文本选区时按 Ctrl+C 复制，避免复制输出时误向设备发 0x03 中断信号
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && lowerKey === "c") {
      const selected = window.getSelection()?.toString() || "";
      if (ev.shiftKey || selected) {
        if (selected) {
          ev.preventDefault();
          ev.stopPropagation();
          navigator.clipboard?.writeText(selected).then(
            () => toast(`已复制 ${selected.length} 字符`),
            () => toast("复制失败"),
          );
        }
        return;
      }
    }
    // Leave paste to the browser so the paste event can apply bracketed mode.
    if ((ev.ctrlKey || ev.metaKey) && lowerKey === "v") return;

    // Local history is explicit; plain Up/Down go to the remote terminal.
    if (ev.ctrlKey && !ev.altKey && (key === "ArrowUp" || key === "ArrowDown")) {
      ev.preventDefault();
      ev.stopPropagation();
      const value = key === "ArrowUp"
        ? commandHistory.previous(asciiLineKnown ? asciiLine : "")
        : commandHistory.next();
      if (value != null) replaceAsciiLine(value);
      return;
    }
    if (key === "Enter") {
      ev.preventDefault();
      ev.stopPropagation();
      submitAsciiLine();
      return;
    }

    const sequence = terminalKeys.terminalKeySequence(ev, currentTermModes);
    if (!sequence) return;
    ev.preventDefault();
    ev.stopPropagation();

    if (lowerKey === "c" && ev.ctrlKey && !ev.altKey) {
      queueRaw(sequence);
      resetAsciiLine();
      return;
    }
    if (key === "Backspace") {
      if (asciiLineKnown && asciiCursor > 0) {
        const chars = [...asciiLine];
        chars.splice(asciiCursor - 1, 1);
        asciiLine = chars.join("");
        asciiCursor -= 1;
      }
      queueRaw(sequence);
      return;
    }
    if (key === "Delete") {
      if (asciiLineKnown && asciiCursor < [...asciiLine].length) {
        const chars = [...asciiLine];
        chars.splice(asciiCursor, 1);
        asciiLine = chars.join("");
      }
      queueRaw(sequence);
      return;
    }
    if (key === "ArrowLeft") {
      if (asciiLineKnown) asciiCursor = Math.max(0, asciiCursor - 1);
      queueRaw(sequence);
      return;
    }
    if (key === "ArrowRight") {
      if (asciiLineKnown) asciiCursor = Math.min([...asciiLine].length, asciiCursor + 1);
      queueRaw(sequence);
      return;
    }
    if (key === "ArrowUp" || key === "ArrowDown") {
      // The remote shell owns history navigation; local echo no longer knows
      // which command line was recalled, so don't record a guessed value.
      asciiLineKnown = false;
      queueRaw(sequence);
      return;
    }
    if (key === "Home" || key === "End") {
      if (asciiLineKnown) asciiCursor = key === "Home" ? 0 : [...asciiLine].length;
      queueRaw(sequence);
      return;
    }
    if (ev.ctrlKey || ev.altKey || ev.key === "Tab" || ev.key === "Escape"
        || ev.key.startsWith("Page") || /^F\d+$/.test(ev.key)) {
      asciiLineKnown = false;
      queueRaw(sequence);
      return;
    }
    if (key.length === 1) {
      if (asciiLineKnown) {
        const chars = [...asciiLine];
        chars.splice(asciiCursor, 0, key);
        asciiLine = chars.join("");
        asciiCursor += 1;
      }
      queueRaw(sequence);
    }
  });
  $("rx").addEventListener("paste", async (ev) => {
    if (!asciiMode) return;
    const raw = ev.clipboardData?.getData("text") || "";
    if (!raw) return;
    ev.preventDefault();
    const text = raw.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
    await ensureTerminalKeys();
    queueRaw(terminalKeys.terminalPastePayload(text, currentTermModes));
    if (!asciiLineKnown) return;
    const chars = [...asciiLine];
    const before = chars.slice(0, asciiCursor).join("");
    const after = chars.slice(asciiCursor).join("");
    const lines = `${before}${text}${after}`.split("\r");
    asciiLine = lines.pop() || "";
    for (const line of lines) commandHistory.commit(line);
    asciiCursor = [...asciiLine].length;
    if (lines.length) {
      commandHistory.reset();
      persistHistory();
    }
  });
}

// ---------------- Ctrl+Enter 发送 ----------------
function bindSendShortcut() {
  $("tx").addEventListener("keydown", (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      doSend();
    }
  });
}

/** 拖把手调"下面这块"的高度（相对地挤压上面），高度记在 localStorage */
function bindLogResize(gripId, boxId, key) {
  const grip = $(gripId), box = $(boxId);
  if (!grip || !box) return;
  const saved = Number(localStorage.getItem(key) || 0);
  // Keep a wide-window preference intact while the canvas is temporarily short.
  const limit = (want) => {
    const parent = box.parentElement;
    const h = parent.clientHeight;
    if (!h) return want;
    let max = h * 0.7;
    if (boxId === "sq-logbox") {
      const top = parent.querySelector(".framebox.grow");
      const reserved = Math.max(0, h - top.offsetHeight - box.offsetHeight);
      max = Math.min(h * 0.35, h - reserved - 140);
    }
    return Math.max(66, Math.min(want, Math.floor(max)));
  };
  let preferred = saved > 40 ? saved : box.offsetHeight || 148;
  const restore = () => { box.style.height = limit(preferred) + "px"; };
  if (saved > 40) restore();
  if (boxId === "sq-logbox") new ResizeObserver(restore).observe(box.parentElement);
  let sy = 0, h0 = 0;
  grip.addEventListener("pointerdown", (e) => {
    sy = e.clientY; h0 = box.getBoundingClientRect().height;
    grip.classList.add("dragging");
    grip.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  grip.addEventListener("pointermove", (e) => {
    if (!grip.classList.contains("dragging")) return;
    const want = limit(h0 - (e.clientY - sy) / (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1));
    box.style.height = want + "px";
  });
  const done = () => {
    if (!grip.classList.contains("dragging")) return;
    grip.classList.remove("dragging");
    preferred = box.offsetHeight;
    localStorage.setItem(key, String(preferred));
    sqRedrawEdges && sqRedrawEdges();
    chartResize && chartResize();
  };
  grip.addEventListener("pointerup", done);
  grip.addEventListener("pointercancel", done);
}

/** 按字典扫一遍 DOM：元素看 placeholder/title，文本节点按 (中文 -> 英文) 替换。
 *  运行时拼出来的控件重建完再扫一遍就行，所以单独抽出来。*/
function langWalk() {
  applyDomLanguage(document.body, appI18n, LANG);
}

/** data-en 文案的独立同步入口：供独立模块在绘制完成后调用，不受本轮 DOM 扫描方向影响。 */
function syncDataLang() {
  syncDataLanguage(document, LANG);
}
window.kdockSyncDataLang = syncDataLang;

// ---------------- 上下文帮助（F1 / 标题栏 / 设置 / 各分区的 ?） ----------------
const HELP_PAGE_LABEL = {
  link: "传输", cmds: "命令表", agent: "Agent", kb: "浏览器",
  upgrade: "固件升级", runtime: "运行结构", flash: "烧录", files: "文件管理", adb: "安卓 ADB",
  env: "环境配置", chart: "实时图表", seq: "中控编排", scope: "示波器",
  capture: "屏幕共享", logic: "逻辑分析仪", usb: "监听", batch: "批量文本",
  calc: "计算器", datacalc: "数据计算", debug: "调试",
};
const HELP_PAGE_ROOT = {
  link: "help-transfer-start", cmds: "help-cmds", agent: "help-agent-chat",
  kb: "help-kb-shared", upgrade: "help-upgrade-start", runtime: "help-runtime-start", flash: "help-flash-programmer",
  files: "help-files-start", adb: "help-adb-device", env: "help-env-first",
  chart: "help-chart-main", seq: "help-seq-links", scope: "help-scope-connect",
  capture: "help-capture-source", logic: "help-logic-source", usb: "help-usb-local",
  batch: "help-batch-main", calc: "help-calc-history", datacalc: "help-datacalc-main",
  debug: "help-debug-gdb",
};
const HELP_SETTINGS_ROOT = {
  general: "help-settings-general",
  theme: "help-settings-theme",
  shortcuts: "help-settings-shortcuts",
  model: "help-settings-model",
  skills: "help-settings-skills",
  tools: "help-settings-tools",
  mcp: "help-settings-mcp",
  kb: "help-settings-kb",
  netip: "help-settings-netip",
  cache: "help-settings-cache",
  help: "help-settings-help",
  about: "help-settings-about",
};

let HELP_GROUPS = [];
let HELP_TITLE_EN = {};
let helpItemById = new Map();
let helpContentReady = false;
let helpRenderer = null;

async function ensureHelpContent() {
  if (helpContentReady) return;
  const [module, view] = await Promise.all([loadHelpPage(), loadHelpView()]);
  HELP_GROUPS = module.HELP_GROUPS;
  HELP_TITLE_EN = module.HELP_TITLE_EN;
  helpItemById = new Map(HELP_GROUPS.flatMap((group) =>
    group.items.map((item) => [item.id, { ...item, group: group.title }]),
  ));
  helpRenderer = view.createHelpRenderer({
    groups: HELP_GROUPS,
    getLang: helpLang,
    translate: en,
    titleOf: helpTitle,
    textOf: helpText,
    onSelectGroup: (title) => showHelpGroup(title),
    onOpenItem: (id) => openHelp(id),
  });
  helpContentReady = true;
}

const HELP_HEADING_MAP = {
  link: {
    "从这里开始": "help-transfer-start",
    "统计": "help-transfer-stats",
    "快捷发送": "help-transfer-quick",
    "显示": "help-transfer-receive",
    "发送": "help-transfer-receive",
    "交互": "help-transfer-ascii",
    "会话日志": "help-transfer-session",
    "回放": "help-transfer-session",
  },
  agent: { "运行概览": "help-agent-info", "Agent 信息": "help-agent-info", "上下文成分": "help-agent-context", "技能": "help-agent-skills", "MCP 服务": "help-agent-mcp" },
  kb: { "共享浏览器": "help-kb-shared" },
  upgrade: { "从这里开始": "help-upgrade-start", "固件": "help-upgrade-firmware" },
  flash: { "烧录器": "help-flash-programmer", "固件": "help-flash-firmware", "命令预览": "help-flash-preview" },
  files: { "从这里开始": "help-files-start", "目录": "help-files-dir", "取回本机": "help-files-pull", "发到设备": "help-files-push" },
  adb: { "当前设备": "help-adb-device", "设备": "help-adb-device", "无线调试": "help-adb-wireless", "连接地址": "help-adb-wireless", "传文件": "help-adb-transfer", "APK": "help-adb-apk", "常用命令": "help-adb-commands" },
  env: { "首次运行检查": "help-env-first", "安装位置": "help-env-location", "安装进度": "help-env-progress" },
  chart: { "图表": "help-chart-main", "通道": "help-chart-channels" },
  seq: { "中控连接": "help-seq-links", "选中节点": "help-seq-node", "编排文件": "help-seq-file" },
  scope: { "连接": "help-scope-connect", "机器状态": "help-scope-status", "通道": "help-scope-channels", "自动测量": "help-scope-measure", "时基 / 触发": "help-scope-timebase", "SCPI": "help-scope-scpi" },
  capture: { "来源": "help-capture-source", "画面": "help-capture-view" },
  logic: { "数据来源": "help-logic-source", "解码器": "help-logic-decoder", "解码结果": "help-logic-decoder", "测量": "help-logic-measure" },
  usb: { "设备管理器": "help-usb-manager" },
  runtime: { "分析目标": "help-runtime-start", "BIN 参数": "help-runtime-bin", "显示策略": "help-runtime-mode", "链路分析": "help-runtime-chain", "选中函数": "help-runtime-mode" },
  batch: { "输入": "help-batch-main", "结果": "help-batch-main" },
  calc: { "历史记录": "help-calc-history", "各进制一览": "help-calc-bases" },
  datacalc: { "串口常用换算": "help-datacalc-main", "说明": "help-datacalc-main" },
  debug: { "GDB Server": "help-debug-server", "固件 / 运行控制": "help-debug-firmware", "GDB": "help-debug-gdb" },
};

const HELP_SUMMARY_MAP = {
  agent: { "上下文成分": "help-agent-context", "技能": "help-agent-skills", "MCP 服务": "help-agent-mcp" },
  env: { "安装位置与内置驱动": "help-env-location" },
  flash: { "烧录工具路径": "help-flash-tools", "探针参数": "help-flash-programmer", "命令预览": "help-flash-preview" },
  files: { "内置 TFTP 服务端": "help-files-tftp" },
  adb: { "首次配对": "help-adb-wireless", "画面参数": "help-adb-mirror", "scrcpy 参数": "help-adb-mirror" },
  runtime: { "如何生成 ELF": "help-runtime-elf", "折叠分组": "help-runtime-libcfg" },
  scope: { "机器状态": "help-scope-status", "自动测量": "help-scope-measure", "时基 / 触发": "help-scope-timebase", "SCPI": "help-scope-scpi" },
  capture: { "画面参数": "help-capture-view" },
  logic: { "真机采集": "help-logic-source", "数据来源与采样率": "help-logic-source", "DSView 解码": "help-logic-decoder", "测量": "help-logic-measure" },
};

let helpCurrent = "help-work";
let helpCurrentGroup = "概览";

function helpLang() { return LANG === "en" ? "en" : "zh"; }
function helpTitle(it) { return helpLang() === "en" ? (it.enTitle || HELP_TITLE_EN[it.title] || en(it.title)) : it.title; }
function helpText(it) { return helpLang() === "en" ? it.en : it.zh; }

function helpPageOf(el) {
  const pane = el.closest("[data-param]");
  if (pane) return pane.dataset.param;
  const work = el.closest("[data-work]");
  const page = work ? work.dataset.work : "";
  return page === "shell" ? "link" : page;
}

function helpHeadingText(el) {
  const c = el.cloneNode(true);
  c.querySelectorAll(".help-f1, .btn, .grow, label.chk, input, select").forEach((n) => n.remove());
  return (c.textContent || "").replace(/\s+/g, " ").trim();
}

function helpAnchorFor(page, label, map) {
  const m = map[page] || {};
  for (const [key, anchor] of Object.entries(m)) {
    if (label === key || label.startsWith(key)) return anchor;
  }
  return "";
}

function decorateHelpHeadings() {
  for (const el of document.querySelectorAll(".cardtitle, .adv > summary, .msec-h")) {
    if (el.querySelector(":scope > .help-f1")) continue;
    const page = helpPageOf(el);
    const label = helpHeadingText(el);
    const anchor = el.matches("summary")
      ? helpAnchorFor(page, label, HELP_SUMMARY_MAP)
      : helpAnchorFor(page, label, HELP_HEADING_MAP);
    if (!anchor) continue;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "help-f1";
    b.dataset.help = anchor;
    b.textContent = "?";
    b.title = en("帮助（F1）");
    b.setAttribute("aria-label", en("帮助（F1）"));
    b.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openHelp(anchor);
    });
    el.appendChild(b);
  }
}

function helpCurrentPage() {
  return document.documentElement.dataset.tab || "link";
}

function helpSyncPageLabel() {
  const page = helpCurrentPage();
  const el = $("set-help-current");
  if (el) el.textContent = en(HELP_PAGE_LABEL[page] || "");
}

async function buildHelpNav() {
  const nav = $("help-nav");
  if (!nav) return false;
  try {
    await ensureHelpContent();
  } catch (error) {
    lazyPageError("help", error);
    return false;
  }
  helpRenderer.renderNav(nav, helpCurrentGroup);
  return true;
}

function helpFilterNav(query) {
  helpRenderer?.filterNav(query);
}

async function buildHelpIndex() {
  const box = $("set-help-list");
  if (!box) return false;
  try {
    await ensureHelpContent();
  } catch (error) {
    lazyPageError("help", error);
    return false;
  }
  helpRenderer.renderIndex(box);
  helpSyncPageLabel();
  return true;
}

async function showHelpGroup(groupTitle, anchorId = "", focusAnchor = false) {
  try {
    await ensureHelpContent();
  } catch (error) {
    lazyPageError("help", error);
    return;
  }
  const index = helpRenderer.groupIndex(groupTitle);
  const rendered = helpRenderer.renderPage(index, anchorId, focusAnchor);
  if (!rendered) return;
  helpCurrentGroup = rendered.group.title;
  helpCurrent = rendered.currentId;
}

async function showHelpItem(id, focusAnchor = true) {
  await ensureHelpContent();
  const found = helpRenderer.groupForItem(id);
  if (!found) return showHelpGroup(HELP_GROUPS[0]?.title || "概览");
  return showHelpGroup(found.group.title, found.item.id, focusAnchor);
}

async function openHelp(anchor) {
  const m = $("help-modal");
  if (!m) return;
  closeTransientPopovers();
  const sm = $("settings-modal");
  const settingsPane = sm && !sm.hidden
    ? (sm.querySelector(".modaltab.active")?.dataset.set || "general")
    : "";
  const id = anchor || HELP_SETTINGS_ROOT[settingsPane] || HELP_PAGE_ROOT[helpCurrentPage()] || "help-work";
  const search = $("help-search");
  if (search) search.value = "";
  m.hidden = false;
  if (!await buildHelpNav()) return;
  await showHelpItem(id, !!anchor);
  kbSyncSoon();
}

function closeHelp() {
  const m = $("help-modal");
  if (m) m.hidden = true;
  kbSyncSoon();
}

function bindHelp() {
  const m = $("help-modal");
  if (!m) return;
  const close = $("help-close");
  if (close) close.onclick = closeHelp;
  m.addEventListener("click", (e) => { if (e.target === m) closeHelp(); });
  const search = $("help-search");
  if (search) {
    search.addEventListener("input", () => helpFilterNav(search.value));
    search.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && search.value) {
        e.preventDefault();
        e.stopPropagation();
        search.value = "";
        helpFilterNav("");
        return;
      }
      if (e.key === "Enter") {
        const first = document.querySelector("#help-nav .helppagebtn:not([hidden])");
        if (first) {
          e.preventDefault();
          first.click();
        }
      }
    });
  }
  if ($("set-help-open")) $("set-help-open").onclick = () => openHelp();
  document.addEventListener("keydown", (e) => {
    if (!m.hidden && e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      const index = HELP_GROUPS.findIndex((group) => group.title === helpCurrentGroup);
      const next = index + (e.key === "ArrowRight" ? 1 : -1);
      if (next >= 0 && next < HELP_GROUPS.length) {
        e.preventDefault();
        void showHelpGroup(HELP_GROUPS[next].title);
      }
    }
  });
  decorateHelpHeadings();
  window.kdockOnLang(() => {
    if (!helpContentReady) return;
    void buildHelpIndex();
    if (!m.hidden) {
      void buildHelpNav();
      void showHelpItem(helpCurrent, false);
    }
  });
}

// ---------------- 可配置快捷键：动作 → 组合键 → 设置页编辑器 ----------------
const PRIMARY_SHORTCUT_PAGES = ["link", "usb", "agent", "upgrade", "flash", "files", "runtime", "env"];
let shortcutManager = null;
let shortcutSettingsUi = null;
let shortcutSettingsPromise = null;

async function ensureShortcutSettings() {
  if (shortcutSettingsUi) return shortcutSettingsUi;
  if (!shortcutManager || !$("set-shortcuts")) return null;
  if (!shortcutSettingsPromise) {
    shortcutSettingsPromise = import("./shortcuts-settings.js").then(({ mountShortcutSettings }) => {
      shortcutSettingsUi = mountShortcutSettings({
        root: $("set-shortcuts"),
        manager: shortcutManager,
        getLang: () => LANG,
      });
      return shortcutSettingsUi;
    }).catch((err) => { shortcutSettingsPromise = null; throw err; });
  }
  return shortcutSettingsPromise;
}

function shortcutCurrentTab() {
  return document.documentElement.dataset.tab || "link";
}

function shortcutCyclePage(delta) {
  const current = shortcutCurrentTab();
  const index = PRIMARY_SHORTCUT_PAGES.indexOf(current);
  const base = index >= 0 ? index : (delta > 0 ? -1 : 0);
  const next = (base + delta + PRIMARY_SHORTCUT_PAGES.length) % PRIMARY_SHORTCUT_PAGES.length;
  showPane(PRIMARY_SHORTCUT_PAGES[next]);
}

function syncShortcutHints() {
  if (!shortcutManager) return;
  const setElementTip = (el, text) => {
    if (!el) return;
    el.title = text;
    el.dataset.tip = text;
  };
  const setTip = (id, text) => setElementTip($(id), text);
  const settingsKey = shortcutManager.labelFor("app.settings");
  const helpKey = shortcutManager.labelFor("app.help");
  const nextDiff = shortcutManager.labelFor("batch.nextDiff");
  const prevDiff = shortcutManager.labelFor("batch.prevDiff");
  const fullscreen = shortcutManager.labelFor("capture.fullscreen");
  setTip("tb-settings", `${en("设置")} (${settingsKey})`);
  setTip("nav-settings", `${en("设置")} (${settingsKey})`);
  setTip("bt-diff-open", en("跟 IDE 一样把左右两份文本并排比对") + ` (${nextDiff} / ${prevDiff})`);
  setTip("bt-diff-prev", `${en("上一处")} (${prevDiff})`);
  setTip("bt-diff-next", `${en("下一处")} (${nextDiff})`);
  setTip("cap-fs", en("全屏") + ` (${fullscreen})`);
  document.querySelectorAll(".help-f1").forEach((el) => setElementTip(el, `${en("帮助")} (${helpKey})`));
  document.documentElement.dataset.shortcutHelp = helpKey;
}

function bindShortcuts() {
  shortcutManager = createShortcutManager({
    handlers: {
      "app.settings": () => openSettings("general"),
      "app.shortcuts": () => openSettings("shortcuts"),
      "app.help": () => openHelp(),
      "nav.next": () => shortcutCyclePage(1),
      "nav.prev": () => shortcutCyclePage(-1),
      "nav.link": () => showPane("link"),
      "nav.monitor": () => showPane("usb"),
      "nav.agent": () => showPane("agent"),
      "nav.flash": () => showPane("flash"),
      "nav.files": () => showPane("files"),
      "nav.runtime": () => showPane("runtime"),
      "nav.env": () => showPane("env"),
      "nav.upgrade": () => showPane("upgrade"),
      "transfer.clear": () => $("clear").click(),
      "transfer.focus": () => {
        showPane("link");
        setTimeout(() => $("tx").focus(), 0);
      },
      "agent.new": () => {
        showPane("agent");
        agNewSession().catch((e) => toast(String(e)));
      },
      "agent.focus": () => {
        showPane("agent");
        setTimeout(() => agEl("ag-input").focus(), 0);
      },
      "batch.nextDiff": () => $("bt-diff-next").click(),
      "batch.prevDiff": () => $("bt-diff-prev").click(),
      "capture.fullscreen": () => capSetFullscreen(!capFs),
      "browser.reload": () => globalThis.__kdockBrowserReload?.(),
      "theme.nextBg": () => void ensureThemeStudio().then((api) => api.stepBg(1, true)),
    },
    canRun: (id) => {
      // 任何模态弹窗打开时禁止背后触发全局快捷键（避免在设置/退出确认下误清日志或切页）
      if (document.querySelector(".modal:not([hidden]), .kdmodal")) return false;
      const tab = shortcutCurrentTab();
      if (id === "transfer.clear") return tab === "link";
      if (id === "batch.nextDiff" || id === "batch.prevDiff") {
        return tab === "batch" && !!$("bt-diff") && !$("bt-diff").hidden;
      }
      if (id === "capture.fullscreen") return tab === "capture";
      if (id === "browser.reload") return tab === "kb";
      return true;
    },
  });
  shortcutManager.install();
  shortcutManager.subscribe(uiPrefsSave);
  syncShortcutHints();
  window.kdockOnLang(() => {
    shortcutSettingsUi?.refresh();
    syncShortcutHints();
  });
}

// ---------------- 设置弹窗（供应商/模型、主题配色、通用、关于） ----------------
function syncSettingsHeader(section) {
  const tab = [...document.querySelectorAll(".modaltab")]
    .find((item) => item.dataset.set === section)
    || document.querySelector(".modaltab.active");
  const title = document.getElementById("set-section-title");
  const label = tab?.querySelector("b")?.textContent?.trim() || tab?.textContent?.trim() || "";
  if (title) title.textContent = en(label);
}
function openSettings(section) {
  const m = document.getElementById("settings-modal");
  if (!m) return;
  closeTransientPopovers();
  m.hidden = false;
  if (section) {
    document.querySelectorAll(".modaltab").forEach((b) => b.classList.toggle("active", b.dataset.set === section));
    document.querySelectorAll(".setpane").forEach((p) => { p.hidden = p.dataset.setpane !== section; });
  }
  syncSettingsHeader(section || document.querySelector(".modaltab.active")?.dataset.set || "general");
  if (section === "model" && !agNewProfile) agLoadConfig();
  // 打开模型页先落在「已配置」列表；新增流程由“添加模型”单独进入。
  if (section === "model") agProvTab("use");
  if (section === "shortcuts") void ensureShortcutSettings().then((ui) => ui?.refresh());
  if (section === "theme") void ensureThemeStudio().then((api) => api.mountUi());
  if (section === "skills") { void agLoadSkills(); void ensureSkillsMcpStudio().then((api) => api.mountSkills()); }
  if (section === "mcp") { void agLoadMcps(); void ensureSkillsMcpStudio().then((api) => api.mountMcp()); }
  if (section === "tools") void renderToolsPage(true);
  if (section === "cache") void showLocalData();
  if (section === "about") agLoadTools();
  if (section === "help") void buildHelpIndex();
  if (section === "netip") { bindNetip(); netipLoad(); }
  kbSyncSoon();      // 浏览器页那块是原生子视图，会盖住弹窗 —— 开设置就先收起来
}

function closeSettings() {
  agNewProfile = false;
  if (shortcutSettingsUi && shortcutSettingsUi.stopRecording) shortcutSettingsUi.stopRecording();
  const m = document.getElementById("settings-modal");
  if (m) m.hidden = true;
  kbSyncSoon();      // 关掉设置再贴回来
}

function bindSettings() {
  const m = document.getElementById("settings-modal");
  if (!m) return;
  document.querySelectorAll(".modaltab").forEach((b) => {
    b.onclick = () => {
      if (b.dataset.set !== "shortcuts" && shortcutSettingsUi && shortcutSettingsUi.stopRecording) {
        shortcutSettingsUi.stopRecording();
      }
      document.querySelectorAll(".modaltab").forEach((x) => x.classList.toggle("active", x === b));
      document.querySelectorAll(".setpane").forEach((p) => { p.hidden = p.dataset.setpane !== b.dataset.set; });
      syncSettingsHeader(b.dataset.set);
      if (b.dataset.set === "model" && !agNewProfile) agLoadConfig();
      if (b.dataset.set === "model") agProvTab("use");
      if (b.dataset.set === "shortcuts") void ensureShortcutSettings().then((ui) => ui?.refresh());
      if (b.dataset.set === "about") agLoadTools();
      if (b.dataset.set === "cache") void showLocalData();
      // 技能页：**重新扫一遍再画** —— 用户可能是"打开技能目录、往里丢了一个 SKILL.md"
      // 才切回来的，只重画旧快照就会看不见新技能（后端的目录指纹缓存很便宜）
      if (b.dataset.set === "skills") { void agLoadSkills(); void ensureSkillsMcpStudio().then((api) => api.mountSkills()); }
      if (b.dataset.set === "mcp") { void agLoadMcps(); void ensureSkillsMcpStudio().then((api) => api.mountMcp()); }
      if (b.dataset.set === "tools") void renderToolsPage(true);
      if (b.dataset.set === "help") void buildHelpIndex();
      if (b.dataset.set === "netip") { bindNetip(); netipLoad(); }
      if (b.dataset.set === "theme") { tbSyncTheme(); void ensureThemeStudio().then((api) => api.mountUi()); }
      if (b.dataset.set === "about") agRenderAbout();
      if (LANG === "en") setTimeout(() => langWalk(), 0);   // 这一页里运行时拼出来的文字
    };
  });
  const close = document.getElementById("settings-close");
  if (close) close.onclick = closeSettings;
  const outputDir = document.getElementById("set-output-dir");
  if (outputDir) {
    outputDir.value = localStorage.getItem("kdock_output_dir") || "";
    const saveOutputDir = () => {
      const value = outputDir.value.trim();
      if (value) localStorage.setItem("kdock_output_dir", value);
      else localStorage.removeItem("kdock_output_dir");
      uiPrefsSave();
    };
    outputDir.onchange = saveOutputDir;
    const pick = document.getElementById("set-output-dir-pick");
    if (pick) {
      pick.onclick = async () => {
        const picked = await dlgOpen({
          directory: true,
          multiple: false,
          title: en("选择输出与日志目录"),
        });
        const path = typeof picked === "string" ? picked : (picked && picked.path);
        if (!path) return;
        outputDir.value = path;
        saveOutputDir();
      };
    }
    const open = document.getElementById("set-output-dir-open");
    if (open) {
      open.onclick = () => {
        const path = outputDir.value.trim();
        if (!path) return toast(en("先选择输出与日志目录"));
        invoke("open_folder", { path }).catch((e) => toast(String(e)));
      };
    }
  }
  // 关于本软件那几个按钮：GitHub 仓库 / 作者主页 / 检查更新 / 更新日志
  if (document.getElementById("set-update-status")) {
    appUpdateController().then((controller) => controller.paintSaved()).catch(() => {});
  }
  if (document.getElementById("set-check-update")) {
    document.getElementById("set-check-update").onclick = () => checkAppUpdateOnStartup(true);
  }
  if (document.getElementById("set-open-github")) {
    document.getElementById("set-open-github").onclick = () => openExternal(KDOCK_REPO);
  }
  if (document.getElementById("set-open-author")) {
    document.getElementById("set-open-author").onclick = () => openExternal(KDOCK_AUTHOR);
  }
  if (document.getElementById("set-open-changelog")) {
    document.getElementById("set-open-changelog").onclick = () => openExternal(KDOCK_REPO + "/blob/main/CHANGELOG.md");
  }
  agLoadVersion();
  m.addEventListener("click", (e) => { if (e.target === m) closeSettings(); });
  const zh = document.getElementById("set-lang-zh");
  const enb = document.getElementById("set-lang-en");
  if (zh) zh.onclick = () => { applyLang("zh"); toast("语言：中文"); };
  if (enb) enb.onclick = () => { applyLang("en"); toast("Language: English"); };
  syncLangButtons();
  const openDataDir = document.getElementById("set-datadir-open");
  if (openDataDir) {
    openDataDir.onclick = () => {
      if (agAboutData?.dataDir) invoke("open_folder", { path: agAboutData.dataDir }).catch((e) => toast(String(e)));
    };
  }
  invoke("agent_config_get").then((c) => {
    agAboutData = {
      dataDir: c.dataDir || "",
      secretScheme: c.secretScheme || "",
      providers: (c.providers || []).length,
      secrets: (c.secrets || []).length,
    };
    agRenderAbout();
  }).catch(() => {});
}

// ==================== Agent：会自己动手的调试助手 ====================
// 后端一个回合的流程：组装上下文(必要时压缩) -> 流式调模型 -> 有工具调用就执行 -> 回填再问。
// 这里负责：会话列表、对话渲染(含工具卡片)、供应商/技能编辑、以及 host 工具（编排/切页/截屏）。

let agCfg = null;                 // agent_config_get 的结果
let agSessions = [];
let agMeta = null;                // 当前会话元信息
let agEvents = [];                // 当前会话事件
let agStreamNode = null;          // 正在流式写入的正文节点
let agStreamText = "";
let agThinkNode = null;           // 正在流式写入的"思考过程"块
let agReasonText = "";
let agRunning = false;
const agRunSessions = new Set();
const agStoppingSessions = new Set();
let agSyncRunningSeq = 0;
const agPending = new Map();      // session id -> 尚未并入对话的补充消息
const agPendingSending = new Set();
const agDoneWaiters = new Map();
let agSkills = [];
let agAlways = { slugs: [], bytes: 0, limit: 16384 };   // 常驻技能：正文每轮注入系统提示的那些
const agIsAlways = (slug) => (agAlways.slugs || []).includes(slug);
let agTools = [];
let agToolCards = {};             // call id -> 卡片元素
let agToolArgs = {};              // call id -> 参数（结果事件不带参数，替换卡片时要沿用）

const agEl = (id) => document.getElementById(id);

let agComposerApi = null;
let agComposerPromise = null;
function agEnsureComposer() {
  if (agComposerApi) return Promise.resolve(agComposerApi);
  if (!agComposerPromise) {
    agComposerPromise = import("./agent-composer.js")
      .then(({ bindAgentComposer }) => bindAgentComposer({
        en,
        toast,
        confirm: agConfirm,
        getMeta: () => agMeta,
        getSessions: () => agSessions,
        getLang: () => LANG,
        newSession: agNewSession,
        updateHeader: agUpdateHeader,
        sendText: (text) => agSend(text),
        sendPendingNow: agPendingSendNow,
        uiScale: uiScaleValue,
        setGoal: (id, goal) => invoke("agent_session_set_goal", { id, goal }),
      }))
      .then((api) => {
        api.init();
        agComposerApi = api;
        return api;
      });
  }
  return agComposerPromise;
}

function agSyncPolicyUI() {
  agComposerApi?.syncPolicy();
}

function agSyncGoal(force = false) {
  agComposerApi?.syncGoal(force);
}

async function agSaveGoal(goal, run = false) {
  const api = await agEnsureComposer();
  return api.saveGoal(goal, { run });
}

function agWaitForDone(sid, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const old = agDoneWaiters.get(sid);
    if (old) {
      clearTimeout(old.timer);
      old.resolve();
    }
    const timer = setTimeout(() => {
      agDoneWaiters.delete(sid);
      reject(new Error(en("等待当前轮停止超时，请稍后重试")));
    }, timeoutMs);
    agDoneWaiters.set(sid, { resolve, reject, timer });
  });
}

function agResolveDone(sid) {
  const waiter = agDoneWaiters.get(sid);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  agDoneWaiters.delete(sid);
  waiter.resolve();
}

function agCancelDoneWait(sid) {
  const waiter = agDoneWaiters.get(sid);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  agDoneWaiters.delete(sid);
}

function agPendingPush(sid, text) {
  if (!sid) return;
  const rows = agPending.get(sid) || [];
  rows.push(text);
  agPending.set(sid, rows);
}

function agPendingEnsure(sid, text) {
  if (!sid) return;
  const rows = agPending.get(sid) || [];
  if (!rows.includes(text)) {
    rows.push(text);
    agPending.set(sid, rows);
  }
}

function agPendingTake(sid, text) {
  const rows = agPending.get(sid) || [];
  const i = rows.findIndex((x) => x === text);
  if (i < 0) return false;
  rows.splice(i, 1);
  if (rows.length) agPending.set(sid, rows);
  else agPending.delete(sid);
  return true;
}

function agRenderPending() {
  const rows = (agMeta && agPending.get(agMeta.id)) || [];
  const busy = agMeta ? agPendingSending.has(agMeta.id) : false;
  agComposerApi?.renderPending(rows, busy);
}

/**
 * 自绘确认/输入弹窗。
 * 为什么不用 window.confirm / window.prompt：WebView2 里它们是**桩实现**，
 * confirm 恒返回 true、prompt 直接返回默认值 —— 表现出来就是"还没点确认，东西已经删了"。
 */
let agDialogCleanup = null;
function agDialog(opts) {
  if (agDialogCleanup) {
    const prev = agDialogCleanup;
    agDialogCleanup = null;
    prev({ ok: false, value: "" });
  }
  return new Promise((resolve) => {
    closeTransientPopovers();
    const box = agEl("ag-dlg");
    const title = agEl("ag-dlg-title");
    const text = agEl("ag-dlg-text");
    const input = agEl("ag-dlg-input");
    const ok = agEl("ag-dlg-ok");
    const cancel = agEl("ag-dlg-cancel");
    const xbtn = agEl("ag-dlg-close");
    if (!box) { resolve({ ok: false, value: "" }); return; }
    title.textContent = opts.title || en("确认");
    text.textContent = opts.text || "";
    const wantInput = !!opts.input;
    input.hidden = !wantInput;
    input.value = opts.def || "";
    ok.textContent = opts.okText || en("确定");
    ok.className = "btn small " + (opts.danger ? "danger" : "primary");
    box.hidden = false;
    kbSyncSoon();
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      if (agDialogCleanup === finish) agDialogCleanup = null;
      box.hidden = true;
      kbSyncSoon();
      document.removeEventListener("keydown", onKey, true);
      ok.onclick = null; cancel.onclick = null; box.onclick = null;
      if (xbtn) xbtn.onclick = null;
      resolve(v);
    };
    agDialogCleanup = finish;
    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") { e.stopPropagation(); finish({ ok: false, value: "" }); }
      if (e.key === "Enter" && wantInput) { e.stopPropagation(); finish({ ok: true, value: input.value }); }
    };
    document.addEventListener("keydown", onKey, true);
    ok.onclick = () => finish({ ok: true, value: wantInput ? input.value : "" });
    cancel.onclick = () => finish({ ok: false, value: "" });
    if (xbtn) xbtn.onclick = () => finish({ ok: false, value: "" });
    box.onclick = (e) => { if (e.target === box) finish({ ok: false, value: "" }); };
    if (wantInput) { input.focus(); input.select(); }
  });
}
const agConfirm = (text, title, danger, okText) =>
  agDialog({ text, title, danger, okText: okText || (danger ? en("删除") : undefined) }).then((r) => r.ok);
const agAsk = (text, def, title) =>
  agDialog({ text, title, input: true, def }).then((r) => (r.ok ? r.value : null));

/* ── 供应商预设与 models.dev 目录（懒加载，减少首屏包体） ────────────────────── */
let agCatalogImport = null;
let agCatalogApi = null;
function agEnsureCatalog() {
  if (agCatalogApi) return Promise.resolve(agCatalogApi);
  agCatalogImport ||= import("./agent-catalog.js").then(({ createAgentCatalog }) => {
    agCatalogApi = createAgentCatalog({
      en,
      toast,
      invoke,
      getCfg: () => agCfg,
      pickPreset: agPickPreset,
      recommendedEfforts: agRecommendedEfforts,
      loadConfig: agLoadConfig,
      provTab: agProvTab,
    });
    return agCatalogApi;
  });
  return agCatalogImport;
}
function agEnsurePresets() {
  void agEnsureCatalog().then((api) => api.ensurePresets());
}
function mdEnsure(force) {
  return agEnsureCatalog().then((api) => api.ensure(force));
}
function mdRenderPick(reset) {
  if (agCatalogApi) agCatalogApi.renderPick(reset);
}
function mdAddModel() {
  return agEnsureCatalog().then((api) => api.addModel());
}
function mdSetQuery(value) {
  void agEnsureCatalog().then((api) => api.setQuery(value));
}

/* ── Agent UX 增强模块（懒加载） ──────────────────────────────────────────── */
let agUxImport = null;
let agUxApi = null;
function agEnsureUx() {
  if (agUxApi) return Promise.resolve(agUxApi);
  agUxImport ||= import("./agent-ux.js").then(({ createAgentUx }) => {
    agUxApi = createAgentUx({
      en,
      toast,
      getLang: () => LANG,
      getMeta: () => agMeta,
      getCfg: () => agCfg,
      getEvents: () => agEvents,
      isRunning: () => agRunning,
      isAgentVisible: agAgentVisible,
      openSettings,
      sendText: (text) => agSend(text),
      compactNow: async () => {
        if (!agMeta) return;
        const r = await invoke("agent_compact", { sessionId: agMeta.id }).catch((e) => ({ note: String(e) }));
        toast(r.note || en("完成"));
        await agOpenSession(agMeta.id);
      },
      renameSession: async (sess) => {
        const name = await agAsk(en("给这个对话起个名字"), sess.title || "", en("重命名对话"));
        if (!name) return;
        await invoke("agent_session_rename", { id: sess.id, title: name }).catch((e) => toast(String(e)));
        if (agMeta && agMeta.id === sess.id) { agMeta.title = name; agUpdateHeader(); }
        agLoadTree();
      },
      deleteSession: async (sess) => {
        if (!(await agConfirm(`删掉对话「${sess.title || "无标题"}」？`, en("删除对话"), true))) return;
        try {
          await invoke("agent_session_delete", { id: sess.id });
          (await agMaterials()).forget(sess.id).catch(e=>toast(String(e)));
        } catch (e) { toast(String(e)); return; }
        agClearSessionApprovals(sess.id, en("已删除"));
        if (agMeta && agMeta.id === sess.id) { agResetStreamState(); agSetMeta(null, "deleted"); agEvents = []; agRender(); }
        agLoadTree();
      },
      attachBytes: agAttachFiles,
      openGoalEditor: () => {
        const card = agEl("ag-goal-card");
        const text = agEl("ag-goal-text");
        if (card) card.hidden = false;
        if (text) { text.focus(); text.select(); }
      },
      onApprovalKey: (allow) => {
        const btn = document.querySelector(
          allow ? "#ag-chat .agapprove .acts button.primary" : "#ag-chat .agapprove .acts button.danger",
        );
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      },
    });
    agUxApi.bindInteractive();
    if (!agEvents.length) {
      const box = agEl("ag-chat");
      if (box && box.querySelector(".agwelcome")) {
        agWelcomeHide();
        box.appendChild(agUxApi.buildWelcomeNode());
      }
    }
    return agUxApi;
  });
  return agUxImport;
}

function agEscape(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
/** GFM 表格：表头行 + `|---|:--:|` 分隔行才算表格，之后跟着的带 `|` 的行都是表体。
 *  只在纯文本行上生效（代码块在这之前已经被抽成占位符了，所以不会误伤代码里的 `|`）。
 *  单元内容不在这里做行内语法 —— 后面 `code` / `**粗体**` 的替换是在整串上做的，会一起处理。 */
function agMdTable(s) {
  const lines = s.split("\n");
  const out = [];
  // 分隔行必须带 `|`：否则单独一行 `---`（分隔线）会被当成单列表格
  const isDelim = (ln) =>
    ln.includes("-") && ln.includes("|") && /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(ln);
  const cells = (ln) => {
    // 先保护 `\|`（表格里写命令时经常有），再按 | 切
    const t = ln.trim().replace(/^\|/, "").replace(/\|$/, "").replace(/\\\|/g, "\u0000P\u0000");
    return t.split("|").map((c) => c.trim().replace(/\u0000P\u0000/g, "|"));
  };
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i];
    const delim = lines[i + 1];
    if (!head.includes("|") || delim == null || !isDelim(delim)) { out.push(head); continue; }
    const hcells = cells(head);
    const aligns = cells(delim).map((d) =>
      d.startsWith(":") && d.endsWith(":") ? "md-c" : d.endsWith(":") ? "md-r" : "");
    let j = i + 2;
    const rows = [];
    for (; j < lines.length; j++) {
      if (!lines[j].includes("|") || isDelim(lines[j])) break;
      rows.push(cells(lines[j]));
    }
    const al = (n) => (aligns[n] ? ' class="' + aligns[n] + '"' : "");
    let html = "<table><thead><tr>";
    hcells.forEach((c, n) => { html += "<th" + al(n) + ">" + c + "</th>"; });
    html += "</tr></thead><tbody>";
    for (const r of rows) {
      html += "<tr>";
      for (let n = 0; n < hcells.length; n++) html += "<td" + al(n) + ">" + (r[n] || "") + "</td>";
      html += "</tr>";
    }
    html += "</tbody></table>";
    out.push(html);            // 整段合成一行：bubble 是 white-space:pre-wrap，换行会变成空行
    i = j - 1;                 // 表体已经吃掉
  }
  return out.join("\n");
}

/** 轻量安全 markdown：代码块 / 表格 / 标题 / 引用 / 列表 / 链接 / 行内代码 / 粗斜删除线 */
const agMaterials = () => import("./agent-materials.js");
async function agAttachFiles(files) {
  if (!agMeta) await agNewSession(undefined, { keepInput:true });
  if (!agMeta) return;
  const sid = agMeta.id;
  await (await agMaterials()).attachFiles(sid, files, toast);
}
function agMd(text) {
  const visuals = [];
  let src = String(text == null ? "" : text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  src = src.replace(/```(?:visualize|kdock-viz)\s*\n([\s\S]*?)```/gi, (_m, config) => {
    const index = visuals.push(config.trim()) - 1;
    return `\u0000V${index}\u0000`;
  });
  src = src.replace(/```(?:svg|kdock-svg)\s*\n([\s\S]*?)```/gi, (full, markup) => {
    if (!/<svg[\s>]/i.test(markup)) return full;
    const index = visuals.push(JSON.stringify({ type: "svg", svg: markup.trim() })) - 1;
    return `\u0000V${index}\u0000`;
  });
  let s = agEscape(src);
  const blocks = [];
  s = s.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n?([\s\S]*?)```/g, (_m, lang, code) => {
    blocks.push({ lang: lang || "", code: code.replace(/\n$/, "") });
    return "\u0000B" + (blocks.length - 1) + "\u0000";
  });
  // 流式输出中未闭合的围栏代码块：先渲染成 <pre> 避免满屏裸反引号闪烁
  s = s.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]+)$/, (_m, lang, code) => {
    blocks.push({ lang: lang || "", code: code.replace(/\n$/, "") });
    return "\u0000B" + (blocks.length - 1) + "\u0000";
  });
  // 先保护行内代码，再做表格切分与块/行内排版（避免 `a|b` 拆裂表格、`**x**` 被误加粗）
  const inlines = [];
  s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
    inlines.push(code);
    return "\u0000I" + (inlines.length - 1) + "\u0000";
  });
  const maths = [];
  s = s.replace(/\$\$[^]*?\$\$|\\\[[^]*?\\\]|\\\(.+?\\\)|\$(?![\s$])[^$\n]+?\$/g, m => "\u0000M" + (maths.push(m)-1) + "\u0000");
  s = agMdTable(s);
  // 块级元素（标题 / 引用 / 列表 / 分隔线）
  s = s.split("\n").map((line) => {
    if (line.startsWith("<table>") || /^\u0000[BV]\d+\u0000$/.test(line.trim())) return line;
    const hm = /^(#{1,3})[ \t]+(.+)$/.exec(line);
    if (hm) return `<div class="agmd-h agmd-h${hm[1].length}">${hm[2]}</div>`;
    if (/^\s*(?:---|___|\*\*\*)\s*$/.test(line)) return '<hr class="agmd-hr">';
    const qm = /^&gt;[ \t]?(.*)$/.exec(line);
    if (qm) return `<div class="agmd-quote">${qm[1]}</div>`;
    const ul = /^([ \t]*)[-*•][ \t]+(.+)$/.exec(line);
    if (ul) return `<div class="agmd-li" style="--indent:${Math.min(4, Math.floor(ul[1].length / 2))}"><span class="agmd-bul">•</span><span>${ul[2]}</span></div>`;
    const ol = /^([ \t]*)(\d+\.)[ \t]+(.+)$/.exec(line);
    if (ol) return `<div class="agmd-li" style="--indent:${Math.min(4, Math.floor(ol[1].length / 2))}"><span class="agmd-bul">${ol[2]}</span><span>${ol[3]}</span></div>`;
    return line;
  }).join("\n");
  // 安全链接（仅允许 http/https，防止 javascript: 协议注入）
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)<>"]+)\)/g, (_m, label, url) =>
    `<a class="agmd-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  s = s.replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s.,;:!?）)])/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/\u0000I(\d+)\u0000/g, (_m, i) => "<code>" + inlines[Number(i)] + "</code>");
  s = s.replace(/\u0000B(\d+)\u0000/g, (_m, i) => {
    const b = blocks[Number(i)];
    const attr = b.lang ? ` data-lang="${b.lang}"` : "";
    return `<pre${attr}>${b.code}</pre>`;
  });
  s = s.replace(/\u0000V(\d+)\u0000/g, (_m, i) =>
    `<div class="agvizmount" data-viz="${encodeURIComponent(visuals[Number(i)] || "")}"></div>`);
  return s.replace(/\u0000M(\d+)\u0000/g, (_,i) => '<span class="agmath">' + (maths[i] || "") + "</span>");
}

let agVisualImport = null;
function agDecorateCodeBlocks(root) {
  if (!root?.querySelector("pre:not([data-copy-ready])")) return;
  agRailImport ||= import("./agent-rail.js");
  agRailImport
    .then(({ decorateCodeBlocks }) => decorateCodeBlocks(root))
    .catch(() => {});
}

function agDecorateAssistant(root) {
  if (root.querySelector(".agmath, pre[data-lang], .agvizmount") || root.textContent.includes("#p")) {
    const sid = agMeta?.id;
    agMaterials().then(m => m.decorate(root, sid, toast)).catch(e=>toast(String(e)));
  }
  agDecorateCodeBlocks(root);
  if (!root?.querySelector(".agvizmount")) return;
  agVisualImport ||= import("./agent-visualize.js");
  agVisualImport
    .then(({ renderVisualizations }) => renderVisualizations(root))
    .catch(() => {});
}

const agHasProvider = () => !!(agCfg && Array.isArray(agCfg.providers) && agCfg.providers.length > 0);
/** 运行中**不再禁用**输入：这时候发出去 = "补充"，后端排队、在这一轮的下一个步骤并入（和 codex 一样）。
 *  函数名保留（调用点多）。 */
function agSetSendDisabled(on) {
  const b = agEl("ag-send");
  if (!b) return;
  const stopping = !!(agMeta && agStoppingSessions.has(agMeta.id));
  const rawInput = (agEl("ag-input")?.value || "").trim();
  const noModel = !agHasProvider() && !rawInput.startsWith("/");
  b.disabled = stopping || noModel;
  b.textContent = en(stopping ? "正在停止…" : on ? "补充" : "发送");
  b.title = stopping ? en("正在停止…")
    : noModel ? en("先在设置里添加一个模型")
      : on ? en("agent 正在跑：发出去不会打断输出，会在这一轮的下一个步骤并入") : "";
  const t = agEl("ag-input");
  if (t) t.disabled = stopping;
}

// 状态灯：空闲 = 绿灯，思考中/跑工具 = 转圈，出错 = 红点，等你批准 = 黄点。
// 文字不再显示，改成 tooltip（详细信息仍然能看）；后面还能挂一个"未读回复"的灰色角标。
let agStateText = "";
let agStateKind = "";
let agUnread = 0;
function agStatePaint() {
  const el = agEl("ag-state");
  if (!el) return;
  el.className = "agst" + (agStateKind ? " " + agStateKind : "");
  el.title = agStateText;
  el.innerHTML = '<span class="led"></span><span class="spin"></span>' +
    (agUnread ? `<span class="badge" title="${en("有未读回复")}">${agUnread > 9 ? "9+" : agUnread}</span>` : "");
}
function agState(text, cls) {
  agStateText = text ? en(text) : "";
  agStateKind = cls === "ok" ? "busy" : cls === "err" ? "err" : cls === "wait" ? "wait" : "";
  agStatePaint();
}

function agPaintRunUi() {
  const stopping = !!(agMeta && agStoppingSessions.has(agMeta.id));
  const waitingApproval = !stopping && agRunning && !!(agMeta && agHasPendingApproval(agMeta.id));
  const ui = agentRunPresentation({ running: agRunning, stopping });
  if (waitingApproval) agState("等你批准…", "wait");
  else agState(ui.text, ui.kind);
  const stop = agEl("ag-stop");
  if (stop) {
    stop.hidden = !ui.stopVisible;
    stop.disabled = ui.stopDisabled;
    stop.textContent = ui.stopDisabled ? en(ui.stopLabel) : "⏹ " + en(ui.stopLabel);
  }
  agSetSendDisabled(agRunning);
}

function agClearIdleStopping() {
  for (const sid of agStoppingSessions) {
    if (!agRunSessions.has(sid)) agStoppingSessions.delete(sid);
  }
}
/** agent 页现在是不是可见（用户有没有可能正看着它） */
const agAgentVisible = () => { const p = document.querySelector('.workpane[data-work="agent"]'); return !!p && !p.hidden; };
const agWatching = () => agAgentVisible() && !document.hidden && document.hasFocus();
function agUnreadBump() { agUnread = Math.min(99, agUnread + 1); agStatePaint(); }
function agUnreadClear() { if (!agUnread) return; agUnread = 0; agStatePaint(); }

// ---- 4a：思考过程块（像 Codex：思考时展开、正文开始后自动收起）----
function agThinkPaint() {
  const n = agThinkNode;
  if (!n || !n.isConnected) return;
  const lb = n.querySelector(".lb");
  const n2 = agReasonText.trim().length;
  if (lb) lb.textContent = n2 ? `${en("已思考")} ${n2} 字` : en("思考中…");
  const bd = n.querySelector(".bd");
  if (bd) bd.textContent = agReasonText;
}
function agThinkBind(node) {
  const th = node.querySelector(".th");
  if (th) th.onclick = () => {
    node.classList.toggle("open");
    const c = node.querySelector(".chev");
    if (c) c.textContent = node.classList.contains("open") ? "▾" : "▸";
  };
}
function agThinkEnsure() {
  if (agThinkNode && agThinkNode.isConnected) return agThinkNode;
  const box = agEl("ag-chat");
  if (!box) return null;
  const node = document.createElement("div");
  node.className = "agthink open busy";
  node.innerHTML =
    '<div class="th"><span class="spin"></span><span class="lb"></span><span class="grow"></span><span class="chev">▾</span></div>' +
    '<div class="bd"></div>';
  agThinkBind(node);
  box.appendChild(node);
  agThinkNode = node;
  agThinkPaint();
  return node;
}
/** 正文开始 / 这一段结束：收起思考块（没内容的直接删掉） */
function agThinkSettle() {
  if (agReasonRaf) { cancelAnimationFrame(agReasonRaf); agReasonRaf = 0; }
  if (agThinkNode && agReasonText) agThinkPaint();
  const n = agThinkNode;
  agThinkNode = null;
  agReasonText = "";
  if (!n || !n.isConnected) return;
  const bd = n.querySelector(".bd");
  const text = bd ? bd.textContent.trim() : "";
  if (!text) { n.remove(); return; }
  n.classList.remove("busy", "open");
  const c = n.querySelector(".chev");
  if (c) c.textContent = "▸";
  const lb = n.querySelector(".lb");
  if (lb) lb.textContent = `${en("已思考")} ${text.length} 字`;
}
/** 历史里的思考过程：渲染成一个默认收起的块 */
function agThinkNodeFrom(text) {
  const node = document.createElement("div");
  node.className = "agthink";
  node.innerHTML =
    '<div class="th"><span class="lb"></span><span class="grow"></span><span class="chev">▸</span></div><div class="bd"></div>';
  const t = String(text).trim();
  node.querySelector(".lb").textContent = `${en("思考过程")} · ${t.length} 字`;
  node.querySelector(".bd").textContent = t;
  agThinkBind(node);
  return node;
}

function agScrollTail(force) {
  if (agUxApi) { agUxApi.scrollTail(force); return; }
  const box = agEl("ag-chat");
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  if (force || nearBottom) box.scrollTop = box.scrollHeight;
}

/** 每条回复下面那行小字：**当时**用的模型 + 回复完成时间。
 *  模型是后端往会话里记的（`Event::Assistant.model`），所以翻历史也准；
 *  老会话没这个字段就只显示时间（时间取事件落盘时的 ts）。 */
function agMsgMetaText(ev, running = false) {
  return assistantMetaText(ev, running);
}

function agMetaNode(text, title) {
  if (!text) return null;
  const meta = document.createElement("div");
  meta.className = "agmeta";
  meta.textContent = text;
  if (title) meta.title = title;
  return meta;
}

function agMsgNode(kind, text, ev, opts = {}) {
  const wrap = document.createElement("div");
  wrap.className = "agmsg " + kind;
  const head = document.createElement("div");
  head.className = "head";
  const who = document.createElement("span");
  who.className = "who";
  if (kind === "user") {
    if (ev && ev.queued) {
      who.textContent = en("排队中 · 下一步并入");
      head.appendChild(who);
    }
  } else {
    who.textContent = sessionSpeaker(agMeta, kind);
    head.appendChild(who);
  }
  const body = document.createElement("div");
  body.className = "bubble";
  if (kind === "assistant") body.innerHTML = agMd(text);
  else {
    body.textContent = text;
    if (kind === "user" && text.includes(".kdock-attachments/")) {
      const sid = agMeta?.id;
      agMaterials().then(m=>m.references(body,sid,toast));
    }
  }
  if (kind === "assistant") agDecorateAssistant(body);
  if (head.childNodes.length) wrap.appendChild(head);
  wrap.appendChild(body);
  if (kind === "user") {
    const mt = eventTimeText(ev && ev.ts);
    if (mt) {
      const meta = agMetaNode(mt, en("发送时间"));
      if (meta) wrap.appendChild(meta);
    }
  } else if (kind === "assistant") {
    let mt = agMsgMetaText(ev, !!opts.running);
    if (!opts.running && Number(opts.durationMs) > 0) {
      const duration = agActivityDuration(Number(opts.durationMs));
      if (duration) mt = [mt, `${en("本轮用时")} ${duration}`].filter(Boolean).join(" · ");
    }
    if (mt) {
      const meta = agMetaNode(mt, en("模型") + " · " + en("回复完成时间"));
      if (meta) wrap.appendChild(meta);
    }
  }
  agUxApi?.enhanceMessageNode(wrap, kind, text, ev, opts);
  return wrap;
}

function agToolNode(ev) {
  const wrap = document.createElement("div");
  wrap.className = "agtool" + (ev.ok === false ? " bad" : ev.ok ? " ok" : "");
  const head = document.createElement("div");
  head.className = "th";
  const nm = document.createElement("span");
  nm.className = "nm";
  nm.textContent = ev.name;
  const summary = agArgSummary(ev.name, ev.args);
  const asum = document.createElement("span");
  asum.className = "asum";
  asum.textContent = summary;
  asum.title = summary;
  const st = document.createElement("span");
  st.className = "st";
  st.textContent = ev.ok === false ? en("失败") : ev.ok ? en("完成") : en("执行中…");
  head.appendChild(nm);
  if (summary) head.appendChild(asum);
  head.appendChild(st);
  const bd = document.createElement("div");
  bd.className = "bd";
  const args = ev.args || {};
  if (Object.keys(args).length) {
    const argBox = document.createElement("details");
    argBox.className = "agargs";
    const argSum = document.createElement("summary");
    argSum.textContent = en("参数") + " · " + Object.keys(args).length + " " + en("个字段");
    const argPre = document.createElement("pre");
    argPre.textContent = JSON.stringify(args, null, 2);
    argBox.appendChild(argSum);
    argBox.appendChild(argPre);
    bd.appendChild(argBox);
  }
  if (ev.text != null) {
    bd.appendChild(agToolResult(ev.text, ev.ok === false));
  }
  head.onclick = () => wrap.classList.toggle("open");
  wrap.appendChild(head);
  wrap.appendChild(bd);
  if (ev.ok === false) wrap.classList.add("open");
  return wrap;
}

/** 参数摘要：只露 3 个关键值，避免一长串 JSON 占屏 */
function agArgSummary(tool, args) {
  return summarizeToolArgs(tool, args) || en("无");
}

function agExitBadge(text) {
  const m = String(text).match(/(?:^|\n)(?:exit=|退出码\s*)(-?\d+)/);
  if (!m) return null;
  const el = document.createElement("span");
  el.className = "agcode " + (Number(m[1]) === 0 ? "ok" : "bad");
  el.textContent = `${en("退出码")} ${m[1]} · ${Number(m[1]) === 0 ? en("成功") : en("失败")}`;
  return el;
}

function agParseBinary(text) {
  const m = String(text).match(/^\(二进制\s+(\d+)\s*字节\)\s*\nHEX:\s*([0-9A-Fa-f\s]+)/);
  if (!m) return null;
  const hex = m[2].replace(/\s+/g, "");
  const bytes = [];
  for (let i = 0; i + 1 < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  return { count: Number(m[1]), bytes };
}

function agHexView(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const row = bytes.slice(i, i + 16);
    const hx = row.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ").padEnd(47, " ");
    const asc = row.map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${i.toString(16).padStart(8, "0")}  ${hx}  |${asc}|`);
  }
  return lines.join("\n");
}

function agTextView(bytes) {
  let s = "";
  try {
    s = new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
  } catch (_) {
    s = bytes.map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".")).join("");
  }
  return s.replace(/[^\x09\x0a\x0d\x20-\x7e\u0080-\uffff]/g, ".");
}

/** 把路径从工具输出里拣出来，提供“打开文件/目录”按钮 */
function agToolPaths(text) {
  const s = String(text || "");
  const re = /([A-Za-z]:\\[^\r\n"'<>|]+|\/(?:[^\s"'<>|]+\/)*[^\s"'<>|]+)/g;
  const out = [];
  for (const m of s.matchAll(re)) {
    let p = m[1].replace(/[，。；,;:：)）\]】]+$/, "").trim();
    if (p.length < 4 || out.includes(p)) continue;
    out.push(p);
    if (out.length >= 3) break;
  }
  return out;
}

function agToolbar(raw) {
  const bar = document.createElement("div");
  bar.className = "agtoolbar";
  const copy = document.createElement("button");
  copy.className = "btn tiny";
  copy.textContent = en("复制");
  copy.onclick = async (e) => {
    e.stopPropagation();
    try { await navigator.clipboard.writeText(raw); toast(en("已复制")); }
    catch (_) { toast(en("复制失败")); }
  };
  bar.appendChild(copy);
  for (const p of agToolPaths(raw)) {
    const b = document.createElement("button");
    b.className = "btn tiny";
    b.textContent = /tool-output/i.test(p) ? en("打开全文") : en("打开路径");
    b.title = p;
    b.onclick = (e) => {
      e.stopPropagation();
      invoke("browser_open_external", { path: p }).catch((err) => toast(String(err)));
    };
    bar.appendChild(b);
  }
  return bar;
}

function agParseTable(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].includes("|")) continue;
    if (!/^\s*\|?[\s:|-]+\|/.test(lines[i + 1]) || !lines[i + 1].includes("|")) continue;
    const head = lines[i].replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((x) => x.trim());
    const rows = [];
    let j = i + 2;
    for (; j < lines.length && lines[j].includes("|"); j++) {
      rows.push(lines[j].replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((x) => x.trim()));
    }
    if (head.length && rows.length) {
      const before = lines.slice(0, i).join("\n").trim();
      const after = lines.slice(j).join("\n").trim();
      return { head, rows, before, after };
    }
  }
  return null;
}

function agDiffNode(raw) {
  const pre = document.createElement("pre");
  pre.className = "agdiff";
  for (const line of raw.split(/\r?\n/)) {
    const span = document.createElement("span");
    span.textContent = line + "\n";
    if (/^diff --git|^index |^--- |^\+\+\+ /.test(line)) span.className = "meta";
    else if (/^@@/.test(line)) span.className = "hunk";
    else if (line.startsWith("+")) span.className = "add";
    else if (line.startsWith("-")) span.className = "del";
    pre.appendChild(span);
  }
  return pre;
}

function agToolResult(text, forceOpen) {
  const raw = String(text == null ? "" : text);
  const box = document.createElement("div");
  box.className = "agresult";
  const code = agExitBadge(raw);
  if (code) box.appendChild(code);
  const bin = agParseBinary(raw);
  if (bin) {
    const bar = document.createElement("div");
    bar.className = "agtoolbar";
    const hexBtn = document.createElement("button");
    const textBtn = document.createElement("button");
    hexBtn.className = "btn tiny on";
    textBtn.className = "btn tiny";
    hexBtn.textContent = "HEX";
    textBtn.textContent = en("文本");
    const pre = document.createElement("pre");
    pre.className = "agbinary";
    const paint = (mode) => {
      hexBtn.classList.toggle("on", mode === "hex");
      textBtn.classList.toggle("on", mode === "text");
      pre.textContent = mode === "hex"
        ? `${en("二进制")} ${bin.count} ${en("字节")} / HEX\n${agHexView(bin.bytes)}`
        : `${en("二进制")} ${bin.count} ${en("字节")} / ${en("文本预览（仅可打印字符）")}\n${agTextView(bin.bytes)}`;
    };
    hexBtn.onclick = (e) => { e.stopPropagation(); paint("hex"); };
    textBtn.onclick = (e) => { e.stopPropagation(); paint("text"); };
    bar.append(hexBtn, textBtn);
    for (const b of [...agToolbar(raw).children]) bar.appendChild(b);
    box.append(bar, pre);
    paint("hex");
    return box;
  }
  box.appendChild(agToolbar(raw));
  const long = raw.length > 700;
  const details = document.createElement("details");
  details.className = "agout";
  details.open = forceOpen || !long;
  const sum = document.createElement("summary");
  sum.textContent = `${en("输出")} · ${raw.length} ${en("字符")}${long ? " · " + en("点击展开") : ""}`;
  details.appendChild(sum);

  const isDiff = /^diff --git/m.test(raw) || (/^--- /m.test(raw) && /^\+\+\+ /m.test(raw) && /^@@/m.test(raw));
  const table = !isDiff && agParseTable(raw);
  if (isDiff) {
    details.appendChild(agDiffNode(raw));
  } else if (table) {
    if (table.before) {
      const preB = document.createElement("pre");
      preB.textContent = table.before;
      details.appendChild(preB);
    }
    const t = document.createElement("table");
    t.className = "agtable";
    const tr = document.createElement("tr");
    for (const h of table.head) { const th = document.createElement("th"); th.textContent = h; tr.appendChild(th); }
    t.appendChild(tr);
    for (const row of table.rows) {
      const rr = document.createElement("tr");
      for (const cell of row) { const td = document.createElement("td"); td.textContent = cell; rr.appendChild(td); }
      t.appendChild(rr);
    }
    details.appendChild(t);
    if (table.after) {
      const preA = document.createElement("pre");
      preA.textContent = table.after;
      details.appendChild(preA);
    }
  } else {
    const pre = document.createElement("pre");
    pre.textContent = raw;
    details.appendChild(pre);
  }
  box.appendChild(details);
  return box;
}

/**
 * 连续的若干次工具调用合成一张"工具调用 ×N"卡（点开才看细节）—— 跟 codex 一样。
 * 只要中间隔了一条有正文的消息，就会被拆成两组（因为 agRender 只在连续区间里成组）。
 */
function agToolGroupNode(group) {
  const items = [];
  const byId = {};
  for (const ev of group) {
    if (ev.type === "tool_call") {
      const it = { call: ev, result: null };
      byId[ev.id] = it;
      items.push(it);
    } else {
      const it = byId[ev.id];
      if (it) it.result = ev;
      else items.push({ call: { id: ev.id, name: ev.name, args: ev.args || {} }, result: ev });
    }
  }
  const cards = items.map((it) => agToolNode({
    name: it.call.name,
    args: it.call.args || {},
    ok: it.result ? it.result.ok : undefined,
    text: it.result ? it.result.text : undefined,
  }));
  if (items.length === 1) return cards[0];
  const wrap = document.createElement("div");
  wrap.className = "agtoolgroup";
  const head = document.createElement("div");
  head.className = "ghead";
  const nm = document.createElement("span");
  nm.className = "gname";
  nm.textContent = `${en("工具调用")} ×${items.length}`;
  const list = document.createElement("span");
  list.className = "glist";
  list.textContent = items.map((it) => it.call.name).join(" · ");
  const st = document.createElement("span");
  st.className = "gst";
  const bad = items.filter((it) => it.result && it.result.ok === false).length;
  const pending = items.filter((it) => !it.result).length;
  st.textContent = pending ? `${en("执行中")} ${pending}` : (bad ? `${bad} ${en("个失败")}` : en("全部完成"));
  if (bad) st.classList.add("bad");
  head.appendChild(nm); head.appendChild(list); head.appendChild(st);
  const body = document.createElement("div");
  body.className = "gbody";
  for (const c of cards) body.appendChild(c);
  head.onclick = () => wrap.classList.toggle("open");
  wrap.appendChild(head);
  wrap.appendChild(body);
  if (bad) wrap.classList.add("open");
  return wrap;
}

function agActivityDuration(ms) {
  if (!(ms > 0)) return "";
  if (ms < 1000) return "<1s";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

let agLiveDurTimer = null;
function agSyncLiveDurations() {
  const nodes = document.querySelectorAll("#ag-chat .agactivity.live .gst[data-live-start]");
  if (!agRunning || !nodes.length) {
    if (agLiveDurTimer) {
      clearInterval(agLiveDurTimer);
      agLiveDurTimer = null;
    }
    return;
  }
  const now = Date.now();
  for (const el of nodes) {
    const start = Number(el.dataset.liveStart || 0);
    const prefix = el.dataset.livePrefix || "";
    if (!start) continue;
    const dur = agActivityDuration(Math.max(0, now - start));
    el.textContent = dur ? `${prefix} · ${dur}` : prefix;
  }
  if (!agLiveDurTimer) {
    agLiveDurTimer = setInterval(agSyncLiveDurations, 1000);
  }
}

/** One Codex-style activity block for a complete assistant turn. */
function agActivityNode(events, title = "", isLive = agRunning) {
  const items = buildActivityItems(events);
  if (!items.length) return null;
  const stats = summarizeActivity(items);
  const wrap = document.createElement("div");
  wrap.className = "agtoolgroup agactivity";
  if (stats.pending && isLive) wrap.classList.add("live");
  if (stats.failures) wrap.classList.add("bad");
  const head = document.createElement("div");
  head.className = "ghead";
  const name = document.createElement("span");
  name.className = "gname";
  const label = title || en("本轮活动");
  name.textContent = stats.tools
    ? `${label} · ${stats.tools} ${en("次工具")}`
    : label;
  const list = document.createElement("span");
  list.className = "glist";
  const names = stats.names.slice(0, 3).map(([tool, count]) => `${tool}×${count}`).join(" · ");
  list.textContent = [names, stats.reasons ? `${en("思考")}×${stats.reasons}` : ""]
    .filter(Boolean)
    .join(" · ");
  const status = document.createElement("span");
  status.className = "gst" + (stats.failures ? " bad" : "");
  const livePrefix = stats.pending
    ? (isLive ? `${en("进行中")} ${stats.pending}` : en("已中断"))
    : stats.failures
      ? `${stats.failures} ${en("个失败")}`
      : en("完成");
  let firstTs = 0;
  for (const it of items) {
    const ts = Number(it.ts || it.callTs || 0);
    if (ts > 0 && (!firstTs || ts < firstTs)) firstTs = ts;
  }
  const duration = stats.pending && isLive && firstTs
    ? agActivityDuration(Math.max(0, Date.now() - firstTs))
    : agActivityDuration(stats.durationMs);
  status.textContent = duration ? `${livePrefix} · ${duration}` : livePrefix;
  if (stats.pending && isLive && firstTs) {
    status.dataset.liveStart = String(firstTs);
    status.dataset.livePrefix = livePrefix;
    queueMicrotask(agSyncLiveDurations);
  }
  head.append(name, list, status);
  const body = document.createElement("div");
  body.className = "gbody";
  for (const item of items) {
    if (item.kind === "reasoning") {
      body.appendChild(agThinkNodeFrom(item.text));
      continue;
    }
    const node = agToolNode({
      name: item.name,
      args: item.args,
      ok: item.result ? item.result.ok : undefined,
      text: item.result ? item.result.text : undefined,
    });
    if (item.id) {
      agToolArgs[item.id] = item.args;
      agToolCards[item.id] = node;
    }
    body.appendChild(node);
  }
  head.onclick = () => wrap.classList.toggle("open");
  wrap.append(head, body);
  if (stats.failures > 0) wrap.classList.add("open");
  return wrap;
}

/** Completed turns keep the final answer visible and fold all intermediate
 *  reasoning/tool/intermediate assistant text behind one compact header. */
function agRenderableProcessParts(parts) {
  return (parts || []).filter((part) => {
    if (part.kind === "activity") return part.events && part.events.length;
    return ["assistant", "tool_call", "tool_result", "note", "summary", "err"]
      .includes(part.event && part.event.type);
  });
}

function agTurnProcessNode(turn) {
  const processParts = agRenderableProcessParts(turn && turn.processParts);
  if (!processParts.length) return null;
  const items = buildActivityItems(turn.processEvents);
  const stats = summarizeActivity(items);
  const wrap = document.createElement("div");
  wrap.className = "agtoolgroup agturnprocess";
  if (stats.failures) wrap.classList.add("bad");

  const head = document.createElement("div");
  head.className = "ghead";
  const name = document.createElement("span");
  name.className = "gname";
  name.textContent = en("本轮过程");
  const list = document.createElement("span");
  list.className = "glist";
  const bits = [];
  if (stats.tools) bits.push(`${stats.tools} ${en("次工具")}`);
  if (stats.reasons) bits.push(`${en("思考")}×${stats.reasons}`);
  list.textContent = bits.join(" · ");
  const status = document.createElement("span");
  status.className = "gst" + (stats.failures ? " bad" : "");
  const duration = agActivityDuration(turn.durationMs);
  const turnActive = !turn.complete && agRunning;
  status.textContent = [
    stats.failures ? `${stats.failures} ${en("个失败")}` : "",
    stats.pending ? (turnActive ? `${en("进行中")} ${stats.pending}` : en("已中断")) : "",
    duration,
  ].filter(Boolean).join(" · ") || en("已折叠");
  head.append(name, list, status);

  const body = document.createElement("div");
  body.className = "gbody";
  for (const part of processParts) {
    if (part.kind === "activity") {
      const activity = agActivityNode(part.events, en("步骤"), turnActive);
      if (activity) body.appendChild(activity);
    } else {
      agAppendEvent(part.event, false, { running: true, target: body });
    }
  }
  head.onclick = () => wrap.classList.toggle("open");
  wrap.append(head, body);
  if (stats.failures > 0) wrap.classList.add("open");
  return wrap;
}

function agTurnNode(turn) {
  const wrap = document.createElement("div");
  wrap.className = "agturnblock";
  wrap.appendChild(agMsgNode("user", turn.user.text, turn.user));
  if (turn.complete) {
    const processNode = agTurnProcessNode(turn);
    if (processNode) wrap.appendChild(processNode);
    if (turn.finalEvent) {
      wrap.appendChild(agMsgNode(
        "assistant",
        turn.finalEvent.text,
        turn.finalEvent,
        { running: false, durationMs: turn.durationMs, retryPrompt: turn.user?.text || "" },
      ));
    }
    if (turn.errorEvent) {
      wrap.appendChild(agMsgNode(
        "err",
        turn.errorEvent.text,
        turn.errorEvent,
        { running: false, retryPrompt: turn.user?.text || "" },
      ));
    }
  } else {
    for (const part of agRenderableProcessParts(turn.processParts)) {
      if (part.kind === "activity") {
        const activity = agActivityNode(part.events);
        if (activity) wrap.appendChild(activity);
      } else {
        agAppendEvent(part.event, false, { running: true, target: wrap });
      }
    }
  }
  return wrap;
}

function agWelcomeNode() {
  if (agUxApi) return agUxApi.buildWelcomeNode();
  const welcome = document.createElement("div");
  welcome.className = "agwelcome";
  const title = document.createElement("div");
  title.className = "agwelcome-title";
  title.textContent = en("和 KDock 一起工作");
  const sub = document.createElement("div");
  sub.className = "agwelcome-sub";
  sub.textContent = en("把目标说出来，KDock 会和你一起推进。");
  welcome.append(title, sub);
  if (agCfg && !(agCfg.providers || []).length) {
    const hint = document.createElement("div");
    hint.className = "agwelcome-hint";
    hint.textContent = en("先在设置里选择一个模型。");
    welcome.appendChild(hint);
  }
  return welcome;
}

function agWelcomeHide() {
  const box = agEl("ag-chat") || agChatEl;
  if (!box) return;
  box.querySelectorAll(".agwelcome").forEach((n) => n.remove());
}

/** 欢迎页只在“这个会话还没有任何消息”时出现。
 *  以前还看输入框有没有内容：打字打到一半欢迎页就没了，删光又冒回来 —— 那是抖的。
 *  现在只认消息本身：第一条消息发出去（agEvents 有内容）才收起来。 */
function agSyncWelcome() {
  const box = agEl("ag-chat") || agChatEl;
  if (!box) return;
  if (!agEvents.length) {
    if (!box.querySelector(".agwelcome")) box.appendChild(agWelcomeNode());
  } else {
    agWelcomeHide();
  }
}

// 待处理审批（按 session 分组保存，agRender() 或切换会话再切回时自动恢复卡片）
const agApprovals = new Map();
function agHasPendingApproval(sid) {
  const list = agApprovals.get(sid);
  return !!(list && list.some((a) => !a.resolved));
}
function agClearSessionApprovals(sid, statusText) {
  const list = agApprovals.get(sid);
  if (list) {
    for (const item of list) {
      if (!item.resolved) { item.resolved = true; item.statusText = statusText || en("已停止"); }
    }
    agApprovals.delete(sid);
  }
  agRenderTree();
}
function agBuildApprovalCard(item) {
  const card = document.createElement("div");
  card.className = "agapprove";
  card.dataset.approvalId = item.id || "";
  const ttl = document.createElement("div");
  ttl.className = "ttl";
  ttl.textContent = `${en("要执行")}「${item.tool}」，${en("允许吗？")}`;
  const pre = document.createElement("pre");
  const args = item.args || {};
  const cmdStr = String(args.cmd || "").trim();
  if (cmdStr && ["local_run", "workspace_run", "workspace_test", "ssh_run"].includes(item.tool)) {
    const meta = [];
    if (args.cwd) meta.push(`cwd: ${args.cwd}`);
    if (args.timeout_ms) meta.push(`timeout: ${args.timeout_ms}ms`);
    pre.textContent = (meta.length ? `# ${meta.join(" · ")}\n` : "") + `$ ${cmdStr}`;
  } else {
    pre.textContent = JSON.stringify(args, null, 2);
  }
  const acts = document.createElement("div");
  acts.className = "acts";
  if (item.resolved) {
    const sp = document.createElement("span");
    sp.className = "hint";
    sp.textContent = item.statusText || en("已处理");
    acts.appendChild(sp);
  } else {
    const yes = document.createElement("button");
    yes.type = "button";
    yes.className = "btn small primary"; yes.textContent = `${en("允许")} (Y)`;
    const no = document.createElement("button");
    no.type = "button";
    no.className = "btn small danger"; no.textContent = `${en("拒绝")} (N)`;
    const always = document.createElement("button");
    always.type = "button";
    always.className = "btn small";
    always.textContent = en("本会话都允许");
    always.title = `${en("这个会话里再遇到")}「${item.tool}」${en("就直接放行，不再问")}`;
    const buttons = [yes, always, no];
    const done = async (ok, alwaysValue) => {
      if (item.busy || item.resolved) return;
      item.busy = true;
      buttons.forEach((b) => { b.disabled = true; });
      try {
        const res = await invoke("agent_approval_result", {
          id: item.id,
          ok,
          always: alwaysValue || null,
          session: alwaysValue ? (item.session || (agMeta && agMeta.id) || null) : null,
        });
        item.resolved = true;
        if (res && res.ok === false) {
          item.statusText = res.reason ? en(res.reason) : en("这条审批已失效");
        } else {
          item.statusText = ok
            ? (alwaysValue
              ? `${en("已允许")}（${en("本会话内不再问")} ${String(alwaysValue).replace(/^cmd:/, en("命令") + " ")}）`
              : en("已允许"))
            : en("已拒绝");
        }
        const liveActs = acts.isConnected
          ? acts
          : document.querySelector(`#ag-chat .agapprove[data-approval-id="${CSS.escape(item.id || "")}"] .acts`);
        if (liveActs) {
          liveActs.textContent = "";
          const sp = document.createElement("span");
          sp.className = "hint";
          sp.textContent = item.statusText;
          liveActs.appendChild(sp);
        }
        const list = agApprovals.get(item.session);
        if (list) {
          const rest = list.filter((x) => !x.resolved);
          if (rest.length) agApprovals.set(item.session, rest);
          else agApprovals.delete(item.session);
        }
        agRenderTree();
        if (agMeta && item.session === agMeta.id && agRunning && !agStoppingSessions.has(item.session)) {
          agPaintRunUi();
        }
      } catch (err) {
        item.busy = false;
        const liveActs = acts.isConnected
          ? acts
          : document.querySelector(`#ag-chat .agapprove[data-approval-id="${CSS.escape(item.id || "")}"] .acts`);
        (liveActs ? [...liveActs.querySelectorAll("button")] : buttons).forEach((b) => { b.disabled = false; });
        toast(en("审批提交失败：") + String(err), true);
      }
    };
    yes.onclick = () => done(true, null);
    always.onclick = () => done(true, item.tool);
    no.onclick = () => done(false, null);
    acts.appendChild(yes); acts.appendChild(always); acts.appendChild(no);
    if (cmdStr && ["local_run", "workspace_run", "workspace_test", "ssh_run"].includes(item.tool)) {
      const prefix = cmdStr.split(/\s+/).slice(0, 2).join(" ");
      const cmdAlways = document.createElement("button");
      cmdAlways.type = "button";
      cmdAlways.className = "btn small";
      cmdAlways.textContent = en("允许这类命令");
      cmdAlways.title = `${en("本会话里以")}「${prefix}」${en("开头的命令不再问")}`;
      cmdAlways.onclick = () => done(true, "cmd:" + prefix);
      buttons.push(cmdAlways);
      acts.appendChild(cmdAlways);
    }
    if (item.busy) buttons.forEach((b) => { b.disabled = true; });
  }
  card.append(ttl, pre, acts);
  return card;
}

function agRender() {
  const box = agEl("ag-chat");
  if (!box) return;
  const keepTop = box.scrollTop;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.innerHTML = "";
  agChatEl = box;
  agToolCards = {};
  agToolArgs = {};
  for (const part of partitionAgentTurns(agEvents, agRunning)) {
    if (part.kind === "turn") {
      const node = agTurnNode(part);
      if (part.user && part.user.queued) node.classList.add("queued");
      box.appendChild(node);
    } else {
      agAppendEvent(part.event, false);
    }
  }
  // 恢复当前会话挂起中的审批卡片（避免 tool_call/agRender 重绘把审批卡片冲掉）
  const pendingApprovals = agMeta ? (agApprovals.get(agMeta.id) || []).filter((a) => !a.resolved) : [];
  for (const item of pendingApprovals) {
    box.appendChild(agBuildApprovalCard(item));
  }
  agSyncWelcome();
  if (agCfg && !(agCfg.providers || []).length && agEvents.length) {
    const hint = document.createElement("div");
    hint.className = "agmsg note";
    const h = document.createElement("div");
    h.className = "head";
    const w = document.createElement("span");
    w.className = "who";
    w.textContent = "提示";
    h.appendChild(w);
    const b = document.createElement("div");
    b.className = "bubble";
    b.textContent = en("先在设置里选择一个模型。");
    hint.appendChild(h);
    hint.appendChild(b);
    box.appendChild(hint);
  }
  if (atBottom) box.scrollTop = box.scrollHeight;
  else box.scrollTop = keepTop;
  agUpdateHeader();
  agBuildRail();
  agUxApi?.syncJumpButton();
}

let streamed = false;
let agChatEl = null;

function agAppendEvent(ev, scroll = true, opts = {}) {
  const box = opts.target || agEl("ag-chat") || agChatEl;
  if (!box) return;
  agWelcomeHide();
  const t = ev.type || ev;
  if (t === "user") {
    const node = agMsgNode("user", ev.text, ev, opts);
    if (ev.queued) node.classList.add("queued");     // 跑着的时候补充的那条：标"排队中"
    box.appendChild(node);
  }
  else if (t === "assistant") {
    if (String(ev.reasoning || "").trim()) box.appendChild(agThinkNodeFrom(ev.reasoning));
    if (String(ev.text || "").trim()) box.appendChild(agMsgNode("assistant", ev.text, ev, opts));
  } else if (t === "tool_call") {
    agToolArgs[ev.id] = ev.args || {};
    const node = agToolNode({ name: ev.name, args: ev.args });
    agToolCards[ev.id] = node;
    box.appendChild(node);
  } else if (t === "tool_result") {
    const old = agToolCards[ev.id];
    const args = ev.args || agToolArgs[ev.id] || {};
    agToolArgs[ev.id] = args;
    const node = agToolNode({ name: ev.name, args, ok: ev.ok, text: ev.text });
    if (old && old.parentNode) old.parentNode.replaceChild(node, old);
    else box.appendChild(node);
    agToolCards[ev.id] = node;
  } else if (t === "note") box.appendChild(agMsgNode("note", ev.text));
  else if (t === "err") box.appendChild(agMsgNode("err", ev.text, ev, opts));
  else if (t === "summary") box.appendChild(agMsgNode("note", "（已压缩） " + ev.text));
  if (scroll) agScrollTail(false);
}

// ---------- 工作区 / 对话（像 Codex：左栏是 工作区 -> 对话） ----------
let agWorkspaces = [];
/** 谁在什么时候换了"当前对话"——出问题时一看便知（window.__agMeta） */
function agSetMeta(m, why) {
  window.__agMeta = (window.__agMeta || []).concat([why + ":" + (m && m.id ? String(m.id).slice(-6) : "null")]);
  if (window.__agMeta.length > 50) window.__agMeta.shift();
  agMeta = m;
  agMaterials().then(mod => mod.setSession(agMeta?.id));
  agRunning = !!(m && agRunSessions.has(m.id));
  agClearIdleStopping();
  agPaintRunUi();
  agRenderPending();
}
let agOpenWs = {};          // 哪些工作区是展开的
let agSessShown = {};       // 每个工作区先渲染多少个会话（会话多了别一次铺满 DOM）
let agSessQuery = "";       // 侧边栏会话搜索关键词

async function agLoadTree() {
  const ws = await invoke("agent_workspaces").catch(() => []);
  const ss = await invoke("agent_sessions").catch(() => []);
  agWorkspaces = Array.isArray(ws) ? ws : [];
  agSessions = Array.isArray(ss) ? ss : [];
  if (!agWorkspaces.length) agWorkspaces = [{ id: "default", name: "默认工作区", path: "" }];
  if (!Object.keys(agOpenWs).length) agOpenWs[agWorkspaces[0].id] = true;
  agRenderTree();
  agUpdateHeader();
}

function agRenderTree() {
  const host = agEl("ag-nav-tree");
  if (!host) return;
  let filterWrap = host.querySelector(".agsess-filter");
  let listBox = host.querySelector(".agsess-list");
  if (!listBox) {
    host.innerHTML = "";
    filterWrap = document.createElement("div");
    filterWrap.className = "agsess-filter";
    const inp = document.createElement("input");
    inp.id = "ag-sess-filter";
    inp.type = "search";
    inp.autocomplete = "off";
    inp.placeholder = en("搜索会话…");
    inp.oninput = () => {
      agSessQuery = inp.value || "";
      agRenderTree();
    };
    filterWrap.appendChild(inp);
    listBox = document.createElement("div");
    listBox.className = "agsess-list";
    host.append(filterWrap, listBox);
  }
  const filterInp = filterWrap.querySelector("input");
  if (filterInp) filterInp.placeholder = en("搜索会话…");
  filterWrap.hidden = agSessions.length <= 4 && !agSessQuery;
  const q = agSessQuery.trim().toLowerCase();
  const box = listBox;
  box.innerHTML = "";
  for (const w of agWorkspaces) {
    const allKids = agSessions.filter((x) => (x.ws || "default") === w.id);
    const kids = q
      ? allKids.filter((x) =>
          String(x.title || "").toLowerCase().includes(q) ||
          String(x.task_summary || "").toLowerCase().includes(q))
      : allKids;
    if (q && !kids.length) continue;
    const open = !!q || !!agOpenWs[w.id] || (agMeta && (agMeta.ws || "default") === w.id);
    const row = document.createElement("div");
    // current = 当前会话就在这个工作区里：给它一层和 Agent 行同色系的高亮，
    // 免得看着跟 Agent 那一行"不是一套 UI"
    const isCurrent = !!agMeta && (agMeta.ws || "default") === w.id;
    row.className = "wsrow" + (open ? " open" : "") + (isCurrent ? " current" : "");
    row.tabIndex = 0;
    row.title = w.path || "";
    const caret = document.createElement("span");
    caret.className = "caret"; caret.textContent = open ? "▾" : "▸";
    const t = document.createElement("span");
    t.className = "t"; t.textContent = (w.name === "默认工作区" ? en("默认工作区") : (w.name || en("工作区")));
    const p = document.createElement("span");
    p.className = "p"; p.textContent = String(w.path || "").replace(/.*[\\/]/, "");
    p.title = w.path || "";
    const plus = document.createElement("button");
    plus.className = "plus"; plus.textContent = "＋"; plus.title = en("在这个工作区里新开一个对话");
    plus.onclick = async (e) => {
      e.stopPropagation();
      agFocus();                 // 同上：新会话建好就直接切过去看
      await agNewSession(w.id);
    };
    const del = document.createElement("button");
    del.className = "del"; del.textContent = "✕"; del.title = en("删除工作区");
    del.onclick = async (e) => {
      e.stopPropagation();
      await agDeleteWorkspace(w);
    };
    t.onclick = () => { agOpenWs[w.id] = !open; agRenderTree(); };
    caret.onclick = () => { agOpenWs[w.id] = !open; agRenderTree(); };
    row.oncontextmenu = (e) => {
      e.preventDefault();
      agWorkspaceMenu(w, e.clientX, e.clientY);
    };
    row.onkeydown = (e) => {
      if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
      e.preventDefault();
      const r = row.getBoundingClientRect();
      agWorkspaceMenu(w, r.left + 24, r.top + r.height);
    };
    caret.style.cursor = "pointer";
    row.appendChild(caret); row.appendChild(t); row.appendChild(p);
    if (w.id !== "default") row.appendChild(del);
    row.appendChild(plus);
    box.appendChild(row);
    if (!open) continue;
    // 会话多的时候别一次性铺满 DOM（几百个按钮会明显拖慢切页/打字）——
    // 先渲染最近 40 个，剩下的点一下"还有 N 个"再放出来（参考 codex/opencode 的做法）
    const kidIds = new Set(kids.map((s) => s.id));
    const byParent = new Map();
    for (const session of kids) {
      if (!session.parent_session || !kidIds.has(session.parent_session)) continue;
      if (!byParent.has(session.parent_session)) byParent.set(session.parent_session, []);
      byParent.get(session.parent_session).push(session);
    }
    const roots = kids.filter((session) => !session.parent_session || !kidIds.has(session.parent_session));
    const shownN = agSessShown[w.id] || 40;
    const renderSession = (x, depth) => {
      const b = document.createElement("button");
      b.className = "sess" + (agMeta && agMeta.id === x.id ? " active" : "") +
        (depth ? " subagent" : "");
      b.style.paddingLeft = (24 + depth * 14) + "px";
      if (agRunSessions.has(x.id)) b.classList.add("running");
      const role = document.createElement("span");
      role.className = "role " + (depth || x.parent_session ? "sub" : "main");
      role.textContent = (depth || x.parent_session)
        ? String(x.agent_role || "subagent").slice(0, 8).toUpperCase()
        : "MAIN";
      const tt = document.createElement("span");
      tt.className = "t";
      tt.textContent = en(x.title || "（无标题）");
      tt.title = [
        x.title || "",
        x.task_summary || "",
        new Date(x.updated).toLocaleString(),
      ].filter(Boolean).join(" · ");
      b.append(role, tt);
      if (agHasPendingApproval(x.id)) {
        const wait = document.createElement("span");
        wait.className = "run wait";
        wait.title = en("等你批准…");
        b.appendChild(wait);
      } else if (agRunSessions.has(x.id)) {
        const run = document.createElement("span");
        run.className = "run";
        run.title = en("运行中");
        b.appendChild(run);
      }
      // 点会话：先确保中间已经切到 Agent 页再加载
      // （原来只加载、不切页 —— 在「传输」页点会话会看着没反应，必须先点一下 Agent）
      b.onclick = (e) => { e.stopPropagation(); agFocus(); agOpenSession(x.id); };
      b.oncontextmenu = (e) => {
        e.preventDefault();
        if (agUxApi) {
          agUxApi.openSessionMenu(x, e.clientX, e.clientY);
        } else {
          void agEnsureUx().then((ux) => ux.openSessionMenu(x, e.clientX, e.clientY));
        }
      };
      b.title = en("右键打开会话菜单");
      box.appendChild(b);
      for (const child of (byParent.get(x.id) || [])) renderSession(child, depth + 1);
    };
    for (const x of roots.slice(0, shownN)) renderSession(x, 0);
    if (!kids.length) {
      const e0 = document.createElement("div");
      e0.className = "sess";
      const tt = document.createElement("span");
      tt.className = "t"; tt.textContent = en("点 ＋ 新建对话");
      e0.appendChild(tt);
      box.appendChild(e0);
    }
    if (roots.length > shownN) {
      const more = document.createElement("button");
      more.className = "sess more";
      more.textContent = en("… 还有 ") + (roots.length - shownN) + en(" 个对话（点开）");
      more.onclick = (e) => {
        e.stopPropagation();
        agSessShown[w.id] = shownN + 100;
        agRenderTree();
      };
      box.appendChild(more);
    }
  }
}

async function agDeleteWorkspace(workspace) {
  if (!(await agConfirm(
    `删除「${workspace.name}」？对话会移到默认工作区`,
    "删除工作区",
    true,
  ))) return;
  try {
    await invoke("agent_workspace_delete", { id: workspace.id });
    agWsList = [];
    await agLoadTree();
    if (agMeta) await agOpenSession(agMeta.id);
  } catch (error) {
    toast(String(error));
  }
}

let agWsMenuClose = null;
function agWorkspaceMenu(workspace, x, y) {
  if (agWsMenuClose) { agWsMenuClose(); agWsMenuClose = null; }
  document.querySelectorAll(".wsctxmenu").forEach((node) => node.remove());
  const menu = document.createElement("div");
  menu.className = "wsctxmenu";
  menu.setAttribute("role", "menu");
  const add = (label, action, danger = false) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = danger ? "danger" : "";
    button.textContent = en(label);
    button.onclick = async (event) => {
      event.stopPropagation();
      close();
      await action();
    };
    menu.appendChild(button);
  };
  const path = String(workspace.path || "").trim();
  add("在工作区中打开", async () => {
    if (!path) return toast(en("工作区路径为空"));
    await invoke("open_folder", { path }).catch((error) => toast(String(error)));
  });
  add("复制工作区路径", async () => {
    if (!path) return toast(en("工作区路径为空"));
    try {
      await navigator.clipboard.writeText(path);
      toast(en("已复制路径"));
    } catch (_) {
      toast(en("复制失败"));
    }
  });
  add("在这里新建对话", async () => {
    agFocus();
    await agNewSession(workspace.id);
  });
  if (workspace.id !== "default") {
    add("删除工作区", async () => {
      await agDeleteWorkspace(workspace);
    }, true);
  }
  document.body.appendChild(menu);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (agWsMenuClose === close) agWsMenuClose = null;
    menu.remove();
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", escape, true);
  };
  agWsMenuClose = close;
  const outside = (event) => { if (!menu.contains(event.target)) close(); };
  const escape = (event) => { if (event.key === "Escape") close(); };
  requestAnimationFrame(() => {
    if (closed) return;
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - r.width - 6))}px`;
    menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - r.height - 6))}px`;
  });
  setTimeout(() => {
    if (closed) return;
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
  }, 0);
}

async function agNewWorkspace() {
  const p = await dlgOpen({ title: "选一个目录作为工作区（agent 的文件读写都限制在里面）", multiple: false, directory: true });
  const path0 = typeof p === "string" ? p : (p && p.path);
  if (!path0) return;
  try {
    const w = await invoke("agent_workspace_new", { path: path0, name: null });
    agWsList = [];
    agOpenWs[w.id] = true;
    await agLoadTree();
    toast("工作区已建好：" + w.name);
  } catch (e) { toast(String(e)); }
}

/** 对话头：名字 + 本会话完成了多少轮正常对话 */
function agUpdateHeader() {
  const t = agEl("ag-title");
  if (t) t.textContent = agMeta ? en(agMeta.title || "（无标题）") : en("和 KDock 一起工作");
  const composerTitle = document.querySelector('[data-work="agent"] .agcomposer-title');
  if (composerTitle) {
    const agentName = agentDisplayName(agMeta);
    composerTitle.textContent = agentName
      ? `${en("给")} ${agentName}`
      : en("给 Agent");
  }
  const n = countUserTurns(agEvents);
  const g = agEl("ag-turns");
  if (g) g.textContent = agMeta ? n + en(" 轮") : "";
  agSyncGoal();
  agSyncPolicyUI();
  if (agEl("ag-m-wsname")) agEl("ag-m-wsname").textContent = agMeta ? (agMeta.workspace || en("（默认）")) : en("（无）");
  if (agEl("ag-stop")) agEl("ag-stop").hidden = !agRunning;
  const runningSubs = agMeta
    ? agSessions.filter((s) => s.parent_session === agMeta.id && agRunSessions.has(s.id))
    : [];
  if (agEl("ag-stop-all")) {
    agEl("ag-stop-all").hidden = runningSubs.length === 0;
    agEl("ag-stop-all").textContent = `⏹ 子任务 ${runningSubs.length}`;
  }
}

/* ── Agent 信息面板（参考 opencode 的状态栏）：上下文占用 / 工作区 git / token / 缓存命中 / 花费 ── */
const AG_PRICE_FLASH = {
  currency: "USD",
  peak_enabled: false,
  peak_hit: 0.006, peak_miss: 0.30, peak_out: 1.20,
  offpeak_hit: 0.003, offpeak_miss: 0.15, offpeak_out: 0.60,
};
const AG_PRICE_V4_PRO = {
  currency: "USD",
  peak_enabled: false,
  peak_hit: 0.044, peak_miss: 1.32, peak_out: 3.96,
  offpeak_hit: 0.022, offpeak_miss: 0.66, offpeak_out: 1.98,
};
const AG_PRICE_FIXED = {
  currency: "CNY",
  peak_enabled: false,
  peak_hit: 0.5, peak_miss: 2, peak_out: 8,
  offpeak_hit: 0.5, offpeak_miss: 2, offpeak_out: 8,
};
const AG_PEAK_WINDOWS = "09:00–12:00 / 14:00–18:00";
const agPriceFallback = (model) => {
  const m = String(model || "").toLowerCase();
  if (/deepseek-v4-pro/.test(m)) return { ...AG_PRICE_V4_PRO };
  if (/deepseek/.test(m)) return { ...AG_PRICE_FLASH };
  return { ...AG_PRICE_FIXED };
};
const agEffectivePricing = (prov) => {
  const saved = prov && prov.pricing;
  if (saved && Object.keys(saved).length) return {
    currency: String(saved.currency || "CNY").toUpperCase(),
    peak_enabled: !!saved.peak_enabled,
    peak_hit: Number(saved.peak_hit) || 0,
    peak_miss: Number(saved.peak_miss) || 0,
    peak_out: Number(saved.peak_out) || 0,
    offpeak_hit: Number(saved.offpeak_hit) || 0,
    offpeak_miss: Number(saved.offpeak_miss) || 0,
    offpeak_out: Number(saved.offpeak_out) || 0,
  };
  return agPriceFallback(prov && prov.model);
};
const agMoney = (y, currency) => {
  const sym = String(currency || "CNY").toUpperCase() === "USD" ? "$" : "¥";
  const n = Number(y) || 0;
  if (n === 0) return sym + "0";
  if (n < 0.01) return sym + n.toFixed(4);
  if (n < 1) return sym + n.toFixed(3);
  return sym + n.toFixed(2);
};
const agCostText = (totals, approx) => {
  const rows = Object.entries(totals || {}).filter(([, v]) => Number(v) > 0);
  if (!rows.length) return "";
  const text = rows.map(([cur, v]) => agMoney(v, cur)).join(" / ");
  return approx ? "≈" + text : text;
};
const agK = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "K" : String(n || 0));

let agGit = null;      // 工作区 git 快照（workspace_git 的结果）
let agGitFor = "";     // 这份快照对应的目录
let agBalance = null;      // 余额（agent_provider_balance 的结果，格式化过的）
let agBalanceAt = 0;       // 上次查询时间（60 秒内不重复查）
let agPricingStatus = null; // 峰谷状态 + 节假日表（后端统一按北京时间算）
let agPricingAt = 0;
async function agRefreshGit() {
  const ws = (agMeta && agMeta.workspace) || (agCfg && agCfg.workspace) || "";
  if (!ws) return;
  try {
    agGit = await invoke("workspace_git", { path: ws });
    agGitFor = ws;
  } catch (e) {
    agGit = { repo: false, error: String(e) };
    agGitFor = ws;
  }
  agRenderInfo();
}

async function agRefreshPricing(force) {
  if (!force && agPricingStatus && Date.now() - agPricingAt < 20000) {
    agRenderInfo();
    return;
  }
  try {
    const year = new Date().getFullYear();
    agPricingStatus = await invoke("agent_pricing_calendar", { years: [year] });
    agPricingAt = Date.now();
  } catch (_) {
    agPricingStatus = agPricingStatus || null;
  }
  agRenderInfo();
}

/** 老会话没有逐轮 cost 字段时，用最近留档和当前价格补一个可视估算。 */
function agRecentCost(prov) {
  const totals = {};
  const providers = (agCfg && agCfg.providers) || [];
  for (const row of (agMeta && agMeta.usage_recent) || []) {
    let cost = Number(row.cost);
    let cur = row.currency;
    if (!(cost >= 0) || !cur) {
      const rp = providers.find((x) => x.id === row.provider) || prov;
      if (!rp) continue;
      const price = agEffectivePricing(rp);
      const peak = price.peak_enabled &&
        (typeof row.peak === "boolean" ? row.peak : !!(agPricingStatus && agPricingStatus.peak));
      const hit = Number(row.hit) || 0, miss = Number(row.miss) || 0, out = Number(row.out) || 0;
      cost = peak
        ? (hit / 1e6) * price.peak_hit + (miss / 1e6) * price.peak_miss + (out / 1e6) * price.peak_out
        : (hit / 1e6) * price.offpeak_hit + (miss / 1e6) * price.offpeak_miss + (out / 1e6) * price.offpeak_out;
      cur = price.currency;
    }
    if (!(cost > 0)) continue;
    const key = String(cur || "CNY").toUpperCase();
    totals[key] = (totals[key] || 0) + cost;
  }
  return totals;
}

/** 精确账本覆盖不到的旧 token 只补一次当前价估算，避免升级后花费突然变小。 */
function agSessionCost(prov) {
  const stored = { ...((agMeta && agMeta.cost_total) || {}) };
  const coveredPrompt = Number(agMeta && agMeta.cost_prompt_tokens) || 0;
  const coveredCompletion = Number(agMeta && agMeta.cost_completion_tokens) || 0;
  const totalPrompt = Number(agMeta && agMeta.total_prompt) || 0;
  const totalCompletion = Number(agMeta && agMeta.total_completion) || 0;
  const missingPrompt = Math.max(0, totalPrompt - coveredPrompt);
  const missingCompletion = Math.max(0, totalCompletion - coveredCompletion);
  if (!Object.keys(stored).length) {
    return { totals: agRecentCost(prov), approx: missingPrompt > 0 || missingCompletion > 0 };
  }
  let approx = false;
  if ((missingPrompt > 0 || missingCompletion > 0) && prov) {
    const price = agEffectivePricing(prov);
    const peak = price.peak_enabled && !!(agPricingStatus && agPricingStatus.peak);
    const hit = Number(agMeta.total_cache_hit) || 0;
    const miss = Number(agMeta.total_cache_miss) || 0;
    const hitRatio = hit + miss > 0 ? hit / (hit + miss) : 0;
    const missingHit = missingPrompt * hitRatio;
    const missingMiss = missingPrompt - missingHit;
    const cost = peak
      ? (missingHit / 1e6) * price.peak_hit + (missingMiss / 1e6) * price.peak_miss +
        (missingCompletion / 1e6) * price.peak_out
      : (missingHit / 1e6) * price.offpeak_hit + (missingMiss / 1e6) * price.offpeak_miss +
        (missingCompletion / 1e6) * price.offpeak_out;
    if (cost > 0) {
      const cur = String(price.currency || "CNY").toUpperCase();
      stored[cur] = (stored[cur] || 0) + cost;
      approx = true;
    }
  }
  return { totals: stored, approx };
}

/** 把信息面板重画一遍（同步，用缓存的 git 快照） */
function agRenderInfo() {
  const box = agEl("ag-info");
  if (!box) return;
  const providers = (agCfg && agCfg.providers) || [];
  const prov = providers.find((p) => p.id === ((agMeta && agMeta.provider_id) || "")) || providers[0] || null;
  const ctxWin = (prov && prov.context_window) || 0;
  const budget = Math.max(4096, ctxWin - ((prov && (prov.max_output_tokens ?? prov.reserve_output)) || 32768));
  const used = (agMeta && agMeta.last_tokens) || 0;
  const pct = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0;
  const inTok = (agMeta && agMeta.total_prompt) || 0;
  const outTok = (agMeta && agMeta.total_completion) || 0;
  const hit = (agMeta && agMeta.total_cache_hit) || 0;
  const miss = (agMeta && agMeta.total_cache_miss) || 0;
  const hitRate = hit + miss > 0 ? Math.round((hit / (hit + miss)) * 1000) / 10 : 0;
  const pricing = agEffectivePricing(prov);
  const sessionCost = agSessionCost(prov);
  const costText = agCostText(sessionCost.totals, sessionCost.approx);
  const fp = (prov && agMeta && agMeta.model_fingerprint &&
    (!agMeta.fingerprint_provider || agMeta.fingerprint_provider === prov.id))
    ? agMeta.model_fingerprint : "";
  const fpTitle = fp
    ? [
        agMeta.fingerprint_family
          ? `${agMeta.fingerprint_family}${agMeta.fingerprint_family_source ? " (" + agMeta.fingerprint_family_source + ")" : ""}`
          : "",
        agMeta.fingerprint_model,
        agMeta.fingerprint_system,
      ].filter(Boolean).join(" · ")
    : "";
  const reasonEffort = (agMeta && agMeta.reasoning_effort) || (prov && prov.reasoning_effort) || "";
  const reasonText = reasonEffort
    ? en(agReasoningName(reasonEffort) || reasonEffort)
    : en("模型默认");
  const showRateColor = pricing.peak_enabled && !!agPricingStatus && !!costText;
  const costHtml = !costText ? "—" : showRateColor
    ? `<span class="costpill ${agPricingStatus.peak ? "peak" : "offpeak"}" title="${en("北京时间")} ${AG_PEAK_WINDOWS}；${en("周末与法定节假日为谷价")}">${costText}</span>`
    : costText;
  const ws = (agMeta && agMeta.workspace) || (agCfg && agCfg.workspace) || "";
  const wsShort = ws ? ws.replace(/[\\/]+$/, "").split(/[\\/]/).pop() : en("（默认）");

  const row = (k, v, cls) => `<div class="row"><span class="k">${en(k)}</span><span class="v ${cls || ""}">${v}</span></div>`;
  const git = agGit;
  let gitLine;
  if (!git) gitLine = `<span class="sub">${en("读取中…")}</span>`;
  else if (!git.repo) gitLine = `<span class="sub">${en("不是 git 仓库")}</span>`;
  else {
    const cls = git.dirty > 0 ? "warn" : "ok";
    gitLine =
      `<span class="v ${cls}" title="${agEscape(git.path || "")}">${agEscape(git.branch || "?")}` +
      (git.dirty ? ` · ${git.dirty} 处改动` : en(" · 干净")) +
      (git.head ? ` · ${agEscape(git.head)}` : "") +
      `</span>`;
  }
  box.innerHTML =
    row("上下文", `${agK(used)} / ${agK(budget)}（${pct}%）`, pct >= 90 ? "bad" : pct >= 70 ? "warn" : "") +
    `<div class="bar${pct >= 70 ? " hot" : ""}"><i style="width:${pct}%"></i></div>` +
    (pct >= 70 && agMeta
      ? `<div class="aginfo-compact-row"><button type="button" id="ag-info-compact" class="btn tiny aginfo-compact">${en("压缩上下文")}</button></div>`
      : "") +
    row("工作区", `<span title="${agEscape(ws)}">${agEscape(wsShort)}</span>`) +
    `<div class="row"><span class="k">Git</span>${gitLine}</div>` +
    `<div class="sep"></div>` +
    row("Token", `${en("输入")} ${agK(inTok)} / ${en("输出")} ${agK(outTok)}`) +
    row("思考强度", reasonText) +
    row("缓存命中", hit + miss > 0 ? `${hitRate}%（${agK(hit)} / ${agK(hit + miss)}）` : "—", hitRate >= 50 ? "ok" : "") +
    row("模型指纹", fp
      ? `<span title="${agEscape(fpTitle)}">${en("当前为")} ${agEscape(fp)}</span>`
      : en("未采样")) +
    (() => {
      // 速度按"实际跑的那条 profile"取：优先当前生效的（下一轮就是它跑），
      // 没有它的数据再退回这个会话记录的那条
      const activeId = agCfg && agCfg.activeId;
      const sp = agSpeed[activeId] || agSpeed[(prov && prov.id) || ""];
      if (!sp || !(sp.last > 0)) return row("出字速度", "—");
      return row("出字速度", `${fmtTps(sp.last)} ${en("最近")} · ${fmtTps(sp.avg)} ${en("平均")}`, "ok");
    })() +
    row("花费", costHtml, "") +
    (agBalance ? row("余额", agEscape(agBalance), "") : "");
  const infoCompact = box.querySelector("#ag-info-compact");
  if (infoCompact) {
    infoCompact.onclick = async () => {
      if (!agMeta) return;
      infoCompact.disabled = true;
      const r = await invoke("agent_compact", { sessionId: agMeta.id }).catch((e) => ({ note: String(e) }));
      toast(r.note || en("完成"));
      await agOpenSession(agMeta.id);
    };
  }
}

/* ── 上下文成分分析（参考 opencode 的 context 面板）：把占 token 的东西按类目拆开 ── */
let agBreak = null;
let agBreakRequest = 0;
async function agRefreshBreakdown() {
  const request = ++agBreakRequest;
  const sessionId = agMeta && agMeta.id;
  if (!sessionId) { agBreak = null; agRenderBreakdown(); return; }
  try {
    const next = await invoke("agent_context_breakdown", { sessionId });
    if (request !== agBreakRequest || !agMeta || agMeta.id !== sessionId) return;
    agBreak = next;
  } catch (_) {
    return;
  }
  agRenderBreakdown();
}
function agRenderBreakdown() {
  const box = agEl("ag-ctx");
  if (!box) return;
  const b = agBreak;
  if (!b) { box.innerHTML = `<div class="sub">${en("读取中…")}</div>`; return; }
  const items = [
    ["system", "系统提示", "#8b98a8"],
    ["tools", "工具定义", "#4f8cff"],
    ["summary", "摘要", "#b388ff"],
    ["user", "用户消息", "#3ddc97"],
    ["assistant", "助手回复", "#ffc857"],
    ["tool", "内置工具结果", "#ff6b6b"],
    ["mcpTool", "MCP 工具结果", "#d977ff"],
  ];
  const total = Math.max(1, (b.used || 0) + (b.free || 0));
  const bar = items
    .map(([k, n, c]) => `<i style="width:${((b[k] || 0) / total) * 100}%;background:${c}" title="${en(n)}"></i>`)
    .join("");
  const legend = items
    .map(([k, n, c]) => {
      const v = b[k] || 0;
      const pct = (v / total) * 100;
      return `<div class="r"><span class="dot" style="background:${c}"></span><span class="n">${en(n)}</span>` +
        `<span class="v">${agK(v)} · ${pct < 1 ? pct.toFixed(1) : pct.toFixed(0)}%</span></div>`;
    })
    .join("");
  const freePct = ((b.free || 0) / total) * 100;
  box.innerHTML =
    `<div class="agctx-bar">${bar}<i style="width:${freePct}%;background:var(--surface-3)" title="${en("剩余可用")}"></i></div>` +
    `<div class="agctx-legend">${legend}` +
    `<div class="r"><span class="dot" style="background:var(--surface-3)"></span><span class="n">${en("剩余可用")}</span>` +
    `<span class="v">${agK(b.free || 0)} · ${freePct.toFixed(0)}%</span></div></div>` +
    // 只报"你自己的东西"占多少：指导文件（AGENTS.md）与技能索引都是用户能看见/能改的
    `<div class="sub">${en("其中指导文件")} ${agK(b.systemGuidance || 0)} · ${en("技能索引")} ${agK(b.systemSkills || 0)}</div>` +
    (b.dropped
      ? `<div class="sub">${en("已被摘要压掉")}: ${agK(b.dropped)} tokens · ${b.coveredEvents} ${en("条旧事件；原文仍在会话文件里，可用 history_search 回查")}</div>`
      : "") +
    (b.calibrated
      ? `<div class="sub">${en("本机粗估")} ${agK(b.estimated || b.used)} · ${en("模型上报")} ${agK(b.lastPromptTokens)} · ${en("校准")} ×${Number(b.estimateScale || 1).toFixed(2)} · ${en("窗口预算")} ${agK(b.budget)}</div>`
      : `<div class="sub">${en("本机估算")} ${agK(b.used)} · ${en("窗口预算")} ${agK(b.budget)}</div>`);
}

/** 余额（DeepSeek 有 /user/balance；其它厂商返回"无接口"）。60 秒内不重复查。 */
async function agRefreshBalance(force) {
  const id = (agCfg && agCfg.activeId) || (agMeta && agMeta.provider_id) || "";
  if (!id) { agBalance = null; agRenderInfo(); return; }
  if (!force && agBalance && Date.now() - agBalanceAt < 60000) { agRenderInfo(); return; }
  try {
    const b = await invoke("agent_provider_balance", { id });
    agBalance = !b.supported
      ? "该厂商没有余额接口"
      : ((b.infos || []).map((i) => `${i.currency} ${i.total}`).join(" / ") || "—");
  } catch (e) {
    agBalance = "查询失败";
  }
  agBalanceAt = Date.now();
  agRenderInfo();
}

let agLoadSeq = 0;
let agStreamRaf = 0;
let agReasonRaf = 0;
function agCancelStreamRafs() {
  if (agStreamRaf) { cancelAnimationFrame(agStreamRaf); agStreamRaf = 0; }
  if (agReasonRaf) { cancelAnimationFrame(agReasonRaf); agReasonRaf = 0; }
}
function agScheduleReasonPaint() {
  if (agReasonRaf) return;
  agReasonRaf = requestAnimationFrame(() => {
    agReasonRaf = 0;
    agThinkPaint();
    agScrollTail(false);
  });
}
function agScheduleStreamPaint() {
  if (agStreamRaf) return;
  agStreamRaf = requestAnimationFrame(() => {
    agStreamRaf = 0;
    agFlushStream();
  });
}
function agResetStreamState() {
  agCancelStreamRafs();
  agStreamNode = null;
  agStreamText = "";
  agThinkNode = null;
  agReasonText = "";
}

async function agOpenSession(id) {
  const seq = ++agLoadSeq;
  const prevId = agMeta ? agMeta.id : null;
  if (prevId && prevId !== id) agUxApi?.saveDraft(prevId);
  try {
    const data = await invoke("agent_session_load", { id });
    if (seq !== agLoadSeq) return;
    agResetStreamState();
    agSetMeta(data.meta, "open:" + String(id).slice(-6));
    agEvents = data.events || [];
    agToolCards = {};
    agToolArgs = {};
    agRender();
    requestAnimationFrame(() => agScrollTail(true));
    if (prevId !== agMeta.id) agUxApi?.restoreDraft(agMeta.id);
    if (agEl("ag-usage")) agEl("ag-usage").textContent = "";
    if (agEl("ag-perm")) agEl("ag-perm").value = agMeta.perm || "ask";
    if (agEl("ag-sandbox")) {
      const sandboxMode = agMeta.sandbox_mode || "workspace";
      agEl("ag-sandbox").value = sandboxMode === "trusted"
        ? "trusted"
        : (agMeta.sandbox_network ? "workspace-net" : "workspace");
    }
    agOpenWs[agMeta.ws || "default"] = true;
    agUpdateHeader();
    agBuildRail();
    agRenderTree();
    agSyncReasoningControl();
    agRenderInfo();
    agRefreshGit();        // 每个会话的工作区可能不一样
    agRefreshBreakdown();
    agRefreshBalance();
    agRefreshPricing();
  } catch (e) {
    if (seq === agLoadSeq) toast(String(e));
  }
}

async function agNewSession(wsId, opts = {}) {
  try {
    if (agMeta) agUxApi?.saveDraft(agMeta.id);
    const ws = wsId || (agMeta && agMeta.ws) || (agWorkspaces[0] && agWorkspaces[0].id) || "default";
    agResetStreamState();
    agSetMeta(await invoke("agent_session_new", {
      title: null, providerId: agCfg ? agCfg.activeId : null, wsId: ws,
    }), "new");
    agEvents = [];
    agToolCards = {};
    agToolArgs = {};
    if (!opts.keepInput) agUxApi?.restoreDraft(agMeta.id);
    agRender();
    agOpenWs[ws] = true;
    await agLoadTree();
    await agOpenSession(agMeta.id);
    agSyncReasoningControl();
    agEl("ag-input").focus();
    toast("新对话已建好");
  } catch (e) {
    toast(String(e));
  }
}

// ---------- 消息导航竖条 ----------
/**
 * 重建右侧刻度：等间距列出用户消息，整列在右侧上下居中。
 * 历史很长时导航条自身滚动，并让当前阅读位置对应的刻度保持在可见区域。
 */
let agRailImport = null;
let agRailSequence = 0;
async function agBuildRail() {
  const rail = agEl("ag-rail");
  const box = agEl("ag-chat");
  if (!rail || !box) return;
  const sequence = ++agRailSequence;
  const users = [...box.querySelectorAll(".agmsg.user")];
  const userEvs = agEvents.filter((e) => e.type === "user");
  agRailImport ||= import("./agent-rail.js");
  try {
    const { buildAgentRail } = await agRailImport;
    if (sequence !== agRailSequence || !rail.isConnected || !box.isConnected) return;
    buildAgentRail({ rail, box, users, userEvents: userEvs });
  } catch (_) {}
}

/* ── 斜杠命令（参考 codex）：/goal 等直接在本地处理，不走模型 ── */
/** 权限切到"自动"时，后端会把正在等待的审批直接放行 —— 聊天里那几张卡片也要跟着改，
 *  否则它们还挂着"允许/拒绝"两个已经没人接的按钮（用户会以为还得再点一下）。 */
function agMarkPendingApprovalsStopped(sid) {
  agClearSessionApprovals(sid, en("已停止"));
  document.querySelectorAll("#ag-chat .agapprove .acts").forEach((acts) => {
    if (acts.querySelector("button")) acts.innerHTML = `<span class="hint">${agEscape(en("已停止"))}</span>`;
  });
}

function agMarkPendingApprovalsAuto() {
  if (agMeta) agClearSessionApprovals(agMeta.id, en("已自动放行（权限已切到「自动」）"));
  document.querySelectorAll("#ag-chat .agapprove .acts").forEach((a) => {
    if (a.querySelector("button")) a.innerHTML = `<span class="hint">${agEscape(en("已自动放行（权限已切到「自动」）"))}</span>`;
  });
}

function agParseDelay(s) {
  const m = String(s || "").trim().toLowerCase().match(/^(\d+(?:\.\d+)?)([smhd])$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!(n > 0)) return null;
  return Math.round(n * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]]);
}

function agDur(ms) {
  const n = Number(ms) || 0;
  if (n % 86_400_000 === 0) return `${n / 86_400_000} 天`;
  if (n % 3_600_000 === 0) return `${n / 3_600_000} 小时`;
  if (n % 60_000 === 0) return `${n / 60_000} 分钟`;
  return `${Math.round(n / 1000)} 秒`;
}

async function agScheduleNote(note) {
  const rows = await invoke("agent_schedule_list").catch(() => []);
  if (!rows.length) return note("（没有定时任务）");
  note(`定时任务（${rows.length}）：\n` + rows.map((r) => {
    const when = new Date(r.next_at_ms).toLocaleString();
    const rep = r.daily ? " · 每日" : r.repeat_ms > 0 ? ` · 每 ${agDur(r.repeat_ms)}` : "";
    return `${r.id}  ${when}${rep}  ${String(r.prompt || "").replace(/\s+/g, " ").slice(0, 50)}`;
  }).join("\n"));
}

async function agStopCurrent() {
  // 后端除了置停止标志，还会把"等你点允许"的审批直接判成拒绝 —— 否则这一轮要等到
  // 5 分钟审批超时才动，用户看到的就是"点了停止没反应"
  if (!agMeta) return;
  const sid = agMeta.id;
  agStoppingSessions.add(sid);
  agPaintRunUi();
  agMarkPendingApprovalsStopped(sid);
  try {
    await invoke("agent_stop", { session: sid });
    // agent_stop 同步置停止标志；这里再对一次后端事实。若进程树还在回收，
    // stopping 集合会继续压住"思考中"和输入框，直到 done / idle 确认。
    await agSyncRunning();
  } catch (e) {
    agStoppingSessions.delete(sid);
    await agSyncRunning();
    toast(en("停止失败：") + String(e));
  }
}

async function agSlash(text) {
  const [cmd, ...rest] = text.slice(1).trim().split(/\s+/);
  const arg = rest.join(" ").trim();
  const note = (t) => {
    agEvents.push({ type: "note", text: t });
    agAppendEvent({ type: "note", text: t });
  };
  if (!agMeta) { await agNewSession(); if (!agMeta) return true; }
  switch ((cmd || "").toLowerCase()) {
    case "goal": {
      if (!arg) {
        agSyncGoal(true);
        agEl("ag-goal-text")?.focus();
        return true;
      }
      const clearing = ["clear", "清除", "清空"].includes(arg.toLowerCase());
      await agSaveGoal(clearing ? "" : arg, !clearing);
      return true;
    }
    case "compact": {
      const r = await invoke("agent_compact", { sessionId: agMeta.id }).catch((e) => ({ note: String(e) }));
      note(r.note || "完成");
      return true;
    }
    case "new":
      await agNewSession();
      return true;
    case "perm": {
      const p = (arg || "").toLowerCase();
      if (!["read", "ask", "auto"].includes(p)) { note("用法：/perm read | ask | auto"); return true; }
      try {
        const r = await invoke("agent_session_set_perm", { id: agMeta.id, perm: p });
        agMeta.perm = r.perm;
        if (agEl("ag-perm")) agEl("ag-perm").value = r.perm;
        if (r.perm === "auto") agMarkPendingApprovalsAuto();
        agSyncPolicyUI();
        note(`权限已切到「${r.perm === "read" ? "只读" : r.perm === "auto" ? "自动" : "需要批准"}」` +
             (r.autoApproved ? `（顺手放行了 ${r.autoApproved} 个待批准的调用）` : ""));
      } catch (e) { toast(String(e)); }
      return true;
    }
    case "stop":
      await agStopCurrent();
      note("已请求停止这一轮。");
      return true;
    case "model": {
      const list = (agCfg && agCfg.providers) || [];
      if (!arg) {
        note("当前模型：" + ((list.find((x) => x.id === ((agCfg && agCfg.activeId) || "")) || {}).name || "（没选）") +
             "\n用法：/model <名字或 id 的一部分>（可用的见输入框右边下拉）");
        return true;
      }
      const q = arg.toLowerCase();
      const hit = list.find((x) => x.id.toLowerCase() === q)
        || list.find((x) => [x.id, x.name, x.model].join(" ").toLowerCase().includes(q));
      if (!hit) { note(`没找到匹配「${arg}」的模型（可用：${list.map((x) => x.name || x.id).join(" / ") || "无"}）`); return true; }
      await agUseProvider(hit.id);
      note(`已切到模型：${hit.name || hit.id}`);
      return true;
    }
    case "rename": {
      if (!arg) { note(`用法：/rename 新标题（当前：${(agMeta && agMeta.title) || ""}）`); return true; }
      try {
        await invoke("agent_session_rename", { id: agMeta.id, title: arg });
        agMeta.title = arg;
        agUpdateHeader();
        agLoadTree();
        note(`标题已改为：${arg}`);
      } catch (e) { toast(String(e)); }
      return true;
    }
    case "skills": {
      const on = (agSkills || []).filter((s) => s.enabled);
      note("已启用的技能（按需由 skill_read 加载）：" + (on.length
        ? "\n" + on.map((s) => `- ${s.slug}${s.description ? " — " + s.description.slice(0, 40) : ""}`).join("\n")
        : "（没有）") + "\n\n（在「设置 → 技能」里管理技能与全局指导 AGENTS.md）");
      return true;
    }
    case "timer":
    case "at": {
      const want = (cmd || "").toLowerCase();
      const raw = arg.trim();
      if (!raw || raw === "list" || raw === "ls") {
        await agScheduleNote(note);
        return true;
      }
      if (raw.startsWith("cancel ")) {
        const id = raw.slice(7).trim();
        const r = await invoke("agent_schedule_cancel", { id }).catch((e) => ({ error: String(e) }));
        note(r.error || `已取消 ${r.removed || 0} 个任务`);
        return true;
      }
      let kind, delayMs = 0, at = "", repeatMs = 0, daily = false, prompt = "";
      if (want === "timer") {
        const tok = raw.split(/\s+/);
        delayMs = agParseDelay(tok.shift());
        if (!delayMs) {
          note("用法：/timer 10m [repeat 30m] 任务内容\n/timer list | /timer cancel <id>");
          return true;
        }
        if ((tok[0] || "").toLowerCase() === "repeat") {
          tok.shift();
          repeatMs = agParseDelay(tok.shift()) || 0;
          if (!repeatMs) { note("repeat 后面要写间隔，例如 30m"); return true; }
        }
        prompt = tok.join(" ").trim();
        kind = "countdown";
      } else {
        const tok = raw.split(/\s+/);
        const first = tok.shift() || "";
        if (/^\d{4}-\d{2}-\d{2}$/.test(first)) {
          at = `${first} ${tok.shift() || ""}`.trim();
        } else {
          at = first;
        }
        if ((tok[0] || "").toLowerCase() === "daily" || tok[0] === "每天") {
          daily = true; tok.shift();
        }
        prompt = tok.join(" ").trim();
        kind = "at";
        if (!/^\d{1,2}:\d{2}$/.test(at) && !/^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}$/.test(at)) {
          note("用法：/at 09:30 [daily] 任务内容\n/at 2026-10-18 09:30 任务内容");
          return true;
        }
      }
      if (!prompt) { note("任务内容不能为空"); return true; }
      try {
        const r = await invoke("agent_schedule_add", {
          sessionId: agMeta.id, prompt, kind, delayMs, at, repeatMs, daily,
        });
        const t = r.task || {};
        note(`已创建定时任务 ${t.id}\n下次：${new Date(t.next_at_ms).toLocaleString()}` +
          (kind === "at" && daily ? "（每日）" : repeatMs ? `（每 ${agDur(repeatMs)}）` : "") +
          (r.external?.ok
            ? "\n外部调度：已注册到 Windows Task Scheduler，KDock 关闭时也会唤醒执行。"
            : `\n外部调度未注册：${r.external?.error || "未知原因"}；KDock 打开时仍会执行。`));
      } catch (e) { note(String(e)); }
      return true;
    }
    case "help": {
      const custom = await invoke("agent_slash_list").catch(() => []);
      const builtin = "/goal <目标>  设定长期目标（/goal clear 清除）\n/compact  压缩上下文\n" +
        "/new  新建会话\n" +
        "/model [名字]  看 / 切换当前模型\n/perm ask|auto|read  切换权限\n/stop  停止这一轮\n" +
        "/timer 10m [repeat 30m] <任务>  倒计时任务（可重复）\n" +
        "/at 09:30 [daily] <任务>  指定时间任务（可每日重复）\n" +
        "/timer list · /at list · /timer cancel <id>  查看 / 取消\n" +
        "/rename <标题>  改会话标题\n/skills  列出已启用技能\n/help  这条帮助";
      const mine = custom.length
        ? "\n\n你自己加的（放在 agent/slash/ 下的 .md）：\n" +
          custom.map((c) => `/${c.name}${c.description ? "  " + c.description : ""}`).join("\n")
        : "\n\n（想在 / 里加自己的指令：设置 → 技能 → 打开指令目录，放一个 .md 进去）";
      note("可用命令：\n" + builtin + mine);
      return true;
    }
    default: {
      // 自定义斜杠指令（agent/slash/*.md）：正文是提示词模板，{{args}} 换成参数
      const custom = await invoke("agent_slash_list").catch(() => []);
      const hit = custom.find((c) => c.name.toLowerCase() === (cmd || "").toLowerCase());
      if (!hit) {
        toast(`未知命令 /${cmd} —— 输入 /help 看有哪些`);
        return true;
      }
      let text = hit.body || "";
      if (text.includes("{{args}}")) text = text.split("{{args}}").join(arg);
      else if (arg) text = text + "\n" + arg;
      toast(`/${hit.name} → 已展开成提示词发出`);
      const box = agEl("ag-input");
      if (box) box.value = text;
      await agSend();
      return true;
    }
  }
}

// ---------- 发送 / 流 ----------
async function agPendingSendNow() {
  if (!agMeta || agPendingSending.has(agMeta.id)) return;
  const sid = agMeta.id;
  const rows = (agPending.get(sid) || []).slice();
  const text = pendingBatchText(rows);
  if (!text) return;

  agPendingSending.add(sid);
  agRenderPending();
  let optimistic = false;
  try {
    if (agRunSessions.has(sid)) {
      const stopped = agWaitForDone(sid);
      try {
        await invoke("agent_stop", { session: sid });
      } catch (e) {
        agCancelDoneWait(sid);
        stopped.catch(() => {});
        throw e;
      }
      await stopped;
    }

    agPending.delete(sid);
    const sameView = !!(agMeta && agMeta.id === sid);
    if (sameView) {
      const userEvent = { type: "user", text, ts: Date.now() };
      agEvents.push(userEvent);
      agAppendEvent(userEvent);
      agUpdateHeader();
      agRenderPending();
      optimistic = true;
    }
    const r = await invoke("agent_send", {
      sessionId: sid,
      text,
      providerId: agCfg ? agCfg.activeId : null,
    });
    if (r && r.queued) {
      if (sameView && optimistic) {
        const i = agEvents.length - 1;
        if (i >= 0 && agEvents[i].type === "user" && agEvents[i].text === text) {
          agEvents.splice(i, 1);
        }
        agRender();
      }
      agPending.set(sid, rows);
      agRenderPending();
      return;
    }
    agRunSessions.add(sid);
    if (sameView) {
      agRunning = true;
      agPaintRunUi();
    }
  } catch (e) {
    if (optimistic && agMeta && agMeta.id === sid) {
      const i = agEvents.length - 1;
      if (i >= 0 && agEvents[i].type === "user" && agEvents[i].text === text) {
        agEvents.splice(i, 1);
      }
      agRender();
    }
    agPending.set(sid, rows);
    agRenderPending();
    toast(String(e && e.message ? e.message : e));
  } finally {
    agPendingSending.delete(sid);
    agRenderPending();
  }
}

async function agSend(forcedText = null) {
  const box = agEl("ag-input");
  const fromInput = typeof forcedText !== "string";
  const backup = fromInput ? box.value : "";
  let text = String(fromInput ? backup : forcedText).trim();
  if (!text && (!fromInput || agEl("ag-attachments").hidden)) return toast("先写点东西");
  if (!agMeta) { await agNewSession(undefined, { keepInput: true }); if (!agMeta) return; }
  const sid = agMeta.id;
  if (agStoppingSessions.has(sid)) {
    toast(en("正在停止…"));
    return;
  }
  // 斜杠命令：本地处理，不走模型
  if (fromInput && text.startsWith("/")) {
    box.value = "";
    agUxApi?.saveDraft(sid);
    await agSlash(text);
    return;
  }
  if (!agHasProvider()) {
    toast(en("先在设置里添加一个模型"));
    agSetSendDisabled(agRunning);
    return;
  }
  const runningNow = agRunSessions.has(sid);
  let files;
  if (fromInput && !agEl("ag-attachments").hidden) {
    try {
      files = await (await agMaterials()).prepare(sid,agCfg,agMeta,runningNow);
      if (!files || agMeta?.id !== sid || box.value !== backup) return;
      text = [text,files.note].filter(Boolean).join("\n\n");
    } catch(e) { return toast(String(e)); }
  }
  if (fromInput) {
    box.value = "";
    agUxApi?.saveDraft(sid);
  }
  // 空闲发送时先乐观上屏，避免思考块抢在用户消息前面。
  // 运行中补充只进入输入框上方的待发送区；后端真正并入后才转成正式消息。
  if (runningNow) {
    agPendingPush(sid, text);
    agRenderPending();
  } else {
    const userEvent = { type: "user", text, ts: Date.now() };
    agEvents.push(userEvent);
    agAppendEvent(userEvent);
    agUpdateHeader();
  }
  try {
    const r = await invoke("agent_send", { sessionId: sid, text, providerId: agCfg ? agCfg.activeId : null, vision:files?.vision });
    files?.done();
    const sameView = !!(agMeta && agMeta.id === sid);
    if (r && r.queued) {
      if (!runningNow) {
        // 竞态：发送瞬间上一轮刚开始。撤回乐观消息，改放待发送区。
        if (sameView) {
          const i = agEvents.length - 1;
          if (i >= 0 && agEvents[i].type === "user" && agEvents[i].text === text) {
            agEvents.splice(i, 1);
          }
        }
        agPendingEnsure(sid, text);
        if (sameView) agRender();
      }
      if (sameView) agRenderPending();
      return;
    }
    if (runningNow) {
      // 竞态：发送前一轮刚好结束。消息没有排队，转为正常发送。
      agPendingTake(sid, text);
      if (sameView) {
        const userEvent = { type: "user", text, ts: Date.now() };
        agEvents.push(userEvent);
        agAppendEvent(userEvent);
        agUpdateHeader();
        agRenderPending();
      }
    }
  } catch (e) {
    const sameView = !!(agMeta && agMeta.id === sid);
    agPendingTake(sid, text);
    if (sameView) {
      agRenderPending();
      const i = agEvents.length - 1;
      if (!runningNow && i >= 0 && agEvents[i].type === "user" && agEvents[i].text === text) {
        agEvents.splice(i, 1);
      }
      agRender();
      if (fromInput) {
        box.value = backup;
        agUxApi?.saveDraft(sid);
      }
      agRunning = false;
      agPaintRunUi();
    }
    agSyncRunning();
    toast(String(e));
    return;
  }
  agRunSessions.add(sid);
  if (agMeta && agMeta.id === sid) {
    agCancelStreamRafs();
    agStreamText = "";
    agStreamNode = null;
    agRunning = true;
    agPaintRunUi();
    agUpdateHeader();
  }
}

function agEnsureStreamNode() {
  if (agStreamNode && agStreamNode.isConnected) return agStreamNode;
  const box = agEl("ag-chat");
  const node = agMsgNode("assistant", "", null, { running: true });
  node.classList.add("streaming");
  box.appendChild(node);
  agStreamNode = node;
  return node;
}

function agFlushStream() {
  if (agStreamRaf) { cancelAnimationFrame(agStreamRaf); agStreamRaf = 0; }
  if (!agStreamNode || !agStreamNode.isConnected) return;
  const bubble = agStreamNode.querySelector(".bubble");
  if (bubble) {
    bubble.innerHTML = agMd(agStreamText);
    agDecorateAssistant(bubble);
  }
  agScrollTail(false);
}

async function bindAgent() {
  if (!agEl("ag-chat")) return;
  if (window.kdockOnLang) {
    window.kdockOnLang(() => {
      agRenderPending();
      agUxApi?.syncLabels();
      agRenderTree();
      agSyncPolicyUI();
      agUpdateHeader();
      agPaintRunUi();
      agSyncReasoningControl();
      agEnsurePresets();
      void agLoadQuickModels();
      if (!agRunning) agRender();
    });
  }
  agInitReasoningModes();
  await agLoadConfig();
  await agEnsureComposer();
  void agEnsureUx();
  await agLoadTree();
  // 打开最近一个对话；一个都没有才新建
  if (!agMeta) {
    if (agSessions.length) await agOpenSession(agSessions[0].id);
    else await agNewSession(agWorkspaces[0] && agWorkspaces[0].id);
  }
  agLoadSkills();
  // 老版「常驻技能」一次性迁移到全局指导（AGENTS.md）：保行为不变，只是换了载体
  invoke("agent_migrate_always_skills").then((r) => {
    if (r && r.migrated) {
      toast(en("已把常驻技能迁移到「全局指导」：") + (r.slugs || []).join(", "));
      agLoadSkills();
    }
  }).catch(() => {});
  agLoadMcps();
  agLoadTools();
  bindAgentPanes();
  bindQuickModels();
  // 事件可能丢/可能晚到，这里做兜底：agent 页可见且窗口未隐藏时每 1.5 秒跟后端对一次"在不在跑"
  setInterval(() => {
    if (document.hidden) return;
    const pane = document.querySelector('[data-work="agent"]');
    if (!pane || pane.hidden) return;
    agSyncRunning();
  }, 1500);

  agEl("ag-send").onclick = () => agSend();
  if (agEl("ag-perm")) {
    agEl("ag-perm").onchange = async () => {
      if (!agMeta) return toast("先建一个会话");
      const perm = agEl("ag-perm").value;
      try {
        const r = await invoke("agent_session_set_perm", { id: agMeta.id, perm });
        agMeta.perm = perm;
        // 切成"自动"时后端会把正等着的审批直接放行 —— 前端那张卡片也得跟着改成"已放行"，
        // 不然它挂着"允许/拒绝"两个已经没用的按钮（点下去也没人接）
        if (perm === "auto") agMarkPendingApprovalsAuto();
        agSyncPolicyUI();
        toast(perm === "read" ? "只读：写设备/写文件/烧录都会被拒" :
              perm === "auto" ? `自动：危险动作直接执行${r && r.autoApproved ? `（顺手放行 ${r.autoApproved} 个待批准）` : ""}` :
              "需要批准：危险动作会先弹给你点");
      } catch (e) { toast(String(e)); }
    };
  }
  if (agEl("ag-sandbox")) {
    agEl("ag-sandbox").onchange = async () => {
      if (!agMeta) return toast("先建一个会话");
      const value = agEl("ag-sandbox").value;
      const mode = value === "trusted" ? "trusted" : "workspace";
      const network = value === "workspace-net";
      try {
        const r = await invoke("agent_session_set_sandbox", { id: agMeta.id, mode, network });
        agMeta.sandbox_mode = r.mode;
        agMeta.sandbox_network = r.network;
        agSyncPolicyUI();
        toast(mode === "trusted"
          ? "完全访问：命令可访问整台机器，请只在必要时使用"
          : network ? "工作区 AppContainer：仅工作区写入，允许网络" : "工作区 AppContainer：仅工作区写入，默认断网");
      } catch (e) {
        toast(String(e));
      }
    };
  }
  agEl("ag-attach").onclick = () => agAttachFiles().catch(e=>toast(String(e)));
  agEl("ag-artifacts").onclick = async () => {
    if (!agMeta) await agNewSession(undefined, { keepInput:true });
    if (agMeta) (await agMaterials()).library(agMeta.id,toast);
  };
  if (agEl("ag-ws-new")) agEl("ag-ws-new").onclick = agNewWorkspace;
  if (agEl("ag-more")) {
    agEl("ag-more").onclick = (e) => {
      e.stopPropagation();
      const pop = agEl("ag-more-pop");
      pop.hidden = !pop.hidden;
      agUpdateHeader();
    };
  }
  document.addEventListener("click", (e) => {
    const pop = agEl("ag-more-pop");
    if (pop && !pop.hidden && !e.target.closest(".aghistwrap")) pop.hidden = true;
  });
  document.addEventListener("keydown", (e) => {
    const pop = agEl("ag-more-pop");
    if (e.key === "Escape" && pop && !pop.hidden) {
      pop.hidden = true;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  if (agEl("ag-m-goal")) {
    agEl("ag-m-goal").onclick = () => {
      agEl("ag-more-pop").hidden = true;
      const card = agEl("ag-goal-card");
      const text = agEl("ag-goal-text");
      if (card) card.hidden = false;
      if (text) { text.focus(); text.select(); }
    };
  }
  if (agEl("ag-m-compact")) {
    agEl("ag-m-compact").onclick = async () => {
      agEl("ag-more-pop").hidden = true;
      if (!agMeta) return;
      const r = await invoke("agent_compact", { sessionId: agMeta.id }).catch((e) => ({ note: String(e) }));
      toast(r.note || "完成");
      await agOpenSession(agMeta.id);
    };
  }
  if (agEl("ag-m-rename")) {
    agEl("ag-m-rename").onclick = async () => {
      agEl("ag-more-pop").hidden = true;
      if (!agMeta) return;
      const name = await agAsk("给这个对话起个名字", agMeta.title || "", "重命名对话");
      if (!name) return;
      await invoke("agent_session_rename", { id: agMeta.id, title: name }).catch((e) => toast(String(e)));
      agMeta.title = name;
      agUpdateHeader();
      agLoadTree();
    };
  }
  if (agEl("ag-m-del")) {
    agEl("ag-m-del").onclick = async () => {
      agEl("ag-more-pop").hidden = true;
      if (!agMeta || !(await agConfirm("删掉这个对话？", "删除对话", true))) return;
      const delId = agMeta.id;
      try {
        await invoke("agent_session_delete", { id: delId });
          (await agMaterials()).forget(delId).catch(e=>toast(String(e)));
      } catch (e) {
        toast(String(e));
        return;
      }
      agClearSessionApprovals(delId, en("已删除"));
      agResetStreamState();
      agSetMeta(null, "deleted");
      agEvents = [];
      agRender();
      await agLoadTree();
    };
  }
  if (agEl("ag-stop")) agEl("ag-stop").onclick = agStopCurrent;
  if (agEl("ag-stop-all")) {
    agEl("ag-stop-all").onclick = async () => {
      if (!agMeta) return;
      const children = agSessions
        .filter((s) => s.parent_session === agMeta.id && agRunSessions.has(s.id))
        .map((s) => s.id);
      if (!children.length) return;
      await Promise.all(children.map((id) =>
        invoke("agent_stop", { session: id }).catch(() => {})));
      toast(`已请求停止 ${children.length} 个子任务`);
      await agSyncRunning();
      agLoadTree();
    };
  }
  agEl("ag-input").addEventListener("input", () => { agSyncWelcome(); agSetSendDisabled(agRunning); });
  agEl("ag-input").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (agComposerApi?.handleKey(e)) return;
    if (e.key !== "Enter") return;
    // Enter 直接发（跟传输页、其它 agent 工具一致）；Shift+Enter 才是换行。
    // 跑着的时候也发：算"补充"，后端排队并入下一轮。
    if (e.shiftKey) return;
    e.preventDefault();
    agSend();
  });
  // 供应商：两个子页（使用 / 新增）
  document.querySelectorAll("#ag-prov-tabs .segtab").forEach((b) => {
    b.onclick = () => b.dataset.provtab === "new" ? agBeginProviderAdd() : agProvTab("use");
  });
  agEnsurePresets();
  if (agEl("ag-prov-add")) agEl("ag-prov-add").onclick = () => agBeginProviderAdd();
  if (agEl("ag-open-catalog")) agEl("ag-open-catalog").onclick = () => agProvTab("catalog");
  if (agEl("md-back")) agEl("md-back").onclick = () => agBeginProviderAdd();
  if (agEl("ag-prov-back")) {
    agEl("ag-prov-back").onclick = () => {
      if (agOnProviderForm()) agShowProviderPicker();
      else agProvTab("use");
    };
  }
  if (agEl("md-search")) {
    agEl("md-search").addEventListener("input", () => { mdSetQuery(agEl("md-search").value || ""); });
  }
  if (agEl("md-refresh")) agEl("md-refresh").onclick = () => mdEnsure(true);
  if (agEl("md-add")) agEl("md-add").onclick = () => mdAddModel();
  if (agEl("md-id")) agEl("md-id").addEventListener("input", () => mdRenderPick(false));
  if (agEl("ag-model-pick")) {
    agEl("ag-model-pick").onchange = () => {
      const v = agEl("ag-model-pick").value;
      if (v && agEl("ag-p-model")) agEl("ag-p-model").value = v;
    };
  }
  if (agEl("ag-p-endpoint")) agEl("ag-p-endpoint").addEventListener("input", agClearModelPicker);
  if (agEl("ag-p-kind")) agEl("ag-p-kind").addEventListener("change", agClearModelPicker);
  agEl("ag-provider").onchange = () => {
    const id = agEl("ag-provider").value;
    if (!id) return;
    agUseProvider(id);
  };
  if (agEl("ag-prov-cancel")) {
    agEl("ag-prov-cancel").onclick = async () => {
      agNewProfile = false;
      agProvTab("use");
      await agLoadConfig();
    };
  }
  document.querySelectorAll("#ag-ctx-presets .chipbtn").forEach((b) => {
    b.onclick = () => {
      agEl("ag-p-ctx").value = b.dataset.ctx;
      agSyncTokenLimitBounds(true);
    };
  });
  if (agEl("ag-p-ctx")) {
    agEl("ag-p-ctx").oninput = () => agSyncTokenLimitBounds(false);
    agEl("ag-p-ctx").onchange = () => agSyncTokenLimitBounds(true);
  }
  if (agEl("ag-p-res")) agEl("ag-p-res").onchange = () => agSyncTokenLimitBounds(true);
  if (agEl("ag-p-reasoning")) agEl("ag-p-reasoning").onchange = agUpdateAdvancedSummary;
  if (agEl("ag-p-price-cur")) agEl("ag-p-price-cur").onchange = agUpdateAdvancedSummary;
  if (agEl("ag-p-peak-enabled")) agEl("ag-p-peak-enabled").onchange = agUpdateAdvancedSummary;
  agEl("ag-prov-save").onclick = agSaveProvider;
  if (agEl("ag-prov-import")) agEl("ag-prov-import").onclick = agImportProviders;
  if (agEl("ag-prov-export")) agEl("ag-prov-export").onclick = agExportProviders;
  if (agEl("ag-prov-testall")) agEl("ag-prov-testall").onclick = agTestAllProviders;
  if (agEl("ag-p-reason-test")) {
    agEl("ag-p-reason-test").onclick = async () => {
      const probe = agFormProvider();
      const efforts = probe.reasoning_efforts || [];
      const state = agEl("ag-p-reason-test-state");
      const box = agEl("ag-p-reason-result");
      if (!probe.endpoint || !probe.model) return toast("先填地址和模型名");
      if (!efforts.length) return toast("先在「可用思考强度」里至少勾一个档位");
      agEl("ag-p-reason-test").disabled = true;
      if (state) state.textContent = en("测试中…每个档位会真实请求一次");
      if (box) { box.hidden = true; box.innerHTML = ""; }
      try {
        const r = await invoke("agent_probe_reasoning", {
          provider: probe, apiKey: agFormKey(), efforts,
        });
        if (state) state.textContent = `${r.results.length} ${en("个档位完成")}`;
        if (box) {
          box.hidden = false;
          const head = document.createElement("div");
          head.className = "reasonhead";
          head.textContent = en("真实请求观察（不是隐藏 CoT 的绝对证明）");
          box.appendChild(head);
          for (const item of r.results) {
            const row = document.createElement("div");
            row.className = "reasonrow" + (item.ok ? "" : " bad");
            row.innerHTML =
              `<b>${agEscape(agReasoningName(item.effort) || item.effort)}</b>` +
              (item.ok
                ? `<span>${en("思考")} ${item.reasoning_chars} ${en("字")} · ${en("首字")} ${item.first_ms}ms · ${en("出字")} ${item.gen_ms}ms · ${item.completion_tokens} tok</span>` +
                  (item.reasoning_preview ? `<small>${agEscape(item.reasoning_preview)}</small>` : `<small>${en("接口未暴露思考正文")}</small>`)
                : `<span>${agEscape(item.error || "失败")}</span>`);
            box.appendChild(row);
          }
        }
      } catch (e) {
        if (state) state.textContent = en("测试失败");
        if (box) { box.hidden = false; box.textContent = String(e); }
        toast(String(e));
      } finally {
        agEl("ag-p-reason-test").disabled = false;
      }
    };
  }
  agEl("ag-p-models").onclick = async () => {
    const probe = agFormProvider();
    if (!probe.endpoint) return toast("先填地址（endpoint）");
    try {
      const list = await invoke("agent_probe_models", { provider: probe, apiKey: agFormKey() });
      agSetModelOptions(list);
      toast(list.length ? `拉到 ${list.length} 个模型，右侧下拉直接选` : "这个服务没给模型列表，手填吧");
    } catch (e) { toast(String(e)); }
  };
  agEl("ag-p-ping").onclick = async () => {
    const probe = agFormProvider();
    if (!probe.endpoint) return toast("先填地址（endpoint）");
    toast("正在请求…");
    try { toast(await invoke("agent_probe_chat", { provider: probe, apiKey: agFormKey() })); }
    catch (e) { toast(String(e)); }
  };

  // 技能 / MCP 的"管理"按需懒加载自 skills-mcp-studio.js（Agent 信息页只留开关）
  if (agEl("set-tool-filter")) agEl("set-tool-filter").oninput = () => renderToolsPage();
  if (agEl("ag-skill-refresh")) agEl("ag-skill-refresh").onclick = () => agLoadSkills();
  if (agEl("ag-mcp-refresh")) agEl("ag-mcp-refresh").onclick = () => agLoadMcps();
  // 「＋」：技能 / MCP 的导入与新增都在设置页，直接跳过去（这一页只管开关）
  if (agEl("ag-skill-add")) agEl("ag-skill-add").onclick = () => openSettings("skills");
  if (agEl("ag-mcp-add")) agEl("ag-mcp-add").onclick = () => openSettings("mcp");
}

async function agLoadConfig() {
  try { agCfg = await invoke("agent_config_get"); } catch (_) { return; }
  try { agSpeed = await invoke("agent_speed_get"); } catch (_) { agSpeed = agSpeed || {}; }
  agNewProfile = false;
  const sel = agEl("ag-provider");
  if (sel) {
    sel.innerHTML = "";
    if (!agCfg.providers.length) sel.innerHTML = '<option value="">' + en("还没有模型") + '</option>';
    for (const p of agCfg.providers) {
      const o = document.createElement("option");
      o.value = p.id; o.textContent = agTrName(p.name) + " · " + p.model;
      sel.appendChild(o);
    }
    if (agCfg.activeId) sel.value = agCfg.activeId;
  }
  if (agEl("ag-key-hint")) {
    const scheme = agCfg.secretScheme === "dpapi"
      ? "Windows DPAPI" + en("（按当前用户加密）")
      : en("明文（非 Windows 平台）");
    agEl("ag-key-hint").textContent = `${en("密钥存储：")}${scheme}　${en("数据目录：")}${agCfg.dataDir}`;
  }
  await agLoadQuickModels();
  agEnsurePresets();
  agRenderProviders();
  // 用户正在「新增 / 编辑」页填表时，别被后台刷新把表单冲掉
  if (agCfg.providers.length && !agNewProfile && !agOnNewTab()) {
    agFillProvider(agCfg.activeId || (sel && sel.value) || agCfg.providers[0].id);
  }
  if (agMeta) agRenderInfo();
  agSetSendDisabled(agRunning);
  // 首次配完模型后立即刷新欢迎页，收起「先在设置里选择一个模型」横幅
  if (!agEvents.length) agRender();
}

let agNewProfile = false;

/* ── 供应商面板：已配置列表 + 两步添加流程（参考 CC Switch）────────────── */
function agOnNewTab() {
  return ["new", "catalog"].some((name) => {
    const p = document.querySelector(`.provtab[data-provtab-pane="${name}"]`);
    return !!p && !p.hidden;
  });
}

function agOnProviderForm() {
  const form = agEl("ag-prov-step-form");
  return !!form && !form.hidden;
}

function agShowProviderPicker() {
  agNewProfile = false;
  if (agEl("ag-prov-step-pick")) agEl("ag-prov-step-pick").hidden = false;
  if (agEl("ag-prov-step-form")) agEl("ag-prov-step-form").hidden = true;
  if (agEl("ag-prov-new-title")) agEl("ag-prov-new-title").textContent = en("添加模型");
  if (agEl("ag-prov-new-sub")) agEl("ag-prov-new-sub").textContent = en("选择来源，再填写连接信息");
  if (agEl("ag-prov-step")) agEl("ag-prov-step").textContent = "1 / 2";
}

function agBeginProviderAdd() {
  agShowProviderPicker();
  agProvTab("new");
}

function agPickPreset(p) {
  if (!p) return;
  agNewProfile = true;
  if (agEl("ag-p-id")) {
    agEl("ag-p-id").readOnly = false;
    agEl("ag-p-id").title = "";
  }
  agClearModelPicker();
  agEl("ag-p-vision").checked = !!p.supports_vision;
  agEl("ag-p-id").value = p.id;
  agEl("ag-p-name").value = p.name;
  agEl("ag-p-endpoint").value = p.endpoint;
  agEl("ag-p-model").value = p.model;
  agEl("ag-p-ctx").value = p.ctx;
  agSyncTokenLimitBounds(true);
  const efforts = agRecommendedEfforts(p.model, false);
  agSetReasoningModes(efforts, efforts.includes("medium") ? "medium" : "");
  agFillPricingForm(agPriceFallback(p.model));
  if (agEl("ag-p-peak-enabled")) agEl("ag-p-peak-enabled").checked = /deepseek/i.test(p.model);
  if (agEl("ag-p-kind")) agEl("ag-p-kind").value = p.kind || "openai";
  agUpdateAdvancedSummary();
  const picked = agEl("ag-prov-selected-preset");
  if (picked) {
    picked.textContent = "";
    const mark = document.createElement("span");
    mark.className = "provselected-mark";
    mark.textContent = (p.name.match(/[A-Za-z\u4e00-\u9fff]/) || ["M"])[0].toUpperCase();
    const copy = document.createElement("span");
    copy.className = "provselected-copy";
    const name = document.createElement("strong");
    name.textContent = en(p.name);
    const note = document.createElement("small");
    note.textContent = en(p.note || "");
    copy.append(name, note);
    picked.append(mark, copy);
  }
  if (agEl("ag-prov-step-pick")) agEl("ag-prov-step-pick").hidden = true;
  if (agEl("ag-prov-step-form")) agEl("ag-prov-step-form").hidden = false;
  if (agEl("ag-prov-new-title")) agEl("ag-prov-new-title").textContent = en("添加模型") + " · " + en(p.name);
  if (agEl("ag-prov-new-sub")) agEl("ag-prov-new-sub").textContent = en("补全 API Key，确认参数后保存");
  if (agEl("ag-prov-step")) agEl("ag-prov-step").textContent = "2 / 2";
  agEl("ag-p-key").focus();
}

function agProvTab(name) {
  if (name === "use") agNewProfile = false;
  const tabName = name === "catalog" ? "new" : name;
  document.querySelectorAll("#ag-prov-tabs .segtab").forEach((b) =>
    b.classList.toggle("active", b.dataset.provtab === tabName));
  document.querySelectorAll(".provtab").forEach((p) => { p.hidden = p.dataset.provtabPane !== name; });
  if (name === "catalog") mdEnsure(false);
  if (name === "new") agEnsurePresets();
  if (LANG === "en") langWalk();
}

/** 「编辑」= 带着这条的数据跳到「新增 / 编辑」那一页 */
function agProvToEdit(p) {
  if (agEl("ag-p-id")) {
    agEl("ag-p-id").readOnly = true;
    agEl("ag-p-id").title = en("编辑已有模型时内部 ID 不可修改");
  }
  if (agEl("ag-prov-new-title")) agEl("ag-prov-new-title").textContent = en("编辑：") + agTrName(p.name || p.id);
  if (agEl("ag-prov-new-sub")) agEl("ag-prov-new-sub").textContent = en("修改连接、模型和能力参数");
  if (agEl("ag-prov-step")) agEl("ag-prov-step").textContent = en("编辑");
  if (agEl("ag-prov-step-pick")) agEl("ag-prov-step-pick").hidden = true;
  if (agEl("ag-prov-step-form")) agEl("ag-prov-step-form").hidden = false;
  const picked = agEl("ag-prov-selected-preset");
  if (picked) {
    picked.textContent = "";
    const mark = document.createElement("span");
    mark.className = "provselected-mark";
    mark.textContent = (p.name.match(/[A-Za-z\u4e00-\u9fff]/) || ["M"])[0].toUpperCase();
    const copy = document.createElement("span");
    copy.className = "provselected-copy";
    const name = document.createElement("strong");
    name.textContent = agTrName(p.name || p.id);
    const note = document.createElement("small");
    note.textContent = `${p.model} · ${p.endpoint}`;
    copy.append(name, note);
    picked.append(mark, copy);
  }
  agProvTab("new");
}

/** 切"当前用哪个模型"：全局 active + 当前会话记住的 profile 一起换 */
async function agUseProvider(id, silent) {
  if (!id) return;
  const before = (agCfg && agCfg.activeId) || "";
  try {
    await invoke("agent_provider_set_active", { id });
  } catch (e) { toast(String(e)); return; }
  // 会话自己也有"用哪个 profile"的记忆，不一起改的话上下文面板/压缩判断还是旧模型的口径
  const sid = agMeta && agMeta.id;
  let switched = null;
  if (sid) {
    switched = await invoke("agent_session_set_provider", { id: sid, providerId: id }).catch(() => null);
    if (switched && agMeta) {
      agMeta.provider_id = switched.provider || agMeta.provider_id;
      agMeta.model = switched.model || agMeta.model;
      agMeta.reasoning_effort = switched.reasoning_effort || "";
    }
  }
  await agLoadConfig();
  agSyncReasoningControl();
  agRefreshPricing(true);
  if (!silent) {
    const p = (agCfg.providers || []).find((x) => x.id === id);
    toast(en("后面这轮用：") + (p ? agTrName(p.name) : id));
  }
  if (before !== id) await agGuardContextFit();
}

/** 半路换成上下文更小的模型：旧会话可能已经装不进新窗口 → 主动压一次。
 *  注意口径：预算要按**新** profile 的窗口算（`agent_context_breakdown` 报的是会话当前记的那个，
 *  换模型那一刻还是旧的）；用量取"后端报的 prompt_tokens"和本地估算里的大者。 */
async function agGuardContextFit() {
  const sid = agMeta && agMeta.id;
  if (!sid || !agCfg) return;
  if (agRunning) return;                       // 正在跑就交给后端这一轮的边界处理
  const np = (agCfg.providers || []).find((x) => x.id === agCfg.activeId);
  if (!np) return;
  const budget = Math.max(4096, (Number(np.context_window) || 0) - (Number(np.max_output_tokens ?? np.reserve_output) || 32768));
  if (!budget) return;
  let b;
  try { b = await invoke("agent_context_breakdown", { sessionId: sid }); } catch (_) { return; }
  const used = Math.max(Number(b.used) || 0, Number(b.lastPromptTokens) || 0);
  if (!used) return;
  if (used * 10 < budget * 8) return;          // 跟后端一个口径：留 20% 余量
  toast(`${en("新模型窗口更小：当前约")} ${used} tokens${en("，预算")} ${budget} —— ${en("先压一次上下文")}`);
  try {
    await invoke("agent_compact", { sessionId: sid });
    await agRefreshBreakdown();
  } catch (e) { toast(en("压缩失败：") + String(e)); }
}

/** 表单现在填的是什么（探针用，不用先保存） */
function agFormNum(id, fallback) {
  const el = agEl(id);
  if (!el || el.value === "") return fallback;
  const n = Number(el.value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function agPricingFromForm() {
  const fallback = agPriceFallback(agEl("ag-p-model") ? agEl("ag-p-model").value : "");
  return {
    currency: agEl("ag-p-price-cur") ? agEl("ag-p-price-cur").value : fallback.currency,
    peak_enabled: !!(agEl("ag-p-peak-enabled") && agEl("ag-p-peak-enabled").checked),
    peak_hit: agFormNum("ag-p-peak-hit", fallback.peak_hit),
    peak_miss: agFormNum("ag-p-peak-miss", fallback.peak_miss),
    peak_out: agFormNum("ag-p-peak-out", fallback.peak_out),
    offpeak_hit: agFormNum("ag-p-offpeak-hit", fallback.offpeak_hit),
    offpeak_miss: agFormNum("ag-p-offpeak-miss", fallback.offpeak_miss),
    offpeak_out: agFormNum("ag-p-offpeak-out", fallback.offpeak_out),
  };
}

function agFillPricingForm(pricing) {
  const p = pricing || AG_PRICE_FIXED;
  if (agEl("ag-p-price-cur")) agEl("ag-p-price-cur").value = String(p.currency || "CNY").toUpperCase();
  if (agEl("ag-p-peak-enabled")) agEl("ag-p-peak-enabled").checked = !!p.peak_enabled;
  agEl("ag-p-peak-hit").value = p.peak_hit;
  agEl("ag-p-peak-miss").value = p.peak_miss;
  agEl("ag-p-peak-out").value = p.peak_out;
  agEl("ag-p-offpeak-hit").value = p.offpeak_hit;
  agEl("ag-p-offpeak-miss").value = p.offpeak_miss;
  agEl("ag-p-offpeak-out").value = p.offpeak_out;
}

function agTokenLimits() {
  const rawContext = Number(agEl("ag-p-ctx").value);
  const rawOutput = Number(agEl("ag-p-res").value);
  const context = Math.max(
    8192,
    Math.min(10_000_000, Number.isFinite(rawContext) && rawContext > 0 ? Math.floor(rawContext) : 128000),
  );
  const requestedOutput =
    Number.isFinite(rawOutput) && rawOutput > 0 ? Math.floor(rawOutput) : 32768;
  const maxAllowed = Math.max(1024, Math.min(65536, context - 4096));
  const maxOutput = Math.max(1024, Math.min(maxAllowed, requestedOutput));
  return { context, maxAllowed, maxOutput };
}

function agSyncTokenLimitBounds(normalize) {
  const ctx = agEl("ag-p-ctx");
  const out = agEl("ag-p-res");
  if (!ctx || !out) return agTokenLimits();
  const limits = agTokenLimits();
  out.max = String(limits.maxAllowed);
  if (normalize) {
    ctx.value = String(limits.context);
    out.value = String(limits.maxOutput);
  }
  return limits;
}

function agNormalizedLimits() {
  const limits = agTokenLimits();
  return { context: limits.context, maxOutput: limits.maxOutput };
}

function agReadTemp() {
  const raw = String((agEl("ag-p-temp") && agEl("ag-p-temp").value) ?? "").trim();
  if (raw === "") return 0.2;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0.2;
}

function agFormProvider() {
  const limits = agNormalizedLimits();
  return {
    id: (agEl("ag-p-id").value || "probe").trim(),
    name: (agEl("ag-p-name").value || "probe").trim(),
    kind: agEl("ag-p-kind") ? agEl("ag-p-kind").value : "openai",
    endpoint: agEl("ag-p-endpoint").value.trim(),
    model: agEl("ag-p-model").value.trim(),
    api_key_ref: (agEl("ag-p-id").value || "").trim(),
    temperature: agReadTemp(),
    reasoning_efforts: agSelectedReasoningEfforts(),
    reasoning_effort: agEl("ag-p-reasoning") ? agEl("ag-p-reasoning").value : "",
    context_window: limits.context,
    max_output_tokens: limits.maxOutput,
    max_messages: 40,
    supports_tools: agEl("ag-p-tools").checked,
    supports_stream: agEl("ag-p-stream").checked,
    supports_vision: agEl("ag-p-vision").checked,
    pricing: agPricingFromForm(),
  };
}

function agFormKey() {
  const k = (agEl("ag-p-key").value || "").trim();
  return k ? k : null;      // 空的话后端会回退到密钥库里存的那把
}

function agClearModelPicker() {
  const pick = agEl("ag-model-pick");
  if (pick) {
    pick.innerHTML = "";
    pick.hidden = true;
  }
  if (agEl("ag-model-list")) agEl("ag-model-list").innerHTML = "";
}

/** 「拉模型列表」之后同时填 datalist 和可点选下拉；输入框已有文字也能直接选。 */
function agSetModelOptions(list) {
  const dl = agEl("ag-model-list");
  const pick = agEl("ag-model-pick");
  const models = [...new Set((list || []).map((x) => String(x)).filter(Boolean))];
  if (dl) {
    dl.innerHTML = "";
    for (const m of models) {
      const o = document.createElement("option");
      o.value = m;
      dl.appendChild(o);
    }
  }
  if (!pick) return;
  pick.innerHTML = "";
  if (!models.length) {
    pick.hidden = true;
    return;
  }
  const ph = document.createElement("option");
  ph.value = "";
  ph.textContent = en("选择模型…");
  pick.appendChild(ph);
  for (const m of models) {
    const o = document.createElement("option");
    o.value = m;
    o.textContent = m;
    pick.appendChild(o);
  }
  const cur = (agEl("ag-p-model") && agEl("ag-p-model").value || "").trim();
  if (models.includes(cur)) pick.value = cur;
  pick.hidden = false;
}

/** 对话页那个"模型"下拉：切当前生效的 profile */
function agTrName(name) {
  const s = String(name || "");
  if (LANG !== "en") return s;
  return en(s);
}

/** 出字速度：每个 profile 一条 {last, avg, tokens, ms, samples} */
let agSpeed = {};
const fmtTps = (v) => (v > 0 ? (v >= 100 ? Math.round(v) : v.toFixed(1)) + " tok/s" : "");
const AG_REASONING_OPTIONS = [
  ["none", "关闭思考"], ["minimal", "极低"], ["low", "低"], ["medium", "中"],
  ["high", "高"], ["xhigh", "极高"], ["max", "最大"], ["ultra", "超强"],
];
const AG_REASONING_NAMES = Object.fromEntries(AG_REASONING_OPTIONS);
const agReasoningName = (v) => AG_REASONING_NAMES[String(v || "")] || "";

function agSelectedReasoningEfforts() {
  return [...document.querySelectorAll("#ag-p-reasoning-modes input:checked")]
    .map((el) => el.value)
    .filter(Boolean);
}

function agUpdateAdvancedSummary() {
  const out = agEl("ag-prov-advanced-summary");
  if (!out) return;
  const efforts = agSelectedReasoningEfforts();
  const selected = agEl("ag-p-reasoning") ? agEl("ag-p-reasoning").value : "";
  const cur = agEl("ag-p-price-cur") ? agEl("ag-p-price-cur").value : "USD";
  const peak = !!(agEl("ag-p-peak-enabled") && agEl("ag-p-peak-enabled").checked);
  if (LANG === "en") {
    out.textContent = `${efforts.length ? `${efforts.length} efforts` : "No reasoning"}${selected ? ` · ${en(agReasoningName(selected))}` : ""} · ${cur}${peak ? " · peak/off-peak" : ""}`;
  } else {
    out.textContent = `${efforts.length ? `${efforts.length} 档思考` : "未启用思考"}${selected ? ` · 默认${agReasoningName(selected)}` : ""} · ${cur}${peak ? " · 峰谷计费" : ""}`;
  }
}

function agSyncReasoningDefaultOptions(selected) {
  const sel = agEl("ag-p-reasoning");
  const modes = agSelectedReasoningEfforts();
  if (!sel) return;
  const want = selected == null ? sel.value : selected;
  sel.innerHTML = '<option value="">跟随模型默认</option>';
  for (const mode of modes) {
    const o = document.createElement("option");
    o.value = mode;
    o.textContent = en(agReasoningName(mode) || mode);
    sel.appendChild(o);
  }
  sel.value = modes.includes(want) ? want : "";
  agUpdateAdvancedSummary();
}

function agSetReasoningModes(modes, selected) {
  const box = agEl("ag-p-reasoning-modes");
  if (!box) return;
  const chosen = new Set((modes || []).filter((v) => AG_REASONING_NAMES[v]));
  box.innerHTML = "";
  for (const [value, label] of AG_REASONING_OPTIONS) {
    const lb = document.createElement("label");
    lb.className = "effortchip";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = value;
    cb.checked = chosen.has(value);
    cb.onchange = () => {
      agSyncReasoningDefaultOptions(null);
      agUpdateAdvancedSummary();
    };
    lb.append(cb, document.createTextNode(en(label)));
    box.appendChild(lb);
  }
  agSyncReasoningDefaultOptions(selected || "");
}

function agInitReasoningModes() {
  const box = agEl("ag-p-reasoning-modes");
  if (!box || box.dataset.ready) return;
  box.dataset.ready = "1";
  agSetReasoningModes([], "");
}

function agRecommendedEfforts(model, knownReasoning) {
  if (knownReasoning) return ["low", "medium", "high"];
  return /(?:reason|thinking|deepseek|glm|kimi|qwen3|o[134](?:-|$)|gpt-5)/i.test(String(model || ""))
    ? ["low", "medium", "high"]
    : [];
}

function agModelOptionText(p) {
  const bits = [agTrName(p.name)];
  if (p.model && !String(p.name || "").includes(p.model)) bits.push(p.model);
  const tps = fmtTps((agSpeed[p.id] || {}).last);
  if (tps) bits.push(tps);
  const reasoning = agReasoningName(p.reasoning_effort);
  if (reasoning) bits.push(reasoning);
  return bits.join(" · ");
}

function agActiveProvider() {
  const id = (agCfg && agCfg.activeId)
    || (agMeta && agMeta.provider_id)
    || "";
  return ((agCfg && agCfg.providers) || []).find((p) => p.id === id) || null;
}

function agSyncReasoningControl() {
  const wrap = agEl("ag-reasoning-wrap");
  const sel = agEl("ag-reasoning");
  const p = agActiveProvider();
  if (!wrap || !sel) return;
  const modes = (p && p.reasoning_efforts) || [];
  if (!modes.length) {
    wrap.hidden = true;
    sel.innerHTML = "";
    return;
  }
  wrap.hidden = false;
  const current = agMeta ? (agMeta.reasoning_effort || "") : "";
  const defaultText = p.reasoning_effort
    ? `${en("供应商默认")} · ${en(agReasoningName(p.reasoning_effort) || p.reasoning_effort)}`
    : en("供应商默认");
  sel.innerHTML = `<option value="">${agEscape(defaultText)}</option>`;
  for (const mode of modes) {
    const o = document.createElement("option");
    o.value = mode;
    o.textContent = en(agReasoningName(mode) || mode);
    sel.appendChild(o);
  }
  sel.value = modes.includes(current) ? current : "";
  sel.disabled = agRunning;
}

async function agLoadQuickModels() {
  const sel = agEl("ag-quick-model");
  if (!sel || !agCfg) return;
  sel.innerHTML = "";
  if (!agCfg.providers.length) {
    sel.innerHTML = '<option value="">（去设置里加一个）</option>';
    return;
  }
  for (const p of agCfg.providers) {
    const o = document.createElement("option");
    o.value = p.id; o.textContent = agModelOptionText(p);
    sel.appendChild(o);
  }
  const more = document.createElement("option");
  more.value = "__settings__"; more.textContent = en("＋ 新增/编辑…");
  sel.appendChild(more);
  sel.value = agCfg.activeId || agCfg.providers[0].id;
  agSyncReasoningControl();
}

function bindQuickModels() {
  const sel = agEl("ag-quick-model");
  if (!sel) return;
  sel.onchange = async () => {
    if (sel.value === "__settings__") {
      sel.value = (agCfg && (agCfg.activeId || (agCfg.providers[0] && agCfg.providers[0].id))) || "";
      openSettings("model");
      return;
    }
    await agUseProvider(sel.value);
  };
  const reasoning = agEl("ag-reasoning");
  if (reasoning) {
    reasoning.onchange = async () => {
      if (!agMeta) return toast("先建一个会话");
      try {
        const r = await invoke("agent_session_set_reasoning", {
          id: agMeta.id, effort: reasoning.value,
        });
        agMeta.reasoning_effort = r.reasoning_effort || "";
        toast(`${en("本会话思考强度：")}${agReasoningName(agMeta.reasoning_effort) || en("供应商默认")}`);
        agRenderInfo();
      } catch (e) {
        toast(String(e));
        agSyncReasoningControl();
      }
    };
  }
}

function agFillProvider(id) {
  const p = agCfg && agCfg.providers.find((x) => x.id === id);
  if (!p) return;
  agClearModelPicker();
  agEl("ag-p-id").value = p.id;
  agEl("ag-p-name").value = p.name;
  agEl("ag-p-endpoint").value = p.endpoint;
  if (agEl("ag-p-kind")) agEl("ag-p-kind").value = p.kind || "openai";
  agEl("ag-p-model").value = p.model;
  agEl("ag-p-key").value = "";
  agEl("ag-p-key").placeholder = en((agCfg.secrets || []).includes(p.api_key_ref) ? "已在密钥库里（留空=不改）" : "粘贴 API Key");
  agEl("ag-p-ctx").value = p.context_window;
  agEl("ag-p-res").value = p.max_output_tokens ?? p.reserve_output ?? 32768;
  agSyncTokenLimitBounds(false);
  agEl("ag-p-temp").value = p.temperature;
  agSetReasoningModes(p.reasoning_efforts || [], p.reasoning_effort || "");
  agEl("ag-p-tools").checked = !!p.supports_tools;
  agEl("ag-p-stream").checked = !!p.supports_stream;
  agEl("ag-p-vision").checked = !!p.supports_vision;
  agFillPricingForm(agEffectivePricing(p));
  agUpdateAdvancedSummary();
}

async function agSaveProvider() {
  let id = agEl("ag-p-id").value.trim();
  if (!id) {
    // 没填 ID 就用名字兜底（只给程序用，用户不用关心）
    const nm = agEl("ag-p-name").value.trim();
    id = (nm || "provider").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "provider";
    agEl("ag-p-id").value = id;
  }
  if (!agEl("ag-p-endpoint").value.trim()) return toast("地址（endpoint）不能空");
  if (!agEl("ag-p-model").value.trim()) return toast("模型名不能空");
  agSyncTokenLimitBounds(true);
  const limits = agNormalizedLimits();
  const provider = {
    id,
    name: agEl("ag-p-name").value.trim() || id,
    kind: agEl("ag-p-kind") ? agEl("ag-p-kind").value : "openai",
    endpoint: agEl("ag-p-endpoint").value.trim(),
    model: agEl("ag-p-model").value.trim(),
    api_key_ref: id,
    temperature: agReadTemp(),
    reasoning_efforts: agSelectedReasoningEfforts(),
    reasoning_effort: agEl("ag-p-reasoning") ? agEl("ag-p-reasoning").value : "",
    context_window: limits.context,
    max_output_tokens: limits.maxOutput,
    max_messages: 40,
    supports_tools: agEl("ag-p-tools").checked,
    supports_stream: agEl("ag-p-stream").checked,
    supports_vision: agEl("ag-p-vision").checked,
    pricing: agPricingFromForm(),
  };
  try {
    await invoke("agent_provider_save", { provider, makeActive: true });
    const key = agEl("ag-p-key").value.trim();
    if (key) await invoke("agent_secret_set", { name: id, value: key });
    agNewProfile = false;
    toast("已保存");
    await agLoadConfig();
    agProvTab("use");            // 存完回「使用」面板
  } catch (e) { toast(String(e)); }
}

/* ── 已配置的供应商：使用面板一行一个 —— 点行=切到它，行尾只有「编辑 / 删除」── */
let agProvTest = {};      // id -> { ok, text }  最近一次"测一测"的结果

function agProvRow(p, secrets) {
  const row = document.createElement("div");
  const active = !!(agCfg && agCfg.activeId === p.id);
  row.className = "provrow" + (active ? " active" : "");
  row.setAttribute("role", "button");
  row.tabIndex = 0;
  const main = document.createElement("div");
  main.className = "provmain";
  const title = document.createElement("div");
  title.className = "provtitle";
  const nm = document.createElement("span");
  nm.className = "nm";
  nm.textContent = agTrName(p.name || p.id);
  nm.title = active ? en("当前在用") : en("点一下切到它");
  const kind = document.createElement("span");
  const isAnth = (p.kind || "openai") === "anthropic";
  kind.className = "kind" + (isAnth ? " anthropic" : "");
  kind.textContent = isAnth ? "Anthropic" : "OpenAI";
  kind.title = isAnth ? "Anthropic /v1/messages" : en("OpenAI 兼容 /chat/completions");
  title.append(nm, kind);
  const activePill = document.createElement("span");
  activePill.className = "provactive" + (active ? "" : " off");
  activePill.textContent = active ? en("当前在用") : en("点击使用");
  title.appendChild(activePill);
  const meta = document.createElement("span");
  meta.className = "provmeta";
  const hasKey = secrets.includes(p.api_key_ref || p.id);
  const reasoning = agReasoningName(p.reasoning_effort);
  const tested = agProvTest[p.id];
  const testTxt = tested ? ` · ${tested.ok ? "✓" : "✕"} ${tested.text}` : "";
  meta.textContent = `${p.model}${reasoning ? " · " + en(reasoning) : ""} · ${p.endpoint}${hasKey ? "" : " · " + en("⚠ 没密钥")}${testTxt}`;
  meta.title = meta.textContent;
  main.append(title, meta);
  const mk = (label, title, fn) => {
    const b = document.createElement("button");
    b.className = "btn small provact"; b.textContent = label; b.title = title;
    b.onclick = (e) => { e.stopPropagation(); fn(); };
    return b;
  };
  const actions = document.createElement("div");
  actions.className = "provrow-actions";
  actions.appendChild(mk("⚡", en("测试"), async () => {
    try {
      const res = await invoke("agent_ping_provider", { id: p.id });
      agProvTest[p.id] = { ok: true, text: String(res || "OK").slice(0, 60) };
      toast(res);
    } catch (e) {
      agProvTest[p.id] = { ok: false, text: String(e).slice(0, 60) };
      toast(String(e));
    }
    agRenderProviders();
  }));
  actions.appendChild(mk("✎", en("在这条的基础上改"), () => {
    agNewProfile = false;
    agFillProvider(p.id);
    agProvToEdit(p);
  }));
  actions.appendChild(mk("×", en("删掉这个 profile（密钥一起删）"), async () => {
    const q = `${en("确定删掉")}「${agTrName(p.name || p.id)}」？${en("它的 API Key 也一起删。")}`;
    if (!(await agConfirm(q, en("删除供应商"), true))) return;
    try {
      await invoke("agent_provider_delete", { id: p.id });
      toast(en("已删除"));
    } catch (e) {
      toast(String(e));
      return;
    }
    agProvTest[p.id] = undefined;
    await agLoadConfig();
  }));
  actions.querySelectorAll("button")[2]?.classList.add("danger");
  row.append(main, actions);
  row.onclick = () => { if (!active) agUseProvider(p.id); };
  row.onkeydown = (e) => { if ((e.key === "Enter" || e.key === " ") && !active) { e.preventDefault(); agUseProvider(p.id); } };
  return row;
}

function agUpdateProviderSummary() {
  const id = (agCfg && agCfg.activeId) || "";
  const p = ((agCfg && agCfg.providers) || []).find((x) => x.id === id) || null;
  const name = agEl("ag-provider-name");
  const meta = agEl("ag-provider-meta");
  if (name) name.textContent = p ? agTrName(p.name || p.id) : en("尚未选择");
  if (meta) {
    meta.textContent = p
      ? `${p.model} · ${(p.kind || "openai") === "anthropic" ? "Anthropic" : "OpenAI"} · ${p.endpoint}`
      : en("添加一个模型后即可开始对话");
    meta.title = meta.textContent;
  }
}

function agRenderProviders() {
  const box = agEl("ag-prov-list");
  if (!box) return;
  const list = (agCfg && agCfg.providers) || [];
  const secrets = (agCfg && agCfg.secrets) || [];
  const pane = box.closest('[data-provtab-pane="use"]');
  const currentCard = pane?.querySelector(".provcurrent");
  const listHead = box.previousElementSibling;
  const footer = pane?.querySelector(".prov-footer");
  const hasAny = list.length > 0;
  if (currentCard) currentCard.hidden = !hasAny;
  if (listHead && listHead.classList.contains("cardtitle")) listHead.hidden = !hasAny;
  if (footer) footer.hidden = !hasAny;
  box.innerHTML = "";
  if (!hasAny) {
    const empty = document.createElement("div");
    empty.className = "provempty";
    const title = document.createElement("b");
    title.textContent = en("还没有模型");
    const sub = document.createElement("span");
    sub.textContent = en("从预设、模型目录添加，或导入已有配置。");
    const acts = document.createElement("div");
    acts.className = "provempty-acts";
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "btn small primary";
    addBtn.textContent = en("＋ 添加模型");
    addBtn.onclick = () => agBeginProviderAdd();
    const impBtn = document.createElement("button");
    impBtn.type = "button";
    impBtn.className = "btn small";
    impBtn.textContent = en("导入…");
    impBtn.onclick = () => agImportProviders();
    acts.append(addBtn, impBtn);
    empty.append(title, sub, acts);
    box.appendChild(empty);
  } else {
    for (const p of list) box.appendChild(agProvRow(p, secrets));
  }
  agUpdateProviderSummary();
}

async function agTestAllProviders() {
  const list = (agCfg && agCfg.providers) || [];
  if (!list.length) return toast("还没有供应商");
  toast(`开始逐个测 ${list.length} 个…`);
  let ok = 0;
  for (const p of list) {
    try {
      const r = await invoke("agent_ping_provider", { id: p.id });
      agProvTest[p.id] = { ok: true, text: r }; ok++;
    } catch (e) {
      agProvTest[p.id] = { ok: false, text: String(e) };
    }
    agRenderProviders();
  }
  toast(`${ok}/${list.length} 个可用`);
}

/** 导出 profile（**不含密钥**：密钥是 DPAPI 按用户加密的，本来也带不到别的机器） */
async function agExportProviders() {
  try {
    const data = { app: "KDock", kind: "providers", version: 1, providers: (agCfg && agCfg.providers) || [] };
    const p = await dlgSave({
      title: "导出供应商配置（不含密钥）", defaultPath: "kdock-providers.json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!p) return;
    await writeTextFile(p, JSON.stringify(data, null, 2));
    toast("已导出（密钥不在文件里，导过去要重新粘一次）");
  } catch (e) { toast(String(e)); }
}

/** 导入 profile（按 id 合并；缺密钥的下次用时会提示补） */
async function agImportProviders() {
  try {
    const p = await dlgOpen({
      title: "导入供应商配置", multiple: false, directory: false,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!p) return;
    const path0 = typeof p === "string" ? p : p.path;
    const v = JSON.parse(new TextDecoder().decode(await readFile(path0)));
    const list = Array.isArray(v) ? v : (v.providers || []);
    if (!Array.isArray(list) || !list.length) return toast("这个文件里没有 providers");
    let n = 0;
    for (const it of list) {
      if (!it || !it.id || !it.endpoint || !it.model) continue;
      await invoke("agent_provider_save", { provider: it, makeActive: false }).catch((e) => toast(`${it.id}: ${e}`));
      n++;
    }
    await agLoadConfig();
    toast(`导入 ${n} 个供应商（记得补 API Key）`);
  } catch (e) { toast(String(e)); }
}

let agSkillsErr = "";
let agMcpsErr = "";

async function agLoadSkills() {
  try {
    const rows = await invoke("agent_skills");
    agSkills = Array.isArray(rows) ? rows : [];
    agSkillsErr = "";
  } catch (e) {
    agSkills = [];
    agSkillsErr = String(e && e.message ? e.message : e);
  }
  agAlways = { slugs: [], bytes: 0, limit: 0 };        // 「常驻技能」已经取消了，留着这个变量只为兼容旧引用
  agRenderSkillTable();   // Agent 信息页：只展示 + 开关
  renderSkillsPage();     // 设置 → 技能：全部管理
}

/* ── Agent 信息页：技能 / MCP 只做"展示 + 开关" ───────────────────── */
function agRenderSkillTable() {
  const box = agEl("ag-skill-table");
  if (!box) return;
  box.innerHTML = "";
  if (!agSkills.length) {
    box.innerHTML = '<div class="agrow empty">' + en("（还没有技能）· 去「设置 → 技能」导入") + '</div>';
    return;
  }
  for (const s of agSkills) {
    const row = document.createElement("div");
    row.className = "agrow" + (s.enabled ? "" : " off");
    const nm = document.createElement("b");
    nm.textContent = s.slug;
    nm.title = s.path || "";
    const d = document.createElement("span");
    d.className = "d"; d.textContent = s.description || "（无描述）";
    const sz = document.createElement("span");
    sz.className = "sz"; sz.textContent = (s.size / 1024).toFixed(1) + " KB";
    const sw = document.createElement("input");
    sw.type = "checkbox"; sw.className = "sw"; sw.checked = !!s.enabled;
    sw.title = en(s.enabled ? "已启用（关掉后不进索引，只能由你点名读取）" : "已停用（不进索引，可点名读取）");
    sw.onchange = async () => {
      try {
        await invoke("agent_skill_set_enabled", { name: s.slug, on: sw.checked });
        toast(sw.checked ? `已启用 ${s.slug}` : `已停用 ${s.slug}`);
      } catch (e) {
        toast(String(e)); sw.checked = !sw.checked;
      }
      await agLoadSkills();
    };
    // 这一页只管"展示 + 开关"：使用/不使用；正文按需读（不再有"常驻"这回事）
    row.appendChild(nm); row.appendChild(d); row.appendChild(sz);
    row.appendChild(sw);
    box.appendChild(row);
  }
  const foot = document.createElement("div");
  foot.className = "agrow empty";
  foot.textContent = en("技能在这里只管开关：正文不进上下文，模型需要时自己读");
  box.appendChild(foot);
}

function agRenderMcpTable() {
  const box = agEl("ag-mcp-table");
  if (!box) return;
  box.innerHTML = "";
  if (!agMcps.length) {
    box.innerHTML = '<div class="agrow empty">' + en("（还没有 MCP 服务）· 去「设置 → MCP」新增") + '</div>';
    return;
  }
  for (const m of agMcps) {
    const row = document.createElement("div");
    row.className = "agrow" + (m.enabled ? "" : " off");
    const nm = document.createElement("b");
    nm.textContent = m.name || m.id;
    const d = document.createElement("span");
    d.className = "d";
    d.textContent = [m.command, ...(m.args || [])].join(" ");
    d.title = d.textContent;
    const sw = document.createElement("input");
    sw.type = "checkbox"; sw.className = "sw"; sw.checked = !!m.enabled;
    sw.title = en(m.enabled ? "已启用（工具会挂给 agent）" : "已停用");
    sw.onchange = async () => {
      try {
        await invoke("mcp_save", { server: { ...m, enabled: sw.checked } });
        toast(sw.checked ? `已启用 ${m.id}` : `已停用 ${m.id}`);
      } catch (e) {
        toast(String(e)); sw.checked = !sw.checked;
      }
      agLoadMcps();
    };
    row.appendChild(nm); row.appendChild(d); row.appendChild(sw);
    box.appendChild(row);
  }
}

/* ── 设置 → 技能 / MCP（按需懒加载 skills-mcp-studio.js） ─────────── */
let skillsMcpApi = null;
let skillsMcpPromise = null;
function ensureSkillsMcpStudio() {
  if (skillsMcpApi) return Promise.resolve(skillsMcpApi);
  if (!skillsMcpPromise) {
    skillsMcpPromise = import("./skills-mcp-studio.js").then(({ createSkillsMcpStudio }) => {
      skillsMcpApi = createSkillsMcpStudio({
        invoke,
        dlgOpen,
        agConfirm,
        toast,
        getLang: () => LANG,
        getGlobalSkills: () => agSkills || [],
        getSkillsError: () => agSkillsErr,
        getMcps: () => agMcps || [],
        getMcpsError: () => agMcpsErr,
        getCurrentWorkspace: () => (agMeta && agMeta.workspace) || "",
        onSkillsReload: () => agLoadSkills(),
        onMcpsReload: () => agLoadMcps(),
      });
      return skillsMcpApi;
    });
  }
  return skillsMcpPromise;
}
function renderSkillsPage() {
  skillsMcpApi?.onSkillsUpdated();
  renderToolsPage();
}
function renderMcpPage() {
  skillsMcpApi?.onMcpsUpdated();
}

/* ── 设置 → 工具：只读清单 + 使用/不使用（对新会话生效）───────────── */
let agToolRows = [];
let agToolsState = "idle"; // "idle" | "loading" | "ready" | "error"
let agToolsErr = "";
let agToolsReqSeq = 0;
async function renderToolsPage(forceReload = false) {
  const box = agEl("set-tool-list");
  if (!box) return;
  const filterInput = agEl("set-tool-filter");
  const sum = agEl("set-tool-sum");
  if (forceReload || agToolsState === "idle") {
    const req = ++agToolsReqSeq;
    agToolsState = "loading";
    agToolsErr = "";
    if (filterInput) filterInput.disabled = true;
    if (sum) sum.textContent = en("加载中…");
    box.innerHTML = `<div class="provempty"><b>${escapeHtml(en("正在加载工具列表…"))}</b></div>`;
    try {
      const res = await invoke("agent_tools_list");
      if (req !== agToolsReqSeq) return;
      agToolRows = Array.isArray(res) ? res : [];
      agToolsState = "ready";
    } catch (e) {
      if (req !== agToolsReqSeq) return;
      agToolRows = [];
      agToolsState = "error";
      agToolsErr = String(e && e.message ? e.message : e);
    } finally {
      if (req === agToolsReqSeq && filterInput) filterInput.disabled = false;
    }
  }
  box.innerHTML = "";
  if (agToolsState === "loading") {
    box.innerHTML = `<div class="provempty"><b>${escapeHtml(en("正在加载工具列表…"))}</b></div>`;
    return;
  }
  if (agToolsState === "error") {
    if (sum) sum.textContent = en("加载失败");
    const empty = document.createElement("div");
    empty.className = "provempty";
    const title = document.createElement("b");
    title.textContent = en("读取工具列表失败");
    const desc = document.createElement("span");
    desc.textContent = agToolsErr;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn small primary";
    retry.textContent = en("重试");
    retry.onclick = () => void renderToolsPage(true);
    empty.append(title, desc, retry);
    box.appendChild(empty);
    return;
  }
  const kw = ((filterInput || {}).value || "").trim().toLowerCase();
  const rows = agToolRows.filter((t) => !kw || (t.name + " " + (t.description || "")).toLowerCase().includes(kw));
  let onBytes = 0;
  for (const t of agToolRows) if (t.enabled) onBytes += t.bytes || 0;
  if (sum) sum.textContent = `${agToolRows.filter((x) => x.enabled).length}/${agToolRows.length} · ${(onBytes / 1024).toFixed(1)} KB`;
  if (!agToolRows.length) {
    const empty = document.createElement("div");
    empty.className = "provempty";
    const title = document.createElement("b");
    title.textContent = en("暂无可用工具");
    const desc = document.createElement("span");
    desc.textContent = en("当前未发现已注册的 Agent 工具，可点击刷新重新读取。");
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "btn small";
    refresh.textContent = en("刷新");
    refresh.onclick = () => void renderToolsPage(true);
    empty.append(title, desc, refresh);
    box.appendChild(empty);
    return;
  }
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "provempty";
    const title = document.createElement("b");
    title.textContent = en("没有匹配的工具");
    const desc = document.createElement("span");
    desc.textContent = en("尝试调整关键词或清除当前搜索条件。");
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "btn small";
    clearBtn.textContent = en("清除筛选");
    clearBtn.onclick = () => {
      if (filterInput) filterInput.value = "";
      void renderToolsPage(false);
    };
    empty.append(title, desc, clearBtn);
    box.appendChild(empty);
    return;
  }
  const order = ["通信", "工作区与执行", "设备与固件", "安卓调试", "仪器与固件分析", "屏幕与图像", "中控编排", "技能与环境", "界面与上下文", "其他"];
  const groups = new Map();
  for (const t of rows) {
    const cat = t.category || "其他";
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(t);
  }
  const bulk = async (cat, on) => {
    try {
      const r = await invoke("agent_tools_bulk_set", { category: cat, on });
      toast(String((r && r.note) || ""));
      void renderToolsPage(true);
    } catch (e) { toast(String(e)); }
  };
  for (const cat of [...order, ...groups.keys()].filter((v, i, a) => a.indexOf(v) === i)) {
    const items = groups.get(cat);
    if (!items || !items.length) continue;
    const head = document.createElement("div");
    head.className = "trow toolgrouphead";
    const title = document.createElement("span");
    title.className = "cardtitle";
    title.textContent = en(cat);
    const state = document.createElement("span");
    state.className = "lb";
    state.textContent = `${items.filter((x) => x.enabled).length}/${items.length}`;
    const grow = document.createElement("span"); grow.className = "grow";
    const allOn = document.createElement("button"); allOn.className = "btn small"; allOn.textContent = en("全开");
    allOn.onclick = () => bulk(cat, true);
    const allOff = document.createElement("button"); allOff.className = "btn small"; allOff.textContent = en("全关");
    allOff.onclick = () => bulk(cat, false);
    head.appendChild(title); head.appendChild(state); head.appendChild(grow); head.appendChild(allOn); head.appendChild(allOff);
    box.appendChild(head);
    for (const t of items) {
      const row = document.createElement("div");
      row.className = "row" + (t.enabled ? "" : " off") + (t.core ? " core" : "");
      const nm = document.createElement("span");
      nm.className = "nm"; nm.textContent = t.name;
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = (t.host ? en("界面") + " · " : "") + (t.danger ? en("需批准") + " · " : "") + ((t.bytes || 0) / 1024).toFixed(1) + " KB";
      row.title = (LANG === "en" && TOOL_DESC_EN[t.name]) || t.description || "";
      const sw = document.createElement("input");
      sw.type = "checkbox"; sw.className = "sw"; sw.checked = !!t.enabled;
      sw.disabled = !!t.core;
      if (t.core) row.title += "\n" + en("基本工具，不可关闭");
      sw.onchange = async () => {
        try {
          const r = await invoke("agent_tool_set", { name: t.name, on: sw.checked });
          toast(String((r && r.note) || ""));
          void renderToolsPage(true);
        } catch (e) { toast(String(e)); sw.checked = !sw.checked; }
      };
      row.appendChild(nm); row.appendChild(tag); row.appendChild(sw);
      box.appendChild(row);
    }
  }
}

/* ── 旧版 MCP 表单与技能绑定已迁移至懒加载模块 skills-mcp-studio.js ── */

/**
 * Agent 工具说明的英文对照。后端返回的是中文说明（那份同时给模型看），
 * 界面按工具名查这张表显示英文；查不到就用原文。
 */
const TOOL_DESC_EN = {
  link_open: "Open the agent's own link (serial/network). Any previous link is closed first.",
  link_close: "Close the agent's link.",
  link_status: "Check whether the agent's link is up.",
  link_send: "Write data to the link (text or HEX).",
  link_read: "Read from the link (until the silence timeout or an `until` hit).",
  device_list: "List a directory on the device (serial uses cshell ls, network uses the port 6666 service channel).",
  device_pull: "Pull a file from the device (verified with CRC32).",
  device_push: "Push a local file to the device.",
  firmware_info: "Read version / size / CRC32 of a .fw package.",
  firmware_upgrade: "Upgrade the device with a .fw package (serial or network). **Reboots the device** — verify the version afterwards.",
  local_run: "Run a command under the current session sandbox and return the exit code/output. Workspace mode uses AppContainer with no network by default; host mode is explicitly unsandboxed.",
  flash: "Flash the chip with an external programmer (J-Link / openocd / STM32CubeProgrammer).",
  scope: "Send a SCPI command to the oscilloscope (Rigol) and return its reply.",
  scope_connect: "Connect to the oscilloscope (RIGOL DS1000Z series, SCPI over TCP). Returns *IDN?.",
  scope_info: "Read the scope state: model, channels (on/off, scale, offset, coupling, probe), timebase, sample rate, trigger.",
  scope_measure: "Auto-measure one channel: Vpp / frequency / period / RMS / average / min / max / rise / fall / duty. Items with no signal come back null.",
  scope_waveform: "Read a waveform: a summary (points, span, min/max, Vpp, average, estimated frequency) plus an ASCII plot.",
  scope_screenshot: "Screenshot the scope as a PNG and report where it was saved.",
  scope_control: "Change scope settings: channel scale/offset/display/coupling/probe, timebase, trigger source & level, sweep, RUN/STOP, autoset.",
  workspace_list: "List a workspace-relative or absolute directory (read-only).",
  workspace_read: "Read paginated PDF/DOCX/XLSX/PPTX or workspace-relative or absolute text files (read-only; writes stay inside the workspace).",
  latex_report: "Compile a restricted LaTeX document and optional visualize figure into a versioned PDF.",
  workspace_write: "Write a file into the workspace (creates directories).",
  workspace_mkdir: "Create a directory in the workspace.",
  skill_list: "List installed skills (name + description).",
  skill_read: "Read the full SKILL.md of a skill.",
  skill_create: "Create a skill (a SKILL.md with frontmatter).",
  skill_update: "Overwrite a skill's SKILL.md.",
  skill_delete: "Delete a skill.",
  browser_open: "Open a page in the shared internal browser; the Browser page and Agent browser show the same page.",
  browser_navigate: "Navigate the shared internal browser to a URL while keeping the current login state.",
  browser_read: "Read the rendered DOM text of the shared browser's current page (omit url to use the current page).",
  browser_find: "Find a snippet in the current page text and return the surrounding context.",
  browser_click: "Click an element in the shared browser by CSS selector or visible text. This changes external page state and needs approval.",
  browser_fill: "Fill an input / textarea / contenteditable element and dispatch input/change events. This changes external page state and needs approval.",
  web_fetch: "GET a URL directly and return status, Content-Type and a bounded response body. Use browser_read for JS-rendered pages.",
  web_download: "Stream a URL into the workspace, enforce a size limit, compute SHA-256 and optionally verify an expected hash.",
  history_search: "Search this session's raw log by keyword (including parts already compacted away).",
  ui_show_text: "Show a block of text in the Text pane on the right.",
  ui_goto: "Switch the UI to a page (transfer/upgrade/flash/files/runtime/chart/flow/capture/scope).",
  runtime_graph_analyze: "Analyze a local ELF/PE/AXF/OUT/BIN firmware and cache its function/call graph for the Agent. BIN requires a load base and architecture; files are not uploaded.",
  runtime_graph_query: "Query the last analyzed runtime graph by function name or address. Returns calls, callers, call sites, block counts and interrupt metadata.",
  flow_run: "Run the flow (the current canvas when no graph is given).",
  flow_status: "Check flow progress / the tail of its log.",
  flow_stop: "Stop the running flow.",
  capture_save: "Grab a screenshot (saved into the workspace).",
  // 主连接（用户在传输页开的那条）—— 2026-10 补
  port_list: "List the serial ports on this PC (with friendly names / VID:PID). Use this instead of scanning with PowerShell.",
  port_state: "Read the state of the **user's main link** (the one opened on the transfer page): type / parameters / connected / bytes.",
  port_write: "Send data to the **main link** (text or HEX). What is sent shows up live on the user's transfer page (TX lines), so the user can watch it.",
  port_read: "Read the recent TX/RX of the **main link** (the very log the user sees): direction + ms timestamp + content per line.",
  port_open: "Open the **main link** (serial / TCP client / TCP server / UDP). The mode and parameters sync to the UI so the user sees them. Call port_close first if it is already open.",
  port_close: "Close the **main link**.",
  net_local_ips: "List this PC's IPv4 addresses — which local address to bind (TCP server / UDP) and which one to hand to the user (0.0.0.0 = all NICs).",
  // 逻辑分析仪
  la_state: "Read the logic analyzer state: source, sample rate, channels/points/duration, view window, cursors A/B and Δt, channel list (with current level), decoders, and the selected channel's measurements. Read-only.",
  la_read: "Read the decoded results (read-only): every item each decoder produced (protocol bytes/fields + start/end time + CRC/parity/ACK verdicts) plus per-channel frequency/duty/pulses in the current view window.",
  la_decoders: "List which protocols are supported, what parameters each takes (channel / baud / mode / bit order …) and their defaults, plus the built-in demo scenario ids. Call this before la_config so you do not guess parameter names. Read-only.",
  la_config: "Change the logic-analyzer **configuration** (never the captured samples): sample rate, replace the whole decoder list (19 protocols: uart/spi/i2c/can/1wire/ds18b20/dht/ps2/nec/i2s/jtag/swd/modbus/lin/dmx512/manchester/diff_manchester/miller/pwm — see la_decoders), channel visibility, selected channel, view window, cursors.",
  la_capture: "Start a capture. source=demo loads a built-in demo scenario (scenario: bus = UART/PWM/I2C/SPI/DS18B20/NEC, more = CAN/JTAG/I2S/PS2, enc = Manchester/DHT/LIN/Modbus/SWD/DMX); source=device captures from a real analyzer through sigrok-cli (fx2lafw / Saleae / DSLogic…) — optional device / rate / samples / channels.",
  la_save: "Save the current logic-analyzer data to a file (path required). format=csv (time + channels) or vcd (opens in PulseView / DSView / GTKWave); only the first 200k points are saved beyond that.",
  // 中控编排（画布读写）
  flow_get: "Read the flow currently on the canvas: nodes (with params and coordinates) + edges (from/port/to) + the available node kinds (and each kind's ports).",
  flow_add_node: "Add a node to the existing canvas (leaves everything else alone). type comes from flow_get kinds; x/y default to the right of the rightmost node; params are merged onto the node.",
  flow_connect: "Connect from.port → to on the existing canvas. Port names come from flow_get kinds[type].outs; self-loops, duplicates and unknown ports are rejected.",
  flow_delete: "Delete a node or an edge from the canvas (pass a node id or an edge key; the start node cannot be deleted).",
  flow_set: "Import a whole flow onto the canvas (**replaces what is there** and saves it; the user sees/edits/runs it right away). Format: {nodes:[{id,type,x,y,...}],edges:[{from,port,to}]}; unknown kinds and dangling edges are dropped and reported.",
  workspace_edit: "Structured file edit: replace old_text with new_text and return a unified diff. Supports an edits array for batch edits across positions/files; old_text must be unique (unless replace_all=true).",
  workspace_diff: "Review workspace changes: git status + unified diff inside a git repo (optional path to narrow it down); non-git folders return a clear error.",
  workspace_search: "Substring search in the workspace (skips .git/target/node_modules), returns path:line: text. Safer and faster than running grep through local_run.",
  workspace_run: "Run a local command inside the workspace under the session sandbox and return exit code/output. Workspace mode is file-isolated and network-denied by default. For multi-step probing, pass a PowerShell script in script=; cmd and script are exclusive. Needs approval.",
  workspace_test: "Run project tests: auto-detects Cargo.toml / package.json / pytest, or takes an explicit cmd; runs in the workspace and returns the exit code plus the tail of the output.",
  workspace_context: "One-shot context: directory listing + optional search hits + file contents. Use it to look around before editing instead of many workspace_list/search/read calls.",
  workspace_check: "One-shot verification: git status/diff + project tests (auto-detected or explicit cmd) returned as two sections. Prefer this after edits over separate diff + test calls.",
  plan_write: "Update the current session plan/todos. items is an array of {id?, title, status}; status is pending / in_progress / completed. List a plan first for multi-step work, then update it each step.",
  plan_read: "Read the current session plan/todos.",
  subagent_spawn: "Spawn a visible subsession to run an independent task in the background (inherits workspace, permissions and sandbox; returns the subsession id). Good for parallel investigations; file writes and commands are serialized across Agents.",
  subagent_wait: "Wait for a subsession to finish (up to timeout_ms) and return its status and last reply.",
  subagent_result: "Read a subsession's final reply and tool-call summary (does not wait).",
  parallel_read: "Run several read-only tools in parallel (workspace_read / workspace_list / workspace_search / output_read / port_list / port_state / port_read / net_local_ips / adb_devices / adb_mdns / screen_list / skill_list / history_search) and return all results at once. Cuts model round-trips when reading many files.",
  tool_search: "Search built-in and MCP tools, including tools not loaded in this session. refresh=true probes MCP again.",
  tool_load: "Load selected tools into the current session and advance the tool epoch; they become callable on the next model round.",
  tool_refresh: "Probe MCP again and rebuild the current session tool-schema epoch without starting a new session.",
  tool_batch: "Programmatically batch multiple read-only tool calls; write tools are rejected.",
  browser_snapshot: "Read a compact structured page state: URL, title, visible text, controls and forms.",
  browser_wait: "Wait for selector/text/URL conditions after asynchronous rendering or navigation.",
  browser_assert: "Assert page selectors, text, URL and input values to verify the actual UI state after an action.",
  browser_network: "Read bounded resource/fetch/XHR status entries and front-end errors without request bodies, cookies or Authorization.",
  desktop_windows: "List visible local Windows top-level windows with handles, process, class and bounds.",
  desktop_ui: "Read a Windows UI Automation control tree with a Win32 fallback for legacy/MFC windows.",
  desktop_action: "Invoke/focus/fill/click a local Windows control, send a menu command or keyboard chord. Requires approval.",
  adb_devices: "List Android devices (USB plus already-connected wireless debugging). Start here for anything Android.",
  adb_mdns: "List wireless-debugging advertisements (Android 11+ `adb mdns services`): see the device name and IP:port before pairing.",
  adb_connect: "Connect to a wireless-debugging device (`adb connect`). Requires Developer options → Wireless debugging to be on and the device to be paired already.",
  adb_pair: "Pair a new device (Android 11+ \"Pair device with pairing code\"): pass the IP:port and 6-digit code shown on the device. Afterwards use adb_connect with the port shown on the Wireless debugging screen.",
  adb_shell: "Run a shell command on the Android device (getprop / dumpsys / pm list packages / ls /sdcard / screencap …) and return exit code and output. Get the serial from adb_devices.",
  adb_screenshot: "Screenshot the Android device (adb exec-out screencap) and save it as a PNG, by default into this session's workspace.",
  adb_push: "Local file → Android device.",
  adb_pull: "Android device file → local machine (by default into this session's workspace).",
  adb_install: "Install an APK on the Android device (reinstall=true overwrites).",
  desktop_windows: "List visible local top-level windows with hwnd, title, process, class and bounds.",
  desktop_ui: "Read a window's control tree (UIA first, Win32 child controls as an MFC fallback) with names, AutomationId, class, bounds and supported patterns. Avoid ad-hoc PowerShell.",
  desktop_action: "Invoke/focus/click/set_value a control, send a deterministic WM_COMMAND menu id, or send a key chord such as alt+f3 / ctrl+s. Changes other apps and needs approval.",
  screen_open: "Open a remote screen session and get a session id. VNC supports pointer/keyboard; RTSP/RTMP/H.264 are view-only. Use desktop_* for the local desktop.",
  screen_list: "List live screen sessions (id / kind / label).",
  screen_shot: "Save the current frame of a screen session as PNG (into the workspace by default); the reply includes a coarse ASCII preview: @ = bright/white, space = dark/black. The preview only shows layout (where windows are, whether the picture changed) — it cannot read text; use screen_ocr or a vision model for that.",
  screen_ocr: "Run Windows built-in OCR on the current screen capture and return the recognized text (needs the system OCR language pack). Adds text reading on top of screen_shot's ASCII preview; it does not replace a vision model.",
  image_ocr: "Run Windows built-in OCR on an image in the workspace (PNG/JPG) and return the text. Put a screenshot/image in the workspace first.",
  screen_pointer: "Move the mouse on the remote screen to (x,y); click=true clicks the left button. Really operates the remote machine; only works on kind=vnc sessions.",
  screen_key: "Press one key: enter / tab / esc / backspace / delete / space / up / down / left / right / home / end / pgup / pgdn / insert / f1…",
  screen_type: "Type text into the remote screen character by character (VNC; case preserved, use screen_key enter for a newline). Really types on the remote machine.",
  screen_close: "Close a screen session (omit session to close all).",
  output_read: "Read the full text of a truncated tool output (large outputs are spilled to the tool-output folder and the result carries the path). offset/limit are in characters, default 0/1200; read the next slice if it does not fit instead of pasting everything back. Read only what you need (for logs, look at head/tail first) — this is what keeps cache hits high.",
  ssh_run: "Run one command on a remote machine over SSH and return the exit code and output. Password login goes through PuTTY plink (Windows' built-in ssh.exe only prompts in a console); without a password it uses ssh.exe with a key (pass key). The host fingerprint is remembered on first connect and mismatches are refused. Set background=true when starting a daemon/service (the tool detaches it and returns started); redirect logs to a file in cmd. Do not set background for ordinary commands.",
  // 环境配置（驱动 / 工具链）
  env_scan: "Scan this PC for drivers and toolchains (read-only): CH34x/CH340, FTDI FT2232/D2XX, Infineon TriBoard/DAS JDS, SEGGER J-Link/J-Link OB, CMSIS-DAP/DAPLink, GNU Arm toolchain, OpenOCD, logic analyzer (PulseView/sigrok), RT-Thread Env, ST-Link driver, Zadig. Reports installed/version/path per item and which **required** ones are missing. Same data the Environment setup page shows.",
  env_install: "Install / update one item (really downloads and installs, may raise one UAC prompt). id comes from env_scan. The UI switches to the Environment setup page so the user watches the progress.",
};

// ── 关于本软件：作者 / 仓库 / 版本 ────────────────────────────────
// 开源信息集中在「设置 → 通用（简短）」和「设置 → 关于与数据（完整）」两处；
// 版本管理的约定写在关于页（应用版本走 semver，固件包版本是另一套）。
const KDOCK_REPO = "https://github.com/Kyin-code/KDock";
const KDOCK_AUTHOR = "https://github.com/Kyin-code";
let appVersion = "0.1.0";
let agAboutData = null;
let appUpdateControllerPromise = null;

function openExternal(url) {
  invoke("browser_open_external", { path: url }).catch((e) => toast(String(e)));
}

async function appUpdateController() {
  if (!appUpdateControllerPromise) {
    appUpdateControllerPromise = Promise.all([
      import("./app-update-controller.js"),
      import("./app-update-ui.js"),
    ]).then(([{ createAppUpdateController }, { createAppUpdateUi }]) => {
      const updateUi = createAppUpdateUi({
        invoke,
        listen,
        toast,
        translate: en,
        syncNativeView: kbSyncSoon,
      });
      updateUi.bind();
      return createAppUpdateController({
        invoke,
        showUpdate: updateUi.showForCheck,
        showPrompt: updateUi.open,
        toast,
        translate: en,
      });
    });
  }
  return appUpdateControllerPromise;
}

async function checkAppUpdateOnStartup(manual = false) {
  try {
    return (await appUpdateController()).check(manual);
  } catch (error) {
    console.warn("[update] controller failed:", error);
    return false;
  }
}

function aboutRow(box, k, v, cls, title) {
  const r = document.createElement("div");
  r.className = "row";
  const a = document.createElement("span");
  a.className = "k"; a.textContent = k;
  const b = document.createElement("span");
  b.className = "v" + (cls ? " " + cls : "");
  b.textContent = v;
  if (title) b.title = title;
  r.append(a, b);
  box.appendChild(r);
}

function agRenderAbout() {
  const badge = document.getElementById("set-about-ver-badge");
  if (badge) badge.textContent = "v" + appVersion;
  const full = document.getElementById("set-about");
  if (full) {
    full.textContent = "";
    aboutRow(full, en("作者"), "Kyin (任开炎)", "", KDOCK_AUTHOR);
    aboutRow(full, en("仓库"), KDOCK_REPO, "mono", KDOCK_REPO);
    aboutRow(full, en("开源协议"), en("Apache-2.0（见仓库里的 LICENSE / NOTICE）"));
    aboutRow(full, en("构建"), en("Tauri 2 · Rust + 原生 JS"));
  }
  const ver = document.getElementById("set-versioning");
  if (ver) {
    ver.textContent = "";
    aboutRow(ver, en("当前版本"), "v" + appVersion, "ok mono");
    aboutRow(ver, en("固件包版本"), en("PD_HW.PD_SW.PD_FIX（.fw 独立版本）"));
  }
  const dd = document.getElementById("set-datadir");
  const openBtn = document.getElementById("set-datadir-open");
  if (openBtn) openBtn.hidden = !agAboutData?.dataDir;
  if (dd && agAboutData) {
    dd.textContent = "";
    const scheme = agAboutData.secretScheme === "dpapi"
      ? "Windows DPAPI" + en("（按当前用户加密）")
      : en("明文（非 Windows）");
    aboutRow(dd, en("路径"), agAboutData.dataDir || "—", "mono", agAboutData.dataDir || "");
    aboutRow(dd, en("密钥存储"), scheme);
    aboutRow(dd, en("已配置"), `${en("供应商")} ${agAboutData.providers} ${en("个 · 已存密钥")} ${agAboutData.secrets}`);
  }
}

async function agLoadVersion() {
  try { appVersion = await getVersion(); } catch (_) { /* 拿不到就用默认 */ }
  agRenderAbout();
}

/* ── 通用小表单弹窗（新增/编辑指令、组名等用） ─────────────────────────
 * 返回 { id: value } 或 null（取消）。样式复用 .kdmodal。 */
function kdForm({ title, fields, okText }) {
  return new Promise((resolve) => {
    closeTransientPopovers();
    const mask = document.createElement("div");
    mask.className = "kdmodal";
    const box = document.createElement("div");
    box.className = "kdbox";
    const head = document.createElement("div");
    head.className = "dlghead";
    const t = document.createElement("div");
    t.className = "kdttl"; t.textContent = title || "";
    const xbtn = document.createElement("button");
    xbtn.type = "button"; xbtn.className = "dlgclose"; xbtn.textContent = "×"; xbtn.title = en("关闭");
    head.append(t, xbtn);
    box.appendChild(head);
    const inputs = {};
    for (const f of fields) {
      const row = document.createElement("div");
      row.className = "kdfield";
      const lb = document.createElement("label");
      lb.textContent = f.label || f.id;
      const inp = document.createElement("input");
      if (f.type === "checkbox") {
        inp.type = "checkbox";
        inp.checked = !!f.value;
      } else {
        inp.value = f.value == null ? "" : String(f.value);
        if (f.ph) inp.placeholder = f.ph;
        if (f.mono) inp.classList.add("mono");
      }
      inputs[f.id] = inp;
      row.append(lb, inp);
      box.appendChild(row);
    }
    const acts = document.createElement("div");
    acts.className = "kdacts";
    const cancel = document.createElement("button");
    cancel.className = "btn small"; cancel.textContent = en("取消");
    const ok = document.createElement("button");
    ok.className = "btn small primary"; ok.textContent = okText || en("确定");
    acts.append(cancel, ok);
    box.appendChild(acts);
    mask.appendChild(box);
    document.body.appendChild(mask);
    const close = (val) => { mask.remove(); document.removeEventListener("keydown", onKey, true); resolve(val); };
    const collect = () => {
      const out = {};
      for (const [k, el] of Object.entries(inputs)) out[k] = el.type === "checkbox" ? el.checked : el.value;
      return out;
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); close(null); return; }
      if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter" && document.activeElement && document.activeElement.tagName === "INPUT" &&
          document.activeElement.type !== "checkbox") {
        e.preventDefault(); close(collect());
      }
    };
    document.addEventListener("keydown", onKey, true);
    cancel.onclick = () => close(null);
    xbtn.onclick = () => close(null);
    ok.onclick = () => close(collect());
    mask.onclick = (e) => { if (e.target === mask) close(null); };
    (Object.values(inputs)[0] || ok).focus();
  });
}

let localData;
async function showLocalData() {
  localData ??= import("./local-data.js").then(({createLocalData}) => createLocalData({invoke, en, toast, escapeHtml}));
  (await localData)();
}

/* ── 设备 IP / 端口 历史：下次输入时给提示 ─────────────────────────── */
const DEV_HIST_IDS = ["tcp-client-host", "tcp-client-port", "upg-host", "upg-port",
                      "fl-host", "fl-port", "sq-host", "sq-port", "sc-host",
                      // SSH / FTP / VNC / 流地址这几处也记一份（下次输入直接下拉）
                      "ssh-host", "ssh-user", "fl-net-host", "fl-net-user",
                      "cap-vnc-host", "cap-rtsp-url", "cap-rtmp-url", "cap-h264-url"];
let devHist = {};

function devHistLoad() {
  try { devHist = JSON.parse(localStorage.getItem("kdock_dev_hist") || "{}") || {}; } catch (_) { devHist = {}; }
}

function devHistRemember(id, val) {
  const v = String(val || "").trim();
  if (!v) return;
  const arr = (devHist[id] || []).filter((x) => x !== v);
  arr.unshift(v);
  devHist[id] = arr.slice(0, 12);
  localStorage.setItem("kdock_dev_hist", JSON.stringify(devHist));
}

function devHistRefresh(id) {
  const inp = document.getElementById(id);
  if (!inp) return;
  let dl = document.getElementById(id + "-hist");
  if (!dl) {
    dl = document.createElement("datalist");
    dl.id = id + "-hist";
    document.body.appendChild(dl);
    inp.setAttribute("list", id + "-hist");
  }
  dl.textContent = "";
  for (const v of devHist[id] || []) {
    const o = document.createElement("option");
    o.value = v;
    dl.appendChild(o);
  }
}

function bindDevHistory() {
  devHistLoad();
  // 除了写死的那批 id，还认 HTML 里的 data-hist="历史键"（新加的输入框用这个更清楚）
  const nodes = [
    ...DEV_HIST_IDS.map((id) => document.getElementById(id)),
    ...document.querySelectorAll("[data-hist]"),
  ].filter(Boolean);
  const seen = new Set();
  for (const inp of nodes) {
    const id = inp.dataset.hist || inp.id;
    if (!id || seen.has(inp)) continue;
    seen.add(inp);
    devHistRefresh(id);
    inp.addEventListener("focus", () => devHistRefresh(id));
    inp.addEventListener("change", () => { devHistRemember(id, inp.value); devHistRefresh(id); });
    inp.addEventListener("blur", () => { devHistRemember(id, inp.value); });
  }
}

async function agLoadTools() {
  agTools = await invoke("agent_tools").catch(() => []);
  const box = agEl("ag-tool-list");
  if (!box) return;
  box.innerHTML = "";
  for (const t of agTools) {
    const row = document.createElement("div");
    row.className = "row";
    const nm = document.createElement("span");
    nm.className = "nm"; nm.textContent = t.name;
    const tag = document.createElement("span");
    tag.className = "tag"; tag.textContent = en(t.host ? "界面" : "本机");
    row.title = (LANG === "en" && TOOL_DESC_EN[t.name]) || t.description;
    row.appendChild(nm); row.appendChild(tag);
    box.appendChild(row);
  }
}

// ---------- 右侧三页：浏览器 / 技能与 MCP / 文本 ----------
let agMcps = [];
let agBrPage = null;        // 浏览器当前页
let agBrSource = false;     // 是否显示源码

function agShowPane(name) {
  document.querySelectorAll(".agptab").forEach((b) => b.classList.toggle("active", b.dataset.agp === name));
  document.querySelectorAll(".agppane").forEach((p) => { p.hidden = p.dataset.agpane !== name; });
  if (LANG === "en") langWalk();
}

/** 只改下拉里每条文案（速度），不重建整个 select —— 免得把当前选中项弄丢 */
function agRefreshModelLabels() {
  const sel = agEl("ag-quick-model");
  if (!sel || !agCfg || !agCfg.providers) return;
  for (const o of Array.from(sel.options)) {
    const p = agCfg.providers.find((x) => x.id === o.value);
    if (p) o.textContent = agModelOptionText(p);
  }
}

function agRenderPage(page) {
  if (!page) return;
  agBrPage = page;
  if (agEl("ag-br-title")) agEl("ag-br-title").textContent = (page.title || "(无标题)") + "  ·  " + page.url;
  if (agEl("ag-br-body")) {
    agEl("ag-br-body").textContent = agBrSource ? (page.html || "") : (page.text || "(正文是空的)");
    agEl("ag-br-body").scrollTop = 0;
  }
  if (agEl("ag-br-state")) agEl("ag-br-state").textContent = `${(page.text || "").length} 字 · ${(page.links || []).length} 链接`;
  agBrowserSetAddress(page.url || "");
}

function agBrowserSetAddress(url) {
  const value = String(url || "").trim();
  if (agEl("ag-br-url")) agEl("ag-br-url").value = value;
  const text = agEl("ag-br-location-text");
  if (text) text.textContent = kbAddressLabel(value) || en("由 Agent 打开页面");
  const location = agEl("ag-br-location");
  if (location) location.title = value || en("点击编辑网址");
  kbPaintIcon(agEl("ag-br-location-icon"), kbPageOf().icon);
}

function agBrowserShowEditor(show) {
  const editor = agEl("ag-br-editor");
  const chrome = document.querySelector(".agbrchrome");
  const input = agEl("ag-br-url");
  if (!editor || !chrome || !input) return;
  editor.hidden = !show;
  chrome.hidden = show;
  if (show) {
    input.value = kbUrl || (agBrPage && agBrPage.url) || "";
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }
}

function kbRenderAgentBrowser(page, loading) {
  if (!page) return;
  agBrPage = page;
  if (page.icon) kbSetPageIcon(kbActivePage, page.icon);
  agBrowserSetAddress(page.url || "");
  if (agEl("ag-br-title")) agEl("ag-br-title").textContent = page.title || page.url || "";
  if (agEl("ag-br-state")) {
    agEl("ag-br-state").textContent = loading
      ? en("页面载入中…")
      : (page.text ? `${page.text.length} 字 · ${(page.links || []).length} 链接` : en("共享页面已同步"));
  }
  if (agEl("ag-br-body") && page.text) {
    agEl("ag-br-body").textContent = agBrSource ? (page.html || page.text) : page.text;
  }
}

/** 页面事件来自后端的顶层 WebView2；Started/Finished 与标题查询可能分两次到。 */
function kbApplyPageEvent(raw) {
  if (!raw || typeof raw !== "object" || !raw.url) return;
  const url = String(raw.url);
  if (url === "about:blank") {
    kbSetLoading(false);
    return;
  }
  const loading = !!raw.loading;
  const pageId = String(raw.page || kbActivePage);
  const isNewPage = !kbPages.has(pageId);
  const tab = kbPageOf(pageId);
  const changed = loading || !agBrPage || agBrPage.url !== url;
  const page = {
    url,
    title: String(raw.title || tab.title || (changed ? url : agBrPage?.title || url)),
    text: pageId === kbActivePage && !changed ? (agBrPage?.text || "") : "",
    html: pageId === kbActivePage && !changed ? (agBrPage?.html || "") : "",
    links: pageId === kbActivePage && !changed ? (agBrPage?.links || []) : [],
  };
  tab.url = url;
  tab.title = page.title;
  tab.loading = loading;
  tab.created = true;
  if (isNewPage) {
    const blank = kbPages.get(KBB_KIND);
    if (blank && !blank.created && !blank.url) kbPages.delete(KBB_KIND);
    kbActivePage = pageId;
    kbLastPlace = "";
  }
  kbRenderTabs();
  if (pageId !== kbActivePage) return;
  kbUrl = url;
  kbWasCreated = true;
  kbSetAddress(url, false);
  kbSetLoading(loading);
  kbStateText("");
  kbRenderAgentBrowser(page, loading);
  if (changed && agEl("ag-br-body")) agEl("ag-br-body").textContent = "";
  kbEmptyText();
  if (isNewPage) kbSyncSoon();
}

async function agBrowserOpen(url) {
  const u = (url || (agEl("ag-br-url") ? agEl("ag-br-url").value : "")).trim();
  if (!u) return toast(en("先填个网址"));
  const bad = kbWebUrlError(u);
  if (bad) return toast(bad);
  const st = agEl("ag-br-state");
  if (st) st.textContent = en("打开中…");
  const normalized = kbNorm(u);
  const previous = kbUrl;
  kbSetAddress(normalized, true);
  kbAddressDirty = false;
  try {
    // 实际视图留在浏览器页；Agent 右栏只同步 URL/标题，不再渲染第二份网页。
    await kbOpenUrl(normalized);
    agBrowserShowEditor(false);
    if (!agBrPage || agBrPage.url !== normalized) {
      agBrPage = { url: normalized, title: normalized, text: "", html: "", links: [] };
      kbRenderAgentBrowser(agBrPage, true);
    }
  } catch (e) {
    kbSetAddress(previous, true);
    if (st) st.textContent = "";
    toast(String(e));
  }
}

async function agLoadMcps() {
  try {
    const rows = await invoke("mcp_list");
    agMcps = Array.isArray(rows) ? rows : [];
    agMcpsErr = "";
  } catch (e) {
    agMcps = [];
    agMcpsErr = String(e && e.message ? e.message : e);
  }
  agRenderMcpTable();    // Agent 信息页：只展示 + 开关
  renderMcpPage();       // 设置 → MCP：全部管理
}

function bindAgentPanes() {
  document.querySelectorAll(".agptab").forEach((b) => { b.onclick = () => agShowPane(b.dataset.agp); });
  if (agEl("ag-br-go")) agEl("ag-br-go").onclick = () => agBrowserOpen();
  if (agEl("ag-br-location")) agEl("ag-br-location").onclick = () => agBrowserShowEditor(true);
  if (agEl("ag-br-edit")) agEl("ag-br-edit").onclick = () => agBrowserShowEditor(true);
  if (agEl("ag-br-url")) {
    agEl("ag-br-url").addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") { e.preventDefault(); agBrowserOpen(); }
      if (e.key === "Escape") agBrowserShowEditor(false);
    });
  }
  if (agEl("ag-br-back")) {
    agEl("ag-br-back").onclick = async () => {
      try {
        await invoke("kb_back", { kind: kbActivePage });
        const url = await invoke("kb_current_url", { kind: kbActivePage }).catch(() => "");
        if (url) kbRenderAgentBrowser({ url, title: agBrPage?.title || "", text: "", html: "", links: [] });
      } catch (e) { toast(String(e)); }
    };
  }
  if (agEl("ag-br-show")) {
    agEl("ag-br-show").onclick = () => {
      showPane("kb");
      kbSetAddress(kbUrl || agBrPage?.url || "");
    };
  }
  if (agEl("ag-br-ext")) {
    agEl("ag-br-ext").onclick = async () => {
      const live = await invoke("kb_current_url", { kind: kbActivePage }).catch(() => "");
      const url = live || (agBrPage ? agBrPage.url : (agEl("ag-br-url") ? agEl("ag-br-url").value.trim() : ""));
      if (!url) return toast(en("没有网址"));
      await invoke("browser_open_external", { path: url }).catch((e) => toast(String(e)));
    };
  }
  if (agEl("ag-br-src")) {
    agEl("ag-br-src").onclick = async () => {
      if (!agBrPage) return;
      agBrSource = !agBrSource;
      agEl("ag-br-src").classList.toggle("primary", agBrSource);
      try {
        // 关掉“源码”时立刻回到正文，不能把上一次的源码继续留在框里。
        await invoke(agBrSource ? "kb_source" : "kb_read_dom", { kind: kbActivePage });
      } catch (e) { toast(String(e)); }
    };
  }
  if (agEl("ag-br-body")) {
    agEl("ag-br-body").addEventListener("click", async () => {
      try { await invoke("kb_read_dom", { kind: kbActivePage }); }
      catch (e) { toast(String(e)); }
    });
  }
  if (agEl("ag-tx-open")) {
    agEl("ag-tx-open").onclick = async () => {
      const p = await dlgOpen({ title: "打开文本文件", multiple: false, directory: false });
      const path0 = typeof p === "string" ? p : (p && p.path);
      if (!path0) return;
      try {
        const buf = await readFile(path0);
        agEl("ag-tx-body").value = new TextDecoder().decode(buf);
        agEl("ag-tx-name").value = path0.replace(/.*[\\/]/, "");
        agEl("ag-tx-hint").textContent = "已打开：" + path0;
      } catch (e) { toast(String(e)); }
    };
  }
  if (agEl("ag-tx-save")) {
    agEl("ag-tx-save").onclick = async () => {
      const p = await dlgSave({ title: "另存为", defaultPath: agEl("ag-tx-name").value || "note.txt" });
      if (!p) return;
      try {
        await writeTextFile(p, agEl("ag-tx-body").value);
        toast("已保存到 " + p);
      } catch (e) { toast(String(e)); }
    };
  }
  if (agEl("ag-tx-ws")) {
    agEl("ag-tx-ws").onclick = async () => {
      if (!agMeta) return toast("先建一个会话");
      const name = (agEl("ag-tx-name").value || "note.txt").replace(/[\\/]/g, "_");
      try {
        const r = await agWriteWorkspace(name, agEl("ag-tx-body").value);
        toast(r);
      } catch (e) { toast(String(e)); }
    };
  }
  if (agEl("ag-tx-clear")) {
    agEl("ag-tx-clear").onclick = () => {
      agEl("ag-tx-body").value = "";
      agEl("ag-tx-name").value = "";
      agEl("ag-tx-hint").textContent = "「存到工作区」会写进当前会话的工作区。";
    };
  }
}

/** 把文本推到"文本"页（agent 的 ui_show_text 和本地按钮都用它） */
function agShowText(title, text) {
  if (agEl("ag-tx-name")) agEl("ag-tx-name").value = title || "";
  if (agEl("ag-tx-body")) agEl("ag-tx-body").value = text || "";
  if (agEl("ag-tx-hint")) agEl("ag-tx-hint").textContent = title ? ("来自 agent：" + title) : "";
  if (document.documentElement.classList.contains("noparam")) {
    setNoParam(false, false);
    if (document.documentElement.dataset.tab === "agent") {
      agParamsManualOpen = true;
      agAutoParamsCollapsed = false;
    }
  }
  agShowPane("text");
}

/** 把"文本"页的内容写进当前会话的工作区 */
const agWriteWorkspace = (path0, text) =>
  invoke("agent_workspace_write", { sessionId: agMeta ? agMeta.id : "", path: path0, content: text })
    .then((p) => "已存到工作区：" + p);

/** 切到 agent 页时把该刷的刷一遍 */
/** 后端才是"在不在跑"的唯一事实来源：切页/重连后同步一次 */
async function agSyncRunning() {
  const seq = ++agSyncRunningSeq;
  try {
    const c = await invoke("agent_running", { session: agMeta ? agMeta.id : null });
    if (seq !== agSyncRunningSeq) return;
    agRunSessions.clear();
    for (const sid of c.sessions || []) agRunSessions.add(sid);
    agRunning = !!(agMeta && agRunSessions.has(agMeta.id));
    agClearIdleStopping();
    agPaintRunUi();
    agUpdateHeader();
    agSyncReasoningControl();
  } catch (_) {}
}

function agOnShow() {
  agSyncRunning();
  agLoadConfig();
  agLoadTree();
  agLoadSkills();
  agLoadMcps();
  agLoadTools();
  agRenderInfo();
  agRefreshGit();
  agRefreshBreakdown();
  agRefreshBalance();
  invoke("kb_current_url", { kind: kbActivePage }).then((url) => {
    if (!url) return;
    const changed = !agBrPage || agBrPage.url !== url;
    const title = changed ? url : (agBrPage?.title || url);
    kbRenderAgentBrowser({
      ...(agBrPage || { text: "", html: "", links: [] }),
      url,
      title,
      text: changed ? "" : (agBrPage?.text || ""),
      html: changed ? "" : (agBrPage?.html || ""),
      links: changed ? [] : (agBrPage?.links || []),
    }, false);
  }).catch(() => {});
}

/** 左栏点了「会话 / 新建会话」时先把中间切到 Agent 页。
 *  页已经在了就不动（免得白白重跑一遍 agOnShow 里的那堆拉取）。 */
function agFocus() {
  const pane = document.querySelector('[data-work="agent"]');
  if (pane && pane.hidden) showPane("agent");
}

// ---------- host 工具（后端让前端干活） ----------
/** 把节点类型注册表整理成"给 agent 看的格式说明"：每种类型有哪些输入/输出端口。 */
function agFlowKindsBrief() {
  const out = {};
  for (const [k, v] of Object.entries(SQ_KINDS || {})) {
    if (!v) continue;
    // step 的 timeout 口只有勾了“发送后等待”才存在，所以这里给全量端口，
    // 让模型能一次看清所有可连的输出。
    const sample = { type: k, wait: true };
    out[k] = {
      label: v.label || v.name || k,
      ins: v.ins ? ["in"] : [],
      outs: sqOuts(sample).map((x) => x[0]),
    };
  }
  return out;
}

const AG_HOST = {
  latex_report: async (args,ctx) => (await import("./agent-artifacts.js")).report(args,ctx),
  document_read: async (args,ctx) => (await import("./agent-documents.js")).documentRead(args,ctx),
  // 逻辑分析仪：读结果（只读）+ 改配置（不动数据）+ 采集 + 存盘
  async la_state() { const m = await loadLogicPage(); m.initLogic(); return m.laAgentState(); },
  async la_read(a) { const m = await loadLogicPage(); m.initLogic(); return m.laAgentRead(a || {}); },
  async la_decoders() { const m = await loadLogicPage(); return m.laAgentDecoders(); },
  async la_config(a) { const m = await loadLogicPage(); m.initLogic(); return m.laAgentConfig(a || {}); },
  async la_capture(a) { const m = await loadLogicPage(); m.initLogic(); return m.laAgentCapture(a || {}); },
  async la_save(a, ctx) {
    const m = await loadLogicPage();
    m.initLogic();
    return m.laAgentSave(a || {}, (ctx && ctx.session) || (agMeta && agMeta.id) || "");
  },
  // 环境配置：扫本机（只读）+ 装 / 更新（要审批；装的时候切到环境页让用户看着）
  async env_scan(a) {
    const d = await invoke("env_scan", { force: !!(a && a.force), dir: envDirPref() || null });
    envData = d;
    envRenderGrid();
    envRenderFirst();
    const items = d.items || [];
    const line = (x) => {
      const st = x.installed
        ? (x.outdated ? `可更新（当前 ${x.version || "?"} → 至少 ${x.minVersion || "?"}）` : `已装${x.version ? " " + x.version : ""}`)
        : "未安装";
      return `- ${x.id}  ${x.name} [${x.kind}]：${st}` + (x.path ? `\n    ${x.path}` : (x.detail ? `\n    ${x.detail}` : ""));
    };
    return `已装 ${items.filter((x) => x.installed).length}/${items.length}；必需项缺失：${(d.missingRequired || []).length ? (d.missingRequired || []).join(", ") : "无"}\n` +
      items.map(line).join("\n");
  },
  async env_install(a) {
    showPane("env");                       // 用户得看得见进度和日志
    if (!envData) await envRefresh(true);
    return (await envInstall(a.id, { throw: true, dir: (a && a.dir) || null })) || "（没有返回）";
  },
  async ui_goto(a) {
    const map = { transfer: "link", link: "link", firmware: "upgrade", upgrade: "upgrade",
                  flow: "seq", seq: "seq", files: "files", flash: "flash",
                  runtime: "runtime", chart: "chart", capture: "capture", scope: "scope",
                  logic: "logic", commands: "cmds", cmds: "cmds",
                  usb: "usb", monitor: "usb", adb: "adb", android: "adb",
                  batch: "batch", calculator: "calc", calc: "calc", datacalc: "datacalc",
                  env: "env", kb: "kb", knowledge: "kb", browser: "kb", agent: "agent", debug: "debug" };
    const raw = String((a && a.page) || "").trim().toLowerCase();
    const tab = map[raw] || raw;
    // 左导航里没有的（比如调试页被藏起来）就别切了，省得切到一片空白
    const btn = [...document.querySelectorAll(".navitem")].find((el) => el.dataset.tab === tab);
    if (!btn || btn.hidden) {
      return `没有「${a && a.page}」这个页面（可用：transfer/usb/commands/upgrade/flash/files/runtime/agent/adb/chart/flow/scope/capture/logic/batch/calculator/datacalc/env/browser）`;
    }
    showPane(tab);
    return "已切到「" + tab + "」页";
  },
  async flow_get() {
    return JSON.stringify({
      graph: sqGraph,
      mainSlots: xferTabs ? xferTabs.listWorkflowSlots() : [],
      kinds: agFlowKindsBrief(),
      note: "edges 是 {from:'节点id',port:'输出端口名',to:'节点id'}；step.conn 请使用 mainSlots 里的 'main#1'/'main#2'，如需显式广播给所有已连接传输页可用 'main:all'（不要使用无标号的 'main'）。",
    });
  },
  async flow_set(a) {
    const g = a && a.graph;
    if (!g || !Array.isArray(g.nodes)) return "graph.nodes 必须是数组";
    const before = sqGraph;
    sqGraph = { nodes: g.nodes, edges: Array.isArray(g.edges) ? g.edges : [] };
    sqSanitize();                                  // 已有体检：丢掉不认识的类型、重复 id、悬空连线
    if (!sqGraph.nodes.length) { sqGraph = before; return "导入失败：没有一个节点是认识的类型（可以先 flow_get 看 kinds）"; }
    const mig = sqMigrateLegacyConns();
    sqSyncSeq();
    showPane("seq");
    sqSave(); sqRender(); sqFit();
    return `已导入画布：${sqGraph.nodes.length} 个节点 / ${sqGraph.edges.length} 条连线`
      + (mig.needsAttention > 0 ? `（注意：${mig.needsAttention} 个步骤使用旧版无标号 'main'，多开时会被拦截，请改为 main#1 / main#2 或 main:all）` : "")
      + "，已经切到「中控编排」页，用户可以直接改或跑。";
  },
  async flow_add_node(a) {
    let type = String((a && a.type) || "").trim();
    if (type === "cond") type = "branch";
    if (!type) return "缺少 type（先 flow_get 看 kinds 里有哪些类型）";
    if (!(SQ_KINDS || {})[type]) return `不认识的节点类型：${type}（可用：${Object.keys(SQ_KINDS || {}).join(", ")}）`;
    sqSyncSeq();
    const n = sqNewNode(type);
    const xs = sqGraph.nodes.map((x) => Number(x.x) || 0);
    n.x = Math.round(a && a.x != null ? Number(a.x) : (xs.length ? Math.max(...xs) + 260 : 40));
    n.y = Math.round(a && a.y != null ? Number(a.y) : 60);
    if (a && a.params && typeof a.params === "object") {
      for (const [k, v] of Object.entries(a.params)) {
        if (k === "id" || k === "type" || k === "__proto__" || k === "constructor" || k === "prototype") continue;
        n[k] = v;
      }
    }
    if (type === "step" && (!n.conn || n.conn === "main")) {
      const slots = xferTabs ? xferTabs.listWorkflowSlots() : [];
      if (slots.length === 1) n.conn = `main#${slots[0].id}`;
      else if (slots.length > 1) return `当前已多开 ${slots.length} 个传输页，禁止使用无标号 conn='main'；请明确指定 mainSlots 中的 'main#1'/'main#2' 或显式广播 'main:all'`;
    }
    sqGraph.nodes.push(n);
    sqSel = { kind: "node", id: n.id };
    showPane("seq");
    sqSave(); sqRender();
    return `已新增节点 ${n.id}（type=${type}）坐标 ${n.x},${n.y}；连它用 flow_connect(from/port/to)`;
  },
  async flow_connect(a) {
    const from = String((a && a.from) || "").trim();
    const to = String((a && a.to) || "").trim();
    const port = String((a && a.port) || "").trim();
    if (!from || !to || !port) return "需要 from / port / to（端口名见 flow_get 的 kinds[type].outs）";
    if (from === to) return "不能把节点连到自己（不允许自环）";
    const fn = sqNode(from);
    if (!fn) return `没有这个节点：${from}`;
    if (!sqNode(to)) return `没有这个节点：${to}`;
    const outs = sqOuts(fn).map((o) => o[0]);
    if (!outs.includes(port)) return `节点 ${from} 没有输出端口「${port}」（它有：${outs.join(" / ") || "无"}）`;
    if (sqGraph.edges.some((e) => e.from === from && e.port === port && e.to === to)) return "这条线已经存在（没重复加）";
    const edge = { from, port, to };
    sqGraph.edges.push(edge);
    sqSel = { kind: "edge", id: sqKey(edge) };
    showPane("seq");
    sqSanitize(); sqSave(); sqRender();
    return `已连上：${from}.${port} → ${to}`;
  },
  async flow_delete(a) {
    const id = String((a && a.id) || "").trim();
    if (!id) return "需要 id（节点 id 或连线 key）";
    const n = sqNode(id);
    if (n) {
      if (n.type === "start") return "开始节点不能删";
      sqDeleteNode(id);
      return `已删掉节点 ${id}`;
    }
    const e = sqGraph.edges.find((x) => sqKey(x) === id);
    if (e) { sqDeleteEdge(id); return `已删掉连线 ${id}`; }
    return `没找到 ${id}（节点 id 或连线 key 都可以；可以 flow_get 看现有的）`;
  },
  async flow_run(a) {
    if (sqRunning) return "编排已经在运行中；如需中止请先调用 flow_stop";
    const wait = !(a && a.wait === false);
    const runTask = async () => {
      if (a && a.graph) {
        const backup = JSON.stringify(sqGraph);
        try {
          sqGraph = a.graph;
          sqSanitize();
          sqSyncSeq();
          sqRender();
          await sqRunGraph();
        } finally {
          sqGraph = JSON.parse(backup);
          sqSanitize();
          sqSyncSeq();
          sqRender();
        }
      } else {
        await sqRunGraph();
      }
    };
    if (!wait) {
      void runTask();
      return "已启动后台编排（可用 flow_status 查看进度，或 flow_stop 停止）";
    }
    await runTask();
    const log = document.getElementById("sq-log");
    const lines = (log ? log.textContent : "").split("\n").filter((l) => l.trim()).slice(-14).join("\n");
    return `编排跑完（结果 ${sqLastRunResult}）\n--- 日志尾巴 ---\n${lines}`;
  },
  async flow_status() {
    const log = document.getElementById("sq-log");
    const lines = (log ? log.textContent : "").split("\n").filter((l) => l.trim()).slice(-14).join("\n");
    const st = sqRunning ? "运行中" : sqLastRunResult;
    return "状态：" + st + "\n" + lines;
  },
  async ui_show_text(a) {
    agShowText(a.title || "（agent 推来的文本）", a.text || "");
    return "已显示到右侧「文本」页";
  },
  async flow_stop() {
    sqRequestStop();
    return "已发停止";
  },
  async capture_save(a, ctx) {
    const monitor = Number(a && a.monitor) || 0;
    const rel = String((a && a.save_as) || "shot.png").replace(/[\\/]+/g, "/").replace(/^\/+/, "");
    const sid = (ctx && ctx.session) || (agMeta && agMeta.id) || "";
    if (!sid) return "没有可用的会话工作区";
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
  },
};

// 便于自测 / 排障：直接调某个 host 工具（跟 agent://host_call 走的是同一张表）
window.__agHost = AG_HOST;

async function agHostCall(p) {
  const fn = AG_HOST[p.tool];
  if (!fn) {
    await invoke("agent_host_result", { id: p.id, ok: false, result: `前端没有实现工具 ${p.tool}` }).catch(() => {});
    return;
  }
  try {
    // host 工具是 AG_HOST 上的方法；先取出来再 fn(...) 会丢失 this，
    // 同时把 session 透传给需要写工作区的工具（la_save / capture_save）。
    const r = await fn.call(AG_HOST, p.args || {}, { session: p.session || "" });
    await invoke("agent_host_result", { id: p.id, ok: true, result: String(r == null ? "ok" : r) });
  } catch (e) {
    await invoke("agent_host_result", { id: p.id, ok: false, result: String(e) }).catch(() => {});
  }
}

// ---------- 后端事件 ----------
/** 事件处理出错不要静默吞掉：既不显示也不报错，最难查 */
function agOn(name, fn) {
  return listen(name, async (ev) => {
    window.__agEv = window.__agEv || {};
    window.__agEv[name] = (window.__agEv[name] || 0) + 1;
    try {
      await fn(ev);
    } catch (e) {
      window.__agErr = (window.__agErr || []).concat([name + ": " + (e && e.message ? e.message : String(e))]);
      void notify({ level: "error", title: "Agent", message: `${name}: ${e}`, dedupeKey: `ag-ev-${name}` });
    }
  });
}

async function bindAgentEvents() {
  if (!agEl("ag-chat")) return;
  // 优先挂 host_call 与 host_cancel，避免启动瞬间定时任务触发的 host 工具丢失事件
  await agOn("agent://host_call", (ev) => { agHostCall(ev.payload || {}); });
  await agOn("agent://host_cancel", () => {
    if (sqRunning) sqRequestStop();
  });
  await agOn("agent://state", (ev) => {
    const p = ev.payload || {};
    if (p.session) {
      if (p.running) agRunSessions.add(p.session);
      else agRunSessions.delete(p.session);
    }
    const mine = !!(agMeta && p.session === agMeta.id);
    if (!mine) return;
    agRunning = !!p.running;
    if (agRunning) {
      agPaintRunUi();
      agThinkEnsure();          // 先摆一个"思考中…"；模型真吐思考就往上长
    } else {
      agStoppingSessions.delete(p.session);
      agPaintRunUi();
      agFlushStream();
      agStreamNode = null;
      agThinkSettle();
    }
  });
  // 思考过程（推理模型会发）：往那个"思考块"里长，正文一开始它就收起来
  await agOn("agent://reason", (ev) => {
    const p = ev.payload || {};
    if (!agMeta || p.session !== agMeta.id) return;
    agThinkEnsure();
    agReasonText += p.text || "";
    agScheduleReasonPaint();
  });
  await agOn("agent://delta", (ev) => {
    const p = ev.payload || {};
    if (!agMeta || p.session !== agMeta.id) return;
    if (agThinkNode) agThinkSettle();      // 正文开始了：把思考块收起来
    agStreamText += p.text || "";
    agEnsureStreamNode();
    agScheduleStreamPaint();
  });
  await agOn("agent://round", (ev) => {
    const p = ev.payload || {};
    if (!agMeta || p.session !== agMeta.id) return;
    if (agRunning && !agStoppingSessions.has(p.session)) {
      agState(`思考中…（第 ${p.round} 轮）`, "ok");
    }
  });
  await agOn("agent://tool_call", (ev) => {
    const p = ev.payload || {};
    if (!agMeta || p.session !== agMeta.id) return;
    if (agRunning && !agStoppingSessions.has(p.session)) {
      agState(`正在跑工具：${p.name}`, "ok");
    }
    agThinkSettle();                          // 这一段结束了：思考块收起来
    agFlushStream();
    // 有工具调用说明这一轮的正文结束了
    if (agStreamNode) { agStreamNode.classList.remove("streaming"); agStreamNode = null; }
    // 这只是本轮里一段中间正文，后面还有工具调用；模型名/时间属于整轮
    // 的完成信息，不能在这一轮仍在运行时提前显示。
    if (agStreamText.trim()) {
      agEvents.push({ type: "assistant", text: agStreamText, ts: Date.now() });
    }
    agStreamText = "";
    agEvents.push({ type: "tool_call", id: p.id, name: p.name, args: p.args, ts: Date.now() });
    agRender();
  });
  await agOn("agent://tool_result", (ev) => {
    const p = ev.payload || {};
    if (!agMeta || p.session !== agMeta.id) return;
    agEvents.push({
      type: "tool_result", id: p.id, name: p.name, ok: p.ok, text: p.text, ts: Date.now(),
    });
    agRender();
  });
  await agOn("agent://note", (ev) => {
    const p = ev.payload || {};
    if (!agMeta || p.session !== agMeta.id) return;
    const item = { type: "note", text: p.text, ts: Date.now() };
    agEvents.push(item);
    agAppendEvent(item);
  });
  await agOn("agent://error", (ev) => {
    const p = ev.payload || {};
    if (!agMeta || p.session !== agMeta.id) return;
    const item = { type: "err", text: p.text, ts: Date.now() };
    agEvents.push(item);
    agAppendEvent(item);
    if (!agStoppingSessions.has(p.session)) agState("出错", "err");
    if (!agWatching()) agUnreadBump();
  });
  await agOn("agent://usage", (ev) => {
    const p = ev.payload || {};
    if (!agMeta || p.session !== agMeta.id) return;
    if (Number(p.prompt) > 0) agMeta.last_tokens = Number(p.prompt);
    const el = agEl("ag-usage");
    const cache = p.cacheHit || p.cacheMiss ? ` · ${en("缓存命中")} ${agK(p.cacheHit || 0)}` : "";
    if (el) el.textContent =
      `${en("输入")} ${agK(p.prompt || 0)} · ${en("输出")} ${agK(p.completion || 0)} tokens${cache}`;
    agRefreshPricing();
    agRenderInfo();
  });
  // 出字速度（后端算好推过来）：信息页那一行 + 模型下拉里的 "xxx tok/s"
  await agOn("agent://speed", (ev) => {
    const p = ev.payload || {};
    if (p.all && typeof p.all === "object") agSpeed = p.all;
    if (p.id && p.stat) agSpeed[p.id] = p.stat;
    agRenderInfo();
    agRefreshModelLabels();
  });
  // 边跑边补充：排队的消息（后端会在这一轮的下一个边界并入）
  await agOn("agent://queued", (ev) => {
    const p = ev.payload || {};
    agPendingEnsure(p.session, p.text);
    if (agMeta && p.session === agMeta.id) agRenderPending();
  });
  // 排队的那条真的并进对话了：把"排队中"的临时气泡换掉
  await agOn("agent://user", (ev) => {
    const p = ev.payload || {};
    agPendingTake(p.session, p.text);
    if (!agMeta || p.session !== agMeta.id) return;
    agRenderPending();
    agEvents.push({ type: "user", text: p.text, ts: Date.now(), queued: !!p.queued });
    agRender();
  });
  await agOn("agent://session", async (ev) => {
    const incoming = ev.payload || {};
    const current = agMeta;
    const sameSession = !!current && incoming.id === current.id;
    const next = sameSession ? mergeSessionMeta(current, incoming) : current;
    const displayChanged = sameSession && sessionMetaDisplayChanged(current, next);
    if (sameSession) agSetMeta(next, "session-event");
    await agLoadTree();
    // 标题和角色名都在 DOM 创建时读取 meta，不能只刷新左侧树；
    // 当前会话必须重画消息，否则要切走再切回才会看到新称呼。
    if (displayChanged && agMeta && agMeta.id === incoming.id) agRender();
  });
  await agOn("agent://toast", (ev) => {
    const t = (ev.payload && ev.payload.text) || "";
    if (t) toast(t);
  });
  await agOn("agent://log", (ev) => {
    const t = (ev.payload && ev.payload.text) || "";
    if (t) toast(t.replace(/\n$/, ""), false);
  });
  await agOn("agent://approval", (ev) => {
    const p = ev.payload || {};
    const sid = p.session || (agMeta && agMeta.id) || "";
    const item = { id: p.id, session: sid, tool: p.tool || "", args: p.args || {}, resolved: false, busy: false, statusText: "" };
    if (sid) {
      const list = agApprovals.get(sid) || [];
      if (!list.some((x) => x.id === item.id)) list.push(item);
      agApprovals.set(sid, list);
      agRenderTree();
    }
    const mine = !!(agMeta && sid === agMeta.id);
    if (mine) {
      const box = agEl("ag-chat");
      if (box) {
        box.appendChild(agBuildApprovalCard(item));
        agScrollTail(true);
      }
      if (!agStoppingSessions.has(sid)) agState("等你批准…", "wait");
    }
    if (!agWatching() || !mine) agUnreadBump();
  });
  await agOn("kb://active", async (ev) => {
    const page = String((ev.payload || {}).page || "");
    if (!page) return;
    kbPageOf(page);
    await kbSelectPage(page);
  });
  await agOn("kb://favicon", (ev) => {
    const p = ev.payload || {};
    if (!p.page || !p.icon) return;
    kbSetPageIcon(String(p.page), String(p.icon));
  });
  await agOn("kb://page", async (ev) => {
    kbApplyPageEvent(ev.payload);
  });
  await agOn("kb://source", (ev) => {
    // A slow source callback may arrive after the user already switched back to
    // rendered text; it must not replace the fresh DOM snapshot.
    if (!agEl("ag-br-body") || !agBrSource) return;
    agEl("ag-br-body").textContent = String(ev.payload || "");
  });
  await agOn("kb://dom", (ev) => {
    try {
      const raw = ev.payload;
      let text = raw;
      if (typeof text === "string") {
        try { text = JSON.parse(text); } catch (_) {}
        if (typeof text === "string") text = JSON.parse(text);
      }
      const page = text;
      if (page && page.url) agRenderPage(page);
    } catch (_) {}
  });
  await agOn("agent://done", async (ev) => {
    const sid = ev.payload && ev.payload.session;
    const wasStopped = !!(sid && agStoppingSessions.has(sid));
    const mine = !!(agMeta && sid === agMeta.id);
    if (sid) {
      agResolveDone(sid);
      agRunSessions.delete(sid);
      agStoppingSessions.delete(sid);
      agClearSessionApprovals(sid, wasStopped ? en("已停止") : en("已结束"));
      // 主动停止时若还有排队未发的补充内容（且不是「全部立即发送」触发的中断），放回输入框避免丢失
      const queuedRows = agPending.get(sid);
      agPending.delete(sid);
      if (wasStopped && mine && queuedRows && queuedRows.length && !agPendingSending.has(sid)) {
        const inp = agEl("ag-input");
        if (inp) {
          const restored = pendingBatchText(queuedRows);
          inp.value = inp.value.trim() ? `${inp.value.trimEnd()}\n\n${restored}` : restored;
        }
      }
      if (mine) agRenderPending();
    }
    if (!agWatching()) agUnreadBump();         // 没在看这一页 → 挂个"有未读"角标
    if (!mine) {
      agLoadTree();
      return;
    }
    agSyncRunningSeq += 1; // 作废停止前发出、停止后才返回的轮询
    agRunning = false;
    agPaintRunUi();
    agThinkSettle();
    agSetSendDisabled(false);
    if (agStreamNode) agStreamNode.classList.remove("streaming");
    agFlushStream();
    agStreamNode = null;
    agStreamText = "";
    // 收尾：按"落盘的事实"重画一遍（流式那棵树是临时的，跟会话文件对齐）
    const doneSid = agMeta.id;
    const data = await invoke("agent_session_load", { id: doneSid }).catch(() => null);
    if (data && agMeta && data.meta.id === agMeta.id && agMeta.id === doneSid) {
      agSetMeta(data.meta, "done");
      agEvents = data.events || [];
    }
    agToolCards = {};
    agToolArgs = {};
    agRender();
    agLoadTree();
    agRenderInfo();
    agRefreshGit();
    agRefreshBreakdown();
    agRefreshBalance();
    agRefreshPricing();
  });
  setInterval(() => {
    if (document.hidden) return;
    if (agMeta && agEl("ag-info") && !agEl("ag-info").hidden) agRefreshPricing(true);
  }, 30000);
  // 状态灯上的未读角标：点一下跳回对话；窗口重新获得焦点且正看着 agent 页时自动清掉
  if (agEl("ag-state")) {
    agEl("ag-state").onclick = () => { agUnreadClear(); showPane("agent"); };
    window.addEventListener("focus", () => { if (agWatching()) agUnreadClear(); });
    document.addEventListener("visibilitychange", () => { if (agWatching()) agUnreadClear(); });
  }
}
// ---------------- 中英文切换 ----------------
// 说明：按"元素文本(中文) -> 英文"的字典做替换（叶子元素/placeholder/title），
// 覆盖导航、标题栏、菜单、各页卡片标题与常用按钮/字段；字典里没有的保持中文（可随时补）。
// 没保存过语言时按系统语言判断
const savedLang = localStorage.getItem("kdock_lang");
let LANG = savedLang === "zh" || savedLang === "en"
  ? savedLang
  : ((navigator.language || "").toLowerCase().startsWith("zh") ? "zh" : "en");
// English copy lives in a separate chunk so app logic and translations can be
// cached and reviewed independently.
const appI18n = createI18n(EN, LANG);
const en = (t, values) => translate(appI18n, LANG, t, values);
let transportTextTranslator = null;
import("./transport-i18n.js").then(({ translateTransportText }) => {
  transportTextTranslator = translateTransportText;
  if (LANG === "en") redrawRx(true);
}).catch(() => {});
// 分文件写的小模块（批量文本/计算器）也要能翻译 + 切语言时重画
const langHooks = [];
window.kdockT = en;
window.kdockOnLang = (fn) => { if (typeof fn === "function") langHooks.push(fn); };
// 供独立模块（运行结构 / 逻辑分析等）把参数化日志一并翻译：
// 只翻译整条匹配，避免把路径或用户文本误替换。
window.kdockTranslateText = (text) => {
  if (LANG !== "en") return text;
  const s = String(text);
  const transport = transportTextTranslator ? transportTextTranslator(s, en) : en(s);
  if (transport !== s) return transport;
  return s.replace(
    /^(未找到便携分析器：去环境配置 → 固件运行结构分析器 准备。|便携分析器就绪：|选择固件失败：|已选择 )/,
    (m) => en(m),
  );
};
function syncLangButtons() {
  const zh = document.getElementById("set-lang-zh");
  const enb = document.getElementById("set-lang-en");
  if (zh) zh.classList.toggle("primary", LANG === "zh");
  if (enb) enb.classList.toggle("primary", LANG === "en");
}
function applyLang(lang) {
  LANG = lang === "en" ? "en" : "zh";
  changeLanguage(appI18n, LANG);
  localStorage.setItem("kdock_lang", LANG);
  syncUpgradeSummary();
  uiPrefsSave();
  document.documentElement.dataset.lang = LANG;
  syncLangButtons();
  langWalk();
  syncDataLang();
  // 菜单栏那 5 个按钮的文字（它们是 bind 时写进去的，切语言要跟着刷）
  const labels = ["文件", "编辑", "视图", "窗口", "帮助"];
  document.querySelectorAll("#tb-menu .tb-menu-btn").forEach((b, i) => { if (labels[i]) b.textContent = en(labels[i]); });
  const active = document.querySelector(".navitem.active");
  const pg = $("tb-page");
  if (active && pg) { const p = TB_PAGES.find((x) => x[0] === active.dataset.tab); pg.textContent = p ? en(p[1]) : active.dataset.tab; }
  document.title = "KDock";
  // 下面这些都是"运行时拼出来的"文字，DOM 扫描扫不到它们，切语言要主动重画一次
  window.__langBusy = true;          // 重画时会走到 sqRenderCfg，靠这个标志避免反复进 applyLang
  // 每步单独兜底：任何一步抛错都不该让"最后那次 DOM 扫描"被跳过
  // （踩过：以前没有兜底，一处报错 → 那批"运行时才渲染"的文案全留着中文）
  const safe = (fn, tag) => {
    try { fn(); } catch (e) {
      window.__langErr = (window.__langErr || []).concat(tag + ": " + (e && e.message ? e.message : String(e)));
      if (window.__langErr.length > 20) window.__langErr.shift();
    }
  };
  try {
    safe(outHeadRefresh, "outHeadRefresh");
    safe(outClockTick, "outClockTick");
    safe(() => syncSettingsHeader(document.querySelector(".modaltab.active")?.dataset.set || "general"), "syncSettingsHeader");
    safe(refreshUiFontOptions, "refreshUiFontOptions");
    safe(() => themeStudioApi?.refreshUi(), "themeStudio");
    safe(() => skillsMcpApi?.refreshAll(), "skillsMcpStudio");
    safe(() => liveChartApi?.applyLang(), "liveChart");
    safe(agRenderProviders, "agRenderProviders");
    safe(agRenderAbout, "agRenderAbout");
    safe(agUpdateAdvancedSummary, "agUpdateAdvancedSummary");
    safe(refreshHistory, "refreshHistory");
    safe(() => { xferTabs?.ui.render(); xferTabs?.refreshPreview(); syncAsciiScopeLabels(); }, "xferTabs");
    safe(() => redrawRx(true), "redrawRx");
    safe(sqRender, "sqRender");            // 画布节点正文 + 右侧配置面板，都是运行时拼的
    safe(netipPaint, "netipPaint"); // 顶栏归属地 / 设置摘要按当前语言重画
    safe(buildCmdTable, "buildCmdTable");  // 命令表（说明文字按当前语言重画）
    safe(agRenderTree, "agRenderTree");    // 工作区/会话树里的固定文案
    safe(agRenderInfo, "agRenderInfo");    // Agent 信息面板
    safe(agRefreshBreakdown, "agRefreshBreakdown");
    safe(() => { if (usbData) { usbRenderList(); usbCapFillTargets(); usbRenderSummary(); } }, "usb");
    for (const fn of langHooks) safe(fn, "hook");
  } finally {
    window.__langBusy = false;
  }
  langWalk();                        // 刚重画出来的那些控件再扫一遍
  window.__langReady = true;
}

// ---------------- 自绘标题栏：菜单栏 + 窗口按钮 ----------------
const TB_CORE_PAGES = [["link", "传输"], ["usb", "监听"], ["agent", "Agent"],
  ["upgrade", "固件升级"], ["flash", "烧录"], ["files", "文件管理"], ["runtime", "运行结构"], ["env", "环境配置"]];
const TB_ADV_PAGES = [["cmds", "命令表"], ["kb", "浏览器"], ["adb", "安卓 ADB"], ["debug", "调试"],
  ["scope", "示波器"], ["logic", "逻辑分析仪"], ["capture", "屏幕共享"],
  ["chart", "实时图表"], ["seq", "中控编排"], ["batch", "批量文本"], ["calc", "计算器"], ["datacalc", "数据计算"]];
const TB_PAGES = [...TB_CORE_PAGES, ...TB_ADV_PAGES];
const TB_THEME_NAME = { dark: "暗色", light: "亮色", auto: "跟随系统" };
function tbCmd(action) { return invoke("win_ctl", { action }).catch((e) => toast("窗口操作失败: " + e)); }
async function tbRequestClose() {
  if (agRunning || agRunSessions.size > 0) {
    const r = await agDialog({
      title: en("确认退出"),
      text: en("Agent 正在执行任务，现在关闭会中断当前操作，确定退出吗？"),
      danger: true,
      okText: en("仍要退出"),
    });
    if (!r.ok) return;
  }
  tbCmd("close");
}
function tbCloseMenus() {
  const had = document.querySelectorAll(".tb-menu-pop").length > 0;
  document.querySelectorAll(".tb-menu-pop").forEach((p) => p.remove());
  document.querySelectorAll(".tb-menu-btn").forEach((b) => b.classList.remove("active"));
  if (had && kbWasCreated) void kbSync(false);
}
function tbShow(page) { const b = document.querySelector(`.navitem[data-tab="${page}"]`); if (b) b.click(); }
function tbToggle(id) {
  const e = $(id);
  if (e) { e.checked = !e.checked; e.dispatchEvent(new Event("change", { bubbles: true })); }
}

/** 切一组单选（显示 / 发送的 文本↔HEX）。窄窗下那两行工具收起来了，菜单里得能切。 */
function tbSetRadio(name, value) {
  const r = document.querySelector(`input[name="${name}"][value="${value}"]`);
  if (r && !r.checked) { r.checked = true; r.dispatchEvent(new Event("change", { bubbles: true })); }
}

function tbCopyRx() {
  const t = logPlainText("rx");
  navigator.clipboard.writeText(t).then(() => toast(`已复制 ${t.length} 字符`)).catch(() => toast("复制失败"));
}
function tbSyncTheme() {
  // 右上角主题按钮已撤掉；设置 → 主题与配色仍是唯一入口。
  void (document.documentElement.dataset.theme || "dark");
}
function tbSetTheme(m) { applyTheme(m); tbSyncTheme(); toast("主题：" + (TB_THEME_NAME[m] || m)); }
function tbMenuDefs() {
  return [
    { label: "文件", items: [
      { t: "保存会话日志…", run: () => $("save").click() },
      { t: "加载会话日志…", run: () => $("load").click() },
      { t: "导出 CSV…", run: () => $("export").click() },
      { t: "回放会话", run: () => $("replay").click() },
      { sep: 1 },
      { t: "导入编排 JSON…", run: () => $("sq-load").click() },
      { t: "导出编排 JSON…", run: () => $("sq-save").click() },
      { sep: 1 },
      { t: "退出 KDock", k: "Alt+F4", run: () => tbRequestClose() },
    ]},
    { label: "编辑", items: [
      { t: "清空输出", run: () => $("clear").click() },
      { t: "复制全部输出", run: tbCopyRx },
      { t: "清空发送区", run: () => { $("tx").value = ""; } },
      { sep: 1 },
      { t: "暂停接收", chk: () => $("pause") && $("pause").checked, run: () => tbToggle("pause") },
      { t: "自动滚动", chk: () => $("autoscroll") && $("autoscroll").checked, run: () => tbToggle("autoscroll") },
      { t: "ASCII 交互", chk: () => $("ascii-mode") && $("ascii-mode").checked, run: () => tbToggle("ascii-mode") },
    ]},
    { label: "视图", items: [
      ...TB_CORE_PAGES.map((p) => ({ t: p[1], run: () => tbShow(p[0]) })),
      { sep: 1 },
      ...TB_ADV_PAGES.map((p) => ({ t: p[1], run: () => tbShow(p[0]) })),
      { sep: 1 },
      // 窄窗口下显示工具条收起，视图菜单保留开关入口
      { t: "时间戳", chk: () => $("show-ts") && $("show-ts").checked, run: () => tbToggle("show-ts") },
      { t: "序号", chk: () => $("show-no") && $("show-no").checked, run: () => tbToggle("show-no") },
      { t: "方向标记", chk: () => $("show-dir") && $("show-dir").checked, run: () => tbToggle("show-dir") },
      { t: "显示 / 发送用 HEX", chk: () => rxMode === "hex", run: () => tbSetRadio("rx-mode", rxMode === "hex" ? "text" : "hex") },
      { sep: 1 },
      { t: "暗色主题", chk: () => (document.documentElement.dataset.theme || "dark") === "dark", run: () => tbSetTheme("dark") },
      { t: "亮色主题", chk: () => document.documentElement.dataset.theme === "light", run: () => tbSetTheme("light") },
      { t: "跟随系统", chk: () => document.documentElement.dataset.theme === "auto", run: () => tbSetTheme("auto") },
      { sep: 1 },
      { t: "设置…", k: "Ctrl+,", run: () => openSettings("general") },
    ]},
    { label: "窗口", items: [
      { t: "最小化", run: () => tbCmd("min") },
      { t: "最大化 / 还原", run: () => tbCmd("toggle_max") },
      { sep: 1 },
      { t: "关闭到托盘", chk: () => $("opt-tray").checked, run: () => tbToggle("opt-tray") },
      { t: "开机自启", chk: () => $("opt-autostart").checked, run: () => tbToggle("opt-autostart") },
      { t: "断线自动重连", chk: () => $("opt-reconnect").checked, run: () => tbToggle("opt-reconnect") },
    ]},
    { label: "帮助", items: [
      { t: "功能帮助…", k: "F1", run: () => openHelp(HELP_PAGE_ROOT[helpCurrentPage()]) },
      { t: "快捷键", k: "Ctrl+Alt+K", run: () => openSettings("shortcuts") },
      { t: "关于 KDock", run: () => openSettings("about") },
    ]},
  ];
}
function bindTitleBar() {
  const bar = $("titlebar");
  if (!bar) return;
  // 拖窗口 + 双击最大化（点在按钮/菜单/弹层上不算）
  // 拖标题栏移动窗口：自己算位移调 win_move（无边框窗口 start_dragging 不靠谱，而且这样能自测）
  let dragWin = null;
  bar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest("button, summary, input, a, .tb-menu, .morebox, .chip, .rsz")) return;
    dragWin = { x: e.screenX, y: e.screenY };
    try { bar.setPointerCapture(e.pointerId); } catch (_) {}
    e.preventDefault();
  });
  bar.addEventListener("pointermove", (e) => {
    if (!dragWin) return;
    const dpr = window.devicePixelRatio || 1;
    const dx = Math.round((e.screenX - dragWin.x) * dpr);
    const dy = Math.round((e.screenY - dragWin.y) * dpr);
    if (!dx && !dy) return;
    dragWin.x = e.screenX; dragWin.y = e.screenY;
    invoke("win_move", { dx, dy }).catch(() => {});
  });
  const endWinDrag = () => { dragWin = null; };
  bar.addEventListener("pointerup", endWinDrag);
  bar.addEventListener("pointercancel", endWinDrag);
  bar.addEventListener("dblclick", (e) => {
    if (e.target.closest("button, summary, input, a, .tb-menu, .morebox, .chip, .rsz")) return;
    tbCmd("toggle_max");
  });
  // 8 个缩放把手
  document.querySelectorAll(".rsz").forEach((h) => {
    let st = null;
    h.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      st = { x: e.screenX, y: e.screenY, edge: h.dataset.edge };
      try { h.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });
    h.addEventListener("pointermove", (e) => {
      if (!st) return;
      const dpr = window.devicePixelRatio || 1;
      const dx = Math.round((e.screenX - st.x) * dpr);
      const dy = Math.round((e.screenY - st.y) * dpr);
      if (!dx && !dy) return;
      st.x = e.screenX; st.y = e.screenY;
      invoke("win_resize", { edge: st.edge, dx, dy }).catch(() => {});
    });
    const end = () => { st = null; };
    h.addEventListener("pointerup", end);
    h.addEventListener("pointercancel", end);
  });
  $("win-min").onclick = () => tbCmd("min");
  $("win-max").onclick = () => tbCmd("toggle_max");
  $("win-close").onclick = tbRequestClose;
  if ($("nav-settings")) $("nav-settings").addEventListener("click", (e) => { e.stopPropagation(); openSettings("general"); });
  if ($("tb-settings")) $("tb-settings").onclick = () => openSettings("general");
  // 主题 / 翻译 / 帮助改由设置页和 F1 提供，右上角留给连接状态和 IP 归属地。
  tbSyncTheme();
  // 菜单栏
  const wrap = $("tb-menu");
  let openIdx = -1;
  const menu = tbMenuDefs();
  /** 把一批菜单项填进弹层（单个菜单和窄窗那个「☰」合集都用它） */
  const fillItems = (pop, items) => {
    const hasChk = items.some((x) => x.chk);
    for (const it of items) {
      if (it.sep) { const sp = document.createElement("div"); sp.className = "tb-menu-sep"; pop.appendChild(sp); continue; }
      const b = document.createElement("button");
      b.className = "tb-menu-item";
      const left = document.createElement("span");
      left.className = "tb-lbl-wrap";
      if (hasChk) {
        const ck = document.createElement("span");
        ck.className = "tb-chk";
        ck.textContent = it.chk && it.chk() ? "✓" : "";
        left.appendChild(ck);
      }
      const tx = document.createElement("span");
      tx.textContent = en(it.t);
      left.appendChild(tx);
      b.appendChild(left);
      if (it.k) { const k = document.createElement("span"); k.className = "kbd"; k.textContent = it.k; b.appendChild(k); }
      b.onclick = (ev) => { ev.stopPropagation(); tbCloseMenus(); openIdx = -1; try { it.run(); } catch (e) { toast(String(e)); } };
      pop.appendChild(b);
    }
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openIdx >= 0) {
      tbCloseMenus();
      openIdx = -1;
    }
  });
  const modalOpen = () => !!document.querySelector(".modal:not([hidden]), .kdmodal");
  menu.forEach((sec, idx) => {
    const root = document.createElement("div");
    root.className = "tb-menu-root";
    const btn = document.createElement("button");
    btn.className = "tb-menu-btn";
    btn.textContent = en(sec.label);
    const open = () => {
      if (modalOpen()) return;
      tbCloseMenus();
      btn.classList.add("active");
      const pop = document.createElement("div");
      pop.className = "tb-menu-pop";
      fillItems(pop, sec.items);
      root.appendChild(pop);
      if (kbWasCreated) void kbSync(false);
      openIdx = idx;
    };
    btn.onclick = (e) => { e.stopPropagation(); if (modalOpen()) return; if (btn.classList.contains("active")) { tbCloseMenus(); openIdx = -1; } else open(); };
    btn.onmouseenter = () => { if (!modalOpen() && openIdx >= 0 && openIdx !== idx) open(); };
    root.appendChild(btn);
    wrap.appendChild(root);
  });
  // 窄窗口（≤1120px）里五个菜单折进这个「☰」：一次把五个菜单的内容都列出来
  {
    const root = document.createElement("div");
    root.className = "tb-menu-root tb-menu-more";
    const btn = document.createElement("button");
    btn.className = "tb-menu-btn";
    btn.textContent = "☰";
    btn.title = en("应用菜单");
    const open = () => {
      if (modalOpen()) return;
      tbCloseMenus();
      btn.classList.add("active");
      const pop = document.createElement("div");
      pop.className = "tb-menu-pop";
      menu.forEach((sec) => {
        const g = document.createElement("div");
        g.className = "tb-menu-group";
        const h = document.createElement("div");
        h.className = "tb-menu-sec";
        h.textContent = en(sec.label);
        g.appendChild(h);
        fillItems(g, sec.items);
        pop.appendChild(g);
      });
      root.appendChild(pop);
      if (kbWasCreated) void kbSync(false);
      openIdx = menu.length;
    };
    btn.onclick = (e) => { e.stopPropagation(); if (modalOpen()) return; if (btn.classList.contains("active")) { tbCloseMenus(); openIdx = -1; } else open(); };
    root.appendChild(btn);
    wrap.appendChild(root);
  }
  // 左导航：窄窗口下变纯图标条，那个「☰」把它临时展开（记住选择）
  const navExpand = $("nav-expand");
  if (navExpand) {
    if (localStorage.getItem("kdock_railopen") === "1") document.documentElement.classList.add("railopen");
    navExpand.onclick = () => {
      const on = document.documentElement.classList.toggle("railopen");
      localStorage.setItem("kdock_railopen", on ? "1" : "0");
      window.dispatchEvent(new Event("resize"));
    };
  }
  // 参数区折叠（窄窗口下特别有用：整行挪到下面那条能直接收掉）
  const tbParams = $("tb-params");
  if (tbParams) {
    if (localStorage.getItem("kdock_noparam") === "1") document.documentElement.classList.add("noparam");
    paintParamToggle();
    tbParams.onclick = () => {
      const opening = document.documentElement.classList.contains("noparam");
      setNoParam(!opening, true);
      const curTab = document.documentElement.dataset.tab;
      if (curTab === "agent") {
        // 用户手动点击折叠/展开时，绝不能标记为「窄屏自动折叠」，
        // 否则下一行 dispatchEvent("resize") 触发 syncAgentParamsAuto() 会在宽屏下立刻把侧栏弹回展开（#12）。
        agAutoParamsCollapsed = false;
        agParamsManualOpen = opening;
      } else if (curTab === "kb") {
        kbAutoParamsCollapsed = false;
      }
      window.dispatchEvent(new Event("resize"));     // 中栏变宽了：让图表 / 画布跟着重排
    };
  }
  window.addEventListener("resize", () => {
    syncAgentParamsAuto(document.documentElement.dataset.tab || "link");
  });
  // 图标条里文字都收起来了，悬停提示得有（没有的就用它的功能名补一个）
  document.querySelectorAll(".navitem").forEach((b) => {
    if (!b.title) { const sp = b.querySelector("span"); if (sp) b.title = sp.textContent.trim(); }
  });
  document.addEventListener("click", () => { tbCloseMenus(); openIdx = -1; });
}

async function main() {
  migrateLocalPrefs();          // 老版本的 h7test_* 设置搬成 kdock_*（只搬一次）
  // 启动画面这会儿**早就顶上去了**（tauri.conf.json 里声明、后端 setup 里显示，比这里早得多）；
  // 这一下只是兜底：窗口还在就把它再顶到最前，启动阶段已经收尾则什么都不做。
  invoke("splash_show").catch(() => {});
  initControls();
  bindTooltips();               // 悬停提示改自绘（原生 title 的气泡又慢又丑）
  bindPopoverDismissal(document, "details[data-popover][open]");
  bindDialogFocus(kbSyncSoon);
  decorateHelpHeadings();       // 先把中文标题与帮助锚点对上，再切语言
  switchMode("serial");

  applyLang(LANG);
  bindTitleBar();
  for (const btn of document.querySelectorAll("[data-expand]")) {
    btn.onclick = () => {
      const pane = btn.closest(".parampane");
      const open = pane.classList.toggle("expanded");
      btn.setAttribute("aria-expanded", String(open));
      if (open) {
        const adv = pane.querySelector("[data-mode]:not([hidden]) details.adv, #fl-tools-box");
        if (adv) adv.open = true;
      }
      btn.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
  }
  $("calc-show-history").onclick = (e) => {
    const btn = e.currentTarget;
    const open = btn.getAttribute("aria-expanded") !== "true";
    if (open) setNoParam(false, false);
    btn.setAttribute("aria-expanded", String(open));
  };
  for (const btn of document.querySelectorAll("[data-decode]")) {
    btn.onclick = () => {
      for (const item of btn.parentElement.children) item.setAttribute("aria-pressed", String(item === btn));
      btn.closest(".params").scrollTop = 0;
    };
  }
  bindLogResize("sq-log-grip", "sq-logbox", "kdock_seq_log_h");
  bindLogResize("fl-log-grip", "fl-logbox", "kdock_flash_log_h");
  bindTheme();
  await uiPrefsLoad();          // 后端那份偏好优先（dev / exe 两个 origin 共用）
  await bindToolOptions();
  bindEncoding();
  bindQuickSend();
  bindCmdTable();
  bindChart();
  bindSeq();
  bindErrorBanner();
  bindGutter();
  bindAgentResize();
  bindDevHistory();             // 设备 IP / 端口历史（datalist 提示）
  bindFlash();
  flRestorePrefs();             // 文件页：上次用的方式 / FTP 服务器 / 内置 TFTP 服务端参数
  flSyncButtons(false);
  bindCapture();
  bindAdb();                    // 安卓 ADB：设备 / shell / 推拉 / APK / 投屏
  bindSettings();
  bindNetip();
  bindNetipEvents();
  bindHelp();
  bindShortcuts();
  bindAgent();
  bindAgentEvents();
  bindScope();
  bindKb();
  bindDebug();
  bindEnv();                    // 环境配置：驱动 / 工具链
  bindUsb();                    // USB 诊断
  setTimeout(envFirstRunCheck, 900);       // 首次运行检查：缺必需驱动才提示一次（不挡启动）
  setTimeout(checkAppUpdateOnStartup, 8000); // 启动后检查；在线/恢复窗口/每 6 小时再补查
  invoke("app_update_state").then((s) => { if (s?.active || s?.downloaded) checkAppUpdateOnStartup(false); }).catch(() => {});
  listen("debug://gdb", (ev) => { if (window.__dbgOnGdb) window.__dbgOnGdb(String(ev.payload || "")); });
  listen("debug://server", (ev) => { dbgPrint("[server] " + String(ev.payload || "") + "\n"); });
  bindScrollFollow();
  bindTabs();
  bindTimestamp();
  bindAsciiMode();
  bindSendShortcut();
  $("mode").onchange = (e) => {
    switchMode(e.target.value);
    if (document.getElementById("upg-mode")) syncUpgCtl();
  };
  $("refresh").onclick = refreshPorts;
  $("open").onclick = doOpen;
  $("close").onclick = doClose;
  $("send").onclick = doSend;
  $("clear").onclick = async () => {
    clearRxView();
    try {
      await invoke("clear_log", { slotId: activeMainSlotId() });
    } catch (e) {
      toast(String(e));
    } finally {
      // Data already in flight while the backend command was running belongs
      // to the cleared view. Freeze it again after the round-trip completes.
      clearRxView();
    }
    if (asciiMode) $("rx").focus();     // ASCII 交互时别把焦点丢在按钮上，否则敲不动
  };
  $("pause").onchange = (e) => {
    rxPaused = e.target.checked;
    if (!rxPaused) redrawRx();
  };
  $("loop").onchange = toggleLoop;
  $("loop-ms").onchange = toggleLoop;

  // 自定义波特率：勾上才让填；取消勾选就回到之前那个标准波特率
  // (不这样做的话，取消勾选后下拉里还选中着自定义那一项，看着是标准值、实际发的还是自定义)
  let lastStdBaud = currentBaud;
  $("baud-custom-chk").onchange = () => {
    const on = $("baud-custom-chk").checked;
    $("baud-custom").disabled = !on;
    $("baud").disabled = on;
    if (on) {
      lastStdBaud = BAUDS.includes(Number($("baud").value)) ? Number($("baud").value) : lastStdBaud;
      $("baud-custom").focus();
      return;
    }
    $("baud-custom").value = "";
    currentBaud = lastStdBaud;
    for (const id of ["baud", "upg-baud", "fl-baud", "sq-baud"]) {
      const sel = $(id);
      Array.from(sel.options).forEach((o) => {
        if (!BAUDS.includes(Number(o.value))) o.remove();   // 去掉"自定义"那一项
      });
      const o = Array.from(sel.options).find((x) => Number(x.value) === lastStdBaud);
      if (o) o.selected = true;
    }
  };
  $("baud-custom").oninput = () => {
    if (!$("baud-custom-chk").checked) return;
    const v = Number($("baud-custom").value);
    if (!(v > 0)) return;
    currentBaud = v;
    for (const id of ["baud", "upg-baud", "fl-baud", "sq-baud"]) {
      const sel = $(id);
      let o = Array.from(sel.options).find((x) => Number(x.value) === v);
      if (!o) {
        o = document.createElement("option");
        o.value = String(v);
        o.textContent = `${v}（自定义）`;
        sel.appendChild(o);
      }
      o.selected = true;
    }
  };

  $("history").onchange = (e) => {
    if (e.target.value !== "") {
      $("tx").value = history[Number(e.target.value)] ?? "";
      e.target.value = "";
    }
  };

  // Enter 发送 / Shift+Enter 换行（和主流串口工具一致；Ctrl/Meta+Enter 由 bindSendShortcut 处理，避免重复发两次）
  $("tx").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      doSend();
    }
  });

  document.querySelectorAll('input[name="rx-mode"]').forEach((r) =>
    r.addEventListener("change", () => {
      rxMode = r.value;
      redrawRx();
      // 显示模式也是发送模式：这里同步输入提示，避免用户以为还要再切一次。
      if ($("tx")) $("tx").placeholder = rxMode === "hex"
        ? en("HEX 输入：41 54 0D 0A")
        : en("输入文本");
      if ($("line-ending")) $("line-ending").disabled = rxMode === "hex";
    })
  );
  if ($("rx-only")) {
    $("rx-only").checked = rxOnly;
    $("rx-only").onchange = () => {
      rxOnly = $("rx-only").checked;
      localStorage.setItem("kdock_rx_only", rxOnly ? "1" : "0");
      redrawRx();
    };
  }
  // 会话：保存/加载/导出 —— 默认按总文件夹 KDock-Sessions/<设备分类> 自动归类，并附带时间戳文件名便于追溯
  const sessCtx = { dlgSave, dlgOpen, toast, pushSys, outPathSet, reloadFromBackend, onSessionLoaded: chartSyncSessionHistory };
  $("save").onclick = () => xferTabs?.saveSession(sessCtx);
  $("load").onclick = () => xferTabs?.loadSession(sessCtx);
  $("export").onclick = () => xferTabs?.exportCsv(sessCtx);
  $("replay").onclick = doReplay;

  // 设备的日志是**一个字节一个事件**抛上来的，直接一行一条会刷屏；
  // 这里攒到换行为止(或 80ms)再落一行。
  let upgBuf = "";
  let upgTimer = null;
  const flushUpg = () => {
    if (upgTimer) { clearTimeout(upgTimer); upgTimer = null; }
    if (!upgBuf) return;
    const one = upgBuf.replace(/^[\r\n]+|[\r\n]+$/g, "");
    upgBuf = "";
    if (!one) return;
    pushSys(one);
  };
  await listen("upgrade://log", (ev) => {
    upgBuf += String(ev.payload);
    if (/[\r\n]/.test(upgBuf)) flushUpg();
    else if (!upgTimer) upgTimer = setTimeout(flushUpg, 80);
  });
  await listen("upgrade://state", (ev) => {
    const s = ev.payload || {};
    $("upg-state").textContent = s.text || "";
    $("upg-state").className = "dot" + (s.running ? "" : s.percent >= 100 ? " ok" : "");
    $("upg-go").disabled = !!s.running;
    $("upg-go").textContent = s.running ? `${en("升级中")} ${Math.round(s.percent || 0)}%` : en("升级");
    upgRunning = !!s.running;
  });
  await listen("upgrade://cleanup", (ev) => {
    import("./upgrade-cleanup.js")
      .then(({ showUpgradeCleanup }) => showUpgradeCleanup(ev.payload, { invoke, toast, syncNativeView: kbSyncSoon }))
      .catch(() => {});
  });

  // 端口插拔由后端推事件，前端不再 1 秒轮询
  await listen("capture://frame", (ev) => {
    capPushFrame(ev.payload);                    // 只留最新的一帧
  });
  await listen("capture://error", (ev) => {
    const p = ev.payload || {};
    if (!capEventMine(p)) return;                 // 旧会话的错误，忽略
    capRunning = false;
    capSyncButtons();
    capState("出错: " + (p.msg != null ? p.msg : p), "err");
    void notify({ level: "error", title: en("屏幕共享"), message: String(p.msg != null ? p.msg : p), dedupeKey: "cap-err" });
  });
  await listen("capture://stopped", (ev) => {
    const p = ev.payload || {};
    if (!capEventMine(p)) return;                 // 旧会话线程退出的收尾事件，别动新会话的状态
    capRunning = false;
    capSyncButtons();
    capState("已停止");
  });
  // 远端画面（VNC / RTSP / RTMP / H.264）：帧和错误走自己的事件，形状和 capture 一样
  await listen("rs://frame", (ev) => {
    const p = ev.payload || {};
    if (!capEventMine(p)) return;
    capPushFrame(p);
  });
  await listen("rs://info", (ev) => {
    const p = ev.payload || {};
    if (!capEventMine(p)) return;
    if (p.w) capWH = { w: Number(p.w) || 0, h: Number(p.h) || 0 };
    if (p.name) capState(`${p.name} · ${p.w}x${p.h}`, "ok");
  });
  await listen("rs://clipboard", (ev) => {
    const p = ev.payload || {};
    if (!capEventMine(p) || !p.text) return;
    void notify({ level: "info", title: "VNC", message: String(p.text).slice(0, 160), duration: 3000, dedupeKey: "vnc-clip" });
  });
  await listen("rs://error", (ev) => {
    const p = ev.payload || {};
    if (!capEventMine(p)) return;
    capRunning = false;
    capWanted = false;
    capSyncButtons();
    capState("出错: " + (p.msg != null ? p.msg : p), "err");
    void notify({ level: "error", title: en("屏幕共享"), message: String(p.msg != null ? p.msg : p), dedupeKey: "cap-err" });
  });
  await listen("rs://stopped", (ev) => {
    const p = ev.payload || {};
    if (!capEventMine(p)) return;
    capRunning = false;
    capWanted = false;
    capSyncButtons();
    capState("已停止");
  });
  // 安卓投屏
  await listen("adb://frame", (ev) => {
    const p = ev.payload || {};
    if (Number(p.session) !== adbSession) return;
    adbPushFrame(p);
  });
  await listen("adb://error", (ev) => {
    const p = ev.payload || {};
    if (Number(p.session) !== adbSession) return;
    adbState("投屏出错: " + (p.msg != null ? p.msg : p), "err");
    adbLog(String(p.msg != null ? p.msg : p));
  });
  await listen("adb://stopped", (ev) => {
    const p = ev.payload || {};
    if (Number(p.session) !== adbSession) return;
    adbMirroring = false;
    adbState("投屏已停止");
  });
  await listen("tftp://log", (ev) => {
    const p = ev.payload || {};
    if (p.text) tftpSrvLog(String(p.text));
  });
  await listen("tftp://state", (ev) => {
    const p = ev.payload || {};
    tftpSrvOn = !!p.running;
    tftpSrvState(p.running ? `已启动 · UDP ${p.port} · ${p.root || ""}` : "未启动", p.running ? "ok" : "");
  });
  await listen("flash://log", (ev) => {
    const s = String(ev.payload || "");
    flashLog(s);
  });
  await listen("flash://done", (ev) => {
    // 常见坑：openocd(libusb 版) 认不到用 SEGGER 驱动的 J-Link —— 给一句可操作的提示
    const lw = logPlainText("fl-log");
    if (lw.includes("No J-Link device found") || lw.includes("LIBUSB_ERROR_NOT_SUPPORTED")) {
      const hint = "[烧录] 提示：这个 openocd 是 libusb 版，认不到用 SEGGER 驱动的 J-Link；用 J-Link 探头时请把「工具」切成 J-Link Commander（openocd 适合 CMSIS-DAP / ST-Link 探头）";
      flashLog(`${hint}\n`);
      void notify({ level: "warn", title: en("烧录"), message: hint, duration: 7000, dedupeKey: "flash-jlink-hint" });
    }
    const code = ev.payload;
    const okk = code === 0;
    flashLog(`\n===== 结束，退出码 ${code} =====\n`);
    $("fl-log").classList.toggle("err", !okk);
    const doneMsg = okk ? en("烧录器正常结束") : `${en("烧录")} · exit ${code}`;
    toast(doneMsg, !okk, true);
    void notify({ level: okk ? "success" : "error", title: en("烧录"), message: doneMsg, duration: okk ? 3200 : 6500, dedupeKey: "flash-done" });
  });
  await listen("seq://data", (ev) => {
    const p = ev.payload || {};
    sqPushRx(p.id, p.text, p.hex);
  });
  window.__sqRx = sqRx;      // 便于自测/排障看中控收包
  await listen("seq://closed", (ev) => {
    const msg = `#${ev.payload} ${en("已断开")}`;
    sqLog(msg);
    void notify({ level: "warn", title: en("中控编排"), message: msg, duration: 4000, dedupeKey: `seq-closed-${ev.payload}` });
  });
  await listen("ports-changed", (ev) => {
    const list = ev.payload || [];
    applyPorts(list);
  });
  await listen("ports-changed-note", (ev) => {
    const list = ev.payload || [];
    void notify({
      level: "info",
      title: en("串口变动"),
      message: list.length ? list.join(", ") : en("（无串口）"),
      duration: 3000,
      dedupeKey: "ports-changed",
    });
  });
  await listen("link://data", (ev) => {
    const p = ev.payload || {};
    const slotId = Number(p.slot_id) || activeMainSlotId();
    const isActive = slotId === activeMainSlotId();
    sqPushRx(`main#${slotId}`, p.text, p.hex);
    chartFeed(slotId, p.text);
    if (isActive) {
      sqPushRx("main", p.text, p.hex);
    }
    xferTabs?.noteTraffic(slotId);
    const entry = {
      dir: "RX",
      ts_ms: isActive ? liveTs(p.ts_ms) : (p.ts_ms || Date.now()),
      text: p.text || "",
      hex: p.hex || "",
      ascii: p.ascii || "",
    };
    if (!isActive) {
      xferTabs?.pushBgEntry(slotId, entry, { completeTail: completeTransferTail });
      return;
    }
    if (rxPaused || isStaleRxEvent(p.ts_ms)) return;
    if (tailEntry) {
      completeTransferTail({ pending: rxPending, buffer: rxBuffer, tail: tailEntry, entry });
      tailEntry = null;
      rxDirty = true;
      scheduleRxFlush();
    } else {
      pushEntry(entry);
    }
  });
  await listen("main://opened", (ev) => {
    const p = ev.payload || {};
    if (p.by !== "agent" || !p.endpoint) return;
    const slotId = Number(p.slot_id) || activeMainSlotId();
    chartOnSlotReconnected(slotId);
    if (xferTabs) xferTabs.syncAgentOpened(slotId, p.endpoint, applyEndpointToUi);
    else if (slotId === activeMainSlotId()) applyEndpointToUi(p.endpoint);
    const desc = p.endpoint.port ? `${p.endpoint.mode} ${p.endpoint.port}` : (p.endpoint.mode || "");
    const slotDisp = xferTabs ? xferTabs.formatSlotDisplay(slotId) : `${en("主连接")}#${slotId}`;
    const msg = `${slotDisp} · ${desc}`;
    toast(en("agent 连上了主连接：") + (p.endpoint.mode || ""), false);
    void notify({ level: "info", title: "Agent", message: msg, duration: 3200, dedupeKey: `main-link-agent-${slotId}` });
    refreshStats();
  });
  await listen("log://tx", (ev) => {
    const p = ev.payload || {};
    const slotId = Number(p.slot_id) || activeMainSlotId();
    xferTabs?.noteTraffic(slotId);
    const entry = { dir: "TX", ts_ms: p.ts_ms || Date.now(), text: p.text || "", hex: p.hex || "", ascii: p.ascii || "" };
    if (slotId !== activeMainSlotId()) {
      xferTabs?.pushBgEntry(slotId, entry);
      return;
    }
    if (rxPaused) return;
    pushEntry({ ...entry, ts_ms: liveTs(entry.ts_ms) });
  });
  await listen("link://tail", (ev) => {
    let raw = ev.payload, slotId = activeMainSlotId(), chunk = null;
    if (raw && typeof raw === "object" && "slot_id" in raw) { slotId = Number(raw.slot_id) || slotId; chunk = raw.chunk || null; }
    else if (typeof raw === "string" && raw) { try { chunk = JSON.parse(raw); } catch (_) {} }
    else if (raw && typeof raw === "object") chunk = raw;
    if (slotId !== activeMainSlotId()) {
      xferTabs?.pushBgTail(slotId, chunk, updateTransferTail);
      return;
    }
    setRxTail(chunk);
  });
  const mainSlotTag = (slotId) => {
    if (!xferTabs) return "";
    const t = xferTabs.manager.getLinkTab(slotId);
    if (t?.alias || xferTabs.manager.linkTabs().length > 1) return `[${xferTabs.formatSlotDisplay(slotId)}] `;
    return "";
  };
  await listen("link://reconnecting", (ev) => {
    const raw = ev.payload, slotId = (raw && typeof raw === "object" && Number(raw.slot_id)) || activeMainSlotId();
    const attempt = (raw && typeof raw === "object") ? raw.attempt : raw;
    const tag = mainSlotTag(slotId);
    const msg = LANG === "en" ? `${tag}Reconnecting (${attempt}/20)...` : `${tag}连接中断，1.5s 后重连（第 ${attempt}/20 次）…`;
    if (slotId === activeMainSlotId()) {
      chipSet(LANG === "en" ? `Reconnecting ${attempt}/20` : `重连中 ${attempt}/20`, false);
    } else {
      refreshStats();
    }
    void notify({ level: "warn", title: en("正在重连"), message: msg, duration: 4000, dedupeKey: `main-link-reconn-${slotId}` });
  });
  await listen("link://reconnected", (ev) => {
    const raw = ev.payload, slotId = (raw && typeof raw === "object" && Number(raw.slot_id)) || activeMainSlotId();
    const attempt = (raw && typeof raw === "object") ? raw.attempt : raw;
    const tag = mainSlotTag(slotId);
    const msg = LANG === "en" ? `${tag}Reconnected automatically (attempt ${attempt})` : `${tag}断线后自动重连成功（第 ${attempt} 次）`;
    toast(msg, false);
    void notify({ level: "success", title: en("已重连"), message: msg, duration: 3200, dedupeKey: `main-link-reconn-${slotId}` });
    refreshStats();
  });
  await listen("link://error", (ev) => {
    const raw = ev.payload, slotId = (raw && typeof raw === "object" && Number(raw.slot_id)) || activeMainSlotId();
    const msg = (raw && typeof raw === "object" && "message" in raw) ? String(raw.message) : String(raw);
    const shown = window.kdockTranslateText ? window.kdockTranslateText(msg) : msg;
    const tag = mainSlotTag(slotId);
    toast(tag + shown, true, true);
    void notify({ level: "error", title: en("连接异常"), message: tag + shown, dedupeKey: `main-link-err-${slotId}` });
    if (slotId === activeMainSlotId()) stopLoop();
    refreshStats();
  });
  await listen("link://state", (ev) => {
    const raw = ev.payload, slotId = (raw && typeof raw === "object" && Number(raw.slot_id)) || activeMainSlotId();
    const s = (raw && typeof raw === "object" && "state" in raw) ? String(raw.state) : String(raw);
    const isActive = slotId === activeMainSlotId();
    const tag = mainSlotTag(slotId);
    if (s === "connected") {
      void notify({ level: "success", title: en("客户端已接入"), message: tag + en("TCP 客户端已接入"), duration: 3200, dedupeKey: `main-link-state-${slotId}` });
    } else if (s === "closed") {
      if (isActive) stopLoop();
      void xferTabs?.flushArchive(slotId, true);
      void notify({ level: "warn", title: en("连接已断开"), message: tag + en("对端已断开"), duration: 4200, dedupeKey: `main-link-state-${slotId}` });
    } else if (s === "reconnect-failed") {
      if (isActive) stopLoop();
      toast(en("自动重连失败，请手动重连"), true, true);
      void notify({ level: "error", title: en("自动重连失败"), message: tag + en("自动重连失败，请手动重连"), dedupeKey: `main-link-err-${slotId}` });
    } else {
      void notify({ level: "info", title: en("连接状态"), message: tag + s, duration: 3200, dedupeKey: `main-link-state-${slotId}` });
    }
    refreshStats();
  });

  // 默认保存目录：优先记住上次用的，否则问后端要（一般是"下载"文件夹）
  let defDir = localStorage.getItem("kdock_save_dir") || localStorage.getItem("kdock_output_dir") || "";
  if (!defDir) {
    try { defDir = await invoke("default_save_dir"); } catch (_) { defDir = ""; }
  }
  $("fl-save-dir").value = defDir;
  $("sess-dir").value = localStorage.getItem("kdock_sess_dir") || defDir;
  bindOutHead();
  bindInpaneResize();

  syncUpgCtl();
  switchUpgSource("local");
  await initTransferTabs();
  sqMigrateLegacyConns();
  sqRender();
  syncUpgCtl();
  await refreshPorts();
  await refreshNetIfaces();
  await refreshStats();
  // 这两个都是纯展示用的轮询：窗口收进托盘/最小化时没人看，就别一直去问后端
  // （周期本身不动，免得切回来时数字更新变慢；恢复可见时立刻补一次）
  const pollVisible = (fn, ms) => setInterval(() => { if (!document.hidden) fn(); }, ms);
  pollVisible(refreshStats, 500);
  pollVisible(refreshUpgState, 800);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) { refreshStats(); refreshUpgState(); }
  });
  // 所有 bind 跑完再刷一次语言：很多 title/placeholder 是 JS 里后设的，第一次扫不到
  applyLang(LANG);
  // 第一屏画完了：让后端关掉启动画面、把主窗口放出来（后端另有 6 秒兜底）
  invoke("ui_ready").catch(() => {});
}

main();
