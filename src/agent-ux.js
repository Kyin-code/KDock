// ── Agent 用户体验增强模块（按需懒加载，不占首屏预算） ─────────────────────────
// 包含：智能粘底滚动与「回到最新」悬浮按钮、消息操作栏、错误恢复动作、
// 首次上手引导与嵌入式快捷指令卡片、审批键盘快捷键、会话右键菜单与草稿记忆、
// 以及文件粘贴/拖拽附件支持。

export const STARTER_PROMPTS = [
  {
    zhTitle: "扫描串口与 USB 设备",
    enTitle: "Scan serial & USB devices",
    zhPrompt: "帮我检查当前电脑连接的串口与 USB 调试设备（J-Link / ST-Link / CMSIS-DAP / USB 转串口），列出端口与驱动状态。",
    enPrompt: "Scan the currently connected serial ports and USB debug probes (J-Link / ST-Link / CMSIS-DAP / USB-UART) and summarize their status.",
  },
  {
    zhTitle: "检查工作区 Git 与构建环境",
    enTitle: "Check Git & build toolchain",
    zhPrompt: "检查当前工作区的 Git 状态、最近提交，以及本地编译/烧录工具链是否就绪。",
    enPrompt: "Inspect the current workspace Git status, recent commits, and verify whether the local build and flashing toolchain is ready.",
  },
  {
    zhTitle: "分析最近传输日志",
    enTitle: "Analyze recent transfer log",
    zhPrompt: "读取最近的传输收发日志，帮我定位异常报错、重启信息或协议交互问题。",
    enPrompt: "Read the recent Transfer log and help identify errors, reset loops, or protocol issues.",
  },
  {
    zhTitle: "查看示波器 / 逻辑分析仪",
    enTitle: "Check scope & logic analyzer",
    zhPrompt: "查看当前逻辑分析仪和示波器的连接与解码状态，告诉我目前能采到什么信号。",
    enPrompt: "Check the current logic analyzer and oscilloscope state and summarize any decoded signals.",
  },
];

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) throw new Error("copy failed");
}

export function createAgentUx(deps) {
  const {
    en,
    toast,
    getLang,
    getMeta,
    getCfg,
    getEvents,
    isRunning,
    isAgentVisible,
    openSettings,
    sendText,
    compactNow,
    renameSession,
    deleteSession,
    attachBytes,
    openGoalEditor,
    onApprovalKey,
  } = deps;

  const isEn = () => getLang() === "en";
  const drafts = new Map();
  let autoFollow = true;
  let jumpBtn = null;
  let chatScrollBound = false;
  let sessionMenuClose = null;
  let approvalKeyBound = false;

  /* ── 1. 智能粘底滚动 + 悬浮「↓ 回到最新」按钮 ─────────────────────────── */
  function ensureJumpButton() {
    const host = document.getElementById("ag-box");
    const chat = document.getElementById("ag-chat");
    if (!host || !chat) return null;
    if (!chatScrollBound) {
      chatScrollBound = true;
      chat.addEventListener("scroll", () => {
        const dist = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
        autoFollow = dist <= 72;
        syncJumpButton();
      }, { passive: true });
    }
    if (jumpBtn && jumpBtn.isConnected) return jumpBtn;
    jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.id = "ag-jump-bottom";
    jumpBtn.className = "agjumpbtn";
    jumpBtn.hidden = true;
    jumpBtn.textContent = "↓ " + en("回到最新");
    jumpBtn.onclick = () => {
      autoFollow = true;
      chat.scrollTo({ top: chat.scrollHeight, behavior: "smooth" });
      jumpBtn.hidden = true;
    };
    host.appendChild(jumpBtn);
    return jumpBtn;
  }

  function syncJumpButton() {
    const btn = ensureJumpButton();
    const chat = document.getElementById("ag-chat");
    if (!btn || !chat) return;
    btn.textContent = "↓ " + en("回到最新");
    const dist = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
    const scrollable = chat.scrollHeight > chat.clientHeight + 120;
    btn.hidden = !scrollable || dist <= 72;
  }

  function scrollTail(force) {
    const chat = document.getElementById("ag-chat");
    if (!chat) return;
    ensureJumpButton();
    if (force) {
      autoFollow = true;
      chat.scrollTop = chat.scrollHeight;
      syncJumpButton();
      return;
    }
    if (autoFollow) {
      chat.scrollTop = chat.scrollHeight;
    }
    syncJumpButton();
  }

  /* ── 2. 会话草稿自动保存与恢复 ────────────────────────────────────────── */
  function saveDraft(sessionId) {
    const inp = document.getElementById("ag-input");
    if (!sessionId || !inp) return;
    const val = inp.value;
    if (val) drafts.set(sessionId, val);
    else drafts.delete(sessionId);
  }

  function restoreDraft(sessionId) {
    const inp = document.getElementById("ag-input");
    if (!inp) return;
    inp.value = (sessionId && drafts.get(sessionId)) || "";
  }

  /* ── 3. 首次引导 + 嵌入式场景快捷入口 ──────────────────────────────────── */
  function buildWelcomeNode() {
    const welcome = document.createElement("div");
    welcome.className = "agwelcome";
    const title = document.createElement("div");
    title.className = "agwelcome-title";
    title.textContent = "Work with KDock";
    const sub = document.createElement("div");
    sub.className = "agwelcome-sub";
    sub.textContent = en("把目标说出来，KDock 会和你一起推进。");
    welcome.append(title, sub);

    const cfg = getCfg();
    const providers = (cfg && cfg.providers) || [];
    const active = providers.find((p) => p.id === (cfg && cfg.activeId)) || providers[0] || null;
    const secrets = (cfg && cfg.secrets) || [];
    const isLocal = !!(active && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(active.endpoint || ""));
    const missingKey = !!(active && !isLocal && !secrets.includes(active.api_key_ref || active.id));

    if (cfg && (!providers.length || missingKey)) {
      const card = document.createElement("div");
      card.className = "agwelcome-cta";
      const msg = document.createElement("div");
      msg.className = "agwelcome-hint";
      msg.textContent = !providers.length
        ? en("先在设置里选择一个模型。")
        : en("当前模型还没有配置 API Key，配置后即可开始对话。");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn small primary";
      btn.textContent = en("配置模型");
      btn.onclick = () => openSettings("model");
      card.append(msg, btn);
      welcome.appendChild(card);
    }

    const chips = document.createElement("div");
    chips.className = "agwelcome-chips";
    for (const item of STARTER_PROMPTS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "agwelcome-chip";
      chip.textContent = isEn() ? item.enTitle : item.zhTitle;
      chip.title = isEn() ? item.enPrompt : item.zhPrompt;
      chip.onclick = () => {
        const prompt = isEn() ? item.enPrompt : item.zhPrompt;
        const inp = document.getElementById("ag-input");
        if (!providers.length || missingKey) {
          if (inp) { inp.value = prompt; inp.focus(); }
          openSettings("model");
          return;
        }
        sendText(prompt);
      };
      chips.appendChild(chip);
    }
    welcome.appendChild(chips);
    return welcome;
  }

  /* ── 4. 消息悬停操作栏 & 错误恢复按钮 ──────────────────────────────────── */
  function lastUserTextBefore(ev) {
    const events = getEvents() || [];
    const idx = ev ? events.lastIndexOf(ev) : events.length;
    const end = idx >= 0 ? idx : events.length;
    for (let i = end - 1; i >= 0; i--) {
      if (events[i]?.type === "user" && String(events[i].text || "").trim()) {
        return String(events[i].text);
      }
    }
    return "";
  }

  function enhanceMessageNode(wrap, kind, text, ev, opts = {}) {
    if (!wrap || !text || opts.running) return;
    if (kind === "assistant" || kind === "user") {
      const bar = document.createElement("div");
      bar.className = "agmsg-actions";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "agmsg-act";
      copyBtn.textContent = kind === "assistant" ? en("复制原文") : en("复制");
      copyBtn.onclick = async (e) => {
        e.stopPropagation();
        try {
          await copyText(String(text));
          toast(en("已复制"));
        } catch (_) {
          toast(en("复制失败"));
        }
      };
      bar.appendChild(copyBtn);

      if (kind === "user") {
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "agmsg-act";
        editBtn.textContent = en("编辑并重发");
        editBtn.onclick = (e) => {
          e.stopPropagation();
          const inp = document.getElementById("ag-input");
          if (!inp) return;
          inp.value = String(text);
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        };
        bar.appendChild(editBtn);
      } else if (kind === "assistant") {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "agmsg-act";
        retryBtn.textContent = en("重新生成");
        retryBtn.onclick = (e) => {
          e.stopPropagation();
          if (isRunning()) return toast(en("当前仍在运行中"));
          const prompt = lastUserTextBefore(ev);
          if (!prompt) return toast(en("没有可重发的用户消息"));
          sendText(prompt);
        };
        bar.appendChild(retryBtn);
      }
      wrap.appendChild(bar);
      return;
    }

    if (kind === "err") {
      const acts = document.createElement("div");
      acts.className = "agerr-actions";
      const raw = String(text || "");

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn tiny primary";
      retryBtn.textContent = en("重试");
      retryBtn.onclick = (e) => {
        e.stopPropagation();
        if (isRunning()) return toast(en("当前仍在运行中"));
        const prompt = lastUserTextBefore(ev);
        if (!prompt) return toast(en("没有可重发的用户消息"));
        sendText(prompt);
      };
      acts.appendChild(retryBtn);

      if (/401|402|403|404|api.?key|密钥|余额|模型|provider|unauthorized|forbidden/i.test(raw)) {
        const cfgBtn = document.createElement("button");
        cfgBtn.type = "button";
        cfgBtn.className = "btn tiny";
        cfgBtn.textContent = en("打开模型设置");
        cfgBtn.onclick = (e) => {
          e.stopPropagation();
          openSettings("model");
        };
        acts.appendChild(cfgBtn);
      }
      if (/413|context|length|token|上下文|过长|too long|maximum/i.test(raw)) {
        const cmpBtn = document.createElement("button");
        cmpBtn.type = "button";
        cmpBtn.className = "btn tiny";
        cmpBtn.textContent = en("压缩上下文");
        cmpBtn.onclick = (e) => {
          e.stopPropagation();
          compactNow();
        };
        acts.appendChild(cmpBtn);
      }
      wrap.appendChild(acts);
    }
  }

  /* ── 5. 会话右键菜单（重命名 / 复制标题 / 删除，不再右键直接删） ──────── */
  function openSessionMenu(session, x, y) {
    if (sessionMenuClose) { sessionMenuClose(); sessionMenuClose = null; }
    document.querySelectorAll(".wsctxmenu").forEach((n) => n.remove());
    const menu = document.createElement("div");
    menu.className = "wsctxmenu";
    menu.setAttribute("role", "menu");
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (sessionMenuClose === close) sessionMenuClose = null;
      menu.remove();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
    sessionMenuClose = close;
    const add = (label, fn, danger = false) => {
      const b = document.createElement("button");
      b.type = "button";
      if (danger) b.className = "danger";
      b.textContent = en(label);
      b.onclick = async (ev) => {
        ev.stopPropagation();
        close();
        await fn();
      };
      menu.appendChild(b);
    };
    add("重命名对话", () => renameSession(session));
    add("复制", async () => {
      try { await copyText(session.title || ""); toast(en("已复制")); } catch (_) {}
    });
    add("删除对话", () => deleteSession(session), true);
    document.body.appendChild(menu);
    const outside = (ev) => { if (!menu.contains(ev.target)) close(); };
    const escape = (ev) => { if (ev.key === "Escape") close(); };
    requestAnimationFrame(() => {
      if (closed) return;
      const r = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - r.width - 6))}px`;
      menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - r.height - 6))}px`;
    });
    setTimeout(() => {
      if (closed) return;
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("keydown", escape, true);
    }, 0);
  }

  /* ── 6. 绑定交互增强：粘贴/拖入文件、目标按钮、审批 Y/N 快捷键 ─────────── */
  function bindInteractive() {
    ensureJumpButton();
    const inp = document.getElementById("ag-input");
    if (inp && !inp.dataset.uxBound) {
      inp.dataset.uxBound = "1";
      // 粘贴文件到输入框（例如截图、日志、固件配置文件）
      inp.addEventListener("paste", async (e) => {
        const files = [...(e.clipboardData?.files || [])];
        if (!files.length) return;
        e.preventDefault();
        for (const file of files.slice(0, 4)) {
          try {
            const buf = new Uint8Array(await file.arrayBuffer());
            const ext = (file.type && file.type.split("/")[1]) || "bin";
            const name = file.name || `paste-${Date.now()}.${ext}`;
            await attachBytes(name, buf);
          } catch (err) {
            toast(String(err));
          }
        }
      });
      // 浏览器级拖入文件（例如拖拽日志/代码文件）
      inp.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          inp.classList.add("dragover");
        }
      });
      inp.addEventListener("dragleave", () => inp.classList.remove("dragover"));
      inp.addEventListener("drop", async (e) => {
        inp.classList.remove("dragover");
        const files = [...(e.dataTransfer?.files || [])];
        if (!files.length) return;
        e.preventDefault();
        for (const file of files.slice(0, 4)) {
          try {
            const buf = new Uint8Array(await file.arrayBuffer());
            await attachBytes(file.name || `drop-${Date.now()}.bin`, buf);
          } catch (err) {
            toast(String(err));
          }
        }
      });
    }

    // 在输入框顶部 meta 栏挂一个轻量的「设定长期目标」快捷按钮（不碰 .agcomposer 工具条）
    const metaBar = document.querySelector('[data-work="agent"] .agcomposer-meta');
    if (metaBar && !document.getElementById("ag-goal-toggle")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "ag-goal-toggle";
      btn.className = "btn tiny aggoal-btn";
      btn.textContent = en("设定长期目标");
      btn.onclick = () => openGoalEditor();
      const usage = document.getElementById("ag-usage");
      if (usage && usage.parentElement === metaBar) metaBar.insertBefore(btn, usage);
      else metaBar.appendChild(btn);
    }

    // 审批卡片键盘快捷键：焦点不在输入框且有待批准卡片时，按 Y 允许 / N 拒绝
    if (!approvalKeyBound) {
      approvalKeyBound = true;
      document.addEventListener("keydown", (e) => {
        if (!isAgentVisible() || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
        const t = e.target;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
        const key = String(e.key || "").toLowerCase();
        if (key !== "y" && key !== "n") return;
        if (onApprovalKey(key === "y")) e.preventDefault();
      });
    }
  }

  function syncLabels() {
    syncJumpButton();
    const goalBtn = document.getElementById("ag-goal-toggle");
    if (goalBtn) goalBtn.textContent = en("设定长期目标");
  }

  return {
    scrollTail,
    syncJumpButton,
    saveDraft,
    restoreDraft,
    buildWelcomeNode,
    enhanceMessageNode,
    openSessionMenu,
    bindInteractive,
    syncLabels,
  };
}
