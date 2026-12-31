import assert from "node:assert/strict";
import module from "node:module";
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (!globalThis.window) globalThis.window = globalThis;
if (!globalThis.document) {
  const mkNode = () => ({
    className: "",
    textContent: "",
    dataset: {},
    setAttribute() {},
    removeAttribute() {},
    appendChild() {},
  });
  globalThis.document = {
    documentElement: { dataset: {} },
    getElementById: () => null,
    querySelector: () => null,
    createElement: mkNode,
    createDocumentFragment: mkNode,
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
  createLogicRequestController,
  packLogicSamples,
} = await import("../src/logic-analyzer.js");
const { parseBinBytes } = await import("../src/logic-io.js");
const {
  applyFilesPrefs,
  createTftpServerController,
  shouldReplayFilesColdAction,
  shouldReplayFilesColdChange,
  shouldRunFilesOnShow,
} = await import("../src/files-guard.js");
const { createFilesPage } = await import("../src/files-page.js");
const { createFlashPage, loadFlashManualConfig, reconcileFlashToolDetection } = await import("../src/flash-page.js");
const { prepareRomFlash } = await import("../src/flash-rom.js");
const { createPrefsStore } = await import("../src/transfer-prefs.js");
const { createTransferTabsBridge } = await import("../src/transfer-tabs.js");
const prefsModForTabs = await import("../src/transfer-prefs.js");

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (p) => readFile(resolve(root, p), "utf8");

// 1. Logic Analyzer: 4B-2 requestId + logic_cancel({ kind, requestId }) contract
{
  const cancelCalls = [];
  let cancelReturn = true;
  let seq = 0;
  const ctrl = createLogicRequestController({
    invoke: async (cmd, args) => {
      if (cmd === "logic_cancel") {
        cancelCalls.push(args);
        return cancelReturn;
      }
      return null;
    },
    makeId: (kind) => `req-${kind}-${++seq}`,
  });

  // 1a) Independent concurrency across scan / capture / decode; same kind rejects concurrent busy run.
  const scan1 = ctrl.begin("scan");
  const cap1 = ctrl.begin("capture");
  const dec1 = ctrl.begin("decode");
  assert.equal(scan1.ok, true);
  assert.equal(cap1.ok, true);
  assert.equal(dec1.ok, true);
  assert.equal(ctrl.begin("scan").ok, false);
  assert.equal(ctrl.begin("capture").ok, false);
  assert.equal(ctrl.begin("decode").ok, false);
  assert.equal(ctrl.isCurrent("scan", scan1.requestId), true);

  // 1b) Cancelling sends exact lowercase kind ("scan"|"capture"|"decode") and matching requestId,
  //     and immediately marks the active request non-current so stale results are dropped.
  const cScan = await ctrl.cancel("scan");
  assert.equal(cScan.ok, true);
  assert.equal(cScan.cancelled, true);
  assert.equal(ctrl.isCurrent("scan", scan1.requestId), false);
  assert.equal(ctrl.wasCancelled("scan", scan1.requestId), true);

  const cCap = await ctrl.cancel("capture");
  const cDec = await ctrl.cancel("decode");
  assert.equal(cCap.cancelled, true);
  assert.equal(cDec.cancelled, true);
  assert.deepEqual(cancelCalls, [
    { kind: "scan", requestId: scan1.requestId },
    { kind: "capture", requestId: cap1.requestId },
    { kind: "decode", requestId: dec1.requestId },
  ]);

  // 1c) Finishing releases slots cleanly; cancelling idle kind makes 0 IPC calls; invalid kind throws.
  ctrl.finish("scan", scan1.requestId);
  ctrl.finish("capture", cap1.requestId);
  ctrl.finish("decode", dec1.requestId);
  const idleCancel = await ctrl.cancel("capture");
  assert.equal(idleCancel.ok, false);
  assert.equal(cancelCalls.length, 3);
  assert.throws(() => ctrl.begin("devices"), /Unsupported logic request kind/);
  await assert.rejects(() => ctrl.cancel("devices"), /Unsupported logic request kind/);

  // 1d) New launch after finish gets a fresh unique requestId and cannot be finished by stale ID.
  const cap2 = ctrl.begin("capture", { dataVer: 3, rate: 1_000_000 });
  assert.equal(cap2.ok, true);
  assert.notEqual(cap2.requestId, cap1.requestId);
  ctrl.finish("capture", cap1.requestId);
  assert.equal(ctrl.activeId("capture"), cap2.requestId);
  // 1e) R2 (#416): dataVer or rate mutation invalidates in-flight capture/decode freshness!
  assert.equal(ctrl.isFresh("capture", cap2.requestId, { dataVer: 3, rate: 1_000_000 }), true);
  assert.equal(ctrl.isFresh("capture", cap2.requestId, { dataVer: 4, rate: 1_000_000 }), false, "new dataVer must mark capture stale");
  assert.equal(ctrl.isFresh("capture", cap2.requestId, { dataVer: 3, rate: 4_000_000 }), false, "changed rate must mark capture stale");
  cancelReturn = false;
  const dupCancel = await ctrl.cancel("capture");
  assert.equal(dupCancel.ok, true);
  assert.equal(dupCancel.cancelled, false);
  ctrl.finish("capture", cap2.requestId);

  const dec2 = ctrl.begin("decode", { dataVer: 5, rate: 2_000_000 });
  assert.equal(ctrl.isFresh("decode", dec2.requestId, { dataVer: 5, rate: 2_000_000 }), true);
  assert.equal(ctrl.isFresh("decode", dec2.requestId, { dataVer: 6, rate: 2_000_000 }), false, "rate/data change must mark decode stale");
  assert.equal(ctrl.isFresh("decode", dec2.requestId, { dataVer: 5, rate: 8_000_000 }), false);
  ctrl.finish("decode", dec2.requestId);

  // 1f) R3 (#430): single-run requestId-owned scan cancel restore; late cancel(A) never clobbers scan B
  let resolveCancelA;
  const deferCtrl = createLogicRequestController({
    invoke: (cmd, args) => {
      if (cmd === "logic_cancel" && args.requestId === "scan-A") {
        return new Promise((r) => { resolveCancelA = () => r(true); });
      }
      return Promise.resolve(true);
    },
    makeId: (() => {
      const ids = ["scan-A", "scan-B"];
      let idx = 0;
      return () => ids[idx++] || `scan-${idx}`;
    })(),
  });
  const scanA = deferCtrl.begin("scan");
  assert.equal(deferCtrl.claimCancelRestore("scan", scanA.requestId), false, "non-cancelled scan must never claim restore");
  const cancelAP = deferCtrl.cancel("scan");
  // Simulate scan A settling and scan B starting before scan A's logic_cancel RPC returns
  deferCtrl.finish("scan", scanA.requestId);
  const scanB = deferCtrl.begin("scan");
  assert.equal(scanB.ok, true);
  assert.equal(scanB.requestId, "scan-B");
  resolveCancelA();
  const lateCancelA = await cancelAP;
  assert.equal(lateCancelA.requestId, "scan-A");
  assert.equal(deferCtrl.claimCancelRestore("scan", lateCancelA.requestId), false, "late cancel(A) must NOT clobber active scan B");
  // Now cancel scan B: claimCancelRestore must succeed ONCE and return false on duplicate call
  const cancelB = await deferCtrl.cancel("scan");
  assert.equal(deferCtrl.claimCancelRestore("scan", cancelB.requestId), true, "active cancelled scan B claims restore once");
  assert.equal(deferCtrl.claimCancelRestore("scan", cancelB.requestId), false, "duplicate cancel restore for same requestId must be rejected");
  deferCtrl.finish("scan", scanB.requestId);
}

// 2. Logic Analyzer BIN packing delegates cleanly to logic-io.js parseBinBytes / formatBinBytes (1-8ch & 9-16ch)
{
  const parsed = parseBinBytes(new Uint8Array([0b10100101, 0b01011010, 0xFF, 0x00]), 1_000_000);
  const packed8 = packLogicSamples(parsed.chans, 1_000_000, 100);
  assert.equal(packed8.bps, 1);
  assert.equal(packed8.n, 4);
  assert.deepEqual([...packed8.bytes], [0b10100101, 0b01011010, 0xFF, 0x00]);

  // 10-channel packing (bps=2 interleaved low/high bytes via formatBinBytes)
  const chans10 = Array.from({ length: 10 }, (_, k) => ({
    name: `D${k}`,
    bits: new Uint8Array([k === 0 || k === 9 ? 1 : 0, k === 7 || k === 8 ? 1 : 0]),
  }));
  const packed10 = packLogicSamples(chans10, 2_000_000, 100);
  assert.equal(packed10.bps, 2);
  assert.equal(packed10.n, 2);
  assert.deepEqual([...packed10.bytes], [0x01, 0x02, 0x80, 0x01]);
}

// 3. Wave 3-F1 source wiring checks: cmds-data.js + logic-analyzer.js + lazy files-page.js
{
  const [mainSrc, logicSrc, filesPageSrc, html] = await Promise.all([
    read("src/main.js"),
    read("src/logic-analyzer.js"),
    read("src/files-page.js"),
    read("index.html"),
  ]);

  // 3a) Quick commands & Quick send wire all 4 cmds-data.js exports lazily (no static import in main.js)
  assert.equal(/import\s+[^;]*from\s+["']\.\/cmds-data\.js["']/.test(mainSrc), false, "cmds-data.js must remain lazy");
  assert.match(mainSrc, /createCommandSaver/);
  assert.match(mainSrc, /fillCommand/);
  assert.match(mainSrc, /confirmCommandSend/);
  assert.match(mainSrc, /normalizeQuickHex/);

  // 3b) Files page & files-guard.js are dynamically lazy-loaded (not statically imported in main.js)
  assert.equal(/import\s+[^;]*from\s+["']\.\/files-guard\.js["']/.test(mainSrc), false, "files-guard.js must not be static in main.js");
  assert.match(mainSrc, /import\(["']\.\/files-page\.js["']\)/);
  assert.match(filesPageSrc, /from "\.\/files-guard\.js"/);

  // 3c) Logic analyzer uses parseBinBytes / formatBinBytes & passes requestId + logic_cancel + dataVer/rate freshness + dropdown restore
  assert.match(logicSrc, /parseBinBytes/);
  assert.match(logicSrc, /formatBinBytes/);
  assert.match(logicSrc, /invoke\("logic_devices",\s*\{\s*requestId:/);
  assert.match(logicSrc, /invoke\("logic_capture",\s*\{[^}]*requestId:/);
  assert.match(logicSrc, /invoke\("dsview_decode",\s*\{[\s\S]{0,360}requestId:/);
  assert.match(logicSrc, /invokeFn\("logic_cancel",\s*\{\s*kind,\s*requestId:/);
  assert.match(logicSrc, /function bumpLogicDataVer\(\)/);
  assert.match(logicSrc, /laReqCtrl\.isFresh\("capture"/);
  assert.match(logicSrc, /laReqCtrl\.isFresh\("decode"/);
  assert.match(logicSrc, /renderLaDevOptions\(sel,\s*laDevs,\s*laDevLastSelected\)/);
  assert.match(logicSrc, /laReqCtrl\.claimCancelRestore\("scan",/);
  assert.match(html, /id="la-dev-cancel"/);
  assert.match(html, /id="la-dsv-cancel"/);

  // 3d) R2 (#416): fillCmdIntoTx captures & verifies (slotId, epoch, draftSeq, value) before fill AND on Undo
  assert.match(mainSrc, /const beforeCtx = captureTxFillContext\(txEl\);[\s\S]{0,200}matchesTxFillContext\(beforeCtx,\s*txEl\)/);
  assert.match(mainSrc, /const filledCtx = captureTxFillContext\(txEl\);[\s\S]{0,360}if \(!matchesTxFillContext\(filledCtx,\s*txEl\)\) return;/);
  assert.match(mainSrc, /restoreRuntime:\s*\(tab\)\s*=>\s*\{\s*txDraftSeq \+= 1;/);

  // 3e) R2/R3 (#416/#430): Files cold-load proxy cancels replay on visitGen/editGen/tab/mode/target drift
  const baseSnap = { tab: "files", visitGen: 1, editGen: 0, mode: "serial", target: "COM5|115200", tftpTarget: "D:\\tftp|69|false" };
  assert.equal(shouldReplayFilesColdAction(baseSnap, { ...baseSnap }), true);
  assert.equal(shouldReplayFilesColdAction(baseSnap, { ...baseSnap, tab: "link" }), false, "tab switch must cancel replay");
  assert.equal(shouldReplayFilesColdAction(baseSnap, { ...baseSnap, visitGen: 3 }), false, "leave+return visitGen bump must cancel replay");
  assert.equal(shouldReplayFilesColdAction(baseSnap, { ...baseSnap, editGen: 2 }), false, "subsequent editGen bump must cancel replay");
  assert.equal(shouldReplayFilesColdAction(baseSnap, { ...baseSnap, mode: "ftp", target: "10.0.0.99|21|root" }), false, "restored FTP pref must cancel serial click replay");
  assert.equal(shouldReplayFilesColdAction(baseSnap, { ...baseSnap, target: "COM7|115200" }), false, "target drift must cancel replay");
  assert.equal(shouldReplayFilesColdAction(baseSnap, { ...baseSnap, tftpTarget: "D:\\tftp|69|true" }), false, "TFTP target drift must cancel replay");
  assert.equal(shouldReplayFilesColdChange({ tab: "files", visitGen: 1, ctrlGen: 2 }, { tab: "files", visitGen: 1, ctrlGen: 2 }), true);
  assert.equal(shouldReplayFilesColdChange({ tab: "files", visitGen: 1, ctrlGen: 2 }, { tab: "files", visitGen: 1, ctrlGen: 4 }), false, "superseded change(A) must not overwrite B");
  assert.equal(shouldReplayFilesColdChange({ tab: "files", visitGen: 1, ctrlGen: 2 }, { tab: "files", visitGen: 3, ctrlGen: 2 }), false, "change across leave+return must not replay");
  assert.equal(shouldRunFilesOnShow(1, 1, "files"), true);
  assert.equal(shouldRunFilesOnShow(1, 2, "link"), false, "leaving files before load must skip onShow");
  assert.equal(shouldRunFilesOnShow(1, 3, "files"), false, "stale visitGen must skip duplicate onShow");
  assert.match(mainSrc, /canReplayColdAction\?\.\(beforeSnap,\s*readFilesColdSnap\(\)\)/);
  assert.match(mainSrc, /canReplayColdChange\?\.\(/);
  assert.match(mainSrc, /canRunColdOnShow\?\.\(visitGen,\s*filesVisitGen,/);
  assert.match(mainSrc, /userEditedIds:\s*filesUserEditedIds/);
  assert.match(filesPageSrc, /applyFilesPrefs\(/);
  assert.match(filesPageSrc, /tftpSrvCtrl\.onExternalState\(ev\.payload\)/);
}

// 3g. R3 (#430 & #432): Real async cold-load queue + atomic FTP/TFTP preference restore over HTML defaults
{
  const mkEl = (id, init = {}) => {
    const el = {
      id,
      value: init.value ?? "",
      checked: Boolean(init.checked),
      hidden: Boolean(init.hidden),
      disabled: false,
      textContent: "",
      className: "",
      dataset: {},
      classList: { toggle() {} },
      setAttribute() {},
      removeAttribute() {},
      appendChild() {},
      addEventListener() {},
      click() { this.onclick?.(); },
      dispatchEvent(ev) {
        if (ev?.type === "change") this.onchange?.(ev);
      },
    };
    return el;
  };
  const makeHarness = ({ storageInit = {}, userEditedIds = new Set() } = {}) => {
    const store = new Map(Object.entries(storageInit));
    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    };
    const els = {
      "fl-mode": mkEl("fl-mode", { value: "serial" }),
      "fl-net-host": mkEl("fl-net-host", { value: "192.168.1.100" }),
      "fl-net-port": mkEl("fl-net-port", { value: "" }),
      "fl-net-user": mkEl("fl-net-user", { value: "" }),
      "fl-net-pass": mkEl("fl-net-pass", { value: "" }),
      "fl-ports": mkEl("fl-ports", { value: "COM5" }),
      "fl-baud": mkEl("fl-baud", { value: "115200" }),
      "fl-host": mkEl("fl-host", { value: "192.168.1.100" }),
      "fl-port": mkEl("fl-port", { value: "6666" }),
      "fl-dir": mkEl("fl-dir", { value: "/" }),
      "fl-items": mkEl("fl-items"),
      "fl-state": mkEl("fl-state"),
      "fl-open": mkEl("fl-open"),
      "fl-close": mkEl("fl-close"),
      "fl-tftp-root": mkEl("fl-tftp-root", { value: "" }),
      "fl-tftp-port": mkEl("fl-tftp-port", { value: "69" }),
      "fl-tftp-write": mkEl("fl-tftp-write", { checked: false }),
      "fl-tftp-write-warn": mkEl("fl-tftp-write-warn", { hidden: true }),
      "fl-tftp-state": mkEl("fl-tftp-state"),
      "fl-tftp-go": mkEl("fl-tftp-go"),
      "fl-tftp-stop": mkEl("fl-tftp-stop"),
      "mode": mkEl("mode", { value: "serial" }),
      "ports": mkEl("ports", { value: "" }),
      "baud": mkEl("baud", { value: "" }),
      "tcp-client-host": mkEl("tcp-client-host", { value: "" }),
      "tcp-client-port": mkEl("tcp-client-port", { value: "" }),
    };
    const calls = { invoke: [], doOpen: 0, switchPane: [] };
    const api = createFilesPage({
      $: (id) => els[id] || null,
      invoke: async (cmd, args) => {
        calls.invoke.push({ cmd, args });
        if (cmd === "device_list") return [];
        if (cmd === "netfs_open") return { id: 9, label: "FTP" };
        return {};
      },
      listen: null,
      readFile: async () => new Uint8Array(),
      dlgOpen: async () => null,
      dlgSave: async () => null,
      toast: () => {},
      notify: () => {},
      en: (s) => s,
      agDialog: async () => ({ ok: false }),
      agConfirm: async () => false,
      hex8: () => "00000000",
      switchMode: () => {},
      switchPaneMode: (pane, mode) => calls.switchPane.push({ pane, mode }),
      syncPaneCtl: () => {},
      setCurrentBaud: () => {},
      doOpen: async () => { calls.doOpen += 1; },
      doClose: async () => {},
      refreshPorts: () => {},
      refreshStats: async () => {},
      initialMainConnected: false,
      userEditedIds,
    });
    return {
      els,
      calls,
      api,
      restoreStorage: () => { globalThis.localStorage = prevStorage; },
    };
  };

  // Case 1 (#432): Reload with pre-seeded kdock_fl_net & kdock_tftp overwrites HTML defaults ("192.168.1.100", "69")
  {
    const h = makeHarness({
      storageInit: {
        kdock_fl_net: JSON.stringify({ proto: "ftp", host: "10.20.30.40", port: "2121", user: "ops" }),
        kdock_tftp: JSON.stringify({ root: "D:\\fw", port: 6969, write: true }),
      },
    });
    try {
      assert.equal(h.els["fl-mode"].value, "ftp");
      assert.equal(h.els["fl-net-host"].value, "10.20.30.40", "must restore saved FTP host over HTML default 192.168.1.100");
      assert.equal(h.els["fl-net-port"].value, "2121");
      assert.equal(h.els["fl-net-user"].value, "ops");
      assert.deepEqual(h.calls.switchPane.at(-1), { pane: "fl", mode: "ftp" });
      assert.equal(h.els["fl-tftp-root"].value, "D:\\fw");
      assert.equal(h.els["fl-tftp-port"].value, "6969", "must restore saved TFTP port over HTML default 69");
      assert.equal(h.els["fl-tftp-write"].checked, true);
      assert.equal(h.els["fl-tftp-write-warn"].hidden, false, "restored write=true must show security notice");
    } finally {
      h.restoreStorage();
    }
  }

  // Case 2 (#432): Atomic group guard — user cold-load edit on net group prevents mixing old server port/user
  {
    const els = {
      mode: { value: "ftp" },
      netHost: { value: "172.16.0.9" },
      netPort: { value: "" },
      netUser: { value: "" },
      tftpRoot: { value: "" },
      tftpPort: { value: "69" },
      tftpWrite: { checked: false },
    };
    const switched = [];
    applyFilesPrefs({
      netPrefs: { proto: "ftp", host: "10.20.30.40", port: "2121", user: "ops" },
      tftpPrefs: { root: "D:\\fw", port: 6969, write: true },
      els,
      userEditedIds: new Set(["fl-mode", "fl-net-host"]),
      switchPaneMode: (p, m) => switched.push([p, m]),
    });
    assert.equal(els.netHost.value, "172.16.0.9");
    assert.equal(els.netPort.value, "", "must not mix old server port into edited net group");
    assert.equal(els.netUser.value, "", "must not mix old server user into edited net group");
    assert.deepEqual(switched, [["fl", "ftp"]]);
    // Unedited TFTP group still restores cleanly
    assert.equal(els.tftpRoot.value, "D:\\fw");
    assert.equal(els.tftpPort.value, "6969");
    assert.equal(els.tftpWrite.checked, true);
  }

  // Case 3 (#430): Async cold-load queues — (a) click Connect -> leave -> return => 0 connects & 1 onShow;
  //                (b) leave before load => 0 device_list;
  //                (c) select A -> click Connect -> change B => 0 connects & change(A) does not revert B
  {
    const runColdScenario = async (steps) => {
      let currentTab = "link";
      let visitGen = 0;
      let editGen = 0;
      const userEdited = new Set();
      const ctrlGen = new Map();
      let resolveLoad;
      const loadP = new Promise((r) => { resolveLoad = r; });
      const harness = {
        h: null,
        els: {
          "fl-mode": { value: "serial" },
          "fl-net-host": { value: "192.168.1.100" },
          "fl-net-port": { value: "" },
          "fl-net-user": { value: "" },
          "fl-ports": { value: "COM5" },
          "fl-baud": { value: "115200" },
          "fl-tftp-root": { value: "" },
          "fl-tftp-port": { value: "69" },
          "fl-tftp-write": { checked: false },
        },
      };
      const readSnap = () => {
        const mode = harness.h ? harness.h.els["fl-mode"].value : harness.els["fl-mode"].value;
        const e = harness.h ? harness.h.els : harness.els;
        return Object.freeze({
          tab: currentTab,
          visitGen,
          editGen,
          mode,
          target: mode === "serial"
            ? `${e["fl-ports"].value}|${e["fl-baud"].value}`
            : `${e["fl-net-host"].value}|${e["fl-net-port"].value}|${e["fl-net-user"].value}`,
          tftpTarget: `${e["fl-tftp-root"].value}|${e["fl-tftp-port"].value}|${Boolean(e["fl-tftp-write"].checked)}`,
        });
      };
      const queued = [];
      const showTab = (next) => {
        const prev = currentTab;
        if (prev === "files" || next === "files") visitGen += 1;
        currentTab = next;
        if (next === "files") {
          const myVisit = visitGen;
          queued.push(loadP.then((api) => {
            if (!api.canRunColdOnShow(myVisit, visitGen, currentTab)) return;
            api.onShow();
          }));
        }
      };
      const coldClick = (btnId) => {
        const before = readSnap();
        queued.push(loadP.then((api) => {
          if (!api.canReplayColdAction(before, readSnap())) return;
          harness.h.els[btnId]?.click();
        }));
      };
      const coldChange = (ctlId, val) => {
        harness.els[ctlId].value = val;
        editGen += 1;
        userEdited.add(ctlId);
        ctrlGen.set(ctlId, editGen);
        const myVisit = visitGen;
        const myCtrl = editGen;
        queued.push(loadP.then((api) => {
          const ok = api.canReplayColdChange(
            { tab: "files", visitGen: myVisit, ctrlGen: myCtrl },
            { tab: currentTab, visitGen, ctrlGen: ctrlGen.get(ctlId) || 0 },
          );
          if (!ok) return;
          const target = harness.h.els[ctlId];
          target.value = val;
          target.dispatchEvent({ type: "change" });
        }));
      };
      const finishLoad = async () => {
        harness.h = makeHarness({ userEditedIds: userEdited });
        // Sync any cold-load DOM values the user entered before module finished loading
        for (const id of userEdited) {
          if (harness.h.els[id]) harness.h.els[id].value = harness.els[id].value;
        }
        resolveLoad(harness.h.api);
        await Promise.all(queued);
      };
      try {
        await steps({ showTab, coldClick, coldChange, finishLoad, harness });
      } finally {
        harness.h?.restoreStorage();
      }
    };

    // 3a) Click Connect -> leave -> return => 0 connects, only latest visit runs onShow (1 device_list)
    await runColdScenario(async ({ showTab, coldClick, finishLoad, harness }) => {
      showTab("files");
      coldClick("fl-open");
      showTab("link");
      showTab("files");
      await finishLoad();
      assert.equal(harness.h.calls.doOpen, 0, "click Connect before leave+return must NOT replay");
      assert.equal(harness.h.calls.invoke.filter((x) => x.cmd === "netfs_open").length, 0);
      assert.equal(harness.h.calls.invoke.filter((x) => x.cmd === "device_list").length, 1, "only latest files visit should run onShow");
    });

    // 3b) Enter files -> leave before load completes => 0 onShow / 0 device_list
    await runColdScenario(async ({ showTab, finishLoad, harness }) => {
      showTab("files");
      showTab("link");
      await finishLoad();
      assert.equal(harness.h.calls.invoke.filter((x) => x.cmd === "device_list").length, 0, "leaving before load must run 0 device_list");
    });

    // 3c) Select A ("ftp") -> click Connect -> change B ("tftp") => 0 connects & change(A) does NOT overwrite B
    await runColdScenario(async ({ showTab, coldClick, coldChange, finishLoad, harness }) => {
      showTab("files");
      coldChange("fl-mode", "ftp");
      coldClick("fl-open");
      coldChange("fl-mode", "tftp");
      await finishLoad();
      assert.equal(harness.h.calls.doOpen, 0, "click Connect before later edit B must NOT replay");
      assert.equal(harness.h.calls.invoke.filter((x) => x.cmd === "netfs_open").length, 0);
      assert.equal(harness.h.els["fl-mode"].value, "tftp", "stale change(A) must NOT overwrite latest edit B");
    });
  }
}

// 3f. R2 (#416): TFTP external tftp://state unified authoritative state (out-of-order stop, cold running sync, stop-failed warning)
{
  const invokes = [];
  const states = [];
  const warns = [];
  let form = { root: "D:\\tftp", port: 69, allowWrite: true };
  let failStop = false;
  const tftp = createTftpServerController({
    invoke: async (cmd, args) => {
      invokes.push({ cmd, args });
      if (cmd === "tftp_server_start") return { port: args.port, root: args.root };
      if (cmd === "tftp_server_stop" && failStop) throw new Error("stop busy");
      return { ok: true };
    },
    confirm: async () => true,
    readSnapshot: () => ({ ...form }),
    onState: (txt, cls, runningFlag) => states.push({ txt, cls, runningFlag }),
    onWarnSync: (show) => warns.push(show),
  });

  // Case 1: Delayed `running:false` from previous stop A arriving AFTER fresh start B MUST NOT disable Stop!
  assert.equal((await tftp.start()).ok, true);
  assert.equal((await tftp.stop()).ok, true);
  assert.equal((await tftp.start()).ok, true);
  const lateStop = tftp.onExternalState({ running: false, port: 69, root: "D:\\tftp" });
  assert.equal(lateStop.ignored, true, "delayed running:false from previous stop must be ignored");
  assert.equal(tftp.isRunning(), true);
  assert.equal(states.at(-1).runningFlag, true, "Stop button must remain enabled");

  // Case 2: Stop fails while allowWrite unchecked -> duplicate `running:true` MUST preserve warning & stop-failed state!
  form.allowWrite = false;
  failStop = true;
  const stopFailRes = await tftp.stop();
  failStop = false;
  assert.equal(stopFailRes.ok, false);
  assert.equal(tftp.isRunning(), true);
  assert.equal(warns.at(-1), true, "warning must stay visible while running snapshot still allows write");
  const dupRunning = tftp.onExternalState({ running: true, port: 69, root: "D:\\tftp" });
  assert.equal(dupRunning.applied, true);
  assert.equal(warns.at(-1), true, "duplicate running:true after stop failure must NOT hide write warning");
  assert.match(states.at(-1).txt, /停止失败/, "duplicate running:true must preserve stop-failed status text");
  assert.equal(states.at(-1).runningFlag, true);
  assert.equal((await tftp.stop()).ok, true);

  // Case 3: Cold external `running:true` updates authoritative state so Stop triggers real tftp_server_stop IPC!
  const stopCountBefore = invokes.filter((x) => x.cmd === "tftp_server_stop").length;
  tftp.onExternalState({ running: true, port: 6969, root: "D:\\ext", allowWrite: true });
  assert.equal(tftp.isRunning(), true);
  assert.equal(warns.at(-1), true);
  assert.equal((await tftp.stop()).ok, true);
  assert.equal(invokes.filter((x) => x.cmd === "tftp_server_stop").length, stopCountBefore + 1, "Stop after external running:true must invoke real tftp_server_stop IPC");
}

// 4. package.json registers EVERY tests/*.unit.mjs script and preserves application version
{
  const pkg = JSON.parse(await read("package.json"));
  const scripts = Object.values(pkg.scripts || {});
  const unitFiles = (await readdir(resolve(root, "tests")))
    .filter((f) => f.endsWith(".unit.mjs"))
    .sort();
  assert.ok(unitFiles.length >= 36, `expected >= 36 unit test files, got ${unitFiles.length}`);
  const missing = unitFiles.filter((f) => !scripts.some((cmd) => cmd.includes(`tests/${f}`)));
  assert.deepEqual(missing, [], `Unregistered unit tests in package.json scripts: ${missing.join(", ")}`);
}

// 5. Initial bundle budget slimming check: initial <= 650 kB & files-page.js emitted as lazy chunk
{
  const manifest = JSON.parse(await read("dist/.vite/manifest.json"));
  const filesChunk = Object.entries(manifest).find(([k]) => k.includes("src/files-page.js"));
  assert.ok(filesChunk && filesChunk[1]?.isDynamicEntry, "src/files-page.js must be emitted as a lazy chunk");
  const budget = JSON.parse(execFileSync(process.execPath, [resolve(root, "tests/bundle-budget.unit.mjs")], { encoding: "utf8" }));
  assert.equal(budget.ok, true);
  assert.ok(budget.initial.kb <= 650, `Wave 3 initial JS budget exceeded: ${budget.initial.kb} kB > 650 kB`);
}

// 6. Phase 4 P4-UI R1+R2 (#447/#477): Flash manual/auto separation & ROM raw inputs,
//    prefs serialized coalescing A->B->A + failure retry, transfer-tabs close archive failure & retry-closes-tab,
//    ADB raw code/mDNS ambiguity, allowlist-only MCP summary, Env gen guard, CmdTable rollback, 427x240 & light contrast
{
  // 6a) Flash reconcileFlashToolDetection: auto paths stay strictly in autoCfg (never pollute persisted manualCfg),
  //     uninstalled auto paths (including openocd scripts) clear immediately, manual paths stay intact,
  //     and `python -m esptool` fallback stays unblocked!
  const rec = reconcileFlashToolDetection({
    manualCfg: {
      openocd: "C:\\auto\\openocd.exe",
      openocd_scripts: "C:\\auto\\scripts",
      jlink: "D:\\manual\\JLink.exe",
      esptool: "C:\\auto\\esptool.exe",
      stm32cli: "",
      pyocd: "",
      wchlink: "",
      aurix: "",
      extra: "",
    },
    manualFlags: { jlink: true },
    detected: {
      openocd: { found: false, exe: "", scripts: "" },
      jlink: { found: false, exe: "" },
      esptool: { found: false, exe: "" },
      pyocd: { found: true, exe: "C:\\auto\\pyocd.exe", from: "scan" },
    },
  });
  assert.equal(rec.cfg.openocd, "", "uninstalled auto openocd path must be cleared");
  assert.equal(rec.cfg.openocd_scripts, "", "missing auto openocd scripts path must be cleared");
  assert.equal(rec.cfg.esptool, "", "uninstalled auto esptool path must be cleared");
  assert.equal(rec.manualCfg.esptool, "", "persisted manualCfg must clear legacy auto esptool path");
  assert.equal(rec.autoCfg.pyocd, "C:\\auto\\pyocd.exe", "auto-detected pyocd stays in autoCfg");
  assert.equal(rec.manualCfg.pyocd, "", "auto-detected pyocd must NEVER be saved into persisted manualCfg");
  assert.equal(rec.cfg.jlink, "D:\\manual\\JLink.exe", "user-configured manual path must be preserved");
  assert.equal(rec.manualCfg.jlink, "D:\\manual\\JLink.exe");
  assert.equal(rec.esptoolAvailable, false);
  const espPrepared = prepareRomFlash(
    { tool: "esprom", action: "flash", port: "COM7", baud: "460800", file: "D:\\fw\\app.bin", addr: "0x0" },
    { exe: rec.cfg.esptool, esptoolAvailable: rec.esptoolAvailable, occupiedPorts: [] },
  );
  assert.equal(espPrepared.exe, "python", "clearing dead esptool cache must fall back to python -m esptool");
  assert.equal(espPrepared.args[0], "-m");
  assert.equal(espPrepared.args[1], "esptool");
  // Raw baud "0" MUST be rejected by prepareRomFlash (never silently coerced to 460800)!
  assert.throws(
    () => prepareRomFlash({ tool: "esprom", action: "flash", port: "COM7", baud: "0", file: "D:\\fw\\app.bin", addr: "0x0" }, { exe: "", esptoolAvailable: false }),
    /波特率|baud/i,
  );
  assert.throws(
    () => prepareRomFlash({ tool: "stm32uart", action: "flash", port: "COM7", baud: "0", file: "D:\\fw\\app.bin", addr: "0x08000000" }, { exe: "" }),
    /波特率|baud/i,
  );

  // 6b) transfer-prefs createPrefsStore: load error / corrupt payload never overwrites disk;
  //     failed save retries cleanly; delayed A -> B -> A serialized coalescing NEVER drops return to A!
  {
    const mem = new Map();
    const fakeStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
    };
    let setCalls = 0;
    const loadErrors = [];
    const saveErrors = [];
    let getMode = "throw";
    let failSave = true;
    const makeStore = (customInvoke = null) => createPrefsStore({
      invoke: customInvoke || (async (cmd) => {
        if (cmd === "ui_prefs_get") {
          if (getMode === "throw") throw new Error("disk read failed");
          if (getMode === "corrupt") return ["not-an-object"];
          return {};
        }
        if (cmd === "ui_prefs_set") {
          setCalls += 1;
          if (failSave) throw new Error("disk full");
          return null;
        }
        return null;
      }),
      getLang: () => "zh",
      getBaud: () => 115200,
      uiFontCustomPrefix: "custom:",
      sanitizeUiFontName: (x) => x,
      applyTheme: () => {},
      applyScheme: () => {},
      applyLang: () => {},
      applyUiScale: () => {},
      syncUiScaleControls: () => {},
      onLoadError: (e) => loadErrors.push(String(e)),
      onSaveError: (e) => saveErrors.push(String(e)),
      storage: fakeStorage,
      doc: null,
    });
    const sErr = makeStore();
    assert.equal(await sErr.load(), false);
    assert.equal(loadErrors.length, 1);
    assert.equal(await sErr.save(), false);
    assert.equal(setCalls, 0, "read error must never trigger ui_prefs_set overwrite");

    getMode = "corrupt";
    const sCorrupt = makeStore();
    assert.equal(await sCorrupt.load(), false);
    assert.equal(loadErrors.length, 2);
    assert.equal(setCalls, 0, "corrupted ui_prefs_get payload must never overwrite disk");

    getMode = "empty";
    const sRetry = makeStore();
    assert.equal(await sRetry.load(), true);
    assert.equal(setCalls, 1);
    assert.equal(saveErrors.length, 1, "initial save failure must invoke onSaveError");
    failSave = false;
    assert.equal(await sRetry.save(), true);
    assert.equal(setCalls, 2, "failed save must NOT lock out retry via stale lastKey");
    assert.equal(await sRetry.save(), true);
    assert.equal(setCalls, 2, "successful save must update lastKey and deduplicate identical save");

    // Delayed A -> B -> A race: B in-flight while user reverts to A -> must NOT deduplicate against A,
    // must serialize B then flush A so final disk state is A!
    const writes = [];
    const deferredWrites = [];
    mem.set("kdock_theme", "dark"); // state A
    const sRace = makeStore((cmd, args) => {
      if (cmd === "ui_prefs_get") return Promise.resolve({ theme: "dark", prefsVersion: 2 });
      if (cmd === "ui_prefs_set") {
        writes.push(args.prefs.theme);
        return new Promise((resolve) => deferredWrites.push(resolve));
      }
      return Promise.resolve(null);
    });
    await sRace.load();
    assert.equal(writes.length, 0);
    // Change A -> B and start write B (in-flight!)
    mem.set("kdock_theme", "light");
    const pB = sRace.save();
    assert.deepEqual(writes, ["light"], "write B must start immediately");
    // While B is STILL in-flight, revert B -> A and call save()!
    mem.set("kdock_theme", "dark");
    const pA = sRace.save();
    assert.deepEqual(writes, ["light"], "write A must wait for in-flight write B (strict serialization)");
    // Complete write B -> store must immediately flush latest snapshot A!
    deferredWrites.shift()();
    assert.equal(await pB, true);
    assert.deepEqual(writes, ["light", "dark"], "A -> B -> A must flush final A after B completes");
    deferredWrites.shift()();
    assert.equal(await pA, true);
    assert.equal(writes.at(-1), "dark", "final persisted disk state must be A (dark)");

    // Smoke-Fix (#522): queued save() while inFlight MUST capture snapshot synchronously at call time,
    // so clearing localStorage before flushNext() runs NEVER overwrites native prefs with themeStudio:null!
    const snapWrites = [];
    const snapDeferred = [];
    mem.clear();
    mem.set("kdock_theme", "dark");
    mem.set("kdock_theme_studio", JSON.stringify({ scene: "meadow", logTransparency: 30 }));
    const sSnap = makeStore((cmd, args) => {
      if (cmd === "ui_prefs_get") return Promise.resolve({ theme: "dark", prefsVersion: 2, themeStudio: { scene: "meadow", logTransparency: 30 } });
      if (cmd === "ui_prefs_set") {
        snapWrites.push(structuredClone(args.prefs));
        return new Promise((resolve) => snapDeferred.push(resolve));
      }
      return Promise.resolve(null);
    });
    await sSnap.load();
    mem.set("kdock_theme_studio", JSON.stringify({ scene: "meadow", logTransparency: 55 }));
    const p1 = sSnap.save();
    mem.set("kdock_theme_studio", JSON.stringify({ scene: "meadow", logTransparency: 75 }));
    const p2 = sSnap.save();
    // Simulate test clearing localStorage immediately after slider changes before in-flight write resolves
    mem.clear();
    snapDeferred.shift()();
    assert.equal(await p1, true);
    assert.equal(snapWrites.length, 2, "queued snapshot must flush after first write resolves");
    assert.deepEqual(
      snapWrites[1].themeStudio,
      { scene: "meadow", logTransparency: 75 },
      "queued save() must write the synchronously captured themeStudio snapshot, NOT null from cleared storage",
    );
    snapDeferred.shift()();
    assert.equal(await p2, true);
  }

  // 6c) transfer-tabs closeTab: distinguishes skipped (no archive dir) vs archive failure;
  //     on archive failure keeps original tab/slot/logs alive, retry bound to original tab closes ONLY after retry succeeds!
  {
    const mem = new Map();
    const fakeStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    };
    const mkDomEl = (id, val = "") => ({
      id,
      value: val,
      checked: false,
      hidden: false,
      textContent: "",
      innerHTML: "",
      options: [],
      dataset: {},
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {},
      removeAttribute() {},
      appendChild() {},
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    });
    const domMap = {
      "xfer-tabs": mkDomEl("xfer-tabs"),
      "sess-dir": mkDomEl("sess-dir", "D:\\Logs"),
      "sess-path-tpl": mkDomEl("sess-path-tpl", "{root}/KDock-Sessions/{target}"),
      "fl-save-dir": mkDomEl("fl-save-dir", "D:\\Logs"),
      "ports": mkDomEl("ports", "COM5"),
    };
    const fakeDoc = {
      getElementById: (id) => domMap[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => mkDomEl("tmp"),
      createDocumentFragment: () => mkDomEl("frag"),
      body: mkDomEl("body"),
      addEventListener() {},
      removeEventListener() {},
    };
    let failArchive = true;
    let archiveCalls = 0;
    const removedSlots = [];
    const afterCloseEvents = [];
    const archiveErrors = [];
    const bridge = await createTransferTabsBridge({
      invoke: async (cmd, args) => {
        if (cmd === "sync_session_archive") {
          archiveCalls += 1;
          if (failArchive) throw new Error("archive disk full");
          return "D:\\Logs\\KDock-Sessions\\COM5\\session_ok";
        }
        if (cmd === "main_slot_remove") {
          removedSlots.push(args.slotId);
          return null;
        }
        return null;
      },
      prefsMod: prefsModForTabs,
      doc: fakeDoc,
      storage: fakeStorage,
      en: (s) => s,
      getBaud: () => 115200,
      getMode: () => "serial",
      getRxMode: () => "text",
      fmtTs: () => "",
      decodeEntry: () => "",
      applyHooks: () => ({ setBaud() {}, setRxMode() {} }),
      captureRuntime: () => ({}),
      restoreRuntime: () => {},
      ensureMissingPort: () => {},
      onAfterCloseSlot: (slotId, opts) => afterCloseEvents.push({ slotId, aborted: Boolean(opts?.aborted) }),
      onArchiveError: (info) => archiveErrors.push(info),
    });
    // Create a second link tab with real log entries and close it while archive fails!
    const tab2 = bridge.manager.addLinkTab({ activate: false });
    tab2.rxBuffer = [{ text: "important device log line" }];
    tab2.archiveStamp = "2026-12-23_19-00-00";
    const closeFail = await bridge.closeTab(tab2.key);
    assert.equal(closeFail.ok, false);
    assert.equal(closeFail.reason, "archive-failed");
    assert.equal(archiveCalls, 1);
    assert.deepEqual(removedSlots, [], "failed archive on close must NOT remove backend slot");
    assert.equal(bridge.manager.getTabByKey(tab2.key), tab2, "failed archive must keep original tab open");
    assert.equal(tab2.rxBuffer.length, 1, "failed archive must preserve tab logs");
    assert.equal(tab2.archiveStamp, "2026-12-23_19-00-00", "failed close must preserve archiveStamp for retry");
    assert.deepEqual(afterCloseEvents.at(-1), { slotId: tab2.id, aborted: true }, "aborted close must signal aborted:true");
    assert.equal(archiveErrors.length, 1);

    // R3: If user clears archive dir before clicking retry, retry MUST NOT treat "skipped" as success or close slot!
    domMap["sess-dir"].value = "";
    domMap["fl-save-dir"].value = "";
    if (tab2.prefs) tab2.prefs.sessDir = "";
    const retrySkippedRes = await archiveErrors[0].retry();
    assert.equal(retrySkippedRes.ok, false, "archive retry with cleared dir must NOT succeed");
    assert.equal(retrySkippedRes.reason, "archive-skipped");
    assert.equal(retrySkippedRes.status, "skipped");
    assert.deepEqual(removedSlots, [], "skipped retry must NOT remove backend slot");
    assert.equal(bridge.manager.getTabByKey(tab2.key), tab2, "skipped retry must keep tab2 open");
    assert.equal(tab2.rxBuffer.length, 1, "skipped retry must preserve logs");
    assert.equal(tab2.archiveStamp, "2026-12-23_19-00-00", "skipped retry must preserve archiveStamp");

    // Restore dir and retry again -> status:"ok" -> archives AND closes tab2 cleanly!
    domMap["sess-dir"].value = "D:\\Logs";
    domMap["fl-save-dir"].value = "D:\\Logs";
    if (tab2.prefs) tab2.prefs.sessDir = "D:\\Logs";
    failArchive = false;
    const retryCloseRes = await archiveErrors[0].retry();
    assert.equal(retryCloseRes.ok, true);
    assert.equal(archiveCalls, 2);
    assert.deepEqual(removedSlots, [tab2.id], "successful retry must remove slot");
    assert.equal(bridge.manager.getTabByKey(tab2.key), null, "successful retry must close original tab");
    assert.deepEqual(afterCloseEvents.at(-1), { slotId: tab2.id, aborted: false });

    // Normal close with no archive dir configured ("无需归档") -> returns status:"skipped" and closes tab cleanly!
    domMap["sess-dir"].value = "";
    domMap["fl-save-dir"].value = "";
    const tab3 = bridge.manager.addLinkTab({ activate: false });
    if (tab3.prefs) tab3.prefs.sessDir = "";
    const skippedRes = await bridge.flushArchive(tab3.id, false);
    assert.equal(skippedRes.ok, true);
    assert.equal(skippedRes.status, "skipped");
    const closeSkipped = await bridge.closeTab(tab3.key);
    assert.equal(closeSkipped.ok, true);
    assert.equal(bridge.manager.getTabByKey(tab3.key), null, "tab with no archive dir must close cleanly");
  }

  // 6d) R3 Behavioral: Legacy kdock_flash_tools cache ignores un-flagged auto paths + initial scan fail + manual edit exits "检测中…"
  {
    const loaded = loadFlashManualConfig(
      { esptool: "C:\\legacy\\esptool.exe", openocd: "C:\\user\\openocd.exe", openocd_scripts: "C:\\legacy\\scripts", extra: "--fast" },
      { openocd: true },
    );
    assert.equal(loaded.manualCfg.esptool, "", "legacy un-flagged esptool cache must NOT enter manualCfg");
    assert.equal(loaded.manualCfg.openocd_scripts, "", "legacy un-flagged scripts cache must NOT enter manualCfg");
    assert.equal(loaded.manualCfg.openocd, "C:\\user\\openocd.exe", "explicit manual flag must be preserved");
    assert.equal(loaded.manualCfg.extra, "--fast", "extra args must always be preserved");
    assert.deepEqual(loaded.manualFlags, { openocd: true });

    // Real createFlashPage with legacy cache + failed initial scan + manual input cancelling in-flight detect
    const prevLS = globalThis.localStorage;
    const prevDoc = globalThis.document;
    const lsMap = new Map([
      ["kdock_flash_tools", JSON.stringify({ esptool: "C:\\legacy\\esptool.exe", extra: "--fast" })],
    ]);
    globalThis.localStorage = {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
    };
    globalThis.document = {
      documentElement: { dataset: { lang: "zh" } },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const flEls = new Map();
    const mkFlEl = (id, val = "") => {
      const el = {
        id,
        value: val,
        textContent: "",
        innerHTML: "",
        hidden: false,
        disabled: false,
        checked: false,
        dataset: {},
        style: {},
        options: [],
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        addEventListener() {},
        focus() {},
        select() {},
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      flEls.set(id, el);
      return el;
    };
    const $fl = (id) => flEls.get(id) || mkFlEl(id);
    mkFlEl("fl-tool", "esprom");
    mkFlEl("fl-tool-state", "—");
    const detectOverrides = [];
    let detectMode = "fail";
    let pendingDetectResolve = null;
    try {
      createFlashPage({
        $: $fl,
        invoke: async (cmd, args) => {
          if (cmd === "flash_tools") {
            detectOverrides.push({ ...(args?.overrides || {}) });
            if (detectMode === "fail") throw new Error("initial probe failed");
            return await new Promise((resolve) => { pendingDetectResolve = resolve; });
          }
          if (cmd === "list_ports") return [];
          if (cmd === "cmsis_probe_detail") return null;
          return null;
        },
        listen: async () => () => {},
        readFile: async () => new Uint8Array(),
        dlgOpen: async () => null,
        toast: () => {},
        notify: () => {},
        en: (s) => s,
        escapeHtml: (s) => String(s || ""),
        agConfirm: async () => false,
        logNoOn: () => false,
        logRowHtml: () => "",
        applyLogNoWidth: () => {},
        logPlainText: () => "",
        refreshPorts: async () => {},
        switchMode: () => {},
        doOpen: async () => {},
        pushSys: () => {},
      });
      // Legacy un-flagged esptool was NOT loaded into input; extra WAS loaded
      assert.equal($fl("fl-tool-esptool").value, "", "legacy un-flagged esptool must not populate input");
      assert.equal($fl("fl-extra").value, "--fast", "extra args must populate input");

      // Initial detect fails: legacy cache must NOT be sent in overrides and must NOT appear after fail
      await $fl("fl-tool-detect").onclick();
      assert.equal(detectOverrides.length, 1);
      assert.equal(detectOverrides[0].esptool, "", "legacy un-flagged cache must NOT be passed as override");
      assert.equal(detectOverrides[0].extra, "--fast");
      assert.equal($fl("fl-tool-esptool").value, "", "failed initial scan must leave esptool empty");
      assert.match($fl("fl-tool-state").textContent, /检测失败/);

      // Manual edit while a new detection is in-flight immediately exits "检测中…" and discards stale resolve
      detectMode = "pending";
      const inFlightP = $fl("fl-tool-detect").onclick();
      assert.equal($fl("fl-tool-state").textContent, "检测中…");
      $fl("fl-tool-esptool").value = "C:\\manual\\esptool.exe";
      $fl("fl-tool-esptool").oninput();
      assert.notEqual($fl("fl-tool-state").textContent, "检测中…", "manual edit must immediately exit 检测中… state");
      pendingDetectResolve?.({ esptool: { found: true, exe: "C:\\stale\\esptool.exe", from: "path" } });
      await inFlightP;
      assert.equal($fl("fl-tool-esptool").value, "C:\\manual\\esptool.exe", "stale detect must not overwrite manual input");
      assert.notEqual($fl("fl-tool-state").textContent, "检测中…");
    } finally {
      globalThis.localStorage = prevLS;
      globalThis.document = prevDoc;
    }
  }

  // 6e) Source, HTML & CSS contract + real execution of main.js formatSafeMcpDisplay & createEnvScanCoordinator
  const [mainSrc, flashSrc, htmlSrc, legacyCss, talkCss] = await Promise.all([
    read("src/main.js"),
    read("src/flash-page.js"),
    read("index.html"),
    read("src/styles/legacy-pages.css"),
    read("src/agent-talk.css"),
  ]);

  // Execute the REAL formatSafeMcpDisplay directly from src/main.js!
  const mcpFnMatch = mainSrc.match(/function formatSafeMcpDisplay\(m,\s*tr = en\)\s*\{[\s\S]*?\n\}/);
  assert.ok(mcpFnMatch, "formatSafeMcpDisplay function must exist in src/main.js");
  const formatSafeMcpDisplay = new Function("en", `${mcpFnMatch[0]}; return formatSafeMcpDisplay;`)((s) => s);
  assert.equal(formatSafeMcpDisplay({ url: "https://admin:Secret@mcp.example.com/sse?api_key=sk-1#f" }), "https://mcp.example.com/sse");
  assert.equal(formatSafeMcpDisplay({ url: "https://mcp.example.com/mcp?tok=abc" }), "https://mcp.example.com/mcp");
  assert.equal(formatSafeMcpDisplay({ url: "https://mcp.example.com/" }), "https://mcp.example.com/");
  assert.equal(formatSafeMcpDisplay({ url: "https://mcp.example.com/tenant/DEMO_SECRET/mcp" }), "https://mcp.example.com/…");
  assert.equal(formatSafeMcpDisplay({ url: "ws://ws.example.com/sse" }), "远程 MCP", "ws: must NOT be exposed");
  assert.equal(formatSafeMcpDisplay({ url: "wss://u:p@ws.example.com/private/secret/sse?x=1" }), "远程 MCP", "wss: must NOT be exposed");
  assert.equal(formatSafeMcpDisplay({ url: "file:///etc/passwd" }), "远程 MCP");
  assert.equal(formatSafeMcpDisplay({ command: "npx" }), "npx");
  assert.equal(formatSafeMcpDisplay({ command: "C:\\nvm\\node.exe" }), "node.exe");
  assert.equal(formatSafeMcpDisplay({ command: "node --token=DEMO" }), "stdio");
  assert.equal(formatSafeMcpDisplay({ command: "node?token=abc/DEMO_SECRET" }), "stdio", "must reject ?/= before basename slice");
  assert.equal(formatSafeMcpDisplay({ command: "npx@secret/tool" }), "stdio", "must reject @ before basename slice");
  assert.equal(formatSafeMcpDisplay({ command: "ENV=1/bin/tool" }), "stdio", "must reject = before basename slice");
  assert.equal(formatSafeMcpDisplay({ command: "--token=DEMO" }), "stdio");
  assert.equal(formatSafeMcpDisplay({ command: "C:\\Program Files\\nodejs\\node.exe" }), "stdio");

  // Execute the REAL createEnvScanCoordinator directly from src/main.js!
  const envFnMatch = mainSrc.match(/function createEnvScanCoordinator\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(envFnMatch, "createEnvScanCoordinator function must exist in src/main.js");
  const createEnvScanCoordinator = new Function(`${envFnMatch[0]}; return createEnvScanCoordinator;`)();
  {
    const ctrl = createEnvScanCoordinator();
    // Initial scan succeeds
    const g1 = ctrl.beginScan();
    assert.equal(g1, 1);
    assert.equal(ctrl.snapshot().state, "scanning");
    assert.equal(ctrl.resolveScan(g1, { items: [{ id: "git" }] }).status, "ok");
    assert.equal(ctrl.snapshot().state, "ready");
    // Cache render does NOT bump gen!
    assert.equal(ctrl.needsScan(false), false);
    assert.equal(ctrl.useCache().cached, true);
    assert.equal(ctrl.snapshot().gen, 1, "cache render must NOT increment envRefreshGen");
    // Forced scan #2 starts; tab-switch cache render during scan #2 must NOT cancel scan #2 or bump gen!
    const g2 = ctrl.beginScan();
    assert.equal(g2, 2);
    assert.equal(ctrl.needsScan(false), false);
    ctrl.useCache();
    assert.equal(ctrl.snapshot().gen, 2, "cache render during in-flight scan must NOT bump gen");
    assert.equal(ctrl.snapshot().state, "scanning", "cache render must NOT clobber active scanning state");
    // Concurrent scan #3 supersedes scan #2; stale scan #2 reject returns "stale" (NOT "error"!)
    const g3 = ctrl.beginScan();
    assert.equal(g3, 3);
    const staleReject = ctrl.rejectScan(g2, new Error("old timeout"));
    assert.equal(staleReject.status, "stale", "superseded scan failure must return stale, not error");
    assert.equal(ctrl.snapshot().state, "scanning", "stale rejection must keep current scanning state");
    // Current scan #3 fails (e.g. Agent env_scan failure) -> MUST converge state to "error"!
    const curReject = ctrl.rejectScan(g3, new Error("network down"));
    assert.equal(curReject.status, "error");
    assert.equal(ctrl.snapshot().state, "error", "current-gen failure must converge out of scanning");
    // Stale scan #2 late success must NOT overwrite current error state
    assert.equal(ctrl.resolveScan(g2, { items: [] }).status, "stale");
    assert.equal(ctrl.snapshot().state, "error");

    // R4: waitForLatest() waits for the latest active scan instead of falsely failing with "正在扫描本机…"
    const g4 = ctrl.beginScan();
    let resolveG4;
    const p4 = new Promise((r) => { resolveG4 = r; }).then((d) => ctrl.resolveScan(g4, d));
    ctrl.trackScan(g4, p4);
    const waitP = ctrl.waitForLatest();
    resolveG4({ items: [{ id: "adb", installed: true }] });
    const latestOk = await waitP;
    assert.equal(latestOk.status, "ok");
    assert.equal(latestOk.data.items[0].id, "adb");

    // waitForLatest() propagates real error if the superseding scan fails
    const g5 = ctrl.beginScan();
    let rejectG5;
    const p5 = new Promise((r) => { rejectG5 = r; }).then((e) => ctrl.rejectScan(g5, e));
    ctrl.trackScan(g5, p5);
    const waitErrP = ctrl.waitForLatest();
    rejectG5(new Error("real latest err"));
    const latestErr = await waitErrP;
    assert.equal(latestErr.status, "error");
    assert.match(latestErr.error, /real latest err/);
  }

  // Execute the REAL agRenderMcpTable DOM rendering directly from src/main.js!
  const mcpRenderMatch = mainSrc.match(/function agRenderMcpTable\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(mcpRenderMatch, "agRenderMcpTable function must exist in src/main.js");
  {
    const mkNode = (tag) => ({
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      title: "",
      children: [],
      appendChild(c) { this.children.push(c); return c; },
    });
    const tableBox = mkNode("div");
    const agMcpsMock = [
      { id: "r1", name: "TenantMCP", url: "https://mcp.example.com/tenant/DEMO_SECRET/mcp?k=1", enabled: true },
      { id: "r2", name: "SseMCP", url: "https://admin:pw@mcp.example.com/sse?tok=99", enabled: true },
      { id: "r3", name: "WsMCP", url: "ws://ws.example.com/sse", enabled: true },
      { id: "l1", name: "InlineCmd", command: "node --token=DEMO", enabled: true },
      { id: "l2", name: "QuerySlashCmd", command: "node?token=abc/DEMO_SECRET", enabled: true },
      { id: "l3", name: "CleanCmd", command: "npx", args: ["-y", "--secret=123"], enabled: true },
    ];
    const runRenderMcp = new Function(
      "agEl", "agMcps", "document", "en", "formatSafeMcpDisplay", "invoke", "toast", "agLoadMcps",
      `${mcpRenderMatch[0]}; agRenderMcpTable();`,
    );
    runRenderMcp(
      (id) => (id === "ag-mcp-table" ? tableBox : null),
      agMcpsMock,
      { createElement: mkNode },
      (s) => s,
      formatSafeMcpDisplay,
      async () => {},
      () => {},
      () => {},
    );
    assert.equal(tableBox.children.length, 6);
    const rendered = tableBox.children.map((row) => {
      const desc = row.children.find((c) => c.className === "d");
      return { text: desc.textContent, title: desc.title };
    });
    assert.deepEqual(rendered, [
      { text: "https://mcp.example.com/…", title: "https://mcp.example.com/…" },
      { text: "https://mcp.example.com/sse", title: "https://mcp.example.com/sse" },
      { text: "远程 MCP", title: "远程 MCP" },
      { text: "stdio", title: "stdio" },
      { text: "stdio", title: "stdio" },
      { text: "npx", title: "npx" },
    ]);
    for (const item of rendered) {
      assert.equal(item.text.includes("DEMO"), false);
      assert.equal(item.title.includes("DEMO"), false);
    }
  }

  assert.doesNotMatch(mainSrc, /\benvRefreshGen\b/, "write-only envRefreshGen variable must be removed");
  assert.match(mainSrc, /findAdbConnectService\(pool,\s*\{\s*guid,\s*host\s*\}\)/, "findAdbConnectService must be actively used in selectAdbAutoConnectService");
  assert.doesNotMatch(htmlSrc, /id="adb-wl-code"[^>]*maxlength=/i, "#adb-wl-code must NOT have maxlength=6 silent truncation");
  assert.match(mainSrc, /const code = String\(\$\("adb-wl-code"\)\.value \?\? ""\);/);
  assert.doesNotMatch(mainSrc, /\/already\|known\|paired\/i/, "must not match unknown/not paired as already paired");
  assert.match(mainSrc, /\$ adb pair \$\{a\.target\} \*\*\*\*\*\*/);
  assert.match(mainSrc, /function requireAdbReadyDevice\(\)/);
  assert.match(mainSrc, /function selectAdbAutoConnectService\(/);
  assert.match(mainSrc, /adbMdnsLast = \[\];\s*renderAdbWireless\(\[\]\);/);
  assert.match(mainSrc, /function formatSafeMcpDisplay\(/);
  assert.doesNotMatch(mainSrc, /MCP_SENSITIVE_KEY_RE/, "MCP display must use allowlist-only summary, not blacklist");
  assert.match(mainSrc, /if \(res\.status === "ok"\) envLog\(en\("扫描完成"\)\);\s*else if \(res\.status === "error"\)/);
  const cmdsGroupsSrc = await read("src/cmds-groups.js");
  assert.match(mainSrc, /function sanitizeCommandTable\(/);
  assert.match(cmdsGroupsSrc, /if \(!\(await saveTable\(\)\)\) \{\s*if \(prevGroups\) table\.groups = prevGroups;/);
  assert.match(cmdsGroupsSrc, /if \(!\(await saveTable\(\)\)\) \{\s*g\.name = prevName;/);
  assert.match(cmdsGroupsSrc, /if \(!\(await saveTable\(\)\)\) \{\s*table\.groups = prevGroups;/);
  assert.match(cmdsGroupsSrc, /if \(!\(await saveTable\(\)\)\) \{\s*g\.items = prevItems;/);
  assert.match(flashSrc, /let flDetectGen = 0;/);
  assert.match(flashSrc, /if \(detectGen !== flDetectGen\) return;/);
  assert.match(flashSrc, /baud:\s*isRom \? rawRomBaud :/);
  assert.match(flashSrc, /file:\s*isRom \? rawFile :/);
  assert.match(flashSrc, /dfuPort:\s*isRom \? rawDfuPort :/);
  assert.match(legacyCss, /:root\[data-resolved-theme="light"\] \.xfer-tab-sub\.miss\s*\{[\s\S]{0,120}(?:#9a3412|hsl\(var\(--warning\)\))/i);
  assert.match(legacyCss, /@container app \(max-height:\s*340px\)[\s\S]*\.workpane\[data-work="agent"\][\s\S]*overflow-y:\s*auto/);
  assert.match(legacyCss, /@container app \(max-height:\s*340px\)[\s\S]*#kb-surface[\s\S]*overflow-y:\s*auto/);
  assert.match(talkCss, /@container app \(max-height:\s*340px\)[\s\S]*#talk-root[\s\S]*overflow-y:\s*auto/);
}

console.log(JSON.stringify({ ok: true, suite: "v2-wave3-f1-p4-smoke" }));
