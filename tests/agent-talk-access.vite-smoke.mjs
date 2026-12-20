import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const server = await createServer({
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  logLevel: "error"
});
let browser;
try {
  await server.listen();
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
  browser = await chromium.launch({ headless: true, executablePath });
  for (const lang of ["zh", "en"]) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(6000);
    await page.route("**/fixture", route => route.fulfill({ contentType: "text/html", body: `
      <link rel="stylesheet" href="/src/agent-talk.css">
      <style>* {box-sizing:border-box}</style>
      <main id="talk-root" style="display:block;width:248px;height:690px">
        <div id="talk-coord"><select id="talk-reporter"></select>
          <details id="talk-scopes" open><summary>Scopes</summary><div id="talk-scope-list"></div></details>
        </div>
        <div id="talk-report-bar"><span id="talk-report-label"></span><button id="talk-report-ask"></button></div>
        <div id="talk-locks"><span id="talk-lock-title"></span><div id="talk-lock-list"></div></div>
      </main>` }));
    await page.goto(origin + "/fixture");
    await page.evaluate(async lang => {
      const {mountCoordination} = await import("/src/agent-talk-coordination.js");
      const state = window.state = {
        reporter:2, jobs:[{status:"queued",owner:3}], leases:[{owner:4, path:"a.txt"}],
        goal:{status:"running",team:[5]},
        members:[{kind:"host",id:1,name:"Host"},...["Lead","Busy","Writer","Goal","QA","Dev"].map((name,i)=>({
          id:i+2, name, kind:"agent", direct:true, access:i===4?"review":"focused"
        }))]
      };
      window.calls = [];
      const ui = mountCoordination({
        $: id => document.getElementById("talk-"+id),
        t: (zh,en) => lang==="zh"?zh:en, getState:()=>state,
        node(tag,cls,text) { const el=document.createElement(tag);el.className=cls;el.textContent=text;return el; },
        confirm: (body,title) => new Promise(resolve => {
          window.promptText = title+" "+body;
          window.respond = ok => { window.respond=null;resolve(ok); };
        }),
        async act(op,params) {
          window.calls.push({op,...params});
          if (window.reject) return false;
          const ids = params.targets?.map(m=>m.id) || [params.id];
          for(const m of state.members)if(ids.includes(m.id))m.access=params.access;
          ui.update();
          return true;
        }
      });
      window.refresh = () => ui.update();
      ui.update();
    },lang);
    const check = id => page.locator('#talk-scope-list input[value="'+id+'"]');
    const mode = page.locator("#talk-scope-mode");
    const apply = page.locator("#talk-scope-apply");
    for (const id of [2,3,4,5]) assert.ok(await check(id).isDisabled());
    assert.ok(await apply.isDisabled());
    await mode.selectOption("open");
    await check(6).check();
    await check(7).check();
    await apply.click();
    assert.match(await page.evaluate(()=>window.promptText),lang==="zh"?/开放讨论.*QA.*Dev.*退出只读审查/s:/Open discussion.*QA.*Dev.*read-only review/s);
    await page.evaluate(()=>window.respond(false));
    assert.deepEqual(await page.evaluate(()=>window.calls),[]);
    await apply.click();
    await page.evaluate(()=>{
      window.state.members.push({id:8,name:"Later",kind:"agent"});
      window.refresh();
      window.respond(true);
    });
    assert.deepEqual(await page.evaluate(()=>window.calls),[{op:"accessBatch",access:"open",targets:[
      {id:6,name:"QA",access:"review"},{id:7,name:"Dev",access:"focused"}
    ]}]);
    assert.equal(await check(8).isChecked(),false);
    assert.equal(await mode.inputValue(),"");
    await page.selectOption('#talk-scope-list select[data-member="8"]',"review");
    assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),{op:"access",id:8,access:"review"});
    await mode.selectOption("focused");
    await check(7).check();
    await apply.click();
    await page.evaluate(()=>{window.reject=true;window.respond(true);});
    assert.match(await page.innerText(".talk-scope-notice"),/未完成|not applied/);
    assert.equal(await page.inputValue('#talk-scope-list select[data-member="7"]'),"open");
    assert.ok(await page.locator("#talk-scopes").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(lang,"batch scopes, roster snapshot, busy rules, cancellation and single-member controls passed");
  }
} finally {
  await browser?.close();
  await server.close();
}
