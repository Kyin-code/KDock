// ── 逻辑分析仪：纯计算 VCD / CSV 解析与导出 ─────────────────────────────────
// 无 DOM、无 Tauri 依赖，可在 Node.js 中直接做单元测试，打包时随 logic-analyzer 懒加载。

const DEFAULT_COLORS = [
  "#4ea1ff", "#ffd166", "#7ee787", "#ff8fa3", "#c792ea", "#7fd1e0", "#f5a97f", "#c9d1d9",
  "#9ad6ff", "#e5c07b", "#98c379", "#e06c75", "#c678dd", "#56b6c2", "#d19a66", "#abb2bf",
];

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
  const lines = String(text || "").split(/\r?\n/);
  let scale = 1e-9;
  let inTimescale = false;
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

    if (inTimescale) {
      const m = l.match(/(\d+)\s*([fpnum]?s)/i);
      if (m) scale = Number(m[1]) * (VCD_UNITS[m[2].toLowerCase()] || 1e-9);
      if (l.includes("$end")) inTimescale = false;
      continue;
    }
    if (l.startsWith("$timescale")) {
      const m = l.match(/(\d+)\s*([fpnum]?s)/i);
      if (m) scale = Number(m[1]) * (VCD_UNITS[m[2].toLowerCase()] || 1e-9);
      if (!l.includes("$end")) inTimescale = true;
      continue;
    }
    if (l.startsWith("$var")) {
      const m = l.match(/\$var\s+\S+\s+\d+\s+(\S+)\s+([^\s$]+)/);
      if (m && !byId.has(m[1])) {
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
      if (Number.isFinite(t)) {
        curTime = t * scale;
        ensureEvent(curTime);
      }
      continue;
    }

    const m = l.match(/^([01xzXZ])(\S+)$/);
    if (m) {
      const k = byId.get(m[2]);
      if (k != null) {
        const bit = m[1] === "1" ? 1 : 0;
        if (curTime != null) {
          ensureEvent(curTime).changes[k] = bit;
        } else if (inDumpvars || events.length === 0) {
          initial[k] = bit;
        }
      }
    }
  }

  if (!ids.length || (!events.length && !Object.keys(initial).length)) {
    throw new Error("VCD 里没找到信号（只支持单比特标量）");
  }
  if (!events.length) {
    events.push({ t: 0, changes: initial });
  } else {
    events.sort((a, b) => a.t - b.t);
  }

  const tStart = events[0].t;
  const tEnd = events[events.length - 1].t;
  const span = Math.max(0, tEnd - tStart);
  const step = span > 0 ? Math.max(scale, span / 200000) : scale;
  const n = Math.max(2, Math.min(400000, Math.round(span / step) + 1));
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
    while (gi < events.length && events[gi].t <= t + step * 1e-6) {
      for (const [k, v] of Object.entries(events[gi].changes)) cur[Number(k)] = v;
      gi++;
    }
    for (let k = 0; k < chans.length; k++) chans[k].bits[i] = cur[k];
  }
  return { chans, rate: 1 / step, n };
}

function splitCsvRow(line) {
  return line.split(/[,;\t]/).map((x) => x.trim().replace(/^"(.*)"$/, "$1").trim());
}

const isBitCell = (s) => /^[01]$/.test(s);
const isFiniteNumCell = (s) => s !== "" && Number.isFinite(Number(s));

/**
 * 解析 CSV（支持带表头/无表头、带时间列/无时间列、以及边沿触发的非均匀时间戳 CSV）。
 */
export function parseCsvText(text, colors = DEFAULT_COLORS) {
  const rows = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (!rows.length) throw new Error("CSV 是空的");

  const firstCells = splitCsvRow(rows[0]);
  const allBits = firstCells.every(isBitCell);
  const headerlessTimeRow =
    !allBits
    && firstCells.length >= 2
    && isFiniteNumCell(firstCells[0])
    && firstCells.slice(1).every(isBitCell);

  const headIsHeader = !allBits && !headerlessTimeRow;
  const hasTime = headIsHeader
    ? /^(time|t|时间|时间戳|timestamp)(\s*[\[(][^\]\)]*[\])])?$/i.test(firstCells[0])
    : headerlessTimeRow;

  const bodyRows = headIsHeader ? rows.slice(1) : rows;
  if (!bodyRows.length) throw new Error("CSV 里没有采样");

  const parsed = bodyRows.map(splitCsvRow);
  const ncol = parsed[0].length;
  const off = hasTime ? 1 : 0;
  const nch = Math.max(1, Math.min(16, ncol - off));
  const names = Array.from({ length: nch }, (_, k) =>
    (headIsHeader && firstCells[k + off]) ? firstCells[k + off] : `CH${k}`,
  );

  // 检查时间列是否为非均匀边沿时间戳（例如 Saleae / PulseView 边沿导出）
  let rate = 1e6;
  if (hasTime && parsed.length >= 2) {
    const times = parsed.map((r) => Number(r[0]));
    if (times.every(Number.isFinite)) {
      let minDt = Infinity;
      let maxDt = 0;
      let monotonic = true;
      for (let i = 1; i < times.length; i++) {
        const dt = times[i] - times[i - 1];
        if (dt < -1e-15) { monotonic = false; break; }
        if (dt > 1e-15) {
          if (dt < minDt) minDt = dt;
          if (dt > maxDt) maxDt = dt;
        }
      }
      if (monotonic && minDt < Infinity && maxDt > minDt * 2.5) {
        const t0 = times[0];
        const tEnd = times[times.length - 1];
        const span = Math.max(minDt, tEnd - t0);
        const step = Math.max(minDt, span / 200000);
        const n = Math.max(2, Math.min(400000, Math.round(span / step) + 1));
        const chans = names.map((name, k) => ({
          name,
          color: colors[k % colors.length],
          bits: new Uint8Array(n),
          on: true,
        }));
        let gi = 0;
        const cur = new Uint8Array(nch);
        for (let i = 0; i < n; i++) {
          const t = t0 + i * step;
          while (gi < parsed.length && times[gi] <= t + step * 1e-6) {
            for (let k = 0; k < nch; k++) cur[k] = Number(parsed[gi][k + off]) ? 1 : 0;
            gi++;
          }
          for (let k = 0; k < nch; k++) chans[k].bits[i] = cur[k];
        }
        return { chans, rate: 1 / step, n };
      }
      const dt0 = times[1] - times[0];
      if (dt0 > 0) rate = 1 / dt0;
    }
  }

  const n = parsed.length;
  const chans = names.map((name, k) => ({
    name,
    color: colors[k % colors.length],
    bits: new Uint8Array(n),
    on: true,
  }));
  for (let i = 0; i < n; i++) {
    const row = parsed[i];
    for (let k = 0; k < nch; k++) chans[k].bits[i] = Number(row[k + off]) ? 1 : 0;
  }
  return { chans, rate, n };
}

/** 导出标准 VCD（通道名清洗无空格、同时刻跳变归组、无累计舍入漂移）。 */
export function formatVcdText(chans, rate, maxPoints = 200000) {
  const total = chans.length ? chans[0].bits.length : 0;
  const n = Math.min(total, maxPoints);
  const safeRate = rate > 0 ? rate : 1e6;
  const codes = chans.map((_, i) => vcdCode(i));
  const out = [];
  out.push("$timescale 1ps $end");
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
  const total = chans.length ? chans[0].bits.length : 0;
  const n = Math.min(total, maxPoints);
  const safeRate = rate > 0 ? rate : 1e6;
  const lines = ["time," + chans.map((c) => c.name).join(",")];
  for (let i = 0; i < n; i++) {
    const bits = [];
    for (let k = 0; k < chans.length; k++) bits.push(chans[k].bits[i] ? 1 : 0);
    lines.push((i / safeRate).toFixed(9) + "," + bits.join(","));
  }
  return { text: lines.join("\n") + "\n", n };
}
