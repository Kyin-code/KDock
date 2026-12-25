import { showNativeDialog } from "./dialog-focus.js";
import { computeOverlayRect, measureLogicalViewport, positionViewportOverlay } from "./viewport-overlay.js";

/**
 * Pure builder for the unified Agent Talk member context menu items.
 * Shared by both message feed avatars/names and sidebar roster rows.
 */
export function buildMemberMenuItems({
  member,
  present = true,
  isHostView = true,
  inScope = true,
  canGroup = false,
  canGrant = false,
  canRevoke = false,
  canRename = false,
  canRemove = false,
  showAsk = false,
  canAsk = false,
  t = (zh) => zh,
} = {}) {
  if (!member) return [];
  const items = [];
  const isHost = member.kind === "host";
  if (present && !isHost) {
    items.push({
      id: "mention",
      label: t("@ 提及", "@ Mention"),
      disabled: !inScope,
    });
  }
  if (present && canGroup && !isHost) {
    items.push({
      id: "group",
      label: t("拉小群…", "Start group…"),
      disabled: false,
    });
  }
  if (present) {
    items.push({
      id: "inspect",
      label: t("查看角色与授权", "View role & authorization"),
      disabled: false,
    });
  }
  items.push({
    id: "copyName",
    label: t("复制成员名", "Copy name"),
    disabled: false,
  });
  if (member.kind === "agent") {
    items.push({
      id: "copyTitle",
      label: t("复制会话标题", "Copy chat title"),
      disabled: false,
    });
  }
  if (isHostView && present && isHost && canRename) {
    items.push({ separator: true });
    items.push({ id: "rename", label: t("重命名", "Rename"), disabled: false });
  }
  if (isHostView && present && !isHost) {
    const hostItems = [];
    if (showAsk && member.kind === "model") {
      hostItems.push({ id: "ask", label: t("请其发言", "Ask to speak"), disabled: !canAsk });
    }
    if (canGrant) {
      hostItems.push({ id: "grant", label: t("项目授权…", "Project authorization…"), disabled: false });
      hostItems.push({ id: "grantBatch", label: t("批量授权…", "Batch authorize…"), disabled: false });
    }
    if (canRevoke) {
      hostItems.push({ id: "revoke", label: t("撤销授权", "Revoke authorization"), danger: true, disabled: false });
    }
    if (canRename) {
      hostItems.push({ id: "rename", label: t("重命名", "Rename"), disabled: false });
    }
    if (canRemove) {
      hostItems.push({ id: "remove", label: t("请离", "Disconnect"), danger: true, disabled: false });
    }
    if (hostItems.length) {
      items.push({ separator: true });
      items.push(...hostItems);
    }
  }
  return items;
}

/**
 * Mounts a single Top-Layer `<dialog>` context menu inside the Talk room.
 * Using native `showModal()` keeps the menu above all cards, glass rails, and dialogs
 * while providing automatic Escape dismissal and focus restoration.
 */
export function mountMemberMenu({ root, t, node, onSelect }) {
  let dialog = root.querySelector("#talk-member-menu");
  if (!dialog) {
    dialog = node("dialog", "talk-ctxmenu", "");
    dialog.id = "talk-member-menu";
    dialog.setAttribute("aria-label", t("成员操作菜单", "Member actions"));
    root.append(dialog);
  }
  let currentMember = null;
  let currentOpener = null;
  let currentOpts = null;
  let pendingSelection = null;

  const HANDS_OFF_FOCUS = new Set(["rename", "mention", "group", "inspect", "grant", "grantBatch", "remove"]);

  const close = () => {
    if (dialog.open) dialog.close();
  };

  const onViewportChange = () => {
    if (!dialog.open || !currentOpts) return;
    if (currentOpts.anchorEl && (!currentOpts.anchorEl.isConnected || currentOpts.anchorEl.getClientRects().length === 0)) {
      close();
      return;
    }
    positionMenu(currentOpts);
  };

  dialog.addEventListener("close", () => {
    window.removeEventListener("resize", onViewportChange);
    currentOpts = null;
    if (!pendingSelection) return;
    const chosen = pendingSelection;
    pendingSelection = null;
    setTimeout(() => onSelect?.(chosen.id, chosen.target, chosen.opts), 0);
  });

  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) close();
  });

  dialog.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const buttons = Array.from(dialog.querySelectorAll("button.talk-ctxmenu-item:not(:disabled)"));
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      buttons[(idx + 1 + buttons.length) % buttons.length].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length].focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      buttons[0].focus();
    } else if (e.key === "End") {
      e.preventDefault();
      buttons[buttons.length - 1].focus();
    }
  });

  function positionMenu(opts) {
    dialog.dataset.overlayEngine = "viewport-overlay";
    if (opts.anchorEl && typeof opts.anchorEl.getBoundingClientRect === "function") {
      positionViewportOverlay(dialog, opts.anchorEl, {
        preferredSide: "bottom",
        preferredAlign: "end",
        gap: 4,
        margin: 8,
        respectTitlebar: true,
      });
      return;
    }
    const vp = measureLogicalViewport(document, { respectTitlebar: true });
    const scale = vp.scale || 1;
    dialog.style.position = "fixed";
    dialog.style.top = "0px";
    dialog.style.left = "0px";
    dialog.style.right = "auto";
    dialog.style.bottom = "auto";
    dialog.style.maxHeight = "";
    dialog.style.maxWidth = `${Math.max(160, Math.floor(vp.width - 16))}px`;
    const rawBox = dialog.getBoundingClientRect();
    const cbLeft = rawBox.left / scale;
    const cbTop = rawBox.top / scale;
    const x = (Number(opts.x) || 8) / scale;
    const y = (Number(opts.y) || 8) / scale;
    const placed = computeOverlayRect({
      anchorRect: { left: x, right: x, top: y, bottom: y, width: 0, height: 0 },
      overlaySize: {
        width: Math.max(dialog.offsetWidth || 0, rawBox.width / scale),
        height: Math.max(dialog.offsetHeight || 0, rawBox.height / scale),
      },
      viewport: vp,
      preferredSide: "bottom",
      preferredAlign: "start",
      gap: 2,
      margin: 8,
    });
    dialog.style.left = `${Math.round(placed.left - cbLeft)}px`;
    dialog.style.top = `${Math.round(placed.top - cbTop)}px`;
    dialog.style.maxHeight = `${placed.maxHeight}px`;
    dialog.style.overflowY = placed.scrollable ? "auto" : "";
    dialog.dataset.overlaySide = placed.side;
  }

  function open(opts) {
    const items = buildMemberMenuItems({ ...opts, t });
    if (!items.length) return;
    currentMember = opts.member;
    currentOpener = opts.opener || null;
    currentOpts = opts;
    const header = node("div", "talk-ctxmenu-head", opts.member.name);
    const list = node("div", "talk-ctxmenu-list", "");
    list.setAttribute("role", "menu");
    for (const item of items) {
      if (item.separator) {
        list.append(node("hr", "talk-ctxmenu-sep", ""));
        continue;
      }
      const btn = node("button", "talk-ctxmenu-item" + (item.danger ? " is-danger" : ""), item.label);
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      btn.dataset.action = item.id;
      btn.disabled = !!item.disabled;
      btn.onclick = () => {
        if (HANDS_OFF_FOCUS.has(item.id)) dialog.__kdOpener = null;
        pendingSelection = { id: item.id, target: currentMember, opts };
        close();
      };
      list.append(btn);
    }
    dialog.replaceChildren(header, list);
    const first = dialog.querySelector("button.talk-ctxmenu-item:not(:disabled)");
    showNativeDialog(dialog, { opener: currentOpener, initialFocus: first });
    positionMenu(opts);
    window.removeEventListener("resize", onViewportChange);
    window.addEventListener("resize", onViewportChange);
  }

  return { open, close, dialog };
}
