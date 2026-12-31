import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";

const server = await createServer({
  server: {
    host: "127.0.0.1", port: 0, strictPort: false,
    fs: { allow: [process.cwd(), realpathSync("node_modules/katex/dist/fonts")] },
  },
  logLevel: "error",
  cacheDir: "dist/.edge-cache",
});
const executablePath = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, reducedMotion: "no-preference" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  await mockDesktop(page, { mode: "light" });
  await page.addInitScript(() => {
    const bridge = window.__TAURI_INTERNALS__, invoke = bridge.invoke;
    const handlers = {};
    window.emitTest = (name, payload) => bridge.runCallback(handlers[name], {event:name, payload});
    bridge.invoke = async (cmd, args) => {
      if (cmd === "plugin:event|listen") handlers[args.event] = args.handler;
      if (cmd === "capture_list") return [{ id: 0, width: 2560, height: 1440 }];
      if (cmd === "kb_stop") window.stoppedPage = args.kind;
      if (cmd === "agent_config_get") return {providers:[{id:"local",name:"Test",model:"demo"}],activeId:"local"};
      if (cmd === "command_table_get") return {groups: [{ name: "Test", items: [
        {name:"pwd"}, {name:"example", args:"--help"}
      ] }]};
      if (cmd === "get_stats") return { connected: !!window.mockConnected, label: "Mock", tx_bytes:0, rx_bytes:0, log_lines:0 };
      if (cmd === "plugin:dialog|open") return "mock-key";
      if (cmd === "open_transport" || cmd === "capture_start") throw Error("Unexpected device operation");
      return invoke.call(bridge, cmd, args);
    };
  });
  await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/");
  await page.waitForFunction(() => window.__xferTabs);
  const go = tab => page.locator('.navitem[data-tab="' + tab + '"]').evaluate(el => el.click());
  const resize = async width => {
    await page.setViewportSize({ width, height: width > 1600 ? 1440 : 768 });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  const rect = selector => page.locator(selector).boundingBox();
  const tabs = await rect("#xfer-tabbar");
  assert.ok(tabs.y >= (await rect("#xfer-work-mode")).y && tabs.y + tabs.height <= (await rect("#tx")).y + 1);
  await page.click("#xfer-tab-add");
  await page.selectOption("#xfer-conn-modal #mode", "ssh");
  assert.equal(await page.inputValue("#line-ending"), "lf");
  for (const width of [900,1366,2560]) {
    await resize(width);
    const user = await rect("#ssh-user"), port = await rect("#ssh-port");
    assert.deepEqual([user.y,user.height],[port.y,port.height]);
  }
  await page.selectOption("#ssh-auth", "key");
  await page.click("#ssh-key-pick");
  await page.waitForFunction(() => document.getElementById("ssh-key").value === "mock-key");
  assert.ok(await page.isDisabled("#ssh-pass"));
  await page.keyboard.press("Escape");
  await page.waitForSelector("#xfer-conn-modal", {state:"hidden"});
  await page.evaluate(async () => {
    const tabs = window.__xferTabs, [a,b] = tabs.manager.linkTabs();
    await tabs.openCompare(a.id,b.id);
  });
  assert.ok(await page.isVisible("#xfer-tabbar") && !await page.isVisible("#xfer-terminal-host"));
  await page.evaluate(async () => {
    const tabs = window.__xferTabs, [a,b] = tabs.manager.linkTabs();
    await tabs.switchTo(a.key);
    await Promise.all([tabs.openCompare(a.id,b.id), tabs.switchTo(b.key)]);
  });
  assert.ok(await page.isVisible("#xfer-terminal-host .toolbar + #xfer-tabbar"));
  await page.click('label:has(input[name="xfer-work-mode"][value="terminal"])');
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".txpane")).display === "none");
  await page.click('label:has(input[name="xfer-work-mode"][value="debug"])');
  const heights = await page.evaluate(async () => {
    const el = document.querySelector(".txpane"), samples = [];
    const deadline = performance.now() + 360;
    while (performance.now() < deadline) {
      await new Promise(done => requestAnimationFrame(done));
      samples.push(el.offsetHeight);
    }
    return samples;
  });
  assert.ok(heights.at(-1) > 38 && heights.some(h => h > 0 && h < heights.at(-1) - 1), JSON.stringify(heights));
  // The final CSS frame must not add a second jump after the transition.
  const lateJump = heights.some((h,i) => i && heights[i-1] >= heights.at(-1) - 6 && h - heights[i-1] > 2);
  assert.equal(lateJump, false, JSON.stringify(heights));
  await go("cmds");
  const send = page.locator("#cmd-table .cgo[data-send]").first();
  await send.waitFor();
  assert.ok(await send.isDisabled());
  await page.evaluate(() => { window.mockConnected = true; });
  await page.waitForFunction(() => document.querySelector("#cmd-table .cgo[data-send]")?.disabled === false);
  assert.match(await send.textContent(), /^发送到 .+/);
  await page.locator("#cmd-table .cgo:not([data-send])").first().click();
  // fillCmdIntoTx awaits the command module before updating the active draft.
  await page.waitForFunction(() => document.getElementById("tx").value === "example --help");
  assert.equal(await page.inputValue("#tx"), "example --help");
  await page.evaluate(() => { window.mockConnected = false; });
  await go("kb");
  const emitPage = data => page.evaluate(data => window.emitTest("kb://page", {page:"browser",url:"https://example.invalid/",...data}), data);
  await emitPage({loading:true});
  await page.waitForSelector("#kb-bar-expand:visible");
  assert.equal(await page.locator("#kb-expand-host").textContent(), "example.invalid");
  await page.click("#kb-bar-expand");
  await page.waitForSelector("#kb-url:focus");
  await page.click("#kb-reload.loading");
  assert.equal(await page.evaluate(() => window.stoppedPage), "browser");
  await emitPage({cancelled:true});
  assert.equal(await page.locator("#kb-state").textContent(), "已停止加载");
  await emitPage({error:"Mock timeout"});
  assert.equal(await page.locator("#kb-state").textContent(), "Mock timeout");
  await go("capture");
  await page.waitForSelector(".cap-inline-group #cap-mon");
  for (const width of [900,1366,2560]) {
    await resize(width);
    const mon = await rect("#cap-mon"), refresh = await rect("#cap-reload");
    assert.ok(Math.abs(mon.y-refresh.y) <= 1 && mon.height === refresh.height && refresh.x > mon.x);
    const label = await rect(".cap-src-wrap .help-label");
    assert.ok((await rect("#cap-src")).x - label.x - label.width >= 4);
  }
  await go("agent");
  await page.waitForSelector("#ag-input");
  const card = await rect("#ag-box"), input = await rect('[data-work="agent"] > .inpane');
  assert.ok(Math.abs(card.x-input.x) <= 1 && Math.abs(card.width-input.width) <= 1);
  const delta = text => page.evaluate(text => window.emitTest("agent://delta", {session:"test",text}), text);
  await delta("Example\n\n$$x^2$$\n\n- $y=1$");
  await page.waitForSelector(".streaming .agmath:nth-of-type(1) .katex");
  await page.waitForFunction(() => document.querySelectorAll(".streaming .agmath .katex").length === 2);
  await page.evaluate(() => { window.originalMath = [...document.querySelectorAll(".streaming .agmath")]; });
  for (const text of [" more", " text", "\n\n$$z", "^2$$"]) {
    await delta(text);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.ok(await page.evaluate(() => window.originalMath.every(node => node.isConnected && node.querySelector(".katex"))));
  }
  await page.waitForFunction(() => document.querySelectorAll(".streaming .agmath .katex").length === 3);
  const warnings = await page.evaluate(async () => {
    const { batchDiagnostics } = await import("/src/tools-batch-calc.js");
    return batchDiagnostics("A => B\nA => B\nC\tD\nC\tD").map(i => [i.line, i.kind, i.level]);
  });
  assert.deepEqual(warnings, [[2,"duplicate","warning"],[4,"duplicate","warning"]]);
  await page.route("**/agent-visualize.js*", route => route.abort(), { times: 1 });
  const fence = String.fromCharCode(96).repeat(3);
  await delta(["",fence+"visualize",JSON.stringify({type:"pinout",package:"DIP-8",pins:["GND"]}),fence].join("\n"));
  const retry = page.locator(".streaming .agvizmount button").first();
  await retry.waitFor();
  assert.match(await retry.textContent(), /加载失败/);
  await retry.click();
  await page.waitForSelector(".streaming .agvizmount svg");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ok:true, heights}));
} finally {
  await browser?.close();
  await server.close();
}
