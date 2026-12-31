import assert from "node:assert/strict";
import { adbAccess, assertAdbResult, bindAdbControls, createAdbReady } from "../src/adb-pages.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findAdbConnectService,
  isAdbPairCode,
  normalizeAdbAddress,
  pairGuidFromText,
  parseAdbMdns,
} from "../src/adb-wireless.js";

const services = parseAdbMdns([
  "adb-b400e73-iRIQge    _adb-tls-connect._tcp    192.168.1.33:42117",
  "adb-b400e73-iRIQge    _adb-tls-pairing._tcp    192.168.1.33:44819",
]);
assert.deepEqual(services, [
  { name: "adb-b400e73-iRIQge", kind: "adb-tls-connect", host: "192.168.1.33", port: 42117 },
  { name: "adb-b400e73-iRIQge", kind: "adb-tls-pairing", host: "192.168.1.33", port: 44819 },
]);

const guid = pairGuidFromText("Successfully paired to 192.168.1.33:44819 [guid=adb-b400e73-iRIQge]");
assert.equal(guid, "adb-b400e73-iRIQge");
assert.deepEqual(
  findAdbConnectService(services, { guid, host: "192.168.1.33" }),
  { name: "adb-b400e73-iRIQge", kind: "adb-tls-connect", host: "192.168.1.33", port: 42117 },
);
assert.equal(findAdbConnectService(services, { host: "192.168.1.33" }).port, 42117);
assert.equal(findAdbConnectService(services, { host: "192.168.1.99" }), null);

assert.deepEqual(normalizeAdbAddress("192.168.1.33:42117"), {
  host: "192.168.1.33",
  port: 42117,
  target: "192.168.1.33:42117",
});
assert.deepEqual(normalizeAdbAddress("192.168.1.33", 41053), {
  host: "192.168.1.33",
  port: 41053,
  target: "192.168.1.33:41053",
});
assert.equal(normalizeAdbAddress("192.168.1.33").target, "");
assert.equal(normalizeAdbAddress("[::1]:65535").port, 65535);
assert.equal(normalizeAdbAddress("phone", 1).target, "phone:1");
for (const bad of [0, -1, 65536, 65537, Infinity, NaN, "2.5", "5e3", "0x50", "", "abc"]) {
  assert.equal(normalizeAdbAddress("phone", bad).target, "");
  assert.equal(normalizeAdbAddress("phone:" + bad, 5555).target, "");
}
for (const address of ["-s:1", "phone:1:2", "::1:5555", "a b:100", "a/b:100"]) {
  assert.equal(normalizeAdbAddress(address).target, "");
}
assert.deepEqual(parseAdbMdns(["demo _adb._tcp 127.0.0.1:65536", "demo _adb._tcp 127.0.0.1:55abc"]), []);
assert.ok(isAdbPairCode("012345") && isAdbPairCode("000000"));
for (const code of [123456, "12345", "1234567", "１２３４５６", "12345a", " 123456", "123456\n"]) {
  assert.equal(isAdbPairCode(code), false);
}

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const [main, html] = await Promise.all([
  readFile(resolve(root, "src/main.js"), "utf8"),
  readFile(resolve(root, "index.html"), "utf8"),
]);
assert.match(main, /findAdbConnectService/);
assert.match(main, /adbAutoConnectAfterPair/);
assert.doesNotMatch(main, /adb-wl-host|adb-wl-port/);
assert.match(html, /data-adbp="connect"/);
assert.match(html, /data-adbp="mirror"/);
assert.match(html, /data-adbp="tools"/);
assert.match(html, /data-adbp="logs"/);
assert.match(html, /id="adb-pair-addr"/);
assert.match(html, /id="adb-connect-addr"/);
assert.match(html, /data-adbpage="connect"/);
assert.match(html, /data-adb-preset="usb"/);
assert.match(html, /data-adb-preset="wireless"/);

// Selected device, not the number of usable devices, controls the action state.
{
  const devices = [
    { serial: "phone", state: "device" }, { serial: "tablet", state: "unauthorized" },
    { serial: "old", state: "offline" },
  ];
  assert.equal(adbAccess(false, devices, "phone").ready, false);
  assert.equal(adbAccess(true, devices, "").ready, false);
  assert.match(adbAccess(true, devices, "tablet").hint, /允许 USB/);
  assert.match(adbAccess(true, devices, "old", true).hint, /offline/);
  assert.equal(adbAccess(true, devices, "phone").ready, true);

  const nodes = new Map();
  function get(id) {
    assert.ok(html.includes('id="' + id + '"'), "unknown ADB element " + id);
    if (!nodes.has(id)) nodes.set(id, {
      value: "", disabled: false,
      addEventListener(event, fn) { this[event] = fn; },
      after(button) { this.next = button; },
    });
    return nodes.get(id);
  }
  const root = { getElementById: get, documentElement: { dataset: { lang: "en" } }, createElement: () => ({}) };
  const calls = [], dialogs = [], messages = [], logs = [];
  let answers = [], environment = "", fail = false;
  let session = 0;
  const ui = bindAdbControls({
    getSession: () => session, remoteXY: (event) => event,
    root, openEnvironment: (query) => { environment = query; },
    save: async () => "D:/shots/one.png",
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (fail) throw new Error("disk full");
      if (cmd === "adb_uninstall") return { code: 0, text: "Success" };
      if (cmd === "adb_shell") return { code: 0, stdout: "ok" };
      return { path: "D:/shots/actual.png", bytes: 30 };
    },
    dialog: async (opts) => { dialogs.push(opts); return { ok: answers.shift() }; },
    log: (text) => logs.push(text), toast: (text, error) => messages.push({ text, error }),
  });
  assert.equal(get("adb-pair").disabled, true);
  assert.equal(get("adb-run").disabled, true);
  assert.equal(get("adb-refresh").disabled, false);
  assert.equal(get("adb-mir-stop").disabled, false);
  get("adb-hint").next.onclick();
  assert.equal(environment, "adb");
  for (const [code,label] of Object.entries({
    timeout:"timed out", launch_failed:"Cannot start", version_failed:"version check failed",
    invalid_version:"Invalid ADB", missing:"Platform Tools", devices_failed:"scan failed"
  })) {
    ui.update(false, [], code);
    assert.ok(get("adb-hint").textContent.includes(label));
    assert.equal(get("adb-refresh").textContent, "Retry ADB");
    assert.equal(get("adb-pair").disabled, true);
    assert.equal(get("adb-refresh").disabled, false);
  }
  get("adb-dev").value = "tablet";
  ui.update(true, devices);
  assert.equal(get("adb-pair").disabled, false);
  assert.equal(get("adb-shot-save").disabled, true);
  await get("adb-shot-save").onclick();
  assert.equal(calls.length, 0);
  get("adb-dev").value = "phone";
  get("adb-dev").change();
  assert.equal(get("adb-shot-save").disabled, false);
  await get("adb-shot-save").onclick();
  assert.deepEqual(calls.shift(), { cmd: "adb_screenshot", args: { serial: "phone", saveTo: "D:/shots/one.png" } });
  assert.match(messages.at(-1).text, /actual\.png.*30 B/);
  assert.equal(logs.at(-1), messages.at(-1).text);
  fail = true;
  await get("adb-shot-save").onclick();
  assert.match(messages.at(-1).text, /disk full/);
  assert.equal(messages.at(-1).error, true);
  assert.equal(get("adb-shot-save").disabled, false);
  calls.length = 0;
  fail = false;

  get("adb-pkg").value = "com.example.test";
  answers = [true, false];
  await get("adb-pkg-rm").onclick();
  assert.equal(calls.length, 0);
  assert.equal(dialogs.length, 2);
  assert.ok(dialogs.every((d) => d.danger && d.text.includes("phone") && d.text.includes("com.example.test")));
  answers = [true, true];
  const pending = get("adb-pkg-rm").onclick();
  get("adb-dev").value = "tablet";
  await pending;
  assert.equal(calls.length, 0);
  get("adb-dev").value = "phone";
  get("adb-dev").change();
  answers = [true, true];
  await get("adb-pkg-rm").onclick();
  assert.deepEqual(calls, [{ cmd: "adb_uninstall", args: { serial: "phone", pkg: "com.example.test" } }]);

  calls.length = 0;
  devices.push({ serial: "second", state: "device" });
  const view = get("adb-view"), control = get("adb-ctl"), dev = get("adb-dev");
  const point = { button: 0, x: 2, y: 4, preventDefault() {} };
  control.checked = true;
  function start() {
    dev.value = "phone";
    dev.change();
    assert.equal(ui.mirror.activate(ui.mirror.begin(), ++session), true);
    view.mousedown(point);
  }
  // 切换到另一台已授权设备后又切回，也不能补发旧手势。
  start();
  dev.value = "second";
  dev.change();
  assert.equal(control.disabled, true);
  dev.value = "phone";
  dev.change();
  await view.mouseup(point);
  start();
  ui.update(true, [{ serial: "phone", state: "unauthorized" }]);
  assert.equal(control.disabled, true);
  ui.update(true, devices);
  await view.mouseup(point);
  start();
  session++;
  await view.mouseup(point);
  start();
  control.disabled = true;
  await view.mouseup(point);
  start();
  view.mouseleave();
  await view.mouseup(point);
  assert.deepEqual(calls, []);
  const old = ui.mirror.begin();
  dev.value = "second";
  dev.change();
  assert.equal(ui.mirror.activate(old, ++session), false);
  start();
  await view.mouseup(point);
  assert.deepEqual(calls, [{ cmd: "adb_input", args: { serial: "phone", kind: "tap", a: 2, b: 4 } }]);
  start();
  await view.mouseup({ ...point, x: 99 });
  assert.equal(calls[1].args.kind, "swipe");
  assert.equal(calls[1].args.serial, "phone");
  calls.length = 0;
  get("adb-cmd").value = "reboot bootloader";
  answers = [false];
  await get("adb-run").onclick();
  assert.equal(calls.length, 0);
  assert.ok(dialogs.at(-1).danger && dialogs.at(-1).text.includes("phone"));
  answers = [true];
  const reboot = get("adb-run").onclick();
  dev.value = "second";
  dev.change();
  await reboot;
  assert.equal(calls.length, 0);
  answers = [true];
  await get("adb-run").onclick();
  assert.deepEqual(calls, [{ cmd: "adb_shell", args: { serial: "second", cmd: "reboot bootloader" } }]);
}

{
  let attempts = 0, scans = 0;
  const ready = createAdbReady(async () => ++attempts > 1, async () => { scans++; });
  assert.deepEqual(await Promise.all([ready(), ready()]), [false, false]);
  assert.equal(await ready(), true);
  await ready();
  assert.deepEqual([attempts, scans], [2, 1]);
  ready.invalidate();
  await ready();
  assert.equal(attempts, 3);
  let finish;
  const race = createAdbReady(() => new Promise(resolve => { finish = resolve; }));
  const pending = race();
  await Promise.resolve();
  race.invalidate();
  finish(true);
  assert.equal(await pending, false);
  let fail = true;
  const retry = createAdbReady(() => { if (fail) throw new Error("unavailable"); });
  await assert.rejects(retry(), /unavailable/);
  fail = false;
  assert.equal(await retry(), true);
  for (const failure of [{ code: 1 }, { ok: false }, { code: 0, text: "Failure [not installed]" },
    { code: 0, stderr: "adb: error: device offline" }, { success: false }, "Failure [bad package]",
    { code: 0, text: "Starting install\n  Failure [bad package]" }, { code: 0, error: "device lost" }]) assert.throws(() => assertAdbResult(failure));
  assert.equal(assertAdbResult({ code: 0, text: "Success" }).text, "Success");
}

console.log(JSON.stringify({
  ok: true,
  services,
  guid,
  connectPort: findAdbConnectService(services, { guid }).port,
}, null, 2));
