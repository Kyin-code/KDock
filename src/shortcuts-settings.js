import { SHORTCUT_DEFS, eventToShortcut } from "./shortcuts.js";

/**
 * 设置 → 快捷键。root 是 setpane 容器；会自己创建搜索框、分组和录制交互。
 */
export function mountShortcutSettings({ root, manager, getLang }) {
  if (!root || !manager) throw new Error("mountShortcutSettings needs root and manager");
  const lang = () => (typeof getLang === "function" ? getLang() : "zh");
  const pick = (zh, en) => (lang() === "en" ? en : zh);
  let query = "";
  let recording = null;
  let message = null;
  let messageTone = "";

  root.innerHTML = `
    <div class="sc-toolbar">
      <input class="dirinput sc-search" type="search" autocomplete="off" />
      <span class="grow"></span>
      <span class="sc-custom-count"></span>
      <button type="button" class="btn small sc-reset-all"></button>
    </div>
    <div class="sc-summary"></div>
    <div class="sc-message" role="status" aria-live="polite"></div>
    <div class="sc-groups"></div>
    <p class="hint sc-footnote"></p>
  `;
  const search = root.querySelector(".sc-search");
  const resetAll = root.querySelector(".sc-reset-all");
  const groups = root.querySelector(".sc-groups");
  const messageEl = root.querySelector(".sc-message");
  const countEl = root.querySelector(".sc-custom-count");

  const setMessage = (text, tone = "") => {
    message = text;
    messageTone = tone;
    messageEl.textContent = text;
    messageEl.className = "sc-message" + (tone ? " " + tone : "");
  };
  const stopRecording = () => {
    if (recording) window.removeEventListener("keydown", onRecordKey, true);
    recording = null;
    manager.setSuspended(false);
  };
  const onRecordKey = (event) => {
    if (!recording) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === "Escape") {
      setMessage(pick("已取消录制", "Recording cancelled"));
      stopRecording();
      render();
      return;
    }
    const chord = eventToShortcut(event);
    if (!chord) return;
    const disabling = !event.ctrlKey && !event.altKey && !event.shiftKey &&
      (event.key === "Backspace" || event.key === "Delete");
    const result = manager.setBinding(recording.id, disabling ? "" : chord);
    if (!result.ok) {
      if (result.error === "conflict") {
        const other = result.conflict;
        setMessage(
          pick(`与「${other.titleZh}」冲突（${manager.labelFor(other.id)}），未保存`,
            `Conflicts with “${other.titleEn}” (${manager.labelFor(other.id)}); not saved`),
          "err",
        );
      } else {
        setMessage(pick("这个组合键不能用于全局动作，请加 Ctrl 或 Alt", "This key needs Ctrl or Alt for a global action"), "err");
      }
      stopRecording();
      render();
      return;
    }
    setMessage(
      disabling
        ? pick("已停用这个动作的快捷键", "Shortcut disabled")
        : pick(`已保存 ${result.binding}`, `Saved ${result.binding}`),
      "ok",
    );
    stopRecording();
    render();
  };
  const startRecording = (def, button) => {
    stopRecording();
    recording = { id: def.id };
    manager.setSuspended(true);
    button.textContent = pick("按下组合键…", "Press shortcut…");
    button.classList.add("recording");
    button.focus();
    setMessage(pick("按 Esc 取消；按 Backspace / Delete 停用", "Press Esc to cancel; Backspace / Delete disables"), "recording");
    window.addEventListener("keydown", onRecordKey, true);
  };

  const makeRow = (def) => {
    const row = document.createElement("div");
    row.className = "sc-action";
    row.dataset.action = def.id;
    const copy = document.createElement("div");
    copy.className = "sc-action-copy";
    const title = document.createElement("b");
    title.textContent = lang() === "en" ? def.titleEn : def.titleZh;
    const desc = document.createElement("span");
    desc.textContent = lang() === "en" ? def.descEn : def.descZh;
    copy.append(title, desc);

    const bindingWrap = document.createElement("div");
    bindingWrap.className = "sc-binding";
    const key = document.createElement("button");
    key.type = "button";
    key.className = "shortcutkey";
    key.textContent = manager.labelFor(def.id);
    key.title = pick("点击后按下新的组合键", "Click, then press a new shortcut");
    key.addEventListener("click", () => startRecording(def, key));
    const defLabel = document.createElement("span");
    defLabel.className = "sc-default";
    const customized = manager.hasCustom(def.id);
    defLabel.textContent = customized
      ? pick(`默认 ${def.defaultBinding}`, `Default ${def.defaultBinding}`)
      : pick("默认", "Default");
    bindingWrap.append(key, defLabel);

    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "btn tiny sc-reset";
    reset.textContent = pick("恢复", "Reset");
    reset.disabled = !customized;
    reset.addEventListener("click", () => {
      if (!manager.reset(def.id)) {
        const other = SHORTCUT_DEFS.find((item) => item.id !== def.id && manager.bindingFor(item.id) === def.defaultBinding);
        setMessage(
          other
            ? pick(`默认键 ${def.defaultBinding} 与「${other.titleZh}」冲突，未恢复`,
              `Default ${def.defaultBinding} conflicts with “${other.titleEn}”; not restored`)
            : pick("未能恢复默认快捷键", "Could not restore default shortcut"),
          "err",
        );
      } else {
        setMessage(pick("已恢复默认快捷键", "Default shortcut restored"), "ok");
      }
      render();
    });
    row.append(copy, bindingWrap, reset);
    return row;
  };

  function render() {
    if (recording) stopRecording();
    search.placeholder = pick("搜索动作、说明或组合键", "Search actions, descriptions or shortcuts");
    resetAll.textContent = pick("全部恢复默认", "Reset all");
    resetAll.disabled = manager.customCount() === 0;
    countEl.textContent = manager.customCount()
      ? pick(`${manager.customCount()} 项已自定义`, `${manager.customCount()} customized`)
      : pick("全部为默认值", "All defaults");
    root.querySelector(".sc-summary").textContent = pick(
      `${manager.defs.length} 个可配置动作。录制新组合键后立即生效；同一个组合键不能绑定两个动作。`,
      `${manager.defs.length} configurable actions. New shortcuts apply immediately; one chord cannot run two actions.`,
    );
    root.querySelector(".sc-footnote").textContent = pick(
      "导航默认使用 Ctrl+Alt+数字。为避免误触，普通字母或数字必须搭配 Ctrl / Alt；F1、F7、F11 等功能键可以单独使用。",
      "Navigation defaults use Ctrl+Alt+numbers. Plain letters/numbers require Ctrl or Alt; function keys such as F1, F7 and F11 may be used alone.",
    );
    if (message) setMessage(message, messageTone);
    groups.replaceChildren();
    const q = query.trim().toLowerCase();
    let visible = 0;
    for (const group of manager.groups) {
      const matches = manager.defs.filter((def) => {
        if (def.group !== group.id) return false;
        if (!q) return true;
        const title = `${def.titleZh} ${def.titleEn}`.toLowerCase();
        const desc = `${def.descZh} ${def.descEn}`.toLowerCase();
        return title.includes(q) || desc.includes(q) || manager.labelFor(def.id).toLowerCase().includes(q);
      });
      if (!matches.length) continue;
      visible += matches.length;
      const section = document.createElement("section");
      section.className = "sc-group";
      const heading = document.createElement("div");
      heading.className = "sc-group-title";
      heading.textContent = lang() === "en" ? group.titleEn : group.titleZh;
      section.appendChild(heading);
      for (const def of matches) section.appendChild(makeRow(def));
      groups.appendChild(section);
    }
    if (!visible) {
      const empty = document.createElement("div");
      empty.className = "sc-empty";
      empty.textContent = pick("没有匹配的动作", "No matching actions");
      groups.appendChild(empty);
    }
    root.dataset.shortcutsReady = "1";
  }

  search.addEventListener("input", () => {
    query = search.value;
    render();
    search.focus();
  });
  resetAll.addEventListener("click", () => {
    manager.resetAll();
    setMessage(pick("全部快捷键已恢复默认", "All shortcuts restored to defaults"), "ok");
    render();
  });
  render();
  return {
    refresh: render,
    stopRecording,
    destroy() {
      stopRecording();
      root.replaceChildren();
    },
  };
}
