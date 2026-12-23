// Read-only OCR uses the native recognizer. Only explicit result actions leave this page.
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const formats = new Map([["image/png","png"],["image/jpeg","jpg"],["image/jpg","jpg"],
  ["image/gif","gif"],["image/webp","webp"],["image/bmp","bmp"]]);

export function imageDataUrl(info) {
  const {mime,b64,size} = info || {};
  if (!formats.has(mime) || typeof b64 !== "string" || !b64.length ||
      b64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || b64.length % 4 ||
      /[^A-Za-z0-9+/=]/.test(b64) || /=/.test(b64.slice(0,-2)) || /=.$/.test(b64) && !b64.endsWith("==")) {
    throw Error("Invalid image data");
  }
  const bytes = b64.length * 3 / 4 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  if (bytes > MAX_IMAGE_BYTES || bytes !== size) throw Error("Invalid image size (maximum 20 MiB)");
  return "data:" + mime + ";base64," + b64;
}

export function imageExtension(file) {
  const ext = formats.get(file?.type) || (!file?.type && file?.name?.split(".").pop()?.toLowerCase());
  if (!["png","jpg","jpeg","gif","webp","bmp"].includes(ext)) throw Error("PNG / JPEG / BMP / GIF / WebP");
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_IMAGE_BYTES) throw Error("1 B – 20 MiB");
  return ext;
}

export async function recognizeImage(invoke, source, lang = "auto") {
  if (!["auto","zh","en"].includes(lang)) throw Error("Unsupported OCR language");
  let result;
  if (typeof source === "string" && source.trim()) {
    result = await invoke("ocr_file",{path:source,lang});
  } else {
    const ext = imageExtension(source);
    const bytes = new Uint8Array(await source.arrayBuffer());
    if (bytes.length !== source.size) throw Error("Invalid image length");
    const chunks = [];
    // Multiples of 3 allow independently encoded chunks without interleaved padding.
    for (let i = 0; i < bytes.length; i += 24576) {
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(i,i + 24576))));
    }
    result = await invoke("ocr_bytes",{dataBase64:chunks.join(""),ext,lang});
  }
  if (typeof result?.text !== "string") throw Error("Invalid OCR response");
  return {text:result.text,language:String(result.language || lang),
    lines:result.line_count ?? result.lineCount ?? (result.text ? result.text.split(/\r?\n/).length : 0),
    ms:result.elapsed_ms ?? result.elapsedMs ?? 0};
}

export function createOcrPage({root = document.getElementById("ocr-page"), invoke,
  chooseFile, saveText, sendToAgent, english = () => document.documentElement.dataset.lang === "en",
  toast = () => {}, copy = value => navigator.clipboard.writeText(value)}) {
  const t = (zh,en) => (typeof english === "function" ? english() : english) ? en : zh;
  const node = (tag, cls) => {
    const el = document.createElement(tag);
    el.className = cls;
    return el;
  };
  const labels = [];
  const label = (el,zh,en) => { labels.push(() => { el.textContent = t(zh,en); }); return el; };
  const page = node("section","ocr-root"), bar = node("div","ocr-toolbar"), body = node("div","ocr-body");
  const drop = node("div","ocr-drop"), image = node("img","ocr-preview"), hint = node("span","ocr-hint");
  const result = node("section","ocr-result"), text = node("textarea","ocr-text");
  const lang = node("select","ocr-lang"), picker = node("input","ocr-picker"), status = node("div","ocr-status");
  let revision = 0, source = null, url = "", busy = false, disposed = false;
  let statusState = {kind:"none"};
  const renderStatus = () => {
    if (statusState.kind === "busy") {
      status.textContent = t("识别中…","Recognizing…");
    } else if (statusState.kind === "result") {
      status.textContent = [statusState.language,statusState.lines + t(" 行"," lines"),statusState.ms + " ms"].join(" · ");
    } else if (statusState.kind === "empty") {
      status.textContent = t("未识别到文字，请换一张更清晰的图片。","No text found. Try a clearer image.");
    } else if (statusState.kind === "raw") {
      status.textContent = statusState.text;
    } else {
      status.textContent = "";
    }
  };
  const setStatus = next => { statusState = next; renderStatus(); };
  const fail = e => { setStatus({kind:"raw",text:String(e?.message || e)}); toast(status.textContent); };
  const button = (zh,en,fn) => {
    const btn = label(node("button","btn small"),zh,en);
    btn.type = "button";
    btn.onclick = async () => { try { await fn(); } catch (error) { if (!disposed) fail(error); } };
    return btn;
  };
  for (const [value,zh,en] of [["auto","自动","Auto"],["zh","中文","Chinese"],["en","英文","English"]]) {
    const option = label(node("option",""),zh,en);
    option.value = value;
    lang.append(option);
  }
  lang.value = "auto";
  picker.type = "file";
  picker.hidden = true;
  picker.accept = [...formats.keys()].join(",");
  image.hidden = true;
  image.alt = "";
  status.setAttribute("role","status");
  label(hint,"拖入图片或按 Ctrl+V 粘贴截图 · 最大 20 MiB","Drop an image or paste a screenshot with Ctrl+V · 20 MiB max");
  const choose = button("选择图片","Choose image",async () => {
    if (!chooseFile) return picker.click();
    const selected = await chooseFile({multiple:false,directory:false,
      filters:[{name:"Images",extensions:["png","jpg","jpeg","gif","webp","bmp"]}]});
    if (selected && !disposed) await load(typeof selected === "string" || selected instanceof Blob ? selected : selected.path);
  });
  const run = button("识别文字","Recognize",async () => {
    if (busy || !source) return;
    const id = ++revision;
    busy = true;
    text.value = "";
    setStatus({kind:"busy"});
    update();
    try {
      const data = await recognizeImage(invoke,source,lang.value);
      if (id !== revision) return;
      text.value = data.text;
      setStatus(data.text
        ? {kind:"result",language:data.language,lines:data.lines,ms:data.ms}
        : {kind:"empty"});
    } catch (error) { if (id === revision) fail(error); }
    finally { if (id === revision) { busy = false; update(); } }
  });
  run.classList.add("primary");
  const clipboard = button("复制","Copy",async () => {
    await copy(text.value);
    toast(t("已复制","Copied"));
  });
  const save = button("保存 TXT","Save TXT",async () => {
    if (saveText) return saveText(text.value,"ocr.txt");
    const link = node("a","");
    link.href = URL.createObjectURL(new Blob([text.value],{type:"text/plain;charset=utf-8"}));
    link.download = "ocr.txt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),1000);
  });
  const send = button("发送到 Agent","Send to Agent",() => sendToAgent?.(text.value));
  const clear = button("清空","Clear",reset);
  function update() {
    run.disabled = busy || !source;
    lang.disabled = busy;
    text.readOnly = busy;
    clipboard.disabled = save.disabled = busy || !text.value;
    send.disabled = clipboard.disabled || !sendToAgent;
    page.setAttribute("aria-busy",String(busy));
  }
  function reset() {
    revision++;
    source = null;
    busy = false;
    if (url) URL.revokeObjectURL(url);
    url = "";
    image.removeAttribute("src");
    image.hidden = true;
    hint.hidden = false;
    text.value = picker.value = "";
    setStatus({kind:"none"});
    update();
  }
  async function load(file) {
    if (!file || disposed) return;
    reset();
    const id = revision;
    try {
      let src;
      if (typeof file === "string") {
        const loaded = await invoke("bg_load_image",{path:file});
        if (id !== revision) return;
        src = imageDataUrl(loaded);
      } else {
        imageExtension(file);
        src = url = URL.createObjectURL(file);
      }
      image.src = src;
      await image.decode();
      if (id !== revision) return;
      source = file;
      hint.hidden = true;
      image.hidden = false;
      setStatus({kind:"raw",text:image.naturalWidth + " × " + image.naturalHeight});
      update();
    } catch (error) {
      if (id !== revision) return;
      reset();
      fail(error);
    }
  }
  const paste = event => {
    if (event.defaultPrevented || !page.getClientRects().length ||
        document.querySelector(".kdmodal, .modal:not([hidden])")) return;
    const file = Array.from(event.clipboardData?.files || []).find(f => f.type.startsWith("image/"));
    if (file) { event.preventDefault(); void load(file); }
  };
  picker.onchange = () => load(picker.files?.[0]);
  drop.ondragover = e => e.preventDefault();
  drop.ondrop = e => { e.preventDefault(); void load(e.dataTransfer?.files?.[0]); };
  document.addEventListener("paste",paste);
  text.oninput = update;
  bar.append(choose,picker,lang,run,clear,clipboard,save,send);
  drop.append(image,hint);
  result.append(text);
  body.append(drop,result);
  page.append(bar,body,status);
  root.replaceChildren(page);
  function onLangChange() {
    for (const apply of labels) apply();
    text.placeholder = t("识别结果可在此编辑","Edit recognized text here");
    text.setAttribute("aria-label",text.placeholder);
    lang.setAttribute("aria-label",t("识别语言","Recognition language"));
    renderStatus();
  }
  onLangChange();
  update();
  return {load, onShow:onLangChange, onLangChange, destroy() {
    disposed = true;
    document.removeEventListener("paste",paste);
    reset();
    page.remove();
  }};
}
