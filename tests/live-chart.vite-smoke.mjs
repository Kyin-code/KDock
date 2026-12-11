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

  await page.addInitScript(() => {
    localStorage.setItem("kdock_lang", "zh");
    const callbacks = new Map();
    let seq = 1;
    window.__TAURI_INTERNALS__ = {
      transformCallback(fn) {
        const id = seq++;
        callbacks.set(id, fn);
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      invoke(cmd) {
        if (cmd.startsWith("plugin:event|")) return Promise.resolve(seq++);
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

  // 展开高级工具并切换到实时图表页
  await page.evaluate(() => {
    const advBtn = document.querySelector("#nav-adv-toggle, .navadv-toggle, [data-adv-toggle]");
    if (advBtn) advBtn.click();
    const chartNav = document.querySelector('.navitem[data-tab="chart"]');
    if (chartNav) chartNav.click();
  });
  await page.waitForFunction(() => Boolean(window.__liveChart && document.getElementById("ch-empty")), { timeout: 15_000 });
  await page.waitForTimeout(250);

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

  // 2. 启动演示波形 -> 验证 uPlot 渲染与多通道卡片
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

  // 3. 暂停、通道重命名、通道隐藏、横轴切换到相对时间、修改刷新间隔、清空重置
  await page.click("#ch-pause");
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__liveChart.getState().paused), true, "chart should be paused");

  await page.fill("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name", "MCU温度");
  await page.dispatchEvent("#ch-ch-list .ch-ch-row:nth-child(1) .ch-name", "change");
  await page.click('#ch-ch-list .ch-ch-row:nth-child(2) input[type="checkbox"]');
  await page.selectOption("#ch-xaxis", "time");
  await page.fill("#ch-sample", "80");
  await page.dispatchEvent("#ch-sample", "change");
  await page.waitForTimeout(180);

  const editedState = await page.evaluate(() => window.__liveChart.getState());
  assert.equal(editedState.channels[0].label, "MCU温度");
  assert.equal(editedState.channels[1].hidden, true);
  assert.equal(editedState.xAxis, "time");
  assert.equal(editedState.sampleMs, 80);

  // 清空并恢复继续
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

  // 4. 分片串口数据包（半行缓冲 + key=val 单位 + JSON + 启动噪声跳过提示 + 跨槽位隔离）
  await page.evaluate(() => {
    window.__liveChart.feed(1, "build=Dec  8 2026 17:35:46\r\n");
    window.__liveChart.feed(1, "[17:40:42.100] [I/adc] temp=24.");
    window.__liveChart.feed(1, "5°C, hum=55.2%\r\n");
    window.__liveChart.feed(1, '{"temp": 25.8, "hum": 54.0}\r\n');
    window.__liveChart.feed(1, "temp=26.4C hum=53.1%\n");
    window.__liveChart.feed(1, "temp=27.0C hum=52.5%\n");
    // 另一路串口（slot 2）同时有流量，绝不能串进 slot 1！
    window.__liveChart.feed(2, "motor_rpm=3200, torque=1.8\r\n");
  });
  await page.waitForTimeout(240);
  const feedCheck = await page.evaluate(() => ({
    state: window.__liveChart.getState(),
    ignoredText: document.getElementById("ch-ignored-badge")?.textContent,
    ignoredHidden: document.getElementById("ch-ignored-badge")?.hidden,
  }));
  assert.equal(feedCheck.state.points, 4, "should parse 4 valid telemetry lines across fragmented chunks");
  assert.equal(feedCheck.state.ignoredLines, 1, "should count 1 ignored boot log line");
  assert.deepEqual(feedCheck.state.channels.map((c) => c.key), ["temp", "hum"], "slot 2 data must never leak into slot 1");
  assert.equal(feedCheck.ignoredHidden, false, "should display ignored lines badge");

  // 5. 直接导入本地 CSV 数据文件 -> 锁定文件边界（实时串口包不混入），点「返回实时流」恢复原 slot 1 数据
  const fileCheck = await page.evaluate(() => {
    const res = window.__liveChart.importDataText(
      "time_s,vbus,ibus\r\n0.0,12.1,0.45\r\n0.5,12.0,0.52\r\n1.0,11.9,0.61\r\n",
      "power_log.csv",
    );
    // 导入文件期间串口仍发包，不能混入文件图！
    window.__liveChart.feed(1, "temp=99.9, hum=1.1\r\n");
    const st = window.__liveChart.getState();
    return {
      res,
      kind: st.datasetKind,
      locked: st.datasetLocked,
      label: st.datasetLabel,
      points: st.points,
      channels: st.channels.map((c) => c.key),
      badgeVisible: !document.getElementById("ch-mode-badge")?.hidden,
      backVisible: !document.getElementById("ch-back-live")?.hidden,
    };
  });
  assert.equal(fileCheck.res.ok, true);
  assert.equal(fileCheck.kind, "file");
  assert.equal(fileCheck.locked, true);
  assert.equal(fileCheck.label, "power_log.csv");
  assert.equal(fileCheck.points, 3);
  assert.deepEqual(fileCheck.channels, ["vbus", "ibus"]);
  assert.equal(fileCheck.badgeVisible, true, "snapshot mode badge should be visible");
  assert.equal(fileCheck.backVisible, true, "Back to Live button should be visible");

  // 切回实时流：slot 1 独立仓库应仍在（且后台收到了刚才的 1 条 temp=99.9 -> 共 5 点）
  await page.click("#ch-back-live");
  await page.waitForTimeout(160);
  const backLiveCheck = await page.evaluate(() => window.__liveChart.getState());
  assert.equal(backLiveCheck.datasetKind, "live");
  assert.equal(backLiveCheck.points, 5, "slot 1 live store should have stayed intact while viewing file");
  assert.deepEqual(backLiveCheck.channels.map((c) => c.key), ["temp", "hum"]);

  // 6. 传输页加载历史会话自动同步 -> 锁定历史边界，屏蔽实时串口与 TX 行
  const histCheck = await page.evaluate(() => {
    const syncRes = window.__liveChart.syncSessionHistory({
      slotId: 1,
      path: "D:\\logs\\motor_run_2026.jsonl",
      entries: [
        { ts_ms: 1000, dir: "TX", text: "rpm=99999\r\n" },
        { ts_ms: 1100, dir: "RX", text: "rpm=1200, curr=0.82A\r\n" },
        { ts_ms: 1350, dir: "RX", text: "rpm=1450, curr=0.95A\r\n" },
        { ts_ms: 1600, dir: "RX", text: "rpm=1500, curr=0.91A\r\n" },
      ],
    });
    // 历史回放边界锁定时，同槽实时串口包与其它槽串口包都必须被拦截！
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
  assert.equal(histCheck.label, "motor_run_2026.jsonl");
  assert.equal(histCheck.points, 3, "history snapshot must ignore TX and reject live packets");
  assert.deepEqual(histCheck.channels, ["rpm", "curr"]);
  assert.match(histCheck.badgeText, /motor_run_2026\.jsonl/);
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-history-sync-dark.png") });

  // 7. 浅色主题 + 英文模式校验（零中文残留 + 零溢出）
  await page.evaluate(() => {
    document.documentElement.removeAttribute("data-palette");
    document.documentElement.dataset.theme = "light";
    document.documentElement.dataset.mode = "light";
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
  assert.equal(enCheck.bodyOverflow, 0, "no overflow in English light theme");
  if (shotDir) await page.screenshot({ path: resolve(shotDir, "chart-feed-light-en.png") });

  assert.deepEqual(errors, [], `page errors:\n${errors.join("\n")}`);
  console.log(JSON.stringify({ ok: true, emptyCheck, demoCheck, feedCheck, fileCheck, histCheck, enCheck }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
