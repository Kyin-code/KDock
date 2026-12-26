import assert from "node:assert/strict";
import { createCapturePage, vncEndpoint } from "../src/capture-page.js";

assert.equal(vncEndpoint("host", "5900").viewOnly, true);
assert.equal(vncEndpoint("host", 5900, true).viewOnly, false);
for (const args of [["", 5900], ["host", 65536], ["host", 0], ["host", "1e3"], ["a b", 1]]) {
  assert.throws(() => vncEndpoint(...args));
}
const nodes = new Map(), notices = [], calls = [];
const viewHandlers = {}, windowHandlers = {}, pointers = [];
function $(id) {
  if (!nodes.has(id)) nodes.set(id, {
    value: "", checked: true, classList: { toggle() {} }, addEventListener() {}, appendChild() {},
  });
  return nodes.get(id);
}
globalThis.document = { querySelectorAll: () => [], addEventListener() {}, documentElement: { dataset: {} }, createElement: () => ({}) };
globalThis.window = { addEventListener(name, handler) { windowHandlers[name] = handler; } };
$("cap-view").addEventListener = (name, handler) => { viewHandlers[name] = handler; };
$("cap-src").value = "desktop";
const handlers = {}, launches = [];
let failStop = false, monitors = [];
const page = createCapturePage({
  $, en: String, toast: msg => notices.push(msg), escapeHtml: String, notify() {},
  invoke: async (cmd, params) => {
    calls.push(cmd);
    if (cmd === "capture_list") return monitors;
    if (cmd === "capture_start") {
      launches.push(params);
      return launches.length;
    }
    if (cmd === "rs_open") return { id: 1 };
    if (cmd === "rs_pointer") pointers.push(params);
    if (cmd === "rs_stop" && failStop) throw Error("stop failed");
    if (cmd === "agent_workspace_write_bytes") return params.path;
  },
  listen: async (name, handler) => { handlers[name] = handler; return () => {}; },
});
await $("cap-reload").onclick();
assert.match(notices[0], /0 个/);
assert.equal($("cap-start").disabled, true);
await $("cap-start").onclick();
assert.deepEqual(calls, ["capture_list"]);
$("cap-src").value = "vnc";
$("cap-src").onchange();
assert.equal($("cap-ctl").checked, false);
assert.equal($("cap-start").disabled, false);
$("cap-ctl").checked = true;
$("cap-src").onchange();
assert.equal($("cap-ctl").checked, false);
const frame = (name, session, data) => handlers[name + "://frame"]({
  payload: { session, w: 4, h: 3, data, bytes: 1 },
});
globalThis.requestAnimationFrame = callback => callback();
$("cap-view").appendChild = img => { $("cap-view").image = img; };
$("cap-vnc-host").value = "localhost";
$("cap-vnc-port").value = "5900";
const shot = page.captureSave({ save_as: "once.jpg" }, "test");
assert.equal($("cap-start").disabled, true);
await $("cap-start").onclick();
await new Promise(resolve => setTimeout(resolve, 0));
frame("capture", 1, "YQ==");
assert.match(await shot, /once.jpg/);
assert.equal($("cap-view").image, undefined);
$("cap-ctl").checked = true;
await $("cap-start").onclick();
assert.equal(calls.at(-1), "rs_open");
frame("rs", 1, "Yg==");
const preview = $("cap-view").image;
frame("capture", 1, "Yw==");
frame("rs", 9, "ZA==");
assert.match(preview.src, /Yg==$/);
preview.getBoundingClientRect = () => ({ left: 0, top: 0, width: 40, height: 30 });
$("cap-view").querySelector = () => preview;
const down = () => viewHandlers.mousedown({ button: 0, clientX: 10, clientY: 10, preventDefault() {} });
down();
viewHandlers.mouseleave();
windowHandlers.mouseup();
down();
windowHandlers.blur();
assert.deepEqual(pointers.map(p => p.mask), [1, 0, 1, 0]);
assert.ok(pointers.every(p => p.id === 1 && p.x === 1 && p.y === 1));
failStop = true;
await $("cap-stop").onclick();
assert.equal($("cap-stop").disabled, false);
assert.equal($("cap-start").disabled, true);
await assert.rejects(async () => {
  const stopping = $("cap-stop").onclick();
  try { await page.captureSave({}); } finally { await stopping; }
}, /忙/);
failStop = false;
await $("cap-stop").onclick();
frame("rs", 1, "ZQ==");
assert.match(preview.src, /Yg==$/);
$("cap-src").value = "desktop";
$("cap-src").onchange();
monitors = null;
await $("cap-reload").onclick();
assert.equal($("cap-start").disabled, true);
monitors = [{ id: 2, width: 640, height: 480 }];
await $("cap-reload").onclick();
$("cap-mon").value = "2";
monitors.unshift({ id: 1, width: 800, height: 600 });
Object.defineProperty($("cap-mon"), "innerHTML", { set() { this.value = ""; } });
$("cap-mon").appendChild = option => { $("cap-mon").value ||= option.value; };
await $("cap-reload").onclick();
assert.equal($("cap-mon").value, "2", "refresh retains the selected monitor ID");
const start = $("cap-start").onclick();
assert.equal($("cap-mon").disabled, true);
$("cap-mon").value = "5";
$("cap-src").value = "vnc";
$("cap-src").onchange();
await start;
assert.equal(launches.at(-1).monitor, 2);
assert.equal($("cap-src").value, "desktop");
frame("capture", 2, "Zg==");
frame("capture", 1, "YQ==");
assert.match($("cap-view").image.src, /Zg==$/);
await $("cap-stop").onclick();
delete globalThis.requestAnimationFrame;
delete globalThis.document;
delete globalThis.window;
console.log("Display count and VNC defaults passed");
