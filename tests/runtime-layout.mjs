import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mockDesktop } from "./mock-desktop.mjs";

export async function testRuntimeLayout(browser, url) {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/runtime-graph.small.json",import.meta.url),"utf8"));
  const page=await browser.newPage({viewport:{width:1366,height:768},reducedMotion:"reduce"});
  page.setDefaultTimeout(7000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await mockDesktop(page);
  await page.addInitScript(data=>{
    const api=window.__TAURI_INTERNALS__, invoke=api.invoke;
    api.invoke=async (name,args)=>{
      if(name==="runtime_analyzer_status")return {installed:true,version:"demo"};
      if(name==="runtime_analyze")return data;
      if(name==="plugin:dialog|open")return window.file || "C:/Demo/board.elf";
      return invoke(name,args);
    };
  },fixture);
  const open=async()=>{
    await page.goto(url);
    await page.waitForFunction(()=>window.__xferTabs);
    await page.locator('.navitem[data-tab="runtime"]').evaluate(el=>el.click());
    await page.waitForFunction(()=>window.rtInit && document.querySelector("#rt-file").onclick);
    await page.click("#rt-file");
    await page.waitForSelector("#rt-nodes .rtfn");
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(180);
  };
  const size=(sel,axis="offsetHeight")=>page.locator(sel).evaluate((el,k)=>el[k],axis);
  const drag=async (sel,x,y)=>{
    const b=await page.locator(sel).boundingBox();
    assert.ok(b,sel);
    const cx=b.x+b.width/2, cy=b.y+b.height/2;
    await page.mouse.move(cx,cy);
    await page.mouse.down();
    await page.mouse.move(cx+x,cy+y,{steps:8});
    await page.mouse.up();
    await page.waitForTimeout(110);
  };
  const log=()=>size("#rt-logbox");
  const check=async()=>{
    const metrics=await page.evaluate(()=>{
      const node=s=>document.querySelector(s);
      const mid=s=>{const r=node(s).getBoundingClientRect();return r.y+r.height/2;};
      const logStyle=getComputedStyle(node("#rt-log"));
      return [Math.abs(mid("#rt-log-clear")-mid("#rt-log-toggle"))<=1,
        parseFloat(logStyle.fontSize)>=12,logStyle.fontFamily.includes("monospace"),
        node("#rt-canvas").clientHeight>=100,
        node(".rt-inspector").scrollWidth<=node(".rt-inspector").clientWidth+1,
        node(".rtwork").scrollWidth<=node(".rtwork").clientWidth+1,
        !node(".rt-inspector").innerText.includes("?")];
    });
    assert.ok(metrics.every(Boolean),"Runtime layout checks: "+metrics);
  };
  try {
    await open();
    await check();
    assert.ok(await page.locator("#rt-bin-box").isHidden());
    const initial=await log();
    assert.ok(initial>=82 && initial<148);
    await drag("#rt-log-grip",0,-53);
    const saved=await log();
    assert.ok(Math.abs(saved-initial-53)<=2);
    await open();
    assert.equal(await log(),saved);
    await page.click("#rt-log-toggle");
    assert.ok(await page.locator("#rt-log").isHidden());
    await page.click("#rt-log-toggle");
    assert.equal(await log(),saved);
    await page.dblclick("#rt-log-grip");
    assert.equal(await log(),initial);
    await page.locator("#rt-log-grip").press("ArrowUp");
    assert.equal(await log(),initial+10);
    await page.locator("#rt-log-grip").press("End");
    await check();
    await page.dblclick("#rt-log-grip");
    await page.click("#rt-log-clear");
    assert.equal(await page.locator("#rt-log .l").count(),0);
    assert.ok(await page.locator("#rt-log-clear").isDisabled());
    await page.locator("#rt-nodes .rtfn").first().click();
    await page.waitForSelector("#rt-fn-card .rtdet-row");
    await check();
    const right=await size(".params","offsetWidth");
    await drag("#gutter-r",-42,0);
    assert.equal(await size(".params","offsetWidth"),right+42);
    await page.keyboard.press("F1");
    await page.waitForSelector("#help-modal:not([hidden])");
    await page.keyboard.press("Escape");
    await page.evaluate(()=>{window.file="C:/Demo/board.bin";});
    await page.click("#rt-pick-side");
    await page.waitForSelector("#rt-bin-base");
    await page.waitForSelector("#rt-run:enabled");
    await page.setViewportSize({width:900,height:600});
    await page.waitForSelector("#rt-params-grip");
    await page.waitForTimeout(140);
    const bottom=await size(".params");
    await drag("#rt-params-grip",0,-38);
    assert.ok(Math.abs(await size(".params")-bottom-38)<=2);
    await check();
    await page.dblclick("#rt-params-grip");
    assert.equal(await size(".params"),bottom);
    await page.setViewportSize({width:1920,height:1080});
    await open();
    await page.locator("#ui-zoom").evaluate(el=>{
      el.value="1.25";
      el.dispatchEvent(new Event("change"));
    });
    await page.waitForTimeout(280);
    const scale=await page.locator(".rtwork").evaluate(el=>el.getBoundingClientRect().height/el.offsetHeight);
    assert.ok(Math.abs(scale-1.25)<.02);
    const before=await log();
    await drag("#rt-log-grip",0,-50);
    assert.ok(Math.abs(await log()-before-40)<=2);
    await check();
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}
