import { findMatches } from "./page-find-matches.js";

import { excerptBounds } from "./search-modes.js";

// Collect rendered text in reading order. A hit can span inline markup (ANSI
// colors, Markdown), but never two log rows, paragraphs or table cells.
function textBlocks(root) {
  if (!root.getClientRects().length) return [];
  const blocks = [];
  let block;
  function visit(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.length || (!block && !node.data.trim())) return;
      if (!block) {
        block = { text: "", parts: [] };
        blocks.push(block);
      }
      block.parts.push({ node, offset: block.text.length });
      block.text += node.data;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node.matches(
      '[hidden], [aria-hidden="true"], script, style, svg, textarea, input, select, .nox, .cmp-ln'
    )) return;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return;
    const boundary = node.tagName === "BR" || !["inline", "contents"].includes(style.display);
    if (boundary) block = null;
    for (const child of node.childNodes) {
      if (node.tagName === "DETAILS" && !node.open && child.tagName !== "SUMMARY") continue;
      visit(child);
    }
    if (boundary) block = null;
  }
  visit(root);
  return blocks;
}

function hitRange(block, start, end) {
  const first = block.parts.findLast(part => part.offset <= start);
  const last = block.parts.findLast(part => part.offset < end);
  if (!first.node.isConnected || !last.node.isConnected ||
      start - first.offset > first.node.length || end - last.offset > last.node.length) return null;
  const range = new Range();
  range.setStart(first.node, start - first.offset);
  range.setEnd(last.node, end - last.offset);
  return range;
}

// Center only when necessary, including inside long preformatted blocks.
function reveal(range) {
  const scale = window.kdockUiScale();
  for (let el = range.startContainer.parentElement; el && !el.matches("main"); el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) continue;
    const { overflowY, overflowX } = getComputedStyle(el);
    const rect = range.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (/auto|scroll/.test(overflowY) && (rect.top < box.top || rect.bottom > box.bottom)) {
      el.scrollTop += (rect.top - box.top + (rect.height - box.height) / 2) / scale;
    }
    if (/auto|scroll/.test(overflowX) && (rect.left < box.left || rect.right > box.right)) {
      el.scrollLeft += (rect.left - box.left - 20) / scale;
    }
  }
}

// Ranges and editor offsets stay in the main WebView. Send bounded excerpts
// to the search window, even if the live log contains thousands of hits.
export function bindPageFind(english) {
  const pick = (zh,en) => english() ? en : zh;
  let publish, leave, tree, jump, onError, roots = [], editor, query, options, origin, title;
  let timer, timeout, worker, dirty, blocks, hits = [], index, pending, generation = 0;
  let failed = false;
  const searchingLog = () => !!publish && !!query && !failed && roots[0]?.id === "rx";
  const changed = new MutationObserver(refresh);
  function refresh() {
    blocks = null;
    if (!query || !publish || failed) return;
    dirty = true;
    if (!timer && !timeout) {
      if (searchingLog() && !options.regex) scan(true);
      else timer = setTimeout(() => scan(true), 240);
    }
  }
  function clear() {
    CSS.highlights?.delete("page-active");
    CSS.highlights?.delete("page-matches");
    hits = [];
  }
  function cancel() {
    clearTimeout(timer);
    clearTimeout(timeout);
    timer = timeout = null;
    worker?.terminate();
    worker = null;
    pending = 0;
    dirty = false;
  }
  function close() {
    cancel();
    clear();
    changed.disconnect();
    editor?.removeEventListener("input",refresh);
    roots = [];
    editor = blocks = publish = origin = null;
  }
  function selection() {
    const batch = document.querySelector('.workpane:not([hidden]) #bt-in');
    const selected = batch ? batch.value.slice(batch.selectionStart,batch.selectionEnd) : window.getSelection()?.toString();
    return selected?.trim() && selected.length <= 240 && !/[\r\n]/.test(selected) ? selected : "";
  }
  function target() {
    changed.disconnect();
    editor?.removeEventListener("input",refresh);
    const pane = document.querySelector(".workpane:not([hidden])");
    editor = pane?.querySelector("#bt-in");
    const content = pane?.querySelector("#rx, #ag-chat");
    roots = editor || !pane ? [] : content ? [...pane.querySelectorAll("#rx, #xfer-compare-host, #ag-chat")]
      : [pane,...document.querySelectorAll(".parampane:not([hidden])")];
    title = editor ? pick("批量文本","Batch text") : content?.id === "rx" ? pick("当前日志","Current log")
      : content ? pick("当前对话","Conversation") : pick("当前页面","Current page");
    for (const root of roots) changed.observe(root,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:["hidden","open","class"]});
    if (content?.id === "ag-chat") {
      changed.observe(document.getElementById("ag-nav-tree"),{childList:true});
    }
    editor?.addEventListener("input",refresh);
    blocks = null;
  }
  function message(status, error = false) {
    publish({terms:[],rows:[],filters:[],status,error,title,count:error ? status : query ? status : ""});
  }
  function fail(status) {
    // A busy log must not keep retrying a failed or timed-out pattern.
    failed = true;
    cancel();
    clear();
    message(status,true);
  }
  function collect() {
    if (editor) return [{text:editor.value,editor}];
    const result = roots.flatMap(textBlocks);
    if (roots.some(root=>root.id === "ag-chat")) {
      // Use sidebar labels even when a workspace is collapsed or paginated.
      for (const item of tree()) {
        const folder = item.folder && item.folder !== item.label ? " · " + item.folder : "";
        result.push({text:item.label+folder,item});
      }
    }
    return result;
  }
  function scan(again) {
    timer = null;
    dirty = false;
    const snapshot = blocks ??= collect();
    const request = {lines:snapshot.map(b=>b.text),query,...options};
    if (!request.regex && searchingLog()) {
      apply(findMatches(request), snapshot, again);
      return;
    }
    const task = worker ??= new Worker(new URL("./page-find.worker.js", import.meta.url),{type:"module"});
    timeout = setTimeout(() => fail(pick("查找超时","Timed out")),1800);
    task.onerror = () => { if (task === worker) fail(pick("查找失败","Search failed")); };
    task.onmessage = ({data}) => {
      if (task !== worker) return;
      if (data.error) return fail(pick("正则无效","Invalid regex"));
      clearTimeout(timeout);
      timeout = null;
      if (!dirty || !snapshot.some(b=>b.parts && !b.parts[0].node.isConnected)) apply(data,snapshot,again);
      if (dirty) timer = setTimeout(() => scan(true),240);
    };
    task.postMessage(request);
  }
  let truncated;
  function apply(data,snapshot,again) {
    const prior = origin || (again && hits[index]?.range);
    origin = null;
    clear();
    generation++;
    truncated = data.truncated;
    for (const [line,from,to] of data.hits) {
      const block = snapshot[line];
      const range = block.editor || block.item ? null : hitRange(block,from,to);
      if (block.editor || block.item || range) hits.push({block,range,from,to});
    }
    if (!hits.length) {
      message(pick("无匹配","No results"));
      pending = 0;
      return;
    }
    if (!editor && CSS.highlights) CSS.highlights.set("page-matches",new Highlight(...hits.map(h=>h.range).filter(Boolean)));
    const kept = prior ? hits.findIndex(({range})=>range && range.startContainer === prior.startContainer && range.startOffset === prior.startOffset) : -1;
    index = kept >= 0 ? kept : again ? Math.min(index,hits.length-1) : 0;
    step(pending,!again || !!pending);
    pending = 0;
  }
  function show(hit) {
    if (editor) {
      editor.setSelectionRange(hit.from,hit.to);
      const before = editor.value.slice(0,hit.from).split("\n").length;
      editor.scrollTop = before / editor.value.split("\n").length * editor.scrollHeight - editor.clientHeight/2;
    } else if (hit.range) reveal(hit.range);
  }
  function step(delta,scroll = true) {
    if (!hits.length) { if (timer || timeout) pending += delta; return; }
    if (Math.abs(delta) === 60) index = Math.max(0,Math.min(hits.length-1,index+delta));
    else index = (index + delta % hits.length + hits.length) % hits.length;
    const hit = hits[index];
    CSS.highlights?.delete("page-active");
    if (hit.range && CSS.highlights) {
      const active = new Highlight(hit.range);
      active.priority = 2;
      CSS.highlights.set("page-active",active);
    }
    if (scroll) show(hit);
    const start = Math.floor(index/60)*60;
    const rows = hits.slice(start,start+60).map(({block,from,to},i)=>{
      const [left,right] = excerptBounds(block.text,from-38,from+142);
      const label = (left ? "…" : "") + block.text.slice(left,right) + (right < block.text.length ? "…" : "");
      const offset = from-left+Number(left>0);
      const item = block.item;
      return {id:generation+":"+(start+i),kind:item ? "agent" : "page",label,
        category:item ? (item.project ? pick("工作区","Project") : pick("对话","Chat")) : "#"+(start+i+1),
        match:[offset,offset+Math.min(to-from,right-from)],path:item?.source || title};
    });
    publish({rows,terms:[query],filters:[],title,select:index-start,count:(index+1)+" / "+hits.length+(truncated ? "+" : ""),
      status:"",previous:start>0,next:start+60<hits.length});
  }
  function search(event) {
    cancel();
    clear();
    failed = false;
    query = event.query.slice(0,240);
    options = {exact:!!event.exact,word:!!event.word,regex:!!event.regex,fuzzy:!!event.fuzzy && !event.regex};
    index = 0;
    if (!query) return message(pick("输入关键词，在当前页面中查找","Type to find text on this page"));
    message("…");
    timer = setTimeout(()=>scan(false),65);
  }
  function dispatch(event) {
    if (event.type === "close") return close();
    if (event.type === "begin") {
      publish = event.publish;
      leave = event.leave;
      tree = event.tree;
      jump = event.jump;
      onError = event.onError;
      target();
      const sel = window.getSelection();
      if (event.query && sel?.rangeCount && roots.some(root=>root.contains(sel.getRangeAt(0).commonAncestorContainer))) {
        origin = sel.getRangeAt(0).cloneRange();
        sel.removeAllRanges();
      }
      search(event);
    } else if (publish && event.type === "query") search(event);
    else if (publish && event.type === "step") step(event.delta);
    else if (publish && event.type === "choose") {
      const [version,i] = String(event.id).split(":").map(Number);
      if (version !== generation || !hits[i]) return;
      const hit = hits[i];
      show(hit);
      editor?.focus({preventScroll:true});
      if (hit.range && CSS.highlights) {
        const flash = new Highlight(hit.range);
        CSS.highlights.set("kdock-match",flash);
        setTimeout(()=>{ if (CSS.highlights.get("kdock-match") === flash) CSS.highlights.delete("kdock-match"); },3000);
      }
      close();
      void leave().then(()=>hit.block.item && jump(hit.block.item)).catch(onError);
    }
  }
  function retarget() {
    if (publish) queueMicrotask(()=>{ if (publish) { target(); search({query,...options}); } });
  }
  return {selection,dispatch,searchingLog,retarget};
}
