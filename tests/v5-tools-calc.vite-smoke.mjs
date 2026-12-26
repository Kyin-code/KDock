import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const executablePath = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find(existsSync);
if (!executablePath) throw new Error("Microsoft Edge was not found");

const server = await createServer({
  root,
  configFile: resolve(root, "vite.config.js"),
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  logLevel: "error",
});

function relLum([r, g, b]) {
  const c = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrastRatio(fg, bg) {
  const l1 = relLum(fg), l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  const port = typeof address === "object" && address ? address.port : 1442;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1032 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.addInitScript(() => {
    localStorage.setItem("kdock_lang", "zh");
    window.__savedBatchFiles = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      invoke(cmd, args) {
        if (cmd.startsWith("plugin:event|")) return Promise.resolve(1);
        if (cmd === "plugin:dialog|open") return Promise.resolve("D:\\work\\sample_device.json");
        if (cmd === "plugin:dialog|save") return Promise.resolve("D:\\work\\saved_batch.txt");
        if (cmd === "plugin:fs|write_text_file") {
          window.__savedBatchFiles.push(args?.path || "saved");
          return Promise.resolve(null);
        }
        if (cmd === "file_read_text") {
          return Promise.resolve({ text: '{\n  "id": 1,\n  "name": "kdock"\n}\n', bytes: 32, utf8: true, eol: "LF" });
        }
        if (cmd === "list_ports") return Promise.resolve([]);
        if (cmd === "get_stats") return Promise.resolve({ connected: false, tx: 0, rx: 0, log_lines: 0 });
        if (cmd === "load_ui_prefs" || cmd === "load_cmds" || cmd === "load_connection_names") return Promise.resolve(null);
        return Promise.reject(new Error(`mock unimplemented: ${cmd}`));
      },
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  });

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.navitem[data-tab="link"]', { timeout: 20_000 });

  const gotoTab = async (tab) => {
    await page.evaluate((t) => {
      document.querySelector("#nav-adv-toggle, .navadv-toggle, [data-adv-toggle]")?.click();
      const nav = document.querySelector(`.navitem[data-tab="${t}"]`);
      if (nav && nav.hidden) document.querySelector("#nav-adv-toggle, .navadv-toggle, [data-adv-toggle]")?.click();
      document.querySelector(`.navitem[data-tab="${t}"]`)?.click();
    }, tab);
    await page.waitForSelector(`.workpane[data-work="${tab}"]:not([hidden])`, { timeout: 15_000 });
    await page.waitForTimeout(140);
  };

  // =========================================================================
  // 1. REQ-17: Batch Text (all 11 items)
  // =========================================================================
  await gotoTab("batch");
  await page.waitForFunction(() => document.getElementById("bt-in")?.__bound, { timeout: 15_000 });

  const batchAudit = await page.evaluate(() => {
    const hero = document.querySelector('.workpane[data-work="batch"] .batchhero');
    const rightTools = document.querySelector('.parampane[data-param="batch"] > .trow.dctools');
    const sendBar = document.querySelector('.workpane[data-work="batch"] .btsendbar');
    const copyBtn = document.getElementById("bt-copy");
    const dlBtn = document.getElementById("bt-download");
    const inTa = document.getElementById("bt-in");
    const inHead = document.querySelector("#bt-in-col .cardtitle");
    const outCol = document.getElementById("bt-out")?.closest(".btcol");
    const outHead = outCol?.querySelector(".cardtitle");
    const inRect = document.getElementById("bt-in-col").getBoundingClientRect();
    const outRect = outCol.getBoundingClientRect();
    const inStatus = document.getElementById("bt-in-status");
    const indentRow = document.getElementById("bt-indent")?.closest(".dcrow");
    const indentBtn = document.getElementById("bt-indent-run");
    const statusRange = document.createRange();
    statusRange.selectNodeContents(inStatus);
    const statusTextRect = statusRange.getBoundingClientRect();
    const statusBoxRect = inStatus.getBoundingClientRect();
    return {
      heroHidden: getComputedStyle(hero).display === "none",
      rightToolsHidden: getComputedStyle(rightTools).display === "none",
      sendBarHidden: getComputedStyle(sendBar).display === "none",
      copyHidden: getComputedStyle(copyBtn).display === "none",
      placeholder: inTa.getAttribute("placeholder") || "",
      inHeadH: Math.round(inHead.getBoundingClientRect().height),
      outHeadH: Math.round(outHead.getBoundingClientRect().height),
      inFilename: document.getElementById("bt-in-filename")?.textContent || "",
      outFilename: document.getElementById("bt-out-filename")?.textContent || "",
      middleGapPx: Math.round(outRect.left - inRect.right),
      dlWidth: Math.round(dlBtn.getBoundingClientRect().width),
      dlHasSvg: Boolean(dlBtn.querySelector("svg")),
      statusAlign: getComputedStyle(inStatus).justifyContent,
      statusTextAlign: getComputedStyle(inStatus).textAlign,
      statusRightGapPx: Math.round(statusBoxRect.right - statusTextRect.right),
      statusLeftGapPx: Math.round(statusTextRect.left - statusBoxRect.left),
      statusTierWide: inStatus.dataset.tier,
      findCountEmpty: (document.getElementById("bt-find-count")?.textContent || "").trim() === "",
      indentBtnInRow: Boolean(indentRow && indentBtn && indentBtn.getBoundingClientRect().right <= indentRow.getBoundingClientRect().right + 2),
      overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
    };
  });
  assert.equal(batchAudit.heroHidden, true, "REQ-17 ①: top LINE PIPELINE banner must be hidden");
  assert.equal(batchAudit.rightToolsHidden, true, "REQ-17 ③: redundant right-pane title bar must be hidden");
  assert.equal(batchAudit.sendBarHidden, true, "REQ-17 ⑧: bottom send queue bar must be hidden");
  assert.equal(batchAudit.copyHidden, true, "REQ-17 ⑩: redundant Copy button must be hidden");
  assert.equal(batchAudit.placeholder, "", "REQ-17 ⑨: empty input placeholder must be cleared");
  assert.ok(batchAudit.inHeadH <= 36 && batchAudit.outHeadH <= 36, `REQ-17 ②: editor headers must be compact single-row: ${JSON.stringify(batchAudit)}`);
  assert.ok(batchAudit.inFilename.length > 0 && batchAudit.outFilename.length > 0, "REQ-17 ⑪: filename slot must render");
  assert.ok(batchAudit.middleGapPx <= 28, `REQ-17 ⑥: middle gap should be compact (<=28px), got ${batchAudit.middleGapPx}px`);
  assert.ok(batchAudit.dlWidth <= 32 && batchAudit.dlHasSvg, `REQ-17 ⑩: Save As must be compact icon button: ${JSON.stringify(batchAudit)}`);
  assert.equal(batchAudit.statusTextAlign, "right", "REQ-17 ⑦: status bar textAlign must be right");
  assert.ok(batchAudit.statusRightGapPx <= 16 && batchAudit.statusLeftGapPx > batchAudit.statusRightGapPx, `REQ-17 ⑦: status bar text must visually align right: ${JSON.stringify(batchAudit)}`);
  assert.equal(batchAudit.statusTierWide, "wide", "REQ-17 ⑦: status bar should show wide tier at 1920px");
  assert.equal(batchAudit.findCountEmpty, true, "REQ-17 ⑤: empty query must not display raw clutter");
  assert.equal(batchAudit.indentBtnInRow, true, "REQ-17 ④: indent Run button must stay aligned inside panel");
  assert.equal(batchAudit.overflow, false, "batch page has horizontal overflow at 1920x1032");

  // Import file -> filename updates & Ctrl+Shift+S triggers Save As
  await page.click("#bt-import");
  await page.waitForTimeout(160);
  const importedNames = await page.evaluate(() => ({
    inName: document.getElementById("bt-in-filename")?.textContent || "",
    outName: document.getElementById("bt-out-filename")?.textContent || "",
  }));
  assert.equal(importedNames.inName, "sample_device.json", "REQ-17 ⑪: imported filename must show in left header");
  assert.equal(importedNames.outName, "sample_device.out.json", "REQ-17 ⑪: derived output filename must show in right header");

  await page.keyboard.press("Control+Shift+S");
  await page.waitForTimeout(160);
  const savedCount = await page.evaluate(() => window.__savedBatchFiles.length);
  assert.equal(savedCount, 1, "REQ-17 ⑩: Ctrl+Shift+S must trigger Save As");

  // Narrow viewport adapts status bar tier down cleanly
  await page.setViewportSize({ width: 854, height: 480 });
  await page.waitForTimeout(200);
  const narrowBatch = await page.evaluate(() => ({
    tier: document.getElementById("bt-in-status")?.dataset.tier,
    text: document.getElementById("bt-in-status")?.textContent || "",
    overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
  }));
  assert.notEqual(narrowBatch.tier, "wide", `REQ-17 ⑦: narrow viewport should downgrade status tier, got ${JSON.stringify(narrowBatch)}`);
  assert.equal(narrowBatch.overflow, false, "batch page has horizontal overflow at 854x480");

  // =========================================================================
  // 2. REQ-18: Calculator full-fill proportion across viewports x scales
  // =========================================================================
  await gotoTab("calc");
  await page.waitForSelector("#calc-pad button", { timeout: 15_000 });
  const calcMatrix = [];
  for (const vp of [
    { width: 1920, height: 1032 },
    { width: 1296, height: 869 },
    { width: 900, height: 600 },
    { width: 854, height: 480 },
  ]) {
    await page.setViewportSize(vp);
    for (const scale of [1, 1.25, 1.5]) {
      await page.evaluate((sc) => {
        document.documentElement.style.setProperty("--ui-scale", String(sc));
        document.documentElement.dataset.uiScale = String(sc);
        window.dispatchEvent(new Event("resize"));
      }, scale);
      await page.waitForTimeout(120);
      const geom = await page.evaluate(() => {
        const pane = document.querySelector('.workpane[data-work="calc"]').getBoundingClientRect();
        const pad = document.querySelector(".calcpadcard").getBoundingClientRect();
        const prog = document.querySelector(".calcprog").getBoundingClientRect();
        const view = document.querySelector(".calcview").getBoundingClientRect();
        const padBtns = [...document.querySelectorAll("#calc-pad button")].filter((b) => getComputedStyle(b).display !== "none");
        const clippedBtns = padBtns.filter((b) => {
          const r = b.getBoundingClientRect();
          return r.right > pad.right + 2 || r.bottom > pad.bottom + 2 || r.width < 10 || r.height < 10;
        }).length;
        const fillRatio = (Math.max(pad.bottom, prog.bottom) - view.top) / Math.max(1, pane.height);
        return {
          fillRatio: Number(fillRatio.toFixed(2)),
          clippedBtns,
          padProgDiff: Math.round(Math.abs(pad.height - prog.height)),
          overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
        };
      });
      assert.equal(geom.overflow, false, `REQ-18: calc overflow at ${vp.width}x${vp.height}@${scale}`);
      assert.equal(geom.clippedBtns, 0, `REQ-18: calc buttons clipped at ${vp.width}x${vp.height}@${scale}: ${JSON.stringify(geom)}`);
      assert.ok(geom.fillRatio >= 0.72, `REQ-18: calc under-filled (${geom.fillRatio}) at ${vp.width}x${vp.height}@${scale}`);
      calcMatrix.push({ vp: `${vp.width}x${vp.height}`, scale, ...geom });
    }
  }
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--ui-scale");
    document.documentElement.dataset.uiScale = "1";
  });

  // =========================================================================
  // 3. REQ-21: Data Calc focused sub-tool tabs + Paper & Nord contrast >= 4.5
  // =========================================================================
  await page.setViewportSize({ width: 1296, height: 869 });
  await gotoTab("datacalc");
  await page.waitForSelector("#dc-tabs .dc-tab", { timeout: 15_000 });

  const dcInit = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll("#dc-tabs .dc-tab")].map((b) => b.dataset.dcTab);
    const visibleSecs = [...document.querySelectorAll('.workpane[data-work="datacalc"] .dcsection')]
      .filter((s) => getComputedStyle(s).display !== "none")
      .map((s) => s.dataset.dcsec);
    const paramsHidden = getComputedStyle(document.querySelector(".split > .params")).display === "none";
    return { tabs, visibleSecs, paramsHidden };
  });
  assert.ok(dcInit.tabs.length >= 9, `REQ-21: expected 9 sub-tool tabs, got ${JSON.stringify(dcInit.tabs)}`);
  assert.equal(dcInit.visibleSecs.length, 1, `REQ-21: only 1 focused section should be visible at once, got ${JSON.stringify(dcInit.visibleSecs)}`);
  assert.equal(dcInit.paramsHidden, true, "REQ-21: redundant right sidebar must be hidden on datacalc");

  // Switch through JSON, Radix, Baud tabs cleanly — verify CR #275 ④ JSON output <textarea> stays visible after formatting
  await page.click('#dc-tabs .dc-tab[data-dc-tab="json"]');
  await page.fill("#dc-json-in", '{"b":2,"a":1}');
  await page.click("#dc-json-fmt");
  await page.waitForTimeout(80);
  const jsonOutCheck = await page.evaluate(() => {
    const out = document.getElementById("dc-json-out");
    const rect = out?.getBoundingClientRect();
    const cs = out ? getComputedStyle(out) : null;
    return {
      display: cs?.display || "",
      visibility: cs?.visibility || "",
      width: Math.round(rect?.width || 0),
      height: Math.round(rect?.height || 0),
      value: out?.value || "",
    };
  });
  assert.notEqual(jsonOutCheck.display, "none", `CR #275 ④: #dc-json-out textarea must not be hidden by :empty: ${JSON.stringify(jsonOutCheck)}`);
  assert.ok(jsonOutCheck.width >= 100 && jsonOutCheck.height >= 80, `#dc-json-out textarea undersized: ${JSON.stringify(jsonOutCheck)}`);
  assert.match(jsonOutCheck.value, /"b":\s*2/);
  assert.match(jsonOutCheck.value, /"a":\s*1/);

  await page.click('#dc-tabs .dc-tab[data-dc-tab="radix"]');
  await page.fill("#dc-num", "0x1234");
  await page.click("#dc-go");
  await page.waitForTimeout(80);
  const radixOut = await page.evaluate(() => ({
    visibleSecs: [...document.querySelectorAll('.workpane[data-work="datacalc"] .dcsection')]
      .filter((s) => getComputedStyle(s).display !== "none").map((s) => s.dataset.dcsec),
    text: document.getElementById("dc-out")?.textContent || "",
  }));
  assert.deepEqual(radixOut.visibleSecs, ["radix"]);
  assert.match(radixOut.text, /4,660/);

  await page.click('#dc-tabs .dc-tab[data-dc-tab="baud"]');
  const baudHeaders = await page.locator("#calc-baud thead th").allTextContents();
  assert.deepEqual(baudHeaders, ["波特率", "每位 μs", "8N1 每字节 μs"]);
  const baudRows = await page.locator("#calc-baud tbody tr, #calc-baud .row").count();
  assert.ok(baudRows >= 6, `REQ-21: UART baud reference should be accessible in baud tab, got ${baudRows}`);

  // Contrast >= 4.5 verification in BOTH Paper (light) & Nord (dark)
  const measureContrast = async (selector) => {
    const colors = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const parseRgba = (str) => {
        const m = String(str).match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] == null ? 1 : Number(m[4])];
      };
      const blend = (top, bot) => {
        const a = top[3];
        return [
          Math.round(top[0] * a + bot[0] * (1 - a)),
          Math.round(top[1] * a + bot[1] * (1 - a)),
          Math.round(top[2] * a + bot[2] * (1 - a)),
        ];
      };
      const fg = parseRgba(getComputedStyle(el).color);
      const chain = [];
      for (let cur = el; cur; cur = cur.parentElement) {
        const bg = parseRgba(getComputedStyle(cur).backgroundColor);
        if (bg && bg[3] > 0) chain.push(bg);
      }
      let bgRgb = [255, 255, 255];
      if (document.documentElement.dataset.resolvedTheme === "dark") bgRgb = [18, 22, 30];
      for (let i = chain.length - 1; i >= 0; i--) bgRgb = blend(chain[i], bgRgb);
      const fgRgb = fg ? blend(fg, bgRgb) : bgRgb;
      return { fgRgb, bgRgb };
    }, selector);
    if (!colors) return null;
    return Number(contrastRatio(colors.fgRgb, colors.bgRgb).toFixed(2));
  };

  const contrastResults = {};
  for (const pal of [
    { name: "paper", attrs: { "data-theme": "light", "data-resolved-theme": "light", "data-preset": "paper", "data-glass": "0" } },
    { name: "nord", attrs: { "data-theme": "dark", "data-resolved-theme": "dark", "data-preset": "nord", "data-glass": "0" } },
  ]) {
    await page.evaluate((a) => {
      const r = document.documentElement;
      for (const [k, v] of Object.entries(a)) r.setAttribute(k, v);
    }, pal.attrs);
    await page.waitForTimeout(80);
    await page.click('#dc-tabs .dc-tab[data-dc-tab="radix"]');
    const cTab = await measureContrast('#dc-tabs .dc-tab.on');
    const cOut = await measureContrast('#dc-out .v');
    assert.ok(cTab >= 4.5, `[${pal.name}] active datacalc tab contrast ${cTab} < 4.5`);
    assert.ok(cOut >= 4.5, `[${pal.name}] datacalc result text contrast ${cOut} < 4.5`);
    contrastResults[pal.name] = { cTab, cOut };
  }

  assert.deepEqual(errors, [], `v5-tools-calc smoke errors:\n${errors.join("\n")}`);
  console.log(JSON.stringify({ ok: true, batchAudit, importedNames, narrowBatch, calcMatrixCount: calcMatrix.length, dcInit, jsonOutCheck, contrastResults }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
