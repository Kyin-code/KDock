// Splash still imports these names for pre-studio installations.
export const TS_LEGACY_DARK = {}, TS_LEGACY_LIGHT = {};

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
  const picture = view.picture;
  if (!picture || !Number.isFinite(picture.hue)) return "";
  const hue = picture.hue, sat = Math.max(18, Math.min(100, Number(picture.saturation) || 0));
  // Clamp against the dimmest solid surface as well as the button label.
  let l = light ? 45 : 62;
  while (l >= 0 && l <= 100) {
    const token = `${hue} ${sat}% ${l}%`;
    const y = luminance(token);
    if (light ? (.78 + .05) / (y + .05) >= 4.5 : (y + .05) / (.04 + .05) >= 4.5) return token;
    l += light ? -1 : 1;
  }
  return "";
}

// Weighted 3-bit RGB histogram ignores transparent pixels and tiny bright highlights.
export function analyzePixels(bytes) {
  const buckets = new Map();
  let total = 0, brightness = 0, best;
  for (let i = 0; i < bytes.length; i += 4) {
    const r = bytes[i], g = bytes[i+1], b = bytes[i+2], a = bytes[i+3] / 255;
    if (!a) continue;
    const key = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
    const bucket = buckets.get(key) || { weight: 0, r: 0, g: 0, b: 0 };
    buckets.set(key, bucket);
    bucket.r += r * a; bucket.g += g * a; bucket.b += b * a;
    bucket.weight += a;
    if (!best || bucket.weight > best.weight) best = bucket;
    brightness += (.2126 * r + .7152 * g + .0722 * b) * a;
    total += a;
  }
  if (!best) throw new Error("Empty wallpaper");
  const [r, g, b] = [best.r, best.g, best.b].map(v => v / (best.weight * 255));
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
  const s = d ? d / (l > 0.5 ? 2 - max - min : max + min) : 0;
  const h = d ? (max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60 : 0;
  return { hue: Math.round(h), saturation: Math.round(s * 100), dark: brightness / total < 134 };
}
