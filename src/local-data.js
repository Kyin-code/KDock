export function createLocalData({ invoke, en, toast, escapeHtml }) {
  /* ── 设置 → 缓存：列出全部持久化数据，按类删除 ─────────────────────── */
  let cacheRows = [], generation = 0;
  let deleteBusy = false;

  async function cacheRender() {
    const box = document.getElementById("cache-list");
    if (!box) return;
    box.innerHTML = "";
    cacheRows = [];
    cacheSum();
    const seq = ++generation;
    let items = [];
    try { items = await invoke("cache_items"); } catch (e) { if (seq !== generation) return; box.innerHTML = '<p class="hint">' + escapeHtml(String(e)) + '</p>'; return; }
    if (seq !== generation) return;
    // Only derived statistics and diagnostics are disposable. Treat unknown keys as user data.
    const derived = new Set(["speed", "context-log"]);
    cacheRows = (items || []).map(it => ({ ...it, confirm: !!it.confirm || !derived.has(it.key) }));
    for (const danger of [false, true]) {
      const heading = document.createElement("h3");
      heading.textContent = danger ? en("用户配置与会话数据") : en("可重建缓存");
      box.append(heading);
      for (const it of cacheRows.filter(item => item.confirm === danger)) renderItem(it);
    }
    cacheSum();
    function renderItem(it) {
      const row = document.createElement("div");
      row.className = "cachecard" + (it.confirm ? " danger" : "") + (it.exists ? "" : " missing");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.dataset.key = it.key;
      cb.setAttribute("aria-label", en(it.title));
      cb.onchange = cacheSum;
      cb.className = "cachecard-check";
      const icon = document.createElement("span");
      icon.className = "cachecard-icon";
      icon.innerHTML = '<svg aria-hidden="true"><use href="#ni-database"></use></svg>';
      const info = document.createElement("div");
      info.className = "info";
      const head = document.createElement("div");
      head.className = "cachecard-head";
      const t = document.createElement("div");
      t.className = "nm"; t.textContent = en(it.title);
      head.appendChild(t);
      if (it.confirm) {
        const danger = document.createElement("span");
        danger.className = "cachecard-badge";
        danger.textContent = en("会丢失数据");
        head.appendChild(danger);
      } else if (!it.exists) {
        const missing = document.createElement("span");
        missing.className = "cachecard-badge muted";
        missing.textContent = en("（不存在）");
        head.appendChild(missing);
      }
      const p = document.createElement("div");
      p.className = "meta cmdp";
      p.textContent = it.path;
      p.title = it.path;
      const w = document.createElement("div");
      w.className = "warn";
      w.textContent = en(it.warn || "");
      const facts = document.createElement("div");
      facts.className = "cachecard-facts";
      if (it.files) facts.textContent = `${it.files} ${en("个文件")} · ${fmtBytes(it.bytes)}`;
      else if (it.bytes) facts.textContent = fmtBytes(it.bytes);
      info.append(head, p);
      if (facts.textContent) info.appendChild(facts);
      if (w.textContent) info.appendChild(w);
      row.append(cb, icon, info);
      box.appendChild(row);
    }
  }

  const fmtBytes = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : b >= 1024 ? (b / 1024).toFixed(1) + " KB" : (b || 0) + " B");

  function cacheSum() {
    const selected = [...document.querySelectorAll("#cache-list input[type=checkbox]")]
      .filter((c) => c.checked)
      .map((c) => cacheRows.find((x) => x.key === c.dataset.key))
      .filter(Boolean);
    const sum = document.getElementById("cache-sum");
    if (sum) {
      const bytes = selected.reduce((total, item) => total + (Number(item.bytes) || 0), 0);
      sum.textContent = selected.length
        ? `${en("已选")} ${selected.length} ${en("项")}${bytes ? " · " + fmtBytes(bytes) : ""}`
        : en("未选择项目");
      const del = document.getElementById("cache-del");
      if (del) del.disabled = deleteBusy || selected.length === 0;
    }
  }

  /** 删除确认：把选中的项列出来，每一项都能再勾一次（危险项默认勾上但要求显式确认） */
  function kdConfirmDelete(items) {
    return new Promise((resolve) => {
      const mask = document.createElement("div");
      mask.className = "kdmodal";
      const box = document.createElement("div");
      box.className = "kdbox wide";
      const t = document.createElement("div");
      mask.setAttribute("role", "dialog");
      mask.setAttribute("aria-modal", "true");
      mask.setAttribute("aria-labelledby", "cache-confirm-title");
      t.id = "cache-confirm-title";
      t.className = "kdttl"; t.textContent = en("确认删除所选数据？");
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = en("删除后将自动重启。标有 ⚠ 的用户数据将永久丢失。");
      box.append(t, hint);
      const list = document.createElement("div");
      list.className = "kdlist";
      const boxes = [];
      for (const it of items) {
        const r = document.createElement("label");
        r.className = "kditem";
        const cb = document.createElement("input");
        cb.type = "checkbox"; cb.checked = true; cb.dataset.key = it.key;
        const span = document.createElement("span");
        span.innerHTML = (it.confirm ? "⚠ " : "") + escapeHtml(en(it.title)) +
          ` · ${Number(it.files) || 0} ${en("个文件")} · ${fmtBytes(it.bytes)}<br><code>${escapeHtml(it.path)}</code>` +
          (it.warn ? `<br><span class="mhint">${escapeHtml(en(it.warn))}</span>` : "");
        boxes.push(cb);
        r.append(cb, span);
        list.appendChild(r);
      }
      box.appendChild(list);
      const acts = document.createElement("div");
      acts.className = "kdacts";
      const cancel = document.createElement("button");
      cancel.className = "btn small"; cancel.textContent = en("取消");
      const ok = document.createElement("button");
      ok.className = "btn small danger"; ok.textContent = en("删除并重启");
      cancel.dataset.cancel = "";
      list.onchange = () => { ok.disabled = !boxes.some(b => b.checked); };
      acts.append(cancel, ok);
      box.appendChild(acts);
      mask.appendChild(box);
      const trigger = document.activeElement;
      document.body.appendChild(mask);
      let closed = false;
      const controls = [...boxes, cancel, ok];
      const focus = (el) => el?.focus({ preventScroll: true });
      // 独立加载时也约束焦点。主壳已处理的键或上层弹窗交给全局焦点管理器。
      const onKey = (e) => {
        if (closed || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
        const top = [...document.querySelectorAll(".kdmodal")].at(-1);
        if (top !== mask) return;
        const outside = !mask.contains(document.activeElement);
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopImmediatePropagation();
          close(null);
        } else if (e.key === "Tab") {
          const enabled = controls.filter((node) => !node.disabled);
          const i = enabled.indexOf(document.activeElement);
          e.preventDefault();
          e.stopImmediatePropagation();
          const next = i < 0 ? cancel : enabled[(i + (e.shiftKey ? -1 : 1) + enabled.length) % enabled.length];
          focus(next);
        } else if ((e.key === "Enter" || e.key === " ") && (outside || e.repeat)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (outside) focus(cancel);
        }
      };
      function close(keys) {
        if (closed) return;
        closed = true;
        document.removeEventListener("keydown", onKey, true);
        mask.remove();
        focus(trigger?.isConnected && trigger !== document.body ? trigger : document.getElementById("cache-del"));
        resolve(keys);
      }
      document.addEventListener("keydown", onKey, true);
      focus(cancel);
      cancel.onclick = () => close(null);
      ok.onclick = () => {
        const keys = boxes.filter((b) => b.checked).map((b) => b.dataset.key);
        if (!keys.length) { toast(en("一个都没勾")); return; }
        close(keys);
      };
      mask.onclick = (e) => { if (e.target === mask) close(null); };
    });
  }

  async function cacheDeleteFlow() {
    if (deleteBusy) return;
    const picked = [...document.querySelectorAll("#cache-list input[type=checkbox]")]
      .filter((c) => c.checked)
      .map((c) => cacheRows.find((x) => x.key === c.dataset.key))
      .filter(Boolean);
    if (!picked.length) return toast(en("先勾选要删的项"));
    deleteBusy = true;
    const del = document.getElementById("cache-del");
    del.setAttribute("aria-disabled", "true");
    try {
      const keys = await kdConfirmDelete(picked);
      if (!keys) return;
      del.disabled = true;
      const fileKeys = keys.filter((key) => key !== "local");
      if (fileKeys.length) await invoke("cache_delete", { keys: fileKeys });
      if (fileKeys.includes("sessions")) await (await import("./agent-materials.js")).forget();
      if (keys.includes("local")) {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith("kdock_") || key.startsWith("h7test_")) localStorage.removeItem(key);
        }
      }
      toast(en("已删除，正在重启…"));
      await new Promise((resolve) => setTimeout(resolve, 600));
      await invoke("app_restart");
    } catch (error) {
      toast(String(error));
      // 文件可能已部分删除，不能让旧勾选继续对应失效的行。
      await cacheRender();
      document.getElementById("cache-reload")?.focus({ preventScroll: true });
    } finally {
      deleteBusy = false;
      del.removeAttribute("aria-disabled");
      cacheSum();
    }
  }

  function bindCache() {
    const reload = document.getElementById("cache-reload");
    if (!reload) return;
    reload.onclick = cacheRender;
    document.getElementById("cache-all").onclick = () => {
      document.querySelectorAll("#cache-list input[type=checkbox]").forEach((c) => { c.checked = true; });
      cacheSum();
    };
    document.getElementById("cache-none").onclick = () => {
      document.querySelectorAll("#cache-list input[type=checkbox]").forEach((c) => { c.checked = false; });
      cacheSum();
    };
    const del = document.getElementById("cache-del");
    del.onclick = cacheDeleteFlow;
    del.onkeydown = (event) => {
      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    };
  }

  bindCache();
  return cacheRender;
}
