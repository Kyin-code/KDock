import assert from "node:assert/strict";
import { SCENES, STYLES, effectiveTheme, legacyWallpaper, sanitizeThemeStudio } from "../src/theme-scenes.js";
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
  check(selector, tokens.primary, tokens["primary-foreground"]);
  check(selector, tokens.foreground, tokens.background);
  check(selector, tokens["muted-foreground"], tokens.background);
  check(selector, tokens.primary, tokens.background);
  if (selector.includes("light")) {
    for (const status of ["success", "warning"]) check(selector + status, tokens[status], tokens.card);
  }
}

const id = "e".repeat(32);
const defaults = sanitizeThemeStudio(null);
assert.equal(defaults.version, 2);
assert.equal(defaults.style, "fluent");
assert.deepEqual(Object.keys(STYLES).sort(), ["ant", "apple", "atlassian", "carbon", "fluent", "material"]);
assert.deepEqual(sanitizeThemeStudio({ style: "__proto__", scene: { id } }), defaults);
assert.deepEqual(sanitizeThemeStudio({ scene: { id: "autumn", leaves: false, opacity: 110, glass: 82 } }).scene,
  { id: "autumn", motion: false, opacity: 100, glass: 80 });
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
      check("custom primary", token, light ? "214 34% 97%" : "222 20% 8%");
    }
  }
}
console.log("All window themes pass. Minimum contrast", minimum.toFixed(2));
