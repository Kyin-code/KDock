import {createServer} from "vite";
import {chromium} from "playwright-core";
import {existsSync} from "node:fs";
import {mockDesktop} from "./mock-desktop.mjs";
import assert from "node:assert/strict";
const executablePath=["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Google/Chrome/Application/chrome.exe"].find(existsSync);
const server=await createServer({configFile:false,server:{host:"127.0.0.1",port:0,strictPort:false,watch:null},logLevel:"error"});
let browser;
try {
  await server.listen();
  browser=await chromium.launch({headless:true,executablePath});
  const url=server.resolvedUrls.local[0];

  const page=await browser.newPage({viewport:{width:1097,height:617},reducedMotion:"reduce"});
  page.setDefaultTimeout(10000);
  await mockDesktop(page,{mode:"light"}, "zh");
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  await page.addInitScript(() => {
    const api = window.__TAURI_INTERNALS__, invoke = api.invoke;
    const sessions = Array.from({length:52}, (_, i) => ({
      id:i ? "s" + i : "test", ws:"default", title:"测试会话 · " + i, updated:10000 - i, perm:"ask",
      ...(i > 0 && i < 13 ? {parent_session:i === 1 ? "test" : "s" + (i-1)} : {}),
    }));
    const fence = String.fromCharCode(96).repeat(3);
    const valid = {type:"pinout", package:"LQFP-100", body_mm:14, pitch_mm:0.5, ep_mm:0, land_pattern:true, pins:{1:"PE2",100:"VDD"}};
    const block = (obj, lang="json") => [fence + lang, JSON.stringify(obj), fence].join("\n");
    const patch = ["diff --git a/a.js b/a.js","--- a/a.js","+++ b/a.js","@@ -10 +10 @@","-const x = 2","+const x = 3","@@ -92 +92 @@","-old","+<img src=x onerror=alert(1)>"].join("\n");
    const events = [
      {type:"user", text:block(valid), ts:1},
      {type:"tool_result", id:"abc", name:"git_diff", text:patch, ok:true, ts:2},
      {type:"assistant", ts:3, text:[
        block(valid), block({type:"pinout", package:"???", pins:["GND"]}),
        block({package:"DIP-8", pins:["GND"]}), block({normal:true}),
        block(valid,"text"), fence+"json", JSON.stringify(valid),
      ].join("\n")},
    ];
    window.adbTrace = [];
    window.adbReason = "timeout";
    api.invoke = async (cmd, args) => {
      if (cmd === "agent_sessions") return sessions;
      if (cmd === "agent_workspaces") return [{id:"default", name:"长工作区名称测试", path:"D:/mock/a/workspace"}];
      if (cmd === "agent_session_load") return {meta:sessions.find(s => s.id === args.id) || sessions[0], events};
      if (["adb_status","adb_devices","adb_mdns"].includes(cmd)) {
        window.adbTrace.push(cmd);
        await new Promise(resolve => setTimeout(resolve,50));
        if (cmd === "adb_status") return {ok:window.adbReason==="ready",reason:window.adbReason};
        if (cmd === "adb_devices" && window.failDevices) throw Error("device read failed");
        return cmd === "adb_devices" ? [] : {list:[]};
      }
      return invoke(cmd,args);
    };
  });
  await page.goto(url);
  const go = tab => page.locator('.navitem[data-tab="'+tab+'"]').click();
  await go("agent");
  await page.waitForSelector("#ag-nav-tree .ws-toggle");
  const tree = page.locator("#ag-nav-tree");
  const toggle = tree.locator(".ws-toggle");
  await page.waitForSelector(".agpin-source");
  assert.equal(await page.locator(".agviz-pinout").count(),1);
  assert.equal(await page.locator(".agpin-source .agcodewrap").count(),1);
  assert.equal(await page.locator("pre[data-lang=json]").count(),5);
  assert.ok(await page.locator(".agpin-source").evaluate(e => !e.open));
  await page.locator(".agpin-source > summary").click();
  assert.match(await page.locator(".agpin-source pre").textContent(), /LQFP-100/);
  assert.match(await page.locator("#ag-perm-trigger").textContent(), /按需审批/);
  for (const w of [176,128,98,230]) {
    await page.evaluate(w => document.documentElement.style.setProperty("--nav-w",w+"px"),w);
    await page.waitForFunction(w => Math.abs(document.querySelector(".nav").offsetWidth - w) < 2,w);
    const stats = await tree.evaluate(el => ({
      localScroll:el.scrollHeight > el.clientHeight,
      overflow:el.scrollWidth-el.clientWidth,
      minTitle:Math.min(...[...el.querySelectorAll(".sess .t")].map(t => t.offsetWidth)),
      reachable:document.querySelector(".talk-nav").getBoundingClientRect().bottom < innerHeight,
    }));
    assert.ok(stats.localScroll && stats.reachable && stats.minTitle>12 && !stats.overflow, JSON.stringify({w,stats}));
    assert.equal(await tree.locator(".ws-more").isVisible(),w<=180);
    if (w===128) {
      await tree.locator(".ws-more").click();
      await page.waitForSelector(".wsctxmenu button:focus");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".wsctxmenu",{state:"detached"});
      assert.ok(await tree.locator(".ws-more").evaluate(el => el===document.activeElement));
    }
  }
  await toggle.press("Enter");
  assert.equal(await toggle.getAttribute("aria-expanded"),"false");
  assert.equal(await tree.locator(".sess").count(),0);
  await page.keyboard.press("Space");
  assert.equal(await toggle.getAttribute("aria-expanded"),"true");
  assert.ok(await tree.locator(".sess").count()>=40);
  for (const selector of [".agturnprocess", ".agactivity", ".agtool"]) {
    const node = page.locator(selector).first();
    if (!await node.evaluate(el => el.classList.contains("open"))) await node.locator(":scope > :is(.th,.ghead)").click();
  }
  const review = page.locator(".agtool .kd-review");
  await review.waitFor();
  assert.equal(await review.locator(".kdr-hunk").count(),2);
  assert.ok(await review.locator(".kdr-word").count()>=2);
  assert.equal(await review.locator("img").count(),0);
  await review.press("F7");
  assert.match(await review.locator(".kdr-current").textContent(),/-10/);
  await review.press("Shift+F7");
  assert.match(await review.locator(".kdr-current").textContent(),/-92/);
  console.log("Agent navigation, approvals, pinout and patch passed");
  assert.deepEqual(await page.evaluate(() => window.adbTrace),[]);
  const advanced = page.locator("#nav-advanced-toggle");
  if (!await page.locator('.navitem[data-tab="adb"]').isVisible()) await advanced.click();
  await go("adb");
  const runRetry = reason => page.evaluate(reason => {
    window.adbReason = reason;
    window.adbTrace = [];
    const retry = document.getElementById("adb-refresh");
    retry.click();
    retry.click();
    document.querySelector('[data-adb-preset="usb"]').click();
  },reason);
  const trace = () => page.evaluate(() => window.adbTrace);
  for (const [reason, label] of Object.entries({
    timeout:"ADB 检测超时", launch_failed:"无法启动 ADB", version_failed:"ADB 版本检测失败",
    invalid_version:"ADB 版本信息无效", missing:"未安装 Android Platform Tools",
  })) {
    if (reason!=="timeout") await runRetry(reason);
    await page.waitForFunction(label => document.getElementById("adb-hint").textContent === label,label);
    assert.deepEqual(await trace(),["adb_status"]);
    assert.equal(await page.locator("#adb-dev").isVisible(),false);
    assert.ok(await page.locator("#adb-hint").evaluate(el => getComputedStyle(el).whiteSpace === "nowrap" && el.offsetWidth>0));
  }
  await page.evaluate(() => window.failDevices=true);
  await runRetry("ready");
  await page.waitForFunction(() => document.getElementById("adb-hint").textContent === "读取设备失败");
  assert.deepEqual(await trace(),["adb_status","adb_devices"]);
  await page.evaluate(() => window.failDevices=false);
  await runRetry("ready");
  await page.waitForFunction(() => window.adbTrace.includes("adb_mdns"));
  await page.waitForTimeout(130);
  assert.deepEqual(await trace(),["adb_status","adb_devices","adb_mdns"]);
  assert.ok(await page.locator("#adb-dev").isVisible());
  await runRetry("ready");
  await page.waitForTimeout(120);
  assert.deepEqual(await trace(),["adb_devices"]);
  assert.deepEqual(errors,[]);
  console.log("ADB six states, coalesced retry and recovery passed");
  await go("kb");
  await page.waitForSelector("#kb-bar-expand:visible");
  assert.equal(await page.locator("#kb-url").isVisible(),false);
  await page.keyboard.press("Control+t");
  await page.waitForSelector("#kb-url:focus");
  await page.locator("#kb-bar-collapse").click();
  await page.waitForSelector("#kb-bar-expand:focus");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#kb-url:focus");
  assert.deepEqual(errors,[]);
  console.log("Browser new tab, collapse and keyboard focus passed");
} finally {
  await browser?.close();
  await server.close();
}
