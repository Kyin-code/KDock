import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { extractCleanupBinding } = await import("../src/upgrade-cleanup.js");
const { executeMainUpgrade, resolveUpgradeSlotBinding: sharedResolveSlotBinding } = await import("../src/upgrade-binding.js");
const { resolveUpgradeSlotBinding } = await import("../src/flash-page.js");
const { createAdbMirrorCoordinator } = await import("../src/adb-mirror-guard.js");
const {
  buildRuntimeTargetSnapshot,
  canRestoreRuntimeReadyState,
  createRuntimeRunGuard,
  normalizeRuntimeScope,
  shouldClearRuntimeGraphOnFailure,
} = await import("../src/runtime-graph.js");
const { buildMemberMenuItems } = await import("../src/agent-talk-menu.js");
const { sortTalkLeases } = await import("../src/agent-talk-coordination.js");
const {
  buildAuthorizationGrantRequest,
  formatAuthClock,
  formatAuthExpiry,
  formatAuthRemaining,
  isAbsoluteWorktreeRoot,
  normalizeWorktreeRootInput,
  normalizeWorktreeRootKey,
  selectBatchAuthorizationTargets,
  sortTalkAuthorizations,
  validateAuthorizationPaths,
} = await import("../src/agent-talk-auth.js");
const { extractTransferFiles } = await import("../src/agent-talk-resources.js");

let suites = 0;

// 1. Upgrade / Flash UDP (slotId, connectionId), shared slot binding, delayed first-query snapshot freeze & cleanup round-trip.
{
  assert.equal(resolveUpgradeSlotBinding, sharedResolveSlotBinding, "main.js and flash-page.js must share a single resolveUpgradeSlotBinding");
  assert.deepEqual(extractCleanupBinding({ current_file: "a.fw" }), {
    paired: false, invalid: false, slotId: null, connectionId: null, args: {},
  });
  assert.deepEqual(extractCleanupBinding({ slotId: 2, connectionId: "conn-2-abc" }), {
    paired: true, invalid: false, slotId: 2, connectionId: "conn-2-abc",
    args: { slotId: 2, connectionId: "conn-2-abc" },
  });
  assert.deepEqual(extractCleanupBinding({ slot_id: 3, connection_id: "conn-3-xyz" }), {
    paired: true, invalid: false, slotId: 3, connectionId: "conn-3-xyz",
    args: { slotId: 3, connectionId: "conn-3-xyz" },
  });
  // Half-paired bindings must be rejected so we never send a partial pair to Rust.
  assert.equal(extractCleanupBinding({ slotId: 2 }).invalid, true);
  assert.equal(extractCleanupBinding({ connectionId: "conn-only" }).invalid, true);
  assert.equal(extractCleanupBinding({ slotId: 0, connectionId: "bad-slot" }).invalid, true);

  const mockInvoke = async () => [
    { id: 1, connected: false, reconnecting: false, connectionId: null, label: "COM1" },
    { id: 2, connected: true, reconnecting: false, connectionId: "c-2", label: "UDP 192.168.1.9:6666" },
    { id: 3, connected: true, reconnecting: true, connectionId: "c-3", label: "COM3" },
  ];
  assert.equal(await resolveUpgradeSlotBinding(mockInvoke, 1), null);
  assert.equal(await resolveUpgradeSlotBinding(mockInvoke, 3), null);
  assert.deepEqual(await resolveUpgradeSlotBinding(mockInvoke, 2), {
    slotId: 2, connectionId: "c-2", label: "UDP 192.168.1.9:6666",
  });

  // Delayed first main_slots_list query: even if UI dropdown mutates mid-flight, confirm & start_upgrade use the same frozen snapshot.
  {
    const uiDropdown = { url: "https://fw.example/v1.fw", label: "v1.0.0 (board-a)" };
    const frozenSnapshot = { source: "server", url: uiDropdown.url, fwLabel: uiDropdown.label, local: null };
    let resolveFirstSlots = null;
    let slotListCalls = 0;
    const confirmTexts = [];
    const startCalls = [];
    const invokeDelayed = async (cmd, args) => {
      if (cmd === "main_slots_list") {
        slotListCalls += 1;
        if (slotListCalls === 1) {
          return new Promise((resolve) => { resolveFirstSlots = resolve; });
        }
        return [{ id: 2, connected: true, reconnecting: false, connectionId: "c-2", label: "COM9" }];
      }
      if (cmd === "start_upgrade") {
        startCalls.push(args);
        return null;
      }
      return null;
    };
    const pending = executeMainUpgrade({
      snapshot: frozenSnapshot,
      targetSlotId: 2,
      invoke: invokeDelayed,
      confirm: async (msg) => { confirmTexts.push(msg); return true; },
    });
    // Mutate dropdown BEFORE the first main_slots_list resolves.
    uiDropdown.url = "https://fw.example/v2.fw";
    uiDropdown.label = "v2.0.0 (board-b)";
    resolveFirstSlots([{ id: 2, connected: true, reconnecting: false, connectionId: "c-2", label: "COM9" }]);
    const res = await pending;
    assert.equal(res.ok, true);
    assert.equal(confirmTexts.length, 1);
    assert.match(confirmTexts[0], /v1\.0\.0 \(board-a\)/);
    assert.doesNotMatch(confirmTexts[0], /v2\.0\.0/);
    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].url, "https://fw.example/v1.fw");
    assert.equal(startCalls[0].slotId, 2);
    assert.equal(startCalls[0].connectionId, "c-2");
  }

  // Connection change between confirm and start_upgrade MUST abort with 0 start_upgrade calls.
  {
    let calls = 0;
    const startCalls = [];
    const res = await executeMainUpgrade({
      snapshot: { source: "server", url: "https://fw.example/v1.fw", fwLabel: "v1.0.0", local: null },
      targetSlotId: 2,
      invoke: async (cmd, args) => {
        if (cmd === "main_slots_list") {
          calls += 1;
          return [{ id: 2, connected: true, reconnecting: false, connectionId: calls === 1 ? "c-old" : "c-new", label: "COM9" }];
        }
        if (cmd === "start_upgrade") startCalls.push(args);
        return null;
      },
      confirm: async () => true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "connection-changed");
    assert.equal(startCalls.length, 0);
  }

  const mainSrc = fs.readFileSync(path.join(ROOT, "src", "main.js"), "utf8");
  assert.doesNotMatch(mainSrc, /async function readUpgradeSlotBinding/, "main.js must reuse shared resolveUpgradeSlotBinding");
  assert.match(mainSrc, /const frozenLabel = frozenLocal[\s\S]*?await executeMainUpgrade\(/);
  const upgBindingSrc = fs.readFileSync(path.join(ROOT, "src", "upgrade-binding.js"), "utf8");
  assert.match(upgBindingSrc, /invoke\("start_upgrade",\s*\{[\s\S]*?slotId:\s*binding\.slotId,[\s\S]*?connectionId:\s*binding\.connectionId,/);
  const flashSrc = fs.readFileSync(path.join(ROOT, "src", "flash-page.js"), "utf8");
  assert.match(flashSrc, /invoke\("start_upgrade",\s*\{[\s\S]*?slotId:\s*udpAttempt\.slotId,[\s\S]*?connectionId:\s*udpAttempt\.connectionId,/);
  suites += 1;
}

// 2. Handoff 04 wiring contracts & ADB mirror generation/device-refresh isolation + SSH non-pollution.
{
  const mainSrc = fs.readFileSync(path.join(ROOT, "src", "main.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  // Batch wired with getBatchTarget (real epoch + selectionEpoch).
  assert.match(mainSrc, /module\.initBatch\(\{\s*pushTx:\s*pushEntry,\s*getBatchTarget\s*\}\)/);
  assert.match(mainSrc, /function getBatchTarget\(slotId\)[\s\S]*?epoch:\s*asciiRawQueue\.generation\(sid\),[\s\S]*?selectionEpoch:\s*xferSelectionEpoch/);
  // Sequencer wired with confirmSeqClear & seqStartIssue.
  assert.match(mainSrc, /sqRunnerMod\.confirmSeqClear\(graph,\s*agConfirm,\s*LANG === "en"\)/);
  assert.match(mainSrc, /graph = structuredClone\(temporary \? opts\.graph : sqGraph\)[\s\S]*?sqRunnerMod\.seqStartIssue\(graph,\s*LANG === "en"\)/);
  assert.doesNotMatch(mainSrc.slice(mainSrc.indexOf("async flow_run("), mainSrc.indexOf("async flow_status(")), /sqGraph\s*=/);
  // ADB wired with bindAdbControls & createAdbMirrorCoordinator, leaves tab / refresh invalidates gen & clears view.
  assert.match(mainSrc, /import\s*\{\s*bindAdbControls,\s*showAdbPage\s*\}\s*from\s*"\.\/adb-pages\.js"/);
  assert.match(mainSrc, /adbControls\s*=\s*bindAdbControls\(/);
  assert.match(mainSrc, /adbControls\.mirror\.begin\(\)/);
  assert.match(mainSrc, /adbControls\.mirror\.activate\(ticket,\s*sid\)/);
  assert.match(mainSrc, /prevTab === "adb" && tab !== "adb"[\s\S]*?adbMirrorCtrl\.onLeaveTab\(\)/);
  assert.match(mainSrc, /adbMirrorCtrl\.onDevicesUpdated\(true,\s*adbDevs\)/);
  assert.doesNotMatch(mainSrc, /\$\("adb-shot-save"\)\.onclick\s*=/);
  assert.doesNotMatch(mainSrc, /\$\("adb-pkg-rm"\)\.onclick\s*=/);
  assert.doesNotMatch(mainSrc, /view\.addEventListener\("mousedown",\s*\(e\)\s*=>\s*\{\s*if \(!adbMirroring/);
  // SSH (#8 / #280 / #286): no data-hist on ssh-host/ssh-user in index.html, skipped in bindDevHistory, fail-closed get_stats.
  assert.doesNotMatch(indexHtml, /id="ssh-host"[^>]*data-hist=/);
  assert.doesNotMatch(indexHtml, /id="ssh-user"[^>]*data-hist=/);
  const devHistDecl = mainSrc.match(/const DEV_HIST_IDS = \[[\s\S]*?\];/)?.[0] || "";
  assert.doesNotMatch(devHistDecl, /"ssh-host"|"ssh-user"/);
  assert.match(mainSrc, /SSH_HIST_IDS\.includes\(id\)/);
  assert.match(mainSrc, /get_stats[\s\S]*?catch\s*\(_\)\s*\{\s*return false;\s*\}/);
  assert.match(mainSrc, /ctrl\.beginPending\(\{[\s\S]*?slotId:\s*sid,[\s\S]*?epoch:\s*openedEpoch,[\s\S]*?remember:\s*rememberSsh/);
  assert.match(mainSrc, /sshHistoryApi\?\.onDisconnect\(sid,\s*reason\)/);

  // ADB Mirror Coordinator behavioral test A: delayed initial stop invalidated by leaving ADB tab -> 0 adb_mirror_start calls & view cleared.
  {
    let onTab = true;
    let selected = "dev-A";
    let devs = [{ serial: "dev-A", state: "device" }];
    let resolveStop = null;
    let stopCalls = 0;
    let startCalls = 0;
    let clearCount = 0;
    const ctrl = createAdbMirrorCoordinator({
      getSelectedSerial: () => selected,
      isOnAdbTab: () => onTab,
      isDeviceReady: (s) => devs.some((d) => d.serial === s && d.state === "device"),
      clearView: () => { clearCount += 1; },
      startBackend: async () => { startCalls += 1; return 77; },
      stopBackend: () => {
        stopCalls += 1;
        if (stopCalls === 1) return new Promise((resolve) => { resolveStop = resolve; });
        return Promise.resolve();
      },
    });
    const startPromise = ctrl.start();
    assert.equal(ctrl.state().starting, true);
    onTab = false;
    assert.equal(ctrl.onLeaveTab(), true);
    assert.ok(clearCount >= 1, "leaving tab during delayed stop must clear stale frame");
    resolveStop();
    const ok = await startPromise;
    assert.equal(ok, false);
    assert.equal(startCalls, 0, "delayed stop invalidated by leaving tab must never invoke adb_mirror_start");
    assert.equal(ctrl.isMirroring(), false);
    assert.equal(ctrl.getSession(), 0);
  }

  // ADB Mirror Coordinator behavioral test B: adbRefreshDevices removes active device A (implicit switch to B) -> stops mirror & clears old frame.
  {
    let selected = "dev-A";
    let devs = [{ serial: "dev-A", state: "device" }, { serial: "dev-B", state: "device" }];
    let stopCalls = 0;
    let clearCount = 0;
    let resetCount = 0;
    let mounted = false;
    const ctrl = createAdbMirrorCoordinator({
      getSelectedSerial: () => selected,
      isOnAdbTab: () => true,
      isDeviceReady: (s) => devs.some((d) => d.serial === s && d.state === "device"),
      mountImage: () => { mounted = true; },
      resetControl: () => { resetCount += 1; },
      clearView: () => { clearCount += 1; mounted = false; },
      startBackend: async () => 55,
      stopBackend: async () => { stopCalls += 1; },
    });
    assert.equal(await ctrl.start(), true);
    assert.equal(ctrl.isMirroring(), true);
    assert.equal(ctrl.getSession(), 55);
    assert.equal(mounted, true);

    // Refresh removes dev-A; <select> implicitly switches to dev-B without firing change event.
    devs = [{ serial: "dev-B", state: "device" }];
    selected = "dev-B";
    const beforeStops = stopCalls;
    const beforeClears = clearCount;
    const beforeResets = resetCount;
    assert.equal(ctrl.onDevicesUpdated(true, devs), true);
    assert.equal(ctrl.isMirroring(), false);
    assert.equal(ctrl.getSession(), 0);
    assert.equal(mounted, false);
    assert.equal(stopCalls, beforeStops + 1);
    assert.equal(clearCount, beforeClears + 1);
    assert.equal(resetCount, beforeResets + 1);

    // Also test device losing authorization while remaining selected.
    assert.equal(await ctrl.start(), true);
    assert.equal(ctrl.isMirroring(), true);
    devs = [{ serial: "dev-B", state: "unauthorized" }];
    assert.equal(ctrl.onDevicesUpdated(true, devs), true);
    assert.equal(ctrl.isMirroring(), false);
    assert.equal(ctrl.getSession(), 0);
  }

  // ADB Mirror Coordinator behavioral test C (R3): hung startBackend(A) -> revoke -> start B -> A resolves late.
  // B must drain A serially, start cleanly, keep running, and A must NEVER call stopBackend after B starts!
  // Also verifies onBackendStopped clears frame on matching session.
  {
    let selected = "dev-A";
    const devs = [{ serial: "dev-A", state: "device" }, { serial: "dev-B", state: "device" }];
    let resolveStartA = null;
    const events = [];
    let clearCount = 0;
    let mounted = false;
    const ctrl = createAdbMirrorCoordinator({
      getSelectedSerial: () => selected,
      isOnAdbTab: () => true,
      isDeviceReady: (s) => devs.some((d) => d.serial === s && d.state === "device"),
      mountImage: () => { mounted = true; },
      clearView: () => { clearCount += 1; mounted = false; },
      startBackend: (serial) => {
        events.push(`start:${serial}`);
        if (serial === "dev-A") {
          return new Promise((resolve) => { resolveStartA = resolve; });
        }
        return Promise.resolve(88);
      },
      stopBackend: async () => {
        events.push("stop");
      },
    });
    const pA = ctrl.start();
    // Wait until startBackend("dev-A") is actively pending.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(typeof resolveStartA, "function");
    // Revoke A and switch to B, then start B while A's startBackend is still hung.
    selected = "dev-B";
    ctrl.onDeviceSelectChange();
    const pB = ctrl.start();
    await new Promise((r) => setTimeout(r, 10));
    // B must NOT invoke startBackend("dev-B") before A's pending start settles.
    assert.equal(events.includes("start:dev-B"), false);
    // Now A's hung startBackend resolves late with session 77.
    resolveStartA(77);
    const [okA, okB] = await Promise.all([pA, pB]);
    assert.equal(okA, false);
    assert.equal(okB, true);
    assert.equal(ctrl.isMirroring(), true);
    assert.equal(ctrl.getSession(), 88);
    assert.equal(ctrl.state().activeSerial, "dev-B");
    assert.equal(mounted, true);
    // Zero stopBackend calls may occur AFTER start:dev-B!
    const bStartIdx = events.indexOf("start:dev-B");
    assert.ok(bStartIdx >= 0);
    assert.deepEqual(events.slice(bStartIdx), ["start:dev-B"], "late A must never invoke adb_mirror_stop after B starts");

    // Backend stopped event matching active session 88 must clear stale frame too.
    const clearsBefore = clearCount;
    assert.equal(ctrl.onBackendStopped(999), false);
    assert.equal(clearCount, clearsBefore);
    assert.equal(ctrl.onBackendStopped(88), true);
    assert.equal(ctrl.isMirroring(), false);
    assert.equal(ctrl.getSession(), 0);
    assert.equal(mounted, false);
    assert.equal(clearCount, clearsBefore + 1);
  }

  // ADB Mirror Coordinator behavioral test D (R4): consecutive inFlightStop resolving out of order
  // (stop #2 finishes BEFORE slow stop #1) MUST keep draining until slow stop #1 also settles before start(B).
  {
    let selected = "dev-B";
    const devs = [{ serial: "dev-B", state: "device" }];
    const stopResolvers = [];
    const events = [];
    const ctrl = createAdbMirrorCoordinator({
      getSelectedSerial: () => selected,
      isOnAdbTab: () => true,
      isDeviceReady: (s) => devs.some((d) => d.serial === s && d.state === "device"),
      startBackend: async (serial) => {
        events.push(`start:${serial}`);
        return 99;
      },
      stopBackend: () => {
        const idx = stopResolvers.length + 1;
        events.push(`stop-begin:${idx}`);
        if (idx <= 2) {
          return new Promise((resolve) => {
            stopResolvers.push(() => { events.push(`stop-end:${idx}`); resolve(); });
          });
        }
        events.push(`stop-end:${idx}`);
        return Promise.resolve();
      },
    });
    const s1 = ctrl.stop(true);
    const s2 = ctrl.stop(true);
    const pB = ctrl.start();
    // Resolve stop #2 BEFORE slow stop #1 (out-of-order completion).
    stopResolvers[1]();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.includes("start:dev-B"), false, "start(B) must wait for slow stop #1 even after fast stop #2 resolved");
    // Now resolve slow stop #1 -> start(B) drains cleanly and succeeds.
    stopResolvers[0]();
    const [okB] = await Promise.all([pB, s1, s2]);
    assert.equal(okB, true);
    assert.equal(ctrl.isMirroring(), true);
    assert.equal(ctrl.getSession(), 99);
    assert.ok(events.indexOf("stop-end:1") < events.indexOf("start:dev-B"));
    assert.ok(events.indexOf("stop-end:2") < events.indexOf("start:dev-B"));
  }
  suites += 1;
}

// 3. Runtime Graph #250 (normalized scope guard) & #254 (stale graph analyzing scrim preserved across file picks).
{
  assert.equal(normalizeRuntimeScope("chain"), "all");
  assert.equal(normalizeRuntimeScope("all"), "all");
  assert.equal(normalizeRuntimeScope("runtime"), "runtime");
  assert.equal(normalizeRuntimeScope(""), "all");

  const snap = buildRuntimeTargetSnapshot({ root: "C:\\Demo", file: "C:\\Demo\\app.elf", scope: "runtime" });
  const guard = createRuntimeRunGuard();
  const run = guard.tryBeginStart(snap);
  assert.equal(guard.canApplyResult(run.runId, snap.cacheKey, "runtime"), true);
  assert.equal(guard.canApplyResult(run.runId, snap.cacheKey, "all"), false);
  assert.equal(guard.canApplyResult(run.runId, snap.cacheKey, "chain"), false);
  guard.finishRun(run.runId);

  const rtSrc = fs.readFileSync(path.join(ROOT, "src", "runtime-graph.js"), "utf8");
  assert.match(rtSrc, /async function rtPickFile\(\)[\s\S]*?rtInvalidateCacheOnly\(\);[\s\S]*?await rtAnalyze\(\);/);
  assert.match(rtSrc, /function rtSyncAnalyzingScrim\(running, snap\)[\s\S]*?cv\.classList\.toggle\("is-analyzing", active\)/);
  assert.match(rtSrc, /function rtResetGraphViewState\(\)[\s\S]*?rtLevelGuides = \[\];/);
  assert.match(rtSrc, /function rtClearStaticLangAttrs\(el\)[\s\S]*?delete el\.dataset\.en;/);
  assert.match(rtSrc, /window\.kdockOnLang\(\(\) => \{\s*rtSetFileName\(\);[\s\S]*?if \(canRestoreRuntimeReadyState\(\{/);
  const cssSrc = fs.readFileSync(path.join(ROOT, "src", "styles", "legacy-pages.css"), "utf8");
  assert.match(cssSrc, /\.rtwork \.rtcanvas\.is-analyzing #rt-nodes/);
  assert.match(cssSrc, /\.rt-analyzing-scrim\s*\{/);

  // R3 behavioral test: A succeeds -> pick B -> B stops/fails -> clear stale A graph -> language switch NEVER restores A's ready state.
  {
    const keyA = buildRuntimeTargetSnapshot({ root: "C:\\Demo", file: "C:\\Demo\\a.elf", scope: "all" }).cacheKey;
    const keyB = buildRuntimeTargetSnapshot({ root: "C:\\Demo", file: "C:\\Demo\\b.elf", scope: "all" }).cacheKey;
    // Step 1: A succeeded -> language switch may restore Ready state for A.
    assert.equal(canRestoreRuntimeReadyState({ hasData: true, displayedCacheKey: keyA, currentCacheKey: keyA, lastReadySecs: "1.4" }), true);
    // Step 2: Pick B -> current key differs from displayed A -> language switch MUST NOT restore A's Ready state even if lastReadySecs wasn't cleared yet.
    assert.equal(canRestoreRuntimeReadyState({ hasData: true, displayedCacheKey: keyA, currentCacheKey: keyB, lastReadySecs: "1.4" }), false);
    // Step 3: B stops or fails -> displayedCacheKey(A) !== targetCacheKey(B) -> MUST clear old A graph (same target A failure keeps A).
    assert.equal(shouldClearRuntimeGraphOnFailure({ displayedCacheKey: keyA, targetCacheKey: keyB }), true);
    assert.equal(shouldClearRuntimeGraphOnFailure({ displayedCacheKey: keyA, targetCacheKey: keyA }), false);
    // Step 4: After clearing old A graph on B stop/fail, language switch stays non-ready.
    assert.equal(canRestoreRuntimeReadyState({ hasData: false, displayedCacheKey: "", currentCacheKey: keyB, lastReadySecs: "" }), false);
  }
  suites += 1;
}

// 4. Agent Talk (#14): unified Top-Layer context menu item builder across roles & host permissions.
{
  const agent = { id: 2, name: "前端开发猫猫", kind: "agent" };
  const hostItems = buildMemberMenuItems({
    member: agent,
    present: true,
    isHostView: true,
    inScope: true,
    canGroup: true,
    canGrant: true,
    canRevoke: true,
    canRename: true,
    canRemove: true,
  });
  const ids = hostItems.filter((i) => !i.separator).map((i) => i.id);
  assert.deepEqual(ids, ["mention", "group", "inspect", "copyName", "copyTitle", "grant", "grantBatch", "revoke", "rename", "remove"]);

  // Departed member only exposes copy actions (never stale mention/grant/remove).
  const departedItems = buildMemberMenuItems({ member: agent, present: false, isHostView: true });
  assert.deepEqual(departedItems.map((i) => i.id), ["copyName", "copyTitle"]);

  // Out-of-group member keeps @ mention disabled.
  const outGroup = buildMemberMenuItems({ member: agent, present: true, inScope: false });
  assert.equal(outGroup.find((i) => i.id === "mention")?.disabled, true);

  // Host self has no @ mention, no grant, no remove.
  const hostSelf = buildMemberMenuItems({ member: { id: 1, name: "Kyin", kind: "host" }, present: true, isHostView: true });
  assert.deepEqual(hostSelf.map((i) => i.id), ["inspect", "copyName"]);
  suites += 1;
}

// 5. Agent Talk (#15): top-of-rail invite placement, stable sorting of leases & authorizations, min-height slots.
{
  const sortedLeases = sortTalkLeases([
    { path: "src/z.js", owner: 3, reserved: false },
    { path: "src/a.js", owner: 9, otherRoom: true, reserved: true },
    { path: "src/b.js", owner: 2, reserved: false },
    { path: "src/a.js", owner: 2, reserved: true },
  ], [{ id: 2, name: "Alpha" }, { id: 3, name: "Beta" }]);
  assert.deepEqual(
    sortedLeases.map((l) => `${l.otherRoom ? "other" : l.owner}:${l.reserved ? "R" : "T"}:${l.path}`),
    ["2:R:src/a.js", "2:T:src/b.js", "3:T:src/z.js", "other:R:src/a.js"],
  );

  const sortedAuth = sortTalkAuthorizations([
    { inviteId: "inv-2", name: "BetaInvite", version: 0 },
    { memberId: 5, name: "Peer5", version: 1 },
    { inviteId: "inv-1", name: "AlphaInvite", version: 0 },
    { memberId: 2, name: "Peer2", version: 2 },
  ]);
  assert.deepEqual(
    sortedAuth.map((r) => r.memberId ?? r.inviteId),
    [2, 5, "inv-1", "inv-2"],
  );

  const talkSrc = fs.readFileSync(path.join(ROOT, "src", "agent-talk.js"), "utf8");
  const inviteDlgIdx = talkSrc.indexOf('<dialog id="talk-invite-dialog"');
  const directIdx = talkSrc.indexOf('id="talk-direct"', inviteDlgIdx);
  const sideIdx = talkSrc.indexOf('<aside id="talk-side">');
  const listIdx = talkSrc.indexOf('id="talk-list"', sideIdx);
  const authIdx = talkSrc.indexOf('id="talk-auth-section"', sideIdx);
  const scopeIdx = talkSrc.indexOf('id="talk-scopes"', sideIdx);
  assert.ok(inviteDlgIdx > 0 && directIdx > inviteDlgIdx && directIdx < sideIdx, "V5 REQ-06: #talk-direct must live inside #talk-invite-dialog outside #talk-side");
  assert.ok(sideIdx > 0 && listIdx > sideIdx && authIdx > listIdx && scopeIdx > authIdx, "#talk-auth-section must be clearly separated from #talk-scopes");
  assert.match(talkSrc, /class="talk-locks-slot"[\s\S]*?id="talk-locks-empty"/);
  assert.match(talkSrc, /class="talk-auth-slot"[\s\S]*?id="talk-auth-empty"/);
  suites += 1;
}

// 6. Agent Talk (#16): drag/drop & Ctrl+V clipboard image file extraction (files + unnamed items).
{
  const fakeImg = { name: "", type: "image/png", size: 2048 };
  const fromItems = extractTransferFiles({
    files: [],
    items: [{ kind: "file", getAsFile: () => fakeImg }],
  }, () => new Date(2026, 0, 1, 9, 5, 3));
  assert.equal(fromItems.length, 1);
  assert.equal(fromItems[0].name, "screenshot-090503.png");

  const named = extractTransferFiles({
    files: [{ name: "report.pdf", type: "application/pdf", size: 4096 }],
  });
  assert.equal(named.length, 1);
  assert.equal(named[0].name, "report.pdf");
  suites += 1;
}

// 7. Agent Talk (#17 + Backend Phase 3): batch target safety, Windows verbatim/UNC paths, expiry display, invite templates.
{
  // Batch authorization target selection: offline or departed target MUST abort, NEVER widen to all eligible.
  const authRows = [
    { memberId: 2, name: "OfflinePeer", online: false, taskOnly: false, version: 1 },
    { memberId: 3, name: "OnlinePeerA", online: true, taskOnly: false, version: 1 },
    { memberId: 4, name: "OnlinePeerB", online: true, taskOnly: false, version: 1 },
  ];
  const offlinePick = selectBatchAuthorizationTargets(authRows, { preselectMemberId: 2, checkedKeys: [] });
  assert.deepEqual(offlinePick, { ok: false, targets: [], error: "targetUnavailable" });
  const departedPick = selectBatchAuthorizationTargets(authRows, { preselectMemberId: 99, checkedKeys: [] });
  assert.deepEqual(departedPick, { ok: false, targets: [], error: "targetUnavailable" });
  const onlinePick = selectBatchAuthorizationTargets(authRows, { preselectMemberId: 3, checkedKeys: ["m:4"] });
  assert.equal(onlinePick.ok, true);
  assert.deepEqual(onlinePick.targets.map((r) => r.memberId), [3, 4]);

  // Windows canonicalize (\\?\D:\..., \\?\UNC\...), UNC, drive, and POSIX paths + unified separators.
  assert.equal(isAbsoluteWorktreeRoot("\\\\?\\D:\\KDock\\.worktrees\\frontend-ui"), true);
  assert.equal(isAbsoluteWorktreeRoot("\\\\?\\UNC\\files\\share\\repo"), true);
  assert.equal(isAbsoluteWorktreeRoot("\\\\files\\share\\repo"), true);
  assert.equal(isAbsoluteWorktreeRoot("//files/share/repo"), true);
  assert.equal(isAbsoluteWorktreeRoot("D:\\KDock"), true);
  assert.equal(isAbsoluteWorktreeRoot("D:/KDock"), true);
  assert.equal(isAbsoluteWorktreeRoot("/home/dev/repo"), true);
  assert.equal(isAbsoluteWorktreeRoot("relative/path"), false);
  assert.equal(isAbsoluteWorktreeRoot("\\\\?\\"), false);
  assert.equal(isAbsoluteWorktreeRoot("\\\\server-only"), false);
  assert.equal(isAbsoluteWorktreeRoot("D:relative"), false);

  assert.equal(normalizeWorktreeRootInput("\\\\?\\D:/KDock/wt/"), "\\\\?\\D:\\KDock\\wt");
  assert.equal(normalizeWorktreeRootInput("//files/share/repo/"), "\\\\files\\share\\repo");
  assert.equal(normalizeWorktreeRootInput("\\\\?\\UNC\\files\\share\\repo\\"), "\\\\?\\UNC\\files\\share\\repo");
  assert.equal(normalizeWorktreeRootKey("\\\\?\\D:\\work\\wt1\\"), "d:/work/wt1");
  assert.equal(normalizeWorktreeRootKey("D:/work/wt1"), "d:/work/wt1");
  assert.equal(normalizeWorktreeRootKey("\\\\?\\UNC\\Server\\Share\\wt\\"), "//server/share/wt");
  assert.equal(normalizeWorktreeRootKey("//server/share/wt/"), "//server/share/wt");

  assert.deepEqual(validateAuthorizationPaths("src\\\n src/main.js \nsrc/main.js\n"), {
    ok: true, paths: ["src/", "src/main.js"], error: null,
  });
  assert.equal(validateAuthorizationPaths("").ok, false);
  assert.equal(validateAuthorizationPaths("../secret.txt").ok, false);
  assert.equal(validateAuthorizationPaths("C:\\KDock\\src").ok, false);
  assert.equal(validateAuthorizationPaths("/etc/passwd").ok, false);
  assert.equal(validateAuthorizationPaths("src/*.js").ok, false);
  assert.equal(validateAuthorizationPaths(Array.from({ length: 129 }, (_, i) => `f${i}.js`).join("\n")).ok, false);

  // Verbatim Windows canonicalized path round-trip grant.
  const verbatimGrant = buildAuthorizationGrantRequest({
    mode: "write",
    pathsText: "src/\ntests/v2-a1.unit.mjs",
    ttlSeconds: 1800,
    targets: [{ memberId: 2, name: "UI", access: "focused", version: 3, worktreeRoot: "\\\\?\\D:\\KDock\\.worktrees\\frontend-ui" }],
    batch: false,
  });
  assert.equal(verbatimGrant.ok, true);
  assert.equal(verbatimGrant.op, "grant");
  assert.deepEqual(verbatimGrant.params, {
    memberId: 2,
    version: 3,
    worktreeRoot: "\\\\?\\D:\\KDock\\.worktrees\\frontend-ui",
    paths: ["src/", "tests/v2-a1.unit.mjs"],
    mode: "write",
    ttlSeconds: 1800,
  });

  // Batch write rejects equivalent worktreeRoot across \\?\ vs drive letter vs slash styles and UNC vs \\?\UNC\.
  const dupVerbatim = buildAuthorizationGrantRequest({
    mode: "write",
    pathsText: "src/",
    ttlSeconds: 1800,
    targets: [
      { memberId: 2, name: "A", access: "focused", version: 0, worktreeRoot: "\\\\?\\D:\\work\\wt1\\" },
      { inviteId: "inv-1", name: "B", version: 0, worktreeRoot: "d:/work/wt1" },
    ],
    batch: true,
  });
  assert.equal(dupVerbatim.ok, false);
  assert.equal(dupVerbatim.error, "worktreeRoot");

  const dupUnc = buildAuthorizationGrantRequest({
    mode: "write",
    pathsText: "src/",
    ttlSeconds: 1800,
    targets: [
      { memberId: 2, name: "A", access: "focused", version: 0, worktreeRoot: "\\\\?\\UNC\\Files\\Share\\wt1" },
      { inviteId: "inv-2", name: "B", version: 0, worktreeRoot: "//files/share/wt1/" },
    ],
    batch: true,
  });
  assert.equal(dupUnc.ok, false);
  assert.equal(dupUnc.error, "worktreeRoot");

  const crWrite = buildAuthorizationGrantRequest({
    mode: "write",
    pathsText: "src/",
    ttlSeconds: 1800,
    targets: [{ memberId: 6, name: "CR", access: "review", version: 1, worktreeRoot: "D:\\work\\wt-cr" }],
  });
  assert.equal(crWrite.ok, false);
  assert.equal(crWrite.error, "readOnly");

  // Batch read allows shared worktreeRoot across live member + pending named invite (including UNC).
  const batchRead = buildAuthorizationGrantRequest({
    mode: "read",
    pathsText: "src/",
    ttlSeconds: 3600,
    targets: [
      { memberId: 6, name: "CR", access: "review", version: 1, worktreeRoot: "\\\\files\\share\\repo" },
      { inviteId: "inv-9", name: "Tester", version: 0, worktreeRoot: "//files/share/repo/" },
    ],
    batch: true,
  });
  assert.equal(batchRead.ok, true);
  assert.equal(batchRead.op, "grantBatch");
  assert.equal(batchRead.params.targets.length, 2);
  assert.equal(batchRead.params.targets[1].worktreeRoot, "\\\\files\\share\\repo");

  // Explicit expiry clock + remaining duration formatting.
  const baseNow = new Date(2026, 5, 15, 14, 0, 0).getTime();
  assert.equal(formatAuthRemaining(baseNow + 45 * 60 * 1000, baseNow), "45m");
  assert.equal(formatAuthRemaining(baseNow + 95 * 60 * 1000, baseNow), "1h 35m");
  assert.equal(formatAuthRemaining(baseNow - 1000, baseNow, (zh) => zh), "已过期");
  assert.equal(formatAuthClock(baseNow + 45 * 60 * 1000, baseNow), "14:45");
  assert.equal(formatAuthExpiry(baseNow + 45 * 60 * 1000, baseNow, (zh) => zh), "至 14:45 (45m)");
  assert.equal(formatAuthExpiry(baseNow + 45 * 60 * 1000, baseNow, (_, en) => en), "Until 14:45 (45m)");

  // Updated invite prompt templates include policy.authorization + authorizationVersion + worktreeRoot.
  const talkSrc = fs.readFileSync(path.join(ROOT, "src", "agent-talk.js"), "utf8");
  const {authorizationInstructions, hasActiveGrant, hostGrantHint} = await import("../src/agent-talk-access.js");
  const {formatTalkLineComment} = await import("../src/agent-talk-diff.js");
  const optional = authorizationInstructions(false, ["review"], zh => zh);
  const strict = authorizationInstructions(true, ["edit", "commit"], (_, eng) => eng);
  for (const prompt of [optional, strict]) {
    assert.match(prompt, /policy\.authorization[\s\S]*?authorizationVersion[\s\S]*?worktreeRoot/);
  }
  assert.match(optional, /宽松模式[\s\S]*?外部客户端本机许可[\s\S]*?只读审查/);
  assert.match(strict, /requires a structured grant[\s\S]*?dedicated worktree[\s\S]*?Local commits only/);
  assert.equal(hasActiveGrant({active:true, expiresAt:101},100), true);
  assert.equal(hasActiveGrant({active:true, expiresAt:100},100), false);
  assert.equal(hasActiveGrant({active:false, expiresAt:101},100), false);
  const post = {kind:"host",author:1,text:"已授权，允许写入"};
  assert.equal(hostGrantHint(post,1),true);
  assert.equal(hostGrantHint(post,2),false);
  assert.equal(hostGrantHint({...post,kind:"agent"},1),false);
  assert.equal(formatTalkLineComment({member:"A",side:"left",path:"new.js",oldPath:"old.js",line:7}),"@A HEAD:old.js:L7 ");
  assert.equal(formatTalkLineComment({side:"right",path:"new.js",oldPath:"old.js",line:4}),"new.js:L4 ");
  assert.match(talkSrc, /authorizationRules=access\.rules\(\)/);
  assert.match(talkSrc, /payload\.authorizationVersion=summary\.version;\s*payload\.worktreeRoot=summary\.worktreeRoot;/);
  assert.match(talkSrc, /\[heading,instructions,protocol,exitRule,restoreHint,worktreeRules,authorizationRules,url\]\.join/);
  assert.match(talkSrc, /\[prompt,protocol,exitRule,restoreHint,worktreeRules,authorizationRules\]\.join/);
  assert.match(talkSrc, /includeInviteId:true/);
  suites += 1;
}

console.log(JSON.stringify({ ok: true, suites }));
