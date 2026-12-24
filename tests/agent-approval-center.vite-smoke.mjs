import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mockDesktop } from "./mock-desktop.mjs";

// Real frontend, isolated mock waiters. Never connect to a running KDock or an LLM.
const server = await createServer({
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  logLevel: "error"
});
const executablePath = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe"
].find(existsSync);
let browser;
try {
  await server.listen();
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch({ headless: true, executablePath });
  for (const lang of ["zh", "en"]) {
    const page = await browser.newPage({ viewport: { width: lang === "zh" ? 1366 : 750, height: 620 } });
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(9000);
    await mockDesktop(page, { mode: lang === "zh" ? "dark" : "light", atmosphere: "none" }, lang);
    await page.addInitScript(() => {
      const api = window.__TAURI_INTERNALS__;
      const invoke = api.invoke, transform = api.transformCallback;
      const callbacks = new Map(), events = new Map();
      const sessions = Array.from({ length: 12 }, (_, i) => ({
        id: String(i), title: "Demo " + i, ws: "default", workspace: i === 4 ? "second" : "first",
      }));
      window.counts = [];
      window.decisions = [];
      window.addEventListener("kdock:approval-count", e => window.counts.push(e.detail.count));
      api.transformCallback = (handler, once) => {
        const id = transform(handler, once);
        callbacks.set(id, handler);
        return id;
      };
      api.invoke = async (name, args) => {
        if (name === "plugin:event|listen") events.set(args.event, callbacks.get(args.handler));
        if (name === "agent_sessions") return sessions;
        if (name === "agent_session_load") return { meta: sessions[Number(args.id)], events: [] };
        if (name === "agent_running") return { sessions: [] };
        if (name === "agent_talk") return { rooms: [] };
        if (name === "agent_approval_result") {
          window.decisions.push(args);
          if (window.hold === args.id) await new Promise(resolve => { window.resume = resolve; });
          if (window.fail === args.id) throw Error("Simulated I/O failure");
          return { ok: window.stale !== args.id };
        }
        return invoke.call(api, name, args);
      };
      window.ready = () => events.has("agent://done");
      window.signal = (type, data) => events.get("agent://" + type)({ payload: data });
      window.ask = (session, id, tool = "agent_wait", args = { seconds: 30, prompt: "Check progress" }) =>
        window.signal("approval", { session, id, tool, args });
    });
    await page.goto(origin + "/");
    await page.waitForFunction(() => window.ready() && window.__agMeta?.length && window.__xferTabs);
    const dialog = page.locator("#ag-approval-center");
    const btn = key => dialog.locator('[data-control="' + key + '"]');
    const opener = page.locator("#ag-approval-open");
    const cardButtons = page.locator("#ag-chat .agapprove .acts button");
    const count = n => page.waitForFunction(n => window.counts.at(-1) === n &&
      document.getElementById("ag-approval-open").dataset.count === String(n), n);
    const decisions = () => page.evaluate(() => window.decisions);
    const go = name => page.locator('.navitem[data-tab="' + name + '"]').click();
    await go("agent");
    await page.waitForSelector('.sess.active[data-session="0"]', { state: "attached" });
    await count(0);
    await page.evaluate(async () => {
      await window.ask("0", 1, "workspace_run", { cmd: "git push", cwd: "<script>throw 1</script>" });
      await window.ask("0", 1); // duplicate must not add or replace a waiter
      await window.ask("1", 2);
      await window.ask("2", 3);
      await window.ask("3", 4, "mcp__demo__list", {});
      await window.ask("4", 5);
      await window.ask("5", 6, "agent_wait", { seconds: 301, prompt: "long" });
      await window.ask("6", 7, "agent_wait", { seconds: 2, prompt: "timer", cmd: "unexpected" });
      await window.ask("7", 8, "workspace_read", { path: "../secret.txt" });
    });
    await count(8);
    assert.equal(await page.locator("#ag-chat .agapprove").count(), 1);
    await opener.click();
    await dialog.waitFor();
    assert.match(await dialog.locator("h2").innerText(), lang === "zh" ? /待我审批/ : /Pending approvals/);
    assert.match(await dialog.locator("pre").first().innerText(), /git push/);
    assert.equal(await dialog.locator("script").count(), 0);
    assert.equal(await dialog.locator("input[type=checkbox]").count(), 3);
    assert.equal(await dialog.locator("input:checked").count(), 0);
    assert.ok(await btn("allow-selected").isDisabled());
    assert.equal(await dialog.locator("h3").count(), 8);
    await btn("group").selectOption("tool");
    assert.equal(await dialog.locator("h3").count(), 4);
    await page.keyboard.press("y");
    assert.deepEqual(await decisions(), []);
    await btn("select-2").check();
    assert.ok(await btn("select-5").isDisabled(), "cannot mix workspaces");
    await btn("select-3").check();
    await btn("allow-selected").click();
    await page.evaluate(() => window.ask("8", 9));
    assert.equal(await dialog.locator("article").count(), 2, "new arrival outside confirmation");
    await btn("confirm").click();
    await count(7);
    assert.deepEqual(await decisions(), [2, 3].map(id => ({ id, ok: true, session: null, always: null })));
    assert.equal(await dialog.locator(".ac-ok").count(), 2);
    assert.equal(await dialog.locator("input:checked").count(), 0);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await cardButtons.first().isEnabled());

    // Open globally from Talk. Neither approval nor dismissal switches sessions or pages.
    await go("talk");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("kdock:show-approvals")));
    await dialog.waitFor();
    await btn("allow-1").click();
    assert.equal(await dialog.locator("article").count(), 1);
    await btn("confirm").click();
    await count(6);
    assert.deepEqual((await decisions()).at(-1), { id: 1, ok: true, session: null, always: null });
    assert.equal(await cardButtons.count(), 0);
    await page.setViewportSize({ width: 620, height: 480 });
    assert.ok(await dialog.evaluate(el => [...el.querySelectorAll(".ac-panel,.ac-list,.ac-line")].every(
      node => node.scrollWidth <= node.clientWidth + 1)));
    await btn("close").click();
    assert.ok(await page.locator("#talk-root").isVisible());
    await go("agent");
    await opener.click();

    // Revocation before confirmation invalidates the reviewed selection.
    await btn("allow-9").click();
    await page.evaluate(() => window.signal("done", { session: "8", stopped: true }));
    await count(5);
    assert.ok(await btn("confirm").isDisabled());
    await btn("back").click();
    assert.equal((await decisions()).length, 3);

    // Backend expiry and failed submissions must not appear successful.
    await page.evaluate(() => { window.stale = 4; window.fail = 6; });
    await btn("allow-4").click();
    await btn("confirm").click();
    await count(4);
    await dialog.locator(".ac-stale").waitFor();
    await btn("deny-6").click();
    await btn("confirm").click();
    await dialog.locator(".ac-failed").waitFor();
    await count(4);
    assert.ok(await btn("deny-6").isEnabled());
    await page.evaluate(() => { window.fail = null; });
    await btn("deny-6").click();
    await btn("confirm").click();
    await count(3);
    assert.deepEqual((await decisions()).at(-1), { id: 6, ok: false, session: null, always: null });

    // Mid-flight expiry must not affect the successor in the same session.
    await page.evaluate(async () => {
      await window.ask("1", 11);
      await window.ask("2", 12);
      window.hold = 11;
    });
    await btn("select-11").check();
    await btn("select-12").check();
    await btn("allow-selected").click();
    await btn("confirm").click();
    await page.waitForFunction(() => typeof window.resume === "function");
    assert.ok(await btn("confirm").isDisabled());
    await page.evaluate(async () => {
      await window.signal("tool_result", { session: "2", ok: false });
      await window.ask("2", 13);
      window.resume();
    });
    await dialog.locator(".ac-stale").waitFor();
    await count(4);
    assert.equal((await decisions()).filter(d => [12, 13].includes(d.id)).length, 0);
    assert.equal((await decisions()).filter(d => d.id === 11).length, 1);
    await btn("close").click();

    // Preserve the original per-session card, including its optional persistent grant.
    await page.evaluate(() => window.ask("0", 14, "workspace_test", { cmd: "demo" }));
    await count(5);
    await cardButtons.nth(1).click();
    await count(4);
    assert.deepEqual((await decisions()).at(-1), { id: 14, ok: true, session: "0", always: "workspace_test" });
    await page.evaluate(async () => {
      for (const session of ["2", "4", "6", "7"]) await window.signal("done", { session });
    });
    await count(0);
    assert.equal(await opener.isVisible(), false, "#ag-approval-open must hide at 0 pending approvals (#32)");

    // V4 Wave 2 (#32 + CR #172): agent://approval-resolved requires non-empty session + id, idempotently clears
    // parent/child approvals, and delayed failed IPC never overwrites an already-resolved card.
    await page.evaluate(async () => {
      await window.ask("0", 31, "workspace_run", { cmd: "echo parent" });
      await window.ask("1", 32, "workspace_run", { cmd: "echo child-1" });
      await window.ask("2", 33, "workspace_run", { cmd: "echo child-2" });
    });
    await count(3);
    assert.equal(await opener.isVisible(), true);
    assert.equal(await cardButtons.count() > 0, true, "Parent session card should show active buttons before resolution");
    // Missing or empty session MUST be ignored (strict (id, session) match)
    await page.evaluate(async () => {
      await window.signal("approval-resolved", { id: 31, allowed: true });
      await window.signal("approval-resolved", { session: "", id: 31, allowed: true });
      await window.signal("approval-resolved", { session: "wrong", id: 31, allowed: true });
    });
    await count(3);
    await page.evaluate(async () => {
      await window.signal("approval-resolved", { session: "1", id: 32, allowed: true });
      await window.signal("approval-resolved", { session: "1", id: 32, allowed: true }); // duplicate must be idempotent
    });
    await count(2);
    await page.evaluate(async () => {
      await window.signal("approval-resolved", { session: "2", id: 33, allowed: false });
      await window.signal("approval-resolved", { session: "0", id: 31, reason: "expired" });
    });
    await count(0);
    assert.equal(await opener.isVisible(), false, "#ag-approval-open must hide after agent://approval-resolved clears all items");
    assert.equal(await cardButtons.count(), 0, "Resolved parent session card must replace action buttons with status hint");

    // Delayed failed IPC must NOT overwrite already-resolved card or revert badge/buttons.
    await page.evaluate(async () => {
      await window.ask("0", 34, "workspace_run", { cmd: "echo late-fail" });
      window.hold = 34;
      window.fail = 34;
      window.resume = null;
    });
    await count(1);
    const lateBtn = page.locator('#ag-chat .agapprove[data-approval-id="34"] .acts button').first();
    await lateBtn.click();
    await page.waitForFunction(() => typeof window.resume === "function");
    await page.evaluate(async () => {
      await window.signal("approval-resolved", { session: "0", id: 34, reason: "stopped", allowed: false });
      window.resume();
    });
    await count(0);
    await page.waitForTimeout(60);
    const lateCardText = await page.locator('#ag-chat .agapprove[data-approval-id="34"] .acts').innerText();
    assert.match(lateCardText, /已停止|Stopped/, "Late failed IPC must preserve resolved stopped status: " + lateCardText);
    assert.equal(await page.locator('#ag-chat .agapprove[data-approval-id="34"] .acts button').count(), 0);
    assert.equal(await opener.isVisible(), false);
    await page.evaluate(() => { window.hold = null; window.fail = null; window.resume = null; });

    // CR #182 + QA3 #185: approval-resolved(decided) arriving BEFORE invoke({ok:true}) returns must STILL report .ac-ok (0 .ac-stale).
    await page.evaluate(async () => {
      await window.ask("1", 35, "workspace_run", { cmd: "echo decided-first" });
      window.hold = 35;
      window.resume = null;
    });
    await count(1);
    await opener.click();
    await dialog.waitFor();
    await btn("allow-35").click();
    await btn("confirm").click();
    await page.waitForFunction(() => typeof window.resume === "function");
    await page.evaluate(async () => {
      await window.signal("approval-resolved", { session: "1", id: 35, reason: "decided", allowed: true });
      window.resume();
    });
    await dialog.locator(".ac-ok").waitFor();
    assert.equal(await dialog.locator(".ac-ok").count(), 1, "decided event before {ok:true} must render .ac-ok");
    assert.equal(await dialog.locator(".ac-stale").count(), 0, "decided event before {ok:true} must NOT render .ac-stale");
    await count(0);
    assert.equal(await opener.isVisible(), false);
    await btn("close").click();
    await page.evaluate(() => { window.hold = null; window.resume = null; });

    await page.evaluate(() => window.dispatchEvent(new CustomEvent("kdock:show-approvals")));
    await dialog.locator(".ac-empty").waitFor();
    // Synthetic read requests exercise the allow-list. Normal workspace reads
    // currently pass without an approval event.
    await page.evaluate(async () => {
      await window.ask("1", 21, "workspace_read", { path: "docs/first.md" });
      await window.ask("2", 22, "workspace_read", { path: "docs/second.md" });
      await window.ask("3", 23, "workspace_read", { path: "src/first.js" });
      await window.ask("4", 24, "workspace_read", { path: "docs/first.md" });
      await window.ask("5", 25, "workspace_list", { path: "docs" });
      await window.ask("6", 26, "workspace_read", { path: "docs/first.md", paths: ["outside"] });
    });
    await btn("select-21").check();
    for (const id of [23, 24, 25]) assert.ok(await btn("select-" + id).isDisabled());
    assert.equal(await btn("select-26").count(), 0);
    await btn("select-22").check();
    await btn("deny-selected").click();
    await btn("confirm").click();
    await count(4);
    assert.deepEqual((await decisions()).slice(-2), [21, 22].map(id => ({ id, ok: false, session: null, always: null })));
    assert.deepEqual(await page.evaluate(() => window.__agErr || []), []);
    assert.deepEqual(errors, []);
    console.log(lang, "isolated approval center, scope, expiry, one-shots, Talk return and session card passed");
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
