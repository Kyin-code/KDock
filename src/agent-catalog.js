// ── Agent 供应商预设与 models.dev 精简目录（按需懒加载，不占首屏预算） ──────────
export const AG_PRESETS = [
  { id: "deepseek", name: "DeepSeek（OpenAI 兼容）", endpoint: "https://api.deepseek.com", model: "deepseek-flash", ctx: 128000,
    note: "DeepSeek 官方 OpenAI 兼容口（地址填 https://api.deepseek.com，会自动接 /v1/chat/completions）。可用模型：deepseek-flash / deepseek-v4-pro / deepseek-chat / deepseek-reasoner。" },
  { id: "deepseek-anthropic", name: "DeepSeek（Anthropic 格式）", endpoint: "https://api.deepseek.com/anthropic", model: "deepseek-flash", ctx: 128000, kind: "anthropic",
    note: "DeepSeek 的 Anthropic 兼容口：走 /v1/messages + x-api-key 那套。给只认 Anthropic 协议的工具用；本工具两种协议都支持。" },
  { id: "openai", name: "OpenAI", endpoint: "https://api.openai.com/v1", model: "gpt-4o-mini", ctx: 128000,
    note: "官方 API（国内直连不通，要代理）。" },
  { id: "openrouter", name: "OpenRouter", endpoint: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-chat", ctx: 128000,
    note: "一个 Key 调很多家模型，模型名带厂商前缀。" },
  { id: "moonshot", name: "Moonshot (Kimi)", endpoint: "https://api.moonshot.cn/v1", model: "moonshot-v1-32k", ctx: 128000,
    note: "月之暗面，OpenAI 兼容。" },
  { id: "zhipu", name: "智谱 GLM", endpoint: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-plus", ctx: 128000,
    note: "智谱 AI。注意地址是 /api/paas/v4，不是 /v1。" },
  { id: "dashscope", name: "阿里通义 DashScope", endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", ctx: 131072,
    note: "必须用 compatible-mode 这个地址才是 OpenAI 兼容。" },
  { id: "siliconflow", name: "硅基流动", endpoint: "https://api.siliconflow.cn/v1", model: "deepseek-ai/DeepSeek-V3", ctx: 65536,
    note: "国内聚合，便宜；模型名要带厂商前缀。" },
  { id: "volc", name: "火山方舟（豆包）", endpoint: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-pro-32k", ctx: 32000,
    note: "模型名要填你自己的接入点 ID（ep-xxxxxxxx）。" },
  { id: "groq", name: "Groq", endpoint: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile", ctx: 128000,
    note: "很快的推理服务，国内要代理。" },
  { id: "xai", name: "xAI Grok", endpoint: "https://api.x.ai/v1", model: "grok-2-latest", ctx: 131072,
    note: "国内要代理。" },
  { id: "xiaomi-mimo-pro", name: "小米 MiMo V2.6 Pro（Token Plan）",
    endpoint: "https://token-plan-cn.xiaomimimo.com/v1", model: "mimo-v2.6-pro", ctx: 1048576,
    note: "小米 MiMo Token Plan 国内入口，OpenAI 兼容；1M 上下文、支持工具调用。" },
  { id: "xiaomi-mimo-flash", name: "小米 MiMo V2.6 Flash（Token Plan）",
    endpoint: "https://token-plan-cn.xiaomimimo.com/v1", model: "mimo-v2.6-flash", ctx: 1048576,
    note: "小米 MiMo Token Plan 国内入口，OpenAI 兼容；1M 上下文、支持工具调用。" },
  { id: "ollama", name: "Ollama（本机）", endpoint: "http://127.0.0.1:11434/v1", model: "qwen2.5:14b", ctx: 32768,
    note: "本机跑模型：先 `ollama serve`；API Key 随便填一个（例如 ollama），本机不校验。" },
  { id: "lmstudio", name: "LM Studio（本机）", endpoint: "http://127.0.0.1:1234/v1", model: "local-model", ctx: 32768,
    note: "本机 LM Studio 的 OpenAI 兼容口；Key 随便填。" },
  { id: "gateway", name: "自定义 / 自建网关", endpoint: "", model: "", ctx: 128000,
    note: "OneAPI / NewAPI / vLLM / 企业内网网关：填它的 base_url（看到 /v1 为止）。Claude、Gemini 官方不是这个格式，也得走这类网关。" },
];

const MD_URL = "https://models.dev/api.json";
const MD_CACHE_KEY = "kdock_modelsdev_catalog_v3";
const MD_TTL = 24 * 60 * 60 * 1000;
const MD_POPULAR = [
  "deepseek", "anthropic", "openai", "moonshotai", "moonshotai-cn",
  "zhipuai", "zai", "alibaba", "alibaba-cn", "minimax", "minimax-cn",
  "xai", "groq", "xiaomi", "xiaomi-token-plan-cn", "openrouter", "siliconflow", "siliconflow-cn",
  "volcengine", "mistral", "cerebras", "ollama-cloud", "lmstudio", "github-copilot",
];
const MD_ALIASES = {
  deepseek: ["深度求索", "深度"],
  anthropic: ["克劳德", "claude"],
  openai: ["开放智能", "gpt"],
  google: ["谷歌", "gemini", "双子座"],
  moonshotai: ["月之暗面", "月暗", "kimi"],
  "moonshotai-cn": ["月之暗面", "月暗", "kimi"],
  zhipuai: ["智谱", "glm"],
  zai: ["智谱", "glm"],
  alibaba: ["阿里", "通义", "千问", "qwen"],
  "alibaba-cn": ["阿里", "通义", "千问", "qwen"],
  minimax: ["稀宇", "海螺"],
  "minimax-cn": ["稀宇", "海螺"],
  xai: ["马斯克", "grok"],
  xiaomi: ["小米", "米", "mimo"],
  "xiaomi-token-plan-cn": ["小米", "米", "mimo", "token plan"],
  volcengine: ["火山", "豆包", "方舟"],
  siliconflow: ["硅基流动"],
  "siliconflow-cn": ["硅基流动"],
};
const MD_DEFAULT_API = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  xai: "https://api.x.ai/v1",
  groq: "https://api.groq.com/openai/v1",
  mistral: "https://api.mistral.ai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
};
const MD_OPENAI_IDS = new Set([
  ...MD_POPULAR, "deepinfra", "togetherai", "fireworks-ai", "perplexity",
  "openrouter", "requesty", "novita-ai", "hyperbolic", "nebius", "sambanova",
]);

export function createAgentCatalog({ en, toast, invoke, getCfg, pickPreset, recommendedEfforts, loadConfig, provTab }) {
  const $ = (id) => document.getElementById(id);
  let mdCatalog = null;
  let mdLoading = false;
  let mdError = "";
  let mdProviderId = "";
  let mdModelKey = "";
  let mdQuery = "";
  let mdShowAll = false;

  function ensurePresets() {
    const grid = $("ag-preset-grid");
    const langTag = document.documentElement.dataset.lang || "";
    if (!grid || (grid.dataset.ready === "1" && grid.dataset.lang === langTag)) return;
    grid.dataset.ready = "1";
    grid.dataset.lang = langTag;
    grid.innerHTML = "";
    for (const p of AG_PRESETS) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "presetcard";
      card.dataset.preset = p.id;
      const mark = document.createElement("span");
      mark.className = "presetmark";
      mark.textContent = (p.name.match(/[A-Za-z\u4e00-\u9fff]/) || ["M"])[0].toUpperCase();
      const copy = document.createElement("span");
      copy.className = "presetcopy";
      const name = document.createElement("strong");
      name.textContent = en(p.name);
      const detail = document.createElement("small");
      let host = p.endpoint;
      try { host = p.endpoint ? new URL(p.endpoint).host : en("自定义地址"); } catch (_) {}
      detail.textContent = `${host || en("自定义地址")} · ${p.model || en("模型稍后填写")}`;
      copy.append(name, detail);
      const kind = document.createElement("span");
      kind.className = "presetkind";
      kind.textContent = p.kind === "anthropic" ? "Anthropic" : (p.endpoint ? "OpenAI" : en("自定义"));
      card.append(mark, copy, kind);
      card.onclick = () => pickPreset(p);
      grid.appendChild(card);
    }
  }

  function mdKind(p) {
    const npm = String(p.npm || "").toLowerCase();
    if (npm.includes("anthropic")) return "anthropic";
    if (npm.includes("openai") || MD_OPENAI_IDS.has(String(p.id))) return "openai";
    return "";
  }

  function mdCached() {
    try {
      const c = JSON.parse(localStorage.getItem(MD_CACHE_KEY) || "null");
      return c && Array.isArray(c.providers) && c.providers.length ? c : null;
    } catch (_) { return null; }
  }

  function mdCompact(raw) {
    const providers = [];
    for (const p of Object.values(raw || {})) {
      const kind = mdKind(p);
      const api = p && (p.api || MD_DEFAULT_API[p.id]);
      if (!kind || !api) continue;
      const models = [];
      for (const m of Object.values(p.models || {})) {
        if (!m || !m.id || !m.tool_call) continue;
        if (!(m.modalities && Array.isArray(m.modalities.output) && m.modalities.output.includes("text"))) continue;
        const ctx = Number(m.limit && m.limit.context) || 0;
        const out = Number(m.limit && m.limit.output) || 0;
        if (!ctx) continue;
        const c = m.cost || {};
        models.push({
          id: String(m.id),
          name: String(m.name || m.id),
          ctx,
          out,
          input: Number(c.input) || 0,
          output: Number(c.output) || 0,
          cache: Number(c.cache_read) || 0,
          reasoning: !!m.reasoning,
          vision: !!m.modalities?.input?.includes("image"),
          status: m.status || "",
          release: m.release_date || "",
        });
      }
      if (!models.length) continue;
      models.sort((a, b) =>
        (a.status === "deprecated" ? 1 : 0) - (b.status === "deprecated" ? 1 : 0) ||
        String(b.release).localeCompare(String(a.release)) || a.name.localeCompare(b.name));
      providers.push({
        id: String(p.id), name: String(p.name || p.id), api: String(api || ""),
        doc: String(p.doc || ""), npm: String(p.npm || ""), kind, models,
      });
    }
    const rank = (id) => { const i = MD_POPULAR.indexOf(id); return i < 0 ? 999 : i; };
    providers.sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
    return providers;
  }

  const mdTrim0 = (s) => String(s).includes(".") ? String(s).replace(/0+$/, "").replace(/\.$/, "") : String(s);
  const mdK = (n) => n >= 1e6 ? mdTrim0((n / 1e6).toFixed(n % 1e6 ? 1 : 0)) + "M"
    : n >= 1000 ? mdTrim0((n / 1000).toFixed(n % 1000 ? 1 : 0)) + "K" : String(n || 0);
  const mdMoney = (n) => n > 0 ? "$" + mdTrim0(Number(n).toFixed(n < 1 ? 4 : 2)) : "—";

  function mdCurrent() {
    return (mdCatalog && mdCatalog.providers || []).find((p) => p.id === mdProviderId) || null;
  }
  function mdCurrentModel() {
    const p = mdCurrent();
    return p ? p.models.find((m) => m.id === mdModelKey) || null : null;
  }
  function mdEmpty(text) {
    const d = document.createElement("div"); d.className = "mdempty"; d.textContent = text; return d;
  }

  function renderPick(reset) {
    const box = $("md-pick");
    if (!box) return;
    const p = mdCurrent(), m = mdCurrentModel();
    box.hidden = !(p && m);
    if (!p || !m) return;
    if ($("md-pick-title")) $("md-pick-title").textContent = `${p.name} · ${m.name}`;
    if ($("md-pick-badges")) {
      const tags = [p.kind === "anthropic" ? "Anthropic" : "OpenAI", `${mdK(m.ctx)} ctx`, `${mdK(m.out)} out`];
      if (m.reasoning) tags.push(en("推理"));
      $("md-pick-badges").textContent = tags.join(" · ");
    }
    if ($("md-pick-meta")) {
      $("md-pick-meta").textContent = `${m.id} · ${en("输入")} ${mdMoney(m.input)} / ${en("缓存命中")} ${mdMoney(m.cache)} / ${en("输出")} ${mdMoney(m.output)} · ${en("每百万 token，美元")}`;
    }
    if (reset) {
      if ($("md-endpoint")) $("md-endpoint").value = p.api;
      const id = ("md-" + p.id + "-" + m.id).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 72);
      if ($("md-id")) $("md-id").value = id;
      if ($("md-key")) $("md-key").value = "";
    }
    const agCfg = getCfg();
    const id = ($("md-id") && $("md-id").value || "").trim();
    const exists = !!(agCfg && (agCfg.providers || []).some((x) => x.id === id));
    const hasSecret = !!(agCfg && (agCfg.secrets || []).includes(id));
    if ($("md-key")) $("md-key").placeholder = exists && hasSecret ? en("已保存，留空即可") : en("粘贴 Key");
    if ($("md-pick-state")) $("md-pick-state").textContent = exists ? en("已有同名配置，保存会更新它") : "";
  }

  function render() {
    const pbox = $("md-providers");
    const mbox = $("md-models");
    if (!pbox || !mbox) return;
    const q = mdQuery.trim().toLowerCase();
    const all = (mdCatalog && mdCatalog.providers) || [];
    let ps = all.filter((p) => !q ||
      `${p.name} ${p.id} ${(MD_ALIASES[p.id] || []).join(" ")}`.toLowerCase().includes(q) ||
      p.models.some((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)));
    if (!q && !mdShowAll) ps = ps.filter((p) => MD_POPULAR.includes(p.id));
    if (mdProviderId && !ps.some((p) => p.id === mdProviderId)) mdProviderId = "";
    if (!mdProviderId && ps.length) mdProviderId = ps[0].id;
    if (mdProviderId && !ps.some((p) => p.id === mdProviderId)) mdProviderId = ps.length ? ps[0].id : "";
    pbox.textContent = "";
    for (const p of ps) {
      const b = document.createElement("button");
      b.className = "mdprovider" + (p.id === mdProviderId ? " active" : "");
      const n = document.createElement("span"); n.className = "n"; n.textContent = p.name;
      const c = document.createElement("span"); c.className = "c";
      c.textContent = `${p.models.length} ${en("个模型")}`;
      b.append(n, c);
      b.onclick = () => { mdProviderId = p.id; mdModelKey = ""; render(); };
      pbox.appendChild(b);
    }
    if (!q && !mdShowAll && all.length > ps.length) {
      const more = document.createElement("button");
      more.className = "mdprovider mdmore";
      more.textContent = `${en("显示全部")} ${all.length} ${en("家供应商")}`;
      more.onclick = () => { mdShowAll = true; render(); };
      pbox.appendChild(more);
    } else if (!q && mdShowAll) {
      const less = document.createElement("button");
      less.className = "mdprovider mdmore";
      less.textContent = en("只看常用");
      less.onclick = () => { mdShowAll = false; render(); };
      pbox.appendChild(less);
    }
    if (!ps.length) pbox.appendChild(mdEmpty(en("没有匹配的供应商")));

    const p = mdCurrent();
    mbox.textContent = "";
    if (!p) {
      mbox.appendChild(mdEmpty(mdCatalog ? en("没有匹配的模型") : en("目录还没加载")));
    } else {
      const models = p.models.filter((m) => !q || m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q));
      const MAX = 400;
      for (const m of models.slice(0, MAX)) {
        const b = document.createElement("button");
        b.className = "mdmodel";
        const n = document.createElement("span"); n.className = "mn"; n.textContent = m.name;
        const meta = document.createElement("span"); meta.className = "mm";
        meta.textContent = `${mdK(m.ctx)} ctx · ${mdMoney(m.input)}/${mdMoney(m.output)}`;
        const id = document.createElement("span"); id.className = "mi"; id.textContent = m.id;
        const tags = document.createElement("span"); tags.className = "mm";
        tags.textContent = `${m.reasoning ? en("推理") + " · " : ""}${m.status === "deprecated" ? en("旧版") : en("工具")}`;
        b.append(n, meta, id, tags);
        b.onclick = () => {
          mdModelKey = m.id;
          renderPick(true);
          render();
        };
        mbox.appendChild(b);
      }
      if (models.length > MAX) mbox.appendChild(mdEmpty(`${en("还有")} ${models.length - MAX} ${en("个，继续搜索缩小范围")}`));
      if (!models.length) mbox.appendChild(mdEmpty(en("这个供应商下没有匹配模型")));
    }
    if ($("md-state")) {
      $("md-state").textContent = mdError
        || (mdCatalog
          ? `${all.length} ${en("家供应商")} · ${all.reduce((n, x) => n + x.models.length, 0)} ${en("个模型")}`
          : en("尚未加载"));
    }
    renderPick(false);
  }

  async function ensure(force) {
    if (mdLoading) return;
    mdError = "";
    const cached = mdCached();
    if (!force && mdCatalog) { render(); return; }
    if (!force && cached && Date.now() - Number(cached.at || 0) < MD_TTL) {
      mdCatalog = cached;
      render();
      return;
    }
    mdLoading = true;
    if (mdCatalog) render();
    if ($("md-state")) $("md-state").textContent = en("读取 models.dev…");
    try {
      const r = await fetch(MD_URL, { cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const raw = await r.json();
      const providers = mdCompact(raw);
      if (!providers.length) throw new Error(en("目录里没有可用模型"));
      mdCatalog = { at: Date.now(), providers };
      try { localStorage.setItem(MD_CACHE_KEY, JSON.stringify(mdCatalog)); }
      catch (_) {
        const hot = providers.filter((p) => MD_POPULAR.includes(p.id));
        try { localStorage.setItem(MD_CACHE_KEY, JSON.stringify({ at: Date.now(), providers: hot })); } catch (_) {}
      }
    } catch (e) {
      if (cached) mdCatalog = cached;
      mdError = en("目录读取失败：") + String(e && e.message ? e.message : e);
    } finally {
      mdLoading = false;
      render();
    }
  }

  async function addModel() {
    const p = mdCurrent(), m = mdCurrentModel();
    if (!p || !m) return;
    const id = ($("md-id") && $("md-id").value || "").trim();
    const endpoint = ($("md-endpoint") && $("md-endpoint").value || "").trim();
    if (!id) return toast(en("ID 不能空"));
    if (!endpoint) return toast(en("地址不能空"));
    const provider = {
      id,
      name: `${p.name} · ${m.name}`,
      kind: p.kind,
      endpoint,
      model: m.id,
      api_key_ref: id,
      temperature: 0.2,
      reasoning_efforts: recommendedEfforts(m.id, m.reasoning),
      reasoning_effort: m.reasoning ? "medium" : "",
      context_window: m.ctx,
      max_output_tokens: Math.max(1024, Math.min(m.out || 32768, 65536)),
      max_messages: 40,
      supports_tools: true,
      supports_stream: true,
      supports_vision: m.vision===true,
      pricing: {
        currency: "USD", peak_enabled: false,
        peak_hit: m.cache, peak_miss: m.input, peak_out: m.output,
        offpeak_hit: m.cache, offpeak_miss: m.input, offpeak_out: m.output,
      },
    };
    try {
      await invoke("agent_provider_save", { provider, makeActive: true });
      const key = ($("md-key") && $("md-key").value || "").trim();
      if (key) await invoke("agent_secret_set", { name: id, value: key });
      toast(en("已添加：") + m.name);
      await loadConfig();
      provTab("use");
    } catch (e) { toast(String(e)); }
  }

  return {
    ensurePresets,
    ensure,
    render,
    renderPick,
    addModel,
    setQuery(value) { mdQuery = String(value || ""); render(); },
  };
}
