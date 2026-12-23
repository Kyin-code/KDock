/**
 * 主传输页只读并排文本对比视图（CLion / DSH-agent-compare 风格，贴合 KDock 视觉体系）：
 * - 仅用于对比主传输页里带序号的主连接（主连接#1、主连接#2 …），纯只读、不支持编辑；
 * - 优先调用 Rust `compare_texts`（`similar` 引擎），在无后端的预览/测试环境自动回退到纯 JS 引擎；
 * - 支持行级 + 词级行内高亮、上下文折叠/展开、F7 / Shift+F7 差异跳转、右侧差异密度标尺、
 *   软换行、忽略时间戳 / 忽略空白 / 忽略大小写、左右交换、手动刷新快照。
 */

const MAX_ROWS = 12_000;
const MAX_WORD_LINE_CHARS = 4_096;
const MAX_LCS_CELLS = 1_500_000;

function splitLines(text) {
  if (!text) return [];
  let s = String(text);
  if (s.endsWith("\n")) s = s.slice(0, -1);
  if (s.endsWith("\r")) s = s.slice(0, -1);
  if (s === "" && text === "\n") return [""];
  return s.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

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
 * Supports `[HH:MM:SS.mmm RX]`, `[HH:MM:SS.mmm] [RX]`, `[HH:MM:SS.mmm] RX`, `[HH:MM:SS.mmm]`,
 * and bare `HH:MM:SS.mmm `.
 */
export function parseTimestampAndDirection(line) {
  const s = String(line || "");
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close > 1) {
      const inner = s.slice(1, close).trim();
      if (looksLikeTimestamp(inner)) {
        // Consume only the protocol separator. All remaining whitespace belongs to the payload.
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
  return splitLines(text).map((line) => stripTimestampKeepDirection(line)).join("\n");
}

function normalizeLine(line, opts) {
  let s = opts.ignoreTimestamps ? stripTimestampKeepDirection(line) : line;
  if (opts.ignoreWhitespace) s = s.trim().replace(/\s+/g, " ");
  if (opts.ignoreCase) s = s.toLowerCase();
  return s;
}

function tokenizeWords(s) {
  const out = [];
  let start = 0;
  let prevKind = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const kind = /\s/.test(ch) ? 1 : /[\p{L}\p{N}_]/u.test(ch) ? 2 : 3;
    if (prevKind && (prevKind !== kind || kind === 3)) {
      out.push(s.slice(start, i));
      start = i;
    }
    prevKind = kind;
  }
  if (start < s.length) out.push(s.slice(start));
  return out;
}

function pushSegment(target, text, changed) {
  if (!text) return;
  const last = target[target.length - 1];
  if (last && last.changed === changed) {
    last.text += text;
    return;
  }
  target.push({ text, changed });
}

/** 通用序列比对（带前后缀裁剪 + LCS，超大输入降级为整段替换，保证交互零卡顿）。 */
function diffSequenceOps(a, b) {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops = [];
  if (prefix > 0) {
    ops.push({ tag: "equal", oldStart: 0, oldEnd: prefix, newStart: 0, newEnd: prefix });
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const m = aMid.length;
  const n = bMid.length;

  if (m === 0 && n > 0) {
    ops.push({ tag: "insert", oldStart: prefix, oldEnd: prefix, newStart: prefix, newEnd: prefix + n });
  } else if (n === 0 && m > 0) {
    ops.push({ tag: "delete", oldStart: prefix, oldEnd: prefix + m, newStart: prefix, newEnd: prefix });
  } else if (m > 0 && n > 0) {
    if (m * n > MAX_LCS_CELLS) {
      ops.push({
        tag: "replace",
        oldStart: prefix,
        oldEnd: prefix + m,
        newStart: prefix,
        newEnd: prefix + n,
      });
    } else {
      const cols = n + 1;
      const dp = new Uint32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i--) {
        const rowOff = i * cols;
        const nextOff = (i + 1) * cols;
        const ai = aMid[i];
        for (let j = n - 1; j >= 0; j--) {
          if (ai === bMid[j]) {
            dp[rowOff + j] = dp[nextOff + j + 1] + 1;
          } else {
            const down = dp[nextOff + j];
            const right = dp[rowOff + j + 1];
            dp[rowOff + j] = down >= right ? down : right;
          }
        }
      }

      const raw = [];
      let i = 0;
      let j = 0;
      while (i < m || j < n) {
        if (i < m && j < n && aMid[i] === bMid[j]) {
          raw.push({ kind: "eq", oi: prefix + i, ni: prefix + j });
          i++;
          j++;
        } else if (i < m && (j === n || dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) {
          raw.push({ kind: "del", oi: prefix + i, ni: prefix + j });
          i++;
        } else {
          raw.push({ kind: "add", oi: prefix + i, ni: prefix + j });
          j++;
        }
      }

      let idx = 0;
      while (idx < raw.length) {
        if (raw[idx].kind === "eq") {
          const os = raw[idx].oi;
          const ns = raw[idx].ni;
          let len = 0;
          while (idx < raw.length && raw[idx].kind === "eq") {
            len++;
            idx++;
          }
          ops.push({ tag: "equal", oldStart: os, oldEnd: os + len, newStart: ns, newEnd: ns + len });
        } else {
          const os = raw[idx].oi;
          const ns = raw[idx].ni;
          let delCount = 0;
          let addCount = 0;
          while (idx < raw.length && raw[idx].kind !== "eq") {
            if (raw[idx].kind === "del") delCount++;
            else addCount++;
            idx++;
          }
          const tag = delCount > 0 && addCount > 0 ? "replace" : delCount > 0 ? "delete" : "insert";
          ops.push({
            tag,
            oldStart: os,
            oldEnd: os + delCount,
            newStart: ns,
            newEnd: ns + addCount,
          });
        }
      }
    }
  }

  if (suffix > 0) {
    ops.push({
      tag: "equal",
      oldStart: a.length - suffix,
      oldEnd: a.length,
      newStart: b.length - suffix,
      newEnd: b.length,
    });
  }
  return ops;
}

function wordSegmentsJs(oldText, newText, opts) {
  if (oldText.length > MAX_WORD_LINE_CHARS || newText.length > MAX_WORD_LINE_CHARS) {
    return [
      [{ text: oldText, changed: true }],
      [{ text: newText, changed: true }],
    ];
  }
  const left = [];
  const right = [];
  let oldBody = oldText;
  let newBody = newText;
  if (opts.ignoreTimestamps) {
    const o = parseTimestampAndDirection(oldText);
    const n = parseTimestampAndDirection(newText);
    pushSegment(left, o.timePrefix, false);
    pushSegment(right, n.timePrefix, false);
    oldBody = o.dirWrap + o.rest;
    newBody = n.dirWrap + n.rest;
  }
  const oldToks = tokenizeWords(oldBody);
  const newToks = tokenizeWords(newBody);
  const normTok = (t) => {
    let v = opts.ignoreWhitespace && /^\s+$/.test(t) ? " " : t;
    if (opts.ignoreCase) v = v.toLowerCase();
    return v;
  };
  const ops = diffSequenceOps(oldToks.map(normTok), newToks.map(normTok));
  for (const op of ops) {
    if (op.tag === "equal") {
      for (let k = 0; k < op.oldEnd - op.oldStart; k++) {
        pushSegment(left, oldToks[op.oldStart + k], false);
        pushSegment(right, newToks[op.newStart + k], false);
      }
    } else {
      for (let i = op.oldStart; i < op.oldEnd; i++) {
        const ws = opts.ignoreWhitespace && /^\s+$/.test(oldToks[i]);
        pushSegment(left, oldToks[i], !ws);
      }
      for (let j = op.newStart; j < op.newEnd; j++) {
        const ws = opts.ignoreWhitespace && /^\s+$/.test(newToks[j]);
        pushSegment(right, newToks[j], !ws);
      }
    }
  }
  if (!left.length && oldText) left.push({ text: oldText, changed: true });
  if (!right.length && newText) right.push({ text: newText, changed: true });
  return [left, right];
}

function groupOps(ops, contextLines) {
  const n = Math.max(0, contextLines);
  const groups = [];
  let cur = [];
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (op.tag === "equal") {
      const len = op.oldEnd - op.oldStart;
      if (!cur.length) {
        // 仅当后面还有非 equal 块时才保留尾部的 n 行上下文
        const hasNextChange = idx + 1 < ops.length;
        if (hasNextChange && len > 0) {
          const keep = Math.min(len, n);
          if (keep > 0) {
            cur.push({
              tag: "equal",
              oldStart: op.oldEnd - keep,
              oldEnd: op.oldEnd,
              newStart: op.newEnd - keep,
              newEnd: op.newEnd,
            });
          }
        }
      } else {
        const hasNextChange = idx + 1 < ops.length;
        if (!hasNextChange || len > n * 2) {
          const tailKeep = Math.min(len, n);
          if (tailKeep > 0) {
            cur.push({
              tag: "equal",
              oldStart: op.oldStart,
              oldEnd: op.oldStart + tailKeep,
              newStart: op.newStart,
              newEnd: op.newStart + tailKeep,
            });
          }
          groups.push(cur);
          cur = [];
          if (hasNextChange && n > 0) {
            cur.push({
              tag: "equal",
              oldStart: op.oldEnd - n,
              oldEnd: op.oldEnd,
              newStart: op.newEnd - n,
              newEnd: op.newEnd,
            });
          }
        } else {
          cur.push(op);
        }
      }
    } else {
      cur.push(op);
    }
  }
  if (cur.length && cur.some((o) => o.tag !== "equal")) {
    groups.push(cur);
  }
  return groups;
}

export function computeTextDiffJs(left, right, options = {}) {
  const opts = {
    ignoreCase: !!options.ignoreCase,
    ignoreWhitespace: !!options.ignoreWhitespace,
    ignoreTimestamps: !!options.ignoreTimestamps,
    contextLines: Number.isFinite(options.contextLines) ? Math.max(0, Math.min(20, options.contextLines)) : 3,
  };
  const leftOrig = splitLines(left);
  const rightOrig = splitLines(right);
  const leftKeys = leftOrig.map((l) => normalizeLine(l, opts));
  const rightKeys = rightOrig.map((l) => normalizeLine(l, opts));

  const ops = diffSequenceOps(leftKeys, rightKeys);
  const groups = groupOps(ops, opts.contextLines);

  const makeContext = (oldStart, newStart, count) => {
    const rows = [];
    for (let k = 0; k < count; k++) {
      const oi = oldStart - 1 + k;
      const ni = newStart - 1 + k;
      if (oi >= leftOrig.length || ni >= rightOrig.length) break;
      rows.push({
        kind: "equal",
        leftNo: oi + 1,
        rightNo: ni + 1,
        leftText: leftOrig[oi],
        rightText: rightOrig[ni],
      });
    }
    return { type: "context", oldStart, newStart, count: rows.length, rows };
  };

  const blocks = [];
  let emittedOld = 1;
  let emittedNew = 1;
  let added = 0;
  let deleted = 0;
  let modified = 0;
  let hunkIndex = 0;
  let rowTotal = 0;
  let truncated = false;

  for (const group of groups) {
    const first = group[0];
    const last = group[group.length - 1];
    const oldStart = first.oldStart + 1;
    const newStart = first.newStart + 1;
    const oldLen = Math.max(0, last.oldEnd - first.oldStart);
    const newLen = Math.max(0, last.newEnd - first.newStart);

    if (oldStart > emittedOld && newStart > emittedNew) {
      const count = Math.min(oldStart - emittedOld, newStart - emittedNew);
      if (count > 0) {
        const ctx = makeContext(emittedOld, emittedNew, count);
        rowTotal += ctx.rows.length;
        blocks.push(ctx);
      }
    }

    const rows = [];
    for (const op of group) {
      if (op.tag === "equal") {
        for (let k = 0; k < op.oldEnd - op.oldStart; k++) {
          rows.push({
            kind: "equal",
            leftNo: op.oldStart + k + 1,
            rightNo: op.newStart + k + 1,
            leftText: leftOrig[op.oldStart + k],
            rightText: rightOrig[op.newStart + k],
          });
        }
      } else if (op.tag === "delete") {
        for (let i = op.oldStart; i < op.oldEnd; i++) {
          rows.push({ kind: "del", leftNo: i + 1, rightNo: null, leftText: leftOrig[i], rightText: null });
        }
        deleted += op.oldEnd - op.oldStart;
      } else if (op.tag === "insert") {
        for (let j = op.newStart; j < op.newEnd; j++) {
          rows.push({ kind: "add", leftNo: null, rightNo: j + 1, leftText: null, rightText: rightOrig[j] });
        }
        added += op.newEnd - op.newStart;
      } else {
        const oLen = op.oldEnd - op.oldStart;
        const nLen = op.newEnd - op.newStart;
        const paired = Math.min(oLen, nLen);
        for (let k = 0; k < paired; k++) {
          const oText = leftOrig[op.oldStart + k];
          const nText = rightOrig[op.newStart + k];
          const [leftSegments, rightSegments] = wordSegmentsJs(oText, nText, opts);
          rows.push({
            kind: "mod",
            leftNo: op.oldStart + k + 1,
            rightNo: op.newStart + k + 1,
            leftText: oText,
            rightText: nText,
            leftSegments,
            rightSegments,
          });
        }
        for (let k = paired; k < oLen; k++) {
          rows.push({
            kind: "del",
            leftNo: op.oldStart + k + 1,
            rightNo: null,
            leftText: leftOrig[op.oldStart + k],
            rightText: null,
          });
        }
        for (let k = paired; k < nLen; k++) {
          rows.push({
            kind: "add",
            leftNo: null,
            rightNo: op.newStart + k + 1,
            leftText: null,
            rightText: rightOrig[op.newStart + k],
          });
        }
        modified += paired;
        deleted += oLen - paired;
        added += nLen - paired;
      }
    }

    rowTotal += rows.length;
    blocks.push({
      type: "hunk",
      hunkIndex,
      header: `@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`,
      oldStart,
      oldLines: oldLen,
      newStart,
      newLines: newLen,
      rows,
    });
    hunkIndex++;
    emittedOld = Math.max(emittedOld, last.oldEnd + 1);
    emittedNew = Math.max(emittedNew, last.newEnd + 1);
    if (rowTotal > MAX_ROWS) {
      truncated = true;
      break;
    }
  }

  if (!truncated) {
    if (emittedOld <= leftOrig.length && emittedNew <= rightOrig.length) {
      const count = Math.min(leftOrig.length - emittedOld + 1, rightOrig.length - emittedNew + 1);
      if (count > 0) {
        const ctx = makeContext(emittedOld, emittedNew, count);
        rowTotal += ctx.rows.length;
        blocks.push(ctx);
      }
    } else if (!blocks.length) {
      const count = Math.min(leftOrig.length, rightOrig.length);
      if (count > 0) blocks.push(makeContext(1, 1, count));
    }
  }

  if (rowTotal > MAX_ROWS) truncated = true;

  return {
    blocks,
    added,
    deleted,
    modified,
    hunkCount: hunkIndex,
    leftLines: leftOrig.length,
    rightLines: rightOrig.length,
    identical: hunkIndex === 0,
    truncated,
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
      // 两侧完全一致（无 hunk）或未改动块很短（< 4 行）时直接展开；
      // 有差异块时，相邻 hunk 本身已携带 3 行上下文，整段 context 可直接折叠为一条展开栏。
      if (!hasHunks || expandAll || expandedSet?.has(blockIndex) || count < 4) {
        for (const row of list) {
          rows.push({ kind: "code", row, blockIndex, hunkIndex: null });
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
        rows.push({ kind: "code", row, blockIndex, hunkIndex: block.hunkIndex });
      }
    }
  });
  return rows;
}

// Only mute comments when the remaining code (including indentation) is byte-for-byte equal.
// "a // b" may be integer division. Require a stand-alone comment or a C-style terminator.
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
      if (start < 0 && input.slice(0,i).trim() && !/[;{}]\s*$/.test(input.slice(0,i))) return null;
      if (start < 0) start = i;
      break;
    } else if (ch === "#" && (!i || /\s/.test(input[i - 1]))) {
      if (/^#\s*(?:include|define|pragma|if|ifdef|ifndef|elif|else|endif|undef|error|warning|line|embed)\b|^#[!\[]/.test(input.slice(i))) return null;
      if (start < 0) start = i;
      break;
    } else if (!/\s/.test(ch)) {
      // Code following a block comment is not a pure trailing comment.
      if (start >= 0) return null;
      if (ch === "'" || ch === '"' || ch === "\x60") quote = ch;
    }
  }
  if (start < 0) return null;
  const prefix = input.slice(0,start);
  return prefix.trim() ? prefix : "";
}

// Keep direction changes, literal "(empty)" and non-whitespace HEX data visible.
function mutedPacketDirection(line) {
  if (line == null) return "";
  const match = /^(?:\[(?!(?:TX|RX|SYS)(?: ·)?\])[^\]\r\n]{1,64}\] )?\[(TX|RX|SYS)(?: ·)?\] /.exec(line);
  if (!match) return null;
  const body = line.slice(match[0].length);
  const separator = body.lastIndexOf("  |  ");
  const payload = (separator >= 0 ? body.slice(0,separator) : body).replace(/[␉␊␋␌␍]/g," ");
  if (payload.trim()) {
    const state = {};
    return commentPrefix(payload,state) === "" && !state.block ? match[1] : null;
  }
  if (separator >= 0 && !/^(?:0[9A-D]|20)(?: (?:0[9A-D]|20))*$/i.test(body.slice(separator + 5))) return null;
  return match[1];
}

export function mutedCompareRows(diff, raw = false) {
  const muted = new Set(), left = {}, right = {};
  for (const block of diff.blocks) {
    for (const row of block.rows || []) {
      if (raw) {
        if (row.kind === "equal") continue;
        const a = mutedPacketDirection(row.leftText), b = mutedPacketDirection(row.rightText);
        if (a !== null && b !== null && (!a || !b || a === b)) muted.add(row);
      } else {
        const a = commentPrefix(row.leftText,left), b = commentPrefix(row.rightText,right);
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
  return Math.max(0, scroller.scrollTop + offset - scroller.clientHeight * .32);
}

export function compareHunks(diff, muted) {
  return diff.blocks.filter(b => b.type === "hunk" &&
    b.rows.some(row => row.kind !== "equal" && !muted.has(row))).map(b => b.hunkIndex);
}

// Bound per-row work, falling back to the existing native/word spans on long records.
export function fineCompareSegments(row, opts = {}) {
  const { leftText: a, rightText: b, leftSegments, rightSegments } = row;
  if (row.kind !== "mod" || !a || !b || a.length * b.length > 32768 ||
      a.length + b.length > 1024 || opts.ignoreWhitespace || opts.ignoreTimestamps) {
    return [leftSegments, rightSegments];
  }
  const left = [], right = [], aa = Array.from(a), bb = Array.from(b);
  const keys = parts => opts.ignoreCase ? parts.map(ch => ch.toLowerCase()) : parts;
  for (const op of diffSequenceOps(keys(aa), keys(bb))) {
    pushSegment(left, aa.slice(op.oldStart, op.oldEnd).join(""), op.tag !== "equal");
    pushSegment(right, bb.slice(op.newStart, op.newEnd).join(""), op.tag !== "equal");
  }
  return [left, right];
}

export function compareCurve(width, y1, y2) {
  return 'M0 ' + y1 + ' C' + width * .48 + ' ' + y1 + ' ' + width * .52 + ' ' + y2 + ' ' + width + ' ' + y2;
}

// Index paired rows once. Each scroll only measures visible rows and their partners.
function connectCompareRows(split, left, right, svg, rows, state) {
  const doc = split.ownerDocument;
  const sides = [left, right].map(el => Array.from(el.querySelectorAll(".cmp-row")));
  const pairs = sides[0].map((a, i) => [a, sides[1][i]]);
  let frame = 0, hover = null, previous = null;
  const redraw = () => {
    frame = 0;
    if (!split.isConnected) return;
    const box = svg.getBoundingClientRect();
    if (!box.width || !box.height) return;
    // The endpoints are measured in viewport pixels, including inherited CSS zoom.
    svg.setAttribute("viewBox", "0 0 " + box.width + " " + box.height);
    svg.setAttribute("preserveAspectRatio", "none");
    const visible = new Set(), focus = hover ?? state.focusedDisplayIdx;
    for (const side of sides) {
      let lo = 0, hi = side.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (side[mid].getBoundingClientRect().bottom < box.top) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < side.length && side[i].getBoundingClientRect().top <= box.bottom; i++) visible.add(i);
    }
    for (const el of previous || []) el.classList.remove("cmp-focused");
    previous = null;
    const frag = doc.createDocumentFragment();
    for (const i of visible) {
      const pair = pairs[i], idx = Number(pair[0].dataset.displayIndex);
      const active = idx === focus;
      if (active) {
        previous = pair;
        for (const el of pair) el.classList.add("cmp-focused");
      }
      if (!active && !pair[0].dataset.changed) continue;
      const [y1, y2] = pair.map(el => {
        const rect = el.getBoundingClientRect();
        return Math.round(rect.top + rect.height / 2 - box.top);
      });
      const path = doc.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("class", "cmp-link " + rows[idx].row.kind + (active ? " active" : ""));
      path.setAttribute("d", compareCurve(box.width, y1, y2));
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "currentColor");
      path.setAttribute("stroke-width", active ? "3" : "1.5");
      frag.appendChild(path);
    }
    svg.replaceChildren(frag);
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(redraw); };
  for (const scroller of [left, right]) {
    scroller.addEventListener("scroll", () => {
      if (scroller === right) state.rightTop = right.scrollTop;
      hover = null;
      schedule();
    }, { passive: true });
    scroller.onpointermove = e => {
      const row = e.target.closest(".cmp-row");
      const idx = row ? Number(row.dataset.displayIndex) : null;
      if (hover !== idx) { hover = idx; schedule(); }
    };
    scroller.onpointerleave = () => { hover = null; schedule(); };
    scroller.addEventListener("click", schedule);
  }
  const resize = new ResizeObserver(schedule);
  for (const el of [split, left.firstElementChild, right.firstElementChild]) resize.observe(el);
  schedule();
  return { schedule, destroy() { resize.disconnect(); cancelAnimationFrame(frame); } };
}

function appendSegments(parent, segments, fallbackText, doc) {
  if (Array.isArray(segments) && segments.length) {
    for (const seg of segments) {
      if (seg.changed) {
        const mark = doc.createElement("span");
        mark.className = "cmp-word";
        mark.textContent = seg.text;
        parent.appendChild(mark);
      } else {
        parent.appendChild(doc.createTextNode(seg.text));
      }
    }
  } else {
    parent.textContent = fallbackText ?? "";
  }
}

// Keep header and diff rows on the same ratio across wrap toggles and refreshes.
function bindColumnDivider(root, cols, content, st, label, syncThumb) {
  const header = root.ownerDocument.createElement("div");
  header.className = "cmp-divider";
  const body = header.cloneNode();
  header.tabIndex = 0;
  header.setAttribute("role", "separator");
  header.setAttribute("aria-label", label);
  header.setAttribute("aria-orientation", "vertical");
  header.setAttribute("aria-valuemin", "20");
  header.setAttribute("aria-valuemax", "80");
  cols.firstElementChild.appendChild(header);
  content.appendChild(body);
  function set(ratio) {
    st.leftPercent = Math.min(80, Math.max(20, ratio));
    root.style.setProperty("--cmp-left", st.leftPercent + "%");
    header.setAttribute("aria-valuenow", String(Math.round(st.leftPercent)));
    syncThumb();
  }
  set(st.leftPercent ?? 50);
  header.onkeydown = e => {
    const next = {ArrowLeft: st.leftPercent - 2, ArrowRight: st.leftPercent + 2, Home: 20, End: 80}[e.key];
    if (next == null) return;
    e.preventDefault();
    set(next);
  };
  let drag;
  for (const handle of [header, body]) {
    handle.onpointerdown = e => {
      if (e.button !== 0 || drag) return;
      drag = {id: e.pointerId, x: e.clientX, ratio: st.leftPercent, width: content.getBoundingClientRect().width};
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("dragging");
      e.preventDefault();
    };
    handle.onpointermove = e => {
      if (drag?.id === e.pointerId) set(drag.ratio + 100 * (e.clientX - drag.x) / drag.width);
    };
    handle.onlostpointercapture = handle.onpointerup = handle.onpointercancel = e => {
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
        scrollMode: "locked",
        muteComments: false,
        wrap: true,
        ignoreCase: false,
        ignoreWhitespace: false,
        ignoreTimestamps: false,
        hideTimestamps: false,
        expandAll: false,
        expanded: new Set(),
        activeHunk: 0,
        focusedDisplayIdx: null,
        snapshot: null,
        stale: false,
        diff: null,
        scrollTop: 0,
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

  function hasEmbeddedDirTimestamp(text) {
    return /\[\d{2}:\d{2}:\d{2}[^\]\r\n]{0,48}[ \t](?:RX|TX|SYS)\]/.test(text)
      || /(?:\[[^\]\r\n]{1,64}\](?:[ \t](?:\[(?:RX|TX|SYS)\]|RX|TX|SYS))?|\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)[ \t]{2}/.test(text);
  }

  async function computeDiff(leftText, rightText, st) {
    const args = {
      left: leftText,
      right: rightText,
      ignoreCase: st.ignoreCase,
      ignoreWhitespace: st.ignoreWhitespace,
      ignoreTimestamps: st.ignoreTimestamps || st.hideTimestamps,
      contextLines: 3,
    };
    // When ignoring timestamps on lines carrying direction inside `[ts RX/TX/SYS]`,
    // use the JS engine that splits time & direction fields so TX vs RX is never flattened.
    const needsJsDirSafe = args.ignoreTimestamps && (
      st.compareMode === "raw" ||
      hasEmbeddedDirTimestamp(leftText) ||
      hasEmbeddedDirTimestamp(rightText)
    );
    if (!needsJsDirSafe && typeof invoke === "function") {
      try {
        const res = await invoke("compare_texts", args);
        if (res && Array.isArray(res.blocks)) return res;
      } catch (_) {
        // 无 Tauri 后端（Vite 预览 / 冒烟测试）时平滑回退到内置 JS 比对引擎
      }
    }
    return computeTextDiffJs(leftText, rightText, args);
  }

  async function recomputeAndRender(tab, { refreshSnapshot = false } = {}) {
    activeTab = tab;
    const st = ensureState(tab);
    const seq = ++reqSeq;
    if (refreshSnapshot || !st.snapshot || st.snapshot.leftId !== tab.leftId || st.snapshot.rightId !== tab.rightId) {
      const prev = st.snapshot;
      const next = await captureSnapshot(tab);
      if (seq !== reqSeq || !activeTab || activeTab.key !== tab.key) return;
      // 若某一侧主连接刚被关闭，尽量保留之前快照避免变空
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
    const allowed = st.hunks;
    if (!allowed.length) return;
    const forward = direction > 0;
    const target = st.focusedDisplayIdx === null ? null : forward
      ? allowed.find(i => i > st.activeHunk)
      : allowed.findLast(i => i < st.activeHunk);
    st.activeHunk = target ?? (forward ? allowed[0] : allowed.at(-1));
    scrollToHunk(st, st.activeHunk);
  }

  function scrollToHunk(st, hunkIdx) {
    for (const scrollEl of hostEl.querySelectorAll(".cmp-scroll")) {
      scrollEl.querySelectorAll(".cmp-row-focus, .cmp-hunk-active").forEach(el =>
        el.classList.remove("cmp-row-focus", "cmp-hunk-active"));
      const head = scrollEl.querySelector(`.cmp-hunk-head[data-hunk-index="${hunkIdx}"]`);
      head?.classList.add("cmp-hunk-active");
      const targetRow = scrollEl.querySelector(`.cmp-row[data-hunk-index="${hunkIdx}"][data-changed="1"]:not(.cmp-muted)`) || head;
      if (!targetRow) continue;
      targetRow.classList.add("cmp-row-focus");
      st.focusedDisplayIdx = Number(targetRow.dataset.displayIndex);
      scrollEl.scrollTop = hunkScrollTop(scrollEl, targetRow);
    }
    connectors?.schedule();
    const counter = hostEl.querySelector(".cmp-hunk-pos");
    if (counter && st.diff) {
      counter.textContent = st.diff.hunkCount > 0 ? `${hunkIdx + 1} / ${st.diff.hunkCount}` : "0 / 0";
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

  function renderUi(tab, st) {
    if (!hostEl) return;
    const snap = st.snapshot;
    const diff = st.diff;
    const linkTabs = getLinkTabs();
    const displayRows = buildDisplayRows(diff, st.expanded, st.expandAll);

    connectors?.destroy();
    connectors = null;
    const linked = st.scrollMode === "linked";
    const label = (zh, english) => doc.documentElement?.dataset?.lang === "en" ? english : zh;
    const muted = st.muteComments ? mutedCompareRows(diff, st.compareMode === "raw") : new Set();
    st.hunks = compareHunks(diff, muted);
    if (!st.hunks.includes(st.activeHunk)) st.activeHunk = st.hunks[0] ?? 0;
    hostEl.innerHTML = "";
    const root = doc.createElement("div");
    root.className = "cmp-root";
    root.dataset.scroll = st.scrollMode;
    root.setAttribute("data-readonly", "1");

    // ── 工具栏第一行：来源选择 + 交换 + 刷新 + 统计 + 差异跳转 ──
    const bar1 = doc.createElement("div");
    bar1.className = "cmp-bar";

    const buildSourceSelect = (selectedId, side) => {
      const sel = doc.createElement("select");
      sel.className = "cmp-select";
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

    bar1.appendChild(buildSourceSelect(tab.leftId, "left"));

    const swapBtn = doc.createElement("button");
    swapBtn.type = "button";
    swapBtn.className = "cmp-btn cmp-icon-btn";
    swapBtn.textContent = "⇄";
    swapBtn.title = en("交换左右");
    swapBtn.dataset.cmpAct = "swap";
    swapBtn.onclick = () => {
      const tmp = tab.leftId;
      tab.leftId = tab.rightId;
      tab.rightId = tmp;
      onPairChange?.(tab);
      void recomputeAndRender(tab, { refreshSnapshot: true });
    };
    bar1.appendChild(swapBtn);

    bar1.appendChild(buildSourceSelect(tab.rightId, "right"));

    const refreshBtn = doc.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "cmp-btn" + (st.stale ? " cmp-refresh-dirty" : "");
    refreshBtn.textContent = `↻ ${en("刷新")}`;
    if (st.stale) {
      const dot = doc.createElement("span");
      dot.className = "cmp-dirty-dot";
      dot.setAttribute("aria-hidden", "true");
      refreshBtn.appendChild(dot);
    }
    refreshBtn.title = st.stale
      ? en("源标签页有新数据，点击刷新快照")
      : en("重新读取两侧标签页内容并对比");
    refreshBtn.dataset.cmpAct = "refresh";
    refreshBtn.onclick = () => { void recomputeAndRender(tab, { refreshSnapshot: true }); };
    bar1.appendChild(refreshBtn);

    const roBadge = doc.createElement("span");
    roBadge.className = "cmp-ro-badge";
    roBadge.textContent = `${en("只读快照")} · ${fmtSnapClock(snap.capturedAt)}`;
    roBadge.title = en("仅用于并排文本比对，不支持修改；源有新数据时刷新按钮会亮微标");
    bar1.appendChild(roBadge);

    const spacer = doc.createElement("span");
    spacer.className = "grow";
    bar1.appendChild(spacer);

    // 统计 + 迷你密度比例条
    const statsEl = doc.createElement("div");
    statsEl.className = "cmp-stats";
    if (diff.identical) {
      const eq = doc.createElement("span");
      eq.className = "cmp-stat-eq";
      eq.textContent = en("两侧内容完全一致");
      statsEl.appendChild(eq);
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

      const totalChanges = diff.added + diff.deleted + diff.modified;
      if (totalChanges > 0) {
        const bar = doc.createElement("span");
        bar.className = "cmp-density-mini";
        bar.title = `+${diff.added} / −${diff.deleted} / ~${diff.modified}`;
        const seg = (cls, n) => {
          if (!n) return;
          const i = doc.createElement("i");
          i.className = cls;
          i.style.width = `${Math.max(4, Math.round((n / totalChanges) * 100))}%`;
          bar.appendChild(i);
        };
        seg("add", diff.added);
        seg("mod", diff.modified);
        seg("del", diff.deleted);
        statsEl.appendChild(bar);
      }
    }
    bar1.appendChild(statsEl);

    // 差异块导航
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
    bar1.appendChild(navEl);
    root.appendChild(bar1);

    // ── 工具栏第二行：对比模式（按显示 / 原始报文）+ 对比选项（忽略时间戳/空白/大小写、软换行、展开/折叠上下文） ──
    const bar2 = doc.createElement("div");
    bar2.className = "cmp-opts";

    if (getRawPacketText) {
      const modeSeg = doc.createElement("div");
      modeSeg.className = "cmp-mode-seg";
      for (const [mVal, mLbl, mTip] of [
        ["display", en("按显示比对"), en("按当前标签页界面可见内容比对")],
        ["raw", en("原始报文比对"), en("保留空行、CR/LF、原始 HEX 与 TX/RX 方向，软折行不影响差异数")],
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
        modeSeg.appendChild(mb);
      }
      bar2.appendChild(modeSeg);
    }

    const scrolling = doc.createElement("div");
    scrolling.className = "cmp-mode-seg";
    for (const [mode, text] of [
      ["locked", label("锁定滚动", "Locked scroll")],
      ["linked", label("动态连线", "Linked changes")],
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
        hostEl.querySelector(`[data-cmp-scroll="${mode}"]`)?.focus({ preventScroll: true });
      };
      scrolling.appendChild(btn);
    }
    bar2.appendChild(scrolling);

    const addToggle = (label, key, { recompute = true, act } = {}) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "cmp-pill" + (st[key] ? " active" : "");
      btn.setAttribute("aria-pressed", st[key] ? "true" : "false");
      btn.textContent = label;
      if (act) btn.dataset.cmpAct = act;
      btn.onclick = () => {
        st[key] = !st[key];
        if (recompute) void recomputeAndRender(tab, { refreshSnapshot: false });
        else renderUi(tab, st);
      };
      bar2.appendChild(btn);
    };

    addToggle(label("淡化注释与空行差异", "Dim comments and blank lines"), "muteComments",
      { recompute: false, act: "mute-comments" });
    addToggle(en("隐藏时间戳"), "hideTimestamps", { act: "hide-ts" });
    addToggle(en("忽略时间戳"), "ignoreTimestamps", { act: "ignore-ts" });
    addToggle(en("忽略空白"), "ignoreWhitespace", { act: "ignore-ws" });
    addToggle(en("忽略大小写"), "ignoreCase", { act: "ignore-case" });
    addToggle(en("换行"), "wrap", { recompute: false, act: "wrap" });

    const hasCollapsible = (diff.hunkCount || 0) > 0
      && diff.blocks.some((b) => b.type === "context" && (b.rows?.length || 0) >= 4);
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
      bar2.appendChild(foldBtn);
    }

    const optSpacer = doc.createElement("span");
    optSpacer.className = "grow";
    bar2.appendChild(optSpacer);

    const kbdHint = doc.createElement("span");
    kbdHint.className = "cmp-kbd-hint";
    kbdHint.textContent = `F7 / Shift+F7 ${en("跳转差异")}`;
    bar2.appendChild(kbdHint);
    root.appendChild(bar2);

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
    cols.appendChild(mkColHead(snap.rightLabel, snap.rightSub, diff.rightLines, rightCopy, snap.rightAlive, "cmp-side-r"));
    root.appendChild(cols);

    // ── 主体区：并排差异视图 + 右侧差异密度标尺 ──
    const body = doc.createElement("div");
    body.className = "cmp-body";

    const scrollEl = doc.createElement("div");
    scrollEl.className = "cmp-scroll" + (st.wrap ? " cmp-wrap" : "");

    const content = doc.createElement("div");
    content.className = "cmp-content";
    const rightContent = linked ? content.cloneNode() : null;
    const other = linked ? scrollEl.cloneNode() : null;
    const split = doc.createElement("div");
    let svg;
    if (linked) {
      split.className = "cmp-split";
      scrollEl.classList.add("cmp-left");
      other.classList.add("cmp-right");
      svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "cmp-links");
      svg.setAttribute("aria-hidden", "true");
      other.appendChild(rightContent);
      split.append(scrollEl, svg, other);
    }

    if (diff.leftLines === 0 && diff.rightLines === 0) {
      const empty = doc.createElement("div");
      empty.className = "cmp-empty";
      empty.textContent = en("两侧标签页暂无文本内容，收到数据后点击「刷新」即可对比");
      content.appendChild(empty);
      rightContent?.appendChild(empty.cloneNode(true));
    } else {
      if (diff.identical) {
        const banner = doc.createElement("div");
        banner.className = "cmp-identical-banner";
        banner.textContent = en("两侧内容完全一致");
        content.appendChild(banner);
        rightContent?.appendChild(banner.cloneNode(true));
      }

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
          if (linked) {
            const copy = head.cloneNode(true);
            copy.onclick = head.onclick;
            rightContent.appendChild(copy);
          }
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
          if (linked) {
            const copy = gap.cloneNode(true);
            copy.firstElementChild.onclick = btn.onclick;
            rightContent.appendChild(copy);
          }
          frag.appendChild(gap);
          return;
        }

        const r = item.row;
        const rowEl = doc.createElement("div");
        rowEl.className =
          "cmp-row" +
          (r.kind === "mod" ? " cmp-row-mod" : r.kind === "del" ? " cmp-row-del" : r.kind === "add" ? " cmp-row-add" : "") +
          (st.focusedDisplayIdx === displayIndex ? " cmp-row-focus" : "");
        rowEl.dataset.blockIndex = String(item.blockIndex);
        rowEl.dataset.displayIndex = String(displayIndex);
        if (item.hunkIndex !== null) rowEl.dataset.hunkIndex = String(item.hunkIndex);
        if (r.kind !== "equal") rowEl.dataset.changed = "1";
        if (muted.has(r)) rowEl.classList.add("cmp-muted");
        const [leftSegments, rightSegments] = linked ? [r.leftSegments, r.rightSegments] : fineCompareSegments(r, st);

        // 左栏
        const leftCell = doc.createElement("div");
        leftCell.className =
          "cmp-cell cmp-side-l" +
          (r.kind === "del" ? " cmp-del" : r.kind === "mod" ? " cmp-mod-left" : r.kind === "add" ? " cmp-empty-cell" : "");
        const lno = doc.createElement("span");
        lno.className = "cmp-ln";
        lno.textContent = r.leftNo != null ? String(r.leftNo) : "";
        const lcode = doc.createElement("span");
        lcode.className = "cmp-code";
        appendSegments(lcode, leftSegments, r.leftText, doc);
        leftCell.append(lno, lcode);

        // 右栏
        const rightCell = doc.createElement("div");
        rightCell.className =
          "cmp-cell cmp-side-r" +
          (r.kind === "add" ? " cmp-add" : r.kind === "mod" ? " cmp-mod-right" : r.kind === "del" ? " cmp-empty-cell" : "");
        const rno = doc.createElement("span");
        rno.className = "cmp-ln";
        rno.textContent = r.rightNo != null ? String(r.rightNo) : "";
        const rcode = doc.createElement("span");
        rcode.className = "cmp-code";
        appendSegments(rcode, rightSegments, r.rightText, doc);
        rightCell.append(rno, rcode);

        const partner = linked ? rowEl.cloneNode() : null;
        rowEl.appendChild(leftCell);
        (partner || rowEl).appendChild(rightCell);
        rowEl.onclick = () => {
          st.focusedDisplayIdx = displayIndex;
          if (item.hunkIndex !== null) {
            st.activeHunk = item.hunkIndex;
            const counter = hostEl.querySelector(".cmp-hunk-pos");
            if (counter) counter.textContent = `${item.hunkIndex + 1} / ${diff.hunkCount}`;
          }
          root.querySelectorAll(".cmp-row-focus").forEach((el) => el.classList.remove("cmp-row-focus"));
          rowEl.classList.add("cmp-row-focus");
          partner?.classList.add("cmp-row-focus");
        };
        if (partner) {
          partner.onclick = rowEl.onclick;
          rightContent.appendChild(partner);
        }
        frag.appendChild(rowEl);
      });
      content.appendChild(frag);

      if (diff.truncated) {
        const trunc = doc.createElement("div");
        trunc.className = "cmp-truncated";
        trunc.textContent = en("差异行数过多，已截断显示");
        content.appendChild(trunc);
        rightContent?.appendChild(trunc.cloneNode(true));
      }
    }

    scrollEl.appendChild(content);
    body.appendChild(linked ? split : scrollEl);

    // 右侧差异密度标尺（CLion Overview Ruler）：用 aria-label 而非全高元素 title，避免悬停时提示框跳到屏顶/屏底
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
      if (other) other.scrollTop = Math.max(0, ratio * other.scrollHeight - other.clientHeight * 0.35);
      syncThumb();
    };

    body.appendChild(ruler);
    root.appendChild(body);
    hostEl.appendChild(root);
    if (st.scrollTop > 0) scrollEl.scrollTop = st.scrollTop;
    if (linked) {
      other.scrollTop = st.rightTop || 0;
      connectors = connectCompareRows(split, scrollEl, other, svg, displayRows, st);
    }
    bindColumnDivider(root, cols, linked ? split : content, st, en("对比列宽"), syncThumb);
    requestAnimationFrame(syncThumb);
  }

  const onKeyDown = (e) => {
    if (!hostEl || hostEl.hidden || !activeTab) return;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "F7" || e.key === "F8") {
      e.preventDefault();
      navigateHunk(e.shiftKey ? -1 : 1);
    }
  };
  doc.addEventListener("keydown", onKeyDown);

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
      states.clear();
    },
  };
}
