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
assert.deepEqual(sanitizeThemeStudio({ scene: { id: "../bad", opacity: 200, glass: -2, leaves: 1 } }).scene,
  { id: "", opacity: 100, glass: 0, leaves: false });

const server = await createServer({
  root, server: { host: "127.0.0.1", port: 0, strictPort: false }, logLevel: "error",
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.stack || e.message));
  page.setDefaultTimeout(10000);
  await page.addInitScript((initial) => {
    localStorage.setItem("kdock_lang", "zh");
    let seq = 0;
    const callbacks = new Map();
    const session = { id: "test", ws: "default", title: "新对话" };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback(fn) { callbacks.set(++seq, fn); return seq; },
      unregisterCallback(id) { callbacks.delete(id); },
      async invoke(cmd, args) {
        if (cmd === "plugin:event|listen" && args.event === "link://data") {
          window.receive = callbacks.get(args.handler);
        }
        if (cmd.startsWith("plugin:event|")) return ++seq;
        if (cmd === "ui_prefs_get") return JSON.parse(sessionStorage.getItem("prefs")) || { themeStudio: initial };
        if (cmd === "ui_prefs_set") sessionStorage.setItem("prefs", JSON.stringify(args.prefs));
        if (cmd === "list_ports") return [{ port_name: "COM7" }];
        if (cmd === "adb_status") return { ok: false, path: "", version: "" };
        if (cmd === "agent_config_get") return { providers: [] };
        if (cmd === "agent_speed_get") return {};
        if (cmd === "runtime_analyzer_status") return { installed: false };
        if (["agent_skills", "mcp_list", "agent_tools", "agent_tools_list", "agent_workspaces"].includes(cmd)) return [];
        if (cmd === "agent_sessions") return [session];
        if (cmd === "agent_session_load") return { meta: session, events: [] };
        if (cmd === "get_stats") return { connected: false, tx_bytes: 0, rx_bytes: 0, log_lines: 0 };
        if (cmd === "get_log" || cmd === "net_interfaces") return [];
        if (cmd === "default_save_dir") return "D:/KDock";
        if (cmd === "bg_list_images") return ["example/pixel.png"];
        if (cmd === "bg_load_image") {
          if (!sessionStorage.getItem("delayTest")) {
            sessionStorage.setItem("delayTest", "1");
            await new Promise((done) => { window.finishRead = done; });
          }
          return { path: args.path, mime: "image/png", b64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
        }
        return null;
      },
    };
  }, initial);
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
    assert.equal((await page.locator("#rx").boundingBox()).height, originalHeight);
    await shot(id);
    if (id === "autumn") {
      await page.evaluate(() => {
        for (const text of ["[INFO] System ready", "Vref = 3.28 V", "Temp = 25.6 °C"]) {
          window.receive({ payload: { text, ts_ms: Date.now() } });
        }
      });
      const row = page.locator("#rx .rxline").filter({ hasText: "3.28" }).first();
      await row.waitFor();
      assert.notEqual(await row.evaluate((el) => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
      await shot("autumn-data");
      await page.click("#clear");
    }
    await open();
  }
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
