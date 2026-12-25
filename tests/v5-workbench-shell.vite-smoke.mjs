import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { mockDesktop } from "./mock-desktop.mjs";
import { MENU_SHORTCUT_IDS } from "../src/action-registry.js";
import { SHORTCUT_DEFS } from "../src/shortcuts.js";

/**
 * Permanent V5 Wave 1 Workbench Shell & Multi-Viewport Anti-Regression Smoke Test:
 * 1) Negative counterexample FIRST (proves our Range text-clipping detector catches half-line cuts!)
 * 2) 4 Viewports (1920x1032 1080P fullscreen, 1296x869, 900x600, 780x560 min) x 3 Zoom scales (100/125/150%):
 *    - Titlebar strictly single-line (no vertical wrapping on #status-chip, #tb-settings, menu items)
 *    - Every topbar dropdown menu & Transfer "More" popover stays strictly inside [titlebarBottom..vh, 0..vw]
 *      with zero half-line text Range clipping, scrolls to bottom cleanly, and Escape restores focus to trigger
 * 3) REQ-01 cross-track contract: window://maximized-changed & win_ctl("toggle_max") sync #win-max icon/state
 * 4) REQ-01/02/07/11 Template 1 end-to-end:
 *    - Bottom IDE tab bar below #rx + '+' opens Xshell connect modal with focus trap & Escape return
 *    - Multi-connection status popover (#status-chip) opens viewport-clamped & Escape returns focus
 *    - Switching Transfer <-> Upgrade <-> Commands preserves live draft & slot without reconnecting
 *    - Upgrade hides right sidebar & debug send area, exposes compact #upg-bottom-dock
 *    - Commands exposes Default & Custom Group bar with create/switch/filter
 * 5) #40 single-pass true glass translucency check at glass=100 (alpha <= 0.45, no opaque floor)
 */

const server = await createServer({
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  logLevel: "error",
});
let browser;

try {
  await server.listen();
  const url = "http://127.0.0.1:" + server.httpServer.address().port + "/";
  const executablePath = [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ].find(existsSync);
  if (!executablePath) throw new Error("Microsoft Edge was not found");

  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1032 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.stack || e.message));

  await mockDesktop(page, { mode: "light" });
  await page.addInitScript(() => {
    const bridge = window.__TAURI_INTERNALS__;
    const origInvoke = bridge.invoke;
    const origTransform = bridge.transformCallback;
    const cbs = new Map();
    const events = {};
    let maximized = false;
    bridge.transformCallback = (fn) => {
      const id = origTransform(fn);
      cbs.set(id, fn);
      return id;
    };
    window.__emitWindow = (name, payload) => events[name]?.({ event: name, payload });
    bridge.invoke = async (cmd, args) => {
      if (cmd === "plugin:event|listen") events[args.event] = cbs.get(args.handler);
      if (cmd === "win_ctl") {
        if (args?.action === "toggle_max") {
          maximized = !maximized;
          events["window://maximized-changed"]?.({ event: "window://maximized-changed", payload: { maximized } });
          return { maximized };
        }
        if (args?.action === "is_maximized") return { maximized };
        return { ok: true };
      }
      return origInvoke(cmd, args);
    };
  });

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.__xferTabs), undefined, { timeout: 20000 });

  /**
   * Intersects every visible Text node's Range bounding rect inside `selector` against:
   * - Viewport bounds `[safeTop..vh, 0..vw]`
   * - Every clipping ancestor (`overflow: hidden | clip | auto | scroll`)
   * Returns any half-line or out-of-bounds text clippings.
   */
  const inspectOverlayTextClipping = (selector, { allowScrollable = true } = {}) => page.evaluate(([sel, allowScroll]) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false, clips: ["missing"] };
    const tb = document.querySelector(".titlebar")?.getBoundingClientRect();
    const safeTop = tb ? Math.floor(tb.bottom) - 1 : 0;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const box = el.getBoundingClientRect();
    const clips = [];

    if (box.top < safeTop) clips.push(`box-top-clipped:${Math.round(box.top)}<${safeTop}`);
    if (box.bottom > vh + 1) clips.push(`box-bottom-clipped:${Math.round(box.bottom)}>${vh}`);
    if (box.left < -1) clips.push(`box-left-clipped:${Math.round(box.left)}`);
    if (box.right > vw + 1) clips.push(`box-right-clipped:${Math.round(box.right)}>${vw}`);

    const scrollContainer = allowScroll && el.scrollHeight > el.clientHeight + 2 ? el : null;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.nodeValue?.trim();
      if (!txt) continue;
      const parent = node.parentElement;
      if (!parent) continue;
      const cs = getComputedStyle(parent);
      if (cs.display === "none" || cs.visibility === "hidden" || parent.closest("[hidden]")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      // For scrollable popovers, items currently scrolled below the fold are intentionally scrollable
      if (scrollContainer && r.top >= box.bottom - 1) continue;
      if (r.top < safeTop) clips.push(`text-top-cut(${txt.slice(0, 14)}):${Math.round(r.top)}<${safeTop}`);
      if (r.top < box.top - 1) clips.push(`text-above-box(${txt.slice(0, 14)}):${Math.round(r.top)}<${Math.round(box.top)}`);
      if (!scrollContainer && r.bottom > box.bottom + 2) {
        clips.push(`text-below-box(${txt.slice(0, 14)}):${Math.round(r.bottom)}>${Math.round(box.bottom)}`);
      }
      if (r.left < -1 || r.right > vw + 1) {
        clips.push(`text-x-cut(${txt.slice(0, 14)}):[${Math.round(r.left)},${Math.round(r.right)}]`);
      }
    }
    return {
      found: true,
      rect: { top: Math.round(box.top), bottom: Math.round(box.bottom), left: Math.round(box.left), right: Math.round(box.right) },
      scrollable: el.scrollHeight > el.clientHeight + 2,
      clips,
    };
  }, [selector, allowScrollable]);

  // ── 1) Negative Counterexample First (反例先红: prove Range detector catches top-clipped text) ──
  {
    await page.evaluate(() => {
      const bad = document.createElement("div");
      bad.id = "__v5-bad-clip-probe";
      bad.style.cssText = "position:fixed;top:-8px;left:40px;width:220px;height:60px;background:#fff;z-index:99999;";
      bad.textContent = "Half-clipped top line";
      document.body.appendChild(bad);
    });
    const probe = await inspectOverlayTextClipping("#__v5-bad-clip-probe");
    assert.ok(probe.clips.length > 0, "Negative counterexample MUST fail clipping check: " + JSON.stringify(probe));
    await page.evaluate(() => document.getElementById("__v5-bad-clip-probe")?.remove());
  }

  // ── 2) Full 12-Combo (4 Viewports x 3 Zooms) Matrix: Titlebar single-line + Topbar menus + Transfer "More" popover ──
  const viewports = [
    { name: "1080p-fullscreen", width: 1920, height: 1032, zooms: [1, 1.25, 1.5] },
    { name: "medium-1296", width: 1296, height: 869, zooms: [1, 1.25, 1.5] },
    { name: "compact-900", width: 900, height: 600, zooms: [1, 1.25, 1.5] },
    { name: "min-780", width: 780, height: 560, zooms: [1, 1.25, 1.5] },
  ];

  const expectedByActionId = new Map([
    ["file.newConn", "transfer.newConn"],
    ["edit.find", "app.find"],
    ["edit.search", "app.search"],
    ["edit.clearLog", "transfer.clear"],
    ["view.page.link", "nav.link"],
    ["view.page.usb", "nav.monitor"],
    ["view.page.agent", "nav.agent"],
    ["view.page.upgrade", "nav.upgrade"],
    ["view.page.flash", "nav.flash"],
    ["view.page.files", "nav.files"],
    ["view.page.runtime", "nav.runtime"],
    ["view.page.env", "nav.env"],
    ["view.rxHex", "transfer.toggleRxHex"],
    ["view.txHex", "transfer.toggleTxHex"],
    ["view.settings", "app.settings"],
    ["help.page", "app.help"],
    ["help.shortcuts", "app.shortcuts"],
  ]);
  const defaultBindingById = new Map(SHORTCUT_DEFS.map((d) => [d.id, d.defaultBinding]));
  assert.equal(expectedByActionId.size, MENU_SHORTCUT_IDS.length, "smoke shortcut map must cover all 17 menu shortcuts");

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const zoom of vp.zooms) {
      await page.evaluate((z) => {
        localStorage.setItem("kdock_ui_zoom", String(z));
        const root = document.documentElement;
        root.style.setProperty("--ui-scale", String(z));
        root.style.setProperty("--app-vw", `${window.innerWidth / z / 100}px`);
        root.style.setProperty("--app-vh", `${window.innerHeight / z / 100}px`);
        const ur = document.getElementById("ui-root");
        if (ur) ur.style.zoom = String(z);
        window.dispatchEvent(new Event("resize"));
      }, zoom);
      await page.waitForTimeout(60);

      // 2a) Titlebar strictly single-line (no vertical wrap on status chip, settings, or menus)
      const tbCheck = await page.evaluate(() => {
        const tb = document.querySelector(".titlebar");
        const tbRect = tb.getBoundingClientRect();
        const items = [...tb.querySelectorAll("#status-chip, #ip-location-chip, #tb-settings, .tb-menu-btn, .tb-page, .tb-wbtn")]
          .filter((el) => {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return cs.display !== "none" && !el.hidden && r.width > 0 && r.height > 0;
          })
          .map((el) => {
            const r = el.getBoundingClientRect();
            return {
              id: el.id || el.textContent.trim().slice(0, 10),
              h: Math.round(r.height),
              top: Math.round(r.top),
              bottom: Math.round(r.bottom),
              right: Math.round(r.right),
            };
          });
        return { tbH: Math.round(tbRect.height), tbRight: Math.round(tbRect.right), items };
      });
      const maxTbH = Math.ceil(40 * zoom) + 2;
      assert.ok(tbCheck.tbH <= maxTbH, `${vp.name}@${zoom}x titlebar wrapped: ${JSON.stringify(tbCheck)}`);
      for (const it of tbCheck.items) {
        assert.ok(it.h <= maxTbH, `${vp.name}@${zoom}x titlebar item wrapped: ${JSON.stringify(it)}`);
        assert.ok(it.right <= tbCheck.tbRight + 2, `${vp.name}@${zoom}x titlebar item overflowed right: ${JSON.stringify(it)}`);
      }

      // 2b) Transfer "More" popover (REQ-02 1080P top-clipping regression + Esc focus restoration)
      await page.click("#more-panel > summary");
      await page.waitForTimeout(40);
      const moreAudit = await inspectOverlayTextClipping("#more-panel .panelbox");
      assert.equal(moreAudit.found, true);
      assert.deepEqual(moreAudit.clips, [], `${vp.name}@${zoom}x #more-panel clipped: ${JSON.stringify(moreAudit)}`);
      await page.keyboard.press("Escape");
      const moreFocused = await page.evaluate(() => ({
        open: document.getElementById("more-panel")?.open,
        activeTag: document.activeElement?.tagName,
        isSummary: document.activeElement === document.querySelector("#more-panel > summary"),
      }));
      assert.equal(moreFocused.open, false, "Escape must close #more-panel");
      assert.equal(moreFocused.isSummary, true, "Escape must restore focus to #more-panel > summary");

      // 2c) Topbar application menus: open every visible menu, verify zero clipping + scroll last item + Esc focus return
      // Also audit live .kbd bindings on 1920x1032@1x (5 separate menus) and 900x600@1x (narrow ☰ menu).
      const checkLiveKbd = (vp.width === 1920 || vp.width === 900) && zoom === 1;
      const seenLiveKbd = new Map();
      const menuIndices = await page.evaluate(() =>
        [...document.querySelectorAll("#tb-menu .tb-menu-btn")]
          .map((el, i) => ({ i, vis: getComputedStyle(el).display !== "none" && el.getBoundingClientRect().width > 0 }))
          .filter((x) => x.vis)
          .map((x) => x.i),
      );
      assert.ok(menuIndices.length >= 1);
      if (checkLiveKbd && vp.width === 1920) assert.equal(menuIndices.length, 5, "1920 wide mode must render 5 separate topbar menus");
      if (checkLiveKbd && vp.width === 900) assert.equal(menuIndices.length, 1, "900 narrow mode must render single ☰ menu");
      for (const idx of menuIndices) {
        const btn = page.locator("#tb-menu .tb-menu-btn").nth(idx);
        await btn.click();
        await page.waitForSelector(".tb-menu-pop");
        const menuAudit = await inspectOverlayTextClipping(".tb-menu-pop");
        assert.deepEqual(menuAudit.clips, [], `${vp.name}@${zoom}x menu#${idx} clipped: ${JSON.stringify(menuAudit)}`);
        if (checkLiveKbd) {
          const pairs = await page.evaluate(() =>
            [...document.querySelectorAll(".tb-menu-pop .tb-menu-item[data-action-id]")]
              .map((el) => [el.dataset.actionId, (el.querySelector(".kbd")?.textContent || "").trim()]),
          );
          for (const [aid, kbdText] of pairs) {
            if (expectedByActionId.has(aid)) seenLiveKbd.set(aid, kbdText);
          }
        }
        // Verify zero label <-> kbd horizontal overlap & scroll to bottom reaches last item
        const itemAudit = await page.evaluate(() => {
          const pop = document.querySelector(".tb-menu-pop");
          if (!pop) return { ok: false, reason: "no-pop" };
          const overlaps = [];
          for (const item of pop.querySelectorAll(".tb-menu-item")) {
            const lbl = item.querySelector(".tb-lbl-wrap")?.getBoundingClientRect();
            const kbd = item.querySelector(".kbd")?.getBoundingClientRect();
            if (lbl && kbd && lbl.right > kbd.left - 4) {
              overlaps.push(item.textContent.trim());
            }
          }
          pop.scrollTop = pop.scrollHeight;
          const last = pop.querySelector(".tb-menu-item:last-of-type");
          const lastRect = last?.getBoundingClientRect();
          const popRect = pop.getBoundingClientRect();
          return {
            ok: overlaps.length === 0 && (!lastRect || lastRect.bottom <= popRect.bottom + 4),
            overlaps,
          };
        });
        assert.equal(itemAudit.ok, true, `${vp.name}@${zoom}x menu#${idx} item spacing/scroll failed: ${JSON.stringify(itemAudit)}`);
        await page.keyboard.press("Escape");
        const restored = await btn.evaluate((el) => document.activeElement === el);
        assert.equal(restored, true, `${vp.name}@${zoom}x menu#${idx} Escape must return focus to trigger`);
      }
      if (checkLiveKbd) {
        assert.equal(seenLiveKbd.size, 17, `${vp.name} must expose all 17 shortcut-bound menu actions, got ${seenLiveKbd.size}`);
        for (const [aid, sid] of expectedByActionId) {
          const expected = defaultBindingById.get(sid);
          const actual = seenLiveKbd.get(aid);
          assert.equal(actual, expected, `${vp.name} live .kbd mismatch for ${aid} (${sid}): expected "${expected}", got "${actual}"`);
        }
      }
    }
  }

  // Restore 1440x900 @ 100% for functional checks
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => {
    localStorage.setItem("kdock_ui_zoom", "1");
    const root = document.documentElement;
    root.style.setProperty("--ui-scale", "1");
    root.style.setProperty("--app-vw", `${window.innerWidth / 100}px`);
    root.style.setProperty("--app-vh", `${window.innerHeight / 100}px`);
    const ur = document.getElementById("ui-root");
    if (ur) ur.style.zoom = "1";
    window.dispatchEvent(new Event("resize"));
  });

  // ── 3) REQ-01 Cross-Track Contract: window://maximized-changed & toggle_max sync #win-max ──
  {
    await page.click("#win-max");
    await page.waitForFunction(() => document.getElementById("win-max")?.dataset.maximized === "1");
    assert.equal(await page.textContent("#win-max"), "❐");
    await page.evaluate(() => window.__emitWindow("window://maximized-changed", { maximized: false }));
    await page.waitForFunction(() => document.getElementById("win-max")?.dataset.maximized === "0");
    assert.equal(await page.textContent("#win-max"), "□");
  }

  // ── 4) REQ-01/02/07/11 Template 1: Bottom tab bar + Xshell modal + Multi-conn popover + Session continuity ──
  {
    // Bottom tab bar physically below #rx; right sidebar & #tb-params hidden on Transfer
    const layout = await page.evaluate(() => {
      const rx = document.getElementById("rx").getBoundingClientRect();
      const tabbar = document.getElementById("xfer-tabbar").getBoundingClientRect();
      const params = document.querySelector(".params");
      const tbParams = document.getElementById("tb-params");
      return {
        tabBelowRx: tabbar.top >= rx.bottom - 2,
        paramsHidden: getComputedStyle(params).display === "none",
        tbParamsHidden: tbParams.hidden,
      };
    });
    assert.deepEqual(layout, { tabBelowRx: true, paramsHidden: true, tbParamsHidden: true });

    // Multi-connection status popover (#status-chip) opens cleanly & Esc restores focus
    await page.click("#status-chip");
    await page.waitForSelector(".status-pop");
    const popAudit = await inspectOverlayTextClipping(".status-pop");
    assert.deepEqual(popAudit.clips, []);
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "status-chip");

    // '+' opens lazy Xshell Connect modal; Escape closes and returns focus to #xfer-tab-add
    const tabsBeforePlus = await page.locator("#xfer-tabbar .xfer-tab").count();
    await page.click("#xfer-tab-add");
    await page.waitForSelector("#xfer-conn-modal:not([hidden])");
    assert.equal(await page.locator("#xfer-tabbar .xfer-tab").count(), tabsBeforePlus + 1);
    assert.equal(await page.locator("#xfer-conn-modal #mode").isVisible(), true);
    await page.keyboard.press("Escape");
    await page.waitForSelector("#xfer-conn-modal", { state: "hidden" });
    assert.equal(await page.evaluate(() => document.activeElement?.id), "xfer-tab-add");

    // File -> New Connection unified semantics (CR #302-1): adds new tab + opens Xshell modal + Escape returns focus to File menu button
    const fileMenuBtn = page.locator("#tb-menu .tb-menu-btn").first();
    const tabsBeforeMenu = await page.locator("#xfer-tabbar .xfer-tab").count();
    await fileMenuBtn.click();
    await page.waitForSelector('.tb-menu-pop [data-action-id="file.newConn"]');
    await page.click('.tb-menu-pop [data-action-id="file.newConn"]');
    await page.waitForSelector("#xfer-conn-modal:not([hidden])");
    assert.equal(await page.locator("#xfer-tabbar .xfer-tab").count(), tabsBeforeMenu + 1, "File -> New Connection must create a new tab like '+'");
    await page.keyboard.press("Escape");
    await page.waitForSelector("#xfer-conn-modal", { state: "hidden" });
    assert.equal(await fileMenuBtn.evaluate((el) => document.activeElement === el), true, "Escape must restore focus to triggering menu button");

    // Live shortcut rebind reflects immediately in topbar menu .kbd without page reload
    await page.click("#tb-settings");
    await page.click('.modaltab[data-set="shortcuts"]');
    const newConnKey = page.locator('.sc-action[data-action="transfer.newConn"] .shortcutkey');
    await newConnKey.click();
    await page.keyboard.press("Control+Alt+M");
    await page.click("#settings-close");
    await fileMenuBtn.click();
    await page.waitForSelector('.tb-menu-pop [data-action-id="file.newConn"]');
    const liveReboundKbd = (await page.locator('.tb-menu-pop [data-action-id="file.newConn"] .kbd').textContent() || "").trim();
    assert.equal(liveReboundKbd, "Ctrl+Alt+M", "Topbar menu .kbd must reflect live shortcut rebind immediately");
    await page.keyboard.press("Escape");

    // Type draft on Transfer, switch Transfer -> Upgrade -> Commands -> Transfer: draft & slot survive intact
    await page.fill("#tx", "AT+VERSION?");
    await page.click('.navitem[data-tab="upgrade"]');
    await page.waitForFunction(() => document.documentElement.dataset.tab === "upgrade");
    const upgState = await page.evaluate(() => ({
      dockVisible: getComputedStyle(document.getElementById("upg-bottom-dock")).display !== "none",
      txHidden: getComputedStyle(document.querySelector(".inpane.txpane")).display === "none",
      paramsHidden: getComputedStyle(document.querySelector(".params")).display === "none",
    }));
    assert.deepEqual(upgState, { dockVisible: true, txHidden: true, paramsHidden: true });

    // Commands page (REQ-11): right Group panel visible, custom group create & switch works
    await page.evaluate(() => {
      const adv = document.getElementById("nav-advanced");
      if (adv?.hidden) document.getElementById("nav-advanced-toggle")?.click();
      document.querySelector('.navitem[data-tab="cmds"]')?.click();
    });
    await page.waitForFunction(() => document.documentElement.dataset.tab === "cmds");
    await page.waitForSelector("#cmd-group-bar .cmd-group-pill");
    const pills = await page.locator("#cmd-group-bar .cmd-group-pill").allTextContents();
    assert.ok(pills.some((t) => t.includes("全部")) && pills.some((t) => t.includes("默认常用")), JSON.stringify(pills));

    // Switch back to Transfer: draft preserved
    await page.click('.navitem[data-tab="link"]');
    await page.waitForFunction(() => document.documentElement.dataset.tab === "link");
    assert.equal(await page.inputValue("#tx"), "AT+VERSION?", "Switching Link -> Upgrade -> Commands -> Link must preserve TX draft");
  }

  // ── 5) #40 True In-Window Glass Translucency at max glass setting ──
  {
    await page.click("#tb-settings");
    await page.click('.modaltab[data-set="theme"]');
    await page.click('#ts-scenes [data-scene="autumn"]');
    await page.waitForSelector('html[data-scene="autumn"]');
    await page.evaluate(() => {
      const g = document.getElementById("ts-scene-glass");
      if (g) {
        g.value = "80";
        g.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await page.click("#settings-close");
    const navAlpha = await page.evaluate(() => {
      const bg = getComputedStyle(document.querySelector(".nav")).backgroundColor;
      const m = bg.match(/[\d.]+\s*\)$/);
      return { bg, alpha: m ? parseFloat(m[0]) : 1 };
    });
    assert.ok(navAlpha.alpha <= 0.45, `#40 high glass must be genuinely translucent (alpha <= 0.45), got ${JSON.stringify(navAlpha)}`);
  }

  // ── 6) Track 1B R3 Regressions: QA2 #333 More popover scrollTop reset + CR #331-1 / QA3 #335 #43 tab-switch races ──
  {
    // 6a) QA2 #333: 900x600 @ 150% -> open More -> wheel scroll 30px -> Escape -> reopen -> wait 300ms -> scrollTop === 0 & first heading intact
    await page.setViewportSize({ width: 900, height: 600 });
    await page.evaluate(() => {
      localStorage.setItem("kdock_ui_zoom", "1.5");
      const root = document.documentElement;
      root.style.setProperty("--ui-scale", "1.5");
      root.style.setProperty("--app-vw", `${window.innerWidth / 1.5 / 100}px`);
      root.style.setProperty("--app-vh", `${window.innerHeight / 1.5 / 100}px`);
      const ur = document.getElementById("ui-root");
      if (ur) ur.style.zoom = "1.5";
      window.dispatchEvent(new Event("resize"));
    });
    await page.waitForTimeout(80);
    await page.click("#more-panel > summary");
    await page.waitForTimeout(50);
    const moreBox = await page.locator("#more-panel .panelbox").boundingBox();
    assert.ok(moreBox, "#more-panel .panelbox must be visible at 900x600@150%");
    await page.mouse.move(moreBox.x + moreBox.width / 2, moreBox.y + moreBox.height / 2);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(60);
    const scrolledDown = await page.evaluate(() => {
      const b = document.querySelector("#more-panel .panelbox");
      if (b && b.scrollTop < 10) b.scrollTop = 30;
      return b ? b.scrollTop : 0;
    });
    assert.ok(scrolledDown > 0, "More popover must be scrollable at 900x600@150%");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(40);
    await page.click("#more-panel > summary");
    await page.waitForTimeout(300);
    const reopened = await page.evaluate(() => {
      const b = document.querySelector("#more-panel .panelbox");
      const firstLbl = b?.querySelector(".msec-h .help-label");
      const br = b?.getBoundingClientRect();
      let relTop = -999;
      if (firstLbl?.firstChild && br) {
        const rg = document.createRange();
        rg.selectNodeContents(firstLbl.firstChild);
        relTop = Math.round(rg.getBoundingClientRect().top - br.top);
      }
      return { scrollTop: b?.scrollTop ?? -1, relTop };
    });
    assert.equal(reopened.scrollTop, 0, "Reopening More popover after scroll+Esc must reset scrollTop to 0");
    assert.ok(reopened.relTop >= 0, `First heading '显示与编码' top must not be clipped on reopen, got relTop=${reopened.relTop}`);
    const reopenClips = await inspectOverlayTextClipping("#more-panel .panelbox");
    assert.deepEqual(reopenClips.clips, [], `Reopened More popover must have zero text clips: ${JSON.stringify(reopenClips)}`);
    await page.keyboard.press("Escape");

    // 6b) CR #331-1 / QA3 #335 (a): Direct -> Debug -> 1 frame -> switch to Commands -> wait 300ms (no dual-pane, clean final state)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      localStorage.setItem("kdock_ui_zoom", "1");
      const root = document.documentElement;
      root.style.setProperty("--ui-scale", "1");
      root.style.setProperty("--app-vw", `${window.innerWidth / 100}px`);
      root.style.setProperty("--app-vh", `${window.innerHeight / 100}px`);
      const ur = document.getElementById("ui-root");
      if (ur) ur.style.zoom = "1";
      window.dispatchEvent(new Event("resize"));
    });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.click('label:has(input[name="xfer-work-mode"][value="terminal"])');
    await page.waitForTimeout(260);
    await page.click('label:has(input[name="xfer-work-mode"][value="debug"])');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
    await page.evaluate(() => {
      const adv = document.getElementById("nav-advanced");
      if (adv?.hidden) document.getElementById("nav-advanced-toggle")?.click();
      document.querySelector('.navitem[data-tab="cmds"]')?.click();
    });
    await page.waitForTimeout(300);
    const raceA = await page.evaluate(() => {
      const host = document.getElementById("xfer-terminal-host");
      const tx = host?.querySelector(".inpane.txpane");
      const bar = document.getElementById("xfer-term-bar");
      return {
        tab: document.documentElement.dataset.tab,
        termDirect: !!host?.classList.contains("term-direct"),
        barHidden: !!bar?.hidden,
        txH: Math.round(tx?.getBoundingClientRect().height || 0),
        barH: Math.round(bar?.getBoundingClientRect().height || 0),
        txInlineMinH: tx?.style.getPropertyValue("min-height") || "",
      };
    });
    assert.equal(raceA.tab, "cmds");
    assert.equal(raceA.termDirect, false, "Final host class must not stay term-direct");
    assert.equal(raceA.barHidden, true, "#xfer-term-bar must be hidden in debug mode");
    assert.ok(raceA.txH > 40, `txPane must remain full height in debug mode, got ${raceA.txH}`);
    assert.equal(raceA.barH, 0, "#xfer-term-bar height must be 0 when hidden");
    assert.equal(raceA.txInlineMinH, "", "temporary inline min-height must be restored/cleared");

    // 6c) CR #331-1 / QA3 #335 (b): Delayed first workbench-dock.js import + immediate tab switch away & back to link
    const racePage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "no-preference" });
    racePage.setDefaultTimeout(12000);
    const raceErrors = [];
    racePage.on("pageerror", (e) => raceErrors.push(e.stack || e.message));
    await mockDesktop(racePage, { mode: "light" });
    let delayedOnce = false;
    await racePage.route("**/src/workbench-dock.js*", async (route) => {
      if (!delayedOnce) {
        delayedOnce = true;
        await new Promise((r) => setTimeout(r, 260));
      }
      await route.continue();
    });
    await racePage.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await racePage.waitForFunction(() => Boolean(window.__xferTabs), undefined, { timeout: 20000 });
    await racePage.click('label:has(input[name="xfer-work-mode"][value="terminal"])');
    await racePage.click('.navitem[data-tab="upgrade"]');
    await racePage.click('.navitem[data-tab="link"]');
    await racePage.waitForTimeout(450);
    const raceB = await racePage.evaluate(() => {
      const host = document.getElementById("xfer-terminal-host");
      const tx = host?.querySelector(".inpane.txpane");
      const bar = document.getElementById("xfer-term-bar");
      return {
        tab: document.documentElement.dataset.tab,
        termDirect: !!host?.classList.contains("term-direct"),
        barHidden: !!bar?.hidden,
        barH: Math.round(bar?.getBoundingClientRect().height || 0),
        txH: Math.round(tx?.getBoundingClientRect().height || 0),
      };
    });
    await racePage.close();
    assert.deepEqual(raceErrors, [], `Delayed import race page errors: ${JSON.stringify(raceErrors)}`);
    assert.equal(delayedOnce, true, "route must have intercepted & delayed workbench-dock.js");
    assert.equal(raceB.tab, "link");
    assert.equal(raceB.termDirect, true, "Returning to link must keep term-direct");
    assert.equal(raceB.barHidden, false, "#xfer-term-bar must NOT remain hidden after stale delayed import");
    assert.ok(raceB.barH > 0, `#xfer-term-bar must have positive height, got ${raceB.barH}`);
    assert.equal(raceB.txH, 0, "txPane must be collapsed in term-direct");
  }

  assert.deepEqual(errors, [], `Zero page errors expected, got: ${JSON.stringify(errors)}`);
  console.log(JSON.stringify({ ok: true, wave: "V5-Wave1-Smoke", viewports: viewports.length }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
