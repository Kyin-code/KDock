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
  const port = typeof address === "object" && address ? address.port : 1437;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  await page.goto(`http://127.0.0.1:${port}/tests/all-pages.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.allPagesReady === "1");

  const progressAnimation = await page.evaluate(() => {
    const host = document.createElement("div");
    host.innerHTML =
      '<div class="aginfo"><div class="bar"><i style="width:25%"></i></div></div>' +
      '<div class="agctx-bar"><i style="width:25%"></i></div>';
    document.body.appendChild(host);
    const info = getComputedStyle(host.querySelector(".aginfo .bar > i")).animationName;
    const breakdown = getComputedStyle(host.querySelector(".agctx-bar > i")).animationName;
    host.remove();
    return { info, breakdown };
  });
  if (progressAnimation.info !== "none" || progressAnimation.breakdown !== "none") {
    throw new Error(`context bars must not replay from zero: ${JSON.stringify(progressAnimation)}`);
  }
  const toolHeader = await page.evaluate(() => {
    const host = document.createElement("div");
    host.innerHTML =
      '<div class="agtool"><div class="th"><span class="nm">workspace_read</span>' +
      '<span class="asum">4 files · MainLoop.c, h7_service.c, ISR.c, ctshell_port_user.c</span>' +
      '<span class="st">完成</span></div></div>';
    document.body.appendChild(host);
    const head = host.querySelector(".agtool > .th");
    const sum = host.querySelector(".agtool > .th .asum");
    const result = {
      height: Math.round(head.getBoundingClientRect().height),
      whiteSpace: getComputedStyle(sum).whiteSpace,
      overflow: getComputedStyle(sum).overflowX,
    };
    host.remove();
    return result;
  });
  if (toolHeader.height > 34 || toolHeader.whiteSpace !== "nowrap" || toolHeader.overflow !== "hidden") {
    throw new Error(`tool argument header is not a single ellipsized line: ${JSON.stringify(toolHeader)}`);
  }

  const ipChipTheme = await page.evaluate(() => {
    const chip = document.createElement("span");
    chip.id = "ip-location-chip";
    chip.className = "chip ipchip";
    chip.textContent = "当前：中国";
    document.body.appendChild(chip);
    const root = document.documentElement;
    const read = () => {
      const css = getComputedStyle(chip);
      return { color: css.color, border: css.borderColor, background: css.backgroundColor };
    };
    root.style.setProperty("--primary", "18 82% 62%");
    const warm = read();
    root.style.setProperty("--primary", "210 88% 68%");
    const cool = read();
    chip.classList.add("blocked");
    const blocked = read();
    chip.remove();
    root.style.removeProperty("--primary");
    return { warm, cool, blocked };
  });
  if (ipChipTheme.warm.color === ipChipTheme.cool.color
      || ipChipTheme.warm.background === ipChipTheme.cool.background) {
    throw new Error(`Public IP chip does not follow the active theme: ${JSON.stringify(ipChipTheme)}`);
  }
  if (ipChipTheme.blocked.color === ipChipTheme.cool.color) {
    throw new Error(`Public IP quota warning lost its destructive contrast: ${JSON.stringify(ipChipTheme)}`);
  }

  await page.evaluate(() => window.__showAllPagesPage("scope"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const scope = await page.evaluate(() => {
    const el = (selector) => document.querySelector(selector);
    const bounds = (node) => {
      const r = node?.getBoundingClientRect();
      return r ? {
        x: Math.round(r.x), y: Math.round(r.y),
        width: Math.round(r.width), height: Math.round(r.height),
        bottom: Math.round(r.bottom), right: Math.round(r.right),
      } : null;
    };
    return {
      work: bounds(el('[data-work="scope"]')),
      toolbar: bounds(el(".scopetoolbar")),
      stage: bounds(el(".scopestage")),
      plot: bounds(el(".scopeplotwrap")),
      empty: bounds(el("#sc-empty")),
      emptyHidden: el("#sc-empty")?.hidden,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  if (!scope.stage || scope.stage.height < 360) throw new Error(`Scope stage is too short: ${JSON.stringify(scope)}`);
  if (!scope.plot || scope.plot.height < 280 || scope.plot.width < 400) {
    throw new Error(`Scope plot area is collapsed: ${JSON.stringify(scope)}`);
  }
  if (scope.emptyHidden || !scope.empty || scope.empty.width < 300 || scope.empty.height < 200) {
    throw new Error(`Scope empty state is not filling the stage: ${JSON.stringify(scope)}`);
  }
  if (scope.overflow > 2) throw new Error(`Scope page overflows horizontally by ${scope.overflow}px`);
  if (process.env.KDOCK_UI_SCOPE_SHOT) {
    await page.screenshot({ path: resolve(root, process.env.KDOCK_UI_SCOPE_SHOT) });
  }

  await page.evaluate(() => window.__showAllPagesPage("batch"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const batch = await page.evaluate(() => {
    const el = (selector) => document.querySelector(selector);
    const bounds = (node) => {
      const r = node?.getBoundingClientRect();
      return r ? {
        x: Math.round(r.x), y: Math.round(r.y),
        width: Math.round(r.width), height: Math.round(r.height),
        bottom: Math.round(r.bottom), right: Math.round(r.right),
      } : null;
    };
    const cols = [...document.querySelectorAll('[data-work="batch"] .btcol')];
    const sendbar = el(".btsendbar");
    const grid = el(".btgrid");
    return {
      work: bounds(el('[data-work="batch"]')),
      hero: bounds(el(".batchhero")),
      grid: bounds(grid),
      cols: cols.map(bounds),
      editors: cols.map((col) => bounds(col.querySelector(".bted"))),
      arrow: bounds(el(".btarrow")),
      sendbar: bounds(sendbar),
      sendbarBelowGrid: !!sendbar && !!grid && sendbar.getBoundingClientRect().top >= grid.getBoundingClientRect().bottom,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  if (!batch.grid || batch.grid.height < 300 || batch.grid.width < 500) {
    throw new Error(`Batch editor grid is collapsed: ${JSON.stringify(batch)}`);
  }
  if (batch.cols.length !== 2 || batch.cols.some((item) => item.height < 280 || item.width < 220)) {
    throw new Error(`Batch editor columns have invalid geometry: ${JSON.stringify(batch)}`);
  }
  if (batch.editors.some((item) => item.height < 230)) {
    throw new Error(`Batch editors are too short: ${JSON.stringify(batch)}`);
  }
  if (!batch.sendbarBelowGrid) throw new Error(`Batch send bar overlaps the editor grid: ${JSON.stringify(batch)}`);
  if (batch.overflow > 2) throw new Error(`Batch page overflows horizontally by ${batch.overflow}px`);
  if (process.env.KDOCK_UI_BATCH_SHOT) {
    await page.screenshot({ path: resolve(root, process.env.KDOCK_UI_BATCH_SHOT) });
  }

  // #16 — use the full app here so the real pointer handlers are installed.
  const app = await browser.newPage({ viewport: { width: 1700, height: 960 } });
  await mockDesktop(app);
  await app.goto("http://127.0.0.1:" + port + "/");
  await app.waitForFunction(() => window.__xferTabs && window.__agMeta?.length);
  // Transfer/Upgrade hide the right sidebar in V5 Wave 1 (REQ-01/07); switch to Commands which keeps .workpane.shell + .params + #gutter-r.
  await app.evaluate(() => {
    const adv = document.getElementById("nav-advanced");
    if (adv?.hidden) document.getElementById("nav-advanced-toggle")?.click();
    document.querySelector('.navitem[data-tab="cmds"]')?.click();
  });
  await app.waitForFunction(() => document.documentElement.dataset.tab === "cmds");
  const box = sel => app.locator(sel).boundingBox();
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1, a + " should align with " + b);
  async function checkEdges() {
    const [split, nav, work, params] = await Promise.all([".split",".nav",".work",".params"].map(box));
    near(nav.x, split.x);
    near(nav.x + nav.width, work.x);
    if (params && params.y > work.y) {
      near(params.y, work.y + work.height);
      near(params.width, split.width);
      near(params.x, split.x);
    }
    near(work.x + work.width, params && params.y === work.y ? params.x : split.x + split.width);
  }
  for (const scale of [1, 1.25]) {
    await app.evaluate(value => document.documentElement.style.setProperty("--ui-scale", String(value)), scale);
    await checkEdges();
    for (const [id, panel, dx] of [["#gutter",".nav",40],["#gutter-r",".params",-40]]) {
      const handle = await box(id);
      const before = await box(panel);
      const x = Math.round(handle.x + 2), y = Math.round(handle.y + handle.height / 2);
      await app.mouse.move(x, y);
      await app.mouse.down();
      await app.mouse.move(x + dx, y, { steps: 3 });
      await app.mouse.up();
      near((await box(panel)).width, before.width + Math.abs(dx));
      await checkEdges();
      await app.locator(id).dblclick();
      near((await box(panel)).width, before.width);
    }
  }
  await app.evaluate(() => document.documentElement.style.setProperty("--ui-scale", "1"));
  for (const selector of [".nav",".workpane.shell",".params",".shellcard .toolbar"]) {
    assert.equal(await app.locator(selector).evaluate(el => getComputedStyle(el).borderRadius), "0px", selector);
  }
  for (const selector of [".navsec",".navitem.active",".navsub .sess"]) {
    assert.equal(await app.locator(selector).first().evaluate(el => getComputedStyle(el).borderRadius), "8px", selector);
  }
  for (const width of [1180, 981, 980, 860, 700]) {
    await app.setViewportSize({ width, height: 740 });
    await checkEdges();
    await app.click("#tb-params");
    await checkEdges();
    await app.click("#tb-params");
  }
  assert.equal((await box(".navsec:first-of-type > .navgroup")).height, 1);
  await app.click("#nav-expand");
  await checkEdges();
  assert.ok((await box(".navsec:first-of-type > .navgroup")).height > 1);
  await app.click("#nav-expand");
  await app.setViewportSize({ width: 1366, height: 850 });
  await app.click('.navitem[data-tab="agent"]');
  await app.waitForSelector(".wsrow.current + .sess.active");
  const corners = selector => app.locator(selector).evaluate(el => {
    const c = getComputedStyle(el);
    return [c.borderTopLeftRadius, c.borderTopRightRadius, c.borderBottomRightRadius, c.borderBottomLeftRadius];
  });
  assert.deepEqual(await corners(".wsrow.current"), ["8px","8px","0px","0px"]);
  assert.deepEqual(await corners(".sess.active"), ["0px","0px","8px","8px"]);
  await app.click('.navitem[data-tab="usb"]');
  await app.setViewportSize({ width: 900, height: 700 });
  await checkEdges();
  await app.setViewportSize({ width: 1366, height: 850 });
  await checkEdges();
  await app.click("#tb-params");
  assert.equal(await box(".params"), null);
  await checkEdges();
  await app.close();

  console.log(JSON.stringify({ ok: true, progressAnimation, toolHeader, ipChipTheme, scope, batch }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
