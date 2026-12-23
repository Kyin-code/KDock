import assert from "node:assert/strict";
import { debugArguments, firmwareCommands, orderDebugSections } from "../src/debug-page.js";
assert.deepEqual(debugArguments('-ex "target extended-remote :3333" --quiet'), ["-ex", "target extended-remote :3333", "--quiet"]);
for (const raw of ['"oops', "a\nrun", "a\0b"]) assert.throws(() => debugArguments(raw));
for (const raw of ["", "firmware.bin", "bad\nquit.elf", "x\".axf", "-arg.elf"]) assert.throws(() => firmwareCommands(raw));
assert.deepEqual(firmwareCommands("D:\\New Build\\a.elf"), ['-file-exec-and-symbols "D:/New Build/a.elf"', 'load "D:/New Build/a.elf"']);
const pane = {
  children: [],
  querySelector(selector) { return this.children.find(c => selector.includes("debug-" + c.id)); },
  insertBefore(node, target) {
    this.children.splice(this.children.indexOf(node), 1);
    this.children.splice(this.children.indexOf(target), 0, node);
  },
};
pane.children = ["gdb", "arguments", "server", "program", "firmware"].map(id => ({ id, parentElement: pane }));
orderDebugSections(pane);
orderDebugSections(pane);
assert.deepEqual(pane.children.map(c => c.id), ["server", "program", "gdb", "arguments", "firmware"]);
console.log("Debug ordering and command arguments passed");

import { createDebugPage } from "../src/debug-page.js";
const fields = new Map();
function $(key) {
  if (!fields.has(key)) fields.set(key, { value: "", textContent: "", addEventListener() {}, focus() {} });
  return fields.get(key);
}
const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem() {} } });
globalThis.window = {};
const delayed = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const calls = [], events = {};
let launch = delayed(), stop = delayed(), write = delayed();
try {
  const page = createDebugPage({
    $, en: String, escapeHtml: String, toast() {},
    listen: async (key, callback) => { events[key] = callback; return () => {}; },
    invoke: (cmd, params) => {
      calls.push(params?.line || cmd);
      return ({ debug_gdb_start: launch, debug_gdb_stop: stop, debug_gdb_cmd: write })[cmd].promise;
    },
  });
  const emit = payload => events["debug://gdb"]({ payload });
  await page.ensureListeners();
  $("dbg-elf").value = "A.elf";
  const starting = $("dbg-gdb-start").onclick();
  await $("dbg-gdb-start").onclick();
  emit("^done");
  assert.ok($("dbg-load").disabled && $("dbg-cont").disabled && $("dbg-gdb-stop").disabled);
  launch.resolve();
  await starting;
  await $("dbg-gdb-start").onclick();
  assert.deepEqual(calls, ["debug_gdb_start"]);
  emit("*running");
  assert.ok($("dbg-load").disabled);
  emit("*stopped");
  const stopping = $("dbg-gdb-stop").onclick();
  assert.ok($("dbg-load").disabled && $("dbg-cont").disabled && $("dbg-gdb-start").disabled);
  await $("dbg-load").onclick();
  await $("dbg-cont").onclick();
  assert.equal(calls.length, 2);
  stop.reject(Error("cannot stop"));
  await stopping;
  assert.equal($("dbg-gdb-stop").disabled, false);
  const loading = $("dbg-load").onclick();
  assert.equal(calls.at(-1), '-file-exec-and-symbols "A.elf"');
  stop = delayed();
  stop.resolve();
  await $("dbg-gdb-stop").onclick();
  emit("^done");
  emit("*stopped");
  assert.equal($("dbg-load").disabled, true);
  assert.equal($("dbg-gdb-start").disabled, false);
  await $("dbg-gdb-start").onclick();
  const first = write;
  write = delayed();
  $("dbg-elf").value = "B.elf";
  const loadingB = $("dbg-load").onclick();
  first.resolve();
  await loading;
  assert.equal($("dbg-load").disabled, true);
  assert.ok(!calls.includes('load "A.elf"'));
  write.resolve();
  await loadingB;
  assert.equal(calls.at(-1), 'load "B.elf"');
  assert.equal($("dbg-load").disabled, false);
} finally {
  delete globalThis.window;
  if (storage) Object.defineProperty(globalThis, "localStorage", storage);
  else delete globalThis.localStorage;
}
