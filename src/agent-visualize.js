import { sanitizeSvgToElement, serializeSvgForExport } from "./agent-visualize-svg.js";
import { drawPinout, resolvePackageSpec } from "./agent-visualize-pinout.js";
import { drawBitfield, drawTiming } from "./agent-visualize-hw.js";

import { fitLabel, labelWidth, layoutTicks, indexSamples, nearestSample } from "./agent-visualize-layout.js";

const CHART_TYPES = new Set([
  "line", "area", "bar", "barh", "scatter", "pie", "donut", "sparkline",
  "svg", "pinout", "package", "bitfield", "register", "timing", "waveform",
]);

const SVG_NS = "http://www.w3.org/2000/svg";

export const PALETTE = [
  { token: "--primary" },
  { token: "--success" },
  { token: "--warning" },
  { token: "--destructive" },
  { dark: "hsl(192 78% 58%)", light: "hsl(192 78% 36%)" },
  { dark: "hsl(268 78% 72%)", light: "hsl(266 64% 52%)" },
  { dark: "hsl(24 90% 62%)", light: "hsl(24 84% 46%)" },
  { dark: "hsl(332 78% 66%)", light: "hsl(332 68% 48%)" },
  { dark: "hsl(88 64% 54%)", light: "hsl(90 58% 36%)" },
  { token: "--muted-foreground" },
];

const SAFE_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([^;{}<>()]+\)|[a-zA-Z]{3,24})$/;
const ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2, 2.5, 3];
const renderCache = new WeakMap();
const lineSamples = new WeakMap();
const zoomCache = new WeakMap();
let themeObserver = null;
let resizeObserver = null;
let workbenchOpener = null;

const isEnglish = () =>
  typeof document !== "undefined" && document.documentElement?.dataset?.lang === "en";

export const paletteKey = (index) => {
  const entry = PALETTE[((index % PALETTE.length) + PALETTE.length) % PALETTE.length];
  return entry.token || `palette:${((index % PALETTE.length) + PALETTE.length) % PALETTE.length}`;
};

const isLightTheme = () =>
  typeof document !== "undefined" &&
  (document.documentElement?.dataset?.resolvedTheme || document.documentElement?.dataset?.theme) === "light";

const el = (name, attrs = {}, text = "") => {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) node.setAttribute(key, String(value));
  }
  if (text) node.textContent = text;
  return node;
};

const html = (name, className, text = "") => {
  const node = document.createElement(name);
  node.className = className;
  if (text) node.textContent = text;
  return node;
};

const TOKEN_FALLBACKS = {
  "--background": { dark: "#18202c", light: "#ffffff" },
  "--foreground": { dark: "#f1f5f9", light: "#172033" },
  "--primary": { dark: "hsl(217 92% 74%)", light: "hsl(224 72% 56%)" },
  "--success": { dark: "hsl(149 48% 54%)", light: "hsl(150 55% 42%)" },
  "--warning": { dark: "hsl(42 96% 66%)", light: "hsl(38 92% 52%)" },
  "--destructive": { dark: "hsl(0 82% 68%)", light: "hsl(0 72% 56%)" },
  "--muted-foreground": { dark: "hsl(217 16% 72%)", light: "hsl(222 15% 38%)" },
};

export const color = (key, lightOverride) => {
  const raw = String(key || "").trim();
  const light = typeof lightOverride === "boolean" ? lightOverride : isLightTheme();
  if (raw.startsWith("--")) {
    if (typeof document !== "undefined" && typeof getComputedStyle === "function") {
      const val = getComputedStyle(document.documentElement).getPropertyValue(raw).trim();
      if (val) return `hsl(${val})`;
    }
    const fb = TOKEN_FALLBACKS[raw] || TOKEN_FALLBACKS["--primary"];
    return light ? fb.light : fb.dark;
  }
  if (raw.startsWith("palette:")) {
    const idx = Number(raw.slice(8));
    const entry = PALETTE[idx];
    if (entry) {
      if (entry.token) return color(entry.token, light);
      return light ? entry.light : entry.dark;
    }
  }
  if (SAFE_COLOR_RE.test(raw)) return raw;
  return color("--primary", light);
};

const number = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const cleanZero = (value) => Number.isFinite(value) ? Number(value.toPrecision(15)) || 0 : 0;

// Never enlarge a physical range just because its unit is small.
function axisSpan(min, max) {
  const span = max - min;
  return Number.isFinite(span) && span !== 0 ? span : 1;
}

function formatTick(value, step) {
  // Floating-point cancellation near zero depends on the tick spacing, not the unit.
  const n = Math.abs(value) < step * 1e-10 ? 0 : cleanZero(value);
  if (step < 0.01 || (Math.abs(n) >= 1000 && step < Math.abs(n) / 100)) return String(n);
  return formatNumber(n);
}

export function formatNumber(value) {
  const n = cleanZero(number(value));
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${+(n / 1e9).toFixed(2)}G`;
  if (abs >= 1e6) return `${+(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${+(n / 1e3).toFixed(2)}k`;
  if (abs > 0 && abs < 0.01) return String(n);
  return `${+n.toFixed(2)}`;
}

export function parseVisualizePayload(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  let text = String(raw ?? "").replace(/^\uFEFF/, "").trim();
  // Unwrap nested fenced code blocks (e.g. ```json ... ``` inside ```visualize)
  for (let i = 0; i < 2; i++) {
    const fenced = /^`{3,}(?:[ \t]*(?:jsonc?|visualize|kdock-viz|svg))?[ \t]*\r?\n([\s\S]*?)\r?\n`{3,}[ \t]*$/i.exec(text);
    if (fenced) text = fenced[1].trim();
    else break;
  }
  // Strip accidental leading language tag lines emitted by models ("JSON\n{...}" or "json\n{...}")
  text = text.replace(/^(?:jsonc?|visualize|kdock-viz)[ \t]*\r?\n(?=\s*[\[{])/i, "");
  text = text.replace(/^jsonc?[ \t]+(?=\{)/i, "");
  text = text.trim();
  if (!text) {
    throw new Error(isEnglish() ? "Empty visualize configuration" : "可视化配置为空");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const detail = err?.message ? ` (${err.message})` : "";
    throw new Error(
      isEnglish()
        ? `Invalid visualize JSON payload${detail}`
        : `可视化配置 JSON 解析失败${detail}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(isEnglish() ? "Visualize payload must be a JSON object" : "visualize 配置必须是 JSON 对象");
  }
  return parsed;
}

export function normalize(config) {
  if (!config || typeof config !== "object") throw new Error("visualize 配置必须是 JSON 对象");
  const rawType = String(config.type || "").toLowerCase();
  const inferredSvg = !rawType && typeof (config.svg ?? config.markup) === "string";
  const inferredPinout = !rawType && !inferredSvg && Boolean(config.package || config.pkg);
  const type = inferredSvg ? "svg" : inferredPinout ? "pinout" : (CHART_TYPES.has(rawType) ? rawType : "line");
  const hasExplicitHeight = Number.isFinite(Number(config.height)) && Number(config.height) > 0;
  if (type === "svg") {
    const svg = String(config.svg ?? config.markup ?? config.content ?? "").trim();
    if (!svg) throw new Error("visualize svg 缺少 svg 内容");
    const height = Math.max(160, Math.min(820, hasExplicitHeight ? Number(config.height) : 640));
    return {
      ...config,
      type: "svg",
      svg,
      title: String(config.title || ""),
      subtitle: String(config.subtitle || ""),
      hasExplicitHeight,
      height,
    };
  }
  if (type === "pinout" || type === "package") {
    const height = Math.max(240, Math.min(820, hasExplicitHeight ? Number(config.height) : 620));
    return {
      ...config,
      type: "pinout",
      title: String(config.title || ""),
      subtitle: String(config.subtitle || ""),
      hasExplicitHeight,
      height,
    };
  }
  if (type === "bitfield" || type === "register") {
    if (!Array.isArray(config.fields) || !config.fields.length) {
      throw new Error("visualize bitfield 缺少 fields");
    }
    return {
      ...config,
      type: "bitfield",
      title: String(config.title || ""),
      subtitle: String(config.subtitle || ""),
      hasExplicitHeight,
      height: hasExplicitHeight ? Math.max(120, Math.min(680, Number(config.height))) : 240,
    };
  }
  if (type === "timing" || type === "waveform") {
    if (!Array.isArray(config.signals) || !config.signals.length) {
      throw new Error("visualize timing 缺少 signals");
    }
    return {
      ...config,
      type: "timing",
      title: String(config.title || ""),
      subtitle: String(config.subtitle || ""),
      hasExplicitHeight,
      height: hasExplicitHeight ? Math.max(120, Math.min(680, Number(config.height))) : 260,
    };
  }
  const x = Array.isArray(config.x) ? config.x : Array.isArray(config.labels) ? config.labels : [];
  let series = Array.isArray(config.series) ? config.series : [];
  if (!series.length && Array.isArray(config.values)) {
    series = [{ name: config.name || "Series 1", values: config.values }];
  }
  series = series.map((item, index) => ({
    name: String(item?.name || `Series ${index + 1}`),
    values: Array.isArray(item?.values) ? item.values : [],
    points: Array.isArray(item?.points) ? item.points : [],
    color: item?.color || paletteKey(index),
    connect: Boolean(item?.connect),
    closed: Boolean(item?.closed),
    dashed: Boolean(item?.dashed),
    fillOpacity: Number.isFinite(Number(item?.fill_opacity)) ? Number(item.fill_opacity) : null,
    radius: Number.isFinite(Number(item?.radius ?? item?.r)) ? Number(item?.radius ?? item?.r) : null,
    showDots: item?.show_dots !== false,
    showLabels: Boolean(item?.show_labels),
  }));
  if (!series.length) throw new Error("visualize 缺少 series");
  const minHeight = type === "sparkline" ? 80 : 140;
  const defaultHeight = type === "sparkline" ? 120 : 260;
  const height = Math.max(minHeight, Math.min(680, hasExplicitHeight ? Number(config.height) : defaultHeight));
  const equalAspect = config.aspect === "equal" || config.equal_aspect === true;
  return {
    ...config,
    type,
    x,
    series,
    shapes: Array.isArray(config.shapes) ? config.shapes : [],
    title: String(config.title || ""),
    subtitle: String(config.subtitle || ""),
    xLabel: String(config.x_label || ""),
    xUnit: String(config.x_unit || ""),
    yLabel: String(config.y_label || ""),
    yUnit: String(config.y_unit || ""),
    equalAspect,
    showLabels: Boolean(config.show_labels),
    pointRadius: Number.isFinite(Number(config.point_radius)) ? Number(config.point_radius) : null,
    hasExplicitHeight,
    height,
  };
}

export function extractPoints(item, labels = []) {
  if (item.points?.length) {
    return item.points.map((pt, idx) => {
      if (Array.isArray(pt)) {
        return { x: pt[0], y: pt[1], label: pt[2], showLabel: false, radius: null };
      }
      if (pt && typeof pt === "object") {
        return {
          x: pt.x ?? idx,
          y: pt.y,
          label: pt.label,
          showLabel: Boolean(pt.show_label),
          radius: Number.isFinite(Number(pt.r ?? pt.radius)) ? Number(pt.r ?? pt.radius) : null,
        };
      }
      return { x: idx, y: pt, label: undefined, showLabel: false, radius: null };
    });
  }
  if (item.values?.some((val) => val && typeof val === "object")) {
    return item.values.map((val, idx) => {
      const pt = val && typeof val === "object" ? val : null;
      return {
        x: pt?.x ?? labels[idx] ?? idx,
        y: pt?.y ?? val,
        label: pt?.label,
        showLabel: Boolean(pt?.show_label),
        radius: Number.isFinite(Number(pt?.r ?? pt?.radius)) ? Number(pt?.r ?? pt?.radius) : null,
      };
    });
  }
  return null;
}

export function computeNiceRange(values, { includeZero = false, tickCount = 5, padRatio = 0 } = {}) {
  const finite = values.map(Number).filter(Number.isFinite);
  if (!finite.length) return [0, 1, 0.25];
  const rawMin = finite.reduce((a, b) => Math.min(a, b));
  const rawMax = finite.reduce((a, b) => Math.max(a, b));
  let min = rawMin;
  let max = rawMax;
  if (includeZero) {
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  if (min === max) {
    const pad = Math.abs(min || 1) * 0.2;
    min -= pad;
    max += pad;
  } else if (padRatio > 0) {
    const pad = (max - min) * padRatio;
    min -= pad;
    max += pad;
    if (includeZero && rawMin >= 0) min = Math.max(0, min);
    if (includeZero && rawMax <= 0) max = Math.min(0, max);
  }
  const rawStep = (max - min) / Math.max(1, tickCount - 1);
  const power = 10 ** Math.floor(Math.log10(rawStep || Number.MIN_VALUE));
  const fraction = rawStep / power;
  const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  const step = niceFraction * power;
  const niceMin = Math.floor(min / step + 1e-9) * step;
  const niceMax = Math.ceil(max / step - 1e-9) * step;
  if (!Number.isFinite(step) || step <= 0 || !Number.isFinite(niceMax - niceMin)) return [0, 1, 0.25];
  const rounded = [cleanZero(niceMin), cleanZero(niceMax), cleanZero(step)];
  return rounded[1] > rounded[0] ? rounded : [min, max, max - min];
}

function collectShapeCoords(shapes) {
  const xs = [];
  const ys = [];
  for (const shape of shapes || []) {
    if (!shape || typeof shape !== "object") continue;
    for (const key of ["x", "x1", "x2", "cx"]) {
      if (Number.isFinite(Number(shape[key]))) xs.push(Number(shape[key]));
    }
    if (Number.isFinite(Number(shape.x)) && Number.isFinite(Number(shape.width ?? shape.w))) {
      xs.push(Number(shape.x) + Number(shape.width ?? shape.w));
    }
    for (const key of ["y", "y1", "y2", "cy"]) {
      if (Number.isFinite(Number(shape[key]))) ys.push(Number(shape[key]));
    }
    if (Number.isFinite(Number(shape.y)) && Number.isFinite(Number(shape.height ?? shape.h))) {
      ys.push(Number(shape.y) + Number(shape.height ?? shape.h));
    }
    if (Array.isArray(shape.points)) {
      for (const pt of shape.points) {
        const px = Array.isArray(pt) ? pt[0] : pt?.x;
        const py = Array.isArray(pt) ? pt[1] : pt?.y;
        if (Number.isFinite(Number(px))) xs.push(Number(px));
        if (Number.isFinite(Number(py))) ys.push(Number(py));
      }
    }
  }
  return { xs, ys };
}

export function analyzeCartesian(config, width) {
  const length = config.series.reduce((n, series) => Math.max(n, series.values.length, series.points.length), config.x.length);
  const labels = Array.from({ length }, (_, i) => config.x[i] ?? i + 1);
  const seriesPoints = config.series.map((item) => extractPoints(item, labels));
  const hasExplicitPoints = seriesPoints.some(Boolean);
  const shapeCoords = collectShapeCoords(config.shapes);

  const xs = [];
  const ys = [];
  config.series.forEach((item, sIdx) => {
    const pts = seriesPoints[sIdx];
    if (pts) {
      pts.forEach((pt, idx) => {
        const xv = typeof pt.x === "number" ? pt.x : Number(pt.x);
        if (Number.isFinite(xv)) xs.push(xv);
        else if (config.type === "scatter") xs.push(idx);
        const yv = Number(pt.y);
        if (Number.isFinite(yv)) ys.push(yv);
      });
    } else if (config.type === "scatter") {
      item.values.forEach((val, idx) => {
        const rawX = labels[idx];
        const xv = typeof rawX === "number" ? rawX : Number(rawX);
        if (Number.isFinite(xv)) xs.push(xv);
        const yv = Number(val);
        if (Number.isFinite(yv)) ys.push(yv);
      });
    } else {
      item.values.forEach((val) => {
        const yv = Number(val);
        if (Number.isFinite(yv)) ys.push(yv);
      });
    }
  });
  xs.push(...shapeCoords.xs);
  ys.push(...shapeCoords.ys);

  const numericX =
    (config.type === "scatter" && xs.length > 0) ||
    (["line", "area"].includes(config.type) && hasExplicitPoints && xs.length > 0);
  const tickCount = width < 480 ? 4 : 5;
  const padRatio = config.type === "scatter" ? 0.06 : 0;
  const includeZero = ["bar", "barh", "area"].includes(config.type);
  const yDomain = computeNiceRange(ys, { includeZero, tickCount, padRatio });
  const xDomain = numericX
    ? computeNiceRange(xs, { includeZero: false, tickCount, padRatio })
    : null;
  return { labels, seriesPoints, numericX, xDomain, yDomain };
}

export function computePlotBox({
  width,
  height,
  hasExplicitHeight,
  compact,
  hasXLabel,
  numericX,
  xDomain,
  yDomain,
  equalAspect,
  hasYLabel = false,
}) {
  const [min, max, step] = yDomain;
  const ticks = Math.min(100, Math.round(axisSpan(min, max) / step));
  const tickWidth = Math.max(0, ...Array.from({ length: ticks + 1 }, (_, i) => labelWidth(formatTick(max - i * step, step))));
  const margins = {
    left: Math.max(compact ? 42 : 56, tickWidth + (hasYLabel ? 34 : 14)),
    right: compact ? 14 : 22,
    top: 14,
    bottom: compact ? (hasXLabel ? 36 : 26) : (hasXLabel ? 42 : 30),
  };
  let svgHeight = height;
  const availW = Math.max(1, width - margins.left - margins.right);

  if (equalAspect && numericX && xDomain && yDomain) {
    const xSpan = axisSpan(xDomain[0], xDomain[1]);
    const ySpan = axisSpan(yDomain[0], yDomain[1]);
    if (!hasExplicitHeight) {
      const targetPlotW = Math.min(availW, 520);
      const targetPlotH = Math.max(180, Math.min(540, (targetPlotW * ySpan) / xSpan));
      svgHeight = Math.round(targetPlotH + margins.top + margins.bottom);
    }
    const availH = Math.max(1, svgHeight - margins.top - margins.bottom);
    const scale = Math.min(availW / xSpan, availH / ySpan);
    const plotW = xSpan * scale;
    const plotH = ySpan * scale;
    const left = margins.left + (availW - plotW) / 2;
    const top = margins.top + (availH - plotH) / 2;
    return { svgHeight, left, top, plotW, plotH, scale, margins };
  }

  const plotH = Math.max(1, svgHeight - margins.top - margins.bottom);
  return { svgHeight, left: margins.left, top: margins.top, plotW: availW, plotH, scale: null, margins };
}

function chartHeader(config) {
  if (!config.title && !config.subtitle) return null;
  const head = html("div", "agviz-head");
  if (config.title) head.appendChild(html("strong", "", config.title));
  if (config.subtitle) head.appendChild(html("span", "", config.subtitle));
  return head;
}

function renderLegendItems(items) {
  if (!items?.length) return null;
  const legend = html("div", "agviz-legend");
  items.forEach((item, index) => {
    const row = html("span", "agviz-legend-item");
    const dot = html("i", "");
    dot.style.background = color(item.color || paletteKey(index));
    row.append(dot, document.createTextNode(item.name));
    legend.appendChild(row);
  });
  return legend;
}

function chartLegend(config) {
  if (!config.series?.length || config.series.length <= 1 || ["pie", "donut", "barh", "svg", "pinout", "bitfield", "timing"].includes(config.type)) {
    return null;
  }
  return renderLegendItems(config.series);
}

async function copyPlainText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("copy failed");
}

function downloadSvgMarkup(svgText, title) {
  const safeBase = String(title || "kdock-diagram")
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "kdock-diagram";
  const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${safeBase}.svg`;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function makeToolButton(label, title, className = "") {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className ? `agviz-btn ${className}` : "agviz-btn";
  btn.textContent = label;
  btn.title = title;
  btn.setAttribute("aria-label", title);
  return btn;
}

function buildToolbar(mount, { config, stage, svgEl, sourceCode }) {
  if (config.type === "sparkline" || !svgEl) return null;
  const en = isEnglish();
  const tools = html("div", "agviz-tools");
  const baseMaxHeight = svgEl.style.maxHeight || "";
  const naturalWidth = Number(svgEl.getAttribute("viewBox")?.split(/[, ]+/)[2]) || 0;
  const hardware = ["pinout", "bitfield", "timing"].includes(config.type);
  stage.style.overflow = "auto";
  stage.style.maxHeight = hardware ? `min(${config.hasExplicitHeight ? config.height : 780}px, 70vh)` : "75vh";
  stage.tabIndex = 0;
  stage.setAttribute("aria-label", config.title || (en ? "Chart" : "图表"));

  let fitActive = false;
  const applyFit = (on) => {
    fitActive = Boolean(on);
    stage.classList.toggle("is-fit", fitActive);
    fitBtn.classList.toggle("active", fitActive);
    fitBtn.setAttribute("aria-pressed", String(fitActive));
    if (fitActive) {
      stage.classList.remove("is-zoomed");
      stage.scrollLeft = stage.scrollTop = 0;
    }
  };

  const applyZoom = (nextScale) => {
    const clamped = Math.max(ZOOM_STEPS[0], Math.min(ZOOM_STEPS[ZOOM_STEPS.length - 1], nextScale));
    if (fitActive) applyFit(false);
    zoomCache.set(mount, clamped);
    resetBtn.textContent = `${Math.round(clamped * 100)}%`;
    svgEl.style.width = `${Math.round(clamped * 100)}%`;
    svgEl.style.maxHeight = clamped === 1 && !hardware ? baseMaxHeight : "none";
    svgEl.style.minWidth = `${Math.round((hardware ? naturalWidth : 280) * clamped)}px`;
    if (config.type === "pinout") svgEl.style.maxWidth = Math.round(Math.max(720, naturalWidth) * clamped) + "px";
    stage.classList.toggle("is-zoomed", clamped !== 1);
    outBtn.disabled = clamped === ZOOM_STEPS[0];
    inBtn.disabled = clamped === ZOOM_STEPS.at(-1);
    if (clamped === 1) stage.scrollLeft = stage.scrollTop = 0;
  };

  const fitBtn = makeToolButton(en ? "Fit" : "适配", en ? "Fit entire diagram in view" : "适配整图到当前视野", "agviz-btn-fit");
  fitBtn.setAttribute("aria-pressed", "false");
  const outBtn = makeToolButton("−", en ? "Zoom out" : "缩小", "agviz-btn-icon");
  const resetBtn = makeToolButton("100%", en ? "Reset zoom" : "重置缩放", "agviz-btn-zoom");
  const inBtn = makeToolButton("+", en ? "Zoom in" : "放大", "agviz-btn-icon");

  fitBtn.onclick = () => {
    if (fitActive) applyZoom(1);
    else applyFit(true);
  };
  outBtn.onclick = () => {
    const cur = zoomCache.get(mount) ?? 1;
    const prev = [...ZOOM_STEPS].reverse().find((s) => s < cur - 1e-3) ?? ZOOM_STEPS[0];
    applyZoom(prev);
  };
  resetBtn.onclick = () => applyZoom(1);
  inBtn.onclick = () => {
    const cur = zoomCache.get(mount) ?? 1;
    const next = ZOOM_STEPS.find((s) => s > cur + 1e-3) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
    applyZoom(next);
  };
  tools.append(outBtn, resetBtn, inBtn, fitBtn);

  if (sourceCode) {
    let showingSource = false;
    const codeBtn = makeToolButton(en ? "Code" : "源码", en ? "Toggle SVG source" : "切换 SVG 源码");
    codeBtn.onclick = () => {
      showingSource = !showingSource;
      sourceCode.hidden = !showingSource;
      stage.hidden = showingSource;
      codeBtn.classList.toggle("active", showingSource);
      codeBtn.textContent = showingSource ? (en ? "View" : "图形") : (en ? "Code" : "源码");
    };
    tools.appendChild(codeBtn);
  }

  let copyTimer = 0;
  const copyBtn = makeToolButton(en ? "Copy" : "复制", en ? "Copy SVG" : "复制 SVG");
  copyBtn.onclick = async () => {
    clearTimeout(copyTimer);
    try {
      await copyPlainText(serializeSvgForExport(svgEl));
      copyBtn.classList.remove("failed");
      copyBtn.classList.add("copied");
      copyBtn.textContent = isEnglish() ? "Copied" : "已复制";
    } catch (_) {
      copyBtn.classList.remove("copied");
      copyBtn.classList.add("failed");
      copyBtn.textContent = isEnglish() ? "Failed" : "失败";
    }
    copyTimer = setTimeout(() => {
      if (!copyBtn.isConnected) return;
      copyBtn.classList.remove("copied", "failed");
      copyBtn.textContent = isEnglish() ? "Copy" : "复制";
    }, 1200);
  };

  const saveBtn = makeToolButton("SVG", en ? "Export SVG" : "导出 SVG");
  saveBtn.onclick = () => downloadSvgMarkup(serializeSvgForExport(svgEl), config.title || config.type);

  tools.append(copyBtn, saveBtn);
  const actions = ["PNG", "PDF"];
  if (!mount.closest?.(".ag-paper")) actions.push(en ? "Edit" : "编辑");
  for (const label of actions) {
    const b=makeToolButton(label,label);
    b.onclick=async()=>{
      const {diagramAction}=await import("./agent-artifacts.js");
      await diagramAction(label,mount.dataset.session,config,svgEl);
    };
    tools.append(b);
  }
  if (typeof workbenchOpener === "function" && !mount.closest?.(".agentpane") && !mount.closest?.(".ag-paper")) {
    const wbBtn = makeToolButton(en ? "Workbench" : "工作台", en ? "Open in right workbench tab" : "在右侧工作台标签页打开");
    wbBtn.classList.add("agviz-wb-btn");
    wbBtn.onclick = () => {
      const raw = mount.dataset.viz ? decodeURIComponent(mount.dataset.viz) : JSON.stringify(config);
      void Promise.resolve(workbenchOpener({
        title: config.title || config.type || "",
        raw,
        sessionId: mount.dataset.session || "",
      })).catch(() => {});
    };
    tools.append(wbBtn);
  }
  applyZoom(zoomCache.get(mount) ?? 1);
  return tools;
}

function axes(svg, config, box, { yDomain, xDomain, labels, bandAxis }) {
  const { left, top, plotW, plotH, svgHeight } = box;
  const [yMin, yMax, yStep] = yDomain;
  const yIntervals = Math.min(100, Math.max(1, Math.round(axisSpan(yMin, yMax) / yStep)));
  const yStride = Math.max(1, Math.ceil(16 * yIntervals / plotH));
  for (let i = 0; i <= yIntervals; i++) {
    const y = top + (plotH * i) / yIntervals;
    const value = i === yIntervals ? yMin : yMax - yStep * i;
    svg.appendChild(el("line", {
      x1: left, x2: left + plotW, y1: y, y2: y, class: "agviz-grid",
    }));
    if (i % yStride || (i > 0 && plotH < 15)) continue;
    svg.appendChild(el("text", {
      x: left - 7, y: y + 3.5, "text-anchor": "end", class: "agviz-tick agviz-ytick",
    }, formatTick(value, yStep)));
  }

  const ticks = [];
  if (xDomain) {
    const [xMin, xMax, xStep] = xDomain;
    const xIntervals = Math.min(100, Math.max(1, Math.round(axisSpan(xMin, xMax) / xStep)));
    for (let i = 0; i <= xIntervals; i++) {
      const x = left + (plotW * i) / xIntervals;
      const value = i === xIntervals ? xMax : xMin + xStep * i;
      svg.appendChild(el("line", {
        x1: x, x2: x, y1: top, y2: top + plotH, class: "agviz-grid",
      }));
      ticks.push({ x, label: formatTick(value, xStep) });
    }
  } else if (labels.length) {
    const stride = Math.max(1, Math.floor(labels.length / Math.max(2, plotW / 15)));
    labels.forEach((label, i) => {
      if (i % stride && i !== labels.length - 1) return;
      const x = bandAxis ? left + (plotW / labels.length) * (i + 0.5) : xAt(i, labels.length, box);
      ticks.push({ x, label: String(label) });
    });
  }
  const svgWidth = Number(svg.getAttribute("width"));
  for (const { x, text, label } of layoutTicks(ticks, Math.max(5, left - 24), Math.min(svgWidth - 5, left + plotW + 22))) {
    svg.appendChild(el("text", {
      x, y: top + plotH + 17, "text-anchor": "middle", class: "agviz-tick agviz-xtick", "data-viz-tip": label,
    }, text));
  }

  svg.appendChild(el("line", {
    x1: left, x2: left, y1: top, y2: top + plotH, class: "agviz-axis",
  }));
  svg.appendChild(el("line", {
    x1: left, x2: left + plotW, y1: top + plotH, y2: top + plotH, class: "agviz-axis",
  }));

  if (config.yLabel) {
    const yLabelX = 13;
    const title = `${config.yLabel}${config.yUnit ? ` (${config.yUnit})` : ""}`;
    const yMid = top + plotH / 2;
    svg.appendChild(el("text", {
      x: yLabelX, y: yMid, "text-anchor": "middle",
      transform: `rotate(-90 ${yLabelX} ${yMid})`, class: "agviz-label", "data-viz-tip": title,
    }, fitLabel(title, svgHeight - 2 * Math.abs(svgHeight / 2 - yMid) - 8)));
  }
  if (config.xLabel) {
    const title = `${config.xLabel}${config.xUnit ? ` (${config.xUnit})` : ""}`;
    svg.appendChild(el("text", {
      x: left + plotW / 2, y: Math.min(svgHeight - 5, top + plotH + 34),
      "text-anchor": "middle", class: "agviz-label", "data-viz-tip": title,
    }, fitLabel(title, plotW)));
  }
  return { left, top, plotW, plotH };
}

function xAt(index, count, area) {
  return count <= 1 ? area.left + area.plotW / 2 : area.left + (area.plotW * index) / (count - 1);
}

function xValAt(value, xMin, xMax, area) {
  return area.left + ((number(value) - xMin) / axisSpan(xMin, xMax)) * area.plotW;
}

function yAt(value, min, max, area) {
  return area.top + area.plotH - ((number(value) - min) / axisSpan(min, max)) * area.plotH;
}

function linePath(coords, area, close = false) {
  const parts = coords.map(([x, y]) => `${x},${y}`);
  if (!parts.length) return "";
  if (!close) return `M${parts.join("L")}`;
  const baseline = area.top + area.plotH;
  return `M${coords[0][0]},${baseline}L${parts.join("L")}L${coords[coords.length - 1][0]},${baseline}Z`;
}

function drawShapes(svg, shapes, area, xDomain, yDomain) {
  if (!shapes?.length || !xDomain) return;
  const [xMin, xMax] = xDomain;
  const [yMin, yMax] = yDomain;
  for (const shape of shapes) {
    if (!shape || typeof shape !== "object") continue;
    const stroke = shape.stroke ? color(shape.stroke) : color("--muted-foreground");
    const fill = shape.fill ? color(shape.fill) : "none";
    const dash = shape.dashed ? "5 4" : undefined;
    const strokeWidth = Number(shape.stroke_width) || 1.3;
    const fillOpacity = Number.isFinite(Number(shape.fill_opacity)) ? Number(shape.fill_opacity) : (shape.fill ? 0.12 : undefined);
    if (shape.type === "rect") {
      const x1 = xValAt(shape.x, xMin, xMax, area);
      const x2 = xValAt(Number(shape.x) + Number(shape.width ?? shape.w ?? 0), xMin, xMax, area);
      const y1 = yAt(shape.y, yMin, yMax, area);
      const y2 = yAt(Number(shape.y) + Number(shape.height ?? shape.h ?? 0), yMin, yMax, area);
      svg.appendChild(el("rect", {
        x: Math.min(x1, x2), y: Math.min(y1, y2),
        width: Math.abs(x2 - x1), height: Math.abs(y2 - y1),
        rx: Number(shape.rx) || 0,
        fill, "fill-opacity": fillOpacity, stroke, "stroke-width": strokeWidth,
        "stroke-dasharray": dash, class: "agviz-shape",
      }));
    } else if (shape.type === "line") {
      svg.appendChild(el("line", {
        x1: xValAt(shape.x1, xMin, xMax, area), y1: yAt(shape.y1, yMin, yMax, area),
        x2: xValAt(shape.x2, xMin, xMax, area), y2: yAt(shape.y2, yMin, yMax, area),
        stroke, "stroke-width": strokeWidth, "stroke-dasharray": dash, class: "agviz-shape",
      }));
    } else if (shape.type === "circle") {
      const cx = xValAt(shape.cx ?? shape.x, xMin, xMax, area);
      const cy = yAt(shape.cy ?? shape.y, yMin, yMax, area);
      const rx = Math.abs(xValAt(Number(shape.cx ?? shape.x) + Number(shape.r || 0), xMin, xMax, area) - cx);
      const ry = Math.abs(yAt(Number(shape.cy ?? shape.y) + Number(shape.r || 0), yMin, yMax, area) - cy);
      svg.appendChild(el("ellipse", {
        cx, cy, rx: Math.max(1, rx), ry: Math.max(1, ry),
        fill, "fill-opacity": fillOpacity, stroke, "stroke-width": strokeWidth,
        "stroke-dasharray": dash, class: "agviz-shape",
      }));
    } else if (shape.type === "polygon" && Array.isArray(shape.points) && shape.points.length >= 2) {
      const pts = shape.points
        .map((pt) => {
          const px = Array.isArray(pt) ? pt[0] : pt?.x;
          const py = Array.isArray(pt) ? pt[1] : pt?.y;
          return `${xValAt(px, xMin, xMax, area)},${yAt(py, yMin, yMax, area)}`;
        })
        .join(" ");
      svg.appendChild(el("polygon", {
        points: pts, fill, "fill-opacity": fillOpacity,
        stroke, "stroke-width": strokeWidth, "stroke-dasharray": dash, class: "agviz-shape",
      }));
    } else if (shape.type === "text" && shape.text) {
      svg.appendChild(el("text", {
        x: xValAt(shape.x, xMin, xMax, area), y: yAt(shape.y, yMin, yMax, area),
        "text-anchor": shape.anchor || "middle", fill: shape.color ? color(shape.color) : stroke,
        class: "agviz-pt-label",
      }, String(shape.text)));
    }
  }
}

function computeAutoPointRadius(allMappedSeries, config) {
  if (config.pointRadius != null) return Math.max(1.2, Math.min(10, config.pointRadius));
  const total = allMappedSeries.reduce((sum, pts) => sum + pts.length, 0);
  if (total <= 40) return 3.5;
  let minDist = Infinity;
  for (const pts of allMappedSeries) {
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i].px - pts[i - 1].px;
      const dy = pts[i].py - pts[i - 1].py;
      const d = Math.hypot(dx, dy);
      if (d > 0.1 && d < minDist) minDist = d;
    }
  }
  if (!Number.isFinite(minDist)) return 3.0;
  return Math.max(1.8, Math.min(3.5, minDist * 0.38));
}

function drawCartesian(config, width) {
  const { labels, seriesPoints, numericX, xDomain, yDomain } = analyzeCartesian(config, width);
  const [min, max] = yDomain;
  const compact = width < 480;
  const box = config.type === "sparkline"
    ? {
        svgHeight: config.height,
        left: 8,
        top: 8,
        plotW: Math.max(1, width - 16),
        plotH: Math.max(1, config.height - 16),
      }
    : computePlotBox({
        width,
        height: config.height,
        hasExplicitHeight: config.hasExplicitHeight,
        compact,
        hasXLabel: Boolean(config.xLabel),
        hasYLabel: Boolean(config.yLabel),
        numericX,
        xDomain,
        yDomain,
        equalAspect: config.equalAspect,
      });
  const height = box.svgHeight;
  const svg = el("svg", {
    viewBox: `0 0 ${width} ${height}`, width, height,
    role: "img", "aria-label": config.title || "Visualization",
  });
  svg.appendChild(el("title", {}, config.title || "Visualization"));
  const area = config.type === "sparkline"
    ? { left: box.left, top: box.top, plotW: box.plotW, plotH: box.plotH }
    : axes(svg, config, box, {
        yDomain,
        xDomain,
        labels,
        bandAxis: config.type === "bar",
      });

  drawShapes(svg, config.shapes, area, xDomain, yDomain);

  const count = Math.max(1, labels.length);
  const zeroY = yAt(Math.max(min, Math.min(max, 0)), min, max, area);

  if (config.type === "scatter") {
    const mappedSeries = config.series.map((item, sIdx) => {
      const pts = seriesPoints[sIdx]
        || item.values.map((val, idx) => ({ x: labels[idx] ?? idx, y: val, label: undefined, showLabel: false, radius: null }));
      return pts.map((pt, idx) => {
        const xv = typeof pt.x === "number" ? pt.x : Number(pt.x);
        const px = xDomain && Number.isFinite(xv)
          ? xValAt(xv, xDomain[0], xDomain[1], area)
          : xAt(idx, pts.length, area);
        const py = yAt(pt.y, min, max, area);
        return { ...pt, px, py };
      });
    });
    const autoRadius = computeAutoPointRadius(mappedSeries, config);
    const placed = [];
    config.series.forEach((item, seriesIndex) => {
      const stroke = color(item.color);
      const pts = mappedSeries[seriesIndex];
      if ((item.connect || item.closed) && pts.length >= 2) {
        const d = `M${pts.map((p) => `${p.px},${p.py}`).join("L")}${item.closed ? "Z" : ""}`;
        svg.appendChild(el("path", {
          d,
          fill: item.closed && item.fillOpacity != null ? stroke : "none",
          "fill-opacity": item.closed && item.fillOpacity != null ? item.fillOpacity : undefined,
          stroke,
          "stroke-width": 1.6,
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
          "stroke-dasharray": item.dashed ? "5 4" : undefined,
          class: "agviz-line",
        }));
      }
      if (item.showDots) {
        pts.forEach((pt) => {
          const r = Math.max(1, Math.min(12, pt.radius ?? item.radius ?? autoRadius));
          const tipX = pt.label != null ? pt.label : `${formatNumber(pt.x)}${config.xUnit}`;
          const tip = `${item.name} (${tipX}, ${formatNumber(pt.y)}${config.yUnit})`;
          const dot = el("circle", {
            cx: pt.px, cy: pt.py, r, fill: stroke,
            class: "agviz-mark", "data-viz-tip": tip,
          });
          dot.appendChild(el("title", {}, tip));
          svg.appendChild(dot);
          if ((config.showLabels || item.showLabels || pt.showLabel) && pt.label != null) {
            const leftRoom = pt.px - area.left - r - 5;
            const rightRoom = area.left + area.plotW - pt.px - r - 5;
            const label = fitLabel(pt.label, Math.min(125, Math.max(leftRoom, rightRoom)), 10);
            const w = labelWidth(label, 10);
            for (const x of [pt.px + r + 4, pt.px - r - 4 - w]) {
              if (!label || x < area.left || x + w > area.left + area.plotW) continue;
              if (placed.some(p => Math.abs(p.y - pt.py) < 13 && x < p.end + 4 && p.x < x + w + 4)) continue;
              placed.push({ x, y: pt.py, end: x + w });
              svg.appendChild(el("text", {
                x, y: pt.py + 3, class: "agviz-pt-label", "font-size": 9.5,
              }, label));
              break;
            }
          }
        });
      }
    });
    return svg;
  }

  config.series.forEach((item, seriesIndex) => {
    const stroke = color(item.color);
    if (config.type === "bar") {
      const groupW = area.plotW / Math.max(1, labels.length);
      const barW = (groupW * 0.72) / config.series.length;
      item.values.forEach((value, index) => {
        const x = area.left + groupW * index + groupW * 0.14 + barW * seriesIndex;
        const y = yAt(value, min, max, area);
        const topY = Math.min(y, zeroY);
        const barH = Math.max(0, Math.abs(zeroY - y));
        const tip = `${labels[index]} · ${item.name}: ${formatNumber(value)}${config.yUnit}`;
        const bar = el("rect", {
          x, y: topY, width: barW, height: barH,
          rx: 2, fill: stroke, class: "agviz-mark", "data-viz-tip": tip,
        });
        bar.appendChild(el("title", {}, tip));
        svg.appendChild(bar);
      });
    } else {
      const pts = seriesPoints[seriesIndex];
      const coords = pts
        ? pts.map((pt, i) => [
            xDomain && Number.isFinite(Number(pt.x)) ? xValAt(pt.x, xDomain[0], xDomain[1], area) : xAt(i, count, area),
            yAt(pt.y, min, max, area),
          ])
        : item.values.map((value, index) => [xAt(index, count, area), yAt(value, min, max, area)]);
      const describe = (i) => {
        const pt = pts?.[i];
        const x = pt ? pt.label ?? String(pt.x) + config.xUnit : String(labels[i]) + config.xUnit;
        return `${x} · ${item.name}: ${pt ? pt.y : item.values[i]}${config.yUnit}`;
      };
      const data = lineSamples.get(svg) || [];
      data.push({ samples: indexSamples(coords), stroke, describe, area });
      lineSamples.set(svg, data);
      if (config.type === "area") {
        svg.appendChild(el("path", {
          d: linePath(coords, area, true),
          fill: stroke, opacity: 0.14, class: "agviz-area",
        }));
      }
      svg.appendChild(el("path", {
        d: linePath(coords, area, false),
        fill: "none", stroke, "stroke-width": 2, "stroke-linejoin": "round",
        "stroke-linecap": "round",
        "stroke-dasharray": item.dashed ? "5 4" : undefined,
        class: "agviz-line",
      }));
      if (config.type !== "sparkline" && item.showDots && coords.length <= 24) {
        coords.forEach(([cx, cy], index) => {
          const tip = describe(index);
          const dot = el("circle", {
            cx, cy, r: 3.2, fill: stroke, class: "agviz-mark", "data-viz-tip": tip,
          });
          dot.appendChild(el("title", {}, tip));
          svg.appendChild(dot);
        });
      }
    }
  });
  return svg;
}

function drawHorizontalBars(config, width) {
  const values = config.series[0].values;
  const labels = values.map((_, index) => config.x[index] ?? index + 1);
  const height = Math.max(config.height, labels.length * 30 + 24);
  const left = Math.min(150, Math.max(72, width * 0.28));
  const right = values.reduce((r, v) => Math.max(r, Math.min(width * 0.35, labelWidth(formatNumber(v) + config.yUnit) + 12)), 52);
  const plotW = Math.max(20, width - left - right);
  const nums = values.map(number);
  const minVal = Math.min(0, ...nums);
  const maxVal = Math.max(0, ...nums);
  const span = axisSpan(minVal, maxVal);
  const zeroX = left + ((0 - minVal) / span) * plotW;
  const svg = el("svg", {
    viewBox: `0 0 ${width} ${height}`, width, height,
    role: "img", "aria-label": config.title || "Ranking",
  });
  svg.appendChild(el("title", {}, config.title || "Ranking"));
  if (minVal < 0) {
    svg.appendChild(el("line", {
      x1: zeroX, x2: zeroX, y1: 8, y2: height - 8, class: "agviz-axis",
    }));
  }
  values.forEach((value, index) => {
    const n = number(value);
    const y = 12 + index * 30;
    const endX = left + ((n - minVal) / span) * plotW;
    const bx = Math.min(zeroX, endX);
    const barW = Math.abs(endX - zeroX);
    const labelText = String(labels[index] ?? index + 1);
    const tip = `${labelText}: ${formatNumber(value)}${config.yUnit}`;
    svg.appendChild(el("text", {
      x: left - 8, y: y + 15, "text-anchor": "end", class: "agviz-tick", "data-viz-tip": tip,
    }, fitLabel(labelText, left - 14)));
    const rect = el("rect", {
      x: bx, y, width: Math.max(0, barW), height: 20, rx: 4,
      fill: color(config.series[0].color), class: "agviz-mark", "data-viz-tip": tip,
    });
    rect.appendChild(el("title", {}, tip));
    svg.appendChild(rect);
    svg.appendChild(el("text", {
      x: Math.max(zeroX, endX) + 6, y: y + 14, class: "agviz-value", "data-viz-tip": tip,
    }, fitLabel(formatNumber(value) + config.yUnit, right - 10)));
  });
  return svg;
}

function arcPath(cx, cy, radius, inner, start, end) {
  const sweep = end - start;
  if (sweep >= Math.PI * 2 - 1e-4) {
    // Full-circle SVG arc: split into two 180° semicircles so start != end.
    const outer = `M${cx},${cy - radius}A${radius},${radius} 0 1 1 ${cx},${cy + radius}A${radius},${radius} 0 1 1 ${cx},${cy - radius}Z`;
    if (inner <= 0) return outer;
    const hole = `M${cx},${cy - inner}A${inner},${inner} 0 1 0 ${cx},${cy + inner}A${inner},${inner} 0 1 0 ${cx},${cy - inner}Z`;
    return `${outer}${hole}`;
  }
  const p = (r, a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  const a0 = start - Math.PI / 2;
  const a1 = end - Math.PI / 2;
  const large = sweep > Math.PI ? 1 : 0;
  const [x0, y0] = p(radius, a0);
  const [x1, y1] = p(radius, a1);
  if (inner <= 0) {
    return `M${cx},${cy}L${x0},${y0}A${radius},${radius} 0 ${large} 1 ${x1},${y1}Z`;
  }
  const [ix1, iy1] = p(inner, a1);
  const [ix0, iy0] = p(inner, a0);
  return [
    `M${x0},${y0}A${radius},${radius} 0 ${large} 1 ${x1},${y1}`,
    `L${ix1},${iy1}A${inner},${inner} 0 ${large} 0 ${ix0},${iy0}Z`,
  ].join("");
}

function drawPie(config, width) {
  const values = config.series[0].values.map((value) => Math.max(0, number(value)));
  const total = values.reduce((sum, value) => sum + value, 0) || 1;
  const height = config.height;
  const svg = el("svg", {
    viewBox: `0 0 ${width} ${height}`, width, height,
    role: "img", "aria-label": config.title || "Proportion",
  });
  svg.appendChild(el("title", {}, config.title || "Proportion"));
  const radius = Math.min(width * 0.25, height * 0.42);
  const inner = config.type === "donut" ? radius * 0.58 : 0;
  const cx = width < 480 ? width / 2 : Math.min(width * 0.32, 240);
  const cy = height / 2;
  let start = 0;
  values.forEach((value, index) => {
    const end = start + (value / total) * Math.PI * 2;
    const pct = total > 0 ? `${((value / total) * 100).toFixed(1)}%` : "0%";
    const tip = `${config.x[index] ?? index + 1}: ${formatNumber(value)}${config.yUnit} (${pct})`;
    const slice = el("path", {
      d: arcPath(cx, cy, radius, inner, start, end),
      fill: color(paletteKey(index)),
      class: "agviz-mark",
      "data-viz-tip": tip,
    });
    slice.appendChild(el("title", {}, tip));
    svg.appendChild(slice);
    start = end;
  });
  return svg;
}

function pieLegend(config) {
  const legend = html("div", "agviz-legend agviz-pie-legend");
  config.series[0].values.forEach((value, index) => {
    const row = html("span", "agviz-legend-item");
    const dot = html("i", "");
    dot.style.background = color(paletteKey(index));
    row.append(dot, document.createTextNode(`${config.x[index] ?? index + 1}  ${formatNumber(value)}`));
    legend.appendChild(row);
  });
  return legend;
}

// Clip in viewport coordinates first. CSS zoom scales DOMRects, while left
// and top are expressed in the canvas's unscaled padding-box coordinates.
function positionPinTip(canvas, stage, svg, tip, event) {
  const rect = canvas.getBoundingClientRect();
  const scale = rect.width / (canvas.offsetWidth || rect.width) || 1;
  const box = stage.getBoundingClientRect();
  let left = Math.max(0, rect.left, box.left);
  let top = Math.max(0, rect.top, box.top);
  let right = Math.min(globalThis.innerWidth ?? Infinity, rect.right, box.right);
  let bottom = Math.min(globalThis.innerHeight ?? Infinity, rect.bottom, box.bottom);
  for (let node = stage; node; node = node.parentElement) {
    if (!node.parentElement) break;
    const style = getComputedStyle(node);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const clip = node.getBoundingClientRect();
    const zoom = clip.width / (node.offsetWidth || clip.width) || scale;
    const x = clip.left + node.clientLeft * zoom;
    const y = clip.top + node.clientTop * zoom;
    if (style.overflowX !== "visible") {
      left = Math.max(left, x);
      right = Math.min(right, x + node.clientWidth * zoom);
    }
    if (style.overflowY !== "visible") {
      top = Math.max(top, y);
      bottom = Math.min(bottom, y + node.clientHeight * zoom);
    }
  }
  const gap = 6 * scale;
  left += gap; top += gap; right -= gap; bottom -= gap;
  if (right <= left || bottom <= top) return false;

  const body = svg.querySelector?.(".agviz-ic-shell")?.getBoundingClientRect();
  const innerWidth = body ? Math.min(body.right, right) - Math.max(body.left, left) - 4 * gap : 0;
  const available = Math.min(right - left, innerWidth >= 156 * scale ? innerWidth : Infinity);
  tip.style.maxWidth = Math.min(320, Math.floor(available / scale)) + "px";
  tip.style.maxHeight = Math.floor((bottom - top) / scale) + "px";
  tip.style.overflow = "hidden";
  const w = tip.offsetWidth * scale;
  const h = tip.offsetHeight * scale;
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
  // Prefer the visible chip interior to keep the perimeter pins readable.
  const center = body ? (body.left + body.right) / 2 : (left + right) / 2;
  let x = clamp(center - w / 2, left, right - w);
  const upper = body ? Math.max(top, body.top + gap * 3) : top;
  const lower = body ? Math.min(bottom, body.bottom - gap * 3) : bottom;
  const inside = lower - upper >= h;
  const y0 = inside ? upper : top;
  const y1 = (inside ? lower : bottom) - h;
  let y = event.clientY < (y0 + y1 + h) / 2 ? y1 : y0;
  if (event.clientY > y - gap && event.clientY < y + h + gap) {
    x = event.clientX < (left + right) / 2 ? right - w : left;
  }
  tip.style.left = ((x - rect.left) / scale - (canvas.clientLeft || 0)) + "px";
  tip.style.top = ((y - rect.top) / scale - (canvas.clientTop || 0)) + "px";
  return true;
}

function bindTooltip(canvas, stage, svg) {
  const tip = html("div", "agviz-tip");
  tip.hidden = true;
  tip.setAttribute("role", "tooltip");
  Object.assign(tip.style, {
    whiteSpace: "normal", overflowWrap: "anywhere", maxWidth: "min(320px, 95%)", boxSizing: "border-box",
  });
  const pinout = svg.matches(".agviz-pinout");
  canvas.appendChild(tip);
  // Nested SVG titles trigger an additional native tooltip. Recreate them
  // only in the export clone, retaining the accessible name on screen.
  for (const title of svg.querySelectorAll("title")) {
    const owner = title.parentNode;
    if (owner && !owner.getAttribute("aria-label")) owner.setAttribute("aria-label", title.textContent);
    title.remove();
  }
  const overlay = el("g", { "data-agviz-overlay": "", "pointer-events": "none", "aria-hidden": "true" });
  const groups = new Map();
  for (const mark of svg.querySelectorAll("[data-viz-tip]")) {
    const key = mark.getAttribute("data-viz-tip");
    if (!mark.getAttribute("aria-label")) mark.setAttribute("aria-label", key);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(mark);
  }
  const clear = () => {
    if (pinout) document.removeEventListener?.("scroll", clear, true);
    tip.hidden = true;
    overlay.remove();
  };
  const foreground = color("--foreground");
  const outline = (node, matrix) => {
    const box = node.getBoundingClientRect();
    const start = new DOMPoint(box.left, box.top).matrixTransform(matrix);
    const end = new DOMPoint(box.right, box.bottom).matrixTransform(matrix);
    overlay.appendChild(el("rect", {
      x: start.x - 2, y: start.y - 2, width: end.x - start.x + 4, height: end.y - start.y + 4,
      rx: 3, stroke: foreground, "stroke-width": 1.4, fill: foreground, "fill-opacity": 0.09,
      "vector-effect": "non-scaling-stroke",
    }));
  };
  const inspect = (event) => {
    const target = event.target?.closest?.("[data-viz-tip]");
    if (!svg.contains(event.target) || (!target && !lineSamples.has(svg))) return clear();
    const matrix = svg.getScreenCTM()?.inverse();
    if (!matrix || !Number.isFinite(matrix.a)) return clear();
    const { x, y } = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix);
    const lines = lineSamples.get(svg);
    let text = target?.getAttribute("data-viz-tip");
    overlay.replaceChildren();
    if (text) {
      // Pin labels and their pads share a description and highlight together.
      const marks = groups.get(text);
      for (const node of marks?.length <= 4 ? marks : [target]) outline(node, matrix);
    } else if (lines) {
      const { left, top, plotW, plotH } = lines[0].area;
      if (x < left || x > left + plotW || y < top || y > top + plotH) return clear();
      let hit;
      for (const series of lines) {
        const point = nearestSample(series.samples, x, y);
        if (!point) continue;
        const distance = Math.hypot(point.x - x, point.y - y);
        if (!hit || hit.distance > distance) hit = { series, point, distance };
      }
      if (!hit) return clear();
      const { series, point } = hit;
      text = series.describe(point.index);
      overlay.append(
        el("line", { x1: point.x, x2: point.x, y1: top, y2: top + plotH, stroke: foreground, "stroke-opacity": 0.45, "stroke-dasharray": "3 3" }),
        el("circle", { cx: point.x, cy: point.y, r: 4.5, stroke: foreground, "stroke-width": 1.5, fill: series.stroke }),
      );
    }
    if (!text) return clear();
    svg.appendChild(overlay);
    tip.textContent = text;
    tip.hidden = false;
    if (pinout) {
      if (!positionPinTip(canvas, stage, svg, tip, event)) return clear();
      document.addEventListener?.("scroll", clear, { capture: true, once: true });
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const dx = event.clientX - rect.left;
    const dy = event.clientY - rect.top;
    const tx = dx + tip.offsetWidth + 12 <= rect.width ? dx + 10 : dx - tip.offsetWidth - 10;
    const ty = dy >= tip.offsetHeight + 10 ? dy - tip.offsetHeight - 8 : dy + 12;
    tip.style.left = Math.max(3, Math.min(tx, rect.width - tip.offsetWidth - 3)) + "px";
    tip.style.top = Math.max(3, Math.min(ty, rect.height - tip.offsetHeight - 3)) + "px";
  };
  stage.addEventListener("pointermove", inspect);
  stage.addEventListener("pointerdown", inspect);
  for (const type of ["scroll", "pointerleave", "pointercancel"]) stage.addEventListener(type, clear);
  stage.addEventListener("keydown", event => { if (event.key === "Escape") clear(); });
}

export function renderVisualization(mount, configOverride) {
  if (!mount) return;
  let config;
  try {
    const raw = configOverride ?? decodeURIComponent(mount.dataset.viz || "");
    config = normalize(typeof raw === "string" ? parseVisualizePayload(raw) : raw);
  } catch (error) {
    mount.innerHTML = "";
    mount.classList.add("agviz");
    const errNode = html("div", "agviz-error", error?.message || String(error));
    errNode.setAttribute("role", "alert");
    mount.appendChild(errNode);
    return;
  }
  const width = Math.max(300, Math.min(3840, Math.round(mount.clientWidth || 720)));
  let svgEl = null;
  let sanitizedMarkup = "";
  let extraLegend = null;
  try {
    if (config.type === "svg") {
      const result = sanitizeSvgToElement(config.svg, {
        title: config.title || "SVG Diagram",
        maxHeight: config.hasExplicitHeight ? config.height : 640,
      });
      svgEl = result.svg;
      // Respect author colours, including inherited fills and gradient references.
      for (const text of svgEl.querySelectorAll("text")) {
        let node = text;
        while (node && !node.hasAttribute("fill") && !node.style?.fill) node = node.parentElement;
        if (!node) text.setAttribute("fill", "currentColor");
      }
      sanitizedMarkup = new XMLSerializer().serializeToString(svgEl);
      // Only surface inert text from titles that survived SVG sanitization.
      for (const title of svgEl.querySelectorAll("title")) {
        if (title.parentNode !== svgEl && title.textContent.trim()) {
          title.parentNode.setAttribute("data-viz-tip", title.textContent.trim());
        }
      }
    } else if (config.type === "pinout") {
      const result = drawPinout(config, { color, isEnglish: isEnglish() });
      svgEl = result.svg;
      extraLegend = result.legendItems;
    } else if (config.type === "bitfield") {
      const result = drawBitfield(config, width, { color, paletteKey });
      svgEl = result.svg;
      extraLegend = result.legendItems;
    } else if (config.type === "timing") {
      const result = drawTiming(config, width, { color });
      svgEl = result.svg;
      extraLegend = result.legendItems;
    } else if (["pie", "donut"].includes(config.type)) {
      svgEl = drawPie(config, width);
    } else if (config.type === "barh") {
      svgEl = drawHorizontalBars(config, width);
    } else {
      svgEl = drawCartesian(config, width);
    }
  } catch (error) {
    mount.innerHTML = "";
    mount.classList.add("agviz");
    const errNode = html("div", "agviz-error", error?.message || String(error));
    errNode.setAttribute("role", "alert");
    mount.appendChild(errNode);
    return;
  }

  mount.innerHTML = "";
  mount.classList.add("agviz");
  mount.setAttribute("role", "figure");
  if (config.title) mount.setAttribute("aria-label", config.title);
  else mount.removeAttribute("aria-label");
  mount.style.overflowWrap = "anywhere";

  const canvas = html("div", "agviz-canvas");
  const stage = html("div", "agviz-stage");
  stage.appendChild(svgEl);
  canvas.appendChild(stage);

  let sourceCode = null;
  if (config.type === "svg" && sanitizedMarkup) {
    sourceCode = html("pre", "agviz-source", sanitizedMarkup);
    sourceCode.hidden = true;
    canvas.appendChild(sourceCode);
  }

  const head = chartHeader(config);
  const tools = buildToolbar(mount, { config, stage, svgEl, sourceCode });
  if (head || tools) {
    const bar = html("div", head ? "agviz-bar" : "agviz-bar agviz-bar-compact");
    if (head) bar.appendChild(head);
    if (tools) bar.appendChild(tools);
    mount.appendChild(bar);
  }

  bindTooltip(canvas, stage, svgEl);
  if (["pie", "donut"].includes(config.type)) canvas.appendChild(pieLegend(config));
  mount.appendChild(canvas);
  if (config.source || config.type==="pinout") mount.appendChild(html("small","agviz-origin",
    (isEnglish()?"Source · ":"来源 · ")+String(config.source || (isEnglish()?"Unverified dimensions · diagram only":"尺寸未经核对，仅供示意"))));
  const legend = extraLegend ? renderLegendItems(extraLegend) : chartLegend(config);
  if (legend) mount.appendChild(legend);
  renderCache.set(mount, { configOverride, width: mount.clientWidth });
}

// Ordinary JSON is never inferred as hardware. Reject foreign payloads and
// validate dimensions and pin counts before handing off to the pinout renderer.
export function parsePinoutFence(raw) {
  if (typeof raw !== "string" || raw.length > 65536) return null;
  try {
    const cfg = JSON.parse(raw);
    if (cfg?.type !== "pinout" || typeof cfg.package !== "string" ||
        ["svg","markup","content","series","__proto__","constructor","prototype"].some(k => Object.hasOwn(cfg,k))) return null;
    const {pinCount} = resolvePackageSpec(cfg);
    if (cfg.land_pattern != null && typeof cfg.land_pattern !== "boolean") return null;
    if (cfg.pins != null) {
      if (typeof cfg.pins !== "object") return null;
      const pins = Object.values(cfg.pins);
      if (pins.length > pinCount || pins.some(pin => pin != null && typeof pin !== "string" &&
          (typeof pin !== "object" || Array.isArray(pin) || typeof (pin.name ?? pin.label) !== "string"))) return null;
    }
    if (!Object.keys(cfg.pins || {}).length && cfg.pitch_mm == null && cfg.body_mm == null && cfg.lead_span_mm == null) return null;
    return cfg;
  } catch {
    return null;
  }
}

function previewPinout(box) {
  box.classList.remove("agpin-preview");
  const raw = box.querySelector("pre")?.textContent;
  const config = parsePinoutFence(raw);
  if (!config) return;
  const mount = html("div", "agvizmount");
  mount.dataset.viz = encodeURIComponent(raw);
  const source = html("details", "agpin-source");
  source.append(html("summary", "", isEnglish() ? "View JSON" : "查看 JSON 原文"), ...box.childNodes);
  box.append(mount, source);
  try {
    renderVisualization(mount, config);
    source.open = !mount.querySelector(".agviz-pinout");
  } catch {
    mount.remove();
    source.open = true;
  }
}

export function renderVisualizations(root = document, options = null) {
  if (options && typeof options.onOpenWorkbench === "function") {
    workbenchOpener = options.onOpenWorkbench;
  }
  root.querySelectorAll?.(".agvizmount").forEach((mount) => renderVisualization(mount));
  root.querySelectorAll?.(".agpin-preview").forEach(previewPinout);
  if (!themeObserver && typeof MutationObserver === "function") {
    themeObserver = new MutationObserver(() => {
      document.querySelectorAll(".agvizmount").forEach((mount) => renderVisualization(mount, renderCache.get(mount)?.configOverride));
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-resolved-theme", "data-preset", "data-scene", "data-lang"],
    });
  }
  if (!resizeObserver && typeof ResizeObserver === "function") {
    let queued = false;
    const pendingTargets = new Set();
    resizeObserver = new ResizeObserver((entries) => {
      entries.forEach(({ target }) => pendingTargets.add(target));
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        const targets = [...pendingTargets];
        pendingTargets.clear();
        targets.forEach((target) => {
          const state = renderCache.get(target);
          if (target.isConnected && state && state.width !== target.clientWidth) renderVisualization(target, state.configOverride);
        });
      });
    });
    document.querySelectorAll(".agvizmount").forEach((mount) => resizeObserver.observe(mount));
  } else if (resizeObserver) {
    document.querySelectorAll(".agvizmount").forEach((mount) => resizeObserver.observe(mount));
  }
}
