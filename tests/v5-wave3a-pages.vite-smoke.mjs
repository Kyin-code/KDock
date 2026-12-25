import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { mockDesktop } from "./mock-desktop.mjs";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const server = await createServer({
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  logLevel: "error",
});
let browser;
try {
  await server.listen();
  const url = "http://127.0.0.1:" + server.httpServer.address().port + "/";
  const executablePath = [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ].find(existsSync);
  browser = await chromium.launch({ headless: true, executablePath });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await mockDesktop(page, { mode: "light" });
  await page.addInitScript((pngB64) => {
    // Seed legacy TFTP pref with port 69 to verify R2 migration clears stale port "69"
    try {
      localStorage.setItem("kdock_fl_net", JSON.stringify({ proto: "tftp", host: "192.168.1.99", port: "69", user: "admin" }));
    } catch (_) {}

    const bridge = window.__TAURI_INTERNALS__;
    const origInvoke = bridge.invoke;
    const origTransform = bridge.transformCallback;
    const cbs = new Map();
    const events = {};
    bridge.transformCallback = (fn) => {
      const id = origTransform(fn);
      cbs.set(id, fn);
      return id;
    };
    window.__emitEvent = (name, payload) => events[name]?.({ event: name, payload });
    window.__w3a = {
      nextNetId: 42,
      puts: [],
      gets: [],
      cancels: [],
      cancelReturn: true,
      historySaves: [],
      historyRemoves: [],
      ocrClipRequests: [],
      ocrClipSlow: false,
      ocrClipResolvers: [],
      ocrBytesCalls: [],
      getResolvers: new Map(),
      cfgResolvers: new Map(),
      history: [
        { target: { host: "192.168.10.21", port: 5900, mode: "vnc", alias: "Lab-VNC" }, lastUsed: 2000 },
        { target: { host: "192.168.10.30", port: 554, mode: "rtsp", alias: "Bench-Cam" }, lastUsed: 1000 },
      ],
    };

    bridge.invoke = async (cmd, args) => {
      if (cmd === "plugin:event|listen") {
        events[args.event] = cbs.get(args.handler);
        return 1;
      }
      // Flash mocks
      if (cmd === "flash_detect" || cmd === "flash_tools") {
        return {
          openocd: { found: true, path: "C:/tools/openocd.exe", version: "0.12.0", from: "auto" },
          scripts: "C:/tools/scripts",
          jlink: { found: false },
          stm32cli: { found: false },
          pyocd: { found: false },
          esptool: { found: false },
          wchlink: { found: false },
          aurix: { found: false },
        };
      }
      if (cmd === "flash_scripts") {
        return [
          { name: "stm32f4x", group: "target", desc: "if { [info exists CHIPNAME] } {", path: "target/stm32f4x.cfg" },
          { name: "slow_board", group: "board", desc: "source [find target/nrf52.cfg]", path: "board/slow_board.cfg" },
          { name: "rp2040", group: "target", desc: "Raspberry Pi RP2040 Dual Cortex-M0+", path: "target/rp2040.cfg" },
        ];
      }
      if (cmd === "flash_cfg_text") {
        if (args.path === "board/slow_board.cfg") {
          return await new Promise((resolve, reject) => {
            window.__w3a.cfgResolvers.set(args.path, { resolve, reject });
          });
        }
        return "source [find target/rp2040.cfg]";
      }
      if (cmd === "flash_jlink_devices") return { devices: [], source: "", path: "" };
      if (cmd === "flash_run") return { ok: true, code: 0 };

      // Files (FileZilla FTP/FTPS) mocks
      if (cmd === "netfs_local_list") {
        if (String(args.path || "").includes("broken")) {
          throw new Error("Directory not accessible");
        }
        return [
          { name: "logs", path: "C:\\demo\\logs", size: 0, is_dir: true, is_symlink: false, mtime: 1735120800 },
          { name: "firmware.bin", path: "C:\\demo\\firmware.bin", size: 4096, is_dir: false, is_symlink: false, mtime: 1735121100 },
        ];
      }
      if (cmd === "netfs_open") {
        const id = window.__w3a.nextNetId++;
        return { id, label: `FTP 192.168.1.99:21 (#${id})`, note: "" };
      }
      if (cmd === "netfs_close") return null;
      if (cmd === "netfs_list") {
        return [
          { name: "cfg", size: 0, is_dir: true, mtime: "2026-12-25 09:00" },
          { name: "app.elf", size: 8192, is_dir: false, mtime: "2026-12-25 09:30" },
          { name: "boot.bin", size: 4096, is_dir: false, mtime: "2026-12-25 09:35" },
          { name: "firmware.bin", size: 4096, is_dir: false, mtime: "2026-12-25 09:40" },
        ];
      }
      if (cmd === "netfs_put_file") {
        window.__w3a.puts.push(args);
        events["netfs://progress"]?.({ event: "netfs://progress", payload: { id: args.id, transferId: "bogus-tid", path: args.path, bytes: 99999 } });
        events["netfs://progress"]?.({ event: "netfs://progress", payload: { id: args.id, transferId: args.transferId, path: args.path, bytes: 2048 } });
        return { bytes: 4096, transferId: args.transferId };
      }
      if (cmd === "netfs_get") {
        window.__w3a.gets.push(args);
        return await new Promise((resolve) => {
          window.__w3a.getResolvers.set(args.transferId, () => resolve({ bytes: 8192, path: args.saveTo, crc32: 0, transferId: args.transferId }));
        });
      }
      if (cmd === "netfs_cancel") {
        window.__w3a.cancels.push(args);
        const ok = window.__w3a.cancelReturn;
        const done = window.__w3a.getResolvers.get(args.transferId);
        if (done) {
          window.__w3a.getResolvers.delete(args.transferId);
          setTimeout(done, 10);
        }
        return ok;
      }

      // Scope mocks
      if (cmd === "scope_open") return "RIGOL,DS1054Z,DEMO,00.04";
      if (cmd === "scope_measure") return { items: { FREQ: 1000, VPP: 3.3 } };
      if (cmd === "scope_info") {
        return {
          model: "DS1054Z", idn: "RIGOL,DS1054Z,DEMO,00.04",
          timebase: 0.001, sample_rate: 1e9,
          trigger: { source: "CHAN1", level: 0.5, sweep: "AUTO", status: "TD" },
          channels: [
            { n: 1, display: true, scale: 1, offset: 0, coupling: "DC", probe: 1 },
            { n: 2, display: false, scale: 2, offset: 0, coupling: "DC", probe: 10 },
          ],
        };
      }
      if (cmd === "scope_waveform") {
        const x = Array.from({ length: 41 }, (_, i) => i * 0.0001);
        const y = x.map((v) => Math.sin(v * 2000));
        return { x, y, acquired: x.length, stride: 1 };
      }

      // Capture + remote_screen history mocks
      if (cmd === "capture_list") return [{ id: 0, width: 1920, height: 1080 }];
      if (cmd === "rs_open") return { id: 7 };
      if (cmd === "rs_stop") return null;
      if (cmd === "rs_history_list") return structuredClone(window.__w3a.history);
      if (cmd === "rs_history_save") {
        window.__w3a.historySaves.push(args.target);
        window.__w3a.history = [
          { target: args.target, lastUsed: Date.now() },
          ...window.__w3a.history.filter(
            (e) => !(e.target.host === args.target.host && e.target.port === args.target.port && e.target.mode === args.target.mode),
          ),
        ];
        return structuredClone(window.__w3a.history);
      }
      if (cmd === "rs_history_remove") {
        window.__w3a.historyRemoves.push(args.target);
        window.__w3a.history = window.__w3a.history.filter(
          (e) => !(e.target.host === args.target.host && e.target.port === args.target.port && e.target.mode === args.target.mode),
        );
        return structuredClone(window.__w3a.history);
      }

      // OCR mocks
      if (cmd === "ocr_clipboard_image") {
        window.__w3a.ocrClipRequests.push(args.requestId);
        if (window.__w3a.ocrClipSlow) {
          return await new Promise((resolve) => {
            window.__w3a.ocrClipResolvers.push(() => resolve({ requestId: args.requestId, dataBase64: pngB64 }));
          });
        }
        return { requestId: args.requestId, dataBase64: pngB64 };
      }
      if (cmd === "ocr_bytes") {
        window.__w3a.ocrBytesCalls.push(args);
        return { text: "KDock OCR OK", language: "en", line_count: 1, elapsed_ms: 15 };
      }

      return origInvoke(cmd, args);
    };
  }, PNG_1X1_B64);

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.__xferTabs), undefined, { timeout: 20000 });

  const gotoTab = async (tab) => {
    await page.evaluate((t) => {
      const adv = document.getElementById("nav-advanced");
      const btn = document.querySelector(`.navitem[data-tab="${t}"]`);
      if (adv?.hidden && adv.contains(btn)) document.getElementById("nav-advanced-toggle")?.click();
      btn?.click();
    }, tab);
    await page.waitForFunction((t) => document.documentElement.dataset.tab === t, tab);
  };

  const measureContrast = (selector) => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const toRgb = (cssColor) => {
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const ctx = c.getContext("2d");
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = cssColor;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (fg, bg) => {
      const a = fg[3];
      return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
    };
    const layers = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const rgba = toRgb(getComputedStyle(cur).backgroundColor);
      if (rgba[3] > 0.001) layers.push(rgba);
      cur = cur.parentElement;
    }
    const rootBg = toRgb(getComputedStyle(document.documentElement).backgroundColor);
    let bg = rootBg[3] > 0.5 ? [rootBg[0], rootBg[1], rootBg[2], 1] : [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
    const fg = over(toRgb(getComputedStyle(el).color), bg);
    const lum = ([r, g, b]) => {
      const s = [r, g, b].map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
    };
    const l1 = lum(fg), l2 = lum(bg);
    return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
  }, selector);

  // ── 1) REQ-08 Flash: 3 tabs, .cfg filter, out-of-order flash_cfg_text race, narrow [data-expand="flash"] zero pageerror ──
  {
    await gotoTab("flash");
    await page.waitForSelector(".fl-tabbar");
    await page.waitForFunction(() => (document.getElementById("fl-tool-state")?.textContent || "").includes("没找到"));
    const paramsHidden = await page.evaluate(() => getComputedStyle(document.querySelector(".split > .params")).display === "none");
    assert.equal(paramsHidden, true, "Flash right sidebar must be hidden");
    assert.equal(await page.locator("#fl-panel-config").isVisible(), true);
    assert.equal(await page.locator("#fl-erase").isVisible(), true);

    await page.click("#fl-dev-goto");
    await page.waitForSelector("#fl-panel-devices:not([hidden])");
    await page.waitForFunction(() => document.querySelectorAll("#fl-dev-list .devitem").length >= 3);
    const descs = await page.evaluate(() =>
      [...document.querySelectorAll("#fl-dev-list .devitem .dd")].map((el) => el.textContent.trim()),
    );
    for (const d of descs) {
      assert.doesNotMatch(d, /info exists|source \[find|CHIPNAME/i, `OpenOCD .cfg noise leaked: ${d}`);
    }
    assert.ok(descs.some((d) => d.includes("Raspberry Pi RP2040")));

    // Out-of-order flash_cfg_text race: click slow board first, then pick rp2040 -> late slow board response MUST NOT overwrite rp2040!
    await page.locator('#fl-dev-list .devitem:has-text("slow_board")').click();
    await page.waitForFunction(() => window.__w3a.cfgResolvers.has("board/slow_board.cfg"));
    await page.locator('#fl-dev-list .devitem:has-text("rp2040")').click();
    await page.waitForSelector("#fl-panel-config:not([hidden])");
    assert.equal(await page.locator("#fl-target").inputValue(), "rp2040");
    await page.evaluate(() => {
      window.__w3a.cfgResolvers.get("board/slow_board.cfg")?.resolve("source [find target/stale_chip.cfg]");
    });
    await page.waitForTimeout(40);
    assert.equal(await page.locator("#fl-target").inputValue(), "rp2040", "Stale flash_cfg_text must not overwrite newer target");

    // 900x600 clicking [data-expand="flash"] expands #fl-tools-box, updates aria-expanded, ZERO pageerror!
    await page.setViewportSize({ width: 900, height: 600 });
    const expandBtn = page.locator('[data-expand="flash"]');
    assert.equal(await expandBtn.isVisible(), true);
    assert.equal(await expandBtn.getAttribute("aria-expanded"), "false");
    await expandBtn.click();
    assert.equal(await expandBtn.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#fl-tool-openocd").isVisible(), true);
    assert.deepEqual(errors, [], `Clicking [data-expand="flash"] threw pageerror: ${errors.join("; ")}`);
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  // ── 2) REQ-09 Files: TFTP 69 migration, contrast >= 4.5, local dir B failure guard, overwrite confirm, Enter unified queue, rejected cancel, multi-job cancel + reconnect ──
  {
    await gotoTab("files");
    await page.waitForSelector("#fz-connect-bar");
    const paramsHidden = await page.evaluate(() => getComputedStyle(document.querySelector(".split > .params")).display === "none");
    assert.equal(paramsHidden, true);

    // TFTP->FTP migration cleared residual port "69"
    assert.equal(await page.locator("#fl-mode").inputValue(), "ftp");
    assert.notEqual(await page.locator("#fl-net-port").inputValue(), "69", "Legacy TFTP port 69 must be cleared when migrating to FTP");

    // Paper & Nord contrast >= 4.5 for .fz-pane-tag
    for (const [theme, preset] of [["light", "paper"], ["dark", "nord"]]) {
      await page.evaluate(([t, p]) => {
        const r = document.documentElement;
        r.setAttribute("data-theme", t);
        r.setAttribute("data-resolved-theme", t);
        r.setAttribute("data-preset", p);
        r.setAttribute("data-glass", "0");
      }, [theme, preset]);
      const cr = await measureContrast(".fz-pane-tag");
      assert.ok(cr !== null && cr >= 4.5, `[${preset}] .fz-pane-tag contrast ${cr} < 4.5`);
    }
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
      document.documentElement.setAttribute("data-resolved-theme", "light");
      document.documentElement.setAttribute("data-preset", "paper");
    });

    // Local pane loaded, connect FTP (#42)
    await page.waitForFunction(() => (document.getElementById("fl-local-items")?.textContent || "").includes("firmware.bin"));
    await page.fill("#fl-net-host", "192.168.1.99");
    await page.click("#fl-open");
    await page.waitForFunction(() => (document.getElementById("fl-items")?.textContent || "").includes("app.elf"));

    // Local directory B fails -> direct download MUST NOT write into old directory A!
    await page.fill("#fl-local-dir", "C:\\broken\\dir");
    await page.locator("#fl-local-dir").press("Enter");
    await page.waitForFunction(() => (document.getElementById("fl-local-items")?.textContent || "").includes("无法读取目录"));
    await page.locator('#fl-items .fl-row:has-text("app.elf")').dblclick();
    await page.waitForTimeout(50);
    assert.equal(await page.evaluate(() => window.__w3a.gets.length), 0, "Failed local dir B must never direct-save into stale dir A");

    // Restore valid local dir
    await page.fill("#fl-local-dir", "C:\\demo");
    await page.locator("#fl-local-dir").press("Enter");
    await page.waitForFunction(() => (document.getElementById("fl-local-items")?.textContent || "").includes("firmware.bin"));

    // Overwrite confirmation when local file firmware.bin already exists: cancel first -> 0 gets
    await page.locator('#fl-items .fl-row:has-text("firmware.bin")').dblclick();
    await page.waitForSelector("#ag-dlg:not([hidden])");
    await page.click("#ag-dlg-cancel");
    await page.waitForTimeout(40);
    assert.equal(await page.evaluate(() => window.__w3a.gets.length), 0, "Cancelling overwrite dialog must abort download");

    // Enter key uses unified flQueueDownload (with transferId!) + rejected cancelRemote(false) keeps healthy session alive!
    await page.evaluate(() => { window.__w3a.cancelReturn = false; });
    await page.locator('#fl-items .fl-row:has-text("app.elf")').click();
    await page.locator("#fl-items").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.__w3a.gets.length === 1);
    const enterGet = await page.evaluate(() => window.__w3a.gets[0]);
    assert.ok(typeof enterGet.transferId === "string" && enterGet.transferId.length > 0, "Enter key must use unified transferId queue");
    await page.waitForSelector('#fz-queue-list .fz-job-row button.danger');
    await page.click('#fz-queue-list .fz-job-row button.danger');
    await page.waitForFunction(() => Number(document.getElementById("fz-h-badge")?.textContent || "0") >= 1);
    assert.equal(await page.locator("#fl-close").isDisabled(), false, "Rejected cancel must NOT retire healthy FTP session");

    // Multi-job (>= 2) -> cancel A (accepted=true) -> B NEVER runs on retired session #42, old list cleared & #fl-close disabled -> reconnect #43 works!
    await page.evaluate(() => { window.__w3a.cancelReturn = true; });
    await page.locator('#fl-items .fl-row:has-text("app.elf")').dblclick();
    await page.locator('#fl-items .fl-row:has-text("boot.bin")').dblclick();
    await page.waitForFunction(() => window.__w3a.gets.length === 2);
    await page.locator('#fz-queue-list .fz-job-row').first().locator('button.danger').click();
    await page.waitForFunction(() => document.getElementById("fl-close")?.disabled === true);
    await page.waitForTimeout(60);
    assert.equal(await page.evaluate(() => window.__w3a.gets.length), 2, "Queued job B must NOT start on retired session #42");
    assert.equal(await page.locator('#fl-items .fl-row').count(), 0, "Retired session must clear stale remote listing");

    // Reconnect gets fresh session #43 and downloads cleanly!
    await page.click("#fl-open");
    await page.waitForFunction(() => (document.getElementById("fl-items")?.textContent || "").includes("boot.bin"));
    await page.locator('#fl-items .fl-row:has-text("boot.bin")').dblclick();
    await page.waitForFunction(() => window.__w3a.gets.length === 3);
    assert.equal(await page.evaluate(() => window.__w3a.gets[2].id), 43);
    await page.evaluate(() => {
      for (const fn of window.__w3a.getResolvers.values()) fn();
      window.__w3a.getResolvers.clear();
    });
  }

  // ── 3) REQ-14 Scope: Bottom collapsible dock ──
  {
    await gotoTab("scope");
    await page.waitForSelector(".sc-dock-bar");
    await page.fill("#sc-host", "127.0.0.1");
    await page.click("#sc-open");
    await page.waitForFunction(() => (document.getElementById("sc-state")?.textContent || "").includes("RIGOL"));
    await page.click("#sc-wave");
    await page.waitForFunction(() => Boolean(document.getElementById("sc-plot")?.__uplot));
    await page.click('.sc-dock-tab[data-sc-tab="channels"]');
    await page.waitForSelector('#sc-dock-panel-channels:not([hidden])');
    await page.click('.sc-dock-toggle');
    await page.waitForFunction(() => document.querySelector(".sc-dock-body")?.hidden === true);
  }

  // ── 4) #45 Capture: No right sidebar, zero recording remnants, history save/remove ──
  {
    await gotoTab("capture");
    await page.waitForSelector("#cap-hist-toggle");
    await page.click("#cap-hist-toggle");
    await page.waitForSelector("#cap-hist-bar:not([hidden])");
    await page.locator("#cap-hist-list .cap-hist-card").first().click();
    await page.fill("#cap-vnc-pass", "top-secret-password");
    await page.click("#cap-start");
    await page.waitForFunction(() => window.__w3a.historySaves.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__w3a.historySaves[0]), { host: "192.168.10.21", port: 5900, mode: "vnc", alias: "Lab-VNC" });
    await page.click("#cap-stop");
  }

  // ── 5) REQ-20 OCR: 18 viewport×DPI×lang center hit-tests + leave-return invalidation + cross-page isolation ──
  {
    await gotoTab("ocr");
    await page.waitForSelector('[data-ocr-paste="1"]');

    // Leave-and-return while slow ocr_clipboard_image is in-flight -> stale response MUST NOT load preview!
    await page.evaluate(() => { window.__w3a.ocrClipSlow = true; });
    await page.click('[data-ocr-paste="1"]');
    await page.waitForFunction(() => window.__w3a.ocrClipRequests.length === 1);
    await gotoTab("link");
    await gotoTab("ocr");
    await page.evaluate(() => {
      window.__w3a.ocrClipSlow = false;
      while (window.__w3a.ocrClipResolvers.length) window.__w3a.ocrClipResolvers.shift()();
    });
    await page.waitForTimeout(50);
    assert.equal(await page.locator(".ocr-preview").isVisible(), false, "Leaving and returning must invalidate prior in-flight OCR paste");

    // Fresh explicit paste works cleanly after return
    await page.click('[data-ocr-paste="1"]');
    await page.waitForSelector(".ocr-preview:not([hidden])");

    // 18-combination matrix: 3 viewports × 3 scales × 2 langs -> core buttons visible & center hit-testable!
    const vps = [{ width: 900, height: 600 }, { width: 1296, height: 869 }, { width: 1920, height: 1032 }];
    const scales = [1, 1.25, 1.5];
    for (const lang of ["zh", "en"]) {
      if (lang === "en") {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.evaluate(() => {
          document.documentElement.style.removeProperty("--ui-scale");
          document.documentElement.style.removeProperty("--app-vw");
          document.documentElement.style.removeProperty("--app-vh");
        });
        await page.click("#tb-settings");
        await page.waitForSelector("#settings-modal:not([hidden])");
        await page.click("#set-lang-en");
        await page.waitForFunction(() => document.documentElement.dataset.lang === "en");
        await page.keyboard.press("Escape");
        await page.waitForSelector("#settings-modal", { state: "hidden" });
      }
      await gotoTab("ocr");
      for (const vp of vps) {
        await page.setViewportSize(vp);
        for (const scale of scales) {
          await page.evaluate(({ s, w, h }) => {
            const r = document.documentElement;
            r.style.setProperty("--ui-scale", String(s));
            r.style.setProperty("--app-vw", `${w / s / 100}px`);
            r.style.setProperty("--app-vh", `${h / s / 100}px`);
          }, { s: scale, w: vp.width, h: vp.height });
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const hit = await page.evaluate(() => {
            const langEl = document.querySelector(".ocr-toolbar .ocr-lang");
            const chooseBtn = document.querySelector(".ocr-toolbar button:nth-of-type(1)");
            const pasteBtn = document.querySelector('.ocr-toolbar [data-ocr-paste="1"]');
            const runBtn = document.querySelector(".ocr-toolbar button.primary");
            const check = (name, el) => {
              if (!el) return { name, ok: false, reason: "missing" };
              const r = el.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const inBounds = r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1;
              const topEl = document.elementFromPoint(cx, cy);
              const hitSelf = Boolean(topEl && (topEl === el || el.contains(topEl)));
              return { name, ok: inBounds && hitSelf, inBounds, hitSelf, rect: [Math.round(r.left), Math.round(r.right), Math.round(r.width)] };
            };
            return {
              langWidth: Math.round(langEl?.getBoundingClientRect().width || 0),
              items: [check("choose", chooseBtn), check("paste", pasteBtn), check("lang", langEl), check("recognize", runBtn)],
            };
          });
          assert.ok(hit.langWidth <= 130, `OCR .ocr-lang too wide (${hit.langWidth}px) at ${lang} ${vp.width}x${vp.height}@${scale}`);
          for (const item of hit.items) {
            assert.equal(item.ok, true, `OCR core control ${item.name} not center-hittable at ${lang} ${vp.width}x${vp.height}@${scale}: ${JSON.stringify(item)}`);
          }
        }
      }
    }

    // Reset scale & verify English Flash expanded Tool paths has ZERO CJK (QA2 #368-2)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      document.documentElement.style.removeProperty("--ui-scale");
      document.documentElement.style.removeProperty("--app-vw");
      document.documentElement.style.removeProperty("--app-vh");
    });
    await gotoTab("flash");
    await page.evaluate(() => { const box = document.getElementById("fl-tools-box"); if (box) box.open = true; });
    const toolStateEn = await page.locator("#fl-tool-state").textContent();
    assert.doesNotMatch(toolStateEn || "", /[\u4e00-\u9fff]/, `English #fl-tool-state leaked CJK: ${toolStateEn}`);
    assert.match(toolStateEn || "", /not found/i, `English #fl-tool-state expected 'not found', got: ${toolStateEn}`);
  }

  assert.deepEqual(errors, [], `Unexpected pageerror(s): ${errors.join("; ")}`);
  await page.close();
  console.log(JSON.stringify({ ok: true, suite: "v5-wave3a-pages.vite-smoke", pages: 5, ocrMatrix: 18 }));
} finally {
  await browser?.close();
  await server.close();
}
