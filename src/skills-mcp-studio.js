/**
 * KDock Skills & MCP Studio — 清晰的卡片列表 + 独立编辑子视图 + MCP JSON 批量导入。
 * 按需懒加载（打开设置 → 技能 或 设置 → MCP 时加载），减少主包体积。
 */

// ── Frontmatter 双向解析/合成（SKILL.md） ────────────────────────────────────
function readSkillValue(raw) {
  const value = raw.trim();
  if (value.length < 2) return value;
  if (value.startsWith('"') && value.endsWith('"')) {
    // composeSkillMarkdown 使用 JSON 的双引号转义。兼容旧文件里未转义的路径。
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

function skillList(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map(x => String(x).trim()).filter(Boolean))];
  const value = String(raw ?? "").trim();
  if (!value) return [];
  if (value.startsWith("[")) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return skillList(parsed);
    } catch { /* unquoted YAML entries */ }
  }
  const fields = value.replace(/^\[|\]$/g, "").match(/\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,\n]+)/g) || [];
  return skillList(fields.map(readSkillValue));
}

export function parseSkillMarkdown(raw) {
  const text = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const result = { name: "", description: "", declaredScope: "", tags: [], triggers: [], body: text, extraLines: [] };
  const m = text.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
  if (!m) return result;
  result.body = m[2].replace(/^\n+/, "");
  const lines = m[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^(name|description|scope|tags|triggers)\s*:\s*(.*)$/i);
    if (!kv) {
      result.extraLines.push(lines[i]);
      continue;
    }
    const key = kv[1].toLowerCase();
    const rawValue = kv[2].trim();
    if (key === "tags" || key === "triggers") {
      const entries = [];
      if (!rawValue) {
        while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
          entries.push(readSkillValue(lines[++i].replace(/^\s*-\s+/, "")));
        }
      }
      result[key] = skillList(rawValue || entries);
    } else if (key === "description" && /^[|>][-+]?$/.test(rawValue)) {
      const block = [];
      while (i + 1 < lines.length && /^(?:\s|$)/.test(lines[i + 1])) block.push(lines[++i].trim());
      result.description = block.join(rawValue.startsWith("|") ? "\n" : " ").trim();
    } else {
      result[key === "scope" ? "declaredScope" : key] = readSkillValue(rawValue);
    }
  }
  return result;
}

// Keep ambiguous YAML in the source editor. The form understands only
// scalar fields, plain lists and simple description blocks.
function skillNeedsRaw(text) {
  const normalized = String(text).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const header = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (!header) return true;
  const seen = new Set();
  let list = false;
  for (const line of header[1].split("\n")) {
    if (/(?:^|\s)#/.test(line)) return true;
    if (/^\s*-($|\s)/.test(line)) {
      if (!list || /^\s*-\s*(?:$|[&*![{>|]|.*:\s)/.test(line)) return true;
      continue;
    }
    list = false;
    if (!line.trim()) continue;
    if (/^\s/.test(line)) return true;
    const kv = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!kv) return true;
    const key = kv[1].toLowerCase(), value = kv[2].trim();
    if (seen.has(key)) return true;
    seen.add(key);
    if (key === "tags" || key === "triggers") {
      list = !value;
      if (value && !/^\[[^\[\]{}]*\]$/.test(value)) return true;
    } else if (/^[&*!{[>|]/.test(value) || (/^['"]/.test(value) && value.at(-1) !== value[0])) return true;
  }
  return false;
}

export function composeSkillMarkdown({ name, description, declaredScope, tags, triggers, body, extraLines = [] }) {
  const safeVal = (s) => {
    const v = String(s || "").trim();
    return /[:#\\\n\r"']/.test(v) ? JSON.stringify(v) : v;
  };
  const fm = name?.trim() ? [`name: ${safeVal(name)}`] : [];
  if (String(description || "").trim()) fm.push(`description: ${safeVal(description)}`);
  if (declaredScope?.trim()) fm.push(`scope: ${safeVal(declaredScope)}`);
  for (const [key, list] of Object.entries({ tags, triggers })) {
    const entries = skillList(list);
    if (entries.length) fm.push(key + ": " + JSON.stringify(entries));
  }
  fm.push(...extraLines);
  return `---\n${fm.join("\n")}\n---\n\n${String(body || "").trimEnd()}\n`;
}

// ── 命令行参数拆分（支持带引号的路径，如 "C:\My Work"） ──────────────────────
export function splitCmdArgs(str) {
  const out = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function joinCmdArgs(args) {
  return (args || []).map((a) => {
    const s = String(a ?? "");
    return /\s/.test(s) && !/^".*"$/.test(s) ? `"${s}"` : s;
  }).join(" ");
}

// ── MCP JSON 解析（兼容 mcpServers / 多服务映射 / 单服务对象） ────────────────
export function mcpTransportInfo(server, english = false) {
  if (server.command && !server.url) return { label: "stdio", detail: english ? "Check the command, arguments and environment." : "检查本地命令、参数和环境变量。" };
  let endpoint;
  try { endpoint = new URL(server.url); } catch { /* empty or malformed */ }
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol)) {
    return { label: "HTTP", detail: english ? "Enter an HTTP or HTTPS endpoint." : "请填写 HTTP 或 HTTPS 服务地址。", invalid: true };
  }
  const sse = /\/sse\/?$/i.test(endpoint.pathname);
  return {
    label: sse ? "V1 · SSE ?" : "V2 · Streamable HTTP ?",
    detail: english
      ? "Endpoint hint only. KDock tries Streamable HTTP first, with legacy SSE fallback during initialization. Check the URL, headers and tools/list."
      : "按地址推测。KDock 先尝试 Streamable HTTP，初始化时可回退到旧版 SSE。请核对地址、请求头与 tools/list 结果。",
  };
}

// Cards and import previews expose only routing information. The editor
// continues to receive the original command, arguments and URL unchanged.
function mcpEndpointLabel(server) {
  if (server.url) {
    try {
      const parsed = new URL(server.url);
      if (!["http:", "https:"].includes(parsed.protocol)) return "HTTP · …";
      const route = /^\/(?:sse|mcp)\/?$/i.test(parsed.pathname) ? parsed.pathname
        : parsed.pathname === "/" ? "" : "/…";
      return parsed.origin + route;
    } catch { return "HTTP · …"; }
  }
  const command = String(server.command || "").trim();
  const file = command.split(/[\\/]/).at(-1);
  const shown = /^[\w.-]+$/.test(file) && !/\s+-|[=?@]/.test(command) ? file : "stdio";
  return shown + (server.args?.length ? " …" : "");
}

// Probe errors sometimes echo a complete target, a header or a CLI value.
function mcpDisplayFilter(server) {
  const tokens = new Set();
  const remember = value => {
    const text = String(value ?? "").trim();
    if (!text) return;
    tokens.add(text);
    const auth = text.match(/^(?:bearer|basic|token|api[-_]?key|negotiate)\s+(.+)$/i);
    if (auth) tokens.add(auth[1].trim());
  };
  for (const value of [...Object.values(server.env || {}), ...Object.values(server.headers || {})]) remember(value);
  if (server.url) {
    try {
      const url = new URL(server.url);
      for (const value of [url.username, url.password]) {
        remember(value);
        try { remember(decodeURIComponent(value)); } catch { /* retain encoded form */ }
      }
      for (const value of url.searchParams.values()) remember(value);
    } catch { remember(server.url); }
  }
  for (const arg of server.args || []) {
    const field = String(arg);
    remember(field);
    if (field.includes("=")) remember(field.slice(field.indexOf("=") + 1));
  }
  // Redact longer matches first so a one-character password cannot expose
  // the rest of a longer token by breaking the match.
  const ordered = [...tokens].sort((a, b) => b.length - a.length);
  return text => {
    let result = String(text || "").replace(/https?:\/\/[^\s"']+/gi, url => mcpEndpointLabel({ url }))
      .replace(/\b(?:bearer|basic)\s+[^\s"',;]+/gi, "•••");
    for (const token of ordered) result = result.replaceAll(token, "•••");
    return result;
  };
}

export function parseMcpImportJson(rawText, existing = []) {
  const previous = new Map((existing || []).map((server) => [server.id, server]));
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { servers: [], error: "" };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    // Engines may quote the invalid token and nearby credentials.
    const offset = /at position (\d+)(?: \(line \d+ column \d+\))?$/i.exec(String(e.message || ""));
    const position = offset ? Number(offset[1]) : NaN;
    const error = Number.isSafeInteger(position) && position <= trimmed.length
      ? "Invalid JSON · position " + position : "Invalid JSON";
    return { servers: [], error };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { servers: [], error: "Root JSON must be an object" };
  }
  const toRecord = (obj) => {
    const out = {};
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj)) {
        if (k.trim() && v != null) out[k.trim()] = String(v);
      }
    }
    return out;
  };
  const normalizeEntry = (id, entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const cleanId = String(id || entry.id || entry.name || "").trim();
    const url = typeof entry.url === "string" ? entry.url.trim()
      : (typeof entry.serverUrl === "string" ? entry.serverUrl.trim() : "");
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    if (!cleanId || (!url && !command) || (url && mcpTransportInfo({ url }).invalid)) return null;
    const old = previous.get(cleanId);
    const args = Array.isArray(entry.args) ? entry.args.map((x) => String(x))
      : (typeof entry.args === "string" ? splitCmdArgs(entry.args) : []);
    return {
      id: cleanId,
      name: String(entry.name ?? old?.name ?? cleanId).trim() || cleanId,
      command,
      args: command ? args : [],
      env: toRecord(entry.env),
      url: url || undefined,
      headers: toRecord(entry.headers),
      enabled: (entry.enabled ?? old?.enabled) !== false,
    };
  };

  const out = [];
  if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
    for (const [id, cfg] of Object.entries(parsed.mcpServers)) {
      const item = normalizeEntry(id, cfg);
      if (item) out.push(item);
    }
  } else if (parsed.command || parsed.url || parsed.serverUrl) {
    const item = normalizeEntry(parsed.id || parsed.name || "mcp-server", parsed);
    if (item) out.push(item);
  } else {
    for (const [id, cfg] of Object.entries(parsed)) {
      const item = normalizeEntry(id, cfg);
      if (item) out.push(item);
    }
  }
  if (!out.length) {
    return { servers: [], error: "No valid MCP server found (need id + command or url)" };
  }
  if (new Set(out.map((server) => server.id)).size !== out.length) {
    return { servers: [], error: "Duplicate MCP server ID after trimming whitespace" };
  }
  return { servers: out, error: "" };
}

const MCP_TEMPLATES = [
  {
    label: "Filesystem (stdio)",
    id: "filesystem",
    mode: "local",
    command: "npx",
    args: "-y @modelcontextprotocol/server-filesystem D:\\workspace",
    url: "",
    env: "",
  },
  {
    label: "Fetch (stdio)",
    id: "fetch",
    mode: "local",
    command: "uvx",
    args: "mcp-server-fetch",
    url: "",
    env: "",
  },
  {
    label: "GitHub (stdio)",
    id: "github",
    mode: "local",
    command: "npx",
    args: "-y @modelcontextprotocol/server-github",
    url: "",
    env: "GITHUB_PERSONAL_ACCESS_TOKEN=<YOUR_TOKEN>",
  },
  {
    label: "Remote HTTP",
    id: "remote-mcp",
    mode: "remote",
    command: "",
    args: "",
    url: "https://example.com/mcp",
    env: "Authorization=Bearer <YOUR_TOKEN>",
  },
];

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseKvLines(text) {
  const out = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function formatKvLines(obj) {
  return Object.entries(obj || {}).map(([k, v]) => `${k}=${v}`).join("\n");
}

// 表单和批量导入共用一个保存入口。先确认整个覆盖范围，写入失败时保留已成功的项。
export function createMcpSaver({ getMcps, confirmOverwrite, save, reload }) {
  let busy = false;
  return async function persist(servers) {
    if (busy) return { status: "busy" };
    busy = true;
    const saved = [];
    try {
      const existing = new Set(getMcps().map((item) => item.id));
      const collisions = servers.map((item) => item.id).filter((id) => existing.has(id));
      if (collisions.length && !await confirmOverwrite(collisions)) return { status: "cancelled" };
      let failure = null, reloadError = null;
      for (const server of servers) {
        try {
          await save(server);
          saved.push(server.id);
        } catch (error) {
          failure = { id: server.id, error };
          break;
        }
      }
      if (saved.length) {
        try { await reload(); }
        catch (error) { reloadError = String(error); }
      }
      return { status: "finished", saved, failure, reloadError };
    } finally {
      busy = false;
    }
  };
}

export function createSkillsMcpStudio({
  invoke,
  dlgOpen,
  agConfirm,
  toast,
  getLang,
  getGlobalSkills,
  getSkillsError = () => "",
  getMcps,
  getMcpsError = () => "",
  getCurrentWorkspace,
  onSkillsReload,
  onMcpsReload,
}) {
  const isEn = () => getLang() === "en";
  const pick = (zh, enText) => (isEn() ? enText : zh);
  const $ = (id) => document.getElementById(id);

  // Opening a short editor should keep its heading and templates visible.
  function focusEditor(field) {
    if (!field?.getClientRects().length) return;
    const pane = field.closest(".settings-panes");
    if (pane) pane.scrollTop = 0;
    field.focus({ preventScroll: true });
    if (pane && field.getBoundingClientRect().bottom > pane.getBoundingClientRect().bottom) {
      field.scrollIntoView({ block: "nearest" });
    }
  }

  // ==========================================================================
  // 1. SKILLS STUDIO
  // ==========================================================================
  const sk = {
    tab: "skills",           // "skills" | "guidance" | "slash"
    scopeFilter: "all",      // "all" | "global" | "workspace"
    search: "",
    archiveOpen: false,
    wsList: [],
    selectedWs: "",
    wsSkills: [],
    archiveList: [],
    slashList: [],
    skillsDir: "",
    slashDir: "",
    guidanceText: "",
    guidancePath: "",
    guidanceLoaded: false,
    editingSkill: null,      // null | { isNew, scope, workspace, origSlug, name, description, body, extraLines, rawMode, rawText }
    editingSlash: null,      // null | { isNew, origName, name, description, body }
    mounted: false,
  };

  let wsRequest = 0, editorRequest = 0;
  const currentSkill = item => item._scope !== "workspace" ||
    (item._ws === sk.selectedWs && item._revision === wsRequest);

  async function selectWorkspace(workspace, request = ++wsRequest) {
    ++editorRequest;
    sk.selectedWs = workspace;
    sk.wsSkills = [];
    const cards = $("sk-cards");
    if (cards) {
      cards.inert = true;
      cards.innerHTML = "";
    }
    const entries = workspace
      ? await invoke("agent_skills_workspace", { workspace }).catch(() => [])
      : [];
    if (request !== wsRequest) return false;
    sk.wsSkills = Array.isArray(entries)
      ? entries.map(s => ({ ...s, _scope: "workspace", _ws: workspace, _revision: request }))
      : [];
    if (cards) cards.inert = false;
    return true;
  }

  async function refreshSkillData() {
    const request = ++wsRequest;
    const [wsList, archiveList, slashList, skillsDir, slashDir] = await Promise.all([
      invoke("agent_workspaces").catch(() => []),
      invoke("agent_skill_archive").catch(() => []),
      invoke("agent_slash_list").catch(() => []),
      invoke("agent_skills_dir").catch(() => ""),
      invoke("agent_slash_dir").catch(() => ""),
    ]);
    if (request !== wsRequest) return;
    sk.wsList = Array.isArray(wsList) ? wsList : [];
    const curWs = getCurrentWorkspace() || "";
    if (!sk.selectedWs || !sk.wsList.some((w) => w.path === sk.selectedWs)) {
      sk.selectedWs = (curWs && sk.wsList.some((w) => w.path === curWs))
        ? curWs
        : (sk.wsList[0]?.path || curWs || "");
    }
    if (!await selectWorkspace(sk.selectedWs, request)) return;
    sk.archiveList = Array.isArray(archiveList) ? archiveList : [];
    sk.slashList = Array.isArray(slashList) ? slashList : [];
    sk.skillsDir = skillsDir || "";
    sk.slashDir = slashDir || "";
    if (!sk.guidanceLoaded) {
      const g = await invoke("agent_guidance_get", { workspace: null }).catch(() => null);
      if (request !== wsRequest) return;
      if (g) {
        sk.guidanceText = g.global || "";
        sk.guidancePath = g.globalPath || "";
        sk.guidanceLoaded = true;
      }
    }
    renderSkillsStudio();
  }

  function archiveTarget(row) {
    const name = row.archiveId || row.slug;
    if (!name || (!row.archiveId && sk.archiveList.filter(a => a.slug === row.slug).length !== 1)) {
      throw new Error(pick("归档标识不唯一，请刷新后重试", "Archive ID is ambiguous. Refresh the list and try again."));
    }
    return name;
  }

  function combinedSkills() {
    const globals = (getGlobalSkills() || []).map((s) => ({
      ...s, _scope: s.source === "builtin" || s.scope === "builtin" ? "builtin" : "global", _ws: "",
    }));
    const locals = (sk.wsSkills || []).map((s) => ({ ...s, enabled: s.enabled !== false }));
    let list = sk.scopeFilter === "global" ? globals
      : sk.scopeFilter === "workspace" ? locals
      : [...globals, ...locals];
    const kw = sk.search.trim().toLowerCase();
    if (kw) {
      list = list.filter((s) =>
        `${s.slug || ""} ${s.name || ""} ${s.description || ""} ${s.tags || ""} ${s.triggers || ""} ${s.declaredScope || ""} ${s.source || ""}`.toLowerCase().includes(kw)
      );
    }
    return list;
  }

  async function openSkillEditor(item) {
    if (item && !currentSkill(item)) return;
    const request = ++editorRequest;
    if (!item) {
      const defScope = sk.scopeFilter === "workspace" && sk.selectedWs ? "workspace" : "global";
      sk.editingSkill = {
        isNew: true,
        scope: defScope,
        workspace: defScope === "workspace" ? sk.selectedWs : "",
        origSlug: "",
        storageName: "",
        name: "",
        description: "",
        body: "",
        extraLines: [],
        rawMode: false,
        rawText: "",
      };
      renderSkillsStudio();
      focusEditor($("sk-ed-name"));
      return;
    }
    try {
      const raw = item._scope === "workspace"
        ? await invoke("agent_skill_read", { name: item.slug, scope: "workspace", workspace: item._ws })
        : await invoke("agent_skill_read", { name: item.slug, scope: item._scope });
      if (request !== editorRequest || !currentSkill(item)) return;
      const parsed = parseSkillMarkdown(raw);
      sk.editingSkill = {
        isNew: false,
        scope: item._scope,
        workspace: item._ws || "",
        origSlug: item.slug,
        storageName: item.slug,
        name: parsed.name,
        description: parsed.description || item.description || "",
        declaredScope: parsed.declaredScope,
        tags: parsed.tags,
        triggers: parsed.triggers,
        body: parsed.body || "",
        extraLines: parsed.extraLines || [],
        rawMode: item._scope === "builtin" || skillNeedsRaw(raw),
        rawText: String(raw || ""),
      };
      renderSkillsStudio();
      focusEditor($(sk.editingSkill.rawMode ? "sk-ed-raw" : "sk-ed-desc"));
    } catch (e) {
      toast(String(e), true);
    }
  }

  function syncSkillEditorFromDom() {
    if (!sk.editingSkill) return;
    const ed = sk.editingSkill;
    if (ed.isNew && $("sk-ed-scope")) {
      ed.scope = $("sk-ed-scope").value === "workspace" ? "workspace" : "global";
      ed.workspace = ed.scope === "workspace"
        ? ($("sk-ed-ws")?.value || sk.selectedWs || sk.wsList[0]?.path || "") : "";
    }
    if (ed.isNew && $("sk-ed-name")) ed.storageName = $("sk-ed-name").value.trim();
    if (ed.rawMode) {
      const rawEl = $("sk-ed-raw");
      // The DOM normalizes textarea newlines. Retain the original BOM/CRLF
      // and trailing whitespace until the user actually changes the text.
      if (rawEl && rawEl.value !== ed.rawText.replace(/\r\n?/g, "\n")) ed.rawText = rawEl.value;
    } else {
      const previous = composeSkillMarkdown(ed);
      if ($("sk-ed-declared-name")) {
        const declared = $("sk-ed-declared-name").value.trim();
        ed.name = declared || (ed.isNew || ed.name ? ed.storageName : "");
      }
      if ($("sk-ed-desc")) ed.description = $("sk-ed-desc").value.trim();
      if ($("sk-ed-body")) ed.body = $("sk-ed-body").value;
      if ($("sk-ed-declared")) ed.declaredScope = $("sk-ed-declared").value.trim();
      if ($("sk-ed-tags")) ed.tags = skillList($("sk-ed-tags").value.split("\n"));
      if ($("sk-ed-triggers")) ed.triggers = skillList($("sk-ed-triggers").value.split("\n"));
      const next = composeSkillMarkdown(ed);
      if (!ed.rawText || previous !== next) ed.rawText = next;
    }
  }

  async function saveSkillEditor() {
    syncSkillEditorFromDom();
    const ed = sk.editingSkill;
    if (!ed || ed.scope === "builtin") return;
    const saveName = (ed.origSlug || ed.storageName || "").trim();
    if (!saveName) return toast(pick("请先填写技能名称", "Please enter a skill name"), true);
    if (ed.scope === "workspace" && !ed.workspace) {
      return toast(pick("请先选择目标工作区", "Please select a workspace"), true);
    }
    const content = ed.rawText;
    try {
      await invoke("agent_skill_save", {
        name: saveName,
        content,
        scope: ed.scope,
        workspace: ed.scope === "workspace" ? ed.workspace : null,
      });
      toast(pick("技能已保存", "Skill saved"));
      sk.editingSkill = null;
      await onSkillsReload();
      await refreshSkillData();
    } catch (e) {
      toast(String(e), true);
    }
  }

  async function deleteSkillItem(item) {
    if (!currentSkill(item) || item._scope === "builtin") return;
    const where = item._scope === "workspace"
      ? pick(`工作区 ${item._ws}（删除前自动归档）`, `workspace ${item._ws} (archived automatically)`)
      : pick("全局", "global");
    const ok = await agConfirm(
      pick(`确认删除技能「${item.slug}」？（${where}）`, `Delete skill "${item.slug}"? (${where})`),
      pick("删除技能", "Delete skill"),
      true,
    );
    if (!ok || !currentSkill(item)) return;
    try {
      await invoke("agent_skill_delete", {
        name: item.slug,
        scope: item._scope,
        workspace: item._scope === "workspace" ? item._ws : null,
      });
      toast(pick(`已删除技能 ${item.slug}`, `Deleted skill ${item.slug}`));
      if (sk.editingSkill?.origSlug === item.slug && sk.editingSkill.scope === item._scope
        && sk.editingSkill.workspace === item._ws) sk.editingSkill = null;
      await onSkillsReload();
      await refreshSkillData();
    } catch (e) {
      toast(String(e), true);
    }
  }

  async function convertGlobalSkill(item) {
    if (item._scope !== "global") return;
    const ws = sk.selectedWs || sk.wsList[0]?.path || "";
    if (!ws) return toast(pick("还没有工作区，请先在 Agent 侧栏创建一个工作区", "Create a workspace in Agent first"), true);
    const wsName = sk.wsList.find((w) => w.path === ws)?.name || ws;
    const ok = await agConfirm(
      pick(
        `把「${item.slug}」转为工作区「${wsName}」专属？\n（原全局文件会先备份到归档，再移入工作区）`,
        `Move "${item.slug}" to workspace "${wsName}"?\n(A backup is saved to Archive first.)`,
      ),
      pick("转为工作区专属", "Move to workspace"),
      false,
    );
    if (!ok) return;
    try {
      const out = await invoke("agent_skill_convert", { name: item.slug, workspace: ws });
      toast(pick("已移入工作区：", "Moved to workspace: ") + (out?.detail || wsName));
      await onSkillsReload();
      await refreshSkillData();
    } catch (e) {
      toast(String(e), true);
    }
  }

  function showSkillNames() {
    const info = $("sk-ed-names");
    if (!info) return;
    const storage = $("sk-ed-name")?.value.trim() || "";
    const declared = parseSkillMarkdown($("sk-ed-raw")?.value).name;
    info.hidden = storage === declared;
    info.textContent = info.hidden ? "" : pick(
      `存储名为「${storage || "—"}」，源码 name 为「${declared || "—"}」。保存时保留源码原文。`,
      `Storage name “${storage || "—"}” differs from source name “${declared || "—"}”. The source is saved as written.`,
    );
  }

  function renderSkillsSubtab(host) {
    if (sk.editingSkill) {
      const ed = sk.editingSkill;
      const builtin = ed.scope === "builtin";
      const wsOpts = sk.wsList.map((w) =>
        `<option value="${esc(w.path)}" ${w.path === ed.workspace ? "selected" : ""}>${esc(w.name || w.path)}</option>`
      ).join("");
      host.innerHTML = `
        <div class="sms-ed-head">
          <button type="button" id="sk-ed-back" class="btn small">← ${pick("返回列表", "Back")}</button>
          <strong class="sms-ed-title">${ed.isNew ? pick("新建技能", "New skill") : `${builtin ? pick("查看技能", "View skill") : pick("编辑技能", "Edit skill")} · ${esc(ed.origSlug)}`}</strong>
          <span class="sms-pill ${ed.scope === "workspace" ? "ok" : "pri"}">${builtin ? pick("内置", "Built-in") : ed.scope === "workspace" ? pick("工作区", "Workspace") : pick("全局", "Global")}</span>
          <span class="grow"></span>
          <div class="seg sms-mode-seg" ${builtin ? "hidden" : ""}>
            <label><input type="radio" name="sk-ed-mode" ${builtin ? "disabled" : ""} value="form" ${!ed.rawMode ? "checked" : ""} /> ${pick("表单", "Form")}</label>
            <label><input type="radio" name="sk-ed-mode" value="raw" ${ed.rawMode ? "checked" : ""} /> ${pick("源码", "Raw MD")}</label>
          </div>
        </div>
        <div class="sms-ed-card">
          <div class="sms-ed-grid">
            <label class="sms-field">
              <span>${pick("存储名", "Storage name")}</span>
              <input id="sk-ed-name" value="${esc(ed.origSlug || ed.storageName)}" placeholder="${pick("例如 stm32-flash 或 串口排查", "e.g. uart-debug")}" ${!ed.isNew ? "readonly" : ""} />
            </label>
            ${ed.isNew ? `
              <label class="sms-field">
                <span>${pick("保存范围", "Scope")}</span>
                <select id="sk-ed-scope">
                  <option value="global" ${ed.scope === "global" ? "selected" : ""}>${pick("全局（所有工作区共用）", "Global (all workspaces)")}</option>
                  ${sk.wsList.length ? `<option value="workspace" ${ed.scope === "workspace" ? "selected" : ""}>${pick("工作区专属（随项目保存）", "Workspace only")}</option>` : ""}
                </select>
              </label>
            ` : `
              <div class="sms-field">
                <span>${pick("当前路径范围", "Scope")}</span>
                <div class="sms-readonly">${builtin ? pick("内置 · 只读", "Built-in · read only") : ed.scope === "workspace" ? esc(ed.workspace) : pick("全局技能目录", "Global skills directory")}</div>
              </div>
            `}
          </div>
          ${ed.isNew && ed.scope === "workspace" && sk.wsList.length ? `
            <label class="sms-field">
              <span>${pick("目标工作区", "Target workspace")}</span>
              <select id="sk-ed-ws">${wsOpts}</select>
            </label>
          ` : ""}
          ${ed.rawMode ? `
            <label class="sms-field">
              <span>SKILL.md ${pick("完整源码（含 YAML frontmatter）", "raw source (with YAML frontmatter)")}</span>
              <textarea id="sk-ed-raw" rows="13" class="sms-codearea" aria-describedby="sk-ed-names" ${builtin ? "readonly" : ""}>${esc(ed.rawText)}</textarea>
              <span id="sk-ed-names" role="status" style="overflow-wrap:anywhere"></span>
            </label>
          ` : `
            <label class="sms-field">
              <span>${pick("声明名 (name)", "Declared name (name)")}</span>
              <input id="sk-ed-declared-name" value="${esc(ed.name)}" placeholder="${ed.isNew ? pick("默认同存储名", "Defaults to storage name") : pick("未声明", "Not declared")}" />
            </label>
            <label class="sms-field">
              <span>${pick("触发说明 (description)", "Trigger description")}</span>
              <textarea id="sk-ed-desc" rows="2" placeholder="${pick("简述何时使用此技能", "When should the Agent load this skill?")}">${esc(ed.description)}</textarea>
            </label>
            <label class="sms-field">
              <span>${pick("声明范围 scope（不改变存储位置）", "Declared scope (storage stays unchanged)")}</span>
              <input id="sk-ed-declared" value="${esc(ed.declaredScope || "")}" placeholder="workspace / global" />
            </label>
            <label class="sms-field">
              <span>${pick("标签 tags（每行一项）", "Tags (one per line)")}</span>
              <textarea id="sk-ed-tags" rows="2">${esc((ed.tags || []).join("\n"))}</textarea>
            </label>
            <label class="sms-field">
              <span>${pick("触发词 triggers（每行一项）", "Triggers (one per line)")}</span>
              <textarea id="sk-ed-triggers" rows="2">${esc((ed.triggers || []).join("\n"))}</textarea>
            </label>
            <label class="sms-field">
              <span>${pick("技能正文 (Markdown)", "Skill instructions (Markdown)")}</span>
              <textarea id="sk-ed-body" rows="11" class="sms-codearea" placeholder="${pick("编写操作步骤、命令模板与注意事项…", "Write steps, commands, and guardrails...")}">${esc(ed.body)}</textarea>
            </label>
          `}
          <div class="sms-ed-foot">
            ${!ed.isNew && !builtin ? `<button type="button" id="sk-ed-del" class="btn small danger">${pick("删除技能", "Delete")}</button>` : ""}
            <span class="grow"></span>
            <button type="button" id="sk-ed-cancel" class="btn small">${pick("取消", "Cancel")}</button>
            ${builtin ? "" : `<button type="button" id="sk-ed-save" class="btn small primary">${pick("保存技能", "Save skill")}</button>`}
          </div>
        </div>
      `;
      $("sk-ed-back").onclick = () => { sk.editingSkill = null; renderSkillsStudio(); };
      $("sk-ed-cancel").onclick = () => { sk.editingSkill = null; renderSkillsStudio(); };
      if (ed.rawMode && $("sk-ed-raw")) {
        $("sk-ed-raw").value = ed.rawText;
        if (builtin) return;
        $("sk-ed-name").oninput = showSkillNames;
        $("sk-ed-raw").oninput = showSkillNames;
        showSkillNames();
      }
      $("sk-ed-save").onclick = () => saveSkillEditor();
      if ($("sk-ed-ws")) $("sk-ed-ws").onchange = syncSkillEditorFromDom;
      if ($("sk-ed-del")) {
        $("sk-ed-del").onclick = () => void deleteSkillItem({ slug: ed.origSlug, _scope: ed.scope, _ws: ed.workspace, _revision: wsRequest });
      }
      if ($("sk-ed-scope")) {
        $("sk-ed-scope").onchange = () => {
          syncSkillEditorFromDom();
          if (ed.scope === "workspace" && !ed.workspace) ed.workspace = sk.selectedWs || sk.wsList[0]?.path || "";
          renderSkillsStudio();
        };
      }
      host.querySelectorAll('input[name="sk-ed-mode"]').forEach((r) => {
        r.onchange = () => {
          syncSkillEditorFromDom();
          if (r.value === "raw") {
            ed.rawMode = true;
          } else {
            if (skillNeedsRaw(ed.rawText)) {
              toast(pick("此文件含复杂格式，请在源码中编辑以保留原文", "Edit this file in source mode to preserve its formatting."), true);
              renderSkillsStudio();
              return;
            }
            const parsed = parseSkillMarkdown(ed.rawText);
            ed.name = parsed.name;
            if (ed.isNew && !ed.storageName) ed.storageName = parsed.name;
            ed.description = parsed.description;
            ed.declaredScope = parsed.declaredScope;
            ed.tags = parsed.tags;
            ed.triggers = parsed.triggers;
            ed.body = parsed.body;
            ed.extraLines = parsed.extraLines;
            ed.rawMode = false;
          }
          renderSkillsStudio();
        };
      });
      return;
    }

    const globals = getGlobalSkills() || [];
    const loadErr = String(getSkillsError() || "").trim();
    const totalCount = globals.length + sk.wsSkills.length;
    const enabledGlobals = globals.filter((s) => s.enabled).length;
    const rows = combinedSkills();
    const hasSkills = totalCount > 0;
    const wsOpts = sk.wsList.map((w) =>
      `<option value="${esc(w.path)}" ${w.path === sk.selectedWs ? "selected" : ""}>${esc(w.name || w.path)}</option>`
    ).join("");

    const importSkillFile = async () => {
      try {
        const picked = await dlgOpen({
          title: pick("导入技能：选择 SKILL.md", "Import skill: choose SKILL.md"),
          multiple: false,
          directory: false,
          filters: [{ name: pick("技能文件", "Skill"), extensions: ["md"] }, { name: pick("所有文件", "All files"), extensions: ["*"] }],
        });
        if (!picked) return;
        const p = typeof picked === "string" ? picked : picked.path;
        if (!p) return;
        const r = await invoke("agent_skill_import", { path: p });
        toast(pick("已导入技能 → ", "Imported skill → ") + (r?.path || ""));
        await onSkillsReload();
        await refreshSkillData();
      } catch (e) { toast(String(e), true); }
    };

    host.innerHTML = `
      <div class="sms-toolbar">
        ${hasSkills ? `
          <div class="sms-pills" role="tablist">
            <button type="button" class="sms-filter ${sk.scopeFilter === "all" ? "active" : ""}" data-sf="all">${pick("全部", "All")} <span>${totalCount}</span></button>
            <button type="button" class="sms-filter ${sk.scopeFilter === "global" ? "active" : ""}" data-sf="global">${pick("全局", "Global")} <span>${globals.length}</span></button>
            <button type="button" class="sms-filter ${sk.scopeFilter === "workspace" ? "active" : ""}" data-sf="workspace">${pick("工作区", "Workspace")} <span>${sk.wsSkills.length}</span></button>
          </div>
        ` : `<span class="lb">${pick("技能库", "Skills library")}</span>`}
        <span class="grow"></span>
        ${hasSkills ? `<button type="button" id="sk-btn-new" class="btn small primary">＋ ${pick("新建", "New")}</button>` : ""}
        ${hasSkills ? `<button type="button" id="sk-btn-import" class="btn small">${pick("导入…", "Import…")}</button>` : ""}
        ${(hasSkills || sk.archiveList.length > 0 || sk.archiveOpen) ? `<button type="button" id="sk-btn-archive" class="btn small ${sk.archiveOpen ? "active" : ""}">${pick("归档", "Archive")}${sk.archiveList.length ? ` (${sk.archiveList.length})` : ""}</button>` : ""}
        <button type="button" id="sk-btn-dir" class="btn small" title="${esc(sk.skillsDir)}">${pick("目录", "Folder")}</button>
      </div>
      ${hasSkills || sk.wsList.length ? `
        <div class="sms-subbar">
          <input id="sk-search" class="sms-search" value="${esc(sk.search)}" placeholder="${pick("搜索技能名称或触发说明…", "Filter skills by name or description...")}" />
          ${sk.wsList.length > 0 && sk.scopeFilter !== "global" ? `
            <select id="sk-ws-pick" class="tight sms-ws-sel" title="${pick("切换工作区", "Select workspace")}">${wsOpts}</select>
          ` : ""}
          <span class="lb sms-stat">${pick(`全局已启用 ${enabledGlobals}/${globals.length}`, `${enabledGlobals}/${globals.length} global enabled`)}</span>
        </div>
      ` : ""}
      ${sk.archiveOpen ? `
        <div class="sms-drawer">
          <div class="sms-drawer-head">
            <strong>${pick("技能归档备份", "Archived skill backups")}</strong>
            <span class="lb">${pick("转为工作区或删除工作区技能时自动备份于此", "Automatic backups created before move/delete")}</span>
            <span class="grow"></span>
            <button type="button" id="sk-archive-close" class="btn small">${pick("收起", "Close")}</button>
          </div>
          <div id="sk-archive-items" class="sms-drawer-list"></div>
        </div>
      ` : ""}
      <div id="sk-cards" class="sms-list"></div>
      ${sk.skillsDir ? `<div class="sms-foot-hint">${pick("全局技能目录：", "Global skills dir: ")}<code>${esc(sk.skillsDir)}</code></div>` : ""}
    `;

    host.querySelectorAll(".sms-filter").forEach((b) => {
      b.onclick = () => { sk.scopeFilter = b.dataset.sf; renderSkillsStudio(); };
    });
    const searchEl = $("sk-search");
    if (searchEl) {
      searchEl.oninput = (e) => {
        sk.search = e.target.value;
        renderSkillCardsOnly(null, importSkillFile, loadErr, totalCount);
      };
    }
    const wsPick = $("sk-ws-pick");
    if (wsPick) {
      wsPick.onchange = async (e) => {
        if (await selectWorkspace(e.target.value)) renderSkillsStudio();
      };
    }
    if ($("sk-btn-new")) $("sk-btn-new").onclick = () => void openSkillEditor(null);
    if ($("sk-btn-import")) $("sk-btn-import").onclick = () => void importSkillFile();
    if ($("sk-btn-archive")) $("sk-btn-archive").onclick = () => { sk.archiveOpen = !sk.archiveOpen; renderSkillsStudio(); };
    if ($("sk-archive-close")) $("sk-archive-close").onclick = () => { sk.archiveOpen = false; renderSkillsStudio(); };
    $("sk-btn-dir").onclick = async () => {
      try {
        const target = sk.scopeFilter === "workspace" && sk.selectedWs
          ? `${sk.selectedWs}\\.kdock_skill`
          : (sk.skillsDir || await invoke("agent_skills_dir"));
        if (target) await invoke("open_folder", { path: target });
      } catch (e) { toast(String(e), true); }
    };

    if (sk.archiveOpen) renderArchiveItems();
    renderSkillCardsOnly(rows, importSkillFile, loadErr, totalCount);
  }

  function renderArchiveItems() {
    const box = $("sk-archive-items");
    if (!box) return;
    box.innerHTML = "";
    if (!sk.archiveList.length) {
      box.innerHTML = `<div class="sms-empty-mini">${pick("当前没有归档记录", "No archived backups yet")}</div>`;
      return;
    }
    for (const a of sk.archiveList) {
      const row = document.createElement("div");
      row.className = "sms-mini-row";
      row.innerHTML = `
        <div class="sms-mini-copy">
          <strong>${esc(a.slug)}</strong>
          ${a.archiveId ? `<span style="overflow-wrap:anywhere">${esc(a.archiveId)}</span>` : ""}
          ${a.workspace ? `<span style="overflow-wrap:anywhere">${esc(a.workspace)}</span>` : ""}
          <span>${((a.size || 0) / 1024).toFixed(1)} KB · ${a.from === "workspace" ? pick("来自工作区", "From workspace") : pick("来自全局", "From global")}</span>
        </div>
        <div class="sms-mini-acts">
          <button type="button" class="btn small act-g">${pick("还原到全局", "Restore global")}</button>
          ${a.workspace ? `<button type="button" class="btn small act-w">${pick("还原到工作区", "Restore workspace")}</button>` : ""}
          <button type="button" class="btn small danger act-d">${pick("删除", "Delete")}</button>
        </div>
      `;
      row.querySelector(".act-g").onclick = async () => {
        try {
          await invoke("agent_skill_archive_restore", { name: archiveTarget(a), scope: "global" });
          toast(pick("已还原到全局技能", "Restored to global skills"));
          await onSkillsReload();
          await refreshSkillData();
        } catch (e) { toast(String(e), true); }
      };
      const bw = row.querySelector(".act-w");
      if (bw) {
        bw.onclick = async () => {
          try {
            await invoke("agent_skill_archive_restore", { name: archiveTarget(a), scope: "workspace", workspace: a.workspace });
            toast(pick("已还原到工作区", "Restored to workspace"));
            await refreshSkillData();
          } catch (e) { toast(String(e), true); }
        };
      }
      row.querySelector(".act-d").onclick = async () => {
        const label = [a.slug, a.archiveId, a.workspace].filter(Boolean).join(" · ");
        const ok = await agConfirm(
          pick(`永久删除归档「${label}」？删除后无法恢复。`, `Permanently delete archive "${label}"?`),
          pick("删除归档", "Delete archive"),
          true,
        );
        if (!ok) return;
        try {
          await invoke("agent_skill_archive_delete", { name: archiveTarget(a) });
          await refreshSkillData();
        } catch (e) { toast(String(e), true); }
      };
      box.appendChild(row);
    }
  }

  function renderSkillCardsOnly(precomputed, importSkillFile, loadErr = "", totalCount = null) {
    const box = $("sk-cards");
    if (!box) return;
    box.inert = false;
    const rows = precomputed || combinedSkills();
    const total = totalCount == null ? ((getGlobalSkills() || []).length + sk.wsSkills.length) : totalCount;
    const errText = loadErr || String(getSkillsError() || "").trim();
    box.innerHTML = "";
    if (errText && !total) {
      box.innerHTML = `
        <div class="sms-empty">
          <strong>${pick("读取技能列表失败", "Failed to load skills")}</strong>
          <p>${esc(errText)}</p>
          <div class="sms-empty-acts">
            <button type="button" class="btn small primary empty-retry">${pick("重试", "Retry")}</button>
          </div>
        </div>
      `;
      box.querySelector(".empty-retry").onclick = async () => {
        await onSkillsReload();
        await refreshSkillData();
      };
      return;
    }
    if (!rows.length) {
      const filteredEmpty = total > 0;
      box.innerHTML = `
        <div class="sms-empty">
          <strong>${filteredEmpty ? pick("没有匹配的技能", "No matching skills") : pick("还没有配置技能", "No skills yet")}</strong>
          <p>${filteredEmpty
            ? pick("当前筛选或搜索条件下没有找到技能。", "No skills match the current filter or search query.")
            : pick("技能是按需读取的流程文件（SKILL.md）：只在系统索引中占一行描述，命中时再读取正文。", "Skills are on-demand workflow guides (SKILL.md) that stay lightweight until needed.")}</p>
          <div class="sms-empty-acts">
            ${filteredEmpty
              ? `<button type="button" class="btn small empty-clear">${pick("清除筛选", "Clear filter")}</button>`
              : `<button type="button" class="btn small primary empty-new">＋ ${pick("新建技能", "Create skill")}</button>
                 <button type="button" class="btn small empty-imp">${pick("导入 SKILL.md", "Import SKILL.md")}</button>`}
          </div>
        </div>
      `;
      const eclear = box.querySelector(".empty-clear");
      if (eclear) eclear.onclick = () => { sk.search = ""; sk.scopeFilter = "all"; renderSkillsStudio(); };
      const enew = box.querySelector(".empty-new");
      if (enew) enew.onclick = () => void openSkillEditor(null);
      const eimp = box.querySelector(".empty-imp");
      if (eimp) eimp.onclick = () => (importSkillFile ? void importSkillFile() : $("sk-btn-import")?.click());
      return;
    }
    for (const s of rows) {
      const card = document.createElement("div");
      card.className = "sms-card" + (!s.enabled ? " off" : "");
      const kb = Number.isFinite(s.size) ? `${(s.size / 1024).toFixed(1)} KB` : "";
      const isGlobal = s._scope === "global", builtin = s._scope === "builtin";
      card.innerHTML = `
        <div class="sms-card-main">
          <div class="sms-card-top">
            <strong class="sms-card-name" title="${esc(s.path || "")}">${esc(s.slug)}</strong>
            <span class="sms-pill ${isGlobal ? "pri" : "ok"}">${builtin ? pick("内置", "Built-in") : isGlobal ? pick("全局", "Global") : pick("工作区", "Workspace")}</span>
            ${s.source ? `<span class="sms-meta">${pick("来源", "Source")} · ${esc(s.source)}</span>` : ""}
            ${kb ? `<span class="sms-meta">${kb}</span>` : ""}
            ${s.declaredScope ? `<span class="sms-meta">scope · ${esc(s.declaredScope)}</span>` : ""}
            ${skillList(s.tags).map(tag => `<span class="sms-pill">${esc(tag)}</span>`).join("")}
          </div>
          <div class="sms-card-desc">${esc(s.description || pick("未填写触发说明（点击「编辑」补充）", "No description yet"))}</div>
          ${s.triggers?.length ? `<div class="sms-meta">${pick("触发词", "Triggers")} · ${esc(skillList(s.triggers).join(" · "))}</div>` : ""}
        </div>
        <div class="sms-card-acts">
          ${isGlobal || builtin || s.source ? `
            <label class="ts-switch sms-sw" title="${pick(s.enabled ? "已启用" : "已停用", s.enabled ? "Enabled" : "Disabled")}">
              <input type="checkbox" ${s.enabled ? "checked" : ""} />
              <span class="ts-switch-track"></span>
            </label>
          ` : `<span class="sms-meta">${pick("随项目生效", "Active")}</span>`}
          <button type="button" class="btn small act-edit">${builtin ? pick("查看", "View") : pick("编辑", "Edit")}</button>
          ${isGlobal && sk.wsList.length ? `<button type="button" class="btn small act-move" title="${pick("转为工作区专属", "Move to workspace")}">${pick("转工作区", "Move")}</button>` : ""}
          ${builtin ? "" : `<button type="button" class="btn small danger act-del">${pick("删除", "Delete")}</button>`}
        </div>
      `;
      const sw = card.querySelector(".sms-sw input");
      if (sw) {
        sw.onchange = async () => {
          try {
            if (!currentSkill(s)) return;
            sw.disabled = true;
            await invoke("agent_skill_set_enabled", {
              name: s.slug, on: sw.checked, scope: s._scope,
              ...(s._scope === "workspace" ? { workspace: s._ws } : {}),
            });
            s.enabled = sw.checked;
            if (s._scope === "workspace") {
              const entry = sk.wsSkills.find(item => item.slug === s.slug);
              if (entry && currentSkill(s)) entry.enabled = sw.checked;
            }
            toast(sw.checked ? pick(`已启用 ${s.slug}`, `Enabled ${s.slug}`) : pick(`已停用 ${s.slug}`, `Disabled ${s.slug}`));
            await onSkillsReload();
          } catch (e) {
            toast(String(e), true);
            sw.checked = !sw.checked;
          } finally { sw.disabled = false; }
        };
      }
      card.querySelector(".act-edit").onclick = () => openSkillEditor(s);
      const mv = card.querySelector(".act-move");
      if (mv) mv.onclick = () => void convertGlobalSkill(s);
      if (!builtin) card.querySelector(".act-del").onclick = () => deleteSkillItem(s);
      box.appendChild(card);
    }
  }

  function renderGuidanceSubtab(host) {
    const dir = String(sk.guidancePath || "").replace(/[\\/][^\\/]*$/, "");
    host.innerHTML = `
      <div class="sms-info-banner">
        <div>
          <strong>${pick("全局指导（AGENTS.md）", "Global guidance (AGENTS.md)")}</strong>
          <p>${pick("每轮对话自动注入系统提示。", "Injected into the system prompt on every turn.")}</p>
        </div>
        <button type="button" id="sk-guid-open" class="btn small" title="${esc(sk.guidancePath)}">${pick("打开目录", "Open folder")}</button>
      </div>
      <div class="sms-ed-card">
        <textarea id="sk-guid-body" rows="13" class="sms-codearea" placeholder="${pick("示例：\n# 工作风格\n- 先给结论，再给原因与步骤。\n- 修改硬件或设备状态前先确认现状。", "Example:\n# Style\n- Lead with the conclusion.\n- Inspect device state before modifying it.")}">${esc(sk.guidanceText)}</textarea>
        <div class="sms-ed-foot">
          ${dir ? `<span class="lb sms-path-clip" title="${esc(sk.guidancePath)}">${esc(sk.guidancePath)}</span>` : ""}
          <span class="grow"></span>
          <button type="button" id="sk-guid-save" class="btn small primary">${pick("保存指导", "Save guidance")}</button>
        </div>
      </div>
    `;
    $("sk-guid-body").oninput = (e) => { sk.guidanceText = e.target.value; };
    $("sk-guid-save").onclick = async () => {
      try {
        const r = await invoke("agent_guidance_set", { text: $("sk-guid-body").value, workspace: false });
        sk.guidanceText = $("sk-guid-body").value;
        if (r?.path) sk.guidancePath = r.path;
        toast(pick("全局指导已保存", "Global guidance saved"));
      } catch (e) { toast(String(e), true); }
    };
    $("sk-guid-open").onclick = async () => {
      try {
        const g = await invoke("agent_guidance_get", { workspace: null });
        const folder = String(g?.globalPath || "").replace(/[\\/][^\\/]*$/, "");
        if (folder) await invoke("open_folder", { path: folder });
      } catch (e) { toast(String(e), true); }
    };
  }

  function renderSlashSubtab(host) {
    if (sk.editingSlash) {
      const ed = sk.editingSlash;
      host.innerHTML = `
        <div class="sms-ed-head">
          <button type="button" id="sl-ed-back" class="btn small">← ${pick("返回列表", "Back")}</button>
          <strong class="sms-ed-title">${ed.isNew ? pick("新建斜杠指令", "New slash command") : `${pick("编辑指令", "Edit command")} /${esc(ed.origName)}`}</strong>
        </div>
        <div class="sms-ed-card">
          <div class="sms-ed-grid">
            <label class="sms-field">
              <span>${pick("指令名（无需写 /）", "Command name (without /)")}</span>
              <input id="sl-ed-name" value="${esc(ed.name)}" placeholder="${pick("例如 review 或 flash-check", "e.g. review")}" ${!ed.isNew ? "readonly" : ""} />
            </label>
            <label class="sms-field">
              <span>${pick("简短说明", "Description")}</span>
              <input id="sl-ed-desc" value="${esc(ed.description)}" placeholder="${pick("在 / 补全菜单里显示的用途说明", "Shown in the / autocomplete menu")}" />
            </label>
          </div>
          <label class="sms-field">
            <span>${pick("提示词模板（可用 {{args}} 接收指令后的参数）", "Prompt template (use {{args}} for arguments)")}</span>
            <textarea id="sl-ed-body" rows="10" class="sms-codearea" placeholder="${pick("请检查以下内容并列出风险：\n{{args}}", "Review the following and list risks:\n{{args}}")}">${esc(ed.body)}</textarea>
          </label>
          <div class="sms-ed-foot">
            ${!ed.isNew ? `<button type="button" id="sl-ed-del" class="btn small danger">${pick("删除指令", "Delete")}</button>` : ""}
            <span class="grow"></span>
            <button type="button" id="sl-ed-cancel" class="btn small">${pick("取消", "Cancel")}</button>
            <button type="button" id="sl-ed-save" class="btn small primary">${pick("保存指令", "Save command")}</button>
          </div>
        </div>
      `;
      $("sl-ed-back").onclick = () => { sk.editingSlash = null; renderSkillsStudio(); };
      $("sl-ed-cancel").onclick = () => { sk.editingSlash = null; renderSkillsStudio(); };
      $("sl-ed-save").onclick = async () => {
        const name = $("sl-ed-name").value.trim().replace(/^\/+/, "");
        const description = $("sl-ed-desc").value.trim();
        const body = $("sl-ed-body").value;
        if (!name) return toast(pick("请填写指令名", "Please enter a command name"), true);
        try {
          await invoke("agent_slash_save", { name, description, body });
          toast(pick(`已保存指令 /${name}`, `Saved /${name}`));
          sk.editingSlash = null;
          await refreshSkillData();
        } catch (e) { toast(String(e), true); }
      };
      if ($("sl-ed-del")) {
        $("sl-ed-del").onclick = async () => {
          const ok = await agConfirm(
            pick(`删除斜杠指令 /${ed.origName}？`, `Delete slash command /${ed.origName}?`),
            pick("删除指令", "Delete command"),
            true,
          );
          if (!ok) return;
          try {
            await invoke("agent_slash_delete", { name: ed.origName });
            toast(pick(`已删除 /${ed.origName}`, `Deleted /${ed.origName}`));
            sk.editingSlash = null;
            await refreshSkillData();
          } catch (e) { toast(String(e), true); }
        };
      }
      return;
    }

    host.innerHTML = `
      <div class="sms-toolbar">
        <span class="lb">${pick("在 Agent 输入框输入 / 即可快速触发自定义提示词模板", "Type / in Agent composer to invoke custom prompt templates")}</span>
        <span class="grow"></span>
        <button type="button" id="sl-btn-new" class="btn small primary">＋ ${pick("新建指令", "New command")}</button>
        <button type="button" id="sl-btn-dir" class="btn small" title="${esc(sk.slashDir)}">${pick("目录", "Folder")}</button>
      </div>
      <div id="sl-cards" class="sms-list"></div>
      ${sk.slashDir ? `<div class="sms-foot-hint">${pick("指令目录：", "Commands dir: ")}<code>${esc(sk.slashDir)}</code></div>` : ""}
    `;
    $("sl-btn-new").onclick = () => {
      sk.editingSlash = { isNew: true, origName: "", name: "", description: "", body: "" };
      renderSkillsStudio();
      focusEditor($("sl-ed-name"));
    };
    $("sl-btn-dir").onclick = async () => {
      try {
        const p = sk.slashDir || await invoke("agent_slash_dir");
        if (p) await invoke("open_folder", { path: p });
      } catch (e) { toast(String(e), true); }
    };
    const box = $("sl-cards");
    if (!sk.slashList.length) {
      box.innerHTML = `
        <div class="sms-empty">
          <strong>${pick("还没有自定义斜杠指令", "No custom slash commands yet")}</strong>
          <p>${pick("可以把常用的审查、排错或测试提示词保存成 /指令，正文里的 {{args}} 会自动替换为输入参数。", "Save frequently used prompts as /commands. {{args}} is replaced with your arguments.")}</p>
          <div class="sms-empty-acts">
            <button type="button" class="btn small primary sl-empty-new">＋ ${pick("新建第一条指令", "Create first command")}</button>
          </div>
        </div>
      `;
      box.querySelector(".sl-empty-new").onclick = () => $("sl-btn-new").click();
      return;
    }
    for (const c of sk.slashList) {
      const card = document.createElement("div");
      card.className = "sms-card";
      card.innerHTML = `
        <div class="sms-card-main">
          <div class="sms-card-top">
            <strong class="sms-card-name sms-mono">/${esc(c.name)}</strong>
          </div>
          <div class="sms-card-desc">${esc(c.description || (c.body || "").slice(0, 90) || pick("无说明", "No description"))}</div>
        </div>
        <div class="sms-card-acts">
          <button type="button" class="btn small act-edit">${pick("编辑", "Edit")}</button>
          <button type="button" class="btn small danger act-del">${pick("删除", "Delete")}</button>
        </div>
      `;
      card.querySelector(".act-edit").onclick = () => {
        sk.editingSlash = { isNew: false, origName: c.name, name: c.name, description: c.description || "", body: c.body || "" };
        renderSkillsStudio();
      };
      card.querySelector(".act-del").onclick = async () => {
        const ok = await agConfirm(
          pick(`删除斜杠指令 /${c.name}？`, `Delete slash command /${c.name}?`),
          pick("删除指令", "Delete command"),
          true,
        );
        if (!ok) return;
        try {
          await invoke("agent_slash_delete", { name: c.name });
          toast(pick(`已删除 /${c.name}`, `Deleted /${c.name}`));
          await refreshSkillData();
        } catch (e) { toast(String(e), true); }
      };
      box.appendChild(card);
    }
  }

  function renderSkillsStudio() {
    const root = $("skills-studio-root");
    if (!root) return;
    sk.mounted = true;
    const totalSkills = (getGlobalSkills() || []).length + sk.wsSkills.length;
    root.innerHTML = `
      <div class="sms-tabs" role="tablist">
        <button type="button" class="sms-tab ${sk.tab === "skills" ? "active" : ""}" data-sktab="skills">
          ${pick("技能", "Skills")} <span class="sms-tab-cnt">${totalSkills}</span>
        </button>
        <button type="button" class="sms-tab ${sk.tab === "guidance" ? "active" : ""}" data-sktab="guidance">
          ${pick("全局指导", "Guidance")}
        </button>
        <button type="button" class="sms-tab ${sk.tab === "slash" ? "active" : ""}" data-sktab="slash">
          ${pick("斜杠指令", "Slash commands")} <span class="sms-tab-cnt">${sk.slashList.length}</span>
        </button>
      </div>
      <div id="sk-tab-body" class="sms-body"></div>
    `;
    root.querySelectorAll(".sms-tab").forEach((b) => {
      b.onclick = () => {
        sk.tab = b.dataset.sktab;
        sk.editingSkill = null;
        sk.editingSlash = null;
        renderSkillsStudio();
      };
    });
    const body = $("sk-tab-body");
    if (sk.tab === "skills") renderSkillsSubtab(body);
    else if (sk.tab === "guidance") renderGuidanceSubtab(body);
    else renderSlashSubtab(body);
  }

  // ==========================================================================
  // 2. MCP STUDIO
  // ==========================================================================
  const mp = {
    view: "list",        // "list" | "edit"
    editTab: "form",     // "form" | "json"
    saving: false,
    isNew: true,
    form: { id: "", mode: "remote", url: "", command: "", args: "", env: "", enabled: true },
    jsonText: "",
    pathHint: "",
    probeState: new Map(), // id -> { status: "testing"|"ok"|"err", summary, tools: [], expanded }
    mounted: false,
  };

  async function refreshMcpData() {
    if (!mp.pathHint) {
      mp.pathHint = await invoke("mcp_path_hint").catch(() => "");
    }
    renderMcpStudio();
  }

  function openMcpEditor(srv, defaultTab = "form") {
    mp.view = "edit";
    mp.editTab = defaultTab;
    if (!srv) {
      mp.isNew = true;
      mp.form = { id: "", mode: "remote", url: "", command: "", args: "", env: "", enabled: true };
      mp.jsonText = "";
    } else {
      mp.isNew = false;
      const isLocal = !!(srv.command && !srv.url);
      mp.form = {
        id: srv.id || "",
        mode: isLocal ? "local" : "remote",
        url: srv.url || "",
        command: srv.command || "",
        args: joinCmdArgs(srv.args),
        env: formatKvLines(isLocal ? (srv.env || {}) : (srv.headers || {})),
        enabled: srv.enabled !== false,
      };
      mp.jsonText = JSON.stringify({
        mcpServers: {
          [srv.id]: {
            name: srv.name || srv.id,
            enabled: srv.enabled !== false,
            ...(isLocal
              ? { command: srv.command, args: srv.args || [], ...(Object.keys(srv.env || {}).length ? { env: srv.env } : {}) }
              : { url: srv.url, ...(Object.keys(srv.headers || {}).length ? { headers: srv.headers } : {}) }),
          },
        },
      }, null, 2);
    }
    renderMcpStudio();
    if (mp.editTab === "json") focusEditor($("mp-json-input"));
    else focusEditor(mp.isNew ? $("mp-f-id") : ($("mp-f-url") || $("mp-f-cmd")));
  }

  function configFor(id) {
    const server = (getMcps() || []).find(s => s.id === id);
    return server && JSON.stringify(server);
  }

  function discardChangedProbes() {
    for (const [id, probe] of mp.probeState) {
      if (configFor(id) !== probe.config) mp.probeState.delete(id);
    }
  }

  async function testMcpServer(id) {
    const config = configFor(id);
    if (!config) return;
    const display = mcpDisplayFilter(JSON.parse(config));
    const probe = { config, status: "testing", summary: pick("正在握手…", "Connecting..."), tools: [], expanded: true };
    const current = () => mp.probeState.get(id) === probe && configFor(id) === config;
    mp.probeState.set(id, probe);
    renderMcpStudio();
    try {
      const summary = await invoke("mcp_test", { id });
      if (!current()) return;
      const tools = await invoke("mcp_tools", { id });
      if (!current()) return;
      if (!Array.isArray(tools)) throw new Error("tools/list · " + pick("工具列表格式无效", "Invalid tool list"));
      mp.probeState.set(id, {
        config, status: "ok",
        summary: display(summary || pick("连接成功", "Connected")),
        tools: tools.map(t => ({ name: display(t.name), description: display(t.description) })),
        expanded: true,
      });
      toast(display(summary || pick(`MCP ${id} 连接成功`, `MCP ${id} connected`)));
    } catch (e) {
      if (!current()) return;
      const msg = display(e);
      mp.probeState.set(id, { config, status: "err", summary: msg, tools: [], expanded: true });
      toast(msg, true);
    }
    renderMcpStudio();
  }

  async function deleteMcpServer(id) {
    const ok = await agConfirm(
      pick(`确认删除 MCP 服务「${id}」？`, `Delete MCP server "${id}"?`),
      pick("删除 MCP 服务", "Delete MCP server"),
      true,
    );
    if (!ok) return;
    try {
      mp.probeState.delete(id);
      await invoke("mcp_delete", { id });
      mp.probeState.delete(id);
      toast(pick(`已删除 MCP 服务 ${id}`, `Deleted MCP server ${id}`));
      if (mp.view === "edit" && mp.form.id === id) mp.view = "list";
      await onMcpsReload();
      renderMcpStudio();
    } catch (e) { toast(String(e), true); }
  }

  function readMcpFormDom() {
    if ($("mp-f-id")) mp.form.id = $("mp-f-id").value.trim();
    const m = document.querySelector('input[name="mp-f-mode"]:checked');
    if (m) mp.form.mode = m.value === "local" ? "local" : "remote";
    if ($("mp-f-url")) mp.form.url = $("mp-f-url").value.trim();
    if ($("mp-f-cmd")) mp.form.command = $("mp-f-cmd").value.trim();
    if ($("mp-f-args")) mp.form.args = $("mp-f-args").value.trim();
    if ($("mp-f-env")) mp.form.env = $("mp-f-env").value;
  }

  const persistMcps = createMcpSaver({
    getMcps: () => getMcps() || [],
    confirmOverwrite: (ids) => agConfirm(
      pick(`将覆盖现有 MCP 服务的配置：${ids.join("、")}。确定继续？`,
        `Replace the configuration of these MCP servers: ${ids.join(", ")}?`),
      pick("确认覆盖 MCP 服务", "Replace MCP servers"), true, pick("覆盖", "Replace"),
    ),
    save: server => {
      mp.probeState.delete(server.id);
      return invoke("mcp_save", { server });
    },
    async reload() {
      await onMcpsReload();
      const error = getMcpsError();
      if (error) throw new Error(error);
    },
  });

  async function saveMcpServers(servers, imported) {
    if (mp.saving) return;
    if (getMcpsError()) return toast(pick("请先刷新 MCP 列表再保存", "Refresh the MCP list before saving."), true);
    mp.saving = true;
    const editor = $("mcp-studio-root");
    if (editor) editor.inert = true;
    const button = $(imported ? "mp-json-save" : "mp-ed-save");
    if (button) button.disabled = true;
    try {
      const result = await persistMcps(servers);
      if (result.status !== "finished") return;
      const { saved, failure, reloadError } = result;
      for (const id of saved) mp.probeState.delete(id);
      const total = saved.length + "/" + servers.length;
      let message = imported
        ? pick(`已导入 ${total} 个 MCP 服务`, `Imported ${total} MCP servers`)
        : pick(`MCP 服务 ${servers[0].id} 已保存`, `Saved MCP server ${servers[0].id}`);
      if (failure) {
        message = pick(`已保存 ${total}，在 ${failure.id} 处停止：`, `Saved ${total}. Stopped at ${failure.id}: `) + String(failure.error);
      } else {
        mp.view = "list";
        renderMcpStudio();
      }
      if (reloadError) message += pick(" · 刷新失败：", " · Refresh failed: ") + reloadError;
      toast(message, !!(failure || reloadError));
    } catch (error) {
      toast(String(error), true);
    } finally {
      if (editor) editor.inert = false;
      if (button) button.disabled = false;
      mp.saving = false;
    }
  }

  async function saveMcpForm() {
    readMcpFormDom();
    const f = mp.form;
    if (!f.id) return toast(pick("请填写服务 ID", "Server ID is required"), true);
    const isLocal = f.mode === "local";
    if (isLocal && !f.command) return toast(pick("本地模式需要填写启动命令", "Local stdio mode requires a command"), true);
    if (!isLocal && mcpTransportInfo({ url: f.url }).invalid) return toast(pick("远程模式需要填写 HTTP URL", "Remote HTTP mode requires a URL"), true);
    const old = (getMcps() || []).find((m) => m.id === f.id);
    const extra = parseKvLines(f.env);
    const server = {
      id: f.id,
      name: old?.name || f.id,
      command: isLocal ? f.command : "",
      args: isLocal ? splitCmdArgs(f.args) : [],
      env: isLocal ? extra : (old?.env || {}),
      url: isLocal ? undefined : f.url,
      headers: isLocal ? (old?.headers || {}) : extra,
      enabled: old?.enabled !== false,
    };
    await saveMcpServers([server], false);
  }

  function renderMcpEditor(root) {
    const f = mp.form;
    const isLocal = f.mode === "local";
    const tplBtns = MCP_TEMPLATES.map((t, i) =>
      `<button type="button" class="btn small sms-tpl" data-tpl="${i}">${esc(t.label)}</button>`
    ).join("");

    root.innerHTML = `
      <div class="sms-ed-head">
        <button type="button" id="mp-ed-back" class="btn small">← ${pick("返回列表", "Back")}</button>
        <strong class="sms-ed-title">${mp.isNew ? pick("添加 MCP 服务", "Add MCP server") : `${pick("编辑 MCP 服务", "Edit MCP server")} · ${esc(f.id)}`}</strong>
        <span class="grow"></span>
        <div class="seg sms-mode-seg">
          <label><input type="radio" name="mp-ed-tab" value="form" ${mp.editTab === "form" ? "checked" : ""} /> ${pick("表单配置", "Form")}</label>
          <label><input type="radio" name="mp-ed-tab" value="json" ${mp.editTab === "json" ? "checked" : ""} /> ${pick("粘贴 JSON", "Paste JSON")}</label>
        </div>
      </div>
      ${mp.editTab === "form" ? `
        <div class="sms-ed-card">
          ${mp.isNew ? `
            <div class="sms-tpl-row">
              <span class="lb">${pick("快速模板", "Templates")}</span>
              ${tplBtns}
            </div>
          ` : ""}
          <div class="sms-ed-grid">
            <label class="sms-field">
              <span>${pick("服务 ID", "Server ID")}</span>
              <input id="mp-f-id" value="${esc(f.id)}" placeholder="filesystem / exa / github" ${!mp.isNew ? "readonly" : ""} />
            </label>
            <div class="sms-field">
              <span>${pick("连接方式", "Transport")}</span>
              <div class="seg sms-trans-seg">
                <label><input type="radio" name="mp-f-mode" value="remote" ${!isLocal ? "checked" : ""} /> ${pick("远程 HTTP", "Remote HTTP")}</label>
                <label><input type="radio" name="mp-f-mode" value="local" ${isLocal ? "checked" : ""} /> ${pick("本地命令 (stdio)", "Local stdio")}</label>
              </div>
            </div>
          </div>
          ${!isLocal ? `
            <label class="sms-field">
              <span>${pick("远程 Endpoint URL", "Remote endpoint URL")}</span>
              <input id="mp-f-url" value="${esc(f.url)}" placeholder="https://example.com/mcp" />
              <small class="sms-meta">${pick("V2 Streamable HTTP，初始化时兼容 V1 SSE", "V2 Streamable HTTP with V1 SSE fallback during initialization")}</small>
            </label>
          ` : `
            <div class="sms-ed-grid">
              <label class="sms-field">
                <span>${pick("启动命令", "Command")}</span>
                <input id="mp-f-cmd" value="${esc(f.command)}" placeholder="npx / uvx / node / server.exe" />
              </label>
              <label class="sms-field">
                <span>${pick("启动参数（支持带引号路径）", "Arguments (quoted paths supported)")}</span>
                <input id="mp-f-args" value="${esc(f.args)}" placeholder='-y @modelcontextprotocol/server-filesystem "D:\\work"' />
              </label>
            </div>
          `}
          <label class="sms-field">
            <span>${isLocal ? pick("环境变量（每行一个 KEY=VALUE）", "Environment variables (KEY=VALUE per line)") : pick("HTTP 请求头（每行一个 Header=Value）", "HTTP headers (Header=Value per line)")}</span>
            <textarea id="mp-f-env" rows="4" class="sms-codearea" placeholder="${isLocal ? "GITHUB_TOKEN=...\nNODE_ENV=production" : "Authorization=Bearer ...\nX-API-Key=..."}">${esc(f.env)}</textarea>
          </label>
          <div class="sms-ed-foot">
            ${!mp.isNew ? `<button type="button" id="mp-ed-del" class="btn small danger">${pick("删除", "Delete")}</button>` : ""}
            ${!mp.isNew ? `<button type="button" id="mp-ed-test" class="btn small">${pick("测试连接", "Test")}</button>` : ""}
            <span class="grow"></span>
            <button type="button" id="mp-ed-cancel" class="btn small">${pick("取消", "Cancel")}</button>
            <button type="button" id="mp-ed-save" class="btn small primary">${pick("保存服务", "Save server")}</button>
          </div>
        </div>
      ` : `
        <div class="sms-ed-card">
          <div class="sms-json-hint">${pick('直接粘贴标准 <code>{"mcpServers": {...}}</code> 或单个服务配置 JSON，支持一次批量导入多个服务。', 'Paste standard <code>{"mcpServers": {...}}</code> or single-server JSON. Supports batch importing multiple servers.')}</div>
          <textarea id="mp-json-input" rows="10" class="sms-codearea" placeholder='{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:\\\\work"]\n    }\n  }\n}'>${esc(mp.jsonText)}</textarea>
          <div id="mp-json-preview" class="sms-json-preview"></div>
          <div class="sms-ed-foot">
            <span class="grow"></span>
            <button type="button" id="mp-ed-cancel" class="btn small">${pick("取消", "Cancel")}</button>
            <button type="button" id="mp-json-save" class="btn small primary" disabled>${pick("导入并保存", "Import & save")}</button>
          </div>
        </div>
      `}
    `;

    $("mp-ed-back").onclick = () => { mp.view = "list"; renderMcpStudio(); };
    $("mp-ed-cancel").onclick = () => { mp.view = "list"; renderMcpStudio(); };
    root.querySelectorAll('input[name="mp-ed-tab"]').forEach((r) => {
      r.onchange = () => {
        if (mp.editTab === "form") readMcpFormDom();
        else if ($("mp-json-input")) mp.jsonText = $("mp-json-input").value;
        mp.editTab = r.value === "json" ? "json" : "form";
        renderMcpStudio();
      };
    });

    if (mp.editTab === "form") {
      root.querySelectorAll(".sms-tpl").forEach((b) => {
        b.onclick = () => {
          const t = MCP_TEMPLATES[Number(b.dataset.tpl)];
          if (!t) return;
          mp.form = { id: t.id, mode: t.mode, url: t.url, command: t.command, args: t.args, env: t.env, enabled: true };
          renderMcpStudio();
        };
      });
      root.querySelectorAll('input[name="mp-f-mode"]').forEach((r) => {
        r.onchange = () => { readMcpFormDom(); renderMcpStudio(); };
      });
      $("mp-ed-save").onclick = saveMcpForm;
      if ($("mp-ed-del")) $("mp-ed-del").onclick = () => void deleteMcpServer(f.id);
      if ($("mp-ed-test")) $("mp-ed-test").onclick = () => { mp.view = "list"; void testMcpServer(f.id); };
    } else {
      const paintJsonPreview = () => {
        const input = $("mp-json-input");
        const prev = $("mp-json-preview");
        const saveBtn = $("mp-json-save");
        mp.jsonText = input.value;
        const { servers, error } = parseMcpImportJson(mp.jsonText, getMcps());
        if (!mp.jsonText.trim()) {
          prev.innerHTML = `<span class="lb">${pick("等待粘贴 JSON…", "Paste JSON above to preview...")}</span>`;
          saveBtn.disabled = true;
          saveBtn.textContent = pick("导入并保存", "Import & save");
          return;
        }
        if (error) {
          prev.innerHTML = `<span class="sms-err-txt">${pick("JSON 格式有误：", "JSON error: ")}${esc(error)}</span>`;
          saveBtn.disabled = true;
          saveBtn.textContent = pick("导入并保存", "Import & save");
          return;
        }
        prev.innerHTML = servers.map((s) => `
          <div class="sms-json-item">
            <strong>${esc(s.id)}</strong>
            <span class="sms-pill ${s.command ? "ok" : "pri"}">${s.command ? "stdio" : "HTTP"}</span>
            <code>${esc(mcpEndpointLabel(s))}</code>
          </div>
        `).join("");
        saveBtn.disabled = mp.saving;
        saveBtn.textContent = `${pick("导入并保存", "Import & save")} (${servers.length})`;
      };
      $("mp-json-input").oninput = paintJsonPreview;
      paintJsonPreview();
      $("mp-json-save").onclick = async () => {
        const { servers, error } = parseMcpImportJson($("mp-json-input").value, getMcps());
        if (error || !servers.length) return toast(error || pick("没有可导入的服务", "No servers to import"), true);
        await saveMcpServers(servers, true);
      };
    }
  }

  function renderMcpStudio() {
    const root = $("mcp-studio-root");
    if (!root) return;
    mp.mounted = true;
    discardChangedProbes();
    if (mp.view === "edit") {
      renderMcpEditor(root);
      return;
    }

    const list = getMcps() || [];
    const loadErr = String(getMcpsError() || "").trim();
    const enabledCnt = list.filter((m) => m.enabled).length;
    const hasServers = list.length > 0;

    root.innerHTML = `
      <div class="sms-toolbar">
        <div class="sms-summary">
          <strong>${pick("MCP 服务", "MCP servers")}</strong>
          ${hasServers ? `<span class="sms-pill pri">${pick(`已启用 ${enabledCnt} / 共 ${list.length}`, `${enabledCnt} / ${list.length} enabled`)}</span>` : ""}
        </div>
        <span class="grow"></span>
        ${hasServers ? `<button type="button" id="mp-btn-add" class="btn small primary">＋ ${pick("添加服务", "Add server")}</button>` : ""}
        ${hasServers ? `<button type="button" id="mp-btn-json" class="btn small">${pick("导入 JSON", "Import JSON")}</button>` : ""}
        <button type="button" id="mp-btn-dir" class="btn small" title="${esc(mp.pathHint)}">${pick("目录", "Folder")}</button>
      </div>
      <div id="mp-cards" class="sms-list"></div>
      <div class="sms-foot-hint">
        ${pick("启用中的服务工具会以 <code>mcp__&lt;id&gt;__&lt;tool&gt;</code> 提供给 Agent。", "Enabled server tools are exposed as <code>mcp__&lt;id&gt;__&lt;tool&gt;</code>.")}
        ${mp.pathHint ? ` ${pick("配置文件：", "Config: ")}<code>${esc(mp.pathHint)}</code>` : ""}
      </div>
    `;

    if ($("mp-btn-add")) $("mp-btn-add").onclick = () => openMcpEditor(null, "form");
    if ($("mp-btn-json")) $("mp-btn-json").onclick = () => openMcpEditor(null, "json");
    $("mp-btn-dir").onclick = async () => {
      try {
        const p = mp.pathHint || await invoke("mcp_path_hint");
        const dir = String(p || "").replace(/[\\/][^\\/]*$/, "");
        if (dir) await invoke("open_folder", { path: dir });
      } catch (e) { toast(String(e), true); }
    };

    const box = $("mp-cards");
    if (loadErr && !hasServers) {
      box.innerHTML = `
        <div class="sms-empty">
          <strong>${pick("读取 MCP 服务失败", "Failed to load MCP servers")}</strong>
          <p>${esc(loadErr)}</p>
          <div class="sms-empty-acts">
            <button type="button" class="btn small primary mp-empty-retry">${pick("重试", "Retry")}</button>
          </div>
        </div>
      `;
      box.querySelector(".mp-empty-retry").onclick = async () => {
        await onMcpsReload();
        await refreshMcpData();
      };
      return;
    }
    if (!hasServers) {
      box.innerHTML = `
        <div class="sms-empty">
          <strong>${pick("还没有配置 MCP 服务", "No MCP servers configured")}</strong>
          <p>${pick("支持远程 Streamable HTTP 和本地 stdio 命令，也可直接粘贴标准 mcpServers JSON 一键导入。", "Supports remote Streamable HTTP and local stdio commands, plus one-click mcpServers JSON import.")}</p>
          <div class="sms-empty-acts">
            <button type="button" class="btn small primary mp-empty-add">＋ ${pick("添加服务", "Add server")}</button>
            <button type="button" class="btn small mp-empty-json">${pick("粘贴 JSON 导入", "Paste JSON")}</button>
          </div>
        </div>
      `;
      box.querySelector(".mp-empty-add").onclick = () => openMcpEditor(null, "form");
      box.querySelector(".mp-empty-json").onclick = () => openMcpEditor(null, "json");
      return;
    }

    for (const m of list) {
      const isLocal = !!(m.command && !m.url);
      const endpoint = mcpEndpointLabel(m);
      const protocol = mcpTransportInfo(m, isEn());
      const probe = mp.probeState.get(m.id);
      const dotCls = !probe ? "idle" : probe.status;
      const card = document.createElement("div");
      card.className = "sms-card mcp-card" + (!m.enabled ? " off" : "");
      card.innerHTML = `
        <div class="sms-card-row">
          <div class="sms-card-main">
            <div class="sms-card-top">
              <span class="mcp-dot ${dotCls}" title="${esc(probe?.summary || pick("未测试", "Not tested"))}"></span>
              <strong class="sms-card-name">${esc(m.id)}</strong>
              <span class="sms-pill ${isLocal ? "ok" : "pri"}">${esc(protocol.label)}</span>
              ${probe?.status === "ok" ? `<span class="sms-meta ok">${probe.tools.length} ${pick("个工具", "tools")}</span>` : ""}
              ${probe?.status === "testing" ? `<span class="sms-meta">${pick("测试中…", "Testing...")}</span>` : ""}
              ${probe?.status === "err" ? `<span class="sms-meta err">${pick("连接失败", "Failed")}</span>` : ""}
            </div>
            <div class="sms-card-desc sms-mono" title="${esc(endpoint)}">${esc(endpoint || "—")}</div>
          </div>
          <div class="sms-card-acts">
            <label class="ts-switch sms-sw" title="${pick(m.enabled ? "已启用" : "已停用", m.enabled ? "Enabled" : "Disabled")}">
              <input type="checkbox" ${m.enabled ? "checked" : ""} />
              <span class="ts-switch-track"></span>
            </label>
            <button type="button" class="btn small act-test" ${probe?.status === "testing" ? "disabled" : ""}>${pick("测试", "Test")}</button>
            <button type="button" class="btn small act-edit">${pick("编辑", "Edit")}</button>
            <button type="button" class="btn small danger act-del">${pick("删除", "Delete")}</button>
          </div>
        </div>
        ${probe && probe.expanded ? `
          <div class="mcp-probe ${probe.status}">
            <div class="mcp-probe-head">
              <span>${esc(probe.summary)}</span>
              <small class="sms-meta">${esc(protocol.detail)}</small>
              <button type="button" class="mcp-probe-close" title="${pick("收起", "Hide")}">×</button>
            </div>
            ${probe.tools?.length ? `
              <div class="mcp-tools-list">
                ${probe.tools.map((t) => `<span class="mcp-tool-chip" title="${esc(t.description || "")}">mcp__${esc(m.id)}__${esc(t.name || "")}</span>`).join("")}
              </div>
            ` : ""}
          </div>
        ` : ""}
      `;
      const sw = card.querySelector(".sms-sw input");
      sw.onchange = async () => {
        try {
          mp.probeState.delete(m.id);
          await invoke("mcp_save", { server: { ...m, enabled: sw.checked } });
          toast(sw.checked ? pick(`已启用 ${m.id}`, `Enabled ${m.id}`) : pick(`已停用 ${m.id}`, `Disabled ${m.id}`));
          await onMcpsReload();
        } catch (e) {
          toast(String(e), true);
          sw.checked = !sw.checked;
        }
      };
      card.querySelector(".act-test").onclick = () => testMcpServer(m.id);
      card.querySelector(".act-edit").onclick = () => openMcpEditor(m, "form");
      card.querySelector(".act-del").onclick = () => void deleteMcpServer(m.id);
      const pc = card.querySelector(".mcp-probe-close");
      if (pc) pc.onclick = () => { probe.expanded = false; renderMcpStudio(); };
      box.appendChild(card);
    }
  }

  return {
    mountSkills() {
      renderSkillsStudio();
      return refreshSkillData();
    },
    mountMcp() {
      renderMcpStudio();
      return refreshMcpData();
    },
    refreshAll() {
      if (sk.mounted) renderSkillsStudio();
      if (mp.mounted) renderMcpStudio();
    },
    onSkillsUpdated() {
      if (sk.mounted && !sk.editingSkill && !sk.editingSlash) renderSkillsStudio();
    },
    onMcpsUpdated() {
      discardChangedProbes();
      if (mp.mounted && mp.view === "list") renderMcpStudio();
    },
  };
}
