import assert from "node:assert/strict";
import { mockDesktop } from "./mock-desktop.mjs";
import { existsSync } from "node:fs";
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
  const port = typeof address === "object" && address ? address.port : 1446;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${port}/tests/all-pages.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.allPagesReady === "1");

  const result = await page.evaluate(async () => {
    const source = await fetch("/index.html").then((response) => response.text());
    const parsed = new DOMParser().parseFromString(source, "text/html");
    document.body.append(
      parsed.querySelector("header.titlebar"),
      parsed.querySelector("#app-update-dlg"),
    );

    const { createAppUpdateUi } = await import("/src/app-update-ui.js");
    const values = new Map();
    const storage = {
      getItem: (key) => (values.has(key) ? values.get(key) : null),
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    };
    const info = {
      available: true,
      currentVersion: "0.3.25",
      currentBuild: "oldbuild",
      latestVersion: "0.3.26",
      latestBuild: "newbuild123",
      installerUrl: "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.26_x64-setup.exe",
      sha256: "a".repeat(64),
      notes: "Background update test",
    };
    let progressHandler = null;
    let downloadCalls = 0;
    let launchCalls = 0;
    let resolveDownload;
    const downloadPromise = new Promise((resolve) => {
      resolveDownload = resolve;
    });
    const makeUi = () => createAppUpdateUi({
      invoke: async (command, args) => {
        if (command === "app_update_download") {
          downloadCalls += 1;
          return downloadPromise;
        }
        if (command === "app_update_launch") {
          launchCalls += 1;
          return { command, args };
        }
        throw new Error(`unexpected command: ${command}`);
      },
      listen: (name, handler) => {
        if (name === "app-update://progress") progressHandler = handler;
      },
      toast: () => {},
      translate: (text) => text,
      syncNativeView: () => {},
      storage,
    });
    const waitFor = async (predicate) => {
      for (let i = 0; i < 120; i += 1) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      return false;
    };

    const ui = makeUi();
    ui.bind();
    ui.showForCheck(info, { manual: false, reason: "" });
    const updateButton = document.getElementById("tb-update");
    const dialog = document.getElementById("app-update-dlg");
    const downloadButton = document.getElementById("app-update-download");
    const startup = {
      indicatorVisible: !updateButton.hidden,
      dialogStayedClosed: dialog.hidden,
      state: updateButton.dataset.state,
    };

    ui.open(info);
    const dialogOpened = !dialog.hidden;
    downloadButton.click();
    await waitFor(() => updateButton.dataset.state === "downloading");
    const backgroundStarted = {
      dialogHidden: dialog.hidden,
      state: updateButton.dataset.state,
      downloadCalls,
    };

    progressHandler({ payload: { phase: "download", pct: -1, received: 80, total: 0 } });
    ui.open(info);
    const bar = document.getElementById("app-update-progress");
    const background = document.getElementById("app-update-background");
    const unknownSize = !bar.hidden && bar.classList.contains("indeterminate") &&
      !bar.hasAttribute("aria-valuenow") && !document.getElementById("app-update-percent").textContent;
    progressHandler({ payload: { phase: "download", pct: 42, received: 420, total: 1000 } });
    ui.open(info);
    const progressUi = {
      visible: !dialog.hidden,
      text: document.getElementById("app-update-status").textContent,
      backgroundAction: !background.hidden && downloadButton.hidden && downloadButton.disabled,
      percent: bar.getAttribute("aria-valuenow"),
      unknownSize,
    };
    // Out-of-order / regressive progress on same download must never tick backward.
    progressHandler({ payload: { phase: "download", pct: 28, received: 280, total: 1000, url: info.installerUrl, downloadId: 1 } });
    const progressAfterRegress = document.getElementById("app-update-status").textContent;
    progressHandler({ payload: { phase: "verify", pct: 100, received: 1000, total: 1000 } });
    progressUi.verifying = dialog.dataset.state === "verify" && !bar.hidden &&
      !bar.hasAttribute("aria-valuenow") && downloadButton.hidden;
    background.click();
    const backgroundClose = dialog.hidden;

    resolveDownload({
      path: "C:\\Users\\test\\AppData\\Local\\com.kyin.kdock\\updates\\KDock_0.3.26_x64-setup.exe",
      verified: true,
      sha256: info.sha256,
      silentUpdate: false,
      bytes: 1000,
    });
    await waitFor(() => updateButton.dataset.state === "ready");
    const ready = {
      state: updateButton.dataset.state,
      stored: JSON.parse(storage.getItem("kdock_update_ready") || "null"),
    };

    updateButton.click();
    const readyDialog = {
      verified: bar.hidden && document.getElementById("app-update-detail").textContent.includes("SHA-256 校验通过"),
      visible: !dialog.hidden,
      buttonText: downloadButton.textContent,
    };
    downloadButton.click();
    await waitFor(() => launchCalls === 1);

    const restoredUi = makeUi();
    restoredUi.bind();
    restoredUi.showForCheck(info, { manual: false, reason: "" });
    restoredUi.open(info);
    const restored = {
      state: updateButton.dataset.state,
      buttonText: downloadButton.textContent,
      dialogVisible: !dialog.hidden,
      downloadCalls,
      launchCalls,
    };

    // A previously verified package cannot authorize a manifest with no digest.
    restoredUi.open({ ...info, sha256: "" });
    const manualButton = document.getElementById("app-update-manual");
    downloadButton.click();
    manualButton.click();
    if (dialog.dataset.state !== "error" || !downloadButton.disabled || !manualButton.disabled
        || !manualButton.hidden || downloadCalls !== 1 || launchCalls !== 1) {
      throw new Error("Missing SHA-256 must block downloads and both launch actions");
    }

    // 回归场景：滚动 test-latest 删除旧版 0.3.50 后下载遇 404，应自动刷新清单切到 0.3.52 并完成下载。
    const staleInfo = {
      available: true,
      currentVersion: "0.3.49",
      currentBuild: "old49",
      latestVersion: "0.3.50",
      latestBuild: "stale50",
      installerUrl: "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.50_x64-setup.exe",
      sha256: "b".repeat(64),
      notes: "Stale build",
    };
    const freshInfo = {
      available: true,
      currentVersion: "0.3.49",
      currentBuild: "old49",
      latestVersion: "0.3.52",
      latestBuild: "fresh52",
      installerUrl: "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.52_x64-setup.exe",
      sha256: "c".repeat(64),
      notes: "Fresh build",
    };
    const staleStorageValues = new Map();
    const staleStorage = {
      getItem: (k) => (staleStorageValues.has(k) ? staleStorageValues.get(k) : null),
      setItem: (k, v) => staleStorageValues.set(k, String(v)),
      removeItem: (k) => staleStorageValues.delete(k),
    };
    const attemptedUrls = [];
    let checkCalls = 0;
    const staleUi = createAppUpdateUi({
      invoke: async (command, args) => {
        if (command === "app_update_state") return { active: false, url: "" };
        if (command === "app_update_check") {
          checkCalls += 1;
          return freshInfo;
        }
        if (command === "app_update_download") {
          attemptedUrls.push(args.url);
          if (args.url === staleInfo.installerUrl) {
            throw new Error(`下载更新失败：${args.url}: status code 404`);
          }
          return {
            path: "C:\\Users\\test\\AppData\\Local\\com.kyin.kdock\\updates\\KDock_0.3.52_x64-setup.exe",
            verified: true,
            sha256: freshInfo.sha256,
            silentUpdate: true,
            bytes: 2048,
          };
        }
        throw new Error(`unexpected command in stale test: ${command}`);
      },
      listen: () => {},
      toast: () => {},
      translate: (text) => text,
      syncNativeView: () => {},
      storage: staleStorage,
    });
    staleUi.bind();
    staleUi.showForCheck(staleInfo, { manual: false, reason: "" });
    staleUi.open(staleInfo);
    downloadButton.click();
    await waitFor(() => attemptedUrls.length === 2 && updateButton.dataset.state === "ready");
    const staleRecovery = {
      checkCalls,
      attemptedUrls,
      state: updateButton.dataset.state,
      stored: JSON.parse(staleStorage.getItem("kdock_update_ready") || "null"),
    };

    return {
      startup,
      dialogOpened,
      backgroundStarted,
      progressUi,
      progressAfterRegress,
      backgroundClose,
      ready,
      readyDialog,
      restored,
      staleRecovery,
    };
  });

  if (errors.length) throw new Error(`Update UI page errors: ${errors.join("; ")}`);
  if (!result.startup.indicatorVisible || !result.startup.dialogStayedClosed
      || result.startup.state !== "available" || !result.dialogOpened) {
    throw new Error(`Startup update entry is wrong: ${JSON.stringify(result)}`);
  }
  if (!result.backgroundStarted.dialogHidden || result.backgroundStarted.state !== "downloading"
      || result.backgroundStarted.downloadCalls !== 1) {
    throw new Error(`Background download did not start correctly: ${JSON.stringify(result)}`);
  }
  if (!result.progressUi.visible || !result.progressUi.text.includes("42%")
      || !result.progressAfterRegress.includes("42%")
      || !result.progressUi.backgroundAction || result.progressUi.percent !== "42"
      || !result.progressUi.unknownSize || !result.progressUi.verifying || !result.backgroundClose) {
    throw new Error(`Background progress/reopen is wrong: ${JSON.stringify(result)}`);
  }
  if (result.ready.state !== "ready" || !result.ready.stored?.path || result.ready.stored.sha256 !== "a".repeat(64)
      || !result.readyDialog.verified || !result.readyDialog.visible || result.readyDialog.buttonText !== "启动安装程序") {
    throw new Error(`Downloaded state was lost: ${JSON.stringify(result)}`);
  }
  if (result.restored.state !== "ready" || result.restored.buttonText !== "启动安装程序"
      || !result.restored.dialogVisible || result.restored.downloadCalls !== 1
      || result.restored.launchCalls !== 1) {
    throw new Error(`Restored update state is wrong: ${JSON.stringify(result)}`);
  }
  if (result.staleRecovery.checkCalls !== 1
      || result.staleRecovery.attemptedUrls.length !== 2
      || !result.staleRecovery.attemptedUrls[0].includes("0.3.50")
      || !result.staleRecovery.attemptedUrls[1].includes("0.3.52")
      || result.staleRecovery.state !== "ready"
      || result.staleRecovery.stored?.identity !== "0.3.52|fresh52"
      || result.staleRecovery.stored.sha256 !== "c".repeat(64)) {
    throw new Error(`Stale 404 auto-recovery failed: ${JSON.stringify(result.staleRecovery)}`);
  }

  // Run the real settings + updater + dialog stack together. The controller
  // disables the clicked button while waiting for the manifest.
  const app = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  app.setDefaultTimeout(8000);
  await mockDesktop(app);
  await app.addInitScript(() => {
    const backend = window.__TAURI_INTERNALS__, invoke = backend.invoke;
    window.searchFocusCount = 0;
    document.addEventListener("focusin", e => {
      if (e.target.id === "settings-search") window.searchFocusCount++;
    });
    backend.invoke = async (command, args) => {
      if (command === "app_update_check") {
        // An immediate mock would re-enable the button before Chromium blurs it.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { available: true, currentVersion: "1.0.0", latestVersion: "1.0.1", latestBuild: "newbuild",
          installerUrl: "mock", sha256: "d".repeat(64), notes: "Release notes ".repeat(100) + "<b>plain text</b>" };
      }
      if (command === "app_update_download") {
        if (!window.retried) {
          window.retried = true;
          throw new Error("HTTP 503 " + "x".repeat(300));
        }
        return new Promise(resolve => {
          window.finishUpdate = () => resolve({
            path: "mock", sha256: args.sha256, verified: true, silentUpdate: true, bytes: 1048576,
          });
        });
      }
      return invoke.call(backend, command, args);
    };
  });
  await app.goto(`http://127.0.0.1:${port}/`);
  await app.waitForFunction(() => window.__xferTabs);
  await app.click("#tb-settings");
  await app.click('[data-set="about"]');
  await app.waitForSelector("#settings-search:enabled");
  const active = () => app.evaluate(() => document.activeElement.id);
  for (const dismiss of ["close", "Escape", "later", "skip"]) {
    await app.click("#set-check-update");
    await app.waitForSelector("#app-update-dlg:not([hidden])");
    if (dismiss === "Escape") {
      await app.keyboard.press("F1");
      assert.ok(await app.locator("#help-modal").isHidden());
      await app.keyboard.press("Escape");
    } else await app.click("#app-update-" + dismiss);
    await app.waitForSelector("#app-update-dlg", { state: "hidden" });
    assert.equal(await active(), "set-check-update", "Focus after " + dismiss);
  }
  // An editor may focus its own field before the dialog observer runs.
  for (const disabled of [false, true]) {
    await app.evaluate(disabled => {
      const opener = document.getElementById("set-check-update");
      opener.focus();
      const editor = document.createElement("div");
      editor.className = "kdmodal";
      editor.innerHTML = '<input><button data-cancel>Cancel</button>';
      editor.querySelector("button").onclick = () => editor.remove();
      document.body.append(editor);
      editor.querySelector("input").focus();
      opener.disabled = disabled;
    }, disabled);
    await app.keyboard.press("Escape");
    await app.waitForSelector(".kdmodal", { state: "detached" });
    if (disabled) assert.ok(await app.locator('.modaltab[data-set="about"]:focus').count());
    else assert.equal(await active(), "set-check-update");
  }
  assert.equal(await app.evaluate(() => window.searchFocusCount), 0);
  await app.keyboard.press("Control+f");
  await app.waitForSelector('#settings-search:focus[aria-expanded="true"]');
  await app.keyboard.press("Escape");
  await app.click("#set-check-update");
  await app.waitForSelector("#app-update-dlg:not([hidden])");
  assert.ok((await app.locator("#app-update-text").innerText()).endsWith("<b>plain text</b>"));
  await app.click("#app-update-download");
  await app.click("#settings-close");
  await app.click('#tb-update[data-state="error"]');
  await app.setViewportSize({ width: 900, height: 600 });
  assert.ok(await app.locator("#app-update-progress").isHidden());
  assert.match(await app.locator("#app-update-detail").innerText(), /HTTP 503/);
  assert.ok(await app.locator("#app-update-dlg .dlgbox").evaluate(box => {
    const rect = box.getBoundingClientRect();
    return rect.bottom <= innerHeight && rect.top >= 0 &&
      [box, ...box.querySelectorAll(".updbody, #app-update-text")].every(el => el.scrollWidth <= el.clientWidth + 1);
  }));
  await app.click("#app-update-download");
  await app.click('#tb-update[data-state="downloading"]');
  await app.waitForSelector("#app-update-background:focus");
  await app.evaluate(() => window.finishUpdate());
  await app.waitForSelector('#app-update-dlg[data-state="ready"]');
  assert.equal(await active(), "app-update-close");
  assert.match(await app.locator("#app-update-detail").innerText(), /SHA-256 校验通过/);
  assert.ok(await app.isVisible("#app-update-manual"));
  assert.equal(await app.evaluate(() => window.searchFocusCount), 1);
  await app.close();

  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
