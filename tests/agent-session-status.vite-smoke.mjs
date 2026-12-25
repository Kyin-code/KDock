import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";

const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false }, logLevel: "error" });
const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ headless: true, executablePath });
  for (const mode of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 840 }, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    await mockDesktop(page, { mode, atmosphere: "none" });
    await page.addInitScript(() => {
      const api = window.__TAURI_INTERNALS__;
      const invoke = api.invoke, transform = api.transformCallback;
      const callbacks = new Map(), events = new Map(), live = new Set();
      const sessions = ["日志分析", "生成文档", "工程检查", "代码审查", "环境配置", "编译测试", "数据导出"]
        .map((title, i) => ({ id: String(i), title, ws: "default", updated: Date.now() }));
      api.transformCallback = (fn, once) => {
        const id = transform(fn, once);
        callbacks.set(id, fn);
        return id;
      };
      api.invoke = async (cmd, args) => {
        if (cmd === "plugin:event|listen") events.set(args.event, callbacks.get(args.handler));
        if (cmd === "agent_sessions") return sessions;
        if (cmd === "agent_session_load") return { meta: sessions[Number(args.id)], events: [] };
        if (cmd === "agent_running") return { sessions: [...live] };
        return invoke.call(api, cmd, args);
      };
      window.ready = () => events.has("agent://done");
      window.agentEvent = (type, session, data = {}) => {
        if (type === "state" && data.running) live.add(session);
        if (type === "done" || (type === "state" && !data.running)) live.delete(session);
        return events.get("agent://" + type)({ payload: { session, ...data } });
      };
    });
    await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/");
    await page.waitForFunction(() => window.ready() && window.__agMeta?.length && window.__xferTabs);
    const row = id => page.locator('#ag-nav-tree [data-session="' + id + '"]');
    const go = name => page.locator('.navitem[data-tab="' + name + '"]').click();
    const check = async (id, state) => {
      await page.waitForFunction(([id, state]) => document.querySelector('[data-session="' + id + '"]')?.dataset.state === state, [id, state]);
    };
    await go("agent");
    await page.waitForSelector('.sess.active[data-session="0"]');
    await page.evaluate(async () => {
      const send = window.agentEvent;
      for (const id of ["0","1","2","3","4","5","6"]) await send("state",id,{ running:true });
      await send("state","0",{ running:false });
      await send("done","0");
    });
    await go("link");
    // V5 REQ-04/05: Reading a finished session while watching must NOT resurrect a green complete checkmark on tab switch.
    await check("0", "");
    assert.equal(await page.locator("#ag-nav-tree .active, #ag-nav-tree .current").count(), 0);
    await page.evaluate(async () => {
      const send = window.agentEvent;
      await send("done","1");
      await send("state","3",{ running:false });
      await send("done","3",{ stopped:true });
      await send("approval","4",{ id:42, tool:"workspace_run" });
      await send("tool_call","5",{ id:"test", name:"workspace_test" });
      await send("terminal","5");
      await send("error","6",{ text:"test" });
      await send("done","6");
    });
    for (const [i, state] of ["","unread","running","stopped","approval","terminal","error"].entries()) await check(String(i), state);
    assert.equal(await page.locator("#ag-nav-unread").textContent(), "2");
    if (process.env.KDOCK_STATUS_SHOT) await page.locator(".nav").screenshot({ path: process.env.KDOCK_STATUS_SHOT + "-" + mode + ".png" });
    await row("2").click();
    await page.waitForSelector('.sess.active[data-session="2"]');
    await check("0", "");
    await page.evaluate(() => window.agentEvent("tool_result","5",{ id:"test", ok:true }));
    await check("5", "running");
    await page.evaluate(() => window.agentEvent("done","5"));
    await check("5", "unread");
    assert.equal(await page.locator("#ag-nav-unread").textContent(), "3");
    await go("link");
    await page.evaluate(() => window.agentEvent("done","2"));
    await check("2", "unread");
    await row("1").click();
    await page.waitForSelector('.sess.active[data-session="1"]');
    await check("2", "unread");
    await check("1", "");
    assert.equal(await page.locator("#ag-nav-unread").textContent(), "3");
    await go("usb");
    await check("1", "");
    assert.equal(await page.locator(".sess.active,.wsrow.current").count(), 0);
    await page.evaluate(() => window.agentEvent("state","3",{ running:true }));
    await check("3", "running");
    await page.reload();
    await page.waitForFunction(() => window.ready() && window.__agMeta?.length && window.__xferTabs);
    for (const id of ["2", "5", "6"]) await check(id, "unread");
    assert.equal(await page.locator("#ag-nav-unread").textContent(), "3");
    await row("2").click();
    await page.waitForSelector('.sess.active[data-session="2"]');
    await go("link");
    await page.reload();
    await page.waitForFunction(() => window.ready() && window.__agMeta?.length && window.__xferTabs);
    await check("2", "");
    assert.equal(await page.locator("#ag-nav-unread").textContent(), "2");
    assert.deepEqual(await page.evaluate(() => window.__agErr || []), []);
    assert.deepEqual(errors, []);
    console.log(mode, "selection, background state, approvals, stop, terminal and per-session unread passed");
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
