/**
 * Small VT-style terminal model used by the ASCII interaction view.
 *
 * The model intentionally keeps completed output as scrollback. Erase-in-display
 * and erase-in-line operations only modify rows that belong to the current
 * screen, so a shell's BS + CSI J redraw cannot wipe an entire debug session.
 */

const DEFAULT_SCREEN_ROWS = 24;
const DEFAULT_TAB_STOP = 4;
const MAX_TERM_LINES = 5000;
const MAX_TERM_COLS = 4096;

export function termNew() {
  return {
    lines: [""], row: 0, col: 0, top: 0, screenRows: DEFAULT_SCREEN_ROWS,
    applicationCursor: false, bracketedPaste: false, cursorVisible: true, pendingEsc: "",
  };
}

function clampScrollback(st) {
  if (st.lines.length <= MAX_TERM_LINES) return;
  const drop = st.lines.length - MAX_TERM_LINES;
  st.lines.splice(0, drop);
  st.row = Math.max(0, st.row - drop);
  st.top = Math.max(0, st.top - drop);
}

function ensureRow(st, row) {
  while (st.lines.length <= row) st.lines.push("");
}

function lineAt(st, row = st.row) {
  ensureRow(st, row);
  return st.lines[row] ?? "";
}

function screenRows(st, fallback = DEFAULT_SCREEN_ROWS) {
  return Math.max(1, Number(st.screenRows) || fallback);
}

function syncScroll(st) {
  const bottom = st.top + screenRows(st) - 1;
  if (st.row > bottom) st.top = st.row - screenRows(st) + 1;
}

function eraseLine(st, mode) {
  const line = lineAt(st);
  if (mode === 2) {
    st.lines[st.row] = "";
    return;
  }
  if (mode === 1) {
    const end = Math.min(line.length, st.col + 1);
    st.lines[st.row] = " ".repeat(end) + line.slice(end);
    return;
  }
  // ECMA-48 default (0): erase the cursor cell and everything to its right.
  st.lines[st.row] = line.slice(0, st.col);
}

function eraseDisplay(st, mode, screenRows = DEFAULT_SCREEN_ROWS) {
  const top = st.top;
  if (mode === 2 || mode === 3) {
    const keep = Math.max(top, st.row);
    ensureRow(st, keep);
    for (let row = top; row <= keep; row++) st.lines[row] = "";
    // 裁掉光标以下由旧屏幕撑出的空行，避免清屏后提示符被 23 行空白顶到视野外
    st.lines.length = keep + 1;
    return;
  }
  if (mode === 1) {
    for (let row = top; row < st.row; row++) st.lines[row] = "";
    const line = lineAt(st);
    const end = Math.min(line.length, st.col + 1);
    st.lines[st.row] = " ".repeat(end) + line.slice(end);
    return;
  }
  // ECMA-48 default (0): erase from the cursor to the end of the display.
  // Rows above the cursor are completed scrollback and must remain untouched.
  st.lines[st.row] = lineAt(st).slice(0, st.col);
  st.lines.length = st.row + 1;
}

function eraseChars(st, count) {
  const line = lineAt(st);
  if (st.col >= line.length) return;
  const end = Math.min(line.length, st.col + Math.min(count, MAX_TERM_COLS));
  const erased = line.slice(st.col, end).replace(/[^\r\n]/g, " ");
  st.lines[st.row] = line.slice(0, st.col) + erased + line.slice(end);
}

function deleteChars(st, count) {
  const line = lineAt(st);
  if (st.col >= line.length) return;
  st.lines[st.row] = line.slice(0, st.col) + line.slice(st.col + Math.min(count, MAX_TERM_COLS));
}

function insertChars(st, count) {
  const line = lineAt(st);
  const pad = Math.min(count, Math.max(0, MAX_TERM_COLS - st.col));
  st.lines[st.row] = (line.slice(0, st.col) + " ".repeat(pad) + line.slice(st.col)).slice(0, MAX_TERM_COLS);
}

function param(params, index, fallback) {
  const value = params[index];
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function termPut(st, ch) {
  if (ch === "\n") {
    st.row += 1;
    st.col = 0;
    ensureRow(st, st.row);
    clampScrollback(st);
    syncScroll(st);
    return;
  }
  if (ch === "\r") {
    st.col = 0;
    return;
  }
  if (ch === "\b") {
    if (st.col > 0) st.col -= 1;
    return;
  }
  if (ch === "\t") {
    const n = DEFAULT_TAB_STOP - (st.col % DEFAULT_TAB_STOP);
    for (let i = 0; i < n; i++) termPut(st, " ");
    return;
  }
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return;

  const line = lineAt(st);
  const col = Math.min(st.col, MAX_TERM_COLS - 1);
  st.lines[st.row] = col < line.length
    ? line.slice(0, col) + ch + line.slice(col + 1)
    : line + " ".repeat(col - line.length) + ch;
  st.col = Math.min(col + 1, MAX_TERM_COLS - 1);
}

function termPutRun(st, run) {
  const col = Math.min(st.col, MAX_TERM_COLS - 1);
  if (col + run.length > MAX_TERM_COLS - 1) {
    for (let k = 0; k < run.length; k++) termPut(st, run[k]);
    return;
  }
  const line = lineAt(st);
  if (col >= line.length) {
    st.lines[st.row] = col > line.length
      ? line + " ".repeat(col - line.length) + run
      : line + run;
  } else {
    st.lines[st.row] = line.slice(0, col) + run + line.slice(col + run.length);
  }
  st.col = col + run.length;
}

export function termFeed(st, text, options = {}) {
  const screenRows = Math.max(1, Number(options.screenRows) || DEFAULT_SCREEN_ROWS);
  st.screenRows = screenRows;
  const input = (st.pendingEsc || "") + String(text || "");
  st.pendingEsc = "";
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch !== "\u001b") {
      const code = ch.charCodeAt(0);
      if (code >= 0x20 && code !== 0x7f) {
        let end = i + 1;
        while (end < input.length) {
          const c = input.charCodeAt(end);
          if (c < 0x20 || c === 0x7f) break;
          end += 1;
        }
        termPutRun(st, input.slice(i, end));
        i = end;
        continue;
      }
      termPut(st, ch);
      i += 1;
      continue;
    }

    const rest = input.slice(i);
    // Incomplete ESC sequence at chunk boundary: buffer for next chunk.
    if (rest.length === 1) {
      st.pendingEsc = rest;
      break;
    }
    if (rest[1] === "]") {
      // OSC (window title etc.): wait for BEL or ST if split across chunks (bounded to 4KB).
      const osc = /^\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/.exec(rest);
      if (osc) {
        i += osc[0].length;
        continue;
      }
      if (rest.length < 4096 && !/\u0007|\u001b\\/.test(rest)) {
        st.pendingEsc = rest;
        break;
      }
      i += 2;
      continue;
    }
    if (rest[1] === "[") {
      // CSI supports an empty parameter list and private/intermediate bytes.
      const m = /^\u001b\[([0-9;?><!]*)[ -/]*([@-~])/.exec(rest);
      if (!m) {
        // Still accumulating CSI parameters/intermediates at end of chunk?
        if (/^\u001b\[[0-9;?><! -/]*$/.test(rest) && rest.length < 128) {
          st.pendingEsc = rest;
          break;
        }
        i += 2;
        continue;
      }

      const privateSeq = /[?><!]/.test(m[1]);
      const params = m[1] === "" ? [] : m[1].split(";").map((p) => Number.parseInt(p, 10) || 0);
      const n = param(params, 0, 1);
      if (privateSeq) {
        if (m[2] === "h" || m[2] === "l") {
          const enabled = m[2] === "h";
          for (const mode of m[1].replace(/[?><!]/g, "").split(";").map(Number)) {
            if (mode === 1) st.applicationCursor = enabled;
            else if (mode === 25) st.cursorVisible = enabled;
            else if (mode === 2004) st.bracketedPaste = enabled;
          }
        }
      } else {
        switch (m[2]) {
          case "A":
            st.row = Math.max(st.top, st.row - n);
            break;
          case "B":
            st.row = Math.min(st.top + screenRows - 1, st.row + n);
            ensureRow(st, st.row);
            break;
          case "C":
            st.col = Math.min(MAX_TERM_COLS - 1, st.col + n);
            break;
          case "D":
            st.col = Math.max(0, st.col - n);
            break;
          case "E":
            st.row = Math.min(st.top + screenRows - 1, st.row + n);
            st.col = 0;
            ensureRow(st, st.row);
            break;
          case "F":
            st.row = Math.max(st.top, st.row - n);
            st.col = 0;
            break;
          case "G":
            st.col = Math.min(MAX_TERM_COLS - 1, Math.max(0, n - 1));
            break;
          case "H":
          case "f":
            st.row = st.top + Math.min(screenRows - 1, Math.max(0, param(params, 0, 1) - 1));
            st.col = Math.min(MAX_TERM_COLS - 1, Math.max(0, param(params, 1, 1) - 1));
            ensureRow(st, st.row);
            clampScrollback(st);
            break;
          case "J":
            eraseDisplay(st, params[0] ?? 0, screenRows);
            break;
          case "K":
            eraseLine(st, params[0] ?? 0);
            break;
          case "P":
            deleteChars(st, n);
            break;
          case "X":
            eraseChars(st, n);
            break;
          case "@":
            insertChars(st, n);
            break;
          case "d":
            st.row = st.top + Math.min(screenRows - 1, Math.max(0, n - 1));
            ensureRow(st, st.row);
            clampScrollback(st);
            break;
          default:
            // SGR, cursor visibility, paste modes, device reports, etc. do not
            // alter the text grid.
            break;
        }
      }
      i += m[0].length;
      continue;
    }
    // Two-byte ESC sequence (e.g. ESC ( B, ESC =, ESC >): skip cleanly.
    if (rest[1] === "(" || rest[1] === ")") {
      if (rest.length < 3) { st.pendingEsc = rest; break; }
      i += 3;
      continue;
    }
    i += 2;
  }
}

export function termText(st, maxLines = 1000) {
  return st.lines.slice(-Math.max(1, maxLines)).join("\n");
}

function escapeTermHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

/**
 * Render the terminal grid as safe HTML with a live VT block cursor at (row, col).
 * At end-of-line the cursor uses an empty inline-block cell so copying textContent
 * never appends phantom trailing spaces.
 */
export function termHtml(st, maxLines = 1000) {
  const limit = Math.max(1, maxLines);
  const start = Math.max(0, st.lines.length - limit);
  const visible = st.lines.slice(start);
  const curRow = st.row - start;
  const showCursor = st.cursorVisible !== false && curRow >= 0 && curRow < visible.length;
  const out = new Array(visible.length);
  for (let r = 0; r < visible.length; r++) {
    const line = visible[r] ?? "";
    if (!showCursor || r !== curRow) {
      out[r] = escapeTermHtml(line);
      continue;
    }
    const col = Math.max(0, st.col);
    if (col < line.length) {
      const cp = line.codePointAt(col);
      const ch = cp != null ? String.fromCodePoint(cp) : line[col];
      out[r] = `${escapeTermHtml(line.slice(0, col))}<span class="term-cur" data-term-cursor="1">${escapeTermHtml(ch)}</span>${escapeTermHtml(line.slice(col + ch.length))}`;
    } else {
      const pad = col > line.length ? " ".repeat(col - line.length) : "";
      out[r] = `${escapeTermHtml(line)}${pad}<span class="term-cur term-cur-eol" data-term-cursor="1"></span>`;
    }
  }
  return out.join("\n");
}

export function termModes(st) {
  return {
    applicationCursor: !!st.applicationCursor,
    bracketedPaste: !!st.bracketedPaste,
  };
}

const ECHO_WIN_MS = 500;

/* 本地回显与设备回显的严格前缀去重：
 *  - 默认关闭 local-echo 时，完全绕过去重逻辑，零额外分配直接送入终端状态机；
 *  - 开启 local-echo 时，仅当紧随其后的 RX 开头严格按顺序匹配刚发出的字符（ECHO_WIN_MS 内）
 *    才视为重复回显并吃掉；一旦遇到不匹配字符即判定为设备真实响应，立即清空待匹配队列，
 *    绝不会从后续真实输出中间（例如 `file_list.txt`）乱吃字母。 */
export function stripLeadingEcho(text, ts, mine) {
  let start = mine.head;
  while (start < mine.items.length && ts - mine.items[start].ts > ECHO_WIN_MS) start++;
  mine.head = start;
  if (start >= mine.items.length) {
    mine.items.length = 0;
    mine.head = 0;
    return text;
  }
  let i = 0;
  while (i < text.length && mine.head < mine.items.length) {
    const ch = text[i];
    if (ch === mine.items[mine.head].ch && ts - mine.items[mine.head].ts <= ECHO_WIN_MS) {
      mine.head++;
      i++;
      continue;
    }
    mine.items.length = 0;
    mine.head = 0;
    break;
  }
  if (mine.head >= mine.items.length) {
    mine.items.length = 0;
    mine.head = 0;
  }
  return i > 0 ? text.slice(i) : text;
}

function cloneTermState(st) {
  return {
    lines: st.lines.slice(),
    row: st.row,
    col: st.col,
    top: st.top,
    screenRows: st.screenRows,
    applicationCursor: st.applicationCursor,
    bracketedPaste: st.bracketedPaste,
    cursorVisible: st.cursorVisible,
    pendingEsc: st.pendingEsc,
  };
}

function feedEntry(st, entry, text, localEcho, mine) {
  if (entry.dir === "TX") {
    if (!localEcho) return;
    const ts = entry.ts_ms || 0;
    termFeed(st, text);
    for (const ch of text) mine.items.push({ ch, ts });
    return;
  }
  if (entry.dir === "RX") {
    termFeed(st, localEcho ? stripLeadingEcho(text, entry.ts_ms || 0, mine) : text);
    return;
  }
  termFeed(st, text);
  if (!text.endsWith("\n")) termFeed(st, "\r\n");
}

function isMutableEntry(entry) {
  return !!entry && (
    entry.partial
    || entry.awaitingAck
    || (entry.dir === "TX" && entry.interactive && !/[\r\n\u0003]$/.test(entry.text || ""))
  );
}

/**
 * Incremental terminal renderer: caches committed immutable history entries in `baseSt`
 * so each live keystroke / `link://tail` update only replays the 1-2 active tail entries
 * instead of replaying the full 2000-entry scrollback from scratch.
 */
export function createTermRenderer() {
  let cacheKey = "";
  let baseSt = termNew();
  let baseMine = null;
  let committed = [];

  const reset = (key = "", localEcho = false) => {
    cacheKey = key;
    baseSt = termNew();
    baseMine = localEcho ? { items: [], head: 0 } : null;
    committed = [];
  };

  return {
    reset() {
      reset("", false);
    },
    render(entries, options = {}) {
      const localEcho = !!options.localEcho;
      const key = String(options.key ?? (localEcho ? "1" : "0"));
      const decode = options.decode || ((e) => String(e?.text ?? ""));
      const maxLines = options.maxLines ?? 1000;
      const list = entries || [];

      const prefixValid = key === cacheKey
        && list.length >= committed.length
        && (committed.length === 0
          || (list[0] === committed[0] && list[committed.length - 1] === committed[committed.length - 1]));

      if (!prefixValid) reset(key, localEcho);

      let idx = committed.length;
      while (idx < list.length && !isMutableEntry(list[idx])) {
        const entry = list[idx];
        feedEntry(baseSt, entry, decode(entry), localEcho, baseMine);
        committed.push(entry);
        idx += 1;
      }

      let activeSt = baseSt;
      if (idx < list.length) {
        activeSt = cloneTermState(baseSt);
        const tailMine = localEcho
          ? { items: baseMine.items.slice(baseMine.head), head: 0 }
          : null;
        for (let i = idx; i < list.length; i++) {
          const entry = list[i];
          feedEntry(activeSt, entry, decode(entry), localEcho, tailMine);
        }
      }

      return {
        html: termHtml(activeSt, maxLines),
        text: termText(activeSt, maxLines),
        modes: termModes(activeSt),
        row: activeSt.row,
        col: activeSt.col,
        cursorVisible: activeSt.cursorVisible !== false,
      };
    },
  };
}
