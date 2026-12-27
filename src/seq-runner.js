import { DEFAULT_SEQ_STEPS } from "./seq-limit.js";
/**
 * 中控编排执行引擎（按需懒加载，不占首屏包预算）：
 * - 事件驱动等待（收到串口/网络数据时立刻唤醒，消除旧版 50ms/100ms 轮询拖尾）；
 * - 可即时取消的延时（延时为 0 直接同步跳过，停止按钮立即中止）；
 * - 每步记录毫秒级耗时与显式等待原因/状态，消除黑盒停顿。
 */

export const MAIN_BROADCAST_CONN = "main:all";

/**
 * 规范化旧版无标号 `"main"` / 空连接：
 * - 单标签时自动迁移为精确的 `main#<id>`，零感知兼容；
 * - 多开时绝不静默猜测或广播，保留 `"main"` 以便界面明确提示并由执行引擎拦截。
 */
export function normalizeLegacyStepConn(conn, slots = []) {
  const s = conn == null ? "" : String(conn).trim();
  if (!s || s === "main") {
    if (Array.isArray(slots) && slots.length === 1 && Number(slots[0]?.id) > 0) {
      return `main#${Number(slots[0].id)}`;
    }
    return "main";
  }
  return s;
}

export function migrateSeqGraphConns(graph, slots = []) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  let migrated = 0;
  let needsAttention = 0;
  for (const n of nodes) {
    if (!n || n.type !== "step") continue;
    const raw = n.conn == null ? "" : String(n.conn).trim();
    if (!raw || raw === "main") {
      const next = normalizeLegacyStepConn(raw, slots);
      if (next !== "main") {
        n.conn = next;
        migrated += 1;
      } else {
        n.conn = "main";
        needsAttention += 1;
      }
    }
  }
  return { migrated, needsAttention };
}

export function formatSqTimestamp(date = new Date()) {
  const p2 = (n) => String(n).padStart(2, "0");
  return `[${p2(date.getHours())}:${p2(date.getMinutes())}:${p2(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, "0")}]`;
}

export function formatSqMs(ms) {
  const v = Math.max(0, Number(ms) || 0);
  return v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`;
}

/**
 * 稳定化顶栏运行状态文本：
 * - 相同文案不重复写 DOM；
 * - 瞬态阶段（如 1ms 发送后立即进入发送后延时）经 delayMs 防抖合并，避免循环步骤高频闪烁；
 * - 启动/结束等明确边界通过 immediate=true 立即生效。
 */
export function createSeqStateStabilizer({ apply, delayMs = 120 } = {}) {
  let displayed = "";
  let timer = null;
  function clear() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
  function set(text, immediate = false) {
    const next = String(text ?? "");
    clear();
    if (immediate) {
      if (next !== displayed) {
        displayed = next;
        apply?.(next);
      }
      return;
    }
    if (next === displayed) return;
    timer = setTimeout(() => {
      timer = null;
      if (next !== displayed) {
        displayed = next;
        apply?.(next);
      }
    }, Math.max(0, Number(delayMs) || 0));
  }
  return { set, clear, current: () => displayed };
}

/** "A0 00 28" / "a00028" / "0xA0,0x00" 都当十六进制串解；解不出或者奇数位返回 null */
export function sqHexBytes(str) {
  const t = String(str == null ? "" : str).replace(/0[xX]/g, "").replace(/[^0-9a-fA-F]/g, "");
  if (!t.length || t.length % 2) return null;
  const out = new Uint8Array(t.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(t.substr(i * 2, 2), 16);
  return out;
}

/**
 * 期待匹配。模式 n.waitMode：
 *   contains —— 收到的文本里包含 expect（默认）
 *   regex    —— expect 当正则表达式（expectIc = 忽略大小写）
 *   any      —— 收到任意数据就算命中
 *   mask     —— 位判断：在收到的字节流里找一段，使 (数据 & 掩码) == (期望值 & 掩码)
 * 返回 "hit" / null / "bad"（参数写错了）
 */
export function sqMatch(n, text, hexText) {
  const mode = n.waitMode || "contains";
  if (mode === "any") return (text.length || hexText.length) ? "hit" : null;
  if (mode === "regex") {
    let re;
    try { re = new RegExp(n.expect || "", n.expectIc ? "i" : ""); }
    catch (_) { return "bad"; }
    return re.test(text) ? "hit" : null;
  }
  if (mode === "mask") {
    const v = sqHexBytes(n.expect);
    if (!v || !v.length) return "bad";
    const m = n.maskMask ? sqHexBytes(n.maskMask) : null;
    if (n.maskMask && (!m || m.length !== v.length)) return "bad";
    const data = sqHexBytes(hexText);
    if (!data || data.length < v.length) return null;
    for (let i = 0; i + v.length <= data.length; i++) {
      let ok = true;
      for (let j = 0; j < v.length; j++) {
        const mk = m ? m[j] : 0xff;
        if ((data[i + j] & mk) !== (v[j] & mk)) { ok = false; break; }
      }
      if (ok) return "hit";
    }
    return null;
  }
  const pat = n.expect || "";
  if (!pat) return (text.length || hexText.length) ? "hit" : null;
  return text.includes(pat) ? "hit" : null;
}

export function createSeqWaiter({ isStopped }) {
  const rxListeners = new Set();
  const abortListeners = new Set();

  function sleep(ms) {
    const target = Math.max(0, Number(ms) || 0);
    if (target <= 0 || isStopped()) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        abortListeners.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, target);
      abortListeners.add(finish);
    });
  }

  function waitUntil(checkFn, timeoutMs) {
    if (isStopped()) return Promise.resolve("stopped");
    const immediate = checkFn();
    if (immediate) return Promise.resolve(immediate);
    const limit = Math.max(0, Number(timeoutMs) || 0);
    if (limit <= 0) return Promise.resolve("timeout");
    return new Promise((resolve) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        rxListeners.delete(onRx);
        abortListeners.delete(onAbort);
      };
      const finish = (res) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(res);
      };
      const onRx = () => {
        if (isStopped()) return finish("stopped");
        const r = checkFn();
        if (r) finish(r);
      };
      const onAbort = () => finish("stopped");
      const timer = setTimeout(() => finish(isStopped() ? "stopped" : "timeout"), limit);
      rxListeners.add(onRx);
      abortListeners.add(onAbort);
    });
  }

  return {
    sleep,
    waitUntil,
    wakeRx() {
      for (const fn of Array.from(rxListeners)) fn();
    },
    abort() {
      for (const fn of Array.from(abortListeners)) fn();
    },
  };
}

// 入口校验也供画布使用，以便在切换为“运行中”之前选中问题节点。
// Reject the entire import before the caller replaces its canvas or selection.
export function validateSeqGraph(graph, kinds, hasOutput) {
  if (!Array.isArray(graph?.nodes) || !graph.nodes.length ||
      (graph.edges !== undefined && !Array.isArray(graph.edges))) throw new Error("无效编排：请检查节点和连线数组");
  const nodes = new Map();
  let starts = 0;
  for (const n of graph.nodes) {
    if (!n || typeof n.id !== "string" || !n.id.trim() || nodes.has(n.id) ||
        typeof n.type !== "string" || !Object.hasOwn(kinds, n.type) ||
        [n.x, n.y].some(v => v !== undefined && !Number.isFinite(v))) {
      throw new Error("无效编排：请检查节点类型、编号和位置");
    }
    if (n.type === "start") starts++;
    nodes.set(n.id, n);
  }
  if (starts !== 1) throw new Error("无效编排：需要一个开始节点");
  for (const e of graph.edges ?? []) {
    if (!e || !nodes.has(e.from) || !nodes.has(e.to) || !hasOutput(nodes.get(e.from), e.port))
      throw new Error("无效编排：连线的节点或输出端口不存在");
  }
  return { nodes: graph.nodes, edges: graph.edges ?? [] };
}

export function seqStartIssue(graph, english = false) {
  const start = graph.nodes.find((n) => n.type === "start");
  if (!start) {
    return {
      nodeId: null,
      message: english
        ? "No Start node. Reset the canvas to restore Start, then add a Step and connect it."
        : "画布缺少「开始」节点。请先保存当前编排，清空画布恢复起点，再添加并连接「步骤」。",
    };
  }
  const connected = graph.edges.some((e) => e.from === start.id && e.port === "out"
    && graph.nodes.some((n) => n.id === e.to && n.type !== "start"));
  if (connected) return null;
  const empty = graph.nodes.length === 1;
  return {
    nodeId: start.id,
    message: english
      ? (empty ? "Add a Step. " : "") + "Drag from the Start output to the first node’s input."
      : (empty ? "请先添加「步骤」。" : "") + "从「开始」的输出口拖线到第一个节点的输入口。",
  };
}

export async function confirmSeqClear(graph, confirm, english = false) {
  const nodes = graph.nodes.length, edges = graph.edges.length;
  if (!edges && graph.nodes.every((n) => n.type === "start")) return true;
  const message = english
    ? `Remove all nodes (${nodes}) and connections (${edges})? This cannot be undone.`
    : `将移除画布上的 ${nodes} 个节点和 ${edges} 条连线，清空后无法撤销。确定清空吗？`;
  return await confirm(message, english ? "Clear canvas" : "清空画布", true, english ? "Clear" : "清空") === true;
}

export async function runSeqGraph(ctx) {
  const {
    graph: inputGraph,
    maxSteps = DEFAULT_SEQ_STEPS,
    kinds,
    rx,
    invoke,
    lineEnding,
    connText,
    expectLabel,
    mark,
    log,
    setState,
    en = (s) => s,
    isStopped,
    waiter,
    getMainSlots = null,
    now = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  } = ctx;
  const graph = structuredClone(inputGraph);
  const english = ctx.english ?? (en("运行中") !== "运行中");
  const tr = (zh, translation) => english ? translation : zh;
  const duration = (ms, zh = "耗时", translation = "elapsed") =>
    english ? " (" + translation + " " + formatSqMs(ms) + ")" : "（" + zh + " " + formatSqMs(ms) + "）";

  if (maxSteps !== null && (!Number.isSafeInteger(maxSteps) || maxSteps <= 0)) {
    throw new RangeError(en("最大步数必须是有效的正整数"));
  }
  const matchRxConn = (itemId, connId) => {
    if (connId == null || connId === "") return true;
    if (Array.isArray(connId)) {
      return connId.some((cid) => String(itemId) === String(cid));
    }
    return String(itemId) === String(connId);
  };
  const rxSince = (baseSeq, connId = null) => {
    let text = "";
    let hex = "";
    for (let i = 0; i < rx.length; i++) {
      const item = rx[i];
      if ((item.seq == null ? i + 1 : item.seq) > baseSeq && matchRxConn(item.id, connId)) {
        text += item.text || "";
        hex += item.hex || "";
      }
    }
    return { text, hex };
  };
  const rxLatestSeq = () => {
    if (!rx.length) return 0;
    const last = rx[rx.length - 1];
    return last.seq == null ? rx.length : last.seq;
  };
  let lastConnId = null;
  const rxAllText = (connId = lastConnId) => {
    if (connId != null && connId !== "") {
      return rx.filter((x) => matchRxConn(x.id, connId)).map((x) => x.text || "").join("");
    }
    // 未指定连接时去重：link://data 会同时推 main#<id> 与 main，避免分支判断重复拼接两份
    return rx.filter((x) => !/^main#\d+$/.test(String(x.id || ""))).map((x) => x.text || "").join("");
  };
  const stripEsc = (s) => String(s || "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?><!]*[ -/]*[@-~]/g, "");

  const issue = seqStartIssue(graph, english);
  if (issue) {
    log(issue.message, "err");
    if (issue.nodeId != null) mark(issue.nodeId);
    ctx.onStartIssue?.(issue);
    return { result: issue.message, steps: 0, totalMs: 0, issue };
  }
  // Resolve the graph once per run. Keep declared edge order for fan-out.
  const nodes = new Map(), links = new Map();
  for (const node of graph.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  for (const edge of graph.edges) {
    if (!links.has(edge.from)) links.set(edge.from, new Map());
    const ports = links.get(edge.from);
    if (!ports.has(edge.port)) ports.set(edge.port, []);
    ports.get(edge.port).push(edge);
  }
  const nodeById = id => nodes.get(id);
  const edgesFrom = (id, port) => links.get(id)?.get(port) || [];
  const start = graph.nodes.find((n) => n.type === "start");

  const runConns = {};
  const runT0 = now();
  // A real delay already hands control back to the UI. Only force a yield
  // for bursts of synchronous work / immediately resolved promises.
  let sliceStart = runT0, burst = 0;
  function resetSlice() {
    sliceStart = now();
    burst = 0;
  }
  let priorityYield = false;
  async function yieldToUi() {
    // A priority continuation can repeatedly beat a queued timer. Alternate
    // with a timer task during sustained bursts so a timer-driven Stop runs.
    if (!priorityYield && typeof globalThis.scheduler?.yield === "function") {
      priorityYield = true;
      await globalThis.scheduler.yield();
    } else {
      priorityYield = false;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    resetSlice();
  }
  let result = tr("完成", "Completed");
  setState(en("运行中"));
  log(english
    ? `──── Running · nodes: ${graph.nodes.length} / connections: ${graph.edges.length}`
    : `──── 开始运行（${graph.nodes.length} 节点 / ${graph.edges.length} 连线）`, "ok");
  mark(start.id);

  async function resolveConn(n) {
    if (n.conn === "serial") {
      const endpoint = {
        mode: "serial",
        port: n.comPort,
        config: { baud: Number(n.comBaud) || 115200, data_bits: "eight", stop_bits: "one", parity: "none", flow_control: "none" },
      };
      const skey = JSON.stringify(endpoint);
      if (Object.hasOwn(runConns, skey)) return runConns[skey];
      setState(en("连接中…"));
      const c0 = now();
      const r = await invoke("extra_open", { endpoint });
      runConns[skey] = r.id;
      log(tr("临时串口已打开 #", "Opened temporary serial port #") + r.id + " " + r.label + duration(now() - c0));
      return r.id;
    }
    if (n.conn === "tcp" || n.conn === "udp") {
      const ep = n.conn === "udp"
        ? { mode: "udp", local_addr: n.localAddr || null, local_port: Number(n.localPort) || 0, remote_host: n.host, remote_port: Number(n.port) }
        : { mode: "tcp_client", local_addr: n.localAddr || null, host: n.host, port: Number(n.port) };
      const key = JSON.stringify(ep);
      if (Object.hasOwn(runConns, key)) return runConns[key];
      setState(en("连接中…"));
      const c0 = now();
      const r = await invoke("extra_open", { endpoint: ep });
      runConns[key] = r.id;
      log(tr("临时 ", "Temporary ") + n.conn.toUpperCase() + tr(" 已连接 #", " connected #") + r.id + " " + r.label + duration(now() - c0));
      return r.id;
    }
    if (n.conn === "ssh") {
      const key = "ssh:" + String(n.sshHost || "") + ":" + String(n.sshPort || 22) + ":" + String(n.sshUser || "");
      if (runConns[key]) return runConns[key];
      setState(en("连接中…"));
      const c0 = now();
      const r = await invoke("extra_open", {
        endpoint: {
          mode: "ssh",
          host: n.sshHost || "",
          port: Number(n.sshPort) || 22,
          user: n.sshUser || "",
          password: n.sshPass || "",
          extra: n.sshExtra || "",
        },
      });
      runConns[key] = r.id;
      log(tr("临时 SSH 已连接 #", "Temporary SSH connected #") + r.id + " " + r.label + duration(now() - c0));
      const base0 = rxLatestSeq();
      const budget = Math.max(0, Number(n.sshReady) || 6000);
      if (budget > 0) {
        setState(en("等待远端就绪…"));
        log(tr("   等待远端 shell 就绪（超时 ", "   Waiting for remote shell (timeout ") + budget + tr(" ms）", " ms)"));
        const w0 = now();
        const ready = await waiter.waitUntil(() => {
          const rawTxt = rxSince(base0, r.id).text;
          const txt = stripEsc(rawTxt);
          return (/[$#>%]\s*$/.test(txt.trim()) || /\n/.test(txt)) ? "hit" : null;
        }, budget);
        const wMs = now() - w0;
        if (ready === "hit") log(tr("   远端已就绪", "   Remote shell ready") + duration(wMs));
        else if (ready === "timeout") log(tr("   远端就绪等待超时", "   Remote shell timed out") + duration(wMs));
      }
      return r.id;
    }
    return n.conn || "main";
  }

  function formatSlotTag(slot) {
    if (!slot) return "";
    if (slot.displayName) return slot.displayName;
    const base = `${en("主连接")}#${slot.id}`;
    return slot.label ? `${base} (${slot.label})` : base;
  }

  async function sendBy(id, payload, mode, ending) {
    const le = mode === "hex" ? "none" : ["none","lf","cr","crlf"].includes(ending) ? ending : lineEnding();
    if (id === MAIN_BROADCAST_CONN) {
      const slots = typeof getMainSlots === "function" ? (getMainSlots() || []) : [];
      const targets = slots.filter((s) => s && s.connected);
      if (!targets.length) {
        throw new Error(tr("当前没有已连接的传输页，无法执行广播发送", "No connected transfer tabs to broadcast to."));
      }
      const okTargets = [];
      const errors = [];
      for (const s of targets) {
        if (isStopped()) break;
        try {
          await invoke("write_data", { payload, mode, lineEnding: le, slotId: Number(s.id) });
          okTargets.push(s);
        } catch (err) {
          errors.push(`${formatSlotTag(s)}: ${err}`);
        }
      }
      if (okTargets.length) {
        log(
          english
            ? `   Broadcast to ${okTargets.length}/${targets.length} connected tabs: ${okTargets.map(formatSlotTag).join(", ")}`
            : `   广播投递 ${okTargets.length}/${targets.length} 个已连接传输页：${okTargets.map(formatSlotTag).join("、")}`,
          errors.length ? "err" : "ok",
        );
      }
      if (errors.length) {
        throw new Error(english
          ? `Broadcast failed on ${errors.length}/${targets.length} tabs: ${errors.join("; ")}`
          : `部分节点广播失败（${errors.length}/${targets.length}）：${errors.join("；")}`);
      }
      return { broadcastConns: okTargets.map((s) => `main#${s.id}`) };
    }
    if (id === "main") {
      if (typeof getMainSlots === "function") {
        const slots = getMainSlots() || [];
        if (slots.length > 1) {
          throw new Error(
            english
              ? `Unnumbered main link with ${slots.length} tabs. Select a specific link (e.g. Main #${slots[0].id}) or broadcast explicitly.`
              : `该步骤仍为旧版无标号「主连接」，当前已多开 ${slots.length} 个传输页，为防止误发已禁止自动投递；请改选具体编号（如 主连接#${slots[0].id}）或显式选择「所有已连接传输页（广播）」`,
          );
        }
        if (slots.length === 1) {
          const sid = Number(slots[0].id);
          await invoke("write_data", { payload, mode, lineEnding: le, slotId: sid });
          return { resolvedConn: `main#${sid}` };
        }
        throw new Error(tr("当前没有可用的传输页连接", "No transfer tabs available."));
      }
      await invoke("write_data", { payload, mode, lineEnding: le, slotId: 1 });
      return { resolvedConn: "main" };
    }
    const slotMatch = /^main#(\d+)$/.exec(String(id));
    if (slotMatch) {
      const sid = Number(slotMatch[1]);
      if (typeof getMainSlots === "function") {
        const slots = getMainSlots() || [];
        if (slots.length && !slots.some((s) => Number(s.id) === sid)) {
          throw new Error(tr(`目标传输页 主连接#${sid} 不存在或已关闭，已中止发送`, `Main #${sid} is missing or closed. Send cancelled.`));
        }
      }
      await invoke("write_data", { payload, mode, lineEnding: le, slotId: sid });
      return { resolvedConn: `main#${sid}` };
    }
    await invoke("extra_write", { id: Number(id), payload, mode, lineEnding: le });
    return { resolvedConn: id };
  }

  async function runStep(n, idx) {
    if (n.conn === "local") {
      setState(en("执行本机命令…"));
      log(idx + tr(". 本机命令：", ". Local command: ") + n.cmd);
      const t0 = now();
      let r;
      try { r = await invoke("local_run", { cmd: n.cmd, timeoutMs: Number(n.cmdTimeout) || 4000 }); }
      catch (e) { log(tr("命令失败", "Command failed") + duration(now() - t0) + tr("：", ": ") + e, "err"); return "err"; }
      const dt = now() - t0;
      const out = String(r.stdout || "");
      const tail = out.split(/\r?\n/).filter((l) => l.trim()).slice(-1)[0] || "";
      const hit = !n.expectOut || out.includes(n.expectOut);
      log(tr("   退出码 ", "   Exit code ") + r.code + (tail ? " · " + tail.trim() : "") + duration(dt), r.code === 0 && hit ? "ok" : "err");
      return (r.code === 0 && hit) ? "ok" : "err";
    }
    let conn;
    try { conn = await resolveConn(n); }
    catch (e) {
      const s = String(e);
      if (s.includes("10061") || s.toLowerCase().includes("refused")) {
        log(tr("   连不上：", "   Connection failed: ") + s + tr("  → 对端没在监听这个端口（设备上对应服务没起来 / 端口不对）", " → Check the service and port on the remote device."), "err");
      } else {
        log(tr("   连不上：", "   Connection failed: ") + s, "err");
      }
      return "err";
    }
    if (isStopped()) return "stopped";
    const base = rxLatestSeq();
    const connection = english && n.conn === "serial" ? connText(n).replace(/^串口 /, "Serial ") : connText(n);
    const head = idx + tr(". 发送 → ", ". Send → ") + connection + tr("：", ": ") + JSON.stringify(n.payload || "") + (n.hex ? " [HEX]" : "");
    setState(en("发送中…"));
    const tx0 = now();
    let rxScope = conn;
    try {
      const sent = await sendBy(conn, n.payload || "", n.hex ? "hex" : "text", n.lineEnding);
      if (sent?.broadcastConns) rxScope = sent.broadcastConns;
      else if (sent?.resolvedConn) rxScope = sent.resolvedConn;
    } catch (e) {
      log(head);
      log(tr("   发送失败", "   Send failed") + duration(now() - tx0) + tr("：", ": ") + (e?.message || e), "err");
      return "err";
    }
    if (isStopped()) return "stopped";
    lastConnId = rxScope;
    const txMs = now() - tx0;
    log(head + duration(txMs, "发送耗时", "sent in"));

    let port = "ok";
    if (n.wait) {
      const timeoutMs = Math.max(0, Number(n.timeout) || 5000);
      setState(en("等待设备响应…"));
      log(tr("   等待设备响应：", "   Waiting for device: ") + expectLabel(n) + tr("（超时 ", " (timeout ") + timeoutMs + tr(" ms）", " ms)"));
      const w0 = now();
      const r = await waiter.waitUntil(() => {
        const snap = rxSince(base, rxScope);
        return sqMatch(n, snap.text, snap.hex);
      }, timeoutMs);
      const wMs = now() - w0;
      if (r === "stopped") {
        log(tr("   已停止等待设备响应", "   Stopped waiting for device") + duration(wMs, "已等", "waited"), "err");
        return "stopped";
      }
      if (r === "bad") {
        log(tr("   期待匹配写错了（正则不合法 / HEX 位数不对 / 掩码长度不一致），这一步按失败处理", "   Invalid regular expression, HEX value or mask length. Step failed."), "err");
        return "err";
      }
      const message = r === "hit" ? tr("   收到数据", "   Data received") : tr("   超时没等到", "   Timeout");
      log(message + duration(wMs, "等待", "waited"), r === "hit" ? "ok" : "err");
      if (r === "timeout") port = "timeout";
    }

    const afterMs = Math.max(0, Number(n.after) || 0);
    if (afterMs > 0 && !isStopped()) {
      setState(en("发送后延时") + " " + afterMs + "ms");
      if (afterMs >= 500) log(tr("   发送后延时 ", "   Post-send delay ") + afterMs + " ms…");
      const a0 = now();
      await waiter.sleep(afterMs);
      resetSlice();
      const aMs = now() - a0;
      if (isStopped()) {
        log(tr("   发送后延时已中止", "   Post-send delay stopped") + duration(aMs, "已过"), "err");
        return "stopped";
      }
      log(tr("   发送后延时 ", "   Post-send delay ") + afterMs + " ms" + duration(aMs, "实测", "actual"));
    }
    return port;
  }

  const queue = edgesFrom(start.id, "out").map((e) => e.to);
  let steps = 0;
  try {
    while (queue.length && !isStopped()) {
      const n = nodeById(queue.shift());
      if (!n) continue;
      // Only report the limit if it actually prevented another node from running.
      if (maxSteps !== null && steps >= maxSteps) {
        result = en("已达到最大步数，编排已停止") + " (" + steps + ")";
        log(result, "err");
        break;
      }
      if (burst >= 256 || (burst > 1 && now() - sliceStart >= 8)) {
        await yieldToUi();
        if (isStopped()) break;
      }
      burst++;
      mark(n.id, ++steps);
      if (n.type === "end" || n.type === "fail") {
        if (n.type === "fail") result = tr("失败结束", "Failed");
        const endLabel = n.type === "end" ? tr("✔ 正常结束", "✔ Completed") : tr("✘ 失败结束", "✘ Failed");
        log(endLabel + duration(now() - runT0, "总耗时", "total"), n.type === "end" ? "ok" : "err");
        const backs = edgesFrom(n.id, "out");
        if (!backs.length) {
          if (!queue.length) break;
          continue;
        }
        log(english ? `   ↻ Continue from ${n.type} (step ${steps})` : `   ↻ 回流：从「${kinds[n.type].name}」继续（第 ${steps} 步）`);
        queue.push(...backs.map((e) => e.to));
        continue;
      }
      let port = "out";
      if (n.type === "delay") {
        const delayMs = Math.max(0, Number(n.ms) || 0);
        if (delayMs <= 0) {
          log(tr("延时 0 ms（跳过）", "Delay 0 ms (skipped)"));
        } else {
          setState(en("延时") + " " + delayMs + "ms");
          if (delayMs >= 500) log(tr("延时 ", "Delay ") + delayMs + " ms…");
          const d0 = now();
          await waiter.sleep(delayMs);
          resetSlice();
          const dMs = now() - d0;
          if (isStopped()) {
            log(tr("延时已中止", "Delay stopped") + duration(dMs, "已过"), "err");
            break;
          }
          log(tr("延时 ", "Delay ") + delayMs + " ms" + duration(dMs, "实测", "actual"));
        }
      } else if (n.type === "branch") {
        const b0 = now();
        const tail = rxAllText().slice(-600);
        let ok = false;
        if (n.mode === "nonempty") ok = !!tail.trim();
        else if (n.mode === "regex") { try { ok = new RegExp(n.value || "").test(tail); } catch (_) { ok = false; } }
        else ok = tail.includes(n.value || "");
        port = ok ? "true" : "false";
        log(tr("条件判断 → ", "Condition → ") + (ok ? tr("是", "yes") : tr("否", "no")) + duration(now() - b0), "ok");
      } else if (n.type === "step") {
        port = await runStep(n, steps);
        if (port === "stopped") break;
      }
      const nx = edgesFrom(n.id, port);
      if (!nx.length) {
        log(english
          ? `No connection from ${n.type} (${n.id}) on port "${port}". Branch ended.`
          : `「${kinds[n.type].name}」的「${port}」没有连线 —— 这条分支结束`);
        continue;
      }
      if (nx.length > 1) log(english ? `   Running ${nx.length} branches in order` : `   扇出 ${nx.length} 条 → 依次执行`);
      queue.push(...nx.map((e) => e.to));
    }
    if (isStopped()) {
      result = tr("已停止", "Stopped");
      log(result + duration(now() - runT0, "总耗时", "total"), "err");
    }
  } catch (err) {
    result = tr("出错：", "Error: ") + err;
    log(tr("运行出错：", "Run failed: ") + err, "err");
  } finally {
    mark(null);
    for (const id of Object.values(runConns)) {
      try {
        await invoke("extra_close", { id });
        log(tr("临时连接已断开 #", "Closed temporary connection #") + id);
      } catch (error) {
        log(tr("关闭临时连接失败 #", "Failed to close temporary connection #") + id + ": " + error, "err");
      }
    }
  }
  return { result, steps, totalMs: now() - runT0 };
}
