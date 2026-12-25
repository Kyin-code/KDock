import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const screenshotDir = process.env.KDOCK_COMPARE_SHOT_DIR || "";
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
  const port = typeof address === "object" && address ? address.port : 1455;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  await page.goto(`http://127.0.0.1:${port}/tests/all-pages.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.allPagesReady === "1");

  // 挂载完整的 Transfer 页多标签桥接（含真实右键菜单与懒加载只读 CLion 对比视图）
  await page.evaluate(async () => {
    const source = await fetch("/index.html").then((r) => r.text());
    const parsed = new DOMParser().parseFromString(source, "text/html");
    const rootEl = document.getElementById("ui-root");
    rootEl.prepend(parsed.querySelector("header.titlebar"));
    window.__showAllPagesPage("link");

    localStorage.removeItem("kdock_transfer_tabs");
    localStorage.removeItem("kdock_transfer_prefs");

    const { createTransferTabsBridge } = await import("/src/transfer-tabs.js");
    const prefsMod = await import("/src/transfer-prefs.js");

    let activeRxBuffer = [];
    const bridge = await createTransferTabsBridge({
      invoke: async (cmd) => {
        if (cmd === "compare_texts") throw new Error("no backend in vite smoke");
        return null;
      },
      prefsMod,
      en: (s) => s,
      getBaud: () => 115200,
      getMode: () => "serial",
      getRxMode: () => "text",
      fmtTs: (ms) => {
        const d = new Date(ms);
        const p2 = (n) => String(n).padStart(2, "0");
        const p3 = (n) => String(n).padStart(3, "0");
        return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`;
      },
      applyHooks: () => ({
        switchMode: () => {},
        setBaud: () => {},
        setRxMode: () => {},
        setShowNo: () => {},
        setEncoding: () => {},
        setRxOnly: () => {},
        redrawRx: () => {},
      }),
      captureRuntime: () => ({
        rxBuffer: activeRxBuffer,
        rxPending: [],
        tailEntry: null,
        clearFenceMs: 0,
        history: [],
        txDraft: "",
        rxPaused: false,
        asciiMode: false,
      }),
      restoreRuntime: (tab) => {
        activeRxBuffer = tab.rxBuffer || (tab.rxBuffer = []);
      },
      ensureMissingPort: () => {},
      onPathChange: () => {},
      onRefreshStats: async () => {},
      onSyncAscii: () => {},
      onSyncFraming: () => {},
      onUiPrefsSave: () => {},
    });

    bridge.setAvailablePorts(["COM3", "COM7"]);
    const t1 = bridge.manager.getLinkTab(1);
    t1.prefs = { mode: "serial", port: "COM3", showTs: true, showDir: false, rxMode: "text" };
    t1.stats = { connected: true, label: "COM3 @ 115200" };

    document.getElementById("xfer-tab-add").click();
    await new Promise((r) => setTimeout(r, 40));
    const t2 = bridge.manager.getLinkTab(2);
    t2.prefs = { mode: "serial", port: "COM7", showTs: true, showDir: false, rxMode: "text" };
    t2.stats = { connected: true, label: "COM7 @ 921600" };

    const tBase1 = new Date(2026, 11, 9, 17, 40, 42, 280).getTime();
    const tBase2 = new Date(2026, 11, 9, 18, 12, 15, 640).getTime();
    const sharedMiddle = Array.from({ length: 12 }, (_, i) => `I/sys: init module_${String(i + 1).padStart(2, "0")} status=OK`);

    const makeEntries = (baseTs, lines) => lines.map((text, i) => ({
      dir: "RX",
      ts_ms: baseTs + i * 25,
      text,
      hex: "",
      ascii: text,
    }));

    t1.rxBuffer = makeEntries(tBase1, [
      "build=Dec  8 2026 17:35:46",
      "I/main main: app=0x08020000 vtor=0x08020000",
      "[main] scheduler=running tick=1000Hz thread=main",
      "I/uart: COM3 baud=115200 rx_buf=4096",
      ...sharedMiddle,
      "[SFUD] Found a Macronix MX25U12832F flash chip.",
      "W/stg: legacy cache cleanup skipped",
      "I/storage stg_fsm: SPI flash JEDEC ID: C2 25 38 (mux=0)",
    ]);

    t2.rxBuffer = makeEntries(tBase2, [
      "build=Dec  9 2026 20:10:12",
      "I/main main: app=0x08020000 vtor=0x08020000",
      "[main] scheduler=running tick=1000Hz thread=main",
      "I/uart: COM7 baud=921600 rx_buf=8192",
      ...sharedMiddle,
      "[SFUD] Found a Macronix MX25U12832F flash chip.",
      "I/stg: DMA prefetch enabled (burst=16)",
      "I/stg: partition table verified crc=0x9A4F",
      "I/storage stg_fsm: SPI flash JEDEC ID: C2 25 38 (mux=1)",
    ]);

    activeRxBuffer = t2.rxBuffer;
    await bridge.switchTo("link:1");
    bridge.ui.render();
    window.__cmpBridge = bridge;
  });

  // 右键 主连接#1 -> 选择「对比 COM7#2」
  const tab1 = page.locator('.xfer-tab[data-tab-key="link:1"]');
  await tab1.click({ button: "right" });
  const cmpMenuItem = page.locator(".xfer-ctxmenu button", { hasText: "COM7#2" });
  await cmpMenuItem.waitFor({ state: "visible" });
  await cmpMenuItem.click();

  await page.waitForSelector("#xfer-compare-host .cmp-root");
  await page.waitForTimeout(100);

  // 拖拽中缝列宽分隔条（默认动态色带模式）
  const leftWidth = () => page.locator(".cmp-left").evaluate((el) => el.offsetWidth);
  const beforeDrag = await leftWidth();
  const divider = await page.locator(".cmp-split > .cmp-divider").boundingBox();
  const row = await page.locator(".cmp-left .cmp-row").first().boundingBox();
  await page.mouse.move(divider.x + 4, row.y + row.height / 2);
  await page.mouse.down();
  await page.mouse.move(divider.x + 74, row.y + row.height / 2, { steps: 6 });
  await page.mouse.up();
  assert.ok(Math.abs((await leftWidth()) - beforeDrag - 70) <= 3, "drag the diff divider");
  const headerWidth = await page.locator(".cmp-col-head.cmp-side-l").evaluate((el) => el.offsetWidth);
  assert.ok(Math.abs((await leftWidth()) - headerWidth) <= 2, "keep the heading aligned to the column");
  await page.locator(".cmp-cols .cmp-divider").dblclick();
  assert.ok(Math.abs((await leftWidth()) - beforeDrag) <= 2, "reset from the column header");

  const initialCheck = await page.evaluate(() => {
    const cmpHost = document.getElementById("xfer-compare-host");
    const termHost = document.getElementById("xfer-terminal-host");
    const scroll = cmpHost.querySelector(".cmp-scroll");
    const activeTab = document.querySelector(".xfer-tab.active");
    const firstLeftLn = cmpHost.querySelector(".cmp-cell.cmp-side-l .cmp-ln")?.getBoundingClientRect();
    const firstLeftCode = cmpHost.querySelector(".cmp-cell.cmp-side-l .cmp-code")?.getBoundingClientRect();
    const firstRightLn = cmpHost.querySelector(".cmp-cell.cmp-side-r .cmp-ln")?.getBoundingClientRect();
    const firstRightCode = cmpHost.querySelector(".cmp-cell.cmp-side-r .cmp-code")?.getBoundingClientRect();
    const toolbar = cmpHost.querySelector(".cmp-toolbar");
    return {
      termHidden: termHost.hidden,
      cmpHidden: cmpHost.hidden,
      activeTabText: activeTab?.textContent?.trim() || "",
      editableCount: scroll.querySelectorAll("input, textarea, [contenteditable='true']").length,
      transferArrows: cmpHost.querySelectorAll(".btd-arrow").length,
      contentTips: cmpHost.querySelectorAll(".cmp-body [title], .cmp-body [data-tip]").length,
      // 两侧行号贴近中缝：左侧行号在左正文右缘，右侧行号在右正文左缘
      leftLnAdjacentToSeam: Boolean(firstLeftLn && firstLeftCode && firstLeftLn.left >= firstLeftCode.right - 2 && Math.abs(firstLeftCode.top - firstLeftLn.top) < 4),
      rightLnAdjacentToSeam: Boolean(firstRightLn && firstRightCode && firstRightCode.left >= firstRightLn.right - 2 && Math.abs(firstRightCode.top - firstRightLn.top) < 4),
      toolbarSingleRow: Boolean(toolbar && toolbar.getBoundingClientRect().height <= 42),
      hasWsSelect: Boolean(cmpHost.querySelector("select[data-cmp-ws]")),
      hasHlSelect: Boolean(cmpHost.querySelector("select[data-cmp-hl]")),
      ribbons: cmpHost.querySelectorAll("svg.cmp-links path.cmp-ribbon").length,
      emptySpacerCells: cmpHost.querySelectorAll(".cmp-empty-cell").length,
      wordHighlights: cmpHost.querySelectorAll(".cmp-word").length,
      rulerMarks: cmpHost.querySelectorAll(".cmp-ruler-mark").length,
      bodyOverflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    };
  });

  assert.equal(initialCheck.termHidden, true, "terminal host must hide while compare tab is active");
  assert.equal(initialCheck.cmpHidden, false, "compare host must be visible");
  assert.ok(initialCheck.activeTabText.includes("#1 ↔ #2"), `unexpected compare tab label: ${initialCheck.activeTabText}`);
  assert.equal(initialCheck.editableCount, 0, "compare view must be strictly read-only");
  assert.equal(initialCheck.transferArrows, 0, "read-only transfer compare must NOT render editable transfer arrows");
  assert.equal(initialCheck.contentTips, 0, "compare body must not attach jumping title tooltips");
  assert.equal(initialCheck.leftLnAdjacentToSeam, true, "left line number must sit on right edge next to center seam");
  assert.equal(initialCheck.rightLnAdjacentToSeam, true, "right line number must sit on left edge next to center seam");
  assert.equal(initialCheck.toolbarSingleRow, true, "compare toolbar must be compact single-row");
  assert.equal(initialCheck.hasWsSelect, true, "whitespace rule selector missing");
  assert.equal(initialCheck.hasHlSelect, true, "highlight granularity selector missing");
  assert.ok(initialCheck.ribbons >= 1, "expected Hunk Ribbons in dynamic mode");
  assert.equal(initialCheck.emptySpacerCells, 0, "dynamic ribbon mode must not inject blank placeholder cells");
  assert.ok(initialCheck.wordHighlights > 0, "expected word-level inline highlights");
  assert.ok(initialCheck.rulerMarks > 0, "expected overview density ruler markers");
  assert.equal(initialCheck.bodyOverflow, 0, "compare view must have zero horizontal overflow");

  // 开启「忽略时间戳」：中间 12 行相同日志自动折叠成 .cmp-gap，按统一连续变更段模型拆为 3 处独立变更段（line 1、line 4、lines 18-19）
  await page.click('.cmp-pill[data-cmp-act="ignore-ts"]');
  await page.waitForSelector("#xfer-compare-host .cmp-gap");

  const tsIgnoredCheck = await page.evaluate(() => {
    const cmpHost = document.getElementById("xfer-compare-host");
    return {
      hunkPos: cmpHost.querySelector(".cmp-hunk-pos")?.textContent?.trim(),
      gapCount: cmpHost.querySelectorAll(".cmp-left .cmp-gap").length,
      ribbons: cmpHost.querySelectorAll("svg.cmp-links path.cmp-ribbon").length,
      wordHighlights: cmpHost.querySelectorAll(".cmp-word").length,
      rulerMarks: cmpHost.querySelectorAll(".cmp-ruler-mark").length,
      firstCodeText: cmpHost.querySelector(".cmp-left .cmp-row .cmp-code")?.textContent || "",
      bodyOverflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    };
  });

  assert.equal(tsIgnoredCheck.hunkPos, "1 / 3", "contiguous change-segment model splits line 1, line 4, and lines 18-19 into 3 changes");
  assert.equal(tsIgnoredCheck.gapCount, 1, "unchanged middle lines should collapse into a gap bar");
  assert.ok(tsIgnoredCheck.ribbons >= 2, `expected separate ribbons for visible changes, got ${tsIgnoredCheck.ribbons}`);
  assert.ok(tsIgnoredCheck.firstCodeText.startsWith("[17:40:42."), "original timestamps must remain visible");
  assert.equal(tsIgnoredCheck.bodyOverflow, 0);

  // 切换高亮粒度绝不改变差异数！
  for (const mode of ["split", "char", "line", "none", "word"]) {
    await page.selectOption('select[data-cmp-hl]', mode);
    assert.equal(await page.locator(".cmp-hunk-pos").textContent(), "1 / 3", `highlight mode ${mode} must not alter change count`);
  }

  // F7 跳转差异（1/3 -> 2/3 -> 3/3），Shift+F7 回到 2/3
  await page.keyboard.press("F7");
  assert.equal(await page.locator(".cmp-hunk-pos").textContent(), "1 / 3");
  await page.keyboard.press("F7");
  assert.equal(await page.locator(".cmp-hunk-pos").textContent(), "2 / 3");
  await page.keyboard.press("F7");
  assert.equal(await page.locator(".cmp-hunk-pos").textContent(), "3 / 3");
  assert.ok((await page.locator(".cmp-row-focus").count()) >= 1, "F7 must highlight the focused diff row");
  await page.keyboard.press("Shift+F7");
  assert.equal(await page.locator(".cmp-hunk-pos").textContent(), "2 / 3");

  if (screenshotDir) {
    await page.screenshot({ path: resolve(screenshotDir, "compare-dark.png") });
  }
  await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "light"); });
  await page.waitForTimeout(240);
  if (screenshotDir) {
    await page.screenshot({ path: resolve(screenshotDir, "compare-light.png") });
  }

  // 点击展开未改动上下文行
  await page.click(".cmp-left .cmp-gap button");
  assert.equal(await page.locator(".cmp-gap").count(), 0, "clicking gap must expand collapsed context");

  // 点击交换左右（⇄）
  await page.click('.cmp-btn[data-cmp-act="swap"]');
  await page.waitForTimeout(40);
  const afterSwapLabel = await page.locator(".xfer-tab.active").textContent();
  assert.ok(afterSwapLabel.includes("#2 ↔ #1"), `swap must flip tab label, got: ${afterSwapLabel}`);

  // R2 QA2 #467: 校验 .cmp-toolbar 在 1440x900 -> 1366x768 -> 1440x900（zh & en）零横向溢出且主控 100% 首屏可见
  const checkCmpToolbarFit = async (tag) => {
    const res = await page.evaluate(() => {
      const bar = document.querySelector("#xfer-compare-host .cmp-toolbar");
      const br = bar.getBoundingClientRect();
      const sels = [
        "select[data-cmp-ws]",
        "select[data-cmp-hl]",
        '.cmp-pill[data-cmp-act="ignore-ts"]',
        ".cmp-more-trigger",
        ".cmp-stats",
        ".cmp-nav",
        '[data-cmp-act="prev"]',
        '[data-cmp-act="next"]',
      ];
      const clipped = [];
      for (const sel of sels) {
        const el = bar.querySelector(sel);
        if (!el) { clipped.push(sel + ":missing"); continue; }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.right > br.right + 1.5 || r.left < br.left - 1.5) {
          clipped.push(`${sel}(${Math.round(r.left)}..${Math.round(r.right)} vs ${Math.round(br.left)}..${Math.round(br.right)})`);
        }
      }
      return { scrollW: bar.scrollWidth, clientW: bar.clientWidth, height: Math.round(br.height), clipped };
    });
    assert.ok(res.scrollW <= res.clientW + 1, `[${tag}] .cmp-toolbar overflowed: scrollW=${res.scrollW} > clientW=${res.clientW}`);
    assert.deepEqual(res.clipped, [], `[${tag}] primary controls clipped: ${JSON.stringify(res.clipped)}`);
    return res;
  };
  const cmpToolbarAudit = {};
  for (const lang of ["zh", "en"]) {
    await page.evaluate((l) => {
      document.documentElement.dataset.lang = l;
    }, lang);
    // Re-render active compare tab in target language
    await page.click('.cmp-btn[data-cmp-act="refresh"]');
    await page.waitForTimeout(80);
    for (const [w, h, label] of [[1440, 900, "1440a"], [1366, 768, "1366"], [1440, 900, "1440b"]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(60);
      cmpToolbarAudit[`${lang}_${label}`] = await checkCmpToolbarFit(`${lang}_${label}`);
    }
  }
  await page.evaluate(() => { document.documentElement.dataset.lang = "zh"; });
  await page.click('.cmp-btn[data-cmp-act="refresh"]');
  await page.waitForTimeout(80);

  // 打开「视图 ▾」气泡验证次要控制项可切换（·⇥ / 换行 / 锁定滚动）
  await page.click(".cmp-more-trigger");
  await page.waitForSelector('.cmp-more-panel [data-cmp-scroll="locked"]:visible');
  await page.click('.cmp-more-panel [data-cmp-act="show-ws"]');
  assert.equal(await page.locator("#xfer-compare-host .cmp-root").evaluate((el) => el.classList.contains("diff-show-ws")), true);

  // 窄窗口 1024x700 同样 0 溢出
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.waitForTimeout(40);
  const compactOverflow = await page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
  );
  assert.equal(compactOverflow, 0, "compact viewport must have zero horizontal overflow");

  // 关闭对比标签页后自动切回主连接终端
  await page.click(".xfer-tab.active .xfer-tab-close");
  await page.waitForTimeout(40);
  const afterClose = await page.evaluate(() => ({
    termHidden: document.getElementById("xfer-terminal-host").hidden,
    cmpHidden: document.getElementById("xfer-compare-host").hidden,
  }));
  assert.equal(afterClose.termHidden, false);
  assert.equal(afterClose.cmpHidden, true);

  // Issue #4 回归：空白处右键新建 + 高频 render 切换稳定
  const barBox = await page.locator("#xfer-tabs").boundingBox();
  await page.mouse.click(barBox.x + barBox.width - 18, barBox.y + barBox.height / 2, { button: "right" });
  const blankNewBtn = page.locator(".xfer-ctxmenu button", { hasText: "新建主连接" });
  await blankNewBtn.waitFor({ state: "visible" });
  await blankNewBtn.click();
  await page.waitForSelector('.xfer-tab[data-tab-key="link:3"].active');

  const tab1Box = await page.locator('.xfer-tab[data-tab-key="link:1"]').boundingBox();
  await page.mouse.move(tab1Box.x + tab1Box.width / 2, tab1Box.y + tab1Box.height / 2);
  await page.mouse.down();
  await page.evaluate(() => {
    window.__cmpBridge.ui.render();
    window.__cmpBridge.ui.render();
  });
  await page.mouse.up();
  await page.waitForSelector('.xfer-tab[data-tab-key="link:1"].active');

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    ok: true,
    initialCheck,
    tsIgnoredCheck,
    cmpToolbarAudit,
    afterSwapLabel: afterSwapLabel.trim(),
    compactOverflow,
  }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
