// Match a whole host request, never a fragment from chat history. The caller
// must still confirm removal and revoke the selected member by ID.
function asksToLeave(before, after) {
  // Replace exactly one literal name with @. Names can contain spaces and
  // regex punctuation, and a second mention cannot match any of these forms.
  const phrase = before.replace(/[@＠]\s*$/u, "") + "@" + after;
  const zh = phrase.replace(/\s+/gu, "");
  const direct = zh.match(/^(?:请你?|麻烦你?)?让?@[,，:：]?(?:请|麻烦)?你?(.+)$/u);
  if (direct) {
    // "水退出了" is a status update. Only accept 了 in "你可以退出了".
    const action = direct[1].replace(/^可以(.+)了$/u, "$1");
    if (/^(?:现在|先|立即)?(?:(?:离开|退出)(?:(?:这个|当前|本)?(?:聊天室|讨论室|会议室|房间|群聊|讨论))?|下线|退群|退场)吧?$/u.test(action)) return true;
  }
  if (/^(?:请|麻烦)?(?:把|将)@(?:移出|踢出)(?:聊天室|讨论室|房间|群聊)$/u.test(zh)
    || /^(?:请|麻烦)?(?:移除|踢出)@$/u.test(zh)) return true;

  const en = phrase.replace(/\s+/gu, " ").replace(/^please /u, "");
  if (/^(?:remove|kick) @(?: from (?:the |this )?(?:chat|chatroom|chat room|room|discussion))?$/u.test(en)) return true;
  const request = en.replace(/ now$/u, "").replace(/ (?:the |this )?(?:chat|chatroom|chat room|room|discussion)$/u, "");
  return /^(?:(?:let|have) )?@(?: | ?[,，:：] ?)(?:please )?(?:leave|exit|disconnect|go offline)$/u.test(request)
    || /^(?:ask|tell) @ to (?:leave|exit)$/u.test(request);
}

export function departureTarget(text, members) {
  const line = text.trim().toLowerCase();
  if (!line || line.length > 160 || /[\r\n?？]/u.test(line)) return null;
  const request = line.replace(/[。.!！]+$/u, "").trimEnd();
  let target = null;
  for (const member of members) {
    const name = member.name.toLowerCase();
    if (!name) continue;
    for (let i = request.indexOf(name); i >= 0; i = request.indexOf(name, i + 1)) {
      if (!asksToLeave(request.slice(0, i), request.slice(i + name.length))) continue;
      if (target || !["agent", "model"].includes(member.kind)) return null;
      target = member;
    }
  }
  return target;
}
