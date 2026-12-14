import assert from "node:assert/strict";
import { mockDesktop } from "./mock-desktop.mjs";
import { HELP_GROUPS } from "../src/help-content.js";
import { summaries } from "../src/help-summaries.js";

export async function testContextHelp(browser, url) {
  const known = new Set(HELP_GROUPS.flatMap(group => group.items.map(item => item.id)));
  const covered = new Set();
  const profiles = [
    [1366,768,1,"zh"], [900,600,1,"en"], [1920,1080,1.25,"zh"],
    [2560,1440,1.5,"en"], [3840,2160,1.75,"zh"],
  ];
  for (const [width,height,zoom,lang] of profiles) {
    const page = await browser.newPage({ viewport: {width, height}, reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await mockDesktop(page, {scene:{id:lang === "zh" ? "autumn" : "whale"}}, lang);
    await page.addInitScript(z => localStorage.setItem("kdock_ui_zoom", String(z)), zoom);
    await page.goto(url);
    await page.waitForFunction(() => window.__xferTabs);
    assert.equal(await page.evaluate(() => window.kdockUiScale()), zoom);
    const nav = async id => {
      await page.locator('.navitem[data-tab="' + id + '"]').evaluate(b => b.click());
      await page.waitForFunction(tab => document.documentElement.dataset.tab === tab, id);
    };
    const tip = page.locator(".context-help");
    const modal = page.locator("#help-modal");
    const trigger = page.locator('.tb-menu-btn:visible').last();
    const title = page.locator('[data-help-topic="help-scope-timebase"] .help-label');
    const selected = async topic => {
      await modal.locator("#" + topic + ".target").waitFor();
      assert.ok(await modal.locator("#" + topic).evaluate(el => {
        const item = el.getBoundingClientRect(), doc = el.closest(".helpdoc").getBoundingClientRect();
        return item.top >= doc.top - 2 && item.top < doc.bottom;
      }), topic + " outside the help viewport at " + zoom);
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "hidden" });
    };
    const hover = async () => {
      await title.hover();
      await tip.waitFor();
      const r = await tip.boundingBox();
      assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.width <= width && r.y + r.height <= height, JSON.stringify(r));
      assert.equal(await tip.locator("p").innerText(), summaries["help-scope-timebase"][lang === "en" ? 1 : 0]);
    };
    await nav("scope");
    await hover();
    await tip.locator("button").hover();
    await page.waitForTimeout(300);
    assert.ok(await tip.isVisible());
    await tip.locator("button").click();
    await selected("help-scope-timebase");
    assert.ok(await page.locator('[data-help-topic="help-scope-timebase"]:focus').count());
    await trigger.click();
    const topics = page.locator(".tb-menu-pop [data-topic]");
    assert.equal(await topics.count(), 6);
    await page.locator('[data-topic="help-scope-measure"]').click();
    await selected("help-scope-measure");
    if (width === 1366) {
      assert.equal(await page.locator(".help-f1, #cmd-help, #rt-help").count(), 0);
      await title.hover();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(700);
      assert.ok(await tip.isHidden());
      await title.click();
      assert.ok(await modal.isHidden());
      await page.waitForSelector("#sc-tb");
      await page.focus("#sc-tb");
      await page.waitForSelector('#sc-tb[aria-describedby="context-help-description"]');
      await page.keyboard.press("F1");
      await selected("help-scope-timebase");
      await page.waitForSelector("#sc-tb:focus");
      await hover();
      await page.keyboard.press("Escape");
      assert.ok(await tip.isHidden() && await page.isVisible("#sc-tb"));
      await page.locator("#sc-wave-auto").evaluate(el => el.checked = true);
      await page.mouse.move(0, 0);
      await title.hover();
      await page.waitForTimeout(750);
      if (await tip.isVisible()) {
        const plot = await page.locator("#sc-plot-wrap").boundingBox();
        const box = await tip.boundingBox();
        assert.ok(box.x + box.width <= plot.x || box.x >= plot.x + plot.width ||
          box.y + box.height <= plot.y || box.y >= plot.y + plot.height, "Tip obscures live waveform");
      }
      await page.locator("#sc-wave-auto").evaluate(el => el.checked = false);
      await page.click("#tb-settings");
      await page.click('[data-set="theme"]');
      await page.keyboard.press("F1");
      await selected("help-settings-theme");
      assert.equal(await page.getAttribute("#settings-search","aria-expanded"), "false");
      await page.click('[data-set="shortcuts"]');
      const record = page.locator('[data-action="app.help"] .shortcutkey');
      await record.click();
      await page.keyboard.press("Control+F8");
      await page.keyboard.press("Control+F8");
      await selected("help-settings-shortcuts");
      await page.click("#settings-close");
      await hover();
      assert.equal(await tip.locator("kbd").innerText(), "Ctrl+F8");
      await page.keyboard.press("Control+F8");
      await selected("help-scope-timebase");
      await page.click("#tb-settings");
      await page.click('[data-set="shortcuts"]');
      await record.click();
      await page.keyboard.press("Backspace");
      await page.click("#settings-close");
      await hover();
      assert.ok(await tip.locator("kbd").isHidden());
      await page.keyboard.press("Escape");
      await nav("link");
      await page.click("#more-panel > summary");
      await page.locator('[data-help-topic="help-transfer-ascii"] .help-label').hover();
      await tip.locator("button").click();
      await selected("help-transfer-ascii");
    }
    if (width === 900) {
      for (const tab of ["link","agent","cmds","kb","upgrade","runtime","flash","files","adb","env","chart","seq","scope","capture","logic","usb","batch","calc","datacalc","debug"]) {
        await nav(tab);
        if (tab === "chart") await page.waitForSelector("#ch-p-title-ch", {state:"attached"});
        await trigger.click();
        assert.ok(await page.locator(".tb-menu-pop:visible").evaluate(el => {
          const rect = el.getBoundingClientRect();
          return el.scrollWidth <= el.clientWidth + 1 && rect.left >= 0 &&
            rect.right <= innerWidth && rect.bottom <= innerHeight;
        }), tab + " menu overflows the window");
        const ids = await topics.evaluateAll(items => items.map(el => el.dataset.topic));
        assert.ok(ids.length > 0 && ids.length === new Set(ids).size, tab + " missing or duplicate topics");
        for (const id of ids) covered.add(id);
        assert.ok(!(await topics.allTextContents()).some(s => /[\u4e00-\u9fff]/.test(s)), tab + " untranslated topics");
        await page.keyboard.press("Escape");
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  for (const [id, translations] of Object.entries(summaries)) {
    assert.ok(known.has(id), id + " missing help document");
    assert.ok(covered.has(id), id + " missing from the menu");
    assert.ok(translations.length === 2 && translations.every(Boolean), id + " missing translation");
  }
  console.log("Context help passed for", covered.size, "topics across", profiles.length, "window profiles");
}
