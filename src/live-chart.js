/**
 * 实时图表（Live Telemetry Plotter）懒加载模块：
 * - 多格式自动解析：CSV/空格/分号、key=val / key:val（VOFA+ / Arduino 风格，自动去单位并提取通道名）、
 *   JSON 数值对象、带时间戳/日志头的混合输出、以及自定义正则；
 * - 按数据源分槽的半行流式缓冲（解决串口/TCP 拆包导致数字截断）；
 * - 支持绑定「跟随当前主连接」或固定某一传输标签页（切传输标签不丢流）；
 * - 支持内置演示波形、一键导入当前日志、暂停、缩放锁定 + 双击复位、通道颜色/重命名/统计、导出 CSV/PNG。
 */

const PREFS_KEY = "kdock_live_chart_prefs";
const MAX_CHANNELS = 32;
const MAX_LINE_LEN = 2048;

export const CHART_PALETTE = [
  "#4f8cff",
  "#3ddc97",
  "#ffc857",
  "#ff6b6b",
  "#b388ff",
  "#4dd0e1",
  "#ff9f43",
  "#7ed957",
  "#f472b6",
  "#60a5fa",
  "#34d399",
  "#fbbf24",
];

// 允许紧跟数值后的常见工程单位（用于 key=val 模式自动剥离单位）
const UNIT_RE = /^(?:°[CF]|[℃℉%]|(?:m|u|µ|n|p|k|M|G)?(?:Hz|V|A|W|Ω|Ohm|ohm|Pa|bar|mbar|s|ms|us|ns|m|mm|cm|km|g|mg|kg|N|Nm|deg|rad|rpm|RPM|dB|dBm|lux|ppm|ppb|K|C|F))(?=$|[\s,;)\]|/])/;

/** 剥离 ANSI 控制序列、时间戳与常见 RTOS / 传输日志前缀，保留有效载荷 */
export function stripAnsiAndPrefix(rawLine) {
  let s = String(rawLine ?? "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .trim();
  if (!s) return "";

  for (let i = 0; i < 6; i++) {
    const prev = s;
    // [2026-12-12 17:40:42.280] / [17:40:42.280] / [12345]
    s = s.replace(/^\[\s*(?:\d{4}[-/]\d{2}[-/]\d{2}[\sT])?\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\s*\]\s*/, "");
    // 裸时间戳 17:40:42.280 后面跟空格
    s = s.replace(/^(?:\d{4}[-/]\d{2}[-/]\d{2}[\sT])?\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\s+/, "");
    // 方向标记 [RX] [TX] <- -> RX: TX:
    s = s.replace(/^(?:\[\s*(?:RX|TX|IN|OUT|INFO|DEBUG|WARN|ERROR|LOG|DATA)\s*\]|(?:RX|TX)\s*:|<-|->)\s*/i, "");
    // ESP-IDF: I (12345) sensor:
    s = s.replace(/^[IWEDV]\s*\(\d+\)\s*[A-Za-z0-9_.-]+:\s*/, "");
    // RT-Thread / Zephyr: [I/sensor] / I/main main:
    s = s.replace(/^\[[IWEDV]\/[^\]]{1,32}\]\s*/, "");
    s = s.replace(/^[IWEDV]\/[A-Za-z0-9_.-]+\s+[A-Za-z0-9_.-]+:\s*/, "");
    if (s === prev) break;
  }
  return s.trim();
}

function isBadNumberFollow(rest) {
  if (!rest) return false;
  // 排除 0x1A2B / 0b1010、版本号 1.2.3、时间 17:40、日期 2026-12-12
  if (/^[xXbB][0-9a-fA-F]/.test(rest)) return true;
  if (/^\.[0-9]/.test(rest)) return true;
  if (/^[:/-][0-9]/.test(rest)) return true;
  return false;
}

function parseNumericToken(token) {
  const t = String(token || "").trim();
  if (!t) return null;
  const m = t.match(/^([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)(.*)$/);
  if (!m) return null;
  const rest = m[2];
  if (rest) {
    if (isBadNumberFollow(rest)) return null;
    const um = rest.match(UNIT_RE);
    if (!um || um[0].length !== rest.length) return null;
  }
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function dedupeEntries(entries) {
  const seen = new Map();
  const out = [];
  for (const item of entries) {
    if (!item || !Number.isFinite(item.value)) continue;
    const base = String(item.key || "CH").trim() || "CH";
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    out.push({
      key: count === 1 ? base : `${base}#${count}`,
      value: item.value,
    });
    if (out.length >= MAX_CHANNELS) break;
  }
  return out;
}

function parseJsonLine(clean) {
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const slice = clean.slice(start, end + 1);
  let parsed;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const entries = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      entries.push({ key: k, value: v });
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [subK, subV] of Object.entries(v)) {
        if (typeof subV === "number" && Number.isFinite(subV)) {
          entries.push({ key: `${k}.${subK}`, value: subV });
        }
      }
    }
    if (entries.length >= MAX_CHANNELS) break;
  }
  if (!entries.length) return null;
  return { entries: dedupeEntries(entries), format: "json" };
}

function parseKvLine(clean) {
  // 先判断 VOFA+ FireWater 单标签向量：`d: 1.23, 4.56, 7.89` 或 `adc:100,200,300`
  const fw = clean.match(/^([A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_.\-\u4e00-\u9fa5]{0,23})\s*:\s*(.+)$/);
  if (fw && !/[=:]/.test(fw[2])) {
    const tokens = fw[2].split(/[\s,;]+/).filter(Boolean);
    if (tokens.length >= 2 && tokens.length <= MAX_CHANNELS) {
      const nums = tokens.map(parseNumericToken);
      if (nums.every((n) => n !== null)) {
        const prefix = fw[1];
        return {
          entries: nums.map((value, idx) => ({ key: `${prefix}_${idx + 1}`, value })),
          format: "kv",
        };
      }
    }
  }

  const re = /(?:^|[\s,;(|\[{])([A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_.\-\u4e00-\u9fa5]{0,31})\s*[:=]\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)/g;
  const entries = [];
  let m;
  while ((m = re.exec(clean))) {
    const key = m[1];
    const numStr = m[2];
    const afterIdx = m.index + m[0].length;
    const after = clean.slice(afterIdx);
    if (isBadNumberFollow(after)) continue;
    // 允许紧跟分隔符、结束符或常见单位；拒绝像 `id=123abc` 这种混合串
    if (after && !/^[\s,;)\]|}]/.test(after) && !UNIT_RE.test(after)) continue;
    const value = Number(numStr);
    if (!Number.isFinite(value)) continue;
    entries.push({ key, value });
    if (entries.length >= MAX_CHANNELS) break;
  }
  if (!entries.length) return null;
  return { entries: dedupeEntries(entries), format: "kv" };
}

function parseCsvLine(clean) {
  let body = clean;
  let prefix = "";
  const tagged = clean.match(/^([A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_.\-\u4e00-\u9fa5]{0,23})\s*:\s*(.+)$/);
  if (tagged) {
    prefix = tagged[1];
    body = tagged[2].trim();
  }
  if (!body) return null;
  const tokens = body.split(/[\s,;]+/).filter(Boolean);
  if (!tokens.length || tokens.length > MAX_CHANNELS) return null;
  const nums = [];
  for (const tok of tokens) {
    const n = parseNumericToken(tok);
    if (n === null) return null;
    nums.push(n);
  }
  return {
    entries: nums.map((value, i) => ({
      key: prefix ? (nums.length === 1 ? prefix : `${prefix}_${i + 1}`) : `CH${i + 1}`,
      value,
    })),
    format: "csv",
  };
}

function parseRegexLine(clean, customRegex) {
  const pattern = String(customRegex || "").trim();
  if (!pattern) return null;
  let re;
  try {
    re = new RegExp(pattern, "g");
  } catch (error) {
    return { error: error && error.message ? error.message : String(error) };
  }
  const entries = [];
  let m;
  let hitCount = 0;
  while ((m = re.exec(clean)) !== null) {
    hitCount++;
    if (m.groups && Object.keys(m.groups).length) {
      for (const [k, rawVal] of Object.entries(m.groups)) {
        const v = parseNumericToken(rawVal);
        if (v !== null) entries.push({ key: k, value: v });
      }
    } else if (m.length > 1) {
      for (let i = 1; i < m.length; i++) {
        const v = parseNumericToken(m[i]);
        if (v !== null) entries.push({ key: `G${entries.length + 1}`, value: v });
      }
    } else {
      const v = parseNumericToken(m[0]);
      if (v !== null) entries.push({ key: `M${entries.length + 1}`, value: v });
    }
    if (entries.length >= MAX_CHANNELS || hitCount >= MAX_CHANNELS * 2) break;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (!entries.length) return null;
  return { entries: dedupeEntries(entries), format: "regex" };
}

/**
 * 解析单行遥测文本，返回 `{ entries: [{ key, value }], format }`、`{ error }` 或 `null`。
 */
export function parseTelemetryLine(rawLine, { mode = "auto", customRegex = "" } = {}) {
  const clean = stripAnsiAndPrefix(rawLine);
  if (!clean || clean.length > MAX_LINE_LEN) return null;
  if (mode === "json") return parseJsonLine(clean);
  if (mode === "kv") return parseKvLine(clean);
  if (mode === "csv") return parseCsvLine(clean);
  if (mode === "regex") return parseRegexLine(clean, customRegex);
  // auto: JSON -> KV -> CSV
  if (clean.includes("{") && clean.includes("}")) {
    const j = parseJsonLine(clean);
    if (j) return j;
  }
  const kv = parseKvLine(clean);
  if (kv) return kv;
  return parseCsvLine(clean);
}

/**
 * 按连接槽隔离的半行流式缓冲：
 * 解决串口/TCP 分片（如 `"12.3"` + `"4,56.78\r\n"` 或 `\r` + `\n` 跨包）截断数字的问题。
 */
export function createLineStreamBuffer(maxTail = MAX_LINE_LEN) {
  const tails = new Map();
  const pendingCr = new Set();

  function push(slotKey, chunk) {
    const key = String(slotKey ?? "default");
    let text = String(chunk ?? "");
    if (!text) return [];
    if (pendingCr.has(key)) {
      pendingCr.delete(key);
      if (text.startsWith("\n")) text = text.slice(1);
    }
    if (text.endsWith("\r")) pendingCr.add(key);

    const combined = (tails.get(key) || "") + text;
    const normalized = combined.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const parts = normalized.split("\n");
    let rem = parts.pop() || "";
    if (rem.length > maxTail) rem = rem.slice(-maxTail);
    if (rem) tails.set(key, rem);
    else tails.delete(key);
    return parts.filter((line) => line.length > 0);
  }

  function flush(slotKey) {
    const key = String(slotKey ?? "default");
    pendingCr.delete(key);
    const rem = tails.get(key) || "";
    tails.delete(key);
    return rem ? [rem] : [];
  }

  function clear(slotKey) {
    if (slotKey === undefined) {
      tails.clear();
      pendingCr.clear();
      return;
    }
    const key = String(slotKey);
    tails.delete(key);
    pendingCr.delete(key);
  }

  return { push, flush, clear };
}

function csvEscape(cell) {
  const s = String(cell ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 将通道曲线格式化为标准 RFC-4180 CSV */
export function formatChartCsv(xs, channels, xHeader = "sample") {
  const header = [csvEscape(xHeader), ...channels.map((ch) => csvEscape(ch.label || ch.key))].join(",");
  const rows = [header];
  const len = xs.length;
  for (let i = 0; i < len; i++) {
    const cols = [xs[i] ?? ""];
    for (const ch of channels) {
      const v = ch.values[i];
      cols.push(v === null || v === undefined || Number.isNaN(v) ? "" : v);
    }
    rows.push(cols.join(","));
  }
  return rows.join("\r\n") + "\r\n";
}

export function computeSeriesStats(values) {
  let min = Infinity;
  let max = -Infinity;
  let latest = null;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    latest = v;
    count++;
  }
  return { latest, min: count ? min : null, max: count ? max : null, count };
}

function formatNum(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs === 0) return "0";
  if (abs >= 10000 || (abs > 0 && abs < 0.001)) return v.toExponential(2);
  if (Number.isInteger(v)) return String(v);
  if (abs >= 100) return v.toFixed(1);
  if (abs >= 10) return v.toFixed(2);
  return v.toFixed(3);
}

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    const mode = ["auto", "csv", "kv", "json", "regex"].includes(raw.mode) ? raw.mode : "auto";
    const sampleMs = Math.min(1000, Math.max(16, Number(raw.sampleMs) || 50));
    const keep = Math.min(20000, Math.max(100, Number(raw.keep) || 2000));
    const xAxis = raw.xAxis === "time" ? "time" : "index";
    const customRegex = typeof raw.customRegex === "string" ? raw.customRegex.slice(0, 240) : "";
    return { mode, sampleMs, keep, xAxis, customRegex };
  } catch {
    return { mode: "auto", sampleMs: 50, keep: 2000, xAxis: "index", customRegex: "" };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch { /* ignore storage quota errors */ }
}

function resolveCanvasColor(cssValue, fallback) {
  try {
    const probe = document.createElement("span");
    probe.style.color = cssValue;
    probe.style.position = "fixed";
    probe.style.visibility = "hidden";
    document.body.appendChild(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved || fallback;
  } catch {
    return fallback;
  }
}

export function createLiveChart(ctx) {
  const {
    workEl,
    paramEl,
    getLang,
    ensureUPlot,
    getActiveSlotId,
    listSlots,
    getSlotLogLines,
    toast,
    saveFile,
    onError,
  } = ctx;

  const isEn = () => getLang() === "en";
  const pick = (zh, enText) => (isEn() ? enText : zh);

  const prefs = loadPrefs();
  const lineBuf = createLineStreamBuffer();

  // 核心绘图状态
  let chart = null;
  let buildPromise = null;
  let renderTimer = null;
  let demoTimer = null;
  let themeObserver = null;
  let resizeObserver = null;

  let sourceKey = "active"; // "active" | "main#<id>"
  let paused = false;
  let isZoomed = false;
  let dirty = false;
  let channelsDirty = false;
  let clearedByUser = false;
  let autoImportedOnce = false;

  let sampleSeq = 0;
  let startTsMs = 0;
  let xs = [];
  let relSec = [];
  /** @type {Array<{ key: string, label: string, color: string, hidden: boolean, values: Array<number|null> }>} */
  let channels = [];
  let channelByKey = new Map();

  let parsedLines = 0;
  let ignoredLines = 0;
  let lastIgnoredSample = "";
  let lastRegexError = "";
  let recentPointTimes = [];
  let demoTick = 0;

  // ── 1. 构建工作区 DOM 与右侧参数面板 DOM ────────────────────────
  function mountDom() {
    workEl.innerHTML = `
      <div class="ch-toolbar">
        <div class="ch-stat-group">
          <span id="ch-live-dot" class="ch-live-dot" aria-hidden="true"></span>
          <span id="ch-stat-pill" class="ch-stat-pill"></span>
          <span id="ch-ignored-badge" class="ch-ignored-badge" hidden></span>
        </div>
        <div class="ch-actions">
          <button id="ch-pause" class="btn small" type="button"></button>
          <button id="ch-reset-zoom" class="btn small" type="button"></button>
          <button id="ch-demo" class="btn small" type="button"></button>
          <button id="ch-import-log" class="btn small" type="button"></button>
          <button id="ch-export-csv" class="btn small" type="button"></button>
          <button id="ch-export-png" class="btn small" type="button"></button>
          <button id="ch-clear" class="btn small danger" type="button"></button>
        </div>
      </div>
      <div class="ch-stage">
        <div id="chart-box" class="chartbox"></div>
        <div id="ch-empty" class="ch-empty">
          <div class="ch-empty-card">
            <div class="ch-empty-head">
              <span class="ch-empty-eyebrow">LIVE TELEMETRY PLOT</span>
              <h3 id="ch-empty-title"></h3>
              <p id="ch-empty-sub" class="hint"></p>
            </div>
            <div class="ch-empty-formats">
              <div class="ch-fmt-chip">
                <span class="ch-fmt-tag" id="ch-fmt-csv-tag"></span>
                <code>1.23, 4.56, 7.89</code>
              </div>
              <div class="ch-fmt-chip">
                <span class="ch-fmt-tag" id="ch-fmt-kv-tag"></span>
                <code>temp=25.3, hum=60.1</code>
              </div>
              <div class="ch-fmt-chip">
                <span class="ch-fmt-tag" id="ch-fmt-json-tag"></span>
                <code>{"v": 3.30, "i": 0.12}</code>
              </div>
            </div>
            <div id="ch-empty-diag" class="ch-empty-diag" hidden></div>
            <div class="ch-empty-acts">
              <button id="ch-empty-demo" class="btn primary" type="button"></button>
              <button id="ch-empty-import" class="btn" type="button"></button>
            </div>
            <div id="ch-empty-tip" class="ch-empty-tip"></div>
          </div>
        </div>
      </div>
    `;

    paramEl.innerHTML = `
      <div class="cardtitle" id="ch-p-title-src"></div>
      <div class="field">
        <label for="ch-source" id="ch-l-source"></label>
        <select id="ch-source"></select>
      </div>
      <div class="field">
        <label for="ch-mode" id="ch-l-mode"></label>
        <select id="ch-mode">
          <option value="auto"></option>
          <option value="csv"></option>
          <option value="kv"></option>
          <option value="json"></option>
          <option value="regex"></option>
        </select>
      </div>
      <div id="ch-regex-wrap" class="ch-regex-wrap" hidden>
        <label for="ch-regex" id="ch-l-regex"></label>
        <input id="ch-regex" type="text" spellcheck="false" />
        <div id="ch-regex-err" class="ch-regex-err" hidden></div>
      </div>
      <div class="field">
        <label for="ch-xaxis" id="ch-l-xaxis"></label>
        <select id="ch-xaxis">
          <option value="index"></option>
          <option value="time"></option>
        </select>
      </div>
      <div class="field">
        <label for="ch-sample" id="ch-l-sample"></label>
        <div class="inline">
          <input id="ch-sample" type="number" min="16" max="1000" step="10" class="num" />
          <span class="lb">ms</span>
        </div>
      </div>
      <div class="field">
        <label for="ch-keep" id="ch-l-keep"></label>
        <div class="inline">
          <input id="ch-keep" type="number" min="100" max="20000" step="100" class="num" />
          <span class="lb" id="ch-l-pts"></span>
        </div>
      </div>
      <div class="field ch-src-row">
        <label id="ch-l-status"></label>
        <span id="ch-src" class="lb"></span>
      </div>
      <div class="ch-ch-head">
        <span class="cardtitle" id="ch-p-title-ch"></span>
        <button id="ch-show-all" class="btn small" type="button"></button>
      </div>
      <div id="ch-ch-list" class="ch-ch-list grow"></div>
    `;
  }

  const q = (id) => document.getElementById(id);

  function isVisible() {
    return !!workEl && !workEl.hidden && !workEl.closest("[hidden]");
  }

  function applyTexts() {
    q("ch-pause").textContent = paused ? pick("继续", "Resume") : pick("暂停", "Pause");
    q("ch-pause").classList.toggle("primary", paused);
    q("ch-reset-zoom").textContent = pick("复位缩放", "Reset Zoom");
    q("ch-reset-zoom").classList.toggle("primary", isZoomed);
    q("ch-demo").textContent = demoTimer ? pick("停止演示", "Stop Demo") : pick("演示波形", "Demo Wave");
    q("ch-demo").classList.toggle("primary", !!demoTimer);
    q("ch-import-log").textContent = pick("导入日志", "Import Log");
    q("ch-export-csv").textContent = pick("导出 CSV", "CSV");
    q("ch-export-png").textContent = pick("导出 PNG", "PNG");
    q("ch-clear").textContent = pick("清空", "Clear");

    q("ch-empty-title").textContent = pick("等待数值遥测数据", "Waiting for Numeric Telemetry");
    q("ch-empty-sub").textContent = pick(
      "连接串口 / TCP / SSH 后，设备每行发送数字即可自动绘图；也可直接启动内置演示波形体验。",
      "Connect Serial / TCP / SSH and send numeric lines to plot automatically, or start the built-in demo waveform.",
    );
    q("ch-fmt-csv-tag").textContent = pick("CSV / 空格", "CSV / Space");
    q("ch-fmt-kv-tag").textContent = pick("键值 (自动命名)", "Key=Val (Auto-named)");
    q("ch-fmt-json-tag").textContent = "JSON";
    q("ch-empty-demo").textContent = pick("▶ 启动演示波形", "▶ Start Demo Wave");
    q("ch-empty-import").textContent = pick("从当前日志导入", "Import Current Log");
    q("ch-empty-tip").textContent = pick(
      "提示：框选波形可放大局部，双击画布或点「复位缩放」恢复自动跟随。",
      "Tip: Drag across the plot to zoom; double-click or press Reset Zoom to resume auto-follow.",
    );

    q("ch-p-title-src").textContent = pick("数据源与解析", "Source & Parser");
    q("ch-l-source").textContent = pick("数据源", "Source");
    q("ch-l-mode").textContent = pick("解析格式", "Format");
    const modeSel = q("ch-mode");
    const modeLabels = [
      pick("自动识别 (推荐)", "Auto-detect (Recommended)"),
      pick("CSV / 空格数字", "CSV / Whitespace"),
      pick("键值 key=val / key:val", "Key-Value (key=val)"),
      pick("JSON 数值对象", "JSON Object"),
      pick("自定义正则", "Custom Regex"),
    ];
    Array.from(modeSel.options).forEach((opt, i) => {
      if (modeLabels[i]) opt.textContent = modeLabels[i];
    });
    q("ch-l-regex").textContent = pick("正则表达式（捕获组提取数字）", "Regex (capture groups extract numbers)");
    q("ch-regex").placeholder = pick("如 temp=([\\d.-]+).*hum=([\\d.-]+)", "e.g. temp=([\\d.-]+).*hum=([\\d.-]+)");
    q("ch-l-xaxis").textContent = pick("横轴", "X Axis");
    const xSel = q("ch-xaxis");
    xSel.options[0].textContent = pick("样本序号 (#)", "Sample Index (#)");
    xSel.options[1].textContent = pick("相对时间 (s)", "Elapsed Time (s)");
    q("ch-l-sample").textContent = pick("刷新间隔", "Refresh");
    q("ch-l-keep").textContent = pick("保留点数", "Window");
    q("ch-l-pts").textContent = pick("点", "pts");
    q("ch-l-status").textContent = pick("统计", "Status");
    q("ch-p-title-ch").textContent = pick("通道", "Channels");
    const anyHidden = channels.some((c) => c.hidden);
    q("ch-show-all").textContent = anyHidden ? pick("全部显示", "Show All") : pick("全部隐藏", "Hide All");
    q("ch-show-all").disabled = channels.length === 0;

    refreshSources();
    updateStatusUi();
    renderChannelList();
  }

  function refreshSources() {
    const sel = q("ch-source");
    if (!sel) return;
    const slots = listSlots() || [];
    const prev = sourceKey;
    sel.innerHTML = "";

    const activeOpt = document.createElement("option");
    activeOpt.value = "active";
    const activeSlot = slots.find((s) => s.active);
    activeOpt.textContent = activeSlot
      ? `${pick("跟随当前主连接", "Follow Active Tab")} (${activeSlot.displayName})`
      : pick("跟随当前主连接", "Follow Active Tab");
    sel.appendChild(activeOpt);

    for (const s of slots) {
      const opt = document.createElement("option");
      opt.value = s.conn || `main#${s.id}`;
      const prefix = s.connected ? "● " : "";
      opt.textContent = `${prefix}${s.displayName}`;
      sel.appendChild(opt);
    }

    const exists = Array.from(sel.options).some((o) => o.value === prev);
    sourceKey = exists ? prev : "active";
    sel.value = sourceKey;
  }

  function resolveTargetSlotId() {
    if (sourceKey === "active") return Number(getActiveSlotId()) || 1;
    const m = sourceKey.match(/^main#(\d+)$/);
    return m ? Number(m[1]) : Number(getActiveSlotId()) || 1;
  }

  function matchesSlot(slotId) {
    if (sourceKey === "active") return Number(slotId) === (Number(getActiveSlotId()) || 1);
    return sourceKey === `main#${Number(slotId)}`;
  }

  function currentXData() {
    return prefs.xAxis === "time" ? relSec : xs;
  }

  function computeRateHz() {
    const now = Date.now();
    while (recentPointTimes.length && now - recentPointTimes[0] > 2000) {
      recentPointTimes.shift();
    }
    if (recentPointTimes.length < 2) return 0;
    const span = (now - recentPointTimes[0]) / 1000;
    if (span <= 0.05) return 0;
    return recentPointTimes.length / span;
  }

  function updateStatusUi() {
    const hasData = xs.length > 0 && channels.length > 0;
    const emptyEl = q("ch-empty");
    if (emptyEl) emptyEl.hidden = hasData;

    const dot = q("ch-live-dot");
    if (dot) {
      dot.classList.toggle("demo", !!demoTimer && !paused);
      dot.classList.toggle("live", !demoTimer && hasData && !paused && computeRateHz() > 0);
      dot.classList.toggle("paused", paused);
    }

    const hz = computeRateHz();
    const ratePart = hz >= 0.5 ? ` · ${hz >= 10 ? hz.toFixed(0) : hz.toFixed(1)} Hz` : "";
    const stateTag = paused
      ? ` · ${pick("已暂停", "Paused")}`
      : demoTimer
        ? ` · ${pick("演示中", "Demo")}`
        : "";
    const summary = hasData
      ? `${channels.length} ${pick("通道", "ch")} · ${xs.length} ${pick("点", "pts")}${ratePart}${stateTag}`
      : pick("等待数据…", "Waiting for data…");
    const pill = q("ch-stat-pill");
    if (pill) pill.textContent = summary;
    const srcSpan = q("ch-src");
    if (srcSpan) srcSpan.textContent = hasData ? `${channels.length} ${pick("通道", "ch")} / ${xs.length} ${pick("点", "pts")}` : pick("等待数据…", "Waiting…");

    const igBadge = q("ch-ignored-badge");
    if (igBadge) {
      if (ignoredLines > 0) {
        igBadge.hidden = false;
        igBadge.textContent = pick(`已跳过 ${ignoredLines} 行非数值`, `${ignoredLines} non-numeric skipped`);
        delete igBadge.dataset.tip;
        igBadge.title = lastIgnoredSample
          ? pick(`最近跳过行：${lastIgnoredSample}`, `Last skipped: ${lastIgnoredSample}`)
          : "";
      } else {
        igBadge.hidden = true;
      }
    }

    const diag = q("ch-empty-diag");
    if (diag) {
      if (!hasData && ignoredLines > 0) {
        diag.hidden = false;
        const snippet = lastIgnoredSample.length > 68 ? `${lastIgnoredSample.slice(0, 68)}…` : lastIgnoredSample;
        diag.textContent = pick(
          `已收到 ${ignoredLines} 行文本，但当前模式未解析出数值（示例：${snippet}）。可尝试切换「解析格式」或使用「自定义正则」。`,
          `Received ${ignoredLines} line(s), none matched current parser (e.g. ${snippet}). Try switching Format or Custom Regex.`,
        );
      } else {
        diag.hidden = true;
      }
    }

    const errEl = q("ch-regex-err");
    if (errEl) {
      errEl.hidden = !lastRegexError;
      errEl.textContent = lastRegexError ? `${pick("正则语法错误：", "Regex error: ")}${lastRegexError}` : "";
    }

    const csvBtn = q("ch-export-csv");
    const pngBtn = q("ch-export-png");
    if (csvBtn) csvBtn.disabled = !hasData;
    if (pngBtn) pngBtn.disabled = !hasData;
  }

  function ensureChannel(key) {
    let ch = channelByKey.get(key);
    if (ch) return ch;
    if (channels.length >= MAX_CHANNELS) return null;
    const idx = channels.length;
    ch = {
      key,
      label: key,
      color: CHART_PALETTE[idx % CHART_PALETTE.length],
      hidden: false,
      values: new Array(xs.length).fill(null),
    };
    channels.push(ch);
    channelByKey.set(key, ch);
    channelsDirty = true;
    return ch;
  }

  function appendEntries(entries, tsMs = Date.now()) {
    if (!entries || !entries.length) return false;
    if (!startTsMs) startTsMs = tsMs;
    const rowChannels = [];
    for (const item of entries) {
      const ch = ensureChannel(item.key);
      if (ch) rowChannels.push([ch, item.value]);
    }
    if (!rowChannels.length) return false;

    sampleSeq++;
    xs.push(sampleSeq);
    const rawSec = Number(((tsMs - startTsMs) / 1000).toFixed(3));
    const prevSec = relSec.length ? relSec[relSec.length - 1] : -Infinity;
    // 同毫秒批量到达的多行串口拆包也保持严格递增，避免时间轴模式下折线垂直重叠
    relSec.push(rawSec > prevSec ? rawSec : Number((prevSec + 0.001).toFixed(3)));
    for (const ch of channels) ch.values.push(null);
    const lastIdx = xs.length - 1;
    for (const [ch, val] of rowChannels) ch.values[lastIdx] = val;

    parsedLines++;
    recentPointTimes.push(tsMs);
    trimToKeep();
    dirty = true;
    return true;
  }

  function trimToKeep() {
    const keep = Math.max(100, Math.min(20000, Number(prefs.keep) || 2000));
    if (xs.length > keep) {
      const cut = xs.length - keep;
      xs = xs.slice(cut);
      relSec = relSec.slice(cut);
      for (const ch of channels) ch.values = ch.values.slice(cut);
    }
  }

  function ingestLine(line, tsMs = Date.now()) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return false;
    const res = parseTelemetryLine(trimmed, { mode: prefs.mode, customRegex: prefs.customRegex });
    if (res && res.error) {
      lastRegexError = res.error;
      dirty = true;
      return false;
    }
    lastRegexError = "";
    if (!res || !res.entries.length) {
      ignoredLines++;
      lastIgnoredSample = stripAnsiAndPrefix(trimmed) || trimmed;
      dirty = true;
      return false;
    }
    return appendEntries(res.entries, tsMs);
  }

  function feed(slotId, text) {
    if (!text) return;
    const sid = Number(slotId) || 1;
    const lines = lineBuf.push(`main#${sid}`, text);
    if (!lines.length) return;
    if (!matchesSlot(sid)) return;
    if (paused || demoTimer) return;
    clearedByUser = false;
    const now = Date.now();
    for (const line of lines) ingestLine(line, now);
  }

  // ── 2. uPlot 构建、主题自适应配色与缩放锁定 ──────────────────────
  function buildPlotOptions() {
    const box = q("chart-box");
    const w = Math.max(240, (box?.clientWidth || 640));
    const h = Math.max(200, (box?.clientHeight || 340) - 34);
    const axisStroke = resolveCanvasColor("hsl(var(--muted-foreground))", "#8b98a8");
    const gridStroke = resolveCanvasColor("hsl(var(--border) / 0.35)", "rgba(139,152,168,0.16)");
    const tickStroke = resolveCanvasColor("hsl(var(--border) / 0.45)", "rgba(139,152,168,0.22)");

    return {
      width: w,
      height: h,
      scales: {
        x: { time: false },
      },
      series: [
        { label: prefs.xAxis === "time" ? "t (s)" : "#" },
        ...channels.map((ch) => ({
          label: ch.label || ch.key,
          stroke: ch.color,
          width: 1.75,
          show: !ch.hidden,
          points: { show: false },
        })),
      ],
      axes: [
        {
          stroke: axisStroke,
          grid: { stroke: gridStroke, width: 1 },
          ticks: { stroke: tickStroke, width: 1 },
          font: "11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        },
        {
          stroke: axisStroke,
          grid: { stroke: gridStroke, width: 1 },
          ticks: { stroke: tickStroke, width: 1 },
          font: "11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
          size: 56,
        },
      ],
      legend: { show: true },
      cursor: {
        drag: { x: true, y: false, uni: 12 },
      },
      hooks: {
        setSelect: [
          (u) => {
            if (u.select && u.select.width > 4) {
              isZoomed = true;
              const btn = q("ch-reset-zoom");
              if (btn) btn.classList.add("primary");
            }
          },
        ],
      },
    };
  }

  async function rebuildChart() {
    if (buildPromise) return buildPromise;
    buildPromise = (async () => {
      const box = q("chart-box");
      if (!box) return;
      if (chart) {
        chart.destroy();
        chart = null;
      }
      if (!channels.length || !xs.length || !box.clientWidth) return;
      try {
        const Plot = await ensureUPlot();
        if (!channels.length || !xs.length || !box.clientWidth) return;
        const data = [currentXData(), ...channels.map((ch) => ch.values)];
        chart = new Plot(buildPlotOptions(), data, box);
        channelsDirty = false;
      } catch (error) {
        onError?.(error);
      }
    })().finally(() => {
      buildPromise = null;
    });
    return buildPromise;
  }

  function resize() {
    const box = q("chart-box");
    if (!box || !isVisible()) return;
    if (!chart) {
      if (channels.length && xs.length) void rebuildChart();
      return;
    }
    const w = Math.max(240, box.clientWidth || 640);
    const h = Math.max(200, (box.clientHeight || 340) - 34);
    chart.setSize({ width: w, height: h });
  }

  function resetZoom() {
    isZoomed = false;
    const btn = q("ch-reset-zoom");
    if (btn) btn.classList.remove("primary");
    if (chart && xs.length) {
      chart.setData([currentXData(), ...channels.map((ch) => ch.values)], true);
    }
  }

  // ── 3. 通道控制卡片（颜色、内联重命名、显隐、实时数值统计） ────────
  function renderChannelList() {
    const list = q("ch-ch-list");
    if (!list) return;
    const showAllBtn = q("ch-show-all");
    if (showAllBtn) {
      const anyHidden = channels.some((c) => c.hidden);
      showAllBtn.textContent = anyHidden ? pick("全部显示", "Show All") : pick("全部隐藏", "Hide All");
      showAllBtn.disabled = channels.length === 0;
    }

    if (!channels.length) {
      list.innerHTML = `<div class="ch-ch-empty">${pick("收到数值后自动生成通道", "Channels appear automatically once numeric data arrives")}</div>`;
      return;
    }

    // 避免输入框聚焦编辑时重建 DOM 打断输入：若通道数一致，仅局部更新数值！
    const existingRows = list.querySelectorAll(".ch-ch-row");
    if (existingRows.length === channels.length) {
      let matchAll = true;
      existingRows.forEach((row, i) => {
        if (row.dataset.key !== channels[i].key) matchAll = false;
      });
      if (matchAll) {
        updateChannelStatsOnly(existingRows);
        return;
      }
    }

    list.innerHTML = "";
    channels.forEach((ch, idx) => {
      const stats = computeSeriesStats(ch.values);
      const row = document.createElement("div");
      row.className = "ch-ch-row" + (ch.hidden ? " is-hidden" : "");
      row.dataset.key = ch.key;

      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = !ch.hidden;
      chk.title = pick("显示或隐藏通道", "Toggle channel visibility");
      chk.onchange = () => {
        ch.hidden = !chk.checked;
        row.classList.toggle("is-hidden", ch.hidden);
        if (chart && chart.series[idx + 1]) chart.setSeries(idx + 1, { show: !ch.hidden });
        const anyH = channels.some((c) => c.hidden);
        if (showAllBtn) showAllBtn.textContent = anyH ? pick("全部显示", "Show All") : pick("全部隐藏", "Hide All");
      };

      const colorInput = document.createElement("input");
      colorInput.type = "color";
      colorInput.className = "ch-color";
      colorInput.value = ch.color;
      colorInput.title = pick("点击修改曲线颜色", "Change curve color");
      colorInput.oninput = () => {
        ch.color = colorInput.value;
        if (chart) void rebuildChart();
      };

      const meta = document.createElement("div");
      meta.className = "ch-ch-meta";

      const nameRow = document.createElement("div");
      nameRow.className = "ch-ch-top";

      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.className = "ch-name";
      nameInput.value = ch.label;
      nameInput.maxLength = 28;
      nameInput.title = pick("点击重命名通道", "Rename channel");
      nameInput.onchange = () => {
        const next = nameInput.value.trim() || ch.key;
        ch.label = next;
        nameInput.value = next;
        if (chart) void rebuildChart();
      };

      const curSpan = document.createElement("span");
      curSpan.className = "ch-val-cur";
      curSpan.textContent = formatNum(stats.latest);

      nameRow.append(nameInput, curSpan);

      const rangeSpan = document.createElement("div");
      rangeSpan.className = "ch-val-range";
      rangeSpan.textContent = `${pick("最小", "min")} ${formatNum(stats.min)} · ${pick("最大", "max")} ${formatNum(stats.max)}`;

      meta.append(nameRow, rangeSpan);
      row.append(chk, colorInput, meta);
      list.appendChild(row);
    });
  }

  function updateChannelStatsOnly(rows) {
    rows.forEach((row, idx) => {
      const ch = channels[idx];
      if (!ch) return;
      const stats = computeSeriesStats(ch.values);
      const cur = row.querySelector(".ch-val-cur");
      const rng = row.querySelector(".ch-val-range");
      if (cur) cur.textContent = formatNum(stats.latest);
      if (rng) rng.textContent = `${pick("最小", "min")} ${formatNum(stats.min)} · ${pick("最大", "max")} ${formatNum(stats.max)}`;
    });
  }

  // ── 4. 定时刷新循环（刷新间隔修改立即生效） ────────────────────────
  function flushFrame() {
    if (!dirty) return;
    if (!isVisible()) return;
    dirty = false;
    updateStatusUi();
    renderChannelList();
    if (!channels.length || !xs.length) {
      if (chart) {
        chart.destroy();
        chart = null;
      }
      return;
    }
    if (!chart || channelsDirty || chart.series.length - 1 !== channels.length) {
      void rebuildChart();
    } else {
      chart.setData([currentXData(), ...channels.map((ch) => ch.values)], !isZoomed);
    }
  }

  function scheduleRenderTimer() {
    if (renderTimer) clearInterval(renderTimer);
    const ms = Math.max(16, Math.min(1000, Number(prefs.sampleMs) || 50));
    renderTimer = setInterval(flushFrame, ms);
  }

  // ── 5. 操作：演示波形 / 从日志导入 / 暂停 / 导出 / 清空 ─────────────
  function stopDemo() {
    if (!demoTimer) return;
    clearInterval(demoTimer);
    demoTimer = null;
    applyTexts();
  }

  function toggleDemo() {
    if (demoTimer) {
      stopDemo();
      toast(pick("演示波形已停止", "Demo waveform stopped"));
      return;
    }
    if (paused) paused = false;
    clearedByUser = false;
    // 若当前已有非演示数据则先清空，避免通道混淆
    if (channels.length && !channels.some((c) => c.key === "temp")) {
      resetDataOnly();
    }
    demoTick = 0;
    const stepDemo = (tsOverride) => {
      if (paused) return;
      const t = demoTick * 0.08;
      const temp = Number((25 + 4.2 * Math.sin(t) + (Math.random() - 0.5) * 0.18).toFixed(3));
      const pidOut = Number((18 + 6.5 * Math.cos(t * 0.7) + 1.5 * Math.sin(t * 2.1)).toFixed(3));
      const volt = Number((3.3 + 0.12 * (Math.sin(t * 1.6) >= 0 ? 1 : -1) + (Math.random() - 0.5) * 0.02).toFixed(3));
      ingestLine(`temp=${temp}C, pid=${pidOut}, vcc=${volt}V`, typeof tsOverride === "number" ? tsOverride : Date.now());
      demoTick++;
    };
    // 立刻预热 40 个点让用户秒见流畅波形（时间轴均匀展开），再按 20Hz 持续推送
    const now = Date.now();
    for (let i = 0; i < 40; i++) stepDemo(now - (40 - i) * 50);
    flushFrame();
    demoTimer = setInterval(() => stepDemo(), 50);
    applyTexts();
    toast(pick("已启动演示波形（温度 / PID / 电压）", "Demo waveform started (temp / pid / vcc)"));
  }

  function importFromLog({ silentEmpty = false } = {}) {
    if (demoTimer) stopDemo();
    const slotId = resolveTargetSlotId();
    const rawLines = getSlotLogLines ? getSlotLogLines(slotId) : [];
    if (!rawLines || !rawLines.length) {
      if (!silentEmpty) toast(pick("当前数据源日志为空", "No log lines in selected source"), true);
      return 0;
    }
    const candidateLines = [];
    for (const chunk of rawLines) {
      for (const line of String(chunk || "").split(/\r?\n/)) {
        if (line.trim()) candidateLines.push(line);
      }
    }
    // 预扫描检查是否有可解析行，避免覆盖已有数据
    let matched = 0;
    const parsedBatch = [];
    for (const line of candidateLines) {
      const r = parseTelemetryLine(line, { mode: prefs.mode, customRegex: prefs.customRegex });
      if (r && r.entries && r.entries.length) {
        parsedBatch.push(r.entries);
        matched++;
      }
    }
    if (!matched) {
      if (!silentEmpty) {
        toast(pick("当前日志中未找到符合解析格式的数值行", "No numeric lines matched the active parser"), true);
      }
      return 0;
    }
    resetDataOnly();
    clearedByUser = false;
    const baseMs = Date.now() - parsedBatch.length * 20;
    parsedBatch.forEach((entries, idx) => appendEntries(entries, baseMs + idx * 20));
    dirty = true;
    flushFrame();
    if (!silentEmpty) {
      toast(pick(`已从日志导入 ${matched} 个采样点`, `Imported ${matched} samples from log`));
    }
    return matched;
  }

  function resetDataOnly() {
    sampleSeq = 0;
    startTsMs = 0;
    xs = [];
    relSec = [];
    channels = [];
    channelByKey = new Map();
    parsedLines = 0;
    ignoredLines = 0;
    lastIgnoredSample = "";
    lastRegexError = "";
    recentPointTimes = [];
    isZoomed = false;
    channelsDirty = true;
    lineBuf.clear();
    if (chart) {
      chart.destroy();
      chart = null;
    }
  }

  function clear() {
    stopDemo();
    resetDataOnly();
    clearedByUser = true;
    dirty = false;
    applyTexts();
    toast(pick("图表已清空", "Chart cleared"));
  }

  async function saveChartFile({ defaultPath, filters, content, binary }) {
    if (saveFile) return saveFile({ defaultPath, filters, content, binary });
    const blob = new Blob([content], { type: binary ? "image/png" : "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = defaultPath || (binary ? "chart.png" : "chart.csv");
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }

  async function exportCsv() {
    if (!xs.length || !channels.length) return;
    const csv = formatChartCsv(currentXData(), channels, prefs.xAxis === "time" ? "time_s" : "sample");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const saved = await saveChartFile({
      defaultPath: `kdock-chart-${stamp}.csv`,
      filters: [{ name: "CSV", extensions: ["csv"] }],
      content: csv,
      binary: false,
    });
    if (saved) toast(pick("已导出 CSV", "CSV exported"));
  }

  async function exportPng() {
    if (!chart || !chart.ctx || !chart.ctx.canvas) return;
    const srcCanvas = chart.ctx.canvas;
    const pad = 18;
    const headerH = 28;
    const out = document.createElement("canvas");
    out.width = srcCanvas.width + pad * 2;
    out.height = srcCanvas.height + pad * 2 + headerH;
    const c = out.getContext("2d");
    c.fillStyle = resolveCanvasColor("var(--surface-1)", "#141923");
    c.fillRect(0, 0, out.width, out.height);

    // 顶部图例条
    c.font = "600 13px system-ui, -apple-system, sans-serif";
    let lx = pad;
    const ly = pad + 14;
    for (const ch of channels) {
      if (ch.hidden) continue;
      c.fillStyle = ch.color;
      c.fillRect(lx, ly - 9, 10, 10);
      lx += 14;
      c.fillStyle = resolveCanvasColor("hsl(var(--foreground))", "#e2e8f0");
      const label = ch.label || ch.key;
      c.fillText(label, lx, ly);
      lx += c.measureText(label).width + 16;
      if (lx > out.width - 80) break;
    }

    c.drawImage(srcCanvas, pad, pad + headerH);
    const dataUrl = out.toDataURL("image/png");
    const binStr = atob(dataUrl.split(",")[1]);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const saved = await saveChartFile({
      defaultPath: `kdock-chart-${stamp}.png`,
      filters: [{ name: "PNG", extensions: ["png"] }],
      content: bytes,
      binary: true,
    });
    if (saved) toast(pick("已导出 PNG", "PNG exported"));
  }

  // ── 6. 绑定交互事件 ──────────────────────────────────────────────
  function bindEvents() {
    q("ch-pause").onclick = () => {
      paused = !paused;
      applyTexts();
      if (!paused) flushFrame();
    };
    q("ch-reset-zoom").onclick = resetZoom;
    q("ch-demo").onclick = toggleDemo;
    q("ch-empty-demo").onclick = toggleDemo;
    q("ch-import-log").onclick = () => importFromLog({ silentEmpty: false });
    q("ch-empty-import").onclick = () => importFromLog({ silentEmpty: false });
    q("ch-export-csv").onclick = () => void exportCsv();
    q("ch-export-png").onclick = () => void exportPng();
    q("ch-clear").onclick = clear;

    q("ch-source").onchange = () => {
      sourceKey = q("ch-source").value || "active";
      lineBuf.clear();
      updateStatusUi();
    };

    const syncRegexVis = () => {
      q("ch-regex-wrap").hidden = prefs.mode !== "regex";
    };
    q("ch-mode").value = prefs.mode;
    syncRegexVis();
    q("ch-mode").onchange = () => {
      prefs.mode = q("ch-mode").value;
      lastRegexError = "";
      savePrefs(prefs);
      syncRegexVis();
      updateStatusUi();
    };

    q("ch-regex").value = prefs.customRegex;
    q("ch-regex").oninput = () => {
      prefs.customRegex = q("ch-regex").value;
      savePrefs(prefs);
      // 实时校验正则语法
      if (prefs.customRegex.trim()) {
        try {
          new RegExp(prefs.customRegex, "g");
          lastRegexError = "";
        } catch (err) {
          lastRegexError = err && err.message ? err.message : String(err);
        }
      } else {
        lastRegexError = "";
      }
      updateStatusUi();
    };

    q("ch-xaxis").value = prefs.xAxis;
    q("ch-xaxis").onchange = () => {
      prefs.xAxis = q("ch-xaxis").value === "time" ? "time" : "index";
      savePrefs(prefs);
      if (chart && xs.length) void rebuildChart();
    };

    q("ch-sample").value = String(prefs.sampleMs);
    q("ch-sample").onchange = () => {
      prefs.sampleMs = Math.max(16, Math.min(1000, Number(q("ch-sample").value) || 50));
      q("ch-sample").value = String(prefs.sampleMs);
      savePrefs(prefs);
      scheduleRenderTimer();
    };

    q("ch-keep").value = String(prefs.keep);
    q("ch-keep").onchange = () => {
      prefs.keep = Math.max(100, Math.min(20000, Number(q("ch-keep").value) || 2000));
      q("ch-keep").value = String(prefs.keep);
      savePrefs(prefs);
      trimToKeep();
      dirty = true;
      flushFrame();
    };

    q("ch-show-all").onclick = () => {
      const anyHidden = channels.some((c) => c.hidden);
      const nextHidden = !anyHidden;
      channels.forEach((ch, idx) => {
        ch.hidden = nextHidden;
        if (chart && chart.series[idx + 1]) chart.setSeries(idx + 1, { show: !nextHidden });
      });
      // 强制重建行列表同步复选框状态
      const list = q("ch-ch-list");
      if (list) list.innerHTML = "";
      renderChannelList();
    };

    // 双击画布快速复位缩放
    q("chart-box").addEventListener("dblclick", resetZoom);

    // 响应容器大小变化（拖拽分栏 / 窗口缩放）
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (isVisible()) resize();
      });
      resizeObserver.observe(q("chart-box"));
    }

    // 监听明暗主题切换，自动重绘坐标轴与网格色
    if (typeof MutationObserver !== "undefined") {
      themeObserver = new MutationObserver(() => {
        if (chart && isVisible()) void rebuildChart();
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-mode", "data-preset", "data-palette", "data-scheme", "class"],
      });
    }
  }

  mountDom();
  bindEvents();
  applyTexts();
  scheduleRenderTimer();

  function onShow() {
    refreshSources();
    // 首次打开且尚未收到数据时，若当前连接已有可解析历史行，自动回填让用户立刻看到曲线
    if (!xs.length && !clearedByUser && !autoImportedOnce) {
      autoImportedOnce = true;
      importFromLog({ silentEmpty: true });
    }
    dirty = true;
    flushFrame();
    requestAnimationFrame(() => resize());
  }

  function destroy() {
    stopDemo();
    if (renderTimer) clearInterval(renderTimer);
    resizeObserver?.disconnect();
    themeObserver?.disconnect();
    if (chart) chart.destroy();
  }

  return {
    feed,
    onShow,
    resize,
    refreshSources,
    applyLang: applyTexts,
    toggleDemo,
    importFromLog,
    clear,
    resetZoom,
    getState: () => ({
      sourceKey,
      mode: prefs.mode,
      sampleMs: prefs.sampleMs,
      keep: prefs.keep,
      xAxis: prefs.xAxis,
      paused,
      isZoomed,
      demoRunning: !!demoTimer,
      points: xs.length,
      parsedLines,
      ignoredLines,
      channels: channels.map((c) => ({ key: c.key, label: c.label, color: c.color, hidden: c.hidden })),
    }),
    destroy,
  };
}
