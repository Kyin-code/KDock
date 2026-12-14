import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";
import { score, splitQuery } from "../src/search-content.js";

assert.deepEqual(splitQuery('UART "Wake UP" 复位'), ["uart","wake up","复位"]);
assert.ok(score({label:"UART"},["uart"]) > score({label:"UART device"},["uart"]));
assert.equal(score({label:"UART"},["uart","adb"]), -1);
const server = await createServer({server:{host:"127.0.0.1",port:0,strictPort:false},logLevel:"error"});
const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
let browser;
try {
  await server.listen();
  browser = await chromium.launch({headless:true,executablePath});
  for (const [width,height,lang] of [[1440,900,"zh"],[900,600,"en"]]) {
    const page = await browser.newPage({viewport:{width,height},reducedMotion:"reduce"});
    const errors = [];
    page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
    page.setDefaultTimeout(7500);
    await mockDesktop(page, width > 1000 ? {mode:"light"} : {scene:{id:"whale"}},lang);
    await page.addInitScript(() => {
      const b = window.__TAURI_INTERNALS__, invoke = b.invoke;
      const sessions = [{id:"one",title:"Notes",ws:"default"},{id:"two",title:"UART debugger",ws:"default"}];
      const events = [{type:"user",text:"分析日志中的 uart 报警",ts:123456},
        {type:"assistant",text:"UART event · 日志 <img src=x> [a+b] 测试",ts:123457}];
      b.invoke = async (cmd,args) => {
        if (cmd === "agent_sessions") return sessions;
        if (cmd === "agent_session_load") return {meta:sessions.find(s=>s.id===args.id),events:args.id==="two"?events:[]};
        if (cmd === "agent_tools_list") return [{name:"workspace_test", description:"Run tests",category:"Workspace",enabled:true}];
        if (cmd === "agent_search_messages") {
          if (args.terms[0] === "stale") await new Promise(resolve=>setTimeout(resolve,750));
          return {rows:events.map((e,index)=>({...sessions[1],snippet:e.text,index,ts:e.ts,role:e.type}))
            .filter(hit=>args.terms[0]==="stale" || args.terms.every(t=>hit.snippet.toLowerCase().includes(t))),more:false};
        }
        return invoke.call(b,cmd,args);
      };
    });
    await page.goto("http://127.0.0.1:"+server.httpServer.address().port+"/");
    await page.waitForFunction(()=>window.__xferTabs && window.receive && window.__agMeta?.length);
    await page.evaluate(()=>window.receive({payload:{text:"UART #7 日志 [a+b] 测试",ts_ms:Date.now()}}));
    await page.waitForSelector("#rx .rxline");
    // Issue #15: test actual pointer hit targets, not just computed z-index.
    for (const menu of await page.locator(".tb-menu-btn:visible").all()) {
      await menu.click();
      await page.waitForSelector(".tb-menu-pop");
      const blocked = await page.locator(".tb-menu-pop").evaluate(pop => {
        const rect = pop.getBoundingClientRect();
        const errors = [];
        if (rect.right > innerWidth+1 || rect.bottom > innerHeight+1) errors.push("viewport");
        for (const btn of pop.querySelectorAll("button")) {
          btn.scrollIntoView({block:"nearest",inline:"nearest"});
          const r = btn.getBoundingClientRect();
          if (!btn.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))) errors.push(btn.textContent);
        }
        return errors;
      });
      assert.deepEqual(blocked,[]);
      await page.keyboard.press("Escape");
    }
    const input = page.locator("#global-search");
    const results = page.locator("#global-results");
    await page.keyboard.press("Control+Shift+F");
    await input.fill("日志");
    await page.waitForSelector('#global-results [data-kind="agent"]');
    for(const kind of ["settings","logs","agent"]) assert.ok(await results.locator('[data-kind="'+kind+'"]').count()>0);
    assert.equal(await results.locator("img").count(),0);
    if (process.env.KDOCK_SEARCH_SHOT) await page.screenshot({path:process.env.KDOCK_SEARCH_SHOT+"-"+lang+".png"});
    await input.fill("stale");
    await page.waitForTimeout(200);
    await input.fill("zznotfound");
    await page.waitForTimeout(850);
    assert.equal(await results.locator('[role="option"]').count(),0);
    await input.fill('"[a+b]" uart');
    await results.locator('[data-kind="agent"]').first().click();
    await page.waitForSelector('#ag-chat .agmsg.assistant[data-event-index="1"].found-setting');
    await page.click("#tb-search");
    await input.fill("uart 测试");
    await page.click('#search-modal [data-scope="logs"]');
    await results.locator('[data-kind="logs"]').first().click();
    await page.waitForSelector("#rx .rxline.found-setting");
    for (const [query, selector] of [["debounce","#netip-debounce"],["font size","#ui-font-scale"],
        ["workspace_test","#set-tool-list .row"],["全局指导","#sk-guid-body"],["Ctrl+Shift+F",'[data-action="app.search"]'],
        ["stdio","#mp-f-cmd"]]) {
      await page.click("#tb-search");
      await input.fill(query);
      await page.waitForSelector('#global-results [role="option"][data-kind="settings"]');
      await input.press("Enter");
      await page.waitForSelector(selector + ".found-setting, .found-setting " + selector);
      await page.click("#settings-close");
    }
    await page.click("#tb-search");
    await input.fill("third party copyright");
    await page.click('#global-results [data-kind="settings"]');
    await page.locator("#set-licenses summary").click();
    await page.waitForFunction(() => document.getElementById("set-licenses").dataset.loaded === "1");
    const credits = await page.locator("#set-license-text").textContent();
    for (const item of ["KDock contributors", "https://static.crates.io/crates/serialport/", "LibVEX", "Unicorn", "The Cytoscape Consortium"]) {
      assert.ok(credits.includes(item), "missing license or attribution: " + item);
    }
    await page.click("#settings-close");
    assert.deepEqual(errors,[]);
    console.log(lang, "menu hit tests, all sources, literal matching, stale requests, navigation passed");
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
