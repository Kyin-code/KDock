import assert from "node:assert/strict";
import { mockDesktop } from "./mock-desktop.mjs";

export async function testTransferLayout(browser, url) {
  const page = await browser.newPage({viewport: {width: 1375, height: 950}, reducedMotion: "reduce"});
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await mockDesktop(page, {scene: {id: "whale"}});
  await page.addInitScript(() => localStorage.setItem("kdock_ui_zoom", "1.25"));
  const size = (sel, key = "offsetHeight") => page.locator(sel).evaluate((e, k) => e[k], key);
  async function drag(sel, dx, dy, at = .5) {
    const rect = await page.locator(sel).boundingBox();
    assert.ok(rect, sel);
    const x = rect.x + rect.width * at, y = rect.y + rect.height / 2;
    await page.mouse.move(x, y);
    const cursor = await page.evaluate(([x,y]) => getComputedStyle(document.elementFromPoint(x,y)).cursor, [x,y]);
    assert.equal(cursor, dx ? "col-resize" : "row-resize", sel);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, {steps: 6});
    await page.mouse.up();
    await page.waitForTimeout(80);
  }
  async function ready() {
    await page.waitForFunction(() => window.__xferTabs);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(150);
  }
  const settledBackground = locator => locator.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
    return getComputedStyle(el).backgroundColor;
  });
  async function checkSsh(populated) {
    if (await page.locator("#xfer-conn-modal").isHidden().catch(() => true)) {
      await page.click("#xfer-conn-btn");
      await page.waitForSelector("#xfer-conn-modal:not([hidden])");
    }
    await page.locator("#mode").selectOption("ssh");
    await page.waitForSelector(populated ? ".ssh-recent-connect" : "#ssh-recent-empty");
    await page.locator("#mode").blur();
    const field = await settledBackground(page.locator("#mode"));
    const surface = await page.locator(".ssh-recent").evaluate(el => ({
      background: getComputedStyle(el).backgroundColor, opacity: getComputedStyle(el).opacity, width: el.offsetWidth,
    }));
    assert.equal(surface.background, field, "SSH history should follow the connection field");
    assert.equal(surface.opacity, "1", "keep the history text opaque");
    assert.ok(surface.width >= 165, "SSH history collapsed to " + surface.width);
    assert.ok(await size(".ssh-remember") < 55, "remember-password text should not wrap vertically");
  }
  try {
    await page.goto(url);
    await ready();
    const create = page.locator("#ag-ws-new");
    const background = () => create.evaluate(el => getComputedStyle(el).backgroundColor);
    const clear = "rgba(0, 0, 0, 0)";
    assert.equal(await background(), clear);
    await create.hover();
    assert.notEqual(await background(), clear);
    await page.mouse.move(0, 0);
    await page.locator('.navitem[data-tab="agent"]').focus();
    await page.keyboard.press("Tab");
    assert.ok(await create.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none"));
    assert.equal(await background(), clear);
    const initial = await size(".txpane");
    // V5 Wave 1 (REQ-07): Upgrade removes the debug send pane; test #rx-grip resize on Transfer and Commands.
    for (const [tab, edge, at] of [["link", "#rx-grip", .12], ["cmds", "#rx-grip", .8]]) {
      await page.locator('.navitem[data-tab="' + tab + '"]').evaluate(el => el.click());
      const before = await size(".txpane");
      await drag(edge, 0, -50, at);
      assert.ok(Math.abs(await size(".txpane") - before - 40) <= 1, tab);
    }
    await page.locator('.navitem[data-tab="link"]').evaluate(el => el.click());
    const saved = await size(".txpane");
    await page.reload();
    await ready();
    assert.equal(await size(".txpane"), saved);
    await page.locator("#rx-grip").dblclick();
    assert.equal(await size(".txpane"), initial);
    await page.locator("#rx-grip").press("ArrowUp");
    assert.equal(await size(".txpane"), initial + 10);
    // Check the synchronous reset value before ResizeObserver gets a chance to run.
    const announced = await page.locator("#rx-grip").evaluate(el => {
      el.dispatchEvent(new MouseEvent("dblclick"));
      return Number(el.getAttribute("aria-valuenow"));
    });
    assert.equal(announced, initial);
    await page.locator("#rx-grip").press("ArrowUp");
    await page.locator("#rx-grip").dblclick();
    assert.equal(await size(".txpane"), initial);
    // Right parameter sidebar & narrow bottom strip resize remain active on Commands (REQ-11)
    await page.locator('.navitem[data-tab="cmds"]').evaluate(el => el.click());
    const right = await size(".params", "offsetWidth");
    await drag("#gutter-r", -50, 0);
    assert.equal(await size(".params", "offsetWidth"), right + 40);
    await page.locator("#gutter-r").dblclick();
    const left = await size(".nav", "offsetWidth");
    await drag("#gutter", 50, 0);
    assert.equal(await size(".nav", "offsetWidth"), left + 40);
    await page.locator("#gutter").dblclick();
    await page.setViewportSize({width: 1000, height: 750});
    await page.waitForTimeout(160);
    const bottom = await size(".params");
    await drag("#xfer-params-grip", 0, -50);
    assert.ok(Math.abs(await size(".params") - bottom - 40) <= 1);
    await page.locator("#xfer-params-grip").dblclick();
    assert.equal(await size(".params"), bottom);
    await page.locator('.navitem[data-tab="link"]').evaluate(el => el.click());
    await checkSsh(false);
    await page.keyboard.press("Escape");
    await page.evaluate(() => localStorage.setItem("kdock_ssh_profiles_v1",
      JSON.stringify([{host: "demo.example", user: "dev"}, {host: "test.example"}])));
    await page.reload();
    await ready();
    await checkSsh(true);
    const entry = page.locator(".ssh-recent-connect").first();
    const color = () => entry.evaluate(el => getComputedStyle(el).backgroundColor);
    await page.locator("#mode").focus();
    const focused = await settledBackground(page.locator("#mode"));
    await entry.focus();
    assert.equal(await settledBackground(page.locator(".ssh-recent")), focused);
    await entry.blur();
    const normal = await color();
    await entry.hover();
    await page.waitForTimeout(200);
    assert.notEqual(await color(), normal);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
