/**
 * Wave 5 Automated Zero-Occlusion & Zero-Text-Clipping Gate (Edge Playwright, aligned to QA2 #486).
 *
 * Scans real rendered KDock pages across viewports, languages, and themes (dark, light, glass) using:
 * 1. `TreeWalker(NodeFilter.SHOW_TEXT)` + `Range.getClientRects()` per-line geometry:
 *    - Separates scrollable-container scrollport clipping from viewport clipping: computes RAW
 *      overflow loss BEFORE clamping visible geometry (`> 1px` X or `> 2px` Y fails; explicit
 *      `text-overflow: ellipsis` WITH `title`/`data-tip` on non-primary-button text is allowed).
 * 2. Start / Mid / End 3-point `document.elementFromPoint` occlusion checks per visible text line:
 *    - Distinguishes pure text visual visibility (transparent pointer-only cover does not false-positive)
 *      vs interactive control clickability (`button`, `[role='tab']`, `summary`, `input`, `select`,
 *      where ANY foreign hit fails).
 * 3. Covers `<input>`, `<select>`, and visible `<svg> <text>/<tspan>` elements, asserts non-zero
 *    workspace samples per page, and runs 7 built-in positive/negative self-tests before scanning.
 *
 * CLI flags:
 *   --pages=link,usb,batch,...     (default: all 22 pages)
 *   --langs=zh,en                  (default: zh,en)
 *   --viewports=1440x900,1366x768  (default: 1440x900,1366x768)
 *   --themes=dark,light,glass      (default: dark,light,glass)
 *   --report-only                  (emit JSON report without exiting non-zero on findings)
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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

const THEME_CONFIGS = {
  dark: { name: "dark", theme: "dark", preset: "obsidian", glass: "0", scene: "off" },
  light: { name: "light", theme: "light", preset: "paper", glass: "0", scene: "off" },
  glass: { name: "glass", theme: "dark", preset: "mocha", glass: "1", scene: "whale" },
};

function parseCli(argv) {
  const args = {
    pages: ALL_22_PAGES,
    langs: ["zh", "en"],
    viewports: [
      { width: 1440, height: 900, label: "1440x900" },
      { width: 1366, height: 768, label: "1366x768" },
    ],
    themes: ["dark", "light", "glass"],
    reportOnly: false,
  };
  for (const token of argv) {
    if (token === "--report-only") {
      args.reportOnly = true;
    } else if (token.startsWith("--pages=")) {
      const list = token.slice("--pages=".length).split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length) args.pages = list;
    } else if (token.startsWith("--langs=")) {
      const list = token.slice("--langs=".length).split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length) args.langs = list;
    } else if (token.startsWith("--viewports=")) {
      const parsed = token.slice("--viewports=".length).split(",").map((s) => {
        const m = /^(\d+)x(\d+)$/i.exec(s.trim());
        return m ? { width: Number(m[1]), height: Number(m[2]), label: `${m[1]}x${m[2]}` } : null;
      }).filter(Boolean);
      if (parsed.length) args.viewports = parsed;
    } else if (token.startsWith("--themes=")) {
      const list = token.slice("--themes=".length).split(",").map((s) => s.trim()).filter((s) => THEME_CONFIGS[s]);
      if (list.length) args.themes = list;
    }
  }
  return args;
}

const cli = parseCli(process.argv.slice(2));
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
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

let browser;
try {
  await server.listen();
  const port = server.httpServer.address().port;
  const url = `http://127.0.0.1:${port}/`;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: cli.viewports[0], reducedMotion: "reduce" });
  page.setDefaultTimeout(12_000);
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  await mockDesktop(page, { mode: "dark" });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForFunction(() => Boolean(window.__xferTabs), undefined, { timeout: 20_000 });

  const applyTheme = async (themeKey) => {
    const cfg = THEME_CONFIGS[themeKey] || THEME_CONFIGS.dark;
    await page.evaluate((c) => {
      const r = document.documentElement;
      r.dataset.resolvedTheme = c.theme;
      r.dataset.preset = c.preset;
      r.dataset.glass = c.glass;
      r.dataset.scene = c.scene;
    }, cfg);
    await page.waitForTimeout(40);
  };

  const gotoTab = async (tab) => {
    await page.evaluate((t) => {
      document.querySelectorAll(".kdn-card").forEach((el) => el.remove());
      const adv = document.getElementById("nav-advanced");
      const btn = document.querySelector(`.navitem[data-tab="${t}"]`);
      if (adv?.hidden && adv.contains(btn)) document.getElementById("nav-advanced-toggle")?.click();
      btn?.click();
    }, tab);
    await page.waitForFunction((t) => document.documentElement.dataset.tab === t, tab, { timeout: 10_000 });
    await page.waitForTimeout(160);
    await page.evaluate(() => {
      document.querySelectorAll(".kdn-card").forEach((el) => el.remove());
    });
  };

  const scanCurrentPage = (meta) => page.evaluate(({ tab, lang, viewport, theme }) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const findings = [];
    const seenKeys = new Set();
    let workspaceSamples = 0;

    const describeEl = (el) => {
      if (!el || el.nodeType !== 1) return "";
      const tag = el.tagName.toLowerCase();
      if (el.id) return `${tag}#${el.id}`;
      const cls = [...el.classList].filter((c) => c && !c.startsWith("is-")).slice(0, 2).join(".");
      return cls ? `${tag}.${cls}` : tag;
    };

    const isVisibleEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.hidden) return false;
        const p = cur.parentElement;
        if (p && p.tagName === "DETAILS" && !p.open && cur.tagName !== "SUMMARY") return false;
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.contentVisibility === "hidden" || parseFloat(cs.opacity) <= 0.01) return false;
        if (cur.getAttribute("aria-hidden") === "true") return false;
        if (cur.classList.contains("sr-only")) return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };

    const hasTooltip = (el) => {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.getAttribute("title") || cur.getAttribute("data-tip")) return true;
        if (cur.tagName === "BODY" || cur.classList.contains("workpane") || cur.classList.contains("parampane")) break;
      }
      return false;
    };

    const isPrimaryButton = (el) => {
      const btn = el.closest?.("button, a.btn, summary.btn, [role='button']");
      if (!btn) return false;
      return btn.classList.contains("primary") || btn.classList.contains("danger") || btn.closest(".titlebar") !== null;
    };

    const hasAllowedEllipsis = (el, clipAnc) => {
      if (isPrimaryButton(el)) return false;
      const csEl = getComputedStyle(el);
      const csAnc = clipAnc ? getComputedStyle(clipAnc) : null;
      const ellipsis = csEl.textOverflow === "ellipsis" || csAnc?.textOverflow === "ellipsis";
      return ellipsis && hasTooltip(el);
    };

    const isInteractiveEl = (el) => Boolean(
      el?.closest?.("button, a[href], summary, input, select, textarea, [role='button'], [role='tab'], [role='menuitem'], [role='option']"),
    );

    const parseAlpha = (bgStr) => {
      if (!bgStr || bgStr === "transparent") return 0;
      const srgb = /color\(\s*srgb\s+[\d.eE+-]+\s+[\d.eE+-]+\s+[\d.eE+-]+(?:\s*\/\s*([\d.eE+-]+))?\s*\)/.exec(bgStr);
      if (srgb) return srgb[1] === undefined ? 1 : Number(srgb[1]);
      const rgba = /rgba?\(\s*[\d.]+[,\s]+[\d.]+[,\s]+[\d.]+(?:[\s,/]+([\d.]+))?\s*\)/.exec(bgStr);
      if (!rgba) return 0;
      return rgba[1] === undefined ? 1 : Number(rgba[1]);
    };

    const hasDirectText = (el) => {
      for (const n of el.childNodes) {
        if (n.nodeType === 3 && (n.nodeValue || "").trim()) return true;
      }
      return false;
    };

    // Distinguishes visually opaque cover layers from transparent pointer-only layers
    const isVisuallyOpaqueOccluder = (hit, target) => {
      const targetAncs = new Set();
      for (let c = target; c; c = c.parentElement) targetAncs.add(c);
      for (let c = hit; c && c.nodeType === 1 && !targetAncs.has(c); c = c.parentElement) {
        const cs = getComputedStyle(c);
        const opacity = parseFloat(cs.opacity);
        if (opacity <= 0.02) return false;
        if (parseAlpha(cs.backgroundColor) * opacity > 0.08) return true;
        if (cs.backgroundImage && cs.backgroundImage !== "none") return true;
        const bf = cs.backdropFilter || cs.webkitBackdropFilter || "none";
        if (bf && bf !== "none") return true;
        if (["IMG", "CANVAS", "VIDEO", "IFRAME", "INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(c.tagName)) return true;
        if (hasDirectText(c)) return true;
      }
      return false;
    };

    const addFinding = (item) => {
      const key = `${item.kind}|${item.selector}|${item.text.slice(0, 32)}|${item.occluder}|${item.probe || ""}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      findings.push({ page: tab, lang, viewport, theme, ...item });
    };

    const isFixedContainingBlock = (el) => {
      const cs = getComputedStyle(el);
      return (
        (cs.transform && cs.transform !== "none")
        || (cs.filter && cs.filter !== "none")
        || (cs.backdropFilter && cs.backdropFilter !== "none")
        || (cs.perspective && cs.perspective !== "none")
        || (cs.contain && /(?:paint|layout|strict|content)/.test(cs.contain))
      );
    };

    const walkClippingAncestors = (startEl, includeSelf) => {
      const out = [];
      let inFixed = getComputedStyle(startEl).position === "fixed";
      if (includeSelf) out.push(startEl);
      for (let anc = startEl.parentElement; anc && anc !== document.body && anc !== document.documentElement; anc = anc.parentElement) {
        if (inFixed) {
          if (!isFixedContainingBlock(anc)) continue;
          inFixed = false;
        }
        out.push(anc);
        if (getComputedStyle(anc).position === "fixed") inFixed = true;
      }
      return out;
    };

    // Separate scrollport bounds (initialized to +/-Infinity, NEVER pre-clamped to vw/vh!)
    const getScrollWindow = (el) => {
      let top = -Infinity;
      let bottom = Infinity;
      let left = -Infinity;
      let right = Infinity;
      for (const anc of walkClippingAncestors(el, false)) {
        const cs = getComputedStyle(anc);
        const ar = anc.getBoundingClientRect();
        if ((cs.overflowY === "auto" || cs.overflowY === "scroll") && anc.scrollHeight > anc.clientHeight + 2) {
          top = Math.max(top, ar.top);
          bottom = Math.min(bottom, ar.bottom);
        }
        if ((cs.overflowX === "auto" || cs.overflowX === "scroll") && anc.scrollWidth > anc.clientWidth + 2) {
          left = Math.max(left, ar.left);
          right = Math.min(right, ar.right);
        }
      }
      return { top, bottom, left, right };
    };

    const isSameControl = (a, b) => {
      if (!a || !b) return false;
      if (a.contains(b) || b.contains(a)) return true;
      const ctrlA = a.closest?.("button, label, a, summary, [role='tab']");
      const ctrlB = b.closest?.("button, label, a, summary, [role='tab']");
      return Boolean(ctrlA && ctrlA === ctrlB);
    };

    const probeThreePoints = ({ visL, visR, visT, visB, el, text, interactive }) => {
      if (visR - visL < 2 || visB - visT < 2) return;
      const w = visR - visL;
      const inset = Math.min(6, Math.max(1, w * 0.15));
      const probes = w >= 12
        ? [["start", visL + inset], ["mid", (visL + visR) / 2], ["end", visR - inset]]
        : [["mid", (visL + visR) / 2]];
      const cy = Math.min(vh - 1, Math.max(1, (visT + visB) / 2));

      for (const [probeName, rawX] of probes) {
        const cx = Math.min(vw - 1, Math.max(1, rawX));
        const hit = document.elementFromPoint(cx, cy);
        if (!hit || isSameControl(el, hit)) continue;
        // Pure non-interactive text ignores transparent pointer-only layers; interactive controls flag ANY hit!
        if (!interactive && !isVisuallyOpaqueOccluder(hit, el)) continue;
        addFinding({
          kind: interactive ? "center-hit" : "occluded",
          probe: probeName,
          selector: describeEl(el),
          text: text.slice(0, 60),
          occluder: describeEl(hit),
          overflowPx: 0,
          rect: { l: Math.round(visL), t: Math.round(visT), r: Math.round(visR), b: Math.round(visB) },
        });
        return;
      }
    };

    // Scan all visible roots for active page (covers shared workpanes like data-work="shell")
    const titlebar = document.querySelector("header.titlebar");
    const activePanes = [...document.querySelectorAll(".workpane:not([hidden]), .parampane:not([hidden])")].filter(isVisibleEl);
    const roots = [titlebar, ...activePanes].filter((n) => n && isVisibleEl(n));
    const isWorkspaceRoot = (n) => activePanes.includes(n);

    // 1. TreeWalker(SHOW_TEXT) + Range.getClientRects() per-line clip & 3-point occlusion
    for (const rootEl of roots) {
      const countSample = isWorkspaceRoot(rootEl);
      const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const text = (node.nodeValue || "").trim();
        if (!text) continue;
        const parent = node.parentElement;
        if (!parent || !isVisibleEl(parent)) continue;
        if (parent.closest("svg, script, style, option, textarea, input, select, .xterm, .cm-editor")) continue;

        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
        if (!rects.length) continue;

        const sw = getScrollWindow(parent);
        const interactive = isInteractiveEl(parent);

        for (const r of rects) {
          // Skip text cleanly scrolled outside a scrollable ancestor's scrollport
          if (r.bottom <= sw.top + 1 || r.top >= sw.bottom - 1 || r.right <= sw.left + 1 || r.left >= sw.right - 1) {
            continue;
          }
          if (countSample) workspaceSamples++;

          // Check overflow-clipping ancestors (starting at parent itself) BEFORE viewport clamp
          let clipped = false;
          let ancL = Math.max(sw.left, r.left);
          let ancR = Math.min(sw.right, r.right);
          let ancT = Math.max(sw.top, r.top);
          let ancB = Math.min(sw.bottom, r.bottom);

          for (const anc of walkClippingAncestors(parent, true)) {
            const cs = getComputedStyle(anc);
            const ar = anc.getBoundingClientRect();
            const clipsX = cs.overflowX === "hidden" || cs.overflowX === "clip";
            const clipsY = cs.overflowY === "hidden" || cs.overflowY === "clip";
            if (!clipsX && !clipsY) continue;

            if (clipsX) {
              const overX = Math.max(0, r.right - ar.right, ar.left - r.left);
              if (overX > 1.0 && !hasAllowedEllipsis(parent, anc)) {
                addFinding({
                  kind: "clip-x",
                  selector: describeEl(parent),
                  text: text.slice(0, 60),
                  occluder: describeEl(anc),
                  overflowPx: Number(overX.toFixed(2)),
                  rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) },
                });
                clipped = true;
                break;
              }
              ancL = Math.max(ancL, ar.left);
              ancR = Math.min(ancR, ar.right);
            }
            if (clipsY) {
              const overY = Math.max(0, r.bottom - ar.bottom, ar.top - r.top);
              if (overY > 2.0) {
                addFinding({
                  kind: "clip-y",
                  selector: describeEl(parent),
                  text: text.slice(0, 60),
                  occluder: describeEl(anc),
                  overflowPx: Number(overY.toFixed(2)),
                  rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) },
                });
                clipped = true;
                break;
              }
              ancT = Math.max(ancT, ar.top);
              ancB = Math.min(ancB, ar.bottom);
            }
          }
          if (clipped) break;

          // Viewport overflow computed on raw (non-viewport-clamped!) ancestor-visible box
          const vpOverX = Math.max(0, ancR - vw, -ancL);
          const vpOverY = Math.max(0, ancB - vh, -ancT);
          if (vpOverX > 1.0) {
            addFinding({
              kind: "clip-x",
              selector: describeEl(parent),
              text: text.slice(0, 60),
              occluder: "viewport",
              overflowPx: Number(vpOverX.toFixed(2)),
              rect: { l: Math.round(ancL), t: Math.round(ancT), r: Math.round(ancR), b: Math.round(ancB) },
            });
            break;
          }
          if (vpOverY > 2.0) {
            addFinding({
              kind: "clip-y",
              selector: describeEl(parent),
              text: text.slice(0, 60),
              occluder: "viewport",
              overflowPx: Number(vpOverY.toFixed(2)),
              rect: { l: Math.round(ancL), t: Math.round(ancT), r: Math.round(ancR), b: Math.round(ancB) },
            });
            break;
          }

          // 3-point (start / mid / end) hit check on visible clipped portion
          const visL = Math.max(0, ancL);
          const visR = Math.min(vw, ancR);
          const visT = Math.max(0, ancT);
          const visB = Math.min(vh, ancB);
          probeThreePoints({ visL, visR, visT, visB, el: parent, text, interactive });
        }
      }
    }

    // 2. Interactive controls (`button`, `[role='tab']`, `summary`, `input`, `select`)
    const controlSel = "button, [role='tab'], summary.btn, .tbmenu > summary, input:not([type='hidden']):not([type='checkbox']):not([type='radio']):not([type='range']):not([type='color']), select";
    for (const rootEl of roots) {
      const countSample = isWorkspaceRoot(rootEl);
      for (const el of rootEl.querySelectorAll(controlSel)) {
        if (!isVisibleEl(el) || el.disabled) continue;
        if (el.closest(".xterm, .cm-editor")) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        const sw = getScrollWindow(el);
        if (r.bottom <= sw.top + 1 || r.top >= sw.bottom - 1 || r.right <= sw.left + 1 || r.left >= sw.right - 1) continue;
        if (countSample) workspaceSamples++;

        const ancL = Math.max(sw.left, r.left);
        const ancR = Math.min(sw.right, r.right);
        const ancT = Math.max(sw.top, r.top);
        const ancB = Math.min(sw.bottom, r.bottom);
        const labelText = (el.tagName === "INPUT"
          ? (el.value || el.placeholder || el.getAttribute("aria-label") || el.id || "input")
          : el.tagName === "SELECT"
            ? (el.options?.[el.selectedIndex]?.textContent || el.id || "select")
            : (el.textContent || el.getAttribute("aria-label") || el.id || "")
        ).trim();

        const vpOverX = Math.max(0, ancR - vw, -ancL);
        const vpOverY = Math.max(0, ancB - vh, -ancT);
        if (vpOverX > 1.0) {
          addFinding({
            kind: "clip-x",
            selector: describeEl(el),
            text: labelText.slice(0, 60),
            occluder: "viewport",
            overflowPx: Number(vpOverX.toFixed(2)),
            rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) },
          });
          continue;
        }
        if (vpOverY > 2.0) {
          addFinding({
            kind: "clip-y",
            selector: describeEl(el),
            text: labelText.slice(0, 60),
            occluder: "viewport",
            overflowPx: Number(vpOverY.toFixed(2)),
            rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) },
          });
          continue;
        }

        const visL = Math.max(0, ancL);
        const visR = Math.min(vw, ancR);
        const visT = Math.max(0, ancT);
        const visB = Math.min(vh, ancB);
        probeThreePoints({ visL, visR, visT, visB, el, text: labelText, interactive: true });
      }
    }

    // 3. Visible SVG <text> / <tspan> labels
    for (const rootEl of roots) {
      const countSample = isWorkspaceRoot(rootEl);
      for (const svgTxt of rootEl.querySelectorAll("svg text, svg tspan")) {
        if (!isVisibleEl(svgTxt)) continue;
        const text = (svgTxt.textContent || "").trim();
        if (!text) continue;
        const r = svgTxt.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        const sw = getScrollWindow(svgTxt);
        if (r.bottom <= sw.top + 1 || r.top >= sw.bottom - 1 || r.right <= sw.left + 1 || r.left >= sw.right - 1) continue;
        if (countSample) workspaceSamples++;

        const ancL = Math.max(sw.left, r.left);
        const ancR = Math.min(sw.right, r.right);
        const ancT = Math.max(sw.top, r.top);
        const ancB = Math.min(sw.bottom, r.bottom);
        const vpOverX = Math.max(0, ancR - vw, -ancL);
        const vpOverY = Math.max(0, ancB - vh, -ancT);
        if (vpOverX > 1.0) {
          addFinding({
            kind: "clip-x",
            selector: describeEl(svgTxt),
            text: text.slice(0, 60),
            occluder: "viewport",
            overflowPx: Number(vpOverX.toFixed(2)),
            rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) },
          });
          continue;
        }
        if (vpOverY > 2.0) {
          addFinding({
            kind: "clip-y",
            selector: describeEl(svgTxt),
            text: text.slice(0, 60),
            occluder: "viewport",
            overflowPx: Number(vpOverY.toFixed(2)),
            rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) },
          });
          continue;
        }
        const visL = Math.max(0, ancL);
        const visR = Math.min(vw, ancR);
        const visT = Math.max(0, ancT);
        const visB = Math.min(vh, ancB);
        probeThreePoints({ visL, visR, visT, visB, el: svgTxt, text, interactive: false });
      }
    }

    return { findings, workspaceSamples };
  }, meta);

  // =========================================================================
  // Built-in 7 Positive & Negative Self-Tests (CR #571-4 + QA2 #583-1):
  //   1. Viewport right overflow -> MUST catch clip-x (viewport)
  //   2. Viewport bottom overflow -> MUST catch clip-y (viewport)
  //   3. Single-line start 32px opaque cover -> MUST catch occluded (probe=start)
  //   4. Single-line end 32px opaque cover -> MUST catch occluded (probe=end)
  //   5. Overflow-hidden real clip of 1.25px -> MUST catch clip-x (>1px threshold)
  //   6. Scrollable off-screen item -> MUST NOT false-positive
  //   7. Transparent cover over pure text -> MUST NOT false-positive; over button -> MUST catch center-hit
  // =========================================================================
  await applyTheme("dark");
  await gotoTab(cli.pages[0]);
  await page.evaluate(() => {
    const wp = document.querySelector(".workpane:not([hidden])");
    if (!wp) throw new Error("No active workpane for self-test");
    const box = document.createElement("div");
    box.id = "__occ_selftest_root";
    box.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:9980;";

    // 1. Viewport right overflow
    const vpRight = document.createElement("div");
    vpRight.id = "__occ_st_vpright";
    vpRight.style.cssText = `position:fixed;left:${window.innerWidth - 24}px;top:90px;white-space:nowrap;font:14px/20px sans-serif;background:#111;color:#fff;pointer-events:auto;`;
    vpRight.textContent = "VIEWPORT_RIGHT_OVERFLOW_TEST";

    // 2. Viewport bottom overflow
    const vpBottom = document.createElement("div");
    vpBottom.id = "__occ_st_vpbottom";
    vpBottom.style.cssText = `position:fixed;left:40px;top:${window.innerHeight - 8}px;font:14px/24px sans-serif;background:#111;color:#fff;pointer-events:auto;`;
    vpBottom.textContent = "VIEWPORT_BOTTOM_OVERFLOW_TEST";

    // 3. Single-line start 32px opaque cover
    const lineStart = document.createElement("div");
    lineStart.id = "__occ_st_start_txt";
    lineStart.style.cssText = "position:fixed;left:40px;top:140px;width:260px;height:22px;font:14px/22px sans-serif;background:#111;color:#fff;pointer-events:auto;";
    lineStart.textContent = "SINGLE_LINE_START_OCCLUDED_SAMPLE";
    const coverStart = document.createElement("div");
    coverStart.id = "__occ_st_start_cover";
    coverStart.style.cssText = "position:fixed;left:40px;top:140px;width:32px;height:22px;background:#e11;z-index:9990;pointer-events:auto;";

    // 4. Single-line end 32px opaque cover
    const lineEnd = document.createElement("div");
    lineEnd.id = "__occ_st_end_txt";
    lineEnd.style.cssText = "position:fixed;left:40px;top:174px;font:14px/22px sans-serif;white-space:nowrap;background:#111;color:#fff;pointer-events:auto;";
    lineEnd.textContent = "SINGLE_LINE_END_OCCLUDED_SAMPLE";
    box.append(vpRight, vpBottom, lineStart, coverStart, lineEnd);
    wp.appendChild(box);
    const endRect = lineEnd.getBoundingClientRect();
    const coverEnd = document.createElement("div");
    coverEnd.id = "__occ_st_end_cover";
    coverEnd.style.cssText = `position:fixed;left:${Math.round(endRect.right - 32)}px;top:174px;width:32px;height:22px;background:#e11;z-index:9990;pointer-events:auto;`;
    box.appendChild(coverEnd);

    // 5. Overflow-hidden real clip of exactly ~1.25px
    const clipMeasure = document.createElement("span");
    clipMeasure.style.cssText = "position:fixed;left:40px;top:210px;font:14px/20px sans-serif;white-space:nowrap;";
    clipMeasure.textContent = "OVERFLOW_ONE_POINT_TWO_FIVE_PX";
    box.appendChild(clipMeasure);
    const exactW = clipMeasure.getBoundingClientRect().width;
    clipMeasure.remove();
    const clipBox = document.createElement("div");
    clipBox.id = "__occ_st_clip125";
    clipBox.style.cssText = `position:fixed;left:40px;top:210px;width:${(exactW - 1.25).toFixed(2)}px;height:22px;overflow:hidden;white-space:nowrap;font:14px/20px sans-serif;background:#111;color:#fff;pointer-events:auto;`;
    clipBox.textContent = "OVERFLOW_ONE_POINT_TWO_FIVE_PX";
    box.appendChild(clipBox);

    // 6. Scrollable off-screen content (must NOT false-positive!)
    const scroller = document.createElement("div");
    scroller.id = "__occ_st_scroll";
    scroller.style.cssText = "position:fixed;left:40px;top:250px;width:220px;height:60px;overflow-y:auto;background:#111;color:#fff;pointer-events:auto;";
    const topItem = document.createElement("div");
    topItem.style.cssText = "height:120px;";
    topItem.textContent = "VISIBLE_SCROLLER_TOP";
    const offItem = document.createElement("div");
    offItem.id = "__occ_st_offscreen";
    offItem.style.cssText = "height:30px;";
    offItem.textContent = "OFFSCREEN_SCROLL_ITEM";
    scroller.append(topItem, offItem);
    box.appendChild(scroller);

    // 7a. Transparent pointer-only cover over pure non-interactive text (must NOT false-positive!)
    const pureTxt = document.createElement("div");
    pureTxt.id = "__occ_st_pure_txt";
    pureTxt.style.cssText = "position:fixed;left:40px;top:330px;width:220px;height:24px;font:14px/24px sans-serif;background:#111;color:#fff;pointer-events:auto;";
    pureTxt.textContent = "PURE_TEXT_UNDER_TRANSPARENT";
    const transCoverTxt = document.createElement("div");
    transCoverTxt.id = "__occ_st_trans_cover_txt";
    transCoverTxt.style.cssText = "position:fixed;left:40px;top:330px;width:220px;height:24px;background:transparent;z-index:9990;pointer-events:auto;";
    box.append(pureTxt, transCoverTxt);

    // 7b. Transparent pointer-only cover over interactive button (MUST catch center-hit!)
    const coveredBtn = document.createElement("button");
    coveredBtn.id = "__occ_st_trans_btn";
    coveredBtn.type = "button";
    coveredBtn.style.cssText = "position:fixed;left:40px;top:368px;width:180px;height:28px;z-index:9985;pointer-events:auto;";
    coveredBtn.textContent = "BUTTON_UNDER_TRANSPARENT";
    const transCoverBtn = document.createElement("div");
    transCoverBtn.id = "__occ_st_trans_cover_btn";
    transCoverBtn.style.cssText = "position:fixed;left:40px;top:368px;width:180px;height:28px;background:transparent;z-index:9990;pointer-events:auto;";
    box.append(coveredBtn, transCoverBtn);
  });

  const selfTestRes = await scanCurrentPage({ tab: cli.pages[0], lang: "zh", viewport: cli.viewports[0].label, theme: "dark" });
  await page.evaluate(() => { document.getElementById("__occ_selftest_root")?.remove(); });
  const st = selfTestRes.findings;

  assert.ok(st.some((f) => f.kind === "clip-x" && f.occluder === "viewport" && f.selector.includes("__occ_st_vpright")), "Self-test 1 failed: viewport right overflow not caught");
  assert.ok(st.some((f) => f.kind === "clip-y" && f.occluder === "viewport" && f.selector.includes("__occ_st_vpbottom")), "Self-test 2 failed: viewport bottom overflow not caught");
  assert.ok(st.some((f) => f.kind === "occluded" && f.probe === "start" && f.selector.includes("__occ_st_start_txt")), "Self-test 3 failed: single-line start 32px occlusion not caught");
  assert.ok(st.some((f) => f.kind === "occluded" && f.probe === "end" && f.selector.includes("__occ_st_end_txt")), "Self-test 4 failed: single-line end 32px occlusion not caught");
  assert.ok(st.some((f) => f.kind === "clip-x" && f.selector.includes("__occ_st_clip125")), "Self-test 5 failed: 1.25px overflow-hidden clip not caught");
  assert.ok(!st.some((f) => f.selector.includes("__occ_st_offscreen")), "Self-test 6 failed: scrollable off-screen item caused false positive");
  assert.ok(!st.some((f) => f.selector.includes("__occ_st_pure_txt")), "Self-test 7a failed: transparent cover over pure text caused false positive");
  assert.ok(st.some((f) => f.kind === "center-hit" && f.selector.includes("__occ_st_trans_btn")), "Self-test 7b failed: transparent cover over interactive button not caught");

  // =========================================================================
  // Real Page Matrix Scan (dark full matrix + light & glass sampling)
  // =========================================================================
  const allFindings = [];
  const byPage = {};
  const minSamplesByPage = {};
  let totalChecks = 0;

  // Build scan plan: primary theme ("dark" or first theme) scans full langs × viewports;
  // additional themes ("light", "glass") sample all pages at the tighter 1366x768 viewport (zh & en if configured, or first lang).
  const scanPasses = [];
  const primaryTheme = cli.themes[0];
  for (const lang of cli.langs) {
    for (const vp of cli.viewports) {
      scanPasses.push({ theme: primaryTheme, lang, vp });
    }
  }
  const tightVp = cli.viewports[cli.viewports.length - 1];
  for (const extraTheme of cli.themes.slice(1)) {
    scanPasses.push({ theme: extraTheme, lang: cli.langs[0], vp: tightVp });
  }

  for (const pass of scanPasses) {
    await applyTheme(pass.theme);
    await page.evaluate((l) => {
      localStorage.setItem("kdock_lang", l);
      document.documentElement.dataset.lang = l;
      window.kdockSetLang?.(l);
    }, pass.lang);
    await page.setViewportSize({ width: pass.vp.width, height: pass.vp.height });
    await page.waitForTimeout(80);

    for (const tab of cli.pages) {
      await gotoTab(tab);
      const { findings: found, workspaceSamples } = await scanCurrentPage({
        tab,
        lang: pass.lang,
        viewport: pass.vp.label,
        theme: pass.theme,
      });
      totalChecks++;
      assert.ok(
        workspaceSamples > 0,
        `Page "${tab}" (${pass.theme}/${pass.lang}/${pass.vp.label}) returned 0 workspace samples — broken selector or hidden root!`,
      );
      minSamplesByPage[tab] = minSamplesByPage[tab] === undefined
        ? workspaceSamples
        : Math.min(minSamplesByPage[tab], workspaceSamples);
      if (found.length) {
        allFindings.push(...found);
        byPage[tab] = (byPage[tab] || 0) + found.length;
      }
    }
  }

  const report = {
    ok: allFindings.length === 0 && pageErrors.length === 0,
    suite: "v5-no-occlusion.vite-smoke",
    selfTestsPassed: 7,
    pages: cli.pages,
    langs: cli.langs,
    viewports: cli.viewports.map((v) => v.label),
    themes: cli.themes,
    scannedChecks: totalChecks,
    minSamplesAcrossPages: Math.min(...Object.values(minSamplesByPage)),
    totalViolations: allFindings.length,
    pageErrors,
    byPage,
    violations: allFindings,
  };
  console.log(JSON.stringify(report, null, 2));

  if (!cli.reportOnly) {
    assert.deepEqual(pageErrors, [], `Page errors during scan:\n${pageErrors.join("\n")}`);
    assert.equal(
      allFindings.length,
      0,
      `Found ${allFindings.length} text clipping/occlusion violation(s) across ${Object.keys(byPage).join(", ")}`,
    );
  }
} finally {
  await browser?.close();
  await server.close();
}
