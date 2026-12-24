import { detectModifiedSettings, settingsIndex, extraSettings } from "./settings-index.js";
import { bindSearchView } from "./search-view.js";
import { historyQuery, searchOptions, matchCatalog } from "./search-modes.js";
import { splitQuery, score, logMatches, agentTargets, conversationTitles, conversationRows, reveal, jumpContent } from "./search-content.js";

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

function makeFinder(api, tabs, publish, leave, { modifiedOnlyRef } = {}) {
  let query = "", nextId = 0;
  let options = searchOptions(), invalid = false, cancelMatch;
  const filtered = () => Object.values(options).some(Boolean);
  // Keep log nodes, history pointers, provider details and navigation in main.
  const ids = new WeakMap();
  function idFor(row) {
    if (!ids.has(row)) ids.set(row, ++nextId);
    return ids.get(row);
  }
  const pick = (zh,en) => api.english() ? en : zh;
  const kinds = {all:["全部","All"], settings:["设置","Settings"], logs:["日志","Logs"], agent:["Agent","Agent"]};
  const name = kind => pick(...kinds[kind]);
  let active = false, scope = "all", generation = 0, timer, terms = [];
  let settings, extras, groups, rows, more, offset, pending, warning, limit;
  const close = () => {
    active = false;
    generation++;
    cancelMatch?.();
    clearTimeout(timer);
    rows = groups = settings = extras = null;
    query = "";
    if (modifiedOnlyRef) modifiedOnlyRef.set(false);
    publish(null);
  };
  const rank = entries => entries.map(row => [row,score(row,terms)]).filter(([,s])=>s>=0)
    .sort((a,b)=>b[1]-a[1]).map(([row])=>row);
  function paint(keep = false, select) {
    const isModifiedOnly = Boolean(modifiedOnlyRef?.get());
    const filters = isModifiedOnly ? [] : Object.keys(kinds).map(kind => {
      const count = groups[kind]?.length;
      return {kind, label:name(kind) + (count ? "  " + count + (kind === "agent" && more ? "+" : "") : "")};
    });
    rows = [];
    for (const [kind, group] of Object.entries(groups)) {
      if (scope !== "all" && scope !== kind) continue;
      const size = scope === "all" && terms.length && groups.agent.length && kind !== "agent" ? 4 : limit[kind];
      rows.push(...group.slice(0,size));
      if (group.length > size || (kind === "agent" && more)) {
        rows.push({kind,more:true,label:pick("查看更多","Show more") + " · " + name(kind) + " (" + group.length + (kind === "agent" && more ? "+" : "") + ")"});
      }
    }
    const emptyMsg = isModifiedOnly
      ? pick("当前没有已修改的设置项", "No modified settings")
      : api.en("未找到匹配结果");
    const status = warning || (pending ? pick("正在搜索…","Searching…") : (!rows.length ? emptyMsg : ""));
    const results = rows.map(row => {
      const {label, kind, more} = row;
      const tab = tabs.get(row.section);
      const id = idFor(row);
      if (!terms.length && !isModifiedOnly) return {id, label, kind, section:row.section, path:row.detail,
        icon:tab.querySelector("use").getAttribute("href")};
      const path = pathFor(row);
      return {id, label, kind, more, ranges:row.ranges, sourceRanges:row.sourceRanges, section:row.category ? row.section : undefined, category:row.project ? pick("工作区","Project") : kind === "agent" ? pick("对话","Chat") : name(kind), path};
    });
    publish({error:invalid, count:invalid ? warning : "", terms: isModifiedOnly && !terms.length ? [" "] : terms, filters, scope, rows:results, keep, select, status});
  }

  function pathFor(row) {
    const tab = tabs.get(row.section);
    return row.more ? "" : row.kind === "settings"
      ? [tab.querySelector("b").textContent, row.category ? row.detail : row.hint].filter(Boolean).join(" › ")
      : row.source || "";
  }

  // Reuse page find's interruptible regex engine. Only plain strings cross this boundary.
  async function filterCatalog(candidates, seq) {
    const entries = candidates.map(row => ({
      text:String(row.text || row.label || ""), label:String(row.label || ""),
      summary:row.summary || "", source:pathFor(row),
    }));
    const request = {entries,terms,options};
    const data = !options.regex ? matchCatalog(request) : await new Promise(resolve => {
      const task = new Worker(new URL("./page-find.worker.js",import.meta.url),{type:"module"});
      const finish = value => {
        clearTimeout(timeout);
        task.terminate();
        cancelMatch = null;
        resolve(value);
      };
      const timeout = setTimeout(()=>finish({error:"timeout"}),1800);
      cancelMatch = () => finish(null);
      task.onerror = () => finish({error:"failed"});
      task.onmessage = event => finish(event.data);
      task.postMessage(request);
    });
    if (seq !== generation || !data) return [];
    if (data.error) throw Error(data.error);
    return data.results.map(({i,...match}) => ({...candidates[i],...match}));
  }

  async function advanced(seq) {
    try {
      const candidates = [];
      if (scope === "all" || scope === "settings") {
        extras ??= extraSettings(api);
        const extra = await extras.catch(()=>[]);
        if (seq !== generation) return;
        for (const row of settings.concat(extra)) candidates.push(row);
      }
      if (scope === "all" || scope === "agent") {
        for (const row of agentTargets(api)) candidates.push(row);
        const {session,stream} = api.sources();
        if (session && stream) candidates.push({kind:"agent",id:session.id,label:stream,
          source:(session.title || session.id)+" · Agent",stream:true});
      }
      if (scope === "all" || scope === "logs") {
        for (const row of logMatches(api,null)) candidates.push(row);
      }
      const matched = await filterCatalog(candidates,seq);
      if (seq !== generation) return;
      for (const row of matched) groups[row.kind].push(row);
      groups.settings.sort((a,b)=>a.rank-b.rank);
      groups.agent.sort((a,b)=>Number(!!b.project)-Number(!!a.project) || a.rank-b.rank);
      paint(true);
      if (scope === "all" || scope === "agent") await history(seq);
    } catch (e) {
      if (seq !== generation) return;
      invalid = true;
      warning = e.message === "invalid" ? pick("正则无效","Invalid regex")
        : e.message === "timeout" ? pick("查找超时","Timed out") : pick("查找失败","Search failed");
    } finally {
      if (seq === generation) { pending = false; paint(true); }
    }
  }

  async function history(seq) {
    try {
      const args = historyQuery(query,terms,offset,options);
      const page = await api.invoke("agent_search_messages",args) || {rows:[]};
      if (seq !== generation) return;
      if (page.cancelled) return;
      let found = conversationRows(api,page);
      if (filtered()) {
        // Older hosts may ignore options. Validate their snippets before displaying them.
        const legacy = found.filter(row => !Array.isArray(row.ranges));
        const fallback = legacy.length ? await filterCatalog(legacy,seq) : [];
        if (seq !== generation) return;
        found = found.filter(row=>Array.isArray(row.ranges)).map(row=>({
          ...row,sourceRanges:[],literals:row.ranges.map(([a,b])=>row.label.slice(a,b)).filter(Boolean),
        })).concat(fallback);
      }
      groups.agent.push(...found);
      more = page.more;
      offset += page.rows.length;
      if (page.rows.some(row=>row.truncated)) warning = pick("部分命中已截断","Some matches were truncated");
      if (page.skipped) warning = pick("部分会话无法读取","Some conversations could not be read");
    } catch (error) {
      if (seq === generation) {
        invalid = options.regex;
        warning = options.regex ? pick("正则无效或会话搜索不支持该表达式","Invalid or unsupported chat regex")
          : pick("无法读取会话历史","Could not read chat history");
      }
    }
  }
  function render() {
    if (!active) return;
    clearTimeout(timer);
    const seq = ++generation;
    cancelMatch?.();
    invalid = false;
    terms = splitQuery(query,options);
    groups = {settings:[], logs:[], agent:[]};
    offset = 0; more = false; pending = false; warning = "";
    limit = { settings:scope === "all" ? 12 : 60, logs:scope === "all" ? 8 : 60, agent:60 };
    if (modifiedOnlyRef?.get()) {
      const modified = detectModifiedSettings();
      const filtered = settings.filter(r => !r.category && modified.has(r.selector));
      groups.settings = terms.length ? rank(filtered) : filtered;
      scope = "settings";
      paint();
      return;
    }
    if (!terms.length) {
      scope = "all";
      groups.settings = settings.filter(r=>r.category);
      paint();
      return;
    }
    if (terms.length > 32) { warning = pick("最多输入 32 个关键词","Use up to 32 terms"); paint(); return; }
    if (filtered()) {
      pending = true;
      paint();
      timer = setTimeout(()=>void advanced(seq),120);
      return;
    }
    if (scope === "settings" || scope === "all") groups.settings = rank(settings);
    if (scope === "agent" || scope === "all") groups.agent = conversationTitles(api,terms);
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
    render();
  }
  async function choose(index) {
    const row = rows?.[index];
    if (!row) return;
    if (row.more) {
      if (scope === "all") {
        scope = row.kind;
        if (scope !== "agent") { render(); return; }
        // All already shows a full page of Agent hits. Expand on the first click.
        index = Math.min(limit.agent,groups.agent.length);
      }
      if (row.kind === "agent" && more && !pending) {
        const seq = generation;
        pending = true;
        await history(seq);
        if (seq !== generation) return;
        pending = false;
      }
      limit[row.kind] += 60;
      paint(true, index);
      return;
    }
    const selectedTerms = row.literals || terms;
    const destination = {...row,wholeWord:options.word,fuzzy:options.fuzzy};
    close();
    try {
      await leave();
      if (row.kind !== "settings" && !$("settings-modal").hidden) api.closeSettings();
      const ok = row.kind === "settings" ? await jumpSetting(api,row) : await jumpContent(api,destination,selectedTerms);
      if (!ok) api.toast(row.kind === "settings"
        ? pick("此项需先启用相应功能或选择配置","Enable this feature or select a configuration first")
        : pick("原文已变化或被当前显示模式隐藏","Content changed or is hidden by the display mode"));
    } catch (error) { api.toast(String(error)); }
  }

  return event => {
    if (event.type === "begin") {
      options = searchOptions(event);
      query = event.query || "";
      begin();
    } else if (!active) return;
    else if (event.type === "close") close();
    else if (event.type === "query") {
      options = searchOptions(event);
      query = event.query.slice(0,240);
      render();
    } else if (event.type === "scope" && Object.hasOwn(kinds,event.kind)) {
      scope = event.kind;
      render();
    } else if (event.type === "choose") {
      void choose(rows.findIndex(row => idFor(row) === event.id));
    } else if (event.type === "refresh") {
      if (!active) begin();
      else render();
    }
  };
}

export function bindFinder(api) {
  const tabs = new Map([...document.querySelectorAll("#settings-modal .modaltab")].map(tab=>[tab.dataset.set,tab]));
  let modifiedOnly = false;
  const modBtn = $("settings-modified-btn");
  const modifiedOnlyRef = {
    get: () => modifiedOnly,
    set: (next) => {
      modifiedOnly = Boolean(next);
      if (modBtn) modBtn.setAttribute("aria-pressed", String(modifiedOnly));
    },
  };
  const settings = bindSearchView("settings", event => local(event));
  const local = makeFinder(api, tabs, settings.paint, () => settings.input.blur(), { modifiedOnlyRef });
  if (modBtn) {
    modBtn.addEventListener("mousedown", (e) => e.preventDefault());
    modBtn.onclick = () => {
      modifiedOnlyRef.set(!modifiedOnly);
      if (modifiedOnly) {
        settings.input.focus();
        local({ type: "refresh" });
      } else {
        local({ type: "refresh" });
      }
    };
  }
  const panes = find(".settings-panes");
  const statusEl = $("settings-save-status");
  let statusTimer = null;
  const flashSaveStatus = (zh, en, kind = "saved") => {
    if (!statusEl) return;
    clearTimeout(statusTimer);
    statusEl.textContent = api.english() ? en : zh;
    statusEl.dataset.state = kind;
    statusEl.style.color = kind === "error" ? "hsl(var(--destructive))" : "";
    const duration = kind === "pending" ? 0 : kind === "error" ? 4200 : 2400;
    if (duration > 0) {
      statusTimer = setTimeout(() => {
        if (statusEl.dataset.state === kind) {
          statusEl.textContent = "";
          delete statusEl.dataset.state;
          statusEl.style.color = "";
        }
      }, duration);
    }
  };
  if (panes && statusEl) {
    const onControlMutation = (event, fromInput = false) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const mode = classifySettingsControl(target);
      if (mode === "ignore" || mode === "async") return;
      if (mode === "pending") {
        flashSaveStatus("有未保存修改", "Unsaved edits", "pending");
      } else if (!fromInput) {
        flashSaveStatus("已自动保存", "Auto-saved", "saved");
      }
    };
    panes.addEventListener("change", (event) => onControlMutation(event, false));
    panes.addEventListener("input", (event) => onControlMutation(event, true));
    window.addEventListener("kdock:settings-save-status", (event) => {
      const detail = event?.detail;
      if (!detail) return;
      flashSaveStatus(detail.zh || "已自动保存", detail.en || "Auto-saved", detail.state || "saved");
    });
  }
  let host;
  return {
    async open(query, mode) {
      host ??= import("./search-host.js").then(({createSearchHost}) =>
        createSearchHost({...api, tree:() => agentTargets(api), jump:row => jumpContent(api,row,[])}, (publish, leave) => makeFinder(api, tabs, publish, leave))
      ).catch(error => { host = null; throw error; });
      await (await host)(query, mode);
    },
  };
}

/**
 * Classifies settings controls so save feedback never claims "auto-saved"
 * for manual-save forms (e.g. browser homepage) or async IPC toggles (e.g. autostart).
 */
export function classifySettingsControl(target) {
  if (!target) return "ignore";
  const id = String(target.id || "");
  const matchesClosest = (sel) => (typeof target.closest === "function" ? Boolean(target.closest(sel)) : false);
  if (
    ["settings-search", "set-tool-filter", "sk-search"].includes(id) ||
    matchesClosest("#settings-search, .sc-search, #set-tool-filter, #sk-search, .sms-search")
  ) {
    return "ignore";
  }
  if (
    id === "set-kb-home" ||
    matchesClosest("#ag-prov-step-form, #mcp-studio-root, #skills-studio-root, #set-kb-home")
  ) {
    return "pending";
  }
  if (["opt-autostart", "opt-tray", "opt-reconnect"].includes(id)) {
    return "async";
  }
  return "auto";
}
