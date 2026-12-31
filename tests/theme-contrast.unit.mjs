import assert from "node:assert/strict";
import {
  DEFAULT_STYLE, LEGACY_STYLES, SCENES, computeGlassTokens,
  effectiveTheme, legacyWallpaper, sanitizeThemeStudio, themeStudioNeedsPersist,
} from "../src/theme-scenes.js";
import { createPrefsStore } from "../src/transfer-prefs.js";
import { readFileSync } from "node:fs";
import { analyzePixels, accentToken, foreground, luminance } from "../src/theme-colors.js";

const css = readFileSync(new URL("../src/theme-palettes.css", import.meta.url), "utf8");
const palettes = [...css.matchAll(/:root([^{}]+)\{([^}]+)\}/g)];
assert.equal(palettes.length, 2 + SCENES.length);
for (const { id } of SCENES) {
  assert.ok(palettes.some(([,selector]) => selector.includes('data-scene="' + id + '"')), id);
}
let minimum = 21;
function check(label, a, b) {
  const x = luminance(a), y = luminance(b);
  const ratio = (Math.max(x,y) + .05) / (Math.min(x,y) + .05);
  assert.ok(ratio >= 4.5, label + " contrast " + ratio);
  minimum = Math.min(minimum, ratio);
}
for (const [, selector, body] of palettes) {
  const tokens = Object.fromEntries([...body.matchAll(/--([\w-]+): ([^;]+);/g)].map(([,key,value]) => [key,value]));
  check(selector + " primary/fg", tokens.primary, tokens["primary-foreground"]);
  check(selector + " fg/bg", tokens.foreground, tokens.background);
  check(selector + " muted/bg", tokens["muted-foreground"], tokens.background);
  check(selector + " primary/bg", tokens.primary, tokens.background);
  check(selector + " fg/card", tokens.foreground, tokens.card);
  for (const status of ["success", "warning", "destructive"]) {
    check(selector + " " + status + "/card", tokens[status], tokens.card);
  }
  for (const required of ["--bar-bg", "--bar-fg", "--bottombar-bg", "--surface-line", "--surface-overlay"]) {
    assert.ok(body.includes(required + ":"), `${selector} must define ${required} for full theme penetration`);
  }
}

const id = "e".repeat(32);
const defaults = sanitizeThemeStudio(null);
assert.equal(defaults.version, 2);
assert.equal(defaults.style, DEFAULT_STYLE);
assert.equal(DEFAULT_STYLE, "kdock");
assert.equal(LEGACY_STYLES.length, 6);
assert.deepEqual(sanitizeThemeStudio({ style: "__proto__", scene: { id } }), defaults);
assert.deepEqual(sanitizeThemeStudio({ scene: { id: "autumn", leaves: false, opacity: 110, glass: 82 } }).scene,
  { id: "autumn", motion: false, opacity: 100, glass: 80 });

// 6 legacy vendor styles migrate idempotently without losing mode, scene, or custom themes.
for (const legacyStyle of LEGACY_STYLES) {
  const raw = {
    version: 2,
    mode: "light",
    style: legacyStyle,
    scene: { id: "autumn", opacity: 78, glass: 55, motion: false },
    custom: [{ id, name: "Desk", mode: "dark", dark: true, hue: 180, saturation: 60, effect: "snow" }],
  };
  const first = sanitizeThemeStudio(raw);
  const second = sanitizeThemeStudio(first);
  assert.equal(first.style, DEFAULT_STYLE, `legacy ${legacyStyle} must normalize to ${DEFAULT_STYLE}`);
  assert.equal(first.mode, "light");
  assert.deepEqual(first.scene, { id: "autumn", opacity: 78, glass: 55, motion: false });
  assert.equal(first.custom.length, 1);
  assert.deepEqual(second, first, `legacy ${legacyStyle} migration must be strictly idempotent`);
  assert.equal(themeStudioNeedsPersist(raw, first), true, `initial migration for ${legacyStyle} should persist once`);
  assert.equal(themeStudioNeedsPersist(first, second), false, `subsequent launch for ${legacyStyle} must not rewrite`);
}

// Glass token helper produces layered translucency below the legacy 66/76% opaque walls
// while preserving >= 4.5:1 worst-case contrast over split black/white photos (#40).
const lightGlass = computeGlassTokens({ id: "autumn", glass: 80 }, true);
const darkGlass = computeGlassTokens({ id: "whale", glass: 80 }, false);
assert.equal(lightGlass.hasImage, true);
assert.ok(parseInt(lightGlass["--glass-work"], 10) < parseInt(lightGlass["--glass-surf"], 10));
assert.ok(parseInt(lightGlass["--glass-surf"], 10) < parseInt(lightGlass["--glass-chrome"], 10));
assert.ok(parseInt(darkGlass["--glass-work"], 10) < parseInt(darkGlass["--glass-surf"], 10));
assert.ok(parseInt(darkGlass["--glass-surf"], 10) < parseInt(darkGlass["--glass-chrome"], 10));
assert.ok(parseInt(lightGlass["--glass-chrome"], 10) >= 60);
assert.ok(parseInt(darkGlass["--glass-chrome"], 10) >= 68);

// Reload zero-rewrite guarantee: migrating a legacy vendor style writes once; 2nd load writes 0 times.
{
  const store = new Map();
  let writes = 0;
  let diskWrites = 0;
  const mockStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { writes += 1; store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
  let savedOnDisk = {
    prefsVersion: 2,
    theme: "light",
    lang: "zh",
    fontScale: "normal",
    zoom: "1",
    font: "system",
    outputDir: "",
    asciiDefault: false,
    shortcuts: {},
    themeStudio: { version: 2, mode: "light", style: "fluent", scene: { id: "autumn", opacity: 80, glass: 60, motion: true }, custom: [] },
  };
  const makeController = () => createPrefsStore({
    invoke: async (cmd, payload) => {
      if (cmd === "ui_prefs_get") return savedOnDisk;
      if (cmd === "ui_prefs_set") { diskWrites += 1; savedOnDisk = payload.prefs; return true; }
      return null;
    },
    getLang: () => "zh",
    getBaud: () => 115200,
    uiFontCustomPrefix: "custom:",
    sanitizeUiFontName: (s) => s,
    applyTheme: () => {},
    splashBgHsl: () => ({ dark: "205 24% 10%", light: "220 43% 97%" }),
    applyThemeStudio: () => {},
    applyLang: () => {},
    applyUiScale: () => {},
    syncUiScaleControls: () => {},
    applyAsciiDefault: () => {},
    storage: mockStorage,
    doc: null,
  });
  await makeController().load();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(writes > 0, "first load should persist normalized themeStudio");
  assert.equal(diskWrites, 1, "first load should persist migrated ui-prefs once");
  const persisted = JSON.parse(mockStorage.getItem("kdock_theme_studio"));
  assert.equal(persisted.style, DEFAULT_STYLE);
  writes = 0;
  diskWrites = 0;
  await makeController().load();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(writes, 0, "second reload must perform 0 localStorage.setItem writes");
  assert.equal(diskWrites, 0, "second reload must perform 0 ui_prefs_set writes");
}

const old = { bg: { file: "old.png", source: "file", enabled: true } };
assert.equal(legacyWallpaper(old), "old.png");
assert.equal(legacyWallpaper({ ...old, scene: { id: "winter" } }), "");
assert.equal(legacyWallpaper(sanitizeThemeStudio(old)), "");
assert.equal(legacyWallpaper({ bg: { ...old.bg, source: "folder" } }), "");
assert.deepEqual(analyzePixels([0,255,0,255,0,255,0,255,255,0,0,0]), { hue:120, saturation:100, dark:false });
assert.throws(() => analyzePixels([0,0,0,0]));
for (const light of [true,false]) {
  for (let hue = 0; hue <= 360; hue += 3) {
    for (const saturation of [0, 50, 100]) {
      const picture = { id, hue, saturation, dark: !light, path:"secret", dataBase64:"secret" };
      const state = sanitizeThemeStudio({ version:2, scene:{ id }, custom:[picture, picture] });
      assert.equal(state.custom.length, 1);
      assert.doesNotMatch(JSON.stringify(state), /secret/);
      assert.deepEqual(sanitizeThemeStudio(state), state);
      const view = effectiveTheme(state);
      assert.equal(view.mode, light ? "light" : "dark");
      const token = accentToken(view, light);
      check("custom label", token, foreground(token));
      check("custom primary", token, light ? "220 20% 97%" : "222 16% 8%");
    }
  }
}
console.log("All window themes and 6 legacy style migrations pass. Minimum contrast", minimum.toFixed(2));
