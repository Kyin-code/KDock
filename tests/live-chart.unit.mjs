import assert from "node:assert/strict";
import {
  computeSeriesStats,
  createLineStreamBuffer,
  formatChartCsv,
  parseTelemetryLine,
  stripAnsiAndPrefix,
} from "../src/live-chart.js";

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

console.log(JSON.stringify({ ok: true, suites: 9 }));
