export const SSH_PROFILES_KEY = "kdock_ssh_profiles_v1";
const MAX_SSH_PROFILES = 12;

export function sshProfileId(profile) {
  const user = String(profile?.user || "").trim();
  const host = String(profile?.host || "").trim().toLowerCase();
  const port = Number(profile?.port) || 22;
  return `ssh:${user}@${host}:${port}`;
}

export function sshProfileLabel(profile) {
  const target = `${profile?.host || ""}:${Number(profile?.port) || 22}`;
  return profile?.user ? `${profile.user}@${target}` : target;
}

export function normalizeSshProfiles(profiles) {
  const seen = new Set();
  return (Array.isArray(profiles) ? profiles : [])
    .map((profile) => {
      const host = String(profile?.host || "").trim();
      if (!host) return null;
      const value = {
        id: "",
        host,
        port: Math.max(1, Math.min(65535, Number(profile.port) || 22)),
        user: String(profile.user || "").trim(),
        extra: String(profile.extra || "").trim(),
    authMode: ["password", "key"].includes(profile.authMode) ? profile.authMode : "",
    keyPath: profile.authMode === "key" ? String(profile.keyPath || "") : "",
        auth: profile.auth === "password" ? "password" : "key",
        rememberPassword: profile.rememberPassword === true,
        lastConnectedAt: Math.max(0, Number(profile.lastConnectedAt) || 0),
      };
      value.id = sshProfileId(value);
      return value;
    })
    .filter(Boolean)
    .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
    .filter((profile) => {
      if (seen.has(profile.id)) return false;
      seen.add(profile.id);
      return true;
    })
    .slice(0, MAX_SSH_PROFILES);
}

export function upsertSshProfile(profiles, profile) {
  return normalizeSshProfiles([
    profile,
    ...normalizeSshProfiles(profiles).filter((item) => item.id !== profile.id),
  ]);
}

const SSH_ERROR_RE = /access denied|permission denied|authentication failed|fatal error|unable to open connection|connection refused|connection timed out|connection closed by|connection reset by peer|no route to host|could not resolve hostname|host key verification failed|too many authentication failures|disconnected:\s*no supported authentication|received disconnect from|kex_exchange_identification|server refused our key|remote side unexpectedly closed network connection|network error:|ssh:\s*connect to host|no matching (?:host key|key exchange|cipher)|name or service not known|temporary failure in name resolution|wrong password|login incorrect/i;
const SSH_PROMPT_RE = /(?:^|[\r\n])\s*(?:[^:\r\n]*password|enter passphrase[^:\r\n]*|store key in cache[^:\r\n?]*|update cached key[^:\r\n?]*|continue connecting \(yes\/no[^?\r\n]*|are you sure you want to continue connecting[^?\r\n]*|verification code[^:\r\n]*|one-time password[^:\r\n]*)(?:\s*[:?]|\?\s*\([^)\r\n]{1,32}\)\s*:?)\s*$/i;
const SSH_OSC_TITLE_RE = /\u001b\][02];[^\u0007\u001b]*[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+[: ]/;
const SSH_POST_AUTH_LINE_RE = /(?:^|[\r\n])\s*(?:Last login:\s+\S|BusyBox v\d+[\w.-]*\s+.*built-in shell)/i;
const SSH_SHELL_PROMPT_LINE_RE = /^(?:(?:\[)?[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+(?::[^\r\n]{0,160}|\s+[^\r\n]{0,120})?(?:\])?\s*[#$%>]|(?:PS\s+)?[A-Za-z]:\\[^\r\n>]{0,200}>|(?:-?(?:ba|da|a|z|k|c|tc|fi)?sh)(?:-[0-9.]+)?\s*[#$%>]|(?:~|\/[A-Za-z0-9_./-]*)\s*[#$])$/;

function stripAnsiForSsh(text) {
  return String(text || "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/**
 * Classifies SSH transport output strictly:
 * - `"error"`: authentication, host-key, or network failure (cancels pending login immediately).
 * - `"prompt"`: pre-auth interactive password/passphrase/hostkey/OTP prompt (never commits).
 * - `"ready"`: genuine post-auth shell readiness receipt (shell prompt, `Last login:`, OSC `user@host` title, BusyBox shell).
 * - `"neutral"`: empty, pre-auth notice (`Using username ...`, `Warning: Permanently added ...`), or unrecognized output (never commits).
 */
export function classifySshOutput(text) {
  const source = String(text || "");
  const hasOscTitle = SSH_OSC_TITLE_RE.test(source);
  const clean = stripAnsiForSsh(source);
  const trimmed = clean.trim();
  if (!trimmed) return hasOscTitle ? "ready" : "neutral";
  if (SSH_ERROR_RE.test(clean)) return "error";
  const lines = clean
    .split(/\r\n|\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || "";
  if (SSH_PROMPT_RE.test(lastLine)) return "prompt";
  if (hasOscTitle || SSH_POST_AUTH_LINE_RE.test(clean) || SSH_SHELL_PROMPT_LINE_RE.test(lastLine)) {
    return "ready";
  }
  if (SSH_PROMPT_RE.test(clean)) return "prompt";
  return "neutral";
}

/**
 * Pure pending-login verifier for SSH connections (#8):
 * - NEVER commits on password prompts, unrecognized output, or silent-alive timers.
 * - Keeps the pending entry registered during `await verifyConnected(...)` so an
 *   auth error, disconnect, or slot replacement arriving mid-verification cancels cleanly.
 * - Fails closed when `verifyConnected` returns falsy or throws.
 */
export function createSshLoginGuard({
  verifyConnected = () => true,
  onCommit = () => {},
  onCancel = () => {},
} = {}) {
  const pending = new Map();

  function clearEntry(slotId, reason) {
    const cur = pending.get(slotId);
    if (!cur) return false;
    cur.cancelled = true;
    pending.delete(slotId);
    if (reason) onCancel(cur, reason);
    return true;
  }

  async function finalize(entry) {
    if (entry.cancelled || entry.verifying || pending.get(entry.slotId) !== entry) return false;
    entry.verifying = true;
    let alive = false;
    try {
      alive = Boolean(await Promise.resolve(verifyConnected(entry.slotId, entry.epoch)));
    } catch (_) {
      alive = false;
    } finally {
      entry.verifying = false;
    }
    if (entry.cancelled || pending.get(entry.slotId) !== entry) return false;
    if (!alive) {
      clearEntry(entry.slotId, "disconnected");
      return false;
    }
    pending.delete(entry.slotId);
    entry.committed = true;
    await onCommit(entry);
    return true;
  }

  return {
    begin({ slotId, epoch, profile, remember = false }) {
      const sid = Number(slotId) || 1;
      clearEntry(sid, "replaced");
      const entry = {
        slotId: sid,
        epoch: Number(epoch) || 0,
        profile: { ...profile },
        remember: Boolean(remember),
        tail: "",
        verifying: false,
        cancelled: false,
        committed: false,
      };
      pending.set(sid, entry);
      return entry;
    },
    onOutput(slotId, epoch, text) {
      const sid = Number(slotId) || 1;
      const entry = pending.get(sid);
      if (!entry || entry.cancelled || entry.epoch !== Number(epoch)) return "ignored";
      const chunk = String(text || "");
      entry.tail = (entry.tail + chunk).slice(-512);
      const chunkKind = classifySshOutput(chunk);
      const tailKind = classifySshOutput(entry.tail);
      if (chunkKind === "error" || tailKind === "error") {
        clearEntry(sid, "auth_error");
        return "cancelled";
      }
      if (chunkKind === "prompt") return "prompt";
      if (chunkKind === "ready" || tailKind === "ready") {
        void finalize(entry);
        return "verifying";
      }
      return tailKind === "prompt" ? "prompt" : "neutral";
    },
    onAuthReady(slotId, epoch) {
      const sid = Number(slotId) || 1;
      const entry = pending.get(sid);
      if (!entry || entry.cancelled || entry.epoch !== Number(epoch)) return false;
      void finalize(entry);
      return true;
    },
    onDisconnect(slotId, reason = "closed") {
      return clearEntry(Number(slotId) || 1, reason);
    },
    onSlotReplaced(slotId, nextEpoch) {
      const sid = Number(slotId) || 1;
      const entry = pending.get(sid);
      if (entry && entry.epoch !== Number(nextEpoch)) {
        return clearEntry(sid, "replaced");
      }
      return false;
    },
    hasPending(slotId) {
      return pending.has(Number(slotId) || 1);
    },
  };
}

export function createSshHistoryController({
  doOpen,
  toast,
  translate,
  isSlotConnected = () => true,
  onConfirmed = null,
}) {
  const storage = localStorage;
  const sessionPasswords = new Map();
  let profiles = loadProfiles();
  let connecting = false;

  function loadProfiles() {
    try {
      return normalizeSshProfiles(JSON.parse(storage.getItem(SSH_PROFILES_KEY) || "[]"));
    } catch (_) {
      return [];
    }
  }

  function saveProfiles() {
    try {
      storage.setItem(SSH_PROFILES_KEY, JSON.stringify(profiles));
    } catch (_) {
      // Ignore storage quota or private-mode errors.
    }
  }

  async function invokeCommand(command, args) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke(command, args);
  }

  function render() {
    const list = document.getElementById("ssh-recent-list");
    const empty = document.getElementById("ssh-recent-empty");
    const count = document.getElementById("ssh-recent-count");
    if (!list || !empty) return;
    list.textContent = "";
    if (count) count.textContent = profiles.length ? String(profiles.length) : "";
    empty.hidden = profiles.length > 0;
    for (const profile of profiles) {
      const row = document.createElement("div");
      row.className = "ssh-recent-row";
      const connect = document.createElement("button");
      connect.type = "button";
      connect.className = "ssh-recent-connect";
      connect.title = translate("直接重新连接");
      const main = document.createElement("span");
      main.className = "ssh-recent-main";
      main.textContent = sshProfileLabel(profile);
      const meta = document.createElement("span");
      meta.className = "ssh-recent-meta";
      const auth = profile.auth === "password"
        ? (profile.rememberPassword ? translate("密码 · 已记住") : translate("密码"))
        : translate("密钥");
      const last = profile.lastConnectedAt
        ? new Date(profile.lastConnectedAt).toLocaleString()
        : "";
      meta.textContent = [auth, last].filter(Boolean).join(" · ");
      connect.append(main, meta);
      connect.onclick = () => connectProfile(profile);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "ssh-recent-remove";
      remove.title = translate("删除这个连接记录及其保存的密码");
      remove.textContent = "×";
      remove.onclick = () => removeProfile(profile);
      row.append(connect, remove);
      list.appendChild(row);
    }
  }

  function applyProfile(profile) {
    const set = (id, value) => {
      const el = document.getElementById(id);
      if (el) el.value = value;
    };
    set("ssh-host", profile.host);
    set("ssh-port", String(profile.port || 22));
    set("ssh-user", profile.user || "");
    set("ssh-extra", profile.extra || "");
    set("ssh-pass", "");
    set("ssh-auth", profile.authMode || "");
    set("ssh-key", profile.keyPath || "");
    document.getElementById("ssh-auth")?.onchange?.();
    const remember = document.getElementById("ssh-remember");
    if (remember) remember.checked = profile.rememberPassword;
  }

  async function connectProfile(profile) {
    if (connecting) return false;
    connecting = true;
    try {
      applyProfile(profile);
      let password = "";
      if (profile.auth === "password") {
        password = sessionPasswords.get(profile.id) || "";
        if (!password && profile.rememberPassword) {
          try {
            password = await invokeCommand("ssh_secret_get", { id: profile.id }) || "";
          } catch (error) {
            toast(String(error));
            password = "";
          }
        }
        if (!password) {
          const pass = document.getElementById("ssh-pass");
          if (pass) {
            pass.value = "";
            pass.focus();
          }
          toast(translate("请输入密码后连接"));
          return false;
        }
        const pass = document.getElementById("ssh-pass");
        if (pass) pass.value = password;
      }
      const opened = await doOpen();
      if (opened === false && profile.auth === "password") {
        const pass = document.getElementById("ssh-pass");
        if (pass) pass.value = "";
        return false;
      }
      return true;
    } finally {
      connecting = false;
    }
  }

  async function record(profile, opts = {}) {
    const id = sshProfileId(profile);
    const remember = typeof opts.remember === "boolean"
      ? opts.remember
      : (document.getElementById("ssh-remember")?.checked || false);
    const password = String(profile.password || "");
    const entry = {
      id,
      host: profile.host,
      port: profile.port,
      user: profile.user,
      extra: profile.extra,
      authMode: profile.authMode || "",
      keyPath: profile.authMode === "key" ? profile.keyPath : "",
      auth: password ? "password" : "key",
      rememberPassword: false,
      lastConnectedAt: Date.now(),
    };
    if (password) {
      sessionPasswords.set(id, password);
      if (remember) {
        try {
          await invokeCommand("ssh_secret_set", { id, password });
          entry.rememberPassword = true;
        } catch (error) {
          toast(String(error));
        }
      } else {
        sessionPasswords.set(id, password);
        await invokeCommand("ssh_secret_delete", { id }).catch(() => {});
      }
    } else {
      sessionPasswords.delete(id);
      await invokeCommand("ssh_secret_delete", { id }).catch(() => {});
    }
    profiles = upsertSshProfile(profiles, entry);
    saveProfiles();
    render();
    onConfirmed?.(entry, { slotId: opts.slotId ?? null, epoch: opts.epoch ?? null });
  }

  const loginGuard = createSshLoginGuard({
    verifyConnected: isSlotConnected,
    onCommit: (entry) => record(entry.profile, {
      remember: entry.remember,
      slotId: entry.slotId,
      epoch: entry.epoch,
    }),
    onCancel: (entry, reason) => {
      if (reason === "auth_error") {
        sessionPasswords.delete(sshProfileId(entry.profile));
      }
    },
  });

  async function removeProfile(profile) {
    if (profile.rememberPassword) {
      await invokeCommand("ssh_secret_delete", { id: profile.id }).catch(() => {});
    }
    sessionPasswords.delete(profile.id);
    profiles = profiles.filter((item) => item.id !== profile.id);
    saveProfiles();
    render();
  }

  function bind() {
    render();
  }

  return {
    bind,
    record,
    render,
    beginPending: (opts) => loginGuard.begin(opts),
    onOutput: (slotId, epoch, text) => loginGuard.onOutput(slotId, epoch, text),
    onAuthReady: (slotId, epoch) => loginGuard.onAuthReady(slotId, epoch),
    onDisconnect: (slotId, reason) => loginGuard.onDisconnect(slotId, reason),
    onSlotReplaced: (slotId, nextEpoch) => loginGuard.onSlotReplaced(slotId, nextEpoch),
  };
}
