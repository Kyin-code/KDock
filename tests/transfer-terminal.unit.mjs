import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createAsciiHistory, loadAsciiHistory, saveAsciiHistory } from "../src/ascii-history.js";
import {
  appendAsciiTxEntry,
  clearTransferEntries,
  completeTransferTail,
  createLiveTimestampGuard,
  formatHexDump,
  joinTransferHex,
  splitTransferLines,
  updateTransferTail,
} from "../src/transfer-log.js";
import { EN } from "../src/locales/en.js";
import { translateTransportText } from "../src/transport-i18n.js";
import { termFeed, termModes, termNew, termText } from "../src/terminal.js";
import { terminalKeySequence, terminalPastePayload } from "../src/terminal-keys.js";

const mainSource = await readFile(new URL("../src/main.js", import.meta.url), "utf8");
assert.doesNotMatch(
  mainSource,
  /local-echo["']\)\.checked\s*=\s*true/,
  "entering ASCII mode must not silently enable local echo",
);

function feed(text) {
  const state = termNew();
  termFeed(state, text);
  return state;
}

{
  const state = feed("abc\b\u001b[J");
  assert.equal(termText(state), "ab", "BS + CSI J must erase only from the cursor");
}

{
  const state = feed("line1\nline2\b\u001b[J");
  assert.equal(termText(state), "line1\nline", "default CSI J must preserve scrollback");
}

{
  const state = feed("abcdef\r\u001b[3C\u001b[K");
  assert.equal(termText(state), "abc", "CSI 0K erases from the cursor to line end");
}

{
  const state = feed("abcdef\r\u001b[3C\u001b[1K");
  assert.equal(termText(state), "    ef", "CSI 1K erases through the cursor without shifting text");
}

{
  const state = feed("abcdef\r\u001b[3C\u001b[2K");
  assert.equal(termText(state), "", "CSI 2K erases the whole line");
}

{
  const rows = Array.from({ length: 30 }, (_, i) => `row${i}`).join("\n");
  const state = feed(`${rows}\u001b[H\u001b[2J`);
  assert.match(termText(state), /^row0\nrow1\nrow2\nrow3\nrow4\nrow5/,
    "CSI 2J must keep completed scrollback above the visible screen");
}

{
  const state = feed("hello\r\u001b[2C\u001b[1P");
  assert.equal(termText(state), "helo", "CSI P deletes at the cursor");
}

{
  const state = feed("\u001b[?1h\u001b[?2004h");
  assert.deepEqual(termModes(state), { applicationCursor: true, bracketedPaste: true });
  termFeed(state, "\u001b[?1l\u001b[?2004l");
  assert.deepEqual(termModes(state), { applicationCursor: false, bracketedPaste: false });
}

{
  assert.equal(terminalKeySequence({ key: "ArrowUp" }), "\u001b[A");
  assert.equal(terminalKeySequence({ key: "ArrowDown" }, { applicationCursor: true }), "\u001bOB");
  assert.equal(terminalKeySequence({ key: "ArrowLeft", shiftKey: true }), "\u001b[1;2D");
  assert.equal(terminalKeySequence({ key: "Home" }), "\u001b[H");
  assert.equal(terminalKeySequence({ key: "End" }, { applicationCursor: true }), "\u001bOF");
  assert.equal(terminalKeySequence({ key: "Delete" }), "\u001b[3~");
  assert.equal(terminalKeySequence({ key: "PageUp" }), "\u001b[5~");
  assert.equal(terminalKeySequence({ key: "Tab", shiftKey: true }), "\u001b[Z");
  assert.equal(terminalKeySequence({ key: "c", ctrlKey: true }), "\u0003");
  assert.equal(terminalKeySequence({ key: "d", ctrlKey: true }), "\u0004");
  assert.equal(terminalKeySequence({ key: " ", ctrlKey: true }), "\u0000");
  assert.equal(terminalKeySequence({ key: "[", ctrlKey: true }), "\u001b");
  assert.equal(terminalKeySequence({ key: "x", altKey: true }), "\u001bx");
  assert.equal(terminalKeySequence({ key: "1", ctrlKey: true, altKey: true }), "", "Ctrl+Alt+digit belongs to app shortcuts, not terminal");
  assert.equal(terminalKeySequence({ key: "l", ctrlKey: true, altKey: true }), "", "Ctrl+Alt+letter belongs to app shortcuts, not terminal");
  assert.equal(terminalKeySequence({ key: "@", ctrlKey: true, altKey: true }), "@", "AltGr symbol still passes through");
  assert.equal(terminalKeySequence({ key: "F5" }), "\u001b[15~");
  assert.equal(terminalPastePayload("a\rb", { bracketedPaste: true }), "\u001b[200~a\rb\u001b[201~");
}

{
  const history = createAsciiHistory();
  history.commit("ifconfig -a");
  history.commit("ifconfig -a");
  assert.deepEqual(history.entries, ["ifconfig -a"], "duplicate adjacent commands are collapsed");
  assert.equal(history.previous("draft"), "ifconfig -a");
  assert.equal(history.next(), "draft");
}

{
  const history = createAsciiHistory(["one", "two"]);
  assert.equal(history.previous("current"), "two");
  assert.equal(history.previous("current"), "one");
  assert.equal(history.previous("current"), "one");
  assert.equal(history.next(), "two");
  assert.equal(history.next(), "current");
}

{
  const storage = new Map();
  const fake = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  saveAsciiHistory(fake, ["ls", "pwd", "pwd"]);
  assert.deepEqual(loadAsciiHistory(fake), ["ls", "pwd"]);
}

{
  const guard = createLiveTimestampGuard(() => 5000);
  assert.equal(guard(3000), 3000);
  assert.equal(guard(2999), 3000);
  assert.equal(guard(5001), 5001);
  assert.equal(guard(undefined), 5001);
}

{
  assert.deepEqual(formatHexDump("41 54 0D 0A"), [
    "00000000  41 54 0D 0A                                      |AT..|",
  ]);
  assert.equal(joinTransferHex("41 42", "43"), "41 42 43");
}

{
  const pending = [];
  const buffer = [];
  let no = 0;
  let tail = updateTransferTail({
    pending,
    buffer,
    tail: null,
    partial: { text: "RX part", ts_ms: 10 },
    nextNo: () => ++no,
  });
  pending.push({ dir: "TX", text: "next command", no: ++no, ts_ms: 11 });
  tail = updateTransferTail({
    pending,
    buffer,
    tail,
    partial: { text: "RX complete", ts_ms: 12 },
    nextNo: () => ++no,
  });
  const completed = completeTransferTail({
    pending,
    buffer,
    tail,
    entry: { dir: "RX", text: "RX complete\n", ts_ms: 12 },
  });
  assert.deepEqual(pending.map((entry) => entry.dir), ["RX", "TX"],
    "a completed RX line must stay before later TX log entries");
  assert.equal(completed.no, 1, "completing a tail must preserve its original sequence number");
  assert.equal(tail.text, "RX complete");
}

{
  const pending = [{ dir: "TX", text: "queued" }];
  const buffer = [{ dir: "RX", text: "visible" }];
  clearTransferEntries(pending, buffer);
  assert.deepEqual(pending, []);
  assert.deepEqual(buffer, []);
}

{
  const translate = (value) => EN[value] || value;
  assert.equal(
    translateTransportText("已连接 UDP 192.168.2.48:9001 <-> 192.168.2.178:23（本地端口 9001）", translate),
    "Connected to UDP 192.168.2.48:9001 <-> 192.168.2.178:23 (local port 9001)",
  );
  assert.equal(
    translateTransportText("[链路] 连接断了，1.5s 后重连（第 3 次）...", translate),
    "[Link] Connection lost; reconnecting in 1.5s (attempt 3)...",
  );
  assert.equal(
    translateTransportText("[会话] 已保存 12 行到 D:\\logs\\session.jsonl", translate),
    "[Session] Saved 12 lines to D:\\logs\\session.jsonl",
  );
  assert.equal(
    translateTransportText("读取失败: connection reset", translate),
    "Read failed: connection reset",
  );
  assert.equal(
    translateTransportText("历史记录…", translate),
    "History…",
  );
}

{
  const entries = [];
  assert.equal(appendAsciiTxEntry(entries, {
    dir: "TX", interactive: true, text: "i", hex: "69", ascii: "i", ts_ms: 10,
  }), false);
  assert.equal(appendAsciiTxEntry(entries, {
    dir: "TX", interactive: true, text: "p\r", hex: "70 0D", ascii: "p.", ts_ms: 11,
  }), true);
  assert.equal(appendAsciiTxEntry(entries, {
    dir: "TX", interactive: true, text: "x", hex: "78", ascii: "x", ts_ms: 12,
  }), false);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].text, "ip\r");
  assert.equal(entries[0].hex, "69 70 0D");
  assert.equal(entries[1].text, "x");
}

{
  // CSI 2J must trim trailing empty lines below the cursor, and huge CSI coords must be clamped.
  const rows = Array.from({ length: 30 }, (_, i) => `row${i}`).join("\n");
  const cleared = feed(`${rows}\u001b[H\u001b[2J$ `);
  assert.equal(cleared.lines.length, 7, "CSI 2J should not pad 23 blank lines below prompt");
  assert.equal(cleared.lines[6], "$ ");

  const huge = feed("\u001b[99999;99999Hx\u001b[99999@y");
  assert.ok(huge.lines.length <= 25, "huge CSI H row must be clamped to screenRows");
  assert.ok(huge.lines[huge.row].length <= 4096, "huge CSI H col / @ insert must be clamped");
}

{
  // RT-Thread RT_DEVICE_FLAG_STREAM ("\r\r\n"), LF+CR ("\n\r"), and lone CR must not fabricate blank lines.
  assert.deepEqual(
    splitTransferLines("build=Dec  8 2026\r\r\nI/main main: ok\r\r\n[main] tick=1000Hz\r\r\n"),
    ["build=Dec  8 2026", "I/main main: ok", "[main] tick=1000Hz"],
    "double-CR CRLF (\\r\\r\\n) must split as single newlines",
  );
  assert.deepEqual(
    splitTransferLines("a\n\rb\n\r\rc\n\r"),
    ["a", "b", "c"],
    "LF+CR (\\n\\r) must split as single newlines",
  );
  assert.deepEqual(
    splitTransferLines("a\r\n\rb\r\r\n\rc\r\r\n"),
    ["a", "b", "c"],
    "CR+LF+CR sequences must collapse to one newline",
  );
  assert.deepEqual(
    splitTransferLines("\rleading\r\n"),
    ["leading"],
    "leading CR must not create a blank line",
  );
  assert.deepEqual(
    splitTransferLines("AT\rOK\r"),
    ["AT", "OK"],
    "CR-only streams still split between lines without trailing empty rows",
  );
  assert.deepEqual(
    splitTransferLines("\r"),
    [""],
    "lone CR normalizes to empty",
  );
  assert.deepEqual(
    splitTransferLines("a\r\n\r\nb\r\n"),
    ["a", "", "b"],
    "genuine double CRLF remains distinguishable from \\r\\r\\n",
  );
  assert.deepEqual(
    splitTransferLines("a\n\r\nb\r\n"),
    ["a", "", "b"],
    "LF followed by CRLF preserves the blank line between them",
  );
  assert.match(
    mainSource,
    /entryLines\(e\)\.filter\(Boolean\)\.map\(/,
    "lineRows must not stamp timestamp/direction prefixes onto empty lines",
  );
}

console.log(JSON.stringify({ ok: true, terminal: "VT erase semantics", asciiHistory: true }));
