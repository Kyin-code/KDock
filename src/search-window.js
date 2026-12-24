import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createShortcutManager, eventToShortcut, SHORTCUT_STORAGE_KEY } from "./shortcuts.js";
import { bindSearchView } from "./search-view.js";

const $ = id => document.getElementById(id);
const session = crypto.randomUUID();
let revision = 0, serial = 0, rendered = 0, mode, english;
let shortcuts = createShortcutManager();
const pick = (zh,en) => english ? en : zh;
const modes = [...document.querySelectorAll(".finder-modes > button[data-mode]")];
const flags = {exact:$("pf-case"),word:$("pf-word"),fuzzy:$("pf-fuzzy"),regex:$("pf-regex")};
const {input,paint,syncClear} = bindSearchView("global",send);

function send(event) {
  if (["query","scope","mode"].includes(event.type)) revision++;
  if (event.type === "choose" && rendered !== revision) return;
  const options = Object.fromEntries(Object.entries(flags).map(([k,b])=>[k,b.getAttribute("aria-pressed")==="true"]));
  return emitTo("main","finder:request",{...event,...options,session,revision,mode});
}
function setMode(next,notify = true) {
  if (input.disabled) return;
  const page = next === "page";
  const changed = next !== mode;
  mode = next;
  for (const btn of modes) btn.setAttribute("aria-pressed",String(btn.dataset.mode === mode));
  $("page-nav").hidden = !page;
  if (changed) $("pf-count").textContent = "";
  input.placeholder = page ? pick("在当前页面中查找","Find on this page")
    : pick("搜索设置、日志、工作区和对话","Search settings, logs, workspaces and chats");
  $("finder-hint").textContent = page ? pick("↑ ↓  定位匹配项    ·    Enter  打开","↑ ↓  Navigate    ·    Enter  Open")
    : pick("↑ ↓  选择    ·    Enter  打开    ·    Esc  关闭","↑ ↓  Select    ·    Enter  Open    ·    Esc  Close");
  if (changed && notify) void send({type:"mode",query:input.value});
  input.focus();
  input.select();
}

function label(id,text) {
  const el = $(id);
  el.title = text;
  el.setAttribute("aria-label",text);
}
function updateShortcuts() {
  for (const btn of modes) {
    const page = btn.dataset.mode === "page";
    btn.textContent = page ? pick("当前页面","Current page") : pick("全局搜索","Everywhere");
    btn.title = shortcuts.labelFor(page ? "app.find" : "app.search");
    btn.onclick = () => setMode(btn.dataset.mode);
  }
}
window.addEventListener("storage", event => {
  if (event.key === SHORTCUT_STORAGE_KEY) { shortcuts = createShortcutManager(); updateShortcuts(); }
});
function applyAppearance({attributes,styles}) {
  const root = document.documentElement;
  for (const [key,value] of Object.entries(attributes)) {
    if (value) root.dataset[key] = value;
    else delete root.dataset[key];
  }
  for (const [key,value] of Object.entries(styles)) root.style.setProperty(key,value);
}
function initialize(initial,initialMode) {
  applyAppearance(initial);
  english = initial.english;
  if (english) {
    document.documentElement.lang = "en";
    document.title = "Search — KDock";
    $("finder-name").textContent = "Search";
    input.setAttribute("aria-label","Search");
    $("global-results").setAttribute("aria-label","Search results");
  }
  updateShortcuts();
  label("pf-case",pick("区分大小写","Match case"));
  label("pf-word",pick("全词匹配","Whole words"));
  label("pf-fuzzy",pick("模糊匹配（按顺序匹配字符）","Fuzzy match (characters in order)"));
  $("page-options").setAttribute("aria-label",pick("匹配选项","Match options"));
  label("pf-regex",pick("正则表达式","Regular expression"));
  label("pf-prev",pick("上一处","Previous")+" (Shift+F3)");
  label("pf-next",pick("下一处","Next")+" (F3)");
  label("pf-back",pick("上一页","Previous page"));
  label("pf-more",pick("下一页","Next page"));
  if ($("global-search-clear")) label("global-search-clear", pick("清空搜索", "Clear search"));
  label("win-min",pick("最小化","Minimize"));
  label("win-max",pick("最大化 / 还原","Maximize / Restore"));
  label("win-close",pick("关闭","Close")+" (Esc)");
  input.disabled = false;
  input.value = initial.query;
  syncClear?.();
  setMode(initialMode,false);
}
$("finder-drag").onmousedown = event => {
  if (event.button !== 0) return;
  event.preventDefault();
  const win = getCurrentWindow();
  if (event.detail === 2) void win.toggleMaximize();
  else void win.startDragging();
};
$("win-min").onclick = () => getCurrentWindow().minimize();
$("win-max").onclick = () => getCurrentWindow().toggleMaximize();
$("win-close").onclick = () => send({type:"close"});
for (const btn of Object.values(flags)) btn.onclick = () => {
  const enable = btn.getAttribute("aria-pressed") !== "true";
  if (enable && btn === flags.fuzzy) flags.regex.setAttribute("aria-pressed","false");
  if (enable && btn === flags.regex) flags.fuzzy.setAttribute("aria-pressed","false");
  btn.setAttribute("aria-pressed",String(enable));
  input.focus();
  void send({type:"query",query:input.value});
};
function step(delta) {
  input.focus();
  void send({type:"step",delta});
}
for (const [id,delta] of Object.entries({prev:-1,next:1,back:-60,more:60})) {
  $("pf-"+id).onclick = ()=>step(delta);
}

document.addEventListener("keydown",event=>{
  if (event.isComposing || event.keyCode === 229) return;
  const chord = eventToShortcut(event);
  const global = chord && chord === shortcuts.bindingFor("app.search");
  const page = chord && chord === shortcuts.bindingFor("app.find");
  if (event.key === "Escape" || global || page) {
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (event.key === "Escape" || (global && mode === "global")) void send({type:"close"});
    else setMode(page ? "page" : "global");
  } else if (mode === "page" && (event.key === "F3" ||
    (event.target === input && ["ArrowDown","ArrowUp","PageDown","PageUp"].includes(event.key)))) {
    event.preventDefault();
    event.stopPropagation();
    step((event.shiftKey || event.key.endsWith("Up") ? -1 : 1) * (event.key.startsWith("Page") ? 60 : 1));
  }
},true);

listen("finder:results",({payload})=>{
  if (payload.session !== session) return;
  if (payload.appearance) return applyAppearance(payload.appearance);
  if (payload.changeMode) return setMode(payload.changeMode);
  if (payload.revision !== revision || payload.serial <= serial) return;
  serial = payload.serial;
  rendered = revision;
  if (payload.initial) initialize(payload.initial,payload.mode);
  const data = payload.data;
  if (mode === "page" && data.title) input.placeholder = pick("查找","Find in ") + data.title;
  input.setAttribute("aria-invalid",String(!!data.error));
  $("pf-count").textContent = data.count || "";
  $("pf-prev").disabled = $("pf-next").disabled = !data.rows.length;
  $("pf-back").hidden = !data.previous;
  $("pf-more").hidden = !data.next;
  paint(data);
},{target:"search"}).then(()=>send({type:"ready"})).catch(error=>{
  $("global-results").textContent = String(error);
});
