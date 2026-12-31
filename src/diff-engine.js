/**
 * Shared CLion-grade side-by-side diff engine (lazy-loaded by transfer-compare.js & tools-batch-calc.js).
 *
 * Design pillars:
 * 1. Unified contiguous change-segment model: ANY equal line splits change segments immediately.
 *    Counts, F7/Shift+F7 navigation, Hunk Ribbons, and editable copy/append actions all index
 *    strictly over contiguous change segments (`diff.changes`).
 * 2. Four explicit whitespace rules (`none`, `trim`, `ignore-ws`, `ignore-ws-empty`), completely
 *    decoupled from the five highlight granularities (`word`, `split`, `char`, `line`, `none`):
 *    switching highlight granularity NEVER alters diff counts, change segments, or ribbons.
 * 3. True multi-range inline diff (unchanged middle runs are never painted), plus whitespace-only
 *    line detection and copy-safe CSS pseudo-element `·`/`⇥` markers.
 * 4. Hunk Ribbon SVG Bezier geometry (natural line rhythm without giant blank spacer rows;
 *    pure insertions/deletions taper to an opposite-side inter-line hairline).
 * 5. Bidirectional piecewise-anchor synchronized scrolling: in unequal blocks, the shorter side
 *    pauses at its anchor until the longer side catches up flush, with exact round-trip fidelity.
 */

export const MAX_DIFF_ROWS = 12_000;
export const MAX_DIFF_BYTES = 1024 * 1024;

// Stop before a split surrogate pair; do not encode or split an unbounded input.
const diffEncoder = new TextEncoder();
export function diffPrefix(value, limit = MAX_DIFF_BYTES) {
  const text = String(value ?? "");
  let used = 0, index = 0;
  if (text.length * 3 <= limit) {
    return { text, truncated:false, bytes:diffEncoder.encode(text).length };
  }
  while (index < text.length) {
    const cp = text.codePointAt(index);
    const size = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (used + size > limit) break;
    used += size;
    index += cp > 65535 ? 2 : 1;
  }
  return { text:text.slice(0,index), truncated:index < text.length, bytes:used };
}

function boundedInput(input, preserveExactLines) {
  if (!Array.isArray(input)) {
    const prefix = diffPrefix(input);
    // A newline just before the byte boundary does not imply another empty line.
    const lines = splitDiffLines(prefix.text, { preserveExactLines:preserveExactLines && !prefix.truncated, limit:MAX_DIFF_ROWS + 1 });
    return {lines, clipped:prefix.truncated};
  }
  let remaining = MAX_DIFF_BYTES;
  const lines = [];
  for (let i=0; i<input.length && i<=MAX_DIFF_ROWS; i++) {
    if (i && --remaining < 0) return {lines,clipped:true};
    const part = diffPrefix(String(input[i]),remaining);
    if (part.text || !part.truncated) lines.push(part.text);
    if (part.truncated) return {lines,clipped:true};
    remaining -= part.bytes;
  }
  return {lines,clipped:false};
}
const MAX_INLINE_CHARS = 4_096;
const MAX_LCS_CELLS = 1_500_000;
const MAX_MYERS_D = 1_600;

export const WS_RULES = Object.freeze(["none", "trim", "ignore-ws", "ignore-ws-empty"]);
export const HL_MODES = Object.freeze(["word", "split", "char", "line", "none"]);

export function normalizeWsRule(opts = {}) {
  const raw = String(opts?.wsRule || "").trim();
  if (WS_RULES.includes(raw)) return raw;
  return opts?.ignoreWhitespace ? "ignore-ws" : "none";
}

export function normalizeHighlightMode(raw) {
  const s = String(raw || "").trim();
  return HL_MODES.includes(s) ? s : "word";
}

export function splitDiffLines(text, { preserveExactLines = false, limit } = {}) {
  const s0 = String(text ?? "");
  if (preserveExactLines) {
    if (!s0) return [];
    return s0.split("\n", limit).map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  }
  if (!s0) return [];
  let s = s0;
  if (s.endsWith("\n")) s = s.slice(0, -1);
  if (s.endsWith("\r")) s = s.slice(0, -1);
  if (s === "" && s0 === "\n") return [""];
  return s.split("\n", limit).map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

export function normalizeLineForDiff(line, opts = {}) {
  let s = typeof opts.stripLinePrefix === "function" ? opts.stripLinePrefix(line) : String(line ?? "");
  const wsRule = normalizeWsRule(opts);
  if (wsRule === "trim") s = s.trim();
  else if (wsRule === "ignore-ws" || wsRule === "ignore-ws-empty") s = s.replace(/\s+/g, "");
  if (opts.ignoreCase) s = s.toLowerCase();
  return s;
}

export function isWhitespaceOnlyChange(leftLine, rightLine, opts = {}) {
  const a0 = typeof opts.stripLinePrefix === "function" ? opts.stripLinePrefix(leftLine) : String(leftLine ?? "");
  const b0 = typeof opts.stripLinePrefix === "function" ? opts.stripLinePrefix(rightLine) : String(rightLine ?? "");
  const a = opts.ignoreCase ? a0.toLowerCase() : a0;
  const b = opts.ignoreCase ? b0.toLowerCase() : b0;
  if (a === b) return false;
  return a.replace(/\s+/g, "") === b.replace(/\s+/g, "");
}

function pushSeg(target, text, changed) {
  if (!text) return;
  const last = target[target.length - 1];
  if (last && last.changed === changed) {
    last.text += text;
    return;
  }
  target.push({ text, changed });
}

/**
 * Coalesce raw edit entries into atomic ops (`equal`, `delete`, `insert`, `replace`).
 * Adjacent delete+insert with NO equal items between them coalesce into a single `replace` op;
 * ANY equal item strictly splits neighboring change ops.
 */
function coalesceRawOps(raw) {
  const ops = [];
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
  return ops;
}

function diffMyersRaw(a, b, offsetA, offsetB) {
  const N = a.length;
  const M = b.length;
  const maxD = Math.min(N + M, MAX_MYERS_D);
  const off = maxD + 1;
  const v = new Int32Array(2 * maxD + 3);
  const trace = [];
  let foundD = -1;
  outer: for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break outer;
      }
    }
  }
  if (foundD < 0) return null;
  const out = [];
  let x = N;
  let y = M;
  for (let d = foundD; d > 0; d--) {
    const vPrev = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && vPrev[off + k - 1] < vPrev[off + k + 1])) ? k + 1 : k - 1;
    const prevX = vPrev[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push({ kind: "eq", oi: offsetA + x - 1, ni: offsetB + y - 1 });
      x--;
      y--;
    }
    if (x === prevX) {
      out.push({ kind: "add", oi: offsetA + x, ni: offsetB + y - 1 });
      y--;
    } else {
      out.push({ kind: "del", oi: offsetA + x - 1, ni: offsetB + y });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    out.push({ kind: "eq", oi: offsetA + x - 1, ni: offsetB + y - 1 });
    x--;
    y--;
  }
  return out.reverse();
}

/**
 * Longest Increasing Subsequence over `j` for candidate anchor pairs `[i, j]` sorted by `i`.
 * Runs in O(K log K) using Patience tails.
 */
function lisAnchors(pairs) {
  const k = pairs.length;
  if (k <= 1) return pairs;
  const tails = []; // indices into `pairs`
  const prev = new Int32Array(k).fill(-1);
  for (let idx = 0; idx < k; idx++) {
    const val = pairs[idx][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pairs[tails[mid]][1] < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[idx] = tails[lo - 1];
    tails[lo] = idx;
  }
  const out = [];
  for (let cur = tails[tails.length - 1]; cur >= 0; cur = prev[cur]) {
    out.push(pairs[cur]);
  }
  return out.reverse();
}

/**
 * Find monotonic equal anchor pairs `[i, j]` inside large slices `aMid` / `bMid` so large files
 * (e.g. 650 changed + 1 unchanged + 650 changed) split cleanly at unchanged anchors instead of
 * degrading into one giant `replace` block.
 * Priority 1: Patience unique common lines (count === 1 on both sides).
 * Priority 2 (fallback only if zero unique anchors): low-frequency matched-count lines (`count <= 8`,
 * identical occurrence count on both sides), paired in order and filtered by strict LIS.
 */
function findAnchorPairs(aMid, bMid) {
  const posA = new Map();
  const posB = new Map();
  for (let i = 0; i < aMid.length; i++) {
    const k = aMid[i];
    const prev = posA.get(k);
    if (prev === undefined) posA.set(k, i);
    else if (typeof prev === "number") posA.set(k, [prev, i]);
    else if (prev.length <= 8) prev.push(i);
  }
  for (let j = 0; j < bMid.length; j++) {
    const k = bMid[j];
    const prev = posB.get(k);
    if (prev === undefined) posB.set(k, j);
    else if (typeof prev === "number") posB.set(k, [prev, j]);
    else if (prev.length <= 8) prev.push(j);
  }

  const unique = [];
  for (const [k, aVal] of posA.entries()) {
    if (typeof aVal !== "number") continue;
    const bVal = posB.get(k);
    if (typeof bVal === "number") unique.push([aVal, bVal]);
  }
  if (unique.length) {
    unique.sort((p, q) => p[0] - q[0]);
    return lisAnchors(unique);
  }

  const lowFreq = [];
  for (const [k, aVal] of posA.entries()) {
    if (!Array.isArray(aVal) || aVal.length > 8) continue;
    const bVal = posB.get(k);
    if (!Array.isArray(bVal) || bVal.length !== aVal.length) continue;
    for (let r = 0; r < aVal.length; r++) {
      lowFreq.push([aVal[r], bVal[r]]);
    }
  }
  if (!lowFreq.length) return [];
  lowFreq.sort((p, q) => p[0] - q[0]);
  return lisAnchors(lowFreq);
}

function mergeContiguousOps(ops) {
  const merged = [];
  for (const op of ops) {
    if (op.oldStart === op.oldEnd && op.newStart === op.newEnd) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.tag === "equal" && op.tag === "equal" && prev.oldEnd === op.oldStart && prev.newEnd === op.newStart) {
      prev.oldEnd = op.oldEnd;
      prev.newEnd = op.newEnd;
      continue;
    }
    if (prev && prev.tag !== "equal" && op.tag !== "equal" && prev.oldEnd === op.oldStart && prev.newEnd === op.newStart) {
      prev.oldEnd = op.oldEnd;
      prev.newEnd = op.newEnd;
      prev.tag = prev.oldEnd > prev.oldStart && prev.newEnd > prev.newStart
        ? "replace"
        : prev.oldEnd > prev.oldStart ? "delete" : "insert";
      continue;
    }
    merged.push({ ...op });
  }
  return merged;
}

function diffRangeOps(a, aStart, aEnd, b, bStart, bEnd, depth = 0) {
  const lenA = aEnd - aStart;
  const lenB = bEnd - bStart;
  let prefix = 0;
  const minLen = Math.min(lenA, lenB);
  while (prefix < minLen && a[aStart + prefix] === b[bStart + prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[aEnd - 1 - suffix] === b[bEnd - 1 - suffix]
  ) {
    suffix++;
  }

  const ops = [];
  if (prefix > 0) {
    ops.push({
      tag: "equal",
      oldStart: aStart,
      oldEnd: aStart + prefix,
      newStart: bStart,
      newEnd: bStart + prefix,
    });
  }

  const midAStart = aStart + prefix;
  const midAEnd = aEnd - suffix;
  const midBStart = bStart + prefix;
  const midBEnd = bEnd - suffix;
  const m = midAEnd - midAStart;
  const n = midBEnd - midBStart;

  if (m === 0 && n > 0) {
    ops.push({ tag: "insert", oldStart: midAStart, oldEnd: midAStart, newStart: midBStart, newEnd: midBEnd });
  } else if (n === 0 && m > 0) {
    ops.push({ tag: "delete", oldStart: midAStart, oldEnd: midAEnd, newStart: midBStart, newEnd: midBStart });
  } else if (m > 0 && n > 0) {
    const aMid = a.slice(midAStart, midAEnd);
    const bMid = b.slice(midBStart, midBEnd);
    let raw = null;
    if (m * n <= 65_536) {
      // Exact LCS DP for small/medium regions (gives deterministic alignment for inline tokens)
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
      raw = [];
      let i = 0;
      let j = 0;
      while (i < m || j < n) {
        if (i < m && j < n && aMid[i] === bMid[j]) {
          raw.push({ kind: "eq", oi: midAStart + i, ni: midBStart + j });
          i++;
          j++;
        } else if (i < m && (j === n || dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) {
          raw.push({ kind: "del", oi: midAStart + i, ni: midBStart + j });
          i++;
        } else {
          raw.push({ kind: "add", oi: midAStart + i, ni: midBStart + j });
          j++;
        }
      }
    } else {
      raw = diffMyersRaw(aMid, bMid, midAStart, midBStart);
      if (!raw && depth < 12) {
        // Patience unique-anchor pre-split BEFORE falling back to DP or whole-block replace!
        const anchors = findAnchorPairs(aMid, bMid);
        if (anchors.length) {
          let curA = midAStart;
          let curB = midBStart;
          for (const [ai, bj] of anchors) {
            const absA = midAStart + ai;
            const absB = midBStart + bj;
            if (absA > curA || absB > curB) {
              for (const sub of diffRangeOps(a, curA, absA, b, curB, absB, depth + 1)) ops.push(sub);
            }
            ops.push({ tag: "equal", oldStart: absA, oldEnd: absA + 1, newStart: absB, newEnd: absB + 1 });
            curA = absA + 1;
            curB = absB + 1;
          }
          if (curA < midAEnd || curB < midBEnd) {
            for (const sub of diffRangeOps(a, curA, midAEnd, b, curB, midBEnd, depth + 1)) ops.push(sub);
          }
          raw = undefined; // handled via anchor split
        }
      }
      if (raw === null && m * n <= MAX_LCS_CELLS) {
        const cols = n + 1;
        const dp = new Uint32Array((m + 1) * cols);
        for (let i = m - 1; i >= 0; i--) {
          const rowOff = i * cols;
          const nextOff = (i + 1) * cols;
          const ai = aMid[i];
          for (let j = n - 1; j >= 0; j--) {
            if (ai === bMid[j]) dp[rowOff + j] = dp[nextOff + j + 1] + 1;
            else {
              const down = dp[nextOff + j];
              const right = dp[rowOff + j + 1];
              dp[rowOff + j] = down >= right ? down : right;
            }
          }
        }
        raw = [];
        let i = 0;
        let j = 0;
        while (i < m || j < n) {
          if (i < m && j < n && aMid[i] === bMid[j]) {
            raw.push({ kind: "eq", oi: midAStart + i, ni: midBStart + j });
            i++;
            j++;
          } else if (i < m && (j === n || dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) {
            raw.push({ kind: "del", oi: midAStart + i, ni: midBStart + j });
            i++;
          } else {
            raw.push({ kind: "add", oi: midAStart + i, ni: midBStart + j });
            j++;
          }
        }
      }
    }

    if (Array.isArray(raw)) {
      for (const op of coalesceRawOps(raw)) ops.push(op);
    } else if (raw === null) {
      ops.push({
        tag: "replace",
        oldStart: midAStart,
        oldEnd: midAEnd,
        newStart: midBStart,
        newEnd: midBEnd,
      });
    }
  }

  if (suffix > 0) {
    ops.push({
      tag: "equal",
      oldStart: aEnd - suffix,
      oldEnd: aEnd,
      newStart: bEnd - suffix,
      newEnd: bEnd,
    });
  }
  return mergeContiguousOps(ops);
}

/**
 * General sequence diff returning contiguous `{ tag, oldStart, oldEnd, newStart, newEnd }` ops.
 * Uses prefix/suffix trimming + Myers O(ND) + Patience unique-anchor splitting + bounded DP LCS
 * fallback so both short and large documents stay crisp and interactive.
 */
export function diffSequenceOps(a, b) {
  return diffRangeOps(a, 0, a.length, b, 0, b.length, 0);
}

/**
 * Diff line arrays honoring `ignore-ws-empty` (skips pure blank-line insertions/deletions while
 * retaining every real line index in `oldStart..oldEnd` / `newStart..newEnd`).
 */
function diffLineOpsWithRule(leftKeys, rightKeys, wsRule) {
  if (wsRule !== "ignore-ws-empty") {
    return diffSequenceOps(leftKeys, rightKeys);
  }
  const nbL = [];
  const nbR = [];
  for (let i = 0; i < leftKeys.length; i++) if (leftKeys[i] !== "") nbL.push(i);
  for (let j = 0; j < rightKeys.length; j++) if (rightKeys[j] !== "") nbR.push(j);

  const coreOps = diffSequenceOps(
    nbL.map((i) => leftKeys[i]),
    nbR.map((j) => rightKeys[j]),
  );

  // Collect matched non-blank anchor pairs (li, rj)
  const anchors = [];
  for (const op of coreOps) {
    if (op.tag === "equal") {
      for (let k = 0; k < op.oldEnd - op.oldStart; k++) {
        anchors.push([nbL[op.oldStart + k], nbR[op.newStart + k]]);
      }
    }
  }

  const out = [];
  const pushEqual = (os, oe, ns, ne, blankSkipped = false) => {
    if (os === oe && ns === ne) return;
    const prev = out[out.length - 1];
    if (prev && prev.tag === "equal" && prev.oldEnd === os && prev.newEnd === ns && !prev.blankSkipped && !blankSkipped) {
      prev.oldEnd = oe;
      prev.newEnd = ne;
      return;
    }
    out.push({ tag: "equal", oldStart: os, oldEnd: oe, newStart: ns, newEnd: ne, blankSkipped });
  };
  const emitGap = (os, oe, ns, ne) => {
    if (os === oe && ns === ne) return;
    // Trim leading blank-only lines from both sides into blank-skipped equal
    let a0 = os;
    let b0 = ns;
    while (a0 < oe && leftKeys[a0] === "") a0++;
    while (b0 < ne && rightKeys[b0] === "") b0++;
    if (a0 > os || b0 > ns) pushEqual(os, a0, ns, b0, true);

    // Trim trailing blank-only lines from both sides
    let a1 = oe;
    let b1 = ne;
    while (a1 > a0 && leftKeys[a1 - 1] === "") a1--;
    while (b1 > b0 && rightKeys[b1 - 1] === "") b1--;

    if (a1 > a0 || b1 > b0) {
      const tag = a1 > a0 && b1 > b0 ? "replace" : a1 > a0 ? "delete" : "insert";
      out.push({ tag, oldStart: a0, oldEnd: a1, newStart: b0, newEnd: b1 });
    }
    if (a1 < oe || b1 < ne) pushEqual(a1, oe, b1, ne, true);
  };

  let curL = 0;
  let curR = 0;
  for (const [li, rj] of anchors) {
    emitGap(curL, li, curR, rj);
    pushEqual(li, li + 1, rj, rj + 1, false);
    curL = li + 1;
    curR = rj + 1;
  }
  emitGap(curL, leftKeys.length, curR, rightKeys.length);
  return out;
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

/**
 * CLion "Split Changes" tokenizer: breaks identifiers at underscores, camelCase transitions,
 * and letter/digit boundaries so `setMaxRetryCount` vs `getMaxTimeoutCount` highlights only
 * `set`/`get` and `Retry`/`Timeout`.
 */
function tokenizeSplitChanges(s) {
  const out = [];
  const words = tokenizeWords(s);
  for (const tok of words) {
    if (!/^[\p{L}\p{N}_]+$/u.test(tok)) {
      out.push(tok);
      continue;
    }
    // Split at underscore, digit/letter transition, and camelCase boundary
    let i = 0;
    while (i < tok.length) {
      if (tok[i] === "_") {
        out.push("_");
        i++;
        continue;
      }
      let j = i + 1;
      const isNum = /[0-9]/.test(tok[i]);
      if (isNum) {
        while (j < tok.length && /[0-9]/.test(tok[j])) j++;
      } else {
        const startsUpper = /[A-Z]/.test(tok[i]);
        while (j < tok.length && tok[j] !== "_" && !/[0-9]/.test(tok[j])) {
          const isUpper = /[A-Z]/.test(tok[j]);
          const nextLower = j + 1 < tok.length && /[a-z]/.test(tok[j + 1]);
          if (isUpper && (!startsUpper || (j > i + 1 && nextLower))) break;
          if (!isUpper && startsUpper && j > i + 1 && /[A-Z]/.test(tok[j - 1])) break;
          j++;
        }
      }
      out.push(tok.slice(i, j));
      i = j;
    }
  }
  return out;
}

function diffWhitespaceChars(oldWs, newWs, leftOut, rightOut) {
  const aa = Array.from(oldWs);
  const bb = Array.from(newWs);
  for (const op of diffSequenceOps(aa, bb)) {
    const chg = op.tag !== "equal";
    if (op.oldEnd > op.oldStart) pushSeg(leftOut, aa.slice(op.oldStart, op.oldEnd).join(""), chg);
    if (op.newEnd > op.newStart) pushSeg(rightOut, bb.slice(op.newStart, op.newEnd).join(""), chg);
  }
}

/**
 * True multi-range inline diff supporting all 5 highlight granularities:
 * `word` | `split` | `char` | `line` | `none`.
 * Unchanged middle runs are NEVER painted.
 */
export function computeInlineSegments(oldText, newText, opts = {}) {
  const a0 = String(oldText ?? "");
  const b0 = String(newText ?? "");
  const mode = normalizeHighlightMode(opts.highlightMode);
  if (mode === "none" || mode === "line") {
    return [
      a0 ? [{ text: a0, changed: false }] : [],
      b0 ? [{ text: b0, changed: false }] : [],
    ];
  }
  if (a0.length > MAX_INLINE_CHARS || b0.length > MAX_INLINE_CHARS) {
    return [
      a0 ? [{ text: a0, changed: true }] : [],
      b0 ? [{ text: b0, changed: true }] : [],
    ];
  }

  const left = [];
  const right = [];
  let oldBody = a0;
  let newBody = b0;
  if (typeof opts.splitPrefix === "function") {
    const o = opts.splitPrefix(a0);
    const n = opts.splitPrefix(b0);
    if (o.prefix) pushSeg(left, o.prefix, false);
    if (n.prefix) pushSeg(right, n.prefix, false);
    oldBody = o.rest;
    newBody = n.rest;
  }

  const wsRule = normalizeWsRule(opts);
  const ignoreWs = wsRule === "ignore-ws" || wsRule === "ignore-ws-empty";
  const trimWs = wsRule === "trim";
  const effectiveMode = mode === "char" && (oldBody.length + newBody.length > 1024 || oldBody.length * newBody.length > 65_536)
    ? "word"
    : mode;

  if (effectiveMode === "char") {
    const aa = Array.from(oldBody);
    const bb = Array.from(newBody);
    const key = (ch) => (opts.ignoreCase ? ch.toLowerCase() : ch);
    if (ignoreWs) {
      const idxA = [];
      const idxB = [];
      for (let i = 0; i < aa.length; i++) if (!/^\s+$/.test(aa[i])) idxA.push(i);
      for (let j = 0; j < bb.length; j++) if (!/^\s+$/.test(bb[j])) idxB.push(j);
      const ops = diffSequenceOps(
        idxA.map((i) => key(aa[i])),
        idxB.map((j) => key(bb[j])),
      );
      let curA = 0;
      let curB = 0;
      for (const op of ops) {
        const chg = op.tag !== "equal";
        for (let k = op.oldStart; k < op.oldEnd; k++) {
          const pos = idxA[k];
          while (curA < pos) pushSeg(left, aa[curA++], false);
          pushSeg(left, aa[curA++], chg);
        }
        for (let k = op.newStart; k < op.newEnd; k++) {
          const pos = idxB[k];
          while (curB < pos) pushSeg(right, bb[curB++], false);
          pushSeg(right, bb[curB++], chg);
        }
      }
      while (curA < aa.length) pushSeg(left, aa[curA++], false);
      while (curB < bb.length) pushSeg(right, bb[curB++], false);
      return [left, right];
    }
    const ops = diffSequenceOps(aa.map(key), bb.map(key));
    for (const op of ops) {
      const chg = op.tag !== "equal";
      if (op.oldEnd > op.oldStart) {
        const s = aa.slice(op.oldStart, op.oldEnd).join("");
        pushSeg(left, s, chg);
      }
      if (op.newEnd > op.newStart) {
        const s = bb.slice(op.newStart, op.newEnd).join("");
        pushSeg(right, s, chg);
      }
    }
    return [left, right];
  }

  const oldToks = effectiveMode === "split" ? tokenizeSplitChanges(oldBody) : tokenizeWords(oldBody);
  const newToks = effectiveMode === "split" ? tokenizeSplitChanges(newBody) : tokenizeWords(newBody);

  if (ignoreWs) {
    const idxA = [];
    const idxB = [];
    for (let i = 0; i < oldToks.length; i++) if (!/^\s+$/.test(oldToks[i])) idxA.push(i);
    for (let j = 0; j < newToks.length; j++) if (!/^\s+$/.test(newToks[j])) idxB.push(j);
    const key = (tok) => (opts.ignoreCase ? tok.toLowerCase() : tok);
    const ops = diffSequenceOps(
      idxA.map((i) => key(oldToks[i])),
      idxB.map((j) => key(newToks[j])),
    );
    let curA = 0;
    let curB = 0;
    for (const op of ops) {
      const chg = op.tag !== "equal";
      for (let k = op.oldStart; k < op.oldEnd; k++) {
        const pos = idxA[k];
        while (curA < pos) pushSeg(left, oldToks[curA++], false);
        pushSeg(left, oldToks[curA++], chg);
      }
      for (let k = op.newStart; k < op.newEnd; k++) {
        const pos = idxB[k];
        while (curB < pos) pushSeg(right, newToks[curB++], false);
        pushSeg(right, newToks[curB++], chg);
      }
    }
    while (curA < oldToks.length) pushSeg(left, oldToks[curA++], false);
    while (curB < newToks.length) pushSeg(right, newToks[curB++], false);
    return [left, right];
  }

  const isEdgeWs = (toks, idx) => /^\s+$/.test(toks[idx]) && (idx === 0 || idx === toks.length - 1);
  const normTok = (tok, idx, toks) => {
    if (trimWs && isEdgeWs(toks, idx)) return "";
    return opts.ignoreCase ? tok.toLowerCase() : tok;
  };
  const ops = diffSequenceOps(
    oldToks.map((t, i) => normTok(t, i, oldToks)),
    newToks.map((t, i) => normTok(t, i, newToks)),
  );

  for (const op of ops) {
    if (op.tag === "equal") {
      for (let k = 0; k < op.oldEnd - op.oldStart; k++) {
        pushSeg(left, oldToks[op.oldStart + k], false);
        pushSeg(right, newToks[op.newStart + k], false);
      }
    } else {
      const oSlice = oldToks.slice(op.oldStart, op.oldEnd);
      const nSlice = newToks.slice(op.newStart, op.newEnd);
      // Refine pure-whitespace token replacement character-by-character so trailing space / tab diffs highlight precisely.
      if (oSlice.length === 1 && nSlice.length === 1 && /^\s+$/.test(oSlice[0]) && /^\s+$/.test(nSlice[0])) {
        diffWhitespaceChars(oSlice[0], nSlice[0], left, right);
        continue;
      }
      for (let i = op.oldStart; i < op.oldEnd; i++) {
        const t = oldToks[i];
        const skipWs = trimWs && isEdgeWs(oldToks, i);
        pushSeg(left, t, !skipWs);
      }
      for (let j = op.newStart; j < op.newEnd; j++) {
        const t = newToks[j];
        const skipWs = trimWs && isEdgeWs(newToks, j);
        pushSeg(right, t, !skipWs);
      }
    }
  }
  return [left, right];
}

/**
 * Append inline segments into a DOM container with optional copy-safe `·` / `⇥` markers.
 * Uses CSS `::before { content: attr(data-ws); }` over real `" "` / `"\t"` text nodes so
 * `textContent` and clipboard copy ALWAYS preserve exact raw text verbatim.
 */
export function renderDiffLineContent(parent, segments, fallbackText, doc, {
  showWhitespace = false,
  highlightClass = "cmp-word",
  wsOnly = false,
} = {}) {
  const appendTextWithWs = (target, text, forceMark) => {
    if (!text) return;
    if (!showWhitespace && !forceMark) {
      target.appendChild(doc.createTextNode(text));
      return;
    }
    let buf = "";
    const flush = () => {
      if (buf) {
        target.appendChild(doc.createTextNode(buf));
        buf = "";
      }
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === " " || ch === "\t") {
        flush();
        const ws = doc.createElement("span");
        ws.className = ch === " " ? "diff-ws diff-ws-sp" : "diff-ws diff-ws-tab";
        ws.dataset.ws = ch === " " ? "·" : "⇥";
        ws.textContent = ch;
        target.appendChild(ws);
      } else {
        buf += ch;
      }
    }
    flush();
  };

  if (Array.isArray(segments) && segments.length) {
    for (const seg of segments) {
      if (seg.changed) {
        const mark = doc.createElement("span");
        mark.className = highlightClass;
        appendTextWithWs(mark, seg.text, wsOnly || /^\s+$/.test(seg.text));
        parent.appendChild(mark);
      } else {
        appendTextWithWs(parent, seg.text, false);
      }
    }
  } else {
    appendTextWithWs(parent, String(fallbackText ?? ""), wsOnly);
  }
}

/**
 * Group raw ops into display context/hunk blocks for collapsible context viewing while
 * keeping `diff.changes` strictly partitioned into contiguous change segments!
 */
function groupOpsForDisplay(ops, contextLines) {
  const n = Math.max(0, contextLines);
  const groups = [];
  let cur = [];
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (op.tag === "equal") {
      const oLen = op.oldEnd - op.oldStart;
      const nLen = op.newEnd - op.newStart;
      const sameLen = !op.blankSkipped && oLen === nLen;
      if (!cur.length) {
        const hasNextChange = idx + 1 < ops.length;
        if (hasNextChange && sameLen && oLen > 0) {
          const keep = Math.min(oLen, n);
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
        if (!hasNextChange || !sameLen || oLen > n * 2) {
          if (sameLen) {
            const tailKeep = Math.min(oLen, n);
            if (tailKeep > 0) {
              cur.push({
                tag: "equal",
                oldStart: op.oldStart,
                oldEnd: op.oldStart + tailKeep,
                newStart: op.newStart,
                newEnd: op.newStart + tailKeep,
              });
            }
          }
          groups.push(cur);
          cur = [];
          if (hasNextChange && sameLen && n > 0 && oLen > n * 2) {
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

/**
 * Compute a unified CLion-grade diff between `left` and `right`.
 * Returns:
 * - `leftLines`, `rightLines`: raw line arrays
 * - `ops`: raw atomic ops (`equal`, `replace`, `delete`, `insert`)
 * - `changes`: contiguous change segments (`index`, `kind`, `leftStart`, `leftEnd`, `rightStart`, `rightEnd`, `wsOnly`, `rows`)
 * - `blocks`: context + hunk display blocks (compatible with collapsible context gaps)
 * - `hunkCount`: ALWAYS equals `changes.length` (strictly contiguous change segments!)
 * - `added`, `deleted`, `modified`, `identical`, `truncated`
 */
export function computeUnifiedDiff(left, right, options = {}) {
  const wsRule = normalizeWsRule(options);
  const highlightMode = normalizeHighlightMode(options.highlightMode);
  const contextLines = Number.isFinite(options.contextLines)
    ? Math.max(0, Math.min(20, options.contextLines))
    : 3;
  const preserveExactLines = Boolean(options.preserveExactLines);
  const opts = {
    wsRule,
    ignoreWhitespace: wsRule === "ignore-ws" || wsRule === "ignore-ws-empty",
    ignoreCase: Boolean(options.ignoreCase),
    ignoreTimestamps: Boolean(options.ignoreTimestamps),
    highlightMode,
    stripLinePrefix: options.stripLinePrefix,
    splitPrefix: options.splitPrefix,
  };

  const maxRows = Number.isFinite(options.maxRows) && options.maxRows > 0
    ? Math.min(MAX_DIFF_ROWS, Math.max(1, Math.floor(options.maxRows)))
    : MAX_DIFF_ROWS;

  const {lines:leftOrig,clipped:leftClip} = boundedInput(left,preserveExactLines);
  const {lines:rightOrig,clipped:rightClip} = boundedInput(right,preserveExactLines);
  const byteTruncated = leftClip || rightClip;
  let truncated = byteTruncated || leftOrig.length > maxRows || rightOrig.length > maxRows;
  const leftWork = truncated ? leftOrig.slice(0, maxRows) : leftOrig;
  const rightWork = truncated ? rightOrig.slice(0, maxRows) : rightOrig;
  const leftKeys = leftWork.map((l) => normalizeLineForDiff(l, opts));
  const rightKeys = rightWork.map((l) => normalizeLineForDiff(l, opts));

  const rawOps = diffLineOpsWithRule(leftKeys, rightKeys, wsRule);

  // Enforce strict `maxRows` cap BEFORE building `changes` and `blocks` so diff counts,
  // rendered DOM rows, editable change arrows, and F7 navigation ALWAYS stay 100% consistent!
  const ops = [];
  let rowBudgetUsed = 0;
  let renderedLeftCount = 0;
  let renderedRightCount = 0;
  for (const op of rawOps) {
    const oLen = op.oldEnd - op.oldStart;
    const nLen = op.newEnd - op.newStart;
    const opRows = Math.max(oLen, nLen);
    if (rowBudgetUsed + opRows <= maxRows) {
      ops.push(op);
      rowBudgetUsed += opRows;
      renderedLeftCount = Math.max(renderedLeftCount, op.oldEnd);
      renderedRightCount = Math.max(renderedRightCount, op.newEnd);
      continue;
    }
    truncated = true;
    const rem = maxRows - rowBudgetUsed;
    if (rem > 0) {
      const nextOldEnd = Math.min(op.oldEnd, op.oldStart + rem);
      const nextNewEnd = Math.min(op.newEnd, op.newStart + rem);
      const nextOLen = nextOldEnd - op.oldStart;
      const nextNLen = nextNewEnd - op.newStart;
      if (nextOLen > 0 || nextNLen > 0) {
        const tag = op.tag === "equal"
          ? "equal"
          : nextOLen > 0 && nextNLen > 0 ? "replace" : nextOLen > 0 ? "delete" : "insert";
        ops.push({
          ...op,
          tag,
          oldEnd: nextOldEnd,
          newEnd: nextNewEnd,
          trimmed: true,
        });
        rowBudgetUsed += Math.max(nextOLen, nextNLen);
        renderedLeftCount = Math.max(renderedLeftCount, nextOldEnd);
        renderedRightCount = Math.max(renderedRightCount, nextNewEnd);
      }
    }
    break;
  }

  // Precompute whether each op has a strictly subsequent non-empty equal anchor op within the rendered prefix.
  const hasSubsequentEqual = new Array(ops.length).fill(false);
  let seenEqualAfter = false;
  for (let idx = ops.length - 1; idx >= 0; idx--) {
    hasSubsequentEqual[idx] = seenEqualAfter;
    const o = ops[idx];
    if (o.tag === "equal" && o.oldEnd > o.oldStart && o.newEnd > o.newStart) {
      seenEqualAfter = true;
    }
  }

  // Build strict contiguous change segments (`changes`) solely from capped `ops`
  const changes = [];
  const opToChangeIdx = new Map();
  let added = 0;
  let deleted = 0;
  let modified = 0;

  for (let opIdx = 0; opIdx < ops.length; opIdx++) {
    const op = ops[opIdx];
    if (op.tag === "equal") continue;
    const changeIndex = changes.length;
    opToChangeIdx.set(op, changeIndex);
    const rows = [];
    let allWsOnly = true;
    const oLen = op.oldEnd - op.oldStart;
    const nLen = op.newEnd - op.newStart;

    if (op.tag === "delete") {
      for (let i = op.oldStart; i < op.oldEnd; i++) {
        const wsOnly = leftOrig[i].trim() === "";
        if (!wsOnly) allWsOnly = false;
        rows.push({
          kind: "del",
          changeIndex,
          leftNo: i + 1,
          rightNo: null,
          leftText: leftOrig[i],
          rightText: null,
          wsOnly,
        });
      }
      deleted += oLen;
    } else if (op.tag === "insert") {
      for (let j = op.newStart; j < op.newEnd; j++) {
        const wsOnly = rightOrig[j].trim() === "";
        if (!wsOnly) allWsOnly = false;
        rows.push({
          kind: "add",
          changeIndex,
          leftNo: null,
          rightNo: j + 1,
          leftText: null,
          rightText: rightOrig[j],
          wsOnly,
        });
      }
      added += nLen;
    } else {
      const paired = Math.min(oLen, nLen);
      for (let k = 0; k < paired; k++) {
        const oText = leftOrig[op.oldStart + k];
        const nText = rightOrig[op.newStart + k];
        const wsOnly = isWhitespaceOnlyChange(oText, nText, opts);
        if (!wsOnly) allWsOnly = false;
        const [leftSegments, rightSegments] = computeInlineSegments(oText, nText, opts);
        rows.push({
          kind: "mod",
          changeIndex,
          leftNo: op.oldStart + k + 1,
          rightNo: op.newStart + k + 1,
          leftText: oText,
          rightText: nText,
          wsOnly,
          leftSegments,
          rightSegments,
        });
      }
      for (let k = paired; k < oLen; k++) {
        const oText = leftOrig[op.oldStart + k];
        const wsOnly = oText.trim() === "";
        if (!wsOnly) allWsOnly = false;
        rows.push({
          kind: "del",
          changeIndex,
          leftNo: op.oldStart + k + 1,
          rightNo: null,
          leftText: oText,
          rightText: null,
          wsOnly,
        });
      }
      for (let k = paired; k < nLen; k++) {
        const nText = rightOrig[op.newStart + k];
        const wsOnly = nText.trim() === "";
        if (!wsOnly) allWsOnly = false;
        rows.push({
          kind: "add",
          changeIndex,
          leftNo: null,
          rightNo: op.newStart + k + 1,
          leftText: null,
          rightText: nText,
          wsOnly,
        });
      }
      modified += paired;
      deleted += oLen - paired;
      added += nLen - paired;
    }

    const truncatedBoundary = Boolean(
      truncated && (
        op.trimmed ||
        op.oldEnd >= renderedLeftCount ||
        op.newEnd >= renderedRightCount ||
        !hasSubsequentEqual[opIdx]
      ),
    );

    changes.push({
      index: changeIndex,
      kind: op.tag,
      leftStart: op.oldStart,
      leftEnd: op.oldEnd,
      rightStart: op.newStart,
      rightEnd: op.newEnd,
      wsOnly: rows.length > 0 && allWsOnly,
      truncatedBoundary,
      editable: !truncatedBoundary,
      rows,
    });
  }

  // Build display blocks strictly from capped `ops` (guaranteed <= maxRows rows & 1:1 with `changes`)
  const groups = groupOpsForDisplay(ops, contextLines);
  const makeContext = (oldStart, newStart, oldCount, newCount) => {
    const rows = [];
    const paired = Math.min(oldCount, newCount);
    for (let k = 0; k < paired; k++) {
      const oi = oldStart - 1 + k;
      const ni = newStart - 1 + k;
      if (oi >= renderedLeftCount || ni >= renderedRightCount) break;
      rows.push({
        kind: "equal",
        changeIndex: null,
        leftNo: oi + 1,
        rightNo: ni + 1,
        leftText: leftOrig[oi],
        rightText: rightOrig[ni],
      });
    }
    for (let k = paired; k < oldCount; k++) {
      const oi = oldStart - 1 + k;
      if (oi >= renderedLeftCount) break;
      rows.push({
        kind: "equal",
        changeIndex: null,
        leftNo: oi + 1,
        rightNo: null,
        leftText: leftOrig[oi],
        rightText: null,
      });
    }
    for (let k = paired; k < newCount; k++) {
      const ni = newStart - 1 + k;
      if (ni >= renderedRightCount) break;
      rows.push({
        kind: "equal",
        changeIndex: null,
        leftNo: null,
        rightNo: ni + 1,
        leftText: null,
        rightText: rightOrig[ni],
      });
    }
    return { type: "context", oldStart, newStart, count: rows.length, rows };
  };

  const blocks = [];
  let emittedOld = 1;
  let emittedNew = 1;
  let blockHunkIndex = 0;

  for (const group of groups) {
    const first = group[0];
    const last = group[group.length - 1];
    const oldStart = first.oldStart + 1;
    const newStart = first.newStart + 1;
    const oldLen = Math.max(0, last.oldEnd - first.oldStart);
    const newLen = Math.max(0, last.newEnd - first.newStart);

    if (oldStart > emittedOld || newStart > emittedNew) {
      const oGap = Math.max(0, oldStart - emittedOld);
      const nGap = Math.max(0, newStart - emittedNew);
      if (oGap > 0 || nGap > 0) {
        blocks.push(makeContext(emittedOld, emittedNew, oGap, nGap));
      }
    }

    const rows = [];
    for (const op of group) {
      if (op.tag === "equal") {
        const oLen = op.oldEnd - op.oldStart;
        const nLen = op.newEnd - op.newStart;
        const paired = Math.min(oLen, nLen);
        for (let k = 0; k < paired; k++) {
          rows.push({
            kind: "equal",
            changeIndex: null,
            leftNo: op.oldStart + k + 1,
            rightNo: op.newStart + k + 1,
            leftText: leftOrig[op.oldStart + k],
            rightText: rightOrig[op.newStart + k],
          });
        }
        for (let k = paired; k < oLen; k++) {
          rows.push({
            kind: "equal",
            changeIndex: null,
            leftNo: op.oldStart + k + 1,
            rightNo: null,
            leftText: leftOrig[op.oldStart + k],
            rightText: null,
          });
        }
        for (let k = paired; k < nLen; k++) {
          rows.push({
            kind: "equal",
            changeIndex: null,
            leftNo: null,
            rightNo: op.newStart + k + 1,
            leftText: null,
            rightText: rightOrig[op.newStart + k],
          });
        }
      } else {
        const ci = opToChangeIdx.get(op);
        for (const r of changes[ci].rows) rows.push(r);
      }
    }

    const firstChange = rows.find((r) => r.changeIndex != null)?.changeIndex ?? blockHunkIndex;
    blocks.push({
      type: "hunk",
      hunkIndex: firstChange,
      header: `@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`,
      oldStart,
      oldLines: oldLen,
      newStart,
      newLines: newLen,
      rows,
    });
    blockHunkIndex++;
    emittedOld = Math.max(emittedOld, last.oldEnd + 1);
    emittedNew = Math.max(emittedNew, last.newEnd + 1);
  }

  const remOld = Math.max(0, renderedLeftCount - emittedOld + 1);
  const remNew = Math.max(0, renderedRightCount - emittedNew + 1);
  if (remOld > 0 || remNew > 0) {
    blocks.push(makeContext(emittedOld, emittedNew, remOld, remNew));
  } else if (!blocks.length && (renderedLeftCount || renderedRightCount)) {
    blocks.push(makeContext(1, 1, renderedLeftCount, renderedRightCount));
  }

  return {
    leftLines: leftOrig,
    rightLines: rightOrig,
    ops,
    changes,
    blocks,
    added,
    deleted,
    modified,
    changeCount: changes.length,
    hunkCount: changes.length,
    leftLinesCount: leftOrig.length,
    rightLinesCount: rightOrig.length,
    leftLinesLen: leftOrig.length,
    leftCount: leftOrig.length,
    rightCount: rightOrig.length,
    renderedLeftCount,
    renderedRightCount,
    renderedRows: rowBudgetUsed,
    byteTruncated,
    identical: !truncated && changes.length === 0,
    truncated,
    wsRule,
    highlightMode,
  };
}

/**
 * Closed filled cubic-Bezier Hunk Ribbon polygon connecting `[leftTop, leftBot]` at x=0
 * to `[rightTop, rightBot]` at x=width.
 * Pure insertions/deletions (top === bot) collapse to a crisp 2px hairline on the empty side.
 */
export function hunkRibbonPath(width, leftTop, leftBot, rightTop, rightBot) {
  const w = Math.max(1, Number(width) || 40);
  let lt = Number(leftTop) || 0;
  let lb = Number(leftBot) || lt;
  let rt = Number(rightTop) || 0;
  let rb = Number(rightBot) || rt;
  if (lb - lt < 2) {
    const mid = (lt + lb) / 2;
    lt = mid - 1;
    lb = mid + 1;
  }
  if (rb - rt < 2) {
    const mid = (rt + rb) / 2;
    rt = mid - 1;
    rb = mid + 1;
  }
  const c1 = +(w * 0.45).toFixed(2);
  const c2 = +(w * 0.55).toFixed(2);
  return `M0 ${lt.toFixed(2)} C${c1} ${lt.toFixed(2)} ${c2} ${rt.toFixed(2)} ${w.toFixed(2)} ${rt.toFixed(2)} L${w.toFixed(2)} ${rb.toFixed(2)} C${c2} ${rb.toFixed(2)} ${c1} ${lb.toFixed(2)} 0 ${lb.toFixed(2)} Z`;
}

/**
 * Build a piecewise-anchor synchronized scroll model.
 *
 * Each input anchor is `{ yL, yR, kind }`, where `kind` describes the interval ending at this
 * anchor (`"equal"` or `"change"`).
 * Inside any `"change"` interval where `dL !== dR`, the shorter side advances 1:1 until its
 * anchor and then PAUSES while the longer side catches up flush; afterward both resume 1:1.
 * Virtual coordinate `u` runs monotonically over `[0, totalU]`, guaranteeing exact round-trip
 * restoration (`u -> u + delta -> u`) regardless of which side received the wheel event.
 */
export function buildSyncScrollModel(rawAnchors, maxScrollL, maxScrollR) {
  const maxL = Math.max(0, Number(maxScrollL) || 0);
  const maxR = Math.max(0, Number(maxScrollR) || 0);
  const pts = [{ yL: 0, yR: 0, kind: "equal" }];
  for (const a of rawAnchors || []) {
    const yL = Math.max(pts[pts.length - 1].yL, Math.min(maxL, Number(a.yL) || 0));
    const yR = Math.max(pts[pts.length - 1].yR, Math.min(maxR, Number(a.yR) || 0));
    if (yL === pts[pts.length - 1].yL && yR === pts[pts.length - 1].yR) continue;
    pts.push({ yL, yR, kind: a.kind === "change" ? "change" : "equal" });
  }
  if (pts[pts.length - 1].yL < maxL || pts[pts.length - 1].yR < maxR) {
    pts.push({ yL: maxL, yR: maxR, kind: "equal" });
  }

  const segments = [];
  let u = 0;
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const dL = Math.max(0, cur.yL - prev.yL);
    const dR = Math.max(0, cur.yR - prev.yR);
    const dU = Math.max(dL, dR);
    if (dU <= 0) continue;
    segments.push({
      u0: u,
      u1: u + dU,
      dU,
      yL0: prev.yL,
      yL1: cur.yL,
      dL,
      yR0: prev.yR,
      yR1: cur.yR,
      dR,
      kind: cur.kind,
    });
    u += dU;
  }
  return { segments, totalU: u, maxL, maxR };
}

export function mapVirtualToSides(model, rawU) {
  if (!model || !model.segments.length || model.totalU <= 0) {
    return { u: 0, left: 0, right: 0 };
  }
  const u = Math.max(0, Math.min(model.totalU, Number(rawU) || 0));
  for (const seg of model.segments) {
    if (u <= seg.u1 || seg === model.segments[model.segments.length - 1]) {
      const t = Math.max(0, Math.min(seg.dU, u - seg.u0));
      if (seg.kind === "change") {
        return {
          u,
          left: Math.min(model.maxL, seg.yL0 + Math.min(t, seg.dL)),
          right: Math.min(model.maxR, seg.yR0 + Math.min(t, seg.dR)),
        };
      }
      const frac = seg.dU > 0 ? t / seg.dU : 0;
      return {
        u,
        left: Math.min(model.maxL, seg.dL === seg.dU ? seg.yL0 + t : seg.yL0 + seg.dL * frac),
        right: Math.min(model.maxR, seg.dR === seg.dU ? seg.yR0 + t : seg.yR0 + seg.dR * frac),
      };
    }
  }
  return { u: model.totalU, left: model.maxL, right: model.maxR };
}

export function mapSideToVirtual(model, side, rawPos, currentU = null) {
  if (!model || !model.segments.length || model.totalU <= 0) return 0;
  const isLeft = side === "left";
  const maxPos = isLeft ? model.maxL : model.maxR;
  const pos = Math.max(0, Math.min(maxPos, Number(rawPos) || 0));

  // If currentU already produces this exact side scrollTop (e.g. during a plateau pause), preserve it!
  if (currentU != null) {
    const cur = mapVirtualToSides(model, currentU);
    if (Math.abs((isLeft ? cur.left : cur.right) - pos) <= 0.75) return cur.u;
  }

  for (const seg of model.segments) {
    const p0 = isLeft ? seg.yL0 : seg.yR0;
    const p1 = isLeft ? seg.yL1 : seg.yR1;
    const dp = p1 - p0;
    if (pos <= p1 + 0.001 || seg === model.segments[model.segments.length - 1]) {
      if (dp <= 0) return seg.u0;
      const offset = Math.max(0, Math.min(dp, pos - p0));
      if (seg.kind === "change") return seg.u0 + offset;
      return seg.u0 + (offset / dp) * seg.dU;
    }
  }
  return model.totalU;
}

/**
 * Editable diff operations: replace or append a contiguous change segment between left & right.
 * Refuses to mutate segments flagged as `truncatedBoundary` / `editable === false` so truncation
 * slicing can never duplicate or delete lines across the cut frontier.
 */
export function applyChangeBlock(leftLines, rightLines, change, direction) {
  const L = leftLines.slice();
  const R = rightLines.slice();
  if (!change || change.editable === false || change.truncatedBoundary) {
    return { leftLines: L, rightLines: R, blocked: true };
  }
  if (direction === "to-right") {
    const src = L.slice(change.leftStart, change.leftEnd);
    R.splice(change.rightStart, change.rightEnd - change.rightStart, ...src);
  } else {
    const src = R.slice(change.rightStart, change.rightEnd);
    L.splice(change.leftStart, change.leftEnd - change.leftStart, ...src);
  }
  return { leftLines: L, rightLines: R, blocked: false };
}

export function appendChangeBlock(leftLines, rightLines, change, direction) {
  const L = leftLines.slice();
  const R = rightLines.slice();
  if (!change || change.editable === false || change.truncatedBoundary) {
    return { leftLines: L, rightLines: R, blocked: true };
  }
  if (direction === "to-right") {
    const src = L.slice(change.leftStart, change.leftEnd);
    if (src.length) R.splice(change.rightEnd, 0, ...src);
  } else {
    const src = R.slice(change.rightStart, change.rightEnd);
    if (src.length) L.splice(change.leftEnd, 0, ...src);
  }
  return { leftLines: L, rightLines: R, blocked: false };
}
