import assert from "node:assert/strict";
import { captureInterface } from "../src/usb-page.js";
const devices = [{ device: "Wi-Fi 2" }, { device: "ethernet" }];
assert.equal(captureInterface("Wi-Fi 2", devices), "Wi-Fi 2");
assert.equal(captureInterface("ethernet", []), null);
for (const key of ["", "-i", "--help", "a\nb", "bad\x00device"]) {
  assert.equal(captureInterface(key, [{ device: key }]), null);
}
assert.equal(captureInterface("missing", devices), null);
console.log("Network selection is limited to current enumerated interfaces");

// Exercise mode switches and asynchronous command failures without touching any adapter.
import { createUsbPage } from "../src/usb-page.js";
const mode = { value: "net" };
const node = () => ({
  children: [], dataset: {}, style: {}, value: "", textContent: "", hidden: false,
  append(...children) { this.children.push(...children); },
  appendChild(child) { this.children.push(child); if (!this.value) this.value = child.value; },
  addEventListener() {},
});
const panel = node(), controls = new Map(), callbacks = new Map();
const $ = id => controls.get(id);
for (const id of ["net-iface", "net-state", "net-start", "net-stop", "usb-list", "usb-trace", "net-trace"]) controls.set(id, node());
$("usb-list").closest = () => panel;
panel.append($("usb-list"));
const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "" } });
globalThis.document = { createElement: node, documentElement: { dataset: {} }, querySelectorAll: () => [mode] };
let starts = 0, failStop = true, endFirst = false;
try {
  createUsbPage({
    $, T: String, toast() {},
    listen: async (key, callback) => { callbacks.set(key, callback); },
    invoke: async (cmd, args) => {
      if (cmd === "tshark_info") return { installed: true, interfaces: devices };
      if (cmd === "tshark_start") { starts++; assert.equal(args.iface, "Wi-Fi 2"); }
      if (cmd === "tshark_stop" && failStop) throw new Error("stop error");
      if (cmd === "tshark_stop" && endFirst) callbacks.get("net://cap-end")({});
    },
  });
  mode.onchange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal($("usb-list").hidden, true);
  assert.equal(panel.children.at(-1).hidden, false);
  assert.equal($("net-start").disabled, false);
  await Promise.all([$("net-start").onclick(), $("net-start").onclick()]);
  assert.equal(starts, 1);
  assert.equal($("net-iface").disabled, true);
  await $("net-stop").onclick();
  assert.equal($("net-state").textContent, "stop error");
  assert.equal($("net-stop").disabled, false);
  callbacks.get("net://cap-end")({});
  assert.equal($("net-start").disabled, false);
  failStop = false;
  await $("net-start").onclick();
  await $("net-stop").onclick();
  assert.equal($("net-start").disabled, true);
  await $("net-start").onclick();
  assert.equal(starts, 2, "B must wait for A's untagged end");
  callbacks.get("net://cap-end")({});
  await $("net-start").onclick();
  assert.equal(starts, 3);
  assert.equal($("net-stop").disabled, false);
  endFirst = true;
  await $("net-stop").onclick();
  assert.equal($("net-start").disabled, false);
  assert.equal($("net-state").textContent, "未抓包");
  mode.value = "local";
  mode.onchange();
  assert.equal(panel.children.at(-1).hidden, true);
  assert.equal($("usb-list").hidden, false);
} finally {
  delete globalThis.document;
  if (storage) Object.defineProperty(globalThis, "localStorage", storage);
  else delete globalThis.localStorage;
}
