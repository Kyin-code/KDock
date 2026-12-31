/**
 * 实时图表（Live Telemetry Plotter）懒加载模块：
 * - 多格式自动解析：CSV/空格/分号、key=val / key:val（VOFA+ / Arduino 风格，自动去单位并提取通道名）、
 *   JSON 数值对象、带时间戳/日志头的混合输出、以及自定义正则；
 * - 支持直接导入本地数据文件（CSV/TSV 含表头、KDock 会话 JSONL/CSV、JSON 数组、纯文本日志）；
 * - 支持与传输页「加载会话」联动同步生成历史波形，同时按连接槽 + 快照边界严格隔离：
 *   · 每个传输标签页（main#1 / main#2 ...）各自拥有独立的数据仓库，切标签绝不串台混流；
 *   · 历史会话 / 文件导入进入锁定快照边界，免疫所有串口/TCP/SSH 实时包干扰，可一键「返回实时流」；
 *   · 演示波形同样运行在独立仓库，停止演示后原有串口波形完好无损。
 */

const PREFS_KEY = "kdock_live_chart_prefs";
const MAX_CHANNELS = 32;
const MAX_LINE_LEN = 2048;
const MAX_IMPORT_POINTS = 50000;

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
const X_HEADER_RE = /^(?:#|idx|index|sample|samples|seq|step|n|x|t|time|time_s|time_sec|sec|secs|seconds|time_ms|ms|ts|ts_ms|timestamp|elapsed|elapsed_s|样本|序号|时间)$/i;
const X_TIME_HEADER_RE = /^(?:t|time|time_s|time_sec|sec|secs|seconds|time_ms|ms|ts|ts_ms|timestamp|elapsed|elapsed_s|时间)$/i;
const X_MS_HEADER_RE = /^(?:time_ms|ms|ts_ms|timestamp)$/i;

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
    s = s.replace(/^\[\s*(?:\d{4}[-/]\d{2}[-/]\d{2}[\sT])?\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\s*\]\s*/, "");
    s = s.replace(/^(?:\d{4}[-/]\d{2}[-/]\d{2}[\sT])?\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\s+/, "");
    s = s.replace(/^(?:\[\s*(?:RX|TX|IN|OUT|INFO|DEBUG|WARN|ERROR|LOG|DATA)\s*\]|(?:RX|TX)\s*:|<-|->)\s*/i, "");
    s = s.replace(/^[IWEDV]\s*\(\d+\)\s*[A-Za-z0-9_.-]+:\s*/, "");
    s = s.replace(/^\[[IWEDV]\/[^\]]{1,32}\]\s*/, "");
    s = s.replace(/^[IWEDV]\/[A-Za-z0-9_.-]+\s+[A-Za-z0-9_.-]+:\s*/, "");
    if (s === prev) break;
  }
  return s.trim();
}

function isBadNumberFollow(rest) {
  if (!rest) return false;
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

/** 将 KDock 会话中的十六进制字节串（如 `"74 65 6D 70"`）解码为 UTF-8 文本 */
export function decodeHexBytesToText(hexStr) {
  const pairs = String(hexStr || "").match(/[0-9A-Fa-f]{2}/g);
  if (!pairs || !pairs.length) return "";
  const bytes = new Uint8Array(pairs.length);
  for (let i = 0; i < pairs.length; i++) bytes[i] = parseInt(pairs[i], 16);
  return new TextDecoder().decode(bytes);
}

/** 标准 RFC-4180 单行 CSV/TSV 解析（支持引号内逗号与双引号转义） */
export function parseCsvRow(line, sep = ",") {
  const cells = [];
  let cur = "";
  let inQuotes = false;
  const s = String(line ?? "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * 解析一组 KDock 会话日志条目（`{ dir, ts_ms, text?, data?, hex? }`）：
 * - 仅提取 `RX` 方向数据（绝不把 TX 指令或 SYS 提示误当遥测）；
 * - 跨分片自动拼行并保留每条采样的真实历史毫秒时间戳 `ts_ms`。
 */
export function parseSessionEntries(entries, { mode = "auto", customRegex = "", maxPoints = MAX_IMPORT_POINTS } = {}) {
  const buf = createLineStreamBuffer();
  const rows = [];
  let ignored = 0;
  let lastIgnored = "";
  let lastTsMs = 0;

  const consumeLine = (line, tsMs) => {
    const trimmed = String(line || "").trim();
    if (!trimmed) return null;
    const res = parseTelemetryLine(trimmed, { mode, customRegex });
    if (res && res.error) return res.error;
    if (!res || !res.entries.length) {
      ignored++;
      lastIgnored = stripAnsiAndPrefix(trimmed) || trimmed;
      return null;
    }
    rows.push({ tsMs, entries: res.entries });
    return null;
  };

  for (const item of entries || []) {
    if (!item || typeof item !== "object") continue;
    const dir = String(item.dir ?? "RX").toUpperCase();
    if (dir !== "RX") continue;
    const tsMs = Number.isFinite(Number(item.ts_ms)) ? Number(item.ts_ms) : lastTsMs;
    if (tsMs) lastTsMs = tsMs;
    const text = typeof item.text === "string"
      ? item.text
      : decodeHexBytesToText(item.data ?? item.hex ?? "");
    if (!text) continue;
    const complete = buf.push("s", text);
    for (const line of complete) {
      const err = consumeLine(line, tsMs || Date.now());
      if (err) return { kind: "session", xMode: "time", rows: [], ignored, lastIgnored, error: err };
      if (rows.length >= maxPoints) break;
    }
    if (rows.length >= maxPoints) break;
  }

  if (rows.length < maxPoints) {
    for (const tail of buf.flush("s")) {
      const err = consumeLine(tail, lastTsMs || Date.now());
      if (err) return { kind: "session", xMode: "time", rows: [], ignored, lastIgnored, error: err };
      if (rows.length >= maxPoints) break;
    }
  }

  return { kind: "session", xMode: "time", rows, ignored, lastIgnored };
}

function tryParseStructuredCsvTable(lines, maxPoints) {
  if (lines.length < 2) return null;
  const headLine = lines[0];
  const sep = headLine.includes("\t") ? "\t" : headLine.includes(",") ? "," : headLine.includes(";") ? ";" : null;
  if (!sep) return null;

  const headerCells = parseCsvRow(headLine, sep);
  if (headerCells.length < 2 || headerCells.length > MAX_CHANNELS + 1) return null;
  // 表头中至少有 1 列不是纯数字（否则是无表头纯数字 CSV，走逐行解析）
  const hasTextHeader = headerCells.some((c) => c && parseNumericToken(c) === null);
  if (!hasTextHeader) return null;

  // 1) 识别 KDock 导出的会话 CSV：`ts_ms,dir,hex,ascii`
  const normHeads = headerCells.map((h) => h.toLowerCase());
  if (normHeads[0] === "ts_ms" && normHeads[1] === "dir" && normHeads[2] === "hex") {
    const entries = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvRow(lines[i], sep);
      if (cols.length < 3) continue;
      entries.push({
        ts_ms: Number(cols[0]) || 0,
        dir: cols[1] || "RX",
        hex: cols[2] || "",
      });
    }
    return { kdockSessionEntries: entries };
  }

  // 2) 标准数值表格 CSV/TSV（如 `sample,temp,hum` / `time_s,ch1,ch2` / `t_ms,v,i`）
  const parsedRows = [];
  let ignored = 0;
  let lastIgnored = "";
  for (let i = 1; i < lines.length && parsedRows.length < maxPoints; i++) {
    const cols = parseCsvRow(lines[i], sep);
    if (!cols.length || cols.every((c) => !c)) continue;
    const vals = [];
    let numericCount = 0;
    let invalidNonEmpty = false;
    for (let c = 0; c < headerCells.length; c++) {
      const cell = cols[c] ?? "";
      if (!cell) {
        vals.push(null);
      } else {
        const n = parseNumericToken(cell);
        if (n === null) {
          invalidNonEmpty = true;
          break;
        }
        vals.push(n);
        numericCount++;
      }
    }
    if (invalidNonEmpty || numericCount === 0) {
      ignored++;
      lastIgnored = lines[i];
      continue;
    }
    parsedRows.push(vals);
  }

  if (!parsedRows.length) return null;

  // 判断第 0 列是否为单调 X 轴列
  const col0Name = headerCells[0] || "";
  let useCol0AsX = false;
  if (headerCells.length >= 2 && X_HEADER_RE.test(col0Name)) {
    let mono = true;
    let prev = -Infinity;
    for (const r of parsedRows) {
      if (r[0] === null || r[0] < prev) {
        mono = false;
        break;
      }
      prev = r[0];
    }
    useCol0AsX = mono;
  }

  // KDock exports both coordinates when the plot shows sample indices.
  const dualAxis = useCol0AsX && /^sample$/i.test(col0Name) && headerCells.length > 2 &&
    /^time_s$/i.test(headerCells[1]) && parsedRows.every((row,i) =>
      Number.isFinite(row[1]) && (!i || row[1] >= parsedRows[i-1][1]));
  const startCol = dualAxis ? 2 : useCol0AsX ? 1 : 0;
  const colNames = headerCells.slice(startCol).map((h, i) => (h || `CH${i + 1}`).trim());
  const isTimeX = useCol0AsX && X_TIME_HEADER_RE.test(col0Name);
  const isMsX = useCol0AsX && X_MS_HEADER_RE.test(col0Name);
  const firstX = useCol0AsX ? parsedRows[0][0] : 0;

  const rows = [];
  for (const vals of parsedRows) {
    const entries = [];
    for (let j = 0; j < colNames.length; j++) {
      const v = vals[startCol + j];
      if (v !== null) entries.push({ key: colNames[j], value: v });
    }
    if (!entries.length) continue;
    const row = { entries: dedupeEntries(entries) };
    if (useCol0AsX) {
      const rawX = vals[0];
      if (isMsX) row.tsMs = rawX;
      else if (isTimeX) row.tsMs = Math.round((rawX - firstX) * 1000);
      else row.x = rawX;
      if (dualAxis) row.tsMs = vals[1] * 1000;
    }
    rows.push(row);
  }
  if (!rows.length) return null;
  return {
    kind: "table",
    xMode: isTimeX ? "time" : "index",
    rows,
    ignored,
    lastIgnored,
  };
}

/**
 * 解析导入的完整数据文件内容：
 * 自动识别 KDock 会话 JSONL、KDock 导出会话 CSV、带表头数值 CSV/TSV、JSON 数组与普通遥测日志。
 */
export function parseImportDocument(rawText, { mode = "auto", customRegex = "", maxPoints = MAX_IMPORT_POINTS } = {}) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  const trimmed = text.trim();
  if (!trimmed) return { kind: "lines", xMode: "index", rows: [], ignored: 0, lastIgnored: "" };

  // 1) 完整 JSON 文档（数组或对象包裹）
  if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.entries) ? parsed.entries : Array.isArray(parsed?.lines) ? parsed.lines : null);
      if (arr && arr.length && typeof arr[0] === "object" && arr[0] !== null) {
        const looksLikeSession = arr.some(
          (x) => x && typeof x === "object" && "dir" in x && ("data" in x || "text" in x || "hex" in x),
        );
        if (looksLikeSession) {
          return parseSessionEntries(arr, { mode, customRegex, maxPoints });
        }
        // 普通对象数组：[{"t":0,"temp":25.1}, ...]
        const rows = [];
        let ignored = 0;
        let xKey = null;
        const firstKeys = Object.keys(arr[0]);
        const candidateX = firstKeys.find((k) => X_HEADER_RE.test(k) && typeof arr[0][k] === "number");
        if (candidateX && firstKeys.filter((k) => typeof arr[0][k] === "number").length >= 2) {
          let mono = true;
          let prev = -Infinity;
          for (const obj of arr) {
            const v = obj?.[candidateX];
            if (typeof v !== "number" || !Number.isFinite(v) || v < prev) {
              mono = false;
              break;
            }
            prev = v;
          }
          if (mono) xKey = candidateX;
        }
        const isTimeX = Boolean(xKey && X_TIME_HEADER_RE.test(xKey));
        const isMsX = Boolean(xKey && X_MS_HEADER_RE.test(xKey));
        const firstX = xKey ? arr[0][xKey] : 0;
        for (const obj of arr) {
          if (rows.length >= maxPoints) break;
          if (!obj || typeof obj !== "object") { ignored++; continue; }
          const entries = [];
          for (const [k, v] of Object.entries(obj)) {
            if (k === xKey) continue;
            if (typeof v === "number" && Number.isFinite(v)) entries.push({ key: k, value: v });
          }
          if (!entries.length) { ignored++; continue; }
          const row = { entries: dedupeEntries(entries) };
          if (xKey) {
            const xv = obj[xKey];
            if (isMsX) row.tsMs = xv;
            else if (isTimeX) row.tsMs = Math.round((xv - firstX) * 1000);
            else row.x = xv;
          }
          rows.push(row);
        }
        if (rows.length) {
          return { kind: "table", xMode: isTimeX ? "time" : "index", rows, ignored, lastIgnored: "" };
        }
      }
    } catch {
      // 非单 JSON 文档（比如 JSONL 多行），继续走后续分支
    }
  }

  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return { kind: "lines", xMode: "index", rows: [], ignored: 0, lastIgnored: "" };

  // 2) KDock 会话 JSONL（每行 `{"ts_ms":...,"dir":"RX","data":"..."}`）
  if (lines[0].trim().startsWith("{")) {
    let kdockCount = 0;
    const sessionEntries = [];
    const probeMax = Math.min(lines.length, 5);
    for (let i = 0; i < probeMax; i++) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && typeof obj === "object" && "dir" in obj && ("data" in obj || "text" in obj || "hex" in obj)) {
          kdockCount++;
        }
      } catch { /* ignore */ }
    }
    if (kdockCount > 0) {
      for (const l of lines) {
        try {
          const obj = JSON.parse(l);
          if (obj && typeof obj === "object" && "dir" in obj) sessionEntries.push(obj);
        } catch { /* ignore broken jsonl tail */ }
      }
      return parseSessionEntries(sessionEntries, { mode, customRegex, maxPoints });
    }
  }

  // 3) 带表头 CSV / TSV（含 KDock 导出的 `ts_ms,dir,hex,ascii` 会话 CSV）
  if (mode === "auto" || mode === "csv") {
    const csvRes = tryParseStructuredCsvTable(lines, maxPoints);
    if (csvRes?.kdockSessionEntries) {
      return parseSessionEntries(csvRes.kdockSessionEntries, { mode, customRegex, maxPoints });
    }
    if (csvRes) return csvRes;
  }

  // 4) 普通逐行遥测文本（CSV / KV / JSON / 自定义正则）
  const rows = [];
  let ignored = 0;
  let lastIgnored = "";
  for (const line of lines) {
    if (rows.length >= maxPoints) break;
    const r = parseTelemetryLine(line, { mode, customRegex });
    if (r && r.error) {
      return { kind: "lines", xMode: "index", rows: [], ignored, lastIgnored, error: r.error };
    }
    if (!r || !r.entries.length) {
      ignored++;
      lastIgnored = stripAnsiAndPrefix(line) || line;
      continue;
    }
    rows.push({ entries: r.entries });
  }
  return { kind: "lines", xMode: "index", rows, ignored, lastIgnored };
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

/**
 * Slices buffered chart series for CSV export (`all` vs zoomed `visible` range).
 * Never silently falls back to exporting all points when the zoomed visible window is empty.
 */
export function sliceChartCsvData({ xs, channels, scope = "all", isZoomed = false, xMin, xMax }) {
  const fullXs = Array.isArray(xs) ? xs : [];
  const fullChs = Array.isArray(channels) ? channels : [];
  if (scope === "visible" && isZoomed && Number.isFinite(xMin) && Number.isFinite(xMax)) {
    const idxs = [];
    for (let i = 0; i < fullXs.length; i++) {
      const x = fullXs[i];
      if (x >= xMin && x <= xMax) idxs.push(i);
    }
    if (!idxs.length) {
      return { empty: true, visibleOnly: true, xs: [], channels: [] };
    }
    return {
      empty: false,
      visibleOnly: true,
      xs: idxs.map((i) => fullXs[i]),
      channels: fullChs.map((ch) => ({
        ...ch,
        values: idxs.map((i) => ch.values[i]),
      })),
    };
  }
  return {
    empty: !fullXs.length || !fullChs.length,
    visibleOnly: false,
    xs: fullXs,
    channels: fullChs,
  };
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

function basenameOf(pathStr) {
  const s = String(pathStr || "").trim();
  if (!s) return "";
  return s.replace(/^.*[\\/]/, "") || s;
}

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    const mode = ["auto", "csv", "kv", "json", "regex"].includes(raw.mode) ? raw.mode : "auto";
    const sampleMs = Math.min(1000, Math.max(16, Number(raw.sampleMs) || 50));
    const keep = Math.min(20000, Math.max(100, Number(raw.keep) || 2000));
    const xAxis = raw.xAxis === "time" ? "time" : "index";
    const customRegex = typeof raw.customRegex === "string" ? raw.customRegex.slice(0, 240) : "";
    const syncHistory = raw.syncHistory !== false;
    return { mode, sampleMs, keep, xAxis, customRegex, syncHistory };
  } catch {
    return { mode: "auto", sampleMs: 50, keep: 2000, xAxis: "index", customRegex: "", syncHistory: true };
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

/** 创建隔离的单数据源图表仓库（每个连接槽 / 历史快照 / 文件导入 / 演示各自独立） */
let nextStoreId = 1;
function createDatasetStore(kind = "live") {
  return {
    id: nextStoreId++,
    kind, // "live" | "history" | "file" | "demo"
    locked: kind === "history" || kind === "file",
    label: "",
    sampleSeq: 0,
    startTsMs: null,
    xs: [],
    relSec: [],
    channels: [],
    channelByKey: new Map(),
    parsedLines: 0,
    ignoredLines: 0,
    lastIgnoredSample: "",
    lastRegexError: "",
    recentPointTimes: [],
    clearedByUser: false,
    autoImportedOnce: false,
    rawReplay: null, // { type: "file", text, filename } | { type: "history", slotId, path, entries }
  };
}

function resetStoreData(store, { keepKind = false } = {}) {
  if (!keepKind) {
    store.kind = "live";
    store.locked = false;
    store.label = "";
    store.rawReplay = null;
  }
  store.sampleSeq = 0;
  store.startTsMs = null;
  store.xs = [];
  store.relSec = [];
  store.noTime = false;
  store.channels = [];
  store.channelByKey = new Map();
  store.parsedLines = 0;
  store.ignoredLines = 0;
  store.lastIgnoredSample = "";
  store.lastRegexError = "";
  store.recentPointTimes = [];
}

export function createLiveChart(ctx) {
  if (typeof document !== "undefined" && document.head) {
    void import("./styles/live-chart.css");
  }
  const {
    workEl,
    paramEl,
    getLang,
    ensureUPlot,
    getActiveSlotId,
    listSlots,
    getSlotLogEntries,
    getSlotLogLines,
    openFile,
    toast,
    saveFile,
    onError,
  } = ctx;

  const isEn = () => getLang() === "en";
  const pick = (zh, enText) => (isEn() ? enText : zh);

  const prefs = loadPrefs();
  const lineBuf = createLineStreamBuffer();

  // ── 严格隔离的数据仓库（按 slotId 分槽 + 独立文件仓库 + 独立演示仓库） ──
  /** @type {Map<number, ReturnType<typeof createDatasetStore>>} */
  const slotStores = new Map();
  let fileStore = null;
  let demoStore = null;

  let chart = null;
  let buildPromise = null;
  let rebuildQueued = false;
  let destroyed = false;
  let importRequest = 0;
  let renderTimer = null;
  let demoTimer = null;
  let themeObserver = null;
  let resizeObserver = null;
  let dprMq = null;
  let dprHandler = null;

  let sourceKey = "active"; // "active" | "main#<id>" | "file"
  let prevLiveSourceKey = "active";
  let paused = false;
  let isZoomed = false;
  let dirty = false;
  let channelsDirty = false;
  let renderedStoreRef = null;
  let demoTick = 0;
  let paramTab = "channels"; // "channels" (默认常驻) | "config" (低频数据源与解析)
  let readoutSig = "";
  let readoutNodes = { xKey: null, xVal: null, chans: [] };
  let lastHoverIdx = null;
  let axisOverlaySig = "";

  function getSlotStore(slotId) {
    const sid = Number(slotId) || 1;
    let s = slotStores.get(sid);
    if (!s) {
      s = createDatasetStore("live");
      slotStores.set(sid, s);
    }
    return s;
  }

  function resolveTargetSlotId() {
    if (sourceKey === "active") return Number(getActiveSlotId()) || 1;
    const m = sourceKey.match(/^main#(\d+)$/);
    return m ? Number(m[1]) : Number(getActiveSlotId()) || 1;
  }

  function activeStore() {
    if (demoTimer && demoStore) return demoStore;
    if (sourceKey === "file" && fileStore) return fileStore;
    return getSlotStore(resolveTargetSlotId());
  }

  function ensureChannelOn(store, key) {
    let ch = store.channelByKey.get(key);
    if (ch) return ch;
    if (store.channels.length >= MAX_CHANNELS) return null;
    const idx = store.channels.length;
    ch = {
      key,
      label: key,
      color: CHART_PALETTE[idx % CHART_PALETTE.length],
      hidden: false,
      values: new Array(store.xs.length).fill(null),
    };
    store.channels.push(ch);
    store.channelByKey.set(key, ch);
    if (store === activeStore()) channelsDirty = true;
    return ch;
  }

  function trimStoreToKeep(store) {
    // 历史快照 / 导入文件允许保留完整数据集（最多 50000 点），不受实时滚动窗口截断
    const maxPts = store.locked
      ? MAX_IMPORT_POINTS
      : Math.max(100, Math.min(20000, Number(prefs.keep) || 2000));
    if (store.xs.length > maxPts) {
      const cut = store.xs.length - maxPts;
      store.xs = store.xs.slice(cut);
      store.relSec = store.relSec.slice(cut);
      for (const ch of store.channels) ch.values = ch.values.slice(cut);
    }
  }

  function appendEntriesTo(store, entries, { tsMs = Date.now(), xOverride = null, recordRate = true } = {}) {
    if (!entries || !entries.length) return false;
    if (store.startTsMs === null) store.startTsMs = tsMs;
    const rowChannels = [];
    for (const item of entries) {
      const ch = ensureChannelOn(store, item.key);
      if (ch) rowChannels.push([ch, item.value]);
    }
    if (!rowChannels.length) return false;

    store.sampleSeq++;
    store.xs.push(xOverride !== null && Number.isFinite(xOverride) ? xOverride : store.sampleSeq);
    const rawSec = Number(((tsMs - store.startTsMs) / 1000).toFixed(3));
    const prevSec = store.relSec.length ? store.relSec[store.relSec.length - 1] : -Infinity;
    if (tsMs !== null) store.relSec.push(Math.max(prevSec,rawSec));
    for (const ch of store.channels) ch.values.push(null);
    const lastIdx = store.xs.length - 1;
    for (const [ch, val] of rowChannels) ch.values[lastIdx] = val;

    store.parsedLines++;
    if (recordRate) store.recentPointTimes.push(tsMs);
    trimStoreToKeep(store);
    if (store === activeStore()) dirty = true;
    return true;
  }

  function ingestLineInto(store, line, tsMs = Date.now()) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return false;
    const res = parseTelemetryLine(trimmed, { mode: prefs.mode, customRegex: prefs.customRegex });
    if (res && res.error) {
      store.lastRegexError = res.error;
      if (store === activeStore()) dirty = true;
      return false;
    }
    store.lastRegexError = "";
    if (!res || !res.entries.length) {
      store.ignoredLines++;
      store.lastIgnoredSample = stripAnsiAndPrefix(trimmed) || trimmed;
      if (store === activeStore()) dirty = true;
      return false;
    }
    return appendEntriesTo(store, res.entries, { tsMs, recordRate: true });
  }

  function applyParsedDocumentTo(store, docResult) {
    resetStoreData(store, { keepKind: true });
    store.ignoredLines = docResult.ignored || 0;
    store.lastIgnoredSample = docResult.lastIgnored || "";
    store.lastRegexError = docResult.error || "";
    if (docResult.error || !docResult.rows.length) {
      if (store === activeStore()) {
        channelsDirty = true;
        dirty = true;
      }
      return 0;
    }
    store.noTime = !docResult.rows.every(row => Number.isFinite(row.tsMs));
    for (let i = 0; i < docResult.rows.length; i++) {
      const row = docResult.rows[i];
      const tsMs = store.noTime ? null : row.tsMs;
      const xOverride = typeof row.x === "number" && Number.isFinite(row.x) ? row.x : null;
      appendEntriesTo(store, row.entries, { tsMs, xOverride, recordRate: false });
    }
    if (store === activeStore()) {
      channelsDirty = true;
      dirty = true;
    }
    return store.xs.length;
  }

  // ── 1. 构建工作区 DOM 与右侧参数面板 DOM ────────────────────────
  function mountDom() {
    workEl.innerHTML = `
      <div class="ch-toolbar">
        <div class="ch-stat-group">
          <span id="ch-live-dot" class="ch-live-dot" aria-hidden="true"></span>
          <span id="ch-source-tag" class="ch-source-tag"></span>
          <span id="ch-mode-badge" class="ch-mode-badge" hidden></span>
          <button id="ch-back-live" class="btn small primary" type="button" hidden></button>
          <span id="ch-stat-pill" class="ch-stat-pill"></span>
          <span id="ch-ignored-badge" class="ch-ignored-badge" hidden></span>
        </div>
        <div class="ch-actions">
          <div id="ch-grp-ctrl" class="ch-act-group ch-act-ctrl" role="group">
            <button id="ch-pause" class="btn small" type="button"></button>
            <button id="ch-reset-zoom" class="btn small" type="button"></button>
            <button id="ch-demo" class="btn small" type="button"></button>
          </div>
          <div id="ch-grp-io" class="ch-act-group ch-act-io" role="group">
            <button id="ch-import-file" class="btn small" type="button"></button>
            <button id="ch-import-log" class="btn small" type="button"></button>
            <button id="ch-export-csv" class="btn small" type="button"></button>
            <button id="ch-export-png" class="btn small" type="button"></button>
            <span class="ch-act-sep" aria-hidden="true"></span>
            <button id="ch-clear" class="btn small danger" type="button"></button>
          </div>
        </div>
      </div>
      <div class="ch-stage">
        <div id="chart-box" class="chartbox"></div>
        <div id="ch-readout-bar" class="ch-readout-bar" role="status" aria-live="off" hidden></div>
        <div id="ch-empty" class="ch-empty">
          <div class="ch-empty-card">
            <div class="ch-empty-head">
              <span class="ch-empty-eyebrow">LIVE TELEMETRY PLOT</span>
              <h3 id="ch-empty-title"></h3>
              <p id="ch-empty-sub" class="hint"></p>
            </div>
            <div id="ch-empty-diag" class="ch-empty-diag" hidden></div>
            <div class="ch-empty-acts">
              <button id="ch-empty-demo" class="btn primary" type="button"></button>
              <button id="ch-empty-import-file" class="btn" type="button"></button>
              <button id="ch-empty-import" class="btn" type="button"></button>
            </div>
            <details class="ch-examples">
              <summary id="ch-examples-title"></summary>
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
              <div id="ch-empty-tip" class="ch-empty-tip"></div>
            </details>
          </div>
        </div>
      </div>
    `;

    paramEl.innerHTML = `
      <div class="ch-side-tabs" role="tablist">
        <button id="ch-tab-channels" class="ch-side-tab" type="button" role="tab" data-ch-tab="channels" aria-selected="true">
          <span id="ch-tab-ch-label"></span>
          <span id="ch-tab-ch-badge" class="ch-side-badge">0</span>
        </button>
        <button id="ch-tab-config" class="ch-side-tab" type="button" role="tab" data-ch-tab="config" aria-selected="false">
          <span id="ch-tab-cfg-label"></span>
        </button>
      </div>
      <div id="ch-panel-channels" class="ch-side-panel" data-ch-panel="channels">
        <div class="ch-ch-head" data-help-context="help-chart-channels">
          <span class="cardtitle" data-help-topic="help-chart-channels"><span class="help-label" id="ch-p-title-ch"></span></span>
          <button id="ch-show-all" class="btn small" type="button"></button>
        </div>
        <div id="ch-ch-list" data-help-context="help-chart-channels" class="ch-ch-list grow"></div>
      </div>
      <div id="ch-panel-config" class="ch-side-panel" data-ch-panel="config" hidden>
        <div class="cardtitle" data-help-topic="help-chart-main"><span class="help-label" id="ch-p-title-src"></span></div>
        <div class="field">
          <label for="ch-source" id="ch-l-source"></label>
          <select id="ch-source"></select>
        </div>
        <label class="chk ch-sync-chk">
          <input id="ch-sync-history" type="checkbox" />
          <span id="ch-l-sync-history"></span>
        </label>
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
        <div class="field">
          <label for="ch-export-scope" id="ch-l-export-scope"></label>
          <select id="ch-export-scope">
            <option value="all"></option>
            <option value="visible"></option>
          </select>
        </div>
        <div class="field ch-src-row">
          <label id="ch-l-status"></label>
          <span id="ch-src" class="lb"></span>
        </div>
      </div>
    `;
  }

  const q = (id) => document.getElementById(id);

  function setParamTab(tab) {
    paramTab = tab === "config" ? "config" : "channels";
    const tCh = q("ch-tab-channels");
    const tCfg = q("ch-tab-config");
    const pCh = q("ch-panel-channels");
    const pCfg = q("ch-panel-config");
    if (tCh) tCh.setAttribute("aria-selected", String(paramTab === "channels"));
    if (tCfg) tCfg.setAttribute("aria-selected", String(paramTab === "config"));
    if (pCh) pCh.hidden = paramTab !== "channels";
    if (pCfg) pCfg.hidden = paramTab !== "config";
  }

  function isVisible() {
    return !!workEl && !workEl.hidden && !workEl.closest("[hidden]");
  }

  function applyTexts() {
    const store = activeStore();
    q("ch-pause").textContent = paused ? pick("继续", "Resume") : pick("暂停", "Pause");
    q("ch-pause").classList.toggle("primary", paused);
    delete q("ch-pause").dataset.tip;
    q("ch-pause").title = paused
      ? pick("当前图表已停止接收新点（后台其余标签不受影响）；点击恢复采样与重绘", "Sampling is paused on this chart (background tabs stay independent); click to resume")
      : pick("暂停当前图表的采样与重绘（暂停期间当前图不入新点）", "Pause live sampling and redraw on this chart (new points are skipped while paused)");
    q("ch-reset-zoom").textContent = pick("复位缩放", "Reset Zoom");
    q("ch-reset-zoom").classList.toggle("primary", isZoomed);
    q("ch-demo").textContent = demoTimer ? pick("停止演示", "Stop Demo") : pick("演示波形", "Demo Wave");
    q("ch-demo").classList.toggle("primary", !!demoTimer);
    q("ch-import-file").textContent = pick("导入文件", "Import File");
    q("ch-import-log").textContent = pick("导入日志", "Import Log");
    const exportScope = q("ch-export-scope")?.value || "all";
    q("ch-export-csv").textContent = exportScope === "visible" && isZoomed
      ? pick("导出可视 CSV", "CSV (Visible)")
      : pick("导出 CSV", "CSV");
    delete q("ch-export-csv").dataset.tip;
    q("ch-export-csv").title = exportScope === "visible"
      ? pick("导出当前缩放可视区间内的数据为 CSV（未缩放时导出全部）", "Export points in the current zoomed range as CSV (all points if not zoomed)")
      : pick("导出当前数据集的全部缓冲点为 CSV（不受缩放裁剪）", "Export all buffered points in this dataset as CSV (ignores zoom)");
    q("ch-export-png").textContent = pick("导出 PNG", "PNG");
    delete q("ch-export-png").dataset.tip;
    q("ch-export-png").title = pick("导出当前可视画面为 PNG 图片", "Export the currently visible chart view as PNG");
    q("ch-clear").textContent = pick("清空", "Clear");
    q("ch-back-live").textContent = pick("返回实时流", "Back to Live");
    if (q("ch-l-export-scope")) {
      q("ch-l-export-scope").textContent = pick("CSV 范围", "CSV Scope");
      const scSel = q("ch-export-scope");
      scSel.options[0].textContent = pick("全部缓冲数据", "All buffered points");
      scSel.options[1].textContent = pick("仅当前可视区间", "Visible zoomed range");
    }

    q("ch-empty-title").textContent = pick("等待数值遥测数据", "Waiting for Numeric Telemetry");
    q("ch-empty-sub").textContent = pick("连接串口、TCP 或 SSH 开始绘图，也可以导入文件或日志。", "Connect via Serial, TCP or SSH, or import a file or log.");
    q("ch-examples-title").textContent = pick("查看数据格式示例", "View data formats");
    q("ch-fmt-csv-tag").textContent = pick("CSV / 空格", "CSV / Space");
    q("ch-fmt-kv-tag").textContent = pick("键值 (自动命名)", "Key=Val (Auto-named)");
    q("ch-fmt-json-tag").textContent = "JSON";
    q("ch-empty-demo").textContent = pick("▶ 启动演示波形", "▶ Start Demo Wave");
    q("ch-empty-import-file").textContent = pick("导入数据文件", "Import Data File");
    q("ch-empty-import").textContent = pick("从当前日志导入", "Import Current Log");
    q("ch-empty-tip").textContent = pick(
      "各连接独立绘图。导入或回放的曲线不会混入实时数据。",
      "Each connection has its own plot. Live data stays separate from imports and replays.",
    );

    q("ch-p-title-src").textContent = pick("数据源与解析", "Source & Parser");
    q("ch-l-source").textContent = pick("数据源", "Source");
    q("ch-l-sync-history").textContent = pick("同步传输页历史会话", "Sync Transfer history loads");
    const syncChk = q("ch-sync-history");
    if (syncChk) {
      syncChk.checked = prefs.syncHistory;
      const syncLbl = syncChk.closest("label");
      if (syncLbl) {
        delete syncLbl.dataset.tip;
        syncLbl.title = pick(
          "在传输页点击「加载会话」时自动为对应标签生成隔离的历史波形（不会混入其他串口）",
          "Automatically plots loaded Transfer session history in an isolated snapshot (never mixes other ports)",
        );
      }
    }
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
    if (q("ch-tab-ch-label")) q("ch-tab-ch-label").textContent = pick("通道", "Channels");
    if (q("ch-tab-cfg-label")) q("ch-tab-cfg-label").textContent = pick("配置", "Config");
    if (q("ch-tab-ch-badge")) q("ch-tab-ch-badge").textContent = String(store.channels.length);
    if (q("ch-grp-ctrl")) q("ch-grp-ctrl").setAttribute("aria-label", pick("采样与缩放控制", "Sampling and zoom controls"));
    if (q("ch-grp-io")) q("ch-grp-io").setAttribute("aria-label", pick("文件与日志操作", "File and log operations"));
    const anyHidden = store.channels.some((c) => c.hidden);
    q("ch-show-all").textContent = anyHidden ? pick("全部显示", "Show All") : pick("全部隐藏", "Hide All");
    q("ch-show-all").disabled = store.channels.length === 0;

    refreshSources();
    updateStatusUi();
    renderChannelList();
    syncReadoutBar(store, lastHoverIdx);
  }

  function refreshSources() {
    const sel = q("ch-source");
    if (!sel) return;
    const slots = listSlots() || [];
    // 清理已关闭传输标签页的孤儿仓库，避免长期开关标签累积内存
    if (slots.length) {
      const alive = new Set(slots.map((s) => Number(s.id)));
      for (const sid of slotStores.keys()) {
        if (!alive.has(sid)) {
          slotStores.delete(sid);
          lineBuf.clear(`main#${sid}`);
        }
      }
    }
    const prev = sourceKey;
    sel.innerHTML = "";

    const activeOpt = document.createElement("option");
    activeOpt.value = "active";
    const activeSlot = slots.find((s) => s.active);
    const activeStoreRef = activeSlot ? slotStores.get(Number(activeSlot.id)) : null;
    const activeHistTag = activeStoreRef?.kind === "history" ? ` [${pick("历史", "History")}]` : "";
    activeOpt.textContent = activeSlot
      ? `${pick("跟随当前主连接", "Follow Active Tab")} (${activeSlot.displayName}${activeHistTag})`
      : pick("跟随当前主连接", "Follow Active Tab");
    sel.appendChild(activeOpt);

    for (const s of slots) {
      const opt = document.createElement("option");
      opt.value = s.conn || `main#${s.id}`;
      const st = slotStores.get(Number(s.id));
      const histTag = st?.kind === "history" ? ` [${pick("历史", "History")}]` : "";
      const prefix = s.connected ? "● " : "";
      opt.textContent = `${prefix}${s.displayName}${histTag}`;
      sel.appendChild(opt);
    }

    if (fileStore) {
      const fileOpt = document.createElement("option");
      fileOpt.value = "file";
      fileOpt.textContent = `${pick("文件", "File")}: ${fileStore.label || pick("已导入", "Imported")}`;
      sel.appendChild(fileOpt);
    }

    const exists = Array.from(sel.options).some((o) => o.value === prev);
    sourceKey = exists ? prev : "active";
    sel.value = sourceKey;

    // 切传输标签时若处于「跟随当前主连接」，立即刷新画布到新槽位的独立数据仓库
    if (sourceKey === "active" && activeStore() !== renderedStoreRef) {
      channelsDirty = true;
      dirty = true;
      if (isVisible()) flushFrame();
    }
  }

  function currentXData(store) {
    if (store.noTime) return store.xs;
    return prefs.xAxis === "time" ? store.relSec : store.xs;
  }

  function computeRateHz(store) {
    if (store.locked) return 0;
    const now = Date.now();
    while (store.recentPointTimes.length && now - store.recentPointTimes[0] > 2000) {
      store.recentPointTimes.shift();
    }
    if (store.recentPointTimes.length < 2) return 0;
    const span = (now - store.recentPointTimes[0]) / 1000;
    if (span <= 0.05) return 0;
    return store.recentPointTimes.length / span;
  }

  function updateStatusUi() {
    const store = activeStore();
    const hasData = store.xs.length > 0 && store.channels.length > 0;
    const isSnap = store.kind === "history" || store.kind === "file";
    const emptyEl = q("ch-empty");
    if (emptyEl) emptyEl.hidden = hasData;

    const dot = q("ch-live-dot");
    if (dot) {
      dot.classList.toggle("demo", !!demoTimer && !paused);
      dot.classList.toggle("snapshot", !demoTimer && isSnap);
      dot.classList.toggle("live", !demoTimer && !isSnap && hasData && !paused && computeRateHz(store) > 0);
      dot.classList.toggle("paused", !isSnap && paused);
    }

    const srcTag = q("ch-source-tag");
    if (srcTag) {
      let srcLabel;
      if (demoTimer) {
        srcLabel = pick("演示", "Demo");
      } else if (sourceKey === "file") {
        srcLabel = pick("本地文件", "Local File");
      } else {
        const slots = listSlots() || [];
        const slot = sourceKey === "active"
          ? slots.find((s) => s.active)
          : slots.find((s) => (s.conn || `main#${s.id}`) === sourceKey);
        srcLabel = slot?.displayName || pick("实时流", "Live");
      }
      srcTag.textContent = srcLabel;
      srcTag.title = srcLabel;
    }

    const modeBadge = q("ch-mode-badge");
    if (modeBadge) {
      if (!demoTimer && isSnap) {
        modeBadge.hidden = false;
        const kindTxt = store.kind === "history" ? pick("历史回放", "History") : pick("文件", "File");
        const namePart = store.label ? ` · ${store.label}` : "";
        modeBadge.textContent = `${kindTxt}${namePart}`;
        delete modeBadge.dataset.tip;
        modeBadge.title = `${kindTxt}${namePart} — ` + pick(
          "当前处于隔离快照边界，实时串口/网络包不会混入此图；点「返回实时流」恢复实时接收。",
          "Isolated snapshot boundary active: live port traffic will not mix into this chart. Click Back to Live to resume.",
        );
      } else {
        modeBadge.hidden = true;
      }
    }

    const backBtn = q("ch-back-live");
    if (backBtn) backBtn.hidden = Boolean(demoTimer) || !isSnap;

    const hz = computeRateHz(store);
    const ratePart = hz >= 0.5 ? ` · ${hz >= 10 ? hz.toFixed(0) : hz.toFixed(1)} Hz` : "";
    const stateTag = paused && !isSnap
      ? ` · ${pick("已暂停（当前图停止采样）", "Paused (active sampling stopped)")}`
      : demoTimer
        ? ` · ${pick("演示中", "Demo")}`
        : "";
    const summary = hasData
      ? `${store.channels.length} ${pick("通道", "ch")} · ${store.xs.length} ${pick("点", "pts")}${ratePart}${stateTag}`
      : pick("等待数据…", "Waiting for data…");
    const pill = q("ch-stat-pill");
    if (pill) pill.textContent = summary;
    const srcSpan = q("ch-src");
    if (srcSpan) {
      srcSpan.textContent = hasData
        ? `${store.channels.length} ${pick("通道", "ch")} / ${store.xs.length} ${pick("点", "pts")}`
        : pick("等待数据…", "Waiting…");
    }

    const igBadge = q("ch-ignored-badge");
    if (igBadge) {
      if (store.ignoredLines > 0) {
        igBadge.hidden = false;
        igBadge.textContent = pick(`已跳过 ${store.ignoredLines} 行非数值`, `${store.ignoredLines} non-numeric skipped`);
        delete igBadge.dataset.tip;
        igBadge.title = store.lastIgnoredSample
          ? pick(`最近跳过行：${store.lastIgnoredSample}`, `Last skipped: ${store.lastIgnoredSample}`)
          : "";
      } else {
        igBadge.hidden = true;
      }
    }

    const diag = q("ch-empty-diag");
    if (diag) {
      if (!hasData && store.ignoredLines > 0) {
        diag.hidden = false;
        const snippet = store.lastIgnoredSample.length > 68
          ? `${store.lastIgnoredSample.slice(0, 68)}…`
          : store.lastIgnoredSample;
        const prefix = isSnap && store.label
          ? pick(`已加载「${store.label}」，`, `Loaded "${store.label}", `)
          : "";
        diag.textContent = pick(
          `${prefix}已收到 ${store.ignoredLines} 行文本，但当前模式未解析出数值（示例：${snippet}）。可尝试切换「解析格式」或使用「自定义正则」。`,
          `${prefix}checked ${store.ignoredLines} line(s), none matched current parser (e.g. ${snippet}). Try switching Format or Custom Regex.`,
        );
      } else {
        diag.hidden = true;
      }
    }

    const errEl = q("ch-regex-err");
    if (errEl) {
      errEl.hidden = !store.lastRegexError;
      errEl.textContent = store.lastRegexError ? `${pick("正则语法错误：", "Regex error: ")}${store.lastRegexError}` : "";
    }

    const csvBtn = q("ch-export-csv");
    const pngBtn = q("ch-export-png");
    if (csvBtn) csvBtn.disabled = !hasData;
    if (pngBtn) pngBtn.disabled = !hasData;
    const pauseBtn = q("ch-pause");
    if (pauseBtn) pauseBtn.disabled = isSnap && !demoTimer;
  }

  let lastThemeSig = "";
  let themeDirty = false;

  function chartPxRatio() {
    const baseDpr = typeof window !== "undefined" ? (window.devicePixelRatio || 1) : 1;
    const uiScale = typeof window !== "undefined" && typeof window.kdockUiScale === "function" ? window.kdockUiScale() : 1;
    return Math.max(1, Math.min(4, Number((baseDpr * (Number(uiScale) > 0 ? Number(uiScale) : 1)).toFixed(3))));
  }

  function readChartTheme() {
    const axisStroke = resolveCanvasColor(
      "color-mix(in srgb, hsl(var(--foreground)) 86%, hsl(var(--muted-foreground)))",
      "#cbd5e1",
    );
    const glass = document.documentElement.dataset.glass === "1";
    const gridStroke = resolveCanvasColor(
      glass ? "hsl(var(--muted-foreground) / 0.38)" : "hsl(var(--border) / 0.56)",
      "rgba(139,152,168,0.30)",
    );
    const tickStroke = resolveCanvasColor("hsl(var(--border) / 0.65)", "rgba(139,152,168,0.34)");
    const pxRatio = chartPxRatio();
    return { axisStroke, gridStroke, tickStroke, pxRatio, sig: `${axisStroke}|${gridStroke}|${tickStroke}|${pxRatio}` };
  }

  /** #46 & REQ-15 ③：底部读数条原地 textContent 更新（严禁每 tick 重建 DOM），tabular-nums 定宽零抖动 */
  function ensureReadoutSlots(store) {
    const bar = q("ch-readout-bar");
    if (!bar) return null;
    const hasData = store.xs.length > 0 && store.channels.length > 0;
    bar.hidden = !hasData;
    if (!hasData) return null;
    const xLabel = !activeStore().noTime && prefs.xAxis === "time" ? "t (s)" : "#";
    const sig = `${store.id}|${xLabel}|` + store.channels.map((c) => `${c.key}:${c.label}:${c.color}:${c.hidden ? 1 : 0}`).join("|");
    if (readoutSig === sig && readoutNodes.xVal) return readoutNodes;

    readoutSig = sig;
    bar.textContent = "";

    const xItem = document.createElement("span");
    xItem.className = "ch-ro-item ch-ro-x";
    xItem.dataset.ro = "x";
    const xKeyEl = document.createElement("span");
    xKeyEl.className = "ch-ro-key";
    xKeyEl.textContent = xLabel;
    const xSep = document.createElement("span");
    xSep.className = "ch-ro-sep";
    xSep.textContent = ":";
    const xValEl = document.createElement("span");
    xValEl.className = "ch-ro-val";
    xValEl.textContent = "--";
    xItem.append(xKeyEl, xSep, xValEl);
    bar.appendChild(xItem);

    const chanVals = [];
    for (const ch of store.channels) {
      const item = document.createElement("span");
      item.className = "ch-ro-item" + (ch.hidden ? " is-hidden" : "");
      item.dataset.roCh = ch.key;
      const sw = document.createElement("span");
      sw.className = "ch-ro-swatch";
      sw.style.background = ch.color;
      const kEl = document.createElement("span");
      kEl.className = "ch-ro-key";
      kEl.textContent = ch.label || ch.key;
      const sep = document.createElement("span");
      sep.className = "ch-ro-sep";
      sep.textContent = ":";
      const vEl = document.createElement("span");
      vEl.className = "ch-ro-val";
      vEl.textContent = "--";
      item.append(sw, kEl, sep, vEl);
      bar.appendChild(item);
      chanVals.push(vEl);
    }
    readoutNodes = { xKey: xKeyEl, xVal: xValEl, chans: chanVals };
    return readoutNodes;
  }

  function syncReadoutBar(store, cursorIdx = null) {
    const nodes = ensureReadoutSlots(store);
    if (!nodes) return;
    const xs = currentXData(store);
    const len = xs.length;
    if (!len) {
      if (nodes.xVal.textContent !== "--") nodes.xVal.textContent = "--";
      for (const vEl of nodes.chans) if (vEl.textContent !== "--") vEl.textContent = "--";
      return;
    }
    const idx = cursorIdx != null && cursorIdx >= 0 && cursorIdx < len ? cursorIdx : len - 1;
    const xFormatted = formatNum(xs[idx]);
    if (nodes.xVal.textContent !== xFormatted) nodes.xVal.textContent = xFormatted;
    for (let i = 0; i < store.channels.length && i < nodes.chans.length; i++) {
      const v = store.channels[i].values[idx];
      const txt = v === null || v === undefined || !Number.isFinite(v) ? "--" : formatNum(v);
      if (nodes.chans[i].textContent !== txt) nodes.chans[i].textContent = txt;
    }
  }

  // uPlot 1.x lays out its bbox and valToPos in native device pixels. CSS
  // zoom only changes our canvas backing size, never the cursor coordinates.
  function actualPlotPxRatio(u) {
    return Number(u?.constructor?.pxRatio) || window.devicePixelRatio || 1;
  }

  /** HTML 刻度层与 PNG 导出共用同一套基于实际实例倍率的刻度几何（uPlot valToPos(..., true) 已含 bbox.left/top） */
  function computeAxisTickGeometry(u) {
    const pxR = actualPlotPxRatio(u);
    const bbox = u?.bbox;
    if (!bbox) return { pxR, plotL: 0, plotT: 0, plotW: 0, plotH: 0, xTicks: [], yTicks: [] };
    const xAx = u.axes?.[0];
    const yAx = u.axes?.[1];
    const xSplits = xAx?._splits || [];
    const xVals = xAx?._values || [];
    const ySplits = yAx?._splits || [];
    const yVals = yAx?._values || [];
    const xMinCan = bbox.left - 4 * pxR;
    const xMaxCan = bbox.left + bbox.width + 4 * pxR;
    const yMinCan = bbox.top - 6 * pxR;
    const yMaxCan = bbox.top + bbox.height + 6 * pxR;
    const xTicks = [];
    const yTicks = [];

    for (let i = 0; i < xSplits.length && i < xVals.length; i++) {
      const txt = xVals[i];
      if (txt == null || txt === "") continue;
      const canX = u.valToPos(xSplits[i], "x", true);
      if (!Number.isFinite(canX) || canX < xMinCan || canX > xMaxCan) continue;
      const canY = bbox.top + bbox.height + 9 * pxR;
      xTicks.push({
        text: String(txt),
        canX,
        canY,
        cssX: canX / pxR,
        cssY: canY / pxR,
      });
    }
    for (let i = 0; i < ySplits.length && i < yVals.length; i++) {
      const txt = yVals[i];
      if (txt == null || txt === "") continue;
      const canY = u.valToPos(ySplits[i], "y", true);
      if (!Number.isFinite(canY) || canY < yMinCan || canY > yMaxCan) continue;
      const canX = bbox.left - 9 * pxR;
      yTicks.push({
        text: String(txt),
        canX,
        canY,
        cssX: canX / pxR,
        cssY: canY / pxR,
      });
    }
    return {
      pxR,
      plotL: bbox.left,
      plotT: bbox.top,
      plotW: bbox.width,
      plotH: bbox.height,
      xTicks,
      yTicks,
    };
  }

  /** REQ-15 ①②：用原生 ClearType HTML 层与 uPlot 刻度完全同步渲染，彻底告别 1080P/DPI 坐标轴发糊 */
  function syncAxisTicksOverlay(u) {
    const wrap = u?.root?.querySelector(".u-wrap");
    if (!wrap || !u.axes || !u.bbox) return;
    let overlay = wrap.querySelector(".ch-axis-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "ch-axis-overlay";
      overlay.setAttribute("aria-hidden", "true");
      wrap.appendChild(overlay);
    }
    const geom = computeAxisTickGeometry(u);
    const items = [];
    for (const t of geom.xTicks) {
      items.push(["x", Math.round(t.cssX), Math.round(t.cssY), t.text]);
    }
    for (const t of geom.yTicks) {
      items.push(["y", Math.round(t.cssX), Math.round(t.cssY), t.text]);
    }

    const sig = items.map((it) => `${it[0]}:${it[1]},${it[2]}=${it[3]}`).join("|");
    if (axisOverlaySig === sig && overlay.childElementCount === items.length) return;
    axisOverlaySig = sig;
    while (overlay.childElementCount > items.length) overlay.lastElementChild.remove();
    for (let i = 0; i < items.length; i++) {
      const [ori, left, top, txt] = items[i];
      let span = overlay.children[i];
      if (!span) {
        span = document.createElement("span");
        overlay.appendChild(span);
      }
      const cls = ori === "x" ? "ch-axis-tick ch-axis-x" : "ch-axis-tick ch-axis-y";
      if (span.className !== cls) span.className = cls;
      span.style.left = `${left}px`;
      span.style.top = `${top}px`;
      if (span.textContent !== txt) span.textContent = txt;
    }
  }

  // ── 2. uPlot 构建、主题自适应配色与缩放锁定 ──────────────────────
  function buildPlotOptions(store, theme = readChartTheme()) {
    const box = q("chart-box");
    const w = Math.max(240, (box?.clientWidth || 640) - 16);
    const h = Math.max(180, (box?.clientHeight || 340) - 10);
    const { gridStroke, tickStroke, pxRatio } = theme;
    const axisFont = '500 12px "Cascadia Mono", Consolas, ui-monospace, SFMono-Regular, Menlo, monospace';

    return {
      width: w,
      height: h,
      scales: {
        x: { time: false },
      },
      series: [
        { label: !activeStore().noTime && prefs.xAxis === "time" ? "t (s)" : "#" },
        ...store.channels.map((ch) => ({
          label: ch.label || ch.key,
          stroke: ch.color,
          width: 1.75,
          show: !ch.hidden,
          points: { show: false },
        })),
      ],
      axes: [
        {
          stroke: "transparent",
          grid: { stroke: gridStroke, width: 1 },
          ticks: { stroke: tickStroke, width: 1 },
          font: axisFont,
          gap: 6,
          size: 30,
        },
        {
          stroke: "transparent",
          grid: { stroke: gridStroke, width: 1 },
          ticks: { stroke: tickStroke, width: 1 },
          font: axisFont,
          gap: 6,
          size: 62,
        },
      ],
      legend: { show: false },
      cursor: {
        drag: { x: true, y: false, uni: 12 },
      },
      hooks: {
        drawClear: [u => scalePlotCanvas(u, pxRatio, actualPlotPxRatio(u))],
        draw: [u => u.ctx.resetTransform()],
        drawAxes: [
          (u) => {
            syncAxisTicksOverlay(u);
          },
        ],
        setCursor: [
          (u) => {
            lastHoverIdx = u?.cursor?.idx != null ? u.cursor.idx : null;
            syncReadoutBar(activeStore(), lastHoverIdx);
          },
        ],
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
    if (destroyed) return;
    if (buildPromise) {
      rebuildQueued = true;
      return buildPromise;
    }
    buildPromise = (async () => {
      if (destroyed) return;
      const box = q("chart-box");
      if (!box || !box.isConnected) return;
      const savedX = isZoomed && chart?.scales?.x && Number.isFinite(chart.scales.x.min) && Number.isFinite(chart.scales.x.max)
        ? { min: chart.scales.x.min, max: chart.scales.x.max }
        : null;
      if (chart) {
        chart.destroy();
        chart = null;
      }
      const store = activeStore();
      renderedStoreRef = store;
      if (!store.channels.length || !store.xs.length || !box.clientWidth) return;
      try {
        const Plot = await ensureUPlot();
        if (destroyed || !box.isConnected) return;
        const latestStore = activeStore();
        renderedStoreRef = latestStore;
        if (!latestStore.channels.length || !latestStore.xs.length || !box.clientWidth) return;
        const theme = readChartTheme();
        lastThemeSig = theme.sig;
        themeDirty = false;
        axisOverlaySig = "";
        const data = [currentXData(latestStore), ...latestStore.channels.map((ch) => ch.values)];
        chart = new Plot(buildPlotOptions(latestStore, theme), data, box);
        if (box) box.dataset.pxRatio = String(theme.pxRatio);
        if (savedX && savedX.max > savedX.min) {
          chart.setScale("x", savedX);
        }
        channelsDirty = false;
        syncAxisTicksOverlay(chart);
        syncReadoutBar(latestStore, lastHoverIdx);
      } catch (error) {
        if (!destroyed) onError?.(error);
      }
    })().finally(() => {
      buildPromise = null;
      if (rebuildQueued && !destroyed) {
        rebuildQueued = false;
        void rebuildChart();
      } else {
        rebuildQueued = false;
      }
    });
    return buildPromise;
  }

  function resize() {
    const box = q("chart-box");
    if (!box || !isVisible()) return;
    const store = activeStore();
    if (!chart) {
      if (store.channels.length && store.xs.length) void rebuildChart();
      return;
    }
    const w = Math.max(240, (box.clientWidth || 640) - 16);
    const h = Math.max(180, (box.clientHeight || 340) - 10);
    chart.setSize({ width: w, height: h });
  }

  function resetZoom() {
    isZoomed = false;
    const btn = q("ch-reset-zoom");
    if (btn) btn.classList.remove("primary");
    const store = activeStore();
    if (chart && store.xs.length) {
      chart.setData([currentXData(store), ...store.channels.map((ch) => ch.values)], true);
    }
  }

  // ── 3. 通道控制卡片（颜色、内联重命名、显隐、实时数值统计） ────────
  function renderChannelList() {
    const list = q("ch-ch-list");
    if (!list) return;
    const store = activeStore();
    if (q("ch-tab-ch-badge")) q("ch-tab-ch-badge").textContent = String(store.channels.length);
    const showAllBtn = q("ch-show-all");
    if (showAllBtn) {
      const anyHidden = store.channels.some((c) => c.hidden);
      showAllBtn.textContent = anyHidden ? pick("全部显示", "Show All") : pick("全部隐藏", "Hide All");
      showAllBtn.disabled = store.channels.length === 0;
    }

    if (!store.channels.length) {
      list.innerHTML = `<div class="ch-ch-empty">${pick("收到数值后自动生成通道", "Channels appear automatically once numeric data arrives")}</div>`;
      return;
    }

    const existingRows = list.querySelectorAll(".ch-ch-row");
    // 用 store.id 区分不同槽位仓库，避免两个串口同名通道（如都含 temp/hum）切标签时复用旧闭包！
    if (existingRows.length === store.channels.length && list.dataset.storeId === String(store.id)) {
      let matchAll = true;
      existingRows.forEach((row, i) => {
        if (row.dataset.key !== store.channels[i].key) matchAll = false;
      });
      if (matchAll) {
        updateChannelStatsOnly(store, existingRows);
        return;
      }
    }

    list.dataset.storeId = String(store.id);
    list.innerHTML = "";
    store.channels.forEach((ch, idx) => {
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
        syncReadoutBar(store, lastHoverIdx);
        const anyH = store.channels.some((c) => c.hidden);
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

  function updateChannelStatsOnly(store, rows) {
    rows.forEach((row, idx) => {
      const ch = store.channels[idx];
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
    if (destroyed || !dirty) return;
    if (!isVisible()) return;
    dirty = false;
    const store = activeStore();
    updateStatusUi();
    renderChannelList();
    if (!store.channels.length || !store.xs.length) {
      renderedStoreRef = store;
      syncReadoutBar(store, null);
      if (chart) {
        chart.destroy();
        chart = null;
      }
      return;
    }
    if (!chart || channelsDirty || renderedStoreRef !== store || chart.series.length - 1 !== store.channels.length) {
      void rebuildChart();
    } else {
      chart.setData([currentXData(store), ...store.channels.map((ch) => ch.values)], !isZoomed);
      syncReadoutBar(store, lastHoverIdx);
    }
  }

  function scheduleRenderTimer() {
    if (renderTimer) clearInterval(renderTimer);
    const ms = Math.max(16, Math.min(1000, Number(prefs.sampleMs) || 50));
    renderTimer = setInterval(flushFrame, ms);
  }

  // ── 5. 实时喂数 / 传输历史同步 / 本地文件导入 / 演示波形 / 导出 ─────
  function feed(slotId, text) {
    if (!text) return;
    const sid = Number(slotId) || 1;
    const lines = lineBuf.push(`main#${sid}`, text);
    if (!lines.length) return;
    const store = getSlotStore(sid);
    // 严格数据边界：该槽位若锁定在「历史会话快照」，绝不混入任何实时串口包！
    if (store.locked) return;
    if (paused && store === activeStore()) return;
    store.clearedByUser = false;
    const now = Date.now();
    for (const line of lines) ingestLineInto(store, line, now);
  }

  function syncSessionHistory({ slotId, path = "", entries = [], force = false, silentToast = false } = {}) {
    if (!force && !prefs.syncHistory) return { synced: false, reason: "disabled" };
    const sid = Number(slotId) || Number(getActiveSlotId()) || 1;
    const store = getSlotStore(sid);
    const label = basenameOf(path) || pick("历史会话", "History Session");

    store.kind = "history";
    store.locked = true;
    store.label = label;
    store.clearedByUser = false;
    store.autoImportedOnce = true;
    store.rawReplay = { type: "history", slotId: sid, path, entries };
    lineBuf.clear(`main#${sid}`);

    const parsed = parseSessionEntries(entries, { mode: prefs.mode, customRegex: prefs.customRegex });
    const count = applyParsedDocumentTo(store, parsed);

    // 若当前图表正在查看这个槽位（跟随当前主连接且激活就是该槽位，或显式绑定到 main#<sid>），立刻刷新画布
    const viewingThisSlot = !demoTimer && sourceKey !== "file" && resolveTargetSlotId() === sid;
    if (viewingThisSlot) {
      isZoomed = false;
      channelsDirty = true;
      dirty = true;
      applyTexts();
      if (isVisible()) flushFrame();
    } else {
      refreshSources();
    }
    if (!silentToast && count > 0) {
      toast(pick(
        `图表已同步历史会话「${label}」（${store.channels.length} 通道 · ${count} 点）`,
        `Chart synced history "${label}" (${store.channels.length} ch · ${count} pts)`,
      ));
    }
    return {
      synced: true,
      points: count,
      channels: store.channels.length,
      ignored: store.ignoredLines,
      label,
    };
  }

  const noTimeHint = () => pick(" · 无时间戳，仅支持样本序号", " · No timestamps. Only sample indices are available.");
  function importDataText(text, filename = "import.csv") {
    importRequest++;
    if (demoTimer) stopDemo();
    const cleanName = basenameOf(filename) || "import.csv";
    const rawStr = String(text ?? "");
    const parsed = parseImportDocument(rawStr, { mode: prefs.mode, customRegex: prefs.customRegex });
    if (parsed.error) {
      toast(`${pick("解析失败：", "Parse error: ")}${parsed.error}`, true);
      return { ok: false, error: parsed.error };
    }
    if (!rawStr.trim()) {
      toast(pick(`文件「${cleanName}」为空`, `File "${cleanName}" is empty`), true);
      return { ok: false, points: 0, ignored: 0 };
    }

    // 即使当前解析格式尚未命中数值，也保留文件快照与 rawReplay，方便用户切「自定义正则」原地重新解析无需重选文件
    if (sourceKey !== "file") prevLiveSourceKey = sourceKey;
    fileStore = createDatasetStore("file");
    fileStore.label = cleanName;
    fileStore.rawReplay = { type: "file", text: rawStr, filename: cleanName };
    const count = applyParsedDocumentTo(fileStore, parsed);

    const nextAxis = !fileStore.noTime && parsed.xMode === "time" ? "time" : "index";
    if (count > 0 && prefs.xAxis !== nextAxis) {
      prefs.xAxis = nextAxis;
      const xSel = q("ch-xaxis");
      if (xSel) xSel.value = nextAxis;
    }
    sourceKey = "file";
    isZoomed = false;
    channelsDirty = true;
    dirty = true;
    applyTexts();
    flushFrame();
    if (!count) {
      toast(pick(
        `已载入「${cleanName}」，当前格式未解析出数值，可切换「解析格式」或「自定义正则」原地重解析`,
        `Loaded "${cleanName}", no values matched current format — switch Format or Custom Regex to re-parse in place`,
      ), true);
      return { ok: false, points: 0, ignored: parsed.ignored, label: cleanName };
    }
    toast(pick(
      `已导入「${cleanName}」（${fileStore.channels.length} 通道 · ${count} 点）`,
      `Imported "${cleanName}" (${fileStore.channels.length} ch · ${count} pts)`,
    ) + (fileStore.noTime ? noTimeHint() : ""));
    return { ok: true, points: count, channels: fileStore.channels.length, label: cleanName };
  }

  async function pickAndImportFile() {
    const request = ++importRequest;
    const current = () => !destroyed && request === importRequest;
    try {
      if (openFile) {
        const picked = await openFile();
        if (!current() || !picked || typeof picked.text !== "string") return;
        importDataText(picked.text, picked.name || "data.csv");
        return;
      }
      // 浏览器预览兜底：原生 <input type="file">
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".csv,.tsv,.jsonl,.json,.log,.txt";
      input.onchange = async () => {
        const f = input.files?.[0];
        if (!f) return;
        try {
          const txt = await f.text();
          if (current()) importDataText(txt, f.name);
        } catch (error) {
          if (current()) toast(String(error?.message || error), true);
        }
      };
      input.click();
    } catch (error) {
      if (current()) toast(String(error?.message || error), true);
    }
  }

  function reparseActiveSnapshot() {
    const store = activeStore();
    if (!store.rawReplay) return;
    if (store.rawReplay.type === "file") {
      const parsed = parseImportDocument(store.rawReplay.text, { mode: prefs.mode, customRegex: prefs.customRegex });
      applyParsedDocumentTo(store, parsed);
    } else if (store.rawReplay.type === "history") {
      const parsed = parseSessionEntries(store.rawReplay.entries, { mode: prefs.mode, customRegex: prefs.customRegex });
      applyParsedDocumentTo(store, parsed);
    }
    isZoomed = false;
    channelsDirty = true;
    dirty = true;
    applyTexts();
    flushFrame();
  }

  function returnToLive() {
    importRequest++;
    if (demoTimer) stopDemo();
    if (sourceKey === "file") {
      sourceKey = prevLiveSourceKey || "active";
      isZoomed = false;
      channelsDirty = true;
      dirty = true;
      applyTexts();
      flushFrame();
      toast(pick("已切回实时数据流", "Switched back to live stream"));
      return;
    }
    const sid = resolveTargetSlotId();
    const store = getSlotStore(sid);
    resetStoreData(store, { keepKind: false });
    store.clearedByUser = false;
    lineBuf.clear(`main#${sid}`);
    isZoomed = false;
    channelsDirty = true;
    dirty = true;
    applyTexts();
    flushFrame();
    toast(pick("已退出历史回放，恢复实时接收", "Exited history snapshot, live streaming resumed"));
  }

  function onSlotReconnected(slotId) {
    const sid = Number(slotId) || 1;
    lineBuf.clear(`main#${sid}`);
    const store = slotStores.get(sid);
    if (!store || store.kind !== "history") return;
    // 用户在该标签页重新建立真实硬件连接时，自动解除旧历史快照锁定，开始接收新会话实时数据
    resetStoreData(store, { keepKind: false });
    store.clearedByUser = false;
    if (store === activeStore()) {
      isZoomed = false;
      channelsDirty = true;
      dirty = true;
      applyTexts();
      if (isVisible()) flushFrame();
    } else {
      refreshSources();
    }
  }

  function stopDemo() {
    if (!demoTimer) return;
    clearInterval(demoTimer);
    demoTimer = null;
    demoStore = null;
    channelsDirty = true;
    dirty = true;
    applyTexts();
    if (isVisible()) flushFrame();
  }

  function toggleDemo() {
    importRequest++;
    if (demoTimer) {
      stopDemo();
      toast(pick("演示波形已停止", "Demo waveform stopped"));
      return;
    }
    if (paused) paused = false;
    demoStore = createDatasetStore("demo");
    demoTick = 0;
    const stepDemo = (tsOverride) => {
      if (paused || !demoStore) return;
      const t = demoTick * 0.08;
      const temp = Number((25 + 4.2 * Math.sin(t) + (Math.random() - 0.5) * 0.18).toFixed(3));
      const pidOut = Number((18 + 6.5 * Math.cos(t * 0.7) + 1.5 * Math.sin(t * 2.1)).toFixed(3));
      const volt = Number((3.3 + 0.12 * (Math.sin(t * 1.6) >= 0 ? 1 : -1) + (Math.random() - 0.5) * 0.02).toFixed(3));
      ingestLineInto(demoStore, `temp=${temp}C, pid=${pidOut}, vcc=${volt}V`, typeof tsOverride === "number" ? tsOverride : Date.now());
      demoTick++;
    };
    const now = Date.now();
    demoTimer = setInterval(() => stepDemo(), 50);
    for (let i = 0; i < 40; i++) stepDemo(now - (40 - i) * 50);
    channelsDirty = true;
    dirty = true;
    applyTexts();
    flushFrame();
    toast(pick("已启动演示波形（温度 / PID / 电压）", "Demo waveform started (temp / pid / vcc)"));
  }

  function importFromLog({ silentEmpty = false } = {}) {
    importRequest++;
    if (demoTimer) stopDemo();
    if (sourceKey === "file") sourceKey = prevLiveSourceKey || "active";
    const slotId = resolveTargetSlotId();
    const store = getSlotStore(slotId);

    const rawEntries = getSlotLogEntries
      ? getSlotLogEntries(slotId)
      : (getSlotLogLines ? (getSlotLogLines(slotId) || []).map((text) => ({ dir: "RX", ts_ms: Date.now(), text })) : []);

    if (!rawEntries || !rawEntries.length) {
      if (!silentEmpty) toast(pick("当前数据源日志为空", "No log lines in selected source"), true);
      return 0;
    }

    const parsed = parseSessionEntries(rawEntries, { mode: prefs.mode, customRegex: prefs.customRegex });
    if (parsed.error) {
      if (!silentEmpty) toast(`${pick("正则错误：", "Regex error: ")}${parsed.error}`, true);
      return 0;
    }
    if (!parsed.rows.length) {
      if (!silentEmpty) {
        toast(pick("当前日志中未找到符合解析格式的数值行", "No numeric lines matched the active parser"), true);
      }
      return 0;
    }

    resetStoreData(store, { keepKind: true });
    store.clearedByUser = false;
    const count = applyParsedDocumentTo(store, parsed);
    isZoomed = false;
    channelsDirty = true;
    dirty = true;
    applyTexts();
    flushFrame();
    if (!silentEmpty) {
      toast(pick(`已从日志导入 ${count} 个采样点`, `Imported ${count} samples from log`));
    }
    return count;
  }

  function clear() {
    importRequest++;
    if (demoTimer) {
      stopDemo();
      toast(pick("演示波形已清空", "Demo waveform cleared"));
      return;
    }
    if (sourceKey === "file") {
      fileStore = null;
      sourceKey = prevLiveSourceKey || "active";
    } else {
      const sid = resolveTargetSlotId();
      const store = getSlotStore(sid);
      resetStoreData(store, { keepKind: false });
      store.clearedByUser = true;
      lineBuf.clear(`main#${sid}`);
    }
    isZoomed = false;
    channelsDirty = true;
    dirty = false;
    if (chart) {
      chart.destroy();
      chart = null;
    }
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
    const store = activeStore();
    if (!store.xs.length || !store.channels.length) return;
    const fullXs = currentXData(store);
    const scope = q("ch-export-scope")?.value || "all";
    const scaleX = chart?.scales?.x;
    const timed = !store.noTime && prefs.xAxis === "time";
    const withTime = !timed && !store.noTime && store.relSec.length === fullXs.length;
    const sliced = sliceChartCsvData({
      xs: fullXs,
      channels: withTime ? [{key:"time_s",values:store.relSec}, ...store.channels] : store.channels,
      scope,
      isZoomed,
      xMin: scaleX?.min,
      xMax: scaleX?.max,
    });
    if (sliced.empty) {
      toast(pick("当前可视区间内没有数据点，未导出 CSV", "No data points in visible range; CSV not exported"));
      return;
    }
    const { xs, channels, visibleOnly } = sliced;
    const csv = formatChartCsv(xs, channels, timed ? "time_s" : "sample");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const saved = await saveChartFile({
      defaultPath: `kdock-chart-${stamp}.csv`,
      filters: [{ name: "CSV", extensions: ["csv"] }],
      content: csv,
      binary: false,
    });
    if (saved) {
      toast(visibleOnly
        ? pick(`已导出 CSV（可视区间 ${xs.length} / ${fullXs.length} 点）`, `CSV exported (visible ${xs.length} / ${fullXs.length} pts)`)
        : pick(`已导出 CSV（全部 ${fullXs.length} 点）`, `CSV exported (all ${fullXs.length} pts)`));
    }
  }

  async function exportPng() {
    const store = activeStore();
    if (!chart || !chart.ctx || !chart.ctx.canvas) return;
    const srcCanvas = chart.ctx.canvas;
    const geom = computeAxisTickGeometry(chart);
    const pxR = srcCanvas.width / chart.width;
    const sx = pxR / geom.pxR;
    const sy = srcCanvas.height / chart.height / geom.pxR;
    const pad = Math.round(18 * pxR);
    const headerH = Math.round(28 * pxR);
    const out = document.createElement("canvas");
    out.width = srcCanvas.width + pad * 2;
    out.height = srcCanvas.height + pad * 2 + headerH;
    const c = out.getContext("2d");
    c.fillStyle = resolveCanvasColor("var(--surface-1)", "#141923");
    c.fillRect(0, 0, out.width, out.height);

    c.font = `600 ${Math.round(13 * pxR)}px system-ui, -apple-system, sans-serif`;
    let lx = pad;
    const ly = pad + Math.round(14 * pxR);
    const sw = Math.round(10 * pxR);
    for (const ch of store.channels) {
      if (ch.hidden) continue;
      c.fillStyle = ch.color;
      c.fillRect(lx, ly - Math.round(9 * pxR), sw, sw);
      lx += Math.round(14 * pxR);
      c.fillStyle = resolveCanvasColor("hsl(var(--foreground))", "#e2e8f0");
      const label = ch.label || ch.key;
      c.fillText(label, lx, ly);
      lx += c.measureText(label).width + Math.round(16 * pxR);
      if (lx > out.width - Math.round(80 * pxR)) break;
    }

    c.drawImage(srcCanvas, pad, pad + headerH);
    // 与 HTML 刻度层共用同一套实际倍率几何：仅叠加外边距与页眉，不再重复加 bbox.left/top
    const theme = readChartTheme();
    c.fillStyle = theme.axisStroke;
    c.font = `500 ${Math.round(12 * pxR)}px Consolas, ui-monospace, monospace`;
    c.textAlign = "center";
    c.textBaseline = "top";
    for (const t of geom.xTicks) {
      c.fillText(t.text, pad + t.canX * sx, pad + headerH + t.canY * sy);
    }
    c.textAlign = "right";
    c.textBaseline = "alphabetic";
    for (const t of geom.yTicks) {
      const m = c.measureText(t.text);
      const dy = (Number.isFinite(m.actualBoundingBoxAscent) && Number.isFinite(m.actualBoundingBoxDescent))
        ? (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2
        : 4 * pxR;
      c.fillText(t.text, pad + t.canX * sx, pad + headerH + t.canY * sy + dy);
    }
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
    if (saved) toast(pick("已导出 PNG（当前可视画面）", "PNG exported (visible view)"));
  }

  function maybeAutoBackfill(st) {
    if (!demoTimer && st && st.kind === "live" && !st.xs.length && !st.clearedByUser && !st.autoImportedOnce) {
      st.autoImportedOnce = true;
      importFromLog({ silentEmpty: true });
    }
  }

  // ── 6. 绑定交互事件 ──────────────────────────────────────────────
  function bindEvents() {
    q("ch-tab-channels").onclick = () => setParamTab("channels");
    q("ch-tab-config").onclick = () => setParamTab("config");
    q("ch-pause").onclick = () => {
      paused = !paused;
      applyTexts();
      if (!paused) flushFrame();
    };
    q("ch-reset-zoom").onclick = resetZoom;
    q("ch-demo").onclick = toggleDemo;
    q("ch-empty-demo").onclick = toggleDemo;
    q("ch-import-file").onclick = () => void pickAndImportFile();
    q("ch-empty-import-file").onclick = () => void pickAndImportFile();
    q("ch-import-log").onclick = () => importFromLog({ silentEmpty: false });
    q("ch-empty-import").onclick = () => importFromLog({ silentEmpty: false });
    q("ch-back-live").onclick = returnToLive;
    q("ch-export-csv").onclick = () => void exportCsv();
    q("ch-export-png").onclick = () => void exportPng();
    if (q("ch-export-scope")) q("ch-export-scope").onchange = () => applyTexts();
    q("ch-clear").onclick = clear;

    q("ch-source").onchange = () => {
      importRequest++;
      const next = q("ch-source").value || "active";
      if (next !== "file") prevLiveSourceKey = next;
      sourceKey = next;
      if (demoTimer) stopDemo();
      isZoomed = false;
      channelsDirty = true;
      dirty = true;
      maybeAutoBackfill(activeStore());
      applyTexts();
      flushFrame();
    };

    q("ch-sync-history").onchange = () => {
      prefs.syncHistory = Boolean(q("ch-sync-history").checked);
      savePrefs(prefs);
    };

    const syncRegexVis = () => {
      q("ch-regex-wrap").hidden = prefs.mode !== "regex";
    };
    q("ch-mode").value = prefs.mode;
    syncRegexVis();
    q("ch-mode").onchange = () => {
      prefs.mode = q("ch-mode").value;
      activeStore().lastRegexError = "";
      savePrefs(prefs);
      syncRegexVis();
      if (activeStore().rawReplay) reparseActiveSnapshot();
      else updateStatusUi();
    };

    q("ch-regex").value = prefs.customRegex;
    q("ch-regex").oninput = () => {
      prefs.customRegex = q("ch-regex").value;
      savePrefs(prefs);
      const st = activeStore();
      if (prefs.customRegex.trim()) {
        try {
          new RegExp(prefs.customRegex, "g");
          st.lastRegexError = "";
        } catch (err) {
          st.lastRegexError = err && err.message ? err.message : String(err);
        }
      } else {
        st.lastRegexError = "";
      }
      if (!st.lastRegexError && st.rawReplay && prefs.mode === "regex") reparseActiveSnapshot();
      else updateStatusUi();
    };

    q("ch-xaxis").value = prefs.xAxis;
    q("ch-xaxis").onchange = () => {
      if (activeStore().noTime && q("ch-xaxis").value === "time") {
        q("ch-xaxis").value = "index";
        toast(noTimeHint().slice(3),true);
      }
      prefs.xAxis = q("ch-xaxis").value === "time" ? "time" : "index";
      savePrefs(prefs);
      const st = activeStore();
      if (chart && st.xs.length) void rebuildChart();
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
      const st = activeStore();
      trimStoreToKeep(st);
      dirty = true;
      flushFrame();
    };

    q("ch-show-all").onclick = () => {
      const st = activeStore();
      const anyHidden = st.channels.some((c) => c.hidden);
      const nextHidden = !anyHidden;
      st.channels.forEach((ch, idx) => {
        ch.hidden = nextHidden;
        if (chart && chart.series[idx + 1]) chart.setSeries(idx + 1, { show: !nextHidden });
      });
      const list = q("ch-ch-list");
      if (list) list.innerHTML = "";
      renderChannelList();
      syncReadoutBar(st, lastHoverIdx);
    };

    q("chart-box").addEventListener("dblclick", resetZoom);

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (isVisible()) resize();
      });
      resizeObserver.observe(q("chart-box"));
    }

    if (typeof MutationObserver !== "undefined") {
      themeObserver = new MutationObserver(() => {
        const nextSig = readChartTheme().sig;
        if (nextSig === lastThemeSig) return;
        if (chart && isVisible()) {
          void rebuildChart();
        } else if (activeStore().xs.length) {
          themeDirty = true;
        }
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-resolved-theme", "data-mode", "data-preset", "data-palette", "data-scheme", "data-accent", "data-glass", "data-scene", "data-ui-scale", "style", "class"],
      });
    }
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      const watchDpr = () => {
        cleanupDprWatch();
        if (destroyed) return;
        const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
        const onDpr = () => {
          cleanupDprWatch();
          if (destroyed) return;
          const nextSig = readChartTheme().sig;
          if (nextSig !== lastThemeSig) {
            if (chart && isVisible()) void rebuildChart();
            else if (activeStore().xs.length) themeDirty = true;
          }
          watchDpr();
        };
        dprMq = mq;
        dprHandler = onDpr;
        if (mq.addEventListener) mq.addEventListener("change", onDpr, { once: true });
        else if (mq.addListener) mq.addListener(onDpr);
      };
      watchDpr();
    }
  }

  function cleanupDprWatch() {
    if (dprMq && dprHandler) {
      if (dprMq.removeEventListener) dprMq.removeEventListener("change", dprHandler);
      else if (dprMq.removeListener) dprMq.removeListener(dprHandler);
    }
    dprMq = null;
    dprHandler = null;
  }

  mountDom();
  bindEvents();
  applyTexts();
  scheduleRenderTimer();

  function onShow() {
    if (destroyed) return;
    refreshSources();
    maybeAutoBackfill(activeStore());
    if ((themeDirty || (chart && readChartTheme().sig !== lastThemeSig)) && activeStore().xs.length) {
      themeDirty = false;
      channelsDirty = true;
    }
    dirty = true;
    flushFrame();
    requestAnimationFrame(() => { if (!destroyed) resize(); });
  }

  function destroy() {
    destroyed = true;
    rebuildQueued = false;
    stopDemo();
    if (renderTimer) {
      clearInterval(renderTimer);
      renderTimer = null;
    }
    cleanupDprWatch();
    resizeObserver?.disconnect();
    resizeObserver = null;
    themeObserver?.disconnect();
    themeObserver = null;
    if (chart) {
      chart.destroy();
      chart = null;
    }
  }

  return {
    feed,
    syncSessionHistory,
    importDataText,
    pickAndImportFile,
    returnToLive,
    onSlotReconnected,
    onShow,
    resize,
    refreshSources,
    applyLang: applyTexts,
    toggleDemo,
    importFromLog,
    clear,
    resetZoom,
    getState: () => {
      const st = activeStore();
      return {
        sourceKey,
        datasetKind: st.kind,
        datasetLocked: st.locked,
        datasetLabel: st.label,
        syncHistory: prefs.syncHistory,
        mode: prefs.mode,
        sampleMs: prefs.sampleMs,
        keep: prefs.keep,
        xAxis: prefs.xAxis,
        paused,
        isZoomed,
        demoRunning: !!demoTimer,
        points: st.xs.length,
        parsedLines: st.parsedLines,
        ignoredLines: st.ignoredLines,
        channels: st.channels.map((c) => ({ key: c.key, label: c.label, color: c.color, hidden: c.hidden })),
      };
    },
    destroy,
  };
}

// drawClear runs after native resize/clear, before grid and series paths.
// Avoid resizing unchanged canvases since assigning width resets the context.
export function scalePlotCanvas(plot, targetRatio, nativeRatio) {
  const { ctx, width, height } = plot;
  if (!(width > 0 && height > 0 && nativeRatio > 0 && targetRatio > 0)) return;
  const w = Math.max(1, Math.round(width * targetRatio));
  const h = Math.max(1, Math.round(height * targetRatio));
  if (ctx.canvas.width !== w) ctx.canvas.width = w;
  if (ctx.canvas.height !== h) ctx.canvas.height = h;
  ctx.setTransform(w / (width * nativeRatio), 0, 0, h / (height * nativeRatio), 0, 0);
}
