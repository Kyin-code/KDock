import { getCurrentWebview } from "@tauri-apps/api/webview";
import { SCENES, STYLES, managedId } from "./theme-scenes.js";
import { analyzePixels } from "./theme-colors.js";

export { sanitizeThemeStudio } from "./theme-scenes.js";

const effects = {
  none: ["无", "None"], leaves: ["落叶", "Maple leaves"], bubbles: ["浮泡", "Bubbles"],
  snow: ["轻雪", "Snow"], arcs: ["电弧", "Electric arcs"], seeds: ["蒲公英", "Dandelion"],
  rain: ["细雨", "Rain"], fireflies: ["萤火虫", "Fireflies"], stars: ["星尘", "Stardust"],
};
const modes = { auto: ["跟随系统", "System"], light: ["浅色", "Light"], dark: ["深色", "Dark"] };
const allowed = /^image\/(png|jpeg|webp)$/;

function element(parent, tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  parent.append(node);
  return node;
}

function button(parent, label, action, cls = "btn small") {
  const el = element(parent, "button", cls, label);
  el.type = "button";
  el.onclick = action;
  return el;
}

function fileBody(file) {
  if (!allowed.test(file.type) || !file.size || file.size > 20 * 1024 * 1024) {
    throw new Error("Unsupported image");
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ dataBase64: reader.result.split(",")[1] });
    reader.onerror = reader.onabort = reject;
    reader.readAsDataURL(file);
  });
}

async function decodeImage(record) {
  const { id, mime, dataBase64 } = record;
  if (!managedId(id) || !allowed.test(mime) || typeof dataBase64 !== "string" ||
      !/^[a-zA-Z0-9+/]+=*$/.test(dataBase64)) throw new Error("Invalid image");
  const image = new Image();
  image.src = "data:" + mime + ";base64," + dataBase64;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = 144;
  canvas.height = 80;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const colors = analyzePixels(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
  return { id, src: image.src, preview: canvas.toDataURL("image/jpeg", .72), colors };
}

export function createThemeStudio({ invoke, getLang, getState, applyCoreTheme, toast }) {
  const root = document.getElementById("theme-studio-root");
  const layer = document.getElementById("kd-scene");
  const english = () => getLang() === "en";
  const t = (zh, en) => english() ? en : zh;
  const previews = new Map();
  let mounted = false, busy = false, editing = "", generation = 0;
  const visible = () => mounted && !!root?.getClientRects().length;
  const remove = id => invoke("theme_wallpaper_delete", { id });
  const themeName = item => item.name || t("图片主题", "Image theme");
  function paint(image) {
    if (!layer) return;
    if (!image) layer.style.removeProperty("--scene-image");
    else {
      layer.style.setProperty("--scene-image", 'url("' + image.src + '")');
      previews.set(image.id, image.preview);
    }
  }

  function select(id, mode = getState().mode) {
    const st = getState();
    editing = "";
    applyCoreTheme({ ...st, mode, scene: { ...st.scene, id } });
    void syncRuntime();
  }

  function updateScene(patch) {
    const st = getState();
    applyCoreTheme({ ...st, scene: { ...st.scene, ...patch } });
  }

  // Only the most recent selection may paint. A missing file leaves the solid theme usable.
  async function syncRuntime(legacyPath = "") {
    const ticket = ++generation;
    const { id } = getState().scene;
    paint(null);
    refreshUi();
    if (legacyPath) return importImage({ path: legacyPath }, "", true);
    if (!managedId(id)) return;
    try {
      const record = await invoke("theme_wallpaper_load", { id });
      if (record?.id !== id || ticket !== generation) throw new Error("Stale wallpaper");
      const image = await decodeImage(record);
      if (ticket !== generation) return;
      paint(image);
      const swatch = root?.querySelector('[data-scene="' + id + '"] .ts-art');
      if (swatch) {
        swatch.replaceChildren();
        element(swatch, "img").src = image.preview;
      }
    } catch {
      if (ticket === generation) select("");
    }
  }

  async function importImage(source, label, migrating = false) {
    if (busy) return;
    busy = true;
    // A failed import must leave any outstanding load of the current theme intact.
    const ticket = generation;
    let created;
    root?.setAttribute("aria-busy", "true");
    try {
      const args = source instanceof File ? await fileBody(source) : source;
      const record = await invoke("theme_wallpaper_import", args);
      created = record?.id;
      const image = await decodeImage(record);
      if (ticket !== generation) return;
      const st = getState();
      const item = {
        id: image.id, mode: "auto", effect: "none", ...image.colors,
        name: label.replace(/\.[^.]+$/, "").trim().slice(0, 48) || t("我的主题", "My theme"),
      };
      generation++;
      applyCoreTheme({ ...st, scene: { ...st.scene, id: item.id }, custom: [...st.custom, item] });
      created = null;
      paint(image);
      editing = migrating ? "" : item.id;
      refreshUi();
      if (editing) root.querySelector("#ts-name")?.focus();
    } catch {
      if (!migrating && ticket === generation) {
        toast(t("无法导入图片。请选择 20 MiB 以内的静态 PNG、JPEG 或 WebP。",
          "Cannot import image. Choose a static PNG, JPEG or WebP up to 20 MiB."), true);
      }
    } finally {
      if (managedId(created) && !getState().custom.some(item => item.id === created)) {
        await remove(created).catch(() => {});
      }
      busy = false;
      root?.removeAttribute("aria-busy");
    }
  }

  async function deleteTheme(id) {
    if (busy) return;
    busy = true;
    try {
      await remove(id);
      previews.delete(id);
      const st = getState();
      const active = st.scene.id === id;
      editing = "";
      applyCoreTheme({ ...st, custom: st.custom.filter(s => s.id !== id),
        scene: active ? { ...st.scene, id: "" } : st.scene });
      if (active) void syncRuntime();
      else refreshUi();
    } catch {
      toast(t("无法删除图片主题", "Could not delete the image theme"), true);
    } finally {
      busy = false;
    }
  }

  function editForm(parent, item) {
    const editor = element(parent, "form", "ts-editor");
    function field(name, tag, id) {
      const label = element(editor, "label", "", name);
      const input = element(label, tag, "tight");
      input.id = id;
      return input;
    }
    const name = field(t("名称", "Name"), "input", "ts-name");
    name.maxLength = 48;
    name.value = themeName(item);
    function choose(label, id, options, selected) {
      const input = field(label, "select", id);
      for (const [value, pair] of Object.entries(options)) input.add(new Option(t(...pair), value));
      input.value = selected;
      return input;
    }
    const mode = choose(t("明暗", "Appearance"), "ts-mode", { ...modes, auto: ["自动取色", "From image"] }, item.mode);
    const effect = choose(t("动态效果", "Effect"), "ts-effect", effects, item.effect);
    const actions = element(editor, "div", "ts-actions");
    element(actions, "button", "btn small primary", t("保存", "Save")).type = "submit";
    button(actions, t("取消", "Cancel"), () => { editing = ""; refreshUi(); });
    const del = button(actions, t("删除", "Delete"), () => {
      del.textContent = t("确认删除", "Confirm deletion");
      del.onclick = () => void deleteTheme(item.id);
    });
    del.id = "ts-delete";
    editor.onsubmit = event => {
      event.preventDefault();
      const st = getState();
      const patch = { name: name.value.trim() || themeName(item), mode: mode.value, effect: effect.value };
      applyCoreTheme({ ...st, custom: st.custom.map(s => s.id === item.id ? { ...s, ...patch } : s) });
      editing = "";
      refreshUi();
    };
  }

  function renderThemes(panel, st) {
    const modesBar = element(panel, "div", "ts-modes");
    modesBar.id = "theme-seg";
    for (const [id, pair] of Object.entries(modes)) {
      const option = button(modesBar, t(...pair), () => select("", id), "ts-mode");
      option.dataset.mode = id;
      option.setAttribute("aria-pressed", String(!st.scene.id && st.mode === id));
    }

    const grid = element(panel, "div", "ts-grid");
    grid.id = "ts-scenes";
    for (const item of [...SCENES, ...st.custom]) {
      const custom = managedId(item.id);
      const title = custom ? themeName(item) : t(item.name, item.en);
      const cell = element(grid, "div", "ts-cell");
      const card = button(cell, "", () => select(item.id), "ts-card ts-scene");
      card.dataset.scene = item.id;
      card.setAttribute("aria-pressed", String(st.scene.id === item.id));
      const swatch = element(card, "span", "ts-art");
      if (custom) {
        swatch.style.setProperty("--ts-hue", String(item.hue));
        if (previews.has(item.id)) element(swatch, "img").src = previews.get(item.id);
        const edit = button(cell, t("编辑", "Edit"), () => {
          editing = item.id;
          refreshUi();
          root.querySelector("#ts-name").focus();
        }, "ts-edit");
        edit.setAttribute("aria-label", edit.textContent + " " + title);
      }
      element(card, "span", "ts-title", title);
      card.title = title + " · " + t(...effects[item.effect]);
    }
    const file = element(panel, "input");
    file.type = "file";
    file.id = "ts-file";
    file.hidden = true;
    file.accept = "image/png,image/jpeg,image/webp";
    file.onchange = () => {
      const image = file.files[0];
      if (image) void importImage(image, image.name);
      file.value = "";
    };
    const add = button(panel, t("＋ 发图制作全窗主题", "+ Create a window theme"), () => file.click(), "ts-drop");
    add.id = "ts-import";
    element(add, "span", "", t("拖入或粘贴图片 · PNG / JPEG / WebP", "Drop or paste a PNG, JPEG or WebP"));
    const item = st.custom.find(s => s.id === editing);
    if (item) editForm(panel, item);

    const controls = element(panel, "div", "ts-controls");
    for (const [key, label, max] of [
      ["opacity", t("背景强度", "Background strength"), 100],
      ["glass", t("面板通透度", "Panel transparency"), 80],
    ]) {
      const row = element(controls, "label", "ts-slider", label);
      const input = element(row, "input");
      input.type = "range";
      input.id = "ts-scene-" + key;
      input.max = String(max);
      input.value = String(st.scene[key]);
      const value = element(row, "output", "", input.value + "%");
      input.oninput = () => {
        value.value = input.value + "%";
        updateScene({ [key]: Number(input.value) });
      };
    }
    const toggle = element(controls, "label", "ts-switch");
    const motion = element(toggle, "input");
    motion.type = "checkbox";
    motion.id = "ts-motion";
    motion.checked = st.scene.motion;
    motion.onchange = () => updateScene({ motion: motion.checked });
    element(toggle, "span", "ts-switch-track");
    element(toggle, "span", "", t("主题动态效果", "Theme motion"));
  }

  function renderStyles(panel, st) {
    const grid = element(panel, "div", "ts-grid");
    grid.id = "ts-styles";
    for (const [id, name] of Object.entries(STYLES)) {
      const card = button(grid, "", () => {
        applyCoreTheme({ ...getState(), style: id });
        for (const sibling of grid.children) sibling.setAttribute("aria-pressed", String(sibling === card));
      }, "ts-card ts-style");
      card.dataset.style = id;
      card.setAttribute("aria-pressed", String(id === st.style));
      const preview = element(card, "span", "ts-example");
      preview.dataset.uiStyle = id;
      preview.setAttribute("aria-hidden", "true");
      for (const part of ["rail", "heading", "line", "action"]) element(preview, "i", "ts-" + part);
      element(card, "span", "ts-title", name);
    }
  }

  function refreshUi() {
    if (!mounted) return;
    const st = getState();
    const active = root.contains(document.activeElement) ? document.activeElement.dataset : null;
    root.replaceChildren();
    function section(title) {
      const panel = element(root, "section", "ts-section");
      element(panel, "h3", "cardtitle", title);
      return panel;
    }
    renderThemes(section(t("全窗主题", "Window theme")), st);
    renderStyles(section(t("界面风格", "Interface style")), st);
    if (active) {
      const target = [...root.querySelectorAll("button")].find(el =>
        (active.scene && el.dataset.scene === active.scene) || (active.mode && el.dataset.mode === active.mode));
      target?.focus({ preventScroll: true });
    }
  }

  function mountUi() {
    if (!root || mounted) return;
    mounted = true;
    refreshUi();
    const pane = root.closest(".setpane") || root;
    pane.ondragover = event => {
      event.preventDefault();
      root.classList.add("is-over");
    };
    pane.ondragleave = () => root.classList.remove("is-over");
    pane.ondrop = event => {
      event.preventDefault();
      root.classList.remove("is-over");
      const file = event.dataTransfer?.files[0];
      if (file) void importImage(file, file.name);
    };
    document.addEventListener("paste", event => {
      if (!visible() || event.defaultPrevented) return;
      const file = event.clipboardData?.files[0];
      if (!file) return;
      event.preventDefault();
      void importImage(file, file.name);
    });
    // Native WebView drops may suppress DOM drop events.
    if (window.__TAURI_INTERNALS__) {
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (!visible()) return;
        root.classList.toggle("is-over", ["over", "enter"].includes(payload.type));
        if (payload.type === "drop" && payload.paths?.length) {
          const path = payload.paths[0];
          void importImage({ path }, path.split(/[\\/]/).pop());
        }
      }).catch(() => {});
    }
  }

  function nextTheme() {
    const st = getState();
    const items = [...SCENES, ...st.custom];
    select(items[(items.findIndex(s => s.id === st.scene.id) + 1) % items.length].id);
  }
  return { mountUi, refreshUi, syncRuntime, nextTheme };
}
