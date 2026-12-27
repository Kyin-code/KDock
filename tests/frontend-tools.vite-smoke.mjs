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
    const endpoints=window.endpoints=[];
    let connected=false,room=null;
    window.commands=[];
    localStorage.setItem("kdock_lang","zh");
    bridge.invoke = async (cmd, args) => {
      if(cmd==="get_stats")return {connected,label:"Mock",tx_bytes:0,rx_bytes:0,log_lines:0};
      if(cmd==="open_transport"){endpoints.push(args.endpoint);connected=true;return "ok";}
      if(cmd==="close_transport"){connected=false;return "ok";}
      if(cmd==="write_data")throw "还没有连接（TCP Server 需要先等待客户端接入）";
      if(cmd==="file_digest")return {path:"test.csv",size:9,offset:0,length:9,crc32:"CBF43926",
        crc16Ccitt:"29B1",crc16Modbus:window.missing ? null : "4B37",md5:"m",sha1:"a",sha256:"b"};
      if(cmd==="ocr_clipboard_image"){
        const canvas=document.createElement("canvas");
        canvas.width=window.badImage?1:2;
        return {requestId:args.requestId,dataBase64:window.badImage?"aW52YWxpZA==":canvas.toDataURL().split(",")[1]};
      }
      if(cmd==="scope_cmd"){window.commands.push(args.cmd);return "50";}
      if(cmd==="scope_measure")return {items:{FREQ:1000,PDUT:50,NDUT:0.5}};
      if (cmd === "scope_open") return "RIGOL,DS1054Z,DEMO,00.04";
      if (cmd === "scope_info") {
        return {
          model: "DS1054Z", idn: "RIGOL,DS1054Z,DEMO,00.04",
          timebase: 0.001, sample_rate: 1e9,
          trigger: { source: "CHAN1", level: 0.5, sweep: "AUTO", status: "TD" },
          channels: [
            { n: 1, display: true, scale: 1, offset: 0, coupling: "DC", probe: 1 },
            { n: 2, display: false, scale: 2, offset: 0, coupling: "DC", probe: 10 },
          ],
        };
      }
      if(cmd==="agent_talk"){
        const r=args.request;
        if(r.op==="list")return {rooms:room?[room]:[],selected:room?.roomId};
        if(r.op==="create"){
          window.createCalls=(window.createCalls||0)+1;
          await new Promise(done=>setTimeout(done,80));
          if(r.topic==="empty")return null;
          if(r.topic==="bad")throw "storage";
          room={roomId:"r"+window.createCalls,topic:r.topic,members:[{name:r.name,id:1,kind:"host"}],
            revision:1,messages:[],last:0,errors:[],project:r.project,memory:"",memoryVersion:0};
        }
        return room;
      }
      return invoke.call(bridge,cmd,args);
    };
  });
  await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/");
  await page.waitForFunction(() => window.__xferTabs);
  const go = tab => page.locator('.navitem[data-tab="' + tab + '"]').evaluate(el => el.click());
  const click = id => page.locator("#"+id).evaluate(node=>node.click());
  const input = (id,val) => page.locator("#"+id).evaluate((node,value)=>{
    node.value=value; node.dispatchEvent(new Event("input",{bubbles:true}));
  },val);
  const has = (id,part) => page.waitForFunction(([id,part])=>document.getElementById(id)?.textContent.includes(part),[id,part]);
  await go("talk");
  await page.fill("#talk-name","Tester");
  for(const [topic,reason] of [["empty","不完整"],["bad","存储"]]){
    await page.fill("#talk-topic",topic);
    await page.click("#talk-create-submit");
    await has("talk-create-error",reason);
    assert.ok(await page.isVisible("#talk-create-error"));
    assert.equal(await page.inputValue("#talk-topic"),topic);
  }
  for(const [project,topic] of [["","first"],["D:/Demo","second"]]){
    await page.fill("#talk-topic",topic);
    await page.fill("#talk-project",project);
    await page.evaluate(()=>{
      const form=document.getElementById("talk-create");
      form.requestSubmit();form.requestSubmit();
    });
    await has("talk-heading",topic);
    assert.ok(!await page.isVisible("#talk-lobby"));
    const left=(await page.locator("#talk-pane").boundingBox()).x;
    await page.click("#talk-rooms-back");
    await page.waitForSelector("#talk-shelf");
    const shelf=await page.locator("#talk-shelf").boundingBox(),pane=await page.locator("#talk-pane").boundingBox();
    assert.ok(pane.x>left && pane.x>=shelf.x+shelf.width-1);
    if(!project)await page.click("#talk-new");
  }
  assert.equal(await page.evaluate(()=>window.createCalls),4);
  await go("batch");
  await page.waitForFunction(()=>document.getElementById("bt-in")?.__bound);
  const original="alpha\nbeta\n\nalpha";
  await input("bt-in",original);
  await click("bt-dedupe");
  await input("bt-find","alpha");
  await input("bt-replace","gamma");
  await click("bt-replace-all");
  assert.equal(await page.inputValue("#bt-out"),"gamma\nbeta");
  await click("bt-dedupe");
  assert.equal(await page.inputValue("#bt-out"),"gamma\nbeta\ngamma");
  assert.equal(await page.inputValue("#bt-in"),original);
  await click("bt-undo-replace");
  assert.equal(await page.inputValue("#bt-out"),"alpha\nbeta\nalpha");

  await go("datacalc");
  const calc = tab=>page.click('#dc-tabs [data-dc-tab="'+tab+'"]');
  await calc("float");
  for(const [value,match] of [["0x00000001",/次正规数.*1 − 127 = -126.*隐含位0/],["0x80000000",/-0 · 零/],["0x7FC00001",/NaN.*有效指数—/]]){
    await input("fl-bits",value);
    assert.match(await page.textContent("#fl-out"),match);
  }
  await input("fl-float","1e100");
  assert.match(await page.textContent("#fl-out"),/Infinity.*有效指数—.*float64.*正规数/);
  await calc("hash");
  await input("calc-file-path","test.csv");
  for(const key of ["crc16Ccitt","crc16Modbus"]) await page.click('#dc-algs [data-val="'+key+'"]');
  await click("calc-file-go");
  await has("calc-file-out","29B1");
  assert.match(await page.textContent("#calc-file-out"),/CBF43926.*29B1.*4B37/);
  await page.evaluate(()=>window.missing=true);
  await click("calc-file-go");
  await has("calc-file-out","缺少");
  await calc("rsa");
  await click("rsa-gen");
  await has("rsa-pair","使用公钥");
  await input("rsa-in","test");
  await click("rsa-enc");
  await has("rsa-out","使用公钥");
  await page.locator("#rsa-pair").getByText("使用公钥",{exact:true}).click();
  await click("rsa-enc");
  await page.waitForFunction(()=>document.querySelector("#rsa-out .v")?.textContent.length>100);
  assert.ok(await page.isVisible("#rsa-pair"));
  await click("rsa-key-clear");
  assert.equal(await page.textContent("#rsa-pair"),"");

  await go("ocr");
  await page.click("[data-ocr-paste]");
  await page.waitForSelector(".ocr-preview:not([hidden])");
  await page.fill(".ocr-text","keep");
  const url=await page.getAttribute(".ocr-preview","src");
  await page.evaluate(()=>window.badImage=true);
  await page.click("[data-ocr-paste]");
  await page.waitForFunction(()=>document.querySelector(".ocr-status").textContent.includes("PNG"));
  assert.equal(await page.inputValue(".ocr-text"),"keep");
  assert.equal(await page.getAttribute(".ocr-preview","src"),url);
  await page.evaluate(()=>{
    window.badImage=false;
    const data=new DataTransfer();
    data.items.add(new File(["invalid"],"broken.png",{type:"image/png"}));
    document.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,cancelable:true}));
  });
  await page.waitForFunction(src=>document.querySelector(".ocr-preview").src!==src,url);
  assert.equal(await page.inputValue(".ocr-text"),"");

  await go("scope");
  await page.waitForSelector(".sc-dock-bar");
  await page.fill("#sc-host","127.0.0.1");
  await page.click("#sc-open");
  await has("sc-meas-out","50.00 %");
  await has("sc-meas-out","0.50 %");
  const query=":MEASure:ITEM? FREQuency,CHANnel2";
  await input("sc-cmd",query);
  await click("sc-send");await click("sc-idn");
  assert.deepEqual(await page.evaluate(()=>window.commands.slice(-2)),[query,"*IDN?"]);

  await go("link");
  await page.click("#xfer-conn-btn");
  await page.selectOption("#mode","serial");
  await page.evaluate(()=>{
    const ports=document.getElementById("ports");
    ports.add(new Option("Mock","MOCK",true,true));
  });
  await click("open");
  await page.waitForFunction(()=>window.endpoints.length===1);
  await page.waitForSelector("#xfer-conn-modal",{state:"hidden"});
  await page.click("#xfer-conn-btn");
  await page.click("#close");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#xfer-reopen");
  await input("tx","mock");
  await click("send");
  await has("toast","串口未连接");
  assert.doesNotMatch(await page.textContent("#toast"),/TCP Server/);
  await page.click("#xfer-reopen");
  await page.waitForFunction(()=>window.endpoints.length===2);
  const [initial,again]=await page.evaluate(()=>window.endpoints);
  assert.deepEqual(again,initial);
  assert.deepEqual(errors,[]);
  console.log("Frontend tools mock interactions passed");
} finally {
  await browser?.close();
  await server.close();
}
