import assert from "node:assert/strict";
import {
  computeSeriesStats,
  scalePlotCanvas,
  createLineStreamBuffer,
  decodeHexBytesToText,
  formatChartCsv,
  parseCsvRow,
  parseImportDocument,
  parseSessionEntries,
  parseTelemetryLine,
  stripAnsiAndPrefix,
} from "../src/live-chart.js";

// A sample-index export must retain nonuniform timing without adding a channel.
{
  const xs = Array.from({length:89},(_,i)=>i+1);
  const seconds = xs.map((_,i)=>i === 88 ? 4.454 : i/20);
  const csv = formatChartCsv(xs,[{key:"time_s",values:seconds},{key:"v",values:xs}],"sample");
  const dataset = parseImportDocument(csv);
  assert.equal(dataset.rows.length,89);
  assert.equal(dataset.rows.at(-1).tsMs,4454);
  assert.equal(dataset.rows.at(-1).x,89);
  assert.deepEqual(dataset.rows[0].entries,[{key:"v",value:1}]);
  const legacy = parseImportDocument("sample,v\n1,0\n2,1");
  assert.ok(legacy.rows.every(row=>row.tsMs === undefined));
}

// 1. ANSI 与常见日志前缀剥离
assert.equal(
  stripAnsiAndPrefix("\u001b[32m[17:40:42.280] [RX] [I/sensor] temp=25.3, hum=60.1\u001b[0m"),
  "temp=25.3, hum=60.1",
);
assert.equal(
  stripAnsiAndPrefix("I (12345) pid: kp=1.2 ki=0.05"),
  "kp=1.2 ki=0.05",
);
assert.equal(
  stripAnsiAndPrefix("[17:40:42.280] I/main main: app=0x08020000"),
  "app=0x08020000",
);

// 2. 自动解析：CSV / 空格 / 分号 / 科学计数法
{
  const r1 = parseTelemetryLine("1.23, 4.56, -7.89e-2");
  assert.equal(r1.format, "csv");
  assert.deepEqual(r1.entries, [
    { key: "CH1", value: 1.23 },
    { key: "CH2", value: 4.56 },
    { key: "CH3", value: -0.0789 },
  ]);

  const r2 = parseTelemetryLine("100 200;300");
  assert.equal(r2.format, "csv");
  assert.deepEqual(r2.entries.map((e) => e.value), [100, 200, 300]);
}

// 3. 自动解析：VOFA+ FireWater 单标签向量
{
  const r = parseTelemetryLine("d:1.23,4.56,7.89");
  assert.deepEqual(r.entries, [
    { key: "d_1", value: 1.23 },
    { key: "d_2", value: 4.56 },
    { key: "d_3", value: 7.89 },
  ]);
}

// 4. 自动解析：key=val / key:val + 自动剥离工程单位
{
  const r = parseTelemetryLine("[12:00:01.250] temp=25.3°C, hum=60.1%, vcc=3.30V i=120mA");
  assert.equal(r.format, "kv");
  assert.deepEqual(r.entries, [
    { key: "temp", value: 25.3 },
    { key: "hum", value: 60.1 },
    { key: "vcc", value: 3.3 },
    { key: "i", value: 120 },
  ]);

  const rColon = parseTelemetryLine("ch1:1.25 ch2:-4.5");
  assert.deepEqual(rColon.entries, [
    { key: "ch1", value: 1.25 },
    { key: "ch2", value: -4.5 },
  ]);

  // 重复键自动编号去重
  const rDup = parseTelemetryLine("adc=100, adc=200");
  assert.deepEqual(rDup.entries, [
    { key: "adc", value: 100 },
    { key: "adc#2", value: 200 },
  ]);
}

// 5. 自动解析：JSON 对象（含一层嵌套 & 日志前缀）
{
  const r = parseTelemetryLine('[12:34:56.789] {"temp": 25.3, "ok": true, "imu": {"ax": 0.12, "ay": -0.34}}');
  assert.equal(r.format, "json");
  assert.deepEqual(r.entries, [
    { key: "temp", value: 25.3 },
    { key: "imu.ax", value: 0.12 },
    { key: "imu.ay", value: -0.34 },
  ]);
}

// 6. 拒绝常见启动日志/十六进制地址/版本号/IP/日期噪声
for (const noisy of [
  "build=Dec  8 2026 17:35:46",
  "[17:40:42.280] I/main main: app=0x08020000 vtor=0x08020000",
  "ip=192.168.1.4 ver=1.2.3 date=2026-12-12 time=17:40:42",
  "[SFUD] Found a Macronix MX25U12832F flash chip. Size is 16777216 bytes.",
  "0x1234",
  "192.168.1.35",
  "",
]) {
  assert.equal(parseTelemetryLine(noisy), null, `should ignore non-telemetry line: ${noisy}`);
}

// 7. 自定义正则模式（位置捕获组、命名捕获组、语法错误兜底）
{
  const rPos = parseTelemetryLine("RAW ADC=1024 PWM=512 OK", {
    mode: "regex",
    customRegex: "ADC=(\\d+)\\s+PWM=(\\d+)",
  });
  assert.equal(rPos.format, "regex");
  assert.deepEqual(rPos.entries, [
    { key: "G1", value: 1024 },
    { key: "G2", value: 512 },
  ]);

  const rNamed = parseTelemetryLine("BUS 3.31V / 145mA", {
    mode: "regex",
    customRegex: "(?<volt>[\\d.]+)V\\s*/\\s*(?<curr>[\\d.]+)mA",
  });
  assert.deepEqual(rNamed.entries, [
    { key: "volt", value: 3.31 },
    { key: "curr", value: 145 },
  ]);

  const rBad = parseTelemetryLine("123", { mode: "regex", customRegex: "[unclosed" });
  assert.ok(rBad && typeof rBad.error === "string" && rBad.error.length > 0);
}

// 8. 半行流式缓冲（串口拆包、跨包 CRLF、多槽隔离、尾长上限）
{
  const buf = createLineStreamBuffer(64);
  assert.deepEqual(buf.push("main#1", "12.3"), []);
  assert.deepEqual(buf.push("main#1", "4,56.78\r"), ["12.34,56.78"]);
  assert.deepEqual(buf.push("main#1", "\n99,100\r\n7"), ["99,100"]);
  // 另一个连接槽不会干扰 main#1 的半行残尾
  assert.deepEqual(buf.push("main#2", "temp=20\n"), ["temp=20"]);
  assert.deepEqual(buf.push("main#1", ".5,8.5\n"), ["7.5,8.5"]);
  assert.deepEqual(buf.flush("main#1"), []);

  // 超长无换行噪声截断保护
  buf.push("main#3", "A".repeat(200));
  const flushed = buf.flush("main#3");
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].length, 64);
}

// 9. CSV 导出与通道统计
{
  const csv = formatChartCsv(
    [1, 2],
    [
      { key: "temp", label: "温度,C", values: [25.3, null] },
      { key: "hum", label: "hum", values: [60.1, 61.5] },
    ],
    "sample",
  );
  assert.equal(csv, 'sample,"温度,C",hum\r\n1,25.3,60.1\r\n2,,61.5\r\n');

  const st = computeSeriesStats([null, 10, -2.5, 42, null]);
  assert.deepEqual(st, { latest: 42, min: -2.5, max: 42, count: 3 });
}

// 10. HEX 解码与 RFC-4180 CSV 行解析
{
  assert.equal(decodeHexBytesToText("74 65 6D 70 3D 32 35 2E 33"), "temp=25.3");
  assert.deepEqual(parseCsvRow('1,"temp, C","a""b",3.30'), ["1", "temp, C", 'a"b', "3.30"]);
}

// 11. KDock 会话条目解析（只取 RX，跨分片拼行，保留历史 ts_ms）
{
  const toHex = (s) => Array.from(new TextEncoder().encode(s)).map((b) => b.toString(16).padStart(2, "0")).join(" ");
  const res = parseSessionEntries([
    { ts_ms: 1000, dir: "TX", data: toHex("temp=999\r\n") },
    { ts_ms: 1010, dir: "SYS", text: "connected" },
    { ts_ms: 1020, dir: "RX", data: toHex("temp=25.") },
    { ts_ms: 1050, dir: "RX", data: toHex("3C, hum=60.1%\r\n") },
    { ts_ms: 1550, dir: "RX", data: toHex("temp=26.0C, hum=59.0%\r\n") },
  ]);
  assert.equal(res.kind, "session");
  assert.equal(res.xMode, "time");
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0].tsMs, 1050);
  assert.equal(res.rows[1].tsMs, 1550);
  assert.deepEqual(res.rows[0].entries, [
    { key: "temp", value: 25.3 },
    { key: "hum", value: 60.1 },
  ]);
}

// 12. 本地文件导入：带表头 CSV（含时间轴/空单元）、KDock 会话 JSONL/CSV、JSON 数组
{
  // a) 标准带表头 CSV（含 time_s 列与空单元）
  const csvDoc = "\uFEFFtime_s,temp,hum\r\n0.0,25.0,60.0\r\n0.5,,59.5\r\n1.0,25.8,59.0\r\n";
  const rCsv = parseImportDocument(csvDoc);
  assert.equal(rCsv.kind, "table");
  assert.equal(rCsv.xMode, "time");
  assert.equal(rCsv.rows.length, 3);
  assert.equal(rCsv.rows[0].tsMs, 0);
  assert.equal(rCsv.rows[1].tsMs, 500);
  assert.deepEqual(rCsv.rows[1].entries, [{ key: "hum", value: 59.5 }]);
  assert.equal(rCsv.rows[2].tsMs, 1000);

  // b) KDock 保存的 .jsonl 会话文件（只取 RX）
  const toHex = (s) => Array.from(new TextEncoder().encode(s)).map((b) => b.toString(16).padStart(2, "0")).join(" ");
  const jsonl = [
    JSON.stringify({ ts_ms: 2000, dir: "TX", data: toHex("v=99\n") }),
    JSON.stringify({ ts_ms: 2100, dir: "RX", data: toHex("v=3.30V i=120mA\n") }),
    JSON.stringify({ ts_ms: 2200, dir: "RX", data: toHex("v=3.28V i=125mA\n") }),
  ].join("\n");
  const rJsonl = parseImportDocument(jsonl);
  assert.equal(rJsonl.kind, "session");
  assert.equal(rJsonl.rows.length, 2);
  assert.deepEqual(rJsonl.rows[0].entries, [{ key: "v", value: 3.3 }, { key: "i", value: 120 }]);

  // c) KDock 导出的会话 CSV：`ts_ms,dir,hex,ascii`
  const kdockCsv = [
    "ts_ms,dir,hex,ascii",
    `3000,TX,${toHex("1,2\n")},"1,2."`,
    `3100,RX,${toHex("10,20\n")},"10,20."`,
    `3250,RX,${toHex("12,24\n")},"12,24."`,
  ].join("\n");
  const rKdockCsv = parseImportDocument(kdockCsv);
  assert.equal(rKdockCsv.kind, "session");
  assert.equal(rKdockCsv.rows.length, 2);
  assert.equal(rKdockCsv.rows[0].tsMs, 3100);
  assert.deepEqual(rKdockCsv.rows[1].entries, [{ key: "CH1", value: 12 }, { key: "CH2", value: 24 }]);

  // d) JSON 对象数组
  const jsonArr = JSON.stringify([
    { t: 0, ax: 0.1, ay: -0.2 },
    { t: 0.2, ax: 0.3, ay: -0.1 },
  ]);
  const rArr = parseImportDocument(jsonArr);
  assert.equal(rArr.kind, "table");
  assert.equal(rArr.xMode, "time");
  assert.equal(rArr.rows.length, 2);
  assert.equal(rArr.rows[1].tsMs, 200);
  assert.deepEqual(rArr.rows[0].entries, [{ key: "ax", value: 0.1 }, { key: "ay", value: -0.2 }]);
}

console.log(JSON.stringify({ ok: true, suites: 12 }));

for (const zoom of [1, 1.25, 1.5, 1.6]) {
  const canvas = { width: 0, height: 0 };
  const plot = { width: 700, height: 300, ctx: { canvas, setTransform(...matrix) { this.matrix = matrix; } } };
  scalePlotCanvas(plot, 2 * zoom, 2);
  assert.equal(canvas.width, 1400 * zoom);
  assert.equal(canvas.height, 600 * zoom);
  assert.deepEqual(plot.ctx.matrix, [zoom, 0, 0, zoom, 0, 0]);
}
