/**
 * 内嵌调试（GDB/MI + GDB Server）懒加载模块。
 * 事件监听就绪前禁用启动按钮，并在单路注册失败时支持幂等重试。
 */
export function createDebugPage({
  $,
  invoke,
  listen,
  toast,
  en,
  escapeHtml,
  dlgOpen,
  kdForm,
}) {
  const miPairs = (s, key) => {
    const out = [];
    const re = new RegExp(key + "=\\{([^}]*)\\}", "g");
    let m;
    while ((m = re.exec(s))) {
      const o = {};
      const re2 = /([a-zA-Z_-]+)="((?:[^"\\]|\\.)*)"/g;
      let x;
      while ((x = re2.exec(m[1]))) o[x[1]] = x[2].replace(/\\(.)/g, "$1");
      out.push(o);
    }
    return out;
  };
  const miArray = (s, key) => {
    const i = s.indexOf(key + "=[");
    if (i < 0) return [];
    const inner = s.slice(i + key.length + 2).split("]")[0];
    const out = [];
    const re = /\{([^}]*)\}/g;
    let m;
    while ((m = re.exec(inner))) {
      const o = {};
      const re2 = /([a-zA-Z_-]+)="((?:[^"\\]|\\.)*)"/g;
      let x;
      while ((x = re2.exec(m[1]))) o[x[1]] = x[2].replace(/\\(.)/g, "$1");
      out.push(o);
    }
    return out;
  };
  const miNames = (s, key) => {
    const i = s.indexOf(key + "=[");
    if (i < 0) return [];
    return s.slice(i + key.length + 2).split("]")[0].split(",").map((x) => x.trim().replace(/^"|"$/g, ""));
  };

  let dbgRegNames = [];
  let listenersReady = false;
  let unlistenGdb = null;
  let unlistenServer = null;
  let listenersPromise = null;

  const dbgRows = (box, rows, fmt) => {
    const el = $(box);
    if (!el) return;
    el.innerHTML = rows.length
      ? rows.map((r) => `<div class="r">${fmt(r)}</div>`).join("")
      : '<div class="none">（空）</div>';
  };
  function dbgPrint(text) {
    const o = $("dbg-out");
    if (!o) return;
    o.textContent += text;
    o.scrollTop = o.scrollHeight;
  }

  const syncStartAvailability = () => {
    for (const id of ["dbg-gdb-start", "dbg-server-start"]) {
      const btn = $(id);
      if (btn) btn.disabled = !listenersReady;
    }
  };

  async function ensureListeners() {
    if (listenersReady) return true;
    if (listenersPromise) return listenersPromise;
    listenersPromise = (async () => {
      try {
        if (!unlistenGdb) {
          unlistenGdb = await listen("debug://gdb", (ev) => {
            if (window.__dbgOnGdb) window.__dbgOnGdb(String(ev.payload || ""));
          });
        }
        if (!unlistenServer) {
          unlistenServer = await listen("debug://server", (ev) => {
            dbgPrint("[server] " + String(ev.payload || "") + "\n");
          });
        }
        listenersReady = true;
        syncStartAvailability();
        return true;
      } catch (err) {
        listenersReady = false;
        syncStartAvailability();
        dbgPrint(`\n[kdock] ${err}\n`);
        toast(String(err));
        return false;
      } finally {
        listenersPromise = null;
      }
    })();
    return listenersPromise;
  }

  function bindDebug() {
    if (!$("dbg-out")) return;
    const saved = (k, d) => localStorage.getItem("kdock_dbg_" + k) || d || "";
    const wire = (id, key) => {
      const el = $(id);
      if (!el) return;
      el.value = saved(key, el.value);
      el.oninput = () => localStorage.setItem("kdock_dbg_" + key, el.value);
    };
    [["dbg-gdb-path", "gdb-path"], ["dbg-gdb-args", "gdb-args"], ["dbg-server-prog", "server-prog"],
     ["dbg-server-args", "server-args"], ["dbg-elf", "elf"]].forEach(([id, k]) => wire(id, k));
    const send = (line) => invoke("debug_gdb_cmd", { line }).catch((e) => dbgPrint(`\n[kdock] ${e}\n`));
    const args = (v) => (v || "").match(/"[^"]*"|\S+/g)?.map((x) => x.replace(/^"|"$/g, "")) || [];
    let dbgStarted = false;
    const DBG_CTRL_IDS = ["dbg-cont", "dbg-halt", "dbg-step", "dbg-next", "dbg-finish", "dbg-reset",
      "dbg-load", "dbg-refresh", "dbg-send", "dbg-bkpt-add", "dbg-gdb-stop"];
    const paintState = (running) => {
      const el = $("dbg-state");
      if (el) {
        el.textContent = !dbgStarted ? en("未启动") : (running ? en("运行中…") : en("已停下"));
        el.className = "dot" + (dbgStarted && running ? " ok" : "");
      }
      for (const id of DBG_CTRL_IDS) if ($(id)) $(id).disabled = !dbgStarted;
    };
    const refreshAll = () => {
      if (!dbgRegNames.length) send("-data-list-register-names");
      ["-stack-list-frames", "-stack-list-variables --simple-values", "-data-list-register-values x", "-break-list"]
        .forEach((mi) => send(mi));
    };
    const onGdb = (raw) => {
      const m = /^([~@&])"(.*)"$/.exec(raw);
      if (m) { dbgPrint(m[2].replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\")); return; }
      if (raw.startsWith("*running")) { dbgStarted = true; paintState(true); return; }
      if (raw.startsWith("*stopped")) {
        dbgStarted = true;
        paintState(false);
        if ($("dbg-auto") && $("dbg-auto").checked) setTimeout(refreshAll, 120);
        return;
      }
      if (raw.startsWith("^done")) {
        if (!dbgStarted) { dbgStarted = true; paintState(false); }
        if (raw.includes("stack=[")) {
          const rows = miPairs(raw, "frame");
          dbgRows("dbg-stack", rows, (r) => `<span class="k">#${escapeHtml(r.level || "?")}</span><span class="v">${escapeHtml(r.func || "?")} ${escapeHtml(r.addr || "")} ${r.file ? escapeHtml(r.file + ":" + (r.line || "")) : ""}</span>`);
        }
        if (raw.includes("bkpt=")) {
          const rows = miPairs(raw, "bkpt");
          dbgRows("dbg-bkpt", rows, (r) => `<span class="k">${escapeHtml(r.number)}</span><span class="v">${r.enabled === "n" ? "（停用）" : ""}${escapeHtml(r.func || r.addr || "")} ${r.file ? escapeHtml(r.file + ":" + (r.line || "")) : ""} · ${escapeHtml(r.times || 0)} 次</span>`);
        }
        if (raw.includes("variables=[")) {
          const rows = miArray(raw, "variables");
          dbgRows("dbg-vars", rows, (r) => `<span class="k">${escapeHtml(r.name)}</span><span class="v">${escapeHtml(r.value || r.type || "")}</span>`);
        }
        if (raw.includes("register-names=[")) {
          dbgRegNames = miNames(raw, "register-names");
        }
        if (raw.includes("register-values=[")) {
          const rows = miArray(raw, "register-values");
          dbgRows("dbg-regs", rows, (r) => {
            const n = dbgRegNames[Number(r.number)];
            return `<span class="k">${escapeHtml(n || "#" + r.number)}</span><span class="v">${escapeHtml(r.value || "")}</span>`;
          });
        }
        return;
      }
      if (raw.startsWith("^error")) { dbgPrint(`\n[kdock] gdb 报错：${raw.slice(6).trim()}\n`); return; }
      dbgPrint(raw + "\n");
    };
    window.__dbgOnGdb = onGdb;
    paintState(false);
    syncStartAvailability();

    if ($("dbg-gdb-start")) $("dbg-gdb-start").onclick = async () => {
      if (!await ensureListeners()) return;
      try {
        await invoke("debug_gdb_start", { path: $("dbg-gdb-path").value.trim(), args: args($("dbg-gdb-args").value), cwd: "" });
        dbgStarted = true;
        paintState(false);
      } catch (e) { dbgPrint(`\n[kdock] ${e}\n`); }
    };
    if ($("dbg-gdb-stop")) $("dbg-gdb-stop").onclick = async () => {
      await invoke("debug_gdb_stop").catch(() => {});
      dbgStarted = false;
      paintState(false);
    };
    if ($("dbg-server-start")) $("dbg-server-start").onclick = async () => {
      if (!await ensureListeners()) return;
      try { await invoke("debug_server_start", { program: $("dbg-server-prog").value.trim(), args: args($("dbg-server-args").value), cwd: "" }); }
      catch (e) { dbgPrint(`\n[kdock] ${e}\n`); }
    };
    if ($("dbg-server-stop")) $("dbg-server-stop").onclick = () => invoke("debug_server_stop").catch(() => {});
    if ($("dbg-elf-pick")) $("dbg-elf-pick").onclick = async () => {
      try {
        const p = await dlgOpen({ title: "选择 ELF / axf", multiple: false, directory: false,
          filters: [{ name: "固件", extensions: ["elf", "axf", "out", "bin"] }, { name: "全部", extensions: ["*"] }] });
        if (!p) return;
        const path0 = typeof p === "string" ? p : p.path;
        $("dbg-elf").value = path0;
        localStorage.setItem("kdock_dbg_elf", path0);
      } catch (e) { toast(String(e)); }
    };
    if ($("dbg-load")) $("dbg-load").onclick = async () => {
      const f = $("dbg-elf").value.trim();
      if (!f) return toast("先选一个 ELF");
      await send(`file ${f}`);
      await send("load");
    };
    [["dbg-cont", "-exec-continue"], ["dbg-halt", "-exec-interrupt"], ["dbg-step", "-exec-step"],
     ["dbg-next", "-exec-next"], ["dbg-finish", "-exec-finish"], ["dbg-reset", "monitor reset halt"]]
      .forEach(([id, mi]) => { if ($(id)) $(id).onclick = () => send(mi); });
    if ($("dbg-send")) $("dbg-send").onclick = async () => {
      const v = $("dbg-in").value.trim();
      if (!v) return;
      $("dbg-in").value = "";
      await send(v);
    };
    if ($("dbg-in")) $("dbg-in").addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("dbg-send").click(); }
    });
    if ($("dbg-clear")) $("dbg-clear").onclick = () => { $("dbg-out").textContent = ""; };
    if ($("dbg-refresh")) $("dbg-refresh").onclick = () => refreshAll();
    if ($("dbg-bkpt-add")) $("dbg-bkpt-add").onclick = async () => {
      const v = await kdForm({ title: en("加断点"), fields: [{ id: "at", label: en("位置"), ph: "main / 文件:行号 / 地址" }] });
      if (!v || !v.at.trim()) return;
      await send(`break ${v.at.trim()}`);
      await send("-break-list");
    };
  }

  bindDebug();
  void ensureListeners();

  return { print: dbgPrint, ensureListeners };
}
