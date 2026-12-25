import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { bindConsole } from "../src/agent-console.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const html = read("index.html");
const mainJs = read("src/main.js");
const inspectorJs = read("src/agent-inspector.js");
const consoleJs = read("src/agent-console.js");
const scopeJs = read("src/scope-page.js");
const liveChartJs = read("src/live-chart.js");
const talkJs = read("src/agent-talk.js");
const talkCss = read("src/agent-talk.css");
const legacyCss = read("src/styles/legacy-pages.css");
const glassCss = read("src/styles/glass-scenes.css");
const primitivesCss = read("src/styles/primitives.css");

// 1. #27: Talk promoted to peer top-level entry directly after #ag-nav-tree; ui_goto & showPane normalize agent-talk -> talk.
{
  const agentIdx = html.indexOf('data-tab="agent"');
  const treeIdx = html.indexOf('id="ag-nav-tree"');
  const talkIdx = html.indexOf('data-tab="talk"');
  assert.ok(agentIdx > 0 && treeIdx > agentIdx && talkIdx > treeIdx, "#27 nav order must be agent -> #ag-nav-tree -> talk");
  assert.match(html, /data-tab="talk"[\s\S]*?<span data-en="Talk">讨论室<\/span>/);
  assert.match(html, /id="nav-advanced-count" class="navcount">12<\/span>/);
  assert.match(mainJs, /if\s*\(\s*tab\s*===\s*"agent-talk"\s*\)\s*tab\s*=\s*"talk"/);
  assert.match(mainJs, /"agent-talk":\s*"talk"/, "ui_goto map must normalize agent-talk -> talk");
  assert.doesNotMatch(legacyCss, /\.navitem\.talk-nav\s*\{[^}]*padding-left:\s*24px/);
}

// 2. #28 & Hard Principle A: Semantic glass surface token layer, live theme observers with signature dedup & zoom preservation.
{
  assert.match(glassCss, /--glass-surface-0:\s*color-mix/);
  assert.match(glassCss, /:root\[data-glass="1"\]\s*:is\(\.workpane:not\(\[data-work="kb"\]\):not\(\[data-work="talk"\]\),\s*\.params\)\s*>\s*\*/);
  assert.doesNotMatch(glassCss, /\.agentchat:has\(\.agmsg\.assistant\)/, "must not stack opaque 68% mask over assistant messages");
  assert.match(consoleJs, /function readTermTheme\(/, "xterm console must read live theme tokens");
  assert.doesNotMatch(consoleJs, /theme:\s*\{\s*background:\s*"#151923"/, "xterm console must not hardcode static dark theme");
  assert.match(consoleJs, /MutationObserver/, "xterm console must live-sync theme changes");
  assert.doesNotMatch(scopeJs, /stroke:\s*"#8b98a8"/, "scope uPlot axes must follow live theme tokens");
  assert.match(scopeJs, /scLastThemeSig/, "scope plot must deduplicate theme redraws by computed color signature");
  assert.match(scopeJs, /scWaveRev/, "scope plot must track waveform revision so new acquisitions reset full X span");
  assert.match(scopeJs, /preserveZoom\s*=\s*false/, "scope plot must only preserve zoom on same-waveform theme refresh");
  assert.match(scopeJs, /scThemeDirty/, "scope plot must mark dirty when hidden and refresh once on wave activation");
  assert.match(liveChartJs, /data-resolved-theme/, "live-chart theme observer must watch data-resolved-theme");
  assert.match(liveChartJs, /lastThemeSig/, "live-chart must deduplicate theme redraws by computed color signature");
  assert.match(liveChartJs, /savedX/, "live-chart must preserve visible zoom range across theme rebuilds");
  assert.match(legacyCss, /\.capview:has\(>\s*img:not\(\[hidden\]\)\)\s*\{\s*background:\s*#000;/);
  assert.doesNotMatch(legacyCss, /#ag-nav-unread\s*\{[^}]*#2467d6/);
  assert.doesNotMatch(legacyCss, /\.session-mark i\s*\{[^}]*#3885f6/);
  assert.doesNotMatch(legacyCss, /\.ch-live-dot\.snapshot\s*\{[^}]*#a78bfa/);
}

// 3. #29: Skill/MCP, Runtime fold-group, and Scope auto-measure inline right-aligned in <summary.aginfo-sec-sum> with click + keyup guard.
{
  assert.match(html, /<summary class="aginfo-sec-sum" data-help-topic="help-agent-skills">[\s\S]*?id="ag-skill-refresh"[\s\S]*?id="ag-skill-add"[\s\S]*?<\/summary>/);
  assert.match(html, /<summary class="aginfo-sec-sum" data-help-topic="help-agent-mcp">[\s\S]*?id="ag-mcp-refresh"[\s\S]*?id="ag-mcp-add"[\s\S]*?<\/summary>/);
  assert.match(html, /<summary class="aginfo-sec-sum" data-help-topic="help-runtime-libcfg">[\s\S]*?id="rt-group-add"[\s\S]*?<\/summary>/);
  assert.match(html, /<summary class="aginfo-sec-sum" data-help-topic="help-scope-measure">[\s\S]*?id="sc-meas-auto"[\s\S]*?id="sc-meas"[\s\S]*?<\/summary>/);
  assert.match(mainJs, /summary\.aginfo-sec-sum\s*>\s*\.cardacts/);
  assert.doesNotMatch(mainJs, /addEventListener\("keyup"[\s\S]*?summary\.aginfo-sec-sum\s*>\s*\.cardacts[\s\S]*?preventDefault/, "keyup must NOT preventDefault on .cardacts or Space activation breaks");
}

// 4. #30 & #31 (V5 REQ-04 OpenCode flat '+' SplitPaneHost): non-nested sibling close buttons, terminal_close sets preferCmd=true.
{
  assert.match(html, /id="ag-ws-shell"/);
  assert.match(html, /id="ag-split-tabs"/);
  assert.match(html, /id="ag-split-add"/);
  assert.match(html, /id="ag-split-picker"/);
  assert.doesNotMatch(inspectorJs, /createElement\("i"\)[\s\S]*?agptab-close/, "close button must be a sibling <button>, never nested inside tab <button>");
  assert.match(inspectorJs, /s\.preferCmd\s*=\s*closed;/, "terminal_close must suppress auto-reopen");
  assert.match(legacyCss, /\.ag-split-tabwrap\s*>\s*\.agptab-close/);
}

// 5. #32, Transfer bottom de-bloat, Talk #37/#38 alignment, QA2 #82 contrast & Kyin #92 font scale.
{
  assert.match(mainJs, /button\.hidden\s*=\s*!n/);
  assert.match(mainJs, /ag-approval-badge/);
  assert.match(legacyCss, /#ag-approval-open\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.doesNotMatch(html, /id="tx-eol"/, "duplicate #tx-eol must be removed from Transfer send bar");
  assert.doesNotMatch(html, /id="term-back-debug"/, "duplicate #term-back-debug must be removed from Transfer terminal bar");
  assert.match(html, /<select id="line-ending"[\s\S]*?id="tx-link-rx"/, "#tx-link-rx must live inside More -> Send");
  assert.match(html, /id="tx-meta" class="tx-meta" hidden/);
  assert.match(talkCss, /#talk-(?:space|root):has\(#talk-lobby:not\(\[hidden\]\)\)\s+:is\(#talk-new,\s*#talk-quick-new\)\s*\{\s*display:\s*none;\s*\}/);
  assert.match(talkCss, /#talk-side\s*\{\s*grid-column:\s*2;\s*grid-row:\s*1\s*\/\s*-1;/);
  assert.match(talkJs, /复制单人直连邀请/);
  assert.match(primitivesCss, /--danger-fg:/);
  assert.match(primitivesCss, /\.seg\s*>\s*label\s*\{[^}]*color-mix/);
  assert.doesNotMatch(legacyCss, /\.lognum\s+\.nox\s*\{[^}]*\/\s*0\.68/);
  assert.match(legacyCss, /\.tb-menu-btn\s*\{[^}]*font-size:\s*13px/);
  assert.doesNotMatch(talkCss, /font-size:\s*(20|23)px/);
}

// 6. CR #76 (3): Delayed inspector_shell poll across view switch / session switch / command click / close MUST produce 0 open calls.
{
  const origDoc = globalThis.document;
  const origSetInterval = globalThis.setInterval;
  const origRO = globalThis.ResizeObserver;
  const fakeEl = () => ({
    hidden: false, disabled: false, value: "", textContent: "", title: "", placeholder: "",
    setAttribute() {}, focus() {}, replaceChildren() {}, innerHTML: "",
  });
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, fakeEl());
    return els.get(id);
  };
  globalThis.document = { getElementById: getEl, documentElement: { dataset: {} } };
  globalThis.setInterval = () => 0;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  try {
    for (const scenario of ["switchView", "switchSession", "clickCmd", "close"]) {
      const ops = [];
      const selectCalls = [];
      let resolvePoll = null;
      const stA = { view: "terminal", interactive: false, preferCmd: false, running: false, agent: false };
      const stB = { view: "skills", interactive: false, preferCmd: false, running: false, agent: false };
      let activeState = stA;
      let activeMeta = { id: "sess-a", sandbox_mode: "trusted", workspace: "C:/A" };
      const consolePane = bindConsole({
        state: () => activeState,
        tr: (zh) => zh,
        select: (v) => { selectCalls.push(v); },
        visible: () => activeState.view === "terminal",
        safe: (fn) => fn,
        api: {
          meta: () => activeMeta,
          toast: () => {},
          invoke: async (cmd, args) => {
            if (cmd !== "inspector_shell") return [];
            ops.push({ session: args.sessionId, op: args.op });
            if (args.op === "poll") {
              return new Promise((r) => { resolvePoll = r; });
            }
            if (args.op === "open") return { id: 9, alive: true, agent: false };
            return null;
          },
        },
      });
      consolePane.render();
      assert.equal(ops.length, 1);
      assert.equal(ops[0].op, "poll");
      if (scenario === "switchView") {
        stA.view = "git";
        consolePane.render();
      } else if (scenario === "switchSession") {
        activeState = stB;
        activeMeta = { id: "sess-b", sandbox_mode: "trusted", workspace: "C:/B" };
        consolePane.render();
      } else if (scenario === "clickCmd") {
        getEl("dock-cmd").onclick();
      } else if (scenario === "close") {
        await consolePane.close();
      }
      resolvePoll(null);
      await new Promise((r) => setTimeout(r, 10));
      const openCalls = ops.filter((x) => x.op === "open");
      assert.equal(openCalls.length, 0, `Delayed poll followed by ${scenario} must NOT invoke open: ${JSON.stringify(ops)}`);
      assert.equal(stA.interactive, false, `stA.interactive must remain false after ${scenario}`);
    }

    // CR #119 (2a) + CR #172 (2): Delayed close after switching to Git + render() must pass { id },
    // clear interactive/alive, and NOT hijack focus back to terminal (0 select calls).
    {
      const selectCalls = [];
      const calls = [];
      let resolveClose = null;
      const stA = { view: "terminal", interactive: false, alive: false, preferCmd: false, running: false, agent: false };
      const consolePane = bindConsole({
        state: () => stA,
        tr: (zh) => zh,
        select: (v) => { selectCalls.push(v); },
        visible: () => stA.view === "terminal",
        safe: (fn) => fn,
        api: {
          meta: () => ({ id: "sess-a", sandbox_mode: "trusted", workspace: "C:/A" }),
          toast: () => {},
          invoke: async (cmd, payload) => {
            if (cmd !== "inspector_shell") return [];
            calls.push({ session: payload.sessionId, op: payload.op, args: payload.args });
            if (payload.op === "poll") return { id: 9, alive: true, agent: false };
            if (payload.op === "close") return new Promise((r) => { resolveClose = r; });
            return null;
          },
        },
      });
      consolePane.render();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(stA.interactive, true, "auto-open should attach existing shell id=9");
      selectCalls.length = 0;
      const closing = consolePane.close();
      stA.view = "git";
      consolePane.render();
      resolveClose(null);
      await closing;
      const closeCall = calls.find((c) => c.op === "close");
      assert.deepEqual(closeCall?.args, { id: 9 }, "close() must pass recorded shell instance { id: 9 }");
      assert.equal(selectCalls.length, 0, "Delayed close after switching to Git must NOT call select('terminal')");
      assert.equal(stA.interactive, false);
      assert.equal(stA.alive, false);
      assert.equal(stA.preferCmd, true);
    }

    // CR #172 (2): Unknown shell instance id must NEVER blind-close inspector_shell.
    {
      const calls = [];
      const stA = { view: "terminal", interactive: true, alive: true, preferCmd: false, running: false, agent: false };
      const consolePane = bindConsole({
        state: () => stA,
        tr: (zh) => zh,
        select: () => {},
        visible: () => true,
        safe: (fn) => fn,
        api: {
          meta: () => ({ id: "sess-unknown", sandbox_mode: "trusted", workspace: "C:/U" }),
          toast: () => {},
          invoke: async (cmd, payload) => {
            if (cmd === "inspector_shell") calls.push(payload);
            return [];
          },
        },
      });
      await consolePane.close();
      assert.equal(calls.filter((c) => c.op === "close").length, 0, "close() with unknown instance id must NOT invoke blind close");
      assert.equal(stA.interactive, false);
      assert.equal(stA.preferCmd, true);
    }

    // CR #172 (2): Stale instance id rejected with "Terminal changed" must refresh via poll and record new id.
    {
      const calls = [];
      let currentShellId = 9;
      const stA = { view: "terminal", interactive: false, alive: false, preferCmd: false, running: false, agent: false };
      const consolePane = bindConsole({
        state: () => stA,
        tr: (zh) => zh,
        select: () => {},
        visible: () => false,
        safe: (fn) => fn,
        api: {
          meta: () => ({ id: "sess-swap", sandbox_mode: "trusted", workspace: "C:/S" }),
          toast: () => {},
          invoke: async (cmd, payload) => {
            if (cmd !== "inspector_shell") return [];
            calls.push({ op: payload.op, args: payload.args });
            if (payload.op === "poll") return { id: currentShellId, alive: true, agent: false };
            if (payload.op === "close") {
              if (payload.args?.id !== currentShellId) throw new Error("Terminal changed");
              return { closed: true };
            }
            return null;
          },
        },
      });
      consolePane.render();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(stA.interactive, true);
      // Backend replaces shell 9 -> 12 before close arrives
      currentShellId = 12;
      await consolePane.close();
      const firstClose = calls.find((c) => c.op === "close");
      assert.deepEqual(firstClose?.args, { id: 9 });
      assert.equal(stA.interactive, true, "Terminal changed must refresh and keep new shell active");
      assert.equal(stA.preferCmd, false);
      // Next close must pass refreshed id=12 and succeed
      await consolePane.close();
      const closeArgs = calls.filter((c) => c.op === "close").map((c) => c.args);
      assert.deepEqual(closeArgs, [{ id: 9 }, { id: 12 }]);
      assert.equal(stA.interactive, false);
      assert.equal(stA.preferCmd, true);
    }

    // CR #119 (2b): Failed close must pass recorded { id }, restore consistent interactive/alive/preferCmd state and never hijack view.
    {
      const selectCalls = [];
      const calls = [];
      const stA = { view: "terminal", interactive: false, alive: false, preferCmd: false, running: false, agent: false };
      const consolePane = bindConsole({
        state: () => stA,
        tr: (zh) => zh,
        select: (v) => { selectCalls.push(v); },
        visible: () => false,
        safe: (fn) => fn,
        api: {
          meta: () => ({ id: "sess-a", sandbox_mode: "trusted", workspace: "C:/A" }),
          toast: () => {},
          invoke: async (cmd, payload) => {
            if (cmd === "inspector_shell") {
              calls.push({ op: payload.op, args: payload.args });
              if (payload.op === "poll") return { id: 15, alive: true, agent: false };
              if (payload.op === "close") throw new Error("close failed");
            }
            return [];
          },
        },
      });
      consolePane.render();
      await new Promise((r) => setTimeout(r, 10));
      selectCalls.length = 0;
      await assert.rejects(() => consolePane.close(), /close failed/);
      assert.deepEqual(calls.find((c) => c.op === "close")?.args, { id: 15 });
      assert.equal(stA.interactive, true, "Failed close must restore interactive=true");
      assert.equal(stA.alive, true, "Failed close must restore alive=true");
      assert.equal(stA.preferCmd, false, "Failed close must restore preferCmd=false");
      assert.equal(selectCalls.length, 0, "Failed close must not hijack view");
    }
  } finally {
    globalThis.document = origDoc;
    globalThis.setInterval = origSetInterval;
    if (origRO === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = origRO;
  }
}

console.log(JSON.stringify({ ok: true, suite: "v4-wave1-ui", checks: 6, consoleRaceScenarios: 8 }));
