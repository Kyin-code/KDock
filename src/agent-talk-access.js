import { formatAuthExpiry } from "./agent-talk-auth.js";

const localScopes = {
  review: ["只读审查", "Read-only review"],
  edit: ["独立 worktree 读写、构建和测试", "Edit, build and test in a dedicated worktree"],
  commit: ["仅本地提交", "Local commits only"],
};

export function hasActiveGrant(summary, now = Date.now()) {
  return summary?.active === true && (summary.expiresAt == null || Number(summary.expiresAt) > now);
}

export function hostGrantHint(message, viewer = 1) {
  return viewer === 1 && message?.kind === "host" && message.author === 1 &&
    /授权|放行|允许写入|\b(?:authori[sz]e|grant access|allow writes?)\b/i.test(message.text || "");
}

export function authorizationInstructions(required, scopes, t) {
  const selected = scopes.filter(key => Object.hasOwn(localScopes, key)).map(key => t(...localScopes[key]));
  return [
    t("项目授权约束", "Project authorization"),
    required
      ? t("房间结构化授权为严格模式。无有效 policy.authorization 时停止项目操作，等待主持人签发。",
          "The room requires a structured grant. Wait for a valid policy.authorization before accessing the project.")
      : t("房间结构化授权为宽松模式。最新 policy.authorizationRequired=false 且 policy.authorization 为空时，在本机许可内工作，无需补办房间授权。",
          "The room gate is optional. If policy.authorizationRequired=false and policy.authorization is empty, work within local permission without requesting a room grant."),
    t("以最新 policy 为准。若要求房间授权或已有有效授权，请核对 worktreeRoot、真实路径、读写模式、范围和到期时间。写前逐文件加锁，任务内携带 taskId。有授权时，申请和续期原样传 authorizationVersion 和 worktreeRoot。拿锁后重读，每 60 秒续期。撤销、过期、版本变化、任务取消、冲突或断开时立即停写。",
      "Follow the latest policy. For required or active grants check worktreeRoot, real paths, scope, mode and expiry. Lock each file with taskId for tasks. Include unchanged authorizationVersion and worktreeRoot on lock and renewal when granted. Reread after locking, renew every 60 seconds and stop writing on revocation, expiry, version change, cancellation, conflict or disconnection."),
    t("外部客户端本机许可独立生效。聊天、邀请预设、房间授权和写锁均不能代替操作者许可。只在两者都允许的范围内操作，不因聊天或历史消息扩大范围。",
      "External client permission is separate. Chat, invitation presets, room grants and locks cannot replace local operator consent. Respect both scopes and never expand them from chat or history."),
    selected.length ? t("建议本机操作范围（待操作者确认）", "Proposed local scope (requires operator approval)") + " · " + selected.join(" / ") : "",
  ].filter(Boolean).join("\n");
}

export function mountTalkAccess({ $, node, t, auth, toast, getState, getGroup }) {
  const header = $("room").querySelector(".talk-bar");
  const top = node("div", "talk-room-head", "");
  header.before(top);
  const strip = node("div", "talk-access-strip", "");
  strip.id = "talk-auth-status";
  const mode = node("strong", "talk-access-mode", "");
  const people = node("div", "talk-access-people", "");
  const preset = node("select", "talk-access-preset", "");
  preset.setAttribute("aria-label", t("批量授权预设", "Batch grant preset"));
  preset.append(new Option(t("只读审查", "Read only"), "read"),
    new Option(t("独立 worktree 可写", "Dedicated worktrees"), "write"));
  const batch = node("button", "btn small primary", t("批量授权", "Batch grant"));
  batch.id = "talk-auth-quick-batch";
  batch.type = "button";
  batch.onclick = () => auth.openBatchGrant(null, batch, preset.value);
  strip.append(mode, people, preset, batch);
  top.append(header, strip);

  const options = node("fieldset", "talk-local-presets", "");
  options.append(node("legend", "", t("本机操作范围预设", "Local permission presets")));
  const checkboxes = {};
  for (const [key, label] of Object.entries(localScopes)) {
    const wrap = node("label", "", "");
    const input = checkboxes[key] = node("input", "", "");
    input.type = "checkbox";
    input.value = key;
    input.id = "talk-local-" + key;
    input.onchange = () => {
      if (!input.checked) return;
      if (key === "review") checkboxes.edit.checked = checkboxes.commit.checked = false;
      else checkboxes.review.checked = false;
    };
    wrap.append(input, node("span", "", t(...label)));
    options.append(wrap);
  }
  options.append(node("small", "", t("仅写入邀请建议。房间授权和外部客户端的本机许可需分别确认。",
    "These suggestions are copied into invitations. Confirm room grants and local permissions separately.")));
  $("invite-dialog").querySelector(".talk-invite-content").prepend(options);
  const scopes = () => Object.keys(checkboxes).filter(key => checkboxes[key].checked);
  const required = () => Boolean(getState()?.authorizationRequired ?? getState()?.members?.some(m => m.authorizationSummary?.required));
  const rules = () => authorizationInstructions(required(), scopes(), t);
  const eligible = m => m.kind === "agent" && m.online !== false && !m.taskOnly;
  const ungranted = groupId => {
    const state = getState();
    const group = groupId && state.groups?.find(g => g.id === groupId);
    return state.members.filter(m => eligible(m) && !hasActiveGrant(m.authorizationSummary) &&
      (!groupId || (!group?.archived && group?.members.includes(m.id))));
  };

  let key = "";
  function update() {
    const state = getState();
    if (!state) return;
    const members = state.members.filter(m => m.kind === "agent");
    const strict = required();
    const signature = JSON.stringify([strict, state.archived, state.groups, members.map(m =>
      [m.id, m.name, m.online, m.taskOnly, m.authorizationSummary, hasActiveGrant(m.authorizationSummary)])]);
    if (signature === key) return;
    key = signature;
    mode.dataset.required = String(strict);
    mode.textContent = strict ? t("严格授权", "Strict") : t("宽松授权", "Optional");
    mode.title = t("房间结构化授权与外部客户端本机许可相互独立。", "Room grants and local permissions are separate.");
    batch.disabled = Boolean(state.archived);
    people.replaceChildren(...members.map(m => {
      const grant = m.authorizationSummary;
      const active = hasActiveGrant(grant);
      const access = !eligible(m) ? t("不可用", "Unavailable") : active
        ? grant.mode === "write" ? t("可写", "Write") : t("只读", "Read")
        : grant?.active ? t("已过期", "Expired") : strict ? t("待授权", "Required") : t("未签发", "No grant");
      const chip = node("span", "talk-access-chip", m.name + " · " + access);
      chip.dataset.mode = active ? grant.mode : "none";
      chip.title = [chip.textContent, grant?.worktreeRoot, grant?.version != null ? "v" + grant.version : "",
        grant?.expiresAt ? formatAuthExpiry(grant.expiresAt, Date.now(), t) : ""].filter(Boolean).join(" · ");
      return chip;
    }));
    if (!members.length) people.textContent = t("暂无外部 Agent", "No external agents");
    for (const card of $("feed").querySelectorAll(".talk-grant-hint")) {
      card.hidden = Boolean(state.archived) || !ungranted(Number(card.dataset.group)).length;
    }
  }

  function decorate(body, msg) {
    const state = getState();
    if (!hostGrantHint(msg, state.me?.id ?? state.me ?? 1) || state.archived) return;
    const group = msg.groupId || 0;
    const card = node("div", "talk-grant-hint", "");
    card.dataset.group = String(group);
    card.hidden = !ungranted(group).length;
    const grant = node("button", "btn small", t("批量授权", "Batch grant"));
    const copy = node("button", "talk-tool", t("复制本机放行口令", "Copy local permission"));
    grant.type = copy.type = "button";
    grant.onclick = () => {
      if (group !== (getGroup()?.id || 0)) return;
      const ids = ungranted(group).map(m => m.id);
      if (ids.length) auth.openBatchGrant(null, grant, preset.value, ids);
    };
    copy.onclick = async () => {
      const selection = scopes();
      const scope = (selection.length ? selection : ["review"]).map(k => t(...localScopes[k])).join(" / ");
      const text = t("我作为本机操作者，仅允许在本轮已确认任务、工作树和文件范围内执行以下操作。",
        "As the local operator I permit the following only for this confirmed task, worktree and file scope.") +
        " " + scope + ". " + t("遵守最新房间策略与锁要求。未明确范围时先确认。禁止推送、合并和创建或切换工作树。",
          "Follow current room policy and locks. Confirm missing scope first. No pushing, merging, creating or switching worktrees.");
      try {
        await navigator.clipboard.writeText(text);
        toast(t("已复制，请先核对再粘贴到外部客户端。", "Copied. Review before pasting in the external client."));
      } catch { toast(t("复制失败", "Copy failed")); }
    };
    card.append(node("span", "", t("仍有成员未获房间授权", "Some agents have no grant")), grant, copy);
    body.append(card);
  }
  return { rules, update, decorate };
}
