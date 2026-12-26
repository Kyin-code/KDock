/**
 * KDock Theme Studio — 主题画廊、动态氛围引擎与类 CLion Background Image Plus 自定义背景图。
 * 按需懒加载（打开设置 → 主题与配色，或启用背景图/星尘画布时加载），零首屏 JS 负担。
 */

import { effectiveTheme, logTransparency, normalizeLogTransparency, normalizeScene, SCENES } from "./theme-scenes.js";

export const THEME_STUDIO_KEY = "kdock_theme_studio";

export const DARK_PRESETS = [
  {
    id: "obsidian",
    name: "黑曜石",
    enName: "Obsidian",
    tag: "中性极简 · 清冽青蓝",
    enTag: "Neutral dark · crisp cyan",
    sw: ["#111318", "#181b22", "#38bdf8", "#4ade80"],
  },
  {
    id: "mocha",
    name: "摩卡星夜",
    enName: "Catppuccin Mocha",
    tag: "柔和暖紫灰 · 久看护眼",
    enTag: "Soothing pastel · low glare",
    sw: ["#1e1e2e", "#181825", "#cba6f7", "#a6e3a1"],
  },
  {
    id: "tokyo",
    name: "东京夜幕",
    enName: "Tokyo Night",
    tag: "深靛夜空 · 冰蓝霓虹",
    enTag: "Indigo night · electric blue",
    sw: ["#1a1b26", "#16161e", "#7aa2f7", "#9ece6a"],
  },
  {
    id: "nord",
    name: "北欧极光",
    enName: "Nord Frost",
    tag: "极地冷灰 · 冰川松石",
    enTag: "Polar slate · frost teal",
    sw: ["#242933", "#2e3440", "#88c0d0", "#a3be8c"],
  },
  {
    id: "oscillo",
    name: "示波琥珀",
    enName: "Oscilloscope",
    tag: "纯黑仪表面板 · 琥珀磷光",
    enTag: "Instrument black · amber glow",
    sw: ["#0d1014", "#141920", "#f59e0b", "#34d399"],
  },
  {
    id: "cyberpunk",
    name: "赛博霓虹",
    enName: "Cyberpunk",
    tag: "深紫夜幕 · 品红电光青",
    enTag: "Ultraviolet · neon magenta & cyan",
    sw: ["#0c0816", "#160f29", "#ff2e97", "#00f0ff"],
  },
  {
    id: "emerald",
    name: "深林翡翠",
    enName: "Emerald Matrix",
    tag: "深墨松绿 · 翡翠荧光",
    enTag: "Deep pine · luminous emerald",
    sw: ["#07130f", "#0d201a", "#10b981", "#34d399"],
  },
  {
    id: "crimson",
    name: "熔岩赤霞",
    enName: "Crimson Ember",
    tag: "黑曜炭红 · 绯红余烬",
    enTag: "Volcanic dark · ember rose",
    sw: ["#150b0e", "#221116", "#f43f5e", "#fb923c"],
  },
  {
    id: "dracula",
    name: "德古拉紫",
    enName: "Dracula",
    tag: "经典暗紫 · 樱粉翠绿",
    enTag: "Classic violet · pink & mint",
    sw: ["#1e1f2c", "#282a36", "#bd93f9", "#50fa7b"],
  },
  {
    id: "gruvbox",
    name: "复古暖棕",
    enName: "Gruvbox Warm",
    tag: "咖啡暖炭 · 复古鎏金",
    enTag: "Warm espresso · retro gold",
    sw: ["#1d2021", "#282828", "#fabd2f", "#b8bb26"],
  },
];

export const LIGHT_PRESETS = [
  {
    id: "porcelain",
    name: "瓷白极简",
    enName: "Porcelain",
    tag: "纯净亮白 · 锐利钴蓝",
    enTag: "Crisp white · cobalt blue",
    sw: ["#f8fafc", "#ffffff", "#1d6ce0", "#16a34a"],
  },
  {
    id: "latte",
    name: "奶霜拿铁",
    enName: "Catppuccin Latte",
    tag: "柔雾灰白 · 丁香紫蓝",
    enTag: "Soft pastel · lavender ink",
    sw: ["#eff1f5", "#e6e9ef", "#7287fd", "#40a02b"],
  },
  {
    id: "paper",
    name: "暖纸松墨",
    enName: "Warm Paper",
    tag: "护眼米纸 · 焦糖赤陶",
    enTag: "Eye-care cream · terracotta",
    sw: ["#f7f3eb", "#efe9dc", "#c2591a", "#2f7d4a"],
  },
  {
    id: "sakura",
    name: "晴空樱粉",
    enName: "Sakura Breeze",
    tag: "柔粉云白 · 绯樱丁香",
    enTag: "Blossom white · sakura pink",
    sw: ["#fdf4f8", "#fae8f0", "#db2777", "#16a34a"],
  },
  {
    id: "mint",
    name: "青瓷薄荷",
    enName: "Mint Dew",
    tag: "清透薄荷白 · 碧玉青翠",
    enTag: "Celadon white · jade emerald",
    sw: ["#effaf5", "#e2f5ec", "#059669", "#0284c7"],
  },
  {
    id: "sunbeam",
    name: "鎏金晨曦",
    enName: "Sunbeam Gold",
    tag: "暖阳象牙 · 琥珀流金",
    enTag: "Sunlit ivory · warm amber",
    sw: ["#fefaf0", "#f9f0dc", "#d97706", "#16a34a"],
  },
];

export const ACCENT_SWATCHES = [
  { id: "", name: "跟随主题", enName: "Preset default", hex: "" },
  { id: "cyan", name: "天青", enName: "Sky", hex: "#0ea5e9" },
  { id: "indigo", name: "靛蓝", enName: "Indigo", hex: "#6366f1" },
  { id: "violet", name: "丁香紫", enName: "Violet", hex: "#a855f7" },
  { id: "teal", name: "松石青", enName: "Teal", hex: "#14b8a6" },
  { id: "emerald", name: "翡翠绿", enName: "Emerald", hex: "#10b981" },
  { id: "rose", name: "绯樱", enName: "Rose", hex: "#ec4899" },
  { id: "crimson", name: "赤焰红", enName: "Crimson", hex: "#f43f5e" },
  { id: "amber", name: "琥珀", enName: "Amber", hex: "#f59e0b" },
];

export const ATMOSPHERE_MODES = [
  { id: "none", name: "静谧纯色", enName: "Static", desc: "关闭动态氛围", enDesc: "Zero animation" },
  { id: "aurora", name: "极光流光", enName: "Aurora Mesh", desc: "绚丽多色极光慢漂", enDesc: "Vivid drifting aurora" },
  { id: "grid", name: "示波网格", enName: "Signal Grid", desc: "高对比网格 + 激光扫描", enDesc: "Crisp grid & laser sweep" },
  { id: "nebula", name: "星尘流萤", enName: "Stardust", desc: "星云光斑 + 浮游微光", enDesc: "Luminous bokeh & stars" },
  { id: "circadian", name: "昼夜光影", enName: "Circadian", desc: "随时间流转天光色温", enDesc: "Time-of-day sky glow" },
  { id: "cyber", name: "赛博光幕", enName: "Cyber Horizon", desc: "地平线霓虹 + 交错光束", enDesc: "Synthwave horizon & beams" },
  { id: "ripple", name: "脉冲波纹", enName: "Pulse Rings", desc: "同心雷达光环舒展", enDesc: "Expanding sonar wave rings" },
  { id: "matrix", name: "矩阵代码雨", enName: "Matrix Rain", desc: "HEX / 二进制数据流雨", enDesc: "Hex & binary telemetry rain" },
];

export const TERMINAL_THEMES = [
  { id: "follow", name: "跟随主题", enName: "Follow UI" },
  { id: "carbon", name: "深邃碳黑（始终深色）", enName: "Always Dark Carbon" },
  { id: "mocha", name: "摩卡终端", enName: "Mocha Terminal" },
  { id: "tokyo", name: "东京夜终端", enName: "Tokyo Terminal" },
  { id: "phosphor", name: "复古磷绿", enName: "Retro Phosphor" },
  { id: "cyber", name: "赛博霓虹终端", enName: "Cyberpunk Terminal" },
  { id: "gruvbox", name: "复古暖棕终端", enName: "Gruvbox Terminal" },
];

export const BG_ANCHORS = [
  ["left top", "↖"], ["center top", "↑"], ["right top", "↗"],
  ["left center", "←"], ["center", "·"], ["right center", "→"],
  ["left bottom", "↙"], ["center bottom", "↓"], ["right bottom", "↘"],
];

export const DEFAULT_THEME_STUDIO = {
  scene: normalizeScene(),
  mode: "dark",
  darkPreset: "obsidian",
  lightPreset: "porcelain",
  accent: "",
  accentHex: "#38bdf8",
  atmosphere: "aurora",
  atmIntensity: 68,
  glass: 46,
  glassBlur: 12,
  terminalTheme: "follow",
  logTransparency: null,
  bg: {
    enabled: false,
    source: "file",
    file: "",
    folder: "",
    order: "random",
    intervalMin: 0,
    scope: "window",
    opacity: 55,
    blur: 0,
    dim: 10,
    fit: "cover",
    anchor: "center",
    lastImage: "",
  },
};

const VALID_DARK = new Set(DARK_PRESETS.map((p) => p.id));
const VALID_LIGHT = new Set(LIGHT_PRESETS.map((p) => p.id));
const VALID_ATM = new Set(ATMOSPHERE_MODES.map((m) => m.id));
const VALID_TERM = new Set(TERMINAL_THEMES.map((t) => t.id));
const VALID_FIT = new Set(["cover", "contain", "auto", "tile"]);
const VALID_ANCHOR = new Set(BG_ANCHORS.map((a) => a[0]));

function clamp(n, lo, hi, fallback) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;
}

export function sanitizeThemeStudio(raw) {
  const base = structuredClone(DEFAULT_THEME_STUDIO);
  if (!raw || typeof raw !== "object") return base;
  base.scene = normalizeScene(raw.scene);
  if (raw.mode === "dark" || raw.mode === "light" || raw.mode === "auto") base.mode = raw.mode;
  if (VALID_DARK.has(raw.darkPreset)) base.darkPreset = raw.darkPreset;
  if (VALID_LIGHT.has(raw.lightPreset)) base.lightPreset = raw.lightPreset;
  if (typeof raw.accent === "string" && raw.accent.length <= 24) base.accent = raw.accent;
  if (typeof raw.accentHex === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.accentHex)) base.accentHex = raw.accentHex;
  if (VALID_ATM.has(raw.atmosphere)) base.atmosphere = raw.atmosphere;
  base.atmIntensity = clamp(raw.atmIntensity, 15, 100, base.atmIntensity);
  base.glass = clamp(raw.glass, 0, 100, base.glass);
  const blurFallback = typeof raw.glass === "number"
    ? Math.round((base.glass / 100) * 16)
    : base.glassBlur;
  base.glassBlur = clamp(raw.glassBlur, 0, 24, blurFallback);
  base.logTransparency = normalizeLogTransparency(raw.logTransparency);
  if (VALID_TERM.has(raw.terminalTheme)) base.terminalTheme = raw.terminalTheme;
  const b = raw.bg && typeof raw.bg === "object" ? raw.bg : {};
  base.bg.enabled = !!b.enabled;
  base.bg.source = b.source === "folder" ? "folder" : "file";
  base.bg.file = typeof b.file === "string" ? b.file.slice(0, 1024) : "";
  base.bg.folder = typeof b.folder === "string" ? b.folder.slice(0, 1024) : "";
  base.bg.order = b.order === "sequential" ? "sequential" : "random";
  const iv = Number(b.intervalMin);
  base.bg.intervalMin = [-1, 0, 5, 15, 30, 60].includes(iv) ? iv : 0;
  base.bg.scope = b.scope === "workspace" ? "workspace" : "window";
  base.bg.opacity = clamp(b.opacity, 5, 100, base.bg.opacity);
  base.bg.blur = clamp(b.blur, 0, 24, base.bg.blur);
  base.bg.dim = clamp(b.dim, 0, 75, base.bg.dim);
  base.bg.fit = VALID_FIT.has(b.fit) ? b.fit : "cover";
  base.bg.anchor = VALID_ANCHOR.has(b.anchor) ? b.anchor : "center";
  base.bg.lastImage = typeof b.lastImage === "string" ? b.lastImage.slice(0, 1024) : "";
  return base;
}

export function hexToHslTuple(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ""));
  if (!m) return null;
  const r = parseInt(m[1], 16) / 255;
  const g = parseInt(m[2], 16) / 255;
  const b = parseInt(m[3], 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
}

function base64ToBlobUrl(b64, mime) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime || "image/png" }));
}

function circadianPalette(isLight) {
  const hr = new Date().getHours() + new Date().getMinutes() / 60;
  if (hr >= 5 && hr < 8.5) {
    return isLight
      ? ["rgba(251, 146, 60, 0.70)", "rgba(244, 114, 182, 0.64)", "rgba(56, 189, 248, 0.56)"]
      : ["rgba(251, 146, 60, 0.84)", "rgba(236, 72, 153, 0.78)", "rgba(56, 189, 248, 0.68)"];
  }
  if (hr >= 8.5 && hr < 16.5) {
    return isLight
      ? ["rgba(14, 165, 233, 0.68)", "rgba(99, 102, 241, 0.56)", "rgba(20, 184, 166, 0.62)"]
      : ["rgba(56, 189, 248, 0.86)", "rgba(99, 102, 241, 0.78)", "rgba(45, 212, 191, 0.74)"];
  }
  if (hr >= 16.5 && hr < 20.5) {
    return isLight
      ? ["rgba(249, 115, 22, 0.72)", "rgba(236, 72, 153, 0.66)", "rgba(139, 92, 246, 0.60)"]
      : ["rgba(249, 115, 22, 0.88)", "rgba(217, 70, 239, 0.82)", "rgba(99, 102, 241, 0.78)"];
  }
  return isLight
    ? ["rgba(99, 102, 241, 0.64)", "rgba(56, 189, 248, 0.58)", "rgba(168, 85, 247, 0.56)"]
    : ["rgba(99, 102, 241, 0.86)", "rgba(56, 189, 248, 0.76)", "rgba(192, 132, 252, 0.82)"];
}

export function createThemeStudio({
  invoke,
  dlgOpen,
  toast,
  en,
  getLang,
  onPersist,
  applyCoreTheme,
  getState,
  setState,
}) {
  const isEn = () => getLang() === "en";
  const pick = (zh, enText) => (isEn() ? enText : zh);
  const $ = (id) => document.getElementById(id);
  const runtime = () => effectiveTheme(getState());

  // ── 1. Dynamic Canvas Engine (Nebula Stardust Bokeh & Matrix Hex Rain) ──
  let canvasRaf = 0;
  let canvasMode = "";
  let particles = [];
  let matrixDrops = [];
  let lastFrame = 0;

  function stopCanvasFx() {
    canvasMode = "";
    if (canvasRaf) {
      cancelAnimationFrame(canvasRaf);
      canvasRaf = 0;
    }
    const cv = $("kd-dyn-canvas");
    if (cv) {
      cv.hidden = true;
      const ctx = cv.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, cv.width, cv.height);
    }
  }

  function startCanvasFx(targetMode) {
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if ((targetMode !== "nebula" && targetMode !== "matrix") || reduced) {
      stopCanvasFx();
      return;
    }
    const cv = $("kd-dyn-canvas");
    if (!cv) return;
    cv.hidden = false;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const nw = Math.max(1, Math.floor(window.innerWidth * dpr));
      const nh = Math.max(1, Math.floor(window.innerHeight * dpr));
      if (cv.width !== nw || cv.height !== nh) {
        cv.width = nw;
        cv.height = nh;
        matrixDrops = [];
      }
    };
    resize();
    if (targetMode === "nebula" && !particles.length) {
      // 混合大号柔和星云散景光球（穿透磨砂玻璃依然耀眼）+ 锐利星芒微尘
      particles = Array.from({ length: 58 }, (_, i) => {
        const bokeh = i < 18;
        return {
          bokeh,
          x: Math.random(),
          y: Math.random(),
          r: bokeh ? (18 + Math.random() * 36) : (2.2 + Math.random() * 4.5),
          vx: (Math.random() - 0.5) * (bokeh ? 0.00014 : 0.00024),
          vy: bokeh ? (-0.00005 - Math.random() * 0.00012) : (-0.00012 - Math.random() * 0.00024),
          phase: Math.random() * Math.PI * 2,
          hueSlot: i % 3,
        };
      });
    }
    if (canvasMode === targetMode && canvasRaf) return;
    canvasMode = targetMode;
    lastFrame = 0;
    const HEX_GLYPHS = ["0", "1", "A", "5", "F", "7", "E", "C", "9", "3", "B", "D", "8", "2", "4", "6"];
    const tick = (now) => {
      if (!canvasMode) return;
      canvasRaf = requestAnimationFrame(tick);
      if (document.hidden || (now - lastFrame) < 36) return;
      lastFrame = now;
      resize();
      const ctx = cv.getContext("2d");
      if (!ctx) return;
      const W = cv.width;
      const H = cv.height;
      const cur = getState();
      const intensity = Math.max(0.15, (cur.atmIntensity || 68) / 100);
      const cs = getComputedStyle(document.documentElement);
      const c1 = cs.getPropertyValue("--dyn-c1").trim() || "rgba(56,189,248,0.85)";
      const c2 = cs.getPropertyValue("--dyn-c2").trim() || "rgba(168,85,247,0.82)";
      const c3 = cs.getPropertyValue("--dyn-c3").trim() || "rgba(45,212,191,0.78)";
      const cols = [c1, c2, c3];

      if (canvasMode === "nebula") {
        ctx.clearRect(0, 0, W, H);
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        for (const p of particles) {
          p.x = (p.x + p.vx + 1) % 1;
          p.y = (p.y + p.vy + 1) % 1;
          const pulse = 0.55 + 0.45 * Math.sin(now * (p.bokeh ? 0.0009 : 0.0022) + p.phase);
          const px = p.x * W;
          const py = p.y * H;
          const rad = p.r * dpr * (p.bokeh ? (0.85 + pulse * 0.35) : (0.9 + pulse * 0.7));
          ctx.save();
          if (p.bokeh) {
            const g = ctx.createRadialGradient(px, py, 0, px, py, rad);
            g.addColorStop(0, cols[p.hueSlot]);
            g.addColorStop(0.5, cols[p.hueSlot]);
            g.addColorStop(1, "rgba(0,0,0,0)");
            ctx.globalAlpha = Math.min(0.92, (0.34 + pulse * 0.42) * intensity);
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(px, py, rad, 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.globalAlpha = Math.min(1, (0.48 + pulse * 0.52) * intensity);
            ctx.fillStyle = cols[p.hueSlot];
            ctx.shadowColor = cols[p.hueSlot];
            ctx.shadowBlur = 10 * dpr;
            ctx.beginPath();
            ctx.arc(px, py, rad, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }
      } else if (canvasMode === "matrix") {
        const isLight = document.documentElement.dataset.resolvedTheme === "light";
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        const fontSize = Math.round(16 * dpr);
        const colStep = Math.round(24 * dpr);
        const colCount = Math.max(8, Math.ceil(W / colStep));
        if (matrixDrops.length !== colCount) {
          matrixDrops = Array.from({ length: colCount }, (_, i) => ({
            y: Math.random() * (H / fontSize),
            speed: 0.28 + Math.random() * 0.52,
            len: 7 + Math.floor(Math.random() * 12),
            seed: i * 17,
            hue: i % 3,
          }));
        }
        ctx.clearRect(0, 0, W, H);
        ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
        ctx.textAlign = "center";
        for (let i = 0; i < colCount; i += 1) {
          const d = matrixDrops[i];
          d.y += d.speed;
          if ((d.y - d.len) * fontSize > H) {
            d.y = -Math.random() * 10;
            d.speed = 0.28 + Math.random() * 0.52;
          }
          const x = i * colStep + colStep * 0.5;
          for (let k = 0; k < d.len; k += 1) {
            const row = Math.floor(d.y) - k;
            const py = row * fontSize;
            if (py < -fontSize || py > H + fontSize) continue;
            const fade = Math.pow(1 - k / d.len, 1.4);
            const ch = HEX_GLYPHS[(Math.abs(row * 7 + d.seed + Math.floor(now / 180))) % HEX_GLYPHS.length];
            ctx.globalAlpha = Math.min(1, (k === 0 ? 0.96 : fade * 0.72) * intensity);
            ctx.fillStyle = k === 0 ? (isLight ? "#0f172a" : "#ffffff") : cols[d.hue];
            ctx.fillText(ch, x, py);
          }
        }
      }
    };
    canvasRaf = requestAnimationFrame(tick);
  }

  let circadianTimer = null;
  function syncCircadian() {
    if (circadianTimer) { clearInterval(circadianTimer); circadianTimer = null; }
    if (runtime().atmosphere !== "circadian") return;
    const paint = () => {
      const isLight = document.documentElement.dataset.resolvedTheme === "light";
      const [a, b, c] = circadianPalette(isLight);
      const r = document.documentElement.style;
      r.setProperty("--circ-1", a);
      r.setProperty("--circ-2", b);
      r.setProperty("--circ-3", c);
    };
    paint();
    circadianTimer = setInterval(paint, 10 * 60 * 1000);
  }

  // ── 2. Background Image Plus Engine (single / folder rotation / crossfade) ──
  let bgFolderImages = [];
  let bgCurrentPath = "";
  let bgCurrentName = "";
  let bgActiveSlot = 0;
  let bgSlotUrls = ["", ""];
  let bgRotateTimer = null;
  let bgLoadSeq = 0;
  let bgPickSeq = 0;
  let bgErrorText = "";

  function clearBgSlots() {
    for (const id of ["kd-bg-a", "kd-bg-b", "kd-wbg-a", "kd-wbg-b"]) {
      const el = $(id);
      if (el) {
        el.style.backgroundImage = "";
        el.classList.remove("show");
      }
    }
    const prev = $("ts-prev-bg");
    if (prev) prev.style.backgroundImage = "";
    for (let i = 0; i < 2; i += 1) {
      if (bgSlotUrls[i]) {
        URL.revokeObjectURL(bgSlotUrls[i]);
        bgSlotUrls[i] = "";
      }
    }
    bgCurrentPath = "";
    bgCurrentName = "";
  }

  function applyBgVisualVars() {
    const { bg } = runtime();
    const r = document.documentElement.style;
    const active = !!(bg.enabled && bgCurrentPath);
    document.documentElement.dataset.bgOn = active ? "1" : "0";
    document.documentElement.dataset.bgScope = bg.scope;
    r.setProperty("--bg-img-opacity", String((bg.opacity ?? 40) / 100));
    r.setProperty("--bg-img-blur", `${bg.blur ?? 0}px`);
    r.setProperty("--bg-img-dim", String((bg.dim ?? 0) / 100));
    const size = bg.fit === "tile" ? "auto" : bg.fit;
    const repeat = bg.fit === "tile" ? "repeat" : "no-repeat";
    r.setProperty("--bg-img-size", size);
    r.setProperty("--bg-img-repeat", repeat);
    r.setProperty("--bg-img-pos", bg.anchor || "center");
    const winLayer = $("kd-bg-layer");
    const workLayer = $("kd-work-bg-layer");
    if (winLayer) winLayer.hidden = !active || bg.scope !== "window";
    if (workLayer) workLayer.hidden = !active || bg.scope !== "workspace";
  }

  function paintBgUrl(url) {
    const nextSlot = 1 - bgActiveSlot;
    const oldUrl = bgSlotUrls[nextSlot];
    bgSlotUrls[nextSlot] = url;
    const pairs = [
      [$("kd-bg-a"), $("kd-bg-b")],
      [$("kd-wbg-a"), $("kd-wbg-b")],
    ];
    for (const [a, b] of pairs) {
      const incoming = nextSlot === 0 ? a : b;
      const outgoing = nextSlot === 0 ? b : a;
      if (incoming) {
        incoming.style.backgroundImage = `url("${url}")`;
        incoming.classList.add("show");
      }
      if (outgoing) outgoing.classList.remove("show");
    }
    const prev = $("ts-prev-bg");
    if (prev) prev.style.backgroundImage = `url("${url}")`;
    bgActiveSlot = nextSlot;
    if (oldUrl) setTimeout(() => URL.revokeObjectURL(oldUrl), 700);
  }

  async function loadBgPath(path, quiet = false) {
    const target = String(path || "").trim();
    if (!target) {
      clearBgSlots();
      applyBgVisualVars();
      updateBgStatusUi();
      return false;
    }
    const mySeq = ++bgLoadSeq;
    try {
      const res = await invoke("bg_load_image", { path: target });
      if (mySeq !== bgLoadSeq) return false;
      if (!res || !res.b64) throw new Error(pick("读取图片为空", "Empty image response"));
      const blobUrl = base64ToBlobUrl(res.b64, res.mime);
      bgCurrentPath = res.path || target;
      bgCurrentName = res.name || target.replace(/^.*[\\/]/, "");
      bgErrorText = "";
      paintBgUrl(blobUrl);
      const st = getState();
      if (st.bg.lastImage !== bgCurrentPath) {
        st.bg.lastImage = bgCurrentPath;
        setState(st, { skipBgReload: true });
      }
      applyBgVisualVars();
      updateBgStatusUi();
      return true;
    } catch (e) {
      if (mySeq !== bgLoadSeq) return false;
      bgErrorText = String(e && e.message ? e.message : e);
      clearBgSlots();
      applyBgVisualVars();
      updateBgStatusUi();
      if (!quiet) toast(bgErrorText, true);
      return false;
    }
  }

  async function scanBgFolder(folder, quiet = false, seq = ++bgLoadSeq) {
    const dir = String(folder || "").trim();
    if (!dir) {
      bgFolderImages = [];
      return [];
    }
    try {
      const list = await invoke("bg_list_images", { dir });
      if (seq !== bgLoadSeq) return [];
      bgFolderImages = Array.isArray(list) ? list : [];
      if (!bgFolderImages.length && !quiet) {
        toast(pick("所选目录里没有找到支持的图片文件", "No supported images found in that folder"), true);
      }
      return bgFolderImages;
    } catch (e) {
      if (seq !== bgLoadSeq) return [];
      bgFolderImages = [];
      if (!quiet) toast(String(e), true);
      return [];
    }
  }

  function pickNextFolderImage(delta = 1) {
    const n = bgFolderImages.length;
    if (!n) return "";
    if (n === 1) return bgFolderImages[0];
    const { bg } = getState();
    const idx = bgFolderImages.indexOf(bgCurrentPath || bg.lastImage);
    if (bg.order === "random") {
      let next = Math.floor(Math.random() * n);
      if (next === idx) next = (next + 1) % n;
      return bgFolderImages[next];
    }
    const base = idx >= 0 ? idx : (delta > 0 ? -1 : 0);
    return bgFolderImages[(base + delta + n) % n];
  }

  async function stepBg(delta = 1, notify = false) {
    const st = runtime();
    if (!st.bg.enabled || st.bg.source !== "folder") {
      if (notify) toast(pick("先在「设置 → 主题与配色」启用壁纸目录模式", "Enable folder mode in Settings → Theme first"));
      return false;
    }
    if (!bgFolderImages.length && st.bg.folder) {
      if (!(await scanBgFolder(st.bg.folder, !notify)).length) return false;
    }
    const next = pickNextFolderImage(delta);
    if (!next) return false;
    const ok = await loadBgPath(next, !notify);
    if (ok && notify) {
      const pos = bgFolderImages.indexOf(bgCurrentPath) + 1;
      toast(`${pick("背景图：", "Background: ")}${bgCurrentName}${pos > 0 ? ` (${pos}/${bgFolderImages.length})` : ""}`);
    }
    return ok;
  }

  function restartBgTimer() {
    if (bgRotateTimer) { clearInterval(bgRotateTimer); bgRotateTimer = null; }
    const { bg } = runtime();
    if (!bg.enabled || bg.source !== "folder" || !(bg.intervalMin > 0)) return;
    bgRotateTimer = setInterval(() => {
      if (!document.hidden) void stepBg(1, false);
    }, bg.intervalMin * 60 * 1000);
  }

  async function syncBackground(onStartup = false) {
    // Invalidate pending file reads and directory scans when switching sources.
    const seq = ++bgLoadSeq;
    bgPickSeq++;
    const { bg } = runtime();
    bgFolderImages = [];
    bgErrorText = "";
    restartBgTimer();
    if (!bg.enabled) {
      clearBgSlots();
      applyBgVisualVars();
      updateBgStatusUi();
      return;
    }
    if (bg.source === "folder") {
      if (!bg.folder) {
        clearBgSlots();
        applyBgVisualVars();
        updateBgStatusUi();
        return;
      }
      await scanBgFolder(bg.folder, true, seq);
      if (seq !== bgLoadSeq) return;
      if (!bgFolderImages.length) {
        clearBgSlots();
        applyBgVisualVars();
        updateBgStatusUi();
        return;
      }
      let target = bg.lastImage && bgFolderImages.includes(bg.lastImage) ? bg.lastImage : "";
      if (!target || (onStartup && bg.intervalMin === -1)) {
        target = pickNextFolderImage(1);
      }
      if (target !== bgCurrentPath || !bgCurrentPath) {
        await loadBgPath(target, true);
      } else {
        applyBgVisualVars();
        updateBgStatusUi();
      }
      return;
    }
    if (!bg.file) {
      clearBgSlots();
      applyBgVisualVars();
      updateBgStatusUi();
      return;
    }
    if (bg.file !== bgCurrentPath || !bgCurrentPath) {
      await loadBgPath(bg.file, true);
    } else {
      applyBgVisualVars();
      updateBgStatusUi();
    }
  }

  function syncRuntime(opts = {}) {
    syncCircadian();
    const st = runtime();
    if (st.atmosphere === "nebula" || st.atmosphere === "matrix") startCanvasFx(st.atmosphere);
    else stopCanvasFx();
    if (!opts.skipBgReload) void syncBackground(!!opts.onStartup);
    else applyBgVisualVars();
    if (studioMounted) refreshUi();
  }

  // ── 3. Settings → Theme Studio UI Renderer ────────────────────────────────
  let studioMounted = false;

  function updateBgStatusUi() {
    const status = $("ts-bg-status");
    const navRow = $("ts-bg-nav");
    const st = getState();
    if (navRow) navRow.hidden = !(st.bg.enabled && st.bg.source === "folder");
    if (!status) return;
    if (!st.bg.enabled) {
      status.textContent = pick("已关闭", "Disabled");
      status.className = "lb";
      return;
    }
    if (bgErrorText) {
      status.textContent = bgErrorText;
      status.className = "lb ts-err";
      return;
    }
    if (st.bg.source === "folder") {
      if (!st.bg.folder) {
        status.textContent = pick("请选择壁纸目录", "Choose a wallpaper folder");
        status.className = "lb";
      } else if (!bgFolderImages.length) {
        status.textContent = pick("目录中暂无支持的图片", "No images in folder");
        status.className = "lb ts-err";
      } else {
        const idx = bgFolderImages.indexOf(bgCurrentPath) + 1;
        status.textContent = `${bgCurrentName || "—"} · ${idx > 0 ? `${idx}/${bgFolderImages.length}` : `${bgFolderImages.length} ${pick("张", "images")}`}`;
        status.className = "lb";
      }
    } else {
      status.textContent = bgCurrentName || (st.bg.file ? st.bg.file.replace(/^.*[\\/]/, "") : pick("请选择一张图片", "Choose an image"));
      status.className = "lb";
    }
  }

  function updateStudio(patch, opts = {}) {
    const current = getState();
    const next = sanitizeThemeStudio({
      ...current,
      ...patch,
      scene: { ...current.scene, ...patch.scene },
      bg: { ...current.bg, ...patch.bg },
    });
    setState(next, opts);
    applyCoreTheme(next);
    syncRuntime(opts);
    onPersist();
  }

  function makePresetCard(preset, isLightCard) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ts-card";
    b.dataset.preset = preset.id;
    b.dataset.tone = isLightCard ? "light" : "dark";
    const [bg, side, acc, ok] = preset.sw;
    b.innerHTML = `
      <span class="ts-thumb" style="--ts-bg:${bg};--ts-side:${side};--ts-acc:${acc};--ts-ok:${ok}">
        <span class="ts-thumb-side"><i></i><i></i><i></i></span>
        <span class="ts-thumb-main">
          <span class="ts-thumb-bar"></span>
          <span class="ts-thumb-lines"><b></b><i></i></span>
          <span class="ts-thumb-pills"><span class="p1"></span><span class="p2"></span></span>
        </span>
      </span>
      <span class="ts-card-meta">
        <strong class="ts-card-name"></strong>
        <small class="ts-card-tag"></small>
      </span>
      <span class="ts-card-check" aria-hidden="true">✓</span>
    `;
    b.onclick = () => {
      const cur = getState();
      const patch = isLightCard ? { lightPreset: preset.id } : { darkPreset: preset.id };
      if (cur.mode !== "auto") patch.mode = isLightCard ? "light" : "dark";
      updateStudio(patch, { skipBgReload: true });
    };
    return b;
  }

  function mountUi() {
    const host = $("theme-studio-root");
    if (!host) return;
    if (studioMounted) {
      refreshUi();
      return;
    }
    studioMounted = true;
    host.innerHTML = `
      <section class="ts-section ts-scenes" aria-labelledby="ts-scenes-title">
        <div class="ts-head">
          <span class="cardtitle" id="ts-scenes-title"></span>
          <span class="grow"></span>
          <button type="button" id="ts-scene-reset" class="btn small" hidden></button>
        </div>
        <div id="ts-scenes"></div>
        <div class="ts-sliders" id="ts-scene-controls" hidden>
          <label class="ts-slider">
            <span id="ts-lbl-scene-opacity"></span>
            <input id="ts-scene-opacity" type="range" min="0" max="100" />
            <code id="ts-scene-opacity-val"></code>
          </label>
          <label class="ts-slider">
            <span id="ts-lbl-scene-glass"></span>
            <input id="ts-scene-glass" type="range" min="0" max="80" />
            <code id="ts-scene-glass-val"></code>
          </label>
        </div>
        <div class="ts-head" id="ts-scene-leaf-row" hidden>
          <label class="ts-switch">
            <input id="ts-scene-leaves" type="checkbox" />
            <span class="ts-switch-track"></span>
            <span id="ts-lbl-scene-leaves"></span>
          </label>
          <span class="lb" id="ts-scene-motion-note"></span>
        </div>
      </section>
      <div class="ts-preview" id="ts-preview">
        <div class="ts-prev-atm" aria-hidden="true"></div>
        <div class="ts-prev-bg" id="ts-prev-bg"></div>
        <div class="ts-prev-scrim" id="ts-prev-scrim"></div>
        <div class="ts-prev-left">
          <div class="ts-prev-head">
            <span class="ts-prev-k">K</span>
            <span class="ts-prev-title" id="ts-prev-title"></span>
          </div>
          <div class="ts-prev-badges">
            <span class="ts-prev-cta" id="ts-prev-cta"></span>
            <span class="ts-pill ok" id="ts-prev-ok"></span>
            <span class="ts-pill warn" id="ts-prev-warn"></span>
            <span class="ts-pill err" id="ts-prev-err"></span>
          </div>
        </div>
        <div class="ts-prev-term" id="ts-prev-term">
          <div><span class="tm-dim">11:42:08.104</span> <span class="tm-rx">RX</span> <span class="tm-ok">[ok]</span> link ready</div>
          <div><span class="tm-dim">11:42:08.219</span> <span class="tm-rx">RX</span> <span class="tm-warn">[warn]</span> vref=3.28V</div>
          <div><span class="tm-dim">11:42:08.340</span> <span class="tm-tx">TX</span> <span class="tm-fg">status --verbose</span></div>
        </div>
      </div>

      <div class="ts-section ts-classic">
        <div class="ts-head">
          <span class="cardtitle" id="ts-lbl-mode"></span>
          <span class="grow"></span>
          <div class="seg" id="theme-seg">
            <label><input type="radio" name="theme" value="dark" /> <span id="ts-m-dark"></span></label>
            <label><input type="radio" name="theme" value="light" /> <span id="ts-m-light"></span></label>
            <label><input type="radio" name="theme" value="auto" /> <span id="ts-m-auto"></span></label>
          </div>
        </div>
        <div class="ts-group-lbl" id="ts-lbl-dark-presets"></div>
        <div class="ts-grid" id="ts-dark-grid"></div>
        <div class="ts-group-lbl" id="ts-lbl-light-presets"></div>
        <div class="ts-grid" id="ts-light-grid"></div>
      </div>

      <div class="ts-section ts-classic">
        <div class="ts-head">
          <span class="cardtitle" id="ts-lbl-dyn"></span>
        </div>
        <div class="ts-atm-grid" id="ts-atm-grid"></div>
        <details class="ts-fold" id="ts-atm-tune" open>
          <summary id="ts-lbl-atm-tune"></summary>
          <div class="ts-sliders">
            <label class="ts-slider">
              <span id="ts-lbl-atm-int"></span>
              <input id="ts-atm-int" type="range" min="15" max="100" step="5" />
              <code id="ts-atm-int-val"></code>
            </label>
            <label class="ts-slider">
              <span id="ts-lbl-glass"></span>
              <input id="ts-glass" type="range" min="0" max="100" step="2" />
              <code id="ts-glass-val"></code>
            </label>
            <label class="ts-slider">
              <span id="ts-lbl-glass-blur"></span>
              <input id="ts-glass-blur" type="range" min="0" max="24" step="1" />
              <code id="ts-glass-blur-val"></code>
            </label>
          </div>
          <p class="hint ts-scope-note" id="ts-lbl-glass-scope"></p>
          <div class="ts-subrow">
            <span class="lb" id="ts-lbl-accent"></span>
            <div class="ts-accents" id="ts-accents"></div>
            <label class="ts-colorpick" id="ts-custom-acc-wrap">
              <input id="ts-custom-acc" type="color" />
              <span id="ts-lbl-custom-acc"></span>
            </label>
          </div>
        </details>
      </div>
      <div class="ts-section">
        <div class="ts-head">
          <span class="cardtitle" id="ts-lbl-term-sec"></span>
        </div>
        <div class="ts-subrow">
          <label class="lb" for="ts-term-theme" id="ts-lbl-term"></label>
          <select id="ts-term-theme" class="tight"></select>
        </div>
        <label class="ts-slider">
          <span id="ts-lbl-log-transparency"></span>
          <input id="ts-log-transparency" type="range" min="0" max="100" aria-labelledby="ts-lbl-log-transparency" />
          <code id="ts-log-transparency-val"></code>
        </label>
        <div class="ts-subrow">
          <span class="hint grow" id="ts-log-note"></span>
          <button type="button" class="btn small" id="ts-log-reset"></button>
        </div>
      </div>

      <div class="ts-section ts-bg-section ts-classic">
        <div class="ts-head">
          <span class="cardtitle" id="ts-lbl-bg"></span>
          <span class="grow"></span>
          <label class="ts-switch">
            <input id="ts-bg-enable" type="checkbox" />
            <span class="ts-switch-track"></span>
            <span id="ts-lbl-bg-enable"></span>
          </label>
        </div>
        <div id="ts-bg-body" class="ts-bg-body">
          <div class="ts-subrow">
            <span class="lb" id="ts-lbl-bg-src"></span>
            <div class="seg" id="ts-bg-src-seg">
              <label><input type="radio" name="ts-bg-src" value="file" /> <span id="ts-lbl-src-file"></span></label>
              <label><input type="radio" name="ts-bg-src" value="folder" /> <span id="ts-lbl-src-folder"></span></label>
            </div>
            <span class="grow"></span>
            <span id="ts-bg-status" class="lb"></span>
          </div>
          <div class="trow" id="ts-bg-file-row">
            <input id="ts-bg-file" class="dirinput grow" readonly />
            <button type="button" id="ts-bg-pick-file" class="btn small primary"></button>
            <button type="button" id="ts-bg-clear-file" class="btn small"></button>
          </div>
          <div class="trow" id="ts-bg-folder-row" hidden>
            <input id="ts-bg-folder" class="dirinput grow" readonly />
            <button type="button" id="ts-bg-pick-folder" class="btn small primary"></button>
            <button type="button" id="ts-bg-rescan" class="btn small"></button>
          </div>
          <div class="ts-subrow" id="ts-bg-nav" hidden>
            <label class="lb" for="ts-bg-order" id="ts-lbl-bg-order"></label>
            <select id="ts-bg-order" class="tight"></select>
            <label class="lb" for="ts-bg-interval" id="ts-lbl-bg-interval"></label>
            <select id="ts-bg-interval" class="tight"></select>
            <span class="grow"></span>
            <button type="button" id="ts-bg-prev" class="btn small"></button>
            <button type="button" id="ts-bg-next" class="btn small"></button>
          </div>
          <details class="ts-fold" id="ts-bg-tune" open>
            <summary id="ts-lbl-bg-tune"></summary>
            <div class="ts-bg-controls">
              <div class="ts-bg-sliders">
                <label class="ts-slider">
                  <span id="ts-lbl-bg-op"></span>
                  <input id="ts-bg-op" type="range" min="5" max="100" step="1" />
                  <code id="ts-bg-op-val"></code>
                </label>
                <label class="ts-slider">
                  <span id="ts-lbl-bg-blur"></span>
                  <input id="ts-bg-blur" type="range" min="0" max="24" step="1" />
                  <code id="ts-bg-blur-val"></code>
                </label>
                <label class="ts-slider">
                  <span id="ts-lbl-bg-dim"></span>
                  <input id="ts-bg-dim" type="range" min="0" max="75" step="1" />
                  <code id="ts-bg-dim-val"></code>
                </label>
                <div class="ts-subrow">
                  <label class="lb" for="ts-bg-scope" id="ts-lbl-bg-scope"></label>
                  <select id="ts-bg-scope" class="tight"></select>
                  <label class="lb" for="ts-bg-fit" id="ts-lbl-bg-fit"></label>
                  <select id="ts-bg-fit" class="tight"></select>
                </div>
              </div>
              <div class="ts-anchor-box">
                <span class="lb" id="ts-lbl-bg-anchor"></span>
                <div class="ts-anchor-grid" id="ts-anchor-grid"></div>
              </div>
            </div>
          </details>
        </div>
      </div>
    `;

    for (const scene of SCENES) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ts-scene";
      button.dataset.scene = scene.id;
      button.innerHTML = '<span></span><i class="ts-card-check" aria-hidden="true">✓</i>';
      button.onclick = () => updateStudio({ scene: { id: scene.id } });
      $("ts-scenes").appendChild(button);
    }
    $("ts-scene-reset").onclick = () => {
      const active = $("ts-scenes").querySelector('[aria-pressed="true"]');
      updateStudio({ scene: { id: "" } });
      active?.focus({ preventScroll: true });
    };
    for (const key of ["opacity", "glass"]) {
      $("ts-scene-" + key).oninput = (e) =>
        updateStudio({ scene: { [key]: Number(e.target.value) } }, { skipBgReload: true });
    }
    $("ts-scene-leaves").onchange = (e) =>
      updateStudio({ scene: { leaves: e.target.checked } }, { skipBgReload: true });

    // Populate preset cards
    const darkGrid = $("ts-dark-grid");
    for (const p of DARK_PRESETS) darkGrid.appendChild(makePresetCard(p, false));
    const lightGrid = $("ts-light-grid");
    for (const p of LIGHT_PRESETS) lightGrid.appendChild(makePresetCard(p, true));

    // Populate dynamic atmosphere cards
    const atmGrid = $("ts-atm-grid");
    for (const m of ATMOSPHERE_MODES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ts-atm-card";
      b.dataset.atm = m.id;
      b.innerHTML = `<span class="ts-atm-swatch" data-atm="${m.id}"></span><strong class="ts-atm-name"></strong><small class="ts-atm-desc"></small>`;
      b.onclick = () => {
        const cur = getState();
        const patch = { atmosphere: m.id };
        if (m.id !== "none" && cur.glass < 38) patch.glass = 52;
        updateStudio(patch, { skipBgReload: true });
      };
      atmGrid.appendChild(b);
    }

    // Populate accent override dots
    const accBox = $("ts-accents");
    for (const a of ACCENT_SWATCHES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ts-acc-dot" + (a.id === "" ? " reset" : "");
      b.dataset.acc = a.id;
      if (a.hex) b.style.setProperty("--dot-c", a.hex);
      else b.textContent = "↺";
      b.onclick = () => updateStudio({ accent: a.id }, { skipBgReload: true });
      accBox.appendChild(b);
    }

    // Populate 3x3 anchor buttons
    const aGrid = $("ts-anchor-grid");
    for (const [val, sym] of BG_ANCHORS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ts-anchor-btn";
      b.dataset.anchor = val;
      b.textContent = sym;
      b.onclick = () => updateStudio({ bg: { anchor: val } }, { skipBgReload: true });
      aGrid.appendChild(b);
    }

    // Bind controls
    host.querySelectorAll('#theme-seg input[name="theme"]').forEach((r) => {
      r.onchange = () => updateStudio({ mode: r.value }, { skipBgReload: true });
    });
    $("ts-atm-int").oninput = (e) => updateStudio({ atmIntensity: Number(e.target.value) }, { skipBgReload: true });
    $("ts-glass").oninput = (e) => updateStudio({ glass: Number(e.target.value) }, { skipBgReload: true });
    $("ts-glass-blur").oninput = (e) => updateStudio({ glassBlur: Number(e.target.value) }, { skipBgReload: true });
    $("ts-custom-acc").oninput = (e) => updateStudio({ accent: "custom", accentHex: e.target.value }, { skipBgReload: true });
    $("ts-log-transparency").oninput = (e) => updateStudio({ logTransparency: Number(e.target.value) }, { skipBgReload: true });
    $("ts-log-reset").onclick = () => updateStudio({ logTransparency: null }, { skipBgReload: true });
    $("ts-term-theme").onchange = (e) => updateStudio({ terminalTheme: e.target.value }, { skipBgReload: true });

    $("ts-bg-enable").onchange = (e) => {
      const on = e.target.checked;
      const cur = getState();
      const patch = { bg: { enabled: on } };
      if (on && cur.glass < 55) patch.glass = 66;
      updateStudio(patch, { skipBgReload: false });
    };
    host.querySelectorAll('input[name="ts-bg-src"]').forEach((r) => {
      r.onchange = () => updateStudio({ bg: { source: r.value } }, { skipBgReload: false });
    });
    $("ts-bg-pick-file").onclick = async () => {
      const request = ++bgPickSeq;
      try {
        const picked = await dlgOpen({
          title: pick("选择背景图片", "Choose background image"),
          multiple: false,
          directory: false,
          filters: [{ name: pick("图片文件", "Images"), extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg"] }],
        });
        if (!picked || request !== bgPickSeq) return;
        const path = typeof picked === "string" ? picked : picked.path;
        if (!path) return;
        const cur = getState();
        const patch = { bg: { enabled: true, source: "file", file: path } };
        if (cur.glass < 45) patch.glass = 56;
        updateStudio(patch, { skipBgReload: false });
      } catch (e) {
        if (request === bgPickSeq) toast(String(e), true);
      }
    };
    $("ts-bg-clear-file").onclick = () => updateStudio({ bg: { enabled: false, file: "", lastImage: "" } }, { skipBgReload: false });
    $("ts-bg-pick-folder").onclick = async () => {
      const request = ++bgPickSeq;
      try {
        const picked = await dlgOpen({
          title: pick("选择壁纸目录", "Choose wallpaper folder"),
          multiple: false,
          directory: true,
        });
        if (!picked || request !== bgPickSeq) return;
        const dir = typeof picked === "string" ? picked : picked.path;
        if (!dir) return;
        const cur = getState();
        const patch = { bg: { enabled: true, source: "folder", folder: dir, lastImage: "" } };
        if (cur.glass < 45) patch.glass = 56;
        updateStudio(patch, { skipBgReload: false });
      } catch (e) {
        if (request === bgPickSeq) toast(String(e), true);
      }
    };
    $("ts-bg-rescan").onclick = async () => {
      const st = getState();
      if (!st.bg.folder) return;
      const list = await scanBgFolder(st.bg.folder, false);
      if (list.length) {
        toast(`${pick("已扫描到", "Found")} ${list.length} ${pick("张图片", "images")}`);
        if (!list.includes(bgCurrentPath)) await stepBg(1, false);
        else updateBgStatusUi();
      }
    };
    $("ts-bg-order").onchange = (e) => updateStudio({ bg: { order: e.target.value } }, { skipBgReload: true });
    $("ts-bg-interval").onchange = (e) => {
      updateStudio({ bg: { intervalMin: Number(e.target.value) } }, { skipBgReload: true });
      restartBgTimer();
    };
    $("ts-bg-prev").onclick = () => void stepBg(-1, true);
    $("ts-bg-next").onclick = () => void stepBg(1, true);
    $("ts-bg-op").oninput = (e) => updateStudio({ bg: { opacity: Number(e.target.value) } }, { skipBgReload: true });
    $("ts-bg-blur").oninput = (e) => updateStudio({ bg: { blur: Number(e.target.value) } }, { skipBgReload: true });
    $("ts-bg-dim").oninput = (e) => updateStudio({ bg: { dim: Number(e.target.value) } }, { skipBgReload: true });
    $("ts-bg-scope").onchange = (e) => updateStudio({ bg: { scope: e.target.value } }, { skipBgReload: true });
    $("ts-bg-fit").onchange = (e) => updateStudio({ bg: { fit: e.target.value } }, { skipBgReload: true });

    refreshUi();
  }

  function setRangeFill(el) {
    if (!el) return;
    const min = Number(el.min || 0);
    const max = Number(el.max || 100);
    const val = Number(el.value || 0);
    const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
    el.style.setProperty("--range-pct", `${pct.toFixed(1)}%`);
  }

  function fillOpts(sel, entries, selected) {
    if (!sel) return;
    sel.innerHTML = "";
    for (const [val, label] of entries) {
      const o = document.createElement("option");
      o.value = String(val);
      o.textContent = label;
      if (String(val) === String(selected)) o.selected = true;
      sel.appendChild(o);
    }
  }

  function refreshUi() {
    if (!studioMounted) return;
    const st = getState();
    const setTxt = (id, zh, enText) => { const el = $(id); if (el) el.textContent = pick(zh, enText); };
    setTxt("ts-scenes-title", "全窗场景", "Window scenes");
    setTxt("ts-scene-reset", "恢复原主题", "Restore previous theme");
    setTxt("ts-lbl-scene-opacity", "背景强度", "Wallpaper opacity");
    setTxt("ts-lbl-scene-glass", "面板通透度", "Panel translucency");
    setTxt("ts-lbl-scene-leaves", "动态落叶", "Falling leaves");
    setTxt("ts-scene-motion-note", "跟随系统减少动态效果设置", "Respects reduced motion");
    const active = !!st.scene.id;
    $("ts-scene-reset").hidden = !active;
    $("ts-scene-controls").hidden = !active;
    $("ts-scene-leaf-row").hidden = st.scene.id !== "autumn";
    $("ts-scene-leaves").checked = st.scene.leaves;
    $("theme-studio-root").querySelectorAll(".ts-classic").forEach((el) => { el.hidden = active; });
    for (const scene of SCENES) {
      const button = $("ts-scenes").querySelector(`[data-scene="${scene.id}"]`);
      button.setAttribute("aria-pressed", String(st.scene.id === scene.id));
      button.firstElementChild.textContent = pick(scene.name, scene.en);
    }
    for (const key of ["opacity", "glass"]) {
      const input = $("ts-scene-" + key);
      input.value = String(st.scene[key]);
      setRangeFill(input);
      $("ts-scene-" + key + "-val").textContent = st.scene[key] + "%";
    }
    setTxt("ts-prev-title", "实时外观预览", "Live appearance preview");
    setTxt("ts-prev-cta", "连接设备", "Connect");
    setTxt("ts-prev-ok", "● 已连接", "● Connected");
    setTxt("ts-prev-warn", "需批准", "Approval");
    setTxt("ts-prev-err", "失败", "Error");
    setTxt("ts-lbl-mode", "主题画廊", "Theme gallery");
    setTxt("ts-m-dark", "暗色", "Dark");
    setTxt("ts-m-light", "亮色", "Light");
    setTxt("ts-m-auto", "跟随系统", "Follow system");
    setTxt("ts-lbl-dark-presets", "深色主题", "Dark themes");
    setTxt("ts-lbl-light-presets", "浅色主题", "Light themes");
    setTxt("ts-lbl-dyn", "动态主题与质感", "Dynamic atmosphere & surface");
    setTxt("ts-lbl-atm-tune", "质感、通透与强调色微调", "Surface, glass & accent tuning");
    setTxt("ts-lbl-term-sec", "终端与日志外观", "Terminal & log appearance");
    setTxt("ts-lbl-bg-tune", "显示效果与对齐参数", "Display & alignment tuning");
    setTxt("ts-lbl-atm-int", "氛围强度", "Atmosphere");
    setTxt("ts-lbl-glass", "面板通透度", "Panel translucency");
    setTxt("ts-lbl-glass-blur", "磨砂模糊度", "Frost blur");
    setTxt(
      "ts-lbl-glass-scope",
      "仅作用于窗口内氛围与背景图，不穿透桌面。",
      "Applies to in-window atmosphere & wallpaper only.",
    );
    setTxt("ts-lbl-accent", "强调色微调", "Accent override");
    setTxt("ts-lbl-custom-acc", "自选色", "Custom");
    setTxt("ts-lbl-term", "终端独立配色", "Terminal theme");
    setTxt("ts-lbl-log-transparency", "传输日志透明度", "Transfer log transparency");
    setTxt("ts-log-note", "只调节日志底色。100% 为全透明，文字不随底色变淡。", "Adjusts only the log background. At 100% the text stays opaque.");
    setTxt("ts-log-reset", "跟随主题", "Use theme default");
    setTxt("ts-lbl-bg", "自定义背景图", "Custom background image");
    setTxt("ts-lbl-bg-enable", "启用背景图", "Enable");
    setTxt("ts-lbl-bg-src", "图片来源", "Source");
    setTxt("ts-lbl-src-file", "单张图片", "Single image");
    setTxt("ts-lbl-src-folder", "文件夹轮播", "Folder slideshow");
    setTxt("ts-bg-pick-file", "选择图片…", "Choose image…");
    setTxt("ts-bg-clear-file", "清除", "Clear");
    setTxt("ts-bg-pick-folder", "选择目录…", "Choose folder…");
    setTxt("ts-bg-rescan", "重新扫描", "Rescan");
    setTxt("ts-lbl-bg-order", "顺序", "Order");
    setTxt("ts-lbl-bg-interval", "轮播", "Interval");
    setTxt("ts-bg-prev", "← 上一张", "← Prev");
    setTxt("ts-bg-next", "下一张 →", "Next →");
    setTxt("ts-lbl-bg-op", "不透明度", "Opacity");
    setTxt("ts-lbl-bg-blur", "背景模糊", "Blur");
    setTxt("ts-lbl-bg-dim", "可读性遮罩", "Readability dim");
    setTxt("ts-lbl-bg-scope", "生效范围", "Scope");
    setTxt("ts-lbl-bg-fit", "铺放方式", "Fit");
    setTxt("ts-lbl-bg-anchor", "对齐锚点", "Anchor");

    // Radio & card active states
    document.querySelectorAll('#theme-seg input[name="theme"]').forEach((r) => { r.checked = r.value === st.mode; });
    const resolvedLight = document.documentElement.dataset.resolvedTheme === "light";
    for (const p of [...DARK_PRESETS, ...LIGHT_PRESETS]) {
      const card = document.querySelector(`.ts-card[data-preset="${p.id}"]`);
      if (!card) continue;
      card.querySelector(".ts-card-name").textContent = pick(p.name, p.enName);
      card.querySelector(".ts-card-tag").textContent = pick(p.tag, p.enTag);
      const isActive = (st.mode === "auto")
        ? (p.id === st.darkPreset || p.id === st.lightPreset)
        : (resolvedLight ? p.id === st.lightPreset : p.id === st.darkPreset);
      card.classList.toggle("active", isActive);
    }
    for (const m of ATMOSPHERE_MODES) {
      const card = document.querySelector(`.ts-atm-card[data-atm="${m.id}"]`);
      if (!card) continue;
      card.querySelector(".ts-atm-name").textContent = pick(m.name, m.enName);
      card.querySelector(".ts-atm-desc").textContent = pick(m.desc, m.enDesc);
      card.classList.toggle("active", st.atmosphere === m.id);
    }
    for (const a of ACCENT_SWATCHES) {
      const dot = document.querySelector(`.ts-acc-dot[data-acc="${a.id}"]`);
      if (!dot) continue;
      dot.title = pick(a.name, a.enName);
      dot.classList.toggle("active", st.accent === a.id);
    }
    if ($("ts-custom-acc")) $("ts-custom-acc").value = st.accentHex || "#38bdf8";
    if ($("ts-custom-acc-wrap")) $("ts-custom-acc-wrap").classList.toggle("active", st.accent === "custom");

    $("ts-atm-int").value = String(st.atmIntensity);
    setRangeFill($("ts-atm-int"));
    $("ts-atm-int-val").textContent = `${st.atmIntensity}%`;
    $("ts-glass").value = String(st.glass);
    setRangeFill($("ts-glass"));
    $("ts-glass-val").textContent = `${st.glass}%`;
    $("ts-glass-blur").value = String(st.glassBlur);
    setRangeFill($("ts-glass-blur"));
    $("ts-glass-blur-val").textContent = `${st.glassBlur}px`;

    const transparency = logTransparency(effectiveTheme(st));
    $("ts-log-transparency").value = String(transparency);
    setRangeFill($("ts-log-transparency"));
    $("ts-log-transparency-val").textContent = transparency + "%";
    $("ts-log-reset").disabled = st.logTransparency === null;
    fillOpts($("ts-term-theme"), TERMINAL_THEMES.map((t) => [t.id, pick(t.name, t.enName)]), st.terminalTheme);

    // Background Image Plus UI sync
    $("ts-bg-enable").checked = !!st.bg.enabled;
    $("ts-bg-body").classList.toggle("off", !st.bg.enabled);
    document.querySelectorAll('input[name="ts-bg-src"]').forEach((r) => { r.checked = r.value === st.bg.source; });
    $("ts-bg-file-row").hidden = st.bg.source !== "file";
    $("ts-bg-folder-row").hidden = st.bg.source !== "folder";
    $("ts-bg-file").value = st.bg.file || "";
    $("ts-bg-file").placeholder = pick("未选择图片（支持 PNG / JPG / WebP / GIF）", "No image selected (PNG / JPG / WebP / GIF)");
    $("ts-bg-folder").value = st.bg.folder || "";
    $("ts-bg-folder").placeholder = pick("未选择壁纸文件夹", "No wallpaper folder selected");

    fillOpts($("ts-bg-order"), [
      ["random", pick("随机", "Random")],
      ["sequential", pick("顺序", "Sequential")],
    ], st.bg.order);
    fillOpts($("ts-bg-interval"), [
      [0, pick("仅手动切换", "Manual only")],
      [-1, pick("每次启动切换", "On startup")],
      [5, pick("每 5 分钟", "Every 5 min")],
      [15, pick("每 15 分钟", "Every 15 min")],
      [30, pick("每 30 分钟", "Every 30 min")],
      [60, pick("每 1 小时", "Every 1 hour")],
    ], st.bg.intervalMin);
    fillOpts($("ts-bg-scope"), [
      ["window", pick("全窗口（侧栏与主区）", "Whole window")],
      ["workspace", pick("仅工作区（终端 / 对话）", "Workspace only")],
    ], st.bg.scope);
    fillOpts($("ts-bg-fit"), [
      ["cover", pick("铺满裁切 (Cover)", "Cover")],
      ["contain", pick("完整显示 (Contain)", "Contain")],
      ["auto", pick("居中原图 (Center)", "Original size")],
      ["tile", pick("平铺 (Tile)", "Tile")],
    ], st.bg.fit);

    $("ts-bg-op").value = String(st.bg.opacity);
    setRangeFill($("ts-bg-op"));
    $("ts-bg-op-val").textContent = `${st.bg.opacity}%`;
    $("ts-bg-blur").value = String(st.bg.blur);
    setRangeFill($("ts-bg-blur"));
    $("ts-bg-blur-val").textContent = `${st.bg.blur}px`;
    $("ts-bg-dim").value = String(st.bg.dim);
    setRangeFill($("ts-bg-dim"));
    $("ts-bg-dim-val").textContent = `${st.bg.dim}%`;

    document.querySelectorAll("#ts-anchor-grid .ts-anchor-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.anchor === st.bg.anchor);
    });
    const prev = $("ts-prev-bg");
    if (prev) {
      const curUrl = bgSlotUrls[bgActiveSlot];
      prev.style.backgroundImage = (st.bg.enabled && curUrl) ? `url("${curUrl}")` : "";
    }
    updateBgStatusUi();
  }

  window.addEventListener("resize", () => {
    const a = runtime().atmosphere;
    if (a === "nebula" || a === "matrix") startCanvasFx(a);
  });
  document.addEventListener("visibilitychange", () => {
    const a = runtime().atmosphere;
    if (a === "nebula" || a === "matrix") {
      if (document.hidden) stopCanvasFx();
      else startCanvasFx(a);
    }
  });

  return {
    mountUi,
    refreshUi,
    syncRuntime,
    stepBg,
    destroy() {
      bgLoadSeq++;
      bgPickSeq++;
      stopCanvasFx();
      if (bgRotateTimer) clearInterval(bgRotateTimer);
      if (circadianTimer) clearInterval(circadianTimer);
      clearBgSlots();
    },
  };
}
