import assert from "node:assert/strict";
import {
  createSeqStateStabilizer,
  createSeqWaiter,
  formatSqMs,
  formatSqTimestamp,
  runSeqGraph,
  sqMatch,
} from "../src/seq-runner.js";

const KINDS = {
  start: { name: "开始" },
  step: { name: "步骤" },
  delay: { name: "延时" },
  branch: { name: "条件" },
  end: { name: "结束" },
  fail: { name: "失败" },
};

// 1) Issue #2 exact reproduction: Delay 50ms -> Switch HDMI -> Delay 50ms -> Switch DP (main, wait=false, after=0)
{
  const graph = {
    nodes: [
      { id: "n1", type: "start" },
      { id: "n2", type: "delay", ms: 50 },
      { id: "n3", type: "step", conn: "main", payload: "SWITCH HDMI", hex: false, wait: false, after: 0 },
      { id: "n4", type: "delay", ms: 50 },
      { id: "n5", type: "step", conn: "main", payload: "SWITCH DP", hex: false, wait: false, after: 0 },
      { id: "n6", type: "end" },
    ],
    edges: [
      { from: "n1", port: "out", to: "n2" },
      { from: "n2", port: "out", to: "n3" },
      { from: "n3", port: "ok", to: "n4" },
      { from: "n4", port: "out", to: "n5" },
      { from: "n5", port: "ok", to: "n6" },
    ],
  };
  const sent = [];
  const logs = [];
  const states = [];
  const rx = [];
  const waiter = createSeqWaiter({ isStopped: () => false });
  const t0 = performance.now();
  const out = await runSeqGraph({
    graph,
    kinds: KINDS,
    rx,
    invoke: async (cmd, args) => {
      sent.push({ cmd, args, at: performance.now() - t0 });
      return { bytes: args.payload.length };
    },
    lineEnding: () => "crlf",
    connText: () => "主连接",
    expectLabel: () => "任意数据",
    mark: () => {},
    log: (text, cls) => logs.push({ text: `${formatSqTimestamp()} ${text}`, cls }),
    setState: (s) => states.push(s),
    isStopped: () => false,
    waiter,
  });
  assert.equal(out.result, "完成");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].cmd, "write_data");
  assert.equal(sent[0].args.payload, "SWITCH HDMI");
  assert.equal(sent[1].args.payload, "SWITCH DP");
  // Should closely match 50ms + 50ms without extra unexplained pauses (allow Windows 15.6ms timer jitter).
  assert.ok(out.totalMs >= 85 && out.totalMs < 190, `unexpected totalMs=${out.totalMs}`);
  // Every log line carries timestamp and ms metrics.
  for (const entry of logs) {
    assert.match(entry.text, /^\[\d{2}:\d{2}:\d{2}\.\d{3}\] /);
  }
  assert.ok(logs.some((l) => l.text.includes("延时 50 ms（实测 ")));
  assert.ok(logs.some((l) => l.text.includes("SWITCH HDMI") && l.text.includes("发送耗时")));
  assert.ok(logs.some((l) => l.text.includes("SWITCH DP") && l.text.includes("发送耗时")));
  assert.ok(logs.some((l) => l.text.includes("正常结束（总耗时 ")));
  assert.ok(!logs.some((l) => l.text.includes("等待设备响应")));
  assert.ok(!states.includes("等待设备响应…"));
}

// 2) Event-driven wait wakeup (no 50ms polling lag) + explicit wait status & log
{
  const graph = {
    nodes: [
      { id: "n1", type: "start" },
      { id: "n2", type: "step", conn: "main", payload: "PING", wait: true, waitMode: "contains", expect: "PONG", timeout: 2000, after: 0 },
      { id: "n3", type: "end" },
    ],
    edges: [
      { from: "n1", port: "out", to: "n2" },
      { from: "n2", port: "ok", to: "n3" },
    ],
  };
  const rx = [];
  const logs = [];
  const states = [];
  const waiter = createSeqWaiter({ isStopped: () => false });
  const out = await runSeqGraph({
    graph,
    kinds: KINDS,
    rx,
    invoke: async () => {
      setTimeout(() => {
        rx.push({ id: "main", text: "PONG\r\n", hex: "50 4F 4E 47", seq: 1 });
        waiter.wakeRx();
      }, 10);
      return { bytes: 4 };
    },
    lineEnding: () => "crlf",
    connText: () => "主连接",
    expectLabel: () => "“PONG”",
    mark: () => {},
    log: (text) => logs.push(text),
    setState: (s) => states.push(s),
    isStopped: () => false,
    waiter,
  });
  assert.equal(out.result, "完成");
  assert.ok(out.totalMs < 48, `event-driven wait should wake before 50ms poll interval, got ${out.totalMs}ms`);
  assert.ok(states.includes("等待设备响应…"));
  assert.ok(logs.some((l) => l.includes("等待设备响应：“PONG”（超时 2000 ms）")));
  assert.ok(logs.some((l) => l.includes("收到数据（等待 ")));
}

// 3) Instant cancellation during long delay + 0ms delay skips setTimeout
{
  let stopped = false;
  const waiter = createSeqWaiter({ isStopped: () => stopped });
  const graph = {
    nodes: [
      { id: "n1", type: "start" },
      { id: "n2", type: "delay", ms: 0 },
      { id: "n3", type: "delay", ms: 5000 },
      { id: "n4", type: "end" },
    ],
    edges: [
      { from: "n1", port: "out", to: "n2" },
      { from: "n2", port: "out", to: "n3" },
      { from: "n3", port: "out", to: "n4" },
    ],
  };
  const logs = [];
  setTimeout(() => {
    stopped = true;
    waiter.abort();
  }, 20);
  const out = await runSeqGraph({
    graph,
    kinds: KINDS,
    rx: [],
    invoke: async () => ({}),
    lineEnding: () => "none",
    connText: () => "主连接",
    expectLabel: () => "",
    mark: () => {},
    log: (text) => logs.push(text),
    setState: () => {},
    isStopped: () => stopped,
    waiter,
  });
  assert.equal(out.result, "已停止");
  assert.ok(out.totalMs < 150, `abort should exit immediately, got ${out.totalMs}ms`);
  assert.ok(logs.some((l) => l.includes("延时 0 ms（跳过）")));
  assert.ok(logs.some((l) => l.includes("延时已中止")));
}

// 4) Multi-tab main#<id> slot targeting + RX isolation (background tab traffic must NEVER false-hit)
{
  const graph = {
    nodes: [
      { id: "n1", type: "start" },
      { id: "n2", type: "step", conn: "main#2", payload: "hostname", wait: true, waitMode: "contains", expect: "BOARD_B", timeout: 400, after: 0 },
      { id: "n3", type: "branch", mode: "contains", value: "BOARD_B" },
      { id: "n4", type: "end" },
      { id: "n5", type: "fail" },
    ],
    edges: [
      { from: "n1", port: "out", to: "n2" },
      { from: "n2", port: "ok", to: "n3" },
      { from: "n3", port: "true", to: "n4" },
      { from: "n3", port: "false", to: "n5" },
    ],
  };
  const rx = [];
  const calls = [];
  const waiter = createSeqWaiter({ isStopped: () => false });
  const out = await runSeqGraph({
    graph,
    kinds: KINDS,
    rx,
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      // Tab #1 emits matching token FIRST — must be ignored because step targets main#2!
      setTimeout(() => {
        rx.push({ id: "main#1", text: "BOARD_B_WRONG_TAB\r\n", hex: "", seq: 1 });
        rx.push({ id: "main", text: "BOARD_B_WRONG_TAB\r\n", hex: "", seq: 2 });
        waiter.wakeRx();
      }, 10);
      // Tab #2 emits real response slightly later
      setTimeout(() => {
        rx.push({ id: "main#2", text: "BOARD_B\r\n", hex: "", seq: 3 });
        waiter.wakeRx();
      }, 40);
      return { bytes: args.payload.length };
    },
    lineEnding: () => "lf",
    connText: (n) => n.conn,
    expectLabel: () => "“BOARD_B”",
    mark: () => {},
    log: () => {},
    setState: () => {},
    isStopped: () => false,
    waiter,
  });
  assert.equal(out.result, "完成");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "write_data");
  assert.equal(calls[0].args.slotId, 2);
  assert.ok(out.totalMs >= 30, `must wait for main#2 rather than false-hitting main#1, got ${out.totalMs}ms`);
}

// 5) Formatters & matcher sanity
assert.equal(formatSqMs(0.44), "0.4 ms");
assert.equal(formatSqMs(51.4), "51 ms");
assert.equal(sqMatch({ waitMode: "mask", expect: "A0 01", maskMask: "FF 0F" }, "", "55 A0 F1 99"), "hit");

// 6) Issue #8 regression: looping post-send delay must NOT flash state text back and forth
{
  const painted = [];
  const stab = createSeqStateStabilizer({ delayMs: 80, apply: (s) => painted.push(s) });
  let stopped = false;
  const waiter = createSeqWaiter({ isStopped: () => stopped });
  let sends = 0;
  const graph = {
    nodes: [
      { id: "n1", type: "start" },
      { id: "n2", type: "step", conn: "main", payload: "AT", wait: false, after: 140 },
      { id: "n3", type: "end" },
    ],
    edges: [
      { from: "n1", port: "out", to: "n2" },
      { from: "n2", port: "ok", to: "n3" },
      { from: "n3", port: "out", to: "n2" }, // loop back
    ],
  };
  stab.set("运行中", true);
  const out = await runSeqGraph({
    graph,
    kinds: KINDS,
    rx: [],
    invoke: async () => {
      sends += 1;
      if (sends >= 4) {
        setTimeout(() => { stopped = true; waiter.abort(); }, 30);
      }
      return { bytes: 2 };
    },
    lineEnding: () => "crlf",
    connText: () => "主连接",
    expectLabel: () => "",
    mark: () => {},
    log: () => {},
    setState: (s) => stab.set(s, false),
    isStopped: () => stopped,
    waiter,
  });
  stab.clear();
  stab.set("空闲", true);
  assert.equal(out.result, "已停止");
  assert.ok(sends >= 4, `expected looping sends >= 4, got ${sends}`);
  // Painted transitions must be calm: 运行中 -> 发送后延时 140ms (ONCE!) -> 空闲, NEVER strobing 发送中…!
  assert.deepEqual(painted, ["运行中", "发送后延时 140ms", "空闲"]);
}

console.log(JSON.stringify({ ok: true, tests: 6 }));
