import assert from "node:assert/strict";
import {
  DECODERS,
  DEC_CATS,
  mkCtx,
  decList,
  decDefaults,
  normalizeDec,
  decodeItems,
  decBrief,
  fmtItems,
} from "../src/logic-decoders.js";
import { scenarioList, buildScenario } from "../src/logic-demo.js";
import {
  sanitizeVcdName,
  vcdCode,
  parseBinBytes, formatBinBytes,
  parseVcdText,
  parseCsvText,
  formatVcdText,
  formatCsvText,
} from "../src/logic-io.js";

function run(name, fn) {
  fn();
  console.log(`PASS ${name}`);
}

run("decoder registry metadata, defaults, and normalizeDec", () => {
  const list = decList();
  assert.equal(list.length, 19, "expected all 19 protocol decoders");
  assert.ok(DEC_CATS.length >= 4);
  for (const item of list) {
    assert.ok(DECODERS[item.kind]);
    const def = decDefaults(item.kind, 0, 10);
    assert.ok(def && def.kind === item.kind);
    const norm = normalizeDec(def, 10);
    assert.equal(norm.err, undefined, `unexpected normalize error for ${item.kind}: ${norm.err}`);
    assert.ok(decBrief(norm.dec).length > 0);
  }
  assert.ok(normalizeDec({ kind: "unknown_proto" }, 10).err);
  assert.ok(normalizeDec({ kind: "uart", ch: 99 }, 4).err);
  const clamped = normalizeDec({ kind: "uart", ch: 0, baud: 10 }, 4);
  assert.equal(clamped.err, undefined);
  assert.equal(clamped.dec.baud, 300);
});

run("scenario bus decodes UART, PWM, I2C, SPI, DS18B20, NEC accurately", () => {
  const scns = scenarioList();
  assert.deepEqual(scns.map((s) => s.id), ["bus", "more", "enc"]);
  const bus = buildScenario("bus");
  assert.equal(bus.chans.length, 10);
  const ctx = mkCtx(bus.rate, bus.chans);
  const byKind = new Map();
  for (const d of bus.decoders) {
    const items = decodeItems(ctx, d);
    byKind.set(d.kind, items);
    assert.ok(items.length > 0, `bus decoder ${d.kind} produced no items`);
    assert.equal(items.filter((x) => x.cls === "err").length, 0, `bus decoder ${d.kind} had errors`);
  }

  const uartText = byKind.get("uart").map((x) => x.text).join(" ");
  assert.match(uartText, /'K'/);
  assert.match(uartText, /'D'/);
  assert.match(uartText, /'o'/);
  assert.match(uartText, /'c'/);
  assert.match(uartText, /'k'/);

  assert.match(byKind.get("pwm")[0].text, /1\.000 kHz 25\.0%/);

  const i2cText = byKind.get("i2c").map((x) => x.text).join(" | ");
  assert.match(i2cText, /0x50 W/);
  assert.match(i2cText, /0x10/);
  assert.match(i2cText, /0xA5/);
  assert.match(i2cText, /0x50 R/);
  assert.match(i2cText, /0x5A/);

  const spiText = byKind.get("spi").map((x) => x.text).join(" | ");
  assert.match(spiText, /0x9F/);
  assert.match(spiText, /0xEF/);
  assert.match(spiText, /0x40/);
  assert.match(spiText, /0x18/);

  const dsText = byKind.get("ds18b20").map((x) => x.text).join(" | ");
  assert.match(dsText, /25\.0625 °C ✓/);

  const necItems = byKind.get("nec");
  assert.equal(necItems.length, 2);
  assert.match(necItems[0].text, /0x00/);
  assert.match(necItems[0].text, /0x16/);

  const formatted = fmtItems(byKind.get("uart"), bus.rate, 3);
  assert.equal(formatted.length, 3);
  assert.ok(typeof formatted[0].t0_us === "number" && typeof formatted[0].text === "string");
});

run("scenario more decodes CAN, JTAG, I2S, PS/2 accurately", () => {
  const more = buildScenario("more");
  const ctx = mkCtx(more.rate, more.chans);
  const byKind = new Map();
  for (const d of more.decoders) {
    const items = decodeItems(ctx, d);
    byKind.set(d.kind, items);
    assert.ok(items.length > 0, `more decoder ${d.kind} produced no items`);
    assert.equal(items.filter((x) => x.cls === "err").length, 0, `more decoder ${d.kind} had errors`);
  }

  const canText = byKind.get("can").map((x) => x.text).join(" | ");
  assert.match(canText, /0x123 \[3\] 11 22 33/);
  assert.match(canText, /0x18DAF110 \[8\]/);

  const jtagText = byKind.get("jtag").map((x) => x.text).join(" | ");
  assert.match(jtagText, /BEEF/i);
  assert.match(jtagText, /0xE/);

  const i2sText = byKind.get("i2s").map((x) => x.text).join(" | ");
  assert.match(i2sText, /0x1234/);
  assert.match(i2sText, /0x5678/);
  assert.match(i2sText, /-2/);
  assert.match(i2sText, /0x0001/);

  const ps2Text = byKind.get("ps2").map((x) => x.text).join(" | ");
  assert.match(ps2Text, /0x1C/);
  assert.match(ps2Text, /0xF0/);
});

run("scenario enc decodes Manchester, Diff-Manchester, Miller, DHT22, 1-Wire, LIN, Modbus, SWD, DMX512", () => {
  const enc = buildScenario("enc");
  const ctx = mkCtx(enc.rate, enc.chans);
  const byKind = new Map();
  for (const d of enc.decoders) {
    const items = decodeItems(ctx, d);
    byKind.set(d.kind, items);
    assert.ok(items.length > 0, `enc decoder ${d.kind} produced no items`);
    assert.equal(items.filter((x) => x.cls === "err").length, 0, `enc decoder ${d.kind} had errors`);
  }

  for (const k of ["manchester", "diff_manchester", "miller"]) {
    const txt = byKind.get(k).map((x) => x.text).join(" ");
    assert.match(txt, /0x35/);
    assert.match(txt, /0xA5/);
    assert.match(txt, /0x0F/);
    assert.match(txt, /0x78/);
  }
  assert.match(byKind.get("dht").map((x) => x.text).join(" "), /55\.0%.*23\.5 °C ✓/);
  assert.match(byKind.get("onewire").map((x) => x.text).join(" "), /0x33/);
  assert.match(byKind.get("lin").map((x) => x.text).join(" "), /0x12.*01 02 03 04/);
  assert.match(byKind.get("modbus").map((x) => x.text).join(" "), /0x1122 0x3344/);
  const swdText = byKind.get("swd").map((x) => x.text).join(" | ");
  assert.match(swdText, /0x1BA01477/);
  assert.match(swdText, /A=0x04/);
  const dmxText = byKind.get("dmx512").map((x) => x.text).join(" | ");
  assert.match(dmxText, /128/);
  assert.match(dmxText, /255/);
});

run("all 19 decoders survive degenerate edge-case inputs without throwing or hanging", () => {
  const cases = [
    { name: "empty", n: 0, fill: () => 0 },
    { name: "one", n: 1, fill: () => 1 },
    { name: "all0", n: 256, fill: () => 0 },
    { name: "all1", n: 256, fill: () => 1 },
    { name: "alt", n: 256, fill: (i, ch) => (i + ch) & 1 },
  ];
  const t0 = performance.now();
  for (const tc of cases) {
    const chans = Array.from({ length: 6 }, (_, ch) => {
      const bits = new Uint8Array(tc.n);
      for (let i = 0; i < tc.n; i++) bits[i] = tc.fill(i, ch);
      return { name: `CH${ch}`, bits, on: true };
    });
    const ctx = mkCtx(1_000_000, chans);
    for (const spec of decList()) {
      const def = decDefaults(spec.kind, 0, chans.length);
      const items = decodeItems(ctx, def);
      assert.ok(Array.isArray(items), `${spec.kind} on ${tc.name} must return array`);
    }
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 2000, `degenerate fuzz took too long: ${elapsed.toFixed(1)}ms`);
});

run("logic-io VCD parsing handles multi-line timescale, $dumpvars, X/Z, non-zero tStart, and round-trip", () => {
  assert.equal(sanitizeVcdName("CH0 UART TX", 0), "CH0_UART_TX");
  assert.equal(sanitizeVcdName("   ", 3), "CH3");
  assert.notEqual(vcdCode(0), vcdCode(94));

  const vcd = [
    "$timescale",
    "  1 us",
    "$end",
    "$scope module top $end",
    "$var wire 1 ! clk $end",
    "$var wire 1 \" data $end",
    "$upscope $end",
    "$enddefinitions $end",
    "$dumpvars",
    "1!",
    "X\"",
    "$end",
    "#10",
    "0!",
    "1\"",
    "#20",
    "1!",
    "Z\"",
  ].join("\n");
  const parsed = parseVcdText(vcd);
  assert.equal(parsed.chans.length, 2);
  assert.equal(parsed.chans[0].name, "clk");
  assert.equal(parsed.chans[1].name, "data");
  assert.equal(Math.round(parsed.rate), 1_000_000);
  // tStart = 10us -> index 0 has clk=0, data=1; index 10 (20us) has clk=1, data=0 (Z -> 0)
  assert.equal(parsed.chans[0].bits[0], 0);
  assert.equal(parsed.chans[1].bits[0], 1);
  assert.equal(parsed.chans[0].bits[parsed.n - 1], 1);
  assert.equal(parsed.chans[1].bits[parsed.n - 1], 0);

  // Round-trip formatVcdText -> parseVcdText with spaces in channel names
  const orig = [
    { name: "CH0 UART", bits: new Uint8Array([1, 1, 0, 0, 1, 1, 0, 0]) },
    { name: "CH1 CLK", bits: new Uint8Array([0, 1, 0, 1, 0, 1, 0, 1]) },
  ];
  const exported = formatVcdText(orig, 1_000_000, 1000);
  assert.match(exported.text, /\$var wire 1 ! CH0_UART \$end/);
  assert.match(exported.text, /\$var wire 1 " CH1_CLK \$end/);
  assert.match(exported.text, /#0\n\$dumpvars\n1!\n0"\n\$end/);
  // Simultaneous edge at sample 2 (2_000_000 ps): only one #2000000 timestamp
  assert.equal((exported.text.match(/#2000000\n/g) || []).length, 1);

  const reimported = parseVcdText(exported.text);
  assert.equal(reimported.chans.length, 2);
  assert.equal(reimported.chans[0].name, "CH0_UART");
  assert.equal(reimported.chans[0].bits[0], 1);
  assert.equal(reimported.chans[1].bits[0], 0);
});

run("logic-io CSV parsing handles header, headerless time, bits-only, non-uniform edge timestamps, and round-trip", () => {
  // 1. Headerless with timestamps: must NOT treat row 0 as header
  const headerlessTime = [
    "0.000000,1,0",
    "0.000001,0,1",
    "0.000002,1,1",
  ].join("\n");
  const r1 = parseCsvText(headerlessTime);
  assert.equal(r1.chans.length, 2);
  assert.equal(r1.n, 3);
  assert.equal(Math.round(r1.rate), 1_000_000);
  assert.deepEqual([...r1.chans[0].bits], [1, 0, 1]);
  assert.deepEqual([...r1.chans[1].bits], [0, 1, 1]);

  // 2. Bits-only headerless
  const bitsOnly = "1,0\n0,1\n1,1\n";
  const r2 = parseCsvText(bitsOnly);
  assert.equal(r2.chans.length, 2);
  assert.equal(r2.n, 3);
  assert.deepEqual([...r2.chans[0].bits], [1, 0, 1]);

  // 3. Non-uniform edge-triggered timestamps (e.g. Saleae/PulseView edge CSV)
  const nonUniform = [
    '"Time [s]","SDA","SCL"',
    "0.000000,1,1",
    "0.000001,0,1",
    "0.000005,0,0",
    "0.000006,1,0",
  ].join("\n");
  const r3 = parseCsvText(nonUniform);
  assert.equal(r3.chans.length, 2);
  assert.equal(r3.chans[0].name, "SDA");
  assert.equal(r3.chans[1].name, "SCL");
  assert.equal(Math.round(r3.rate), 1_000_000);
  assert.equal(r3.n, 7); // 0..6 us at 1us step
  assert.deepEqual([...r3.chans[0].bits], [1, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual([...r3.chans[1].bits], [1, 1, 1, 1, 1, 0, 0]);

  // 4. Round-trip formatCsvText -> parseCsvText
  const orig = [
    { name: "TX", bits: new Uint8Array([1, 0, 1, 1, 0]) },
    { name: "RX", bits: new Uint8Array([0, 0, 1, 0, 1]) },
  ];
  const csv = formatCsvText(orig, 500_000, 100);
  const r4 = parseCsvText(csv.text);
  assert.equal(r4.chans.length, 2);
  assert.equal(r4.n, 5);
  assert.equal(Math.round(r4.rate), 500_000);
  assert.deepEqual([...r4.chans[0].bits], [1, 0, 1, 1, 0]);
  assert.deepEqual([...r4.chans[1].bits], [0, 0, 1, 0, 1]);
});

run("BIN, CSV and VCD reject ambiguous samples and preserve timing", () => {
  const raw = new Uint8Array([0, 0x80, 0x01, 0xff, 0]).subarray(1, 4);
  const { chans } = parseBinBytes(raw, 12e6);
  assert.deepEqual([...chans[7].bits], [1, 0, 1]);
  assert.deepEqual(formatBinBytes(chans, 12e6).bytes, raw);
  for (const bad of [[], [256], [-1], [1.4]]) assert.throws(() => parseBinBytes(bad, 1e6));
  assert.throws(() => formatBinBytes([...chans, chans[0]], 1e6));
  const csv = parseCsvText('Time [us],"A,1","B""2"\n0,1,0\n1,0,0\n3,0,1');
  assert.equal(csv.n, 4);
  assert.equal(csv.rate, 1e6);
  assert.deepEqual(parseCsvText(formatCsvText(csv.chans, csv.rate).text).chans.map(c => c.name), ["A,1", 'B"2']);
  for (const text of ["time,A\n0,1\n0,0", "time,A\n3,1\n2,0", "A,B\n0,1\n1", "A,B\n0,2", "A,B\n1,", 'time,"X\n0,1']) {
    assert.throws(() => parseCsvText(text), text);
  }
  for (const format of [formatBinBytes, formatCsvText, formatVcdText]) {
    assert.throws(() => format(chans, Infinity));
    assert.throws(() => format(chans, 1e6, -1));
    assert.throws(() => format([chans[0], { bits: [0] }], 1e6));
  }
  const vcd = formatVcdText(chans, 12e6);
  const decoded = parseVcdText(vcd.text);
  assert.equal(decoded.n, 3);
  assert.deepEqual(formatBinBytes(decoded.chans, decoded.rate).bytes, raw);
  assert.throws(() => parseVcdText("$var wire 8 ! vector $end\n#0\nb0000 !"));
  assert.throws(() => parseVcdText("$var wire 1 ! a $end\n#2\n0!\n#1"));
  assert.throws(() => parseVcdText(vcd.text.replace("1ps", "0ps")));
});

run("19 decoders keep event intervals valid under noise, jitter and truncation", () => {
  assert.ok(normalizeDec({ kind: "uart", ch: 0.5 }, 2).err);
  assert.ok(normalizeDec({ kind: "constructor" }, 2).err);
  for (const { id } of scenarioList()) {
    const sc = buildScenario(id, { glitchEvery: 613, jitter: 1, trimEnd: 97 });
    const short = sc.chans.map(c => ({ ...c, bits: c.bits.slice(0, 3072) }));
    const ctx = mkCtx(sc.rate, short);
    const saved = short.map(c => c.bits.slice());
    for (const { kind } of decList()) {
      const items = decodeItems(ctx, { ...decDefaults(kind, 0, short.length), glitchSamples: 1 });
      for (const item of items) {
        assert.ok(item.i0 >= 0 && item.i0 <= item.i1 && item.i1 < ctx.n, kind);
        assert.ok(item.text && !item.text.includes("NaN"), kind);
      }
    }
    assert.deepEqual(short.map(c => c.bits), saved);
  }
  const line = new Uint8Array(160).fill(1);
  line[3] = 0;
  assert.equal(decodeItems(mkCtx(1e6, [{ bits: line }]), { kind: "uart", ch: 0, baud: 100000 }).length, 0);
  line.fill(0, 130);
  const items = decodeItems(mkCtx(1e6, [{ bits: line }]), { kind: "uart", ch: 0, baud: 100000 });
  assert.ok(items.some(i => i.cls === "err" && i.aux.truncated));
});

run("LIN and DMX512 exercise the actual 15 ms CH4 and 30 ms CH6 demo frames", () => {
  const { rate, chans } = buildScenario("enc");
  const lin = { kind: "lin", ch: 4, baud: 19200 };
  const dmx = { kind: "dmx512", ch: 6, slots: 6 };
  const decode = (decoder, limit) => decodeItems(mkCtx(rate,
    chans.map(c => ({ ...c, bits: c.bits.slice(0, limit) }))), decoder);
  const valid = decode(lin);
  assert.equal(valid[0].i0, 15000);
  assert.equal(valid.at(-1).cls, "data");
  assert.equal(valid.at(-1).aux.data.length, 4);
  const header = decode(lin, 17292);
  assert.equal(header.at(-1).cls, "err");
  assert.equal(header.at(-1).aux.bytes, 3, "sync + PID + one byte cannot hold payload and checksum");
  const frame = decode(dmx);
  assert.equal(frame[0].i0, 30000);
  assert.deepEqual(frame.filter(i => i.cls === "data").map(i => i.aux.value), [128, 64, 255, 0, 127, 32]);
  const cut = decode(dmx, 30230).at(-1);
  assert.ok(cut.cls === "err" && cut.aux.slot === 2 && cut.aux.truncated);
  chans[6].bits.fill(0, 30256, 30260); // First stop bit of slot 2.
  const damaged = decode(dmx);
  assert.ok(damaged.some(i => i.cls === "err" && i.aux.slot === 2));
  assert.ok(damaged.some(i => i.aux.slot === 3 && i.aux.value === 255));
  assert.ok(!damaged.some(i => i.cls === "data" && i.aux.slot === 2));
  chans[6].bits.fill(0, 30260, 30264); // No trusted idle boundary: stop decoding this frame.
  assert.equal(decode(dmx).at(-1).aux.slot, 2);
});

run("VCD skips complete multiline comments in headers and samples", () => {
  const comment = "$comment\n#99999\n0!\n$var wire 1 ? ghost\n$timescale 0ps\n$end\n";
  const text = "$var wire 1 ! DATA $end\n#0\n1!\n#2\n0!\n";
  const actual = parseVcdText(comment + text.replace("#2", comment + "#2"));
  assert.equal(actual.chans.length, 1);
  assert.deepEqual([...actual.chans[0].bits], [1, 1, 0]);
  assert.throws(() => parseVcdText(text + "$comment\n0!"));
});

console.log("ALL LOGIC ANALYZER UNIT TESTS PASSED");
