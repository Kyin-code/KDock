// Tabs keep paths and page positions only. Dispose decoded document data on switch.
const $ = id => document.getElementById(id);
function csv(text) {
  const table = document.createElement("table");
  let field = "", cells = [], quoted = false;
  for (let i = 0; i <= text.length && table.rows.length < 200; i++) {
    const c = text[i] ?? "\n";
    if (c === '"') {
      if (quoted && text[i+1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (c === "," || c === "\n")) {
      if (cells.length < 40) cells.push(field.replace(/\r$/, ""));
      field = "";
      if (c === "\n") {
        if (cells.length > 1 || cells[0]) {
          const row = table.insertRow();
          for (const value of cells) row.insertCell().textContent = value;
        }
        cells = [];
      }
    } else field += c;
  }
  return table;
}

export function bindPreview({api, tr, state, edit}) {
  let generation = 0, release, selected, activeText;
  const body = $("dock-preview"), bar = $("dock-pages"), tabs = $("dock-files");
  const action = (label, fn) => {
    const el = document.createElement("button");
    el.className = "btn small";
    el.textContent = label;
    el.onclick = () => Promise.resolve().then(fn).catch(e=>api.toast(String(e)));
    return el;
  };
  function clear() {
    generation++;
    release?.();
    release = selected = activeText = null;
    body.replaceChildren();
    bar.replaceChildren();
    tabs.replaceChildren();
    $("dock-file-edit").hidden = $("dock-file-refresh").hidden = true;
  }
  function add(s, doc) {
    s.docs ??= [];
    const existing = s.docs.find(d => d.kind !== "viz" && d.path === doc.path && d.local === doc.local);
    if (existing) existing.page = doc.page;
    else {
      if (s.docs.length >= 12) s.docs.shift();
      s.docs.push(doc);
    }
    s.doc = existing || doc;
    if (s === state() && s.view === "preview") void render(true);
  }
  function addVisualization(s, { title = "", rawConfig = "", sessionId = "" } = {}) {
    s.docs ??= [];
    const raw = typeof rawConfig === "string" ? rawConfig : JSON.stringify(rawConfig ?? {});
    const cleanTitle = String(title || "").trim() || tr("可视化图表", "Visualization");
    const existing = s.docs.find(d => d.kind === "viz" && d.rawConfig === raw);
    const item = existing || { kind: "viz", title: cleanTitle, rawConfig: raw, sessionId: String(sessionId || "") };
    if (!existing) {
      if (s.docs.length >= 12) s.docs.shift();
      s.docs.push(item);
    } else if (cleanTitle) {
      existing.title = cleanTitle;
    }
    s.doc = item;
    if (s === state() && s.view === "preview") void render(true);
    return item;
  }
  $("dock-file-open").onclick = async () => {
    const s = state();
    try {
      const file = await api.dlgOpen({directory:false,multiple:false});
      const path = typeof file === "string" ? file : file?.path;
      if (path && s === state()) add(s,{path,local:true,page:1});
    } catch(e) { api.toast(String(e)); }
  };
  $("dock-file-refresh").onclick = ()=>render(true);
  $("dock-file-edit").onclick = () => {
    if (activeText != null && selected) edit(selected.path.split(/[\\/]/).pop(),activeText);
  };
  async function render(force=false) {
    const s = state(), doc = s.doc;
    if (s.view !== "preview") { if (selected) clear(); return; }
    if (!force && selected && doc === selected) return;
    clear();
    const rev = generation;
    if (!doc) {
      body.textContent = tr("打开本地文件，或让 Agent 展示工作区文件。\n\nMarkdown · CSV · PDF · Office · 图片 · 代码",
        "Open a local file or ask Agent to show a workspace file.\n\nMarkdown · CSV · PDF · Office · Images · Code");
      return;
    }
    selected = doc;
    for (const d of s.docs) {
      const group = document.createElement("div");
      const tabLabel = d.kind === "viz"
        ? (d.title || tr("可视化图表", "Visualization"))
        : d.path.split(/[\\/]/).pop();
      const button = action(tabLabel,()=>{ s.doc=d; return render(); });
      button.title = d.kind === "viz" ? tabLabel : d.path;
      const close = action("×",()=>{
        const i = s.docs.indexOf(d);
        s.docs.splice(i,1);
        if (s.doc===d) s.doc=s.docs[Math.min(i,s.docs.length-1)];
        return render(true);
      });
      close.setAttribute("aria-label",tr("关闭 ","Close ")+button.textContent);
      group.classList.toggle("active",d===doc);
      group.append(button,close);
      tabs.append(group);
    }
    const on = tabs.querySelector(".active");
    if (on) tabs.scrollLeft += on.getBoundingClientRect().left-tabs.getBoundingClientRect().left;
    if (doc.kind === "viz") {
      const mount = document.createElement("div");
      mount.className = "agvizmount agviz-workbench";
      mount.dataset.viz = encodeURIComponent(doc.rawConfig || "");
      mount.dataset.session = doc.sessionId || api.meta()?.id || "";
      body.replaceChildren(mount);
      try {
        const { renderVisualization } = await import("./agent-visualize.js");
        if (generation !== rev) return;
        renderVisualization(mount);
      } catch (e) {
        if (generation === rev) body.textContent = String(e);
      }
      return;
    }
    $("dock-file-refresh").hidden = false;
    body.textContent = tr("读取中…","Loading…");
    try {
      const bytes = new Uint8Array(doc.local ? await api.readFile(doc.path) :
        await api.invoke("inspector_file",{sessionId:api.meta()?.id,path:doc.path}));
      if (generation!==rev) return;
      if (bytes.length>24*1024*1024) throw Error(tr("文件超过 24 MiB","File exceeds 24 MiB"));
      const ext = doc.path.split(".").pop().toLowerCase();
      if (/^(png|jpe?g|gif|svg|webp|bmp|avif)$/.test(ext)) {
        const img = document.createElement("img");
        // KDock permits data: images but intentionally excludes blob: from img-src.
        const reader = new FileReader();
        release = ()=>reader.abort();
        reader.onload = ()=>{ if (generation===rev) img.src = reader.result; };
        img.alt = doc.path;
        reader.readAsDataURL(new Blob([bytes],{type:"image/"+({svg:"svg+xml",jpg:"jpeg"}[ext]||ext)}));
        body.replaceChildren(img);
        return;
      }
      if (/^(docx|xlsx|pptx|pdf)$/.test(ext)) {
        const {openPdf,paintPdf,officePages} = await import("./agent-documents.js");
        if (generation!==rev) return;
        const pdf = ext==="pdf" ? await openPdf(bytes) : null;
        if (generation!==rev) { await pdf?.destroy(); return; }
        release = ()=>pdf?.destroy();
        const pages = pdf ? null : officePages(bytes,ext);
        const count = pdf?.numPages || pages.length;
        const label = document.createElement("span");
        const go = async page=>{
          doc.page = Math.min(count,Math.max(1,page));
          const target = doc.page;
          label.textContent = target+" / "+count;
          const pageEl = pdf ? await paintPdf(await pdf.getPage(target)) : document.createElement("pre");
          if (!pdf) pageEl.textContent = pages[target-1]();
          if (rev===generation && target===doc.page) { body.replaceChildren(pageEl); body.scrollTop=0; }
        };
        bar.append(action("‹",()=>go(doc.page-1)),label,action("›",()=>go(doc.page+1)));
        await go(doc.page);
        return;
      }
      const limit = 256*1024;
      if (bytes.subarray(0,4096).includes(0)) throw Error(tr("暂不支持此二进制格式","Unsupported binary file"));
      const value = new TextDecoder().decode(bytes.subarray(0,limit));
      if (bytes.length<=limit) {
        activeText=value;
        $("dock-file-edit").hidden=false;
      } else bar.textContent=tr("只预览前 256 KiB","First 256 KiB");
      if (ext==="csv") {
        bar.append(tr(" · 最多 200 行 × 40 列"," · Up to 200 rows × 40 columns"));
        body.replaceChildren(csv(value));
      } else if (ext==="md" || ext==="markdown") {
        const div=document.createElement("div");
        div.className="agmd";
        div.innerHTML=api.markdown(value);
        // Block elements already have their own spacing. Preserve blank lines in prose.
        for (const node of div.childNodes) {
          if (node.nodeType!==Node.TEXT_NODE) continue;
          if (node.previousSibling?.matches?.("div,table,pre,hr")) node.data=node.data.replace(/^\n+/, "");
          if (node.nextSibling?.matches?.("div,table,pre,hr")) node.data=node.data.replace(/\n+$/, "");
        }
        body.replaceChildren(div);
      } else body.textContent=value;
    } catch(e) { if (generation===rev) body.textContent=String(e); }
  }
  return {add,addVisualization,render,clear};
}
