import assert from "node:assert/strict";
import {
  analyzeTerminalPaste,
  applyLineEnding,
  buildTimedSendStep,
  computeTxPreview,
  createSlotAsciiController,
  createSlotHistoryStore,
  createTransferLoopController,
  encodeTransferPayload,
  formatHistoryLabel,
  parseHexPayload,
  parseLoopIntervalMs,
  stripTrailingNewlines,
} from "../src/transfer-ux.js";
import { createLiveTerminalModeTracker } from "../src/transfer-raw-queue.js";
import {
  clearSlotFraming,
  getSlotFraming,
  setSlotFraming,
} from "../src/rx-framing.js";

// 1. Rust-equivalent HEX & EOL encoder/preview (100% aligned with crates/kdock-core/src/hex.rs & lineending.rs)
{
  // Text + EOL vectors matching Rust LineEnding::encode (strip trailing newlines before applying EOL)
  const textVectors = [
    ["AT", "crlf", [0x41, 0x54, 0x0d, 0x0a], "41 54 0D 0A"],
    ["AT\n", "crlf", [0x41, 0x54, 0x0d, 0x0a], "41 54 0D 0A"],
    ["AT\r\n", "crlf", [0x41, 0x54, 0x0d, 0x0a], "41 54 0D 0A"],
    ["AT\r\n\r\n", "cr", [0x41, 0x54, 0x0d], "41 54 0D"],
    ["AT\n", "none", [0x41, 0x54], "41 54"],
    ["AT", "lf", [0x41, 0x54, 0x0a], "41 54 0A"],
    ["A\nB\n", "crlf", [0x41, 0x0d, 0x0a, 0x42, 0x0d, 0x0a], "41 0D 0A 42 0D 0A"],
    ["A\nB", "none", [0x41, 0x0a, 0x42], "41 0A 42"],
    ["\n", "crlf", [], ""],
    ["", "crlf", [], ""],
  ];
  for (const [payload, lineEnding, expectBytes, expectHex] of textVectors) {
    const enc = encodeTransferPayload({ payload, txMode: "text", lineEnding });
    assert.equal(enc.valid, true, `text vector valid: ${JSON.stringify(payload)} (${lineEnding})`);
    assert.deepEqual(enc.bytes, expectBytes, `text bytes match Rust lineending.rs: ${JSON.stringify(payload)} (${lineEnding})`);
    assert.equal(enc.hex, expectHex);
    const prev = computeTxPreview({ payload, txMode: "text", lineEnding });
    assert.equal(prev.valid, true);
    assert.equal(prev.bytes, expectBytes.length, "preview byte count must equal Rust wire bytes");
    assert.equal(prev.hex, expectHex);
  }
  assert.equal(stripTrailingNewlines("A\nB\r\n\n"), "A\nB");
  assert.equal(applyLineEnding("a\r\nb", "crlf"), "a\r\nb\r\n");

  // HEX valid vectors matching Rust hex::hex_to_bytes (bare digits concatenate across spaces/commas; _ grouped; 0x prefix rules; Unicode White_Space)
  const hexValidVectors = [
    ["", [], ""],
    ["   , _  ", [], ""],
    ["A B", [0xab], "AB"],
    ["41\u008542", [0x41, 0x42], "41 42"],
    ["48 65 6C 6C 6F", [0x48, 0x65, 0x6c, 0x6c, 0x6f], "48 65 6C 6C 6F"],
    ["48,65,6c,6c,6f", [0x48, 0x65, 0x6c, 0x6c, 0x6f], "48 65 6C 6C 6F"],
    ["0x48_65", [0x48, 0x65], "48 65"],
    ["0x1, 0x2", [0x01, 0x02], "01 02"],
    ["0xA 0x0B 0xC", [0x0a, 0x0b, 0x0c], "0A 0B 0C"],
    ["41 54 0D 0A", [0x41, 0x54, 0x0d, 0x0a], "41 54 0D 0A"],
  ];
  for (const [payload, expectBytes, expectHex] of hexValidVectors) {
    const parsed = parseHexPayload(payload);
    assert.equal(parsed.valid, true, `hex valid: ${JSON.stringify(payload)}`);
    assert.deepEqual(parsed.bytes, expectBytes, `hex bytes match Rust hex.rs: ${JSON.stringify(payload)}`);
    const prev = computeTxPreview({ payload, txMode: "hex", lineEnding: "crlf" });
    assert.equal(prev.valid, true);
    assert.equal(prev.bytes, expectBytes.length, `HEX preview bytes match Rust: ${JSON.stringify(payload)}`);
    assert.equal(prev.hex, expectHex);
  }
  assert.equal(computeTxPreview({ payload: "41 54 0D 0A", txMode: "hex" }).preview, "AT..");

  // Single space in TEXT mode is valid wire data (0x20 + EOL), NOT empty!
  const spaceEnc = encodeTransferPayload({ payload: " ", txMode: "text", lineEnding: "crlf" });
  assert.equal(spaceEnc.valid, true);
  assert.deepEqual(spaceEnc.bytes, [0x20, 0x0d, 0x0a]);
  assert.equal(spaceEnc.hex, "20 0D 0A");

  // HEX invalid vectors matching Rust hex::hex_to_bytes (including U+FEFF which is NOT Unicode White_Space)
  for (const bad of ["41\uFEFF42", "41-42", "41:42", "41;42", "0x", "0X", "48 0x 65", "10x2", "A0xB", "0x123", "A B C", "4", "41 GG 0A"]) {
    const parsed = parseHexPayload(bad);
    assert.equal(parsed.valid, false, `Rust hex.rs rejects ${JSON.stringify(bad)} so JS must reject too`);
    const prev = computeTxPreview({ payload: bad, txMode: "hex" });
    assert.equal(prev.valid, false);
  }
}

// 2. Frozen loop controller: locks (slotId, epoch, payload, txMode, lineEnding, intervalMs) on start;
//    editing draft marks dirty without altering packets until explicit applyDraft();
//    stops immediately on compare mode, disconnect, or epoch change.
{
  const sent = [];
  let tickFn = null;
  let cleared = 0;
  let compareActive = false;
  let connected = true;
  let epoch = 1;
  const states = [];

  const loop = createTransferLoopController({
    send: async (spec) => {
      sent.push({ ...spec });
      return true;
    },
    isSlotSendable: (slotId, ep) => connected && slotId === 1 && ep === epoch,
    isCompareActive: () => compareActive,
    onStateChange: (st) => states.push(st),
    setTimer: (fn) => { tickFn = fn; return 42; },
    clearTimer: () => { tickFn = null; cleared++; },
  });

  const startRes = loop.start({
    slotId: 1,
    epoch: 1,
    payload: "AT+VER",
    txMode: "text",
    lineEnding: "crlf",
    intervalMs: 500,
  });
  assert.equal(startRes.ok, true);
  assert.equal(loop.isActive(), true);
  assert.equal(loop.isDirty(), false);

  // User edits draft & switches to HEX without clicking Apply -> loop MUST still send locked "AT+VER"!
  assert.equal(loop.onDraftEdited({ payload: "41 54", txMode: "hex", lineEnding: "none", intervalMs: 500 }), true);
  assert.equal(loop.isDirty(), true);
  await tickFn();
  assert.deepEqual(sent, [
    { slotId: 1, epoch: 1, payload: "AT+VER", txMode: "text", lineEnding: "crlf", intervalMs: 500 },
  ], "draft edits must NEVER silently mutate in-flight frozen loop payload");

  // Explicit Apply freezes new HEX payload and clears dirty flag.
  const applied = loop.applyDraft({
    slotId: 1,
    epoch: 1,
    payload: "41 54",
    txMode: "hex",
    lineEnding: "none",
    intervalMs: 250,
  });
  assert.equal(applied.ok, true);
  assert.equal(loop.isDirty(), false);
  await tickFn();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].payload, "41 54");
  assert.equal(sent[1].txMode, "hex");
  assert.equal(sent[1].lineEnding, "none");

  // Entering compare view immediately stops loop on tick (and handleSlotEvent stops synchronously).
  compareActive = true;
  await tickFn();
  assert.equal(loop.isActive(), false, "entering compare view must stop loop immediately");
  assert.equal(sent.length, 2, "no packet sent while compare view is active");

  // Restart, then epoch bump (reconnect) stops loop cleanly.
  compareActive = false;
  assert.equal(loop.start({ slotId: 1, epoch: 1, payload: "PING", txMode: "text", lineEnding: "lf", intervalMs: 100 }).ok, true);
  epoch = 2;
  await tickFn();
  assert.equal(loop.isActive(), false, "epoch bump must stop loop without sending to new connection");
  assert.equal(sent.length, 2);

  // Closing source slot stops loop; closing unrelated slot 2 does NOT stop slot 1's loop.
  assert.equal(loop.start({ slotId: 1, epoch: 2, payload: "OK", txMode: "text", lineEnding: "cr", intervalMs: 100 }).ok, true);
  assert.equal(loop.handleSlotEvent(2, "closed"), false, "closing unrelated slot 2 must not stop slot 1 loop");
  assert.equal(loop.isActive(), true);
  assert.equal(loop.handleSlotEvent(1, "closed"), true, "closing source slot 1 must stop its loop");
  assert.equal(loop.isActive(), false);
  assert.ok(cleared >= 3);

  // Phase 4 (#447): Strict loop interval validation — reject <=0, non-finite, decimal, garbage, >3600000 (never silently clamp -1/0 to 1ms!)
  for (const badInterval of [-1, "-1", 0, "0", 0.5, "0.5", 1.5, "1.5", "", "   ", "abc", "10ms", NaN, Infinity, -Infinity, 3_600_001, null, undefined]) {
    const parsed = parseLoopIntervalMs(badInterval);
    assert.equal(parsed.valid, false, `must reject invalid interval ${JSON.stringify(badInterval)}`);
    assert.throws(() => buildTimedSendStep({ payload: "AT", txMode: "text", intervalMs: badInterval }), RangeError);
    const badStart = loop.start({ slotId: 1, epoch: 2, payload: "AT", txMode: "text", lineEnding: "crlf", intervalMs: badInterval });
    assert.equal(badStart.ok, false);
    assert.equal(badStart.reason, "invalid-interval");
  }
  assert.equal(parseLoopIntervalMs("1").ms, 1);
  assert.equal(parseLoopIntervalMs(3_600_000).ms, 3_600_000);
  assert.equal(buildTimedSendStep({ payload: "AT", txMode: "text", intervalMs: "250" }).intervalMs, 250);
  // Applying an invalid interval to an already-running valid loop must fail cleanly WITHOUT killing the running loop!
  assert.equal(loop.start({ slotId: 1, epoch: 2, payload: "KEEP", txMode: "text", lineEnding: "lf", intervalMs: 250 }).ok, true);
  assert.equal(loop.applyDraft({ slotId: 1, epoch: 2, payload: "KEEP", txMode: "text", lineEnding: "lf", intervalMs: "-1" }).reason, "invalid-interval");
  assert.equal(loop.isActive(), true, "invalid applyDraft must not kill running valid loop");
  assert.equal(loop.state().intervalMs, 250);
  loop.stop("done");

  // Rejects Rust-invalid HEX (`41-42`, lone `0x`) and newline-only empty text (`\n`); allows single-space text `" "`!
  assert.equal(loop.start({ slotId: 1, epoch: 2, payload: "41-42", txMode: "hex", intervalMs: 100 }).reason, "invalid-hex");
  assert.equal(loop.start({ slotId: 1, epoch: 2, payload: "0x", txMode: "hex", intervalMs: 100 }).reason, "invalid-hex");
  assert.equal(loop.start({ slotId: 1, epoch: 2, payload: "\n", txMode: "text", lineEnding: "crlf", intervalMs: 100 }).reason, "empty");
  assert.equal(loop.start({ slotId: 1, epoch: 2, payload: " ", txMode: "text", lineEnding: "crlf", intervalMs: 100 }).ok, true, "single-space text encodes to 3 bytes and must not be rejected as empty");
  loop.stop("done");

  // Reentrancy guard: slow gen-1 finally must NOT clear busy flag of newer gen-2 after applyDraft()!
  const deferred = [];
  let gTick = null;
  const gLoop = createTransferLoopController({
    send: (spec) => new Promise((resolve) => deferred.push({ spec, resolve })),
    isSlotSendable: () => true,
    setTimer: (fn) => { gTick = fn; return 77; },
    clearTimer: () => { gTick = null; },
  });
  assert.equal(gLoop.start({ slotId: 1, epoch: 1, payload: "GEN1", txMode: "text", lineEnding: "lf", intervalMs: 50 }).ok, true);
  const p1 = gTick();
  assert.equal(deferred.length, 1);
  // Apply draft while GEN1 send is still in flight -> starts GEN2
  assert.equal(gLoop.applyDraft({ slotId: 1, epoch: 1, payload: "GEN2", txMode: "text", lineEnding: "lf", intervalMs: 50 }).ok, true);
  const p2 = gTick();
  assert.equal(deferred.length, 2);
  // Late settlement of GEN1 must NOT clear GEN2's busy flag!
  deferred[0].resolve(true);
  await p1;
  // Triggering GEN2 tick while GEN2 send is still unresolved MUST NOT re-enter
  await gTick();
  assert.equal(deferred.length, 2, "old gen finally must NEVER clear busy flag for newer loop generation");
  deferred[1].resolve(true);
  await p2;
  gLoop.stop("done");
}

// 3. Per-slot structured send history (text, HEX, quick-send, failure status, no cross-slot leak)
{
  const hist = createSlotHistoryStore({ maxItems: 5 });
  hist.record(1, { payload: "AT", mode: "text", lineEnding: "crlf", status: "ok", bytes: 4, source: "send" });
  hist.record(1, { payload: "AA 55", mode: "hex", lineEnding: "none", status: "ok", bytes: 2, source: "quick" });
  hist.record(1, { payload: "BAD", mode: "text", lineEnding: "lf", status: "err", bytes: 0, source: "send" });
  hist.record(2, { payload: "SLOT2_ONLY", mode: "text", lineEnding: "cr", status: "ok", bytes: 11, source: "send" });

  assert.equal(hist.get(1).length, 3);
  assert.equal(hist.get(2).length, 1);
  assert.equal(hist.get(2)[0].payload, "SLOT2_ONLY");
  assert.match(formatHistoryLabel(hist.get(1)[0]), /^✗ \[TXT·LF\] BAD$/);
  assert.match(formatHistoryLabel(hist.get(1)[1]), /^\[HEX·快捷\] AA 55$/);
  assert.match(formatHistoryLabel(hist.get(1)[2]), /^\[TXT·CRLF\] AT$/);
}

// 4. Per-slot ASCII terminal editor state & per-slot storage persistence (no cross-slot overwrite across restarts)
{
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  const ctrl = createSlotAsciiController({ storage: fakeStorage });
  const s1 = ctrl.get(1);
  const s2 = ctrl.get(2);
  s1.line = "reboot";
  s1.cursor = 6;
  s1.history.commit("ls -la");
  ctrl.persistHistory(1);
  s2.line = "ps";
  s2.cursor = 2;
  s2.history.commit("top");
  ctrl.persistHistory(2);

  assert.equal(ctrl.get(1).line, "reboot");
  assert.equal(ctrl.get(2).line, "ps");
  assert.equal(ctrl.get(2).history.previous("ps"), "top", "slot 2 history must not see slot 1 commands");
  ctrl.resetLine(1);
  assert.equal(ctrl.get(1).line, "");
  assert.equal(ctrl.get(2).line, "ps", "resetting slot 1 on reconnect must never touch slot 2");

  // Simulate restart opening slot 1 first: slot 1 MUST load ONLY its own history, NOT slot 2's last persisted command!
  const restarted = createSlotAsciiController({ storage: fakeStorage });
  assert.deepEqual(restarted.get(1).history.entries, ["ls -la"], "slot 1 persisted history must never be overwritten by slot 2");
  assert.deepEqual(restarted.get(2).history.entries, ["top"], "slot 2 keeps its own persisted history");
  restarted.removeSlot(2);
  const afterClose = createSlotAsciiController({ storage: fakeStorage });
  assert.deepEqual(afterClose.get(2).history.entries, [], "removing closed slot clears its per-slot storage");
  assert.deepEqual(afterClose.get(1).history.entries, ["ls -la"], "removing slot 2 never affects slot 1 storage");
}

// 5. Multiline terminal paste safety analyzer (Windows Terminal semantics)
{
  const single = analyzeTerminalPaste("echo hi", { bracketedPaste: false });
  assert.equal(single.needsConfirm, false);

  const trailingOnly = analyzeTerminalPaste("reboot\r\n", { bracketedPaste: false });
  assert.equal(trailingOnly.needsConfirm, true);
  assert.equal(trailingOnly.lineCount, 1);
  assert.equal(trailingOnly.hasTrailingNewline, true);
  assert.equal(trailingOnly.hasInternalNewline, false);
  assert.equal(trailingOnly.strippedTrailing, "reboot");

  const multi = analyzeTerminalPaste("cd /tmp\nrm -rf a\nls\n", { bracketedPaste: false });
  assert.equal(multi.needsConfirm, true);
  assert.equal(multi.lineCount, 3);
  assert.equal(multi.hasTrailingNewline, true);
  assert.equal(multi.hasInternalNewline, true);
  assert.equal(multi.strippedTrailing, "cd /tmp\rrm -rf a\rls");

  const bracketed = analyzeTerminalPaste("cd /tmp\nls\n", { bracketedPaste: true });
  assert.equal(bracketed.needsConfirm, false, "bracketed paste protection skips confirmation modal");
}

// 6. Per-slot RX framing isolation
{
  setSlotFraming(1, "line", 4);
  setSlotFraming(2, "idle", 50);
  assert.deepEqual(getSlotFraming(1), { mode: "line", gap: 4 });
  assert.deepEqual(getSlotFraming(2), { mode: "idle", gap: 50 });
  clearSlotFraming(2);
  assert.deepEqual(getSlotFraming(1), { mode: "line", gap: 4 }, "clearing slot 2 must not affect slot 1 framing");
}

// 7. Live RX terminal protection state isolated by (slotId, epoch):
//    Covers all 3 reproduction paths (closed->connected, error->connected, paused ESC[?2004l) + split CSI chunks.
{
  const tracker = createLiveTerminalModeTracker();
  // Unknown initial state MUST require multiline paste confirmation
  assert.equal(tracker.getModes(1, 1).bracketedPaste, false);
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 1)).needsConfirm, true);

  // Device A enables bracketed paste via live RX on (slot 1, epoch 1)
  tracker.feedRx(1, 1, "\u001b[?2004hroot@A:~# ");
  assert.equal(tracker.getModes(1, 1).bracketedPaste, true);
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 1)).needsConfirm, false);
  // Slot 2 MUST remain unaffected
  assert.equal(tracker.getModes(2, 1).bracketedPaste, false);
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(2, 1)).needsConfirm, true);

  // Path 1: closed (epoch 2) -> connected to Device B (epoch 3, no output yet) -> MUST require confirmation!
  tracker.reset(1, 2);
  tracker.reset(1, 3);
  assert.equal(tracker.getModes(1, 3).known, false);
  assert.equal(tracker.getModes(1, 3).bracketedPaste, false);
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 3)).needsConfirm, true);

  // Path 2: enable on epoch 3 -> error (epoch 4) -> connected (epoch 5) -> MUST require confirmation!
  tracker.feedRx(1, 3, "\u001b[?2004h");
  assert.equal(tracker.getModes(1, 3).bracketedPaste, true);
  tracker.reset(1, 4);
  tracker.reset(1, 5);
  assert.equal(tracker.getModes(1, 5).bracketedPaste, false);
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 5)).needsConfirm, true);

  // Path 3: paused display still receives live RX disabling bracketed paste (including split CSI chunks)
  tracker.feedRx(1, 5, "\u001b[?2004h");
  assert.equal(tracker.getModes(1, 5).bracketedPaste, true);
  tracker.feedRx(1, 5, "paused\u001b[?20");
  tracker.feedRx(1, 5, "04lprompt$ ");
  assert.equal(tracker.getModes(1, 5).bracketedPaste, false);
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 5)).needsConfirm, true);

  // Tail preview can revoke protection immediately without false-enabling
  tracker.feedRx(1, 5, "\u001b[?2004h");
  tracker.peekTailDisable(1, 5, "\u001b[?2004l");
  assert.equal(tracker.getModes(1, 5).bracketedPaste, false);
  tracker.peekTailDisable(1, 5, "\u001b[?2004h");
  assert.equal(tracker.getModes(1, 5).bracketedPaste, false, "peekTailDisable must never false-enable protection");

  // Phase 2A R3 strict CSI & split-tail edge cases:
  // (a) Non-DEC private prefixes (`ESC[>2004h`, `ESC[=2004h`, `ESC[!2004h`) MUST NOT enable bracketed paste!
  tracker.reset(1, 6);
  tracker.feedRx(1, 6, "\u001b[>2004h\u001b[=2004h\u001b[!2004h");
  assert.equal(tracker.getModes(1, 6).bracketedPaste, false, "ESC[>2004h must never enable bracketed paste");
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 6)).needsConfirm, true);

  // (b) Unsupported CSI syntax (colon SGR `ESC[38:2::1:2:3m`) before `ESC[?2004l` MUST NOT abort scanning!
  tracker.feedRx(1, 6, "\u001b[?2004h");
  assert.equal(tracker.getModes(1, 6).bracketedPaste, true);
  tracker.feedRx(1, 6, "\u001b[38:2::1:2:3mcolored\u001b[?2004lprompt$ ");
  assert.equal(tracker.getModes(1, 6).bracketedPaste, false, "colon SGR must not prevent subsequent ESC[?2004l from revoking protection");
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 6)).needsConfirm, true);

  // (c) Split disable sequence across feedRx pendingEsc (`ESC[?20`) + tail preview (`04l`) revokes protection immediately!
  tracker.feedRx(1, 6, "\u001b[?2004h");
  assert.equal(tracker.getModes(1, 6).bracketedPaste, true);
  tracker.feedRx(1, 6, "out\u001b[?20");
  tracker.peekTailDisable(1, 6, "04l");
  assert.equal(tracker.getModes(1, 6).bracketedPaste, false, "tail preview concatenated with pendingEsc must revoke protection immediately");
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 6)).needsConfirm, true);

  // (d) Phase 2B-0 CR final co-sign vectors:
  //     - CSI with intermediate byte (`ESC[?2004 h`) or incomplete CSI (`ESC[?2004`) MUST NOT toggle DEC private mode.
  //     - Double-ESC (`ESC ESC[?2004l`) MUST rescan the second ESC and revoke protection immediately.
  tracker.reset(1, 7);
  tracker.feedRx(1, 7, "\u001b[?2004 h");
  assert.equal(tracker.getModes(1, 7).bracketedPaste, false, "ESC[?2004 h (intermediate byte) must not enable bracketed paste");
  tracker.feedRx(1, 7, "\u001b[?2004");
  assert.equal(tracker.getModes(1, 7).bracketedPaste, false, "incomplete ESC[?2004 must not enable bracketed paste");
  tracker.reset(1, 8);
  tracker.feedRx(1, 8, "\u001b[?2004h");
  assert.equal(tracker.getModes(1, 8).bracketedPaste, true);
  tracker.feedRx(1, 8, "\u001b\u001b[?2004l");
  assert.equal(tracker.getModes(1, 8).bracketedPaste, false, "double-ESC before ESC[?2004l must rescan second ESC and revoke protection");
  assert.equal(analyzeTerminalPaste("a\nb\n", tracker.getModes(1, 8)).needsConfirm, true);
  // Also verify double-ESC works in peekTailDisable:
  tracker.feedRx(1, 8, "\u001b[?2004h");
  assert.equal(tracker.getModes(1, 8).bracketedPaste, true);
  tracker.peekTailDisable(1, 8, "\u001b\u001b[?2004l");
  assert.equal(tracker.getModes(1, 8).bracketedPaste, false, "peekTailDisable must also rescan double-ESC and revoke protection");
}

console.log(JSON.stringify({ ok: true, suites: 7 }));
