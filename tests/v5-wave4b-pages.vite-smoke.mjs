import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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

const rtFixture = JSON.parse(readFileSync(resolve(root, "tests/fixtures/runtime-graph.small.json"), "utf8"));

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
  const port = typeof address === "object" && address ? address.port : 1468;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.addInitScript((rtData) => {
    localStorage.clear();
    localStorage.setItem("kdock_lang", "zh");
    window.__openedFolders = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      invoke(cmd, args) {
        if (cmd.startsWith("plugin:event|")) return Promise.resolve(1);
        if (cmd === "plugin:dialog|save") {
          window.__saveDialogCalls = window.__saveDialogCalls || [];
          window.__saveDialogCalls.push(args || {});
          return Promise.resolve(window.__nextSavePath || "D:\\KDock-Captures\\session01\\my-custom-usb.txt");
        }
        if (cmd === "plugin:dialog|open") {
          if (typeof window.__mockOpenHandler === "function") return window.__mockOpenHandler(args);
          return Promise.resolve("C:/Demo/board.elf");
        }
        if (cmd === "file_read_text") {
          if (typeof window.__mockReadHandler === "function") return window.__mockReadHandler(args);
          return Promise.resolve({ text: "mock_file_line\n", bytes: 15, utf8: true, eol: "LF" });
        }
        if (cmd === "file_write_text") {
          window.__writtenFiles = window.__writtenFiles || [];
          window.__writtenFiles.push(args || {});
          return Promise.resolve(null);
        }
        if (cmd === "open_folder") {
          window.__openedFolders.push(args?.path || "");
          return Promise.resolve(null);
        }
        if (cmd === "tshark_info") {
          return Promise.resolve({ installed: true, interfaces: [{ device: "eth0", name: "Ethernet 0" }] });
        }
        if (cmd === "list_ports") return Promise.resolve([]);
        if (cmd === "get_stats") return Promise.resolve({ connected: false, tx: 0, rx: 0, log_lines: 0 });
        if (cmd === "load_ui_prefs" || cmd === "load_cmds" || cmd === "load_connection_names") return Promise.resolve(null);
        if (cmd === "usbpcap_info") {
          return Promise.resolve({ installed: true, commandInstalled: true, driverReady: true, driverState: "elevation-required", devices: ["\\\\.\\USBPcap1"] });
        }
        if (cmd === "usb_diag") {
          return Promise.resolve({
            admin: false,
            serial: [{ port: "COM5", vid: "1A86", pid: "7523", product: "CH340 Serial" }],
            hubs: [],
            warnings: [],
            devices: [
              { name: "USB-SERIAL CH340", vid: "1A86", pid: "7523", class: "Ports", instance: "USB\\VID_1A86&PID_7523\\1" },
              { name: "SEGGER J-Link Probe", vid: "1366", pid: "0101", class: "USB", instance: "USB\\VID_1366&PID_0101\\1" },
              { name: "Generic USB3.0 Hub", vid: "0BDA", pid: "0411", class: "USB", instance: "USB\\ROOT_HUB30\\1" },
              { name: "SanDisk Mass Storage", vid: "0781", pid: "5583", class: "USBSTOR", instance: "USB\\VID_0781&PID_5583\\1" },
              { name: "Realtek USB Ethernet", vid: "0BDA", pid: "8153", class: "Net", instance: "USB\\VID_0BDA&PID_8153\\1" },
              { name: "Intel Wireless Bluetooth", vid: "8087", pid: "0029", class: "Bluetooth", instance: "USB\\VID_8087&PID_0029\\1" },
              { name: "USB Input Device", vid: "046D", pid: "C52B", class: "HIDClass", instance: "USB\\VID_046D&PID_C52B\\1" },
              { name: "USB Audio DAC", vid: "0D8C", pid: "0014", class: "Audio", instance: "USB\\VID_0D8C&PID_0014\\1" },
              { name: "Faulty Sensor", vid: "DEAD", pid: "BEEF", class: "USB", problem: 43, instance: "USB\\VID_DEAD&PID_BEEF\\1" },
            ],
          });
        }
        if (cmd === "runtime_analyzer_status") return Promise.resolve({ installed: true, version: "demo" });
        if (cmd === "runtime_analyze") return Promise.resolve(rtData);
        return Promise.reject(new Error("mock unimplemented: " + cmd));
      },
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  }, rtFixture);

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.navitem[data-tab="link"]', { timeout: 20_000 });

  const gotoTab = async (tab) => {
    await page.evaluate((t) => {
      const nav = document.querySelector(`.navitem[data-tab="${t}"]`);
      if (nav && nav.hidden) document.querySelector("#nav-adv-toggle, .navadv-toggle, [data-adv-toggle]")?.click();
      document.querySelector(`.navitem[data-tab="${t}"]`)?.click();
    }, tab);
    await page.waitForSelector(`.workpane[data-work="${tab}"]:not([hidden])`, { timeout: 15_000 });
    await page.waitForTimeout(180);
  };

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
      let bgRgb = document.documentElement.dataset.resolvedTheme === "dark" ? [28, 33, 43] : [250, 248, 244];
      for (let i = chain.length - 1; i >= 0; i--) bgRgb = blend(chain[i], bgRgb);
      const fgRgb = fg ? blend(fg, bgRgb) : bgRgb;
      return { fgRgb, bgRgb };
    }, selector);
    return colors ? Number(contrastRatio(colors.fgRgb, colors.bgRgb).toFixed(2)) : null;
  };

  // =========================================================================
  // 1. REQ-05: USB Monitor & Device Manager
  // =========================================================================
  await gotoTab("usb");
  await page.waitForSelector(".usb-topbar");
  await page.waitForSelector(".usb-statusbar #usb-cap-state");
  await page.waitForSelector(".usbrow[data-usb-cat='debug']");

  // Pick Transfer-style save path and verify breadcrumbs update
  await page.click("#usb-save-dir-pick");
  await page.waitForTimeout(100);
  const usbAudit = await page.evaluate(() => {
    const topbar = document.querySelector(".usb-topbar");
    const statusBar = document.querySelector(".usb-statusbar");
    const sideFooter = document.querySelector(".usb-side-footer");
    const crumbs = document.getElementById("usb-save-crumbs")?.textContent || "";
    const cats = [...new Set([...document.querySelectorAll(".usbrow[data-usb-cat]")].map((r) => r.dataset.usbCat))];
    return {
      statusInBottomBar: Boolean(statusBar?.contains(document.getElementById("usb-cap-state"))),
      statusNotInTopbar: !topbar?.contains(document.getElementById("usb-cap-state")),
      adminInSideFooter: Boolean(sideFooter?.contains(document.getElementById("usb-elev2")) && sideFooter?.contains(document.getElementById("usb-admin-hint"))),
      crumbs,
      cats,
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    };
  });
  assert.equal(usbAudit.statusInBottomBar, true, "USB status must reside in bottom status bar");
  assert.equal(usbAudit.statusNotInTopbar, true, "USB status must NOT occupy top bar");
  assert.equal(usbAudit.adminInSideFooter, true, "USB admin hint & button must reside in side footer");
  assert.ok(usbAudit.crumbs.includes("my-custom-usb.txt"), `Transfer-style breadcrumbs missing custom filename: ${usbAudit.crumbs}`);
  assert.ok(usbAudit.cats.length >= 8, `Expected >= 8 categorized device types, got ${JSON.stringify(usbAudit.cats)}`);
  assert.equal(usbAudit.overflow, 0);

  // R2 #470-5: re-opening save picker in local mode must preserve the exact custom filename;
  // switching to net mode must stay independent (net-capture.txt, not my-custom-usb.txt)!
  await page.click("#usb-save-dir-pick");
  await page.waitForTimeout(80);
  const usbSavePathCheck = await page.evaluate(async () => {
    const localCall = window.__saveDialogCalls[window.__saveDialogCalls.length - 1];
    const netRadio = document.querySelector('#mon-mode input[value="net"]');
    if (netRadio) {
      netRadio.checked = true;
      netRadio.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await new Promise((r) => setTimeout(r, 60));
    const netCrumbs = document.getElementById("usb-save-crumbs")?.textContent || "";
    window.__nextSavePath = "D:\\KDock-Captures\\session01\\custom-net.txt";
    document.getElementById("usb-save-dir-pick")?.click();
    await new Promise((r) => setTimeout(r, 80));
    const netCall = window.__saveDialogCalls[window.__saveDialogCalls.length - 1];
    // Switch back to local mode
    const localRadio = document.querySelector('#mon-mode input[value="local"]');
    if (localRadio) {
      localRadio.checked = true;
      localRadio.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await new Promise((r) => setTimeout(r, 60));
    const backLocalCrumbs = document.getElementById("usb-save-crumbs")?.textContent || "";
    return {
      localDefaultPath: localCall?.options?.defaultPath ?? localCall?.defaultPath ?? "",
      netDefaultPath: netCall?.options?.defaultPath ?? netCall?.defaultPath ?? "",
      netCrumbs,
      backLocalCrumbs,
    };
  });
  assert.equal(usbSavePathCheck.localDefaultPath, "D:\\KDock-Captures\\session01\\my-custom-usb.txt", "local mode must reuse custom filename as defaultPath");
  assert.match(usbSavePathCheck.netDefaultPath, /net-capture\.txt$/, "net mode must stay independent and seed net-capture.txt");
  assert.ok(usbSavePathCheck.backLocalCrumbs.includes("my-custom-usb.txt"), "switching back to local mode restores local custom filename");

  // Measure contrast >= 4.5 for ALL device category tags in Paper (light) & Nord (dark)
  const usbContrast = {};
  for (const pal of [
    { name: "paper", attrs: { "data-theme": "light", "data-resolved-theme": "light", "data-preset": "paper", "data-glass": "0" } },
    { name: "nord", attrs: { "data-theme": "dark", "data-resolved-theme": "dark", "data-preset": "nord", "data-glass": "0" } },
  ]) {
    await page.evaluate((a) => {
      const r = document.documentElement;
      for (const [k, v] of Object.entries(a)) r.setAttribute(k, v);
    }, pal.attrs);
    await page.waitForTimeout(80);
    const results = {};
    for (const cls of ["com", "debug", "hub", "storage", "net", "bt", "hid", "audio", "bad"]) {
      const c = await measureContrast(`.usbrow .tag.${cls}`);
      assert.ok(c != null && c >= 4.5, `[${pal.name}] USB .tag.${cls} contrast ${c} < 4.5`);
      results[cls] = c;
    }
    usbContrast[pal.name] = results;
  }

  // =========================================================================
  // 2. REQ-19: Runtime Graph (No right sidebar, bottom 3-tab dock)
  // =========================================================================
  await gotoTab("runtime");
  await page.waitForSelector("#rt-dock-bar");
  await page.click("#rt-file");
  await page.waitForSelector("#rt-nodes .rtfn");
  await page.waitForTimeout(160);
  const rtAudit = await page.evaluate(() => {
    const gutterR = document.getElementById("gutter-r");
    const work = document.querySelector(".rtwork").getBoundingClientRect();
    const dock = document.querySelector('.parampane[data-param="runtime"]').getBoundingClientRect();
    const tabs = [...document.querySelectorAll("#rt-dock-bar .rt-dock-tab")].map((b) => b.dataset.rtTab);
    return {
      gutterHidden: getComputedStyle(gutterR).display === "none",
      dockBelowWork: dock.top >= work.bottom - 6,
      tabs,
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    };
  });
  assert.equal(rtAudit.gutterHidden, true, "REQ-19: right sidebar gutter must be hidden");
  assert.equal(rtAudit.dockBelowWork, true, "REQ-19: runtime dock must sit at bottom");
  assert.deepEqual(rtAudit.tabs, ["display", "advanced", "log"]);
  assert.equal(rtAudit.overflow, 0);

  // Switch across all 3 tabs + collapse/expand
  await page.click('.rt-dock-tab[data-rt-tab="advanced"]');
  await page.waitForSelector('#rt-dock-panel-advanced:not([hidden])');
  await page.click('.rt-dock-tab[data-rt-tab="log"]');
  await page.waitForSelector('#rt-dock-panel-log:not([hidden])');
  await page.click("#rt-dock-toggle");
  await page.waitForFunction(() => document.getElementById("rt-dock-body")?.hidden === true);
  await page.click("#rt-dock-toggle");
  await page.waitForFunction(() => document.getElementById("rt-dock-body")?.hidden === false);

  // =========================================================================
  // 3. CLion-Grade Editable Batch Diff (ALL 6 Acceptance Scenarios!)
  // =========================================================================
  await gotoTab("batch");
  await page.waitForFunction(() => document.getElementById("bt-in")?.__bound, { timeout: 15_000 });

  // Open diff and switch Right to Paste mode so we can exercise exact whitespace & multi-block scenarios
  await page.click("#bt-diff-open");
  await page.waitForSelector("#bt-diff:not([hidden])");
  await page.click('#bt-diff-right button[data-val="paste"]');
  await page.waitForSelector("#bt-diff-paste-input:not([hidden])");

  const setBatchDiffPair = async (leftLines, rightLines) => {
    await page.evaluate(({ L, R }) => {
      const btIn = document.getElementById("bt-in");
      btIn.value = L.join("\n");
      const p = document.getElementById("bt-diff-paste-input");
      p.value = R.join("\n");
      p.dispatchEvent(new Event("input", { bubbles: true }));
    }, { L: leftLines, R: rightLines });
    await page.waitForTimeout(100);
  };

  // --- Scenario A: 4 lines replaced by 27 lines + pure insert/delete + adjacent 1-line gap dual ribbon + whitespace-only line 31 ---
  const leftA = [
    "L01_adj_old_1",              // change #0 (line 1)
    "L02_same_gap_line",          // 1 unchanged line!
    "L03_adj_old_2",              // change #1 (line 3)
    ...Array.from({ length: 4 }, (_, i) => `L_ctx_a_${i}`),
    "L_4to27_a", "L_4to27_b", "L_4to27_c", "L_4to27_d", // change #2: 4 lines -> 27 lines
    ...Array.from({ length: 12 }, (_, i) => `L_ctx_b_${i}`),
    "L_pure_del_1", "L_pure_del_2", // change #3: pure delete
    ...Array.from({ length: 5 }, (_, i) => `L_ctx_c_${i}`),
    "  line31_ws_check(1);",       // line 31 (0-based 30): whitespace-only change! (change #4)
    ...Array.from({ length: 24 }, (_, i) => `L_tail_${i}`),
  ];
  const rightA = [
    "L01_adj_new_1",              // change #0
    "L02_same_gap_line",          // unchanged
    "L03_adj_new_2",              // change #1
    ...Array.from({ length: 4 }, (_, i) => `L_ctx_a_${i}`),
    ...Array.from({ length: 27 }, (_, i) => `R_4to27_${String(i + 1).padStart(2, "0")}`), // change #2: 27 lines
    ...Array.from({ length: 12 }, (_, i) => `L_ctx_b_${i}`),
    ...Array.from({ length: 5 }, (_, i) => `L_ctx_c_${i}`),
    "  line31_ws_check(1);   ",   // trailing spaces! (change #4)
    ...Array.from({ length: 10 }, (_, i) => `L_tail_${i}`),
    "R_pure_add_1", "R_pure_add_2", "R_pure_add_3", // change #5: pure insert
    ...Array.from({ length: 14 }, (_, i) => `L_tail_${i + 10}`),
  ];
  await setBatchDiffPair(leftA, rightA);

  const geomA = await page.evaluate(() => {
    const leftRows = document.querySelectorAll(".btd-left .btd-row");
    const rightRows = document.querySelectorAll(".btd-right .btd-row");
    const firstLeftCode = leftRows[0]?.querySelector(".btd-code")?.getBoundingClientRect();
    const firstLeftLn = leftRows[0]?.querySelector(".btd-ln")?.getBoundingClientRect();
    const firstRightLn = rightRows[0]?.querySelector(".btd-ln")?.getBoundingClientRect();
    const firstRightCode = rightRows[0]?.querySelector(".btd-code")?.getBoundingClientRect();
    const rib0 = document.querySelector('svg.btd-ribbons path.btd-ribbon[data-change-index="0"]')?.getBoundingClientRect();
    const rib1 = document.querySelector('svg.btd-ribbons path.btd-ribbon[data-change-index="1"]')?.getBoundingClientRect();
    const line31Row = document.querySelector('.btd-left .btd-row[data-line-index="30"]');
    return {
      leftCount: leftRows.length,
      rightCount: rightRows.length,
      delHairlineCount: document.querySelectorAll(".btd-right .btd-hairline.del").length,
      addHairlineCount: document.querySelectorAll(".btd-left .btd-hairline.add").length,
      leftLnNextToSeam: Boolean(firstLeftLn && firstLeftCode && firstLeftLn.left >= firstLeftCode.right - 2),
      rightLnNextToSeam: Boolean(firstRightLn && firstRightCode && firstRightCode.left >= firstRightLn.right - 2),
      dualRibbonsSeparated: Boolean(rib0 && rib1 && rib1.top > rib0.bottom + 2),
      line31WsOnly: Boolean(line31Row?.classList.contains("btd-ws-only")),
      line31RawText: line31Row?.querySelector(".btd-code")?.textContent,
      stat: document.getElementById("bt-diff-stat")?.textContent || "",
    };
  });
  assert.equal(geomA.leftCount, leftA.length, "Left must keep natural line count (zero fake spacer rows)");
  assert.equal(geomA.rightCount, rightA.length, "Right must keep natural line count (zero fake spacer rows)");
  assert.equal(geomA.delHairlineCount, 1, "pure delete must show opposite-side hairline");
  assert.equal(geomA.addHairlineCount, 1, "pure insert must show opposite-side hairline");
  assert.equal(geomA.leftLnNextToSeam, true, "left LN must sit adjacent to center seam");
  assert.equal(geomA.rightLnNextToSeam, true, "right LN must sit adjacent to center seam");
  assert.equal(geomA.dualRibbonsSeparated, true, "1 unchanged line must produce 2 separated ribbons");
  assert.equal(geomA.line31WsOnly, true, "line 31 must be tagged whitespace-only with full row tint");
  assert.equal(geomA.line31RawText, "  line31_ws_check(1);", "raw textContent must preserve exact spaces without ·/⇥");

  // Toggle ·⇥ whitespace markers inside More popover & verify copy-safe textContent stays verbatim
  await page.click("#bt-diff-more-btn");
  await page.waitForSelector("#bt-diff-show-ws:visible");
  await page.click("#bt-diff-show-ws");
  await page.click("#bt-diff-more-btn");
  const wsCheck = await page.evaluate(() => {
    const rightLine31 = [...document.querySelectorAll(".btd-right .btd-row")].find((r) =>
      r.querySelector(".btd-code")?.textContent.includes("line31_ws_check"),
    );
    return {
      showWsClass: document.getElementById("bt-diff").classList.contains("diff-show-ws"),
      wsSpans: rightLine31?.querySelectorAll(".diff-ws").length || 0,
      rawText: rightLine31?.querySelector(".btd-code")?.textContent || "",
    };
  });
  assert.equal(wsCheck.showWsClass, true);
  assert.ok(wsCheck.wsSpans >= 3, "expected copy-safe · whitespace marker spans");
  assert.equal(wsCheck.rawText, "  line31_ws_check(1);   ", "copy/textContent must NOT include · or ⇥ glyphs");

  // R2 QA2 #467: Verify .btdiffbar has ZERO horizontal overflow (scrollWidth <= clientWidth + 1)
  // and all primary controls stay within toolbar bounds across wide -> narrow -> wide in zh & en!
  const checkBtToolbarFit = async (tag) => {
    const res = await page.evaluate(() => {
      const bar = document.querySelector("#bt-diff .btdiffbar");
      const br = bar.getBoundingClientRect();
      const ids = ["#bt-diff-right", "#bt-diff-stat", "#bt-diff-ws", "#bt-diff-hl", "#bt-diff-prev", "#bt-diff-next", "#bt-diff-more-btn", "#bt-diff-close"];
      const clipped = [];
      for (const sel of ids) {
        const el = bar.querySelector(sel);
        if (!el) { clipped.push(sel + ":missing"); continue; }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.right > br.right + 1.5 || r.left < br.left - 1.5) {
          clipped.push(`${sel}(${Math.round(r.left)}..${Math.round(r.right)} vs ${Math.round(br.left)}..${Math.round(br.right)})`);
        }
      }
      return {
        scrollW: bar.scrollWidth,
        clientW: bar.clientWidth,
        height: Math.round(br.height),
        clipped,
      };
    });
    assert.ok(res.scrollW <= res.clientW + 1, `[${tag}] .btdiffbar overflowed: scrollW=${res.scrollW} > clientW=${res.clientW}`);
    assert.deepEqual(res.clipped, [], `[${tag}] primary controls clipped: ${JSON.stringify(res.clipped)}`);
    return res;
  };
  const btToolbarAudit = {};
  for (const lang of ["zh", "en"]) {
    await page.evaluate((l) => {
      localStorage.setItem("kdock_lang", l);
      document.documentElement.dataset.lang = l;
      window.kdockSetLang?.(l);
    }, lang);
    await page.waitForTimeout(80);
    for (const [w, h, label] of [[1440, 900, "1440a"], [1366, 768, "1366"], [1440, 900, "1440b"]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(60);
      btToolbarAudit[`${lang}_${label}`] = await checkBtToolbarFit(`${lang}_${label}`);
    }
  }
  await page.evaluate(() => {
    localStorage.setItem("kdock_lang", "zh");
    document.documentElement.dataset.lang = "zh";
    window.kdockSetLang?.("zh");
  });
  await page.waitForTimeout(80);

  // Switching all 5 highlight granularities must NEVER alter change count
  const statBeforeHl = await page.locator("#bt-diff-stat").textContent();
  for (const mode of ["split", "char", "line", "none", "word"]) {
    await page.selectOption("#bt-diff-hl", mode);
    assert.equal(await page.locator("#bt-diff-stat").textContent(), statBeforeHl, `HL=${mode} altered diff count`);
  }

  // Bidirectional Left & Right wheel scroll round-trip + pause on unequal 4-vs-27 block + wrap + column drag
  const leftBox = await page.locator(".btd-left").boundingBox();
  const rightBox = await page.locator(".btd-right").boundingBox();
  await page.evaluate(() => {
    document.querySelector(".btd-left").scrollTop = 0;
    document.querySelector(".btd-right").scrollTop = 0;
  });
  await page.waitForTimeout(60);

  // Scroll down & back up on LEFT pane
  await page.mouse.move(leftBox.x + 80, leftBox.y + 80);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 80);
  await page.waitForTimeout(80);
  const midScrollL = await page.evaluate(() => ({
    l: document.querySelector(".btd-left").scrollTop,
    r: document.querySelector(".btd-right").scrollTop,
  }));
  assert.ok(midScrollL.r > midScrollL.l, `4-vs-27 unequal block: right (${midScrollL.r}) should advance further than paused left (${midScrollL.l})`);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -80);
  await page.waitForTimeout(80);
  const backScrollL = await page.evaluate(() => ({
    l: document.querySelector(".btd-left").scrollTop,
    r: document.querySelector(".btd-right").scrollTop,
  }));
  assert.ok(backScrollL.l <= 2 && backScrollL.r <= 2, `Left wheel round-trip did not restore top: ${JSON.stringify(backScrollL)}`);

  // Scroll down & back up on RIGHT pane
  await page.mouse.move(rightBox.x + 80, rightBox.y + 80);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 80);
  await page.waitForTimeout(80);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -80);
  await page.waitForTimeout(80);
  const backScrollR = await page.evaluate(() => ({
    l: document.querySelector(".btd-left").scrollTop,
    r: document.querySelector(".btd-right").scrollTop,
  }));
  assert.ok(backScrollR.l <= 2 && backScrollR.r <= 2, `Right wheel round-trip did not restore top: ${JSON.stringify(backScrollR)}`);

  // Toggle Wrap (inside More popover) & drag Column Divider
  await page.click("#bt-diff-more-btn");
  await page.waitForSelector("#bt-diff-wrap:visible");
  await page.click("#bt-diff-wrap");
  await page.click("#bt-diff-more-btn");
  assert.equal(await page.locator(".btd-split").evaluate((el) => el.classList.contains("btd-wrap")), true);
  const preDragW = await page.locator(".btd-left").evaluate((el) => el.offsetWidth);
  const btdDiv = await page.locator(".btd-divider").boundingBox();
  await page.mouse.move(btdDiv.x + 4, btdDiv.y + 80);
  await page.mouse.down();
  await page.mouse.move(btdDiv.x + 74, btdDiv.y + 80, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const postDragW = await page.locator(".btd-left").evaluate((el) => el.offsetWidth);
  assert.ok(Math.abs(postDragW - preDragW - 70) <= 6, `divider drag expected +70px: ${preDragW} -> ${postDragW}`);
  await page.locator(".btd-divider").dblclick();
  await page.waitForTimeout(80);
  const resetDragW = await page.locator(".btd-left").evaluate((el) => el.offsetWidth);
  assert.ok(Math.abs(resetDragW - preDragW) <= 4, `divider dblclick reset failed: ${preDragW} vs ${resetDragW}`);
  await page.click("#bt-diff-more-btn");
  await page.click("#bt-diff-wrap"); // back to nowrap for scenario B
  await page.click("#bt-diff-more-btn");

  // --- Scenario B: 6 compound blocks (2 lines replace 5 lines + hover outline + in-place stay + undo + add 1 space 5->4 + right-click append) ---
  const pad = (p, n) => Array.from({ length: n }, (_, i) => `${p}_same_${i}`);
  const leftB = [
    ...pad("p0", 4), "blk1_L", ...pad("p1", 6),
    "blk2_L", ...pad("p2", 6),
    "blk3_L", ...pad("p3", 8),
    "blk4_L_a", "blk4_L_b", ...pad("p4", 6), // change #3 (4th block): 2 lines replacing 5 lines!
    "blk5_ws_target", ...pad("p5", 6),       // change #4 (5th block): 1-space diff!
    "blk6_L", ...pad("p6", 6),
  ];
  const rightB = [
    ...pad("p0", 4), "blk1_R", ...pad("p1", 6),
    "blk2_R", ...pad("p2", 6),
    "blk3_R", ...pad("p3", 8),
    "blk4_R_1", "blk4_R_2", "blk4_R_3", "blk4_R_4", "blk4_R_5", ...pad("p4", 6),
    "blk5_ws_target ", ...pad("p5", 6),
    "blk6_R", ...pad("p6", 6),
  ];
  await setBatchDiffPair(leftB, rightB);
  assert.match(await page.locator("#bt-diff-stat").textContent(), /6 处不同/);

  // Jump to 4th block (index 3, 2 lines vs 5 lines) via F7
  await page.click("#bt-diff-next"); // #1
  await page.click("#bt-diff-next"); // #2
  await page.click("#bt-diff-next"); // #3 (4th block, 2-vs-5!)
  await page.waitForTimeout(120);
  const scrollBeforeReplace = await page.locator(".btd-left").evaluate((el) => el.scrollTop);
  assert.ok(scrollBeforeReplace > 60, `Expected scrolled down to 4th block, got scrollTop=${scrollBeforeReplace}`);

  // Hover ≫ on block #3 -> target 5 lines on Right get .btd-target-outline
  const arrowR3 = page.locator('.btd-arrow-r[data-change-index="3"]');
  await arrowR3.hover();
  await page.waitForTimeout(60);
  const outlinedTargets = await page.locator(".btd-right .btd-row.btd-target-outline").count();
  assert.equal(outlinedTargets, 5, "Hovering ≫ on 2-vs-5 block must outline all 5 target lines on Right");

  // Click ≫ -> 6 -> 5, stays in place (does NOT jump back to 0!), Undo button appears!
  await arrowR3.click();
  await page.waitForTimeout(120);
  const afterReplace = await page.evaluate(() => ({
    stat: document.getElementById("bt-diff-stat")?.textContent || "",
    scrollTop: document.querySelector(".btd-left")?.scrollTop || 0,
    undoVisible: !document.getElementById("bt-diff-undo")?.hidden,
    targetBadge: document.getElementById("bt-diff-target-badge")?.textContent || "",
  }));
  assert.match(afterReplace.stat, /5 处不同/, `Expected 5 diffs after replace: ${afterReplace.stat}`);
  assert.ok(afterReplace.scrollTop > 40, `Replace must stay near current spot, jumped to ${afterReplace.scrollTop}`);
  assert.equal(afterReplace.undoVisible, true, "Explicit Undo button must appear after replace");
  assert.ok(afterReplace.targetBadge.length > 0, "Target follow badge must be visible");

  // Click Undo -> restores 5 -> 6 in place!
  await page.click("#bt-diff-undo");
  await page.waitForTimeout(120);
  assert.match(await page.locator("#bt-diff-stat").textContent(), /6 处不同/, "Undo must restore 6 diffs");
  const scrollAfterUndo = await page.locator(".btd-left").evaluate((el) => el.scrollTop);
  assert.ok(scrollAfterUndo > 40, `Undo must keep scroll position near block, got ${scrollAfterUndo}`);

  // Apply replace again (6 -> 5), then add 1 trailing space on block #4 (ws block) in place -> 5 -> 4 in place!
  await page.locator('.btd-arrow-r[data-change-index="3"]').click();
  await page.waitForTimeout(100);
  assert.match(await page.locator("#bt-diff-stat").textContent(), /5 处不同/);
  const wsRow = page.locator('.btd-left .btd-row.btd-ws-only').first();
  await wsRow.dblclick();
  const inlineEdit = page.locator(".btd-inline-edit");
  await inlineEdit.waitFor({ state: "visible" });
  await inlineEdit.fill("blk5_ws_target ");
  await inlineEdit.press("Enter");
  await page.waitForTimeout(120);
  const afterWsFix = await page.evaluate(() => ({
    stat: document.getElementById("bt-diff-stat")?.textContent || "",
    scrollTop: document.querySelector(".btd-left")?.scrollTop || 0,
    wsRowsLeft: document.querySelectorAll(".btd-left .btd-row.btd-ws-only").length,
  }));
  assert.match(afterWsFix.stat, /4 处不同/, `Adding 1 space must reduce 5->4 in place: ${afterWsFix.stat}`);
  assert.equal(afterWsFix.wsRowsLeft, 0, "Resolved whitespace block must disappear in place");
  assert.ok(afterWsFix.scrollTop > 40, `Resolving whitespace diff must NOT jump back to top: ${afterWsFix.scrollTop}`);

  // Right-click remaining block -> Append to Right keeps existing right line AND appends left line
  const rightCountBeforeAppend = await page.locator(".btd-right .btd-row").count();
  await page.locator('.btd-left .btd-row[data-change-index]').last().click({ button: "right" });
  const appendBtn = page.locator('.btd-ctxmenu button[data-btd-act="append-right"]');
  await appendBtn.waitFor({ state: "visible" });
  await appendBtn.click();
  await page.waitForTimeout(100);
  const rightCountAfterAppend = await page.locator(".btd-right .btd-row").count();
  assert.equal(rightCountAfterAppend, rightCountBeforeAppend + 1, "Context menu Append to Right must append without overwriting");

  // R2 #470-1: Non-text / image paste MUST NOT clear Left or Right; whitespace-only text/plain MUST be preserved verbatim
  const pasteGuardCheck = await page.evaluate(() => {
    const leftBefore = document.getElementById("bt-in").value;
    const rightBefore = document.getElementById("bt-diff-paste-input").value;
    const mkPaste = (types, text) => {
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", {
        value: { types, getData: (t) => (t === "text/plain" ? text : "") },
      });
      return ev;
    };
    document.querySelector(".btd-left").dispatchEvent(mkPaste(["Files", "image/png"], ""));
    document.querySelector(".btd-right").dispatchEvent(mkPaste(["image/png"], ""));
    const afterImageL = document.getElementById("bt-in").value;
    const afterImageR = document.getElementById("bt-diff-paste-input").value;

    // Now paste whitespace-only text/plain into right pane -> preserved verbatim
    document.querySelector(".btd-right").dispatchEvent(mkPaste(["text/plain"], "  \t  "));
    const afterWsPasteR = document.getElementById("bt-diff-paste-input").value;
    return {
      leftUntouched: afterImageL === leftBefore && leftBefore.length > 0,
      rightUntouched: afterImageR === rightBefore && rightBefore.length > 0,
      wsPreserved: afterWsPasteR === "  \t  ",
    };
  });
  assert.deepEqual(pasteGuardCheck, { leftUntouched: true, rightUntouched: true, wsPreserved: true }, `Paste guard check failed: ${JSON.stringify(pasteGuardCheck)}`);

  // R2 #470-2: External edit to #bt-in immediately invalidates stale Undo snapshot
  const undoInvalidCheck = await page.evaluate(() => {
    const undoBefore = !document.getElementById("bt-diff-undo").hidden;
    const btIn = document.getElementById("bt-in");
    btIn.value = "external_edited_left_1\nexternal_edited_left_2";
    btIn.dispatchEvent(new Event("input", { bubbles: true }));
    const undoAfter = !document.getElementById("bt-diff-undo").hidden;
    return { undoBefore, undoAfter };
  });
  assert.equal(undoInvalidCheck.undoBefore, true, "Undo should be active before external edit");
  assert.equal(undoInvalidCheck.undoAfter, false, "External #bt-in edit must immediately invalidate & hide Undo");

  // R3 #520-2: Consecutive same-side (2x) and interleaved Left->Right->Left undo chain in real DOM!
  await setBatchDiffPair(["L1", "same", "L2", "same2", "L3"], ["R1", "same", "R2", "same2", "R3"]);
  // 1) Left <- Right on change 0 (mutates Left)
  await page.locator('.btd-arrow-l[data-change-index="0"]').click();
  await page.waitForTimeout(80);
  // 2) Left -> Right on remaining change 0 (mutates Right)
  await page.locator('.btd-arrow-r[data-change-index="0"]').click();
  await page.waitForTimeout(80);
  // 3) Left <- Right on remaining change 0 (mutates Left again)
  await page.locator('.btd-arrow-l[data-change-index="0"]').click();
  await page.waitForTimeout(80);
  assert.match(await page.locator("#bt-diff-stat").textContent(), /完全一致/);
  // Now undo 3 times consecutively: must restore 1 -> 2 -> 3 diffs cleanly!
  await page.click("#bt-diff-undo");
  await page.waitForTimeout(80);
  const undoStep1 = await page.locator("#bt-diff-stat").textContent();
  await page.click("#bt-diff-undo");
  await page.waitForTimeout(80);
  const undoStep2 = await page.locator("#bt-diff-stat").textContent();
  await page.click("#bt-diff-undo");
  await page.waitForTimeout(80);
  const undoStep3 = await page.locator("#bt-diff-stat").textContent();
  const undoEmptyHidden = await page.locator("#bt-diff-undo").evaluate((el) => el.hidden);
  assert.match(undoStep1, /1 处不同/, `Interleaved undo step 1 failed: ${undoStep1}`);
  assert.match(undoStep2, /2 处不同/, `Interleaved undo step 2 failed: ${undoStep2}`);
  assert.match(undoStep3, /3 处不同/, `Interleaved undo step 3 failed: ${undoStep3}`);
  assert.equal(undoEmptyHidden, true, "Undo button must hide once full undo chain is drained");

  // R3 #520-3: Async file-pick MUST NOT flip chip/hide pasteBar before read succeeds,
  // and close/reopen or right-side edit during pending read must invalidate stale completion/rejection!
  const fileRaceCheck = await page.evaluate(async () => {
    const btIn = document.getElementById("bt-in");
    btIn.value = "left_a\nleft_b";
    btIn.dispatchEvent(new Event("input", { bubbles: true }));
    const pIn = document.getElementById("bt-diff-paste-input");
    pIn.value = "keep_my_paste_text\nleft_b";
    pIn.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));

    // 1. Cancel dialog -> chip stays "paste", pasteBar never hides, pasted text intact
    window.__mockOpenHandler = () => Promise.resolve(null);
    document.querySelector('#bt-diff-right button[data-val="file"]').click();
    const chipWhilePending = document.getElementById("bt-diff-right").dataset.val;
    const pasteVisibleWhilePending = !document.getElementById("bt-diff-paste-bar").hidden;
    await new Promise((r) => setTimeout(r, 60));
    const afterCancelMode = document.getElementById("bt-diff-right").dataset.val;
    const afterCancelText = document.getElementById("bt-diff-paste-input").value;

    // 2. Close & reopen diff while file_read_text is in flight -> mode stays "paste", late resolve ignored
    let resolveCloseRace;
    window.__mockOpenHandler = () => Promise.resolve("C:/Demo/close-race.txt");
    window.__mockReadHandler = () => new Promise((res) => { resolveCloseRace = res; });
    document.querySelector('#bt-diff-right button[data-val="file"]').click();
    await new Promise((r) => setTimeout(r, 40));
    document.getElementById("bt-diff-close").click();
    await new Promise((r) => setTimeout(r, 40));
    document.getElementById("bt-diff-open").click();
    await new Promise((r) => setTimeout(r, 60));
    resolveCloseRace({ text: "STALE_CLOSE_FILE", bytes: 16, utf8: true, eol: "LF" });
    await new Promise((r) => setTimeout(r, 60));
    const afterCloseReopenMode = document.getElementById("bt-diff-right").dataset.val;
    const pasteVisibleAfterReopen = !document.getElementById("bt-diff-paste-bar").hidden;

    // 3. Edit right via ≫ while file_read_text is in flight -> late resolve MUST NOT clobber edited right!
    let resolveEditRace;
    window.__mockOpenHandler = () => Promise.resolve("C:/Demo/edit-race.txt");
    window.__mockReadHandler = () => new Promise((res) => { resolveEditRace = res; });
    document.querySelector('#bt-diff-right button[data-val="file"]').click();
    await new Promise((r) => setTimeout(r, 40));
    document.querySelector('.btd-arrow-r[data-change-index="0"]')?.click();
    await new Promise((r) => setTimeout(r, 60));
    resolveEditRace({ text: "STALE_EDIT_FILE", bytes: 15, utf8: true, eol: "LF" });
    await new Promise((r) => setTimeout(r, 60));
    const afterEditRaceMode = document.getElementById("bt-diff-right").dataset.val;
    const afterEditRaceText = document.getElementById("bt-diff-paste-input").value;
    const afterEditRaceBadge = document.getElementById("bt-diff-target-badge")?.textContent || "";

    return {
      chipWhilePending,
      pasteVisibleWhilePending,
      afterCancelMode,
      afterCancelText,
      afterCloseReopenMode,
      pasteVisibleAfterReopen,
      afterEditRaceMode,
      afterEditRaceText,
      afterEditRaceBadge,
    };
  });
  assert.equal(fileRaceCheck.chipWhilePending, "paste", "Clicking file must NOT prematurely flip chip before read succeeds");
  assert.equal(fileRaceCheck.pasteVisibleWhilePending, true, "Paste bar must stay visible while file pick is pending");
  assert.equal(fileRaceCheck.afterCancelMode, "paste");
  assert.equal(fileRaceCheck.afterCancelText, "keep_my_paste_text\nleft_b");
  assert.equal(fileRaceCheck.afterCloseReopenMode, "paste", "Close+reopen during pending read must stay in paste mode");
  assert.equal(fileRaceCheck.pasteVisibleAfterReopen, true, "Paste bar must stay synced after close+reopen");
  assert.equal(fileRaceCheck.afterEditRaceMode, "paste", "Edit during pending read must invalidate stale file load");
  assert.equal(fileRaceCheck.afterEditRaceText, "left_a\nleft_b", "Late file read must NOT overwrite newly edited right text");
  assert.ok(!fileRaceCheck.afterEditRaceBadge.includes("edit-race.txt"));

  // R3 #520-1 UI + QA2 #529: 12,005 lines with identical 12,000 prefix & line 12,001 diff MUST NOT show "完全一致"
  const truncPrefixCheck = await page.evaluate(async () => {
    const prefix = Array.from({ length: 12000 }, (_, i) => `p_${i}`);
    const btIn = document.getElementById("bt-in");
    btIn.value = [...prefix, "L_tail_diff"].join("\n");
    const pIn = document.getElementById("bt-diff-paste-input");
    pIn.value = [...prefix, "R_tail_diff"].join("\n");
    pIn.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));
    const stat = document.getElementById("bt-diff-stat");
    const wsSel = document.getElementById("bt-diff-ws");
    return {
      statText: stat?.textContent || "",
      statTruncated: stat?.dataset?.truncated || "",
      hasTruncBanner: Boolean(document.querySelector(".btd-truncated")),
      wsTitle: wsSel?.dataset?.tip || wsSel?.title || "",
    };
  });
  assert.equal(truncPrefixCheck.statTruncated, "1", "12,001-line diff must be flagged truncated");
  assert.ok(!truncPrefixCheck.statText.includes("完全一致") && !truncPrefixCheck.statText.includes("Identical"), `Truncated diff must NEVER claim identical: ${truncPrefixCheck.statText}`);
  assert.equal(truncPrefixCheck.hasTruncBanner, true, "Truncated diff must show truncation banner");
  assert.ok(truncPrefixCheck.wsTitle.includes("不忽略空白") || truncPrefixCheck.wsTitle.includes("Exact"), `Whitespace select title missing current label: ${truncPrefixCheck.wsTitle}`);

  assert.deepEqual(errors, [], `Wave 4B smoke pageerrors:\n${errors.join("\n")}`);
  console.log(JSON.stringify({
    ok: true,
    suite: "v5-wave4b-pages.vite-smoke",
    usbAudit,
    usbSavePathCheck,
    usbContrast,
    rtAudit,
    geomA,
    wsCheck,
    btToolbarAudit,
    afterReplace,
    afterWsFix,
    pasteGuardCheck,
    undoInvalidCheck,
    interleavedUndo: [undoStep1, undoStep2, undoStep3],
    fileRaceCheck,
    truncPrefixCheck,
  }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
