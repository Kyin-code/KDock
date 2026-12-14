import assert from "node:assert/strict";
import { mockDesktop } from "./mock-desktop.mjs";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const server = await createServer({
  root,
  configFile: resolve(root, "vite.config.js"),
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  logLevel: "error",
});
const edgeCandidates = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];
const executablePath = edgeCandidates.find(existsSync);
if (!executablePath) throw new Error("Microsoft Edge was not found");

let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  const port = typeof address === "object" && address ? address.port : 1433;
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  await page.goto(`http://127.0.0.1:${port}/tests/agent-typography.vite.html`);
  await page.waitForFunction(() => document.documentElement.dataset.typographyReady === "1");

  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      "--ui-font",
      '"KDock Audit UI", "Microsoft YaHei UI", sans-serif',
    );
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  // Preserve markup needed for streaming and code, but only show a user bubble.
  const messages = await page.evaluate(() => {
    const root = document.documentElement;
    const reply = document.querySelector(".agmsg.assistant");
    const read = msg => {
      const style = getComputedStyle(msg.querySelector(".bubble"));
      return { bg: style.backgroundColor, border: style.borderTopWidth, radius: style.borderRadius, padding: style.paddingLeft };
    };
    const before = root.getAttribute("data-glass");
    const result = ["0", "1"].map(glass => {
      root.dataset.glass = glass;
      reply.classList.toggle("streaming", glass === "1");
      return [read(reply), read(document.querySelector(".agmsg.user"))];
    });
    reply.classList.remove("streaming");
    if (before == null) delete root.dataset.glass;
    else root.dataset.glass = before;
    return result;
  });
  for (const [assistant, user] of messages) {
    if (assistant.bg !== "rgba(0, 0, 0, 0)" || [assistant.border, assistant.radius, assistant.padding].some(v => v !== "0px")
        || user.bg === assistant.bg || user.radius === "0px" || user.border === "0px") {
      throw new Error("Unexpected chat bubble styling: " + JSON.stringify({ assistant, user }));
    }
  }

  const style = async (selector, pseudo = null) => page.locator(selector).first().evaluate(
    (el, p) => {
      const s = getComputedStyle(el, p);
      return {
        family: s.fontFamily,
        size: parseFloat(s.fontSize),
        lineHeight: parseFloat(s.lineHeight),
        color: s.color,
      };
    },
    pseudo,
  );

  const body = await style("body");
  const input = await style("#ag-input");
  const placeholder = await style("#ag-input", "::placeholder");
  const infoValue = await style("#ag-info .v");
  const infoLabel = await style("#ag-info .k");
  const controlSelect = await style(".agctl select");
  const cardTitle = await style(".agentpane .cardtitle");
  const usage = await style("#ag-usage");
  const code = await style(".agmsg .bubble code");
  const editor = await style("#ag-tx-body");

  for (const [name, value] of Object.entries({ body, input, placeholder, infoValue, infoLabel, controlSelect, cardTitle, usage })) {
    if (!value.family.includes("KDock Audit UI")) {
      throw new Error(`${name} did not inherit the selected UI font: ${value.family}`);
    }
  }
  if (input.size < 14 || input.lineHeight < 21) {
    throw new Error(`Agent input typography is too cramped: ${JSON.stringify(input)}`);
  }
  if (infoValue.size < 12.5 || infoLabel.size < 11.5 || usage.size < 11) {
    throw new Error(`Agent information typography is too small: ${JSON.stringify({ infoValue, infoLabel, usage })}`);
  }
  if (!/Cascadia|Consolas|monospace/i.test(code.family)) {
    throw new Error(`Code block should keep the mono font: ${code.family}`);
  }
  if (!/Cascadia|Consolas|monospace/i.test(editor.family)) {
    throw new Error(`Text editor should keep the mono font: ${editor.family}`);
  }

  const layout = await page.evaluate(() => {
    const input = document.querySelector("#ag-input");
    const composer = document.querySelector(".agcomposer");
    const labels = [...document.querySelectorAll(".agctl-label")].map((el) => el.textContent.trim());
    return {
      inputHeight: input.getBoundingClientRect().height,
      placeholder: input.placeholder,
      composerOverflow: composer.scrollWidth - composer.clientWidth,
      labels,
      fullAccessLabel: document.querySelector('#ag-sandbox option[value="trusted"]')?.textContent.trim(),
    };
  });
  if (layout.inputHeight < 90) throw new Error(`Agent input is too short: ${layout.inputHeight}`);
  if (layout.composerOverflow > 1) throw new Error(`Agent composer overflows by ${layout.composerOverflow}px`);
  if (!layout.placeholder.includes("Shift+Enter")) throw new Error("Agent input placeholder lost keyboard guidance");
  if (layout.labels.length) throw new Error(`Agent composer labels were not removed: ${layout.labels.join(", ")}`);
  for (const selector of ["#ag-perm", "#ag-sandbox", "#ag-reasoning", "#ag-quick-model"]) {
    if (await page.locator(selector).isHidden()) throw new Error(`Agent selector is missing: ${selector}`);
  }
  if (layout.fullAccessLabel !== "完全访问") {
    throw new Error(`Trusted sandbox label is wrong: ${layout.fullAccessLabel}`);
  }

  const fontAudit = await page.evaluate(() => {
    const mono = "code, pre, .agtext, .agskill, .agtool .nm";
    const offenders = [];
    for (const el of document.querySelectorAll("#test-root *")) {
      if (el.closest(mono) || el.tagName === "SVG" || el.tagName === "PATH") continue;
      if (!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) continue;
      const hasText = [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
      if (!hasText && !el.getAttribute("placeholder")) continue;
      const family = getComputedStyle(el).fontFamily;
      if (!family.includes("KDock Audit UI")) {
        offenders.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}: ${family}`);
      }
    }
    return [...new Set(offenders)];
  });
  if (fontAudit.length) {
    throw new Error(`Visible UI text bypassed the selected font:\n${fontAudit.join("\n")}`);
  }

  if (process.env.KDOCK_AGENT_SCREENSHOT) {
    await page.screenshot({ path: resolve(root, process.env.KDOCK_AGENT_SCREENSHOT), fullPage: true });
  }

  // Compare live messages with the same messages grouped into a saved turn.
  await page.evaluate(() => {
    const chat = document.querySelector("#ag-chat");
    const turn = document.createElement("div");
    turn.className = "agturnblock";
    for (const role of ["user", "assistant"]) {
      const message = chat.querySelector(".agmsg." + role);
      turn.append(message.cloneNode(true));
      if (role === "assistant") message.classList.add("streaming");
    }
    turn.querySelector(".user .bubble").textContent = "长消息".repeat(80);
    chat.append(turn);
  });
  for (const [width, height] of [[900, 600], [1280, 720], [1440, 900], [1920, 1080], [2560, 1440], [3840, 2160]]) {
    await page.setViewportSize({ width, height });
    const positions = await page.evaluate(() => {
      const chat = document.querySelector("#ag-chat");
      const rail = document.querySelector("#ag-rail").getBoundingClientRect();
      const area = chat.getBoundingClientRect();
      return [chat, chat.querySelector(".agturnblock")].map(parent => {
        const rect = selector => parent.querySelector(":scope > " + selector).getBoundingClientRect();
        const user = rect(".user .bubble");
        const reply = rect(".assistant .bubble");
        return {
          left: rect(".assistant").left - reply.left,
          right: user.right - rect(".user").right,
          expected: area.width * 0.05,
          railGap: rail.left - user.right,
          headerDelta: Math.abs(rect(".assistant .head").left - reply.left),
          overflow: chat.scrollWidth - chat.clientWidth,
        };
      });
    });
    for (const p of positions) {
      if (Math.abs(p.left - p.right) > 1 || p.left < p.expected * 0.78 || p.left > p.expected + 1 ||
          p.headerDelta > 1 || p.railGap < 2 || p.overflow > 1) {
        throw new Error(`Agent message alignment at ${width}×${height}: ${JSON.stringify(p)}`);
      }
    }
  }
  // The real composer replaces native policy selects with menu buttons.
  for (const [width, height, zoom, locale, dpr = 1, font = "normal"] of [
    [1440, 900, 1, "zh"], [1280, 720, 1, "en"], [900, 600, 1.25, "zh"], [900, 600, 1.75, "en"],
    [900, 600, 1.6, "zh", 1, "xlarge"], [2560, 1440, 1, "en", 1.5], [1920, 1080, 1.25, "zh", 2],
  ]) {
    const ui = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr, reducedMotion: "reduce" });
    await mockDesktop(ui, { scene: { id: "whale" } }, locale);
    await ui.addInitScript(({zoom, font}) => {
      localStorage.setItem("kdock_ui_zoom", String(zoom));
      localStorage.setItem("kdock_font_scale", font);
    }, {zoom, font});
    await ui.goto("http://127.0.0.1:" + port + "/");
    await ui.waitForFunction(() => window.__xferTabs);
    await ui.click('.navitem[data-tab="agent"]');
    await ui.waitForSelector("#ag-perm-trigger");
    if (font === "xlarge") {
      await ui.keyboard.press("Control+f");
      await ui.waitForSelector("#pf-input:focus");
      assert.ok(await ui.locator("#ag-chat").evaluate(el => el.clientHeight >= 48));
    }
    if (width === 1920) {
      const heightOfInput = () => ui.locator("#ag-chat-grip + .inpane").evaluate(el => el.offsetHeight);
      const initial = await heightOfInput();
      assert.ok(initial >= 180 && initial <= 220, "Default composer should fit the logical height");
      await ui.setViewportSize({width:900,height:600});
      await ui.waitForFunction(() => document.querySelector("#ag-chat-grip + .inpane").offsetHeight <= 180);
      await ui.setViewportSize({width,height});
      await ui.waitForFunction(h => document.querySelector("#ag-chat-grip + .inpane").offsetHeight === h, initial);
    }
    const bar = await ui.evaluate(() => {
      const row = document.querySelector(".agcomposer");
      document.getElementById("ag-reasoning-wrap").hidden = false;
      document.getElementById("ag-reasoning").replaceChildren(new Option("Medium"));
      document.getElementById("ag-quick-model").replaceChildren(new Option("Provider / Model with a long name"));
      const items = [...row.querySelectorAll("button, select")].filter(el => el.getClientRects().length);
      const rects = items.map(el => el.getBoundingClientRect());
      return {
        centeredInput: (() => {
          const input = document.querySelector("#ag-input").getBoundingClientRect();
          const box = document.querySelector("#ag-box").getBoundingClientRect();
          return Math.abs(input.left + input.right - box.left - box.right) <= 3 &&
            input.width <= 910 * window.kdockUiScale() + box.width * .1 + 1;
        })(),
        heights: items.map(el => el.offsetHeight),
        centered: items.every(el => getComputedStyle(el).textAlign === "center"),
        aligned: rects.every(r => Math.abs(r.top - rects[0].top) <= 1),
        separated: rects.every((r,i) => i === 0 || r.left >= rects[i-1].right - 1),
        visible: row.scrollWidth <= row.clientWidth + 1 &&
          row.getBoundingClientRect().bottom <= document.querySelector(".work").getBoundingClientRect().bottom + 1,
        labels: [...row.querySelectorAll(".agselect-value")].every(el => el.scrollWidth <= el.clientWidth + 1),
      };
    });
    assert.deepEqual(bar, { centeredInput:true, heights:Array(7).fill(32), centered:true, aligned:true, separated:true,
      visible:true, labels:true }, [width, height, zoom, locale].join(" / "));
    await ui.close();
  }
  console.log(JSON.stringify({
    ok: true,
    selectedFont: body.family,
    input,
    placeholder,
    infoValue,
    infoLabel,
    cardTitle,
    usage,
    monoBoundary: { code: code.family, editor: editor.family },
    fontAudit: "all visible Agent UI text uses the selected font",
    layout,
  }, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
