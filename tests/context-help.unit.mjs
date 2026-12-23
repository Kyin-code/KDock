import assert from "node:assert/strict";
import { test } from "node:test";
import { bindContextHelp } from "../src/context-help.js";
import { helpCardRect } from "../src/context-help-placement.js";

function overlaps(rect, block) {
  return rect.left < block.right && rect.left + rect.width > block.left
    && rect.top < block.bottom && rect.top + rect.height > block.top;
}

test("finds usable space when every original position clips a protected surface", () => {
  const label = { left: 320, top: 200, right: 384, bottom: 222 };
  const card = { width: 294, height: 160 };
  // A single pixel touches all four original positions. Slide the card instead of hiding it.
  const avoid = [
    { left: 0, right: 17, top: 0, bottom: 480 },
    { left: 687, right: 720, top: 0, bottom: 480 },
    { left: 613, right: 680, top: 0, bottom: 480 },
  ];
  const rect = helpCardRect(label, card, avoid, 1, 720, 480);
  assert.equal(rect.width, card.width);
  assert.equal(rect.height, card.height);
  assert.ok([label, ...avoid].every((block) => !overlaps(rect, block)));
});

test("clamps small windows and high DPI cards without hiding the active plot", () => {
  for (const [width, height, unit] of [
    [854, 480, 1.5], [1280, 720, 1.25], [1920, 1080, 1], [1920, 1200, 1.5],
    [2560, 1440, 1.5], [2560, 1600, 2], [3840, 2160, 1.75],
  ]) {
    const label = { left: width - 136, right: width - 12, top: 32, bottom: 56 };
    const live = { left: 0, right: width * 0.68, top: 0, bottom: height };
    const rect = helpCardRect(label, { width: 294 * unit, height: 220 * unit }, [live], unit, width, height);
    assert.ok(rect.width > 0 && rect.height > 0);
    assert.ok(!overlaps(rect, live) && !overlaps(rect, label));
    assert.ok(rect.left >= 0 && rect.top >= 0);
    assert.ok(rect.left + rect.width <= width && rect.top + rect.height <= height);
  }
});

test("first-load cancellation, slow gap crossing, card hover and Escape", async (t) => {
  const handlers = {}, timers = new Map(), children = [];
  let sequence = 0;
  class FakeNode {
    constructor() {
      this.style = {};
      this.dataset = {};
      this.classList = { add() {}, remove() {} };
    }
    append(child) { children.push(child); }
    getBoundingClientRect() {
      const left = parseFloat(this.style.left) || 0, top = parseFloat(this.style.top) || 0;
      return { left, top, right: left + 294, bottom: top + 160, width: 294, height: 160 };
    }
    getClientRects() { return [this.getBoundingClientRect()]; }
    querySelector() { return new FakeNode(); }
    contains(target) { return target === this; }
    setAttribute() {}
  }
  const root = new FakeNode();
  const label = new FakeNode();
  label.dataset.helpTopic = "help-transfer-start";
  label.closest = () => label;
  label.textContent = "Transfer";
  label.matches = () => true;
  label.getBoundingClientRect = () => ({ left: 450, right: 520, top: 180, bottom: 200 });
  const globals = {
    Node: FakeNode, innerWidth: 1000, innerHeight: 600,
    document: {
      createElement: () => new FakeNode(), querySelector: () => null,
      getElementById: (id) => id === "ui-root" ? root : null,
      addEventListener(name, handler) { handlers[name] = handler; },
    },
    window: { addEventListener() {} },
    setTimeout(fn, delay) { timers.set(++sequence, { fn, delay }); return sequence; },
    clearTimeout(id) { timers.delete(id); },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
    globalThis[key] = value;
  }
  function fire(delay) {
    const [id, timer] = [...timers].find(([, entry]) => entry.delay === delay);
    timers.delete(id);
    return timer.fn();
  }
  const context = bindContextHelp({
    open() {}, hideTooltip() {}, shortcut: () => "F1", scale: () => 1, english: () => true,
  });
  const card = children[0];
  handlers.pointerover({ target: label, pointerType: "touch" });
  handlers.pointerover({ target: label, buttons: 1 });
  handlers.pointerover({ target: label, isPrimary: false });
  assert.equal(timers.size, 0);
  const error = new FakeNode();
  error.closest = selector => selector.includes(".kdn-error") ? error : null;
  handlers.pointerover({ target: error });
  assert.equal(error.style.userSelect, "text");
  handlers.pointerover({ target: label });
  const first = fire(600);
  handlers.pointerout({ target: label });
  handlers.pointerover({ target: label });
  await first;
  assert.equal(card.hidden, true);
  await fire(600);
  assert.equal(card.hidden, false);
  assert.equal(context.topic(), "help-transfer-start");
  handlers.pointerdown({ target: card, preventDefault() { assert.fail("Selection should be possible"); } });
  handlers.keydown({ key: "Escape", isComposing: true });
  assert.equal(card.hidden, false);
  handlers.pointerout({ target: label });
  const previous = sequence;
  const gap = card.getBoundingClientRect().right + 5;
  assert.equal(label.getBoundingClientRect().left - gap, 5);
  handlers.pointermove({ clientX: gap, clientY: 185 });
  assert.ok(!timers.has(previous) && timers.get(sequence).delay === 550);
  handlers.pointerover({ target: card });
  assert.equal(timers.size, 0);
  handlers.keydown({ key: "Escape", preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(card.hidden, true);
  handlers.pointerover({ target: label });
  await fire(600);
  handlers.pointerout({ target: label });
  fire(550);
  assert.equal(card.hidden, true);
});
