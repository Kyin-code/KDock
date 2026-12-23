import assert from "node:assert/strict";
import {
  buildConnectionNameKey,
  buildSessionFileName,
  createTransferTabsBridge,
  createTransferTabsManager,
  DEFAULT_PATH_TEMPLATE,
  extractSshHostname,
  formatTabSubLabel,
  formatTabVisibleText,
  formatTransferDisplayName,
  MAX_CONNECTION_ALIAS_LEN,
  resolveSessionTarget,
  resolveStoragePath,
  sanitizeConnectionAlias,
  sanitizeConnectionNamesStore,
  sanitizePathSegment,
  sanitizeTabsState,
  SESSION_ROOT_FOLDER,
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

// 2) Storage path classification under KDock-Sessions + template resolution + sanitization
{
  const fixedNow = new Date(2026, 11, 9, 20, 15, 30); // 2026-12-09 20:15:30

  // Default (blank template) organizes under <root>\KDock-Sessions\<target>
  const com7 = resolveStoragePath({
    root: "D:\\KDockLogs",
    template: "",
    index: 1,
    port: "COM7",
    mode: "serial",
    now: fixedNow,
    fileName: buildSessionFileName({ target: "COM7", ext: "jsonl", now: fixedNow }),
  });
  assert.equal(com7.baseRoot, "D:\\KDockLogs");
  assert.equal(com7.sessionsRoot, `D:\\KDockLogs\\${SESSION_ROOT_FOLDER}`);
  assert.equal(com7.target, "COM7");
  assert.equal(com7.dir, "D:\\KDockLogs\\KDock-Sessions\\COM7");
  assert.equal(com7.fullPath, "D:\\KDockLogs\\KDock-Sessions\\COM7\\2026-12-09_20-15-30_COM7.jsonl");
  assert.equal(com7.usedTemplate, false);

  // Explicit default template also resolves identically
  const r1 = resolveStoragePath({
    root: "D:\\KDockLogs",
    template: DEFAULT_PATH_TEMPLATE,
    index: 2,
    port: "COM5",
    mode: "serial",
    now: fixedNow,
    fileName: "session.jsonl",
  });
  assert.equal(r1.dir, "D:\\KDockLogs\\KDock-Sessions\\COM5");
  assert.equal(r1.fullPath, "D:\\KDockLogs\\KDock-Sessions\\COM5\\session.jsonl");
  assert.equal(r1.usedTemplate, true);

  // Already inside KDock-Sessions\<oldTarget> must NEVER double-nest KDock-Sessions
  const noNest = resolveStoragePath({
    root: "D:\\KDockLogs\\KDock-Sessions\\COM7",
    template: "",
    mode: "tcp_client",
    host: "192.168.1.50",
  });
  assert.equal(noNest.baseRoot, "D:\\KDockLogs");
  assert.equal(noNest.dir, "D:\\KDockLogs\\KDock-Sessions\\tcp_192.168.1.50");

  // Traversal and illegal characters sanitized
  assert.equal(sanitizePathSegment("..\\COM:3*?/"), "COM_3");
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

// 7) Per-protocol session folder classification & SSH hostname auto-detection
{
  // Serial -> COM7
  assert.equal(resolveSessionTarget({ mode: "serial", port: "com7" }), "COM7");
  assert.equal(resolveSessionTarget({ mode: "serial", statsLabel: "COM12 @ 115200 8N1" }), "COM12");

  // SSH -> configured hostname directly; if IP, prefer detected hostname; otherwise ssh_<ip>
  assert.equal(resolveSessionTarget({ mode: "ssh", host: "jetson-orin.local" }), "jetson-orin.local");
  assert.equal(
    resolveSessionTarget({ mode: "ssh", host: "192.168.1.50", detectedHostname: "raspberrypi" }),
    "raspberrypi",
  );
  assert.equal(
    resolveSessionTarget({ mode: "ssh", statsLabel: "SSH pi@192.168.1.50:22" }),
    "ssh_192.168.1.50",
  );

  // TCP client / server -> tcp_<ip> or tcp_server_<port> (never tcp_0.0.0.0)
  assert.equal(resolveSessionTarget({ mode: "tcp_client", host: "192.168.1.66" }), "tcp_192.168.1.66");
  assert.equal(
    resolveSessionTarget({ mode: "tcp_client", statsLabel: "TCP 10.0.0.8:8080 @ 10.0.0.1" }),
    "tcp_10.0.0.8",
  );
  assert.equal(
    resolveSessionTarget({ mode: "tcp_server", statsLabel: "TCP 监听 0.0.0.0:9000", serverPort: "9000" }),
    "tcp_server_9000",
  );
  assert.equal(
    resolveSessionTarget({ mode: "tcp_server", statsLabel: "TCP 监听 192.168.1.10:9000", serverPort: "9000" }),
    "tcp_192.168.1.10",
  );

  // UDP -> udp_<ip> or udp_port_<port>
  assert.equal(resolveSessionTarget({ mode: "udp", remoteHost: "192.168.1.77", localPort: "5000" }), "udp_192.168.1.77");
  assert.equal(
    resolveSessionTarget({ mode: "udp", statsLabel: "UDP 0.0.0.0:5000 <-> 192.168.2.99:6000" }),
    "udp_192.168.2.99",
  );
  assert.equal(
    resolveSessionTarget({ mode: "udp", statsLabel: "UDP 本地 0.0.0.0:5000", localPort: "5000" }),
    "udp_port_5000",
  );

  // SSH remote hostname detection from prompt (idle / with command / bracket / OSC title)
  assert.equal(
    extractSshHostname([{ dir: "RX", text: "\u001b[32mpi@raspberrypi\u001b[0m:\u001b[34m~\u001b[0m$ " }]),
    "raspberrypi",
  );
  assert.equal(
    extractSshHostname([{ dir: "RX", text: "pi@raspberrypi:~$ ls\r\nDesktop  Downloads\r\n" }]),
    "raspberrypi",
  );
  assert.equal(
    extractSshHostname([{ dir: "RX", text: "[root@jetson-orin ~]# uname -a\r\n" }]),
    "jetson-orin",
  );
  assert.equal(
    extractSshHostname([{ dir: "RX", text: "\u001b]0;ubuntu@arm-box-01: /work\u0007" }]),
    "arm-box-01",
  );
  // Windows ConPTY prompt with numeric username + CSI cursor positioning (\x1b[4;1H) + echoed command without space after >
  assert.equal(
    extractSshHostname([{
      dir: "RX",
      text: "\u001b[2JMicrosoft Windows\r\n(c) Corp.\u001b[4;1H10001@WORKSTATION-PC C:\\Users\\10001>\u001b]0;conhost.exe\u0007\u001b[?25hhostname\r\n",
    }]),
    "WORKSTATION-PC",
  );
  assert.equal(
    extractSshHostname([{ dir: "RX", text: "root@localhost:~# \r\n" }]),
    "",
  );
  assert.equal(
    extractSshHostname([{ dir: "RX", text: "root@192.168.1.50:~# \r\n" }]),
    "",
  );
}

// 8) Bridge prepareSaveTarget / rememberRootDir / defaultLoadDir + live SSH hostname detection
{
  const mk = (id, value = "") => ({
    id, value, textContent: "", innerHTML: "", hidden: false, disabled: false, checked: false,
    dataset: {}, style: {}, options: [], children: [], className: "", attrs: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    contains: () => false,
    appendChild(c) { this.children.push(c); return c; },
    insertBefore(c) { this.children.push(c); return c; },
    remove() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
    addEventListener() {}, removeEventListener() {},
  });
  const els = new Map([
    ["xfer-tabbar", mk("xfer-tabbar")],
    ["xfer-tabs", mk("xfer-tabs")],
    ["xfer-tab-add", mk("xfer-tab-add")],
    ["xfer-terminal-host", mk("xfer-terminal-host")],
    ["xfer-compare-host", mk("xfer-compare-host")],
    ["sess-dir", mk("sess-dir", "D:\\Downloads")],
    ["sess-path-tpl", mk("sess-path-tpl", "")],
    ["sess-path-preview", mk("sess-path-preview")],
    ["ssh-host", mk("ssh-host", "192.168.1.50")],
  ]);
  const doc = {
    documentElement: { clientWidth: 1200, clientHeight: 800 },
    body: mk("body"),
    getElementById: (id) => els.get(id) || null,
    createElement: (tag) => mk(tag),
    addEventListener() {}, removeEventListener() {},
  };
  const store = new Map([["kdock_sess_dir", "D:\\Downloads"]]);
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const calls = [];
  let rxBuffer = [];
  let rxPending = [];
  const bridge = await createTransferTabsBridge({
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "resolve_existing_dir") return "D:\\Downloads\\KDock-Sessions";
      return null;
    },
    prefsMod: {
      readStoredTransferPrefs: () => null,
      captureTransferPrefsFromDom: () => ({ mode: "ssh", sshHost: "192.168.1.50" }),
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
    captureRuntime: () => ({ rxBuffer, rxPending, tailEntry: null, rxEntryNo: 0, clearFenceMs: 0, history: [], txDraft: "", sshPassDraft: "", rxPaused: false, asciiMode: true }),
    restoreRuntime: (tab) => { rxBuffer = tab.rxBuffer; rxPending = tab.rxPending; },
    ensureMissingPort: () => {},
    onRefreshStats: async () => {},
  });

  // Before prompt arrives: classified under ssh_192.168.1.50
  assert.equal(bridge.resolvePath().dir, "D:\\Downloads\\KDock-Sessions\\ssh_192.168.1.50");

  // Once SSH shell prints hostname prompt: automatically upgrades to raspberrypi!
  rxBuffer.push({ dir: "RX", ts_ms: 1, text: "pi@raspberrypi:~$ " });
  const saved = await bridge.prepareSaveTarget("jsonl");
  assert.equal(saved.dir, "D:\\Downloads\\KDock-Sessions\\raspberrypi");
  assert.match(saved.fullPath, /^D:\\Downloads\\KDock-Sessions\\raspberrypi\\\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_raspberrypi\.jsonl$/);
  assert.ok(calls.some((c) => c.cmd === "ensure_dir" && c.args.path === "D:\\Downloads\\KDock-Sessions\\raspberrypi"));

  // Saving inside the subfolder MUST keep kdock_sess_dir at the clean base root (D:\Downloads)
  bridge.rememberRootDir(saved.fullPath);
  assert.equal(storage.getItem("kdock_sess_dir"), "D:\\Downloads");
  assert.equal(els.get("sess-dir").value, "D:\\Downloads");

  // defaultLoadDir resolves existing parent cleanly
  assert.equal(await bridge.defaultLoadDir(), "D:\\Downloads\\KDock-Sessions");

  // Auto-archive migrates from ssh_<ip> -> detected hostname cleanly via prevStemPath
  const t1 = bridge.manager.getLinkTab(1);
  t1.archivePrevStem = "D:\\Downloads\\KDock-Sessions\\ssh_192.168.1.50\\2026-12-10_05-00-00_ssh_192.168.1.50";
  t1.archiveStamp = "2026-12-10_05-00-00";
  await bridge.flushArchive(1, false);
  const archCall = calls.find((c) => c.cmd === "sync_session_archive");
  assert.ok(archCall, "flushArchive must invoke sync_session_archive");
  assert.equal(archCall.args.dir, "D:\\Downloads\\KDock-Sessions\\raspberrypi");
  assert.equal(archCall.args.fileStem, "2026-12-10_05-00-00_raspberrypi");
  assert.equal(archCall.args.prevStemPath, "D:\\Downloads\\KDock-Sessions\\ssh_192.168.1.50\\2026-12-10_05-00-00_ssh_192.168.1.50");

  // Agent port_open syncs background slot prefs without disrupting active tab
  const t2 = bridge.manager.addLinkTab({ activate: false });
  bridge.syncAgentOpened(t2.id, { mode: "tcp_client", host: "10.0.0.9", port: 8080 }, () => {});
  assert.equal(t2.prefs.mode, "tcp_client");
  assert.equal(t2.prefs.tcpClientHost, "10.0.0.9");
  assert.equal(bridge.resolvePathForTab(t2).dir, "D:\\Downloads\\KDock-Sessions\\tcp_10.0.0.9");
}

// 9) Per-transfer ASCII mode scope (follow global vs custom per tab) + persistence across restarts (Issue #9)
{
  const mk = (id, value = "") => ({
    id, value, textContent: "", innerHTML: "", hidden: false, disabled: false, checked: false,
    dataset: {}, style: {}, options: [{ value: "follow" }, { value: "custom" }], children: [], className: "", attrs: {},
    classList: {
      set: new Set(),
      toggle(cls, force) { if (force) this.set.add(cls); else this.set.delete(cls); },
      add(cls) { this.set.add(cls); },
      remove(cls) { this.set.delete(cls); },
      contains(cls) { return this.set.has(cls); },
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    contains: () => false,
    appendChild(c) { this.children.push(c); return c; },
    insertBefore(c) { this.children.push(c); return c; },
    remove() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
    addEventListener() {}, removeEventListener() {},
  });

  const store = new Map();
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  const makeBridge = async () => {
    const els = new Map([
      ["xfer-tabbar", mk("xfer-tabbar")],
      ["xfer-tabs", mk("xfer-tabs")],
      ["xfer-tab-add", mk("xfer-tab-add")],
      ["xfer-terminal-host", mk("xfer-terminal-host")],
      ["xfer-compare-host", mk("xfer-compare-host")],
      ["ascii-scope", mk("ascii-scope", "follow")],
      ["ascii-mode", mk("ascii-mode")],
      ["rx", mk("rx")],
      ["rx-hint", mk("rx-hint")],
    ]);
    const doc = {
      documentElement: { clientWidth: 1200, clientHeight: 800 },
      body: mk("body"),
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      createElement: (tag) => mk(tag),
      addEventListener() {}, removeEventListener() {},
    };
    const synced = [];
    let curAscii = false;
    const {
      applyTransferPrefsToDom,
      captureTransferPrefsFromDom,
      readGlobalAsciiDefault,
      readStoredTransferPrefs,
      writeGlobalAsciiDefault,
    } = await import("../src/transfer-prefs.js");

    const bridge = await createTransferTabsBridge({
      invoke: async () => null,
      prefsMod: {
        readStoredTransferPrefs,
        captureTransferPrefsFromDom: (d, b) => captureTransferPrefsFromDom(d, b),
        applyTransferPrefsToDom: (p, h) => applyTransferPrefsToDom(p, h),
      },
      doc,
      storage,
      en: (s) => s,
      getBaud: () => 115200,
      getMode: () => "serial",
      getRxMode: () => "text",
      fmtTs: () => "00:00:00.000",
      applyHooks: () => ({ switchMode() {}, setBaud() {}, setRxMode() {}, setShowNo() {}, setEncoding() {}, setRxOnly() {}, redrawRx() {} }),
      captureRuntime: () => ({ rxBuffer: [], rxPending: [], tailEntry: null, rxEntryNo: 0, clearFenceMs: 0, history: [], txDraft: "", sshPassDraft: "", rxPaused: false, asciiMode: curAscii }),
      restoreRuntime: (tab) => { curAscii = !!tab.asciiMode; },
      ensureMissingPort: () => {},
      onRefreshStats: async () => {},
      getGlobalAsciiDefault: () => readGlobalAsciiDefault(storage),
      onApplyMountedAscii: (on, id) => { curAscii = !!on; synced.push({ id, on: !!on, mounted: true }); },
      onSyncAscii: (on, id) => { synced.push({ id, on: !!on, mounted: false }); },
    });
    return { bridge, els, synced, getCurAscii: () => curAscii, setCurAscii: (v) => { curAscii = !!v; }, writeGlobalAsciiDefault };
  };

  // Initial state: global default OFF.
  const run1 = await makeBridge();
  assert.equal(run1.els.get("ascii-scope").value, "follow");
  assert.equal(run1.els.get("ascii-mode").checked, false);

  // Add Tab #2 and set it to custom ON; add Tab #3 and set it to custom OFF.
  await run1.els.get("xfer-tab-add").onclick();
  run1.els.get("ascii-scope").value = "custom";
  run1.els.get("ascii-mode").checked = true;
  run1.setCurAscii(true);
  run1.bridge.saveCurrentPrefs();

  await run1.els.get("xfer-tab-add").onclick();
  run1.els.get("ascii-scope").value = "custom";
  run1.els.get("ascii-mode").checked = false;
  run1.setCurAscii(false);
  run1.bridge.saveCurrentPrefs();

  // Switch back to Tab #1 (still follow): must be OFF while Tab #2 stays custom ON.
  await run1.bridge.switchTo("link:1");
  assert.equal(run1.els.get("ascii-scope").value, "follow");
  assert.equal(run1.els.get("ascii-mode").checked, false);
  assert.equal(run1.bridge.manager.getLinkTab(2).asciiMode, true);
  assert.equal(run1.bridge.manager.getLinkTab(3).asciiMode, false);

  // Turn global default ON: Tab #1 (follow) turns ON; Tab #3 (custom OFF) MUST remain OFF!
  run1.writeGlobalAsciiDefault(true, storage);
  run1.bridge.syncGlobalAsciiDefault(true);
  assert.equal(run1.els.get("ascii-mode").checked, true, "Tab #1 following global must enable immediately");
  assert.equal(run1.bridge.manager.getLinkTab(1).asciiMode, true);
  assert.equal(run1.bridge.manager.getLinkTab(2).asciiMode, true);
  assert.equal(run1.bridge.manager.getLinkTab(3).asciiMode, false, "Tab #3 with custom OFF must ignore global toggle");

  // New Tab #4 created while global default is ON inherits follow -> ON.
  await run1.els.get("xfer-tab-add").onclick();
  assert.equal(run1.els.get("ascii-scope").value, "follow");
  assert.equal(run1.els.get("ascii-mode").checked, true, "New tab must inherit global default ON");

  // Simulated restart / update: rebuild bridge purely from persisted storage!
  const run2 = await makeBridge();
  assert.equal(run2.bridge.manager.getLinkTab(1).asciiMode, true, "Tab #1 (follow) restores ON after restart");
  assert.equal(run2.bridge.manager.getLinkTab(2).prefs.asciiScope, "custom");
  assert.equal(run2.bridge.manager.getLinkTab(2).asciiMode, true, "Tab #2 (custom ON) restores ON after restart");
  assert.equal(run2.bridge.manager.getLinkTab(3).prefs.asciiScope, "custom");
  assert.equal(run2.bridge.manager.getLinkTab(3).asciiMode, false, "Tab #3 (custom OFF) restores OFF after restart");
  assert.equal(run2.bridge.manager.getLinkTab(4).asciiMode, true, "Tab #4 (follow) restores ON after restart");
  assert.equal(run2.els.get("ascii-mode").checked, true, "Active tab #4 UI must be checked after restart");
  assert.equal(run2.els.get("rx-hint").hidden, false, "Active tab #4 ASCII pill must be visible after restart");

  // Switching to Tab #3 after restart shows custom OFF, switching to Tab #2 shows custom ON.
  await run2.bridge.switchTo("link:3");
  assert.equal(run2.els.get("ascii-scope").value, "custom");
  assert.equal(run2.els.get("ascii-mode").checked, false);
  await run2.bridge.switchTo("link:2");
  assert.equal(run2.els.get("ascii-scope").value, "custom");
  assert.equal(run2.els.get("ascii-mode").checked, true);
}

// 10) Issue #11: custom connection naming, standalone connection-names.json persistence,
//     #N suffix preservation across tabs/workflow/status, clearing, and reconnect/restart recovery.
{
  // Alias sanitization: strip newlines/tabs, max 32 chars, blank clears
  assert.equal(sanitizeConnectionAlias("  烧录器\r\n一号\t "), "烧录器 一号");
  assert.equal(sanitizeConnectionAlias("   \n\t "), "");
  assert.equal(Array.from(sanitizeConnectionAlias("测".repeat(45))).length, MAX_CONNECTION_ALIAS_LEN);

  // Display formatting: two COM7 connections with custom names MUST keep #1 / #2
  const d1 = formatTransferDisplayName({ id: 1, alias: "烧录器", prefs: { mode: "serial", port: "COM7" } });
  const d2 = formatTransferDisplayName({ id: 2, alias: "被测板", prefs: { mode: "serial", port: "COM7" } });
  assert.equal(d1.full, "烧录器 (COM7#1)");
  assert.equal(d1.tabLabel, "烧录器");
  assert.equal(d1.tabSub, "COM7#1");
  assert.equal(d2.full, "被测板 (COM7#2)");
  assert.equal(d2.tabSub, "COM7#2");

  // Named without endpoint still retains #N
  const dNoEp = formatTransferDisplayName({ id: 3, alias: "烧录器", prefs: { mode: "serial" } });
  assert.equal(dNoEp.full, "烧录器#3");
  assert.equal(dNoEp.tabLabel, "烧录器#3");
  assert.equal(dNoEp.tabSub, "");

  // Unnamed stays clean without extra parentheses or placeholders
  const dUnnamed = formatTransferDisplayName({ id: 1, alias: "", prefs: { mode: "serial", port: "COM7" } });
  assert.equal(dUnnamed.full, "COM7#1");
  assert.equal(dUnnamed.tabLabel, "主连接#1");
  assert.equal(dUnnamed.tabSub, "COM7");
  assert.equal(buildConnectionNameKey({ id: 1, prefs: { mode: "serial", port: "com7" } }), "COM7#1");

  // Flat JSON compatibility for hand-edited connection-names.json
  const flatStore = sanitizeConnectionNamesStore({ "COM7#1": "烧录器\n", "COM7#2": "   " });
  assert.deepEqual(flatStore.byKey, { "COM7#1": "烧录器" });

  // End-to-end bridge test: standalone naming file in KDock-Sessions, workflow slots, clear, and restart recovery
  const mk = (id, value = "") => ({
    id, value, textContent: "", innerHTML: "", hidden: false, disabled: false, checked: false,
    dataset: {}, style: {}, options: [], children: [], className: "", attrs: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    removeAttribute(k) { delete this.attrs[k]; },
    contains: () => false,
    appendChild(c) { this.children.push(c); return c; },
    insertBefore(c) { this.children.push(c); return c; },
    remove() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
    addEventListener() {}, removeEventListener() {},
  });
  let diskNames = {};
  let lastWrittenDir = "";
  const store = new Map([["kdock_sess_dir", "D:\\Downloads"]]);
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  const buildBridge = async (portVal = "COM7") => {
    const els = new Map([
      ["xfer-tabbar", mk("xfer-tabbar")],
      ["xfer-tabs", mk("xfer-tabs")],
      ["xfer-tab-add", mk("xfer-tab-add")],
      ["xfer-terminal-host", mk("xfer-terminal-host")],
      ["xfer-compare-host", mk("xfer-compare-host")],
      ["sess-dir", mk("sess-dir", "D:\\Downloads")],
      ["ports", mk("ports", portVal)],
    ]);
    const doc = {
      documentElement: { clientWidth: 1200, clientHeight: 800 },
      body: mk("body"),
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      createElement: (tag) => mk(tag),
      addEventListener() {}, removeEventListener() {},
    };
    const bridge = await createTransferTabsBridge({
      invoke: async (cmd, args) => {
        if (cmd === "read_connection_names") return structuredClone(diskNames);
        if (cmd === "write_connection_names") {
          lastWrittenDir = args.dir;
          diskNames = structuredClone(args.data);
          return `${args.dir}\\connection-names.json`;
        }
        return null;
      },
      prefsMod: {
        readStoredTransferPrefs: () => ({ mode: "serial", port: portVal }),
        captureTransferPrefsFromDom: () => ({ mode: "serial", port: els.get("ports").value }),
        applyTransferPrefsToDom: () => {},
      },
      doc,
      storage,
      en: (s) => s,
      getBaud: () => 115200,
      getMode: () => "serial",
      getRxMode: () => "text",
      fmtTs: () => "00:00:00.000",
      applyHooks: () => ({ switchMode() {}, setBaud() {}, setRxMode() {}, setShowNo() {}, setEncoding() {}, setRxOnly() {}, redrawRx() {} }),
      captureRuntime: () => ({ rxBuffer: [], rxPending: [], tailEntry: null, rxEntryNo: 0, clearFenceMs: 0, history: [], txDraft: "", sshPassDraft: "", rxPaused: false, asciiMode: false }),
      restoreRuntime: () => {},
      ensureMissingPort: () => {},
      onRefreshStats: async () => {},
    });
    return { bridge, els, doc };
  };

  const b1 = await buildBridge("COM7");
  // Add Tab #2 also targeting COM7
  await b1.els.get("xfer-tab-add").onclick();
  b1.bridge.manager.getLinkTab(2).prefs = { mode: "serial", port: "COM7" };
  b1.bridge.manager.persist();

  await b1.bridge.renameTab(1, "烧录器");
  await b1.bridge.renameTab(2, "被测板");

  assert.equal(lastWrittenDir, "D:\\Downloads\\KDock-Sessions", "connection-names.json must live in sessions root dir");
  assert.equal(diskNames.byKey["COM7#1"], "烧录器");
  assert.equal(diskNames.byKey["COM7#2"], "被测板");

  const wfSlots = b1.bridge.listWorkflowSlots();
  assert.equal(wfSlots[0].conn, "main#1", "Renaming must never change internal slotId / conn addressing");
  assert.equal(wfSlots[0].displayName, "烧录器 (COM7#1)");
  assert.equal(wfSlots[1].conn, "main#2");
  assert.equal(wfSlots[1].displayName, "被测板 (COM7#2)");

  // Simulate full restart with wiped localStorage connection_names + blank tab aliases: disk connection-names.json restores both!
  store.delete("kdock_connection_names");
  const savedTabs = JSON.parse(store.get("kdock_transfer_tabs"));
  for (const t of savedTabs.tabs) t.alias = "";
  store.set("kdock_transfer_tabs", JSON.stringify(savedTabs));

  const b2 = await buildBridge("COM7");
  assert.equal(b2.bridge.formatSlotDisplay(1), "烧录器 (COM7#1)", "Disk connection-names.json must restore Tab #1 alias");
  assert.equal(b2.bridge.formatSlotDisplay(2), "被测板 (COM7#2)", "Disk connection-names.json must restore Tab #2 alias");

  // Empty string clears custom name and removes mapping from connection-names.json
  await b2.bridge.renameTab(1, "   ");
  assert.equal(b2.bridge.formatSlotDisplay(1), "COM7#1");
  assert.equal("COM7#1" in diskNames.byKey, false);
  assert.equal(diskNames.byKey["COM7#2"], "被测板");
}

// 11) Display compare text extraction preserves genuine blank lines without repeating timestamps per row,
//     and background slot helpers cleanly target the originating slot.
{
  const leftTab = {
    asciiMode: false,
    prefs: { showTs: true, showDir: true, rxOnly: false, rxMode: "text" },
    rxBuffer: [{ dir: "RX", ts_ms: 1, text: "A\n\nB\n" }],
    rxPending: [],
  };
  const rightTab = {
    asciiMode: false,
    prefs: { showTs: true, showDir: true, rxOnly: false, rxMode: "text" },
    rxBuffer: [{ dir: "RX", ts_ms: 1, text: "A\nB\n" }],
    rxPending: [],
  };
  const leftOut = await formatTabVisibleText(leftTab, { fmtTs: () => "10:00:00.000" });
  const rightOut = await formatTabVisibleText(rightTab, { fmtTs: () => "10:00:00.000" });
  assert.equal(leftOut, "[10:00:00.000 RX] A\n\nB", "display compare must preserve genuine blank line and stamp timestamp only on frame head");
  assert.equal(rightOut, "[10:00:00.000 RX] A\nB", "continuation lines must not duplicate frame timestamp");
  assert.notEqual(leftOut, rightOut, "A\\n\\nB and A\\nB must never compare equal in display mode");
}

// 12) Phase 2A R3:
//     - Startup directly restoring non-1 slot (#2) passes explicit tab.id=2 to onAfterRestoreTab;
//     - Background paused slot with pre-existing tail "HE" -> switch to B -> A receives "HELLO\r\n" + tail "WO"
//       -> switch back to A and flush -> ONLY ["HELLO\r\n", "WO"], then "WORLD\r\n" replaces "WO" cleanly.
{
  const { completeTransferTail, flushPausedTransferQueue, updateTransferTail } = await import("../src/transfer-log.js");
  const makeEl = (id = "") => {
    const el = {
      id,
      value: "",
      textContent: "",
      className: "",
      hidden: false,
      checked: false,
      disabled: false,
      dataset: {},
      style: {},
      children: [],
      options: [],
      classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
      setAttribute() {},
      removeAttribute() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      appendChild(c) { this.children.push(c); return c; },
      insertBefore(c) { this.children.push(c); return c; },
      remove() {},
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  };
  const els = new Map([
    ["xfer-tabbar", makeEl("xfer-tabbar")],
    ["xfer-tabs", makeEl("xfer-tabs")],
    ["xfer-tab-add", makeEl("xfer-tab-add")],
    ["xfer-tab-compare", makeEl("xfer-tab-compare")],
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
  const store = new Map([[
    "kdock_transfer_tabs",
    JSON.stringify({
      version: 1,
      nextId: 3,
      activeId: 2,
      tabs: [
        { id: 1, kind: "link", prefs: { mode: "serial", port: "COM1" } },
        { id: 2, kind: "link", prefs: { mode: "serial", port: "COM2" } },
      ],
    }),
  ]]);
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  const restoredIds = [];
  let rxBuffer = [];
  let rxPending = [];
  let rxPausedQueue = [];
  let rxPausedCompletedTail = false;
  let rxPausedTail = null;
  let tailEntry = null;
  let rxEntryNo = 0;
  let rxPaused = false;

  const bridge = await createTransferTabsBridge({
    invoke: async () => null,
    prefsMod: {
      readStoredTransferPrefs: () => null,
      captureTransferPrefsFromDom: () => ({ mode: "serial" }),
      applyTransferPrefsToDom: () => {},
    },
    doc,
    storage,
    en: (s) => s,
    getBaud: () => 115200,
    getMode: () => "serial",
    getRxMode: () => "text",
    fmtTs: () => "00:00:00.000",
    applyHooks: () => ({ switchMode() {}, setBaud() {}, setRxMode() {}, setShowNo() {}, setEncoding() {}, setRxOnly() {}, redrawRx() {} }),
    captureRuntime: () => ({
      rxBuffer, rxPending, rxPausedQueue, rxPausedCompletedTail, rxPausedTail,
      tailEntry, rxEntryNo, clearFenceMs: 0, history: [], txDraft: "", sshPassDraft: "", rxPaused, asciiMode: false,
    }),
    restoreRuntime: (tab) => {
      rxBuffer = tab.rxBuffer || (tab.rxBuffer = []);
      rxPending = tab.rxPending || (tab.rxPending = []);
      rxPausedQueue = tab.rxPausedQueue || (tab.rxPausedQueue = []);
      rxPausedCompletedTail = !!tab.rxPausedCompletedTail;
      rxPausedTail = tab.rxPausedTail || null;
      tailEntry = tab.tailEntry || null;
      rxEntryNo = tab.rxEntryNo || 0;
      rxPaused = !!tab.rxPaused;
    },
    onAfterRestoreTab: (tab) => { restoredIds.push(tab?.id); },
    ensureMissingPort: () => {},
    onRefreshStats: async () => {},
  });

  // Startup directly restored slot #2 -> onAfterRestoreTab MUST receive explicit tab.id = 2!
  assert.equal(bridge.manager.activeLinkId, 2);
  assert.deepEqual(restoredIds, [2], "startup directly restoring non-1 slot must pass tab.id=2 to onAfterRestoreTab");

  // Switch to slot A (#1), stage tail "HE", pause slot A, switch to slot B (#2)
  await bridge.switchTo("link:1");
  tailEntry = updateTransferTail({ pending: rxPending, buffer: rxBuffer, tail: null, partial: { ts_ms: 10, text: "HE" }, nextNo: () => ++rxEntryNo });
  rxBuffer.push(...rxPending.splice(0));
  rxPaused = true;
  await bridge.switchTo("link:2");

  // While slot B is active, paused background slot A receives complete "HELLO\r\n" and next tail "WO"
  bridge.pushBgEntry(1, { dir: "RX", ts_ms: 20, text: "HELLO\r\n" }, { completeTail: completeTransferTail });
  bridge.pushBgTail(1, { ts_ms: 30, text: "WO" }, updateTransferTail);

  // Switch back to slot A and resume display -> MUST see ONLY ["HELLO\r\n", "WO"] (no stale "HE")!
  await bridge.switchTo("link:1");
  const flushed = flushPausedTransferQueue({
    buffer: rxBuffer,
    pending: rxPending,
    pausedQueue: rxPausedQueue,
    tail: tailEntry,
    completedTail: rxPausedCompletedTail,
    pausedTail: rxPausedTail,
    nextNo: () => ++rxEntryNo,
    maxRx: 2000,
  });
  tailEntry = flushed.tail;
  assert.deepEqual(rxBuffer.map((e) => e.text), ["HELLO\r\n", "WO"], "resuming background-paused slot must replace pre-pause HE with HELLO and keep live WO tail");

  // Subsequent "WORLD\r\n" replaces live "WO" tail cleanly
  completeTransferTail({ pending: rxPending, buffer: rxBuffer, tail: tailEntry, entry: { dir: "RX", ts_ms: 40, text: "WORLD\r\n" } });
  assert.deepEqual(rxBuffer.map((e) => e.text), ["HELLO\r\n", "WORLD\r\n"]);
}

console.log(JSON.stringify({ ok: true, tests: 12 }));
