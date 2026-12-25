import assert from "node:assert/strict";
import { testTransferLayout } from "./transfer-layout.mjs";
import { testRuntimeLayout } from "./runtime-layout.mjs";
import { testInspector } from "./agent-inspector.mjs";
import { mockDesktop } from "./mock-desktop.mjs";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const server = await createServer({
  root,
  configFile: resolve(root, "vite.config.js"),
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  logLevel: "error",
});
const executablePath = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find(existsSync);
if (!executablePath) throw new Error("Microsoft Edge was not found");

let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  const port = typeof address === "object" && address ? address.port : 1436;
  browser = await chromium.launch({ headless: true, executablePath });
  await testTransferLayout(browser, "http://127.0.0.1:" + port + "/");
  await testRuntimeLayout(browser, "http://127.0.0.1:" + port + "/");
  await testInspector(browser, "http://127.0.0.1:" + port + "/");
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  await page.goto(`http://127.0.0.1:${port}/tests/all-pages.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.allPagesReady === "1");

  const transferUi = await page.evaluate(() => {
    const more = document.getElementById("more-panel");
    const summary = more?.querySelector("summary");
    const mixed = document.querySelector('input[name="rx-mode"][value="mixed"]');
    const lineEnding = document.getElementById("line-ending");
    const resend = document.getElementById("ascii-resend");
    const localEcho = document.getElementById("local-echo");
    const sshRecent = document.getElementById("ssh-recent-list");
    const sshRemember = document.getElementById("ssh-remember");
    const dtr = document.getElementById("serial-dtr");
    const rts = document.getElementById("serial-rts");
    const flow = document.getElementById("flow");
    if (!more || !summary || !lineEnding || !resend || !localEcho
        || !sshRecent || !sshRemember || !dtr || !rts || !flow) {
      return { missing: true };
    }
    const adv = dtr.closest('[data-mode="serial"] details.adv');
    const dtrDefault = !!dtr.checked && !!adv;
    const rtsDefault = !rts.checked && !rts.disabled && !!rts.closest('[data-mode="serial"] details.adv');
    let signalSingleLine = false;
    const parking = document.getElementById("xfer-conn-parking");
    const wasParked = parking?.hidden;
    if (parking) parking.hidden = false;
    if (adv) {
      adv.open = true;
      const dtrLbl = dtr.closest("label");
      const rtsLbl = rts.closest("label");
      const dRect = dtrLbl.getBoundingClientRect();
      const rRect = rtsLbl.getBoundingClientRect();
      signalSingleLine = getComputedStyle(dtrLbl).whiteSpace === "nowrap"
        && getComputedStyle(rtsLbl).whiteSpace === "nowrap"
        && dRect.height < 28 && rRect.height < 28
        && Math.abs(dRect.top - rRect.top) <= 2;
      adv.open = false;
    }
    if (parking && wasParked) parking.hidden = true;
    more.open = true;
    summary.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    const insideStayedOpen = more.open;
    document.querySelector(".work").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    const outsideClosed = !more.open;
    more.open = true;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const escapedClosed = !more.open;
    return {
      mixedRemoved: !mixed,
      movedToMore: [lineEnding, resend, localEcho].every((el) => more.contains(el)),
      sshHistoryUi: !!(sshRecent.closest('[data-mode="ssh"]') && sshRemember.closest('[data-mode="ssh"]')),
      resend: resend.textContent.trim(),
      localEchoDefault: !localEcho.checked,
      dtrDefault,
      rtsDefault,
      signalSingleLine,
      insideStayedOpen,
      outsideClosed,
      escapedClosed,
    };
  });
  if (transferUi.missing || !transferUi.mixedRemoved || !transferUi.movedToMore || !transferUi.sshHistoryUi
      || transferUi.resend !== "重发上一条"
      || !transferUi.localEchoDefault
      || !transferUi.dtrDefault || !transferUi.rtsDefault || !transferUi.signalSingleLine
      || !transferUi.insideStayedOpen || !transferUi.outsideClosed || !transferUi.escapedClosed) {
    throw new Error(`Transfer controls/popover regression: ${JSON.stringify(transferUi)}`);
  }

  const selectArrowAlignment = await page.evaluate(() => {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:0;top:0;visibility:hidden";
    document.body.appendChild(host);
    const samples = [26, 32, 38].map((height) => {
      const select = document.createElement("select");
      select.style.height = `${height}px`;
      select.innerHTML = "<option>sample</option>";
      host.appendChild(select);
      return {
        height,
        backgroundPositionY: getComputedStyle(select).backgroundPositionY,
      };
    });
    const chevron = document.createElement("span");
    chevron.className = "agselect-chev";
    host.appendChild(chevron);
    const chevronStyle = getComputedStyle(chevron);
    const customChevron = {
      width: parseFloat(chevronStyle.width),
      height: parseFloat(chevronStyle.height),
      clipPath: chevronStyle.clipPath,
    };
    const listBackgrounds = [
      Object.assign(document.createElement("select"), { className: "list" }),
      Object.assign(document.createElement("select"), { size: 5 }),
      Object.assign(document.createElement("select"), { multiple: true }),
    ].map((select) => {
      select.innerHTML = "<option>sample</option>";
      host.appendChild(select);
      return getComputedStyle(select).backgroundImage;
    });
    host.remove();
    return {
      samples,
      customChevron,
      listBackgrounds,
    };
  });
  if (selectArrowAlignment.samples.some(({ backgroundPositionY }) =>
    backgroundPositionY.split(",").some((value) => value.trim() !== "50%"))
      || selectArrowAlignment.customChevron.clipPath === "none"
      || selectArrowAlignment.customChevron.width <= 0
      || selectArrowAlignment.customChevron.height <= 0
      || selectArrowAlignment.listBackgrounds.some((background) => background !== "none")) {
    throw new Error(`Select arrows are not vertically centered: ${JSON.stringify(selectArrowAlignment)}`);
  }

  const browserUi = await page.evaluate(() => {
    window.__showAllPagesPage("kb");
    const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
    const toolbar = rect(".kbtoolbar");
    const location = rect("#kb-location");
    const address = rect("#kb-url");
    const empty = document.querySelector("#kb-empty");
    const emptyUi = {
      emptyHasAgentGuidance: !!empty?.querySelector(".kbemptytitle")
        && empty.textContent.includes("Agent")
        && !!empty.querySelector(".kbmanual"),
    };
    const tabsBox = document.getElementById("kb-tabs");
    const firstTab = tabsBox?.querySelector(".kbtab");
    const plus = tabsBox?.querySelector(".kbtabnew");
    const tabsUi = {
      tabsPresent: !!tabsBox,
      newTabPresent: !!plus,
      newTabBeforeFirstTab: !!plus && !!firstTab
        && !!(plus.compareDocumentPosition(firstTab) & Node.DOCUMENT_POSITION_FOLLOWING),
    };
    const singleTabWidth = firstTab?.getBoundingClientRect().width || 0;
    let equalTabWidths = false;
    if (firstTab && plus) {
      const twin = firstTab.cloneNode(true);
      twin.classList.remove("active");
      tabsBox.insertBefore(twin, plus);
      equalTabWidths = Math.abs(
        firstTab.getBoundingClientRect().width - twin.getBoundingClientRect().width,
      ) <= 1;
      twin.remove();
    }
    const tabsRect = tabsBox?.getBoundingClientRect();
    const firstTabRect = firstTab?.getBoundingClientRect();
    const tabIconRect = firstTab?.querySelector(".kbtabicon")?.getBoundingClientRect();
    const tabCloseRect = firstTab?.querySelector(".kbtabclose")?.getBoundingClientRect();
    const tabGlyphRect = firstTab?.querySelector(".kbtabicon svg")?.getBoundingClientRect();
    const toolbarRect = rect(".kbtoolbar");
    const hostRect = rect("#kb-host");
    const tabLayoutUi = {
      singleTabFillsRow: !!tabsBox && Math.abs(singleTabWidth - location.width) <= 1 && Math.abs(firstTabRect.left - location.left) <= 1,
      equalTabWidths,
      tabsTouchToolbar: !!tabsRect && !!firstTabRect && !!toolbarRect
        && toolbarRect.top - firstTabRect.bottom <= 3,
      toolbarTouchesPage: !!toolbarRect && !!hostRect
        && hostRect.top - toolbarRect.bottom <= 3,
      newTabAlignedWithBack: !!plus && !!rect("#kb-back")
        && Math.abs(plus.getBoundingClientRect().left - rect("#kb-back").left) <= 2,
      tabSideZonesEqual: !!tabIconRect && !!tabCloseRect
        && Math.abs(tabIconRect.width - tabCloseRect.width) <= 1
        && Math.abs(tabIconRect.height - tabCloseRect.height) <= 1,
      tabGlyphIs16: !!tabGlyphRect
        && Math.abs(tabGlyphRect.width - 16) <= 1
        && Math.abs(tabGlyphRect.height - 16) <= 1,
      tabsAndToolbarRightAligned: !!tabsRect && !!toolbarRect
        && Math.abs(tabsRect.right - toolbarRect.right) <= 1,
    };
    const progress = document.getElementById("kb-progress");
    progress?.classList.add("on");
    const progressUi = {
      exists: !!progress,
      height: progress ? Math.round(progress.getBoundingClientRect().height) : 0,
      animation: progress ? getComputedStyle(progress, "::after").animationName : "",
    };
    progress?.classList.remove("on");
    const locationButton = document.getElementById("kb-location");
    const editor = document.getElementById("kb-address-editor");
    const openButton = document.getElementById("kb-open");
    const alphaOf = (color) => {
      const match = String(color).match(/rgba?\([^)]*,\s*([0-9.]+)\)$/);
      return match ? Number(match[1]) : 1;
    };
    const chromeUi = {
      activeTabBorderAlpha: firstTab ? alphaOf(getComputedStyle(firstTab).borderColor) : 1,
      locationBorderAlpha: locationButton ? alphaOf(getComputedStyle(locationButton).borderColor) : 1,
    };
    if (locationButton) locationButton.hidden = true;
    if (editor) editor.hidden = false;
    const editorRect = editor?.getBoundingClientRect();
    const openRect = openButton?.getBoundingClientRect();
    const editorUi = {
      editorWidthRatio: toolbar && editorRect ? editorRect.width / toolbar.width : 0,
      openButtonFullHeight: !!openRect && !!editorRect && openRect.height >= editorRect.height - 2,
      openButtonWideEnough: !!openRect && openRect.width >= 44,
      openButtonNowrap: openButton ? getComputedStyle(openButton).whiteSpace : "",
      openButtonBackgroundAlpha: openButton ? alphaOf(getComputedStyle(openButton).backgroundColor) : 1,
    };
    if (editor) editor.hidden = true;
    if (locationButton) locationButton.hidden = false;
    window.__showAllPagesPage("agent");
    const agentPane = document.querySelector('[data-agpane="browser"]');
    if (agentPane) agentPane.hidden = false;
    document.querySelector('[data-agpane="skills"]').hidden = true;
    document.getElementById("ag-browser-slot").appendChild(document.getElementById("kb-surface"));
    const agentLocation = rect("#kb-location");
    const agentAddress = rect("#kb-url");
    return {
      toolbarHeight: toolbar ? Math.round(toolbar.height) : 0,
      locationVisible: !!location && location.width > 100 && location.height <= 34,
      addressHidden: !address || address.width === 0 || address.height === 0,
      ...emptyUi,
      ...tabsUi,
      ...tabLayoutUi,
      ...editorUi,
      ...chromeUi,
      ...progressUi,
      agentLocationVisible: !!agentLocation && agentLocation.width > 50 && agentLocation.height <= 34,
      agentAddressHidden: !agentAddress || agentAddress.width === 0 || agentAddress.height === 0,
      agentEditorHidden: document.getElementById("kb-address-editor")?.hidden === true,
      bodyOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  if (browserUi.toolbarHeight > 38 || !browserUi.locationVisible || !browserUi.addressHidden
      || browserUi.editorWidthRatio < 0.65 || !browserUi.openButtonFullHeight
      || !browserUi.openButtonWideEnough || browserUi.openButtonNowrap !== "nowrap"
      || !browserUi.exists || browserUi.height > 3 || browserUi.animation !== "kbprogress-slide"
      || !browserUi.emptyHasAgentGuidance || !browserUi.agentLocationVisible
      || !browserUi.tabsPresent || !browserUi.newTabPresent
      || !browserUi.newTabBeforeFirstTab || !browserUi.newTabAlignedWithBack
      || !browserUi.tabSideZonesEqual || !browserUi.tabGlyphIs16
      || !browserUi.tabsAndToolbarRightAligned
      || !browserUi.singleTabFillsRow || !browserUi.equalTabWidths
      || !browserUi.tabsTouchToolbar || !browserUi.toolbarTouchesPage
      || browserUi.activeTabBorderAlpha > 0.12 || browserUi.locationBorderAlpha > 0.12
      || browserUi.openButtonBackgroundAlpha > 0.8
      || !browserUi.agentAddressHidden || !browserUi.agentEditorHidden
      || browserUi.bodyOverflow > 2) {
    throw new Error(`Shared browser compact UI regression: ${JSON.stringify(browserUi)}`);
  }
  await page.evaluate(() => {
    const pane = document.querySelector('[data-agpane="browser"]');
    if (pane) pane.hidden = true;
    document.querySelector('[data-agpane="skills"]').hidden = false;
    document.querySelector('[data-work="kb"]').appendChild(document.getElementById("kb-surface"));
  });

  const pages = await page.evaluate(() => window.__allPages);
  if (pages.length < 20) throw new Error(`Expected at least 20 pages, got ${pages.length}: ${pages.join(", ")}`);

  const screenshotDir = process.env.KDOCK_ALL_PAGES_DIR
    ? resolve(root, process.env.KDOCK_ALL_PAGES_DIR)
    : "";
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

  const results = [];
  for (const tab of pages) {
    await page.evaluate((name) => window.__showAllPagesPage(name), tab);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const state = await page.evaluate((name) => {
      const work = [...document.querySelectorAll("[data-work]")].find((el) => !el.hidden);
      const param = [...document.querySelectorAll("[data-param]")].find((el) => !el.hidden);
      const w = work?.getBoundingClientRect();
      const p = param?.getBoundingClientRect();
      return {
        tab: name,
        work: work?.dataset.work || "",
        param: param?.dataset.param || "",
        workSize: w ? [Math.round(w.width), Math.round(w.height)] : [0, 0],
        paramSize: p ? [Math.round(p.width), Math.round(p.height)] : [0, 0],
        bodyOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    }, tab);
    // Talk, Transfer (REQ-01) and Firmware Upgrade (REQ-07) intentionally hide the global right parameter column.
    const noRightParam = tab === "talk" || tab === "link" || tab === "upgrade";
    if (noRightParam) {
      assert.equal(state.work, tab === "talk" ? "talk" : "shell");
      assert.equal(await page.locator(".split > .params").isVisible(), false);
    } else if (!state.work || !state.param) throw new Error(`${tab}: missing work/param pane ${JSON.stringify(state)}`);
    if (state.workSize[0] < 80 || state.workSize[1] < 80) {
      throw new Error(`${tab}: work pane collapsed ${JSON.stringify(state)}`);
    }
    if (!noRightParam && (state.paramSize[0] < 120 || state.paramSize[1] < 40)) {
      throw new Error(`${tab}: param pane collapsed ${JSON.stringify(state)}`);
    }
    if (state.bodyOverflow > 2) throw new Error(`${tab}: page overflows horizontally by ${state.bodyOverflow}px`);
    if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, `${tab}.png`) });
    results.push(state);
  }
  const adbUi = await page.evaluate(async () => {
    window.__showAllPagesPage("adb");
    const { showAdbPage } = await import("/src/adb-pages.js");
    showAdbPage("connect");
    const tabs = [...document.querySelectorAll(".adbtab")];
    const visiblePage = () => [...document.querySelectorAll(".adbpage")].find((page) => !page.hidden);
    const side = document.querySelector('.parampane[data-param="adb"]');
    const firstState = {
      tabCount: tabs.length,
      activeTab: tabs.find((tab) => tab.classList.contains("active"))?.dataset.adbp || "",
      page: visiblePage()?.dataset.adbpage || "",
      pages: [...document.querySelectorAll(".adbpage")].map((page) => ({
        name: page.dataset.adbpage || "",
        hidden: page.hidden,
      })),
    };
    const seen = [];
    for (const name of ["mirror", "tools", "logs", "connect"]) {
      showAdbPage(name);
      seen.push({
        name,
        page: visiblePage()?.dataset.adbpage || "",
        active: tabs.find((tab) => tab.classList.contains("active"))?.dataset.adbp || "",
      });
    }
    return {
      ...firstState,
      seen,
      sidePageLinks: side?.querySelectorAll("[data-adb-open]").length || 0,
      sidePresets: side?.querySelectorAll("[data-adb-preset]").length || 0,
      controlsMoved: !side?.querySelector("#adb-dev") && !side?.querySelector("#adb-mir"),
      connectInputHeight: Math.round(document.getElementById("adb-connect-addr")?.getBoundingClientRect().height || 0),
    };
  });
  if (adbUi.tabCount !== 4 || adbUi.activeTab !== "connect" || adbUi.page !== "connect"
      || adbUi.seen.some((item) => item.page !== item.name || item.active !== item.name)
      || adbUi.sidePageLinks !== 0 || adbUi.sidePresets !== 4
      || !adbUi.controlsMoved || adbUi.connectInputHeight < 30) {
    throw new Error(`ADB page split/preset regression: ${JSON.stringify(adbUi)}`);
  }

  await page.evaluate(() => window.__showAllPagesPage("agent"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const logGutter = await page.evaluate(() => {
    window.__showAllPagesPage("link");
    const rx = document.getElementById("rx");
    rx.classList.add("with-no");
    rx.innerHTML = '<div class="rxline"><span class="nox">1500</span><span class="rxtx">sample</span></div>';
    rx.style.setProperty("--rx-no-w", window.__logNumberColumnWidth(1500));
    const row = rx.querySelector(".rxline").getBoundingClientRect();
    const nox = rx.querySelector(".nox");
    const noxRect = nox.getBoundingClientRect();
    return {
      text: nox.textContent,
      width: Math.round(noxRect.width),
      rowHeight: Math.round(row.height),
      noxHeight: Math.round(noxRect.height),
      whiteSpace: getComputedStyle(nox).whiteSpace,
      wordBreak: getComputedStyle(nox).wordBreak,
    };
  });
  if (logGutter.text !== "1500" || logGutter.rowHeight > 24 || logGutter.noxHeight > 24
      || logGutter.whiteSpace !== "nowrap" || logGutter.wordBreak !== "normal") {
    throw new Error(`Log line numbers wrap digit-by-digit: ${JSON.stringify(logGutter)}`);
  }
  await page.evaluate(() => window.__showAllPagesPage("agent"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const agentLayout = await page.evaluate(() => {
    const grip = document.getElementById("ag-chat-grip");
    const box = document.getElementById("ag-box");
    const inputPane = grip.nextElementSibling;
    const work = document.querySelector('[data-work="agent"]');
    const drag = (from, to) => {
      grip.dispatchEvent(new PointerEvent("pointerdown", {
        bubbles: true, pointerId: 1, button: 0, clientY: from,
      }));
      grip.dispatchEvent(new PointerEvent("pointermove", {
        bubbles: true, pointerId: 1, buttons: 1, clientY: to,
      }));
      grip.dispatchEvent(new PointerEvent("pointerup", {
        bubbles: true, pointerId: 1, clientY: to,
      }));
    };
    const bounds = () => {
      const b = box.getBoundingClientRect();
      const i = inputPane.getBoundingClientRect();
      const w = work.getBoundingClientRect();
      return {
        chat: Math.round(b.height),
        input: Math.round(i.height),
        inputBottom: Math.round(i.bottom),
        workBottom: Math.round(w.bottom),
      };
    };

    const gripY = grip.getBoundingClientRect().top + 3;
    drag(gripY, gripY + 1600);
    const smallestInput = bounds();
    drag(gripY, gripY - 2200);
    const smallestChat = bounds();
    return {
      smallestInput,
      smallestChat,
      textareaResize: getComputedStyle(document.getElementById("ag-input")).resize,
    };
  });
  await page.setViewportSize({ width: 1180, height: 700 });
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const agentAfterWindowShrink = await page.evaluate(() => {
    const work = document.querySelector('[data-work="agent"]').getBoundingClientRect();
    const input = document.querySelector('[data-work="agent"] .inpane').getBoundingClientRect();
    const chat = document.getElementById("ag-box").getBoundingClientRect();
    return {
      chat: Math.round(chat.height),
      input: Math.round(input.height),
      inputBottom: Math.round(input.bottom),
      workBottom: Math.round(work.bottom),
    };
  });
  if (agentLayout.textareaResize !== "none") {
    throw new Error(`Agent textarea still exposes its native resize handle: ${agentLayout.textareaResize}`);
  }
  if (agentLayout.smallestInput.input < 178 || agentLayout.smallestInput.chat < 138) {
    throw new Error(`Agent panes ignore their minimum sizes: ${JSON.stringify(agentLayout.smallestInput)}`);
  }
  if (agentLayout.smallestChat.chat < 138 || agentLayout.smallestChat.input < 178) {
    throw new Error(`Agent panes ignore their opposite minimums: ${JSON.stringify(agentLayout.smallestChat)}`);
  }
  for (const [name, value] of [
    ["dragged", agentLayout.smallestChat],
    ["shrunk-window", agentAfterWindowShrink],
  ]) {
    if (value.inputBottom > value.workBottom + 2) {
      throw new Error(`Agent composer is pushed outside the work area (${name}): ${JSON.stringify(value)}`);
    }
  }
  await page.setViewportSize({ width: 980, height: 800 });
  await page.evaluate(() => window.__showAllPagesPage("agent"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const navStability = await page.evaluate(() => {
    const root = document.documentElement;
    const title = document.getElementById("ag-title");
    const composer = document.querySelector('[data-work="agent"] .agcomposer');
    const oldTitle = title.textContent;
    title.textContent = "长会话标题用于验证左侧导航宽度变化时不会把 Agent 页面上下推动 ".repeat(3);
    const measure = () => {
      const header = document.querySelector('[data-work="agent"] > .trow:first-child').getBoundingClientRect();
      const box = document.getElementById("ag-box").getBoundingClientRect();
      const input = document.querySelector('[data-work="agent"] .inpane').getBoundingClientRect();
      return {
        headerTop: Math.round(header.top),
        headerHeight: Math.round(header.height),
        boxTop: Math.round(box.top),
        boxHeight: Math.round(box.height),
        inputTop: Math.round(input.top),
        inputHeight: Math.round(input.height),
      };
    };
    root.style.setProperty("--nav-w", "260px");
    const wideNav = measure();
    root.style.setProperty("--nav-w", "96px");
    const narrowNav = measure();
    const wraps = {
      header: getComputedStyle(document.querySelector('[data-work="agent"] > .trow:first-child')).flexWrap,
      composer: getComputedStyle(composer).flexWrap,
    };
    root.style.removeProperty("--nav-w");
    title.textContent = oldTitle;
    return { wideNav, narrowNav, wraps };
  });
  for (const key of ["headerTop", "headerHeight", "boxTop", "boxHeight", "inputTop", "inputHeight"]) {
    if (Math.abs(navStability.wideNav[key] - navStability.narrowNav[key]) > 1) {
      throw new Error(`Agent layout shifts when the nav width changes (${key}): ${JSON.stringify(navStability)}`);
    }
  }
  if (navStability.wraps.header !== "nowrap" || navStability.wraps.composer !== "nowrap") {
    throw new Error(`Agent critical rows must not wrap: ${JSON.stringify(navStability.wraps)}`);
  }
  const paramToggleStability = await page.evaluate(() => {
    const root = document.documentElement;
    const measure = () => {
      const split = document.querySelector(".split");
      const work = document.querySelector('[data-work="agent"]').getBoundingClientRect();
      const input = document.querySelector('[data-work="agent"] .inpane').getBoundingClientRect();
      const params = document.querySelector(".params").getBoundingClientRect();
      return {
        navWidth: getComputedStyle(split).gridTemplateColumns.split(/\s+/)[0],
        workHeight: Math.round(work.height),
        inputTop: Math.round(input.top),
        inputHeight: Math.round(input.height),
        inputBottom: Math.round(input.bottom),
        paramsHeight: Math.round(params.height),
      };
    };
    root.classList.remove("noparam");
    const shown = measure();
    root.classList.add("noparam");
    const hidden = measure();
    root.classList.remove("noparam");
    const shownAgain = measure();
    return { shown, hidden, shownAgain };
  });
  for (const key of ["navWidth", "workHeight", "inputTop", "inputHeight", "inputBottom"]) {
    if (paramToggleStability.shown[key] !== paramToggleStability.hidden[key]
      || paramToggleStability.shown[key] !== paramToggleStability.shownAgain[key]) {
      throw new Error(`Parameter toggle shifts Agent layout (${key}): ${JSON.stringify(paramToggleStability)}`);
    }
  }
  if (paramToggleStability.shown.paramsHeight < 100 || paramToggleStability.hidden.paramsHeight !== 0) {
    throw new Error(`Agent parameter overlay did not open/close correctly: ${JSON.stringify(paramToggleStability)}`);
  }
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.evaluate(() => {
    window.__showAllPagesPage("agent");
    document.documentElement.classList.remove("noparam");
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const agentParamScrollAnchor = await page.evaluate(async () => {
    const { captureAgentChatAnchor, restoreAgentChatAnchor } = await import("/src/agent-layout.js");
    const chat = document.getElementById("ag-chat");
    chat.innerHTML = "";
    for (let i = 0; i < 30; i++) {
      const message = document.createElement("div");
      message.className = "agmsg assistant";
      message.dataset.index = String(i);
      message.innerHTML = `<div class="head"><span class="who">Agent</span></div>`
        + `<div class="bubble">${`message ${i} ${"long output ".repeat(24)}`}</div>`;
      chat.appendChild(message);
    }
    chat.scrollTop = chat.scrollHeight * 0.55;
    const anchor = captureAgentChatAnchor();
    if (!anchor || anchor.atBottom || anchor.index < 0) return { invalidAnchor: anchor };
    const widthBefore = chat.clientWidth;
    document.documentElement.classList.add("noparam");
    const anchoredElement = chat.children[anchor.index];
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    chat.scrollTop = Math.max(0, chat.scrollTop - 96);
    const deltaBeforeRestore = anchoredElement.getBoundingClientRect().top - anchor.top;
    restoreAgentChatAnchor(anchor);
    return {
      anchorIndex: anchor.index,
      widthBefore,
      widthAfter: chat.clientWidth,
      deltaBeforeRestore,
      deltaAfterRestore: anchoredElement.getBoundingClientRect().top - anchor.top,
      scrollTop: chat.scrollTop,
      scrollHeight: chat.scrollHeight,
    };
  });
  if (agentParamScrollAnchor.invalidAnchor || agentParamScrollAnchor.anchorIndex < 0
      || agentParamScrollAnchor.widthAfter < agentParamScrollAnchor.widthBefore + 40
      || Math.abs(agentParamScrollAnchor.deltaBeforeRestore) < 40
      || Math.abs(agentParamScrollAnchor.deltaAfterRestore) > 1) {
    throw new Error(`Agent output anchor jumps when parameters collapse: ${JSON.stringify(agentParamScrollAnchor)}`);
  }
  await page.setViewportSize({ width: 980, height: 800 });
  await page.evaluate(() => window.__showAllPagesPage("agent"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => {
    document.documentElement.classList.add("noparam");
    window.dispatchEvent(new Event("resize"));
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const agentVisual = await page.evaluate(() => {
    const chat = document.getElementById("ag-chat");
    const user = document.createElement("div");
    user.className = "agmsg user";
    user.innerHTML = '<div class="head"><span class="who">你</span></div><div class="bubble">user sample</div>';
    const assistant = document.createElement("div");
    assistant.className = "agmsg assistant";
    assistant.innerHTML = '<div class="head"><span class="who">Agent</span></div><div class="bubble">assistant sample</div>';
    chat.append(user, assistant);
    const attach = document.getElementById("ag-attach").getBoundingClientRect();
    const permission = document.querySelector('[data-work="agent"] .agctl').getBoundingClientRect();
    const style = getComputedStyle(chat);
    const chatRect = chat.getBoundingClientRect();
    const userRect = user.getBoundingClientRect();
    const assistantRect = assistant.getBoundingClientRect();
    const split = document.querySelector(".split").getBoundingClientRect();
    const work = document.querySelector('[data-work="agent"]').getBoundingClientRect();
    const paramsVisible = !document.querySelector(".params").hidden &&
      getComputedStyle(document.querySelector(".params")).display !== "none";
    const splitStyle = getComputedStyle(document.querySelector(".split"));
    const result = {
      padLeft: parseFloat(style.paddingLeft),
      padRight: parseFloat(style.paddingRight),
      attachHeight: Math.round(attach.height),
      permissionHeight: Math.round(permission.height),
      contentCenterOffset: Math.round(
        ((assistantRect.left + userRect.right) / 2) - ((chatRect.left + chatRect.right) / 2)
      ),
      messageColumnWidthDelta: Math.round(Math.abs(userRect.width - assistantRect.width)),
      messageOffset: userRect.left - assistantRect.left,
      narrowWorkHeight: Math.round(work.height),
      narrowSplitHeight: Math.round(split.height),
      paramsVisible,
      gridRows: splitStyle.gridTemplateRows,
      splitHeight: Math.round(split.height),
    };
    user.remove();
    assistant.remove();
    return result;
  });
  if (Math.abs(agentVisual.padLeft - agentVisual.padRight) > 1) {
    throw new Error(`Agent conversation column is not horizontally symmetric: ${JSON.stringify(agentVisual)}`);
  }
  if (Math.abs(agentVisual.attachHeight - agentVisual.permissionHeight) > 1) {
    throw new Error(`Agent attachment and permission controls have different heights: ${JSON.stringify(agentVisual)}`);
  }
  if (Math.abs(agentVisual.contentCenterOffset) > 1 ||
      agentVisual.messageColumnWidthDelta > 1 ||
      agentVisual.messageOffset <= 0) {
    throw new Error(`Agent message column is not centered: ${JSON.stringify(agentVisual)}`);
  }
  if (agentVisual.paramsVisible || Math.abs(agentVisual.narrowWorkHeight - agentVisual.narrowSplitHeight) > 1) {
    throw new Error(`Narrow Agent layout did not reclaim the right panel space: ${JSON.stringify(agentVisual)}`);
  }
  const turnVisual = await page.evaluate(() => {
    const chat = document.getElementById("ag-chat");
    const turnMarkup = `
      <div class="agturnblock">
        <div class="agmsg user">
          <div class="bubble">检查这一轮</div>
          <div class="agmeta">18:00:00</div>
        </div>
        <div class="agtoolgroup agturnprocess">
          <div class="ghead">
            <span class="gname">本轮过程</span>
            <span class="glist">3 次工具 · 思考×2</span>
            <span class="gst">12s</span>
          </div>
          <div class="gbody">folded details</div>
        </div>
        <div class="agmsg assistant">
          <div class="bubble">最终结果</div>
          <div class="agmeta">deepseek-flash · 18:00:12 · 本轮用时 12s</div>
        </div>
      </div>`;
    chat.innerHTML = turnMarkup.repeat(16);
    const think = document.createElement("div");
    think.className = "agthink";
    think.innerHTML =
      '<div class="th"><span class="lb">思考中…</span><span class="grow"></span><span class="chev">▾</span></div><div class="bd">thinking</div>';
    chat.appendChild(think);
    const turn = chat.querySelector(".agturnblock").getBoundingClientRect();
    const chatRect = chat.getBoundingClientRect();
    const process = chat.querySelector(".agturnprocess").getBoundingClientRect();
    const reply = chat.querySelector(".agmsg.assistant .bubble").getBoundingClientRect();
    const body = chat.querySelector(".agturnprocess > .gbody");
    const userMeta = chat.querySelector(".agmsg.user .agmeta").getBoundingClientRect();
    const userBubble = chat.querySelector(".agmsg.user .bubble").getBoundingClientRect();
    const finalMeta = chat.querySelector(".agmsg.assistant .agmeta").textContent;
    const thinkRect = chat.querySelector(".agthink").getBoundingClientRect();
    const result = {
      processDelta: Math.max(Math.abs(process.left - reply.left), Math.abs(process.right - reply.right)),
      processBodyDisplay: getComputedStyle(body).display,
      centerOffset: Math.round(Math.abs(
        (turn.left + turn.right) / 2 - (chatRect.left + chatRect.right) / 2,
      )),
      hasScroll: chat.scrollHeight > chat.clientHeight,
      thinkLeftDelta: Math.round(Math.abs(thinkRect.left - reply.left)),
      userMetaRightDelta: Math.round(Math.abs(userMeta.right - userBubble.right)),
      userMetaInside: userMeta.top >= userBubble.bottom - 1,
      finalMeta,
    };
    chat.innerHTML = "";
    return result;
  });
  if (turnVisual.processDelta > 1 || turnVisual.processBodyDisplay !== "none") {
    throw new Error(`Turn process should be collapsed and aligned with the reply: ${JSON.stringify(turnVisual)}`);
  }
  if (!turnVisual.hasScroll || turnVisual.centerOffset > 1) {
    throw new Error(`Agent conversation is not centered with a scrollbar: ${JSON.stringify(turnVisual)}`);
  }
  if (turnVisual.thinkLeftDelta > 1) {
    throw new Error(`Live thinking block is not aligned with the message column: ${JSON.stringify(turnVisual)}`);
  }
  if (turnVisual.userMetaRightDelta > 2 || !turnVisual.userMetaInside) {
    throw new Error(`User timestamp is not aligned under its bubble: ${JSON.stringify(turnVisual)}`);
  }
  if (!turnVisual.finalMeta.includes("本轮用时")) {
    throw new Error(`Final turn metadata lacks elapsed time: ${JSON.stringify(turnVisual)}`);
  }
  const codeCopyFixture = await page.evaluate(async () => {
    const chat = document.getElementById("ag-chat");
    chat.innerHTML = "";
    const message = document.createElement("div");
    message.className = "agmsg assistant";
    message.innerHTML = `<div class="bubble"><pre>cd /d D:\\work\nbuild.bat</pre><pre>Expand-Archive -Path demo.zip</pre></div>`;
    chat.appendChild(message);
    const { decorateCodeBlocks } = await import("/src/agent-rail.js");
    decorateCodeBlocks(message.querySelector(".bubble"));
    window.__copiedCode = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text) => window.__copiedCode.push(text) },
    });
    const buttons = [...message.querySelectorAll(".agcodecopy")];
    const rect = buttons[0].getBoundingClientRect();
    return {
      wrappers: message.querySelectorAll(".agcodewrap").length,
      buttons: buttons.length,
      firstCode: message.querySelector("pre")?.textContent || "",
      firstButton: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    };
  });
  await page.mouse.move(codeCopyFixture.firstButton.x, codeCopyFixture.firstButton.y);
  await page.waitForTimeout(220);
  const codeCopyState = await page.evaluate(() => {
    const button = document.querySelector("#ag-chat .agcodecopy");
    const bubble = button?.closest(".bubble");
    return {
      opacity: button ? getComputedStyle(button).opacity : "",
      label: button?.textContent || "",
      firstCode: bubble?.querySelector("pre")?.textContent || "",
    };
  });
  await page.locator("#ag-chat .agcodecopy").first().click();
  await page.waitForTimeout(30);
  const codeCopyResult = await page.evaluate(() => {
    const button = document.querySelector("#ag-chat .agcodecopy");
    const result = {
      copiedText: window.__copiedCode?.[0] || "",
      label: button?.textContent || "",
      copiedClass: !!button?.classList.contains("copied"),
    };
    document.getElementById("ag-chat").innerHTML = "";
    return result;
  });
  if (codeCopyFixture.wrappers !== 2 || codeCopyFixture.buttons !== 2
      || !codeCopyFixture.firstCode.includes("build.bat")
      || codeCopyState.opacity !== "1" || codeCopyState.label !== "复制"
      || codeCopyState.firstCode !== codeCopyFixture.firstCode
      || !codeCopyResult.copiedText.includes("build.bat")
      || codeCopyResult.label !== "已复制" || !codeCopyResult.copiedClass) {
    throw new Error(`Agent code copy regression: ${JSON.stringify({
      codeCopyFixture,
      codeCopyState,
      codeCopyResult,
    })}`);
  }
  const visualizeState = await page.evaluate(async () => {
    const chat = document.getElementById("ag-chat");
    chat.innerHTML = "";
    document.documentElement.dataset.theme = "dark";
    const root = document.createElement("div");
    const line = {
      type: "line",
      title: "<img src=x onerror=alert(1)>CPU",
      x: ["0s", "1s", "2s", "3s"],
      series: [
        { name: "Core 0", values: [22, 45, 31, 58] },
        { name: "Core 1", values: [18, 36, 42, 49] },
      ],
      y_label: "Load",
      y_unit: "%",
    };
    const bar = { type: "bar", title: "Memory", x: ["A", "B", "C"], values: [12, 28, 19] };
    const pie = { type: "donut", title: "Budget", x: ["Firmware", "App", "Cache"], values: [40, 35, 25] };
    root.innerHTML = [line, bar, pie].map((item) =>
      `<div class="agvizmount" data-viz="${encodeURIComponent(JSON.stringify(item))}"></div>`).join("")
      + `<div class="agvizmount" data-viz="${encodeURIComponent("{bad json")}"></div>`;
    const message = document.createElement("div");
    message.className = "agmsg assistant";
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.appendChild(root);
    message.appendChild(bubble);
    chat.appendChild(message);
    const { renderVisualizations } = await import("/src/agent-visualize.js");
    renderVisualizations(root);
    const charts = [...root.querySelectorAll(".agvizmount")];
    const darkStroke = charts[0].querySelector(".agviz-line")?.getAttribute("stroke") || "";
    const yTicks = [...charts[0].querySelectorAll("text.agviz-tick")]
      .map((node) => node.textContent)
      .filter((text) => /^\d/.test(text));
    document.documentElement.dataset.theme = "light";
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    return {
      charts: charts.length,
      svgs: root.querySelectorAll("svg").length,
      linePaths: charts[0].querySelectorAll(".agviz-line").length,
      bars: charts[1].querySelectorAll("rect.agviz-mark").length,
      pieSlices: charts[2].querySelectorAll("path.agviz-mark").length,
      legends: root.querySelectorAll(".agviz-legend").length,
      error: charts[3].querySelector(".agviz-error")?.textContent || "",
      title: charts[0].querySelector(".agviz-head strong")?.textContent || "",
      injectedImages: root.querySelectorAll("img").length,
      darkStroke,
      lightStroke: charts[0].querySelector(".agviz-line")?.getAttribute("stroke") || "",
      mountWidth: Math.round(charts[0].getBoundingClientRect().width),
      bubbleWidth: Math.round(bubble.getBoundingClientRect().width),
      yTicks,
      overflow: root.scrollWidth - root.clientWidth,
    };
  });
  if (visualizeState.charts !== 4 || visualizeState.svgs !== 3
      || visualizeState.linePaths !== 2 || visualizeState.bars !== 3
      || visualizeState.pieSlices !== 3 || visualizeState.legends < 2
      || !visualizeState.error.includes("JSON")
      || !visualizeState.title.includes("<img")
      || visualizeState.injectedImages !== 0
      || !visualizeState.darkStroke || visualizeState.darkStroke === visualizeState.lightStroke
      || visualizeState.mountWidth < 400 || Math.abs(visualizeState.mountWidth - visualizeState.bubbleWidth) > 24
      || visualizeState.yTicks.some((tick) => tick.includes("."))
      || visualizeState.overflow > 2) {
    throw new Error(`Agent visualize chart regression: ${JSON.stringify(visualizeState)}`);
  }
  const visualizeExtendedState = await page.evaluate(async () => {
    const chat = document.getElementById("ag-chat");
    chat.innerHTML = "";
    document.documentElement.dataset.theme = "dark";
    const root = document.createElement("div");
    const scatterEq = {
      type: "scatter",
      title: "Equal Aspect Geometry",
      aspect: "equal",
      x_label: "X",
      x_unit: "mm",
      y_label: "Y",
      y_unit: "mm",
      series: [
        { name: "S1", points: [{ x: -5, y: -5 }, { x: 5, y: 5 }] },
        { name: "S2", points: [{ x: -5, y: 5 }] },
        { name: "S3", points: [{ x: 5, y: -5 }] },
        { name: "S4", points: [{ x: 0, y: 5 }] },
        { name: "S5", points: [{ x: 0, y: -5 }] },
        { name: "S6", points: [{ x: 0, y: 0, label: "Origin", show_label: true }] },
      ],
    };
    const svgDirty1 = {
      type: "svg",
      title: "Sanitized Block Diagram",
      svg: `<svg viewBox="0 0 320 120"><defs><linearGradient id="g1"><stop offset="0%" stop-color="currentColor"/></linearGradient></defs><script>window.__svgXss=1</script><foreignObject width="100" height="50"><div>bad</div></foreignObject><rect x="10" y="10" width="100" height="60" fill="url(#g1)" onclick="alert(1)"/><rect x="120" y="10" width="80" height="60" fill="url(https://evil.test/a.svg#x)"/><use href="https://evil.test/x.svg#y"/><text x="60" y="45" text-anchor="middle">MCU</text></svg>`,
    };
    const svgDirty2 = {
      type: "svg",
      svg: `<svg viewBox="0 0 200 80"><defs><linearGradient id="g1"><stop offset="0%" stop-color="red"/></linearGradient></defs><rect x="5" y="5" width="90" height="50" fill="url(#g1)"/></svg>`,
    };
    const pinout = {
      type: "pinout",
      title: "LQFP-100 Pinout",
      package: "LQFP-100",
      land_pattern: true,
    };
    const bitfield = {
      type: "bitfield",
      title: "SPI_CR1",
      bits: 32,
      fields: [
        { msb: 31, lsb: 16, name: "EXT", access: "RW", reset: "0x0000" },
        { msb: 5, lsb: 3, name: "BR", access: "RW", reset: "000", desc: "Baud prescaler" },
        { bit: 0, name: "EN", access: "RW", reset: 0, desc: "Enable" },
      ],
    };
    const timing = {
      type: "timing",
      title: "SPI Mode 0",
      signals: [
        { name: "CS#", wave: "10......1" },
        { name: "SCK", wave: "0.P.....0" },
        { name: "MOSI", wave: "x.=.=.=.x", data: ["CMD", "A0", "D0"] },
      ],
    };
    root.innerHTML = [scatterEq, svgDirty1, svgDirty2, pinout, bitfield, timing]
      .map((item) => `<div class="agvizmount" data-viz="${encodeURIComponent(JSON.stringify(item))}"></div>`)
      .join("");
    const message = document.createElement("div");
    message.className = "agmsg assistant";
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.appendChild(root);
    message.appendChild(bubble);
    chat.appendChild(message);
    const { renderVisualizations } = await import("/src/agent-visualize.js");
    renderVisualizations(root);

    const mounts = [...root.querySelectorAll(".agvizmount")];
    // 1. Scatter equal aspect & numeric X ticks & 6 distinct legend colors
    const scatterXTicks = [...mounts[0].querySelectorAll("text.agviz-xtick")].map((n) => n.textContent);
    const scatterDots = [...mounts[0].querySelectorAll("circle.agviz-mark")];
    const p0 = scatterDots[0].getBoundingClientRect();
    const p1 = scatterDots[1].getBoundingClientRect();
    const scatterDx = Math.abs(p1.left - p0.left);
    const scatterDy = Math.abs(p1.top - p0.top);
    const legendColors = [...mounts[0].querySelectorAll(".agviz-legend-item i")].map((i) => i.style.background);
    const pointLabels = [...mounts[0].querySelectorAll(".agviz-pt-label")].map((n) => n.textContent);

    // 2. SVG sanitization & unique ID scoping + code toggle
    const svg1 = mounts[1].querySelector("svg");
    const svg2 = mounts[2].querySelector("svg");
    const gradId1 = svg1?.querySelector("linearGradient")?.getAttribute("id") || "";
    const gradId2 = svg2?.querySelector("linearGradient")?.getAttribute("id") || "";
    const badRectFill = svg1?.querySelectorAll("rect")[1]?.getAttribute("fill");
    const badUseHref = svg1?.querySelector("use")?.getAttribute("href");
    const onclickAttr = svg1?.querySelector("rect")?.getAttribute("onclick");
    const codeBtn = [...mounts[1].querySelectorAll(".agviz-btn")].find((b) => b.textContent === "源码" || b.textContent === "Code");
    codeBtn?.click();
    const sourceVisibleAfterToggle = !mounts[1].querySelector(".agviz-source")?.hidden;
    codeBtn?.click();

    // 3. Pinout LQFP-100: 100 leads, non-overlapping left pin labels, zoom control
    const leads = mounts[3].querySelectorAll(".agviz-pin-lead").length;
    const pinTexts = [...mounts[3].querySelectorAll(".agviz-pin-txt")];
    let leftPinOverlaps = 0;
    for (let i = 1; i < 25; i++) {
      const prev = pinTexts[i - 1].getBoundingClientRect();
      const cur = pinTexts[i].getBoundingClientRect();
      if (cur.top < prev.bottom - 1) leftPinOverlaps += 1;
    }
    const zoomInBtn = [...mounts[3].querySelectorAll(".agviz-btn")].find((b) => b.textContent === "+");
    const zoomResetBtn = mounts[3].querySelector(".agviz-btn-zoom");
    zoomInBtn?.click();
    const zoomedLabel = zoomResetBtn?.textContent || "";
    const zoomedClass = mounts[3].querySelector(".agviz-stage")?.classList.contains("is-zoomed") || false;
    zoomResetBtn?.click();

    // 4. Bitfield & Timing
    const bitfieldPatterns = mounts[4].querySelectorAll("pattern").length;
    const bitfieldNames = [...mounts[4].querySelectorAll(".agviz-bf-name")].map((n) => n.textContent);
    const timingDataLabels = [...mounts[5].querySelectorAll(".agviz-timing-data")].map((n) => n.textContent);
    const timingTraces = mounts[5].querySelectorAll(".agviz-timing-trace").length;

    return {
      scatterXTicks,
      scatterAspectDelta: Number(Math.abs(scatterDx - scatterDy).toFixed(2)),
      scatterDistinctColors: new Set(legendColors).size,
      pointLabels,
      svgXssFlag: Boolean(window.__svgXss),
      svgScripts: mounts[1].querySelectorAll("script").length,
      svgForeignObjects: mounts[1].querySelectorAll("foreignObject").length,
      gradIdsDistinct: Boolean(gradId1 && gradId2 && gradId1 !== gradId2),
      badRectFill,
      badUseHref,
      onclickAttr,
      sourceVisibleAfterToggle,
      leads,
      pinTextCount: pinTexts.length,
      leftPinOverlaps,
      zoomedLabel,
      zoomedClass,
      bitfieldPatterns,
      bitfieldNames,
      timingDataLabels,
      timingTraces,
      overflow: root.scrollWidth - root.clientWidth,
    };
  });
  if (visualizeExtendedState.scatterXTicks.length < 3
      || visualizeExtendedState.scatterAspectDelta > 2
      || visualizeExtendedState.scatterDistinctColors !== 6
      || !visualizeExtendedState.pointLabels.includes("Origin")
      || visualizeExtendedState.svgXssFlag
      || visualizeExtendedState.svgScripts !== 0
      || visualizeExtendedState.svgForeignObjects !== 0
      || !visualizeExtendedState.gradIdsDistinct
      || visualizeExtendedState.badRectFill !== null
      || visualizeExtendedState.badUseHref !== null
      || visualizeExtendedState.onclickAttr !== null
      || !visualizeExtendedState.sourceVisibleAfterToggle
      || visualizeExtendedState.leads !== 100
      || visualizeExtendedState.pinTextCount !== 100
      || visualizeExtendedState.leftPinOverlaps !== 0
      || visualizeExtendedState.zoomedLabel !== "125%"
      || !visualizeExtendedState.zoomedClass
      || visualizeExtendedState.bitfieldPatterns !== 1
      || !visualizeExtendedState.bitfieldNames.includes("BR")
      || !visualizeExtendedState.timingDataLabels.includes("CMD")
      || visualizeExtendedState.timingTraces < 4
      || visualizeExtendedState.overflow > 2) {
    throw new Error(`Agent visualize extended regression: ${JSON.stringify(visualizeExtendedState)}`);
  }
  await page.evaluate(() => {
    document.getElementById("ag-chat").innerHTML = "";
    document.documentElement.dataset.theme = "dark";
  });
  const upgradeCleanupUi = await page.evaluate(async () => {
    const { showUpgradeCleanup } = await import("/src/upgrade-cleanup.js");
    const calls = [];
    const toasts = [];
    const mockInvoke = async (cmd, args) => {
      calls.push({ cmd, args });
      return { deleted: args.names, failed: [] };
    };
    const p1 = showUpgradeCleanup(
      {
        current_file: "app-v1.3.1.fw",
        current_version: "1.3.1",
        entries: [
          { name: "app-v1.3.0.fw", is_dir: false, size: 262144 },
          { name: "app-v1.2.0.fw", is_dir: false, size: 204800 },
        ],
      },
      { invoke: mockInvoke, toast: (m) => toasts.push(m) },
    );
    const dlg = document.getElementById("upg-cleanup-dlg");
    const visible = Boolean(dlg && !dlg.hidden);
    const chks = [...dlg.querySelectorAll('.upg-cleanup-row input[type="checkbox"]')];
    // Uncheck second item so only first is deleted
    chks[1].checked = false;
    chks[1].dispatchEvent(new Event("change"));
    const delBtn = dlg.querySelector(".dlgacts .btn.danger");
    const delText = delBtn?.textContent || "";
    delBtn?.click();
    const res1 = await p1;
    const closedAfterDelete = Boolean(dlg.hidden);

    // Second open: Keep all cancels without invoking delete
    const p2 = showUpgradeCleanup(
      {
        current_file: "app-v1.3.1.fw",
        current_version: "1.3.1",
        entries: [{ name: "app-v1.1.0.fw", is_dir: false, size: 102400 }],
      },
      { invoke: mockInvoke, toast: (m) => toasts.push(m) },
    );
    const keepBtn = document.querySelector("#upg-cleanup-dlg .dlgacts .btn:not(.danger)");
    keepBtn?.click();
    const res2 = await p2;
    return {
      visible,
      rowCount: chks.length,
      delText,
      calls,
      res1,
      res2,
      closedAfterDelete,
      toasts,
    };
  });
  if (!upgradeCleanupUi.visible
      || upgradeCleanupUi.rowCount !== 2
      || !upgradeCleanupUi.delText.includes("(1)")
      || upgradeCleanupUi.calls.length !== 1
      || upgradeCleanupUi.calls[0].cmd !== "upgrade_delete_firmwares"
      || JSON.stringify(upgradeCleanupUi.calls[0].args.names) !== JSON.stringify(["app-v1.3.0.fw"])
      || upgradeCleanupUi.calls[0].args.keepFile !== "app-v1.3.1.fw"
      || !upgradeCleanupUi.closedAfterDelete
      || !upgradeCleanupUi.res2.cancelled) {
    throw new Error(`Upgrade cleanup modal regression: ${JSON.stringify(upgradeCleanupUi)}`);
  }
  const railCentering = await page.evaluate(() => {
    const box = document.getElementById("ag-box").getBoundingClientRect();
    const rail = document.getElementById("ag-rail");
    rail.innerHTML = "";
    for (let i = 0; i < 3; i++) {
      const tick = document.createElement("button");
      tick.className = "tick";
      rail.appendChild(tick);
    }
    const railRect = rail.getBoundingClientRect();
    const first = rail.firstElementChild.getBoundingClientRect();
    const last = rail.lastElementChild.getBoundingClientRect();
    return {
      railCenterOffset: Math.round(
        (railRect.top + railRect.height / 2) - (box.top + box.height / 2),
      ),
      ticksCenterOffset: Math.round(
        (first.top + last.bottom) / 2 - (railRect.top + railRect.height / 2),
      ),
      railHeight: Math.round(railRect.height),
      tickCount: rail.children.length,
    };
  });
  if (Math.abs(railCentering.railCenterOffset) > 1
      || Math.abs(railCentering.ticksCenterOffset) > 1
      || railCentering.railHeight >= 150
      || railCentering.tickCount !== 3) {
    throw new Error(`Agent message rail is not centered for short histories: ${JSON.stringify(railCentering)}`);
  }
  const railScroll = await page.evaluate(() => {
    window.__showAllPagesPage("agent");
    const rail = document.getElementById("ag-rail");
    rail.innerHTML = "";
    for (let i = 0; i < 60; i++) {
      const tick = document.createElement("button");
      tick.type = "button";
      tick.className = "tick";
      if (i === 59) tick.classList.add("active");
      rail.appendChild(tick);
    }
    const active = rail.lastElementChild;
    const before = {
      clientHeight: rail.clientHeight,
      scrollHeight: rail.scrollHeight,
      direction: getComputedStyle(rail).flexDirection,
      scrollBehavior: getComputedStyle(rail).scrollBehavior,
      gap: parseFloat(getComputedStyle(rail).gap),
      tickHeight: parseFloat(getComputedStyle(rail.firstElementChild).height),
      markerHeight: parseFloat(getComputedStyle(rail.firstElementChild, "::after").height),
      activeBackground: getComputedStyle(active).backgroundColor,
      markerBackground: getComputedStyle(active, "::after").backgroundColor,
      activeMarkerHeight: parseFloat(getComputedStyle(active, "::after").height),
    };
    rail.scrollTo({ top: rail.scrollHeight, behavior: "instant" });
    const reachedBottom = rail.scrollTop > 0
      && Math.abs(rail.scrollTop + rail.clientHeight - rail.scrollHeight) <= 1;
    rail.innerHTML = "";
    return { ...before, reachedBottom };
  });
  if (railScroll.scrollHeight <= railScroll.clientHeight || !railScroll.reachedBottom
      || railScroll.direction !== "column" || railScroll.scrollBehavior !== "smooth"
      || railScroll.activeBackground !== "rgba(0, 0, 0, 0)"
      || railScroll.markerBackground === "rgba(0, 0, 0, 0)"
      || railScroll.gap !== 3 || railScroll.tickHeight !== 10
      || railScroll.markerHeight !== 2 || railScroll.activeMarkerHeight !== 2) {
    throw new Error(`Agent message rail cannot scroll through long histories: ${JSON.stringify(railScroll)}`);
  }
  const railHoverPoint = await page.evaluate(() => {
    const rail = document.getElementById("ag-rail");
    rail.innerHTML = "";
    for (let i = 0; i < 9; i++) {
      const tick = document.createElement("button");
      tick.className = "tick";
      rail.appendChild(tick);
    }
    const rect = rail.children[3].getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(railHoverPoint.x, railHoverPoint.y);
  await page.waitForTimeout(180);
  const railHover = await page.evaluate(() => {
    const rail = document.getElementById("ag-rail");
    const shapes = [...rail.children].map((tick) => {
      const style = getComputedStyle(tick, "::after");
      return [parseFloat(style.width), parseFloat(style.height)];
    });
    rail.innerHTML = "";
    return shapes;
  });
  const expectedHoverWidths = [12, 16, 20, 24, 20, 16, 12, 8, 8];
  if (railHover.some(([width], index) => width !== expectedHoverWidths[index])) {
    throw new Error(`Agent rail hover is not a neighbouring ripple: ${JSON.stringify(railHover)}`);
  }
  await page.evaluate(async () => {
    window.__showAllPagesPage("agent");
    const { buildAgentRail } = await import("/src/agent-rail.js");
    const box = document.getElementById("ag-chat");
    const rail = document.getElementById("ag-rail");
    box.innerHTML = "";
    const users = [];
    const events = [];
    for (let i = 0; i < 24; i++) {
      const message = document.createElement("div");
      message.className = "agmsg user";
      message.innerHTML = `<div class="bubble">第 ${i + 1} 条用户消息，这是一段用于检查超长文本省略和滚动行为的消息内容</div>`;
      box.appendChild(message);
      users.push(message);
      events.push({ type: "user", text: `第 ${i + 1} 条用户消息，这是一段用于检查超长文本省略和滚动行为的消息内容` });
    }
    buildAgentRail({ rail, box, users, userEvents: events });
  });
  const previewTick = await page.evaluate(() => {
    const rect = document.getElementById("ag-rail").children[2].getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(previewTick.x, previewTick.y);
  await page.waitForTimeout(340);
  const previewState = await page.evaluate(() => {
    const panel = document.querySelector("#ag-box .agrailpreview");
    const list = panel?.querySelector(".agrailpreview-list");
    if (!panel || !list) return { missing: true };
    const selected = panel.querySelector(".agrailpreview-item.active");
    const first = panel.querySelector(".agrailpreview-item");
    return {
      hidden: panel.hidden,
      count: panel.querySelectorAll(".agrailpreview-item").length,
      selected: selected?.textContent,
      listScrollable: list.scrollHeight > list.clientHeight,
      textAlign: getComputedStyle(first).textAlign,
      whiteSpace: getComputedStyle(first).whiteSpace,
      overflow: getComputedStyle(first).overflow,
    };
  });
  if (previewState.missing || previewState.hidden || previewState.count !== 24
      || !previewState.selected?.startsWith("第 3 条")
      || !previewState.listScrollable || previewState.textAlign !== "left"
      || previewState.whiteSpace !== "nowrap"
      || previewState.overflow !== "hidden") {
    throw new Error(`Agent rail hover preview is broken: ${JSON.stringify(previewState)}`);
  }
  const previewPanelPoint = await page.evaluate(() => {
    const rect = document.querySelector("#ag-box .agrailpreview").getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(previewPanelPoint.x, previewPanelPoint.y);
  await page.waitForTimeout(260);
  const previewStayedOpen = await page.evaluate(
    () => !document.querySelector("#ag-box .agrailpreview")?.hidden,
  );
  await page.mouse.move(1, 1);
  await page.waitForTimeout(240);
  const previewClosed = await page.evaluate(
    () => document.querySelector("#ag-box .agrailpreview")?.hidden,
  );
  await page.evaluate(() => {
    document.getElementById("ag-chat").innerHTML = "";
    document.getElementById("ag-rail").innerHTML = "";
    document.querySelector("#ag-box .agrailpreview")?.remove();
  });
  if (!previewStayedOpen || !previewClosed) {
    throw new Error(`Agent rail preview cannot be entered or closed: ${previewStayedOpen}/${previewClosed}`);
  }
  const updateIndicatorUi = await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "tb-update";
    button.className = "tb-update";
    button.hidden = true;
    button.innerHTML = '<span class="tb-update-ring"></span><svg class="tb-update-ico" viewBox="0 0 24 24">' +
      '<defs><clipPath id="tb-update-arrow-clip"><rect x="0" y="0" width="24" height="19"/></clipPath></defs>' +
      '<g class="tb-update-arrow-window" clip-path="url(#tb-update-arrow-clip)">' +
      '<g class="tb-update-arrow"><path d="M12 4v11"/><path d="m8 11 4 4 4-4"/></g></g>' +
      '<path class="tb-update-line" d="M5 19h14"/></svg>';
    document.body.appendChild(button);
    const ring = button.querySelector(".tb-update-ring");
    const arrowWindow = button.querySelector(".tb-update-arrow-window");
    const arrow = button.querySelector(".tb-update-arrow");
    const line = button.querySelector(".tb-update-line");
    const wasHidden = button.hidden;
    button.hidden = false;
    button.dataset.state = "downloading";
    button.style.setProperty("--update-pct", "37%");
    const rect = button.getBoundingClientRect();
    const ringStyle = getComputedStyle(ring);
    const arrowWindowStyle = getComputedStyle(arrowWindow);
    const arrowStyle = getComputedStyle(arrow);
    const lineStyle = getComputedStyle(line);
    const result = {
      missing: false,
      hiddenByDefault: wasHidden,
      width: rect.width,
      height: rect.height,
      borderRadius: getComputedStyle(button).borderRadius,
      ringAnimation: ringStyle.animationName,
      arrowWindowClip: arrowWindowStyle.clipPath,
      arrowAnimation: arrowStyle.animationName,
      lineAnimation: lineStyle.animationName,
      arrowClip: arrowStyle.clipPath,
      ringMask: ringStyle.maskImage || ringStyle.webkitMaskImage,
      color: getComputedStyle(button).color,
    };
    button.hidden = true;
    button.dataset.state = "";
    button.style.removeProperty("--update-pct");
    button.remove();
    return result;
  });
  if (updateIndicatorUi.missing || !updateIndicatorUi.hiddenByDefault
      || updateIndicatorUi.width !== 28 || updateIndicatorUi.height !== 28
      || !updateIndicatorUi.borderRadius.includes("999")
      || updateIndicatorUi.ringAnimation !== "none"
      || updateIndicatorUi.arrowAnimation !== "tb-update-arrow-drop"
      || updateIndicatorUi.arrowClip !== "none"
      || updateIndicatorUi.lineAnimation !== "none"
      || !updateIndicatorUi.arrowWindowClip?.includes("tb-update-arrow-clip")
      || !updateIndicatorUi.ringMask?.includes("radial-gradient")) {
    throw new Error(`Title-bar update indicator is broken: ${JSON.stringify(updateIndicatorUi)}`);
  }
  const composerUi = await page.evaluate(async () => {
    window.__showAllPagesPage("agent");
    const alphaOf = (color) => {
      const match = String(color).match(/rgba?\([^)]*,\s*([0-9.]+)\)$/);
      return match ? Number(match[1]) : 1;
    };
    const { bindAgentComposer } = await import("/src/agent-composer.js");
    const meta = { id: "test-session", goal: "完成状态机重构", perm: "ask", sandbox_mode: "workspace", sandbox_network: true };
    const sent = [];
    const api = bindAgentComposer({
      en: (text) => text,
      toast: () => {},
      confirm: async () => true,
      getMeta: () => meta,
      getSessions: () => [meta],
      getLang: () => "zh",
      newSession: async () => {},
      updateHeader: () => {},
      sendText: async (text) => sent.push(text),
      sendPendingNow: () => {},
      uiScale: () => 1,
      setGoal: async (_id, value) => ({ ok: true, goal: value, cleared: !value }),
    });
    api.init();
    api.syncGoal(true);
    const permWrap = document.getElementById("ag-perm-wrap");
    const sandboxWrap = document.getElementById("ag-sandbox-wrap");
    const permSelect = document.getElementById("ag-perm");
    const sandboxSelect = document.getElementById("ag-sandbox");
    const permTrigger = document.getElementById("ag-perm-trigger");
    const sandboxTrigger = document.getElementById("ag-sandbox-trigger");
    meta.perm = "read";
    meta.sandbox_mode = "workspace";
    meta.sandbox_network = false;
    api.syncPolicy();
    const defaultPolicy = {
      permLevel: permWrap.dataset.level,
      sandboxLevel: sandboxWrap.dataset.level,
      background: getComputedStyle(permWrap).backgroundColor,
      border: getComputedStyle(permWrap).borderColor,
      permColor: getComputedStyle(permTrigger).color,
      sandboxColor: getComputedStyle(sandboxTrigger).color,
      permBorderAlpha: alphaOf(getComputedStyle(permTrigger).borderColor),
      permBackgroundAlpha: alphaOf(getComputedStyle(permTrigger).backgroundColor),
      permWeight: Number(getComputedStyle(permTrigger).fontWeight),
    };
    meta.perm = "ask";
    meta.sandbox_mode = "workspace";
    meta.sandbox_network = true;
    api.syncPolicy();
    const warnedPolicy = {
      permLevel: permWrap.dataset.level,
      sandboxLevel: sandboxWrap.dataset.level,
      background: getComputedStyle(permWrap).backgroundColor,
      border: getComputedStyle(permWrap).borderColor,
      permColor: getComputedStyle(permTrigger).color,
      sandboxColor: getComputedStyle(sandboxTrigger).color,
      permBorderAlpha: alphaOf(getComputedStyle(permTrigger).borderColor),
      permBackgroundAlpha: alphaOf(getComputedStyle(permTrigger).backgroundColor),
      permWeight: Number(getComputedStyle(permTrigger).fontWeight),
    };
    meta.perm = "auto";
    meta.sandbox_mode = "trusted";
    meta.sandbox_network = true;
    api.syncPolicy();
    const cautionPolicy = {
      permLevel: permWrap.dataset.level,
      sandboxLevel: sandboxWrap.dataset.level,
      background: getComputedStyle(permWrap).backgroundColor,
      border: getComputedStyle(permWrap).borderColor,
      permColor: getComputedStyle(permTrigger).color,
      sandboxColor: getComputedStyle(sandboxTrigger).color,
      permBorderAlpha: alphaOf(getComputedStyle(permTrigger).borderColor),
      permBackgroundAlpha: alphaOf(getComputedStyle(permTrigger).backgroundColor),
      permWeight: Number(getComputedStyle(permTrigger).fontWeight),
    };
    meta.perm = "ask";
    meta.sandbox_mode = "workspace";
    meta.sandbox_network = true;
    api.syncPolicy();
    permTrigger.click();
    const permissionMenu = document.getElementById("ag-perm-menu");
    const policyMenuUi = {
      selectMenuVisible: !!permissionMenu && !permissionMenu.hidden,
      selectMenuInUiRoot: !!permissionMenu && !!permissionMenu.closest("#ui-root"),
      selectOptions: permissionMenu ? permissionMenu.querySelectorAll(".agselect-option").length : 0,
      selectSelected: permissionMenu?.querySelector(".agselect-option.selected b")?.textContent || "",
      selectMenuPosition: permissionMenu ? getComputedStyle(permissionMenu).position : "",
      selectMenuBorderAlpha: permissionMenu ? alphaOf(getComputedStyle(permissionMenu).borderColor) : 1,
    };
    const chatBox = document.getElementById("ag-chat");
    chatBox?.dispatchEvent(new Event("scroll", { bubbles: false }));
    policyMenuUi.stayedOpenOnChatScroll = !!permissionMenu && !permissionMenu.hidden;
    permTrigger.click();
    const longPending = "这是一段很长的待发送文本，用于检查单行截断、右侧渐隐和按钮同排布局。".repeat(6);
    api.renderPending(["第一条待发送", longPending], false);
    const input = document.getElementById("ag-input");
    input.value = "/go";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const menu = document.getElementById("ag-cmd-hint");
    const goal = document.getElementById("ag-goal-card");
    const pending = document.getElementById("ag-pending");
    const composer = document.querySelector('[data-work="agent"] .agcomposer');
    const pane = document.querySelector('[data-work="agent"] > .inpane');
    const inputRect = input.getBoundingClientRect();
    const composerRect = composer.getBoundingClientRect();
    const paneRect = pane.getBoundingClientRect();
    const pendingRow = pending.querySelector(".agpending-row");
    const pendingPreview = pending.querySelector(".agpending-preview");
    const pendingAction = pending.querySelector(".agpending-row > .btn");
    const attach = document.getElementById("ag-attach");
    const reasoningWrap = document.getElementById("ag-reasoning-wrap");
    const modelWrap = document.querySelector(".agctl-model");
    const result = {
      goalVisible: !goal.hidden,
      goalText: document.getElementById("ag-goal-text").value,
      policyHintRemoved: !document.getElementById("ag-policy-hint"),
      policyLabelsRemoved: !document.querySelector(
        "#ag-perm-wrap .agctl-label, #ag-sandbox-wrap .agctl-label, #ag-reasoning-wrap .agctl-label, .agctl-model .agctl-label",
      ),
      policyLevels: [defaultPolicy.permLevel, warnedPolicy.permLevel, cautionPolicy.permLevel],
      sandboxLevels: [defaultPolicy.sandboxLevel, warnedPolicy.sandboxLevel, cautionPolicy.sandboxLevel],
      policyTextColors: [defaultPolicy.permColor, warnedPolicy.permColor, cautionPolicy.permColor],
      sandboxTextColors: [defaultPolicy.sandboxColor, warnedPolicy.sandboxColor, cautionPolicy.sandboxColor],
      policyControlChromeTransparent: [defaultPolicy, warnedPolicy, cautionPolicy].every((policy) =>
        policy.permBorderAlpha === 0 && policy.permBackgroundAlpha === 0),
      policyWeights: [defaultPolicy.permWeight, warnedPolicy.permWeight, cautionPolicy.permWeight],
      attachChromeTransparent: alphaOf(getComputedStyle(attach).borderColor) === 0
        && alphaOf(getComputedStyle(attach).backgroundColor) === 0,
      modelChromeTransparent: alphaOf(getComputedStyle(modelWrap).borderColor) === 0
        && alphaOf(getComputedStyle(modelWrap).backgroundColor) === 0,
      reasoningChromeTransparent: alphaOf(getComputedStyle(reasoningWrap).borderColor) === 0
        && alphaOf(getComputedStyle(reasoningWrap).backgroundColor) === 0,
      policyWrapperNeutral: defaultPolicy.background === warnedPolicy.background
        && defaultPolicy.background === cautionPolicy.background
        && defaultPolicy.border === warnedPolicy.border
        && defaultPolicy.border === cautionPolicy.border,
      ...policyMenuUi,
      pendingSingleLine: !!pendingRow && !pending.querySelector("details")
        && !pending.querySelector(".agpending-body") && !pending.querySelector(".agpending-guide"),
      pendingSummary: pendingPreview?.textContent,
      pendingCount: pending.querySelector(".agpending-count")?.textContent,
      pendingAction: pendingAction?.textContent,
      pendingActionOnRow: !!pendingAction && pendingAction.parentElement === pendingRow,
      pendingPreviewOverflow: !!pendingPreview && pendingPreview.scrollWidth > pendingPreview.clientWidth,
      pendingMask: pendingPreview ? getComputedStyle(pendingPreview).maskImage : "",
      menuVisible: !menu.hidden,
      menuItems: [...menu.querySelectorAll(".agcmdrow")].map((row) => row.textContent),
      menuAboveInput: menu.getBoundingClientRect().bottom <= input.getBoundingClientRect().top + 1,
      inputVisible: inputRect.top >= paneRect.top && inputRect.bottom <= composerRect.top + 1,
      composerVisible: composerRect.bottom <= paneRect.bottom + 1,
      order: !!(goal.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING)
        && !!(pending.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING),
      consumed: api.handleKey(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })),
      inserted: input.value,
    };
    input.value = "/co";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    result.escapeConsumed = api.handleKey(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    result.menuClosed = menu.hidden;
    result.goalRunSaved = await api.saveGoal("新的可执行目标", { run: true });
    result.goalRunValue = meta.goal;
    result.sentAfterGoalRun = sent.slice();
    return result;
  });
  if (!composerUi.goalVisible || composerUi.goalText !== "完成状态机重构"
      || !composerUi.policyHintRemoved
      || !composerUi.policyLabelsRemoved
      || composerUi.policyLevels.join(",") !== "default,warn,caution"
      || composerUi.sandboxLevels.join(",") !== "default,warn,caution"
      || composerUi.policyTextColors[0] === composerUi.policyTextColors[1]
      || composerUi.policyTextColors[1] === composerUi.policyTextColors[2]
      || composerUi.sandboxTextColors[0] === composerUi.sandboxTextColors[1]
      || composerUi.sandboxTextColors[1] === composerUi.sandboxTextColors[2]
      || !composerUi.policyControlChromeTransparent
      || composerUi.policyWeights[1] < 600 || composerUi.policyWeights[2] < 650
      || !composerUi.attachChromeTransparent || !composerUi.modelChromeTransparent
      || !composerUi.reasoningChromeTransparent
      || !composerUi.policyWrapperNeutral
      || !composerUi.selectMenuVisible || !composerUi.selectMenuInUiRoot || !composerUi.stayedOpenOnChatScroll
      || composerUi.selectOptions !== 3
      || composerUi.selectSelected !== "需要批准" || composerUi.selectMenuPosition !== "fixed"
      || composerUi.selectMenuBorderAlpha > 0.12
      || !composerUi.pendingSingleLine || !composerUi.pendingSummary?.startsWith("待发送")
      || composerUi.pendingCount !== "2" || composerUi.pendingAction !== "全部立即发送"
      || !composerUi.pendingActionOnRow || !composerUi.pendingPreviewOverflow
      || !composerUi.pendingMask.includes("gradient") || !composerUi.menuVisible
      || composerUi.menuItems.length !== 1 || !composerUi.menuItems[0].includes("/goal")
      || !composerUi.menuAboveInput || !composerUi.inputVisible || !composerUi.composerVisible
      || !composerUi.order
      || !composerUi.consumed || composerUi.inserted !== "/goal "
      || !composerUi.escapeConsumed || !composerUi.menuClosed
      || !composerUi.goalRunSaved || composerUi.goalRunValue !== "新的可执行目标"
      || composerUi.sentAfterGoalRun?.[0] !== "开始执行当前目标。") {
    throw new Error(`Agent composer goal/slash/pending regression: ${JSON.stringify(composerUi)}`);
  }
  if (process.env.KDOCK_COMPOSER_SHOT) {
    await page.screenshot({ path: resolve(root, process.env.KDOCK_COMPOSER_SHOT) });
  }
  await page.evaluate(() => {
    const input = document.getElementById("ag-input");
    if (input) input.value = "";
    const goal = document.getElementById("ag-goal-card");
    if (goal) goal.hidden = true;
    const pending = document.getElementById("ag-pending");
    if (pending) {
      pending.hidden = true;
      pending.innerHTML = "";
    }
  });
  await page.evaluate(() => {
    document.documentElement.classList.remove("noparam");
    window.dispatchEvent(new Event("resize"));
  });
  await page.setViewportSize({ width: 1500, height: 950 });

  // Resolution / UI zoom matrix. Representative pages cover the densest
  // layouts (Agent, runtime, scope, env, browser, USB and tools).
  // Use the production entry point for generated nodes, keypad and SVG geometry.
  const app = await browser.newPage({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce" });
  app.setDefaultTimeout(5000);
  await mockDesktop(app);
  await app.addInitScript(() => localStorage.setItem("kdock_seq_log_h", "460"));
  await app.goto(`http://127.0.0.1:${port}/`);
  await app.waitForFunction(() => window.__xferTabs);
  const show = async (tab, target) => {
    await app.locator(`.navitem[data-tab="${tab}"]`).evaluate((el) => el.click());
    await app.waitForSelector(target, { timeout: 5000 });
    await app.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  };
  await show("seq", ".seqnode.k-start");
  for (const [width, height] of [[1280,860], [1024,768], [980,700], [960,640], [900,600]]) {
    await app.setViewportSize({ width, height });
    await app.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const [canvas, log, node] = await Promise.all(["#sq-canvas", "#sq-logbox", ".seqnode.k-start"]
      .map((sel) => app.locator(sel).first().boundingBox()));
    assert.ok(canvas.y + canvas.height <= log.y && node.y >= canvas.y && node.x >= canvas.x &&
      node.y + node.height <= canvas.y + canvas.height && node.x + node.width <= canvas.x + canvas.width,
      JSON.stringify({ width, height, canvas, log, node }));
  }
  // Double-clicking the canvas must place the new node under the pointer at non-default zoom.
  await app.setViewportSize({width:1920, height:1080});
  const setScale = value => app.locator("#ui-zoom").evaluate((el, v) => {
    el.value = v;
    el.dispatchEvent(new Event("change"));
  }, value);
  await setScale("1.25");
  const area = await app.locator("#sq-canvas").boundingBox();
  const px = area.x + area.width * .64, py = area.y + area.height * .64;
  await app.mouse.dblclick(px,py);
  const created = await app.locator(".seqnode.sel").boundingBox({timeout:3000});
  assert.ok(Math.abs(created.x + created.width/2 - px) < 4 && created.y <= py && py <= created.y + created.height,
    JSON.stringify({created,px,py}));
  const hoverPort = async selector => {
    const port = app.locator(selector);
    const {x,y,width,height} = await port.boundingBox();
    await app.mouse.move(x + width/2, y + height/2);
    await app.waitForSelector(selector + ".snap");
    return port;
  };
  const output = await hoverPort(".seqnode.k-start .seqport.out");
  assert.equal(await output.evaluate(el => getComputedStyle(el,"::after").animationName), "none");
  await app.emulateMedia({reducedMotion:"no-preference"});
  const ring = await output.evaluate(el => {
    const style = getComputedStyle(el,"::after");
    const r = el.getBoundingClientRect();
    const colors = new Set([style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor]);
    return [style.animationDuration, style.animationIterationCount, colors.size, style.pointerEvents,
      document.elementFromPoint(r.x + r.width/2, r.y + r.height/2) === el];
  });
  assert.deepEqual(ring, ["10.8s","infinite",1,"none",true]);
  await app.mouse.down();
  const input = await hoverPort(".seqnode.k-step .seqport.in");
  assert.notEqual(await input.evaluate(el => getComputedStyle(el,"::after").animationName), "none");
  await app.mouse.up();
  await app.waitForSelector(".seqedge.sel");
  assert.equal(await app.locator(".seqport.snap").count(), 0);
  await app.emulateMedia({reducedMotion:"reduce"});
  await setScale("1");
  await app.setViewportSize({width:900,height:600});
  // Exercise the production workflow UI using a local zero-delay loop.
  await app.evaluate(()=>localStorage.setItem("kdock_seq_graph",JSON.stringify({
    nodes:[{id:"n1",type:"start",x:50,y:40},{id:"n2",type:"delay",ms:0,x:320,y:40}],
    edges:[{from:"n1",port:"out",to:"n2"},{from:"n2",port:"out",to:"n2"}],
  })));
  const reloadSeq = async () => {
    await app.reload();
    await app.waitForFunction(()=>window.__xferTabs);
    await show("seq",".seqnode.k-delay");
  };
  await reloadSeq();
  const limit = app.locator("#sq-max-steps");
  const toggle = app.locator("#sq-limit-enabled");
  const track = app.locator(".seq-limit .ts-switch-track");
  assert.ok(await toggle.isChecked());
  assert.equal(await limit.inputValue(),"400");
  for (const invalid of ["","0","-2","2.5","1e3"]) {
    await limit.fill(invalid);
    assert.ok(await app.locator("#sq-limit-error").isVisible());
  }
  await app.click("#sq-run");
  assert.ok(await app.locator("#sq-progress").isHidden());
  await limit.fill("17");
  await app.click("#sq-run");
  await app.waitForFunction(()=>document.querySelector("#sq-progress").textContent === "17 / 17");
  assert.match(await app.locator("#sq-log").innerText(),/达到最大步数.*17/);
  await track.click();
  await reloadSeq();
  assert.ok(!await toggle.isChecked());
  assert.ok(await app.locator("#sq-unlimited").isVisible());
  await app.click("#sq-run");
  await app.waitForFunction(()=>parseInt(document.querySelector("#sq-progress").textContent,10)>400);
  assert.ok(await toggle.isDisabled());
  await app.click("#sq-stop");
  await app.waitForSelector("#sq-run:enabled");
  assert.match(await app.locator("#sq-progress").textContent(),/∞/);
  await track.click();
  assert.equal(await limit.inputValue(),"17");
  assert.ok(await limit.isEnabled());
  if (process.env.KDOCK_LIMIT_SHOT) await app.screenshot({path:process.env.KDOCK_LIMIT_SHOT});
  await show("calc", "#calc-pad button");
  const digits = await app.evaluate(() => Array.from({ length: 10 }, (_, n) => {
    const { x, y } = document.querySelector(`#calc-pad [data-act="d:${n}"]`).getBoundingClientRect();
    return { x, y };
  }));
  for (const n of [7, 4, 1]) {
    const [a,b,c] = digits.slice(n, n+3);
    assert.ok(a.y === b.y && a.y === c.y && a.x < b.x && b.x < c.x && a.x === digits[0].x, JSON.stringify(digits));
  }
  assert.ok(digits[7].y < digits[4].y && digits[4].y < digits[1].y && digits[1].y < digits[0].y);
  await app.click("#calc-show-history");
  assert.ok(await app.isVisible("#calc-hist-clear"));
  await show("logic", "#la-demo");
  await app.click("#la-demo");
  await app.waitForSelector("#la-labels .lalabel:not(.ladec)", {timeout:5000});
  const waves = await app.evaluate(() => {
    const wrap = document.querySelector("#la-wrap").getBoundingClientRect();
    const params = document.querySelector(".params").getBoundingClientRect();
    const bottom = document.querySelector(".lagrid").getBoundingClientRect().bottom;
    const rows = [...document.querySelectorAll("#la-labels .lalabel:not(.ladec)")].map(el => el.getBoundingClientRect());
    return { height: wrap.height, params: params.height, count: rows.filter(r => r.bottom <= Math.min(wrap.bottom,params.y,bottom) && r.top >= wrap.top).length };
  });
  assert.ok(waves.params <= 175 && waves.count >= 4, JSON.stringify(waves));
  await show("link", "#xfer-conn-btn");
  await app.click("#xfer-conn-btn");
  await app.waitForSelector("#xfer-conn-modal:not([hidden])", {timeout:3000});
  await app.locator('#xfer-conn-modal [data-mode="serial"] details.adv > summary').click();
  await app.waitForSelector("#serial-dtr", {timeout:3000});
  await app.click("#serial-dtr");
  const checked = await app.isChecked("#serial-dtr");
  await app.keyboard.press("Escape");
  await app.waitForSelector("#xfer-conn-btn:focus");
  await app.setViewportSize({ width:1280, height:860 });
  assert.equal(await app.isChecked("#serial-dtr"), checked);
  await app.setViewportSize({ width:900, height:600 });
  assert.equal(await app.isChecked("#serial-dtr"), checked);
  await show("flash", '[data-expand="flash"]');
  await app.click('[data-expand="flash"]');
  await app.waitForSelector("#fl-tool-openocd", {timeout:3000});
  await show("upgrade", "#upgrade-summary");
  assert.match(await app.innerText("#upgrade-summary"), /未选择固件/);
  await app.setViewportSize({width:1280,height:860});
  await app.click("#tb-settings");
  await app.click('[data-set="cache"]');
  await app.waitForSelector('#cache-list [data-key="sessions"]');
  assert.equal(await app.locator("#cache-list :checked").count(), 0);
  assert.ok(await app.isDisabled("#cache-del"));
  await app.check('#cache-list [data-key="sessions"]');
  await app.click("#cache-del");
  await app.waitForSelector(".kdmodal [data-cancel]:focus");
  assert.match(await app.innerText(".kdmodal"), /12 .*4.0 KB/);
  await app.keyboard.press("Escape");
  await app.waitForSelector("#cache-del:focus");
  assert.ok(await app.isChecked('#cache-list [data-key="sessions"]'));
  assert.ok(!await app.evaluate(() => window.destructiveCall));
  await app.click('[data-set="help"]');
  await app.click("#set-help-open");
  await app.waitForSelector("#help-modal:not([hidden])");
  await app.keyboard.press("Escape");
  await app.waitForSelector("#set-help-open:focus");
  await app.keyboard.press("Escape");
  await app.waitForSelector("#tb-settings:focus");
  await app.close();

  const matrixPages = ["link", "agent", "kb", "env", "runtime", "scope", "logic", "usb", "calc"];
  const matrix = [
    { name: "1920x1080@100", width: 1920, height: 1080, scale: 1 },
    { name: "2560x1440@100", width: 2560, height: 1440, scale: 1 },
    { name: "3840x2160@150", width: 3840, height: 2160, scale: 1.5 },
    { name: "1366x768@100", width: 1366, height: 768, scale: 1 },
    { name: "1366x768@125", width: 1366, height: 768, scale: 1.25 },
    { name: "1280x720@150", width: 1280, height: 720, scale: 1.5 },
    { name: "1024x768@125", width: 1024, height: 768, scale: 1.25 },
    { name: "900x600@100", width: 900, height: 600, scale: 1 },
    { name: "1500x950@200", width: 1500, height: 950, scale: 2 },
  ];
  const matrixResults = [];
  for (const profile of matrix) {
    await page.setViewportSize({ width: profile.width, height: profile.height });
    await page.evaluate(({ scale, width, height }) => {
      const root = document.documentElement;
      root.style.setProperty("--ui-scale", String(scale));
      root.style.setProperty("--app-vw", `${width / scale / 100}px`);
      root.style.setProperty("--app-vh", `${height / scale / 100}px`);
      root.dataset.uiScale = scale.toFixed(3);
      root.dataset.lang = "en";
    }, profile);
    for (const tab of matrixPages) {
      await page.evaluate((name) => window.__showAllPagesPage(name), tab);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const state = await page.evaluate((name) => {
        const work = [...document.querySelectorAll("[data-work]")].find((el) => !el.hidden);
        const param = [...document.querySelectorAll("[data-param]")].find((el) => !el.hidden);
        const w = work?.getBoundingClientRect();
        const p = param?.getBoundingClientRect();
        return {
          tab: name,
          work: work?.dataset.work || "",
          param: param?.dataset.param || "",
          workSize: w ? [Math.round(w.width), Math.round(w.height)] : [0, 0],
          paramSize: p ? [Math.round(p.width), Math.round(p.height)] : [0, 0],
          bodyOverflow: document.documentElement.scrollWidth - window.innerWidth,
          navOverflow: (() => {
            const n = document.querySelector(".nav");
            return n ? n.scrollWidth - n.clientWidth : 0;
          })(),
        };
      }, tab);
      if (!state.work || state.workSize[0] < 80 || state.workSize[1] < 80) {
        throw new Error(`${profile.name}/${tab}: work pane collapsed ${JSON.stringify(state)}`);
      }
      if (tab === "talk" || tab === "link" || tab === "upgrade") assert.equal(state.param, "");
      else if (!state.param) throw new Error(`${profile.name}/${tab}: parameter pane missing`);
      if (state.bodyOverflow > 2) {
        throw new Error(`${profile.name}/${tab}: body overflows by ${state.bodyOverflow}px`);
      }
      if (state.navOverflow > 2) {
        throw new Error(`${profile.name}/${tab}: nav overflows by ${state.navOverflow}px`);
      }
      matrixResults.push({ profile: profile.name, ...state });
    }
  }
  const toolbarPopovers = await page.evaluate(() => {
    const check = (tab, detailsSelector, itemSelector) => {
      window.__showAllPagesPage(tab);
      const work = document.querySelector(`[data-work="${tab}"]`);
      const details = work?.querySelector(detailsSelector);
      const box = details?.querySelector(".morebox");
      if (!work || !details || !box) return { tab, missing: true };
      details.open = true;
      const w = work.getBoundingClientRect();
      const r = box.getBoundingClientRect();
      const items = [...box.querySelectorAll(itemSelector)].map((el) => {
        const cr = el.getBoundingClientRect();
        const hit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
        return {
          inWork: cr.left >= w.left - 1 && cr.right <= w.right + 1 && cr.left >= 0 && cr.right <= innerWidth,
          clickable: !!hit && (el.contains(hit) || hit.contains(el)),
        };
      });
      details.open = false;
      const scale = Number(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
      return {
        tab,
        width: Math.round(r.width / scale),
        inWork: r.left >= w.left - 1 && r.right <= w.right + 1 && r.left >= 0 && r.right <= innerWidth,
        itemCount: items.length,
        allClickable: items.length > 0 && items.every((i) => i.inWork && i.clickable),
      };
    };
    return [
      check("seq", "details.more:nth-of-type(1)", "button"),
      check("seq", "details.more:nth-of-type(2)", "button"),
      check("runtime", "details.more", "label.chk"),
    ];
  });
  for (const pop of toolbarPopovers) {
    if (pop.missing || !pop.inWork || !pop.allClickable || pop.width > 300) {
      throw new Error(`Toolbar popover clipped or occluded: ${JSON.stringify(pop)}`);
    }
  }

  // Upward-opening transfer "More" popover must stay inside viewport on short windows.
  await page.setViewportSize({ width: 900, height: 600 });
  await page.evaluate(() => {
    const root = document.documentElement;
    root.style.setProperty("--ui-scale", "1");
    root.style.setProperty("--app-vw", "9px");
    root.style.setProperty("--app-vh", "6px");
    window.__showAllPagesPage("link");
    const more = document.getElementById("more-panel");
    if (more) more.open = true;
  });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const shortMoreRect = await page.evaluate(() => {
    const more = document.getElementById("more-panel");
    const r = more?.querySelector(".panelbox")?.getBoundingClientRect();
    if (more) more.open = false;
    return r ? { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) } : null;
  });
  if (!shortMoreRect || shortMoreRect.top < 0 || shortMoreRect.bottom > 600) {
    throw new Error(`Transfer more popover clipped on 900x600 viewport: ${JSON.stringify(shortMoreRect)}`);
  }

  await page.evaluate(() => localStorage.removeItem("kdock_nav_advanced_open"));
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.allPagesReady === "1");
  const badge = page.locator("#nav-advanced-count");
  const advancedClosed = await page.locator("#nav-advanced").isHidden();
  if (!await badge.isVisible()) throw new Error("Collapsed tools need their count");
  await page.locator("#nav-advanced-toggle").click();
  const advancedOpened = await page.locator("#nav-advanced").isVisible();
  if (await badge.isVisible()) throw new Error("Expanded tools should hide their count");
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.allPagesReady === "1");
  if (!await page.locator("#nav-advanced").isVisible() || await badge.isVisible()) {
    throw new Error("Reload lost the expanded tool state");
  }
  await page.locator("#nav-advanced-toggle").click();
  if (!await badge.isVisible()) throw new Error("Collapsing tools should restore their count");
  const advancedCount = await badge.textContent();
  if (!advancedClosed || !advancedOpened) throw new Error("Advanced navigation did not toggle correctly");
  if (Number(advancedCount) !== 12) throw new Error(`Advanced count should be 12, got ${advancedCount}`);

  console.log(JSON.stringify({
    ok: true,
    selectArrowAlignment,
    pageCount: pages.length,
    pages: results,
    adbUi,
    logGutter,
    agentLayout,
    agentAfterWindowShrink,
    navStability,
    paramToggleStability,
    agentParamScrollAnchor,
    agentVisual,
    turnVisual,
    codeCopyState,
    codeCopyResult,
    visualizeState,
    visualizeExtendedState,
    railCentering,
    railScroll,
    railHover,
    railPreview: { ...previewState, stayedOpen: previewStayedOpen, closed: previewClosed },
    updateIndicatorUi,
    composerUi,
    responsiveMatrix: {
      profiles: matrix.length,
      pageChecks: matrixResults.length,
      maxBodyOverflow: Math.max(0, ...matrixResults.map((x) => x.bodyOverflow)),
      maxNavOverflow: Math.max(0, ...matrixResults.map((x) => x.navOverflow)),
    },
    advancedNav: { closedByDefault: advancedClosed, opens: advancedOpened, count: Number(advancedCount) },
  }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
