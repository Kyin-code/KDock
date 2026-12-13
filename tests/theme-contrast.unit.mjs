import assert from "node:assert/strict";
import { SCENES } from "../src/theme-scenes.js";
import { readFileSync } from "node:fs";
import { TS_ACCENT_HEX, accentToken, foreground, luminance } from "../src/theme-colors.js";

const css = readFileSync(new URL("../src/theme-palettes.css", import.meta.url), "utf8");
const palettes = [...css.matchAll(/:root([^{}]+)\{([^}]+)\}/g)];
assert.equal(palettes.length, 16 + SCENES.length);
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
  if (selector.includes("scene")) continue;
  const light = selector.includes("light");
  if (light) for (const status of ["success","warning"]) check(selector + status, tokens[status], tokens.card);
  for (const accent of Object.keys(TS_ACCENT_HEX)) {
    const color = accentToken({ accent }, light);
    check(selector + accent, color, foreground(color));
  }
  for (const accentHex of ["#ffffff", "#000000", "#808080", "#ff0080", "#008396"]) {
    const color = accentToken({ accent: "custom", accentHex }, light);
    check(selector + accentHex, color, foreground(color));
  }
}
console.log("All themes and accents pass. Minimum contrast", minimum.toFixed(2));
