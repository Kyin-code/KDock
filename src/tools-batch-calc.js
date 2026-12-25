// ── 工具页：批量文本 / 计算器 ─────────────────────────────────────────
// 两个纯本地页（不进 agent、不需要设备）。main.js 只在切页时调 init。
import { save as dlgSave, open as dlgOpen } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { VB_FORMATS, VB_DEPTHS, VB_TIMINGS, VB_PRESETS, VB_IFACES, vbCompute, vbVerdict, vbState } from "./video-bandwidth.js";

import { batchSearch, nextBatchHit } from "./search-modes.js";
if (typeof document !== "undefined" && document.head) void import("./styles/tools-batch-calc.css");

const $id = (id) => document.getElementById(id);
/** 翻译：main.js 把 en() 挂在 window 上（这个文件是独立模块，拿不到它的作用域） */
const T = (s) => (window.kdockT ? window.kdockT(s) : s);
const onLang = (fn) => { if (window.kdockOnLang) window.kdockOnLang(fn); };
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

/** 操作类提示（JSON 报错、正则报错、替换结果）单独一行显示 —— 不要塞进"找到 N 处"那个计数器，
 *  否则下一次重绘就把它冲掉了（踩过）。 */
function btMsg(text, bad) {
  const n = $id("bt-msg");
  if (!n) return;
  n.textContent = text || "";
  if (bad && !btSending && $id("bt-state")) $id("bt-state").textContent = text;
  else if (!btSending && $id("bt-state")) $id("bt-state").textContent = "";
  n.style.color = bad ? "hsl(var(--destructive))" : "";
}

/** main.js 把自己的 TX 记录函数塞进来（批量发送的每一行都要显示在主输出区） */
let btPushTx = () => {};

/* ========================= 批量文本：处理管线 ========================= */

let btSending = null;
let btWords = [];


const btUnescape = (s) =>
  String(s).replace(/\\r/g, "\r").replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\\\/g, "\\");
const btBytes = (s) => Array.from(new TextEncoder().encode(s));
const btHex2 = (b) => b.toString(16).padStart(2, "0").toUpperCase();

function btLines() {
  let lines = $id("bt-in").value.split(/\r?\n/);
  if ($id("bt-trim").checked) lines = lines.map((l) => l.trim());
  if ($id("bt-skip-empty").checked) lines = lines.filter((l) => l.length > 0);
  const pre = btUnescape($id("bt-prefix").value || "");
  const suf = btUnescape($id("bt-suffix").value || "");
  const cse = $id("bt-case").value;
  if (cse === "upper") lines = lines.map((l) => l.toUpperCase());
  if (cse === "lower") lines = lines.map((l) => l.toLowerCase());
  if (pre || suf) lines = lines.map((l) => pre + l + suf);
  if ($id("bt-number").checked) {
    const startRaw = $id("bt-num-start").value.trim();
    const startNum = startRaw === "" ? 1 : Number(startRaw);
    const start = Number.isFinite(startNum) ? startNum : 1;
    const w = String(Math.max(0, start + lines.length - 1)).length;
    lines = lines.map((l, i) => String(start + i).padStart(w, "0") + ". " + l);
  }
  if ($id("bt-dedupe").checked) {
    const seen = new Set();
    lines = lines.filter((l) => (seen.has(l) ? false : (seen.add(l), true)));
  }
  if ($id("bt-sort").checked) lines = lines.slice().sort((a, b) => a.localeCompare(b, "zh"));
  return lines;
}

function btFormat(lines, kind) {
  if (kind === "lines") return lines.join("\n");
  if (kind === "hexstr") return lines.map((l) => btBytes(l).map(btHex2).join("")).join("\n");
  if (kind === "hexarr") return lines.map((l) => btBytes(l).map((b) => "0x" + btHex2(b)).join(",")).join("\n");
  if (kind === "carray") {
    const all = [];
    for (const l of lines) for (const byte of btBytes(l)) all.push(byte);
    const rows = [];
    for (let i = 0; i < all.length; i += 12) rows.push(all.slice(i, i + 12).map((b) => "0x" + btHex2(b)).join(","));
    return "{" + rows.join(",\n ") + "}";
  }
  if (kind === "json") return JSON.stringify(lines, null, 1);
  if (kind === "csv") return lines.join(",");
  return lines.join("\n");
}

const batchPreviews = new Map();
// Classify structured input without treating ordinary command lists as JSON.
export function batchDiagnostics(text) {
  text = text.replace(/\r\n?/g,"\n");
  const issues = [];
  const rows = text.split("\n");
  const add = (line, kind, level = "error") => issues.push({line,kind,level});
  const seen = new Map();
  function fields(value, line) {
    const names = [];
    for (const m of value.matchAll(/\{([^{}]*)\}|[{}]/gu)) {
      if (m[1] === undefined || !m[1].trim()) add(line,"placeholder");
      else names.push(m[1]);
    }
    return names.sort().join("\0");
  }
  function entry(keys, key, value, line) {
    if (!key.trim() || /[\u0000-\u001f\ufffd]/u.test(key)) add(line,"key");
    else if (keys.has(key)) add(line,"duplicate","warning");
    keys.set(key,{value,line});
  }
  function json(src, first) {
    try { JSON.parse(src); }
    catch (e) {
      const pos = /position (\d+)/.exec(e.message)?.[1];
      const at = /line (\d+)/.exec(e.message)?.[1];
      const line = at ? Number(at) - 1 : src.slice(0,Number(pos ?? src.length)).split("\n").length - 1;
      add(first + line,"syntax");
      return;
    }
    // Parse keys from the original tokens. JSON.parse alone loses duplicates.
    const stack = [];
    let line = first, pending;
    for (const m of src.matchAll(/\n|[{}\[]|"(?:\\.|[^"\\])*"(\s*:)?/g)) {
      const token = m[0];
      if (token === "\n") { line++; continue; }
      if (token === "[") { pending = null; continue; }
      if (token === "{") { stack.push(new Map()); pending = null; continue; }
      if (token === "}") {
        const keys = stack.pop();
        for (const [a,b] of [["source","target"],["original","translation"],["en","zh"]]) {
          const left = keys.get(a), right = keys.get(b);
          if (left?.value != null && right?.value != null && left.value !== right.value) add(right.line,"mismatch");
        }
        pending = null;
      } else if (m[1]) {
        const key = JSON.parse(token.slice(0,-m[1].length));
        entry(stack.at(-1),key,null,line);
        pending = stack.at(-1).get(key);
        line += m[1].split("\n").length - 1;
      } else {
        const value = JSON.parse(token);
        // Escaped JSON and source snippets may have braces unrelated to placeholders.
        if (!/^\s*(?:\{\s*["}]|\[\s*["{\[])/.test(value)) {
          const names = fields(value,line);
          if (pending) pending.value = names;
        }
        pending = null;
      }
    }
  }
  const first = text.trimStart();
  const structured = /^(?:\{\s*(?:["}]|$|[\w.-]+\s*:)|\[\s*(?:["\d{\[\]-]|true|false|null|$))/.test(first);
  // A bracketed timestamp or record number followed by a message is a
  // log prefix, even though its first token looks like the start of an array.
  const log = /^\[\d{1,4}[:/-]\d{1,2}/.test(first) || /^\[\d+(?:\.\d+)?\][ \t]+\S/.test(first);
  if (structured && !log) {
    const nonempty = rows.filter(row => row.trim());
    if (nonempty.length > 1 && nonempty.every(row => /^\s*[\[{]/.test(row)) && /[}\]]\s*$/.test(nonempty[0])) {
      rows.forEach((row,i) => { if (row.trim()) json(row,i + 1); });
    } else json(text,1);
  } else {
    rows.forEach((row,i) => {
      const line = i + 1;
      if (!row.trim() || /^\s*(?:#|\/\/)/.test(row)) return;
      // A translated sentence can also contain "=> {name};". Only skip
      // declarations or arrow bodies with recognizable JavaScript syntax.
      const declaration = /^\s*(?:const|let|var)\s+[\w$]+\s*=/.test(row);
      const arrow = /^\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*=>\s*\{\s*(?:$|(?:return|throw|const|let|var)\b|[^{}]*;\s*\})/.test(row);
      if (declaration || arrow) return;
      const pair = row.trim().match(/^(.*?)(?:=>|\t+)(.*)$/);
      const prop = row.match(/^([^=]*)=(?![=])(.*)$/);
      if (pair) {
        if (fields(pair[1],line) !== fields(pair[2],line)) add(line,"mismatch");
      } else if (prop && !/[();]/.test(prop[1]) && !/^\s*(?:const|let|var|auto|int|function|class)\s/.test(row)) {
        const key = prop[1].trim();
        if (/[\s{}]/.test(key)) add(line,"key","warning");
        entry(seen,key,fields(prop[2],line),line);
      } else {
        if (/^[^{};]*\{[\w.:-]+|^[\w.:-]+\}/u.test(row) && !/[();=]/.test(row)) fields(row,line);
        if (seen.has(row)) add(line,"duplicate","warning");
        seen.set(row,true);
      }
    });
  }
  return issues;
}

const issueNames = {
  syntax:["JSON 语法错误","Invalid JSON"], key:["键名异常","Invalid key"],
  duplicate:["重复键或条目","Duplicate key or entry"], placeholder:["占位符不完整","Malformed placeholder"],
  mismatch:["占位符不一致","Placeholder mismatch"],
};
let btIssues = [], btIssueRows = new Map(), btIssueIndex = 0, btBlocked = false;
let btRevision = 0, btPendingRender;
const btStats = new Map();

function btQueueRender() {
  // Coalesce bursts of large pastes or composition events. Invalidate the
  // previous result immediately, before an asynchronous replace can return.
  if ($id("bt-in").value.length < 4096) return btRender();
  btRevision++;
  clearTimeout(btPendingRender);
  clearTimeout(btLnTimer);
  btBlocked = true;
  $id("bt-issues").hidden = true;
  $id("bt-out").dataset.stale = "true";
  for (const id of ["bt-copy","bt-download","bt-out-to-in"]) $id(id).disabled = true;
  btRenderSend();
  btPendingRender = setTimeout(btRender,85);
}

function btValidate() {
  btIssues = batchDiagnostics($id("bt-in").value);
  btIssueRows = new Map();
  btIssueIndex = 0;
  for (const issue of btIssues) {
    if (btIssueRows.get(issue.line)?.level !== "error") btIssueRows.set(issue.line,issue);
  }
  const errors = btIssues.filter(x=>x.level === "error").length;
  const warnings = btIssues.length - errors;
  btBlocked = errors > 0;
  const badge = $id("bt-issues");
  badge.hidden = !btIssues.length;
  badge.dataset.level = errors ? "error" : "warning";
  badge.textContent = uiText(errors + " 错误 · " + warnings + " 警告",errors + " errors · " + warnings + " warnings");
  badge.title = btIssues.slice(0,10).map(x => x.line + " · " + uiText(...issueNames[x.kind])).join("\n");
  $id("bt-in").setAttribute("aria-invalid",String(btBlocked));
}

function btJumpIssue() {
  if (!btIssues.length) return;
  const issue = btIssues[btIssueIndex++ % btIssues.length];
  if (btLnTimer) { clearTimeout(btLnTimer); btLineNumbers(); }
  const ta = $id("bt-in"), lines = ta.value.split("\n");
  const pos = lines.slice(0,issue.line - 1).reduce((n,s)=>n+s.length+1,0);
  ta.focus();
  ta.setSelectionRange(pos,pos + lines[issue.line - 1].length);
  btScrollTo(ta,issue.line);
  btMsg(issue.line + " · " + uiText(...issueNames[issue.kind]),issue.level === "error");
}

function btScrollTo(ta,line) {
  const gutter = $id("bt-in-ln");
  const row = gutter.children[line - 1];
  if (row) ta.scrollTop = Math.max(0,row.offsetTop - gutter.children[0].offsetTop - ta.clientHeight / 2);
}

function btOutput(text) {
  btRevision++;
  $id("bt-out").dataset.stale = String(btBlocked);
  for (const view of batchPreviews.values()) view.close();
  $id("bt-out").value = text;
  const result = $id("bt-out").value;
  btWords = result ? result.split("\n") : [];
  $id("bt-count").textContent = btWords.length + T(" 行") + " · " + result.length + T(" 字");
  for (const id of ["bt-copy","bt-out-to-in","bt-download"]) {
    const button = $id(id);
    button.disabled = !result || (btBlocked && id !== "bt-copy");
    button.title = !result ? T("结果还是空的") : button.disabled ? uiText("请先修复输入错误","Fix input errors first") : button.dataset.tip || "";
  }
  btRenderSend();
  btLineNumbersSoon();
  btStatusRender();
}

function btReady() {
  if (btPendingRender) return false;
  if (btBlocked) { btJumpIssue(); return false; }
  if (!$id("bt-out").value) { btMsg(T("结果还是空的"),true); return false; }
  return true;
}

function btRender() {
  clearTimeout(btPendingRender);
  btPendingRender = null;
  btCurrent = -1;
  btLastHit = btRange = null;
  btMsg("");
  btValidate();
  btOutput(btFormat(btLines(),$id("bt-format").value));
  btUpdateCount();
}

/* ============ 批量文本：行号栏 + 底部状态栏（跟 IDE 一样） ============ */
const BT_ED = ["bt-in", "bt-out"];        // 每个编辑器：textarea id（行号栏 id = textarea id + "-ln"）
let btEol = "";                          // 导入文件时记住它的行尾（textarea 的 value 会被规范化成 LF，看 value 看不出来）
let btLnTimer = null;
let btMeasure = null;

/** 行号栏：软换行的那一行要占多个视觉行的高度，不然行号会越跑越偏。
    高度用 canvas 按同一个字体量宽度算出来（中文这种双宽字符量得准）。 */
function btLineNumbers() {
  btLnTimer = null;
  const cv = btMeasure || (btMeasure = document.createElement("canvas"));
  const ctx = cv.getContext("2d");
  for (const taId of BT_ED) {
    const ta = $id(taId), ln = $id(taId + "-ln");
    if (!ta || !ln) continue;
    const cs = getComputedStyle(ta);
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const inner = ta.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.55;
    const lines = ta.value.split("\n");
    let html = "", marks = "", total = 8;
    for (let i = 0; i < lines.length; i++) {
      const w = inner > 8 ? ctx.measureText(lines[i].replace(/\t/g, "    ")).width : 0;
      const rows = Math.max(1, Math.ceil(w / inner));
      const issue = taId === "bt-in" && btIssueRows.get(i + 1);
      const cls = issue ? "bt-issue-" + issue.level : "";
      const height = (rows * lh).toFixed(3) + "px";
      html += '<div class="' + cls + '" style="height:' + height + '">' + (i + 1) + '</div>';
      if (issue) marks += '<i class="' + cls + '" style="top:' + total + 'px;height:' + height + '"></i>';
      total += rows * lh;
    }
    if (taId === "bt-in") {
      const layer = $id("bt-marks");
      layer.innerHTML = marks;
      layer.style.height = Math.max(total + 16,ta.clientHeight) + "px";
      layer.style.transform = "translateY(" + (-ta.scrollTop) + "px)";
    }
    ln.innerHTML = html;
    ln.scrollTop = ta.scrollTop;
  }
}
/** 敲字时别每一下都重量（几万行时量起来会卡），攒 90ms 再算 */
function btLineNumbersSoon() { clearTimeout(btLnTimer); btLnTimer = setTimeout(btLineNumbers, 90); }

/** REQ-17 ⑦：状态行按编辑器栏宽自适应分级格式化（宽屏全量 / 中宽精简 / 窄栏保核心） */
export function formatBatchStatus({ row = 1, col = 1, sel = 0, chars = 0, bytes = 0, lines = 1, eol = "", width = 600, lang = "zh" } = {}) {
  const en = lang === "en";
  const pos = en ? `Ln ${row}, Col ${col}` : `行 ${row}, 列 ${col}`;
  const selStr = sel ? (en ? `Sel ${sel}` : `选中 ${sel}`) : "";
  const charsStr = en ? `${chars} chars` : `${chars} 字符`;
  const bytesStr = en ? `${bytes} B` : `${bytes} 字节`;
  const linesStr = en ? `${lines} lines` : `${lines} 行`;
  const w = Number(width) || 0;
  let bits;
  if (w > 0 && w < 280) {
    bits = [pos, selStr, linesStr];
  } else if (w > 0 && w < 440) {
    bits = [pos, selStr, charsStr, linesStr];
  } else {
    bits = [pos, selStr, charsStr, bytesStr, linesStr, "UTF-8", eol];
  }
  return bits.filter(Boolean).join("  ·  ");
}

function btSyncFilenames() {
  const ta = $id("bt-in");
  const inName = $id("bt-in-filename");
  const outName = $id("bt-out-filename");
  const fname = ta?.dataset?.filename || "";
  if (inName) {
    inName.textContent = fname || uiText("未命名.txt", "untitled.txt");
    inName.title = fname || uiText("未保存输入", "Unsaved input");
    inName.classList.toggle("is-placeholder", !fname);
  }
  if (outName) {
    const derived = fname
      ? fname.replace(/(\.[^.]+)$/, ".out$1")
      : uiText("结果预览", "Output preview");
    outName.textContent = derived;
    outName.title = derived;
    outName.classList.toggle("is-placeholder", !fname);
  }
}

/** 底部状态栏：右对齐并按当前栏宽自适应分级展示（REQ-17 ⑦） */
function btStatusRender(event) {
  if (btPendingRender) return;
  const lang = document.documentElement?.dataset?.lang === "en" ? "en" : "zh";
  for (const taId of BT_ED) {
    if (event && event.currentTarget?.id !== taId) continue;
    const ta = $id(taId), st = $id(taId + "-status");
    if (!ta || !st) continue;
    const v = ta.value;
    const pos = ta.selectionStart || 0, end = ta.selectionEnd || 0;
    let stats = btStats.get(taId);
    if (stats?.value !== v) {
      const starts = [0];
      for (let at = v.indexOf("\n"); at >= 0; at = v.indexOf("\n",at + 1)) starts.push(at + 1);
      stats = {value:v,starts,bytes:new TextEncoder().encode(v).length};
      btStats.set(taId,stats);
    }
    const {starts,bytes} = stats;
    const lineCount = starts.length;
    let row = 1, hi = lineCount;
    while (row < hi) {
      const mid = (row + hi) >>> 1;
      if (starts[mid] <= pos) row = mid + 1;
      else hi = mid;
    }
    const col = pos - starts[row-1] + 1;
    const sel = Math.abs(end - pos);
    const eol = taId === "bt-in" ? (btEol || "LF") : "";   // 行尾只有左边那个（输入）才有意义
    const edBox = ta.closest?.(".bted");
    const colWidth = (edBox && edBox.clientWidth) || ta.clientWidth || 600;
    const tier = colWidth < 280 ? "narrow" : colWidth < 440 ? "medium" : "wide";
    st.dataset.tier = tier;
    st.textContent = formatBatchStatus({ row, col, sel, chars: v.length, bytes, lines: lineCount, eol, width: colWidth, lang });
  }
}

/** 导入一个文件到左边输入框（按钮和拖文件都走这里）；path 给了就不弹选择框 */
async function btImportFile(path0) {
  try {
    let path = path0;
    if (!path) {
      const p = await dlgOpen({
        title: T("导入文本文件"), multiple: false, directory: false,
        filters: [{ name: T("文本 / 日志 / CSV"), extensions: ["txt", "log", "csv", "json", "md", "hex"] },
                  { name: T("所有文件"), extensions: ["*"] }],
      });
      path = typeof p === "string" ? p : (p && p.path);
    }
    if (!path) return;
    const r = await invoke("file_read_text", { path });
    const ta = $id("bt-in");
    ta.dataset.filename = String(path).split(/[\\/]/).pop();
    ta.value = r.text;
    try { ta.setSelectionRange(0, 0); } catch (_) { /* 忽略 */ }
    ta.scrollTop = 0;
    btEol = r.eol || "";
    btSyncFilenames();
    btRender();
    const name = String(path).split(/[\\/]/).pop();
    btMsg(T("已导入 {name}（{n} 字节{enc}）").replace("{name}", name).replace("{n}", r.bytes)
      .replace("{enc}", r.utf8 ? "" : T("，不是 UTF-8，已按替换字符显示")));
  } catch (e) {
    btMsg(T("导入失败：") + String(e && e.message ? e.message : e).slice(0, 90), true);
  }
}

// An explicit selection remains the search extent while F3 moves the caret.
const btScope = () => dcChipVal("bt-scope") || "all";
let btRange, btCurrent = -1, btLastHit, btWorker, btTimer, btQueryKey = "";

function btSelection() {
  const ta = $id("bt-in");
  const start = ta.selectionStart, end = ta.selectionEnd;
  if (btScope() !== "sel") btRange = null;
  else if (!btRange || btRange.text !== ta.value || btLastHit?.start !== start || btLastHit?.end !== end) {
    btRange = {text:ta.value,start,end};
  }
  return btRange || {text:ta.value,start,end};
}

function btApply(fn) {
  if (btPendingRender) btRender();
  const {text,start,end} = btSelection(), selected = btScope() === "sel";
  if (selected && start === end) return btMsg(uiText("请先选中输入文本","Select input text first"),true);
  btMsg("");
  try {
    btOutput(selected ? text.slice(0,start) + fn(text.slice(start,end)) + text.slice(end) : fn(text));
    return true;
  } catch (error) {
    btOutput("");
    btMsg(T("JSON 解析失败：") + String(error.message || error).slice(0,100),true);
    return false;
  }
}

const batchError = {
  invalid:["正则表达式无效","Invalid regular expression"], selection:["请先选中输入文本","Select input text first"],
  timeout:["匹配超时，请简化表达式","Search timed out. Simplify the pattern."],
  limit:["匹配过多，请缩小范围","Too many matches. Narrow the scope."],
};

function btSearch(action = "count", direction = 1) {
  if (btPendingRender) {
    if (action === "count") return;
    btRender();
  }
  const revision = btRevision;
  clearTimeout(btTimer);
  btWorker?.terminate();
  btWorker = null;
  const ta = $id("bt-in"), info = $id("bt-find-count");
  const {text,start,end} = btSelection();
  const s = ta.selectionStart, e = ta.selectionEnd, scope = btScope();
  const batch = {text,query:$id("bt-find").value,scope,start,end,word:$id("bt-find-word").checked,
    fuzzy:$id("bt-find-fuzzy").checked,regex:$id("bt-find-re").checked};
  const key = JSON.stringify([batch.query,scope,batch.word,batch.fuzzy,batch.regex]);
  if (btQueryKey !== key) { btQueryKey = key; btCurrent = -1; }
  if (action === "all" || action === "one") batch.replacement = $id("bt-replace").value;
  if (action === "one") batch.only = s;
  const enable = (on) => {
    for (const id of ["bt-find-next","bt-find-prev","bt-replace-one","bt-replace-all"]) $id(id).disabled = !on;
  };
  function finish({hits = [],error,output,changed}) {
    if (ta.value !== text || btPendingRender) return;
    enable(!!hits.length && !error);
    if (action !== "count" && revision !== btRevision) return;
    info.textContent = error ? uiText(...batchError[error]) : !batch.query ? ""
      : hits.length ? T("找到 ") + hits.length + T(" 处") : T("没找到");
    if (error || !hits.length || action === "count") return;
    const match = hits.findIndex(h=>h.start === s && h.end === e);
    if (changed && (action === "all" || match >= 0)) {
      btOutput(output);
      btMsg(T("已替换 ") + changed + T(" 处"));
      if (action === "all") return;
      btCurrent = match;
    }
    btCurrent = nextBatchHit(hits,s,e,direction,btCurrent);
    const hit = btLastHit = hits[btCurrent];
    ta.focus();
    ta.setSelectionRange(hit.start,hit.end);
    btScrollTo(ta,text.slice(0,hit.start).split("\n").length);
    info.textContent = (btCurrent + 1) + " / " + hits.length;
  }
  if (!batch.query || !(batch.regex || batch.fuzzy)) return finish(batchSearch(batch));
  // Use the existing page-search worker entry so a pathological pattern can be stopped.
  enable(false);
  const worker = btWorker = new Worker(new URL("./page-find.worker.js",import.meta.url),{type:"module"});
  const settle = result => {
    if (btWorker !== worker) return;
    clearTimeout(btTimer);
    worker.terminate();
    btWorker = null;
    finish(result);
  };
  btTimer = setTimeout(()=>settle({error:"timeout"}),1800);
  worker.onmessage = e => settle(e.data);
  worker.onerror = () => settle({error:"invalid"});
  worker.postMessage({batch});
}
function btUpdateCount() { btSearch(); }
function btFindStep(dir) { btSearch("find",dir); }
function btReplaceOne() { btSearch("one"); }
function btReplaceAll() { btSearch("all"); }

export function formatBatchJson(text,indent) {
  try { return formatToolJson(text,{indent}); }
  catch (error) {
    const rows = text.split(/\r?\n/).filter(s => s.trim());
    if (rows.length < 2) throw error;
    const parts = rows.map(row=>formatToolJson(row,{indent}));
    return {text:parts.map(p=>p.text).join("\n"),duplicate:parts.find(p=>p.duplicate !== null)?.duplicate ?? null};
  }
}

function btJsonFormat(min) {
  let result;
  if (btApply(text => {
    result = formatBatchJson(text,min ? 0 : Number(dcChipVal("bt-json-indent")) || 2);
    return result.text;
  })) {
    if (result.duplicate !== null) btMsg(jsonWarning(result.duplicate),true);
    else btMsg(uiText("结果已更新","Result updated"));
  }
}

/** 花括号/C 风格自动缩进：尊重字符串、行注释、块注释，for(...) 里的分号不换行 */
function btFormatBrace(src) {
  let out = "";
  let indent = 0;
  let paren = 0;
  let i = 0;
  let quote = null;
  const pad = () => "  ".repeat(Math.max(0, indent));
  const nl = () => { out = out.replace(/[ \t]+$/, ""); if (!out.endsWith("\n")) out += "\n"; out += pad(); };
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") { out += src[i + 1] || ""; i += 2; continue; }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") { out += src[i]; i++; } continue; }
    if (c === "/" && n === "*") {
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { out += src[i]; i++; }
      out += "*/";
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; out += c; i++; continue; }
    if (c === "\n" || c === "\r") { nl(); i++; while (i < src.length && (src[i] === " " || src[i] === "\t")) i++; continue; }
    if (c === " " || c === "\t") {
      // 行内多空格压成一个；行首的缩进由 nl() 负责
      if (!/[ \t]$/.test(out) && !out.endsWith("\n")) out += " ";
      i++;
      while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
      continue;
    }
    if (c === "(") { paren++; out += c; i++; continue; }
    if (c === ")") { paren = Math.max(0, paren - 1); out += c; i++; continue; }
    if (c === "{") { out = out.replace(/[ \t]+$/, "") + " {"; indent++; nl(); i++; continue; }
    if (c === "}") { indent = Math.max(0, indent - 1); if (!out.endsWith("\n")) nl(); out += "}"; i++; continue; }
    if (c === ";") {
      out += ";";
      i++;
      if (paren === 0) nl();
      continue;
    }
    out += c;
    i++;
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

const btCase = (mode) => (text) => {
  if (mode === "upper") return text.toUpperCase();
  if (mode === "lower") return text.toLowerCase();
  return text.replace(/(^|[\s\p{P}])(\p{L})/gu, (_m, a, b) => a + b.toUpperCase());
};

function btIndentRun() {
  const kind = dcChipVal("bt-indent") || "brace";
  if (kind === "json") return btJsonFormat(false);
  if (kind === "brace") return btApply(btFormatBrace);
  if (kind === "tabs2") return btApply((t) => t.replace(/\t/g, "  "));
  if (kind === "tabs4") return btApply((t) => t.replace(/\t/g, "    "));
  if (kind === "strip") return btApply((t) => t.split("\n").map((l) => l.replace(/^[ \t]+/, "")).join("\n"));
}

/* =========================== 批量文本：发送 =========================== */

// 每次写入前后都核对同一目标。等待回执期间不允许第二个队列抢跑。
function sameBatchConnection(a, b) {
  return !!b?.connected && !b.reconnecting && a.slotId === b.slotId && a.epoch === b.epoch
    && a.linkEpoch === b.linkEpoch && a.globalEpoch === b.globalEpoch
    && (!a.label || !b.label || a.label === b.label);
}

function batchDelay(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export function parseBatchGap(value) {
  const raw = String(value ?? "").trim();
  const ms = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(ms) || ms > 60000) throw new RangeError("0–60000 ms");
  return ms;
}

export async function runBatchQueue({ lines, target, current, gap = 0, signal, write, progress, record, checkLink }) {
  gap = parseBatchGap(gap);
  target = { ...target };
  const { slotId, mode, lineEnding } = target;
  const pending = lines.slice();
  let sent = 0;
  const valid = () => {
    const active = current();
    return !signal.aborted && sameBatchConnection(target, active) && target.selectionEpoch === active.selectionEpoch;
  };
  if (!Number.isSafeInteger(slotId) || slotId < 1 || !target.connected || target.reconnecting) {
    return { sent, status: "disconnected" };
  }
  // 刚断连时标签页的统计值可能还没有刷新。
  if (valid() && checkLink && !await checkLink(slotId)) return { sent, status: "disconnected" };
  for (const payload of pending) {
    if (!valid()) break;
    const ack = await write({ slotId, payload, mode, lineEnding });
    sent++;
    // 属于原槽的回执不能进入新槽的输出区。
    const active = current();
    if (sameBatchConnection(target, current(slotId))) record(ack, slotId, active?.slotId === slotId);
    if (!valid()) break;
    progress(sent);
    if (gap > 0 && sent < pending.length && !signal.aborted) await batchDelay(gap, signal);
  }
  return { sent, status: signal.aborted ? signal.reason : valid() ? "done" : "changed" };
}

const uiText = (zh, en) => document.documentElement.dataset.lang === "en" ? en : zh;
// 选中项变化只停止排队。连接代次变化还要丢弃旧连接尚未回来的 ACK。
export function createBatchLinkMonitor(subscribe, onChange) {
  const epochs = new Map();
  let state = "pending";
  const epoch = (id) => epochs.get(id) || 0;
  function invalidate(id) {
    epochs.set(id, epoch(id) + 1);
    onChange(id);
  }
  async function start() {
    const events = ["main://opened", "link://state", "link://reconnecting", "link://reconnected", "link://error"];
    const registrations = await Promise.allSettled(events.map(async (name) =>
      subscribe(name, ({ payload }) => {
        // 旧事件没有 slot_id 时无法证明任何在途连接仍然有效。
        const id = Number(payload?.slot_id);
        invalidate(Number.isSafeInteger(id) && id > 0 ? id : 0);
      })));
    const failed = registrations.find((r) => r.status === "rejected");
    if (failed) {
      state = "failed";
      await Promise.allSettled(registrations.map(async (r) => {
        if (r.status === "fulfilled") await r.value?.();
      }));
      throw failed.reason;
    }
    state = "ready";
  }
  return { start, epoch, invalidate, get state() { return state; } };
}

const btMonitor = createBatchLinkMonitor(listen, (id) => {
  if (!id || id === btSending?.target.slotId || id === btTarget()?.slotId) btLinkChanged();
});

function btReadTarget(slotId) {
  const manager = window.__xferTabs?.manager;
  const tab = slotId == null ? manager?.activeLinkTab() : manager?.getLinkTab(slotId);
  const stats = tab?.stats;
  return {
    slotId: tab?.id, connected: !!stats?.connected && (slotId != null || manager.activeTab()?.kind === "link"),
    reconnecting: !!stats?.reconnecting, epoch: tab,
    label: stats?.label || "", mode: "text",
  };
}

let btGetTarget = btReadTarget;
function btTarget(slotId) {
  const target = btGetTarget(slotId) || {};
  return {
    ...target, connected: btMonitor.state === "ready" && !!target.connected,
    linkEpoch: btMonitor.epoch(target.slotId), globalEpoch: btMonitor.epoch(0),
  };
}

function btSnapshot() {
  const target = btTarget() || {};
  const mode = target.mode || "text";
  const lineEnding = mode !== "hex" && $id("bt-with-end").checked ? $id("line-ending").value : "none";
  return { ...target, mode, lineEnding };
}

function btRenderSend() {
  const button = $id("bt-send");
  const title = document.querySelector(".btsendtitle b");
  if (title) title.textContent = uiText("发送右栏结果","Send right-hand result");
  const target = btSending?.target || btSnapshot();
  const canSend = target.connected && !target.reconnecting && Number.isSafeInteger(target.slotId) && target.slotId > 0;
  const details = "#" + target.slotId + " · " + target.mode.toUpperCase() + " · " + target.lineEnding.toUpperCase();
  let label = canSend ? details : uiText("请先连接传输页", "Connect a transfer tab first");
  if (btMonitor.state === "pending") label = uiText("正在监听连接变化…", "Monitoring link changes…");
  if (btMonitor.state === "failed") label = uiText("连接监听失败，发送已禁用", "Link monitoring failed. Sending disabled.");
  const subtitle = document.querySelector(".btsendtitle span");
  if (subtitle) {
    delete subtitle.dataset.en; // 动态目标由当前语言和队列决定，不能再被静态说明覆盖。
    subtitle.textContent = label;
    subtitle.title = [label, target.label].filter(Boolean).join(" · ");
  }
  button.disabled = btSending ? btSending.controller.signal.aborted : !canSend || !btWords.length || btBlocked;
  button.textContent = btSending ? uiText("停止发送", "Stop sending") : uiText("逐行发送结果", "Send result lines");
  button.title = btSending ? uiText("发完当前行后停止", "Stop after the current line") : label;
  button.classList.toggle("danger", !!btSending);
  button.classList.toggle("primary", !btSending);
  if (btSending) btShowProgress(btSending, "running");
}

function btShowProgress(job, status, error) {
  const state = $id("bt-state");
  const labels = {
    running: uiText("发送中", "Sending"), done: uiText("发送完成", "Sent"),
    stopped: uiText("已停止", "Stopped"), changed: uiText("连接变化，已停止", "Link changed, stopped"),
    disconnected: uiText("未连接，已停止", "Disconnected, stopped"),
    error: uiText("发送失败", "Send failed"),
  };
  const detail = error ? " · " + String(error).slice(0, 120) : "";
  state.textContent = labels[status] + " " + job.sent + "/" + job.total + " · #" + job.target.slotId + detail;
  state.title = state.textContent;
}

function btLinkChanged() {
  btSending?.controller.abort("changed");
  btRenderSend();
}

function btBindTarget() {
  const tabs = $id("xfer-tabs");
  if (tabs) {
    // 捕获两行之间切走又切回的情况，忽略其他传输页的连接变化。
    new MutationObserver((records) => {
      if (records.some(({ target, attributeName }) =>
        attributeName === "aria-selected" || target.matches(".xfer-tab.active .xfer-tab-dot"))) {
        btLinkChanged();
      }
    }).observe(tabs, { subtree: true, attributes: true, attributeFilter: ["aria-selected", "class"] });
  }
  btMonitor.start().catch((error) => {
    btMsg(uiText("连接监听失败：", "Link monitoring failed: ") + String(error), true);
  }).finally(btRenderSend);
  for (const id of ["open", "close"]) {
    $id(id)?.addEventListener("click", () => btMonitor.invalidate(btTarget().slotId || 0), true);
  }
  for (const id of ["line-ending", "bt-with-end"]) $id(id).addEventListener("change", btRenderSend);
  $id("bt-state").setAttribute("role", "status");
}

async function btSendAll() {
  if (btSending) {
    btSending.controller.abort("stopped");
    btRenderSend();
    return;
  }
  if (!btReady()) return;
  const target = btSnapshot();
  const lines = btWords.slice();
  if (!target.connected || target.reconnecting || !lines.length) return btRenderSend();
  const input = $id("bt-gap");
  let gap;
  try {
    gap = parseBatchGap(input.value);
  } catch {
    input.setAttribute("aria-invalid", "true");
    btMsg(uiText("间隔应为 0 至 60000 毫秒的整数", "Enter a whole interval from 0 to 60000 ms."), true);
    input.focus();
    return;
  }
  const job = { target, controller: new AbortController(), sent: 0, total: lines.length };
  btSending = job;
  btRenderSend();
  try {
    const result = await runBatchQueue({
      lines, target, current: btTarget, signal: job.controller.signal,
      gap,
      async checkLink(slotId) {
        const stats = await invoke("get_stats", { slotId });
        return stats.connected && !stats.reconnecting && (stats.slot_id == null || stats.slot_id === slotId)
          && (!target.label || !stats.label || target.label === stats.label);
      },
      write: (args) => invoke("write_data", args),
      progress(sent) { job.sent = sent; btShowProgress(job, "running"); },
      record(ack, slotId, current) {
        const entry = { dir: "TX", ts_ms: Date.now(), text: ack.text, hex: ack.hex, ascii: ack.ascii };
        if (current) btPushTx(entry);
        else window.__xferTabs?.pushBgEntry(slotId, entry);
      },
    });
    job.sent = result.sent;
    btShowProgress(job, result.status);
  } catch (error) {
    btShowProgress(job, "error", error);
  } finally {
    btSending = null;
    btRenderSend();
  }
}

/** 右栏那三组小选择器（作用范围 / JSON 缩进 / 缩进方式）：文字跟语言走，抽出来，切语言时重建一遍 */
function btInitChips() {
  dcChips("bt-scope", [["sel", T("选中部分")], ["line", T("每一行")], ["all", T("整篇")]], { onChange: btUpdateCount });
  dcChips("bt-json-indent", [["2", T("2 空格")], ["4", T("4 空格")], ["1", T("1 空格")]]);
  dcChips("bt-indent", [["brace", T("花括号自动")], ["tabs2", T("Tab → 2 空格")], ["tabs4", T("Tab → 4 空格")], ["strip", T("去掉行首缩进")]]);
}

/* ========================= 批量文本：文本比对（并排 diff） ========================= */

/** Myers 的 O(ND) diff：返回 {t,a,b} 的编辑脚本（t = = / - / +）。
    两头先剥掉公共前后缀（真实场景差别通常只占一小段），中间太长时走「按行配对」兜底。 */
function btDiffOps(a, b, eq) {
  let head = 0;
  while (head < a.length && head < b.length && eq(a[head], b[head])) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && eq(a[a.length - 1 - tail], b[b.length - 1 - tail])) tail++;
  const ops = [];
  for (let i = 0; i < head; i++) ops.push({ t: "=", a: i, b: i });
  const na = a.slice(head, a.length - tail), nb = b.slice(head, b.length - tail);
  const mid = (na.length + nb.length) > 3000 ? btDiffByIndex(na, nb, eq) : btDiffMyers(na, nb, eq);
  for (const o of mid) ops.push({ t: o.t, a: o.a == null ? null : o.a + head, b: o.b == null ? null : o.b + head });
  for (let i = 0; i < tail; i++) ops.push({ t: "=", a: a.length - tail + i, b: b.length - tail + i });
  return ops;
}

/** 中间那段太大时的兜底：按行号硬配对（同 index 的两行算「改了」），结果仍然并排对齐 */
function btDiffByIndex(a, b, eq) {
  const ops = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const hasA = i < a.length, hasB = i < b.length;
    if (hasA && hasB) {
      if (eq(a[i], b[i])) ops.push({ t: "=", a: i, b: i });
      else { ops.push({ t: "-", a: i }); ops.push({ t: "+", b: i }); }
    } else if (hasA) ops.push({ t: "-", a: i });
    else ops.push({ t: "+", b: i });
  }
  return ops;
}

function btDiffMyers(a, b, eq) {
  const N = a.length, M = b.length;
  if (!N && !M) return [];
  if (!N) return b.map((_, i) => ({ t: "+", b: i }));
  if (!M) return a.map((_, i) => ({ t: "-", a: i }));
  const max = N + M, off = max;
  const v = new Array(2 * max + 2).fill(0);
  const trace = [];
  let D = -1;
  outer:
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && eq(a[x], b[y])) { x++; y++; }
      v[off + k] = x;
      if (x >= N && y >= M) { D = d; break outer; }
    }
  }
  const out = [];
  let x = N, y = M;
  for (let d = D; d > 0; d--) {
    const vPrev = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && vPrev[off + k - 1] < vPrev[off + k + 1])) ? k + 1 : k - 1;
    const prevX = vPrev[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { out.push({ t: "=", a: x - 1, b: y - 1 }); x--; y--; }
    if (x === prevX) { out.push({ t: "+", b: y - 1 }); y--; }
    else { out.push({ t: "-", a: x - 1 }); x--; }
  }
  while (x > 0 && y > 0) { out.push({ t: "=", a: x - 1, b: y - 1 }); x--; y--; }
  return out.reverse();
}

/** 右边当前那份行数组：文件 / 被固定下来的副本 / 跟着输入走的结果栏 */
function btDiffRightLines() {
  if (btDiffRight.mode === "file") return btDiffRight.text.split("\n");
  if (btDiffRight.pinned != null) return btDiffRight.pinned.split("\n");
  return $id("bt-out").value.split("\n");
}

/** 右边是不是被固定住了（改过就不再跟着输入走） */
function btDiffSyncFollowBtn() {
  const b = $id("bt-diff-follow");
  if (!b) return;
  const pinned = btDiffRight.mode === "out" && btDiffRight.pinned != null;
  b.hidden = !pinned;
}

/** 一处差异块要往哪边搬：把 op 侧的若干行取出来 */
function btDiffBlockLines(block) {
  const A = $id("bt-in").value.split("\n");
  const B = btDiffRightLines();
  const rows = btDiffState.rows.slice(block.start, block.end + 1);
  return {
    A, B, rows,
    aIdx: rows.map((r) => r.a).filter((i) => i != null),
    bIdx: rows.map((r) => r.b).filter((i) => i != null),
  };
}
/** 插到哪儿：块在对面没有对应行（纯增 / 纯删）时，插到后面第一条对应行的前面 */
function btDiffInsertAt(block, key, other) {
  for (let i = block.end + 1; i < btDiffState.rows.length; i++) {
    const v = btDiffState.rows[i][key];
    if (v != null) return v;
  }
  return other.length;
}

/** 把这一处从左边搬到右边（>）：右边先固定下来，然后把这一段替换掉 */
function btDiffPushRight(block) {
  const { A, B, aIdx, bIdx } = btDiffBlockLines(block);
  const lines = aIdx.map((i) => A[i]);
  if (btDiffRight.mode === "out" && btDiffRight.pinned == null) btDiffRight.pinned = B.join("\n");
  const target = btDiffRightLines().slice();
  const at = bIdx.length ? bIdx[0] : btDiffInsertAt(block, "b", target);
  target.splice(at, bIdx.length, ...lines);
  if (btDiffRight.mode === "file") btDiffRight.text = target.join("\n");
  else btDiffRight.pinned = target.join("\n");
  btDiffRender();
  btMsg(T("已把这一处搬到右边") + (btDiffRight.mode === "out" ? T("（右边已固定，不再跟着输入走）") : ""));
}

/** 把这一处从右边搬回左边输入（<）：写进输入框，再按原来的流水线重算 */
function btDiffPushLeft(block) {
  if (btDiffRight.mode === "out" && btDiffRight.pinned == null && !btReady()) return;
  const { A, B, aIdx, bIdx } = btDiffBlockLines(block);
  const lines = bIdx.map((i) => B[i]);
  const at = aIdx.length ? aIdx[0] : btDiffInsertAt(block, "a", A);
  A.splice(at, aIdx.length, ...lines);
  $id("bt-in").value = A.join("\n");
  btRender();          // 流水线照跑（输入变了，结果自然跟着变）
  btDiffRender();
  btMsg(T("已把这一处写回左边输入"));
}

/** 右边那份文本（比对用）：结果栏，或者另外挑一个文件 */
async function btDiffPickRight() {
  try {
    const p = await dlgOpen({
      title: T("挑一个文件跟输入比"), multiple: false, directory: false,
      filters: [{ name: T("文本 / 日志 / CSV"), extensions: ["txt", "log", "csv", "json", "md", "hex"] },
                { name: T("所有文件"), extensions: ["*"] }],
    });
    const path = typeof p === "string" ? p : (p && p.path);
    if (!path) { dcChipSel["bt-diff-right"] = new Set(["out"]); $id("bt-diff-right").dataset.val = "out"; dcChipPaint("bt-diff-right"); return; }
    const r = await invoke("file_read_text", { path });
    btDiffRight = { mode: "file", text: r.text, name: String(path).split(/[\\/]/).pop(), pinned: null };
    btDiffRender();
  } catch (e) {
    btMsg(T("导入失败：") + String(e && e.message ? e.message : e).slice(0, 90), true);
  }
}

/** 把编辑脚本折成并排的行：- 和 + 成对时算「改了」（一行两边都显示，方便看差异） */
function btDiffRows(ops) {
  const rows = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].t === "=") { rows.push({ t: "=", a: ops[i].a, b: ops[i].b }); i++; continue; }
    const dels = [], adds = [];
    while (i < ops.length && ops[i].t !== "=") {
      if (ops[i].t === "-") dels.push(ops[i].a); else adds.push(ops[i].b);
      i++;
    }
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) {
      const da = dels[k] == null ? null : dels[k];
      const db = adds[k] == null ? null : adds[k];
      rows.push({ t: da != null && db != null ? "~" : (da != null ? "-" : "+"), a: da, b: db });
    }
  }
  return rows;
}

/** 一行以内的高亮：掐掉公共前后缀，把中间那段标出来 */
function btDiffInline(x, y) {
  const maxP = Math.min(x.length, y.length);
  let p = 0;
  while (p < maxP && x[p] === y[p]) p++;
  let t = 0;
  while (t < maxP - p && x[x.length - 1 - t] === y[y.length - 1 - t]) t++;
  return {
    aPre: x.slice(0, p), aMid: x.slice(p, x.length - t), aSuf: t ? x.slice(x.length - t) : "",
    bPre: y.slice(0, p), bMid: y.slice(p, y.length - t), bSuf: t ? y.slice(y.length - t) : "",
  };
}

let btDiffState = { rows: [], blocks: [], cur: -1 };
let btDiffRight = { mode: "out", text: "", name: "", pinned: null };   // 右边比什么：结果栏（跟着输入走）/ 固定下来的副本 / 另外挑的文件

function btDiffRender() {
  const box = $id("bt-diff-body");
  if (!box) return;
  const icase = $id("bt-diff-icase").checked;
  const iws = $id("bt-diff-iws").checked;
  const norm = (t) => (iws ? t.trim() : t);
  const eq = (x, y) => (icase ? norm(x).toLowerCase() === norm(y).toLowerCase() : norm(x) === norm(y));
  const A = $id("bt-in").value.split("\n");
  const B = btDiffRightLines();
  const rows = btDiffRows(btDiffOps(A, B, eq));
  const blocks = [];
  rows.forEach((r, i) => {
    if (r.t === "=") return;
    if (!blocks.length || blocks[blocks.length - 1].end !== i - 1) blocks.push({ start: i, end: i });
    else blocks[blocks.length - 1].end = i;
  });
  let add = 0, del = 0, mod = 0;
  for (const r of rows) { if (r.t === "+") add++; else if (r.t === "-") del++; else if (r.t === "~") mod++; }
  const stat = $id("bt-diff-stat");
  const rightNote = btDiffRight.mode === "file" ? "　·　" + T("右边：") + btDiffRight.name
    : (btDiffRight.pinned != null ? "　·　" + T("右边已固定（不跟随输入）") : "");
  if (stat) stat.textContent = (blocks.length
    ? T("{n} 处不同").replace("{n}", blocks.length) + "　" + T("改 {m} · 加 {a} · 删 {d}").replace("{m}", mod).replace("{a}", add).replace("{d}", del)
    : T("两边完全一样")) + rightNote;
  const frag = document.createDocumentFragment();
  const mk = (cls, txt) => { const d = document.createElement("span"); d.className = cls; d.textContent = txt; return d; };
  const mkHl = (cls, pre, mid, suf) => {
    const d = document.createElement("span");
    d.className = cls;
    if (pre) d.appendChild(document.createTextNode(pre));
    if (mid) { const b = document.createElement("b"); b.className = "hl"; b.textContent = mid; d.appendChild(b); }
    if (suf) d.appendChild(document.createTextNode(suf));
    return d;
  };
  rows.forEach((r, i) => {
    const row = document.createElement("div");
    row.className = "btdiffrow " + (r.t === "~" ? "mod" : r.t === "-" ? "del" : r.t === "+" ? "add" : "");
    row.dataset.row = String(i);
    row.appendChild(mk("ln ln-l", r.a == null ? "" : String(r.a + 1)));
    row.appendChild(mk("tx tx-l", r.a == null ? "" : A[r.a]));
    const arrows = document.createElement("span");
    arrows.className = "arrows";
    if (r.t !== "=" && blocks.some((b) => b.start === i)) {
      const blk = blocks.find((b) => b.start === i);
      const bR = document.createElement("button");
      bR.type = "button";
      bR.textContent = ">";
      bR.title = T("把这一处搬到右边");
      bR.onclick = () => btDiffPushRight(blk);
      const bL = document.createElement("button");
      bL.type = "button";
      bL.textContent = "<";
      bL.title = T("把这一处写回左边输入");
      bL.onclick = () => btDiffPushLeft(blk);
      arrows.append(bR, bL);
    }
    row.appendChild(arrows);
    row.appendChild(mk("ln ln-r", r.b == null ? "" : String(r.b + 1)));
    row.appendChild(mk("tx tx-r", r.b == null ? "" : B[r.b]));
    if (r.t === "~") {
      const hl = btDiffInline(A[r.a], B[r.b]);
      row.replaceChild(mkHl("tx tx-l", hl.aPre, hl.aMid, hl.aSuf), row.children[1]);
      row.replaceChild(mkHl("tx tx-r", hl.bPre, hl.bMid, hl.bSuf), row.children[4]);
    }
    if (r.a == null || r.b == null) {
      row.classList.add("blank");
      for (const c of [...row.children]) c.classList.add("blank");
    }
    frag.appendChild(row);
  });
  box.textContent = "";
  box.appendChild(frag);
  btDiffState = { rows, blocks, cur: blocks.length ? 0 : -1 };
  for (const id of ["bt-diff-prev","bt-diff-next"]) $id(id).disabled = !blocks.length;
  btDiffSyncFollowBtn();
  btDiffMark();
}

function btDiffMark() {
  const box = $id("bt-diff-body");
  if (!box) return;
  for (const e of box.querySelectorAll(".cur")) e.classList.remove("cur");
  const b = btDiffState.blocks[btDiffState.cur];
  if (!b) return;
  for (let i = b.start; i <= b.end; i++) {
    const row = box.querySelector('[data-row="' + i + '"]');
    if (row) row.classList.add("cur");
  }
  const first = box.querySelector('[data-row="' + b.start + '"]');
  if (first) {
    const top = first.offsetTop - box.clientHeight / 2 + first.offsetHeight / 2;
    box.scrollTop = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, top));
  }
}

function btDiffGo(dir) {
  const n = btDiffState.blocks.length;
  if (!n) return;
  btDiffState.cur = ((btDiffState.cur + dir) % n + n) % n;
  btDiffMark();
}

function btDiffOpen(on) {
  const diff = $id("bt-diff");
  const grid = document.querySelector('.workpane[data-work="batch"] .btgrid');
  if (!diff || !grid) return;
  diff.hidden = !on;
  grid.hidden = on;
  if (on) btDiffRender();
  $id("bt-diff-open").setAttribute("aria-expanded", String(on));
  $id(on ? "bt-diff-close" : "bt-diff-open").focus();
}

function toolLabels(entries) {
  for (const [id, zh, eng] of entries) {
    const field = $id(id);
    if (!field) continue;
    field.setAttribute("aria-label", uiText(zh, eng));
    field.style.minWidth = "0";
  }
}

function batchLabels() {
  for (const key of ["bt-in-code","bt-out-code"]) {
    const trigger = $id(key);
    if (trigger) trigger.textContent = uiText("代码","Code");
  }
  const dl = $id("bt-download");
  if (dl) {
    const tip = uiText("另存为 (Ctrl+Shift+S)", "Save As (Ctrl+Shift+S)");
    dl.dataset.tip = tip;
    dl.title = tip;
    dl.setAttribute("aria-label", tip);
  }
  btSyncFilenames();
  toolLabels([
    ["bt-in", "批量文本输入", "Batch input"], ["bt-out", "处理结果", "Processed text"],
    ["bt-find", "查找内容", "Find text"], ["bt-replace", "替换内容", "Replacement text"],
    ["bt-gap", "发送间隔（毫秒）", "Send interval in milliseconds"],
  ]);
}

function calcLabels() {
  toolLabels([
    ["calc-expr", "计算表达式", "Expression"], ["calc-out", "计算结果", "Result"],
    ["dc-num", "进制转换输入", "Number to convert"], ["dc-json-in", "JSON 输入", "JSON input"],
    ["dc-json-out", "JSON 结果", "JSON output"], ["calc-split", "显示区高度", "Display height"],
  ]);
}
export function initBatch(opts) {
  if (opts && typeof opts.pushTx === "function") btPushTx = opts.pushTx;
  if (typeof opts?.getBatchTarget === "function") btGetTarget = opts.getBatchTarget;
  const box = $id("bt-in");
  if (!box || box.__bound) return;
  box.__bound = true;
  // REQ-17 ⑨：清空无意义空态示例占位文本
  box.placeholder = "";
  box.removeAttribute("placeholder");

  for (const [id, anchor] of [["bt-in","bt-import"],["bt-out","bt-copy"]]) {
    const editor = $id(id);
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.id = id + "-code";
    trigger.className = "btn small";
    trigger.setAttribute("aria-expanded","false");
    $id(anchor).before(trigger);
    trigger.onclick = async () => {
      trigger.disabled = true;
      try {
        const {bindCodePreview} = await import("./code-outline.js");
        batchPreviews.set(id,bindCodePreview({editor,trigger,source:editor.closest(".bted"),batch:true,
          name:() => box.dataset.filename || "",english:() => document.documentElement.dataset.lang === "en"}));
        trigger.onclick();
      } catch (e) { btMsg(String(e),true); }
      finally { trigger.disabled = false; }
    };
  }
  // REQ-17 ①②⑩⑪：紧凑单行编辑器头部 + 补充展示当前文件名 + 轻量边缘「另存为」图标与比对/诊断位
  const inHead = $id("bt-in-col")?.querySelector(".cardtitle");
  if (inHead && !$id("bt-in-filename")) {
    const fnEl = el("span", "bt-filename");
    fnEl.id = "bt-in-filename";
    const titleEl = inHead.querySelector(".btcoltitle");
    if (titleEl) titleEl.after(fnEl);
    else inHead.prepend(fnEl);
  }
  const outCol = $id("bt-out")?.closest(".btcol");
  const outHead = outCol?.querySelector(".cardtitle");
  if (outHead && !$id("bt-out-filename")) {
    const outFn = el("span", "bt-filename");
    outFn.id = "bt-out-filename";
    const outTitle = outHead.querySelector(".btcoltitle");
    if (outTitle) outTitle.after(outFn);
    else outHead.prepend(outFn);
  }
  const badge = el("button","btn small");
  badge.id = "bt-issues";
  badge.type = "button";
  badge.setAttribute("aria-live","polite");
  badge.onclick = btJumpIssue;
  const outActs = outHead?.querySelector(".btcolacts");
  const diffOpenBtn = $id("bt-diff-open");
  if (outActs) {
    outActs.prepend(badge);
    if (diffOpenBtn) {
      const dlBtn = $id("bt-download");
      if (dlBtn) dlBtn.before(diffOpenBtn);
      else outActs.appendChild(diffOpenBtn);
    }
  } else {
    $id("bt-count")?.before(badge);
  }
  const dlBtn = $id("bt-download");
  if (dlBtn) {
    dlBtn.classList.add("bt-icon-btn");
    dlBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 2.5h8l2.5 2.5v8.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M5.5 2.5v4h5v-4"/><path d="M5 13.5v-4h6v4"/></svg>';
  }
  // 快捷键 Ctrl+Shift+S 触发「另存为」（REQ-17 ⑩）
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || !(e.ctrlKey || e.metaKey) || !e.shiftKey || String(e.key).toLowerCase() !== "s") return;
    if (document.documentElement.dataset.tab !== "batch" || document.querySelector(".modal:not([hidden]), .kdmodal")) return;
    e.preventDefault();
    $id("bt-download")?.click();
  });
  const marks = el("div","bt-marks");
  marks.id = "bt-marks";
  marks.setAttribute("aria-hidden","true");
  const overlay = el("div","bt-overlay");
  overlay.appendChild(marks);
  box.before(overlay);
  for (const id of ["bt-copy","bt-out-to-in","bt-download"]) $id(id).dataset.tip = $id(id).title;
  batchLabels();
  $id("bt-msg")?.setAttribute("role", "status");
  $id("bt-gap").setAttribute("aria-describedby", "bt-msg");
  $id("bt-gap").addEventListener("input", e => {
    if (!e.target.hasAttribute("aria-invalid")) return;
    e.target.removeAttribute("aria-invalid");
    btMsg("");
  });
  $id("bt-diff-open").setAttribute("aria-controls", "bt-diff");
  $id("bt-diff-open").setAttribute("aria-expanded", String(!$id("bt-diff").hidden));

  for (const id of ["bt-trim", "bt-skip-empty", "bt-dedupe", "bt-sort", "bt-number", "bt-num-start",
                    "bt-prefix", "bt-suffix", "bt-case", "bt-format"]) {
    const n = $id(id);
    if (!n) continue;
    n.oninput = btRender;
    n.onchange = btRender;
  }
  box.oninput = btQueueRender;
  for (const id of ["bt-find", "bt-find-word", "bt-find-fuzzy", "bt-find-re", "bt-replace"]) {
    $id(id).oninput = () => {
      if (id === "bt-find-re" && $id(id).checked) $id("bt-find-fuzzy").checked = false;
      if (id === "bt-find-fuzzy" && $id(id).checked) $id("bt-find-re").checked = false;
      btUpdateCount();
    };
  }
  box.onclick = () => { btLastHit = null; btCurrent = -1; btUpdateCount(); };
  box.onkeyup = e => { if (e.key !== "F3" && btScope() === "sel") btUpdateCount(); };
  box.addEventListener("select", () => {
    if (btScope() === "sel" && (box.selectionStart !== btLastHit?.start || box.selectionEnd !== btLastHit?.end)) btUpdateCount();
  });
  $id("bt-find").addEventListener("input", () => btMsg(""));   // 重新输关键词就把旧提示清掉

  // 搜索 / 替换
  $id("bt-find-next").onclick = () => btFindStep(1);
  $id("bt-find-prev").onclick = () => btFindStep(-1);
  $id("bt-replace-one").onclick = btReplaceOne;
  $id("bt-replace-all").onclick = btReplaceAll;
  $id("bt-find").onkeydown = (e) => {
    if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
    if (e.key === "Enter") { e.preventDefault(); btFindStep(e.shiftKey ? -1 : 1); }
    if (e.key === "Escape") { e.preventDefault(); box.focus(); }
  };
  // F3 in the editor is local to the batch find/replace controls.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "F3" || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    if (document.documentElement.dataset.tab !== "batch" || document.querySelector(".modal:not([hidden]), .kdmodal")) return;
    e.preventDefault();
    btFindStep(e.shiftKey ? -1 : 1);
  });

  btInitChips();
  // 右栏这几张卡也是可折叠的（各自记状态）
  const btPane = document.querySelector('.parampane[data-param="batch"]');
  bindSections(btPane ? [...btPane.querySelectorAll(".dcsection")] : [], BT_OPEN_KEY, "bt-expand-all", "bt-collapse-all");

  // JSON / 大小写 / 缩进
  $id("bt-json-fmt").onclick = () => btJsonFormat(false);
  $id("bt-json-min").onclick = () => btJsonFormat(true);
  document.querySelectorAll(".bt-case-btn").forEach((b) => { b.onclick = () => btApply(btCase(b.dataset.case)); });
  $id("bt-indent-run").onclick = btIndentRun;
  $id("bt-out-to-in").onclick = () => {
    if (!btReady()) return;
    box.value = $id("bt-out").value;
    btRender();
    $id("bt-state").textContent = T("结果已搬回输入");
  };

  // 清空 / 复制 / 另存为 / 发送
  $id("bt-clear").onclick = () => { delete box.dataset.filename; box.value = ""; $id("bt-out").value = ""; btEol = ""; btSyncFilenames(); btRender(); };
  $id("bt-copy").onclick = async () => {
    if (!$id("bt-out").value) return;
    try { await navigator.clipboard.writeText($id("bt-out").value); $id("bt-state").textContent = T("已复制"); }
    catch (e) { $id("bt-state").textContent = T("复制失败：") + String(e).slice(0, 40); }
  };
  $id("bt-download").onclick = async () => {
    if (!btReady()) return;
    const result = $id("bt-out").value;
    try {
      const p = await dlgSave({ title: T("保存批量文本结果"), defaultPath: "batch.txt" });
      if (!p) return;
      await writeTextFile(p, result);
      $id("bt-state").textContent = T("已保存");
    } catch (e) { $id("bt-state").textContent = T("保存失败：") + String(e).slice(0, 40); }
  };
  $id("bt-send").onclick = btSendAll;
  btBindTarget();
  // 文本比对（左边输入 ↔ 右边结果）
  dcChips("bt-diff-right", [["out", T("结果")], ["file", T("文件…")]], {
    onChange: (v) => {
      const last = v;
      if (last === "file") { if (!btDiffRight.text) btDiffPickRight(); else btDiffRender(); }
      else { btDiffRight = { mode: "out", text: "", name: "", pinned: null }; btDiffRender(); }
    },
  });
  $id("bt-diff-open").onclick = () => btDiffOpen(true);
  $id("bt-diff-close").onclick = () => btDiffOpen(false);
  $id("bt-diff-follow").onclick = () => { btDiffRight.pinned = null; btDiffRender(); btMsg(T("右边恢复跟随输入")); };
  $id("bt-diff-prev").onclick = () => btDiffGo(-1);
  $id("bt-diff-next").onclick = () => btDiffGo(1);
  for (const id of ["bt-diff-icase", "bt-diff-iws"]) {
    const n = $id(id);
    if (n) n.onchange = btDiffRender;
  }
  // F7 / Shift+F7 由全局快捷键动作分发器执行，避免自定义绑定后同一按键被处理两次。
  document.addEventListener("keydown", (e) => {
    const pane = document.querySelector('.workpane[data-work="batch"]');
    if (!pane || pane.hidden || $id("bt-diff").hidden || e.defaultPrevented || e.isComposing
      || e.keyCode === 229 || document.querySelector(".modal:not([hidden]), .kdmodal")) return;
    if (e.key === "Escape") { e.preventDefault(); btDiffOpen(false); }
  });
  // 导入 / 示例（导入也能直接把文件拖到左边那个框上）
  $id("bt-import").onclick = () => btImportFile("");
  $id("bt-sample").onclick = () => {
    box.dataset.filename = "at-sample.txt";
    box.value = ["AT", "AT+NAME=KDock", "AT+BAUD=115200", "AT+SAVE", "AT+RESET"].join("\n");
    btSyncFilenames();
    btRender();
    btMsg(T("已填入示例（一行一条，像 AT 指令那样）"));
  };
  for (const taId of BT_ED) {
    const ta = $id(taId), ln = $id(taId + "-ln");
    if (!ta || !ln) continue;
    ta.addEventListener("scroll", () => {
      ln.scrollTop = ta.scrollTop;
      if (ta === box) marks.style.transform = "translateY(" + (-ta.scrollTop) + "px)";
    });
    for (const ev of ["click", "keyup", "mouseup", "select"]) ta.addEventListener(ev, btStatusRender);
  }
  if (typeof ResizeObserver === "function") {
    const grid = document.querySelector('.workpane[data-work="batch"] .btgrid');
    if (grid) new ResizeObserver(() => { btStatusRender(); btLineNumbersSoon(); }).observe(grid);
  }
  window.addEventListener("resize", () => { btLineNumbersSoon(); btStatusRender(); });
  getCurrentWebview().onDragDropEvent((ev) => {
    const pane = document.querySelector('.workpane[data-work="batch"]');
    const col = $id("bt-in-col");
    if (!pane || pane.hidden || !col) return;
    const t = ev.payload && ev.payload.type;
    col.classList.toggle("dragover", t === "over" || t === "enter");
    if (t === "drop") {
      col.classList.remove("dragover");
      const paths = (ev.payload && ev.payload.paths) || [];
      if (paths.length) btImportFile(paths[0]);
    }
  });
  btRender();
  // 切语言时把这一页里"运行时拼出来的"文字重画一遍
  onLang(() => {
    batchLabels();
    btInitChips();
    if (btPendingRender) btRender();
    btValidate();
    btOutput($id("bt-out").value);
    btUpdateCount();
    btMsg("");
    if (!btSending) $id("bt-state").textContent = "";
    if ($id("bt-diff") && !$id("bt-diff").hidden) btDiffRender();
  });
}

/* ============================== 计算器 ============================== */

let calcValue = 0;          // 当前值：显示区 / 位板 / 浮点区都读它
let calcEntry = "0";        // 传统计算器正在输入的数
let calcAcc = null;         // 累积值
let calcOp = null;          // 待执行的运算符
let calcFresh = true;       // 下一个数字是不是重新开始
let calcHexPad = false;     // 键盘按十六进制解释（跟着显示进制走）
let calcPadError = "";
let calcBase = "dec";       // 显示进制：dec / hex / oct / bin
let calcFloatShow = false;  // 显示区是不是在看 IEEE-754 单精度解释
const CALC_MARK_KEY = "kdock_calc_marked";   // 只有标记过的历史才写这里
const CALC_SPLIT_KEY = "kdock_calc_split";   // 上下比例

/** 历史：内存里是全部；只有 marked=true 的会写盘（没标记的关掉软件就没了） */
function calcHistLoad() {
  try {
    const a = JSON.parse(localStorage.getItem(CALC_MARK_KEY) || "[]");
    if (Array.isArray(a)) {
      return a.filter((x) => x && x.e != null).map((x) => ({ e: String(x.e), v: String(x.v), base: x.base || "dec", marked: true }));
    }
  } catch (_) {}
  return [];
}
function calcHistSave() {
  try {
    localStorage.setItem(CALC_MARK_KEY, JSON.stringify(calcHist.filter((h) => h.marked).map((h) => ({ e: h.e, v: h.v, base: h.base }))));
  } catch (_) {}
}
let calcHist = calcHistLoad();
/** 超长了先丢最老的没标记的（标记过的一律留着） */
function calcHistTrim() {
  while (calcHist.length > 200) {
    const i = calcHist.findLastIndex((h) => !h.marked);
    if (i < 0) break;
    calcHist.splice(i, 1);
  }
  if (calcHist.length > 400) calcHist = calcHist.slice(0, 400);
}

// 7 列 × 8 行 = 56 个键。左边这坨 = 传统计算器该有的算式符号 + 程序员要的 A-F / 位运算 / 位板操作，
// 下面两行是"进制显示 + 浮点"这几个大键（2 格宽）。
const PAD_KEYS = [
  // Only pressed mode buttons receive the selection style.
  [["以 16 进制显示", "base:hex", "base", 2], ["以 10 进制显示", "base:dec", "base", 2], ["以 2 进制显示", "base:bin", "base", 2], ["→ 浮点", "float", "base"]],
  [["☆ 标记这个数据", "mark", "", 7]],
  [["A", "d:A", "hexd"], ["B", "d:B", "hexd"], ["C", "d:C", "hexd"], ["D", "d:D", "hexd"], ["E", "d:E", "hexd"], ["F", "d:F", "hexd"], ["AC", "clear", "danger"]],
  [["<<", "op:<<", "op"], [">>", "op:>>", "op"], ["AND", "op:&", "op"], ["OR", "op:|", "op"], ["XOR", "op:^", "op"], ["NOT", "op:~", "op"], ["←", "back", "", 1, "退格（删一个字符）"]],
  [["7", "d:7", ""], ["8", "d:8", ""], ["9", "d:9", ""], ["÷", "op:/", "op"], ["×", "op:*", "op"], ["%", "pct", ""], ["±", "neg", ""]],
  [["4", "d:4", ""], ["5", "d:5", ""], ["6", "d:6", ""], ["−", "op:-", "op"], ["+", "op:+", "op"], ["x²", "sqr", "op"], ["√", "sqrt", ""]],
  [["1", "d:1", ""], ["2", "d:2", ""], ["3", "d:3", ""], ["xʸ", "op:**", "op"], ["1/x", "inv", ""], ["x³", "pow3", "op"], ["n!", "fact", "op"]],
  [["0", "d:0", ""], [".", "dot", ""], ["(", "ins:(", ""], [")", "ins:)", ""], ["字节交换", "bits:bswap", "base"], ["MOD", "op:%", "op"], ["CE", "ce", ""]],
  [["清零", "bits:zero", "bit"], ["取反", "bits:not", "bit"], ["<< 1", "bits:shl", "bit"], [">> 1", "bits:shr", "bit"], ["↺ 1", "bits:rol", "bit"], ["↻ 1", "bits:ror", "bit"], ["全反", "bits:not32", "bit"]],
  // 传统键盘必须有等号：以前只有 op:* / op:+，没有 eq 键，按完 7 × 8
  // 只能停在 8，calc-go 又只看表达式框，整条键盘算术是断的。
  [["=", "eq", "op eq", 7]],
];

/** 这个数字/字母键在当前进制下能不能按（跟 Windows 计算器一样：二进制只留 0/1） */
function calcDigitAllowed(ch) {
  if (/^[0-9]$/.test(ch)) return Number(ch) <= (calcBase === "bin" ? 1 : calcBase === "oct" ? 7 : 9);
  if (/^[A-F]$/.test(ch)) return calcBase === "hex";
  return true;
}

/** 从右往左每 n 个字符插一个分隔符："DEADBEEF" → "DEAD BEEF"、"1234567" → "1,234,567" */
function calcGroup(str, n, sep) {
  const raw = String(str).replace(/\s+/g, "");
  const sign = /^-/.test(raw) ? "-" : "";
  const a = sign ? raw.slice(1) : raw;
  let out = "";
  for (let i = 0; i < a.length; i++) {
    if (i && (a.length - i) % n === 0) out += sep;
    out += a[i];
  }
  return sign + out;
}
const calcFinite = value => typeof value === "bigint" || Number.isFinite(value);
const integerPart = value => typeof value === "bigint" ? value : Math.trunc(value);
const magnitude = value => value < 0 ? -value : value;

/** 这个值在当前（或指定）进制下人看的样子：10 进制 3 位一逗号，16/2 进制 4 位一空格，8 进制 3 位一空格 */
function calcFmt(v, base) {
  const b = base || calcBase;
  if (!calcFinite(v)) return String(v);
  if (b === "dec" && typeof v === "number" && (!Number.isInteger(v) || Math.abs(v) >= 1e21)) return String(v);
  const iv = integerPart(v);
  const sign = iv < 0 ? "-" : "";
  const a = magnitude(iv);
  if (b === "hex") return sign + "0x" + calcGroup(a.toString(16).toUpperCase(), 4, " ");
  if (b === "oct") return sign + "0o" + calcGroup(a.toString(8), 3, " ");
  if (b === "bin") return sign + "0b" + calcGroup(a.toString(2), 4, " ");
  return sign + calcGroup(String(a), 3, ",");
}
/** 当前进制的基数 + 小数/整数字面"看着像几进制" */
const calcBaseRadix = () => (calcBase === "hex" ? 16 : calcBase === "bin" ? 2 : calcBase === "oct" ? 8 : 10);

const calcNum = (v) => {
  if (!Number.isFinite(v)) return String(v);
  if (Number.isInteger(v) && Math.abs(v) < 1e21) return String(v);
  return String(Number(v.toFixed(10)));
};
const u32 = v => typeof v === "bigint" ? Number(BigInt.asUintN(32, v)) : Math.trunc(Number(v) || 0) >>> 0;
const u32hex = (v) => "0x" + u32(v).toString(16).toUpperCase().padStart(8, "0");

/** 位宽：跟着"敲进去的数位"或"这个值本身需要多少位"走，凑成 4 的倍数（8~64）。
 *  为什么要按数位：允许打 0036 这种前导零，数位本身就是用户想要的宽度。 */
function calcAutoBits(entryText, v) {
  const raw = String(entryText == null ? "" : entryText).trim();
  let radix = calcBaseRadix();
  if (/^-?0[xX]/.test(raw)) radix = 16;
  else if (/^-?0[bB]/.test(raw)) radix = 2;
  else if (/^-?0[oO]/.test(raw)) radix = 8;
  const txt = raw.replace(/^-?(0[xXbBoO])?/, "").replace(/[^0-9A-Fa-f]/g, "");
  let bits;
  if (txt) bits = Math.ceil((txt.length * Math.log2(radix)) / 4) * 4;
  else {
    const n = magnitude(integerPart(v));
    bits = Math.max(4, n.toString(2).length);
    bits = Math.ceil(bits / 4) * 4;
  }
  return Math.max(8, Math.min(64, bits));
}
/** 当前位宽（每次重画时按"正在敲的字面量/当前值"重算） */
let calcBits = 32;

function calcEntryValue() {
  const radix = calcBaseRadix();
  const raw = String(calcEntry || "0");
  if (radix === 10 && /[.eE]/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  const prefix = { 10: "", 16: "0x", 8: "0o", 2: "0b" }[radix];
  if (raw.length > CALC_MAX_BITS + 1) throw calcOverflow();
  if (raw === "-") return 0n;
  const n = checkedCalc(BigInt(prefix + raw.replace(/^-/, "")));
  return raw.startsWith("-") ? -n : n;
}

function fitCalcOutput() {
  const out = $id("calc-out");
  if (!out) return;
  out.title = out.value;
  out.style.fontSize = "";
  if (!out.clientWidth || out.scrollWidth <= out.clientWidth) return;
  const size = parseFloat(getComputedStyle(out).fontSize);
  if (size > 0) out.style.fontSize = Math.max(12, Math.floor(size * (out.clientWidth - 8) / out.scrollWidth)) + "px";
}

/** 显示区（大字）= 小字算式下面那一行；按当前进制/浮点模式画 */
function calcRenderBig() {
  if (calcStale) return;
  const out = $id("calc-out");
  if (!out) return;
  const v = calcValue;
  const tag = $id("calc-base");
  const typing = document.activeElement === out;
  if (calcFloatShow && calcFinite(v)) {
    if (!typing) out.value = String(Math.fround(Number(v)));
    if (tag) tag.textContent = "FLOAT32";
  } else {
    if (!typing) out.value = calcFmt(v);
    if (tag) tag.textContent = calcBase.toUpperCase();
  }
  fitCalcOutput();
  const wt = $id("calc-width-tag");
  if (wt) wt.textContent = T("位宽") + " " + calcBits;
  const sub = $id("calc-sub");
  if (sub) {
    if (!calcFinite(v)) sub.textContent = "";
    else {
      const u = u32(v);
      sub.textContent = (calcFloatShow ? "FLOAT32 " : "float ") + Math.fround(Number(v)) + " · " +
        "U32 " + calcFmt(u, "hex") + " · " + calcGroup(String(u), 3, ",");
    }
  }
}

function calcEntryFromValue(v) {
  if (typeof v === "bigint") return v.toString(calcBaseRadix()).toUpperCase();
  if (!Number.isFinite(v)) return "0";
  const r = calcBaseRadix();
  if (r === 10) return calcNum(v);
  const iv = Math.trunc(v);
  const sign = iv < 0 ? "-" : "";
  return sign + Math.abs(iv).toString(r).toUpperCase();
}

/** 换显示进制（同时把键盘的输入进制、能用哪些数字键跟着换） */
function calcSetBase(base, silent) {
  calcBase = ["hex", "oct", "bin", "dec"].includes(base) ? base : "dec";
  calcHexPad = calcBase === "hex";
  const pad = $id("calc-pad");
  if (pad) pad.classList.toggle("hexmode", calcHexPad);
  calcRenderPad();
  document.querySelectorAll(".calcbasebtn").forEach(b => calcPressed(b,b.dataset.base === calcBase));
  calcEntry = calcEntryFromValue(calcValue);
  calcFresh = true;
  if (!silent) {
    const hint = $id("calc-pad-hint");
    if (hint) hint.textContent = T(calcBase === "hex" ? "0x（十六进制输入）" : calcBase === "bin" ? "二进制输入" : calcBase === "oct" ? "八进制输入" : "十进制输入");
    if (!calcStale) calcSetValue(calcValue, false);
  } else {
    calcRenderBig();
  }
}

/** 更新结果区 / 进制 / 位板 / IEEE 读数；writeExpr=true 时把值回填表达式 */
function calcSetValue(v, writeExpr) {
  if (calcStale) calcShowStale(false);
  calcValue = v;
  const out = $id("calc-out");
  if (out) {
    const bad = !calcFinite(v) && typeof v !== "string";
    out.classList.toggle("bad", bad);
    if (bad) out.value = typeof v === "string" ? v : calcNum(v);
  }
  if (calcFinite(v)) calcBits = calcAutoBits(calcFresh ? null : calcEntry, v);
  calcRenderBig();
  if (out && !calcFinite(v) && typeof v !== "string") return;   // 出错时别覆盖错误文字
  calcRenderRadix(v);
  calcRenderBits();
  ieeeRenderLive(v);
}

let calcStale = false;

function calcShowStale(stale) {
  calcStale = stale;
  const label = uiText("上次有效值", "Last valid value");
  const expr = $id("calc-expr");
  if (expr) expr.setAttribute("aria-invalid", String(stale));
  for (const id of ["calc-expr-line", "calc-sub", "calc-radix2", "calc-bits", "calc-width-tag"]) {
    const node = $id(id);
    if (!node) continue;
    node.style.opacity = stale ? "0.55" : "";
    node.toggleAttribute("data-stale", stale);
    // 独立标记不会改写可复制的值，也不会在连续报错时叠加。
    const marker = node.querySelector(".calc-stale-label");
    if (marker) marker.remove();
    if (stale && ["calc-expr-line", "calc-sub", "calc-radix2"].includes(id)) {
      node.prepend(el("span", "calc-stale-label", label + " · "));
    }
  }
}

function calcError(msg) {
  const out = $id("calc-out");
  if (out) { out.classList.add("bad"); out.value = msg; fitCalcOutput(); }
  calcShowStale(true);
}

function calcPressed(button, on) {
  button.classList.toggle("on",on);
  button.setAttribute("aria-pressed",String(on));
}

function calcRenderPad() {
  const box = $id("calc-pad");
  if (!box) return;
  box.innerHTML = "";
  for (const row of PAD_KEYS) {
    for (const [label, act, cls, span, tip] of row) {
      const b = el("button", cls || "", label);
      b.type = "button";
      b.dataset.act = act;
      if (act.startsWith("base:")) calcPressed(b,act === "base:" + calcBase);
      if (act === "float") calcPressed(b,calcFloatShow);
      if (tip) b.title = T(tip);
      if (span) b.style.gridColumn = "span " + span;
      b.onclick = () => calcPadKey(act);
      box.appendChild(b);
    }
  }
  box.classList.toggle("hexmode", calcHexPad);
  // 当前进制用不上的数字键直接禁用（二进制里按 9 没意义）
  box.querySelectorAll("button").forEach((b) => {
    const act = b.dataset.act || "";
    const ch = act.startsWith("d:") ? act.slice(2) : "";
    if (ch.length === 1) b.disabled = !calcDigitAllowed(ch);
  });
}

function calcPadKey(act) {
  try { applyCalcKey(act); }
  catch (error) {
    calcOp = null;
    calcAcc = null;
    calcEntry = "0";
    calcFresh = true;
    calcError(String(error.message || error));
  }
}

function applyCalcKey(act) {
  const [kind, arg] = act.split(":");
  if (kind === "bits") { calcBitsOp(arg); return; }
  if (kind === "mark") { $id("calc-pad-hint").textContent = calcMarkCurrent(); return; }
  if (kind === "base") { calcSetBase(arg); return; }
  if (kind === "float") {
    calcFloatShow = !calcFloatShow;
    for (const button of $id("calc-pad").querySelectorAll("button")) {
      if (button.dataset.act === "float") calcPressed(button,calcFloatShow);
    }
    if ($id("calc-to-float")) calcPressed($id("calc-to-float"),calcFloatShow);
    calcRenderBig();
    $id("calc-pad-hint").textContent = T(calcFloatShow ? "显示：IEEE-754 单精度解释" : "显示：整数");
    return;
  }
  if (kind === "ce") {                        // CE：只清当前输入，不动累积值
    calcEntry = "0";
    calcFresh = true;
    $id("calc-pad-hint").textContent = T("重新开始");
    calcSetValue(0, false);
    return;
  }
  if (kind === "pow3" || kind === "sqr") {
    const n = calcEntryValue();
    const exponent = kind === "pow3" ? 3n : 2n;
    const v = calcFold(n, exponent, "**");
    calcEntry = calcEntryFromValue(v);
    calcFresh = true;
    $id("calc-pad-hint").textContent = calcNum(v);
    calcSetValue(v, false);
    calcLogPush(`(${n}) ** ${exponent}`, v);
    return;
  }
  if (kind === "fact") {
    const n0 = Math.trunc(Number(calcEntryValue()));
    if (n0 < 0 || n0 > 170) { $id("calc-pad-hint").textContent = T("阶乘只支持 0~170 的整数"); return; }
    let v = 1n;
    for (let i = 2; i <= n0; i++) v *= BigInt(i);
    calcEntry = calcEntryFromValue(v);
    calcFresh = true;
    $id("calc-pad-hint").textContent = calcNum(v);
    calcSetValue(v, false);
    calcLogPush(T("阶乘") + " " + n0 + "!", v);
    return;
  }
  if (kind === "hexmode") {                 // 切"键盘按十六进制解释"
    const cb = $id("calc-hexmode");
    if (cb) { cb.checked = !cb.checked; cb.dispatchEvent(new Event("change")); }
    return;
  }
  if (kind === "d") {
    if (calcFresh) { calcEntry = ""; calcFresh = false; calcPadError = ""; }
    calcEntry += arg;
    $id("calc-pad-hint").textContent = (calcHexPad ? "0x" : "") + calcEntry;
    calcSetValue(calcEntryValue(), false);
    return;
  }
  if (kind === "dot") {
    if (calcBase !== "dec") return;               // 只有十进制允许小数点
    if (calcFresh) { calcEntry = "0"; calcFresh = false; }
    if (!calcEntry.includes(".")) calcEntry += ".";
    $id("calc-pad-hint").textContent = calcEntry;
    calcSetValue(calcEntryValue(), false);
    return;
  }
  if (kind === "clear") {
    calcAcc = null; calcOp = null; calcEntry = "0"; calcFresh = true; calcPadError = "";
    $id("calc-pad-hint").textContent = T("重新开始");
    calcSetValue(0, true);
    return;
  }
  if (kind === "back") {
    calcEntry = calcEntry.slice(0, -1) || "0";
    $id("calc-pad-hint").textContent = (calcHexPad ? "0x" : "") + calcEntry;
    calcSetValue(calcEntryValue(), false);
    return;
  }
  if (kind === "neg") { calcEntry = calcEntryFromValue(-calcEntryValue()); $id("calc-pad-hint").textContent = calcEntry; calcSetValue(calcEntryValue(), false); return; }
  if (kind === "pct") { calcEntry = calcEntryFromValue(Number(calcEntryValue()) / 100); calcFresh = true; $id("calc-pad-hint").textContent = calcEntry; calcSetValue(calcEntryValue(), true); return; }
  if (kind === "sqrt") { const v = Math.sqrt(Number(calcEntryValue())); if (v < 0 || !Number.isFinite(v)) return calcError(T("负数不能开平方")); calcEntry = calcEntryFromValue(v); calcFresh = true; $id("calc-pad-hint").textContent = calcEntry; calcSetValue(v, true); return; }
  if (kind === "inv") { const v = Number(calcEntryValue()); if (v === 0) return calcError(T("0 没有倒数")); calcEntry = calcEntryFromValue(1 / v); calcFresh = true; $id("calc-pad-hint").textContent = calcEntry; calcSetValue(1 / v, true); return; }
  if (kind === "ins") { const inp = $id("calc-expr"); inp.value += arg; inp.focus(); return; }
  if (kind === "op") {
    const cur = calcEntryValue();
    if (arg === "~") {
      const v = calcFold(cur, 0n, "~");
      if (v === null) return;
      const label = `~(${cur})`;
      calcEntry = calcEntryFromValue(v);
      calcFresh = true;
      calcLogPush(label, v);
      calcExprSet(label);
      $id("calc-pad-hint").textContent = calcFmt(v);
      calcSetValue(v, false);
      return;
    }
    if (calcAcc === null || calcOp === null) calcAcc = cur;
    else calcAcc = calcFold(calcAcc, cur, calcOp);
    if (calcAcc === null) return;
    calcOp = arg;
    calcFresh = true;
    $id("calc-pad-hint").textContent = `${calcNum(calcAcc)} ${arg}`;
    calcSetValue(calcAcc, false);
    return;
  }
  if (kind === "eq") {
    const cur = calcEntryValue();
    const v = calcOp === null ? cur : calcFold(calcAcc, cur, calcOp);
    if (v === null) return;
    const label = calcOp === null ? String(cur) : `${calcAcc} ${calcOp} ${cur}`;
    calcAcc = null; calcOp = null; calcFresh = true;
    calcEntry = calcEntryFromValue(v);
    calcLogPush(label, v);
    calcExprSet(label);
    $id("calc-pad-hint").textContent = calcNum(v);
    calcSetValue(v, false);
  }
}

const CALC_MAX_BITS = 16384;
const calcOverflow = () => new RangeError(uiText("结果超出范围", "Result out of range"));
const bitLength = value => magnitude(value).toString(2).length;

function checkedCalc(value) {
  if (!calcFinite(value) || (typeof value === "bigint" && bitLength(value) > CALC_MAX_BITS)) throw calcOverflow();
  return value;
}

function multiplyIntegers(a, b) {
  if (a === 0n || b === 0n) return 0n;
  if (bitLength(a) + bitLength(b) - 1 > CALC_MAX_BITS) throw calcOverflow();
  return checkedCalc(a * b);
}

function integerPower(base, exponent) {
  if (exponent < 0n || exponent > BigInt(CALC_MAX_BITS)) throw calcOverflow();
  let result = 1n;
  while (exponent > 0n) {
    if (exponent & 1n) result = multiplyIntegers(result, base);
    exponent >>= 1n;
    if (exponent) base = multiplyIntegers(base, base);
  }
  return result;
}

// Expressions and keypad actions use the same operators. Only the dedicated
// U32 panel applies a width mask, never the right operand's display width.
function calcFold(a, b, op) {
  const exact = typeof a === "bigint" && typeof b === "bigint";
  if (!exact) {
    a = Number(a);
    b = Number(b);
  }
  if ((op === "/" || op === "%") && (b === 0 || b === 0n)) {
    throw new Error(op === "/" ? T("除数不能是 0") : T("取余的除数不能是 0"));
  }
  switch (op) {
    case "+": return checkedCalc(a + b);
    case "-": return checkedCalc(a - b);
    case "*": return exact ? multiplyIntegers(a, b) : checkedCalc(a * b);
    case "/": return checkedCalc(a / b);
    case "%": return checkedCalc(a % b);
    case "**": return exact ? integerPower(a, b) : checkedCalc(a ** b);
    case "&": return checkedCalc(a & b);
    case "|": return checkedCalc(a | b);
    case "^": return checkedCalc(a ^ b);
    case "~": return checkedCalc(~a);
    case "<<":
    case ">>":
      if (exact && (b < 0n || b > BigInt(CALC_MAX_BITS))) throw calcOverflow();
      if (exact && op === "<<" && a !== 0n && bitLength(a) + Number(b) > CALC_MAX_BITS) throw calcOverflow();
      return checkedCalc(op === "<<" ? a << b : a >> b);
    default: throw new Error(String(op));
  }
}

/* ------------------------- 表达式（C 风格） ------------------------- */

/** 全角符号 → 半角；只允许数字/运算符/括号/空格，别的一律拒绝（不 eval 任意代码） */
function calcSanitize(src) {
  const s = String(src)
    .replace(/[＋]/g, "+").replace(/[－—–−]/g, "-").replace(/[×＊]/g, "*").replace(/[÷／]/g, "/")
    .replace(/[（]/g, "(").replace(/[）]/g, ")").replace(/[＾]/g, "^").replace(/[，]/g, ",")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) throw new Error(T("空表达式"));
  if (!/^[0-9a-fA-FxXbBoO_\s+\-*/().,%<>&|^~]+$/.test(s)) {
    throw new Error(T("只能算数字和 + - * / % & | ^ ~ << >> ** 这些"));
  }
  return s;
}

export function calcEval(src) {
  const s = calcSanitize(src);
  // 手写递归下降（不用 eval/Function）：<< >> ** 必须排在单字符之前，否则会被拆成两个 <
  const toks = s.match(/0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|<<|>>|\*\*|[+\-*/%()<>&|^~,]|\S/g) || [];
  // Choose one numeric domain before evaluating. Hex digits E and F are
  // never exponent markers. Integer division truncates towards zero.
  const exact = !toks.some(t => !/^0[xob]/i.test(t) && /[.eE]/.test(t)) && !/\*\*\s*-/.test(s);
  let i = 0;
  const num = t => {
    const literal = t.replace(/_/g, "");
    if (/^0[xob]_|__|_$/i.test(t)) throw new Error(T("认不出这个数字：") + t);
    if (exact) {
      if (literal.length > CALC_MAX_BITS + 2) throw calcOverflow();
      return checkedCalc(BigInt(literal));
    }
    const n = Number(literal);
    if (!Number.isFinite(n)) throw new Error(T("认不出这个数字：") + t);
    return n;
  };
  const peek = () => toks[i];
  const eat = (t) => { if (toks[i] === t) { i++; return true; } return false; };
  const primary = () => {
    const t = peek();
    if (t === undefined) throw new Error(T("表达式没写完"));
    if (t === "(") { i++; const v = expr(); if (!eat(")")) throw new Error(T("括号没闭合")); return v; }
    if (t === "-") { i++; return -primary(); }
    if (t === "+") { i++; return primary(); }
    if (t === "~") { i++; return calcFold(primary(), 0n, "~"); }
    if (!/^(?:[0-9]|\.\d)/.test(t)) throw new Error(T("这里不该出现 ") + t);
    i++;
    return num(t);
  };
  const power = () => {
    const base = primary();
    if (!eat("**")) return base;
    return calcFold(base, power(), "**");
  };
  const chain = (next, operators) => () => {
    let value = next();
    while (operators.includes(peek())) {
      const op = toks[i++];
      value = calcFold(value, next(), op);
    }
    return value;
  };
  const mul = chain(power, ["*", "/", "%"]);
  const sum = chain(mul, ["+", "-"]);
  const shift = chain(sum, ["<<", ">>"]);
  const band = chain(shift, ["&"]);
  const bxor = chain(band, ["^"]);
  const bor = chain(bxor, ["|"]);
  const expr = () => bor();
  const val = expr();
  if (i < toks.length) throw new Error(T("多余的字符：") + toks.slice(i).join(" "));
  return checkedCalc(val);
}

/** 上面那行小字 = 这一步的算式 */
function calcExprLineSet(text) {
  const el = $id("calc-expr-line");
  if (el) el.textContent = text || "";
}
/** 写/清表达式（两边一起：下面的输入框 + 上面的过程显示） */
function calcExprSet(text) {
  const inp = $id("calc-expr");
  if (inp) inp.value = text || "";
  calcExprLineSet(text);
}
function calcExprClear() {
  const inp = $id("calc-expr");
  if (inp) inp.value = "";
  calcExprLineSet("");
}

/** 算完一步：顶部"历史计算过程"加一行（6*8 = 48），顺手记进右侧历史 */
function calcLogPush(text, v) {
  calcExprLineSet(text);
  calcHistPush(text, v);
  const box = $id("calc-log");
  if (!box) return;
  box.appendChild(el("div", "l", text + " = " + calcFmt(v)));
  while (box.children.length > 8) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

/** 大字结果那行可以直接键盘输入：按当前进制收数字，输入即视为"手改数据" → 原算式清空 */
function calcBindOutInput() {
  const out = $id("calc-out");
  if (!out || out.__bound) return;
  out.__bound = true;
  const apply = () => {
    const radix = calcBaseRadix();
    let t = String(out.value || "").replace(/[\s,]/g, "").replace(/^0[xbo]/i, "").replace(/^-/, "");
    t = t.replace(radix === 16 ? /[^0-9A-Fa-f]/g : radix === 10 ? /[^0-9]/g : radix === 8 ? /[^0-7]/g : /[^01]/g, "");
    if (!t) {
      calcEntry = "0";
      calcFresh = true;
      calcExprClear();
      calcSetValue(0, false);
      return;
    }
    calcEntry = (out.value.trim().startsWith("-") ? "-" : "") + t;
    calcFresh = false;
    calcExprClear();
    try { calcSetValue(calcEntryValue(), false); }
    catch (error) { calcError(String(error.message || error)); }
  };
  out.addEventListener("input", apply);
  out.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); out.blur(); }
  });
  out.addEventListener("blur", () => { calcFresh = true; calcRenderBig(); });
}

function calcRun(expr, record) {
  const src = expr !== undefined ? expr : $id("calc-expr").value;
  let v;
  try {
    v = calcEval(src);
    if (!calcFinite(v)) throw new Error(uiText("结果超出范围", "Result out of range"));
  } catch (e) {
    return calcError(String(e.message || e));
  }
  if (record !== false) calcLogPush(src, v);
  else calcExprLineSet(src);
  calcEntry = calcEntryFromValue(v);
  calcFresh = true;
  calcSetValue(v, false);
  // 表达式就是纯数字字面量时，位宽按它的数位来（0x001C → 16 位、0036 → 16 位）。
  // 必须放在 calcSetValue 之后：那里会按"值需要多少位"重算一遍，放前面会被它覆盖掉。
  if (calcFinite(v)) {
    const srcTxt = String(src == null ? "" : src).trim();
    const isLit = /^-?(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|[0-9]+)$/.test(srcTxt);
    if (isLit) {
      const b = calcAutoBits(srcTxt, v);
      if (b !== calcBits) { calcBits = b; calcRenderBig(); calcRenderBits(); }
    }
  }
  return v;
}

/* --------------------------- 进制 / 位板 --------------------------- */

function calcRenderRadix(v) {
  const rows = [];
  const push = (k, val, cls) => {
    const r = copyableRow();
    r.append(el("span", "k", k), el("span", "v" + (cls ? " " + cls : ""), val));
    rows.push(r);
  };
  // 右栏「各进制一览」：四种进制各一行，数值自带分隔符（10 进制 3 位一逗号、16/2 进制 4 位一空格）
  if (calcFinite(v)) {
    const iv = integerPart(v);
    push("HEX", calcFmt(iv, "hex"));
    push("DEC", calcFmt(iv, "dec"));
    push("OCT", calcFmt(iv, "oct"));
    push("BIN", calcFmt(iv, "bin"), "wrap");
    if (iv >= 0 && iv <= 0xffffffff) push(T("字节"), T(iv <= 0xff ? "1 字节" : iv <= 0xffff ? "2 字节" : "4 字节"));
    push(T("无符号 32 位"), `${u32hex(iv)}（${calcGroup(String(u32(iv)), 3, ",")}）`);
    push("float32", String(Math.fround(Number(iv))));
  } else {
    push(T("值"), String(v), "bad");
  }
  const r2 = $id("calc-radix2");
  if (r2) { r2.innerHTML = ""; rows.forEach((r) => r2.appendChild(r)); }
}

/** 32 位控制板：**按半字节分组**（一个半字节 = 一个十六进制位），8 个半字节分两行、MSB 在左，
 *  读法就是 0xDEAD / 0xBEEF 那样两行四个十六进制位；每一组上面标这一组的十六进制值 + 序号，
 *  底下标位号。点一下就能翻那一位（组内 4 个位 MSB 在左）。 */
/** 位板按可用高度自动折叠：4 行（32 位）放不下时只留 2 行（低 16 位），高 16 位用小字标在上面。
 *  REQ-18：键盘卡与位板卡在 1920x1032 / 1296x869 / 窄窗 / 最小窗下等高铺满、无失衡空白与裁切溢出。 */
function calcFitBits() {
  const pane = document.querySelector('.workpane[data-work="calc"]');
  const ops = pane && pane.querySelector(".calcops");
  const body = pane && pane.querySelector(".calcbody");
  const pad = pane && pane.querySelector(".calcpadcard");
  const card = pane && pane.querySelector(".calcprog");
  if (pane && ops && body && pad) {
    const stacked = getComputedStyle(body).flexDirection === "column";
    if (!stacked) {
      // 横向并排时交由 CSS Flex 等高拉伸铺满可用空间，杜绝硬编码 -20px 留白或高度失衡
      if (pad.style.height) pad.style.height = "";
      if (card && card.style.height) card.style.height = "";
    } else {
      const cs = getComputedStyle(pane);
      const inner = pane.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const outside = [...pane.children].filter((c) => c !== ops).reduce((a, c) => a + c.getBoundingClientRect().height, 0);
      const rows = [".calcexprctl", ".calcctl"].map((sel) => { const e = ops.querySelector(sel); return e ? e.getBoundingClientRect().height : 0; }).reduce((a, b) => a + b, 0);
      const h = Math.max(168, Math.floor((inner - outside - rows) * 0.56));
      if (Math.abs(pad.getBoundingClientRect().height - h) > 1) pad.style.height = h + "px";
    }
  }
  const box = $id("calc-bits");
  if (!box || !card) return;
  const others = [...card.children].filter((c) => c !== box).reduce((a, c) => a + c.getBoundingClientRect().height, 0);
  const avail = card.getBoundingClientRect().height - others - 16;
  const fold = avail < 168;
  if (box.classList.contains("fold16") !== fold) box.classList.toggle("fold16", fold);
  const tag = $id("calc-fold-tag");
  if (tag) {
    if (fold) {
      const hi = u32(calcValue) >>> 16;
      tag.textContent = T("已折叠高 16 位") + " 0x" + hi.toString(16).toUpperCase().padStart(4, "0");
    } else {
      tag.textContent = T("32 位全显示");
    }
  }
}

function calcRenderBits() {
  const box = $id("calc-bits");
  if (!box) return;
  const v = u32(calcValue);
  if (!box.children.length) {
    const grid = el("div", "bitgrid");
    // 4 行 × 2 个半字节：一行就是一个字节（DE AD / BE EF 这么读），比横着铺 4 个更好认
    for (let row = 3; row >= 0; row--) {             // row 3 = 最高字节（bit 31..24）
      const brow = el("div", "bitrow2");
      for (let nb = 1; nb >= 0; nb--) {              // 每行 2 个半字节
        const g = row * 2 + nb;
        const cell = el("div", "bitcell");
        const nib = el("div", "bitnib");
        nib.dataset.nib = String(g);
        nib.title = `bit ${g * 4 + 3}..${g * 4}`;
        nib.append(el("span", "d", "0"));   // 只显示这个半字节的值，位号下面已经有了，不用再标一遍
        const grp = el("div", "bitgrp");
        const idxGrp = el("div", "bitidxgrp");
        for (let k = 3; k >= 0; k--) {
          const bit = g * 4 + k;
          const b = el("button", "bit", "0");
          b.type = "button";
          b.dataset.bit = String(bit);
          b.onclick = () => {
            const nv = (u32(calcValue) ^ (1 << bit)) >>> 0;
            calcEntry = String(nv >>> 0);
            calcFresh = true;
            calcExprClear();             // 手改了一位 = 原算式不成立了
            const prev = u32(calcValue);
            calcSetValue(nv, false);
            calcBitChanged(prev, u32(nv));
          };
          grp.appendChild(b);
          idxGrp.appendChild(el("span", "bi", String(bit)));
        }
        cell.append(nib, grp, idxGrp);
        brow.appendChild(cell);
      }
      grid.appendChild(brow);
    }
    box.appendChild(grid);
  }
  box.querySelectorAll(".bit").forEach((b) => {
    const bit = Number(b.dataset.bit);
    const on = (v >>> bit) & 1;
    b.textContent = on ? "1" : "0";
    b.classList.toggle("on", !!on);
    b.setAttribute("aria-label", uiText("位 ", "Bit ") + bit);
    b.setAttribute("aria-pressed", String(!!on));
    b.title = `bit ${bit}（${on ? "1" : "0"}）`;
  });
  // 半字节那行小标：把这一组的 4 位读成一个十六进制位（0xABCD 里那个 A）
  calcFitBits();
  box.querySelectorAll(".bitnib").forEach((x) => {
    const nb = Number(x.dataset.nib);
    const d = (v >>> (nb * 4)) & 0xf;
    x.querySelector(".d").textContent = d.toString(16).toUpperCase();
    x.classList.toggle("on", d !== 0);
    x.classList.toggle("out", nb * 4 >= calcBits);     // 这一组在位宽之外 → 压暗
  });
}

function calcBitsOp(kind) {
  const v = u32(calcValue);
  const bits = Math.max(1, Math.min(32, calcBits || 32));
  const mask = bits >= 32 ? 0xffffffff : ((1 << bits) - 1) >>> 0;
  let nv = v;
  if (kind === "zero") nv = 0;
  else if (kind === "not") nv = (~v) & mask;                  // 取反：**只翻当前位宽**
  else if (kind === "not32") nv = (~v) >>> 0;                 // 全反：32 位都翻（面板上写的就是异或 0xFFFFFFFF）
  else if (kind === "shl") nv = ((v << 1) & mask) >>> 0;
  else if (kind === "shr") nv = (v >>> 1) & mask;
  else if (kind === "rol") nv = (((v << 1) | (v >>> (bits - 1))) & mask) >>> 0;
  else if (kind === "ror") nv = (((v >>> 1) | (v << (bits - 1))) & mask) >>> 0;
  else if (kind === "bitrev") {                                    // 位反转：本位宽内左右颠倒
    let x = 0;
    for (let i = 0; i < bits; i++) if ((v >>> i) & 1) x |= 1 << (bits - 1 - i);
    nv = x >>> 0;
  }
  else if (kind === "bswap") {                                     // 字节交换：本位宽内按字节反序
    let x = 0;
    const nbytes = Math.max(1, bits / 8);
    for (let i = 0; i < nbytes; i++) x |= ((v >>> (i * 8)) & 0xff) << ((nbytes - 1 - i) * 8);
    nv = x >>> 0;
  }
  else if (kind === "feed") { calcExprSet(u32hex(v)); calcRun(u32hex(v)); return; }
  if (kind !== "not32") nv = u32(nv) & (mask || 0xffffffff);   // 全反例外：它本来就是翻满 32 位
  calcEntry = String(nv);
  calcFresh = true;
  calcExprClear();                 // 手改过位 = 原算式不成立了，清掉
  const prev = u32(calcValue);
  calcSetValue(nv, false);
  calcBitChanged(prev, u32(nv));
}

/* --------------------- 浮点 ↔ 数值（左右互转） ---------------------
   照"翻译页面"那种做法：两个框并排摆着，在哪边输入都行，另一边实时跟着变 ——
   不让人先选"我要哪个方向"，也没有模式下拉/复选框。
   位侧认 0x / 0b 前缀，也认纯十进制整数；宽度 32/64 决定这串位怎么解释。 */

const fd32 = new DataView(new ArrayBuffer(4));
const fd64 = new DataView(new ArrayBuffer(8));
let flBusy = false;               // 防止两边 input 事件互相触发打成死循环

const flHex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).toUpperCase().padStart(2, "0")).join("");

/** 浮点侧输入 → 计算位、写回位侧/BIN/明细 */
function flFromFloat() {
  const inp = $id("fl-float"), bitsIn = $id("fl-bits"), binIn = $id("fl-bin"), out = $id("fl-out");
  if (!inp || !out) return;
  const raw = String(inp.value || "").trim();
  out.textContent = "";
  if (!raw) { if (bitsIn) bitsIn.value = ""; if (binIn) binIn.value = ""; return; }
  const low = raw.toLowerCase();
  const isSpecial = low === "nan" || low === "inf" || low === "+inf" || low === "infinity" || low === "+infinity" || low === "-inf" || low === "-infinity";
  const v = low === "nan" ? NaN
    : (low === "inf" || low === "+inf" || low === "infinity" || low === "+infinity") ? Infinity
    : (low === "-inf" || low === "-infinity") ? -Infinity
    : Number(raw.replace(/[,\s]/g, ""));
  if (!isSpecial && !Number.isFinite(v)) {
    out.appendChild(el("div", "sub", T("这不是个数：") + raw));
    return;
  }
  const f32 = Math.fround(v);
  fd32.setFloat32(0, f32, false);
  fd64.setFloat64(0, v, false);
  const h32 = flHex(fd32.buffer), h64 = flHex(fd64.buffer);
  const width = Number(($id("fl-width") || {}).dataset ? $id("fl-width").dataset.val : 32) || 32;
  const h = width === 64 ? h64 : h32;
  if (bitsIn && document.activeElement !== bitsIn) bitsIn.value = "0x" + h;
  if (binIn) {
    const bits = bigFromHex(h).toString(2).padStart(width, "0");
    binIn.value = bits.replace(/(.{8})(?=.)/g, "$1 ");
  }
  flDetail(v, h32, h64);
}

/** 位侧输入 → 反推浮点，写回浮点侧 */
function flFromBits() {
  const inp = $id("fl-bits"), flIn = $id("fl-float"), binIn = $id("fl-bin"), out = $id("fl-out");
  if (!inp || !out) return;
  const raw = String(inp.value || "").trim().replace(/[\s_]/g, "");
  out.textContent = "";
  if (!raw) { if (flIn && document.activeElement !== flIn) flIn.value = ""; if (binIn) binIn.value = ""; return; }
  try {
    let hex, width;
    if (/^0b[01]+$/i.test(raw)) {
      const bits = raw.slice(2);
      width = bits.length > 32 ? 64 : 32;
      hex = bigFromBin(bits).toString(16).toUpperCase().padStart(width / 4, "0");
    } else if (/^0x[0-9a-f]+$/i.test(raw)) {
      const t = raw.slice(2);
      width = t.length > 8 ? 64 : 32;
      hex = t.toUpperCase().padStart(width / 4, "0");
    } else if (/^[0-9a-f]+$/i.test(raw) && (raw.length === 8 || raw.length === 16)) {
      width = raw.length === 16 ? 64 : 32;
      hex = raw.toUpperCase().padStart(width / 4, "0");
    } else {
      // 纯十进制整数：按它自己的位宽（≤32 用 32，否则 64）
      const n = dcParse(raw, 10);
      width = (n < 0n ? -n : n) > 0xffffffffn ? 64 : 32;
      hex = (n < 0n ? n + (1n << BigInt(width)) : n).toString(16).toUpperCase().padStart(width / 4, "0");
    }
    if (hex.length !== width / 4 || !/^[0-9a-f]+$/i.test(hex)) throw new RangeError("32 / 64 bits");
    const bytes = new Uint8Array(width / 8);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    const dv = new DataView(bytes.buffer);
    const v = width === 32 ? dv.getFloat32(0, false) : dv.getFloat64(0, false);
    if (flIn && document.activeElement !== flIn) flIn.value = String(v);
    if (binIn) binIn.value = bigFromHex(hex).toString(2).padStart(width, "0").replace(/(.{8})(?=.)/g, "$1 ");
    fd32.setFloat32(0, Math.fround(v), false);
    fd64.setFloat64(0, v, false);
    flDetail(v, flHex(fd32.buffer), flHex(fd64.buffer));
  } catch (e) {
    out.appendChild(el("div", "sub", String(e.message || e)));
  }
}

/** 下半边那块明细：两种精度都给，附符号/阶码/尾数 */
function flDetail(v, h32, h64) {
  const out = $id("fl-out");
  if (!out) return;
  out.textContent = "";
  const push = (k, val, cls) => {
    const r = copyableRow();
    r.append(el("span", "k", k), el("span", "v" + (cls ? " " + cls : ""), val));
    out.appendChild(r);
    return r;
  };
  const row32 = push("float32", `0x${h32}  ·  ${Math.fround(v)}`, "calc-file-row");
  row32.title = T("点一下复制");
  const raw = parseInt(h32, 16) >>> 0;
  const sign = (raw >>> 31) & 1, exp = (raw >>> 23) & 0xff, mant = raw & 0x7fffff;
  push(T("符号"), sign ? T("-（负数）") : T("+（正数）"));
  push(T("阶码"), `${exp} − 127 = ${exp - 127}  (0x${exp.toString(16).toUpperCase().padStart(2, "0")})`);
  push(T("尾数"), "0x" + mant.toString(16).toUpperCase().padStart(6, "0"));
  const row64 = push("float64", `0x${h64}  ·  ${v}`, "calc-file-row");
  row64.title = T("点一下复制");
  push(T("科学计数"), Number.isFinite(v) ? v.toExponential(9) : String(v));
}

/** 十六进制串 → BigInt（不经过 Number，64 位也不丢精度） */
function bigFromHex(h) { return BigInt("0x" + (h || "0")); }
function bigFromBin(b) { return BigInt("0b" + (b || "0")); }

// 计算器里那个值也在实时喂过来（在计算器页按数字，这边跟着变）
function ieeeRenderLive(v) {
  const pane = document.querySelector('[data-work="datacalc"]');
  if (!pane || pane.hidden) return;
  const flIn = $id("fl-float"), bitsIn = $id("fl-bits");
  if (!flIn || !calcFinite(v)) return;
  if (document.activeElement === flIn || document.activeElement === bitsIn) return;
  flIn.value = String(v);
  flFromFloat();
}

/** 位侧/浮点侧互相喂的时候会各自触发 input，用 flBusy 掐掉回环 */
function flBindBoth() {
  const a = $id("fl-float"), b = $id("fl-bits");
  const guard = (fn) => () => {
    if (flBusy) return;
    flBusy = true;
    try { fn(); } finally { flBusy = false; }
  };
  if (a) a.addEventListener("input", guard(flFromFloat));
  if (b) b.addEventListener("input", guard(flFromBits));
}

/* ------------------------- 文件校验 / 哈希 ------------------------- */

let calcFile = "";
/** 能算的校验算法：key 与后端 file_digest 的字段同名，label 是显示名 */
const DC_ALGS = [
  ["crc32", "CRC32"],
  ["crc16ccitt", "CRC16/CCITT"],
  ["crc16modbus", "CRC16/MODBUS"],
  ["md5", "MD5"],
  ["sha1", "SHA1"],
  ["sha256", "SHA256"],
];
let dcFileRes = null;          // 最近一次算出来的结果（核对用）

function copyableRow() {
  const row = el("div", "row");
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.title = T("点一下复制这一行的值");
  row.style.minWidth = "0";
  row.style.overflowWrap = "anywhere";
  row.onkeydown = e => {
    if (e.defaultPrevented || e.isComposing || e.repeat || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    row.click();
  };
  return row;
}

function digestRow(k, v, mono, ownButton = false) {
  const r = ownButton ? el("div", "row") : copyableRow();
  r.append(el("span", "k", k), el("span", "v" + (mono ? " calc-file-row" : ""), v));
  return r;
}

/** 算完了往结果区写：只写选中的那几项 */
function dcFileRender(r, mark) {
  const box = $id("calc-file-out");
  if (!box) return;
  box.innerHTML = "";
  const picked = dcChipVal("dc-algs", true);
  const head = el("div", "row");
  head.append(el("span", "k", T("文件")), el("span", "v", `${r.path.split(/[\\/]/).pop()} · ${Number(r.size).toLocaleString()} ${T("字节")} · ${T("范围")} ${r.offset}+${r.length}`));
  head.title = r.path;
  box.appendChild(head);
  for (const [key, label] of DC_ALGS) {
    if (picked.length && !picked.includes(key)) continue;
    const val = String(r[key] == null ? "" : r[key]);
    const row = digestRow(label, val, true);
    if (mark) {
      const hit = mark.has(normHash(val));
      row.classList.add(hit ? "dchit" : "dcmiss");
      const flag = el("span", "flag", hit ? "✓" : "✗");
      row.appendChild(flag);
    }
    box.appendChild(row);
  }
  const line = el("div", "trow");
  const copyAll = el("button", "btn small", T("复制全部"));
  const toCalc = el("button", "btn small", T("→ 计算器"));
  const key = dcNumericKey(picked,r);
  toCalc.hidden = !key;
  const verify = $id("dc-verify")?.closest(".dcrow");
  if (verify) verify.hidden = false;
  line.append(copyAll, toCalc);
  box.appendChild(line);
  copyAll.onclick = async () => {
    const text = [...box.querySelectorAll(".row")].map((x) => x.textContent.replace(/[✓✗]$/, "")).join("\n");
    try { await navigator.clipboard.writeText(text); toastMini(T("已复制")); } catch (_) { toastMini(T("复制失败")); }
  };
  toCalc.onclick = () => {
    if (!key) return;
    const raw = String(r[key] == null ? "" : r[key]).replace(/[^0-9a-fA-Fx]/g, "");
    if (!raw) { toastMini(T("这一项没法当数算")); return; }
    calcExprSet(/^0x/i.test(raw) ? raw : "0x" + raw);
    calcRun(/^0x/i.test(raw) ? raw : "0x" + raw);
    toastMini(T("已填进计算器") + "：" + key);
  };
}

/** 归一化：小写、去掉 0x / 空格 / 冒号 / 横线，方便"粘一个值来核对" */
const normHash = (s) => String(s || "").toLowerCase().replace(/0x/g, "").replace(/[\s:\-]/g, "");

function dcNumericKey(picked,r) {
  return (picked.length ? picked : ["crc32"]).find(k =>
    (k === "crc32" || k.startsWith("crc16")) && /^(?:0x)?[\da-f]+$/i.test(String(r[k] ?? "").trim()));
}
let dcFileVersion = 0;
function dcFileClear() {
  dcFileVersion++;
  dcFileRes = null;
  const verify = $id("dc-verify")?.closest(".dcrow");
  if (verify) verify.hidden = true;
  if ($id("calc-file-out")) $id("calc-file-out").innerHTML = "";
  if ($id("calc-file-hint")) $id("calc-file-hint").textContent = "";
}
async function calcFileGo() {
  dcFileClear();
  const version = dcFileVersion;
  const box = $id("calc-file-out");
  const hint = $id("calc-file-hint");
  if (!box) return;
  // 路径可以直接粘（也可以点「选文件…」）
  const typed = ($id("calc-file-path") || {}).value;
  if (typed != null) calcFile = String(typed).trim();
  if (!calcFile) { box.innerHTML = ""; return; }
  box.innerHTML = "";
  box.appendChild(el("div", "sub", T("计算中…")));
  try {
    const r = await invoke("file_digest", {
      path: calcFile,
      offset: Number($id("calc-file-off").value) || 0,
      length: Number($id("calc-file-len").value) || 0,
    });
    if (version !== dcFileVersion) return;
    dcFileRes = r;
    if (!box) return;
    dcFileRender(r, dcVerifyMark());
    if (hint) hint.textContent = T("算完了") + " · " + new Date().toLocaleTimeString();
    if ($id("calc-file-into").checked) {
      const key = dcNumericKey(dcChipVal("dc-algs",true),r);
      if (!key) return;
      const raw = String(r[key] == null ? "" : r[key]).replace(/[^0-9a-fA-Fx]/g, "");
      if (raw) { const x = /^0x/i.test(raw) ? raw : "0x" + raw; calcExprSet(x); calcRun(x); }
    }
  } catch (e) {
    if (version !== dcFileVersion) return;
    if (box) { box.innerHTML = ""; box.appendChild(el("div", "sub", String(e))); }
    if (hint) hint.textContent = "";
  }
}

/** 核对框里粘了个值 → 返回"匹配上的那些值的集合"（没填就 null） */
function dcVerifyMark() {
  const inp = $id("dc-verify");
  const want = normHash(inp && inp.value);
  if (!want) return null;
  const set = new Set();
  for (const [key] of DC_ALGS) {
    if (dcFileRes && normHash(dcFileRes[key]) === want) set.add(want);
  }
  return set;
}

function dcVerifyGo() {
  if (!dcFileRes) { toastMini(T("先点「计算」")); return; }
  const mark = dcVerifyMark();
  if (!mark) { toastMini(T("先粘一个期望值")); return; }
  dcFileRender(dcFileRes, mark);
  const names = DC_ALGS.filter(([k]) => normHash(dcFileRes[k]) === normHash($id("dc-verify").value)).map(([, l]) => l);
  toastMini(names.length ? `${T("对得上")}：${names.join(" / ")}` : T("六项都对不上 —— 文件或范围可能不对"));
}

/* --------------------------- JSON 整理 --------------------------- */

/** 键排序（递归） */
/** 原生解析器只负责校验。排版时保留原始词法单元，避免 Number 舍入和对象重键覆盖。 */
export function formatToolJson(source, { indent = 2, sort = false } = {}) {
  JSON.parse(source);
  const tokens = source.match(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g);
  const unit = " ".repeat(Math.min(10, Math.max(0, indent)));
  let cursor = 0;
  let duplicate = null;

  function value(pad) {
    const open = tokens[cursor++];
    if (open !== "{" && open !== "[") return open;
    const object = open === "{";
    const close = object ? "}" : "]";
    const inner = pad + unit;
    const entries = [];
    const seen = object ? new Set() : null;
    while (tokens[cursor] !== close) {
      let key = "", prefix = "";
      if (object) {
        const raw = tokens[cursor++];
        cursor++; // 冒号
        key = JSON.parse(raw);
        if (seen.has(key) && duplicate === null) duplicate = raw;
        seen.add(key);
        prefix = raw + (unit ? ": " : ":");
      }
      entries.push({ key, text: prefix + value(inner) });
      if (tokens[cursor] === ",") cursor++;
    }
    cursor++;
    if (!entries.length) return open + close;
    if (object && sort) entries.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const line = unit ? "\n" + inner : "";
    return open + line + entries.map((entry) => entry.text).join("," + line) + (unit ? "\n" + pad : "") + close;
  }

  const text = value("");
  return { text, duplicate };
}

function jsonWarning(duplicate) {
  return uiText("警告：重复键 ", "Warning: duplicate key ") + duplicate.slice(0, 80)
    + uiText("，已保留全部值。", ". All values preserved.");
}

/** JSON 报错里那句 "at position 12 (line 3 column 4)" → 顺手把出错那一行也带出来 */
function dcJsonErrMsg(e, src) {
  const msg = String((e && e.message) || e);
  const m = /position (\d+)/.exec(msg);
  if (!m) return msg;
  const pos = Number(m[1]);
  const upto = src.slice(0, pos);
  const line = upto.split(/\r?\n/).length;
  const col = pos - upto.lastIndexOf("\n");
  const bad = src.split(/\r?\n/)[line - 1] || "";
  return `${msg}\n${T("第")} ${line} ${T("行第")} ${col} ${T("列")}${bad ? "：" + bad.trim().slice(0, 80) : ""}`;
}

function dcJson(mode) {
  const inp = $id("dc-json-in"), out = $id("dc-json-out"), hint = $id("dc-json-hint");
  if (!inp || !out) return;
  const src = String(inp.value || "");
  try {
    if (!src && mode !== "esc") { out.value = ""; if (hint) hint.textContent = T("先粘点 JSON"); return; }
    if (mode === "un") {                       // 反转义：把 \n \" \uXXXX 还原
      const literal = src;
      const wrapped = literal.startsWith('"') && literal.endsWith('"');
      out.value = JSON.parse(wrapped ? literal : '"' + src.replace(/(\\.)|"/g,(ch,esc) => esc || '\\"') + '"');
      if (hint) hint.textContent = T("反转义完成");
      return;
    }
    if (mode === "esc") {                      // 转义：整段变成一个字符串字面量
      out.value = JSON.stringify(src);
      if (hint) hint.textContent = T("已转义（可直接塞进代码）");
      return;
    }
    const indent = Number($id("dc-json-indent")?.dataset.val ?? 2);
    const result = formatToolJson(src, {
      indent: mode === "fmt" ? indent : 0,
      sort: !!$id("dc-json-sort")?.checked,
    });
    out.value = mode === "check" ? "" : result.text;
    if (result.duplicate !== null) {
      if (hint) hint.textContent = jsonWarning(result.duplicate);
      return;
    }
    if (mode === "check") {
      if (hint) hint.textContent = T("✅ JSON 合法");
      return;
    }
    if (hint) {
      const n = out.value.split(/\r?\n/).length;
      hint.textContent = (mode === "min" ? T("压缩完成") : T("格式化完成")) + ` · ${n} ${T("行")} · ${out.value.length} ${T("字符")}`;
    }
  } catch (e) {
    out.value = "";
    if (hint) hint.textContent = dcJsonErrMsg(e, src);
  } finally { dcJsonActions(); }
}

function dcJsonActions() {
  for (const id of ["dc-json-toin","dc-json-copy"]) {
    const button = $id(id);
    if (button) button.disabled = !$id("dc-json-out")?.value;
  }
}

/* --------------------------- 文本哈希 / HMAC --------------------------- */

async function dcHashGo() {
  const out = $id("hm-out");
  if (!out) return;
  out.innerHTML = "";
  const text = String(($id("hm-in") || {}).value || "");
  const key = String(($id("hm-key") || {}).value || "");
  const data = new TextEncoder().encode(text);
  try {
    for (const alg of ["SHA-1", "SHA-256", "SHA-384", "SHA-512"]) {
      const buf = await crypto.subtle.digest(alg, data);
      const hex = dcBytesHex(new Uint8Array(buf));
      out.appendChild(digestRow(alg, hex, true));
    }
    if (key) {
      const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const sig = await crypto.subtle.sign("HMAC", k, data);
      out.appendChild(digestRow("HMAC-SHA256", dcBytesHex(new Uint8Array(sig)), true));
    }
    out.appendChild(el("div", "sub", T("点一行复制")));
  } catch (e) {
    out.appendChild(el("div", "sub", String(e.message || e)));
  }
}

/* ------------------------------ 初始化 ------------------------------ */

function calcRenderHist() {
  const box = $id("calc-hist");
  if (!box) return;
  box.innerHTML = "";
  const count = $id("calc-hist-count");
  const n = calcHist.length;
  if (count) {
    const unit = uiText(" 条", n === 1 ? " entry" : " entries");
    count.textContent = n ? n + unit + " · ★ " + calcHist.filter((x) => x.marked).length : "";
  }
  if (!n) return;
  calcHist.forEach((h) => {
    const r = el("div", "r" + (h.marked ? " marked" : ""));
    const star = el("button", "star", h.marked ? "★" : "☆");
    star.type = "button";
    star.title = T(h.marked ? "取消标记（下次开机就不留了）" : "标记：高亮，并且保留到下次开机");
    star.onclick = (ev) => { ev.stopPropagation(); h.marked = !h.marked; calcHistSave(); calcRenderHist(); };
    r.append(star, el("span", "e", h.e || ""), el("span", "v", h.v));
    r.title = T("点一下填回算式");
    r.onclick = () => { $id("calc-expr").value = h.e; calcRun(h.e, false); };
    box.appendChild(r);
  });
}

/** 位板/位运算变化：等 700ms 不再动了再记一条（只记 from → to，纯数据） */
let calcBitPend = null;      // {from, to, timer}
function calcBitChanged(from, to) {
  if (calcBitPend === null) calcBitPend = { from, timer: null };
  calcBitPend.to = to;
  if (calcBitPend.timer) clearTimeout(calcBitPend.timer);
  calcBitPend.timer = setTimeout(() => {
    const p = calcBitPend;
    calcBitPend = null;
    if (!p || p.from === p.to) return;
    const val = calcFmt(p.from) + " → " + calcFmt(p.to);
    calcHist.unshift({ e: val, v: "", base: calcBase, marked: false });
    calcHistTrim();
    calcRenderHist();
  }, 700);
}

/** 记一条历史（只有标记过才会落盘） */
function calcHistPush(e, v) {
  const val = calcNum(v);
  const dup = calcHist.find((h) => h.e === e && h.v === val && !h.marked);
  if (!dup) calcHist.unshift({ e: String(e), v: val, base: calcBase, marked: false });
  calcHistTrim();
  calcRenderHist();
}

/** 标记/取消标记"当前这条"（显示区的算式 + 结果） */
function calcMarkCurrent() {
  if (calcStale) return uiText("请先修正算式", "Fix the expression first");
  const e = ($id("calc-expr").value || "").trim();      // 没算式就只记值
  const val = calcNum(calcValue);
  if (!calcFinite(calcValue)) return T("现在这个值没法标记");
  const hit = calcHist.find((h) => h.e === e && h.v === val && (h.e || h.v));
  if (hit) {
    hit.marked = !hit.marked;
    hit.base = calcBase;
    calcHistSave(); calcRenderHist();
    return hit.marked ? T("已标记（会保留到下次开机）") : T("已取消标记");
  }
  calcHist.unshift({ e, v: val, base: calcBase, marked: true });
  toastMini(e ? T("已标记（会保留到下次开机）") : T("已标记（会保留到下次开机）"));
  calcHistTrim(); calcHistSave(); calcRenderHist();
  return T("已标记（会保留到下次开机）");
}

function calcRenderBaud() {
  const box = $id("calc-baud");
  if (!box) return;
  box.innerHTML = "";
  for (const b of [9600, 57600, 115200, 230400, 460800, 921600]) {
    const us = 1e6 / b;
    const r = el("div", "row");
    r.append(el("span", "k", String(b)), el("span", "v", `${us.toFixed(2)} µs/${T("位")} · ${T("一字节约")} ${(us * 10).toFixed(0)} µs`));
    box.appendChild(r);
  }
}


/* ============================== 数据计算（二级菜单） ==============================
   文件校验 / IEEE 浮点在下面各自的函数里；这里放：进制·字节序、AES、RSA、视频带宽计算。
   AES / RSA 走系统 WebCrypto —— 全在本机算，密钥只在这个框里，不写盘、不外发。 */

/** 点一行就把那一行的值复制走（各进制一览 / 换算结果都用它） */
function dcBindRowCopy(boxId) {
  const box = $id(boxId);
  if (!box) return;
  box.addEventListener("click", async (ev) => {
    const row = ev.target.closest(".row");
    if (!row) return;
    const v = (row.querySelector(".v") || {}).textContent || "";
    try { await navigator.clipboard.writeText(v); toastMini(T("已复制：") + v); } catch (_) { toastMini(v); }
  });
}
function toastMini(text) {
  const h = $id("calc-pad-hint");
  if (h) h.textContent = text;
  if (window.kdockToast) window.kdockToast(text);
}

/** 任意进制写法的数值字面量 → BigInt（0x / 0b / 0o / 逗号 / 下划线 / 空格 都认） */
export function dcParse(str, defRadix = 10) {
  let t = String(str == null ? "" : str).trim().replace(/[,\s_]/g, "");
  if (!t) throw new Error(T("先填一个数"));
  const neg = t.startsWith("-");
  if (neg || t.startsWith("+")) t = t.slice(1);
  let radix = defRadix;
  if (/^0[xX]/.test(t)) { radix = 16; t = t.slice(2); }
  else if (/^0[bB]/.test(t)) { radix = 2; t = t.slice(2); }
  else if (/^0[oO]/.test(t)) { radix = 8; t = t.slice(2); }
  if (!t) throw new Error(T("先填一个数"));
  const digits = "0123456789abcdefghijklmnopqrstuvwxyz";
  if (!Number.isInteger(radix) || radix < 2 || radix > digits.length) throw new RangeError("2–36");
  let v = 0n;
  for (const ch of t.toLowerCase()) {
    const d = digits.indexOf(ch);
    if (d < 0 || d >= radix) throw new Error(radix + " " + T("进制里没有这个字符：") + ch);
    v = v * BigInt(radix) + BigInt(d);
  }
  return neg ? -v : v;
}

function dcGo() {
  const out = $id("dc-out");
  if (!out) return;
  out.innerHTML = "";
  const bits = Number(dcChipVal("dc-bits") || ($id("dc-bits") && $id("dc-bits").dataset && $id("dc-bits").dataset.val)) || 32;
  let v;
  try { v = dcParse($id("dc-num").value, 10); } catch (e) { out.append(digestRow(T("出错"), String(e.message || e))); return; }
  const mask = (1n << BigInt(bits)) - 1n;
  const u = v & mask;
  const signed = (u >> BigInt(bits - 1)) & 1n ? u - (1n << BigInt(bits)) : u;
  const hex = u.toString(16).toUpperCase().padStart(bits / 4, "0");
  const bin = u.toString(2).padStart(bits, "0");
  const oct = u.toString(8).padStart(Math.ceil(bits / 3), "0");
  const nbytes = bits / 8;
  const be = [];
  for (let i = nbytes - 1; i >= 0; i--) be.push(((u >> BigInt(i * 8)) & 0xffn).toString(16).padStart(2, "0"));
  const push = (k, val) => out.append(digestRow(k, val, true));
  push(bits + " " + T("位"), "0x" + calcGroup(hex, 4, " "));
  push("DEC（" + T("有符号") + "）", calcGroup(signed.toString(), 3, ","));
  push("DEC（" + T("无符号") + "）", calcGroup(u.toString(), 3, ","));
  push("OCT", calcGroup(oct, 3, " "));
  push("BIN", calcGroup(bin, 4, " "));
  const beUp = be.map((b) => b.toUpperCase());
  push(T("字节序") + "（大端）", "0x" + beUp.join(" "));
  push(T("字节序") + "（小端）", "0x" + beUp.slice().reverse().join(" "));
  // ASCII 可打印字符（不可打印用 .）
  const ascii = be.map((b) => { const c = parseInt(b, 16); return c >= 32 && c < 127 ? String.fromCharCode(c) : "."; }).join("");
  push("ASCII", ascii);
}

/* ---------- 小选择器（chips）：单选看着像"标签"，比下拉/复选框紧凑也好认 ---------- */
const dcChipSel = {};                    // id -> Set(选中的值)
function dcChips(id, items, opts) {
  const box = $id(id);
  if (!box) return;
  const multi = !!(opts && opts.multi);
  const def = box.dataset.val || (items[0] && items[0][0]);
  dcChipSel[id] = new Set(multi ? String(def).split(",").filter(Boolean) : [String(def)]);
  box.textContent = "";
  for (const [val, label] of items) {
    const b = el("button", "chip", label);
    b.type = "button";
    b.dataset.val = val;
    b.onclick = () => {
      const sel = dcChipSel[id];
      if (multi) { if (sel.has(val)) sel.delete(val); else sel.add(val); }
      else { sel.clear(); sel.add(val); box.dataset.val = val; }
      dcChipPaint(id);
      if (opts && opts.onChange) opts.onChange(dcChipVal(id, multi));
    };
    box.appendChild(b);
  }
  dcChipPaint(id);
}
function dcChipPaint(id) {
  const box = $id(id);
  if (!box) return;
  const sel = dcChipSel[id] || new Set();
  for (const b of box.querySelectorAll("button")) {
    const selected = sel.has(b.dataset.val);
    b.classList.toggle("on", selected);
    b.setAttribute("aria-pressed", String(selected));
  }
}
function dcChipVal(id, multi) {
  const arr = [...(dcChipSel[id] || new Set())];
  return multi ? arr : (arr[0] || "");
}

/* ---------- AES（WebCrypto） ---------- */
function dcB64(buf) {
  const u8 = new Uint8Array(buf);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
function dcUnB64(s) {
  const t = String(s || "").replace(/\s+/g, "");
  if (!t) throw new Error(T("先填内容"));
  const bin = atob(t);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
function dcHexBytes(s) {
  const t = String(s || "").replace(/[^0-9a-fA-F]/g, "");
  if (!t || t.length % 2) throw new Error(T("hex 得是偶数个字符"));
  const u = new Uint8Array(t.length / 2);
  for (let i = 0; i < u.length; i++) u[i] = parseInt(t.slice(i * 2, i * 2 + 2), 16);
  return u;
}
const dcBytesHex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
/** 输入框里那坨：整段都是 hex 字符（可带空格/冒号）且长度为偶数 → 按 hex；否则按 base64 */
function dcBytes(s, what) {
  const t = String(s == null ? "" : s).trim();
  if (!t) throw new Error(T("先填") + what);
  const bare = t.replace(/[\s:]/g, "");
  if (/^[0-9a-fA-F]+$/.test(bare) && bare.length % 2 === 0) return dcHexBytes(bare);
  return dcUnB64(t);
}
/** 按用户选的格式解析输入；auto = 像 hex 就 hex、像 base64 就 base64、其余按文本 */
function dcParseBytes(s, fmt, what) {
  const t = String(s == null ? "" : s);
  if (!t.trim()) throw new Error(T("先填") + what);
  if (fmt === "hex") return dcHexBytes(t);
  if (fmt === "b64") return dcUnB64(t);
  if (fmt === "text") return new TextEncoder().encode(t);
  const bare = t.trim().replace(/[\s:]/g, "");
  if (/^[0-9a-fA-F]+$/.test(bare) && bare.length % 2 === 0 && bare.length >= 16) return dcHexBytes(bare);
  if (/^[A-Za-z0-9+/=\s]+$/.test(t) && t.trim().length % 4 === 0 && t.trim().length >= 16) {
    try { return dcUnB64(t); } catch (_) { /* 落回文本 */ }
  }
  return new TextEncoder().encode(t);
}
/** 密钥：HEX / Base64 / 正好那么长的文本都认（在线工具一般也这么干） */
function dcKeyBytes(s, nbytes) {
  const t = String(s == null ? "" : s).trim();
  if (!t) throw new Error(T("先填密钥"));
  const bare = t.replace(/[\s:]/g, "");
  if (/^[0-9a-fA-F]+$/.test(bare) && bare.length === nbytes * 2) return dcHexBytes(bare);
  try { const u = dcUnB64(t); if (u.length === nbytes) return u; } catch (_) {}
  const utf = new TextEncoder().encode(t);
  if (utf.length === nbytes) return utf;
  throw new Error(T("密钥长度不对") + `：要 ${nbytes} ${T("字节")}（HEX ${nbytes * 2} 个字符 / Base64 / 正好 ${nbytes} 字节的文本），现在是 HEX ${bare.length} 个字符或文本 ${utf.length} 字节`);
}
const dcRandomBytes = (n) => { const u = new Uint8Array(n); crypto.getRandomValues(u); return u; };

async function dcAes(dir) {
  const out = $id("aes-out"), hint = $id("aes-hint");
  if (!out) return;
  out.innerHTML = "";
  try {
    const mode = dcChipVal("aes-mode") || "GCM";        // CBC / CTR / GCM
    const bits = Number(dcChipVal("aes-bits") || 256);
    const keyBytes = dcKeyBytes($id("aes-key").value, bits / 8);
    const iv = dcBytes($id("aes-iv").value, "IV");
    const okIv = mode === "GCM" ? [8, 12, 16] : [16];
    if (!okIv.includes(iv.length)) {
      throw new Error("IV " + T("长度不对") + "：" + iv.length + " " + T("字节") +
        (mode === "GCM" ? "（GCM 要 12 字节，8/16 也收）" : "（" + mode + " 要 16 字节）"));
    }
    const alg = { name: "AES-" + mode };
    const key = await crypto.subtle.importKey("raw", keyBytes, alg, false, [dir === "enc" ? "encrypt" : "decrypt"]);
    // 注意：CTR 的参数叫 counter（不是 iv），而且还要给 length —— 传错 WebCrypto 直接抛错
    const params = mode === "GCM" ? { name: "AES-GCM", iv, tagLength: 128 }
      : mode === "CTR" ? { name: "AES-CTR", counter: iv, length: 64 }
      : { name: "AES-CBC", iv };
    const infmt = dcChipVal("aes-infmt") || "auto";
    const outfmt = dcChipVal("aes-outfmt") || "both";
    if (dir === "enc") {
      const data = dcParseBytes($id("aes-in").value, infmt === "auto" ? "text" : infmt, T("明文"));
      const buf = await crypto.subtle.encrypt(params, key, data);
      dcAesOut(out, new Uint8Array(buf), outfmt);
      if (hint) hint.textContent = T("加密完成") + `：${data.length} → ${buf.byteLength} ${T("字节")}`;
    } else {
      const buf = await crypto.subtle.decrypt(params, key, dcParseBytes($id("aes-in").value, infmt, T("密文")));
      dcAesOut(out, new Uint8Array(buf), outfmt === "text" ? "text" : outfmt, true);
      if (hint) hint.textContent = T("解密完成") + `：${buf.byteLength} ${T("字节")}`;
    }
  } catch (e) {
    const msg = String((e && e.name) === "OperationError" ? T("解密失败：密钥 / IV / 密文对不上，或者数据被改过") : (e.message || e));
    out.append(digestRow(T("出错"), msg, true));
    if (hint) hint.textContent = "";
  }
}

/** 结果按选定的输出格式写（both = base64 + hex 都给；解密时还能给文本） */
function dcAesOut(out, u8, fmt, fromDecrypt) {
  if (fmt === "both" || fmt === "b64") out.appendChild(digestRow("base64", dcB64(u8), true));
  if (fmt === "both" || fmt === "hex") out.appendChild(digestRow("hex", dcBytesHex(u8), true));
  if (fmt === "text" || (fromDecrypt && fmt === "both")) {
    try { out.appendChild(digestRow(T("文本"), new TextDecoder().decode(u8), true)); } catch (_) {}
  }
  out.appendChild(el("div", "sub", T("点一行复制")));
}

/* ---------- RSA（WebCrypto：OAEP 加解密 + PKCS1 签名验签） ---------- */
function dcPemToBuf(pem) {
  const m = String(pem).match(/-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/);
  const body = (m ? m[1] : String(pem)).replace(/[^A-Za-z0-9+/=]/g, "");
  if (!body) throw new Error(T("PEM 里没找到 base64 正文"));
  const bin = atob(body);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u.buffer;
}
async function dcRsaKey(which, use) {   // which: pub/prv；use: enc/sign
  const pem = $id("rsa-key").value;
  if (!String(pem).trim()) throw new Error(T("先把 PEM 密钥粘进来（或选文件）"));
  const fmt = which === "pub" ? "spki" : "pkcs8";
  if (use === "sign") {
    return crypto.subtle.importKey(fmt, dcPemToBuf(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, true,
      [which === "pub" ? "verify" : "sign"]);
  }
  return crypto.subtle.importKey(fmt, dcPemToBuf(pem), { name: "RSA-OAEP", hash: "SHA-256" }, true,
    [which === "pub" ? "encrypt" : "decrypt"]);
}

/** 顺手报一下这把钥匙多少位（导入成功就拿得到 modulusLength） */
async function dcRsaKeyInfo() {
  const el2 = $id("rsa-keyinfo");
  if (!el2) return;
  const pem = String(($id("rsa-key") || {}).value || "");
  if (!pem.trim()) { el2.textContent = ""; return; }
  // 注意：私钥只能用 decrypt/sign 这类用途导入（拿 ["encrypt"] 导私钥会直接抛错）
  for (const [fmt, label, use] of [["spki", T("公钥"), "encrypt"], ["pkcs8", T("私钥"), "decrypt"]]) {
    try {
      const k = await crypto.subtle.importKey(fmt, dcPemToBuf(pem), { name: "RSA-OAEP", hash: "SHA-256" }, true, [use]);
      el2.textContent = `${label} · RSA ${k.algorithm.modulusLength} ${T("位")} · ${(k.algorithm.publicExponent ? "e=65537" : "")}`;
      return;
    } catch (_) {}
  }
  el2.textContent = T("这把钥匙认不出来（要 SPKI/PKCS#8 的 PEM 或 DER）");
}

/** 生成一对 RSA 密钥（同一个模数既能 OAEP 加密也能 PKCS#1 签名，跟在线工具一致） */
async function dcRsaGen() {
  const out = $id("rsa-out"), hint = $id("rsa-hint");
  if (!out) return;
  const bits = Number(dcChipVal("rsa-genbits") || 2048);
  out.innerHTML = "";
  if (hint) hint.textContent = T("正在生成…") + `（${bits} ${T("位")}，可能要一两秒）`;
  try {
    const kp = await crypto.subtle.generateKey(
      { name: "RSA-OAEP", modulusLength: bits, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true, ["encrypt", "decrypt"],
    );
    const spki = await crypto.subtle.exportKey("spki", kp.publicKey);
    const pkcs8 = await crypto.subtle.exportKey("pkcs8", kp.privateKey);
    const pubPem = dcPem("PUBLIC KEY", spki), prvPem = dcPem("PRIVATE KEY", pkcs8);
    $id("rsa-key").value = prvPem;          // 默认把私钥放进框里（签名/解密都要它）
    out.appendChild(el("div", "sub", T("密钥对已生成（框里放的是私钥；公钥在下面，复制给对方）")));
    for (const [label, pem] of [[T("公钥"), pubPem], [T("私钥"), prvPem]]) {
      const row = digestRow(label, pem.replace(/\r?\n/g, " ⏎ "), true, true);
      const b = el("button", "btn small", T("复制"));
      b.onclick = async (ev) => {
        ev.stopPropagation();
        try { await navigator.clipboard.writeText(pem); toastMini(T("已复制") + " " + label); } catch (_) { toastMini(T("复制失败")); }
      };
      row.appendChild(b);
      out.appendChild(row);
    }
    if (hint) hint.textContent = T("生成完成") + `：RSA ${bits}`;
    dcRsaKeyInfo();
  } catch (e) {
    out.appendChild(digestRow(T("出错"), String(e.message || e), true));
    if (hint) hint.textContent = "";
  }
}

/** 导出成 PEM（64 列换行） */
function dcPem(label, buf) {
  const b64 = dcB64(buf).replace(/(.{64})/g, "$1\n").replace(/\n$/, "");
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----`;
}

async function dcRsa(op) {
  const out = $id("rsa-out"), hint = $id("rsa-hint");
  if (!out) return;
  out.innerHTML = "";
  try {
    const text = $id("rsa-in").value;
    if (op === "enc") {
      const k = await dcRsaKey("pub", "enc");
      const buf = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, k, new TextEncoder().encode(text));
      out.append(digestRow("base64", dcB64(buf), true), digestRow("hex", dcBytesHex(new Uint8Array(buf)), true));
      if (hint) hint.textContent = T("加密完成") + "：" + buf.byteLength + " " + T("字节");
    } else if (op === "dec") {
      const k = await dcRsaKey("prv", "enc");
      const buf = await crypto.subtle.decrypt({ name: "RSA-OAEP" }, k, dcUnB64(text));
      out.append(digestRow(T("明文"), new TextDecoder().decode(buf), true));
      if (hint) hint.textContent = T("解密完成") + "：" + buf.byteLength + " " + T("字节");
    } else if (op === "sign") {
      const k = await dcRsaKey("prv", "sign");
      const sig = await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, k, new TextEncoder().encode(text));
      out.append(digestRow("base64", dcB64(sig), true), digestRow("hex", dcBytesHex(new Uint8Array(sig)), true));
      if (hint) hint.textContent = T("签名完成") + "：" + sig.byteLength + " " + T("字节");
    } else {
      const k = await dcRsaKey("pub", "sign");
      const msg = new TextEncoder().encode($id("rsa-msg").value);
      const ok = await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, k, dcUnB64(text), msg);
      out.append(digestRow(T("验签结果"), ok ? T("✅ 通过（签名对得上）") : T("❌ 不通过（改了内容或不是这把公钥）"), true));
      if (hint) hint.textContent = "";
    }
  } catch (e) {
    out.append(digestRow(T("出错"), String(e.message || e), true));
    if (hint) hint.textContent = "";
  }
}

/* ---------- 视频带宽计算（数据计算页第 8 块） ----------
   算法在 video-bandwidth.js 里（纯函数、不碰 DOM）：这里只负责输入框、四个带宽数、
   时序明细、以及"逐接口版本能不能扛住"那三条列表。 */
const VB_GROUPS = [["dp", "DisplayPort"], ["hdmi", "HDMI"], ["dpam", "DisplayPort Alt Mode on USB-C"]];   // 顺序跟参考页一致：两大接口在前，USB-C 上的 DP Alt 放最后
const VB_UNITS = { maximum: "带宽（峰值）", line: "Line", active: "Active", dsc: "DSC（8 bpp 下限）" };
const VB_STATE_TXT = { ok: "支持", light: "支持（轻度 DSC）", heavy: "支持（重度 DSC）", no: "不支持" };
const VB_STATE_EN = { ok: "Supported", light: "Supported, light DSC", heavy: "Supported, heavy DSC", no: "Not supported" };
/** 这一块的结论文案自带中英两份：公共词典里 "支持" 被别的地方占着（译成了 Formats），不能复用 */
const vbIsEn = () => document.documentElement.dataset.lang === "en";
const vbStateText = (st) => (vbIsEn() ? VB_STATE_EN[st] : VB_STATE_TXT[st]);

const vbFmtG = (v) => (v / 1e9).toFixed(2);
const vbMHz = (v) => (v / 1e6).toFixed(3) + " MHz";
const vbKHz = (v) => (v / 1e3).toFixed(2) + " kHz";

/** 输入框里现在这套规格 */
function vbInputs() {
  function positive(id) {
    const field = $id(id);
    const value = field.value.trim() ? Number(field.value) : NaN;
    field.setAttribute("aria-invalid", String(!Number.isFinite(value) || value <= 0));
    return value;
  }
  return {
    width: positive("vb-w"),
    height: positive("vb-h"),
    refreshRate: positive("vb-r"),
    colorDepth: Number(dcChipVal("vb-depth")),
    colorFormat: dcChipVal("vb-format") || "rgb444",
    timing: dcChipVal("vb-timing") || "cvt_rb2",
  };
}

/** 算不出来时的说明：把"为什么"讲清楚（别学原页面那样一律 N/A） */
function vbProblemBox(e, inp) {
  const box = el("div", "vbblock bad");
  const head = el("div", "vbblock-head");
  const spec = `${inp.width}×${inp.height}@${inp.refreshRate}Hz`;
  const field = { width: T("宽度"), height: T("高度"), refreshRate: T("刷新率"), colorDepth: T("色深") }[e.field || ""] || "";
  let title = T("这套规格算不出来"), why = String(e.message || e);
  if (e.vbCode === "no-dmt") {
    title = T("DMT 表里没有这套时序");
    why = T("DMT 是标准分辨率表（最大 4096×2160），{spec} 不在里面 —— 表里没有 144Hz 这种高刷，也没有非标准分辨率。").replace("{spec}", spec);
  } else if (e.vbCode === "no-cea") {
    title = T("CTA-861 表里没有这套时序");
    why = T("CTA-861 只收广播视频模式（而且只认逐行），{spec} 不在里面。").replace("{spec}", spec);
  } else if (["zero", "negative", "bad-number"].includes(e.vbCode)) {
    why = uiText(`${field}请输入大于 0 的有限数值。`, `Enter a finite number greater than 0 for ${field}.`);
  } else if (e.vbCode === "not-finite") {
    why = T("算出来的时序里有非法值（{f}）—— 换个规格再试。").replace("{f}", T(e.field || ""));
  }
  head.append(el("b", null, title), el("span", "grow"));
  box.append(head, el("div", "vbsub", why));
  if (e.vbCode === "no-dmt" || e.vbCode === "no-cea") {
    const row = el("div", "vbrow");
    const b1 = el("button", "btn tiny", T("改用 CVT-RBv2"));
    b1.onclick = () => { dcChipSel["vb-timing"] = new Set(["cvt_rb2"]); const c = $id("vb-timing"); if (c) c.dataset.val = "cvt_rb2"; dcChipPaint("vb-timing"); vbRender(); };
    const b2 = el("button", "btn tiny", T("改用 CVT"));
    b2.onclick = () => { dcChipSel["vb-timing"] = new Set(["cvt"]); const c = $id("vb-timing"); if (c) c.dataset.val = "cvt"; dcChipPaint("vb-timing"); vbRender(); };
    row.append(b1, b2);
    box.appendChild(row);
  }
  return box;
}

/** 四个带宽数 + 时序明细 */
function vbRenderOut(sig) {
  const box = $id("vb-out");
  box.innerHTML = "";
  const grid = el("div", "vbnums");
  for (const key of ["maximum", "line", "active", "dsc"]) {
    const t = el("div", "vbnum");
    t.append(el("span", "lb", T(VB_UNITS[key])));
    const line = el("div", "vbnum-line");
    line.append(el("b", null, vbFmtG(sig[key])), el("span", "u", "Gbps"));
    t.appendChild(line);
    t.title = key === "dsc"
      ? T("DSC 按固定 8 bpp 估的理论下限，跟输入的色深无关；实际压缩码率会更高。") + "\n" + T("点一下复制这个数")
      : T("点一下复制这个数");
    t.onclick = async () => {
      const v = vbFmtG(sig[key]) + " Gbps";
      try { await navigator.clipboard.writeText(v); toastMini(T("已复制：") + v); } catch (_) { toastMini(v); }
    };
    grid.appendChild(t);
  }
  box.appendChild(grid);

  const t = sig.timing;
  const rows = [];
  rows.push(["像素时钟", vbMHz(sig.clock)]);
  rows.push(["总像素（含消隐）", `${t.hTotal} × ${t.vTotal}`]);
  rows.push(["有效像素", T("{a} × {b}（消隐 {c} × {d}）").replace("{a}", t.hActive).replace("{b}", t.vActive).replace("{c}", t.hBlank).replace("{d}", t.vBlank)]);
  rows.push(["实际刷新率", `${t.vfreq.toFixed(3)} Hz` + (Math.abs(t.vfreq - sig.options.refreshRate) > 0.01 ? " · " + T("要的是 {r} Hz").replace("{r}", sig.options.refreshRate) : "")]);
  rows.push(["行频", vbKHz(t.hfreq)]);
  rows.push(["前后肩 / 极性", `H ${t.hFront}/${t.hSync}/${t.hBack}  V ${t.vFront}/${t.vSync}/${t.vBack}  ${t.hpol}${t.vpol}`]);
  const srcTxt = t.source === "dmt" && t.dmtId != null
    ? `DMT #${t.dmtId}${t.code2 ? "（" + t.code2 + "）" : ""}${t.code3 ? "（" + t.code3 + "）" : ""}`
    : t.source === "cea" && t.vic != null ? `CTA-861 VIC ${t.vic}`
      : t.aspect ? `${T(vbTimingLabel(t.source))} · ${t.aspect}` : T(vbTimingLabel(t.source));
  rows.push(["时序来源", srcTxt]);
  for (const [k, v] of rows) box.appendChild(digestRow(T(k), v, true));
  if (t.vfreq100 !== sig.options.refreshRate) {
    box.appendChild(el("div", "vbsub", T("查表按 ±0.5 Hz 取整匹配：请求 {a} Hz，命中的是 {b} Hz 那行。").replace("{a}", sig.options.refreshRate).replace("{b}", t.vfreq100)));
  }
}
const vbTimingLabel = (key) => ({ cvt: "完整 CVT", cvt_rb: "CVT-RB", cvt_rb2: "CVT-RBv2", dmt: "DMT 查表", cea: "CTA-861 查表" }[key] || key);

/** 逐接口判定列表：每行 = 版本 + 选中模式 + DSC + 结论 */
function vbRenderIfaces(sig) {
  const box = $id("vb-ifaces");
  box.innerHTML = "";
  for (const [g, label] of VB_GROUPS) {
    const card = el("div", "vbgroup");
    card.appendChild(el("div", "vbgroup-head", T(label)));
    for (const face of VB_IFACES.filter((f) => f.group === g)) {
      const v = vbVerdict(face, sig);
      const st = vbState(v);
      const row = el("div", "vbface");
      row.dataset.st = st;
      row.append(el("span", "vbver", face.version));
      const mid = el("span", "vbbadges");
      if (v.ok) {
        mid.appendChild(el("span", "vbbadge mode", v.mode.name));
        if (v.dscBPP > 0) mid.appendChild(el("span", "vbbadge dsc", `DSC ${v.dscBPP} bpp`));
      } else {
        mid.appendChild(el("span", "vbbadge none", v.reasonKey === "bandwidth" ? T("带宽不够") : T(v.reasonKey === "format" ? "色度格式不支持" : "色深超上限")));
      }
      row.appendChild(mid);
      const right = el("span", "vbst");
      right.appendChild(el("span", "st " + st, vbStateText(st)));
      if (v.ok) {
        const use = v.dscBPP > 0 ? "100" : (sig.maximum / v.mode.bandwidth * 100).toFixed(1);   // 走 DSC 的档位：用量按压缩后的 100% 记（跟参考页一致）
        right.appendChild(el("span", "vbuse", T("用量 {p}%").replace("{p}", use)));
      }
      row.appendChild(right);
      const tip = v.ok
        ? [T("模式：{m}").replace("{m}", `${v.mode.name} —— ${v.mode.desc}`),
           T("模式带宽 {b} Gbps").replace("{b}", vbFmtG(v.mode.bandwidth)),
           T("需要 {b} Gbps").replace("{b}", vbFmtG(sig.maximum)),
           v.dscBPP > 0
             ? (() => {
                 const fmtObj = VB_FORMATS.find((f) => f.id === sig.options.colorFormat) || { factor: 3 };
                 const rawBpp = Math.max(1, sig.options.colorDepth * fmtObj.factor);
                 const ratio = Math.max(0, (1 - v.dscBPP / rawBpp) * 100);
                 return T("DSC 可用 {n} bpp（压缩率约 {p}%）").replace("{n}", v.dscBPP).replace("{p}", ratio.toFixed(1));
               })()
             : T("这一档不用 DSC"),
           face.hdr && sig.options.colorDepth >= 10 ? T("这个版本支持 HDR") : ""].filter(Boolean).join("\n")
        : [T("原因：{r}").replace("{r}", v.reason),
           T("最高模式带宽 {b} Gbps").replace("{b}", vbFmtG(face.modeList[0].bandwidth)),
           T("需要 {b} Gbps").replace("{b}", vbFmtG(sig.maximum))].join("\n");
      row.title = tip;
      card.appendChild(row);   // 行要进这一组那张卡里，不是直接挂到列表上
    }
    box.appendChild(card);
  }
  const foot = el("div", "vbsub", T("只算带宽账：判定「支持」只代表链路带宽够，不代表插上一定能点亮（还要看 EDID、链路训练、线缆、DSC 切片）。DP Alt Mode 只按 2 lane 算，另外 2 lane 留给 USB。"));
  box.appendChild(foot);
}

function vbRender() {
  const out = $id("vb-out");
  if (!out) return;
  const inp = vbInputs();
  let sig = null, bad = null;
  try { sig = vbCompute(inp); } catch (e) { bad = e; }
  if (bad) {
    out.innerHTML = "";
    out.appendChild(vbProblemBox(bad, inp));
    const list = $id("vb-ifaces");
    if (list) list.innerHTML = "";
    return;
  }
  vbRenderOut(sig);
  vbRenderIfaces(sig);
}

/** 常用规格：点了就填进输入框（色深也一起切） */
function vbRenderPresets() {
  const box = $id("vb-preset");
  if (!box) return;
  box.innerHTML = "";
  for (const p of VB_PRESETS) {
    const b = el("button", "chip", p.label);
    b.type = "button";
    b.onclick = () => {
      $id("vb-w").value = p.width;
      $id("vb-h").value = p.height;
      $id("vb-r").value = p.refreshRate;
      dcChipSel["vb-depth"] = new Set([String(p.colorDepth)]);
      const dc = $id("vb-depth"); if (dc) dc.dataset.val = String(p.colorDepth);
      dcChipPaint("vb-depth");
      vbRender();
    };
    box.appendChild(b);
  }
}

function initVB() {
  if (!$id("vb-out")) return;
  dcChips("vb-depth", VB_DEPTHS.map((d) => [String(d), String(d) + " bit"]), { onChange: vbRender });
  dcChips("vb-format", VB_FORMATS.map((f) => [f.id, f.name]), { onChange: vbRender });
  dcChips("vb-timing", VB_TIMINGS, { onChange: vbRender });
  vbRenderPresets();
  for (const id of ["vb-w", "vb-h", "vb-r"]) {
    const i = $id(id);
    if (i) i.addEventListener("input", vbRender);
  }
  vbRender();
}


/** 数据计算页的绑定（跟计算器一起在 initCalc 里挂一次） */
function initDataCalc() {
  dcBindSections();
  for (const id of ["dc-out", "calc-file-out", "fl-out", "aes-out", "hm-out", "rsa-out", "vb-out"]) dcBindRowCopy(id);

  // 小选择器
  dcChips("dc-algs", DC_ALGS.map(([k, l]) => [k, l]), { multi: true, onChange:() => { if (dcFileRes) dcFileRender(dcFileRes,dcVerifyMark()); } });
  dcChips("dc-json-indent", [["0", T("不缩进")], ["2", "2 " + T("空格")], ["4", "4 " + T("空格")]]);
  dcChips("fl-width", [["32", "float32"], ["64", "float64"]], { onChange: () => flFromFloat() });
  dcChips("dc-bits", [["8", "8 位"], ["16", "16 位"], ["32", "32 位"], ["64", "64 位"]], { onChange: dcGo });
  dcChips("aes-mode", [["CBC", "CBC"], ["CTR", "CTR"], ["GCM", "GCM"]], { onChange: () => dcAesIvHint() });
  dcChips("aes-bits", [["128", "128 位"], ["192", "192 位"], ["256", "256 位"]], { onChange: () => dcAesIvHint() });
  dcChips("aes-infmt", [["auto", T("自动")], ["text", T("文本")], ["hex", "HEX"], ["b64", "Base64"]]);
  dcChips("aes-outfmt", [["both", T("都要")], ["b64", "Base64"], ["hex", "HEX"], ["text", T("文本")]]);
  dcChips("rsa-genbits", [["2048", "2048"], ["3072", "3072"], ["4096", "4096"]]);
  dcAesIvHint();

  // 文件校验
  if ($id("dc-go")) $id("dc-go").onclick = dcGo;
  if ($id("dc-num")) $id("dc-num").onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") { e.preventDefault(); dcGo(); } };
  dcFileClear();
  for (const id of ["calc-file-path","calc-file-off","calc-file-len"]) $id(id)?.addEventListener("input",dcFileClear);
  if ($id("calc-file-go")) $id("calc-file-go").onclick = calcFileGo;
  if ($id("calc-file-pick")) {
    $id("calc-file-pick").onclick = async () => {
      try {
        const p = await dlgOpen({ title: T("选要算 CRC / 哈希的文件"), multiple: false, directory: false });
        const path = typeof p === "string" ? p : (p && p.path);
        if (!path) return;
        calcFile = path;
        if ($id("calc-file-path")) $id("calc-file-path").value = path;
        if ($id("calc-file-off")) $id("calc-file-off").value = 0;
        if ($id("calc-file-len")) $id("calc-file-len").value = 0;
        calcFileGo();
      } catch (e) { toastMini(String(e).slice(0, 60)); }
    };
  }
  if ($id("calc-file-path")) {
    $id("calc-file-path").addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); calcFileGo(); }
    });
  }
  if ($id("dc-verify-go")) $id("dc-verify-go").onclick = dcVerifyGo;
  if ($id("dc-verify")) $id("dc-verify").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); dcVerifyGo(); } };

  // JSON
  dcJsonActions();
  $id("dc-json-in")?.addEventListener("input",() => {
    $id("dc-json-out").value = "";
    $id("dc-json-hint").textContent = "";
    dcJsonActions();
  });
  if ($id("dc-json-fmt")) $id("dc-json-fmt").onclick = () => dcJson("fmt");
  if ($id("dc-json-min")) $id("dc-json-min").onclick = () => dcJson("min");
  if ($id("dc-json-check")) $id("dc-json-check").onclick = () => dcJson("check");
  if ($id("dc-json-esc")) $id("dc-json-esc").onclick = () => dcJson("esc");
  if ($id("dc-json-un")) $id("dc-json-un").onclick = () => dcJson("un");
  if ($id("dc-json-copy")) {
    $id("dc-json-copy").onclick = async () => {
      const v = String(($id("dc-json-out") || {}).value || "");
      if (!v) { toastMini(T("结果还是空的")); return; }
      try { await navigator.clipboard.writeText(v); toastMini(T("已复制")); } catch (_) { toastMini(T("复制失败")); }
    };
  }
  if ($id("dc-json-toin")) {
    $id("dc-json-toin").onclick = () => {
      const v = String(($id("dc-json-out") || {}).value || "");
      if (!v) { $id("dc-json-hint").textContent = T("结果还是空的"); return; }
      $id("dc-json-in").value = v;
    };
  }

  // 浮点 ↔ 数值：两边互相喂
  flBindBoth();
  document.querySelectorAll(".dccopy").forEach((b) => {
    b.onclick = async (ev) => {
      ev.stopPropagation();
      const t = $id(b.dataset.copy);
      const v = t ? (t.value != null ? t.value : t.textContent) : "";
      try { await navigator.clipboard.writeText(v); toastMini(T("已复制") + "：" + String(v).slice(0, 40)); } catch (_) {}
    };
  });
  if ($id("fl-use-calc")) {
    $id("fl-use-calc").onclick = () => {
      const flIn = $id("fl-float");
      if (flIn) flIn.value = calcNum(calcValue);
      flFromFloat();
      toastMini(T("已取计算器当前值") + "：" + calcNum(calcValue));
    };
  }

  // AES
  if ($id("aes-enc")) $id("aes-enc").onclick = () => dcAes("enc");
  if ($id("aes-dec")) $id("aes-dec").onclick = () => dcAes("dec");
  if ($id("aes-key-gen")) $id("aes-key-gen").onclick = () => {
    const bits = Number(dcChipVal("aes-bits") || 256);
    $id("aes-key").value = dcBytesHex(dcRandomBytes(bits / 8));
    toastMini(T("随机密钥已生成（hex）"));
  };
  if ($id("aes-iv-gen")) $id("aes-iv-gen").onclick = () => {
    const n = dcChipVal("aes-mode") === "GCM" ? 12 : 16;
    $id("aes-iv").value = dcBytesHex(dcRandomBytes(n));
    toastMini(T("随机 IV 已生成（hex）"));
  };

  // 视频带宽计算
  initVB();

  // 文本哈希 / HMAC
  if ($id("hm-go")) $id("hm-go").onclick = dcHashGo;

  // RSA
  for (const [id, op] of [["rsa-enc", "enc"], ["rsa-dec", "dec"], ["rsa-sign", "sign"], ["rsa-verify", "verify"]]) {
    if ($id(id)) $id(id).onclick = () => dcRsa(op);
  }
  if ($id("rsa-gen")) $id("rsa-gen").onclick = dcRsaGen;
  if ($id("rsa-key-clear")) {
    $id("rsa-key-clear").onclick = () => {
      $id("rsa-key").value = "";
      if ($id("rsa-key-file")) $id("rsa-key-file").value = "";
      const o = $id("rsa-out"); if (o) o.innerHTML = "";
      dcRsaKeyInfo();
    };
  }
  let rsaTimer = null;
  if ($id("rsa-key")) {
    $id("rsa-key").addEventListener("input", () => {
      if (rsaTimer) clearTimeout(rsaTimer);
      rsaTimer = setTimeout(() => dcRsaKeyInfo(), 500);
    });
  }
  if ($id("rsa-key-pick")) {
    $id("rsa-key-pick").onclick = async () => {
      try {
        const p = await dlgOpen({ title: T("选 PEM 密钥文件"), multiple: false, directory: false });
        const path = typeof p === "string" ? p : (p && p.path);
        if (!path) return;
        $id("rsa-key").value = await readTextFile(path);
        if ($id("rsa-key-file")) $id("rsa-key-file").value = path;
        dcRsaKeyInfo();
      } catch (e) {
        if ($id("rsa-hint")) $id("rsa-hint").textContent = String(e.message || e).slice(0, 80);
      }
    };
  }
}

/** IV 长度的提示跟着模式走 */
function dcAesIvHint() {
  const el2 = $id("aes-ivhint");
  if (!el2) return;
  const mode = dcChipVal("aes-mode") || "GCM";
  el2.textContent = mode === "GCM" ? T("GCM：IV 12 字节，密文自带 16 字节认证标签") : T(mode + "：IV 16 字节，密文长度是 16 的整数倍");
}

/** 折叠区块的公共绑定：状态记在本机；标题里的按钮/下拉只干活，不顺手把这块收起来。
    key 是 localStorage 的键，secs 里每块用 dataset 里的名字当家（dcsec / btsec）。 */
function bindSections(secs, key, expandId, collapseId) {
  if (!secs.length) return;
  const name = (s) => s.dataset.dcsec || s.dataset.btsec || "";
  let open = [];
  try { open = JSON.parse(localStorage.getItem(key) || "[]") || []; } catch (_) { open = []; }
  // 第一次用（没有记录）就打开第一块，别让整页看着是空的
  const first = !localStorage.getItem(key);
  const list = Array.isArray(open) ? open.map(String) : [];
  secs.forEach((s, i) => { s.open = first ? i === 0 : list.includes(name(s)); });
  const expand = $id(expandId), collapse = $id(collapseId);
  const paint = () => {
    const allOpen = secs.every(s=>s.open);
    if (expand) expand.hidden = allOpen;
    if (collapse) collapse.hidden = !allOpen;
  };
  paint();
  const save = () => {
    paint();
    localStorage.setItem(key, JSON.stringify(secs.filter((s) => s.open).map(name)));
  };
  for (const s of secs) {
    s.addEventListener("toggle", save);
    const sum = s.querySelector("summary");
    if (sum) {
      const actions = s.dataset.btsec ? {json:["bt-json-fmt","bt-json-min"],out:["bt-out-to-in"]}
        : {hash:["calc-file-go"],json:["dc-json-fmt","dc-json-min","dc-json-check"],radix:["dc-go"]};
      for (const id of actions[name(s)] || []) {
        const button = $id(id);
        if (button && s.contains(button)) sum.appendChild(button);
      }
      sum.addEventListener("click", (e) => {
        // 点在按钮/下拉/输入框上：这一下别触发折叠
        if (e.target.closest("button, select, input, textarea, a")) e.preventDefault();
      });
    }
  }
  const all = (v) => { secs.forEach((s) => { s.open = v; }); save(); };
  if ($id(expandId)) $id(expandId).onclick = () => all(true);
  if ($id(collapseId)) $id(collapseId).onclick = () => all(false);
}

const DC_OPEN_KEY = "kdock_dc_open";
const DC_TAB_KEY = "kdock_dc_tab";
const BT_OPEN_KEY = "kdock_bt_open";

const DC_TAB_LABELS = [
  ["hash", "文件校验", "File Hash"],
  ["json", "JSON", "JSON"],
  ["float", "浮点转换", "IEEE Float"],
  ["radix", "进制 / 字节序", "Radix / Endian"],
  ["aes", "AES", "AES"],
  ["hmac", "文本哈希", "Text Hash"],
  ["rsa", "RSA", "RSA"],
  ["vbandwidth", "视频带宽", "Video BW"],
  ["baud", "串口波特率", "UART Baud"],
];

let dcRefreshTabsLang = null;

/** REQ-21：数据计算页重构为单任务子工具标签页 + 聚焦「输入 → 参数 → 结果」流（并收入原右栏波特率换算） */
function dcBindSections() {
  const pane = document.querySelector('.workpane[data-work="datacalc"]');
  if (!pane) return;

  // 把原右栏的「串口常用换算」整合进数据计算子工具标签页，释放整宽主视野
  const baudBox = $id("calc-baud");
  if (baudBox && !pane.querySelector('.dcsection[data-dcsec="baud"]')) {
    const baudSec = document.createElement("details");
    baudSec.className = "calccard dcsection";
    baudSec.dataset.dcsec = "baud";
    const sum = document.createElement("summary");
    sum.className = "dcsum";
    sum.appendChild(el("span", "dcttl", uiText("串口波特率换算", "UART Baud Timing")));
    const body = el("div", "dcbody");
    const note = el("p", "dc-baud-note", uiText("8N1 每字节 10 位：位时间 = 1 / 波特率，字节耗时 = 10 / 波特率。", "8N1 = 10 bits/byte: bit time = 1 / baud, byte time = 10 / baud."));
    body.append(note, baudBox);
    baudSec.append(sum, body);
    pane.appendChild(baudSec);
  }

  const secs = [...pane.querySelectorAll(".dcsection")];
  if (!secs.length) return;

  const toolsBar = pane.querySelector(".trow.dctools");
  let tabBar = $id("dc-tabs");
  if (!tabBar) {
    tabBar = el("div", "dc-tabbar");
    tabBar.id = "dc-tabs";
    tabBar.setAttribute("role", "tablist");
    if (toolsBar) toolsBar.replaceWith(tabBar);
    else pane.prepend(tabBar);
  }

  const validKeys = secs.map((s) => s.dataset.dcsec).filter(Boolean);
  let activeKey = "";
  try {
    const saved = localStorage.getItem(DC_TAB_KEY) || "";
    if (validKeys.includes(saved)) activeKey = saved;
  } catch (_) {}
  if (!activeKey) activeKey = validKeys[0] || "hash";

  const activate = (key) => {
    activeKey = validKeys.includes(key) ? key : validKeys[0];
    try { localStorage.setItem(DC_TAB_KEY, activeKey); } catch (_) {}
    for (const s of secs) {
      const on = s.dataset.dcsec === activeKey;
      s.open = true;
      s.dataset.dcActive = on ? "1" : "0";
    }
    for (const btn of tabBar.querySelectorAll(".dc-tab")) {
      const on = btn.dataset.dcTab === activeKey;
      btn.setAttribute("aria-selected", String(on));
      btn.classList.toggle("on", on);
    }
    const header = $id("dc-focus-title");
    const meta = DC_TAB_LABELS.find(([k]) => k === activeKey);
    if (header && meta) header.textContent = uiText(meta[1], meta[2]);
  };

  const renderTabs = () => {
    tabBar.textContent = "";
    for (const key of validKeys) {
      const meta = DC_TAB_LABELS.find(([k]) => k === key);
      const label = meta ? uiText(meta[1], meta[2]) : key;
      const b = el("button", "dc-tab" + (key === activeKey ? " on" : ""), label);
      b.type = "button";
      b.setAttribute("role", "tab");
      b.dataset.dcTab = key;
      b.setAttribute("aria-selected", String(key === activeKey));
      b.onclick = () => activate(key);
      tabBar.appendChild(b);
    }
  };

  // 为每张聚焦卡标记输出/结果区，建立清晰的「输入 → 参数 → 结果」视觉焦点
  for (const outId of ["calc-file-out", "dc-json-out", "fl-out", "dc-out", "aes-out", "hm-out", "rsa-out", "vb-out", "calc-baud"]) {
    const elOut = $id(outId);
    if (elOut) elOut.classList.add("dc-result-box");
  }

  renderTabs();
  activate(activeKey);
  dcRefreshTabsLang = () => {
    renderTabs();
    activate(activeKey);
  };
}

export function initCalc() {
  const box = $id("calc-expr");
  if (!box || box.__bound) return;
  box.__bound = true;

  calcLabels();
  $id("calc-pad-hint")?.setAttribute("role", "status");
  $id("dc-json-hint")?.setAttribute("role", "status");
  calcRenderPad();
  initDataCalc();
  box.oninput = () => calcRun(box.value, false);
  box.onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === "Enter") { e.preventDefault(); calcRun(box.value); } };
  $id("calc-go").onclick = () => {
    const expr = box.value.trim();
    // 表达式框为空、但键盘上有待计算的 op（例如 7 × 8）时，等号应该作用于键盘累积值
    if (!expr && calcOp !== null) {
      calcPadKey("eq");
      return;
    }
    calcRun(box.value);
  };
  // 显示进制那三个按钮：换进制 = 换显示 + 换键盘输入进制（跟 Windows 计算器一个逻辑）
  document.querySelectorAll(".calcbasebtn").forEach((b) => { b.onclick = () => calcSetBase(b.dataset.base); });
  // → 浮点数：把当前结果按 IEEE-754 单精度解释一次（再点回到整数显示）
  const floatBtn = $id("calc-to-float");            // 老位置（已搬进键盘），有就还绑上
  if (floatBtn) floatBtn.onclick = () => calcPadKey("float");
  // ☆ 标记这个数据：右侧历史高亮 + 写进本机（没标记的不写盘）
  const markBtn = $id("calc-mark");                 // 老位置（已搬进键盘），有就还绑
  if (markBtn) markBtn.onclick = () => { $id("calc-pad-hint").textContent = calcMarkCurrent(); };
  // 上下比例（默认 1/3，拖动改、双击复位）
  (function bindCalcSplit() {
    const view = $id("calc-view"), grip = $id("calc-split");
    if (!view || !grip) return;
    const saved = Number(localStorage.getItem(CALC_SPLIT_KEY) || 0);
    grip.tabIndex = 0;
    grip.setAttribute("role", "separator");
    grip.setAttribute("aria-orientation", "horizontal");
    grip.setAttribute("aria-controls", "calc-view");
    grip.setAttribute("aria-valuemin", "18");
    grip.setAttribute("aria-valuemax", "70");
    const resize = value => {
      const pct = Math.round(Math.max(18, Math.min(70, value)) * 1000) / 1000;
      view.style.flexBasis = pct + "%";
      grip.setAttribute("aria-valuenow", String(pct));
    };
    if (saved >= 18 && saved <= 70) resize(saved);
    else grip.setAttribute("aria-valuenow", "33.3");
    grip.addEventListener("keydown", e => {
      if (e.isComposing || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const now = parseFloat(view.style.flexBasis) || 33.3;
      const step = e.shiftKey ? 10 : 2;
      const target = { ArrowUp: now - step, ArrowDown: now + step, Home: 18, End: 70 }[e.key];
      if (!Number.isFinite(target)) return;
      e.preventDefault();
      resize(target);
      localStorage.setItem(CALC_SPLIT_KEY, parseFloat(view.style.flexBasis).toString());
    });
    let drag = null;
    grip.addEventListener("pointerdown", e => {
      if (drag || e.button !== 0 || e.isPrimary === false) return;
      const parent = view.parentElement;
      const style = getComputedStyle(parent);
      const available = parent.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
      if (available <= 0) return;
      // Track the pointer delta from the actual display height. This keeps
      // the original grab point inside the gutter, including margins and gaps.
      drag = { id: e.pointerId, y: e.clientY, height: view.getBoundingClientRect().height, available };
      try { grip.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });
    grip.addEventListener("pointermove", e => {
      if (!drag || drag.id !== e.pointerId) return;
      resize(100 * (drag.height + e.clientY - drag.y) / drag.available);
    });
    const done = e => {
      if (!drag || drag.id !== e.pointerId) return;
      drag = null;
      const pct = parseFloat(view.style.flexBasis);
      if (pct) localStorage.setItem(CALC_SPLIT_KEY, String(pct));
    };
    grip.addEventListener("lostpointercapture", done);
    grip.addEventListener("pointerup", done);
    grip.addEventListener("pointercancel", done);
    grip.addEventListener("dblclick", () => {
      view.style.flexBasis = "";
      grip.setAttribute("aria-valuenow", "33.3");
      localStorage.removeItem(CALC_SPLIT_KEY);
    });
  })();
  // 各进制一览：点一行复制那一行的值
  if ($id("calc-radix2")) {
    $id("calc-radix2").addEventListener("click", async (ev) => {
      if (calcStale) return;
      const row = ev.target.closest(".row");
      if (!row) return;
      const v = (row.querySelector(".v") || {}).textContent || "";
      try { await navigator.clipboard.writeText(v); $id("calc-pad-hint").textContent = T("已复制：") + v; } catch (_) { $id("calc-pad-hint").textContent = v; }
    });
  }
  document.querySelectorAll(".calc-quick").forEach((b) => {
    b.onclick = () => { box.value += b.dataset.q || ""; box.focus(); calcRun(box.value, false); };
  });
  // 显示区那四行：点一下就把那一行的值复制走（HEX/DEC/OCT/BIN 想抄哪个抄哪个）
  document.querySelectorAll(".radixrow").forEach((r) => {
    r.title = T("点一下复制这一行的值");
    r.onclick = async () => {
      const v = (r.querySelector(".v") || {}).textContent || "";
      try {
        await navigator.clipboard.writeText(v);
        const h = $id("calc-pad-hint");
        if (h) h.textContent = T("已复制：") + v;
      } catch (_) {
        const h = $id("calc-pad-hint");
        if (h) h.textContent = v;
      }
    };
  });
  // 位板的操作都在键盘里（data-act="bits:xxx"）
  calcBindOutInput();
  if (window.ResizeObserver) new ResizeObserver(() => { calcFitBits(); fitCalcOutput(); }).observe(document.querySelector(".calcprog") || document.body);
  window.addEventListener("resize", fitCalcOutput);
  window.addEventListener("resize", calcFitBits);
  $id("calc-hist-clear").onclick = () => {                 // 只清没标记的
    calcHist = calcHist.filter((h) => h.marked);
    calcRenderHist();
  };
  $id("calc-hist-clear-all").onclick = () => {             // 连标记一起清（连本机那份一起删）
    calcHist = [];
    calcHistSave();
    calcRenderHist();
  };
  // （浮点转换 / 文件校验都搬到「数据计算」页了，绑定见 initDataCalc）

  box.value = "0x1F & 0x0F << 2";
  calcSetBase("dec", true);
  calcRun(box.value, false);
  calcExprLineSet(box.value);
  calcRenderHist();
  calcRenderBaud();
  calcRenderBits();
  onLang(() => {
    calcLabels();
    if (dcRefreshTabsLang) dcRefreshTabsLang();
    vbRenderPresets();
    vbRender();
    calcRenderHist();
    calcRenderBaud();
    calcRenderBits();
    calcRenderRadix(calcValue);
    if (calcStale) calcShowStale(true);
    ieeeRenderLive(calcValue);
    $id("calc-pad-hint").textContent = T("直接按数字和运算符，= 出结果；结果和上面的控制板实时同步。");
  });
}
