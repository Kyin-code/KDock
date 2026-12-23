import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalData } from "../src/local-data.js";

function setup(t) {
  const ids = new Map(), listeners = new Set(), calls = [], messages = [];
  const previous = globalThis.document;
  function element(tag) {
    return {
      tag, children: [], dataset: {}, attrs: {}, isConnected: true,
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.append(child); },
      remove() { this.isConnected = false; body.children = body.children.filter((el) => el !== this); },
      focus() { if (!this.disabled) document.activeElement = this; },
      setAttribute(key, value) { this.attrs[key] = value; },
      removeAttribute(key) { delete this.attrs[key]; },
      contains(node) { return node === this || this.children.some((el) => el.contains(node)); },
      set innerHTML(value) { if (value === "") this.children = []; },
    };
  }
  const body = element("body");
  for (const id of ["cache-list", "cache-all", "cache-none", "cache-del", "cache-sum", "cache-reload"]) {
    ids.set(id, element(id));
  }
  const get = (id) => ids.get(id);
  const rows = () => get("cache-list").children.filter((el) => el.className?.includes("cachecard"));
  globalThis.document = {
    body, activeElement: body, createElement: element, getElementById: get,
    querySelectorAll: (selector) => selector === ".kdmodal" ? body.children : rows().map((row) => row.children[0]),
    addEventListener(type, fn) { if (type === "keydown") listeners.add(fn); },
    removeEventListener(type, fn) { if (type === "keydown") listeners.delete(fn); },
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  function key(value, shiftKey = false) {
    const event = {
      key: value, shiftKey, preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    for (const listener of listeners) listener(event);
    return event;
  }
  const render = createLocalData({
    en: String, escapeHtml: String, toast: (text) => messages.push(text),
    async invoke(command) {
      calls.push(command);
      if (command === "cache_items") return [{ key: "speed", title: "cache", path: "demo", exists: true }];
      throw new Error("simulated delete failure");
    },
  });
  const open = () => {
    get("cache-all").onclick();
    get("cache-del").focus();
    const done = get("cache-del").onclick();
    const box = body.children[0].children[0];
    const [cancel, ok] = box.children.at(-1).children;
    const list = box.children.at(-2);
    return { done, cancel, ok, list, checkbox: list.children[0].children[0] };
  };
  return { get, render, open, body, calls, messages, listeners, key };
}

test("cleanup opens once, traps Tab, suppresses background activation and restores focus", async (t) => {
  const { get, render, open, body, calls, listeners, key } = setup(t);
  await render();
  const { done, cancel, ok, list, checkbox } = open();
  assert.equal(document.activeElement, cancel);
  await get("cache-del").onclick();
  assert.equal(body.children.length, 1);
  key("Tab");
  assert.equal(document.activeElement, ok);
  key("Tab");
  assert.equal(document.activeElement, checkbox);
  key("Tab", true);
  assert.equal(document.activeElement, ok);
  checkbox.checked = false;
  list.onchange();
  cancel.focus();
  key("Tab");
  assert.equal(document.activeElement, checkbox);
  for (const value of ["Enter", " "]) {
    get("cache-del").focus();
    const event = key(value);
    assert.ok(event.defaultPrevented && event.stopped);
    assert.equal(document.activeElement, cancel);
  }
  key("Escape");
  await done;
  assert.equal(document.activeElement, get("cache-del"));
  assert.equal(listeners.size, 0);
  assert.equal(body.children.length, 0);
  assert.deepEqual(calls, ["cache_items"]);
});

test("cleanup failure refreshes rows once, resets selections and releases the lock", async (t) => {
  const { get, render, open, calls, messages } = setup(t);
  await render();
  const { ok, done } = open();
  ok.onclick();
  ok.onclick();
  await Promise.all([done, get("cache-del").onclick()]);
  assert.deepEqual(calls, ["cache_items", "cache_delete", "cache_items"]);
  assert.match(messages.at(-1), /simulated delete failure/);
  assert.equal(get("cache-del").disabled, true);
  assert.equal(document.activeElement, get("cache-reload"));
  const retry = open();
  retry.cancel.onclick();
  await retry.done;
  assert.equal(get("cache-del").disabled, false);
});
