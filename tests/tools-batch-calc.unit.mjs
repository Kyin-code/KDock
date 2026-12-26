import assert from "node:assert/strict";
import { test } from "node:test";
import { VB_IFACES, VB_PRESETS, vbCompute, vbVerdict } from "../src/video-bandwidth.js";

test("invalid video inputs and derived timing never yield a supported interface", () => {
  const base = { width: 1920, height: 1080, refreshRate: 60, colorDepth: 8 };
  for (const field of Object.keys(base)) {
    for (const value of [-60, -1, 0, NaN, Infinity, -Infinity, "", null]) {
      assert.throws(() => vbCompute({ ...base, [field]: value }), e => e.field === field);
    }
  }
  for (const param of [{ width: 1 }, { height: 0.2 }, { refreshRate: 65537 },
    { width: Number.MAX_VALUE }, { colorDepth: Number.MAX_VALUE }]) {
    assert.throws(() => vbCompute({ ...base, ...param }));
  }
  for (const preset of [...VB_PRESETS, { ...base, refreshRate: 59.94 }]) {
    const signal = vbCompute(preset);
    assert.ok(signal.maximum > 0 && Number.isFinite(signal.maximum));
  }
  const signal = vbCompute(base);
  const hdmi = VB_IFACES.find(f => f.key === "hdmi_20");
  assert.ok(vbVerdict(hdmi, signal).ok);
  for (const maximum of [-3.154e9, 0, NaN, Infinity]) {
    assert.equal(vbVerdict(hdmi, { ...signal, maximum }).ok, false);
  }
});
import { batchSearch, nextBatchHit } from "../src/search-modes.js";
import { batchDiagnostics, formatBatchJson, formatBatchStatus, calcEval, calcFoldedHighWord, createBatchLinkMonitor, dcParse, formatToolJson, jsonErrorLocation, wordView, initCalc, parseBatchGap, runBatchQueue } from "../src/tools-batch-calc.js";
import {
  computeLogicCanvasMetrics,
  computeDecodeTracks,
  placeDecodeLabel,
  placeDecodeReadout,
  logicMinSpan,
  logicTotalDuration,
  sampleColumnEnvelope,
  searchLogicMatches,
} from "../src/logic-analyzer.js";

function fixture() {
  const target = { slotId: 7, connected: true, epoch: 10, mode: "text", lineEnding: "crlf" };
  const controller = new AbortController();
  const writes = [], records = [], progress = [];
  return {
    target, lines: ["A", "B"], gap: 0, signal: controller.signal, controller, writes, records, progressLog: progress,
    current: () => target,
    write: async (args) => { writes.push(args); return args.payload; },
    record: (...args) => records.push(args),
    progress: (n) => progress.push(n),
  };
}

test("invalid batch gaps never result in an unpaced write", async () => {
  assert.equal(parseBatchGap("0"), 0);
  assert.equal(parseBatchGap(" 60000 "), 60000);
  for (const gap of ["", "  ", -1, 1.5, 60001, Infinity, "NaN", null]) {
    const job = fixture();
    job.gap = gap;
    await assert.rejects(runBatchQueue(job), RangeError);
    assert.equal(job.writes.length, 0);
  }
});

test("arbitrary-radix integers retain signs, full width and group separators", t => {
  globalThis.window = {};
  t.after(() => { delete globalThis.window; });
  assert.equal(dcParse("-0x8000_0000_0000_0000"), -(1n << 63n));
  assert.equal(dcParse("+0b1010 0101"), 165n);
  assert.equal(dcParse("0o777"), 511n);
  assert.equal(dcParse("18,446,744,073,709,551,615"), (1n << 64n) - 1n);
  assert.equal(dcParse("z", 36), 35n);
  for (const bad of ["0b2", "-0x", "0x-ff", "0o8", "--2", ""]) assert.throws(() => dcParse(bad));
  assert.throws(() => dcParse("2", 37), RangeError);
});

test("batch snapshots the input, slot, mode and EOL", async () => {
  const job = fixture();
  const running = runBatchQueue(job);
  job.lines[1] = "C";
  Object.assign(job.target, { mode: "hex", lineEnding: "none" });
  assert.deepEqual(await running, { sent: 2, status: "done" });
  assert.deepEqual(job.writes, ["A", "B"].map((payload) => ({
    payload, slotId: 7, mode: "text", lineEnding: "crlf",
  })));
  assert.deepEqual(job.progressLog, [1, 2]);
});

test("disconnected, stale stats or missing slot cannot write", async () => {
  for (const override of [{ connected: false }, { slotId: 0 }, { slotId: undefined }, { reconnecting: true }]) {
    const job = fixture();
    Object.assign(job.target, override);
    assert.equal((await runBatchQueue(job)).status, "disconnected");
    assert.equal(job.writes.length, 0);
  }
  const job = fixture();
  job.checkLink = async () => false;
  assert.equal((await runBatchQueue(job)).status, "disconnected");
  assert.equal(job.writes.length, 0);
});

test("a switch, disconnect or same-slot reconnect invalidates in-flight TX", async () => {
  for (const change of [{ slotId: 3 }, { connected: false }, { reconnecting: true }, { epoch: 11 }]) {
    const job = fixture();
    const running = runBatchQueue(job);
    Object.assign(job.target, change);
    assert.deepEqual(await running, { sent: 1, status: "changed" });
    assert.equal(job.writes.length, 1);
    assert.deepEqual(job.records, []);
  }
});

test("changes during preflight and cancellation during a long gap are safe", async () => {
  const job = fixture();
  job.checkLink = async () => { job.target.epoch++; return true; };
  assert.equal((await runBatchQueue(job)).status, "changed");
  assert.equal(job.writes.length, 0);
  const slow = fixture();
  slow.gap = 60000;
  const running = runBatchQueue(slow);
  setTimeout(() => slow.controller.abort("stopped"), 5);
  assert.deepEqual(await running, { sent: 1, status: "stopped" });
  assert.equal(slow.writes.length, 1);
});

test("batch monitor fails closed until all events are registered", async () => {
  let disposed = 0;
  const monitor = createBatchLinkMonitor(async (name) => {
    if (name === "main://opened") throw new Error("not registered");
    return () => disposed++;
  }, () => {});
  const ready = monitor.start();
  assert.equal(monitor.state, "pending");
  await assert.rejects(ready, /not registered/);
  assert.equal(monitor.state, "failed");
  assert.equal(disposed, 4);
});

test("same-slot reopen cancels an in-flight line or a long gap and invalidates old ACKs", async () => {
  for (const duringGap of [false, true]) {
    const job = fixture();
    const handlers = new Map();
    const monitor = createBatchLinkMonitor(async (event, handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    }, (id) => {
      if (id === 7 || !id) job.controller.abort("changed");
    });
    await monitor.start();
    assert.equal(monitor.state, "ready");
    job.gap = 60000;
    const link = { ...job.target, label: "COM7" };
    job.current = () => ({ ...link, linkEpoch: monitor.epoch(7) });
    job.target = job.current();
    const running = runBatchQueue(job);
    if (duringGap) await new Promise((resolve) => setTimeout(resolve, 5));
    const opened = handlers.get("main://opened");
    opened({ payload: { slot_id: 9 } });
    assert.equal(job.signal.aborted, false);
    opened({ payload: { slot_id: 7, by: "agent" } });
    assert.deepEqual(await running, { sent: 1, status: "changed" });
    assert.equal(job.writes.length, 1);
    assert.equal(job.records.length, duringGap ? 1 : 0);
  }
});

test("switching stops scheduling, while only the original live connection may receive the ACK", async () => {
  const roundTrip = fixture();
  roundTrip.target.selectionEpoch = 1;
  const original = runBatchQueue(roundTrip);
  roundTrip.target.selectionEpoch += 2; // A → B → A，没有重开原连接
  assert.deepEqual(await original, { sent: 1, status: "changed" });
  assert.deepEqual(roundTrip.records, [["A", 7, true]]);

  for (const scenario of ["background", "reopened", "stopped"]) {
    const job = fixture();
    const a = { ...job.target };
    let active = a;
    job.current = (id) => id === 7 ? a : active;
    const running = runBatchQueue(job);
    if (scenario !== "stopped") active = { ...a, slotId: 8 };
    job.controller.abort(scenario === "stopped" ? "stopped" : "changed");
    if (scenario === "reopened") {
      a.epoch++;
      active = a;
    }
    await running;
    assert.equal(job.writes.length, 1);
    assert.deepEqual(job.records, scenario === "reopened" ? [] : [["A", 7, scenario === "stopped"]]);
  }
});

test("write failure stops immediately", async () => {
  const job = fixture();
  job.write = async () => { throw new Error("device error"); };
  await assert.rejects(runBatchQueue(job), /device error/);
  assert.equal(job.records.length, 0);
});

test("formatting, minifying and sorting do not round or normalize numbers", () => {
  const raw = '{"z":[-0,1.2300,2E+400,9007199254740993],"a":18446744073709551615}';
  const pretty = formatToolJson(raw, { indent: 4 });
  assert.equal(pretty.duplicate, null);
  assert.equal(formatToolJson(pretty.text, { indent: 0 }).text, raw);
  assert.equal(formatToolJson(raw, { indent: 0, sort: true }).text,
    '{"a":18446744073709551615,"z":[-0,1.2300,2E+400,9007199254740993]}');
});

test("duplicate detection uses decoded keys per object and preserves every value", () => {
  const raw = '{"__proto__":{"a":1,"\\u0061":2},"s":"a, \\"x\\":{ }","x":true}';
  assert.deepEqual(formatToolJson(raw, { indent: 0, sort: true }), { text: raw, duplicate: '"\\u0061"' });
  assert.equal(formatToolJson('[{"x":1},{"x":2}]').duplicate, null);
  assert.equal(formatToolJson('{"":1,"":2}').duplicate, '""');
  assert.throws(() => formatToolJson('{"x":1,}'), SyntaxError);
  assert.throws(() => formatToolJson("[01]"), SyntaxError);
});

test("integer expressions preserve low bits, signs and operator precedence above 2^53", t => {
  globalThis.window = {};
  globalThis.document = { documentElement: { dataset: { lang: "en" } } };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const all = (1n << 64n) - 1n;
  for (const [input, expected] of [
    ["0xFFFFFFFFFFFFFFFF & 0xFF", 255n],
    ["0x20000000000001", 9007199254740993n],
    ["0xFFFFFFFFFFFFFFFF", all],
    ["(1 << 63) | 0b1010", (1n << 63n) + 10n],
    ["0xFFFF_FFFF_FFFF_FFFF >> 60", 15n],
    ["0xFFFFFFFFFFFFFFFF ^ 0o377", all - 255n],
    ["~0xFFFFFFFF00000000 & 0xFFFFFFFFFFFFFFFF", 4294967295n],
    ["0xDEAD_BEEF + 18_446_744_073_709_551_615 - 0xDEADBEEF", all],
    ["18446744073709551615 * 3 / 3", all],
    ["-9 / 2", -4n], ["-9 % 2", -1n],
    ["2 ** 64 - 1", all], ["1 << 32 + 2", 1n << 34n],
    ["1.5 + .25", 1.75], ["2e-3 * 0xFF", 0.51], ["1.0 / 2", 0.5], ["2 ** -2", 0.25],
  ]) assert.equal(calcEval(input), expected, input);
  for (const bad of ["1/0", "1%0", "1 << 999999999", "2 ** 999999999", "0x_3", "3__4", "0b2"]) {
    assert.throws(() => calcEval(bad), bad);
  }
});

test("integer expression limits apply to intermediate results as well as the displayed result", t => {
  globalThis.document = { documentElement: { dataset: { lang: "en" } } };
  t.after(() => { delete globalThis.document; });
  assert.equal(calcEval("2 ** 16383 >> 16383"), 1n);
  assert.equal(calcEval("1 << 32"), 4294967296n);
  for (const expr of ["(2 ** 16384) - 1", "1 << 16384", "(1 << 8192) * (1 << 8192)",
    "((1 << 16383) + (1 << 16383)) >> 1", "2 ** (2 ** 100)"]) {
    assert.throws(() => calcEval(expr), RangeError, expr);
  }
});

test("calculator and JSON events mark old values, recover and update history language", (t) => {
  const hooks = [];
  function element() {
    return {
      value: "", style: {}, children: [], textContent: "", attrs: {},
      classList: { add() {}, toggle(key,on) { this[key] = on; } }, handlers: {}, dataset: {},
      addEventListener(key, handler) { this.handlers[key] = handler; },
      querySelectorAll(key) { return key === "button" ? this.children : []; },
      setAttribute(name, value) { this.attrs[name] = value; },
      removeAttribute(name) { delete this.attrs[name]; },
      replaceChildren(...nodes) { this.children = nodes; },
      focus() { document.activeElement = this; },
      setSelectionRange(start, end) { this.selection = [start, end]; },
      toggleAttribute(name, value) { this.attrs[name] = value; },
      append(...items) { this.children.push(...items); },
      appendChild(item) { this.append(item); },
      prepend(item) {
        this.children.unshift(item);
        item.remove = () => this.children.splice(this.children.indexOf(item), 1);
      },
      querySelector(selector) { return this.children.find((item) => "." + item.className === selector); },
      set innerHTML(value) { if (!value) this.children.length = 0; },
    };
  }
  const ids = [
    "calc-pad", "calc-expr", "calc-go", "calc-out", "calc-expr-line", "calc-sub", "calc-radix2", "calc-pad-hint",
    "calc-hist", "calc-hist-count", "calc-hist-clear", "calc-hist-clear-all", "calc-view", "calc-split", "dc-bits", "dc-num", "dc-out",
    "dc-json-in", "dc-json-out", "dc-json-fmt", "dc-json-check", "dc-json-hint",
    "dc-json-esc","dc-json-un","dc-json-toin","dc-json-min","dc-json-copy",
  ];
  const nodes = new Map(ids.map((id) => [id, element()]));
  const bases = ["dec", "hex", "oct", "bin"].map(base => Object.assign(element(),{ dataset: { base } }));
  const get = (id) => nodes.get(id);
  globalThis.document = {
    getElementById: get, createElement: element, documentElement: { dataset: { lang: "zh" } },
    querySelector: () => null, querySelectorAll: selector => selector === ".calcbasebtn" ? bases : [],
  };
  globalThis.window = { addEventListener() {}, kdockOnLang(fn) { hooks.push(fn); } };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => store.get(key), setItem: (key, v) => store.set(key, v), removeItem: key => store.delete(key),
  } });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else delete globalThis.localStorage;
  });
  initCalc();
  const pad = () => get("calc-pad").children;
  const pressMode = act => pad().find(b=>b.dataset.act === act).onclick();
  for (const base of ["hex","bin","dec"]) {
    pressMode("base:" + base);
    const active = pad().filter(b=>b.dataset.act.startsWith("base:") && b.classList.on);
    assert.deepEqual(active.map(b=>b.dataset.act),["base:" + base]);
    assert.equal(active[0].attrs["aria-pressed"],"true");
    assert.ok(!pad().some(b=>/\bhi\b/.test(b.className)));
    if (base === "hex") pressMode("float");
    const float = pad().find(b=>b.dataset.act === "float");
    assert.equal(float.classList.on,true);
    assert.equal(float.attrs["aria-pressed"],"true");
  }
  pressMode("float");
  assert.equal(pad().find(b=>b.dataset.act === "float").attrs["aria-pressed"],"false");
  const inputJson = get("dc-json-in"), resultJson = get("dc-json-out");
  inputJson.value = '{\n  "bad": }';
  get("dc-json-check").onclick();
  assert.equal(document.activeElement, inputJson);
  assert.equal(inputJson.attrs["aria-invalid"], "true");
  assert.match(get("dc-json-hint").textContent, /第 2 行第 10 列/);
  assert.equal(inputJson.selection[0], inputJson.value.indexOf("}"));
  inputJson.handlers.input();
  assert.equal(inputJson.attrs["aria-invalid"], undefined);
  for (const src of [" \t hi \n ", " \t ", '""', '{"v":-0,"n":1e10}', ""]) {
    inputJson.value = src;
    get("dc-json-esc").onclick();
    assert.equal(resultJson.value,JSON.stringify(src));
    assert.equal(inputJson.value,src);
    get("dc-json-toin").onclick();
    get("dc-json-un").onclick();
    assert.equal(resultJson.value,src);
    assert.equal(get("dc-json-toin").disabled,!src);
  }
  inputJson.value = JSON.stringify('{"n":-0.0,"v":1e10}');
  get("dc-json-fmt").onclick();
  assert.equal(resultJson.value,inputJson.value);
  inputJson.value = "broken";
  inputJson.handlers.input();
  get("dc-json-min").onclick();
  assert.equal(resultJson.value,"");
  assert.equal(get("dc-json-toin").disabled,true);
  get("dc-json-toin").onclick();
  assert.equal(inputJson.value,"broken");
  const expr = get("calc-expr");
  assert.equal(expr.attrs["aria-label"], "计算表达式");
  assert.equal(get("dc-json-hint").attrs.role, "status");
  expr.onkeydown({ key: "Enter", isComposing: true, preventDefault: () => assert.fail("IME submit") });
  const grip = get("calc-split");
  assert.equal(grip.tabIndex, 0);
  assert.equal(grip.attrs.role, "separator");
  for (const [key, pct] of [["End", 70], ["ArrowDown", 70], ["Home", 18], ["ArrowUp", 18], ["ArrowDown", 20]]) {
    grip.handlers.keydown({ key, preventDefault() {} });
    assert.equal(get("calc-view").style.flexBasis, pct + "%");
    assert.equal(grip.attrs["aria-valuenow"], String(pct));
  }
  grip.handlers.dblclick();
  assert.equal(get("calc-view").style.flexBasis, "");
  const oldStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ paddingTop: "6px", paddingBottom: "8px" });
  t.after(() => {
    if (oldStyle) globalThis.getComputedStyle = oldStyle;
    else delete globalThis.getComputedStyle;
  });
  const view = get("calc-view");
  view.parentElement = { clientHeight: 514 };
  view.offsetHeight = 300;
  grip.handlers.dblclick();
  assert.equal(grip.attrs["aria-valuenow"], "60");
  grip.handlers.keydown({ key: "ArrowUp", preventDefault() {} });
  assert.equal(view.style.flexBasis, "58%", "keyboard starts at the actual automatic split");
  view.offsetHeight = 150;
  grip.handlers.dblclick();
  view.getBoundingClientRect = () => ({ height: 150 });
  grip.handlers.pointerdown({ button: 0, pointerId: 3, clientY: 157, preventDefault() {} });
  grip.handlers.pointermove({ pointerId: 3, clientY: 157 });
  assert.equal(view.style.flexBasis, "30%", "no first-move jump when grabbed 7 px below the panel");
  grip.handlers.pointermove({ pointerId: 3, clientY: 207 });
  assert.equal(view.style.flexBasis, "40%", "50 px pointer delta yields 50 px of panel height");
  grip.handlers.pointermove({ pointerId: 9, clientY: 300 });
  grip.handlers.pointercancel({ pointerId: 3 });
  grip.handlers.pointermove({ pointerId: 3, clientY: 100 });
  assert.equal(view.style.flexBasis, "40%");
  get("dc-num").value = "-0x1";
  const widths = get("dc-bits").children;
  widths.at(-1).onclick();
  assert.equal(widths[0].attrs["aria-pressed"], "false");
  assert.equal(widths.at(-1).attrs["aria-pressed"], "true");
  const output = get("dc-out").children[0];
  assert.equal(output.attrs.role, "button");
  assert.equal(output.tabIndex, 0);
  assert.match(output.children.at(-1).textContent, /FFFF FFFF FFFF FFFF/);
  let copied = 0;
  output.click = () => { copied++; };
  for (const key of ["Enter", " ", "x"]) output.onkeydown({ key, preventDefault() {} });
  assert.equal(copied, 2);
  expr.value = "7*6";
  get("calc-go").onclick();
  assert.equal(get("calc-out").value, "42");
  const staleIds = ["calc-expr-line", "calc-sub", "calc-radix2"];
  for (const bad of ["1/0", "2+"]) {
    expr.value = bad;
    expr.oninput();
    assert.equal(expr.attrs["aria-invalid"], "true");
    for (const id of staleIds) {
      assert.equal(get(id).style.opacity, "0.55");
      assert.equal(get(id).children.filter((item) => item.className === "calc-stale-label").length, 1);
      assert.match(get(id).children[0].textContent, /上次有效值/);
    }
  }
  document.documentElement.dataset.lang = "en";
  hooks.forEach((fn) => fn());
  assert.match(get("calc-sub").children[0].textContent, /Last valid value/);
  assert.match(get("calc-hist-count").textContent, /1 entry/);
  assert.equal(expr.attrs["aria-label"], "Expression");
  expr.value = "8*6";
  expr.oninput();
  assert.equal(get("calc-out").value, "48");
  for (const id of staleIds) {
    assert.equal(get(id).style.opacity, "");
    assert.equal(get(id).querySelector(".calc-stale-label"), undefined);
  }
  get("calc-hist-clear-all").onclick();
  assert.equal(get("calc-hist-count").textContent, "");
  get("dc-json-in").value = '{"id":9007199254740993,"id":2}';
  get("dc-json-fmt").onclick();
  assert.match(get("dc-json-out").value, /9007199254740993/);
  assert.match(get("dc-json-hint").textContent, /duplicate key/);
  get("dc-json-check").onclick();
  assert.match(get("dc-json-hint").textContent, /duplicate key/);
  const result = get("calc-out");
  for (const [expression, expected] of [
    ["0xFFFFFFFFFFFFFFFF & 0xFF", "255"],
    ["0x20000000000001", "9,007,199,254,740,993"],
    ["1.25 / 2", "0.625"],
    ["0xFFFFFFFFFFFFFFFF", "18,446,744,073,709,551,615"],
  ]) {
    expr.value = expression;
    get("calc-go").onclick();
    assert.equal(result.value, expected);
    assert.equal(result.title, expected);
    assert.equal(expr.attrs["aria-invalid"], "false");
  }
  bases[1].onclick();
  assert.equal(result.value, "0xFFFF FFFF FFFF FFFF");
  bases[3].onclick();
  assert.equal(result.title.replaceAll(" ", ""), "0b" + "1".repeat(64));
  bases[0].onclick();
  assert.equal(result.value, "18,446,744,073,709,551,615");
  assert.match(get("calc-sub").textContent, /U32 0xFFFF FFFF/);
  result.value = "9007199254740993";
  result.handlers.input();
  result.handlers.blur();
  assert.equal(result.value, "9,007,199,254,740,993");

  // Exercise the rendered keypad handlers, with no direct calls to the parser.
  const press = (...actions) => {
    for (const act of actions) {
      const key = get("calc-pad").children.find(child => child.dataset.act === act);
      assert.ok(key && !key.disabled, act);
      key.onclick();
    }
  };
  const digits = n => [...String(n)].map(ch => "d:" + ch);
  const value = () => BigInt(result.value.replaceAll(",", ""));
  press("clear", "d:1", "op:<<", "d:3", "d:2", "eq");
  assert.equal(value(), 4294967296n);
  press("op:>>", "d:3", "d:2", "eq");
  assert.equal(value(), 1n);
  const n = 9007199254740993n;
  press("clear", ...digits(n), "op:**", "d:3", "eq");
  assert.equal(value(), n ** 3n);
  press("clear", ...digits(n), "sqr");
  assert.equal(value(), n ** 2n);
  press("clear", ...digits(n), "pow3");
  assert.equal(value(), n ** 3n);
  for (const op of ["sqr", "pow3", "op:**", "op:<<"]) {
    expr.value = "1 << 8192";
    expr.oninput();
    const previous = get("calc-hist-count").textContent;
    if (op.startsWith("op:")) press(op, ...digits(16384), "eq");
    else press(op);
    assert.equal(expr.attrs["aria-invalid"], "true", op);
    assert.match(result.value, /out of range/i);
    assert.equal(get("calc-hist-count").textContent, previous, op);
  }
  press("clear", "d:2", "op:**", ...digits(63), "eq");
  assert.equal(value(), 1n << 63n);
  assert.equal(expr.attrs["aria-invalid"], "false");
});

test("batch JSON preserves number spellings, object order and string literals", () => {
  for (const input of ['{"a":[-0,-0.0,1e10,null,"",{},[],true,{"z":1,"a":2}]}',
    '-0', '-0.0', '1e10', 'null', '""', '"  ok  "', JSON.stringify('{"foo":1}')]) {
    const formatted = formatBatchJson(" \t" + input + "\n",2);
    assert.equal(formatBatchJson(formatted.text,0).text,input);
  }
  assert.equal(formatBatchJson('{"k":0,"k":1}',0).duplicate,'"k"');
  assert.equal(formatBatchJson('{"k": 0}\n{"v":-0}',0).text,'{"k":0}\n{"v":-0}');
  assert.throws(()=>formatBatchJson('{"wrong":}',2));
});

test("diagnostics preserve source lines and separate errors from warnings",()=>{
  const report = batchDiagnostics('{\n "a":1,\n "\\u0061":2,\n "":3,\n "source":"{x} {x}",\n "target":"{x}"\n}');
  assert.deepEqual(report.map(x=>[x.line,x.kind,x.level]),[[3,"duplicate","warning"],[4,"key","error"],[6,"mismatch","error"]]);
  assert.deepEqual(batchDiagnostics('{"ok":1}\n{"oops":}').map(x=>x.line),[2]);
  assert.deepEqual(batchDiagnostics('AT\nAT+BAUD=9600\nAT+SAVE'),[]);
  assert.deepEqual(batchDiagnostics('[12:34:56] Connected\n[12:35:01] Done'),[]);
  assert.deepEqual(batchDiagnostics('const example = {\n  ok: true\n};'),[]);
  // #33: bracketed log prefixes and JS arrows look like arrays and translation pairs.
  for (const sample of ["[0.042] UART ready","[1] OK","const fn = x => {\nreturn x;\n};","source => target"]) {
    assert.deepEqual(batchDiagnostics(sample),[],sample);
  }
  for (const [source,invalid] of [
    ["你好 {name} => {other}; 结束",true], ["Hello => {name}!",true],
    ["你好 {x} => {x}; 结束",false], ["const fn = x => {\nreturn x;\n};",false],
  ]) {
    const errors = batchDiagnostics(source).filter(issue=>issue.level === "error");
    assert.deepEqual(errors.map(issue=>issue.kind),invalid ? ["mismatch"] : [],source);
  }
  assert.deepEqual(batchDiagnostics("AT\r\nAT").map(i=>[i.line,i.level]),[[2,"warning"]]);
  assert.deepEqual(batchDiagnostics("AT\rAT").map(i=>i.line),[2]);
  for (const sample of ['[1,2,]', '{"x":}', '{"\\ufffd":"value"}', "old {x} => new {y}"]) {
    assert.ok(batchDiagnostics(sample).some(i=>i.level === "error"),sample);
  }
  assert.deepEqual(batchDiagnostics('{"k":"{}","s":"{\\"v\\":-0}"}'),[]);
  assert.deepEqual(batchDiagnostics('{"bad\\ufffdkey":false}').map(x=>x.kind),["key"]);
  assert.deepEqual(batchDiagnostics('=empty\nfoo={unclosed\nbar {a} => ok {b}\nAT\nAT').map(x=>x.kind),
    ["key","placeholder","mismatch","duplicate"]);
  assert.deepEqual(batchDiagnostics('{"a":{"ok":"{x}"},"b":{"ok":"{y}"}}'),[]);
});

test("batch matches, replacements and F3 use the same Unicode offsets and scope",()=>{
  const zero = {text:"甲\n🙂",query:"^",regex:true,scope:"line"};
  const {hits} = batchSearch(zero);
  assert.deepEqual(hits,[{start:0,end:0},{start:2,end:2}]);
  assert.equal(nextBatchHit(hits,0,0,1),0);
  assert.equal(nextBatchHit(hits,0,0,1,0),1);
  assert.equal(nextBatchHit(hits,2,2,-1,1),0);
  assert.equal(batchSearch({...zero,replacement:">"}).output,">甲\n>🙂");
  assert.equal(batchSearch({...zero,replacement:">",only:2}).output,"甲\n>🙂");
  assert.equal(batchSearch({...zero,scope:"all",replacement:">"}).output,">甲\n🙂");
  assert.equal(batchSearch({...zero,scope:"sel",start:1,end:1,replacement:"x"}).error,"selection");
  assert.equal(batchSearch({...zero,query:"["}).error,"invalid");
  assert.equal(batchSearch({text:"甲乙 甲 甲_",query:"甲",word:true,replacement:"$&"}).output,"甲乙 $& 甲_");
  assert.equal(batchSearch({text:"FOO\n  bar",query:"foo bar",fuzzy:true,replacement:"x"}).output,"x");
  assert.equal(batchSearch({text:"a123b",query:"(\\d)",scope:"sel",start:2,end:4,regex:true,replacement:"[$1]"}).output,"a1[2][3]b");
  assert.equal(batchSearch({text:"a".repeat(10010),query:"a",replacement:"b"}).error,"limit");
});

test("batch status adapts fields cleanly across narrow, medium, and wide columns", () => {
  const base = { row: 3, col: 7, sel: 4, chars: 120, bytes: 148, lines: 12, eol: "CRLF", lang: "zh" };
  const narrow = formatBatchStatus({ ...base, width: 240 });
  const medium = formatBatchStatus({ ...base, width: 360 });
  const wide = formatBatchStatus({ ...base, width: 560 });
  assert.match(narrow, /行 3, 列 7/);
  assert.match(narrow, /12 行/);
  assert.doesNotMatch(narrow, /UTF-8|字节/);
  assert.match(medium, /120 字符/);
  assert.doesNotMatch(medium, /UTF-8|字节/);
  assert.match(wide, /148 字节/);
  assert.match(wide, /UTF-8/);
  assert.match(wide, /CRLF/);
  const enWide = formatBatchStatus({ ...base, width: 560, lang: "en" });
  assert.match(enWide, /Ln 3, Col 7/);
  assert.match(enWide, /120 chars/);
  assert.match(enWide, /148 B/);
});

test("logic search handles any-channel (-1), exact boundaries, /g /y regex, mixed quota, empty results, and last sample", () => {
  const rate = 1000;
  // CH0 has rising edges at i=1 (1ms) and i=3 (3ms); CH1 has rising edge at i=2 (2ms) and i=4 (4ms)
  const ch0 = { name: "CH0", bits: new Uint8Array([0, 1, 0, 1, 0, 0]), on: true };
  const ch1 = { name: "CH1", bits: new Uint8Array([0, 0, 1, 0, 1, 0]), on: true };
  const chans = [ch0, ch1];

  // 1. channel === -1 scans ALL channels
  const allRise = searchLogicMatches({ chans, rate, n: 6, channel: -1, edge: "rising" });
  assert.deepEqual(
    allRise.map((h) => [h.kind, Math.round(h.t0 * rate)]),
    [["CH0", 1], ["CH1", 2], ["CH0", 3], ["CH1", 4]],
  );

  // 2. Exact sample timestamp interval: edge AT tMin=1ms (i=1) is caught via prev bit[0], and i=3 (3ms > 2.5ms) is excluded
  const bounded = searchLogicMatches({ chans, rate, n: 6, channel: 0, edge: "rising", tMin: 0.001, tMax: 0.0025 });
  assert.deepEqual(bounded.map((h) => Math.round(h.t0 * rate)), [1]);
  const boundedPat = searchLogicMatches({ chans, rate, n: 6, pattern: "0=1", tMin: 0.001, tMax: 0.0025 });
  assert.equal(boundedPat.length, 1);
  assert.equal(Math.round(boundedPat[0].t0 * rate), 1);
  assert.equal(Math.round(boundedPat[0].t1 * rate), 2);

  // 3. /g and /y sticky regex reset lastIndex cleanly (never skip alternating hits)
  const dec = [{ kind: "uart", ch: 0, on: true }];
  const fakeItems = [
    { i0: 0, i1: 1, text: "0x50 A" },
    { i0: 2, i1: 3, text: "0x50 B" },
    { i0: 4, i1: 5, text: "0x50 C" },
  ];
  const gHits = searchLogicMatches({ chans, dec, rate, n: 6, decodeFn: () => fakeItems, query: "/0x50/g" });
  assert.equal(gHits.length, 3);
  const yHits = searchLogicMatches({ chans, dec, rate, n: 6, decodeFn: () => fakeItems, query: "/^UART/y" });
  assert.equal(yHits.length, 3);

  // 4. Mixed search (decode + edge + pattern) with tight limit prevents starvation before sorting
  const denseN = 200;
  const dense0 = new Uint8Array(denseN);
  const dense1 = new Uint8Array(denseN);
  for (let i = 0; i < denseN; i++) {
    dense0[i] = i & 1;
    dense1[i] = (i % 4) < 2 ? 1 : 0;
  }
  const manyDec = Array.from({ length: 50 }, (_, k) => ({ i0: k * 2, i1: k * 2 + 1, text: `PKT_${k}` }));
  const mixed = searchLogicMatches({
    chans: [{ name: "CH0", bits: dense0, on: true }, { name: "CH1", bits: dense1, on: true }],
    dec,
    rate,
    n: denseN,
    decodeFn: () => manyDec,
    query: "PKT_",
    channel: -1,
    edge: "rising",
    pattern: "0=1,1=1",
    limit: 9,
  });
  assert.equal(mixed.length, 9);
  const sources = new Set(mixed.map((h) => h.source));
  assert.ok(sources.has("decode") && sources.has("edge") && sources.has("pattern"), `mixed search starved a source: ${[...sources]}`);
  for (let i = 1; i < mixed.length; i++) {
    assert.ok(mixed[i].t0 >= mixed[i - 1].t0, "mixed hits must remain sorted by t0");
  }

  // 5. Empty result returns []
  const none = searchLogicMatches({ chans, dec, rate, n: 6, decodeFn: () => fakeItems, query: "NO_MATCH_XYZ" });
  assert.deepEqual(none, []);

  // 6. Full duration = n / rate (preserves last sample '1' in 1 kHz [0,0,0,1]) and short-buffer minSpan <= total
  assert.equal(logicTotalDuration(4, 1000), 0.004);
  assert.equal(logicMinSpan(4, 1000), 0.004);
  assert.equal(logicTotalDuration(2, 1000), 0.002);
  assert.equal(logicMinSpan(2, 1000), 0.002);
  assert.equal(sampleColumnEnvelope({ bits: new Uint8Array([0, 0, 0, 1]) }, 3, 3, 4).label, "1");

  // 7. Dual-canvas total pixel cap strictly enforces bw * bh <= 12_000_000 and exact scale consistency
  for (const [w, h, dpr] of [
    [4000, 3000, 4],
    [7680, 32768, 1],
    [3840, 2160, 2],
  ]) {
    const m = computeLogicCanvasMetrics(w, h, dpr);
    assert.ok(m.bw >= 1 && m.bw <= 8192, `${w}x${h}@${dpr} bw=${m.bw}`);
    assert.ok(m.bh >= 1 && m.bh <= 8192, `${w}x${h}@${dpr} bh=${m.bh}`);
    assert.ok(m.bw * m.bh <= 12_000_000, `${w}x${h}@${dpr} pixels=${m.bw * m.bh} exceeded 12M`);
    assert.ok(m.scaleX > 0 && m.scaleY > 0);
    assert.ok(Math.abs(m.scaleX - m.bw / w) <= 1e-12, `${w}x${h}@${dpr} scaleX mismatch`);
    assert.ok(Math.abs(m.scaleY - m.bh / h) <= 1e-12, `${w}x${h}@${dpr} scaleY mismatch`);
  }
});

test("word view preserves full 64-bit values and warns only when bits are lost", () => {
  for (const width of [8, 16, 32, 64]) {
    const limit = 1n << BigInt(width);
    const max = wordView(limit - 1n, width);
    assert.equal(max.truncated, false);
    assert.equal(max.signed, -1n);
    assert.equal(max.binary, "1".repeat(width));
    assert.equal(wordView(-limit / 2n, width).truncated, false);
    assert.equal(wordView(-limit / 2n - 1n, width).truncated, true);
    assert.equal(wordView(limit, width).truncated, true);
    assert.equal(wordView(limit + 3n, width).unsigned, 3n);
  }
});

test("JSON diagnostic offsets include CRLF and unexpected EOF", () => {
  const source = "{\r\n  x";
  for (const message of ["at position 5", "at line 2 column 3"]) {
    assert.deepEqual(jsonErrorLocation(new Error(message), source), { line: 2, column: 3, offset: 5 });
  }
  assert.equal(jsonErrorLocation(new Error("Unexpected end of JSON input"), source).offset, source.length);
});

test("decoder tracks have distinct rows with identical sample coordinates", () => {
  const channels = [{ on: true }, { on: true }, { on: true }];
  const spi = { kind: "spi", mosi: 0, miso: 2, clk: 1 };
  const i2c = { kind: "i2c", sda: 2, scl: 1 };
  const normal = computeDecodeTracks(channels, [spi, i2c]);
  assert.deepEqual(normal.channelRows, [0, 1, 2]);
  assert.deepEqual(normal.tracks.map(t => t.row), [3, 4]);
  const near = computeDecodeTracks(channels, [spi, i2c], "nearby");
  assert.deepEqual(near.tracks.map(t => t.signal), ["mosi", "miso", "sda"]);
  assert.deepEqual(near.channelRows, [1, 2, 5]);
  assert.deepEqual(near.tracks.map(t => t.row), [0, 3, 4]);
  assert.ok(near.tracks.every(t => t.row < near.channelRows[t.channel]));
  assert.equal(near.tracks[0].decoder, spi);
  channels[2].on = false;
  const hidden = computeDecodeTracks(channels, [spi, i2c], "nearby");
  assert.equal(hidden.tracks.at(-1).channel, null);
  assert.equal(computeDecodeTracks(channels, [], "nearby").rows, 3);
});

test("dense I2C, clipped labels and DS18B20 callouts never share space", () => {
  assert.equal(placeDecodeLabel(0, 3, 400, 400, -Infinity, 35), null);
  assert.equal(placeDecodeLabel(0, 38, 39, 400, -Infinity, 83), null);
  assert.equal(placeDecodeLabel(-80, 55, 60, 400, -Infinity, 106), null);
  const full = placeDecodeLabel(50, 180, 183, 400, -Infinity, 106);
  assert.equal(full.kind, "inside");
  const external = placeDecodeLabel(0, 20, 130, 400, -Infinity, 74);
  assert.equal(external.kind, "callout");
  assert.equal(placeDecodeLabel(60, 200, 220, 400, external.x + external.width, 106), null);
  assert.equal(placeDecodeLabel(380, 400, 500, 400, -Infinity, 27), null);
});

test("calculator folding follows narrow layout or low height and always reports the high word", () => {
  assert.equal(calcFoldedHighWord(168, false, 0x12345678), null);
  assert.equal(calcFoldedHighWord(167, false, 0x12345678), "0x1234");
  assert.equal(calcFoldedHighWord(380, true, 0xabcd0000n), "0xABCD");
  assert.equal(calcFoldedHighWord(100, true, 0x1234), "0x0000");
  assert.equal(calcFoldedHighWord(200, true, -1), "0xFFFF");
});

test("decoder hover stays inside the scrolled viewport and away from the pointer", () => {
  for (const scrollTop of [0, 210.5]) {
    const viewport = { clientWidth: 320, clientHeight: 120, scrollTop };
    const bubble = { offsetWidth: 290, offsetHeight: 48 };
    for (const x of [1, 150, 319]) for (const dy of [1, 59, 60, 119]) {
      const y = scrollTop + dy;
      const { left, top } = placeDecodeReadout(x, y, viewport, bubble);
      assert.ok(left >= 6 && left + bubble.offsetWidth <= viewport.clientWidth - 6);
      assert.ok(top >= scrollTop + 6 && top + bubble.offsetHeight <= scrollTop + viewport.clientHeight - 6);
      assert.ok(y < top || y > top + bubble.offsetHeight);
    }
  }
});
