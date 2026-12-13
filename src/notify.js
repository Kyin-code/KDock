/**
 * Reusable global right-side notification system for all KDock views.
 *
 * Supports four severity levels ("info" | "success" | "warn" | "error"),
 * distinct color accents & icons, title/message/detail hierarchy, quick action
 * buttons, deduplication (`dedupeKey`), hover-to-pause countdown bar, and
 * full dark/light theme + zoom compatibility.
 */

const LEVELS = new Set(["info", "success", "warn", "error"]);
const DEFAULT_DURATIONS = {
  info: 4200,
  success: 3200,
  warn: 7500,
  error: 8500,
};
const MAX_VISIBLE = 2;

const ICONS = {
  info: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.6"/><path d="M10 9v4.5M10 6.4v.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  success: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.6"/><path d="M6.7 10.2 9 12.5 13.6 7.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warn: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M10 3.2 17.2 15.8a1.1 1.1 0 0 1-.95 1.65H3.75a1.1 1.1 0 0 1-.95-1.65L10 3.2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10 8v3.8M10 14.3v.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  error: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.6"/><path d="m7.3 7.3 5.4 5.4m0-5.4-5.4 5.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
};

function normalizeLevel(level) {
  const s = String(level || "info").toLowerCase();
  if (s === "warning") return "warn";
  if (s === "err" || s === "danger") return "error";
  return LEVELS.has(s) ? s : "info";
}

export function classifyConnectionError(errText, translate = (s) => s) {
  const raw = String(errText == null ? "" : errText).trim();
  if (/(拒绝访问|Access is denied|PermissionDenied|占用|in use|busy)/i.test(raw)) {
    return { level: "warn", title: translate("串口被占用"), message: raw, suggestRefreshPorts: true };
  }
  if (/(找不到指定的文件|FileNotFound|NotFound|No such file|未找到|不存在)/i.test(raw)) {
    return { level: "warn", title: translate("串口不可用"), message: raw, suggestRefreshPorts: true };
  }
  if (/(先选一个|没填|不能为空|不合法|无效)/i.test(raw)) {
    return { level: "warn", title: translate("参数未就绪"), message: raw, suggestRefreshPorts: false };
  }
  return { level: "error", title: translate("连接失败"), message: raw, suggestRefreshPorts: false };
}

export function createNotifier({
  doc = typeof document !== "undefined" ? document : null,
  mountSelector = "#ui-root",
  translate = (s) => s,
  maxVisible = MAX_VISIBLE,
} = {}) {
  let seq = 0;
  let stackEl = null;
  const active = new Map();
  const byDedupe = new Map();

  function ensureStack() {
    if (!doc) return null;
    if (stackEl && stackEl.isConnected) return stackEl;
    stackEl = doc.getElementById("kd-notify-stack");
    if (!stackEl) {
      stackEl = doc.createElement("div");
      stackEl.id = "kd-notify-stack";
      stackEl.className = "kdn-stack";
      stackEl.setAttribute("role", "region");
      stackEl.setAttribute("aria-label", "Notifications");
      const host = doc.querySelector(mountSelector) || doc.body;
      host?.appendChild(stackEl);
    }
    return stackEl;
  }

  function clearTimer(rec) {
    if (rec.timer !== null) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
  }

  function startTimer(rec, ms) {
    clearTimer(rec);
    if (!(ms > 0)) return;
    rec.remaining = ms;
    rec.startedAt = Date.now();
    rec.timer = setTimeout(() => dismiss(rec.id), ms);
  }

  function pauseTimer(rec) {
    if (rec.timer === null) return;
    const elapsed = Date.now() - rec.startedAt;
    rec.remaining = Math.max(400, rec.remaining - elapsed);
    clearTimer(rec);
  }

  function resumeTimer(rec) {
    if (rec.leaving || !(rec.remaining > 0) || rec.timer !== null) return;
    startTimer(rec, rec.remaining);
  }

  function removeNow(rec) {
    clearTimer(rec);
    active.delete(rec.id);
    if (rec.dedupeKey && byDedupe.get(rec.dedupeKey) === rec.id) {
      byDedupe.delete(rec.dedupeKey);
    }
    rec.el.remove();
  }

  function dismiss(id) {
    const rec = active.get(id);
    if (!rec || rec.leaving) return;
    rec.leaving = true;
    clearTimer(rec);
    rec.el.classList.add("kdn-out");
    setTimeout(() => removeNow(rec), 180);
  }

  function clear() {
    for (const rec of [...active.values()]) removeNow(rec);
  }

  function populateCard(rec, opts) {
    const level = normalizeLevel(opts.level);
    const title = String(opts.title || "").trim();
    const message = String(opts.message || "").trim();
    const detail = String(opts.detail || "").trim();
    const duration = typeof opts.duration === "number"
      ? opts.duration
      : DEFAULT_DURATIONS[level];
    const actions = Array.isArray(opts.actions) ? opts.actions.filter((a) => a && a.label) : [];

    if (level === "warn" || level === "error") {
      actions.push({
        label: translate("复制详情"), dismiss: false,
        onClick: async () => {
          try {
            await navigator.clipboard.writeText([title, message, detail].filter(Boolean).join("\n"));
            rec.el.querySelector(".kdn-act:last-child").textContent = translate("已复制");
          } catch {
            rec.el.querySelector(".kdn-act:last-child").textContent = translate("复制失败");
          }
        },
      });
    }
    rec.level = level;
    rec.el.className = `kdn-card kdn-${level}`;
    rec.el.dataset.level = level;
    rec.el.setAttribute("role", level === "error" || level === "warn" ? "alert" : "status");
    rec.el.innerHTML = "";

    const iconWrap = doc.createElement("div");
    iconWrap.className = "kdn-ico";
    iconWrap.innerHTML = ICONS[level] || ICONS.info;

    const body = doc.createElement("div");
    body.className = "kdn-body";

    if (title) {
      const h = doc.createElement("div");
      h.className = "kdn-title";
      h.textContent = title;
      body.appendChild(h);
    }
    if (message) {
      const m = doc.createElement("div");
      m.className = title ? "kdn-msg" : "kdn-msg kdn-msg-solo";
      m.textContent = message;
      body.appendChild(m);
    }
    if (detail) {
      const d = doc.createElement("div");
      d.className = "kdn-detail";
      d.textContent = detail;
      body.appendChild(d);
    }
    if (actions.length) {
      const row = doc.createElement("div");
      row.className = "kdn-actions";
      for (const act of actions) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = `kdn-act${act.primary ? " primary" : ""}`;
        btn.textContent = String(act.label);
        btn.onclick = () => {
          try { act.onClick?.(); } finally {
            if (act.dismiss !== false) dismiss(rec.id);
          }
        };
        row.appendChild(btn);
      }
      body.appendChild(row);
    }

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "kdn-close";
    closeBtn.textContent = "×";
    closeBtn.title = translate("关闭");
    closeBtn.setAttribute("aria-label", translate("关闭"));
    closeBtn.onclick = () => dismiss(rec.id);

    rec.el.appendChild(iconWrap);
    rec.el.appendChild(body);
    rec.el.appendChild(closeBtn);

    if (duration > 0) {
      const bar = doc.createElement("div");
      bar.className = "kdn-bar";
      bar.style.setProperty("--kdn-dur", `${duration}ms`);
      rec.el.appendChild(bar);
    }

    rec.duration = duration;
    startTimer(rec, duration);
  }

  function show(input) {
    const opts = typeof input === "string" ? { message: input } : (input || {});
    const message = String(opts.message || "").trim();
    const title = String(opts.title || "").trim();
    if (!message && !title) return null;
    const stack = ensureStack();
    if (!stack) return null;

    const dedupeKey = opts.dedupeKey ? String(opts.dedupeKey) : "";
    if (dedupeKey && byDedupe.has(dedupeKey)) {
      const existing = active.get(byDedupe.get(dedupeKey));
      if (existing && !existing.leaving) {
        populateCard(existing, opts);
        existing.el.classList.remove("kdn-bump");
        void existing.el.offsetWidth;
        existing.el.classList.add("kdn-bump");
        return existing.id;
      }
    }

    while (active.size >= maxVisible) {
      const ordinary = [...active.values()].find(r => r.leaving || ["info", "success"].includes(r.level));
      if (!ordinary && ["info", "success"].includes(normalizeLevel(opts.level))) return null;
      const oldest = ordinary || active.values().next().value;
      if (!oldest) break;
      removeNow(oldest);
    }

    const id = ++seq;
    const el = doc.createElement("div");
    el.dataset.notifyId = String(id);
    const rec = {
      id,
      el,
      level: "info",
      dedupeKey,
      timer: null,
      startedAt: 0,
      remaining: 0,
      duration: 0,
      leaving: false,
    };
    el.addEventListener("mouseenter", () => pauseTimer(rec));
    el.addEventListener("mouseleave", () => resumeTimer(rec));
    el.addEventListener("focusin", () => pauseTimer(rec));
    el.addEventListener("focusout", () => resumeTimer(rec));

    populateCard(rec, opts);
    active.set(id, rec);
    if (dedupeKey) byDedupe.set(dedupeKey, id);
    stack.appendChild(el);
    return id;
  }

  const withLevel = (level) => (message, opts = {}) =>
    show(typeof message === "object" && message !== null ? { ...message, level } : { ...opts, level, message });

  function connectionError(errText, { onRefreshPorts, dedupeKey = "main-link" } = {}) {
    const info = classifyConnectionError(errText, translate);
    return show({
      level: info.level,
      title: info.title,
      message: info.message,
      dedupeKey,
      actions: info.suggestRefreshPorts && typeof onRefreshPorts === "function"
        ? [{ label: translate("刷新串口"), onClick: onRefreshPorts }]
        : [],
    });
  }

  return {
    show,
    info: withLevel("info"),
    success: withLevel("success"),
    warn: withLevel("warn"),
    error: withLevel("error"),
    connectionError,
    dismiss,
    clear,
    count: () => active.size,
  };
}
