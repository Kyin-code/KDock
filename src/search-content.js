import { compileTerm, excerptBounds, mergeRanges, searchTerms } from "./search-modes.js";

// Plain search keeps quoted phrases together. Unquoted
// terms can occur in any order; rank exact names and compact spans first.
export const splitQuery = searchTerms;

export function score(row, terms) {
  const text = String(row.text || row.label).toLowerCase();
  const label = String(row.label || "").toLowerCase();
  let start = Infinity, end = 0;
  for (const term of terms) {
    const i = text.indexOf(term);
    if (i < 0) return -1;
    start = Math.min(start, i);
    end = Math.max(end, i + term.length);
  }
  const phrase = terms.join(" ");
  const rank = label === phrase ? 6 : label.startsWith(phrase) ? 5 : label.includes(phrase) ? 4
    : text.includes(phrase) ? 3 : 2;
  return rank * 1000 - Math.min(900, end - start + start / 8) + (row.category ? 5 : 0);
}

export function markText(parent, text, terms, ranges) {
  if (Array.isArray(ranges)) {
    let offset = 0;
    for (const [start,end] of mergeRanges(ranges,text.length)) {
      const mark = document.createElement("mark");
      mark.textContent = text.slice(start,end);
      parent.append(text.slice(offset,start),mark);
      offset = end;
    }
    parent.append(text.slice(offset));
    return;
  }
  // Escape query punctuation before building a literal highlighter.
  if (!terms.length) { parent.textContent = text; return; }
  const pattern = terms.map(s => s.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&")).join("|");
  const matches = String(text).matchAll(new RegExp(pattern, "giu"));
  let offset = 0;
  for (const match of matches) {
    const mark = document.createElement("mark");
    mark.textContent = match[0];
    parent.append(text.slice(offset, match.index), mark);
    offset = match.index + match[0].length;
  }
  parent.append(text.slice(offset));
}

const sources = [
  ["fl-log","flash","烧录","Flash"], ["sq-log","seq","中控编排","Flow"],
  ["rt-log","runtime","运行结构","Runtime"], ["dbg-out","debug","调试","Debugger"],
  ["adb-log","adb","ADB","ADB"], ["adb-wl-log","adb","无线 ADB","Wireless ADB"],
  ["env-log","env","环境配置","Environment"], ["fl-tftp-log","files","TFTP","TFTP"],
  ["sc-log","scope","示波器","Scope"], ["calc-log","calc","计算器","Calculator"],
];

const time = ts => ts > 0 ? new Date(ts).toLocaleTimeString([], { hour12:false }) : "";
function lines(box) {
  const rows = [...box.querySelectorAll(".rxline")];
  if (rows.length) return rows.map((node, i) => ({
    node, no:node.querySelector(".nox")?.textContent || i+1, text:node.querySelector(".rxtx")?.textContent || node.textContent,
  }));
  if (box.children.length && !box.querySelector("br")) {
    return [...box.children].map((node, i) => ({node, no:i+1, text:node.textContent}));
  }
  return box.textContent.split(/\r?\n/).map((text, i) => ({node:box,no:i+1,text}));
}

function clip(text, terms) {
  const lower = text.toLowerCase();
  const pos = Math.max(0, Math.min(...terms.map(t=>lower.indexOf(t)).filter(n=>n>=0), text.length) - 42);
  const [start,end] = excerptBounds(text,pos,pos + 240);
  return (start ? "…" : "") + text.slice(start,end) + (end < text.length ? "…" : "");
}

export function logMatches(api, terms) {
  const rows = [];
  const accept = (row, text) => {
    if (!terms) { rows.push({...row,kind:"logs",label:text}); return; }
    const lower = text.toLowerCase();
    if (terms.every(t=>lower.includes(t))) rows.push({...row, kind:"logs", label:clip(text, terms)});
  };
  for (const slot of api.logs()) {
    for (let i = slot.entries.length - 1; i >= 0; i--) {
      const entry = slot.entries[i];
      const text = api.logText(entry).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      const prefix = [time(entry.ts_ms), entry.dir].filter(Boolean).join(" ");
      const source = slot.name + " · " + prefix + " · #" + (entry.no ?? i+1);
      accept({source, key:slot.key, no:entry.no, entry, box:"rx"}, (prefix + " " + text).trim());
    }
  }
  for (const [id, tab, zh, en] of sources) {
    const box = document.getElementById(id);
    if (!box) continue;
    for (const {node,no,text} of lines(box).reverse()) {
      if (text.trim()) accept({box:id, tab, node, no, source:(api.english()?en:zh) + " · #" + no}, text);
    }
  }
  return rows;
}

// Index the tree's data, including collapsed workspaces and sessions beyond the
// first 40 rendered buttons. A project match also returns its conversations.
export function agentTargets(api) {
  const {sessions, workspaces} = api.sources();
  const workspaceName = w => w.name === "默认工作区" ? api.en(w.name) : w.name || api.en("工作区");
  const byId = new Map(workspaces.map(w => [w.id,w]));
  const folder = path => (path || "").split(/[\\/]/).filter(Boolean).pop();
  const projects = workspaces.map(w => ({
    kind:"agent", project:w.id, label:workspaceName(w),folder:folder(w.path),
    source:["Agent",api.english() ? "Workspace" : "工作区",w.path].filter(Boolean).join(" › "),
    text:[workspaceName(w),w.name,w.path].join(" "),
  }));
  for (const s of sessions) {
    const w = byId.get(s.ws || "default");
    const name = w && workspaceName(w);
    const dir = folder(s.workspace || w?.path);
    const label = api.en(s.title || "（无标题）");
    const source = [name,dir !== name && dir,s.agent_role].filter(Boolean).join(" › ") || "Agent";
    projects.push({kind:"agent",id:s.id,label,source,summary:s.task_summary,
      text:[label,s.title,s.task_summary,s.agent_role,name,w?.name,w?.path,s.workspace].join(" ")});
  }
  return projects;
}

export function conversationTitles(api, terms) {
  const rows = agentTargets(api).map(row => [row,score(row,terms)]).filter(([,rank])=>rank>=0)
    .sort(([a,x],[b,y])=>Number(!!b.project)-Number(!!a.project) || y-x)
    .map(([row]) => {
      if (row.summary && terms.some(t => row.summary.toLowerCase().includes(t) && !row.label.toLowerCase().includes(t))) {
        row.source += " › " + row.label;
        row.label = clip(row.summary,terms);
      }
      return row;
    });
  const {session,stream} = api.sources();
  if (session && stream && terms.every(t=>stream.toLowerCase().includes(t))) {
    rows.push({kind:"agent",id:session.id,label:clip(stream,terms),source:(session.title || session.id)+" · Agent",stream:true});
  }
  return rows;
}

export function conversationRows(api, page) {
  const {workspaces} = api.sources();
  const rows = [];
  const source = (id, ws, title) => {
    const workspace = workspaces.find(w => w.id === (ws || "default"));
    return [workspace && api.en(workspace.name), title || id].filter(Boolean).join(" › ");
  };
  for (const message of page.rows) {
    const {id,title,ws,index,role,ts,snippet} = message;
    const speaker = role === "user" ? (api.english() ? "You" : "用户") : "Agent";
    const stamp = ts ? new Date(ts).toLocaleString([], {hour12:false}) : "";
    rows.push({kind:"agent",id,index,label:snippet,ranges:message.ranges,source:[source(id,ws,title),speaker,stamp].filter(Boolean).join(" · ")});
  }
  return rows;
}

const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
// The same word can occur inside another word, or multiple times within a
// fuzzy match. Relocate the original snippet before constructing DOM ranges.
export function destinationRanges(target, terms, match) {
  const walker = document.createTreeWalker(target,NodeFilter.SHOW_TEXT);
  const nodes = [];
  let text = "";
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.length) continue;
    nodes.push({node,at:text.length});
    text += node.data;
  }
  let offset = 0;
  if (match?.line != null) {
    const lines = text.split("\n");
    offset = lines.slice(0,match.line - 1).reduce((n,row)=>n + row.length + 1,0);
    text = lines[match.line - 1] || "";
  }
  let spans = [];
  if (match?.ranges?.length) {
    const {label,ranges} = match;
    const left = Number(label.startsWith("…"));
    const snippet = label.slice(left,label.length - Number(label.endsWith("…")));
    const at = snippet ? text.indexOf(snippet) : -1;
    if (at >= 0) spans = ranges.map(([a,b])=>[a+at-left,b+at-left]);
  }
  if (!spans.length) {
    // Rendered Markdown or timestamps may differ from the snippet. Only
    // re-run escaped literals on the UI thread, with the same word boundary.
    let cursor = 0;
    for (const term of terms) {
      const find = compileTerm(term,{exact:!!match,word:!!match?.wholeWord});
      for (const pair of find(text)) {
        if (pair[0] < cursor) continue;
        spans.push(pair);
        cursor = match?.fuzzy ? pair[1] : 0;
        break;
      }
    }
  }
  const result = [];
  for (const [a,b] of mergeRanges(spans,text.length).slice(0,80)) {
    const first = nodes.findLast(part=>part.at <= offset + a);
    const last = nodes.findLast(part=>part.at < offset + b);
    if (!first || !last) continue;
    const range = new Range();
    range.setStart(first.node,offset + a - first.at);
    range.setEnd(last.node,offset + b - last.at);
    result.push(range);
  }
  return result;
}

export async function reveal(node, terms = [], match) {
  if (!node) return false;
  for (let p = node.parentElement; p; p = p.parentElement) {
    if (p.tagName === "DETAILS") p.open = true;
    if (p.classList.contains("agturnprocess")) p.classList.add("open");
  }
  await frame();
  if (!node.getClientRects().length) return false;
  const target = node.closest(".ts-switch, .cachecard, .sms-field") || node;
  target.scrollIntoView({block:"center",inline:"nearest"});
  node.focus?.({ preventScroll:true });
  target.classList.remove("found-setting");
  void target.offsetWidth;
  target.classList.add("found-setting");
  setTimeout(()=>target.classList.remove("found-setting"), 2400);
  if (terms.length && CSS.highlights) {
    const ranges = destinationRanges(target,terms,match);
    const highlight = new Highlight(...ranges);
    CSS.highlights.set("kdock-match", highlight);
    const first = ranges.find(range => range.getBoundingClientRect().height);
    const scroller = target.closest("#ag-chat, #rx, .rx, .scrollable");
    if (first && scroller) {
      const bounds = scroller.getBoundingClientRect();
      const rect = first.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
        scroller.scrollTop += rect.top - bounds.top - bounds.height / 2;
      }
    }
    setTimeout(()=>{ if (CSS.highlights.get("kdock-match") === highlight) CSS.highlights.delete("kdock-match"); }, 3500);
  }
  return true;
}

export async function jumpContent(api, match, terms) {
  // Regex/fuzzy hits carry their original matched text. Never search the
  // destination for the expression syntax or fold case a second time.
  const literal = Array.isArray(match.literals);
  const show = (node,line) => reveal(node,terms,literal ? {...match,line} : undefined);
  const body = text => literal ? text : text.toLowerCase();
  if (match.kind === "agent") {
    if (match.project) return show(await api.showWorkspace(match.project));
    if (!await api.showMessage(match.id)) return false;
    if (match.index == null && !match.stream) return true;
    await frame();
    await frame();
    const selector = match.stream ? ".streaming" : '[data-event-index="' + match.index + '"]';
    return show(document.querySelector("#ag-chat " + selector));
  }
  if (match.box === "rx") {
    if (!api.logs().some(s=>s.key === match.key && s.entries.includes(match.entry))) return false;
    await api.showLog(match.key);
    await frame();
    const rows = [...document.querySelectorAll("#rx .rxline")];
    const first = rows.findIndex(row=>match.no != null && row.querySelector(".nox")?.textContent === String(match.no));
    let node = rows[first];
    if (node) {
      for (let i = first; i < rows.length; i++) {
        if (i > first && rows[i].querySelector(".nox")?.textContent) break;
        if (terms.some(t=>body(rows[i].textContent).includes(t))) { node = rows[i]; break; }
      }
    }
    return show(node);
  }
  api.showPane(match.tab);
  if (match.tab === "adb") document.querySelector('[data-adbp="' + (match.box === "adb-log" ? "logs" : "connect") + '"]')?.click();
  await frame();
  const box = document.getElementById(match.box);
  if (!box || !match.node?.isConnected) return false;
  if (match.node === box) {
    const text = box.textContent.split(/\r?\n/)[match.no - 1];
    if (!text || !terms.every(t=>body(text).includes(t))) return false;
    const ok = await show(box,match.no);
    box.scrollTop = Math.max(0, (match.no-1) * (parseFloat(getComputedStyle(box).lineHeight)||18) - box.clientHeight/2);
    return ok;
  }
  return show(match.node);
}
