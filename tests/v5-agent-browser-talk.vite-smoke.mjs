import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";

const executablePath = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
if (!executablePath) throw new Error("Microsoft Edge was not found");

const server = await createServer({
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  logLevel: "error",
});
let browser;

try {
  await server.listen();
  const baseUrl = `http://127.0.0.1:${server.httpServer.address().port}/`;
  browser = await chromium.launch({ headless: true, executablePath });

  const page = await browser.newPage({ viewport: { width: 1366, height: 860 }, reducedMotion: "reduce" });
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.setDefaultTimeout(12000);

  await mockDesktop(page, { mode: "dark", atmosphere: "none" }, "zh");
  await page.addInitScript(() => {
    const b = window.__TAURI_INTERNALS__;
    const orig = b.invoke;
    const fence = "`".repeat(3);
    const lqfpPayload = JSON.stringify({
      type: "pinout",
      package: "LQFP-100",
      title: "STM32F407VET6 LQFP-100",
      body_mm: 14,
      pitch_mm: 0.5,
      lead_span_mm: 16,
      land_pattern: true,
      pins: { 1: "PE2", 25: "PA0", 50: "PB12", 75: "PA15", 100: "VDD" },
    });
    const assistantMsg = [
      "下面是 LQFP-100 封装引脚图：",
      `${fence}visualize json`,
      "JSON",
      lqfpPayload,
      fence,
      "下面是异常可视化配置验证：",
      `${fence}visualize`,
      "JSON",
      "{bad_json_missing_quote: 1",
      fence,
      "下面是普通 JSON 代码块（不得误拦截）：",
      `${fence}json`,
      '{"plain": true, "keep": "pre"}',
      fence,
    ].join("\n");

    window.__activeProvider = "ds";
    window.__v5SummaryByProvider = {
      ds: {
        displayCurrency: "CNY",
        displayAmount: 0.128,
        displayComplete: true,
        hasUnconverted: false,
        breakdown: [{ currency: "CNY", amount: 0.128 }],
        manifestVersion: 4,
        matchStatus: "exact",
        modelId: "deepseek-chat",
        fingerprint: "DeepSeek-V3.2",
      },
      alt: {
        displayCurrency: "USD",
        displayAmount: 0.042,
        displayComplete: true,
        hasUnconverted: false,
        breakdown: [{ currency: "USD", amount: 0.042 }],
        manifestVersion: 4,
        matchStatus: "wildcard",
        modelId: "gpt-5-mini",
        fingerprint: "GPT-5-Mini",
      },
    };
    window.__v5Summary = { ...window.__v5SummaryByProvider.ds };

    const sessions = [
      {
        id: "s-main",
        title: "Wave 2 验证会话",
        title_version: 2,
        title_manual: true,
        ws: "default",
        workspace: "D:/KDock/KDock",
        provider_id: "ds",
        fingerprint_system: "fp-mock",
        fingerprint_model: "deepseek-flash",
        fingerprint_provider: "ds",
        fingerprint_family: "deepseek-v3",
        fingerprint_family_source: "manifest",
        total_prompt: 12000,
        total_completion: 2400,
        last_tokens: 14400,
        updated: Date.now(),
      },
      {
        id: "s-second",
        title: "次会话隔离验证",
        title_version: 1,
        title_manual: false,
        ws: "default",
        workspace: "D:/KDock/KDock",
        provider_id: "ds",
        total_prompt: 0,
        total_completion: 0,
        last_tokens: 0,
        updated: Date.now() - 5000,
      },
    ];
    const eventsBySession = {
      "s-main": [
        { type: "user", text: "画一个 LQFP-100 引脚分布图", ts: 1000 },
        { type: "tool_call", id: "t1", name: "workspace_read", args: { path: "chip.md" }, ts: 1100 },
        { type: "tool_result", id: "t1", name: "workspace_read", ok: true, text: "OK", ts: 1200 },
        { type: "assistant", reasoning: "先检查 LQFP-100 封装尺寸与四边引脚分布。", text: assistantMsg, model: "deepseek-chat", ts: 2000 },
        { type: "user", text: "补充第二个用户轮次用于检查顶部与底部锚点悬浮不裁切", ts: 3000 },
        { type: "assistant", text: "已确认底部锚点就绪。", model: "deepseek-chat", ts: 3500 },
      ],
      "s-second": [
        { type: "user", text: "第二会话独立消息", ts: 4000 },
        { type: "assistant", text: "第二会话回复", model: "deepseek-chat", ts: 4100 },
      ],
    };

    const talkRoom = {
      roomId: "room-v5",
      topic: "V5 联调讨论室",
      project: "D:/KDock/KDock",
      revision: 1,
      last: 1,
      errors: [],
      memory: "",
      memoryVersion: 0,
      members: [
        { id: 1, name: "Kyin", kind: "host", online: true },
        { id: 2, name: "后端龙娘", kind: "agent", online: true, status: "waiting", direct: true, waiting: true },
        { id: 3, name: "离线猫猫", kind: "agent", online: false, status: "offline", direct: true, canResume: true },
        { id: 11, name: "UI/UX龙娘", kind: "agent", online: true, status: "idle", direct: true },
        { id: 12, name: "UI", kind: "agent", online: true, status: "idle", direct: true },
      ],
      messages: [
        {
          id: 1,
          author: 2,
          name: "后端龙娘",
          kind: "agent",
          time: Date.now(),
          text: "@Kyin **已就绪**，请 @UI/UX龙娘 核对 `src/agent-talk.js`（勿误染 @UI/未知 与 @陌生人）：\n- 第一项：支持 **加粗** 与行内代码\n- 防注入：<img src=x onerror=window.__talkXss=1> [坏链](javascript:alert(1))\n\n```js\nconst ready = true;\n```",
          mentionSpans: [[0, 5, 1]],
        },
      ],
    };
    window.__talkRoom = talkRoom;

    const eventHandlers = new Map();
    window.__emitTauriEvent = (event, payload) => {
      for (const id of eventHandlers.get(event) || []) {
        b.runCallback(id, { event, payload });
      }
    };
    window.__v5SummaryMode = "normal";
    window.__v5BreakdownMode = "normal";
    window.__v5SessionSetProviderFail = null;
    window.__v5CompactCalls = 0;
    window.__v5SendCalls = [];
    window.__v5SendQueuedNext = false;
    window.__v5StopPendingSession = null;
    window.__v5PendingSummaryResolvers = [];
    window.__v5PendingBreakdownResolvers = [];
    const breakdownByProvider = {
      ds: { used: 12000, free: 100000, budget: 112000, system: 2000, tools: 3000, summary: 0, user: 3000, assistant: 4000, tool: 0, mcpTool: 0, systemGuidance: 500, systemSkills: 500 },
      alt: { used: 4500, free: 90000, budget: 94500, system: 1000, tools: 1000, summary: 0, user: 1000, assistant: 1500, tool: 0, mcpTool: 0, systemGuidance: 200, systemSkills: 300 },
    };

    b.invoke = async (cmd, args) => {
      if (cmd === "plugin:event|listen" && args?.event && args?.handler != null) {
        if (!eventHandlers.has(args.event)) eventHandlers.set(args.event, []);
        eventHandlers.get(args.event).push(args.handler);
      }
      if (cmd === "agent_config_get") {
        return {
          activeId: window.__activeProvider,
          providers: [
            {
              id: "ds",
              name: "DeepSeek 官方",
              model: "deepseek-chat",
              endpoint: "https://api.deepseek.com",
              context_window: 131072,
              max_output_tokens: 8192,
              reasoning_efforts: ["low", "medium", "high"],
              reasoning_effort: "medium",
            },
            {
              id: "alt",
              name: "OpenAI 备选",
              model: "gpt-5-mini",
              endpoint: "https://api.openai.com",
              context_window: 128000,
              max_output_tokens: 8192,
              reasoning_efforts: ["low", "medium", "high"],
              reasoning_effort: "low",
            },
          ],
          secrets: ["ds", "alt"],
        };
      }
      if (cmd === "agent_provider_set_active") {
        window.__activeProvider = args.id;
        if (!window.__v5SessionSetProviderFail) {
          window.__v5Summary = { ...(window.__v5SummaryByProvider[args.id] || window.__v5Summary) };
        }
        return { ok: true };
      }
      if (cmd === "agent_session_set_provider") {
        if (window.__v5SessionSetProviderFail) {
          throw new Error(String(window.__v5SessionSetProviderFail));
        }
        const s = sessions.find((x) => x.id === args.id);
        if (s) s.provider_id = args.providerId;
        window.__v5Summary = { ...(window.__v5SummaryByProvider[args.providerId] || window.__v5Summary) };
        return { provider: args.providerId, model: args.providerId === "alt" ? "gpt-5-mini" : "deepseek-chat", reasoning_effort: "" };
      }
      if (cmd === "agent_compact") {
        window.__v5CompactCalls += 1;
        return { note: "compacted" };
      }
      if (cmd === "agent_send") {
        const queued = Boolean(window.__v5SendQueuedNext);
        window.__v5SendQueuedNext = false;
        window.__v5SendCalls.push({
          sessionId: args?.sessionId || "",
          text: args?.text || "",
          providerId: args?.providerId ?? null,
          queued,
        });
        return queued ? { queued: true } : { ok: true };
      }
      if (cmd === "agent_stop") {
        window.__v5StopPendingSession = args?.session || "";
        return { ok: true };
      }
      if (cmd === "agent_sessions") return sessions;
      if (cmd === "agent_session_load") {
        const s = sessions.find((x) => x.id === args.id) || sessions[0];
        return { meta: { ...s }, events: eventsBySession[s.id] || [] };
      }
      if (cmd === "agent_fingerprint_registry") {
        const r = args.request;
        const state = window.fpMock ||= {calls:[],source:"builtin"};
        state.calls.push(r.op);
        if (r.op==="lookup") {
          const status = state.source==="local" ? "exact" : state.source==="official" ? "family" : "unknown";
          return {status, name:status==="exact" ? "Mock V1" : "", family:status==="family" ? "Mock" : ""};
        }
        if (r.op==="import") {
          if (!JSON.parse(r.json).checkpoint_mappings) throw Error("invalid");
          state.source="local";
        }
        if (r.op==="reset") state.source="builtin";
        if (r.op==="sync") {
          if (state.offline) throw Error("offline");
          state.source="official";
        }
        return {version:1,builtinCount:123,overlayCount:state.source==="builtin"?0:1,source:state.source,updatedAt:"2026-01-01"};
      }
      if (cmd === "agent_model_summary") {
        if (window.__v5SummaryMode === "fail") throw new Error("mock summary error");
        if (window.__v5SummaryMode === "slow") {
          return new Promise((resolve) => { window.__v5PendingSummaryResolvers.push(resolve); });
        }
        return { ...window.__v5Summary };
      }
      if (cmd === "agent_context_breakdown") {
        if (window.__v5BreakdownMode === "fail") throw new Error("mock breakdown error");
        if (window.__v5BreakdownMode === "slow") {
          return new Promise((resolve) => { window.__v5PendingBreakdownResolvers.push(resolve); });
        }
        const sess = sessions.find((x) => x.id === args?.sessionId);
        const pid = sess?.provider_id || window.__activeProvider;
        return { ...(breakdownByProvider[pid] || breakdownByProvider.ds) };
      }
      if (cmd === "workspace_git") return { repo: true, branch: "opt/frontend-ui", dirty: 2, head: "239fdd0", path: "D:/KDock/KDock" };
      if (cmd === "inspector_diff") return { repo: true, patch: "", untracked: ["README.md"], truncated: false };
      if (cmd === "agent_talk") {
        const op = args?.request?.op;
        if (op === "list") {
          return {
            rooms: [{ roomId: talkRoom.roomId, topic: talkRoom.topic, project: talkRoom.project, count: talkRoom.members.length, last: talkRoom.last, archived: false }],
            selected: talkRoom.roomId,
          };
        }
        if (op === "open" || op === "read") {
          if (op === "read" && args.request.revision === talkRoom.revision) return { unchanged: true };
          return structuredClone(talkRoom);
        }
        if (op === "agentJoinLink") return "http://127.0.0.1:9999/join-agent/v5-shared";
        if (op === "direct") return "http://127.0.0.1:9999/agent/v5-private";
      }
      return orig.call(b, cmd, args);
    };
  });

  await page.goto(baseUrl);
  await page.waitForFunction(() => window.__xferTabs);

  // --- 1. Agent Page: #39 LQFP-100 inline render + corrupt visualize error + plain json untouched ---
  await page.click('.navitem[data-tab="agent"]');
  await page.waitForSelector(".agvizmount svg.agviz-pinout");
  const vizAudit = await page.evaluate(() => {
    const pinoutSvg = document.querySelector(".agvizmount svg.agviz-pinout");
    const leads = pinoutSvg ? pinoutSvg.querySelectorAll(".agviz-pin-lead").length : 0;
    const pin1Txt = pinoutSvg ? pinoutSvg.querySelector(".is-pin1")?.textContent || "" : "";
    const errCard = document.querySelector(".agvizmount .agviz-error[role='alert']");
    const plainJsonPre = document.querySelector(".agmsg.assistant pre[data-lang='json']");
    const hasBadJsonInPre = [...document.querySelectorAll(".agmsg.assistant pre")]
      .some((p) => p.textContent.includes("bad_json_missing_quote"));
    return {
      leads,
      pin1Txt,
      errText: errCard?.textContent || "",
      hasPlainJsonPre: Boolean(plainJsonPre && plainJsonPre.textContent.includes('"plain": true')),
      hasBadJsonInPre,
    };
  });
  assert.equal(vizAudit.leads, 100, "LQFP-100 must render 100 pin leads inline");
  assert.match(vizAudit.pin1Txt, /PE2|1/);
  assert.match(vizAudit.errText, /解析失败|Invalid visualize JSON/);
  assert.equal(vizAudit.hasBadJsonInPre, false, "Corrupt visualize block must NOT fall back to raw JSON <pre>");
  assert.equal(vizAudit.hasPlainJsonPre, true, "Ordinary ```json block must remain untouched <pre>");

  // --- 2. #42 Single-currency billing, fingerprint match source & zero right-edge clipping ---
  await page.waitForFunction(() => document.getElementById("ag-info")?.textContent.includes("¥0.128"));
  const infoAudit = await page.evaluate(() => {
    const info = document.getElementById("ag-info");
    const pane = info.closest('.agppane[data-agpane="skills"]');
    return {
      text: info.textContent,
      overflow: info.scrollWidth - info.clientWidth,
      paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : 0,
    };
  });
  assert.ok(infoAudit.text.includes("¥0.128"), "Expected single-currency CNY total");
  assert.ok(!infoAudit.text.includes("$") && !infoAudit.text.includes("¥0.128 /"), "Must NEVER mix currencies");
  assert.ok(infoAudit.text.includes("DeepSeek-V3.2") && infoAudit.text.includes("精确匹配"));
  assert.ok(infoAudit.overflow <= 1 && infoAudit.paneOverflow <= 1, `Agent info clipped: ${JSON.stringify(infoAudit)}`);

  const registry=page.locator("#ag-fingerprints");
  await registry.locator("summary").click();
  const badge=registry.locator(".ag-fp-match");
  const lookup = status=>page.waitForFunction(s=>document.querySelector(".ag-fp-match")?.dataset.match===s,status);
  await lookup("unknown"); // Even though the pricing manifest is exact.
  assert.ok((await registry.textContent()).includes("fp-mock"));
  assert.ok(!await page.evaluate(()=>window.fpMock.calls.includes("sync")));
  await registry.locator('[data-fp="sync"]').click();
  await lookup("family");
  await page.evaluate(()=>window.fpMock.offline=true);
  await registry.locator('[data-fp="sync"]').click();
  await page.waitForFunction(()=>document.querySelector(".ag-fp-status").textContent.includes("offline"));
  assert.equal(await badge.getAttribute("data-match"),"family");
  const upload = json=>registry.locator('input[type="file"]').setInputFiles({name:"test.json",mimeType:"application/json",buffer:Buffer.from(json)});
  await upload(JSON.stringify({version:1,checkpoint_mappings:{"fp-mock":{model:"Mock V1"}}}));
  await lookup("exact");
  await upload("{}");
  await page.waitForFunction(()=>document.querySelector(".ag-fp-status").textContent.includes("invalid"));
  assert.equal(await badge.getAttribute("data-match"),"exact");
  await registry.locator('[data-fp="refresh"]').click();
  await lookup("exact");
  await registry.locator('[data-fp="reset"]').click();
  await page.click("#ag-dlg-ok");
  await lookup("unknown");
  await registry.locator("summary").click();

  // Test unpriced (unmatched + null) -> "未定价" (NEVER ¥0)
  await page.evaluate(async () => {
    window.__v5Summary = {
      displayCurrency: null, displayAmount: null, displayComplete: false,
      hasUnconverted: false, breakdown: [], manifestVersion: 4, matchStatus: "unmatched",
      modelId: "custom-model", fingerprint: "custom-model",
    };
    document.querySelector('.navitem[data-tab="link"]').click();
    document.querySelector('.navitem[data-tab="agent"]').click();
  });
  await page.waitForFunction(() => document.getElementById("ag-info")?.textContent.includes("未定价"));
  assert.ok(!(await page.locator("#ag-info").innerText()).includes("¥0"), "Must NEVER fabricate ¥0 for unmatched model");

  // --- 3. REQ-03: Inline non-bubble thinking, no #ag-artifacts, unified pure model+effort selector, live composer highlight ---
  assert.equal(await page.locator("#ag-artifacts").count(), 0, "REQ-03: #ag-artifacts must be removed");
  const inlineThinking = await page.evaluate(() => {
    const head = document.querySelector(".agturnprocess > .ghead");
    const cs = getComputedStyle(head);
    return { bg: cs.backgroundColor, border: cs.borderTopWidth };
  });
  assert.equal(inlineThinking.bg, "rgba(0, 0, 0, 0)", "Turn process header must be non-bubble transparent");
  assert.equal(inlineThinking.border, "0px", "Turn process header must have no bubble border");

  const modelTriggerText = await page.locator("#ag-model-unified-trigger .agselect-value").innerText();
  assert.equal(modelTriggerText, "deepseek-chat", "Unified model selector must show pure model name only");
  assert.ok(!modelTriggerText.includes("DeepSeek 官方") && !modelTriggerText.includes("tok/s"));

  await page.fill("#ag-input", "/compact 请 @后端龙娘 检查 src/agent-visualize.js 和 https://example.com #39");
  const agHighlightTypes = await page.evaluate(() =>
    [...document.querySelectorAll(".aginputwrap .kd-hl-tok")].map((el) => el.className),
  );
  assert.ok(agHighlightTypes.some((c) => c.includes("kd-hl-slash")));
  assert.ok(agHighlightTypes.some((c) => c.includes("kd-hl-mention")));
  assert.ok(agHighlightTypes.some((c) => c.includes("kd-hl-path")));
  assert.ok(agHighlightTypes.some((c) => c.includes("kd-hl-url")));
  assert.ok(agHighlightTypes.some((c) => c.includes("kd-hl-keyword")));

  // --- 4. REQ-04 + CR #409-2/4/5 + #403/#405/#416: immediate model switch refresh, per-session right tabs,
  //        multi-viewport axis alignment + 88-104px empty composer + opaque engineering canvas + rail hover bounds ---
  // Immediate #ag-info refresh on provider switch (no tab switch needed!)
  await page.click("#ag-model-unified-trigger");
  await page.waitForSelector("#ag-model-unified-menu:not([hidden])");
  await page.click('#ag-model-unified-menu .agunified-model-opt[data-value="alt"]');
  await page.waitForFunction(() => document.getElementById("ag-info")?.textContent.includes("GPT-5-Mini")
    && document.getElementById("ag-info")?.textContent.includes("$0.042"));
  // Switch back to ds
  await page.click("#ag-model-unified-trigger");
  await page.click('#ag-model-unified-menu .agunified-model-opt[data-value="ds"]');
  await page.waitForFunction(() => document.getElementById("ag-info")?.textContent.includes("DeepSeek-V3.2")
    && document.getElementById("ag-info")?.textContent.includes("¥0.128"));

  // R3-1: Real agent://usage dispatch (without cacheHit AND with cacheHit) verifies entry `agK` & zero pageerror
  await page.evaluate(() => {
    window.__emitTauriEvent("agent://usage", {
      session: "s-main",
      providerId: "ds",
      prompt: 8500,
      completion: 1800,
      displayCurrency: "CNY",
      displayAmount: 0.256,
      displayComplete: true,
      fingerprint: "DeepSeek-V3.2-live",
      matchStatus: "exact",
    });
  });
  await page.waitForFunction(() => {
    const u = document.getElementById("ag-usage")?.textContent || "";
    const info = document.getElementById("ag-info")?.textContent || "";
    return u.includes("8.5K") && u.includes("1.8K") && !u.includes("缓存命中")
      && info.includes("¥0.256") && info.includes("DeepSeek-V3.2-live");
  });
  const coords = await page.evaluate(()=>["ag-input","ag-usage"].map(id=>{
    const r=document.getElementById(id).getBoundingClientRect();
    return {top:r.top,left:r.left,right:r.right};
  }));
  assert.ok(Math.abs(coords[0].top-coords[1].top)<=5 && coords[0].right<=coords[1].left+1,JSON.stringify(coords));

  await page.evaluate(() => {
    window.__emitTauriEvent("agent://usage", {
      session: "s-main",
      providerId: "ds",
      prompt: 24000,
      completion: 2400,
      cacheHit: 18500,
      cacheMiss: 5500,
      displayCurrency: "CNY",
      displayAmount: 0.312,
      displayComplete: true,
      fingerprint: "DeepSeek-V3.2-cached",
      matchStatus: "exact",
    });
  });
  await page.waitForFunction(() => {
    const u = document.getElementById("ag-usage")?.textContent || "";
    const info = document.getElementById("ag-info")?.textContent || "";
    return u.includes("24K") && u.includes("2.4K") && u.includes("缓存命中 19K")
      && info.includes("¥0.312") && info.includes("DeepSeek-V3.2-cached");
  });

  // R4: Global P->Q succeeds while agent_session_set_provider rejects:
  // session MUST stay on P, show partial-failure toast (never success), skip Q-based compact,
  // and accept subsequent P agent://usage normally!
  await page.evaluate(() => {
    window.__v5SessionSetProviderFail = "session locked while turn running";
    window.__v5CompactCalls = 0;
  });
  await page.click("#ag-model-unified-trigger");
  await page.click('#ag-model-unified-menu .agunified-model-opt[data-value="alt"]');
  await page.waitForFunction(() => window.__activeProvider === "alt"
    && [...document.querySelectorAll(".toast, #toast")].some((el) => (el.textContent || "").includes("已切换全局默认模型，但当前会话未切换")));
  const partialRejectState = await page.evaluate(() => ({
    trigger: document.querySelector("#ag-model-unified-trigger .agselect-value")?.textContent?.trim() || "",
    info: document.getElementById("ag-info")?.textContent || "",
    compactCalls: window.__v5CompactCalls,
    toasts: [...document.querySelectorAll(".toast, #toast")].map((el) => el.textContent || "").join(" | "),
  }));
  assert.equal(partialRejectState.trigger, "deepseek-chat", `Session provider selector must stay on P after session reject: ${JSON.stringify(partialRejectState)}`);
  assert.ok(partialRejectState.info.includes("DeepSeek-V3.2-cached") && partialRejectState.info.includes("¥0.312"), `Session P info must remain intact on reject: ${partialRejectState.info}`);
  assert.equal(partialRejectState.compactCalls, 0, "Must NOT run Q-based context compact when session switch was rejected");
  assert.ok(partialRejectState.toasts.includes("已切换全局默认模型，但当前会话未切换"), `Expected partial-failure toast, got: ${partialRejectState.toasts}`);
  assert.ok(!partialRejectState.toasts.includes("后面这轮用：OpenAI 备选"), `Must NOT show success toast on partial reject: ${partialRejectState.toasts}`);

  // Subsequent P usage MUST still be accepted and recorded (not dropped by providerId guard!)
  await page.evaluate(() => {
    window.__emitTauriEvent("agent://usage", {
      session: "s-main",
      providerId: "ds",
      prompt: 9200,
      completion: 1100,
      displayCurrency: "CNY",
      displayAmount: 0.444,
      displayComplete: true,
      fingerprint: "DeepSeek-V3.2-after-reject",
      matchStatus: "exact",
    });
  });
  await page.waitForFunction(() => {
    const u = document.getElementById("ag-usage")?.textContent || "";
    const info = document.getElementById("ag-info")?.textContent || "";
    return u.includes("9.2K") && u.includes("1.1K") && info.includes("¥0.444") && info.includes("DeepSeek-V3.2-after-reject");
  });

  // R5-1/2: While global activeId=alt and session s-main stays ds:
  // (a) `/model alt` rejected must NOT append "已切到模型", and `/model` (no args) must still report DeepSeek 官方 (P)
  await page.fill("#ag-input", "/model alt");
  await page.click("#ag-send");
  await page.waitForTimeout(150);
  const notesAfterReject = await page.locator("#ag-chat .agmsg.note").allInnerTexts();
  assert.ok(!notesAfterReject.some((t) => t.includes("已切到模型：OpenAI 备选")), `Rejected /model must NOT append success note: ${JSON.stringify(notesAfterReject)}`);
  await page.fill("#ag-input", "/model");
  await page.click("#ag-send");
  await page.waitForFunction(() => [...document.querySelectorAll("#ag-chat .agmsg.note")].some((el) => el.textContent.includes("当前模型：")));
  const modelQueryNote = await page.locator("#ag-chat .agmsg.note").last().innerText();
  assert.ok(modelQueryNote.includes("当前模型：DeepSeek 官方"), `/model query must report session provider P, got: ${modelQueryNote}`);
  assert.ok(!modelQueryNote.includes("OpenAI 备选"));

  // (b) Both normal agent_send AND pending-queue "send now" (even after switching to s-second mid-stop!)
  // must send providerId === "ds" (P, NOT global "alt"!)
  await page.evaluate(() => { window.__v5SendCalls = []; window.__v5StopPendingSession = null; });
  await page.fill("#ag-input", "常规发送核对会话供应商");
  await page.press("#ag-input", "Enter");
  await page.waitForFunction(() => window.__v5SendCalls.some((c) => c.text === "常规发送核对会话供应商"));
  const normalSendCall = await page.evaluate(() => window.__v5SendCalls.find((c) => c.text === "常规发送核对会话供应商"));
  assert.equal(normalSendCall.sessionId, "s-main");
  assert.equal(normalSendCall.providerId, "ds", `Normal agent_send must pass session provider P (ds), got: ${JSON.stringify(normalSendCall)}`);

  for (const [event,payload,stage] of [["round",{round:2},"思考"],["terminal",{},"执行中"],["delta",{text:"mock reply"},"回复中"]]) {
    await page.evaluate(([event,payload])=>window.__emitTauriEvent("agent://"+event,{session:"s-main",...payload}),[event,payload]);
    await page.waitForFunction(text=>document.querySelector("#ag-state .ag-stage")?.textContent.includes(text),stage);
  }
  await page.click('#ag-split-tabs [data-agp-close="terminal"]');
  // Queue a second message while s-main is running, click pending send-now, switch to s-second mid-stop, then resolve stop
  await page.evaluate(() => { window.__v5SendQueuedNext = true; });
  await page.fill("#ag-input", "待发送区立即发送核对");
  await page.press("#ag-input", "Enter");
  await page.waitForSelector(".agpending-row > button:visible");
  await page.click(".agpending-row > button");
  await page.waitForFunction(() => window.__v5StopPendingSession === "s-main");
  // Switch away to s-second while agPendingSendNow is awaiting stopped, then finish s-main's old turn
  await page.locator('#ag-nav-tree .sess[data-session="s-second"]').click();
  await page.waitForFunction(() => document.querySelector('#ag-nav-tree .sess[data-session="s-second"]')?.classList.contains("active"));
  await page.evaluate(() => {
    window.__emitTauriEvent("agent://done", { session: "s-main", stopped: true });
  });
  await page.waitForFunction(() => window.__v5SendCalls.some((c) => c.text === "待发送区立即发送核对" && !c.queued));
  const pendingSendCall = await page.evaluate(() => window.__v5SendCalls.find((c) => c.text === "待发送区立即发送核对" && !c.queued));
  assert.equal(pendingSendCall.sessionId, "s-main");
  assert.equal(pendingSendCall.providerId, "ds", `Pending send-now must pass frozen session provider P (ds), got: ${JSON.stringify(pendingSendCall)}`);

  // Finish s-main's mock run cleanly and return to s-main
  await page.evaluate(() => {
    window.__emitTauriEvent("agent://done", { session: "s-main", stopped: false });
    window.__v5SessionSetProviderFail = null;
  });
  await page.locator('#ag-nav-tree .sess[data-session="s-main"]').click();
  await page.waitForFunction(() => (document.getElementById("ag-info")?.textContent || "").includes("¥0.128"));

  // R3-2: P->Q slow/hanging invalidation + newer usage beats earlier summary + #ag-ctx refresh + A->B failure isolation
  await page.waitForFunction(() => (document.getElementById("ag-ctx")?.textContent || "").includes("12K"));
  await page.evaluate(() => {
    window.__v5SummaryMode = "slow";
    window.__v5BreakdownMode = "slow";
    window.__v5PendingSummaryResolvers = [];
    window.__v5PendingBreakdownResolvers = [];
  });
  await page.click("#ag-model-unified-trigger");
  await page.click('#ag-model-unified-menu .agunified-model-opt[data-value="alt"]');
  await page.waitForFunction(() => {
    const info = document.getElementById("ag-info")?.textContent || "";
    const ctx = document.getElementById("ag-ctx")?.textContent || "";
    return !info.includes("¥0.128") && !info.includes("DeepSeek-V3.2") && ctx.includes("读取中…");
  });
  // Dispatch newer usage for alt BEFORE slow summary resolves; then resolve slow summary with stale data
  await page.evaluate(() => {
    window.__emitTauriEvent("agent://usage", {
      session: "s-main",
      providerId: "alt",
      prompt: 6000,
      completion: 900,
      displayCurrency: "USD",
      displayAmount: 0.077,
      displayComplete: true,
      fingerprint: "GPT-5-Mini-live",
      matchStatus: "exact",
    });
  });
  await page.waitForFunction(() => {
    const info = document.getElementById("ag-info")?.textContent || "";
    return info.includes("$0.077") && info.includes("GPT-5-Mini-live");
  });
  // Verify old fingerprint_family ("deepseek-v3") was cleared from new fingerprint tooltip on true switch
  // (assert target node exists AND data-tip/title is non-empty first to avoid vacuous empty-string pass!)
  const newFpTooltip = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("#ag-info .row")];
    const fpRow = rows.find((r) => r.textContent.includes("模型指纹"));
    const span = fpRow?.querySelector(".v span[data-tip], .v span");
    if (!span) return { found: false, tip: "" };
    return {
      found: true,
      tip: (span.getAttribute("data-tip") || span.getAttribute("title") || "").trim(),
    };
  });
  assert.equal(newFpTooltip.found, true, "Model fingerprint span must exist in #ag-info");
  assert.ok(newFpTooltip.tip.length > 0, `Model fingerprint tooltip (data-tip || title) must be non-empty: ${JSON.stringify(newFpTooltip)}`);
  assert.ok(!newFpTooltip.tip.includes("deepseek-v3"), `Old fingerprint_family leaked into new tooltip: ${newFpTooltip.tip}`);
  await page.evaluate(() => {
    const stale = window.__v5PendingSummaryResolvers.splice(0);
    for (const r of stale) r({ displayCurrency: "USD", displayAmount: 0.042, displayComplete: true, fingerprint: "GPT-5-Mini-stale", matchStatus: "exact" });
    const ctxRes = window.__v5PendingBreakdownResolvers.splice(0);
    for (const r of ctxRes) r({ used: 4500, free: 90000, budget: 94500, system: 1000, tools: 1000, summary: 0, user: 1000, assistant: 1500, tool: 0, mcpTool: 0, systemGuidance: 200, systemSkills: 300 });
  });
  await page.waitForFunction(() => (document.getElementById("ag-ctx")?.textContent || "").includes("4.5K"));
  const afterOutOfOrder = await page.locator("#ag-info").innerText();
  assert.ok(afterOutOfOrder.includes("$0.077") && afterOutOfOrder.includes("GPT-5-Mini-live"), `Stale summary overwrote newer usage: ${afterOutOfOrder}`);
  assert.ok(!afterOutOfOrder.includes("GPT-5-Mini-stale") && !afterOutOfOrder.includes("$0.042"));

  // Switch session s-main (alt) -> s-second (ds) while summary & breakdown reject/fail:
  // must NOT retain s-main info/ctx AND must immediately sync #ag-quick-model & unified selector to B's ds / deepseek-chat!
  await page.evaluate(() => {
    window.__v5SummaryMode = "fail";
    window.__v5BreakdownMode = "fail";
  });
  await page.locator('#ag-nav-tree .sess[data-session="s-second"]').click();
  await page.waitForFunction(() => {
    const info = document.getElementById("ag-info")?.textContent || "";
    const ctx = document.getElementById("ag-ctx")?.textContent || "";
    const quick = document.getElementById("ag-quick-model")?.value || "";
    const trigger = document.querySelector("#ag-model-unified-trigger .agselect-value")?.textContent?.trim() || "";
    return !info.includes("$0.077") && !info.includes("GPT-5-Mini-live") && ctx.includes("读取中…")
      && quick === "ds" && trigger === "deepseek-chat";
  });
  const afterSwitchToB = await page.evaluate(() => ({
    quickVal: document.getElementById("ag-quick-model")?.value || "",
    triggerText: document.querySelector("#ag-model-unified-trigger .agselect-value")?.textContent?.trim() || "",
  }));
  assert.equal(afterSwitchToB.quickVal, "ds", `Switching A(alt)->B(ds) must sync #ag-quick-model to ds: ${JSON.stringify(afterSwitchToB)}`);
  assert.equal(afterSwitchToB.triggerText, "deepseek-chat", `Switching A(alt)->B(ds) must sync unified selector to deepseek-chat: ${JSON.stringify(afterSwitchToB)}`);

  // Restore normal mode and switch back s-second (ds) -> s-main (alt): verify selector syncs back to alt / gpt-5-mini before switching s-main to ds
  await page.evaluate(() => {
    window.__v5SummaryMode = "normal";
    window.__v5BreakdownMode = "normal";
  });
  await page.locator('#ag-nav-tree .sess[data-session="s-main"]').click();
  await page.waitForFunction(() => {
    const quick = document.getElementById("ag-quick-model")?.value || "";
    const trigger = document.querySelector("#ag-model-unified-trigger .agselect-value")?.textContent?.trim() || "";
    return quick === "alt" && trigger === "gpt-5-mini";
  });
  await page.click("#ag-model-unified-trigger");
  await page.click('#ag-model-unified-menu .agunified-model-opt[data-value="ds"]');
  await page.waitForFunction(() => document.getElementById("ag-info")?.textContent.includes("DeepSeek-V3.2")
    && document.getElementById("ag-info")?.textContent.includes("¥0.128")
    && document.getElementById("ag-quick-model")?.value === "ds"
    && document.querySelector("#ag-model-unified-trigger .agselect-value")?.textContent?.trim() === "deepseek-chat");

  // #405: topbar #status-chip shows 未连接 while bottombar #status does NOT duplicate 未连接
  const statusDedupe = await page.evaluate(() => ({
    chip: document.getElementById("status-chip")?.textContent?.trim() || "",
    bottom: document.getElementById("status")?.textContent?.trim() || "",
  }));
  assert.equal(statusDedupe.bottom.includes("未连接"), false, `Bottombar must not duplicate 未连接: ${JSON.stringify(statusDedupe)}`);

  // #416: opaque engineering canvas (alpha = 1) + Fit button toggle
  const vizCanvasAudit = await page.evaluate(() => {
    const canvas = document.querySelector(".agvizmount .agviz-canvas");
    const bg = canvas ? getComputedStyle(canvas).backgroundColor : "";
    const fitBtn = document.querySelector(".agvizmount .agviz-btn-fit");
    return { bg, hasFit: Boolean(fitBtn) };
  });
  assert.equal(vizCanvasAudit.hasFit, true, "Engineering diagram must expose Fit (适配) button");
  assert.ok(!/rgba\([^)]*,\s*0(?:\.\d+)?\)/.test(vizCanvasAudit.bg), `Engineering canvas must be opaque, got ${vizCanvasAudit.bg}`);
  await page.click(".agvizmount .agviz-btn-fit");
  assert.equal(await page.locator(".agvizmount .agviz-stage.is-fit").count() >= 1, true);
  await page.click(".agvizmount .agviz-btn-fit");

  // OpenCode flat '+' per-session isolation (s1 adds git+terminal -> s2 does NOT inherit -> s2 close preview does NOT affect s1)
  assert.equal(await page.locator(".agptabs").count(), 0, "Old 2-tier .agptabs must be removed");
  await page.click("#ag-split-add");
  await page.waitForSelector("#ag-split-picker:not([hidden])");
  await page.click('#ag-split-picker [data-pick-view="git"]');
  await page.waitForSelector('#ag-split-tabs [data-agp="git"].active');
  await page.click("#ag-split-add");
  await page.click('#ag-split-picker [data-pick-view="terminal"]');
  await page.waitForSelector('#ag-split-tabs [data-agp="terminal"].active');
  const tabWidths = await page.locator("#ag-split-tabs").evaluate(bar => ({
    available:bar.clientWidth, used:Array.from(bar.children).reduce((n,el)=>n+el.offsetWidth,0),
  }));
  assert.ok(tabWidths.used >= tabWidths.available - 18,JSON.stringify(tabWidths));

  // Switch to s-second: must NOT inherit s-main's git/terminal tabs!
  await page.locator('#ag-nav-tree .sess[data-session="s-second"]').click();
  await page.waitForFunction(() => document.getElementById("ag-title")?.textContent.includes("次会话隔离验证"));
  assert.deepEqual(
    await page.locator("#ag-split-tabs .ag-split-tab").evaluateAll((els) => els.map((e) => e.dataset.agp)),
    ["skills"],
    "Session s-second must NOT inherit s-main's right inspector tabs",
  );
  // Open & close preview in s-second
  await page.click("#ag-split-add");
  await page.click('#ag-split-picker [data-pick-view="preview"]');
  await page.click('#ag-split-tabs [data-agp-close="preview"]');
  assert.equal(await page.locator('#ag-split-tabs [data-agp="preview"]').count(), 0);
  // Switch back to s-main: git & terminal MUST still be intact!
  await page.locator('#ag-nav-tree .sess[data-session="s-main"]').click();
  await page.waitForFunction(() => document.getElementById("ag-title")?.textContent.includes("Wave 2 验证会话"));
  assert.deepEqual(
    await page.locator("#ag-split-tabs .ag-split-tab").evaluateAll((els) => els.map((e) => e.dataset.agp)),
    ["skills", "git", "terminal"],
    "Returning to s-main must restore its own open inspector tabs intact",
  );
  // Close terminal via sibling × button & return to skills
  await page.click('#ag-split-tabs [data-agp-close="terminal"]');
  assert.equal(await page.locator('#ag-split-tabs [data-agp="terminal"]').count(), 0);
  await page.click('#ag-split-tabs [data-agp="skills"]');
  await page.waitForSelector('.agppane[data-agpane="skills"]:not([hidden])');

  // #403 + #416: Multi-viewport axis alignment (1366x768, 1440x900, 2560x1392), 88-104px empty composer,
  // auto-grow, drag-resize + 1-click reset, and right-rail toggle alignment
  await page.fill("#ag-input", "");
  for (const [vw, vh] of [[1366, 768], [1440, 900], [2560, 1392]]) {
    await page.setViewportSize({ width: vw, height: vh });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    for (const railClosed of [false, true]) {
      if (railClosed) await page.click("#tb-params");
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const axis = await page.evaluate(() => {
        const prose = document.querySelector("#ag-chat .agturnblock > .assistant > .bubble")?.getBoundingClientRect();
        const proc = document.querySelector("#ag-chat .agturnprocess")?.getBoundingClientRect();
        const inp = document.querySelector('.workpane[data-work="agent"] > .inpane')?.getBoundingClientRect();
        const center = (r) => (r.left + r.right) / 2;
        const frame = document.getElementById("ag-box").getBoundingClientRect();
        const grip = document.getElementById("ag-chat-grip").getBoundingClientRect();
        return {
          inpH: Math.round(inp.height),
          inpW: Math.round(inp.width),
          outerDrift: Math.max(...[frame,grip].flatMap(el => [Math.abs(el.left - inp.left), Math.abs(el.right - inp.right)])),
          proseW: Math.round(prose.width),
          proseInputAxisDelta: Math.abs(center(prose) - center(inp)),
          procInputAxisDelta: proc ? Math.abs(center(proc) - center(inp)) : 0,
        };
      });
      assert.ok(axis.inpH >= 88 && axis.inpH <= 104, `[${vw}x${vh} closed=${railClosed}] empty composer height ${axis.inpH} not in 88-104px`);
      assert.ok(axis.proseInputAxisDelta <= 2.5, `[${vw}x${vh} closed=${railClosed}] prose/input center axis drifted by ${axis.proseInputAxisDelta}px`);
      assert.ok(axis.procInputAxisDelta <= 2.5, `[${vw}x${vh} closed=${railClosed}] tool/input center axis drifted by ${axis.procInputAxisDelta}px`);
      assert.ok(axis.outerDrift <= 1, `[${vw}x${vh} closed=${railClosed}] frame / grip / composer edges differ by ${axis.outerDrift}px`);
      assert.ok(axis.proseW <= Math.min(axis.inpW,1080) + 1, "long prose must remain inside the reading column");
      if (railClosed) await page.click("#tb-params");
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  // Multiline auto-grow + manual drag + 1-click reset
  await page.fill("#ag-input", "Line 1\nLine 2\nLine 3\nLine 4\nLine 5");
  await page.waitForFunction(() => document.querySelector('.workpane[data-work="agent"] > .inpane').offsetHeight >= 130);
  await page.fill("#ag-input", "");
  await page.waitForFunction(() => {
    const h = document.querySelector('.workpane[data-work="agent"] > .inpane').offsetHeight;
    return h >= 88 && h <= 104;
  });
  await page.evaluate(() => {
    const grip = document.getElementById("ag-chat-grip");
    const y = grip.getBoundingClientRect().top + 2;
    grip.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, button: 0, clientY: y }));
    grip.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, buttons: 1, clientY: y - 120 }));
    grip.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientY: y - 120 }));
  });
  await page.waitForSelector("#ag-input-reset:visible");
  const resetOpacity = () => page.locator("#ag-input-reset").evaluate(el=>getComputedStyle(el).opacity);
  await page.mouse.move(5,5);
  await page.waitForFunction(()=>getComputedStyle(document.querySelector("#ag-input-reset")).opacity==="0");
  await page.hover("#ag-input-reset");
  assert.equal(await resetOpacity(),"1");
  await page.mouse.move(5,5);
  await page.keyboard.press("Tab");
  await page.focus("#ag-input-reset");
  assert.equal(await resetOpacity(),"1");
  const draggedH = await page.locator('.workpane[data-work="agent"] > .inpane').evaluate((el) => el.offsetHeight);
  assert.ok(draggedH >= 180, `Dragged composer height expected >=180, got ${draggedH}`);
  await page.click("#ag-input-reset");
  await page.waitForFunction(() => {
    const h = document.querySelector('.workpane[data-work="agent"] > .inpane').offsetHeight;
    return h >= 88 && h <= 104;
  });

  // CR #409-5: Narrow viewport hover on first & last rail tick -> preview stays inside viewport
  await page.setViewportSize({ width: 900, height: 600 });
  const tickCount = await page.locator("#ag-rail .tick").count();
  assert.ok(tickCount >= 2, "Expected >=2 rail ticks");
  for (const idx of [0, tickCount - 1]) {
    await page.locator("#ag-rail .tick").nth(idx).hover();
    await page.waitForSelector(".agrailpreview:visible");
    const box = await page.locator(".agrailpreview").boundingBox();
    assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 901 && box.y + box.height <= 601,
      `Rail preview clipped at tick ${idx}: ${JSON.stringify(box)}`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // --- 5. REQ-12 + #44 + CR #409-6 + #417: Browser minimal single-row bar, new-tab, full height reclaim & collapse race ---
  if (await page.locator('.navitem[data-tab="kb"]').isHidden()) {
    await page.click("#nav-advanced-toggle");
  }
  await page.click('.navitem[data-tab="kb"]');
  await page.waitForSelector("#kb-bar-expand:visible");
  assert.equal(await page.isVisible("#kb-url"),false,"The browser starts with a read-only address");
  const slim = await page.locator("#kb-bar-expand").boundingBox();
  assert.ok(slim && slim.height<=28 && slim.width>100);
  await page.keyboard.press("Control+l");
  await page.waitForSelector("#kb-url:visible");
  assert.equal(await page.locator(".kbemptytitle").count(), 0, "Giant '等待 Agent 打开页面' card must be removed");
  assert.equal(await page.locator("#kb-tabs-drawer").isVisible(), false, "Multi-tab drawer must stay hidden at 1 tab");
  assert.equal(await page.locator("#kb-new-tab").isVisible(), true, "CR #409-6: #kb-new-tab must stay accessible at 1 page");
  const hostTopExpanded = await page.locator("#kb-host").evaluate((el) => el.getBoundingClientRect().top);
  await page.click("#kb-bar-collapse");
  await page.waitForSelector("#kb-bar-expand:visible");
  await page.locator("#kb-chrome").waitFor({ state: "hidden" });
  assert.equal(await page.locator("#kb-chrome").isVisible(), false, "#kb-chrome must collapse cleanly");
  const hostTopCollapsed = await page.locator("#kb-host").evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(hostTopCollapsed < hostTopExpanded && hostTopExpanded - hostTopCollapsed + slim.height >= 26,
    "The full toolbar should be replaced by a single slim address row");
  assert.match(await page.locator("#kb-empty").innerText(), /展开地址栏|Show address bar/, "#417: collapsed empty hint must prompt to expand bar");
  await page.click("#kb-bar-expand");
  await page.waitForSelector("#kb-chrome:visible");
  // CR #409-6 collapse race: click empty state immediately while collapsing (within 200ms) -> #kb-chrome must stay open!
  await page.evaluate(() => {
    document.getElementById("kb-bar-collapse").click();
    setTimeout(() => document.getElementById("kb-empty").click(), 30);
  });
  await page.waitForTimeout(280);
  assert.equal(await page.locator("#kb-chrome").isVisible(), true, "CR #409-6: clicking empty state during collapse must cancel collapse and keep bar open");

  // --- 6. REQ-06 + QA3 #435 A/B + #417: Agent Talk drawer Esc focus, Invite auto-close, ⋯ menu resize clamp, slash mentions ---
  await page.click('.navitem[data-tab="talk"]');
  await page.waitForSelector("#talk-room:visible");
  assert.equal(await page.getAttribute("#talk-space", "data-in-room"), "1");
  // Shelf is collapsed off-canvas by default when inside a room
  const shelfHiddenInRoom = await page.evaluate(() => !document.getElementById("talk-space").classList.contains("show-shelf"));
  assert.equal(shelfHiddenInRoom, true, "Room drawer must be collapsed by default inside an active room");
  await page.click("#talk-rooms-back");
  await page.waitForSelector("#talk-space.show-shelf");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.getElementById("talk-space").classList.contains("show-shelf"));
  // QA3 #435 B: Escape in room focuses visible #talk-rooms-back (not hidden 0x0 #talk-switch)
  const focusAfterEsc = await page.evaluate(() => {
    const a = document.activeElement;
    const r = a?.getBoundingClientRect();
    return { id: a?.id || "", w: r?.width || 0, h: r?.height || 0 };
  });
  assert.equal(focusAfterEsc.id, "talk-rooms-back", `Expected #talk-rooms-back focus after Esc, got ${JSON.stringify(focusAfterEsc)}`);
  assert.ok(focusAfterEsc.w > 0 && focusAfterEsc.h > 0);

  // Topbar has no duplicate #talk-invite button; clicking #talk-open-invite opens modal distinguishing Public vs Private
  assert.equal(await page.locator(".talk-bar #talk-invite").count(), 0, "No duplicate guest invite button in topbar");
  await page.click("#talk-open-invite");
  await page.waitForSelector("#talk-invite-dialog[open]");
  assert.equal(await page.locator('#talk-invite-dialog [data-invite-kind="public"]').isVisible(), true);
  assert.equal(await page.locator('#talk-invite-dialog [data-invite-kind="private"]').isVisible(), true);

  // #359: When a newly invited member joins, invite dialog auto-closes and highlights the new member row
  await page.evaluate(() => {
    window.__talkRoom.members.push({ id: 4, name: "新来猫猫", kind: "agent", online: true, status: "waiting", direct: true, waiting: true });
    window.__talkRoom.revision += 1;
  });
  await page.waitForSelector("#talk-invite-dialog", { state: "hidden" });
  await page.waitForSelector('.talk-person[data-member-id="4"][data-just-joined="1"]');

  // #359: Member rows keep status dot + @ + ⋯ ONLY (rename & disconnect live inside viewport-overlay ⋯ menu)
  assert.equal(await page.locator("#talk-list .talk-person").first().locator(".talk-row-more").count(), 1);
  assert.equal(await page.locator("#talk-list .talk-status-dot").count() >= 2, true);
  assert.equal(await page.locator("#talk-list .talk-person").getByText("✎").count(), 0);
  assert.equal(await page.locator("#talk-list .talk-person").getByText("请离", { exact: true }).count(), 0);
  await page.locator('.talk-person[data-member-id="2"] .talk-row-more').click();
  await page.waitForSelector('#talk-member-menu[open][data-overlay-engine="viewport-overlay"]');
  const menuBounds = await page.evaluate(() => {
    const r = document.getElementById("talk-member-menu").getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, vw: innerWidth, vh: innerHeight };
  });
  assert.ok(menuBounds.left >= 0 && menuBounds.top >= 0 && menuBounds.right <= menuBounds.vw + 1 && menuBounds.bottom <= menuBounds.vh + 1, `Menu clipped: ${JSON.stringify(menuBounds)}`);
  // QA3 #435 A: shrinking viewport while #talk-member-menu is open repositions or closes without ever overflowing!
  await page.setViewportSize({ width: 760, height: 560 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const menuAfterShrink = await page.evaluate(() => {
    const dlg = document.getElementById("talk-member-menu");
    if (!dlg.open) return { closed: true };
    const r = dlg.getBoundingClientRect();
    return { closed: false, left: r.left, top: r.top, right: r.right, bottom: r.bottom, vw: innerWidth, vh: innerHeight };
  });
  if (!menuAfterShrink.closed) {
    assert.ok(menuAfterShrink.left >= 0 && menuAfterShrink.right <= menuAfterShrink.vw + 1 && menuAfterShrink.bottom <= menuAfterShrink.vh + 1,
      `QA3 #435 A: menu overflowed after resize: ${JSON.stringify(menuAfterShrink)}`);
    await page.keyboard.press("Escape");
  }
  await page.waitForSelector("#talk-member-menu", { state: "hidden" });
  await page.setViewportSize({ width: 1440, height: 900 });

  // #359: Safe lightweight Markdown rendering + zero XSS + steady contrast under both light & dark colorful glass wallpapers
  const mdAudit = await page.evaluate(() => {
    const post = document.querySelector('#talk-feed .talk-post[data-msg-id="1"]');
    return {
      xss: window.__talkXss ?? null,
      strongTexts: [...post.querySelectorAll(".talk-md strong")].map((el) => el.textContent),
      listItems: post.querySelectorAll(".talk-md ul.talk-md-list li").length,
      inlineCode: post.querySelector(".talk-md code.talk-md-inline")?.textContent || "",
      codeBlock: post.querySelector(".talk-md pre.talk-md-pre code")?.textContent || "",
      mentionText: post.querySelector(".talk-md mark.talk-mention")?.textContent || "",
      injectedImgs: post.querySelectorAll(".talk-md img").length,
      jsLinks: post.querySelectorAll('.talk-md a[href^="javascript:"]').length,
      hasRawStars: (post.querySelector(".talk-md-p")?.textContent || "").includes("**"),
    };
  });
  assert.equal(mdAudit.xss, null, "XSS payload must NEVER execute");
  assert.equal(mdAudit.injectedImgs, 0, "Raw HTML <img> must stay literal text");
  assert.equal(mdAudit.jsLinks, 0, "javascript: link must stay literal text");
  assert.equal(mdAudit.hasRawStars, false, "Bold ** markers must not remain exposed");
  assert.ok(mdAudit.strongTexts.includes("已就绪") && mdAudit.strongTexts.includes("加粗"));
  assert.equal(mdAudit.listItems, 2);
  assert.equal(mdAudit.inlineCode, "src/agent-talk.js");
  assert.equal(mdAudit.codeBlock, "const ready = true;");
  assert.equal(mdAudit.mentionText, "@Kyin");

  // Contrast check on message body & timestamp under BOTH light glass (summer) and dark glass (whale)
  const glassContrast = await page.evaluate(async () => {
    const toRgb = (css) => {
      const c = document.createElement("canvas"); c.width = c.height = 1;
      const ctx = c.getContext("2d"); ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (fg, bg) => [fg[0] * fg[3] + bg[0] * (1 - fg[3]), fg[1] * fg[3] + bg[1] * (1 - fg[3]), fg[2] * fg[3] + bg[2] * (1 - fg[3]), 1];
    const resolveBg = (el, fallbackBg) => {
      const layers = []; let cur = el;
      while (cur && cur.nodeType === 1) {
        const c = toRgb(getComputedStyle(cur).backgroundColor);
        if (c[3] > 0.001) layers.push(c);
        cur = cur.parentElement;
      }
      let acc = fallbackBg;
      for (let i = layers.length - 1; i >= 0; i--) acc = over(layers[i], acc);
      return acc;
    };
    const lum = ([r, g, b]) => {
      const s = [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); });
      return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
    };
    const ratio = (el, worstWallpaperRgb) => {
      const bg = resolveBg(el, [...worstWallpaperRgb, 1]);
      const fg = over(toRgb(getComputedStyle(el).color), bg);
      const l1 = lum(fg), l2 = lum(bg);
      return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
    };
    const root = document.documentElement;
    const saved = { theme: root.dataset.theme, resolved: root.dataset.resolvedTheme, glass: root.dataset.glass, scene: root.dataset.scene };
    const measure = async (mode, scene, worstWallpaper) => {
      root.dataset.theme = mode; root.dataset.resolvedTheme = mode; root.dataset.glass = "1"; root.dataset.scene = scene;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const p = document.querySelector("#talk-feed .talk-md-p");
      const ts = document.querySelector("#talk-feed .talk-byline");
      return { body: ratio(p, worstWallpaper), byline: ratio(ts, worstWallpaper) };
    };
    // Test worst-case opposite-luminance colorful wallpaper behind glass!
    const lightGlass = await measure("light", "summer", [18, 28, 46]);
    const darkGlass = await measure("dark", "whale", [245, 232, 200]);
    root.dataset.theme = saved.theme; root.dataset.resolvedTheme = saved.resolved; root.dataset.glass = saved.glass; root.dataset.scene = saved.scene;
    return { lightGlass, darkGlass };
  });
  for (const [k, m] of Object.entries(glassContrast)) {
    assert.ok(m.body >= 4.5, `${k} message body contrast ${m.body} < 4.5`);
    assert.ok(m.byline >= 4.5, `${k} timestamp byline contrast ${m.byline} < 4.5`);
  }

  // Offline recovery clean labels + no verbose #talk-restore-help paragraph in sidebar
  assert.equal(await page.locator("#talk-restore-help").count(), 0);
  const reconnectBtns = await page.locator(".talk-reconnect button").allInnerTexts();
  assert.deepEqual(reconnectBtns, ["重新连接", "MCP 恢复"]);

  // #417: Slash member name @UI/UX龙娘 full highlight in BOTH message feed & composer; unknown @UI/未知 & @陌生人 NOT colored!
  const feedMentions = await page.locator('#talk-feed .talk-post[data-msg-id="1"] .talk-md mark.talk-mention').allInnerTexts();
  assert.deepEqual(feedMentions, ["@Kyin", "@UI/UX龙娘"], `Feed must highlight full @UI/UX龙娘 without half-coloring unknown: ${JSON.stringify(feedMentions)}`);

  await page.fill("#talk-message", "@UI/UX龙娘 与 @UI 请看 @UI/未知 和 @陌生人 src/agent-talk.js https://example.com REQ-06");
  const talkMentionTexts = await page.locator("#talk-compose .kd-hl-mention").allInnerTexts();
  assert.deepEqual(talkMentionTexts, ["@UI/UX龙娘", "@UI"], `Composer must highlight full known slash name & exact prefix only: ${JSON.stringify(talkMentionTexts)}`);
  const talkHlCount = await page.locator("#talk-compose .kd-hl-tok").count();
  assert.ok(talkHlCount >= 5, `Expected >= 5 highlight tokens in Talk composer, got ${talkHlCount}`);

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
  console.log(JSON.stringify({ ok: true, suite: "v5-agent-browser-talk", vizLeads: vizAudit.leads, talkHlCount }));
  await page.close();
} finally {
  await browser?.close();
  await server.close();
}
