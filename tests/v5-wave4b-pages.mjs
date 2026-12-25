import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_DIFF_ROWS,
  appendChangeBlock,
  applyChangeBlock,
  buildSyncScrollModel,
  computeInlineSegments,
  computeUnifiedDiff,
  hunkRibbonPath,
  isWhitespaceOnlyChange,
  mapSideToVirtual,
  mapVirtualToSides,
} from "../src/diff-engine.js";
import { createDiffUndoStack, extractDiffPasteText } from "../src/tools-batch-calc.js";
import { formatUsbBreadcrumbs, resolveUsbDefaultSavePath, usbPrimaryCategory } from "../src/usb-page.js";

test("REQ-05 USB: device category classification & Transfer-style breadcrumbs", () => {
  assert.equal(usbPrimaryCategory({ name: "USB Serial Port", vid: "1A86", pid: "7523" }, ["COM5"]), "com");
  assert.equal(usbPrimaryCategory({ name: "SEGGER J-Link Probe" }), "debug");
  assert.equal(usbPrimaryCategory({ name: "ST-Link Debug Probe" }), "debug");
  assert.equal(usbPrimaryCategory({ name: "Generic USB Hub", instance: "USB\\ROOT_HUB30" }), "hub");
  assert.equal(usbPrimaryCategory({ name: "SanDisk Mass Storage", class: "USBSTOR" }), "storage");
  assert.equal(usbPrimaryCategory({ name: "Realtek USB Ethernet", class: "Net" }), "net");
  assert.equal(usbPrimaryCategory({ name: "Intel Wireless Bluetooth", class: "Bluetooth" }), "bt");
  assert.equal(usbPrimaryCategory({ name: "USB Input Device", class: "HIDClass" }), "hid");
  assert.equal(usbPrimaryCategory({ name: "USB Audio DAC", class: "Audio" }), "audio");
  assert.equal(usbPrimaryCategory({ name: "Broken Device", problem: 43 }), "bad");

  assert.deepEqual(formatUsbBreadcrumbs("", "未设置"), [{ text: "未设置", last: true }]);
  assert.deepEqual(formatUsbBreadcrumbs("D:\\captures\\usb.txt"), [
    { text: "D:", last: false },
    { text: "captures", last: false },
    { text: "usb.txt", last: true },
  ]);
  assert.deepEqual(formatUsbBreadcrumbs("D:\\a\\b\\c\\d\\e.txt"), [
    { text: "…", last: false },
    { text: "c", last: false },
    { text: "d", last: false },
    { text: "e.txt", last: true },
  ]);
});

test("CLion Diff Engine: contiguous change segments split on any single unchanged line", () => {
  // Acceptance case: 2 adjacent edits separated by 1 unchanged line -> 2 separate ribbons/changes
  const left = ["header", "change_A_old", "keep_middle_line", "change_B_old", "footer"];
  const right = ["header", "change_A_new", "keep_middle_line", "change_B_new", "footer"];
  const diff = computeUnifiedDiff(left, right, { preserveExactLines: true });
  assert.equal(diff.changes.length, 2, "1 unchanged line must split adjacent changes into 2 contiguous segments");
  assert.equal(diff.hunkCount, 2);
  assert.deepEqual(
    diff.changes.map((c) => [c.leftStart, c.leftEnd, c.rightStart, c.rightEnd, c.kind]),
    [
      [1, 2, 1, 2, "replace"],
      [3, 4, 3, 4, "replace"],
    ],
  );
});

test("CLion Diff Engine: 4-line replaced by 27-line compound block & pure insert/delete", () => {
  const left = [
    "top_1", "top_2",
    "old_1", "old_2", "old_3", "old_4",
    "mid_1", "mid_2",
    "del_only_1", "del_only_2",
    "bot_1",
  ];
  const right = [
    "top_1", "top_2",
    ...Array.from({ length: 27 }, (_, i) => `new_${i + 1}`),
    "mid_1", "mid_2",
    "bot_1",
    "add_only_1", "add_only_2", "add_only_3",
  ];
  const diff = computeUnifiedDiff(left, right, { preserveExactLines: true });
  assert.equal(diff.changes.length, 3);
  assert.equal(diff.changes[0].kind, "replace");
  assert.equal(diff.changes[0].leftEnd - diff.changes[0].leftStart, 4);
  assert.equal(diff.changes[0].rightEnd - diff.changes[0].rightStart, 27);
  assert.equal(diff.changes[1].kind, "delete");
  assert.equal(diff.changes[1].rightStart, diff.changes[1].rightEnd);
  assert.equal(diff.changes[2].kind, "insert");
  assert.equal(diff.changes[2].leftStart, diff.changes[2].leftEnd);

  // Ribbon path geometry: compound polygon vs pure insert/delete 2px hairline
  const widePath = hunkRibbonPath(40, 40, 120, 40, 580);
  assert.match(widePath, /^M0 40\.00 C18(?:\.00)? 40\.00 22(?:\.00)? 40\.00 40\.00 40\.00 L40\.00 580\.00 .* Z$/);
  const insertPath = hunkRibbonPath(40, 200, 200, 200, 260);
  assert.match(insertPath, /^M0 199\.00 .* 0 201\.00 Z$/, "pure insertion must taper to a 2px hairline on left");
});

test("CLion Diff Engine: 4 whitespace rules & whitespace-only line 31 detection", () => {
  const mkLines = (line31, extraBlank = false) => {
    const arr = Array.from({ length: 30 }, (_, i) => `line_${i + 1}`);
    arr.push(line31);
    if (extraBlank) arr.push("   ");
    arr.push("line_32");
    return arr;
  };
  const left = mkLines("  const val = 42;");
  const rightTrailing = mkLines("  const val = 42;   ");
  const rightInternal = mkLines("  const   val\t=\t42;");
  const rightBlank = mkLines("  const   val = 42;  ", true);

  assert.equal(isWhitespaceOnlyChange("  const val = 42;", "  const val = 42;   "), true);
  assert.equal(isWhitespaceOnlyChange("  const val = 42;", "\tconst val = 42;"), true);
  assert.equal(isWhitespaceOnlyChange("  const val = 42;", "  const val = 43;"), false);

  // 1. none: detects trailing space as wsOnly change on line 31
  const dNone = computeUnifiedDiff(left, rightTrailing, { wsRule: "none", preserveExactLines: true });
  assert.equal(dNone.changes.length, 1);
  assert.equal(dNone.changes[0].leftStart, 30); // 0-based index 30 = line 31
  assert.equal(dNone.changes[0].wsOnly, true);

  // 2. trim: ignores edge whitespace, still detects internal whitespace difference
  const dTrimEdge = computeUnifiedDiff(left, rightTrailing, { wsRule: "trim", preserveExactLines: true });
  assert.equal(dTrimEdge.identical, true);
  const dTrimInner = computeUnifiedDiff(left, rightInternal, { wsRule: "trim", preserveExactLines: true });
  assert.equal(dTrimInner.changes.length, 1);

  // 3. ignore-ws: ignores internal/edge whitespace, still detects extra blank line
  const dWs = computeUnifiedDiff(left, rightInternal, { wsRule: "ignore-ws", preserveExactLines: true });
  assert.equal(dWs.identical, true);
  const dWsBlank = computeUnifiedDiff(left, rightBlank, { wsRule: "ignore-ws", preserveExactLines: true });
  assert.equal(dWsBlank.changes.length, 1, "ignore-ws keeps blank-line insertions visible");

  // 4. ignore-ws-empty: ignores BOTH whitespace changes AND pure blank lines
  const dWsEmpty = computeUnifiedDiff(left, rightBlank, { wsRule: "ignore-ws-empty", preserveExactLines: true });
  assert.equal(dWsEmpty.identical, true);
  assert.equal(dWsEmpty.changes.length, 0);
  assert.equal(dWsEmpty.leftCount, left.length);
  assert.equal(dWsEmpty.rightCount, rightBlank.length);
});

test("CLion Diff Engine: 5 highlight granularities never alter diff count & use true multi-range spans", () => {
  const a = "alpha=1, beta=2, gamma=3\nsetMaxRetryCount(10)";
  const b = "alpha=10, beta=2, gamma=30\ngetMaxTimeoutCount(20)";

  const counts = [];
  for (const highlightMode of ["word", "split", "char", "line", "none"]) {
    const d = computeUnifiedDiff(a, b, { highlightMode, preserveExactLines: true });
    counts.push([d.changes.length, d.modified, d.added, d.deleted]);
  }
  for (const c of counts) assert.deepEqual(c, [1, 2, 0, 0]);

  // True multi-range word diff: unchanged middle `, beta=2, gamma=` must NOT be painted!
  const [wL, wR] = computeInlineSegments("alpha=1, beta=2, gamma=3", "alpha=10, beta=2, gamma=30", { highlightMode: "word" });
  assert.deepEqual(wL.filter((s) => s.changed).map((s) => s.text), ["1", "3"]);
  assert.deepEqual(wR.filter((s) => s.changed).map((s) => s.text), ["10", "30"]);
  assert.ok(wL.some((s) => !s.changed && s.text.includes("beta=2")));

  // Split changes: CamelCase sub-word multi-range diff
  const [sL, sR] = computeInlineSegments("setMaxRetryCount", "getMaxTimeoutCount", { highlightMode: "split" });
  assert.deepEqual(sL.filter((s) => s.changed).map((s) => s.text), ["set", "Retry"]);
  assert.deepEqual(sR.filter((s) => s.changed).map((s) => s.text), ["get", "Timeout"]);
  assert.ok(sL.some((s) => !s.changed && s.text === "Max"));
  assert.ok(sL.some((s) => !s.changed && s.text === "Count"));

  // Char mode: Unicode-safe multi-range diff
  const [cL, cR] = computeInlineSegments("A😀123x9", "A😃124x9", { highlightMode: "char" });
  assert.deepEqual(cL.filter((s) => s.changed).map((s) => s.text), ["😀", "3"]);
  assert.deepEqual(cR.filter((s) => s.changed).map((s) => s.text), ["😃", "4"]);

  // Whitespace-only trailing space highlights ONLY the added spaces
  const [wsL, wsR] = computeInlineSegments("return ok;", "return ok;  ", { highlightMode: "word", wsRule: "none" });
  assert.deepEqual(wsL.filter((s) => s.changed), []);
  assert.deepEqual(wsR.filter((s) => s.changed).map((s) => s.text), ["  "]);

  // Line / None produce zero changed inline spans
  for (const mode of ["line", "none"]) {
    const [mL, mR] = computeInlineSegments("foo 1", "foo 2", { highlightMode: mode });
    assert.deepEqual(mL.filter((s) => s.changed), []);
    assert.deepEqual(mR.filter((s) => s.changed), []);
  }
});

test("CLion Diff Engine: bidirectional piecewise-anchor sync scroll pauses shorter side & round-trips", () => {
  // Left block: 200..280 (80px); Right block: 200..740 (540px); maxScrollL=500, maxScrollR=960
  const model = buildSyncScrollModel(
    [
      { yL: 200, yR: 200, kind: "equal" },
      { yL: 280, yR: 740, kind: "change" },
    ],
    500,
    960,
  );
  assert.equal(model.totalU, 960);

  // Equal prefix: 1:1
  assert.deepEqual(mapVirtualToSides(model, 100), { u: 100, left: 100, right: 100 });
  assert.deepEqual(mapVirtualToSides(model, 200), { u: 200, left: 200, right: 200 });
  // Inside unequal block: left reaches end anchor 280, then PAUSES while right continues 280 -> 740
  assert.deepEqual(mapVirtualToSides(model, 280), { u: 280, left: 280, right: 280 });
  assert.deepEqual(mapVirtualToSides(model, 480), { u: 480, left: 280, right: 480 });
  assert.deepEqual(mapVirtualToSides(model, 740), { u: 740, left: 280, right: 740 });
  // Equal suffix: resumes 1:1 until both reach exact maxScroll
  assert.deepEqual(mapVirtualToSides(model, 840), { u: 840, left: 380, right: 840 });
  assert.deepEqual(mapVirtualToSides(model, 960), { u: 960, left: 500, right: 960 });

  // Exact round-trip fidelity (forward + backward)
  let u = 120;
  const startPos = mapVirtualToSides(model, u);
  for (let step = 0; step < 8; step++) u += 90;
  for (let step = 0; step < 8; step++) u -= 90;
  assert.deepEqual(mapVirtualToSides(model, u), startPos);

  // Inverse mapping from either side
  assert.equal(mapSideToVirtual(model, "right", 480, null), 480);
  assert.equal(mapSideToVirtual(model, "left", 280, 480), 480, "plateau preserves currentU");
  assert.equal(mapSideToVirtual(model, "left", 380, null), 840);
});

test("CLion Diff Engine: editable replace & append operations on 6-block compound fixture", () => {
  const left = [
    "eq0",
    "L1", "eq1",
    "L2", "eq2",
    "L3a", "L3b", "eq3", // 2 lines vs 5 lines!
    "L4", "eq4",
    "ws_line", "eq5",
    "L6", "eq6",
  ];
  const right = [
    "eq0",
    "R1", "eq1",
    "R2", "eq2",
    "R3a", "R3b", "R3c", "R3d", "R3e", "eq3",
    "R4", "eq4",
    "ws_line ", "eq5",
    "R6", "eq6",
  ];
  const d0 = computeUnifiedDiff(left, right, { wsRule: "none", preserveExactLines: true });
  assert.equal(d0.changes.length, 6);
  const block2vs5 = d0.changes[2];
  assert.equal(block2vs5.leftEnd - block2vs5.leftStart, 2);
  assert.equal(block2vs5.rightEnd - block2vs5.rightStart, 5);

  // Replace 5 right lines with 2 left lines -> 6 -> 5
  const afterRep = applyChangeBlock(left, right, block2vs5, "to-right");
  const d1 = computeUnifiedDiff(afterRep.leftLines, afterRep.rightLines, { wsRule: "none", preserveExactLines: true });
  assert.equal(d1.changes.length, 5);

  // Add 1 space to left's ws_line -> 5 -> 4
  const fixedLeft = afterRep.leftLines.slice();
  fixedLeft[fixedLeft.indexOf("ws_line")] = "ws_line ";
  const d2 = computeUnifiedDiff(fixedLeft, afterRep.rightLines, { wsRule: "none", preserveExactLines: true });
  assert.equal(d2.changes.length, 4);

  // Append to right keeps all 5 existing right lines AND adds left's 2 lines after them
  const afterAppR = appendChangeBlock(left, right, block2vs5, "to-right");
  assert.equal(afterAppR.rightLines.length, right.length + 2);
  assert.deepEqual(afterAppR.rightLines.slice(5, 12), ["R3a", "R3b", "R3c", "R3d", "R3e", "L3a", "L3b"]);

  // Append to left keeps left's 2 lines AND adds right's 5 lines after them
  const afterAppL = appendChangeBlock(left, right, block2vs5, "to-left");
  assert.equal(afterAppL.leftLines.length, left.length + 5);
  assert.deepEqual(afterAppL.leftLines.slice(5, 12), ["L3a", "L3b", "R3a", "R3b", "R3c", "R3d", "R3e"]);
});

test("R2 #470-3: ignore-ws & ignore-ws-empty strip all inline whitespace (a = b === a=b)", () => {
  // Trim still detects internal whitespace removal
  const dTrim = computeUnifiedDiff("a = b", "a=b", { wsRule: "trim", preserveExactLines: true });
  assert.equal(dTrim.identical, false);
  assert.equal(dTrim.changes.length, 1);

  // ignore-ws treats `a = b` and `a=b` as equal (and `foo( 1, 2 )` === `foo(1,2)`)
  const dWs = computeUnifiedDiff("a = b\nfoo( 1, 2 )", "a=b\nfoo(1,2)", { wsRule: "ignore-ws", preserveExactLines: true });
  assert.equal(dWs.identical, true);
  assert.equal(dWs.changes.length, 0);

  // ignore-ws-empty additionally ignores pure blank lines
  const dWsEmpty = computeUnifiedDiff("a = b\n   \nfoo( 1, 2 )", "a=b\nfoo(1,2)", { wsRule: "ignore-ws-empty", preserveExactLines: true });
  assert.equal(dWsEmpty.identical, true);
  assert.equal(dWsEmpty.changes.length, 0);

  // Inline segments under ignore-ws skip whitespace differences and highlight only real token diffs
  const [wL, wR] = computeInlineSegments("a = 1", "a=2", { wsRule: "ignore-ws", highlightMode: "word" });
  assert.deepEqual(wL.filter((s) => s.changed).map((s) => s.text), ["1"]);
  assert.deepEqual(wR.filter((s) => s.changed).map((s) => s.text), ["2"]);

  const [cL, cR] = computeInlineSegments("a = b", "a=b", { wsRule: "ignore-ws", highlightMode: "char" });
  assert.deepEqual(cL.filter((s) => s.changed), []);
  assert.deepEqual(cR.filter((s) => s.changed), []);
});

test("R2 #470-4: large-file 650+1+650 anchor pre-split & strict 12,000-row truncation consistency", () => {
  // 650 changed + 1 unchanged anchor + 650 changed (d = 2600 > MAX_MYERS_D & m*n > MAX_LCS_CELLS)
  const leftLarge = [
    ...Array.from({ length: 650 }, (_, i) => `L_top_${i}`),
    "ANCHOR_UNIQUE_MIDDLE_LINE",
    ...Array.from({ length: 650 }, (_, i) => `L_bot_${i}`),
  ];
  const rightLarge = [
    ...Array.from({ length: 650 }, (_, i) => `R_top_${i}`),
    "ANCHOR_UNIQUE_MIDDLE_LINE",
    ...Array.from({ length: 650 }, (_, i) => `R_bot_${i}`),
  ];
  const splitDiff = computeUnifiedDiff(leftLarge, rightLarge, { preserveExactLines: true });
  assert.equal(splitDiff.changes.length, 2, "650+1+650 must split at unique anchor into 2 separate changes, not 1 giant replace");
  assert.equal(splitDiff.changes[0].leftStart, 0);
  assert.equal(splitDiff.changes[0].leftEnd, 650);
  assert.equal(splitDiff.changes[1].leftStart, 651);
  assert.equal(splitDiff.changes[1].leftEnd, 1301);

  // Strict MAX_DIFF_ROWS (12,000) cap: changes, rendered counts, and blocks must stay 100% consistent
  const totalLines = MAX_DIFF_ROWS + 500;
  const bigL = Array.from({ length: totalLines }, (_, i) => (i === 5 || i === totalLines - 5 ? `L_diff_${i}` : `same_${i}`));
  const bigR = Array.from({ length: totalLines }, (_, i) => (i === 5 || i === totalLines - 5 ? `R_diff_${i}` : `same_${i}`));
  const truncDiff = computeUnifiedDiff(bigL, bigR, { preserveExactLines: true });
  assert.equal(truncDiff.truncated, true);
  assert.ok(truncDiff.renderedLeftCount <= MAX_DIFF_ROWS);
  assert.ok(truncDiff.renderedRightCount <= MAX_DIFF_ROWS);
  assert.ok(truncDiff.renderedRows <= MAX_DIFF_ROWS);
  assert.equal(truncDiff.changes.length, 1, "change beyond 12,000-line cap must NOT leak into diff.changes");
  assert.equal(truncDiff.hunkCount, truncDiff.changes.length);
  for (const ch of truncDiff.changes) {
    assert.ok(ch.leftEnd <= truncDiff.renderedLeftCount);
    assert.ok(ch.rightEnd <= truncDiff.renderedRightCount);
  }
  const blockChangeIds = new Set();
  for (const b of truncDiff.blocks) {
    for (const r of b.rows || []) if (r.changeIndex != null) blockChangeIds.add(r.changeIndex);
  }
  assert.deepEqual([...blockChangeIds], truncDiff.changes.map((c) => c.index));

  // Unbalanced ops exceeding row budget trim strictly to maxRows
  const unbal = computeUnifiedDiff(
    Array.from({ length: 80 }, (_, i) => `del_${i}`),
    Array.from({ length: 80 }, (_, i) => `add_${i}`),
    { preserveExactLines: true, maxRows: 50 },
  );
  assert.equal(unbal.truncated, true);
  assert.ok(unbal.renderedRows <= 50);
  assert.ok(unbal.renderedLeftCount <= 50 && unbal.renderedRightCount <= 50);
});

test("R2 #470-1 & #470-5: non-text clipboard guard & USB per-mode custom filename resolution", () => {
  // Non-text / image clipboard returns null (never clears panes)
  assert.equal(extractDiffPasteText({ types: ["Files"], getData: () => "" }), null);
  assert.equal(extractDiffPasteText({ types: ["image/png"], getData: () => "" }), null);
  assert.equal(extractDiffPasteText({ types: ["text/plain"], getData: () => "" }), null);
  // Whitespace-only text/plain paste is preserved verbatim without trimming!
  assert.equal(extractDiffPasteText({ types: ["text/plain"], getData: () => "   \t  " }), "   \t  ");
  assert.equal(extractDiffPasteText({ types: ["text/plain"], getData: () => "  a\r\n\tb  " }), "  a\n\tb  ");

  // USB custom filename resolution preserves per-mode full custom path
  assert.equal(
    resolveUsbDefaultSavePath({ mode: "local", customPath: "D:\\logs\\my-usb.txt", saveDir: "D:\\other" }),
    "D:\\logs\\my-usb.txt",
  );
  assert.equal(
    resolveUsbDefaultSavePath({ mode: "net", customPath: "", saveDir: "D:\\logs" }),
    "D:\\logs\\net-capture.txt",
  );
  assert.equal(
    resolveUsbDefaultSavePath({ mode: "local", customPath: "", saveDir: "", fallbackDir: "C:\\out" }),
    "C:\\out\\usb-capture.txt",
  );
});

test("R3 #520-1: truncated diff never claims identical & blocks boundary-touching edits", () => {
  // 1. First N lines identical, line N+1 differs -> truncated=true, changes=[], identical MUST be false
  const samePrefix = computeUnifiedDiff(
    ["A", "B", "C", "D", "L_only_5"],
    ["A", "B", "C", "D", "R_only_5"],
    { preserveExactLines: true, maxRows: 4 },
  );
  assert.equal(samePrefix.truncated, true);
  assert.equal(samePrefix.changes.length, 0);
  assert.equal(samePrefix.identical, false, "truncated prefix-only comparison must NEVER report identical=true");

  // 2. Misaligned insertion across cut frontier (A/B/C/D vs A/B/C/X/D at maxRows=4):
  //    boundary segment MUST be marked non-editable and refuse to delete Left's D or duplicate Right's D!
  const leftMis = ["A", "B", "C", "D"];
  const rightMis = ["A", "B", "C", "X", "D"];
  const misDiff = computeUnifiedDiff(leftMis, rightMis, { preserveExactLines: true, maxRows: 4 });
  assert.equal(misDiff.truncated, true);
  assert.equal(misDiff.changes.length, 1);
  assert.equal(misDiff.changes[0].truncatedBoundary, true);
  assert.equal(misDiff.changes[0].editable, false);

  const repR = applyChangeBlock(leftMis, rightMis, misDiff.changes[0], "to-right");
  assert.equal(repR.blocked, true);
  assert.deepEqual(repR.rightLines, rightMis, "must NOT duplicate D on right");
  const repL = applyChangeBlock(leftMis, rightMis, misDiff.changes[0], "to-left");
  assert.equal(repL.blocked, true);
  assert.deepEqual(repL.leftLines, leftMis, "must NOT delete D on left");
  const appR = appendChangeBlock(leftMis, rightMis, misDiff.changes[0], "to-right");
  assert.equal(appR.blocked, true);
  assert.deepEqual(appR.rightLines, rightMis);

  // 3. Confirmed segment followed by real equal anchor stays editable while frontier segment is blocked
  //    left:  [X, A, B, C, Z]  vs  right: [Y, A, B, C, W, Z]  at maxRows=5
  //    -> change 0 (X->Y) is anchored before equal(A,B,C) => editable=true
  //    -> change 1 (Z->W) touches truncation frontier (right's Z was cut) => truncatedBoundary=true, editable=false
  const confirmedDiff = computeUnifiedDiff(
    ["X", "A", "B", "C", "Z"],
    ["Y", "A", "B", "C", "W", "Z"],
    { preserveExactLines: true, maxRows: 5 },
  );
  assert.equal(confirmedDiff.truncated, true);
  assert.equal(confirmedDiff.changes.length, 2);
  assert.equal(confirmedDiff.changes[0].truncatedBoundary, false);
  assert.equal(confirmedDiff.changes[0].editable, true, "change anchored before equal lines remains safely editable");
  assert.equal(confirmedDiff.changes[1].truncatedBoundary, true);
  assert.equal(confirmedDiff.changes[1].editable, false, "frontier segment touching truncation cut must stay blocked");
});

test("R3 #520-2: consecutive same-side & interleaved Left->Right->Left undo chain + external invalidation", () => {
  // 1. Consecutive 2x edits on same side (Left: L0 -> L1 -> L2)
  const u1 = createDiffUndoStack(50);
  let left = "L0";
  let right = "R0";
  u1.record("left", { prevText: left, postText: "L1" }); left = "L1";
  u1.record("left", { prevText: left, postText: "L2" }); left = "L2";
  assert.equal(u1.length, 2);
  assert.equal(u1.leftRev, 2);

  const s2 = u1.popValid((e) => left === e.postText);
  assert.ok(s2);
  left = s2.prevText;
  assert.equal(left, "L1");
  assert.equal(u1.leftRev, 1);

  const s1 = u1.popValid((e) => left === e.postText);
  assert.ok(s1, "second consecutive same-side undo must NOT be skipped");
  left = s1.prevText;
  assert.equal(left, "L0");
  assert.equal(u1.leftRev, 0);
  assert.equal(u1.length, 0);

  // 2. Interleaved Left -> Right -> Left undo chain
  const u2 = createDiffUndoStack(50);
  left = "L0"; right = "R0";
  u2.record("left", { prevText: left, postText: "L1" }); left = "L1";
  u2.record("right", { prevRight: right, postRight: "R1" }); right = "R1";
  u2.record("left", { prevText: left, postText: "L2" }); left = "L2";
  assert.equal(u2.length, 3);

  const p1 = u2.popValid((e) => (e.side === "left" ? left === e.postText : right === e.postRight));
  assert.equal(p1?.side, "left"); left = p1.prevText;
  assert.deepEqual([left, right], ["L1", "R1"]);

  const p2 = u2.popValid((e) => (e.side === "left" ? left === e.postText : right === e.postRight));
  assert.equal(p2?.side, "right"); right = p2.prevRight;
  assert.deepEqual([left, right], ["L1", "R0"]);

  const p3 = u2.popValid((e) => (e.side === "left" ? left === e.postText : right === e.postRight));
  assert.equal(p3?.side, "left"); left = p3.prevText;
  assert.deepEqual([left, right], ["L0", "R0"]);
  assert.equal(u2.length, 0);

  // 3. External edit immediately invalidates stale stack
  u2.record("left", { prevText: "L0", postText: "L1" });
  u2.record("right", { prevRight: "R0", postRight: "R1" });
  u2.markExternal("left");
  assert.equal(u2.length, 0);
  assert.equal(u2.popValid(), null);
});
