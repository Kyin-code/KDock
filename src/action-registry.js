/**
 * Single Source of Truth for Topbar Application Menus <-> Shortcuts <-> Help (REQ-22 / REQ-06).
 *
 * Every topbar menu action declares its `shortcutId` directly against `SHORTCUT_DEFS` in
 * `src/shortcuts.js`, eliminating stale/hardcoded shortcut text and dead menu entries.
 */

export const TB_CORE_PAGES = [
  ["link", "传输", "nav.link"],
  ["usb", "监听", "nav.monitor"],
  ["agent", "Agent", "nav.agent"],
  ["talk", "讨论室", null],
  ["upgrade", "固件升级", "nav.upgrade"],
  ["flash", "烧录", "nav.flash"],
  ["files", "文件管理", "nav.files"],
  ["runtime", "运行结构", "nav.runtime"],
  ["env", "环境配置", "nav.env"],
];

export const TB_ADV_PAGES = [
  ["cmds", "命令表", null],
  ["kb", "浏览器", null],
  ["adb", "安卓 ADB", null],
  ["debug", "GDB 调试", null],
  ["scope", "示波器", null],
  ["logic", "逻辑分析仪", null],
  ["capture", "屏幕共享", null],
  ["chart", "实时图表", null],
  ["seq", "中控编排", null],
  ["batch", "批量文本", null],
  ["calc", "计算器", null],
  ["datacalc", "数据计算", null],
  ["ocr", "文字识别", null],
];

export const TB_PAGES = [...TB_CORE_PAGES, ...TB_ADV_PAGES];

/** All shortcut IDs referenced by the topbar menu registry (for automated parity checks). */
export const MENU_SHORTCUT_IDS = [
  "transfer.newConn",
  "app.find",
  "app.search",
  "transfer.clear",
  "transfer.toggleRxHex",
  "transfer.toggleTxHex",
  "nav.link",
  "nav.monitor",
  "nav.agent",
  "nav.upgrade",
  "nav.flash",
  "nav.files",
  "nav.runtime",
  "nav.env",
  "app.settings",
  "app.help",
  "app.shortcuts",
];

function liveKey(ctx, shortcutId, fallback = "") {
  if (!shortcutId) return fallback;
  const fromGetter = typeof ctx?.getShortcutManager === "function" ? ctx.getShortcutManager() : null;
  const mgr = (fromGetter && typeof fromGetter.bindingFor === "function") ? fromGetter : ctx?.shortcutManager;
  const binding = mgr?.bindingFor?.(shortcutId);
  return binding || "";
}

/**
 * Build the 5 topbar menu sections (`文件 / 编辑 / 视图 / 窗口 / 帮助`) using live
 * shortcut bindings from `getShortcutManager()` / `shortcutManager`.
 */
export function buildTopbarMenuSections(ctx) {
  const {
    openConnectDialog,
    loadSession,
    exportCsv,
    replaySession,
    importSeq,
    exportSeq,
    requestClose,
    findInPage,
    openGlobalSearch,
    clearTransferLog,
    copyTransferOutput,
    clearSendInput,
    isPaused,
    togglePause,
    isAutoscroll,
    toggleAutoscroll,
    isAsciiMode,
    toggleAsciiMode,
    showPage,
    currentPage,
    isShowTs,
    toggleShowTs,
    isShowNo,
    toggleShowNo,
    isShowDir,
    toggleShowDir,
    isRxHex,
    toggleRxHex,
    isTxHex,
    toggleTxHex,
    currentTheme,
    setTheme,
    openSettings,
    windowCmd,
    isTray,
    toggleTray,
    isAutostart,
    toggleAutostart,
    isReconnect,
    toggleReconnect,
    openPageHelp,
    pageHelpTopics,
    openHelpTopic,
  } = ctx;

  return [
    {
      id: "file",
      label: "文件",
      items: [
        { id: "file.newConn", t: "新建连接…", shortcutId: "transfer.newConn", get k() { return liveKey(ctx, "transfer.newConn"); }, run: (opener) => openConnectDialog(opener) },
        { sep: 1 },
        { id: "file.loadLog", t: "加载会话日志…", run: loadSession },
        { id: "file.exportCsv", t: "导出 CSV…", run: exportCsv },
        { id: "file.replay", t: "回放会话", run: replaySession },
        { sep: 1 },
        { id: "file.importSeq", t: "导入编排 JSON…", run: importSeq },
        { id: "file.exportSeq", t: "导出编排 JSON…", run: exportSeq },
        { sep: 1 },
        { id: "file.exit", t: "退出 KDock", k: "Alt+F4", run: requestClose },
      ],
    },
    {
      id: "edit",
      label: "编辑",
      items: [
        { id: "edit.find", t: "页内查找", shortcutId: "app.find", get k() { return liveKey(ctx, "app.find"); }, run: findInPage },
        { id: "edit.search", t: "全局搜索", shortcutId: "app.search", get k() { return liveKey(ctx, "app.search"); }, run: openGlobalSearch },
        { sep: 1 },
        { id: "edit.clearLog", t: "清空传输日志", shortcutId: "transfer.clear", get k() { return liveKey(ctx, "transfer.clear"); }, run: clearTransferLog },
        { id: "edit.copyLog", t: "复制全部输出", run: copyTransferOutput },
        { id: "edit.clearTx", t: "清空发送区", run: clearSendInput },
        { sep: 1 },
        { id: "edit.pause", t: "暂停显示", chk: isPaused, run: togglePause },
        { id: "edit.autoscroll", t: "自动滚动", chk: isAutoscroll, run: toggleAutoscroll },
        { id: "edit.ascii", t: "终端直连 (ASCII)", chk: isAsciiMode, run: toggleAsciiMode },
      ],
    },
    {
      id: "view",
      label: "视图",
      viewList: true,
      items: [
        ...TB_CORE_PAGES.map(([page, label, sid]) => ({
          id: `view.page.${page}`,
          t: label,
          shortcutId: sid || undefined,
          chk: () => currentPage?.() === page,
          get k() { return liveKey(ctx, sid); },
          run: () => showPage(page),
        })),
        { sep: 1 },
        ...TB_ADV_PAGES.map(([page, label]) => ({
          id: `view.page.${page}`,
          t: label,
          chk: () => currentPage?.() === page,
          run: () => showPage(page),
        })),
        { sep: 1 },
        { id: "view.ts", t: "时间戳", chk: isShowTs, run: toggleShowTs },
        { id: "view.no", t: "序号", chk: isShowNo, run: toggleShowNo },
        { id: "view.dir", t: "方向标记", chk: isShowDir, run: toggleShowDir },
        { id: "view.rxHex", t: "显示用 HEX", shortcutId: "transfer.toggleRxHex", chk: isRxHex, get k() { return liveKey(ctx, "transfer.toggleRxHex"); }, run: toggleRxHex },
        { id: "view.txHex", t: "发送用 HEX", shortcutId: "transfer.toggleTxHex", chk: isTxHex, get k() { return liveKey(ctx, "transfer.toggleTxHex"); }, run: toggleTxHex },
        { sep: 1 },
        { id: "view.themeDark", t: "暗色主题", chk: () => currentTheme() === "dark", run: () => setTheme("dark") },
        { id: "view.themeLight", t: "亮色主题", chk: () => currentTheme() === "light", run: () => setTheme("light") },
        { id: "view.themeAuto", t: "跟随系统", chk: () => currentTheme() === "auto", run: () => setTheme("auto") },
        { sep: 1 },
        { id: "view.settings", t: "设置…", shortcutId: "app.settings", get k() { return liveKey(ctx, "app.settings"); }, run: () => openSettings("general") },
      ],
    },
    {
      id: "window",
      label: "窗口",
      items: [
        { id: "win.min", t: "最小化", run: () => windowCmd("min") },
        { id: "win.toggleMax", t: "最大化 / 还原", run: () => windowCmd("toggle_max") },
        { sep: 1 },
        { id: "win.tray", t: "关闭到托盘", chk: isTray, run: toggleTray },
        { id: "win.autostart", t: "开机自启", chk: isAutostart, run: toggleAutostart },
        { id: "win.reconnect", t: "断线自动重连", chk: isReconnect, run: toggleReconnect },
      ],
    },
    {
      id: "help",
      label: "帮助",
      get items() {
        const topics = pageHelpTopics?.() || [];
        return [
          { id: "help.page", t: "本页帮助", pageHelp: true, shortcutId: "app.help", get k() { return liveKey(ctx, "app.help", "F1"); }, run: openPageHelp },
          ...(topics.length ? [{ section: "本页主题" }] : []),
          ...topics.map(([id, title]) => ({ id: `help.topic.${id}`, t: title, topic: id, run: () => openHelpTopic(id) })),
          { sep: 1 },
          { id: "help.shortcuts", t: "快捷键", shortcutId: "app.shortcuts", get k() { return liveKey(ctx, "app.shortcuts"); }, run: () => openSettings("shortcuts") },
          { id: "help.about", t: "关于 KDock", run: () => openSettings("about") },
        ];
      },
    },
  ];
}

/**
 * Pure parity validator for automated Node tests:
 * Verifies every menu `shortcutId` exists in `SHORTCUT_DEFS` with matching live bindings.
 */
export function validateActionRegistry(shortcutDefs) {
  const knownIds = new Set((shortcutDefs || []).map((d) => d.id));
  const missing = MENU_SHORTCUT_IDS.filter((id) => !knownIds.has(id));
  const noop = () => false;
  const ctx = new Proxy({
    shortcutManager: {
      bindingFor: (id) => (shortcutDefs || []).find((d) => d.id === id)?.defaultBinding || "",
    },
    currentPage: () => "link",
    currentTheme: () => "dark",
    pageHelpTopics: () => [],
  }, { get: (t, k) => (k in t ? t[k] : noop) });
  const sections = buildTopbarMenuSections(ctx);
  const mismatched = [];
  for (const sec of sections) {
    for (const item of sec.items) {
      if (!item.shortcutId) continue;
      const expected = (shortcutDefs || []).find((d) => d.id === item.shortcutId)?.defaultBinding || "";
      if (item.k !== expected) mismatched.push({ id: item.id, shortcutId: item.shortcutId, got: item.k, expected });
    }
  }
  return { ok: missing.length === 0 && mismatched.length === 0, missing, mismatched, sectionCount: sections.length, sections };
}
