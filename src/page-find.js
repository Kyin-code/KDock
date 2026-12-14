import { findMatches } from "./page-find-matches.js";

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

export function bindPageFind(english) {
  const $ = id => document.getElementById("pf-" + id);
  const bar = document.getElementById("page-find");
  const input = $("input"), count = $("count");
  const pick = (zh, en) => english() ? en : zh;
  let roots = [], ranges = [], index = 0, previousFocus, truncated;
  let worker, timeout, timer, dirty = false, pendingStep = 0;
  let blocks, selectionStart, failed = false;
  const searchingLog = () => roots[0]?.id === "rx" && !roots[0].closest("[hidden]") && !!input.value && !failed;
  const refresh = () => setTimeout(() => scan(true), searchingLog() ? 0 : 320);
  const changed = new MutationObserver(() => {
    // Throttle sustained streams instead of postponing the refresh indefinitely.
    blocks = null;
    if (!input.value || dirty || failed) return;
    dirty = true;
    if (timer || timeout) return;
    // RX replaces all nodes on each paint. Restore literal highlights before
    // that frame is displayed so they do not flash during a live stream.
    if (searchingLog() && $("regex").getAttribute("aria-pressed") === "false") scan(true);
    else timer = refresh();
  });

  function reset() {
    ranges = [];
    CSS.highlights?.delete("page-matches");
    CSS.highlights?.delete("page-active");
    $("prev").disabled = $("next").disabled = true;
    count.textContent = "";
    input.removeAttribute("aria-invalid");
  }

  function cancel() {
    clearTimeout(timer);
    clearTimeout(timeout);
    timer = null;
    worker?.terminate();
    worker = null;
    timeout = null;
    dirty = false;
    pendingStep = 0;
  }

  function close(restore = true) {
    if (bar.hidden) return;
    changed.disconnect();
    cancel();
    reset();
    bar.hidden = true;
    roots = [];
    blocks = selectionStart = null;
    if (restore && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    previousFocus = null;
  }

  function step(delta, scroll = true) {
    if (!ranges.length) {
      if (timeout || timer) pendingStep += delta;
      return;
    }
    index = (index + delta % ranges.length + ranges.length) % ranges.length;
    const range = ranges[index];
    count.textContent = (index + 1) + " / " + ranges.length + (truncated ? "+" : "");
    if (CSS.highlights) {
      const active = new Highlight(range);
      active.priority = 2;
      CSS.highlights.set("page-active", active);
    }
    if (scroll) reveal(range);
  }

  function fail(message) {
    failed = true;
    cancel();
    reset();
    input.setAttribute("aria-invalid", "true");
    count.textContent = message;
  }

  function scan(isRefresh) {
    timer = null;
    dirty = false;
    const snapshot = blocks ??= roots.flatMap(textBlocks);
    const on = key => $(key).getAttribute("aria-pressed") === "true";
    const request = { lines: snapshot.map(b => b.text), query: input.value,
      exact: on("case"), word: on("word"), regex: on("regex") };
    if (!request.regex && searchingLog()) {
      applyMatches(findMatches(request), snapshot, isRefresh);
      return;
    }
    const task = worker ??= new Worker(new URL("./page-find.worker.js", import.meta.url), { type: "module" });
    timeout = setTimeout(() => fail(pick("查找超时", "Timed out")), 1800);
    task.onerror = () => { if (task === worker) fail(pick("查找失败", "Search failed")); };
    task.onmessage = ({ data }) => {
      if (task !== worker) return;
      if (data.error) return fail(pick("正则无效", "Invalid regex"));
      clearTimeout(timeout);
      timeout = null;
      if (dirty && snapshot.some(block => !block.parts[0].node.isConnected)) {
        timer = refresh();
        return;
      }
      applyMatches(data, snapshot, isRefresh);
      if (dirty) timer = refresh();
    };
    task.postMessage(request);
  }

  function applyMatches(data, snapshot, isRefresh) {
    const prior = selectionStart || (isRefresh && ranges[index]);
    selectionStart = null;
    reset();
    truncated = data.truncated;
    ranges = data.hits.map(([line, from, to]) => hitRange(snapshot[line], from, to)).filter(Boolean);
    if (!ranges.length) {
      count.textContent = pick("无匹配", "No results");
      input.setAttribute("aria-invalid", "true");
    } else {
      $("prev").disabled = $("next").disabled = false;
      if (CSS.highlights) CSS.highlights.set("page-matches", new Highlight(...ranges));
      const kept = prior ? ranges.findIndex(r =>
        r.startContainer === prior.startContainer && r.startOffset === prior.startOffset) : -1;
      index = kept >= 0 ? kept : isRefresh ? Math.min(index, ranges.length - 1) : 0;
      step(pendingStep, !isRefresh || !prior || pendingStep !== 0);
    }
    pendingStep = 0;
  }

  function search() {
    failed = false;
    cancel();
    reset();
    if (!input.value) return;
    count.textContent = "…";
    timer = setTimeout(() => scan(false), 65);
  }

  function open() {
    const pane = document.querySelector(".workpane:not([hidden])");
    const content = pane.querySelector("#rx, #ag-chat");
    if (bar.hidden) {
      previousFocus = document.activeElement;
      roots = content ? [...pane.querySelectorAll("#rx, #xfer-compare-host, #ag-chat")]
        : [pane, ...document.querySelectorAll(".parampane:not([hidden])")];
      for (const root of roots) changed.observe(root, { subtree: true, childList: true,
        characterData: true, attributes: true, attributeFilter: ["hidden", "open", "class"] });
    }
    selectionStart = null;
    const selection = window.getSelection();
    if (selection?.rangeCount && roots.some(root => root.contains(selection.getRangeAt(0).commonAncestorContainer))) {
      const text = selection.toString();
      if (text.trim() && text.length <= input.maxLength && !/[\r\n]/.test(text)) {
        selectionStart = selection.getRangeAt(0).cloneRange();
        input.value = text;
        $("regex").setAttribute("aria-pressed", "false");
        selection.removeAllRanges();
      }
    }
    input.placeholder = content?.id === "rx" ? pick("查找当前日志", "Find in current log")
      : content ? pick("查找当前对话", "Find in conversation") : pick("页内查找", "Find in page");
    for (const [id, title] of Object.entries({
      case: pick("区分大小写", "Match case"), word: pick("全词匹配", "Whole words"),
      regex: pick("正则表达式", "Regular expression"),
      prev: pick("上一处", "Previous") + " (Shift+F3)", next: pick("下一处", "Next") + " (F3)",
      close: pick("关闭", "Close") + " (Esc)",
    })) {
      $(id).title = title;
      $(id).setAttribute("aria-label", title);
    }
    bar.hidden = false;
    input.focus({ preventScroll: true });
    input.select();
    search();
  }

  for (const id of ["case", "word", "regex"]) {
    const button = $(id);
    button.onclick = () => {
      button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
      input.focus();
      search();
    };
  }
  input.oninput = event => { if (!event.isComposing) search(); };
  input.oncompositionend = search;
  $("prev").onclick = () => { step(-1); input.focus(); };
  $("next").onclick = () => { step(1); input.focus(); };
  $("close").onclick = () => close();
  document.addEventListener("keydown", event => {
    if (bar.hidden || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    if (document.querySelector(".modal:not([hidden]), .kdmodal")) return;
    if (event.key === "Escape") close(bar.contains(document.activeElement));
    else if (event.key === "F3" || (event.key === "Enter" && event.target === input)) step(event.shiftKey ? -1 : 1);
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  return { open, close, searchingLog, query: () => bar.hidden ? "" : input.value };
}
