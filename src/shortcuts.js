/**
 * KDock 快捷键：动作清单、持久化、冲突检查、键盘分发和设置页编辑器。
 *
 * 设计取舍参考 JetBrains：动作而不是控件作为配置单位；显示默认值与自定义值；
 * 同一个组合键只能绑定一个动作；设置页可按名称搜索，并支持单项/全部恢复默认。
 * 导航类默认使用 Ctrl+Alt+数字，避免抢占输入框里的普通按键。
 */

export const SHORTCUT_STORAGE_KEY = "kdock_shortcuts";

export const SHORTCUT_GROUPS = [
  { id: "app", titleZh: "应用", titleEn: "Application" },
  { id: "nav", titleZh: "页面导航", titleEn: "Navigation" },
  { id: "tools", titleZh: "工作区动作", titleEn: "Workspace actions" },
];

// 将中英文标题、说明成对声明，减少首屏脚本中的重复字段名。
function shortcut(id, group, defaultBinding, [titleZh, titleEn], [descZh, descEn]) {
  return { id, group, defaultBinding, titleZh, titleEn, descZh, descEn };
}

export const SHORTCUT_DEFS = [
  shortcut("app.find", "app", "Ctrl+F",
    ["页内查找", "Find in page"],
    ["查找当前日志、对话或页面文本。F3 下一处，Shift+F3 上一处。", "Find text in the current log, conversation or page. F3 for next, Shift+F3 for previous."]),
  shortcut("app.search", "app", "Ctrl+Shift+F",
    ["全局搜索", "Search everywhere"],
    ["搜索设置、日志、Agent 工作区和对话。", "Search settings, logs, Agent workspaces and chats."]),
  shortcut("app.settings", "app", "Ctrl+,",
    ["打开设置", "Open Settings"],
    ["打开设置窗口，并保留上次所在分类。", "Open Settings and keep the current section."]),
  shortcut("app.shortcuts", "app", "Ctrl+Alt+K",
    ["快捷键设置", "Keyboard shortcuts"],
    ["直接打开设置里的快捷键动作清单。", "Open the keyboard shortcut action list."]),
  shortcut("app.help", "app", "F1",
    ["上下文帮助", "Context help"],
    ["打开所选分区、当前设置分类或页面的说明。", "Open help for the focused section, settings category or page."]),
  shortcut("nav.next", "nav", "Ctrl+PageDown",
    ["下一个常用页面", "Next primary page"],
    ["在左栏常用入口之间循环，不进入高级工具。", "Cycle through primary navigation entries, skipping Advanced tools."]),
  shortcut("nav.prev", "nav", "Ctrl+PageUp",
    ["上一个常用页面", "Previous primary page"],
    ["在左栏常用入口之间反向循环。", "Cycle backwards through primary navigation entries."]),
  shortcut("nav.link", "nav", "Ctrl+Alt+1",
    ["转到传输", "Go to Transfer"],
    ["打开主连接、收发日志和发送输入区。", "Open the main link, traffic log and send box."]),
  shortcut("nav.monitor", "nav", "Ctrl+Alt+2",
    ["转到监听", "Go to Monitor"],
    ["打开 USB / 网络抓包与诊断。", "Open USB/network capture and diagnostics."]),
  shortcut("nav.agent", "nav", "Ctrl+Alt+3",
    ["转到 Agent", "Go to Agent"],
    ["打开 Agent 会话和当前工作区信息。", "Open the Agent conversation and workspace information."]),
  shortcut("nav.flash", "nav", "Ctrl+Alt+4",
    ["转到烧录", "Go to Flash"],
    ["打开调试探针、厂商 ROM 和 KDock OTA 烧录。", "Open probe, vendor ROM and KDock OTA flashing."]),
  shortcut("nav.files", "nav", "Ctrl+Alt+5",
    ["转到文件管理", "Go to Files"],
    ["打开设备文件、FTP/TFTP 与本地取送。", "Open device files, FTP/TFTP and local transfers."]),
  shortcut("nav.runtime", "nav", "Ctrl+Alt+6",
    ["转到运行结构", "Go to Runtime graph"],
    ["打开固件调用图、链路和函数搜索。", "Open firmware call graph, chains and function search."]),
  shortcut("nav.env", "nav", "Ctrl+Alt+7",
    ["转到环境配置", "Go to Environment"],
    ["打开驱动、工具链和分析器状态。", "Open driver, toolchain and analyzer status."]),
  shortcut("nav.upgrade", "nav", "Ctrl+Alt+8",
    ["转到固件升级", "Go to Firmware"],
    ["打开 KDock 固件包和版本升级。", "Open KDock firmware packages and version upgrade."]),
  shortcut("transfer.clear", "tools", "Ctrl+Alt+L",
    ["清空传输日志", "Clear transfer log"],
    ["仅在传输页生效；同时清空界面日志和后端记录。", "Only on Transfer: clear both the visible log and backend history."]),
  shortcut("transfer.focus", "tools", "Ctrl+Alt+T",
    ["聚焦发送输入框", "Focus send box"],
    ["转到传输页，并把光标放进发送输入框。", "Open Transfer and focus the send box."]),
  shortcut("transfer.newConn", "tools", "Ctrl+Alt+C",
    ["连接配置 / 新建连接", "Connect / New session"],
    ["打开 Xshell 风格连接配置弹窗，快速配置串口/网络/SSH。", "Open the connection modal to configure or create a session."]),
  shortcut("transfer.toggleRxHex", "tools", "Ctrl+Alt+H",
    ["切换显示 文本/HEX", "Toggle RX Text/HEX"],
    ["在传输页切换接收日志的文本与 HEX 显示模式。", "Toggle Transfer receive view between Text and HEX."]),
  shortcut("transfer.toggleTxHex", "tools", "Ctrl+Alt+J",
    ["切换发送 文本/HEX", "Toggle TX Text/HEX"],
    ["在传输页切换发送区的文本与 HEX 编码模式。", "Toggle Transfer send encoding between Text and HEX."]),
  shortcut("agent.new", "tools", "Ctrl+Alt+N",
    ["新建 Agent 会话", "New Agent session"],
    ["在当前 Agent 工作区里创建一个新会话。", "Create a new session in the current Agent workspace."]),
  shortcut("agent.focus", "tools", "Ctrl+Alt+A",
    ["聚焦 Agent 输入框", "Focus Agent composer"],
    ["转到 Agent 页并聚焦对话输入框。", "Open Agent and focus the conversation composer."]),
  shortcut("batch.nextDiff", "tools", "F7",
    ["批量文本：下一处差异", "Batch text: next difference"],
    ["仅在批量文本的比对视图已打开时生效。", "Works only while the Batch text comparison view is open."]),
  shortcut("batch.prevDiff", "tools", "Shift+F7",
    ["批量文本：上一处差异", "Batch text: previous difference"],
    ["仅在批量文本的比对视图已打开时生效。", "Works only while the Batch text comparison view is open."]),
  shortcut("capture.fullscreen", "tools", "F11",
    ["屏幕共享：切换全屏", "Screen share: toggle fullscreen"],
    ["仅在屏幕共享页生效；Esc 仍用于退出全屏。", "Only on Screen share; Esc still exits fullscreen."]),
  shortcut("browser.reload", "tools", "Ctrl+R",
    ["浏览器：重新加载", "Browser: reload"],
    ["仅在浏览器页生效；重新加载当前页面并保留其它标签。", "Only on Browser; reload the active page without replacing other tabs."]),
  shortcut("theme.nextBg", "tools", "Ctrl+Alt+B",
    ["切换下一张背景图", "Next background image"],
    ["当背景图使用文件夹轮播时，立即切换到下一张壁纸。", "Advance to the next wallpaper when background folder slideshow is enabled."]),
];

const MODIFIERS = ["Ctrl", "Alt", "Shift"];
const CODE_KEYS = {
  Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Semicolon: ";", Quote: "'",
  BracketLeft: "[", BracketRight: "]", Minus: "-", Equal: "=", Backquote: "`",
  NumpadAdd: "NumpadAdd",
  Space: "Space", Enter: "Enter", Escape: "Escape", Tab: "Tab", Backspace: "Backspace",
  Delete: "Delete", Insert: "Insert", Home: "Home", End: "End",
  PageUp: "PageUp", PageDown: "PageDown",
  ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight",
};

/** 把多种写法统一成 Ctrl+Alt+Key 的稳定排序；空字符串表示主动停用。 */
export function normalizeShortcut(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  // 兼容历史记录中的 Ctrl++。先分离加号键，再按分隔符解析修饰键。
  const chord = raw === "+" ? "NumpadAdd" : raw.replace(/\+\s*\+$/, "+NumpadAdd");
  const parts = chord.split("+").map((part) => part.trim());
  if (parts.some((part) => !part)) return "";
  const found = new Set();
  let key = "";
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control" || lower === "meta" || lower === "cmd") found.add("Ctrl");
    else if (lower === "alt" || lower === "option") found.add("Alt");
    else if (lower === "shift") found.add("Shift");
    else if (key) return "";
    else if (lower === "numpadadd") key = "NumpadAdd";
    else key = part.length === 1 ? part.toUpperCase() : part;
  }
  if (!key) return "";
  return [...MODIFIERS.filter((mod) => found.has(mod)), key].join("+");
}

export function eventToShortcut(event) {
  if (!event) return "";
  const k = String(event.key || "");
  if (["Control", "Alt", "Shift", "Meta", "OS"].includes(k)) return "";
  let key = "";
  const code = String(event.code || "");
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(k)) key = k;
  else if (CODE_KEYS[code]) key = CODE_KEYS[code];
  else if (k === "+") key = "NumpadAdd";
  else if (k.length === 1) key = k.toUpperCase();
  else if (/^(?:Enter|Escape|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right))$/.test(k)) key = k;
  if (!key) return "";

  const mods = [];
  if (event.ctrlKey || event.metaKey) mods.push("Ctrl");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  return [...mods, key].join("+");
}

export function isValidShortcut(value) {
  const normalized = normalizeShortcut(value);
  if (!normalized) return !String(value ?? "").trim(); // 仅显式空值表示停用
  if (/^Ctrl\+[ACVXYZ]$/.test(normalized)) return false;
  const parts = normalized.split("+");
  const key = parts.at(-1);
  if (!key || MODIFIERS.includes(key)) return false;
  // 单独 Shift+字母/数字或裸导航键（Home/End/Escape 等）会劫持正常输入与终端按键，
  // 必须至少带 Ctrl 或 Alt，或者使用功能键 F1~F24。
  const hasPrimaryModifier = parts.some((part) => part === "Ctrl" || part === "Alt");
  const functionKey = /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key);
  return hasPrimaryModifier || functionKey;
}

export function shortcutCanRunInText(value) {
  return !!String(value ?? "").trim() && isValidShortcut(value);
}

function readCustomMap(storage) {
  try {
    const parsed = JSON.parse(storage?.getItem(SHORTCUT_STORAGE_KEY) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const known = new Set(SHORTCUT_DEFS.map((item) => item.id));
    return Object.fromEntries(
      Object.entries(parsed)
        .filter(([id, chord]) => known.has(id) && typeof chord === "string")
        .filter(([, chord]) => isValidShortcut(chord))
        .map(([id, chord]) => [id, normalizeShortcut(chord)]),
    );
  } catch (_) {
    return {};
  }
}

function isTextEntry(target) {
  if (!target || !(target instanceof Element)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

/**
 * 创建运行时分发器。handlers 的 key 与 SHORTCUT_DEFS[].id 一致。
 * canRun(id) 用于把动作限制在对应页面或上下文里。
 */
export function createShortcutManager(options = {}) {
  const storage = options.storage || globalThis.localStorage;
  const target = options.target || globalThis.document;
  const custom = readCustomMap(storage);
  // An upgrade must not steal an existing user assignment for Ctrl+F.
  if (!("app.find" in custom) && Object.values(custom).includes("Ctrl+F")) custom["app.find"] = "";
  const listeners = new Set();
  let suspended = false;
  let installed = false;

  const findDef = (id) => SHORTCUT_DEFS.find((item) => item.id === id);
  const bindingFor = (id) => (
    Object.prototype.hasOwnProperty.call(custom, id) ? custom[id] : (findDef(id)?.defaultBinding || "")
  );
  const save = () => {
    try { storage?.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(custom)); } catch (_) {}
    for (const fn of listeners) fn();
  };
  const conflicts = () => {
    const byBinding = new Map();
    for (const def of SHORTCUT_DEFS) {
      const chord = bindingFor(def.id);
      if (!chord) continue;
      byBinding.set(chord, [...(byBinding.get(chord) || []), def.id]);
    }
    return Object.fromEntries([...byBinding].filter(([, ids]) => ids.length > 1));
  };

  const manager = {
    defs: SHORTCUT_DEFS,
    groups: SHORTCUT_GROUPS,
    bindingFor,
    labelFor: (id) => bindingFor(id) || "—",
    hasCustom: (id) => Object.prototype.hasOwnProperty.call(custom, id),
    customCount: () => Object.keys(custom).length,
    customMap: () => ({ ...custom }),
    conflicts,
    subscribe(fn) {
      if (typeof fn !== "function") return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    setSuspended(value) { suspended = !!value; },
    setBinding(id, value) {
      const def = findDef(id);
      if (!def) return { ok: false, error: "unknown-action" };
      if (!isValidShortcut(value)) return { ok: false, error: "invalid" };
      const chord = normalizeShortcut(value);
      if (chord) {
        const conflict = SHORTCUT_DEFS.find((item) => item.id !== id && bindingFor(item.id) === chord);
        if (conflict) return { ok: false, error: "conflict", conflict };
      }
      if (chord === def.defaultBinding) delete custom[id];
      else custom[id] = chord;
      save();
      return { ok: true, binding: chord };
    },
    reset(id) {
      if (!Object.prototype.hasOwnProperty.call(custom, id)) return false;
      const def = findDef(id);
      if (def?.defaultBinding) {
        const conflict = SHORTCUT_DEFS.find((item) => item.id !== id && bindingFor(item.id) === def.defaultBinding);
        if (conflict) return false;
      }
      delete custom[id];
      save();
      return true;
    },
    resetAll() {
      const changed = Object.keys(custom).length > 0;
      for (const key of Object.keys(custom)) delete custom[key];
      if (changed) save();
      return changed;
    },
    run(id) {
      if (options.canRun && !options.canRun(id)) return false;
      const handler = options.handlers?.[id];
      if (typeof handler !== "function") return false;
      handler();
      return true;
    },
    handleEvent(event) {
      if (suspended || event?.isComposing || event?.keyCode === 229 || event?.repeat) return false;
      const chord = eventToShortcut(event);
      if (!chord) return false;
      const def = SHORTCUT_DEFS.find((item) => {
        const binding = bindingFor(item.id);
        return binding && binding === chord;
      });
      if (!def) return false;
      if (isTextEntry(event.target) && !shortcutCanRunInText(chord)) return false;
      if (options.canRun && !options.canRun(def.id)) return false;
      const handler = options.handlers?.[def.id];
      if (typeof handler !== "function") return false;
      event.preventDefault();
      event.stopPropagation();
      handler();
      return true;
    },
    install() {
      if (installed || !target?.addEventListener) return;
      target.addEventListener("keydown", manager.handleEvent);
      installed = true;
    },
    destroy() {
      if (installed && target?.removeEventListener) target.removeEventListener("keydown", manager.handleEvent);
      installed = false;
      listeners.clear();
    },
  };
  return manager;
}

export { mountShortcutSettings } from "./shortcuts-settings.js";
