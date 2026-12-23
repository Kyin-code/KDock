import { showNativeDialog } from "./dialog-focus.js";

const maximum=8*1024*1024;
const sizeText=n=>n<1024?n+" B":n<1048576?Math.ceil(n/1024)+" KB":(n/1048576).toFixed(1)+" MB";
const raster=blob=>["image/png","image/jpeg","image/gif","image/webp"].includes(blob.type);
const asData=blob=>new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onerror=()=>reject(new Error("resource"));
  reader.onload=()=>resolve(reader.result);
  reader.readAsDataURL(blob);
});
export function mountResources({$,t,node,request,toast,draft}) {
  let selected=null, previewUrl;
  function set(file){
    if(file&&(!file.size||file.size>maximum)){toast(t("请选择 1 B 到 8 MB 的文件。","Choose a file between 1 B and 8 MB."));return;}
    selected=file;
    $("attachment").hidden=!file;
    $("file-name").textContent=file?file.name+" · "+sizeText(file.size):"";
    const thumb=$("file-thumb");
    thumb.hidden=true;
    thumb.removeAttribute("src");
    if(file&&raster(file))asData(file).then(src=>{if(selected===file){thumb.src=src;thumb.hidden=false;}}).catch(()=>{});
  }
  $("attach").onclick=()=>$("file").click();
  $("file").onchange=e=>{if(e.target.files.length)set(e.target.files[0]);e.target.value="";};
  $("file-clear").onclick=()=>set(null);
  function attach(e,list){
    if(!list?.length)return;
    e.preventDefault();
    if(list.length>1||selected)return toast(t("每条消息附一份文件。请先发送或移除当前附件。","Attach one file per message. Send or remove the current file first."));
    set(list[0]);
  }
  $("message").onpaste=e=>attach(e,e.clipboardData?.files);
  $("compose").ondragover=e=>{if(e.dataTransfer.types.includes("Files"))e.preventDefault();};
  $("compose").ondrop=e=>attach(e,e.dataTransfer.files);
  set(draft?.resource);
  const preview=$("preview");
  $("preview-close").onclick=()=>preview.close();
  preview.onclose=()=>{
    if(previewUrl)URL.revokeObjectURL(previewUrl);
    previewUrl=null;
    $("preview-image").removeAttribute("src");
    $("download").removeAttribute("href");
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
