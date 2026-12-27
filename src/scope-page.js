/**
 * 示波器页：SCPI（Rigol DS1000Z 等）懒加载模块，首次进入示波器页时初始化。
 */

if (typeof document !== "undefined" && document.head && !document.head.querySelector('link[data-kdock-style="scope-page"]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.setAttribute("data-kdock-style", "scope-page");
  link.href = new URL("./styles/scope-page.css", import.meta.url).href;
  document.head.appendChild(link);
}

const isScopeEn = () =>
  typeof document !== "undefined" && document.documentElement?.dataset?.lang === "en";
const pickScope = (zh, enText) => (isScopeEn() ? enText : zh);

/**
 * Pure generation, serialized connection queue, busy-token & view-switch guard for Scope async I/O:
 * - Bumping generation on manual disconnect invalidates in-flight reads,
 *   forbids auto-reconnect after user disconnect, and serializes open/close/reconnect
 *   so a stale close can never tear down a newer connection B.
 * - Per-generation busy tokens ensure a stuck request from generation 1 never
 *   blocks or clears busy state for generation 2.
 * - Background auto-refresh never hijacks screenshot view; it flags a gentle
 *   new-waveform badge instead.
 */
export function createScopeSessionGuard() {
  let gen = 0;
  let connected = false;
  let manualDisconnect = false;
  const busyByKind = new Map();
  let connQueue = Promise.resolve();
  return {
    generation: () => gen,
    beginConnect() {
      gen += 1;
      connected = false;
      manualDisconnect = false;
      return gen;
    },
    confirmConnected(token) {
      if (token !== gen || manualDisconnect) return false;
      connected = true;
      return true;
    },
    beginManualDisconnect() {
      gen += 1;
      connected = false;
      manualDisconnect = true;
      return gen;
    },
    isCurrent: (token) => token === gen,
    isActive: (token) => token === gen && !manualDisconnect,
    canAutoReconnect: (token) => token === gen && !manualDisconnect,
    isConnected: () => connected && !manualDisconnect,
    beginBusy(kind, token) {
      if (token !== gen || manualDisconnect) return false;
      if (busyByKind.get(kind) === token) return false;
      busyByKind.set(kind, token);
      return true;
    },
    endBusy(kind, token) {
      if (busyByKind.get(kind) === token) busyByKind.delete(kind);
    },
    isBusy(kind, token = gen) {
      return busyByKind.get(kind) === token;
    },
    enqueueConn(task) {
      const next = connQueue.then(task, task);
      connQueue = next.catch(() => {});
      return next;
    },
    shouldSwitchToWaveView({ currentView, isAuto }) {
      return !isAuto || currentView === "wave";
    },
  };
}

/**
 * Coordinates async `scDraw()` runs across connection generations:
 * - Same-generation overlapping calls coalesce via a `dirty` redraw pass.
 * - Cross-generation calls start a fresh promise for the newer epoch so a stuck
 *   older epoch never blocks the new epoch or clears the new epoch in `finally`.
 */
export function createScopeDrawCoordinator(guard) {
  let active = null;
  return {
    currentToken: () => (active ? active.token : null),
    hasActive: () => active !== null,
    schedule(drawToken, drawOnce) {
      if (!guard.isActive(drawToken)) return Promise.resolve();
      if (active && active.token === drawToken) {
        active.dirty = true;
        return active.promise;
      }
      const state = { token: drawToken, dirty: false, promise: null };
      active = state;
      state.promise = (async () => {
        do {
          state.dirty = false;
          await drawOnce(drawToken);
        } while (state.dirty && active === state && guard.isActive(drawToken));
      })().finally(() => {
        if (active === state) active = null;
      });
      return state.promise;
    },
  };
}

export function createScopePage({
  $,
  invoke,
  toast,
  notify,
  en,
  dlgSave,
  devHistRemember,
  ensureUPlot,
  lazyPageError,
}) {
  const guard = createScopeSessionGuard();
  const drawCoord = createScopeDrawCoordinator(guard);
  let scPlot = null;
  let scWaves = {};           // ch -> { x: [], y: [] }
  let scInfo = null;          // scope_info 的结果
  let scShotData = null;      // 最近一次截屏 { path, dataUrl, bytes }
  let scMeasTimer = null;
  let scMeasRevision = 0;
  let scWaveTimer = null;
  let scView = "wave";
  let scWaveDirty = false;
  let scReconnecting = false;
  let scLogLines = [];

  const SC_COLORS = { 1: "#ffc857", 2: "#4f8cff", 3: "#3ddc97", 4: "#ff6b6b" };
  const SC_SCALES = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10];
  const SC_TB = [1e-9, 2e-9, 5e-9, 1e-8, 2e-8, 5e-8, 1e-7, 2e-7, 5e-7, 1e-6, 2e-6, 5e-6, 1e-5, 2e-5, 5e-5,
                 1e-4, 2e-4, 5e-4, 1e-3, 2e-3, 5e-3, 1e-2, 2e-2, 5e-2, 0.1, 0.2, 0.5, 1];
  const SC_MEAS_ITEMS = [["FREQ", "频率"], ["PER", "周期"], ["VPP", "峰峰值"], ["VMAX", "最大值"],
                         ["VMIN", "最小值"], ["VAVG", "平均值"], ["VRMS", "有效值"], ["VTOP", "顶电平"],
                         ["VBASE", "底电平"], ["RTIM", "上升时间"], ["FTIM", "下降时间"],
                         ["PDUT", "正占空"], ["NDUT", "负占空"]];

  function scFmtTime(v) {
    if (!Number.isFinite(v)) return "—";
    const a = Math.abs(v);
    if (a >= 1) return v.toFixed(4) + " s";
    if (a >= 1e-3) return (v * 1e3).toFixed(4) + " ms";
    if (a >= 1e-6) return (v * 1e6).toFixed(4) + " µs";
    return (v * 1e9).toFixed(1) + " ns";
  }

  function scFmtV(v) {
    if (!Number.isFinite(v)) return "—";
    const a = Math.abs(v);
    if (a >= 1) return (v === Math.round(v) ? v.toFixed(0) : v.toFixed(2)) + " V";
    return (v * 1e3).toFixed(0) + " mV";
  }

  function scMeasValue(item, v) {
    if (!Number.isFinite(v)) return "—";
    switch (item) {
      case "FREQ": return v >= 1000 ? (v / 1e3).toFixed(4) + " kHz" : v.toFixed(4) + " Hz";
      case "PER": case "RTIM": case "FTIM": return scFmtTime(v);
      // scope_measure already converts the two duty ratios to percent.
      case "PDUT": case "NDUT": return v >= 0 && v <= 100 ? v.toFixed(2) + " %" : "—";
      default: return v.toFixed(4) + " V";
    }
  }

  function scPaneVisible() {
    const p = document.querySelector('[data-work="scope"]');
    return !!p && !p.hidden;
  }

  function scRow(k, v, cls) {
    const r = document.createElement("div");
    r.className = "row";
    const a = document.createElement("span");
    a.className = "k"; a.textContent = k;
    const b = document.createElement("span");
    b.className = "v" + (cls ? " " + cls : "");
    b.textContent = v;
    r.append(a, b);
    return r;
  }

  function scStatus(t, cls) {
    const el = $("sc-state");
    if (el) {
      el.textContent = t;
      el.className = "dot" + (cls ? " " + cls : "");
    }
    const stage = $("sc-stage-status");
    if (stage) {
      stage.textContent = t;
      stage.className = "scopelive" + (cls ? " " + cls : "");
    }
  }

  function scLog(line) {
    scLogLines.push(line);
    if (scLogLines.length > 80) scLogLines = scLogLines.slice(-80);
    const box = $("sc-log");
    if (!box) return;
    box.textContent = scLogLines.join("\n");
    box.scrollTop = box.scrollHeight;
  }

  function scChannelNumbers() {
    const chs = (scInfo && scInfo.channels) || [];
    return chs.length ? chs.map((c) => c.n) : [1, 2];
  }

  function scFillSelects() {
    const chans = scChannelNumbers();
    const meas = $("sc-meas-ch");
    if (meas && scInfo) {
      const old = Number(meas.value) || 0;
      meas.innerHTML = "";
      for (const n of chans) {
        const o = document.createElement("option");
        o.value = String(n);
        o.textContent = "CH" + n;
        meas.appendChild(o);
      }
      const opened = (scInfo.channels || []).filter((c) => c.display).map((c) => c.n);
      const want = chans.includes(old) ? old : (opened[0] || chans[0]);
      meas.value = String(want);
      if (want !== old) clearMeasurement();
    }
    const src = $("sc-trig-src");
    if (src && scInfo) {
      src.innerHTML = "";
      for (const n of chans) {
        const o = document.createElement("option");
        o.value = "CHAN" + n;
        o.textContent = "CH" + n;
        src.appendChild(o);
      }
      const cur = (scInfo.trigger && scInfo.trigger.source) || "";
      if (cur) src.value = cur;
    }
    const tb = $("sc-tb");
    if (tb && !tb.options.length) {
      for (const v of SC_TB) {
        const o = document.createElement("option");
        o.value = String(v);
        o.textContent = scFmtTime(v) + "/div";
        tb.appendChild(o);
      }
    }
    if (tb && scInfo && scInfo.timebase) {
      let best = null, bestD = Infinity;
      for (const o of tb.options) {
        const d = Math.abs(Math.log(Number(o.value) / scInfo.timebase));
        if (d < bestD) { bestD = d; best = o; }
      }
      if (best) tb.value = best.value;
    }
    const lev = $("sc-trig-lev");
    if (lev && scInfo && scInfo.trigger && scInfo.trigger.level != null && document.activeElement !== lev) {
      lev.value = String(Number(scInfo.trigger.level.toFixed(3)));
    }
  }

  function scRenderInfo() {
    const box = $("sc-info");
    if (!box) return;
    box.innerHTML = "";
    if (!scInfo) {
      box.appendChild(scRow(en("状态"), en("还没连上（点上面的「连接」）"), "warn"));
      if ($("sc-model")) $("sc-model").textContent = "";
      return;
    }
    if ($("sc-model")) $("sc-model").textContent = scInfo.model || "";
    box.appendChild(scRow(en("型号"), scInfo.idn || "?"));
    box.appendChild(scRow(en("时基"), scFmtTime(scInfo.timebase) + " /div"));
    box.appendChild(scRow(en("采样率"), scInfo.sample_rate ? scInfo.sample_rate.toExponential(3) + " Sa/s" : "—"));
    if (scInfo.memory_depth && String(scInfo.memory_depth).trim()) {
      box.appendChild(scRow(en("存储深度"), String(scInfo.memory_depth).trim()));
    }
    const t = scInfo.trigger || {};
    box.appendChild(scRow(en("触发"),
      `${t.source || "?"} · ${t.level != null ? t.level.toFixed(3) + " V" : "—"} · ${t.sweep || "?"} · ${t.status || "?"}`));
  }

  function scRenderChannels() {
    const box = $("sc-channels");
    if (!box) return;
    box.innerHTML = "";
    const chBadge = $("sc-dock-ch-badge");
    if (!scInfo) {
      box.innerHTML = '<p class="hint">' + en("连上之后这里会列出通道。") + "</p>";
      if (chBadge) chBadge.textContent = "0";
      return;
    }
    if (chBadge) {
      const list = Array.isArray(scInfo.channels) ? scInfo.channels : [];
      const active = list.filter((c) => c.display).length;
      chBadge.textContent = list.length ? `${active}/${list.length}` : "0";
    }
    for (const c of scInfo.channels) {
      const card = document.createElement("div");
      card.className = "scchan" + (c.display ? "" : " off");
      const head = document.createElement("div");
      head.className = "scchan-head";
      const nm = document.createElement("b");
      nm.textContent = "CH" + c.n;
      nm.style.color = SC_COLORS[c.n] || "";
      const state = document.createElement("span");
      state.className = "lb";
      state.textContent = c.display ? en("开") : en("关");
      const sp = document.createElement("span");
      sp.className = "grow";
      const cbx = document.createElement("input");
      cbx.type = "checkbox";
      cbx.checked = !!c.display;
      const lbl = document.createElement("label");
      lbl.className = "chk";
      lbl.append(cbx, document.createTextNode(en("显示")));
      head.append(nm, state, sp, lbl);
      card.appendChild(head);

      const row = document.createElement("div");
      row.className = "trow";
      const sel = document.createElement("select");
      sel.className = "tight grow";
      for (const v of SC_SCALES) {
        const o = document.createElement("option");
        o.value = String(v);
        o.textContent = scFmtV(v) + "/div";
        sel.appendChild(o);
      }
      if (c.scale) {
        sel.value = String(SC_SCALES.reduce((a, b) => (Math.abs(b - c.scale) < Math.abs(a - c.scale) ? b : a)));
      }
      const off = document.createElement("input");
      off.type = "number";
      off.className = "num";
      off.step = "0.1";
      off.style.width = "76px";
      off.value = c.offset != null ? c.offset : 0;
      off.title = en("垂直偏移（V）");
      const ap = document.createElement("button");
      ap.className = "btn small";
      ap.textContent = en("应用");
      row.append(sel, off, ap);
      card.appendChild(row);
      if (c.coupling || c.probe) {
        const extra = document.createElement("div");
        extra.className = "lb";
        extra.textContent = `${c.coupling || ""}${c.probe ? " · " + en("探头") + " " + c.probe.toFixed(0) + "x" : ""}`;
        card.appendChild(extra);
      }
      const apply = async () => {
        try {
          await invoke("scope_control", {
            args: { channel: c.n, display: cbx.checked, scale: Number(sel.value), offset: Number(off.value) },
          });
          await scRefreshInfo(true);
        } catch (e) { toast(String(e)); }
      };
      ap.onclick = apply;
      cbx.onchange = apply;
      box.appendChild(card);
    }
  }

  function scSetNewWaveBadge(visible) {
    const b = $("sc-wave-new");
    if (b) b.hidden = !visible;
  }

  async function scRefreshInfo(silent, token = guard.generation()) {
    if (!guard.isActive(token)) return;
    if (!silent) scStatus(en("读取状态…"));
    try {
      const info = await invoke("scope_info");
      if (!guard.isActive(token)) return;
      scInfo = info;
      scStatus(scInfo.model || en("已连接"), "ok");
      scRenderInfo();
      scRenderChannels();
      scFillSelects();
    } catch (e) {
      if (!guard.isActive(token)) return;
      scStatus(en("读不到状态"), "err");
      scLog(String(e));
      if (!silent) toast(String(e));
    }
  }

  async function scAutoReconnect(token) {
    if (!guard.canAutoReconnect(token) || !guard.beginBusy("reconnect", token)) return false;
    try {
      return await guard.enqueueConn(async () => {
        if (!guard.canAutoReconnect(token)) return false;
        const host = ($("sc-host").value || "").trim() || "192.168.1.100";
        const port = Number($("sc-port").value) || 5555;
        const idn = await invoke("scope_open", { host, port });
        if (!guard.confirmConnected(token)) return false;
        scLog(`自动重连 ${host}:${port} → ${idn}`);
        scStatus(idn || en("已连接"), "ok");
        return true;
      });
    } catch (e) {
      if (guard.isActive(token)) scLog("自动重连失败：" + String(e));
      return false;
    } finally {
      guard.endBusy("reconnect", token);
    }
  }

  async function scRetryOnDrop(token, e, again) {
    if (!guard.canAutoReconnect(token)) return false;
    if (!/还没连接|没连接/.test(String(e))) return false;
    if (!(await scAutoReconnect(token))) return false;
    if (!guard.isActive(token)) return false;
    try { await again(); return true; } catch (e2) { if (guard.isActive(token)) toast(String(e2)); return false; }
  }

  function clearMeasurement() {
    scMeasRevision++;
    $("sc-meas-out")?.replaceChildren();
  }

  function clearScopeResults() {
    clearMeasurement();
    scShotData = null;
    const image = $("sc-shot");
    if (image) { image.removeAttribute("src"); image.hidden = true; }
    const info = $("sc-shot-info");
    if (info) { info.textContent = ""; info.title = ""; }
    if (scView === "shot") scSetView("wave");
  }

  async function scMeasureNow(token = guard.generation()) {
    const box = $("sc-meas-out");
    if (!box || !guard.beginBusy("meas", token)) return;
    const ch = Number($("sc-meas-ch").value) || 1;
    const revision = scMeasRevision;
    const current = () => guard.isActive(token) && revision === scMeasRevision && ch === Number($("sc-meas-ch").value || 1);
    const measure = () => current() ? scMeasureNow2(ch, box, current) : undefined;
    try {
      await measure();
    } catch (e) {
      if (!current()) return;
      if (!(await scRetryOnDrop(token, e, measure)) && current()) {
        box.innerHTML = "";
        box.appendChild(scRow(en("出错"), String(e), "bad"));
      }
    } finally {
      guard.endBusy("meas", token);
      if (guard.isActive(token) && revision !== scMeasRevision && $("sc-meas-auto").checked) void scMeasureNow(token);
    }
  }

  async function scMeasureNow2(ch, box, current) {
    const items = SC_MEAS_ITEMS.map(([k]) => k);
    const r = await invoke("scope_measure", { channel: ch, items });
    if (!current()) return;
    const m = (r && r.items) || {};
    box.innerHTML = "";
    for (const [k, name] of SC_MEAS_ITEMS) {
      const key = k === "RTIM" ? "RIS" : k === "FTIM" ? "FALL" : k;
      const v = m[key];
      box.appendChild(scRow(en(name), scMeasValue(k, v == null ? null : Number(v)), v == null ? "" : "ok"));
    }
  }

  async function scReadWave({ auto = false, token = guard.generation() } = {}) {
    const st = $("sc-wave-state");
    if (!guard.beginBusy("wave", token)) return;
    const points = Number($("sc-wave-points").value) || 1200;
    const mode = points > 1200 ? "RAW" : "NORM";
    const chans = scInfo && scInfo.channels ? scInfo.channels.filter((c) => c.display).map((c) => c.n) : [1];
    if (!chans.length) { guard.endBusy("wave", token); if (!auto) toast(en("示波器上现在没有打开的通道")); return; }
    if (st && (!auto || scView === "wave")) st.textContent = en("读取中…");
    try {
      await scReadWave2(token, chans, points, mode, st, auto);
    } catch (e) {
      if (!guard.isActive(token)) return;
      if (!(await scRetryOnDrop(token, e, () => scReadWave2(token, chans, points, mode, st, auto)))) {
        if (!guard.isActive(token)) return;
        if (st) st.textContent = "";
        if (!auto) toast(String(e));
      }
      if (guard.isActive(token) && points > 1200) $("sc-wave-points").value = "1200";
    } finally {
      guard.endBusy("wave", token);
    }
  }

  async function scReadWave2(token, chans, points, mode, st, auto) {
    const t0 = Date.now();
    const next = {};
    for (const n of chans) {
      const d = await invoke("scope_waveform", { channel: n, points, mode });
      if (!guard.isActive(token)) return;
      next[n] = { x: d.x || [], y: d.y || [], acquired: d.acquired, stride: d.stride };
    }
    if (!guard.isActive(token)) return;
    scWaves = next;
    scWaveRev += 1;
    const first = next[chans[0]] || { y: [] };
    const acq = first.acquired || first.y.length;
    if (st) st.textContent = `${acq} ${en("点")} · ${Date.now() - t0} ms`;
    if (guard.shouldSwitchToWaveView({ currentView: scView, isAuto: auto })) {
      scWaveDirty = false;
      scThemeDirty = false;
      scSetNewWaveBadge(false);
      scSetView("wave");
      void scDraw(token);
    } else {
      // User is inspecting a screenshot: update waveform buffer in background & show gentle badge.
      scWaveDirty = true;
      scSetNewWaveBadge(true);
    }
    if (!auto && mode === "RAW" && acq < points) {
      toast(`${en("示波器只给了")} ${acq} ${en("点（存储深度 AUTO）；想真深存储：先在示波器上按 STOP，把存储深度调大")}`);
    }
  }

  function scResizePlot() {
    const box = $("sc-plot");
    if (!scPlot || !box) return;
    scPlot.setSize({ width: box.clientWidth || 600, height: box.clientHeight || 300 });
  }

  let scLastThemeSig = "";
  let scThemeDirty = false;
  let scWaveRev = 0;
  let scDrawnWaveRev = -1;

  function readScopeAxisColors() {
    const cs = getComputedStyle(document.documentElement);
    const muted = cs.getPropertyValue("--muted-foreground").trim();
    const border = cs.getPropertyValue("--border").trim();
    const stroke = muted ? `hsl(${muted})` : "#8b98a8";
    const grid = border ? `hsl(${border} / 0.35)` : "rgba(139,152,168,.18)";
    return { stroke, grid, sig: `${stroke}|${grid}` };
  }

  function scDraw(drawToken = guard.generation(), { preserveZoom = false } = {}) {
    return drawCoord.schedule(drawToken, async (token) => {
      try {
        const box = $("sc-plot");
        if (!box || !guard.isActive(token)) return;
        const initNums = Object.keys(scWaves).map(Number).sort((a, b) => a - b);
        const empty = $("sc-empty");
        if (empty) empty.hidden = initNums.length > 0;
        if (!initNums.length) return;
        let Plot;
        try {
          Plot = await ensureUPlot();
        } catch (error) {
          lazyPageError("scope", error);
          return;
        }
        // Re-verify generation and re-read waveform channels after async uPlot load
        // so disconnecting mid-load never reads undefined base.x or revives a stale plot.
        if (!guard.isActive(token)) return;
        const nums = Object.keys(scWaves).map(Number).sort((a, b) => a - b);
        const base = nums.length ? scWaves[nums[0]] : null;
        if (empty) empty.hidden = nums.length > 0;
        if (!base || !Array.isArray(base.x)) return;
        const w = box.clientWidth || 600, h = box.clientHeight || 300;
        const data = [base.x];
        const series = [{ label: "t", value: (u, v) => (v == null ? "—" : scFmtTime(v)) }];
        for (const n of nums) {
          const d = scWaves[n];
          const ys = (d && Array.isArray(d.y)) ? d.y : [];
          const y = new Array(base.x.length);
          for (let i = 0; i < base.x.length; i++) y[i] = ys[i] == null ? null : ys[i];
          data.push(y);
          series.push({
            label: "CH" + n,
            stroke: SC_COLORS[n] || "#4f8cff",
            width: 1.6,
            value: (u, v) => (v == null ? "—" : v.toFixed(4) + " V"),
          });
        }
        // Preserve X zoom strictly for same-waveform theme refreshes; new acquisitions reset to full span.
        const sameWave = preserveZoom && scDrawnWaveRev === scWaveRev;
        const prevX = sameWave && scPlot?.scales?.x && Number.isFinite(scPlot.scales.x.min) && Number.isFinite(scPlot.scales.x.max)
          ? { min: scPlot.scales.x.min, max: scPlot.scales.x.max }
          : null;
        if (scPlot) { scPlot.destroy(); scPlot = null; box.__uplot = null; }
        const axisColors = readScopeAxisColors();
        scLastThemeSig = axisColors.sig;
        scThemeDirty = false;
        scDrawnWaveRev = scWaveRev;
        scPlot = new Plot({
          width: w, height: h, series,
          axes: [
            { stroke: axisColors.stroke, grid: { stroke: axisColors.grid }, values: (u, sp) => sp.map(scFmtTime) },
            { stroke: axisColors.stroke, grid: { stroke: axisColors.grid }, size: 56,
              values: (u, sp) => sp.map((v) => v.toFixed(3)) },
          ],
          legend: { show: true, live: true },
          cursor: { points: { size: 6 } },
        }, data, box);
        box.__uplot = scPlot;
        if (prevX && prevX.max > prevX.min && base.x.length >= 2) {
          const fullMin = base.x[0], fullMax = base.x[base.x.length - 1];
          if (prevX.min > fullMin || prevX.max < fullMax) {
            scPlot.setScale("x", prevX);
          }
        }
      } catch (error) {
        lazyPageError("scope", error);
      }
    });
  }

  function scSetView(name) {
    scView = name;
    if ($("sc-plot-wrap")) $("sc-plot-wrap").hidden = name !== "wave";
    if ($("sc-plot")) $("sc-plot").hidden = name !== "wave";
    if ($("sc-shot")) $("sc-shot").hidden = name !== "shot";
    if ($("sc-shot-bar")) $("sc-shot-bar").hidden = name !== "shot" || !scShotData;
    if ($("sc-empty")) $("sc-empty").hidden = name !== "wave" || Object.keys(scWaves).length > 0;
    if ($("sc-view-wave")) $("sc-view-wave").classList.toggle("primary", name === "wave");
    if ($("sc-view-shot")) $("sc-view-shot").classList.toggle("primary", name === "shot");
    if (name === "wave") {
      scSetNewWaveBadge(false);
      const hasWaves = Object.keys(scWaves).length > 0;
      const themeChanged = scThemeDirty || (scPlot && readScopeAxisColors().sig !== scLastThemeSig);
      if (scWaveDirty && hasWaves) {
        scWaveDirty = false;
        scThemeDirty = false;
        void scDraw();
      } else if (themeChanged && hasWaves) {
        scThemeDirty = false;
        void scDraw(guard.generation(), { preserveZoom: true });
      } else {
        scResizePlot();
      }
    }
  }

  async function scShotGo() {
    const token = guard.generation();
    try {
      const r = await invoke("scope_screenshot", {});
      if (!guard.isActive(token)) return;
      scShotData = r;
      const img = $("sc-shot");
      img.src = r.dataUrl;
      img.hidden = false;
      const short = String(r.path || "").split(/[\\/]/).pop() || "(截图)";
      $("sc-shot-info").textContent = `${short} · ${(r.bytes / 1024).toFixed(1)} KB`;
      $("sc-shot-info").title = r.path || "";
      scSetView("shot");
      scLog(`截屏 → ${r.path}`);
    } catch (e) { if (guard.isActive(token)) toast(String(e)); }
  }

  async function scShotSave() {
    if (!scShotData) return;
    const shot = scShotData;
    try {
      const p = await dlgSave({
        title: en("保存示波器截屏"), defaultPath: "scope.png",
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (!p || shot !== scShotData) return;
      const saved = await invoke("scope_save_png", {
        path: typeof p === "string" ? p : p.path, dataUrl: shot.dataUrl,
      });
      toast(en("已保存：") + saved);
    } catch (e) { toast(String(e)); }
  }

  async function scAsk(cmd) {
    const r = await invoke("scope_cmd", { cmd });
    scLog(`${cmd} -> ${r || "(无回复)"}`);
    return r;
  }

  function bindScope() {
    $("sc-open").onclick = async () => {
      const token = guard.beginConnect();
      clearScopeResults();
      const host = $("sc-host").value.trim();
      const port = Number($("sc-port").value) || 5555;
      scStatus(en("连接中…"));
      try {
        const opened = await guard.enqueueConn(async () => {
          if (!guard.isCurrent(token)) return null;
          const idn = await invoke("scope_open", { host, port });
          if (!guard.confirmConnected(token)) return null;
          return idn;
        });
        if (opened === null || !guard.isActive(token)) return;
        const idn = opened;
        scStatus(idn || en("已连接"), "ok");
        scLog(`已连接 ${host}:${port} → ${idn}`);
        void notify({ level: "success", title: en("示波器"), message: idn || `${host}:${port}`, duration: 3200, dedupeKey: "scope-link" });
        devHistRemember("sc-host", host);
        devHistRemember("sc-port", String(port));
        await new Promise((r) => setTimeout(r, 150));
        if (!guard.isActive(token)) return;
        await scRefreshInfo(true, token);
        if (!guard.isActive(token)) return;
        if (!scInfo) {
          await new Promise((r) => setTimeout(r, 500));
          if (!guard.isActive(token)) return;
          await scRefreshInfo(true, token);
        }
        if (!guard.isActive(token)) return;
        if (!scInfo) toast(en("连上了，但状态没读到（示波器在忙？再点一次「连接」）"));
        await scMeasureNow(token);
      } catch (e) {
        if (!guard.isCurrent(token)) return;
        scStatus(en("连接失败"), "err");
        toast(String(e), true);
        scLog(String(e));
      }
    };
    $("sc-close").onclick = async () => {
      const token = guard.beginManualDisconnect();
      clearScopeResults();
      if (scMeasTimer) { clearInterval(scMeasTimer); scMeasTimer = null; }
      if (scWaveTimer) { clearInterval(scWaveTimer); scWaveTimer = null; }
      if ($("sc-meas-auto")) $("sc-meas-auto").checked = false;
      if ($("sc-wave-auto")) $("sc-wave-auto").checked = false;
      scWaveDirty = false;
      scSetNewWaveBadge(false);
      scStatus(en("未连接"));
      scInfo = null;
      scWaves = {};
      if ($("sc-wave-state")) $("sc-wave-state").textContent = "";
      if (scPlot) { scPlot.destroy(); scPlot = null; }
      if ($("sc-plot")) $("sc-plot").__uplot = null;
      if ($("sc-empty")) $("sc-empty").hidden = scView !== "wave";
      scRenderInfo();
      scRenderChannels();
      await guard.enqueueConn(async () => {
        // Serialized ahead of any later sc-open B, so this closes the prior link cleanly
        // and can never race with or tear down connection B.
        await invoke("scope_close").catch(() => {});
      });
      if (!guard.isCurrent(token)) return;
      scStatus(en("未连接"));
    };
    $("sc-idn").onclick = () => scAsk("*IDN?").catch((e) => toast(String(e)));
    $("sc-send").onclick = () => {
      const c = $("sc-cmd").value.trim();
      if (c) scAsk(c).catch((e) => { toast(String(e)); scLog(String(e)); });
    };
    $("sc-meas").onclick = () => scMeasureNow();
    $("sc-meas-auto").onchange = (e) => {
      if (scMeasTimer) { clearInterval(scMeasTimer); scMeasTimer = null; }
      if (e.target.checked) scMeasTimer = setInterval(() => { if (scPaneVisible()) scMeasureNow(); }, 2000);
    };
    $("sc-meas-ch").onchange = () => {
      clearMeasurement();
      if ($("sc-meas-auto").checked) void scMeasureNow();
    };
    $("sc-wave").onclick = () => scReadWave({ auto: false });
    $("sc-wave-auto").onchange = (e) => {
      if (scWaveTimer) { clearInterval(scWaveTimer); scWaveTimer = null; }
      if (e.target.checked) scWaveTimer = setInterval(() => { if (scPaneVisible()) scReadWave({ auto: true }); }, 2000);
    };
    $("sc-wave-points").onchange = () => { if (scWaveTimer) scReadWave({ auto: true }); };
    $("sc-view-wave").onclick = () => scSetView("wave");
    if ($("sc-wave-new")) $("sc-wave-new").onclick = () => scSetView("wave");
    $("sc-view-shot").onclick = () => {
      if (scShotData) scSetView("shot");
      else void scShotGo();
    };
    $("sc-shot-btn").onclick = () => scShotGo();
    $("sc-shot-save").onclick = () => scShotSave();
    $("sc-tb-apply").onclick = async () => {
      const token = guard.generation();
      try {
        await invoke("scope_control", { args: { timebase: Number($("sc-tb").value) } });
        if (!guard.isActive(token)) return;
        toast(en("时基已改"));
        await scRefreshInfo(true, token);
      } catch (e) { if (guard.isActive(token)) toast(String(e)); }
    };
    $("sc-trig-apply").onclick = async () => {
      const token = guard.generation();
      try {
        await invoke("scope_control", {
          args: { trigger_source: $("sc-trig-src").value, trigger_level: Number($("sc-trig-lev").value) },
        });
        if (!guard.isActive(token)) return;
        toast(en("触发已改"));
        await scRefreshInfo(true, token);
      } catch (e) { if (guard.isActive(token)) toast(String(e)); }
    };
    $("sc-run").onclick = () => {
      const token = guard.generation();
      invoke("scope_control", { args: { run: true } })
        .then(() => { if (!guard.isActive(token)) return; toast("RUN"); return scRefreshInfo(true, token); })
        .catch((e) => { if (guard.isActive(token)) toast(String(e)); });
    };
    $("sc-stop").onclick = () => {
      const token = guard.generation();
      invoke("scope_control", { args: { run: false } })
        .then(() => { if (!guard.isActive(token)) return; toast("STOP"); return scRefreshInfo(true, token); })
        .catch((e) => { if (guard.isActive(token)) toast(String(e)); });
    };
    $("sc-aut").onclick = async () => {
      const token = guard.generation();
      try {
        toast(en("自动设置中…（示波器要几秒）"));
        await invoke("scope_control", { args: { autoset: true } });
        if (!guard.isActive(token)) return;
        await scRefreshInfo(true, token);
        if (!guard.isActive(token)) return;
        await scReadWave({ auto: false, token });
        if (!guard.isActive(token)) return;
        await scMeasureNow(token);
      } catch (e) { if (guard.isActive(token)) toast(String(e)); }
    };
    scRenderInfo();
    scRenderChannels();
  }

  let scopeDockApi = null;
  let syncScopeDockLabels = () => {};

  function mountScopeWorkbench() {
    if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
    const work = document.querySelector('.workpane[data-work="scope"]');
    const toolbar = work?.querySelector(".scopetoolbar");
    const param = document.querySelector('.parampane[data-param="scope"]');
    if (!work || !toolbar || !param || param.dataset.scDockMounted === "1") return;
    param.dataset.scDockMounted = "1";

    // 1. Move compact connection controls into the top toolbar so right sidebar is eliminated
    const connGroup = document.createElement("div");
    connGroup.className = "sc-conn-group";
    connGroup.dataset.helpTopic = "help-scope-connect";
    const connLabel = document.createElement("span");
    connLabel.className = "lb help-label";
    connLabel.textContent = pickScope("连接", "Connect");
    connGroup.appendChild(connLabel);
    const hostEl = $("sc-host");
    const portEl = $("sc-port");
    const openEl = $("sc-open");
    const closeEl = $("sc-close");
    const stateEl = $("sc-state");
    const modelEl = $("sc-model");
    if (hostEl) {
      hostEl.placeholder = "192.168.1.100";
      connGroup.appendChild(hostEl);
    }
    if (portEl) connGroup.appendChild(portEl);
    if (openEl) {
      openEl.classList.add("small");
      connGroup.appendChild(openEl);
    }
    if (closeEl) {
      closeEl.classList.add("small");
      connGroup.appendChild(closeEl);
    }
    if (stateEl) connGroup.appendChild(stateEl);
    const sep = document.createElement("span");
    sep.className = "sep";
    toolbar.insertBefore(sep, toolbar.firstChild);
    if (modelEl) toolbar.insertBefore(modelEl, sep);
    toolbar.insertBefore(connGroup, toolbar.firstChild);

    // 2. Capture existing controls from parampane before mounting bottom collapsible dock
    const channelsEl = $("sc-channels");
    const infoEl = $("sc-info");
    const measDetailsEl = param.querySelector("details:has(#sc-meas)") || $("sc-meas")?.closest("details");
    const measChEl = $("sc-meas-ch");
    const measOutEl = $("sc-meas-out");
    const tbEl = $("sc-tb");
    const tbApplyEl = $("sc-tb-apply");
    const trigSrcEl = $("sc-trig-src");
    const trigLevEl = $("sc-trig-lev");
    const trigApplyEl = $("sc-trig-apply");
    const idnEl = $("sc-idn");
    const cmdEl = $("sc-cmd");
    const sendEl = $("sc-send");
    const logEl = $("sc-log");

    // 3. Build Bottom Collapsible Tabbed Dock (reusing createBottomDock)
    const bar = document.createElement("div");
    bar.className = "sc-dock-bar";
    bar.setAttribute("role", "tablist");

    const tabsMeta = [
      { id: "channels", zh: "通道", enText: "Channels", badgeId: "sc-dock-ch-badge", badgeText: "0", helpTopic: "help-scope-channels" },
      { id: "trig", zh: "时基与触发", enText: "Timebase & Trigger" },
      { id: "measure", zh: "测量与状态", enText: "Measure & Info" },
      { id: "scpi", zh: "SCPI 控制台", enText: "SCPI Console", helpTopic: "help-scope-scpi" },
    ];
    const tabBtns = new Map();
    const tabLabels = new Map();
    for (const meta of tabsMeta) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sc-dock-tab";
      btn.setAttribute("role", "tab");
      btn.dataset.scTab = meta.id;
      if (meta.helpTopic) btn.dataset.helpTopic = meta.helpTopic;
      const txt = document.createElement("span");
      if (meta.helpTopic) txt.className = "help-label";
      txt.textContent = pickScope(meta.zh, meta.enText);
      btn.appendChild(txt);
      tabLabels.set(meta.id, { el: txt, zh: meta.zh, enText: meta.enText });
      if (meta.badgeId) {
        const badge = document.createElement("span");
        badge.id = meta.badgeId;
        badge.className = "sc-dock-badge";
        badge.textContent = meta.badgeText || "";
        btn.appendChild(badge);
      }
      tabBtns.set(meta.id, btn);
      bar.appendChild(btn);
    }

    const barSpacer = document.createElement("span");
    barSpacer.className = "grow";
    bar.appendChild(barSpacer);

    if (measDetailsEl) {
      measDetailsEl.classList.add("sc-quick-meas");
      const summaryEl = measDetailsEl.querySelector(":scope > summary");
      if (summaryEl) measDetailsEl.replaceChildren(summaryEl);
      bar.appendChild(measDetailsEl);
    }

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "btn small sc-dock-toggle";
    bar.appendChild(toggleBtn);

    const body = document.createElement("div");
    body.className = "sc-dock-body";

    const panels = new Map();
    const makePanel = (id) => {
      const el = document.createElement("div");
      el.className = "sc-dock-panel";
      el.id = `sc-dock-panel-${id}`;
      el.setAttribute("role", "tabpanel");
      el.hidden = true;
      panels.set(id, el);
      body.appendChild(el);
      return el;
    };

    // Panel: Channels
    const chPanel = makePanel("channels");
    chPanel.dataset.helpContext = "help-scope-channels";
    if (channelsEl) chPanel.appendChild(channelsEl);

    // Panel: Timebase & Trigger
    const trigPanel = makePanel("trig");
    trigPanel.dataset.helpContext = "help-scope-timebase";
    const trigHelpDetails = document.createElement("details");
    trigHelpDetails.className = "sc-tb-help";
    trigHelpDetails.open = true;
    const trigHelpSummary = document.createElement("summary");
    trigHelpSummary.dataset.helpTopic = "help-scope-timebase";
    trigHelpSummary.addEventListener("click", (e) => e.preventDefault());
    const trigHelpLabel = document.createElement("span");
    trigHelpLabel.className = "help-label";
    trigHelpLabel.textContent = pickScope("时基 / 触发", "Timebase / trigger");
    trigHelpSummary.appendChild(trigHelpLabel);
    trigHelpDetails.appendChild(trigHelpSummary);
    const trigGrid = document.createElement("div");
    trigGrid.className = "sc-trig-grid";
    const mkGroup = (zh, enText, ...nodes) => {
      const g = document.createElement("div");
      g.className = "sc-trig-item";
      const lb = document.createElement("span");
      lb.className = "lb";
      lb.textContent = pickScope(zh, enText);
      g.appendChild(lb);
      for (const n of nodes) if (n) g.appendChild(n);
      trigGrid.appendChild(g);
      return lb;
    };
    const lbTb = mkGroup("时基", "Timebase", tbEl, tbApplyEl);
    const lbSrc = mkGroup("触发源", "Trigger", trigSrcEl);
    const lbLev = mkGroup("电平 V", "Level V", trigLevEl, trigApplyEl);
    if (idnEl) trigGrid.appendChild(idnEl);
    trigPanel.append(trigHelpDetails, trigGrid);

    // Panel: Measure & Instrument Info
    const measPanel = makePanel("measure");
    const measGrid = document.createElement("div");
    measGrid.className = "sc-meas-grid";
    const measCard = document.createElement("div");
    measCard.className = "sc-meas-card";
    const measHead = document.createElement("div");
    measHead.className = "sc-meas-head";
    const measTitle = document.createElement("b");
    measTitle.textContent = pickScope("自动测量", "Auto Measure");
    const measGrow = document.createElement("span");
    measGrow.className = "grow";
    measHead.appendChild(measTitle);
    if (measChEl) measHead.appendChild(measChEl);
    measHead.appendChild(measGrow);
    measCard.appendChild(measHead);
    if (measOutEl) measCard.appendChild(measOutEl);

    const infoCard = document.createElement("div");
    infoCard.className = "sc-meas-card";
    const infoHead = document.createElement("div");
    infoHead.className = "sc-meas-head";
    infoHead.dataset.helpTopic = "help-scope-status";
    const infoTitle = document.createElement("b");
    infoTitle.className = "help-label";
    infoTitle.textContent = pickScope("设备状态", "Instrument Status");
    infoHead.appendChild(infoTitle);
    infoCard.appendChild(infoHead);
    if (infoEl) infoCard.appendChild(infoEl);

    measGrid.append(measCard, infoCard);
    measPanel.appendChild(measGrid);

    // Panel: SCPI Console
    const scpiPanel = makePanel("scpi");
    scpiPanel.dataset.helpContext = "help-scope-scpi";
    const scpiGrid = document.createElement("div");
    scpiGrid.className = "sc-scpi-grid";
    const scpiForm = document.createElement("div");
    scpiForm.className = "sc-scpi-form";
    if (cmdEl) scpiForm.appendChild(cmdEl);
    const scpiBtns = document.createElement("div");
    scpiBtns.className = "trow";
    if (sendEl) {
      sendEl.classList.add("small");
      scpiBtns.appendChild(sendEl);
    }
    scpiForm.appendChild(scpiBtns);
    scpiGrid.appendChild(scpiForm);
    if (logEl) scpiGrid.appendChild(logEl);
    scpiPanel.appendChild(scpiGrid);

    param.replaceChildren(bar, body);

    let activeTab = "trig";
    let collapsed = false;
    let bottomDock = null;
    let userTouchedDock = false;

    const scheduleResize = () => {
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => scResizePlot());
      } else {
        scResizePlot();
      }
      setTimeout(() => { if (scPaneVisible()) scResizePlot(); }, 220);
    };

    const applyDockUi = ({ animate = false } = {}) => {
      param.classList.toggle("sc-dock-collapsed", collapsed);
      toggleBtn.textContent = collapsed ? pickScope("展开 ▴", "Expand ▴") : pickScope("收起 ▾", "Collapse ▾");
      toggleBtn.setAttribute("aria-expanded", String(!collapsed));
      for (const [id, btn] of tabBtns) {
        btn.setAttribute("aria-selected", String(!collapsed && activeTab === id));
      }
      for (const [id, panel] of panels) {
        panel.hidden = collapsed || activeTab !== id;
      }
      if (bottomDock) {
        if (!collapsed) {
          bottomDock.openPanel(activeTab, { panelId: activeTab });
        } else {
          bottomDock.setCollapsed(true, { animate });
        }
      } else {
        body.hidden = collapsed;
      }
      scheduleResize();
    };

    for (const [id, btn] of tabBtns) {
      btn.onclick = () => {
        userTouchedDock = true;
        if (!collapsed && activeTab === id) {
          collapsed = true;
        } else {
          activeTab = id;
          collapsed = false;
        }
        applyDockUi({ animate: true });
      };
    }
    toggleBtn.onclick = () => {
      userTouchedDock = true;
      collapsed = !collapsed;
      applyDockUi({ animate: true });
    };

    syncScopeDockLabels = () => {
      bar.setAttribute("aria-label", pickScope("示波器面板", "Scope panels"));
      connLabel.textContent = pickScope("连接", "Connect");
      trigHelpLabel.textContent = pickScope("时基 / 触发", "Timebase / trigger");
      const measSumLabel = measDetailsEl?.querySelector(":scope > summary .help-label");
      if (measSumLabel) measSumLabel.textContent = pickScope("测量", "Measure");
      for (const item of tabLabels.values()) item.el.textContent = pickScope(item.zh, item.enText);
      lbTb.textContent = pickScope("时基", "Timebase");
      lbSrc.textContent = pickScope("触发源", "Trigger");
      lbLev.textContent = pickScope("电平 V", "Level V");
      measTitle.textContent = pickScope("自动测量", "Auto Measure");
      infoTitle.textContent = pickScope("设备状态", "Instrument Status");
      toggleBtn.textContent = collapsed ? pickScope("展开 ▴", "Expand ▴") : pickScope("收起 ▾", "Collapse ▾");
    };

    syncScopeDockLabels();
    applyDockUi({ animate: false });

    // Lazily wire shared createBottomDock primitive to keep initial bundle delta minimal
    void import("./workbench-dock.js").then(({ createBottomDock, createPanelRegistry }) => {
      const registry = createPanelRegistry();
      for (const meta of tabsMeta) {
        registry.register(meta.id, {
          label: meta.enText,
          defaultSlot: "bottom",
          mount() {
            for (const [pid, pEl] of panels) pEl.hidden = pid !== meta.id;
          },
        });
      }
      bottomDock = createBottomDock({
        id: "scope",
        registry,
        storageKey: "kdock_scope_dock_v5",
        defaultCollapsed: false,
        defaultRatio: 0.28,
      });
      bottomDock.bindBody(body);
      if (!userTouchedDock) {
        const saved = bottomDock.getState();
        if (saved.activeId && panels.has(saved.activeId)) activeTab = saved.activeId;
        collapsed = saved.collapsed;
      }
      applyDockUi({ animate: false });
    }).catch(() => {});

    scopeDockApi = {
      openTab(id) {
        if (!panels.has(id)) return;
        userTouchedDock = true;
        activeTab = id;
        collapsed = false;
        applyDockUi({ animate: false });
      },
      setCollapsed(next) {
        userTouchedDock = true;
        collapsed = Boolean(next);
        applyDockUi({ animate: false });
      },
    };
  }

  mountScopeWorkbench();
  bindScope();
  window.addEventListener("resize", () => { if (scPaneVisible()) scResizePlot(); });
  if (typeof MutationObserver !== "undefined") {
    const scThemeObserver = new MutationObserver(() => {
      syncScopeDockLabels();
      const nextSig = readScopeAxisColors().sig;
      if (nextSig === scLastThemeSig) return;
      if (scPlot && scView === "wave" && scPaneVisible()) {
        void scDraw(guard.generation(), { preserveZoom: true });
      } else if (Object.keys(scWaves).length) {
        scThemeDirty = true;
      }
    });
    scThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-resolved-theme", "data-preset", "data-accent", "data-glass", "data-scene", "data-lang", "style"],
    });
  }

  return {
    onShow() {
      syncScopeDockLabels();
      scSetView(scView);
    },
    resizePlot: scResizePlot,
    openDockTab(id) {
      scopeDockApi?.openTab(id);
    },
    setDockCollapsed(next) {
      scopeDockApi?.setCollapsed(next);
    },
  };
}
