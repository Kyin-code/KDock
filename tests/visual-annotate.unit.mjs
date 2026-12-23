import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { annotationPages, annotationPoint, annotationMark, visualFeedback, annotateImages } from "../src/visual-annotate.js";

const box = {left:45,top:80,width:200,height:100};
assert.deepEqual(annotationPoint(145,130,box,1200,600),{x:600,y:300});
assert.deepEqual(annotationPoint(-5,280,box,1200,600),{x:0,y:599});
assert.throws(()=>annotationPoint(145,130,{...box,width:0},1200,600));
const a = {x:60,y:35}, b = {x:22,y:80};
assert.deepEqual(annotationMark(1,"rect",a,b),{id:1,type:"rect",comment:"",x:22,y:35,x2:60,y2:80});
assert.equal(annotationMark(2,"arrow",a,b).x2,22);
assert.equal(annotationMark(2,"arrow",a,a),null);
assert.equal(annotationMark(2,"point",a,b).x2,60);
assert.throws(()=>annotationMark(2,"script",a,b));
for (const images of [[],[""],[42],Array(17).fill("a.png")]) assert.throws(()=>annotationPages({images}));
assert.equal(annotationPages({images:Array(16).fill("ok.png")}).length,16);
assert.throws(()=>visualFeedback(annotationPages({image_path:"a.png"}),""));
const aborted = new AbortController();
aborted.abort();
await assert.rejects(annotateImages({images:["a.png"]},{signal:aborted.signal}),{name:"AbortError"});

const oldDocument = globalThis.document, oldObserver = globalThis.ResizeObserver;
const nodes = [], events = new Map();
// The canvas shrink-wraps the image. The SVG overlays it without influencing layout.
const css = await readFile(new URL("../src/styles/legacy-pages.css",import.meta.url),"utf8");
const rule = selector => css.split(selector + " {")[1]?.split("}")[0] || "";
assert.match(rule(".va-canvas"),/width:\s*fit-content/);
assert.match(rule(".va-canvas > img"),/width:\s*auto/);
assert.match(rule(".va-canvas > img"),/height:\s*auto/);
assert.match(rule(".va-canvas > svg"),/position:\s*absolute/);
assert.match(rule(".va-canvas > svg"),/inset:\s*0/);
let disconnected = 0, portrait = false;
function node(tag) {
  const el = {tag,style:{},dataset:{},value:"",classList:{add(){},toggle(){}},attrs:{},setAttribute(k,v){this.attrs[k]=v;},removeAttribute(){},
    append(...items){this.lastElementChild = items.at(-1);},replaceChildren(...items){this.children=items;},remove(){this.removed=true;},
    querySelectorAll(){return [];},focus(){},setPointerCapture(){},scrollIntoView(){},
    naturalWidth:portrait ? 600 : 1200,naturalHeight:portrait ? 1200 : 600,getBoundingClientRect:()=>box,decode:async()=>{}};
  nodes.push(el);
  return el;
}
const settle = () => new Promise(resolve=>setImmediate(resolve));
try {
  globalThis.document = {createElement:node,createElementNS:(_,tag)=>node(tag),body:node("body"),
    getElementById:()=>null,addEventListener:(k,v)=>events.set(k,v),removeEventListener:k=>events.delete(k)};
  globalThis.ResizeObserver = class {observe(){} disconnect(){disconnected++;}};
  const seen = [];
  const options = {english:true,loadImage:async path => {
    seen.push(path);
    return {b64:"AQIDBA==",mime:"image/png",size:4};
  }};
  const result = annotateImages({images:["a.png","b.png"],prompt:"<svg onload=alert(1)>"},options);
  await settle();
  assert.deepEqual(seen,["a.png"]);
  const svg = nodes.find(n=>n.tag==="svg");
  const canvas = nodes.find(n=>n.className==="va-canvas");
  function assertIntrinsicSize(width,height) {
    const [img,overlay] = canvas.children;
    assert.equal(overlay,svg);
    assert.equal(svg.attrs.class,"va-svg");
    assert.equal(svg.attrs.viewBox,"0 0 " + width + " " + height);
    assert.equal(img.naturalWidth / img.naturalHeight,width / height);
    for (const layer of [canvas,img]) {
      assert.equal(layer.style.width,undefined,"inline width would override intrinsic sizing");
      assert.equal(layer.style.height,undefined,"inline height would override intrinsic sizing");
    }
    for (const zoom of [1,1.5,2]) {
      const rect = {left:15,top:10,width:width*zoom/4,height:height*zoom/4};
      assert.deepEqual(annotationPoint(15+rect.width/2,10+rect.height/2,rect,width,height),{x:width/2,y:height/2});
      assert.deepEqual(annotationPoint(15+rect.width,10+rect.height,rect,width,height),{x:width-1,y:height-1});
    }
  }
  assertIntrinsicSize(1200,600);
  const down = {button:0,isPrimary:true,pointerId:5,clientX:145,clientY:130,target:{closest:()=>null},preventDefault(){}};
  svg.onpointerdown(down);
  svg.onpointerup(down);
  const note = nodes.find(n=>n.className==="va-note");
  note.value = "标记";
  note.oninput();
  portrait = true;
  const picker = nodes.find(n=>n.className==="va-images");
  picker.selectedIndex = 1;
  await picker.onchange();
  assertIntrinsicSize(600,1200);
  nodes.find(n=>n.className==="va-general").value = "overall";
  await nodes.find(n=>n.textContent==="Done").onclick();
  const feedback = await result;
  assert.equal(feedback.schemaVersion,"kdock-visual-feedback-1");
  assert.equal(feedback.comment,"overall");
  assert.deepEqual(seen,["a.png","b.png"]);
  assert.deepEqual(feedback.images[0].annotations,[{id:1,type:"point",x:600,y:300,x2:600,y2:300,comment:"标记"}]);
  assert.deepEqual(feedback.images[1],{path:"b.png",width:600,height:1200,annotations:[]});
  assert.equal(events.size,0);
  const controller = new AbortController();
  let late;
  const pending = annotateImages({images:["a.png"]},{english:true,signal:controller.signal,
    loadImage:()=>new Promise(resolve=>{late=resolve;})});
  controller.abort();
  await assert.rejects(pending,{name:"AbortError"});
  late({});
  await settle();
  assert.equal(events.size,0);
  assert.equal(disconnected,2);
  assert.ok(nodes.filter(n=>n.className==="kdmodal va-modal").every(n=>n.removed));
} finally {
  globalThis.document = oldDocument;
  globalThis.ResizeObserver = oldObserver;
}
console.log("Visual feedback geometry, image limits, pointer selection, result and cancellation passed");
