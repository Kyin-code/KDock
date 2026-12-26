import { showNativeDialog } from "./dialog-focus.js";

/**
 * Stable deterministic sort for host authorization rows so polling never
 * reorders rows or causes horizontal/vertical layout jumps.
 */
export function sortTalkAuthorizations(rows) {
  return [...(Array.isArray(rows) ? rows : [])].sort((a, b) => {
    const aKind = a?.memberId != null ? 0 : 1;
    const bKind = b?.memberId != null ? 0 : 1;
    if (aKind !== bKind) return aKind - bKind;
    if (aKind === 0) return Number(a.memberId) - Number(b.memberId);
    const nameCmp = String(a?.name || "").localeCompare(String(b?.name || ""), "zh");
    if (nameCmp !== 0) return nameCmp;
    return String(a?.inviteId || "").localeCompare(String(b?.inviteId || ""));
  });
}

/**
 * Validates 1..128 repository-relative paths matching backend `authorization.rs`.
 * Trailing `/` represents a directory prefix; all others are exact relative paths.
 */
export function validateAuthorizationPaths(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length || lines.length > 128) {
    return { ok: false, paths: [], error: "paths" };
  }
  const normalized = [];
  for (const line of lines) {
    if (/[\u0000-\u001f\u007f]/.test(line)) return { ok: false, paths: [], error: "paths" };
    if (/[*?]/.test(line)) return { ok: false, paths: [], error: "paths" };
    const slash = line.replace(/\\/g, "/");
    if (slash.startsWith("/") || /^[A-Za-z]:/.test(slash) || slash.startsWith("//")) {
      return { ok: false, paths: [], error: "paths" };
    }
    const isDir = slash.endsWith("/");
    const core = isDir ? slash.slice(0, -1) : slash;
    if (!core) return { ok: false, paths: [], error: "paths" };
    const parts = core.split("/");
    if (parts.some((seg) => !seg || seg === "." || seg === "..")) {
      return { ok: false, paths: [], error: "paths" };
    }
    const finalPath = isDir ? `${parts.join("/")}/` : parts.join("/");
    if (!normalized.includes(finalPath)) normalized.push(finalPath);
  }
  return { ok: true, paths: normalized, error: null };
}

/**
 * Validates whether a worktree root is an absolute local or UNC path, including
 * Windows verbatim canonicalized paths (`\\?\D:\...`, `\\?\UNC\server\share\...`).
 */
export function isAbsoluteWorktreeRoot(raw) {
  const root = String(raw || "").trim();
  if (!root || /[\u0000-\u001f\u007f]/.test(root)) return false;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(root)) return true;
  if (/^\\\\\?\\UNC\\[^\\/]+[\\/][^\\/]+/i.test(root)) return true;
  if (/^(?:\\\\|\/\/)[^\\/?][^\\/]*[\\/][^\\/]+/.test(root)) return true;
  if (/^[A-Za-z]:[\\/]/.test(root)) return true;
  if (/^\/(?!\/)/.test(root)) return true;
  return false;
}

/**
 * Unifies path separators for submitting / round-tripping Windows verbatim,
 * Windows drive, UNC, and POSIX absolute worktree roots without breaking `\\?\`.
 */
export function normalizeWorktreeRootInput(raw) {
  const root = String(raw || "").trim();
  if (!root) return "";
  if (/^\\\\\?\\UNC\\/i.test(root)) {
    const rest = root.slice(8).replace(/\//g, "\\").replace(/\\+/g, "\\").replace(/\\+$/, "");
    return rest ? `\\\\?\\UNC\\${rest}` : root;
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(root)) {
    const drive = root.slice(4, 6);
    const rest = root.slice(6).replace(/\//g, "\\").replace(/\\+/g, "\\").replace(/\\+$/, "");
    return `\\\\?\\${drive}${rest || "\\"}`;
  }
  if (/^(?:\\\\|\/\/)[^\\/?]/.test(root)) {
    const rest = root.slice(2).replace(/\//g, "\\").replace(/\\+/g, "\\").replace(/\\+$/, "");
    return rest ? `\\\\${rest}` : root;
  }
  if (/^[A-Za-z]:[\\/]/.test(root)) {
    const drive = root.slice(0, 2);
    const rest = root.slice(2).replace(/\//g, "\\").replace(/\\+/g, "\\").replace(/\\+$/, "");
    return `${drive}${rest || "\\"}`;
  }
  if (/^\/(?!\/)/.test(root)) {
    const collapsed = root.replace(/\\+/g, "/").replace(/\/+/g, "/");
    return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : "/";
  }
  return root;
}

/**
 * Canonical comparison key for duplicate-writer root checks: strips Windows
 * verbatim prefixes (`\\?\`, `\\?\UNC\`) and unifies separators so
 * `\\?\D:\wt`, `D:\wt\`, and `D:/wt` collide identically.
 */
export function normalizeWorktreeRootKey(raw) {
  let slash = String(raw || "").trim().replace(/\\/g, "/");
  if (/^\/\/\?\/unc\//i.test(slash)) {
    slash = "//" + slash.slice(8);
  } else if (/^\/\/\?\/[A-Za-z]:\//.test(slash)) {
    slash = slash.slice(4);
  }
  if (slash.startsWith("//")) {
    const body = slash.slice(2).replace(/\/+/g, "/").replace(/\/+$/, "");
    return `//${body}`.toLowerCase();
  }
  if (/^[A-Za-z]:\//.test(slash)) {
    const drive = slash.slice(0, 2);
    const rest = slash.slice(2).replace(/\/+/g, "/").replace(/\/+$/, "");
    return `${drive}${rest || "/"}`.toLowerCase();
  }
  const collapsed = slash.replace(/\/+/g, "/");
  return (collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed).toLowerCase();
}

/**
 * Selects targets for batch authorization. When invoked from a specific member
 * context (`preselectMemberId != null`), NEVER widens back to all eligible rows
 * if the selected member is offline, departed, or otherwise ineligible.
 */
export function selectBatchAuthorizationTargets(rows, { preselectMemberId = null, checkedKeys = [] } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const eligible = list.filter((r) => r && !(r.memberId != null && (r.online === false || r.taskOnly)));
  const checkedSet = new Set(Array.isArray(checkedKeys) ? checkedKeys : []);
  if (preselectMemberId != null) {
    const target = eligible.find((r) => r.memberId != null && Number(r.memberId) === Number(preselectMemberId));
    if (!target) {
      return { ok: false, targets: [], error: "targetUnavailable" };
    }
    const picked = eligible.filter(
      (r) => (r.memberId != null && Number(r.memberId) === Number(preselectMemberId)) || checkedSet.has(rowKey(r)),
    );
    return picked.length
      ? { ok: true, targets: picked, error: null }
      : { ok: false, targets: [], error: "targetUnavailable" };
  }
  const picked = checkedSet.size
    ? eligible.filter((r) => checkedSet.has(rowKey(r)))
    : eligible;
  return picked.length
    ? { ok: true, targets: picked, error: null }
    : { ok: false, targets: [], error: "noEligible" };
}

/**
 * Builds and validates the exact `agent_talk` IPC payload for `grant` or `grantBatch`.
 */
export function buildAuthorizationGrantRequest({ mode, pathsText, ttlSeconds, targets, batch = false }) {
  if (mode !== "read" && mode !== "write") {
    return { ok: false, error: "authorizationMode" };
  }
  const ttl = Number(ttlSeconds);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 86400) {
    return { ok: false, error: "authorizationTtl" };
  }
  const parsed = validateAuthorizationPaths(pathsText);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const rows = Array.isArray(targets) ? targets : [];
  if (!rows.length || rows.length > 31) {
    return { ok: false, error: "authorizationTarget" };
  }
  const seenWriteRoots = new Set();
  const formatted = [];
  for (const row of rows) {
    const rawRoot = String(row?.worktreeRoot || "").trim();
    if (!isAbsoluteWorktreeRoot(rawRoot)) {
      return { ok: false, error: "worktreeRoot" };
    }
    const root = normalizeWorktreeRootInput(rawRoot);
    if (mode === "write") {
      if (row?.access === "review" || row?.taskOnly) {
        return { ok: false, error: "readOnly" };
      }
      const key = normalizeWorktreeRootKey(root);
      if (seenWriteRoots.has(key)) return { ok: false, error: "worktreeRoot" };
      seenWriteRoots.add(key);
    }
    if (row.memberId != null) {
      formatted.push({
        memberId: Number(row.memberId),
        name: String(row.name || ""),
        access: String(row.access || "focused"),
        version: Number(row.version ?? 0),
        worktreeRoot: root,
      });
    } else if (row.inviteId) {
      formatted.push({
        inviteId: String(row.inviteId),
        name: String(row.name || ""),
        version: Number(row.version ?? 0),
        worktreeRoot: root,
      });
    } else {
      return { ok: false, error: "authorizationTarget" };
    }
  }
  if (!batch && formatted.length === 1) {
    const only = formatted[0];
    const params = {
      version: only.version,
      worktreeRoot: only.worktreeRoot,
      paths: parsed.paths,
      mode,
      ttlSeconds: ttl,
    };
    if (only.memberId != null) params.memberId = only.memberId;
    else params.inviteId = only.inviteId;
    return { ok: true, op: "grant", params };
  }
  return {
    ok: true,
    op: "grantBatch",
    params: {
      mode,
      paths: parsed.paths,
      ttlSeconds: ttl,
      targets: formatted,
    },
  };
}

export function formatAuthRemaining(expiresAt, nowMs = Date.now(), t = (zh) => zh) {
  const diffSec = Math.floor((Number(expiresAt) - Number(nowMs)) / 1000);
  if (!Number.isFinite(diffSec) || diffSec <= 0) return t("已过期", "Expired");
  if (diffSec < 60) return "<1m";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function formatAuthClock(expiresAt, nowMs = Date.now()) {
  const exp = Number(expiresAt);
  if (!Number.isFinite(exp) || exp <= 0) return "";
  const d = new Date(exp);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date(Number(nowMs));
  if (
    !Number.isNaN(now.getTime())
    && d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate()
  ) {
    return hm;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

export function formatAuthExpiry(expiresAt, nowMs = Date.now(), t = (zh) => zh) {
  const clock = formatAuthClock(expiresAt, nowMs);
  const rem = formatAuthRemaining(expiresAt, nowMs, t);
  if (!clock) return rem;
  return `${t("至", "Until")} ${clock} (${rem})`;
}

/**
 * Returns all rows eligible for write authorization (excludes offline,
 * task-only CLI workers, and CR read-only reviewers; includes pending invites).
 */
export function selectAllWritableAuthorizationTargets(rows) {
  return (Array.isArray(rows) ? rows : []).filter(
    (r) => r && r.access !== "review" && !(r.memberId != null && (r.online === false || r.taskOnly)),
  );
}

/**
 * Pure descriptor for the reversible project authorization gate toggle.
 */
export function buildRequireAuthorizationToggle(currentRequired, t = (zh) => zh) {
  const required = Boolean(currentRequired);
  const nextEnabled = !required;
  return {
    required,
    nextEnabled,
    badgeText: required ? t("强制中", "Enforced") : t("已关闭", "Off"),
    buttonText: required ? t("关闭权限门禁", "Disable gate") : t("开启权限门禁", "Enable gate"),
    buttonTitle: required
      ? t("点击关闭权限门禁，解除强制校验（随时可再次开启）", "Disable host authorization gate (re-enable anytime)")
      : t("开启后写入与新成员须持有效宿主授权（随时可关闭）", "Require host authorization for writes (toggle off anytime)"),
    confirmTitle: nextEnabled
      ? t("开启房间权限门禁？", "Enable project authorization gate?")
      : t("关闭房间权限门禁？", "Disable project authorization gate?"),
    confirmBody: nextEnabled
      ? t(
        "开启后本房间将强制校验项目授权（含后续新加入成员），当前无有效写许可的活跃任务与文件写锁会立即撤销。\n\n此开关可随时关闭。",
        "Enforces host project authorization for current and future members in this room; active write tasks and file locks without a valid write grant are revoked immediately.\n\nYou can disable this gate anytime.",
      )
      : t(
        "关闭后本房间将不再强制校验项目授权，同时会清除成员与待兑现邀请的既有临时授权（再次开启需重新授权）；本机操作者权限仍适用。",
        "Disables mandatory project authorization checks and clears existing temporary grants for members and pending invites (re-enabling will require re-granting). Local operator permissions still apply.",
      ),
    confirmOk: nextEnabled ? t("确认开启", "Enable") : t("确认关闭", "Disable"),
    toastDone: nextEnabled
      ? t("已开启权限门禁，无写许可的活跃任务与写锁已撤销（可随时关闭）", "Authorization gate enabled; unauthorized write tasks and locks revoked (toggle off anytime)")
      : t("已关闭权限门禁并清除既有临时授权，本机操作者权限仍适用", "Authorization gate disabled and temporary grants cleared; local operator permissions still apply"),
  };
}

function rowKey(row) {
  return row?.memberId != null ? `m:${row.memberId}` : `i:${row?.inviteId || ""}`;
}

export function mountProjectAuthorization({ $, root, t, node, act, confirm, pickFolder, toast, getState, errorText }) {
  const section = $("auth-section");
  const list = $("auth-list");
  const empty = $("auth-empty");
  const reqBadge = $("auth-req-badge");
  const reqBtn = $("auth-require-btn");
  const grantAllWriteBtn = $("auth-grant-all-write");
  const batchBtn = $("auth-batch-btn");
  const notice = $("auth-notice");
  const dialog = $("auth-dialog");
  const inspectDialog = $("auth-inspect-dialog");
  if (!section || !list || !dialog) {
    return {
      update() {},
      openGrantForMember() {},
      openBatchGrant() {},
      openGrantForInvite() {},
      revokeRow() {},
      openInspect() {},
      findRowForMember: () => null,
    };
  }

  let signature = "";
  let saving = false;
  let pendingTimer = null;
  let countdownTimer = null;
  let activeTargets = [];
  let activeBatch = false;

  const currentRows = () => sortTalkAuthorizations(getState()?.authorizations || []);
  const findRowForMember = (memberId) => currentRows().find((r) => Number(r.memberId) === Number(memberId)) || null;
  const findRowForInvite = (inviteId) => currentRows().find((r) => r.inviteId === inviteId) || null;
  const checkedKeys = () => Array.from(list.querySelectorAll('input[type="checkbox"]:checked'), (el) => el.value);

  function refreshExpiries() {
    if (!list.isConnected) {
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
      return;
    }
    const nodes = list.querySelectorAll(".talk-auth-expiry[data-expires-at]");
    if (!nodes.length) {
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
      return;
    }
    const now = Date.now();
    for (const el of nodes) {
      const exp = Number(el.dataset.expiresAt || 0);
      const nextText = formatAuthExpiry(exp, now, t);
      if (el.textContent !== nextText) el.textContent = nextText;
    }
    if (!countdownTimer) {
      countdownTimer = setInterval(refreshExpiries, 15_000);
    }
  }

  function syncBatchButton() {
    if (batchBtn) {
      const count = checkedKeys().length;
      batchBtn.textContent = count ? `${t("批量授权", "Batch grant")} · ${count}` : t("批量授权", "Batch grant");
      batchBtn.disabled = saving || count === 0;
    }
    if (grantAllWriteBtn) {
      const writableCount = selectAllWritableAuthorizationTargets(currentRows()).length;
      grantAllWriteBtn.disabled = saving || writableCount === 0;
    }
  }

  function renderImmediate() {
    const state = getState();
    if (!state) return;
    const rows = currentRows();
    const required = Boolean(state.authorizationRequired);
    const toggle = buildRequireAuthorizationToggle(required, t);
    if (reqBadge) {
      reqBadge.textContent = toggle.badgeText;
      reqBadge.dataset.required = String(required);
    }
    if (reqBtn) {
      reqBtn.disabled = saving;
      reqBtn.setAttribute("aria-pressed", String(required));
      reqBtn.textContent = toggle.buttonText;
      reqBtn.title = toggle.buttonTitle;
    }
    const nextSig = JSON.stringify([
      required,
      rows.map((r) => [
        r.memberId ?? null,
        r.inviteId ?? null,
        r.name,
        r.online ?? true,
        r.access || "",
        !!r.taskOnly,
        r.version,
        !!r.required,
        r.authorization?.mode || "",
        r.authorization?.worktreeRoot || "",
        r.authorization?.paths || [],
        r.authorization?.expiresAt || 0,
      ]),
    ]);
    if (nextSig === signature) {
      refreshExpiries();
      syncBatchButton();
      return;
    }
    signature = nextSig;
    const selected = new Set(checkedKeys());
    if (empty) empty.hidden = rows.length > 0;
    list.hidden = rows.length === 0;
    const now = Date.now();
    list.replaceChildren(...rows.map((row) => {
      const key = rowKey(row);
      const isInvite = row.memberId == null;
      const grant = row.authorization || null;
      const offline = !isInvite && row.online === false;
      const lockedOut = offline || !!row.taskOnly;
      const item = node("div", "talk-auth-row", "");
      item.dataset.key = key;
      if (grant) item.dataset.mode = grant.mode;
      const head = node("div", "talk-auth-row-head", "");
      const label = node("label", "talk-auth-pick", "");
      const chk = node("input", "", "");
      chk.type = "checkbox";
      chk.value = key;
      chk.checked = !lockedOut && selected.has(key);
      chk.disabled = lockedOut;
      chk.onchange = syncBatchButton;
      const nameEl = node("span", "talk-auth-name", row.name);
      nameEl.title = row.name;
      label.append(chk, nameEl);

      const badgeText = grant
        ? (grant.mode === "write" ? t("可写", "Write") : t("只读", "Read"))
        : (row.required ? t("待授权", "Needed") : t("未授权", "None"));
      const badge = node("span", "talk-auth-badge", badgeText);
      badge.dataset.kind = grant ? grant.mode : (row.required ? "required" : "none");

      const ver = node("span", "talk-auth-ver", `v${row.version ?? 0}`);
      head.append(label, badge, ver);

      const meta = node("small", "talk-auth-meta", "");
      if (grant) {
        const prefix = `${grant.worktreeRoot} · ${grant.paths?.length || 0} ${t("项路径", "paths")} · `;
        const expEl = node("span", "talk-auth-expiry", formatAuthExpiry(grant.expiresAt, now, t));
        expEl.dataset.expiresAt = String(grant.expiresAt || 0);
        meta.append(document.createTextNode(prefix), expEl);
        meta.title = [grant.worktreeRoot, formatAuthExpiry(grant.expiresAt, now, t), ...(grant.paths || [])].join("\n");
      } else {
        const detailText = isInvite
          ? t("待加入具名邀请（可预授权）", "Pending named invite (pre-grantable)")
          : offline
            ? t("成员离线，上线后可授权", "Offline — grant when online")
            : row.taskOnly
              ? t("常驻 CLI（只读任务模式）", "CLI worker (read-only task mode)")
              : row.access === "review"
                ? t("CR 只读审查（仅可授读权限）", "CR reviewer (read-only grants)")
                : t("尚未签发项目授权", "No host grant issued");
        meta.textContent = detailText;
        meta.title = detailText;
      }

      const actions = node("div", "talk-auth-row-actions", "");
      const grantBtn = node("button", "talk-tool", grant ? t("续授", "Renew") : t("授权", "Grant"));
      grantBtn.type = "button";
      grantBtn.disabled = saving || lockedOut;
      grantBtn.onclick = () => openGrantDialog([row], false, grantBtn);
      actions.append(grantBtn);
      if (grant || row.required) {
        const revBtn = node("button", "talk-tool talk-auth-revoke", t("撤销", "Revoke"));
        revBtn.type = "button";
        revBtn.disabled = saving || !grant;
        revBtn.onclick = () => revokeRow(row);
        actions.append(revBtn);
      }

      item.append(head, meta, actions);
      return item;
    }));
    refreshExpiries();
    syncBatchButton();
  }

  // Stabilize rapid transient poll flips (180ms) while applying first render immediately.
  function update(immediate = false) {
    if (immediate || !signature) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
      renderImmediate();
      return;
    }
    if (pendingTimer) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      renderImmediate();
    }, 180);
  }

  async function revokeRow(row) {
    if (!row || saving) return false;
    const ok = await confirm(
      t(
        `立即撤销「${row.name}」的项目授权，停止其进行中的写任务并释放临时写锁（v${row.version ?? 0}）。`,
        `Revoke project authorization for ${row.name} immediately, cancel active write tasks and release write locks (v${row.version ?? 0}).`,
      ),
      t("撤销项目授权？", "Revoke authorization?"),
      true,
      t("确认撤销", "Revoke"),
    );
    if (!ok) return false;
    saving = true;
    syncBatchButton();
    try {
      const params = row.memberId != null
        ? { memberId: row.memberId, version: row.version }
        : { inviteId: row.inviteId, version: row.version };
      const done = await act("revoke", params);
      if (done) {
        toast(t(`已撤销「${row.name}」的项目授权`, `Authorization revoked for ${row.name}`));
        if (notice) notice.textContent = "";
      } else {
        await act("read");
      }
      return done;
    } finally {
      saving = false;
      update(true);
    }
  }

  if (reqBtn) {
    reqBtn.onclick = async () => {
      if (reqBtn.disabled || saving) return;
      const toggle = buildRequireAuthorizationToggle(getState()?.authorizationRequired, t);
      const ok = await confirm(toggle.confirmBody, toggle.confirmTitle, toggle.nextEnabled, toggle.confirmOk);
      if (!ok) return;
      saving = true;
      syncBatchButton();
      try {
        const done = await act("requireAuthorization", { enabled: toggle.nextEnabled });
        if (done) toast(toggle.toastDone);
      } finally {
        saving = false;
        update(true);
      }
    };
  }

  if (grantAllWriteBtn) {
    grantAllWriteBtn.onclick = () => {
      const targets = selectAllWritableAuthorizationTargets(currentRows());
      if (!targets.length) {
        toast(t("没有可授写的在线成员或待加入具名邀请。", "No eligible writable agents or pending named invites."));
        return;
      }
      openGrantDialog(targets, true, grantAllWriteBtn, { defaultMode: "write" });
    };
  }

  function renderDialogTargets(targets) {
    const box = $("auth-dlg-targets");
    if (!box) return;
    const defaultRoot = getState()?.project || "";
    box.replaceChildren(...targets.map((row, idx) => {
      const wrap = node("div", "talk-auth-target-item", "");
      const title = node("div", "talk-auth-target-name", `${row.name} · v${row.version ?? 0}${row.memberId == null ? t(" · 待加入邀请", " · Pending invite") : row.access === "review" ? t(" · CR 只读", " · CR read-only") : ""}`);
      const rootRow = node("div", "talk-naming", "");
      const input = node("input", "talk-auth-root-input", "");
      input.type = "text";
      input.required = true;
      input.dataset.index = String(idx);
      const rawInitialRoot = row.authorization?.worktreeRoot || defaultRoot;
      input.value = normalizeWorktreeRootInput(rawInitialRoot) || rawInitialRoot;
      input.placeholder = t("本机绝对路径（写授权需独立工作树）", "Absolute local worktree path (distinct per writer)");
      input.setAttribute("aria-label", `${row.name} ${t("工作树目录", "worktree root")}`);
      const browse = node("button", "btn small", t("选择", "Browse"));
      browse.type = "button";
      browse.onclick = async () => {
        try {
          const picked = await pickFolder({ directory: true, multiple: false, title: `${t("选择工作树目录", "Select worktree root")} · ${row.name}` });
          if (typeof picked === "string" && picked) input.value = normalizeWorktreeRootInput(picked) || picked;
        } catch (_) {}
      };
      rootRow.append(input, browse);
      wrap.append(title, rootRow);
      return wrap;
    }));
  }

  function openGrantDialog(targets, batch = false, opener = null, { defaultMode = null } = {}) {
    const valid = targets.filter((r) => r && !(r.memberId != null && (r.online === false || r.taskOnly)));
    if (!valid.length) {
      toast(t("没有可授权的在线成员或待加入具名邀请。", "No eligible online member or pending named invite."));
      return;
    }
    activeTargets = valid;
    activeBatch = batch || valid.length > 1;
    const titleEl = $("auth-dlg-title");
    if (titleEl) {
      titleEl.textContent = activeBatch
        ? `${t("批量签发项目授权", "Batch project authorization")} · ${valid.length}`
        : `${t("签发项目授权", "Project authorization")} · ${valid[0].name}`;
    }
    const modeSel = $("auth-dlg-mode");
    const hasReviewOnly = valid.some((r) => r.access === "review");
    if (modeSel) {
      const writeOpt = modeSel.querySelector('option[value="write"]');
      if (writeOpt) writeOpt.disabled = hasReviewOnly;
      const initialMode = !hasReviewOnly && (defaultMode === "write" || (!defaultMode && valid.length === 1 && valid[0].authorization?.mode === "write"))
        ? "write"
        : "read";
      modeSel.value = initialMode;
    }
    const pathsInput = $("auth-dlg-paths");
    if (pathsInput) {
      pathsInput.value = valid.length === 1 && valid[0].authorization?.paths?.length
        ? valid[0].authorization.paths.join("\n")
        : "src/";
    }
    const ttlInput = $("auth-dlg-ttl");
    if (ttlInput) ttlInput.value = ttlPreset?.value || "1800";
    const errEl = $("auth-dlg-error");
    if (errEl) errEl.textContent = "";
    renderDialogTargets(valid);
    showNativeDialog(dialog, { opener, initialFocus: dialog.querySelector(".talk-auth-root-input") || modeSel });
  }

  if (batchBtn) {
    batchBtn.onclick = () => {
      const keys = new Set(checkedKeys());
      const rows = currentRows().filter((r) => keys.has(rowKey(r)));
      openGrantDialog(rows, true, batchBtn);
    };
  }

  const cancelBtn = $("auth-dlg-cancel");
  if (cancelBtn) cancelBtn.onclick = () => dialog.close();

  const ttlPreset = $("auth-dlg-ttl-preset");
  if (ttlPreset) {
    ttlPreset.onchange = () => {
      if (ttlPreset.value && $("auth-dlg-ttl")) $("auth-dlg-ttl").value = ttlPreset.value;
    };
    const seconds = $("auth-dlg-ttl");
    if (seconds) seconds.oninput = () => {
      ttlPreset.value = Array.from(ttlPreset.options).some(o => o.value === seconds.value) ? seconds.value : "";
    };
  }

  const form = dialog.querySelector("form");
  if (form) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const errEl = $("auth-dlg-error");
      const mode = $("auth-dlg-mode")?.value || "read";
      const ttlSeconds = Number($("auth-dlg-ttl")?.value || 0);
      const pathsText = $("auth-dlg-paths")?.value || "";
      const rootInputs = Array.from(dialog.querySelectorAll(".talk-auth-root-input"));
      const targets = activeTargets.map((row, idx) => ({
        ...row,
        worktreeRoot: rootInputs[idx]?.value?.trim() || "",
      }));
      const built = buildAuthorizationGrantRequest({
        mode,
        pathsText,
        ttlSeconds,
        targets,
        batch: activeBatch,
      });
      if (!built.ok) {
        if (errEl) errEl.textContent = errorText(built.error);
        return;
      }
      const saveBtn = $("auth-dlg-save");
      if (saveBtn) saveBtn.disabled = true;
      saving = true;
      if (errEl) errEl.textContent = "";
      try {
        const done = await act(built.op, built.params);
        if (done) {
          dialog.close();
          for (const chk of list.querySelectorAll('input[type="checkbox"]:checked')) chk.checked = false;
          toast(
            activeBatch
              ? t(`已为 ${targets.length} 项签发项目授权`, `Issued project authorization for ${targets.length} targets`)
              : t(`已为「${targets[0].name}」签发项目授权`, `Issued project authorization for ${targets[0].name}`),
          );
        } else {
          if (errEl) errEl.textContent = t("授权未生效（目标或版本可能已变更，请刷新后重试）。", "Grant failed (target or version may have changed).");
          await act("read");
        }
      } finally {
        saving = false;
        if (saveBtn) saveBtn.disabled = false;
        update(true);
      }
    };
  }

  function openInspect(member, opener = null) {
    if (!inspectDialog || !member) return;
    const state = getState();
    const row = member.kind === "agent" ? findRowForMember(member.id) : null;
    const grant = row?.authorization || null;
    const titleEl = $("auth-inspect-title");
    const bodyEl = $("auth-inspect-body");
    if (titleEl) titleEl.textContent = `${member.name} · ${t("角色与授权", "Role & Authorization")}`;
    if (bodyEl) {
      const scopeLabel = state?.reporter === member.id
        ? t("项目汇报人 · 主群全部消息", "Project reporter · All main messages")
        : member.access === "review"
          ? t("CR · 只读审查（主群全部消息）", "CR · Read-only review")
          : member.access === "open"
            ? t("开放讨论（主群全部消息）", "Open discussion")
            : t("按需接收", "On demand");
      const lines = [
        `${t("身份类型", "Type")}: ${member.kind}`,
        `${t("消息范围", "Message scope")}: ${scopeLabel}`,
        member.note ? `${t("分工备注", "Assignment")}: ${member.note}` : "",
        member.role ? `${t("角色说明", "Perspective")}: ${member.role}` : "",
        row
          ? `${t("项目授权", "Project grant")}: ${grant
              ? `${grant.mode === "write" ? t("可写", "Write") : t("只读", "Read")} (v${row.version}, ${formatAuthExpiry(grant.expiresAt, Date.now(), t)})\n${t("工作树", "Worktree")}: ${grant.worktreeRoot}\n${t("路径", "Paths")}: ${(grant.paths || []).join(", ")}`
              : (row.required ? t("受限 · 尚未签发有效授权", "Required · No active grant") : t("未单独签发授权", "No grant issued"))}`
          : "",
      ].filter(Boolean);
      bodyEl.textContent = lines.join("\n");
    }
    const closeBtn = $("auth-inspect-close");
    if (closeBtn) closeBtn.onclick = () => inspectDialog.close();
    showNativeDialog(inspectDialog, { opener, initialFocus: closeBtn });
  }

  return {
    update,
    findRowForMember,
    findRowForInvite,
    openGrantForMember(member, opener = null) {
      const row = findRowForMember(member?.id);
      if (row) openGrantDialog([row], false, opener);
      else toast(t("仅外部 Agent 支持项目授权。", "Only external agents support project authorization."));
    },
    openGrantForInvite(inviteId, opener = null) {
      const row = findRowForInvite(inviteId);
      if (row) openGrantDialog([row], false, opener);
      else toast(t("未找到待加入具名邀请，请先刷新。", "Pending named invite not found."));
    },
    openBatchGrant(preselectMemberId = null, opener = null, defaultMode = null, memberIds = null) {
      let rows = currentRows();
      if (memberIds) rows = rows.filter(row => memberIds.includes(row.memberId));
      if (defaultMode === "write") rows = selectAllWritableAuthorizationTargets(rows);
      const res = selectBatchAuthorizationTargets(rows, {
        preselectMemberId,
        checkedKeys: memberIds ? [] : checkedKeys(),
      });
      if (!res.ok) {
        toast(
          res.error === "targetUnavailable"
            ? t("所选成员已离线或离开，请重新选择可授权目标。", "Selected member is offline or has left. Please reselect eligible targets.")
            : t("没有可授权的在线成员或待加入具名邀请。", "No eligible online member or pending named invite."),
        );
        return false;
      }
      openGrantDialog(res.targets, true, opener, { defaultMode });
      return true;
    },
    revokeRow,
    openInspect,
  };
}
