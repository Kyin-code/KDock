import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseVisualizePayload, normalize } from "../src/agent-visualize.js";
import { buildPinoutLayout } from "../src/agent-visualize-pinout.js";
import {
  formatSingleCurrencyCost,
  formatFingerprintSummary,
  makeSummaryKey,
  mergeUsageSummary,
  createAgentInfoPanel,
} from "../src/agent-info-panel.js";
import { mergeSessionMeta, mergeSessionList, applySessionRenameResult } from "../src/agent-session.js";
import { createSessionStatus } from "../src/agent-session-status.js";
import { tokenizeComposerInput } from "../src/agent-composer-highlight.js";
import { parseTalkMarkdown } from "../src/agent-talk-markdown.js";
import { buildMemberMenuItems } from "../src/agent-talk-menu.js";
import { computeOverlayRect } from "../src/viewport-overlay.js";
import {
  createPanelRegistry,
  createPanelInstancePool,
  createSplitPaneHost,
} from "../src/workbench-dock.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => Object.fromEntries(map),
  };
}

// 1. #39 visualize payload parser + LQFP-100 pinout layout + fence tolerance
{
  const lqfpObj = {
    type: "pinout",
    package: "LQFP-100",
    title: "STM32F407VET6 LQFP-100",
    body_mm: 14,
    pitch_mm: 0.5,
    lead_span_mm: 16,
    land_pattern: true,
    pins: { 1: "PE2", 25: "PA0", 50: "PB12", 75: "PA15", 100: "VDD" },
  };
  const jsonText = JSON.stringify(lqfpObj);

  // Leading language prefix line ("JSON\n{...}"), lowercase "json\n{...}", inline "JSON {...}", nested ```json fence
  for (const variant of [
    jsonText,
    `JSON\n${jsonText}`,
    `json\r\n${jsonText}`,
    `JSON ${jsonText}`,
    "```json\n" + jsonText + "\n```",
    `\uFEFF  visualize\n${jsonText}  `,
  ]) {
    const parsed = parseVisualizePayload(variant);
    assert.equal(parsed.package, "LQFP-100");
    const norm = normalize(parsed);
    assert.equal(norm.type, "pinout");
  }

  // Inferred pinout when type omitted but package present
  assert.equal(normalize({ package: "LQFP-100" }).type, "pinout");

  // LQFP-100 layout: 100 pins, 25 per side, Pin 1 at top-left, landPattern=true
  const layout = buildPinoutLayout(lqfpObj);
  assert.equal(layout.spec.pinCount, 100);
  assert.equal(layout.spec.landPattern, true);
  assert.equal(layout.pins.length, 100);
  for (const side of ["left", "bottom", "right", "top"]) {
    assert.equal(layout.pins.filter((p) => p.side === side).length, 25, `Expected 25 pins on ${side}`);
  }
  assert.equal(layout.pins[0].num, 1);
  assert.equal(layout.pins[0].side, "left");
  assert.equal(layout.pins[0].name, "PE2");

  // Corrupt visualize payload MUST throw a clear error (never silently succeed)
  assert.throws(() => parseVisualizePayload("JSON\n{bad json"), /解析失败|Invalid visualize JSON/);
  assert.throws(() => parseVisualizePayload("[]"), /JSON 对象|JSON object/);
  assert.throws(() => parseVisualizePayload("   "), /为空|Empty/);

  // main.js agMd must match ```visualize json and 4-backtick ````visualize while NOT matching plain ```json
  const mainJs = read("src/main.js");
  assert.match(mainJs, /````\(\?:visualize\|kdock-viz\)/);
  assert.match(mainJs, /```\(\?:visualize\|kdock-viz\)\(\?:\[ \\t:\]\[\^\\n\]\*\)\?/);
}

// 2. #42 Single-currency billing formatter & fingerprint match status
{
  // Single CNY total
  const cny = formatSingleCurrencyCost({
    displayCurrency: "CNY",
    displayAmount: 0.082,
    displayComplete: true,
    hasUnconverted: false,
    breakdown: [{ currency: "CNY", amount: 0.082 }],
    matchStatus: "exact",
    manifestVersion: 3,
  });
  assert.equal(cny.text, "¥0.082");
  assert.ok(!cny.text.includes("$") && !cny.text.includes(" / "));

  // Single USD total
  const usd = formatSingleCurrencyCost({
    displayCurrency: "USD",
    displayAmount: 1.25,
    displayComplete: true,
    hasUnconverted: false,
    matchStatus: "wildcard",
    manifestVersion: 3,
  }, { isEnglish: true });
  assert.equal(usd.text, "$1.25");
  assert.ok(!usd.text.includes("¥") && !usd.text.includes(" / "));

  // Partial conversion: still SINGLE currency with partial note, NEVER "¥... / $..."
  const partial = formatSingleCurrencyCost({
    displayCurrency: "CNY",
    displayAmount: 0.45,
    displayComplete: false,
    hasUnconverted: true,
    breakdown: [{ currency: "CNY", amount: 0.45 }, { currency: "USD", amount: 0.08 }],
    matchStatus: "exact",
  });
  assert.match(partial.text, /^¥0\.450（含未换算）$/);
  assert.ok(!partial.text.includes("$") && !partial.text.includes(" / "));

  // Unconverted null amount -> explicit label, NEVER fabricated ¥0
  const unconv = formatSingleCurrencyCost({
    displayCurrency: "CNY",
    displayAmount: null,
    displayComplete: false,
    hasUnconverted: true,
    breakdown: [{ currency: "USD", amount: 0.08 }],
    matchStatus: "exact",
  });
  assert.equal(unconv.text, "暂无法换算");
  assert.ok(!unconv.text.includes("¥0") && !unconv.text.includes("$0"));

  // Unmatched model with usage -> "未定价" / "Unpriced", NEVER fabricated ¥0
  const unpricedZh = formatSingleCurrencyCost({
    displayCurrency: null,
    displayAmount: null,
    displayComplete: false,
    hasUnconverted: false,
    matchStatus: "unmatched",
  }, { hasUsage: true, isEnglish: false });
  assert.equal(unpricedZh.text, "未定价");
  assert.equal(unpricedZh.unpriced, true);

  const unpricedEn = formatSingleCurrencyCost({
    displayCurrency: "CNY",
    displayAmount: 0,
    displayComplete: true,
    hasUnconverted: false,
    breakdown: [],
    matchStatus: "unmatched",
  }, { hasUsage: true, isEnglish: true });
  assert.equal(unpricedEn.text, "Unpriced");

  // Legacy fallback with mixed cost_total MUST NEVER join with " / "
  const legacy = formatSingleCurrencyCost(null, {
    meta: { cost_total: { CNY: 0.12, USD: 0.05 } },
    prov: { pricing: { currency: "CNY" } },
  });
  assert.ok(legacy.text.startsWith("¥0.120") && !legacy.text.includes("$") && !legacy.text.includes(" / "));

  // Fingerprint match source formatting
  const fp = formatFingerprintSummary(
    { fingerprint: "DeepSeek-V3.2", matchStatus: "exact", manifestVersion: 5, modelId: "deepseek-chat" },
    {},
    { id: "ds" },
    { isEnglish: false },
  );
  assert.equal(fp.text, "DeepSeek-V3.2 · 精确匹配");
  assert.match(fp.title, /manifest v5/);
}

// 3. Monotonic auto-title merge (`title_version` / `title_manual`)
{
  const current = { id: "s1", title: "手动标题", title_version: 3, title_manual: true };
  // Stale lower title_version must not overwrite
  const afterStale = mergeSessionMeta(current, { id: "s1", title: "旧自动标题", title_version: 2, title_manual: false });
  assert.equal(afterStale.title, "手动标题");
  assert.equal(afterStale.title_version, 3);
  assert.equal(afterStale.title_manual, true);

  // Equal title_version non-manual must not clobber manual title
  const afterSameAuto = mergeSessionMeta(current, { id: "s1", title: "并发自动标题", title_version: 3, title_manual: false });
  assert.equal(afterSameAuto.title, "手动标题");
  assert.equal(afterSameAuto.title_manual, true);

  // Higher title_version updates cleanly
  const afterNewer = mergeSessionMeta(current, { id: "s1", title: "新标题", title_version: 4, title_manual: true });
  assert.equal(afterNewer.title, "新标题");
  assert.equal(afterNewer.title_version, 4);

  // Session list refresh protects against stale snapshot
  const mergedList = mergeSessionList(
    [{ id: "s1", title: "新标题", title_version: 4, title_manual: true }],
    [{ id: "s1", title: "旧标题", title_version: 1, title_manual: false }],
    afterNewer,
  );
  assert.equal(mergedList[0].title, "新标题");
  assert.equal(mergedList[0].title_version, 4);
}

// 4. REQ-04/05 Session status indicator: persisted lastReadTurnId & ZERO green ✓ resurrection
{
  const store = makeMemoryStorage();
  const status = createSessionStatus(() => store);
  // Watching session s1 when turn t1 finishes -> NOT unread, and switching away (active=false) MUST return ""
  status.start("s1");
  status.finish("s1", false, true, "t1");
  assert.equal(status.indicator("s1", { active: true }), "");
  assert.equal(status.indicator("s1", { active: false }), "", "Tab switch must NOT resurrect a green complete checkmark");

  // Re-emitting same already-read turnId t1 while not watching must NOT raise unread
  status.finish("s1", false, false, "t1");
  assert.equal(status.indicator("s1", { active: false }), "");

  // New turn t2 finishing while not watching raises unread dot
  status.finish("s1", false, false, "t2");
  assert.equal(status.indicator("s1", { active: false }), "unread");

  // Viewing s1 at t2 clears unread & persists lastReadTurnId across reload
  status.viewed("s1", "t2");
  assert.equal(status.indicator("s1", { active: false }), "");
  const reloaded = createSessionStatus(() => store);
  assert.equal(reloaded.indicator("s1", { active: false }), "");
  assert.equal(reloaded.lastReadTurn.get("s1"), "t2");
  reloaded.finish("s1", false, false, "t2");
  assert.equal(reloaded.indicator("s1", { active: false }), "");

  const statusSrc = read("src/agent-session-status.js");
  assert.doesNotMatch(statusSrc, /m2\.5 8\.5 3\.5 3\.4 7\.5-8/, "Green checkmark SVG path must be removed");
}

// 5. Code-parser style live composer tokenizer (Agent + Talk)
{
  const sample = "/compact 请 @总负责猫猫 检查 src/agent-visualize.js 和 D:\\KDock\\index.html，参考 https://example.com/a?x=1 及 `LQFP-100` (REQ-03 #39 POST)";
  const tokens = tokenizeComposerInput(sample);
  assert.equal(tokens.map((t) => t.text).join(""), sample, "Tokens must reconstruct exact source string");
  const byType = (type) => tokens.filter((t) => t.type === type).map((t) => t.text);
  assert.deepEqual(byType("slash"), ["/compact"]);
  assert.deepEqual(byType("mention"), ["@总负责猫猫"]);
  assert.ok(byType("path").includes("src/agent-visualize.js"));
  assert.ok(byType("path").includes("D:\\KDock\\index.html"));
  assert.deepEqual(byType("url"), ["https://example.com/a?x=1"]);
  assert.deepEqual(byType("code"), ["`LQFP-100`"]);
  for (const kw of ["REQ-03", "#39", "POST"]) {
    assert.ok(byType("keyword").includes(kw), `Expected keyword token ${kw}`);
  }
}

// 6. OpenCode flat '+' SplitPaneHost peer composition & autoOpen dismissal respect
{
  const store = makeMemoryStorage();
  const reg = createPanelRegistry();
  for (const id of ["skills", "git", "terminal", "browser"]) {
    reg.register(id, { label: id, defaultSlot: "right", singleton: true });
  }
  const host = createSplitPaneHost({
    id: "test-agent-inspector",
    registry: reg,
    pool: createPanelInstancePool(reg),
    storage: store,
    storageKey: "test_split_host",
  });
  host.addComponent("skills");
  host.addComponent("git");
  assert.deepEqual(host.getState().panels.map((p) => p.id), ["skills", "git"]);
  assert.equal(host.getState().activeId, "git");
  host.removeComponent("git", { byUser: true });
  assert.equal(host.getState().activeId, "skills");
  assert.equal(host.autoOpen("git").opened, false, "autoOpen must respect user dismissal");
  host.addComponent("git", { fromUser: true });
  assert.equal(host.getState().activeId, "git");
}

// 7. V5 Wave 2 structural assertions (REQ-03/04/06/12)
{
  const html = read("index.html");
  const talkJs = read("src/agent-talk.js");
  const talkCss = read("src/agent-talk.css");
  const helpJs = read("src/help-content.js");
  assert.doesNotMatch(html, /id="ag-artifacts"/, "REQ-03: #ag-artifacts button must be removed from composer");
  assert.match(html, /class="agctl agctl-model agctl-model-unified"/, "REQ-03: unified model + reasoning selector");
  assert.doesNotMatch(html, /等待 Agent 打开页面/, "REQ-12: giant browser placeholder card must be removed");
  assert.match(talkJs, /<dialog id="talk-invite-dialog"/, "REQ-06: Talk invite must use modal dialog");
  assert.match(talkJs, /data-invite-kind="public"[\s\S]*?data-invite-kind="private"/, "REQ-06: distinguish public vs private invite");
  assert.match(talkCss, /#talk-space:not\(\.show-shelf\):is\([^)]*\[data-in-room="1"\][^)]*\) #talk-shelf\s*\{[^}]*display:\s*none/,
    "In-room shelf must start collapsed");
  assert.match(talkCss, /#talk-space\s*\{[^}]*display:\s*flex/, "Room layout must reserve space for the shelf");
  assert.match(talkCss, /#talk-space\.show-shelf #talk-shelf\s*\{[^}]*flex-basis:/, "Expanded shelf must push the room pane");
  assert.doesNotMatch(talkCss, /#talk-shelf\s*\{[^}]*position:\s*(?:absolute|fixed)/, "Shelf must stay in normal flow");
  assert.match(helpJs, /公共多人加入[\s\S]*?单人专属直连[\s\S]*?离线成员重新连接/, "REQ-06: help-agent-talk must document invite modes and reconnect");
}

// 8. V5 #359 Agent Talk readability, safe lightweight Markdown, slim member rows & viewport-overlay ⋯ menu
{
  const mdInput = [
    "@前端开发猫猫 请看 **核心结论** 与 `src/agent-talk.js`：",
    "- 第一项：**加粗项** 和 [文档](https://example.com/doc)",
    "- 恶意注入：<img src=x onerror=alert(1)> 与 [危险](javascript:alert(1))",
    "",
    "```js",
    "const x = '**not bold**';",
    "```",
  ].join("\n");
  const blocks = parseTalkMarkdown(mdInput, [[0, 7, 3]]);
  assert.equal(blocks.length, 3, "Expected paragraph + list + fenced code block");
  assert.equal(blocks[0].type, "paragraph");
  assert.equal(blocks[0].lines[0][0].type, "mention");
  assert.equal(blocks[0].lines[0][0].id, 3);
  assert.ok(blocks[0].lines[0].some((t) => t.type === "strong" && t.children[0].value === "核心结论"));
  assert.ok(blocks[0].lines[0].some((t) => t.type === "code" && t.value === "src/agent-talk.js"));

  assert.equal(blocks[1].type, "list");
  assert.equal(blocks[1].ordered, false);
  assert.equal(blocks[1].items.length, 2);
  assert.ok(blocks[1].items[0].tokens.some((t) => t.type === "link" && t.href === "https://example.com/doc"));
  // Raw HTML and javascript: links MUST stay inert plain text tokens
  assert.ok(!blocks[1].items[1].tokens.some((t) => t.type === "link"), "javascript: URL must NOT become a link");
  const xssText = blocks[1].items[1].tokens.map((t) => t.value || "").join("");
  assert.ok(xssText.includes("<img src=x onerror=alert(1)>"), "HTML must stay literal text");

  assert.equal(blocks[2].type, "code");
  assert.equal(blocks[2].lang, "js");
  assert.equal(blocks[2].code, "const x = '**not bold**';");

  // Unmatched ** stays literal without swallowing text
  const unmatched = parseTalkMarkdown("2 ** 3 未闭合");
  assert.equal(unmatched[0].lines[0].map((t) => t.value).join(""), "2 ** 3 未闭合");

  // Member menu integrates viewport-overlay.js & supports host rename + model ask
  const menuJs = read("src/agent-talk-menu.js");
  const talkJs = read("src/agent-talk.js");
  const talkCss = read("src/agent-talk.css");
  assert.match(menuJs, /from "\.\/viewport-overlay\.js"/, "agent-talk-menu.js must reuse viewport-overlay.js");
  assert.match(talkJs, /talk-row-more/, "Member row must consolidate secondary actions behind ⋯ menu");
  assert.match(talkJs, /talk-status-dot/, "Member row must render semantic status dot");
  assert.match(talkJs, /highlightJoinedMembers/, "Joining a new member must highlight and scroll to the row");
  assert.match(talkCss, /:root\[data-glass="1"\] #talk-root #talk-feed/, "Glass mode must provide steady reading surface on #talk-feed");

  const modelMenu = buildMemberMenuItems({
    member: { id: 2, name: "Bot", kind: "model" },
    present: true,
    isHostView: true,
    showAsk: true,
    canAsk: true,
    canRename: true,
    canRemove: true,
  });
  assert.ok(modelMenu.some((i) => i.id === "ask" && !i.disabled));
  assert.ok(modelMenu.some((i) => i.id === "rename"));
  assert.ok(modelMenu.some((i) => i.id === "remove" && i.danger));
}

// 9. Track 2B R2 regressions: cross-session rename, usage/tooltip isolation, turn read/unread chain,
//    horizontal viewport-overlay clamping, and known-member slash mention highlighting (#417)
{
  // CR #409-1: Session A rename resolves after user switches to Session B -> never pollutes B
  const sessA = { id: "sA", title: "Old A", title_version: 2, title_manual: false };
  const sessB = { id: "sB", title: "Active B", title_version: 1, title_manual: false };
  const afterSwitch = applySessionRenameResult({
    sessions: [sessA, sessB],
    activeMeta: sessB,
    targetId: "sA",
    title: "Renamed A",
    response: { title: "Renamed A", title_version: 3, title_manual: true },
  });
  assert.equal(afterSwitch.activeMeta.id, "sB");
  assert.equal(afterSwitch.activeMeta.title, "Active B", "Switching to B must not be polluted by A rename response");
  assert.equal(afterSwitch.sessions.find((s) => s.id === "sA").title, "Renamed A");
  assert.equal(afterSwitch.sessions.find((s) => s.id === "sA").title_version, 3);

  // Same session out-of-order responses: v5 arrives first, late v4 must NOT overwrite v5
  const v5 = applySessionRenameResult({
    sessions: [sessA],
    activeMeta: sessA,
    targetId: "sA",
    title: "Title v5",
    response: { title: "Title v5", title_version: 5, title_manual: true },
  });
  const lateV4 = applySessionRenameResult({
    sessions: v5.sessions,
    activeMeta: v5.activeMeta,
    targetId: "sA",
    title: "Stale v4",
    response: { title: "Stale v4", title_version: 4, title_manual: true },
  });
  assert.equal(lateV4.activeMeta.title, "Title v5");
  assert.equal(lateV4.activeMeta.title_version, 5);

  // CR #409-2 + QA1 #411-3: usage event for Session B must NOT inherit Session A's breakdown/fingerprint
  const summaryA = {
    displayCurrency: "CNY",
    displayAmount: 0.25,
    breakdown: [{ currency: "CNY", amount: 0.25 }, { currency: "USD", amount: 0.05 }],
    fingerprint: "deepseek-v3.2",
    matchStatus: "exact",
    manifestVersion: 5,
  };
  const mergedB = mergeUsageSummary(summaryA, "sA", "sB", {
    session: "sB",
    displayCurrency: "CNY",
    displayAmount: 0,
    matchStatus: "unmatched",
  });
  assert.equal(mergedB.summaryFor, "sB");
  assert.deepEqual(mergedB.summary.breakdown, [], "Session B must NOT inherit Session A breakdown");
  assert.equal(mergedB.summary.fingerprint, "", "Session B must NOT inherit Session A fingerprint");
  const costB = formatSingleCurrencyCost(mergedB.summary, { isEnglish: false, hasUsage: true });
  assert.equal(costB.text, "未定价", "Unmatched Session B must show 未定价, NEVER ¥0.00");

  // Single-currency tooltip must NOT leak foreign $ amount when displayCurrency is CNY
  const partialCny = formatSingleCurrencyCost({
    displayCurrency: "CNY",
    displayAmount: 0.12,
    displayComplete: false,
    hasUnconverted: true,
    breakdown: [{ currency: "CNY", amount: 0.12 }, { currency: "USD", amount: 0.08 }],
  }, { isEnglish: false, hasUsage: true });
  assert.ok(partialCny.text.includes("¥0.12") && !partialCny.text.includes("$"));
  assert.ok(!partialCny.title.includes("$"), `Tooltip must not leak foreign currency: ${partialCny.title}`);

  // CR #409-3 + QA1 #411-4: no-id done replay does not re-trigger unread, while new start+finish DOES
  const stStore = makeMemoryStorage();
  const st = createSessionStatus(() => stStore);
  st.start("s1");
  st.finish("s1", false, false, null);
  assert.equal(st.indicator("s1", {}), "unread");
  st.viewed("s1", "1:1000");
  assert.equal(st.indicator("s1", {}), "");
  // Replaying same done without a new start must stay read
  st.finish("s1", false, false, null);
  assert.equal(st.indicator("s1", {}), "", "Replaying same no-id done must not re-illuminate unread");
  // Next real turn (start -> finish) MUST raise unread
  st.start("s1");
  st.finish("s1", false, false, null);
  assert.equal(st.indicator("s1", {}), "unread", "Next real turn without turnId must raise unread");

  // Explicit turnId followed by viewed with computed marker -> replayed explicit turnId stays read
  st.finish("s2", false, false, "turn-42");
  assert.equal(st.indicator("s2", {}), "unread");
  st.viewed("s2", "2:2000");
  assert.equal(st.indicator("s2", {}), "");
  st.finish("s2", false, false, "turn-42");
  assert.equal(st.indicator("s2", {}), "", "Replayed turn-42 must stay read after viewed");

  // CR #409-5: computeOverlayRect horizontal left/right clamping & auto-flip
  const railLeft = computeOverlayRect({
    anchorRect: { left: 860, right: 888, top: 40, bottom: 52, width: 28, height: 12 },
    overlaySize: { width: 260, height: 300 },
    viewport: { width: 900, height: 600, safeTop: 38, safeBottom: 24 },
    preferredSide: "left",
    preferredAlign: "center",
    gap: 10,
    margin: 8,
  });
  assert.equal(railLeft.side, "left");
  assert.ok(railLeft.left >= 8 && railLeft.left + railLeft.width <= 850);
  assert.ok(railLeft.top >= 38 && railLeft.top + railLeft.height <= 576);

  const railFlip = computeOverlayRect({
    anchorRect: { left: 20, right: 48, top: 540, bottom: 552, width: 28, height: 12 },
    overlaySize: { width: 240, height: 260 },
    viewport: { width: 900, height: 600, safeTop: 38, safeBottom: 24 },
    preferredSide: "left",
    preferredAlign: "center",
    gap: 10,
    margin: 8,
  });
  assert.equal(railFlip.side, "right", "Must auto-flip to right when left side is insufficient");
  assert.ok(railFlip.top >= 38 && railFlip.top + railFlip.height <= 576);

  // #417: Known-member longest-prefix mention matching (with `/`, same prefix, and unknown non-coloring)
  const known = ["UI", "UI/UX龙娘", "前端开发猫猫", "Test CLI"];
  const tokKnown = tokenizeComposerInput("@UI/UX龙娘 和 @UI 请看 @UI/未知 与 @不存在的人", { knownMentions: known });
  const mentionTokens = tokKnown.filter((t) => t.type === "mention").map((t) => t.text);
  assert.deepEqual(mentionTokens, ["@UI/UX龙娘", "@UI"], "Known full slash name & exact prefix must match; unknown must NOT half-color");
  assert.equal(tokKnown.map((t) => t.text).join(""), "@UI/UX龙娘 和 @UI 请看 @UI/未知 与 @不存在的人");

  const mdBlocks = parseTalkMarkdown("@UI/UX龙娘 复核通过，@UI/未知 与 @陌生人 保持纯文本", [], {
    members: [{ id: 11, name: "UI/UX龙娘" }, { id: 12, name: "UI" }],
  });
  const mdMentions = mdBlocks[0].lines[0].filter((t) => t.type === "mention");
  assert.deepEqual(mdMentions.map((m) => [m.id, m.raw]), [[11, "@UI/UX龙娘"]]);

  // R3-1/2: sid+pid binding, immediate P->Q & A->B invalidation, hang/fail/out-of-order summary vs usage
  const keyAP = makeSummaryKey("sA", "p1");
  const keyAQ = makeSummaryKey("sA", "p2");
  assert.equal(keyAP, "sA::p1");
  assert.notEqual(keyAP, keyAQ);

  // Same session sA switching provider p1 -> p2 MUST NOT inherit p1 breakdown/fingerprint
  const mergedSameSessQ = mergeUsageSummary(summaryA, keyAP, "sA", {
    session: "sA",
    providerId: "p2",
    displayCurrency: "USD",
    displayAmount: 0.04,
    matchStatus: "exact",
  }, "p2");
  assert.equal(mergedSameSessQ.changed, true);
  assert.equal(mergedSameSessQ.summaryFor, keyAQ);
  assert.deepEqual(mergedSameSessQ.summary.breakdown, [], "Provider Q must NOT inherit Provider P breakdown");
  assert.equal(mergedSameSessQ.summary.fingerprint, "", "Provider Q must NOT inherit Provider P fingerprint");

  // Stale cross-provider usage (p1 arriving while active is p2) MUST be ignored
  const ignoredStaleP = mergeUsageSummary(mergedSameSessQ.summary, keyAQ, "sA", {
    session: "sA",
    providerId: "p1",
    displayCurrency: "CNY",
    displayAmount: 9.99,
    fingerprint: "stale-p1",
  }, "p2");
  assert.equal(ignoredStaleP.changed, false);
  assert.equal(ignoredStaleP.summary.displayAmount, 0.04);

  // Headless createAgentInfoPanel race test: P->Q hang, newer usage beating slow summary, A->B failure
  const prevDocument = globalThis.document;
  const infoNode = { innerHTML: "", querySelector: () => null };
  const ctxNode = { innerHTML: "" };
  globalThis.document = {
    getElementById: (id) => (id === "ag-info" ? infoNode : id === "ag-ctx" ? ctxNode : null),
  };
  try {
    let curMeta = { id: "sA", provider_id: "p1", workspace: "D:/repo", cost_total: { CNY: 0.128 }, model_fingerprint: "fp-p1", fingerprint_provider: "p1" };
    let curCfg = {
      activeId: "p1",
      providers: [
        { id: "p1", name: "Prov P", model: "model-p", context_window: 131072, max_output_tokens: 8192 },
        { id: "p2", name: "Prov Q", model: "model-q", context_window: 65536, max_output_tokens: 4096 },
      ],
    };
    let summaryMode = "normal";
    let breakdownMode = "normal";
    let resolveSlowSummary = null;
    const panel = createAgentInfoPanel({
      invoke: async (cmd) => {
        if (cmd === "agent_model_summary") {
          if (summaryMode === "fail") throw new Error("summary boom");
          if (summaryMode === "slow") {
            return new Promise((resolve) => { resolveSlowSummary = resolve; });
          }
          return { displayCurrency: "CNY", displayAmount: 0.128, displayComplete: true, fingerprint: "fp-p1", matchStatus: "exact" };
        }
        if (cmd === "agent_context_breakdown") {
          if (breakdownMode === "fail") throw new Error("ctx boom");
          if (breakdownMode === "hang") return new Promise(() => {});
          return { used: 12000, free: 100000, budget: 112000, system: 2000, tools: 3000, summary: 0, user: 3000, assistant: 4000, tool: 0, mcpTool: 0 };
        }
        return null;
      },
      toast: () => {},
      en: (s) => s,
      escapeHtml: (s) => String(s ?? ""),
      getMeta: () => curMeta,
      getCfg: () => curCfg,
      getLang: () => "zh",
      getSpeed: () => ({}),
      fmtTps: () => "",
      reasoningName: (v) => v,
      openSession: async () => {},
      loadToolDescriptions: async () => ({}),
    });

    await panel.refreshModelSummary();
    await panel.refreshBreakdown();
    assert.ok(infoNode.innerHTML.includes("¥0.128") && infoNode.innerHTML.includes("fp-p1"));
    assert.ok(ctxNode.innerHTML.includes("12.0K") || ctxNode.innerHTML.includes("12K"));

    // R4: Partial provider switch failure (global activeId becomes p2, session stays p1):
    // subsequent p1 usage MUST still be accepted under sA::p1 while p2 usage is ignored.
    curCfg = { ...curCfg, activeId: "p2" };
    panel.onUsageEvent({
      session: "sA",
      providerId: "p1",
      displayCurrency: "CNY",
      displayAmount: 0.222,
      fingerprint: "fp-p1-after-reject",
      matchStatus: "exact",
    });
    assert.ok(infoNode.innerHTML.includes("¥0.222") && infoNode.innerHTML.includes("fp-p1-after-reject"), "Session staying on P after partial switch failure must still record P usage");
    panel.onUsageEvent({
      session: "sA",
      providerId: "p2",
      displayCurrency: "USD",
      displayAmount: 9.99,
      fingerprint: "fp-p2-wrong",
      matchStatus: "exact",
    });
    assert.ok(!infoNode.innerHTML.includes("$9.99") && !infoNode.innerHTML.includes("fp-p2-wrong"), "Mismatched Q usage must not overwrite session staying on P");
    curCfg = { ...curCfg, activeId: "p1" };

    // Verify cleared fingerprint_family / fingerprint_family_source on true switch leaves no old family in tooltip
    const cleanFp = formatFingerprintSummary(
      { fingerprint: "GPT-5-Mini", matchStatus: "wildcard", modelId: "gpt-5-mini", manifestVersion: 4 },
      { model_fingerprint: "", fingerprint_provider: "p2", fingerprint_family: "", fingerprint_family_source: "" },
      { id: "p2", model: "gpt-5-mini" },
      { isEnglish: false },
    );
    assert.ok(!cleanFp.title.includes("deepseek"), `Cleared family must not leak old family into tooltip: ${cleanFp.title}`);

    // Switch same session sA from p1 -> p2 while summary is slow and breakdown hangs
    summaryMode = "slow";
    breakdownMode = "hang";
    curMeta = { ...curMeta, provider_id: "p2" };
    curCfg = { ...curCfg, activeId: "p2" };
    panel.invalidateSnapshot();
    const slowSummaryPromise = panel.refreshModelSummary();
    void panel.refreshBreakdown();
    assert.ok(!infoNode.innerHTML.includes("¥0.128") && !infoNode.innerHTML.includes("fp-p1"), "P->Q switch must immediately clear old P amount & fingerprint even while Q hangs");
    assert.ok(ctxNode.innerHTML.includes("读取中…") && !ctxNode.innerHTML.includes("12K"), "P->Q switch must immediately clear old #ag-ctx");

    // Newer usage arrives for Q BEFORE the earlier slow summary RPC resolves
    panel.onUsageEvent({
      session: "sA",
      providerId: "p2",
      displayCurrency: "USD",
      displayAmount: 0.088,
      fingerprint: "fp-q-live",
      matchStatus: "exact",
    });
    assert.ok(infoNode.innerHTML.includes("$0.088") && infoNode.innerHTML.includes("fp-q-live"));
    // Earlier slow summary now resolves with stale values -> MUST NOT overwrite newer usage!
    resolveSlowSummary?.({ displayCurrency: "USD", displayAmount: 0.011, displayComplete: true, fingerprint: "fp-q-stale", matchStatus: "exact" });
    await slowSummaryPromise;
    assert.ok(infoNode.innerHTML.includes("$0.088") && infoNode.innerHTML.includes("fp-q-live"), "Stale earlier summary must not overwrite newer usage");
    assert.ok(!infoNode.innerHTML.includes("$0.011") && !infoNode.innerHTML.includes("fp-q-stale"));

    // Switch session sA -> sB while sB's summary & breakdown BOTH reject/fail
    summaryMode = "fail";
    breakdownMode = "fail";
    curMeta = { id: "sB", provider_id: "p2", workspace: "D:/repo", cost_total: { USD: 0.99 }, model_fingerprint: "fp-old-b", fingerprint_provider: "p2" };
    panel.invalidateSnapshot();
    await panel.refreshModelSummary();
    await panel.refreshBreakdown();
    assert.ok(!infoNode.innerHTML.includes("$0.088") && !infoNode.innerHTML.includes("fp-q-live"), "A->B failure must not leak Session A summary");
    assert.ok(ctxNode.innerHTML.includes("读取中…"), "A->B breakdown failure must keep #ag-ctx cleared");
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }

  // R3-3: Reload + no-id `done` deduplication (persisted pre-reload run token must NEVER collide with post-reload turn 1)
  const reloadStore = makeMemoryStorage();
  const stBeforeReload = createSessionStatus(() => reloadStore);
  stBeforeReload.start("s-reload");
  stBeforeReload.finish("s-reload", false, false, null);
  assert.equal(stBeforeReload.indicator("s-reload", {}), "unread");
  stBeforeReload.viewed("s-reload", null);
  assert.equal(stBeforeReload.indicator("s-reload", {}), "");

  const stAfterReload = createSessionStatus(() => reloadStore);
  // Stray replayed no-id done after reload without a new start stays read
  stAfterReload.finish("s-reload", false, false, null);
  assert.equal(stAfterReload.indicator("s-reload", {}), "", "Stray post-reload no-id done replay must stay read");
  // Brand-new real turn after reload MUST raise unread (no run:1 collision!)
  stAfterReload.start("s-reload");
  stAfterReload.finish("s-reload", false, false, null);
  assert.equal(stAfterReload.indicator("s-reload", {}), "unread", "First real turn after reload must NOT collide with pre-reload persisted run token");
  stAfterReload.viewed("s-reload", "4:4000");
  assert.equal(stAfterReload.indicator("s-reload", {}), "");
  stAfterReload.finish("s-reload", false, false, null);
  assert.equal(stAfterReload.indicator("s-reload", {}), "", "In-session replay after post-reload view stays read");
}

console.log(JSON.stringify({ ok: true, suite: "v5-wave2-agent-talk", checks: 10 }));
