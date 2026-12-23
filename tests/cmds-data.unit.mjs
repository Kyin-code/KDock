import assert from "node:assert/strict";
import { createCommandSaver, fillCommand, confirmCommandSend, normalizeQuickHex } from "../src/cmds-data.js";

let release;
const saved = [];
const save = createCommandSaver(async table => {
  saved.push(table.groups[0]);
  if (saved.length === 1) await new Promise(resolve => { release = resolve; });
  if (saved.length === 2) throw new Error("disk full");
});
const table = { groups: ["A"] };
const first = save(table);
table.groups[0] = "B";
const second = assert.rejects(save(table), /disk full/);
table.groups[0] = "C";
const third = save(table);
await Promise.resolve();
assert.deepEqual(saved, ["A"]);
release();
await Promise.all([first, second, third]);
assert.deepEqual(saved, ["A", "B", "C"]);
await assert.rejects(createCommandSaver(() => ({ ok: false, error: "failed" }))(table), /failed/);

const field = Object.assign(new EventTarget(), { value: "draft", focus() {} });
const undo = fillCommand(field, "list");
assert.equal(field.value, "list");
assert.equal(undo(), true);
assert.equal(field.value, "draft");
assert.equal(undo(), false);
const stale = fillCommand(field, "list");
field.dispatchEvent(new Event("input"));
assert.equal(stale(), false);
const confirm = async options => options.danger && options.text.includes("reboot");
assert.equal(await confirmCommandSend("sudo /sbin/reboot", confirm), true);
assert.equal(await confirmCommandSend("ls && reboot", async () => ({ ok: false })), false);
assert.equal(await confirmCommandSend("shutdown now"), false);
assert.equal(await confirmCommandSend("ls"), true);
for (const command of ["init 0", "sudo /sbin/telinit 0", "echo x && init\t0;", "sh -c 'init 0'"]) {
  assert.equal(await confirmCommandSend(command), false);
  assert.equal(await confirmCommandSend(command, async opt => opt.danger && opt.text.includes(command)), true);
}
for (const safe of ["init 1", "telinit 01", "reinit 0"]) assert.equal(await confirmCommandSend(safe), true);
assert.equal(normalizeQuickHex("0x0f, AA12 34"), "0F AA 12 34");
for (const raw of ["", "F F", "0x1", "a01", "GG", "ff,,00", "0x", "_A0"]) assert.throws(() => normalizeQuickHex(raw));
console.log("Command persistence, undo, restart confirmation and quick HEX passed");
