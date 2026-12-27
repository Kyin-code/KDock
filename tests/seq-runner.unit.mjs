import assert from "node:assert/strict";
import { EN } from "../src/locales/en.js";
import {
  confirmSeqClear,
  seqStartIssue,
  createSeqStateStabilizer,
  createSeqWaiter,
  formatSqMs,
  formatSqTimestamp,
  MAIN_BROADCAST_CONN,
  migrateSeqGraphConns,
  normalizeLegacyStepConn,
  runSeqGraph,
  validateSeqGraph,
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

// The temporary SSH sender passes per-step line endings through unchanged.
for (const [ending,hex,expected] of [["none",false,"none"],["lf",false,"lf"],["cr",false,"cr"],["crlf",false,"crlf"],[undefined,false,"crlf"],["lf",true,"none"]]) {
  const writes=[];
  const graph={
    nodes:[{id:"a",type:"start"},{id:"b",type:"step",conn:"ssh",sshHost:"mock",sshReady:-1,
      payload:hex?"41":"pwd",hex,lineEnding:ending,wait:false},{id:"c",type:"end"}],
    edges:[{from:"a",port:"out",to:"b"},{from:"b",port:"ok",to:"c"}],
  };
  await runSeqGraph({graph,kinds:KINDS,rx:[],invoke:async (cmd,args)=>{
    if(cmd==="extra_write")writes.push(args);
    return {id:42,label:"mock"};
  },lineEnding:()=>"crlf",connText:()=>"SSH",expectLabel:()=>"",mark:()=>{},log:()=>{},setState:()=>{},
    isStopped:()=>false,waiter:createSeqWaiter({isStopped:()=>false})});
  assert.deepEqual(writes,[{id:42,payload:hex?"41":"pwd",mode:hex?"hex":"text",lineEnding:expected}]);
}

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

// 7) Issue #10: legacy unnumbered "main" MUST be blocked when multiple tabs are open (zero silent broadcast),
//    auto-migrated cleanly in single-tab mode, and explicit "main:all" broadcasts only to connected tabs with count logs.
{
  const singleSlots = [{ id: 1, conn: "main#1", active: true, connected: true, label: "COM7" }];
  const multiSlots = [
    { id: 1, conn: "main#1", active: true, connected: true, label: "COM7" },
    { id: 2, conn: "main#2", active: false, connected: true, label: "COM5" },
    { id: 3, conn: "main#3", active: false, connected: false, label: "COM9" },
  ];

  // Single-tab migration upgrades legacy "main" / "" -> "main#1"
  assert.equal(normalizeLegacyStepConn("main", singleSlots), "main#1");
  assert.equal(normalizeLegacyStepConn("", singleSlots), "main#1");
  // Multi-tab migration refuses to guess
  assert.equal(normalizeLegacyStepConn("main", multiSlots), "main");

  const legacyGraph = {
    nodes: [
      { id: "n1", type: "start" },
      { id: "n2", type: "step", conn: "main", payload: "ERASE_FLASH", wait: false, after: 0 },
      { id: "n3", type: "end" },
      { id: "n4", type: "fail" },
    ],
    edges: [
      { from: "n1", port: "out", to: "n2" },
      { from: "n2", port: "ok", to: "n3" },
      { from: "n2", port: "err", to: "n4" },
    ],
  };
  const migMulti = migrateSeqGraphConns(structuredClone(legacyGraph), multiSlots);
  assert.equal(migMulti.migrated, 0);
  assert.equal(migMulti.needsAttention, 1);

  // Executing unmigrated "main" with multi-tab open MUST NOT call write_data and MUST route to err -> fail!
  const blockedWrites = [];
  const blockedLogs = [];
  const blockedOut = await runSeqGraph({
    graph: legacyGraph,
    kinds: KINDS,
    rx: [],
    invoke: async (cmd, args) => { blockedWrites.push({ cmd, args }); return { bytes: 1 }; },
    lineEnding: () => "crlf",
    connText: () => "⚠ 旧版未编号（需指定）",
    expectLabel: () => "",
    mark: () => {},
    log: (t, cls) => blockedLogs.push({ t, cls }),
    setState: () => {},
    isStopped: () => false,
    waiter: createSeqWaiter({ isStopped: () => false }),
    getMainSlots: () => multiSlots,
  });
  assert.equal(blockedWrites.length, 0, "Legacy unnumbered 'main' must NEVER write in multi-tab mode");
  assert.equal(blockedOut.result, "失败结束");
  assert.ok(blockedLogs.some((l) => l.t.includes("旧版无标号「主连接」") && l.t.includes("禁止自动投递")));

  // Executing legacy "main" with ONLY 1 tab open routes explicitly to slotId=1
  const singleWrites = [];
  const singleOut = await runSeqGraph({
    graph: legacyGraph,
    kinds: KINDS,
    rx: [],
    invoke: async (cmd, args) => { singleWrites.push({ cmd, args }); return { bytes: 1 }; },
    lineEnding: () => "crlf",
    connText: () => "主连接#1",
    expectLabel: () => "",
    mark: () => {},
    log: () => {},
    setState: () => {},
    isStopped: () => false,
    waiter: createSeqWaiter({ isStopped: () => false }),
    getMainSlots: () => singleSlots,
  });
  assert.equal(singleOut.result, "完成");
  assert.equal(singleWrites.length, 1);
  assert.equal(singleWrites[0].args.slotId, 1);

  // Explicit broadcast "main:all" writes ONLY to connected tabs (#1 and #2, skipping disconnected #3) and logs exact count!
  const bcastGraph = {
    nodes: [
      { id: "n1", type: "start" },
      { id: "n2", type: "step", conn: MAIN_BROADCAST_CONN, payload: "SYNC_TIME", wait: true, waitMode: "contains", expect: "ACK", timeout: 400, after: 0 },
      { id: "n3", type: "end" },
    ],
    edges: [
      { from: "n1", port: "out", to: "n2" },
      { from: "n2", port: "ok", to: "n3" },
    ],
  };
  const bcastWrites = [];
  const bcastLogs = [];
  const bcastRx = [];
  const bcastWaiter = createSeqWaiter({ isStopped: () => false });
  const bcastOut = await runSeqGraph({
    graph: bcastGraph,
    kinds: KINDS,
    rx: bcastRx,
    invoke: async (cmd, args) => {
      bcastWrites.push({ cmd, args });
      if (args.slotId === 2) {
        setTimeout(() => {
          bcastRx.push({ id: "main#2", text: "ACK\r\n", hex: "", seq: 1 });
          bcastWaiter.wakeRx();
        }, 10);
      }
      return { bytes: args.payload.length };
    },
    lineEnding: () => "lf",
    connText: () => "所有已连接传输页（广播）",
    expectLabel: () => "“ACK”",
    mark: () => {},
    log: (t, cls) => bcastLogs.push({ t, cls }),
    setState: () => {},
    isStopped: () => false,
    waiter: bcastWaiter,
    getMainSlots: () => multiSlots,
  });
  assert.equal(bcastOut.result, "完成");
  assert.deepEqual(bcastWrites.map((w) => w.args.slotId), [1, 2], "Explicit broadcast must deliver only to connected slots (#1, #2)");
  assert.ok(bcastLogs.some((l) => l.t.includes("广播投递 2/2 个已连接传输页") && l.t.includes("主连接#1") && l.t.includes("主连接#2")));

  // Targeting a closed slot (main#9) must fail clearly instead of silently sending to a phantom slot
  const closedGraph = {
    nodes: [
      { id: "n1", type: "start" },
      { id: "n2", type: "step", conn: "main#9", payload: "PING", wait: false, after: 0 },
      { id: "n3", type: "end" },
      { id: "n4", type: "fail" },
    ],
    edges: [
      { from: "n1", port: "out", to: "n2" },
      { from: "n2", port: "ok", to: "n3" },
      { from: "n2", port: "err", to: "n4" },
    ],
  };
  const closedWrites = [];
  const closedLogs = [];
  const closedOut = await runSeqGraph({
    graph: closedGraph,
    kinds: KINDS,
    rx: [],
    invoke: async (cmd, args) => { closedWrites.push({ cmd, args }); return { bytes: 4 }; },
    lineEnding: () => "lf",
    connText: () => "主连接#9",
    expectLabel: () => "",
    mark: () => {},
    log: (t) => closedLogs.push(t),
    setState: () => {},
    isStopped: () => false,
    waiter: createSeqWaiter({ isStopped: () => false }),
    getMainSlots: () => multiSlots,
  });
  assert.equal(closedWrites.length, 0);
  assert.equal(closedOut.result, "失败结束");
  assert.ok(closedLogs.some((t) => t.includes("主连接#9 不存在或已关闭")));
}

// 8) One shared limit for normal cycles, back edges and fan-out.
{
  const start = { id: "s", type: "start" };
  const a = { id: "a", type: "delay", ms: 0 };
  const b = { id: "b", type: "end" };
  const edge = (from,to) => ({from,port:"out",to});
  const loop = [edge("s","a"),edge("a","b"),edge("b","a")];

  async function run(edges,maxSteps,stopAfter) {
    let stopped = false, timedStop = false;
    const seen = [], errors = [];
    const isStopped = () => stopped || seen.length > 1000;
    const waiter = createSeqWaiter({isStopped});
    const result = await runSeqGraph({
      graph:{nodes:[start,a,b],edges}, kinds:KINDS, maxSteps, rx:[], isStopped, waiter,
      setState:()=>{}, log:(message,level)=>{ if (level === "err") errors.push(message); },
      mark(id,step) {
        if (step == null) return;
        seen.push(id);
        if (step === stopAfter) setTimeout(()=>{
          timedStop = stopped = true;
          waiter.abort();
        },0);
      },
    });
    assert.equal(result.steps,seen.length);
    return {...result,seen,errors,timedStop};
  }

  const defaults = await run(loop);
  assert.equal(defaults.steps,400);
  assert.match(defaults.result,/达到最大步数.*400/);
  assert.deepEqual(defaults.errors,[defaults.result]);
  const custom = await run(loop,505);
  assert.equal(custom.steps,505);
  assert.match(custom.result,/达到最大步数.*505/);
  const first = await run([edge("s","a"),edge("s","b")],1);
  assert.deepEqual(first.seen,["a"]);
  assert.match(first.result,/达到最大步数/);
  const exact = await run([edge("s","a"),edge("a","b")],2);
  assert.equal(exact.result,"完成");
  assert.deepEqual(exact.errors,[]);
  for (const invalid of [0,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,"10"]) {
    await assert.rejects(run(loop,invalid),RangeError);
  }
  // No real I/O or non-zero delays. A timer must still be able to stop the run.
  const continuous = await run([edge("s","a"),edge("a","a")],null,450);
  assert.equal(continuous.timedStop,true);
  assert.equal(continuous.result,"已停止");
  assert.ok(continuous.steps >= 450 && continuous.steps < 1000);
}

// Empty, start-only and dangling graphs should never look like successful runs.
{
  const graph = { nodes: [], edges: [] };
  assert.equal(seqStartIssue(graph).nodeId, null);
  graph.nodes.push({ id: "s", type: "start" });
  assert.match(seqStartIssue(graph).message, /添加.*步骤/);
  graph.edges.push({ from: "s", port: "out", to: "missing" });
  const logs = [], marks = [];
  const out = await runSeqGraph({
    graph, english: true, mark: (id) => marks.push(id), log: (text) => logs.push(text),
  });
  assert.equal(out.steps, 0);
  assert.equal(out.issue.nodeId, "s");
  assert.deepEqual(marks, ["s"]);
  assert.match(logs[0], /Start output.*input/);
  assert.equal(await confirmSeqClear(graph, async (message, title, danger) => {
    assert.match(message, /无法撤销/);
    assert.equal(danger, true);
    return false;
  }), false);
  assert.equal(await confirmSeqClear(graph, async () => true, true), true);
  assert.equal(graph.nodes.length, 1);
}

// Translate only runtime labels. Command output, names and payloads are user data.
{
  const graph = {
    nodes: [
      { id: "s", type: "start" }, { id: "d", type: "delay", ms: 0 },
      { id: "a", type: "step", conn: "main#2", payload: "PING", wait: true, waitMode: "any", after: 5 },
      { id: "b", type: "branch", mode: "nonempty" }, { id: "e", type: "end" },
    ],
    edges: [
      { from: "s", port: "out", to: "d" }, { from: "d", port: "out", to: "a" },
      { from: "a", port: "ok", to: "b" }, { from: "b", port: "false", to: "e" },
    ],
  };
  const logs = [];
  const result = await runSeqGraph({
    graph, kinds: KINDS, rx: [], invoke: async () => ({}), lineEnding: () => "none",
    connText: () => "Main #2", expectLabel: () => "any data", mark() {}, setState() {},
    log: (text) => logs.push(text), isStopped: () => false, en: (key) => EN[key] || key,
    waiter: { sleep: async () => {}, waitUntil: async () => "hit" },
  });
  assert.equal(result.result, "Completed");
  assert.doesNotMatch(logs.join("\n"), /[\u3400-\u9fff]/);
  assert.match(logs.join("\n"), /Send.*PING/);
  assert.match(logs.join("\n"), /Post-send delay/);
  assert.match(logs.join("\n"), /Condition → no/);
}

// 11. High-frequency sends preserve the requested gaps, without a 32-step tax.
{
  const cycle = async (after, delay, count) => {
    const send = { id: "tx", type: "step", conn: "main#1", payload: "X", after };
    const graph = {
      nodes: [{ id: "s", type: "start" }, send, { id: "d", type: "delay", ms: delay }],
      edges: [
        { from: "s", port: "out", to: "tx" },
        { from: "tx", port: "ok", to: delay ? "d" : "tx" },
        { from: "d", port: "out", to: "tx" },
      ],
    };
    let clock = 0, sent = 0;
    const sleeps = [];
    const out = await runSeqGraph({
      graph, kinds: KINDS, rx: [], maxSteps: count, now: () => clock,
      invoke: async () => { sent++; }, lineEnding: () => "none", connText: () => "main",
      log() {}, mark() {}, setState() {}, isStopped: () => false,
      waiter: { sleep: async ms => { clock += ms; sleeps.push(ms); } },
    });
    assert.equal(out.steps, count);
    assert.equal(sent, delay ? count / 2 : count);
    assert.deepEqual(sleeps, after || delay ? Array(sent).fill(after || delay) : []);
    assert.equal(out.totalMs, sent * (after || delay));
  };
  await cycle(0, 0, 200);
  await cycle(5, 0, 600);
  await cycle(0, 10, 600);
}

// 12. Stop during a broadcast must not write to later targets.
{
  const writes = [];
  const out = await runSeqGraph({
    graph: {
      nodes: [{ id: "s", type: "start" }, { id: "a", type: "step", conn: MAIN_BROADCAST_CONN, payload: "X" }],
      edges: [{ from: "s", port: "out", to: "a" }],
    },
    kinds: KINDS, rx: [], lineEnding: () => "none", connText: () => "broadcast",
    getMainSlots: () => [1, 2, 3].map(id => ({ id, connected: true })),
    invoke: async (cmd, { slotId }) => { writes.push(slotId); },
    log() {}, mark() {}, setState() {}, isStopped: () => !!writes.length,
    waiter: createSeqWaiter({ isStopped: () => !!writes.length }),
  });
  assert.deepEqual(writes, [1]);
  assert.equal(out.result, "已停止");
}

// 13. A priority scheduler that resumes immediately cannot starve a queued timer.
{
  const previous = Object.getOwnPropertyDescriptor(globalThis, "scheduler");
  let stopped = false, yielded = 0;
  Object.defineProperty(globalThis, "scheduler", {
    configurable: true, value: { yield: async () => { yielded++; } },
  });
  try {
    const graph = {
      nodes: [{ id: "s", type: "start" }, { id: "loop", type: "delay", ms: 0 }],
      edges: [{ from: "s", port: "out", to: "loop" }, { from: "loop", port: "out", to: "loop" }],
    };
    const waiter = createSeqWaiter({ isStopped: () => stopped });
    const result = await runSeqGraph({
      graph, kinds: KINDS, rx: [], now: () => 0, maxSteps: 1500,
      isStopped: () => stopped, waiter, log() {}, setState() {},
      mark(id, step) { if (step === 1) setTimeout(() => { stopped = true; waiter.abort(); }, 0); },
    });
    assert.ok(yielded > 0);
    assert.equal(result.result, "已停止");
    assert.ok(result.steps <= 512);
  } finally {
    if (previous) Object.defineProperty(globalThis, "scheduler", previous);
    else delete globalThis.scheduler;
  }
}

// Validation never repairs a malformed graph by silently dropping the bad parts.
{
  const graph = { nodes: [{ id: "s", type: "start" }, { id: "t", type: "step" }],
    edges: [{ from: "s", port: "out", to: "t" }] };
  const validate = g => validateSeqGraph(g, KINDS, (_, port) => port === "out");
  assert.deepEqual(validate(graph), graph);
  for (const bad of [null, {}, { ...graph, edges: {} }, { ...graph, edges: [null] },
    { ...graph, nodes: [...graph.nodes, graph.nodes[1]] },
    { ...graph, nodes: [...graph.nodes, { id: "x", type: "constructor" }] },
    { ...graph, edges: [{ ...graph.edges[0], to: "missing" }] },
    { ...graph, edges: [{ ...graph.edges[0], port: "bad" }] }]) {
    assert.throws(() => validate(bad), /无效编排/);
  }
}

// The transport is entirely simulated. A later node edit cannot change the running copy.
{
  const steps = [
    { conn: "serial", comPort: "mock", comBaud: 9600 },
    { conn: "serial", comPort: "mock", comBaud: 115200 },
    { conn: "udp", host: "example.invalid", port: 100, localPort: 1 },
    { conn: "udp", host: "example.invalid", port: 100, localPort: 2 },
    { conn: "udp", host: "example.invalid", port: 100, localPort: 2 },
  ].map((t, i) => ({ ...t, id: String(i), type: "step", payload: "sample" }));
  const graph = { nodes: [{ id: "s", type: "start" }, ...steps],
    edges: steps.map((t, i) => ({ from: i ? String(i - 1) : "s", port: i ? "ok" : "out", to: t.id })) };
  const opened = [], closed = [], writes = [];
  await runSeqGraph({
    graph, kinds: KINDS, rx: [], lineEnding: () => "none", connText: n => n.conn,
    log() {}, mark() {}, setState() {}, isStopped: () => false, waiter: createSeqWaiter({ isStopped: () => false }),
    async invoke(cmd, { endpoint, id }) {
      if (cmd === "extra_open") {
        steps[1].comBaud = 9600;
        return { id: opened.push(endpoint), label: endpoint.mode };
      }
      if (cmd === "extra_write") writes.push(id);
      if (cmd === "extra_close") {
        await new Promise(resolve => setTimeout(resolve, 1));
        closed.push(id);
      }
    },
  });
  assert.deepEqual(opened.map(ep => ep.config?.baud ?? ep.local_port), [9600, 115200, 1, 2]);
  assert.deepEqual(writes, [1, 2, 3, 4, 4]);
  assert.deepEqual(closed, [1, 2, 3, 4]);
}
console.log(JSON.stringify({ ok: true, tests: 15 }));
