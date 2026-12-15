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

export const SHORTCUT_DEFS = [
  {
    id: "app.find", group: "app", defaultBinding: "Ctrl+F",
    titleZh: "页内查找", titleEn: "Find in page",
    descZh: "查找当前日志、对话或页面文本。F3 下一处，Shift+F3 上一处。", descEn: "Find text in the current log, conversation or page. F3 for next, Shift+F3 for previous.",
  },
  {
    id: "app.search", group: "app", defaultBinding: "Ctrl+Shift+F",
    titleZh: "全局搜索", titleEn: "Search everywhere",
    descZh: "搜索设置、日志、Agent 工作区和对话。", descEn: "Search settings, logs, Agent workspaces and chats.",
  },
  {
    id: "app.settings", group: "app", defaultBinding: "Ctrl+,",
    titleZh: "打开设置", titleEn: "Open Settings",
    descZh: "打开设置窗口，并保留上次所在分类。", descEn: "Open Settings and keep the current section.",
  },
  {
    id: "app.shortcuts", group: "app", defaultBinding: "Ctrl+Alt+K",
    titleZh: "快捷键设置", titleEn: "Keyboard shortcuts",
    descZh: "直接打开设置里的快捷键动作清单。", descEn: "Open the keyboard shortcut action list.",
  },
  {
    id: "app.help", group: "app", defaultBinding: "F1",
    titleZh: "上下文帮助", titleEn: "Context help",
    descZh: "打开所选分区、当前设置分类或页面的说明。", descEn: "Open help for the focused section, settings category or page.",
  },
  {
    id: "nav.next", group: "nav", defaultBinding: "Ctrl+PageDown",
    titleZh: "下一个常用页面", titleEn: "Next primary page",
    descZh: "在左栏常用入口之间循环，不进入高级工具。", descEn: "Cycle through primary navigation entries, skipping Advanced tools.",
  },
  {
    id: "nav.prev", group: "nav", defaultBinding: "Ctrl+PageUp",
    titleZh: "上一个常用页面", titleEn: "Previous primary page",
    descZh: "在左栏常用入口之间反向循环。", descEn: "Cycle backwards through primary navigation entries.",
  },
  {
    id: "nav.link", group: "nav", defaultBinding: "Ctrl+Alt+1",
    titleZh: "转到传输", titleEn: "Go to Transfer",
    descZh: "打开主连接、收发日志和发送输入区。", descEn: "Open the main link, traffic log and send box.",
  },
  {
    id: "nav.monitor", group: "nav", defaultBinding: "Ctrl+Alt+2",
    titleZh: "转到监听", titleEn: "Go to Monitor",
    descZh: "打开 USB / 网络抓包与诊断。", descEn: "Open USB/network capture and diagnostics.",
  },
  {
    id: "nav.agent", group: "nav", defaultBinding: "Ctrl+Alt+3",
    titleZh: "转到 Agent", titleEn: "Go to Agent",
    descZh: "打开 Agent 会话和当前工作区信息。", descEn: "Open the Agent conversation and workspace information.",
  },
  {
    id: "nav.flash", group: "nav", defaultBinding: "Ctrl+Alt+4",
    titleZh: "转到烧录", titleEn: "Go to Flash",
    descZh: "打开调试探针、厂商 ROM 和 KDock OTA 烧录。", descEn: "Open probe, vendor ROM and KDock OTA flashing.",
  },
  {
    id: "nav.files", group: "nav", defaultBinding: "Ctrl+Alt+5",
    titleZh: "转到文件管理", titleEn: "Go to Files",
    descZh: "打开设备文件、FTP/TFTP 与本地取送。", descEn: "Open device files, FTP/TFTP and local transfers.",
  },
  {
    id: "nav.runtime", group: "nav", defaultBinding: "Ctrl+Alt+6",
    titleZh: "转到运行结构", titleEn: "Go to Runtime graph",
    descZh: "打开固件调用图、链路和函数搜索。", descEn: "Open firmware call graph, chains and function search.",
  },
  {
    id: "nav.env", group: "nav", defaultBinding: "Ctrl+Alt+7",
    titleZh: "转到环境配置", titleEn: "Go to Environment",
    descZh: "打开驱动、工具链和分析器状态。", descEn: "Open driver, toolchain and analyzer status.",
  },
  {
    id: "nav.upgrade", group: "nav", defaultBinding: "Ctrl+Alt+8",
    titleZh: "转到固件升级", titleEn: "Go to Firmware",
    descZh: "打开 KDock 固件包和版本升级。", descEn: "Open KDock firmware packages and version upgrade.",
  },
  {
    id: "transfer.clear", group: "tools", defaultBinding: "Ctrl+Alt+L",
    titleZh: "清空传输日志", titleEn: "Clear transfer log",
    descZh: "仅在传输页生效；同时清空界面日志和后端记录。", descEn: "Only on Transfer: clear both the visible log and backend history.",
  },
  {
    id: "transfer.focus", group: "tools", defaultBinding: "Ctrl+Alt+T",
    titleZh: "聚焦发送输入框", titleEn: "Focus send box",
    descZh: "转到传输页，并把光标放进发送输入框。", descEn: "Open Transfer and focus the send box.",
  },
  {
    id: "agent.new", group: "tools", defaultBinding: "Ctrl+Alt+N",
    titleZh: "新建 Agent 会话", titleEn: "New Agent session",
    descZh: "在当前 Agent 工作区里创建一个新会话。", descEn: "Create a new session in the current Agent workspace.",
  },
  {
    id: "agent.focus", group: "tools", defaultBinding: "Ctrl+Alt+A",
    titleZh: "聚焦 Agent 输入框", titleEn: "Focus Agent composer",
    descZh: "转到 Agent 页并聚焦对话输入框。", descEn: "Open Agent and focus the conversation composer.",
  },
  {
    id: "batch.nextDiff", group: "tools", defaultBinding: "F7",
    titleZh: "批量文本：下一处差异", titleEn: "Batch text: next difference",
    descZh: "仅在批量文本的比对视图已打开时生效。", descEn: "Works only while the Batch text comparison view is open.",
  },
  {
    id: "batch.prevDiff", group: "tools", defaultBinding: "Shift+F7",
    titleZh: "批量文本：上一处差异", titleEn: "Batch text: previous difference",
    descZh: "仅在批量文本的比对视图已打开时生效。", descEn: "Works only while the Batch text comparison view is open.",
  },
  {
    id: "capture.fullscreen", group: "tools", defaultBinding: "F11",
    titleZh: "屏幕共享：切换全屏", titleEn: "Screen share: toggle fullscreen",
    descZh: "仅在屏幕共享页生效；Esc 仍用于退出全屏。", descEn: "Only on Screen share; Esc still exits fullscreen.",
  },
  {
    id: "browser.reload", group: "tools", defaultBinding: "Ctrl+R",
    titleZh: "浏览器：重新加载", titleEn: "Browser: reload",
    descZh: "仅在浏览器页生效；重新加载当前页面并保留其它标签。", descEn: "Only on Browser; reload the active page without replacing other tabs.",
  },
  {
    id: "theme.nextBg", group: "tools", defaultBinding: "Ctrl+Alt+B",
    titleZh: "切换下一张背景图", titleEn: "Next background image",
    descZh: "当背景图使用文件夹轮播时，立即切换到下一张壁纸。", descEn: "Advance to the next wallpaper when background folder slideshow is enabled.",
  },
];

const MODIFIERS = ["Ctrl", "Alt", "Shift"];
const CODE_KEYS = {
  Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Semicolon: ";", Quote: "'",
  BracketLeft: "[", BracketRight: "]", Minus: "-", Equal: "=", Backquote: "`",
  Space: "Space", Enter: "Enter", Escape: "Escape", Tab: "Tab", Backspace: "Backspace",
  Delete: "Delete", Insert: "Insert", Home: "Home", End: "End",
  PageUp: "PageUp", PageDown: "PageDown",
  ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight",
};

/** 把多种写法统一成 Ctrl+Alt+Key 的稳定排序；空字符串表示主动停用。 */
export function normalizeShortcut(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const parts = raw.split("+").map((part) => part.trim()).filter(Boolean);
  const found = new Set();
  let key = "";
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control" || lower === "meta" || lower === "cmd") found.add("Ctrl");
    else if (lower === "alt" || lower === "option") found.add("Alt");
    else if (lower === "shift") found.add("Shift");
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
  if (!normalized) return true; // 空值 = 主动停用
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
  const normalized = normalizeShortcut(value);
  if (!normalized) return false;
  const parts = normalized.split("+");
  const key = parts.at(-1);
  return parts.some((part) => part === "Ctrl" || part === "Alt") || /^F\d{1,2}$/.test(key);
}

function readCustomMap(storage) {
  try {
    const parsed = JSON.parse(storage?.getItem(SHORTCUT_STORAGE_KEY) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const known = new Set(SHORTCUT_DEFS.map((item) => item.id));
    return Object.fromEntries(
      Object.entries(parsed)
        .filter(([id, chord]) => known.has(id) && typeof chord === "string")
        .map(([id, chord]) => [id, normalizeShortcut(chord)])
        .filter(([, chord]) => !chord || isValidShortcut(chord)),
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
      const chord = normalizeShortcut(value);
      if (!isValidShortcut(chord)) return { ok: false, error: "invalid" };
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
