export const SCENES = [
  { id: "autumn", name: "秋枫湖畔", en: "Maple Lake", effect: "leaves" },
  { id: "summer", name: "夏日礁岸", en: "Summer Reef", effect: "bubbles" },
  { id: "winter", name: "冬日雪人", en: "Winter Snowman", effect: "snow" },
  { id: "railgun", name: "学园都市 · 超电磁炮", en: "Academy City · Railgun", effect: "arcs", dark: true },
  { id: "meadow", name: "草甸秋千", en: "Meadow Swing", effect: "seeds" },
  { id: "raincat", name: "雨窗眠猫", en: "Rainy Cat Café", effect: "rain" },
  { id: "lantern", name: "萤火汤泉", en: "Firefly Springs", effect: "fireflies", dark: true },
  { id: "whale", name: "云海鲸梦", en: "Whale Reverie", effect: "stars", dark: true },
];

export const DEFAULT_STYLE = "kdock";
export const LEGACY_STYLES = Object.freeze(["fluent", "apple", "material", "carbon", "atlassian", "ant"]);
export const managedId = id => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
const clamp = (value, fallback, max) => Number.isFinite(value)
  ? Math.max(0, Math.min(max, Math.round(value))) : fallback;
const mode = (value, fallback) => ["light", "dark", "auto"].includes(value) ? value : fallback;

export function normalizeScene(raw) {
  return {
    id: SCENES.some(s => s.id === raw?.id) || managedId(raw?.id) ? raw.id : "",
    opacity: clamp(raw?.opacity, 86, 100),
    glass: clamp(raw?.glass, 47, 80),
    motion: raw?.motion ?? (raw?.id === "autumn" && "leaves" in raw ? raw.leaves === true : true),
  };
}

// Build the persisted record from a whitelist. Legacy 6-vendor styles migrate
// idempotently to the unified native KDock system while keeping mode, scene,
// and custom wallpapers intact. Paths and image bytes never enter v2.
export function sanitizeThemeStudio(raw, fallback = "dark") {
  const scene = normalizeScene(raw?.scene);
  scene.motion = scene.motion === true;
  const custom = [];
  const seen = new Set();
  if (raw?.version === 2 && Array.isArray(raw.custom)) {
    for (const item of raw.custom) {
      if (!managedId(item?.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      custom.push({
        id: item.id, name: typeof item.name === "string" ? item.name.trim().slice(0, 48) : "",
        mode: mode(item.mode, "auto"), dark: item.dark === true,
        hue: clamp(item.hue, 215, 360), saturation: clamp(item.saturation, 65, 100),
        effect: SCENES.some(s => s.effect === item.effect) ? item.effect : "none",
      });
    }
  }
  if (managedId(scene.id) && !seen.has(scene.id)) scene.id = "";
  return {
    version: 2,
    mode: mode(raw?.mode, mode(fallback, "dark")),
    scene,
    custom,
    style: DEFAULT_STYLE,
  };
}

// Returns true only when normalizing raw persisted state actually changed it
// (e.g. legacy v1 or legacy vendor style migration), preventing redundant disk
// writes on subsequent launches once normalized.
export function themeStudioNeedsPersist(raw, normalized) {
  if (!raw || typeof raw !== "object") return false;
  try {
    return JSON.stringify(raw) !== JSON.stringify(normalized);
  } catch {
    return true;
  }
}

// Compute layered glass translucency tokens (GH-#40): keeps readable contrast
// over worst-case split black/white wallpapers while opening up clear visual
// depth between chrome, side rails, workspace, cards, content wells, inputs,
// and raised dialogs.
export function computeGlassTokens(scene, resolvedLight) {
  const hasImage = !!scene?.id;
  const glassVal = hasImage ? clamp(scene?.glass, 47, 80) : 0;
  const g = glassVal / 100;
  const blurVal = glassVal > 0 ? Math.max(4, Math.round(6 + g * 12)) : 0;
  const ratio = glassVal / 80;
  const chromeFloor = resolvedLight ? 60 : 68;
  const surfFloor = resolvedLight ? 58 : 66;
  const workFloor = resolvedLight ? 48 : 54;
  const chromeCover = Math.round(96 - (96 - chromeFloor) * ratio);
  const surfCover = Math.round(95 - (95 - surfFloor) * ratio);
  const workCover = Math.round(94 - (94 - workFloor) * ratio);
  const nav = Math.round(92 - g * 92);
  const fill = Math.max(0, Math.ceil(100 * (surfCover - nav) / Math.max(1, 100 - nav)));
  return {
    hasImage,
    glassVal,
    "--glass-chrome": `${chromeCover}%`,
    "--glass-surf": `${surfCover}%`,
    "--glass-work": `${workCover}%`,
    "--glass-nav": `${nav}%`,
    "--glass-nav-fill": `${fill}%`,
    "--glass-card": `${Math.round(92 - g * (resolvedLight ? 77 : 72))}%`,
    "--glass-content": `${Math.round(94 - g * 90)}%`,
    "--glass-input": `${Math.round(94 - g * 66)}%`,
    "--glass-input-focus": `${Math.round(97 - g * 48)}%`,
    "--glass-modal": `${Math.round(95 - g * 30)}%`,
    "--glass-blur": `${blurVal}px`,
    "--glass-sat": (1 + g * 0.72).toFixed(2),
    "--glass-edge-a": (0.08 + g * 0.24).toFixed(2),
    "--glass-shadow-a": (0.06 + g * 0.16).toFixed(2),
  };
}

export function legacyWallpaper(raw) {
  const bg = raw?.bg;
  return raw?.version !== 2 && !normalizeScene(raw?.scene).id && bg?.enabled === true &&
    (!bg.source || bg.source === "file") && typeof bg.file === "string" ? bg.file.trim() : "";
}

// Shared with splash.html. The stored solid mode survives scene selection.
export function effectiveTheme(raw) {
  const st = sanitizeThemeStudio(raw);
  const picture = SCENES.find(s => s.id === st.scene.id) || st.custom.find(s => s.id === st.scene.id);
  const resolved = picture?.mode && picture.mode !== "auto"
    ? picture.mode : picture?.dark ? "dark" : "light";
  return {
    ...st, picture, mode: picture ? resolved : raw?.mode,
    lightPreset: "solid", darkPreset: "solid",
  };
}
