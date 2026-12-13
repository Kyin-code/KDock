// Local readers shared by the attachment inspector and workspace_read.
import { invoke } from "@tauri-apps/api/core";
import { Unzip, UnzipInflate, strFromU8 } from "fflate";

const t = (zh, en) => document.documentElement.dataset.lang === "en" ? en : zh;
const all = (node, tag) => Array.from(node.getElementsByTagNameNS("*", tag));
const text = node => all(node, "t").map(x => x.textContent).join("");
const MAX_XML = 24 * 1024 * 1024;

function xmlParts(bytes) {
  // Stream only the selected parts and count actual expanded bytes.
  const parts = new Map();
  let expanded = 0, entries = 0;
  const zip = new Unzip(file => {
    if (++entries > 4096) throw Error("Too many ZIP entries");
    if (!/^(word\/document|xl\/(workbook|sharedStrings|worksheets\/sheet\d+)|ppt\/(presentation|slides\/slide\d+))\.xml$|^(xl\/_rels\/workbook|ppt\/_rels\/presentation)\.xml\.rels$/.test(file.name)) return;
    if (parts.has(file.name) || file.originalSize > MAX_XML) throw Error("Invalid Office archive");
    const blocks = [];
    let size = 0;
    file.ondata = (error, chunk, done) => {
      if (error) throw error;
      if ((expanded += chunk.length) > MAX_XML) throw Error("Office XML exceeds 24 MiB");
      size += chunk.length;
      blocks.push(chunk.slice());
      if (done) {
        const data = new Uint8Array(size);
        let i = 0;
        for (const block of blocks) { data.set(block, i); i += block.length; }
        parts.set(file.name, data);
      }
    };
    file.start();
  });
  zip.register(UnzipInflate);
  for (let i = 0; i < bytes.length; i += 4096) zip.push(bytes.subarray(i,i+4096), i+4096 >= bytes.length);
  return {
    keys: [...parts.keys()],
    get(name) {
      if (!parts.has(name)) return null;
      const src = strFromU8(parts.get(name));
      if (/<!DOCTYPE|<!ENTITY/i.test(src)) throw Error("Unsupported XML declarations");
      const xml = new DOMParser().parseFromString(src,"application/xml");
      if (xml.querySelector("parsererror")) throw Error("Invalid XML: " + name);
      return xml;
    },
  };
}

export function officePages(bytes, kind) {
  const parts = xmlParts(bytes);
  if (kind === "docx") {
    const xml = parts.get("word/document.xml");
    if (!xml) throw Error("Missing word/document.xml");
    const lines = [];
    const rowIndices = new Map(), cellIndices = new Map();
    for (const p of all(xml,"p")) {
      const v = text(p).trim();
      if (!v) continue;
      const cell = p.parentElement?.localName === "tc" ? p.parentElement : null;
      const row = cell?.parentElement;
      if (row && !rowIndices.has(row)) rowIndices.set(row,rowIndices.size+1);
      if (cell && !cellIndices.has(cell)) {
        let i=0;
        for (const c of row.children) if (c.localName==="tc") cellIndices.set(c,++i);
      }
      const tag=row?"R"+rowIndices.get(row)+"C"+cellIndices.get(cell):"";
      lines.push("¶" + (lines.length+1) + " " + tag + " " + v);
    }
    return Array.from({length:Math.max(1, Math.ceil(lines.length/80))},(_,i)=>()=>lines.slice(i*80,i*80+80).join("\n"));
  }
  const sheet = kind === "xlsx";
  const root = sheet ? "xl" : "ppt";
  const stem = sheet ? "workbook.xml" : "presentation.xml";
  const book = parts.get(root+"/"+stem);
  const rels = parts.get(root+"/_rels/"+stem+".rels");
  const targets = new Map((rels ? all(rels,"Relationship") : []).map(rel => [
    rel.getAttribute("Id"), rel.getAttribute("Target")?.replace(/^\/?(xl|ppt)\//,""),
  ]));
  const names = new Map();
  if (book) for (const page of all(book, sheet ? "sheet" : "sldId")) {
    const rid = Array.from(page.attributes).find(a => a.localName==="id" && a.prefix)?.value;
    if (targets.has(rid)) names.set(root+"/"+targets.get(rid), page.getAttribute("name"));
  }
  const match = sheet ? /^xl\/worksheets\/sheet\d+\.xml$/ : /^ppt\/slides\/slide\d+\.xml$/;
  const paths = names.size ? [...names.keys()].filter(k=>match.test(k)) :
    parts.keys.filter(k=>match.test(k)).sort((a,b)=>a.localeCompare(b,"en",{numeric:true}));
  if (!paths.length) throw Error("Missing slides or worksheets");
  const strings = sheet && parts.get("xl/sharedStrings.xml");
  const shared = strings ? all(strings,"si").map(text) : [];
  return paths.map(path => () => {
    const xml = parts.get(path);
    if (!xml) throw Error("Missing " + path);
    if (!sheet) return all(xml,"p").map(text).join("\n");
    const rows = [names.get(path) || path];
    let size = 0;
    for (const cell of all(xml,"c")) {
      const type = cell.getAttribute("t");
      const value = all(cell,"v")[0]?.textContent || "";
      const formula = all(cell,"f")[0]?.textContent;
      const v = type==="s" ? shared[Number(value)] : type==="inlineStr" ? text(cell) : value;
      const line = (cell.getAttribute("r") || "?") + " " + (formula ? "="+formula+" → " : "") + (v ?? "");
      if ((size += line.length) > 4_000_000) throw Error("Worksheet text exceeds 4M characters");
      rows.push(line);
    }
    return rows.join("\n");
  });
}

export async function openPdf(bytes) {
  const [pdfjs,worker] = await Promise.all([import("pdfjs-dist/build/pdf.mjs"),import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const task = pdfjs.getDocument({data:bytes.slice(),isEvalSupported:false,useWasm:false,useSystemFonts:true,
    maxImageSize:16_000_000, isOffscreenCanvasSupported:false, enableXfa:false});
  task.onPassword = update => update(Error(t("加密 PDF 请先解密","Unlock the PDF before opening")));
  try {
    const pdf=await task.promise;
    return {numPages:pdf.numPages,getPage:n=>pdf.getPage(n),destroy:()=>task.destroy()};
  }
  catch(e) { await task.destroy(); throw e; }
}

export async function paintPdf(page) {
  const unit = page.getViewport({scale:1});
  const viewport = page.getViewport({scale:Math.min(2.5,2100/Math.max(unit.width,unit.height))});
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1,Math.ceil(viewport.width));
  canvas.height = Math.max(1,Math.ceil(viewport.height));
  await page.render({canvas,canvasContext:canvas.getContext("2d"),viewport}).promise;
  return canvas;
}

export function pdfLines(items) {
  // Preserve column gaps and extract cells sharing a baseline together.
  const rows = [];
  for (const item of items.filter(i=>i.str?.trim()).sort((a,b)=>b.transform[5]-a.transform[5])) {
    const last = rows.at(-1);
    if (!last || Math.abs(last[0].transform[5]-item.transform[5])>2) rows.push([item]);
    else last.push(item);
  }
  return rows.map(row => {
    let right = -Infinity;
    return row.sort((a,b)=>a.transform[4]-b.transform[4]).map((item,i)=>{
      const gap = item.transform[4]-right;
      right = item.transform[4]+item.width;
      return (i===0 ? "" : gap>8 ? "\t" : gap>1 ? " " : "") + item.str;
    }).join("");
  }).join("\n");
}

export const getBytes = async (sessionId,path) => new Uint8Array(await invoke("agent_document",{sessionId,path}));
export async function documentRead(args, {session}) {
  const path = args.path;
  const bytes = await getBytes(session,path);
  const page = Number(args.page ?? 1);
  const kind = path.split(".").pop().toLowerCase();
  let count, contents;
  if (!Number.isSafeInteger(page) || page<1) throw Error("Invalid page");
  if (kind === "pdf") {
    const pdf = await openPdf(bytes);
    try {
      count = pdf.numPages;
      if (page>count) throw Error("Page > "+count);
      const p = await pdf.getPage(page);
      contents = args.ocr ? "" : pdfLines((await p.getTextContent()).items);
      if (!contents.trim()) {
        const canvas = await paintPdf(p);
        const encoded = canvas.toDataURL("image/png").split(",")[1];
        contents = "[OCR]\n"+await invoke("agent_page_ocr",{encoded});
      }
    } finally { await pdf.destroy(); }
  } else {
    const pages = officePages(bytes,kind);
    count = pages.length;
    if (page>count) throw Error("Page > "+count);
    contents = pages[page-1]();
  }
  const offset = Number(args.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset<0 || offset>contents.length) throw Error("Invalid offset");
  const max = Math.min(65536, Math.max(64,Number(args.max_bytes)||32768));
  let end = Math.min(contents.length, offset+max);
  if (end<contents.length && /[\uD800-\uDBFF]/.test(contents[end-1])) end--;
  return "["+path+"#p"+page+"] "+page+"/"+count+"\n"+contents.slice(offset,end)+
    (end<contents.length ? "\n… offset="+end : "");
}
