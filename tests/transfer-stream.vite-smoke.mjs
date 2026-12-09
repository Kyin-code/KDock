import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
  const port = typeof address === "object" && address ? address.port : 1441;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${port}/tests/transfer-stream.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.transferStreamReady === "1");
  assert.deepEqual(errors, []);

  const state = await page.evaluate(() => window.__transferStream);
  assert.deepEqual(state.order, ["complete RX", "tx one", "tx two"],
    "RX/TX must render in arrival order instead of moving all RX to the bottom");
  assert.deepEqual(state.rttWithTs, [
    "[17:40:42.280] build=Dec  8 2026 17:35:46",
    "[17:40:42.280] I/main main: app=0x08020000",
    "[17:40:42.280] [main] tick=1000Hz",
  ], "RT-Thread \\r\\r\\n and leading \\r\\n must not emit blank timestamped rows");
  assert.equal(state.termCursor.eolCopy, "msh >", "EOL cursor must not append phantom spaces to copied text");
  assert.ok(state.termCursor.eolWidth >= 6 && state.termCursor.eolHeight >= 12, "EOL block cursor must be visibly sized");
  assert.notEqual(state.termCursor.focusedBg, "rgba(0, 0, 0, 0)", "focused terminal cursor must have solid fill");
  assert.equal(state.termCursor.midCopy, "msh >help", "mid-line cursor must preserve exact copied text");
  assert.equal(state.termCursor.midChar, "l", "mid-line cursor must highlight the exact character at st.col");
  assert.equal(state.termCursor.blurredBg, "rgba(0, 0, 0, 0)", "unfocused terminal cursor must switch to hollow outline");
  assert.notEqual(state.termCursor.blurredOutline, "none", "unfocused terminal cursor must keep visible outline");
  assert.equal(state.notifyUi.cardCount, 3, "duplicate dedupeKey must update in place rather than stacking");
  assert.equal(state.notifyUi.position, "fixed", "notification stack must float over all KDock pages");
  assert.ok(state.notifyUi.rightEdgeGap >= 0 && state.notifyUi.rightEdgeGap <= 32, "notification cards must anchor to right edge");
  assert.equal(state.notifyUi.warnTitle, "串口被占用", "busy serial error must classify as warning");
  assert.equal(state.notifyUi.refreshClicked, 1, "quick refresh action button must fire callback");
  assert.equal(state.notifyUi.distinctColors, 3, "warn/error/info notifications must have distinct severity colors");
  assert.equal(
    state.translated,
    "Connected to UDP 192.168.2.48:9001 <-> 192.168.2.178:23 (local port 9001)",
  );
  assert.equal(state.selection, "text");
  assert.equal(state.gutter, "none");
  assert.equal(state.cleared, true);

  const main = await readFile(resolve(root, "src/main.js"), "utf8");
  assert.match(main, /completeTransferTail\(\{ pending: rxPending, buffer: rxBuffer, tail: tailEntry, entry \}\)/);
  assert.match(main, /await listen\("link:\/\/tail"[\s\S]{0,950}?setRxTail\((?:p|chunk)\)/);
  assert.match(main, /\$\("clear"\)\.onclick = async \(\) => \{[\s\S]{0,500}?clearRxView\(\);[\s\S]{0,300}?await invoke\("clear_log"[\s\S]{0,80}?\)[\s\S]{0,300}?clearRxView\(\)/);

  console.log(JSON.stringify({ ok: true, ...state }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
