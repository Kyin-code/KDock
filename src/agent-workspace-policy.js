// Only confirmed changes become defaults. Never copy a different workspace's
// live session, approval list or tool grants into a new session.
function key(ws) {
  return "kdock_agent_policy_v1:" + ws;
}

export function workspacePolicy(ws) {
  const result = {};
  if (!ws) return result;
  try {
    const data = JSON.parse(localStorage.getItem(key(ws)) || "{}");
    if (["ask", "read", "auto"].includes(data.perm)) result.perm = data.perm;
    if (["workspace", "trusted"].includes(data.sandboxMode)) {
      result.sandboxMode = data.sandboxMode;
      result.sandboxNetwork = data.sandboxNetwork === true;
    }
  } catch { /* Unavailable or corrupt storage uses the backend defaults. */ }
  return result;
}

const pending = new Map();

export function beginPolicyChange(meta, field) {
  const id = meta.id;
  const ws = meta.ws || "default";
  const sessionKey = field + ":session:" + id;
  const workspaceKey = field + ":workspace:" + ws;
  const token = Symbol();
  pending.set(sessionKey, token);
  pending.set(workspaceKey, token);
  return {
    id,
    finish(patch) {
      const current = pending.get(sessionKey) === token;
      if (current) pending.delete(sessionKey);
      if (pending.get(workspaceKey) === token) {
        pending.delete(workspaceKey);
        if (patch) {
          try {
            localStorage.setItem(key(ws), JSON.stringify({ ...workspacePolicy(ws), ...patch }));
          } catch { /* Preferences are optional when storage is unavailable. */ }
        }
      }
      return current;
    },
  };
}

export function clearWorkspacePolicy(ws) {
  for (const field of ["perm", "sandbox"]) pending.delete(field + ":workspace:" + ws);
  try { localStorage.removeItem(key(ws)); } catch { /* storage unavailable */ }
}
