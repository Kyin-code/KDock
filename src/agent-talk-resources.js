import { showNativeDialog } from "./dialog-focus.js";

const maximum=8*1024*1024;
const sizeText=n=>n<1024?n+" B":n<1048576?Math.ceil(n/1024)+" KB":(n/1048576).toFixed(1)+" MB";
const raster=blob=>["image/png","image/jpeg","image/gif","image/webp"].includes(blob.type);
const extByMime={ "image/png":"png", "image/jpeg":"jpg", "image/gif":"gif", "image/webp":"webp" };
const asData=blob=>new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onerror=()=>reject(new Error("resource"));
  reader.onload=()=>resolve(reader.result);
  reader.readAsDataURL(blob);
});

/**
 * Normalizes dropped or pasted files (including Windows clipboard screenshots
 * where `clipboardData.files` may be empty and only `clipboardData.items` holds the image).
 */
export function extractTransferFiles(dataTransfer, now = () => new Date()) {
  if (!dataTransfer) return [];
  const raw = [];
  if (dataTransfer.files && dataTransfer.files.length) {
    raw.push(...Array.from(dataTransfer.files));
  } else if (dataTransfer.items && dataTransfer.items.length) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item && item.kind === "file" && typeof item.getAsFile === "function") {
        const f = item.getAsFile();
        if (f) raw.push(f);
      }
    }
  }
  return raw.map((file) => {
    const cleanName = String(file?.name || "").trim();
    if (cleanName && cleanName.toLowerCase() !== "image.png") return file;
    const ext = extByMime[file?.type] || "bin";
    const d = now();
    const stamp = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join("");
    const synthName = cleanName || `screenshot-${stamp}.${ext}`;
    if (typeof File === "function" && file instanceof Blob) {
      try { return new File([file], synthName, { type: file.type, lastModified: file.lastModified || Date.now() }); }
      catch (_) { /* fall through */ }
    }
    return { ...file, name: synthName };
  });
}

export function mountResources({$,root,t,node,request,toast,draft,onChange}) {
  let selected=null, previewUrl, thumbDataUrl="", dragDepth=0;
  const compose=$("compose");
  const stage=root?.querySelector?.(".talk-stage") || compose;

  function openLocalPreview(opener){
    if(!selected)return;
    const preview=$("preview");
    if(!preview||preview.open)return;
    if(previewUrl)URL.revokeObjectURL(previewUrl);
    previewUrl=selected instanceof Blob?URL.createObjectURL(selected):null;
    $("preview-name").textContent=selected.name+" · "+sizeText(selected.size);
    const isImg=raster(selected);
    $("preview-image").hidden=!isImg;
    if(isImg)$("preview-image").src=previewUrl||thumbDataUrl;
    if(previewUrl){
      $("download").href=previewUrl;
      $("download").download=selected.name;
      $("download").hidden=false;
    }else $("download").hidden=true;
    showNativeDialog(preview, { opener, initialFocus: $("preview-close") });
  }

  function set(file){
    if(file&&(!file.size||file.size>maximum)){toast(t("请选择 1 B 到 8 MB 的文件。","Choose a file between 1 B and 8 MB."));return;}
    selected=file||null;
    thumbDataUrl="";
    $("attachment").hidden=!selected;
    $("file-name").textContent=selected?selected.name+" · "+sizeText(selected.size):"";
    const thumb=$("file-thumb");
    const previewBtn=$("file-preview");
    thumb.hidden=true;
    thumb.removeAttribute("src");
    if(previewBtn)previewBtn.hidden=!selected||!raster(selected);
    if(selected&&raster(selected))asData(selected).then(src=>{
      if(selected===file){
        thumbDataUrl=src;
        thumb.src=src;
        thumb.hidden=false;
      }
    }).catch(()=>{});
    onChange?.(selected);
  }
  $("attach").onclick=()=>{if(!compose?.inert)$("file").click();};
  $("file").onchange=e=>{if(e.target.files.length)set(e.target.files[0]);e.target.value="";};
  $("file-clear").onclick=()=>{set(null);$("message")?.focus();};
  $("file-thumb").onclick=()=>openLocalPreview($("file-thumb"));
  if($("file-preview"))$("file-preview").onclick=()=>openLocalPreview($("file-preview"));

  function attach(e,dataTransfer){
    if(compose?.inert||compose?.hidden)return;
    const list=extractTransferFiles(dataTransfer);
    if(!list.length)return;
    e.preventDefault();
    if(list.length>1||selected)return toast(t("每条消息附一份文件。请先发送或移除当前附件。","Attach one file per message. Send or remove the current file first."));
    set(list[0]);
  }
  const hasFiles=dt=>Boolean(dt && (Array.from(dt.types||[]).includes("Files") || (dt.files&&dt.files.length)));
  const setDropActive=on=>compose?.classList.toggle("talk-drop-active",Boolean(on&&!compose.inert&&!compose.hidden));

  $("message").onpaste=e=>attach(e,e.clipboardData);
  stage.addEventListener("dragenter",e=>{
    if(!hasFiles(e.dataTransfer)||compose?.inert||compose?.hidden)return;
    e.preventDefault();
    dragDepth+=1;
    setDropActive(true);
  });
  stage.addEventListener("dragover",e=>{
    if(!hasFiles(e.dataTransfer)||compose?.inert||compose?.hidden)return;
    e.preventDefault();
    if(e.dataTransfer)e.dataTransfer.dropEffect="copy";
    setDropActive(true);
  });
  stage.addEventListener("dragleave",()=>{
    dragDepth=Math.max(0,dragDepth-1);
    if(dragDepth===0)setDropActive(false);
  });
  stage.addEventListener("drop",e=>{
    dragDepth=0;
    setDropActive(false);
    attach(e,e.dataTransfer);
  });
  set(draft?.resource);
  const preview=$("preview");
  $("preview-close").onclick=()=>preview.close();
  preview.onclose=()=>{
    if(previewUrl)URL.revokeObjectURL(previewUrl);
    previewUrl=null;
    $("preview-image").removeAttribute("src");
    $("download").removeAttribute("href");
    $("download").hidden=false;
  };
  function render(meta){
    const open=node("button","talk-resource","📎 "+meta.name+" · "+sizeText(meta.size));
    open.type="button";
    open.onclick=async()=>{
      open.disabled=true;
      try{
        const parts=[];
        let offset=0;
        do{
          const r=await request("resource",{messageId:meta.messageId,offset});
          if(r.offset!==offset||r.size!==meta.size||r.size>maximum)throw Error();
          const bytes=Uint8Array.from(atob(r.data),c=>c.charCodeAt(0));
          if(!bytes.length||bytes.length+offset>r.size)throw Error();
          offset+=bytes.length;
          parts.push(bytes);
        }while(offset<meta.size);
        if(!preview.isConnected||preview.open)return;
        const type=({png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",webp:"image/webp",gif:"image/gif"})[meta.name.split(".").pop().toLowerCase()];
        const blob=new Blob(parts,{type:type||"application/octet-stream"});
        previewUrl=URL.createObjectURL(blob);
        $("preview-name").textContent=meta.name+" · "+sizeText(meta.size);
        $("preview-image").hidden=!raster(blob);
        if(raster(blob))$("preview-image").src=previewUrl;
        $("download").hidden=false;
        $("download").href=previewUrl;
        $("download").download=meta.name;
        showNativeDialog(preview, { opener: open, initialFocus: $("preview-close") });
      }catch{toast(t("附件读取失败，请重新打开讨论室后重试。","Cannot read this attachment. Reopen the room to retry."));}
      finally{open.disabled=false;}
    };
    return open;
  }
  return {render,set,take:()=>selected,async payload(file){
    return {name:file.name,data:(await asData(file)).split(",")[1]};
  }};
}
