import "./agent-approval-center.css";

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function action(key, label, onClick, style = "") {
  const button = node("button", "btn small " + style, label);
  button.type = "button";
  button.dataset.control = key;
  button.onclick = onClick;
  return button;
}

// Restrict *grouping*, never infer approval from the tool name. The current
// backend normally bypasses the approval queue for read-only workspace calls.
// Commands (including workspace_check), MCP and unknown tools stay individual.
function batchScope(item, meta) {
  const { tool, args } = item;
  if (!(meta?.workspace || meta?.ws) || !args || typeof args !== "object" || Array.isArray(args)) return null;
  let directory = "";
  if (tool === "agent_wait") {
    if (!Number.isInteger(args.seconds) || args.seconds < 1 || args.seconds > 300 ||
        typeof args.prompt !== "string" || !args.prompt.trim() || args.prompt.length > 1000 ||
        Object.keys(args).some(key => !["seconds", "prompt"].includes(key))) return null;
  } else if (tool === "workspace_read" || tool === "workspace_list") {
    if (!meta.workspace || Object.keys(args).some(key => key !== "path") ||
        typeof args.path !== "string" || /[:*?"<>|\x00-\x1f]/.test(args.path)) return null;
    const parts = args.path.split(/[\\/]/);
    if (parts.some(p => !p || /[.\s]$/.test(p))) return null;
    if (tool === "workspace_read") parts.pop();
    directory = parts.join("/");
  } else return null;
  return JSON.stringify([meta.ws, meta.workspace, tool, directory]);
}

export function createApprovalCenter({ items, session, decide, english }) {
  const t = (zh, en) => english() ? en : zh;
  const selected = new Map();
  let overlay, panel, review, submitting = false, groupBy = "session", outcomes = [];

  function describe(item) {
    const meta = session(item.session);
    const title = meta?.title || t("未命名会话", "Untitled session");
    const workspace = meta?.workspace || meta?.ws || t("工作区未知", "Unknown workspace");
    const args = JSON.stringify(item.args, null, 2);
    const scope = batchScope(item, meta);
    const signature = JSON.stringify([item.id, item.session, item.tool, args, scope, workspace, title]);
    return { item, title, workspace, args, scope, signature };
  }

  function valid(row) {
    return !row.item.busy && !row.item.resolved && items().includes(row.item) &&
      describe(row.item).signature === row.signature;
  }

  function close() {
    overlay?.remove();
    overlay = panel = null;
    if (!submitting) {
      review = null;
      selected.clear();
      outcomes = [];
    }
  }

  function preview(rows, allow) {
    if (submitting || review || !rows.length || rows.some(row => !valid(row))) return refresh();
    if (rows.length > 1 && (!rows[0].scope || rows.some(row => row.scope !== rows[0].scope))) return;
    // Keep an immutable list. New events must never be part of this confirmation.
    review = { rows: rows.slice(), allow };
    render(true);
  }

  async function submit() {
    if (!review || submitting || review.rows.some(row => !valid(row))) return refresh();
    submitting = true;
    const { rows, allow } = review;
    render();
    outcomes = [];
    try {
      for (const row of rows) {
        // A session may stop, finish or approve elsewhere while another IPC is pending.
        let status = "stale";
        if (valid(row)) {
          try { status = await decide(row.item, allow); }
          catch { status = "failed"; }
        }
        outcomes.push({ id: row.item.id, title: row.title, status, allow });
      }
    } finally {
      submitting = false;
      review = null;
      selected.clear();
      if (overlay) render(true);
      else outcomes = [];
    }
  }

  function resultList() {
    const results = node("div", "ac-results");
    results.setAttribute("role", "status");
    for (const { id, title, status, allow } of outcomes) {
      const label = status === "stale" ? t("已失效，未重复处理", "Expired or already handled")
        : status === "failed" ? t("提交失败，请核实后重试", "Failed. Check and retry.")
        : allow ? t("已允许一次", "Allowed once") : t("已拒绝", "Denied");
      results.append(node("div", "ac-" + status, "#" + id + " · " + title + " · " + label));
    }
    return results;
  }

  function describeImpact(item, scope) {
    const tool = String(item.tool || "");
    const args = item.args && typeof item.args === "object" && !Array.isArray(item.args) ? item.args : {};
    if (tool === "agent_wait") {
      const sec = Number.isInteger(args.seconds) ? args.seconds : "?";
      return {
        tag: t("定时唤醒", "Wake timer"),
        level: "warn",
        detail: t(`将在 ${sec} 秒后唤醒本会话`, `Resumes this session in ${sec}s`),
      };
    }
    if (tool === "workspace_read" || tool === "workspace_list") {
      const target = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
      return {
        tag: scope ? t("工作区只读", "Workspace read") : t("单条核对", "Individual"),
        level: scope ? "safe" : "warn",
        detail: t(`读取路径：${target}`, `Read path: ${target}`),
      };
    }
    if (tool.startsWith("mcp__")) {
      return {
        tag: t("外部 MCP · 逐条", "External MCP"),
        level: "caution",
        detail: t("调用外部 MCP 工具，需逐条核对参数", "External MCP tool; review arguments individually"),
      };
    }
    if (/run|exec|shell|cmd|test|check|flash|write|delete|remove|edit/i.test(tool)) {
      return {
        tag: t("命令/写入 · 逐条", "Command / Write"),
        level: "caution",
        detail: t("可能修改文件、运行命令或操作设备，不可批量合并", "May run commands, modify files, or touch devices; individual review required"),
      };
    }
    return {
      tag: t("逐条核对", "Individual"),
      level: "warn",
      detail: t("此操作不在批量范围内，请单独核对参数", "Outside batch scope; review arguments individually"),
    };
  }

  function card(row, selectedScope) {
    const { item, title, workspace, args, scope, signature } = row;
    const impact = describeImpact(item, scope);
    const el = node("article", "ac-request");
    el.dataset.request = item.id;
    const head = node("div", "ac-line ac-card-head");
    const mismatch = !!selectedScope && scope !== selectedScope;
    if (!review && scope) {
      const tick = node("input");
      tick.type = "checkbox";
      tick.dataset.control = "select-" + item.id;
      tick.setAttribute("aria-label", t("选择", "Select") + " #" + item.id + " · " + title + " · " + item.tool);
      tick.disabled = item.busy || mismatch;
      tick.checked = selected.has(item);
      tick.onchange = () => {
        if (tick.checked && valid(row)) selected.set(item, signature);
        else selected.delete(item);
        refresh();
      };
      head.append(tick);
    }
    const badge = node("span", "ac-impact ac-impact-" + impact.level, impact.tag);
    head.append(node("code", "", item.tool), node("span", "ac-id", "#" + item.id), badge);
    if (!review) {
      const acts = node("div", "ac-acts");
      const deny = action("deny-" + item.id, t("拒绝", "Deny"), () => preview([row], false), "danger");
      const allow = action("allow-" + item.id, t("允许一次", "Allow once"), () => preview([row], true));
      deny.disabled = allow.disabled = item.busy;
      acts.append(deny, allow);
      head.append(acts);
    }
    const metaGrid = node("div", "ac-meta");
    const addMeta = (k, v, cls = "") => {
      const cell = node("div", "ac-meta-item" + (cls ? " " + cls : ""));
      cell.append(node("span", "ac-meta-k", k), node("span", "ac-meta-v", v));
      metaGrid.append(cell);
    };
    addMeta(t("会话", "Session"), title + " · " + item.session);
    addMeta(t("工作区", "Workspace"), workspace);
    addMeta(t("影响范围", "Impact"), impact.detail, "wide");
    const byline = node("div", "ac-source", title + " · " + item.session + " · " + workspace);
    byline.hidden = true;
    el.append(head, metaGrid, byline, node("pre", "", args));
    if (item.tool === "agent_wait") el.append(node("small", "ac-warning", t(
      "计时结束将唤醒本会话，可能产生模型费用。", "The timer resumes this session and may incur model charges.")));
    if (!review) {
      const hint = item.busy ? t("正在提交…", "Submitting…")
        : !scope ? (item.tool === "agent_wait" ? t("仅同工作区、参数完整且不超过 5 分钟的提醒能批量处理。", "Only complete timers up to 5 minutes in one workspace can be grouped.")
          : t("此操作不在批量范围内，请单独核对参数。", "This operation requires individual review. Check the arguments."))
        : mismatch ? t("只能勾选同一工作区、工具和目录的请求。", "Match the selected workspace, tool and directory.")
        : "";
      if (hint) el.append(node("small", "", hint));
    } else if (!submitting && !valid(row)) {
      el.append(node("small", "ac-warning", t("请求已变更或失效，请返回核对。", "Changed or expired. Go back to review.")));
    }
    return el;
  }

  function render(reset = false) {
    if (!panel) return;
    const active = document.activeElement?.dataset.control;
    const scroll = panel.querySelector(".ac-list")?.scrollTop || 0;
    const rows = review ? review.rows : items().map(describe);
    const title = review
      ? (review.allow ? t("确认仅允许本次", "Confirm one-time access") : t("确认拒绝", "Confirm denial"))
      : t("待我审批", "Pending approvals");
    const header = node("div", "ac-line ac-head");
    const label = node("h2", "", title + " · " + rows.length);
    label.id = "ag-approval-title";
    const dismiss = action("close", t("关闭", "Close"), close);
    dismiss.dataset.cancel = "";
    header.append(label);
    if (!review) {
      const group = node("select");
      group.dataset.control = "group";
      group.setAttribute("aria-label", t("分组方式", "Group by"));
      group.add(new Option(t("按会话", "By session"), "session"));
      group.add(new Option(t("按工具", "By tool"), "tool"));
      group.value = groupBy;
      group.onchange = () => { groupBy = group.value; render(true); };
      header.append(group);
    }
    header.append(dismiss);
    const hint = node("p", "ac-note", review
      ? t("仅处理下列请求，后到请求不加入本次确认。不会更改会话权限。", "Only these requests are included. Later arrivals and session permissions are unaffected.")
      : t("仅限 KDock 普通 Agent。外部客户端仍需在原处确认。命令、写入及外部工具需逐条核对。", "KDock Agent sessions only. Approve external clients in their own apps. Review commands, writes and external tools individually."));
    const list = node("div", "ac-list");
    const footer = node("div", "ac-line ac-foot");
    if (review) {
      for (const row of rows) list.append(card(row));
      const back = action("back", t("返回", "Back"), () => { review = null; render(true); });
      back.disabled = submitting;
      const label = submitting ? t("正在提交…", "Submitting…") : review.allow ? t("确认允许一次", "Allow once") : t("确认拒绝", "Deny");
      const confirm = action("confirm", label + " · " + rows.length, submit, review.allow ? "primary" : "danger");
      confirm.disabled = submitting || rows.some(row => !valid(row));
      footer.append(back, confirm);
    } else {
      if (outcomes.length) list.append(resultList());
      if (!rows.length) list.append(node("p", "ac-empty", t("所有会话都没有待审批操作。", "No pending approvals in any session.")));
      const groups = new Map();
      const scope = rows.find(row => selected.has(row.item))?.scope;
      for (const row of rows) {
        const id = row.item[groupBy];
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(row);
      }
      for (const [id, group] of groups) {
        const heading = groupBy === "session" ? group[0].title : id;
        list.append(node("h3", "", heading + " · " + group.length));
        for (const row of group) list.append(card(row, scope));
      }
      const chosen = rows.filter(row => selected.has(row.item));
      const eligible = rows.some(row => row.scope);
      const label = chosen.length ? t("已选 ", "Selected ") + chosen.length
        : eligible ? t("勾选同类请求以批量处理", "Select matching requests to group them")
        : t("当前请求需逐条确认", "Review these requests individually");
      footer.append(node("span", "", label));
      footer.hidden = !rows.length;
      if (eligible) for (const allow of [false, true]) {
        const text = allow ? t("允许选中一次", "Allow selected once") : t("拒绝选中", "Deny selected");
        const button = action(allow ? "allow-selected" : "deny-selected", text, () => preview(chosen, allow), allow ? "primary" : "danger");
        button.disabled = !chosen.length;
        footer.append(button);
      }
    }
    panel.replaceChildren(header, hint, list, footer);
    if (!reset) list.scrollTop = scroll;
    if (panel.isConnected) {
      const restore = !reset && active && panel.querySelector('[data-control="' + CSS.escape(active) + '"]:enabled');
      (restore || dismiss).focus({ preventScroll: true });
    }
  }

  function refresh() {
    if (!panel || submitting) return;
    for (const [item, signature] of selected) {
      if (!valid({ item, signature })) selected.delete(item);
    }
    render();
  }

  function show() {
    if (overlay) return;
    overlay = node("div", "kdmodal");
    overlay.id = "ag-approval-center";
    panel = node("section", "ac-panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", "ag-approval-title");
    overlay.append(panel);
    overlay.onclick = event => { if (event.target === overlay) close(); };
    render(true);
    document.body.append(overlay);
  }

  return { show, refresh };
}
