import assert from "node:assert/strict";
import {
  buildDisplayRows,
  computeTextDiffJs,
  parseTimestampAndDirection,
  stripLeadingTimestamp,
  stripTimestampKeepDirection,
} from "../src/transfer-compare.js";
import { formatRawPacketLines } from "../src/transfer-log.js";

// 1. 时间戳前缀识别：不误伤 [SFUD] / [main] 等普通日志标签
{
  assert.deepEqual(stripLeadingTimestamp("[17:40:42.280] [SFUD] Found flash"), {
    prefix: "[17:40:42.280] ",
    rest: "[SFUD] Found flash",
  });
  assert.deepEqual(stripLeadingTimestamp("[2026-12-09 17:40:42.280] boot ok"), {
    prefix: "[2026-12-09 17:40:42.280] ",
    rest: "boot ok",
  });
  assert.deepEqual(stripLeadingTimestamp("[SFUD] init ok"), {
    prefix: "",
    rest: "[SFUD] init ok",
  });
  assert.deepEqual(stripLeadingTimestamp("[main] tick=1000Hz"), {
    prefix: "",
    rest: "[main] tick=1000Hz",
  });
  assert.deepEqual(stripLeadingTimestamp("[17:40:42.280 RX] HELLO_CASE_TEST"), {
    prefix: "[17:40:42.280 RX] ",
    rest: "HELLO_CASE_TEST",
  });
  assert.deepEqual(stripLeadingTimestamp("[2026-12-10 04:50:12.345 TX] hostname"), {
    prefix: "[2026-12-10 04:50:12.345 TX] ",
    rest: "hostname",
  });
}

// 2. 完全一致文本 -> 单个 context 块
{
  const res = computeTextDiffJs("a\nb\nc", "a\nb\nc");
  assert.equal(res.identical, true);
  assert.equal(res.hunkCount, 0);
  assert.equal(res.added, 0);
  assert.equal(res.deleted, 0);
  assert.equal(res.modified, 0);
  assert.equal(res.blocks.length, 1);
  assert.equal(res.blocks[0].type, "context");
}

// 3. 修改行词级高亮 + 新增/删除计数
{
  const left = "header\nI/main: baud=115200 ok\nold_only\nfooter";
  const right = "header\nI/main: baud=921600 ok\nnew_a\nnew_b\nfooter";
  const res = computeTextDiffJs(left, right);
  assert.equal(res.identical, false);
  assert.equal(res.hunkCount, 1);
  assert.equal(res.modified, 2);
  assert.equal(res.added, 1);
  assert.equal(res.deleted, 0);
  const hunk = res.blocks.find((b) => b.type === "hunk");
  assert.ok(hunk);
  const modRow = hunk.rows.find((r) => r.kind === "mod");
  assert.ok(modRow);
  assert.ok(modRow.leftSegments.some((s) => s.changed && s.text === "115200"));
  assert.ok(modRow.rightSegments.some((s) => s.changed && s.text === "921600"));
  assert.ok(modRow.leftSegments.some((s) => !s.changed && s.text.includes("baud=")));
}

// 4. 忽略时间戳 / 忽略大小写 / 忽略空白，同时保留原始文本显示
{
  const left = [
    "[17:40:42.280] [SFUD] Found flash chip",
    "[17:40:42.375] I/main: tick=1000Hz",
    "[17:40:42.400] OK   Ready",
  ].join("\n");
  const right = [
    "[18:01:05.910] [SFUD] Found flash chip",
    "[18:01:06.002] I/main: tick=2000Hz",
    "[18:01:06.100] ok ready",
  ].join("\n");
  const res = computeTextDiffJs(left, right, {
    ignoreTimestamps: true,
    ignoreCase: true,
    ignoreWhitespace: true,
  });
  assert.equal(res.hunkCount, 1);
  assert.equal(res.modified, 1);
  const hunk = res.blocks[0];
  assert.equal(hunk.rows[0].kind, "equal");
  assert.equal(hunk.rows[0].leftText, "[17:40:42.280] [SFUD] Found flash chip");
  assert.equal(hunk.rows[0].rightText, "[18:01:05.910] [SFUD] Found flash chip");
  assert.equal(hunk.rows[1].kind, "mod");
  assert.equal(hunk.rows[1].leftSegments[0].changed, false);
  assert.ok(hunk.rows[1].leftSegments[0].text.startsWith("[17:40:42.375]"));
  assert.equal(hunk.rows[2].kind, "equal");
}

// 5. 大段未改动上下文折叠与展开
{
  const same = Array.from({ length: 16 }, (_, i) => `same line ${i + 1}`);
  const left = ["diff_left_top", ...same, "diff_left_bot"].join("\n");
  const right = ["diff_right_top", ...same, "diff_right_bot"].join("\n");
  const res = computeTextDiffJs(left, right, { contextLines: 2 });
  assert.equal(res.hunkCount, 2);
  const ctxIdx = res.blocks.findIndex((b) => b.type === "context");
  assert.ok(ctxIdx >= 0);

  const collapsed = buildDisplayRows(res, new Set(), false);
  assert.ok(collapsed.some((r) => r.kind === "gap"), "expected collapsed context gap");

  const expanded = buildDisplayRows(res, new Set([ctxIdx]), false);
  assert.equal(expanded.some((r) => r.kind === "gap"), false, "gap should disappear when expanded");
}

// 6. 带方向的时间戳 + 忽略大小写联合比对
{
  const left = "[04:50:01.100 RX] HELLO_CASE_TEST\n[04:50:01.200 RX] Linux 5.15";
  const right = "[04:51:09.999 RX] hello_case_test\n[04:51:10.005 RX] Linux 6.12";
  const sensitive = computeTextDiffJs(left, right, { ignoreTimestamps: true, ignoreCase: false });
  assert.equal(sensitive.modified, 2);
  const insensitive = computeTextDiffJs(left, right, { ignoreTimestamps: true, ignoreCase: true });
  assert.equal(insensitive.modified, 1);
  assert.equal(insensitive.blocks[0].rows[0].kind, "equal");
  assert.equal(insensitive.blocks[0].rows[1].kind, "mod");
}

// 7. Phase 2A: 忽略时间戳绝不抹平 TX/RX 方向差异（时间与方向拆分比对）
{
  assert.equal(stripTimestampKeepDirection("[17:40:42.280 RX] AT+VER"), "[RX] AT+VER");
  assert.equal(stripTimestampKeepDirection("[17:40:42.280 TX] AT+VER"), "[TX] AT+VER");
  assert.equal(stripTimestampKeepDirection("[17:40:42.280] [TX] AT+VER"), "[TX] AT+VER");
  const parsed = parseTimestampAndDirection("[17:40:42.280 RX] ping");
  assert.equal(parsed.dir, "RX");
  assert.equal(parsed.rest, "ping");

  const left = "[04:50:01.100 RX] HELLO\n[04:50:01.200 TX] PING";
  const right = "[04:51:09.999 TX] HELLO\n[04:51:10.005 TX] PING";
  const res = computeTextDiffJs(left, right, { ignoreTimestamps: true });
  assert.equal(res.identical, false, "TX vs RX must NEVER be flattened when ignoring timestamps");
  assert.equal(res.modified, 1);
  const modRow = res.blocks[0].rows[0];
  assert.equal(modRow.kind, "mod");
  assert.ok(modRow.leftSegments.some((s) => s.changed && s.text.includes("RX")), "RX direction diff must be highlighted");
  assert.ok(modRow.rightSegments.some((s) => s.changed && s.text.includes("TX")), "TX direction diff must be highlighted");
  assert.equal(modRow.leftSegments[0].changed, false, "timestamp itself stays unhighlighted");
  assert.equal(res.blocks[0].rows[1].kind, "equal", "same-direction TX lines match when ignoring timestamps");
}

// 8. Phase 2A: 原始报文比对保留空行、CR/LF、原始 HEX 与本端 TX / 对端 RX 区分
{
  const fmt = (ms) => `00:00:0${Math.floor(ms / 1000)}.000`;
  const leftRaw = formatRawPacketLines([
    { dir: "TX", ts_ms: 1000, text: "AT\r\n", hex: "41 54 0D 0A" },
    { dir: "RX", ts_ms: 2000, text: "OK\r\n\r\nREADY\r\n", hex: "4F 4B 0D 0A 0D 0A 52 45 41 44 59 0D 0A" },
  ], { fmtTs: fmt }).join("\n");
  const rightRaw = formatRawPacketLines([
    { dir: "RX", ts_ms: 5000, text: "AT\n", hex: "41 54 0A" },
    { dir: "RX", ts_ms: 6000, text: "OK\r\nREADY\r\n", hex: "4F 4B 0D 0A 52 45 41 44 59 0D 0A" },
  ], { fmtTs: fmt }).join("\n");

  assert.match(leftRaw, /\[TX\] AT␍␊  \|  41 54 0D 0A/);
  assert.match(leftRaw, /\[RX ·\] ␍␊/, "genuine blank line in raw packet diff must be preserved");
  const diff = computeTextDiffJs(leftRaw, rightRaw, { ignoreTimestamps: true });
  assert.equal(diff.identical, false, "TX vs RX, CRLF vs LF, HEX, and blank-line differences must be detected");
  assert.ok(diff.modified >= 1 && diff.deleted >= 1, "raw diff detects direction/EOL/HEX change and missing blank line");
}

console.log(JSON.stringify({ ok: true, tests: 8 }));
