import assert from "node:assert/strict";
import { mockDesktop } from "./mock-desktop.mjs";

// Exercise the actual app shell and the desktop command boundary, without user sessions.
export async function testInspector(browser, url) {
  const page = await browser.newPage({viewport:{width:1440,height:900}, reducedMotion:"reduce"});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await mockDesktop(page,{mode:"light"});
  await page.addInitScript(() => {
    const bridge = window.__TAURI_INTERNALS__, callbacks = new Map(), events = {};
    const {invoke,transformCallback} = bridge;
    bridge.transformCallback = fn => {
      const id = transformCallback(fn);
      callbacks.set(id,fn);
      return id;
    };
    window.emitInspector = (event,payload) => events[event]({event,payload});
    const sessions = ["Demo A","Demo B"].map((title,i)=>({id:"demo"+i, title, ws:"default", workspace:"C:/Demo"}));
    const urls = {};
    window.calls = [];
    bridge.invoke = async (cmd,args) => {
      if (cmd === "plugin:event|listen") events[args.event] = callbacks.get(args.handler);
      if (cmd === "agent_sessions") return sessions;
      if (cmd === "agent_session_load") return {meta:sessions.find(s=>s.id===args.id),events:args.id === "demo1" ? [
        {type:"user",text:"Example",ts:1},
        {type:"assistant",text:"```js\nconsole.log(42)\n```",ts:2},
      ] : []};
      if (cmd === "workspace_git") return {repo:true,branch:"main",dirty:1};
      if (cmd === "inspector_diff") return {repo:true,patch:"diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+"+(args.staged?"index":"work")+"\n",untracked:args.staged?[]:["demo.txt"]};
      if (cmd === "inspector_run" && args.command === "wait") {
        return new Promise(resolve=>{ window.stopRun = id => {
          if (id === args.sessionId) resolve({code:1,stderr:"stopped"});
        }; });
      }
      if (cmd === "inspector_stop") return window.stopRun(args.sessionId);
      if (cmd === "inspector_run") return {code:0,stdout:"ran "+args.command};
      if (cmd.startsWith("kb_")) window.calls.push([cmd,args]);
      if (cmd === "kb_open") urls[args.kind] = args.url;
      if (cmd === "kb_current_url") return urls[args.kind] || "";
      if (cmd === "kb_inspect") return JSON.stringify({html:"<h1>hello</h1>",text:"hello"});
      return invoke(cmd,args);
    };
  });
  try {
    await page.goto(url);
    await page.waitForSelector("#ag-pin[aria-label]",{state:"attached"});
    const show = tab => page.locator('.navitem[data-tab="'+tab+'"]').evaluate(el=>el.click());
    const choose = view => page.click('[data-agp="'+view+'"]');
    const active = () => page.locator(".agptab.active").getAttribute("data-agp");
    const emit = (name,payload) => page.evaluate(([name,payload])=>window.emitInspector("agent://"+name,{session:"demo0", ...payload}),[name,payload]);
    const checkChrome = async () => {
      await page.click(".kbtabnew");
      await page.waitForSelector("#kb-url:focus");
      await page.waitForTimeout(200);
      const result = await page.evaluate(()=>{
        const rect = s=>document.querySelector(s).getBoundingClientRect();
        const tab = rect(".kbtab.active"), editor=rect("#kb-address-editor");
        return [Math.abs(tab.left-editor.left)<=1, Math.abs(tab.right-editor.right)<=1,
          getComputedStyle(document.getElementById("kb-url")).boxShadow];
      });
      assert.deepEqual(result,[true,true,"none"]);
    };
    await show("agent");
    assert.equal(await active(),"skills");
    await choose("browser");
    await checkChrome();
    await page.fill("#kb-url","example.com");
    await page.press("#kb-url","Enter");
    await page.waitForFunction(()=>window.calls.some(([name,p])=>name==="kb_show" && p.w<400));
    await page.evaluate(()=>{ window.calls.length=0; });
    await page.click("#tb-params");
    await page.waitForFunction(()=>window.calls.some(([name])=>name==="kb_hide_all"));
    await page.evaluate(()=>{ window.calls.length=0; });
    await page.click("#tb-params");
    await page.waitForFunction(()=>window.calls.some(([name])=>name==="kb_show"));
    await page.click('[data-browser-mode="source"]');
    await page.waitForFunction(()=>document.querySelector("#ag-br-body").textContent==="<h1>hello</h1>");
    assert.equal(await page.locator("#ag-br-body h1").count(),0);
    await page.click('[data-browser-mode="text"]');
    await page.waitForFunction(()=>document.querySelector("#ag-br-body").textContent==="hello");
    await page.click('[data-browser-mode="web"]');
    await page.click("#ag-br-show");
    await page.waitForFunction(()=>window.calls.some(([name,p])=>name==="kb_show" && p.w>600));
    assert.equal(await page.locator("#kb-host").count(),1);
    assert.equal(await page.locator("#kb-location-text").textContent(),"example.com");
    await page.click(".kbtabnew");
    assert.equal(await page.locator(".kbtab").count(),2);
    await show("agent");
    assert.equal(await page.locator("#ag-browser-slot .kbtab").count(),2);
    await page.locator(".kbtab.active .kbtabclose").click();
    await page.waitForFunction(()=>document.querySelectorAll(".kbtab").length===1);
    await choose("skills");
    await emit("tool_call",{id:"c1",name:"local_run",args:{cmd:"echo test"}});
    await emit("terminal",{});
    assert.equal(await active(),"terminal");
    await emit("tool_result",{id:"c1",name:"local_run",ok:true,text:"from agent"});
    await page.fill("#ag-term-cmd","echo hello");
    await page.press("#ag-term-cmd","Enter");
    await page.waitForFunction(()=>document.querySelector("#ag-term-log").textContent.includes("ran echo hello"));
    await page.fill("#ag-term-cmd","wait");
    await page.press("#ag-term-cmd","Enter");
    await page.waitForSelector('.sess[data-session="demo0"][data-state="terminal"]');
    await page.click("#ag-term-stop");
    await page.waitForFunction(()=>document.querySelector("#ag-term-log").textContent.includes("stopped"));
    assert.equal(await page.locator(".sess[data-state=terminal]").count(),0);
    await emit("tool_result",{id:"c2",name:"workspace_edit",ok:true,text:"edited"});
    await page.waitForSelector("#ag-git-files .add");
    assert.equal(await active(),"git");
    assert.match(await page.locator("#ag-git-files").textContent(),/\+work/);
    await page.selectOption("#ag-git-mode","index");
    await page.waitForFunction(()=>document.querySelector("#ag-git-files").textContent.includes("+index"));
    await page.click("#ag-pin");
    await emit("tool_call",{id:"c3",name:"browser_open",args:{}});
    assert.equal(await active(),"git");
    await page.click("#ag-pin");
    await page.evaluate(()=>window.__agHost.ui_show_text({title:"a.txt",text:"first"},{session:"demo0"}));
    assert.equal(await active(),"editor");
    await page.fill("#ag-tx-body","private draft");
    await page.evaluate(()=>window.__agHost.ui_show_text({title:"other",text:"second"},{session:"demo0"}));
    assert.equal(await page.inputValue("#ag-tx-body"),"private draft");
    assert.ok(await page.locator("#ag-tx-pending").isVisible());
    await emit("tool_result",{id:"c4",name:"workspace_diff",ok:true});
    assert.equal(await active(),"editor");
    await page.locator("#ag-nav-tree .sess").filter({hasText:"Demo B"}).click();
    await page.waitForSelector('[data-agp="skills"].active');
    await emit("terminal",{});
    await emit("tool_result",{id:"bg",name:"local_run",ok:true,text:"background output"});
    await emit("tool_result",{id:"bg2",name:"workspace_edit",ok:true,text:"changed"});
    assert.equal(await active(),"skills");
    await choose("terminal");
    assert.equal(await page.locator("#ag-term-log").textContent(),"");
    await choose("editor");
    assert.equal(await page.inputValue("#ag-tx-body"),"");
    await choose("skills");
    await page.locator("#ag-chat .agcode-edit").first().click();
    assert.equal(await active(),"editor");
    assert.match(await page.inputValue("#ag-tx-body"),/console.log/);
    await page.locator("#ag-nav-tree .sess").filter({hasText:"Demo A"}).click();
    await page.waitForFunction(()=>document.getElementById("ag-tx-body").value==="private draft");
    await show("kb");
    await page.locator(".kbtabclose").click();
    await checkChrome();
    await page.setViewportSize({width:900,height:600});
    await show("agent");
    if (await page.locator(".agentpane").isHidden()) await page.click("#tb-params");
    await choose("browser");
    await checkChrome();
    assert.deepEqual(errors,[]);
  } finally {
    await page.close();
  }
}
