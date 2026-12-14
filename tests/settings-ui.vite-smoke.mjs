import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";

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

const profiles = [
  { name: "1500x950", width: 1500, height: 950, scale: 1 },
  { name: "1366x768", width: 1366, height: 768, scale: 1 },
  { name: "1024x768@125", width: 1024, height: 768, scale: 1.25 },
  { name: "900x600", width: 900, height: 600, scale: 1 },
  { name: "800x600@110", width: 800, height: 600, scale: 1.1 },
  { name: "1500x950@200", width: 1500, height: 950, scale: 2 },
];

let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  const port = typeof address === "object" && address ? address.port : 1450;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${port}/tests/all-pages.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.allPagesReady === "1");
  await page.evaluate(async () => {
    const source = await fetch("/index.html").then((response) => response.text());
    const parsed = new DOMParser().parseFromString(source, "text/html");
    const root = document.getElementById("ui-root");
    root.prepend(parsed.querySelector("header.titlebar"));
    root.appendChild(parsed.querySelector("#settings-modal"));
    root.appendChild(parsed.querySelector("#ag-dlg"));
    root.appendChild(parsed.querySelector("#app-update-dlg"));
    document.getElementById("settings-modal").hidden = false;
  });

  const results = [];
  for (const profile of profiles) {
    await page.setViewportSize({ width: profile.width, height: profile.height });
    await page.evaluate(({ scale, width, height }) => {
      const root = document.documentElement;
      root.style.setProperty("--ui-scale", String(scale));
      root.style.setProperty("--app-vw", `${width / scale / 100}px`);
      root.style.setProperty("--app-vh", `${height / scale / 100}px`);
      root.dataset.uiScale = scale.toFixed(3);
      document.getElementById("settings-modal").hidden = false;
      document.querySelectorAll(".setpane").forEach((pane) => {
        pane.hidden = pane.dataset.setpane !== "general";
      });
    }, profile);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const state = await page.evaluate(() => {
      const box = document.querySelector("#settings-modal .modalbox");
      const body = document.querySelector("#settings-modal .modalbody");
      const nav = document.querySelector("#settings-modal .modalnav");
      const content = document.querySelector("#settings-modal .modalcontent");
      const panes = document.querySelector("#settings-modal .settings-panes");
      const firstTab = document.querySelector("#settings-modal .modaltab");
      const firstField = document.querySelector('#settings-modal .setpane[data-setpane="general"] > .field');
      const firstInput = document.getElementById("set-output-dir");
      const rect = box.getBoundingClientRect();
      const tabStyle = getComputedStyle(firstTab);
      const fieldStyle = firstField ? getComputedStyle(firstField) : null;
      const inputStyle = firstInput ? getComputedStyle(firstInput) : null;
      return {
        box: {
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          right: Math.round(rect.right),
          bottom: Math.round(rect.bottom),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        viewport: { width: innerWidth, height: innerHeight },
        navGroups: document.querySelectorAll(".modalnav-group").length,
        tabs: document.querySelectorAll(".modaltab").length,
        navFlex: getComputedStyle(nav).flexDirection,
        tabMinHeight: parseFloat(tabStyle.minHeight),
        navOverflow: nav.scrollHeight - nav.clientHeight,
        visibleTabs: [...nav.querySelectorAll(".modaltab")].filter(tab => {
          const rect = tab.getBoundingClientRect();
          const bounds = nav.getBoundingClientRect();
          return rect.right <= bounds.right + 1 && rect.bottom <= bounds.bottom + 1;
        }).length,
        navIconWidth: parseFloat(getComputedStyle(document.querySelector(".modalnavico")).width),
        appNavIconWidth: parseFloat(getComputedStyle(document.querySelector(".navitem .navico")).width),
        topbarIconWidth: parseFloat(getComputedStyle(document.querySelector(".tbs-svg")).width),
        updateIconWidth: parseFloat(getComputedStyle(document.querySelector(".tb-update-ico")).width),
        actionIconWidth: parseFloat(getComputedStyle(document.querySelector(".btn-ico")).width),
        fieldDisplay: fieldStyle?.display || "",
        fieldColumns: fieldStyle?.gridTemplateColumns || "",
        fieldHeight: firstField ? Math.round(firstField.getBoundingClientRect().height) : 0,
        inputHeight: firstInput ? Math.round(firstInput.getBoundingClientRect().height) : 0,
        inputComputedHeight: inputStyle ? parseFloat(inputStyle.height) : 0,
        contentOverflow: content.scrollWidth - content.clientWidth,
        panesOverflow: panes.scrollWidth - panes.clientWidth,
      };
    });
    const outside = state.box.left < -2 || state.box.top < -2
      || state.box.right > state.viewport.width + 2 || state.box.bottom > state.viewport.height + 2;
    const shouldStack = profile.width / profile.scale <= 760;
    if (outside || state.navGroups !== 3 || state.tabs !== 12
        || state.tabMinHeight < (shouldStack ? 34 : 31) || state.tabMinHeight > 44
        || state.navOverflow > 1 || state.visibleTabs < (shouldStack ? 5 : 12)
        || Math.abs(state.navIconWidth - 18) > .1
        || Math.abs(state.appNavIconWidth - 20) > .1
        || Math.abs(state.topbarIconWidth - 15) > .1 || Math.abs(state.updateIconWidth - 15) > .1
        || Math.abs(state.actionIconWidth - 15) > .1
        || state.fieldDisplay !== "grid" || !state.fieldColumns || state.fieldHeight < 50
        || Math.abs(state.inputComputedHeight - 38) > .1 || state.inputHeight < 34
        || state.contentOverflow > 2 || state.panesOverflow > 2
        || (shouldStack ? state.navFlex !== "row" : state.navFlex !== "column")) {
      throw new Error(`${profile.name}: settings layout failed ${JSON.stringify(state)}`);
    }
    results.push({ profile: profile.name, ...state });
    if (process.env.KDOCK_SETTINGS_SHOT && profile === profiles[0]) {
      await page.screenshot({ path: resolve(root, process.env.KDOCK_SETTINGS_SHOT) });
    }
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  const settingsPages = await page.evaluate(async () => {
    const modal = document.getElementById("settings-modal");
    const show = (name) => {
      modal.hidden = false;
      document.querySelectorAll(".setpane").forEach((pane) => {
        pane.hidden = pane.dataset.setpane !== name;
      });
      const content = document.querySelector("#settings-modal .settings-panes");
      if (content) content.scrollTop = 0;
    };
    show("model");
    const tabs = [...document.querySelectorAll("#ag-prov-tabs .segtab")];
    const current = document.querySelector(".provcurrent");
    const pick = document.getElementById("ag-prov-step-pick");
    const form = document.getElementById("ag-prov-step-form");
    const model = {
      tabs: tabs.map((tab) => tab.textContent.trim()),
      currentDisplay: current ? getComputedStyle(current).display : "",
      presetGridColumns: getComputedStyle(document.getElementById("ag-preset-grid")).gridTemplateColumns,
      pickerVisible: !!pick && !pick.hidden,
      formHidden: !!form && form.hidden,
      addButton: !!document.getElementById("ag-prov-add"),
      advancedCollapsed: !document.querySelector(".provadvanced")?.open,
      capacityVisible: !document.getElementById("ag-p-ctx")?.closest("details"),
      toolsVisible: !document.getElementById("ag-p-tools")?.closest("details"),
      advancedSections: document.querySelectorAll(".provadvanced").length,
      freeControls: document.querySelectorAll(
        "#ag-free-toggle, #ag-prov-free, #ag-prov-amd, #amd-load-list, #ag-model-busy",
      ).length,
      catalogEntry: !!document.getElementById("ag-open-catalog"),
    };
    document.getElementById("ag-prov-step-pick").hidden = true;
    form.hidden = false;
    document.querySelector('[data-provtab-pane="use"]').hidden = true;
    document.querySelector('[data-provtab-pane="new"]').hidden = false;
    const capacityInput = document.getElementById("ag-p-ctx");
    const capacityField = capacityInput.closest(".field");
    const capacityLabel = capacityField.querySelector("label");
    const capacity = {
      inputWidth: capacityInput.getBoundingClientRect().width,
      inputHeight: capacityInput.getBoundingClientRect().height,
      fieldWidth: capacityField.getBoundingClientRect().width,
      maxWidth: getComputedStyle(capacityInput).maxWidth,
      labelAbove: capacityLabel.getBoundingClientRect().bottom <= capacityInput.getBoundingClientRect().top,
    };
    show("theme");
    const themeRoot = document.getElementById("theme-studio-root");
    const { createThemeStudio, sanitizeThemeStudio } = await import("/src/theme-studio.js");
    let studioState = sanitizeThemeStudio(null);
    const studio = createThemeStudio({
      invoke: async () => [],
      dlgOpen: async () => null,
      toast: () => {},
      en: (t) => t,
      getLang: () => "zh",
      onPersist: () => {},
      applyCoreTheme: () => {},
      getState: () => studioState,
      setState: (s) => { studioState = s; },
    });
    studio.mountUi();
    const cards = [...themeRoot.querySelectorAll(".ts-card")];
    const atmCards = [...themeRoot.querySelectorAll(".ts-atm-card")];
    const anchorBtns = [...themeRoot.querySelectorAll(".ts-anchor-btn")];
    const scheme = {
      count: cards.length,
      atmCount: atmCards.length,
      anchorCount: anchorBtns.length,
      width: cards[0]?.getBoundingClientRect().width || 0,
      height: cards[0]?.getBoundingClientRect().height || 0,
      gap: parseFloat(getComputedStyle(themeRoot.querySelector(".ts-grid")).gap),
      overflow: themeRoot ? themeRoot.scrollWidth - themeRoot.clientWidth : 0,
    };
    const font = {
      studio: !!document.querySelector(".fontstudio"),
      select: !!document.getElementById("ui-font"),
      customHidden: !!document.getElementById("ui-font-custom")?.hidden,
      preview: document.getElementById("ui-font-preview")?.textContent.trim() || "",
      bodyFamily: getComputedStyle(document.body).fontFamily,
    };
    const fsSel = document.getElementById("ui-font-scale");
    const zmSel = document.getElementById("ui-zoom");
    fsSel.innerHTML = "";
    for (const [v, t] of [["small", "小"], ["normal", "标准"], ["large", "大"], ["xlarge", "Extra large"]]) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t;
      fsSel.appendChild(o);
    }
    fsSel.value = "xlarge";
    zmSel.innerHTML = "";
    for (const [v, t] of [["1", "100%"], ["1.25", "125%"], ["1.6", "160%"]]) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t;
      zmSel.appendChild(o);
    }
    zmSel.value = "1.25";
    show("cache");
    const cache = {
      hero: !!document.querySelector(".cachehero"),
      toolbar: !!document.querySelector(".cachetoolbar"),
      listClass: document.getElementById("cache-list")?.className || "",
    };
    const settingsZ = Number.parseInt(getComputedStyle(modal).zIndex, 10);
    const confirm = document.getElementById("ag-dlg");
    const update = document.getElementById("app-update-dlg");
    confirm.hidden = false;
    update.hidden = false;
    const layer = {
      settingsZ,
      confirmZ: Number.parseInt(getComputedStyle(confirm).zIndex, 10),
      updateZ: Number.parseInt(getComputedStyle(update).zIndex, 10),
      cacheZ: 0,
    };
    const kd = document.createElement("div");
    kd.className = "kdmodal";
    document.body.appendChild(kd);
    layer.cacheZ = Number.parseInt(getComputedStyle(kd).zIndex, 10);
    kd.remove();
    confirm.hidden = true;
    update.hidden = true;
    return { model, capacity, scheme, font, cache, layer };
  });
  if (settingsPages.model.tabs.join("|") !== "已配置|添加模型"
      || settingsPages.model.currentDisplay !== "grid"
      || !settingsPages.model.presetGridColumns
      || !settingsPages.model.pickerVisible
      || !settingsPages.model.formHidden
      || !settingsPages.model.addButton
      || !settingsPages.model.advancedCollapsed
      || !settingsPages.model.capacityVisible
      || !settingsPages.model.toolsVisible
      || settingsPages.model.advancedSections !== 2
      || settingsPages.model.freeControls !== 0
      || !settingsPages.model.catalogEntry
      || !settingsPages.capacity.labelAbove
      || settingsPages.capacity.inputHeight < 34
      || settingsPages.capacity.inputWidth / settingsPages.capacity.fieldWidth < 0.85
      || settingsPages.capacity.maxWidth !== "none"
      || settingsPages.scheme.count !== 16
      || settingsPages.scheme.atmCount !== 8
      || settingsPages.scheme.anchorCount !== 9
      || settingsPages.scheme.width < 120 || settingsPages.scheme.height < 64
      || settingsPages.scheme.gap < 6 || settingsPages.scheme.overflow > 2
      || !settingsPages.font.studio
      || !settingsPages.font.select
      || !settingsPages.font.customHidden
      || !settingsPages.font.preview.includes("KDock")
      || !settingsPages.font.bodyFamily
      || !settingsPages.cache.hero
      || !settingsPages.cache.toolbar
      || !settingsPages.cache.listClass.includes("cache-list")
      || settingsPages.layer.confirmZ <= settingsPages.layer.settingsZ
      || settingsPages.layer.updateZ <= settingsPages.layer.settingsZ
      || settingsPages.layer.cacheZ <= settingsPages.layer.settingsZ) {
    throw new Error(`Settings pages failed: ${JSON.stringify(settingsPages)}`);
  }
  const themeScaleProfiles = [
    { name: "1366x768@100", width: 1366, height: 768, scale: 1 },
    { name: "1366x768@125", width: 1366, height: 768, scale: 1.25 },
    { name: "1366x768@150", width: 1366, height: 768, scale: 1.5 },
    { name: "1366x768@175", width: 1366, height: 768, scale: 1.75 },
    { name: "1366x768@200", width: 1366, height: 768, scale: 2 },
    { name: "900x600@175", width: 900, height: 600, scale: 1.75 },
  ];
  const themeScaleResults = [];
  for (const profile of themeScaleProfiles) {
    await page.setViewportSize({ width: profile.width, height: profile.height });
    await page.evaluate(({ scale, width, height }) => {
      const root = document.documentElement;
      root.style.setProperty("--ui-scale", String(scale));
      root.style.setProperty("--app-vw", `${width / scale / 100}px`);
      root.style.setProperty("--app-vh", `${height / scale / 100}px`);
      root.dataset.uiScale = scale.toFixed(3);
      document.getElementById("settings-modal").hidden = false;
      document.querySelectorAll(".setpane").forEach((pane) => {
        pane.hidden = pane.dataset.setpane !== "theme";
      });
      document.querySelector(".theme-scale-row")?.scrollIntoView({ block: "center" });
    }, profile);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const check = await page.evaluate(() => {
      const row = document.querySelector(".theme-scale-row");
      const panes = document.querySelector("#settings-modal .settings-panes");
      const fs = document.getElementById("ui-font-scale");
      const zm = document.getElementById("ui-zoom");
      const fsLb = document.querySelector('label[for="ui-font-scale"]');
      const zmLb = document.querySelector('label[for="ui-zoom"]');
      const els = [fsLb, fs, zmLb, zm];
      const rects = els.map((el) => el.getBoundingClientRect());
      let overlaps = 0;
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i], b = rects[j];
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ox > 0.5 && oy > 0.5) overlaps++;
        }
      }
      const rowRect = row.getBoundingClientRect();
      const outsideRow = rects.some(
        (r) => r.left < rowRect.left - 1 || r.right > rowRect.right + 1
          || r.top < rowRect.top - 1 || r.bottom > rowRect.bottom + 1,
      );
      const fsStyle = getComputedStyle(fs);
      const zmStyle = getComputedStyle(zm);
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      const textWidth = (sel, style) => {
        ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        return ctx.measureText(sel.options[sel.selectedIndex]?.textContent || "").width;
      };
      const fsInner = parseFloat(fsStyle.width) - parseFloat(fsStyle.paddingLeft) - parseFloat(fsStyle.paddingRight);
      const zmInner = parseFloat(zmStyle.width) - parseFloat(zmStyle.paddingLeft) - parseFloat(zmStyle.paddingRight);
      return {
        overlaps,
        outsideRow,
        rowOverflow: row.scrollWidth - row.clientWidth,
        panesOverflow: panes.scrollWidth - panes.clientWidth,
        fsPaddingRight: parseFloat(fsStyle.paddingRight),
        zmPaddingRight: parseFloat(zmStyle.paddingRight),
        fsInner,
        fsText: textWidth(fs, fsStyle),
        zmInner,
        zmText: textWidth(zm, zmStyle),
      };
    });
    if (check.overlaps > 0 || check.outsideRow
        || check.rowOverflow > 2 || check.panesOverflow > 2
        || check.fsPaddingRight < 30 || check.zmPaddingRight < 30
        || check.fsInner < check.fsText + 4 || check.zmInner < check.zmText + 4) {
      throw new Error(`Theme scale layout failed at ${profile.name}: ${JSON.stringify(check)}`);
    }
    themeScaleResults.push({ profile: profile.name, ...check });
  }
  // Exercise the real event handlers as well as the static layout fixture.
  for (const lang of ["zh", "en"]) {
    const app = await browser.newPage({ viewport: { width: lang === "zh" ? 900 : 720, height: 600 } });
    app.setDefaultTimeout(8000);
    app.on("pageerror", error => errors.push(String(error)));
    await mockDesktop(app, { mode: lang === "zh" ? "dark" : "light" }, lang);
    await app.goto(`http://127.0.0.1:${port}/`);
    await app.waitForFunction(() => window.__xferTabs);
    if (lang === "en") await app.keyboard.press("Control+Comma");
    else await app.click("#tb-settings");
    const finder = app.locator("#settings-search");
    const results = app.locator("#settings-results");
    await finder.fill("API Key");
    await finder.press("Enter");
    await app.waitForSelector('.modaltab[data-set="model"][aria-pressed="true"]');
    await finder.click();
    await app.waitForSelector("#settings-result-general");
    if (await results.locator('[role="option"]').count() !== 12) throw new Error("Missing settings categories");
    await finder.press("ArrowDown");
    await finder.press("Enter");
    await app.waitForSelector("#ts-scenes .ts-scene");
    const scroller = app.locator("#settings-modal .settings-panes");
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
    if (!await scroller.evaluate(el => el.scrollTop > 0)) throw new Error("Expected a long theme page");
    await finder.fill(lang === "zh" ? "快捷键" : "hotkey");
    await results.locator("#settings-result-shortcuts").click();
    await app.waitForSelector(".sc-toolbar");
    if (await scroller.evaluate(el => el.scrollTop > 1)) throw new Error("Scroll carried over from theme");
    await finder.fill("zzzzzz");
    await app.waitForFunction(() => /未找到匹配结果|No matching results/.test(document.querySelector("#settings-results").textContent));
    if (await results.textContent() !== (lang === "zh" ? "未找到匹配结果" : "No matching results")) {
      throw new Error("Missing localized empty search result");
    }
    await finder.press("Escape");
    if (await results.isVisible() || !await app.locator("#settings-modal").isVisible()) throw new Error("Escape did not dismiss only search");
    await finder.fill(lang === "zh" ? "归属地" : "quota");
    await finder.press("Enter");
    await app.waitForSelector("#netip-retry");
    const selected = await app.locator('.modaltab[aria-pressed="true"]').evaluate(tab => {
      const nav = tab.closest(".modalnav").getBoundingClientRect();
      const rect = tab.getBoundingClientRect();
      return tab.dataset.set === "netip" && rect.left >= nav.left - 1 && rect.right <= nav.right + 1
        && tab.querySelector("b").textContent === document.querySelector("#set-section-title").textContent;
    });
    if (!selected) throw new Error("Selected settings page is outside the navigation or mislabeled");
    await finder.fill(lang === "zh" ? "字体" : "font");
    await finder.press("Enter");
    await app.waitForSelector("#ui-font:focus");
    if (!await app.locator("#ui-font").evaluate(el => {
      const bounds = el.closest(".settings-panes").getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    })) throw new Error("Font search did not reveal the control");
    await app.close();
  }
  if (errors.length) throw new Error(`Settings page errors: ${errors.join("; ")}`);
  console.log(JSON.stringify({ ok: true, profiles: results, settingsPages, themeScaleResults }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
