/**
 * Command Table Group (`分组`) Manager (REQ-11, lazy-loaded).
 *
 * Structures built-in Linux common commands under the default group ("常用命令" / Default)
 * while letting users create, switch, rename, and delete custom command groups alongside
 * inline command editing and one-click send. Fully backwards-compatible with `agent/commands.json`.
 */

export const DEFAULT_GROUP_ID = "__default__";
export const ALL_GROUPS_ID = "__all__";
const BUILTIN_CATS = new Set(["文件", "文本", "系统", "网络", "权限"]);

export function isBuiltinGroup(group) {
  if (!group || typeof group !== "object") return false;
  if (group.builtin === true) return true;
  return BUILTIN_CATS.has(String(group.name || "").trim());
}

/**
 * Build display-ready group tabs from `CMD_TABLE.groups`:
 * - `all`: shows every group;
 * - `default`: shows the built-in Linux command groups (文件/文本/系统/网络/权限);
 * - one dedicated pill per user-created custom group.
 */
export function buildCmdGroupViews(groups = [], en = (s) => s) {
  const list = Array.isArray(groups) ? groups : [];
  const builtinGroups = list.filter(isBuiltinGroup);
  const customGroups = list.filter((g) => !isBuiltinGroup(g));
  const builtinCount = builtinGroups.reduce((sum, g) => sum + (g.items?.length || 0), 0);
  const totalCount = list.reduce((sum, g) => sum + (g.items?.length || 0), 0);

  const views = [
    { id: ALL_GROUPS_ID, label: en("全部"), count: totalCount, kind: "all", groups: list },
    { id: DEFAULT_GROUP_ID, label: en("默认常用"), count: builtinCount, kind: "default", groups: builtinGroups },
  ];
  for (const g of customGroups) {
    views.push({
      id: `custom:${g.name}`,
      label: g.name,
      count: g.items?.length || 0,
      kind: "custom",
      group: g,
      groups: [g],
    });
  }
  return views;
}

export function findCmdGroupByName(table, rawName, excludeGroup = null) {
  const key = String(rawName ?? "").trim().toLowerCase();
  if (!key || !Array.isArray(table?.groups)) return null;
  return table.groups.find((g) => g !== excludeGroup && String(g?.name || "").trim().toLowerCase() === key) || null;
}

export function createCustomCmdGroup(table, rawName) {
  const name = String(rawName ?? "").trim().slice(0, 40);
  if (!name) return { ok: false, error: "empty" };
  if (!Array.isArray(table?.groups)) return { ok: false, error: "invalid-table" };
  if (findCmdGroupByName(table, name)) {
    return { ok: false, error: "duplicate" };
  }
  const group = { name, builtin: false, items: [] };
  table.groups.push(group);
  return { ok: true, group, viewId: `custom:${group.name}` };
}

export function renameCmdGroup(table, group, rawName, { allowBuiltin = false } = {}) {
  if (!group) return { ok: false, error: "missing" };
  if (!allowBuiltin && isBuiltinGroup(group)) return { ok: false, error: "builtin" };
  if (!Array.isArray(table?.groups)) return { ok: false, error: "invalid-table" };
  const name = String(rawName ?? "").trim().slice(0, 40);
  if (!name) return { ok: false, error: "empty" };
  if (findCmdGroupByName(table, name, group)) {
    return { ok: false, error: "duplicate" };
  }
  const prev = group.name;
  group.name = name;
  return { ok: true, prev, name, viewId: `custom:${name}` };
}

export function renameCustomCmdGroup(table, group, rawName) {
  return renameCmdGroup(table, group, rawName, { allowBuiltin: false });
}

export function deleteCustomCmdGroup(table, group) {
  if (!group || isBuiltinGroup(group)) return { ok: false, error: "builtin" };
  const idx = table.groups.indexOf(group);
  if (idx < 0) return { ok: false, error: "missing" };
  table.groups.splice(idx, 1);
  return { ok: true, index: idx };
}

export async function buildDefaultCommandTable(loadCmdsData) {
  const { CSHELL_CMDS } = await loadCmdsData();
  const groups = [];
  for (const [name, args, desc, grp] of CSHELL_CMDS) {
    let g = groups.find((x) => x.name === grp);
    if (!g) { g = { name: grp, items: [] }; groups.push(g); }
    g.items.push({ name, args, desc });
  }
  return { groups };
}

export async function loadCommandTable({ invoke, sanitizeCommandTable, loadCmdsData, toast, en, setTable, saveTable, buildCmdTable }) {
  let t = null;
  let loadFailed = false;
  try {
    t = await invoke("command_table_get");
  } catch (err) {
    loadFailed = true;
    toast(`${en("读取指令表失败，已暂用默认指令表（未覆盖磁盘文件）：")}${err}`, true);
  }
  if (loadFailed) {
    setTable(await buildDefaultCommandTable(loadCmdsData));
  } else if (t === null || t === undefined) {
    setTable(await buildDefaultCommandTable(loadCmdsData));
    await saveTable();
  } else {
    const clean = sanitizeCommandTable(t);
    if (!clean) {
      toast(en("指令表格式损坏，已暂用默认指令表（未覆盖磁盘文件）"), true);
      setTable(await buildDefaultCommandTable(loadCmdsData));
    } else {
      setTable(clean);
    }
  }
  buildCmdTable();
}

export function filterCmdGroupItems(groups, keyword = "") {
  const kw = String(keyword || "").trim().toLowerCase();
  const out = [];
  for (const g of groups || []) {
    const items = (g.items || []).filter((it) => {
      if (!kw) return true;
      const hay = `${it.name || ""} ${it.args || ""} ${it.desc || ""} ${g.name || ""}`.toLowerCase();
      return hay.includes(kw);
    });
    if (!items.length && kw) continue;
    out.push({ group: g, items });
  }
  return out;
}

/**
 * Full lazy-loaded Command Table & Group Editor controller (REQ-11).
 * Keeps command rendering, custom group CRUD, and drag-sort modal out of the initial bundle.
 */
export function createCmdTableController({
  $,
  en,
  escapeHtml,
  getTable,
  setTable,
  saveTable,
  getDefaults,
  kdForm,
  agConfirm,
  toast,
  fillCmdIntoTx,
  sendPayload,
  getTarget = () => "",
}) {
  const tr = (zh, english) => document.documentElement?.dataset?.lang === "en" ? english : zh;
  let shownTarget = null;
  function refreshTarget() {
    const target = getTarget();
    if (shownTarget === target) return;
    shownTarget = target;
    const label = target ? tr("发送到 ", "Send to ") + target : tr("未连接", "Offline");
    for (const button of $("cmd-table")?.querySelectorAll?.(".cgo[data-send]") || []) {
      button.disabled = !target;
      button.title = button.dataset.tip = label;
      button.setAttribute("aria-label", label);
      button.textContent = label;
    }
  }
  let activeViewId = ALL_GROUPS_ID;

  function render() {
    const box = $("cmd-table");
    if (!box) return;
    const table = getTable();
    const views = buildCmdGroupViews(table.groups, en);
    if (!views.some((v) => v.id === activeViewId)) activeViewId = ALL_GROUPS_ID;
    const activeView = views.find((v) => v.id === activeViewId) || views[0];

    const bar = $("cmd-group-bar");
    if (bar) {
      bar.innerHTML = "";
      for (const v of views) {
        const pill = document.createElement("button");
        pill.type = "button";
        pill.role = "tab";
        pill.className = "cmd-group-pill" + (v.id === activeView.id ? " active" : "");
        pill.setAttribute("aria-selected", String(v.id === activeView.id));
        pill.dataset.cmdGroupView = v.id;
        const lbl = document.createElement("span");
        lbl.textContent = v.label;
        const cnt = document.createElement("span");
        cnt.className = "cmd-group-cnt";
        cnt.textContent = String(v.count);
        pill.append(lbl, cnt);
        pill.onclick = () => {
          activeViewId = v.id;
          render();
        };
        bar.appendChild(pill);
      }
    }

    const grpActs = $("cmd-group-actions");
    if (grpActs) {
      const isCustom = activeView?.kind === "custom" && activeView.group;
      grpActs.hidden = !isCustom;
      if (isCustom && $("cmd-group-active-name")) {
        $("cmd-group-active-name").textContent = activeView.group.name;
      }
    }

    const kw = ($("cmd-filter")?.value || "").trim();
    const filtered = filterCmdGroupItems(activeView?.groups || [], kw);
    box.innerHTML = "";
    for (const { group: g, items } of filtered) {
      const h = document.createElement("div");
      h.className = "navgroup cmdgrp";
      const gt = document.createElement("span");
      gt.textContent = en(g.name) + `（${(g.items || []).length}）`;
      h.append(gt);
      box.appendChild(h);

      for (const it of items) {
        const row = document.createElement("div");
        row.className = "cmdrow";
        const btn = document.createElement("button");
        btn.className = "cname";
        btn.textContent = it.name;
        btn.title = en("填进输入框");
        btn.onclick = () => {
          void fillCmdIntoTx(it.args ? `${it.name} ${it.args}` : it.name);
        };
        const d2 = document.createElement("div");
        d2.className = "cdesc";
        const descShow = en(it.desc || "");
        d2.title = [it.args, descShow].filter(Boolean).join(" — ");
        d2.innerHTML = it.args ? `<code>${escapeHtml(it.args)}</code> — ${escapeHtml(descShow)}` : escapeHtml(descShow);
        const go = document.createElement("button");
        go.className = "btn small cgo";
        if (it.args) {
          go.textContent = tr("填入", "Fill");
          go.title = btn.title;
        } else {
          go.dataset.send = "1";
        }
        go.onclick = async () => {
          if (it.args) {
            await fillCmdIntoTx(`${it.name} ${it.args}`, en("这条要带参数，已填进输入框"));
            return;
          }
          if (!shownTarget || getTarget() !== shownTarget) { refreshTarget(); return; }
          await sendPayload(it.name, false);
        };
        row.append(btn, d2, go);
        box.appendChild(row);
      }
    }
    if (!box.children.length) box.innerHTML = '<p class="hint">' + en("没匹配的命令") + "</p>";
    shownTarget = null;
    refreshTarget();
  }

  async function editCommand(presetGroup) {
    const table = getTable();
    if (!table.groups.length) table.groups.push({ name: en("自定义"), items: [] });
    const v = await kdForm({
      title: en("新增指令"),
      fields: [
        { id: "group", label: en("指令组"), value: presetGroup || table.groups[0].name, ph: en("可以填新组名，会自动创建") },
        { id: "name", label: en("名字"), ph: "reboot" },
        { id: "args", label: en("参数模板"), ph: "[-f]" },
        { id: "desc", label: en("说明"), ph: en("这条是干什么的") },
      ],
    });
    if (!v || !v.name.trim()) return false;
    const gname = v.group.trim() || en("自定义");
    let g = findCmdGroupByName(table, gname);
    const createdGroup = !g;
    if (!g) {
      const created = createCustomCmdGroup(table, gname);
      if (!created.ok) return false;
      g = created.group;
    }
    g.items.push({ name: v.name.trim(), args: v.args.trim(), desc: v.desc.trim() });
    if (!(await saveTable())) {
      g.items.pop();
      if (createdGroup) table.groups.pop();
      return false;
    }
    render();
    toast(en("已加入指令表：") + v.name.trim());
    return true;
  }

  async function editOne(g, it) {
    const v = await kdForm({
      title: en("编辑指令"),
      fields: [
        { id: "name", label: en("名字"), value: it.name },
        { id: "args", label: en("参数模板"), value: it.args || "", ph: "[-l] [dir]" },
        { id: "desc", label: en("说明"), value: it.desc || "", ph: "(optional)" },
      ],
    });
    if (!v) return false;
    const prev = { name: it.name, args: it.args, desc: it.desc };
    it.name = v.name.trim() || it.name;
    it.args = v.args.trim();
    it.desc = v.desc.trim();
    if (!(await saveTable())) {
      Object.assign(it, prev);
      return false;
    }
    render();
    return true;
  }

  function openEditor() {
    const mask = document.createElement("div");
    mask.className = "kdmodal";
    const box = document.createElement("div");
    box.className = "kdbox wide cmdedit";
    const head = document.createElement("div");
    head.className = "kdttl";
    head.textContent = en("指令表编辑器");
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = tr("点击名称填入输入框，发送按钮会显示目标连接。在这里添加、修改或删除命令后会立即保存。",
      "Click a name to fill the input. Send buttons show the target connection. Changes here are saved immediately.");

    const mkBtn = (label, cls, title) => {
      const b = document.createElement("button");
      b.className = "btn small" + (cls ? " " + cls : "");
      b.textContent = label;
      if (title) b.title = title;
      return b;
    };
    const bar = document.createElement("div");
    bar.className = "trow cmdbar";
    const addGrp = mkBtn(en("+ 新增指令组"), "");
    const addCmd = mkBtn(en("+ 新增指令"), "primary");
    const sp = document.createElement("span");
    sp.className = "grow";
    const reset = mkBtn(en("恢复默认"), "danger", en("回到内置的标准 Linux 指令集"));
    const close = mkBtn(en("关闭"), "");
    bar.append(addGrp, addCmd, sp, reset, close);

    const list = document.createElement("div");
    list.className = "cmdlistscroll scrollable";

    let drag = null;
    const clearDrop = () => list.querySelectorAll(".dropb,.dropa").forEach((e) => e.classList.remove("dropb", "dropa"));
    const mkGrip = (title, target, onStart) => {
      const el = document.createElement("span");
      el.className = "grip";
      el.textContent = "⋮⋮";
      el.title = title;
      el.draggable = true;
      el.ondragstart = (e) => {
        onStart();
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setDragImage(target, 10, 10); } catch (_) {}
        target.classList.add("dragging");
      };
      el.ondragend = () => { drag = null; target.classList.remove("dragging"); clearDrop(); };
      return el;
    };
    const dragOver = (e, node, kind, g) => {
      if (!drag || drag.kind !== kind) return;
      if (kind === "item" && drag.g !== g) return;
      e.preventDefault();
      const r = node.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      node.classList.toggle("dropb", !after);
      node.classList.toggle("dropa", after);
    };
    const dropOn = async (e, node, kind, g, it) => {
      if (!drag || drag.kind !== kind) return;
      if (kind === "item" && drag.g !== g) return;
      e.preventDefault();
      const table = getTable();
      const r = node.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      let prevGroups = null;
      let prevItems = null;
      if (kind === "group") {
        const from = table.groups.indexOf(drag.g);
        if (from < 0 || drag.g === g) { clearDrop(); return; }
        prevGroups = table.groups.slice();
        table.groups.splice(from, 1);
        const to = table.groups.indexOf(g) + (after ? 1 : 0);
        table.groups.splice(to, 0, drag.g);
      } else {
        const items = g.items || (g.items = []);
        const from = items.indexOf(drag.it);
        if (from < 0 || drag.it === it) { clearDrop(); return; }
        prevItems = items.slice();
        items.splice(from, 1);
        const to = items.indexOf(it) + (after ? 1 : 0);
        items.splice(to, 0, drag.it);
      }
      drag = null;
      clearDrop();
      if (!(await saveTable())) {
        if (prevGroups) table.groups = prevGroups;
        if (prevItems) g.items = prevItems;
      }
      render();
      redraw();
    };

    const closeMask = () => { mask.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = (e) => {
      const modals = document.querySelectorAll(".kdmodal");
      if (e.key === "Escape" && modals[modals.length - 1] === mask) {
        e.preventDefault();
        e.stopPropagation();
        closeMask();
      }
    };
    document.addEventListener("keydown", onKey);
    close.onclick = closeMask;
    mask.onclick = (e) => { if (e.target === mask) closeMask(); };

    const redraw = () => {
      const table = getTable();
      list.innerHTML = "";
      if (!table.groups.length) {
        list.innerHTML = '<p class="hint">' + en("（空的：点「+ 新增指令组」或者「恢复默认」）") + "</p>";
        return;
      }
      for (const g of table.groups) {
        const gh = document.createElement("div");
        gh.className = "cmdeditgrp";
        const gt = document.createElement("b");
        gt.textContent = en(g.name);
        const gn = document.createElement("span");
        gn.className = "lb";
        gn.textContent = `${(g.items || []).length} ${en("条")}`;
        const gSp = document.createElement("span");
        gSp.className = "grow";
        const gRen = mkBtn("✎", "", en("改组名"));
        const gDel = mkBtn("✕", "danger", en("删掉这个组（连同组里的指令）"));
        const addHere = mkBtn(en("+ 加一条到本组"), "", en("往这个组里加一条指令"));
        const gGrip = mkGrip(en("拖动排序（整个指令组）"), gh, () => { drag = { kind: "group", g }; });
        gh.ondragover = (e) => dragOver(e, gh, "group", null);
        gh.ondragleave = () => gh.classList.remove("dropb", "dropa");
        gh.ondrop = (e) => dropOn(e, gh, "group", g, null);
        gh.append(gGrip, gt, gn, gSp, addHere, gRen, gDel);
        list.appendChild(gh);

        gRen.onclick = async () => {
          const v = await kdForm({ title: en("改指令组名"), fields: [{ id: "name", label: en("组名"), value: g.name }] });
          if (!v) return;
          const prevName = g.name;
          const trimmed = String(v.name ?? "").trim().slice(0, 40);
          if (trimmed === prevName) return;
          const res = renameCmdGroup(table, g, v.name, { allowBuiltin: true });
          if (!res.ok) {
            toast(en(res.error === "duplicate" ? "已存在同名分组" : "分组名无效"), true);
            return;
          }
          if (!(await saveTable())) {
            g.name = prevName;
            return;
          }
          if (activeViewId === `custom:${prevName}`) activeViewId = res.viewId;
          render();
          redraw();
        };
        gDel.onclick = async () => {
          if (!(await agConfirm(`${en("删掉指令组")}「${g.name}」${en("连同里面的")} ${(g.items || []).length} ${en("条指令？")}`, en("删除指令组"), true))) return;
          const prevGroups = table.groups.slice();
          table.groups = table.groups.filter((x) => x !== g);
          if (!(await saveTable())) {
            table.groups = prevGroups;
            return;
          }
          render();
          redraw();
        };
        addHere.onclick = async () => { if (await editCommand(g.name)) redraw(); };

        for (const it of g.items || []) {
          const row = document.createElement("div");
          row.className = "cmdrow ed";
          const nm = document.createElement("button");
          nm.className = "cname";
          nm.textContent = it.name;
          nm.title = en("点一下填进输入框并关掉这个弹窗");
          nm.onclick = () => {
            void fillCmdIntoTx(it.args ? `${it.name} ${it.args}` : it.name);
            closeMask();
          };
          const d2 = document.createElement("div");
          d2.className = "cdesc";
          d2.innerHTML = it.args
            ? `<code>${escapeHtml(it.args)}</code> — ${escapeHtml(en(it.desc || ""))}`
            : escapeHtml(en(it.desc || ""));
          const ed = mkBtn("✎", "", en("编辑这条指令"));
          ed.onclick = async () => { if (await editOne(g, it)) redraw(); };
          const del = mkBtn("✕", "danger", en("删掉这条指令"));
          del.onclick = async () => {
            const prevItems = (g.items || []).slice();
            g.items = prevItems.filter((x) => x !== it);
            if (!(await saveTable())) {
              g.items = prevItems;
              return;
            }
            render();
            redraw();
          };
          const grip = mkGrip(en("拖动排序（同一组内）"), row, () => { drag = { kind: "item", g, it }; });
          row.ondragover = (e) => dragOver(e, row, "item", g);
          row.ondragleave = () => row.classList.remove("dropb", "dropa");
          row.ondrop = (e) => dropOn(e, row, "item", g, it);
          row.append(grip, nm, d2, ed, del);
          list.appendChild(row);
        }
        const hr = document.createElement("div");
        hr.className = "cmdedithr";
        list.appendChild(hr);
      }
    };

    addGrp.onclick = async () => {
      const v = await kdForm({ title: en("新增指令组"), fields: [{ id: "name", label: en("组名"), ph: en("例：我的板子专用") }] });
      if (!v) return;
      const table = getTable();
      const res = createCustomCmdGroup(table, v.name);
      if (!res.ok) {
        if (res.error === "duplicate") toast(en("这个组已经存在"), true);
        return;
      }
      if (!(await saveTable())) {
        table.groups.pop();
        return;
      }
      render();
      redraw();
    };
    addCmd.onclick = async () => { if (await editCommand()) redraw(); };
    reset.onclick = async () => {
      if (!(await agConfirm(en("恢复成内置的标准 Linux 指令集？你自己加的组和指令会丢掉。"), en("恢复默认指令表"), true, en("恢复")))) return;
      const prev = getTable();
      setTable(await getDefaults());
      if (!(await saveTable())) {
        setTable(prev);
        return;
      }
      render();
      redraw();
      toast(en("已恢复默认指令表"));
    };

    box.append(head, hint, bar, list);
    mask.appendChild(box);
    document.body.appendChild(mask);
    redraw();
  }

  async function addGroupInteractive() {
    const v = await kdForm({
      title: en("新建命令分组"),
      okText: en("创建"),
      fields: [{ id: "name", label: en("分组名"), ph: en("例如：板级调试 / OTA") }],
    });
    if (!v) return;
    const table = getTable();
    const res = createCustomCmdGroup(table, v.name);
    if (!res.ok) {
      toast(en(res.error === "duplicate" ? "已存在同名分组" : "请输入分组名"), true);
      return;
    }
    if (!(await saveTable())) {
      table.groups.pop();
      return;
    }
    activeViewId = res.viewId;
    render();
    toast(en("已新建分组：") + res.group.name);
  }

  async function addItemInteractive() {
    const views = buildCmdGroupViews(getTable().groups, en);
    const cur = views.find((v) => v.id === activeViewId);
    const preset = cur?.kind === "custom" && cur.group ? cur.group.name : undefined;
    await editCommand(preset);
  }

  async function renameActiveGroup() {
    const table = getTable();
    const views = buildCmdGroupViews(table.groups, en);
    const cur = views.find((v) => v.id === activeViewId);
    if (!cur || cur.kind !== "custom" || !cur.group) return;
    const v = await kdForm({
      title: en("重命名分组"),
      okText: en("保存"),
      fields: [{ id: "name", label: en("分组名"), value: cur.group.name }],
    });
    if (!v) return;
    const res = renameCustomCmdGroup(table, cur.group, v.name);
    if (!res.ok) {
      toast(en(res.error === "duplicate" ? "已存在同名分组" : "分组名无效"), true);
      return;
    }
    if (!(await saveTable())) {
      cur.group.name = res.prev;
      return;
    }
    activeViewId = res.viewId;
    render();
  }

  async function deleteActiveGroup() {
    const table = getTable();
    const views = buildCmdGroupViews(table.groups, en);
    const cur = views.find((v) => v.id === activeViewId);
    if (!cur || cur.kind !== "custom" || !cur.group) return;
    const ok = await agConfirm(`${en("确认删除分组")}「${cur.group.name}」？`, en("删除分组"), true, en("删除"));
    if (!ok) return;
    const target = cur.group;
    const res = deleteCustomCmdGroup(table, target);
    if (!res.ok) return;
    if (!(await saveTable())) {
      table.groups.splice(res.index, 0, target);
      return;
    }
    activeViewId = ALL_GROUPS_ID;
    render();
    toast(en("已删除分组"));
  }

  return {
    render,
    refreshTarget,
    editCommand,
    openEditor,
    addGroupInteractive,
    addItemInteractive,
    renameActiveGroup,
    deleteActiveGroup,
  };
}
