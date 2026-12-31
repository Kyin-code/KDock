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
    let timers=[],shell=null;
    window.calls = [];
    bridge.invoke = async (cmd,args) => {
      if (cmd === "plugin:event|listen") events[args.event] = callbacks.get(args.handler);
      if (cmd === "agent_schedule_list") return timers;
      if (cmd === "agent_schedule_add") {
        if(args.kind!=="resume" || args.sessionId!=="demo0" || args.delayMs!==60000) throw Error("timer args");
        timers=[{id:"one",kind:args.kind,session:args.sessionId,prompt:args.prompt,next_at_ms:Date.now()+args.delayMs}];
        return {task:timers[0]};
      }
      if (cmd === "agent_schedule_cancel") {timers=timers.filter(t=>t.id!==args.id);return {ok:true};}
      if (cmd === "inspector_shell") {
        if(args.op==="open") shell={id:51,alive:true,cursor:4,agent:false,data:btoa("test")};
        if(args.op==="close")shell=null;
        if(args.op==="input")window.calls.push([cmd,args]);
        return shell && {...shell,data:args.args.cursor ? "" : shell.data};
      }
      if (cmd === "inspector_file" && args.path==="signal.svg") return new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="25" height="12"><rect width="25" height="12"/></svg>');
      if (cmd === "inspector_file") return new TextEncoder().encode(args.path==="readme.md"?"# Demo title\nhello":"id,text\n1,\"a,b\"");
      if (cmd === "inspector_serial") return "Link "+args.slotId+" RX";
      if (cmd === "inspector_wave") {
        const {channel,start=0,count=24000}=args.args;
        return {capture:43,channel,start,count,total:24000,span_s:0.024,min_v:-1,min_at:160,max_v:3,max_at:7755,
          rms_v:1.25,vpp:4,mean_v:0.42,estimated_hz:500,envelope_v:[[0,0],[-1,3],[1,1]]};
      }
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
      if (cmd === "kb_inspect") return JSON.stringify({html:"<h1>hello</h1>",text:window.inspectorText??"hello"});
      return invoke(cmd,args);
    };
  });
  try {
    await page.goto(url);
    await page.waitForSelector("#ag-pin[aria-label]",{state:"attached"});
    const show = tab => page.locator('.navitem[data-tab="'+tab+'"]').evaluate(el=>el.click());
    const choose = async view => {
      const existing = page.locator('#ag-split-tabs [data-agp="' + view + '"]');
      if (await existing.count() > 0) return existing.click();
      await page.click("#ag-split-add");
      await page.waitForSelector("#ag-split-picker:not([hidden])");
      await page.click('#ag-split-picker [data-pick-view="' + view + '"]');
    };
    const openWsMenu = async () => {
      if (await page.locator('#ag-ws-menu').isHidden()) await page.click('#ag-ws-more');
    };
    const active = () => page.evaluate(() => {
      return document.querySelector("#ag-split-tabs .ag-split-tab.active")?.dataset.agp;
    });
    const emit = (name,payload) => page.evaluate(([name,payload])=>window.emitInspector("agent://"+name,{session:"demo0", ...payload}),[name,payload]);
    const checkChrome = async () => {
      if (await page.isVisible("#kb-bar-expand")) await page.click("#kb-bar-expand");
      await page.waitForSelector("#kb-url:visible");
      const result = await page.evaluate(() => {
        const editor = document.querySelector("#kb-address-editor").getBoundingClientRect();
        const urlRect = document.querySelector("#kb-url").getBoundingClientRect();
        return [
          urlRect.left >= editor.left && urlRect.right <= editor.right + 1,
          getComputedStyle(document.getElementById("kb-url")).boxShadow,
        ];
      });
      assert.deepEqual(result, [true, "none"]);
    };
    await show("agent");
    assert.equal(await active(),"skills");
    const inspect = args=>page.evaluate(a=>window.__agHost.inspector_open(a,{session:"demo0"}),args);
    await inspect({view:"preview",path:"readme.md"});
    await page.waitForSelector("#dock-preview .agmd-h");
    await inspect({view:"preview",path:"values.csv"});
    await page.waitForSelector("#dock-preview td");
    assert.equal(await page.locator("#dock-preview td").last().textContent(),"a,b");
    assert.equal(await page.locator("#dock-files>div").count(),2);
    await page.click("#dock-files .active button:last-child");
    await page.waitForSelector("#dock-preview .agmd-h");
    await inspect({view:"preview",path:"signal.svg"});
    await page.waitForFunction(()=>document.querySelector("#dock-preview img")?.naturalWidth===25);
    await inspect({view:"serial",slot_id:3});
    await page.waitForFunction(()=>document.querySelector("#dock-log").textContent==="Link 3 RX");
    await emit("tool_result",{id:"w",name:"wave_inspect",ok:true,text:JSON.stringify({channel:2,capture:43,start:0,count:24000})});
    await page.waitForSelector("#dock-signal canvas");
    assert.equal(await page.inputValue("#dock-ch"),"2");
    await page.click("#dock-signal dd button");
    await page.waitForFunction(()=>document.querySelector("#dock-signal").textContent.includes((3000).toLocaleString()));
    await choose("terminal");
    await openWsMenu();
    await page.click("#dock-timer");
    await page.fill("#dock-delay","60");
    await page.fill("#dock-prompt","Check command status");
    await page.click("#dock-wait button");
    await page.waitForSelector("#dock-wake");
    assert.equal(await page.textContent("#dock-task"),"Check command status");
    await page.locator("#ag-nav-tree .sess").filter({hasText:"Demo B"}).click();
    await page.waitForSelector('#ag-split-tabs [data-agp="skills"].active');
    assert.ok(await page.locator("#dock-wake").isHidden());
    await page.locator("#ag-nav-tree .sess").filter({hasText:"Demo A"}).click();
    await page.waitForSelector("#dock-wake");
    await page.click("#dock-cancel");
    await page.waitForSelector("#dock-wake",{state:"hidden"});
    await openWsMenu();
    await page.click("#dock-shell");
    await page.waitForSelector("#dock-pty .xterm");
    await page.waitForTimeout(240);
    await page.locator("#dock-pty .xterm-helper-textarea").press("a");
    await page.waitForFunction(()=>window.calls.some(([name,p])=>name==="inspector_shell" && p.args.data==="a"));
    await page.click("#ag-term-stop");
    await page.waitForSelector("#ag-term-cmd");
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
    await openWsMenu();
    await page.click('[data-browser-mode="source"]');
    await page.waitForFunction(()=>document.querySelector("#ag-br-body").textContent==="<h1>hello</h1>");
    assert.equal(await page.locator("#ag-br-body h1").count(),0);
    await openWsMenu();
    await page.click('[data-browser-mode="text"]');
    await page.waitForFunction(()=>document.querySelector("#ag-br-body").textContent==="hello");
    const br=page.locator('[data-agpane="browser"]');
    await br.locator('[data-review="capture"]').click();
    await page.evaluate(()=>{window.inspectorText="<em>updated</em>";});
    await br.locator('[data-review="compare"]').click();
    await br.locator(".kd-review .add").waitFor();
    assert.equal(await br.locator(".kd-review em").count(),0);
    assert.match(await br.locator(".kd-review").textContent(),/updated/);
    await br.locator('[data-review="compare"]').click();
    await br.locator('[data-review="discard"]').click();
    assert.equal(await br.locator('[data-review="compare"]').isDisabled(),true);
    await openWsMenu();
    await page.click('[data-browser-mode="web"]');
    await openWsMenu();
    await page.click("#ag-br-show");
    await page.waitForFunction(()=>window.calls.some(([name,p])=>name==="kb_show" && p.w>600));
    assert.equal(await page.locator("#kb-host").count(),1);
    assert.match(await page.inputValue("#kb-url"),/example\.com/);
    await show("agent");
    assert.equal(await page.locator("#ag-browser-slot #kb-url").count(),1);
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
    assert.equal(await page.locator("#ag-git-files .add").count(),1);
    assert.equal(await page.locator("#ag-git-files .del").count(),1);
    assert.equal(await page.locator("#ag-git-files .kdr-meta").count(),2);
    await page.focus("#ag-git-files .kd-review");
    await page.keyboard.press("F7");
    assert.equal(await page.locator("#ag-git-files .kdr-current").count(),1);
    assert.equal(await active(),"git");
    assert.match(await page.locator("#ag-git-files").textContent(),/\+work/);
    await emit("tool_result",{id:"staged",name:"workspace_diff",args:{staged:true},ok:true,text:"diff"});
    await openWsMenu();
    assert.equal(await page.inputValue("#ag-git-mode"),"index");
    await page.selectOption("#ag-git-mode","work");
    await page.selectOption("#ag-git-mode","index");
    await page.keyboard.press("Escape");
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
    await page.waitForSelector('#ag-split-tabs [data-agp="skills"].active');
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
    assert.equal(await page.locator("#kb-tabs-drawer").isVisible(), false, "V5 REQ-12: single page hides #kb-tabs-drawer");
    await checkChrome();
    await page.setViewportSize({width:900,height:600});
    await show("agent");
    if (await page.locator(".agentpane").isHidden()) await page.click("#tb-params");
    await choose("browser");
    await checkChrome();
    for (const view of ["monitor","terminal","preview","editor","git"]) {
      await choose(view);
      const sizes=await page.locator(".agentpane").evaluate(p=>[p,p.querySelector(".ag-split-bar"),p.querySelector(".agppane:not([hidden])")].filter(Boolean).map(el=>el.scrollWidth-el.clientWidth));
      assert.ok(sizes.every(n=>n<=1), view+" overflow at 900x600: "+sizes);
    }
    // #30 narrow-width guard: zero nested buttons, zero close-button squeeze/overlap at 292/293/294px.
    await page.setViewportSize({width:1440,height:900});
    if (await page.locator(".agentpane").isHidden()) await page.click("#tb-params");
    for (const pw of [292, 293, 294]) {
      await page.evaluate(w => document.documentElement.style.setProperty("--param-w", w + "px"), pw);
      await page.waitForTimeout(40);
      const narrowCheck = await page.evaluate(() => {
        const pane = document.querySelector(".agentpane");
        const nested = pane.querySelectorAll("button button, button [role='button']").length;
        const overflow = [pane, pane.querySelector(".ag-split-bar"), pane.querySelector(".agppane:not([hidden])")]
          .filter(Boolean).map(el => el.scrollWidth - el.clientWidth);
        const overlaps = [];
        for (const wrap of pane.querySelectorAll(".ag-split-tabwrap:not([hidden])")) {
          const clEl = wrap.querySelector(".agptab-close");
          if (!clEl) continue;
          const wr = wrap.getBoundingClientRect();
          const sp = wrap.querySelector(".ag-split-tab > span")?.getBoundingClientRect();
          const cl = clEl.getBoundingClientRect();
          if (!sp || !cl || cl.right > wr.right + 1 || cl.left < wr.left - 1 || cl.left < sp.right - 1) {
            overlaps.push({ wrap: wrap.dataset.agpWrap, wr, sp, cl });
          }
        }
        return { nested, overflow, overlaps };
      });
      assert.equal(narrowCheck.nested, 0, `nested interactive buttons at ${pw}px`);
      assert.ok(narrowCheck.overflow.every(n => n <= 1), `overflow at ${pw}px: ${JSON.stringify(narrowCheck.overflow)}`);
      assert.deepEqual(narrowCheck.overlaps, [], `close button overlap/squeeze at ${pw}px`);
    }
    await page.evaluate(() => document.documentElement.style.removeProperty("--param-w"));
    assert.deepEqual(errors,[]);
  } finally {
    await page.close();
  }
}
