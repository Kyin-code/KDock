// An optional overlay. Keep the user's palette, atmosphere and wallpaper intact.
export const SCENES = [
  { id: "autumn", name: "秋枫湖畔", en: "Maple Lake", preset: "paper" },
  { id: "summer", name: "夏日礁岸", en: "Summer Reef", preset: "porcelain" },
  { id: "winter", name: "冬日雪人", en: "Winter Snowman", preset: "latte" },
  { id: "railgun", name: "学园都市 · 超电磁炮", en: "Academy City · Railgun", preset: "tokyo", dark: true },
  { id: "meadow", name: "草甸秋千", en: "Meadow Swing", preset: "mint" },
  { id: "raincat", name: "雨窗眠猫", en: "Rainy Cat Café", preset: "paper" },
  { id: "lantern", name: "萤火汤泉", en: "Firefly Springs", preset: "emerald", dark: true },
  { id: "whale", name: "云海鲸梦", en: "Whale Reverie", preset: "mocha", dark: true },
];

export function normalizeScene(raw) {
  const percent = (value, fallback, max) => Number.isFinite(value)
    ? Math.max(0, Math.min(max, Math.round(value))) : fallback;
  return {
    id: SCENES.find((s) => s.id === raw?.id)?.id || "",
    opacity: percent(raw?.opacity, 86, 100),
    glass: percent(raw?.glass, 47, 80),
    leaves: raw?.leaves === true,
  };
}

// null follows the scene or classic glass setting until manually overridden.
export function normalizeLogTransparency(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
}

export function logTransparency(view) {
  const value = normalizeLogTransparency(view.logTransparency);
  if (value !== null) return value;
  if (view.scene.id) return view.terminalTheme === "follow" ? 100 : 15;
  if (view.glass > 0 && (view.atmosphere !== "none" || view.bg.enabled)) {
    return 100 - Math.round(96 - Math.min(view.glass, 100) * 0.9);
  }
  return 0;
}

// This is a rendering view only. Never persist it over the classic theme.
export function effectiveTheme(st) {
  const scene = SCENES.find((s) => s.id === st.scene?.id);
  if (!scene) return st;
  return {
    ...st,
    mode: scene.dark ? "dark" : "light",
    [scene.dark ? "darkPreset" : "lightPreset"]: scene.preset,
    atmosphere: "none",
    accent: "",
    glass: st.scene.glass,
    glassBlur: Math.max(1, Math.round(9 - st.scene.glass * 0.115)),
    bg: { ...st.bg, enabled: false, scope: "window" },
  };
}
