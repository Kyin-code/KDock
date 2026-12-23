/**
 * Post-upgrade `/firmware` cleanup confirmation dialog (lazy-loaded).
 * Only loaded after a firmware upgrade succeeds and non-current `.fw` files
 * are found on the device, keeping zero overhead in the initial JS bundle.
 */

let activeCleanup = null;

const isEnglish = () =>
  typeof document !== "undefined" && document.documentElement?.dataset?.lang === "en";

export function formatFirmwareSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${Math.round(n)} B`;
}

function el(tag, className, text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function extractCleanupBinding(payload) {
  const rawSlot = payload?.slotId ?? payload?.slot_id;
  const rawConn = payload?.connectionId ?? payload?.connection_id;
  const hasSlot = rawSlot != null && rawSlot !== "";
  const hasConn = rawConn != null && String(rawConn).trim() !== "";
  if (!hasSlot && !hasConn) {
    return { paired: false, invalid: false, slotId: null, connectionId: null, args: {} };
  }
  const slotId = Number(rawSlot);
  const connectionId = hasConn ? String(rawConn).trim() : "";
  if (!hasSlot || !hasConn || !Number.isSafeInteger(slotId) || slotId < 1) {
    return { paired: false, invalid: true, slotId: null, connectionId: null, args: {} };
  }
  return {
    paired: true,
    invalid: false,
    slotId,
    connectionId,
    args: { slotId, connectionId },
  };
}

export function showUpgradeCleanup(payload, { invoke, toast, syncNativeView } = {}) {
  const entries = Array.isArray(payload?.entries)
    ? payload.entries.filter((item) => item && typeof item.name === "string" && item.name.trim())
    : [];
  const binding = extractCleanupBinding(payload);
  if (!entries.length || binding.invalid) {
    return Promise.resolve({ deleted: [], failed: [], cancelled: true });
  }

  if (activeCleanup) {
    const prev = activeCleanup;
    activeCleanup = null;
    prev({ deleted: [], failed: [], cancelled: true });
  }

  const en = isEnglish();
  const currentFile = String(payload?.current_file || "").trim();
  const currentVersion = String(payload?.current_version || "").trim();
  const verLabel = currentVersion
    ? (currentFile ? `v${currentVersion} (${currentFile})` : `v${currentVersion}`)
    : (currentFile || (en ? "current version" : "当前版本"));

  return new Promise((resolve) => {
    const host = document.getElementById("ui-root") || document.body;
    let modal = document.getElementById("upg-cleanup-dlg");
    if (!modal) {
      modal = el("div", "modal");
      modal.id = "upg-cleanup-dlg";
      host.appendChild(modal);
    }
    modal.innerHTML = "";
    modal.hidden = false;

    const box = el("div", "dlgbox upg-cleanup-box");
    const title = el(
      "div",
      "dlgtitle",
      en ? "Clean up old device firmware" : "清理设备旧版本固件",
    );
    const desc = el(
      "div",
      "dlgtext",
      en
        ? `Upgrade succeeded (${verLabel}). Found ${entries.length} non-current firmware file(s) in /firmware. Select the ones you want to delete:`
        : `升级成功：当前版本 ${verLabel}。设备 /firmware 目录下还有 ${entries.length} 个非当前版本的固件，请确认是否删除：`,
    );

    const metaRow = el("div", "trow upg-cleanup-meta");
    const summary = el("span", "upg-cleanup-summary");
    const toggleAllBtn = el("button", "btn small", en ? "Unselect all" : "全不选");
    toggleAllBtn.type = "button";
    metaRow.append(summary, el("span", "grow"), toggleAllBtn);

    const list = el("div", "upg-cleanup-list");
    const state = entries.map((item) => ({
      name: String(item.name),
      size: Math.max(0, Number(item.size) || 0),
      checked: true,
      removed: false,
      rowEl: null,
      chkEl: null,
    }));

    const status = el("div", "upg-cleanup-status");
    status.hidden = true;

    const actions = el("div", "trow dlgacts");
    const keepBtn = el("button", "btn small", en ? "Keep all" : "保留全部");
    keepBtn.type = "button";
    const delBtn = el("button", "btn small danger");
    delBtn.type = "button";
    actions.append(el("span", "grow"), keepBtn, delBtn);

    let busy = false;
    let settled = false;

    const activeItems = () => state.filter((s) => !s.removed);
    const checkedItems = () => state.filter((s) => !s.removed && s.checked);

    const refreshControls = () => {
      const alive = activeItems();
      const picked = checkedItems();
      const totalBytes = picked.reduce((acc, item) => acc + item.size, 0);
      summary.textContent = en
        ? `Selected ${picked.length} / ${alive.length} · ${formatFirmwareSize(totalBytes)}`
        : `已选 ${picked.length} / ${alive.length} 项 · 可释放 ${formatFirmwareSize(totalBytes)}`;
      const allSelected = alive.length > 0 && picked.length === alive.length;
      toggleAllBtn.textContent = allSelected
        ? (en ? "Unselect all" : "全不选")
        : (en ? "Select all" : "全选");
      toggleAllBtn.disabled = busy || alive.length === 0;
      keepBtn.disabled = busy;
      delBtn.disabled = busy || picked.length === 0;
      delBtn.textContent = busy
        ? (en ? "Deleting…" : "正在删除…")
        : (en ? `Delete selected (${picked.length})` : `删除选中 (${picked.length})`);
      for (const item of state) {
        if (item.chkEl) item.chkEl.disabled = busy;
      }
    };

    for (const item of state) {
      const row = el("label", "upg-cleanup-row");
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = true;
      chk.onchange = () => {
        item.checked = chk.checked;
        refreshControls();
      };
      const nameEl = el("span", "upg-cleanup-name", item.name);
      const sizeEl = el("span", "upg-cleanup-size", formatFirmwareSize(item.size));
      row.append(chk, nameEl, sizeEl);
      item.rowEl = row;
      item.chkEl = chk;
      list.appendChild(row);
    }

    box.append(title, desc, metaRow, list, status, actions);
    modal.appendChild(box);
    syncNativeView?.();

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (activeCleanup === finish) activeCleanup = null;
      document.removeEventListener("keydown", onKey, true);
      modal.onclick = null;
      modal.hidden = true;
      modal.innerHTML = "";
      syncNativeView?.();
      resolve(outcome);
    };
    activeCleanup = finish;

    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!busy) finish({ deleted: [], failed: [], cancelled: true });
      }
    };
    document.addEventListener("keydown", onKey, true);

    modal.onclick = (e) => {
      if (e.target === modal && !busy) finish({ deleted: [], failed: [], cancelled: true });
    };

    toggleAllBtn.onclick = () => {
      const alive = activeItems();
      const target = !(alive.length > 0 && checkedItems().length === alive.length);
      for (const item of alive) {
        item.checked = target;
        if (item.chkEl) item.chkEl.checked = target;
      }
      refreshControls();
    };

    keepBtn.onclick = () => {
      if (!busy) finish({ deleted: [], failed: [], cancelled: true });
    };

    delBtn.onclick = async () => {
      const picked = checkedItems();
      if (busy || !picked.length) return;
      busy = true;
      status.hidden = false;
      status.className = "upg-cleanup-status";
      status.textContent = en
        ? `Deleting ${picked.length} old firmware file(s)…`
        : `正在删除 ${picked.length} 个旧版本固件…`;
      refreshControls();
      try {
        const res = await invoke("upgrade_delete_firmwares", {
          names: picked.map((item) => item.name),
          keepFile: currentFile || null,
          ...binding.args,
        });
        const deleted = Array.isArray(res?.deleted) ? res.deleted : [];
        const failed = Array.isArray(res?.failed) ? res.failed : [];
        const deletedSet = new Set(deleted.map((n) => String(n).toLowerCase()));
        for (const item of state) {
          if (deletedSet.has(item.name.toLowerCase())) {
            item.removed = true;
            item.checked = false;
            item.rowEl?.remove();
          }
        }
        if (failed.length === 0) {
          toast?.(
            en
              ? `Deleted ${deleted.length} old firmware file(s) from /firmware`
              : `已清理 /firmware 下 ${deleted.length} 个旧版本固件`,
          );
          finish({ deleted, failed, cancelled: false });
          return;
        }
        busy = false;
        status.hidden = false;
        status.className = "upg-cleanup-status is-err";
        const errLines = failed.map((f) => `${f.name}: ${f.error}`).join("\n");
        status.textContent = en
          ? `Deleted ${deleted.length}, failed ${failed.length}:\n${errLines}`
          : `已删除 ${deleted.length} 个，失败 ${failed.length} 个：\n${errLines}`;
        keepBtn.textContent = en ? "Close" : "关闭";
        refreshControls();
      } catch (err) {
        busy = false;
        status.hidden = false;
        status.className = "upg-cleanup-status is-err";
        status.textContent = (en ? "Delete failed: " : "删除失败：") + String(err);
        refreshControls();
      }
    };

    refreshControls();
  });
}
