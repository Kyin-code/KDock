import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const shotDir = process.env.KDOCK_CHART_SHOT_DIR || "";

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

let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  const port = typeof address === "object" && address ? address.port : 1442;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1366, height: 820 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  const toHex = (s) => Array.from(new TextEncoder().encode(s)).map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
  const preOpenLogLines = [
    { ts_ms: 10000, dir: "TX", data: toHex("boot_temp=999\r\n") },
    { ts_ms: 10050, dir: "SYS", data: toHex("opened COM7\r\n") },
    { ts_ms: 10100, dir: "RX", data: toHex("pre_t=21.") },
    { ts_ms: 10200, dir: "RX", data: toHex("5C, pre_h=48.0%\r\n") },
    { ts_ms: 10700, dir: "RX", data: toHex("pre_t=22.4C, pre_h=47.2%\r\n") },
    { ts_ms: 11200, dir: "RX", data: toHex("pre_t=23.1C, pre_h=46.5%\r\n") },
  ];

  await page.addInitScript((mockLines) => {
    localStorage.setItem("kdock_lang", "zh");
    const callbacks = new Map();
    let seq = 1;
    window.__chartSavedFiles = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback(fn) {
        const id = seq++;
        callbacks.set(id, fn);
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      invoke(cmd, args) {
        if (cmd.startsWith("plugin:event|")) return Promise.resolve(seq++);
        if (cmd === "plugin:dialog|open") return Promise.resolve("D:\\KDock-Sessions\\COM7\\preopen_history.jsonl");
        if (cmd === "plugin:dialog|save") return Promise.resolve(args?.options?.defaultPath || "out.csv");
        if (cmd === "plugin:fs|write_text_file" || cmd === "plugin:fs|write_file") {
          const bytes = args instanceof Uint8Array
            ? new Uint8Array(args)
            : (args instanceof ArrayBuffer ? new Uint8Array(args) : (Array.isArray(args?.contents) ? new Uint8Array(args.contents) : null));
          window.__chartSavedFiles.push({ cmd, path: args?.path || "binary", bytes });
          return Promise.resolve(null);
        }
        if (cmd === "list_ports") return Promise.resolve(["COM7", "COM8"]);
        if (cmd === "get_stats") return Promise.resolve({ connected: false, tx: 0, rx: 0, log_lines: 0 });
        if (cmd === "load_session") return Promise.resolve(mockLines.length);
        if (cmd === "get_log") return Promise.resolve(mockLines);
        if (cmd === "main_slot_remove" || cmd === "set_ascii_mode" || cmd === "set_rx_framing") return Promise.resolve(null);
        if (cmd === "load_ui_prefs" || cmd === "load_cmds" || cmd === "load_connection_names") return Promise.resolve(null);
        return Promise.reject(new Error(`mock unimplemented: ${cmd}`));
      },
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  }, preOpenLogLines);
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.navitem[data-tab="link"]', { timeout: 20_000 });
  await page.waitForFunction(() => Boolean(window.__xferTabs), { timeout: 15_000 });

  // 0. 场景 A：尚未打开图表页前，在传输页打开「更多」并点击「加载日志」 -> 随后再切进图表页应自动同步并锁定历史快照！
  await page.evaluate(() => {
    const more = document.getElementById("more-panel");
    if (more) more.open = true;
  });
  await page.click("#load");
  await page.waitForTimeout(260);

  // 展开高级工具并首次切入实时图表页
  await page.evaluate(() => {
    const advBtn = document.querySelector("#nav-adv-toggle, .navadv-toggle, [data-adv-toggle]");
    if (advBtn) advBtn.click();
    const chartNav = document.querySelector('.navitem[data-tab="chart"]');
    if (chartNav) chartNav.click();
  });
  await page.waitForFunction(() => Boolean(window.__liveChart && document.getElementById("ch-empty")), { timeout: 15_000 });
  await page.waitForFunction(() => document.querySelectorAll("#chart-box canvas").length > 0, { timeout: 15_000 });
  await page.waitForTimeout(250);

  const preOpenSyncCheck = await page.evaluate(() => {
    const st = window.__liveChart.getState();
    return {
      kind: st.datasetKind,
      locked: st.datasetLocked,
      label: st.datasetLabel,
      points: st.points,
      channels: st.channels.map((c) => c.key),
      badgeText: document.getElementById("ch-mode-badge")?.textContent || "",
    };
  });
  assert.equal(preOpenSyncCheck.kind, "history", "pre-open Transfer loadSession must hydrate into chart history mode");
  assert.equal(preOpenSyncCheck.locked, true);
  assert.equal(preOpenSyncCheck.label, "preopen_history.jsonl");
  assert.equal(preOpenSyncCheck.points, 3, "should stitch fragmented RX packets and ignore TX/SYS");
  assert.deepEqual(preOpenSyncCheck.channels, ["pre_t", "pre_h"]);

  // 点「返回实时流」回到干净空态
  await page.click("#ch-back-live");
  await page.waitForTimeout(160);

  // 1. 空态引导卡片、右侧默认仅常驻「通道」标签页、顶栏控制/日志分组与零溢出
  const emptyCheck = await page.evaluate(() => {
    const work = document.querySelector('.workpane[data-work="chart"]');
    const empty = document.getElementById("ch-empty");
    const bodyOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const stat = document.getElementById("ch-stat-pill")?.textContent || "";
    const csvDisabled = document.getElementById("ch-export-csv")?.disabled;
    const chPanelVisible = !document.getElementById("ch-panel-channels")?.hidden;
    const cfgPanelHidden = Boolean(document.getElementById("ch-panel-config")?.hidden);
    const ctrlGrp = document.getElementById("ch-grp-ctrl")?.getBoundingClientRect();
    const ioGrp = document.getElementById("ch-grp-io")?.getBoundingClientRect();
    return {
      workVisible: Boolean(work && !work.hidden),
      emptyVisible: Boolean(empty && !empty.hidden),
      bodyOverflow,
      stat,
      csvDisabled,
      chPanelVisible,
      cfgPanelHidden,
      groupsSeparated: Boolean(ctrlGrp && ioGrp && (ioGrp.left >= ctrlGrp.right - 1 || ioGrp.top >= ctrlGrp.bottom - 1)),
    };
  });
  assert.equal(emptyCheck.workVisible, true, "chart workpane should be visible");
  assert.equal(emptyCheck.emptyVisible, true, "empty-state onboarding should be visible initially");
  assert.equal(emptyCheck.bodyOverflow, 0, "no horizontal overflow in empty state");
  assert.equal(emptyCheck.csvDisabled, true, "CSV export disabled when empty");
  assert.equal(emptyCheck.chPanelVisible, true, "REQ-15: channels tab should be visible by default");
  assert.equal(emptyCheck.cfgPanelHidden, true, "REQ-15: source/config panel should be hidden in config tab by default");
  assert.equal(emptyCheck.groupsSeparated, true, "REQ-15: sampling controls and file/log I/O groups must be separated");
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-empty-dark.png") });

  // 2. 启动演示波形 -> 验证 uPlot 渲染、真实鼠标拖选缩放 + 双击复位缩放
  await page.click("#ch-empty-demo");
  await page.waitForFunction(() => document.querySelectorAll("#chart-box canvas").length > 0, { timeout: 15_000 });
  await page.waitForTimeout(350);

  const demoCheck = await page.evaluate(() => {
    const st = window.__liveChart.getState();
    const emptyHidden = document.getElementById("ch-empty")?.hidden;
    const rows = document.querySelectorAll("#ch-ch-list .ch-ch-row").length;
    const canvas = document.querySelector("#chart-box canvas");
    const rect = canvas ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
    const bodyOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    return {
      demoRunning: st.demoRunning,
      points: st.points,
      channels: st.channels.map((c) => c.key),
      emptyHidden,
      rows,
      canvasW: Math.round(rect.width),
      canvasH: Math.round(rect.height),
      bodyOverflow,
    };
  });
  assert.equal(demoCheck.demoRunning, true, "demo should be running");
  assert.ok(demoCheck.points >= 40, `expected >= 40 demo points, got ${demoCheck.points}`);
  assert.deepEqual(demoCheck.channels, ["temp", "pid", "vcc"]);
  assert.equal(demoCheck.emptyHidden, true, "empty state should hide once data plots");
  assert.equal(demoCheck.rows, 3, "should render 3 channel cards");
  assert.ok(demoCheck.canvasW > 300 && demoCheck.canvasH > 200, `canvas too small: ${demoCheck.canvasW}x${demoCheck.canvasH}`);
  assert.equal(demoCheck.bodyOverflow, 0, "no horizontal overflow during demo");
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-demo-dark.png") });

  // 2b. REQ-15 ①② 清晰 X/Y 轴刻度层 + #46 底部读数条原地更新 & 悬停 10+ 帧 rect.x 0px 零抖动
  const axisCheck = await page.evaluate(() => {
    const xTicks = document.querySelectorAll("#chart-box .ch-axis-overlay .ch-axis-x");
    const yTicks = document.querySelectorAll("#chart-box .ch-axis-overlay .ch-axis-y");
    const sampleTick = xTicks[0] || yTicks[0];
    const fontSize = sampleTick ? parseFloat(getComputedStyle(sampleTick).fontSize) : 0;
    const uLegendCount = document.querySelectorAll("#chart-box .u-legend").length;
    const roItems = document.querySelectorAll("#ch-readout-bar .ch-ro-item").length;
    return { xTicks: xTicks.length, yTicks: yTicks.length, fontSize, uLegendCount, roItems };
  });
  assert.ok(axisCheck.xTicks >= 3, `REQ-15: expected crisp HTML X ticks, got ${axisCheck.xTicks}`);
  assert.ok(axisCheck.yTicks >= 3, `REQ-15: expected crisp HTML Y ticks, got ${axisCheck.yTicks}`);
  assert.ok(axisCheck.fontSize >= 12, `REQ-15: expected axis tick font >= 12px, got ${axisCheck.fontSize}`);
  assert.equal(axisCheck.uLegendCount, 0, "#46: jittery default uPlot legend must be replaced");
  assert.equal(axisCheck.roItems, 4, "#46: expected # + 3 channel readout slots");

  const overRect = await page.locator("#chart-box .u-over").boundingBox();
  assert.ok(overRect && overRect.width > 100, "uPlot overlay missing");

  // 悬停 10 帧验证底部读数条 DOM 节点未重建且每一项 rect.x 绝对 0px 零抖动
  const hoverSnapshot = await page.evaluate(() => {
    const items = [...document.querySelectorAll("#ch-readout-bar .ch-ro-item")];
    window.__chRoRefs = items;
    return items.map((el) => el.getBoundingClientRect().x);
  });
  let maxHoverDrift = 0;
  for (let step = 0; step < 10; step++) {
    const frac = 0.08 + (step / 9) * 0.84;
    await page.mouse.move(overRect.x + overRect.width * frac, overRect.y + overRect.height * 0.5);
    await page.waitForTimeout(30);
    const stepCheck = await page.evaluate((baseXs) => {
      const items = [...document.querySelectorAll("#ch-readout-bar .ch-ro-item")];
      const sameNodes = items.length === window.__chRoRefs.length && items.every((el, i) => el === window.__chRoRefs[i]);
      let drift = 0;
      for (let i = 0; i < items.length; i++) {
        drift = Math.max(drift, Math.abs(items[i].getBoundingClientRect().x - baseXs[i]));
      }
      return { sameNodes, drift };
    }, hoverSnapshot);
    assert.equal(stepCheck.sameNodes, true, "#46: readout bar DOM nodes must be updated in-place");
    maxHoverDrift = Math.max(maxHoverDrift, stepCheck.drift);
  }
  assert.equal(maxHoverDrift, 0, `#46: bottom readout bar jittered by ${maxHoverDrift}px during hover`);

  // 真实鼠标拖选放大 + 双击复位缩放
  await page.mouse.move(overRect.x + overRect.width * 0.25, overRect.y + overRect.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(overRect.x + overRect.width * 0.65, overRect.y + overRect.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__liveChart.getState().isZoomed), true, "drag zoom should lock zoom state");
  await page.mouse.dblclick(overRect.x + overRect.width * 0.5, overRect.y + overRect.height * 0.5);
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__liveChart.getState().isZoomed), false, "dblclick should reset zoom");

  // 3. 暂停、通道重命名、颜色修改、隐藏、切「配置」标签页改横轴/刷新间隔、导出 CSV/PNG、清空重置
  await page.click("#ch-pause");
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__liveChart.getState().paused), true, "chart should be paused");

  await page.fill("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name", "MCU温度");
  await page.dispatchEvent("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name", "change");
  await page.fill("#ch-ch-list .ch-ch-row:nth-child(1) .ch-color", "#ff3366");
  await page.dispatchEvent("#ch-ch-list .ch-ch-row:nth-child(1) .ch-color", "input");
  await page.click('#ch-ch-list .ch-ch-row:nth-child(2) input[type="checkbox"]');
  await page.click("#ch-tab-config");
  await page.selectOption("#ch-xaxis", "time");
  await page.fill("#ch-sample", "80");
  await page.dispatchEvent("#ch-sample", "change");
  await page.click("#ch-tab-channels");
  await page.waitForTimeout(200);

  const editedState = await page.evaluate(() => window.__liveChart.getState());
  assert.equal(editedState.channels[0].label, "MCU温度");
  assert.equal(editedState.channels[0].color, "#ff3366");
  assert.equal(editedState.channels[1].hidden, true);
  assert.equal(editedState.xAxis, "time");
  assert.equal(editedState.sampleMs, 80);

  // 导出 CSV 与 PNG（验证 Tauri 保存链路无报错 + 校验 1× / 125% UI PNG 导出刻度与真实网格线偏移 <= 2px）
  const verifyPngTickAlignment = async (targetPage, tag) => {
    const before = await targetPage.evaluate(() => (window.__chartSavedFiles || []).filter((f) => f.cmd === "plugin:fs|write_file").length);
    await targetPage.click("#ch-export-png");
    await targetPage.waitForFunction(
      (n) => (window.__chartSavedFiles || []).filter((f) => f.cmd === "plugin:fs|write_file").length > n,
      before,
      { timeout: 10_000 },
    );
    const res = await targetPage.evaluate(async () => {
      const entry = [...window.__chartSavedFiles].reverse().find((f) => f.cmd === "plugin:fs|write_file" && f.bytes && f.bytes.length > 100);
      if (!entry) return { ok: false, reason: "no png bytes captured" };
      const blob = new Blob([entry.bytes], { type: "image/png" });
      const bmp = await createImageBitmap(blob);
      const cv = document.createElement("canvas");
      cv.width = bmp.width;
      cv.height = bmp.height;
      const ctx = cv.getContext("2d");
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const { data, width: W, height: H } = ctx.getImageData(0, 0, cv.width, cv.height);
      const bgR = data[0], bgG = data[1], bgB = data[2];
      const diff = (x, y) => {
        const idx = (y * W + x) * 4;
        return Math.abs(data[idx] - bgR) + Math.abs(data[idx + 1] - bgG) + Math.abs(data[idx + 2] - bgB);
      };
      // Determine exact plot box inside exported PNG from uPlot's canvas & .u-over geometry
      const srcCv = document.querySelector("#chart-box canvas");
      const uOver = document.querySelector("#chart-box .u-over");
      const pad = Math.round((W - srcCv.width) / 2);
      const headerH = H - srcCv.height - pad * 2;
      const cssCanvasW = Math.max(1, srcCv.offsetWidth || srcCv.clientWidth || 1);
      const pxR = Math.max(1, srcCv.width / cssCanvasW);
      const plotLeftX = pad + Math.round((uOver?.offsetLeft || 62) * pxR);
      const plotTopY = pad + headerH + Math.round((uOver?.offsetTop || 8) * pxR);
      const plotRightX = pad + Math.round(((uOver?.offsetLeft || 62) + (uOver?.offsetWidth || (cssCanvasW - 72))) * pxR);
      const plotBottomY = pad + headerH + Math.round(((uOver?.offsetTop || 8) + (uOver?.offsetHeight || 200)) * pxR);
      const plotSpanX = Math.max(1, plotRightX - plotLeftX);
      const plotSpanY = Math.max(1, plotBottomY - plotTopY);

      const groupCenters = (arr, gap = 2) => {
        const out = [];
        for (const v of arr) {
          if (!out.length || v > out[out.length - 1][1] + gap) out.push([v, v]);
          else out[out.length - 1][1] = v;
        }
        return out.map(([a, b]) => (a + b) / 2);
      };
      // Detect real vertical grid lines strictly inside plot interior
      const vGridCols = [];
      for (let x = plotLeftX - 1; x <= plotRightX + 1; x++) {
        let nonBg = 0;
        for (let y = plotTopY + 2; y < plotBottomY - 2; y++) if (diff(x, y) > 12) nonBg++;
        if (nonBg / Math.max(1, plotSpanY - 4) > 0.72) vGridCols.push(x);
      }
      const vLines = groupCenters(vGridCols, 3);
      // Detect real horizontal grid lines strictly inside plot interior
      const hGridRows = [];
      for (let y = plotTopY - 1; y <= plotBottomY + 1; y++) {
        let nonBg = 0;
        for (let x = plotLeftX + 2; x < plotRightX - 2; x++) if (diff(x, y) > 12) nonBg++;
        if (nonBg / Math.max(1, plotSpanX - 4) > 0.72) hGridRows.push(y);
      }
      const hLines = groupCenters(hGridRows, 3);

      // Detect X tick text pixel clusters in the label band strictly below plotBottomY
      const xLabelY0 = Math.min(H - 2, plotBottomY + Math.round(5 * pxR));
      const xLabelY1 = Math.min(H - 1, H - Math.max(1, Math.round(pad * 0.4)));
      const xTextCols = [];
      for (let x = pad; x < W - pad; x++) {
        let ink = 0;
        for (let y = xLabelY0; y < xLabelY1; y++) if (diff(x, y) > 36) ink++;
        if (ink > 0) xTextCols.push(x);
      }
      const xClusters = groupCenters(xTextCols, Math.max(6, Math.round(6 * pxR)));

      // Detect Y tick text pixel clusters in the label band strictly left of plotLeftX
      const yLabelX0 = Math.max(1, Math.round(pad * 0.4));
      const yLabelX1 = Math.max(yLabelX0 + 2, plotLeftX - Math.round(5 * pxR));
      const yTextRows = [];
      for (let y = Math.max(pad + headerH, plotTopY - Math.round(8 * pxR)); y <= Math.min(H - pad, plotBottomY + Math.round(6 * pxR)); y++) {
        let ink = 0;
        for (let x = yLabelX0; x < yLabelX1; x++) if (diff(x, y) > 36) ink++;
        if (ink > 0) yTextRows.push(y);
      }
      const yClusters = groupCenters(yTextRows, Math.max(4, Math.round(4 * pxR)));

      const maxNearest = (clusters, lines) => {
        if (!clusters.length || !lines.length) return Infinity;
        let worst = 0;
        for (const c of clusters) {
          let best = Infinity;
          for (const l of lines) best = Math.min(best, Math.abs(c - l));
          worst = Math.max(worst, best);
        }
        return Number(worst.toFixed(2));
      };
      const maxXErrPx = maxNearest(xClusters, vLines);
      const maxYErrPx = maxNearest(yClusters, hLines);
      return {
        ok: true,
        W,
        H,
        vLines: vLines.length,
        hLines: hLines.length,
        xClusters: xClusters.length,
        yClusters: yClusters.length,
        maxXErrPx,
        maxYErrPx,
        maxXErrCss: Number((maxXErrPx / pxR).toFixed(2)),
        maxYErrCss: Number((maxYErrPx / pxR).toFixed(2)),
      };
    });
    assert.equal(res.ok, true, `[${tag}] PNG decode failed: ${JSON.stringify(res)}`);
    assert.ok(res.vLines >= 3 && res.xClusters >= 3, `[${tag}] expected >=3 X grid lines & tick labels: ${JSON.stringify(res)}`);
    assert.ok(res.hLines >= 3 && res.yClusters >= 3, `[${tag}] expected >=3 Y grid lines & tick labels: ${JSON.stringify(res)}`);
    assert.ok(res.maxXErrCss <= 2, `[${tag}] PNG X tick offset ${res.maxXErrCss}px > 2px: ${JSON.stringify(res)}`);
    assert.ok(res.maxYErrCss <= 2, `[${tag}] PNG Y tick offset ${res.maxYErrCss}px > 2px: ${JSON.stringify(res)}`);
    return res;
  };

  await page.click("#ch-export-csv");
  const pngAlign1x = await verifyPngTickAlignment(page, "1x");
  const savedCount = await page.evaluate(() => window.__chartSavedFiles.length);
  assert.equal(savedCount, 2, "CSV and PNG export should both invoke save cleanly");

  // 125% UI scale PNG export alignment check
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--ui-scale", "1.25");
    document.documentElement.dataset.uiScale = "1.25";
    window.dispatchEvent(new Event("resize"));
  });
  await page.waitForTimeout(260);
  const pngAlign125 = await verifyPngTickAlignment(page, "125%-ui");
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--ui-scale");
    document.documentElement.dataset.uiScale = "1";
    window.dispatchEvent(new Event("resize"));
  });
  await page.waitForTimeout(180);

  // 清空演示并恢复继续
  await page.click("#ch-clear");
  await page.click("#ch-pause");
  await page.waitForTimeout(150);
  const clearedCheck = await page.evaluate(() => ({
    state: window.__liveChart.getState(),
    emptyHidden: document.getElementById("ch-empty")?.hidden,
    srcText: document.getElementById("ch-src")?.textContent,
  }));
  assert.equal(clearedCheck.state.points, 0);
  assert.equal(clearedCheck.state.demoRunning, false);
  assert.equal(clearedCheck.emptyHidden, false);
  assert.match(clearedCheck.srcText || "", /等待/);

  // 4. 场景 B：真实双传输标签（main#1 与 main#2）同名通道完全隔离（不串台、不共享重命名/颜色/显隐状态！）
  await page.evaluate(async () => {
    const tab2 = window.__xferTabs.manager.addLinkTab({ activate: false });
    window.__xferTabs.ui.render();
    window.__liveChart.refreshSources();
    // 给 slot 1 和 slot 2 都喂入同名通道 temp / hum，但数值完全不同
    window.__liveChart.feed(1, "build=Dec  8 2026 17:35:46\r\n");
    window.__liveChart.feed(1, "[17:40:42.100] [I/adc] temp=24.");
    window.__liveChart.feed(1, "5°C, hum=55.2%\r\n");
    window.__liveChart.feed(1, '{"temp": 25.8, "hum": 54.0}\r\n');
    window.__liveChart.feed(1, "temp=26.4C hum=53.1%\n");
    window.__liveChart.feed(1, "temp=27.0C hum=52.5%\n");
    window.__liveChart.feed(tab2.id, "temp=81.0C, hum=12.0%\r\n");
    window.__liveChart.feed(tab2.id, "temp=82.5C, hum=11.5%\r\n");
  });
  await page.waitForTimeout(240);

  // 修改 slot 1 的通道名与隐藏状态
  await page.fill("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name", "板子A温度");
  await page.dispatchEvent("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name", "change");
  await page.click('#ch-ch-list .ch-ch-row:nth-child(2) input[type="checkbox"]');
  await page.waitForTimeout(160);

  const feedCheck = await page.evaluate(() => ({
    state: window.__liveChart.getState(),
    ignoredText: document.getElementById("ch-ignored-badge")?.textContent,
    ignoredHidden: document.getElementById("ch-ignored-badge")?.hidden,
  }));
  assert.equal(feedCheck.state.points, 4, "should parse 4 valid telemetry lines on slot 1");
  assert.equal(feedCheck.state.ignoredLines, 1, "should count 1 ignored boot log line");
  assert.deepEqual(feedCheck.state.channels.map((c) => c.key), ["temp", "hum"]);
  assert.equal(feedCheck.state.channels[0].label, "板子A温度");
  assert.equal(feedCheck.state.channels[1].hidden, true);
  assert.equal(feedCheck.ignoredHidden, false);

  // 切换到 slot 2：验证 slot 2 保持自己的 2 点数据、未继承 slot 1 的重命名与隐藏状态，且反向操作不影响 slot 1！
  const slot2Conn = await page.evaluate(() => {
    const slots = window.__xferTabs.listWorkflowSlots();
    return slots[1]?.conn;
  });
  assert.ok(slot2Conn, "second transfer tab should exist");
  await page.click("#ch-tab-config");
  await page.selectOption("#ch-source", slot2Conn);
  await page.click("#ch-tab-channels");
  await page.waitForTimeout(220);

  const slot2Check = await page.evaluate(() => ({
    state: window.__liveChart.getState(),
    firstInputVal: document.querySelector("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name")?.value,
    secondChecked: document.querySelector('#ch-ch-list .ch-ch-row:nth-child(2) input[type="checkbox"]')?.checked,
  }));
  assert.equal(slot2Check.state.points, 2, "slot 2 should have its own 2 points");
  assert.equal(slot2Check.firstInputVal, "temp", "slot 2 channel input must NOT reuse slot 1 renamed label");
  assert.equal(slot2Check.secondChecked, true, "slot 2 hum channel must remain visible");

  // #46 连续 12 帧不同位数更新验证底部读数条 rect.x 绝对 0px 零抖动（DOM 节点原地复写）
  const liveTickZeroJitter = await page.evaluate(async () => {
    const slot2Id = window.__xferTabs.listWorkflowSlots()[1]?.id;
    const baseItems = [...document.querySelectorAll("#ch-readout-bar .ch-ro-item")];
    const baseXs = baseItems.map((el) => el.getBoundingClientRect().x);
    const samples = [
      "temp=0, hum=1\r\n",
      "temp=9.123, hum=99.87\r\n",
      "temp=-123.4, hum=0.002\r\n",
      "temp=9876.5, hum=123456\r\n",
      "temp=25.0, hum=50.5\r\n",
      "temp=-0.0005, hum=100\r\n",
      "temp=42, hum=7.777\r\n",
      "temp=314.15, hum=-88.88\r\n",
      "temp=1.5, hum=12.345\r\n",
      "temp=65535, hum=0\r\n",
      "temp=-9.9, hum=45.67\r\n",
      "temp=23.45, hum=67.89\r\n",
    ];
    let maxDrift = 0;
    let allSameDom = true;
    for (const line of samples) {
      window.__liveChart.feed(slot2Id, line);
      await new Promise((r) => setTimeout(r, 95));
      const curItems = [...document.querySelectorAll("#ch-readout-bar .ch-ro-item")];
      if (curItems.length !== baseItems.length || !curItems.every((el, i) => el === baseItems[i])) {
        allSameDom = false;
      }
      for (let i = 0; i < curItems.length; i++) {
        maxDrift = Math.max(maxDrift, Math.abs(curItems[i].getBoundingClientRect().x - baseXs[i]));
      }
    }
    return { allSameDom, maxDrift };
  });
  assert.equal(liveTickZeroJitter.allSameDom, true, "#46: readout bar must not rebuild DOM across 12 live frames");
  assert.equal(liveTickZeroJitter.maxDrift, 0, `#46: readout bar rect.x drifted ${liveTickZeroJitter.maxDrift}px across 12 live frames`);

  // 切回 active（slot 1），确认 slot 1 原状毫发无损
  await page.click("#ch-tab-config");
  await page.selectOption("#ch-source", "active");
  await page.click("#ch-tab-channels");
  await page.waitForTimeout(160);
  const backSlot1 = await page.evaluate(() => window.__liveChart.getState());
  assert.equal(backSlot1.points, 4);
  assert.equal(backSlot1.channels[0].label, "板子A温度");
  assert.equal(backSlot1.channels[1].hidden, true);

  // 5. 场景 C：自定义格式文本文件导入 -> 自动保留文件快照 -> 切自定义正则原地立即出图！
  const customLogCheck = await page.evaluate(() => {
    return window.__liveChart.importDataText(
      "[ADC] ch0->1024 | ch1->2048\r\n[ADC] ch0->1100 | ch1->2200\r\n[ADC] ch0->1250 | ch1->2350\r\n",
      "board_dump.log",
    );
  });
  assert.equal(customLogCheck.ok, false, "auto mode should not match custom arrow syntax yet");
  await page.click("#ch-tab-config");
  await page.selectOption("#ch-mode", "regex");
  await page.fill("#ch-regex", "ch0->(?<adc0>\\d+).*ch1->(?<adc1>\\d+)");
  await page.dispatchEvent("#ch-regex", "input");
  await page.waitForTimeout(220);
  const regexReparseCheck = await page.evaluate(() => window.__liveChart.getState());
  assert.equal(regexReparseCheck.datasetKind, "file");
  assert.equal(regexReparseCheck.datasetLabel, "board_dump.log");
  assert.equal(regexReparseCheck.points, 3, "in-place custom regex re-parse should immediately plot 3 points");
  assert.deepEqual(regexReparseCheck.channels.map((c) => c.key), ["adc0", "adc1"]);

  // 恢复自动识别格式并测试 10,000 点 CSV 大数据集（不受 2000 点实时窗口截断！）+ 时间轴/序号轴自动切换
  await page.selectOption("#ch-mode", "auto");
  await page.click("#ch-tab-channels");
  const fileCheck = await page.evaluate(() => {
    const res1 = window.__liveChart.importDataText(
      "time_s,vbus,ibus\r\n0.0,12.1,0.45\r\n0.5,12.0,0.52\r\n1.0,11.9,0.61\r\n",
      "power_log.csv",
    );
    const axisAfterTime = window.__liveChart.getState().xAxis;
    // 再导入 10,000 点 sample 序号表，验证横轴切回 index 且完整保留全部 10,000 点
    const rows = ["sample,vbus,ibus"];
    for (let i = 0; i < 10000; i++) {
      rows.push(`${100 + i},${(12 + Math.sin(i * 0.02)).toFixed(3)},${(0.5 + 0.2 * Math.cos(i * 0.03)).toFixed(3)}`);
    }
    const res2 = window.__liveChart.importDataText(rows.join("\n"), "big_10k_capture.csv");
    // 导入文件期间串口仍发包，不能混入文件图！
    window.__liveChart.feed(1, "temp=99.9, hum=1.1\r\n");
    const st = window.__liveChart.getState();
    return {
      res1,
      axisAfterTime,
      res2,
      kind: st.datasetKind,
      locked: st.datasetLocked,
      label: st.datasetLabel,
      xAxis: st.xAxis,
      points: st.points,
      channels: st.channels.map((c) => c.key),
      badgeVisible: !document.getElementById("ch-mode-badge")?.hidden,
      backVisible: !document.getElementById("ch-back-live")?.hidden,
    };
  });
  assert.equal(fileCheck.res1.ok, true);
  assert.equal(fileCheck.axisAfterTime, "time");
  assert.equal(fileCheck.res2.ok, true);
  assert.equal(fileCheck.xAxis, "index", "sample CSV should switch X axis cleanly back to index");
  assert.equal(fileCheck.kind, "file");
  assert.equal(fileCheck.locked, true);
  assert.equal(fileCheck.points, 10000, "file import must preserve full 10,000 points without live 2000-pt trim");
  assert.deepEqual(fileCheck.channels, ["vbus", "ibus"]);
  assert.equal(fileCheck.badgeVisible, true);
  assert.equal(fileCheck.backVisible, true);

  // 切回实时流：slot 1 独立仓库应仍在（后台收到了 temp=99.9 -> 共 5 点）
  await page.click("#ch-back-live");
  await page.waitForTimeout(160);
  const backLiveCheck = await page.evaluate(() => window.__liveChart.getState());
  assert.equal(backLiveCheck.datasetKind, "live");
  assert.equal(backLiveCheck.points, 5, "slot 1 live store should have stayed intact while viewing file");
  assert.deepEqual(backLiveCheck.channels.map((c) => c.key), ["temp", "hum"]);

  // 6. 传输页加载历史会话自动同步 -> 锁定历史边界，屏蔽实时串口与 TX 行；重新连接后自动解锁
  const histCheck = await page.evaluate(() => {
    const syncRes = window.__liveChart.syncSessionHistory({
      slotId: 1,
      path: "D:\\logs\\very_long_stm32f407_motor_run_2026.jsonl",
      entries: [
        { ts_ms: 1000, dir: "TX", text: "rpm=99999\r\n" },
        { ts_ms: 1100, dir: "RX", text: "rpm=1200, curr=0.82A\r\n" },
        { ts_ms: 1350, dir: "RX", text: "rpm=1450, curr=0.95A\r\n" },
        { ts_ms: 1600, dir: "RX", text: "rpm=1500, curr=0.91A\r\n" },
      ],
    });
    window.__liveChart.feed(1, "temp=88.8, hum=22.2\r\n");
    window.__liveChart.feed(2, "noise=777\r\n");
    const st = window.__liveChart.getState();
    return {
      syncRes,
      kind: st.datasetKind,
      locked: st.datasetLocked,
      label: st.datasetLabel,
      points: st.points,
      channels: st.channels.map((c) => c.key),
      badgeText: document.getElementById("ch-mode-badge")?.textContent || "",
    };
  });
  assert.equal(histCheck.syncRes.synced, true);
  assert.equal(histCheck.kind, "history");
  assert.equal(histCheck.locked, true);
  assert.equal(histCheck.points, 3, "history snapshot must ignore TX and reject live packets");
  assert.deepEqual(histCheck.channels, ["rpm", "curr"]);
  assert.match(histCheck.badgeText, /very_long_stm32f407_motor_run_2026\.jsonl/);

  // 多分辨率 + DPR 清晰度校验（1920x1032 / 1296x869 / 900x700）
  for (const vp of [{ width: 1920, height: 1032 }, { width: 1296, height: 869 }, { width: 900, height: 700 }]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(180);
    const ov = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
    assert.equal(ov, 0, `no horizontal overflow at ${vp.width}x${vp.height}`);
  }
  const narrowOverflow = 0;
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-narrow-900.png") });
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.waitForTimeout(180);
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-history-sync-dark.png") });

  // HiDPI 1.5x DPR 清晰度与 PNG 导出刻度对齐验证
  const hidpiPage = await browser.newPage({ viewport: { width: 1296, height: 869 }, deviceScaleFactor: 1.5 });
  await hidpiPage.addInitScript(() => {
    localStorage.setItem("kdock_lang", "zh");
    window.__chartSavedFiles = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      invoke(cmd, args) {
        if (cmd.startsWith("plugin:event|")) return Promise.resolve(1);
        if (cmd === "plugin:dialog|save") return Promise.resolve(args?.options?.defaultPath || "out.png");
        if (cmd === "plugin:fs|write_file") {
          const bytes = args instanceof Uint8Array
            ? new Uint8Array(args)
            : (args instanceof ArrayBuffer ? new Uint8Array(args) : null);
          window.__chartSavedFiles.push({ cmd, path: "hidpi.png", bytes });
          return Promise.resolve(null);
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
  await hidpiPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await hidpiPage.waitForSelector('.navitem[data-tab="link"]', { timeout: 20_000 });
  await hidpiPage.evaluate(() => {
    document.querySelector("#nav-adv-toggle, .navadv-toggle, [data-adv-toggle]")?.click();
    document.querySelector('.navitem[data-tab="chart"]')?.click();
  });
  await hidpiPage.waitForSelector("#ch-empty-demo", { timeout: 15_000 });
  await hidpiPage.click("#ch-empty-demo");
  await hidpiPage.waitForSelector("#chart-box canvas", { timeout: 15_000 });
  await hidpiPage.waitForTimeout(260);
  await hidpiPage.click("#ch-pause");
  await hidpiPage.waitForTimeout(100);
  const hidpiCheck = await hidpiPage.evaluate(() => {
    const box = document.getElementById("chart-box");
    const c = box?.querySelector("canvas");
    return {
      dpr: window.devicePixelRatio,
      pxRatioAttr: Number(box?.dataset.pxRatio || 0),
      canvasW: c?.width || 0,
      cssW: Math.round(c?.getBoundingClientRect().width || 0),
      tickCount: box?.querySelectorAll(".ch-axis-overlay .ch-axis-tick").length || 0,
    };
  });
  assert.equal(hidpiCheck.dpr, 1.5);
  assert.ok(hidpiCheck.pxRatioAttr >= 1.5, `expected calibrated pxRatio >= 1.5, got ${hidpiCheck.pxRatioAttr}`);
  assert.ok(hidpiCheck.canvasW >= Math.round(hidpiCheck.cssW * 1.45), `expected crisp 1.5x canvas backing buffer: ${JSON.stringify(hidpiCheck)}`);
  assert.ok(hidpiCheck.tickCount >= 6, `expected crisp HTML axis ticks at 1.5x DPR, got ${hidpiCheck.tickCount}`);
  const pngAlign15Dpr = await verifyPngTickAlignment(hidpiPage, "1.5-dpr");
  await hidpiPage.close();

  // 场景 F：新硬件连接建立（onSlotReconnected）自动解除历史快照锁定并恢复实时入图
  const reconnectCheck = await page.evaluate(() => {
    window.__liveChart.onSlotReconnected(1);
    window.__liveChart.feed(1, "vref=3.30V, t_mcu=34.2C\r\n");
    return window.__liveChart.getState();
  });
  assert.equal(reconnectCheck.datasetKind, "live", "reconnect must unlock history snapshot");
  assert.equal(reconnectCheck.datasetLocked, false);
  assert.equal(reconnectCheck.points, 1);
  assert.deepEqual(reconnectCheck.channels.map((c) => c.key), ["vref", "t_mcu"]);

  // 7. 英文模式校验（零中文残留 + 零溢出）
  await page.evaluate(() => {
    document.getElementById("set-lang-en")?.click();
  });
  await page.waitForTimeout(300);
  const enCheck = await page.evaluate(() => {
    const workText = document.querySelector('.workpane[data-work="chart"]')?.innerText || "";
    const paramText = document.querySelector('.parampane[data-param="chart"]')?.innerText || "";
    const hasCjk = /[\u4e00-\u9fff]/.test(workText + " " + paramText);
    const bodyOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    return { hasCjk, bodyOverflow, pill: document.getElementById("ch-stat-pill")?.textContent };
  });
  assert.equal(enCheck.hasCjk, false, `English chart UI should have zero CJK characters: ${JSON.stringify(enCheck)}`);
  assert.equal(enCheck.bodyOverflow, 0, "no overflow in English mode");
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-feed-light-en.png") });

  assert.deepEqual(errors, [], `page errors:\n${errors.join("\n")}`);
  console.log(JSON.stringify({
    ok: true,
    preOpenSyncCheck,
    emptyCheck,
    demoCheck,
    axisCheck,
    maxHoverDrift,
    liveTickZeroJitter,
    pngAlign1x,
    pngAlign125,
    pngAlign15Dpr,
    hidpiCheck,
    feedCheck,
    slot2Check,
    regexReparseCheck: { kind: regexReparseCheck.datasetKind, points: regexReparseCheck.points, channels: regexReparseCheck.channels.map((c) => c.key) },
    fileCheck: { points: fileCheck.points, xAxis: fileCheck.xAxis, axisAfterTime: fileCheck.axisAfterTime },
    histCheck: { points: histCheck.points, kind: histCheck.kind, locked: histCheck.locked },
    reconnectCheck: { kind: reconnectCheck.datasetKind, points: reconnectCheck.points },
    narrowOverflow,
    enCheck,
  }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
