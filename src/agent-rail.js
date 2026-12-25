import { positionViewportOverlay } from "./viewport-overlay.js";

/**
 * Build the Agent message rail and its hover preview.
 * Kept out of the initial bundle because it is only needed on the Agent page.
 */
async function copyPlainText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("copy failed");
}

let codeBlockModPromise = null;

/**
 * Enhances an Agent chat `<pre>` element with syntax tokens from lazy `code-block.js`
 * and CSS-driven line numbers (`::before { content: attr(data-line); }`) while keeping
 * `pre.textContent` bit-for-bit identical to the original source text.
 */
export function applyChatCodeHighlight(pre, rawText, langHint, mod) {
  if (!pre || !mod || typeof mod.tokenizeLine !== "function") return false;
  const text = String(rawText ?? "");
  const language = mod.detectLanguage ? mod.detectLanguage(langHint || "", text) : "text";
  const maxTokens = Number(mod.MAX_CODE_TOKENS) || 4096;
  const parts = text.split(/(\r\n|\r|\n)/);
  const frag = document.createDocumentFragment();
  const state = {};
  let budget = maxTokens;
  let lineNo = 0;

  for (let i = 0; i < parts.length; i += 2) {
    lineNo += 1;
    const line = parts[i] ?? "";
    const sep = parts[i + 1] ?? "";
    const row = document.createElement("span");
    row.className = "agcode-line";
    row.dataset.line = String(lineNo);
    const tokens = budget > 0 && line.length <= 20000 ? mod.tokenizeLine(line, language, state) : null;
    if (!tokens || tokens.length > budget) {
      budget = 0;
      row.textContent = line;
    } else {
      budget -= tokens.length;
      for (const tok of tokens) {
        if (!tok.text) continue;
        if (tok.kind) {
          const span = document.createElement("span");
          span.className = `tok-${tok.kind}`;
          span.textContent = tok.text;
          row.appendChild(span);
        } else {
          row.appendChild(document.createTextNode(tok.text));
        }
      }
    }
    frag.appendChild(row);
    if (sep) frag.appendChild(document.createTextNode(sep));
  }

  pre.replaceChildren(frag);
  pre.classList.add("agcode-hl");
  pre.dataset.hlLang = language;
  pre.dataset.hlDone = "1";
  return true;
}

/** Add compact copy controls, line numbers, and lazy syntax highlight to fenced code blocks. */
export function decorateCodeBlocks(root, openSnippet) {
  if (!root) return;
  for (const pre of root.querySelectorAll("pre:not([data-copy-ready])")) {
    pre.dataset.copyReady = "1";
    const rawText = pre.textContent || "";
    const wrap = document.createElement("div");
    wrap.className = "agcodewrap";
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);

    const lang = String(pre.dataset.lang || "").trim();
    if (lang) {
      const badge = document.createElement("span");
      badge.className = "agcode-lang";
      badge.textContent = lang;
      wrap.appendChild(badge);
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = "agcodecopy";
    button.dataset.en = "Copy";
    button.dataset.enTitle = "Copy code";
    const english = document.documentElement.dataset.lang === "en";
    button.textContent = english ? "Copy" : "复制";
    button.title = english ? "Copy code" : "复制代码";
    button.setAttribute("aria-label", button.title);
    let resetTimer = 0;
    button.onclick = async (event) => {
      event.preventDefault();
      event.stopPropagation();
      clearTimeout(resetTimer);
      try {
        await copyPlainText(rawText);
        button.classList.remove("failed");
        button.classList.add("copied");
        button.textContent = document.documentElement.dataset.lang === "en" ? "Copied" : "已复制";
        button.title = document.documentElement.dataset.lang === "en" ? "Copied" : "已复制";
      } catch (_) {
        button.classList.remove("copied");
        button.classList.add("failed");
        button.textContent = document.documentElement.dataset.lang === "en" ? "Failed" : "失败";
      }
      resetTimer = setTimeout(() => {
        if (!button.isConnected) return;
        button.classList.remove("copied", "failed");
        const isEnglish = document.documentElement.dataset.lang === "en";
        button.textContent = isEnglish ? "Copy" : "复制";
        button.title = isEnglish ? "Copy code" : "复制代码";
      }, 1200);
    };
    wrap.appendChild(button);
    if (openSnippet) {
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "agcode-edit";
      edit.dataset.en = "Edit";
      edit.textContent = english ? "Edit" : "编辑";
      edit.onclick = e => {
        e.preventDefault();
        e.stopPropagation();
        void openSnippet(rawText,lang);
      };
      wrap.appendChild(edit);
    }

    if (rawText.trim()) {
      codeBlockModPromise ||= import("./code-block.js").catch((err) => { codeBlockModPromise = null; throw err; });
      void codeBlockModPromise.then((mod) => {
        if (!pre.isConnected || pre.dataset.hlDone === "1") return;
        applyChatCodeHighlight(pre, rawText, lang, mod);
      }).catch(() => {});
    }
  }
}

export function buildAgentRail({ rail, box, users, userEvents }) {
  const host = rail.parentElement;
  if (!host) return;
  if (typeof rail.__cleanup === "function") {
    rail.__cleanup();
    rail.__cleanup = null;
  }
  rail.innerHTML = "";
  host.querySelectorAll(".agrailpreview").forEach((node) => node.remove());

  const texts = userEvents.map((event) => String(event?.text || ""));
  const ticks = [];
  const items = [];
  let panel = null;
  let selected = -1;
  let showTimer = 0;
  let hideTimer = 0;

  const clearTimers = () => {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
  };

  const jump = (index) => {
    const dom = users[index];
    if (!dom) return;
    const scale = Number(typeof window !== "undefined" && typeof window.kdockUiScale === "function"
      ? window.kdockUiScale()
      : 1) || 1;
    const top = (dom.getBoundingClientRect().top - box.getBoundingClientRect().top) / scale + box.scrollTop;
    box.scrollTo({ top: Math.max(0, top - box.clientHeight / 3), behavior: "smooth" });
    dom.classList.add("hl");
    setTimeout(() => dom.classList.remove("hl"), 1200);
  };

  const select = (index) => {
    if (!panel || index < 0 || index >= items.length) return;
    selected = index;
    items.forEach((item, i) => item.classList.toggle("active", i === index));
    const item = items[index];
    const list = panel.querySelector(".agrailpreview-list");
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
    }
  };

  const ensurePanel = () => {
    if (panel) return panel;
    panel = document.createElement("div");
    panel.className = "agrailpreview";
    panel.setAttribute("role", "listbox");
    panel.setAttribute("aria-label", "用户消息");
    panel.hidden = true;
    const list = document.createElement("div");
    list.className = "agrailpreview-list";
    texts.forEach((text, index) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "agrailpreview-item";
      item.setAttribute("role", "option");
      item.textContent = text.replace(/\s+/g, " ") || "（空消息）";
      item.onmouseenter = () => select(index);
      item.onclick = () => {
        jump(index);
        hide();
      };
      items.push(item);
      list.appendChild(item);
    });
    panel.appendChild(list);
    panel.onpointerenter = () => clearTimeout(hideTimer);
    panel.onpointerleave = scheduleHide;
    host.appendChild(panel);
    return panel;
  };

  const positionPanel = (index) => {
    if (!panel) return;
    const anchor = ticks[index] || rail;
    const maxHeight = Math.min(320, Math.max(160, Math.floor((box.clientHeight || 480) * 0.72)));
    positionViewportOverlay(panel, anchor, {
      preferredSide: "left",
      preferredAlign: "center",
      gap: 10,
      margin: 8,
      maxHeight,
      preserveOverflow: true,
    });
  };

  const show = (index) => {
    clearTimers();
    const node = ensurePanel();
    select(index);
    node.hidden = false;
    positionPanel(index);
  };

  const scheduleShow = (index) => {
    clearTimeout(hideTimer);
    if (panel && !panel.hidden) {
      show(index);
      return;
    }
    clearTimeout(showTimer);
    showTimer = setTimeout(() => show(index), 280);
  };

  const hide = () => {
    clearTimers();
    if (panel) panel.hidden = true;
    selected = -1;
  };

  const scheduleHide = () => {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 180);
  };

  users.forEach((dom, index) => {
    const preview = String(userEvents[index]?.text || "").replace(/\s+/g, " ").slice(0, 30);
    const tick = document.createElement("button");
    tick.type = "button";
    tick.className = "tick";
    tick.setAttribute("aria-label", preview || "用户消息");
    tick.onclick = () => jump(index);
    tick.onpointerenter = () => scheduleShow(index);
    tick.onfocus = () => show(index);
    tick.onblur = scheduleHide;
    rail.appendChild(tick);
    ticks.push(tick);
  });
  rail.onpointerleave = scheduleHide;

  const updateActive = () => {
    if (!ticks.length) return;
    const cutoff = box.getBoundingClientRect().top + box.clientHeight * 0.36;
    let active = 0;
    users.forEach((dom, index) => {
      if (dom.getBoundingClientRect().top <= cutoff) active = index;
    });
    ticks.forEach((tick, index) => tick.classList.toggle("active", index === active));
    const tick = ticks[active];
    if (tick.offsetTop < rail.scrollTop) {
      rail.scrollTo({ top: tick.offsetTop, behavior: "smooth" });
    } else if (tick.offsetTop + tick.offsetHeight > rail.scrollTop + rail.clientHeight) {
      rail.scrollTo({
        top: tick.offsetTop + tick.offsetHeight - rail.clientHeight,
        behavior: "smooth",
      });
    }
  };
  box.addEventListener("scroll", updateActive, { passive: true });
  rail.__cleanup = () => {
    clearTimers();
    box.removeEventListener("scroll", updateActive);
  };
  requestAnimationFrame(updateActive);
}
