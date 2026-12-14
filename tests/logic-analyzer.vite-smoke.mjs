import assert from "node:assert/strict";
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
  const port = typeof address === "object" && address ? address.port : 1442;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1366, height: 820 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  await page.goto(`http://127.0.0.1:${port}/tests/logic-analyzer.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.logicReady === "1", null, {
    timeout: 30_000,
  });

  // 1. Initial bus scenario rendered waveforms, labels, decoders, and results
  const initState = await page.evaluate(() => {
    const svg = document.getElementById("la-wave-svg");
    const firstLine = document.querySelector("#la-wave-svg line");
    return {
      wavePaths: document.querySelectorAll("#la-wave-svg path").length,
      chanLabels: document.querySelectorAll("#la-labels .lalabel:not(.ladec)").length,
      decRows: document.querySelectorAll("#la-dec-list .ladecrow").length,
      decResults: document.querySelectorAll("#la-dec-results .ladecresult").length,
      htmlTicks: document.querySelectorAll("#la-text-layer .la-tick").length,
      htmlDecLabels: document.querySelectorAll("#la-text-layer .la-declabel").length,
      svgExact1to1: svg?.getAttribute("viewBox") === `0 0 ${svg?.clientWidth} ${svg?.clientHeight}`,
      gridStrokeValid: !!firstLine && getComputedStyle(firstLine).stroke !== "none",
      overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
    };
  });
  assert.ok(initState.wavePaths >= 10, `expected >=10 SVG waveform paths, got ${initState.wavePaths}`);
  assert.equal(initState.chanLabels, 10, "bus scenario should render 10 channel labels");
  assert.equal(initState.decRows, 6, "bus scenario should have 6 decoders");
  assert.ok(initState.decResults >= 20, `expected decoded results in bus scenario, got ${initState.decResults}`);
  assert.ok(initState.htmlTicks >= 3, `expected native HTML time ticks, got ${initState.htmlTicks}`);
  assert.ok(initState.htmlDecLabels >= 3, `expected native HTML decoder labels, got ${initState.htmlDecLabels}`);
  assert.equal(initState.svgExact1to1, true, "SVG viewBox must match clientWidth x clientHeight 1:1");
  assert.equal(initState.gridStrokeValid, true, "gridlines must resolve a valid stroke color");
  assert.equal(initState.overflow, false, "logic analyzer page has horizontal overflow");

  // 1b. Shorter viewport must not let waveform grid spill over the cursor bar
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const compactGeom = await page.evaluate(() => {
    const wrap = document.getElementById("la-wrap").getBoundingClientRect();
    const cur = document.querySelector(".lacurbar").getBoundingClientRect();
    return { wrapBottom: Math.round(wrap.bottom), curTop: Math.round(cur.top) };
  });
  assert.ok(
    compactGeom.wrapBottom <= compactGeom.curTop + 1,
    `waveform spilled over cursor bar at 1024x700: ${JSON.stringify(compactGeom)}`,
  );
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));

  // 2. Hovering over canvas updates #la-hover WITHOUT rebuilding #la-labels DOM nodes
  const hoverCheck = await page.evaluate(() => {
    const firstLabel = document.querySelector("#la-labels .lalabel");
    window.__laFirstLabelRef = firstLabel;
    const c = document.getElementById("la-canvas");
    const box = c.getBoundingClientRect();
    c.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      clientX: box.left + box.width * 0.35,
      clientY: box.top + 48,
    }));
    const hoverText = document.getElementById("la-hover")?.textContent || "";
    const sameDomNode = document.querySelector("#la-labels .lalabel") === window.__laFirstLabelRef;
    c.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    return { hoverText, sameDomNode };
  });
  assert.notEqual(hoverCheck.hoverText, "—", "hover readout should update on pointermove");
  assert.equal(hoverCheck.sameDomNode, true, "pointermove must not rebuild #la-labels DOM");

  // 3. Clicking a decoded result sets A/B cursors and Δt
  await page.click("#la-dec-results .ladecresult");
  const cursorState = await page.evaluate(() => ({
    a: document.getElementById("la-a")?.textContent,
    b: document.getElementById("la-b")?.textContent,
    dt: document.getElementById("la-dt")?.textContent,
  }));
  assert.notEqual(cursorState.a, "—");
  assert.notEqual(cursorState.b, "—");
  assert.notEqual(cursorState.dt, "—");

  // 4. Add mark and clear cursors
  await page.click("#la-add-mark");
  const markCount = await page.locator("#la-marks .lamark").count();
  assert.equal(markCount, 1, "expected 1 mark after clicking #la-add-mark");
  await page.click("#la-clr-cur");
  const clearedA = await page.textContent("#la-a");
  assert.equal(clearedA, "—");

  // 5. Switch to 'more' and 'enc' scenarios
  await page.selectOption("#la-scn", "more");
  await page.click("#la-demo");
  const moreText = await page.textContent("#la-dec-results");
  assert.match(moreText || "", /0x123/);

  await page.selectOption("#la-scn", "enc");
  await page.click("#la-demo");
  const encText = await page.textContent("#la-dec-results");
  assert.match(encText || "", /23\.5 °C/);

  // 6. Add and remove a decoder via UI
  const beforeDec = await page.locator("#la-dec-list .ladecrow").count();
  await page.selectOption("#la-proto", "uart");
  await page.click("#la-add-dec");
  const afterAddDec = await page.locator("#la-dec-list .ladecrow").count();
  assert.equal(afterAddDec, beforeDec + 1);
  await page.locator("#la-dec-list .ladecrow").last().locator("button").click();
  const afterDelDec = await page.locator("#la-dec-list .ladecrow").count();
  assert.equal(afterDelDec, beforeDec);

  // 7. Zoom & Fit buttons work without errors
  await page.click("#la-zin");
  await page.click("#la-zout");
  await page.click("#la-fit");
  await page.click("#la-row-inc");
  await page.click("#la-row-dec");

  // 8. Agent bridge read/decode/config sanity check
  const agentCheck = await page.evaluate(async () => {
    const mod = window.__logicMod;
    const decJson = JSON.parse(mod.laAgentRead({ tail: 5 }));
    const cfgOut = await mod.laAgentConfig({ view: { t0: 0, span: 0.005 } });
    const crop=JSON.parse(mod.laAgentRead({decoder:0,start:10,count:50,tail:100000}));
    return { decCount: decJson.解码器.length, cfgOut,window:crop.测量范围,
      decoders:crop.解码器.length, shown:crop.解码器[0].项.length };
  });
  assert.ok(agentCheck.decCount >= 6);
  assert.deepEqual(agentCheck.window,[10,59]);
  assert.equal(agentCheck.decoders,1);
  assert.ok(agentCheck.shown<=128);
  assert.match(agentCheck.cfgOut, /视图=/);

  assert.deepEqual(errors, [], `logic analyzer smoke errors:\n${errors.join("\n")}`);
  console.log(JSON.stringify({ ok: true, initState, hoverCheck, cursorState, agentCheck }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
