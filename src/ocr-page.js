// Read-only OCR uses the native recognizer. Only explicit result actions leave this page.
if (typeof document !== "undefined" && document.head) {
  void import("./styles/ocr-page.css");
}

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const formats = new Map([["image/png","png"],["image/jpeg","jpg"],["image/jpg","jpg"],
  ["image/gif","gif"],["image/webp","webp"],["image/bmp","bmp"]]);

export function base64PngToBlob(dataBase64) {
  const b64 = String(dataBase64 ?? "").trim();
  if (!b64.length || b64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || b64.length % 4 ||
      /[^A-Za-z0-9+/=]/.test(b64) || /=/.test(b64.slice(0, -2)) || (/=.$/.test(b64) && !b64.endsWith("=="))) {
    throw Error("Invalid clipboard image data");
  }
  const expected = b64.length * 3 / 4 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  if (expected < 1 || expected > MAX_IMAGE_BYTES) throw Error("Invalid clipboard image size");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: "image/png" });
}

function isEditableElement(target) {
  if (!target || typeof target !== "object") return false;
  const tag = String(target.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || Boolean(target.isContentEditable);
}

function extractNativeImageFile(clipboardData) {
  if (!clipboardData) return null;
  const files = Array.from(clipboardData.files || []);
  const direct = files.find((f) => f && String(f.type || "").startsWith("image/"));
  if (direct) return direct;
  const items = Array.from(clipboardData.items || []);
  for (const item of items) {
    if (item && item.kind === "file" && String(item.type || "").startsWith("image/") && typeof item.getAsFile === "function") {
      const f = item.getAsFile();
      if (f) return f;
    }
  }
  return null;
}

function hasClipboardPlainText(clipboardData) {
  if (!clipboardData) return false;
  try {
    if (typeof clipboardData.getData === "function" && clipboardData.getData("text/plain")) return true;
  } catch (_) {}
  const types = Array.from(clipboardData.types || []);
  return types.includes("text/plain");
}

/**
 * Coordinates OCR clipboard pasting (REQ-20):
 * - Prefers WebView2 native `paste` image files when present.
 * - Falls back to `ocr_clipboard_image({ requestId })` on empty `paste`, suppressed `Ctrl+V` keydown,
 *   or explicit Paste Image toolbar click.
 * - Enforces single-consume `requestId` deduplication, re-entrancy lock, and active-page isolation
 *   (no double-trigger, no cross-page consumption).
 */
export function createOcrClipboardController({
  invoke,
  isPageActive = () => true,
  onNativeFile = () => {},
  onBase64Image = () => {},
  onEmpty = () => {},
  onError = () => {},
  makeRequestId,
  fallbackDelayMs = 40,
} = {}) {
  let disposed = false;
  let seq = 0;
  let pasteEpoch = 0;
  let inFlight = false;
  let activeRequestId = "";
  let fallbackTimer = null;
  const consumedIds = new Set();

  const nextId = () => {
    const raw = typeof makeRequestId === "function"
      ? String(makeRequestId(++seq) ?? "").trim()
      : `ocr-paste-${++seq}-${Date.now()}`;
    return raw.slice(0, 128);
  };

  const clearFallbackTimer = () => {
    if (fallbackTimer != null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const invalidate = () => {
    pasteEpoch += 1;
    clearFallbackTimer();
    inFlight = false;
    activeRequestId = "";
    return pasteEpoch;
  };

  const recordConsumed = (id) => {
    consumedIds.add(id);
    if (consumedIds.size > 64) {
      const oldest = consumedIds.values().next().value;
      if (oldest !== undefined) consumedIds.delete(oldest);
    }
  };

  async function pasteFromBackend(trigger = "button") {
    clearFallbackTimer();
    if (disposed || inFlight || !isPageActive()) {
      return { status: "ignored", trigger };
    }
    const requestId = nextId();
    if (!requestId || consumedIds.has(requestId)) {
      return { status: "duplicate", trigger, requestId };
    }
    const myEpoch = ++pasteEpoch;
    inFlight = true;
    activeRequestId = requestId;
    try {
      const res = await invoke("ocr_clipboard_image", { requestId });
      if (disposed || myEpoch !== pasteEpoch) {
        return { status: "stale", trigger, requestId };
      }
      if (!isPageActive()) {
        return { status: "inactive", trigger, requestId };
      }
      const respId = res && res.requestId != null ? String(res.requestId) : requestId;
      if (respId !== requestId || consumedIds.has(requestId)) {
        return { status: "stale", trigger, requestId };
      }
      recordConsumed(requestId);
      if (!res || !res.dataBase64) {
        onEmpty(trigger, requestId);
        return { status: "empty", trigger, requestId };
      }
      await onBase64Image(res.dataBase64, requestId);
      return { status: "loaded", trigger, requestId };
    } catch (error) {
      if (!disposed && myEpoch === pasteEpoch && isPageActive()) onError(error);
      return { status: "error", trigger, requestId, error };
    } finally {
      if (activeRequestId === requestId) {
        inFlight = false;
        activeRequestId = "";
      }
    }
  }

  function handlePaste(event) {
    if (disposed || event?.defaultPrevented || !isPageActive()) return "ignored";
    clearFallbackTimer();
    const file = extractNativeImageFile(event?.clipboardData);
    if (file) {
      // Native paste supersedes any scheduled keydown fallback or in-flight backend clipboard read.
      invalidate();
      event?.preventDefault?.();
      void onNativeFile(file);
      return "native";
    }
    if (isEditableElement(event?.target) && hasClipboardPlainText(event?.clipboardData)) {
      return "text-passthrough";
    }
    event?.preventDefault?.();
    void pasteFromBackend("paste");
    return "backend";
  }

  function handleKeydown(event) {
    if (disposed || event?.defaultPrevented || event?.repeat || !isPageActive()) return "ignored";
    const key = String(event?.key || "").toLowerCase();
    if (!(event?.ctrlKey || event?.metaKey) || event?.altKey || event?.shiftKey || key !== "v") {
      return "ignored";
    }
    if (isEditableElement(event?.target)) return "editable";
    clearFallbackTimer();
    const scheduledEpoch = pasteEpoch;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (!disposed && scheduledEpoch === pasteEpoch && isPageActive()) void pasteFromBackend("keydown");
    }, fallbackDelayMs);
    return "scheduled";
  }

  return {
    handlePaste,
    handleKeydown,
    pasteFromBackend,
    invalidate,
    isBusy: () => inFlight,
    hasConsumed: (id) => consumedIds.has(id),
    destroy() {
      disposed = true;
      invalidate();
    },
  };
}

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
    } else if (statusState.kind === "error") {
      const labels = {
        clipboardEmpty: ["剪贴板中没有图片，请重新截图或选择图片文件。", "No image found in clipboard. Capture again or choose a file."],
        clipboardFailed: ["无法读取剪贴板图片，请重新截图或选择 PNG/JPG 文件。","Cannot read the clipboard image. Capture again or choose a PNG/JPG file."],
        decode: ["图片解码失败，请选择有效的图片文件。","Cannot decode this image. Choose a valid image file."],
        imageData: ["图片数据无效，请选择其他图片。", "Invalid image data. Choose another image."],
        imageSize: ["图片大小须为 1 字节至 20 MiB。", "Image size must be 1 byte to 20 MiB."],
        unsupported: ["不支持的识别语言。", "Unsupported OCR language."],
        response: ["识别服务返回了无效结果。", "Invalid OCR response."],
      };
      status.textContent = labels[statusState.code] ? t(...labels[statusState.code]) : statusState.detail;
    } else if (statusState.kind === "raw") {
      status.textContent = statusState.text;
    } else {
      status.textContent = "";
    }
  };
  const setStatus = next => { statusState = next; renderStatus(); };
  const fail = e => {
    const detail = String(e?.message || e);
    const code = /^Invalid (clipboard )?image (size|length)|^1 B – 20 MiB/.test(detail) ? "imageSize"
      : /^Invalid (clipboard )?image data/.test(detail) ? "imageData"
      : detail === "Unsupported OCR language" ? "unsupported"
      : detail === "Invalid OCR response" ? "response" : "external";
    setStatus({ kind: "error", code, detail: code === "external" ? detail : "" });
    toast(status.textContent);
  };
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
  const isPageActive = () => {
    if (disposed || !page.getClientRects().length) return false;
    if (typeof page.closest === "function" && page.closest("[hidden]")) return false;
    const docTab = document.documentElement?.dataset?.tab;
    if (docTab && docTab !== "ocr") return false;
    if (document.querySelector(".kdmodal, .modal:not([hidden])")) return false;
    return true;
  };
  function clipboardFailure() {
    setStatus({kind:"error",code:"clipboardFailed"});
    toast(status.textContent);
  }
  let loadId = 0;
  const clipCtrl = createOcrClipboardController({
    invoke,
    isPageActive,
    onNativeFile: (file) => void load(file, { fromClipboard: true, native: true }),
    onBase64Image: async (b64) => {
      const blob = base64PngToBlob(b64);
      await load(blob, { fromClipboard: true });
    },
    onEmpty: () => {
      setStatus({ kind: "error", code: "clipboardEmpty" });
      toast(status.textContent);
    },
    onError: () => clipboardFailure(),
  });
  const pasteBtn = button("粘贴图片","Paste image",() => clipCtrl.pasteFromBackend("button"));
  pasteBtn.setAttribute("data-ocr-paste","1");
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
  function reset({ invalidatePaste = true } = {}) {
    revision++;
    loadId++;
    if (invalidatePaste) clipCtrl.invalidate();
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
  async function load(file, { fromClipboard = false, native = false } = {}) {
    if (!file || disposed) return;
    if (!fromClipboard) clipCtrl.invalidate();
    const id = ++loadId;
    const current = () => id === loadId && !disposed && (!fromClipboard || isPageActive());
    let pendingUrl = "";
    const candidate = node("img","ocr-preview");
    try {
      if (typeof file === "string") {
        const loaded = await invoke("bg_load_image",{path:file});
        if (!current()) return;
        candidate.src = imageDataUrl(loaded);
      } else {
        imageExtension(file);
        candidate.src = pendingUrl = URL.createObjectURL(file);
      }
      await candidate.decode();
      if (!current()) return;
      // Only commit a new source once its pixels are readable.
      revision++;
      busy = false;
      const previousUrl = url;
      image.src = candidate.src;
      url = pendingUrl;
      pendingUrl = "";
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      source = file;
      text.value = picker.value = "";
      hint.hidden = true;
      image.hidden = false;
      setStatus({kind:"raw",text:candidate.naturalWidth + " × " + candidate.naturalHeight});
      update();
    } catch (error) {
      if (!current()) return;
      if (native) await clipCtrl.pasteFromBackend("native-decode");
      else if (fromClipboard) clipboardFailure();
      else if (error?.name === "EncodingError") {
        setStatus({kind:"error",code:"decode"});
        toast(status.textContent);
      } else fail(error);
    } finally {
      if (pendingUrl) URL.revokeObjectURL(pendingUrl);
    }
  }
  const paste = event => { clipCtrl.handlePaste(event); };
  const keydown = event => { clipCtrl.handleKeydown(event); };
  picker.onchange = () => load(picker.files?.[0]);
  drop.ondragover = e => e.preventDefault();
  drop.ondrop = e => { e.preventDefault(); void load(e.dataTransfer?.files?.[0]); };
  document.addEventListener("paste",paste);
  document.addEventListener("keydown",keydown);
  let tabObserver = null;
  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    tabObserver = new MutationObserver(() => {
      const docTab = document.documentElement?.dataset?.tab;
      if (docTab && docTab !== "ocr") { ++loadId; clipCtrl.invalidate(); }
    });
    tabObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-tab"] });
  }
  text.oninput = update;
  const spacer = node("span","ocr-toolbar-spacer");
  bar.append(choose,pasteBtn,picker,lang,run,spacer,clipboard,save,send,clear);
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
  return {load, pasteFromClipboard:() => clipCtrl.pasteFromBackend("button"), onShow:onLangChange, onLangChange, destroy() {
    disposed = true;
    tabObserver?.disconnect();
    tabObserver = null;
    clipCtrl.destroy();
    document.removeEventListener("paste",paste);
    document.removeEventListener("keydown",keydown);
    reset();
    page.remove();
  }};
}
