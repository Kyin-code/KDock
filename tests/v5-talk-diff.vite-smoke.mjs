import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild, createServer } from "vite";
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
let tmpBuildDir = "";
let staticServer = null;

try {
  await server.listen();
  const address = server.httpServer.address();
  const port = typeof address === "object" && address ? address.port : 1471;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(`http://127.0.0.1:${port}/tests/all-pages.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.allPagesReady === "1");

  // Mount Talk #3 read-only diff drawer with controllable mock invoke covering T4 (4->27), T5, T6, R2 races & 4 themes!
  await page.evaluate(async () => {
    const langListeners = new Set();
    window.kdockOnLang = (fn) => {
      langListeners.add(fn);
      return () => langListeners.delete(fn);
    };
    window.kdockSetLang = (lang) => {
      document.documentElement.dataset.lang = lang;
      for (const fn of langListeners) fn(lang);
    };

    const { createTalkDiffDrawer } = await import("/src/agent-talk-diff.js");
    const host = document.createElement("div");
    host.id = "talk-diff-smoke-host";
    host.style.cssText = "position:fixed;inset:24px;z-index:9999;background:var(--surface-0, #161b22);";
    document.body.appendChild(host);

    window.__talkDiffState = {
      roomId: "room-A",
      members: [
        { id: 1, name: "Kyin", kind: "host", online: true },
        { id: 11, name: "UI/UX龙娘", kind: "agent", online: true },
        { id: 4, name: "CR龙娘", kind: "agent", online: true },
      ],
      inserted: [],
      sendCalls: 0,
      invokeLog: [],
      resolvers: new Map(),
      deferSlowA: false,
      deferListForRoot: "",
      failListForRoot: "",
    };

    const ROOT_MAIN = "D:\\KDock\\KDock";
    const ROOT_WT = "D:\\KDock\\KDock\\.worktrees\\frontend-tools";

    // True 4 -> 27 compound diff with 2 separated hunks (hunk 1: line 1 mod; hunk 2: line 3 -> 24 lines)
    const FOUR_LINES = [
      "const title = 'v1';",
      "const sameLine = true;",
      "const oldAlpha = 1;",
      "const footer = 0;",
    ].join("\n");
    const TWENTY_SEVEN_LINES = [
      "const title = 'v2';",
      "const sameLine = true;",
      ...Array.from({ length: 24 }, (_, i) => `const expandedLine_${i + 1} = ${i + 1};`),
      "const footer = 0;",
    ].join("\n");

    const mockInvoke = (cmd, args) => {
      const req = args?.request || {};
      window.__talkDiffState.invokeLog.push({ cmd, op: req.op, roomId: req.roomId, root: req.root || "", path: req.path || "" });
      if (cmd === "agent_talk" && req.op === "send") {
        window.__talkDiffState.sendCalls++;
        return Promise.resolve({ ok: true });
      }
      if (cmd !== "agent_talk") return Promise.resolve(null);

      // Controllable error / special-state overrides for T6
      const override = window.__talkDiffState.nextOverride;
      if (override && (!override.op || override.op === req.op)) {
        window.__talkDiffState.nextOverride = null;
        if (override.reject) return Promise.reject(override.reject);
        return Promise.resolve(override.resolve);
      }

      if (req.op === "diffList") {
        const chosenRoot = req.root || ROOT_MAIN;
        if (window.__talkDiffState.failListForRoot && chosenRoot === window.__talkDiffState.failListForRoot) {
          return Promise.reject("diffRoot");
        }
        if (window.__talkDiffState.deferListForRoot && chosenRoot === window.__talkDiffState.deferListForRoot) {
          return new Promise((res) => {
            window.__talkDiffState.resolvers.set(`list:${chosenRoot}`, () => res({
              git: true,
              root: chosenRoot,
              branch: "slow-wt-branch",
              roots: [ROOT_MAIN, ROOT_WT],
              files: [{ path: "src/late-wt.js", xy: " M", status: "modified", staged: false, unstaged: true }],
              truncated: false,
            }));
          });
        }
        if (req.roomId === "room-B") {
          return Promise.resolve({
            git: true,
            root: "D:\\OtherRepo",
            branch: "room-b-branch",
            roots: ["D:\\OtherRepo"],
            files: [{ path: "roomB/only.js", xy: " M", status: "modified", staged: false, unstaged: true }],
            truncated: false,
          });
        }
        if (chosenRoot === ROOT_WT) {
          return Promise.resolve({
            git: true,
            root: ROOT_WT,
            branch: "opt/frontend-tools",
            roots: [ROOT_MAIN, ROOT_WT],
            files: [
              { path: "src/wt file.js", xy: " M", status: "modified", staged: false, unstaged: true },
            ],
            truncated: false,
          });
        }
        return Promise.resolve({
          git: true,
          root: ROOT_MAIN,
          branch: "main",
          roots: [ROOT_MAIN, ROOT_WT],
          files: [
            { path: "src/my dir/panel view.js", xy: " M", status: "modified", staged: false, unstaged: true },
            { path: "src/slow-a.js", xy: " D", status: "deleted", staged: false, unstaged: true },
            { path: "src/fast-b.js", xy: " A", status: "added", staged: true, unstaged: false },
          ],
          truncated: false,
        });
      }

      if (req.op === "diffFile") {
        if (req.path === "src/slow-a.js" && window.__talkDiffState.deferSlowA) {
          return new Promise((res) => {
            window.__talkDiffState.resolvers.set(`slow-a:${req.roomId}`, () => res({
              path: "src/slow-a.js",
              root: req.root || ROOT_MAIN,
              leftLabel: "HEAD",
              rightLabel: "Working Tree",
              leftText: "SLOW_A_OLD",
              rightText: "SLOW_A_NEW",
              leftMissing: false,
              rightMissing: false,
              binary: false,
              tooLarge: false,
            }));
          });
        }
        if (req.path === "src/fast-b.js") {
          return Promise.resolve({
            path: "src/fast-b.js",
            root: req.root || ROOT_MAIN,
            leftLabel: "HEAD",
            rightLabel: "Working Tree",
            leftText: "",
            rightText: "FAST_B_LINE_1\nFAST_B_LINE_2",
            leftMissing: true,
            rightMissing: false,
            binary: false,
            tooLarge: false,
          });
        }
        if (req.path === "roomB/only.js") {
          return Promise.resolve({
            path: "roomB/only.js",
            root: "D:\\OtherRepo",
            leftLabel: "HEAD",
            rightLabel: "Working Tree",
            leftText: "roomB_old",
            rightText: "roomB_new",
            leftMissing: false,
            rightMissing: false,
            binary: false,
            tooLarge: false,
          });
        }
        if (req.path === "src/wt file.js") {
          return Promise.resolve({
            path: "src/wt file.js",
            root: ROOT_WT,
            leftLabel: "HEAD",
            rightLabel: "Working Tree",
            leftText: "wt_old_1\nwt_same",
            rightText: "wt_new_1\nwt_same",
            leftMissing: false,
            rightMissing: false,
            binary: false,
            tooLarge: false,
          });
        }
        return Promise.resolve({
          path: "src/my dir/panel view.js",
          root: req.root || ROOT_MAIN,
          leftLabel: "HEAD",
          rightLabel: "Working Tree",
          leftText: FOUR_LINES,
          rightText: TWENTY_SEVEN_LINES,
          leftMissing: false,
          rightMissing: false,
          binary: false,
          tooLarge: false,
        });
      }
      return Promise.resolve(null);
    };

    const drawer = createTalkDiffDrawer({
      mountEl: host,
      getRoomId: () => window.__talkDiffState.roomId,
      getMembers: () => window.__talkDiffState.members,
      onInsertLineComment: (snippet, meta) => {
        window.__talkDiffState.inserted.push({ snippet, meta });
      },
      invoke: mockInvoke,
    });
    window.__talkDiffDrawer = drawer;
    await drawer.open();
  });

  await page.waitForSelector(".atd-drawer:not([hidden]) .atd-row");
  await page.waitForSelector("svg.atd-ribbons path.atd-ribbon", { timeout: 5000 });

  // =========================================================================
  // T4: Read-only CLion diff, TRUE 4->27 natural rhythm, seam line numbers,
  //     5 HL modes, read-only worktree switch, zero toolbar overflow (zh/en)
  // =========================================================================
  const t4Audit = await page.evaluate(() => {
    const drawer = document.querySelector(".atd-drawer");
    const body = drawer.querySelector(".atd-diff-body");
    const lRows = drawer.querySelectorAll(".atd-left .atd-row");
    const rRows = drawer.querySelectorAll(".atd-right .atd-row");
    const lCode = lRows[0]?.querySelector(".atd-code")?.getBoundingClientRect();
    const lLn = lRows[0]?.querySelector(".atd-ln")?.getBoundingClientRect();
    const rLn = rRows[0]?.querySelector(".atd-ln")?.getBoundingClientRect();
    const rCode = rRows[0]?.querySelector(".atd-code")?.getBoundingClientRect();
    return {
      readonlyAttr: drawer.dataset.readonly,
      editableInBody: body.querySelectorAll("input, textarea, [contenteditable='true']").length,
      transferArrows: drawer.querySelectorAll(".btd-arrow").length,
      leftCount: lRows.length,
      rightCount: rRows.length,
      blankSpacerCells: drawer.querySelectorAll(".cmp-empty-cell").length,
      ribbons: drawer.querySelectorAll("svg.atd-ribbons path.atd-ribbon").length,
      leftLnAdjacentToSeam: Boolean(lLn && lCode && lLn.left >= lCode.right - 2),
      rightLnAdjacentToSeam: Boolean(rLn && rCode && rCode.left >= rLn.right - 2),
      hunkPos: drawer.querySelector(".atd-hunk-pos")?.textContent?.trim(),
      worktreeOptions: drawer.querySelectorAll(".atd-root-select option").length,
    };
  });
  assert.equal(t4Audit.readonlyAttr, "1");
  assert.equal(t4Audit.editableInBody, 0, "diff body must be strictly read-only");
  assert.equal(t4Audit.transferArrows, 0, "read-only drawer must have 0 transfer arrows");
  assert.equal(t4Audit.leftCount, 4, "left must keep natural line count (4)");
  assert.equal(t4Audit.rightCount, 27, "right must keep natural 4->27 line count (27)");
  assert.equal(t4Audit.blankSpacerCells, 0, "must NOT inject blank spacer cells");
  assert.equal(t4Audit.ribbons, 2, "expected 2 separated hunk ribbons");
  assert.equal(t4Audit.leftLnAdjacentToSeam, true);
  assert.equal(t4Audit.rightLnAdjacentToSeam, true);
  assert.equal(t4Audit.hunkPos, "1 / 2");
  assert.equal(t4Audit.worktreeOptions, 2);

  // =========================================================================
  // Four-Theme WCAG AA >= 4.5 Contrast Audit (Paper, Nord, Summer glass, Whale glass)
  // Audits BOTH active & inactive file rows, badges, stats, inline `.atd-hl`, line numbers
  // =========================================================================
  const themeSpecs = [
    { name: "paper", theme: "light", preset: "paper", glass: "0", scene: "off" },
    { name: "nord", theme: "dark", preset: "nord", glass: "0", scene: "off" },
    { name: "summer-glass", theme: "light", preset: "porcelain", glass: "1", scene: "summer" },
    { name: "whale-glass", theme: "dark", preset: "mocha", glass: "1", scene: "whale" },
  ];
  const themeContrast = {};
  for (const spec of themeSpecs) {
    await page.evaluate((s) => {
      const r = document.documentElement;
      r.dataset.resolvedTheme = s.theme;
      r.dataset.preset = s.preset;
      r.dataset.glass = s.glass;
      r.dataset.scene = s.scene;
    }, spec);
    await page.waitForTimeout(40);
    const ratios = await page.evaluate(() => {
      const parseColor = (str) => {
        if (!str || str === "transparent") return [0, 0, 0, 0];
        const srgb = /color\(\s*srgb\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)(?:\s*\/\s*([\d.eE+-]+))?\s*\)/.exec(str);
        if (srgb) {
          return [
            Math.max(0, Math.min(255, Number(srgb[1]) * 255)),
            Math.max(0, Math.min(255, Number(srgb[2]) * 255)),
            Math.max(0, Math.min(255, Number(srgb[3]) * 255)),
            srgb[4] === undefined ? 1 : Number(srgb[4]),
          ];
        }
        const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/.exec(str);
        if (!m) return [0, 0, 0, 0];
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      };
      const blendOver = (fg, bg) => {
        const a = fg[3];
        if (a >= 0.999) return [fg[0], fg[1], fg[2], 1];
        return [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
          1,
        ];
      };
      const effectiveBg = (el) => {
        const stack = [];
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const c = parseColor(getComputedStyle(cur).backgroundColor);
          if (c[3] > 0) stack.push(c);
          if (c[3] >= 0.999) break;
        }
        const rootDark = document.documentElement.dataset.resolvedTheme === "dark";
        let acc = rootDark ? [18, 22, 30, 1] : [255, 255, 255, 1];
        for (let i = stack.length - 1; i >= 0; i--) acc = blendOver(stack[i], acc);
        return acc;
      };
      const relLum = ([r, g, b]) => {
        const lin = [r, g, b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      };
      const contrastOf = (el) => {
        if (!el) return null;
        const bg = effectiveBg(el);
        const fgRaw = parseColor(getComputedStyle(el).color);
        const fg = blendOver(fgRaw, bg);
        const l1 = Math.max(relLum(fg), relLum(bg));
        const l2 = Math.min(relLum(fg), relLum(bg));
        return Number(((l1 + 0.05) / (l2 + 0.05)).toFixed(2));
      };

      const targets = {
        roBadge: document.querySelector(".atd-ro-badge"),
        branchBadge: document.querySelector(".atd-branch-badge"),
        activeFileBase: document.querySelector(".atd-file-item.active .atd-file-base"),
        activeFileDir: document.querySelector(".atd-file-item.active .atd-file-dir"),
        activeModBadge: document.querySelector(".atd-file-item.active .atd-status-badge.mod"),
        inactiveFileDir: document.querySelector(".atd-file-item:not(.active) .atd-file-dir"),
        inactiveDelBadge: document.querySelector(".atd-file-item:not(.active) .atd-status-badge.del"),
        inactiveAddBadge: document.querySelector(".atd-file-item:not(.active) .atd-status-badge.add"),
        statAdd: document.querySelector(".atd-stat-add"),
        statDel: document.querySelector(".atd-stat-del"),
        statMod: document.querySelector(".atd-stat-mod"),
        hunkPos: document.querySelector(".atd-hunk-pos"),
        lineNo: document.querySelector(".atd-row.mod .atd-ln"),
        inlineHl: document.querySelector(".atd-row.mod .atd-hl"),
      };
      const out = {};
      for (const [k, el] of Object.entries(targets)) out[k] = contrastOf(el);
      return out;
    });
    themeContrast[spec.name] = ratios;
    for (const [k, ratio] of Object.entries(ratios)) {
      assert.ok(ratio !== null && ratio >= 4.5, `[theme=${spec.name}] ${k} contrast ${ratio} < 4.5`);
    }
  }
  // Restore default dark theme
  await page.evaluate(() => {
    const r = document.documentElement;
    r.dataset.resolvedTheme = "dark";
    r.dataset.preset = "obsidian";
    r.dataset.glass = "0";
    r.dataset.scene = "off";
  });

  // Switching all 5 highlight granularities must NEVER alter diff count
  for (const mode of ["split", "char", "line", "none", "word"]) {
    await page.selectOption(".atd-hl-select", mode);
    assert.equal(await page.locator(".atd-hunk-pos").textContent(), "1 / 2", `HL=${mode} altered change count`);
  }

  // Toolbar zero horizontal overflow at 1440x900 & 1366x768 in BOTH zh & en
  const toolbarFit = {};
  for (const lang of ["zh", "en"]) {
    await page.evaluate((l) => window.kdockSetLang(l), lang);
    for (const [w, h] of [[1440, 900], [1366, 768]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(50);
      const m = await page.evaluate(() => {
        const bar = document.querySelector(".atd-toolbar");
        return { scrollW: bar.scrollWidth, clientW: bar.clientWidth };
      });
      assert.ok(m.scrollW <= m.clientW + 1, `atd-toolbar overflow [${lang}] at ${w}x${h}: ${m.scrollW} > ${m.clientW}`);
      toolbarFit[`${lang}@${w}x${h}`] = m;
    }
  }
  await page.evaluate(() => window.kdockSetLang("zh"));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(50);

  // Multi-worktree read-only switch loads second worktree's file list
  await page.selectOption(".atd-root-select", "D:\\KDock\\KDock\\.worktrees\\frontend-tools");
  await page.waitForSelector('.atd-file-item[data-atd-path="src/wt file.js"].active');
  // Switch back to main root
  await page.selectOption(".atd-root-select", "D:\\KDock\\KDock");
  await page.waitForSelector('.atd-file-item[data-atd-path="src/my dir/panel view.js"].active');

  // =========================================================================
  // T5: Line-number click prefills `@UI/UX龙娘 src/my dir/panel view.js:L3 `
  //     AND explicit "No @mention" ("") persists across HL/lang/member refresh!
  //     NEVER auto-sends; Esc closes without sending!
  // =========================================================================
  await page.selectOption(".atd-member-select", "UI/UX龙娘");
  await page.click('.atd-right .atd-ln[data-side="right"][data-line="3"]');
  await page.click('.atd-left .atd-ln[data-side="left"][data-line="2"]');

  // CR #571-2: Select explicit "No @mention" ("") while members are present -> switch HL + lang + member refresh -> click line #
  await page.selectOption(".atd-member-select", "");
  await page.selectOption(".atd-hl-select", "char");
  await page.selectOption(".atd-hl-select", "word");
  await page.evaluate(() => {
    window.kdockSetLang("en");
    window.kdockSetLang("zh");
    window.__talkDiffDrawer.setRoom("room-A"); // same-room member refresh
  });
  const noMentionValAfterRefresh = await page.locator(".atd-member-select").inputValue();
  assert.equal(noMentionValAfterRefresh, "", 'Explicit "No @mention" must persist across highlight/lang/member refreshes');
  await page.click('.atd-right .atd-ln[data-side="right"][data-line="4"]');

  const t5Check = await page.evaluate(() => ({
    inserted: window.__talkDiffState.inserted.map((x) => x.snippet),
    sendCalls: window.__talkDiffState.sendCalls,
  }));
  assert.deepEqual(t5Check.inserted, [
    "@UI/UX龙娘 src/my dir/panel view.js:L3 ",
    "@UI/UX龙娘 HEAD:src/my dir/panel view.js:L2 ",
    "src/my dir/panel view.js:L4 ",
  ]);
  assert.equal(t5Check.sendCalls, 0, "Clicking line numbers must NEVER auto-send");

  // Pressing Esc closes drawer cleanly with 0 send calls
  await page.keyboard.press("Escape");
  const afterEsc = await page.evaluate(() => ({
    isOpen: window.__talkDiffDrawer.isOpen(),
    hidden: document.querySelector(".atd-drawer").hidden,
    sendCalls: window.__talkDiffState.sendCalls,
  }));
  assert.deepEqual(afterEsc, { isOpen: false, hidden: true, sendCalls: 0 });

  // Reopen drawer for T6
  await page.evaluate(() => window.__talkDiffDrawer.open());
  await page.waitForSelector('.atd-file-item[data-atd-path="src/my dir/panel view.js"].active');

  // =========================================================================
  // T6 + R2 Races:
  //   1) Slow A -> Fast B
  //   2) Room switch while Slow A is in flight
  //   3) Close drawer while Slow A is in flight
  //   4) Slow diffList clears stale file buttons & blocks stale selectFile (CR #571-1)
  //   5) List failure cancels late in-flight diffFile (CR #571-1)
  //   6) Root switchback: rootA -> rootB (error) -> rootA AND rootA -> rootB (slow) -> rootA (QA1 #580 P2)
  //   7) All special/error states clear stale `.atd-ln`
  // =========================================================================
  const t6Races = await page.evaluate(async () => {
    const st = window.__talkDiffState;
    const d = window.__talkDiffDrawer;
    const ROOT_MAIN = "D:\\KDock\\KDock";
    const ROOT_WT = "D:\\KDock\\KDock\\.worktrees\\frontend-tools";
    st.deferSlowA = true;

    // 1) Slow A -> Fast B
    const pA = d.selectFile({ path: "src/slow-a.js", status: "deleted" });
    await new Promise((r) => setTimeout(r, 20));
    await d.selectFile({ path: "src/fast-b.js", status: "added" });
    st.resolvers.get("slow-a:room-A")?.();
    await pA;
    await new Promise((r) => setTimeout(r, 40));
    const raceABText = document.querySelector(".atd-right")?.textContent || "";
    const raceABPath = d.getState().selectedPath;

    // 2) Room switch while Slow A is in flight
    const pRoomA = d.selectFile({ path: "src/slow-a.js", status: "deleted" });
    await new Promise((r) => setTimeout(r, 20));
    st.roomId = "room-B";
    d.setRoom("room-B");
    await new Promise((r) => setTimeout(r, 80));
    st.resolvers.get("slow-a:room-A")?.();
    await pRoomA;
    await new Promise((r) => setTimeout(r, 40));
    const raceRoomText = document.querySelector(".atd-right")?.textContent || "";
    const raceRoomId = d.getState().roomId;

    // 3) Close drawer while Slow A is in flight
    st.roomId = "room-A";
    d.setRoom("room-A");
    await new Promise((r) => setTimeout(r, 80));
    const pCloseA = d.selectFile({ path: "src/slow-a.js", status: "deleted" });
    await new Promise((r) => setTimeout(r, 20));
    d.close();
    st.resolvers.get("slow-a:room-A")?.();
    await pCloseA;
    await new Promise((r) => setTimeout(r, 40));
    const closedAfterLate = !d.isOpen() && document.querySelector(".atd-drawer").hidden;

    // 4) Slow diffList immediately clears stale file items & crumb, blocks stale selectFile, AND rootA -> slow rootB -> rootA works!
    st.deferSlowA = false;
    await d.open();
    await new Promise((r) => setTimeout(r, 60));
    const rootSel = document.querySelector(".atd-root-select");
    st.deferListForRoot = ROOT_WT;
    rootSel.value = ROOT_WT;
    rootSel.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 20));
    const itemsDuringSlowList = document.querySelectorAll(".atd-file-item").length;
    const crumbDuringSlowList = document.querySelector(".atd-file-crumb")?.textContent || "";
    // Attempt stale selectFile while slow list is in flight -> must be ignored!
    await d.selectFile({ path: "src/fast-b.js", status: "added" });
    const lnDuringSlowList = document.querySelectorAll(".atd-ln").length;
    // Switch back from slow rootB -> rootA immediately!
    rootSel.value = ROOT_MAIN;
    rootSel.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 70));
    // Now resolve the late rootB list response -> must be discarded!
    st.resolvers.get(`list:${ROOT_WT}`)?.();
    await new Promise((r) => setTimeout(r, 50));
    st.deferListForRoot = "";
    const slowSwitchbackRoot = d.getState().root;
    const slowSwitchbackPath = d.getState().selectedPath;

    // 5) rootA -> failing rootB (diffRoot) -> rootA switchback recovery!
    st.failListForRoot = ROOT_WT;
    rootSel.value = ROOT_WT;
    rootSel.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 60));
    const errCardOnFailRoot = document.querySelector(".atd-state-card")?.dataset?.atdErr || "";
    const lnOnFailRoot = document.querySelectorAll(".atd-ln").length;
    st.failListForRoot = "";
    rootSel.value = ROOT_MAIN;
    rootSel.dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 70));
    const errSwitchbackRoot = d.getState().root;
    const errSwitchbackPath = d.getState().selectedPath;

    // 6) Late diffFile arriving AFTER diffList failure must NOT overwrite error card!
    st.deferSlowA = true;
    const pSlowBeforeFail = d.selectFile({ path: "src/slow-a.js", status: "deleted" });
    await new Promise((r) => setTimeout(r, 20));
    st.nextOverride = { op: "diffList", reject: "diffGit" };
    await d.refresh();
    st.resolvers.get("slow-a:room-A")?.();
    await pSlowBeforeFail;
    await new Promise((r) => setTimeout(r, 40));
    const listFailStateAfterLateFile = {
      err: document.querySelector(".atd-state-card")?.dataset?.atdErr || "",
      ln: document.querySelectorAll(".atd-ln").length,
    };

    st.deferSlowA = false;
    return {
      raceABText,
      raceABPath,
      raceRoomText,
      raceRoomId,
      closedAfterLate,
      itemsDuringSlowList,
      crumbDuringSlowList,
      lnDuringSlowList,
      slowSwitchbackRoot,
      slowSwitchbackPath,
      errCardOnFailRoot,
      lnOnFailRoot,
      errSwitchbackRoot,
      errSwitchbackPath,
      listFailStateAfterLateFile,
    };
  });

  assert.ok(t6Races.raceABText.includes("FAST_B_LINE_1") && !t6Races.raceABText.includes("SLOW_A_NEW"), `Slow A overwrote Fast B: ${t6Races.raceABText}`);
  assert.equal(t6Races.raceABPath, "src/fast-b.js");
  assert.ok(t6Races.raceRoomText.includes("roomB_new") && !t6Races.raceRoomText.includes("SLOW_A_NEW"), `Cross-room leak: ${t6Races.raceRoomText}`);
  assert.equal(t6Races.raceRoomId, "room-B");
  assert.equal(t6Races.closedAfterLate, true, "Late response must NOT reopen closed drawer");
  assert.equal(t6Races.itemsDuringSlowList, 0, "Slow diffList must clear stale file buttons immediately");
  assert.equal(t6Races.crumbDuringSlowList, "", "Slow diffList must clear stale file path crumb");
  assert.equal(t6Races.lnDuringSlowList, 0, "Stale selectFile during slow diffList must be ignored");
  assert.equal(t6Races.slowSwitchbackRoot, "D:\\KDock\\KDock", "rootA -> slow rootB -> rootA must recover rootA");
  assert.equal(t6Races.slowSwitchbackPath, "src/my dir/panel view.js");
  assert.equal(t6Races.errCardOnFailRoot, "diffRoot");
  assert.equal(t6Races.lnOnFailRoot, 0);
  assert.equal(t6Races.errSwitchbackRoot, "D:\\KDock\\KDock", "rootA -> failing rootB -> rootA must recover rootA");
  assert.equal(t6Races.errSwitchbackPath, "src/my dir/panel view.js");
  assert.deepEqual(t6Races.listFailStateAfterLateFile, { err: "diffGit", ln: 0 });

  // Special & error states MUST clear all old `.atd-ln` line numbers so stale rows cannot be clicked!
  const specialChecks = await page.evaluate(async () => {
    const st = window.__talkDiffState;
    const d = window.__talkDiffDrawer;
    const results = {};

    const verifyState = async (name, override, trigger) => {
      await d.open();
      await new Promise((r) => setTimeout(r, 50));
      const lnBefore = document.querySelectorAll(".atd-ln").length;
      st.nextOverride = override;
      await trigger();
      await new Promise((r) => setTimeout(r, 50));
      const card = document.querySelector(".atd-state-card");
      results[name] = {
        lnBefore,
        lnAfter: document.querySelectorAll(".atd-ln").length,
        state: card?.dataset?.atdState || "",
        err: card?.dataset?.atdErr || "",
      };
    };

    await verifyState(
      "binary",
      { op: "diffFile", resolve: { path: "bin.dat", binary: true, tooLarge: false, leftText: "", rightText: "" } },
      () => d.selectFile({ path: "bin.dat", status: "modified" }),
    );
    await verifyState(
      "tooLarge",
      { op: "diffFile", resolve: { path: "huge.log", binary: false, tooLarge: true, leftText: "", rightText: "" } },
      () => d.selectFile({ path: "huge.log", status: "modified" }),
    );
    await verifyState(
      "nonGit",
      { op: "diffList", resolve: { git: false, root: "", branch: "", roots: [], files: [], truncated: false } },
      () => d.refresh(),
    );
    for (const code of ["diffTimeout", "diffGit", "diffRoot"]) {
      await verifyState(
        code,
        { op: "diffFile", reject: code },
        () => d.selectFile({ path: "src/fast-b.js", status: "added" }),
      );
    }
    return results;
  });

  for (const [name, r] of Object.entries(specialChecks)) {
    assert.ok(r.lnBefore > 0, `[${name}] expected line numbers before special state`);
    assert.equal(r.lnAfter, 0, `[${name}] stale .atd-ln buttons must be 0, got ${r.lnAfter}`);
  }
  assert.equal(specialChecks.binary.state, "binary");
  assert.equal(specialChecks.tooLarge.state, "tooLarge");
  assert.equal(specialChecks.nonGit.state, "non-git");
  assert.equal(specialChecks.diffTimeout.err, "diffTimeout");
  assert.equal(specialChecks.diffGit.err, "diffGit");
  assert.equal(specialChecks.diffRoot.err, "diffRoot");

  // =========================================================================
  // CR #571-3: Production Vite Bundle CSS Static Emission & Edge Load Verification
  // =========================================================================
  tmpBuildDir = await mkdtemp(join(tmpdir(), "kdock-talk-diff-dist-"));
  const entryHtml = join(tmpBuildDir, "harness.html");
  const outDist = join(tmpBuildDir, "dist");
  const talkDiffAbs = resolve(root, "src", "agent-talk-diff.js").replace(/\\/g, "/");
  await writeFile(
    entryHtml,
    `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="h" style="position:fixed;inset:0"></div><script type="module">
import { createTalkDiffDrawer } from "${talkDiffAbs}";
const d = createTalkDiffDrawer({
  mountEl: document.getElementById("h"),
  getRoomId: () => "r1",
  getMembers: () => [{ id: 11, name: "UI/UX龙娘", kind: "agent", online: true }],
  invoke: async (_cmd, args) => args?.request?.op === "diffList"
    ? { git: true, root: "D:/repo", branch: "main", roots: ["D:/repo"], files: [{ path: "a.js", status: "modified" }], truncated: false }
    : { path: "a.js", root: "D:/repo", leftLabel: "HEAD", rightLabel: "Working Tree", leftText: "old", rightText: "new", binary: false, tooLarge: false },
});
window.__distReady = d.open().then(() => true);
</script></body></html>`,
    "utf8",
  );

  await viteBuild({
    root: tmpBuildDir,
    configFile: false,
    logLevel: "error",
    build: {
      outDir: outDist,
      emptyOutDir: true,
      target: "es2021",
      rollupOptions: { input: entryHtml },
    },
  });

  const distAssets = await readdir(join(outDist, "assets"));
  const diffCssAsset = distAssets.find((f) => /^agent-talk-diff-.*\.css$/i.test(f));
  const xferCssAsset = distAssets.find((f) => /^transfer-compare-.*\.css$/i.test(f));
  assert.ok(diffCssAsset, `Production build must emit static agent-talk-diff-*.css asset; got: ${distAssets.join(", ")}`);
  assert.ok(xferCssAsset, `Production build must emit static transfer-compare-*.css asset; got: ${distAssets.join(", ")}`);

  for (const f of distAssets.filter((n) => n.endsWith(".js"))) {
    const js = await readFile(join(outDist, "assets", f), "utf8");
    assert.ok(!js.includes("data:text/css"), `Built JS ${f} must never inline data:text/css`);
    assert.ok(!js.includes("./styles/agent-talk-diff.css"), `Built JS ${f} still contains unbundled relative CSS path`);
  }

  // Serve built dist over local HTTP and verify real Edge loads the emitted CSS stylesheet cleanly
  const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
  staticServer = http.createServer(async (req, res) => {
    try {
      const reqPath = (req.url || "/").split("?")[0];
      const rel = reqPath === "/" ? "harness.html" : reqPath.replace(/^\/+/, "");
      const body = await readFile(join(outDist, rel));
      res.writeHead(200, { "Content-Type": mime[extname(rel)] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((res) => staticServer.listen(0, "127.0.0.1", res));
  const staticPort = staticServer.address().port;

  const distPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  distPage.setDefaultTimeout(10_000);
  const distErrors = [];
  distPage.on("pageerror", (e) => distErrors.push(String(e)));
  await distPage.goto(`http://127.0.0.1:${staticPort}/`);
  await distPage.waitForSelector("svg.atd-ribbons path.atd-ribbon", { timeout: 5000 });
  const distCheck = await distPage.evaluate(() => {
    const link = document.head.querySelector('link[data-kdock-style="agent-talk-diff"]');
    const drawer = document.querySelector(".atd-drawer");
    return {
      href: link?.getAttribute("href") || "",
      cssRules: link?.sheet?.cssRules?.length || 0,
      drawerDisplay: drawer ? getComputedStyle(drawer).display : "",
      ribbons: document.querySelectorAll("svg.atd-ribbons path.atd-ribbon").length,
    };
  });
  await distPage.close();
  assert.deepEqual(distErrors, [], `Dist harness pageerrors: ${distErrors.join("\n")}`);
  assert.ok(distCheck.href.includes(diffCssAsset), `Expected link href to load ${diffCssAsset}, got ${distCheck.href}`);
  assert.ok(distCheck.cssRules > 20, `Expected >20 CSS rules loaded from dist CSS, got ${distCheck.cssRules}`);
  assert.equal(distCheck.drawerDisplay, "flex");
  assert.equal(distCheck.ribbons, 1);

  // =========================================================================
  // Track 4D E2E: Real Talk Page `#talk-diff-btn` -> Lazy Load -> Line Comment
  //               -> Esc Sync -> Lang Switch -> Room Switch / Independent Room / Lobby
  // =========================================================================
  const talkPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  talkPage.setDefaultTimeout(12_000);
  const talkErrors = [];
  talkPage.on("pageerror", (e) => talkErrors.push(String(e)));

  await mockDesktop(talkPage, { mode: "dark" }, "zh");
  await talkPage.addInitScript(() => {
    const b = window.__TAURI_INTERNALS__;
    const origInvoke = b.invoke;
    const rooms = new Map();
    let selected = null;
    let seq = 0;
    window.__talkE2E = { sendCalls: 0, diffListRooms: [], diffFileCalls: [] };

    b.invoke = async (cmd, args) => {
      if (cmd === "agent_config_get") {
        const cfg = await origInvoke.call(b, cmd, args);
        return { ...cfg, providers: [{ id: "local", name: "Local", model: "Demo" }], activeId: "local" };
      }
      if (cmd !== "agent_talk") return origInvoke.call(b, cmd, args);
      const r = args?.request || {};

      if (r.op === "list") {
        return {
          rooms: [...rooms.values()].map(({ roomId, topic, members, last, project, archived }) => ({
            roomId, topic, count: members.length, last, project, archived,
          })),
          selected,
        };
      }
      if (r.op === "create") {
        const id = "talk-e2e-" + (++seq);
        const members = [{ id: 1, name: r.name || "Kyin", kind: "host", online: true }];
        if (r.project) {
          members.push(
            { id: 11, name: "UI/UX龙娘", kind: "agent", online: true, direct: true, waiting: true, status: "waiting" },
            { id: 4, name: "CR龙娘", kind: "agent", online: true, direct: true, waiting: true, status: "waiting" },
          );
        }
        rooms.set(id, {
          roomId: id,
          topic: r.topic,
          project: r.project || "",
          members,
          revision: 1,
          messages: [],
          last: 0,
          errors: [],
          memory: "",
          memoryVersion: 0,
          archived: false,
        });
        selected = id;
        return structuredClone({ ...rooms.get(id), historyBefore: 0 });
      }
      if (r.op === "diffList") {
        window.__talkE2E.diffListRooms.push(r.roomId);
        const room = rooms.get(r.roomId);
        return {
          git: true,
          root: room?.project || "D:/DemoRepo",
          branch: "main",
          roots: [room?.project || "D:/DemoRepo"],
          files: [
            { path: "src/my dir/panel view.js", xy: " M", status: "modified", staged: false, unstaged: true },
          ],
          truncated: false,
        };
      }
      if (r.op === "diffFile") {
        window.__talkE2E.diffFileCalls.push({ roomId: r.roomId, path: r.path });
        return {
          path: r.path,
          root: "D:/DemoRepo",
          leftLabel: "HEAD",
          rightLabel: "Working Tree",
          leftText: "const a = 1;\nconst same = true;\nconst oldVal = 2;\nconst end = 0;",
          rightText: "const a = 2;\nconst same = true;\nconst newVal = 3;\nconst extra = 4;\nconst end = 0;",
          leftMissing: false,
          rightMissing: false,
          binary: false,
          tooLarge: false,
        };
      }
      const room = rooms.get(r.roomId || selected);
      if (!room) throw "missing";
      if (r.op === "open") {
        selected = room.roomId;
        room.archived = false;
        return structuredClone({ ...room, historyBefore: 0 });
      }
      if (r.op === "read") {
        if (r.revision === room.revision) return { unchanged: true };
        return structuredClone({ ...room, historyBefore: 0 });
      }
      if (r.op === "send" || r.op === "sendAndAsk") {
        window.__talkE2E.sendCalls++;
        room.messages.push({ id: ++room.last, author: 1, name: room.members[0].name, kind: "host", time: Date.now(), text: r.text });
        room.revision++;
        return structuredClone({ ...room, historyBefore: 0 });
      }
      if (r.op === "close") {
        room.archived = true;
        if (selected === room.roomId) selected = null;
        return null;
      }
      return structuredClone({ ...room, historyBefore: 0 });
    };
  });

  await talkPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await talkPage.waitForFunction(() => Boolean(window.__xferTabs), undefined, { timeout: 20_000 });
  await talkPage.click('.navitem[data-tab="talk"]');
  await talkPage.waitForSelector("#talk-create:visible");

  // 1) Independent room WITHOUT project root -> #talk-diff-btn MUST be hidden!
  await talkPage.fill("#talk-topic", "无项目独立房间");
  await talkPage.fill("#talk-name", "Kyin");
  await talkPage.fill("#talk-project", "");
  await talkPage.click("#talk-create-submit");
  await talkPage.waitForSelector("#talk-room:visible");
  const indepBtnHidden = await talkPage.evaluate(() => ({
    btnHidden: document.getElementById("talk-diff-btn")?.hidden,
    hostHidden: document.getElementById("talk-diff-host")?.hidden,
    drawerCount: document.querySelectorAll(".atd-drawer").length,
  }));
  assert.deepEqual(indepBtnHidden, { btnHidden: true, hostHidden: true, drawerCount: 0 });

  const openShelf = async () => {
    await talkPage.click("#talk-rooms-back");
    await talkPage.waitForSelector("#talk-space.show-shelf");
  };

  // 2) Project room WITH project root -> #talk-diff-btn visible, lazy drawer mounts on click!
  await openShelf();
  await talkPage.click("#talk-new");
  await talkPage.waitForSelector("#talk-create:visible");
  await talkPage.fill("#talk-topic", "带项目讨论室A");
  await talkPage.fill("#talk-name", "Kyin");
  await talkPage.fill("#talk-project", "D:/DemoRepo");
  await talkPage.click("#talk-create-submit");
  await talkPage.waitForSelector("#talk-diff-btn:visible");

  const beforeClick = await talkPage.evaluate(() => {
    const btn = document.getElementById("talk-diff-btn");
    return {
      text: btn.textContent.trim(),
      expanded: btn.getAttribute("aria-expanded"),
      active: btn.classList.contains("is-active"),
      drawerMounted: document.querySelectorAll(".atd-drawer").length,
    };
  });
  assert.deepEqual(beforeClick, { text: "代码变更", expanded: "false", active: false, drawerMounted: 0 });

  await talkPage.click("#talk-diff-btn");
  await talkPage.waitForSelector("#talk-diff-host:not([hidden]) svg.atd-ribbons path.atd-ribbon", { timeout: 6000 });
  const whileOpen = await talkPage.evaluate(() => {
    const btn = document.getElementById("talk-diff-btn");
    const host = document.getElementById("talk-diff-host");
    return {
      expanded: btn.getAttribute("aria-expanded"),
      active: btn.classList.contains("is-active"),
      hostHidden: host.hidden,
      readonly: host.querySelector(".atd-drawer")?.dataset?.readonly,
      editable: host.querySelectorAll(".atd-diff-body input, .atd-diff-body textarea, [contenteditable='true']").length,
    };
  });
  assert.deepEqual(whileOpen, { expanded: "true", active: true, hostHidden: false, readonly: "1", editable: 0 });

  // 3) Click line number -> prefills real #talk-message, focuses it, ZERO sends!
  await talkPage.selectOption("#talk-diff-host .atd-member-select", "UI/UX龙娘");
  await talkPage.click('#talk-diff-host .atd-right .atd-ln[data-side="right"][data-line="3"]');
  const afterLineClick = await talkPage.evaluate(() => ({
    value: document.getElementById("talk-message")?.value,
    focusedId: document.activeElement?.id || "",
    sendCalls: window.__talkE2E.sendCalls,
  }));
  assert.deepEqual(afterLineClick, {
    value: "@UI/UX龙娘 src/my dir/panel view.js:L3 ",
    focusedId: "talk-message",
    sendCalls: 0,
  });

  // 4) Press Esc -> closes drawer, syncs #talk-diff-btn aria-expanded & active state, preserves draft, 0 sends!
  await talkPage.keyboard.press("Escape");
  await talkPage.waitForFunction(() => document.getElementById("talk-diff-host")?.hidden === true, undefined, { timeout: 5000 });
  const afterTalkEsc = await talkPage.evaluate(() => {
    const btn = document.getElementById("talk-diff-btn");
    return {
      expanded: btn.getAttribute("aria-expanded"),
      active: btn.classList.contains("is-active"),
      hostHidden: document.getElementById("talk-diff-host")?.hidden,
      msgVal: document.getElementById("talk-message")?.value,
      sendCalls: window.__talkE2E.sendCalls,
    };
  });
  assert.deepEqual(afterTalkEsc, {
    expanded: "false",
    active: false,
    hostHidden: true,
    msgVal: "@UI/UX龙娘 src/my dir/panel view.js:L3 ",
    sendCalls: 0,
  });

  // 5) Language switch zh -> en (real #set-lang-en) updates #talk-diff-btn label cleanly to "Changes"
  await talkPage.evaluate(() => { document.getElementById("set-lang-en")?.click(); });
  await talkPage.waitForFunction(() => document.getElementById("talk-diff-btn")?.textContent?.trim() === "Changes", undefined, { timeout: 5000 });
  const enBtnLabel = await talkPage.locator("#talk-diff-btn").textContent();
  assert.equal(enBtnLabel.trim(), "Changes");

  // 6) Reopen drawer in Project Room A, then switch to Independent Room (no project) -> destroys drawer & hides button!
  await talkPage.click("#talk-diff-btn");
  await talkPage.waitForSelector("#talk-diff-host:not([hidden]) .atd-row");
  await openShelf();
  await talkPage.locator('.talk-room-link', { hasText: "无项目独立房间" }).click();
  await talkPage.waitForFunction(() => document.getElementById("talk-diff-btn")?.hidden === true, undefined, { timeout: 5000 });
  const afterRoomSwitch = await talkPage.evaluate(() => ({
    btnHidden: document.getElementById("talk-diff-btn")?.hidden,
    hostHidden: document.getElementById("talk-diff-host")?.hidden,
    drawerCount: document.querySelectorAll(".atd-drawer").length,
    sendCalls: window.__talkE2E.sendCalls,
  }));
  assert.deepEqual(afterRoomSwitch, { btnHidden: true, hostHidden: true, drawerCount: 0, sendCalls: 0 });

  // 7) Return to Project Room A -> open drawer -> return to lobby (#talk-new) -> destroys drawer cleanly!
  await openShelf();
  await talkPage.locator('.talk-room-link', { hasText: "带项目讨论室A" }).click();
  await talkPage.waitForSelector("#talk-diff-btn:visible");
  await talkPage.click("#talk-diff-btn");
  await talkPage.waitForSelector("#talk-diff-host:not([hidden]) .atd-row");
  await openShelf();
  await talkPage.click("#talk-new");
  await talkPage.waitForSelector("#talk-create:visible");
  const afterLobby = await talkPage.evaluate(() => ({
    lobbyHidden: document.getElementById("talk-lobby")?.hidden,
    drawerCount: document.querySelectorAll(".atd-drawer").length,
    sendCalls: window.__talkE2E.sendCalls,
  }));
  assert.deepEqual(afterLobby, { lobbyHidden: false, drawerCount: 0, sendCalls: 0 });

  await talkPage.close();
  assert.deepEqual(talkErrors, [], `Real Talk E2E pageerrors:\n${talkErrors.join("\n")}`);

  // =========================================================================
  // Track 4D R2: Pending First Dynamic `import("./agent-talk-diff.js")` Races
  //   (rapid multi-click, room switch, language switch, archive while import is suspended!)
  // =========================================================================
  const runPendingImportRace = async (scenarioName, interruptFn) => {
    const p = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    p.setDefaultTimeout(12_000);
    const pErrors = [];
    p.on("pageerror", (e) => pErrors.push(String(e)));

    let releaseImport = null;
    let importRequests = 0;
    const importStarted = new Promise((resolveStarted) => {
      p.route("**/src/agent-talk-diff.js*", async (route) => {
        importRequests++;
        resolveStarted();
        await new Promise((res) => { releaseImport = res; });
        await route.continue();
      });
    });

    await mockDesktop(p, { mode: "dark" }, "zh");
    await p.addInitScript(() => {
      const b = window.__TAURI_INTERNALS__;
      const origInvoke = b.invoke;
      const rooms = new Map();
      let selected = null;
      let seq = 0;
      window.__raceE2E = { diffListCount: 0, sendCalls: 0 };
      b.invoke = async (cmd, args) => {
        if (cmd === "agent_config_get") {
          const cfg = await origInvoke.call(b, cmd, args);
          return { ...cfg, providers: [{ id: "local", name: "Local", model: "Demo" }], activeId: "local" };
        }
        if (cmd !== "agent_talk") return origInvoke.call(b, cmd, args);
        const r = args?.request || {};
        if (r.op === "list") {
          return {
            rooms: [...rooms.values()].map(({ roomId, topic, members, last, project, archived }) => ({
              roomId, topic, count: members.length, last, project, archived,
            })),
            selected,
          };
        }
        if (r.op === "create") {
          const id = "race-" + (++seq);
          rooms.set(id, {
            roomId: id, topic: r.topic, project: r.project || "",
            members: [{ id: 1, name: r.name || "Kyin", kind: "host", online: true }],
            revision: 1, messages: [], last: 0, errors: [], memory: "", memoryVersion: 0, archived: false,
          });
          selected = id;
          return structuredClone({ ...rooms.get(id), historyBefore: 0 });
        }
        if (r.op === "diffList") {
          window.__raceE2E.diffListCount++;
          return {
            git: true, root: "D:/DemoRepo", branch: "main", roots: ["D:/DemoRepo"],
            files: [{ path: "src/a.js", xy: " M", status: "modified", staged: false, unstaged: true }],
            truncated: false,
          };
        }
        if (r.op === "diffFile") {
          return {
            path: r.path, root: "D:/DemoRepo", leftLabel: "HEAD", rightLabel: "Working Tree",
            leftText: "old", rightText: "new", binary: false, tooLarge: false,
          };
        }
        const room = rooms.get(r.roomId || selected);
        if (!room) throw "missing";
        if (r.op === "open") { selected = room.roomId; room.archived = false; return structuredClone({ ...room, historyBefore: 0 }); }
        if (r.op === "read") return { unchanged: true };
        if (r.op === "send" || r.op === "sendAndAsk") { window.__raceE2E.sendCalls++; return structuredClone({ ...room, historyBefore: 0 }); }
        if (r.op === "close") { room.archived = true; if (selected === room.roomId) selected = null; return null; }
        return structuredClone({ ...room, historyBefore: 0 });
      };
    });

    await p.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await p.waitForFunction(() => Boolean(window.__xferTabs), undefined, { timeout: 20_000 });
    await p.click('.navitem[data-tab="talk"]');
    await p.waitForSelector("#talk-create:visible");

    // Create independent room first so room-switch target exists when needed
    await p.fill("#talk-topic", "无项目目标房");
    await p.fill("#talk-name", "Kyin");
    await p.fill("#talk-project", "");
    await p.click("#talk-create-submit");
    await p.waitForSelector("#talk-room:visible");

    // Create project room where #talk-diff-btn is visible
    await p.click("#talk-rooms-back");
    await p.waitForSelector("#talk-space.show-shelf");
    await p.click("#talk-new");
    await p.waitForSelector("#talk-create:visible");
    await p.fill("#talk-topic", `项目房-${scenarioName}`);
    await p.fill("#talk-name", "Kyin");
    await p.fill("#talk-project", "D:/DemoRepo");
    await p.click("#talk-create-submit");
    await p.waitForSelector("#talk-diff-btn:visible");

    // Trigger first dynamic import AND rapidly click 3 times while import is suspended!
    await p.click("#talk-diff-btn");
    await importStarted;
    await p.click("#talk-diff-btn");
    await p.click("#talk-diff-btn");

    // Perform interruption (switch room / switch language / archive / or none for multi-click) BEFORE import resolves!
    await interruptFn(p);

    // Now release the suspended module import and let microtasks settle
    releaseImport?.();
    await p.waitForTimeout(160);

    const snapshot = await p.evaluate(() => ({
      drawerCount: document.querySelectorAll(".atd-drawer").length,
      btnHidden: document.getElementById("talk-diff-btn")?.hidden ?? null,
      btnExpanded: document.getElementById("talk-diff-btn")?.getAttribute("aria-expanded") ?? null,
      btnText: document.getElementById("talk-diff-btn")?.textContent?.trim() ?? "",
      hostHidden: document.getElementById("talk-diff-host")?.hidden ?? null,
      lobbyVisible: document.getElementById("talk-lobby") ? !document.getElementById("talk-lobby").hidden : false,
      diffListCount: window.__raceE2E.diffListCount,
      sendCalls: window.__raceE2E.sendCalls,
    }));
    await p.close();
    assert.deepEqual(pErrors, [], `[${scenarioName}] pageerrors: ${pErrors.join("\n")}`);
    return { importRequests, ...snapshot };
  };

  const lazyImportRaces = {
    multiClickSameRoom: await runPendingImportRace("multiClick", async () => {}),
    roomSwitchWhilePending: await runPendingImportRace("roomSwitch", async (p) => {
      await p.click("#talk-rooms-back");
      await p.waitForSelector("#talk-space.show-shelf");
      await p.locator(".talk-room-link", { hasText: "无项目目标房" }).click();
      await p.waitForFunction(() => document.getElementById("talk-diff-btn")?.hidden === true, undefined, { timeout: 5000 });
    }),
    langSwitchWhilePending: await runPendingImportRace("langSwitch", async (p) => {
      await p.evaluate(() => { document.getElementById("set-lang-en")?.click(); });
      await p.waitForFunction(() => document.getElementById("talk-diff-btn")?.textContent?.trim() === "Changes", undefined, { timeout: 5000 });
    }),
    archiveWhilePending: await runPendingImportRace("archive", async (p) => {
      await p.click("#talk-close");
      await p.click("#ag-dlg-ok");
      await p.waitForSelector("#talk-lobby:visible");
    }),
  };

  // Multi-click while suspended triggers 1 import, mounts exactly 1 open drawer
  assert.equal(lazyImportRaces.multiClickSameRoom.importRequests, 1);
  assert.equal(lazyImportRaces.multiClickSameRoom.drawerCount, 1);
  assert.equal(lazyImportRaces.multiClickSameRoom.btnExpanded, "true");
  assert.equal(lazyImportRaces.multiClickSameRoom.hostHidden, false);
  // Room switch while suspended discards late import completely
  assert.equal(lazyImportRaces.roomSwitchWhilePending.importRequests, 1);
  assert.equal(lazyImportRaces.roomSwitchWhilePending.drawerCount, 0);
  assert.equal(lazyImportRaces.roomSwitchWhilePending.btnHidden, true);
  assert.equal(lazyImportRaces.roomSwitchWhilePending.hostHidden, true);
  assert.equal(lazyImportRaces.roomSwitchWhilePending.diffListCount, 0);
  // Language switch while suspended discards late import completely
  assert.equal(lazyImportRaces.langSwitchWhilePending.importRequests, 1);
  assert.equal(lazyImportRaces.langSwitchWhilePending.drawerCount, 0);
  assert.equal(lazyImportRaces.langSwitchWhilePending.btnText, "Changes");
  assert.equal(lazyImportRaces.langSwitchWhilePending.btnExpanded, "false");
  assert.equal(lazyImportRaces.langSwitchWhilePending.hostHidden, true);
  assert.equal(lazyImportRaces.langSwitchWhilePending.diffListCount, 0);
  // Archive while suspended discards late import completely
  assert.equal(lazyImportRaces.archiveWhilePending.importRequests, 1);
  assert.equal(lazyImportRaces.archiveWhilePending.drawerCount, 0);
  assert.equal(lazyImportRaces.archiveWhilePending.lobbyVisible, true);
  assert.equal(lazyImportRaces.archiveWhilePending.diffListCount, 0);

  // =========================================================================
  // Track 4D R3: Suspended First `diffList` -> Close -> Same-Room Reopen (reused instance)
  //              -> Release Old `diffList`: second result MUST stay open & intact!
  // =========================================================================
  const reopenPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  reopenPage.setDefaultTimeout(12_000);
  const reopenErrors = [];
  reopenPage.on("pageerror", (e) => reopenErrors.push(String(e)));

  await mockDesktop(reopenPage, { mode: "dark" }, "zh");
  await reopenPage.addInitScript(() => {
    const b = window.__TAURI_INTERNALS__;
    const origInvoke = b.invoke;
    const rooms = new Map();
    let selected = null;
    window.__reopenRace = { diffListCalls: 0, sendCalls: 0, resolveFirstList: null };
    b.invoke = async (cmd, args) => {
      if (cmd === "agent_config_get") {
        const cfg = await origInvoke.call(b, cmd, args);
        return { ...cfg, providers: [{ id: "local", name: "Local", model: "Demo" }], activeId: "local" };
      }
      if (cmd !== "agent_talk") return origInvoke.call(b, cmd, args);
      const r = args?.request || {};
      if (r.op === "list") return { rooms: [], selected };
      if (r.op === "create") {
        const id = "reopen-1";
        rooms.set(id, {
          roomId: id, topic: r.topic, project: r.project || "",
          members: [{ id: 1, name: r.name || "Kyin", kind: "host", online: true }],
          revision: 1, messages: [], last: 0, errors: [], memory: "", memoryVersion: 0, archived: false,
        });
        selected = id;
        return structuredClone({ ...rooms.get(id), historyBefore: 0 });
      }
      if (r.op === "diffList") {
        const callNo = ++window.__reopenRace.diffListCalls;
        if (callNo === 1) {
          return new Promise((res) => {
            window.__reopenRace.resolveFirstList = () => res({
              git: true, root: "D:/DemoRepo", branch: "main", roots: ["D:/DemoRepo"],
              files: [{ path: "src/stale-first.js", xy: " M", status: "modified", staged: false, unstaged: true }],
              truncated: false,
            });
          });
        }
        return {
          git: true, root: "D:/DemoRepo", branch: "main", roots: ["D:/DemoRepo"],
          files: [{ path: "src/second-fresh.js", xy: " M", status: "modified", staged: false, unstaged: true }],
          truncated: false,
        };
      }
      if (r.op === "diffFile") {
        const isSecond = r.path === "src/second-fresh.js";
        return {
          path: r.path, root: "D:/DemoRepo", leftLabel: "HEAD", rightLabel: "Working Tree",
          leftText: isSecond ? "second_old" : "first_old",
          rightText: isSecond ? "SECOND_OPEN_WINS" : "STALE_FIRST_OPEN",
          binary: false, tooLarge: false,
        };
      }
      if (r.op === "send" || r.op === "sendAndAsk") {
        window.__reopenRace.sendCalls++;
        return structuredClone({ ...rooms.get(selected), historyBefore: 0 });
      }
      if (r.op === "read") return { unchanged: true };
      return structuredClone({ ...rooms.get(selected), historyBefore: 0 });
    };
  });

  await reopenPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await reopenPage.waitForFunction(() => Boolean(window.__xferTabs), undefined, { timeout: 20_000 });
  await reopenPage.click('.navitem[data-tab="talk"]');
  await reopenPage.waitForSelector("#talk-create:visible");
  await reopenPage.fill("#talk-topic", "同房重开竞态室");
  await reopenPage.fill("#talk-name", "Kyin");
  await reopenPage.fill("#talk-project", "D:/DemoRepo");
  await reopenPage.click("#talk-create-submit");
  await reopenPage.waitForSelector("#talk-diff-btn:visible");

  // 1st open -> suspends on diffList #1
  await reopenPage.click("#talk-diff-btn");
  await reopenPage.waitForFunction(() => window.__reopenRace.diffListCalls === 1 && typeof window.__reopenRace.resolveFirstList === "function");
  // Close while diffList #1 is still suspended
  await reopenPage.click("#talk-diff-btn");
  await reopenPage.waitForFunction(() => document.getElementById("talk-diff-host")?.hidden === true);
  // Same-room reopen (reuses same drawer instance!) -> diffList #2 renders immediately
  await reopenPage.click("#talk-diff-btn");
  await reopenPage.waitForFunction(() => (document.querySelector("#talk-diff-host .atd-right")?.textContent || "").includes("SECOND_OPEN_WINS"));
  // Release old suspended diffList #1 -> MUST NOT close or overwrite the reopened drawer!
  await reopenPage.evaluate(() => { window.__reopenRace.resolveFirstList?.(); });
  await reopenPage.waitForTimeout(120);

  const reopenRaceResult = await reopenPage.evaluate(() => {
    const btn = document.getElementById("talk-diff-btn");
    const host = document.getElementById("talk-diff-host");
    return {
      drawerCount: document.querySelectorAll(".atd-drawer").length,
      hostHidden: host?.hidden,
      drawerHidden: host?.querySelector(".atd-drawer")?.hidden,
      btnExpanded: btn?.getAttribute("aria-expanded"),
      btnActive: btn?.classList.contains("is-active"),
      rightText: host?.querySelector(".atd-right")?.textContent || "",
      sendCalls: window.__reopenRace.sendCalls,
    };
  });
  await reopenPage.close();
  assert.deepEqual(reopenErrors, [], `Reopen race pageerrors: ${reopenErrors.join("\n")}`);
  assert.equal(reopenRaceResult.drawerCount, 1);
  assert.equal(reopenRaceResult.hostHidden, false);
  assert.equal(reopenRaceResult.drawerHidden, false);
  assert.equal(reopenRaceResult.btnExpanded, "true");
  assert.equal(reopenRaceResult.btnActive, true);
  assert.ok(
    reopenRaceResult.rightText.includes("SECOND_OPEN_WINS") && !reopenRaceResult.rightText.includes("STALE_FIRST_OPEN"),
    `Reopened drawer overwritten or closed by stale 1st diffList: ${reopenRaceResult.rightText}`,
  );
  assert.equal(reopenRaceResult.sendCalls, 0);

  assert.deepEqual(errors, [], `Talk diff smoke pageerrors:\n${errors.join("\n")}`);
  console.log(JSON.stringify({
    ok: true,
    suite: "v5-talk-diff.vite-smoke",
    t4Audit,
    themeContrast,
    toolbarFit,
    t5Check,
    t6Races,
    specialChecks,
    distCssCheck: { diffCssAsset, xferCssAsset, ...distCheck },
    realTalkE2E: { indepBtnHidden, beforeClick, whileOpen, afterLineClick, afterTalkEsc, enBtnLabel: enBtnLabel.trim(), afterRoomSwitch, afterLobby },
    lazyImportRaces,
    reopenRaceResult,
  }, null, 2));
} finally {
  if (staticServer) {
    staticServer.closeAllConnections?.();
    await new Promise((res) => staticServer.close(res));
  }
  if (tmpBuildDir) await rm(tmpBuildDir, { recursive: true, force: true }).catch(() => {});
  await browser?.close();
  await server.close();
}
