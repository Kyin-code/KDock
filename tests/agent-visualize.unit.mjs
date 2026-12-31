import assert from "node:assert/strict";
import {
  PALETTE,
  paletteKey,
  color,
  normalize,
  parsePinoutFence,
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

// Auto-preview applies to explicit assistant pinout JSON only, with valid
// dimensions or pin information. The legacy visualize parser is more permissive.
{
  const valid = {type:"pinout", package:"LQFP-100", body_mm:14, pitch_mm:0.5, ep_mm:0, land_pattern:true};
  assert.deepEqual(parsePinoutFence(JSON.stringify(valid)), valid);
  for (const patch of [
    {type:undefined}, {type:"package"}, {type:"svg"}, {svg:"<svg/>"},
    {pitch_mm:-1}, {ep_mm:[0,1]}, {package:"UNKNOWN"}, {pin_count:99},
    {pins:"VDD"}, {pins:[false]}, {land_pattern:"true"},
  ]) assert.equal(parsePinoutFence(JSON.stringify({...valid,...patch})),null);
  for (const raw of ["[]","null",'{"type":"pinout"}',"{bad json}", "x".repeat(65537)]) {
    assert.equal(parsePinoutFence(raw),null);
  }
}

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

// 7. Mixed scripts, narrow viewport and dense/unsorted samples.
import { fitLabel, labelWidth, layoutTicks, indexSamples, nearestSample } from "../src/agent-visualize-layout.js";
import { renderVisualization } from "../src/agent-visualize.js";
import { serializeSvgForExport } from "../src/agent-visualize-svg.js";

const longName = "电压通道🔋_CLK_OUT_123456789".repeat(4);
assert.ok(labelWidth(fitLabel(longName, 84)) <= 84);
assert.equal(fitLabel("A🔋B", 22), "A…");
for (const width of [300, 480, 720, 1920, 3840]) {
  const ticks = layoutTicks(Array.from({ length: 61 }, (_, i) => ({ label: longName + i, x: i * width / 60 })), 0, width);
  assert.ok(ticks.length >= 2);
  assert.equal(ticks[0].label, longName + 0);
  assert.equal(ticks.at(-1).label, longName + 60);
  ticks.forEach((tick, i) => {
    assert.ok(tick.start >= 0 && tick.end <= width);
    if (i) assert.ok(ticks[i - 1].end + 8 <= tick.start);
  });
}
const samples = indexSamples([[20, 11], [2, 15], [2, 3], [6, 0]]);
assert.equal(nearestSample(samples, 3, 4).index, 2);
assert.equal(nearestSample(samples, 2, 14).index, 1);
assert.equal(nearestSample([], 10, 7), null);

// 8. Exercise the actual drawing and interaction code without a browser.
class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attrs = new Map();
    this.dataset = {};
    this.style = {};
    this.events = {};
    this.classList = { add() {}, toggle() {} };
    this.offsetWidth = 128;
    this.offsetHeight = 32;
    this.clientWidth = 480;
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
  appendChild(n) { n.remove(); this.children.push(n); n.parentNode = this; return n; }
  insertBefore(n) { this.children.unshift(n); n.parentNode = this; }
  replaceChildren() { this.children = []; }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(n => n !== this);
    this.parentNode = null;
  }
  addEventListener(k, fn) { this.events[k] = fn; }
  contains(n) { return n === this || this.children.some(c => c.contains(n)); }
  matches(selector) {
    if (selector.startsWith("[")) return this.attrs.has(selector.slice(1, -1));
    if (selector.startsWith(".")) return (this.className || this.attrs.get("class") || "").split(" ").includes(selector.slice(1));
    return this.tag === selector;
  }
  closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector); }
  querySelectorAll(selector) {
    return this.children.flatMap(c => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
  find(selector) {
    const node = this.querySelectorAll(selector)[0];
    assert.ok(node, selector + " missing " + (this.querySelectorAll(".agviz-error")[0]?.textContent || ""));
    return node;
  }
  cloneNode() {
    const copy = new Element(this.tag);
    copy.attrs = new Map(this.attrs);
    copy.textContent = this.textContent;
    copy.append(...this.children.map(c => c.cloneNode()));
    return copy;
  }
  getBoundingClientRect() { return { left: 0, top: 0, right: 480, bottom: 260, width: 480, height: 260 }; }
  getScreenCTM() { return { inverse: () => ({ a: 1 }) }; }
}
globalThis.document = {
  documentElement: { dataset: { theme: "system", resolvedTheme: "light" } },
  createElement: name => new Element(name),
  createElementNS: (_, name) => new Element(name),
  createTextNode: text => Object.assign(new Element("#text"), { textContent: text }),
};
globalThis.DOMPoint = class {
  constructor(x, y) { Object.assign(this, { x, y }); }
  matrixTransform() { return this; }
};
globalThis.XMLSerializer = class { serializeToString(node) { return node; } };
assert.equal(color("palette:5"), color("palette:5", true));
document.documentElement.dataset.resolvedTheme = "dark";
assert.equal(color("palette:5"), color("palette:5", false));

function draw(config, width = 480) {
  const mount = new Element("div");
  mount.clientWidth = width;
  renderVisualization(mount, config);
  const svg = mount.find("svg");
  const stage = mount.find(".agviz-stage");
  const tip = mount.find(".agviz-tip");
  return { mount, svg, stage, tip };
}
// A non-zero span below 1e-9 still occupies the full plot. Compare actual
// geometry against both rendered axes, then inspect the endpoint's exact tip.
for (const end of [1e-10, 1e-14, 1e-18]) {
  const micro = draw({
    type: "line", aspect: "equal", x_unit: "s", y_unit: "V",
    series: [{ name: "ADC", points: [[0, 0], [end, end]] }],
  });
  const [origin, last] = micro.svg.querySelectorAll("circle");
  const [vertical, horizontal] = micro.svg.querySelectorAll(".agviz-axis");
  const attr = (node, key) => Number(node.getAttribute(key));
  assert.ok(Math.abs(attr(origin, "cx") - attr(horizontal, "x1")) < 1e-6);
  assert.ok(Math.abs(attr(origin, "cy") - attr(vertical, "y2")) < 1e-6);
  assert.ok(Math.abs(attr(last, "cx") - attr(horizontal, "x2")) < 1e-6);
  assert.ok(Math.abs(attr(last, "cy") - attr(vertical, "y1")) < 1e-6);
  assert.ok(attr(last, "cx") - attr(origin, "cx") > 100);
  for (const cls of [".agviz-xtick", ".agviz-ytick"]) {
    const values = micro.svg.querySelectorAll(cls).map(t => Number(t.textContent));
    assert.ok(values.includes(0) && values.includes(end));
    assert.equal(new Set(values).size, values.length);
  }
  micro.stage.events.pointermove({ target: last, clientX: attr(last, "cx"), clientY: attr(last, "cy") });
  assert.equal(micro.tip.textContent, end + "s · ADC: " + end + "V");
  const equal = computePlotBox({
    width: 610, height: 310, hasExplicitHeight: true, compact: false, numericX: true,
    xDomain: [0, 2 * end, end], yDomain: [0, end, end / 2], equalAspect: true,
  });
  assert.ok(Math.abs(equal.plotW / equal.plotH - 2) < 1e-8);
}
const graph = draw({
  type: "line", x: Array.from({ length: 144 }, (_, i) => longName + i),
  series: [{ name: "ADC", values: Array(144).fill(3.14159265) }], y_unit: "V", y_label: longName,
});
assert.equal(graph.svg.querySelectorAll(".agviz-mark").length, 0);
graph.stage.events.pointermove({ target: graph.svg, clientX: 230, clientY: 102 });
assert.match(graph.tip.textContent, /ADC: 3\.14159265V/);
assert.equal(graph.tip.hidden, false);
graph.svg.setAttribute("style", "width:300%;max-height:none;fill:#abc;stroke:currentColor");
const snapshot = serializeSvgForExport(graph.svg);
assert.equal(snapshot.getAttribute("style"), "fill:#abc;stroke:currentColor");
assert.equal(snapshot.getAttribute("width"), "480");
assert.equal(snapshot.querySelectorAll("[data-agviz-overlay]").length, 0);
assert.equal(graph.svg.querySelectorAll("[data-agviz-overlay]").length, 1);
graph.stage.events.scroll();
assert.equal(graph.tip.hidden, true);
const buttons = graph.mount.querySelectorAll("button");
buttons[2].onclick();
assert.equal(graph.svg.style.width, "125%");
graph.stage.scrollLeft = 110;
graph.stage.scrollTop = 80;
buttons[1].onclick();
assert.equal(graph.svg.style.width, "100%");
assert.equal(graph.stage.scrollLeft + graph.stage.scrollTop, 0);

for (const width of [300, 480, 3840]) {
  const one = draw({ type: "line", series: [{ points: [["left", 4], ["right", 6]], show_dots: false }] }, width);
  assert.ok(one.svg.find(".agviz-line").getAttribute("d").startsWith("M"));
  assert.equal(one.svg.querySelectorAll(".agviz-mark").length, 0);
  const { svg } = draw({ type: "scatter", show_labels: true, series: [{ points: [[1, 2, longName], [1, 2, longName], [1, 2, longName]] }] }, width);
  assert.ok(svg.querySelectorAll(".agviz-pt-label").length < 3);
  const ic = draw({ type: "package", package: "LQFP-144", pins: [longName], chip_label: longName }, width);
  const rightDim = ic.svg.querySelectorAll(".agviz-dim-text").find(el => el.getAttribute("transform")?.startsWith("rotate(90"));
  const frameWidth = Number(ic.svg.getAttribute("viewBox").split(" ")[2]);
  assert.ok(frameWidth - Number(rightDim.getAttribute("x")) >= 11);
  const lead = ic.svg.find(".agviz-pin-lead");
  ic.stage.events.pointermove({ target: lead, clientX: 22, clientY: 90 });
  assert.ok(ic.tip.textContent.includes(longName) && ic.tip.textContent.includes(" mm"));
  assert.equal(ic.svg.find("[data-agviz-overlay]").children.length, 2);
  assert.equal(ic.svg.querySelectorAll(".agviz-pin-lead").length, 144);
  assert.ok(ic.svg.find(".agviz-ic-title").textContent.endsWith("…"));
  const grid = draw({ type: "pinout", package: "BGA-64", pins: [longName] }, width);
  assert.equal(grid.svg.find(".agviz-bga-lbl").textContent, "A1");
  const wave = draw({ type: "timing", signals: [{ name: longName, wave: "P..=..", data: [longName] }] }, width);
  assert.match(wave.svg.find(".agviz-timing-trace").getAttribute("data-viz-tip"), /↑/);
  assert.ok(wave.svg.find(".agviz-timing-name").textContent.endsWith("…"));
  const reg = draw({ type: "register", bits: 32, fields: [{ bit: 0, name: longName, reset: 0 }] }, width);
  assert.ok(reg.svg.querySelectorAll("[data-viz-tip]").some(el => el.getAttribute("data-viz-tip").includes("Reset=0")));
  assert.ok(parseInt(reg.svg.style.minWidth, 10) >= 352);
}
// Live-LLM regression: LLMs frequently emit ep_mm: 0 / [0, 0] / "none" for non-EP packages like LQFP-100.
for (const noEp of [0, [0, 0], false, "", "none", "None"]) {
  const lqfp = draw({
    type: "pinout",
    package: "LQFP-100",
    body_mm: 14,
    lead_span_mm: 16,
    pitch_mm: 0.5,
    ep_mm: noEp,
    land_pattern: true,
    pins: { "1": { name: "PE2", group: "gpio" } },
  }, 680);
  assert.equal(lqfp.mount.querySelectorAll(".agviz-error").length, 0);
  assert.equal(lqfp.svg.querySelectorAll(".agviz-pin-lead").length, 100);
  assert.equal(lqfp.svg.querySelectorAll(".agviz-ep-pad").length, 0);
}
for (const badEp of [-1, [0, 3], [3, 0], "bad"]) {
  const badMount = new Element("div");
  badMount.clientWidth = 680;
  renderVisualization(badMount, { type: "pinout", package: "LQFP-100", ep_mm: badEp });
  assert.ok(badMount.querySelectorAll(".agviz-error").length > 0, `ep_mm=${JSON.stringify(badEp)} must fail`);
}

{
  const config = {
    type: "pinout", package: "LQFP-100",
    pins: ["SCK", "MISO", "MOSI"].map((suffix, i) => ({
      pin: i + 10, name: "SPI2_" + suffix, group: "SPI2",
    })),
  };
  const layout = buildPinoutLayout(config);
  assert.equal(layout.pins[0].group, "unnamed");
  assert.notEqual(layout.pins[9].color, layout.pins[0].color);
  assert.equal(layout.pins.filter(p => p.highlight).length, 3);
  const ic = draw(config);
  assert.equal(ic.svg.querySelectorAll(".agviz-pin-flag").length, 3);
  assert.equal(ic.svg.querySelectorAll(".is-highlight").length, 3);
  assert.equal(ic.svg.querySelectorAll("title").length, 0);
  assert.equal(ic.svg.querySelectorAll("[data-tip]").length, 0);
  const lead = ic.svg.find(".agviz-pin-lead");
  assert.match(lead.getAttribute("aria-label"), /Pin 1 /);
  ic.stage.events.pointermove({ target: lead, clientX: 6, clientY: 20 });
  assert.equal(ic.mount.querySelectorAll(".agviz-tip").length, 1);
  // Stage and canvas extend below the chat scrollport. Exercise CSS zoom
  // with viewport-space DOMRects and unscaled offset/client dimensions.
  const canvas = ic.mount.find(".agviz-canvas");
  const scroll = new Element("div");
  const bounds = (left, top, width, height) =>
    ({ left, top, width, height, right: left + width, bottom: top + height });
  const originalStyle = globalThis.getComputedStyle;
  try {
    globalThis.getComputedStyle = () => ({ overflowX: "auto", overflowY: "auto" });
    ic.stage.parentElement = canvas;
    canvas.parentElement = scroll;
    scroll.parentElement = ic.mount;
    ic.svg.querySelector = () => ({ getBoundingClientRect: () => bounds(170, 60, 330, 460) });
    for (const scale of [1, 1.25, 1.5]) {
      for (const [node, height, y] of [[scroll, 190, 105], [canvas, 580, 24], [ic.stage, 550, 34]]) {
        node.clientLeft = node.clientTop = 0;
        node.offsetWidth = node.clientWidth = 480;
        node.clientHeight = height;
        node.getBoundingClientRect = () => bounds(40, y, 480 * scale, height * scale);
      }
      for (const clientY of [108, 276]) {
        ic.stage.events.pointermove({ target: lead, clientX: 120, clientY });
        const top = parseFloat(ic.tip.style.top) * scale + 24;
        const bottom = top + ic.tip.offsetHeight * scale;
        assert.equal(ic.tip.hidden, false);
        assert.ok(top >= 105 && bottom <= 105 + 190 * scale);
        assert.ok(clientY < top || clientY > bottom);
      }
    }
  } finally {
    if (originalStyle) globalThis.getComputedStyle = originalStyle;
    else delete globalThis.getComputedStyle;
  }
  const originalViewBox = ic.svg.getAttribute("viewBox");
  const exported = serializeSvgForExport(ic.svg);
  const legend = exported.find(".agviz-export-legend");
  const labels = legend.querySelectorAll("text");
  assert.deepEqual(labels.map(t => t.textContent), ["未定义", "SPI2", "Pin 1 标记"]);
  assert.equal(legend.querySelectorAll("circle").length, labels.length);
  const originalHeight = Number(originalViewBox.split(" ")[3]);
  const exportedHeight = Number(exported.getAttribute("height"));
  assert.ok(labels.every(node => +node.getAttribute("y") > originalHeight + 12 &&
    +node.getAttribute("y") < exportedHeight));
  assert.equal(ic.svg.getAttribute("viewBox"), originalViewBox);
  assert.equal(ic.svg.querySelectorAll(".agviz-export-legend").length, 0);
  assert.equal(exported.querySelectorAll(".is-highlight").length, 3);
  assert.equal(exported.querySelectorAll(".agviz-pin-outline").length, 3);
  assert.equal(exported.querySelectorAll("[data-agviz-overlay]").length, 0);
  assert.ok(exported.querySelectorAll("title").some(node => node.textContent.includes("SPI2_SCK")));
  const grouped = buildPinoutLayout({ ...config, groups: [
    { name: "spi2", pins: [7, "9"] },
  ], highlight: [90] });
  assert.equal(grouped.pins[6].group, grouped.pins[10].group);
  assert.equal(grouped.pins[8].highlight, true);
  assert.equal(grouped.pins[89].highlight, true);
  assert.equal(grouped.pins[7].highlight, false);
}
delete globalThis.document;
delete globalThis.DOMPoint;
delete globalThis.XMLSerializer;
console.log("Responsive SVG, labels, hardware, exact hover values, zoom and export passed");
