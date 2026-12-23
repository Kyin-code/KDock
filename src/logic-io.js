// ── 逻辑分析仪：纯计算 VCD / CSV 解析与导出 ─────────────────────────────────
// 无 DOM、无 Tauri 依赖，可在 Node.js 中直接做单元测试，打包时随 logic-analyzer 懒加载。

const DEFAULT_COLORS = [
  "#4ea1ff", "#ffd166", "#7ee787", "#ff8fa3", "#c792ea", "#7fd1e0", "#f5a97f", "#c9d1d9",
  "#9ad6ff", "#e5c07b", "#98c379", "#e06c75", "#c678dd", "#56b6c2", "#d19a66", "#abb2bf",
];

const MAX_SAMPLES = 8 * 1024 * 1024;
const msg = (zh, en) => globalThis.document?.documentElement?.dataset?.lang === "en" ? en : zh;

function validateRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0 || rate > 1e12) throw new RangeError(msg("采样率无效", "Invalid sample rate"));
}

function exportLength(chans, rate, maxPoints, limit) {
  validateRate(rate);
  if (!Array.isArray(chans) || !chans.length || chans.length > limit) throw new RangeError(msg("通道数越界", "Invalid channel count"));
  const total = chans[0]?.bits?.length;
  if (!total || !Number.isSafeInteger(maxPoints) || maxPoints <= 0) throw new RangeError(msg("采样点数无效", "Invalid sample count"));
  const n = Math.min(total, maxPoints);
  if (n > MAX_SAMPLES) throw new RangeError(msg("采样过长", "Too many samples"));
  for (const channel of chans) {
    if (channel?.bits?.length !== total) throw new RangeError(msg("通道长度不一致", "Mismatched channel lengths"));
    for (let i = 0; i < n; i++) {
      if (channel.bits[i] !== 0 && channel.bits[i] !== 1) throw new Error(msg("采样值必须是 0 或 1", "Samples must be 0 or 1"));
    }
  }
  return n;
}

// One sample per byte, least significant bit first. Accept views with offsets.
export function parseBinBytes(input, rate, colors = DEFAULT_COLORS) {
  validateRate(rate);
  const data = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  if (!(data instanceof Uint8Array || Array.isArray(data)) || !data.length || data.length > MAX_SAMPLES) {
    throw new RangeError(msg("BIN 数据为空、过大或格式错误", "Empty, oversized or invalid BIN input"));
  }
  const chans = Array.from({ length: 8 }, (_, k) => ({
    name: "CH" + k, color: colors[k % colors.length], bits: new Uint8Array(data.length), on: true,
  }));
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if (!Number.isInteger(b) || b < 0 || b > 255) throw new RangeError(msg("BIN 字节越界", "Invalid BIN byte"));
    for (let k = 0; k < 8; k++) chans[k].bits[i] = (b >>> k) & 1;
  }
  return { chans, rate, n: data.length };
}

export function formatBinBytes(chans, rate, maxPoints = MAX_SAMPLES) {
  const n = exportLength(chans, rate, maxPoints, 8);
  const bytes = new Uint8Array(n);
  chans.forEach(({ bits }, k) => {
    for (let i = 0; i < n; i++) bytes[i] |= bits[i] << k;
  });
  return { bytes, n, rate };
}

const VCD_UNITS = { s: 1, ms: 1e-3, us: 1e-6, ns: 1e-9, ps: 1e-12, fs: 1e-15 };

/** 清洗 VCD `$var` 信号名：IEEE 1364 标识符不能包含空白或 `$`。 */
export function sanitizeVcdName(raw, idx = 0) {
  const cleaned = String(raw || "")
    .replace(/[^A-Za-z0-9_.-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || `CH${idx}`;
}

/** 分配 VCD 标识符代码（ASCII 33..126，共 94 个单字符，超出自动扩展为双字符）。 */
export function vcdCode(idx) {
  const a = String.fromCharCode(33 + (idx % 94));
  if (idx < 94) return a;
  const b = String.fromCharCode(33 + (Math.floor(idx / 94) % 94));
  return b + a;
}

/**
 * 解析 VCD（支持单行/多行 $timescale、#0 之前的 $dumpvars 初始值、大小写 x/z、
 * 非零起始时间归一化，以及单比特标量信号）。
 */
export function parseVcdText(text, colors = DEFAULT_COLORS) {
  // Comments may contain examples that look exactly like VCD data.
  // Only a complete KDock metadata comment carries sampling information.
  let metadata = null;
  const source = String(text || "").replace(/\$comment(?=\s)([\s\S]*?)(?:\s\$end(?=\s|$)|$)/gi, (block, body) => {
    if (!/\s\$end$/i.test(block)) throw new Error(msg("VCD 注释未结束", "Unterminated VCD comment"));
    const fields = body.trim().match(/^KDock samples=(\d+) rate=([.0-9e+-]+)$/i);
    if (fields) metadata = fields;
    return "\n";
  });
  const lines = source.split(/\r\n?|\n/);
  const scaleDecl = source.match(/\$timescale\s+(\d+)\s*([fpnum]?s)\s*\$end/i);
  const scale = scaleDecl ? Number(scaleDecl[1]) * VCD_UNITS[scaleDecl[2].toLowerCase()] : 1e-9;
  if (!(scale > 0 && Number.isFinite(scale)) || (source.includes("$timescale") && !scaleDecl)) {
    throw new Error(msg("无效 VCD 时间单位", "Invalid VCD timescale"));
  }
  let values = 0;
  let inDumpvars = false;
  let curTime = null;
  const events = [];           // [{ t: 秒, changes: { chIdx: 0|1 } }]
  const initial = {};          // #0 之前（例如 $dumpvars）出现的初始电平
  const byId = new Map();
  const ids = [];

  const ensureEvent = (t) => {
    const last = events[events.length - 1];
    if (last && Math.abs(last.t - t) <= 1e-18) return last;
    const ev = { t, changes: {} };
    events.push(ev);
    return ev;
  };

  for (const raw of lines) {
    const l = raw.trim();
    if (!l) continue;

    if (l.startsWith("$var")) {
      const m = l.match(/\$var\s+\S+\s+1\s+(\S+)\s+([^\s$]+)/);
      if (m && !byId.has(m[1])) {
        if (ids.length >= 64) throw new RangeError(msg("VCD 最多 64 路", "At most 64 VCD signals"));
        byId.set(m[1], ids.length);
        ids.push({ id: m[1], name: m[2] });
      }
      continue;
    }
    if (l.startsWith("$dumpvars")) {
      inDumpvars = !l.includes("$end");
      continue;
    }
    if (l === "$end") {
      inDumpvars = false;
      continue;
    }
    if (l[0] === "$") continue;

    if (l[0] === "#") {
      const t = Number(l.slice(1));
      if (!/^#\d+$/.test(l) || !Number.isSafeInteger(t) || !Number.isFinite(t * scale)
        || (curTime != null && t * scale < curTime)) throw new Error(msg("VCD 时间戳无效或倒退", "Invalid or decreasing VCD timestamp"));
      curTime = t * scale;
      ensureEvent(curTime);
      continue;
    }

    const m = l.match(/^([01xzXZ])(\S+)$/);
    if (m) {
      const k = byId.get(m[2]);
      if (k != null) {
        values++;
        const bit = m[1] === "1" ? 1 : 0;
        if (curTime != null) {
          ensureEvent(curTime).changes[k] = bit;
        } else if (inDumpvars || events.length === 0) {
          initial[k] = bit;
        }
      }
    }
  }

  if (!ids.length || !values) {
    throw new Error(msg("VCD 里没找到信号（只支持单比特标量）", "No scalar signals in VCD"));
  }
  if (!events.length) {
    events.push({ t: 0, changes: initial });
  }

  const tStart = events[0].t;
  const tEnd = events[events.length - 1].t;
  const span = Math.max(0, tEnd - tStart);
  let step = span > 0 ? Math.max(scale, span / 200000) : scale;
  let n = Math.max(2, Math.min(200001, Math.round(span / step) + 1));
  if (metadata) {
    const count = Number(metadata[1]), hz = Number(metadata[2]);
    validateRate(hz);
    if (count < 1 || count > MAX_SAMPLES || count * ids.length > 32 * 1024 * 1024 || Math.abs(count / hz - span) > scale) {
      throw new Error(msg("VCD 采样信息不一致", "Inconsistent VCD sample metadata"));
    }
    step = 1 / hz;
    n = count;
  }
  const chans = ids.map((x, k) => ({
    name: x.name,
    color: colors[k % colors.length],
    bits: new Uint8Array(n),
    on: true,
  }));

  const cur = ids.map((_, k) => (initial[k] ? 1 : 0));
  let gi = 0;
  for (let i = 0; i < n; i++) {
    const t = tStart + i * step;
    while (gi < events.length && events[gi].t <= t + (metadata ? scale * 0.501 : step * 1e-6)) {
      for (const [k, v] of Object.entries(events[gi].changes)) cur[Number(k)] = v;
      gi++;
    }
    for (let k = 0; k < chans.length; k++) chans[k].bits[i] = cur[k];
  }
  return { chans, rate: 1 / step, n };
}

function splitCsvRow(line) {
  const cells = [];
  let cell = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && /[,;\t]/.test(char)) {
      cells.push(cell.trim());
      cell = "";
    } else cell += char;
  }
  if (quoted) throw new Error(msg("CSV 引号未闭合", "Unclosed CSV quote"));
  cells.push(cell.trim());
  return cells;
}

function csvName(name, i) {
  let value = String(name || "CH" + i).replace(/[\r\n]+/g, " ").trim();
  if (/^[=+@-]/.test(value)) value = "'" + value;
  return /[,;\t"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
}

const isBitCell = s => s === "0" || s === "1";
const numeric = s => s !== "" && Number.isFinite(Number(s));

export function parseCsvText(text, colors = DEFAULT_COLORS) {
  const rows = String(text ?? "").replace(/^\uFEFF/, "").split(/\r\n?|\n/)
    .filter(line => line.trim() && !line.trimStart().startsWith("#")).map(splitCsvRow);
  if (!rows.length) throw new Error(msg("CSV 是空的", "Empty CSV"));
  const first = rows[0];
  const header = !first.every(isBitCell) && !numeric(first[0]);
  const time = first[0].match(/^(?:time|t|时间|时间戳|timestamp)(?:\s*[\[(]([^\])]+)[\])])?$/i);
  const off = Number(header ? !!time : first.length > 1 && rows.some(r => numeric(r[0]) && !isBitCell(r[0])));
  const unit = (time?.[1] || "s").toLowerCase().replace(/[μµ]/g, "u");
  if (!Object.hasOwn(VCD_UNITS, unit)) throw new Error(msg("未知的时间单位", "Unknown time unit"));
  if (header) rows.shift();
  const nch = first.length - off;
  if (!rows.length || rows.length > MAX_SAMPLES || nch < 1 || nch > 16) {
    throw new RangeError(msg("CSV 需要 1 至 16 路及有效采样", "CSV needs 1–16 channels and valid samples"));
  }
  const times = [];
  let minDt = Infinity, maxDt = 0;
  rows.forEach((row, i) => {
    if (row.length !== first.length || !row.slice(off).every(isBitCell) || (off && !numeric(row[0]))) {
      throw new Error(msg("CSV 采样列或电平无效 #", "Invalid CSV sample #") + (i + 1));
    }
    if (!off) return;
    const t = (Number(row[0]) - Number(rows[0][0])) * VCD_UNITS[unit];
    if (!Number.isFinite(t) || (i && t <= times[i - 1])) throw new Error(msg("时间戳必须严格递增", "Timestamps must increase"));
    if (i) {
      minDt = Math.min(minDt, t - times[i - 1]);
      maxDt = Math.max(maxDt, t - times[i - 1]);
    }
    times.push(t);
  });
  const span = times.at(-1);
  const resample = times.length > 1 && maxDt > minDt * 1.0001;
  const n = resample ? Math.min(200001, Math.round(span / minDt) + 1) : rows.length;
  const rate = times.length > 1 ? (n - 1) / span : 1e6;
  validateRate(rate);
  const chans = Array.from({ length: nch }, (_, k) => ({
    name: (header && first[k + off]) || "CH" + k,
    color: colors[k % colors.length], bits: new Uint8Array(n), on: true,
  }));
  let sample = 0;
  for (let i = 0; i < n; i++) {
    if (resample) {
      while (sample + 1 < rows.length && times[sample + 1] <= (i + 1e-6) / rate) sample++;
    } else sample = i;
    for (let k = 0; k < nch; k++) chans[k].bits[i] = Number(rows[sample][k + off]);
  }
  return { chans, rate, n };
}

/** 导出标准 VCD（通道名清洗无空格、同时刻跳变归组、无累计舍入漂移）。 */
export function formatVcdText(chans, rate, maxPoints = 200000) {
  const n = exportLength(chans, rate, maxPoints, 64);
  const safeRate = rate;
  if (!Number.isSafeInteger(Math.round(n * 1e12 / rate)) || n * chans.length > 32 * 1024 * 1024) {
    throw new RangeError(msg("VCD 采样跨度过大", "VCD recording too long"));
  }
  const codes = chans.map((_, i) => vcdCode(i));
  const out = [];
  out.push("$timescale 1ps $end");
  out.push(`$comment KDock samples=${n} rate=${rate} $end`);
  out.push("$scope module logic $end");
  chans.forEach((c, i) => {
    out.push(`$var wire 1 ${codes[i]} ${sanitizeVcdName(c.name, i)} $end`);
  });
  out.push("$upscope $end");
  out.push("$enddefinitions $end");
  if (n > 0) {
    out.push("#0");
    out.push("$dumpvars");
    const prev = new Uint8Array(chans.length);
    for (let k = 0; k < chans.length; k++) {
      const v = chans[k].bits[0] ? 1 : 0;
      prev[k] = v;
      out.push(`${v}${codes[k]}`);
    }
    out.push("$end");
    let lastT = 0;
    for (let i = 1; i < n; i++) {
      const changes = [];
      for (let k = 0; k < chans.length; k++) {
        const v = chans[k].bits[i] ? 1 : 0;
        if (v !== prev[k]) {
          prev[k] = v;
          changes.push(`${v}${codes[k]}`);
        }
      }
      if (changes.length) {
        const t = Math.round((i * 1e12) / safeRate);
        if (t > lastT) {
          out.push(`#${t}`);
          lastT = t;
        }
        for (const c of changes) out.push(c);
      }
    }
    const endT = Math.round((n * 1e12) / safeRate);
    if (endT > lastT) out.push(`#${endT}`);
  }
  return { text: out.join("\n") + "\n", n };
}

/** 导出 CSV（time + 各通道 0/1）。 */
export function formatCsvText(chans, rate, maxPoints = 200000) {
  const n = exportLength(chans, rate, maxPoints, 16);
  const lines = ["time," + chans.map((c, k) => csvName(c.name, k)).join(",")];
  for (let i = 0; i < n; i++) {
    const bits = [];
    for (let k = 0; k < chans.length; k++) bits.push(chans[k].bits[i] ? 1 : 0);
    lines.push(String(i / rate) + "," + bits.join(","));
  }
  return { text: lines.join("\n") + "\n", n };
}
