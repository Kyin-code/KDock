// Help IDs live on the heading, never on its translated text or child actions.
const heading = "[data-help-topic]";
const pane = "[data-work], [data-param]";
const modal = ".kdmodal, .modal:not([hidden])";

export function pageHelpTopics() {
  const topics = new Map();
  for (const el of document.querySelectorAll(heading)) {
    const id = el.dataset.helpTopic;
    const owner = el.closest(pane);
    if (!owner || owner.hidden) continue;
    const title = el.querySelector(".help-label")?.textContent.trim();
    if (!title) continue;
    if (!topics.has(id)) topics.set(id, new Set());
    topics.get(id).add(title);
  }
  return Array.from(topics, ([id, labels]) => [id, [...labels].join(" / ")]);
}

// Flat parameter panes have sibling headers. The same walk handles fields
// inside a <details>, where the first sibling is its summary.
function sectionFor(field) {
  const owner = field?.closest(pane);
  if (!owner || owner.hidden) return null;
  for (let node = field; node && node !== owner; node = node.parentElement) {
    if (node.dataset.helpContext) return node.dataset.helpContext;
    if (node.matches(heading)) return node.dataset.helpTopic;
    for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
      if (prev.matches(heading)) return prev.dataset.helpTopic;
      if (prev.matches(".cardtitle, summary, .msec-h")) break;
    }
  }
  return null;
}

export function bindContextHelp({ open, shortcut, english, scale, hideTooltip }) {
  const root = document.getElementById("ui-root");
  const card = document.createElement("aside");
  card.className = "context-help";
  card.hidden = true;
  card.setAttribute("aria-labelledby", "context-help-name");
  card.innerHTML = '<strong id="context-help-name"></strong><p></p><button type="button"><span></span><kbd></kbd></button>';
  root.append(card);
  const button = card.querySelector("button");
  let owner, timer, leaveTimer;
  let summaries;
  const read = async id => {
    summaries ??= import("./help-summaries.js").then(m => m.summaries).catch(error => {
      console.warn("Help summaries unavailable", error);
      summaries = null;
      return {};
    });
    const pair = (await summaries)[id];
    return pair?.[english() ? 1 : 0];
  };
  function dismiss() {
    clearTimeout(timer);
    clearTimeout(leaveTimer);
    owner?.classList.remove("help-active");
    owner = null;
    card.hidden = true;
  }
  function topic() {
    if (document.querySelector(modal)) return;
    return card.hidden ? sectionFor(document.activeElement) : owner.closest(heading).dataset.helpTopic;
  }

  function place(label) {
    const unit = scale();
    const r = label.getBoundingClientRect();
    const { width, height } = card.getBoundingClientRect();
    const host = root.getBoundingClientRect();
    const gap = 10 * unit, edge = 8 * unit;
    const clamp = (v, max) => Math.max(edge, Math.min(v, max - edge));
    // Native browser surfaces sit above the DOM. Keep active traces unobstructed too.
    const avoid = [r];
    for (const [state, surface] of [
      [null, "kb-host"],
      ["#sc-wave-auto:checked", "sc-plot-wrap"],
      ["#la-dev-start:disabled", "la-canvas"],
      ["#cap-stop:enabled", "cap-view"],
      ["#ch-live-dot.live, #ch-live-dot.demo", "chart-box"],
    ]) {
      if (state && !document.querySelector(state)) continue;
      const el = document.getElementById(surface);
      if (el?.getClientRects().length) avoid.push(el.getBoundingClientRect());
    }
    const editor = document.activeElement;
    if (editor?.matches("input, textarea, [contenteditable=true]")) avoid.push(editor.getBoundingClientRect());
    for (const [x, y] of [
      [r.left - gap - width, r.top - 6 * unit],
      [r.right + gap, r.top - 6 * unit],
      [r.left, r.bottom + gap],
      [r.left, r.top - gap - height],
    ]) {
      const left = clamp(x, innerWidth - width), top = clamp(y, innerHeight - height);
      if (avoid.some(b => left < b.right && left + width > b.left && top < b.bottom && top + height > b.top)) continue;
      card.style.left = (left - host.left) / unit + "px";
      card.style.top = (top - host.top) / unit + "px";
      return true;
    }
    return false;
  }

  async function show(label) {
    const el = label.closest(heading);
    if (!el) return dismiss();
    const text = await read(el.dataset.helpTopic);
    if (owner !== label || !text || !label.matches(":hover") || !label.getClientRects().length ||
        document.querySelector(modal + ", .tb-menu-pop, .wsctxmenu, .agselect-menu:not([hidden])")) return;
    hideTooltip();
    card.querySelector("strong").textContent = label.textContent.trim();
    card.querySelector("p").textContent = text;
    button.querySelector("span").textContent = english() ? "Read full help" : "查看完整说明";
    const key = shortcut();
    const kbd = button.querySelector("kbd");
    kbd.textContent = key;
    kbd.hidden = !key;
    card.hidden = false;
    if (!place(label)) return dismiss();
    label.classList.add("help-active");
  }

  // Pointer hover never takes focus. Focusing a field provides the same
  // description to assistive technology without opening a floating panel.
  const description = document.createElement("span");
  description.hidden = true;
  description.id = "context-help-description";
  root.append(description);
  document.addEventListener("focusin", async e => {
    const field = e.target;
    if (card.contains(field)) return;
    dismiss();
    const id = sectionFor(field);
    if (!id || field.hasAttribute("aria-describedby")) return;
    const text = await read(id);
    if (text && field === document.activeElement && !field.hasAttribute("aria-describedby")) {
      description.textContent = text;
      field.setAttribute("aria-describedby", description.id);
    }
  });
  document.addEventListener("focusout", e => {
    if (e.target.getAttribute?.("aria-describedby") === description.id) e.target.removeAttribute("aria-describedby");
  });
  document.addEventListener("pointerover", e => {
    if (card.contains(e.target)) { clearTimeout(leaveTimer); return; }
    const label = e.target.closest(".help-label");
    if (!label || e.buttons || e.pointerType === "touch") return;
    if (label === owner) { clearTimeout(leaveTimer); return; }
    dismiss();
    owner = label;
    timer = setTimeout(() => show(label), 600);
  });
  document.addEventListener("pointerout", e => {
    if (!owner || (!owner.contains(e.target) && !card.contains(e.target))) return;
    if (e.relatedTarget instanceof Node && (owner.contains(e.relatedTarget) || card.contains(e.relatedTarget))) return;
    clearTimeout(timer);
    if (card.hidden) dismiss();
    else leaveTimer = setTimeout(dismiss, 250);
  });
  document.addEventListener("pointerdown", e => {
    if (card.contains(e.target)) e.preventDefault();
    else dismiss();
  }, true);
  button.onclick = () => {
    const id = topic();
    if (!id) return dismiss();
    const target = owner.closest("summary") || owner.closest("details[data-popover]")?.querySelector("summary");
    target?.focus({ preventScroll: true });
    open(id);
  };
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape" || !owner) return;
    if (!card.hidden) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    dismiss();
  }, true);
  document.addEventListener("scroll", e => {
    if (owner && (e.target === document || e.target.contains?.(owner))) dismiss();
  }, true);
  document.addEventListener("wheel", e => { if (!card.contains(e.target)) dismiss(); }, true);
  window.addEventListener("resize", dismiss);
  window.addEventListener("blur", dismiss);
  return { dismiss, topic };
}
