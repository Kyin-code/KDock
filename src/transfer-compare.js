/**
 * 主传输页只读并排文本对比视图（CLion 级比对引擎，贴合 KDock 视觉体系）：
 * - 仅用于对比主传输页里带序号的主连接（主连接#1、主连接#2 …），纯只读、无搬移箭头；
 * - 共享 `src/diff-engine.js` 统一连续变更段模型（遇相同行即拆分）、4 档空白规则、
 *   5 档高亮粒度（切粒度不改差异数）、同行多区间高亮与可选 `·`/`⇥` 复制安全空白标记；
 * - 动态模式画连续变更段色带（Hunk Ribbon），保留两侧自然行距不插空白占位行，
 *   支持双向分段锚点滚轮联动（长短块短侧停在锚点直至齐平再同步滚、往返可复原）。
 */
import { positionViewportOverlay } from "./viewport-overlay.js";
import {
  buildSyncScrollModel,
  computeInlineSegments,
  computeUnifiedDiff,
  diffSequenceOps,
  hunkRibbonPath,
  mapSideToVirtual,
  mapVirtualToSides,
  normalizeHighlightMode,
  normalizeWsRule,
  renderDiffLineContent,
  splitDiffLines,
} from "./diff-engine.js";

if (typeof document !== "undefined" && document.head && !document.head.querySelector('link[data-kdock-style="transfer-compare"]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.setAttribute("data-kdock-style", "transfer-compare");
  link.href = new URL("./styles/transfer-compare.css", import.meta.url).href;
  document.head.appendChild(link);
}

export { hunkRibbonPath };

function looksLikeTimestamp(inner) {
  if (inner.length < 5 || inner.length > 32) return false;
  let colons = 0;
  let digits = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner.charCodeAt(i);
    if (c >= 48 && c <= 57) digits++;
    else if (c === 58) colons++;
    else if (c === 45 || c === 47 || c === 46 || c === 32 || c === 84) {
      // - / . space T
    } else return false;
  }
  return colons >= 2 && digits >= 4;
}

function looksLikeTimestampTag(inner) {
  const trimmed = String(inner || "").trim();
  if (looksLikeTimestamp(trimmed)) return true;
  for (const sfx of [" RX", " TX", " SYS"]) {
    if (trimmed.endsWith(sfx) && looksLikeTimestamp(trimmed.slice(0, -sfx.length).trimEnd())) {
      return true;
    }
  }
  return false;
}

/**
 * Split leading timestamp and direction token separately so ignoring/hiding timestamps
 * NEVER flattens local TX vs remote RX differences.
 */
export function parseTimestampAndDirection(line) {
  const s = String(line || "");
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close > 1) {
      const inner = s.slice(1, close).trim();
      if (looksLikeTimestamp(inner)) {
        const after = close + 1 + Number(s[close + 1] === " " || s[close + 1] === "\t");
        const timePrefix = s.slice(0, after);
        const tail = s.slice(after);
        const dirBracket = tail.match(/^(\[(RX|TX|SYS)(?:[ \t]+·)?\][ \t]?)/);
        if (dirBracket) {
          return {
            hasTs: true,
            timePrefix,
            dir: dirBracket[2],
            dirWrap: dirBracket[1],
            rest: tail.slice(dirBracket[1].length),
          };
        }
        const dirBare = tail.match(/^((RX|TX|SYS)[ \t])/);
        if (dirBare) {
          return {
            hasTs: true,
            timePrefix,
            dir: dirBare[2],
            dirWrap: dirBare[1],
            rest: tail.slice(dirBare[1].length),
          };
        }
        return { hasTs: true, timePrefix, dir: "", dirWrap: "", rest: tail };
      }
      for (const sfx of [" RX", " TX", " SYS"]) {
        if (inner.endsWith(sfx) && looksLikeTimestamp(inner.slice(0, -sfx.length).trimEnd())) {
          const dir = sfx.trim();
          const dirPos = s.lastIndexOf(dir, close);
          const after = close + 1 + Number(s[close + 1] === " " || s[close + 1] === "\t");
          return {
            hasTs: true,
            timePrefix: s.slice(0, dirPos),
            dir,
            dirWrap: s.slice(dirPos, after),
            rest: s.slice(after),
          };
        }
      }
    }
  }
  const bare = s.match(/^(\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[ \t])/);
  if (bare) {
    return {
      hasTs: true,
      timePrefix: bare[1],
      dir: "",
      dirWrap: "",
      rest: s.slice(bare[1].length),
    };
  }
  return { hasTs: false, timePrefix: "", dir: "", dirWrap: "", rest: s };
}

export function stripTimestampKeepDirection(line) {
  const parsed = parseTimestampAndDirection(line);
  if (!parsed.hasTs) return String(line || "");
  if (parsed.dir) return `[${parsed.dir}] ${parsed.rest}`;
  return parsed.rest;
}

export function stripLeadingTimestamp(line) {
  const s = String(line || "");
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close > 1 && looksLikeTimestampTag(s.slice(1, close))) {
      const rest = close + 1 + Number(s[close + 1] === " " || s[close + 1] === "\t");
      return { prefix: s.slice(0, rest), rest: s.slice(rest) };
    }
  }
  const bare = s.match(/^(\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[ \t])/);
  if (bare) {
    return { prefix: bare[1], rest: s.slice(bare[1].length) };
  }
  return { prefix: "", rest: s };
}

function stripAllTimestamps(text) {
  if (!text) return "";
  return splitDiffLines(text).map((line) => stripTimestampKeepDirection(line)).join("\n");
}

function splitTimestampPrefix(line) {
  const parsed = parseTimestampAndDirection(line);
  if (!parsed.hasTs) return { prefix: "", rest: String(line ?? "") };
  return { prefix: parsed.timePrefix, rest: parsed.dirWrap + parsed.rest };
}

export function computeTextDiffJs(left, right, options = {}) {
  const ignoreTimestamps = Boolean(options.ignoreTimestamps);
  const wsRule = normalizeWsRule(options);
  const highlightMode = normalizeHighlightMode(options.highlightMode);
  const res = computeUnifiedDiff(left, right, {
    ...options,
    wsRule,
    highlightMode,
    stripLinePrefix: ignoreTimestamps ? stripTimestampKeepDirection : undefined,
    splitPrefix: ignoreTimestamps ? splitTimestampPrefix : undefined,
  });
  return {
    ...res,
    leftLines: res.leftCount,
    rightLines: res.rightCount,
    leftLineArray: res.leftLines,
    rightLineArray: res.rightLines,
  };
}

export function buildDisplayRows(diff, expandedSet, expandAll = false) {
  const rows = [];
  if (!diff || !Array.isArray(diff.blocks)) return rows;
  const hasHunks = (diff.hunkCount || 0) > 0;
  diff.blocks.forEach((block, blockIndex) => {
    if (block.type === "context") {
      const list = block.rows || [];
      const count = list.length;
      if (!hasHunks || expandAll || expandedSet?.has(blockIndex) || count < 4) {
        for (const row of list) {
          rows.push({ kind: "code", row, blockIndex, hunkIndex: null, changeIndex: null });
        }
      } else {
        rows.push({ kind: "gap", blockIndex, count });
      }
    } else {
      rows.push({
        kind: "hunk-header",
        blockIndex,
        hunkIndex: block.hunkIndex,
        header: block.header,
      });
      for (const row of block.rows || []) {
        const ci = row.changeIndex ?? (row.kind !== "equal" ? block.hunkIndex : null);
        rows.push({ kind: "code", row, blockIndex, hunkIndex: ci, changeIndex: ci });
      }
    }
  });
  return rows;
}

// Only mute comments when the remaining code (including indentation) is byte-for-byte equal.
function commentPrefix(line, state) {
  const input = line ?? "";
  if (!input.trim()) return "";
  let quote = "", start = state.block ? 0 : -1;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i], next = input[i + 1];
    if (state.block) {
      if (ch === "*" && next === "/") { state.block = false; i++; }
    } else if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "/" && next === "*") {
      state.block = true;
      if (start < 0) start = i;
      i++;
    } else if (ch === "/" && next === "/") {
      if (start < 0 && input.slice(0, i).trim() && !/[;{}]\s*$/.test(input.slice(0, i))) return null;
      if (start < 0) start = i;
      break;
    } else if (ch === "#" && (!i || /\s/.test(input[i - 1]))) {
      if (/^#\s*(?:include|define|pragma|if|ifdef|ifndef|elif|else|endif|undef|error|warning|line|embed)\b|^#[!\[]/.test(input.slice(i))) return null;
      if (start < 0) start = i;
      break;
    } else if (!/\s/.test(ch)) {
      if (start >= 0) return null;
      if (ch === "'" || ch === '"' || ch === "\x60") quote = ch;
    }
  }
  if (start < 0) return null;
  const prefix = input.slice(0, start);
  return prefix.trim() ? prefix : "";
}

function mutedPacketDirection(line) {
  if (line == null) return "";
  const match = /^(?:\[(?!(?:TX|RX|SYS)(?: ·)?\])[^\]\r\n]{1,64}\] )?\[(TX|RX|SYS)(?: ·)?\] /.exec(line);
  if (!match) return null;
  const body = line.slice(match[0].length);
  const separator = body.lastIndexOf("  |  ");
  const payload = (separator >= 0 ? body.slice(0, separator) : body).replace(/[␉␊␋␌␍]/g, " ");
  if (payload.trim()) {
    const state = {};
    return commentPrefix(payload, state) === "" && !state.block ? match[1] : null;
  }
  if (separator >= 0 && !/^(?:0[9A-D]|20)(?: (?:0[9A-D]|20))*$/i.test(body.slice(separator + 5))) return null;
  return match[1];
}

export function mutedCompareRows(diff, raw = false) {
  const muted = new Set(), left = {}, right = {};
  for (const block of diff.blocks || []) {
    for (const row of block.rows || []) {
      if (raw) {
        if (row.kind === "equal") continue;
        const a = mutedPacketDirection(row.leftText), b = mutedPacketDirection(row.rightText);
        if (a !== null && b !== null && (!a || !b || a === b)) muted.add(row);
      } else {
        const a = commentPrefix(row.leftText, left), b = commentPrefix(row.rightText, right);
        if (row.kind !== "equal" && a !== null && a === b) muted.add(row);
      }
    }
  }
  return muted;
}

export function hunkScrollTop(scroller, target) {
  const box = scroller.getBoundingClientRect();
  const zoom = scroller.offsetHeight && box.height ? box.height / scroller.offsetHeight : scroller.currentCSSZoom || 1;
  const offset = (target.getBoundingClientRect().top - box.top) / zoom;
  return Math.max(0, scroller.scrollTop + offset - scroller.clientHeight * 0.32);
}

/**
 * Returns active contiguous change-segment indices (`diff.changes`) that contain at least one non-muted row.
 */
export function compareHunks(diff, muted) {
  if (Array.isArray(diff?.changes)) {
    return diff.changes
      .filter((ch) => ch.rows.some((row) => row.kind !== "equal" && !muted.has(row)))
      .map((ch) => ch.index);
  }
  return (diff?.blocks || [])
    .filter((b) => b.type === "hunk" && b.rows.some((row) => row.kind !== "equal" && !muted.has(row)))
    .map((b) => b.hunkIndex);
}

export function fineCompareSegments(row, opts = {}) {
  const { leftText: a, rightText: b, leftSegments, rightSegments } = row;
  if (
    row.kind !== "mod" ||
    !a ||
    !b ||
    a.length * b.length > 32768 ||
    a.length + b.length > 1024 ||
    opts.ignoreWhitespace ||
    opts.ignoreTimestamps
  ) {
    return [leftSegments, rightSegments];
  }
  const left = [], right = [], aa = Array.from(a), bb = Array.from(b);
  const keys = (parts) => (opts.ignoreCase ? parts.map((ch) => ch.toLowerCase()) : parts);
  for (const op of diffSequenceOps(keys(aa), keys(bb))) {
    const chg = op.tag !== "equal";
    const ls = aa.slice(op.oldStart, op.oldEnd).join("");
    const rs = bb.slice(op.newStart, op.newEnd).join("");
    if (ls) {
      const last = left[left.length - 1];
      if (last && last.changed === chg) last.text += ls;
      else left.push({ text: ls, changed: chg });
    }
    if (rs) {
      const last = right[right.length - 1];
      if (last && last.changed === chg) last.text += rs;
      else right.push({ text: rs, changed: chg });
    }
  }
  return [left, right];
}

export function compareCurve(width, y1, y2) {
  return "M0 " + y1 + " C" + width * 0.48 + " " + y1 + " " + width * 0.52 + " " + y2 + " " + width + " " + y2;
}

/**
 * Dynamic Hunk Ribbon + Bidirectional Piecewise-Anchor Synchronized Scrolling controller.
 * - Renders one closed filled Bezier ribbon per contiguous change segment (`diff.changes`).
 * - Keeps both sides at their natural line rhythm (zero fake blank placeholder rows).
 * - Wheel events on either pane drive a unified virtual timeline `u` where the shorter side
 *   pauses at its anchor until the longer side catches up flush, with exact round-trip fidelity.
 */
function connectHunkRibbons({
  split,
  leftScroller,
  rightScroller,
  leftContent,
  rightContent,
  svg,
  diff,
  state,
  onSelectChange,
}) {
  const doc = split.ownerDocument;
  let frame = 0;
  let hoverChange = null;
  let syncModel = buildSyncScrollModel([], 0, 0);
  let virtualU = Number(state.virtualU) || 0;
  let syncing = false;

  const leftChangeEls = new Map();
  const rightChangeEls = new Map();
  for (const el of leftContent.querySelectorAll("[data-change-index]")) {
    const ci = Number(el.dataset.changeIndex);
    if (!leftChangeEls.has(ci)) leftChangeEls.set(ci, []);
    leftChangeEls.get(ci).push(el);
  }
  for (const el of rightContent.querySelectorAll("[data-change-index]")) {
    const ci = Number(el.dataset.changeIndex);
    if (!rightChangeEls.has(ci)) rightChangeEls.set(ci, []);
    rightChangeEls.get(ci).push(el);
  }

  const measureRangeInContent = (els, contentEl) => {
    if (!els || !els.length) return null;
    const baseRect = contentEl.getBoundingClientRect();
    const scale = contentEl.offsetHeight && baseRect.height ? baseRect.height / contentEl.offsetHeight : 1;
    const first = els[0].getBoundingClientRect();
    const last = els[els.length - 1].getBoundingClientRect();
    return {
      top: (first.top - baseRect.top) / scale,
      bot: (last.bottom - baseRect.top) / scale,
    };
  };

  const rebuildSyncModel = () => {
    const maxL = Math.max(0, leftScroller.scrollHeight - leftScroller.clientHeight);
    const maxR = Math.max(0, rightScroller.scrollHeight - rightScroller.clientHeight);
    const rawAnchors = [];
    for (const ch of diff.changes || []) {
      const lRng = measureRangeInContent(leftChangeEls.get(ch.index), leftContent);
      const rRng = measureRangeInContent(rightChangeEls.get(ch.index), rightContent);
      if (!lRng || !rRng) continue;
      rawAnchors.push({ yL: lRng.top, yR: rRng.top, kind: "equal" });
      rawAnchors.push({ yL: lRng.bot, yR: rRng.bot, kind: "change" });
    }
    syncModel = buildSyncScrollModel(rawAnchors, maxL, maxR);
    virtualU = Math.max(0, Math.min(syncModel.totalU, virtualU));
  };

  const applyVirtualU = (nextU) => {
    const pos = mapVirtualToSides(syncModel, nextU);
    virtualU = pos.u;
    state.virtualU = virtualU;
    state.scrollTop = pos.left;
    state.rightTop = pos.right;
    syncing = true;
    leftScroller.scrollTop = pos.left;
    rightScroller.scrollTop = pos.right;
    requestAnimationFrame(() => { syncing = false; });
  };

  const redrawRibbons = () => {
    frame = 0;
    if (!split.isConnected) return;
    const box = svg.getBoundingClientRect();
    if (!box.width || !box.height) return;
    svg.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);
    svg.setAttribute("preserveAspectRatio", "none");

    const activeCi = hoverChange ?? state.focusedChangeIdx;
    const frag = doc.createDocumentFragment();
    for (const ch of diff.changes || []) {
      const lEls = leftChangeEls.get(ch.index);
      const rEls = rightChangeEls.get(ch.index);
      if (!lEls?.length || !rEls?.length) continue;
      const lFirst = lEls[0].getBoundingClientRect();
      const lLast = lEls[lEls.length - 1].getBoundingClientRect();
      const rFirst = rEls[0].getBoundingClientRect();
      const rLast = rEls[rEls.length - 1].getBoundingClientRect();
      const lTop = lFirst.top - box.top;
      const lBot = lLast.bottom - box.top;
      const rTop = rFirst.top - box.top;
      const rBot = rLast.bottom - box.top;
      if (Math.max(lBot, rBot) < -24 || Math.min(lTop, rTop) > box.height + 24) continue;

      const isActive = ch.index === activeCi;
      const path = doc.createElementNS(svg.namespaceURI, "path");
      path.setAttribute(
        "class",
        `cmp-ribbon ${ch.kind}${ch.wsOnly ? " ws-only" : ""}${isActive ? " active" : ""}`,
      );
      path.dataset.changeIndex = String(ch.index);
      path.setAttribute("d", hunkRibbonPath(box.width, lTop, lBot, rTop, rBot));
      path.addEventListener("pointerenter", () => {
        hoverChange = ch.index;
        schedule();
      });
      path.addEventListener("pointerleave", () => {
        if (hoverChange === ch.index) hoverChange = null;
        schedule();
      });
      path.addEventListener("click", () => onSelectChange?.(ch.index));
      frag.appendChild(path);
    }
    svg.replaceChildren(frag);
  };

  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(redrawRibbons);
  };

  const onWheel = (e) => {
    if (e.ctrlKey || e.shiftKey) return;
    if (Math.abs(e.deltaY) < 0.01 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (syncModel.totalU <= 0) return;
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? leftScroller.clientHeight : 1;
    const dy = e.deltaY * scale;
    applyVirtualU(virtualU + dy);
    schedule();
  };

  const onScrollSide = (side, scroller) => () => {
    if (syncing) {
      schedule();
      return;
    }
    const nextU = mapSideToVirtual(syncModel, side, scroller.scrollTop, virtualU);
    const pos = mapVirtualToSides(syncModel, nextU);
    virtualU = pos.u;
    state.virtualU = virtualU;
    state.scrollTop = pos.left;
    state.rightTop = pos.right;
    syncing = true;
    if (side === "left") rightScroller.scrollTop = pos.right;
    else leftScroller.scrollTop = pos.left;
    requestAnimationFrame(() => { syncing = false; });
    schedule();
  };

  const onLeftScroll = onScrollSide("left", leftScroller);
  const onRightScroll = onScrollSide("right", rightScroller);
  leftScroller.addEventListener("wheel", onWheel, { passive: false });
  rightScroller.addEventListener("wheel", onWheel, { passive: false });
  leftScroller.addEventListener("scroll", onLeftScroll, { passive: true });
  rightScroller.addEventListener("scroll", onRightScroll, { passive: true });

  for (const scroller of [leftScroller, rightScroller]) {
    scroller.onpointermove = (e) => {
      const row = e.target.closest?.("[data-change-index]");
      const ci = row ? Number(row.dataset.changeIndex) : null;
      if (hoverChange !== ci) {
        hoverChange = ci;
        schedule();
      }
    };
    scroller.onpointerleave = () => {
      hoverChange = null;
      schedule();
    };
  }

  const resize = new ResizeObserver(() => {
    rebuildSyncModel();
    schedule();
  });
  for (const el of [split, leftContent, rightContent]) resize.observe(el);

  rebuildSyncModel();
  if (virtualU > 0) applyVirtualU(virtualU);
  schedule();

  return {
    schedule,
    rebuild() {
      rebuildSyncModel();
      schedule();
    },
    syncFromScroll(side = "left") {
      rebuildSyncModel();
      const scroller = side === "left" ? leftScroller : rightScroller;
      virtualU = mapSideToVirtual(syncModel, side, scroller.scrollTop, null);
      applyVirtualU(virtualU);
      schedule();
    },
    getVirtualU: () => virtualU,
    destroy() {
      resize.disconnect();
      cancelAnimationFrame(frame);
      leftScroller.removeEventListener("wheel", onWheel);
      rightScroller.removeEventListener("wheel", onWheel);
      leftScroller.removeEventListener("scroll", onLeftScroll);
      rightScroller.removeEventListener("scroll", onRightScroll);
    },
  };
}

// Keep header and diff columns on the same ratio across wrap toggles and refreshes.
function bindColumnDivider(root, cols, content, st, label, onResize, linked) {
  const header = root.ownerDocument.createElement("div");
  header.className = "cmp-divider";
  const body = header.cloneNode();
  header.tabIndex = 0;
  header.setAttribute("role", "separator");
  header.setAttribute("aria-label", label);
  header.setAttribute("aria-orientation", "vertical");
  header.setAttribute("aria-valuemin", "20");
  header.setAttribute("aria-valuemax", "80");
  if (linked) {
    const gutterHead = cols.querySelector(".cmp-col-gutter");
    (gutterHead || cols.firstElementChild).appendChild(header);
  } else {
    cols.firstElementChild.appendChild(header);
  }
  content.appendChild(body);
  function set(ratio) {
    st.leftPercent = Math.min(80, Math.max(20, ratio));
    root.style.setProperty("--cmp-left", st.leftPercent + "%");
    header.setAttribute("aria-valuenow", String(Math.round(st.leftPercent)));
    onResize?.();
  }
  set(st.leftPercent ?? 50);
  header.onkeydown = (e) => {
    const next = { ArrowLeft: st.leftPercent - 2, ArrowRight: st.leftPercent + 2, Home: 20, End: 80 }[e.key];
    if (next == null) return;
    e.preventDefault();
    set(next);
  };
  let drag;
  for (const handle of [header, body]) {
    handle.onpointerdown = (e) => {
      if (e.button !== 0 || drag) return;
      drag = {
        id: e.pointerId,
        x: e.clientX,
        ratio: st.leftPercent,
        width: content.getBoundingClientRect().width || 1,
      };
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("dragging");
      e.preventDefault();
    };
    handle.onpointermove = (e) => {
      if (drag?.id === e.pointerId) set(drag.ratio + (100 * (e.clientX - drag.x)) / drag.width);
    };
    handle.onlostpointercapture = handle.onpointerup = handle.onpointercancel = (e) => {
      if (drag?.id !== e.pointerId) return;
      if (e.type === "pointercancel") set(drag.ratio);
      handle.classList.remove("dragging");
      drag = null;
    };
    handle.ondblclick = () => set(50);
  }
}

export function createTransferCompareController({
  hostEl,
  invoke,
  doc = document,
  en = (s) => s,
  getLinkTabs,
  getLogText,
  getRawPacketText = null,
  getTabRev = null,
  getTabMeta,
  onPairChange,
}) {
  const states = new Map();
  let activeTab = null;
  let reqSeq = 0;
  let connectors = null;

  function fmtSnapClock(date) {
    const d = date instanceof Date ? date : new Date();
    const p2 = (n) => String(n).padStart(2, "0");
    return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  }

  function ensureState(tab) {
    let st = states.get(tab.key);
    if (!st) {
      st = {
        compareMode: "display",
        scrollMode: "linked",
        wsRule: "none",
        highlightMode: "word",
        showWhitespace: false,
        muteComments: false,
        wrap: true,
        ignoreCase: false,
        ignoreTimestamps: false,
        hideTimestamps: false,
        expandAll: false,
        expanded: new Set(),
        activeHunk: 0,
        focusedChangeIdx: null,
        focusedDisplayIdx: null,
        snapshot: null,
        stale: false,
        diff: null,
        scrollTop: 0,
        rightTop: 0,
        virtualU: 0,
      };
      states.set(tab.key, st);
    }
    return st;
  }

  async function captureSnapshot(tab) {
    const leftMeta = getTabMeta(tab.leftId);
    const rightMeta = getTabMeta(tab.rightId);
    const [leftText, rightText, leftRawText, rightRawText] = await Promise.all([
      leftMeta.alive ? Promise.resolve(getLogText(tab.leftId)) : Promise.resolve(""),
      rightMeta.alive ? Promise.resolve(getLogText(tab.rightId)) : Promise.resolve(""),
      leftMeta.alive && getRawPacketText ? Promise.resolve(getRawPacketText(tab.leftId)) : Promise.resolve(""),
      rightMeta.alive && getRawPacketText ? Promise.resolve(getRawPacketText(tab.rightId)) : Promise.resolve(""),
    ]);
    return {
      leftId: tab.leftId,
      rightId: tab.rightId,
      leftLabel: leftMeta.title,
      rightLabel: rightMeta.title,
      leftSub: leftMeta.sub,
      rightSub: rightMeta.sub,
      leftAlive: leftMeta.alive,
      rightAlive: rightMeta.alive,
      leftText: String(leftText || ""),
      rightText: String(rightText || ""),
      leftRawText: String(leftRawText || ""),
      rightRawText: String(rightRawText || ""),
      leftRev: Number(getTabRev?.(tab.leftId) || 0),
      rightRev: Number(getTabRev?.(tab.rightId) || 0),
      capturedAt: new Date(),
    };
  }

  async function computeDiff(leftText, rightText, st) {
    return computeTextDiffJs(leftText, rightText, {
      wsRule: st.wsRule,
      ignoreWhitespace: st.wsRule === "ignore-ws" || st.wsRule === "ignore-ws-empty",
      ignoreCase: st.ignoreCase,
      ignoreTimestamps: st.ignoreTimestamps || st.hideTimestamps,
      highlightMode: st.highlightMode,
      contextLines: 3,
    });
  }

  async function recomputeAndRender(tab, { refreshSnapshot = false } = {}) {
    activeTab = tab;
    const st = ensureState(tab);
    const seq = ++reqSeq;
    if (refreshSnapshot || !st.snapshot || st.snapshot.leftId !== tab.leftId || st.snapshot.rightId !== tab.rightId) {
      const prev = st.snapshot;
      const next = await captureSnapshot(tab);
      if (seq !== reqSeq || !activeTab || activeTab.key !== tab.key) return;
      if (!next.leftAlive && prev && prev.leftId === tab.leftId) {
        next.leftText = prev.leftText;
        next.leftRawText = prev.leftRawText;
        next.leftLabel = prev.leftLabel;
        next.leftSub = prev.leftSub;
      }
      if (!next.rightAlive && prev && prev.rightId === tab.rightId) {
        next.rightText = prev.rightText;
        next.rightRawText = prev.rightRawText;
        next.rightLabel = prev.rightLabel;
        next.rightSub = prev.rightSub;
      }
      st.snapshot = next;
      st.stale = false;
    }

    const srcLeft = st.compareMode === "raw" ? st.snapshot.leftRawText : st.snapshot.leftText;
    const srcRight = st.compareMode === "raw" ? st.snapshot.rightRawText : st.snapshot.rightText;
    const effLeft = st.hideTimestamps ? stripAllTimestamps(srcLeft) : srcLeft;
    const effRight = st.hideTimestamps ? stripAllTimestamps(srcRight) : srcRight;
    st.displayLeftText = effLeft;
    st.displayRightText = effRight;
    const diff = await computeDiff(effLeft, effRight, st);
    if (seq !== reqSeq || !activeTab || activeTab.key !== tab.key) return;
    st.diff = diff;
    st.expanded = new Set();
    st.activeHunk = diff.hunkCount > 0 ? Math.min(st.activeHunk, diff.hunkCount - 1) : 0;
    st.focusedChangeIdx = null;
    st.focusedDisplayIdx = null;
    renderUi(tab, st);
  }

  function syncRefreshBadge(st) {
    const btn = hostEl?.querySelector('.cmp-btn[data-cmp-act="refresh"]');
    if (!btn) return;
    btn.classList.toggle("cmp-refresh-dirty", !!st.stale);
    let dot = btn.querySelector(".cmp-dirty-dot");
    if (st.stale && !dot) {
      dot = doc.createElement("span");
      dot.className = "cmp-dirty-dot";
      dot.setAttribute("aria-hidden", "true");
      btn.appendChild(dot);
    } else if (!st.stale && dot) {
      dot.remove();
    }
    btn.title = st.stale
      ? en("源标签页有新数据，点击刷新快照")
      : en("重新读取两侧标签页内容并对比");
  }

  function markSourceUpdated(slotId) {
    const id = Number(slotId);
    for (const [key, st] of states.entries()) {
      const snap = st.snapshot;
      if (!snap) continue;
      if (snap.leftId !== id && snap.rightId !== id) continue;
      const dirty = (
        (snap.leftId === id && Number(getTabRev?.(id) || 0) !== snap.leftRev) ||
        (snap.rightId === id && Number(getTabRev?.(id) || 0) !== snap.rightRev)
      );
      if (dirty && !st.stale) {
        st.stale = true;
        if (activeTab?.key === key) syncRefreshBadge(st);
      }
    }
  }

  function navigateHunk(direction) {
    if (!activeTab) return;
    const st = states.get(activeTab.key);
    if (!st?.diff || st.diff.hunkCount === 0) return;
    const allowed = (st.hunks || []).filter((idx) => idx >= 0 && idx < (st.diff.changes?.length ?? st.diff.hunkCount));
    if (!allowed.length) return;
    const forward = direction > 0;
    const target = st.focusedChangeIdx === null ? null : forward
      ? allowed.find((i) => i > st.activeHunk)
      : allowed.findLast((i) => i < st.activeHunk);
    const nextIdx = target ?? (forward ? allowed[0] : allowed.at(-1));
    st.activeHunk = nextIdx;
    scrollToHunk(st, nextIdx);
  }

  function scrollToHunk(st, changeIdx) {
    const scrollers = [...hostEl.querySelectorAll(".cmp-scroll")];
    let foundAny = false;
    for (const scrollEl of scrollers) {
      scrollEl.querySelectorAll(".cmp-row-focus, .cmp-hunk-active").forEach((el) =>
        el.classList.remove("cmp-row-focus", "cmp-hunk-active"));
      const targetRow =
        scrollEl.querySelector(`.cmp-row[data-change-index="${changeIdx}"]:not(.cmp-muted)`) ||
        scrollEl.querySelector(`.cmp-hairline[data-change-index="${changeIdx}"]`) ||
        scrollEl.querySelector(`.cmp-hunk-head[data-hunk-index="${changeIdx}"]`);
      if (!targetRow) continue;
      foundAny = true;
      if (targetRow.classList.contains("cmp-row")) {
        targetRow.classList.add("cmp-row-focus");
        st.focusedDisplayIdx = Number(targetRow.dataset.displayIndex);
      }
      scrollEl.scrollTop = hunkScrollTop(scrollEl, targetRow);
    }
    if (!foundAny) return;
    st.focusedChangeIdx = changeIdx;
    connectors?.syncFromScroll("left");
    const counter = hostEl.querySelector(".cmp-hunk-pos");
    if (counter && st.diff) {
      counter.textContent = st.diff.hunkCount > 0 ? `${changeIdx + 1} / ${st.diff.hunkCount}` : "0 / 0";
    }
  }

  function copySide(text, btn) {
    const label = btn.textContent;
    const done = () => {
      btn.textContent = en("已复制");
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = label;
      }, 1200);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text || "").then(done).catch(() => {});
    } else {
      done();
    }
  }

  function computeRowSegments(row, st) {
    if (row.kind !== "mod") return [null, null];
    const ignoreTimestamps = Boolean(st.ignoreTimestamps || st.hideTimestamps);
    return computeInlineSegments(row.leftText, row.rightText, {
      highlightMode: st.highlightMode,
      wsRule: st.wsRule,
      ignoreCase: st.ignoreCase,
      ignoreTimestamps,
      splitPrefix: ignoreTimestamps ? splitTimestampPrefix : undefined,
    });
  }

  function renderUi(tab, st) {
    if (!hostEl) return;
    const snap = st.snapshot;
    const diff = st.diff;
    const linkTabs = getLinkTabs();
    const displayRows = buildDisplayRows(diff, st.expanded, st.expandAll);

    connectors?.destroy();
    connectors = null;
    const linked = st.scrollMode === "linked";
    const label = (zh, english) => (doc.documentElement?.dataset?.lang === "en" ? english : zh);
    const muted = st.muteComments ? mutedCompareRows(diff, st.compareMode === "raw") : new Set();
    st.hunks = compareHunks(diff, muted);
    if (!st.hunks.includes(st.activeHunk)) st.activeHunk = st.hunks[0] ?? 0;

    hostEl.innerHTML = "";
    const root = doc.createElement("div");
    root.className = "cmp-root" + (st.showWhitespace ? " diff-show-ws" : "");
    root.dataset.scroll = st.scrollMode;
    root.dataset.diffHl = st.highlightMode;
    root.dataset.diffWs = st.wsRule;
    root.setAttribute("data-readonly", "1");

    // ── 单行紧凑工具栏：对比源 + 空白规则 + 高亮粒度 + 忽略时间戳 + 视图弹层 + 统计 + 差异跳转 ──
    const toolbar = doc.createElement("div");
    toolbar.className = "cmp-toolbar";

    const buildSourceSelect = (selectedId, side) => {
      const sel = doc.createElement("select");
      sel.className = "cmp-select cmp-src-select";
      sel.setAttribute("aria-label", side === "left" ? en("左侧对比源") : en("右侧对比源"));
      let found = false;
      for (const lt of linkTabs) {
        const meta = getTabMeta(lt.id);
        const opt = doc.createElement("option");
        opt.value = String(lt.id);
        opt.textContent = meta.sub ? `${meta.title} · ${meta.sub}` : meta.title;
        if (lt.id === selectedId) {
          opt.selected = true;
          found = true;
        }
        sel.appendChild(opt);
      }
      if (!found) {
        const opt = doc.createElement("option");
        opt.value = String(selectedId);
        opt.selected = true;
        opt.textContent = `${en("主连接")}#${selectedId} (${en("快照")})`;
        sel.appendChild(opt);
      }
      sel.onchange = () => {
        const nextId = Number(sel.value);
        if (!Number.isFinite(nextId)) return;
        if (side === "left") tab.leftId = nextId;
        else tab.rightId = nextId;
        onPairChange?.(tab);
        void recomputeAndRender(tab, { refreshSnapshot: true });
      };
      return sel;
    };

    toolbar.appendChild(buildSourceSelect(tab.leftId, "left"));

    const swapBtn = doc.createElement("button");
    swapBtn.type = "button";
    swapBtn.className = "cmp-btn cmp-icon-btn";
    swapBtn.textContent = "⇄";
    swapBtn.title = en("交换左右");
    swapBtn.setAttribute("aria-label", en("交换左右"));
    swapBtn.dataset.cmpAct = "swap";
    swapBtn.onclick = () => {
      const tmp = tab.leftId;
      tab.leftId = tab.rightId;
      tab.rightId = tmp;
      onPairChange?.(tab);
      void recomputeAndRender(tab, { refreshSnapshot: true });
    };
    toolbar.appendChild(swapBtn);

    toolbar.appendChild(buildSourceSelect(tab.rightId, "right"));

    const refreshBtn = doc.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "cmp-btn cmp-icon-btn" + (st.stale ? " cmp-refresh-dirty" : "");
    refreshBtn.textContent = "↻";
    if (st.stale) {
      const dot = doc.createElement("span");
      dot.className = "cmp-dirty-dot";
      dot.setAttribute("aria-hidden", "true");
      refreshBtn.appendChild(dot);
    }
    refreshBtn.title = st.stale
      ? en("源标签页有新数据，点击刷新快照")
      : en("重新读取两侧标签页内容并对比");
    refreshBtn.setAttribute("aria-label", en("刷新"));
    refreshBtn.dataset.cmpAct = "refresh";
    refreshBtn.onclick = () => { void recomputeAndRender(tab, { refreshSnapshot: true }); };
    toolbar.appendChild(refreshBtn);

    // 空白规则下拉（4 档，定宽防撑爆窄屏且避免切字）
    const wsSel = doc.createElement("select");
    wsSel.className = "cmp-select cmp-ws-select";
    wsSel.dataset.cmpWs = "1";
    wsSel.setAttribute("aria-label", label("空白规则", "Whitespace rule"));
    for (const [val, zh, eng] of [
      ["none", "不忽略空白", "Exact whitespace"],
      ["trim", "修剪首尾空白", "Trim edge spaces"],
      ["ignore-ws", "忽略所有空白", "Ignore whitespace"],
      ["ignore-ws-empty", "忽略空白与空行", "Ignore WS & blanks"],
    ]) {
      const o = doc.createElement("option");
      o.value = val;
      o.textContent = label(zh, eng);
      if (st.wsRule === val) o.selected = true;
      wsSel.appendChild(o);
    }
    const syncWsTitle = () => {
      const cur = wsSel.options[wsSel.selectedIndex]?.textContent || "";
      const tip = cur ? `${label("空白规则", "Whitespace rule")}: ${cur}` : label("空白规则", "Whitespace rule");
      if (wsSel.hasAttribute("data-tip")) wsSel.dataset.tip = tip;
      else wsSel.title = tip;
    };
    syncWsTitle();
    wsSel.onchange = () => {
      st.wsRule = normalizeWsRule({ wsRule: wsSel.value });
      syncWsTitle();
      void recomputeAndRender(tab, { refreshSnapshot: false });
    };
    toolbar.appendChild(wsSel);

    // 高亮粒度下拉（5 档，切换绝不改变差异数与色带）
    const hlSel = doc.createElement("select");
    hlSel.className = "cmp-select cmp-hl-select";
    hlSel.dataset.cmpHl = "1";
    hlSel.setAttribute("aria-label", label("高亮粒度", "Highlight granularity"));
    for (const [val, zh, eng] of [
      ["word", "单词高亮", "Words"],
      ["split", "拆分更改", "Split changes"],
      ["char", "字符高亮", "Characters"],
      ["line", "仅整行", "Lines only"],
      ["none", "无高亮", "No highlight"],
    ]) {
      const o = doc.createElement("option");
      o.value = val;
      o.textContent = label(zh, eng);
      if (st.highlightMode === val) o.selected = true;
      hlSel.appendChild(o);
    }
    const syncHlTitle = () => {
      const cur = hlSel.options[hlSel.selectedIndex]?.textContent || "";
      const tip = cur ? `${label("高亮粒度", "Highlight granularity")}: ${cur}` : label("高亮粒度", "Highlight granularity");
      if (hlSel.hasAttribute("data-tip")) hlSel.dataset.tip = tip;
      else hlSel.title = tip;
    };
    syncHlTitle();
    hlSel.onchange = () => {
      st.highlightMode = normalizeHighlightMode(hlSel.value);
      syncHlTitle();
      // 仅重绘视图高亮，绝不重新计算或改变差异数！
      renderUi(tab, st);
    };
    toolbar.appendChild(hlSel);

    const addPill = (text, key, { recompute = false, act, title } = {}) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "cmp-pill" + (st[key] ? " active" : "");
      btn.setAttribute("aria-pressed", st[key] ? "true" : "false");
      btn.textContent = text;
      if (title) btn.title = title;
      if (act) btn.dataset.cmpAct = act;
      btn.onclick = () => {
        st[key] = !st[key];
        if (recompute) void recomputeAndRender(tab, { refreshSnapshot: false });
        else renderUi(tab, st);
      };
      return btn;
    };

    // 主工具栏保留高频「忽略时间」，次要视图项收入「视图 ▾」气泡确保 1366/1440 0 溢出
    toolbar.appendChild(
      addPill(label("忽略时间", "No TS"), "ignoreTimestamps", {
        recompute: true,
        act: "ignore-ts",
        title: en("忽略时间戳"),
      }),
    );

    const moreDet = doc.createElement("details");
    moreDet.className = "more cmp-more-pop";
    const moreSum = doc.createElement("summary");
    moreSum.className = "cmp-btn cmp-more-trigger";
    moreSum.textContent = label("视图 ▾", "View ▾");
    moreSum.title = label("滚动模式、空白标记、换行与更多选项", "Scroll mode, whitespace markers, wrap & more");
    const morePanel = doc.createElement("div");
    morePanel.className = "cmp-more-panel";

    const scrollRow = doc.createElement("div");
    scrollRow.className = "cmp-more-row";
    const scrolling = doc.createElement("div");
    scrolling.className = "cmp-mode-seg";
    for (const [mode, text] of [
      ["linked", label("动态色带", "Hunk ribbons")],
      ["locked", label("锁定滚动", "Locked scroll")],
    ]) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "cmp-pill" + (st.scrollMode === mode ? " active" : "");
      btn.setAttribute("aria-pressed", String(st.scrollMode === mode));
      btn.dataset.cmpScroll = mode;
      btn.textContent = text;
      btn.onclick = () => {
        if (mode === st.scrollMode) return;
        st.scrollMode = mode;
        st.rightTop = st.scrollTop;
        renderUi(tab, st);
      };
      scrolling.appendChild(btn);
    }
    scrollRow.appendChild(scrolling);
    morePanel.appendChild(scrollRow);

    if (getRawPacketText) {
      const modeRow = doc.createElement("div");
      modeRow.className = "cmp-more-row";
      for (const [mVal, mLbl, mTip] of [
        ["display", en("按显示比对"), en("按当前标签页界面可见内容比对")],
        ["raw", en("原始报文比对"), label("保留空行、CR/LF、原始 HEX 与 TX/RX 方向", "Preserve blank lines, CR/LF, raw HEX, and TX/RX direction")],
      ]) {
        const mb = doc.createElement("button");
        mb.type = "button";
        mb.className = "cmp-pill" + (st.compareMode === mVal ? " active" : "");
        mb.setAttribute("aria-pressed", st.compareMode === mVal ? "true" : "false");
        mb.dataset.cmpMode = mVal;
        mb.textContent = mLbl;
        mb.title = mTip;
        mb.onclick = () => {
          if (st.compareMode === mVal) return;
          st.compareMode = mVal;
          void recomputeAndRender(tab, { refreshSnapshot: false });
        };
        modeRow.appendChild(mb);
      }
      morePanel.appendChild(modeRow);
    }

    const optRow = doc.createElement("div");
    optRow.className = "cmp-more-row";
    optRow.appendChild(
      addPill(label("·⇥ 显示空白", "·⇥ Show WS"), "showWhitespace", {
        act: "show-ws",
        title: label("显示空格(·)与制表符(⇥)标记（复制仍保留原文）", "Show space (·) & tab (⇥) markers (copy keeps raw text)"),
      }),
    );
    optRow.appendChild(addPill(en("换行"), "wrap", { recompute: false, act: "wrap" }));
    optRow.appendChild(addPill(en("隐藏时间戳"), "hideTimestamps", { recompute: true, act: "hide-ts" }));
    optRow.appendChild(addPill(en("忽略大小写"), "ignoreCase", { recompute: true, act: "ignore-case" }));
    optRow.appendChild(
      addPill(label("淡化注释与空行", "Dim comments & blanks"), "muteComments", {
        recompute: false,
        act: "mute-comments",
      }),
    );
    const hasCollapsible =
      (diff.hunkCount || 0) > 0 && diff.blocks.some((b) => b.type === "context" && (b.rows?.length || 0) >= 4);
    if (hasCollapsible) {
      const foldBtn = doc.createElement("button");
      foldBtn.type = "button";
      foldBtn.className = "cmp-pill" + (st.expandAll ? " active" : "");
      foldBtn.textContent = st.expandAll ? en("折叠上下文") : en("展开全部");
      foldBtn.dataset.cmpAct = "fold-toggle";
      foldBtn.onclick = () => {
        st.expandAll = !st.expandAll;
        if (!st.expandAll) st.expanded.clear();
        renderUi(tab, st);
      };
      optRow.appendChild(foldBtn);
    }
    morePanel.appendChild(optRow);

    const metaRow = doc.createElement("div");
    metaRow.className = "cmp-more-meta";
    metaRow.textContent = `${en("只读快照")} · ${fmtSnapClock(snap.capturedAt)} · F7 / Shift+F7`;
    morePanel.appendChild(metaRow);

    moreDet.append(moreSum, morePanel);
    moreDet.addEventListener("toggle", () => {
      if (!moreDet.open) return;
      positionViewportOverlay(morePanel, moreSum, { preferredAlign: "end", gap: 4, margin: 8 });
    });
    toolbar.appendChild(moreDet);

    const spacer = doc.createElement("span");
    spacer.className = "grow";
    toolbar.appendChild(spacer);

    // 统计
    const statsEl = doc.createElement("div");
    statsEl.className = "cmp-stats";
    if (diff.identical && !diff.truncated) {
      const eq = doc.createElement("span");
      eq.className = "cmp-stat-eq";
      eq.textContent = label("一致", "Same");
      eq.title = en("两侧内容完全一致");
      statsEl.appendChild(eq);
    } else if (diff.truncated) {
      const tr = doc.createElement("span");
      tr.className = "cmp-stat-trunc";
      tr.textContent = label("仅比前缀(截断)", "Prefix only") + (diff.byteTruncated ? " · 1 MiB" : "") + (diff.hunkCount ? " · " + diff.hunkCount : "");
      tr.title = label("仅比较了前缀行，后续内容未完整比对，非完全一致", "Truncated: only prefix compared; result incomplete");
      statsEl.appendChild(tr);
    } else {
      const mkStat = (cls, txt) => {
        const s = doc.createElement("span");
        s.className = cls;
        s.textContent = txt;
        return s;
      };
      statsEl.appendChild(mkStat("cmp-stat-add", `+${diff.added}`));
      statsEl.appendChild(mkStat("cmp-stat-del", `−${diff.deleted}`));
      statsEl.appendChild(mkStat("cmp-stat-mod", `~${diff.modified}`));
    }
    toolbar.appendChild(statsEl);

    // 连续变更段导航（F7 / Shift+F7）
    const navEl = doc.createElement("div");
    navEl.className = "cmp-nav";
    const posEl = doc.createElement("span");
    posEl.className = "cmp-hunk-pos";
    posEl.textContent = diff.hunkCount > 0 ? `${st.activeHunk + 1} / ${diff.hunkCount}` : "0 / 0";

    const prevBtn = doc.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "cmp-btn cmp-icon-btn";
    prevBtn.textContent = "↑";
    prevBtn.title = `${en("上一处差异")} (Shift+F7)`;
    prevBtn.disabled = !st.hunks.length;
    prevBtn.dataset.cmpAct = "prev";
    prevBtn.onclick = () => navigateHunk(-1);

    const nextBtn = doc.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "cmp-btn cmp-icon-btn";
    nextBtn.textContent = "↓";
    nextBtn.title = `${en("下一处差异")} (F7)`;
    nextBtn.disabled = !st.hunks.length;
    nextBtn.dataset.cmpAct = "next";
    nextBtn.onclick = () => navigateHunk(1);

    navEl.append(posEl, prevBtn, nextBtn);
    toolbar.appendChild(navEl);
    root.appendChild(toolbar);

    // ── 双栏标题 ──
    const cols = doc.createElement("div");
    cols.className = "cmp-cols";

    const mkColHead = (title, sub, lines, text, alive, sideCls) => {
      const col = doc.createElement("div");
      col.className = `cmp-col-head ${sideCls}`;
      const main = doc.createElement("div");
      main.className = "cmp-col-title";
      const strong = doc.createElement("span");
      strong.className = "cmp-col-name";
      strong.textContent = title;
      main.appendChild(strong);
      if (sub) {
        const subEl = doc.createElement("span");
        subEl.className = "cmp-col-sub";
        subEl.textContent = sub;
        main.appendChild(subEl);
      }
      if (!alive) {
        const snapTag = doc.createElement("span");
        snapTag.className = "cmp-col-sub";
        snapTag.textContent = `(${en("快照")})`;
        main.appendChild(snapTag);
      }
      col.appendChild(main);

      const meta = doc.createElement("div");
      meta.className = "cmp-col-meta";
      const lnCount = doc.createElement("span");
      lnCount.textContent = `${lines} ${en("行")}`;
      meta.appendChild(lnCount);

      const copyBtn = doc.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "cmp-mini-btn";
      copyBtn.textContent = en("复制");
      copyBtn.onclick = () => copySide(text, copyBtn);
      meta.appendChild(copyBtn);

      col.appendChild(meta);
      return col;
    };

    const leftCopy = st.displayLeftText ?? snap.leftText;
    const rightCopy = st.displayRightText ?? snap.rightText;
    cols.appendChild(mkColHead(snap.leftLabel, snap.leftSub, diff.leftLines, leftCopy, snap.leftAlive, "cmp-side-l"));
    if (linked) {
      const gutterHead = doc.createElement("div");
      gutterHead.className = "cmp-col-gutter";
      cols.appendChild(gutterHead);
    }
    cols.appendChild(mkColHead(snap.rightLabel, snap.rightSub, diff.rightLines, rightCopy, snap.rightAlive, "cmp-side-r"));
    root.appendChild(cols);

    // ── 主体区：并排差异视图 + 右侧差异密度标尺 ──
    const body = doc.createElement("div");
    body.className = "cmp-body";

    const scrollEl = doc.createElement("div");
    scrollEl.className = "cmp-scroll" + (st.wrap ? " cmp-wrap" : "");
    const content = doc.createElement("div");
    content.className = "cmp-content";

    let other = null;
    let rightContent = null;
    let split = null;
    let svg = null;
    if (linked) {
      split = doc.createElement("div");
      split.className = "cmp-split";
      scrollEl.classList.add("cmp-left");
      other = doc.createElement("div");
      other.className = "cmp-scroll cmp-right" + (st.wrap ? " cmp-wrap" : "");
      rightContent = doc.createElement("div");
      rightContent.className = "cmp-content";
      svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "cmp-links");
      svg.setAttribute("aria-hidden", "true");
      other.appendChild(rightContent);
      split.append(scrollEl, svg, other);
    }

    const focusChange = (ci) => {
      st.focusedChangeIdx = ci;
      st.activeHunk = ci;
      const counter = hostEl.querySelector(".cmp-hunk-pos");
      if (counter && diff.hunkCount > 0) counter.textContent = `${ci + 1} / ${diff.hunkCount}`;
      root.querySelectorAll(".cmp-row-focus").forEach((el) => el.classList.remove("cmp-row-focus"));
      root.querySelectorAll(`.cmp-row[data-change-index="${ci}"]`).forEach((el) => el.classList.add("cmp-row-focus"));
      connectors?.schedule();
    };

    const mkSideCell = (side, no, segments, fallbackText, cellCls, wsOnly) => {
      const cell = doc.createElement("div");
      cell.className = `cmp-cell ${side === "left" ? "cmp-side-l" : "cmp-side-r"}${cellCls ? " " + cellCls : ""}`;
      const ln = doc.createElement("span");
      ln.className = "cmp-ln";
      ln.textContent = no != null ? String(no) : "";
      const code = doc.createElement("span");
      code.className = "cmp-code";
      renderDiffLineContent(code, segments, fallbackText, doc, {
        showWhitespace: st.showWhitespace,
        highlightClass: "cmp-word",
        wsOnly,
      });
      // 两侧行号贴近中缝：左侧行号在左正文右缘，右侧行号在右正文左缘！
      if (side === "left") cell.append(code, ln);
      else cell.append(ln, code);
      return cell;
    };

    if (diff.leftLines === 0 && diff.rightLines === 0) {
      const empty = doc.createElement("div");
      empty.className = "cmp-empty";
      empty.textContent = en("两侧标签页暂无文本内容，收到数据后点击「刷新」即可对比");
      content.appendChild(empty);
      rightContent?.appendChild(empty.cloneNode(true));
    } else {
      if (diff.identical && !diff.truncated) {
        const banner = doc.createElement("div");
        banner.className = "cmp-identical-banner";
        banner.textContent = en("两侧内容完全一致");
        content.appendChild(banner);
        rightContent?.appendChild(banner.cloneNode(true));
      }

      if (linked) {
        // ── 动态色带模式：两侧严格保留自然行距，绝不插大段空白占位行！纯增删收束为对侧行间细线 ──
        const leftFrag = doc.createDocumentFragment();
        const rightFrag = doc.createDocumentFragment();
        const emittedLeftHairline = new Set();
        const emittedRightHairline = new Set();

        const appendSideRow = (frag, side, item, displayIndex, segments, cellCls) => {
          const r = item.row;
          const rowEl = doc.createElement("div");
          rowEl.className =
            "cmp-row" +
            (r.kind === "mod" ? " cmp-row-mod" : r.kind === "del" ? " cmp-row-del" : r.kind === "add" ? " cmp-row-add" : "") +
            (r.wsOnly ? " cmp-ws-only" : "") +
            (st.focusedChangeIdx != null && item.changeIndex === st.focusedChangeIdx ? " cmp-row-focus" : "");
          rowEl.dataset.blockIndex = String(item.blockIndex);
          rowEl.dataset.displayIndex = String(displayIndex);
          if (item.changeIndex != null) {
            rowEl.dataset.changeIndex = String(item.changeIndex);
            rowEl.dataset.hunkIndex = String(item.changeIndex);
          }
          if (r.kind !== "equal") rowEl.dataset.changed = "1";
          if (muted.has(r)) rowEl.classList.add("cmp-muted");
          const no = side === "left" ? r.leftNo : r.rightNo;
          const text = side === "left" ? r.leftText : r.rightText;
          rowEl.appendChild(mkSideCell(side, no, segments, text, cellCls, Boolean(r.wsOnly)));
          rowEl.onclick = () => {
            if (item.changeIndex != null) focusChange(item.changeIndex);
            else {
              st.focusedDisplayIdx = displayIndex;
              root.querySelectorAll(".cmp-row-focus").forEach((el) => el.classList.remove("cmp-row-focus"));
              rowEl.classList.add("cmp-row-focus");
            }
          };
          frag.appendChild(rowEl);
        };

        displayRows.forEach((item, displayIndex) => {
          if (item.kind === "hunk-header") return; // 动态色带模式下由连续变更段色带直接标识变更边界
          if (item.kind === "gap") {
            const mkGap = () => {
              const gap = doc.createElement("div");
              gap.className = "cmp-gap";
              gap.dataset.blockIndex = String(item.blockIndex);
              const btn = doc.createElement("button");
              btn.type = "button";
              btn.textContent = `▾ ${en("展开未改动行")} (${item.count})`;
              btn.onclick = () => {
                st.expanded.add(item.blockIndex);
                renderUi(tab, st);
              };
              gap.appendChild(btn);
              return gap;
            };
            leftFrag.appendChild(mkGap());
            rightFrag.appendChild(mkGap());
            return;
          }

          const r = item.row;
          const ci = item.changeIndex;
          const ch = ci != null ? diff.changes?.[ci] : null;
          if (r.kind === "equal") {
            if (r.leftNo != null) appendSideRow(leftFrag, "left", item, displayIndex, null, "");
            if (r.rightNo != null) appendSideRow(rightFrag, "right", item, displayIndex, null, "");
            return;
          }
          if (r.kind === "mod") {
            const [lSegs, rSegs] = computeRowSegments(r, st);
            appendSideRow(leftFrag, "left", item, displayIndex, lSegs, "cmp-mod-left");
            appendSideRow(rightFrag, "right", item, displayIndex, rSegs, "cmp-mod-right");
            return;
          }
          if (r.kind === "del") {
            appendSideRow(leftFrag, "left", item, displayIndex, null, "cmp-del");
            if (ch && ch.kind === "delete" && !emittedRightHairline.has(ci)) {
              emittedRightHairline.add(ci);
              const hl = doc.createElement("div");
              hl.className = "cmp-hairline del";
              hl.dataset.changeIndex = String(ci);
              rightFrag.appendChild(hl);
            }
            return;
          }
          if (r.kind === "add") {
            if (ch && ch.kind === "insert" && !emittedLeftHairline.has(ci)) {
              emittedLeftHairline.add(ci);
              const hl = doc.createElement("div");
              hl.className = "cmp-hairline add";
              hl.dataset.changeIndex = String(ci);
              leftFrag.appendChild(hl);
            }
            appendSideRow(rightFrag, "right", item, displayIndex, null, "cmp-add");
          }
        });

        content.appendChild(leftFrag);
        rightContent.appendChild(rightFrag);
      } else {
        // ── 锁定滚动模式：传统逐行对齐视图，同样保留中缝行号、连续变更段计数与 5 档高亮粒度 ──
        const frag = doc.createDocumentFragment();
        displayRows.forEach((item, displayIndex) => {
          if (item.kind === "hunk-header") {
            const head = doc.createElement("div");
            head.className = "cmp-hunk-head" + (item.hunkIndex === st.activeHunk ? " cmp-hunk-active" : "");
            head.dataset.blockIndex = String(item.blockIndex);
            head.dataset.hunkIndex = String(item.hunkIndex);
            head.dataset.displayIndex = String(displayIndex);
            const tag = doc.createElement("span");
            tag.className = "cmp-hunk-tag";
            tag.textContent = item.header;
            const idxLabel = doc.createElement("span");
            idxLabel.className = "cmp-hunk-idx";
            idxLabel.textContent = `#${item.hunkIndex + 1}`;
            head.append(tag, idxLabel);
            head.onclick = () => {
              st.activeHunk = item.hunkIndex;
              scrollToHunk(st, item.hunkIndex);
            };
            frag.appendChild(head);
            return;
          }
          if (item.kind === "gap") {
            const gap = doc.createElement("div");
            gap.className = "cmp-gap";
            gap.dataset.blockIndex = String(item.blockIndex);
            const btn = doc.createElement("button");
            btn.type = "button";
            btn.textContent = `▾ ${en("展开未改动行")} (${item.count})`;
            btn.onclick = () => {
              const prevTop = scrollEl.scrollTop;
              st.expanded.add(item.blockIndex);
              renderUi(tab, st);
              const nextScroll = hostEl.querySelector(".cmp-scroll");
              if (nextScroll) nextScroll.scrollTop = prevTop;
            };
            gap.appendChild(btn);
            frag.appendChild(gap);
            return;
          }

          const r = item.row;
          const rowEl = doc.createElement("div");
          rowEl.className =
            "cmp-row" +
            (r.kind === "mod" ? " cmp-row-mod" : r.kind === "del" ? " cmp-row-del" : r.kind === "add" ? " cmp-row-add" : "") +
            (r.wsOnly ? " cmp-ws-only" : "") +
            (st.focusedDisplayIdx === displayIndex ? " cmp-row-focus" : "");
          rowEl.dataset.blockIndex = String(item.blockIndex);
          rowEl.dataset.displayIndex = String(displayIndex);
          if (item.changeIndex != null) {
            rowEl.dataset.changeIndex = String(item.changeIndex);
            rowEl.dataset.hunkIndex = String(item.changeIndex);
          }
          if (r.kind !== "equal") rowEl.dataset.changed = "1";
          if (muted.has(r)) rowEl.classList.add("cmp-muted");
          const [lSegs, rSegs] = computeRowSegments(r, st);

          const leftCell = mkSideCell(
            "left",
            r.leftNo,
            lSegs,
            r.leftText,
            r.kind === "del" ? "cmp-del" : r.kind === "mod" ? "cmp-mod-left" : r.kind === "add" ? "cmp-empty-cell" : "",
            Boolean(r.wsOnly),
          );
          const rightCell = mkSideCell(
            "right",
            r.rightNo,
            rSegs,
            r.rightText,
            r.kind === "add" ? "cmp-add" : r.kind === "mod" ? "cmp-mod-right" : r.kind === "del" ? "cmp-empty-cell" : "",
            Boolean(r.wsOnly),
          );
          rowEl.append(leftCell, rightCell);
          rowEl.onclick = () => {
            st.focusedDisplayIdx = displayIndex;
            if (item.changeIndex != null) {
              st.focusedChangeIdx = item.changeIndex;
              st.activeHunk = item.changeIndex;
              const counter = hostEl.querySelector(".cmp-hunk-pos");
              if (counter) counter.textContent = `${item.changeIndex + 1} / ${diff.hunkCount}`;
            }
            root.querySelectorAll(".cmp-row-focus").forEach((el) => el.classList.remove("cmp-row-focus"));
            rowEl.classList.add("cmp-row-focus");
          };
          frag.appendChild(rowEl);
        });
        content.appendChild(frag);
      }

      if (diff.truncated) {
        const trunc = doc.createElement("div");
        trunc.className = "cmp-truncated";
        const rL = diff.renderedLeftCount ?? diff.leftLines;
        const rR = diff.renderedRightCount ?? diff.rightLines;
        trunc.textContent = `${en("差异行数过多，已截断显示")} (${rL}/${diff.leftLines}, ${rR}/${diff.rightLines})`;
        content.appendChild(trunc);
        rightContent?.appendChild(trunc.cloneNode(true));
      }
    }

    scrollEl.appendChild(content);
    body.appendChild(linked ? split : scrollEl);

    // 右侧差异密度标尺（CLion Overview Ruler）
    const ruler = doc.createElement("div");
    ruler.className = "cmp-ruler";
    ruler.setAttribute("aria-label", en("差异概览标尺（点击跳转）"));

    const viewportThumb = doc.createElement("div");
    viewportThumb.className = "cmp-ruler-thumb";
    ruler.appendChild(viewportThumb);

    const totalDisp = Math.max(1, displayRows.length);
    let runStart = -1;
    let runKind = "";
    const flushRun = (endIdx) => {
      if (runStart < 0) return;
      const mark = doc.createElement("span");
      mark.className = `cmp-ruler-mark ${runKind}`;
      const topPct = (runStart / totalDisp) * 100;
      const heightPct = Math.max(0.8, ((endIdx - runStart) / totalDisp) * 100);
      mark.style.top = `${topPct.toFixed(2)}%`;
      mark.style.height = `${heightPct.toFixed(2)}%`;
      ruler.appendChild(mark);
      runStart = -1;
      runKind = "";
    };
    displayRows.forEach((item, idx) => {
      const k = item.kind === "code" && item.row.kind !== "equal" ? item.row.kind : "";
      if (k !== runKind) {
        flushRun(idx);
        if (k) {
          runStart = idx;
          runKind = k;
        }
      }
    });
    flushRun(displayRows.length);

    const syncThumb = () => {
      st.scrollTop = scrollEl.scrollTop;
      const sh = scrollEl.scrollHeight || 1;
      const ch = scrollEl.clientHeight || 1;
      if (sh <= ch) {
        viewportThumb.style.display = "none";
        return;
      }
      viewportThumb.style.display = "block";
      viewportThumb.style.top = `${(scrollEl.scrollTop / sh) * 100}%`;
      viewportThumb.style.height = `${Math.max(5, (ch / sh) * 100)}%`;
    };
    scrollEl.addEventListener("scroll", syncThumb, { passive: true });
    ruler.onclick = (e) => {
      const rect = ruler.getBoundingClientRect();
      if (!rect.height) return;
      const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      scrollEl.scrollTop = Math.max(0, ratio * scrollEl.scrollHeight - scrollEl.clientHeight * 0.35);
      if (linked) connectors?.syncFromScroll("left");
      syncThumb();
    };

    body.appendChild(ruler);
    root.appendChild(body);
    hostEl.appendChild(root);

    if (st.scrollTop > 0 && !linked) scrollEl.scrollTop = st.scrollTop;
    if (linked) {
      connectors = connectHunkRibbons({
        split,
        leftScroller: scrollEl,
        rightScroller: other,
        leftContent: content,
        rightContent,
        svg,
        diff,
        state: st,
        onSelectChange: (ci) => focusChange(ci),
      });
    }
    bindColumnDivider(
      root,
      cols,
      linked ? split : content,
      st,
      en("对比列宽"),
      () => {
        syncThumb();
        connectors?.rebuild();
      },
      linked,
    );
    requestAnimationFrame(syncThumb);
  }

  const onKeyDown = (e) => {
    if (!hostEl || hostEl.hidden || !activeTab || e.defaultPrevented || !hostEl.getClientRects().length ||
        hostEl.closest("[hidden], [inert]") || doc.querySelector("dialog[open]")) return;
    if (e.key === "Escape") {
      const openPop = hostEl.querySelector(".cmp-more-pop[open]");
      if (openPop) {
        e.preventDefault();
        openPop.open = false;
        return;
      }
    }
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "F7" || e.key === "F8") {
      e.preventDefault();
      navigateHunk(e.shiftKey ? -1 : 1);
    }
  };
  const onPointerDown = (e) => {
    if (!hostEl || hostEl.hidden) return;
    const openPop = hostEl.querySelector(".cmp-more-pop[open]");
    if (openPop && !openPop.contains(e.target)) openPop.open = false;
  };
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("pointerdown", onPointerDown);

  return {
    async renderTab(tab, opts) {
      await recomputeAndRender(tab, opts);
    },
    markSourceUpdated,
    removeTab(key) {
      states.delete(key);
      if (activeTab?.key === key) {
        activeTab = null;
        connectors?.destroy();
        connectors = null;
      }
    },
    navigateHunk,
    destroy() {
      connectors?.destroy();
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("pointerdown", onPointerDown);
      states.clear();
    },
  };
}
