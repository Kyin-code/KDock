import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mockDesktop } from "./mock-desktop.mjs";

export async function testRuntimeLayout(browser, url) {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/runtime-graph.small.json", import.meta.url), "utf8"));
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await mockDesktop(page);
  await page.addInitScript((data) => {
    const api = window.__TAURI_INTERNALS__, invoke = api.invoke;
    api.invoke = async (name, args) => {
      if (name === "runtime_analyzer_status") return { installed: true, version: "demo" };
      if (name === "runtime_analyze") { window.runtimeArgs=args; return data; }
      if (name === "plugin:dialog|open") return window.file || "C:/Demo/board.elf";
      return invoke(name, args);
    };
  }, fixture);

  const open = async () => {
    await page.goto(url);
    await page.waitForFunction(() => window.__xferTabs);
    await page.locator('.navitem[data-tab="runtime"]').evaluate((el) => el.click());
    await page.waitForFunction(() => window.rtInit && document.querySelector("#rt-file").onclick);
    await page.click("#rt-file");
    await page.waitForSelector("#rt-nodes .rtfn");
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(180);
  };
  const size = (sel, axis = "offsetHeight") => page.locator(sel).evaluate((el, k) => el[k], axis);
  const drag = async (sel, x, y) => {
    const b = await page.locator(sel).boundingBox();
    assert.ok(b, sel);
    const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + x, cy + y, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(110);
  };
  const dockHeight = () => size('.parampane[data-param="runtime"]');
  const check = async () => {
    const metrics = await page.evaluate(() => {
      const node = (s) => document.querySelector(s);
      const gutterR = node("#gutter-r");
      const dock = node('.parampane[data-param="runtime"]');
      const work = node(".rtwork");
      const dockRect = dock.getBoundingClientRect();
      const workRect = work.getBoundingClientRect();
      const tabs = [...document.querySelectorAll("#rt-dock-bar .rt-dock-tab")].map((b) => b.dataset.rtTab);
      return {
        gutterHidden: getComputedStyle(gutterR).display === "none",
        dockBelowWork: dockRect.top >= workRect.bottom - 6,
        tabOrder: tabs.join(",") === "display,advanced,log",
        canvasH: node("#rt-canvas").clientHeight >= 100,
        dockNoXOverflow: dock.scrollWidth <= dock.clientWidth + 1,
        workNoXOverflow: work.scrollWidth <= work.clientWidth + 1,
      };
    });
    assert.ok(Object.values(metrics).every(Boolean), "Runtime bottom-dock layout checks: " + JSON.stringify(metrics));
  };

  try {
    await open();
    await check();
    assert.ok(await page.locator("#rt-bin-box").isHidden());

    const initial = await dockHeight();
    assert.ok(initial >= 120 && initial <= 280, `unexpected initial dock height: ${initial}`);
    await drag("#rt-log-grip", 0, -48);
    const saved = await dockHeight();
    assert.ok(Math.abs(saved - initial - 48) <= 3, `expected dock drag +48px: ${initial} -> ${saved}`);
    await open();
    assert.ok(Math.abs((await dockHeight()) - saved) <= 2, "dock height should persist across reload");

    await page.click("#rt-dock-toggle");
    assert.ok(await page.locator("#rt-dock-body").isHidden(), "toggle should collapse bottom dock");
    await page.click("#rt-dock-toggle");
    assert.ok(Math.abs((await dockHeight()) - saved) <= 2, "toggle should restore saved dock height");

    await page.dblclick("#rt-log-grip");
    assert.ok(Math.abs((await dockHeight()) - initial) <= 2, "dblclick grip should reset dock height");

    await page.locator("#rt-log-grip").press("ArrowUp");
    assert.ok(Math.abs((await dockHeight()) - (initial + 10)) <= 2);
    await page.locator("#rt-log-grip").press("End");
    await check();
    await page.dblclick("#rt-log-grip");

    // Switch to Log tab & verify monospace log + clear button
    await page.click('.rt-dock-tab[data-rt-tab="log"]');
    await page.waitForSelector("#rt-log:not([hidden])");
    const logStyle = await page.evaluate(() => {
      const s = getComputedStyle(document.querySelector("#rt-log"));
      return { size: parseFloat(s.fontSize), mono: s.fontFamily.includes("monospace") };
    });
    assert.ok(logStyle.size >= 12 && logStyle.mono, "log font check: " + JSON.stringify(logStyle));
    await page.click("#rt-log-clear");
    assert.equal(await page.locator("#rt-log .l").count(), 0);
    assert.ok(await page.locator("#rt-log-clear").isDisabled());

    // Clicking a function node reveals Display Strategy tab & #rt-fn-card
    await page.locator("#rt-nodes .rtfn").first().click();
    await page.waitForSelector("#rt-fn-card .rtdet-row");
    await check();

    await page.keyboard.press("F1");
    await page.waitForSelector("#help-modal:not([hidden])");
    await page.keyboard.press("Escape");

    await page.evaluate(() => { window.file = "C:/Demo/board.HEX"; });
    await page.click("#rt-file");
    await page.waitForSelector("#rt-hex-arch");
    await page.waitForFunction(()=>window.runtimeArgs?.filepath==="board.HEX");
    const args = () => page.evaluate(()=>["blobBase","blobArch","blobEntry"].map(k=>window.runtimeArgs[k]));
    assert.deepEqual(await args(),["","",""]);
    assert.ok(await page.isHidden("#rt-bin-box"));
    await page.selectOption("#rt-hex-arch","ARMEL");
    await page.fill("#rt-hex-entry","0x8001");
    await page.click("#rt-run");
    await page.waitForFunction(()=>window.runtimeArgs?.blobEntry==="0x8001");
    assert.deepEqual(await args(),["","ARMEL","0x8001"]);
    await page.evaluate(() => { window.file = "C:/Demo/other.hex"; });
    await page.click("#rt-file");
    await page.waitForFunction(()=>window.runtimeArgs?.filepath==="other.hex");
    assert.deepEqual(await args(),["","",""]);

    // Selecting a .bin file auto-switches to Advanced tab & reveals #rt-bin-base
    await page.evaluate(() => { window.file = "C:/Demo/board.bin"; });
    await page.click("#rt-file");
    await page.waitForSelector("#rt-bin-base");
    await page.waitForSelector("#rt-run:enabled");

    // Compact viewport check
    await page.setViewportSize({ width: 900, height: 600 });
    await page.waitForTimeout(140);
    await check();

    // High-DPI zoom check
    await page.setViewportSize({ width: 1920, height: 1080 });
    await open();
    await page.locator("#ui-zoom").evaluate((el) => {
      el.value = "1.25";
      el.dispatchEvent(new Event("change"));
    });
    await page.waitForTimeout(280);
    const scale = await page.locator(".rtwork").evaluate((el) => el.getBoundingClientRect().height / el.offsetHeight);
    assert.ok(Math.abs(scale - 1.25) < 0.02);
    const before = await dockHeight();
    await drag("#rt-log-grip", 0, -50);
    assert.ok(Math.abs((await dockHeight()) - before - 40) <= 3);
    await check();
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
