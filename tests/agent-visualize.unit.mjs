import assert from "node:assert/strict";
import {
  PALETTE,
  paletteKey,
  color,
  normalize,
  computeNiceRange,
  analyzeCartesian,
  computePlotBox,
} from "../src/agent-visualize.js";
import {
  ALLOWED_SVG_TAGS,
  sanitizeUrlRef,
  sanitizeHref,
  sanitizeStyleAttr,
  parseViewBox,
} from "../src/agent-visualize-svg.js";
import {
  bgaRowLabel,
  classifyPinGroup,
  resolvePackageSpec,
  buildPinoutLayout,
} from "../src/agent-visualize-pinout.js";
import {
  buildBitfieldLayout,
  parseWaveString,
  buildTimingLayout,
} from "../src/agent-visualize-hw.js";

// 1. Palette & chart normalization
assert.ok(PALETTE.length >= 10, "palette should provide at least 10 distinct colors");
const firstSixDark = Array.from({ length: 6 }, (_, i) => color(paletteKey(i), false));
assert.equal(new Set(firstSixDark).size, 6, `first 6 palette colors must be distinct: ${firstSixDark}`);
assert.equal(normalize({ type: "sparkline", values: [1, 2, 3], height: 96 }).height, 96);
assert.equal(normalize({ type: "scatter", series: [{ points: [{ x: 0, y: 0 }] }], aspect: "equal" }).equalAspect, true);

// 2. Nice range & scatter numeric X + equal aspect ratio
const [yMin, yMax, yStep] = computeNiceRange([22, 45, 31, 58, 18, 36, 42, 49], { tickCount: 5, padRatio: 0 });
assert.deepEqual([yMin, yMax, yStep], [10, 60, 10]);

const lqfpScatter = normalize({
  type: "scatter",
  aspect: "equal",
  series: [
    { name: "Left", points: [{ x: -7.5, y: 6 }, { x: -7.5, y: -6 }] },
    { name: "Right", points: [{ x: 7.5, y: -6 }, { x: 7.5, y: 6 }] },
    { name: "Pin1", points: [{ x: -8.5, y: 7 }] },
  ],
});
const analyzed = analyzeCartesian(lqfpScatter, 720);
assert.equal(analyzed.numericX, true, "scatter points must enable numeric X axis");
assert.ok(analyzed.xDomain[0] < -8.5 && analyzed.xDomain[1] > 7.5, "scatter X domain must pad extreme points");
const box = computePlotBox({
  width: 720,
  height: lqfpScatter.height,
  hasExplicitHeight: false,
  compact: false,
  hasXLabel: true,
  numericX: analyzed.numericX,
  xDomain: analyzed.xDomain,
  yDomain: analyzed.yDomain,
  equalAspect: true,
});
const xScale = box.plotW / (analyzed.xDomain[1] - analyzed.xDomain[0]);
const yScale = box.plotH / (analyzed.yDomain[1] - analyzed.yDomain[0]);
assert.ok(Math.abs(xScale - yScale) < 1e-6, `equal aspect must match scales (${xScale} vs ${yScale})`);

// 3. SVG sanitizer primitives
assert.equal(ALLOWED_SVG_TAGS.has("script"), false);
assert.equal(ALLOWED_SVG_TAGS.has("foreignobject"), false);
assert.equal(ALLOWED_SVG_TAGS.has("iframe"), false);
assert.equal(ALLOWED_SVG_TAGS.has("rect"), true);
assert.equal(ALLOWED_SVG_TAGS.get("lineargradient"), "linearGradient");

assert.equal(sanitizeUrlRef("url(#grad1)", "s1_"), "url(#s1_grad1)");
assert.equal(sanitizeUrlRef("url(#grad1) #fff", "s1_"), "url(#s1_grad1) #fff");
assert.equal(sanitizeUrlRef("url(https://evil.test/x.svg#a)", "s1_"), null);
assert.equal(sanitizeUrlRef("url(javascript:alert(1))", "s1_"), null);
assert.equal(sanitizeUrlRef("hsl(var(--primary))", "s1_"), "hsl(var(--primary))");

assert.equal(sanitizeHref("#arrow", "s2_"), "#s2_arrow");
assert.equal(sanitizeHref("https://evil.test/x", "s2_"), null);
assert.equal(sanitizeHref("javascript:alert(1)", "s2_"), null);

assert.equal(
  sanitizeStyleAttr("fill: url(#g1); background: url(https://evil); stroke-width: 2; behavior: url(x)", "p_"),
  "fill:url(#p_g1);stroke-width:2",
);
assert.deepEqual(parseViewBox("0 0 400 300"), { minX: 0, minY: 0, width: 400, height: 300, text: "0 0 400 300" });
assert.deepEqual(parseViewBox("", "500px", "250px"), { minX: 0, minY: 0, width: 500, height: 250, text: "0 0 500 250" });

// 4. IC package pinout layout
const lqfp100 = buildPinoutLayout({ package: "LQFP-100" });
assert.equal(lqfp100.spec.displayName, "LQFP-100");
assert.equal(lqfp100.spec.bodyW, 14);
assert.equal(lqfp100.spec.leadSpan, 16);
assert.equal(lqfp100.spec.pitch, 0.5);
assert.equal(lqfp100.pins.length, 100);
// Check JEDEC CCW closure: pin 1 top-left, pin 25 bottom-left, pin 26 bottom-left, pin 50 bottom-right, pin 51 right-bottom, pin 100 top-left
assert.deepEqual([lqfp100.pins[0].xMm, lqfp100.pins[0].yMm], [-8, -6]);
assert.deepEqual([lqfp100.pins[24].xMm, lqfp100.pins[24].yMm], [-8, 6]);
assert.deepEqual([lqfp100.pins[25].xMm, lqfp100.pins[25].yMm], [-6, 8]);
assert.deepEqual([lqfp100.pins[49].xMm, lqfp100.pins[49].yMm], [6, 8]);
assert.deepEqual([lqfp100.pins[50].xMm, lqfp100.pins[50].yMm], [8, 6]);
assert.deepEqual([lqfp100.pins[99].xMm, lqfp100.pins[99].yMm], [-6, -8]);

const qfn32 = resolvePackageSpec({ package: "QFN-32" });
assert.equal(qfn32.family, "qfn");
assert.equal(qfn32.pinCount, 32);
assert.ok(Array.isArray(qfn32.ep) && qfn32.ep[0] > 3);

const dip8 = buildPinoutLayout({ package: "DIP-8", pins: ["VCC", "PB0", "NRST", "GND", "MOSI", "MISO", "SCK", "XTAL1"] });
assert.equal(dip8.pins.length, 8);
assert.equal(dip8.pins[0].group, "power");
assert.equal(dip8.pins[2].group, "reset");
assert.equal(dip8.pins[3].group, "gnd");
assert.equal(dip8.pins[4].group, "comm");
assert.equal(dip8.pins[7].group, "clock");
assert.equal(classifyPinGroup("PA0"), "gpio");
assert.equal(classifyPinGroup("NC"), "nc");

const bga = buildPinoutLayout({ package: "BGA-64" });
assert.equal(bga.pins.length, 64);
assert.equal(bga.pins[0].key, "A1");
assert.equal(bgaRowLabel(8), "J"); // JEDEC skips 'I'

// 5. Register bitfield layout
const bf32 = buildBitfieldLayout({
  bits: 32,
  fields: [
    { msb: 31, lsb: 24, name: "ADDR", access: "RW", reset: "0x00", desc: "Slave address" },
    { msb: 19, lsb: 12, name: "SPAN", access: "RW" }, // crosses row boundary 16|15
    { msb: 3, lsb: 1, name: "BR", access: "RW", reset: "000" },
    { bit: 0, name: "EN", access: "RW", reset: 0 },
  ],
}, { paletteKey });
assert.equal(bf32.rows.length, 2);
assert.equal(bf32.rows[0].hi, 31);
assert.equal(bf32.rows[0].lo, 16);
assert.equal(bf32.rows[1].hi, 15);
assert.equal(bf32.rows[1].lo, 0);
assert.ok(bf32.rows[0].cells.some((c) => c.name === "SPAN" && c.cellMsb === 19 && c.cellLsb === 16));
assert.ok(bf32.rows[1].cells.some((c) => c.name === "SPAN" && c.cellMsb === 15 && c.cellLsb === 12));
assert.ok(bf32.fields.some((f) => f.reserved && f.msb === 23 && f.lsb === 20));
assert.ok(bf32.fields.some((f) => f.reserved && f.msb === 11 && f.lsb === 4));

const bfSeq = buildBitfieldLayout({
  bits: 8,
  fields: [
    { bits: 1, name: "EN" },
    { bits: 3, name: "MODE" },
    { bits: 4, reserved: true },
  ],
}, { paletteKey });
assert.equal(bfSeq.rows.length, 1);
assert.equal(bfSeq.fields.find((f) => f.name === "MODE").msb, 3);
assert.equal(bfSeq.fields.find((f) => f.name === "MODE").lsb, 1);

// 6. Digital timing wave parser
const clkCycles = parseWaveString("0.P..|0");
assert.equal(clkCycles.length, 7);
assert.equal(clkCycles[2].kind, "clock");
assert.equal(clkCycles[3].kind, "clock");
assert.equal(clkCycles[4].kind, "clock");
assert.equal(clkCycles[5].gap, true);

const busCycles = parseWaveString("x.=.=2.z", ["CMD", "A0", "DATA"]);
assert.equal(busCycles[2].label, "CMD");
assert.equal(busCycles[3].start, false);
assert.equal(busCycles[4].label, "A0");
assert.equal(busCycles[5].label, "DATA");
assert.equal(busCycles[7].ch, "z");

const timing = buildTimingLayout({
  signals: [
    { name: "CS#", wave: "10......1" },
    { name: "SCK", wave: "0.P.....0" },
    { name: "MOSI", wave: "x.=.=.=.x", data: ["CMD", "A0", "D0"] },
  ],
});
assert.equal(timing.maxCycles, 9);
assert.equal(timing.lanes.length, 3);

console.log(JSON.stringify({
  ok: true,
  paletteColors: PALETTE.length,
  lqfp100Pins: lqfp100.pins.length,
  bitfieldRows: bf32.rows.length,
  timingCycles: timing.maxCycles,
}, null, 2));

for (const pkg of ["XYZ-8","QFN-31","LQFP-300","SOIC-7","BGA-63","DIP","BADQFP-64"]) {
  assert.throws(()=>resolvePackageSpec({package:pkg}),pkg);
}
assert.throws(()=>resolvePackageSpec({package:"DIP-8",count:10}));
assert.throws(()=>resolvePackageSpec({package:"DIP-8",direction:"cw"}));
assert.throws(()=>buildPinoutLayout({package:"DIP-8",pins:[{pin:1},{pin:1}]}));
assert.throws(()=>buildPinoutLayout({package:"BGA-64",pins:{"1":"X",A1:"Y"}}));
assert.throws(()=>buildPinoutLayout({package:"DIP-8",pins:{"9":"X"}}));
assert.equal(buildPinoutLayout({package:"DIP-8",pins:["CLK"]}).spec.missing,7);
