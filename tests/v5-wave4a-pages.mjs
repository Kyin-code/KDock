import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

// ── 1) Static HTML / CSS / CSP Hygiene & Help-Topic Preservation ──
const [html, legacyCss, adbCss, envCss, seqCss, talkCss] = await Promise.all([
  readFile(resolve(root, "index.html"), "utf8"),
  readFile(resolve(root, "src/styles/legacy-pages.css"), "utf8"),
  readFile(resolve(root, "src/styles/adb-page.css"), "utf8"),
  readFile(resolve(root, "src/styles/env-page.css"), "utf8"),
  readFile(resolve(root, "src/styles/seq-page.css"), "utf8"),
  readFile(resolve(root, "src/agent-talk.css"), "utf8"),
]);

// Zero data:text/css anywhere in Track 4A files
for (const [name, src] of [
  ["index.html", html],
  ["legacy-pages.css", legacyCss],
  ["adb-page.css", adbCss],
  ["env-page.css", envCss],
  ["seq-page.css", seqCss],
  ["agent-talk.css", talkCss],
]) {
  assert.doesNotMatch(src, /data:text\/css/i, `${name} must not contain data:text/css`);
}

// REQ-13 ADB static checks
assert.doesNotMatch(html, /data-param="adb"/, "Permanent right sidebar for ADB must be removed");
assert.doesNotMatch(html, /id="adb-quick"/, "Mid-page #adb-quick command heap must be removed");
assert.equal((html.match(/class="adbtab\b/g) || []).length, 4, "ADB must have exactly 4 compact top tabs");
for (const topic of [
  "help-adb-device", "help-adb-wireless", "help-adb-mirror",
  "help-adb-transfer", "help-adb-apk", "help-adb-commands",
]) {
  assert.ok(html.includes(`data-help-topic="${topic}"`), `Missing ADB help topic ${topic}`);
}

// REQ-10 Env static checks
assert.doesNotMatch(html, /data-param="env"/, "Permanent right sidebar for Env must be removed");
assert.match(html, /id="env-kinds"[^>]*role="radiogroup"/, "#env-kinds must use independent flowing chips");
assert.doesNotMatch(html, /class="seg"[^>]*id="env-kinds"/, "#env-kinds must not use .seg gray box");
for (const topic of ["help-env-first", "help-env-location", "help-env-progress"]) {
  assert.ok(html.includes(`data-help-topic="${topic}"`), `Missing Env help topic ${topic}`);
}

// REQ-16 Seq static checks
const seqParamMatch = html.match(/<div class="parampane" data-param="seq"[^>]*>([\s\S]*?)<\/div>\s*<!--/);
assert.ok(seqParamMatch, "Seq right param pane must exist as compact node inspector");
assert.match(seqParamMatch[1], /id="sq-node-cfg"/, "Seq right sidebar must contain Selected Node Inspector");
assert.doesNotMatch(seqParamMatch[1], /id="sq-limit-enabled"|id="sq-conns"|id="sq-load"/, "Seq right sidebar must not duplicate bottom-dock panels");
for (const topic of ["help-seq-branch", "help-seq-links", "help-seq-node", "help-seq-file"]) {
  assert.ok(html.includes(`data-help-topic="${topic}"`), `Missing Seq help topic ${topic}`);
}

// ── 2) REQ-13 ADB Device Explorer Pure Logic (A2-A5 + R2) ──
const adbExplorerSrc = await readFile(resolve(root, "src/adb-explorer.js"), "utf8");
const envPageSrc = await readFile(resolve(root, "src/env-page.js"), "utf8");
const seqDockSrc = await readFile(resolve(root, "src/seq-dock.js"), "utf8");

// QA1 #599 P1-3: Zero innerHTML across all 6 new Track 4A source files
for (const [name, src] of [
  ["src/adb-explorer.js", adbExplorerSrc],
  ["src/env-page.js", envPageSrc],
  ["src/seq-dock.js", seqDockSrc],
  ["src/styles/adb-page.css", adbCss],
  ["src/styles/env-page.css", envCss],
  ["src/styles/seq-page.css", seqCss],
]) {
  assert.doesNotMatch(src, /\.innerHTML\s*=/, `${name} must not assign innerHTML`);
}

const adbStripped = adbExplorerSrc
  .replace(/^\s*import\s+[^;]+;\s*$/gm, "")
  .replace(/export\s+function\s+/g, "function ");
const adbMod = new Function(`${adbStripped}; return {
  normalizeDevicePath, buildBreadcrumbs, joinDevicePath, isApkFile,
  buildAdbContextMenuItems, createAdbExplorerCoordinator,
};`)();

// Space preservation in path & breadcrumbs (A2)
assert.equal(adbMod.normalizeDevicePath("/sdcard/Download/My Test Folder/"), "/sdcard/Download/My Test Folder");
assert.equal(adbMod.joinDevicePath("/sdcard/My Folder", "hello world.txt"), "/sdcard/My Folder/hello world.txt");
assert.deepEqual(adbMod.buildBreadcrumbs("/sdcard/My Folder/sub dir"), [
  { label: "/", path: "/" },
  { label: "sdcard", path: "/sdcard" },
  { label: "My Folder", path: "/sdcard/My Folder" },
  { label: "sub dir", path: "/sdcard/My Folder/sub dir" },
]);

// Context menu eligibility: .apk enables install, .txt MUST NOT show install (A3)
assert.equal(adbMod.isApkFile({ name: "app-release.apk", type: "file" }), true);
assert.equal(adbMod.isApkFile({ name: "notes.txt", type: "file" }), false);
assert.equal(adbMod.isApkFile({ name: "fake.apk", type: "dir" }), false);

const apkMenu = adbMod.buildAdbContextMenuItems({ name: "demo.apk", path: "/sdcard/demo.apk", type: "file" });
assert.ok(apkMenu.some((i) => i.id === "install-device-apk"), ".apk context menu must include install action");
const txtMenu = adbMod.buildAdbContextMenuItems({ name: "readme.txt", path: "/sdcard/readme.txt", type: "file" });
assert.ok(!txtMenu.some((i) => i.id === "install-device-apk"), ".txt context menu must NOT expose install action");
assert.ok(txtMenu.some((i) => i.id === "pull-entry") && txtMenu.some((i) => i.id === "copy-path") && txtMenu.some((i) => i.id === "delete-entry"));
const dirMenu = adbMod.buildAdbContextMenuItems({ name: "Logs", path: "/sdcard/Logs", type: "dir" });
assert.ok(dirMenu.some((i) => i.id === "upload-to-dir") && dirMenu.some((i) => i.id === "mkdir-in-dir") && dirMenu.some((i) => i.id === "delete-entry"));
assert.match(dirMenu.find((i) => i.id === "delete-entry").label, /空文件夹/);
const pkgMenu = adbMod.buildAdbContextMenuItems("com.demo.app", { kind: "package" });
assert.ok(pkgMenu.some((i) => i.id === "uninstall-pkg") && pkgMenu.some((i) => i.id === "copy-pkg"));

// Slow device A / fast device B race guard (A4), device switch snapshot guard (A5), and same-device path preserve (R2)
{
  const coord = adbMod.createAdbExplorerCoordinator();
  assert.equal(coord.setDevice("dev-A").changed, true);
  const subReq = coord.beginList("/sdcard/My Space Dir");
  assert.equal(subReq.commit([{ name: "sub.txt", path: "/sdcard/My Space Dir/sub.txt", type: "file" }]), true);
  // Same-device refresh must NOT reset currentPath to /sdcard!
  assert.equal(coord.setDevice("dev-A").changed, false);
  assert.equal(coord.getState().path, "/sdcard/My Space Dir");
  const snapA = coord.snapshot();
  const slowReqA = coord.beginList("/sdcard");
  // Switch to dev-B while dev-A list is still in flight
  assert.equal(coord.setDevice("dev-B").changed, true);
  assert.equal(coord.getState().path, "/sdcard");
  assert.equal(coord.isSnapshotValid(snapA), false, "Snapshot from dev-A must invalidate immediately after switching to dev-B");
  const fastReqB = coord.beginList("/sdcard");
  assert.equal(fastReqB.commit([{ name: "b-only.txt", path: "/sdcard/b-only.txt", type: "file" }]), true);
  // Late response from dev-A arrives after dev-B rendered -> must be discarded!
  assert.equal(slowReqA.commit([{ name: "a-stale.txt", path: "/sdcard/a-stale.txt", type: "file" }]), false);
  assert.deepEqual(coord.getState().entries.map((e) => e.name), ["b-only.txt"]);
}

// ── 3) REQ-10 Environment Setup Pure Logic (E3-E5 + R2) ──
const envStripped = envPageSrc
  .replace(/^\s*import\s+[^;]+;\s*$/gm, "")
  .replace(/export\s+function\s+/g, "function ");
const envMod = new Function(`${envStripped}; return { createEnvTerminalState, createEnvCategoryGuard };`)();

// Per-task log isolation, concurrent start guard, failure/pending != ok, setProgress preserves label, scan isolation (E3/E4 + R2)
{
  const term = envMod.createEnvTerminalState({ maxLines: 1000 });
  const r1 = term.beginTask("install:adb", "Android Platform Tools");
  assert.equal(r1.ok, true);
  // setProgress must NOT overwrite task.label!
  term.setProgress(45, "下载中 45%", "install:adb");
  assert.equal(term.getTask("install:adb").label, "Android Platform Tools");
  assert.equal(term.getTask("install:adb").detail, "下载中 45%");
  // Concurrent duplicate start must be rejected!
  const dup = term.beginTask("install:openocd", "OpenOCD");
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, "busy");
  assert.equal(dup.runningTaskId, "install:adb");
  // Write 1200 lines -> capped cleanly at 1000 lines
  for (let i = 1; i <= 1200; i++) term.appendLine(`line-${i}`, "install:adb");
  assert.equal(term.getTask("install:adb").lines.length, 1000);
  assert.equal(term.getTask("install:adb").lines[0], "line-201");
  assert.equal(term.getTask("install:adb").lines.at(-1), "line-1200");
  // Failure must end with status="error", NEVER "ok"
  term.finishTask("install:adb", { ok: false, error: "checksum mismatch" });
  assert.equal(term.getTask("install:adb").status, "error");
  assert.equal(term.getRunningTaskId(), null);
  // Untagged / scan / stray progress events while viewing failed task A MUST NOT pollute task A!
  const beforeFailedLines = term.getTask("install:adb").lines.slice();
  term.appendLine("untagged notice");
  term.appendProgressEvent(20, "stray progress");
  term.appendLine("scan complete", "scan");
  assert.deepEqual(term.getTask("install:adb").lines, beforeFailedLines, "Failed task A must not receive untagged/scan/stray logs");
  assert.ok(term.getTask("system").lines.some((l) => l.includes("untagged notice")));
  assert.ok(term.getTask("scan").lines.some((l) => l.includes("scan complete")));
  // Pending driver reboot status must NOT resolve to "ok"
  const rPending = term.beginTask("install:ch340", "CH340");
  assert.equal(rPending.ok, true);
  term.finishTask("install:ch340", { ok: false, status: "pending" });
  assert.equal(term.getTask("install:ch340").status, "pending");
  // Second task starts cleanly & stays isolated from task 1
  const r2 = term.beginTask("analyzer:prepare", "Analyzer");
  assert.equal(r2.ok, true);
  term.appendLine("analyzer ok", "analyzer:prepare");
  term.finishTask("analyzer:prepare", { ok: true });
  assert.equal(term.getTask("analyzer:prepare").status, "ok");
  assert.equal(term.getTask("analyzer:prepare").lines.length, 1);
  assert.equal(term.getTask("install:adb").status, "error");
}

// Slow category A / fast category B guard (E5)
{
  const guard = envMod.createEnvCategoryGuard("全部");
  const reqA = guard.switchCategory("驱动");
  const reqB = guard.switchCategory("调试器");
  assert.equal(reqB.commit([{ id: "openocd", kind: "调试器" }]), true);
  assert.equal(reqA.commit([{ id: "ch340", kind: "驱动" }]), false, "Slow category A must not overwrite category B");
  assert.equal(guard.getState().category, "调试器");
  assert.deepEqual(guard.getState().items.map((x) => x.id), ["openocd"]);
}

// ── 4) REQ-16 Sequence Inspector & State Guard (F3-F4) ──
const seqStripped = seqDockSrc
  .replace(/^\s*import\s+[^;]+;\s*$/gm, "")
  .replace(/export\s+function\s+/g, "function ");
const seqMod = new Function(`${seqStripped}; return { applyNodeInspectorPatch, createSeqInspectorState };`)();

{
  // Same-name different-ID nodes A & B must NEVER cross-write (F4)
  const nodes = [
    { id: "n2", type: "step", payload: "CMD_A", timeout: 1000, after: 10 },
    { id: "n3", type: "step", payload: "CMD_B", timeout: 2000, after: 20 },
  ];
  const insp = seqMod.createSeqInspectorState();
  const selA = insp.select("n2");
  assert.equal(insp.canCommit("n2", selA.version), true);
  // Switch to n3
  const selB = insp.select("n3");
  assert.equal(insp.canCommit("n2", selA.version), false, "Stale edit token for n2 must be rejected after selecting n3");
  const badPatch = seqMod.applyNodeInspectorPatch({ nodes, activeNodeId: "n3", targetNodeId: "n2", patch: { payload: "CORRUPT" } });
  assert.equal(badPatch.applied, false);
  assert.equal(nodes[0].payload, "CMD_A");
  assert.equal(nodes[1].payload, "CMD_B");
  const okPatch = seqMod.applyNodeInspectorPatch({ nodes, activeNodeId: "n3", targetNodeId: "n3", patch: { payload: "CMD_B2" } });
  assert.equal(okPatch.applied, true);
  assert.equal(nodes[1].payload, "CMD_B2");
  // Deleting active node clears inspector state cleanly (F3)
  assert.equal(insp.onNodeDeleted("n3"), true);
  assert.equal(insp.snapshot().selectedId, null);
  assert.equal(insp.canCommit("n3", selB.version), false);
}

// ── 5) Agent Talk P1 #1 + #4 Pure Logic (T1-T3) ──
const coordSrc = await readFile(resolve(root, "src/agent-talk-coordination.js"), "utf8");
const coordStripped = coordSrc
  .replace(/^\s*import\s+[^;]+;\s*$/gm, "")
  .replace(/export\s+function\s+/g, "function ");
const coordMod = new Function(`${coordStripped}; return {
  sortTalkLeases, computeLeaseRemainingSeconds, formatLeaseRemaining, createLeaseSnapshotGuard,
};`)();

const talkSrc = await readFile(resolve(root, "src/agent-talk.js"), "utf8");
const talkHelpersMatch = talkSrc.match(
  /const VALID_MEMBER_STATUSES[\s\S]*?export function resolveMemberWorkHint[\s\S]*?\n\}/,
);
assert.ok(talkHelpersMatch, "Talk P1 helper block must exist in src/agent-talk.js");
const talkMod = new Function(`${talkHelpersMatch[0].replace(/export\s+function\s+/g, "function ")}; return {
  resolveMemberStatus, memberStatusLabel, memberBlockedReasonLabel,
  computeTalkWorkSummary, resolveBlockedJumpTarget, shouldAcceptRoomSnapshot, resolveMemberWorkHint,
};`)();

// CR #594-4: Whole-snapshot stale revision drop guard
assert.equal(talkMod.shouldAcceptRoomSnapshot({ currentRoomId: "r1", currentRevision: 12, incoming: { roomId: "r1", revision: 11 } }), false);
assert.equal(talkMod.shouldAcceptRoomSnapshot({ currentRoomId: "r1", currentRevision: 12, incoming: { roomId: "r1", revision: 12 } }), true);
assert.equal(talkMod.shouldAcceptRoomSnapshot({ currentRoomId: "r1", currentRevision: 12, incoming: { roomId: "r1", revision: 13 } }), true);
assert.equal(talkMod.shouldAcceptRoomSnapshot({ currentRoomId: "r1", currentRevision: 12, incoming: { roomId: "r1", revision: 5 }, reload: true }), true);
assert.equal(talkMod.shouldAcceptRoomSnapshot({ currentRoomId: "r1", currentRevision: 12, incoming: { roomId: "r2", revision: 1 } }), true);

// T1: 4-state workState + legacy status compatibility + blockedReason
assert.equal(talkMod.resolveMemberStatus({ id: 2, workState: "done", status: "waiting" }), "done");
assert.equal(talkMod.resolveMemberStatus({ id: 2, workState: "blocked", blockedReason: "grant", status: "blocked" }), "blocked");
assert.equal(talkMod.resolveMemberStatus({ id: 2, status: "waiting" }), "waiting");
assert.equal(talkMod.memberStatusLabel("done", (zh) => zh), "已完成");
assert.equal(talkMod.memberStatusLabel("done", (_, en) => en), "DONE");
assert.equal(talkMod.memberBlockedReasonLabel("grant", (zh) => zh), "待写授权");
assert.equal(talkMod.memberBlockedReasonLabel("auth", (_, en) => en), "Auth error");

// T2: Header summary & blocked jump target NEVER mis-jumps to completed items
{
  const blockedState = {
    members: [
      { id: 1, kind: "host", name: "Host" },
      { id: 2, kind: "agent", name: "DevA", workState: "working" },
      { id: 3, kind: "agent", name: "DevB", workState: "blocked", blockedReason: "task" },
      { id: 4, kind: "agent", name: "DevC", workState: "done", lastTaskId: 8, lastTaskBrief: "Shipped" },
    ],
    jobs: [
      { id: 8, owner: 4, status: "done", brief: "Shipped" },
      { id: 9, owner: 3, status: "blocked", brief: "Waiting API" },
    ],
    leases: [{ path: "src/main.js", owner: 2, ownerName: "DevA", remainingSeconds: 90 }],
    summary: {
      working: 1, blocked: 1, done: 1, idle: 0, offline: 0,
      activeTasks: 0, blockedTasks: 1, activeLeases: 1,
      blockedMemberIds: [3], blockedJobIds: [9],
    },
  };
  const sum = talkMod.computeTalkWorkSummary(blockedState);
  assert.equal(sum.working, 1);
  assert.equal(sum.blocked, 1);
  assert.equal(sum.activeLeases, 1);
  assert.deepEqual(talkMod.resolveBlockedJumpTarget(blockedState), { kind: "member", id: 3 });

  // After DevB unblocks -> done (even if a stale summary still referenced id 3!), must NOT jump to done member/job!
  const unblockedState = {
    ...blockedState,
    members: blockedState.members.map((m) => (m.id === 3 ? { ...m, workState: "done" } : m)),
    jobs: blockedState.jobs.map((j) => (j.id === 9 ? { ...j, status: "done" } : j)),
    summary: { ...blockedState.summary, blocked: 0, done: 2, blockedMemberIds: [3], blockedJobIds: [9] },
  };
  assert.equal(talkMod.resolveBlockedJumpTarget(unblockedState), null, "Unblocked/done item must never be returned as blocked jump target");
}

// T3: Write lock TTL countdown clamped >= 0 (never negative) & stale snapshot never resurrects released locks
{
  const t0 = 1_000_000;
  const timedLease = { path: "src/main.js", owner: 2, ownerName: "DevA", remainingSeconds: 45 };
  assert.equal(coordMod.computeLeaseRemainingSeconds(timedLease, t0, t0 + 10_000), 35);
  assert.equal(coordMod.computeLeaseRemainingSeconds(timedLease, t0, t0 + 90_000), 0, "Expired lease TTL must clamp at 0, never negative");
  assert.equal(coordMod.computeLeaseRemainingSeconds({ path: "a.js", owner: 2, reserved: true }, t0, t0 + 999_999), null);
  assert.match(coordMod.formatLeaseRemaining(timedLease, t0, t0 + 90_000, (zh) => zh), /0s/);

  const guard = coordMod.createLeaseSnapshotGuard();
  const s1 = guard.accept("room-1", 10, [timedLease], t0);
  assert.equal(s1.accepted, true);
  assert.equal(s1.leases.length, 1);
  // Revision 11 releases the lock
  const s2 = guard.accept("room-1", 11, [], t0 + 5000);
  assert.equal(s2.accepted, true);
  assert.equal(s2.leases.length, 0);
  // Stale revision 10 arrives out of order -> MUST NOT resurrect the released lock!
  const stale = guard.accept("room-1", 10, [timedLease], t0 + 6000);
  assert.equal(stale.accepted, false);
  assert.equal(stale.leases.length, 0, "Stale revision must never resurrect released write locks");
}

// ── 6) R3 Regression Suite (CR #614-1, CR #614-2, QA2 #615) ──
const mainSrc = (await readFile(resolve(root, "src/main.js"), "utf8")).replace(/\r\n/g, "\n");

// CR #614-2: Zero shared mutable envScanLogTask across await; concurrent dual scan during active install stays isolated
assert.doesNotMatch(mainSrc, /\benvScanLogTask\b/, "R3 CR #614-2: shared mutable envScanLogTask must be removed");
{
  const envLogBlockMatch = mainSrc.match(
    /function envLogTo\(text, taskId\)[\s\S]*?function envLog\(text, taskId\)\s*\{\s*return envLogTo\(text, taskId\);\s*\}/,
  );
  assert.ok(envLogBlockMatch, "R3: envLogTo/envLog helpers must exist in src/main.js");
  const scanHandlerMatch = mainSrc.match(
    /if \(\$\("env-scan"\)\) \$\("env-scan"\)\.onclick = async \(\) => \{[\s\S]*?\n  \};/,
  );
  assert.ok(scanHandlerMatch, "R3: #env-scan onclick handler must exist in src/main.js");

  const term = envMod.createEnvTerminalState({ maxLines: 200 });
  term.beginTask("install:ch340", "CH340");
  let resolveScan1;
  let resolveScan2;
  let scanCall = 0;
  const fakeBtn = {};
  const envWorkbenchApi = {
    ensureScanTask: () => term.ensureTask("scan", "环境扫描"),
    appendLog: (line, tid) => term.appendLine(line, tid),
  };
  const harness = new Function(
    "envWorkbenchApi", "envPendingLogs", "envActiveTaskId", "envLogLine", "en", "$", "envRefresh", "envScanErr",
    `${envLogBlockMatch[0]}\n${scanHandlerMatch[0]}\nreturn { envLog, envLogTo };`,
  );
  const { envLog } = harness(
    envWorkbenchApi,
    [],
    () => "install:ch340",
    (l) => l,
    (s) => s,
    (id) => (id === "env-scan" ? fakeBtn : null),
    () => {
      scanCall += 1;
      if (scanCall === 1) return new Promise((r) => { resolveScan1 = r; });
      if (scanCall === 2) return new Promise((r) => { resolveScan2 = r; });
      return Promise.resolve({ status: "error", error: "io err" });
    },
    "",
  );

  // Start overlapping Scan #1 and Scan #2 while install:ch340 is active
  const p1 = fakeBtn.onclick();
  const p2 = fakeBtn.onclick();
  // Active install logs during overlapping scans -> MUST stay in install:ch340 (never hijacked by scan)
  envLog("installing driver payload");
  // Scan #1 finishes early as stale -> must NOT clear Scan #2's "scan" routing
  resolveScan1({ status: "stale" });
  await p1;
  // Scan #2 finishes as ok -> MUST route to "scan", NEVER leak into install:ch340!
  resolveScan2({ status: "ok" });
  await p2;
  // Third scan fails -> error MUST also route strictly to "scan"
  await fakeBtn.onclick();

  const installLines = term.getTask("install:ch340").lines;
  const scanLines = term.getTask("scan").lines;
  assert.equal(installLines.length, 1, `R3: install:ch340 must contain only its own log, got: ${JSON.stringify(installLines)}`);
  assert.ok(installLines[0].includes("installing driver payload"));
  assert.ok(!installLines.some((l) => l.includes("扫描")), "R3: scan logs must never leak into active install task");
  assert.ok(scanLines.some((l) => l.includes("扫描完成")), "R3: overlapping second scan completion must route to scan task");
  assert.ok(scanLines.some((l) => l.includes("扫描失败：io err")), "R3: scan error must route to scan task");
}

// CR #614-1 + R4: envInstall return/throw semantics unified with terminal status, zero duplicate error lines, and live rescan state sync
assert.doesNotMatch(mainSrc, /finishTask\([^)]*error\s*:/, "R4: src/main.js must not pass error to finishTask after envLog (prevents duplicate terminal lines)");
{
  const evalAndInstallMatch = mainSrc.match(
    /function evaluateEnvInstallOutcome\([\s\S]*?async function envInstall\(id, opts\)[\s\S]*?\n\}\n\n\/\*\* 首次运行/,
  );
  assert.ok(evalAndInstallMatch, "R3: evaluateEnvInstallOutcome and envInstall must exist in src/main.js");
  const codeBlock = evalAndInstallMatch[0].replace(/\n\n\/\*\* 首次运行$/, "");

  const buildEnvInstallHarness = ({ invokeImpl, rescanImpl, initialItems, initialMissingRequired = [], dry = false }) => {
    const term = envMod.createEnvTerminalState({ maxLines: 200 });
    const logs = [];
    const toasts = [];
    const dialogs = [];
    const finishes = [];
    const state = {
      envBusy: null,
      envData: { items: initialItems, missingRequired: initialMissingRequired },
      envScanErr: "",
    };
    const wb = {
      beginTask: (id, label) => term.beginTask(id, label),
      finishTask: (id, opts) => {
        finishes.push({ id, ...opts });
        return term.finishTask(id, opts);
      },
    };
    const fn = new Function(
      "deps",
      `let { envBusy, envData, envScanErr } = deps.state;
       const syncEnvScanVars = () => { envData = deps.state.envData; envScanErr = deps.state.envScanErr; };
       const envScanCtrl = {
         clearData: () => { deps.state.envData = null; },
         waitForLatest: async () => {
           const r = await deps.rescanImpl(deps.state);
           syncEnvScanVars();
           return r;
         },
       };
       const envRefresh = async () => {
         const r = await deps.rescanImpl(deps.state);
         syncEnvScanVars();
         return r;
       };
       const { toast, en, localStorage, ensureEnvWorkbench, envProg, envLog, invoke, envDirPref, agDialog } = deps;
       ${codeBlock}
       return { evaluateEnvInstallOutcome, envInstall: (id, opts) => envInstall(id, opts), getBusy: () => envBusy };`,
    );
    const api = fn({
      state,
      rescanImpl,
      toast: (msg, isErr) => toasts.push({ msg, isErr: !!isErr }),
      en: (s) => s,
      localStorage: { getItem: (k) => (k === "kdock_env_dry" ? (dry ? "1" : "0") : null) },
      ensureEnvWorkbench: async () => wb,
      envProg: () => {},
      envLog: (text, taskId) => {
        logs.push({ text, taskId });
        term.appendLine(`[ts] ${text}`, taskId);
      },
      invoke: invokeImpl,
      envDirPref: () => "",
      agDialog: (d) => dialogs.push(d),
    });
    return { ...api, term, logs, toasts, dialogs, finishes, state };
  };

  const initialMissingBoth = [
    { id: "ch340", name: "CH340 串口驱动", kind: "串口驱动", required: true, installed: false },
    { id: "openocd", name: "OpenOCD", kind: "烧录调试", required: false, installed: false },
  ];
  const postRescanReqReadyOptionalMissing = [
    { id: "ch340", name: "CH340 串口驱动", kind: "串口驱动", required: true, installed: true },
    { id: "openocd", name: "OpenOCD", kind: "烧录调试", required: false, installed: false },
  ];
  const postRescanAllInstalled = [
    { id: "ch340", name: "CH340 串口驱动", kind: "串口驱动", required: true, installed: true },
    { id: "openocd", name: "OpenOCD", kind: "烧录调试", required: false, installed: true },
  ];

  // Case A: Initial != post-rescan (initial had ch340 missing; post-rescan has all required ready + optional OpenOCD still missing) + { throw: true }
  {
    const h = buildEnvInstallHarness({
      initialItems: initialMissingBoth,
      initialMissingRequired: ["ch340"],
      invokeImpl: async () => "ok",
      rescanImpl: (st) => {
        st.envData = { items: postRescanReqReadyOptionalMissing, missingRequired: [] };
        return { status: "ok" };
      },
    });
    await assert.rejects(
      () => h.envInstall("openocd", { throw: true }),
      /安装命令已结束，但重扫后组件仍未就绪[\s\S]*必需项齐了/,
      "R4: envInstall(throw:true) must evaluate post-rescan envData and throw when optional component is still missing",
    );
    const task = h.term.getTask("install:openocd");
    assert.equal(task.status, "error");
    assert.equal(
      task.lines.filter((l) => l.includes("安装命令已结束，但重扫后组件仍未就绪")).length,
      1,
      "R4: terminal log must contain target-not-ready error exactly once (no duplicate line from finishTask)",
    );
    assert.equal(h.finishes.length, 1, "Must finish terminal task exactly once (no double catch)");
    assert.equal(h.toasts.filter((t) => t.isErr).length, 1, "Must toast error exactly once (no double catch)");
    assert.equal(h.getBusy(), null);
  }

  // Case B: Initial had openocd installed (reinstall), post-rescan shows openocd missing, WITHOUT throw -> returns null & logs error once
  {
    const h = buildEnvInstallHarness({
      initialItems: postRescanAllInstalled,
      invokeImpl: async () => "ok",
      rescanImpl: (st) => {
        st.envData = { items: postRescanReqReadyOptionalMissing, missingRequired: [] };
        return { status: "ok" };
      },
    });
    const res = await h.envInstall("openocd");
    assert.equal(res, null, "R4: non-throw envInstall must return null (never 'OpenOCD：ok') when post-rescan shows component missing");
    const task = h.term.getTask("install:openocd");
    assert.equal(task.status, "error");
    assert.equal(
      task.lines.filter((l) => l.includes("安装命令已结束，但重扫后组件仍未就绪")).length,
      1,
      "R4: non-throw target-not-ready error must appear exactly once in terminal lines",
    );
  }

  // Case C: Real transition (initial openocd=false -> post-rescan openocd=true) proves st.envData sync works end-to-end
  {
    const h = buildEnvInstallHarness({
      initialItems: initialMissingBoth,
      initialMissingRequired: ["ch340"],
      invokeImpl: async () => "installed ok",
      rescanImpl: (st) => {
        st.envData = { items: postRescanAllInstalled, missingRequired: [] };
        return { status: "ok" };
      },
    });
    const res = await h.envInstall("openocd", { throw: true });
    assert.match(res, /^OpenOCD：installed ok\n重扫：已装 2\/2；必需项齐了$/);
    assert.equal(h.term.getTask("install:openocd").status, "ok");
  }

  // Case D: Rescan fails after install (st.envData stays cleared) -> throws once, terminal logs error exactly once
  {
    const h = buildEnvInstallHarness({
      initialItems: initialMissingBoth,
      initialMissingRequired: ["ch340"],
      invokeImpl: async () => "ok",
      rescanImpl: (st) => {
        st.envScanErr = "scan timeout";
        return { status: "error", error: "scan timeout" };
      },
    });
    await assert.rejects(() => h.envInstall("openocd", { throw: true }), /安装后重新扫描失败：scan timeout/);
    const task = h.term.getTask("install:openocd");
    assert.equal(task.status, "error");
    assert.equal(
      task.lines.filter((l) => l.includes("安装后重新扫描失败：scan timeout")).length,
      1,
      "R4: rescan failure error must appear exactly once in terminal lines",
    );
  }

  // Case E: Pending reboot outcome keeps explicit pending marker (never plain ok)
  {
    const h = buildEnvInstallHarness({
      initialItems: [{ id: "ch340", name: "CH340 串口驱动", kind: "串口驱动", required: true, installed: false }],
      initialMissingRequired: ["ch340"],
      invokeImpl: async () => "KDOCK_REBOOT_REQUIRED",
      rescanImpl: (st) => {
        st.envData = { items: [{ id: "ch340", name: "CH340 串口驱动", kind: "串口驱动", required: true, installed: false }], missingRequired: ["ch340"] };
        return { status: "ok" };
      },
    });
    const res = await h.envInstall("ch340", { throw: true });
    assert.match(res, /pending/, "Pending reboot outcome must explicitly mark pending");
    assert.doesNotMatch(res, /：ok/, "Pending reboot outcome must not masquerade as ok");
    assert.equal(h.term.getTask("install:ch340").status, "pending");
  }

  // Case F: Dry-run keeps explicit dry-run marker and succeeds cleanly
  {
    const h = buildEnvInstallHarness({
      initialItems: postRescanReqReadyOptionalMissing,
      dry: true,
      invokeImpl: async () => "simulated",
      rescanImpl: (st) => {
        st.envData = { items: postRescanReqReadyOptionalMissing, missingRequired: [] };
        return { status: "ok" };
      },
    });
    const res = await h.envInstall("openocd", { throw: true });
    assert.match(res, /dry-run|模拟/, "Dry-run outcome must explicitly mark dry-run");
    assert.equal(h.term.getTask("install:openocd").status, "ok");
  }
}

// QA2 #615: ADB top status summary localization (zero Chinese residue in EN, concise text + full tooltip)
{
  const adbFmtMatch = mainSrc.match(/function adbFormatDeviceSummary\([\s\S]*?\n\}/);
  assert.ok(adbFmtMatch, "R3 QA2 #615: adbFormatDeviceSummary must exist in src/main.js");
  const adbFormatDeviceSummary = new Function(`const LANG = "zh"; ${adbFmtMatch[0]}; return adbFormatDeviceSummary;`)();

  const enTwo = adbFormatDeviceSummary([
    { serial: "DEV-A", state: "device" },
    { serial: "DEV-B", state: "device" },
  ], true);
  assert.equal(enTwo.text, "2 devices (2 ready)");
  assert.doesNotMatch(enTwo.text, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(enTwo.title, /[\u4e00-\u9fff]/);

  const enOne = adbFormatDeviceSummary([{ serial: "DEV-A", state: "device" }], true);
  assert.equal(enOne.text, "1 device (1 ready)");

  const enEmpty = adbFormatDeviceSummary([], true);
  assert.doesNotMatch(enEmpty.text, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(enEmpty.title, /[\u4e00-\u9fff]/);
  assert.ok(enEmpty.title.length >= enEmpty.text.length);

  const zhMixed = adbFormatDeviceSummary([
    { serial: "DEV-A", state: "device" },
    { serial: "DEV-B", state: "unauthorized" },
  ], false);
  assert.equal(zhMixed.text, "2 台（1 台可用）");
}

console.log("v5-wave4a-pages unit tests passed (ADB A1-A5, Env E1-E5, Seq F1-F5, Talk T1-T3 + R3 CR/QA regressions)");
