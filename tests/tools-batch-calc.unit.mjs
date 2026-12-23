import assert from "node:assert/strict";
import { test } from "node:test";
import { createBatchLinkMonitor, formatToolJson, initCalc, runBatchQueue } from "../src/tools-batch-calc.js";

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

test("calculator and JSON events mark old values, recover and update history language", (t) => {
  const hooks = [];
  function element() {
    return {
      value: "", style: {}, children: [], textContent: "", attrs: {},
      classList: { add() {}, toggle() {} }, addEventListener() {},
      setAttribute(name, value) { this.attrs[name] = value; },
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
    "calc-expr", "calc-go", "calc-out", "calc-expr-line", "calc-sub", "calc-radix2", "calc-pad-hint",
    "calc-hist", "calc-hist-count", "calc-hist-clear", "calc-hist-clear-all",
    "dc-json-in", "dc-json-out", "dc-json-fmt", "dc-json-check", "dc-json-hint",
  ];
  const nodes = new Map(ids.map((id) => [id, element()]));
  const get = (id) => nodes.get(id);
  globalThis.document = {
    getElementById: get, createElement: element, documentElement: { dataset: { lang: "zh" } },
    querySelector: () => null, querySelectorAll: () => [],
  };
  globalThis.window = { addEventListener() {}, kdockOnLang(fn) { hooks.push(fn); } };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  initCalc();
  const expr = get("calc-expr");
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
});
