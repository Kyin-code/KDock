import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  animateCollapse,
  cancelCollapse,
  clampRectToViewport,
  createBottomDock,
  createPanelInstancePool,
  createPanelRegistry,
  createSplitPaneHost,
  loadDockLayout,
  sanitizeDockLayout,
  saveDockLayout,
} from "../src/workbench-dock.js";
import { computeOverlayRect } from "../src/viewport-overlay.js";
import { buildTopbarMenuSections, MENU_SHORTCUT_IDS, validateActionRegistry } from "../src/action-registry.js";
import { SHORTCUT_DEFS } from "../src/shortcuts.js";
import {
  ALL_GROUPS_ID,
  DEFAULT_GROUP_ID,
  buildCmdGroupViews,
  createCustomCmdGroup,
  deleteCustomCmdGroup,
  filterCmdGroupItems,
  findCmdGroupByName,
  renameCmdGroup,
  renameCustomCmdGroup,
} from "../src/cmds-groups.js";
import { fetchUpgradeVersions, pickLocalFirmware } from "../src/upgrade-binding.js";
import { createTransferTabsBridge } from "../src/transfer-tabs.js";
import * as transferPrefsMod from "../src/transfer-prefs.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// 1) WorkbenchDock: layout persistence strips credentials & clamps ratios/slots + monitor unplug recovery
{
  const dirty = {
    slot: "bottom",
    ratio: 99,
    password: "secret",
    token: "abc",
    panels: [
      { id: "term-1", type: "terminal", slot: "bottom", ratio: 0.01, apiKey: "leaked", secret: "no" },
      { id: "term-1", type: "terminal", slot: "invalid", ratio: 0.5 }, // duplicate id ignored
      { id: "bad", type: "" },
    ],
  };
  const clean = sanitizeDockLayout(dirty);
  assert.equal(clean.version, 1);
  assert.equal(clean.ratio, 0.72, "ratio must clamp to MAX_RATIO");
  assert.equal("password" in clean, false);
  assert.equal("token" in clean, false);
  assert.equal(clean.panels.length, 1);
  assert.equal(clean.panels[0].ratio, 0.12, "panel ratio must clamp to MIN_RATIO");
  assert.equal("apiKey" in clean.panels[0], false);
  assert.equal("secret" in clean.panels[0], false);

  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  saveDockLayout("kdock_test_dock", dirty, { storage });
  const reloaded = loadDockLayout("kdock_test_dock", { storage });
  assert.deepEqual(reloaded, clean);

  // Monitor unplug / DPI change: off-screen coords must clamp inside active viewport
  const recovered = clampRectToViewport(
    { left: 2600, top: -300, width: 1400, height: 900 },
    { width: 900, height: 600, safeTop: 42 },
    8,
  );
  assert.ok(recovered.left >= 8 && recovered.left + recovered.width <= 892, JSON.stringify(recovered));
  assert.ok(recovered.top >= 42 && recovered.top + recovered.height <= 592, JSON.stringify(recovered));
}

// 2) Decoupled instance lifecycle across BottomDock & SplitPaneHost (no reconnect, no draft loss, no listener stacking)
{
  let createCalls = 0;
  let mounts = 0;
  let unmounts = 0;
  const registry = createPanelRegistry();
  registry.register("session", {
    label: "Session",
    createInstance: ({ id }) => {
      createCalls += 1;
      return { id, draft: "AT+VER", connected: true };
    },
    mount: (_container, state) => {
      mounts += 1;
      state.mounted = true;
    },
    unmount: (_container, state) => {
      unmounts += 1;
      state.mounted = false;
    },
  });
  const pool = createPanelInstancePool(registry);
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const bodyA = { id: "bodyA" };
  const bodyB = { id: "bodyB" };

  const dock = createBottomDock({ id: "t1", registry, pool, storage });
  dock.bindBody(bodyA);
  const rec1 = dock.openPanel("session", { panelId: "s1" });
  assert.equal(createCalls, 1);
  assert.equal(mounts, 1);
  assert.equal(rec1.state.draft, "AT+VER");

  // Re-opening / collapsing / moving to SplitPaneHost reuses the exact same instance
  dock.setCollapsed(true, { animate: false });
  dock.setCollapsed(false, { animate: false });
  const split = createSplitPaneHost({ id: "s1-host", registry, pool, storage });
  split.bindBody(bodyB);
  const rec2 = split.addComponent("session", { panelId: "s1" });
  assert.equal(rec2, rec1, "moving panel across slots must reuse live instance");
  assert.equal(createCalls, 1, "moving panel must never recreate/reconnect instance");
  assert.equal(rec2.state.draft, "AT+VER");
  assert.equal(unmounts, 1, "previous container must cleanly unmount before mounting new container");
  assert.equal(mounts, 2);

  // SplitPaneHost.autoOpen respects user dismissal & never forcefully re-opens
  assert.equal(split.removeComponent("s1", { byUser: true }), true);
  assert.equal(split.wasUserClosed("s1"), true);
  assert.deepEqual(split.autoOpen("session", { panelId: "s1" }), { opened: false, reason: "user-dismissed" });
  split.addComponent("session", { panelId: "s1", fromUser: true });
  assert.equal(split.wasUserClosed("s1"), false);
}

// 3) Smooth collapse animation primitive (#43 / #44) under reducedMotion
{
  const el = {
    hidden: false,
    dataset: {},
    style: { removeProperty() {} },
  };
  await animateCollapse(el, false, { reducedMotion: true });
  assert.equal(el.hidden, true);
  assert.equal(el.dataset.collapsed, "1");
  await animateCollapse(el, true, { reducedMotion: true });
  assert.equal(el.hidden, false);
  assert.equal(el.dataset.collapsed, "0");
}

// 4) ViewportOverlay geometry math across 1920x1032, 1296x869, 900x600 & 150% zoom logical viewports
{
  const scenarios = [
    // REQ-02 1080P maximized: tall "More" popover anchored above bottom toolbar must never exceed titlebar
    {
      name: "1080p-more-upward",
      anchorRect: { left: 1760, right: 1850, top: 820, bottom: 848, width: 90, height: 28 },
      overlaySize: { width: 420, height: 900 },
      viewport: { width: 1920, height: 1032, safeTop: 42 },
      preferredSide: "top",
      preferredAlign: "end",
    },
    // Short 900x600 viewport upward popover with scroll clamp
    {
      name: "900x600-more-upward",
      anchorRect: { left: 780, right: 870, top: 430, bottom: 458, width: 90, height: 28 },
      overlaySize: { width: 400, height: 620 },
      viewport: { width: 900, height: 600, safeTop: 42 },
      preferredSide: "top",
      preferredAlign: "end",
    },
    // 150% zoom logical viewport (600x400) topbar dropdown near right edge
    {
      name: "150pct-topbar-right-menu",
      anchorRect: { left: 520, right: 590, top: 6, bottom: 34, width: 70, height: 28 },
      overlaySize: { width: 240, height: 480 },
      viewport: { width: 600, height: 400, safeTop: 42 },
      preferredSide: "bottom",
      preferredAlign: "end",
    },
    // Anchor near very top wanting upward placement must auto-flip downward
    {
      name: "top-edge-auto-flip",
      anchorRect: { left: 100, right: 180, top: 48, bottom: 76, width: 80, height: 28 },
      overlaySize: { width: 260, height: 220 },
      viewport: { width: 1296, height: 869, safeTop: 42 },
      preferredSide: "top",
      preferredAlign: "start",
    },
  ];

  for (const sc of scenarios) {
    const res = computeOverlayRect(sc);
    assert.ok(res.top >= sc.viewport.safeTop, `${sc.name}: top ${res.top} < safeTop ${sc.viewport.safeTop}`);
    assert.ok(res.top + res.height <= sc.viewport.height - 8, `${sc.name}: bottom ${res.top + res.height} > ${sc.viewport.height - 8}`);
    assert.ok(res.left >= 8, `${sc.name}: left ${res.left} < 8`);
    assert.ok(res.left + res.width <= sc.viewport.width - 8, `${sc.name}: right ${res.left + res.width} > ${sc.viewport.width - 8}`);
    if (sc.name === "top-edge-auto-flip") {
      assert.equal(res.flipped, true, "near top edge must flip to bottom");
      assert.equal(res.side, "bottom");
    }
    if (sc.name === "1080p-more-upward" || sc.name === "900x600-more-upward") {
      assert.equal(res.scrollable, true, `${sc.name} oversized overlay must enable scroll`);
    }
  }
}

// 5) ActionRegistry <-> SHORTCUT_DEFS 100% single-source parity (REQ-22)
{
  const parity = validateActionRegistry(SHORTCUT_DEFS);
  assert.equal(parity.ok, true, `ActionRegistry parity failed: ${JSON.stringify(parity)}`);
  assert.equal(parity.sectionCount, 5);
  const fileItems = parity.sections.find((s) => s.id === "file").items;
  assert.equal(fileItems.some((i) => i.t === "保存会话日志…"), false, "obsolete manual Save Log menu entry must be removed");
  assert.equal(fileItems.some((i) => i.id === "file.newConn" && i.k === "Ctrl+Alt+C"), true);
  const viewItems = parity.sections.find((s) => s.id === "view").items;
  assert.equal(viewItems.some((i) => i.id === "view.rxHex" && i.k === "Ctrl+Alt+H"), true);
  assert.equal(viewItems.some((i) => i.id === "view.txHex" && i.k === "Ctrl+Alt+J"), true);
}

// 6) Command Table Group architecture (REQ-11)
{
  const table = {
    groups: [
      { name: "文件", items: [{ name: "ls", args: "-la", desc: "列目录" }] },
      { name: "系统", items: [{ name: "uname", args: "-a", desc: "内核" }] },
    ],
  };
  let views = buildCmdGroupViews(table.groups);
  assert.equal(views[0].id, ALL_GROUPS_ID);
  assert.equal(views[0].count, 2);
  assert.equal(views[1].id, DEFAULT_GROUP_ID);
  assert.equal(views[1].count, 2);

  const created = createCustomCmdGroup(table, "板级调试");
  assert.equal(created.ok, true);
  assert.equal(createCustomCmdGroup(table, "板级调试").error, "duplicate");
  created.group.items.push({ name: "ota", args: "", desc: "启动 OTA" });

  views = buildCmdGroupViews(table.groups);
  assert.equal(views.length, 3);
  assert.equal(views[2].kind, "custom");
  assert.equal(views[2].count, 1);

  assert.equal(deleteCustomCmdGroup(table, table.groups[0]).error, "builtin", "cannot delete builtin group");
  assert.equal(renameCustomCmdGroup(table, created.group, "OTA 调试").ok, true);
  const hits = filterCmdGroupItems([created.group], "ota");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].items[0].name, "ota");
  assert.equal(deleteCustomCmdGroup(table, created.group).ok, true);
  assert.equal(table.groups.length, 2);
}

// 7) Static Wave 1 structural guardrails (REQ-01/02/07/11/#40)
{
  const html = read("index.html");
  const glassCss = read("src/styles/glass-scenes.css");
  const legacyCss = read("src/styles/legacy-pages.css");

  const tabsAt = html.indexOf('id="xfer-tabbar"');
  assert.ok(html.indexOf('id="xfer-work-mode"') < tabsAt && tabsAt < html.indexOf('class="inpane txpane"'),
    "#xfer-tabbar must sit between the mode toolbar and the input editor");
  // Removed redundant controls on Transfer
  for (const deadId of ['id="qs-list"', 'id="qs-edit"', 'id="out-clock"', 'id="loop"', 'id="rx-only"', 'id="show-delta"', 'id="sess-dir"', 'id="save"']) {
    assert.equal(html.includes(deadId), false, `Removed control ${deadId} must not remain in index.html`);
  }
  // Moved path template & rx-framing into Settings -> General
  const genIdx = html.indexOf('data-setpane="general"');
  const themeIdx = html.indexOf('data-setpane="theme"');
  const tplIdx = html.indexOf('id="sess-path-tpl"');
  const frmIdx = html.indexOf('id="rx-framing"');
  assert.ok(tplIdx > genIdx && tplIdx < themeIdx, "#sess-path-tpl must reside inside Settings -> General");
  assert.ok(frmIdx > genIdx && frmIdx < themeIdx, "#rx-framing must reside inside Settings -> General");

  // Upgrade bottom dock exists; old right upgrade sidebar removed
  assert.ok(html.includes('id="upg-bottom-dock"'), "Upgrade bottom dock must exist");
  assert.equal(html.includes('data-param="upgrade"'), false, "Old right-side upgrade parameter sidebar must be removed");
  assert.equal(html.includes('data-param="link"'), false, "Old right-side transfer parameter sidebar must be removed");

  // CLion translucent gutter & vertical divider restored
  assert.match(glassCss, /#rx\.lognum\s+\.nox\s*\{[^}]*border-right:\s*1px\s+solid/, "CLion translucent vertical divider must be active on #rx.lognum .nox");
  assert.match(legacyCss, /\.lognum\s+\.nox\s*\{[^}]*border-right:\s*1px\s+solid/, "CLion vertical divider must be defined in legacy-pages.css");

  // #40 single-pass translucency: artificial opaque floors removed
  assert.doesNotMatch(glassCss, /max\(58%,\s*var\(--glass-surf\)\)/);
  assert.doesNotMatch(glassCss, /max\(64%,\s*var\(--glass-card\)\)/);
  assert.doesNotMatch(glassCss, /max\(68%,\s*var\(--glass-card\)\)/);
}

// 8) Track 1B R2 Regressions: live getShortcutManager + dock unified mount/hidden + stale firmware guard + editor duplicate rename
{
  // 8a) Late-bound getShortcutManager (CR #302-1 + QA3 #313): built before bindShortcuts(), reflects live rebinds immediately
  let liveMgr = null;
  const noop = () => false;
  const sections = buildTopbarMenuSections(new Proxy({
    getShortcutManager: () => liveMgr,
    currentPage: () => "link",
    currentTheme: () => "dark",
    pageHelpTopics: () => [],
  }, { get: (t, k) => (k in t ? t[k] : noop) }));
  const findItem = (sid) => sections.flatMap((s) => s.items).find((it) => it.shortcutId === sid);
  assert.equal(findItem("transfer.newConn").k, "", "before bindShortcuts() returns empty string without throwing");
  const bindings = new Map(SHORTCUT_DEFS.map((d) => [d.id, d.defaultBinding]));
  liveMgr = { bindingFor: (id) => bindings.get(id) || "" };
  for (const sid of MENU_SHORTCUT_IDS) {
    assert.equal(findItem(sid).k, bindings.get(sid), `live shortcut ${sid} must resolve after late bindShortcuts()`);
  }
  bindings.set("transfer.newConn", "Ctrl+Alt+N");
  assert.equal(findItem("transfer.newConn").k, "Ctrl+Alt+N", "live shortcut rebind must update menu .k immediately");

  // 8b) WorkbenchDock unified ensure+mount+hidden across reload-collapsed -> expand -> openPanel -> closePanel & SplitPaneHost select (CR #302-3)
  let mountedIds = [];
  const reg2 = createPanelRegistry();
  reg2.register("p", {
    label: "P",
    createInstance: ({ id }) => ({ id }),
    mount: (_el, st) => { mountedIds.push(st.id); },
  });
  const store2 = new Map();
  const storage2 = { getItem: (k) => store2.get(k) ?? null, setItem: (k, v) => store2.set(k, v) };
  saveDockLayout("kdock_dock_r2", {
    slot: "bottom",
    collapsed: true,
    ratio: 0.3,
    activeId: "a",
    panels: [{ id: "a", type: "p" }, { id: "b", type: "p" }],
  }, { storage: storage2 });
  const bodyEl = { hidden: false, dataset: {}, style: { removeProperty() {} } };
  const dock2 = createBottomDock({ id: "r2", registry: reg2, storage: storage2 });
  dock2.bindBody(bodyEl);
  assert.equal(bodyEl.hidden, true, "reloading collapsed dock must keep body hidden");
  assert.deepEqual(mountedIds, [], "collapsed reload must not prematurely mount");
  dock2.setCollapsed(false, { animate: false });
  assert.equal(bodyEl.hidden, false, "expanding reloaded dock must clear hidden");
  assert.deepEqual(mountedIds, ["a"], "expanding reloaded dock must ensure + mount active panel");
  dock2.setCollapsed(true, { animate: false });
  assert.equal(bodyEl.hidden, true);
  dock2.openPanel("p", { panelId: "c" });
  assert.equal(bodyEl.hidden, false, "openPanel after collapse must clear hidden");
  assert.equal(mountedIds.at(-1), "c");
  dock2.closePanel("c");
  assert.equal(mountedIds.at(-1), "b", "closePanel fallback to stored panel b must ensure + mount b");

  // SplitPaneHost reload -> selectComponent / removeComponent
  saveDockLayout("kdock_split_r2s", {
    slot: "right",
    collapsed: true,
    ratio: 0.36,
    activeId: "x",
    panels: [{ id: "x", type: "p" }, { id: "y", type: "p" }],
  }, { storage: storage2 });
  const splitBody = { hidden: false, dataset: {}, style: { removeProperty() {} } };
  const split2 = createSplitPaneHost({ id: "r2s", registry: reg2, storage: storage2 });
  split2.bindBody(splitBody);
  assert.equal(splitBody.hidden, true);
  assert.equal(split2.selectComponent("y"), true);
  assert.equal(splitBody.hidden, false, "selectComponent must ensure+mount and clear hidden");
  assert.equal(mountedIds.at(-1), "y");
  split2.removeComponent("y");
  assert.equal(mountedIds.at(-1), "x", "removeComponent fallback must ensure+mount stored panel x");

  // cancelCollapse clears inline styles & dataset.collapsing
  const animEl = {
    hidden: false,
    dataset: { collapsing: "collapsing" },
    removed: [],
    style: { removeProperty(k) { animEl.removed.push(k); } },
  };
  cancelCollapse(animEl);
  assert.equal("collapsing" in animEl.dataset, false);
  assert.ok(animEl.removed.includes("height") && animEl.removed.includes("transition"));

  // 8c) Stale async firmware version & local pick guard (CR #302-4)
  let current = true;
  let fillCalls = 0;
  let stateCalls = 0;
  const verRes = await fetchUpgradeVersions({
    source: "server",
    local: null,
    url: "http://example.invalid/fw",
    invoke: async () => {
      current = false; // simulate user switching source or starting newer query mid-flight
      return [{ version: "1.0.0", name: "stale.fw", url: "http://example.invalid/stale.fw" }];
    },
    fillVersions: () => { fillCalls += 1; },
    pushSys: () => {},
    upgState: () => { stateCalls += 1; },
    toast: () => {},
    isCurrent: () => current,
  });
  assert.equal(verRes.stale, true, "stale server_fw_list response must be discarded");
  assert.equal(fillCalls, 0, "stale response must never overwrite version dropdown");
  assert.equal(stateCalls, 1, "only initial loading state may fire, never stale completion state");

  let pickCurrent = true;
  let pickFills = 0;
  const pickRes = await pickLocalFirmware({
    dlgOpen: async () => "C:\\fw\\demo.fw",
    readFile: async () => {
      pickCurrent = false;
      return new Uint8Array([1, 2, 3]);
    },
    invoke: async () => ({ version: "2.0.0" }),
    fillVersions: () => { pickFills += 1; },
    pushSys: () => {},
    upgState: () => {},
    isCurrent: () => pickCurrent,
  });
  assert.equal(pickRes, null, "stale pickLocalFirmware must return null");
  assert.equal(pickFills, 0, "stale pickLocalFirmware must not mutate versions");

  // 8d) REQ-11 command group editor rename duplicate/empty interception (CR #302-5)
  const tbl = {
    groups: [
      { name: "文件", items: [] },
      { name: "OTA", builtin: false, items: [] },
      { name: "产测", builtin: false, items: [] },
    ],
  };
  assert.equal(renameCmdGroup(tbl, tbl.groups[1], "产测", { allowBuiltin: true }).error, "duplicate");
  assert.equal(renameCmdGroup(tbl, tbl.groups[1], "  ota  ", { allowBuiltin: true }).ok, true);
  assert.equal(renameCmdGroup(tbl, tbl.groups[1], "文件", { allowBuiltin: true }).error, "duplicate");
  assert.equal(renameCmdGroup(tbl, tbl.groups[1], "   ", { allowBuiltin: true }).error, "empty");
  assert.equal(renameCmdGroup(tbl, tbl.groups[0], "OTA", { allowBuiltin: true }).error, "duplicate");
  assert.equal(tbl.groups[1].name, "ota");
  assert.equal(findCmdGroupByName(tbl, "OTA")?.name, "ota", "unified case-insensitive group lookup");
  assert.equal(createCustomCmdGroup(tbl, "OTA").error, "duplicate", "createCustomCmdGroup uses unified case-insensitive check");

  // 8e) Track 1B R3: cancelCollapse restores pre-existing inline min-height (CR #331-1)
  {
    const styles = new Map([["min-height", "48px"]]);
    const el = {
      hidden: false,
      dataset: {},
      scrollHeight: 120,
      offsetHeight: 0,
      getBoundingClientRect: () => ({ height: 120 }),
      addEventListener() {},
      removeEventListener() {},
      style: {
        getPropertyValue: (k) => styles.get(k) || "",
        setProperty: (k, v) => styles.set(k, String(v)),
        removeProperty: (k) => styles.delete(k),
        set minHeight(v) { styles.set("min-height", String(v)); },
        set height(v) { styles.set("height", String(v)); },
        set opacity(v) { styles.set("opacity", String(v)); },
        set overflow(v) { styles.set("overflow", String(v)); },
        set transition(v) { styles.set("transition", String(v)); },
      },
    };
    const p = animateCollapse(el, false, { durationMs: 200, reducedMotion: false });
    assert.equal(styles.get("min-height"), "0px", "during collapse transition min-height must temporarily be 0px");
    cancelCollapse(el);
    await p;
    assert.equal(styles.get("min-height"), "48px", "cancelCollapse must restore original inline min-height");
    assert.equal("collapsing" in el.dataset, false);
  }

  // 8f) Track 1B R3: main_slot_ensure epoch & page guard on addNewTab (CR #331-2)
  {
    const mkEl = (tag = "div") => {
      const el = {
        tagName: tag.toUpperCase(),
        hidden: false,
        disabled: false,
        checked: false,
        value: "",
        textContent: "",
        title: "",
        dataset: {},
        children: [],
        style: { setProperty() {}, removeProperty() {} },
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        setAttribute() {},
        getAttribute: () => "",
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        append(...kids) { this.children.push(...kids); },
        appendChild(k) { this.children.push(k); return k; },
        remove() {},
        focus() {},
        select() {},
      };
      Object.defineProperty(el, "innerHTML", { get: () => "", set() { el.children = []; } });
      return el;
    };
    const els = new Map([
      ["xfer-tabbar", mkEl("div")],
      ["xfer-terminal-host", mkEl("div")],
      ["xfer-compare-host", mkEl("div")],
      ["xfer-tab-add", mkEl("button")],
      ["rx", mkEl("div")],
      ["tx", mkEl("textarea")],
      ["mode", mkEl("select")],
    ]);
    const doc = {
      getElementById: (id) => els.get(id) || null,
      createElement: (tag) => mkEl(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      body: mkEl("body"),
    };
    const kv = new Map();
    const storage = { getItem: (k) => kv.get(k) ?? null, setItem: (k, v) => kv.set(k, String(v)), removeItem: (k) => kv.delete(k) };
    let currentPage = "link";
    let addOpenedCalls = 0;
    let releaseEnsure = null;
    const bridge = await createTransferTabsBridge({
      invoke: (cmd, args) => {
        if (cmd === "main_slot_ensure" && args?.slotId >= 3) {
          return new Promise((resolve) => { releaseEnsure = resolve; });
        }
        if (cmd === "conn_names_get") return Promise.resolve({ byKey: {}, bySlot: {} });
        return Promise.resolve({ ok: true });
      },
      prefsMod: transferPrefsMod,
      doc,
      storage,
      en: (s) => s,
      getBaud: () => 115200,
      getMode: () => "serial",
      getRxMode: () => "text",
      fmtTs: () => "00:00:00",
      applyHooks: () => ({ switchMode() {}, setBaud() {}, setRxMode() {}, setShowNo() {}, setEncoding() {}, setRxOnly() {}, redrawRx() {} }),
      captureRuntime: () => ({ rxBuffer: [], rxPending: [], tailEntry: null, rxEntryNo: 0, clearFenceMs: 0, history: [], txDraft: "", sshPassDraft: "", rxPaused: false, asciiMode: false }),
      restoreRuntime: () => {},
      ensureMissingPort: () => {},
      onRefreshStats: async () => {},
      getPageContext: () => currentPage,
      onAddTabOpened: () => { addOpenedCalls += 1; },
    });
    // Create Tab #2 normally first
    await bridge.addNewTab();
    assert.equal(bridge.manager.activeLinkId, 2);
    assert.equal(addOpenedCalls, 1);

    // Scenario A: Start addNewTab (#3), user switches back to Tab #1 while main_slot_ensure is pending
    const pendingTab3 = bridge.addNewTab();
    await bridge.switchTo("link:1");
    assert.equal(bridge.manager.activeLinkId, 1);
    releaseEnsure();
    await pendingTab3;
    assert.equal(bridge.manager.linkTabs().length, 3, "new Tab #3 must be preserved in tab list");
    assert.equal(bridge.manager.activeLinkId, 1, "delayed main_slot_ensure must NOT steal active tab away from Tab #1");
    assert.equal(addOpenedCalls, 1, "delayed main_slot_ensure must NOT pop stale connect dialog");

    // Scenario B: Start addNewTab (#4), user leaves Transfer page ("link" -> "agent") while pending
    const pendingTab4 = bridge.addNewTab();
    currentPage = "agent";
    releaseEnsure();
    await pendingTab4;
    assert.equal(bridge.manager.linkTabs().length, 4, "new Tab #4 must still be preserved");
    assert.equal(bridge.manager.activeLinkId, 1, "leaving Transfer page must prevent auto-switch");
    assert.equal(addOpenedCalls, 1, "leaving Transfer page must prevent stale connect dialog");
  }
}

console.log(JSON.stringify({ ok: true, suites: 8, wave: "V5-Wave1-Unit" }, null, 2));
