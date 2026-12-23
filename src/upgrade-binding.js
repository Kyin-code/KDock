/**
 * Shared slot-binding resolution and snapshot-frozen main-upgrade flow used by
 * both the Upgrade page (`src/main.js`) and Flash UDP (`src/flash-page.js`).
 */
export async function resolveUpgradeSlotBinding(invoke, slotId, { fallbackLabel = null } = {}) {
  const sid = Number(slotId);
  if (!Number.isSafeInteger(sid) || sid < 1 || typeof invoke !== "function") return null;
  let list;
  try {
    list = await invoke("main_slots_list");
  } catch (_) {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const row = list.find((item) => Number(item?.id) === sid);
  if (!row || !row.connected || row.reconnecting) return null;
  const connectionId = typeof row.connectionId === "string" ? row.connectionId.trim() : "";
  if (!connectionId) return null;
  const fallback = typeof fallbackLabel === "function" ? fallbackLabel(sid) : `#${sid}`;
  return {
    slotId: sid,
    connectionId,
    label: String(row.label || fallback || `#${sid}`),
  };
}

/**
 * Freezes firmware source, URL, local bytes, and display version label BEFORE
 * the first `await main_slots_list`, and uses that exact same snapshot for both
 * confirmation dialog and `start_upgrade` (re-verifying `connectionId` after confirm).
 */
export async function executeMainUpgrade({
  snapshot,
  targetSlotId,
  invoke,
  confirm,
  fallbackLabel = null,
  onState = () => {},
  onToast = () => {},
  en = (s) => s,
}) {
  const frozenSource = snapshot?.source === "local" ? "local" : "server";
  const frozenUrl = frozenSource === "server" ? String(snapshot?.url || "") : "";
  const frozenLocal = frozenSource === "local" && snapshot?.local
    ? { name: String(snapshot.local.name || ""), bytes: snapshot.local.bytes }
    : null;
  const frozenLabel = frozenLocal
    ? frozenLocal.name
    : String(snapshot?.fwLabel || frozenUrl);

  if (frozenSource === "local") {
    if (!frozenLocal) {
      onToast(en("先选一个 .fw 固件"));
      return { ok: false, reason: "no-firmware" };
    }
  } else if (!frozenUrl) {
    onToast(en("先点【读版本】选一个版本"));
    return { ok: false, reason: "no-version" };
  }

  const binding = await resolveUpgradeSlotBinding(invoke, targetSlotId, { fallbackLabel });
  if (!binding) {
    const msg = en("请先连接目标设备，或等待重连完成后再升级");
    onState(msg, "err");
    onToast(msg, true);
    return { ok: false, reason: "not-connected" };
  }

  const ok = await confirm(
    `${en("目标设备：")}#${binding.slotId} · ${binding.label}\n${en("固件：")}${frozenLabel}\n\n${en("确认向该设备发起固件升级？")}`,
    en("确认固件升级"),
    false,
    en("开始升级"),
  );
  if (!ok) return { ok: false, reason: "cancelled" };

  const latest = await resolveUpgradeSlotBinding(invoke, binding.slotId, { fallbackLabel });
  if (!latest || latest.connectionId !== binding.connectionId) {
    const msg = en("目标设备连接已变更，请重新核对后再升级");
    onState(msg, "err");
    onToast(msg, true);
    return { ok: false, reason: "connection-changed" };
  }

  try {
    await invoke("start_upgrade", {
      source: frozenSource,
      url: frozenUrl,
      name: frozenLocal ? frozenLocal.name : "",
      data: frozenLocal ? frozenLocal.bytes : [],
      slotId: binding.slotId,
      connectionId: binding.connectionId,
    });
    onState("准备升级 ...");
    return {
      ok: true,
      slotId: binding.slotId,
      connectionId: binding.connectionId,
      url: frozenUrl,
      fwLabel: frozenLabel,
    };
  } catch (e) {
    onState("启动失败: " + e, "err");
    return { ok: false, reason: "invoke-error", error: e };
  }
}
