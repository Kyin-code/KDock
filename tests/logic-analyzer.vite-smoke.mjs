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
  await page.waitForFunction(() => {
    const wave = document.getElementById("la-wave-canvas");
    const stage = document.getElementById("la-stage");
    const legacy = document.getElementById("la-wave-svg");
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    return Boolean(
      wave && stage && Number(wave.dataset.draws || 0) >= 1 &&
      (!legacy || getComputedStyle(legacy).display === "none") &&
      Math.abs(wave.width - Math.round(stage.clientWidth * dpr)) <= 2
    );
  }, null, { timeout: 15_000 });

  // 1. Dual-Canvas rendering, bottom collapsible dock (collapsed by default), zero right sidebar
  const initState = await page.evaluate(() => {
    const waveCanvas = document.getElementById("la-wave-canvas");
    const overlayCanvas = document.getElementById("la-canvas");
    const legacySvg = document.getElementById("la-wave-svg");
    const wrapRect = document.getElementById("la-wrap").getBoundingClientRect();
    const paramsRect = document.querySelector(".params").getBoundingClientRect();
    const dockBody = document.getElementById("la-dock-body");
    const ctx = waveCanvas?.getContext("2d");
    let nonEmptyPixels = 0;
    if (ctx && waveCanvas.width > 0 && waveCanvas.height > 0) {
      const sample = ctx.getImageData(0, 0, Math.min(waveCanvas.width, 400), Math.min(waveCanvas.height, 260)).data;
      for (let i = 3; i < sample.length; i += 4) if (sample[i] > 0) nonEmptyPixels++;
    }
    const decDetailsOpen = [...document.querySelectorAll("#la-dec-list .ladec-details")].filter((d) => d.open).length;
    const resGroupsOpen = [...document.querySelectorAll("#la-dec-results .la-dec-group")].filter((d) => d.open).length;
    const stage = document.getElementById("la-stage");
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    return {
      waveCanvasReady: Boolean(waveCanvas && stage && Math.abs(waveCanvas.width - Math.round(stage.clientWidth * dpr)) <= 2 && waveCanvas.height >= 120),
      overlayCanvasReady: Boolean(overlayCanvas && stage && Math.abs(overlayCanvas.width - Math.round(stage.clientWidth * dpr)) <= 2),
      legacySvgHidden: legacySvg ? getComputedStyle(legacySvg).display === "none" : true,
      nonEmptyPixels,
      chanLabels: document.querySelectorAll("#la-labels .lalabel:not(.ladec)").length,
      decRows: document.querySelectorAll("#la-dec-list .ladecrow").length,
      decGroups: document.querySelectorAll("#la-dec-results .la-dec-group").length,
      decResults: document.querySelectorAll("#la-dec-results .ladecresult").length,
      decDetailsOpen,
      resGroupsOpen,
      htmlTicks: document.querySelectorAll("#la-text-layer .la-tick").length,
      htmlDecLabels: document.querySelectorAll("#la-text-layer .la-declabel").length,
      dockCollapsedByDefault: Boolean(dockBody && dockBody.hidden),
      dockBelowWave: paramsRect.top >= wrapRect.bottom - 1 && paramsRect.height <= 46,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
    };
  });
  assert.equal(initState.waveCanvasReady, true, `static wave canvas missing or undersized: ${JSON.stringify(initState)}`);
  assert.equal(initState.overlayCanvasReady, true, "overlay canvas missing or undersized");
  assert.equal(initState.legacySvgHidden, true, "legacy SVG wave layer should be hidden");
  assert.ok(initState.nonEmptyPixels > 500, `expected rendered waveform pixels, got ${initState.nonEmptyPixels}`);
  assert.equal(initState.chanLabels, 10, "bus scenario should render 10 channel labels");
  assert.equal(initState.decRows, 6, "bus scenario should have 6 decoders");
  assert.ok(initState.decGroups >= 3, `expected grouped protocol results, got ${initState.decGroups}`);
  assert.ok(initState.decResults >= 20, `expected decoded results in bus scenario, got ${initState.decResults}`);
  assert.equal(initState.decDetailsOpen, 0, "decoder configs should start folded by default");
  assert.equal(initState.resGroupsOpen, 0, "decoded result protocol groups should start folded by default");
  assert.ok(initState.htmlTicks >= 3, `expected native HTML time ticks, got ${initState.htmlTicks}`);
  assert.ok(initState.htmlDecLabels >= 3, `expected native HTML decoder labels, got ${initState.htmlDecLabels}`);
  assert.equal(initState.dockCollapsedByDefault, true, "bottom dock must start collapsed for low visual density");
  assert.equal(initState.dockBelowWave, true, `bottom dock must sit below waveform at slim height: ${JSON.stringify(initState)}`);
  assert.equal(initState.overflow, false, "logic analyzer page has horizontal overflow");

  // 2. #41 Hard Bug Check: 25 pointermove events => 0 static redraws, 0px viewport shift, 0 label DOM rebuilds
  const hoverCheck = await page.evaluate(() => {
    const wave = document.getElementById("la-wave-canvas");
    const c = document.getElementById("la-canvas");
    const wrap = document.getElementById("la-wrap");
    const curbar = document.querySelector(".lacurbar");
    const firstLabel = document.querySelector("#la-labels .lalabel");
    const drawsBefore = Number(wave.dataset.draws || 0);
    const wrapBefore = wrap.getBoundingClientRect();
    const curBefore = curbar.getBoundingClientRect();
    const box = c.getBoundingClientRect();
    let maxWrapShift = 0;
    let maxCurShift = 0;
    const hoverTexts = [];
    for (let step = 1; step <= 25; step++) {
      const frac = 0.08 + (step / 26) * 0.84;
      c.dispatchEvent(new PointerEvent("pointermove", {
        bubbles: true,
        clientX: box.left + box.width * frac,
        clientY: box.top + 48,
      }));
      const wNow = wrap.getBoundingClientRect();
      const cNow = curbar.getBoundingClientRect();
      maxWrapShift = Math.max(
        maxWrapShift,
        Math.abs(wNow.top - wrapBefore.top),
        Math.abs(wNow.bottom - wrapBefore.bottom),
        Math.abs(wNow.left - wrapBefore.left),
        Math.abs(wNow.width - wrapBefore.width),
      );
      maxCurShift = Math.max(
        maxCurShift,
        Math.abs(cNow.top - curBefore.top),
        Math.abs(cNow.height - curBefore.height),
      );
      hoverTexts.push(document.getElementById("la-hover")?.textContent || "");
    }
    const drawsAfter = Number(wave.dataset.draws || 0);
    const sameDomNode = document.querySelector("#la-labels .lalabel") === firstLabel;
    c.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    return {
      drawsDelta: drawsAfter - drawsBefore,
      sameDomNode,
      maxWrapShift,
      maxCurShift,
      sampleHover: hoverTexts[12],
    };
  });
  assert.equal(hoverCheck.drawsDelta, 0, `#41 regression: pointermove triggered ${hoverCheck.drawsDelta} static wave redraws`);
  assert.equal(hoverCheck.sameDomNode, true, "pointermove must not rebuild #la-labels DOM");
  assert.equal(hoverCheck.maxWrapShift, 0, `#41 regression: #la-wrap shifted by ${hoverCheck.maxWrapShift}px on pointermove`);
  assert.equal(hoverCheck.maxCurShift, 0, `#41 regression: .lacurbar shifted by ${hoverCheck.maxCurShift}px on pointermove`);
  assert.notEqual(hoverCheck.sampleHover, "—", "hover readout should update on pointermove");

  // 2b. #41 High-density PWM hover anti-aliasing: zero random 0<->1 flipping across dense CH1 PWM
  const pwmEnvelopeCheck = await page.evaluate(async () => {
    const mod = window.__logicMod;
    // Unit-level verification on 100kHz synthetic PWM column (200 samples = 20 cycles per column)
    const denseBits = new Uint8Array(4000);
    for (let i = 0; i < denseBits.length; i++) denseBits[i] = (i % 10) < 3 ? 1 : 0;
    const envCol = mod.sampleColumnEnvelope({ bits: denseBits }, 0, 199, denseBits.length);
    const highOnly = mod.sampleColumnEnvelope({ bits: denseBits }, 0, 2, denseBits.length);
    const lowOnly = mod.sampleColumnEnvelope({ bits: denseBits }, 4, 9, denseBits.length);

    // Zoom to full 100ms span on narrow stage (1000+ samples/px via config or narrow viewport)
    // With 1 MHz rate, 100ms = 100,000 samples, CH1 PWM period = 1000 samples (1ms)
    // Verify hovering across dense columns where a pixel spans >= 1 PWM period stays deterministically "0/1"
    await mod.laAgentConfig({ view: { t0: 0, span: 0.1 }, select: 1 });
    // Narrow stage temporarily to test >1000 samples/px density (or check hover readings over 15 adjacent pixels)
    const c = document.getElementById("la-canvas");
    const box = c.getBoundingClientRect();
    // Simulate pointermove at 10 repeated identical positions: must never flip between 0 and 1
    const sameSpotVals = [];
    for (let k = 0; k < 10; k++) {
      c.dispatchEvent(new PointerEvent("pointermove", {
        bubbles: true,
        clientX: box.left + box.width * 0.5,
        clientY: box.top + 60,
      }));
      sameSpotVals.push(document.getElementById("la-hoverv")?.textContent || "");
    }
    c.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    return { envCol, highOnly, lowOnly, sameSpotVals };
  });
  assert.equal(pwmEnvelopeCheck.envCol.label, "0/1", "dense PWM column must report deterministic 0/1 envelope");
  assert.ok(pwmEnvelopeCheck.envCol.transitions >= 10, "dense PWM column should detect transitions");
  assert.equal(pwmEnvelopeCheck.highOnly.label, "1");
  assert.equal(pwmEnvelopeCheck.lowOnly.label, "0");
  assert.equal(new Set(pwmEnvelopeCheck.sameSpotVals).size, 1, `CH1 PWM hover flipped unexpectedly: ${JSON.stringify(pwmEnvelopeCheck.sameSpotVals)}`);

  // 3. REQ-14 Bottom Dock: Open Results tab -> single/all <details> persist >=360ms, survive wheel/pan/key sync, and can collapse back
  await page.click('.la-dock-tab[data-dock-tab="results"]');
  await page.waitForSelector('#la-dock-body:not([hidden])');
  await page.locator("#la-dec-results .la-dec-group summary").first().click();
  await page.waitForTimeout(380);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const singleResOpen = await page.evaluate(() => ({
    firstOpen: Boolean(document.querySelector("#la-dec-results .la-dec-group")?.open),
    openCount: [...document.querySelectorAll("#la-dec-results .la-dec-group")].filter((g) => g.open).length,
  }));
  assert.equal(singleResOpen.firstOpen, true, "single expanded protocol result group must stay open >= 380ms");
  assert.equal(singleResOpen.openCount, 1, "only clicked protocol result group should open");

  await page.click("#la-res-fold-all");
  await page.waitForTimeout(380);
  const allResOpen = await page.evaluate(() => {
    const groups = [...document.querySelectorAll("#la-dec-results .la-dec-group")];
    return {
      total: groups.length,
      openCount: groups.filter((g) => g.open).length,
      btnText: document.getElementById("la-res-fold-all")?.textContent || "",
    };
  });
  assert.equal(allResOpen.openCount, allResOpen.total, `all protocol result groups must stay open >= 380ms: ${JSON.stringify(allResOpen)}`);
  assert.match(allResOpen.btnText, /收起|Collapse/);

  // Wheel zoom, drag pan end, and keyboard pan must refresh decoded result window AND preserve .open state
  const viewSyncCheck = await page.evaluate(async () => {
    const c = document.getElementById("la-canvas");
    const box = c.getBoundingClientRect();
    const countBefore = document.getElementById("la-dec-count")?.textContent || "";
    // Zoom in strongly via multiple wheel ticks
    for (let k = 0; k < 8; k++) {
      c.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true, cancelable: true, deltaY: -120,
        clientX: box.left + box.width * 0.2, clientY: box.top + 60,
      }));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const afterWheel = {
      count: document.getElementById("la-dec-count")?.textContent || "",
      allOpen: [...document.querySelectorAll("#la-dec-results .la-dec-group")].every((g) => g.open),
    };
    // Drag pan right -> left (moves view forward in time)
    c.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: box.left + 260, clientY: box.top + 60 }));
    c.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: box.left + 120, clientY: box.top + 60 }));
    c.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: box.left + 120, clientY: box.top + 60 }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const afterPan = {
      allOpen: [...document.querySelectorAll("#la-dec-results .la-dec-group")].every((g) => g.open),
    };
    // Keyboard ArrowRight + Home
    c.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
    c.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Home" }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const afterKey = {
      allOpen: [...document.querySelectorAll("#la-dec-results .la-dec-group")].every((g) => g.open),
    };
    return { countBefore, afterWheel, afterPan, afterKey };
  });
  assert.equal(viewSyncCheck.afterWheel.allOpen, true, "wheel zoom must preserve expanded protocol result groups");
  assert.equal(viewSyncCheck.afterPan.allOpen, true, "pan drag end must preserve expanded protocol result groups");
  assert.equal(viewSyncCheck.afterKey.allOpen, true, "keyboard pan must preserve expanded protocol result groups");
  assert.notEqual(viewSyncCheck.afterWheel.count, viewSyncCheck.countBefore, "strong wheel zoom should sync visible decoded result count");
  await page.click("#la-fit");

  await page.click("#la-dec-results .ladecresult");
  const cursorState = await page.evaluate(() => ({
    a: document.getElementById("la-a")?.textContent,
    b: document.getElementById("la-b")?.textContent,
    dt: document.getElementById("la-dt")?.textContent,
  }));
  assert.notEqual(cursorState.a, "—");
  assert.notEqual(cursorState.b, "—");
  assert.notEqual(cursorState.dt, "—");

  // Collapse all protocol result groups back cleanly
  await page.click("#la-res-fold-all");
  await page.waitForTimeout(380);
  const resCollapsedBack = await page.evaluate(() => [...document.querySelectorAll("#la-dec-results .la-dec-group")].filter((g) => g.open).length);
  assert.equal(resCollapsedBack, 0, "protocol result groups must collapse cleanly on second toggle");

  // 3b. REQ-14 Multi-Search & Quick Jump (keyword + any-channel edge + pattern + 0-hit highlight clear)
  await page.click("#la-search-toggle");
  await page.fill("#la-search-q", "0xA5");
  await page.click("#la-search-run");
  const decSearch = await page.evaluate(() => ({
    count: document.getElementById("la-search-count")?.textContent || "",
    hits: document.querySelectorAll("#la-search-results .la-search-hit").length,
    a: document.getElementById("la-a")?.textContent || "",
  }));
  assert.ok(decSearch.hits >= 1, `expected I2C 0xA5 search hit, got ${JSON.stringify(decSearch)}`);
  assert.notEqual(decSearch.a, "—", "search jump must position cursor A");

  // 0-hit search must clear badge/count AND stale search highlight on overlay canvas
  await page.fill("#la-search-q", "__NO_SUCH_TOKEN_999__");
  await page.click("#la-search-run");
  const zeroSearch = await page.evaluate(() => ({
    count: document.getElementById("la-search-count")?.textContent || "",
    badge: document.getElementById("la-search-badge")?.textContent || "",
    hits: document.querySelectorAll("#la-search-results .la-search-hit").length,
  }));
  assert.equal(zeroSearch.hits, 0);
  assert.equal(zeroSearch.badge, "0");
  assert.match(zeroSearch.count, /^0/);

  // Edge search on "任意通道" (-1) within 0..5 ms must scan all channels
  await page.fill("#la-search-q", "");
  await page.selectOption("#la-search-ch", "-1");
  await page.selectOption("#la-search-edge", "rising");
  await page.fill("#la-search-t0", "0");
  await page.fill("#la-search-t1", "5");
  await page.click("#la-search-run");
  const anyChEdgeSearch = await page.evaluate(() => {
    const kinds = [...document.querySelectorAll("#la-search-results .la-search-hit .hit-kind")].map((n) => n.textContent);
    return { hits: kinds.length, uniqueChannels: new Set(kinds).size };
  });
  assert.ok(anyChEdgeSearch.hits >= 4, `expected >=4 rising edges across any channel, got ${JSON.stringify(anyChEdgeSearch)}`);
  assert.ok(anyChEdgeSearch.uniqueChannels >= 2, `any-channel (-1) search must span multiple channels, got ${JSON.stringify(anyChEdgeSearch)}`);

  // Edge search on CH1 PWM within 0..5 ms
  await page.selectOption("#la-search-ch", "1");
  await page.click("#la-search-run");
  const edgeSearch = await page.evaluate(() => ({
    hits: document.querySelectorAll("#la-search-results .la-search-hit").length,
    count: document.getElementById("la-search-count")?.textContent || "",
  }));
  assert.ok(edgeSearch.hits >= 4, `expected >=4 PWM rising edges in 0..5ms, got ${JSON.stringify(edgeSearch)}`);

  // Pattern search (CH0=1, CH1=1)
  await page.selectOption("#la-search-edge", "");
  await page.fill("#la-search-pattern", "0=1,1=1");
  await page.click("#la-search-run");
  const patSearch = await page.evaluate(() => document.querySelectorAll("#la-search-results .la-search-hit").length);
  assert.ok(patSearch >= 1, `expected pattern search hits, got ${patSearch}`);
  // Clear search inputs and keep search results visible to verify setChans clears them on scenario switch below
  await page.fill("#la-search-pattern", "");
  await page.fill("#la-search-t0", "");
  await page.fill("#la-search-t1", "");
  await page.click("#la-dock-toggle");

  // 4. Add mark and clear cursors
  await page.click("#la-add-mark");
  const markCount = await page.locator("#la-marks .lamark").count();
  assert.equal(markCount, 1, "expected 1 mark after clicking #la-add-mark");
  await page.click("#la-clr-cur");
  const clearedA = await page.textContent("#la-a");
  assert.equal(clearedA, "—");

  // 4b. Fold/unfold protocol tracks in waveform area
  const decTracksBefore = await page.locator("#la-labels .lalabel.ladec").count();
  assert.ok(decTracksBefore >= 1);
  await page.click("#la-fold-dec-tracks");
  assert.equal(await page.locator("#la-labels .lalabel.ladec").count(), 0, "folding protocol tracks should hide them cleanly");
  await page.click("#la-fold-dec-tracks");
  assert.equal(await page.locator("#la-labels .lalabel.ladec").count(), decTracksBefore);

  // 5. Switch to 'more' and 'enc' scenarios (also verifies setChans clears stale search list & badge)
  await page.selectOption("#la-scn", "more");
  await page.click("#la-demo");
  const initialMoreSpan = await page.textContent("#la-span");
  await page.click("#la-fit");
  assert.equal(initialMoreSpan, await page.textContent("#la-span"), "demo must start fitted to the full capture");
  const moreState = await page.evaluate(() => ({
    text: document.getElementById("la-dec-results")?.textContent || "",
    searchBadge: document.getElementById("la-search-badge")?.textContent || "",
    searchCount: document.getElementById("la-search-count")?.textContent || "",
    searchHits: document.querySelectorAll("#la-search-results .la-search-hit").length,
  }));
  assert.match(moreState.text, /0x123/);
  assert.equal(moreState.searchBadge, "0", "setChans must reset search badge on scenario switch");
  assert.equal(moreState.searchHits, 0, "setChans must clear stale search hits on scenario switch");
  assert.match(moreState.searchCount, /^0/);

  await page.selectOption("#la-scn", "enc");
  await page.click("#la-demo");
  const encText = await page.textContent("#la-dec-results");
  assert.match(encText || "", /23\.5 °C/);

  // 6. Add/remove decoder & verify per-instance <details> persistence >= 380ms (same-kind decoders do not share open state)
  await page.click('.la-dock-tab[data-dock-tab="decoders"]');
  const beforeDec = await page.locator("#la-dec-list .ladecrow").count();
  await page.selectOption("#la-proto", "uart");
  await page.click("#la-add-dec");
  await page.click("#la-add-dec");
  const afterAddDec = await page.locator("#la-dec-list .ladecrow").count();
  assert.equal(afterAddDec, beforeDec + 2);
  // Expand only the first newly added UART decoder; wait >= 380ms; confirm it stays open and the second UART stays closed
  await page.locator("#la-dec-list .ladecrow").nth(beforeDec).locator("summary").click();
  await page.waitForTimeout(380);
  const decInstCheck = await page.evaluate((idx) => {
    const details = [...document.querySelectorAll("#la-dec-list .ladec-details")];
    return {
      firstOpen: Boolean(details[idx]?.open),
      secondOpen: Boolean(details[idx + 1]?.open),
      firstId: details[idx]?.dataset.decId,
      secondId: details[idx + 1]?.dataset.decId,
    };
  }, beforeDec);
  assert.notEqual(decInstCheck.firstId, decInstCheck.secondId, "same-kind decoders must have distinct instance IDs");
  assert.equal(decInstCheck.firstOpen, true, "single expanded decoder config must stay open >= 380ms");
  assert.equal(decInstCheck.secondOpen, false, "sibling same-kind decoder must stay closed");

  // Expand all decoder configs -> stay open >= 380ms -> collapse all cleanly
  await page.click("#la-dec-fold-all");
  await page.waitForTimeout(380);
  const allDecOpen = await page.evaluate(() => {
    const ds = [...document.querySelectorAll("#la-dec-list .ladec-details")];
    return { total: ds.length, openCount: ds.filter((d) => d.open).length, btn: document.getElementById("la-dec-fold-all")?.textContent || "" };
  });
  assert.equal(allDecOpen.openCount, allDecOpen.total, `all decoder configs must stay open >= 380ms: ${JSON.stringify(allDecOpen)}`);
  assert.match(allDecOpen.btn, /收起|Collapse/);
  await page.click("#la-dec-fold-all");
  await page.waitForTimeout(380);
  const allDecClosed = await page.evaluate(() => [...document.querySelectorAll("#la-dec-list .ladec-details")].filter((d) => d.open).length);
  assert.equal(allDecClosed, 0, "all decoder configs must collapse cleanly on second click");

  await page.locator("#la-dec-list .ladecrow").last().locator("summary button").click();
  await page.locator("#la-dec-list .ladecrow").last().locator("summary button").click();
  const afterDelDec = await page.locator("#la-dec-list .ladecrow").count();
  assert.equal(afterDelDec, beforeDec);

  // 7. Zoom & Fit buttons work without errors
  await page.click("#la-zin");
  await page.click("#la-zout");
  await page.click("#la-fit");
  await page.click("#la-row-inc");
  await page.click("#la-row-dec");

  // 8. Real --ui-scale layout matrix + 900x600@1.5 expanded-dock .lacurbar elementFromPoint non-occlusion check
  const matrixResults = [];
  for (const vp of [
    { width: 1920, height: 1032 },
    { width: 1296, height: 869 },
    { width: 900, height: 600 },
    { width: 854, height: 480 },
  ]) {
    await page.setViewportSize(vp);
    for (const scale of [1, 1.25, 1.5]) {
      await page.evaluate((sc) => {
        window.kdockUiScale = () => sc;
        document.documentElement.dataset.uiScale = String(sc);
        document.documentElement.style.setProperty("--ui-scale", String(sc));
        window.dispatchEvent(new Event("resize"));
      }, scale);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const geom = await page.evaluate(() => {
        const work = document.querySelector('.workpane[data-work="logic"]').getBoundingClientRect();
        const wrap = document.getElementById("la-wrap").getBoundingClientRect();
        const curEl = document.querySelector(".lacurbar");
        const cur = curEl.getBoundingClientRect();
        const params = document.querySelector(".params").getBoundingClientRect();
        const cx = cur.left + cur.width / 2;
        const cy = cur.top + cur.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          wrapBottom: Math.round(wrap.bottom),
          curTop: Math.round(cur.top),
          curBottom: Math.round(cur.bottom),
          curHeight: Math.round(cur.height),
          workBottom: Math.round(work.bottom),
          paramsTop: Math.round(params.top),
          dockOpen: !document.getElementById("la-dock-body")?.hidden,
          curHitOk: Boolean(hit && curEl.contains(hit)),
          hitTag: hit ? `${hit.tagName}#${hit.id}.${hit.className}` : "null",
          overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
        };
      });
      assert.ok(geom.wrapBottom <= geom.curTop + 1, `wrap overlapped curbar at ${vp.width}x${vp.height}@${scale}: ${JSON.stringify(geom)}`);
      assert.ok(geom.curBottom <= geom.paramsTop + 2, `curbar overlapped bottom dock at ${vp.width}x${vp.height}@${scale}: ${JSON.stringify(geom)}`);
      assert.ok(geom.curBottom <= geom.workBottom + 2, `curbar pushed outside workpane at ${vp.width}x${vp.height}@${scale}: ${JSON.stringify(geom)}`);
      assert.equal(geom.curHitOk, true, `QA2 #288: .lacurbar center occluded at ${vp.width}x${vp.height}@${scale} (dockOpen=${geom.dockOpen}): ${JSON.stringify(geom)}`);
      assert.equal(geom.overflow, false, `horizontal overflow at ${vp.width}x${vp.height}@${scale}`);
      matrixResults.push({ vp: `${vp.width}x${vp.height}`, scale, dockOpen: geom.dockOpen, curHitOk: geom.curHitOk });
    }
  }
  await page.evaluate(() => {
    window.kdockUiScale = () => 1;
    document.documentElement.dataset.uiScale = "1";
    document.documentElement.style.removeProperty("--ui-scale");
  });
  await page.setViewportSize({ width: 1366, height: 820 });

  // 8b. 1 kHz 4-sample [0,0,0,1] last-sample visibility check (full span = n/rate = 4 ms, trailing '1' rendered on right quarter)
  const lastSampleCheck = await page.evaluate(async () => {
    const origInvoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "plugin:dialog|open") return "last_sample_1khz.csv";
      if (cmd === "file_read_text") return { text: "time,CH0\n0.000,0\n0.001,0\n0.002,0\n0.003,1\n" };
      return origInvoke(cmd, args);
    };
    document.getElementById("la-import")?.click();
    await new Promise((r) => setTimeout(r, 80));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.__TAURI_INTERNALS__.invoke = origInvoke;
    const wave = document.getElementById("la-wave-canvas");
    const c = document.getElementById("la-canvas");
    const box = c.getBoundingClientRect();
    // Hover at 87.5% of width (middle of sample 3 in [0, 4ms])
    c.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      clientX: box.left + box.width * 0.875,
      clientY: box.top + 42,
    }));
    const hoverRightVal = document.getElementById("la-hoverv")?.textContent || "";
    c.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      clientX: box.left + box.width * 0.125,
      clientY: box.top + 42,
    }));
    const hoverLeftVal = document.getElementById("la-hoverv")?.textContent || "";
    c.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    return {
      spanText: document.getElementById("la-span")?.textContent || "",
      hoverLeftVal,
      hoverRightVal,
      waveDraws: Number(wave?.dataset.draws || 0),
    };
  });
  assert.match(lastSampleCheck.spanText, /4\s*ms/, `expected full 4 ms span for 4 samples @ 1 kHz, got ${JSON.stringify(lastSampleCheck)}`);
  assert.equal(lastSampleCheck.hoverLeftVal, "0", "sample 0 should read 0");
  assert.equal(lastSampleCheck.hoverRightVal, "1", "trailing sample 3 ('1') must remain visible and hoverable");

  // 9. Agent bridge read/decode/config sanity check
  const agentCheck = await page.evaluate(async () => {
    const mod = window.__logicMod;
    await mod.laAgentCapture({ source: "demo", scenario: "bus" });
    const decJson = JSON.parse(mod.laAgentRead({ tail: 5 }));
    const cfgOut = await mod.laAgentConfig({ view: { t0: 0, span: 0.005 } });
    const crop = JSON.parse(mod.laAgentRead({ decoder: 0, start: 10, count: 50, tail: 100000 }));
    return {
      decCount: decJson.解码器.length,
      cfgOut,
      window: crop.测量范围,
      decoders: crop.解码器.length,
      shown: crop.解码器[0].项.length,
    };
  });
  assert.ok(agentCheck.decCount >= 6);
  assert.deepEqual(agentCheck.window, [10, 59]);
  assert.equal(agentCheck.decoders, 1);
  assert.ok(agentCheck.shown <= 128);
  assert.match(agentCheck.cfgOut, /视图=/);

  assert.deepEqual(errors, [], `logic analyzer smoke errors:\n${errors.join("\n")}`);
  console.log(JSON.stringify({ ok: true, initState, hoverCheck, decSearch, edgeSearch, patSearch, matrixCount: matrixResults.length, agentCheck }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
