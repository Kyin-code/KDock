import { imageDataUrl } from "./ocr-page.js";

const NS = "http://www.w3.org/2000/svg";
const clamp = (x,min,max) => Math.min(max,Math.max(min,x));

export function annotationPoint(clientX,clientY,box,width,height) {
  if (![clientX,clientY,box.left,box.top,box.width,box.height,width,height].every(Number.isFinite)
      || Math.min(box.width,box.height,width,height) <= 0) throw Error("Invalid canvas");
  return {
    x:clamp(Math.floor((clientX - box.left) / box.width * width),0,width - 1),
    y:clamp(Math.floor((clientY - box.top) / box.height * height),0,height - 1),
  };
}

export function annotationMark(id,type,start,end) {
  if (!["point","rect","arrow"].includes(type)) throw Error("Invalid mark");
  let {x,y} = start, {x:x2,y:y2} = type === "point" ? start : end;
  if (type === "rect") {
    if (x2 < x) [x,x2] = [x2,x];
    if (y2 < y) [y,y2] = [y2,y];
    if (x === x2 || y === y2) return null;
  }
  if (type === "arrow" && x === x2 && y === y2) return null;
  return {id,type,x,y,x2,y2,comment:""};
}

export function annotationPages(args) {
  const paths = args?.images ?? (args?.image_path ? [args.image_path] : []);
  if (!Array.isArray(paths) || !paths.length || paths.length > 16 ||
      paths.some(p => typeof p !== "string" || !p.trim() || p.includes("\0"))) throw Error("Expected 1–16 images");
  return paths.map(path => ({path,width:0,height:0,annotations:[]}));
}

export function visualFeedback(images,comment) {
  if (!images.length || images.some(page => !page.width || !page.height)) throw Error("Missing image dimensions");
  return {schemaVersion:"kdock-visual-feedback-1",images,comment};
}

function svgElement(tag, attributes) {
  const el = document.createElementNS(NS,tag);
  for (const [key,value] of Object.entries(attributes)) el.setAttribute(key,String(value));
  return el;
}

function drawMark(svg, mark, scale, selected) {
  const {x,y,x2,y2,id,type} = mark;
  const color = selected ? "#ffac30" : "#32cbff";
  const group = svgElement("g",{"data-id":id});
  const pen = {stroke:color,"stroke-width":2.5 * scale,fill:"none","stroke-linecap":"round"};
  if (type === "rect") {
    group.append(svgElement("rect",{...pen,x,y,width:x2-x,height:y2-y,fill:color,"fill-opacity":0.14}));
  } else if (type === "arrow") {
    const angle = Math.atan2(y2-y,x2-x);
    const head = a => [x2 - 13 * scale * Math.cos(a),y2 - 13 * scale * Math.sin(a)].join(",");
    group.append(svgElement("line",{...pen,x1:x,y1:y,x2,y2}),
      svgElement("polygon",{fill:color,points:[head(angle-.45),x2+","+y2,head(angle+.45)].join(" ")}));
  }
  group.append(svgElement("circle",{cx:x,cy:y,r:11*scale,fill:color,stroke:"#132337","stroke-width":scale}));
  const number = svgElement("text",{x,y,fill:"#101824","text-anchor":"middle","dominant-baseline":"central",
    "font-weight":"700","font-size":(id > 99 ? 9 : 12) * scale});
  number.textContent = id;
  group.append(number);
  svg.append(group);
}

export async function annotateImages(args,{invoke,loadImage,signal,
  english = () => document.documentElement.dataset.lang === "en"} = {}) {
  const abort = () => new DOMException("Annotation cancelled","AbortError");
  if (signal?.aborted) throw abort();
  const pages = annotationPages(args);
  const t = (zh,en) => (typeof english === "function" ? english() : english) ? en : zh;
  const read = loadImage || (path => invoke("bg_load_image",{path}));
  const make = (tag,cls,text) => {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const button = (text,click) => {
    const btn = make("button","btn small",text);
    btn.type = "button";
    btn.onclick = click;
    return btn;
  };
  return new Promise((resolve,reject) => {
    const previous = document.activeElement;
    const modal = make("div","kdmodal va-modal"), dialog = make("section","va-dialog");
    const tools = make("div","va-toolbar"), body = make("div","va-body"), foot = make("div","va-footer");
    const stage = make("div","va-stage"), canvas = make("div","va-canvas");
    const side = make("aside","va-sidebar"), list = make("div","va-list");
    const title = make("strong","va-title",String(args.title || t("图片标注","Image feedback")).slice(0,256));
    const prompt = make("p","va-prompt",String(args.prompt || "").slice(0,4096));
    const select = make("select","va-images"), status = make("span","va-status");
    const note = make("textarea","va-note"), general = make("textarea","va-general");
    const svg = svgElement("svg",{class:"va-svg",width:"100%",height:"100%",preserveAspectRatio:"none"});
    let index = 0, selected = null, nextId = 1, mode = "point", drag, image;
    let revision = 0, disposed = false, loading = false, saving = false;
    const modes = new Map([["point",t("点选","Point")],["rect",t("框选","Box")],["arrow",t("移动箭头","Move arrow")]]);
    const page = () => pages[index];
    const limit = 200;
    const remove = button(t("删除标注","Delete mark"),() => {
      if (!selected) return;
      page().annotations = page().annotations.filter(mark => mark !== selected);
      selected = null;
      refresh();
    });
    const retry = button(t("重试","Retry"),() => show(index));
    const cancel = button(t("取消","Cancel"),() => finish());
    cancel.dataset.cancel = "";
    const done = button(t("完成","Done"),submit);
    done.classList.add("primary");
    const observer = new ResizeObserver(draw);
    const timeout = setTimeout(() => finish(),clamp(Number(args.timeout_s) || 300,5,600)*1000);
    const onAbort = () => finish();
    function finish(result) {
      if (disposed) return;
      disposed = true;
      revision++;
      clearTimeout(timeout);
      observer.disconnect();
      document.removeEventListener("keydown",key,true);
      signal?.removeEventListener("abort",onAbort);
      image?.removeAttribute("src");
      modal.remove();
      if (previous?.isConnected) previous.focus?.({preventScroll:true});
      if (result) resolve(result);
      else reject(abort());
    }
    function key(e) {
      if (e.isComposing || !modal.isConnected) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish();
      } else if (e.key === "Tab") {
        const nodes = [...dialog.querySelectorAll("button,select,textarea")].filter(el => !el.disabled && !el.hidden);
        if (document.activeElement === (e.shiftKey ? nodes[0] : nodes.at(-1))) {
          e.preventDefault();
          (e.shiftKey ? nodes.at(-1) : nodes[0]).focus();
        }
      }
    }
    function draw() {
      if (disposed || loading || !image) return;
      const width = svg.getBoundingClientRect().width;
      if (!width) return;
      const scale = page().width / width;
      svg.replaceChildren();
      for (const mark of page().annotations) drawMark(svg,mark,scale,mark === selected);
      if (drag?.draft) drawMark(svg,drag.draft,scale,true);
    }
    function refresh() {
      list.replaceChildren();
      for (const mark of page().annotations) {
        const entry = button("#" + mark.id + "  " + modes.get(mark.type) + "  (" + mark.x + ", " + mark.y + ")",() => {
          selected = mark;
          refresh();
          note.focus();
        });
        entry.title = mark.comment;
        entry.setAttribute("aria-pressed",String(selected === mark));
        entry.classList.toggle("active",selected === mark);
        list.append(entry);
      }
      remove.disabled = note.disabled = !selected || saving;
      note.value = selected?.comment || "";
      select.disabled = general.disabled = saving;
      done.disabled = saving || loading || !image;
      draw();
    }
    async function decode(item) {
      const raw = await read(item.path);
      if (disposed) throw abort();
      const img = make("img","va-image va-img");
      img.alt = "";
      img.draggable = false;
      img.src = imageDataUrl(raw);
      await img.decode();
      if (disposed) throw abort();
      if (!img.naturalWidth || !img.naturalHeight) throw Error(t("图片无法解码","Cannot decode image"));
      if (item.width && (item.width !== img.naturalWidth || item.height !== img.naturalHeight))
        throw Error(t("图片尺寸已变化，请取消后重试。","Image dimensions changed. Cancel and retry."));
      item.width = img.naturalWidth;
      item.height = img.naturalHeight;
      return img;
    }
    async function show(next) {
      if (disposed || saving) return;
      const id = ++revision;
      index = next;
      drag = selected = null;
      image?.removeAttribute("src");
      image = null;
      canvas.hidden = true;
      retry.hidden = true;
      loading = true;
      status.textContent = t("正在载入图片…","Loading image…");
      refresh();
      try {
        const img = await decode(page());
        if (id !== revision) return;
        image = img;
        canvas.replaceChildren(image,svg);
        canvas.hidden = false;
        // The image is the only in-flow child. Its intrinsic ratio and the CSS size limits
        // define the canvas; the absolute SVG covers exactly that box at any UI zoom.
        svg.setAttribute("viewBox","0 0 " + page().width + " " + page().height);
        status.textContent = t("点击添加点，拖动绘制框或移动箭头。","Click to mark a point or drag a box or arrow.");
      } catch (e) {
        if (id !== revision) return;
        retry.hidden = false;
        status.textContent = String(e?.message || e);
      } finally {
        if (id === revision) { loading = false; refresh(); }
      }
    }
    async function submit() {
      if (loading || saving || disposed || !image) return;
      saving = true;
      drag = null;
      refresh();
      try {
        // Decode unvisited images sequentially, retaining only dimensions for the response.
        for (const item of pages) {
          if (disposed) return;
          if (!item.width) {
            status.textContent = t("正在核对图片…","Checking images…");
            const img = await decode(item);
            img.removeAttribute("src");
          }
        }
        finish(visualFeedback(pages,general.value));
      } catch (e) {
        if (disposed) return;
        saving = false;
        status.textContent = String(e?.message || e);
        refresh();
      }
    }
    function point(e) {
      return annotationPoint(e.clientX,e.clientY,svg.getBoundingClientRect(),page().width,page().height);
    }
    svg.onpointerdown = e => {
      if (!image || loading || saving || e.button !== 0 || !e.isPrimary || drag) return;
      const existing = Number(e.target.closest("[data-id]")?.dataset.id);
      if (existing) {
        selected = page().annotations.find(mark => mark.id === existing);
        refresh();
        note.focus();
        return;
      }
      if (nextId > limit) {
        status.textContent = t("已达到 200 个标注上限","Maximum of 200 marks reached");
        return;
      }
      drag = {pointer:e.pointerId,start:point(e),mode};
      svg.setPointerCapture(e.pointerId);
      e.preventDefault();
    };
    svg.onpointermove = e => {
      if (drag?.pointer !== e.pointerId) return;
      drag.draft = annotationMark(nextId,drag.mode,drag.start,point(e));
      draw();
    };
    svg.onpointerup = e => {
      if (drag?.pointer !== e.pointerId) return;
      const mark = annotationMark(nextId,drag.mode,drag.start,point(e));
      drag = null;
      if (mark) {
        selected = mark;
        nextId++;
        page().annotations.push(mark);
        refresh();
        note.focus({preventScroll:true});
        list.lastElementChild?.scrollIntoView({block:"nearest"});
      } else draw();
    };
    svg.onlostpointercapture = svg.onpointercancel = e => {
      if (drag?.pointer === e.pointerId) { drag = null; draw(); }
    };
    Object.assign(svg.style,{position:"absolute",inset:"0",touchAction:"none",cursor:"crosshair"});
    status.setAttribute("role","status");
    modal.setAttribute("role","dialog");
    modal.setAttribute("aria-modal","true");
    modal.setAttribute("aria-label",title.textContent);
    select.setAttribute("aria-label",t("切换图片","Switch image"));
    for (const [n,item] of pages.entries()) {
      const option = make("option","",(n+1) + " / " + pages.length + " · " + item.path.split(/[\\/]/).pop());
      option.value = String(n);
      select.append(option);
    }
    select.onchange = () => show(select.selectedIndex);
    note.placeholder = t("为选中标注补充说明","Describe the selected mark");
    general.placeholder = t("全局意见","Overall feedback");
    for (const el of [note,general]) {
      el.setAttribute("aria-label",el.placeholder);
      el.maxLength = el === note ? 1000 : 4000;
    }
    note.oninput = () => { if (selected) selected.comment = note.value; };
    tools.append(title, select);
    for (const [kind,label] of modes) {
      const tool = button(label,() => {
        mode = kind;
        for (const child of tools.querySelectorAll("[data-mode]")) {
          child.classList.toggle("active",child === tool);
          child.setAttribute("aria-pressed",String(child === tool));
        }
      });
      tool.dataset.mode = kind;
      tool.classList.toggle("active",kind === mode);
      tool.setAttribute("aria-pressed",String(kind === mode));
      tools.append(tool);
    }
    stage.append(canvas);
    side.append(prompt,list,note,remove,general);
    body.append(stage,side);
    foot.append(status,retry,cancel,done);
    dialog.append(tools,body,foot);
    modal.append(dialog);
    (document.getElementById("ui-root") || document.body).append(modal);
    signal?.addEventListener("abort",onAbort,{once:true});
    document.addEventListener("keydown",key,true);
    observer.observe(canvas);
    select.focus();
    void show(0);
  });
}
