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

let summaryModule;
export async function readHelpSummary(id) {
  summaryModule ??= import("./help-summaries.js").catch(error => {
    console.warn("Help summaries unavailable", error);
    summaryModule = null;
    return {};
  });
  const { summaries, dynamicSummaries } = await summaryModule;
  return summaries?.[id] || dynamicSummaries?.[id];
}

export function bindContextHelp({ open, shortcut, english, scale, hideTooltip }) {
  const root = document.getElementById("ui-root");
  const card = document.createElement("aside");
  card.className = "context-help";
  card.style.userSelect = "text";
  card.hidden = true;
  card.setAttribute("aria-labelledby", "context-help-name");
  card.innerHTML = '<strong id="context-help-name"></strong><p></p><button type="button"><span></span><kbd></kbd></button>';
  root.append(card);
  const button = card.querySelector("button");
  let owner, timer, leaveTimer;
  const read = async id => {
    const pair = await readHelpSummary(id);
    return pair?.[english() ? 1 : 0];
  };
  function dismiss() {
    clearTimeout(timer);
    timer = null;
    clearTimeout(leaveTimer);
    leaveTimer = null;
    owner?.classList.remove("help-active");
    owner = null;
    card.hidden = true;
  }
  function topic() {
    if (document.querySelector(modal)) return;
    return card.hidden ? sectionFor(document.activeElement) : owner.closest(heading).dataset.helpTopic;
  }

  async function show(label) {
    const el = label.closest(heading);
    if (!el) return dismiss();
    const request = timer;
    const [text, placement] = await Promise.all([
      read(el.dataset.helpTopic),
      import("./context-help-placement.js").catch(() => null),
    ]);
    // 离开后即使重新悬停在同一标题，也必须等新定时器到期。
    if (request !== timer || !placement) return;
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
    if (!placement.placeHelpCard(label, card, root, scale())) return dismiss();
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
  function keepOpen() {
    clearTimeout(leaveTimer);
    leaveTimer = null;
  }
  function deferDismiss() {
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(dismiss, 550);
  }
  document.addEventListener("pointerover", e => {
    if (card.contains(e.target)) return keepOpen();
    const label = e.target.closest(".help-label");
    if (!label) {
      const message = e.target.closest(".kdn-error .kdn-msg, .kdn-warn .kdn-msg, .kdn-detail, #toast.err, [role=alert]");
      if (message) {
        message.style.userSelect = "text";
        message.style.cursor = "text";
      }
      return;
    }
    if (e.buttons || e.pointerType === "touch" || e.isPrimary === false ||
      document.querySelector(modal) || !label.getClientRects().length) return;
    if (label === owner) return keepOpen();
    dismiss();
    owner = label;
    timer = setTimeout(() => show(label), 600);
  });
  document.addEventListener("pointerout", e => {
    if (!owner || (!owner.contains(e.target) && !card.contains(e.target))) return;
    if (e.relatedTarget instanceof Node && (owner.contains(e.relatedTarget) || card.contains(e.relatedTarget))) return;
    clearTimeout(timer);
    if (card.hidden) dismiss();
    else deferDismiss();
  });
  document.addEventListener("pointermove", e => {
    if (!leaveTimer || card.hidden || e.buttons) return;
    // 缓慢跨越标题与卡片之间的缝隙时续期，远离卡片后正常收起。
    const r = card.getBoundingClientRect(), pad = 12 * scale();
    if (e.clientX >= r.left - pad && e.clientX <= r.right + pad &&
        e.clientY >= r.top - pad && e.clientY <= r.bottom + pad) deferDismiss();
  });
  document.addEventListener("pointerdown", e => {
    if (!card.contains(e.target)) return dismiss();
    keepOpen();
    // Keep the trigger focused only for the navigation button. Let text selection work.
    if (button.contains(e.target)) e.preventDefault();
  }, true);
  button.onclick = () => {
    const id = topic();
    if (!id) return dismiss();
    const target = owner.closest("summary") || owner.closest("details[data-popover]")?.querySelector("summary");
    target?.focus({ preventScroll: true });
    open(id);
  };
  document.addEventListener("pointercancel", dismiss);
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape" || !owner || e.isComposing || e.defaultPrevented) return;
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
