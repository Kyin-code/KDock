import { invoke } from "@tauri-apps/api/core";
import { el,btn,tr,panel,base64,preview,saveBytes } from "./agent-materials.js";
import { serializeSvgForExport } from "./agent-visualize-svg.js";
import template from "./agent-template.tex?raw";

// Append-only versions, scoped to the conversation. Keep PDF bytes and all
// editable inputs together so regenerating never changes an older revision.
let opening;
function database(){
  return opening ||= new Promise((resolve,reject)=>{
    const req=indexedDB.open("kdock-agent-files",1);
    req.onupgradeneeded=()=>req.result.createObjectStore("versions",{keyPath:"id",autoIncrement:true}).createIndex("session","session");
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
}
async function versions(mode,fn){
  const db=await database();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("versions",mode);
    const req=fn(tx.objectStore("versions"));
    tx.oncomplete=()=>resolve(req.result);
    tx.onabort=()=>reject(tx.error);
  });
}
async function png(svg) {
  const image=el("img");
  image.src="data:image/svg+xml;base64,"+base64(new TextEncoder().encode(serializeSvgForExport(svg)));
  await image.decode();
  const scale=Math.min(3,3500/Math.max(1,image.naturalWidth,image.naturalHeight));
  const canvas=el("canvas");
  canvas.width=Math.round(image.naturalWidth*scale);
  canvas.height=Math.round(image.naturalHeight*scale);
  const ctx=canvas.getContext("2d");
  ctx.fillStyle=getComputedStyle(document.documentElement).getPropertyValue("--surface-1").trim() || "white";
  ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.drawImage(image,0,0,canvas.width,canvas.height);
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
  return new Uint8Array(await blob.arrayBuffer());
}
async function figurePdf(bytes){
  const {PDFDocument}=await import("pdf-lib");
  const pdf=await PDFDocument.create();
  const image=await pdf.embedPng(bytes);
  const page=pdf.addPage(image.width>image.height?[842,595]:[595,842]);
  const {width:w,height:h}=page.getSize();
  const {width,height}=image.scaleToFit(w-48,h-48);
  page.drawImage(image,{x:(w-width)/2,y:(h-height)/2,width,height});
  return pdf.save();
}
const figureTex=()=>template.replace("\\end{document}","\\begin{center}\n\\includegraphics[width=0.8\\linewidth]{figure.png}\n\\end{center}\n\\end{document}");
async function snapshot(session,data){
  if(!session) throw Error("Missing session");
  const id=await versions("readwrite",s=>s.add({...data,session,ts:Date.now()}));
  window.dispatchEvent(new Event("kdock:artifact"));
  return id;
}
export async function diagramAction(label,sid,config,svg){
  const title=config.title||config.package||config.type;
  const source=JSON.stringify(config,null,2);
  const data={title,kind:"viz",source};
  try {
    if(!["PNG","PDF"].includes(label)) return editor(sid,data);
    const bytes=await png(svg);
    const pdf=label==="PDF"?await figurePdf(bytes):undefined;
    if(sid) await snapshot(sid,{...data,pdf});
    await saveBytes(title+"."+label.toLowerCase(),pdf||bytes);
  } catch(e) { panel(title).append(el("pre",String(e))); }
}

export function editor(sid,record){
  const viz=record.kind==="viz";
  const d=panel(tr("成果编辑器","Report editor"));
  d.classList.add("ag-paper-editor");
  const controls=el("div","","ag-paper-row ag-paper-actions");
  const title=el("input","","ag-paper-name");
  title.value=record.title;
  title.setAttribute("aria-label",tr("名称","Title"));
  const status=el("pre","","ag-paper-log");
  const source=el("textarea"),tex=el("textarea");
  source.value=record.source;
  tex.value=record.tex||figureTex();
  source.spellcheck=tex.spellcheck=false;
  const view=el("div","","agvizmount");
  view.dataset.session=sid;
  const draw=async()=>{
    const {renderVisualization}=await import("./agent-visualize.js");
    view.dataset.viz=encodeURIComponent(source.value);
    renderVisualization(view);
    const svg=view.querySelector("svg");
    if(!svg) throw Error(view.textContent);
    return svg;
  };
  const data=()=>({title:title.value.trim()||"KDock",kind:record.kind,source:source.value,tex:viz?tex.value:undefined});
  const run=async initialize=>{
    const input=data();
    status.textContent=initialize?tr("正在下载固定模板所需的依赖…","Fetching template dependencies…"):tr("正在编译…","Compiling…");
    try {
      const figure=viz&&!initialize?base64(await png(await draw())):null;
      const bytes=new Uint8Array(await invoke("agent_latex",{source:initialize?"":(input.tex||input.source),figure,initialize}));
      if(initialize){ status.textContent=tr("模板已就绪","Template ready");return; }
      const id=await snapshot(sid,{...input,pdf:bytes});
      status.textContent=tr("已保存版本 ","Saved version ")+id;
      await preview(input.title+".pdf",bytes);
    } catch(e) { status.textContent=String(e); }
  };
  controls.append(title,btn(tr("存为新版本","Save version"),async()=>{
    if(viz) await draw();
    status.textContent=tr("已保存版本 ","Saved version ")+await snapshot(sid,data());
  }),btn(tr("导出源码","Save source"),async()=>{
    if(!viz) return saveBytes(data().title+".tex",source.value);
    const svg=await draw();
    const {zipSync,strToU8}=await import("fflate");
    await saveBytes(data().title+".zip",zipSync({"figure.json":strToU8(source.value),"figure.svg":strToU8(serializeSvgForExport(svg)),
      "figure.png":await png(svg),"report.tex":strToU8(tex.value)}));
  }),btn(tr("编译 PDF","Compile PDF"),()=>run(false),"btn small primary"));
  const setup=el("details");
  setup.append(el("summary",tr("编译环境与限制","Compiler requirements")),
    el("p",tr("需要在 PATH 中安装 Tectonic，或设置 KDOCK_TECTONIC。首次准备只下载内置模板依赖。正式编译离线执行，仅支持模板中的包、常用排版、公式与 figure.png。","Install Tectonic on PATH or set KDOCK_TECTONIC. Setup fetches the built-in template dependencies only. Offline compilation supports a restricted set of packages, formatting, math and figure.png.")),
    btn(tr("联网准备内置模板","Download template dependencies"),()=>run(true)));
  d.querySelector("header").append(controls);
  status.setAttribute("role","status");
  d.append(status);
  if(viz){
    source.rows=7;
    const redraw=btn(tr("更新图形","Redraw"),draw);
    const importPins=btn(tr("导入引脚 CSV","Import pins CSV"),()=>{
      const file=el("input");file.type="file";file.accept=".csv";
      file.onchange=async()=>{
        try {
          const input=file.files[0];
          if(!input || input.size>65536) throw Error("CSV ≤ 64 KiB");
          const config=JSON.parse(source.value);
          const rows=(await input.text()).trim().split(/\r?\n/);
          if(/^pin,/i.test(rows[0]))rows.shift();
          config.pins=rows.map(line=>{
            const [pin,name,group,desc,...tail]=line.split(",").map(v=>v.trim());
            if(tail.length || !pin || !name) throw Error("CSV: pin,name,group,desc");
            return {pin,name,group,desc};
          });
          config.source=input.name;
          source.value=JSON.stringify(config,null,2);
          await draw();
        } catch(e){status.textContent=String(e);}
      };
      file.click();
    });
    d.append(el("strong","visualize JSON"),source,redraw);
    if(/"type"\s*:\s*"(pinout|package)"/.test(source.value)) d.append(importPins);
    d.append(view,el("strong","LaTeX"),setup,tex);
    draw().catch(e=>status.textContent=String(e));
  } else {source.rows=16;d.append(setup,source);}
}

export async function library(sid){
  const d=panel(tr("会话成果","Conversation files"));
  const list=el("div","","ag-paper-list");
  const refresh=async()=>{
    const rows=await versions("readonly",s=>s.index("session").getAll(sid));
    list.replaceChildren();
    if(!rows.length) list.append(el("p",tr("保存图形、报告或生成 PDF 后，可在这里重新打开每个版本。","Save a diagram or report to reopen its versions here.")));
    for(const record of rows.reverse()){
      const row=el("div","","ag-paper-row");
      row.append(el("strong",record.title),el("small","#"+record.id+" · "+new Date(record.ts).toLocaleString()));
      if(record.pdf) row.append(btn("PDF",()=>preview(record.title+".pdf",record.pdf)));
      row.append(btn(tr("编辑","Edit"),()=>editor(sid,record)),btn(tr("删除","Delete"),()=>{
        const check=panel(tr("删除此版本？","Delete this version?"));
        check.append(el("p",record.title+" #"+record.id),btn(tr("确认删除","Confirm delete"),async()=>{
          await versions("readwrite",s=>s.delete(record.id));check.close();await refresh();
        }));
      }));
      list.append(row);
    }
  };
  const bar=el("div","","ag-paper-row");
  bar.append(btn(tr("新建报告","New report"),()=>editor(sid,{kind:"tex",source:template,title:"KDock"}),"btn small primary"),
    btn(tr("新建封装图","New pinout"),()=>editor(sid,{kind:"viz",source:JSON.stringify({type:"pinout",package:"DIP-8",pins:[]},null,2),title:"DIP-8"})),
    btn(tr("刷新","Refresh"),refresh));
  d.append(bar,list);
  const onSave=()=>refresh().catch(e=>list.textContent=String(e));
  window.addEventListener("kdock:artifact",onSave);
  d.addEventListener("close",()=>window.removeEventListener("kdock:artifact",onSave),{once:true});
  await refresh();
}

export async function forgetVersions(sid) {
  if(!sid) return versions("readwrite",store=>store.clear());
  return versions("readwrite",store=>{
    const cursor=store.index("session").openKeyCursor(sid);
    cursor.onsuccess=()=>{
      if(cursor.result) {store.delete(cursor.result.primaryKey);cursor.result.continue();}
    };
    return cursor;
  });
}

export async function report({source,title,figure},{session}) {
  if (!session || typeof source!=="string" || !source.trim()) throw Error("Missing session or LaTeX source");
  title=String(title||"KDock").slice(0,40);
  const item={title,kind:"tex",source};
  let image=null;
  if(figure) {
    const {renderVisualization}=await import("./agent-visualize.js");
    const mount=el("div");
    renderVisualization(mount,figure);
    const svg=mount.querySelector("svg");
    if(!svg) throw Error(mount.textContent);
    image=base64(await png(svg));
    Object.assign(item,{kind:"viz",source:JSON.stringify(figure,null,2),tex:source});
  }
  const pdf=new Uint8Array(await invoke("agent_latex",{source,figure:image,initialize:false}));
  if(new TextDecoder().decode(pdf.subarray(0,5))!=="%PDF-") throw Error("Invalid PDF output");
  const path=await invoke("agent_attach",{sessionId:session,name:title+".pdf",encoded:base64(pdf)});
  const id=await snapshot(session,{...item,pdf});
  return "PDF #"+id+" ["+path+"#p1]";
}
