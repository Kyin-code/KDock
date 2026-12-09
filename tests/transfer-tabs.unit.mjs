import assert from "node:assert/strict";
import {
  createTransferTabsBridge,
  createTransferTabsManager,
  DEFAULT_PATH_TEMPLATE,
  formatTabSubLabel,
  formatTabVisibleText,
  resolveStoragePath,
  sanitizePathSegment,
  sanitizeTabsState,
} from "../src/transfer-tabs.js";

// 1) Monotonic non-renumbering IDs on close (#1, #2, #3 -> close #2 -> #3 stays #3, next is #4)
{
  let persisted = null;
  const mgr = createTransferTabsManager({
    initialState: null,
    onPersist: (s) => { persisted = s; },
  });
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [1]);
  assert.equal(mgr.activeLinkId, 1);

  const t2 = mgr.addLinkTab();
  const t3 = mgr.addLinkTab();
  assert.equal(t2.id, 2);
  assert.equal(t3.id, 3);
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [1, 2, 3]);

  // Close #2 -> #3 MUST NOT renumber to #2!
  const res = mgr.closeTab("link:2");
  assert.equal(res.closed.id, 2);
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [1, 3]);
  assert.equal(persisted.nextId, 4);

  // Next added tab MUST be #4!
  const t4 = mgr.addLinkTab();
  assert.equal(t4.id, 4);
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [1, 3, 4]);

  // Background RX isolation & unread counter
  mgr.activate("link:1");
  mgr.pushBackgroundEntry(3, { dir: "RX", ts_ms: 10, text: "FROM_COM5" });
  mgr.pushBackgroundEntry(3, { dir: "RX", ts_ms: 11, text: "LINE_2" });
  assert.equal(mgr.getLinkTab(1).rxBuffer.length, 0);
  assert.equal(mgr.getLinkTab(3).rxBuffer.length, 2);
  assert.equal(mgr.getLinkTab(3).unread, 2);

  // Switching to #3 clears unread
  mgr.activate("link:3");
  assert.equal(mgr.getLinkTab(3).unread, 0);

  // Cannot close the very last link tab
  mgr.closeTab("link:1");
  mgr.closeTab("link:4");
  const blocked = mgr.closeTab("link:3");
  assert.equal(blocked.blocked, "last");
  assert.deepEqual(mgr.linkTabs().map((t) => t.id), [3]);
}

// 2) Storage path template resolution + sanitization
{
  const fixedNow = new Date(2026, 11, 9, 20, 15, 30); // 2026-12-09 20:15:30
  const r1 = resolveStoragePath({
    root: "D:\\KDockLogs",
    template: DEFAULT_PATH_TEMPLATE,
    index: 2,
    port: "COM5",
    mode: "serial",
    now: fixedNow,
    fileName: "session.jsonl",
  });
  assert.equal(r1.dir, "D:\\KDockLogs\\COM5\\2026-12-09\\main_2");
  assert.equal(r1.fullPath, "D:\\KDockLogs\\COM5\\2026-12-09\\main_2\\session.jsonl");
  assert.equal(r1.usedTemplate, true);

  // Traversal and illegal characters sanitized
  assert.equal(sanitizePathSegment("..\\COM:3*?/"), "_COM_3_");
  const r2 = resolveStoragePath({
    root: "D:\\Logs",
    template: "{port}/{date}/../{index}",
    index: 3,
    port: "COM12",
    now: fixedNow,
  });
  assert.equal(r2.dir, "D:\\Logs\\COM12\\2026-12-09\\3");
}

// 3) Persistence migration & unplugged COM port placeholder
{
  const migrated = sanitizeTabsState(null, { mode: "serial", port: "COM7", baud: 921600, pathTemplate: "{root}/{port}" });
  assert.equal(migrated.tabs.length, 1);
  assert.equal(migrated.tabs[0].id, 1);
  assert.equal(migrated.tabs[0].prefs.port, "COM7");
  assert.equal(migrated.tabs[0].prefs.pathTemplate, "{root}/{port}");

  const subMissing = formatTabSubLabel({ prefs: { mode: "serial", port: "COM7" }, stats: null }, ["COM3", "COM5"]);
  assert.equal(subMissing.text, "COM7");
  assert.equal(subMissing.missing, true);

  const subPresent = formatTabSubLabel({ prefs: { mode: "serial", port: "COM3" }, stats: null }, ["COM3", "COM5"]);
  assert.equal(subPresent.text, "COM3");
  assert.equal(subPresent.missing, false);
}

// 4) Bridge-level isolation (Issue #6): adding/switching/closing tabs MUST NEVER alias or overwrite rxBuffer
{
  const listeners = new Map();
  const makeEl = (id = "") => {
    const el = {
      id,
      _html: "",
      parent: null,
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v); if (!v) this.children = []; },
      textContent: "",
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      dataset: {},
      style: {},
      options: [],
      children: [],
      className: "",
      attrs: {},
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      removeAttribute(k) { delete this.attrs[k]; },
      contains: () => false,
      appendChild(child) {
        if (child.parent) child.remove();
        child.parent = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parent) child.remove();
        child.parent = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parent) return;
        const i = this.parent.children.indexOf(this);
        if (i >= 0) this.parent.children.splice(i, 1);
        this.parent = null;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
      addEventListener(ev, fn) { listeners.set(`${id}:${ev}`, fn); },
      removeEventListener() {},
    };
    return el;
  };
  const els = new Map([
    ["xfer-tabbar", makeEl("xfer-tabbar")],
    ["xfer-tabs", makeEl("xfer-tabs")],
    ["xfer-tab-add", makeEl("xfer-tab-add")],
    ["xfer-terminal-host", makeEl("xfer-terminal-host")],
    ["xfer-compare-host", makeEl("xfer-compare-host")],
  ]);
  const doc = {
    documentElement: { clientWidth: 1200, clientHeight: 800 },
    body: makeEl("body"),
    getElementById: (id) => els.get(id) || null,
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    removeEventListener() {},
  };
  const store = new Map();
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  let rxBuffer = [];
  let rxPending = [];
  let history = [];
  let tailEntry = null;
  let rxEntryNo = 0;

  const bridge = await createTransferTabsBridge({
    invoke: async () => null,
    prefsMod: {
      readStoredTransferPrefs: () => null,
      captureTransferPrefsFromDom: () => ({ mode: "ssh" }),
      applyTransferPrefsToDom: () => {},
    },
    doc,
    storage,
    en: (s) => s,
    getBaud: () => 115200,
    getMode: () => "ssh",
    getRxMode: () => "text",
    fmtTs: () => "00:00:00.000",
    applyHooks: () => ({ switchMode() {}, setBaud() {}, setRxMode() {}, setShowNo() {}, setEncoding() {}, setRxOnly() {}, redrawRx() {} }),
    captureRuntime: () => ({ rxBuffer, rxPending, tailEntry, rxEntryNo, clearFenceMs: 0, history, txDraft: "", sshPassDraft: "", rxPaused: false, asciiMode: true }),
    restoreRuntime: (tab) => {
      rxBuffer = tab.rxBuffer || (tab.rxBuffer = []);
      rxPending = tab.rxPending || (tab.rxPending = []);
      history = tab.history || (tab.history = []);
      tailEntry = tab.tailEntry || null;
      rxEntryNo = tab.rxEntryNo || 0;
    },
    ensureMissingPort: () => {},
    onRefreshStats: async () => {},
  });

  // Tab #1 (Raspberry Pi) receives `ls` output
  rxBuffer.push({ dir: "RX", ts_ms: 1, text: "pi@raspberrypi:~$ ls\r\nDesktop  Downloads\r\n" });

  // Click `+` to add Tab #2 (Jetson)
  await els.get("xfer-tab-add").onclick();
  assert.equal(bridge.manager.activeLinkId, 2);
  const t1 = bridge.manager.getLinkTab(1);
  const t2 = bridge.manager.getLinkTab(2);
  assert.notEqual(t1.rxBuffer, t2.rxBuffer, "Tab #1 and Tab #2 must NEVER share the same rxBuffer array reference");
  assert.equal(rxBuffer.length, 0, "Newly created Tab #2 must start with an empty buffer");

  // Tab #2 (Jetson) receives its own `ls` output
  rxBuffer.push({ dir: "RX", ts_ms: 2, text: "jetson@orin:~$ ls\r\ncuda_samples  tensorrt\r\n" });

  // Switch back to Tab #1 -> MUST see ONLY Pi's output
  await bridge.switchTo("link:1");
  assert.equal(rxBuffer.length, 1);
  assert.ok(rxBuffer[0].text.includes("pi@raspberrypi"), "Tab #1 must keep its own Pi output");
  assert.equal(rxBuffer[0].text.includes("jetson"), false, "Tab #1 must never contain Jetson output");

  // Switch to Tab #2 -> MUST see ONLY Jetson's output
  await bridge.switchTo("link:2");
  assert.equal(rxBuffer.length, 1);
  assert.ok(rxBuffer[0].text.includes("jetson@orin"), "Tab #2 must keep its own Jetson output");
  assert.equal(rxBuffer[0].text.includes("raspberrypi"), false, "Tab #2 must never contain Pi output");

  // Close active Tab #2 -> Tab #1 MUST keep Pi's output and NOT be overwritten by closed Tab #2
  const tab1BtnBefore = els.get("xfer-tabs").children[0];
  bridge.ui.render();
  bridge.ui.render();
  assert.equal(els.get("xfer-tabs").children[0], tab1BtnBefore, "Repeated ui.render() must patch tab DOM in place so clicks never get dropped (Issue #4)");

  // Right-clicking blank area of tabbar must open menu with「新建主连接」(Issue #4)
  const ctxHandler = listeners.get("xfer-tabbar:contextmenu");
  assert.ok(ctxHandler, "tabbar must register blank-area contextmenu listener");
  let prevented = false;
  ctxHandler({
    target: els.get("xfer-tabs"),
    clientX: 300,
    clientY: 12,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
  const blankMenu = doc.body.children.find((c) => c.className === "xfer-ctxmenu");
  assert.ok(blankMenu, "Right-clicking tabbar blank space must open context menu");
  const newTabMenuItem = blankMenu.children.find((c) => c.children?.[0]?.textContent === "新建主连接");
  assert.ok(newTabMenuItem, "Blank-area context menu must offer 新建主连接");
  bridge.ui.dismissMenu();

  const closeBtn = els.get("xfer-tabs").children[1]?.children?.find((c) => c.className === "xfer-tab-close");
  assert.ok(closeBtn, "Tab #2 close button should exist");
  await closeBtn.onclick({ stopPropagation() {} });
  assert.equal(bridge.manager.activeLinkId, 1);
  assert.equal(rxBuffer.length, 1);
  assert.ok(rxBuffer[0].text.includes("pi@raspberrypi"), "Closing Tab #2 must never overwrite Tab #1's buffer");
}

// 5) Compare WYSIWYG text extraction (Issue #5):
//    - ASCII mode replays VT terminal screen (no timestamps, no l/l/s/s per-char split/duplication)
//    - Log mode respects showTs=false and strips ANSI/backspaces
{
  const asciiTab = {
    asciiMode: true,
    prefs: { showTs: false, localEcho: false, rxOnly: false, rxMode: "text" },
    rxBuffer: [
      { dir: "TX", ts_ms: 1000, text: "l", interactive: true },
      { dir: "RX", ts_ms: 1001, text: "l" },
      { dir: "TX", ts_ms: 1100, text: "s", interactive: true },
      { dir: "RX", ts_ms: 1101, text: "s" },
      { dir: "TX", ts_ms: 1200, text: "\r", interactive: true },
      { dir: "RX", ts_ms: 1205, text: "\r\n\u001b[32mDesktop\u001b[0m  Downloads\r\n" },
    ],
    rxPending: [],
  };
  const asciiOut = await formatTabVisibleText(asciiTab, {
    fmtTs: () => "04:05:03.867",
  });
  assert.equal(asciiOut.includes("[04:05:03.867]"), false, "ASCII compare must never leak timestamps");
  assert.equal(asciiOut.trim(), "ls\nDesktop  Downloads", "ASCII compare must match VT terminal view without per-char duplication");

  const logNoTsTab = {
    asciiMode: false,
    prefs: { showTs: false, showDir: false, rxOnly: false, rxMode: "text" },
    rxBuffer: [
      { dir: "RX", ts_ms: 1000, text: "\u001b[31mbootx\b ok\u001b[0m\r\n" },
    ],
    rxPending: [],
  };
  const logNoTsOut = await formatTabVisibleText(logNoTsTab, {
    fmtTs: () => "04:05:03.867",
  });
  assert.equal(logNoTsOut, "boot ok", "When showTs is off, compare must omit timestamps and clean ANSI/backspace");

  const logWithTsDirTab = {
    asciiMode: false,
    prefs: { showTs: true, showDir: true, rxOnly: false, rxMode: "text" },
    rxBuffer: [{ dir: "RX", ts_ms: 1000, text: "ready\r\n" }],
    rxPending: [],
  };
  const logWithTsDirOut = await formatTabVisibleText(logWithTsDirTab, {
    fmtTs: () => "04:05:03.867",
  });
  assert.equal(logWithTsDirOut, "[04:05:03.867 RX] ready");
}

// 6) SSH / network tab label shows user@ip (or ip when long), never username-only (Issue #7)
{
  const sshConnected = formatTabSubLabel({
    prefs: { mode: "ssh" },
    stats: { connected: true, label: "SSH pi@192.168.1.50:22" },
  });
  assert.equal(sshConnected.text, "pi@192.168.1.50");
  assert.equal(sshConnected.full, "SSH pi@192.168.1.50:22");

  const sshCustomPort = formatTabSubLabel({
    prefs: { mode: "ssh" },
    stats: { connected: true, label: "SSH root@10.0.0.8:2222" },
  });
  assert.equal(sshCustomPort.text, "root@10.0.0.8:2222");

  const sshLongUser = formatTabSubLabel({
    prefs: { mode: "ssh" },
    stats: { connected: true, label: "SSH administrator@192.168.100.250:22" },
  });
  assert.equal(sshLongUser.text, "192.168.100.250", "When user@ip is too long, prioritize showing IP in tab");
  assert.equal(sshLongUser.full, "SSH administrator@192.168.100.250:22", "Hover tooltip keeps full user@ip:port");

  const sshDisconnected = formatTabSubLabel({
    prefs: { mode: "ssh", sshUser: "ubuntu", sshHost: "192.168.2.88", sshPort: "22" },
    stats: null,
  });
  assert.equal(sshDisconnected.text, "ubuntu@192.168.2.88");
  assert.equal(sshDisconnected.full, "SSH ubuntu@192.168.2.88:22");

  const tcpConnected = formatTabSubLabel({
    prefs: { mode: "tcp_client" },
    stats: { connected: true, label: "TCP 192.168.1.66:9000" },
  });
  assert.equal(tcpConnected.text, "192.168.1.66:9000");
}

console.log(JSON.stringify({ ok: true, tests: 7 }));
