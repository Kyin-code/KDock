export const TS_ACCENT_HEX = { cyan: "#0ea5e9", indigo: "#6366f1", violet: "#a855f7", teal: "#14b8a6", emerald: "#10b981", rose: "#ec4899", crimson: "#f43f5e", amber: "#f59e0b" };
export const TS_LEGACY_DARK = { slate: "obsidian", ocean: "obsidian", mint: "nord", forest: "nord", twilight: "tokyo", amber: "oscillo", sakura: "mocha" };
export const TS_LEGACY_LIGHT = { slate: "porcelain", ocean: "porcelain", mint: "latte", forest: "latte", twilight: "latte", amber: "paper", sakura: "paper" };

function hexToHslFast(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ""));
  if (!m) return null;
  const r = parseInt(m[1], 16) / 255, g = parseInt(m[2], 16) / 255, b = parseInt(m[3], 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
  const s = d ? d / (l > 0.5 ? 2 - max - min : max + min) : 0;
  const h = d ? (max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60 : 0;
  return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
}

// HSL tokens as used in CSS. Compute contrast in linear sRGB, after accent clamping.
export function luminance(token) {
  const [h, s, l] = token.split(/\s+/).map(parseFloat);
  const a = s / 100 * Math.min(l / 100, 1 - l / 100);
  function channel(n) {
    const k = (n + h / 30) % 12;
    const c = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }
  return 0.2126 * channel(0) + 0.7152 * channel(8) + 0.0722 * channel(4);
}

export function foreground(primary) {
  const y = luminance(primary);
  return (y + .05) / .05 >= 1.05 / (y + .05) ? "0 0% 0%" : "0 0% 100%";
}

export function accentToken(view, light) {
  const hex = view.accent === "custom" ? view.accentHex : TS_ACCENT_HEX[view.accent];
  const hsl = hex && hexToHslFast(hex);
  if (!hsl) return "";
  const l = light ? Math.min(46, Math.max(30, hsl.l)) : Math.max(62, Math.min(78, hsl.l));
  return `${hsl.h} ${Math.max(48, hsl.s)}% ${l}%`;
}
