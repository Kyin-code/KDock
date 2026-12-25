import assert from "node:assert/strict";
import { existsSync,readFileSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";
import { zipSync,strToU8 } from "fflate";
import { PDFDocument } from "pdf-lib";

const server=await createServer({server:{host:"127.0.0.1",port:0,strictPort:false}, logLevel:"error"});
const path=["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
const errors=[];
let browser;
try {
  await server.listen();
  browser=await chromium.launch({headless:true,executablePath:path});
  const page=await browser.newPage({viewport:{width:1280,height:860},reducedMotion:"reduce"});
  page.setDefaultTimeout(12000);
  page.on("pageerror",e=>{errors.push(e.message);console.error(e.message);});
  await mockDesktop(page,{mode:"light"});
  await page.addInitScript(()=>{
    const b=window.__TAURI_INTERNALS__,original=b.invoke;
    const fence=String.fromCharCode(96).repeat(3);
    const message=["Voltage $V_{pp}=V_{max}-V_{min}$",fence+"latex","\\documentclass{article}",fence,
      fence+"visualize",JSON.stringify({type:"pinout",package:"DIP-8",pins:["VCC","GND"]}),fence].join("\n");
    window.sent=[];
    window.writes=[];
    b.invoke=async(cmd,a)=>{
      if(cmd==="agent_config_get") return {providers:[{id:"test",name:"local",model:"demo",endpoint:"local",supports_vision:true}],activeId:"test"};
      if(cmd==="agent_session_load") return {meta:{id:"test",title:"Agent",ws:"default"},events:[{type:"user",text:"Test"},{type:"assistant",text:message}]};
      if(cmd==="agent_latex") { window.compiled=a;return window.samples["test.pdf"]; }
      if(cmd==="agent_document") return window.samples[a.path];
      if(cmd==="agent_page_ocr") return "OCR sample";
      if(cmd==="agent_attach") { window.writes.push(a);return ".kdock-attachments/a-ABC/f-"+a.name; }
      if(cmd==="agent_send") { window.sent.push(a); return {ok:true}; }
      if(cmd==="plugin:dialog|save") {window.download=a.options.defaultPath;return null;}
      return original.call(b,cmd,a);
    };
  });
  const base="http://127.0.0.1:"+server.httpServer.address().port+"/";
  await page.goto(base);
  await page.waitForFunction(()=>window.__xferTabs);
  await page.locator('.navitem[data-tab="agent"]').evaluate(b=>b.click());
  await page.waitForSelector(".agmath .katex");
  await page.waitForSelector(".agvizmount svg");
  assert.equal(await page.locator(".agmsg.assistant pre[data-lang=latex]").count(),1);
  const doc=await PDFDocument.create();
  doc.addPage().drawText("Page one");
  doc.addPage().drawText("Page two");
  doc.addPage();
  const archive=entries=>Array.from(zipSync(Object.fromEntries(Object.entries(entries).map(([k,v])=>[k,strToU8(v)]))));
  const samples={
    "test.pdf":Array.from(await doc.save()),
    "test.docx":archive({"word/document.xml":'<w:document xmlns:w="w"><w:p><w:r><w:t>测试段落</w:t></w:r></w:p></w:document>'}),
    "test.pptx":archive({"ppt/slides/slide1.xml":"<slide><p><t>one</t></p></slide>","ppt/slides/slide2.xml":"<slide><p><t>two</t></p></slide>"}),
    "test.xlsx":archive({"xl/worksheets/sheet1.xml":'<worksheet><c r="A1" t="s"><v>0</v></c><c r="B2"><f>2+3</f><v>5</v></c></worksheet>',"xl/sharedStrings.xml":"<sst><si><t>value</t></si></sst>"}),
  };
  if(process.env.KDOCK_PDF_TEST) samples["kdock.pdf"]=Array.from(readFileSync(process.env.KDOCK_PDF_TEST));
  const text=await page.evaluate(async entries=>{
    window.samples=entries;
    const read=(path,page=1)=>window.__agHost.document_read({path,page},{session:"test"});
    return [await read("test.docx"),await read("test.pptx",2),await read("test.xlsx"),await read("test.pdf",2),await read("test.pdf",3),entries["kdock.pdf"]?await read("kdock.pdf"):""];
  },samples);
  assert.match(text[0],/测试段落/);assert.match(text[1],/two/);assert.match(text[2],/A1 value[\s\S]*B2 =2\+3/);
  assert.match(text[3],/Page two/);assert.match(text[4],/OCR sample/);
  if(samples["kdock.pdf"]) assert.match(text[5],/KDock/);
  const click=(root,name)=>page.locator(root).getByRole("button",{name,exact:true}).first().click();
  await click(".agviz-tools","PNG");
  await page.waitForFunction(()=>window.download?.endsWith(".png"));
  await click(".agviz-tools","PDF");
  await page.waitForFunction(()=>window.download?.endsWith(".pdf"));
  await click(".agviz-tools","编辑");
  await page.waitForSelector(".ag-paper .agvizmount svg");
  await page.locator(".ag-paper textarea").first().fill(JSON.stringify({type:"pinout",package:"DIP-8",pins:["RESET"]}));
  await click(".ag-paper","更新图形");
  await page.waitForFunction(()=>document.querySelector(".ag-paper .agvizmount svg")?.textContent.includes("RESET"));
  await click(".ag-paper","存为新版本");
  await page.waitForFunction(()=>document.querySelector(".ag-paper-log")?.textContent.includes("版本"));
  if(process.env.KDOCK_SCREEN) await page.screenshot({path:process.env.KDOCK_SCREEN+"/editor.png"});
  await click(".ag-paper","关闭");
  // V5 REQ-03: #ag-artifacts button removed from composer; artifacts library lives in #ag-more overflow menu.
  assert.equal(await page.locator("#ag-artifacts").count(), 0);
  await page.click("#ag-more");
  await page.click("#ag-m-artifacts");
  await page.waitForSelector(".ag-paper-list strong");
  assert.equal(await page.locator(".ag-paper-list strong").count(),3);
  await click(".ag-paper-list","PDF");
  await page.waitForSelector(".ag-paper-body canvas");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".ag-paper",{state:"detached"});
  await page.evaluate(async()=>{
    const canvas=document.createElement("canvas");
    const file=new File([await new Promise(resolve=>canvas.toBlob(resolve))],"demo.png",{type:"image/png"});
    const dt=new DataTransfer();dt.items.add(file);dt.items.add(new File(["text"],"a.txt"));
    document.getElementById("ag-input").dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt,cancelable:true}));
  });
  await page.waitForFunction(()=>document.querySelectorAll("#ag-attachments > div").length===2);
  await click("#ag-attachments","×");
  assert.equal(await page.evaluate(()=>window.writes.length),0);
  await page.locator("#ag-attachments > div").first().evaluate(e=>e.querySelector("button:last-child").click());
  await page.evaluate(async()=>{
    const c=document.createElement("canvas");
    const f=new File([await new Promise(resolve=>c.toBlob(resolve))],"photo.png",{type:"image/png"});
    const dt=new DataTransfer();dt.items.add(f);
    document.getElementById("ag-input").dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt,cancelable:true}));
  });
  await page.waitForSelector("#ag-attachments img");
  await page.fill("#ag-input","look");
  await page.click("#ag-send");
  await page.waitForSelector(".ag-paper .primary");
  if(process.env.KDOCK_SCREEN) await page.screenshot({path:process.env.KDOCK_SCREEN+"/consent.png"});
  assert.equal(await page.evaluate(()=>window.sent.length+window.writes.length),0);
  await click(".ag-paper","确认发送图片");
  await page.waitForFunction(()=>window.sent.length===1);
  const req=await page.evaluate(()=>window.sent[0]);
  assert.match(req.vision.images[0],/^data:image\/jpeg;base64,/);
  assert.match(req.text,/photo.png/);
  assert(!req.text.includes("base64"));
  const result=await page.evaluate(async()=>{
    const note=await window.__agHost.latex_report({title:"sample",source:"test",figure:{type:"pinout",package:"DIP-8"}},{session:"test"});
    const {forgetVersions}=await import("/src/agent-artifacts.js");
    await forgetVersions("test");
    return {note,figure:window.compiled.figure.slice(0,8),init:window.compiled.initialize};
  });
  assert.match(result.note,/sample.pdf#p1/);
  assert.equal(result.figure,"iVBORw0K");
  assert.equal(result.init,false);
  assert.deepEqual(errors,[]);
  console.log("Agent materials OK: Office, PDF, scan routing, math, diagram export/versions and consent");
} finally {
  await browser?.close();
  await server.close();
}
