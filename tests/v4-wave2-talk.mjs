import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildRequireAuthorizationToggle,
  selectAllWritableAuthorizationTargets,
} from "../src/agent-talk-auth.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const talkJs = read("src/agent-talk.js");
const talkCss = read("src/agent-talk.css");
const authJs = read("src/agent-talk-auth.js");
const mainJs = read("src/main.js");
const scopeJs = read("src/scope-page.js");

// Import pure Wave 2 helpers from src/agent-talk.js without executing browser CSS/Tauri imports.
// Note: agent-talk.js imports "./agent-talk.css" and "@tauri-apps/plugin-dialog", so we test
// pure auth helpers via direct import and test agent-talk.js pure functions + contracts via
// source assertions + lightweight VM evaluation of exported helpers.
const helperStart = talkJs.indexOf("export function extractJoinUrl(");
const helperEnd = talkJs.indexOf("function node(", helperStart);
assert.ok(helperStart > 0 && helperEnd > helperStart, "Expected Wave 2 pure helper block in src/agent-talk.js");
const helperBlock = talkJs.slice(helperStart, helperEnd).replace(/^export\s+/gm, "");

const talkHelpers = new Function(`
  ${helperBlock}
  return {
    extractJoinUrl,
    buildMultiAgentJoinPrompt,
    resolveMemberStatus,
    memberStatusLabel,
    resolveMemberLocks,
    resolveMemberWorkHint,
    classifyStreamMessage,
    matchesStreamFilter,
  };
`)();

// 1. Reversible project authorization gate: default collapsed fold, ON <-> OFF toggle, Grant all write.
{
  assert.match(talkJs, /<section class="talk-tier" id="talk-auth-section" data-tier="auth">[\s\S]*?<details id="talk-auth-fold">/, "Auth section must wrap inside default-collapsed <details id='talk-auth-fold'>");
  assert.doesNotMatch(talkJs, /<details id="talk-auth-fold"[^>]*\bopen\b/, "#talk-auth-fold must be collapsed by default");
  assert.match(talkJs, /id="talk-auth-grant-all-write"/, "Must expose Grant all write button");
  assert.doesNotMatch(authJs, /reqBtn\.disabled\s*=\s*saving\s*\|\|\s*required/, "Auth gate toggle button must stay enabled when required=true so it is reversible");
  assert.match(authJs, /act\("requireAuthorization",\s*\{\s*enabled:\s*toggle\.nextEnabled\s*\}\)/);

  const offState = buildRequireAuthorizationToggle(false, (zh, en) => en);
  assert.equal(offState.required, false);
  assert.equal(offState.nextEnabled, true);
  assert.equal(offState.badgeText, "Off");
  assert.match(offState.buttonText, /Enable/i);
  assert.match(offState.confirmBody, /active write tasks and file locks.*revoked immediately/i);

  const offStateZh = buildRequireAuthorizationToggle(false, (zh) => zh);
  assert.match(offStateZh.confirmBody, /无有效写许可.*活跃任务.*文件写锁.*立即撤销/);

  const onState = buildRequireAuthorizationToggle(true, (zh, en) => en);
  assert.equal(onState.required, true);
  assert.equal(onState.nextEnabled, false);
  assert.equal(onState.badgeText, "Enforced");
  assert.match(onState.buttonText, /Disable/i);
  assert.match(onState.confirmBody, /clears existing temporary grants.*pending invites.*re-granting.*Local operator permissions still apply/i);

  const onStateZh = buildRequireAuthorizationToggle(true, (zh) => zh);
  assert.match(onStateZh.confirmBody, /清除成员与待兑现邀请的既有临时授权.*重新授权.*本机操作者权限仍适用/);

  const rows = [
    { memberId: 2, name: "Writer", online: true, taskOnly: false, access: "focused" },
    { memberId: 3, name: "CR", online: true, taskOnly: false, access: "review" },
    { memberId: 4, name: "Offline", online: false, taskOnly: false, access: "focused" },
    { memberId: 5, name: "CLI", online: true, taskOnly: true, access: "focused" },
    { inviteId: "inv-1", name: "PendingInvite" },
  ];
  const writable = selectAllWritableAuthorizationTargets(rows);
  assert.deepEqual(writable.map((r) => r.name), ["Writer", "PendingInvite"]);
}

// 2. Reusable multi-agent room join link + rotate + single-member reconnect preserved + inline rename.
{
  assert.match(talkJs, /id="talk-join-link"/);
  assert.match(talkJs, /id="talk-join-rotate"/);
  assert.match(talkJs, /request\("agentJoinLink"\)/);
  assert.match(talkJs, /act\("rotateAgentJoin"\)/);
  assert.match(talkJs, /resumeId:member\.id/, "Single-member direct reconnect must remain intact");
  assert.match(talkJs, /request\("mcp",\{resumeId:m\.id\}\)/, "Single-member MCP reconnect must remain intact");
  assert.match(talkJs, /function startInlineRename\(/, "Member cards must support compact inline rename");
  assert.match(talkJs, /talk-inline-rename/);

  assert.equal(talkHelpers.extractJoinUrl(" http://127.0.0.1:9000/join-agent/k1 "), "http://127.0.0.1:9000/join-agent/k1");
  assert.equal(talkHelpers.extractJoinUrl({ url: "http://127.0.0.1:9000/join-agent/k2" }), "http://127.0.0.1:9000/join-agent/k2");
  assert.equal(talkHelpers.extractJoinUrl({ joinUrl: "http://127.0.0.1:9000/join-agent/k3" }), "http://127.0.0.1:9000/join-agent/k3");
  assert.equal(talkHelpers.extractJoinUrl(null), "");

  const zhPrompt = talkHelpers.buildMultiAgentJoinPrompt("http://127.0.0.1:9000/join-agent/abc", { t: (zh) => zh });
  assert.ok(zhPrompt.includes("/join-agent/abc") && zhPrompt.includes('"action":"join"') && zhPrompt.includes("GET") && zhPrompt.includes("hasMore") && zhPrompt.includes("30") && zhPrompt.includes("turn") && zhPrompt.includes("ticket") && zhPrompt.includes("endpoint") && zhPrompt.includes("wait"));
  const enPrompt = talkHelpers.buildMultiAgentJoinPrompt("http://127.0.0.1:9000/join-agent/abc", { t: (_, en) => en });
  assert.ok(enPrompt.includes("/join-agent/abc") && enPrompt.includes('"action":"join"') && enPrompt.includes("GET") && enPrompt.includes("hasMore") && enPrompt.includes("30s") && enPrompt.includes("turn") && enPrompt.includes("ticket") && enPrompt.includes("POST") && enPrompt.includes("endpoint") && enPrompt.includes("wait"));
  assert.match(talkJs, /e\.isComposing\s*\|\|\s*e\.keyCode\s*===\s*229/, "Inline rename must ignore IME composing Enter/Escape");
}

// 3. Herdr-style first-class status board, lock badges, worktree/task hints & semantic contrast tokens.
{
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, status: "WORKING" }), "working");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, status: "waiting" }), "waiting");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, status: "IDLE" }), "idle");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, status: "blocked" }), "blocked");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, status: "offline" }), "offline");
  // Fallbacks when backend status omitted:
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, online: false }), "offline");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, authError: true }), "blocked");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, online: true }, { speaker: 2 }), "working");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, online: true }, { jobs: [{ owner: 2, status: "working" }] }), "working");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, online: true }, { jobs: [{ owner: 2, status: "blocked" }] }), "blocked");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, online: true, waiting: true }), "waiting");
  assert.equal(talkHelpers.resolveMemberStatus({ id: 2, online: true }), "idle");

  assert.equal(talkHelpers.memberStatusLabel("working", (zh) => zh), "工作中");
  assert.equal(talkHelpers.memberStatusLabel("blocked", (_, en) => en), "BLOCKED");

  assert.deepEqual(
    talkHelpers.resolveMemberLocks({ id: 2, leaseCount: 2, leasePaths: ["src/a.js", "src/b.js"] }),
    { count: 2, paths: ["src/a.js", "src/b.js"] },
  );
  assert.deepEqual(
    talkHelpers.resolveMemberLocks({ id: 2 }, { leases: [{ owner: 2, path: "src/x.js" }, { owner: 3, path: "src/y.js" }] }),
    { count: 1, paths: ["src/x.js"] },
  );

  const hint = talkHelpers.resolveMemberWorkHint(
    { id: 2, worktree: "D:\\KDock\\.worktrees\\frontend-ui" },
    { jobs: [{ id: 12, owner: 2, status: "working", brief: "Talk overhaul" }] },
  );
  assert.equal(hint.text, "wt:frontend-ui · #12 Talk overhaul");
  assert.ok(hint.title.includes("D:\\KDock\\.worktrees\\frontend-ui"));

  // CR #172 ④: Active job (working/assigned/queued) must beat historical blocked; done/idle must NOT display stale blocked.
  const activeBeatsOldBlocked = talkHelpers.resolveMemberWorkHint(
    { id: 2, status: "waiting", worktree: "ui" },
    { jobs: [{ id: 10, owner: 2, status: "blocked", brief: "Old issue" }, { id: 11, owner: 2, status: "queued", brief: "New task" }] },
  );
  assert.equal(activeBeatsOldBlocked.text, "wt:ui · #11 New task");

  const assignedBeatsOldBlocked = talkHelpers.resolveMemberWorkHint(
    { id: 2, status: "working" },
    { jobs: [{ id: 10, owner: 2, status: "blocked", brief: "Old issue" }, { id: 14, owner: 2, status: "assigned", brief: "Assigned work" }] },
  );
  assert.equal(assignedBeatsOldBlocked.text, "#14 Assigned work");

  const doneClearsOldBlocked = talkHelpers.resolveMemberWorkHint(
    { id: 2, status: "idle", worktree: "ui" },
    { jobs: [{ id: 10, owner: 2, status: "blocked", brief: "Old issue" }, { id: 11, owner: 2, status: "done", brief: "Completed" }] },
  );
  assert.equal(doneClearsOldBlocked.text, "wt:ui");
  assert.equal(
    talkHelpers.resolveMemberStatus({ id: 2, online: true }, { jobs: [{ id: 10, owner: 2, status: "blocked" }, { id: 11, owner: 2, status: "done" }] }),
    "idle",
  );

  const latestBlockedWhenActuallyBlocked = talkHelpers.resolveMemberWorkHint(
    { id: 2, status: "blocked" },
    { jobs: [{ id: 10, owner: 2, status: "blocked", brief: "Old block" }, { id: 15, owner: 2, status: "blocked", brief: "Current block" }] },
  );
  assert.equal(latestBlockedWhenActuallyBlocked.text, "#15 Current block");

  // CR #182: #10 blocked -> #11 done, then blocked again by auth gate must NOT resurrect old #10.
  const authBlockedAfterDone = talkHelpers.resolveMemberWorkHint(
    { id: 2, status: "blocked", worktree: "ui" },
    { jobs: [{ id: 10, owner: 2, status: "blocked", brief: "Old block" }, { id: 11, owner: 2, status: "done", brief: "Finished" }] },
  );
  assert.equal(authBlockedAfterDone.text, "wt:ui");

  // QA3 #185: jobLabel must cover assigned consistently with resolveMemberWorkHint.
  assert.match(talkJs, /assigned:\["已派发","Assigned"\]/);

  for (const st of ["working", "waiting", "idle", "blocked", "offline"]) {
    assert.match(talkCss, new RegExp(`\\.talk-status-badge\\[data-status="${st}"\\]`), `Missing CSS rule for status=${st}`);
  }
  // Ensure zero hardcoded hex colors in newly added Wave 2 badge rules
  const badgeBlock = talkCss.slice(talkCss.indexOf(".talk-status-badge"));
  assert.doesNotMatch(badgeBlock, /#[0-9a-fA-F]{3,8}\b/, "Status & lock badges must use semantic tokens, never hardcoded hex");
}

// 4. Zero-latency 4-mode stream filter (all / mentions / host / alerts) decoupled from views.filter().
{
  const hostMsg = talkHelpers.classifyStreamMessage({ author: 1, kind: "host", text: "Please check build" });
  assert.deepEqual(hostMsg, { mentionsMe: false, isHost: true, isAlert: false });
  assert.equal(talkHelpers.matchesStreamFilter(hostMsg, "all"), true);
  assert.equal(talkHelpers.matchesStreamFilter(hostMsg, "host"), true);
  assert.equal(talkHelpers.matchesStreamFilter(hostMsg, "mentions"), false);
  assert.equal(talkHelpers.matchesStreamFilter(hostMsg, "alerts"), false);

  const mentionMsg = talkHelpers.classifyStreamMessage({ author: 4, kind: "agent", mentions: [1], text: "@Host ready" });
  assert.equal(talkHelpers.matchesStreamFilter(mentionMsg, "mentions"), true);
  assert.equal(talkHelpers.matchesStreamFilter(mentionMsg, "host"), false);

  const alertMsg = talkHelpers.classifyStreamMessage({ author: 4, kind: "agent", taskStatus: "blocked", text: "Need worktree" });
  assert.equal(talkHelpers.matchesStreamFilter(alertMsg, "alerts"), true);

  const textAlertMsg = talkHelpers.classifyStreamMessage({ author: 4, kind: "agent", text: "构建遇到阻塞：端口冲突" });
  assert.equal(talkHelpers.matchesStreamFilter(textAlertMsg, "alerts"), true);

  assert.match(talkJs, /id="talk-stream-filter"/);
  assert.match(talkJs, /function seenAtTail\(\)\{\s*if\(streamFilter!=="all"\)return;/, "seenAtTail must not mark hidden messages read while filtered");
  assert.match(talkJs, /filterScrollState/, "Stream filter must preserve scroll anchor and tail-follow state");
  assert.match(talkCss, /\.talk-post\.talk-stream-hidden\s*\{\s*display:\s*none\s*!important;\s*\}/);
}

// 5. #32 approval-resolved strict (id, session) & delayed-IPC guard + CR #126 scope-page __uplot cleanup.
{
  assert.match(mainJs, /agOn\("agent:\/\/approval-resolved"/, "main.js must listen to agent://approval-resolved");
  assert.match(mainJs, /p\.session\s*&&\s*agApprovals\.get\(p\.session\)\?\.find/, "approval-resolved must require non-empty session + exact id match");
  assert.match(mainJs, /if\s*\(!item\.resolved\)\s*agFinishApproval\(/, "agResolveApproval must decouple card finish from IPC ok/stale return");
  assert.match(mainJs, /if\s*\(item\.resolved\)\s*return\s*"stale";/, "delayed failed approval IPC must not overwrite resolved item");
  assert.match(mainJs, /function agFinishApproval\(/, "main.js must share idempotent approval resolution helper");
  assert.match(scopeJs, /scPlot\.destroy\(\);\s*scPlot\s*=\s*null;\s*box\.__uplot\s*=\s*null;/, "scDraw must clear box.__uplot on destroy");
  assert.match(scopeJs, /if\s*\(\$\("sc-plot"\)\)\s*\$\("sc-plot"\)\.__uplot\s*=\s*null;/, "sc-close must clear #sc-plot.__uplot");
}

console.log(JSON.stringify({ ok: true, suite: "v4-wave2-talk", checks: 5 }));
