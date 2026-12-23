import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createShortcutManager, eventToShortcut, isValidShortcut, normalizeShortcut, shortcutCanRunInText,
} from "../src/shortcuts.js";

test("native editing chords stay reserved across aliases, storage and recording", () => {
  for (const key of "CVXAZY") {
    const chord = "Ctrl+" + key;
    for (const alias of [chord, "cmd+" + key.toLowerCase(), "Control + " + key, "Meta+" + key]) {
      assert.equal(isValidShortcut(alias), false);
      assert.equal(shortcutCanRunInText(alias), false);
    }
    const storage = { getItem: () => JSON.stringify({ "nav.link": chord }) };
    const manager = createShortcutManager({ storage });
    assert.equal(manager.hasCustom("nav.link"), false);
    assert.equal(manager.setBinding("nav.link", chord).error, "invalid");
    assert.equal(manager.bindingFor("nav.link"), "Ctrl+Alt+1");
  }
  assert.equal(shortcutCanRunInText("Ctrl+F"), true);
  assert.equal(shortcutCanRunInText("F1"), true);
  assert.equal(shortcutCanRunInText("Shift+X"), false);
  assert.equal(shortcutCanRunInText("F25"), false);
});

test("numpad plus survives assignment, conflict checks, storage and dispatch", () => {
  let saved = "{}", calls = 0;
  const storage = { getItem: () => saved, setItem: (_, value) => { saved = value; } };
  const manager = createShortcutManager({ storage });
  const event = { key: "+", code: "NumpadAdd", ctrlKey: true, preventDefault() {}, stopPropagation() {} };
  assert.equal(eventToShortcut(event), "Ctrl+NumpadAdd");
  assert.equal(normalizeShortcut("Ctrl++"), eventToShortcut(event));
  assert.equal(isValidShortcut("Ctrl++"), true);
  assert.equal(manager.setBinding("nav.link", "Ctrl++").binding, "Ctrl+NumpadAdd");
  assert.equal(manager.setBinding("nav.next", "Ctrl+NumpadAdd").error, "conflict");
  assert.equal(manager.setBinding("nav.link", "Ctrl+").error, "invalid");
  const restored = createShortcutManager({ storage, handlers: { "nav.link": () => calls++ } });
  assert.equal(restored.handleEvent(event), true);
  assert.equal(calls, 1);
  assert.equal(restored.setBinding("nav.link", "").binding, "");
  assert.equal(restored.handleEvent(event), false);
  assert.equal(eventToShortcut({ key: "+", code: "Equal", ctrlKey: true, shiftKey: true }), "Ctrl+Shift+=");
});
