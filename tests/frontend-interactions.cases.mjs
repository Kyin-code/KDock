import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmCommandSend } from "../src/cmds-data.js";
import { costBreakdownLines } from "../src/agent-info-panel.js";
import { traceRuntimeCalls } from "../src/runtime-trace.js";
import { restoreDebugEnding, sshAuthOptions, sanitizeTransferPrefs } from "../src/transfer-prefs.js";
import { normalizeSshProfiles } from "../src/ssh-history.js";

test("SSH debug defaults remain separate from terminal, other transports and saved choices", () => {
  const ending = { dataset: {} }, terminal = { value: "cr" };
  const doc = { getElementById: id => ({ "line-ending": ending, "term-eol": terminal })[id] };
  restoreDebugEnding(doc, {}, "ssh");
  assert.equal(ending.value, "lf");
  assert.equal(terminal.value, "cr");
  restoreDebugEnding(doc, { lineEnding: "crlf" }, "ssh");
  assert.equal(ending.value, "crlf");
  restoreDebugEnding(doc, { lineEnding: "none", lineEndingExplicit: true }, "ssh");
  assert.equal(ending.value, "none");
  restoreDebugEnding(doc, { lineEnding: "lf", lineEndingExplicit: false }, "serial");
  assert.equal(ending.value, "crlf");
});

test("SSH uses only the chosen credential and rejects duplicate identity options", () => {
  const values = { "ssh-auth": "key", "ssh-key": "~/test key", "ssh-pass": "test", "ssh-extra": "" };
  const doc = { getElementById: id => ({ value: values[id] }) };
  assert.deepEqual(sshAuthOptions(doc), { authMode: "key", keyPath: "~/test key", password: "", extra: "" });
  values["ssh-extra"] = "-i other";
  assert.throws(() => sshAuthOptions(doc), /-i/);
  values["ssh-auth"] = "";
  assert.equal(sshAuthOptions(doc).extra, "-i other");
  assert.equal(sshAuthOptions(doc).keyPath, "");
  values["ssh-auth"] = "password";
  values["ssh-extra"] = "";
  assert.equal(sshAuthOptions(doc).password, "test");
  const [saved] = normalizeSshProfiles([{ host: "example.invalid", authMode: "key", keyPath: "~/test key" }]);
  assert.equal(saved.keyPath, "~/test key");
  assert.equal(sanitizeTransferPrefs({sshAuth: "password", sshKey: "ignored"}).sshKey, undefined);
});

test("state-changing commands require confirmation for the named target", async () => {
  for (const command of ["rm", "sudo mv", "dd", "mkfs.ext4", "/bin/chmod", "chown", "reboot"]) {
    let prompt;
    assert.equal(await confirmCommandSend(command, opts => { prompt = opts; return false; }, "test-slot"), false);
    assert.equal(prompt.danger, true);
    assert.ok(prompt.text.includes("test-slot") && prompt.text.includes(command));
    assert.equal(await confirmCommandSend(command), false);
  }
  assert.equal(await confirmCommandSend("pwd"), true);
});

test("call tracing limits edges to the requested hops including cycles and multiple roots", () => {
  const nodes = ["A","B","C","D","E"].map(addr => ({ addr }));
  const edges = ["AB","BC","CD","DB","BE"].map(([from,to]) => ({ from,to }));
  const one = traceRuntimeCalls(nodes, edges, ["B"], 1);
  assert.deepEqual([...one.up], ["B","A","D"]);
  assert.deepEqual([...one.down], ["B","C","E"]);
  assert.equal(one.callees.has(edges[2]), false);
  assert.equal(traceRuntimeCalls(nodes, edges, ["B"], 2).callees.has(edges[2]), true);
  assert.equal(traceRuntimeCalls(nodes, edges, ["B","C"], 1).callees.has(edges[2]), true);
  assert.equal(traceRuntimeCalls(nodes, edges, ["B"]).down.size, 4);
});

test("billing shows original subtotals without inventing a conversion rate or mixing sessions", () => {
  const summary = { displayCurrency: "CNY", hasUnconverted: true, breakdown: [
    {currency:"USD", amount:1}, {currency:"USD", amount:2}, {currency:"CNY", amount:3}
  ] };
  const lines = costBreakdownLines(summary, null, true);
  assert.equal(lines[0], "USD · $3.00");
  assert.equal(lines[1], "CNY · ¥3.00");
  assert.match(lines.at(-1), /excluded/);
  assert.deepEqual(costBreakdownLines({breakdown:[]}, {cost_total:{USD: 5}}), []);
});
