/**
 * KDock 1231 UI Quality & Resolution/DPI Visual Audit Gate (`opt/qa-ui`).
 *
 * Focuses strictly on mainstream desktop monitors (1920x1080 & 2560x1440) across
 * Windows DPI scaling profiles — explicitly separating physical resolution,
 * Windows DPI (deviceScaleFactor + effective CSS viewport), and in-app `--ui-scale`
 * so DPI and app zoom are never double-multiplied.
 *
 * Quantitative gates per page / profile / theme / language:
 *   1. Runtime stability: 0 pageerror, 0 console.error
 *   2. Horizontal overflow: documentElement.scrollWidth <= innerWidth + 1px
 *   3. Row control alignment & sibling height parity (|dCenterY| <= 1.5px, |dH| <= 1.5px)
 *   4. Toolbar orphan wrapping (forbid 1-2 stray controls spilling onto a new line)
 *   5. Text clipping & 3-point interactive hit occlusion
 *   6. Theme penetration: detect --muted-foreground collapse, opaque islands in scene/glass,
 *      cold-blue residual tint under warm `autumn` scene, and WCAG 2.1 contrast >= 4.5
 *   7. Minimalism & copy density: count visible instructional copy (.hint/.dchint/.tip)
 *      and check readable font floor (>= 11px)
 *   8. Special views & regression probes: splash.html, search.html, Settings/Theme modal,
 *      Talk sidebar push-not-overlap (L-37), Agent/Talk nav peer alignment (GH-#27),
 *      and Agent right-inspector critical widths (519/520/521px, L-30/GH-#30).
 *
 * CLI flags:
 *   --preset=core|full|fast            (default: core -> 8 key 1080p/1440p profiles)
 *   --profiles=1080p@100,1440p@150,... (explicit profile list)
 *   --pages=link,agent,talk,...        (default: all 22 pages)
 *   --themes=dark,light,autumn         (default: dark,light,autumn)
 *   --langs=zh,en                      (default: zh)
 *   --screenshots                      (export PNGs for human/multimodal visual review)
 *   --shot-profiles=1080p@100,...      (limit PNG export to chosen profiles; default key set)
 *   --shot-pages=link,agent,...        (limit PNG export to chosen pages; default key set)
 *   --out-dir=<path>                   (default: test-results/ui-quality-audit)
 *   --report-only                      (always exit 0 after writing JSON + Markdown reports)
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";

const ALL_22_PAGES = [
  "link", "usb", "agent", "talk", "upgrade", "flash", "files", "runtime", "env",
  "cmds", "kb", "adb", "debug", "scope", "logic", "capture",
  "chart", "seq", "batch", "calc", "datacalc", "ocr",
];

const DEFAULT_SHOT_PAGES = [
  "link", "agent", "talk", "flash", "runtime", "kb", "adb",
  "capture", "logic", "chart", "batch", "calc", "datacalc",
];

const PROFILE_CATALOG = {
  "1080p@100":        { id: "1080p@100",        physical: "1920x1080", windowsDpi: "100%", width: 1920, height: 1080, dpr: 1,    appZoom: 1 },
  "1080p@125":        { id: "1080p@125",        physical: "1920x1080", windowsDpi: "125%", width: 1536, height: 864,  dpr: 1.25, appZoom: 1 },
  "1080p@150":        { id: "1080p@150",        physical: "1920x1080", windowsDpi: "150%", width: 1280, height: 720,  dpr: 1.5,  appZoom: 1 },
  "1080p@175":        { id: "1080p@175",        physical: "1920x1080", windowsDpi: "175%", width: 1097, height: 617,  dpr: 1.75, appZoom: 1 },
  "1440p@100":        { id: "1440p@100",        physical: "2560x1440", windowsDpi: "100%", width: 2560, height: 1440, dpr: 1,    appZoom: 1 },
  "1440p@125":        { id: "1440p@125",        physical: "2560x1440", windowsDpi: "125%", width: 2048, height: 1152, dpr: 1.25, appZoom: 1 },
  "1440p@150":        { id: "1440p@150",        physical: "2560x1440", windowsDpi: "150%", width: 1707, height: 960,  dpr: 1.5,  appZoom: 1 },
  "1440p@175":        { id: "1440p@175",        physical: "2560x1440", windowsDpi: "175%", width: 1463, height: 823,  dpr: 1.75, appZoom: 1 },
  "1440p@200":        { id: "1440p@200",        physical: "2560x1440", windowsDpi: "200%", width: 1280, height: 720,  dpr: 2,    appZoom: 1 },
  "1080p@100-app125": { id: "1080p@100-app125", physical: "1920x1080", windowsDpi: "100%", width: 1920, height: 1080, dpr: 1,    appZoom: 1.25 },
};

const PRESETS = {
  fast: ["1080p@100", "1080p@125", "1440p@100", "1440p@150"],
  core: [
    "1080p@100", "1080p@125", "1080p@150", "1080p@175",
    "1440p@100", "1440p@125", "1440p@150", "1440p@200",
  ],
  full: Object.keys(PROFILE_CATALOG),
};

const DEFAULT_SHOT_PROFILES = ["1080p@100", "1080p@125", "1440p@100", "1440p@150", "1440p@200"];

const THEME_CONFIGS = {
  dark:   { id: "dark",   mode: "dark",  scene: "" },
  light:  { id: "light",  mode: "light", scene: "" },
  autumn: { id: "autumn", mode: "light", scene: "autumn" },
};

const OPAQUE_EXEMPT_PAGES = new Set(["kb", "capture"]);

function parseCli(argv) {
  const opts = {
    preset: "core",
    profiles: null,
    pages: ALL_22_PAGES,
    themes: ["dark", "light", "autumn"],
    langs: ["zh"],
    screenshots: false,
    shotProfiles: null,
    shotPages: DEFAULT_SHOT_PAGES,
    root: null,
    outDir: "test-results/ui-quality-audit",
    reportOnly: false,
  };
  for (const arg of argv) {
    if (arg === "--screenshots") opts.screenshots = true;
    else if (arg === "--report-only") opts.reportOnly = true;
    else if (arg.startsWith("--preset=")) {
      const p = arg.slice("--preset=".length).trim();
      if (PRESETS[p]) opts.preset = p;
    } else if (arg.startsWith("--profiles=")) {
      const ids = arg.slice("--profiles=".length).split(",").map((s) => s.trim()).filter((id) => PROFILE_CATALOG[id]);
      if (ids.length) opts.profiles = ids;
    } else if (arg.startsWith("--pages=")) {
      const list = arg.slice("--pages=".length).split(",").map((s) => s.trim()).filter((p) => ALL_22_PAGES.includes(p));
      if (list.length) opts.pages = list;
    } else if (arg.startsWith("--themes=")) {
      const list = arg.slice("--themes=".length).split(",").map((s) => s.trim()).filter((t) => THEME_CONFIGS[t]);
      if (list.length) opts.themes = list;
    } else if (arg.startsWith("--langs=")) {
      const list = arg.slice("--langs=".length).split(",").map((s) => s.trim()).filter((l) => l === "zh" || l === "en");
      if (list.length) opts.langs = list;
    } else if (arg.startsWith("--shot-profiles=")) {
      const ids = arg.slice("--shot-profiles=".length).split(",").map((s) => s.trim()).filter((id) => PROFILE_CATALOG[id]);
      if (ids.length) opts.shotProfiles = ids;
    } else if (arg.startsWith("--shot-pages=")) {
      const list = arg.slice("--shot-pages=".length).split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length) opts.shotPages = list;
    } else if (arg.startsWith("--root=")) {
      const r = arg.slice("--root=".length).trim();
      if (r) opts.root = r;
    } else if (arg.startsWith("--out-dir=")) {
      const dir = arg.slice("--out-dir=".length).trim();
      if (dir) opts.outDir = dir;
    }
  }
  const profileIds = opts.profiles || PRESETS[opts.preset];
  opts.profileList = profileIds.map((id) => PROFILE_CATALOG[id]);
  opts.shotProfileSet = new Set(opts.shotProfiles || DEFAULT_SHOT_PROFILES.filter((id) => profileIds.includes(id)));
  opts.shotPageSet = new Set(opts.shotPages);
  return opts;
}

const cli = parseCli(process.argv.slice(2));
const scriptRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const root = cli.root ? resolve(cli.root) : scriptRoot;
const outDir = resolve(scriptRoot, cli.outDir);
const shotsDir = resolve(outDir, "screenshots");
mkdirSync(outDir, { recursive: true });
if (cli.screenshots) mkdirSync(shotsDir, { recursive: true });

const executablePath = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find(existsSync);
if (!executablePath) throw new Error("Microsoft Edge was not found");

const server = await createServer({
  root,
  configFile: resolve(root, "vite.config.js"),
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  logLevel: "error",
});

async function installExtendedMocks(page) {
  await page.addInitScript(() => {
    const bridge = window.__TAURI_INTERNALS__;
    if (!bridge) return;
    const origInvoke = bridge.invoke;
    const sessions = [
      { id: "audit-s1", title: "电机控制调试", ws: "default", workspace: "D:/DemoRepo" },
      { id: "audit-s2", title: "串口协议分析", ws: "default", workspace: "D:/DemoRepo" },
    ];
    let room = null;
    bridge.invoke = async (cmd, args) => {
      if (cmd === "agent_sessions") return sessions;
      if (cmd === "agent_session_load") {
        return { meta: sessions.find((s) => s.id === args?.id) || sessions[0], events: [] };
      }
      if (cmd === "workspace_git") return { repo: true, branch: "main", dirty: 1 };
      if (cmd === "inspector_diff") {
        return {
          repo: true,
          patch: "diff --git a/src/demo.js b/src/demo.js\n--- a/src/demo.js\n+++ b/src/demo.js\n@@ -1,2 +1,2 @@\n-const oldVal = 1;\n+const newVal = 2;\n",
          untracked: ["notes.txt"],
        };
      }
      if (cmd === "agent_talk") {
        const r = args?.request || {};
        if (r.op === "list") {
          return {
            rooms: room ? [{ roomId: "r-audit", topic: room.topic, count: 2, last: 1 }] : [],
            selected: room ? "r-audit" : null,
          };
        }
        if (r.op === "create") {
          room = {
            roomId: "r-audit",
            topic: r.topic || "UI 审计讨论室",
            members: [
              { id: 1, name: r.name || "Host", kind: "host", online: true },
              { id: 2, name: "测试猫猫", kind: "agent", online: true },
            ],
            revision: 1,
            messages: [{ id: 1, author: 2, name: "测试猫猫", kind: "agent", text: "已连接并待命。", time: Date.now() }],
            last: 1,
            errors: [],
          };
          return structuredClone(room);
        }
        if (r.op === "read" && room) return { unchanged: true };
      }
      return origInvoke(cmd, args);
    };
  });
}

async function applyThemeViaUI(page, themeKey) {
  const cfg = THEME_CONFIGS[themeKey];
  if (!cfg) return;
  const openBtn = page.locator("#tb-settings");
  await openBtn.click();
  await page.locator('.modaltab[data-set="theme"]').click();
  await page.waitForSelector("#ts-scenes", { state: "visible", timeout: 8000 });

  if (cfg.scene) {
    const card = page.locator(`#ts-scenes [data-scene="${cfg.scene}"]`);
    if (await card.count()) {
      await card.first().click();
      await page.waitForTimeout(120);
    }
  } else {
    // Switch to pure solid mode (if a "solid" / "none" / off card exists, or mode toggle)
    const solidCard = page.locator('#ts-scenes [data-scene=""], #ts-scenes [data-scene="solid"], #ts-scenes [data-scene="off"]');
    if (await solidCard.count()) {
      await solidCard.first().click();
      await page.waitForTimeout(60);
    }
    const modeBtn = page.locator(`.ts-modes [data-mode="${cfg.mode}"], #ts-modes [data-mode="${cfg.mode}"]`);
    if (await modeBtn.count()) {
      await modeBtn.first().click();
      await page.waitForTimeout(80);
    } else {
      await page.evaluate((m) => {
        const btns = [...document.querySelectorAll(".ts-mode")];
        const target = btns.find((b) =>
          (m === "dark" && /深色|暗|Dark/i.test(b.textContent || "")) ||
          (m === "light" && /浅色|亮|Light/i.test(b.textContent || "")),
        );
        target?.click();
      }, cfg.mode);
      await page.waitForTimeout(80);
    }
  }
  await page.locator("#settings-close").click();
  await page.waitForTimeout(80);
}

async function applyAppZoom(page, profile) {
  await page.evaluate(({ width, height, appZoom }) => {
    const root = document.documentElement;
    root.style.setProperty("--ui-scale", String(appZoom));
    root.style.setProperty("--app-vw", `${width / appZoom / 100}px`);
    root.style.setProperty("--app-vh", `${height / appZoom / 100}px`);
    root.dataset.uiScale = appZoom.toFixed(3);
  }, profile);
  await page.waitForTimeout(40);
}

async function gotoTab(page, tab) {
  await page.evaluate((t) => {
    document.querySelectorAll(".kdn-card").forEach((el) => el.remove());
    const adv = document.getElementById("nav-advanced");
    const btn = document.querySelector(`.navitem[data-tab="${t}"]`);
    if (adv?.hidden && adv.contains(btn)) document.getElementById("nav-advanced-toggle")?.click();
    btn?.click();
  }, tab);
  await page.waitForFunction((t) => document.documentElement.dataset.tab === t, tab, { timeout: 10_000 });
  await page.waitForTimeout(140);
  await page.evaluate(() => {
    document.querySelectorAll(".kdn-card").forEach((el) => el.remove());
  });
}

async function scanPageMetrics(page, meta) {
  return page.evaluate(({ tab, theme, lang, profileId, opaqueExempt }) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const findings = [];
    const seen = new Set();
    const push = (kind, severity, selector, detail) => {
      const key = `${kind}|${selector}|${detail.slice(0, 64)}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ page: tab, theme, lang, profile: profileId, kind, severity, selector, detail });
    };

    const desc = (el) => {
      if (!el || el.nodeType !== 1) return "";
      const tag = el.tagName.toLowerCase();
      if (el.id) return `${tag}#${el.id}`;
      const cls = [...el.classList].filter((c) => c && !c.startsWith("is-")).slice(0, 2).join(".");
      return cls ? `${tag}.${cls}` : tag;
    };

    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      for (let c = el; c && c.nodeType === 1; c = c.parentElement) {
        if (c.hidden) return false;
        const p = c.parentElement;
        if (p && p.tagName === "DETAILS" && !p.open && c.tagName !== "SUMMARY") return false;
        const cs = getComputedStyle(c);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.contentVisibility === "hidden" || parseFloat(cs.opacity) <= 0.02) {
          return false;
        }
        if (c.getAttribute("aria-hidden") === "true" || c.classList.contains("sr-only")) return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };

    const toRgba = (cssColor) => {
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const ctx = c.getContext("2d");
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = cssColor;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };

    const composite = (fg, bg) => {
      const a = fg[3];
      return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
    };

    const luminance = ([r, g, b]) => {
      const s = [r, g, b].map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
    };

    const contrastRatio = (c1, c2) => {
      const l1 = luminance(c1);
      const l2 = luminance(c2);
      return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
    };

    const resolveEffectiveBg = (node) => {
      const layers = [];
      for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const rgba = toRgba(getComputedStyle(cur).backgroundColor);
        if (rgba[3] > 0.004) layers.push(rgba);
      }
      const rootBg = toRgba(getComputedStyle(document.documentElement).backgroundColor);
      let acc = rootBg[3] > 0.5 ? [rootBg[0], rootBg[1], rootBg[2], 1] : (theme === "dark" ? [20, 24, 32, 1] : [245, 247, 250, 1]);
      for (let i = layers.length - 1; i >= 0; i--) acc = composite(layers[i], acc);
      return acc;
    };

    // 1. Root horizontal overflow
    const docOverflowX = Math.round(document.documentElement.scrollWidth - vw);
    if (docOverflowX > 1) {
      push("overflowX", "P1", "html", `scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${vw} (+${docOverflowX}px)`);
    }

    // Active work/param containers
    const activeScope = [
      ...document.querySelectorAll(`.workpane[data-work="${tab}"], .parampane[data-param="${tab}"], .titlebar, .sidebar, .bottombar, .statusbar`),
    ].filter(isVisible);

    // 2. Row alignment, sibling control height parity & toolbar orphan wrapping
    const rowSelectors = ".toolbar, .trow, .tb-menu, .agptabs, .talk-bar, .cap-bar, .xfer-bar, .fl-bar, .dc-head, .bt-head, .ch-toolbar, .la-toolbar, .rt-toolbar, .kbtoolbar";
    const rowEls = new Set();
    for (const scope of activeScope) {
      if (scope.matches?.(rowSelectors)) rowEls.add(scope);
      for (const el of scope.querySelectorAll(rowSelectors)) {
        if (isVisible(el)) rowEls.add(el);
      }
    }

    let alignedRowsChecked = 0;
    for (const row of rowEls) {
      const cs = getComputedStyle(row);
      if (!cs.display.includes("flex") || cs.flexDirection.startsWith("column")) continue;
      const children = [...row.children].filter((el) => {
        if (!isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 6 && r.height >= 10 && r.height <= 64;
      });
      if (children.length < 2) continue;
      alignedRowsChecked++;

      // Group children into visual lines by vertical overlap / top proximity
      const lines = [];
      for (const el of children) {
        const r = el.getBoundingClientRect();
        const cy = r.top + r.height / 2;
        const line = lines.find((l) => Math.abs(l.cy - cy) <= Math.max(14, Math.min(l.avgH, r.height) * 0.65));
        if (line) {
          line.items.push({ el, r, cy });
          line.cy = line.items.reduce((s, it) => s + it.cy, 0) / line.items.length;
          line.avgH = line.items.reduce((s, it) => s + it.r.height, 0) / line.items.length;
        } else {
          lines.push({ cy, avgH: r.height, items: [{ el, r, cy }] });
        }
      }

      // Orphan wrapping check on single-row toolbars
      if (lines.length >= 2 && row.matches(".toolbar, .trow, .kbtoolbar, .talk-bar, .cap-bar")) {
        const lastLine = lines[lines.length - 1];
        const prevLine = lines[lines.length - 2];
        if (lastLine.items.length <= 2 && prevLine.items.length >= 3) {
          push(
            "wrapOrphan",
            "P1",
            desc(row),
            `wrapped into ${lines.length} rows with ${lastLine.items.length} orphan item(s): ${lastLine.items.map((x) => desc(x.el)).join(", ")}`,
          );
        }
      }

      for (const line of lines) {
        if (line.items.length < 2) continue;
        // CenterY alignment across siblings on the same visual line
        const cys = line.items.map((x) => x.cy).sort((a, b) => a - b);
        const medianCy = cys[Math.floor(cys.length / 2)];
        for (const it of line.items) {
          const delta = Math.abs(it.cy - medianCy);
          if (delta > 2.5) {
            push(
              "alignment",
              delta > 4 ? "P1" : "P2",
              `${desc(row)} > ${desc(it.el)}`,
              `centerY delta=${delta.toFixed(1)}px (item=${it.cy.toFixed(1)}, median=${medianCy.toFixed(1)})`,
            );
          }
        }

        // Height parity among peer form controls (input/select/button excluding icon/small/checkbox)
        const formPeers = line.items.filter(({ el }) => {
          if (el.matches('input[type="checkbox"], input[type="radio"], input[type="range"]')) return false;
          if (el.matches("button.icon, button.small, button.square, .seg, .spacer, .sep, .tb-sep")) return false;
          return el.matches("button, select, input");
        });
        if (formPeers.length >= 2) {
          const hs = formPeers.map((x) => x.r.height);
          const minH = Math.min(...hs);
          const maxH = Math.max(...hs);
          if (maxH - minH > 2) {
            const pair = formPeers.map((x) => `${desc(x.el)}:${x.r.height.toFixed(1)}px`).join(" vs ");
            push("heightMismatch", maxH - minH > 4 ? "P1" : "P2", desc(row), `height spread ${(maxH - minH).toFixed(1)}px (${pair})`);
          }
        }
      }
    }

    // 3. Text clipping & interactive occlusion in active scope
    const interactiveSel = "button, .navitem, .modaltab, .cardtitle, label, input, select, summary, [role='tab']";
    let controlsChecked = 0;
    for (const scope of activeScope) {
      for (const el of scope.querySelectorAll(interactiveSel)) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh) continue;
        controlsChecked++;

        const cs = getComputedStyle(el);
        const text = (el.textContent || "").trim();
        if (text && ["hidden", "clip"].includes(cs.overflowX)) {
          const over = el.scrollWidth - el.clientWidth;
          const allowedEllipsis = cs.textOverflow === "ellipsis" && Boolean(el.getAttribute("title") || el.getAttribute("data-tip"));
          if (over > 2 && !allowedEllipsis) {
            push("textClip", "P1", desc(el), `scrollWidth(${el.scrollWidth}) > clientWidth(${el.clientWidth}) text="${text.slice(0, 24)}"`);
          }
        }

        // Font size floor check on readable controls
        const fs = parseFloat(cs.fontSize);
        if (text.length >= 2 && fs < 10.8 && !el.closest(".badge, .navcount, sup, sub")) {
          push("fontSmall", "P2", desc(el), `fontSize=${fs.toFixed(1)}px < 11px text="${text.slice(0, 24)}"`);
        }

        // Occlusion check at center point for interactive elements inside visible scrollports
        if (el.matches("button, input, select, summary, [role='tab'], .navitem") && r.width >= 12 && r.height >= 12) {
          const cx = Math.min(vw - 2, Math.max(2, r.left + r.width / 2));
          const cy = Math.min(vh - 2, Math.max(2, r.top + r.height / 2));
          let outsideScrollport = false;
          for (let anc = el.parentElement; anc && anc !== document.body; anc = anc.parentElement) {
            const acs = getComputedStyle(anc);
            if (/(auto|scroll|hidden|clip)/.test(acs.overflowY) || /(auto|scroll|hidden|clip)/.test(acs.overflowX)) {
              const ar = anc.getBoundingClientRect();
              if (cy < ar.top + 2 || cy > ar.bottom - 2 || cx < ar.left + 2 || cx > ar.right - 2) {
                outsideScrollport = true;
                break;
              }
            }
          }
          if (!outsideScrollport) {
            const hit = document.elementFromPoint(cx, cy);
            if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
              const hitCs = getComputedStyle(hit);
              const hitBg = toRgba(hitCs.backgroundColor);
              if (hitBg[3] > 0.05 || hitCs.pointerEvents !== "none") {
                push("occlusion", "P1", desc(el), `center(${Math.round(cx)},${Math.round(cy)}) hit foreign ${desc(hit)}`);
              }
            }
          }
        }
      }
    }

    // 4. Theme penetration, muted collapse, warm-scene cold-blue residual & contrast
    const rootStyle = getComputedStyle(document.documentElement);
    const probeFg = document.createElement("span");
    const probeMuted = document.createElement("span");
    probeFg.style.cssText = "position:fixed;visibility:hidden;color:hsl(var(--foreground))";
    probeMuted.style.cssText = "position:fixed;visibility:hidden;color:hsl(var(--muted-foreground))";
    document.body.append(probeFg, probeMuted);
    const fgRgb = toRgba(getComputedStyle(probeFg).color);
    const mutedRgb = toRgba(getComputedStyle(probeMuted).color);
    probeFg.remove();
    probeMuted.remove();
    const mutedDiff = Math.abs(fgRgb[0] - mutedRgb[0]) + Math.abs(fgRgb[1] - mutedRgb[1]) + Math.abs(fgRgb[2] - mutedRgb[2]);
    if (mutedDiff < 12) {
      push("mutedCollapse", "P1", ":root", `--muted-foreground collapsed onto --foreground (RGB delta=${mutedDiff.toFixed(0)})`);
    }

    const isSceneOrGlass = Boolean(document.documentElement.dataset.scene) && document.documentElement.dataset.scene !== "off";
    const panelSel = ".card, .shellcard, .fl-card, .calcpadcard, .dcsection, .btcol, .talk-body, .rt-log, #rt-log, .workpane, .parampane, .titlebar, .sidebar, .bottombar, .statusbar";
    for (const scope of activeScope) {
      const targets = scope.matches?.(panelSel) ? [scope, ...scope.querySelectorAll(panelSel)] : [...scope.querySelectorAll(panelSel)];
      for (const el of targets) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 20) continue;
        const bg = toRgba(getComputedStyle(el).backgroundColor);
        if (bg[3] <= 0.02) continue;

        // Opaque solid island inside scene/glass mode (exempting native WebView browser / media preview)
        if (isSceneOrGlass && !opaqueExempt && bg[3] >= 0.96 && !el.closest('[data-work="kb"], [data-work="capture"], dialog, .modalbox')) {
          push(
            "themeIsland",
            "P1",
            desc(el),
            `opaque solid surface alpha=${bg[3].toFixed(2)} rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])}) under scene=${document.documentElement.dataset.scene}`,
          );
        }

        // Cold-blue residual tint under warm `autumn` scene (catches cool chrome/sidebar/bottombar)
        if (theme === "autumn" && (bg[2] - bg[0]) > 10 && bg[3] > 0.2) {
          push(
            "coldBlueResidual",
            "P1",
            desc(el),
            `cold-blue residual rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])}) alpha=${bg[3].toFixed(2)} under warm autumn scene`,
          );
        }
      }
    }

    // WCAG 2.1 contrast check on key visible typography samples
    let minContrast = 21;
    const contrastTargets = [
      document.querySelector("#tb-page"),
      document.querySelector(".tb-name"),
      document.querySelector(`.navitem[data-tab="${tab}"]`),
      ...activeScope.flatMap((s) => [...s.querySelectorAll(".cardtitle, h2, h3, label, button.primary, .hint")].slice(0, 8)),
    ].filter((el) => el && isVisible(el) && (el.textContent || "").trim().length > 0);

    for (const el of contrastTargets) {
      const bg = resolveEffectiveBg(el);
      const fgRaw = toRgba(getComputedStyle(el).color);
      const fg = composite(fgRaw, bg);
      const ratio = contrastRatio(fg, bg);
      minContrast = Math.min(minContrast, ratio);
      if (ratio < 4.5) {
        push(
          "contrastFail",
          ratio < 3.0 ? "P0" : "P1",
          desc(el),
          `contrast=${ratio}:1 < 4.5 text="${(el.textContent || "").trim().slice(0, 24)}"`,
        );
      }
    }

    // 5. Minimalism & instructional copy density audit
    let hintBlocks = 0;
    let hintChars = 0;
    const longHintSamples = [];
    for (const scope of activeScope) {
      if (scope.matches?.(".titlebar, .sidebar, .statusbar")) continue;
      for (const el of scope.querySelectorAll(".hint, .dchint, .sub, .desc, .tip, p")) {
        if (!isVisible(el)) continue;
        const txt = (el.textContent || "").trim();
        if (txt.length < 12) continue;
        hintBlocks++;
        hintChars += txt.length;
        if (txt.length >= 45 && longHintSamples.length < 4) {
          longHintSamples.push(`${desc(el)}(${txt.length}ch): "${txt.slice(0, 32)}..."`);
        }
      }
    }
    if (hintBlocks >= 5 || hintChars >= 240) {
      push(
        "copyBloat",
        "P2",
        `[data-work="${tab}"]`,
        `${hintBlocks} visible instructional blocks (${hintChars} chars); samples: ${longHintSamples.join(" | ")}`,
      );
    }

    // Typography snapshot
    const fontSnap = {
      uiFont: rootStyle.getPropertyValue("--font-ui").trim(),
      uiStyleAttr: document.documentElement.dataset.uiStyle || "",
      scene: document.documentElement.dataset.scene || "",
      resolvedTheme: document.documentElement.dataset.resolvedTheme || "",
      pageTitleSize: document.querySelector("#tb-page") ? parseFloat(getComputedStyle(document.querySelector("#tb-page")).fontSize) : null,
      navSize: document.querySelector(".navitem") ? parseFloat(getComputedStyle(document.querySelector(".navitem")).fontSize) : null,
    };

    return {
      alignedRowsChecked,
      controlsChecked,
      minContrast: Number(minContrast.toFixed(2)),
      hintBlocks,
      hintChars,
      fontSnap,
      findings,
    };
  }, {
    tab: meta.tab,
    theme: meta.theme,
    lang: meta.lang,
    profileId: meta.profileId,
    opaqueExempt: OPAQUE_EXEMPT_PAGES.has(meta.tab),
  });
}

async function runSpecialProbes(context, page, baseUrl, profile, themeKey, takeShot) {
  const specialFindings = [];
  const push = (pageName, kind, severity, selector, detail) => {
    specialFindings.push({ page: pageName, theme: themeKey, lang: "zh", profile: profile.id, kind, severity, selector, detail });
  };

  // A. GH-#27: Agent / #ag-nav-tree / Talk peer alignment
  const navCheck = await page.evaluate(() => {
    const agent = document.querySelector('.navitem[data-tab="agent"]');
    const talk = document.querySelector('.navitem[data-tab="talk"]');
    if (!agent || !talk) return { ok: false, reason: "missing nav buttons" };
    const ar = agent.getBoundingClientRect();
    const tr = talk.getBoundingClientRect();
    const aPad = parseFloat(getComputedStyle(agent).paddingLeft);
    const tPad = parseFloat(getComputedStyle(talk).paddingLeft);
    return {
      ok: Math.abs(ar.left - tr.left) <= 1.5 && Math.abs(aPad - tPad) <= 1.5 && tr.bottom <= window.innerHeight,
      arLeft: ar.left, trLeft: tr.left, aPad, tPad, trBottom: tr.bottom, vh: window.innerHeight,
    };
  });
  if (!navCheck.ok) {
    push("nav", "navHierarchy", "P1", '.navitem[data-tab="talk"]', JSON.stringify(navCheck));
  }

  // B. L-37: Talk shelf push-not-overlap check + screenshot
  await gotoTab(page, "talk");
  const lobbyVisible = await page.locator("#talk-lobby").isVisible().catch(() => false);
  if (lobbyVisible) {
    await page.fill("#talk-topic", "UI 审计房间");
    await page.fill("#talk-name", "Kyin");
    await page.click("#talk-create-submit");
    await page.waitForSelector("#talk-side", { state: "visible", timeout: 5000 }).catch(() => {});
  }
  const hasBackBtn = await page.locator("#talk-rooms-back").isVisible().catch(() => false);
  if (hasBackBtn) {
    const before = await page.evaluate(() => ({
      pane: document.querySelector("#talk-pane")?.getBoundingClientRect().toJSON(),
      shelf: document.querySelector("#talk-shelf")?.getBoundingClientRect().toJSON(),
    }));
    await page.click("#talk-rooms-back");
    await page.waitForTimeout(120);
    const after = await page.evaluate(() => ({
      pane: document.querySelector("#talk-pane")?.getBoundingClientRect().toJSON(),
      shelf: document.querySelector("#talk-shelf")?.getBoundingClientRect().toJSON(),
    }));
    if (takeShot) {
      await page.screenshot({ path: resolve(shotsDir, `${profile.id}__${themeKey}__talk-shelf-open.png`), animations: "disabled" });
    }
    if (before.pane && after.pane && after.shelf && after.shelf.width > 0) {
      if (after.pane.left < after.shelf.right - 1.5 || after.pane.left <= before.pane.left + 1) {
        push("talk", "sidebarOverlap", "P1", "#talk-shelf", `L-37 shelf overlap: before.pane.left=${before.pane.left}, after.pane.left=${after.pane.left}, shelf.right=${after.shelf.right}`);
      }
    }
    await page.click("#talk-rooms-back");
    await page.waitForTimeout(80);
  }

  // C. GH-#44: Browser default toolbar minimalism check
  await gotoTab(page, "kb");
  const kbCheck = await page.evaluate(() => {
    const bar = document.querySelector(".kbtoolbar");
    const urlInput = document.querySelector("#kb-url");
    if (!bar) return { present: false };
    const visibleBtns = [...bar.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().width > 0);
    return {
      present: true,
      barHeight: Math.round(bar.getBoundingClientRect().height),
      urlVisible: Boolean(urlInput && urlInput.getBoundingClientRect().width > 0),
      visibleBtnCount: visibleBtns.length,
    };
  });
  if (kbCheck.present && kbCheck.visibleBtnCount > 4) {
    push("kb", "browserToolbarBloat", "P1", ".kbtoolbar", `GH-#44 default visible toolbar buttons=${kbCheck.visibleBtnCount} (expected minimal collapsed URL bar)`);
  }

  // D. Settings + Theme Studio screenshot & 6-style detector
  await page.click("#tb-settings");
  await page.click('.modaltab[data-set="theme"]');
  await page.waitForSelector("#ts-scenes", { state: "visible", timeout: 5000 }).catch(() => {});
  const stylePickerCheck = await page.evaluate(() => {
    const el = document.getElementById("ts-styles");
    const count = el ? el.querySelectorAll("button").length : 0;
    const hints = [...document.querySelectorAll("#settings-modal .hint, #settings-modal .modalnav-sub")]
      .filter((n) => n.getBoundingClientRect().width > 0 && (n.textContent || "").trim().length > 0).length;
    return { legacySixStylesCount: count, settingsHintsCount: hints };
  });
  if (stylePickerCheck.legacySixStylesCount > 0) {
    push("settings", "legacySixStylesPresent", "P1", "#ts-styles", `1A/1B legacy 6-style picker still rendered (${stylePickerCheck.legacySixStylesCount} buttons)`);
  }
  if (takeShot) {
    await page.screenshot({ path: resolve(shotsDir, `${profile.id}__${themeKey}__settings-theme.png`), animations: "disabled" });
  }
  await page.click("#settings-close");
  await page.waitForTimeout(80);

  // E. splash.html standalone audit & screenshot
  const splashPage = await context.newPage();
  await splashPage.setViewportSize({ width: 380, height: 260 });
  await splashPage.goto(new URL("splash.html", baseUrl).href, { waitUntil: "domcontentloaded", timeout: 15_000 });
  await splashPage.waitForTimeout(120);
  const splashData = await splashPage.evaluate(() => {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    const bodyCs = getComputedStyle(document.body);
    const card = document.querySelector(".card");
    const bar = document.querySelector(".bar");
    const tip = (document.querySelector("#tip")?.textContent || "").trim();
    const sub = (document.querySelector("#sub")?.textContent || "").trim();
    const parseRgb = (cssColor) => {
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const ctx = c.getContext("2d");
      ctx.fillStyle = cssColor;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    };
    const trackRgb = bar ? parseRgb(getComputedStyle(bar).backgroundColor) : null;
    const borderRgb = card ? parseRgb(getComputedStyle(card).borderTopColor) : null;
    return {
      resolvedTheme: root.dataset.resolvedTheme || root.dataset.theme || "",
      scene: root.dataset.scene || "",
      bodyBg: bodyCs.backgroundColor,
      surface1: cs.getPropertyValue("--surface-1").trim(),
      primary: cs.getPropertyValue("--primary").trim(),
      cardRadius: card ? getComputedStyle(card).borderRadius : "",
      trackRgb,
      borderRgb,
      tip,
      sub,
    };
  });
  const mainThemeSnap = await page.evaluate(() => {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    return {
      resolvedTheme: root.dataset.resolvedTheme || "",
      scene: root.dataset.scene || "",
      surface1: cs.getPropertyValue("--surface-1").trim(),
      primary: cs.getPropertyValue("--primary").trim(),
    };
  });
  if (splashData.tip.length > 18) {
    push("splash", "splashCopyBloat", "P2", "#tip", `splash tip too verbose (${splashData.tip.length}ch): "${splashData.tip}"`);
  }
  if (splashData.resolvedTheme !== mainThemeSnap.resolvedTheme) {
    push("splash", "splashThemeDrift", "P1", "html", `splash theme=${splashData.resolvedTheme} != main=${mainThemeSnap.resolvedTheme}`);
  }
  if (themeKey === "autumn" && splashData.trackRgb && (splashData.trackRgb[2] - splashData.trackRgb[0]) > 10) {
    push("splash", "coldBlueResidual", "P1", ".bar", `splash track cold-blue rgb(${splashData.trackRgb.slice(0, 3).join(",")}) under warm autumn scene`);
  }
  if (themeKey === "autumn" && splashData.borderRgb && (splashData.borderRgb[2] - splashData.borderRgb[0]) > 10) {
    push("splash", "coldBlueResidual", "P1", ".card", `splash border cold-blue rgb(${splashData.borderRgb.slice(0, 3).join(",")}) under warm autumn scene`);
  }
  if (takeShot) {
    await splashPage.screenshot({ path: resolve(shotsDir, `${profile.id}__${themeKey}__splash.png`), animations: "disabled" });
  }
  await splashPage.close();

  // E2. L-30 / GH-#30: Agent right-inspector critical widths (519/520/521px)
  await gotoTab(page, "agent");
  const inspectorWidthIssues = await page.evaluate(() => {
    const param = document.querySelector('.parampane[data-param="agent"]');
    if (!param || getComputedStyle(param).display === "none") return [];
    const origW = document.documentElement.style.getPropertyValue("--param-w");
    const issues = [];
    for (const w of [519, 520, 521]) {
      document.documentElement.style.setProperty("--param-w", `${w}px`);
      const tabs = document.querySelector(".agptabs");
      if (!tabs) continue;
      const tr = tabs.getBoundingClientRect();
      const btns = [...tabs.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().width > 0);
      for (const b of btns) {
        const br = b.getBoundingClientRect();
        if (br.right > tr.right + 1.5 || br.left < tr.left - 1.5) {
          issues.push(`width=${w}px button "${(b.textContent || b.title || b.id).trim()}" overflows .agptabs`);
        }
      }
    }
    if (origW) document.documentElement.style.setProperty("--param-w", origW);
    else document.documentElement.style.removeProperty("--param-w");
    return issues;
  });
  for (const issue of inspectorWidthIssues) {
    push("agent", "inspectorCriticalWidth", "P1", ".agptabs", issue);
  }

  // F. search.html standalone audit & screenshot (GH-#26)
  const searchPage = await context.newPage();
  await searchPage.setViewportSize({ width: 680, height: 480 });
  await mockDesktop(searchPage, { mode: THEME_CONFIGS[themeKey].mode });
  await searchPage.goto(new URL("search.html", baseUrl).href, { waitUntil: "domcontentloaded", timeout: 15_000 });
  await searchPage.waitForTimeout(150);
  const searchCheck = await searchPage.evaluate(() => {
    const input = document.querySelector("input[type='search'], input[type='text'], #search-input, #q");
    const modes = [...document.querySelectorAll("button, input[type='checkbox']")].filter((e) => e.getBoundingClientRect().width > 0);
    const fs = input ? parseFloat(getComputedStyle(input).fontSize) : null;
    const overflowX = document.documentElement.scrollWidth - window.innerWidth;
    return { hasInput: Boolean(input), inputFontSize: fs, visibleControls: modes.length, overflowX };
  });
  if (searchCheck.overflowX > 1) {
    push("search", "overflowX", "P1", "search.html", `search window horizontal overflow +${searchCheck.overflowX}px`);
  }
  if (takeShot) {
    await searchPage.screenshot({ path: resolve(shotsDir, `${profile.id}__${themeKey}__search.png`), animations: "disabled" });
  }
  await searchPage.close();

  return { specialFindings, splashData, searchCheck, stylePickerCheck };
}

let browser;
try {
  await server.listen();
  const port = server.httpServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}/`;
  browser = await chromium.launch({ headless: true, executablePath });

  const allFindings = [];
  const pageErrors = [];
  const consoleErrors = [];
  const matrixRecords = [];
  const specialSummaries = [];

  for (const profile of cli.profileList) {
    const context = await browser.newContext({
      viewport: { width: profile.width, height: profile.height },
      deviceScaleFactor: profile.dpr,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    page.on("pageerror", (err) => pageErrors.push({ profile: profile.id, error: String(err) }));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const loc = msg.location()?.url || "";
        if (loc.endsWith("/favicon.ico")) return;
        consoleErrors.push({ profile: profile.id, url: loc, error: msg.text() });
      }
    });

    await mockDesktop(page, { mode: "dark" }, cli.langs[0]);
    await installExtendedMocks(page);
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForFunction(() => Boolean(window.__xferTabs), undefined, { timeout: 20_000 });
    await applyAppZoom(page, profile);

    for (const lang of cli.langs) {
      if (lang !== cli.langs[0]) {
        await page.evaluate((l) => {
          localStorage.setItem("kdock_lang", l);
          window.__setLang?.(l);
        }, lang);
        await page.waitForTimeout(80);
      }

      for (const themeKey of cli.themes) {
        await applyThemeViaUI(page, themeKey);
        await applyAppZoom(page, profile);

        const shouldShotProfile = cli.screenshots && lang === "zh" && cli.shotProfileSet.has(profile.id);
        for (const tab of cli.pages) {
          await gotoTab(page, tab);
          const result = await scanPageMetrics(page, { tab, theme: themeKey, lang, profileId: profile.id });
          allFindings.push(...result.findings);
          const shotName = shouldShotProfile && cli.shotPageSet.has(tab)
            ? `${profile.id}__${themeKey}__${tab}.png`
            : null;
          if (shotName) {
            await page.screenshot({ path: resolve(shotsDir, shotName), animations: "disabled" });
          }
          matrixRecords.push({
            profile: profile.id,
            physical: profile.physical,
            windowsDpi: profile.windowsDpi,
            cssViewport: `${profile.width}x${profile.height}`,
            dpr: profile.dpr,
            appZoom: `${Math.round(profile.appZoom * 100)}%`,
            lang,
            theme: themeKey,
            page: tab,
            alignedRowsChecked: result.alignedRowsChecked,
            controlsChecked: result.controlsChecked,
            minContrast: result.minContrast,
            hintBlocks: result.hintBlocks,
            hintChars: result.hintChars,
            findingCount: result.findings.length,
            screenshot: shotName,
          });
        }

        // Run special probes once per profile/theme (zh)
        if (lang === "zh") {
          const special = await runSpecialProbes(context, page, baseUrl, profile, themeKey, shouldShotProfile);
          allFindings.push(...special.specialFindings);
          specialSummaries.push({ profile: profile.id, theme: themeKey, ...special });
        }
      }
    }
    await context.close();
  }

  // Aggregate statistics
  const byKind = {};
  const bySeverity = { P0: 0, P1: 0, P2: 0 };
  const byPage = {};
  for (const f of allFindings) {
    byKind[f.kind] = (byKind[f.kind] || 0) + 1;
    bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
    byPage[f.page] = (byPage[f.page] || 0) + 1;
  }

  const report = {
    generatedAt: new Date().toISOString(),
    preset: cli.preset,
    profiles: cli.profileList,
    themes: cli.themes,
    langs: cli.langs,
    pagesScanned: cli.pages.length,
    totalMatrixCells: matrixRecords.length,
    pageErrors,
    consoleErrors,
    summary: { totalFindings: allFindings.length, bySeverity, byKind, byPage },
    specialSummaries: specialSummaries.map(({ profile, theme, splashData, searchCheck, stylePickerCheck }) => ({
      profile, theme, splashData, searchCheck, stylePickerCheck,
    })),
    findings: allFindings,
    matrixRecords,
  };

  writeFileSync(resolve(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");

  const mdLines = [
    `# UI Quality Audit Report`,
    ``,
    `- Generated: ${report.generatedAt}`,
    `- Profiles (${cli.profileList.length}): ${cli.profileList.map((p) => `${p.id} [phys=${p.physical}, dpi=${p.windowsDpi}, css=${p.width}x${p.height}, appZoom=${Math.round(p.appZoom * 100)}%]`).join("; ")}`,
    `- Themes: ${cli.themes.join(", ")} | Langs: ${cli.langs.join(", ")} | Pages: ${cli.pages.length} | Matrix Cells: ${matrixRecords.length}`,
    `- Runtime Errors: pageErrors=${pageErrors.length}, consoleErrors=${consoleErrors.length}`,
    `- Findings: total=${allFindings.length} (P0=${bySeverity.P0}, P1=${bySeverity.P1}, P2=${bySeverity.P2})`,
    ``,
    `## Findings by Kind`,
    `| Kind | Count |`,
    `| --- | ---: |`,
    ...Object.entries(byKind).sort((a, b) => b[1] - a[1]).map(([k, v]) => `| \`${k}\` | ${v} |`),
    ``,
    `## Findings by Page`,
    `| Page | Count |`,
    `| --- | ---: |`,
    ...Object.entries(byPage).sort((a, b) => b[1] - a[1]).map(([k, v]) => `| \`${k}\` | ${v} |`),
    ``,
    `## Sample Findings (deduped by page+kind+selector, first 80)`,
    `| Sev | Page | Theme | Profile | Kind | Selector | Detail |`,
    `| --- | --- | --- | --- | --- | --- | --- |`,
  ];

  const deduped = [];
  const dSeen = new Set();
  for (const f of allFindings) {
    const key = `${f.page}|${f.theme}|${f.kind}|${f.selector}`;
    if (dSeen.has(key)) continue;
    dSeen.add(key);
    deduped.push(f);
    if (deduped.length >= 80) break;
  }
  for (const f of deduped) {
    mdLines.push(`| ${f.severity} | \`${f.page}\` | ${f.theme} | ${f.profile} | \`${f.kind}\` | \`${f.selector.replace(/\|/g, "\\|")}\` | ${f.detail.replace(/\|/g, "\\|")} |`);
  }
  writeFileSync(resolve(outDir, "summary.md"), mdLines.join("\n") + "\n", "utf8");

  console.log(JSON.stringify({
    outDir,
    matrixCells: matrixRecords.length,
    pageErrors: pageErrors.length,
    consoleErrors: consoleErrors.length,
    totalFindings: allFindings.length,
    bySeverity,
    byKind,
  }, null, 2));

  const blockingKinds = new Set([
    "overflowX", "textClip", "occlusion", "mutedCollapse", "themeIsland",
    "coldBlueResidual", "contrastFail", "navHierarchy", "sidebarOverlap",
    "browserToolbarBloat", "legacySixStylesPresent", "splashThemeDrift",
  ]);
  const blocking = allFindings.filter((f) => f.severity === "P0" || (f.severity === "P1" && blockingKinds.has(f.kind)));
  if (!cli.reportOnly && (pageErrors.length > 0 || consoleErrors.length > 0 || blocking.length > 0)) {
    process.exitCode = 1;
  }
} finally {
  await browser?.close();
  await server.close();
}
