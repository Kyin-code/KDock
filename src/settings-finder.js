import { settingsIndex, extraSettings } from "./settings-index.js";
import { splitQuery, score, markText, logMatches, conversationRows, reveal, jumpContent } from "./search-content.js";

const $ = id => document.getElementById(id);
const find = selector => document.querySelector("#settings-modal " + selector);
const visible = node => !!node?.getClientRects().length;

async function jumpSetting(api, row) {
  const { section, selector, item } = row;
  const samePage = visible(find('[data-setpane="' + section + '"]'));
  if (!samePage) await api.openSettings(section);
  if ($("settings-modal").hidden || !visible(find('[data-setpane="' + section + '"]'))) return true;
  if (!selector) {
    find(".settings-panes").scrollTop = 0;
    find(".modaltab.active").focus({preventScroll:true});
    return true;
  }
  if (row.topic) { api.openHelp(row.topic); return true; }
  if (section === "model") {
    if (selector.startsWith("#ag-p-")) {
      if (!visible($("ag-prov-step-form")) || row.provider) {
        const providers = api.sources().providers;
        api.editProvider(row.provider || providers.find(p => p.id === $("ag-provider").value) || providers[0]);
      }
      if (!visible($("ag-prov-step-form"))) {
        api.toast(api.english() ? "Choose a provider to configure this field." : "选择供应商后即可设置此项");
        return reveal($("ag-prov-step-pick"));
      }
    } else if (selector.startsWith("#ag-preset-grid") || selector === "#ag-open-catalog") {
      if (!visible($("ag-prov-step-pick"))) find('[data-provtab="new"]').click();
    } else if (!visible(find(selector))) find('[data-provtab="use"]').click();
  }
  if (section === "skills") {
    const tab = selector.startsWith("#sl-") ? "slash" : selector.startsWith("#sk-guid") ? "guidance" : "skills";
    const button = find('[data-sktab="' + tab + '"]');
    if (!button?.classList.contains("active")) button?.click();
    if (selector.startsWith("#sk-ed-") && !$("sk-ed-name")) find("#sk-btn-new, #sk-cards .empty-new")?.click();
    if (selector.startsWith("#sl-ed-") && !$("sl-ed-name")) $("sl-btn-new")?.click();
  }
  if (section === "mcp" && (selector.startsWith("#mp-f-") || selector === "#mp-json-input")) {
    const json = selector === "#mp-json-input";
    if (!$("mp-ed-back")) find(json ? "#mp-btn-json, .mp-empty-json" : "#mp-btn-add, .mp-empty-add")?.click();
    const mode = find('[name="mp-ed-tab"][value="' + (json ? "json" : "form") + '"]');
    if (mode && !mode.checked) mode.click();
    if (["#mp-f-cmd","#mp-f-args","#mp-f-url"].includes(selector)) {
      const transport = find('[name="mp-f-mode"][value="' + (selector === "#mp-f-url" ? "remote" : "local") + '"]');
      if (transport && !transport.checked) transport.click();
    }
  }
  if (item && selector === "#sk-cards") find('.sms-filter[data-sf="all"]:not(.active)')?.click();
  const filter = section === "shortcuts" ? find(".sc-search") : section === "tools" ? $("set-tool-filter") : section === "skills" ? $("sk-search") : null;
  if (filter?.value && (item || section === "shortcuts")) {
    filter.value = "";
    filter.dispatchEvent(new Event("input", {bubbles:true}));
  }
  await new Promise(resolve => requestAnimationFrame(resolve));
  let node = find(selector);
  if (item) {
    const names = section === "tools" ? "#set-tool-list .nm" : selector + " .sms-card-name";
    node = [...document.querySelectorAll(names)].find(n => n.textContent === item)?.closest(".row,.sms-card");
  }
  if (await reveal(node)) return true;
  // A conditional control may require a different scene, a folder, etc.
  // Do not toggle a preference or trigger an import just to reveal a result.
  const fallback = selector.startsWith("#ts-bg") ? "#ts-bg-src-seg" :
    selector.startsWith("#ts-scene") ? "#ts-scenes" :
    selector.startsWith("#ui-font") ? "#ui-font" :
    selector === "#sk-btn-import" ? "#sk-cards .empty-imp" : "";
  if (fallback) await reveal(find(fallback));
  return false;
}

function makeFinder(api, tabs, global) {
  const input = $(global ? "global-search" : "settings-search");
  const list = $(global ? "global-results" : "settings-results");
  const panel = global ? $("search-modal") : input.parentElement;
  const scopes = document.createElement("div");
  scopes.className = "search-scopes";
  list.before(scopes);
  input.maxLength = 240;
  const pick = (zh,en) => api.english() ? en : zh;
  const kinds = {all:["全部","All"], settings:["设置","Settings"], logs:["日志","Logs"], agent:["对话","Chats"]};
  const name = kind => pick(...kinds[kind]);
  let active = false, scope = "all", current = -1, generation = 0, timer, terms = [];
  let settings, extras, groups, rows, more, offset, pending, warning, limit;
  const close = () => {
    active = false;
    generation++;
    clearTimeout(timer);
    input.setAttribute("aria-expanded","false");
    input.removeAttribute("aria-activedescendant");
    input.value = "";
    if (global) panel.hidden = true;
    else list.hidden = true;
    scopes.hidden = true;
    list.replaceChildren();
    rows = groups = settings = extras = null;
  };
  const highlight = index => {
    const prev = list.children[current];
    prev?.setAttribute("aria-selected","false");
    current = index;
    const option = list.children[index];
    if (!option || index < 0) { input.removeAttribute("aria-activedescendant"); return; }
    option.setAttribute("aria-selected","true");
    input.setAttribute("aria-activedescendant",option.id);
    option.scrollIntoView({block:"nearest"});
  };
  const rank = entries => entries.map(row => [row,score(row,terms)]).filter(([,s])=>s>=0)
    .sort((a,b)=>b[1]-a[1]).map(([row])=>row);
  function paint(keep = false) {
    const prior = keep && rows?.[current];
    const scroll = keep ? list.scrollTop : 0;
    list.replaceChildren();
    scopes.hidden = !terms.length;
    for (const btn of scopes.children) {
      const kind = btn.dataset.scope;
      const count = groups[kind]?.length;
      btn.textContent = name(kind) + (count ? "  " + count + (kind === "agent" && more ? "+" : "") : "");
      btn.setAttribute("aria-pressed",String(scope === btn.dataset.scope));
    }
    rows = [];
    for (const [kind, group] of Object.entries(groups)) {
      if (scope !== "all" && scope !== kind) continue;
      const size = scope === "all" && terms.length && (groups.logs.length || groups.agent.length) ? (kind === "settings" ? 3 : 2) : limit[kind];
      rows.push(...group.slice(0,size));
      if (group.length > size || (kind === "agent" && more)) {
        rows.push({kind,more:true,label:pick("更多","More") + " · " + name(kind)});
      }
    }
    rows.forEach((row,i) => {
      const option = document.createElement("div");
      option.id = (global ? "global-result-" : "settings-result-") + (row.category ? row.section : i);
      option.setAttribute("role","option");
      option.dataset.kind = row.kind;
      if (!terms.length) {
        const tab = tabs.get(row.section);
        const detail = document.createElement("small");
        detail.textContent = row.detail;
        option.append(tab.querySelector("svg").cloneNode(true),row.label,detail);
      } else {
        const category = document.createElement("span");
        category.className = "search-kind";
        category.textContent = name(row.kind);
        const copy = document.createElement("span");
        copy.className = "search-copy";
        const label = document.createElement("b");
        markText(label,row.label,terms);
        copy.append(label);
        if (!row.more) {
          const source = document.createElement("small");
          const path = row.kind === "settings" ? [tabs.get(row.section).querySelector("b").textContent,
            row.category ? row.detail : row.hint].filter(Boolean).join(" › ") : row.source;
          markText(source,path,terms);
          copy.append(source);
          option.title = row.label + "\n" + path;
        }
        option.append(category,copy);
      }
      list.append(option);
    });
    if (!rows.length || warning || pending) {
      const status = document.createElement("div");
      status.className = "search-note";
      status.setAttribute("role","status");
      status.textContent = warning || (pending ? pick("正在搜索…","Searching…") : api.en("未找到匹配结果"));
      list.append(status);
    }
    const selected = prior && !prior.more ? rows.indexOf(prior) : -1;
    current = -1;
    highlight(rows.length ? Math.max(0,selected) : -1);
    list.scrollTop = scroll;
  }

  async function history(seq) {
    try {
      const page = await api.invoke("agent_search_messages",{terms,offset}) || {rows:[]};
      if (seq !== generation) return;
      groups.agent.push(...conversationRows(api,terms,page,offset === 0));
      more = page.more;
      offset += page.rows.length;
      if (page.skipped) warning = pick("部分会话无法读取","Some conversations could not be read");
    } catch {
      if (seq === generation) warning = pick("无法读取会话历史","Could not read chat history");
    }
  }
  function render() {
    if (!active) return;
    clearTimeout(timer);
    const seq = ++generation;
    terms = splitQuery(input.value);
    groups = {settings:[], logs:[], agent:[]};
    offset = 0; more = false; pending = false; warning = "";
    limit = { settings:scope === "all" ? 12 : 60, logs:scope === "all" ? 8 : 60, agent:scope === "all" ? 10 : 60 };
    if (!terms.length) {
      scope = "all";
      groups.settings = settings.filter(r=>r.category);
      paint();
      return;
    }
    if (terms.length > 32) { warning = pick("最多输入 32 个关键词","Use up to 32 terms"); paint(); return; }
    if (scope === "settings" || scope === "all") groups.settings = rank(settings);
    pending = true;
    paint();
    timer = setTimeout(async () => {
      if (seq !== generation) return;
      const jobs = [];
      if (scope === "all" || scope === "agent") jobs.push(history(seq));
      if (scope === "all" || scope === "settings") {
        extras ??= extraSettings(api);
        jobs.push(extras.then(entries => {
          if (seq === generation) groups.settings = rank(settings.concat(entries));
        }));
      }
      if (scope === "all" || scope === "logs") groups.logs = logMatches(api,terms);
      paint(true);
      await Promise.allSettled(jobs);
      if (seq !== generation) return;
      pending = false;
      paint(true);
    }, 140);
  }
  function begin() {
    if (active) return;
    active = true;
    scope = "all";
    settings = settingsIndex(api,tabs);
    list.hidden = false;
    input.setAttribute("aria-expanded","true");
    render();
  }
  async function choose(index) {
    const row = rows?.[index];
    if (!row) return;
    if (row.more) {
      if (scope === "all") { scope = row.kind; render(); return; }
      if (row.kind === "agent" && more && !pending) {
        const seq = generation;
        pending = true;
        await history(seq);
        if (seq !== generation) return;
        pending = false;
      }
      limit[row.kind] += 60;
      paint(true);
      highlight(Math.min(index,rows.length-1));
      return;
    }
    const selectedTerms = terms;
    close();
    if (!global) input.blur();
    try {
      if (row.kind !== "settings" && !global) api.closeSettings();
      const ok = row.kind === "settings" ? await jumpSetting(api,row) : await jumpContent(api,row,selectedTerms);
      if (!ok) api.toast(row.kind === "settings"
        ? pick("此项需先启用相应功能或选择配置","Enable this feature or select a configuration first")
        : pick("原文已变化或被当前显示模式隐藏","Content changed or is hidden by the display mode"));
    } catch (error) { api.toast(String(error)); }
  }

  for (const kind of Object.keys(kinds)) {
    const btn = document.createElement("button");
    btn.type = "button"; btn.dataset.scope = kind;
    btn.onclick = () => { scope = kind; render(); input.focus(); };
    scopes.append(btn);
  }
  scopes.hidden = true;
  for (const el of [scopes,list]) el.addEventListener("mousedown",e=>e.preventDefault());
  list.addEventListener("click",e=>{
    const option = e.target.closest('[role="option"]');
    if (option) void choose([...list.children].indexOf(option));
  });
  input.addEventListener("focus",begin);
  input.addEventListener("input",render);
  if (!global) input.addEventListener("blur",()=>{if (active) close();});
  input.addEventListener("keydown",event=>{
    if (event.isComposing || !active) return;
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); close();
      if (!global) find(".modaltab.active").focus({preventScroll:true});
    } else if (event.key === "Enter") {
      event.preventDefault(); void choose(current);
    } else if (["ArrowUp","ArrowDown"].includes(event.key) && rows.length) {
      event.preventDefault();
      highlight((current + rows.length + (event.key === "ArrowUp" ? -1 : 1)) % rows.length);
    }
  });
  if (global) {
    $("search-close").onclick = close;
    panel.addEventListener("click",e=>{ if (e.target === panel) close(); });
  }
  input.disabled = false;
  return (query = "") => {
    input.value = query.slice(0, input.maxLength);
    panel.hidden = false;
    begin();
    input.focus();
    input.select();
  };
}

export function bindFinder(api) {
  const tabs = new Map([...document.querySelectorAll("#settings-modal .modaltab")].map(tab=>[tab.dataset.set,tab]));
  makeFinder(api,tabs,false);
  return { open:makeFinder(api,tabs,true) };
}
