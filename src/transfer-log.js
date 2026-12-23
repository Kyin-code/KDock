export function transferBytes(hex, text = "") {
  const pairs = String(hex || "").match(/[0-9A-Fa-f]{2}/g);
  if (pairs?.length) return pairs.map((pair) => Number.parseInt(pair, 16));
  if (!text) return [];
  return [...new TextEncoder().encode(String(text))];
}

export function formatHexDump(hex, options = {}) {
  const bytes = transferBytes(hex, options.text);
  const perLine = Math.max(1, Number(options.bytesPerLine) || 16);
  const startOffset = Math.max(0, Number(options.offset) || 0);
  const lines = [];
  for (let at = 0; at < bytes.length; at += perLine) {
    const row = bytes.slice(at, at + perLine);
    const hexPart = row.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
    const ascii = row.map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".")).join("");
    const offset = (startOffset + at).toString(16).padStart(8, "0").toUpperCase();
    lines.push(`${offset}  ${hexPart.padEnd(perLine * 3 - 1)}  |${ascii}|`);
  }
  return lines;
}

export function joinTransferHex(...hexes) {
  return hexes
    .filter(Boolean)
    .flatMap((hex) => String(hex).match(/[0-9A-Fa-f]{2}/g) || [])
    .map((part) => part.toUpperCase())
    .join(" ");
}

/**
 * Live events must never move backward relative to an earlier live event.
 * Loaded/replayed history bypasses this guard and keeps its recorded stamps.
 */
export function createLiveTimestampGuard(now = Date.now) {
  let last = 0;
  return (requested) => {
    const value = Number(requested);
    const safe = Number.isFinite(value) && value > 0 ? Math.trunc(value) : now();
    last = Math.max(last, safe);
    return last;
  };
}

export function appendAsciiTxEntry(entries, entry) {
  const last = entries[entries.length - 1];
  const canMerge = last
    && last.dir === "TX"
    && last.interactive
    && !/[\r\n\u0003]$/.test(last.text || "");
  if (!canMerge) {
    entries.push(entry);
    return false;
  }
  last.text = String(last.text || "") + String(entry.text || "");
  last.hex = joinTransferHex(last.hex, entry.hex);
  last.ascii = String(last.ascii || "") + String(entry.ascii || "");
  last.ts_ms = Math.max(Number(last.ts_ms) || 0, Number(entry.ts_ms) || 0);
  return true;
}

export function removeTransferEntry(entries, target) {
  const index = entries.indexOf(target);
  if (index < 0) return false;
  entries.splice(index, 1);
  return true;
}

/**
 * A partial RX line is a real entry in the ordered stream. Later TX/RX entries
 * must be appended after it, not rendered before a global "tail" at the bottom.
 */
export function updateTransferTail({ pending, buffer, tail, partial, nextNo }) {
  if (!partial) {
    if (tail) {
      removeTransferEntry(pending, tail);
      removeTransferEntry(buffer, tail);
    }
    return null;
  }
  if (tail) {
    Object.assign(tail, partial);
    return tail;
  }
  const entry = {
    dir: "RX",
    ...partial,
    partial: true,
    no: typeof nextNo === "function" ? nextNo() : partial.no,
  };
  pending.push(entry);
  return entry;
}

/** Replace a partial line in place so its original position in the stream is kept. */
export function completeTransferTail({ pending, buffer, tail, entry }) {
  if (!tail) {
    pending.push(entry);
    return entry;
  }
  if (entry.no == null) entry.no = tail.no;
  for (const entries of [pending, buffer]) {
    const index = entries.indexOf(tail);
    if (index >= 0) {
      entries[index] = entry;
      return entry;
    }
  }
  pending.push(entry);
  return entry;
}

export function clearTransferEntries(pending, buffer) {
  pending.length = 0;
  buffer.length = 0;
}

/**
 * Unified paused-display ingestion helpers shared by both foreground (`main.js`)
 * and background (`transfer-tabs.js`) slots so switching tabs while paused keeps
 * pre-pause tail completion and subsequent live tail previews 100% consistent.
 */
export function recordPausedTransferData(state, entry, { maxRx = 5000, completesTail = true } = {}) {
  if (!state) return;
  if (!Array.isArray(state.rxPausedQueue)) state.rxPausedQueue = [];
  if (completesTail && (state.tailEntry || state.rxPausedTail)) {
    state.rxPausedCompletedTail = true;
  }
  if (completesTail) {
    state.rxPausedTail = null;
  }
  state.rxPausedQueue.push(entry);
  if (state.rxPausedQueue.length > maxRx) {
    state.rxPausedQueue = state.rxPausedQueue.slice(-maxRx);
  }
}

export function recordPausedTransferTail(state, partial) {
  if (!state) return;
  if (partial) {
    state.rxPausedTail = partial;
  } else {
    state.rxPausedTail = null;
    state.rxPausedCompletedTail = true;
  }
}

/**
 * Pure decision helper for clear-log post-await completion:
 * - If the originating slot changed epoch (e.g. reconnected while `clear_log` was in flight),
 *   skip clearing so fresh post-reconnect RX is never wiped.
 * - Otherwise clear foreground if still mounted, or background slot if user switched tabs.
 */
export function resolveSlotClearAction({ slotId, clearEpoch, currentEpoch, activeSlotId }) {
  if (currentEpoch !== clearEpoch) return "skip";
  return activeSlotId === slotId ? "clear-active" : "clear-bg";
}

/**
 * Flush queued RX/TX frames and any paused partial tail on resume without leaving
 * a stale pre-pause preview or duplicating the completed frame.
 */
export function flushPausedTransferQueue({
  buffer,
  pending = [],
  pausedQueue = [],
  tail = null,
  completedTail = false,
  pausedTail = null,
  nextNo = () => 1,
  maxRx = 5000,
}) {
  let nextTail = tail;
  let trimmed = false;

  if (pausedQueue.length) {
    let startIdx = 0;
    if (nextTail && completedTail) {
      // Find the first completed RX entry to replace the pre-pause partial tail in place.
      const rxIdx = pausedQueue.findIndex((item) => item && item.dir === "RX");
      if (rxIdx >= 0) {
        const before = pausedQueue.slice(0, rxIdx);
        for (const item of before) {
          if (item.no == null) item.no = nextNo();
          buffer.push(item);
        }
        const completed = pausedQueue[rxIdx];
        completeTransferTail({ pending, buffer, tail: nextTail, entry: completed });
        nextTail = null;
        startIdx = rxIdx + 1;
      } else {
        // Tail was explicitly cleared during pause even though only TX/SYS arrived.
        nextTail = updateTransferTail({ pending, buffer, tail: nextTail, partial: null, nextNo });
      }
    }
    for (let i = startIdx; i < pausedQueue.length; i++) {
      const item = pausedQueue[i];
      if (!item) continue;
      if (item.no == null) item.no = nextNo();
      buffer.push(item);
    }
  } else if (nextTail && completedTail) {
    nextTail = updateTransferTail({ pending, buffer, tail: nextTail, partial: null, nextNo });
  }

  // Drain any entries staged into `pending` (e.g. if `completeTransferTail` fell back to pending).
  if (pending.length) {
    for (const item of pending) {
      if (item.no == null) item.no = nextNo();
      buffer.push(item);
    }
    pending.length = 0;
  }

  if (pausedTail) {
    nextTail = updateTransferTail({ pending, buffer, tail: nextTail, partial: pausedTail, nextNo });
    if (pending.length) {
      for (const item of pending) buffer.push(item);
      pending.length = 0;
    }
  }

  if (buffer.length > maxRx) {
    const drop = buffer.length - maxRx;
    buffer.splice(0, drop);
    trimmed = true;
    if (nextTail && !buffer.includes(nextTail)) nextTail = null;
  }

  return { tail: nextTail, trimmed };
}

/**
 * Normalize embedded serial line endings before splitting into display rows:
 * - RT-Thread RT_DEVICE_FLAG_STREAM + "\r\n" emits "\r\r\n"
 * - LF+CR consoles emit "\n\r" (or split "\n" / "\r" across chunks)
 * Collapse CR+LF and LF+CR runs into single newlines and drop lone edge CRs
 * without fabricating blank rows.
 */
export function splitTransferLines(text) {
  const parts = String(text || "")
    .replace(/\r+\n/g, "\n")
    .replace(/\n\r+/g, "\n")
    .replace(/^\r+|\r+$/g, "")
    .replace(/\r+/g, "\n")
    .split("\n");
  if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * Format elapsed delta time between consecutive frames (`+0ms`, `+12ms`, `+1.45s`, `+2m03s`).
 */
export function formatDeltaMs(deltaMs) {
  const n = Number(deltaMs);
  if (!Number.isFinite(n) || n < 0) return "+0ms";
  const ms = Math.round(n);
  if (ms < 1000) return `+${ms}ms`;
  if (ms < 60_000) return `+${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `+${m}m${String(s).padStart(2, "0")}s`;
}

/**
 * Split a single transport frame into lines WITHOUT swallowing genuine blank lines,
 * while preserving each line's original line-ending token (`\r\n` / `\n` / `\r` / "")
 * so optional control-character visualization can reveal exact CR/LF framing.
 */
export function splitTransferFrameLines(text) {
  const s = String(text ?? "");
  if (!s) return [];
  const out = [];
  let start = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\r" || ch === "\n") {
      let eolEnd = i + 1;
      let eol = ch;
      if (ch === "\r") {
        // Collapse RT-Thread `\r\r\n` into one logical newline token while keeping raw token info.
        let j = i;
        while (j < s.length && s[j] === "\r") j++;
        if (j < s.length && s[j] === "\n") {
          eolEnd = j + 1;
          // Also absorb trailing single `\r` in `\r\n\r` consoles.
          if (eolEnd < s.length && s[eolEnd] === "\r" && s[eolEnd + 1] !== "\n") {
            eolEnd++;
          }
          eol = s.slice(i, eolEnd);
        } else {
          eolEnd = j;
          eol = s.slice(i, eolEnd);
        }
      } else if (s[i + 1] === "\r") {
        // LF+CR (`\n\r`) console output.
        let j = i + 1;
        while (j < s.length && s[j] === "\r" && s[j + 1] !== "\n") j++;
        eolEnd = j;
        eol = s.slice(i, eolEnd);
      }
      out.push({ text: s.slice(start, i), eol });
      start = eolEnd;
      i = eolEnd;
    } else {
      i++;
    }
  }
  if (start < s.length) {
    out.push({ text: s.slice(start), eol: "" });
  }
  return out;
}

const C0_GLYPHS = [
  "␀", "␁", "␂", "␃", "␄", "␅", "␆", "␇",
  "␈", "␉", "␊", "␋", "␌", "␍", "␎", "␏",
  "␐", "␑", "␒", "␓", "␔", "␕", "␖", "␗",
  "␘", "␙", "␚", "␛", "␜", "␝", "␞", "␟",
];

function escapeHtmlLite(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

export function formatVisibleEol(eol) {
  let out = "";
  for (const ch of String(eol || "")) {
    if (ch === "\r") out += "␍";
    else if (ch === "\n") out += "␊";
    else out += escapeHtmlLite(ch);
  }
  return out;
}

/**
 * Render control characters (NUL, TAB, C0, DEL) and optional EOL markers visibly in plain text
 * (returns escaped HTML with `<span class="rx-ctrl">` badges).
 */
export function renderVisibleControlsHtml(text, eol = "") {
  let out = "";
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20) {
      out += `<span class="rx-ctrl">${C0_GLYPHS[code]}</span>`;
    } else if (code === 0x7f) {
      out += `<span class="rx-ctrl">␡</span>`;
    } else {
      out += escapeHtmlLite(s[i]);
    }
  }
  if (eol) {
    out += `<span class="rx-ctrl rx-eol">${formatVisibleEol(eol)}</span>`;
  } else if (!s) {
    out += `<span class="rx-ctrl rx-blank-mark">⏎</span>`;
  }
  return out;
}

/**
 * Build deterministic raw-packet lines for "原始报文比对" (Raw Packet Diff):
 * - Separates timestamp `[HH:MM:SS.mmm]` from direction `[TX]` / `[RX]` / `[SYS]` so ignoring
 *   timestamps NEVER flattens local TX vs remote RX;
 * - Preserves genuine blank lines, explicit CR/LF tokens (`␍`/`␊`), and raw HEX bytes;
 * - Independent of viewport soft-wrap (diff counts never change when toggling wrap).
 */
export function formatRawPacketLines(entries, {
  fmtTs = () => "",
  decode = (e) => String(e?.text ?? ""),
} = {}) {
  const out = [];
  for (const e of entries || []) {
    const dir = e?.dir === "TX" ? "TX" : e?.dir === "SYS" ? "SYS" : "RX";
    const ts = fmtTs ? fmtTs(e.ts_ms) : "";
    const head = ts ? `[${ts}] [${dir}] ` : `[${dir}] `;
    const rawText = String(decode(e) ?? "");
    const hex = String(e?.hex || "").trim();
    const lines = splitTransferFrameLines(rawText);
    if (!lines.length) {
      const suffix = hex ? ` | HEX: ${hex}` : "";
      // A literal "(empty)" is payload, so a zero-byte frame has only the direction prefix.
      out.push(head + suffix);
      continue;
    }
    lines.forEach((seg, idx) => {
      const visible = [...seg.text].map((ch) => {
        const code = ch.charCodeAt(0);
        if (code < 0x20) return C0_GLYPHS[code];
        if (code === 0x7f) return "␡";
        return ch;
      }).join("");
      const eolMark = formatVisibleEol(seg.eol);
      const prefix = idx === 0 ? head : `[${dir} ·] `;
      const hexTail = idx === 0 && hex ? `  |  ${hex}` : "";
      out.push(`${prefix}${visible}${eolMark}${hexTail}`);
    });
  }
  return out;
}
