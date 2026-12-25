import assert from "node:assert/strict";
import module from "node:module";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (!globalThis.window) globalThis.window = globalThis;
if (!globalThis.document) {
  globalThis.document = {
    documentElement: { dataset: {} },
    getElementById: () => null,
    querySelector: () => null,
  };
}
if (typeof module.registerHooks === "function") {
  module.registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith(".css")) {
        return { format: "module", source: "", shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

const {
  buildTimedSendStep,
  createNativeTimedSendBridge,
  createTransferLoopController,
} = await import("../src/transfer-ux.js");
const {
  createFilesContextGuard,
  createTftpServerController,
} = await import("../src/files-guard.js");
const {
  executeRomFlashAction,
  extractOccupiedSerialPorts,
  resolveOccupiedSerialPorts,
} = await import("../src/flash-page.js");
const { prepareRomFlash, romBootGuide } = await import("../src/flash-rom.js");
const { canRestoreRuntimeReadyState } = await import("../src/runtime-graph.js");
const { createWorkbenchTabState } = await import("../src/agent-inspector.js");
const { assertAdbResult, createAdbReady } = await import("../src/adb-pages.js");

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (p) => readFile(resolve(root, p), "utf8");

// 1. High-resolution cyclic send (`4B-1` timed_send_* + fail-closed + terminal interleaving + stop-failure retention)
{
  assert.deepEqual(
    buildTimedSendStep({ payload: "AT", txMode: "text", lineEnding: "crlf", intervalMs: 5 }),
    { payload: "AT", mode: "text", lineEnding: "crlf", raw: false, intervalMs: 5 },
  );
  assert.deepEqual(
    buildTimedSendStep({ payload: "41 54", txMode: "hex", lineEnding: "crlf", intervalMs: 1 }),
    { payload: "41 54", mode: "hex", lineEnding: "none", raw: false, intervalMs: 1 },
  );
  assert.throws(() => buildTimedSendStep({ payload: "41 54", txMode: "hex", intervalMs: 0 }), RangeError);
  assert.throws(() => buildTimedSendStep({ payload: "41 54", txMode: "hex", intervalMs: -1 }), RangeError);

  const calls = [];
  let runSeq = 0;
  let busyOnce = false;
  let stateStatus = "stopped";
  let stateRunId = "";
  const invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "main_slots_list") {
      return [{ id: 1, connectionId: "conn-1", connected: true, reconnecting: false, mode: "serial" }];
    }
    if (cmd === "timed_send_state") {
      return { slotId: args.slotId, runId: stateRunId, status: stateStatus };
    }
    if (cmd === "timed_send_start") {
      if (busyOnce) {
        busyOnce = false;
        throw new Error("本槽位已有定时任务运行中");
      }
      runSeq += 1;
      stateRunId = `run-${runSeq}`;
      stateStatus = "running";
      return {
        slotId: args.slotId,
        connectionId: args.connectionId,
        runId: stateRunId,
        status: "running",
      };
    }
    if (cmd === "timed_send_stop") {
      stateStatus = "stopped";
      return { ok: true };
    }
    return null;
  };
  const bridge = createNativeTimedSendBridge({
    invoke,
    isOfflineEnv: () => false,
    sleep: async () => {},
  });

  const states = [];
  const nativeErrors = [];
  const sshFallbacks = [];
  let isSsh = false;
  let jsTicks = 0;
  let jsTickFn = null;

  const ctrl = createTransferLoopController({
    send: async () => { jsTicks += 1; return true; },
    startNativeTimer: (spec, isStillCurrent) => bridge.start(spec, isStillCurrent),
    stopNativeTimer: (opts) => bridge.stop(opts),
    isNativeTimerAllowed: () => !isSsh,
    onNativeError: (err) => nativeErrors.push(String(err)),
    onSshFallback: (ms) => sshFallbacks.push(ms),
    isSlotSendable: () => true,
    onStateChange: (st) => states.push(st),
    setTimer: (fn) => { jsTickFn = fn; return 99; },
    clearTimer: () => { jsTickFn = null; },
  });

  // 1a) Non-SSH 5ms cyclic send starts Rust native timer with repeat=0 & connectionId.
  const started = ctrl.start({ slotId: 1, epoch: 1, payload: "AT", txMode: "text", lineEnding: "crlf", intervalMs: 5 });
  assert.equal(started.ok, true);
  assert.equal(started.engine, "native");
  await new Promise((r) => setTimeout(r, 10));
  const startCall = calls.find((c) => c.cmd === "timed_send_start");
  assert.ok(startCall);
  assert.equal(startCall.args.slotId, 1);
  assert.equal(startCall.args.connectionId, "conn-1");
  assert.equal(startCall.args.repeat, 0);
  assert.equal(startCall.args.steps[0].intervalMs, 5);
  assert.equal(ctrl.state().runId, "run-1");

  // 1b) timed-send-state progress event updates sent count & ignores mismatched runId/connectionId.
  assert.equal(ctrl.handleNativeEvent({
    slotId: 1,
    runId: "run-1",
    connectionId: "conn-1",
    status: "running",
    sent: 42,
    txBytes: 168,
    rxBytes: 84,
    skippedIntervals: 1,
    maxLatenessUs: 320,
  }), true);
  assert.equal(ctrl.state().sent, 42);
  assert.equal(ctrl.handleNativeEvent({ slotId: 1, runId: "run-1", connectionId: "conn-wrong", status: "failed", error: "wrong-conn" }), false);
  assert.equal(ctrl.handleNativeEvent({ slotId: 1, runId: "run-999", connectionId: "conn-1", status: "failed", error: "stale" }), false);
  assert.equal(ctrl.isActive(), true);

  // 1c) applyDraft chains stop + timed_send_state waitIdle -> retries transient busy -> starts run-2 cleanly.
  busyOnce = true;
  const applied = ctrl.applyDraft({ slotId: 1, epoch: 1, payload: "AA 55", txMode: "hex", intervalMs: 2 });
  assert.equal(applied.ok, true);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(calls.some((c) => c.cmd === "timed_send_stop" && c.args.runId === "run-1"));
  assert.ok(calls.some((c) => c.cmd === "timed_send_state" && c.args.slotId === 1));
  assert.equal(ctrl.state().runId, "run-2");

  // 1d) Backend failure event stops controller & reports error without issuing duplicate stop.
  const stopCountBefore = calls.filter((c) => c.cmd === "timed_send_stop").length;
  assert.equal(ctrl.handleNativeEvent({ slotId: 1, runId: "run-2", connectionId: "conn-1", status: "failed", error: "连接已断开" }), true);
  assert.equal(ctrl.isActive(), false);
  assert.equal(nativeErrors.at(-1), "连接已断开");
  assert.equal(calls.filter((c) => c.cmd === "timed_send_stop").length, stopCountBefore);

  // 1e) Race guard: old run-A terminal event arrives BEFORE run-B start resolves -> MUST NOT kill run-B!
  //     And run-B early failure event arrives BEFORE run-B start resolves -> cached & consumed on receipt!
  {
    let resolveB = null;
    const errs = [];
    const raceLoop = createTransferLoopController({
      send: async () => true,
      startNativeTimer: () => new Promise((resolve) => { resolveB = resolve; }),
      stopNativeTimer: async () => {},
      isSlotSendable: () => true,
      onNativeError: (e) => errs.push(String(e)),
    });
    raceLoop.start({ slotId: 1, epoch: 1, payload: "B1", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await Promise.resolve();
    // Old run-A terminal event arrives while run-B is still pending receipt.
    assert.equal(raceLoop.handleNativeEvent({ slotId: 1, runId: "run-A", connectionId: "conn-1", status: "stopped" }), false);
    assert.equal(raceLoop.isActive(), true, "stale run-A terminal event must not terminate pending run-B");
    resolveB({ runId: "run-B1", connectionId: "conn-1" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(raceLoop.isActive(), true);
    assert.equal(raceLoop.state().runId, "run-B1");

    // Now test run-B2 early failure arriving BEFORE start receipt resolves.
    raceLoop.applyDraft({ slotId: 1, epoch: 1, payload: "B2", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(raceLoop.handleNativeEvent({ slotId: 1, runId: "run-B2", connectionId: "conn-1", status: "failed", error: "early-boom" }), false);
    resolveB({ runId: "run-B2", connectionId: "conn-1" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(raceLoop.isActive(), false, "cached early terminal event for run-B2 must be consumed upon receipt");
    assert.equal(errs.at(-1), "early-boom");
  }

  // 1f) Native stop failure retains handle, blocks overlapping restart, and allows retryStop()!
  {
    let failStopOnce = true;
    const stopAttempts = [];
    const stopErrs = [];
    const stopCtrl = createTransferLoopController({
      send: async () => true,
      startNativeTimer: async () => ({ runId: "run-sticky", connectionId: "conn-1" }),
      stopNativeTimer: async (opts) => {
        stopAttempts.push(opts);
        if (failStopOnce) {
          failStopOnce = false;
          throw new Error("stop IPC timeout");
        }
      },
      isSlotSendable: () => true,
      onNativeError: (e) => stopErrs.push(String(e)),
    });
    stopCtrl.start({ slotId: 1, epoch: 1, payload: "KEEP", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 10));
    stopCtrl.stop("manual");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(stopCtrl.hasStopFailure(), true, "stop failure must retain stopping handle");
    assert.equal(stopErrs.at(-1), "Error: stop IPC timeout");

    // Overlapping start while stop-failed MUST be rejected!
    const blocked = stopCtrl.start({ slotId: 1, epoch: 1, payload: "NEW", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "stop-failed");

    // retryStop succeeds and clears stopFailure so subsequent start succeeds.
    const retry = stopCtrl.retryStop();
    assert.equal(retry.ok, true);
    await retry.promise;
    assert.equal(stopCtrl.hasStopFailure(), false);
    assert.equal(stopAttempts.length, 2);
    const restarted = stopCtrl.start({ slotId: 1, epoch: 1, payload: "NEW", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    assert.equal(restarted.ok, true);
    await new Promise((r) => setTimeout(r, 10));
    stopCtrl.stop("done");
    await new Promise((r) => setTimeout(r, 10));
  }

  // 1g) Fail-closed binding: main_slots_list throws or returns disconnected -> refuses to send (NO silent JS fallback!).
  {
    let jsCalled = 0;
    const errs = [];
    const badBridge = createNativeTimedSendBridge({
      invoke: async (cmd) => {
        if (cmd === "main_slots_list") throw new Error("IPC offline");
        return null;
      },
      isOfflineEnv: () => false,
    });
    const failClosedCtrl = createTransferLoopController({
      send: async () => { jsCalled += 1; return true; },
      startNativeTimer: (s, ok) => badBridge.start(s, ok),
      stopNativeTimer: (o) => badBridge.stop(o),
      isSlotSendable: () => true,
      onNativeError: (e) => errs.push(String(e)),
    });
    failClosedCtrl.start({ slotId: 1, epoch: 1, payload: "AT", txMode: "text", lineEnding: "crlf", intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(failClosedCtrl.isActive(), false, "binding error must fail closed without falling back to JS");
    assert.equal(jsCalled, 0);
    assert.match(errs[0], /IPC offline/);
  }

  // 1h) Explicit offline environment ONLY falls back to JS timer.
  {
    let fbTick = null;
    let fbCount = 0;
    const offBridge = createNativeTimedSendBridge({ invoke: async () => null, isOfflineEnv: () => true });
    const fbCtrl = createTransferLoopController({
      send: async () => { fbCount += 1; return true; },
      startNativeTimer: (s, ok) => offBridge.start(s, ok),
      isSlotSendable: () => true,
      setTimer: (fn) => { fbTick = fn; return 7; },
      clearTimer: () => { fbTick = null; },
    });
    fbCtrl.start({ slotId: 1, epoch: 1, payload: "OK", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fbCtrl.state().engine, "js");
    await fbTick();
    assert.equal(fbCount, 1);
    fbCtrl.stop("done");
  }

  // 1i) SSH transport NEVER calls timed_send_start; downgrades to JS timer >= 10ms & notifies caller.
  isSsh = true;
  const startCallsBeforeSsh = calls.filter((c) => c.cmd === "timed_send_start").length;
  const sshRes = ctrl.start({ slotId: 1, epoch: 1, payload: "ls", txMode: "text", lineEnding: "lf", intervalMs: 5 });
  assert.equal(sshRes.ok, true);
  assert.equal(sshRes.engine, "js");
  assert.equal(ctrl.state().intervalMs, 10);
  assert.deepEqual(sshFallbacks, [5]);
  assert.equal(calls.filter((c) => c.cmd === "timed_send_start").length, startCallsBeforeSsh);
  await jsTickFn();
  assert.equal(jsTicks, 1);
  ctrl.stop("done");

  // 1j) R3 (#374): Cross-slot in-flight start A + late rollback stop failure gates BOTH native B AND SSH JS B!
  {
    let resolveA = null;
    let failRollbackOnce = true;
    const nativeStarts = [];
    const nativeStops = [];
    let jsSends = 0;
    let jsTimersCreated = 0;
    let activeJsTick = null;
    let activeSlotIsSsh = false;

    const gateCtrl = createTransferLoopController({
      send: async () => { jsSends += 1; return true; },
      startNativeTimer: async (spec) => {
        nativeStarts.push(spec.slotId);
        if (spec.slotId === 1) {
          return await new Promise((r) => { resolveA = r; });
        }
        return { runId: `run-slot-${spec.slotId}`, connectionId: `conn-${spec.slotId}` };
      },
      stopNativeTimer: async (opts) => {
        nativeStops.push(opts);
        if (failRollbackOnce) {
          failRollbackOnce = false;
          throw new Error("late rollback stop failed");
        }
      },
      isNativeTimerAllowed: () => !activeSlotIsSsh,
      isSlotSendable: () => true,
      setTimer: (fn) => { jsTimersCreated += 1; activeJsTick = fn; return jsTimersCreated; },
      clearTimer: () => { activeJsTick = null; },
    });

    // Case A -> non-SSH native B: A in-flight -> switch to B -> A resolves late & rollback stop fails -> 0 starts for B!
    activeSlotIsSsh = false;
    gateCtrl.start({ slotId: 1, epoch: 1, payload: "A", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await Promise.resolve();
    gateCtrl.start({ slotId: 2, epoch: 1, payload: "B-native", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(nativeStarts, [1], "native B must wait behind in-flight start A");
    resolveA({ runId: "run-A-late", connectionId: "conn-1" });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(nativeStarts, [1], "native B must have 0 starts when A's late rollback stop fails");
    assert.equal(gateCtrl.hasStopFailure(), true);
    assert.equal(gateCtrl.isActive(), false);
    assert.equal(nativeStops.length, 1);
    assert.equal(nativeStops[0].runId, "run-A-late");

    // Retrying stop clears the gate -> native B can now start cleanly.
    const r1 = gateCtrl.retryStop();
    assert.equal(r1.ok, true);
    await r1.promise;
    assert.equal(gateCtrl.hasStopFailure(), false);
    gateCtrl.start({ slotId: 2, epoch: 1, payload: "B-native", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(nativeStarts, [1, 2]);
    gateCtrl.stop("done");
    await new Promise((r) => setTimeout(r, 10));

    // Case A -> SSH JS B: A in-flight -> switch to SSH B -> A resolves late & rollback stop fails -> 0 JS timers / 0 JS sends!
    failRollbackOnce = true;
    resolveA = null;
    nativeStarts.length = 0;
    jsSends = 0;
    jsTimersCreated = 0;
    activeSlotIsSsh = false;
    gateCtrl.start({ slotId: 1, epoch: 1, payload: "A2", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await Promise.resolve();
    activeSlotIsSsh = true;
    gateCtrl.start({ slotId: 3, epoch: 1, payload: "B-ssh", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(jsTimersCreated, 0, "SSH JS B must wait behind in-flight native start A");
    assert.equal(jsSends, 0);
    resolveA({ runId: "run-A2-late", connectionId: "conn-1" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(jsTimersCreated, 0, "SSH JS B must have 0 timers when A's late rollback stop fails");
    assert.equal(jsSends, 0, "SSH JS B must have 0 sends when A's late rollback stop fails");
    assert.equal(gateCtrl.hasStopFailure(), true);
    assert.equal(gateCtrl.isActive(), false);

    // Retrying stop clears the gate -> SSH JS B starts and sends cleanly!
    const r2 = gateCtrl.retryStop();
    assert.equal(r2.ok, true);
    await r2.promise;
    assert.equal(gateCtrl.hasStopFailure(), false);
    const sshAfterRetry = gateCtrl.start({ slotId: 3, epoch: 1, payload: "B-ssh", txMode: "text", lineEnding: "lf", intervalMs: 5 });
    assert.equal(sshAfterRetry.ok, true);
    assert.equal(jsTimersCreated, 1);
    await activeJsTick();
    assert.equal(jsSends, 1);
    gateCtrl.stop("done");
  }
}

// 2. Files TFTP write snapshot confirmation + serialized start/stop + cross-mode isolation (#354)
{
  const tftpCalls = [];
  const confirms = [];
  const warns = [];
  let form = { root: "D:\\tftp", port: 69, allowWrite: true };
  let confirmAnswer = true;
  let resolveStart = null;
  let holdStart = false;
  let failStart = false;

  const tftp = createTftpServerController({
    invoke: async (cmd, args) => {
      tftpCalls.push({ cmd, args });
      if (cmd === "tftp_server_start") {
        if (failStart) throw new Error("port 69 in use");
        if (holdStart) {
          await new Promise((r) => { resolveStart = r; });
        }
        return { port: args.port, root: args.root };
      }
      return { ok: true };
    },
    confirm: async (text) => {
      confirms.push(text);
      return confirmAnswer;
    },
    readSnapshot: () => ({ ...form }),
    onWarnSync: (show) => warns.push(show),
  });

  // 2a) Restored preference (allowWrite=true) MUST confirm with frozen root/port on start!
  confirmAnswer = false;
  const cancelled = await tftp.start();
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, "cancelled");
  assert.match(confirms[0], /D:\\tftp/);
  assert.match(confirms[0], /UDP 69/);
  assert.equal(tftpCalls.length, 0);

  // 2b) Confirming starts with frozen snapshot; changing root invalidates confirmation and requires re-confirm!
  confirmAnswer = true;
  const ok1 = await tftp.start();
  assert.equal(ok1.ok, true);
  assert.equal(tftp.isRunning(), true);
  assert.equal(tftpCalls.filter((c) => c.cmd === "tftp_server_start").length, 1);

  await tftp.stop();
  form.root = "D:\\tftp-new";
  tftp.invalidateConfirmation();
  const ok2 = await tftp.start();
  assert.equal(ok2.ok, true);
  assert.equal(confirms.length, 3, "changing TFTP root must force re-confirmation");
  assert.match(confirms[2], /D:\\tftp-new/);
  await tftp.stop();

  // 2c) Unchecking Allow writes while start is in-flight immediately stops the write-enabled server!
  form = { root: "D:\\tftp-race", port: 6969, allowWrite: true };
  tftp.invalidateConfirmation();
  holdStart = true;
  const startPromise = tftp.start();
  await new Promise((r) => setTimeout(r, 10));
  form.allowWrite = false; // user unchecks while start IPC is in-flight
  resolveStart();
  const raceRes = await startPromise;
  holdStart = false;
  assert.equal(raceRes.ok, false);
  assert.equal(raceRes.reason, "write-revoked-in-flight");
  assert.equal(tftp.isRunning(), false);
  assert.equal(tftpCalls.at(-1).cmd, "tftp_server_stop");

  // 2d) Start failure preserves false running state & warning visibility AND clears confirmedWriteKey so retry re-confirms!
  form = { root: "D:\\tftp-err", port: 69, allowWrite: true };
  tftp.invalidateConfirmation();
  failStart = true;
  const confirmsBeforeFail = confirms.length;
  const errRes = await tftp.start();
  failStart = false;
  assert.equal(errRes.ok, false);
  assert.equal(errRes.reason, "start-failed");
  assert.equal(tftp.isRunning(), false);
  assert.equal(warns.at(-1), true, "warning stays visible while checkbox remains checked");
  assert.equal(confirms.length, confirmsBeforeFail + 1);
  // Retrying same root+port after start failure MUST re-confirm!
  const retryOk = await tftp.start();
  assert.equal(retryOk.ok, true);
  assert.equal(confirms.length, confirmsBeforeFail + 2, "start failure must clear confirmedWriteKey");

  // 2e) R3 (#373): Manual stop clears confirmedWriteKey -> restarting SAME root & port MUST re-confirm!
  await tftp.stop();
  const confirmsBeforeSameRestart = confirms.length;
  const sameRestart = await tftp.start();
  assert.equal(sameRestart.ok, true);
  assert.equal(confirms.length, confirmsBeforeSameRestart + 1, "manual stop must clear confirmedWriteKey for same-root/port restart");
  await tftp.stop();

  // 2f) R3 (#373): Duplicate queued starts are rejected & invoke tftp_server_start only ONCE.
  {
    const startCountBefore = tftpCalls.filter((c) => c.cmd === "tftp_server_start").length;
    holdStart = true;
    const p1 = tftp.start();
    const p2 = tftp.start();
    await new Promise((r) => setTimeout(r, 10));
    resolveStart();
    const [r1, r2] = await Promise.all([p1, p2]);
    holdStart = false;
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, "already-running");
    const r3 = await tftp.start();
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, "already-running");
    assert.equal(tftpCalls.filter((c) => c.cmd === "tftp_server_start").length, startCountBefore + 1);
    await tftp.stop();
  }

  // 2g) R3 (#373): onPersist / onNotify throwing after tftp_server_start succeeds MUST NOT clear running state or disable stop!
  {
    const persistStates = [];
    const persistTftp = createTftpServerController({
      invoke: async (cmd, args) => (cmd === "tftp_server_start" ? { port: args.port, root: args.root } : { ok: true }),
      confirm: async () => true,
      readSnapshot: () => ({ root: "D:\\tftp-persist", port: 69, allowWrite: false }),
      onPersist: () => { throw new Error("QuotaExceededError"); },
      onNotify: () => { throw new Error("notify failed"); },
      onState: (txt, cls, runningFlag) => persistStates.push({ txt, cls, runningFlag }),
    });
    const started = await persistTftp.start();
    assert.equal(started.ok, true, "persist/notify error must not fail an already-started TFTP server");
    assert.equal(persistTftp.isRunning(), true);
    assert.equal(persistStates.at(-1).runningFlag, true, "Stop button must remain enabled after persist error");
    const stopped = await persistTftp.stop();
    assert.equal(stopped.ok, true);
    assert.equal(persistTftp.isRunning(), false);
  }

  // 2h) Cross-mode & connection generation guard: frozen bound target rejects draft drift, sync-clears on close, drops late close A!
  {
    const ctx = createFilesContextGuard();
    const t1 = ctx.nextListSeq();
    ctx.bindNetTarget(7, { proto: "ftp", host: "10.0.0.1", port: 21, user: "alice" });
    assert.equal(ctx.boundNetTarget().label, "FTP alice@10.0.0.1:21");
    assert.equal(ctx.matchesDraft({ netId: 7, proto: "ftp", host: "10.0.0.1", port: 21, user: "alice" }), true);
    // Editing draft host without reconnecting MUST fail matchesDraft while bound label stays real connected target!
    assert.equal(ctx.matchesDraft({ netId: 7, proto: "ftp", host: "10.0.0.2", port: 21, user: "alice" }), false);
    assert.equal(ctx.boundNetTarget().label, "FTP alice@10.0.0.1:21");

    const snap = ctx.capture({ mode: "ftp", netId: 7, dir: "/logs", targetLabel: ctx.boundNetTarget().label });
    assert.equal(ctx.isListCurrent(t1, "ftp", 7, "ftp", 7), true);
    assert.equal(ctx.matches(snap, { mode: "ftp", netId: 7 }), true);

    // Synchronous clear before delayed close(A) resolves; new connection B opens & lists; late close(A) MUST NOT clear B!
    let listView = ["a.bin"];
    let afterCloseCalls = 0;
    let resolveCloseA = null;
    const closePromise = ctx.closeSession({
      netId: 7,
      onSyncClear: () => { listView = []; },
      closeRemote: () => new Promise((r) => { resolveCloseA = r; }),
      onAfterClose: () => { afterCloseCalls += 1; listView = []; },
    });
    assert.deepEqual(listView, [], "closeSession must synchronously clear old listing before closeRemote resolves");
    assert.equal(ctx.boundNetTarget(), null);
    assert.equal(ctx.isListCurrent(t1, "ftps", 8, "ftp", 7), false);
    assert.equal(ctx.matches(snap, { mode: "ftp", netId: 7 }), false);

    // New connection B opens & loads its own listing while close(A) is still pending!
    ctx.invalidateConnection();
    ctx.bindNetTarget(8, { proto: "ftps", host: "10.0.0.9", port: 21, user: "bob" });
    listView = ["b-fresh.bin"];

    // Now delayed close(A) finally resolves -> MUST be dropped by generation without wiping B!
    resolveCloseA();
    const closeRes = await closePromise;
    assert.equal(closeRes.stale, true);
    assert.equal(afterCloseCalls, 0);
    assert.deepEqual(listView, ["b-fresh.bin"], "delayed close(A) callback must not wipe new connection B listing");
  }
}

// 3. Flash ROM (`resolveOccupiedSerialPorts` fail-closed + post-confirm re-check + `prepareRomFlash`)
{
  const occupied = extractOccupiedSerialPorts([
    { id: 1, connected: true, mode: "serial", label: "COM5 @ 115200 8N1" },
    { id: 2, connected: false, reconnecting: true, mode: "serial", label: "COM9 @ 921600 8N1" },
    { id: 3, connected: false, reconnecting: false, mode: "serial", label: "COM3 @ 115200 8N1" },
    { id: 4, connected: true, mode: "tcp_client", label: "TCP 192.168.1.10:6666" },
  ]);
  assert.deepEqual(occupied, ["COM5", "COM9"]);

  // 3a) Fail-closed when main_slots_list throws or returns non-array (NEVER silently returns []!).
  await assert.rejects(
    () => resolveOccupiedSerialPorts(async () => { throw new Error("slot query failed"); }),
    /slot query failed/,
  );
  await assert.rejects(
    () => resolveOccupiedSerialPorts(async () => null),
    /槽位列表异常/,
  );

  // 3b) Post-confirm re-check catches port becoming occupied DURING confirm dialog -> 0 flash_run calls!
  let queryCount = 0;
  let flashRuns = 0;
  await assert.rejects(
    () => executeRomFlashAction({
      opts: { tool: "stm32uart", action: "flash", port: "COM7", baud: 115200, file: "app.bin", addr: "0x08000000", resetAfter: false },
      exe: "",
      invoke: async (cmd) => {
        if (cmd === "main_slots_list") {
          queryCount += 1;
          return queryCount === 1
            ? [] // free before confirm
            : [{ id: 1, connected: true, mode: "serial", label: "COM7 @ 115200 8N1" }]; // occupied during confirm!
        }
        return null;
      },
      confirm: async () => true,
      runFlash: async () => { flashRuns += 1; },
    }),
    /COM7/,
  );
  assert.equal(queryCount, 2, "must re-check occupied serial ports after confirmation");
  assert.equal(flashRuns, 0, "must never call flash_run if port became occupied during confirmation");

  const espPy = prepareRomFlash(
    { tool: "esprom", action: "flash", port: "COM7", baud: 460800, file: "merged.bin", addr: "0x0" },
    { exe: "", esptoolAvailable: false, occupiedPorts: occupied },
  );
  assert.equal(espPy.exe, "python");
  assert.deepEqual(espPy.args.slice(0, 2), ["-m", "esptool"]);
  assert.ok(romBootGuide("stm32dfu", false).includes("BOOT0"));
}

// 4. Runtime Graph #323: switching language during same-target re-analysis never clobbers Analyzing with Ready
{
  assert.equal(
    canRestoreRuntimeReadyState({
      hasData: true,
      displayedCacheKey: "D:/fw/a.elf",
      currentCacheKey: "D:/fw/a.elf",
      lastReadySecs: "1.8",
      running: true,
      stateKind: "analyzing",
    }),
    false,
  );
  assert.equal(
    canRestoreRuntimeReadyState({
      hasData: true,
      displayedCacheKey: "D:/fw/a.elf",
      currentCacheKey: "D:/fw/a.elf",
      lastReadySecs: "1.8",
      running: false,
      stateKind: "ready",
    }),
    true,
  );
}

// 5. ADB C1 wiring (`createAdbReady` + `assertAdbResult`)
{
  let initCalls = 0;
  let shouldSucceed = false;
  const ensure = createAdbReady(async () => { initCalls += 1; return shouldSucceed; }, async () => true);
  assert.equal(await ensure(), false);
  shouldSucceed = true;
  assert.equal(await ensure(), true);
  ensure.invalidate();
  assert.equal(await ensure(), true);
  assert.equal(initCalls, 3);
  assert.throws(() => assertAdbResult({ code: 1, stderr: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]" }));
}

// 6. Agent Workbench tab state: background markOpen does NOT pollute visited back-stack (#355)
{
  const wb = createWorkbenchTabState("skills");
  assert.equal(wb.close("skills").closed, false, "pinned overview tab must never close");

  wb.open("terminal");
  // Background agent activity marks git open without selecting it -> MUST NOT enter back-stack!
  wb.markOpen("git");
  assert.equal(wb.isOpen("git"), true);
  assert.deepEqual(wb.close("terminal"), { closed: true, active: "skills" }, "closing terminal must return to visited skills, not unvisited background git");

  wb.open("preview");
  wb.open("git");
  assert.deepEqual(wb.close("git"), { closed: true, active: "preview" });
  assert.deepEqual(wb.close("preview"), { closed: true, active: "skills" });
}

// 7. Source & markup wiring checks (Wave 2 R2/R3 contracts; Files page lazy-loaded via src/files-page.js in Wave 3)
{
  const [mainSrc, actionRegSrc, filesPageSrc, html, css, talkCss, searchCss, inspectorSrc] = await Promise.all([
    read("src/main.js"),
    read("src/action-registry.js"),
    read("src/files-page.js"),
    read("index.html"),
    read("src/styles/legacy-pages.css"),
    read("src/agent-talk.css"),
    read("src/search-window.css"),
    read("src/agent-inspector.js"),
  ]);

  assert.match(mainSrc, /ctrl\.beginPending\([\s\S]{0,240}ctrl\.onAuthReady\(sid,\s*openedEpoch\)/);
  assert.match(mainSrc, /listen\("timed-send-state"/);
  assert.equal(/\$\("adb-run"\)\.onclick\s*=/.test(mainSrc), false);
  assert.match(mainSrc, /const targetSerial = adbSerial\(\);[\s\S]{0,360}await dlgSave[\s\S]{0,300}adbSerial\(\) !== targetSerial/);
  assert.match(mainSrc, /assertAdbResult\(await invoke\("adb_push"/);
  assert.match(mainSrc, /assertAdbResult\(await invoke\("adb_pull"/);
  assert.match(mainSrc, /assertAdbResult\(await invoke\("adb_install"/);
  assert.match(mainSrc, /ensureAdb\.invalidate\(\)/);
  assert.match(html, /data-tab="debug"[\s\S]{0,160}>GDB 调试</);
  assert.match(actionRegSrc, /\["debug",\s*"GDB 调试"/);
  assert.match(html, /<div id="fl-items"[^>]*role="listbox"/);
  assert.match(filesPageSrc, /aria-activedescendant/);
  assert.match(filesPageSrc, /scrollIntoView\(\{\s*block:\s*"nearest"\s*\}\)/);
  assert.match(filesPageSrc, /export const FL_NO_KEY = "kdock_fl_no"/);
  assert.match(html, /data-en="Optional · ~500 MB">按需可选 · 约 500 MB</);
  assert.match(mainSrc, /originSid && \(agMeta\?\.id \|\| ""\) !== originSid/);
  assert.match(inspectorSrc, /if \(origin && sid && origin !== sid\)/);
  // Visual pixel alignment checks (#361)
  assert.match(searchCss, /\.search-copy b\s*\{\s*font-size:\s*12\.5px;\s*line-height:\s*1\.35;/);
  assert.match(css, /\.agmorepop \.row \.nm\s*\{\s*font-size:\s*12\.5px;\s*line-height:\s*1\.35;/);
  assert.match(css, /\.adblogpage > \.trow > #adb-cmd\s*\{\s*height:\s*28px;\s*min-height:\s*28px;/);
  assert.match(talkCss, /\.talk-ctxmenu-item\s*\{[^}]*font-size:\s*12\.5px;/);
  // R3 (#373/#374) wiring checks
  assert.match(filesPageSrc, /flCtxGuard\.bindNetTarget\(newId,\s*openTarget\)/);
  assert.match(filesPageSrc, /flCtxGuard\.closeSession\(/);
  assert.match(filesPageSrc, /!bound \|\| bound\.netId !== flNetId \|\| !flCtxGuard\.matchesDraft\(flReadNetDraft\(\)\)/);
  assert.match(mainSrc, /paintLoopBar\(xferLoopCtrl \? xferLoopCtrl\.state\(\) : \{ active: false, dirty: false \}\)/);
}

console.log(JSON.stringify({ ok: true, suite: "v2-wave2-r3" }));
