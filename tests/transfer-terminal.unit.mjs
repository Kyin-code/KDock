import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createAsciiHistory, loadAsciiHistory, saveAsciiHistory } from "../src/ascii-history.js";
import {
  appendAsciiTxEntry,
  clearTransferEntries,
  completeTransferTail,
  createLiveTimestampGuard,
  flushPausedTransferQueue,
  formatDeltaMs,
  formatHexDump,
  formatRawPacketLines,
  joinTransferHex,
  recordPausedTransferData,
  recordPausedTransferTail,
  renderVisibleControlsHtml,
  resolveSlotClearAction,
  splitTransferFrameLines,
  splitTransferLines,
  updateTransferTail,
} from "../src/transfer-log.js";
import { EN } from "../src/locales/en.js";
import { translateTransportText } from "../src/transport-i18n.js";
import { createTermRenderer, termFeed, termHtml, termModes, termNew, termText } from "../src/terminal.js";
import { classifyConnectionError } from "../src/notify.js";
import {
  createPrefsStore,
  migrateUiPrefs,
  PREFS_SCHEMA_VERSION,
  readGlobalAsciiDefault,
  readStoredTransferPrefs,
  resolveEffectiveAsciiMode,
  sanitizeTransferPrefs,
  writeGlobalAsciiDefault,
  writeStoredTransferPrefs,
} from "../src/transfer-prefs.js";
import { terminalKeySequence, terminalPastePayload } from "../src/terminal-keys.js";
import { createAsciiRawQueue, createTransferEnterGuard } from "../src/transfer-raw-queue.js";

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
  // Terminal HTML cursor placement, escaping, and DECTCEM (?25l / ?25h) visibility.
  const eol = feed("msh >");
  assert.equal(
    termHtml(eol),
    'msh &gt;<span class="term-cur term-cur-eol" data-term-cursor="1"></span>',
    "EOL cursor renders after prompt with escaped HTML",
  );

  const mid = feed("msh >help\u001b[2D");
  assert.equal(
    termHtml(mid),
    'msh &gt;he<span class="term-cur" data-term-cursor="1">l</span>p',
    "ArrowLeft / CSI D places block cursor over the target character",
  );

  const bs = feed("abc\b");
  assert.equal(
    termHtml(bs),
    'ab<span class="term-cur" data-term-cursor="1">c</span>',
    "BS moves cursor onto the previous character",
  );

  const pastEol = feed("hi\u001b[3C");
  assert.equal(
    termHtml(pastEol),
    'hi   <span class="term-cur term-cur-eol" data-term-cursor="1"></span>',
    "CSI C past EOL pads spaces up to cursor column",
  );

  const hidden = feed("wait\u001b[?25l");
  assert.equal(termHtml(hidden), "wait", "DECTCEM ?25l hides cursor");
  termFeed(hidden, "\u001b[?25h");
  assert.match(termHtml(hidden), /data-term-cursor="1"/, "DECTCEM ?25h restores cursor");

  const xss = feed("<script>\u001b[8D");
  assert.equal(
    termHtml(xss),
    '<span class="term-cur" data-term-cursor="1">&lt;</span>script&gt;',
    "HTML metacharacters under and around cursor are escaped",
  );
}

{
  // Incremental terminal renderer must match fresh full replay across tail updates,
  // local echo deduplication, buffer trimming, and clearing.
  const incremental = createTermRenderer();
  const fullReplay = (entries, localEcho) => {
    const fresh = createTermRenderer();
    return fresh.render(entries, { localEcho, key: `full:${localEcho ? 1 : 0}` });
  };

  const buf = [
    { dir: "SYS", ts_ms: 1, text: "已连接 COM3" },
    { dir: "RX", ts_ms: 10, text: "msh >" },
  ];
  let r1 = incremental.render(buf, { localEcho: false, key: "0:0:utf-8" });
  let f1 = fullReplay(buf, false);
  assert.equal(r1.html, f1.html);
  assert.equal(r1.col, 5);

  // Live partial tail grows character-by-character without invalidating base state.
  const tail = { dir: "RX", ts_ms: 20, text: "h", partial: true };
  buf.push(tail);
  assert.equal(incremental.render(buf, { localEcho: false, key: "0:0:utf-8" }).html, fullReplay(buf, false).html);
  tail.text = "help\u001b[2D";
  r1 = incremental.render(buf, { localEcho: false, key: "0:0:utf-8" });
  f1 = fullReplay(buf, false);
  assert.equal(r1.html, f1.html);
  assert.equal(r1.col, 7);

  // Completing tail in place commits cleanly.
  buf[buf.length - 1] = { dir: "RX", ts_ms: 25, text: "help\r\n" };
  buf.push({ dir: "RX", ts_ms: 30, text: "msh >" });
  assert.equal(incremental.render(buf, { localEcho: false, key: "0:0:utf-8" }).html, fullReplay(buf, false).html);

  // Sliding-window trim drops front element and rebuilds cleanly.
  const trimmed = buf.slice(1);
  assert.equal(incremental.render(trimmed, { localEcho: false, key: "0:0:utf-8" }).html, fullReplay(trimmed, false).html);

  // Local echo + open interactive TX entry must stay accurate while mutating.
  const echoBuf = [
    { dir: "RX", ts_ms: 100, text: "msh >" },
    { dir: "TX", ts_ms: 110, text: "ls", interactive: true },
    { dir: "RX", ts_ms: 120, text: "ls", partial: true },
  ];
  assert.equal(
    incremental.render(echoBuf, { localEcho: true, key: "1:0:utf-8" }).text,
    "msh >ls",
    "local echo deduplicates matching RX echo in incremental mode",
  );
  echoBuf[1].text = "ls -l";
  echoBuf[2].text = "ls -l";
  assert.equal(
    incremental.render(echoBuf, { localEcho: true, key: "1:0:utf-8" }).text,
    fullReplay(echoBuf, true).text,
  );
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
  // Phase 2A frame-first rendering: splitTransferFrameLines preserves genuine blank lines & EOL tokens,
  // while lineRows stamps timestamps/direction only on i === 0 and indents continuation rows (.rx-cont).
  assert.deepEqual(
    splitTransferFrameLines("a\r\n\r\nb\r\n"),
    [
      { text: "a", eol: "\r\n" },
      { text: "", eol: "\r\n" },
      { text: "b", eol: "\r\n" },
    ],
    "splitTransferFrameLines must preserve genuine internal blank lines and EOL tokens",
  );
  assert.deepEqual(
    splitTransferFrameLines("\r\n"),
    [{ text: "", eol: "\r\n" }],
    "standalone blank line frame must not be swallowed",
  );
  assert.equal(formatDeltaMs(0), "+0ms");
  assert.equal(formatDeltaMs(42), "+42ms");
  assert.equal(formatDeltaMs(1500), "+1.50s");
  assert.equal(formatDeltaMs(125000), "+2m05s");
  assert.match(renderVisibleControlsHtml("AT\0", "\r\n"), /␀.*␍␊/, "visible control mode must reveal NUL and CRLF");
  assert.match(
    mainSource,
    /const frameLines = splitTransferFrameLines\(rawText\);[\s\S]{0,650}if \(i === 0\) \{\s*return logRowHtml\(no, pfx \+ html/,
    "lineRows must use splitTransferFrameLines and stamp timestamp/direction prefix only on the first row (i === 0)",
  );
  assert.match(
    mainSource,
    /class="rxline rx-cont/,
    "multi-line continuation rows must render indented .rx-cont without duplicating timestamps",
  );
}

{
  // Transfer prefs sanitization and cross-update persistence via ui_prefs_get/ui_prefs_set.
  const clean = sanitizeTransferPrefs({
    mode: "tcp_client",
    port: "COM7",
    baud: 921600,
    baudCustom: true,
    dtr: false,
    rts: true,
    tcpClientHost: "10.0.0.8",
    tcpClientPort: 8080,
    sshHost: "192.168.1.50",
    sshUser: "root",
    sshPass: "secret-must-not-persist",
    showTs: false,
    rxMode: "hex",
    encoding: "gbk",
    rxFraming: "idle",
    rxGap: 50,
    lineEnding: "lf",
    localEcho: true,
  });
  assert.equal(clean.mode, "tcp_client");
  assert.equal(clean.port, "COM7");
  assert.equal(clean.baud, 921600);
  assert.equal(clean.showTs, false);
  assert.equal(clean.rxMode, "hex");
  assert.equal(clean.rxGap, "50");
  assert.equal("sshPass" in clean, false, "SSH password must never be saved in transfer prefs");

  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
  };
  let backendPrefs = { theme: "dark", transfer: clean };
  const store = createPrefsStore({
    invoke: async (cmd, args) => {
      if (cmd === "ui_prefs_get") return backendPrefs;
      if (cmd === "ui_prefs_set") { backendPrefs = args.prefs; return null; }
      return null;
    },
    getLang: () => "zh",
    getBaud: () => 921600,
    uiFontCustomPrefix: "custom:",
    sanitizeUiFontName: (x) => x,
    applyTheme: () => {},
    applyScheme: () => {},
    applyLang: () => {},
    applyUiScale: () => {},
    syncUiScaleControls: () => {},
    storage: fakeStorage,
  });
  await store.load();
  const restored = readStoredTransferPrefs(fakeStorage);
  assert.equal(restored.port, "COM7", "transfer prefs from backend ui-prefs.json must hydrate localStorage on update");
  assert.equal(restored.baud, 921600);
  assert.equal(restored.showTs, false);
  writeStoredTransferPrefs({ ...restored, baud: 460800 }, fakeStorage);
  store.save();
  assert.equal(backendPrefs.transfer.baud, 460800, "saving prefs must persist transfer settings back to ui-prefs.json");
}

{
  // Issue #9: ASCII mode scope sanitization, global/custom resolution, schema migration & unknown field preservation.
  const followClean = sanitizeTransferPrefs({ mode: "serial", asciiScope: "follow", asciiMode: true });
  assert.equal(followClean.asciiScope, "follow");
  assert.equal("asciiMode" in followClean, false, "follow scope must not write a per-transfer asciiMode override");

  const customClean = sanitizeTransferPrefs({ mode: "serial", asciiScope: "custom", asciiMode: true });
  assert.equal(customClean.asciiScope, "custom");
  assert.equal(customClean.asciiMode, true);

  const legacyMigrated = sanitizeTransferPrefs({ mode: "serial", port: "COM7", asciiMode: true });
  assert.equal(legacyMigrated.asciiScope, "custom", "legacy boolean asciiMode must migrate to custom scope");
  assert.equal(legacyMigrated.asciiMode, true);

  assert.equal(resolveEffectiveAsciiMode({ asciiScope: "follow" }, true), true);
  assert.equal(resolveEffectiveAsciiMode({ asciiScope: "follow" }, false), false);
  assert.equal(resolveEffectiveAsciiMode({ asciiScope: "custom", asciiMode: false }, true), false);
  assert.equal(resolveEffectiveAsciiMode({ asciiScope: "custom", asciiMode: true }, false), true);
  assert.equal(resolveEffectiveAsciiMode({}, true), true);

  // Schema migration (v1 -> v2) + preservation of unknown/future fields across save.
  const { prefs: migrated, extras, migrated: didMigrate } = migrateUiPrefs({
    theme: "dark",
    asciiMode: true,
    futureExperiment: { enabled: true, level: 3 },
    transfer: { mode: "serial", port: "COM7", asciiMode: false },
    transferTabs: {
      version: 1,
      nextId: 3,
      activeId: 1,
      tabs: [
        { id: 1, alias: "", prefs: { mode: "serial", port: "COM7", asciiMode: true } },
        { id: 2, alias: "", prefs: { mode: "ssh", asciiScope: "follow", asciiMode: true } },
      ],
    },
  });
  assert.equal(didMigrate, true);
  assert.equal(migrated.prefsVersion, PREFS_SCHEMA_VERSION);
  assert.equal(migrated.asciiDefault, true, "legacy top-level asciiMode migrates to asciiDefault");
  assert.equal("asciiMode" in migrated, false);
  assert.deepEqual(extras, { futureExperiment: { enabled: true, level: 3 } });
  assert.equal(migrated.transfer.asciiScope, "custom");
  assert.equal(migrated.transfer.asciiMode, false);
  assert.equal(migrated.transferTabs.tabs[0].prefs.asciiScope, "custom");
  assert.equal(migrated.transferTabs.tabs[0].prefs.asciiMode, true);
  assert.equal(migrated.transferTabs.tabs[1].prefs.asciiScope, "follow");
  assert.equal("asciiMode" in migrated.transferTabs.tabs[1].prefs, false);

  // Simulated app update: localStorage starts wiped, backend ui-prefs.json has v1 data + unknown field.
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
  };
  let backendPrefs = {
    asciiDefault: true,
    futureFlag: "keep-me",
    transfer: { mode: "serial", port: "COM5", asciiScope: "custom", asciiMode: false },
  };
  let appliedDefault = null;
  const store = createPrefsStore({
    invoke: async (cmd, args) => {
      if (cmd === "ui_prefs_get") return backendPrefs;
      if (cmd === "ui_prefs_set") { backendPrefs = args.prefs; return null; }
      return null;
    },
    getLang: () => "zh",
    getBaud: () => 115200,
    uiFontCustomPrefix: "custom:",
    sanitizeUiFontName: (x) => x,
    applyTheme: () => {},
    applyScheme: () => {},
    applyLang: () => {},
    applyUiScale: () => {},
    syncUiScaleControls: () => {},
    applyAsciiDefault: (on) => { appliedDefault = on; },
    storage: fakeStorage,
  });
  await store.load();
  assert.equal(appliedDefault, true, "global asciiDefault must hydrate on startup/update");
  assert.equal(readGlobalAsciiDefault(fakeStorage), true);
  assert.equal(backendPrefs.prefsVersion, PREFS_SCHEMA_VERSION);
  assert.equal(backendPrefs.futureFlag, "keep-me", "unrecognized top-level keys must be preserved on save");

  writeGlobalAsciiDefault(false, fakeStorage);
  store.save();
  assert.equal(backendPrefs.asciiDefault, false);
  assert.equal(backendPrefs.futureFlag, "keep-me", "subsequent saves must still preserve unknown keys");
}

{
  // Connection error classifier must distinguish busy port warnings vs fatal errors.
  const busy = classifyConnectionError("打开 COM7 失败: Access is denied（端口可能正被其他串口软件或 IDE 占用）");
  assert.equal(busy.level, "warn");
  assert.equal(busy.title, "串口被占用");
  assert.equal(busy.suggestRefreshPorts, true);

  const missing = classifyConnectionError("打开 COM9 失败: 系统找不到指定的文件");
  assert.equal(missing.level, "warn");
  assert.equal(missing.title, "串口不可用");
  assert.equal(missing.suggestRefreshPorts, true);

  const incomplete = classifyConnectionError("先选一个串口");
  assert.equal(incomplete.level, "warn");
  assert.equal(incomplete.title, "参数未就绪");
  assert.equal(incomplete.suggestRefreshPorts, false);

  const netErr = classifyConnectionError("TCP 连接超时: connection refused");
  assert.equal(netErr.level, "error");
  assert.equal(netErr.title, "连接失败");
  assert.equal(netErr.suggestRefreshPorts, false);
}

{
  // P0-1: ASCII raw queue must isolate per connection slot, preserve same-slot order
  // across delayed acks, and drop queued input on disconnect without redirecting.
  const sent = [];
  const connected = new Set([1, 2]);
  const resolvers = [];
  const queue = createAsciiRawQueue({
    isSlotConnected: (slotId) => connected.has(slotId),
    send: (slotId, chunk) => new Promise((resolve) => {
      sent.push({ slotId, chunk });
      resolvers.push({ slotId, chunk, resolve });
    }),
  });

  // Slot 1 starts sending "a" (delayed ack); while in-flight, queue "b" and "c" on slot 1,
  // and switch to slot 2 to send "x".
  assert.equal(queue.enqueue(1, "a"), true);
  assert.equal(queue.enqueue(1, "b"), true);
  assert.equal(queue.enqueue(1, "c"), true);
  assert.equal(queue.enqueue(2, "x"), true);

  assert.deepEqual(sent, [
    { slotId: 1, chunk: "a" },
    { slotId: 2, chunk: "x" },
  ], "slot 2 must not wait on slot 1 and must not absorb slot 1 queued text");

  // Resolve slot 1 first ack -> slot 1 drains coalesced "bc" on slot 1 only.
  resolvers.shift().resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent, [
    { slotId: 1, chunk: "a" },
    { slotId: 2, chunk: "x" },
    { slotId: 1, chunk: "bc" },
  ], "slot 1 follow-up chunk must stay ordered on slot 1");

  // Queue another chunk on slot 1 while "bc" is in-flight, then disconnect slot 1.
  assert.equal(queue.enqueue(1, "d"), true);
  assert.equal(queue.pendingText(1), "d");
  connected.delete(1);
  queue.clear(1);
  assert.equal(queue.pendingText(1), "");
  assert.equal(queue.enqueue(1, "e"), false, "disconnected slot must reject new enqueues");

  // Finish all remaining in-flight promises; neither "d" nor "e" may ever send or redirect to slot 2.
  while (resolvers.length) resolvers.shift().resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent, [
    { slotId: 1, chunk: "a" },
    { slotId: 2, chunk: "x" },
    { slotId: 1, chunk: "bc" },
  ], "disconnecting slot 1 must drop pending chunks and never redirect to slot 2");
}

{
  // P0-1 Round 2: same-slot disconnect + fast reconnect while old send A is still in-flight.
  // Case 1: old A resolves late -> must not clear or block new input B/C, and old A isCurrent() is false.
  const sent = [];
  const connected = new Set([1]);
  const pendingCalls = [];
  const errors = [];
  const queue = createAsciiRawQueue({
    isSlotConnected: (slotId) => connected.has(slotId),
    send: (slotId, chunk, meta) => new Promise((resolve, reject) => {
      const rec = { slotId, chunk, meta, resolve, reject };
      sent.push({ slotId, chunk, epoch: meta.epoch });
      pendingCalls.push(rec);
    }),
    onError: (err, slotId, epoch) => errors.push({ msg: err.message, slotId, epoch }),
  });

  const gen1 = queue.generation(1);
  assert.equal(queue.enqueue(1, "oldA"), true);
  assert.equal(pendingCalls.length, 1);
  const callOldA = pendingCalls[0];
  assert.equal(callOldA.meta.isCurrent(), true);

  // Disconnect then immediately reconnect slot 1 while oldA is still unresolved.
  connected.delete(1);
  const gen2 = queue.clear(1);
  assert.ok(gen2 > gen1, "clear() must advance slot epoch");
  assert.equal(callOldA.meta.isCurrent(), false, "old in-flight send must immediately see isCurrent() === false after clear");

  connected.add(1);
  assert.equal(queue.enqueue(1, "newB"), true);
  assert.equal(queue.enqueue(1, "newC"), true);
  assert.equal(pendingCalls.length, 2, "reconnected slot must immediately start new send without waiting on cancelled oldA");
  const callNewB = pendingCalls[1];
  assert.equal(callNewB.chunk, "newB");
  assert.equal(callNewB.meta.epoch, gen2);
  assert.equal(queue.pendingText(1), "newC");

  // Old A resolves late: must NOT wipe newC or mark oldA current.
  callOldA.resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(callOldA.meta.isCurrent(), false);
  assert.equal(queue.pendingText(1), "newC", "late resolve of oldA must not clear queued newC of reconnected generation");

  // Resolving newB drains newC cleanly on generation gen2.
  callNewB.resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(pendingCalls.length, 3);
  assert.equal(pendingCalls[2].chunk, "newC");
  assert.equal(pendingCalls[2].meta.epoch, gen2);
  pendingCalls[2].resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(errors, [], "no errors expected on clean late resolve");

  // Case 2: old send rejects late after reconnect -> must NOT fire onError or drop reconnected queue.
  assert.equal(queue.enqueue(1, "oldFail"), true);
  const callOldFail = pendingCalls[3];
  connected.delete(1);
  const gen3 = queue.clear(1);
  connected.add(1);
  assert.equal(queue.enqueue(1, "fresh1"), true);
  assert.equal(queue.enqueue(1, "fresh2"), true);
  const callFresh1 = pendingCalls[4];

  callOldFail.reject(new Error("stale link reset"));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(errors, [], "late rejection of cancelled generation must not fire onError");
  assert.equal(queue.pendingText(1), "fresh2", "late rejection of cancelled generation must not drop new generation pending text");

  callFresh1.resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(pendingCalls[5].chunk, "fresh2");
  assert.equal(pendingCalls[5].meta.epoch, gen3);
  pendingCalls[5].resolve();
  await new Promise((r) => setTimeout(r, 0));

  // Case 3: active-generation send rejects -> queued tail is dropped and onError fires once.
  assert.equal(queue.enqueue(1, "activeFail"), true);
  assert.equal(queue.enqueue(1, "tailShouldDrop"), true);
  const callActiveFail = pendingCalls[6];
  callActiveFail.reject(new Error("write failed"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].msg, "write failed");
  assert.equal(errors[0].slotId, 1);
  assert.equal(errors[0].epoch, gen3);
  assert.equal(queue.pendingText(1), "", "active-generation failure must discard queued tail");

  // Next keypress must send only itself, never piggybacking the failed tail.
  assert.equal(queue.enqueue(1, "afterErr"), true);
  assert.equal(pendingCalls[7].chunk, "afterErr");
  pendingCalls[7].resolve();
  await new Promise((r) => setTimeout(r, 0));

  // Case 4: async paste/resend capture() guard detects slot switch and reconnect epoch change.
  const snap = queue.capture(1);
  assert.equal(snap.isValid(1), true);
  assert.equal(snap.isValid(2), false, "capture must reject when active slot switched");
  queue.clear(1);
  assert.equal(snap.isValid(1), false, "capture must reject after disconnect/reconnect epoch bump");
  assert.equal(queue.enqueue(1, "stalePaste", snap.epoch), false, "enqueue with stale expectedEpoch must be rejected");
  const freshSnap = queue.capture(1);
  assert.equal(freshSnap.isValid(1), true);
  assert.equal(queue.enqueue(1, "validPaste", freshSnap.epoch), true);
  pendingCalls[8].resolve();
  await new Promise((r) => setTimeout(r, 0));

  // Case 5 (Phase 1 final cleanup): capture taken while disconnected/closed MUST remain invalid
  // even after the same slot reconnects and advances its epoch; fresh input after reconnect works.
  connected.delete(1);
  queue.clear(1);
  const disconnectedSnap = queue.capture(1);
  assert.equal(disconnectedSnap.validAtCapture, false, "capture during disconnect must record validAtCapture === false");
  assert.equal(disconnectedSnap.isValid(1), false);
  // New connection boundary bumps epoch before re-enabling slot 1.
  const genAfterReconnect = queue.advance(1);
  connected.add(1);
  assert.equal(disconnectedSnap.isValid(1), false, "snapshot captured while disconnected must stay invalid after reconnect");
  assert.equal(queue.enqueue(1, "staleFromOffline", disconnectedSnap.epoch), false, "stale epoch from offline capture must be rejected");
  const onlineSnap = queue.capture(1);
  assert.equal(onlineSnap.validAtCapture, true);
  assert.equal(onlineSnap.epoch, genAfterReconnect);
  assert.equal(onlineSnap.isValid(1), true);
  assert.equal(queue.enqueue(1, "freshAfterReconnect", onlineSnap.epoch), true);
  pendingCalls[9].resolve();
  await new Promise((r) => setTimeout(r, 0));

  // Case 6 (Phase 1 final cleanup): link://error marks slot disconnected + clears queue;
  // offline capture fails; subsequent reconnect boundary advances epoch and accepts new input.
  connected.delete(1);
  queue.clear(1);
  const afterErrorSnap = queue.capture(1);
  assert.equal(afterErrorSnap.isValid(1), false, "capture after link error must be invalid");
  assert.equal(queue.enqueue(1, "duringError"), false, "enqueue while disconnected after error must be rejected");
  const genPostErrReconnect = queue.advance(1);
  connected.add(1);
  assert.equal(afterErrorSnap.isValid(1), false, "error-time snapshot remains invalid after reconnect");
  assert.equal(queue.enqueue(1, "postErrorOk", genPostErrReconnect), true, "new input after post-error reconnect succeeds");
  pendingCalls[10].resolve();
  await new Promise((r) => setTimeout(r, 0));
}

{
  // Phase 1 final cleanup + Round 2 source contracts:
  // - tab close guards ascii queue before flushArchive
  // - #tx shortcut stops propagation
  // - dialog[open] sits at the VERY TOP of shortcut canRun (ahead of app.find)
  // - connection boundaries advance epoch & link://error marks slot disconnected
  const tabsSource = await readFile(new URL("../src/transfer-tabs.js", import.meta.url), "utf8");
  assert.match(
    tabsSource,
    /onBeforeCloseSlot\?\.\(target\.id\);[\s\S]{0,120}await flushArchive\(target\.id,\s*true\)/,
    "closing a transfer tab must invoke onBeforeCloseSlot before awaiting flushArchive",
  );
  assert.match(
    mainSource,
    /function bindSendShortcut\(\)[\s\S]{0,420}if\s*\(action === "ignore"\)\s*return;\s*ev\.preventDefault\(\);\s*ev\.stopPropagation\(\);/,
    "#tx send shortcut must call stopPropagation() to avoid bubbling Ctrl+Enter into global shortcuts",
  );
  assert.match(
    mainSource,
    /canRun:\s*\(id\)\s*=>\s*\{[\s\S]{0,120}if\s*\(document\.querySelector\("dialog\[open\]"\)\)\s*return false;[\s\S]{0,120}if\s*\(id === "app\.find"/,
    "dialog[open] guard must be the very first check in canRun before app.find",
  );
  assert.match(
    mainSource,
    /function markSlotConnected\([\s\S]{0,360}asciiRawQueue\.advance\(sid\)[\s\S]{0,120}liveTermModes\.reset\(sid,\s*nextEpoch\)/,
    "markSlotConnected must advance slot epoch and reset liveTermModes before accepting new input",
  );
  assert.match(
    mainSource,
    /function markSlotDisconnected\([\s\S]{0,360}asciiDisconnectedSlots\.add\(sid\)[\s\S]{0,120}asciiRawQueue\.clear\(sid\)[\s\S]{0,120}liveTermModes\.reset\(sid,\s*nextEpoch\)/,
    "markSlotDisconnected must mark slot disconnected, clear ascii queue, and reset liveTermModes",
  );
  assert.match(
    mainSource,
    /await listen\("link:\/\/reconnected"[\s\S]{0,200}markSlotConnected\(slotId/,
    "link://reconnected must route through markSlotConnected",
  );
  assert.match(
    mainSource,
    /await listen\("link:\/\/error"[\s\S]{0,200}markSlotDisconnected\(slotId,\s*"error"\)/,
    "link://error must route through markSlotDisconnected",
  );
  assert.match(
    mainSource,
    /async function doOpen\(\)[\s\S]{0,220}const openEpoch = asciiRawQueue\.generation\(sid\);\s*try\s*\{[\s\S]{0,160}const endpoint = buildEndpoint\(\);\s*await rxFramingSync\(true,\s*sid\);\s*if\s*\(\s*asciiRawQueue\.generation\(sid\) !== openEpoch/,
    "doOpen must place buildEndpoint() inside try before await rxFramingSync and re-check source slot epoch after await",
  );
  assert.doesNotMatch(
    mainSource,
    /currentTermModes\s*=/,
    "termRender must never overwrite live terminal protection modes from historical log replay",
  );
}

{
  // Phase 2A R3 behavioral tests: clear-log epoch/slot state resolution (never wipes reconnected slot or wrong tab!)
  assert.equal(
    resolveSlotClearAction({ slotId: 1, clearEpoch: 2, currentEpoch: 2, activeSlotId: 1 }),
    "clear-active",
    "same slot and same epoch clears active view",
  );
  assert.equal(
    resolveSlotClearAction({ slotId: 1, clearEpoch: 2, currentEpoch: 2, activeSlotId: 2 }),
    "clear-bg",
    "switched to slot B while slot A clear_log was in flight clears ONLY background slot A",
  );
  assert.equal(
    resolveSlotClearAction({ slotId: 1, clearEpoch: 2, currentEpoch: 3, activeSlotId: 1 }),
    "skip",
    "reconnected slot A (epoch bumped) must skip stale clear_log finally so fresh data survives",
  );
  assert.equal(
    resolveSlotClearAction({ slotId: 1, clearEpoch: 2, currentEpoch: 3, activeSlotId: 2 }),
    "skip",
    "reconnected background slot A (epoch bumped) must NOT invoke clearBgSlotView on fresh data",
  );

  // Unified foreground & background paused-display receive + resume consistency:
  // pre-existing tail "HE" -> pause -> complete frame "HELLO\r\n" -> next non-empty tail "WO" -> resume
  // must replace "HE" in place without stale preview or duplicates, and preserve live tail "WO".
  let seq = 0;
  const nextNo = () => ++seq;
  const buffer = [{ dir: "RX", ts_ms: 1, text: "BOOT\r\n", no: nextNo() }];
  const pending = [];
  let tail = updateTransferTail({ pending, buffer, tail: null, partial: { ts_ms: 2, text: "HE" }, nextNo });
  buffer.push(...pending.splice(0));
  assert.equal(buffer.length, 2);
  assert.equal(buffer[1].text, "HE");

  const pausedState = { tailEntry: tail, rxPausedQueue: [], rxPausedCompletedTail: false, rxPausedTail: null };
  recordPausedTransferData(pausedState, { dir: "RX", ts_ms: 3, text: "HELLO\r\n" }, { maxRx: 2000, completesTail: true });
  recordPausedTransferTail(pausedState, { ts_ms: 4, text: "WO" });
  assert.equal(pausedState.rxPausedCompletedTail, true);
  assert.equal(pausedState.rxPausedTail.text, "WO");

  const res = flushPausedTransferQueue({
    buffer,
    pending,
    pausedQueue: pausedState.rxPausedQueue,
    tail: pausedState.tailEntry,
    completedTail: pausedState.rxPausedCompletedTail,
    pausedTail: pausedState.rxPausedTail,
    nextNo,
    maxRx: 2000,
  });
  tail = res.tail;
  assert.equal(buffer.length, 3, "resume must replace old tail in place and append next tail");
  assert.deepEqual(buffer.map((e) => e.text), ["BOOT\r\n", "HELLO\r\n", "WO"]);
  assert.equal(tail, buffer[2], "returned tail must reference the new live partial tail");
  assert.equal(buffer[1].partial, undefined, "completed frame must no longer be marked partial");

  // Completing the new live tail after resume replaces it cleanly without duplicates.
  completeTransferTail({ pending, buffer, tail, entry: { dir: "RX", ts_ms: 5, text: "WORLD\r\n" } });
  assert.deepEqual(buffer.map((e) => e.text), ["BOOT\r\n", "HELLO\r\n", "WORLD\r\n"]);
}

{
  // P0-2: Transfer box Enter / Ctrl+Enter must block key-repeat floods and IME commits.
  const guard = createTransferEnterGuard({ imeGraceMs: 50 });
  assert.equal(guard.classify({ key: "Enter", repeat: false }, 1000), "send-enter");
  assert.equal(guard.classify({ key: "Enter", repeat: true }, 1010), "suppress-repeat");
  assert.equal(guard.classify({ key: "Enter", ctrlKey: true, repeat: false }, 1020), "send-ctrl");
  assert.equal(guard.classify({ key: "Enter", ctrlKey: true, repeat: true }, 1030), "suppress-repeat");
  assert.equal(guard.classify({ key: "Enter", metaKey: true, repeat: true }, 1040), "suppress-repeat");
  assert.equal(guard.classify({ key: "Enter", shiftKey: true, repeat: false }, 1050), "ignore");
  assert.equal(guard.classify({ key: "Enter", altKey: true, repeat: false }, 1055), "ignore");
  assert.equal(guard.classify({ key: "Enter", isComposing: true }, 1060), "ignore");
  assert.equal(guard.classify({ key: "Enter", keyCode: 229 }, 1070), "ignore");
  assert.equal(guard.classify({ key: "Process" }, 1080), "ignore");

  guard.onCompositionStart();
  assert.equal(guard.classify({ key: "Enter", repeat: false }, 2000), "ignore");
  guard.onCompositionEnd(2010);
  assert.equal(guard.classify({ key: "Enter", repeat: false }, 2030), "ignore", "Enter immediately after compositionend must be ignored");
  assert.equal(guard.classify({ key: "Enter", repeat: false }, 2080), "send-enter", "Enter after IME grace window sends normally");
}

console.log(JSON.stringify({ ok: true, terminal: "VT erase semantics", asciiHistory: true }));
