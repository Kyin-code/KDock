// ── 逻辑分析仪：波形查看 + 协议解码 + 导入导出 ──────────────────────────────
// 参考 DSView / PulseView 的用法：左边通道列（名字 / 颜色 / 显示开关 / 当前电平），
// 右边波形区（滚轮缩放、拖动平移、点一下放光标 A、Shift+点放 B、双击适应窗口），
// 底下按解码器各占一行，把解出来的字节/字段贴着波形画出来。
//
// 解码器在 logic-decoders.js（19 种，纯计算，Node 里能直接跑测试）；
// 示例信号在 logic-demo.js（三个场景，按协议规范手工拼的波形）。
// 真机采集（fx2lafw / DSLogic 这类 USB 逻辑分析仪）还没接驱动 —— 数据来源是
// 示例 / VCD / CSV / 原始二进制；接驱动时只要把采样换一下，其余链路不用动。
//
// agent 那边能：读状态、读解码结果、**改配置**（采样率 / 解码器 / 通道显隐 / 视图 / 光标）、
// 触发采集、存文件；**采集到的数据本身 agent 改不了**（只能重新采集或让用户导入）。

import { open as dlgOpen } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import {
  DECODERS, DEC_CATS, CLS_COLOR, mkCtx, decList, decDefaults, normalizeDec, decBrief, decodeItems, fmtItems,
} from "./logic-decoders.js";
import { scenarioList, buildScenario } from "./logic-demo.js";
import {
  parseVcdText,
  parseCsvText,
  formatVcdText,
  formatCsvText,
  parseBinBytes,
  formatBinBytes,
} from "./logic-io.js";

if (typeof document !== "undefined" && document.head) {
  void import("./styles/logic-analyzer.css").then(() => {
    if (laBound) requestAnimationFrame(() => renderAll());
  });
}

const $id = (id) => document.getElementById(id);
const T = (s) => (typeof window !== "undefined" && window.kdockT ? window.kdockT(s) : s);
const laIsEn = () =>
  (typeof document !== "undefined" && document.documentElement?.dataset?.lang === "en") ||
  (typeof window !== "undefined" && window.kdockLang === "en");
const pick = (zh, enText) => (laIsEn() ? enText : zh);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const LA_MAX_CANVAS_DIM = 8192;
const LA_MAX_CANVAS_PIXELS = 12_000_000;
const decIds = new WeakMap();

/** 全局状态：数据 + 视图 + 光标 + 解码器 */
const LA = {
  rate: 1e6,              // 采样率（Hz）
  chans: [],              // [{ name, color, bits: Uint8Array, on: true }]
  n: 0,                   // 采样点数
  src: "",                // 当前来源说明
  view: { t0: 0, span: 0 },   // 视图窗口（秒）
  cur: { a: null, b: null },  // 光标（秒）
  marks: [],                  // 额外标记 [{ name, t, color }]，A/B 仍是主光标
  activeMark: -1,
  rowScale: 1,                // 纵向倍率：波形太密时放大行高
  hover: null,                // 鼠标位置（秒）
  hoverX: null,               // 鼠标相对波形区 X 像素（用于列级抗混叠采样）
  hoverDec: null,             // 鼠标下的解码项
  decHits: [],                // 解码项命中区（随每次重绘更新）
  dec: [],                    // 解码器 [{ kind, opts... }]
  decSeq: 0,                  // 解码器实例 ID 递增计数
  decOpenIds: new Set(),      // 已展开的解码器配置实例 ID
  resOpenIds: new Set(),      // 已展开的解码结果协议实例 ID
  decResultsKey: "",          // 底部解码结果快照键（避免无变化重建 DOM）
  sel: 0,                     // 当前通道（测量用）
  drag: null,
  dataVer: 0,                 // 数据版本号（用于解码缓存失效）
  decCache: new Map(),        // `${dataVer}|${rate}|${JSON.stringify(d)}` -> items[]
  decodeLayout: "separate",
  foldDecTracks: false,       // 波形区协议解码轨道折叠状态
  dockOpen: false,            // 底部标签页抽屉（默认收起保持低密度）
  dockTab: "decoders",        // 当前激活的底部标签页
  searchHits: [],             // 多重搜索结果
  searchIdx: -1,              // 当前定位到的搜索结果索引
  stageW: 0,
  stageH: 0,
  stageAxis: 28,
  stageRowH: 28,
  stageDpr: 1,
  stageScaleX: 1,
  stageScaleY: 1,
  curBadgeKey: "",
  paletteKey: "",
  palette: null,
};

function getDecId(d) {
  if (!d || typeof d !== "object") return "";
  let id = decIds.get(d);
  if (!id) {
    id = "dec-" + (++LA.decSeq);
    decIds.set(d, id);
  }
  return id;
}

function pruneDecFoldSets() {
  const active = new Set(LA.dec.map((d) => getDecId(d)));
  for (const id of [...LA.decOpenIds]) if (!active.has(id)) LA.decOpenIds.delete(id);
  for (const id of [...LA.resOpenIds]) if (!active.has(id)) LA.resOpenIds.delete(id);
}

export function logicTotalDuration(n, rate) {
  const count = Number(n) || 0;
  const hz = Number(rate) || 0;
  return count > 0 && hz > 0 ? count / hz : 1e-3;
}

export function logicMinSpan(n, rate) {
  const total = logicTotalDuration(n, rate);
  const hz = Number(rate) || 0;
  if (!(hz > 0) || !(Number(n) > 0)) return total;
  return Math.min(total, 4 / hz);
}

export function computeLogicCanvasMetrics(W, H, requestedDpr = 1) {
  const cssW = Math.max(1, Math.round(Number(W) || 1));
  const cssH = Math.max(1, Math.round(Number(H) || 1));
  let scale = Math.max(1, Math.min(4, Number(requestedDpr) || 1));
  if (cssW * scale > LA_MAX_CANVAS_DIM) scale = Math.min(scale, LA_MAX_CANVAS_DIM / cssW);
  if (cssH * scale > LA_MAX_CANVAS_DIM) scale = Math.min(scale, LA_MAX_CANVAS_DIM / cssH);
  const maxScaleByArea = Math.sqrt(LA_MAX_CANVAS_PIXELS / (cssW * cssH));
  if (scale > maxScaleByArea) scale = maxScaleByArea;
  let bw = Math.max(1, Math.min(LA_MAX_CANVAS_DIM, Math.floor(cssW * scale)));
  let bh = Math.max(1, Math.min(LA_MAX_CANVAS_DIM, Math.floor(cssH * scale)));
  if (bw * bh > LA_MAX_CANVAS_PIXELS) {
    if (bw >= bh) bw = Math.max(1, Math.floor(LA_MAX_CANVAS_PIXELS / bh));
    else bh = Math.max(1, Math.floor(LA_MAX_CANVAS_PIXELS / bw));
  }
  return { bw, bh, scaleX: bw / cssW, scaleY: bh / cssH };
}
const COLORS = ["#4ea1ff", "#ffd166", "#7ee787", "#ff8fa3", "#c792ea", "#7fd1e0", "#f5a97f", "#c9d1d9",
  "#9ad6ff", "#e5c07b", "#98c379", "#e06c75", "#c678dd", "#56b6c2", "#d19a66", "#abb2bf"];
const COLORS_LIGHT = ["#1d6ce0", "#c27803", "#1e8e3e", "#d6336c", "#7c3aed", "#0284c7", "#c2410c", "#475569",
  "#2563eb", "#b45309", "#15803d", "#be123c", "#6d28d9", "#0e7490", "#9a3412", "#334155"];
const laIsLight = () =>
  document.documentElement.dataset.resolvedTheme === "light" ||
  document.documentElement.dataset.theme === "light" ||
  (document.documentElement.dataset.theme === "auto" && matchMedia("(prefers-color-scheme: light)").matches);
const chanColor = (ch, idx) => {
  if (!laIsLight()) return ch.color || COLORS[idx % COLORS.length];
  const i = COLORS.indexOf(ch.color);
  return COLORS_LIGHT[(i >= 0 ? i : idx) % COLORS_LIGHT.length];
};
const MARK_COLORS = ["#ff9f43", "#ff6b9d", "#5ad1ff", "#b18cff", "#ffd166", "#4fd1a1"];

/* ============================ 数据 ============================ */

function bumpLogicDataVer() {
  LA.dataVer += 1;
  LA.decCache.clear();
  const out = $id("la-dsv-out");
  if (out && (out.textContent === T("解码中…") || out.textContent === T("正在取消…"))) {
    out.textContent = "";
  }
}

function setChans(list, rate, src, { fit = false } = {}) {
  LA.chans = list;
  LA.rate = rate;
  LA.n = list.length ? list[0].bits.length : 0;
  LA.src = src;
  bumpLogicDataVer();
  LA.sel = list.length ? Math.max(0, Math.min(list.length - 1, LA.sel)) : 0;
  if (LA.dec.length && list.length) {
    LA.dec = LA.dec.filter((d) => !normalizeDec(d, list.length).err);
  }
  LA.ctx = mkCtx(rate, list);
  LA.cur = { a: null, b: null };
  LA.marks = [];
  LA.activeMark = -1;
  LA.hover = null;
  LA.hoverX = null;
  LA.searchHits = [];
  LA.searchIdx = -1;
  LA.renderKey = "";
  LA.curBadgeKey = "";
  LA.decResultsKey = "";
  pruneDecFoldSets();
  if (fit) fitView();
  else autoView();
  renderAll();
  renderSearchResults();
}

const at = (ch, i) => (i >= 0 && i < LA.n ? (ch.bits[i] ? 1 : 0) : 0);
/** 时间（秒）→ 采样下标 */
const t2i = (t) => Math.round(t * LA.rate);

/**
 * 列级 min/max/边沿包络抗混叠采样（#41 根治高密缩放与 PWM 悬停 0/1 随机跳变）。
 * 当一个像素列跨多个采样且包含高低跳变时，返回确定性的 "0/1" 电平包络而非单点混叠采样。
 */
export function sampleColumnEnvelope(ch, i0, i1, n = ch?.bits?.length || 0, opts = {}) {
  if (!ch || !ch.bits || n <= 0) return { lo: null, hi: null, transitions: 0, label: "—" };
  const a = Math.max(0, Math.min(n - 1, Math.floor(i0)));
  const b = Math.max(a, Math.min(n - 1, Math.floor(i1)));
  let prev = ch.bits[a] ? 1 : 0;
  let lo = prev;
  let hi = prev;
  let transitions = 0;
  const stopOnToggle = Boolean(opts && opts.stopOnToggle);
  for (let i = a + 1; i <= b; i++) {
    const v = ch.bits[i] ? 1 : 0;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
    if (v !== prev) {
      transitions += 1;
      prev = v;
      if (stopOnToggle && lo === 0 && hi === 1) break;
    }
  }
  return { lo, hi, transitions, label: lo === hi ? String(lo) : "0/1" };
}

function fairSelectByQuota(buckets, limit) {
  const cap = Math.max(0, Math.floor(Number(limit) || 0));
  if (!cap) return [];
  const active = buckets.filter((b) => Array.isArray(b) && b.length > 0);
  if (!active.length) return [];
  if (active.length === 1) return active[0].slice(0, cap);
  const quotas = new Array(active.length).fill(0);
  let remaining = cap;
  let open = active.map((_, i) => i);
  while (remaining > 0 && open.length > 0) {
    const share = Math.max(1, Math.floor(remaining / open.length));
    const nextOpen = [];
    for (const idx of open) {
      if (remaining <= 0) break;
      const avail = active[idx].length - quotas[idx];
      const take = Math.min(avail, share, remaining);
      quotas[idx] += take;
      remaining -= take;
      if (quotas[idx] < active[idx].length) nextOpen.push(idx);
    }
    open = nextOpen;
  }
  const out = [];
  for (let i = 0; i < active.length; i++) {
    if (quotas[i] > 0) out.push(...active[i].slice(0, quotas[i]));
  }
  return out;
}

/**
 * 多重搜索与快速定位（REQ-14）：支持协议解码关键字/正则、协议筛选、通道边沿/电平、
 * 多通道位模式（如 0=1,1=0 或 CH0=1,CH1=0）以及时间范围组合检索。
 */
export function searchLogicMatches({
  chans = [],
  dec = [],
  rate = 1e6,
  n = 0,
  decodeFn = null,
  query = "",
  proto = "",
  channel = -1,
  edge = "",
  pattern = "",
  tMin = null,
  tMax = null,
  limit = 400,
} = {}) {
  const cap = Math.max(0, Math.floor(Number(limit) || 0));
  if (!n || !rate || !cap) return [];
  const totalT = logicTotalDuration(n, rate);
  const minT = tMin != null && Number.isFinite(tMin) ? Math.max(0, tMin) : 0;
  const maxT = tMax != null && Number.isFinite(tMax) ? Math.min(totalT, tMax) : totalT;
  if (maxT < minT) return [];
  const iFirst = Math.max(0, Math.ceil(minT * rate - 1e-9));
  const iLast = Math.min(n - 1, Math.floor(maxT * rate + 1e-9));

  const qRaw = String(query || "").trim();
  let qRe = null;
  const qLow = qRaw.toLowerCase();
  if (qRaw.startsWith("/") && qRaw.lastIndexOf("/") > 0) {
    const last = qRaw.lastIndexOf("/");
    try {
      qRe = new RegExp(qRaw.slice(1, last), qRaw.slice(last + 1) || "i");
    } catch (_) {
      qRe = null;
    }
  }
  const matchText = (s) => {
    if (!qRaw) return true;
    const str = String(s == null ? "" : s);
    if (qRe) {
      qRe.lastIndex = 0;
      return qRe.test(str);
    }
    return str.toLowerCase().includes(qLow);
  };

  const edgeKind = String(edge || "").trim();
  const patRaw = String(pattern || "").trim();
  const wantDec = Boolean(qRaw || proto || (!edgeKind && !patRaw));

  // 1. 协议解码内容检索（按解码器独立桶分额限流，防单协议饿死其他协议或边沿/模式）
  let decHits = [];
  if (wantDec && typeof decodeFn === "function") {
    const decBuckets = [];
    for (const d of dec) {
      if (d.on === false) continue;
      if (proto && d.kind !== proto) continue;
      const spec = DECODERS[d.kind];
      const name = spec ? T(spec.name) : String(d.kind);
      const items = decodeFn(d) || [];
      const bucket = [];
      for (const it of items) {
        const t0 = it.i0 / rate;
        const t1 = Math.max(t0, it.i1 / rate);
        if (t1 < minT - 1e-12 || t0 > maxT + 1e-12) continue;
        const hay = `${name} ${d.kind} ${it.text}`;
        if (!matchText(hay)) continue;
        bucket.push({
          kind: name,
          detail: String(it.text),
          t0,
          t1,
          chIdx: typeof d.ch === "number" ? d.ch : -1,
          source: "decode",
        });
        if (bucket.length >= cap) break;
      }
      if (bucket.length) {
        bucket.sort((a, b) => a.t0 - b.t0);
        decBuckets.push(bucket);
      }
    }
    decHits = fairSelectByQuota(decBuckets, cap);
    decHits.sort((a, b) => a.t0 - b.t0);
  }

  // 2. 通道边沿检索（channel === -1 遍历全部通道，精确按 [iFirst, iLast] 并读取前一位避免漏起点边沿或误收越界末点）
  let edgeHits = [];
  if (edgeKind && iFirst <= iLast) {
    const chNum = channel === "" || channel == null ? -1 : Number(channel);
    const targets = [];
    if (Number.isInteger(chNum) && chNum >= 0) {
      if (chans[chNum]?.bits) targets.push(chNum);
    } else if (Number.isNaN(chNum) || chNum < 0) {
      for (let idx = 0; idx < chans.length; idx++) {
        if (chans[idx]?.bits) targets.push(idx);
      }
    }
    const edgeStart = Math.max(1, iFirst);
    if (edgeStart <= iLast && targets.length) {
      const chBuckets = [];
      for (const chIdx of targets) {
        const ch = chans[chIdx];
        const chLen = Math.min(n, ch.bits.length);
        const lastIdx = Math.min(iLast, chLen - 1);
        if (edgeStart > lastIdx) continue;
        const bucket = [];
        let prev = ch.bits[edgeStart - 1] ? 1 : 0;
        for (let i = edgeStart; i <= lastIdx && bucket.length < cap; i++) {
          const v = ch.bits[i] ? 1 : 0;
          if (v === prev) continue;
          const isRise = prev === 0 && v === 1;
          const isFall = prev === 1 && v === 0;
          if (
            edgeKind === "any" ||
            (edgeKind === "rising" && isRise) ||
            (edgeKind === "falling" && isFall)
          ) {
            const t = i / rate;
            bucket.push({
              kind: ch.name,
              detail: isRise ? pick("上升沿 ↑", "Rising ↑") : pick("下降沿 ↓", "Falling ↓"),
              t0: t,
              t1: Math.min(totalT, (i + 1) / rate),
              chIdx,
              source: "edge",
            });
          }
          prev = v;
        }
        if (bucket.length) chBuckets.push(bucket);
      }
      edgeHits = fairSelectByQuota(chBuckets, cap);
      edgeHits.sort((a, b) => a.t0 - b.t0);
    }
  }

  // 3. 多通道位模式检索（如 "0=1,1=0" 或 "CH0=1,CH1=0"，严格限定在精确样本区间 [iFirst, iLast]）
  const patHits = [];
  if (patRaw && iFirst <= iLast) {
    const conds = [];
    for (const part of patRaw.split(/[\s,;]+/).filter(Boolean)) {
      const m = part.match(/^(?:CH)?(\d+)\s*=\s*([01])$/i);
      if (!m) continue;
      const idx = Number(m[1]);
      if (idx >= 0 && idx < chans.length && chans[idx]?.bits) conds.push([idx, Number(m[2])]);
    }
    if (conds.length) {
      let maxLen = n;
      for (const [idx] of conds) maxLen = Math.min(maxLen, chans[idx].bits.length);
      const lastIdx = Math.min(iLast, maxLen - 1);
      let inMatch = false;
      let matchStart = -1;
      for (let i = iFirst; i <= lastIdx && patHits.length < cap; i++) {
        let ok = true;
        for (let c = 0; c < conds.length; c++) {
          if ((chans[conds[c][0]].bits[i] ? 1 : 0) !== conds[c][1]) {
            ok = false;
            break;
          }
        }
        if (ok && !inMatch) {
          inMatch = true;
          matchStart = i;
        } else if (!ok && inMatch) {
          patHits.push({
            kind: pick("模式", "Pattern"),
            detail: patRaw,
            t0: matchStart / rate,
            t1: Math.min(totalT, Math.max(matchStart + 1, i) / rate),
            chIdx: conds[0][0],
            source: "pattern",
          });
          inMatch = false;
        }
      }
      if (inMatch && patHits.length < cap) {
        patHits.push({
          kind: pick("模式", "Pattern"),
          detail: patRaw,
          t0: matchStart / rate,
          t1: Math.min(totalT, (lastIdx + 1) / rate),
          chIdx: conds[0][0],
          source: "pattern",
        });
      }
    }
  }

  // 按活跃来源公平分额合并后再统一按时间排序，防止任一高频来源在排序前饿死其他来源
  const merged = fairSelectByQuota([decHits, edgeHits, patHits], cap);
  merged.sort((a, b) => a.t0 - b.t0);
  return merged;
}

/** 适应窗口：整段数据铺满（总时长统一 n / rate，保证末位样本完整可见） */
function fitView() {
  LA.view.span = logicTotalDuration(LA.n, LA.rate);
  LA.view.t0 = 0;
}

/** 打开数据时的第一屏：最多铺 20k 个采样点，先让人看清边沿；
 *  想看整段再用「适应窗口」。整段直接铺满时每像素上百次跳变，再高的分辨率
 *  也只能显示成一条实心带。 */
function autoView() {
  const total = logicTotalDuration(LA.n, LA.rate);
  const minSpan = logicMinSpan(LA.n, LA.rate);
  const readable = 20000 / Math.max(1, LA.rate);
  LA.view.span = Math.min(total, Math.max(minSpan, Math.max(1e-3, readable)));
  LA.view.t0 = 0;
}

/* ---------- 示例信号：三个场景，见 logic-demo.js ---------- */
function loadScenario(id) {
  const r = buildScenario(id);
  if (!r) return;
  LA.dec = r.decoders.map((d) => (normalizeDec(d, r.chans.length).dec || d));
  setChans(r.chans, r.rate, T(r.note), { fit:true });
  LA.scenario = id;
  msg(T("已载入示例：") + T(r.note));
}

/* ============================ 导入 ============================ */

/** VCD：$timescale / $var / #time / 0! 1" bx ... 只认单比特标量 */
function parseVcd(text) {
  let r;
  try {
    r = parseVcdText(text, COLORS);
  } catch (e) {
    throw new Error(T(e && e.message ? e.message : String(e)));
  }
  setChans(r.chans, r.rate, T("导入 VCD") + "：" + T("{n} 个信号 / {m} 点").replace("{n}", r.chans.length).replace("{m}", r.n));
}

/** CSV：每行一个采样（首行可以是表头 time,ch0,... 或 ch0,ch1,...；也支持无表头与非均匀边沿时间戳） */
function parseCsv(text) {
  let r;
  try {
    r = parseCsvText(text, COLORS);
  } catch (e) {
    throw new Error(T(e && e.message ? e.message : String(e)));
  }
  setChans(r.chans, r.rate, T("导入 CSV") + "：" + T("{n} 个信号 / {m} 点").replace("{n}", r.chans.length).replace("{m}", r.n));
}
/** 原始二进制：复用 logic-io.js 的 parseBinBytes（1 字节 = 8 通道，LSB 为 CH0），消除重复解析逻辑 */
function parseBin(bytes, rate) {
  let r;
  try {
    r = parseBinBytes(bytes, rate, COLORS);
  } catch (e) {
    throw new Error(T(e && e.message ? e.message : String(e)));
  }
  setChans(r.chans, r.rate, T("导入二进制") + "：" + T("{m} 点").replace("{m}", r.n));
}

/** 将最多 16 路通道打包为连续字节流（1–8 路直用 formatBinBytes，9–16 路双字节高低位交错复用 formatBinBytes） */
export function packLogicSamples(chans, rate, maxPoints = 200000) {
  const chSlice = (chans || []).slice(0, 16);
  const chn = chSlice.length;
  const bps = chn > 8 ? 2 : 1;
  if (bps === 1) {
    const { bytes, n } = formatBinBytes(chSlice, rate, maxPoints);
    return { bytes, bps: 1, n, channels: chSlice.map((c) => c.name) };
  }
  const lo = formatBinBytes(chSlice.slice(0, 8), rate, maxPoints);
  const hi = formatBinBytes(chSlice.slice(8), rate, lo.n);
  const bytes = new Uint8Array(lo.n * 2);
  for (let i = 0; i < lo.n; i++) {
    bytes[i * 2] = lo.bytes[i];
    bytes[i * 2 + 1] = hi.bytes[i];
  }
  return { bytes, bps: 2, n: lo.n, channels: chSlice.map((c) => c.name) };
}

const LOGIC_KINDS = new Set(["scan", "capture", "decode"]);

/**
 * 4B-2 request-ID & cancellation coordinator for `logic_devices` ("scan"),
 * `logic_capture` ("capture"), and `dsview_decode` ("decode") with `logic_cancel({ kind, requestId })`.
 */
export function createLogicRequestController({
  invoke: invokeFn = invoke,
  makeId = null,
} = {}) {
  let seq = 0;
  const active = { scan: null, capture: null, decode: null };
  const lastStarted = { scan: "", capture: "", decode: "" };
  const cancelledIds = { scan: "", capture: "", decode: "" };
  const cancelRestored = { scan: "", capture: "", decode: "" };
  const genId = typeof makeId === "function"
    ? makeId
    : (kind) => `la-${kind}-${Date.now().toString(36)}-${++seq}`;

  return {
    begin(kind, meta = {}) {
      if (!LOGIC_KINDS.has(kind)) throw new RangeError(`Unsupported logic request kind: ${kind}`);
      if (active[kind]) return { ok: false, reason: "busy", requestId: active[kind].requestId };
      const rawId = String(genId(kind) || "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 128);
      const requestId = rawId || `la-${kind}-${++seq}`;
      active[kind] = {
        requestId,
        cancelled: false,
        dataVer: meta?.dataVer ?? null,
        rate: meta?.rate ?? null,
      };
      lastStarted[kind] = requestId;
      return { ok: true, requestId };
    },
    isCurrent(kind, requestId) {
      return Boolean(active[kind] && active[kind].requestId === requestId && !active[kind].cancelled);
    },
    isFresh(kind, requestId, currentMeta = {}) {
      const cur = active[kind];
      if (!cur || cur.requestId !== requestId || cur.cancelled) return false;
      if (cur.dataVer != null && currentMeta.dataVer !== cur.dataVer) return false;
      if (cur.rate != null && currentMeta.rate !== cur.rate) return false;
      return true;
    },
    wasCancelled(kind, requestId) {
      return Boolean(active[kind] && active[kind].requestId === requestId && active[kind].cancelled);
    },
    claimCancelRestore(kind, requestId) {
      if (!LOGIC_KINDS.has(kind)) throw new RangeError(`Unsupported logic request kind: ${kind}`);
      if (!requestId) return false;
      if (lastStarted[kind] !== requestId) return false;
      if (cancelledIds[kind] !== requestId) return false;
      if (cancelRestored[kind] === requestId) return false;
      const cur = active[kind];
      if (cur && (cur.requestId !== requestId || !cur.cancelled)) return false;
      cancelRestored[kind] = requestId;
      return true;
    },
    finish(kind, requestId) {
      if (active[kind]?.requestId === requestId) active[kind] = null;
    },
    activeId(kind) {
      return active[kind]?.requestId || "";
    },
    async cancel(kind) {
      if (!LOGIC_KINDS.has(kind)) throw new RangeError(`Unsupported logic request kind: ${kind}`);
      const cur = active[kind];
      if (!cur) return { ok: false, cancelled: false, requestId: "" };
      cur.cancelled = true;
      cancelledIds[kind] = cur.requestId;
      try {
        const hit = await invokeFn("logic_cancel", { kind, requestId: cur.requestId });
        return { ok: true, cancelled: Boolean(hit), requestId: cur.requestId };
      } catch (err) {
        return { ok: false, cancelled: false, requestId: cur.requestId, error: String(err) };
      }
    },
    async cancelAll() {
      const results = {};
      for (const kind of LOGIC_KINDS) {
        if (active[kind]) results[kind] = await this.cancel(kind);
      }
      return results;
    },
  };
}

const laReqCtrl = createLogicRequestController();

export function laCancelRequest(kind) {
  return laReqCtrl.cancel(kind);
}

/** 导入 VCD / CSV（给了 path 就不弹框，便于脚本化测试） */
async function importFile(path0) {
  try {
    let path = path0;
    if (!path) {
      const p = await dlgOpen({
      title: T("导入逻辑分析仪数据（VCD / CSV）"), multiple: false, directory: false,
      filters: [{ name: T("捕获文件"), extensions: ["vcd", "csv", "txt", "bin"] }, { name: T("所有文件"), extensions: ["*"] }],
    });
      path = typeof p === "string" ? p : (p && p.path);
    }
    if (!path) return;
    const name = String(path).split(/[\\/]/).pop();
    if (/\.bin$/i.test(name)) return importBin(path);
    const text = await invoke("file_read_text", { path });
    const body = text.text;
    if (/^\s*\$timescale|\$enddefinitions/m.test(body)) parseVcd(body);
    else parseCsv(body);
    msg(T("已导入 ") + name);
  } catch (e) { msg(String(e && e.message ? e.message : e), true); }
}

async function importBin(path0) {
  try {
    let path = path0;
    if (!path) {
      const p = await dlgOpen({ title: T("导入原始二进制（一个字节 = 8 个通道）"), multiple: false, directory: false,
        filters: [{ name: T("二进制"), extensions: ["bin", "dat", "raw"] }, { name: T("所有文件"), extensions: ["*"] }] });
      path = typeof p === "string" ? p : (p && p.path);
      if (!path) return;
    }
    const r = await invoke("file_read_bytes", { path });
    const arr = typeof r === "string" ? Uint8Array.from(atob(r), (c) => c.charCodeAt(0)) : Uint8Array.from(r.bytes || r);
    parseBin(arr, Number($id("la-rate").value) || 1e6);
  } catch (e) { msg(String(e && e.message ? e.message : e), true); }
}

/** 真机采到的原始采样：1 字节 = 8 通道（bit0 = 第一个选中的通道），跟 parseBin 一个口径 */
function loadDeviceData(bytes, rate, names, src, bpsIn) {
  const bps = Math.max(1, bpsIn || 1);          // 8 通道 = 1 字节/采样，16 通道 = 2 字节
  const n = Math.floor(bytes.length / bps);
  const chans = names.map((nm, k) => ({
    name: nm, color: COLORS[k % COLORS.length], bits: new Uint8Array(n), on: true,
  }));
  for (let i = 0; i < n; i++) {
    const base = i * bps;
    for (let k = 0; k < chans.length; k++) chans[k].bits[i] = (bytes[base + (k >> 3)] >> (k & 7)) & 1;
  }
  setChans(chans, rate, src);
  return n;
}

/* ======================= 真机采集（sigrok-cli 后端） ======================= */

let laDevs = [];          // logic_devices 的结果：[{id,name,channels:[],rates:[]}]
let laDevBusy = false;
let laDevRefreshPromise = null;

function laDevMsg(text, bad) {
  const n = $id("la-dev-state");
  if (!n) return;
  n.textContent = text || "";
  n.style.color = bad ? "hsl(var(--destructive))" : "";
}

let laDevLastSelected = "";

function renderLaDevOptions(sel, devs, preferredId = "") {
  if (!sel) return;
  sel.textContent = "";
  if (!devs.length) {
    const o = el("option");
    o.textContent = T("没有找到设备");
    sel.appendChild(o);
    return;
  }
  for (const d of devs) {
    const o = el("option");
    o.value = d.id;
    o.textContent = d.name + (d.channels && d.channels.length ? " · " + d.channels.length + "ch" : "");
    sel.appendChild(o);
  }
  if (preferredId && devs.some((d) => d.id === preferredId)) {
    sel.value = preferredId;
  }
  laDevPick();
}

/** 扫设备（sigrok-cli --scan）。quiet = 不先清空下拉（首屏后台扫用） */
async function laDevRefresh(quiet) {
  const sel = $id("la-dev");
  if (laDevRefreshPromise) {
    const pendingScan = laDevRefreshPromise;
    if (!quiet) {
      const refBtn = $id("la-dev-refresh");
      if (refBtn) refBtn.disabled = true;
      laDevMsg(T("正在取消…"));
      const cancelRes = await laReqCtrl.cancel("scan");
      if (laReqCtrl.claimCancelRestore("scan", cancelRes.requestId)) {
        renderLaDevOptions(sel, laDevs, laDevLastSelected);
        laDevMsg(T("已取消扫描"));
      }
    }
    return pendingScan;
  }
  if (!sel) return;
  const req = laReqCtrl.begin("scan");
  if (!req.ok) return;
  laDevLastSelected = sel.value || laDevLastSelected;
  const refBtn = $id("la-dev-refresh");
  if (refBtn) {
    refBtn.textContent = "✕";
    refBtn.title = T("取消扫描");
  }
  if (!quiet) {
    sel.textContent = "";
    const o = el("option"); o.textContent = T("扫描设备中…"); sel.appendChild(o);
  }
  laDevMsg(T("扫描设备中…"));
  laDevRefreshPromise = (async () => {
    try {
      const r = await invoke("logic_devices", { requestId: req.requestId });
      if (!laReqCtrl.isCurrent("scan", req.requestId)) {
        if (laReqCtrl.claimCancelRestore("scan", req.requestId)) {
          renderLaDevOptions(sel, laDevs, laDevLastSelected);
          laDevMsg(T("已取消扫描"));
        }
        return;
      }
      laDevs = r.devices || [];
      renderLaDevOptions(sel, laDevs, laDevLastSelected);
      if (!laDevs.length) {
        laDevMsg(T("没找到逻辑分析仪（接了设备的话检查驱动）"), true);
        return;
      }
      laDevMsg(T("找到 {n} 台设备").replace("{n}", laDevs.length));
    } catch (e) {
      if (laReqCtrl.wasCancelled("scan", req.requestId)) {
        if (laReqCtrl.claimCancelRestore("scan", req.requestId)) {
          renderLaDevOptions(sel, laDevs, laDevLastSelected);
          laDevMsg(T("已取消扫描"));
        }
        return;
      }
      laDevs = [];
      sel.textContent = "";
      const o = el("option"); o.textContent = T("不可用"); sel.appendChild(o);
      laDevMsg(String(e && e.message ? e.message : e), true);
    } finally {
      if (laReqCtrl.activeId("scan") === req.requestId) {
        laReqCtrl.finish("scan", req.requestId);
        laDevRefreshPromise = null;
        if (refBtn) {
          refBtn.disabled = false;
          refBtn.textContent = "↻";
          refBtn.title = T("重新扫描设备");
        }
      }
    }
  })();
  return laDevRefreshPromise;
}

const laDevIsDs = (dev) => /dslogic/i.test(`${dev && dev.name} ${dev && dev.id}`);

/** DSLogic 的 400M 是"共带宽"：采样率 × 已启用通道数 不能超过它。 */
function laDevFillRates(dev) {
  const rateSel = $id("la-dev-rate");
  if (!rateSel) return;
  const n = Math.max(1, laDevSelChans().length || ((dev && dev.channels) || []).length || 1);
  const reported = ((dev && dev.rates) || []).slice();
  const rates = reported.filter((r) => !laDevIsDs(dev) || r * n <= 400e6);
  const prev = rateSel.value;
  rateSel.textContent = "";
  for (const r of rates) {
    const o = el("option");
    o.value = String(r); o.textContent = fmtHz(r);
    rateSel.appendChild(o);
  }
  if (rates.length) {
    if (rates.some((r) => String(r) === prev)) rateSel.value = prev;
    else rateSel.value = String(rates.includes(1e6) ? 1e6 : rates[0]);
  }
  const hint = $id("la-dev-bw");
  if (hint) {
    hint.textContent = laDevIsDs(dev)
      ? T("共带宽 400 MHz · {n} 通道 → 每通道 ≤ {r}").replace("{n}", n).replace("{r}", fmtHz(400e6 / n))
      : "";
  }
}

/** 选中设备后填采样率列表 + 通道勾选框 */
function laDevPick() {
  const sel = $id("la-dev");
  const dev = laDevs.find((d) => d.id === (sel && sel.value)) || laDevs[0];
  const rateSel = $id("la-dev-rate");
  if (rateSel) {
    if (dev && !((dev.rates) || []).length) dev.rates = [20000, 100000, 1000000, 4000000, 8000000, 12000000, 24000000];
    laDevFillRates(dev);
  }
  const box = $id("la-dev-chans");
  if (box) {
    box.textContent = "";
    for (const c of ((dev && dev.channels) || [])) {
      const lab = el("label");
      const inp = document.createElement("input");
      inp.type = "checkbox"; inp.value = c; inp.checked = true;
      inp.onchange = () => laDevFillRates(dev);
      lab.appendChild(inp);
      lab.appendChild(document.createTextNode(c));
      box.appendChild(lab);
    }
  }
}

function laDevSelChans() {
  const box = $id("la-dev-chans");
  if (!box) return [];
  return [...box.querySelectorAll("input[type=checkbox]")].filter((i) => i.checked).map((i) => i.value);
}

/** 采一次（界面按钮和 agent 都走这里）。返回一句可读结果。 */
async function laDevCapture() {
  if (laDevBusy) return T("上一次采集还没结束");
  const sel = $id("la-dev");
  const devId = (sel && sel.value) || "";
  const dev = laDevs.find((d) => d.id === devId);
  if (!dev) { const m = T("先选一台设备（没列出来的话点 ↻）"); laDevMsg(m, true); return m; }
  const rate = Number(($id("la-dev-rate") && $id("la-dev-rate").value) || 0) || 1e6;
  const samples = Math.max(1, Math.min(20000000, Number(($id("la-dev-samples") && $id("la-dev-samples").value) || 0) || 200000));
  const chans = laDevSelChans();
  if (!chans.length) { const m = T("至少勾一个通道"); laDevMsg(m, true); return m; }
  const startDataVer = LA.dataVer;
  const startLaRate = LA.rate;
  const req = laReqCtrl.begin("capture", { dataVer: startDataVer, rate: startLaRate });
  if (!req.ok) return T("上一次采集还没结束");
  laDevBusy = true;
  const btn = $id("la-dev-start");
  const cancelBtn = $id("la-dev-cancel");
  if (btn) btn.disabled = true;
  if (cancelBtn) { cancelBtn.hidden = false; cancelBtn.disabled = false; }
  laDevMsg(T("采集中…"));
  const t0 = performance.now();
  try {
    const r = await invoke("logic_capture", { device: dev.id, rate, samples, channels: chans, requestId: req.requestId });
    if (!laReqCtrl.isFresh("capture", req.requestId, { dataVer: LA.dataVer, rate: LA.rate })) {
      if (laReqCtrl.wasCancelled("capture", req.requestId)) {
        const m = T("采集已取消");
        laDevMsg(m);
        return m;
      }
      laDevMsg("");
      return "";
    }
    const bytes = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
    const n = loadDeviceData(bytes, Number(r.rate) || rate, r.channels || chans, T("设备") + "：" + dev.name, Number(r.bps) || 1);
    const ms = Math.round(performance.now() - t0);
    laDevMsg(T("采到 {n} 点 · {ms} ms").replace("{n}", n).replace("{ms}", ms) + (r.warning ? " · " + r.warning : ""), !!r.warning);
    if (r.warning) msg(r.warning, true);
    return T("采到 {n} 点（{r}）").replace("{n}", n).replace("{r}", fmtHz(rate));
  } catch (e) {
    if (!laReqCtrl.isFresh("capture", req.requestId, { dataVer: LA.dataVer, rate: LA.rate })) {
      if (laReqCtrl.wasCancelled("capture", req.requestId)) {
        const m = T("采集已取消");
        laDevMsg(m);
        return m;
      }
      laDevMsg("");
      return "";
    }
    const m = String(e && e.message ? e.message : e);
    laDevMsg(m, true);
    msg(m, true);
    return m;
  } finally {
    if (laReqCtrl.activeId("capture") === req.requestId) {
      laReqCtrl.finish("capture", req.requestId);
      laDevBusy = false;
      if (btn) btn.disabled = false;
      if (cancelBtn) cancelBtn.hidden = true;
    }
  }
}

/* ============================ 解码器 ============================ */

/** 当前数据 + 一个解码器配置 → 解出来的项（走 logic-decoders.js 的注册表，按数据版本+采样率+配置缓存） */
function decodeOf(d) {
  if (!LA.ctx) LA.ctx = mkCtx(LA.rate, LA.chans);
  const key = `${LA.dataVer}|${LA.rate}|${JSON.stringify(d)}`;
  const cached = LA.decCache.get(key);
  if (cached) return cached;
  const items = decodeItems(LA.ctx, d);
  if (LA.decCache.size > 128) LA.decCache.clear();
  LA.decCache.set(key, items);
  return items;
}

/** 测量：选中通道的频率 / 占空比 / 脉冲数（只看当前视图窗口） */
function measure(chIdx, i0, i1) {
  const ch = LA.chans[chIdx];
  if (!ch || i1 <= i0) return null;
  let rising = 0, high = 0, firstRise = -1, lastRise = -1;
  let minHi = Infinity, maxHi = 0, minLo = Infinity, maxLo = 0;
  let prev = at(ch, i0), runStart = i0;
  for (let i = i0; i <= i1; i++) {
    const v = at(ch, i);
    if (v) high++;
    if (i > i0 && v !== prev) {                     // 一次翻转：结算上一段
      const w = i - runStart;
      if (prev === 1) { if (w < minHi) minHi = w; if (w > maxHi) maxHi = w; }
      else { if (w < minLo) minLo = w; if (w > maxLo) maxLo = w; }
      if (prev === 0 && v === 1) { rising++; if (firstRise < 0) firstRise = i; lastRise = i; }
      runStart = i; prev = v;
    }
  }
  const span = (i1 - i0) / LA.rate;
  const freq = rising > 1 && lastRise > firstRise ? (rising - 1) / ((lastRise - firstRise) / LA.rate) : 0;
  return {
    freq, duty: high / Math.max(1, i1 - i0 + 1), pulses: rising, span,
    minHi: minHi === Infinity ? 0 : minHi / LA.rate, maxHi: maxHi / LA.rate,
    minLo: minLo === Infinity ? 0 : minLo / LA.rate, maxLo: maxLo / LA.rate,
  };
}
/* ============================ 绘制 ============================ */

/** 行数按"**全部**通道"算：隐藏的通道也占一行（左边灰掉、波形不画）。
 *  这样左边那个小眼睛能再点回来（以前一隐藏就从列表里消失，回不去了），
 *  而且左边通道列永远和右边波形行的行高对得上。
 *  返回值里 on/vis 都是"当前显示的那些"，测量/读数用它。 */
export function computeDecodeTracks(channels, decoders, mode = "separate") {
  const channelRows = [];
  const tracks = [];
  const anchors = channels.map(() => []);
  const separate = [];
  for (const decoder of decoders) {
    if (decoder.on === false) continue;
    const attached = new Set();
    if (mode === "nearby") {
      const spec = DECODERS[decoder.kind];
      const firstInput = spec?.params.find(p => p.t === "ch")?.k;
      // Choose the data line before testing visibility. A hidden SDA must not attach to SCL.
      const dataInput = ["sda", "ch", "data", "sd", "dio"].find(key => Number.isInteger(decoder[key]));
      const signals = decoder.kind === "spi" ? ["mosi", "miso"] : [dataInput ?? firstInput];
      for (const signal of signals) {
        const channel = decoder[signal];
        if (!Number.isInteger(channel) || !channels[channel]?.on || attached.has(channel)) continue;
        anchors[channel].push({ decoder, channel, signal });
        attached.add(channel);
      }
    }
    if (!attached.size) separate.push({ decoder, channel: null, signal: null });
  }
  let row = 0;
  for (let i = 0; i < channels.length; i++) {
    for (const track of anchors[i]) tracks.push({ ...track, row: row++ });
    channelRows.push(row++);
  }
  for (const track of separate) tracks.push({ ...track, row: row++ });
  return { channelRows, tracks, rows: row };
}

function rowsOut() {
  const vis = LA.chans.filter((c) => c.on);
  const dec = LA.foldDecTracks ? [] : LA.dec.filter((d) => d.on !== false);
  return { vis, on: vis, ...computeDecodeTracks(LA.chans, dec, LA.decodeLayout) };
}

/** 时间轴的"好看刻度"：1/2/5 × 10^k */
function niceStep(span, want) {
  const raw = span / Math.max(1, want);
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
}
/** 去掉小数末尾多余的 0（只动小数点后面，别把 "1000" 变成 "1"） */
function trim0(s) {
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}
function fmtT(t, span) {
  const a = Math.abs(t);
  // 单位按"整屏跨度"选，保证同一屏里的刻度用同一个单位；但门槛取 1（1 ms 就是 "1 ms"，不是 "1000 µs"）
  const u = span >= 1 ? ["s", 1] : span >= 1e-3 ? ["ms", 1e3] : span >= 1e-6 ? ["µs", 1e6] : ["ns", 1e9];
  const v = a * u[1];
  return trim0(v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(3)) + " " + u[0];
}

function renderViewport() { renderWave(); renderLabels(); }
function renderAll() { renderWave(); renderLabels(); renderReadout(); renderDecList(); refreshSearchFilters(); }

function cv() { return $id("la-canvas"); }

function ensureWaveCanvas() {
  let wave = $id("la-wave-canvas");
  if (wave) return wave;
  const stage = ensureLaStage() || $id("la-wrap");
  if (!stage) return null;
  wave = document.createElement("canvas");
  wave.id = "la-wave-canvas";
  wave.className = "lawave-canvas";
  wave.setAttribute("aria-hidden", "true");
  wave.dataset.draws = "0";
  stage.insertBefore(wave, stage.firstChild);
  return wave;
}

function resolveLaColor(cssExpr, fallback) {
  try {
    const probe = document.createElement("span");
    probe.style.color = cssExpr;
    probe.style.position = "fixed";
    probe.style.visibility = "hidden";
    probe.style.pointerEvents = "none";
    document.body.appendChild(probe);
    const val = getComputedStyle(probe).color;
    probe.remove();
    return val || fallback;
  } catch (_) {
    return fallback;
  }
}

function getLaPalette(isLight) {
  const pKey = [
    isLight ? "L" : "D",
    document.documentElement.dataset.scheme || "",
    document.documentElement.dataset.preset || "",
    document.documentElement.dataset.theme || "",
  ].join("|");
  if (LA.paletteKey === pKey && LA.palette) return LA.palette;
  LA.palette = {
    fg: resolveLaColor("hsl(var(--foreground))", isLight ? "#18212f" : "#e5ebf5"),
    muted: resolveLaColor("hsl(var(--muted-foreground))", isLight ? "#526075" : "#94a3b8"),
    line: resolveLaColor("var(--surface-line)", isLight ? "rgba(15,23,42,0.16)" : "rgba(255,255,255,0.14)"),
    primary: resolveLaColor("hsl(var(--primary))", "#4ea1ff"),
  };
  LA.paletteKey = pKey;
  return LA.palette;
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function currentLaDpr() {
  const baseDpr = typeof window !== "undefined" ? (window.devicePixelRatio || 1) : 1;
  const uiScale = typeof window !== "undefined" && typeof window.kdockUiScale === "function" ? window.kdockUiScale() : 1;
  return Math.max(1, Math.min(4, baseDpr * (Number(uiScale) > 0 ? Number(uiScale) : 1)));
}

/**
 * Computes synchronized content height and row height shared by #la-labels and #la-stage
 * so narrow/short viewports (e.g. 854x480) scroll both labels and waveforms cleanly in lockstep.
 */
export function computeLogicContentLayout({ rows, rowScale = 1, viewportHeight = 0, axis = 28, pad = 6 }) {
  const safeRows = Math.max(1, Number(rows) || 1);
  const scale = Number(rowScale) > 0 ? Number(rowScale) : 1;
  const minRow = Math.round(22 * scale);
  const maxRow = Math.round(38 * scale);
  const avail = Math.max(0, Math.round(Number(viewportHeight) || 0));
  const fitted = Math.floor((avail - axis - pad) / safeRows);
  const rowH = Math.max(minRow, Math.min(maxRow, fitted));
  const contentH = Math.max(avail, axis + safeRows * rowH + pad);
  return { axis, pad, rows: safeRows, rowH, contentH };
}

function ensureLaStage() {
  const wrap = $id("la-wrap");
  if (!wrap) return null;
  let stage = $id("la-stage");
  if (!stage) {
    stage = document.createElement("div");
    stage.id = "la-stage";
    stage.className = "lastage";
    const children = [...wrap.childNodes];
    wrap.appendChild(stage);
    for (const child of children) stage.appendChild(child);
  }
  return stage;
}

/** 以未缩放 CSS 布局像素返回波形区精确整数尺寸（避免 --ui-scale 缩放时 viewBox 被压缩发糊）。 */
function laSize() {
  const stage = $id("la-stage") || ensureLaStage();
  const c = cv();
  const wrap = $id("la-wrap");
  const target = stage || c || wrap;
  if (!target) return { W: 0, H: 0 };
  return { W: Math.round(target.clientWidth), H: Math.round(target.clientHeight) };
}

function ensureHtmlLayer(id, cls) {
  let node = $id(id);
  if (node) return node;
  const stage = ensureLaStage() || $id("la-wrap");
  if (!stage) return null;
  node = document.createElement("div");
  node.id = id;
  node.className = cls;
  node.setAttribute("aria-hidden", "true");
  stage.insertBefore(node, cv());
  return node;
}

function svgEsc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** 波形与左侧通道列共用这一套整数行高，确保 100%~200% 缩放与 480p~4K 滚动下逐像素对齐。 */
function laGeom(H) {
  const rows = Math.max(1, rowsOut().rows);
  const { axis: AXIS, pad: PAD, rowH } = computeLogicContentLayout({
    rows,
    rowScale: LA.rowScale,
    viewportHeight: H,
  });
  return { AXIS, PAD, rows, rowH };
}
// Widths are measured in the same logical CSS pixels as t2x and the DOM.
// Quantize outwards at the physical-pixel boundary, without scaling twice.
function decodeLabelMeasurer(ctx, layer, dpr) {
  const probe = el("span", "la-declabel inside");
  layer?.appendChild(probe);
  const style = getComputedStyle(probe);
  ctx.font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
  probe.remove();
  const widths = new Map();
  return text => {
    if (!widths.has(text)) {
      const metrics = ctx.measureText(text);
      const ink = (metrics.actualBoundingBoxLeft || 0) + (metrics.actualBoundingBoxRight || 0);
      const width = Math.max(ink, metrics.width);
      widths.set(text, Math.ceil(Math.ceil(width * dpr) / dpr) + 3);
    }
    return widths.get(text);
  };
}

// Both label types share one occupied interval. No forced truncation, and
// external labels are allowed only in a real gap before the next event.
export function placeDecodeLabel(start, end, next, viewport, occupied, textWidth) {
  const left = Math.max(0, Math.ceil(start));
  const right = Math.min(viewport, Math.floor(end));
  const room = right - left;
  if (room < 8 || left < occupied + 4) return null;
  const inside = textWidth + 10;
  if (room >= inside + 2) {
    return { kind: "inside", x: left + Math.floor((room - inside) / 2), width: inside };
  }
  const width = textWidth + 14;
  const x = Math.ceil(end) + 4;
  if (room < 12 || x + width + 4 > Math.min(next, viewport)) return null;
  return { kind: "callout", x, width };
}

function renderWave() {
  const c = cv();
  const wrap = $id("la-wrap");
  if (!c || !wrap) return;
  const stage = ensureLaStage();
  const waveCanvas = ensureWaveCanvas();
  if (!waveCanvas) return;
  const textLayer = ensureHtmlLayer("la-text-layer", "latextlayer");
  const curLayer = ensureHtmlLayer("la-cur-layer", "latextlayer lawave-overlay");
  const { rows, tracks, channelRows } = rowsOut();
  const availH = wrap.clientHeight || (wrap.parentElement ? wrap.parentElement.clientHeight : 0);
  const layout = computeLogicContentLayout({
    rows,
    rowScale: LA.rowScale,
    viewportHeight: availH,
  });
  const targetH = Math.max(120, layout.contentH);
  if (stage && stage.style.height !== targetH + "px") {
    stage.style.height = targetH + "px";
  }
  const { W, H } = laSize();
  if (W < 4 || H < 4) return;          // 还没布局好（隐藏中）就别画，否则画布被压成 0×0
  const dpr = currentLaDpr();
  const isLight = laIsLight();
  const AXIS = layout.axis;
  const rowH = layout.rowH;
  const { bw, bh, scaleX, scaleY } = computeLogicCanvasMetrics(W, H, dpr);
  LA.stageW = W;
  LA.stageH = H;
  LA.stageAxis = AXIS;
  LA.stageRowH = rowH;
  LA.stageDpr = dpr;
  LA.stageScaleX = scaleX;
  LA.stageScaleY = scaleY;

  const x2t = (x) => LA.view.t0 + (x / W) * LA.view.span;
  const t2x = (t) => (t - LA.view.t0) / LA.view.span * W;

  const key = [
    LA.dataVer, W, H, bw, bh, LA.view.t0, LA.view.span, LA.n, LA.rate, LA.rowScale,
    LA.foldDecTracks ? 1 : 0, LA.decodeLayout,
    isLight ? "L" : "D", document.documentElement.dataset.scheme || "",
    document.documentElement.dataset.preset || "",
    LA.chans.map((ch, idx) => `${ch.name}:${chanColor(ch, idx)}:${ch.on ? 1 : 0}`).join("|"),
    JSON.stringify(LA.dec),
  ].join("~");
  if (LA.renderKey !== key) {
    showDecodeHover(null);
    if (waveCanvas.width !== bw || waveCanvas.height !== bh) {
      waveCanvas.width = bw;
      waveCanvas.height = bh;
    }
    const ctx = waveCanvas.getContext("2d");
    const pal = getLaPalette(isLight);
    const tickHtml = [];
    const textHtml = [];
    if (ctx) {
      ctx.save();
      ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
      ctx.clearRect(0, 0, W, H);

      // 时间轴表头底色
      ctx.fillStyle = pal.fg;
      ctx.globalAlpha = isLight ? 0.035 : 0.04;
      ctx.fillRect(0, 0, W, AXIS);

      // 行斑马底色 + 1px 清晰分隔线
      const allRows = rows;
      for (let r = 0; r < allRows; r++) {
        const y = AXIS + r * rowH;
        if (r % 2) {
          ctx.fillStyle = pal.fg;
          ctx.globalAlpha = isLight ? 0.024 : 0.03;
          ctx.fillRect(0, y, W, rowH);
        }
        ctx.strokeStyle = pal.line;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, y + rowH - 0.5);
        ctx.lineTo(W, y + rowH - 0.5);
        ctx.stroke();
      }
      if (tracks.length && LA.chans.length && LA.decodeLayout === "separate") {
        const sepY = AXIS + LA.chans.length * rowH - 0.5;
        ctx.strokeStyle = pal.line;
        ctx.globalAlpha = 0.95;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, sepY);
        ctx.lineTo(W, sepY);
        ctx.stroke();
      }

      // 时间轴刻度 + 虚线网格 + 原生清晰刻度文字
      const step = niceStep(LA.view.span, Math.max(2, Math.round(W / 110)));
      const first = Math.ceil(LA.view.t0 / step) * step;
      let lastTickRight = -Infinity;
      for (let t = first; t <= LA.view.t0 + LA.view.span + step * 1e-6; t += step) {
        const xi = Math.round(t2x(t));
        if (xi < -2 || xi > W + 2) continue;
        const x = xi + 0.5;
        ctx.strokeStyle = pal.line;
        ctx.globalAlpha = 0.85;
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(x, AXIS - 5);
        ctx.lineTo(x, AXIS);
        ctx.stroke();

        ctx.globalAlpha = 0.42;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(x, AXIS);
        ctx.lineTo(x, H);
        ctx.stroke();

        const txt = fmtT(t, LA.view.span);
        const estW = txt.length * 7 + 8;
        const lx = Math.max(4, Math.min(W - estW, xi + 5));
        if (lx >= lastTickRight + 6) {
          tickHtml.push(`<span class="la-tick" style="left:${lx}px" data-l="${lx}" data-w="${estW}">${svgEsc(txt)}</span>`);
          lastTickRight = lx + estW;
        }
      }
      ctx.setLineDash([]);
      ctx.strokeStyle = pal.line;
      ctx.globalAlpha = 0.95;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, AXIS - 0.5);
      ctx.lineTo(W, AXIS - 0.5);
      ctx.stroke();

      // 数字波形：静态 Canvas + 列级 min/max/边沿包络抗混叠（高密 PWM 零混叠、零闪烁，末样本完整可见）
      const x0i = Math.max(0, Math.floor(LA.view.t0 * LA.rate + 1e-9));
      const x1i = Math.min(LA.n - 1, Math.max(x0i, Math.ceil((LA.view.t0 + LA.view.span) * LA.rate - 1e-9) - 1));
      LA.chans.forEach((ch, r) => {
        if (!ch.on || !LA.n) return;
        const top = AXIS + channelRows[r] * rowH;
        const padV = Math.max(3, Math.round(rowH * 0.16));
        const yHi = top + padV + 0.5;
        const yLo = top + rowH - padV - 0.5;
        const envH = Math.max(1, yLo - yHi);
        const col = chanColor(ch, r);
        let prevY = null;

        // 1) 先画实线电平路径与边沿包络带
        ctx.strokeStyle = col;
        ctx.fillStyle = col;
        ctx.lineWidth = 1.5;
        ctx.lineCap = "butt";
        const solidPath = new Path2D();
        const railPath = new Path2D();
        const envCols = [];

        for (let px = 0; px < W; px++) {
          const i0 = Math.max(x0i, Math.min(x1i, Math.floor(x2t(px) * LA.rate + 1e-9)));
          const i1p = Math.min(x1i, Math.max(i0, Math.ceil(x2t(px + 1) * LA.rate - 1e-9) - 1));
          const env = sampleColumnEnvelope(ch, i0, i1p, LA.n);
          if (env.lo === null) { prevY = null; continue; }
          const x = px + 0.5;
          if (env.lo === env.hi) {
            const y = env.lo ? yHi : yLo;
            if (prevY != null && prevY !== y) {
              solidPath.moveTo(x, prevY);
              solidPath.lineTo(x, y);
            }
            solidPath.moveTo(x, y);
            solidPath.lineTo(x + 1, y);
            prevY = y;
          } else {
            // 高密跳变列：绘制稳定上下包络轨 + 边沿密度半透明填充，消除 PWM 混叠闪烁
            if (prevY != null) {
              solidPath.moveTo(x, prevY);
              solidPath.lineTo(x, prevY === yHi ? yLo : yHi);
            }
            railPath.moveTo(px, yHi);
            railPath.lineTo(px + 1, yHi);
            railPath.moveTo(px, yLo);
            railPath.lineTo(px + 1, yLo);
            envCols.push([px, env.transitions]);
            prevY = null;
          }
        }
        if (envCols.length) {
          for (let k = 0; k < envCols.length; k++) {
            const [px, tr] = envCols[k];
            ctx.globalAlpha = Math.min(0.42, (isLight ? 0.16 : 0.2) + Math.min(tr, 8) * 0.028);
            ctx.fillRect(px, yHi, 1, envH);
          }
          ctx.globalAlpha = 0.85;
          ctx.lineWidth = 1.15;
          ctx.stroke(railPath);
        }
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1.5;
        ctx.stroke(solidPath);
      });

      // 解码器行：静态 Canvas 画清晰胶囊，原生 HTML 渲染文字
      const measure = decodeLabelMeasurer(ctx, textLayer, dpr);
      LA.decHits = [];
      tracks.forEach(({ decoder: d, signal, row }) => {
        const top = AXIS + row * rowH;
        const padV = Math.max(3, Math.round(rowH * 0.14));
        const ry = top + padV;
        const rh = Math.max(12, rowH - padV * 2);
        let occupied = -Infinity;
        const items = decodeOf(d);
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const xa = t2x(it.i0 / LA.rate), xb = t2x(it.i1 / LA.rate);
          if (xb < 0 || xa >= W) continue;
          const rx = Math.round(xa);
          const rw = Math.max(1, Math.round(xb) - rx);
          const col = CLS_COLOR[it.cls] || "#4ea1ff";
          ctx.fillStyle = col;
          if (rw < 4) {
            ctx.globalAlpha = 0.75;
            ctx.fillRect(rx, ry, rw, rh);
          } else {
            drawRoundedRectPath(ctx, rx + 0.5, ry + 0.5, rw - 1, rh - 1, 3);
            ctx.globalAlpha = isLight ? 0.14 : 0.20;
            ctx.fill();
            ctx.strokeStyle = col;
            ctx.globalAlpha = 0.84;
            ctx.lineWidth = 1;
            ctx.stroke();
          }

          const hit = { x0: xa, x1: Math.max(xa + 1, xb), y0: ry, y1: ry + rh, it, kind: d.kind, col };
          LA.decHits.push(hit);
          if (rw < 8) continue;
          const label = String(signal && it.aux?.[signal] != null ? it.aux[signal] : it.text);
          const next = i + 1 < items.length ? t2x(items[i + 1].i0 / LA.rate) : W;
          const position = placeDecodeLabel(xa, xb, next, W, occupied, measure(label));
          if (!position) continue;
          const { x, width, kind } = position;
          occupied = x + width;
          if (kind === "callout") {
            hit.labelLeft = x;
            hit.labelRight = occupied;
          }
          textHtml.push(`<span class="la-declabel ${kind}" style="left:${x}px;top:${ry}px;width:${width}px;height:${rh}px;--la-col:${col}">${svgEsc(label)}</span>`);
        }
      });
      ctx.restore();
    }
    waveCanvas.dataset.draws = String((Number(waveCanvas.dataset.draws) || 0) + 1);
    if (textLayer) {
      textLayer.innerHTML = `<div class="la-ruler-bar" style="height:${AXIS}px">${tickHtml.join("")}</div>` + textHtml.join("");
    }
    LA.renderKey = key;
    LA.curBadgeKey = ""; // 视图或标尺重建后刷新一次光标徽章碰撞
  }
  renderOverlayCanvas();
}

/** 轻量游标叠层 Canvas 绘制（#41）：pointermove 仅重绘本层，零静态波形重绘、零 DOM 布局回流。 */
function renderOverlayCanvas() {
  const c = cv();
  if (!c) return;
  const W = LA.stageW || laSize().W;
  const H = LA.stageH || laSize().H;
  if (W < 4 || H < 4) return;
  const dpr = LA.stageDpr || currentLaDpr();
  const AXIS = LA.stageAxis || 28;
  const { bw, bh, scaleX, scaleY } = computeLogicCanvasMetrics(W, H, dpr);
  if (c.width !== bw || c.height !== bh) {
    c.width = bw;
    c.height = bh;
  }
  const ctx = c.getContext("2d");
  if (!ctx) return;
  const isLight = laIsLight();
  const pal = getLaPalette(isLight);
  const t2x = (t) => (t - LA.view.t0) / LA.view.span * W;

  ctx.save();
  ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
  ctx.clearRect(0, 0, W, H);

  // 搜索命中的高亮时间窗
  const activeHit = LA.searchIdx >= 0 ? LA.searchHits[LA.searchIdx] : null;
  if (activeHit) {
    const x0 = Math.max(0, t2x(activeHit.t0));
    const x1 = Math.min(W, Math.max(x0 + 4, t2x(activeHit.t1)));
    if (x1 > 0 && x0 < W) {
      ctx.fillStyle = pal.primary;
      ctx.globalAlpha = isLight ? 0.12 : 0.16;
      ctx.fillRect(x0, AXIS, Math.max(3, x1 - x0), Math.max(0, H - AXIS));
    }
  }

  // 悬停解码项高亮框
  if (LA.hoverDec) {
    const h = LA.hoverDec;
    const rx = Math.round(h.x0);
    const rw = Math.max(4, Math.round(h.x1 - h.x0));
    drawRoundedRectPath(ctx, rx + 0.5, Math.round(h.y0) + 0.5, Math.max(3, rw - 1), Math.max(10, Math.round(h.y1 - h.y0) - 1), 3);
    ctx.fillStyle = h.col;
    ctx.globalAlpha = 0.22;
    ctx.fill();
    ctx.strokeStyle = h.col;
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  const badges = [];
  const drawCur = (t, color, dash, name, alpha) => {
    if (t == null) return;
    const xi = Math.round(t2x(t));
    if (xi < -10 || xi > W + 10) return;
    const x = xi + 0.5;
    ctx.strokeStyle = color;
    ctx.globalAlpha = alpha == null ? 1 : alpha;
    ctx.lineWidth = 1.25;
    ctx.setLineDash(dash ? [5, 4] : []);
    ctx.beginPath();
    ctx.moveTo(x, AXIS);
    ctx.lineTo(x, H);
    ctx.stroke();
    if (name) badges.push({ x: xi, color, name });
  };
  drawCur(LA.cur.a, isLight ? "#c27803" : "#ffd166", false, "A", 1);
  drawCur(LA.cur.b, isLight ? "#1e8e3e" : "#7ee787", true, "B", 1);
  LA.marks.forEach((m, i) => drawCur(m.t, m.color, false, String(i + 1), 1));
  if (LA.hover != null) drawCur(LA.hover, pal.muted, true, "", 0.65);
  ctx.restore();

  // 光标徽章 DOM 仅在 A/B/标记或视图变化时更新；悬停移动绝不重建 DOM 或触发 offsetWidth 回流！
  const badgeKey = [
    W, LA.view.t0, LA.view.span, isLight ? "L" : "D",
    LA.cur.a == null ? "" : Math.round(t2x(LA.cur.a)),
    LA.cur.b == null ? "" : Math.round(t2x(LA.cur.b)),
    LA.marks.map((m, i) => `${i}:${Math.round(t2x(m.t))}:${m.color}`).join(","),
  ].join("|");
  if (LA.curBadgeKey !== badgeKey) {
    LA.curBadgeKey = badgeKey;
    const curLayer = $id("la-cur-layer");
    const textLayer = $id("la-text-layer");
    const badgeSpans = [];
    if (curLayer) {
      badges.sort((a, b) => a.x - b.x);
      let lastRight = -Infinity;
      const badgeHtml = [];
      for (const b of badges) {
        const bw = Math.max(18, b.name.length * 7 + 10);
        let bx = Math.max(2, Math.min(W - bw - 2, b.x - Math.floor(bw / 2)));
        if (bx < lastRight + 3) bx = Math.min(W - bw - 2, lastRight + 3);
        badgeHtml.push(`<span class="la-curbadge" style="left:${bx}px;background:${b.color}">${svgEsc(b.name)}</span>`);
        badgeSpans.push([bx - 3, bx + bw + 3]);
        lastRight = bx + bw;
      }
      curLayer.innerHTML = badgeHtml.join("");
    }
    if (textLayer) {
      for (const tk of textLayer.querySelectorAll(".la-tick")) {
        const tx0 = Number(tk.dataset.l) || 0;
        const tx1 = tx0 + (Number(tk.dataset.w) || 36);
        const hit = badgeSpans.some(([b0, b1]) => tx0 < b1 && tx1 > b0);
        tk.style.visibility = hit ? "hidden" : "";
      }
    }
  }
}

function renderLabels() {
  const box = $id("la-labels");
  if (!box) return;
  const { rows, tracks, channelRows } = rowsOut();
  const labels = new Array(rows);
  const wrap = $id("la-wrap");
  const availH = wrap ? wrap.clientHeight : 300;
  const { axis: AXIS, pad: PAD, rowH } = computeLogicContentLayout({
    rows,
    rowScale: LA.rowScale,
    viewportHeight: availH || 300,
  });
  box.textContent = "";
  const pad = el("div", "lalabel-h"); pad.style.height = AXIS + "px";
  pad.appendChild(el("span", "", T("通道")));
  const hActs = el("span", "lalabel-h-acts");
  if (LA.chans.some((c2) => !c2.on)) {
    const showAll = el("button", "btn tiny lalabel-showall lalabel-mini", T("显示全部"));
    showAll.type = "button";
    showAll.title = T("显示全部通道");
    showAll.onclick = () => { LA.chans.forEach((c2) => { c2.on = true; }); renderAll(); };
    hActs.appendChild(showAll);
  }
  if (LA.dec.some((d) => d.on !== false)) {
    const foldDec = el("button", "btn tiny lalabel-mini", LA.foldDecTracks ? pick("▸协议", "▸Decoders") : pick("▾协议", "▾Decoders"));
    foldDec.type = "button";
    foldDec.id = "la-fold-dec-tracks";
    foldDec.title = pick("折叠 / 展开波形区协议解码轨道", "Collapse / expand waveform protocol decoder tracks");
    foldDec.setAttribute("aria-pressed", String(!LA.foldDecTracks));
    foldDec.onclick = () => { LA.foldDecTracks = !LA.foldDecTracks; renderAll(); };
    hActs.appendChild(foldDec);
  }
  pad.appendChild(hActs);
  box.appendChild(pad);
  const hoverRange = hoverSampleRange();
  LA.chans.forEach((ch, i) => {
    const r = el("div", "lalabel" + (i === LA.sel ? " sel" : "") + (ch.on ? "" : " off"));
    r.style.height = rowH + "px";
    const eye = el("button", "laeye", ch.on ? "◉" : "○");
    eye.title = T("显示 / 隐藏这一路");
    eye.onclick = (e) => { e.stopPropagation(); ch.on = !ch.on; renderAll(); };
    const dot = el("span", "ladot");
    dot.style.background = chanColor(ch, i);
    const valText = hoverRange ? sampleColumnEnvelope(ch, hoverRange[0], hoverRange[1], LA.n, { stopOnToggle: true }).label : "";
    const valEl = el("span", "laval" + (valText === "0/1" ? " la-toggle-val" : ""), valText);
    r.append(eye, dot, el("span", "laname", ch.name), valEl);
    r.onclick = () => { LA.sel = i; renderAll(); };
    labels[channelRows[i]] = r;
  });
  tracks.forEach(({ decoder: d, signal, row }) => {
    const r = el("div", "lalabel ladec" + (row === LA.chans.length && !signal ? " ladec-first" : ""));
    r.style.height = rowH + "px";
    const del = el("button", "laeye", "✕"); del.title = T("删掉这个解码器");
    del.onclick = () => {
      const idx = LA.dec.indexOf(d);
      if (idx >= 0) LA.dec.splice(idx, 1);
      renderAll();
    };
    const spec = DECODERS[d.kind];
    const name = spec ? T(spec.name) : String(d.kind);
    const suffix = signal && d.kind === "spi" ? " " + signal.toUpperCase() : "";
    r.append(del, el("span", "laname", name + suffix));
    labels[row] = r;
  });
  box.append(...labels);
  if (PAD > 0) {
    const tail = el("div", "lalabel-pad");
    tail.style.height = PAD + "px";
    box.appendChild(tail);
  }
}

function syncDecFoldButtons() {
  const decFoldBtn = $id("la-dec-fold-all");
  if (decFoldBtn) {
    const nodes = [...document.querySelectorAll("#la-dec-list .ladec-details")];
    const allOpen = nodes.length > 0 && nodes.every((n) => n.open);
    decFoldBtn.textContent = allOpen ? pick("收起全部配置", "Collapse All Configs") : pick("展开全部配置", "Expand All Configs");
  }
  const resFoldBtn = $id("la-res-fold-all");
  if (resFoldBtn) {
    const groups = [...document.querySelectorAll("#la-dec-results .la-dec-group")];
    const allOpen = groups.length > 0 && groups.every((g) => g.open);
    resFoldBtn.textContent = allOpen ? pick("收起全部协议", "Collapse All Protocols") : pick("展开全部协议", "Expand All Protocols");
  }
}

/** 解码器参数列表（底部标签页，按实例 ID 持久保存展开状态）。 */
function renderDecList() {
  const box = $id("la-dec-list");
  const decBadge = $id("la-dock-dec-badge");
  if (decBadge) decBadge.textContent = String(LA.dec.length);
  pruneDecFoldSets();
  if (!box) return;
  box.textContent = "";
  if (!LA.dec.length) {
    box.appendChild(el("p", "hint", T("还没加解码器：上面选个协议点「＋」")));
    syncDecFoldButtons();
    renderDecResults(true);
    return;
  }
  const chSel = (val, optional, onChange) => {
    const sel = document.createElement("select");
    sel.className = "tight";
    if (optional) {
      const o0 = document.createElement("option");
      o0.value = "-1"; o0.textContent = T("（无）");
      if (val == null || val < 0) o0.selected = true;
      sel.appendChild(o0);
    }
    LA.chans.forEach((c, i) => {
      const o = document.createElement("option");
      o.value = String(i); o.textContent = c.name;
      if (i === val) o.selected = true;
      sel.appendChild(o);
    });
    sel.onchange = () => { onChange(Number(sel.value)); renderAll(); };
    return sel;
  };
  LA.dec.forEach((d, i) => {
    const decId = getDecId(d);
    const spec = DECODERS[d.kind];
    const row = el("div", "ladecrow");
    const details = document.createElement("details");
    details.className = "ladec-details";
    details.dataset.decId = decId;
    details.open = LA.decOpenIds.has(decId);
    details.addEventListener("toggle", () => {
      if (details.open) LA.decOpenIds.add(decId);
      else LA.decOpenIds.delete(decId);
      syncDecFoldButtons();
    });
    const summary = document.createElement("summary");
    summary.className = "ladechead";
    summary.appendChild(el("span", "laname", spec ? T(spec.name) : String(d.kind)));
    summary.appendChild(el("span", "ladec-brief", decBrief(d, T)));
    const del = el("button", "btn tiny", "✕");
    del.type = "button";
    del.title = T("删掉这个解码器");
    del.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      LA.decOpenIds.delete(decId);
      LA.resOpenIds.delete(decId);
      LA.dec.splice(i, 1);
      renderAll();
    };
    summary.appendChild(del);
    details.appendChild(summary);
    if (spec && spec.params.length) {
      const params = el("div", "ladecparams");
      for (const p of spec.params) {
        const pair = el("span", "ladecparam");
        pair.appendChild(el("span", "lb", T(p.l)));
        if (p.t === "ch" || p.t === "ch0") {
          pair.appendChild(chSel(d[p.k], p.t === "ch0", (v) => { d[p.k] = v; }));
        } else if (p.t === "num") {
          const inp = document.createElement("input");
          inp.type = "number"; inp.className = "num"; inp.value = String(d[p.k]);
          if (p.step) inp.step = String(p.step);
          inp.onchange = () => {
            let v = Number(inp.value);
            if (!isFinite(v)) v = p.d != null ? p.d : 0;
            if (p.min != null && v < p.min) v = p.min;
            if (p.max != null && v > p.max) v = p.max;
            d[p.k] = v;
            renderAll();
          };
          pair.appendChild(inp);
        } else if (p.t === "enum") {
          const sel = document.createElement("select");
          sel.className = "tight";
          for (const v of p.vals || []) {
            const o = document.createElement("option");
            o.value = String(v); o.textContent = T(String(v));
            if (String(d[p.k]) === String(v)) o.selected = true;
            sel.appendChild(o);
          }
          sel.onchange = () => {
            const raw = sel.value;
            const want = (p.vals || []).find((v) => String(v) === raw);
            d[p.k] = want != null ? want : raw;
            renderAll();
          };
          pair.appendChild(sel);
        }
        params.appendChild(pair);
      }
      details.appendChild(params);
    }
    row.appendChild(details);
    box.appendChild(row);
  });
  syncDecFoldButtons();
  renderDecResults(true);
}

/** 底部解码结果（按解码器实例 ID 持久保存展开状态，视窗缩放/平移合并同步）。 */
function renderDecResults(force = false) {
  const box = $id("la-dec-results");
  if (!box) return;
  pruneDecFoldSets();
  const t0 = LA.view.t0, t1 = LA.view.t0 + LA.view.span;
  const groupsData = [];
  let total = 0;
  for (const d of LA.dec) {
    if (d.on === false) continue;
    const decId = getDecId(d);
    const spec = DECODERS[d.kind];
    const name = spec ? T(spec.name) : String(d.kind);
    const items = decodeOf(d).filter((it) => it.i1 / LA.rate >= t0 && it.i0 / LA.rate <= t1);
    total += items.length;
    if (!items.length) continue;
    groupsData.push({ decId, kind: d.kind, name, items });
  }
  const resKey = [
    LA.dataVer,
    laIsEn() ? "en" : "zh",
    LA.view.span.toPrecision(6),
    total,
    groupsData.map((g) => `${g.decId}:${g.items.length}:${g.items[0].i0}-${g.items[g.items.length - 1].i1}`).join("|"),
  ].join("~");
  if (!force && LA.decResultsKey === resKey && box.childElementCount > 0) {
    syncDecFoldButtons();
    return;
  }
  LA.decResultsKey = resKey;
  box.textContent = "";
  let shown = 0;
  for (const g of groupsData) {
    const grp = document.createElement("details");
    grp.className = "la-dec-group";
    grp.dataset.proto = g.kind;
    grp.dataset.decId = g.decId;
    grp.open = LA.resOpenIds.has(g.decId);
    grp.addEventListener("toggle", () => {
      if (grp.open) LA.resOpenIds.add(g.decId);
      else LA.resOpenIds.delete(g.decId);
      syncDecFoldButtons();
    });
    const sum = document.createElement("summary");
    sum.append(
      el("span", "la-dec-group-name", g.name),
      el("span", "la-dock-badge", String(g.items.length)),
    );
    grp.appendChild(sum);
    const list = el("div", "la-dec-group-list");
    for (const it of g.items) {
      if (shown >= 300) break;
      const b = el("button", "ladecresult");
      b.type = "button";
      b.append(
        el("span", "dc-kind", g.name),
        el("span", "dc-val", String(it.text)),
        el("span", "dc-t", fmtT(it.i0 / LA.rate, LA.view.span)),
      );
      b.title = `${g.name}: ${it.text}`;
      b.onclick = () => {
        LA.cur.a = it.i0 / LA.rate;
        LA.cur.b = it.i1 / LA.rate;
        renderAll();
      };
      list.appendChild(b);
      shown += 1;
    }
    grp.appendChild(list);
    box.appendChild(grp);
  }
  if (!shown) box.appendChild(el("p", "hint", T("当前窗口没有解码结果")));
  const countText = total > shown ? `${shown} / ${total}` : String(total);
  if ($id("la-dec-count")) $id("la-dec-count").textContent = countText;
  syncDecFoldButtons();
}

let decResRaf = 0;
function scheduleDecResultsSync() {
  if (decResRaf) return;
  decResRaf = requestAnimationFrame(() => {
    decResRaf = 0;
    renderDecResults(false);
  });
}

/** 工具行/参数区的读数 */
function renderReadout() {
  const { on } = rowsOut();
  const set = (id, v) => { const e = $id(id); if (e) e.textContent = v; };
  const setTip = (id, v) => { const e = $id(id); if (e) { e.textContent = v; e.title = v || ""; } };
  const rEl = $id("la-rate");
  if (rEl && document.activeElement !== rEl) rEl.value = String(Math.round(LA.rate));
  setTip("la-info", T("{n} 路 / {m} 点 / {t}").replace("{n}", LA.chans.length).replace("{m}", LA.n).replace("{t}", fmtT(LA.n / LA.rate, LA.n / LA.rate)));
  setTip("la-src", LA.src);
  set("la-span", T("每屏 ") + fmtT(LA.view.span, LA.view.span));
  const t0 = LA.view.t0, t1 = LA.view.t0 + LA.view.span;
  setTip("la-zoomspan", T("窗口 {a} ~ {b}").replace("{a}", fmtT(t0, LA.view.span)).replace("{b}", fmtT(t1, LA.view.span)));
  set("la-a", LA.cur.a == null ? "—" : fmtT(LA.cur.a, LA.view.span));
  set("la-b", LA.cur.b == null ? "—" : fmtT(LA.cur.b, LA.view.span));
  set("la-hover", LA.hover == null ? "—" : fmtT(LA.hover, LA.view.span));
  if ($id("la-hoverv")) {
    const hr = hoverSampleRange();
    const hv = hr && LA.chans[LA.sel]
      ? sampleColumnEnvelope(LA.chans[LA.sel], hr[0], hr[1], LA.n, { stopOnToggle: true }).label
      : "—";
    set("la-hoverv", hv);
  }
  const d = LA.cur.a != null && LA.cur.b != null ? Math.abs(LA.cur.b - LA.cur.a) : null;
  set("la-dt", d == null ? "—" : fmtT(d, d));
  set("la-freq", d ? (1 / d >= 1000 ? (1 / d / 1000).toFixed(3) + " kHz" : (1 / d).toFixed(1) + " Hz") : "—");
  // 选中通道的测量
  const i0 = Math.max(0, Math.floor(LA.view.t0 * LA.rate)), i1 = Math.min(LA.n - 1, Math.ceil((LA.view.t0 + LA.view.span) * LA.rate));
  const m = measure(LA.sel, i0, i1);
  set("la-msel", LA.chans[LA.sel] ? LA.chans[LA.sel].name : "—");
  set("la-mfreq", m && m.freq ? (m.freq >= 1000 ? (m.freq / 1000).toFixed(3) + " kHz" : m.freq.toFixed(1) + " Hz") : "—");
  set("la-mduty", m ? (m.duty * 100).toFixed(1) + "%" : "—");
  set("la-mpulse", m ? String(m.pulses) : "—");
  set("la-mw", m && m.pulses
    ? fmtT(m.minHi, m.minHi) + " ~ " + fmtT(m.maxHi, m.maxHi) + " / " + fmtT(m.minLo, m.minLo) + " ~ " + fmtT(m.maxLo, m.maxLo)
    : "—");
  renderMarks();
}

function addMark(t) {
  if (t == null || !isFinite(t)) return -1;
  const tt = Math.max(0, Math.min(LA.n / LA.rate, Number(t)));
  const idx = LA.marks.length;
  LA.marks.push({ t: tt, color: MARK_COLORS[idx % MARK_COLORS.length] });
  LA.activeMark = idx;
  return idx;
}

function markerAt(x, W) {
  let best = -1, dist = 6;
  LA.marks.forEach((m, i) => {
    const dx = Math.abs((m.t - LA.view.t0) / LA.view.span * W - x);
    if (dx < dist) { dist = dx; best = i; }
  });
  return best;
}

function cursorAt(x, W) {
  let best = "", dist = 6;
  for (const key of ["a", "b"]) {
    const t = LA.cur[key];
    if (t == null) continue;
    const dx = Math.abs((t - LA.view.t0) / LA.view.span * W - x);
    if (dx < dist) { dist = dx; best = key; }
  }
  return best;
}

function renderMarks() {
  const box = $id("la-marks");
  if (!box) return;
  box.textContent = "";
  LA.marks.forEach((m, i) => {
    const b = el("button", "lamark" + (i === LA.activeMark ? " active" : ""));
    b.style.setProperty("--lamark", m.color);
    b.title = T("点击设为 A；Shift+点击设为 B；拖动标记线可移动");
    b.append(el("span", "lamark-no", String(i + 1)), el("span", "lamark-t", fmtT(m.t, LA.view.span)));
    b.onclick = (e) => {
      LA.activeMark = i;
      if (e.shiftKey) LA.cur.b = m.t; else LA.cur.a = m.t;
      renderAll();
    };
    const x = el("span", "lamark-x", "×");
    x.title = T("删除这个标记");
    x.onclick = (e) => {
      e.stopPropagation();
      LA.marks.splice(i, 1);
      LA.activeMark = Math.min(LA.activeMark, LA.marks.length - 1);
      renderAll();
    };
    b.appendChild(x);
    box.appendChild(b);
  });
}

function hoverSampleRange() {
  if (LA.hover == null || !LA.n) return null;
  const W = Math.max(1, LA.stageW || laSize().W);
  const px = LA.hoverX != null
    ? Math.max(0, Math.min(W - 1, Math.floor(LA.hoverX)))
    : Math.max(0, Math.min(W - 1, Math.floor(((LA.hover - LA.view.t0) / Math.max(1e-12, LA.view.span)) * W)));
  const tStart = LA.view.t0 + (px / W) * LA.view.span;
  const tEnd = LA.view.t0 + ((px + 1) / W) * LA.view.span;
  const i0 = Math.max(0, Math.min(LA.n - 1, Math.floor(tStart * LA.rate + 1e-9)));
  const i1 = Math.max(i0, Math.min(LA.n - 1, Math.ceil(tEnd * LA.rate - 1e-9) - 1));
  return [i0, i1];
}

/** 悬停读数轻量刷新：仅原地更新定宽文本，使用列级包络采样避免高密 PWM 0/1 跳变。 */
function updateHoverDom() {
  const hEl = $id("la-hover");
  if (hEl) hEl.textContent = LA.hover == null ? "—" : fmtT(LA.hover, LA.view.span);
  const hr = hoverSampleRange();
  const hvEl = $id("la-hoverv");
  if (hvEl) {
    if (hr && LA.chans[LA.sel]) {
      const env = sampleColumnEnvelope(LA.chans[LA.sel], hr[0], hr[1], LA.n, { stopOnToggle: true });
      hvEl.textContent = env.label;
    } else {
      hvEl.textContent = "—";
    }
  }
  const box = $id("la-labels");
  if (!box) return;
  const vals = box.querySelectorAll(".lalabel:not(.ladec) .laval");
  for (let i = 0; i < vals.length && i < LA.chans.length; i++) {
    if (!hr) {
      vals[i].textContent = "";
      vals[i].classList.remove("la-toggle-val");
    } else {
      const env = sampleColumnEnvelope(LA.chans[i], hr[0], hr[1], LA.n, { stopOnToggle: true });
      if (vals[i].textContent !== env.label) vals[i].textContent = env.label;
      vals[i].classList.toggle("la-toggle-val", env.label === "0/1");
    }
  }
}

/** 拖动 A/B 光标时的轻量刷新：只更新光标时间与 Δt / 频率，避免拖动中高频重建 DOM。 */
function updateCursorDom() {
  const set = (id, v) => { const e = $id(id); if (e) e.textContent = v; };
  set("la-a", LA.cur.a == null ? "—" : fmtT(LA.cur.a, LA.view.span));
  set("la-b", LA.cur.b == null ? "—" : fmtT(LA.cur.b, LA.view.span));
  const d = LA.cur.a != null && LA.cur.b != null ? Math.abs(LA.cur.b - LA.cur.a) : null;
  set("la-dt", d == null ? "—" : fmtT(d, d));
  set("la-freq", d ? (1 / d >= 1000 ? (1 / d / 1000).toFixed(3) + " kHz" : (1 / d).toFixed(1) + " Hz") : "—");
}

/* ============================ 交互 ============================ */

export function isPointInsideDecodeHit(x, y, hit) {
  return Boolean(hit && y >= hit.y0 && y <= hit.y1 &&
    ((x >= hit.x0 && x <= hit.x1) || (x >= hit.labelLeft && x <= hit.labelRight)));
}

export function shouldApplyDecodeClick(drag, releaseX, releaseY) {
  if (!drag || drag.kind !== "dec" || drag.moved) return false;
  if (Math.hypot(releaseX - drag.x, releaseY - drag.y) > 4) return false;
  return isPointInsideDecodeHit(releaseX, releaseY, drag.hit);
}

// offsetX/Y, scrollTop and client dimensions all use logical stage pixels.
// Use the opposite corner of the visible area, including vertically scrolled tracks.
export function placeDecodeReadout(x, y, viewport, bubble) {
  const { clientWidth: width, clientHeight: height, scrollTop } = viewport;
  const left = x < width / 2 ? width - bubble.offsetWidth - 6 : 6;
  const top = y < scrollTop + height / 2 ? height - bubble.offsetHeight - 6 : 6;
  return { left: Math.max(6, left), top: scrollTop + Math.max(6, top) };
}

function showDecodeHover(hit, x, y) {
  if (!hit && !LA.hoverDec) return;
  LA.hoverDec = hit || null;
  const text = hit
    ? `${DECODERS[hit.kind] ? T(DECODERS[hit.kind].name) : hit.kind}: ${hit.it.text}`
    : (LA.msgText || "");
  const status = $id("la-msg");
  if (status && status.textContent !== text) {
    status.textContent = text;
    status.title = text;
  }
  if (!hit) {
    const bubble = $id("la-decode-hover");
    if (bubble) bubble.hidden = true;
    return;
  }
  const wrap = $id("la-wrap");
  const bubble = ensureHtmlLayer("la-decode-hover", "la-decode-hover");
  if (!bubble || !wrap) return;
  if (bubble.textContent !== text) bubble.textContent = text;
  bubble.hidden = false;
  const pos = placeDecodeReadout(x, y, wrap, bubble);
  bubble.style.left = pos.left + "px";
  bubble.style.top = pos.top + "px";
}

function bindInteract() {
  const c = cv();
  if (!c || c.__bound) return;
  c.__bound = true;
  ensureLaStage();
  const labels = $id("la-labels");
  const wrap = $id("la-wrap");
  if (labels && wrap && !wrap.__laScrollSynced) {
    wrap.__laScrollSynced = true;
    let syncing = false;
    labels.addEventListener("scroll", () => {
      if (syncing) return;
      syncing = true;
      wrap.scrollTop = labels.scrollTop;
      syncing = false;
    }, { passive: true });
    wrap.addEventListener("scroll", () => {
      if (LA.hoverDec) {
        showDecodeHover(null);
        renderOverlayCanvas();
      }
      if (syncing) return;
      syncing = true;
      labels.scrollTop = wrap.scrollTop;
      syncing = false;
    }, { passive: true });
  }
  const x2t = (x) => { const W = Math.max(1, LA.stageW || laSize().W); return LA.view.t0 + (x / W) * LA.view.span; };
  c.addEventListener("wheel", (e) => {
    e.preventDefault();
    const W = Math.max(1, LA.stageW || laSize().W);
    if (e.shiftKey) { LA.view.t0 += (e.deltaY > 0 ? 1 : -1) * LA.view.span * 0.1; }
    else {
      const t = x2t(e.offsetX);
      const k = e.deltaY > 0 ? 1.25 : 0.8;
      const total = logicTotalDuration(LA.n, LA.rate);
      const minSpan = logicMinSpan(LA.n, LA.rate);
      const span = Math.min(total, Math.max(minSpan, LA.view.span * k));
      LA.view.t0 = t - (e.offsetX / W) * span;
      LA.view.span = span;
    }
    clampView(); renderWave(); renderReadout(); scheduleDecResultsSync();
  }, { passive: false });
  c.addEventListener("pointerdown", (e) => {
    const W = Math.max(1, LA.stageW || laSize().W);
    const ck = cursorAt(e.offsetX, W);
    const mi = markerAt(e.offsetX, W);
    if (ck) {
      LA.drag = { kind: "cur", key: ck, x: e.offsetX, y: e.offsetY, moved: false };
    } else if (mi >= 0) {
      LA.activeMark = mi;
      LA.drag = { kind: "mark", index: mi, x: e.offsetX, y: e.offsetY, moved: false };
    } else {
      const hit = LA.decHits.find((h) => isPointInsideDecodeHit(e.offsetX, e.offsetY, h));
      LA.drag = hit
        ? { kind: "dec", hit, x: e.offsetX, y: e.offsetY, moved: false }
        : { kind: "pan", x: e.offsetX, y: e.offsetY, t0: LA.view.t0, moved: false };
    }
    try { c.setPointerCapture(e.pointerId); } catch (_) {}
  });
  c.addEventListener("pointermove", (e) => {
    const W = Math.max(1, LA.stageW || laSize().W);
    LA.hoverX = e.offsetX;
    LA.hover = x2t(e.offsetX);
    const hit = LA.decHits.find((h) => isPointInsideDecodeHit(e.offsetX, e.offsetY, h));
    showDecodeHover(hit, e.offsetX, e.offsetY);
    const onLine = !!cursorAt(e.offsetX, W) || markerAt(e.offsetX, W) >= 0;
    const nextCursor = hit ? "pointer" : onLine ? "ew-resize" : "crosshair";
    if (c.style.cursor !== nextCursor) c.style.cursor = nextCursor;
    if (LA.drag && LA.drag.kind === "cur") {
      if (Math.abs(e.offsetX - LA.drag.x) > 1) LA.drag.moved = true;
      LA.cur[LA.drag.key] = Math.max(0, Math.min(LA.n / LA.rate, x2t(e.offsetX)));
      renderOverlayCanvas(); updateCursorDom(); updateHoverDom();
    } else if (LA.drag && LA.drag.kind === "mark") {
      if (Math.abs(e.offsetX - LA.drag.x) > 1) LA.drag.moved = true;
      LA.marks[LA.drag.index].t = Math.max(0, Math.min(LA.n / LA.rate, x2t(e.offsetX)));
      renderOverlayCanvas(); updateHoverDom();
      const markEl = $id("la-marks") && $id("la-marks").children[LA.drag.index];
      const markT = markEl && markEl.querySelector(".lamark-t");
      if (markT) markT.textContent = fmtT(LA.marks[LA.drag.index].t, LA.view.span);
    } else if (LA.drag && LA.drag.kind === "dec") {
      if (Math.hypot(e.offsetX - LA.drag.x, e.offsetY - LA.drag.y) > 4 || !isPointInsideDecodeHit(e.offsetX, e.offsetY, LA.drag.hit)) {
        LA.drag.moved = true;
      }
      renderOverlayCanvas(); updateHoverDom();
    } else if (LA.drag && LA.drag.kind === "pan") {
      const dt = -((e.offsetX - LA.drag.x) / W) * LA.view.span;
      if (Math.abs(e.offsetX - LA.drag.x) > 2) LA.drag.moved = true;
      LA.view.t0 = LA.drag.t0 + dt;
      clampView(); renderWave(); renderReadout(); updateHoverDom();
    } else {
      // 纯悬停只重绘轻量游标 Canvas，绝不重绘静态波形或引发布局回流（#41）
      renderOverlayCanvas(); updateHoverDom();
    }
  });
  const cancelDrag = () => {
    if (!LA.drag) return;
    const wasPan = LA.drag.kind === "pan" && LA.drag.moved;
    LA.drag = null;
    c.style.cursor = "crosshair";
    renderOverlayCanvas();
    updateHoverDom();
    if (wasPan) scheduleDecResultsSync();
  };
  c.addEventListener("pointerup", (e) => {
    if (LA.drag && LA.drag.kind === "cur") {
      renderAll();
    } else if (LA.drag && LA.drag.kind === "mark") {
      LA.activeMark = LA.drag.index;
      renderAll();
    } else if (LA.drag && LA.drag.kind === "dec") {
      if (shouldApplyDecodeClick(LA.drag, e.offsetX, e.offsetY)) {
        const it = LA.drag.hit.it;
        LA.cur.a = it.i0 / LA.rate;
        LA.cur.b = it.i1 / LA.rate;
        renderAll();
      }
    } else if (LA.drag && LA.drag.kind === "pan" && !LA.drag.moved) {
      const t = x2t(e.offsetX);
      if (e.altKey) addMark(t);
      else if (e.shiftKey) LA.cur.b = t;
      else LA.cur.a = t;
      renderAll();
    } else if (LA.drag && LA.drag.kind === "pan" && LA.drag.moved) {
      scheduleDecResultsSync();
    }
    LA.drag = null;
  });
  c.addEventListener("pointercancel", cancelDrag);
  c.addEventListener("lostpointercapture", cancelDrag);
  c.addEventListener("pointerleave", () => {
    LA.hover = null; LA.hoverX = null;
    showDecodeHover(null);
    renderOverlayCanvas(); updateHoverDom();
  });
  c.addEventListener("dblclick", () => { fitView(); renderAll(); });
  // 键盘：← → 平移，+ - 缩放，Home 回起点
  c.tabIndex = 0;
  c.addEventListener("keydown", (e) => {
    const W = Math.max(1, laSize().W);
    const pan = (dir) => { LA.view.t0 += dir * LA.view.span * 0.2; clampView(); renderWave(); renderReadout(); scheduleDecResultsSync(); };
    if (e.key === "ArrowLeft") pan(-1);
    else if (e.key === "ArrowRight") pan(1);
    else if (e.key === "+" || e.key === "=") { zoomAt(W / 2, 0.8); }
    else if (e.key === "-") { zoomAt(W / 2, 1.25); }
    else if (e.key === "Home") { LA.view.t0 = 0; clampView(); renderWave(); renderReadout(); scheduleDecResultsSync(); }
    else if (e.key === "m" || e.key === "M") { addMark(LA.hover != null ? LA.hover : LA.view.t0 + LA.view.span / 2); renderAll(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && LA.activeMark >= 0 && LA.marks[LA.activeMark]) {
      LA.marks.splice(LA.activeMark, 1); LA.activeMark = -1; renderAll();
    }
    else return;
    e.preventDefault();
  });
}

function zoomAt(x, k) {
  const W = Math.max(1, laSize().W);
  const t = LA.view.t0 + (x / W) * LA.view.span;
  const total = logicTotalDuration(LA.n, LA.rate);
  const minSpan = logicMinSpan(LA.n, LA.rate);
  const span = Math.min(total, Math.max(minSpan, LA.view.span * k));
  LA.view.t0 = t - (x / W) * span;
  LA.view.span = span;
  clampView(); renderAll();
}
function clampView() {
  const total = logicTotalDuration(LA.n, LA.rate);
  const minSpan = logicMinSpan(LA.n, LA.rate);
  LA.view.span = Math.max(minSpan, Math.min(total, LA.view.span));
  LA.view.t0 = Math.max(0, Math.min(Math.max(0, total - LA.view.span), LA.view.t0));
}

function msg(text, bad) {
  const e = $id("la-msg");
  if (!e) return;
  LA.msgText = text || "";
  e.textContent = LA.msgText;
  e.title = LA.msgText;
  e.style.color = bad ? "hsl(var(--destructive))" : "";
}

/* ============================ 初始化 ============================ */

/* ============================ agent 接口 ============================ */
// agent 那边能：读状态、读解码结果、看支持哪些协议（la_decoders）、**改配置**
// （解码器 / 采样率 / 视图 / 光标 / 通道显隐）、触发采集（示例场景）、把数据存成文件。
// 数据本身（samples）agent 改不了 —— 只能通过"重新采集 / 导入"来换。

const fmtHz = (f) => (f >= 1e6 ? (f / 1e6).toFixed(3) + " MHz" : f >= 1e3 ? (f / 1e3).toFixed(3) + " kHz" : f.toFixed(2) + " Hz");
const hasData = () => LA.n > 0 && LA.chans.length > 0;

/** agent：当前状态摘要（只读） */
export function laAgentState() {
  if (!hasData()) return "逻辑分析仪还没有数据（可以先 la_capture {source:\"demo\"} 载入示例，或让用户导入 VCD/CSV）。";
  const { on } = rowsOut();
  const t0 = LA.view.t0, t1 = LA.view.t0 + LA.view.span;
  const L = [];
  L.push(`数据来源：${LA.src}`);
  L.push(`采样率：${fmtHz(LA.rate)}　点数：${LA.n}　时长：${fmtT(LA.n / LA.rate, LA.n / LA.rate)}　通道：${LA.chans.length}（显示 ${on.length}）`);
  L.push(`视图窗口：${fmtT(t0, LA.view.span)} ~ ${fmtT(t1, LA.view.span)}（每屏 ${fmtT(LA.view.span, LA.view.span)}）`);
  const d = LA.cur.a != null && LA.cur.b != null ? Math.abs(LA.cur.b - LA.cur.a) : null;
  L.push(`光标：A=${LA.cur.a == null ? "—" : fmtT(LA.cur.a, LA.view.span)}　B=${LA.cur.b == null ? "—" : fmtT(LA.cur.b, LA.view.span)}` +
    (d ? `　Δt=${fmtT(d, d)}　1/Δt=${fmtHz(1 / d)}` : ""));
  if (LA.marks.length) L.push("标记：" + LA.marks.map((m, i) => `${i + 1}=${fmtT(m.t, LA.view.span)}`).join("　"));
  const ht = LA.hover != null ? t2i(LA.hover) : null;
  L.push("通道：" + LA.chans.map((c, i) => `${c.name}${c.on ? "" : "(隐藏)"}${ht != null ? "=" + at(c, ht) : ""}`).join("  "));
  L.push("解码器：" + (LA.dec.length ? LA.dec.map((x, i) => `#${i} ${decBrief(x)}`).join("；") : "（无）"));
  const m = measure(LA.sel, Math.max(0, Math.floor(t0 * LA.rate)), Math.min(LA.n - 1, Math.ceil(t1 * LA.rate)));
  if (m) L.push(`测量（${LA.chans[LA.sel] ? LA.chans[LA.sel].name : "-"}，当前窗口）：频率 ${m.freq ? fmtHz(m.freq) : "—"}　占空比 ${(m.duty * 100).toFixed(1)}%　脉冲 ${m.pulses}　高/低脉宽 ${fmtT(m.minHi, m.minHi)}~${fmtT(m.maxHi, m.maxHi)} / ${fmtT(m.minLo, m.minLo)}~${fmtT(m.maxLo, m.maxLo)}`);
  L.push("（数据本身 agent 不能改；要换数据用 la_capture 或让用户导入）");
  return L.join("\n");
}

/** Query only a bounded tail. Keep error locations even when omitted from the tail. */
export function laAgentRead(args) {
  if (!hasData()) return "逻辑分析仪还没有数据。";
  const tail = Math.min(128, Math.max(1, Math.floor(Number(args?.tail))||12));
  const windowed = args?.start != null || args?.count != null;
  const i0 = windowed ? Math.max(0, Math.floor(args.start)||0) : Math.max(0, Math.floor(LA.view.t0 * LA.rate));
  const i1 = Math.min(LA.n-1,windowed ? i0+Math.max(1,Math.floor(args.count)||LA.n)-1 : Math.ceil((LA.view.t0 + LA.view.span) * LA.rate));
  if (i0>i1) return JSON.stringify({error:"Sample index out of bounds"});
  const out = { 来源: LA.src, 采样率_Hz: LA.rate, 点数: LA.n, 测量范围:[i0,i1], 解码器: [] };
  let budget=128;
  LA.dec.forEach((dd, i) => {
    if(args?.decoder!=null && Number(args.decoder)!==i) return;
    const items=decodeOf(dd), recent=[];
    const cap=Math.min(tail,budget);
    let errors=0, firstError=null, matches=0;
    for(const item of items) {
      if(windowed && (item.i1<i0 || item.i0>i1)) continue;
      if(item.cls==="err"){errors++;firstError??=item.i0;}
      else if(args?.errors_only)continue;
      if(cap) recent[matches%cap]=item;
      matches++;
    }
    const start=cap ? matches%cap : 0;
    const shown=fmtItems(recent.slice(start).concat(recent.slice(0,start)),LA.rate,cap);
    budget-=shown.length;
    out.解码器.push({ "#":i,类型:dd.kind,配置:decBrief(dd),共:items.length,匹配:matches,错误:errors,
      首个错误采样点:firstError,本次返回:shown.length,项:shown });
  });
  out.测量 = LA.chans.map((c, i) => {
    const m = measure(i, i0, i1);
    return { 通道: c.name, 频率_Hz: m && m.freq ? +m.freq.toFixed(2) : 0, 占空比: m ? +(m.duty * 100).toFixed(1) : 0, 脉冲数: m ? m.pulses : 0 };
  });
  out.标记 = LA.marks.slice(-64).map((m, i) => ({ "#": i + 1, 时间_s: +m.t.toFixed(12) }));
  return JSON.stringify(out, null, 1);
}

/** agent：改配置（不碰数据）。args: { sampleRate?, decoders?, view?, cursors?, channels?, select? } */
export async function laAgentConfig(args) {
  const a = args || {};
  const done = [];
  if (a.sampleRate != null) { const r = Number(a.sampleRate); if (!(r > 0)) return "sampleRate 要正数"; LA.rate = r; LA.ctx = mkCtx(r, LA.chans); bumpLogicDataVer(); done.push(`采样率=${fmtHz(r)}`); }
  if (Array.isArray(a.decoders)) {
    const next = [];
    for (const d of a.decoders) {
      if (!d || typeof d !== "object") return "decoders 里每一项都要是对象";
      const r = normalizeDec(d, LA.chans.length);
      if (r.err) return r.err;
      r.dec.on = d.on !== false;
      next.push(r.dec);
    }
    LA.dec = next;
    done.push(`解码器=${LA.dec.map(decBrief).join("；") || "（清空）"}`);
  }
  if (Array.isArray(a.channels)) {
    for (const c of a.channels) {
      const i = Number(c && c.i);
      if (LA.chans[i]) { LA.chans[i].on = c.on !== false; }
    }
    done.push("通道显隐已改");
  }
  if (a.select != null && LA.chans[Number(a.select)]) { LA.sel = Number(a.select); done.push(`选中通道=${LA.chans[LA.sel].name}`); }
  if (a.view && typeof a.view === "object") {
    if (a.view.t0 != null) LA.view.t0 = Number(a.view.t0) || 0;
    if (a.view.span != null) LA.view.span = Number(a.view.span) || LA.view.span;
    clampView(); done.push(`视图=${fmtT(LA.view.t0, LA.view.span)}~${fmtT(LA.view.t0 + LA.view.span, LA.view.span)}`);
  }
  if (a.cursors && typeof a.cursors === "object") {
    LA.cur.a = a.cursors.a == null ? null : Number(a.cursors.a);
    LA.cur.b = a.cursors.b == null ? null : Number(a.cursors.b);
    done.push("光标已设");
  }
  if (Array.isArray(a.markers)) {
    LA.marks = a.markers.map((m, i) => ({
      t: Math.max(0, Math.min(LA.n / LA.rate, Number(m && m.t != null ? m.t : m) || 0)),
      color: MARK_COLORS[i % MARK_COLORS.length],
    }));
    LA.activeMark = LA.marks.length ? 0 : -1;
    done.push(`标记=${LA.marks.length} 个`);
  }
  renderAll();
  return done.length ? "已改：" + done.join("；") + "\n（采集数据没动）" : "没有可改的字段（能改：sampleRate / decoders / channels / select / view / cursors / markers）";
}

/** agent：开始一次采集。source=demo 载入示例场景；source=device 用 sigrok 接的真机采一段 */
export async function laAgentCapture(args) {
  const a = args || {};
  const src = String(a.source || "demo");
  if (src === "demo" || src === "scenario") {
    const want = String(a.scenario || "");
    const ids = scenarioList().map((x) => x.id);
    if (want && !ids.includes(want)) return `没有这个示例场景：${want}（可用：${ids.join(" / ")}）`;
    loadScenario(want || ids[0]);
    return "已载入示例：" + LA.src + "\n" + laAgentState();
  }
  if (src === "device" || src === "usb") {
    if (laDevRefreshPromise) await laDevRefreshPromise;
    if (!$id("la-dev") || !laDevs.length) await laDevRefresh(true);
    if (!laDevs.length) return "没有找到可用的真机逻辑分析仪（请检查连接与驱动）";
    const sel = $id("la-dev");
    if (a.device) {
      if (!sel || ![...sel.options].some((o) => o.value === a.device)) {
        return `没有找到设备 ${a.device}（当前可用：${laDevs.map((d) => d.id).join(" / ")}）`;
      }
      sel.value = a.device;
      laDevPick();
    }
    const dev = laDevs.find((d) => d.id === (sel && sel.value)) || laDevs[0];
    if (Array.isArray(a.channels) && $id("la-dev-chans")) {
      for (const inp of $id("la-dev-chans").querySelectorAll("input[type=checkbox]")) {
        inp.checked = a.channels.includes(inp.value);
      }
      laDevFillRates(dev);
    }
    if (a.rate != null && $id("la-dev-rate")) {
      const rateSel = $id("la-dev-rate");
      const wantRate = String(a.rate);
      if (![...rateSel.options].some((o) => o.value === wantRate)) {
        return `当前设备/通道组合不支持采样率 ${fmtHz(Number(a.rate) || 0)}（可选：${[...rateSel.options].map((o) => o.value).join(", ")}）`;
      }
      rateSel.value = wantRate;
    }
    if (a.samples != null && $id("la-dev-samples")) $id("la-dev-samples").value = String(a.samples);
    const r = await laDevCapture();
    return (r || "（没有结果）") + "\n" + laAgentState();
  }
  return `不认识的 source：${src}（可用：demo / device）`;
}

/** agent：看支持哪些协议（只读）—— 每个协议能设哪些参数都在这 */
export function laAgentDecoders() {
  const L = [];
  L.push("支持的协议（kind / 名称 / 分类 / JSON参数名(中文名)）：");
  for (const cat of DEC_CATS) {
    const list = decList().filter((x) => x.cat === cat);
    if (!list.length) continue;
    L.push("【" + cat + "】");
    for (const x of list) {
      const ps = x.params.map((p) => {
        const keyLabel = `${p.k}(${p.l})`;
        if (p.t === "ch") return keyLabel + "=通道号(必填)";
        if (p.t === "ch0") return keyLabel + "=通道号或-1(不接)";
        if (p.t === "num") return keyLabel + "=数字" + (p.d != null ? "(默认" + p.d + ")" : "");
        return keyLabel + "=" + (p.vals || []).join("|") + (p.d != null ? "(默认" + p.d + ")" : "");
      });
      L.push("  · " + x.kind + " — " + x.name + "：" + ps.join("，"));
    }
  }
  L.push("");
  L.push("用法：la_config { decoders: [ {kind:'i2c', scl:2, sda:3}, {kind:'can', ch:0, bitrate:250000} ] } —— 整份替换。");
  L.push("示例场景（la_capture {source:'demo', scenario:'…'}）：");
  for (const x of scenarioList()) L.push("  · " + x.id + " — " + x.label);
  return L.join("\n");
}

/** agent：把当前数据存成文件（CSV / VCD）。args: { path, format } */
export async function laAgentSave(args, sessionId = "") {
  if (!hasData()) return "没有数据可存。";
  const path = String((args && args.path) || "").trim();
  if (!path) return "要给 path（存到哪）";
  const format = String((args && args.format) || (/\.vcd$/i.test(path) ? "vcd" : "csv")).toLowerCase();
  const cap = 200000;
  const res = format === "vcd"
    ? formatVcdText(LA.chans, LA.rate, cap)
    : formatCsvText(LA.chans, LA.rate, cap);
  const { text, n } = res;
  const saved = sessionId
    ? await invoke("agent_workspace_write", { sessionId, path, content: text })
    : (await invoke("file_write_text", { path, content: text }), path);
  return `已存 ${saved}（${format.toUpperCase()}，${n} 点${LA.n > cap ? `，只存了前 ${cap} 点` : ""}，共 ${text.length} 字节）`;
}

let laBound = false;
let laCanvasRef = null;
let laCleanups = [];
let laLangHookBound = false;

export function disposeLogic() {
  if (decResRaf) {
    cancelAnimationFrame(decResRaf);
    decResRaf = 0;
  }
  for (const fn of laCleanups) {
    try { fn(); } catch (_) {}
  }
  laCleanups = [];
  laCanvasRef = null;
  laBound = false;
}

/* ==================== 底部可折叠标签页与多重搜索（REQ-14） ==================== */

function setDockState(open, tab) {
  const paramPane = document.querySelector('.parampane[data-param="logic"]');
  const body = $id("la-dock-body");
  const toggle = $id("la-dock-toggle");
  if (!paramPane || !body) return;
  if (tab) LA.dockTab = tab;
  LA.dockOpen = Boolean(open);
  paramPane.classList.toggle("la-dock-collapsed", !LA.dockOpen);
  body.hidden = !LA.dockOpen;
  if (toggle) {
    toggle.setAttribute("aria-expanded", String(LA.dockOpen));
    toggle.textContent = LA.dockOpen ? pick("收起 ▾", "Collapse ▾") : pick("展开 ▴", "Expand ▴");
  }
  for (const btn of paramPane.querySelectorAll(".la-dock-tab")) {
    const active = LA.dockOpen && btn.dataset.dockTab === LA.dockTab;
    btn.setAttribute("aria-selected", String(active));
  }
  for (const panel of paramPane.querySelectorAll(".la-dock-panel")) {
    panel.hidden = !LA.dockOpen || panel.dataset.dockPanel !== LA.dockTab;
  }
  if (LA.dockOpen && LA.dockTab === "results") renderDecResults(false);
  requestAnimationFrame(() => renderViewport());
}

function refreshSearchFilters() {
  const chSel = $id("la-search-ch");
  if (chSel) {
    const prev = chSel.value;
    chSel.textContent = "";
    const oAny = el("option", "", pick("任意通道", "Any channel"));
    oAny.value = "-1";
    chSel.appendChild(oAny);
    LA.chans.forEach((c, i) => {
      const o = el("option", "", c.name);
      o.value = String(i);
      chSel.appendChild(o);
    });
    if ([...chSel.options].some((o) => o.value === prev)) chSel.value = prev;
  }
  const pSel = $id("la-search-proto");
  if (pSel) {
    const prev = pSel.value;
    pSel.textContent = "";
    const oAll = el("option", "", pick("全部协议", "All protocols"));
    oAll.value = "";
    pSel.appendChild(oAll);
    const seen = new Set();
    for (const d of LA.dec) {
      if (seen.has(d.kind)) continue;
      seen.add(d.kind);
      const spec = DECODERS[d.kind];
      const o = el("option", "", spec ? T(spec.name) : d.kind);
      o.value = d.kind;
      pSel.appendChild(o);
    }
    if ([...pSel.options].some((o) => o.value === prev)) pSel.value = prev;
  }
}

function jumpToSearchHit(index) {
  if (!LA.searchHits.length) return;
  const idx = ((index % LA.searchHits.length) + LA.searchHits.length) % LA.searchHits.length;
  LA.searchIdx = idx;
  const hit = LA.searchHits[idx];
  const total = logicTotalDuration(LA.n, LA.rate);
  const dur = Math.max(hit.t1 - hit.t0, 1 / Math.max(1, LA.rate));
  const wantSpan = Math.min(total, Math.max(dur * 6, Math.min(LA.view.span, Math.max(dur * 2, 2e-3))));
  LA.view.span = wantSpan;
  LA.view.t0 = (hit.t0 + hit.t1) / 2 - wantSpan / 2;
  clampView();
  LA.cur.a = hit.t0;
  LA.cur.b = hit.t1;
  if (hit.chIdx >= 0 && hit.chIdx < LA.chans.length) LA.sel = hit.chIdx;
  renderAll();
  renderSearchResults();
  msg(`${pick("已定位", "Located")} ${idx + 1}/${LA.searchHits.length}: ${hit.kind} · ${hit.detail}`);
}

function renderSearchResults() {
  const box = $id("la-search-results");
  const countEl = $id("la-search-count");
  const badge = $id("la-search-badge");
  const n = LA.searchHits.length;
  if (countEl) countEl.textContent = n ? `${LA.searchIdx >= 0 ? LA.searchIdx + 1 : 0} / ${n}` : pick("0 命中", "0 hits");
  if (badge) badge.textContent = String(n);
  if (!box) return;
  box.textContent = "";
  if (!n) {
    box.appendChild(el("p", "hint", pick(
      "输入协议关键字、选择通道边沿或输入位模式（如 0=1,1=0）后点「搜索」",
      "Enter protocol keyword, choose channel edge, or bit pattern (e.g. 0=1,1=0), then click Search",
    )));
    return;
  }
  LA.searchHits.slice(0, 120).forEach((h, i) => {
    const b = el("button", "la-search-hit" + (i === LA.searchIdx ? " active" : ""));
    b.type = "button";
    b.append(
      el("span", "hit-kind", h.kind),
      el("span", "hit-val", h.detail),
      el("span", "hit-t", fmtT(h.t0, LA.view.span || 1e-3)),
    );
    b.title = `${h.kind}: ${h.detail}`;
    b.onclick = () => jumpToSearchHit(i);
    box.appendChild(b);
  });
}

function runLogicSearch(autoJump = true) {
  const q = $id("la-search-q")?.value || "";
  const proto = $id("la-search-proto")?.value || "";
  const channel = Number($id("la-search-ch")?.value ?? -1);
  const edge = $id("la-search-edge")?.value || "";
  const pattern = $id("la-search-pattern")?.value || "";
  const inView = Boolean($id("la-search-inview")?.checked);
  const rawT0 = $id("la-search-t0")?.value?.trim();
  const rawT1 = $id("la-search-t1")?.value?.trim();
  let tMin = rawT0 ? Number(rawT0) / 1000 : null;
  let tMax = rawT1 ? Number(rawT1) / 1000 : null;
  if (inView) {
    tMin = tMin != null ? Math.max(tMin, LA.view.t0) : LA.view.t0;
    tMax = tMax != null ? Math.min(tMax, LA.view.t0 + LA.view.span) : (LA.view.t0 + LA.view.span);
  }
  LA.searchHits = searchLogicMatches({
    chans: LA.chans,
    dec: LA.dec,
    rate: LA.rate,
    n: LA.n,
    decodeFn: decodeOf,
    query: q,
    proto,
    channel,
    edge,
    pattern,
    tMin,
    tMax,
  });
  LA.searchIdx = -1;
  renderSearchResults();
  if (autoJump && LA.searchHits.length) jumpToSearchHit(0);
  else renderOverlayCanvas();
}

function mountLogicDock() {
  const paramPane = document.querySelector('.parampane[data-param="logic"]');
  const topbar = document.querySelector('.workpane[data-work="logic"] .latopbar');
  if (!paramPane || paramPane.dataset.dockMounted === "1") return;
  paramPane.dataset.dockMounted = "1";

  // 顶栏补充轻量「搜索」直达入口
  if (topbar && !$id("la-search-toggle")) {
    const sep = el("span", "sep");
    const sBtn = el("button", "btn small", pick("搜索", "Search"));
    sBtn.type = "button";
    sBtn.id = "la-search-toggle";
    sBtn.title = pick("打开多重搜索与快速定位（协议 / 边沿 / 模式 / 时间范围）", "Open multi-search & quick jump (protocol / edge / pattern / time range)");
    sBtn.onclick = () => {
      const opening = !(LA.dockOpen && LA.dockTab === "search");
      setDockState(opening, "search");
      if (opening) $id("la-search-q")?.focus();
    };
    const spanEl = $id("la-span");
    if (spanEl) spanEl.after(sep, sBtn);
    else topbar.append(sep, sBtn);
  }

  // 收集原参数区内的各功能块并移入底部标签页（保留所有原有 ID）
  const setupEl = paramPane.querySelector(".la-setup");
  const resultsEl = paramPane.querySelector(".la-results");
  const detailsList = [...paramPane.querySelectorAll(":scope > details.adv")];
  const sourceDet = detailsList[0] || null;
  const dsvDet = detailsList[1] || null;
  const measureDet = detailsList[2] || null;

  const dockBar = el("div", "la-dock-bar");
  dockBar.setAttribute("role", "tablist");
  const tabs = [
    ["decoders", pick("解码器", "Decoders"), "la-dock-dec-badge", "0", "help-logic-decoder"],
    ["results", pick("解码结果", "Results"), "la-dec-count", "0", ""],
    ["search", pick("多重搜索", "Multi-Search"), "la-search-badge", "0", ""],
    ["measure", pick("测量", "Measure"), "", "", "help-logic-measure"],
    ["source", pick("采样与高级", "Capture & Advanced"), "", "", "help-logic-source"],
  ];
  for (const [id, label, badgeId, initVal, helpTopic] of tabs) {
    const b = el("button", "la-dock-tab");
    b.type = "button";
    b.setAttribute("role", "tab");
    b.dataset.dockTab = id;
    b.setAttribute("aria-selected", "false");
    if (helpTopic) b.dataset.helpTopic = helpTopic;
    b.appendChild(el("span", helpTopic ? "help-label" : "", label));
    if (badgeId) {
      const existing = $id(badgeId);
      const badge = existing || el("span", "la-dock-badge", initVal);
      badge.id = badgeId;
      badge.className = "la-dock-badge";
      b.appendChild(badge);
    }
    b.onclick = () => {
      if (LA.dockOpen && LA.dockTab === id) setDockState(false, id);
      else setDockState(true, id);
    };
    dockBar.appendChild(b);
  }
  const toggleBtn = el("button", "btn tiny la-dock-toggle", pick("展开 ▴", "Expand ▴"));
  toggleBtn.type = "button";
  toggleBtn.id = "la-dock-toggle";
  toggleBtn.setAttribute("aria-expanded", "false");
  toggleBtn.onclick = () => setDockState(!LA.dockOpen, LA.dockTab);
  dockBar.appendChild(toggleBtn);

  const dockBody = el("div", "la-dock-body");
  dockBody.id = "la-dock-body";
  dockBody.hidden = true;

  // Panel 1: Decoders
  const pDec = el("div", "la-dock-panel");
  pDec.dataset.dockPanel = "decoders";
  pDec.dataset.helpContext = "help-logic-decoder";
  const decHead = el("div", "la-panel-head");
  const protoSel = $id("la-proto");
  const addBtn = $id("la-add-dec");
  if (protoSel) decHead.appendChild(protoSel);
  if (addBtn) decHead.appendChild(addBtn);
  const layoutSelect = el("select", "tight");
  layoutSelect.id = "la-decode-layout";
  const syncLayoutSelect = () => {
    layoutSelect.setAttribute("aria-label", pick("解码布局", "Decoder layout"));
    layoutSelect.replaceChildren(
      new Option(pick("独立解码行", "Separate rows"), "separate"),
      new Option(pick("波形上方", "Above channel"), "nearby"),
    );
    layoutSelect.value = LA.decodeLayout;
  };
  layoutSelect.onchange = () => {
    LA.decodeLayout = layoutSelect.value === "nearby" ? "nearby" : "separate";
    showDecodeHover(null);
    try { localStorage.setItem("kdock_la_decode_layout", LA.decodeLayout); } catch {}
    renderViewport();
  };
  syncLayoutSelect();
  decHead.appendChild(layoutSelect);
  const decFoldBtn = el("button", "btn small", pick("展开全部配置", "Expand All Configs"));
  decFoldBtn.type = "button";
  decFoldBtn.id = "la-dec-fold-all";
  decFoldBtn.onclick = () => {
    const nodes = [...paramPane.querySelectorAll(".ladec-details")];
    const anyClosed = nodes.some((d) => !d.open);
    nodes.forEach((d) => {
      d.open = anyClosed;
      const id = d.dataset.decId;
      if (id) {
        if (anyClosed) LA.decOpenIds.add(id);
        else LA.decOpenIds.delete(id);
      }
    });
    syncDecFoldButtons();
  };
  decHead.appendChild(el("span", "grow"));
  decHead.appendChild(decFoldBtn);
  pDec.appendChild(decHead);
  const decListEl = $id("la-dec-list");
  if (decListEl) pDec.appendChild(decListEl);

  // Panel 2: Results (hierarchical collapsible protocol groups)
  const pRes = el("div", "la-dock-panel");
  pRes.dataset.dockPanel = "results";
  const resHead = el("div", "la-panel-head");
  const resHint = el("span", "hint", pick(
    "按协议层级折叠，点击展开后可单击结果定位光标",
    "Grouped by protocol; expand a group and click an item to locate cursors",
  ));
  resHint.id = "la-res-hint";
  const resFoldBtn = el("button", "btn small", pick("展开全部协议", "Expand All Protocols"));
  resFoldBtn.type = "button";
  resFoldBtn.id = "la-res-fold-all";
  resFoldBtn.onclick = () => {
    const groups = [...paramPane.querySelectorAll(".la-dec-group")];
    const anyClosed = groups.some((g) => !g.open);
    groups.forEach((g) => {
      g.open = anyClosed;
      const id = g.dataset.decId;
      if (id) {
        if (anyClosed) LA.resOpenIds.add(id);
        else LA.resOpenIds.delete(id);
      }
    });
    syncDecFoldButtons();
  };
  resHead.append(resHint, el("span", "grow"), resFoldBtn);
  pRes.appendChild(resHead);
  const resListEl = $id("la-dec-results");
  if (resListEl) pRes.appendChild(resListEl);

  // Panel 3: Multi-Search
  const pSearch = el("div", "la-dock-panel");
  pSearch.dataset.dockPanel = "search";
  const form = el("div", "la-search-form");
  const qIn = el("input", "dirinput");
  qIn.type = "text";
  qIn.id = "la-search-q";
  qIn.placeholder = pick("协议解码关键字或 /正则/…", "Protocol keyword or /regex/…");
  const protoF = el("select", "tight");
  protoF.id = "la-search-proto";
  const chF = el("select", "tight");
  chF.id = "la-search-ch";
  const edgeF = el("select", "tight");
  edgeF.id = "la-search-edge";
  const edgeOptionSpecs = () => [
    ["", pick("边沿: 无", "Edge: None")],
    ["rising", pick("上升沿 ↑", "Rising ↑")],
    ["falling", pick("下降沿 ↓", "Falling ↓")],
    ["any", pick("任意边沿 ↕", "Any edge ↕")],
  ];
  for (const [v, l] of edgeOptionSpecs()) {
    const o = el("option", "", l);
    o.value = v;
    edgeF.appendChild(o);
  }
  const patIn = el("input", "dirinput");
  patIn.type = "text";
  patIn.id = "la-search-pattern";
  patIn.placeholder = pick("模式 0=1,1=0", "Pattern 0=1,1=0");
  patIn.title = pick("多通道位模式，如 0=1,1=0", "Multi-channel bit pattern, e.g. 0=1,1=0");
  const t0In = el("input", "num");
  t0In.type = "number";
  t0In.id = "la-search-t0";
  t0In.step = "0.1";
  t0In.placeholder = pick("起 ms", "From ms");
  const t1In = el("input", "num");
  t1In.type = "number";
  t1In.id = "la-search-t1";
  t1In.step = "0.1";
  t1In.placeholder = pick("止 ms", "To ms");
  const inViewLab = el("label", "chk");
  const inViewChk = document.createElement("input");
  inViewChk.type = "checkbox";
  inViewChk.id = "la-search-inview";
  const inViewTxt = el("span", "", pick("仅当前窗", "In view"));
  inViewLab.append(inViewChk, inViewTxt);
  const runBtn = el("button", "btn small primary", pick("搜索", "Search"));
  runBtn.type = "button";
  runBtn.id = "la-search-run";
  const prevBtn = el("button", "btn small", "↑");
  prevBtn.type = "button";
  prevBtn.id = "la-search-prev";
  prevBtn.title = pick("上一命中", "Previous hit");
  const nextBtn = el("button", "btn small", "↓");
  nextBtn.type = "button";
  nextBtn.id = "la-search-next";
  nextBtn.title = pick("下一命中", "Next hit");
  const cntSpan = el("span", "lb", pick("0 命中", "0 hits"));
  cntSpan.id = "la-search-count";
  form.append(qIn, protoF, chF, edgeF, patIn, t0In, t1In, inViewLab, runBtn, prevBtn, nextBtn, cntSpan);
  const sRes = el("div", "la-search-results");
  sRes.id = "la-search-results";
  pSearch.append(form, sRes);

  const refreshDockLabels = () => {
    syncLayoutSelect();
    const labelMap = {
      decoders: pick("解码器", "Decoders"),
      results: pick("解码结果", "Results"),
      search: pick("多重搜索", "Multi-Search"),
      measure: pick("测量", "Measure"),
      source: pick("采样与高级", "Capture & Advanced"),
    };
    for (const btn of dockBar.querySelectorAll(".la-dock-tab")) {
      const sp = btn.querySelector("span:first-child");
      if (sp && labelMap[btn.dataset.dockTab]) sp.textContent = labelMap[btn.dataset.dockTab];
    }
    const sToggle = $id("la-search-toggle");
    if (sToggle) {
      sToggle.textContent = pick("搜索", "Search");
      sToggle.title = pick("打开多重搜索与快速定位（协议 / 边沿 / 模式 / 时间范围）", "Open multi-search & quick jump (protocol / edge / pattern / time range)");
    }
    if ($id("la-dock-toggle")) $id("la-dock-toggle").textContent = LA.dockOpen ? pick("收起 ▾", "Collapse ▾") : pick("展开 ▴", "Expand ▴");
    if (resHint) resHint.textContent = pick("按协议层级折叠，点击展开后可单击结果定位光标", "Grouped by protocol; expand a group and click an item to locate cursors");
    qIn.placeholder = pick("协议解码关键字或 /正则/…", "Protocol keyword or /regex/…");
    patIn.placeholder = pick("模式 0=1,1=0", "Pattern 0=1,1=0");
    patIn.title = pick("多通道位模式，如 0=1,1=0", "Multi-channel bit pattern, e.g. 0=1,1=0");
    t0In.placeholder = pick("起 ms", "From ms");
    t1In.placeholder = pick("止 ms", "To ms");
    inViewTxt.textContent = pick("仅当前窗", "In view");
    runBtn.textContent = pick("搜索", "Search");
    prevBtn.title = pick("上一命中", "Previous hit");
    nextBtn.title = pick("下一命中", "Next hit");
    const specs = edgeOptionSpecs();
    for (let i = 0; i < specs.length && i < edgeF.options.length; i++) {
      edgeF.options[i].textContent = specs[i][1];
    }
    syncDecFoldButtons();
    renderSearchResults();
  };
  LA.refreshDockLabels = refreshDockLabels;

  runBtn.onclick = () => runLogicSearch(true);
  prevBtn.onclick = () => jumpToSearchHit(LA.searchIdx - 1);
  nextBtn.onclick = () => jumpToSearchHit(LA.searchIdx + 1);
  for (const inp of [qIn, patIn, t0In, t1In]) {
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); runLogicSearch(true); }
    });
  }

  // Panel 4: Measure
  const pMeas = el("div", "la-dock-panel");
  pMeas.dataset.dockPanel = "measure";
  pMeas.dataset.helpContext = "help-logic-measure";
  const measBox = measureDet?.querySelector(".aginfo");
  if (measBox) {
    measBox.classList.add("la-measure-grid");
    pMeas.appendChild(measBox);
  }

  // Panel 5: Source & DSView
  const pSrc = el("div", "la-dock-panel");
  pSrc.dataset.dockPanel = "source";
  pSrc.dataset.helpContext = "help-logic-source";
  const srcGrid = el("div", "la-source-grid");
  const rateField = sourceDet?.querySelector(".field");
  if (rateField) srcGrid.appendChild(rateField);
  const dsvRow = dsvDet?.querySelector(".btnrow");
  if (dsvRow) srcGrid.appendChild(dsvRow);
  pSrc.appendChild(srcGrid);
  const dsvOut = $id("la-dsv-out");
  if (dsvOut) pSrc.appendChild(dsvOut);

  dockBody.append(pDec, pRes, pSearch, pMeas, pSrc);
  if (setupEl) setupEl.remove();
  if (resultsEl) resultsEl.remove();
  for (const d of detailsList) d.remove();
  paramPane.append(dockBar, dockBody);
  setDockState(false, "decoders");
  renderSearchResults();
}

export function initLogic() {
  const curCanvas = $id("la-canvas");
  if (!curCanvas) return;
  if (laBound && laCanvasRef === curCanvas) { // 每次切回这一页只重绘视口尺寸，不无故销毁重建抽屉 DOM
    requestAnimationFrame(() => renderViewport());
    return;
  }
  if (laBound) disposeLogic();
  laBound = true;
  laCanvasRef = curCanvas;
  LA.decodeLayout = localStorage.getItem("kdock_la_decode_layout") === "nearby" ? "nearby" : "separate";
  mountLogicDock();
  LA.rowScale = Math.max(0.75, Math.min(1.8, Number(localStorage.getItem("kdock_la_row_scale") || "1") || 1));
  const btn = (id, fn) => { const b = $id(id); if (b) b.onclick = fn; };
  // 示例场景（下拉选一个，或按「载入」）
  const scn = $id("la-scn");
  if (scn) {
    scn.textContent = "";
    for (const x of scenarioList()) {
      const o = document.createElement("option");
      o.value = x.id; o.textContent = T(x.label);
      scn.appendChild(o);
    }
  }
  btn("la-demo", () => loadScenario(scn ? scn.value : undefined));
  const rateEl = $id("la-rate");
  if (rateEl) rateEl.onchange = () => {                      // 只改"怎么解释"，不动采集到的数据
    const r = Number(rateEl.value);
    if (r > 0) { LA.rate = r; LA.ctx = mkCtx(r, LA.chans); bumpLogicDataVer(); clampView(); renderAll(); msg(T("采样率已改为 ") + fmtHz(r)); }
    else renderAll();
  };
  // 真机采集：抽屉按需展开 + 设备 / 采样率 / 点数 / 通道 / 采集
  btn("la-dev-toggle", () => {
    const drawer = $id("la-dev-drawer");
    const toggle = $id("la-dev-toggle");
    if (!drawer) return;
    drawer.hidden = !drawer.hidden;
    if (toggle) toggle.setAttribute("aria-expanded", String(!drawer.hidden));
    requestAnimationFrame(() => renderAll());
  });
  btn("la-dev-refresh", () => laDevRefresh(false));
  if ($id("la-dev")) $id("la-dev").onchange = () => laDevPick();
  btn("la-dev-start", () => laDevCapture());
  btn("la-dev-cancel", async () => {
    const cancelBtn = $id("la-dev-cancel");
    if (cancelBtn) cancelBtn.disabled = true;
    laDevMsg(T("正在取消…"));
    await laReqCtrl.cancel("capture");
  });
  if (!laDevs.length) laDevRefresh(true);      // 首屏后台扫一次，不挡渲染
  btn("la-import", () => importFile());
  btn("la-bin", () => importBin(""));
  btn("la-fit", () => { fitView(); renderAll(); });
  btn("la-zin", () => zoomAt(laSize().W / 2, 0.8));
  btn("la-zout", () => zoomAt(laSize().W / 2, 1.25));
  btn("la-row-dec", () => {
    LA.rowScale = Math.max(0.75, Math.round((LA.rowScale - 0.15) * 100) / 100);
    localStorage.setItem("kdock_la_row_scale", String(LA.rowScale));
    renderAll();
  });
  btn("la-row-inc", () => {
    LA.rowScale = Math.min(1.8, Math.round((LA.rowScale + 0.15) * 100) / 100);
    localStorage.setItem("kdock_la_row_scale", String(LA.rowScale));
    renderAll();
  });
  btn("la-add-mark", () => {
    addMark(LA.hover != null ? LA.hover : LA.view.t0 + LA.view.span / 2);
    renderAll();
  });
  btn("la-clr-cur", () => { LA.cur = { a: null, b: null }; renderAll(); });
  // 协议下拉：按分类分组，19 种都在里面
  const proto = $id("la-proto");
  if (proto) {
    proto.textContent = "";
    const all = decList();
    for (const cat of DEC_CATS) {
      const list = all.filter((x) => x.cat === cat);
      if (!list.length) continue;
      const grp = document.createElement("optgroup");
      grp.label = T(cat);
      for (const x of list) {
        const o = document.createElement("option");
        o.value = x.kind; o.textContent = x.name;
        grp.appendChild(o);
      }
      proto.appendChild(grp);
    }
    if (proto.options.length && !proto.value) proto.value = all[0].kind;
  }
  btn("la-add-dec", () => {
    const kind = proto && proto.value ? proto.value : "uart";
    const d = decDefaults(kind, LA.sel, LA.chans.length || 1);
    if (!d) return;
    LA.dec.push(normalizeDec(d, LA.chans.length || 1).dec || d);
    renderAll();
    msg(T("已加解码器：") + (DECODERS[kind] ? DECODERS[kind].name : kind));
  });
  // DSView 自带解码器：只在用户点「解码」时调用，不拖慢首屏
  const dsvSel = $id("la-dsv-dec");
  if (dsvSel) {
    invoke("dsview_decoders").then((list) => {
      dsvSel.textContent = "";
      for (const d of list || []) {
        const o = document.createElement("option");
        o.value = d.id; o.textContent = d.name || d.id;
        o.title = d.desc || "";
        dsvSel.appendChild(o);
      }
      if ([...dsvSel.options].some((o) => o.value === "dsv0_uart")) dsvSel.value = "dsv0_uart";
    }).catch(() => {});
  }
  btn("la-dsv-cancel", async () => {
    const cancelBtn = $id("la-dsv-cancel");
    const out = $id("la-dsv-out");
    if (cancelBtn) cancelBtn.disabled = true;
    if (out) out.textContent = T("正在取消…");
    await laReqCtrl.cancel("decode");
  });
  btn("la-dsv-run", async () => {
    const out = $id("la-dsv-out");
    const sel = $id("la-dsv-dec");
    const runBtn = $id("la-dsv-run");
    const cancelBtn = $id("la-dsv-cancel");
    if (!LA.n || !sel || !sel.value) { if (out) out.textContent = T("先载入一段数据"); return; }
    const dataVer = LA.dataVer;
    const rateSnap = LA.rate;
    const req = laReqCtrl.begin("decode", { dataVer, rate: rateSnap });
    if (!req.ok) return;
    if (runBtn) runBtn.disabled = true;
    if (cancelBtn) { cancelBtn.hidden = false; cancelBtn.disabled = false; }
    if (out) out.textContent = T("解码中…");
    try {
      const packed = packLogicSamples(LA.chans, rateSnap, 200000);
      const r = await invoke("dsview_decode", {
        rate: rateSnap,
        channels: packed.channels,
        samples: Array.from(packed.bytes),
        bps: packed.bps,
        decoder: sel.value,
        params: ($id("la-dsv-params") && $id("la-dsv-params").value) || "",
        requestId: req.requestId,
      });
      if (!laReqCtrl.isFresh("decode", req.requestId, { dataVer: LA.dataVer, rate: LA.rate })) {
        if (out) {
          if (laReqCtrl.wasCancelled("decode", req.requestId)) out.textContent = T("解码已取消");
          else if (out.textContent === T("解码中…") || out.textContent === T("正在取消…")) out.textContent = "";
        }
        return;
      }
      const lines = (r.items || []).slice(0, 300).map((it) =>
        `${(it.start / rateSnap * 1e6).toFixed(2)}–${(it.end / rateSnap * 1e6).toFixed(2)} µs  ${it.text}`);
      if (out) out.textContent = lines.length ? lines.join("\n") : T("没有解出内容");
    } catch (e) {
      if (!laReqCtrl.isFresh("decode", req.requestId, { dataVer: LA.dataVer, rate: LA.rate })) {
        if (out) {
          if (laReqCtrl.wasCancelled("decode", req.requestId)) out.textContent = T("解码已取消");
          else if (out.textContent === T("解码中…") || out.textContent === T("正在取消…")) out.textContent = "";
        }
        return;
      }
      if (out) out.textContent = String(e && e.message ? e.message : e);
    } finally {
      if (laReqCtrl.activeId("decode") === req.requestId) {
        laReqCtrl.finish("decode", req.requestId);
        if (runBtn) runBtn.disabled = false;
        if (cancelBtn) cancelBtn.hidden = true;
      }
    }
  });
  const onWinResize = () => {
    const c = $id("la-canvas");
    if (c && !c.closest("[hidden]")) renderViewport();
  };
  window.addEventListener("resize", onWinResize);
  laCleanups.push(() => window.removeEventListener("resize", onWinResize));

  if (typeof ResizeObserver === "function" && $id("la-wrap")) {
    let roRaf = 0;
    const ro = new ResizeObserver(() => {
      const c = $id("la-canvas");
      if (!c || c.closest("[hidden]")) return;
      if (roRaf) return;
      roRaf = requestAnimationFrame(() => {
        roRaf = 0;
        renderViewport();
      });
    });
    ro.observe($id("la-wrap"));
    laCleanups.push(() => {
      if (roRaf) { cancelAnimationFrame(roRaf); roRaf = 0; }
      ro.disconnect();
    });
  }
  /* 有效 DPR 变了（换个缩放的显示器、改软件的"放大"）但不一定伴随 resize：
     用 matchMedia 监听"当前这个 dppx"，命中一次就重画波形并重新挂一次监听，销毁时完整解绑。 */
  let dprStopped = false;
  let dprMq = null;
  let dprHandler = null;
  const clearDprWatch = () => {
    if (dprMq && dprHandler) {
      if (dprMq.removeEventListener) dprMq.removeEventListener("change", dprHandler);
      else if (dprMq.removeListener) dprMq.removeListener(dprHandler);
    }
    dprMq = null;
    dprHandler = null;
  };
  const watchDpr = () => {
    clearDprWatch();
    if (dprStopped || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const on = () => {
      clearDprWatch();
      if (dprStopped) return;
      const c = $id("la-canvas");
      if (c && !c.closest("[hidden]")) renderViewport();
      watchDpr();
    };
    dprMq = mq;
    dprHandler = on;
    if (mq.addEventListener) mq.addEventListener("change", on, { once: true });
    else if (mq.addListener) mq.addListener(on);
  };
  watchDpr();
  laCleanups.push(() => {
    dprStopped = true;
    clearDprWatch();
  });

  bindInteract();
  loadScenario(scn ? scn.value : undefined);   // 进页面先给一段示例，省得对着空屏
  if (!laLangHookBound && typeof window.kdockOnLang === "function") {
    laLangHookBound = true;
    const offLang = window.kdockOnLang(() => {
      if (!laBound) return;
      if (LA.refreshDockLabels) LA.refreshDockLabels();
      renderAll();
    });
    if (typeof offLang === "function") {
      laCleanups.push(() => {
        laLangHookBound = false;
        offLang();
      });
    }
  }
  const mo = new MutationObserver(() => {
    const c = $id("la-canvas");
    if (c && !c.closest("[hidden]")) renderViewport();
  });
  mo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-resolved-theme", "data-scheme", "data-ui-scale"],
  });
  laCleanups.push(() => mo.disconnect());
  requestAnimationFrame(() => renderViewport());
}
