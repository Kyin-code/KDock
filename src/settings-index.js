import { SHORTCUT_DEFS } from "./shortcuts.js";
import { SCENES } from "./theme-scenes.js";
import { DARK_PRESETS, LIGHT_PRESETS, ATMOSPHERE_MODES, TERMINAL_THEMES, ACCENT_SWATCHES } from "./theme-studio.js";

// Stable targets are available before lazy pages mount. Index names and help
// text, never user-entered form values, credentials, command args or paths.
const fields = {
  general: [
    ["set-lang-zh", "界面语言", "Language", "中文 English"],
    ["set-output-dir", "输出与日志目录", "Output and logs folder", "保存位置 下载 采集 路径 downloads captures path"],
    ["opt-tray", "关闭到托盘", "Close to tray"],
    ["opt-autostart", "开机自启", "Run at startup", "启动 autostart"],
    ["opt-reconnect", "断线自动重连", "Reconnect automatically"],
    ["opt-ascii-default", "默认开启 ASCII 交互", "Default ASCII mode", "全局 串口 终端 terminal"],
  ],
  theme: [
    ["ts-scenes", "全窗场景", "Window scenes", "秋叶 落叶 风景"],
    ["ts-scene-opacity", "场景背景不透明度", "Scene opacity"],
    ["ts-scene-glass", "场景玻璃透明度", "Scene glass"],
    ["ts-scene-leaves", "动态落叶", "Falling leaves", "枫叶 秋天 motion"],
    ["theme-seg", "主题模式", "Theme mode", "浅色 深色 跟随系统 明亮 暗色 dark light auto"],
    ["ts-dark-grid", "深色主题", "Dark presets"],
    ["ts-light-grid", "浅色主题", "Light presets"],
    ["ts-atm-grid", "动态氛围", "Atmosphere"],
    ["ts-atm-int", "氛围强度", "Atmosphere intensity"],
    ["ts-glass", "玻璃透明度", "Glass transparency"],
    ["ts-glass-blur", "玻璃模糊", "Glass blur"],
    ["ts-lbl-glass-scope", "玻璃作用范围", "Glass scope", "工作区 全窗口 workspace"],
    ["ts-accents", "强调色", "Accent color", "颜色 配色"],
    ["ts-custom-acc", "自定义强调色", "Custom accent", "hex"],
    ["ts-term-theme", "终端主题", "Terminal theme"],
    ["ts-log-transparency", "传输日志透明度", "Transfer log transparency", "串口 输出 底色 终端 背景 通透度 serial terminal opacity background"],
    ["ts-bg-enable", "背景图片与壁纸", "Background wallpaper", "自定义 图片 开启"],
    ["ts-bg-src-seg", "背景来源", "Wallpaper source", "单张图片 文件夹 file folder"],
    ["ts-bg-file", "选择背景图片文件", "Wallpaper file"],
    ["ts-bg-folder", "壁纸文件夹与重新扫描", "Wallpaper folder and rescan"],
    ["ts-bg-order", "壁纸轮播顺序", "Wallpaper order", "随机 shuffle"],
    ["ts-bg-interval", "壁纸切换间隔", "Wallpaper interval"],
    ["ts-bg-op", "壁纸不透明度", "Wallpaper opacity"],
    ["ts-bg-blur", "壁纸模糊", "Wallpaper blur"],
    ["ts-bg-dim", "壁纸暗化", "Wallpaper dimming", "遮罩 亮度"],
    ["ts-bg-scope", "壁纸作用范围", "Wallpaper scope"],
    ["ts-bg-fit", "壁纸填充方式", "Wallpaper fit", "平铺 缩放 裁切"],
    ["ts-anchor-grid", "壁纸位置", "Wallpaper anchor", "对齐"],
    ["ui-font-scale", "字号", "Font size", "文字大小"],
    ["ui-zoom", "界面缩放", "UI scale", "zoom dpi 显示比例"],
    ["ui-font", "字体", "Font", "界面字体 font family"],
    ["ui-font-custom", "自定义字体", "Custom font"],
    ["ui-font-reset", "恢复默认字体", "Reset font"],
  ],
  shortcuts: [["set-shortcuts", "快捷键冲突与重置", "Shortcut conflicts and reset", "录制 按键 快捷方式 hotkey keyboard"]],
  model: [
    ["ag-prov-list", "已配置模型", "Configured models", "编辑 使用 切换 删除"],
    ["ag-preset-grid", "添加模型", "Add model", "供应商 预设 provider preset"],
    ["ag-open-catalog", "模型目录", "Model catalog", "models.dev 搜索 刷新"],
    ["ag-prov-import", "导入模型配置", "Import models"],
    ["ag-prov-export", "导出模型配置", "Export models"],
    ["ag-prov-testall", "全部测试", "Test all models"],
    ["ag-p-name", "供应商名称", "Provider name", "名字"],
    ["ag-p-endpoint", "接口地址", "Endpoint", "base url API"],
    ["ag-p-kind", "接口格式", "API format", "OpenAI Anthropic"],
    ["ag-p-model", "模型名称", "Model name", "模型列表"],
    ["ag-p-ctx", "上下文窗口", "Context window", "容量 tokens"],
    ["ag-p-res", "最大输出令牌", "Max output tokens", "预留 输出上限"],
    ["ag-p-key", "API 密钥", "API Key", "api key apikey 密钥库"],
    ["ag-p-tools", "支持工具调用", "Tool calls"],
    ["ag-p-vision", "支持图片输入", "Vision input", "图像 多模态"],
    ["ag-p-stream", "流式输出", "Streaming"],
    ["ag-p-reasoning-modes", "可用思考强度", "Reasoning modes", "推理能力"],
    ["ag-p-reasoning", "默认思考强度", "Default reasoning effort"],
    ["ag-p-reason-test", "测试推理能力", "Test reasoning"],
    ["ag-p-price-cur", "计费币种", "Pricing currency", "价格 费用 人民币 美元"],
    ["ag-p-peak-enabled", "峰谷计费", "Peak pricing"],
    ...["peak", "offpeak"].flatMap((period, i) => ["hit", "miss", "out"].map((type, j) =>
      ["ag-p-" + period + "-" + type, ["高峰", "低谷"][i] + ["缓存命中", "缓存未命中", "输出"][j] + "单价",
       ["Peak", "Off-peak"][i] + " " + ["cache hit", "cache miss", "output"][j] + " price"])),
    ["ag-p-temp", "温度", "Temperature", "随机性"],
    ["ag-p-id", "内部 ID", "Internal ID"],
    ["ag-p-models", "拉取模型列表", "Fetch models"],
    ["ag-p-ping", "测试连接", "Test connection"],
  ],
  skills: [
    ["sk-cards", "技能库", "Skills library", "搜索 开关 工作区 全局"],
    ["sk-btn-dir", "技能目录", "Skills folder"],
    ["sk-btn-archive", "技能归档", "Skill archive"],
    ["sk-btn-import", "导入技能", "Import SKILL.md"],
    ["sk-ed-name", "新建技能与名称", "Create skill and name"],
    ["sk-ed-scope", "技能范围与工作区", "Skill scope and workspace"],
    ["sk-ed-desc", "技能触发说明", "Skill description"],
    ["sk-ed-body", "技能正文", "Skill instructions", "Markdown 原文 SKILL.md"],
    ["sk-guid-body", "全局指导", "Global guidance", "AGENTS.md 系统提示"],
    ["sl-cards", "斜杠指令", "Slash commands", "提示词 模板"],
    ["sl-ed-name", "新建指令与名称", "New command name"],
    ["sl-ed-desc", "指令说明", "Command description"],
    ["sl-ed-body", "指令正文", "Command prompt template"],
  ],
  tools: [["set-tool-filter", "工具开关与检索", "Tool toggles and search", "批量启用 禁用 全开 全关"]],
  mcp: [
    ["mp-cards", "MCP 服务列表", "MCP servers", "开关 连接测试 编辑 删除"],
    ["mp-btn-dir", "服务配置目录", "Server folder"],
    ["mp-f-id", "添加服务与服务 ID", "Add server and server ID", "快速模板"],
    ["mp-f-url", "远程服务地址", "Remote HTTP endpoint", "url streamable"],
    ["mp-f-cmd", "本地命令", "Local stdio command"],
    ["mp-f-args", "命令参数", "Command arguments", "args"],
    ["mp-f-env", "请求头与环境变量", "HTTP headers and environment variables", "env 授权"],
    ["mp-json-input", "粘贴 JSON 导入", "Paste JSON", "mcpServers"],
  ],
  kb: [
    ["set-kb-home", "浏览器首页", "Browser homepage", "主页 默认网址 共享 登录态 login"],
    ["set-kb-go", "打开浏览器", "Open browser"],
  ],
  netip: [
    ["netip-summary", "公网 IP 归属地", "Public IP location", "网络组织 国家 城市 地区"],
    ["netip-budget", "请求预算与配额", "Request budget and quota", "今日用量 剩余"],
    ["netip-retry", "断网重试次数", "Retries after network loss", "retry 重试"],
    ["netip-debounce", "防抖时间", "Debounce interval", "毫秒 ms"],
    ["netip-refresh", "手动刷新归属地", "Refresh location"],
  ],
  cache: [
    ["cache-list", "清理本地数据与缓存", "Clear local data and cache", "删除 全选 重启"],
    ["cache-reload", "刷新缓存统计", "Refresh cache stats"],
  ],
  help: [["set-help-open", "当前页面帮助", "Context help", "F1 使用手册 文档 排查 docs"]],
  about: [
    ["set-check-update", "检查更新", "Check for updates"],
    ["set-open-changelog", "更新日志", "Changelog", "版本记录"],
    ["set-open-github", "项目仓库", "Repository", "GitHub 开源"],
    ["set-open-author", "作者主页", "Author profile"],
    ["set-licenses", "开源声明与许可", "Open-source notices and licenses", "第三方 版权 依赖 致谢 third party copyright dependencies"],
    ["set-about", "许可证和构建信息", "License and build", "Apache Tauri"],
    ["set-versioning", "版本信息", "Version info", "更新渠道"],
    ["set-datadir-open", "数据目录", "Data directory", "路径 文件夹"],
    ["ag-tool-list", "内置工具总览", "Built-in tools"],
  ],
};

const cache = {
  "ui-prefs": ["界面偏好","UI preferences"], "window-state": ["窗口位置与大小","Window layout"],
  local: ["浏览器本地存储","Local storage"], providers:["供应商配置","Provider settings"],
  secrets:["API 密钥","API keys"], sessions:["Agent 对话历史","Agent history"],
  skills:["技能副本","Skills"], "skills-off":["已关闭技能","Disabled skills"], "skills-always":["常驻技能","Pinned skills"],
  mcp:["MCP 服务配置","MCP servers"], commands:["指令表配置","Command groups"], workspaces:["工作区列表","Workspaces"],
  "workspace-files":["工作区文件","Workspace files"], speed:["出字速度统计","Throughput stats"], "context-log":["上下文压缩诊断日志","Context compression log"],
};

export function settingsIndex(api, tabs) {
  const entries = [];
  const english = api.english();
  function add(section, selector, zh, en, detail = "", extra = {}) {
    const tab = tabs.get(section);
    const label = english ? en || zh : zh;
    const source = tab.querySelector("b").textContent;
    const control = selector && document.querySelector('[data-setpane="' + section + '"] ' + selector);
    const caption = control && (control.labels?.[0] || control.closest(".field")?.querySelector("label"));
    entries.push({ kind:"settings", section, selector, label, source, detail,
      text: [zh, en, detail, source, section, caption?.textContent, caption?.dataset?.en].join(" "), ...extra });
  }
  for (const [section, tab] of tabs) {
    const name = tab.querySelector("b").textContent;
    add(section, "", name, name, tab.querySelector("small").textContent, { category:true });
    if (section === "shortcuts") entries.at(-1).text += " hotkey";
    for (const [id, zh, en, aliases] of fields[section]) add(section, "#" + id, zh, en, aliases);
  }
  for (const def of SHORTCUT_DEFS) {
    const key = api.shortcuts(def.id) || "";
    add("shortcuts", '[data-action="' + def.id + '"]', def.titleZh, def.titleEn,
      [def.descZh, def.descEn, key].join(" "), { hint:key || (english ? def.descEn : def.descZh) });
  }
  for (const [items, attr, target] of [[SCENES,"scene"],[DARK_PRESETS,"preset"],[LIGHT_PRESETS,"preset"],
    [ATMOSPHERE_MODES,"atm"],[ACCENT_SWATCHES,"acc"],[TERMINAL_THEMES,"", "#ts-term-theme"]]) {
    for (const item of items) add("theme", target || '[data-' + attr + '="' + item.id + '"]',
      item.name, item.enName || item.en, [item.id,item.desc,item.enDesc].join(" "));
  }
  for (const [key, [zh, en]] of Object.entries(cache)) add("cache", '[data-key="' + key + '"]', zh, en, "清理缓存 clear cache " + key);
  const data = api.sources();
  for (const provider of data.providers) add("model", "#ag-p-model", provider.name || provider.id, "", provider.model, {provider, hint:provider.model});
  for (const skill of data.skills) add("skills", "#sk-cards", skill.slug || skill.name, "", skill.description, {item:skill.slug || skill.name});
  for (const server of data.servers) add("mcp", "#mp-cards", server.id, "", "", {item:server.id});
  return entries;
}

export async function extraSettings(api) {
  const workspace = api.sources().session?.workspace;
  const [tools, { HELP_GROUPS, HELP_TITLE_EN }, { AG_PRESETS }, commands, localSkills, descriptions] = await Promise.all([
    api.invoke("agent_tools_list").catch(() => []), import("./help-content.js"),
    import("./agent-catalog.js"), api.invoke("agent_slash_list").catch(() => []),
    workspace ? api.invoke("agent_skills_workspace", { workspace }).catch(() => []) : [],
    import("./agent-tool-descriptions.js").then(mod => mod.TOOL_DESC_EN),
  ]);
  const entries = [];
  for (const tool of tools || []) entries.push({kind:"settings", section:"tools", label:tool.name,
    text:[tool.name, tool.category, tool.description, descriptions[tool.name], "工具 tools"].join(" "), hint:api.en(tool.category || "工具"),
    selector:"#set-tool-list", item:tool.name});
  for (const preset of AG_PRESETS) entries.push({kind:"settings", section:"model", label:api.en(preset.name),
    text:[preset.name,preset.model,preset.id,"模型 预设 preset"].join(" "), hint:preset.model,
    selector:'#ag-preset-grid [data-preset="' + preset.id + '"]'});
  for (const command of commands || []) entries.push({kind:"settings",section:"skills",selector:"#sl-cards",
    label:"/" + command.name,item:"/" + command.name,text:["/" + command.name,command.description,"斜杠 slash"].join(" ")});
  for (const skill of localSkills || []) entries.push({kind:"settings",section:"skills",selector:"#sk-cards",
    label:skill.slug,item:skill.slug,text:[skill.slug, skill.description,"工作区技能 workspace skill"].join(" ")});
  for (const group of HELP_GROUPS) {
    for (const topic of group.items) {
      const title = api.english() ? HELP_TITLE_EN[topic.title] || topic.title : topic.title;
      entries.push({kind:"settings", section:"help", label:title, text:[group.title,topic.title,title,"帮助 help"].join(" "),
        hint:api.en(group.title), selector:'[data-help="' + group.items[0].id + '"]', topic:topic.id});
    }
  }
  return entries;
}
