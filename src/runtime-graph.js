import { bindRuntimeLayout } from "./runtime-layout.js";
import { traceRuntimeCalls } from "./runtime-trace.js";
import { invoke } from "@tauri-apps/api/core";
import { open as dlgOpen } from "@tauri-apps/plugin-dialog";

const $ = (id) => document.getElementById(id);
const SQ_NS = "http://www.w3.org/2000/svg";
const uiScaleValue = () => (window.kdockUiScale ? window.kdockUiScale() : 1);
const toast = (text) => (window.kdockToast ? window.kdockToast(text) : console.warn(text));
const rtZh = (zh, en) => document.documentElement.dataset.lang === "en" ? en : zh;
// ---------------- 固件运行结构：调用树 / 中断 / 自动布局 ----------------
// 数据来自随包分发的 pybingraph-native。KDock 只接收分析器 JSON，
// 布局、库函数折叠和交互都在本地完成，不嵌旧页面，也不依赖浏览器 localStorage 分组。
let rtData = null;
let rtFile = null;                 // 当前固件绝对路径
let rtRoot = "";                   // 固件目录（传给分析器）
let rtSel = null;
let rtChainAddr = "";
let rtChainAddrs = [];
let rtSelection = new Set();
let rtLevelGuides = [];
let rtView = { x: 46, y: 32, k: 1 };
// Refit after panels and logs settle, until the user takes over the viewport.
let rtFitOnResize = false;
let rtNodes = [];
let rtEdges = [];
let rtCollapsed = new Set();
let rtSkeletonOpen = new Set();
let rtSkeletonClosed = new Set();
let rtRunning = false;
let rtDrag = null;
function rtLogCount() {
  const count = $("rt-log").childElementCount;
  $("rt-log-count").textContent = count || "";
  $("rt-log-clear").disabled = !count;
}
let rtReady = false;
let rtLastReadySecs = "";
let rtStateKind = "idle";
let rtCacheKeyValue = "";
let rtDisplayedCacheKey = "";
let rtDataCache = { all: null, runtime: null };
let rtGroups = [];
let rtGroupEditId = null;
let rtSearchHits = [];
let rtSearchIndex = -1;
let rtFocusSets = { up: new Set(), down: new Set() };
let rtRtosEntries = new Map();
let rtEdgeFrame = 0;
const rtPosCache = new Map();

const RT_LIB_RE = /^(?:__|_(?:exit|start|init|fini)|mem(?:cpy|move|set|cmp|chr)|str(?:cpy|ncpy|cat|ncat|cmp|ncmp|len|chr|rchr|str|tok|dup)|(?:v?sn?printf|printf|puts|putchar|fwrite|fread|fflush|stdio|exit|atexit|abort|raise|malloc|free|realloc|calloc|qsort|bsearch|rand|srand|atoi|atol|strtol|strtoul|abs|labs|div|ldiv|clock|time|getenv|sysconf)(?:$|_))/i;
const RT_HAL_RE = /^(HAL_|LL_|MX_|CMSIS|SystemInit|__libc|__aeabi|arm_|NVIC_|RCC_|GPIO_|USART_|SPI_|I2C_|DMA_|FLASH_|SysTick_)/;
const RT_GROUP_KEY = "kdock_rt_groups_v1";

function rtDefaultGroups() {
  return [
    {
      id: "chip-hal", name: rtZh("STM32 HAL / CMSIS", "STM32 HAL / CMSIS"),
      mode: "regex", pattern: "^(HAL_|__NVIC_|NVIC_|DMA_|RCC|SPI_|TIM_|UART_|QSPI_|GPIO_)",
      enabled: true, builtin: true,
    },
    {
      id: "c-runtime", name: rtZh("C 库 / newlib / 运行时", "C library / newlib / runtime"),
      mode: "regex", pattern: "^(__|_|mem|str|snprintf$|vsnprintf$|abort$|raise$|std$|global_stdio|sysconf$|malloc|free|realloc)",
      enabled: true, builtin: true,
    },
  ];
}

function rtLoadGroups() {
  const defaults = rtDefaultGroups();
  try {
    const parsed = JSON.parse(localStorage.getItem(RT_GROUP_KEY) || "[]");
    if (!Array.isArray(parsed)) return defaults;
    const saved = new Map(parsed.filter((g) => g && g.id && g.name && g.pattern).map((g) => [g.id, g]));
    for (const base of defaults) {
      const old = saved.get(base.id);
      if (old) Object.assign(base, {
        name: String(old.name || base.name),
        mode: String(old.mode || base.mode),
        pattern: String(old.pattern || base.pattern),
        enabled: old.enabled !== false,
      });
    }
    const custom = parsed
      .filter((g) => g && g.id && !defaults.some((d) => d.id === g.id))
      .map((g) => ({
        id: String(g.id), name: String(g.name), mode: String(g.mode || "prefix"),
        pattern: String(g.pattern), enabled: g.enabled !== false, builtin: false,
      }));
    return [...defaults, ...custom];
  } catch (_) {
    return defaults;
  }
}

function rtSaveGroups() {
  try {
    localStorage.setItem(RT_GROUP_KEY, JSON.stringify(rtGroups.map((g) => ({
      id: g.id, name: g.name, mode: g.mode, pattern: g.pattern,
      enabled: g.enabled !== false, builtin: !!g.builtin,
    }))));
  } catch (_) {}
}

function rtMatchesGroup(node, group) {
  if (!node || !group || !group.pattern) return false;
  const name = String(node.name || "");
  try {
    if (group.mode === "prefix") return name.startsWith(group.pattern);
    if (group.mode === "contains") return name.includes(group.pattern);
    if (group.mode === "regex") return new RegExp(group.pattern).test(name);
    if (group.mode === "manual") {
      const names = group.pattern.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      return names.includes(name.toLowerCase());
    }
    if (group.mode === "addr") {
      const [from, to] = group.pattern.split("-").map((s) => parseInt(s.trim().replace(/^0x/i, ""), 16));
      const value = parseInt(String(node.addr || "").replace(/^0x/i, ""), 16);
      return Number.isFinite(from) && Number.isFinite(to) && value >= from && value <= to;
    }
  } catch (_) {
    return false;
  }
  return false;
}

function rtGroupForNode(node) {
  return rtGroups.find((g) => g.enabled !== false && rtMatchesGroup(node, g)) || null;
}

rtGroups = rtLoadGroups();

function rtEl(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
let rtLayoutCtrl = null;
let rtLogHasError = false;
let rtAnalyzedOnce = false;
const rtRunGuard = createRuntimeRunGuard();

export function isRuntimeImeComposing(event) {
  return Boolean(event && (event.isComposing || event.keyCode === 229));
}

export function describeRuntimeRunButton({ running = false, stopping = false, hasFile = false, english = false }) {
  const pick = (zh, en) => (english ? en : zh);
  if (running) {
    return {
      action: "stop",
      disabled: Boolean(stopping),
      danger: true,
      label: stopping ? pick("正在停止…", "Stopping…") : pick("停止分析", "Stop analysis"),
    };
  }
  return {
    action: "analyze",
    disabled: !hasFile,
    danger: false,
    label: pick("分析", "Analyze"),
  };
}

export function normalizeRuntimeScope(scope) {
  return scope === "chain" ? "all" : (scope || "all");
}

export function shouldClearRuntimeGraphOnFailure({ displayedCacheKey = "", targetCacheKey = "" } = {}) {
  return Boolean(displayedCacheKey) && String(displayedCacheKey) !== String(targetCacheKey || "");
}

export function canRestoreRuntimeReadyState({
  hasData = false,
  displayedCacheKey = "",
  currentCacheKey = "",
  lastReadySecs = "",
  running = false,
  stateKind = "",
} = {}) {
  if (running) return false;
  if (stateKind && stateKind !== "ready") return false;
  return Boolean(
    hasData
    && lastReadySecs
    && displayedCacheKey
    && String(displayedCacheKey) === String(currentCacheKey || ""),
  );
}

export function buildRuntimeTargetSnapshot({
  file = "",
  root = "",
  scope = "all",
  blobBase = "",
  blobArch = "",
  blobEntry = "",
  vectorBase = "",
} = {}) {
  const normFile = String(file || "");
  const normRoot = String(root || "");
  const relPath = !normFile
    ? ""
    : !normRoot
      ? normFile.replace(/^.*[\\/]/, "")
      : normFile.slice(normRoot.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
  const isBin = /\.bin$/i.test(normFile);
  const isHex = /\.hex$/i.test(normFile);
  const kind = isBin ? "bin" : isHex ? "hex" : "elf";
  const requestScope = normalizeRuntimeScope(scope);
  const trimmedBase = isBin ? String(blobBase || "").trim() : "";
  const rawArch = isBin || isHex ? String(blobArch || "").trim() : "";
  const effectiveArch = isBin ? (rawArch || "ARMCortexM") : rawArch;
  const trimmedEntry = isBin || isHex ? String(blobEntry || "").trim() : "";
  const trimmedVector = isBin ? String(vectorBase || "").trim() : "";
  const cacheKey = isBin || isHex
    ? [normFile, trimmedBase, rawArch, trimmedEntry, trimmedVector].join("|")
    : normFile;
  return Object.freeze({
    root: normRoot,
    file: normFile,
    relPath,
    kind,
    isBin,
    scope: requestScope,
    cacheKey,
    blobBase: trimmedBase,
    blobArch: effectiveArch,
    blobEntry: trimmedEntry,
    vectorBase: trimmedVector,
  });
}

/**
 * Pure state-transition guard for Runtime Graph start & stop lifecycle:
 * - Binds every run to a monotonic `runId` and an immutable target snapshot frozen
 *   BEFORE awaiting `rtRefreshAnalyzer()`.
 * - Guards file picking (`canPickFile`), result writes (`canApplyResult`), and stop
 *   failure recovery (`failStop`) by `runId` so stale callbacks or results from Run A
 *   never corrupt Run B or a newly selected target.
 * - Ignores only the 2nd click of the same rapid double-click gesture on `#rt-run`
 *   without blocking explicit single-click cancellation during analyzer probing.
 */
export function createRuntimeRunGuard({ now = () => Date.now(), doubleClickStopGuardMs = 250 } = {}) {
  let nextRunId = 0;
  let running = false;
  let stopping = false;
  let stopRequested = false;
  let activeRun = null;

  const currentRunId = () => (activeRun ? activeRun.runId : 0);

  return {
    state: () => ({
      running,
      stopping,
      stopRequested,
      runId: currentRunId(),
      snapshot: activeRun ? activeRun.snapshot : null,
    }),
    canPickFile: () => !running,
    tryBeginStart(snapshot = {}, { triggeredByRunButton = false, nowMs = now() } = {}) {
      if (running) return null;
      nextRunId += 1;
      const frozenSnapshot = Object.isFrozen(snapshot) ? snapshot : Object.freeze({ ...snapshot });
      activeRun = Object.freeze({
        runId: nextRunId,
        startedAt: nowMs,
        triggeredByRunButton: Boolean(triggeredByRunButton),
        snapshot: frozenSnapshot,
      });
      running = true;
      stopping = false;
      stopRequested = false;
      return activeRun;
    },
    isCurrentRun(runId) {
      return running && activeRun !== null && activeRun.runId === runId;
    },
    canApplyResult(runId, currentCacheKey, currentScope) {
      if (!running || activeRun === null || activeRun.runId !== runId || stopRequested) {
        return false;
      }
      if (currentCacheKey !== undefined && activeRun.snapshot.cacheKey !== undefined) {
        if (activeRun.snapshot.cacheKey !== currentCacheKey) return false;
      }
      if (currentScope !== undefined && activeRun.snapshot.scope !== undefined) {
        if (activeRun.snapshot.scope !== normalizeRuntimeScope(currentScope)) return false;
      }
      return true;
    },
    tryBeginStop({ runId = null, isDoubleClickSecond = false, nowMs = now() } = {}) {
      if (!running || stopping || activeRun === null) return null;
      if (runId != null && activeRun.runId !== runId) return null;
      if (
        isDoubleClickSecond
        && activeRun.triggeredByRunButton
        && (nowMs - activeRun.startedAt) < doubleClickStopGuardMs
      ) {
        return null;
      }
      stopping = true;
      stopRequested = true;
      return activeRun.runId;
    },
    failStop(runId) {
      if (activeRun !== null && activeRun.runId === runId) {
        stopping = false;
        stopRequested = false;
        return { applied: true, running, stopping, stopRequested, runId: activeRun.runId };
      }
      return { applied: false, running, stopping, stopRequested, runId: currentRunId() };
    },
    finishRun(runId) {
      if (activeRun !== null && activeRun.runId === runId) {
        running = false;
        stopping = false;
        stopRequested = false;
        activeRun = null;
        return true;
      }
      return false;
    },
  };
}

function rtLog(text, kind) {
  const box = $("rt-log");
  if (!box) return;
  const line = rtEl("div", "l" + (kind ? " " + kind : ""));
  const raw = `[${new Date().toLocaleTimeString()}] ${text}`;
  line.dataset.zh = raw;
  line.textContent = raw;
  box.appendChild(line);
  while (box.children.length > 500) box.firstChild.remove();
  rtLogCount();
  box.scrollTop = box.scrollHeight;
  if (kind === "err") {
    rtLogHasError = true;
    rtLayoutCtrl?.refresh();
  }
  if (document.documentElement.dataset.lang === "en") rtRelocalizeLogs();
}
function rtRelocalizeLogs() {
  const box = $("rt-log");
  if (!box) return;
  for (const line of box.children) {
    if (!line.dataset.zh) {
      const prefix = String(line.textContent || "").match(/^\[[^\]]*\]\s*/)?.[0] || "";
      line.dataset.zh = String(line.textContent || "");
      if (!prefix) continue;
    }
    const original = String(line.dataset.zh);
    const body = original.replace(/^\[[^\]]*\]\s*/, "");
    const shown = document.documentElement.dataset.lang === "en" && window.kdockTranslateText
      ? window.kdockTranslateText(body)
      : body;
    const leadEnd = original.indexOf(body);
    line.textContent = leadEnd >= 0 ? original.slice(0, leadEnd) + String(shown) + original.slice(leadEnd + body.length) : original;
  }
}
window.__rtRelocalizeLogs = rtRelocalizeLogs;
window.__rtLog = rtLog;
// 首次构造时语言可能还在切换；日志行保存原文，后续切语言/render 时能统一重放。
function rtClearStaticLangAttrs(el) {
  if (!el || !el.dataset) return;
  delete el.dataset.en;
  delete el.dataset.zhText;
  delete el.dataset.zhHtml;
}

function rtSetState(text, kind) {
  const e = $("rt-state");
  if (!e) return;
  rtClearStaticLangAttrs(e);
  e.textContent = text;
  e.className = "dot" + (kind ? " " + kind : "");
}
function rtIsLib(name) { return RT_LIB_RE.test(name || "") || RT_HAL_RE.test(name || ""); }
function rtAddrNode(addr) { return rtData && (rtData.nodes || []).find((n) => n.addr === addr); }
function rtShortAddr(a) { return a ? "0x" + String(a).replace(/^0x/i, "") : ""; }

async function rtRefreshAnalyzer() {
  try {
    const s = await invoke("runtime_analyzer_status");
    const el = $("rt-side-analyzer");
    if (el) {
      el.textContent = s.installed
        ? rtZh("便携分析器已就绪", "Portable analyzer ready")
        : rtZh("未安装（去环境配置准备）", "Not installed (prepare in Environment setup)");
      el.className = "rtbadge " + (s.installed ? "ok" : "off");
      el.title = s.path || "";
    }
    return s;
  } catch (e) {
    const el = $("rt-side-analyzer");
    if (el) { el.textContent = rtZh("检测失败", "Detection failed"); el.className = "rtbadge bad"; }
    return null;
  }
}

async function rtPickFile() {
  if (!rtRunGuard.canPickFile()) return;
  try {
    const p = await dlgOpen({
      multiple: false,
      directory: false,
      title: rtZh("选择固件", "Select firmware"),
      filters: [{ name: rtZh("固件", "Firmware"), extensions: ["elf", "bin", "axf", "out", "hex"] }],
    });
    // Reject late dialog results if an analysis started while the picker was open.
    if (!rtRunGuard.canPickFile()) return;
    if (!p) return;
    const path = typeof p === "string" ? p : p.path;
    if (!path) return;
    const chosen = path.replace(/\//g, "\\");
    if (chosen !== rtFile && $("rt-hex-arch")) {
      $("rt-hex-arch").value = "";
      $("rt-hex-entry").value = "";
    }
    rtFile = chosen;
    rtRoot = rtFile.replace(/[\\/][^\\/]*$/, "");
    localStorage.setItem("kdock_rt_last_file", rtFile);
    // Keep the previously rendered graph visible while analyzing the new file so
    // `.is-analyzing` and `#rt-analyzing-scrim` stay active during pending `runtime_analyze`.
    rtInvalidateCacheOnly();
    rtSetFileName();
    rtLog(rtZh("已选择 ", "Selected ") + rtFile);
    await rtAnalyze();
  } catch (e) { rtLog(rtZh("选择固件失败：", "Failed to select firmware: ") + String(e), "err"); }
}
function rtSyncAnalyzingScrim(running, snap) {
  const cv = $("rt-canvas");
  if (!cv) return;
  const hasOldGraph = rtNodes.length > 0 || Boolean($("rt-nodes")?.childElementCount);
  const active = Boolean(running && hasOldGraph);
  cv.classList.toggle("is-analyzing", active);
  let scrim = $("rt-analyzing-scrim");
  if (!scrim && active) {
    scrim = rtEl("div", "rt-analyzing-scrim");
    scrim.id = "rt-analyzing-scrim";
    scrim.setAttribute("role", "status");
    scrim.setAttribute("aria-live", "polite");
    cv.appendChild(scrim);
  }
  if (!scrim) return;
  scrim.hidden = !active;
  if (active) {
    const base = snap?.file ? snap.file.replace(/^.*[\\/]/, "") : (rtFile ? rtFile.replace(/^.*[\\/]/, "") : "");
    scrim.textContent = base
      ? rtZh(`正在分析 ${base}（当前显示旧图）…`, `Analyzing ${base} (previous graph shown)…`)
      : rtZh("正在分析新目标（当前显示旧图）…", "Analyzing new target (previous graph shown)…");
  }
}

function rtSyncButtons() {
  const runBtn = $("rt-run");
  const { running, stopping, snapshot } = rtRunGuard.state();
  rtRunning = running;
  for (const id of ["rt-file", "rt-empty-pick", "rt-scope", "rt-scope-side"]) {
    if ($(id)) $(id).disabled = running;
  }
  rtSyncAnalyzingScrim(running, snapshot);
  if (runBtn) {
    const english = document.documentElement.dataset.lang === "en";
    const desc = describeRuntimeRunButton({
      running,
      stopping,
      hasFile: Boolean(rtFile),
      english,
    });
    runBtn.disabled = desc.disabled;
    runBtn.textContent = desc.label;
    runBtn.classList.toggle("danger", desc.danger);
    runBtn.classList.toggle("primary", !desc.danger);
    runBtn.dataset.action = desc.action;
  }
  const hasGraph = !!(rtData && rtNodes.length);
  $("rt-chain-section").hidden = !rtData;
  $("rt-display").hidden = !rtFile;
  if (!rtSel) $("rt-selected").hidden = true;
  for (const id of ["rt-tidy", "rt-fit", "rt-expand", "rt-collapse"]) {
    if ($(id)) $(id).disabled = !hasGraph;
  }
}

async function rtStopAnalyze(ev) {
  const stopRunId = rtRunGuard.tryBeginStop({
    isDoubleClickSecond: Boolean(ev && ev.detail >= 2),
  });
  if (!stopRunId) return;
  rtSyncButtons();
  rtApplyStatusKind("stopping");
  rtLog(rtZh("正在请求停止运行结构分析…", "Requesting stop for runtime graph analysis…"));
  try {
    await invoke("runtime_stop");
  } catch (e) {
    const errText = String(e && e.message ? e.message : e);
    const stopRes = rtRunGuard.failStop(stopRunId);
    if (!stopRes.applied) return;
    rtLog(rtZh("停止分析失败：", "Failed to stop analysis: ") + errText, "err");
    toast(rtZh("停止分析失败：", "Failed to stop analysis: ") + errText);
    if (rtRunGuard.isCurrentRun(stopRunId)) {
      rtApplyStatusKind("analyzing");
    }
    rtSyncButtons();
  }
}

function rtSetFileName() {
  const base = rtFile ? rtFile.replace(/^.*[\\/]/, "") : "";
  const fileEl = $("rt-file-name");
  if (fileEl) {
    rtClearStaticLangAttrs(fileEl);
    fileEl.textContent = base || rtZh("还没有选择固件", "No firmware selected");
  }
  const sideEl = $("rt-side-name");
  if (sideEl) {
    rtClearStaticLangAttrs(sideEl);
    sideEl.textContent = base || rtZh("未选择固件", "No firmware selected");
  }
  const isBin = /\.bin$/i.test(base);
  $("rt-file-card").hidden = !base;
  $("rt-file-card").title = rtFile || "";
  $("rt-side-path").textContent = rtRoot || "";
  $("rt-bin-box").hidden = !isBin;
  $("rt-bin-box").open = isBin;
  const isHex = /\.hex$/i.test(base);
  if ($("rt-hex-box")) {
    $("rt-hex-box").hidden = !isHex;
    $("rt-hex-box").open = isHex;
  }
  if (isBin || isHex) {
    $("rt-target").open = true;
    rtLayoutCtrl?.openTab?.("advanced", { auto: false });
  }
  document.querySelector(".rtelfhelp").hidden = isBin || isHex;
  rtSyncButtons();
}

function rtStatsText(visible, total, totalCalls) {
  if (rtScope() === "all") {
    const calls = totalCalls == null ? "" : rtZh(` · ${totalCalls} 调用边`, ` · ${totalCalls} calls`);
    return rtZh(`${visible} / ${total} 函数 · 全固件${calls}`, `${visible} / ${total} functions · full firmware${calls}`);
  }
  if (rtScope() === "chain") {
    const dir = rtChainDir() === "up" ? rtZh("向上", "upstream")
      : rtChainDir() === "both" ? rtZh("双向", "bidirectional") : rtZh("向下", "downstream");
    return rtZh(`${visible} 函数 · ${dir}链路 · ${rtChainDepthLabel()}`,
      `${visible} functions · ${dir} chain · ${rtChainDepthLabel()}`);
  }
  return rtZh(`${visible} 函数 · main 运行链`, `${visible} functions · main runtime chain`);
}

function rtCaptureRunSnapshot() {
  const prefix = /\.hex$/i.test(rtFile || "") ? "rt-hex-" : "rt-bin-";
  return buildRuntimeTargetSnapshot({
    file: rtFile || "",
    root: rtRoot || "",
    scope: rtScope(),
    blobBase: ($("rt-bin-base") && $("rt-bin-base").value) || "",
    blobArch: $(prefix+"arch")?.value || "",
    blobEntry: $(prefix+"entry")?.value || "",
    vectorBase: ($("rt-vector-base") && $("rt-vector-base").value) || "",
  });
}

function rtCurrentCacheKey() {
  return rtCaptureRunSnapshot().cacheKey;
}
function rtApplyStatusKind(kind, secs = "") {
  rtStateKind = kind;
  if (kind === "ready") {
    rtLastReadySecs = secs;
    rtSetState(rtZh(`就绪 · ${secs}s`, `Ready · ${secs}s`), "ok");
  } else if (kind === "analyzing") {
    rtSetState(rtZh("分析中…", "Analyzing…"), "run");
  } else if (kind === "stopping") {
    rtSetState(rtZh("正在停止…", "Stopping…"), "run");
  } else if (kind === "stopped") {
    rtLastReadySecs = "";
    rtSetState(rtZh("已停止", "Stopped"), "");
  } else if (kind === "failed") {
    rtLastReadySecs = "";
    rtSetState(rtZh("分析失败", "Analysis failed"), "bad");
  } else if (kind === "missing") {
    rtLastReadySecs = "";
    rtSetState(rtZh("分析器未安装", "Analyzer not installed"), "bad");
  } else {
    rtLastReadySecs = "";
    rtSetState(rtZh("未分析", "Not analyzed"), "");
  }
}
function rtInvalidateCacheOnly() {
  const nextKey = rtCurrentCacheKey();
  if (nextKey !== rtCacheKeyValue || nextKey !== rtDisplayedCacheKey) {
    rtLastReadySecs = "";
  }
  rtCacheKeyValue = nextKey;
  rtDataCache = { all: null, runtime: null };
}
function rtResetGraphViewState() {
  if ($("rt-selected")) $("rt-selected").open = false;
  rtPosCache.clear();
  rtLevelGuides = [];
  rtSel = null;
  rtSelection = new Set();
  rtChainAddr = "";
  rtChainAddrs = [];
  rtCollapsed.clear();
  rtSkeletonOpen.clear();
  rtSkeletonClosed.clear();
  rtFocusSets = { up: new Set(), down: new Set() };
  rtRtosEntries = new Map();
  rtSearchHits = [];
  rtSearchIndex = -1;
  if ($("rt-search-results")) $("rt-search-results").hidden = true;
}
function rtClearDisplayedGraph() {
  rtResetGraphViewState();
  rtDisplayedCacheKey = "";
  rtData = null;
  rtNodes = [];
  rtEdges = [];
  rtRender();
}
function rtHandleIncompleteTarget(targetCacheKey) {
  rtLastReadySecs = "";
  if (shouldClearRuntimeGraphOnFailure({
    displayedCacheKey: rtDisplayedCacheKey,
    targetCacheKey,
  })) {
    rtClearDisplayedGraph();
  } else if (!rtData) {
    rtNodes = [];
    rtEdges = [];
    rtRender();
  }
}
function rtResetDataCache() {
  rtInvalidateCacheOnly();
  rtResetGraphViewState();
  rtDisplayedCacheKey = "";
  rtLastReadySecs = "";
  rtData = null;
  rtNodes = [];
  rtEdges = [];
}
function rtCachedData(scope) {
  if (rtCurrentCacheKey() !== rtCacheKeyValue) rtInvalidateCacheOnly();
  return rtDataCache[scope] || null;
}
function rtStoreData(scope, data, expectedCacheKey) {
  const currentKey = rtCurrentCacheKey();
  if (expectedCacheKey != null && currentKey !== expectedCacheKey) return false;
  if (currentKey !== rtCacheKeyValue) rtInvalidateCacheOnly();
  rtDataCache[scope] = data;
  return true;
}

async function rtAnalyze(opts = {}) {
  if (!rtFile) return rtPickFile();
  // Lock running state & freeze target snapshot BEFORE awaiting rtRefreshAnalyzer()
  // so rapid double-clicks or mid-flight target switches cannot mix paths or race runs.
  const snap = rtCaptureRunSnapshot();
  const run = rtRunGuard.tryBeginStart(snap, {
    triggeredByRunButton: Boolean(opts && opts.triggeredByRunButton),
  });
  if (!run) return;
  const { runId } = run;
  rtRunning = true;
  rtAnalyzedOnce = true;
  rtLayoutCtrl?.refresh();
  rtApplyStatusKind("analyzing");
  rtSyncButtons();
  const t0 = performance.now();
  try {
    const status = await rtRefreshAnalyzer();
    if (!rtRunGuard.isCurrentRun(runId)) return;
    if (!status || !status.installed) {
      rtHandleIncompleteTarget(snap.cacheKey);
      rtApplyStatusKind("missing");
      rtLog(rtZh(
        "未找到便携分析器。到「环境配置 → 固件运行结构分析器」点「一键准备」。",
        "Portable analyzer not found. Open Environment setup → Firmware runtime analyzer and prepare it.",
      ), "err");
      return;
    }
    if (rtRunGuard.state().stopRequested) {
      rtHandleIncompleteTarget(snap.cacheKey);
      rtApplyStatusKind("stopped");
      rtLog(rtZh("已停止运行结构分析", "Stopped runtime graph analysis"));
      return;
    }
    if (!rtRunGuard.canApplyResult(runId, rtCurrentCacheKey(), rtScope())) {
      rtHandleIncompleteTarget(rtCurrentCacheKey());
      rtApplyStatusKind("idle");
      return;
    }
    rtLog(rtZh(
      `开始分析 ${snap.relPath || snap.file}（首次加载分析器可能需要 120 秒，可随时停止）…`,
      `Analyzing ${snap.relPath || snap.file} (first start may take up to 120 seconds, stop at any time)…`,
    ));
    if (snap.isBin && !snap.blobBase) {
      throw new Error(rtZh("BIN 需要填写基址（例如 0x08000000）", "BIN requires a base address (for example 0x08000000)"));
    }
    // 链路模式需要完整调用图；先取全固件数据，再在本地裁出单条链路。
    const data = await invoke("runtime_analyze", {
      root: snap.root,
      filepath: snap.relPath,
      scope: snap.scope,
      blobBase: snap.blobBase,
      blobArch: snap.blobArch,
      blobEntry: snap.blobEntry,
      vectorBase: snap.vectorBase,
    });
    if (!rtRunGuard.canApplyResult(runId, rtCurrentCacheKey(), rtScope())) {
      if (rtRunGuard.isCurrentRun(runId)) {
        if (rtRunGuard.state().stopRequested) {
          rtHandleIncompleteTarget(snap.cacheKey);
          rtApplyStatusKind("stopped");
          rtLog(rtZh("已停止运行结构分析", "Stopped runtime graph analysis"));
        } else {
          rtHandleIncompleteTarget(rtCurrentCacheKey());
          rtApplyStatusKind("idle");
        }
      }
      return;
    }
    if (!rtStoreData(snap.scope, data, snap.cacheKey)) return;
    if (rtDisplayedCacheKey && rtDisplayedCacheKey !== snap.cacheKey) {
      rtResetGraphViewState();
    }
    rtDisplayedCacheKey = snap.cacheKey;
    rtData = data;
    rtSel = null;
    rtSelection = new Set();
    rtCollapsed.clear();
    rtApplyFilterDefaults();
    rtBuildGraph();
    rtRender();
    rtFocusRoot();
    const root = rtDefaultRootNode();
    const chainRoots = rtScope() === "chain" ? rtChainRoots().filter(byAddrHas) : [];
    const selectedRoots = chainRoots.length ? chainRoots : root ? [root.addr] : [];
    if (selectedRoots.length) {
      rtSetSelection(selectedRoots, selectedRoots[0]);
      rtRefreshSelection(rtNodes.find((n) => n.addr === selectedRoots[0]) || rtAddrNode(selectedRoots[0]), { preserveTab: snap.kind === "hex" });
      rtRender();
      rtRenderEdges();
    }
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    const nodes = (rtNodes || []).filter((n) => !n.group).length;
    const irq = (data.interrupts || []).length;
    rtApplyStatusKind("ready", secs);
    const total = data.totalFunctions || (data.nodes || []).length;
    const mode = rtScope() === "all" ? rtZh("全固件", "full firmware")
      : rtScope() === "chain" ? rtZh("调用链路", "call chain") : rtZh("main 运行链", "main runtime chain");
    rtLog(rtZh(
      `分析完成（${mode}）：显示 ${nodes} / ${total} 个函数，${irq} 个中断，用时 ${secs}s`,
      `Analysis complete (${mode}): ${nodes} / ${total} functions, ${irq} interrupts, ${secs}s`,
    ), "ok");
    if (!rtNodes.length) {
      rtBuildGraph();
      rtRender();
      if (!rtNodes.length) throw new Error(rtZh("分析已返回，但没有可显示的函数节点", "Analysis returned no displayable function nodes"));
    }
  } catch (e) {
    if (!rtRunGuard.isCurrentRun(runId)) return;
    if (!rtRunGuard.state().stopRequested && rtCurrentCacheKey() !== snap.cacheKey) {
      rtHandleIncompleteTarget(rtCurrentCacheKey());
      rtApplyStatusKind("idle");
      return;
    }
    // Keep same-target graph visible on refresh failure, but NEVER leave a
    // different target's stale graph (e.g., A) rendered under B's title after B stops/fails.
    rtHandleIncompleteTarget(snap.cacheKey);
    if (rtRunGuard.state().stopRequested) {
      rtApplyStatusKind("stopped");
      rtLog(rtZh("已停止运行结构分析", "Stopped runtime graph analysis"));
    } else {
      rtApplyStatusKind("failed");
      const detail = String(e?.message || e);
      const message = /\.hex$/i.test(snap.file) && /(?:traceback|http\s*422|^[\[{]|[A-Z]:[\\/]|<html)/i.test(detail)
        ? rtZh("无法分析 HEX，请确认校验和、入口和目标架构，或改用同一固件的 ELF/AXF。","Cannot analyze HEX. Check checksums, entry point and target architecture, or use the matching ELF/AXF.")
        : detail;
      rtLog(rtZh("分析失败：", "Analysis failed: ") + message, "err");
      toast(rtZh("运行结构分析失败：", "Runtime graph analysis failed: ") + message);
    }
  } finally {
    if (rtRunGuard.finishRun(runId)) {
      rtRunning = false;
      rtSyncButtons();
    }
  }
}

function rtScope() {
  const el = $("rt-scope");
  return (el && el.value) || "all";
}
function rtChainDir() {
  return ($("rt-chain-dir") && $("rt-chain-dir").value) || "down";
}
function rtChainDepth() {
  const raw = Number(($("rt-chain-depth") && $("rt-chain-depth").value) || "2");
  return Number.isFinite(raw) ? raw : 2;
}
function rtChainDepthLabel() {
  const d = rtChainDepth();
  return d < 0 ? rtZh("全部深度", "all depths") : rtZh(`${d} 层`, `${d} levels`);
}
function rtHasFullData() {
  return !!(rtData && (rtData.totalFunctions || rtData.entryName === "FULL FIRMWARE"));
}
function rtShowScopeData(data) {
  rtData = data;
  rtSel = null;
  rtSelection = new Set();
  rtApplyFilterDefaults();
  rtBuildGraph();
  rtRender();
  rtFocusRoot();
  const root = rtDefaultRootNode();
  if (root) {
    rtSetSelection([root.addr], root.addr);
    rtRefreshSelection(root);
    rtRender();
    rtRenderEdges();
  }
}
function rtSwitchScope(value) {
  if ($("rt-scope")) $("rt-scope").value = value;
  if ($("rt-scope-side")) $("rt-scope-side").value = value;
  if (value !== "chain") {
    rtChainAddr = "";
    rtChainAddrs = [];
    rtSelection = new Set();
  }
  rtSyncScope();
  const needed = value === "chain" ? "all" : value;
  const cached = rtCachedData(needed);
  if (cached) {
    rtShowScopeData(cached);
    const label = value === "all" ? rtZh("全固件函数", "full firmware")
      : value === "runtime" ? rtZh("main 运行链", "main runtime chain") : rtZh("函数调用链路", "call chain");
    rtLog(rtZh(`切换到${label}（使用本地缓存，无需重新分析）`,
      `Switched to ${label} (using local cache, no re-analysis needed)`));
    return;
  }
  if (rtFile) rtAnalyze();
}
function rtChainRoots() {
  if (!rtData) return [];
  const has = (addr) => !!addr && (rtData.nodes || []).some((n) => n.addr === addr);
  const configured = rtChainAddrs.filter(has);
  if (configured.length) return configured;
  const selected = [...rtSelection].filter(has);
  if (selected.length) return selected;
  if (has(rtSel) && rtSel !== "__kdock_lib__") return [rtSel];
  if (has(rtData.entry)) return [rtData.entry];
  const main = (rtData.nodes || []).find((n) => n.name === "main");
  return [main ? main.addr : ((rtData.nodes || [])[0] || {}).addr || ""].filter(Boolean);
}
function rtChainRoot() {
  return rtChainRoots()[0] || "";
}
function rtIsChainRoot(addr) {
  return rtScope() === "chain" && rtChainRoots().includes(addr);
}
function rtDefaultRootNode() {
  if (!rtNodes.length) return null;
  const chain = rtScope() === "chain";
  const wanted = chain ? rtChainRoot() : rtData && rtData.entry;
  return rtNodes.find((n) => n.addr === wanted) || rtNodes.find((n) => n.name === "main") || rtNodes[0];
}
function rtChainRootLabel() {
  const roots = rtChainRoots();
  const node = rtData && rtAddrNode(roots[0]);
  if (!node) return rtZh("未选择", "not selected");
  return roots.length > 1
    ? `${node.name} + ${roots.length - 1} · 0x${node.addr}`
    : `${node.name} · 0x${node.addr}`;
}
function rtSyncScope() {
  const main = rtScope() === "runtime";
  const chain = rtScope() === "chain";
  if ($("rt-main-only")) {
    $("rt-main-only").checked = main;
    $("rt-main-only").disabled = !main;
  }
  if ($("rt-show-interrupts")) $("rt-show-interrupts").disabled = !main;
  if ($("rt-scope-side")) $("rt-scope-side").value = rtScope();
  if ($("rt-chain-tools")) $("rt-chain-tools").hidden = !chain;
  $("rt-chain-current").hidden = !chain;
  $("rt-chain-back-side").hidden = rtScope() === "all";
  $("rt-chain-root-side").textContent = chain ? rtChainRootLabel() : "";
  if ($("rt-color-scope")) $("rt-color-scope").disabled = chain;
}

function rtGroupName(group) {
  if (!group) return "";
  if (group.id === "chip-hal") return rtZh("STM32 HAL / CMSIS", "STM32 HAL / CMSIS");
  if (group.id === "c-runtime") return rtZh("C 库 / newlib / 运行时", "C library / newlib / runtime");
  return group.name;
}

function rtSyncElfHelpLang() {
  const mdk = $("rt-elf-mdk");
  const cmake = $("rt-elf-cmake");
  const note = $("rt-elf-note");
  if (mdk) mdk.innerHTML = rtZh(
    'Options for Target → Output 勾选 Create Executable，并保留 Debug Information。构建后的 <code>Objects\\&lt;target&gt;.axf</code> 本身就是 ELF，可直接选择；若必须命名为 <code>.elf</code>，执行：',
    'In Options for Target → Output, enable Create Executable and keep Debug Information. The generated <code>Objects\\&lt;target&gt;.axf</code> is already an ELF and can be selected directly. To produce a <code>.elf</code> name, run:',
  );
  if (cmake) cmake.innerHTML = rtZh(
    '构建链接器和 <code>.elf</code> 目标，不要只构建 <code>.bin</code>。保留 <code>-g</code> 调试符号；可在 CMake 中设置：',
    'Build the linker/ELF target, not only <code>.bin</code>. Keep <code>-g</code> debug symbols; in CMake you can set:',
  );
  if (note) note.innerHTML = rtZh(
    '生成的 <code>app.elf</code> 需与当前烧录固件来自同一次构建。',
    'The resulting <code>app.elf</code> must come from the same build as the firmware being flashed.',
  );
}

function rtHasDownstream(addr) {
  const node = rtAddrNode(addr);
  if (!node) return false;
  const byAddr = new Set((rtData && rtData.nodes || []).map((n) => n.addr));
  return (node.calls || []).some((c) => byAddr.has(c.addr) && c.addr !== addr);
}

function rtSkeletonEnabled() {
  return rtScope() === "all" && !!($("rt-skeleton") && $("rt-skeleton").checked);
}

function rtSkeletonMainAddr() {
  const main = rtData && (rtData.nodes || []).find((n) => n.name === "main");
  return main ? main.addr : (rtData && rtData.entry) || "";
}

function rtSkeletonNodeOpen(addr) {
  if (addr === rtSkeletonMainAddr()) return !rtSkeletonClosed.has(addr);
  return rtSkeletonOpen.has(addr);
}

function rtPrimaryWorkAddr() {
  if (!rtData) return "";
  const main = rtSkeletonMainAddr();
  const byAddr = new Map((rtData.nodes || []).map((n) => [n.addr, n]));
  const root = byAddr.get(main);
  if (!root) return "";
  const candidates = [...new Set((root.calls || []).map((c) => c.addr).filter((a) => byAddr.has(a)))];
  const subtreeSize = (start) => {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const current = queue.shift();
      for (const call of byAddr.get(current)?.calls || []) {
        if (!byAddr.has(call.addr) || seen.has(call.addr)) continue;
        seen.add(call.addr);
        queue.push(call.addr);
      }
    }
    return seen.size;
  };
  let best = "";
  let bestSize = -1;
  for (const addr of candidates) {
    const size = subtreeSize(addr);
    if (size > bestSize) { best = addr; bestSize = size; }
  }
  return best;
}

function rtNodeIsCollapsed(addr) {
  if (!rtHasDownstream(addr)) return false;
  if (rtSkeletonEnabled()) return !rtSkeletonNodeOpen(addr);
  return rtCollapsed.has(addr);
}

function rtApplyCollapseDefaults() {
  rtCollapsed.clear();
  rtSkeletonOpen.clear();
  rtSkeletonClosed.clear();
  if (!rtData) return;
  const primary = rtPrimaryWorkAddr();
  if (primary) rtSkeletonOpen.add(primary);
  const collapseBuiltins = !!($("rt-hide-lib") && $("rt-hide-lib").checked);
  for (const node of rtData.nodes || []) {
    const group = rtGroupForNode(node);
    if (!group || !rtHasDownstream(node.addr)) continue;
    if (group.builtin && !collapseBuiltins) continue;
    rtCollapsed.add(node.addr);
  }
}

function rtSetLibraryCollapse(enabled) {
  if ($("rt-hide-lib")) $("rt-hide-lib").checked = enabled;
  if (!rtData) return;
  for (const node of rtData.nodes || []) {
    const group = rtGroupForNode(node);
    if (!group || !group.builtin || !rtHasDownstream(node.addr)) continue;
    if (enabled) rtCollapsed.add(node.addr);
    else rtCollapsed.delete(node.addr);
  }
}

function rtToggleBranch(addr, force) {
  if (!addr || !rtHasDownstream(addr)) return;
  const shouldCollapse = force == null ? !rtNodeIsCollapsed(addr) : !!force;
  if (rtSkeletonEnabled()) {
    if (addr === rtSkeletonMainAddr()) {
      if (shouldCollapse) rtSkeletonClosed.add(addr);
      else rtSkeletonClosed.delete(addr);
    } else if (shouldCollapse) {
      rtSkeletonOpen.delete(addr);
    } else {
      rtSkeletonOpen.add(addr);
      rtSkeletonClosed.delete(addr);
    }
  } else if (shouldCollapse) {
    rtCollapsed.add(addr);
  } else {
    rtCollapsed.delete(addr);
  }
  rtSel = addr;
  rtBuildGraph();
  rtRender();
  const selected = rtNodes.find((n) => n.addr === addr) || rtAddrNode(addr);
  if (selected) { rtRefreshSelection(selected); $("rt-selected").open = true; }
  rtRenderEdges();
}

function rtCollapseBranches() {
  if (rtSel && rtHasDownstream(rtSel)) {
    rtToggleBranch(rtSel, true);
    return;
  }
  if (rtSkeletonEnabled()) {
    rtSkeletonOpen.clear();
    rtSkeletonClosed.clear();
    rtBuildGraph();
    rtRender();
    rtFocusRoot();
    return;
  }
  for (const n of rtNodes) if (rtHasDownstream(n.addr)) rtCollapsed.add(n.addr);
  rtBuildGraph();
  rtRender();
  rtFocusRoot();
}

function rtExpandEverything() {
  rtCollapsed.clear();
  rtSkeletonOpen.clear();
  rtSkeletonClosed.clear();
  if ($("rt-skeleton")) $("rt-skeleton").checked = false;
  if ($("rt-app-only")) $("rt-app-only").checked = false;
  if ($("rt-hide-lib")) $("rt-hide-lib").checked = false;
  if (rtData) {
    rtBuildGraph();
    rtRender();
    rtFit();
  }
}

function rtOpenGroupEditor(id) {
  const editor = $("rt-group-editor");
  if (!editor) return;
  rtGroupEditId = id || null;
  const group = rtGroups.find((g) => g.id === id) || null;
  $("rt-group-name").value = group ? group.name : "";
  $("rt-group-mode").value = group ? group.mode : "prefix";
  $("rt-group-pattern").value = group ? group.pattern : "";
  const del = $("rt-group-delete");
  if (del) del.textContent = group && group.builtin ? rtZh("恢复默认", "Reset") : rtZh("删除", "Delete");
  editor.hidden = false;
  $("rt-group-name").focus();
}

function rtCloseGroupEditor() {
  rtGroupEditId = null;
  if ($("rt-group-editor")) $("rt-group-editor").hidden = true;
}

function rtSaveGroupEditor() {
  const name = ($("rt-group-name").value || "").trim();
  const mode = ($("rt-group-mode").value || "prefix").trim();
  const pattern = ($("rt-group-pattern").value || "").trim();
  if (!name || !pattern) return toast(rtZh("分组名称和匹配规则不能为空", "Group name and pattern are required"));
  if (mode === "regex") {
    try { new RegExp(pattern); } catch (_) { return toast(rtZh("正则表达式无效", "Invalid regular expression")); }
  }
  let group = rtGroups.find((g) => g.id === rtGroupEditId);
  if (!group) {
    group = { id: "custom-" + Date.now().toString(36), builtin: false };
    rtGroups.push(group);
  }
  Object.assign(group, { name, mode, pattern, enabled: true });
  rtSaveGroups();
  rtCloseGroupEditor();
  rtApplyCollapseDefaults();
  rtRenderGroups();
  if (rtData) { rtBuildGraph(); rtRender(); rtFocusRoot(); }
}

function rtDeleteGroupEditor() {
  const group = rtGroups.find((g) => g.id === rtGroupEditId);
  if (!group) return rtCloseGroupEditor();
  if (group.builtin) {
    const reset = rtDefaultGroups().find((g) => g.id === group.id);
    if (reset) Object.assign(group, reset);
  } else {
    rtGroups = rtGroups.filter((g) => g !== group);
  }
  rtSaveGroups();
  rtCloseGroupEditor();
  rtApplyCollapseDefaults();
  rtRenderGroups();
  if (rtData) { rtBuildGraph(); rtRender(); rtFocusRoot(); }
}

function rtRenderGroups() {
  const box = $("rt-groups");
  if (!box) return;
  box.textContent = "";
  const nodes = rtData && rtData.nodes ? rtData.nodes : [];
  for (const group of rtGroups) {
    const row = rtEl("div", "rtgroupline");
    const label = rtEl("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = group.enabled !== false;
    cb.title = rtZh("启用后匹配的函数会默认收起下游分支", "Matched functions start with downstream branches collapsed");
    cb.onchange = () => {
      group.enabled = cb.checked;
      rtSaveGroups();
      rtApplyCollapseDefaults();
      rtRenderGroups();
      if (rtData) { rtBuildGraph(); rtRender(); rtFocusRoot(); }
    };
    label.appendChild(cb);
    label.appendChild(rtEl("b", "", rtGroupName(group)));
    const count = nodes.filter((n) => rtMatchesGroup(n, group)).length;
    row.appendChild(label);
    row.appendChild(rtEl("span", "", String(count)));
    const edit = rtEl("button", "", "✎");
    edit.title = rtZh("编辑分组", "Edit group");
    edit.onclick = () => rtOpenGroupEditor(group.id);
    row.appendChild(edit);
    box.appendChild(row);
  }
  if (!rtGroups.length) box.appendChild(rtEl("p", "hint", rtZh("还没有折叠分组", "No collapse groups yet")));
}

function rtApplyFilterDefaults() {
  if ($("rt-hide-lib")) $("rt-hide-lib").checked = true;
  if ($("rt-skeleton")) $("rt-skeleton").checked = true;
  if ($("rt-app-only")) $("rt-app-only").checked = true;
  if ($("rt-show-interrupts")) $("rt-show-interrupts").checked = false;
  if ($("rt-layout") && !$("rt-layout").value) $("rt-layout").value = "layered";
  rtSyncScope();
  rtApplyCollapseDefaults();
  rtRenderGroups();
}

/** 从分析器 JSON 生成 KDock 自己的可见图。
 *  all=全固件；runtime=main/中断；chain=以选中函数为根、按方向与深度裁剪。 */
function rtBuildGraph() {
  rtNodes = []; rtEdges = [];
  if (!rtData) return;
  const byAddr = new Map((rtData.nodes || []).map((n) => [n.addr, n]));
  rtRtosEntries = new Map();
  for (const node of rtData.nodes || []) {
    for (const call of node.calls || []) {
      if (String(call.kind || "").startsWith("rtos-")) {
        rtRtosEntries.set(call.addr, call.kind);
      }
    }
  }
  const showIrq = !!($("rt-show-interrupts") && $("rt-show-interrupts").checked);
  const mainSet = new Set(rtData.mainReachable || []);
  const irqSet = new Set(rtData.interruptReachable || []);
  const mode = rtScope();
  const allScope = mode === "all";
  const chainScope = mode === "chain";
  const callTargets = new Map();
  const callers = new Map();
  for (const n of rtData.nodes || []) {
    const outs = (n.calls || []).map((c) => c.addr).filter((a) => byAddr.has(a));
    callTargets.set(n.addr, outs);
    for (const a of outs) {
      if (!callers.has(a)) callers.set(a, []);
      callers.get(a).push(n.addr);
    }
  }
  const kindFilter = ($("rt-filter-kind") && $("rt-filter-kind").value) || "all";
  const kindOf = (addr) => {
    if (irqSet.has(addr)) return "irq";
    const node = byAddr.get(addr);
    if (rtGroupForNode(node)) return "library";
    if ((callTargets.get(addr) || []).length === 0 && (callers.get(addr) || []).length === 0) return "isolated";
    return "business";
  };
  const allowed = (addr) => {
    if (!byAddr.has(addr)) return false;
    if (!allScope && !chainScope && !mainSet.has(addr) && !irqSet.has(addr)) return false;
    if ((chainScope || mode === "runtime") && $("rt-app-only") && $("rt-app-only").checked) {
      const node = byAddr.get(addr);
      if (!rtChainRoots().includes(addr) && rtGroupForNode(node)) return false;
    }
    return kindFilter === "all" || kindOf(addr) === kindFilter;
  };
  const visible = new Set();
  const walk = (start, reverse, depthLimit, stopAtCollapsed) => {
    if (!start || !allowed(start)) return;
    const queue = [[start, 0]];
    const seen = new Set([start]);
    while (queue.length) {
      const [addr, depth] = queue.shift();
      visible.add(addr);
      if (depthLimit >= 0 && depth >= depthLimit) continue;
      if (stopAtCollapsed && rtCollapsed.has(addr)) continue;
      for (const next of (reverse ? callers.get(addr) : callTargets.get(addr)) || []) {
        if (!allowed(next) || seen.has(next)) continue;
        seen.add(next);
        queue.push([next, depth + 1]);
      }
    }
  };
  if (chainScope) {
    const roots = rtChainRoots();
    const dir = rtChainDir();
    const depth = rtChainDepth();
    rtChainAddr = roots[0] || "";
    for (const root of roots) {
      if (dir === "up") walk(root, true, depth, false);
      else if (dir === "both") {
        walk(root, false, depth, true);
        walk(root, true, depth, false);
      } else walk(root, false, depth, true);
    }
  } else if (allScope && rtSkeletonEnabled()) {
    const allowedNodes = (rtData.nodes || []).filter((n) => allowed(n.addr));
    const allowedSet = new Set(allowedNodes.map((n) => n.addr));
    const undirected = new Map(allowedNodes.map((n) => [n.addr, new Set()]));
    for (const addr of allowedSet) {
      for (const next of callTargets.get(addr) || []) {
        if (!allowedSet.has(next)) continue;
        undirected.get(addr).add(next);
        undirected.get(next).add(addr);
      }
    }
    const seenComponents = new Set();
    const starts = [];
    const preferredMain = allowedSet.has(rtSkeletonMainAddr())
      ? rtSkeletonMainAddr()
      : allowedNodes.find((n) => n.name === "main" || n.addr === (rtData && rtData.entry))?.addr || "";
    for (const node of allowedNodes) {
      if (seenComponents.has(node.addr)) continue;
      const members = [];
      const q = [node.addr];
      seenComponents.add(node.addr);
      while (q.length) {
        const addr = q.shift();
        members.push(addr);
        for (const next of undirected.get(addr) || []) {
          if (!seenComponents.has(next)) { seenComponents.add(next); q.push(next); }
        }
      }
      if (members.includes(preferredMain)) {
        starts.push(preferredMain);
      } else {
        const roots = members.filter((addr) => (callers.get(addr) || []).filter((a) => allowedSet.has(a)).length === 0);
        const candidates = roots.length ? roots : members;
        candidates.sort((a, b) => (callTargets.get(b) || []).length - (callTargets.get(a) || []).length);
        if (candidates.length) starts.push(candidates[0]);
      }
    }
    for (const addr of rtSkeletonOpen) {
      if (allowedSet.has(addr) && !starts.includes(addr)) starts.push(addr);
    }
    for (const start of starts) {
      const q = [start];
      const seen = new Set([start]);
      while (q.length) {
        const addr = q.shift();
        visible.add(addr);
        if (!rtSkeletonNodeOpen(addr)) continue;
        for (const next of callTargets.get(addr) || []) {
          if (!allowed(next) || seen.has(next)) continue;
          seen.add(next);
          q.push(next);
        }
      }
    }
  } else if (allScope) {
    const inboundAllowed = (addr) => (callers.get(addr) || []).filter(allowed).length;
    const roots = (rtData.nodes || [])
      .map((n) => n.addr)
      .filter((addr) => allowed(addr) && inboundAllowed(addr) === 0);
    for (const root of roots) walk(root, false, -1, true);
    // Cycles and caller-only islands have no indegree-zero root. Start only
    // those components explicitly instead of flattening them into the same row.
    const blocked = new Set();
    for (const addr of rtCollapsed) {
      if (!allowed(addr)) continue;
      const q = [...(callTargets.get(addr) || [])];
      while (q.length) {
        const next = q.shift();
        if (!allowed(next) || blocked.has(next) || visible.has(next)) continue;
        blocked.add(next);
        q.push(...(callTargets.get(next) || []));
      }
    }
    for (const n of rtData.nodes || []) {
      if (allowed(n.addr) && !visible.has(n.addr) && !blocked.has(n.addr)) walk(n.addr, false, -1, true);
    }
  } else {
    walk(rtData.entry, false, -1, true);
    if (showIrq) for (const irq of rtData.interrupts || []) walk(irq.addr, false, -1, true);
  }

  const hiddenFrom = (addr) => {
    const hidden = new Set();
    const q = [...(callTargets.get(addr) || [])];
    while (q.length) {
      const next = q.shift();
      if (!allowed(next) || hidden.has(next) || visible.has(next)) continue;
      hidden.add(next);
      q.push(...(callTargets.get(next) || []));
    }
    return hidden.size;
  };
  for (const addr of visible) {
    const n = byAddr.get(addr);
    if (!n) continue;
    const pos = rtPosCache.get(addr) || { x: 0, y: 0 };
    const fallbackScope = allScope ? "function" : chainScope ? "chain" : irqSet.has(addr) && !mainSet.has(addr) ? "irq" : "main";
    const group = rtGroupForNode(n);
    const canCollapse = (callTargets.get(addr) || []).some(allowed);
    rtNodes.push({
      ...n, x: pos.x, y: pos.y,
      scope: fallbackScope,
      kind: kindOf(addr),
      groupId: group ? group.id : "",
      groupName: group ? rtGroupName(group) : "",
      collapsed: canCollapse && rtNodeIsCollapsed(addr),
      hiddenCount: canCollapse ? hiddenFrom(addr) : 0,
    });
  }
  const edgeMap = new Map();
  for (const src of visible) {
    const n = byAddr.get(src);
    for (const c of (n && n.calls) || []) {
      if (!visible.has(c.addr)) continue;
      // 同一对函数可能被调用很多次；画布上合成一条线，详情里仍保留全部调用点。
      const key = src + ">" + c.addr;
      const edge = edgeMap.get(key);
      if (edge) {
        edge.count += 1;
        if (String(c.kind || "").startsWith("rtos-")) {
          edge.kind = c.kind;
          edge.via = c.via || "";
        }
      } else {
        edgeMap.set(key, {
          from: src, to: c.addr, site: c.site, order: c.order || 0,
          mnemonic: c.mnemonic || "", kind: c.kind || "call",
          via: c.via || "", count: 1,
        });
      }
    }
  }
  rtEdges = [...edgeMap.values()];
  rtLayout(true);
  rtNodes.forEach((n) => rtPosCache.set(n.addr, { x: n.x, y: n.y }));
}

function rtLayoutLevelColumns(outgoing, incoming, roots, direction) {
  const by = new Map(rtNodes.map((n) => [n.addr, n]));
  roots = roots.filter((addr) => by.has(addr));
  if (!roots.length) return;
  const dir = direction;
  const downward = new Map(roots.map((addr) => [addr, 0]));
  const upward = new Map(roots.map((addr) => [addr, 0]));

  const relax = (map, reverse, delta) => {
    const queue = [...roots];
    const queued = new Set(queue);
    while (queue.length) {
      const addr = queue.shift();
      queued.delete(addr);
      const base = map.get(addr) || 0;
      for (const next of (reverse ? incoming.get(addr) : outgoing.get(addr)) || []) {
        if (!by.has(next)) continue;
        const candidate = base + delta;
        const old = map.get(next);
        if (old != null && (delta > 0 ? candidate >= old : candidate <= old)) continue;
        map.set(next, candidate);
        if (!queued.has(next)) { queued.add(next); queue.push(next); }
      }
    }
  };

  if (dir === "down" || dir === "both") relax(downward, false, 1);
  if (dir === "up" || dir === "both") relax(upward, true, -1);

  const depth = new Map();
  for (const node of rtNodes) {
    const down = downward.get(node.addr);
    const up = upward.get(node.addr);
    if (dir === "down") depth.set(node.addr, down ?? 0);
    else if (dir === "up") depth.set(node.addr, up ?? 0);
    else if (down == null) depth.set(node.addr, up ?? 0);
    else if (up == null) depth.set(node.addr, down);
    else depth.set(node.addr, Math.abs(up) <= Math.abs(down) ? up : down);
  }

  const groups = new Map();
  for (const node of rtNodes) {
    const level = depth.get(node.addr) || 0;
    if (!groups.has(level)) groups.set(level, []);
    groups.get(level).push(node);
  }

  const rootOrder = new Map(roots.map((addr, index) => [addr, index]));
  const rowGap = 48;
  const subColumnW = 220;
  const levelGap = 34;
  const levels = [...groups.keys()].sort((a, b) => a - b);
  const countByLevel = new Map(levels.map((level) => [level, groups.get(level).length]));
  const canvasW = ($("rt-canvas") && $("rt-canvas").clientWidth) || 1200;
  const canvasH = ($("rt-canvas") && $("rt-canvas").clientHeight) || 700;
  let rowLimit = 18;
  let bestScale = -1;
  for (let rows = 16; rows <= 40; rows++) {
    let width = Math.max(1, levels.length - 1) * levelGap;
    for (const level of levels) width += Math.ceil(countByLevel.get(level) / rows) * subColumnW;
    const height = rows * rowGap;
    const scale = Math.min((canvasW - 80) / width, (canvasH - 90) / height);
    if (scale > bestScale) {
      bestScale = scale;
      rowLimit = rows;
    }
  }

  const provisional = new Map();
  const records = [];

  const arrangeGroup = (level) => {
    const list = groups.get(level);
    list.sort((a, b) => {
      if (level === 0) {
        const ai = rootOrder.has(a.addr) ? rootOrder.get(a.addr) : 1e9;
        const bi = rootOrder.has(b.addr) ? rootOrder.get(b.addr) : 1e9;
        return ai - bi || a.name.localeCompare(b.name);
      }
      const peers = level > 0 ? incoming.get(a.addr) : outgoing.get(a.addr);
      const peersB = level > 0 ? incoming.get(b.addr) : outgoing.get(b.addr);
      const avg = (node, candidates) => {
        const values = (candidates || [])
          .filter((addr) => {
            const d = depth.get(addr);
            return level > 0 ? d != null && d < level : d != null && d > level;
          })
          .map((addr) => provisional.get(addr))
          .filter(Number.isFinite);
        return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 1e12;
      };
      return avg(a, peers) - avg(b, peersB) || a.name.localeCompare(b.name);
    });
    const columns = Math.max(1, Math.ceil(list.length / rowLimit));
    const rowsPerColumn = Math.ceil(list.length / columns);
    list.forEach((node, index) => {
      const row = index % rowsPerColumn;
      provisional.set(node.addr, row * rowGap);
    });
    records.push({ level, list, columns, rowsPerColumn });
  };

  if (groups.has(0)) arrangeGroup(0);
  for (const level of levels.filter((value) => value > 0)) arrangeGroup(level);
  for (const level of levels.filter((value) => value < 0).sort((a, b) => b - a)) arrangeGroup(level);

  let x = 54;
  const byLevel = new Map(records.map((record) => [record.level, record]));
  for (const level of levels) {
    const record = byLevel.get(level);
    record.x = x;
    x += record.columns * subColumnW + levelGap;
  }

  rtLevelGuides = records
    .sort((a, b) => a.level - b.level)
    .map(({ level, list, columns, rowsPerColumn, x: levelX }) => ({
      level,
      x: levelX,
      laneX: levelX - 14,
      laneWidth: columns * subColumnW - 12,
      y: Math.max(16, 52 + (rowLimit - rowsPerColumn) * rowGap / 2 - 34),
      laneY: Math.max(36, 52 + (rowLimit - rowsPerColumn) * rowGap / 2 - 14),
      height: rowsPerColumn * rowGap + 26,
      count: list.length,
      columns,
      alt: Math.abs(level) % 2 === 1,
    }));

  for (const record of records) {
    const { level, list, rowsPerColumn } = record;
    const top = 52 + (rowLimit - rowsPerColumn) * rowGap / 2;
    list.forEach((node, index) => {
      const column = Math.floor(index / rowsPerColumn);
      const row = index % rowsPerColumn;
      node.component = 0;
      node.depth = level;
      node.x = record.x + column * subColumnW;
      node.y = Math.round(top + row * rowGap);
    });
  }
}

function rtLayout(fresh) {
  if (!rtNodes.length) return;
  rtLevelGuides = [];
  const layered = ($("rt-layout") && $("rt-layout").value) !== "compact";
  const by = new Map(rtNodes.map((n) => [n.addr, n]));
  const outgoing = new Map(rtNodes.map((n) => [n.addr, []]));
  const incoming = new Map(rtNodes.map((n) => [n.addr, []]));
  for (const e of rtEdges) {
    if (!by.has(e.from) || !by.has(e.to)) continue;
    outgoing.get(e.from).push(e.to);
    incoming.get(e.to).push(e.from);
  }
  const depth = new Map();
  const chainMode = rtScope() === "chain";
  const chainRoot = chainMode ? rtChainRoot() : "";
  if (layered && chainMode) {
    rtLayoutLevelColumns(outgoing, incoming, rtChainRoots(), rtChainDir());
    return;
  }
  if (layered && rtScope() === "runtime") {
    const roots = [];
    if (rtData && rtData.entry && by.has(rtData.entry)) roots.push(rtData.entry);
    for (const irq of (rtData && rtData.interrupts) || []) {
      if (by.has(irq.addr)) roots.push(irq.addr);
    }
    if (!roots.length) {
      for (const node of rtNodes) if (!incoming.get(node.addr).length) roots.push(node.addr);
    }
    rtLayoutLevelColumns(outgoing, incoming, roots, "down");
    return;
  }
  if (layered && rtScope() === "all" && !rtSkeletonEnabled()) {
    const roots = rtNodes.filter((node) => !incoming.get(node.addr).length).map((node) => node.addr);
    rtLayoutLevelColumns(outgoing, incoming, roots.length ? roots : [rtNodes[0].addr], "down");
    return;
  }
  if (layered) {
    const undirected = new Map(rtNodes.map((n) => [n.addr, new Set()]));
    for (const e of rtEdges) {
      if (!by.has(e.from) || !by.has(e.to)) continue;
      undirected.get(e.from).add(e.to);
      undirected.get(e.to).add(e.from);
    }
    const seen = new Set();
    const components = [];
    for (const start of rtNodes) {
      if (seen.has(start.addr)) continue;
      const members = [];
      const queue = [start.addr];
      seen.add(start.addr);
      while (queue.length) {
        const addr = queue.shift();
        members.push(by.get(addr));
        for (const next of undirected.get(addr) || []) {
          if (!seen.has(next)) { seen.add(next); queue.push(next); }
        }
      }
      components.push(members);
    }
    // One weakly connected component is laid out as its own horizontal call
    // topology. Components are packed vertically so unrelated firmware trees
    // no longer collapse into one giant "depth 0" grid.
    components.sort((a, b) => {
      const am = a.some((n) => n.name === "main") || a.some((n) => n.addr === (rtData && rtData.entry));
      const bm = b.some((n) => n.name === "main") || b.some((n) => n.addr === (rtData && rtData.entry));
      return Number(bm) - Number(am) || b.length - a.length;
    });
    const cellW = 226, rowGap = 94, nodeH = 76, rankGap = 92, compGap = 110;
    const laidOut = [];
    components.forEach((members, componentIndex) => {
      const memberSet = new Set(members.map((n) => n.addr));
      const localIncoming = new Map(members.map((n) => [
        n.addr, (incoming.get(n.addr) || []).filter((a) => memberSet.has(a)),
      ]));
      const localOutgoing = new Map(members.map((n) => [
        n.addr, (outgoing.get(n.addr) || []).filter((a) => memberSet.has(a)),
      ]));
      const localDepth = new Map();
      const localSeen = new Set();
      const startAt = (addr) => {
        if (!addr || localSeen.has(addr)) return;
        const q = [[addr, 0]];
        localSeen.add(addr);
        while (q.length) {
          const [current, d] = q.shift();
          if (!localDepth.has(current) || d < localDepth.get(current)) localDepth.set(current, d);
          for (const next of localOutgoing.get(current) || []) {
            if (localSeen.has(next)) continue;
            localSeen.add(next);
            q.push([next, d + 1]);
          }
        }
      };
      let roots = members.filter((n) => localIncoming.get(n.addr).length === 0);
      if (chainMode && memberSet.has(chainRoot)) roots = [by.get(chainRoot)];
      if (!roots.length) {
        const preferred = members.find((n) => n.name === "main" || n.addr === (rtData && rtData.entry));
        roots = [preferred || [...members].sort((a, b) => localIncoming.get(a.addr).length - localIncoming.get(b.addr).length)[0]];
      }
      for (const root of roots) startAt(root.addr);
      for (const n of members) if (!localSeen.has(n.addr)) startAt(n.addr);

      const ranks = new Map();
      for (const n of members) {
        const d = localDepth.get(n.addr) || 0;
        depth.set(n.addr, d);
        if (!ranks.has(d)) ranks.set(d, []);
        ranks.get(d).push(n);
      }
      const score = new Map();
      const maxRows = members.length > 800 ? 16 : members.length > 300 ? 20 : 24;
      let localX = 0;
      let componentBottom = 0;
      for (const [d, list] of [...ranks.entries()].sort((a, b) => a[0] - b[0])) {
        list.sort((a, b) => {
          const av = localIncoming.get(a.addr).map((x) => score.get(x)).filter(Number.isFinite);
          const bv = localIncoming.get(b.addr).map((x) => score.get(x)).filter(Number.isFinite);
          const ay = av.length ? av.reduce((s, x) => s + x, 0) / av.length : Number.POSITIVE_INFINITY;
          const by2 = bv.length ? bv.reduce((s, x) => s + x, 0) / bv.length : Number.POSITIVE_INFINITY;
          const af = Number.isFinite(ay) ? ay : 1e12, bf = Number.isFinite(by2) ? by2 : 1e12;
          return af - bf || localOutgoing.get(b.addr).length - localOutgoing.get(a.addr).length || a.name.localeCompare(b.name);
        });
        const columns = Math.max(1, Math.ceil(list.length / maxRows));
        list.forEach((n, index) => {
          const col = Math.floor(index / maxRows);
          const row = index % maxRows;
          n.component = componentIndex;
          n.depth = d;
          n.x = localX + col * cellW;
          n.y = row * rowGap;
          score.set(n.addr, n.y);
          componentBottom = Math.max(componentBottom, n.y + nodeH);
        });
        localX += columns * cellW + rankGap;
      }
      laidOut.push({
        members, componentIndex,
        width: Math.max(188, localX - rankGap),
        height: Math.max(nodeH, componentBottom),
      });
    });
    // Keep the main call tree on its own row. Small disconnected roots are
    // shelf-packed instead of becoming a 60-row vertical strip.
    let rowY = 48;
    let shelfX = 54;
    let shelfY = 48;
    let shelfH = 0;
    laidOut.forEach((component, index) => {
      let baseX = 54;
      let baseY = 48;
      if (index === 0) {
        baseY = 48;
        rowY = 48 + component.height + compGap;
        shelfY = rowY;
        shelfX = 54;
        shelfH = 0;
      } else if (component.members.length > 8) {
        if (shelfX !== 54) rowY = Math.max(rowY, shelfY + shelfH + compGap);
        baseY = rowY;
        rowY += component.height + compGap;
        shelfY = rowY;
        shelfX = 54;
        shelfH = 0;
      } else {
        if (shelfX + component.width > 2200) {
          shelfX = 54;
          shelfY += shelfH + compGap;
          shelfH = 0;
          rowY = Math.max(rowY, shelfY);
        }
        baseY = shelfY;
        baseX = shelfX;
        shelfX += component.width + compGap;
        shelfH = Math.max(shelfH, component.height);
      }
      for (const n of component.members) {
        n.x += baseX;
        n.y += baseY;
      }
    });
  } else {
    // Walk each component in breadth-first order, keeping callers near their callees.
    const ordered = [], seen = new Set();
    for (const root of rtNodes) {
      if (seen.has(root.addr)) continue;
      const queue = [root.addr];
      seen.add(root.addr);
      for (let head = 0; head < queue.length; ++head) {
        const addr = queue[head];
        ordered.push(by.get(addr));
        for (const next of [...outgoing.get(addr),...incoming.get(addr)]) {
          if (seen.has(next)) continue;
          seen.add(next);
          queue.push(next);
        }
      }
    }
    const cv = $("rt-canvas");
    const aspect = cv?.clientHeight ? cv.clientWidth / cv.clientHeight : 1.6;
    const cols = Math.max(1, Math.ceil(Math.sqrt(rtNodes.length * aspect * 132 / 256)));
    ordered.forEach((n, i) => {
      const row = Math.floor(i / cols);
      n.depth = depth.get(n.addr) || 0;
      n.x = 54 + (row % 2 ? cols - 1 - i % cols : i % cols) * 256;
      n.y = 48 + row * 132;
    });
  }
}

function rtRender() {
  const wrap = $("rt-nodes");
  if (!wrap) return;
  while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
  const empty = $("rt-empty");
  if (empty) empty.hidden = !!rtNodes.length;
  for (const guide of rtLevelGuides) {
    const lane = rtEl("div", "rtlane" + (guide.alt ? " alt" : ""));
    lane.style.left = guide.laneX + "px";
    lane.style.top = guide.laneY + "px";
    lane.style.width = guide.laneWidth + "px";
    lane.style.height = guide.height + "px";
    wrap.appendChild(lane);
  }
  for (const guide of rtLevelGuides) {
    const level = guide.level;
    const label = level === 0 ? "L0" : level > 0 ? `L+${level}` : `L${level}`;
    const el = rtEl("div", "rtlvl", `${label} · ${guide.count}`);
    el.style.left = guide.x + "px";
    el.style.top = guide.y + "px";
    el.style.width = guide.laneWidth + "px";
    if (guide.columns > 1) {
      el.textContent += rtZh(` · ${guide.columns} 列`, ` · ${guide.columns} cols`);
    }
    wrap.appendChild(el);
  }
  for (const n of rtNodes) wrap.appendChild(rtNodeEl(n));
  rtComputeFocusSets();
  rtApplyNodeFocusClasses();
  rtRenderEdges();
  rtSyncButtons();
  rtApplyView();
  const count = rtNodes.filter((n) => !n.group).length, edges = rtEdges.length;
  if ($("rt-stat")) {
    $("rt-stat").textContent = rtStatsText(count, (rtData && rtData.totalFunctions) || (rtData && rtData.nodes ? rtData.nodes.length : count), rtData && rtData.totalCalls)
      + rtZh(` · ${edges} 条可见线`, ` · ${edges} visible edges`);
  }
}

function rtSetSelection(addrs, primary) {
  const unique = [...new Set((addrs || []).filter((addr) => byAddrHas(addr)))];
  rtSelection = new Set(unique);
  rtSel = primary && rtSelection.has(primary) ? primary : (unique[unique.length - 1] || null);
}

function rtToggleSelectedNode(addr) {
  if (!byAddrHas(addr)) return;
  if (rtSelection.has(addr)) {
    rtSelection.delete(addr);
    if (rtSel === addr) rtSel = [...rtSelection].at(-1) || null;
  } else {
    rtSelection.add(addr);
    rtSel = addr;
  }
}

function rtComputeFocusSets() {
  const roots = [...rtSelection].filter(addr => byAddrHas(addr));
  if (!roots.length && rtSel) roots.push(rtSel);
  const hops = Number($("rt-edge-depth")?.value);
  rtFocusSets = roots.length
    ? traceRuntimeCalls(rtNodes, rtEdges, roots, hops === 1 || hops === 2 ? hops : Infinity)
    : { up: new Set(), down: new Set() };
}

function rtApplyNodeFocusClasses() {
  const hasFocus = rtSelection.size > 0 && (rtFocusSets.up.size || rtFocusSets.down.size);
  const dimAllowed = rtNodes.length <= 1200;
  for (const el of document.querySelectorAll("#rt-nodes .rtfn")) {
    const addr = el.dataset.addr;
    const selected = rtSelection.has(addr);
    el.classList.toggle("sel", selected);
    el.classList.toggle("primary-sel", selected && addr === rtSel && rtSelection.size > 1);
    el.classList.toggle("focus-up", hasFocus && !selected && rtFocusSets.up.has(addr));
    el.classList.toggle("focus-down", hasFocus && !selected && rtFocusSets.down.has(addr));
    const related = selected || rtFocusSets.up.has(addr) || rtFocusSets.down.has(addr);
    el.classList.toggle("dimmed", dimAllowed && hasFocus && !related);
  }
}

function rtClearSelection() {
  rtSel = null;
  rtSelection = new Set();
  rtFocusSets = { up: new Set(), down: new Set() };
  for (const el of document.querySelectorAll("#rt-nodes .rtfn")) {
    el.classList.remove("sel", "primary-sel", "focus-up", "focus-down", "dimmed");
  }
  rtRenderEdges();
  rtRefreshSelection(null);
}

function rtScheduleEdges() {
  if (rtEdgeFrame) return;
  rtEdgeFrame = requestAnimationFrame(() => {
    rtEdgeFrame = 0;
    rtRenderEdges();
  });
}

function rtRenderEdges() {
  const edgeG = $("rt-edges-g");
  if (!edgeG) return;
  while (edgeG.firstChild) edgeG.removeChild(edgeG.firstChild);
  const by = new Map(rtNodes.map((n) => [n.addr, n]));
  let defs = edgeG.querySelector("defs");
  if (!defs) {
    defs = document.createElementNS(SQ_NS, "defs");
    for (const [id, cls] of [["rt-arrow", ""], ["rt-arrow-up", "up"], ["rt-arrow-down", "down"], ["rt-arrow-focus", "focus"]]) {
      const marker = document.createElementNS(SQ_NS, "marker");
      marker.setAttribute("id", id);
      marker.setAttribute("viewBox", "0 0 8 8");
      marker.setAttribute("refX", "7");
      marker.setAttribute("refY", "4");
      marker.setAttribute("markerWidth", "6");
      marker.setAttribute("markerHeight", "6");
      marker.setAttribute("orient", "auto");
      const head = document.createElementNS(SQ_NS, "path");
      head.setAttribute("d", "M 0 0 L 8 4 L 0 8 z");
      head.setAttribute("class", "rtarrowhead" + (cls ? " " + cls : ""));
      marker.appendChild(head);
      defs.appendChild(marker);
    }
    edgeG.appendChild(defs);
  }
  const chainMode = rtScope() === "chain";
  const mode = ($("rt-edge-mode") && $("rt-edge-mode").value) || "selected";
  const focus = rtSel || (chainMode ? rtChainRoot() : "");
  const hasFocus = !!focus && rtFocusSets.up.has(focus);
  // Fan out direct calls in destination order so neighboring paths do not all
  // share the same first/last pixels. Keep non-selected paths batched.
  const ports = new Map();
  if (hasFocus && mode !== "none") {
    for (const side of ["from","to"]) {
      const other = side === "from" ? "to" : "from";
      const adjacent = rtEdges.filter(e => e[side] === focus && by.has(e[other]));
      adjacent.sort((a,b) => by.get(a[other]).y - by.get(b[other]).y ||
        by.get(a[other]).x - by.get(b[other]).x);
      const half = rtLevelGuides.length ? 10 : 24;
      if (adjacent.length > 1) adjacent.forEach((edge,i) => {
        ports.set(edge,half * (2*i/(adjacent.length-1)-1));
      });
    }
  }
  const groups = new Map();
  for (const e of rtEdges) {
    const a = by.get(e.from), b = by.get(e.to);
    if (!a || !b) continue;
    const incident = hasFocus && (rtSelection.has(e.from) || rtSelection.has(e.to) || e.from === focus || e.to === focus);
    const routeUp = hasFocus && rtFocusSets.callers.has(e);
    const routeDown = hasFocus && rtFocusSets.callees.has(e);
    const depthSpan = Math.abs((a.depth ?? 0) - (b.depth ?? 0));
    const crossLevel = rtLevelGuides.length > 0 && depthSpan !== 1;
    // "Selected" follows the chosen upstream/downstream hop limit. When
    // nothing is selected, render no edges instead of materialising thousands
    // of paths that the compositor has to rebuild on every interaction.
    if (mode === "none") continue;
    if (mode === "selected") {
      if (!hasFocus) continue;
      if (!routeUp && !routeDown) continue;
    }
    const offset = ports.get(e) || 0;
    const ax = a.x + 188, ay = rtNodeCenterY(a) + (e.from === focus ? offset : 0);
    const bx = b.x, byy = rtNodeCenterY(b) + (e.to === focus ? offset : 0);
    const bend = Math.max(36, Math.abs(bx - ax) * 0.38);
    const d = bx >= ax
      ? `M ${ax} ${ay} C ${ax + bend} ${ay}, ${bx - bend} ${byy}, ${bx} ${byy}`
      : `M ${ax} ${ay} C ${ax + bend} ${ay - 70}, ${bx - bend} ${byy + 70}, ${bx} ${byy}`;
    const markerId = incident ? "rt-arrow-focus" : routeUp ? "rt-arrow-up" : routeDown ? "rt-arrow-down" : "rt-arrow";
    const cls = "seqedge rtlink"
      + (rtIsLib(a.name) || rtIsLib(b.name) || a.group || b.group ? " lib" : "")
      + (routeUp ? " route-up" : "")
      + (routeDown ? " route-down" : "")
      + (incident ? " focus" : "")
      + (hasFocus && !routeUp && !routeDown ? " dim" : "")
      + (String(e.kind || "").startsWith("rtos-") ? " rtos" : "")
      + (crossLevel && !incident ? " span-jump" : "");
    // Keep background paths batched. Make focused calls individually inspectable.
    const trace = incident || ((routeUp || routeDown) && rtEdges.length <= 500);
    const key = trace ? e : markerId + "|" + cls;
    if (!groups.has(key)) groups.set(key, {
      markerId, cls, paths: [], count: 0,
      label: trace ? (a.name || a.addr) + " → " + (b.name || b.addr) : "",
    });
    const group = groups.get(key);
    group.paths.push(d);
    group.count += 1;
  }
  // Paint the first hop last so it stays visible above distant and cross-level paths.
  const layers = [...groups.values()];
  layers.sort((a,b) => Number(a.markerId === "rt-arrow-focus") - Number(b.markerId === "rt-arrow-focus"));
  for (const group of layers) {
    const p = document.createElementNS(SQ_NS, "path");
    if (hasFocus && group.markerId !== "rt-arrow-focus" && !group.cls.includes(" dim")) {
      p.setAttribute("opacity", group.cls.includes("span-jump") ? ".22" : ".48");
    }
    p.setAttribute("d", group.paths.join(" "));
    p.setAttribute("marker-end", `url(#${group.markerId})`);
    p.setAttribute("class", group.cls);
    p.dataset.count = String(group.count);
    const tip = document.createElementNS(SQ_NS, "title");
    if (group.label) {
      p.dataset.trace = group.label;
      p.setAttribute("aria-label", group.label);
      p.setAttribute("tabindex", "0");
      tip.textContent = group.label;
    } else {
      tip.textContent = rtZh(`${group.count} 条调用线`, `${group.count} call edges`);
    }
    p.appendChild(tip);
    edgeG.appendChild(p);
  }
}

function rtNodeEl(n) {
  const outCount = n.calls ? n.calls.filter((c) => rtAddrNode(c.addr)).length : 0;
  const levelLayout = rtLevelGuides.length > 0;
  const levelLibrary = levelLayout && (n.kind === "library" || rtIsLib(n.name));
  const el = rtEl("div", "seqnode rtfn"
    + (n.scope === "irq" ? " irq" : "")
    + (n.group ? " libgroup" : "")
    + (n.collapsed ? " collapsed" : "")
    + (n.scope === "chain" ? " chainfn" : "")
    + (levelLayout ? " levelfn" : "")
    + (levelLibrary ? " chainlib" : "")
    + (rtIsChainRoot(n.addr) ? " chainroot" : "")
    + (rtSelection.has(n.addr) ? " sel" : "")
    + (n.addr === rtSel && rtSelection.size > 1 ? " primary-sel" : ""));
  el.dataset.addr = n.addr;
  el.dataset.kind = n.kind || "business";
  el.dataset.depth = String(n.depth ?? 0);
  el.style.left = n.x + "px";
  el.style.top = n.y + "px";
  const hd = rtEl("div", "nhd");
  hd.appendChild(rtEl("span", "nkind",
    n.group ? "LIB"
      : rtRtosEntries.has(n.addr) ? "TASK"
      : n.scope === "irq" ? "IRQ"
      : n.scope === "chain" ? (levelLibrary ? "LIB" : "APP")
      : levelLayout ? (levelLibrary ? "LIB" : "APP")
      : "FUNC"));
  hd.appendChild(rtEl("span", "rtfn-name", n.name));
  if (outCount) {
    const fold = rtEl("button", "rtfold", n.collapsed ? "+" : "−");
    fold.title = n.collapsed
      ? rtZh(`展开下游（${n.hiddenCount || 0} 个函数）`, `Expand downstream (${n.hiddenCount || 0} functions)`)
      : rtZh("收起下游分支", "Collapse downstream branch");
    fold.onpointerdown = (e) => e.stopPropagation();
    fold.onclick = (e) => {
      e.stopPropagation();
      rtToggleBranch(n.addr);
    };
    hd.appendChild(fold);
  }
  el.appendChild(hd);
  const bd = rtEl("div", "nbd");
  if (n.group) {
    bd.appendChild(rtEl("div", "rtmeta", rtZh(`${n.libCount} 个库函数 · ${n.blocks || 0} 块`, `${n.libCount} library functions · ${n.blocks || 0} blocks`)));
    if (rtScope() === "all") bd.appendChild(rtEl("div", "rtmeta", rtZh("全固件库函数 · 自动汇总", "Full-firmware library functions · summarized")));
    else if (rtScope() === "chain") bd.appendChild(rtEl("div", "rtmeta", rtZh("当前链路内的库函数 · 自动汇总", "Library functions in this chain · summarized")));
    else if (n.scopeCount) bd.appendChild(rtEl("div", "rtmeta", rtZh(`运行链 ${n.scopeCount.main} · 中断 ${n.scopeCount.irq}`, `Runtime ${n.scopeCount.main} · interrupt ${n.scopeCount.irq}`)));
    bd.appendChild(rtEl("div", "rtmeta", rtZh("展开「库过滤 → 全部显示」查看明细", "Choose Library filter → Show all for details")));
  } else {
    if ($("rt-show-addr") && $("rt-show-addr").checked) bd.appendChild(rtEl("div", "rtaddr", "0x" + n.addr));
    const childCount = rtEdges.filter((e) => e.from === n.addr).length;
    bd.appendChild(rtEl("div", "rtmeta", rtZh(
      `${n.calls ? n.calls.length : 0} 调用 · ${n.blocks || 0} 块` + (childCount ? ` · 展开 ${childCount}` : ""),
      `${n.calls ? n.calls.length : 0} calls · ${n.blocks || 0} blocks` + (childCount ? ` · expands ${childCount}` : ""),
    )));
    if (n.collapsed) bd.appendChild(rtEl("div", "rtmeta rtfold-meta", rtZh(
      `已收起 ${n.hiddenCount || 0} 个下游函数`,
      `${n.hiddenCount || 0} downstream functions collapsed`,
    )));
  }
  el.appendChild(bd);
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    if (additive) rtToggleSelectedNode(n.addr);
    else rtSetSelection([n.addr], n.addr);
    const primary = rtSel ? (rtNodes.find((item) => item.addr === rtSel) || rtAddrNode(rtSel)) : null;
    rtRefreshSelection(primary);
    rtComputeFocusSets();
    rtApplyNodeFocusClasses();
    rtRenderEdges();
    const w = rtScreenToWorld(e.clientX, e.clientY);
    rtDrag = { id: n.addr, dx: w.x - n.x, dy: w.y - n.y };
    el.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  el.addEventListener("click", () => {
    if (rtSelection.has(n.addr)) {
      rtRefreshSelection(n);
      $("rt-selected").open = true;
      rtLayoutCtrl?.openTab?.("display", { auto: false });
    }
    rtSyncScope();
  });
  el.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    if (outCount) rtToggleBranch(n.addr);
  });
  return el;
}

function rtApplyView() {
  const nodes = $("rt-nodes"), edges = $("rt-edges-g");
  if (!nodes || !edges) return;
  const cv = $("rt-canvas");
  if (cv) {
    // Hidden overflow containers can still be scrolled by focus/scrollIntoView,
    // which shifts the transformed node layer out of the visible canvas.
    cv.scrollLeft = 0;
    cv.scrollTop = 0;
  }
  nodes.style.transform = `translate(${rtView.x}px, ${rtView.y}px) scale(${rtView.k})`;
  edges.setAttribute("transform", `translate(${rtView.x} ${rtView.y}) scale(${rtView.k})`);
}
function rtScreenToWorld(clientX, clientY) {
  const cv = $("rt-canvas"), r = cv.getBoundingClientRect(), ui = uiScaleValue();
  return { x: ((clientX - r.left) / ui - rtView.x) / rtView.k, y: ((clientY - r.top) / ui - rtView.y) / rtView.k };
}
function rtNodeCenterY(node) {
  return node.y + (rtLevelGuides.length ? 16 : 38);
}
function rtFit() {
  if (!rtNodes.length || !$("rt-canvas")) return;
  rtFitOnResize = true;
  const x0 = Math.min(...rtNodes.map((n) => n.x)), x1 = Math.max(...rtNodes.map((n) => n.x)) + 210;
  const y0 = Math.min(...rtNodes.map((n) => n.y)), y1 = Math.max(...rtNodes.map((n) => n.y)) + 100;
  const cv = $("rt-canvas");
  if (!cv.clientWidth || !cv.clientHeight) return;
  const margin = Math.min(24, cv.clientWidth / 10, cv.clientHeight / 10);
  rtView.k = Math.min(1.25, (cv.clientWidth - margin * 2) / (x1 - x0), (cv.clientHeight - margin * 2) / (y1 - y0));
  rtView.x = (cv.clientWidth - (x1 + x0) * rtView.k) / 2;
  rtView.y = (cv.clientHeight - (y1 + y0) * rtView.k) / 2;
  rtApplyView();
}

function rtFocusRoot() {
  if (!rtNodes.length) return;
  if (rtLevelGuides.length || rtScope() !== "chain") {
    rtFit();
    return;
  }
  rtFitOnResize = false;
  const entry = rtChainRoot();
  const root = rtNodes.find(n => entry && n.addr === entry) || rtNodes[0];
  const cv = $("rt-canvas");
  if (!cv) return;
  rtView.k = Math.min(0.86, Math.max(0.62, cv.clientWidth / 1180));
  rtView.x = cv.clientWidth / 2 - (root.x + 94) * rtView.k;
  rtView.y = cv.clientHeight / 2 - rtNodeCenterY(root) * rtView.k;
  rtApplyView();
}

function rtRefreshSelection(n, {preserveTab = false} = {}) {
  const box = $("rt-fn-card");
  if (!box) return;
  box.textContent = "";
  $("rt-selected").hidden = !n;
  if (!n) return;
  if (!preserveTab) rtLayoutCtrl?.openTab?.("display", { auto: true });
  const label = $("rt-selected-label");
  label.textContent = rtSelection.size > 1 ? rtZh("已选 " + rtSelection.size, rtSelection.size + " selected") : n.name || "0x" + n.addr;
  label.title = label.textContent;
  if (rtSelection.size > 1) {
    box.appendChild(rtEl("div", "cardtitle", rtZh(`已选 ${rtSelection.size} 个函数`, `${rtSelection.size} functions selected`)));
    const list = rtEl("div", "rtcalls");
    for (const addr of [...rtSelection].slice(0, 24)) {
      const node = rtAddrNode(addr);
      if (!node) continue;
      const row = rtEl("button", "rtcall" + (addr === rtSel ? " active" : ""));
      row.appendChild(rtEl("span", "rtcall-a", "0x" + addr));
      row.appendChild(rtEl("span", "rtcall-n", node.name));
      row.onclick = () => rtCenter(addr);
      list.appendChild(row);
    }
    box.appendChild(list);
    box.appendChild(rtEl("p", "hint", rtZh(
      "Ctrl / Shift + 点击可增减选择；点“拉选中链路”会合并这些函数及其上下游。",
      "Use Ctrl / Shift + click to add or remove selections; Draw selected chain merges their upstream and downstream paths.",
    )));
  }
  if (n.group) {
    box.appendChild(rtEl("div", "cardtitle", rtZh(`库函数汇总 · ${n.libCount} 个`, `Library summary · ${n.libCount}`)));
    box.appendChild(rtEl("div", "rtdet-row", rtZh(`合计 ${n.size || 0} B · ${n.blocks || 0} 个基本块`, `Total ${n.size || 0} B · ${n.blocks || 0} basic blocks`)));
    const list = rtEl("div", "rtcalls");
    for (const addr of (n.libAddrs || []).slice(0, 80)) {
      const item = rtAddrNode(addr);
      if (!item) continue;
      const row = rtEl("button", "rtcall");
      row.appendChild(rtEl("span", "rtcall-a", "0x" + item.addr));
      row.appendChild(rtEl("span", "rtcall-n", item.name));
      row.onclick = () => {
        if ($("rt-hide-lib")) $("rt-hide-lib").checked = false;
        rtRevealNode(item.addr);
      };
      list.appendChild(row);
    }
    box.appendChild(list);
    box.appendChild(rtEl("p", "hint", rtZh(
      "已折叠 HAL / CMSIS / newlib 调用。点列表里的函数或切换「全部显示」可展开明细。",
      "HAL / CMSIS / newlib calls are summarized. Click a function or choose Show all to expand them.",
    )));
    return;
  }
  const top = rtEl("div", "rtdet-head");
  top.appendChild(rtEl("b", "rtdet-name", n.name));
  const scopeBadge = n.scope === "irq" ? ["warn", rtZh("中断", "IRQ")]
    : n.scope === "function" ? ["fn", rtZh("函数", "FUNC")]
    : n.scope === "chain" ? ["chain", rtZh("链路", "LINK")] : ["ok", "main"];
  top.appendChild(rtEl("span", "rtbadge " + scopeBadge[0], scopeBadge[1]));
  if (rtRtosEntries.has(n.addr)) {
    top.appendChild(rtEl("span", "rtbadge rtos", rtZh("RTOS 入口", "RTOS entry")));
  }
  box.appendChild(top);
  box.appendChild(rtEl("div", "rtdet-row", rtZh("地址 ", "Address ") + "0x" + n.addr));
  box.appendChild(rtEl("div", "rtdet-row", rtZh(`大小 ${n.size || 0} B · ${n.blocks || 0} 个基本块`, `Size ${n.size || 0} B · ${n.blocks || 0} basic blocks`)));
  if (n.groupName) box.appendChild(rtEl("div", "rtdet-row", rtZh("折叠分组：", "Collapse group: ") + n.groupName));
  const incoming = rtData && (rtData.nodes || [])
    .filter((item) => (item.calls || []).some((c) => c.addr === n.addr)).length;
  rtComputeFocusSets();
  box.appendChild(rtEl("div", "rtdet-row", rtZh(
    `上游 ${Math.max(0, rtFocusSets.up.size - 1)} · 下游 ${Math.max(0, rtFocusSets.down.size - 1)} · 直接调用者 ${incoming || 0}`,
    `Upstream ${Math.max(0, rtFocusSets.up.size - 1)} · downstream ${Math.max(0, rtFocusSets.down.size - 1)} · direct callers ${incoming || 0}`,
  )));
  if (n.calls && n.calls.length) {
    box.appendChild(rtEl("div", "cardtitle", rtZh("调用点", "Call sites")));
    const list = rtEl("div", "rtcalls");
    for (const c of n.calls.slice(0, 24)) {
      const r = rtEl("button", "rtcall");
      r.appendChild(rtEl("span", "rtcall-a", "0x" + c.site));
      const suffix = String(c.kind || "").startsWith("rtos-")
        ? rtZh(` · ${c.via || "RTOS"} 注册`, ` · registered by ${c.via || "RTOS"}`)
        : "";
      r.appendChild(rtEl("span", "rtcall-n", c.name + suffix));
      r.onclick = () => rtRevealNode(c.addr);
      list.appendChild(r);
    }
    box.appendChild(list);
  }
  const btns = rtEl("div", "rt-actions");
  const b = rtEl("button", "btn small", rtZh("定位画布", "Center on canvas"));
  b.onclick = () => rtCenter(n.addr);
  btns.appendChild(b);
  const cfg = rtEl("button", "btn small", rtZh("展开 CFG", "Open CFG"));
  cfg.onclick = () => rtShowCfg(n);
  btns.appendChild(cfg);
  if (rtHasDownstream(n.addr)) {
    const fold = rtEl("button", "btn small", n.collapsed
      ? rtZh(`展开下游 (${n.hiddenCount || 0})`, `Expand downstream (${n.hiddenCount || 0})`)
      : rtZh("收起下游分支", "Collapse downstream"));
    fold.onclick = () => rtToggleBranch(n.addr);
    btns.appendChild(fold);
  }
  const chain = rtEl("button", "btn small primary", rtZh("拉这条链路", "Draw this chain"));
  chain.onclick = () => rtUseAsChain(n.addr);
  btns.appendChild(chain);
  box.appendChild(btns);
}
function rtUseAsChain(addr) {
  return rtUseAsChainRoots([addr]);
}
function rtUseAsChainRoots(addrs) {
  const roots = [...new Set((addrs || []).filter(byAddrHas))];
  if (!rtData || !roots.length) {
    return toast(rtZh("先分析固件，再选择至少一个链路根函数", "Analyze firmware and select at least one chain root first"));
  }
  rtChainAddrs = roots;
  rtChainAddr = roots[0];
  if ($("rt-scope")) $("rt-scope").value = "chain";
  if ($("rt-scope-side")) $("rt-scope-side").value = "chain";
  rtSyncScope();
  const names = roots.map((addr) => {
    const node = rtAddrNode(addr);
    return node ? node.name : addr;
  });
  const chainDir = rtChainDir() === "up" ? rtZh("向上", "upstream")
    : rtChainDir() === "both" ? rtZh("双向", "both directions") : rtZh("向下", "downstream");
  rtLog(rtZh(
    `链路分析：以 ${names.join(" + ")} 为根，${chainDir} ${rtChainDepthLabel()}`,
    `Chain analysis: roots ${names.join(" + ")}, ${chainDir}, ${rtChainDepthLabel()}`,
  ), "ok");
  // The runtime endpoint only contains main/interrupt reachable functions.
  // Chain mode is a slice of the full-firmware graph, so fetch it when needed.
  const full = rtCachedData("all");
  if (!full) return rtAnalyze();
  rtData = full;
  rtBuildGraph();
  rtSetSelection(roots, roots[0]);
  rtRender();
  rtRefreshSelection(rtNodes.find((n) => n.addr === roots[0]) || rtAddrNode(roots[0]));
  rtRenderEdges();
  rtFit();
}
function byAddrHas(addr) {
  return !!(rtData && addr && (rtData.nodes || []).some((n) => n.addr === addr));
}
function rtCenter(addr) {
  const n = rtNodes.find((x) => x.addr === addr);
  if (!n || !$("rt-canvas")) return;
  const cv = $("rt-canvas");
  rtFitOnResize = false;
  rtView.x = cv.clientWidth / 2 - (n.x + 94) * rtView.k;
  rtView.y = cv.clientHeight / 2 - rtNodeCenterY(n) * rtView.k;
  if (rtSelection.has(addr)) rtSel = addr;
  else rtSetSelection([addr], addr);
  rtRefreshSelection(rtAddrNode(addr) || n);
  rtRender();
  rtApplyView();
}
function rtShowCfg(n) {
  if (n.group) return toast(rtZh("库函数已折叠；切换为「全部显示」后再展开单个 CFG", "Library functions are summarized; choose Show all before opening an individual CFG"));
  const detail = rtAddrNode(n.addr);
  if (!detail || !detail.block_nodes) return toast(rtZh("这个函数没有 CFG 数据（BIN 无符号时常见）", "No CFG data for this function (common for unsigned BIN)"));
  rtSel = n.addr;
  const blocks = detail.block_nodes || [];
  rtLog(rtZh(`展开 ${n.name} 的 ${blocks.length} 个基本块`, `Opened ${blocks.length} basic blocks for ${n.name}`));
  rtRenderCfgBlocks(detail);
}
function rtRenderCfgBlocks(n) {
  const box = $("rt-fn-card");
  if (!box) return;
  box.textContent = "";
  const head = rtEl("div", "rtdet-head");
  head.appendChild(rtEl("div", "cardtitle", `${n.name} · CFG`));
  const back = rtEl("button", "btn tiny", rtZh("← 返回详情", "← Back"));
  back.onclick = () => rtRefreshSelection(rtNodes.find((x) => x.addr === n.addr) || n);
  head.appendChild(back);
  box.appendChild(head);
  for (const b of (n.block_nodes || []).slice(0, 40)) {
    const r = rtEl("div", "rtblock");
    r.appendChild(rtEl("b", "rtblock-a", "0x" + b.addr));
    r.appendChild(rtEl("span", "rtblock-i", String(b.first_insn || "")));
    r.appendChild(rtEl("span", "rtblock-m", rtZh(`${b.instructions} 条`, `${b.instructions} insns`)));
    box.appendChild(r);
  }
}

function rtBindCanvas() {
  const cv = $("rt-canvas");
  if (!cv || cv.dataset.bound) return;
  cv.dataset.bound = "1";
  cv.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = cv.getBoundingClientRect(), ui = uiScaleValue();
    const mx = (e.clientX - r.left) / ui, my = (e.clientY - r.top) / ui;
    rtFitOnResize = false;
    const k0 = rtView.k, k = Math.min(1.8, Math.max(Math.min(0.02,k0), k0 * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    rtView.x = mx - (mx - rtView.x) * (k / k0);
    rtView.y = my - (my - rtView.y) * (k / k0);
    rtView.k = k;
    rtApplyView();
  }, { passive: false });
  cv.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    // Buttons/inputs inside the canvas (especially the empty-state file picker)
    // must receive their normal click instead of starting a canvas pan.
    if (e.target.closest && e.target.closest(".seqnode,button,a,input,select,textarea,.rtempty")) return;
    const w = rtScreenToWorld(e.clientX, e.clientY);
    rtDrag = { pan: true, moved: false, x: e.clientX, y: e.clientY, vx: rtView.x, vy: rtView.y };
    cv.classList.add("panning");
    cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener("pointermove", (e) => {
    if (!rtDrag) return;
    if (rtDrag.pan) {
      const ui = uiScaleValue();
      if (Math.abs(e.clientX - rtDrag.x) > 4 || Math.abs(e.clientY - rtDrag.y) > 4) rtDrag.moved = true;
      if (rtDrag.moved) rtFitOnResize = false;
      rtView.x = rtDrag.vx + (e.clientX - rtDrag.x) / ui;
      rtView.y = rtDrag.vy + (e.clientY - rtDrag.y) / ui;
      rtApplyView();
    } else {
      const n = rtNodes.find((x) => x.addr === rtDrag.id);
      if (!n) return;
      const w = rtScreenToWorld(e.clientX, e.clientY);
      rtFitOnResize = false;
      n.x = Math.round(w.x - rtDrag.dx); n.y = Math.round(w.y - rtDrag.dy);
      const el = document.querySelector(`.rtfn[data-addr="${n.addr}"]`);
      if (el) { el.style.left = n.x + "px"; el.style.top = n.y + "px"; }
      rtPosCache.set(n.addr, { x: n.x, y: n.y });
      rtScheduleEdges();
    }
  });
  const end = () => {
    const clickCleared = !!(rtDrag && rtDrag.pan && !rtDrag.moved);
    if (rtDrag && !rtDrag.pan) rtScheduleEdges();
    rtDrag = null;
    cv.classList.remove("panning");
    if (clickCleared) rtClearSelection();
  };
  cv.addEventListener("pointerup", end);
  cv.addEventListener("pointercancel", end);
  cv.addEventListener("dblclick", (e) => {
    if (!e.target.closest || !e.target.closest(".seqnode")) rtFit();
  });
  cv.addEventListener("keydown", (e) => {
    if (isRuntimeImeComposing(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      rtSearchClose();
      rtClearSelection();
    }
  });
  if (typeof ResizeObserver === "function") {
    let prevW = cv.clientWidth;
    let prevH = cv.clientHeight;
    new ResizeObserver(() => {
      const nextW = cv.clientWidth;
      const nextH = cv.clientHeight;
      if (nextW > 0 && nextH > 0 && (nextW !== prevW || nextH !== prevH) && rtNodes.length) {
        if (rtFitOnResize) rtFit();
        else if (prevW > 0 && prevH > 0) {
          rtView.x += (nextW - prevW) / 2;
          rtView.y += (nextH - prevH) / 2;
          rtApplyView();
        }
      }
      if (nextW > 0 && nextH > 0) {
        prevW = nextW;
        prevH = nextH;
      }
    }).observe(cv);
  }
}

function rtFuzzyScore(node, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return -1;
  const name = String(node.name || "").toLowerCase();
  const addr = String(node.addr || "").toLowerCase().replace(/^0x/, "");
  const hex = q.replace(/^0x/, "");
  let score = -1;
  if (/^[0-9a-f]+$/i.test(hex)) {
    if (addr === hex) score = 1400;
    else if (addr.startsWith(hex)) score = 1100 - addr.length;
    else if (addr.includes(hex)) score = 850 - addr.indexOf(hex);
  }
  if (name === q) score = Math.max(score, 1300);
  else if (name.startsWith(q)) score = Math.max(score, 1000 - name.length);
  else if (name.includes(q)) score = Math.max(score, 760 - name.indexOf(q));
  const tokens = q.split(/[\s/]+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((t) => name.includes(t))) score = Math.max(score, 720);
  if (score < 0) {
    let pos = 0, gaps = 0;
    for (const ch of q) {
      if (/\s/.test(ch)) continue;
      const found = name.indexOf(ch, pos);
      if (found < 0) { pos = -1; break; }
      gaps += found - pos;
      pos = found + 1;
    }
    if (pos >= 0) score = Math.max(0, 520 - gaps * 5 - name.length);
  }
  return score;
}

function rtSearchClose() {
  const box = $("rt-search-results");
  if (box) box.hidden = true;
  rtSearchIndex = -1;
}

function rtRenderSearchResults(query) {
  const box = $("rt-search-results");
  if (!box || !rtData) return;
  const q = String(query || "").trim();
  if (!q) {
    rtSearchHits = [];
    box.hidden = true;
    return;
  }
  const degrees = new Map((rtData.nodes || []).map((n) => [n.addr, (n.calls || []).length]));
  rtSearchHits = (rtData.nodes || [])
    .map((n) => ({ node: n, score: rtFuzzyScore(n, q) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score || degrees.get(b.node.addr) - degrees.get(a.node.addr) || a.node.name.localeCompare(b.node.name))
    .slice(0, 40);
  rtSearchIndex = rtSearchHits.length ? 0 : -1;
  box.textContent = "";
  if (!rtSearchHits.length) {
    box.appendChild(rtEl("div", "rtsearchempty", rtZh("没有匹配的函数", "No matching function")));
    box.hidden = false;
    return;
  }
  rtSearchHits.forEach((hit, index) => {
    const n = hit.node;
    const row = rtEl("button", "rtsearchhit" + (index === rtSearchIndex ? " active" : ""));
    row.appendChild(rtEl("b", "", n.name));
    row.appendChild(rtEl("small", "", "0x" + n.addr));
    const group = rtGroupForNode(n);
    const detail = [
      n.addr === (rtData.entry || "") ? "ENTRY" : "",
      group ? rtGroupName(group) : "",
      rtZh(`${(n.calls || []).length} 调用`, `${(n.calls || []).length} calls`),
    ].filter(Boolean).join(" · ");
    row.appendChild(rtEl("em", "", detail));
    row.onmouseenter = () => { rtSearchIndex = index; rtMarkSearchHit(); };
    row.onclick = () => rtJumpToNode(n.addr);
    box.appendChild(row);
  });
  box.hidden = false;
}

function rtMarkSearchHit() {
  const rows = [...document.querySelectorAll("#rt-search-results .rtsearchhit")];
  rows.forEach((row, index) => row.classList.toggle("active", index === rtSearchIndex));
  const active = rows[rtSearchIndex];
  if (active) active.scrollIntoView({ block: "nearest" });
}

function rtTakeSearch() {
  const hit = rtSearchHits[rtSearchIndex];
  if (!hit) {
    const q = ($("rt-search-input") && $("rt-search-input").value || "").trim();
    if (q) return toast(rtZh("没有找到：", "Not found: ") + q);
    if ($("rt-search-input")) $("rt-search-input").focus();
    return;
  }
  rtJumpToNode(hit.node.addr);
}

function rtRevealNode(addr) {
  if (!rtData || !addr) return;
  const target = rtAddrNode(addr);
  if (!target) return toast(rtZh("这个函数不在当前分析结果里", "This function is not in the current analysis"));
  if ($("rt-filter-kind") && $("rt-filter-kind").value !== "all") $("rt-filter-kind").value = "all";
  if (rtScope() === "chain" && rtCachedData("all")) {
    if ($("rt-scope")) $("rt-scope").value = "all";
    if ($("rt-scope-side")) $("rt-scope-side").value = "all";
    rtData = rtCachedData("all");
  }
  const callers = new Map((rtData.nodes || []).map((n) => [n.addr, []]));
  for (const n of rtData.nodes || []) {
    for (const c of n.calls || []) if (callers.has(c.addr)) callers.get(c.addr).push(n.addr);
  }
  const q = [addr];
  const seen = new Set(q);
  while (q.length) {
    const current = q.shift();
    rtCollapsed.delete(current);
    rtSkeletonOpen.add(current);
    rtSkeletonClosed.delete(current);
    for (const prev of callers.get(current) || []) {
      if (seen.has(prev)) continue;
      seen.add(prev);
      q.push(prev);
    }
  }
  rtSyncScope();
  rtBuildGraph();
  rtRender();
  const visible = rtNodes.find((n) => n.addr === addr);
  if (!visible) {
    toast(rtZh("函数被筛选或折叠规则隐藏，已尝试展开所在路径", "The function is hidden by a filter or collapse rule; its path was opened"));
    return;
  }
  rtCenter(addr);
}

function rtJumpToNode(addr) {
  rtRevealNode(addr);
  const n = rtAddrNode(addr);
  if (n) rtLog(rtZh(`已定位 ${n.name} · 0x${n.addr}`, `Located ${n.name} · 0x${n.addr}`));
  rtSearchClose();
}

async function rtFind() {
  if (!rtData) return toast(rtZh("先分析一个固件", "Analyze firmware first"));
  const input = $("rt-search-input");
  if (!input) return;
  const q = input.value.trim();
  if (!q) return input.focus();
  rtRenderSearchResults(q);
  rtTakeSearch();
}

async function rtInit() {
  if (rtReady) { rtRelocalizeLogs(); rtRefreshAnalyzer(); return; }
  rtRelocalizeLogs();
  rtReady = true;
  rtLayoutCtrl = bindRuntimeLayout(rtZh, () => rtAnalyzedOnce || rtLogHasError || Boolean(rtData));
  rtLogCount();
  const last = localStorage.getItem("kdock_rt_last_file") || "";
  if (last) { rtFile = last; rtRoot = last.replace(/[\\/][^\\/]*$/, ""); rtSetFileName(); }
  const st = await rtRefreshAnalyzer();
  if (st && st.installed) rtLog(rtZh("便携分析器就绪：", "Portable analyzer ready: ") + st.version);
  else rtLog(rtZh("未找到便携分析器：去环境配置 → 固件运行结构分析器 准备。", "Portable analyzer not found; prepare it in Environment setup → Firmware runtime analyzer."), "err");
  if (document.documentElement.dataset.lang === "en") rtRelocalizeLogs();
  const pick = $("rt-file"), pick2 = $("rt-empty-pick"), run = $("rt-run");
  // 初始化时按当前语言同步一次静态双语文案；这些节点由独立模块管理，
  // main.js 的 langWalk 不一定能在它们首次渲染前扫描到。
  if (window.kdockSyncDataLang) window.kdockSyncDataLang();
  rtRelocalizeLogs();
  rtSetFileName();
  for (const b of [pick, pick2]) if (b) b.onclick = rtPickFile;
  if (run) run.onclick = (e) => (rtRunGuard.state().running ? rtStopAnalyze(e) : rtAnalyze({ triggeredByRunButton: true }));
  if ($("rt-tidy")) $("rt-tidy").onclick = () => { rtLayout(true); rtNodes.forEach((n) => rtPosCache.set(n.addr, { x: n.x, y: n.y })); rtRender(); rtFocusRoot(); };
  if ($("rt-fit")) $("rt-fit").onclick = rtFit;
  if ($("rt-search-btn")) $("rt-search-btn").onclick = rtFind;
  const searchInput = $("rt-search-input");
  if (searchInput) {
    searchInput.oninput = () => rtRenderSearchResults(searchInput.value);
    searchInput.onfocus = () => { if (searchInput.value.trim()) rtRenderSearchResults(searchInput.value); };
    searchInput.onkeydown = (e) => {
      if (isRuntimeImeComposing(e)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!rtSearchHits.length) return;
        e.preventDefault();
        rtSearchIndex = (rtSearchIndex + (e.key === "ArrowDown" ? 1 : -1) + rtSearchHits.length) % rtSearchHits.length;
        rtMarkSearchHit();
      } else if (e.key === "Enter") {
        e.preventDefault();
        rtTakeSearch();
      } else if (e.key === "Escape") {
        rtSearchClose();
        rtClearSelection();
      }
    };
  }
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest || !e.target.closest(".rtsearchbox")) rtSearchClose();
  });
  if (!document.documentElement.dataset.rtEscBound) {
    document.documentElement.dataset.rtEscBound = "1";
    document.addEventListener("keydown", (e) => {
      if (isRuntimeImeComposing(e) || e.key !== "Escape") return;
      const pane = document.querySelector('.workpane[data-work="runtime"]');
      if (!pane || pane.hidden) return;
      rtSearchClose();
      rtClearSelection();
    });
  }
  if ($("rt-expand")) $("rt-expand").onclick = rtExpandEverything;
  if ($("rt-collapse")) $("rt-collapse").onclick = rtCollapseBranches;
  if ($("rt-group-add")) $("rt-group-add").onclick = () => rtOpenGroupEditor(null);
  if ($("rt-group-save")) $("rt-group-save").onclick = rtSaveGroupEditor;
  if ($("rt-group-cancel")) $("rt-group-cancel").onclick = rtCloseGroupEditor;
  if ($("rt-group-delete")) $("rt-group-delete").onclick = rtDeleteGroupEditor;
  const useChain = () => {
    const selected = [...rtSelection].filter(byAddrHas);
    if (!selected.length && rtSel && !String(rtSel).startsWith("__")) selected.push(rtSel);
    if (!selected.length && rtChainRoot()) selected.push(rtChainRoot());
    if (!selected.length) return toast(rtZh("先分析固件并选择至少一个函数", "Analyze firmware and select at least one function first"));
    rtUseAsChainRoots(selected);
  };
  if ($("rt-chain-pick")) $("rt-chain-pick").onclick = useChain;
  if ($("rt-chain-pick-side")) $("rt-chain-pick-side").onclick = useChain;
  const returnToFull = () => rtSwitchScope("all");
  if ($("rt-chain-back")) $("rt-chain-back").onclick = returnToFull;
  if ($("rt-chain-back-side")) $("rt-chain-back-side").onclick = returnToFull;
  for (const id of ["rt-chain-dir", "rt-chain-depth"]) {
    const el = $(id); if (el) el.onchange = () => {
      if (rtScope() === "chain") {
        rtBuildGraph(); rtRender(); rtFocusRoot(); rtSyncScope();
      }
    };
  }
  if ($("rt-bin-arch")) $("rt-bin-arch").onchange = () => { rtInvalidateCacheOnly(); rtSetFileName(); };
  if ($("rt-hex-arch")) $("rt-hex-arch").onchange = () => { rtInvalidateCacheOnly(); rtRender(); };
  for (const id of ["rt-bin-base", "rt-bin-entry", "rt-vector-base", "rt-hex-entry"]) {
    const el = $(id);
    if (el) el.oninput = () => { rtInvalidateCacheOnly(); rtRender(); };
  }
  if ($("rt-log-clear")) $("rt-log-clear").onclick = () => { $("rt-log").textContent = ""; rtLogCount(); };
  if ($("rt-hide-lib")) $("rt-hide-lib").onchange = () => {
    rtSetLibraryCollapse($("rt-hide-lib").checked);
    if (rtData) { rtBuildGraph(); rtRender(); rtFocusRoot(); }
  };
  if ($("rt-skeleton")) $("rt-skeleton").onchange = () => {
    if ($("rt-skeleton").checked) {
      rtApplyCollapseDefaults();
    } else {
      rtSkeletonOpen.clear();
      rtSkeletonClosed.clear();
    }
    if (rtData) { rtBuildGraph(); rtRender(); rtFocusRoot(); }
  };
  // Display-only switches must not rebuild positions or reset a fitted viewport.
  if ($("rt-edge-mode")) $("rt-edge-mode").onchange = rtScheduleEdges;
  if ($("rt-edge-depth")) $("rt-edge-depth").onchange = () => {
    rtComputeFocusSets();
    rtApplyNodeFocusClasses();
    rtScheduleEdges();
    if (rtSel) rtRefreshSelection(rtNodes.find(n => n.addr === rtSel));
  };
  for (const id of ["rt-show-interrupts", "rt-main-only", "rt-show-addr", "rt-layout", "rt-filter-kind", "rt-app-only", "rt-color-scope"]) {
    const el = $(id); if (el) el.onchange = () => {
      if (!rtData) return;
      if (id === "rt-show-addr" || id === "rt-color-scope") { rtRender(); return; }
      rtBuildGraph();
      rtRender();
      rtFit();
    };
  }
  for (const id of ["rt-scope", "rt-scope-side"]) {
    const el = $(id);
    if (el) el.onchange = () => rtSwitchScope(el.value);
  }
  rtSetFileName();
  if (!rtRunning && rtStateKind === "idle") rtApplyStatusKind("idle");
  rtSyncScope();
  rtSyncElfHelpLang();
  rtRenderGroups();
  rtBindCanvas();
  rtRender();
  if (window.kdockOnLang) window.kdockOnLang(() => {
    rtSetFileName();
    rtSyncButtons();
    rtSyncScope();
    rtSyncElfHelpLang();
    rtRenderGroups();
    if (rtData) { rtBuildGraph(); rtRender(); rtFocusRoot(); }
    else rtRender();
    if (canRestoreRuntimeReadyState({
      hasData: Boolean(rtData),
      displayedCacheKey: rtDisplayedCacheKey,
      currentCacheKey: rtCurrentCacheKey(),
      lastReadySecs: rtLastReadySecs,
      running: rtRunning,
      stateKind: rtStateKind,
    })) {
      rtApplyStatusKind("ready", rtLastReadySecs);
    } else {
      rtApplyStatusKind(rtStateKind && rtStateKind !== "ready" ? rtStateKind : "idle");
    }
    if (rtSel) {
      const selected = rtNodes.find((n) => n.addr === rtSel) || rtAddrNode(rtSel);
      if (selected) rtRefreshSelection(selected);
    }
  });
}


window.rtInit = rtInit;
window.rtAnalyze = rtAnalyze;
window.rtUseAsChain = rtUseAsChain;
window.rtUseAsChainRoots = rtUseAsChainRoots;
