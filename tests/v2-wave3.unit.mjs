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

console.log(JSON.stringify({ ok: true, suite: "v2-wave3-f1-r3" }));
