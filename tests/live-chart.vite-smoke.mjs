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
          window.__chartSavedFiles.push({ cmd, path: args?.path });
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

  // 1. 空态引导卡片与零溢出
  const emptyCheck = await page.evaluate(() => {
    const work = document.querySelector('.workpane[data-work="chart"]');
    const empty = document.getElementById("ch-empty");
    const bodyOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const stat = document.getElementById("ch-stat-pill")?.textContent || "";
    const csvDisabled = document.getElementById("ch-export-csv")?.disabled;
    return {
      workVisible: Boolean(work && !work.hidden),
      emptyVisible: Boolean(empty && !empty.hidden),
      bodyOverflow,
      stat,
      csvDisabled,
    };
  });
  assert.equal(emptyCheck.workVisible, true, "chart workpane should be visible");
  assert.equal(emptyCheck.emptyVisible, true, "empty-state onboarding should be visible initially");
  assert.equal(emptyCheck.bodyOverflow, 0, "no horizontal overflow in empty state");
  assert.equal(emptyCheck.csvDisabled, true, "CSV export disabled when empty");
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

  // 真实鼠标拖选放大 + 双击复位缩放
  const overRect = await page.locator("#chart-box .u-over").boundingBox();
  assert.ok(overRect && overRect.width > 100, "uPlot overlay missing");
  await page.mouse.move(overRect.x + overRect.width * 0.25, overRect.y + overRect.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(overRect.x + overRect.width * 0.65, overRect.y + overRect.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__liveChart.getState().isZoomed), true, "drag zoom should lock zoom state");
  await page.mouse.dblclick(overRect.x + overRect.width * 0.5, overRect.y + overRect.height * 0.5);
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__liveChart.getState().isZoomed), false, "dblclick should reset zoom");

  // 3. 暂停、通道重命名、颜色修改、隐藏、横轴切换到相对时间、修改刷新间隔、导出 CSV/PNG、清空重置
  await page.click("#ch-pause");
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__liveChart.getState().paused), true, "chart should be paused");

  await page.fill("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name", "MCU温度");
  await page.dispatchEvent("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name", "change");
  await page.fill("#ch-ch-list .ch-ch-row:nth-child(1) .ch-color", "#ff3366");
  await page.dispatchEvent("#ch-ch-list .ch-ch-row:nth-child(1) .ch-color", "input");
  await page.click('#ch-ch-list .ch-ch-row:nth-child(2) input[type="checkbox"]');
  await page.selectOption("#ch-xaxis", "time");
  await page.fill("#ch-sample", "80");
  await page.dispatchEvent("#ch-sample", "change");
  await page.waitForTimeout(200);

  const editedState = await page.evaluate(() => window.__liveChart.getState());
  assert.equal(editedState.channels[0].label, "MCU温度");
  assert.equal(editedState.channels[0].color, "#ff3366");
  assert.equal(editedState.channels[1].hidden, true);
  assert.equal(editedState.xAxis, "time");
  assert.equal(editedState.sampleMs, 80);

  // 导出 CSV 与 PNG（验证 Tauri 保存链路无报错）
  await page.click("#ch-export-csv");
  await page.click("#ch-export-png");
  await page.waitForTimeout(180);
  const savedCount = await page.evaluate(() => window.__chartSavedFiles.length);
  assert.equal(savedCount, 2, "CSV and PNG export should both invoke save cleanly");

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
  await page.selectOption("#ch-source", slot2Conn);
  await page.waitForTimeout(220);

  const slot2Check = await page.evaluate(() => ({
    state: window.__liveChart.getState(),
    firstInputVal: document.querySelector("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name")?.value,
    secondChecked: document.querySelector('#ch-ch-list .ch-ch-row:nth-child(2) input[type="checkbox"]')?.checked,
  }));
  assert.equal(slot2Check.state.points, 2, "slot 2 should have its own 2 points");
  assert.equal(slot2Check.firstInputVal, "temp", "slot 2 channel input must NOT reuse slot 1 renamed label");
  assert.equal(slot2Check.secondChecked, true, "slot 2 hum channel must remain visible");

  // 切回 active（slot 1），确认 slot 1 原状毫发无损
  await page.selectOption("#ch-source", "active");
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

  // 窄屏（900x700）长文件名边界溢出检测
  await page.setViewportSize({ width: 900, height: 700 });
  await page.waitForTimeout(200);
  const narrowOverflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
  assert.equal(narrowOverflow, 0, "no horizontal overflow at 900x700 with long snapshot filename");
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-narrow-900.png") });
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.waitForTimeout(180);
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-history-sync-dark.png") });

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
