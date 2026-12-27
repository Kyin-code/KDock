import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { mockDesktop } from "./mock-desktop.mjs";

const ALL_22_PAGES = [
  "link", "usb", "agent", "talk", "upgrade", "flash", "files", "runtime", "env",
  "cmds", "kb", "adb", "debug", "scope", "logic", "capture",
  "chart", "seq", "batch", "calc", "datacalc", "ocr",
];

// Permanent V4 Wave 1 anti-regression smoke test:
// 1) All 22 pages live theme / accent / glass / autumn scene matrix without reload
// 2) Bidirectional WCAG 2.1 contrast >= 4.5 on Paper & Nord across all QA2 #82 targets
// 3) Transfer / Upgrade / Command Table 900x600 single-row toolbar & de-bloated send bar
// 4) #27-#32 + #37/#38 + CR #76 (ui_goto agent-talk, keyboard Enter/Space on summary buttons,
//    live-chart splitter dedup + hidden-theme-change-onShow zoom preservation,
//    292/293/294px right-panel close button, Workspace A/B isolation, Approval 0->2->0 Tab order)
// 5) Kyin #89/#92 topbar menu font-size & global typography hierarchy guard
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
  await page.addInitScript(() => {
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
    window.__emitAgent = (name, payload) => events["agent://" + name]?.({ event: "agent://" + name, payload });
    const sessions = [
      { id: "v4-a", title: "Session Alpha", ws: "default", workspace: "C:/DemoA" },
      { id: "v4-b", title: "Session Beta", ws: "default", workspace: "C:/DemoB" },
    ];
    bridge.invoke = async (cmd, args) => {
      if (cmd === "plugin:event|listen") events[args.event] = cbs.get(args.handler);
      if (cmd === "agent_sessions") return sessions;
      if (cmd === "agent_session_load") {
        return { meta: sessions.find((s) => s.id === args.id) || sessions[0], events: [] };
      }
      if (cmd === "agent_skills") {
        window.__skillsRefreshHits = (window.__skillsRefreshHits || 0) + 1;
        return [];
      }
      if (cmd === "mcp_list") {
        window.__mcpRefreshHits = (window.__mcpRefreshHits || 0) + 1;
        return [];
      }
      if (cmd === "scope_open") return "RIGOL,DS1054Z,DEMO,00.04";
      if (cmd === "scope_measure") return {};
      if (cmd === "scope_info") {
        return {
          connected: true, host: "127.0.0.1", port: 5555, idn: "RIGOL,DS1054Z,DEMO,00.04",
          timebase: 0.001, trigger_source: "CHAN1", trigger_level: 0.5, running: true,
          channels: [{ n: 1, display: true, scale: 1, offset: 0, coupling: "DC", probe: 1 }],
        };
      }
      if (cmd === "scope_waveform") {
        window.__scopeWaveCount = (window.__scopeWaveCount || 0) + 1;
        const span = window.__scopeWaveCount >= 2 ? 50 : 10;
        const x = Array.from({ length: 41 }, (_, i) => (span * i) / 40);
        const y = x.map((v) => Math.sin(v));
        return { x, y, acquired: x.length, stride: 1 };
      }
      if (cmd === "scope_screenshot") {
        return {
          path: "scope.png", bytes: 68,
          dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        };
      }
      if (cmd === "workspace_git") return { repo: true, branch: "main", dirty: 1 };
      if (cmd === "inspector_diff") {
        return { repo: true, patch: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n", untracked: ["demo.txt"] };
      }
      if (cmd === "inspector_run") return { code: 0, stdout: "ran " + args.command };
      if (cmd === "agent_approval_result") return { ok: true };
      if (cmd === "agent_talk") {
        const r = args?.request || {};
        if (r.op === "list") return { rooms: window.__v4Room ? [{ roomId: "r1", topic: window.__v4Room.topic, count: 1, last: 0 }] : [], selected: window.__v4Room ? "r1" : null };
        if (r.op === "create") {
          window.__v4Room = { roomId: "r1", topic: r.topic || "Demo", members: [{ id: 1, name: r.name || "Host", kind: "host" }], revision: 1, messages: [], last: 0, errors: [] };
          return structuredClone(window.__v4Room);
        }
        if (r.op === "read" && window.__v4Room) return { unchanged: true };
      }
      return origInvoke(cmd, args);
    };
  });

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

  // Compute WCAG 2.1 contrast ratio by compositing opaque/translucent ancestor layers in sRGB
  const measureContrast = (selector, bgSelector = null) => page.evaluate(([sel, bgSel]) => {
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
    const compositeOver = (fg, bg) => {
      const a = fg[3];
      return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
        1,
      ];
    };
    const resolveBg = (node) => {
      const layers = [];
      let cur = node;
      while (cur && cur.nodeType === 1) {
        const bg = getComputedStyle(cur).backgroundColor;
        const rgba = toRgb(bg);
        if (rgba[3] > 0.001) layers.push(rgba);
        cur = cur.parentElement;
      }
      const rootBg = toRgb(getComputedStyle(document.documentElement).backgroundColor);
      let acc = rootBg[3] > 0.5 ? [rootBg[0], rootBg[1], rootBg[2], 1] : [255, 255, 255, 1];
      for (let i = layers.length - 1; i >= 0; i--) acc = compositeOver(layers[i], acc);
      return acc;
    };
    const fgRaw = toRgb(getComputedStyle(el).color);
    const bg = resolveBg(bgSel ? document.querySelector(bgSel) || el : el);
    const fg = compositeOver(fgRaw, bg);
    const lum = ([r, g, b]) => {
      const s = [r, g, b].map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
    };
    const l1 = lum(fg), l2 = lum(bg);
    return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
  }, [selector, bgSelector]);

  // ── 1) #27 & CR #76 ①: Talk top-level + keyboard + ui_goto("agent-talk") + #37/#38 top/bottom alignment ──
  {
    const navOrder = await page.evaluate(() => {
      const ai = [...document.querySelectorAll(".navsec")].find((s) => s.querySelector('[data-tab="agent"]'));
      const children = [...ai.children];
      const agentRowIdx = children.findIndex((c) => c.querySelector?.('[data-tab="agent"]'));
      const treeIdx = children.findIndex((c) => c.id === "ag-nav-tree");
      const talkIdx = children.findIndex((c) => c.matches?.('[data-tab="talk"]'));
      const talkBtn = ai.querySelector('[data-tab="talk"]');
      const agentBtn = ai.querySelector('[data-tab="agent"]');
      return {
        agentRowIdx, treeIdx, talkIdx,
        talkPadLeft: parseFloat(getComputedStyle(talkBtn).paddingLeft),
        agentPadLeft: parseFloat(getComputedStyle(agentBtn).paddingLeft),
        talkText: talkBtn.textContent.trim(),
      };
    });
    assert.ok(navOrder.agentRowIdx >= 0 && navOrder.treeIdx === navOrder.agentRowIdx + 1 && navOrder.talkIdx === navOrder.treeIdx + 1,
      "Expected Agent -> #ag-nav-tree -> Talk peer order: " + JSON.stringify(navOrder));
    assert.ok(Math.abs(navOrder.talkPadLeft - navOrder.agentPadLeft) <= 2,
      "Talk nav item must not be child-indented: " + JSON.stringify(navOrder));
    assert.equal(navOrder.talkText, "讨论室");

    // CR #76 ①: ui_goto({ page: "agent-talk" }) resolves to data-tab="talk"
    await gotoTab("link");
    const gotoMsg = await page.evaluate(() => window.__agHost?.ui_goto({ page: "agent-talk" }));
    assert.match(String(gotoMsg), /talk/, "ui_goto(agent-talk) must navigate to talk: " + gotoMsg);
    await page.waitForFunction(() => document.documentElement.dataset.tab === "talk");

    // Keyboard activation of Talk nav button
    await gotoTab("link");
    await page.locator('.navitem[data-tab="talk"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.documentElement.dataset.tab === "talk");
    await page.waitForSelector("#talk-lobby:visible");
    assert.equal(await page.locator("#talk-new").isVisible(), false, "#talk-new should be hidden while #talk-lobby is visible");
    // QA3 #95: narrow viewport (720x700) must also hide rail #talk-quick-new while lobby create form is open
    await page.setViewportSize({ width: 720, height: 700 });
    assert.equal(await page.locator("#talk-quick-new").isVisible(), false, "#talk-quick-new should be hidden at 720x700 while #talk-lobby is visible");
    assert.equal(await page.locator("#talk-new").isVisible(), false, "#talk-new should remain hidden at 720x700 while #talk-lobby is visible");
    await page.setViewportSize({ width: 1440, height: 900 });

    // Exercise both the default collapsed room and the in-flow picker.
    await page.fill("#talk-topic", "Top Align Check");
    await page.fill("#talk-name", "Host");
    await page.click("#talk-create-submit");
    await page.waitForSelector("#talk-side:visible");
    const measureRoom = () => page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      return { shelf:rect("#talk-shelf"), bar:rect(".talk-bar"), side:rect("#talk-side"), pane:rect("#talk-pane") };
    });
    const closed = await measureRoom();
    assert.equal(closed.shelf.width, 0);
    assert.equal(closed.shelf.height, 0);
    assert.ok(Math.abs(closed.bar.top - closed.side.top) <= 1, JSON.stringify(closed));
    await page.click("#talk-rooms-back");
    await page.waitForSelector("#talk-shelf:visible");
    const opened = await measureRoom();
    assert.ok(opened.side.height > 0 && opened.pane.width > 0, JSON.stringify(opened));
    assert.ok(Math.abs(opened.shelf.top - opened.side.top) <= 1, JSON.stringify(opened));
    assert.ok(Math.abs(opened.shelf.bottom - opened.side.bottom) <= 1, JSON.stringify(opened));
    assert.ok(opened.pane.left > closed.pane.left && opened.shelf.right <= opened.pane.left + 1, JSON.stringify(opened));
    await page.click("#talk-rooms-back");
    await page.waitForSelector("#talk-shelf", {state:"hidden"});

    // Kyin #89/#92: Topbar menu font size & global typography hierarchy guard
    const typo = await page.evaluate(() => {
      const menuSizes = [...document.querySelectorAll(".tb-menu-btn")]
        .filter((el) => getComputedStyle(el).display !== "none")
        .map((el) => parseFloat(getComputedStyle(el).fontSize));
      const talkH2 = parseFloat(getComputedStyle(document.getElementById("talk-heading")).fontSize);
      const talkMsg = parseFloat(getComputedStyle(document.getElementById("talk-message")).fontSize);
      return { minMenu: Math.min(...menuSizes), maxMenu: Math.max(...menuSizes), talkH2, talkMsg };
    });
    assert.ok(typo.minMenu >= 12.5 && typo.maxMenu <= 13.5, "Topbar menu font size out of 12.5-13.5px range: " + JSON.stringify(typo));
    assert.ok(typo.talkH2 >= 14.5 && typo.talkH2 <= 16.5, "Talk heading font size out of 14.5-16.5px range: " + JSON.stringify(typo));
    assert.ok(typo.talkMsg >= 12.5 && typo.talkMsg <= 14, "Talk message font size out of 12.5-14px range: " + JSON.stringify(typo));
    assert.ok(typo.talkH2 / typo.minMenu <= 1.35, "Heading/menu ratio too jarring: " + JSON.stringify(typo));
  }

  // ── 2) Transfer / Upgrade / Command Table 900x600 single-row toolbar ──
  {
    await page.setViewportSize({ width: 900, height: 600 });
    for (const tab of ["link", "upgrade", "cmds"]) {
      await gotoTab(tab);
      const bar = await page.evaluate(() => {
        const row = document.querySelector(".xfer-toolbar-main");
        const r = row.getBoundingClientRect();
        const kids = [...row.children]
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return getComputedStyle(el).display !== "none" && rect.width > 0 && rect.height >= 12;
          })
          .map((el) => {
            const rect = el.getBoundingClientRect();
            return { id: el.id || el.className, cy: Math.round(rect.top + rect.height / 2) };
          });
        const minCy = Math.min(...kids.map((k) => k.cy));
        const maxCy = Math.max(...kids.map((k) => k.cy));
        return {
          height: Math.round(r.height),
          rowSpread: maxCy - minCy,
          overflow: Math.round(row.scrollWidth - row.clientWidth),
          txMetaHidden: document.getElementById("tx-meta")?.hidden,
          hasTxEol: Boolean(document.getElementById("tx-eol")),
          hasTermBack: Boolean(document.getElementById("term-back-debug")),
        };
      });
      assert.ok(bar.height <= 42 && bar.rowSpread <= 6, `${tab} .xfer-toolbar-main wrapped at 900x600: ${JSON.stringify(bar)}`);
      assert.ok(bar.overflow <= 1, `${tab} .xfer-toolbar-main overflowed at 900x600: ${JSON.stringify(bar)}`);
      assert.equal(bar.txMetaHidden, true, "#tx-meta should be hidden when input is empty");
      assert.equal(bar.hasTxEol, false, "duplicate #tx-eol must not exist");
      assert.equal(bar.hasTermBack, false, "duplicate #term-back-debug must not exist");
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  // ── 3) #29 + CR #119 ③ + QA3 #122: Skill/MCP, Runtime & Scope inline summary buttons:
  //       mouse + Enter + Space must ACTUALLY trigger click / checkbox change AND never toggle <details> ──
  {
    await gotoTab("agent");
    if (await page.locator(".agentpane").isHidden()) await page.click("#tb-params");
    for (const [btnSel, detSel, hitKey] of [
      ["#ag-skill-refresh", "details:has(#ag-skill-refresh)", "__skillsRefreshHits"],
      ["#ag-mcp-refresh", "details:has(#ag-mcp-refresh)", "__mcpRefreshHits"],
    ]) {
      const det = page.locator(detSel);
      for (const initOpen of [false, true]) {
        await det.evaluate((el, o) => { el.open = o; }, initOpen);
        const beforeClick = await page.evaluate((k) => window[k] || 0, hitKey);
        await page.click(btnSel);
        await page.waitForFunction(([k, prev]) => (window[k] || 0) > prev, [hitKey, beforeClick]);
        assert.equal(await det.evaluate((el) => el.open), initOpen, `${btnSel} click toggled <details open=${initOpen}>`);
        for (const key of ["Enter", "Space"]) {
          const beforeKey = await page.evaluate((k) => window[k] || 0, hitKey);
          await page.locator(btnSel).focus();
          await page.keyboard.press(key);
          await page.waitForFunction(([k, prev]) => (window[k] || 0) > prev, [hitKey, beforeKey]);
          assert.equal(await det.evaluate((el) => el.open), initOpen, `${btnSel} ${key} toggled <details open=${initOpen}>`);
        }
      }
    }

    // Runtime inline summary button (#rt-group-add)
    await gotoTab("runtime");
    if (await page.locator('.parampane[data-param="runtime"]').isHidden()) await page.click("#tb-params");
    await page.locator("#rt-advanced").evaluate((el) => { el.open = true; });
    const rtDet = page.locator("details.rt-sub:has(#rt-group-add)");
    for (const initOpen of [false, true]) {
      await rtDet.evaluate((el, o) => { el.open = o; }, initOpen);
      await page.click("#rt-group-add");
      assert.equal(await rtDet.evaluate((el) => el.open), initOpen, `#rt-group-add click toggled <details open=${initOpen}>`);
      await page.locator("#rt-group-add").focus();
      await page.keyboard.press("Space");
      assert.equal(await rtDet.evaluate((el) => el.open), initOpen, `#rt-group-add Space toggled <details open=${initOpen}>`);
    }

    // Scope inline summary checkbox (#sc-meas-auto): click & Space MUST flip checked + fire change without toggling <details>
    await gotoTab("scope");
    if (await page.locator('.parampane[data-param="scope"]').isHidden()) await page.click("#tb-params");
    const scDet = page.locator("details:has(#sc-meas)");
    await page.evaluate(() => {
      window.__scMeasChanges = 0;
      document.getElementById("sc-meas-auto")?.addEventListener("change", () => { window.__scMeasChanges += 1; });
    });
    for (const initOpen of [false, true]) {
      await scDet.evaluate((el, o) => { el.open = o; }, initOpen);
      const c0 = await page.evaluate(() => window.__scMeasChanges);
      const checked0 = await page.isChecked("#sc-meas-auto");
      await page.locator("#sc-meas-auto").focus();
      await page.keyboard.press("Space");
      assert.equal(await page.isChecked("#sc-meas-auto"), !checked0, `#sc-meas-auto Space failed to flip checked (open=${initOpen})`);
      assert.equal(await page.evaluate(() => window.__scMeasChanges), c0 + 1, `#sc-meas-auto Space failed to fire change (open=${initOpen})`);
      assert.equal(await scDet.evaluate((el) => el.open), initOpen, `#sc-meas-auto Space toggled parent <details open=${initOpen}>`);
      // Toggle back via mouse click
      await page.click("#sc-meas-auto");
      assert.equal(await page.isChecked("#sc-meas-auto"), checked0);
      assert.equal(await scDet.evaluate((el) => el.open), initOpen);
    }
  }

  // ── 4) #30 & #31 (V5 REQ-04 OpenCode flat '+'): Right panel 292/293/294px zero squeeze/overlap + Session A/B isolation ──
  {
    await gotoTab("agent");
    if (await page.locator(".agentpane").isHidden()) await page.click("#tb-params");
    await page.evaluate(() => {
      window.__agHost?.ui_show_text({ title: "alpha.txt", text: "alpha content" }, { session: "v4-a" });
    });
    await page.waitForSelector('.ag-split-tabwrap[data-agp-wrap="editor"]');
    await page.evaluate(() => {
      window.__agHost?.inspector_open({ view: "preview", path: "readme.md" }, { session: "v4-a" });
    });
    await page.waitForSelector('.ag-split-tabwrap[data-agp-wrap="preview"]');

    for (const pw of [292, 293, 294]) {
      await page.evaluate((w) => document.documentElement.style.setProperty("--param-w", w + "px"), pw);
      await page.waitForTimeout(40);
      const metrics = await page.evaluate(() => {
        const pane = document.querySelector(".agentpane");
        const nested = pane.querySelectorAll("button button, button [role='button']").length;
        const overflow = [pane, pane.querySelector(".ag-split-bar"), pane.querySelector(".agppane:not([hidden])")]
          .filter(Boolean).map((el) => el.scrollWidth - el.clientWidth);
        const badClose = [];
        for (const wrap of pane.querySelectorAll(".ag-split-tabwrap")) {
          const clEl = wrap.querySelector(".agptab-close");
          if (!clEl) continue;
          const wr = wrap.getBoundingClientRect();
          const sp = wrap.querySelector(".ag-split-tab > span").getBoundingClientRect();
          const cl = clEl.getBoundingClientRect();
          if (cl.right > wr.right + 1 || cl.left < wr.left - 1 || cl.left < sp.right - 1) {
            badClose.push({ wrap: wrap.dataset.agpWrap, wr, sp, cl });
          }
        }
        return { nested, overflow, badClose };
      });
      assert.equal(metrics.nested, 0, `Nested button found at ${pw}px`);
      assert.ok(metrics.overflow.every((n) => n <= 1), `Overflow at ${pw}px: ${JSON.stringify(metrics.overflow)}`);
      assert.deepEqual(metrics.badClose, [], `Close button overlap/squeeze at ${pw}px`);
    }
    await page.evaluate(() => document.documentElement.style.removeProperty("--param-w"));

    await page.click('#ag-split-tabs [data-agp="editor"]');
    await page.fill("#ag-tx-body", "draft only for alpha");
    await page.locator("#ag-nav-tree .sess").filter({ hasText: "Session Beta" }).click();
    await page.waitForSelector('#ag-split-tabs [data-agp="skills"].active');
    assert.equal(await page.locator('#ag-split-tabs [data-agp="editor"]').count(), 0, "Session Beta must not inherit Session Alpha open editor tab");
    await page.click("#ag-split-add");
    await page.click('#ag-split-picker [data-pick-view="editor"]');
    assert.equal(await page.inputValue("#ag-tx-body"), "", "Session Beta must not inherit Session Alpha editor draft");
    await page.locator("#ag-nav-tree .sess").filter({ hasText: "Session Alpha" }).click();
    await page.waitForFunction(() => document.getElementById("ag-tx-body")?.value === "draft only for alpha");
  }

  // ── 5) #32: Approval button 0 -> parent+child pending -> 0 hidden & out of Tab order ──
  {
    const btn = page.locator("#ag-approval-open");
    assert.equal(await btn.isVisible(), false, "#ag-approval-open must be hidden when pending count is 0");
    assert.equal(await btn.getAttribute("data-count"), "0");
    const inTabOrderZero = await page.evaluate(() => {
      const el = document.getElementById("ag-approval-open");
      return !el.hidden && el.offsetParent !== null && el.tabIndex >= 0;
    });
    assert.equal(inTabOrderZero, false, "#ag-approval-open must be out of Tab order at 0");

    await page.evaluate(() => {
      window.__emitAgent("approval", { session: "v4-a", id: 901, tool: "local_run", args: { cmd: "echo parent" } });
      window.__emitAgent("approval", { session: "v4-b", id: 902, tool: "workspace_edit", args: { path: "a.txt" } });
    });
    await page.waitForSelector("#ag-approval-open:visible");
    assert.equal(await btn.getAttribute("data-count"), "2");
    assert.equal(await page.locator("#ag-approval-open .ag-approval-badge").textContent(), "2");
    const tip = (await btn.getAttribute("data-tip")) || (await btn.getAttribute("title")) || (await btn.getAttribute("aria-label"));
    assert.match(tip || "", /待审批 \(2\)|Pending approvals \(2\)/);

    await btn.click();
    const ac = page.locator("#ag-approval-center");
    await ac.waitFor();
    await ac.locator('[data-control="allow-901"]').click();
    await ac.locator('[data-control="confirm"]').click();
    await ac.locator('[data-control="deny-902"]').click();
    await ac.locator('[data-control="confirm"]').click();
    await page.keyboard.press("Escape");
    await page.waitForSelector("#ag-approval-open", { state: "hidden" });
    assert.equal(await btn.getAttribute("data-count"), "0");
  }

  // ── 6) CR #76 ②: Live Chart splitter drag does NOT rebuild; hidden theme change refreshes once onShow ──
  {
    await gotoTab("chart");
    await page.waitForSelector("#ch-demo");
    await page.click("#ch-demo");
    await page.waitForSelector("#chart-box .u-wrap");
    await page.click("#ch-pause"); // pause sampling while keeping active demo dataset mounted
    await page.evaluate(() => {
      window.__v4ChartWrap = document.querySelector("#chart-box .u-wrap");
    });
    // Mutating unrelated root.style (--param-w splitter drag) must NOT rebuild chart!
    await page.evaluate(() => document.documentElement.style.setProperty("--param-w", "316px"));
    await page.waitForTimeout(120);
    const sameAfterDrag = await page.evaluate(() => document.querySelector("#chart-box .u-wrap") === window.__v4ChartWrap);
    assert.equal(sameAfterDrag, true, "Dragging splitter (--param-w) must NOT rebuild live-chart");
    await page.evaluate(() => document.documentElement.style.removeProperty("--param-w"));

    // Switch away to link, change theme Light -> Dark, return to chart -> must rebuild ONCE onShow!
    await gotoTab("link");
    await page.evaluate(() => {
      const r = document.documentElement;
      r.setAttribute("data-theme", "dark");
      r.setAttribute("data-resolved-theme", "dark");
      r.setAttribute("data-preset", "nord");
    });
    await page.waitForTimeout(80);
    const stillOldWhileHidden = await page.evaluate(() => document.querySelector("#chart-box .u-wrap") === window.__v4ChartWrap);
    assert.equal(stillOldWhileHidden, true, "Hidden chart must defer theme rebuild until onShow");
    await gotoTab("chart");
    await page.waitForFunction(() => {
      const cur = document.querySelector("#chart-box .u-wrap");
      return cur && cur !== window.__v4ChartWrap;
    });
    await page.click("#ch-demo"); // stop demo cleanly before scope/contrast sections

    // CR #119 ①: Scope waveform X-zoom preservation across shot->away->theme->shot->wave AND full-range reset on new acquisition
    await gotoTab("scope");
    if (await page.locator('.parampane[data-param="scope"]').isHidden()) await page.click("#tb-params");
    await page.fill("#sc-host", "127.0.0.1");
    await page.click("#sc-open");
    await page.waitForFunction(() => (document.getElementById("sc-state")?.textContent || "").includes("RIGOL"));
    await page.click("#sc-wave");
    await page.waitForFunction(() => document.getElementById("sc-plot")?.__uplot?.scales?.x?.max === 10);
    // Zoom into [2, 6] on frame 1 (0..10)
    await page.evaluate(() => {
      const u = document.getElementById("sc-plot").__uplot;
      u.setScale("x", { min: 2, max: 6 });
      window.__v4ScopeWrap = document.querySelector("#sc-plot .u-wrap");
    });
    // Switch to screenshot mode -> leave scope -> change theme dark->light -> return to shot -> switch back to wave
    await page.click("#sc-shot-btn");
    await page.waitForSelector("#sc-shot:not([hidden])");
    await gotoTab("link");
    await page.evaluate(() => {
      const r = document.documentElement;
      r.setAttribute("data-theme", "light");
      r.setAttribute("data-resolved-theme", "light");
      r.setAttribute("data-preset", "paper");
    });
    await gotoTab("scope");
    // Still in screenshot mode: plot not rebuilt yet
    const scopeStillOldInShot = await page.evaluate(() => document.querySelector("#sc-plot .u-wrap") === window.__v4ScopeWrap);
    assert.equal(scopeStillOldInShot, true, "Scope should stay on screenshot until wave view activates");
    // Activate wave view -> single theme refresh preserving zoomed [2, 6]
    await page.click("#sc-view-wave");
    await page.waitForFunction(() => {
      const cur = document.querySelector("#sc-plot .u-wrap");
      return cur && cur !== window.__v4ScopeWrap;
    });
    const zoomedScale = await page.evaluate(() => {
      const s = document.getElementById("sc-plot").__uplot.scales.x;
      return { min: s.min, max: s.max };
    });
    assert.deepEqual(zoomedScale, { min: 2, max: 6 }, "Same-waveform theme refresh must preserve X zoom range [2, 6]");
    // Trigger new acquisition (frame 2: 0..50) -> MUST reset to full new span [0, 50], NEVER stick at [2, 6]!
    await page.click("#sc-wave");
    await page.waitForFunction(() => document.getElementById("sc-plot")?.__uplot?.scales?.x?.max === 50);
    const newAcqScale = await page.evaluate(() => {
      const s = document.getElementById("sc-plot").__uplot.scales.x;
      return { min: s.min, max: s.max };
    });
    assert.deepEqual(newAcqScale, { min: 0, max: 50 }, "New scope acquisition must reset to full new X span [0, 50]");
  }

  // ── 7) QA2 #82 Bidirectional Contrast Matrix (Paper + Nord, 1280x800, 100%, glass OFF) ──
  {
    await page.setViewportSize({ width: 1280, height: 800 });
    const setAppearance = (attrs) => page.evaluate((a) => {
      const r = document.documentElement;
      for (const [k, v] of Object.entries(a)) {
        if (v == null) r.removeAttribute(k);
        else r.setAttribute(k, String(v));
      }
    }, attrs);

    // Seed visible #sq-log .nox line and visible error #usb-cap-state before measuring
    await gotoTab("seq");
    await page.waitForSelector('#sq-logbox [data-dock-tab="logs"]');
    if (await page.locator("#sq-log").isHidden()) {
      await page.click('#sq-logbox [data-dock-tab="logs"]');
    }
    await page.evaluate(() => {
      const log = document.getElementById("sq-log");
      if (log && !log.querySelector(".nox")) {
        log.classList.add("lognum", "with-no");
        log.innerHTML = '<div class="rxline"><span class="nox">1</span><span class="rxtx l">Step ok</span></div>';
      }
    });
    await gotoTab("usb");
    await page.evaluate(() => {
      const el = document.getElementById("usb-cap-state");
      if (el) {
        el.textContent = "未安装 USBPcap";
        el.style.color = "hsl(var(--destructive))";
      }
    });
    // Ensure chart empty state is visible for .ch-empty-eyebrow check
    await gotoTab("chart");
    await page.click("#ch-clear");
    await page.waitForSelector(".ch-empty-eyebrow:visible");

    const palettes = [
      { name: "paper", attrs: { "data-theme": "light", "data-resolved-theme": "light", "data-preset": "paper", "data-glass": "0", "data-scene": null } },
      { name: "nord", attrs: { "data-theme": "dark", "data-resolved-theme": "dark", "data-preset": "nord", "data-glass": "0", "data-scene": null } },
    ];
    const targets = [
      { tab: "flash", param: true, sel: "#fl-erase", label: "#fl-erase (.btn.danger)" },
      { tab: "chart", param: false, sel: "#ch-clear", label: "#ch-clear (.btn.danger)" },
      { tab: "batch", param: false, sel: "#bt-clear", label: "#bt-clear (.btn.danger)" },
      { tab: "usb", param: false, sel: "#usb-cap-state", label: "#usb-cap-state (error)" },
      { tab: "seq", param: false, sel: "#sq-log .nox", label: "#sq-log .nox" },
      { tab: "chart", param: false, sel: ".ch-empty-eyebrow", label: ".ch-empty-eyebrow" },
      { tab: "env", param: false, sel: ".env-opt-badge", label: ".env-opt-badge" },
      { tab: "link", param: false, sel: '#xfer-work-mode > label:not(:has(input:checked))', label: "inactive .seg > label" },
    ];
    for (const pal of palettes) {
      await setAppearance(pal.attrs);
      for (const item of targets) {
        await gotoTab(item.tab);
        if (item.param && await page.locator(`.parampane[data-param="${item.tab}"]`).isHidden()) {
          await page.click("#tb-params");
        }
        const cr = await measureContrast(item.sel);
        assert.ok(cr !== null && cr >= 4.5, `[${pal.name}] ${item.label} contrast ${cr} < 4.5`);
      }
    }

    // ── 8) All 22 pages live theme / accent / glass / autumn scene matrix without reload ──
    await page.setViewportSize({ width: 1440, height: 900 });
    await setAppearance({ "data-theme": "light", "data-resolved-theme": "light", "data-preset": "mint", "data-glass": "0", "data-scene": null });
    const mintBg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--surface-1").trim());
    await setAppearance({ "data-theme": "dark", "data-resolved-theme": "dark", "data-preset": "nord", "data-glass": "0", "data-scene": null });
    const nordBg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--surface-1").trim());
    assert.notEqual(mintBg, nordBg, "Switching Light Mint -> Dark Nord must update surface tokens");

    const priBefore = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--primary").trim());
    await page.click("#tb-settings");
    await page.waitForSelector("#settings-modal:not([hidden])");
    await page.click('#settings-modal .modalnav button[data-set="theme"]');
    await page.waitForSelector("#ts-accents button");
    await page.locator('#ts-accents button[data-accent="rose"], #ts-accents button[data-accent="amber"], #ts-accents button').nth(2).click();
    await page.keyboard.press("Escape");
    await page.waitForSelector("#settings-modal", { state: "hidden" });
    const priAfter = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--primary").trim());
    assert.notEqual(priBefore, priAfter, "Changing accent alone must update --primary live");

    // Glass ON + Autumn scene across ALL 21 non-exempt pages (kb WebView2 stays solid!)
    await setAppearance({ "data-glass": "1", "data-scene": "autumn" });
    const glassTargets = {
      link: ".shellcard .toolbar",
      usb: "#usb-trace",
      agent: '.workpane[data-work="agent"] > .framebox.agentbox',
      talk: "#talk-side",
      upgrade: ".shellcard .toolbar",
      flash: '.workpane[data-work="flash"]',
      files: '.workpane[data-work="files"]',
      runtime: '.workpane[data-work="runtime"]',
      env: '.workpane[data-work="env"]',
      cmds: ".shellcard .toolbar",
      adb: ".adbsection",
      debug: '.workpane[data-work="debug"]',
      scope: ".scopestage",
      logic: '.workpane[data-work="logic"]',
      capture: "#cap-view",
      chart: ".ch-stage",
      seq: ".seqcanvas",
      batch: ".bted",
      calc: ".calcview",
      datacalc: ".dcsection",
      ocr: ".ocr-drop",
    };
    const alphaOf = (sel) => page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const bg = getComputedStyle(el).backgroundColor;
      const m = bg.match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/);
      if (m) return m[1] == null ? 1 : Number(m[1]);
      const m2 = bg.match(/\/\s*([\d.]+)\)/);
      return m2 ? Number(m2[1]) : 1;
    }, sel);

    for (const tab of ALL_22_PAGES) {
      await gotoTab(tab);
      if (tab === "kb") {
        const kbAlpha = await alphaOf('.workpane[data-work="kb"]');
        assert.ok(kbAlpha >= 0.99, `WebView2 kb pane must stay solid in glass mode, got alpha=${kbAlpha}`);
      } else {
        const sel = glassTargets[tab];
        const a = await alphaOf(sel);
        assert.ok(a !== null && a < 0.99, `Glass transparency broken on ${tab} (${sel}): alpha=${a}`);
      }
    }

    // Glass OFF restores solid surfaces
    await setAppearance({ "data-glass": "0", "data-scene": null });
    await gotoTab("usb");
    const solidUsbAlpha = await alphaOf("#usb-trace");
    assert.ok(solidUsbAlpha >= 0.99, `Expected solid #usb-trace with glass=0, got alpha=${solidUsbAlpha}`);
  }

  assert.deepEqual(errors, [], `Unexpected pageerror(s): ${errors.join("; ")}`);
  await page.close();
  console.log(JSON.stringify({ ok: true, suite: "v4-theme-and-layout", pagesVerified: ALL_22_PAGES.length }));
} finally {
  await browser?.close();
  await server.close();
}
