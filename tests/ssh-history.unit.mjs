import assert from "node:assert/strict";
import {
  classifySshOutput,
  createSshLoginGuard,
  normalizeSshProfiles,
  sshProfileId,
  sshProfileLabel,
  upsertSshProfile,
} from "../src/ssh-history.js";
import {
  applyTransferPrefsToDom,
  bindTransferPrefListeners,
  captureTransferPrefsFromDom,
  markVerifiedSshDom,
} from "../src/transfer-prefs.js";

assert.equal(
  sshProfileId({ user: "Root", host: "Example.COM", port: 22 }),
  "ssh:Root@example.com:22",
);
assert.equal(sshProfileLabel({ user: "root", host: "10.0.0.2", port: 2222 }), "root@10.0.0.2:2222");

const normalized = normalizeSshProfiles([
  {
    host: "old.example",
    port: 22,
    user: "root",
    auth: "password",
    rememberPassword: true,
    lastConnectedAt: 10,
    password: "must-not-survive",
  },
  { host: "new.example", port: 2202, user: "admin", auth: "key", lastConnectedAt: 20 },
  { host: "", port: 22 },
  { host: "new.example", port: 2202, user: "admin", lastConnectedAt: 30 },
]);
assert.deepEqual(normalized.map((item) => item.host), ["new.example", "old.example"]);
assert.equal(normalized[0].lastConnectedAt, 30);
assert.equal(normalized[1].rememberPassword, true);
assert.equal("password" in normalized[1], false);

const updated = upsertSshProfile(normalized, {
  host: "old.example",
  port: 22,
  user: "root",
  auth: "key",
  lastConnectedAt: 40,
});
assert.equal(updated.length, 2);
assert.equal(updated[0].host, "old.example");
assert.equal(updated[0].auth, "key");

// 1. Strict SSH output classification (#8): NEVER treat prompts or unrecognized text as ready.
assert.equal(classifySshOutput("Access denied\r\n"), "error");
assert.equal(classifySshOutput("Permission denied (publickey,password)."), "error");
assert.equal(classifySshOutput("FATAL ERROR: Network error: Connection refused"), "error");
assert.equal(classifySshOutput("Received disconnect from 10.0.0.2 port 22:2: Too many authentication failures"), "error");
assert.equal(classifySshOutput("root@10.0.0.2's password: "), "prompt");
assert.equal(classifySshOutput("Password: "), "prompt");
assert.equal(classifySshOutput("Store key in cache? (y/n): "), "prompt");
assert.equal(classifySshOutput("Enter passphrase for key '/home/me/.ssh/id_ed25519': "), "prompt");
assert.equal(classifySshOutput('Using username "root".\r\n'), "neutral");
assert.equal(classifySshOutput("Warning: Permanently added '10.0.0.2' (ED25519) to the list of known hosts.\r\n"), "neutral");
assert.equal(classifySshOutput("Banner: Authorized personnel only\r\n"), "neutral");
assert.equal(classifySshOutput("some unrecognized line"), "neutral");
assert.equal(classifySshOutput("   \r\n  "), "neutral");
assert.equal(classifySshOutput("\u001b[32mWelcome to Ubuntu 24.04\u001b[0m\r\nroot@dev:~# "), "ready");
assert.equal(classifySshOutput("Last login: Mon Dec 23 12:00:00 2026 from 192.168.1.5\r\n"), "ready");
assert.equal(classifySshOutput("[root@jetson-orin ~]# "), "ready");
assert.equal(classifySshOutput("\u001b]0;ubuntu@arm-box-01: /work\u0007"), "ready");
assert.equal(classifySshOutput("PS C:\\Users\\dev> "), "ready");

// 2. Pending login guard (#8): prompt-only / silent / unrecognized / mid-verify failure / disconnect / epoch swap -> 0 commits & 0 secrets.
{
  const committed = [];
  const secretWrites = [];
  const cancelled = [];
  let verifyImpl = async () => true;

  const guard = createSshLoginGuard({
    verifyConnected: (slotId, epoch) => verifyImpl(slotId, epoch),
    onCommit: (entry) => {
      committed.push(entry);
      if (entry.remember && entry.profile.password) {
        secretWrites.push({ host: entry.profile.host, user: entry.profile.user });
      }
    },
    onCancel: (entry, reason) => { cancelled.push({ host: entry.profile.host, reason }); },
  });

  // 2a) Prompt-only + silence + unrecognized output MUST NOT commit (no 1200ms silent-alive auto-commit).
  guard.begin({ slotId: 1, epoch: 1, profile: { host: "prompt-silent.local", user: "root", password: "pw" }, remember: true });
  assert.equal(guard.onOutput(1, 1, 'Using username "root".\r\n'), "neutral");
  assert.equal(guard.onOutput(1, 1, "root@prompt-silent.local's password: "), "prompt");
  assert.equal(guard.onOutput(1, 1, "unrecognized banner noise"), "neutral");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(guard.hasPending(1), true);
  assert.equal(committed.length, 0);
  assert.equal(secretWrites.length, 0);

  // 2b) Wrong password cancels immediately with 0 commits & 0 secrets.
  assert.equal(guard.onOutput(1, 1, "Access denied"), "cancelled");
  assert.equal(guard.hasPending(1), false);
  assert.equal(committed.length, 0);
  assert.equal(secretWrites.length, 0);
  assert.equal(cancelled.at(-1).reason, "auth_error");

  // 2c) get_stats / verifyConnected throws -> fail-closed (0 commits & 0 secrets).
  verifyImpl = async () => { throw new Error("get_stats IPC failed"); };
  guard.begin({ slotId: 1, epoch: 2, profile: { host: "stats-err.local", user: "root", password: "pw" }, remember: true });
  assert.equal(guard.onOutput(1, 2, "root@stats-err:~# "), "verifying");
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(guard.hasPending(1), false);
  assert.equal(committed.length, 0);
  assert.equal(secretWrites.length, 0);
  assert.equal(cancelled.at(-1).reason, "disconnected");

  // 2d) Auth error arrives WHILE await verifyConnected is in-flight -> pending stays registered & cancels -> 0 commits.
  let resolveVerify = null;
  verifyImpl = () => new Promise((resolve) => { resolveVerify = resolve; });
  guard.begin({ slotId: 1, epoch: 3, profile: { host: "mid-err.local", user: "root", password: "pw" }, remember: true });
  assert.equal(guard.onOutput(1, 3, "Last login: Mon Dec 23 12:00:00 2026 from 10.0.0.1\r\n"), "verifying");
  assert.equal(guard.hasPending(1), true, "pending entry must stay registered during await verifyConnected");
  assert.equal(guard.onOutput(1, 3, "Permission denied"), "cancelled");
  resolveVerify(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(committed.length, 0);
  assert.equal(secretWrites.length, 0);

  // 2e) Disconnect arrives WHILE await verifyConnected is in-flight -> 0 commits & 0 secrets.
  verifyImpl = () => new Promise((resolve) => { resolveVerify = resolve; });
  guard.begin({ slotId: 1, epoch: 4, profile: { host: "mid-disc.local", user: "root", password: "pw" }, remember: true });
  assert.equal(guard.onOutput(1, 4, "root@mid-disc:~# "), "verifying");
  assert.equal(guard.hasPending(1), true);
  assert.equal(guard.onDisconnect(1, "closed"), true);
  resolveVerify(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(committed.length, 0);
  assert.equal(secretWrites.length, 0);

  // 2f) Slot replacement / epoch swap arrives WHILE await verifyConnected is in-flight -> 0 commits & 0 secrets.
  verifyImpl = () => new Promise((resolve) => { resolveVerify = resolve; });
  guard.begin({ slotId: 1, epoch: 5, profile: { host: "mid-swap.local", user: "root", password: "pw" }, remember: true });
  assert.equal(guard.onOutput(1, 5, "root@mid-swap:~# "), "verifying");
  assert.equal(guard.onSlotReplaced(1, 6), true);
  resolveVerify(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(committed.length, 0);
  assert.equal(secretWrites.length, 0);

  // 2g) Split shell prompt across link://data + link://tail on matching epoch with healthy verifyConnected -> commits once.
  verifyImpl = async (slotId, epoch) => slotId === 1 && epoch === 7;
  guard.begin({ slotId: 1, epoch: 7, profile: { host: "ok.local", user: "root", password: "good" }, remember: true });
  assert.equal(guard.onOutput(1, 6, "root@ok:~# "), "ignored"); // stale epoch ignored
  assert.equal(guard.onOutput(1, 7, "root@ok"), "neutral");
  assert.equal(committed.length, 0);
  assert.equal(guard.onOutput(1, 7, ":~# "), "verifying");
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(guard.hasPending(1), false);
  assert.equal(committed.length, 1);
  assert.equal(committed[0].profile.host, "ok.local");
  assert.equal(committed[0].remember, true);
  assert.equal(secretWrites.length, 1);

  // 2h) 4B-1 backend-verified SSH auth receipt (#308): onAuthReady commits custom-prompt sessions
  //     after verifyConnected succeeds, while still failing closed on stale epoch / disconnect / verify error.
  verifyImpl = async (slotId, epoch) => slotId === 1 && epoch === 8;
  guard.begin({ slotId: 1, epoch: 8, profile: { host: "custom-prompt.local", user: "ops", password: "secret" }, remember: true });
  assert.equal(guard.onAuthReady(1, 7), false, "stale epoch onAuthReady must be ignored");
  assert.equal(guard.onAuthReady(1, 8), true);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(guard.hasPending(1), false);
  assert.equal(committed.length, 2);
  assert.equal(committed[1].profile.host, "custom-prompt.local");
  assert.equal(secretWrites.length, 2);

  // 2i) onAuthReady fails closed if disconnect arrives while verifyConnected is pending.
  verifyImpl = () => new Promise((resolve) => { resolveVerify = resolve; });
  guard.begin({ slotId: 1, epoch: 9, profile: { host: "auth-ready-drop.local", user: "ops", password: "secret" }, remember: true });
  assert.equal(guard.onAuthReady(1, 9), true);
  assert.equal(guard.onDisconnect(1, "closed"), true);
  resolveVerify(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(committed.length, 2, "disconnect mid-onAuthReady verify must not commit");
  assert.equal(secretWrites.length, 2);

  // 2j) onAuthReady fails closed if verifyConnected throws.
  verifyImpl = async () => { throw new Error("slot closed"); };
  guard.begin({ slotId: 1, epoch: 10, profile: { host: "auth-ready-throw.local", user: "ops", password: "secret" }, remember: true });
  assert.equal(guard.onAuthReady(1, 10), true);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(guard.hasPending(1), false);
  assert.equal(committed.length, 2);
  assert.equal(secretWrites.length, 2);
}

// 3. Transfer prefs persistence (#280/#286): unverified SSH host/user edits never leak into saved prefs.
{
  const listeners = new Map();
  const makeInput = (id, value = "") => ({
    id,
    value,
    checked: false,
    options: [],
    dataset: {},
    addEventListener(type, fn) {
      const key = `${id}:${type}`;
      listeners.set(key, [...(listeners.get(key) || []), fn]);
    },
  });
  const els = new Map([
    ["mode", { id: "mode", value: "ssh", options: [{ value: "ssh" }, { value: "serial" }], dataset: {}, addEventListener() {} }],
    ["ssh-host", makeInput("ssh-host", "unverified-bad.local")],
    ["ssh-port", makeInput("ssh-port", "2222")],
    ["ssh-user", makeInput("ssh-user", "wronguser")],
    ["ssh-extra", makeInput("ssh-extra", "-i bad.key")],
    ["tcp-client-host", makeInput("tcp-client-host", "10.0.0.1")],
  ]);
  const doc = {
    getElementById: (id) => els.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  let saveCount = 0;
  bindTransferPrefListeners(() => { saveCount += 1; }, doc);
  for (const id of ["ssh-host", "ssh-port", "ssh-user", "ssh-extra"]) {
    assert.equal(listeners.has(`${id}:input`), false, `${id} must not bind eager input pref saver`);
    assert.equal(listeners.has(`${id}:change`), false, `${id} must not bind eager change pref saver`);
  }
  assert.equal(saveCount, 0);

  // Capturing prefs before any verified SSH login MUST NOT persist unverified draft sshHost/sshUser.
  const unverified = captureTransferPrefsFromDom(doc, 115200);
  assert.equal("sshHost" in unverified, false);
  assert.equal("sshUser" in unverified, false);
  assert.equal("sshPort" in unverified, false);
  assert.equal("sshExtra" in unverified, false);

  // After real SSH login succeeds, markVerifiedSshDom stamps verified values and capture persists them.
  markVerifiedSshDom(doc, { host: "verified.local", port: 22, user: "pi", extra: "" });
  els.get("ssh-host").value = "typed-later-unverified.local";
  els.get("ssh-user").value = "bad-draft-user";
  const verified = captureTransferPrefsFromDom(doc, 115200);
  assert.equal(verified.sshHost, "verified.local");
  assert.equal(verified.sshPort, "22");
  assert.equal(verified.sshUser, "pi");

  // Restoring a tab with no saved SSH prefs clears verified markers so previous tab's SSH values don't bleed over.
  applyTransferPrefsToDom({ mode: "serial" }, { doc, storage: { setItem() {} } });
  const cleared = captureTransferPrefsFromDom(doc, 115200);
  assert.equal("sshHost" in cleared, false);
  assert.equal("sshUser" in cleared, false);
}

console.log(JSON.stringify({ ok: true, sshProfiles: updated.length }));
