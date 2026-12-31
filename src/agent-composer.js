import { invoke } from "@tauri-apps/api/core";
import { mountComposerHighlight } from "./agent-composer-highlight.js";

const COMMANDS = [
  {
    cmd: "goal",
    zh: "设定长期目标并开始执行",
    en: "Set a persistent goal and start working",
  },
  { cmd: "compact", zh: "压缩当前上下文", en: "Compact the current context" },
  { cmd: "new", zh: "新建会话", en: "Start a new session" },
  { cmd: "model", zh: "查看或切换模型", en: "View or switch models" },
  {
    cmd: "perm",
    zh: "切换权限：只读 / 需要批准 / 自动",
    en: "Switch permission: read-only / ask / auto",
  },
  { cmd: "stop", zh: "停止当前轮", en: "Stop the current turn" },
  { cmd: "rename", zh: "重命名当前会话", en: "Rename the current session" },
  { cmd: "skills", zh: "列出已启用技能", en: "List enabled skills" },
  { cmd: "timer", zh: "创建倒计时任务", en: "Create a countdown task" },
  { cmd: "at", zh: "创建定时任务", en: "Create a scheduled task" },
  { cmd: "help", zh: "查看全部命令", en: "Show all commands" },
];

let shared = null;

export function bindAgentComposer(deps) {
  if (shared) return shared;
  const {
    en, toast, confirm, getMeta, getSessions, getLang, newSession,
    updateHeader, sendText, sendPendingNow, uiScale, setGoal,
  } = deps;
  const el = (id) => document.getElementById(id);
  const l = (zh, english) => (getLang() === "en" ? english : zh);
  let custom = [];
  let matches = [];
  let active = 0;
  const policySelects = [];
  let unifiedModel = null;
  let composerHighlight = null;

  // Reasoning options change with the provider. Keep the native select as the
  // source of truth for labels, selection, and disabled state.
  const syncSelect = ({ select, trigger, menu, wrap, level, getDescriptions }) => {
    const selected = select.selectedOptions[0];
    trigger.disabled = select.disabled || !selected;
    const onDemand = select.id === "ag-perm" && select.value === "ask";
    trigger.querySelector(".agselect-value").textContent = onDemand
      ? l("按需审批", "On demand") : selected?.textContent.trim() || "";
    trigger.dataset.level = level(select.value);
    trigger.dataset.tip = [select.dataset.tip || select.title, selected?.dataset.description].filter(Boolean).join(" · ");
    if (wrap.hidden || trigger.disabled) {
      menu.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
    }
    const descriptions = getDescriptions();
    const options = [...select.options];
    if (menu.children.length !== options.length ||
        options.some((o, i) => menu.children[i].dataset.value !== o.value)) {
      menu.replaceChildren(...options.map(option => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "agselect-option";
        row.dataset.value = option.value;
        row.dataset.level = level(option.value);
        row.setAttribute("role", "option");
        row.innerHTML = '<span class="agselect-copy"><b></b><small></small></span><span class="agselect-check" aria-hidden="true">✓</span>';
        return row;
      }));
    }
    options.forEach((opt, i) => {
      const row = menu.children[i];
      row.querySelector("b").textContent = opt.textContent.trim();
      row.querySelector("small").textContent = opt.dataset.description || descriptions[opt.value] || "";
      row.classList.toggle("selected", opt.selected);
      row.setAttribute("aria-selected", String(opt.selected));
      row.tabIndex = opt.selected ? 0 : -1;
    });
  };

  const closePolicyMenus = (except = null) => {
    for (const entry of policySelects) {
      if (entry.menu === except) continue;
      entry.menu.hidden = true;
      entry.trigger.setAttribute("aria-expanded", "false");
    }
    if (unifiedModel && unifiedModel.menu !== except) {
      unifiedModel.menu.hidden = true;
      unifiedModel.trigger.setAttribute("aria-expanded", "false");
    }
  };

  /**
   * V5 REQ-03: Unified Model Name + Reasoning Effort selector control.
   * Displays pure model name only (no vendor prefix / tok/s in button), with
   * reasoning effort pill inline and both selectors inside one cohesive popover.
   */
  const syncUnifiedModel = () => {
    if (!unifiedModel) return;
    const { modelSelect, reasonSelect, trigger, menu, modelList, reasonSection, reasonList } = unifiedModel;
    const selectedModel = modelSelect.selectedOptions[0];
    const modelLabel = selectedModel?.textContent.trim() || l("选择模型", "Select model");
    const reasonWrap = el("ag-reasoning-wrap");
    const hasReasoning = !!(reasonSelect && reasonSelect.options.length > 0 && (!reasonWrap || !reasonWrap.hidden));
    const selectedReason = hasReasoning ? reasonSelect.selectedOptions[0] : null;
    const reasonLabel = selectedReason?.textContent.trim() || "";

    trigger.disabled = modelSelect.disabled;
    const valueEl = trigger.querySelector(".agselect-value");
    if (valueEl) valueEl.textContent = modelLabel;
    const pillEl = trigger.querySelector(".agselect-effort-pill");
    if (pillEl) {
      pillEl.hidden = !hasReasoning || !reasonLabel;
      pillEl.textContent = reasonLabel;
    }
    const tipParts = [
      selectedModel?.dataset.fullTip || modelLabel,
      hasReasoning && reasonLabel ? `${l("思考强度", "Reasoning")}: ${reasonLabel}` : "",
      selectedReason?.dataset.description || "",
    ].filter(Boolean);
    trigger.dataset.tip = tipParts.join(" · ");
    trigger.title = trigger.dataset.tip;

    // Sync model rows
    const modelOpts = [...modelSelect.options];
    modelList.replaceChildren(...modelOpts.map((opt) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "agselect-option agunified-model-opt" + (opt.selected ? " selected" : "");
      row.dataset.value = opt.value;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(opt.selected));
      row.tabIndex = opt.selected ? 0 : -1;
      const copy = document.createElement("span");
      copy.className = "agselect-copy";
      const b = document.createElement("b");
      b.textContent = opt.textContent.trim();
      const small = document.createElement("small");
      small.textContent = opt.dataset.meta || "";
      copy.append(b, small);
      const check = document.createElement("span");
      check.className = "agselect-check";
      check.setAttribute("aria-hidden", "true");
      check.textContent = "✓";
      row.append(copy, check);
      return row;
    }));

    // Sync reasoning effort section
    reasonSection.hidden = !hasReasoning;
    const reasonHead = reasonSection.querySelector(".agunified-sec-title");
    if (reasonHead) reasonHead.textContent = l("思考强度", "Reasoning effort");
    const reasonNote = reasonSection.querySelector(".agunified-sec-note");
    if (reasonNote) {
      reasonNote.textContent = selectedReason?.dataset.description || "";
      reasonNote.hidden = !reasonNote.textContent;
    }
    if (hasReasoning) {
      const rOpts = [...reasonSelect.options];
      reasonList.replaceChildren(...rOpts.map((opt) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "agunified-effort-opt" + (opt.selected ? " selected" : "");
        btn.dataset.value = opt.value;
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", String(opt.selected));
        btn.disabled = reasonSelect.disabled;
        btn.textContent = opt.textContent.trim();
        if (opt.dataset.description) btn.title = opt.dataset.description;
        return btn;
      }));
    } else {
      reasonList.replaceChildren();
    }
  };

  const bindUnifiedModelSelect = () => {
    const modelSelect = el("ag-quick-model");
    const reasonSelect = el("ag-reasoning");
    const wrap = modelSelect?.closest(".agctl");
    if (!modelSelect || !wrap || unifiedModel) return;

    const trigger = document.createElement("button");
    trigger.id = "ag-model-unified-trigger";
    trigger.type = "button";
    trigger.className = "agselect-trigger agmodel-unified-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.innerHTML = '<span class="agselect-value"></span><span class="agselect-effort-pill" hidden></span><span class="agselect-chev">⌄</span>';

    const menu = document.createElement("div");
    menu.id = "ag-model-unified-menu";
    menu.className = "agselect-menu agmodel-unified-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;

    const modelSection = document.createElement("div");
    modelSection.className = "agunified-section";
    modelSection.dataset.section = "models";
    const modelTitle = document.createElement("div");
    modelTitle.className = "agunified-sec-title";
    modelTitle.textContent = l("模型", "Model");
    const modelList = document.createElement("div");
    modelList.className = "agunified-model-list";
    modelSection.append(modelTitle, modelList);

    const reasonSection = document.createElement("div");
    reasonSection.className = "agunified-section agunified-reason-sec";
    reasonSection.dataset.section = "reasoning";
    reasonSection.hidden = true;
    const reasonTitle = document.createElement("div");
    reasonTitle.className = "agunified-sec-title";
    reasonTitle.textContent = l("思考强度", "Reasoning effort");
    const reasonList = document.createElement("div");
    reasonList.className = "agunified-effort-list";
    const reasonNote = document.createElement("div");
    reasonNote.className = "agunified-sec-note";
    reasonNote.hidden = true;
    reasonSection.append(reasonTitle, reasonList, reasonNote);

    menu.append(modelSection, reasonSection);
    trigger.setAttribute("aria-controls", menu.id);
    menu.setAttribute("aria-labelledby", trigger.id);

    wrap.append(trigger);
    const menuHost = wrap.closest("dialog") || el("ui-root") || document.body;
    menuHost.append(menu);
    wrap.classList.add("agselect-ready");

    unifiedModel = {
      modelSelect,
      reasonSelect,
      wrap,
      trigger,
      menu,
      modelList,
      reasonSection,
      reasonList,
    };

    modelList.onclick = (event) => {
      const row = event.target.closest(".agunified-model-opt");
      if (!row || modelSelect.disabled) return;
      modelSelect.value = row.dataset.value;
      syncUnifiedModel();
      closePolicyMenus();
      trigger.focus({ preventScroll: true });
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
    };

    reasonList.onclick = (event) => {
      const btn = event.target.closest(".agunified-effort-opt");
      if (!btn || !reasonSelect || reasonSelect.disabled) return;
      reasonSelect.value = btn.dataset.value;
      syncUnifiedModel();
      reasonSelect.dispatchEvent(new Event("change", { bubbles: true }));
    };

    menu.onkeydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePolicyMenus();
        trigger.focus({ preventScroll: true });
        return;
      }
      if (event.key === "Tab") {
        closePolicyMenus();
        trigger.focus({ preventScroll: true });
      }
    };

    trigger.onclick = (event) => {
      event.stopPropagation();
      const open = menu.hidden;
      closePolicyMenus(menu);
      if (open) {
        modelTitle.textContent = l("模型", "Model");
        syncUnifiedModel();
      }
      menu.hidden = !open;
      trigger.setAttribute("aria-expanded", open ? "true" : "false");
      if (!open) return;
      const rect = trigger.getBoundingClientRect();
      const host = el("ui-root");
      const scale = host ? (uiScale?.() || 1) : 1;
      const hr = host ? host.getBoundingClientRect() : { left: 0, bottom: window.innerHeight, width: window.innerWidth };
      const vw = hr.width / scale;
      const width = Math.min(286, vw - 16);
      menu.style.width = width + "px";
      menu.style.left = Math.max(8, Math.min((rect.left - hr.left) / scale, vw - width - 8)) + "px";
      const bottom = (hr.bottom - rect.top) / scale + 6;
      menu.style.bottom = bottom + "px";
      menu.style.maxHeight = Math.max(140, (hr.bottom - (hr.top || 0)) / scale - bottom - 8) + "px";
      const selected = menu.querySelector(".agunified-model-opt.selected");
      selected?.scrollIntoView({ block: "nearest" });
      selected?.focus({ preventScroll: true });
    };

    document.addEventListener("pointerdown", (event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest(".agselect-menu") || trigger.contains(event.target)) return;
      closePolicyMenus();
    }, true);

    syncUnifiedModel();
  };

  const bindPolicySelect = (selectId, getDescriptions = () => ({}), level = () => "default") => {
    const select = el(selectId);
    const wrap = select?.closest(".agctl");
    if (!select || !wrap || policySelects.some((item) => item.select === select)) return;
    const trigger = document.createElement("button");
    trigger.id = `${selectId}-trigger`;
    trigger.type = "button";
    trigger.className = "agselect-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.innerHTML = '<span class="agselect-value"></span><span class="agselect-chev">⌄</span>';
    const menu = document.createElement("div");
    menu.id = `${selectId}-menu`;
    menu.className = "agselect-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;
    trigger.setAttribute("aria-controls", menu.id);
    menu.setAttribute("aria-labelledby", trigger.id);
    wrap.append(trigger);
    // Keep menus inside their owning Top-Layer <dialog> when rendered inside one.
    const menuHost = wrap.closest("dialog") || el("ui-root") || document.body;
    menuHost.append(menu);
    wrap.classList.add("agselect-ready");
    const entry = { select, wrap, trigger, menu, level, getDescriptions };
    policySelects.push(entry);
    menu.onclick = (event) => {
      const row = event.target.closest(".agselect-option");
      if (!row || select.disabled) return;
      select.value = row.dataset.value;
      syncSelect(entry);
      closePolicyMenus();
      trigger.focus({preventScroll: true});
      select.dispatchEvent(new Event("change", { bubbles: true }));
    };
    menu.onkeydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePolicyMenus();
        trigger.focus({ preventScroll: true });
        return;
      }
      if (event.key === "Tab") {
        closePolicyMenus();
        trigger.focus({preventScroll:true});
        return;
      }
      const delta = { ArrowUp: -1, ArrowDown: 1 }[event.key];
      if (!delta) return;
      event.preventDefault();
      const rows = [...menu.children];
      rows[(rows.indexOf(document.activeElement) + delta + rows.length) % rows.length].focus();
    };
    trigger.onclick = (event) => {
      event.stopPropagation();
      const open = menu.hidden;
      closePolicyMenus(menu);
      menu.hidden = !open;
      trigger.setAttribute("aria-expanded", open ? "true" : "false");
      if (!open) return;
      const rect = trigger.getBoundingClientRect();
      const host = el("ui-root");
      const scale = host ? (uiScale?.() || 1) : 1;
      const hr = host ? host.getBoundingClientRect() : { left: 0, bottom: window.innerHeight, width: window.innerWidth };
      const vw = hr.width / scale;
      const width = Math.min(selectId === "ag-reasoning" ? 196 : 270, vw - 16);
      menu.style.width = width + "px";
      menu.style.left = Math.max(8, Math.min((rect.left - hr.left) / scale, vw - width - 8)) + "px";
      const bottom = (hr.bottom - rect.top) / scale + 6;
      menu.style.bottom = bottom + "px";
      menu.style.maxHeight = (hr.bottom - (hr.top || 0)) / scale - bottom - 8 + "px";
      const active = menu.querySelector(".selected");
      active?.scrollIntoView({ block: "nearest" });
      active?.focus({preventScroll: true});
    };
    document.addEventListener("pointerdown", (event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest(".agselect-menu") || trigger.contains(event.target)) return;
      closePolicyMenus();
    }, true);
    syncSelect(entry);
  };

  const syncPolicy = () => {
    const meta = getMeta();
    const perm = (meta && meta.perm) || "ask";
    const mode = (meta && meta.sandbox_mode) || "workspace";
    const workspaceNet = !!(meta && meta.sandbox_network);
    const trusted = mode === "trusted";
    const permWrap = el("ag-perm-wrap");
    const sandboxWrap = el("ag-sandbox-wrap");
    if (permWrap) permWrap.dataset.level = perm === "auto" ? "caution" : perm === "ask" ? "warn" : "default";
    if (sandboxWrap) {
      sandboxWrap.dataset.level = trusted ? "caution" : workspaceNet ? "warn" : "default";
    }
    const permSelect = el("ag-perm");
    const sandboxSelect = el("ag-sandbox");
    if (permSelect) permSelect.value = perm;
    if (sandboxSelect) sandboxSelect.value = trusted ? "trusted" : workspaceNet ? "workspace-net" : "workspace";
    policySelects.forEach(syncSelect);
  };

  const resizeGoal = () => {
    const text = el("ag-goal-text");
    if (!text) return;
    const expanded = el("ag-goal-card")?.classList.contains("expanded");
    text.style.height = "auto";
    text.style.height = Math.min(text.scrollHeight, expanded ? 210 : 88) + "px";
  };

  const syncGoal = (force = false) => {
    const card = el("ag-goal-card");
    const text = el("ag-goal-text");
    const count = el("ag-goal-count");
    const meta = getMeta();
    const goal = String((meta && meta.goal) || "");
    if (!card || !text) return;
    card.hidden = !goal;
    if (goal && (force || document.activeElement !== text)) text.value = goal;
    if (count) count.textContent = goal ? `${goal.length} ${en("字")}` : "";
    resizeGoal();
  };

  const saveGoal = async (goal, { run = false } = {}) => {
    let meta = getMeta();
    if (!meta) {
      await newSession(undefined, { keepInput: true });
      meta = getMeta();
      if (!meta) return false;
    }
    const value = String(goal || "").trim();
    try {
      const result = setGoal
        ? await setGoal(meta.id, value)
        : await invoke("agent_session_set_goal", { id: meta.id, goal: value });
      meta.goal = result.goal || "";
      const cached = (getSessions() || []).find((item) => item.id === meta.id);
      if (cached) cached.goal = meta.goal;
      syncGoal(true);
      updateHeader();
      if (run && meta.goal) await sendText("开始执行当前目标。");
      return true;
    } catch (error) {
      toast(String(error));
      return false;
    }
  };

  const hideSlash = () => {
    const pop = el("ag-cmd-hint");
    if (pop) pop.hidden = true;
  };

  const positionSlash = () => {
    const pop = el("ag-cmd-hint");
    const input = el("ag-input");
    const host = input && input.closest('.workpane[data-work="agent"]');
    if (!pop || !input || !host || pop.hidden) return;
    const anchor = input.closest(".inpane") || input;
    const hr = host.getBoundingClientRect();
    const ir = input.getBoundingClientRect();
    const ar = anchor.getBoundingClientRect();
    const scale = uiScale();
    pop.style.left = `${(ir.left - hr.left) / scale}px`;
    pop.style.width = `${ir.width / scale}px`;
    pop.style.bottom = `${(hr.bottom - ar.top) / scale + 6}px`;
  };

  let slashLoadedAt = 0;
  const ensureSlashCustom = () => {
    const now = Date.now();
    if (now - slashLoadedAt < 10000) return;
    slashLoadedAt = now;
    invoke("agent_slash_list").then((list) => {
      custom = Array.isArray(list) ? list : [];
      const pop = el("ag-cmd-hint");
      if (pop && !pop.hidden) refreshSlash();
    }).catch(() => {});
  };

  const refreshSlash = () => {
    const pop = el("ag-cmd-hint");
    const input = el("ag-input");
    if (!pop || !input) return;
    const raw = input.value;
    const body = raw.startsWith("/") ? raw.slice(1) : "";
    if (!raw.startsWith("/") || /\s/.test(body)) {
      hideSlash();
      return;
    }
    ensureSlashCustom();
    const query = body.toLowerCase();
    const all = [
      ...COMMANDS,
      ...custom.map((item) => ({
        cmd: item.name,
        zh: item.description || "自定义指令",
        en: item.description || "Custom command",
      })),
    ];
    matches = all.filter((item) => item.cmd.toLowerCase().startsWith(query)).slice(0, 10);
    active = Math.min(active, Math.max(0, matches.length - 1));
    pop.innerHTML = "";
    pop.hidden = matches.length === 0;
    matches.forEach((item, index) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "agcmdrow" + (index === active ? " active" : "");
      const name = document.createElement("span");
      name.className = "agcmdname";
      name.textContent = "/" + item.cmd;
      const desc = document.createElement("span");
      desc.className = "agcmddesc";
      desc.textContent = getLang() === "en" ? item.en : item.zh;
      row.append(name, desc);
      row.onpointerdown = (event) => event.preventDefault();
      row.onclick = () => chooseSlash(index);
      pop.appendChild(row);
    });
    requestAnimationFrame(positionSlash);
  };

  const chooseSlash = (index = active) => {
    const item = matches[index];
    const input = el("ag-input");
    if (!item || !input) return;
    input.value = "/" + item.cmd + " ";
    hideSlash();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  };

  const handleKey = (event) => {
    if (event.isComposing || event.keyCode === 229) return false;
    const pop = el("ag-cmd-hint");
    const open = pop && !pop.hidden && matches.length > 0;
    if (!open) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      active = (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
      refreshSlash();
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      hideSlash();
      return true;
    }
    if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
      event.preventDefault();
      chooseSlash();
      return true;
    }
    return false;
  };

  const renderPending = (rows, busy) => {
    const box = el("ag-pending");
    if (!box) return;
    box.innerHTML = "";
    box.hidden = rows.length === 0;
    if (!rows.length) return;
    const row = document.createElement("div");
    row.className = "agpending-row";
    const preview = rows
      .map((text) => String(text || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" · ");
    const label = document.createElement("span");
    label.className = "agpending-preview";
    label.textContent = `${en("待发送")}：${preview}`;
    label.title = rows.join("\n\n");
    const count = document.createElement("span");
    count.className = "agpending-count";
    count.textContent = String(rows.length);
    const sendNow = document.createElement("button");
    sendNow.className = "btn small primary";
    sendNow.textContent = en(busy ? "正在中断…" : "全部立即发送");
    sendNow.title = en("停止当前轮，立即发送待发送区的全部内容");
    sendNow.disabled = busy;
    sendNow.onclick = () => sendPendingNow();
    row.append(label, count, sendNow);
    box.appendChild(row);
  };

  const init = () => {
    bindPolicySelect(
      "ag-perm",
      () => ({
        read: l("不会执行写入、设备操作或烧录", "No writes, device actions or flashing"),
        ask: l("本机工作区按需审批，高风险操作先询问", "Ask before risky actions in the local workspace"),
        auto: l("危险动作直接执行，不再逐条确认", "Run risky actions without step-by-step approval"),
      }),
      (value) => value === "auto" ? "caution" : value === "ask" ? "warn" : "default",
    );
    bindPolicySelect(
      "ag-sandbox",
      () => ({
        workspace: l("仅工作区文件，默认禁止网络", "Workspace files only; network blocked"),
        "workspace-net": l("限制文件访问，但允许联网", "Restrict files while allowing network"),
        trusted: l("可直接访问整台电脑和网络", "Direct access to the whole machine and network"),
      }),
      (value) => value === "trusted" ? "caution" : value === "workspace-net" ? "warn" : "default",
    );
    bindUnifiedModelSelect();
    composerHighlight = mountComposerHighlight(el("ag-input"));
    el("ag-goal-text")?.addEventListener("input", () => {
      resizeGoal();
      const count = el("ag-goal-count");
      if (count) count.textContent = `${el("ag-goal-text").value.length} ${en("字")}`;
    });
    if (el("ag-goal-save")) el("ag-goal-save").onclick = () => saveGoal(el("ag-goal-text").value);
    if (el("ag-goal-run")) el("ag-goal-run").onclick = () => saveGoal(el("ag-goal-text").value, { run: true });
    if (el("ag-goal-clear")) {
      el("ag-goal-clear").onclick = async () => {
        if (await confirm(l("清除当前目标？", "Clear the current goal?"), l("清除目标", "Clear goal"))) {
          await saveGoal("");
        }
      };
    }
    if (el("ag-goal-expand")) {
      el("ag-goal-expand").onclick = () => {
        const card = el("ag-goal-card");
        card.classList.toggle("expanded");
        el("ag-goal-expand").textContent = card.classList.contains("expanded") ? l("收起", "Collapse") : l("展开", "Expand");
        resizeGoal();
      };
    }
    invoke("agent_slash_list").then((list) => {
      custom = Array.isArray(list) ? list : [];
    }).catch(() => {});
    const input = el("ag-input");
    const pop = el("ag-cmd-hint");
    const pane = document.querySelector('.workpane[data-work="agent"]');
    if (pane && pop && pop.parentElement !== pane) pane.appendChild(pop);
    input?.addEventListener("input", () => {
      active = 0;
      refreshSlash();
    });
    input?.addEventListener("blur", () => {
      setTimeout(() => {
        if (!document.activeElement?.closest?.(".aginputwrap, .agcmdpop")) hideSlash();
      }, 80);
    });
    document.addEventListener("pointerdown", (event) => {
      if (!(event.target instanceof Element) || !event.target.closest(".aginputwrap, .agcmdpop")) {
        hideSlash();
      }
    }, true);
    document.addEventListener("keydown", (event) => {
      const openEntry = policySelects.find((entry) => !entry.menu.hidden);
      const unifiedOpen = unifiedModel && !unifiedModel.menu.hidden;
      if (event.key === "Escape" && (openEntry || unifiedOpen)) {
        (openEntry ? openEntry.trigger : unifiedModel.trigger).focus({ preventScroll: true });
        closePolicyMenus();
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    window.addEventListener("resize", () => {
      positionSlash();
      closePolicyMenus();
      composerHighlight?.sync();
    });
    window.addEventListener("scroll", (event) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".agselect-menu")) return;
      for (const entry of policySelects) {
        if (entry.menu.hidden) continue;
        if (target === document || target === window || (target instanceof Node && target.contains(entry.trigger))) {
          entry.menu.hidden = true;
          entry.trigger.setAttribute("aria-expanded", "false");
        }
      }
      if (unifiedModel && !unifiedModel.menu.hidden) {
        if (target === document || target === window || (target instanceof Node && target.contains(unifiedModel.trigger))) {
          unifiedModel.menu.hidden = true;
          unifiedModel.trigger.setAttribute("aria-expanded", "false");
        }
      }
    }, true);
    syncGoal();
    syncPolicy();
    syncUnifiedModel();
  };

  shared = {
    syncGoal,
    syncPolicy,
    syncReasoning() {
      syncUnifiedModel();
    },
    syncModel() {
      syncUnifiedModel();
    },
    syncHighlight() {
      composerHighlight?.sync();
    },
    closePolicyMenus,
    saveGoal,
    refreshSlash,
    hideSlash,
    chooseSlash,
    handleKey,
    renderPending,
    init,
  };
  return shared;
}
