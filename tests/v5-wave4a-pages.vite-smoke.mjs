import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";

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

let browser;
try {
  await server.listen();
  const { port } = server.httpServer.address();
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await mockDesktop(page, { mode: "light", preset: "paper", glass: false });

  // Inject rich controllable mocks for ADB (Device Explorer / slow-A fast-B / delete / apk),
  // Env (install failure / concurrent lock / category chips), and Agent Talk (Track 3B summary + workState + TTL).
  await page.addInitScript(() => {
    localStorage.setItem("kdock_env_skip", "1");
    const internals = window.__TAURI_INTERNALS__;
    const origInvoke = internals.invoke.bind(internals);

    window.__w4a = {
      adbDeletes: [],
      adbInstalls: [],
      adbUninstalls: [],
      adbPkgListCalls: 0,
      adbSlowResolverA: null,
      adbSlowModeA: false,
      adbEmptyDevices: false,
      envInstallCalls: [],
      envInstallShouldFail: false,
      envInstallHold: false,
      envInstallResolver: null,
      envScanHold: false,
      envScanResolvers: [],
      envCh340Installed: false,
      envAnalyzerInstalled: true,
      envOpenocdInstalled: false,
      envProgressCb: null,
      clipboardText: "",
      clockOffsetMs: 0,
      talkRoom: {
        roomId: "room-w4a",
        topic: "Wave 4A Collaboration",
        project: "D:/Demo/KDock",
        revision: 1,
        last: 1,
        members: [
          { id: 1, name: "Host", kind: "host", online: true },
          { id: 2, name: "FrontCat", kind: "agent", online: true, direct: true, tasks: true, workState: "working", status: "working", leaseCount: 1, leasePaths: ["src/main.js"] },
          { id: 3, name: "BackDragon", kind: "agent", online: true, direct: true, tasks: true, workState: "blocked", status: "blocked", blockedReason: "grant", lastTaskId: 12, lastTaskStatus: "blocked", lastTaskBrief: "Need write grant" },
          { id: 4, name: "TestFish", kind: "agent", online: true, direct: true, tasks: true, workState: "done", status: "idle", lastTaskId: 11, lastTaskStatus: "done", lastTaskBrief: "QA verified" },
        ],
        jobs: [
          { id: 11, owner: 4, name: "TestFish", status: "done", brief: "QA verified" },
          { id: 12, owner: 3, name: "BackDragon", status: "blocked", brief: "Need write grant" },
          { id: 13, owner: 2, name: "FrontCat", status: "working", brief: "Build Wave 4A UI" },
        ],
        leases: [
          { path: "src/main.js", owner: 2, ownerName: "FrontCat", remainingSeconds: 30 },
        ],
        summary: {
          working: 1, blocked: 1, done: 1, idle: 0, offline: 0,
          activeTasks: 1, blockedTasks: 1, activeLeases: 1,
          blockedMemberIds: [3], blockedJobIds: [12],
        },
        messages: [
          { id: 1, author: 1, name: "Host", kind: "host", text: "Start Wave 4A", time: Date.now() },
        ],
        errors: [],
        groups: [],
        authorizations: [],
      },
      staleSnapshotInject: null,
    };

    const origNow = Date.now;
    Date.now = () => origNow() + (window.__w4a.clockOffsetMs || 0);

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => { window.__w4a.clipboardText = String(text); },
      },
    });

    const adbTree = {
      "DEV-A": {
        "/sdcard": [
          { name: "My Space Dir", path: "/sdcard/My Space Dir", type: "dir", size: 0, mtime: 1700000000 },
          { name: "hello world.txt", path: "/sdcard/hello world.txt", type: "file", size: 2048, mtime: 1700000100 },
          { name: "app release.apk", path: "/sdcard/app release.apk", type: "file", size: 4200000, mtime: 1700000200 },
        ],
        "/sdcard/My Space Dir": [
          { name: "nested log.txt", path: "/sdcard/My Space Dir/nested log.txt", type: "file", size: 512, mtime: 1700000300 },
        ],
      },
      "DEV-B": {
        "/sdcard": [
          { name: "device-b-only.bin", path: "/sdcard/device-b-only.bin", type: "file", size: 1024, mtime: 1700000400 },
        ],
      },
    };

    internals.invoke = async (cmd, args = {}) => {
      if (cmd === "adb_status") {
        return { ok: true, path: "C:/adb/adb.exe", version: "35.0.0", scrcpy: "C:/adb/scrcpy.exe" };
      }
      if (cmd === "adb_devices") {
        if (window.__w4a.adbEmptyDevices) return [];
        return [
          { serial: "DEV-A", model: "Pixel_A", state: "device" },
          { serial: "DEV-B", model: "Pixel_B", state: "device" },
        ];
      }
      if (cmd === "adb_mdns") return { raw: "", services: [] };
      if (cmd === "adb_file_list") {
        const serial = args.serial;
        const path = args.path || "/sdcard";
        if (serial === "DEV-A" && window.__w4a.adbSlowModeA) {
          return new Promise((resolve) => {
            window.__w4a.adbSlowResolverA = () => resolve(structuredClone(adbTree["DEV-A"][path] || []));
          });
        }
        return structuredClone(adbTree[serial]?.[path] || []);
      }
      if (cmd === "adb_file_delete") {
        window.__w4a.adbDeletes.push(structuredClone(args));
        const list = adbTree[args.serial]?.["/sdcard"];
        if (list) {
          const idx = list.findIndex((e) => e.path === args.path);
          if (idx >= 0) list.splice(idx, 1);
        }
        return null;
      }
      if (cmd === "adb_file_mkdir") {
        const dir = args.path.replace(/\/[^/]+$/, "") || "/";
        const name = args.path.split("/").pop();
        adbTree[args.serial] ??= {};
        adbTree[args.serial][dir] ??= [];
        adbTree[args.serial][dir].push({ name, path: args.path, type: "dir", size: 0, mtime: 1700000500 });
        return null;
      }
      if (cmd === "plugin:event|listen") {
        if (args.event === "env://progress") {
          window.__w4a.envProgressCb = args.handler;
        }
        return origInvoke(cmd, args);
      }
      if (cmd === "adb_packages") {
        window.__w4a.adbPkgListCalls += 1;
        return args.serial === "DEV-A"
          ? ["com.demo.alpha", "com.demo.beta"]
          : ["com.demo.alpha", "com.other.deviceb"];
      }
      if (cmd === "adb_uninstall") {
        window.__w4a.adbUninstalls.push(structuredClone(args));
        return { code: 0, text: "Success" };
      }
      if (cmd === "adb_shell") {
        window.__w4a.adbInstalls.push(structuredClone(args));
        return { code: 0, stdout: "Success", stderr: "" };
      }
      if (cmd === "env_scan") {
        const makeScanPayload = () => ({
          items: [
            { id: "ch340", name: "CH340 串口驱动", kind: "串口驱动", required: true, installed: window.__w4a.envCh340Installed, autoInstall: true, desc: "USB 转串口" },
            { id: "cp210x", name: "CP210x 驱动", kind: "串口驱动", required: false, installed: true, autoInstall: true, version: "11.3", desc: "Silicon Labs" },
            { id: "adb", name: "Android Platform Tools", kind: "安卓工具", required: false, installed: true, autoInstall: true, version: "35.0", desc: "ADB 调试" },
            { id: "openocd", name: "OpenOCD", kind: "烧录调试", required: false, installed: window.__w4a.envOpenocdInstalled, autoInstall: true, desc: "片上调试器" },
            { id: "stlink", name: "ST-Link 驱动", kind: "烧录调试", required: false, installed: true, autoInstall: true, version: "2.1", desc: "STM32 烧录" },
            { id: "usbpcap", name: "USBPcap", kind: "USB 抓包", required: false, installed: false, autoInstall: true, desc: "USB 抓包驱动" },
            { id: "python", name: "Python 工具链", kind: "脚本运行时", required: false, installed: true, autoInstall: true, version: "3.13", desc: "脚本运行" },
            { id: "git", name: "Git", kind: "版本控制", required: false, installed: true, autoInstall: true, version: "2.45", desc: "版本管理工具" },
          ],
          missingRequired: window.__w4a.envCh340Installed ? [] : ["ch340"],
          outdated: [],
        });
        if (window.__w4a.envScanHold) {
          return new Promise((resolve) => {
            window.__w4a.envScanResolvers.push(() => resolve(makeScanPayload()));
          });
        }
        return makeScanPayload();
      }
      if (cmd === "runtime_analyzer_status") {
        return { installed: window.__w4a.envAnalyzerInstalled, path: window.__w4a.envAnalyzerInstalled ? "D:/KDock/analyzer/python.exe" : "" };
      }
      if (cmd === "runtime_prepare") {
        return { message: "prepare command finished" };
      }
      if (cmd === "env_install") {
        window.__w4a.envInstallCalls.push(args.id);
        if (window.__w4a.envInstallHold) {
          return new Promise((resolve, reject) => {
            window.__w4a.envInstallResolver = (ok) => (ok ? resolve("installed ok") : reject(new Error("simulated network error")));
          });
        }
        if (window.__w4a.envInstallShouldFail) {
          throw new Error("simulated install failure");
        }
        return "installed ok";
      }
      if (cmd === "agent_talk") {
        const req = args.request || {};
        const room = window.__w4a.talkRoom;
        if (req.op === "list") {
          return {
            rooms: [{ roomId: room.roomId, topic: room.topic, count: room.members.length, last: room.last, project: room.project, archived: false }],
            selected: room.roomId,
          };
        }
        if (req.op === "open" || req.op === "read") {
          if (window.__w4a.staleSnapshotInject) {
            const snap = window.__w4a.staleSnapshotInject;
            window.__w4a.staleSnapshotInject = null;
            return structuredClone(snap);
          }
          if (req.op === "read" && req.revision === room.revision) return { unchanged: true };
          return structuredClone({ ...room, historyBefore: 0 });
        }
        if (req.op === "cancelTask") {
          const j = room.jobs.find((x) => x.id === req.id);
          if (j) j.status = "cancelled";
          room.revision++;
          return structuredClone({ ...room, historyBefore: 0 });
        }
      }
      return origInvoke(cmd, args);
    };
  });

  await page.goto(`http://127.0.0.1:${port}/`, { timeout: 60000 });
  await page.waitForFunction(() => window.__xferTabs, undefined, { timeout: 30000 });

  const gotoTab = async (tab) => {
    await page.locator(`.navitem[data-tab="${tab}"]`).evaluate((el) => el.click());
    await page.waitForFunction((t) => document.documentElement.dataset.tab === t, tab);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  };

  // ══════════════════════════════════════════════════════════════
  // 1) REQ-13 Android ADB (A1-A5)
  // ══════════════════════════════════════════════════════════════
  await gotoTab("adb");
  await page.waitForSelector('#adb-dev option[value="DEV-A"]', { state: "attached" });
  await page.waitForSelector("#adb-bottom-dock .wb-dock-bar");

  // A1: Permanent right sidebar & #adb-quick removed; 4 top tabs unique; bottom dock toggles
  const a1 = await page.evaluate(() => ({
    paramVisible: getComputedStyle(document.querySelector(".split > .params")).display !== "none",
    hasAdbParam: !!document.querySelector('.parampane[data-param="adb"]'),
    hasQuickHeap: !!document.getElementById("adb-quick"),
    tabs: [...document.querySelectorAll(".adbtab")].map((b) => b.dataset.adbp),
    dockOpenInitial: !!document.querySelector("#adb-bottom-dock .wb-dock-body:not([hidden])"),
  }));
  assert.equal(a1.paramVisible, false, "ADB must hide permanent right sidebar");
  assert.equal(a1.hasAdbParam, false, "ADB .parampane must be removed");
  assert.equal(a1.hasQuickHeap, false, "ADB #adb-quick heap must be removed");
  assert.deepEqual(a1.tabs, ["connect", "mirror", "tools", "logs"]);
  assert.equal(a1.dockOpenInitial, false, "ADB bottom dock must start collapsed");

  // A2 + A3: Device Explorer tree, breadcrumbs, spaces preserved verbatim, context menu .apk vs .txt
  await page.click('.adbtab[data-adbp="tools"]');
  await page.waitForSelector('.adb-exp-row[data-path="/sdcard/My Space Dir"]');

  // Right-click .txt file: NO install-device-apk; Copy path preserves spaces verbatim
  await page.locator('.adb-exp-row[data-path="/sdcard/hello world.txt"]').click({ button: "right" });
  await page.waitForSelector("#adb-exp-menu:not([hidden])");
  const txtActions = await page.locator("#adb-exp-menu .adb-ctxmenu-item").evaluateAll((els) => els.map((e) => e.dataset.adbAction));
  assert.ok(!txtActions.includes("install-device-apk"), "A3: .txt must NOT show install APK action");
  assert.ok(txtActions.includes("pull-entry") && txtActions.includes("copy-path") && txtActions.includes("delete-entry"));
  await page.click('#adb-exp-menu [data-adb-action="copy-path"]');
  assert.equal(await page.evaluate(() => window.__w4a.clipboardText), "/sdcard/hello world.txt", "A2: Copy path must preserve spaces verbatim");

  // Right-click .apk file: MUST show install-device-apk
  await page.locator('.adb-exp-row[data-path="/sdcard/app release.apk"]').click({ button: "right" });
  await page.waitForSelector('#adb-exp-menu [data-adb-action="install-device-apk"]');
  await page.keyboard.press("Escape");

  // Double-click folder with spaces -> navigates & updates breadcrumbs
  await page.locator('.adb-exp-row[data-path="/sdcard/My Space Dir"]').dblclick();
  await page.waitForSelector('.adb-exp-row[data-path="/sdcard/My Space Dir/nested log.txt"]');
  const crumbsText = await page.locator("#adb-exp-crumbs .adb-crumb-btn").allTextContents();
  assert.deepEqual(crumbsText, ["/", "sdcard", "My Space Dir"]);
  // R2: Same-device refresh MUST preserve current path (/sdcard/My Space Dir), NOT reset to /sdcard!
  await page.evaluate(() => document.getElementById("adb-refresh").click());
  await page.waitForTimeout(80);
  await page.waitForSelector('.adb-exp-row[data-path="/sdcard/My Space Dir/nested log.txt"]');
  // Navigate back to /sdcard via breadcrumb
  await page.click('#adb-exp-crumbs .adb-crumb-btn[data-path="/sdcard"]');
  await page.waitForSelector('.adb-exp-row[data-path="/sdcard/hello world.txt"]');

  // A3 + R2: Installed packages list, right-click Uninstall, #adb-pkg cleared on device switch (even when DEV-B has same pkg!), and #adb-pkg-rm triggers refresh
  await page.click('.adb-subtab[data-adb-subtab="apps"]');
  await page.waitForSelector('.adb-pkg-row[data-pkg="com.demo.alpha"]');
  await page.locator('.adb-pkg-row[data-pkg="com.demo.alpha"]').click();
  assert.equal(await page.inputValue("#adb-pkg"), "com.demo.alpha");
  assert.equal(await page.isDisabled("#adb-pkg-rm"), false);
  // Switch from DEV-A to DEV-B (which also has com.demo.alpha!) -> MUST clear #adb-pkg & disable #adb-pkg-rm!
  await page.selectOption("#adb-dev", "DEV-B");
  await page.waitForSelector('.adb-pkg-row[data-pkg="com.other.deviceb"]');
  assert.equal(await page.inputValue("#adb-pkg"), "", "R2: Switching device must clear #adb-pkg");
  assert.equal(await page.isDisabled("#adb-pkg-rm"), true, "R2: Uninstall button must stay disabled until re-selected on DEV-B");
  // Switch back to DEV-A, select com.demo.beta, uninstall via #adb-pkg-rm -> must refresh package list!
  await page.selectOption("#adb-dev", "DEV-A");
  await page.waitForSelector('.adb-pkg-row[data-pkg="com.demo.beta"]');
  await page.locator('.adb-pkg-row[data-pkg="com.demo.beta"]').click();
  const callsBeforeRm = await page.evaluate(() => window.__w4a.adbPkgListCalls);
  await page.click("#adb-pkg-rm");
  await page.waitForSelector("#ag-dlg-ok:visible");
  await page.click("#ag-dlg-ok");
  await page.waitForSelector("#ag-dlg-ok:visible");
  await page.click("#ag-dlg-ok");
  await page.waitForFunction((n) => window.__w4a.adbPkgListCalls > n, callsBeforeRm);
  assert.equal(await page.inputValue("#adb-pkg"), "", "R2: Successful uninstall clears #adb-pkg");
  await page.locator('.adb-pkg-row[data-pkg="com.demo.alpha"]').click({ button: "right" });
  await page.waitForSelector('#adb-exp-menu [data-adb-action="uninstall-pkg"]');
  await page.keyboard.press("Escape");
  await page.click('.adb-subtab[data-adb-subtab="files"]');

  // A5: Open delete confirm dialog on DEV-A -> switch device to DEV-B -> click Confirm -> MUST NOT delete on DEV-B!
  await page.locator('.adb-exp-row[data-path="/sdcard/hello world.txt"]').click({ button: "right" });
  await page.click('#adb-exp-menu [data-adb-action="delete-entry"]');
  await page.waitForSelector("#ag-dlg-ok:visible");
  // Switch device while confirm dialog is open (e.g. USB hotplug / selection change)
  await page.evaluate(() => {
    const sel = document.getElementById("adb-dev");
    sel.value = "DEV-B";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.click("#ag-dlg-ok");
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.__w4a.adbDeletes.length), 0, "A5: Switching device during confirm must abort deletion");

  // A4: Slow DEV-A list + fast switch to DEV-B -> late DEV-A response MUST NOT overwrite DEV-B!
  await page.evaluate(() => { window.__w4a.adbSlowModeA = true; });
  await page.selectOption("#adb-dev", "DEV-A");
  await page.waitForFunction(() => typeof window.__w4a.adbSlowResolverA === "function");
  await page.selectOption("#adb-dev", "DEV-B");
  await page.waitForSelector('.adb-exp-row[data-path="/sdcard/device-b-only.bin"]');
  // Now resolve slow DEV-A list
  await page.evaluate(() => { window.__w4a.adbSlowResolverA(); window.__w4a.adbSlowModeA = false; });
  await page.waitForTimeout(80);
  const pathsAfterRace = await page.locator(".adb-exp-row").evaluateAll((els) => els.map((e) => e.dataset.path));
  assert.deepEqual(pathsAfterRace, ["/sdcard/device-b-only.bin"], "A4: Slow DEV-A response must not overwrite DEV-B file tree");

  // ══════════════════════════════════════════════════════════════
  // 2) REQ-10 Environment Setup (E1-E5)
  // ══════════════════════════════════════════════════════════════
  await gotoTab("env");
  await page.waitForSelector("#env-grid .envcard");
  await page.waitForSelector("#env-bottom-dock .wb-dock-bar");

  // E1: Permanent right sidebar hidden; dismissible first-run banner preserves .help-label & collapses to 0 height; tabs switch cleanly
  const e1Before = await page.evaluate(() => ({
    paramVisible: getComputedStyle(document.querySelector(".split > .params")).display !== "none",
    hasEnvParam: !!document.querySelector('.parampane[data-param="env"]'),
    bannerCount: document.querySelectorAll("#env-first-banner").length,
    bannerVisible: !document.getElementById("env-first-banner")?.hidden,
    bannerHelpLabelIntact: !!document.querySelector('#env-banner-text[data-help-topic="help-env-first"] .help-label')?.textContent?.trim(),
  }));
  assert.equal(e1Before.paramVisible, false, "Env must hide permanent right sidebar");
  assert.equal(e1Before.hasEnvParam, false, "Env .parampane must be removed");
  assert.equal(e1Before.bannerCount, 1);
  assert.equal(e1Before.bannerVisible, true);
  assert.equal(e1Before.bannerHelpLabelIntact, true, "R2: syncFirstBanner must preserve .help-label inside help-env-first");
  await page.click("#env-banner-close");
  const bannerHeightAfterClose = await page.evaluate(() => document.getElementById("env-first-banner").getBoundingClientRect().height);
  assert.equal(bannerHeightAfterClose, 0, "E1: Dismissed first-run banner must leave 0 height");

  // Switch top tabs 组件管理 / 分析器与检查
  await page.click('.env-tab[data-env-tab="analyzer"]');
  assert.equal(await page.locator("#env-view-analyzer").isVisible(), true);
  assert.equal(await page.locator("#env-view-components").isVisible(), false);
  await page.click('.env-tab[data-env-tab="components"]');
  assert.equal(await page.locator("#env-view-components").isVisible(), true);

  // E2: Category chips wrap cleanly on narrow viewport without trailing gray .seg slab
  await page.setViewportSize({ width: 900, height: 600 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const e2 = await page.evaluate(() => {
    const box = document.getElementById("env-kinds");
    const cs = getComputedStyle(box);
    return {
      isSeg: box.classList.contains("seg"),
      bg: cs.backgroundColor,
      chipCount: box.querySelectorAll(".env-chip").length,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(e2.isSeg, false, "E2: #env-kinds must not use .seg container");
  assert.match(e2.bg, /rgba\(0,\s*0,\s*0,\s*0\)|transparent/, "E2: #env-kinds wrapper background must be transparent");
  assert.ok(e2.chipCount >= 5);
  assert.ok(e2.overflow <= 2, `E2: narrow env overflow=${e2.overflow}`);
  await page.setViewportSize({ width: 1440, height: 900 });

  // E4: Failed install NEVER shows success; concurrent duplicate install is blocked
  await page.evaluate(() => { window.__w4a.envInstallHold = true; window.__w4a.envInstallCalls = []; });
  const firstInstallBtn = page.locator("#env-grid .envcard").first().locator("button").first();
  await firstInstallBtn.click();
  await page.waitForSelector("#env-term-status[data-status='running']");
  // Trigger second install click while first is running -> must be blocked (still 1 call)
  await page.locator("#env-grid .envcard").nth(3).locator("button").first().click();
  await page.waitForTimeout(60);
  assert.equal(await page.evaluate(() => window.__w4a.envInstallCalls.length), 1, "E4: Duplicate concurrent install must be blocked");

  // R3 CR #614-2: Two overlapping manual #env-scan clicks while install is running -> neither may leak into install task!
  await page.evaluate(() => { window.__w4a.envScanHold = true; window.__w4a.envScanResolvers = []; });
  await page.click("#env-scan");
  await page.click("#env-scan");
  await page.waitForFunction(() => window.__w4a.envScanResolvers.length >= 2);
  // Resolve first scan early (stale), then resolve second scan (ok) while install is STILL running!
  await page.evaluate(() => { window.__w4a.envScanResolvers.shift()(); });
  await page.waitForTimeout(40);
  await page.evaluate(() => { window.__w4a.envScanHold = false; while (window.__w4a.envScanResolvers.length) window.__w4a.envScanResolvers.shift()(); });
  await page.waitForTimeout(60);
  const installLogDuringConcurrentScan = await page.locator("#env-log").innerText();
  assert.ok(!installLogDuringConcurrentScan.includes("扫描完成") && !installLogDuringConcurrentScan.includes("开始扫描本机"), "R3 CR #614-2: overlapping scan must never leak into active install log");
  await page.click('#env-term-tasks [data-task-id="scan"]');
  const scanLogConcurrent = await page.locator("#env-log").innerText();
  assert.ok(scanLogConcurrent.includes("扫描完成"), "R3 CR #614-2: second overlapping scan completion must land in scan task");
  await page.click('#env-term-tasks [data-task-id="install:ch340"]');

  // Resolve first install as FAILURE -> terminal must show status="error", NEVER "ok"
  await page.evaluate(() => { window.__w4a.envInstallHold = false; window.__w4a.envInstallResolver(false); });
  await page.waitForSelector("#env-term-status[data-status='error']");

  // R2: Manual scan after failed install MUST NOT pollute failed task's log; goes to separate scan task!
  const failedLinesBeforeScan = await page.locator("#env-log").innerText();
  await page.click("#env-scan");
  await page.waitForTimeout(80);
  const failedLinesAfterScan = await page.locator("#env-log").innerText();
  assert.equal(failedLinesAfterScan, failedLinesBeforeScan, "R2: Manual scan must not pollute failed install task log");
  assert.ok(await page.locator('#env-term-tasks [data-task-id="scan"]').count() === 1, "R2: Manual scan must record in dedicated scan task");

  // R2 + R3 CR #614-1: Install IPC resolves OK, all required items ready, but optional openocd still NOT installed -> MUST end with status="error" (not "ok"!)
  await page.evaluate(() => {
    window.__w4a.envInstallShouldFail = false;
    window.__w4a.envCh340Installed = true;
    window.__w4a.envOpenocdInstalled = false;
  });
  await page.locator("#env-grid .envcard", { hasText: "OpenOCD" }).locator("button").first().click();
  await page.waitForSelector('#env-term-tasks [data-task-id="install:openocd"][data-status="error"]');
  assert.equal(await page.getAttribute("#env-term-status", "data-status"), "error", "R3: Optional component missing after rescan (even with all required ready) must be error");
  await page.evaluate(() => { window.__w4a.envCh340Installed = false; });

  // R2: Analyzer runtime_prepare resolves OK, but runtime_analyzer_status reports installed:false -> MUST end with status="error"!
  await page.evaluate(() => { window.__w4a.envAnalyzerInstalled = false; });
  await page.click('.env-tab[data-env-tab="analyzer"]');
  await page.click("#env-rt-prepare");
  await page.waitForSelector('#env-term-tasks [data-task-id="analyzer:prepare"][data-status="error"]');
  await page.evaluate(() => { window.__w4a.envAnalyzerInstalled = true; });
  await page.click('.env-tab[data-env-tab="components"]');

  // E3 (R2): Emit 1000 real env://progress events (not direct DOM write) -> internal scroll without expanding main area
  const envPaneHeightBefore = await page.evaluate(() => Math.round(document.querySelector('[data-work="env"]').getBoundingClientRect().height));
  await page.evaluate(() => {
    const cbId = window.__w4a.envProgressCb;
    for (let i = 1; i <= 1000; i++) {
      window.__TAURI_INTERNALS__.runCallback(cbId, {
        event: "env://progress",
        payload: { pct: Math.min(99, Math.floor(i / 10)), text: `progress stream line ${i}` },
      });
    }
  });
  await page.click('#env-term-tasks [data-task-id="system"]');
  const e3 = await page.evaluate(() => {
    const pane = document.querySelector('[data-work="env"]');
    const log = document.getElementById("env-log");
    return {
      paneHeight: Math.round(pane.getBoundingClientRect().height),
      logClientH: log.clientHeight,
      logScrollH: log.scrollHeight,
      hasLine1000: (log.textContent || "").includes("progress stream line 1000"),
    };
  });
  assert.equal(e3.hasLine1000, true, "E3: Real env://progress stream must deliver 1000 lines");
  assert.ok(Math.abs(e3.paneHeight - envPaneHeightBefore) <= 2, `E3: 1000-line output must not expand env pane (${envPaneHeightBefore} -> ${e3.paneHeight})`);
  assert.ok(e3.logScrollH > e3.logClientH * 3, "E3: #env-log must scroll internally");

  // E5: Rapid category switching displays final selected category
  await page.locator('#env-kinds .env-chip', { hasText: "串口驱动" }).click();
  await page.locator('#env-kinds .env-chip', { hasText: "烧录调试" }).click();
  const e5Kinds = await page.locator("#env-grid .envcard .kbadge.kind").allTextContents();
  assert.ok(e5Kinds.length > 0 && e5Kinds.every((k) => k === "烧录调试"), `E5: Unexpected kinds ${JSON.stringify(e5Kinds)}`);

  // ══════════════════════════════════════════════════════════════
  // 3) REQ-16 Sequence / Workflow Orchestration (F1-F5)
  // ══════════════════════════════════════════════════════════════
  await page.evaluate(() => {
    localStorage.setItem("kdock_seq_graph", JSON.stringify({
      nodes: [
        { id: "n1", type: "start", x: 60, y: 40 },
        { id: "n2", type: "step", conn: "main#1", payload: "STEP_A", wait: true, timeout: 1500, after: 50, x: 60, y: 180 },
        { id: "n3", type: "step", conn: "main#1", payload: "STEP_B", wait: true, timeout: 2500, after: 80, x: 300, y: 180 },
      ],
      edges: [{ from: "n1", port: "out", to: "n2" }],
    }));
    localStorage.removeItem("kdock_seq_dock_tab");
  });
  await page.reload();
  await page.waitForFunction(() => window.__xferTabs);
  await gotoTab("seq");
  await page.waitForSelector('#sq-logbox [data-dock-tab="logs"]');

  // F1: Default collapsed, expanding shows <= 1 panel, collapsing increases canvas height
  const hCollapsed = await page.evaluate(() => Math.round(document.getElementById("sq-canvas").getBoundingClientRect().height));
  await page.click('#sq-logbox [data-dock-tab="logs"]');
  const f1Open = await page.evaluate(() => ({
    openPanels: document.querySelectorAll('#sq-logbox .wb-dock-panel:not([hidden])').length,
    canvasH: Math.round(document.getElementById("sq-canvas").getBoundingClientRect().height),
  }));
  assert.equal(f1Open.openPanels, 1, "F1: At most 1 bottom dock panel open");
  assert.ok(hCollapsed > f1Open.canvasH + 60, `F1: Collapsing dock must increase canvas height (${hCollapsed} vs ${f1Open.canvasH})`);
  // Collapse again
  await page.click('#sq-logbox [data-dock-tab="logs"]');
  const hReCollapsed = await page.evaluate(() => Math.round(document.getElementById("sq-canvas").getBoundingClientRect().height));
  assert.ok(hReCollapsed > f1Open.canvasH + 60, "F1: Re-collapsing dock restores larger canvas height");

  // F2: Right sidebar has ONLY Selected Node Inspector; timeout & delay sit side-by-side in 2 columns
  await page.locator('.seqnode[data-id="n2"]').click();
  await page.waitForSelector('#sq-node-cfg[data-node-id="n2"]');
  const f2 = await page.evaluate(() => {
    const param = document.querySelector('.parampane[data-param="seq"]');
    const tInput = document.querySelector('#sq-node-cfg input[data-field="timeout"]');
    const aInput = document.querySelector('#sq-node-cfg input[data-field="after"]');
    const tRect = tInput?.getBoundingClientRect();
    const aRect = aInput?.getBoundingClientRect();
    return {
      hasLimitInRight: !!param.querySelector("#sq-limit-enabled"),
      hasConnsInRight: !!param.querySelector("#sq-conns"),
      hasFileInRight: !!param.querySelector("#sq-load"),
      twoColAligned: !!tRect && !!aRect && Math.abs(tRect.top - aRect.top) <= 2 && tRect.left < aRect.left,
    };
  });
  assert.equal(f2.hasLimitInRight, false, "F2: Right sidebar must not contain run limits");
  assert.equal(f2.hasConnsInRight, false, "F2: Right sidebar must not contain connections");
  assert.equal(f2.hasFileInRight, false, "F2: Right sidebar must not contain workflow files");
  assert.equal(f2.twoColAligned, true, "F2: Timeout and delay must sit side-by-side in 2 columns");

  // F4: Same-name different-ID nodes n2 & n3 do not cross-write on stale input
  await page.evaluate(() => {
    const staleInput = document.querySelector('#sq-node-cfg input[data-field="payload"]');
    window.__staleN2Input = staleInput;
  });
  await page.locator('.seqnode[data-id="n3"]').click();
  await page.waitForSelector('#sq-node-cfg[data-node-id="n3"]');
  await page.evaluate(() => {
    window.__staleN2Input.value = "STALE_CORRUPT";
    window.__staleN2Input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const f4ValN3 = await page.locator('#sq-node-cfg input[data-field="payload"]').inputValue();
  assert.equal(f4ValN3, "STEP_B", "F4: Stale n2 input event must not overwrite n3");
  await page.locator('.seqnode[data-id="n2"]').click();
  assert.equal(await page.locator('#sq-node-cfg input[data-field="payload"]').inputValue(), "STEP_A", "F4: Stale detached n2 input must not mutate n2 while n3 was selected");

  // F3: Deleting active node leaves clean empty state with zero stale inputs/badge
  await page.click('#sq-node-cfg button.danger');
  const f3 = await page.evaluate(() => ({
    inputs: document.querySelectorAll("#sq-node-cfg input, #sq-node-cfg select").length,
    badgeHidden: document.getElementById("sq-node-badge")?.hidden,
    nodeIdAttr: document.getElementById("sq-node-cfg")?.dataset.nodeId || "",
  }));
  assert.equal(f3.inputs, 0, "F3: Deleting node must leave 0 stale inspector inputs");
  assert.equal(f3.badgeHidden, true, "F3: Deleting node must hide badge");
  assert.equal(f3.nodeIdAttr, "", "F3: Deleting node must clear data-node-id");

  // F5: Repeating tab switches 5x must never duplicate run log lines
  for (let i = 0; i < 5; i++) {
    await gotoTab("env");
    await gotoTab("seq");
    await page.click('#sq-logbox [data-dock-tab="conns"]');
    await page.click('#sq-logbox [data-dock-tab="plans"]');
    await page.click('#sq-logbox [data-dock-tab="logs"]');
  }
  await page.click("#sq-clear-log");
  await page.evaluate(() => {
    localStorage.setItem("kdock_seq_graph", JSON.stringify({
      nodes: [
        { id: "n1", type: "start", x: 60, y: 40 },
        { id: "n2", type: "delay", ms: 5, x: 260, y: 40 },
        { id: "n3", type: "end", x: 460, y: 40 },
      ],
      edges: [
        { from: "n1", port: "out", to: "n2" },
        { from: "n2", port: "out", to: "n3" },
      ],
    }));
  });
  await page.reload();
  await page.waitForFunction(() => window.__xferTabs);
  await gotoTab("seq");
  for (let i = 0; i < 5; i++) {
    await gotoTab("adb");
    await gotoTab("seq");
  }
  if (await page.locator("#sq-clear-log").isHidden()) {
    await page.click('#sq-logbox [data-dock-tab="logs"]');
  }
  await page.click("#sq-clear-log");
  await page.click("#sq-run");
  await page.waitForFunction(() => document.getElementById("sq-log")?.innerText.includes("正常结束"));
  const finishCount = await page.evaluate(() => (document.getElementById("sq-log").innerText.match(/正常结束/g) || []).length);
  assert.equal(finishCount, 1, `F5: Single run after 5x tab switches must log finish exactly once, got ${finishCount}`);

  // ══════════════════════════════════════════════════════════════
  // 4) Agent Talk P1 #1 + #4 (T1-T3)
  // ══════════════════════════════════════════════════════════════
  await gotoTab("talk");
  await page.waitForSelector("#talk-summary-bar:visible");

  // T1: 4-state badges + header summary pill + blockedReason tooltip
  const t1 = await page.evaluate(() => {
    const blkEl = document.querySelector('#talk-list .talk-person[data-member-id="3"] .talk-status-badge');
    return {
      workingText: document.getElementById("talk-sum-working")?.textContent || "",
      blockedText: document.getElementById("talk-sum-blocked")?.textContent || "",
      locksText: document.getElementById("talk-sum-locks")?.textContent || "",
      doneBadgeCount: document.querySelectorAll('#talk-list .talk-status-badge[data-status="done"]').length,
      blockedTitle: blkEl?.dataset?.tip || blkEl?.title || "",
    };
  });
  assert.match(t1.workingText, /1/);
  assert.match(t1.blockedText, /1/);
  assert.match(t1.locksText, /1/);
  assert.equal(t1.doneBadgeCount, 1, "T1: Member with workState=done must render done badge");
  assert.match(t1.blockedTitle, /待写授权|Needs write grant/, "T1: Blocked badge tooltip must expose blockedReason");

  // T2: Clicking header "阻塞 1" highlights blocked member #3; after unblock -> done, disabled & never mis-jumps
  await page.click("#talk-sum-blocked");
  await page.waitForSelector('#talk-list .talk-person[data-member-id="3"].talk-person-highlight');
  await page.evaluate(() => {
    const r = window.__w4a.talkRoom;
    r.members[2].workState = "done";
    r.members[2].status = "idle";
    delete r.members[2].blockedReason;
    r.jobs[1].status = "done";
    r.summary = { ...r.summary, blocked: 0, done: 2, blockedTasks: 0, blockedMemberIds: [], blockedJobIds: [] };
    r.revision++;
  });
  await page.waitForFunction(() => document.getElementById("talk-sum-blocked")?.disabled === true);
  assert.match(await page.innerText("#talk-sum-blocked"), /0/);

  // T3: Right sidebar "任务与锁" tab -> in-place 1s TTL update (zero DOM rebuild) + TTL >= 0 + whole-snapshot stale guard
  await page.click('.talk-side-tab[data-side-tab="tasks"]');
  await page.waitForSelector("#talk-side-tasks:visible");
  await page.waitForSelector('#talk-side-leases-list .talk-lease-ttl');
  // Capture DOM node identity BEFORE 1s tick -> verify 1s tick updates TTL in-place without tearing down task/lease cards!
  await page.evaluate(() => {
    window.__w4aJobCardRef = document.querySelector('#talk-side-jobs-list .talk-side-card');
    window.__w4aLeaseCardRef = document.querySelector('#talk-side-leases-list .talk-side-card');
  });
  // Advance clock by 120s past the 30s TTL -> remaining TTL must clamp at 0s (never negative!) in-place
  await page.evaluate(() => { window.__w4a.clockOffsetMs = 120_000; });
  await page.waitForFunction(() => {
    const el = document.querySelector("#talk-side-leases-list .talk-lease-ttl");
    return el && Number(el.dataset.remaining) === 0;
  }, undefined, { timeout: 3000 });
  const inPlacePreserved = await page.evaluate(() => ({
    sameJobCard: document.querySelector('#talk-side-jobs-list .talk-side-card') === window.__w4aJobCardRef && window.__w4aJobCardRef.isConnected,
    sameLeaseCard: document.querySelector('#talk-side-leases-list .talk-side-card') === window.__w4aLeaseCardRef && window.__w4aLeaseCardRef.isConnected,
  }));
  assert.equal(inPlacePreserved.sameJobCard, true, "R2: 1s TTL ticker must NOT rebuild task queue cards");
  assert.equal(inPlacePreserved.sameLeaseCard, true, "R2: 1s TTL ticker must NOT rebuild lease cards");
  const ttlText = await page.innerText("#talk-side-leases-list .talk-lease-ttl");
  assert.doesNotMatch(ttlText, /-\d+/, `T3: Lease TTL must never go negative: ${ttlText}`);

  // Release lock + clear member leaseCount at rev N+2, then inject stale rev N snapshot ->
  // MUST NOT resurrect locks, member lock badge, blocked summary count, OR blocked job status!
  await page.evaluate(() => {
    const r = window.__w4a.talkRoom;
    const staleOld = structuredClone(r);
    staleOld.members[2].workState = "blocked";
    staleOld.members[2].status = "blocked";
    staleOld.members[2].blockedReason = "grant";
    staleOld.jobs[1].status = "blocked";
    staleOld.summary.blocked = 1;
    staleOld.summary.blockedMemberIds = [3];
    staleOld.summary.blockedJobIds = [12];
    r.leases = [];
    r.members[1].leaseCount = 0;
    r.members[1].leasePaths = [];
    r.summary.activeLeases = 0;
    r.revision += 2;
    window.__w4a.pendingStale = staleOld;
  });
  await page.waitForFunction(() => document.querySelectorAll("#talk-side-leases-list .talk-lease-path").length === 0);
  await page.evaluate(() => {
    window.__w4a.staleSnapshotInject = window.__w4a.pendingStale;
  });
  await page.waitForTimeout(1400);
  const afterStale = await page.evaluate(() => ({
    leaseCards: document.querySelectorAll("#talk-side-leases-list .talk-lease-path").length,
    memberLockBadges: document.querySelectorAll("#talk-list .talk-lock-badge").length,
    blockedDisabled: document.getElementById("talk-sum-blocked")?.disabled === true,
    job12Status: document.querySelector('#talk-side-jobs-list .talk-side-card[data-job-id="12"]')?.dataset.jobStatus || "",
  }));
  assert.equal(afterStale.leaseCards, 0, "T3: Stale snapshot must never resurrect released write locks");
  assert.equal(afterStale.memberLockBadges, 0, "R2: Stale snapshot must never resurrect member lock badges");
  assert.equal(afterStale.blockedDisabled, true, "R2: Stale snapshot must never revert unblocked summary count");
  assert.equal(afterStale.job12Status, "done", "R2: Stale snapshot must never revert done task back to blocked");

  // ══════════════════════════════════════════════════════════════
  // 4.5) R2 Contrast Matrix (>= 4.5 on Paper light & Nord dark) + Runtime ZH->EN switch
  // ══════════════════════════════════════════════════════════════
  const measureContrast = (sel) => page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const toRgb = (css) => {
      const c = document.createElement("canvas"); c.width = c.height = 1;
      const ctx = c.getContext("2d"); ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (fg, bg) => [fg[0] * fg[3] + bg[0] * (1 - fg[3]), fg[1] * fg[3] + bg[1] * (1 - fg[3]), fg[2] * fg[3] + bg[2] * (1 - fg[3]), 1];
    const resolveBg = (node) => {
      const layers = []; let cur = node;
      while (cur && cur.nodeType === 1) {
        const col = toRgb(getComputedStyle(cur).backgroundColor);
        if (col[3] > 0.001) layers.push(col);
        cur = cur.parentElement;
      }
      const rootCol = toRgb(getComputedStyle(document.documentElement).backgroundColor);
      let acc = rootCol[3] > 0.5 ? [rootCol[0], rootCol[1], rootCol[2], 1] : [255, 255, 255, 1];
      for (let i = layers.length - 1; i >= 0; i--) acc = over(layers[i], acc);
      return acc;
    };
    const lum = ([r, g, b]) => {
      const s = [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); });
      return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
    };
    const bg = resolveBg(el);
    const fg = over(toRgb(getComputedStyle(el).color), bg);
    const l1 = lum(fg), l2 = lum(bg);
    return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
  }, sel);

  for (const pal of [
    { name: "paper", attrs: { "data-theme": "light", "data-resolved-theme": "light", "data-preset": "paper", "data-glass": "0" } },
    { name: "nord", attrs: { "data-theme": "dark", "data-resolved-theme": "dark", "data-preset": "nord", "data-glass": "0" } },
    { name: "summer", attrs: { "data-theme": "light", "data-resolved-theme": "light", "data-preset": "paper", "data-glass": "1", "data-scene": "summer" } },
    { name: "whale", attrs: { "data-theme": "dark", "data-resolved-theme": "dark", "data-preset": "nord", "data-glass": "1", "data-scene": "whale" } },
  ]) {
    await page.evaluate((a) => {
      const r = document.documentElement;
      if (!("data-scene" in a)) r.removeAttribute("data-scene");
      for (const [k, v] of Object.entries(a)) r.setAttribute(k, v);
    }, pal.attrs);
    await gotoTab("adb");
    await page.click('.adbtab[data-adbp="tools"]');
    const adbTabCr = await measureContrast('.adbtab:not(.active)');
    const adbSubCr = await measureContrast('.adb-subtab:not(.active)');
    assert.ok(adbTabCr >= 4.5, `[${pal.name}] .adbtab inactive contrast ${adbTabCr} < 4.5`);
    assert.ok(adbSubCr >= 4.5, `[${pal.name}] .adb-subtab inactive contrast ${adbSubCr} < 4.5`);
    await gotoTab("env");
    const envTabCr = await measureContrast('.env-tab:not(.active)');
    assert.ok(envTabCr >= 4.5, `[${pal.name}] .env-tab inactive contrast ${envTabCr} < 4.5`);
    await gotoTab("seq");
    await page.locator('.seqnode[data-id="n1"]').click();
    await page.waitForSelector("#sq-node-badge:visible");
    const seqBadgeCr = await measureContrast("#sq-node-badge");
    assert.ok(seqBadgeCr >= 4.5, `[${pal.name}] #sq-node-badge contrast ${seqBadgeCr} < 4.5`);
  }

  // Runtime ZH -> EN switch refreshes lazy dock tab labels cleanly
  await page.evaluate(() => document.getElementById("set-lang-en")?.click());
  await page.waitForFunction(() => document.documentElement.dataset.lang === "en");
  await gotoTab("seq");
  const seqDockLabelsEn = await page.locator("#sq-logbox .wb-dock-tab").allTextContents();
  assert.ok(!seqDockLabelsEn.some((s) => /[\u4e00-\u9fff]/.test(s)), `R2: Seq dock tabs untranslated in EN: ${JSON.stringify(seqDockLabelsEn)}`);
  await gotoTab("env");
  const envDockLabelsEn = await page.locator("#env-bottom-dock .wb-dock-tab").allTextContents();
  assert.ok(!envDockLabelsEn.some((s) => /[\u4e00-\u9fff]/.test(s)), `R2: Env dock tabs untranslated in EN: ${JSON.stringify(envDockLabelsEn)}`);
  await gotoTab("adb");
  const adbDockLabelsEn = await page.locator("#adb-bottom-dock .wb-dock-tab").allTextContents();
  assert.ok(!adbDockLabelsEn.some((s) => /[\u4e00-\u9fff]/.test(s)), `R2: ADB dock tabs untranslated in EN: ${JSON.stringify(adbDockLabelsEn)}`);

  // R3 QA2 #615: English ADB non-empty & empty device summary at 1440x900 & 1366x768 -> zero Chinese, zero clipping, full tooltip
  for (const [w, h] of [[1440, 900], [1366, 768]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const nonEmptyEn = await page.evaluate(() => {
      const st = document.getElementById("adb-state");
      const sm = document.getElementById("adb-side-summary");
      return {
        stateText: st?.textContent?.trim() || "",
        sumText: sm?.textContent?.trim() || "",
        sumTip: sm?.dataset?.tip || sm?.getAttribute("title") || "",
        stateClipped: st ? st.scrollWidth > st.clientWidth + 1 : false,
        sumClipped: sm ? sm.scrollWidth > sm.clientWidth + 1 : false,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    assert.equal(nonEmptyEn.stateText, "ADB connected", `R3 @ ${w}x${h}: unexpected EN #adb-state`);
    assert.equal(nonEmptyEn.sumText, "2 devices (2 ready)", `R3 @ ${w}x${h}: unexpected EN #adb-side-summary: ${nonEmptyEn.sumText}`);
    assert.doesNotMatch(nonEmptyEn.sumText, /[\u4e00-\u9fff]/, `R3 @ ${w}x${h}: Chinese residue in EN #adb-side-summary`);
    assert.ok(nonEmptyEn.sumTip.length > 0 && !/[\u4e00-\u9fff]/.test(nonEmptyEn.sumTip), `R3 @ ${w}x${h}: missing/untranslated EN tooltip`);
    assert.equal(nonEmptyEn.stateClipped, false, `R3 @ ${w}x${h}: #adb-state clipped in EN`);
    assert.equal(nonEmptyEn.sumClipped, false, `R3 @ ${w}x${h}: #adb-side-summary clipped in EN`);
    assert.ok(nonEmptyEn.overflowX <= 2, `R3 @ ${w}x${h}: EN ADB horizontal overflow ${nonEmptyEn.overflowX}`);
  }
  await page.evaluate(() => { window.__w4a.adbEmptyDevices = true; });
  await page.evaluate(() => document.getElementById("adb-refresh")?.click());
  await page.waitForFunction(() => (document.getElementById("adb-side-summary")?.textContent || "").includes("No devices"));
  for (const [w, h] of [[1440, 900], [1366, 768]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const emptyEn = await page.evaluate(() => {
      const sm = document.getElementById("adb-side-summary");
      return {
        sumText: sm?.textContent?.trim() || "",
        sumTip: sm?.dataset?.tip || sm?.getAttribute("title") || "",
        sumClipped: sm ? sm.scrollWidth > sm.clientWidth + 1 : false,
      };
    });
    assert.doesNotMatch(emptyEn.sumText, /[\u4e00-\u9fff]/);
    assert.ok(emptyEn.sumTip.includes("USB debugging"));
    assert.equal(emptyEn.sumClipped, false, `R3 @ ${w}x${h}: empty EN #adb-side-summary clipped: ${emptyEn.sumText}`);
  }
  await page.evaluate(() => { window.__w4a.adbEmptyDevices = false; });
  await page.evaluate(() => document.getElementById("adb-refresh")?.click());
  await page.waitForFunction(() => (document.getElementById("adb-side-summary")?.textContent || "").includes("2 devices"));

  await page.evaluate(() => document.getElementById("set-lang-zh")?.click());
  await page.waitForFunction(() => document.documentElement.dataset.lang === "zh");
  assert.equal(await page.locator("#adb-side-summary").innerText(), "2 台（2 台可用）", "R3: switching EN->ZH must restore ZH ADB summary");

  // ══════════════════════════════════════════════════════════════
  // 5) Viewport Matrix (1366x768, 1440x900, 900x600): Zero overflow, zero text clipping & center-hit check
  // ══════════════════════════════════════════════════════════════
  const hitTargets = {
    adb: ".adbtab.active",
    env: ".env-tab.active",
    seq: "#sq-run",
    talk: "#talk-open-invite",
  };
  for (const [w, h] of [[1366, 768], [1440, 900], [900, 600]]) {
    await page.setViewportSize({ width: w, height: h });
    for (const tab of ["adb", "env", "seq", "talk"]) {
      await gotoTab(tab);
      const metrics = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const rect = el ? el.getBoundingClientRect() : null;
        const cx = rect ? rect.left + rect.width / 2 : 0;
        const cy = rect ? rect.top + rect.height / 2 : 0;
        const hit = rect && rect.width > 0 && rect.height > 0 ? document.elementFromPoint(cx, cy) : null;
        const hitOk = !!el && !!hit && (hit === el || el.contains(hit) || hit.contains(el));
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          hitOk,
          clipped: el ? el.scrollWidth > el.clientWidth + 2 : false,
        };
      }, hitTargets[tab]);
      assert.ok(metrics.overflowX <= 2, `${tab} @ ${w}x${h} overflows horizontally by ${metrics.overflowX}px`);
      assert.equal(metrics.hitOk, true, `${tab} @ ${w}x${h} primary control ${hitTargets[tab]} failed center-hit check`);
      assert.equal(metrics.clipped, false, `${tab} @ ${w}x${h} primary control ${hitTargets[tab]} text clipped`);
    }
  }

  assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
  console.log("v5-wave4a-pages.vite-smoke passed (A1-A5, E1-E5, F1-F5, T1-T3 + 3 viewports, 0 pageerror)");
} finally {
  await browser?.close();
  await server.close();
}
