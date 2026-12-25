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

function hex8(v) {
  return (v >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

export function formatUpgradeItemsLog(src, items, pushSys) {
  pushSys(`[升级] 读版本: ${src}`);
  if (!items.length) {
    pushSys("[升级]   没有可用固件");
    return;
  }
  pushSys(`[升级]   共 ${items.length} 个（新的在上）:`);
  items.forEach((it) => {
    let s = `[升级]     v${it.version}   ${it.name}`;
    if (it.size) s += `   ${it.size} B`;
    if (it.crc32 != null) s += `   crc32=${hex8(it.crc32)}`;
    if (it.payload_crc32 != null) s += `   payload=${hex8(it.payload_crc32)}`;
    if (it.board) s += `   board=${it.board}`;
    pushSys(s);
  });
}

export async function pickLocalFirmware({ dlgOpen, readFile, invoke, fillVersions, pushSys, upgState, isCurrent = () => true }) {
  try {
    const p = await dlgOpen({
      title: "选择固件包",
      multiple: false,
      directory: false,
      filters: [{ name: "固件包", extensions: ["fw"] }],
    });
    if (!p || !isCurrent()) return null;
    const path0 = typeof p === "string" ? p : p.path;
    const name = path0.replace(/^.*[\\/]/, "");
    const buf = await readFile(path0);
    if (!isCurrent()) return null;
    const bytes = Array.from(buf);
    const info = await invoke("fw_info_local", { name, data: bytes });
    if (!isCurrent()) return null;
    const local = { name, bytes, info };
    const items = fillVersions([{
      version: info.version,
      name,
      url: "",
      size: bytes.length,
      crc32: info.file_crc32,
      payload_crc32: info.payload_crc32,
      board: info.board,
    }]);
    formatUpgradeItemsLog(`本地文件 ${name}`, items, pushSys);
    upgState(`${name}   v${info.version}`, "ok");
    return local;
  } catch (err) {
    if (!isCurrent()) return null;
    fillVersions([]);
    upgState("这个文件不能用: " + err, "err");
    return undefined;
  }
}

export async function fetchUpgradeVersions({ source, local, url, invoke, fillVersions, pushSys, upgState, toast, isCurrent = () => true }) {
  if (!isCurrent()) return { ok: false, stale: true };
  if (source === "local") {
    if (!local) {
      toast("先选一个 .fw 文件");
      return { ok: false, reason: "no-local" };
    }
    const it = {
      version: local.info.version,
      name: local.name,
      url: "",
      size: local.bytes.length,
      crc32: local.info.file_crc32,
      payload_crc32: local.info.payload_crc32,
      board: local.info.board,
    };
    fillVersions([it]);
    formatUpgradeItemsLog(`本地文件 ${local.name}`, [it], pushSys);
    upgState(`${local.name}   v${local.info.version}`, "ok");
    return { ok: true, items: [it] };
  }
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl) {
    toast("先填服务器地址");
    return { ok: false, reason: "no-url" };
  }
  upgState("读取服务器 ...");
  try {
    const items = await invoke("server_fw_list", { url: cleanUrl });
    if (!isCurrent()) return { ok: false, stale: true };
    fillVersions(items);
    formatUpgradeItemsLog(cleanUrl, items, pushSys);
    upgState(`读到 ${items.length} 个版本`);
    return { ok: true, items };
  } catch (e) {
    if (!isCurrent()) return { ok: false, stale: true };
    fillVersions([]);
    upgState("读版本失败: " + e, "err");
    pushSys(`[升级] 读版本失败: ${e}`);
    return { ok: false, error: e };
  }
}
