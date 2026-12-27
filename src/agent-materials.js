import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readFile, stat, writeFile } from "@tauri-apps/plugin-fs";
import { showNativeDialog } from "./dialog-focus.js";
import "./agent-materials.css";

export const tr = (zh,en) => document.documentElement.dataset.lang === "en" ? en : zh;
export function el(tag,content="",css="") {
  const n=document.createElement(tag);
  n.className=css;
  n.textContent=content;
  return n;
}
export function btn(label,action,css="btn small") {
  const b=el("button",label,css);
  b.type="button";
  b.onclick=async () => {
    b.disabled=true;
    try { await action(); }
    catch(e) { issue(e); }
    finally { b.disabled=false; }
  };
  return b;
}
export function panel(title) {
  const opener = document.activeElement;
  const d=el("dialog","","ag-paper");
  const head=el("header");
  const closeBtn = btn(tr("关闭","Close"),()=>d.close());
  head.append(el("strong",title),closeBtn);
  d.append(head);
  // Dialogs enter the native top layer but inherit the app's zoom and font.
  (document.getElementById("ui-root") || document.body).append(d);
  d.addEventListener("close",()=>d.remove());
  showNativeDialog(d, { opener, initialFocus: closeBtn });
  return d;
}
function issue(e) {
  const d=panel(tr("操作未完成","Could not complete action"));
  d.append(el("pre",String(e)));
}
export async function saveBytes(name,bytes) {
  const path=await save({defaultPath:name.replace(/[\\/:*?"<>|]/g,"-")});
  if (path) await writeFile(path,typeof bytes==="string"?new TextEncoder().encode(bytes):bytes);
}
export function base64(bytes) {
  let value="";
  for (let i=0;i<bytes.length;i+=16384) value+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return btoa(value);
}

const pending=new Map(), preparing=new Set();
let current;
const imageType = file => /^(image\/(png|jpeg|webp|gif))$/i.test(file.type) || /\.(png|jpe?g|webp|gif)$/i.test(file.name);
function formatSize(size) { return size<1024 ? size+" B" : (size/1024).toFixed(1)+" KiB"; }
async function toJpeg(bytes) {
  const img=await createImageBitmap(new Blob([bytes]));
  try {
    const ratio=Math.min(1,1568/Math.max(img.width,img.height));
    const canvas=el("canvas");
    canvas.width=Math.max(1,Math.round(img.width*ratio));
    canvas.height=Math.max(1,Math.round(img.height*ratio));
    const ctx=canvas.getContext("2d");
    ctx.fillStyle="white";ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    return canvas.toDataURL("image/jpeg",0.9);
  } finally { img.close(); }
}
function thumbnail(item) {
  const img=el("img","","ag-thumb");
  img.src=item.jpeg;
  img.alt=item.name;
  return img;
}
export function setSession(sid) {
  current=sid;
  const tray=document.getElementById("ag-attachments");
  if (!tray) return;
  tray.replaceChildren();
  const items=pending.get(sid) || [];
  tray.hidden=!items.length;
  for (const file of items) {
    const row=el("div");
    if(file.jpeg) row.append(thumbnail(file));
    const title=btn(file.name,()=>preview(file.name,file.bytes));
    title.title=file.name+" · "+formatSize(file.bytes.length);
    const remove=btn("×",()=>{
      items.splice(items.indexOf(file),1);
      if (!items.length) pending.delete(sid);
      setSession(current);
    });
    remove.title=tr("移除附件","Remove attachment");
    row.append(title,remove);
    tray.append(row);
  }
}

export async function attachFiles(sid,files,toast) {
  if (!files) {
    const result=await open({multiple:true,directory:false,title:tr("选择附件","Choose attachments")});
    if (!result) return;
    files=(Array.isArray(result)?result:[result]).map(f=>{
      const path=typeof f==="string"?f:f.path;
      return {path,name:path.split(/[\\/]/).pop()};
    });
  }
  for (const file of files) {
    try {
      const size=file.path?(await stat(file.path)).size:file.size;
      if (size>24*1024**2) throw Error(tr("单个文件上限 24 MiB","Limit 24 MiB per file"));
      if ((pending.get(sid)?.length || 0)>=4) throw Error(tr("每条消息最多四个附件","Maximum four attachments per message"));
      const bytes=file.path?await readFile(file.path):new Uint8Array(await file.arrayBuffer());
      const name=file.name || "paste.png";
      const jpeg=imageType(file)?await toJpeg(bytes):null;
      const items=pending.get(sid) || [];
      if (items.length>=4 || bytes.length>24*1024**2) throw Error(tr("超过附件限制","Attachment limit exceeded"));
      items.push({name,bytes,jpeg});
      pending.set(sid,items);
      setSession(current);
    } catch(e) { toast(file.name+" · "+String(e)); }
  }
  document.getElementById("ag-input")?.focus();
}
function consent(images,provider,running) {
  const d=panel(tr("图片处理方式","Image handling"));
  const row=el("div","","ag-paper-row");
  for (const item of images) row.append(thumbnail(item),el("small",item.name+" · "+formatSize(item.bytes.length)));
  d.append(row,el("p",tr("仅发送路径时，Agent 可使用本地 OCR，识别文字可能发给模型。","Path only allows local OCR. Extracted text may be sent to the model.")));
  const actions=el("div","","ag-paper-row");
  actions.append(btn(tr("仅发送路径","Path only"),()=>d.close("local")));
  if(provider?.supports_vision && !running) {
    d.append(el("p",tr("确认后，本轮将发送压缩图片至 ","This turn will send resized images to ")+provider.model+" · "+provider.endpoint));
    actions.append(btn(tr("确认发送图片","Send images"),()=>d.close("vision"),"btn small primary"));
  } else {
    d.append(el("p",running?tr("当前轮结束后可发送图片","Send images when this turn ends"):tr("如需识图，请先在模型设置启用图片输入。","Enable vision in model settings for image input.")));
  }
  d.append(actions);
  return new Promise(resolve=>d.addEventListener("close",()=>resolve(d.returnValue),{once:true}));
}
export async function prepare(sid,cfg,meta,running) {
  if(preparing.has(sid)) return;
  const list=pending.get(sid)?.slice();
  if(!list?.length) return;
  preparing.add(sid);
  try {
    const images=list.filter(f=>f.jpeg);
    const provider=cfg.providers.find(p=>p.id===(cfg.activeId || meta.provider_id)) || cfg.providers[0];
    const choice=images.length?await consent(images,provider,running):"local";
    if(!choice || sid!==current) return;
    const vision=choice==="vision"?{model:provider.model,endpoint:provider.endpoint,images:images.map(f=>f.jpeg)}:undefined;
    const lines=[];
    for(const item of list) {
      item.path ||= await invoke("agent_attach",{sessionId:sid,name:item.name,encoded:base64(item.bytes)});
      const path=item.path;
      lines.push((item.jpeg ? (vision?"Image":"Local OCR"):"File")+" ["+path+"#p1]");
    }
    return {note:lines.join("\n"),vision,done(){
      const remaining=(pending.get(sid)||[]).filter(f=>!list.includes(f));
      if(remaining.length) pending.set(sid,remaining); else pending.delete(sid);
      setSession(current);
    }};
  } finally { preparing.delete(sid); }
}

export async function preview(name,bytes,initial=1) {
  const d=panel(name);
  const type=name.split(".").pop().toLowerCase();
  const bar=el("div","","ag-paper-row"),content=el("div","","ag-paper-body");
  const saveFile=btn(tr("另存为","Save as"),()=>saveBytes(name.split("/").pop(),bytes));
  bar.append(saveFile);
  d.append(bar,content);
  try {
    if(imageType({name})) {
      const img=el("img");
      img.src=await toJpeg(bytes);
      content.append(img);
      return;
    }
    if(!["pdf","docx","pptx","xlsx"].includes(type)) {
      content.append(el("pre",new TextDecoder().decode(bytes.subarray(0,262144))+(bytes.length>262144?"\n…":"")));
      return;
    }
    const {openPdf,paintPdf,officePages}=await import("./agent-documents.js");
    const pdf=type==="pdf"?await openPdf(bytes):null;
    if(pdf) {
      if(!d.open) { await pdf.destroy();return; }
      d.addEventListener("close",()=>pdf.destroy(),{once:true});
    }
    const pages=pdf?null:officePages(bytes,type);
    const count=pdf?.numPages || pages.length;
    const input=el("input");
    input.type="number";input.min=1;input.max=count;input.value=initial;
    let generation=0;
    const go=async n=>{
      const id=++generation;
      const page=Math.min(count,Math.max(1,Math.floor(n)||1));
      input.value=page;
      const node=pdf?await paintPdf(await pdf.getPage(page)):el("pre",pages[page-1]());
      if(id===generation) content.replaceChildren(node);
    };
    input.onchange=()=>go(Number(input.value)).catch(issue);
    bar.prepend(btn("‹",()=>go(Number(input.value)-1)),input,el("span","/ "+count),btn("›",()=>go(Number(input.value)+1)));
    await go(initial);
  } catch(e) { content.replaceChildren(el("pre",String(e))); }
}

// Only path references in KDock's own attachment area are actionable.
// Render citations as text buttons, never HTML or external links.
export function references(root,sid) {
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
  const nodes=[];
  while(walker.nextNode()) if(!walker.currentNode.parentElement.closest("button,pre,code,a,.agmath,.agvizmount")) nodes.push(walker.currentNode);
  for(const node of nodes) {
    const value=node.nodeValue;
    let last=0;
    const frag=document.createDocumentFragment();
    for(const m of value.matchAll(/\[(\.kdock-attachments\/a-[\w-]+\/f-[\p{L}\p{N}_.-]+)#p(\d+)\]/gu)) {
      const [,path,page]=m;
      const name=path.split("/").pop().slice(2);
      const b=btn(name+(/\.(pdf|docx|pptx|xlsx)$/i.test(name)?" · "+page:""),async()=>{
        const {getBytes}=await import("./agent-documents.js");
        await preview(name,await getBytes(sid,path),Number(page));
      },"ag-ref");
      b.title=path;
      frag.append(value.slice(last,m.index),b);
      last=m.index+m[0].length;
    }
    if(last) { frag.append(value.slice(last));node.replaceWith(frag); }
  }
}

export async function decorate(root,sid,current = () => true) {
  references(root,sid);
  root.querySelectorAll(".agvizmount").forEach(m=>{m.dataset.session=sid;});
  for(const pre of root.querySelectorAll("pre[data-lang]")) {
    if(!/^(tex|latex)$/i.test(pre.dataset.lang) || pre.dataset.paper) continue;
    pre.dataset.paper="1";
    const source=pre.textContent;
    const target=pre.closest(".agcodewrap")||pre;
    target.after(btn(tr("编辑并生成 PDF","Edit & compile PDF"),async()=>{
      const {editor}=await import("./agent-artifacts.js");
      editor(sid,{kind:"tex",source,title:"KDock"});
    }));
  }
  const nodes=root.querySelectorAll(".agmath:not([data-math-source])");
  if(!nodes.length) return;
  const [{default:katex}]=await Promise.all([import("katex"),import("katex/dist/katex.min.css")]);
  if (!current()) return;
  const chat = root.closest(".agentchat");
  const follow = chat && chat.scrollHeight - chat.clientHeight - chat.scrollTop < 60;
  const anchor = chat && !follow && document.elementFromPoint(
    chat.getBoundingClientRect().left + chat.clientWidth / 2, chat.getBoundingClientRect().top + 8);
  const top = anchor && chat.contains(anchor) ? anchor.getBoundingClientRect().top : null;
  for(const node of nodes) {
    if (!root.contains(node) || node.dataset.mathSource != null) continue;
    const raw=node.textContent;
    node.dataset.mathSource = raw;
    if(raw.length>16000) continue;
    const displayMode=raw.startsWith("$$")||raw.startsWith("\\[");
    const n=displayMode||raw.startsWith("\\")?2:1;
    try { katex.render(raw.slice(n,-n),node,{displayMode,throwOnError:true,trust:false,maxExpand:500,maxSize:30}); }
    catch { node.textContent=raw; }
  }
  if (follow) chat.scrollTop = chat.scrollHeight;
  else if (top != null && anchor.isConnected) chat.scrollTop += anchor.getBoundingClientRect().top - top;
}
export const library = async sid => (await import("./agent-artifacts.js")).library(sid);

export async function forget(sid) {
  if(sid) pending.delete(sid); else pending.clear();
  setSession(current);
  await (await import("./agent-artifacts.js")).forgetVersions(sid);
}
