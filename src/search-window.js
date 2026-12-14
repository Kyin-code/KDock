import { emitTo, listen } from "@tauri-apps/api/event";
import { createShortcutManager, eventToShortcut, SHORTCUT_STORAGE_KEY } from "./shortcuts.js";
import { bindSearchView } from "./search-view.js";

const session = crypto.randomUUID();
let revision = 0, serial = 0, rendered = 0;
let shortcuts = createShortcutManager();
window.addEventListener("storage", event => {
  if (event.key === SHORTCUT_STORAGE_KEY) shortcuts = createShortcutManager();
});

function send(event) {
  if (event.type === "query" || event.type === "scope") revision++;
  // An old row must never open if the new query is still travelling to main.
  if (event.type === "choose" && rendered !== revision) return;
  return emitTo("main", "finder:request", {...event, session, revision});
}
const {input, paint} = bindSearchView("global", send);

function initialize({query, english, attributes, styles}) {
  const root = document.documentElement;
  for (const [key,value] of Object.entries(attributes)) {
    if (value) root.dataset[key] = value;
  }
  for (const [key,value] of Object.entries(styles)) root.style.setProperty(key, value);
  if (english) {
    root.lang = "en";
    document.title = "Search everywhere — KDock";
    input.placeholder = "Find settings, logs and Agent conversations";
    input.setAttribute("aria-label", "Search everywhere");
    document.getElementById("global-results").setAttribute("aria-label", "Search results");
  }
  input.disabled = false;
  input.value = query;
  input.focus();
  input.select();
}

document.addEventListener("keydown", event => {
  if (event.isComposing || event.keyCode === 229) return;
  const chord = eventToShortcut(event);
  if (event.key === "Escape" || (chord && chord === shortcuts.bindingFor("app.search"))) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void send({type:"close"});
  } else if (chord && chord === shortcuts.bindingFor("app.find")) {
    event.preventDefault();
    input.focus();
    input.select();
  }
}, true);

listen("finder:results", ({payload}) => {
  if (payload.session !== session || payload.revision !== revision || payload.serial <= serial) return;
  serial = payload.serial;
  rendered = revision;
  if (payload.initial) initialize(payload.initial);
  paint(payload.data);
}, {target:"search"}).then(() => send({type:"ready"})).catch(error => {
  document.getElementById("global-results").textContent = String(error);
});
