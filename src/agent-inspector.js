import {bindMonitor} from "./agent-monitor.js";
import {bindPreview} from "./agent-preview.js";
import {bindConsole} from "./agent-console.js";
import {createPanelRegistry, createPanelInstancePool, createSplitPaneHost} from "./workbench-dock.js";

// Session-owned tools. Only the browser is deliberately shared between sessions.
const byId = id => document.getElementById(id);
const reviewModule = async () => {
  const [review] = await Promise.all([import("./diff-review.js"), import("./styles/diff-review.css")]);
  return review;
};
const shellTools = new Set(["local_run","workspace_run","workspace_test","workspace_check","ssh_run","adb_shell"]);
const gitTools = new Set(["workspace_diff","workspace_edit","workspace_write","workspace_patch","workspace_apply_patch"]);

const PEER_COMPONENTS = [
  { id: "skills", zh: "Agent 信息", en: "Agent info", descZh: "上下文、模型指纹与单币种计费", descEn: "Context, fingerprint & cost" },
  { id: "git", zh: "文件 / Git", en: "Files & Git", descZh: "工作区差异与未跟踪文件", descEn: "Workspace diff & files" },
  { id: "terminal", zh: "终端", en: "Terminal", descZh: "会话命令与交互终端", descEn: "Commands & interactive shell" },
  { id: "browser", zh: "浏览器", en: "Browser", descZh: "内置共享网页视图", descEn: "Embedded shared browser" },
  { id: "preview", zh: "预览", en: "Preview", descZh: "文档、图表与源码预览", descEn: "Docs, diagrams & files" },
  { id: "editor", zh: "编辑器", en: "Editor", descZh: "快速编辑与大纲检查", descEn: "Scratch editor & outline" },
  { id: "monitor", zh: "信号", en: "Signals", descZh: "串口实时日志与示波器片段", descEn: "Serial & waveform inspector" },
];
const WORKBENCH_VIEWS = new Set(PEER_COMPONENTS.map(c => c.id));

/**
 * Browser-style workbench tab state:
 * - Overview (`skills`) is permanently pinned and cannot be closed.
 * - Context tabs open on demand (user click or Agent tool activity) and can be closed
 *   individually, smoothly returning focus to the most recent open tab (or `skills`).
 */
export function createWorkbenchTabState(pinnedView = "skills") {
  const openTabs = new Set([pinnedView]);
  const history = [pinnedView];
  let active = pinnedView;
  return {
    get active() { return active; },
    get openTabs() { return new Set(openTabs); },
    isOpen(view) { return openTabs.has(view); },
    markOpen(view) {
      if (!WORKBENCH_VIEWS.has(view)) return false;
      // Background agent activity lights up the tab without mutating the user's visited back-stack.
      openTabs.add(view);
      return true;
    },
    open(view) {
      if (!WORKBENCH_VIEWS.has(view)) return active;
      openTabs.add(view);
      const idx = history.indexOf(view);
      if (idx >= 0) history.splice(idx, 1);
      history.push(view);
      active = view;
      return active;
    },
    close(view) {
      if (view === pinnedView || !openTabs.has(view)) {
        return { closed: false, active };
      }
      openTabs.delete(view);
      const idx = history.indexOf(view);
      if (idx >= 0) history.splice(idx, 1);
      if (active === view) {
        active = history[history.length - 1] || pinnedView;
      }
      return { closed: true, active };
    },
  };
}

function createInspectorSplitHost(sessionId = "") {
  const registry = createPanelRegistry();
  for (const c of PEER_COMPONENTS) {
    registry.register(c.id, { label: c.zh, defaultSlot: "right", singleton: true });
  }
  const pool = createPanelInstancePool(registry);
  const host = createSplitPaneHost({
    id: `agent-inspector:${sessionId || "default"}`,
    registry,
    pool,
    storage: null,
    storageKey: "",
    defaultSlot: "right",
  });
  if (!host.getState().panels.length) {
    host.addComponent("skills", { panelId: "skills", activate: true, fromUser: false });
  }
  return host;
}

function fresh(sessionId = "") {
  const tabs = createWorkbenchTabState("skills");
  const splitHost = createInspectorSplitHost(sessionId);
  return {view:"skills", lastWorkspaceView:"git", tabs, splitHost, pinned:false, alerts:new Set(), draft:"", name:"", dirty:false,
    pending:[], log:"", command:"", history:[], cursor:0, running:false, agent:false, staged:false};
}

export function bindInspector(api) {
  const {invoke, toast} = api;
  const tr = (zh,en) => api.english() ? en : zh;
  const panel = document.querySelector(".agentpane");
  const tabsBar = byId("ag-split-tabs");
  const addBtn = byId("ag-split-add");
  const pickerPop = byId("ag-split-picker");
  const wsShell = byId("ag-ws-shell");
  const wsMenuBtn = byId("ag-ws-more");
  const wsMenuPop = byId("ag-ws-menu");
  const sessions = new Map();
  const get = id => {
    const key = String(id || "");
    if (!sessions.has(key)) {
      sessions.set(key, fresh(key));
    }
    return sessions.get(key);
  };
  let sid = "", current = get(""), gitRev = 0;
  const editor = byId("ag-tx-body"), filename = byId("ag-tx-name");
  const cmd = byId("ag-term-cmd"), output = byId("ag-term-log"), pin = byId("ag-pin");
  const shown = () => document.documentElement.dataset.tab === "agent";
  const safe = fn => (...args) => Promise.resolve(fn(...args)).catch(e => toast(String(e)));

  function setWsMenuOpen(open) {
    if (!wsMenuPop || !wsMenuBtn) return;
    wsMenuPop.hidden = !open;
    wsMenuBtn.setAttribute("aria-expanded", String(open));
  }
  function setPickerOpen(open) {
    if (!pickerPop || !addBtn) return;
    pickerPop.hidden = !open;
    addBtn.setAttribute("aria-expanded", String(open));
    if (open) renderPicker();
  }
  if (wsMenuBtn && wsMenuPop) {
    wsMenuBtn.onclick = (e) => {
      e.stopPropagation();
      setPickerOpen(false);
      setWsMenuOpen(wsMenuPop.hidden);
    };
    wsMenuPop.addEventListener("click", (e) => {
      if (e.target.closest("button")) setWsMenuOpen(false);
    });
  }
  if (addBtn && pickerPop) {
    addBtn.onclick = (e) => {
      e.stopPropagation();
      setWsMenuOpen(false);
      setPickerOpen(pickerPop.hidden);
    };
  }
  document.addEventListener("pointerdown", (e) => {
    if (!(e.target instanceof Element)) return;
    if (wsMenuPop && !wsMenuPop.hidden && !wsMenuPop.contains(e.target) && !wsMenuBtn?.contains(e.target)) {
      setWsMenuOpen(false);
    }
    if (pickerPop && !pickerPop.hidden && !pickerPop.contains(e.target) && !addBtn?.contains(e.target)) {
      setPickerOpen(false);
    }
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (wsMenuPop && !wsMenuPop.hidden) {
      setWsMenuOpen(false);
      wsMenuBtn?.focus({ preventScroll: true });
    } else if (pickerPop && !pickerPop.hidden) {
      setPickerOpen(false);
      addBtn?.focus({ preventScroll: true });
    }
  });

  const crumbs = document.createElement("div"), codeToggle = document.createElement("button");
  crumbs.className = "code-breadcrumb";
  crumbs.style.overflowWrap = "anywhere";
  codeToggle.type = "button";
  codeToggle.className = "btn small";
  codeToggle.id = "ag-tx-code";
  codeToggle.setAttribute("aria-expanded","false");
  byId("ag-tx-clear").after(codeToggle);
  filename.after(crumbs);
  let codePreview, completions, codeLoading;
  function ensureCode() {
    return codeLoading ??= import("./code-outline.js").then(({bindCodePreview, bindCodeSuggestions}) => {
      const name = () => filename.value;
      codePreview = bindCodePreview({editor, trigger:codeToggle, name, english:() => api.english()});
      completions = bindCodeSuggestions(editor,name);
    }).catch(error => { codeLoading = null; throw error; });
  }
  codeToggle.onclick = safe(async () => {
    const state = current;
    codeToggle.disabled = true;
    try {
      await ensureCode();
      if (current === state && current.view === "editor") codeToggle.onclick();
    } finally { codeToggle.disabled = false; }
  });
  editor.addEventListener("focus",safe(ensureCode));
  function clearCode() {
    codePreview?.close();
    completions?.hide();
  }

  const hooks = {api,tr,select,safe,state:()=>current,
    visible:view=>shown() && current.view===view && panel.getClientRects().length>0,
    edit:(name,text)=>{
      if (current.dirty) current.pending.unshift({name,text});
      else loadDoc(current,name,text,"Preview",true);
      select("editor");
    }};
  const monitor=bindMonitor(hooks), preview=bindPreview(hooks), consolePane=bindConsole(hooks);

  function closeTab(view) {
    const host = current.splitHost;
    const panels = host.getState().panels;
    if (panels.length <= 1 && panels[0]?.id === view) return false;
    host.removeComponent(view, { byUser: true });
    current.tabs.close(view);
    if (view==="browser") {browserCompare.clear();void browse();}
    if (view==="editor") editorCompare.clear();
    current.alerts.delete(view);
    if (view === "preview") preview.clear();
    const nextState = host.getState();
    const nextActive = nextState.activeId && WORKBENCH_VIEWS.has(nextState.activeId)
      ? nextState.activeId
      : (nextState.panels[0]?.id || "skills");
    if (!nextState.panels.length) {
      host.addComponent("skills", { panelId: "skills", activate: true, fromUser: false });
    }
    if (current.lastWorkspaceView === view) {
      current.lastWorkspaceView = nextActive !== "skills" ? nextActive : "git";
    }
    select(nextActive, { fromUser: false });
    return true;
  }

  function renderPicker() {
    if (!pickerPop) return;
    const openIds = new Set(current.splitHost.getState().panels.map(p => p.id));
    pickerPop.replaceChildren(...PEER_COMPONENTS.map(comp => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ag-split-pick-item" + (openIds.has(comp.id) ? " is-open" : "") + (current.view === comp.id ? " is-active" : "");
      btn.dataset.pickView = comp.id;
      btn.setAttribute("role", "menuitem");
      const name = document.createElement("span");
      name.className = "ag-split-pick-name";
      name.textContent = tr(comp.zh, comp.en);
      const desc = document.createElement("small");
      desc.textContent = tr(comp.descZh, comp.descEn);
      const mark = document.createElement("span");
      mark.className = "ag-split-pick-mark";
      mark.textContent = openIds.has(comp.id) ? "●" : "＋";
      const copy = document.createElement("span");
      copy.className = "ag-split-pick-copy";
      copy.append(name, desc);
      btn.append(copy, mark);
      btn.onclick = () => {
        setPickerOpen(false);
        select(comp.id, { fromUser: true });
      };
      return btn;
    }));
  }

  function renderFlatTabs() {
    if (!tabsBar) return;
    const host = current.splitHost;
    let panels = host.getState().panels;
    if (!panels.length) {
      host.addComponent("skills", { panelId: "skills", activate: true, fromUser: false });
      panels = host.getState().panels;
    }
    const canClose = panels.length > 1;
    const byIdComp = new Map(PEER_COMPONENTS.map(c => [c.id, c]));
    tabsBar.replaceChildren(...panels.map(p => {
      const comp = byIdComp.get(p.id) || { id: p.id, zh: p.id, en: p.id };
      const label = tr(comp.zh, comp.en);
      const active = current.view === comp.id;
      const wrap = document.createElement("div");
      wrap.className = "ag-split-tabwrap" + (active ? " active" : "");
      wrap.dataset.agpWrap = comp.id;

      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "ag-split-tab" + (active ? " active" : "");
      tab.dataset.agp = comp.id;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(active));
      tab.setAttribute("aria-pressed", String(active));
      tab.title = label;
      tab.setAttribute("aria-label", label);
      tab.classList.toggle("has-update", current.alerts.has(comp.id));
      tab.classList.toggle("has-draft", comp.id === "editor" && current.dirty);
      const span = document.createElement("span");
      span.textContent = label;
      tab.append(span);
      tab.onclick = () => select(comp.id, { fromUser: true });
      wrap.append(tab);

      if (canClose) {
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "agptab-close";
        closeBtn.dataset.agpClose = comp.id;
        closeBtn.textContent = "×";
        const closeLabel = tr("关闭 ", "Close ") + label;
        closeBtn.title = closeLabel;
        closeBtn.setAttribute("aria-label", closeLabel);
        closeBtn.onclick = (e) => {
          e.stopPropagation();
          e.preventDefault();
          closeTab(comp.id);
        };
        wrap.append(closeBtn);
      }
      return wrap;
    }));
    tabsBar.querySelector(".ag-split-tabwrap.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function labels() {
    renderFlatTabs();
    if (pickerPop && !pickerPop.hidden) renderPicker();
    pin.setAttribute("aria-pressed", String(current.pinned));
    pin.title = current.pinned ? tr("取消固定，跟随 Agent", "Unpin and follow Agent") : tr("固定当前视图", "Pin this view");
    pin.setAttribute("aria-label", pin.title);
    if (addBtn) {
      addBtn.title = tr("添加组件", "Add panel");
      addBtn.setAttribute("aria-label", addBtn.title);
      const hasHiddenAlert = [...current.alerts].some(v => !current.splitHost.getState().panels.some(p => p.id === v));
      addBtn.classList.toggle("has-update", hasHiddenAlert);
    }
    if (wsMenuBtn) {
      wsMenuBtn.hidden = current.view === "skills";
      wsMenuBtn.title = tr("更多操作", "More actions");
      wsMenuBtn.setAttribute("aria-label", wsMenuBtn.title);
    }
    const brShow = byId("ag-br-show");
    if (brShow) brShow.title = tr("在浏览器页打开", "Open full browser");
    cmd.placeholder = tr("输入命令，按 Enter 执行", "Command · Enter to run");
    editor.placeholder = tr("打开文件或在此编辑", "Open a file or start typing");
    codeToggle.textContent = tr("代码与大纲", "Code & outline");
    const path = (current.origin || "").split(/[\\/]/);
    path.pop();
    const trail = [...path.filter(Boolean).slice(-3), filename.value || "note.txt"].join("  ›  ");
    if (crumbs.textContent !== trail) crumbs.textContent = trail;
    paintEditor();
    paintTerm();
  }
  function select(view, { fromUser = true } = {}) {
    const resolved = view === "workspace" ? (current.lastWorkspaceView || "git") : view;
    if (!WORKBENCH_VIEWS.has(resolved)) return;
    current.splitHost.addComponent(resolved, { panelId: resolved, activate: true, fromUser });
    current.view = current.tabs.open(resolved);
    if (current.view !== "skills") current.lastWorkspaceView = current.view;
    current.alerts.delete(current.view);
    setWsMenuOpen(false);
    setPickerOpen(false);
    for (const p of panel.querySelectorAll(".agppane")) p.hidden = p.dataset.agpane !== current.view;
    if (wsShell) wsShell.hidden = current.view === "skills";
    for (const sec of panel.querySelectorAll("[data-ws-menu]")) sec.hidden = sec.dataset.wsMenu !== current.view;
    if (current.view === "editor") editorCompare.set(current.name || "draft");
    if (current.view === "git") void refreshDiff();
    if (current.view === "terminal" && !current.interactive) output.scrollTop = output.scrollHeight;
    labels();
    void preview.render();
    void monitor.render();
    consolePane.render();
    api.sync();
  }
  function follow(state, view) {
    if (!WORKBENCH_VIEWS.has(view)) return;
    const host = state.splitHost;
    state.tabs.markOpen(view);
    if (view !== "skills") state.lastWorkspaceView = view;
    const composerFocused = document.activeElement === byId("ag-input");
    const suppressed = state !== current || !shown() || (state.view !== view &&
      (state.pinned || host.wasUserClosed(view) ||
        (state.view === "editor" && state.dirty) ||
        (state.view === "terminal" && (state.command || state.running || state.interactive || !byId("dock-wait").hidden)) ||
        document.activeElement === byId("kb-url")));
    if (suppressed) {
      if (!host.wasUserClosed(view)) {
        host.addComponent(view, { panelId: view, activate: false, fromUser: false });
      }
      state.alerts.add(view);
      if (state === current) labels();
      return;
    }
    const auto = host.autoOpen(view, { panelId: view });
    if (!auto.opened) {
      state.alerts.add(view);
      if (state === current) labels();
      return;
    }
    if (view !== state.view || view === "git") select(view, { fromUser: false });
    if (composerFocused && document.activeElement !== byId("ag-input")) {
      byId("ag-input")?.focus({ preventScroll: true });
    }
  }
  if (byId("ag-ws-open-preview")) byId("ag-ws-open-preview").onclick = () => select("preview", { fromUser: true });
  if (byId("ag-ws-open-editor")) byId("ag-ws-open-editor").onclick = () => select("editor", { fromUser: true });
  pin.onclick = () => { current.pinned = !current.pinned; labels(); };
  byId("ag-info").addEventListener("click",e => {
    if (e.target.closest(".dock-git-link")) select("git", { fromUser: true });
  });

  // Render the real native page by default. Snapshots are plain text, never injected markup.
  let browseRev = 0, inspected = null;
  // One bounded, in-memory baseline per visible surface. Never persist page contents.
  function makeComparison(source, latest, read=()=>source.value) {
    const toolbar=document.createElement("div"), host=document.createElement("div");
    toolbar.className="dock-actions kdr-tools";
    host.className="kdr-host";
    host.hidden=toolbar.hidden=true;
    source.before(toolbar,host);
    let base=null, key=null, revision=0;
    const btn=(name,action)=>{
      const button=document.createElement("button");
      button.type="button";button.className="btn small";
      button.dataset.review=name;
      button.onclick=safe(action);
      toolbar.append(button);
      return button;
    };
    function hide(){
      revision++;
      host.hidden=true;
      host.replaceChildren();
      labels();
    }
    function clear(){base=null;key=null;hide();toolbar.hidden=true;}
    function set(next){
      hide();
      if (next!==key) base=null;
      key=next;
      toolbar.hidden=!key;
      labels();
    }
    const capture=btn("capture",async()=>{
      const rev=++revision;
      const {diffPrefix}=await reviewModule();
      if(rev!==revision || !key)return;
      base=diffPrefix(read());
      hide();
    });
    const compare=btn("compare",async()=>{
      if(!host.hidden){hide();return;}
      const rev=++revision;
      const mod=await reviewModule();
      if(!base || rev!==revision)return;
      const next=await latest();
      if(rev!==revision || !base || next==null)return;
      host.hidden=false;
      try {
        mod.showReview(host,mod.compareSnapshots(base,mod.diffPrefix(next)),tr,tr("快照 ↔ 当前","Snapshot ↔ Current"));
        host.scrollTop=0;
      } catch(error){ hide();throw error; }
      labels();
    });
    const discard=btn("discard",()=>{base=null;hide();});
    function labels(){
      capture.textContent=base?tr("更新快照","Replace snapshot"):tr("固定快照","Pin snapshot");
      compare.disabled=!base;
      compare.textContent=host.hidden?tr("对比","Compare"):tr("返回","Back");
      compare.setAttribute("aria-pressed",String(!host.hidden));
      discard.hidden=!base;
      discard.textContent=tr("清除","Clear");
    }
    return {clear,set,hide,labels};
  }
  let browserMode="web", browserContent="";
  const browserCompare=makeComparison(byId("ag-br-body"),async()=>{
    const rev=browseRev, target=inspected;
    if(!target)return null;
    const data=await invoke("kb_inspect",{kind:target.id});
    const page=api.browser();
    if(rev!==browseRev || page.id!==target.id || page.url!==target.url)return null;
    const doc=typeof data==="string"?JSON.parse(data):data;
    const text=(browserMode==="text"?doc.text:doc.html)??"";
    browserContent=text;
    byId("ag-br-body").textContent=text || tr("页面为空","Empty page");
    return text;
  },()=>browserContent);
  const editorCompare=makeComparison(editor,()=>editor.value);
  const modeButtons = [...panel.querySelectorAll("[data-browser-mode]")];
  async function browse(mode = "web") {
    const rev = ++browseRev;
    browserMode=mode;
    browserContent="";
    browserCompare.set(null);
    const body = byId("ag-br-body");
    const live = mode === "web";
    for (const b of modeButtons) b.setAttribute("aria-pressed",String(b.dataset.browserMode === mode));
    byId("ag-browser-slot").hidden = !live;
    body.hidden = live;
    body.textContent = "";
    api.sync();
    inspected = live ? null : api.browser();
    if (live) return;
    if (!inspected.url) { body.textContent = tr("请先打开网页","Open a page first"); return; }
    body.textContent = tr("正在读取…","Reading…");
    try {
      const data = await invoke("kb_inspect",{kind:inspected.id});
      if (rev !== browseRev) return;
      const doc = typeof data === "string" ? JSON.parse(data) : data;
      const content=(mode === "text" ? doc.text : doc.html)??"";
      body.textContent=content || tr("页面为空","Empty page");
      browserContent=content;
      browserCompare.set(JSON.stringify([sid,inspected.id,inspected.url,mode]));
      body.scrollTop = 0;
    } catch(e) { if (rev === browseRev) body.textContent = String(e); }
  }
  modeButtons.forEach(b => { b.onclick = () => browse(b.dataset.browserMode); });
  byId("ag-br-show").onclick = api.fullBrowser;

  // Unsaved documents and incoming Agent content never overwrite one another.
  function paintEditor() {
    const pos = editor.value.slice(0,editor.selectionStart);
    byId("ag-tx-pos").textContent = (pos.split("\n").length) + " : " + (pos.length-pos.lastIndexOf("\n"));
    byId("ag-tx-hint").textContent = current.dirty ? tr("未保存","Unsaved") : (current.origin || "UTF-8");
    byId("ag-tx-pending").hidden = !current.pending.length;
  }
  function loadDoc(state, name, text, origin, dirty=false) {
    Object.assign(state,{name,draft:text,origin,dirty});
    if (state !== current) return;
    clearCode();
    editorCompare.set(state.name || "draft");
    editor.value = state.draft;
    filename.value = state.name;
    editor.scrollTop = editor.scrollLeft = 0;
    labels();
  }
  const replaceDraft = async state => !state.dirty || await api.confirm(
    tr("当前修改尚未保存，放弃修改吗？","Discard unsaved changes?"),tr("编辑器","Editor"),true,tr("放弃修改","Discard"));
  for (const el of [editor,filename]) el.oninput = () => {
    codePreview?.close();
    current.name = filename.value;
    editorCompare.set(current.name || "draft");
    current.draft = editor.value;
    current.dirty = true;
    labels();
  };
  for (const type of ["click","keyup","select"]) editor.addEventListener(type,paintEditor);
  byId("ag-tx-pending").onclick = safe(async () => {
    const state = current;
    if (!await replaceDraft(state) || state !== current) return;
    const doc = state.pending.shift();
    if (doc) loadDoc(state,doc.name,doc.text,"Agent",true);
  });
  byId("ag-tx-clear").onclick = safe(async () => {
    const state = current;
    if (await replaceDraft(state) && state === current) loadDoc(state,"","","");
  });
  byId("ag-tx-open").onclick = safe(async () => {
    const state = current;
    const picked = await api.dlgOpen({multiple:false,directory:false});
    const path = typeof picked === "string" ? picked : picked?.path;
    if (!path || state !== current) return;
    const bytes = await api.readFile(path);
    if (bytes.length > 4*1024*1024 || bytes.includes(0)) throw Error(tr("请选择 4 MB 内的 UTF-8 文本文件","Choose a UTF-8 text file up to 4 MB"));
    const text = new TextDecoder("utf-8",{fatal:true}).decode(bytes);
    if (await replaceDraft(state) && state === current) loadDoc(state,path.split(/[\\/]/).pop(),text,path);
  });
  async function save(workspace) {
    const state = current, sessionId = sid;
    const {name,draft} = state;
    const file = (name.trim().split(/[\\/]/).pop() || "note.txt");
    let path;
    if (workspace) {
      if (!sessionId) throw Error(tr("请先打开会话","Open a session first"));
      if (!await api.confirm(tr("写入工作区并覆盖同名文件？","Write to workspace and replace any existing file?")+"\n"+file,
          tr("存到工作区","Save to workspace"),true,tr("写入","Write")) || state !== current) return;
      path = await invoke("agent_workspace_write",{sessionId,path:file,content:draft});
      api.refreshInfo();
    } else {
      path = await api.dlgSave({defaultPath:file});
      if (!path || state !== current) return;
      await api.writeTextFile(path,draft);
    }
    if (state.draft === draft && state.name === name) {
      state.dirty = false;
      state.origin = path;
      if (state === current) labels();
    }
    toast(tr("已保存 ","Saved ")+path);
  }
  byId("ag-tx-save").onclick = safe(() => save(false));
  byId("ag-tx-ws").onclick = safe(() => save(true));
  editor.onkeydown = e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault(); e.stopPropagation(); byId("ag-tx-save").click();
    }
  };

  function paintTerm() {
    const busy = current.running || current.agent;
    const stopBtn = byId("ag-term-stop");
    const title = byId("ag-term-title");
    if (title) {
      title.textContent = busy ? tr("运行中…","Running…") : api.meta()?.workspace || tr("会话工作区","Workspace");
      title.title = title.textContent;
    }
    if (stopBtn) {
      const showStop = current.view === "terminal" && (busy || !!current.interactive);
      stopBtn.hidden = !showStop;
      stopBtn.disabled = !showStop;
    }
    const submitBtn = byId("ag-term-form")?.querySelector("button");
    if (submitBtn) submitBtn.disabled = busy || !sid;
    consolePane.paint();
    if (output.textContent !== current.log) {
      output.textContent = current.log;
      output.scrollTop = output.scrollHeight;
    }
  }
  function append(state,text) {
    state.log = (state.log + String(text).replace(/\s+$/,"") + "\n").slice(-120000);
    if (state === current) paintTerm();
  }
  cmd.oninput = () => { current.command = cmd.value; current.cursor = current.history.length; };
  cmd.onkeydown = e => {
    if (!["ArrowUp","ArrowDown"].includes(e.key) || e.isComposing) return;
    e.preventDefault();
    current.cursor = Math.max(0,Math.min(current.history.length,current.cursor + (e.key==="ArrowUp"?-1:1)));
    cmd.value = current.command = current.history[current.cursor] || "";
  };
  byId("ag-term-form").onsubmit = async e => {
    e.preventDefault();
    const state = current, sessionId = sid, command = cmd.value.trim();
    if (!sessionId || !command || state.running || state.agent) return;
    state.running = true;
    api.paintStatus();
    state.history = [...state.history,command].slice(-50);
    state.cursor = state.history.length;
    cmd.value = state.command = "";
    append(state,"› "+command);
    try {
      const res = await invoke("inspector_run",{sessionId,command});
      if (res.stdout) append(state,res.stdout);
      if (res.stderr) append(state,res.stderr);
      append(state,"[exit "+res.code+"]");
    } catch(err) { append(state,err); }
    finally {
      state.running = false;
      api.paintStatus();
      if (current === state) { paintTerm(); api.refreshInfo(); if (state.view==="git") void refreshDiff(); }
    }
  };
  byId("ag-term-stop").onclick = safe(async () => {
    if (current.interactive) await consolePane.close();
    else if (current.running) await invoke("inspector_stop",{sessionId:sid});
    else if (current.agent) byId("ag-stop").click();
  });
  byId("ag-term-clear").onclick = () => { if(current.interactive) consolePane.clear(); else { current.log = ""; paintTerm(); } };

  const gitMode = byId("ag-git-mode");
  gitMode.onchange = () => { current.staged = gitMode.value === "index"; void refreshDiff(); };
  byId("ag-git-refresh").onclick = () => { api.refreshInfo(); void refreshDiff(); };
  async function refreshDiff() {
    const rev = ++gitRev;
    const files = byId("ag-git-files"), stat = byId("ag-git-stat");
    files.replaceChildren();
    if (!sid) { stat.textContent = tr("请先打开会话","Open a session first"); return; }
    stat.textContent = tr("读取中…","Loading…");
    try {
      const data = await invoke("inspector_diff",{sessionId:sid,staged:current.staged});
      if (rev !== gitRev) return;
      if (!data?.repo) { stat.textContent = tr("当前工作区不是 Git 仓库","No Git repository in this workspace"); return; }
      let plus = 0, minus = 0, count = 0;
      const fragment = document.createDocumentFragment();
      const {parsePatch,showReview}=await reviewModule();
      if (rev !== gitRev) return;
      const patch=parsePatch(data.patch || "");
      const scope=current.staged ? tr("HEAD ↔ 暂存区","HEAD ↔ Index") : tr("暂存区 ↔ 工作区","Index ↔ Working tree");
      data.truncated=Boolean(data.truncated || patch.truncated);
      for (const file of patch.files) {
        const item=document.createElement("details"), head=document.createElement("summary");
        head.textContent=file.title+"  +"+file.added+" −"+file.deleted;
        head.title=file.title;
        plus+=file.added;
        minus+=file.deleted;
        const code=document.createElement("div");
        const draw=()=>{
          if(!item.open || code.hasChildNodes() || rev!==gitRev)return;
          showReview(code,{blocks:file.blocks,truncated:data.truncated},tr,file.title);
        };
        item.append(head,code);
        item.ontoggle=draw;
        item.open=count++===0;
        fragment.append(item);
      }
      for (const file of data.untracked || []) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "untracked";
        row.textContent = "?  "+file;
        row.title = tr("点击预览文件","Click to preview file");
        row.onclick = () => {
          preview.add(current, { path: file, local: false, page: 1 });
          select("preview");
        };
        fragment.append(row);
        count++;
      }
      files.append(fragment);
      stat.textContent = scope+" · "+(count ? count+tr(" 个文件"," files")+"   +"+plus+"  −"+minus :
        tr("没有改动","No changes")) + (data.truncated ? tr(" · 仅显示部分内容"," · Partial results") : "");
    } catch(err) { if (rev === gitRev) stat.textContent = String(err); }
  }

  function session() {
    const id = api.meta()?.id || "";
    if (id === sid) { paintTerm(); return; }
    gitRev++;
    sid = id;
    browserCompare.clear();
    editorCompare.clear();
    void browse();
    clearCode();
    current = get(id);
    editor.value = current.draft;
    editorCompare.set(current.name || "draft");
    filename.value = current.name;
    cmd.value = current.command;
    gitMode.value = current.staged ? "index" : "work";
    select(current.view, { fromUser: false });
    void consolePane.refresh();
  }
  session();
  labels();
  void browse();
  return {
    labels, session,
    open(id,a) {
      if(!id)throw Error("Missing session");
      const s=get(id);
      let view=a.view;
      if (view==="preview"){
        if (a.viz) {
          preview.addVisualization(s, { title: a.title || "", rawConfig: a.viz, sessionId: id });
        } else {
          if(!a.path || /(^[\\/]|:|(?:^|[\\/])\.\.(?:$|[\\/]))/.test(a.path))throw Error("Expected a workspace-relative path");
          preview.add(s,{path:String(a.path),page:Math.max(1,Math.floor(a.page)||1),local:false});
        }
      } else if (view==="visualize") {
        view = "preview";
        preview.addVisualization(s, { title: a.title || "", rawConfig: a.viz ?? a.config ?? a, sessionId: id });
      } else if (view==="serial") {
        view="monitor";
        s.slot=Number(a.slot_id)||api.slot();
        s.wave=null;
        s.paused=false;
        if(s===current && s.view===view)void monitor.render();
      } else if(!["git","terminal"].includes(view))throw Error("Unknown view");
      follow(s,view);
      return "View requested: "+view;
    },
    running: id => !!sessions.get(id)?.running,
    refreshTimers: consolePane.refresh,
    forget(id) {
      if (sessions.get(id)?.running) invoke("inspector_stop",{sessionId:id}).catch(()=>{});
      sessions.delete(id);
    },
    openSnippet(text, lang) {
      const ext = /^[a-z0-9]{1,12}$/i.test(lang) ? lang : "txt";
      const name = "snippet." + ext;
      if (current.dirty) current.pending.unshift({name,text});
      else loadDoc(current,name,text,"Agent",true);
      select("editor");
    },
    openVisualization(title, rawConfig, sessionId = "") {
      const origin = String(sessionId || "");
      if (origin && sid && origin !== sid) {
        const targetState = get(origin);
        preview.addVisualization(targetState, { title, rawConfig, sessionId: origin });
        targetState.tabs.markOpen("preview");
        targetState.alerts.add("preview");
        return false;
      }
      preview.addVisualization(current, { title, rawConfig, sessionId: origin || sid });
      select("preview");
      return true;
    },
    closeTab,
    receive(id, title, text) {
      const state = get(id || "");
      const doc = {name:String(title || "note.txt"),text:String(text || "")};
      if (state.dirty) state.pending.push(doc);
      else loadDoc(state,doc.name,doc.text,"Agent",true);
      follow(state,"editor");
      if (state === current) paintEditor();
    },
    pageChanged(id,url) {
      if (inspected && (inspected.id !== id || inspected.url !== url)) void browse();
    },
    tool(p) {
      if (p.name?.startsWith("browser_")) {
        if (!current.pinned && current.view !== "browser") void browse();
        follow(current,"browser");
      }
    },
    terminal(id,events) {
      const state = get(id);
      state.agent = true;
      if (state !== current) return;
      const call = events.findLast(e=>e.type==="tool_call" && shellTools.has(e.name));
      let args = call?.args;
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = null; } }
      append(state,"Agent › "+(args?.cmd || args?.command || call?.name || "…"));
      follow(state,"terminal");
    },
    result(p) {
      if (!p.session) return;
      if (p.ok && p.name==="agent_wait") {
        void consolePane.refresh();
        follow(get(p.session),"terminal");
        return;
      }
      if (p.ok && p.name?.startsWith("terminal_")) {
        const s = get(p.session);
        const closed = p.name === "terminal_close";
        s.interactive = !closed;
        s.preferCmd = closed;
        if (s === current && s.view === "terminal") select("terminal");
        else follow(s, "terminal");
        return;
      }
      if (p.ok && ["scope_waveform","wave_inspect","port_read","port_open","port_write"].includes(p.name)) {
        const s=get(p.session);
        if (p.name.startsWith("port_")) {
          if (s.paused && s.view==="monitor") return;
          s.slot=Number(p.args?.slot_id)||api.slot();
          s.wave=null;
        } else {
          let data;
          try {data=JSON.parse(p.text.split("\n")[0]);}catch{return;}
          s.wave={channel:data.channel,capture:data.capture,start:data.start,count:data.count};
        }
        if (s===current && s.view==="monitor") void monitor.render();
        else follow(s,"monitor");
        return;
      }
      if (!shellTools.has(p.name) && !gitTools.has(p.name)) return;
      const state = get(p.session);
      if (shellTools.has(p.name)) {
        state.agent = false;
        append(state,p.text || (p.ok ? "OK" : tr("执行失败","Command failed")));
      }
      if (p.ok && gitTools.has(p.name)) {
        if (p.name==="workspace_diff") {
          state.staged=!!p.args?.staged;
          if(state===current) gitMode.value=state.staged?"index":"work";
        }
        follow(state,"git");
        if (state === current) api.refreshInfo();
      }
    },
    done(id) {
      const state = sessions.get(id);
      if (!state) return;
      state.agent = false;
      if (state === current) {
        paintTerm();
        if (state.view === "git") void refreshDiff();
      }
    },
  };
}
