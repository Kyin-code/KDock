import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { findMatches } from "../src/page-find-matches.js";
import { mockDesktop } from "./mock-desktop.mjs";
import { score, splitQuery } from "../src/search-content.js";

assert.deepEqual(splitQuery('UART "Wake UP" 复位'), ["uart","wake up","复位"]);
assert.ok(score({label:"UART"},["uart"]) > score({label:"UART device"},["uart"]));
assert.equal(score({label:"UART"},["uart","adb"]), -1);
assert.deepEqual(findMatches({lines:["项目 项目名"],query:"项目",word:true}).hits, [[0,0,2]]);
assert.deepEqual(findMatches({lines:["测试"],query:"(?=测)",regex:true}).hits, []);
assert.equal(findMatches({lines:["a".repeat(10001)],query:"a"}).truncated, true);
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
    // Use separate documents with the same targeted event interface as Tauri.
    function mockSearchWindow() {
      let callback;
      window.windowActions = [];
      window.__TAURI_INTERNALS__ = {
        metadata:{currentWindow:{label:"search"}},
        transformCallback(fn) { callback = fn; return 1; },
        async invoke(command, args) {
          if (command === "plugin:event|listen" && args.target.label === "search") {
            window.deliver = payload => callback({payload});
            return 1;
          }
          if (command === "plugin:event|emit_to" && args.target.label === "main") {
            window.opener.deliver(args.event, structuredClone(args.payload));
            return;
          }
          if (command.startsWith("plugin:window|") && args.label === "search") {
            window.windowActions.push(command.split("|")[1]);
            return;
          }
          throw new Error(command);
        },
      };
    }
    await page.context().route("**/search.html", async route => {
      const response = await route.fetch();
      const html = await response.text();
      await route.fulfill({response, body:html.replace("<head>", "<head><script>(" + mockSearchWindow + ")()</script>")});
    });
    await page.addInitScript(() => {
      const b = window.__TAURI_INTERNALS__, invoke = b.invoke;
      let child;
      const listeners = {};
      window.deliver = (name,payload) => b.runCallback(listeners[name], {payload});
      const sessions = [{id:"one",title:"Notes",ws:"default",task_summary:"Inspect sensor timings"},
        {id:"two",title:"UART debugger",ws:"default"},
        ...[3,4,5].map(id => ({id:String(id),title:"Test " + id,ws:"default"}))];
      const events = [{type:"user",text:"分析日志中的 uart 报警",ts:123456},
        {type:"assistant",text:"UART event · 日志 <img src=x> [a+b] 测试",ts:123457}];
      b.invoke = async (cmd,args) => {
        if (cmd === "plugin:event|listen" && args.target.label === "main") listeners[args.event] = args.handler;
        if (cmd === "plugin:event|emit_to" && args.target.label === "search") {
          if (args.payload.data?.error) window.failedSearches = (window.failedSearches || 0) + 1;
          child?.deliver(structuredClone(args.payload));
          return;
        }
        if (cmd === "toggle_global_search" || cmd === "close_global_search") {
          if (args?.focusOnly) return;
          if (child && !child.closed) {
            const closing = child;
            child = null;
            setTimeout(() => closing.close(), 60);
            window.deliver("finder:closed");
          } else if (cmd === "toggle_global_search") {
            child = window.open("/search.html","_blank","popup,width=740,height=540");
          }
          return;
        }
        if (cmd === "agent_workspaces") return [{id:"default",name:"默认工作区",path:""},{id:"lab",name:"Orbit Studio",path:"D:/Demo/BoardLab"},{id:"empty",name:"Orbit Empty",path:""}];
        if (cmd === "agent_sessions") return [...sessions,...Array.from({length:65},(_,i)=>({id:"orbit"+i,title:"Check "+i,ws:"lab",workspace:"D:/Demo/BoardLab"}))];
        if (cmd === "agent_session_load") return {meta:(await b.invoke("agent_sessions")).find(s=>s.id===args.id),events:args.id==="two"?events:[]};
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
    let search, input, results;
    const openSearch = async (trigger = () => page.keyboard.press("Control+Shift+F")) => {
      const popup = page.waitForEvent("popup");
      await trigger();
      search = await popup;
      search.setDefaultTimeout(7500);
      search.on("pageerror", e => { errors.push(e.message); console.error(e); });
      input = search.locator("#global-search");
      results = search.locator("#global-results");
      await search.waitForSelector("#global-search:focus");
      assert.equal(await page.locator("#search-modal, #global-search").count(),0);
      assert.equal(await search.locator("#settings-modal").count(),0);
    };
    const openPage = () => openSearch(() => page.keyboard.press("Control+f"));
    const count = value => search.waitForFunction(v => document.getElementById("pf-count").textContent === v, value);
    const closeSearch = () => Promise.all([search.waitForEvent("close"),search.keyboard.press("Escape")]);
    await page.evaluate(() => {
      const rx = document.getElementById("rx");
      rx.focus();
      const text = rx.querySelector(".rxtx").lastChild;
      const start = text.data.indexOf("UART");
      getSelection().setBaseAndExtent(text, start, text, start + 4);
    });
    await openPage();
    assert.equal(await input.inputValue(), "UART");
    await search.locator("#finder-drag").dblclick();
    await search.click("#win-max");
    await search.click("#win-min");
    assert.deepEqual(await search.evaluate(()=>window.windowActions),["start_dragging","toggle_maximize","toggle_maximize","minimize"]);
    assert.equal(await page.locator("#page-find").count(),0);
    await count("1 / 1");
    await page.evaluate(() => window.receive({payload:{text:"uart UART2 UART", ts_ms:Date.now()}}));
    await count("1 / 4");
    if (process.env.KDOCK_SEARCH_SHOT) await search.screenshot({path:process.env.KDOCK_SEARCH_SHOT+"-page-"+lang+".png"});
    assert.ok(await search.locator(".search-head").evaluate(bar => bar.scrollWidth <= bar.clientWidth));
    await search.keyboard.press("Shift+F3");
    await count("4 / 4");
    await search.keyboard.press("F3");
    await count("1 / 4");
    await search.keyboard.press("ArrowDown");
    await count("2 / 4");
    assert.equal(await page.evaluate(() => [...CSS.highlights.get("page-active")][0].toString()), "uart");
    await search.click("#pf-case");
    await count("1 / 3");
    await search.click("#pf-word");
    await count("1 / 2");
    await search.click("#pf-case");
    await count("1 / 3");
    await search.click("#pf-word");
    await input.fill("[a+b]");
    await count("1 / 1");
    await search.click("#pf-regex");
    await input.fill("[");
    await count(lang === "en" ? "Invalid regex" : "正则无效");
    await page.evaluate(()=>window.receive({payload:{text:"log update",ts_ms:Date.now()}}));
    await page.waitForTimeout(550);
    assert.equal(await page.evaluate(()=>window.failedSearches),1);
    await input.fill("uart[0-9]");
    await count("1 / 1");
    await search.click("#pf-regex");
    await closeSearch();
    assert.ok(await page.evaluate(() => document.activeElement.id === "rx" && !CSS.highlights.has("page-active") && !CSS.highlights.has("page-matches")));
    await openSearch();
    assert.ok(await results.locator("[role=option]").count() > 5);
    await search.setViewportSize({width:420,height:280});
    const typography = () => {
      const ui = document.querySelector("#ui-root");
      return [getComputedStyle(ui).fontFamily,getComputedStyle(ui).fontSize,getComputedStyle(ui).zoom];
    };
    assert.deepEqual(await search.evaluate(typography),await page.evaluate(typography));
    await search.keyboard.press("Control+f");
    await search.waitForSelector('#page-options:visible');
    await input.fill("UART");
    await count("1 / 4");
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-scale","2"));
    await search.waitForFunction(()=>getComputedStyle(document.getElementById("ui-root")).zoom === "2");
    assert.ok(await search.evaluate(()=>{
      const el = id => document.getElementById(id).getBoundingClientRect();
      return el("global-search").width > 70 && el("global-results").height > 40 && el("win-close").right <= innerWidth+1;
    }));
    if (process.env.KDOCK_SEARCH_SHOT) await search.screenshot({path:process.env.KDOCK_SEARCH_SHOT+"-small-"+lang+".png"});
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-scale","1"));
    await search.keyboard.press("Control+Shift+f");
    await search.waitForSelector('[data-mode="global"][aria-pressed="true"]');
    assert.equal(await input.inputValue(),"UART");
    assert.ok(await search.evaluate(() => document.body.scrollWidth <= innerWidth && document.body.scrollHeight <= innerHeight));
    await page.locator("#tx").fill("still interactive");
    assert.equal(await page.locator("#tx").inputValue(),"still interactive");
    await Promise.all([search.waitForEvent("close"), search.keyboard.press("Escape")]);
    await openSearch();
    await Promise.all([search.waitForEvent("close"), search.keyboard.press("Control+Shift+F")]);
    await openSearch();
    await Promise.all([search.waitForEvent("close"), page.keyboard.press("Control+Shift+F")]);
    await page.evaluate(() => localStorage.setItem("kdock_shortcuts", JSON.stringify({"app.search":"Ctrl+Shift+K"})));
    await openSearch(() => page.click("#tb-search"));
    await Promise.all([search.waitForEvent("close"), search.keyboard.press("Control+Shift+K")]);
    await page.evaluate(() => localStorage.removeItem("kdock_shortcuts"));
    await openSearch();
    await input.fill("日志");
    await search.waitForSelector('#global-results [data-kind="agent"]');
    for(const kind of ["settings","logs","agent"]) assert.ok(await results.locator('[data-kind="'+kind+'"]').count()>0);
    assert.equal(await results.locator("img").count(),0);
    assert.equal(await search.evaluate(() => document.documentElement.lang), lang === "en" ? "en" : "zh-CN");
    await search.keyboard.press("ArrowDown");
    assert.equal(await input.getAttribute("aria-activedescendant"), await results.locator('[role="option"]').nth(1).getAttribute("id"));
    if (process.env.KDOCK_SEARCH_SHOT) await search.screenshot({path:process.env.KDOCK_SEARCH_SHOT+"-"+lang+".png"});
    assert.equal(await page.locator("#ag-nav-tree .sess").count(), 5);
    assert.equal(await page.locator("#ag-nav-tree input").count(), 0);
    await input.fill("rBiT");
    await results.locator('[data-kind="agent"]').first().waitFor();
    if (process.env.KDOCK_SEARCH_SHOT) await search.screenshot({path:process.env.KDOCK_SEARCH_SHOT+"-projects-"+lang+".png"});
    await results.locator('[data-kind="agent"]').filter({hasText:"Orbit Empty"}).waitFor();
    assert.equal(await results.locator('[data-kind="agent"] .search-copy small').count(),60);
    await results.locator('[data-kind="agent"]:has(.search-copy):not(:has(small))').click();
    await search.waitForSelector('[data-scope="agent"][aria-pressed="true"]');
    await results.locator('[data-kind="agent"]').filter({hasText:"Check 64"}).waitFor();
    assert.equal(await results.locator('[data-kind="agent"] .search-copy small').count(),67);
    await input.fill("ardlab 64");
    await results.locator('[data-kind="agent"]').filter({hasText:"Check 64"}).waitFor();
    await input.fill("sensor timings");
    await results.locator('[data-kind="agent"]').filter({hasText:"Inspect sensor timings"}).waitFor();
    assert.match(await results.innerText(), /Notes/);
    await search.click('[data-scope="all"]');
    await input.fill("stale");
    await page.waitForTimeout(200);
    await input.fill("zznotfound");
    await page.waitForTimeout(850);
    assert.equal(await results.locator('[role="option"]').count(),0);
    await input.fill('"[a+b]" uart');
    await results.locator('[data-kind="agent"]').first().click();
    await page.waitForSelector('#ag-chat .agmsg.assistant[data-event-index="1"].found-setting');
    await openPage();
    await input.fill("uart");
    await count("1 / 3");
    await search.click('[data-mode="global"]');
    await search.waitForSelector('[data-mode="global"][aria-pressed="true"]');
    assert.equal(await input.inputValue(), "uart");
    await input.fill("uart 测试");
    await search.click('[data-scope="logs"]');
    await results.locator('[data-kind="logs"]').first().click();
    await page.waitForSelector("#rx .rxline.found-setting");
    await openSearch();
    await input.fill("ardlab");
    await results.locator('[data-kind="agent"]').filter({hasText:"Orbit Studio"}).first().click();
    await page.waitForSelector('.wsrow.open.found-setting[data-ws="lab"]');
    await openPage();
    await input.fill("Check 64");
    await count("1 / 1");
    await results.locator('[data-kind="agent"]').filter({hasText:"Check 64"}).click();
    await page.waitForSelector('.sess.active[data-session="orbit64"]');
    await page.click('[data-tab="link"]');
    for (const [query, selector] of [["debounce","#netip-debounce"],["font size","#ui-font-scale"],
        ["workspace_test","#set-tool-list .row"],["全局指导","#sk-guid-body"],["Ctrl+Shift+F",'[data-action="app.search"]'],
        ["stdio","#mp-f-cmd"]]) {
      await openSearch(() => page.click("#tb-search"));
      await input.fill(query);
      await search.waitForSelector('#global-results [role="option"][data-kind="settings"] .search-copy');
      await input.press("Enter");
      await page.waitForSelector(selector + ".found-setting, .found-setting " + selector);
      await page.click("#settings-close");
    }
    await openSearch(() => page.click("#tb-search"));
    await input.fill("third party copyright");
    await search.click('#global-results [data-kind="settings"] .search-copy');
    await page.locator("#set-licenses summary").click();
    await page.waitForFunction(() => document.getElementById("set-licenses").dataset.loaded === "1");
    const credits = await page.locator("#set-license-text").textContent();
    for (const item of ["KDock contributors", "https://static.crates.io/crates/serialport/", "LibVEX", "Unicorn", "The Cytoscape Consortium"]) {
      assert.ok(credits.includes(item), "missing license or attribution: " + item);
    }
    await page.click("#settings-close");
    // Ctrl+F must reach KDock, even when the terminal owns regular keystrokes.
    await page.evaluate(async () => {
      const mode = document.getElementById("ascii-mode");
      mode.checked = true;
      await mode.onchange({target:mode});
      document.getElementById("rx").focus();
    });
    await openPage();
    await input.fill("uart");
    await count("1 / 4");
    await page.keyboard.press("Control+Alt+3");
    await closeSearch();
    await page.evaluate(() => {
      const p = document.createElement("p");
      p.innerHTML = "boot <strong>sequence</strong> complete<span hidden>boot sequence</span>";
      document.getElementById("ag-chat").append(p);
    });
    await openPage();
    await input.fill("boot sequence");
    await count("1 / 1");
    assert.equal(await page.evaluate(() => [...CSS.highlights.get("page-active")][0].toString()), "boot sequence");
    await Promise.all([search.waitForEvent("close"),input.press("Enter")]);
    assert.ok(await page.evaluate(()=>CSS.highlights.has("kdock-match")));
    await page.keyboard.press("Control+,");
    await page.keyboard.press("Control+f");
    await page.waitForSelector("#settings-search:focus");
    await page.click("#settings-close");
    await page.evaluate(() => document.querySelector('[data-tab="batch"]').click());
    await page.waitForFunction(() => document.getElementById("bt-in").__bound);
    await page.fill("#bt-in", "Hello world");
    await page.locator("#bt-in").evaluate(el => el.setSelectionRange(0, 5));
    await openPage();
    assert.equal(await input.inputValue(), "Hello");
    await count("1 / 1");
    await page.fill("#bt-in","Hello ".repeat(75));
    await count("1 / 75");
    await search.click("#pf-more");
    await count("61 / 75");
    assert.equal(await results.locator("[role=option]").count(),15);
    await search.keyboard.press("PageUp");
    await count("1 / 75");
    await Promise.all([search.waitForEvent("close"),search.click("#win-close")]);
    await openSearch();
    await Promise.all([search.waitForEvent("close"), search.keyboard.press("Escape")]);
    assert.deepEqual(errors,[]);
    console.log(lang, "page find, terminal, batch, menu hit tests, all sources, literal matching, stale requests, navigation passed");
    await page.close();
  }
  // CSS zoom and Windows display scale must not be applied twice to drag distances.
  const ui = await browser.newPage({viewport:{width:1440,height:900},deviceScaleFactor:1.5,reducedMotion:"reduce"});
  await mockDesktop(ui, {mode:"light"}, "en");
  await ui.addInitScript(() => localStorage.setItem("kdock_ui_zoom","1.25"));
  await ui.goto("http://127.0.0.1:"+server.httpServer.address().port+"/");
  await ui.waitForFunction(() => window.__xferTabs);
  const tx = ui.locator(".txpane");
  const initial = await tx.evaluate(e => e.offsetHeight);
  const grip = await ui.locator("#rx-grip").boundingBox();
  const x = grip.x + grip.width/2, y = grip.y + grip.height/2;
  await ui.mouse.move(x,y);
  await ui.mouse.down();
  await ui.mouse.move(x,y-100,{steps:4});
  await ui.mouse.up();
  const saved = await ui.evaluate(() => Number(localStorage.getItem("kdock_inpane_h")));
  assert.ok(Math.abs(saved-initial-80)<=1);
  await ui.setViewportSize({width:900,height:600});
  await ui.evaluate(() => {
    for (const [id,value] of [["ui-font-scale","xlarge"],["ui-zoom","1.6"]]) {
      const control = document.getElementById(id);
      control.value = value;
      control.dispatchEvent(new Event("change"));
    }
  });
  assert.equal(await ui.locator("#page-find").count(),0);
  await ui.waitForFunction(() => document.querySelector("#ui-root").clientHeight === 300);
  assert.match(await ui.locator("#ui-scale-hint").textContent(),/150%.*200%.*80%/);
  assert.ok(await ui.evaluate(() => {
    const rect = s => document.querySelector(s).getBoundingClientRect();
    return rect("#send").bottom <= rect(".work").bottom+1 &&
      rect("#baud").right <= rect("#open").left+1 && document.querySelector("#rx").clientHeight >= 44;
  }));
  await ui.keyboard.press("Escape");
  await ui.setViewportSize({width:2560,height:1440});
  await ui.waitForFunction(h => Math.abs(document.querySelector(".txpane").offsetHeight-h) <= 1, saved);
  await ui.close();
} finally {
  await browser?.close();
  await server.close();
}
