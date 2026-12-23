import assert from "node:assert/strict";
import { recognizeImage, imageDataUrl, imageExtension, MAX_IMAGE_BYTES, createOcrPage } from "../src/ocr-page.js";
import { TOOL_DESC_EN } from "../src/agent-tool-descriptions.js";

for (const key of ["ocr_read","edithere_status","edithere_export","edithere_annotate"]) assert.ok(TOOL_DESC_EN[key]);
const image = {mime:"image/png",b64:"AQIDBA==",size:4};
assert.equal(imageDataUrl(image),"data:image/png;base64,AQIDBA==");
for (const bad of [{mime:"image/svg+xml"},{size:3},{b64:"A=IDBA=="},{b64:"a@=="},{b64:""}]) {
  assert.throws(() => imageDataUrl({...image,...bad}));
}
for (const size of [0,-1,MAX_IMAGE_BYTES + 1]) assert.throws(() => imageExtension({type:"image/jpeg",size}));
assert.equal(imageExtension({type:"image/jpeg",size:MAX_IMAGE_BYTES}),"jpg");
assert.throws(() => imageExtension({name:"x.jpg",type:"text/html",size:8}));
const data = new Uint8Array(48001).map((_,i) => i % 251);
const file = new Blob([data],{type:"image/png"});
const calls = [];
const invoke = async (cmd,args) => {
  calls.push([cmd,args]);
  return {text:"甲\nB",language:"zh-CN",line_count:2,elapsed_ms:24};
};
assert.deepEqual(await recognizeImage(invoke,"a.png","zh"),{text:"甲\nB",language:"zh-CN",lines:2,ms:24});
await recognizeImage(invoke,file);
await assert.rejects(recognizeImage(invoke,file,"other"));
await assert.rejects(recognizeImage(invoke,new Blob(["x"],{ type:"image/svg+xml" })));
assert.deepEqual(calls,[["ocr_file",{path:"a.png",lang:"zh"}],
  ["ocr_bytes",{ext:"png",dataBase64:Buffer.from(data).toString("base64"),lang:"auto"}]]);

// Exercise the actual button callbacks with no native file access or OCR.
const original = globalThis.document;
const elements = [], events = new Map();
function node(tag) {
  const el = {tag,style:{},value:"",classList:{add(){}},setAttribute(){},removeAttribute(){},
    append(){},replaceChildren(){},remove(){},decode:async()=>{},getClientRects:()=>[{}]};
  elements.push(el);
  return el;
}
try {
  globalThis.document = {createElement:node,querySelector:()=>null,
    addEventListener:(name,fn)=>events.set(name,fn),removeEventListener:name=>events.delete(name)};
  let finish, sent, isEn = true;
  const page = createOcrPage({root:node("root"),english:() => isEn,
    invoke:async cmd => cmd === "bg_load_image" ? image : new Promise(resolve => { finish = resolve; }),
    sendToAgent:value => { sent = value; }});
  const button = text => elements.find(e=>e.textContent === text);
  const result = elements.find(e=>e.tag === "textarea");
  const status = elements.find(e=>e.className === "ocr-status");
  assert.ok(button("Recognize").disabled);
  await page.load("first.png");
  const pending = button("Recognize").onclick();
  await page.load("second.png");
  finish({text:"stale"});
  await pending;
  assert.equal(result.value,"");
  const second = button("Recognize").onclick();
  assert.equal(status.textContent,"Recognizing…");
  isEn = false;
  page.onLangChange();
  assert.equal(status.textContent,"识别中…");
  isEn = true;
  page.onLangChange();
  assert.equal(status.textContent,"Recognizing…");
  finish({text:"new",language:"zh-CN",line_count:1,elapsed_ms:12});
  await second;
  assert.equal(result.value,"new");
  assert.equal(status.textContent,"zh-CN · 1 lines · 12 ms");
  isEn = false;
  page.onLangChange();
  assert.equal(status.textContent,"zh-CN · 1 行 · 12 ms");
  isEn = true;
  page.onLangChange();
  assert.equal(status.textContent,"zh-CN · 1 lines · 12 ms");
  const third = button("Recognize").onclick();
  finish({text:""});
  await third;
  assert.equal(status.textContent,"No text found. Try a clearer image.");
  isEn = false;
  page.onLangChange();
  assert.equal(status.textContent,"未识别到文字，请换一张更清晰的图片。");
  isEn = true;
  page.onLangChange();
  assert.equal(status.textContent,"No text found. Try a clearer image.");
  assert.equal(sent,undefined);
  result.value = "edited";
  result.oninput();
  await button("Send to Agent").onclick();
  assert.equal(sent,"edited");
  await button("Clear").onclick();
  assert.equal(result.value,"");
  assert.equal(status.textContent,"");
  assert.ok(button("Send to Agent").disabled);
  page.destroy();
  assert.equal(events.size,0);
} finally { globalThis.document = original; }
console.log("OCR input limits, UTF-8 results, stale responses and explicit actions passed");
