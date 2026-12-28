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
// Sample the composited pixels, including the image, glass and backdrop filters.
// A palette-only assertion cannot detect gray-on-gray text over a split photograph.
async function checkImageContrast(page, open) {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator('.navitem[data-tab="batch"]').evaluate(el => el.click());
  await page.waitForSelector("#bt-in-col");
  const cases = [
    { left: "#000", right: "#fff", mode: "light" },
    { left: "#fff", right: "#000", mode: "dark" },
    { left: "#000", right: "#000", mode: "dark" },
    { left: "#fff", right: "#fff", mode: "light" },
  ];
  let min = 21;
  for (const picture of cases) {
    await open();
    const data = await page.evaluate(({ left, right }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = left;
      ctx.fillRect(0, 0, 278, 360);
      ctx.fillStyle = right;
      ctx.fillRect(278, 0, 362, 360);
      return canvas.toDataURL().split(",")[1];
    }, picture);
    await page.setInputFiles("#ts-file", { name: "split.png", mimeType: "image/png", buffer: Buffer.from(data,"base64") });
    await page.waitForSelector("#ts-name");
    await page.click(".ts-editor button[type=submit]");
    assert.equal(await page.getAttribute("html", "data-resolved-theme"), picture.mode);
    for (const [opacity, glass] of [[86,47], [100,60], [100,80]]) {
      if (opacity !== 86) await open();
      await page.evaluate(values => {
        for (const [key, value] of Object.entries(values)) {
          const el = document.getElementById("ts-scene-" + key);
          el.value = value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }, { opacity, glass });
      await page.click("#settings-close");
      await page.mouse.move(0, 0);
      const shot = await page.screenshot({ animations: "disabled" });
      const samples = await page.evaluate(async png => {
        const image = new Image();
        image.src = "data:image/png;base64," + png;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const lum = rgb => {
          const [r,g,b] = rgb.map(c => c <= 10 ? c / 3294.6 : ((c / 255 + .055) / 1.055) ** 2.4);
          return .2126*r + .7152*g + .0722*b;
        };
        const selectors = ["link","agent","talk","runtime"].map(id =>
          '.navitem[data-tab="' + id + '"]:not(.active) > span:first-of-type');
        return [...selectors, "#tb-page", ".tb-name", "#stats", "#bt-in-status", "#bt-out-status"].map(selector => {
          const el = document.querySelector(selector);
          const { x, y, width, height } = el.getBoundingClientRect();
          if (!width || !height || !el.textContent.trim() || y < 0 || y + height > image.height) {
            throw new Error("Text not visible: " + selector);
          }
          const pixels = ctx.getImageData(x,y,width,height).data;
          const counts = new Map();
          for (let i = 0; i < pixels.length; i += 4) {
            const key = pixels[i] * 65536 + pixels[i+1] * 256 + pixels[i+2];
            counts.set(key, (counts.get(key) || 0) + 1);
          }
          const [color] = [...counts].sort((a,b) => b[1] - a[1])[0];
          const bg = [color >> 16, color >> 8 & 255, color & 255];
          ctx.clearRect(0,0,1,1);
          ctx.fillStyle = getComputedStyle(el).color;
          ctx.fillRect(0,0,1,1);
          const [r,g,b,a] = ctx.getImageData(0,0,1,1).data;
          const fg = [r,g,b].map((v,k) => bg[k] + (v - bg[k]) * a / 255);
          const x1 = lum(fg), x2 = lum(bg);
          return { selector, bg, fg, ratio: (Math.max(x1,x2)+.05)/(Math.min(x1,x2)+.05) };
        });
      }, shot.toString("base64"));
      for (const sample of samples) {
        assert.ok(sample.ratio >= 4.5, JSON.stringify({ picture, opacity, glass, ...sample }));
        min = Math.min(min, sample.ratio);
      }
    }
  }
  console.log("Minimum screenshot contrast", min.toFixed(2));
}

const initial = {
  mode: "auto", darkPreset: "nord", atmosphere: "matrix",
  bg: { enabled: true, source: "folder", folder: "example", intervalMin: 5, scope: "workspace" },
};
assert.equal(effectiveTheme(sanitizeThemeStudio(initial)).mode, "auto");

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
  await page.waitForFunction(() => window.__xferTabs && window.receive);
  assert.doesNotMatch(await page.locator("body").innerText(), /TypeError|ReferenceError/);
  const originalHeight = (await page.locator("#rx").boundingBox()).height;
  await open();
  for (const { id, dark, effect } of SCENES) {
    await choose(id);
    const moving = () => page.locator("#kd-scene i").first().evaluate(e => getComputedStyle(e).animationName);
    const animation = await moving();
    assert.notEqual(animation, "none");
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await moving(), "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    if (id === "autumn") {
      await page.click(".ts-controls .ts-switch-track");
      assert.equal(await moving(), "none");
      await page.click(".ts-controls .ts-switch-track");
      assert.equal(await moving(), "kd-leaf");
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
        noCustom: !document.querySelector("#kd-bg-layer,#kd-work-bg-layer,#kd-dyn-canvas"),
        effect: root.dataset.effect,
      };
    });
    assert.ok(state.full && state.noCustom && state.path.includes(id), JSON.stringify(state));
    assert.equal(state.width, 1536);
    assert.equal(state.effect, effect);
    assert.equal(state.mode, dark ? "dark" : "light");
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
      await page.locator("#xfer-rename-modal .kdbox").evaluate(async box => {
        await Promise.all(box.getAnimations().map(animation => animation.finished));
      });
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
        assert.equal(surface.opacity, "1", surface.sel);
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

    localStorage.removeItem("kdock_theme_studio"); // Force restoration from the native prefs stub.
  });
  await page.reload();
  await page.waitForFunction(() => window.__xferTabs && document.documentElement.dataset.scene === "autumn");
  assert.equal(await page.locator("#kd-scene").evaluate((el) => getComputedStyle(el).opacity), "0.74");
  await open();
  assert.equal(await page.inputValue("#ts-scene-glass"), "40");
  assert.equal(await page.locator("#rx").evaluate(el => getComputedStyle(el).opacity), "1");
  const theme = () => page.evaluate(() => JSON.parse(localStorage.getItem("kdock_theme_studio")));
  const colors = () => page.evaluate(() => {
    const css = getComputedStyle(document.documentElement);
    return ["--background", "--primary", "--foreground", "--surface-1"].map(k => css.getPropertyValue(k));
  });
  const before = await colors();
  for (const style of ["fluent","material","apple","atlassian","carbon","ant"]) {
    await page.click('#ts-styles [data-style="' + style + '"]');
    assert.equal((await theme()).style, style);
    assert.deepEqual(await colors(), before);
    assert.equal((await theme()).scene.id, "autumn");
  }
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await page.setInputFiles("#ts-file", { name:"sample.png", mimeType:"image/png", buffer:Buffer.from(pixel,"base64") });
  await page.waitForSelector("#ts-name");
  await page.fill("#ts-name", "<test>");
  await page.selectOption("#ts-mode", "light");
  await page.selectOption("#ts-effect", "snow");
  await page.click(".ts-editor button[type=submit]");
  const saved = await theme();
  assert.equal(saved.custom[0].name, "<test>");
  assert.equal(saved.style, "ant");
  assert.doesNotMatch(JSON.stringify(saved), /dataBase64|png|atmosphere|folder|darkPreset|path/);
  assert.equal(await page.getAttribute("html","data-effect"),"snow");
  assert.equal(await page.getAttribute("html","data-resolved-theme"),"light");
  await page.reload();
  await page.waitForFunction(() => window.__xferTabs && document.querySelector("#kd-scene").style.getPropertyValue("--scene-image"));
  await open();
  await page.click(".ts-edit");
  await page.click("#ts-delete");
  await page.click("#ts-delete");
  await page.waitForFunction(() => !document.documentElement.dataset.scene);
  assert.equal((await theme()).custom.length,0);

  for (const type of ["drop","paste"]) {
    await page.evaluate(({type, pixel}) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(pixel), s => s.charCodeAt(0))], "test.png", {type:"image/png"}));
      document.getElementById("ts-import").dispatchEvent(type === "paste"
        ? new ClipboardEvent(type, { bubbles:true, clipboardData: transfer })
        : new DragEvent(type, { bubbles:true, dataTransfer: transfer }));
    }, {type, pixel});
    await page.waitForSelector("#ts-name");
    await page.click(".ts-editor button[type=submit]");
  }
  assert.equal((await theme()).custom.length,2);
  await page.evaluate(() => sessionStorage.removeItem(document.documentElement.dataset.scene));
  await page.reload();
  await page.waitForFunction(() => window.__xferTabs && !document.documentElement.dataset.scene);
  assert.equal((await theme()).scene.id, "");

  for (const file of ["missing.png","old.png"]) {
    await page.evaluate(file => {
      sessionStorage.prefs = JSON.stringify({ themeStudio: { mode:"dark", bg:{ enabled:true, source:"file", file } } });
    }, file);
    await page.reload();
    await page.waitForFunction(count => window.__xferTabs && Number(sessionStorage.uploads) === count, file === "missing.png" ? 4 : 5);
    if (file !== "missing.png") await page.waitForSelector("html[data-scene]");
    assert.equal(!!(await theme()).scene.id, file !== "missing.png");
    await page.reload();
    await page.waitForFunction(() => window.__xferTabs);
    assert.equal(await page.evaluate(() => Number(sessionStorage.uploads)), file === "missing.png" ? 4 : 5);
    assert.equal(await page.evaluate(() => {
      const prefs = JSON.parse(sessionStorage.prefs);
      const hsl = getComputedStyle(document.documentElement).getPropertyValue("--background").trim().split(/\s+/).map(parseFloat);
      return JSON.stringify(prefs.splashBgHsl) === JSON.stringify(hsl);
    }), true);
  }
  await checkImageContrast(page, open);
  assert.deepEqual(errors, []);
  console.log("Window themes, style isolation, managed images, migration, motion and layout passed");
} finally {
  await browser?.close();
  await server.close();
}
