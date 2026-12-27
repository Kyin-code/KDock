import { mockDesktop } from "./mock-desktop.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { sanitizeThemeStudio } from "../src/theme-studio.js";
import { effectiveTheme, SCENES } from "../src/theme-scenes.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const shots = process.env.KDOCK_SCENE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const executablePath = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
const initial = sanitizeThemeStudio({
  mode: "auto", darkPreset: "nord", lightPreset: "mint", accent: "indigo",
  atmosphere: "matrix", glass: 38, glassBlur: 6,
  bg: { enabled: true, source: "folder", folder: "example", intervalMin: 5, scope: "workspace" },
});
assert.equal(effectiveTheme(initial), initial);
assert.equal(initial.logTransparency, null);
assert.equal(sanitizeThemeStudio({ logTransparency: 200 }).logTransparency, 100);
assert.equal(sanitizeThemeStudio({ logTransparency: -1 }).logTransparency, 0);
assert.deepEqual(sanitizeThemeStudio({ scene: { id: "../bad", opacity: 200, glass: -2, leaves: 1 } }).scene,
  { id: "", opacity: 100, glass: 0, leaves: false });

const server = await createServer({
  root, server: { host: "127.0.0.1", port: 0, strictPort: false }, logLevel: "error",
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "dark" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.stack || e.message));
  page.setDefaultTimeout(10000);
  await mockDesktop(page, initial);
  const splash = await page.context().newPage();
  const open = async () => {
    await page.click("#tb-settings");
    await page.click('.modaltab[data-set="theme"]');
    await page.waitForSelector("#ts-scenes");
  };
  const shot = async (file) => {
    if (shots) await page.screenshot({ path: resolve(shots, file + ".png"), animations: "disabled" });
  };
  const choose = async (id) => {
    await page.click(`#ts-scenes [data-scene="${id}"]`);
    await page.waitForSelector(`html[data-scene="${id}"] #kd-scene`);
  };
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
  await page.waitForFunction(() => window.__xferTabs && window.finishRead && window.receive);
  assert.doesNotMatch(await page.locator("body").innerText(), /TypeError|ReferenceError/);
  const originalHeight = (await page.locator("#rx").boundingBox()).height;
  await open();
  for (const { id, dark } of SCENES) {
    await choose(id);
    if (id === "autumn") {
      await page.evaluate(() => window.finishRead());
      await page.click("#ts-scene-leaf-row .ts-switch-track");
      await page.waitForSelector("html[data-falling-leaves]");
      const moving = () => page.locator("#kd-scene i").first().evaluate((e) => getComputedStyle(e).animationName);
      assert.equal(await moving(), "kd-leaf");
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(await moving(), "none");
      await shot("settings");
    }
    await page.click("#settings-close");
    const state = await page.evaluate(async () => {
      const root = document.documentElement;
      const layer = document.getElementById("kd-scene");
      const image = new Image();
      image.src = getComputedStyle(layer).backgroundImage.slice(5, -2);
      await image.decode();
      return {
        width: image.naturalWidth, path: image.src, mode: root.dataset.theme,
        full: layer.offsetHeight === document.getElementById("ui-root").clientHeight &&
          layer.offsetWidth === document.getElementById("ui-root").clientWidth,
        noCustom: document.getElementById("kd-bg-layer").hidden && document.getElementById("kd-work-bg-layer").hidden,
        leaves: root.hasAttribute("data-falling-leaves"), atm: root.dataset.atm,
      };
    });
    assert.ok(state.full && state.noCustom && state.path.includes(id), JSON.stringify(state));
    assert.equal(state.width, 1536);
    assert.equal(state.leaves, id === "autumn");
    assert.equal(state.mode, dark ? "dark" : "light");
    assert.equal(state.atm, "none");
    await splash.goto(new URL("splash.html", page.url()).href);
    const colors = (p) => p.evaluate(() => {
      const root = document.documentElement, css = getComputedStyle(root);
      return [root.dataset.resolvedTheme, ...["--surface-1", "--foreground", "--primary"].map(k => css.getPropertyValue(k).trim())];
    });
    assert.deepEqual(await colors(splash), await colors(page));
    assert.equal(await splash.evaluate(() => performance.getEntriesByType("resource").some(r => r.name.includes(".webp"))), false);
    assert.equal((await page.locator("#rx").boundingBox()).height, originalHeight);
    await shot(id);
    // Check the actual connection menu and dynamically created rename form,
    // as well as the persistent dialogs. Only the backdrop may be blurred.
    if (id === "autumn" || id === "whale") {
      await page.locator(".xfer-tab.active").click({button: "right"});
      const menu = await page.locator(".xfer-ctxmenu").evaluate(el => getComputedStyle(el).backgroundColor);
      await page.locator(".xfer-ctxmenu button").first().click();
      await page.fill("#xfer-rename-input", "Demo");
      const surfaces = await page.evaluate(() => {
        const css = sel => getComputedStyle(document.querySelector(sel));
        const boxes = ["#xfer-rename-modal .kdbox", "#ag-dlg .dlgbox", "#app-update-dlg .dlgbox",
          "#settings-modal .modalbox", "#help-modal .modalbox", "#more-panel .panelbox"];
        return boxes.map(sel => {
          const style = css(sel);
          return {sel, color:style.backgroundColor, opacity:style.opacity, filter:style.filter, backdrop:style.backdropFilter};
        });
      });
      for (const surface of surfaces) {
        assert.equal(surface.color, menu, surface.sel);
        assert.match(surface.color, / \/ 0\.\d+\)$/, surface.sel + " must follow scene transparency");
        assert.equal(surface.opacity, "1");
        assert.equal(surface.filter, "none");
        assert.match(surface.backdrop, /blur\(/);
      }
      await shot(id + "-dialog");
      await page.keyboard.press("Escape");
      await page.waitForSelector("#xfer-rename-modal", {state: "detached"});
    }
    if (id === "autumn") {
      await page.evaluate(() => {
        for (const text of ["[INFO] System ready", "Vref = 3.28 V", "Temp = 25.6 °C"]) {
          window.receive({ payload: { text, ts_ms: Date.now() } });
        }
      });
      const row = page.locator("#rx .rxline").filter({ hasText: "3.28" }).first();
      await row.waitFor();
      assert.equal(await row.evaluate((el) => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
      assert.equal(await page.locator("#rx .rx-level").first().textContent(), "[INFO]");
      assert.equal(await page.locator("html").evaluate(el => el.style.getPropertyValue("--log-opacity")), "0%");
      await shot("autumn-data");
      await page.click("#clear");
      for (const [tab,selectors] of [
        ["flash",[".fl-card","#fl-tools-box"]],
        ["runtime",["#rt-log"]],
        ["batch",["#bt-in-col","#bt-in","#bt-out"]],
        ["calc",["#calc-view",".calcpadcard"]],
        ["datacalc",[".dcsection","#calc-file-out"]],
        ["talk",["#talk-create","#talk-feed"]],
      ]) {
        await page.locator('.navitem[data-tab="'+tab+'"]').evaluate(el => el.click());
        await page.waitForSelector(selectors[0],{state:"attached"});
        await page.waitForFunction(tab=>document.documentElement.dataset.tab===tab,tab);
        for (const selector of selectors) {
          await page.waitForFunction(sel=>{
            const node=document.querySelector(sel);
            if(!node)return false;
            const color=getComputedStyle(node).backgroundColor;
            const ctx=document.createElement("canvas").getContext("2d");
            ctx.fillStyle=color;
            ctx.fillRect(0,0,1,1);
            return ctx.getImageData(0,0,1,1).data[3] < 255;
          },selector).catch(()=>{throw Error(tab+" opaque surface "+selector);});
        }
      }
      await page.locator('.navitem[data-tab="link"]').evaluate(el=>el.click());
    }
    await open();
  }
  await splash.close();
  await choose("autumn");
  await page.setViewportSize({ width: 900, height: 600 });
  await shot("small");
  assert.ok(await page.locator("#theme-studio-root").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.evaluate(() => {
    for (const [id, value] of [["opacity", 74], ["glass", 40]]) {
      const input = document.getElementById("ts-scene-" + id);
      input.value = String(value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const log = document.getElementById("ts-log-transparency");
    log.value = "72";
    log.dispatchEvent(new Event("input", { bubbles: true }));
    localStorage.removeItem("kdock_theme_studio"); // Force restoration from the native prefs stub.
  });
  await page.reload();
  await page.waitForFunction(() => window.__xferTabs && document.documentElement.dataset.scene === "autumn");
  assert.equal(await page.locator("#kd-scene").evaluate((el) => getComputedStyle(el).opacity), "0.74");
  await open();
  assert.equal(await page.inputValue("#ts-scene-glass"), "40");
  assert.equal(await page.inputValue("#ts-log-transparency"), "72");
  assert.equal(await page.textContent("#ts-log-transparency-val"), "72%");
  assert.equal(await page.locator("html").evaluate(el => el.style.getPropertyValue("--log-opacity")), "28%");
  assert.equal(await page.locator("#rx").evaluate(el => getComputedStyle(el).opacity), "1");
  await page.click("#ts-log-reset");
  assert.equal(await page.inputValue("#ts-log-transparency"), "100");
  assert.ok(await page.isChecked("#ts-scene-leaves"));
  await page.click("#ts-scene-reset");
  await page.waitForSelector("html[data-atm=matrix] #kd-work-bg-layer:not([hidden])");
  const restored = await page.evaluate(() => JSON.parse(localStorage.getItem("kdock_theme_studio")));
  assert.deepEqual(restored, {
    ...initial, scene: { id: "", opacity: 74, glass: 40, leaves: true },
    bg: { ...initial.bg, lastImage: "example/pixel.png" },
  });
  assert.deepEqual(errors, []);
  console.log("Window scenes, motion preferences, layout, persistence and wallpaper restoration passed");
} finally {
  await browser?.close();
  await server.close();
}
