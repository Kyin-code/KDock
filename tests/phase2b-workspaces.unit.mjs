import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Minimal browser globals for importing frontend modules that inspect document/window on load.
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

const {
  createFailedSendStore,
  createSessionLifecycleGuard,
  freezeSessionDeleteTarget,
  mergeRecoveredDraft,
  resolveFailedSendDraft,
} = await import("../src/agent-session.js");
const { bindHiddenPopover } = await import("../src/popover.js");
const { createAsciiRawQueue } = await import("../src/transfer-raw-queue.js");
const { createFlashPage, createFlashUdpGuard } = await import("../src/flash-page.js");
const { createScopeDrawCoordinator, createScopeSessionGuard } = await import("../src/scope-page.js");
const { formatChartCsv, sliceChartCsvData } = await import("../src/live-chart.js");
const {
  computeLogicContentLayout,
  isPointInsideDecodeHit,
  shouldApplyDecodeClick,
} = await import("../src/logic-analyzer.js");
const { computeTalkTextareaHeight } = await import("../src/agent-talk.js");
const {
  buildRuntimeTargetSnapshot,
  createRuntimeRunGuard,
  describeRuntimeRunButton,
  isRuntimeImeComposing,
} = await import("../src/runtime-graph.js");
const { detectModifiedSettings, settingsIndex } = await import("../src/settings-index.js");
const { classifySettingsControl } = await import("../src/settings-finder.js");
const { score, splitQuery } = await import("../src/search-content.js");

let suites = 0;

// 1. Agent delayed send failure, retry preservation (even on empty draft / early abort), and attachment protection.
{
  const emptySame = resolveFailedSendDraft({
    sameView: true,
    currentDraft: "",
    failedText: "msg A",
    fromInput: true,
  });
  assert.equal(emptySame.action, "restore-inline");
  assert.equal(emptySame.nextDraft, "msg A");
  assert.equal(emptySame.showRecovery, false);

  const nonEmptySame = resolveFailedSendDraft({
    sameView: true,
    currentDraft: "draft B",
    failedText: "msg A",
    fromInput: true,
  });
  assert.equal(nonEmptySame.action, "preserve-draft");
  assert.equal(nonEmptySame.nextDraft, "draft B");
  assert.equal(nonEmptySame.showRecovery, true);
  assert.equal(nonEmptySame.allowDirectRetry, true);
  assert.equal(mergeRecoveredDraft("draft B", "msg A"), "draft B\n\nmsg A");
  assert.equal(mergeRecoveredDraft("", "msg A"), "msg A");

  // Retry failure when composer is empty must NOT silently drop recovery entry.
  const retryFailEmpty = resolveFailedSendDraft({
    sameView: true,
    currentDraft: "",
    failedText: "msg A",
    fromInput: false,
  });
  assert.equal(retryFailEmpty.action, "preserve-draft");
  assert.equal(retryFailEmpty.showRecovery, true);

  // Attachment-bearing failed send must never allow blind text-only direct retry.
  const attachedFail = resolveFailedSendDraft({
    sameView: true,
    currentDraft: "draft B",
    failedText: "msg A with file",
    fromInput: true,
    hasAttachments: true,
  });
  assert.equal(attachedFail.showRecovery, true);
  assert.equal(attachedFail.hasAttachments, true);
  assert.equal(attachedFail.allowDirectRetry, false);

  const store = createFailedSendStore();
  store.record("sess-1", { text: "msg A", error: "network" });
  // Early return (stopping / no provider / second failure) must keep the record intact.
  const r1 = await store.retry("sess-1", async () => false);
  assert.equal(r1.ok, false);
  assert.equal(store.get("sess-1")?.text, "msg A");
  assert.equal(store.get("sess-1")?.retrying, false);

  const r2 = await store.retry("sess-1", async () => ({ ok: false, error: "timeout" }));
  assert.equal(r2.ok, false);
  assert.equal(store.get("sess-1")?.error, "timeout");

  const r3 = await store.retry("sess-1", async () => true);
  assert.equal(r3.ok, true);
  assert.equal(store.get("sess-1"), null);

  // Attachment record refuses direct text-only retry and never calls sendFn.
  let invoked = 0;
  store.record("sess-2", { text: "see attached", error: "err", hasAttachments: true });
  const rAttach = await store.retry("sess-2", async () => { invoked += 1; return true; });
  assert.deepEqual(rAttach, { ok: false, reason: "attachments" });
  assert.equal(invoked, 0);
  assert.equal(store.get("sess-2")?.text, "see attached");
  suites += 1;
}

// 2. Agent session deletion freezes target before confirm and invalidates stale loads without clearing sibling B.
{
  let currentMeta = { id: "sess-a", title: "Session A" };
  const frozen = freezeSessionDeleteTarget(currentMeta);
  assert.deepEqual(frozen, { id: "sess-a", title: "Session A" });
  // Slow load finishes and switches active view to B while confirm dialog is open.
  currentMeta = { id: "sess-b", title: "Session B" };
  assert.equal(frozen.id, "sess-a");
  assert.equal(freezeSessionDeleteTarget(null), null);

  const guard = createSessionLifecycleGuard();
  const loadA = guard.beginLoad("sess-a");
  assert.ok(loadA);
  assert.equal(guard.isLoadValid(loadA), true);

  guard.beginDelete(frozen.id);
  assert.equal(guard.isLoadValid(loadA), false);
  assert.equal(guard.isDeleted("sess-a"), true);
  assert.equal(guard.beginLoad("sess-a"), null);

  const loadB = guard.beginLoad("sess-b");
  assert.ok(loadB);
  assert.equal(guard.isLoadValid(loadB), true);
  assert.equal(guard.shouldClearActiveView(currentMeta.id, frozen.id), false);
  assert.equal(guard.shouldClearActiveView("sess-a", frozen.id), true);

  guard.confirmDeleted("sess-a");
  assert.equal(guard.isDeleted("sess-a"), true);
  assert.equal(guard.isLoadValid(loadB), true);

  guard.beginDelete("sess-c");
  assert.deepEqual(guard.reconcileDeleteFailure("sess-c", [{ id: "sess-b" }]), { actuallyDeleted: true });
  assert.equal(guard.isDeleted("sess-c"), true);

  guard.beginDelete("sess-d");
  assert.deepEqual(guard.reconcileDeleteFailure("sess-d", [{ id: "sess-b" }, { id: "sess-d" }]), { actuallyDeleted: false });
  assert.equal(guard.isDeleted("sess-d"), false);
  assert.ok(guard.beginLoad("sess-d"));
  suites += 1;
}

// 3. Hidden popover Escape dismissal restores focus to trigger and keeps aria-expanded synced.
{
  const listeners = new Map();
  const makeTarget = () => {
    const map = new Map();
    return {
      attrs: new Map(),
      focused: 0,
      isConnected: true,
      hidden: true,
      setAttribute(k, v) { this.attrs.set(k, v); },
      focus() { this.focused += 1; },
      contains(node) { return node === this; },
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn) { map.get(type)?.delete(fn); },
      dispatch(type, ev = {}) {
        for (const fn of map.get(type) || []) fn(ev);
      },
    };
  };
  const root = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatch(type, ev) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
  };
  const trigger = makeTarget();
  const popover = makeTarget();
  const ctrl = bindHiddenPopover({ trigger, popover, container: popover, root });
  assert.equal(trigger.attrs.get("aria-expanded"), "false");

  trigger.dispatch("click", { stopPropagation() {} });
  assert.equal(popover.hidden, false);
  assert.equal(trigger.attrs.get("aria-expanded"), "true");

  let prevented = false;
  root.dispatch("keydown", {
    key: "Escape",
    preventDefault() { prevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  assert.equal(prevented, true);
  assert.equal(popover.hidden, true);
  assert.equal(trigger.attrs.get("aria-expanded"), "false");
  assert.equal(trigger.focused, 1);

  ctrl.destroy();
  suites += 1;
}

// 4. Flash UDP positive + negative controls using REAL createAsciiRawQueue + REAL createFlashPage + mock doOpen.
{
  const runFlashUdpScenario = async ({ scenario }) => {
    const queue = createAsciiRawQueue({ send: async () => {} });
    let activeSlot = 1; // numeric slotId matching main.js activeMainSlotId()
    const upgrades = [];
    const elems = new Map();
    const makeEl = (id) => ({
      id,
      value: "",
      title: "",
      textContent: "",
      innerHTML: "",
      hidden: false,
      disabled: false,
      style: {},
      childElementCount: 0,
      scrollTop: 0,
      scrollHeight: 0,
      options: [],
      classList: { toggle() {}, add() {}, remove() {} },
      insertAdjacentHTML() {},
      focus() {},
      select() {},
    });
    const $ = (id) => {
      if (!elems.has(id)) elems.set(id, makeEl(id));
      return elems.get(id);
    };
    globalThis.localStorage = {
      getItem: () => null,
      setItem() {},
      removeItem() {},
    };
    globalThis.document.querySelectorAll = () => [];
    $("fl-tool").value = "netudp";
    $("fl-path").value = "C:/fw/app.fw";
    $("fl-netudp-host").value = "192.168.1.50";
    $("fl-netudp-port").value = "6666";

    let releaseOpen = null;
    let releaseRead = null;
    let connBump = 0;
    createFlashPage({
      $,
      invoke: async (cmd, args) => {
        if (cmd === "main_slots_list") {
          const ep = queue.generation(activeSlot);
          return [{
            id: activeSlot,
            connected: true,
            reconnecting: false,
            label: `UDP #${activeSlot}`,
            connectionId: `conn-${activeSlot}-${ep}-${connBump}`,
          }];
        }
        if (cmd === "start_upgrade") upgrades.push(args);
        return null;
      },
      listen: async () => () => {},
      readFile: async () => {
        if (scenario === "switch-during-read") {
          await new Promise((r) => { releaseRead = r; });
        } else if (scenario === "conn-id-changed") {
          connBump += 1;
        }
        return new Uint8Array([1, 2, 3, 4]);
      },
      dlgOpen: async () => null,
      toast() {},
      notify: async () => {},
      en: (s) => s,
      escapeHtml: (s) => String(s),
      agConfirm: async () => true,
      logNoOn: () => false,
      logRowHtml: (_no, html) => html,
      applyLogNoWidth() {},
      logPlainText: () => "",
      refreshPorts() {},
      switchMode() {},
      doOpen: async () => {
        const sid = activeSlot;
        if (scenario === "switch-during-open") {
          await new Promise((r) => { releaseOpen = r; });
        }
        queue.advance(sid);
        const openedEpoch = queue.generation(sid);
        if (scenario === "double-open") {
          // Simulate a second open/reconnect bumping the same slot's epoch before confirmOpened runs.
          queue.advance(sid);
        }
        return openedEpoch;
      },
      pushSys() {},
      getCurrentSlotId: () => activeSlot,
      getSlotEpoch: (sid) => queue.generation(sid),
    });

    const p = $("fl-do").onclick();
    if (scenario === "switch-during-open") {
      await new Promise((r) => setTimeout(r, 10));
      activeSlot = 2;
      releaseOpen();
    } else if (scenario === "switch-during-read") {
      await new Promise((r) => setTimeout(r, 10));
      activeSlot = 2;
      releaseRead();
    }
    await p;
    return upgrades;
  };

  // Positive control: single numeric slot normal open must reach start_upgrade EXACTLY once with (slotId, connectionId).
  const positive = await runFlashUdpScenario({ scenario: "normal" });
  assert.equal(positive.length, 1, `expected positive Flash UDP to call start_upgrade once, got ${positive.length}`);
  assert.equal(positive[0].name, "app.fw");
  assert.equal(positive[0].slotId, 1);
  assert.equal(positive[0].connectionId, "conn-1-2-0");

  // Negative controls: slot switch during open/read, consecutive double-open, and connectionId mutation call start_upgrade 0 times.
  assert.equal((await runFlashUdpScenario({ scenario: "switch-during-open" })).length, 0);
  assert.equal((await runFlashUdpScenario({ scenario: "switch-during-read" })).length, 0);
  assert.equal((await runFlashUdpScenario({ scenario: "double-open" })).length, 0);
  assert.equal((await runFlashUdpScenario({ scenario: "conn-id-changed" })).length, 0);

  // Guard unit assertions: strict === check against exact openedEpoch.
  let slot = 1;
  const q = createAsciiRawQueue({ send: async () => {} });
  const guard = createFlashUdpGuard({ getSlotId: () => slot, getEpoch: (s) => q.generation(s) });
  const att = guard.begin({ file: "a.fw" });
  assert.equal(att.slotId, 1);
  assert.equal(att.confirmOpened(q.generation(1)), false); // no epoch bump
  q.advance(1);
  const exactEpoch = q.generation(1);
  q.advance(1); // double bump: current epoch is exactEpoch + 1
  assert.equal(att.confirmOpened(exactEpoch), false); // strict === rejects stale openedEpoch
  suites += 1;
}

// 5. Scope guard serializes open/close, isolates per-generation busy flags, and isolates scDraw across epochs.
{
  const guard = createScopeSessionGuard();
  const gen1 = guard.beginConnect();
  assert.equal(guard.confirmConnected(gen1), true);
  assert.equal(guard.isConnected(), true);
  assert.equal(guard.canAutoReconnect(gen1), true);
  assert.equal(guard.shouldSwitchToWaveView({ currentView: "shot", isAuto: true }), false);
  assert.equal(guard.shouldSwitchToWaveView({ currentView: "wave", isAuto: true }), true);
  assert.equal(guard.shouldSwitchToWaveView({ currentView: "shot", isAuto: false }), true);

  // Per-generation busy isolation: stuck gen1 busy must NOT block gen3 nor clear gen3 busy on late finish.
  assert.equal(guard.beginBusy("wave", gen1), true);
  assert.equal(guard.beginBusy("wave", gen1), false);

  // Cross-generation scDraw isolation + same-generation dirty redraw coalescing.
  const drawCoord = createScopeDrawCoordinator(guard);
  let releaseGen1Draw;
  let gen1Runs = 0;
  const pDraw1 = drawCoord.schedule(gen1, async () => {
    gen1Runs += 1;
    if (gen1Runs === 1) await new Promise((r) => { releaseGen1Draw = r; });
  });
  // Same-generation overlapping schedule marks dirty and coalesces into a 2nd pass.
  const pDraw1Coalesced = drawCoord.schedule(gen1, async () => {});
  assert.equal(pDraw1, pDraw1Coalesced);
  releaseGen1Draw();
  await pDraw1;
  assert.equal(gen1Runs, 2);

  // Now simulate gen1 draw stuck in ensureUPlot while user disconnects (gen2) and reconnects (gen3).
  let releaseStuckGen1;
  let releaseGen3;
  const pStuck = drawCoord.schedule(gen1, async () => {
    await new Promise((r) => { releaseStuckGen1 = r; });
  });
  const gen2 = guard.beginManualDisconnect();
  assert.equal(guard.isCurrent(gen1), false);
  assert.equal(guard.canAutoReconnect(gen1), false);
  assert.equal(guard.canAutoReconnect(gen2), false);

  const gen3 = guard.beginConnect();
  assert.equal(guard.confirmConnected(gen3), true);
  let gen3Started = false;
  const pGen3 = drawCoord.schedule(gen3, async () => {
    gen3Started = true;
    await new Promise((r) => { releaseGen3 = r; });
  });
  assert.equal(gen3Started, true, "new epoch scDraw must not be blocked by stuck old epoch");
  assert.equal(drawCoord.currentToken(), gen3);

  // Old epoch finally completes late: must NOT clear new epoch active state!
  releaseStuckGen1();
  await pStuck;
  assert.equal(drawCoord.hasActive(), true);
  assert.equal(drawCoord.currentToken(), gen3);
  releaseGen3();
  await pGen3;
  assert.equal(drawCoord.hasActive(), false);

  assert.equal(guard.beginBusy("wave", gen3), true);
  guard.endBusy("wave", gen1); // late finally from gen1 must NOT clear gen3
  assert.equal(guard.isBusy("wave", gen3), true);
  guard.endBusy("wave", gen3);
  assert.equal(guard.isBusy("wave", gen3), false);

  // Serialized connection queue guarantees close(gen2) runs strictly before open(gen3).
  const order = [];
  let releaseClose;
  const pClose = guard.enqueueConn(async () => {
    order.push("close-start");
    await new Promise((r) => { releaseClose = r; });
    order.push("close-end");
  });
  const pOpen = guard.enqueueConn(async () => {
    order.push("open-B");
  });
  await Promise.resolve();
  assert.deepEqual(order, ["close-start"]);
  releaseClose();
  await Promise.all([pClose, pOpen]);
  assert.deepEqual(order, ["close-start", "close-end", "open-B"]);

  const scopeSrc = fs.readFileSync(path.join(ROOT, "src", "scope-page.js"), "utf8");
  assert.match(scopeSrc, /ensureUPlot\(\);[\s\S]*?if \(!guard\.isActive\(token\)\) return;[\s\S]*?scWaves\[nums\[0\]\]/);
  suites += 1;
}

// 6. Live Chart CSV slicing: exact X/Y on non-first zoomed window, empty range refusal, and full export.
{
  const xs = [10, 20, 30, 40, 50];
  const channels = [
    { key: "temp", label: "Temp", values: [21.5, 22.0, 22.5, 23.0, 23.5] },
    { key: "vcc", label: "VCC", values: [3.31, 3.32, 3.30, 3.29, 3.28] },
  ];

  // Non-first zoomed segment [20, 40] must read ch.values accurately (never ch.data).
  const mid = sliceChartCsvData({ xs, channels, scope: "visible", isZoomed: true, xMin: 20, xMax: 40 });
  assert.equal(mid.empty, false);
  assert.equal(mid.visibleOnly, true);
  assert.deepEqual(mid.xs, [20, 30, 40]);
  assert.deepEqual(mid.channels[0].values, [22.0, 22.5, 23.0]);
  assert.deepEqual(mid.channels[1].values, [3.32, 3.30, 3.29]);
  const midCsv = formatChartCsv(mid.xs, mid.channels, "time_s");
  assert.equal(
    midCsv,
    "time_s,Temp,VCC\r\n20,22,3.32\r\n30,22.5,3.3\r\n40,23,3.29\r\n",
  );

  // Empty visible window must return empty:true and NEVER silently fall back to exporting all points.
  const none = sliceChartCsvData({ xs, channels, scope: "visible", isZoomed: true, xMin: 100, xMax: 200 });
  assert.equal(none.empty, true);
  assert.equal(none.visibleOnly, true);
  assert.deepEqual(none.xs, []);

  // scope="all" exports all buffered points even while zoomed.
  const all = sliceChartCsvData({ xs, channels, scope: "all", isZoomed: true, xMin: 20, xMax: 40 });
  assert.equal(all.empty, false);
  assert.equal(all.visibleOnly, false);
  assert.deepEqual(all.xs, xs);
  assert.deepEqual(all.channels[0].values, channels[0].values);
  suites += 1;
}

// 7. Logic Analyzer shared 480p scroll geometry, decode drag safety, and pointer cleanup.
{
  const compact = computeLogicContentLayout({ rows: 16, rowScale: 1, viewportHeight: 170 });
  assert.equal(compact.rowH, 22);
  assert.equal(compact.contentH, 28 + 16 * 22 + 6);
  assert.ok(compact.contentH > 170);

  const roomy = computeLogicContentLayout({ rows: 16, rowScale: 1, viewportHeight: 600 });
  assert.equal(roomy.rowH, 35);
  assert.equal(roomy.contentH, 600);

  const hit = { x0: 100, x1: 180, y0: 200, y1: 224, item: { text: "0x55" } };
  assert.equal(isPointInsideDecodeHit(140, 212, hit), true);
  assert.equal(isPointInsideDecodeHit(40, 212, hit), false);

  const clickDrag = { kind: "dec", x: 140, y: 212, moved: false, hit };
  assert.equal(shouldApplyDecodeClick(clickDrag, 142, 213), true);
  assert.equal(shouldApplyDecodeClick(clickDrag, 240, 213), false);
  assert.equal(shouldApplyDecodeClick({ ...clickDrag, moved: true }, 141, 212), false);

  const laSource = fs.readFileSync(path.join(ROOT, "src", "logic-analyzer.js"), "utf8");
  assert.match(laSource, /addEventListener\("pointercancel"/);
  assert.match(laSource, /addEventListener\("lostpointercapture"/);
  assert.match(laSource, /lalabel-showall/);

  // Cursor badge layer must declare `inset: auto` BEFORE `top: 0` so sticky top pinning is never overwritten.
  const legacyCss = fs.readFileSync(path.join(ROOT, "src", "styles", "legacy-pages.css"), "utf8");
  assert.match(legacyCss, /#la-cur-layer\s*\{\s*position:\s*sticky;\s*inset:\s*auto;\s*top:\s*0;/);
  suites += 1;
}

// 8. Agent Talk auto-growing textarea across 480p and 4K + 4-tier radii compliance.
{
  const p480One = computeTalkTextareaHeight({ scrollHeight: 26, minHeight: 26, stageHeight: 380 });
  assert.equal(p480One.height, 26);
  assert.equal(p480One.scrollable, false);

  const p480Twelve = computeTalkTextareaHeight({ scrollHeight: 256, minHeight: 26, stageHeight: 380 });
  assert.ok(p480Twelve.height > 80 && p480Twelve.height <= 140, `unexpected 480p 12-line height: ${p480Twelve.height}`);
  assert.equal(p480Twelve.scrollable, true);

  const p4kTwelve = computeTalkTextareaHeight({ scrollHeight: 296, minHeight: 52, stageHeight: 2000 });
  assert.equal(p4kTwelve.height, 296);
  assert.equal(p4kTwelve.scrollable, false);

  const p4kHuge = computeTalkTextareaHeight({ scrollHeight: 520, minHeight: 52, stageHeight: 2000 });
  assert.equal(p4kHuge.height, 320);
  assert.equal(p4kHuge.scrollable, true);

  const talkCss = fs.readFileSync(path.join(ROOT, "src", "agent-talk.css"), "utf8");
  assert.doesNotMatch(talkCss, /border-radius:\s*(?:5|7|9)px\b/);
  suites += 1;
}

// 9. Runtime Graph IME guard, runId/snapshot isolation, stop-fail scoping, and zero duplicate pick/run buttons.
{
  assert.equal(isRuntimeImeComposing({ isComposing: true, key: "Enter" }), true);
  assert.equal(isRuntimeImeComposing({ isComposing: false, keyCode: 229, key: "Enter" }), true);
  assert.equal(isRuntimeImeComposing({ isComposing: false, keyCode: 13, key: "Enter" }), false);
  assert.equal(isRuntimeImeComposing({ isComposing: false, keyCode: 27, key: "Escape" }), false);

  assert.deepEqual(describeRuntimeRunButton({ running: false, hasFile: false }), {
    action: "analyze", disabled: true, danger: false, label: "分析",
  });
  assert.deepEqual(describeRuntimeRunButton({ running: false, hasFile: true, english: true }), {
    action: "analyze", disabled: false, danger: false, label: "Analyze",
  });
  assert.deepEqual(describeRuntimeRunButton({ running: true, stopping: false, hasFile: true }), {
    action: "stop", disabled: false, danger: true, label: "停止分析",
  });
  assert.deepEqual(describeRuntimeRunButton({ running: true, stopping: true, hasFile: true, english: true }), {
    action: "stop", disabled: true, danger: true, label: "Stopping…",
  });

  // Frozen snapshots preserve full root/file/relPath/kind/cacheKey without cross-target mixing.
  const snapA = buildRuntimeTargetSnapshot({
    root: "C:\\ProjA",
    file: "C:\\ProjA\\build\\appA.elf",
    scope: "all",
  });
  assert.equal(Object.isFrozen(snapA), true);
  assert.equal(snapA.root, "C:\\ProjA");
  assert.equal(snapA.file, "C:\\ProjA\\build\\appA.elf");
  assert.equal(snapA.relPath, "build/appA.elf");
  assert.equal(snapA.kind, "elf");
  assert.equal(snapA.isBin, false);
  assert.equal(snapA.cacheKey, "C:\\ProjA\\build\\appA.elf");

  const autoHex = buildRuntimeTargetSnapshot({file:"fw.HEX", blobBase:"0x01",vectorBase:"0x02"});
  assert.equal(autoHex.kind, "hex");
  assert.equal(autoHex.isBin, false);
  assert.deepEqual([autoHex.blobBase,autoHex.blobArch,autoHex.blobEntry,autoHex.vectorBase],["","","",""]);
  const manualHex = buildRuntimeTargetSnapshot({file:"fw.HEX",blobArch:"ARMEL",blobEntry:" 0x8001 "});
  assert.deepEqual([manualHex.blobArch,manualHex.blobEntry],["ARMEL","0x8001"]);
  assert.notEqual(manualHex.cacheKey,autoHex.cacheKey);

  const snapB = buildRuntimeTargetSnapshot({
    root: "C:\\ProjB",
    file: "C:\\ProjB\\out\\fwB.bin",
    scope: "chain",
    blobBase: " 0x08000000 ",
    blobArch: "ARMCortexM",
  });
  assert.equal(snapB.relPath, "out/fwB.bin");
  assert.equal(snapB.kind, "bin");
  assert.equal(snapB.isBin, true);
  assert.equal(snapB.scope, "all");
  assert.equal(snapB.blobBase, "0x08000000");
  assert.equal(snapB.cacheKey, "C:\\ProjB\\out\\fwB.bin|0x08000000|ARMCortexM||");

  // Case A: delayed rtRefreshAnalyzer probe + switch/pick attempt to B.
  let clock = 1000;
  const rtGuard = createRuntimeRunGuard({ now: () => clock, doubleClickStopGuardMs: 250 });
  assert.equal(rtGuard.canPickFile(), true);
  const runA = rtGuard.tryBeginStart(snapA, { triggeredByRunButton: true });
  assert.equal(runA.runId, 1);
  assert.equal(rtGuard.canPickFile(), false, "file picking must be blocked while analysis is active");
  assert.equal(rtGuard.tryBeginStart(snapB), null, "concurrent start blocked before analyzer status returns");

  // Rapid accidental 2nd click of the same double-click gesture (< 250ms) on #rt-run does not stop.
  clock = 1120;
  assert.equal(rtGuard.tryBeginStop({ isDoubleClickSecond: true }), null);
  assert.equal(rtGuard.state().stopping, false);

  // Explicit single-click cancel during analyzer probe succeeds immediately without waiting 250ms.
  clock = 1140;
  const stopRunA = rtGuard.tryBeginStop({ isDoubleClickSecond: false });
  assert.equal(stopRunA, runA.runId);
  assert.equal(rtGuard.state().stopping, true);
  assert.equal(rtGuard.tryBeginStop(), null);
  // Stop rejected while Run A is still active -> restores retryable stop state for Run A.
  const retryA = rtGuard.failStop(stopRunA);
  assert.equal(retryA.applied, true);
  assert.equal(retryA.stopping, false);
  assert.equal(retryA.stopRequested, false);

  // Mid-flight target switch to B before runtime_analyze returns:
  // Frozen snapshot still carries A's exact root/relPath (zero path mixing), while cache write for B is rejected!
  assert.equal(runA.snapshot.root, "C:\\ProjA");
  assert.equal(runA.snapshot.relPath, "build/appA.elf");
  assert.equal(rtGuard.canApplyResult(runA.runId, snapA.cacheKey, "all"), true);
  assert.equal(rtGuard.canApplyResult(runA.runId, snapA.cacheKey, "chain"), true);
  assert.equal(rtGuard.canApplyResult(runA.runId, snapA.cacheKey, "runtime"), false);
  assert.equal(rtGuard.canApplyResult(runA.runId, snapB.cacheKey), false);

  // Case B: Run A's late failStop / finishRun MUST NOT clear Run B's stopping state!
  const stopA2 = rtGuard.tryBeginStop();
  assert.equal(stopA2, runA.runId);
  assert.equal(rtGuard.canApplyResult(runA.runId, snapA.cacheKey), false, "stopped run cannot apply late result");
  assert.equal(rtGuard.finishRun(runA.runId), true);
  assert.equal(rtGuard.canPickFile(), true);

  clock = 2000;
  const runB = rtGuard.tryBeginStart(snapB, { triggeredByRunButton: false });
  assert.equal(runB.runId, 2);
  // File-picked run allows immediate click cancel even within 250ms.
  clock = 2030;
  const stopB = rtGuard.tryBeginStop({ isDoubleClickSecond: true });
  assert.equal(stopB, runB.runId);
  assert.equal(rtGuard.state().stopping, true);
  assert.equal(rtGuard.state().stopRequested, true);

  // Late failStop & finishRun from Run A (runId=1) must be ignored and leave Run B stopping intact!
  const staleFail = rtGuard.failStop(stopA2);
  assert.equal(staleFail.applied, false);
  assert.equal(staleFail.runId, runB.runId);
  assert.equal(rtGuard.state().running, true);
  assert.equal(rtGuard.state().stopping, true);
  assert.equal(rtGuard.state().stopRequested, true);
  assert.equal(rtGuard.finishRun(runA.runId), false);
  assert.equal(rtGuard.isCurrentRun(runB.runId), true);

  // Run B's own failStop and finishRun apply cleanly.
  const ownFailB = rtGuard.failStop(stopB);
  assert.equal(ownFailB.applied, true);
  assert.equal(rtGuard.state().stopping, false);
  assert.equal(rtGuard.finishRun(runB.runId), true);
  assert.deepEqual(rtGuard.state(), {
    running: false, stopping: false, stopRequested: false, runId: 0, snapshot: null,
  });

  const rtSource = fs.readFileSync(path.join(ROOT, "src", "runtime-graph.js"), "utf8");
  assert.match(rtSource, /searchInput\.onkeydown\s*=\s*\(e\)\s*=>\s*\{[\s\S]*?isRuntimeImeComposing\(e\)/);
  assert.match(rtSource, /isRuntimeImeComposing\(e\)\s*\|\|\s*e\.key\s*!==\s*"Escape"/);
  assert.match(rtSource, /invoke\("runtime_stop"\)/);
  assert.match(rtSource, /for \(const id of \["rt-file", "rt-empty-pick", "rt-scope", "rt-scope-side"\]\)[\s\S]*?\$\(id\)\.disabled = running;/);
  assert.match(rtSource, /async function rtPickFile\(\) \{[\s\S]*?if \(!rtRunGuard\.canPickFile\(\)\) return;[\s\S]*?await dlgOpen\([\s\S]*?if \(!rtRunGuard\.canPickFile\(\)\) return;/);
  assert.match(rtSource, /const snap = rtCaptureRunSnapshot\(\);[\s\S]*?const run = rtRunGuard\.tryBeginStart\(snap[\s\S]*?await rtRefreshAnalyzer\(\)/);
  assert.match(rtSource, /invoke\("runtime_analyze",\s*\{[\s\S]*?root:\s*snap\.root,[\s\S]*?filepath:\s*snap\.relPath,[\s\S]*?scope:\s*snap\.scope,/);
  assert.match(rtSource, /if \(!rtRunGuard\.canApplyResult\(runId, rtCurrentCacheKey\(\), rtScope\(\)\)\)[\s\S]*?rtStoreData\(snap\.scope, data, snap\.cacheKey\)/);
  assert.match(rtSource, /const stopRes = rtRunGuard\.failStop\(stopRunId\);[\s\S]*?if \(!stopRes\.applied\) return;/);
  assert.match(rtSource, /rtRunGuard\.finishRun\(runId\)/);

  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.equal((html.match(/id="rt-run"/g) || []).length, 1);
  assert.equal((html.match(/id="rt-run-top"/g) || []).length, 0);
  assert.equal((html.match(/id="rt-pick-side"/g) || []).length, 0);
  suites += 1;
}

// 10. Settings Center real defaults/keys, honest save control classification, and search aliases.
{
  const makeStorage = (map) => () => ({
    getItem: (k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null),
  });
  const makeDoc = (elems = {}) => ({
    getElementById: (id) => elems[id] || null,
  });

  // Factory defaults: reconnect ON, ui_font="system", terminalTheme="follow", accent="" => 0 modified!
  const defaultDoc = makeDoc({ "opt-reconnect": { checked: true }, "opt-tray": { checked: false } });
  assert.equal(
    detectModifiedSettings(
      makeStorage({
        kdock_ui_font: "system",
        kdock_theme_studio: JSON.stringify({ scene: { id: "none" }, accent: "", terminalTheme: "follow" }),
      }),
      defaultDoc,
    ).size,
    0,
  );

  // Turning off auto-reconnect flags #opt-reconnect; restoring it to "1" clears the flag.
  const rcOff = detectModifiedSettings(
    makeStorage({ kdock_reconnect: "0" }),
    makeDoc({ "opt-reconnect": { checked: false } }),
  );
  assert.equal(rcOff.has("#opt-reconnect"), true);
  const rcRestored = detectModifiedSettings(
    makeStorage({ kdock_reconnect: "1" }),
    makeDoc({ "opt-reconnect": { checked: true } }),
  );
  assert.equal(rcRestored.has("#opt-reconnect"), false);

  // Non-default values (font, zoom, theme, save dir, shortcuts, scene, motion) are detected;
  // legacy vendor `style` values migrate cleanly without flagging removed `#ts-styles`.
  const modified = detectModifiedSettings(
    makeStorage({
      kdock_theme: "light",
      kdock_font_scale: "large",
      kdock_ui_zoom: "1.1",
      kdock_ui_font: "Consolas",
      kdock_save_dir: "D:\\captures",
      kdock_shortcuts: '{"toggleHelp":"F2"}',
      kdock_theme_studio: JSON.stringify({ scene: { id: "autumn", motion: false }, style: "ant" }),
    }),
    defaultDoc,
  );
  for (const sel of [
    "#theme-seg", "#ui-font-scale", "#ui-zoom", "#ui-font", "#set-output-dir",
    "#set-shortcuts", "#ts-scenes", "#ts-motion",
  ]) {
    assert.equal(modified.has(sel), true, `expected modified selector ${sel}`);
  }
  assert.equal(modified.has("#ts-styles"), false, "removed legacy #ts-styles must not be flagged as modified");

  // Honest save feedback classification: browser home & MCP/Skills studios are manual-save ("pending");
  // autostart/tray/reconnect are "async"; studio search boxes are "ignore".
  assert.equal(classifySettingsControl({ id: "set-kb-home", closest: () => null }), "pending");
  assert.equal(classifySettingsControl({ id: "", closest: (s) => (s.includes("#mcp-studio-root") ? {} : null) }), "pending");
  assert.equal(classifySettingsControl({ id: "", closest: (s) => (s.includes("#skills-studio-root") ? {} : null) }), "pending");
  assert.equal(classifySettingsControl({ id: "", closest: (s) => (s.includes(".sms-search") ? {} : null) }), "ignore");
  assert.equal(classifySettingsControl({ id: "opt-autostart", closest: () => null }), "async");
  assert.equal(classifySettingsControl({ id: "opt-tray", closest: () => null }), "async");
  assert.equal(classifySettingsControl({ id: "opt-reconnect", closest: () => null }), "async");
  assert.equal(classifySettingsControl({ id: "settings-search", closest: () => null }), "ignore");
  assert.equal(classifySettingsControl({ id: "ui-font-scale", closest: () => null }), "auto");

  // Main.js rolls back opt-autostart with error status and clears #set-kb-state on homepage re-edit.
  const mainSrc = fs.readFileSync(path.join(ROOT, "src", "main.js"), "utf8");
  assert.match(mainSrc, /\$\("opt-autostart"\)\.checked\s*=\s*!want;[\s\S]*?emitSettingsSaveStatus\("error"/);
  assert.match(mainSrc, /\$\("set-kb-home"\)\.addEventListener\("input"[\s\S]*?\$\("set-kb-state"\)\.textContent\s*=\s*""/);

  const fakeTab = (title, sub) => ({
    querySelector: (sel) => ({ textContent: sel === "b" ? title : sub }),
  });
  const tabs = new Map([
    ["general", fakeTab("通用", "语言、目录、托盘")],
    ["theme", fakeTab("外观", "主题、壁纸、字号")],
    ["shortcuts", fakeTab("快捷键", "自定义按键")],
    ["model", fakeTab("模型", "供应商配置")],
    ["skills", fakeTab("技能", "SKILL 与指令")],
    ["tools", fakeTab("工具", "Agent 工具开关")],
    ["mcp", fakeTab("MCP", "外部服务")],
    ["kb", fakeTab("浏览器", "共享登录")],
    ["netip", fakeTab("网络", "公网 IP")],
    ["cache", fakeTab("缓存", "本地数据")],
    ["help", fakeTab("帮助", "使用手册")],
    ["about", fakeTab("关于", "版本信息")],
  ]);
  const rows = settingsIndex(
    { english: () => false, shortcuts: () => "", sources: () => ({ providers: [], skills: [], servers: [] }) },
    tabs,
  );
  for (const [query, expectedSelector] of [
    ["字体大小", "#ui-font-scale"],
    ["换肤", "#theme-seg"],
    ["皮肤", "#theme-seg"],
    ["背景", "#ts-scenes"],
    ["风格", "#theme-seg"],
    ["粘贴", "#ts-import"],
  ]) {
    const terms = splitQuery(query);
    const matches = rows.filter((row) => score(row, terms) >= 0);
    assert.ok(
      matches.some((m) => m.selector === expectedSelector),
      `expected "${query}" to match ${expectedSelector}`,
    );
  }
  suites += 1;
}

console.log(JSON.stringify({ ok: true, suites }));
